/**
 * Where the trade feed is read from. Two public sources, no key for either:
 *   on the launch curve   Raydium's launch history, which lists every curve trade
 *   after graduation      GeckoTerminal, which follows the coin's Raydium pool
 * Both list the newest trades first. The feed keeps the signature of the newest
 * trade it has, and takes what is newer than that.
 */
import { WSOL_MINT } from './config.ts';
import type { Market } from './market.ts';
import type { TradeSource } from './trades.ts';
import type { Trade } from './types.ts';

const RAYDIUM_HISTORY = 'https://launch-history-v1.raydium.io';
const GECKOTERMINAL = 'https://api.geckoterminal.com/api/v2/networks/solana';

type Json = Record<string, unknown>;
const obj = (value: unknown): Json => (value && typeof value === 'object' ? (value as Json) : {});
const num = (value: unknown): number => {
  const n = typeof value === 'string' ? Number(value) : typeof value === 'number' ? value : NaN;
  return Number.isFinite(n) ? n : 0;
};

/** A source asked us to slow down. */
class Busy extends Error {}

async function getJson(url: string): Promise<Json> {
  const response = await fetch(url, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(10_000) });
  if (response.status === 429) throw new Busy(`${new URL(url).host} asked for fewer requests`);
  if (!response.ok) throw new Error(`${new URL(url).host} answered ${response.status}`);
  return obj(await response.json());
}

/** How often each source is asked. GeckoTerminal's free limit is a handful of requests a minute. */
const CURVE_EVERY_MS = 8_000;
const POOL_EVERY_MS = 30_000;
const AFTER_BUSY_MS = 90_000;

/** A row of Raydium's curve history as a trade. amountA is the coin, amountB the SOL. */
export function fromRaydium(row: Json, usdPerQuote: number, engine: string | null): Trade | null {
  const tokens = num(row.amountA);
  const quote = num(row.amountB);
  const tx = String(row.txid ?? '');
  if (!tx || tokens <= 0 || quote <= 0) return null;
  const wallet = String(row.owner ?? '');
  return {
    t: num(row.blockTime),
    side: row.side === 'sell' ? 'sell' : 'buy',
    quote,
    tokens,
    priceQuote: quote / tokens,
    usdPerQuote,
    wallet,
    tx,
    engine: engine !== null && wallet === engine,
  };
}

/** A GeckoTerminal trade as a trade. One side is the coin and the other is SOL; which is which says buy or sell. */
export function fromGecko(row: Json, mint: string, usdPerQuote: number, engine: string | null): Trade | null {
  const a = obj(row.attributes);
  const from = String(a.from_token_address ?? '');
  const to = String(a.to_token_address ?? '');
  const selling = from === mint && to === WSOL_MINT;
  const buying = from === WSOL_MINT && to === mint;
  if (!selling && !buying) return null;
  const tokens = num(selling ? a.from_token_amount : a.to_token_amount);
  const quote = num(selling ? a.to_token_amount : a.from_token_amount);
  const tx = String(a.tx_hash ?? '');
  const t = Math.floor(Date.parse(String(a.block_timestamp ?? '')) / 1000);
  if (!tx || tokens <= 0 || quote <= 0 || !Number.isFinite(t)) return null;
  const wallet = String(a.tx_from_address ?? '');
  return {
    t,
    side: selling ? 'sell' : 'buy',
    quote,
    tokens,
    priceQuote: quote / tokens,
    usdPerQuote: num(selling ? a.price_to_in_usd : a.price_from_in_usd) || usdPerQuote,
    wallet,
    tx,
    engine: engine !== null && wallet === engine,
  };
}

/**
 * What is new in a newest-first list: everything before the trade the feed
 * already has, oldest first. On the first read, or when that trade is no
 * longer in the list, trades older than the newest one already kept are left out.
 */
export function newer(listNewestFirst: Trade[], cursor: string | null, lastKeptAt: number): Trade[] {
  const at = cursor ? listNewestFirst.findIndex((trade) => trade.tx === cursor) : -1;
  const fresh = at >= 0 ? listNewestFirst.slice(0, at) : listNewestFirst.filter((trade) => trade.t > lastKeptAt);
  return fresh.reverse();
}

export class PoolTrades implements TradeSource {
  private readonly market: Market;
  private readonly mint: string;
  private readonly engine: string | null;
  private readonly lastKeptAt: () => number;
  /** Not before this time is a source asked again. */
  private notBefore = 0;

  constructor(parts: { market: Market; mint: string; engineAddress: string | null; lastKeptAt: () => number }) {
    this.market = parts.market;
    this.mint = parts.mint;
    this.engine = parts.engineAddress;
    this.lastKeptAt = parts.lastKeptAt;
  }

  async read(cursor: string | null): Promise<{ trades: Trade[]; cursor: string | null }> {
    const token = this.market.token;
    if (!token || Date.now() < this.notBefore) return { trades: [], cursor };
    const usd = this.market.usdPerQuote;

    let list: Trade[];
    try {
      if (!token.graduated) {
        this.notBefore = Date.now() + CURVE_EVERY_MS;
        const data = obj((await getJson(`${RAYDIUM_HISTORY}/trade?poolId=${token.pool}&limit=100`)).data);
        const rows = Array.isArray(data.rows) ? data.rows : [];
        list = rows.map((row) => fromRaydium(obj(row), usd, this.engine)).filter((trade): trade is Trade => trade !== null);
      } else {
        if (!token.graduatedPool) return { trades: [], cursor };
        this.notBefore = Date.now() + POOL_EVERY_MS;
        const body = await getJson(`${GECKOTERMINAL}/pools/${token.graduatedPool}/trades`);
        const rows = Array.isArray(body.data) ? body.data : [];
        list = rows.map((row) => fromGecko(obj(row), this.mint, usd, this.engine)).filter((trade): trade is Trade => trade !== null);
      }
    } catch (error) {
      if (!(error instanceof Busy)) throw error;
      this.notBefore = Date.now() + AFTER_BUSY_MS;
      return { trades: [], cursor };
    }

    const trades = newer(list, cursor, this.lastKeptAt());
    return { trades, cursor: trades.at(-1)?.tx ?? cursor };
  }
}
