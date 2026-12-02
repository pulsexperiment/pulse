/**
 * Follows every swap in the token's pool through the Uniswap v4 PoolManager's
 * Swap event: the trade feed, the chart and the latest price all come from here.
 *
 * Built for Elysium's public RPC, which rate-limits and returns at most 10,000
 * logs per query:
 *   - blocks are read in windows that shrink when a query is refused and grow
 *     again when results come back small
 *   - timestamps are read for the first and last swap of a window and filled in
 *     between from block numbers (Elysium makes a block every 100 ms)
 *   - trader wallets are looked up only for the trades the feed shows
 *   - a rate-limit answer makes the indexer wait longer before its next pass
 */
import { formatEther, type Address, type GetLogsReturnType, type PublicClient } from 'viem';
import { log, shortError } from './log.ts';
import { priceFromSqrt, priceFromTick, swapEvent, type Pool } from './montra.ts';
import type { Market } from './market.ts';
import type { Store } from './store.ts';
import type { Point, Trade } from './types.ts';

const POLL_MS = 4_000;
const MAX_BACKOFF_MS = 60_000;
const MIN_WINDOW = 200n;
const MAX_WINDOW = 100_000n;
/** Trades whose wallet the feed needs; older trades keep an empty wallet. */
const WALLETS_FOR_FEED = 60;
const WALLET_LOOKUPS_PER_PASS = 20;

const isRateLimit = (error: unknown): boolean => /rate limit|429|too many requests/i.test(shortError(error));

export class Indexer {
  /** True until the index has caught up with the chain once. */
  syncing = true;
  headBlock = 0n;

  private readonly client: PublicClient;
  private readonly pool: Pool;
  private readonly poolManager: Address;
  private readonly store: Store;
  private readonly market: Market;
  private readonly engineAddress: string | null;
  private readonly blockTimes = new Map<bigint, number>();
  private window = 20_000n;
  private backoff = 0;
  private timer: NodeJS.Timeout | null = null;
  private stopped = false;

  constructor(options: {
    client: PublicClient;
    pool: Pool;
    poolManager: Address;
    store: Store;
    market: Market;
    engineAddress: Address | null;
  }) {
    this.client = options.client;
    this.pool = options.pool;
    this.poolManager = options.poolManager;
    this.store = options.store;
    this.market = options.market;
    this.engineAddress = options.engineAddress?.toLowerCase() ?? null;
    if (BigInt(this.store.state.index.lastBlock) < this.pool.launch.block - 1n) {
      this.store.state.index.lastBlock = String(this.pool.launch.block - 1n);
    }
  }

  /** Token price in HYPE: the last swap's, or the launch price before any trade. */
  get priceQuote(): number {
    const sqrt = this.store.state.index.lastSqrtPriceX96;
    return sqrt
      ? priceFromSqrt(BigInt(sqrt), this.pool.launch.quoteIsCurrency0)
      : priceFromTick(this.pool.launch.startTick, this.pool.launch.quoteIsCurrency0);
  }

  start(): void {
    const loop = async (): Promise<void> => {
      if (this.stopped) return;
      try {
        await this.catchUp();
        await this.resolveWallets();
        this.backoff = 0;
      } catch (error) {
        this.backoff = isRateLimit(error) ? Math.min(MAX_BACKOFF_MS, Math.max(5_000, this.backoff * 2)) : 0;
        log.warn(`indexer pass failed; retrying${this.backoff ? ` in ${this.backoff / 1000}s` : ''}`, shortError(error));
      }
      if (!this.stopped) this.timer = setTimeout(() => void loop(), POLL_MS + this.backoff);
    };
    void loop();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
  }

  /** Reads windows of blocks until the index reaches the chain head. */
  private async catchUp(): Promise<void> {
    this.headBlock = await this.client.getBlockNumber();
    let from = BigInt(this.store.state.index.lastBlock) + 1n;
    const startedBehind = this.headBlock - from;

    while (from <= this.headBlock && !this.stopped) {
      const to = from + this.window - 1n < this.headBlock ? from + this.window - 1n : this.headBlock;
      let logs: GetLogsReturnType<typeof swapEvent>;
      try {
        logs = await this.client.getLogs({
          address: this.poolManager,
          event: swapEvent,
          args: { id: this.pool.launch.poolId },
          fromBlock: from,
          toBlock: to,
        });
      } catch (error) {
        // Too many logs or too wide a range: try a smaller window. Rate limits go up to the loop.
        if (!isRateLimit(error) && this.window > MIN_WINDOW) {
          this.window = this.window / 2n > MIN_WINDOW ? this.window / 2n : MIN_WINDOW;
          continue;
        }
        throw error;
      }

      if (logs.length) await this.ingest(logs);
      this.store.state.index.lastBlock = String(to);
      this.store.save();
      from = to + 1n;
      if (logs.length < 2_000 && this.window < MAX_WINDOW) this.window *= 2n;

      if (startedBehind > 50_000n) {
        log.info('indexing', { block: String(to), head: String(this.headBlock), swaps: this.store.state.index.points.length });
      }
    }

    if (this.syncing) {
      this.syncing = false;
      log.info('index caught up', { block: this.store.state.index.lastBlock, swaps: this.store.state.index.points.length });
    }
  }

  private async blockTime(number: bigint): Promise<number> {
    const known = this.blockTimes.get(number);
    if (known !== undefined) return known;
    const block = await this.client.getBlock({ blockNumber: number });
    const time = Number(block.timestamp);
    this.blockTimes.set(number, time);
    if (this.blockTimes.size > 500) this.blockTimes.delete(this.blockTimes.keys().next().value as bigint);
    return time;
  }

  /** Timestamps for a sorted list of blocks from two reads: the first and the last. */
  private async timesFor(blocks: bigint[]): Promise<Map<bigint, number>> {
    const first = blocks[0];
    const last = blocks[blocks.length - 1];
    const [t1, t2] = await Promise.all([this.blockTime(first), this.blockTime(last)]);
    const span = Number(last - first);
    return new Map(
      blocks.map((b) => [b, span === 0 ? t1 : Math.round(t1 + ((t2 - t1) * Number(b - first)) / span)] as const),
    );
  }

  private async ingest(logs: GetLogsReturnType<typeof swapEvent>): Promise<void> {
    const blocks = [...new Set(logs.map((l) => l.blockNumber))].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const timeOf = await this.timesFor(blocks);
    const quoteIsCurrency0 = this.pool.launch.quoteIsCurrency0;
    const usd = this.market.usdPerQuote;

    const trades: Trade[] = [];
    const points: Point[] = [];
    for (const entry of logs) {
      const { amount0, amount1, sqrtPriceX96 } = entry.args;
      if (amount0 === undefined || amount1 === undefined || sqrtPriceX96 === undefined) continue;
      const quoteDelta = quoteIsCurrency0 ? amount0 : amount1;
      const tokenDelta = quoteIsCurrency0 ? amount1 : amount0;
      const side = tokenDelta > 0n ? 'buy' : 'sell';
      const t = timeOf.get(entry.blockNumber) ?? Math.floor(Date.now() / 1000);
      const quote = Math.abs(Number(formatEther(quoteDelta)));
      const priceQuote = priceFromSqrt(sqrtPriceX96, quoteIsCurrency0);

      trades.push({
        t,
        side,
        quote,
        tokens: Math.abs(Number(formatEther(tokenDelta))),
        priceQuote,
        usdPerQuote: usd,
        wallet: '',
        tx: entry.transactionHash,
        engine: false,
      });
      points.push({ t, c: priceQuote * usd, s: side, q: quote });
      this.store.state.index.lastSqrtPriceX96 = String(sqrtPriceX96);
    }
    this.store.addSwaps(trades, points);
  }

  /** Fills in who traded, newest first, for the trades the feed shows. */
  private async resolveWallets(): Promise<void> {
    const recent = this.store.state.index.trades.slice(-WALLETS_FOR_FEED);
    const missing = recent.filter((t) => !t.wallet).reverse().slice(0, WALLET_LOOKUPS_PER_PASS);
    if (!missing.length) return;
    const found = await Promise.all(missing.map((t) => this.client.getTransaction({ hash: t.tx as `0x${string}` })));
    missing.forEach((trade, i) => {
      trade.wallet = found[i].from.toLowerCase();
      trade.engine = this.engineAddress !== null && trade.wallet === this.engineAddress;
    });
    this.store.save();
  }
}
