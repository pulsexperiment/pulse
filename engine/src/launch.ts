/**
 * Finds the launch by itself, so nobody has to paste a contract address on
 * launch day. The engine watches Montra's factory for a TokenLaunched event
 * and takes the first one that passes every check:
 *
 *   - a trusted wallet created it (LAUNCH_CREATORS, or DEV_WALLET). The
 *     creator is part of the event, so nobody else can fake a match.
 *   - it is newer than LAUNCH_AFTER_BLOCK, so an earlier launch from the same
 *     wallet is never picked up again
 *   - it is paired with HYPE and its ticker is LAUNCH_SYMBOL
 *
 * The match is saved in DATA_DIR, so a restart goes straight back to it.
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { getAddress, isAddress, zeroAddress, type Address, type Hash, type Hex, type PublicClient } from 'viem';
import { log, shortError } from './log.ts';
import { launchedEvent, tokenAbi } from './montra.ts';

const POLL_MS = 3_000;
const MIN_WINDOW = 500n;
const MAX_WINDOW = 100_000n;

export interface LaunchWatch {
  creators: Address[];
  /** Only launches in blocks after this one count. */
  afterBlock: bigint;
  /** Ticker to accept, already normalised. */
  symbol: string;
}

export interface FoundLaunch {
  token: Address;
  block: string;
  poolId: Hex;
  creator: Address;
  feeRecipient: Address;
  tx: Hash;
  symbol: string;
  foundAt: number;
}

/** "PULSE", "$pulse" and "PULSE " are the same ticker. */
export function normaliseSymbol(symbol: string): string {
  return symbol.trim().replace(/^\$/, '').trim().toUpperCase();
}

const read = (name: string): string => (process.env[name] ?? '').trim();

/**
 * The watch settings, or null when the engine should not look for a launch by
 * itself: no LAUNCH_AFTER_BLOCK, or no wallet to trust.
 */
export function readLaunchWatch(): LaunchWatch | null {
  const after = read('LAUNCH_AFTER_BLOCK');
  if (!after) return null;
  if (!/^\d+$/.test(after)) throw new Error(`LAUNCH_AFTER_BLOCK must be a block number, got "${after}"`);

  const names = (read('LAUNCH_CREATORS') || read('DEV_WALLET')).split(',').map((value) => value.trim()).filter(Boolean);
  for (const name of names) {
    if (!isAddress(name, { strict: false })) throw new Error(`LAUNCH_CREATORS has a value that is not an address: "${name}"`);
  }
  const creators = [...new Set(names.map((name) => getAddress(name)))];
  if (!creators.length) return null;

  return { creators, afterBlock: BigInt(after), symbol: normaliseSymbol(read('LAUNCH_SYMBOL') || 'PULSE') };
}

export interface LaunchFacts {
  creator: string;
  block: bigint;
  quote: string;
  symbol: string;
}

/** Why a launch is not the one, or null when it is. */
export function launchMismatch(facts: LaunchFacts, watch: LaunchWatch): string | null {
  const creators = watch.creators.map((creator) => creator.toLowerCase());
  if (!creators.includes(facts.creator.toLowerCase())) return 'not from a trusted wallet';
  if (facts.block <= watch.afterBlock) return 'older than LAUNCH_AFTER_BLOCK';
  if (facts.quote.toLowerCase() !== zeroAddress) return 'not paired with HYPE';
  if (normaliseSymbol(facts.symbol) !== watch.symbol) return `ticker is "${facts.symbol.trim()}", not ${watch.symbol}`;
  return null;
}

const launchFile = (dataDir: string): string => join(dataDir, 'launch.json');

/** A launch found earlier, if it still fits the watch settings. */
export async function loadSavedLaunch(dataDir: string, watch: LaunchWatch): Promise<FoundLaunch | null> {
  try {
    const saved = JSON.parse(await readFile(launchFile(dataDir), 'utf8')) as FoundLaunch;
    const mismatch = launchMismatch(
      { creator: saved.creator, block: BigInt(saved.block), quote: zeroAddress, symbol: saved.symbol },
      watch,
    );
    if (mismatch) {
      log.warn(`saved launch ${saved.token} no longer fits (${mismatch}); watching for a new one`);
      return null;
    }
    return saved;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') log.warn('could not read the saved launch', shortError(error));
    return null;
  }
}

export async function saveLaunch(dataDir: string, launch: FoundLaunch): Promise<void> {
  await mkdir(dataDir, { recursive: true });
  await writeFile(launchFile(dataDir), JSON.stringify(launch, null, 2));
}

export class LaunchWatcher {
  /** Last block checked, for /health. */
  scannedTo: bigint;
  headBlock = 0n;
  lastError: string | null = null;

  private readonly client: PublicClient;
  private readonly factory: Address;
  private readonly watch: LaunchWatch;
  private readonly rejected = new Set<string>();
  private window = 100_000n;
  private stopped = false;

  constructor(client: PublicClient, factory: Address, watch: LaunchWatch) {
    this.client = client;
    this.factory = factory;
    this.watch = watch;
    this.scannedTo = watch.afterBlock;
  }

  stop(): void {
    this.stopped = true;
  }

  /** Resolves with the launch once it is on chain. Keeps trying through RPC errors. */
  async find(): Promise<FoundLaunch> {
    while (!this.stopped) {
      try {
        const found = await this.pass();
        this.lastError = null;
        if (found) return found;
      } catch (error) {
        this.lastError = shortError(error);
        log.warn('launch watch pass failed; retrying', this.lastError);
      }
      await new Promise((resolve) => setTimeout(resolve, POLL_MS));
    }
    return new Promise<FoundLaunch>(() => {});
  }

  /** Reads every block since the last pass. */
  private async pass(): Promise<FoundLaunch | null> {
    this.headBlock = await this.client.getBlockNumber();
    while (this.scannedTo < this.headBlock && !this.stopped) {
      const from = this.scannedTo + 1n;
      const to = from + this.window - 1n < this.headBlock ? from + this.window - 1n : this.headBlock;
      let logs;
      try {
        logs = await this.client.getLogs({
          address: this.factory,
          event: launchedEvent,
          args: { creator: this.watch.creators },
          fromBlock: from,
          toBlock: to,
        });
      } catch (error) {
        // Too wide a range for the RPC: try a smaller one.
        if (this.window > MIN_WINDOW && !/rate limit|429|too many requests/i.test(shortError(error))) {
          this.window = this.window / 2n > MIN_WINDOW ? this.window / 2n : MIN_WINDOW;
          continue;
        }
        throw error;
      }

      for (const entry of logs) {
        const found = await this.check(entry);
        if (found) return found;
      }
      this.scannedTo = to;
      if (this.window < MAX_WINDOW) this.window *= 2n;
    }
    return null;
  }

  private async check(entry: {
    args: { token?: Address; creator?: Address; poolId?: Hex; quote?: Address; feeRecipient?: Address };
    blockNumber: bigint;
    transactionHash: Hash;
  }): Promise<FoundLaunch | null> {
    const { token, creator, poolId, quote, feeRecipient } = entry.args;
    if (!token || !creator || !poolId) return null;

    const symbol = await this.client.readContract({ address: token, abi: tokenAbi, functionName: 'symbol' });
    const mismatch = launchMismatch({ creator, block: entry.blockNumber, quote: quote ?? zeroAddress, symbol }, this.watch);
    if (mismatch) {
      if (!this.rejected.has(token)) {
        this.rejected.add(token);
        log.warn(`a trusted wallet launched ${token}, but it is not the one: ${mismatch}`);
      }
      return null;
    }

    return {
      token: getAddress(token),
      block: String(entry.blockNumber),
      poolId,
      creator: getAddress(creator),
      feeRecipient: getAddress(feeRecipient ?? creator),
      tx: entry.transactionHash,
      symbol: symbol.trim(),
      foundAt: Math.floor(Date.now() / 1000),
    };
  }
}
