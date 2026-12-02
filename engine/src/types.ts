/** Records the engine keeps. HYPE and token amounts are plain numbers for display; the ledger keeps exact wei. */

export interface PulseRecord {
  id: number;
  /** Scheduled time, unix seconds. */
  t: number;
  status: 'burned' | 'rolled' | 'failed';
  dry: boolean;
  /** Pulse money available: escrow plus the pulse's share of what was claimable. */
  pot: number;
  claimed: number;
  spent: number;
  tokensBurned: number;
  devSent: number;
  claimTx: string | null;
  devTx: string | null;
  buyTx: string | null;
  burnTx: string | null;
  note: string | null;
  /** Why a pulse rolled over. 'launch-fee': Montra's anti-snipe fee on buys was still too high. */
  reason?: 'below-minimum' | 'gas-reserve' | 'launch-fee' | 'in-flight' | null;
  finishedAt: number;
}

/** $PULSE destroyed outside a pulse by one of the project's own wallets: burned, or sent to the dead address. */
export interface BurnRecord {
  t: number;
  from: string;
  tokens: number;
  tx: string;
  /** 'burn' lowers the supply; 'dead' parks the tokens at 0x…dEaD for good. */
  how: 'burn' | 'dead';
}

export interface Trade {
  t: number;
  side: 'buy' | 'sell';
  /** HYPE paid or received. */
  quote: number;
  tokens: number;
  /** Price per token in HYPE after the trade. */
  priceQuote: number;
  usdPerQuote: number;
  wallet: string;
  tx: string;
  /** True for the engine's own pulse buys. */
  engine: boolean;
}

/** One chart point per swap: time, USD price, side, HYPE size. */
export interface Point {
  t: number;
  c: number;
  s: 'buy' | 'sell';
  q: number;
}
