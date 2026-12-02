/**
 * Burns outside the pulses: when one of the project's own wallets (the
 * token's creator, DEV_WALLET, DEV_BURN_WALLETS) burns $PULSE or sends it to
 * the dead address, the page lists it next to the pulses with its transaction.
 * Read from the token's Transfer events, so nothing is typed in by hand.
 */
import { formatEther, zeroAddress, type Address, type PublicClient } from 'viem';
import { log, shortError } from './log.ts';
import { DEAD_ADDRESS, transferEvent } from './montra.ts';
import type { Store } from './store.ts';
import type { BurnRecord } from './types.ts';

const POLL_MS = 15_000;
const MIN_WINDOW = 500n;
const MAX_WINDOW = 100_000n;

/** The wallets whose burns are listed: every given wallet except the engine's own, whose burns are the pulses. */
export function burnWallets(wallets: Array<string | null>, engineAddress: string | null): Address[] {
  const engine = engineAddress?.toLowerCase() ?? null;
  const seen = new Set<string>();
  const out: Address[] = [];
  for (const wallet of wallets) {
    if (!wallet) continue;
    const key = wallet.toLowerCase();
    if (key === engine || seen.has(key)) continue;
    seen.add(key);
    out.push(wallet as Address);
  }
  return out;
}

export class Burns {
  private readonly client: PublicClient;
  private readonly token: Address;
  private readonly wallets: Address[];
  private readonly store: Store;
  private readonly isPulseBurn: (tx: string) => boolean;
  private window = 100_000n;
  private timer: NodeJS.Timeout | null = null;
  private stopped = false;

  constructor(options: {
    client: PublicClient;
    token: Address;
    wallets: Address[];
    launchBlock: bigint;
    store: Store;
    /** True for a transaction that is a pulse's own burn, which is not listed here. */
    isPulseBurn?: (tx: string) => boolean;
  }) {
    this.client = options.client;
    this.token = options.token;
    this.wallets = options.wallets;
    this.store = options.store;
    this.isPulseBurn = options.isPulseBurn ?? (() => false);
    if (BigInt(this.store.state.burns.lastBlock) < options.launchBlock - 1n) {
      this.store.state.burns.lastBlock = String(options.launchBlock - 1n);
    }
  }

  start(): void {
    if (!this.wallets.length) return;
    const loop = async (): Promise<void> => {
      if (this.stopped) return;
      try {
        await this.catchUp();
      } catch (error) {
        log.warn('burn watch pass failed; retrying', shortError(error));
      }
      if (!this.stopped) this.timer = setTimeout(() => void loop(), POLL_MS);
    };
    void loop();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
  }

  private async catchUp(): Promise<void> {
    const head = await this.client.getBlockNumber();
    let from = BigInt(this.store.state.burns.lastBlock) + 1n;

    while (from <= head && !this.stopped) {
      const to = from + this.window - 1n < head ? from + this.window - 1n : head;
      let logs;
      try {
        logs = await this.client.getLogs({
          address: this.token,
          event: transferEvent,
          args: { from: this.wallets, to: [zeroAddress, DEAD_ADDRESS] },
          fromBlock: from,
          toBlock: to,
        });
      } catch (error) {
        if (this.window > MIN_WINDOW && !/rate limit|429|too many requests/i.test(shortError(error))) {
          this.window = this.window / 2n > MIN_WINDOW ? this.window / 2n : MIN_WINDOW;
          continue;
        }
        throw error;
      }

      if (logs.length) {
        const burns: BurnRecord[] = [];
        for (const entry of logs) {
          const { from: sender, to: target, value } = entry.args;
          if (!sender || !target || value === undefined || value === 0n) continue;
          const block = await this.client.getBlock({ blockNumber: entry.blockNumber });
          burns.push({
            t: Number(block.timestamp),
            from: sender.toLowerCase(),
            tokens: Number(formatEther(value)),
            tx: entry.transactionHash,
            how: target === zeroAddress ? 'burn' : 'dead',
          });
        }
        const before = this.store.state.burns.items.length;
        this.store.addBurns(burns, this.isPulseBurn);
        const added = this.store.state.burns.items.length - before;
        if (added > 0) log.info('burns outside the pulses', { found: added, total: this.store.state.burns.items.length });
      }
      this.store.state.burns.lastBlock = String(to);
      this.store.save();
      from = to + 1n;
      if (this.window < MAX_WINDOW) this.window *= 2n;
    }
  }
}
