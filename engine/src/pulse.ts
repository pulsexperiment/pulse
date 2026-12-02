/**
 * The money rules of a pulse, as plain functions with no I/O, so they can be
 * tested on their own. All amounts are wei of HYPE.
 *
 * The engine keeps a small ledger next to its wallet balance:
 *   escrow   pulse money that was claimed but not spent yet
 *   devHeld  the dev share that was claimed but not forwarded yet
 * The gas reserve is never spent, by the pulse or by the dev forward.
 */

const BPS = 10_000n;
const max0 = (value: bigint): bigint => (value > 0n ? value : 0n);
const min = (a: bigint, b: bigint): bigint => (a < b ? a : b);

/** Basis points for a percentage such as 50 or 33.33. */
export function toBps(pct: number): bigint {
  return BigInt(Math.round(pct * 100));
}

/** How a claimed amount splits between the pulse and the dev wallet. */
export function splitClaim(amount: bigint, sharePct: number): { toPulse: bigint; toDev: bigint } {
  const toPulse = (amount * toBps(sharePct)) / BPS;
  return { toPulse, toDev: amount - toPulse };
}

/** What may be forwarded to the dev wallet now, without touching the gas reserve. */
export function forwardAmount(devHeld: bigint, balance: bigint, gasReserve: bigint, hasDevWallet: boolean): bigint {
  if (!hasDevWallet) return 0n;
  return min(devHeld, max0(balance - gasReserve));
}

/** What the pulse may spend now: its own money, never the dev share or the gas reserve. */
export function spendAmount(escrow: bigint, devHeld: bigint, balance: bigint, gasReserve: bigint): bigint {
  return min(escrow, max0(balance - gasReserve - devHeld));
}

/**
 * True when a buy was turned down because the price moved since its quote:
 * Montra's router refuses a buy that would deliver less than its minimum
 * (TooLittleReceived, selector 0x4e86d23a). Such a buy cost nothing and
 * changed nothing, so it can be quoted again and retried.
 */
export function priceMoved(message: string): boolean {
  return /TooLittleReceived|4e86d23a|too little received/i.test(message);
}

/** Smallest acceptable output for a quoted buy. */
export function minAmountOut(quoted: bigint, slippagePct: number): bigint {
  return (quoted * (BPS - toBps(slippagePct))) / BPS;
}

export interface PlanInput {
  /** Creator fees waiting on Montra right now. */
  claimable: bigint;
  escrow: bigint;
  devHeld: bigint;
  /** Engine wallet balance before the pulse. Null skips the wallet checks (dry run without a wallet). */
  balance: bigint | null;
  sharePct: number;
  minBuy: bigint;
  gasReserve: bigint;
  hasDevWallet: boolean;
}

export interface Plan {
  claim: boolean;
  /** The pulse's part of the claim. */
  toPulse: bigint;
  /** The dev wallet's part of the claim. */
  toDev: bigint;
  forwardDev: bigint;
  spend: bigint;
  escrowAfter: bigint;
  devHeldAfter: bigint;
  status: 'buy' | 'rolled';
  /** Why a pulse rolls over: too little money, or the wallet is down to its gas reserve. */
  reason: 'below-minimum' | 'gas-reserve' | null;
}

/**
 * Decides one pulse. Fees are only claimed when the pulse's share, plus any
 * escrow, reaches the minimum; until then they wait on Montra.
 */
export function planPulse(input: PlanInput): Plan {
  const { toPulse, toDev } = splitClaim(input.claimable, input.sharePct);
  const pulseMoney = input.escrow + toPulse;

  if (pulseMoney < input.minBuy) {
    const forwardDev =
      input.balance === null
        ? input.hasDevWallet
          ? input.devHeld
          : 0n
        : forwardAmount(input.devHeld, input.balance, input.gasReserve, input.hasDevWallet);
    return {
      claim: false,
      toPulse: 0n,
      toDev: 0n,
      forwardDev,
      spend: 0n,
      escrowAfter: input.escrow,
      devHeldAfter: input.devHeld - forwardDev,
      status: 'rolled',
      reason: 'below-minimum',
    };
  }

  const claim = input.claimable > 0n;
  const devTotal = input.devHeld + toDev;
  let forwardDev = input.hasDevWallet ? devTotal : 0n;
  let spend = pulseMoney;

  if (input.balance !== null) {
    const balance = input.balance + input.claimable;
    forwardDev = forwardAmount(devTotal, balance, input.gasReserve, input.hasDevWallet);
    spend = spendAmount(pulseMoney, devTotal, balance, input.gasReserve);
  }

  const devHeldAfter = devTotal - forwardDev;
  if (spend < input.minBuy) {
    return {
      claim,
      toPulse,
      toDev,
      forwardDev,
      spend: 0n,
      escrowAfter: pulseMoney,
      devHeldAfter,
      status: 'rolled',
      reason: 'gas-reserve',
    };
  }

  return {
    claim,
    toPulse,
    toDev,
    forwardDev,
    spend,
    escrowAfter: pulseMoney - spend,
    devHeldAfter,
    status: 'buy',
    reason: null,
  };
}

/** What stops the engine from running real pulses. */
export type Blocker = 'no-key' | 'not-fee-recipient' | 'no-gas';

/**
 * Whether real pulses can run, and if not, why. The engine is armed when it
 * has its key, Montra pays the pool's creator fees to that wallet, and the
 * wallet can pay for gas. A dry run sends nothing, so nothing blocks it.
 */
export function armBlocker(input: {
  dryRun: boolean;
  engine: string | null;
  feeRecipient: string | null;
  balance: bigint;
  minGas: bigint;
}): Blocker | null {
  if (input.dryRun) return null;
  if (!input.engine) return 'no-key';
  if (!input.feeRecipient || input.feeRecipient.toLowerCase() !== input.engine.toLowerCase()) return 'not-fee-recipient';
  if (input.balance < input.minGas) return 'no-gas';
  return null;
}

/** Next start of an interval strictly after `now` (both unix seconds). Pulses land on round times. */
export function nextSlot(now: number, intervalSec: number): number {
  return (Math.floor(now / intervalSec) + 1) * intervalSec;
}
