/**
 * Reads the engine's HTTP API and maps it onto the page's State.
 *
 * Endpoints, relative to VITE_API_BASE:
 *   /api/token    engine status, market numbers, the pot, the next pulse time
 *   /api/pulses   recent pulses, newest first   (falls back to /api/blasts)
 *   /api/trades   recent trades, newest first
 *   /api/chart    price points and every pulse  (accepts ?since=<unix seconds>)
 *
 * Field names are read leniently: both the engine's original names
 * (nextBlastAt, spentEth, ...) and neutral ones (nextPulseAt, spent, ...) work,
 * so the same engine can serve this site without being renamed first.
 */
import { config } from '../config';
import type { Burn, ChartPoint, ChartPulse, Listener, Pulse, Source, SourceEvent, Trade } from '../types';
import { emptyState, explorerAddress } from './state';

type Raw = Record<string, unknown>;

const isObject = (v: unknown): v is Raw => typeof v === 'object' && v !== null && !Array.isArray(v);
const obj = (v: unknown): Raw => (isObject(v) ? v : {});
const list = (v: unknown): Raw[] => (Array.isArray(v) ? v.filter(isObject) : []);

function pick(source: Raw, ...keys: string[]): unknown {
  for (const key of keys) {
    const value = source[key];
    if (value !== undefined && value !== null) return value;
  }
  return undefined;
}

function num(value: unknown, fallback = 0): number {
  const n = typeof value === 'string' ? Number(value) : value;
  return typeof n === 'number' && Number.isFinite(n) ? n : fallback;
}

function str(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function txOrNull(value: unknown): string | null {
  return typeof value === 'string' && value !== '' ? value : null;
}

function toPulse(raw: Raw): Pulse {
  const tokensBurned = num(pick(raw, 'tokensBurned', 'tokens'));
  const status = str(raw.status).toLowerCase();
  return {
    id: num(raw.id),
    t: num(raw.t),
    status: tokensBurned > 0 ? 'burned' : /fail|error/.test(status) ? 'failed' : 'rolled',
    pot: num(pick(raw, 'pot', 'potQuote', 'potEth')),
    spent: num(pick(raw, 'spent', 'spentQuote', 'spentEth')),
    tokensBurned,
    claimTx: txOrNull(raw.claimTx),
    buyTx: txOrNull(raw.buyTx),
    burnTx: txOrNull(raw.burnTx),
    note: txOrNull(raw.note),
    reason: txOrNull(raw.reason),
  };
}

const toBurn = (raw: Raw): Burn => ({
  t: num(raw.t),
  from: str(raw.from),
  tokens: num(raw.tokens),
  tx: str(raw.tx),
  how: str(raw.how) === 'burn' ? 'burn' : 'dead',
});

function toTrade(raw: Raw): Trade {
  const tx = txOrNull(raw.tx);
  const t = num(raw.t);
  const wallet = str(raw.wallet);
  return {
    id: tx ?? `${t}-${wallet}`,
    t,
    side: str(raw.side) === 'sell' ? 'sell' : 'buy',
    quote: num(pick(raw, 'quote', 'eth', 'amount')),
    tokens: num(raw.tokens),
    wallet,
    tx,
  };
}

const toPoint = (raw: Raw): ChartPoint => ({ t: num(raw.t), c: num(raw.c), q: num(pick(raw, 'q', 'quote', 'eth')) });

const toChartPulse = (raw: Raw): ChartPulse => ({
  id: num(raw.id),
  t: num(raw.t),
  spent: num(pick(raw, 'spent', 'spentQuote', 'spentEth')),
  tokens: num(pick(raw, 'tokens', 'tokensBurned')),
});

export function createLive(): Source {
  const state = emptyState(false);
  const listeners: Listener[] = [];
  const emit = (event: SourceEvent = {}): void => listeners.forEach((l) => l(state, event));

  let pulsesPath = '/api/pulses';
  let seenPulseId: number | null = null;
  let chartLoaded = false;

  async function get(path: string): Promise<unknown> {
    const response = await fetch(`${config.apiBase}${path}`, {
      headers: { accept: 'application/json' },
    });
    if (!response.ok) throw new Error(`${path} answered ${response.status}`);
    return response.json();
  }

  async function loadToken(): Promise<SourceEvent> {
    const t = obj(await get('/api/token'));
    const rules = obj(t.rules);
    const pot = obj(t.pot);
    const links = obj(t.links);
    const now = num(t.now, Date.now() / 1000);

    state.clockOffsetMs = now * 1000 - Date.now();
    state.tokenAddress = str(pick(t, 'token', 'address')) || config.tokenAddress;
    state.armed = t.armed !== false;
    state.burns = list(t.burns)
      .map(toBurn)
      .filter((burn) => burn.tokens > 0 && burn.tx !== '');
    state.engineWallet = str(pick(t, 'wallet', 'creator')) || config.engineWallet;
    state.rules = {
      intervalSec: num(rules.intervalSec, config.rules.intervalSec),
      minBuy: num(pick(rules, 'minBuy', 'minBuyEth'), config.rules.minBuy),
      gasReserve: num(pick(rules, 'gasReserve', 'gasReserveEth'), config.rules.gasReserve),
      slippagePct: num(rules.slippagePct, config.rules.slippagePct),
    };

    state.priceUsd = num(t.priceUsd);
    state.priceQuote = num(t.priceQuote);
    state.usdPerQuote = num(pick(t, 'usdPerQuote', 'ethUsd'));
    state.supply0 = num(t.supply0, state.supply0);
    state.supply = num(t.supply, state.supply0);
    state.burned = num(t.burned, state.supply0 - state.supply);
    state.burnedPct = num(t.burnedPct, state.burned / state.supply0);
    state.mcapUsd = num(t.mcapUsd, state.priceUsd * state.supply0);
    state.realMcapUsd = num(t.realMcapUsd, state.priceUsd * state.supply);
    state.marketUpdatedAt = num(t.marketUpdatedAt, now);
    state.graduated = t.graduated !== false;
    state.curveProgress = num(t.curveProgress, 1);

    state.potEscrow = num(pick(pot, 'escrow', 'escrowEth'));
    state.potAccruing = num(pick(pot, 'accruing', 'unswept', 'unsweptEth'));
    state.potEstTokens = num(pot.estTokens);

    state.nextPulseAt = num(pick(t, 'nextPulseAt', 'nextBlastAt'));
    state.pulsesRun = num(pick(t, 'pulsesRun', 'blastsRun'));
    state.totalSpent = num(pick(t, 'totalSpent', 'totalSpentEth'));
    state.totalBurned = num(t.totalBurned, state.burned);

    state.links = {
      buy: config.links.buy || str(pick(links, 'buy', 'montra', 'launchpad', 'pons')),
      explorerToken: str(links.explorer) || explorerAddress(state.tokenAddress),
      explorerWallet: str(links.wallet) || explorerAddress(state.engineWallet),
      tx: str(links.tx) || `${config.links.explorer}/tx/`,
    };

    const rawLast = pick(t, 'lastPulse', 'lastBlast');
    state.lastPulse = isObject(rawLast) ? toPulse(rawLast) : null;

    // A new id on lastPulse means a pulse finished since the previous poll.
    const event: SourceEvent = {};
    const lastId = state.lastPulse?.id ?? null;
    if (seenPulseId !== null && lastId !== null && lastId !== seenPulseId) {
      event.pulse = state.lastPulse ?? undefined;
    }
    seenPulseId = lastId;
    return event;
  }

  async function loadPulses(): Promise<void> {
    let raw: unknown;
    try {
      raw = await get(pulsesPath);
    } catch (error) {
      if (pulsesPath !== '/api/pulses') throw error;
      pulsesPath = '/api/blasts';
      raw = await get(pulsesPath);
    }
    const rows = Array.isArray(raw) ? raw : pick(obj(raw), 'pulses', 'blasts');
    state.pulses = list(rows).map(toPulse);
    state.rev.pulses += 1;
  }

  async function loadTrades(): Promise<void> {
    const raw = await get('/api/trades');
    const rows = Array.isArray(raw) ? raw : obj(raw).trades;
    state.trades = list(rows)
      .filter((row) => row.engine !== true)
      .map(toTrade);
    state.rev.trades += 1;
  }

  async function loadChart(): Promise<void> {
    const { points, pulses } = state.chart;
    const lastT = points.length ? points[points.length - 1].t : 0;
    const raw = obj(await get(chartLoaded && lastT ? `/api/chart?since=${lastT}` : '/api/chart'));
    const newPoints = list(raw.points).map(toPoint);
    const newPulses = list(pick(raw, 'pulses', 'blasts')).map(toChartPulse);

    if (!chartLoaded) {
      state.chart = { points: newPoints, pulses: newPulses };
      chartLoaded = true;
    } else {
      const lastPulseId = pulses.length ? pulses[pulses.length - 1].id : -1;
      points.push(...newPoints.filter((p) => p.t > lastT));
      pulses.push(...newPulses.filter((p) => p.id > lastPulseId));
    }
    state.rev.chart += 1;
  }

  /** Runs a set of loaders; a failure marks the page stale instead of breaking it. */
  async function run(loaders: Array<() => Promise<unknown>>): Promise<boolean> {
    const results = await Promise.allSettled(loaders.map((load) => load()));
    const failed = results.filter((r) => r.status === 'rejected');
    for (const failure of failed) console.warn('[pulse] engine read failed:', failure.reason);
    return failed.length === 0;
  }

  let seconds = 0;
  let busy = false;

  async function poll(): Promise<void> {
    if (busy || document.hidden) return;
    busy = true;
    seconds += 1;
    try {
      const due: Array<() => Promise<unknown>> = [];
      let event: SourceEvent = {};
      if (seconds % 4 === 0) {
        due.push(async () => {
          event = await loadToken();
        });
      }
      if (seconds % 6 === 0) due.push(loadTrades);
      if (seconds % 12 === 0) due.push(loadChart);
      if (seconds % 15 === 0) due.push(loadPulses);
      if (due.length === 0) return;

      state.stale = !(await run(due));
      // A finished pulse changes the log and the chart, so read both right away.
      if (event.pulse) await run([loadPulses, loadChart]);
      emit(event);
    } finally {
      busy = false;
    }
  }

  return {
    state,
    subscribe(listener) {
      listeners.push(listener);
    },
    start() {
      const boot = async (): Promise<void> => {
        const ok = await run([loadToken, loadPulses, loadTrades, loadChart]);
        state.stale = !ok;
        state.ready = state.ready || state.nextPulseAt > 0;
        emit();
        // Keep trying until the engine answers once.
        if (!state.ready) window.setTimeout(boot, 5000);
      };
      void boot();
      window.setInterval(() => void poll(), 1000);
    },
  };
}
