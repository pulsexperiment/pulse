/**
 * What the engine reads from StonkFun's public API (no key needed):
 * https://www.stonkfun.xyz/developers. It tells the engine that a coin
 * exists, who launched it, how it was launched, where it trades and what it
 * is worth. Nothing is ever sent through it.
 */

export interface StonkToken {
  mint: string;
  /** The launch curve's pool. */
  pool: string;
  /** The Raydium pool the coin moved to when its curve filled, once it has. */
  graduatedPool: string | null;
  name: string;
  symbol: string;
  creator: string | null;
  quoteMint: string;
  quoteSymbol: string;
  /** 'standard' pays the creator a share of every trade. The reward kinds pay the creator nothing. */
  feeModel: string;
  status: string;
  graduated: boolean;
  /** How full the launch curve is, 0 to 1. */
  curveProgress: number;
  priceUsd: number;
  marketCapUsd: number;
  createdAt: number;
}

export interface StonkLaunch {
  mint: string;
  pool: string;
  name: string;
  symbol: string;
  creator: string;
  quoteMint: string;
  quoteSymbol: string;
  feeModel: string;
  createdAt: number;
}

type Json = Record<string, unknown>;
const obj = (value: unknown): Json => (value && typeof value === 'object' ? (value as Json) : {});
const text = (value: unknown): string => (typeof value === 'string' ? value : '');
const num = (value: unknown): number => (typeof value === 'number' && Number.isFinite(value) ? value : 0);
const seconds = (value: unknown): number => {
  const ms = Date.parse(text(value));
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : 0;
};

export class StonkFun {
  private readonly base: string;

  constructor(siteUrl: string) {
    this.base = siteUrl.replace(/\/+$/, '');
  }

  /** The coin's page, where "Buy" goes. */
  tokenUrl(mint: string): string {
    return `${this.base}/token/${mint}`;
  }

  private async get(path: string): Promise<Json> {
    const response = await fetch(`${this.base}${path}`, {
      headers: { accept: 'application/json', 'user-agent': 'pulse-engine' },
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) throw new Error(`StonkFun ${path.split('?')[0]} answered ${response.status}`);
    return obj(await response.json());
  }

  /** A coin's launch record and market numbers. Null when StonkFun does not know the mint. */
  async token(mint: string): Promise<StonkToken | null> {
    let data: Json;
    try {
      data = obj((await this.get(`/api/public/v1/tokens/${mint}`)).data);
    } catch (error) {
      if (/answered 404/.test(String(error))) return null;
      throw error;
    }
    const token = obj(data.token);
    const launch = obj(data.launch);
    const market = obj(token.market);
    const quote = obj(token.quote);
    const status = text(token.status);
    // The pool the coin graduated into is only in the newer launch record.
    const pending = obj((await this.get(`/api/v2/launches/${mint}`).catch(() => ({}))) as Json).pool;
    const graduatedPool = text(obj(pending).graduatedPool) || null;
    return {
      mint: text(token.mint) || mint,
      pool: text(token.pool),
      graduatedPool,
      name: text(token.name),
      symbol: text(token.symbol),
      creator: text(launch.creator) || text(token.creator) || null,
      quoteMint: text(quote.mint),
      quoteSymbol: text(quote.symbol),
      feeModel: text(token.feeModel) || text(token.mode),
      status,
      graduated: status === 'graduated',
      curveProgress: status === 'graduated' ? 1 : Math.max(0, Math.min(1, num(token.graduationProgress))),
      priceUsd: num(market.priceUsd),
      marketCapUsd: num(market.marketCapUsd),
      createdAt: seconds(token.createdAt) || seconds(launch.createdAt),
    };
  }

  /** The launches a wallet made, newest first. */
  async launchesBy(creator: string): Promise<StonkLaunch[]> {
    const data = obj((await this.get(`/api/public/v1/launches?creator=${creator}&pageSize=25`)).data);
    const rows = Array.isArray(data.launches) ? data.launches : [];
    return rows.map((row) => {
      const launch = obj(row);
      const quote = obj(launch.quote);
      return {
        mint: text(launch.mint),
        pool: text(launch.pool),
        name: text(launch.name),
        symbol: text(launch.symbol),
        creator: text(launch.creator),
        quoteMint: text(quote.mint),
        quoteSymbol: text(quote.symbol),
        feeModel: text(launch.feeModel) || text(launch.mode),
        createdAt: seconds(launch.createdAt),
      };
    });
  }
}
