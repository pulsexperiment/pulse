/**
 * Simulated engine, used while there is no API to read from.
 *
 * It follows the same rules the real engine does (creator fees build up, the
 * clock runs out, one buy, burn) so every part of the page can be seen moving
 * before launch. Nothing here touches a chain, and the page says so.
 */
import { config } from '../config';
import type { Listener, Pulse, Source, SourceEvent, Trade } from '../types';
import { emptyState } from './state';

/** Simulated: the part of every trade that lands in the next pulse. */
const PULSE_RATE = 0.003;
/** Quote-asset depth used to turn a trade size into a price move. */
const DEPTH = 620;
const USD_PER_QUOTE = 41.2;
const HISTORY_DAYS = 9;
/** History is laid out on the real interval, even when ?fast shortens the live clock. */
const HISTORY_SLOT = config.rules.intervalSec;
/** Trade rates below were tuned for 3-minute slots. */
const SLOT_SCALE = HISTORY_SLOT / 180;
const KEEP_TRADES = 40;
const KEEP_PULSES = 60;
const BULLISH_SECONDS = 2 * 3600;

function mulberry32(seed: number): () => number {
  let a = seed;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function createDemo(): Source {
  const fast = new URLSearchParams(location.search).has('fast');
  const state = emptyState(true);
  state.rules = { ...config.rules, intervalSec: fast ? 20 : config.rules.intervalSec };
  state.usdPerQuote = USD_PER_QUOTE;

  const listeners: Listener[] = [];
  const emit = (event: SourceEvent = {}): void => listeners.forEach((l) => l(state, event));

  // History is seeded so a reload shows the same past. The live part is not.
  let rand = mulberry32(0x50554c53);
  const normal = (): number =>
    Math.sqrt(-2 * Math.log(1 - rand())) * Math.cos(2 * Math.PI * rand());
  const poisson = (rate: number): number => {
    const limit = Math.exp(-rate);
    let k = 0;
    let p = rand();
    while (p > limit) {
      k += 1;
      p *= rand();
    }
    return k;
  };
  const hex = (n: number): string =>
    Array.from({ length: n }, () => Math.floor(rand() * 16).toString(16)).join('');
  const wallets = Array.from({ length: 48 }, () => `0x${hex(40)}`);

  let price = 3.9e-5 / USD_PER_QUOTE; // quote asset per token
  let supply = state.supply0;
  let pot = 0;
  let pulseId = 0;
  let tradeSeq = 0;
  /** From here on (the last two hours, and everything live) the preview leans bullish. */
  let bullishFrom = Math.floor(Date.now() / 1000) - BULLISH_SECONDS;

  function trade(t: number): Trade {
    // Older history is an even market; the recent part has more buys, and sells come small and capped.
    const bullish = t >= bullishFrom;
    const buy = rand() < (bullish ? 0.62 : 0.5);
    const size =
      buy || !bullish ? Math.exp(0.55 + 1.1 * normal()) : Math.min(4, Math.exp(0.2 + 0.8 * normal()));
    price *= Math.exp(((buy ? 1 : -1) * size) / DEPTH);
    pot += size * PULSE_RATE;
    state.chart.points.push({ t, c: price * USD_PER_QUOTE, q: size });
    return {
      id: `demo-${(tradeSeq += 1)}`,
      t,
      side: buy ? 'buy' : 'sell',
      quote: size,
      tokens: size / price,
      wallet: wallets[Math.floor(rand() * wallets.length)],
      tx: null,
    };
  }

  function pulse(t: number): Pulse {
    const id = (pulseId += 1);
    const base = { id, t, pot, claimTx: null, buyTx: null, burnTx: null, note: null, reason: null };
    if (pot < state.rules.minBuy) {
      return { ...base, status: 'rolled', spent: 0, tokensBurned: 0 };
    }
    const spent = pot;
    pot = 0;
    price *= Math.exp(spent / DEPTH);
    const tokens = spent / price;
    supply -= tokens;
    state.totalSpent += spent;
    state.totalBurned += tokens;
    state.pulsesRun += 1;
    state.chart.pulses.push({ id, t, spent, tokens });
    state.chart.points.push({ t, c: price * USD_PER_QUOTE, q: spent });
    return { ...base, status: 'burned', spent, tokensBurned: tokens };
  }

  function sync(now: number): void {
    state.priceQuote = price;
    state.priceUsd = price * USD_PER_QUOTE;
    state.supply = supply;
    state.burned = state.supply0 - supply;
    state.burnedPct = state.burned / state.supply0;
    state.mcapUsd = state.priceUsd * state.supply0;
    state.realMcapUsd = state.priceUsd * supply;
    state.potAccruing = pot;
    state.potEstTokens = pot / price;
    state.marketUpdatedAt = now;
  }

  function seedHistory(now: number): void {
    bullishFrom = now - BULLISH_SECONDS;
    const start = Math.floor((now - HISTORY_DAYS * 86400) / HISTORY_SLOT) * HISTORY_SLOT;
    const trades: Trade[] = [];
    const pulses: Pulse[] = [];
    for (let t = start; t + HISTORY_SLOT <= now; t += HISTORY_SLOT) {
      const ageDays = (t - start) / 86400;
      const count = poisson((5.5 * Math.exp(-ageDays / 1.3) + 2.4) * SLOT_SCALE);
      const offsets = Array.from({ length: count }, () => rand() * (HISTORY_SLOT - 2)).sort(
        (a, b) => a - b,
      );
      for (const offset of offsets) trades.push(trade(Math.floor(t + 1 + offset)));
      pulses.push(pulse(t + HISTORY_SLOT));
    }
    state.trades = trades.slice(-KEEP_TRADES).reverse();
    state.pulses = pulses.slice(-KEEP_PULSES).reverse();
    state.lastPulse = state.pulses[0] ?? null;
  }

  function tick(): void {
    const now = Math.floor(Date.now() / 1000);
    const event: SourceEvent = {};

    // About 4 to 5 trades per pulse, whatever the clock length.
    if (rand() < Math.min(0.5, 4.5 / state.rules.intervalSec)) {
      state.trades.unshift(trade(now));
      state.trades.length = Math.min(state.trades.length, KEEP_TRADES);
      state.rev.trades += 1;
      state.rev.chart += 1;
    }

    if (now >= state.nextPulseAt) {
      const done = pulse(state.nextPulseAt);
      state.pulses.unshift(done);
      state.pulses.length = Math.min(state.pulses.length, KEEP_PULSES);
      state.lastPulse = done;
      state.nextPulseAt += state.rules.intervalSec;
      state.rev.pulses += 1;
      state.rev.chart += 1;
      event.pulse = done;
    }

    sync(now);
    emit(event);
  }

  return {
    state,
    subscribe(listener) {
      listeners.push(listener);
    },
    start() {
      const now = Math.floor(Date.now() / 1000);
      seedHistory(now);
      rand = Math.random;
      const step = state.rules.intervalSec;
      state.nextPulseAt = Math.floor(now / step) * step + step;
      state.rev = { pulses: 1, trades: 1, chart: 1 };
      state.ready = true;
      sync(now);
      emit();
      window.setInterval(tick, 1000);
    },
  };
}
