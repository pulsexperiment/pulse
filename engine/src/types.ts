/** Records the engine keeps. SOL and token amounts are plain numbers for display; the ledger keeps exact lamports. */

export interface PulseRecord {
  id: number;
  /** Scheduled time, unix seconds. */
  t: number;
  status: 'burned' | 'rolled' | 'failed';
  dry: boolean;
  /** Pulse money available: what was already waiting plus the pulse's share of the fees that came in. */
  pot: number;
  /** Creator fees that reached the wallet since the pulse before. */
  claimed: number;
  spent: number;
  tokensBurned: number;
  devSent: number;
  /** Always null on StonkFun, where fees arrive by themselves. Kept so the site's reader and old records keep their shape. */
  claimTx: string | null;
  devTx: string | null;
  buyTx: string | null;
  burnTx: string | null;
  note: string | null;
  /** Why a pulse rolled over. */
  reason?: 'below-minimum' | 'gas-reserve' | 'in-flight' | null;
  finishedAt: number;
}

/** $PULSE destroyed outside a pulse by one of the project's own wallets. */
export interface BurnRecord {
  t: number;
  from: string;
  tokens: number;
  tx: string;
  how: 'burn' | 'dead';
}

export interface Trade {
  t: number;
  side: 'buy' | 'sell';
  /** SOL paid or received. */
  quote: number;
  tokens: number;
  /** Price per token in SOL after the trade. */
  priceQuote: number;
  usdPerQuote: number;
  wallet: string;
  tx: string;
  /** True for the engine's own pulse buys. */
  engine: boolean;
}

/** One chart point: time, USD price, side, SOL size. */
export interface Point {
  t: number;
  c: number;
  s: 'buy' | 'sell';
  q: number;
}
