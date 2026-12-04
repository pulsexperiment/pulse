/**
 * Market numbers: SOL in USD, the coin's price and where it trades (from
 * StonkFun, with Jupiter's price as a second source), and its live supply
 * from the chain.
 */
import { PublicKey } from '@solana/web3.js';
import { WSOL_MINT } from './config.ts';
import { log, shortError } from './log.ts';
import type { Chain } from './solana.ts';
import type { StonkFun, StonkToken } from './stonkfun.ts';

const JUPITER_PRICE = 'https://lite-api.jup.ag/price/v3';
const COINGECKO_SOL = 'https://api.coingecko.com/api/v3/simple/price?ids=solana&vs_currencies=usd';

/** USD prices from Jupiter's public price API, by mint. A mint it does not know is left out. */
export async function jupiterPrices(mints: string[]): Promise<Record<string, number>> {
  const response = await fetch(`${JUPITER_PRICE}?ids=${mints.join(',')}`, { signal: AbortSignal.timeout(8_000) });
  if (!response.ok) throw new Error(`Jupiter price answered ${response.status}`);
  const body = (await response.json()) as Record<string, { usdPrice?: number } | null>;
  const prices: Record<string, number> = {};
  for (const mint of mints) {
    const price = Number(body[mint]?.usdPrice);
    if (Number.isFinite(price) && price > 0) prices[mint] = price;
  }
  return prices;
}

export class Market {
  /** SOL in USD. */
  usdPerQuote = 0;
  /** The coin in USD. */
  priceUsd = 0;
  supply = 0;
  decimals = 6;
  /** What StonkFun last said about the coin. */
  token: StonkToken | null = null;
  updatedAt = 0;
  /** Called with every new price, so the chart can keep a point. */
  onPrice: ((t: number, priceUsd: number) => void) | null = null;

  private readonly chain: Chain;
  private readonly stonkfun: StonkFun;
  private readonly mint: string;
  private timers: NodeJS.Timeout[] = [];

  constructor(chain: Chain, stonkfun: StonkFun, mint: string) {
    this.chain = chain;
    this.stonkfun = stonkfun;
    this.mint = mint;
  }

  /** The coin in SOL. */
  get priceQuote(): number {
    return this.usdPerQuote > 0 ? this.priceUsd / this.usdPerQuote : 0;
  }

  async start(): Promise<void> {
    await Promise.all([this.refreshSol(), this.refreshToken(), this.refreshSupply()]);
    this.timers.push(setInterval(() => void this.refreshSol(), 30_000));
    this.timers.push(setInterval(() => void this.refreshToken(), 10_000));
    this.timers.push(setInterval(() => void this.refreshSupply(), 15_000));
  }

  stop(): void {
    for (const timer of this.timers) clearInterval(timer);
  }

  async refreshSol(): Promise<void> {
    try {
      let price = (await jupiterPrices([WSOL_MINT]).catch(() => ({}) as Record<string, number>))[WSOL_MINT];
      if (!price) {
        const response = await fetch(COINGECKO_SOL, { signal: AbortSignal.timeout(8_000) });
        if (!response.ok) throw new Error(`CoinGecko answered ${response.status}`);
        price = Number(((await response.json()) as { solana?: { usd?: number } }).solana?.usd);
      }
      if (!Number.isFinite(price) || price <= 0) throw new Error('no SOL price in the response');
      this.usdPerQuote = price;
    } catch (error) {
      log.warn('SOL price not updated', shortError(error));
    }
  }

  async refreshToken(): Promise<void> {
    try {
      const token = await this.stonkfun.token(this.mint);
      if (token) this.token = token;
      let price = token?.priceUsd ?? 0;
      if (!price) price = (await jupiterPrices([this.mint]).catch(() => ({}) as Record<string, number>))[this.mint] ?? 0;
      if (price > 0) {
        this.priceUsd = price;
        this.updatedAt = Math.floor(Date.now() / 1000);
        this.onPrice?.(this.updatedAt, price);
      }
    } catch (error) {
      log.warn('coin price not updated', shortError(error));
    }
  }

  async refreshSupply(): Promise<void> {
    try {
      const { value } = await this.chain.read((c) => c.getTokenSupply(new PublicKey(this.mint), 'confirmed'));
      this.decimals = value.decimals;
      this.supply = Number(value.amount) / 10 ** value.decimals;
    } catch (error) {
      log.warn('supply not updated', shortError(error));
    }
  }
}
