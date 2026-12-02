/**
 * Everything the engine reads from the environment. Values are checked here
 * once, so the rest of the code can trust them.
 */
import { getAddress, isAddress, isHex, parseEther, type Address, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

export const ELYSIUM_CHAIN_ID = 99901;
export const MONTRA_REGISTRY: Address = '0xF1E2FA75422F889e565F3142bdbf60B28dce2aa7';

export const MONTRA_RPC = 'https://rpc.montramarkets.xyz';
export const ELYSIUM_RPC = 'https://rpc.elysium.kinetiq.xyz';

export interface Config {
  /** RPCs to read from, in order of preference. */
  rpcUrls: string[];
  /** Where transactions are sent. Montra's RPC, which gets them to Elysium's sequencer. */
  sendRpcUrl: string;
  /** Tried only when sendRpcUrl did not take a transaction. Empty: no second route. */
  sendFallbackRpcUrl: string;
  registry: Address;
  token: Address;
  /** Only needed if the launch lookup should be skipped. */
  poolId: Hex | null;
  /** First block to look at when finding the launch and indexing trades. */
  startBlock: bigint;

  dryRun: boolean;
  /** Present only when the engine may send transactions. Never logged. */
  privateKey: Hex | null;
  /** The engine wallet: derived from the key, or ENGINE_ADDRESS in a dry run. */
  engineAddress: Address | null;
  /** Receives the share of the fees that is not pulsed. Null: it stays in the engine wallet. */
  devWallet: Address | null;
  /** More wallets whose own burns are listed next to the pulses, besides the token's creator and DEV_WALLET. */
  extraBurnWallets: Address[];

  intervalSec: number;
  /** Share of the claimed creator fees that goes into each pulse, in percent. */
  sharePct: number;
  /** Smallest pulse, in wei of HYPE. Below it the fees wait for the next pulse. */
  minBuy: bigint;
  /** HYPE always left in the engine wallet for gas, in wei. */
  gasReserve: bigint;
  slippagePct: number;
  /** A pulse waits while Montra charges buys more than this, as it does right after a launch with an anti-snipe fee. */
  maxBuyFeePct: number;
  /** Below this balance the engine wallet cannot pay for a pulse's transactions, in wei. */
  minGas: bigint;
  /** The dev share is forwarded once it reaches this much, in wei, so small amounts do not each cost a transaction. */
  devForwardMin: bigint;

  port: number;
  dataDir: string;
  corsOrigin: string;
  explorerUrl: string;
  montraUrl: string;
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

function address(name: string): Address | null {
  const raw = read(name);
  if (!raw) return null;
  if (!isAddress(raw, { strict: false })) throw new Error(`${name} is not an address: "${raw}"`);
  return getAddress(raw);
}

function hype(name: string, fallback: string): bigint {
  const raw = read(name, fallback);
  if (!/^\d+(\.\d{1,18})?$/.test(raw)) throw new Error(`${name} must be an amount of HYPE like 0.05, got "${raw}"`);
  return parseEther(raw);
}

/** RPC_URL may list several, comma separated. Reads go to the first that answers. */
export function readRpcUrls(): string[] {
  return read('RPC_URL', `${MONTRA_RPC},${ELYSIUM_RPC}`)
    .split(',')
    .map((url) => url.trim())
    .filter(Boolean);
}

function addresses(name: string): Address[] {
  return read(name)
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean)
    .map((value) => {
      if (!isAddress(value, { strict: false })) throw new Error(`${name} has a value that is not an address: "${value}"`);
      return getAddress(value);
    });
}

/** The engine wallet's key and address, if ENGINE_PRIVATE_KEY is set. The key is never logged. */
export function readEngineKey(): { privateKey: Hex; address: Address } | null {
  const rawKey = read('ENGINE_PRIVATE_KEY');
  if (!rawKey) return null;
  const key = (rawKey.startsWith('0x') ? rawKey : `0x${rawKey}`) as Hex;
  if (!/^0x[0-9a-fA-F]{64}$/.test(key)) throw new Error('ENGINE_PRIVATE_KEY is not a valid private key.');
  return { privateKey: key, address: privateKeyToAccount(key).address };
}

export function loadConfig(): Config {
  const token = address('TOKEN_ADDRESS');
  if (!token) {
    throw new Error('TOKEN_ADDRESS is not set. Set it to the $PULSE contract address on Elysium.');
  }

  const rawPoolId = read('POOL_ID');
  if (rawPoolId && !(isHex(rawPoolId) && rawPoolId.length === 66)) {
    throw new Error('POOL_ID must be a 32-byte hex value.');
  }

  // DRY_RUN=false without a key is allowed: the engine follows the token and
  // serves the site, and runs no pulses until the key is set.
  const dryRun = flag('DRY_RUN', true);
  const engineKey = readEngineKey();
  const privateKey = engineKey?.privateKey ?? null;
  const engineAddress = engineKey?.address ?? address('ENGINE_ADDRESS');

  return {
    rpcUrls: readRpcUrls(),
    sendRpcUrl: read('SEND_RPC_URL', MONTRA_RPC),
    sendFallbackRpcUrl: read('SEND_FALLBACK_RPC_URL', ELYSIUM_RPC),
    registry: address('MONTRA_REGISTRY') ?? MONTRA_REGISTRY,
    token,
    poolId: rawPoolId ? (rawPoolId as Hex) : null,
    startBlock: BigInt(number('START_BLOCK', 0, 0, Number.MAX_SAFE_INTEGER)),

    dryRun,
    privateKey,
    engineAddress,
    devWallet: address('DEV_WALLET'),
    extraBurnWallets: addresses('DEV_BURN_WALLETS'),

    intervalSec: number('INTERVAL_SEC', 300, 30, 86_400),
    // PULSE_SHARE_PCT is the old name, still read so existing setups keep working.
    sharePct: number('FEE_SHARE_PCT', number('PULSE_SHARE_PCT', 50, 0, 100), 0, 100),
    minBuy: hype('MIN_BUY_HYPE', '0.05'),
    gasReserve: hype('GAS_RESERVE_HYPE', '0.1'),
    slippagePct: number('SLIPPAGE_PCT', 5, 0, 50),
    maxBuyFeePct: number('MAX_BUY_FEE_PCT', 10, 1, 100),
    minGas: hype('MIN_GAS_HYPE', '0.001'),
    devForwardMin: hype('DEV_FORWARD_MIN_HYPE', '0.02'),

    port: number('PORT', 8787, 1, 65_535),
    dataDir: read('DATA_DIR', './data'),
    corsOrigin: read('CORS_ORIGIN', '*'),
    explorerUrl: read('EXPLORER_URL', 'https://elysium.kinetiq.xyz').replace(/\/+$/, ''),
    montraUrl: read('MONTRA_URL', 'https://montramarkets.xyz').replace(/\/+$/, ''),
  };
}
