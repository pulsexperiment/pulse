/**
 * The JSON the site reads. Field names follow the site's reader
 * (`src/data/live.ts` in the repo root). Built from a plain snapshot, so the
 * shapes can be tested without a chain.
 *
 * The fee split is not published: no share setting, no dev wallet, nothing
 * sent to it, and no claimed amount next to the spend. The engine keeps those
 * in its own records.
 */
import type { BurnRecord, Point, PulseRecord, Trade } from './types.ts';

export interface Snapshot {
  now: number;
  dryRun: boolean;
  /** True while pulses can run. False: the token is live, the engine is not armed yet. */
  armed: boolean;
  syncing: boolean;
  chain: string;
  launchpad: string;
  /** What the coin trades against: SOL. */
  quoteSymbol: string;
  /** False while the coin is still on its launch curve. */
  graduated: boolean;
  /** How full the launch curve is, 0 to 1. */
  curveProgress: number;
  token: string;
  name: string;
  symbol: string;
  poolId: string;
  wallet: string | null;
  feeRecipient: string | null;
  rules: { intervalSec: number; minBuy: number; gasReserve: number; slippagePct: number };

  priceQuote: number;
  usdPerQuote: number;
  supply0: number;
  supply: number;
  /** Tokens parked at the dead address: still in the supply, gone for good. */
  dead: number;
  marketUpdatedAt: number;
  /** Burns by the project's own wallets outside the pulses, oldest first. */
  burns: BurnRecord[];

  /** SOL: pulse money held by the engine, and the pulse's share of fees seen but not booked yet. */
  escrow: number;
  accruing: number;

  nextPulseAt: number;
  pulsesRun: number;
  totalSpent: number;
  totalBurned: number;
  lastPulse: PulseRecord | null;

  links: { buy: string; explorer: string; wallet: string; tx: string };
}

export function tokenPayload(s: Snapshot): Record<string, unknown> {
  const priceUsd = s.priceQuote * s.usdPerQuote;
  // Burned for good: what left the supply, plus what sits at the dead address.
  const burned = Math.max(0, s.supply0 - s.supply) + s.dead;
  const circulating = Math.max(0, s.supply - s.dead);
  return {
    started: true,
    syncing: s.syncing,
    dryRun: s.dryRun,
    armed: s.armed,
    chain: s.chain,
    launchpad: s.launchpad,
    token: s.token,
    name: s.name,
    symbol: s.symbol,
    poolId: s.poolId,
    wallet: s.wallet,
    feeRecipient: s.feeRecipient,
    quoteSymbol: s.quoteSymbol,
    rules: s.rules,
    graduated: s.graduated,
    curveProgress: s.curveProgress,

    priceQuote: s.priceQuote,
    priceUsd,
    usdPerQuote: s.usdPerQuote,
    supply0: s.supply0,
    supply: s.supply,
    burned,
    burnedPct: s.supply0 > 0 ? burned / s.supply0 : 0,
    mcapUsd: priceUsd * s.supply0,
    realMcapUsd: priceUsd * circulating,
    marketUpdatedAt: s.marketUpdatedAt,

    pot: {
      escrow: s.escrow,
      accruing: s.accruing,
      estTokens: s.priceQuote > 0 ? (s.escrow + s.accruing) / s.priceQuote : 0,
    },

    nextPulseAt: s.nextPulseAt,
    pulsesRun: s.pulsesRun,
    totalSpent: s.totalSpent,
    totalBurned: s.totalBurned,
    lastPulse: s.lastPulse ? pulsePayload(s.lastPulse) : null,
    burns: s.burns.slice(-60).reverse(),
    links: s.links,
    now: s.now,
  };
}

export function pulsePayload(p: PulseRecord): Record<string, unknown> {
  return {
    id: p.id,
    t: p.t,
    status: p.status,
    dry: p.dry,
    pot: p.pot,
    spent: p.spent,
    tokensBurned: p.tokensBurned,
    claimTx: p.claimTx,
    buyTx: p.buyTx,
    burnTx: p.burnTx,
    reason: p.reason ?? null,
    note: p.note,
    finishedAt: p.finishedAt,
  };
}

/** Newest first, like the site expects. */
export function pulsesPayload(pulses: PulseRecord[], limit = 60): Record<string, unknown>[] {
  return pulses.slice(-limit).reverse().map(pulsePayload);
}

export function tradesPayload(trades: Trade[], limit = 60): Record<string, unknown>[] {
  return trades
    .slice(-limit)
    .reverse()
    .map((t) => ({
      t: t.t,
      side: t.side,
      quote: t.quote,
      tokens: t.tokens,
      usd: t.quote * t.usdPerQuote,
      priceUsd: t.priceQuote * t.usdPerQuote,
      wallet: t.wallet,
      tx: t.tx,
      engine: t.engine,
    }));
}

/** Price points after `since`, and the burned pulses for the bars under the chart. */
export function chartPayload(
  points: Point[],
  pulses: PulseRecord[],
  since: number,
  priceUsd: number,
  now: number,
): Record<string, unknown> {
  return {
    source: 'chain',
    priceUsd,
    now,
    points: since > 0 ? points.filter((p) => p.t > since) : points,
    pulses: pulses
      .filter((p) => p.status === 'burned' && p.t >= since)
      .map((p) => ({ id: p.id, t: p.t, spent: p.spent, tokens: p.tokensBurned })),
  };
}
