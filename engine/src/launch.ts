/**
 * Finding the launch. Before $PULSE exists the engine asks StonkFun, every few
 * seconds, which coins its trusted wallets have launched, and starts on the
 * first one that is the coin it is waiting for.
 *
 * A coin counts only if a trusted wallet launched it, after the time the watch
 * began, with the right ticker, as a standard coin, against SOL. Anyone can
 * launch a coin called PULSE; only the creator's wallet cannot be faked.
 */
import { isAddress, readEngineAddress, WSOL_MINT } from './config.ts';
import { log, shortError } from './log.ts';
import type { StonkFun, StonkLaunch } from './stonkfun.ts';

export interface LaunchWatch {
  /** Wallets whose launch is trusted. */
  creators: string[];
  /** Unix seconds. Launches before this are not the one. */
  after: number;
  /** Ticker without `$`, upper case. */
  symbol: string;
}

export interface FoundLaunch {
  mint: string;
  pool: string;
  creator: string;
  symbol: string;
  createdAt: number;
}

export function normaliseSymbol(symbol: string): string {
  return symbol.trim().replace(/^\$/, '').trim().toUpperCase();
}

const read = (name: string): string => (process.env[name] ?? '').trim();

/**
 * The watch, from the environment. Null when it is off: no LAUNCH_AFTER, or
 * no wallet to trust. LAUNCH_AFTER is a date such as 2026-12-03T18:00:00Z, or
 * unix seconds; set it to the moment the engine is deployed.
 */
export function readLaunchWatch(): LaunchWatch | null {
  const rawAfter = read('LAUNCH_AFTER');
  if (!rawAfter) return null;
  const after = /^\d+$/.test(rawAfter) ? Number(rawAfter) : Math.floor(Date.parse(rawAfter) / 1000);
  if (!Number.isFinite(after) || after <= 0) throw new Error(`LAUNCH_AFTER must be a date like 2026-12-03T18:00:00Z, got "${rawAfter}"`);

  const listed = read('LAUNCH_CREATORS')
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean);
  for (const value of listed) {
    if (!isAddress(value)) throw new Error(`LAUNCH_CREATORS has a value that is not a Solana address: "${value}"`);
  }
  const engine = readEngineAddress();
  const creators = [...new Set(listed.length ? listed : engine ? [engine] : [])];
  if (!creators.length) return null;
  return { creators, after, symbol: normaliseSymbol(read('LAUNCH_SYMBOL') || 'PULSE') };
}

/** Why a launch is not the one being waited for, or null when it is. */
export function launchMismatch(launch: Pick<StonkLaunch, 'creator' | 'symbol' | 'createdAt' | 'feeModel' | 'quoteMint'>, watch: LaunchWatch): string | null {
  if (!watch.creators.includes(launch.creator)) return 'launched by a wallet that is not trusted';
  if (launch.createdAt < watch.after) return 'launched before the watch began';
  if (normaliseSymbol(launch.symbol) !== watch.symbol) return `ticker is "${launch.symbol.trim()}", not ${watch.symbol}`;
  if (launch.feeModel !== 'standard') return `launched as "${launch.feeModel}": only a standard coin pays its creator, so there would be nothing to pulse with`;
  if (launch.quoteMint !== WSOL_MINT) return 'paired with something other than SOL';
  return null;
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export class LaunchWatcher {
  lastError: string | null = null;
  /** Unix seconds of the last answer from StonkFun. */
  checkedAt = 0;
  /** A launch by a trusted wallet that was turned down, and why. Shown on /health so a wrong launch is noticed at once. */
  refused: { mint: string; symbol: string; why: string } | null = null;

  private readonly stonkfun: StonkFun;
  private readonly watch: LaunchWatch;

  constructor(stonkfun: StonkFun, watch: LaunchWatch) {
    this.stonkfun = stonkfun;
    this.watch = watch;
  }

  /** Asks once. Returns the launch when it is there. */
  async check(): Promise<FoundLaunch | null> {
    for (const creator of this.watch.creators) {
      const launches = await this.stonkfun.launchesBy(creator);
      // Oldest first, so the first right launch wins if there are several.
      for (const launch of launches.reverse()) {
        const why = launchMismatch(launch, this.watch);
        if (!why) return { mint: launch.mint, pool: launch.pool, creator: launch.creator, symbol: launch.symbol.trim(), createdAt: launch.createdAt };
        if (launch.createdAt >= this.watch.after) this.refused = { mint: launch.mint, symbol: launch.symbol.trim(), why };
      }
    }
    return null;
  }

  /** Resolves once the launch exists. */
  async find(everyMs = 8_000): Promise<FoundLaunch> {
    for (;;) {
      try {
        const found = await this.check();
        this.checkedAt = Math.floor(Date.now() / 1000);
        this.lastError = null;
        if (found) return found;
      } catch (error) {
        this.lastError = shortError(error);
        log.warn('launch watch: StonkFun did not answer', this.lastError);
      }
      await sleep(everyMs);
    }
  }
}
