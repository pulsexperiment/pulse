/**
 * The engine's memory: pulse history, the ledger and the trade index, kept in
 * one JSON file. On Railway, mount a volume at DATA_DIR so it survives deploys.
 * Writes go to a temp file first and are then renamed, so a crash never leaves
 * half a file behind.
 */
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { log } from './log.ts';
import type { BurnRecord, Point, PulseRecord, Trade } from './types.ts';

/** A transaction that was sent and whose result is not known yet. */
export interface InFlight {
  kind: 'dev' | 'buy' | 'burn';
  signature: string;
  /** After this block height the transaction can no longer land. */
  lastValidBlockHeight: number;
  /** Lamports moved (dev, buy) or raw $PULSE burned (burn). */
  amount: string;
  at: number;
}

const KEEP_PULSES = 2_000;
const KEEP_TRADES = 200;
const KEEP_POINTS = 20_000;
const KEEP_BURNS = 200;

export interface State {
  version: 2;
  /** The mint this state belongs to. A different mint starts fresh. */
  token: string;
  pulseSeq: number;
  pulses: PulseRecord[];
  ledger: {
    /** Lamports, as decimal strings. Pulse money that came in and has not been spent yet. */
    escrow: string;
    /** The dev share that came in and has not been forwarded. */
    devHeld: string;
    /**
     * Raw $PULSE the pulses bought and have not burned yet. The engine burns
     * this much and no more, so any $PULSE its wallet holds for another
     * reason, such as the dev's own buy, is never touched.
     */
    toBurn: string;
    /**
     * A transaction that was sent and had not landed when the engine last
     * looked. It is settled before anything else, so money is never counted
     * or sent twice.
     */
    inFlight: InFlight | null;
  };
  /** Creator fees: how far the wallet's history has been read, and what it added up to. */
  fees: {
    /** Newest transaction of the wallet that has been counted. */
    cursor: string | null;
    /** Lamports of creator fees seen so far. */
    total: string;
  };
  totals: {
    pulsesRun: number;
    totalSpent: number;
    totalBurned: number;
    devSent: number;
  };
  index: {
    /** Newest trade already in `trades` and `points`. */
    cursor: string | null;
    trades: Trade[];
    points: Point[];
  };
  /** Burns by the project's own wallets outside the pulses. */
  burns: { items: BurnRecord[] };
}

function fresh(token: string): State {
  return {
    version: 2,
    token,
    pulseSeq: 0,
    pulses: [],
    ledger: { escrow: '0', devHeld: '0', toBurn: '0', inFlight: null },
    fees: { cursor: null, total: '0' },
    totals: { pulsesRun: 0, totalSpent: 0, totalBurned: 0, devSent: 0 },
    index: { cursor: null, trades: [], points: [] },
    burns: { items: [] },
  };
}

export class Store {
  state: State;
  private readonly file: string;
  private timer: NodeJS.Timeout | null = null;
  private writing: Promise<void> = Promise.resolve();

  private constructor(file: string, state: State) {
    this.file = file;
    this.state = state;
  }

  /** Opens the saved state for `token`. A Solana address is case sensitive, so it is compared as it is. */
  static async open(dataDir: string, token: string): Promise<Store> {
    await mkdir(dataDir, { recursive: true });
    const file = join(dataDir, 'state.json');
    let state = fresh(token);
    try {
      const saved = JSON.parse(await readFile(file, 'utf8')) as State;
      if (saved.version === 2 && saved.token === token) {
        state = saved;
        log.info('state loaded', { pulses: saved.pulses.length, trades: saved.index.trades.length });
      } else {
        log.warn('saved state is for another token or an older engine; starting fresh', { saved: saved.token });
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') log.warn('could not read saved state; starting fresh', error);
    }
    return new Store(file, state);
  }

  addPulse(pulse: PulseRecord): void {
    this.state.pulses.push(pulse);
    if (this.state.pulses.length > KEEP_PULSES) this.state.pulses.splice(0, this.state.pulses.length - KEEP_PULSES);
  }

  addSwaps(trades: Trade[], points: Point[]): void {
    const index = this.state.index;
    index.trades.push(...trades);
    // Points are kept in time order. Trades read later than a price sample can be older than it.
    const lastT = index.points.at(-1)?.t ?? 0;
    index.points.push(...points);
    if (points.length && points[0].t < lastT) index.points.sort((a, b) => a.t - b.t);
    if (index.trades.length > KEEP_TRADES) index.trades.splice(0, index.trades.length - KEEP_TRADES);
    if (index.points.length > KEEP_POINTS) index.points.splice(0, index.points.length - KEEP_POINTS);
  }

  /**
   * Adds burns made outside the pulses. `isPulseBurn` says which transactions
   * are a pulse's own burn: those are left out, so they can never crowd the
   * real entries out of the list.
   */
  addBurns(burns: BurnRecord[], isPulseBurn: (tx: string) => boolean = () => false): void {
    const kept = this.state.burns.items.filter((burn) => !isPulseBurn(burn.tx));
    const known = new Set(kept.map((burn) => burn.tx));
    kept.push(...burns.filter((burn) => !known.has(burn.tx) && !isPulseBurn(burn.tx)));
    kept.sort((a, b) => a.t - b.t);
    if (kept.length > KEEP_BURNS) kept.splice(0, kept.length - KEEP_BURNS);
    this.state.burns.items = kept;
  }

  /** Saves soon, batching bursts of changes into one write. */
  save(): void {
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.flush();
    }, 500);
  }

  /** Saves now. Waits for any write in progress first. */
  async flush(): Promise<void> {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.writing = this.writing.then(async () => {
      const temp = `${this.file}.tmp`;
      try {
        await writeFile(temp, JSON.stringify(this.state));
        await rename(temp, this.file);
      } catch (error) {
        log.error('could not save state', error);
      }
    });
    return this.writing;
  }
}
