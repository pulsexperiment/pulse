/**
 * Market numbers that are not in the trade index: HYPE in USD (from
 * Hyperliquid's public info API) and the token's live supply.
 */
import { formatEther, type Address, type PublicClient } from 'viem';
import { log, shortError } from './log.ts';
import { DEAD_ADDRESS, tokenAbi } from './montra.ts';

const HYPERLIQUID_INFO = 'https://api.hyperliquid.xyz/info';

export class Market {
  usdPerQuote = 0;
  supply = 0;
  /** Tokens parked at the dead address: out of circulation, still in the supply. */
  dead = 0;
  updatedAt = 0;

  private readonly client: PublicClient;
  private readonly token: Address;
  private timers: NodeJS.Timeout[] = [];

  constructor(client: PublicClient, token: Address) {
    this.client = client;
    this.token = token;
  }

  async start(): Promise<void> {
    await Promise.all([this.refreshUsd(), this.refreshSupply()]);
    this.timers.push(setInterval(() => void this.refreshUsd(), 30_000));
    this.timers.push(setInterval(() => void this.refreshSupply(), 15_000));
  }

  stop(): void {
    for (const timer of this.timers) clearInterval(timer);
  }

  async refreshUsd(): Promise<void> {
    try {
      const response = await fetch(HYPERLIQUID_INFO, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ type: 'allMids' }),
        signal: AbortSignal.timeout(8_000),
      });
      if (!response.ok) throw new Error(`Hyperliquid answered ${response.status}`);
      const mids = (await response.json()) as Record<string, string>;
      const price = Number(mids.HYPE);
      if (!Number.isFinite(price) || price <= 0) throw new Error('no HYPE price in the response');
      this.usdPerQuote = price;
      this.updatedAt = Math.floor(Date.now() / 1000);
    } catch (error) {
      log.warn('HYPE price not updated', shortError(error));
    }
  }

  async refreshSupply(): Promise<void> {
    try {
      const [supply, dead] = await Promise.all([
        this.client.readContract({ address: this.token, abi: tokenAbi, functionName: 'totalSupply' }),
        this.client.readContract({ address: this.token, abi: tokenAbi, functionName: 'balanceOf', args: [DEAD_ADDRESS] }),
      ]);
      this.supply = Number(formatEther(supply));
      this.dead = Number(formatEther(dead));
      this.updatedAt = Math.floor(Date.now() / 1000);
    } catch (error) {
      log.warn('supply not updated', shortError(error));
    }
  }
}
