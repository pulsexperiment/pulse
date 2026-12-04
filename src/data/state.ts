import { config } from '../config';
import type { State } from '../types';

export function explorerAddress(address: string): string {
  return address ? `${config.links.explorer}/account/${address}` : '';
}

export function emptyState(demo: boolean): State {
  return {
    ready: false,
    demo,
    prelaunch: false,
    stale: false,
    armed: true,
    clockOffsetMs: 0,

    tokenAddress: config.tokenAddress,
    engineWallet: config.engineWallet,
    rules: { ...config.rules },

    priceUsd: 0,
    priceQuote: 0,
    usdPerQuote: 0,
    mcapUsd: 0,
    realMcapUsd: 0,
    supply: 0,
    supply0: 1_000_000_000,
    burned: 0,
    burnedPct: 0,
    marketUpdatedAt: 0,
    graduated: true,
    curveProgress: 1,

    potEscrow: 0,
    potAccruing: 0,
    potEstTokens: 0,

    nextPulseAt: 0,
    pulsesRun: 0,
    totalSpent: 0,
    totalBurned: 0,
    lastPulse: null,

    links: {
      buy: config.links.buy,
      explorerToken: explorerAddress(config.tokenAddress),
      explorerWallet: explorerAddress(config.engineWallet),
      tx: `${config.links.explorer}/tx/`,
    },

    pulses: [],
    burns: [],
    trades: [],
    chart: { points: [], pulses: [] },
    rev: { pulses: 0, trades: 0, chart: 0 },
  };
}
