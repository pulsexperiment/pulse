/**
 * Everything the engine reads from the environment. Values are checked here
 * once, so the rest of the code can trust them.
 */
import { Keypair, PublicKey } from '@solana/web3.js';
import bs58 from 'bs58';

export const LAMPORTS_PER_SOL = 1_000_000_000n;
/** Wrapped SOL: the quote side of a SOL pair. */
export const WSOL_MINT = 'So11111111111111111111111111111111111111112';
/** Public RPCs that need no key. Enough to run on; a private RPC lands transactions more reliably. */
export const SOLANA_RPC = 'https://api.mainnet-beta.solana.com,https://solana-rpc.publicnode.com';
export const STONKFUN_URL = 'https://stonkfun.xyz';

export interface Config {
  /** RPCs to use, in order of preference. */
  rpcUrls: string[];
  /** The $PULSE mint. */
  mint: string;

  dryRun: boolean;
  /** Present only when the engine may send transactions. Never logged. */
  keypair: Keypair | null;
  /** The engine wallet: derived from the key, or ENGINE_ADDRESS in a dry run. */
  engineAddress: string | null;
  /** Receives the share of the fees that is not pulsed. Null: it stays in the engine wallet. */
  devWallet: string | null;

  intervalSec: number;
  /** Share of the creator fees that goes into each pulse, in percent. */
  sharePct: number;
  /** Smallest pulse, in lamports. Below it the fees wait for the next pulse. */
  minBuy: bigint;
  /** SOL always left in the engine wallet for network fees and rent, in lamports. */
  reserve: bigint;
  slippagePct: number;
  /** Below this balance the engine wallet cannot pay for a pulse's transactions, in lamports. */
  minFee: bigint;
  /** The dev share is forwarded once it reaches this much, in lamports. */
  devForwardMin: bigint;
  /** Priority fee, in micro-lamports per compute unit. */
  priorityFee: number;

  port: number;
  dataDir: string;
  corsOrigin: string;
  explorerUrl: string;
  stonkfunUrl: string;
}

const read = (name: string, fallback = ''): string => (process.env[name] ?? fallback).trim();

function number(name: string, fallback: number, min: number, max: number): number {
  const raw = read(name);
  if (!raw) return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < min || value > max) {
    throw new Error(`${name} must be a number from ${min} to ${max}, got "${raw}"`);
  }
  return value;
}

function flag(name: string, fallback: boolean): boolean {
  const raw = read(name).toLowerCase();
  if (!raw) return fallback;
  if (['1', 'true', 'yes', 'on'].includes(raw)) return true;
  if (['0', 'false', 'no', 'off'].includes(raw)) return false;
  throw new Error(`${name} must be true or false, got "${raw}"`);
}

/** True for a Solana address: 32 bytes in base58. Unlike an EVM address, its letters' case matters. */
export function isAddress(value: string): boolean {
  if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(value)) return false;
  try {
    return new PublicKey(value).toBase58() === value;
  } catch {
    return false;
  }
}

function address(name: string): string | null {
  const raw = read(name);
  if (!raw) return null;
  if (!isAddress(raw)) throw new Error(`${name} is not a Solana address: "${raw}"`);
  return raw;
}

/** An amount of SOL such as 0.01, as lamports. */
export function parseSol(raw: string, name = 'amount'): bigint {
  if (!/^\d+(\.\d{1,9})?$/.test(raw)) throw new Error(`${name} must be an amount of SOL like 0.01, got "${raw}"`);
  const [whole, fraction = ''] = raw.split('.');
  return BigInt(whole) * LAMPORTS_PER_SOL + BigInt(fraction.padEnd(9, '0'));
}

const sol = (name: string, fallback: string): bigint => parseSol(read(name, fallback), name);

/** Lamports as a plain number of SOL, for display. */
export function toSol(lamports: bigint): number {
  return Number(lamports) / 1e9;
}

/** RPC_URL may list several, comma separated. The first that answers is used. */
export function readRpcUrls(): string[] {
  return read('RPC_URL', SOLANA_RPC)
    .split(',')
    .map((url) => url.trim())
    .filter(Boolean);
}

/**
 * Reads a wallet's secret key in either form a Solana wallet gives it out:
 * base58 text (Phantom, Solflare), or a JSON list of 64 numbers (solana-keygen).
 * Throws a message that never contains the key.
 */
export function parseSecretKey(raw: string): Keypair {
  const text = raw.trim();
  let bytes: Uint8Array;
  try {
    bytes = text.startsWith('[') ? Uint8Array.from(JSON.parse(text) as number[]) : bs58.decode(text);
  } catch {
    throw new Error('ENGINE_SECRET_KEY could not be read: it must be the base58 key a wallet exports, or a list of 64 numbers.');
  }
  try {
    if (bytes.length === 64) return Keypair.fromSecretKey(bytes);
    if (bytes.length === 32) return Keypair.fromSeed(bytes);
  } catch {
    throw new Error('ENGINE_SECRET_KEY is not a valid Solana key.');
  }
  throw new Error(`ENGINE_SECRET_KEY has ${bytes.length} bytes; a Solana key has 64 (or 32 for a seed).`);
}

/** The engine wallet's key, if ENGINE_SECRET_KEY is set. The key is never logged. */
export function readEngineKey(): Keypair | null {
  const raw = read('ENGINE_SECRET_KEY');
  return raw ? parseSecretKey(raw) : null;
}

/** The engine wallet's address: from its key, or ENGINE_ADDRESS when there is no key (dry runs, and before the key is set). */
export function readEngineAddress(): string | null {
  return readEngineKey()?.publicKey.toBase58() ?? address('ENGINE_ADDRESS');
}

/** The rules a pulse follows. Read on their own so the pre-launch API can show them too. */
export function readRules(): Pick<Config, 'intervalSec' | 'sharePct' | 'minBuy' | 'reserve' | 'slippagePct'> {
  return {
    intervalSec: number('INTERVAL_SEC', 300, 30, 86_400),
    sharePct: number('FEE_SHARE_PCT', 50, 0, 100),
    minBuy: sol('MIN_BUY_SOL', '0.01'),
    reserve: sol('FEE_RESERVE_SOL', '0.02'),
    slippagePct: number('SLIPPAGE_PCT', 5, 0, 50),
  };
}

export function loadConfig(): Config {
  const mint = address('TOKEN_MINT');
  if (!mint) throw new Error('TOKEN_MINT is not set. Set it to the $PULSE mint address on Solana.');

  // DRY_RUN=false without a key is allowed: the engine follows the token and
  // serves the site, and runs no pulses until the key is set.
  const dryRun = flag('DRY_RUN', true);
  const keypair = readEngineKey();

  return {
    rpcUrls: readRpcUrls(),
    mint,
    dryRun,
    keypair,
    engineAddress: keypair?.publicKey.toBase58() ?? address('ENGINE_ADDRESS'),
    devWallet: address('DEV_WALLET'),
    ...readRules(),
    minFee: sol('MIN_FEE_SOL', '0.003'),
    devForwardMin: sol('DEV_FORWARD_MIN_SOL', '0.02'),
    priorityFee: number('PRIORITY_FEE_MICROLAMPORTS', 100_000, 0, 50_000_000),
    port: number('PORT', 8787, 1, 65_535),
    dataDir: read('DATA_DIR', './data'),
    corsOrigin: read('CORS_ORIGIN', '*'),
    explorerUrl: read('EXPLORER_URL', 'https://solscan.io').replace(/\/+$/, ''),
    stonkfunUrl: read('STONKFUN_URL', STONKFUN_URL).replace(/\/+$/, ''),
  };
}
