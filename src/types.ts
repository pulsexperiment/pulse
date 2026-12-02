/** One cycle of the engine: claim the fees, buy once, burn what the buy returned. */
export interface Pulse {
  id: number;
  /** Unix seconds. */
  t: number;
  status: 'burned' | 'rolled' | 'failed';
  /** Fees (HYPE) that were available when the pulse ran. */
  pot: number;
  /** Quote asset (HYPE) spent on the buy. */
  spent: number;
  tokensBurned: number;
  claimTx: string | null;
  buyTx: string | null;
  burnTx: string | null;
  note: string | null;
  /** Why a pulse rolled over, when the engine says: 'launch-fee', 'in-flight', 'below-minimum', 'gas-reserve'. */
  reason: string | null;
}

/** $PULSE destroyed outside a pulse by one of the project's own wallets, read from the chain by the engine. */
export interface Burn {
  /** Unix seconds. */
  t: number;
  from: string;
  tokens: number;
  tx: string;
  /** 'burn' lowered the supply; 'dead' sent the tokens to the dead address. */
  how: 'burn' | 'dead';
}

export interface Trade {
  id: string;
  t: number;
  side: 'buy' | 'sell';
  /** Size in the quote asset (HYPE). */
  quote: number;
  tokens: number;
  wallet: string;
  tx: string | null;
}

export interface ChartPoint {
  t: number;
  /** Price in USD. */
  c: number;
  /** Trade size in the quote asset (HYPE), for the volume bars. */
  q?: number;
}

export interface ChartPulse {
  id: number;
  t: number;
  spent: number;
  tokens: number;
}

export interface Rules {
  intervalSec: number;
  minBuy: number;
  gasReserve: number;
  slippagePct: number;
}

export interface State {
  ready: boolean;
  demo: boolean;
  /** True until $PULSE is launched: the page shows the real, empty state. */
  prelaunch: boolean;
  /** True when the last poll failed and the numbers may be behind. */
  stale: boolean;
  /** False while the token is live but the engine cannot run pulses yet. */
  armed: boolean;
  /** Milliseconds to add to Date.now() to get the engine's clock. */
  clockOffsetMs: number;

  tokenAddress: string;
  engineWallet: string;
  rules: Rules;

  priceUsd: number;
  priceQuote: number;
  usdPerQuote: number;
  mcapUsd: number;
  realMcapUsd: number;
  supply: number;
  supply0: number;
  burned: number;
  burnedPct: number;
  marketUpdatedAt: number;
  graduated: boolean;
  curveProgress: number;

  /** Fees already claimed and waiting in the engine wallet. */
  potEscrow: number;
  /** Fees still accruing in the pool, claimed at the next pulse. */
  potAccruing: number;
  /** Tokens the next pulse would burn at the current price. */
  potEstTokens: number;

  nextPulseAt: number;
  pulsesRun: number;
  totalSpent: number;
  totalBurned: number;
  lastPulse: Pulse | null;

  links: {
    buy: string;
    explorerToken: string;
    explorerWallet: string;
    tx: string;
  };

  pulses: Pulse[];
  /** Burns by the project's own wallets outside the pulses, newest first. */
  burns: Burn[];
  trades: Trade[];
  chart: { points: ChartPoint[]; pulses: ChartPulse[] };

  /** Bumped whenever the matching collection changes, so views can skip work. */
  rev: { pulses: number; trades: number; chart: number };
}

export interface SourceEvent {
  /** Set when a pulse has just finished. */
  pulse?: Pulse;
}

export type Listener = (state: State, event: SourceEvent) => void;

export interface Source {
  state: State;
  subscribe(listener: Listener): void;
  start(): void;
}
