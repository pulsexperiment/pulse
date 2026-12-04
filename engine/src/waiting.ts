/**
 * Before $PULSE exists: serves the pre-launch API the site reads, watches
 * StonkFun for the launch, and can prove once that the engine wallet is able
 * to get a transaction onto Solana.
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { join } from 'node:path';
import { PublicKey, SystemProgram } from '@solana/web3.js';
import { isAddress, readEngineAddress, readEngineKey, readRpcUrls, readRules, STONKFUN_URL, toSol } from './config.ts';
import { LaunchWatcher, readLaunchWatch, type FoundLaunch, type LaunchWatch } from './launch.ts';
import { log, shortError } from './log.ts';
import { nextSlot } from './pulse.ts';
import { rehearse, type Rehearsal } from './rehearse.ts';
import { Chain } from './solana.ts';
import { StonkFun } from './stonkfun.ts';

const env = (name: string, fallback = ''): string => (process.env[name] ?? fallback).trim();
const flagOn = (name: string): boolean => ['1', 'true', 'yes', 'on'].includes(env(name).toLowerCase());
const now = (): number => Math.floor(Date.now() / 1000);

interface SavedLaunch extends FoundLaunch {
  watch: LaunchWatch;
}

const sameWatch = (a: LaunchWatch, b: LaunchWatch): boolean =>
  a.symbol === b.symbol && a.after === b.after && a.creators.length === b.creators.length && a.creators.every((c) => b.creators.includes(c));

/** A launch found on an earlier run, if it was found by this same watch. */
async function loadSavedLaunch(dataDir: string, watch: LaunchWatch): Promise<FoundLaunch | null> {
  try {
    const saved = JSON.parse(await readFile(join(dataDir, 'launch.json'), 'utf8')) as Partial<SavedLaunch>;
    if (!saved.mint || !isAddress(saved.mint) || !saved.watch || !sameWatch(saved.watch, watch)) return null;
    return { mint: saved.mint, pool: saved.pool ?? '', creator: saved.creator ?? '', symbol: saved.symbol ?? watch.symbol, createdAt: saved.createdAt ?? 0 };
  } catch {
    return null;
  }
}

async function saveLaunch(dataDir: string, launch: FoundLaunch, watch: LaunchWatch): Promise<void> {
  await mkdir(dataDir, { recursive: true });
  await writeFile(join(dataDir, 'launch.json'), JSON.stringify({ ...launch, watch } satisfies SavedLaunch, null, 2));
}

/**
 * With SEND_TEST=true: once the engine wallet has its key and a little SOL,
 * it sends itself 0 SOL, one time, to prove a transaction of its own reaches
 * the chain. The result is kept in DATA_DIR and shown on /health.
 */
async function proveSending(chain: Chain, dataDir: string, report: (state: Record<string, unknown>) => void): Promise<void> {
  if (!flagOn('SEND_TEST')) return;
  const keypair = readEngineKey();
  if (!keypair) return;
  const address = keypair.publicKey.toBase58();
  const file = join(dataDir, 'send-test.json');
  try {
    const saved = JSON.parse(await readFile(file, 'utf8')) as Record<string, unknown>;
    if (saved.address === address && saved.ok === true) {
      report(saved);
      return;
    }
  } catch {
    /* not tried yet */
  }

  // Wait until the wallet can pay the fee; it may be funded only shortly before the launch.
  for (;;) {
    const balance = await chain.balance(address).catch(() => 0n);
    if (balance >= 100_000n) break;
    report({ address, ok: false, waiting: 'the wallet needs a little SOL first' });
    await new Promise((resolve) => setTimeout(resolve, 20_000));
  }

  const started = Date.now();
  let result: Record<string, unknown>;
  try {
    const built = await chain.build(
      keypair,
      [SystemProgram.transfer({ fromPubkey: keypair.publicKey, toPubkey: new PublicKey(address), lamports: 0 })],
      { priorityFee: Number(env('PRIORITY_FEE_MICROLAMPORTS', '100000')), units: 2_000 },
    );
    const sent = await chain.send('send test', built);
    result =
      sent.status === 'confirmed'
        ? { address, ok: true, signature: sent.signature }
        : { address, ok: false, status: sent.status, error: 'error' in sent ? sent.error : 'it did not land in time' };
  } catch (error) {
    result = { address, ok: false, error: shortError(error) };
  }
  result.seconds = Math.round((Date.now() - started) / 1000);
  result.at = now();
  await mkdir(dataDir, { recursive: true });
  await writeFile(file, JSON.stringify(result, null, 2));
  report(result);
  log.info('send test', result);
}

function startServer(symbol: string, health: () => Record<string, unknown>): Server {
  const port = Number(env('PORT', '8787'));
  const rules = readRules();
  const shown = {
    intervalSec: rules.intervalSec,
    minBuy: toSol(rules.minBuy),
    gasReserve: toSol(rules.reserve),
    slippagePct: rules.slippagePct,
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

    const path = new URL(req.url ?? '/', 'http://engine').pathname;
    const body = (() => {
      switch (path) {
        case '/api/token':
          return {
            started: false,
            waiting: true,
            chain: 'Solana',
            launchpad: 'StonkFun',
            symbol,
            quoteSymbol: 'SOL',
            rules: shown,
            nextPulseAt: nextSlot(now(), rules.intervalSec),
            now: now(),
          };
        case '/api/pulses':
        case '/api/blasts':
        case '/api/trades':
          return [];
        case '/api/chart':
          return { points: [], pulses: [], now: now() };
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
 * Serves the pre-launch API until the coin exists, then resolves with it.
 * Never resolves when the launch watch is off: TOKEN_MINT starts the engine then.
 */
export async function waitForLaunch(): Promise<FoundLaunch> {
  const watch = readLaunchWatch();
  const dataDir = env('DATA_DIR', './data');

  if (watch) {
    const saved = await loadSavedLaunch(dataDir, watch);
    if (saved) {
      log.info('launch found earlier', saved);
      return saved;
    }
  }

  const engineAddress = readEngineAddress();
  const hasKey = readEngineKey() !== null;
  const chain = new Chain(readRpcUrls());
  const stonkfun = new StonkFun(env('STONKFUN_URL', STONKFUN_URL));
  const watcher = watch ? new LaunchWatcher(stonkfun, watch) : null;

  let engineSol: number | null = null;
  let sendTest: Record<string, unknown> | null = null;
  let rehearsals: Rehearsal[] | null = null;
  const readBalance = (): void => {
    if (!engineAddress) return;
    chain
      .balance(engineAddress)
      .then((lamports) => (engineSol = toSol(lamports)))
      .catch((error) => log.warn('engine balance not read', shortError(error)));
  };
  readBalance();
  const balanceTimer = setInterval(readBalance, 30_000);

  const server = startServer(watch?.symbol ?? 'PULSE', () => ({
    ok: true,
    mode: 'waiting-for-launch',
    chain: 'Solana',
    autoStart: watch !== null,
    note: watch
      ? `Starts by itself when ${watch.creators.join(' or ')} launches ${watch.symbol} on StonkFun as a standard coin against SOL.`
      : 'Set LAUNCH_AFTER (with the engine wallet known) to watch for the launch, or TOKEN_MINT to start the engine.',
    watching:
      watch && watcher
        ? {
            creators: watch.creators,
            symbol: watch.symbol,
            after: new Date(watch.after * 1000).toISOString(),
            checkedAt: watcher.checkedAt,
            lastError: watcher.lastError,
            // A launch by a trusted wallet that was turned down, and why.
            refused: watcher.refused,
          }
        : null,
    engineWallet: engineAddress,
    engineSol,
    pulses: hasKey
      ? 'live once this wallet has launched the coin and holds SOL for network fees'
      : 'off until ENGINE_SECRET_KEY is set: the engine can follow the coin but cannot buy or burn',
    rpc: chain.hosts,
    sendTest,
    // A small real buy and burn on a coin that already trades, when REHEARSE_MINT asks for it.
    rehearsals,
  }));

  // First prove a transaction lands, then rehearse a buy and a burn if asked to. Both need the key and a little SOL.
  void proveSending(chain, dataDir, (state) => (sendTest = state))
    .catch((error) => {
      sendTest = { ok: false, error: shortError(error) };
    })
    .then(() => rehearse(chain, dataDir, (results) => (rehearsals = results)))
    .catch((error) => {
      rehearsals = [{ ok: false, error: shortError(error) }];
    });

  if (!watch || !watcher) {
    log.info('launch watch is off: set LAUNCH_AFTER, or TOKEN_MINT to start the engine');
    return new Promise<FoundLaunch>(() => {});
  }

  log.info('watching StonkFun for the launch', { creators: watch.creators, symbol: watch.symbol, after: new Date(watch.after * 1000).toISOString() });

  const launch = await watcher.find();
  await saveLaunch(dataDir, launch, watch);
  log.info('LAUNCH FOUND', launch);
  clearInterval(balanceTimer);
  await stop(server);
  return launch;
}
