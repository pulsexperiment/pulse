/**
 * Before launch there is no token to follow, so the engine runs this instead:
 * the same API paths, answering `started: false`. The site sees that, shows
 * its pre-launch state and checks back.
 *
 * With LAUNCH_AFTER_BLOCK set it also watches Montra for the launch
 * (launch.ts) and hands the token to the engine the moment it is on chain.
 * Without it, setting TOKEN_ADDRESS starts the engine (Railway restarts the
 * service on a variable change).
 *
 * With SEND_TEST=true it also proves, once, that the engine wallet can get a
 * transaction onto Elysium: as soon as the wallet has its key and some HYPE,
 * it sends itself 0 HYPE and reports how that went in /health. The only cost
 * is that one transaction's gas.
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { join } from 'node:path';
import { parseEther, type Chain, type PublicClient } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { connect } from './chain.ts';
import { ELYSIUM_RPC, MONTRA_REGISTRY, MONTRA_RPC, readEngineKey, readRpcUrls } from './config.ts';
import { LaunchWatcher, loadSavedLaunch, readLaunchWatch, saveLaunch, type FoundLaunch, type LaunchWatch } from './launch.ts';
import { log, shortError } from './log.ts';
import { resolveContracts } from './montra.ts';
import { nextSlot } from './pulse.ts';
import { Sender } from './sender.ts';

const env = (name: string, fallback: string): string => (process.env[name] ?? '').trim() || fallback;
const num = (name: string, fallback: number): number => {
  const value = Number(env(name, String(fallback)));
  return Number.isFinite(value) ? value : fallback;
};
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** What /health says about the pulses that will run once the token is found. */
function pulseReadiness(): { engineWallet: string | null; pulses: string; keyProblem?: string } {
  const dryRun = !['0', 'false', 'no', 'off'].includes(env('DRY_RUN', 'true').toLowerCase());
  try {
    const key = readEngineKey();
    if (dryRun) return { engineWallet: key?.address ?? null, pulses: 'dry run: nothing is sent' };
    return key
      ? { engineWallet: key.address, pulses: 'live once this wallet is the fee recipient and has gas' }
      : { engineWallet: null, pulses: 'live, but ENGINE_PRIVATE_KEY is not set yet' };
  } catch (error) {
    return { engineWallet: null, pulses: 'blocked', keyProblem: shortError(error) };
  }
}

const flagOn = (name: string): boolean => ['1', 'true', 'yes', 'on'].includes(env(name, '').toLowerCase());

/**
 * Sends 0 HYPE from the engine wallet to itself, once, to prove the whole
 * path a pulse depends on: the key, the gas, Montra's RPC and Elysium running
 * the transaction. A passed test is remembered in DATA_DIR and not repeated.
 */
async function proveSending(client: PublicClient, chain: Chain, dataDir: string, report: (state: Record<string, unknown>) => void): Promise<void> {
  if (!flagOn('SEND_TEST')) return;
  let key: ReturnType<typeof readEngineKey>;
  try {
    key = readEngineKey();
  } catch {
    return;
  }
  if (!key) {
    report({ state: 'waiting for ENGINE_PRIVATE_KEY' });
    return;
  }

  const file = join(dataDir, 'send-test.json');
  try {
    const saved = JSON.parse(await readFile(file, 'utf8')) as { address?: string; ok?: boolean };
    if (saved.address === key.address && saved.ok) {
      report(saved);
      return;
    }
  } catch {
    // No earlier test.
  }

  const minGas = parseEther(env('MIN_GAS_HYPE', '0.001'));
  for (;;) {
    const balance = await client.getBalance({ address: key.address }).catch(() => 0n);
    if (balance >= minGas) break;
    report({ state: `waiting for HYPE in ${key.address}` });
    await sleep(30_000);
  }

  report({ state: 'sending 0 HYPE to itself' });
  const sender = new Sender({
    account: privateKeyToAccount(key.privateKey),
    chain,
    sendUrl: env('SEND_RPC_URL', MONTRA_RPC),
    fallbackUrl: env('SEND_FALLBACK_RPC_URL', ELYSIUM_RPC),
  });
  const started = Date.now();
  let result: Record<string, unknown>;
  try {
    const receipt = await sender.send({ to: key.address, value: 0n });
    result = { address: key.address, ok: true, hash: receipt.transactionHash, route: sender.last?.route ?? '' };
  } catch (error) {
    result = { address: key.address, ok: false, hash: sender.last?.hash ?? null, error: shortError(error) };
  }
  result.seconds = Math.round((Date.now() - started) / 1000);
  result.at = Math.floor(Date.now() / 1000);
  await mkdir(dataDir, { recursive: true });
  await writeFile(file, JSON.stringify(result, null, 2));
  report(result);
  log.info('send test', result);
}

function startServer(health: () => Record<string, unknown>): Server {
  const port = num('PORT', 8787);
  const intervalSec = num('INTERVAL_SEC', 300);
  const rules = {
    intervalSec,
    minBuy: num('MIN_BUY_HYPE', 0.05),
    gasReserve: num('GAS_RESERVE_HYPE', 0.1),
    slippagePct: num('SLIPPAGE_PCT', 5),
  };
  const cors = env('CORS_ORIGIN', '*');
  const allowed = cors === '*' ? null : cors.split(',').map((o) => o.trim().replace(/\/+$/, ''));

  const server = createServer((req, res) => {
    const origin = req.headers.origin;
    if (!allowed) res.setHeader('access-control-allow-origin', '*');
    else if (origin && allowed.includes(origin)) {
      res.setHeader('access-control-allow-origin', origin);
      res.setHeader('vary', 'origin');
    }
    res.setHeader('access-control-allow-methods', 'GET, OPTIONS');
    res.setHeader('cache-control', 'no-store');
    if (req.method === 'OPTIONS') {
      res.writeHead(204).end();
      return;
    }

    const now = Math.floor(Date.now() / 1000);
    const path = new URL(req.url ?? '/', 'http://engine').pathname;
    const body = (() => {
      switch (path) {
        case '/api/token':
          return {
            started: false,
            waiting: true,
            chain: 'Elysium',
            launchpad: 'Montra',
            symbol: 'PULSE',
            rules,
            nextPulseAt: nextSlot(now, intervalSec),
            now,
          };
        case '/api/pulses':
        case '/api/blasts':
        case '/api/trades':
          return [];
        case '/api/chart':
          return { points: [], pulses: [], now };
        case '/':
        case '/health':
          return health();
        default:
          return null;
      }
    })();

    if (body === null) {
      res.writeHead(404, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'Not found.' }));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' }).end(JSON.stringify(body));
  });

  server.listen(port, () => log.info(`waiting for launch on port ${port}`));
  return server;
}

const stop = (server: Server): Promise<void> =>
  new Promise((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  });

/**
 * Serves the pre-launch API until the token exists, then resolves with it.
 * Never resolves when the launch watch is off: TOKEN_ADDRESS starts the engine then.
 */
export async function waitForLaunch(): Promise<FoundLaunch> {
  const watch: LaunchWatch | null = readLaunchWatch();
  const dataDir = env('DATA_DIR', './data');

  if (watch) {
    const saved = await loadSavedLaunch(dataDir, watch);
    if (saved) {
      log.info('launch found earlier', { token: saved.token, block: saved.block });
      return saved;
    }
  }

  let watcher: LaunchWatcher | null = null;
  let connectError: string | null = null;
  let sendTest: Record<string, unknown> | null = null;
  const server = startServer(() => ({
    ok: true,
    mode: 'waiting-for-launch',
    autoStart: watch !== null,
    note: watch
      ? `Starts by itself when ${watch.creators.join(' or ')} launches ${watch.symbol} on Montra.`
      : 'Set TOKEN_ADDRESS to start the engine.',
    watching: watch
      ? {
          creators: watch.creators,
          symbol: watch.symbol,
          afterBlock: String(watch.afterBlock),
          scannedTo: watcher ? String(watcher.scannedTo) : null,
          headBlock: watcher ? String(watcher.headBlock) : null,
          lastError: watcher?.lastError ?? connectError,
        }
      : null,
    ...pulseReadiness(),
    sendTest,
  }));

  if (!watch) {
    log.info('launch watch is off: set TOKEN_ADDRESS to start the engine');
    return new Promise<FoundLaunch>(() => {});
  }

  log.info('watching Montra for the launch', {
    creators: watch.creators,
    symbol: watch.symbol,
    afterBlock: String(watch.afterBlock),
  });

  // The RPC can be down for a moment at start; the launch must not be missed because of it.
  for (;;) {
    try {
      const { chain, client } = await connect(readRpcUrls(), env('EXPLORER_URL', 'https://elysium.kinetiq.xyz'));
      const registry = env('MONTRA_REGISTRY', MONTRA_REGISTRY) as `0x${string}`;
      const contracts = await resolveContracts(client, registry);
      watcher = new LaunchWatcher(client, contracts.factory, watch);
      connectError = null;
      void proveSending(client, chain, dataDir, (state) => (sendTest = state)).catch((error) => {
        sendTest = { ok: false, error: shortError(error) };
      });
      break;
    } catch (error) {
      connectError = shortError(error);
      log.warn('could not reach Montra yet; retrying', connectError);
      await sleep(5_000);
    }
  }

  const launch = await watcher.find();
  await saveLaunch(dataDir, launch);
  log.info('LAUNCH FOUND', launch);
  await stop(server);
  return launch;
}
