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

export interface InFlight {
  kind: 'claim' | 'dev' | 'buy' | 'burn';
  hash: string;
  nonce: number;
  /** Wei of HYPE moved (dev, buy) or of $PULSE burned (burn); 0 for a claim, whose amount is read from its receipt. */
  amount: string;
  at: number;
}

const KEEP_PULSES = 2_000;
const KEEP_TRADES = 200;
const KEEP_POINTS = 20_000;
const KEEP_BURNS = 200;

export interface State {
  version: 1;
  /** The token this state belongs to. A different token starts fresh. */
  token: string;
  pulseSeq: number;
  pulses: PulseRecord[];
  ledger: {
    /** Wei of HYPE, as decimal strings. */
    escrow: string;
    devHeld: string;
    /** Dry runs claim nothing, so they remember what they pretended to claim. */
    dryClaimed: string;
    /**
     * $PULSE (wei, decimal string) the pulses bought and have not burned yet.
     * The engine burns this much and no more, so any $PULSE its wallet holds
     * for another reason, such as the dev's own buy, is never touched.
     */
    toBurn?: string;
    /**
     * A transaction that was sent and had not landed when its pulse gave up
     * waiting. The next pulse settles it before doing anything else, so money
     * is never counted or sent twice.
     */
    inFlight?: InFlight | null;
  };
  totals: {
    pulsesRun: number;
    totalSpent: number;
    totalBurned: number;
    devSent: number;
  };
  index: {
    /** Last block whose swaps are in `trades` and `points`. */
    lastBlock: string;
    trades: Trade[];
    points: Point[];
    lastSqrtPriceX96: string | null;
  };
  /** Burns by the project's own wallets outside the pulses. */
  burns: {
    lastBlock: string;
    items: BurnRecord[];
  };
}

function fresh(token: string): State {
  return {
    version: 1,
    token,
    pulseSeq: 0,
    pulses: [],
    ledger: { escrow: '0', devHeld: '0', dryClaimed: '0' },
    totals: { pulsesRun: 0, totalSpent: 0, totalBurned: 0, devSent: 0 },
    index: { lastBlock: '0', trades: [], points: [], lastSqrtPriceX96: null },
    burns: { lastBlock: '0', items: [] },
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

  static async open(dataDir: string, token: string): Promise<Store> {
    await mkdir(dataDir, { recursive: true });
    const file = join(dataDir, 'state.json');
    let state = fresh(token.toLowerCase());
    try {
      const saved = JSON.parse(await readFile(file, 'utf8')) as State;
      if (saved.version === 1 && saved.token === token.toLowerCase()) {
        state = saved;
        // Saved before burns were tracked.
        state.burns ??= { lastBlock: '0', items: [] };
        log.info('state loaded', { pulses: saved.pulses.length, lastBlock: saved.index.lastBlock });
      } else {
        log.warn('saved state is for another token; starting fresh', { saved: saved.token });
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
    index.points.push(...points);
    if (index.trades.length > KEEP_TRADES) index.trades.splice(0, index.trades.length - KEEP_TRADES);
    if (index.points.length > KEEP_POINTS) index.points.splice(0, index.points.length - KEEP_POINTS);
  }

  /**
   * Adds burns made outside the pulses. `isPulseBurn` says which transactions
   * are a pulse's own burn: those are left out, and dropped if an earlier pass
   * stored one before its pulse was recorded, so they can never crowd the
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
