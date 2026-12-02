/**
 * Everything that changes between "preview" and "launched" lives here and is
 * read from Vite env vars, so going live is a matter of setting variables on
 * the host, not editing code. See .env.example.
 */
const env = import.meta.env as Record<string, string | undefined>;
const read = (key: string, fallback = ''): string => (env[key] ?? fallback).trim();
const trimSlash = (url: string): string => url.replace(/\/+$/, '');

export const config = {
  name: 'PULSE',
  symbol: 'PULSE',
  chain: 'Elysium',
  chainId: 99901,
  launchpad: 'Montra',
  /** Gas and quote asset on Elysium. */
  quote: 'HYPE',

  /** Base URL of the engine API. Empty means the site runs on simulated data. */
  apiBase: trimSlash(read('VITE_API_BASE')),
  tokenAddress: read('VITE_TOKEN_ADDRESS'),
  engineWallet: read('VITE_ENGINE_WALLET'),

  links: {
    buy: read('VITE_BUY_URL'),
    pad: trimSlash(read('VITE_PAD_URL')),
    montra: read('VITE_MONTRA_URL', 'https://montramarkets.xyz'),
    x: read('VITE_X_URL'),
    /** The public repository with this site and the engine. */
    code: read('VITE_CODE_URL'),
    explorer: trimSlash(read('VITE_EXPLORER_URL', 'https://elysium.kinetiq.xyz')),
  },

  /** Engine defaults. The live API overrides these with the engine's own values. */
  rules: {
    intervalSec: 300,
    minBuy: 0.05,
    gasReserve: 0.1,
    slippagePct: 5,
  },

  /** How a launchpad coin's fees are split on every pulse. */
  split: { coin: 90, pulse: 7, pad: 3 },

  /**
   * Parts of the page that are switched on over time. Anything marked
   * data-feature="name" in index.html stays off until VITE_SHOW_<NAME>=true.
   */
  features: {
    launchpad: read('VITE_SHOW_LAUNCHPAD') === 'true',
  } as Record<string, boolean>,
} as const;

export const isDemo = config.apiBase === '';
