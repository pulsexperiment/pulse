/**
 * The chart's points and the trade feed.
 *
 * Points come from the coin's price, read every few seconds: a new point is
 * kept whenever the price moved, and at least once a minute so a quiet chart
 * still shows time passing. The trade feed is read from the pool's own
 * transactions (see `readTrades`), newest first, and each trade also becomes a
 * point, so busy stretches of the chart follow every trade.
 */
import { log, shortError } from './log.ts';
import type { Market } from './market.ts';
import type { Chain } from './solana.ts';
import type { Store } from './store.ts';
import type { Point, Trade } from './types.ts';

export interface TradeSource {
  /** Trades newer than `cursor`, oldest first, and the new cursor. */
  read(cursor: string | null): Promise<{ trades: Trade[]; cursor: string | null }>;
}

export interface TradesParts {
  chain: Chain;
  market: Market;
  store: Store;
  mint: string;
  engineAddress: string | null;
  /** Where trades are read from. Without one the chart runs on price samples alone. */
  source?: TradeSource | null;
}

const QUIET_SEC = 60;

/** Whether a price sample earns a point: the price moved, or the chart has been quiet for a minute. */
export function worthAPoint(last: Point | undefined, t: number, priceUsd: number): boolean {
  if (!last) return true;
  if (t <= last.t) return false;
  return priceUsd !== last.c || t - last.t >= QUIET_SEC;
}

export class Trades {
  /** True until the trade feed has been read once. */
  syncing = false;

  private readonly parts: TradesParts;
  private timer: NodeJS.Timeout | null = null;
  private busy = false;

  constructor(parts: TradesParts) {
    this.parts = parts;
  }

  start(): void {
    const { market, store } = this.parts;
    market.onPrice = (t, priceUsd) => {
      const points = store.state.index.points;
      const last = points.at(-1);
      if (!worthAPoint(last, t, priceUsd)) return;
      store.addSwaps([], [{ t, c: priceUsd, s: !last || priceUsd >= last.c ? 'buy' : 'sell', q: 0 }]);
      store.save();
    };
    if (market.priceUsd > 0) market.onPrice(market.updatedAt || Math.floor(Date.now() / 1000), market.priceUsd);

    if (this.parts.source) {
      this.syncing = true;
      void this.poll();
      this.timer = setInterval(() => void this.poll(), 6_000);
    }
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.parts.market.onPrice = null;
  }

  private async poll(): Promise<void> {
    const { source, store } = this.parts;
    if (!source || this.busy) return;
    this.busy = true;
    try {
      const { trades, cursor } = await source.read(store.state.index.cursor);
      if (trades.length) {
        // A trade is a better point than a sample: it has a side and a size.
        const points: Point[] = trades.map((trade) => ({ t: trade.t, c: trade.priceQuote * trade.usdPerQuote, s: trade.side, q: trade.quote }));
        store.addSwaps(trades, points.filter((point) => point.c > 0));
      }
      store.state.index.cursor = cursor;
      if (trades.length) store.save();
      this.syncing = false;
    } catch (error) {
      log.warn('trades not read', shortError(error));
    } finally {
      this.busy = false;
    }
  }
}
