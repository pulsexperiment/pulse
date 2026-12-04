/**
 * The money rules of a pulse, as plain functions with no I/O, so they can be
 * tested on their own. All amounts are lamports of SOL.
 *
 * The engine keeps a small ledger next to its wallet balance:
 *   escrow   pulse money that came in and was not spent yet
 *   devHeld  the dev share that came in and was not forwarded yet
 * The fee reserve is never spent, by the pulse or by the dev forward.
 *
 * On StonkFun creator fees reach the wallet by themselves, so "claimable"
 * below is the fees that arrived since the last pulse: already in the wallet,
 * not yet in the ledger.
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
 * the pool refuses a buy that would deliver less than its minimum. Such a buy
 * cost only its network fee and changed nothing else, so it can be quoted
 * again and retried.
 */
export function priceMoved(message: string): boolean {
  return /slippage|ExceededSlippage|TooLittleOutput|too little (output|received)|minimum amount out|0x1771\b/i.test(message);
}

/** Smallest acceptable output for a quoted buy. */
export function minAmountOut(quoted: bigint, slippagePct: number): bigint {
  return (quoted * (BPS - toBps(slippagePct))) / BPS;
}

export interface PlanInput {
  /** Creator fees that arrived since the last pulse and are not in the ledger yet. */
  claimable: bigint;
  escrow: bigint;
  devHeld: bigint;
  /** Engine wallet balance without `claimable`. Null skips the wallet checks (dry run without a wallet). */
  balance: bigint | null;
  sharePct: number;
  minBuy: bigint;
  gasReserve: bigint;
  hasDevWallet: boolean;
}

export interface Plan {
  /** True when new fees were booked into the ledger. */
  claim: boolean;
  /** The pulse's part of the new fees. */
  toPulse: bigint;
  /** The dev wallet's part of the new fees. */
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
 * Decides one pulse. The fees that came in are split and booked either way;
 * a buy happens once the pulse's money reaches the minimum.
 */
export function planPulse(input: PlanInput): Plan {
  const { toPulse, toDev } = splitClaim(input.claimable, input.sharePct);
  const pulseMoney = input.escrow + toPulse;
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
  if (pulseMoney < input.minBuy) {
    // Too little for a buy. The fees are in the wallet already, so they are booked and wait in the ledger.
    return {
      claim,
      toPulse,
      toDev,
      forwardDev,
      spend: 0n,
      escrowAfter: pulseMoney,
      devHeldAfter,
      status: 'rolled',
      reason: 'below-minimum',
    };
  }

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
 * has its key, its wallet is the one StonkFun pays the coin's creator fees to
 * (the wallet that launched it), and the wallet can pay network fees. A dry
 * run sends nothing, so nothing blocks it. Solana addresses are case
 * sensitive, so they are compared exactly.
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
  if (!input.feeRecipient || input.feeRecipient !== input.engine) return 'not-fee-recipient';
  if (input.balance < input.minGas) return 'no-gas';
  return null;
}

/** Next start of an interval strictly after `now` (both unix seconds). Pulses land on round times. */
export function nextSlot(now: number, intervalSec: number): number {
  return (Math.floor(now / intervalSec) + 1) * intervalSec;
}
