/**
 * Starts the PULSE engine.
 *
 * Before the coin exists it serves the pre-launch API and watches StonkFun for
 * the launch (waiting.ts, launch.ts). Once there is a coin, from TOKEN_MINT or
 * from that watch, it follows its price and trades, runs a pulse on every
 * interval and serves the numbers the site reads.
 */
import { PublicKey } from '@solana/web3.js';
import { startApi } from './api.ts';
import { loadConfig, toSol, WSOL_MINT } from './config.ts';
import { Engine } from './engine.ts';
import { discoverFeeSender, Fees, readFeeSenders } from './fees.ts';
import { log, shortError } from './log.ts';
import { Market } from './market.ts';
import type { Snapshot } from './payload.ts';
import { splitClaim } from './pulse.ts';
import { Chain } from './solana.ts';
import { StonkFun } from './stonkfun.ts';
import { Store } from './store.ts';
import { Buyer } from './swap.ts';
import { PoolTrades } from './tradefeed.ts';
import { Trades } from './trades.ts';
import { waitForLaunch } from './waiting.ts';

async function main(): Promise<void> {
  if (!(process.env.TOKEN_MINT ?? '').trim()) {
    // No coin yet: wait for the launch. This returns only once StonkFun lists it.
    const launch = await waitForLaunch();
    process.env.TOKEN_MINT = launch.mint;
  }
  await run();
}

async function run(): Promise<void> {
  const config = loadConfig();
  const chain = new Chain(config.rpcUrls);
  const stonkfun = new StonkFun(config.stonkfunUrl);

  // The coin's record on StonkFun. Right after a launch it can take a moment to appear.
  let token = await stonkfun.token(config.mint).catch(() => null);
  for (let i = 0; i < 30 && !token; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 4_000));
    token = await stonkfun.token(config.mint).catch(() => null);
  }
  if (!token) throw new Error(`StonkFun does not list ${config.mint}. Is TOKEN_MINT right?`);
  if (token.quoteMint !== WSOL_MINT) throw new Error(`${token.symbol} is paired with ${token.quoteSymbol}, and this engine only pulses coins paired with SOL.`);
  if (token.feeModel !== 'standard') {
    log.warn(`${token.symbol} was launched as "${token.feeModel}": StonkFun pays its creator nothing, so there will be no fees to pulse with.`);
  }

  const mintAccount = await chain.read((c) => c.getAccountInfo(new PublicKey(config.mint), 'confirmed'));
  if (!mintAccount) throw new Error(`The mint ${config.mint} does not exist on Solana.`);
  const tokenProgram = mintAccount.owner.toBase58();

  log.info('starting', {
    mode: config.dryRun ? 'dry run' : 'LIVE',
    mint: config.mint,
    symbol: token.symbol,
    pool: token.pool,
    creator: token.creator,
    feeModel: token.feeModel,
    engineWallet: config.engineAddress,
    devWallet: config.devWallet,
    intervalSec: config.intervalSec,
    sharePct: config.sharePct,
    rpc: chain.hosts,
  });

  const store = await Store.open(config.dataDir, config.mint);
  const market = new Market(chain, stonkfun, config.mint);
  await market.start();

  const source = new PoolTrades({
    market,
    mint: config.mint,
    engineAddress: config.engineAddress,
    lastKeptAt: () => store.state.index.trades.at(-1)?.t ?? 0,
  });
  const trades = new Trades({ chain, market, store, mint: config.mint, engineAddress: config.engineAddress, source });
  trades.start();

  // Whose transfers count as creator fees: FEE_SENDERS when set, otherwise StonkFun's fee wallet,
  // the known one and the one its on-chain record names now, in case it ever changes.
  const fixedSenders = (process.env.FEE_SENDERS ?? '').trim() !== '';
  let feeSenders = readFeeSenders();
  const fees = new Fees({ chain, store, wallet: config.engineAddress, since: token.createdAt, senders: feeSenders });
  const refreshSenders = async (): Promise<void> => {
    if (fixedSenders) return;
    const current = await discoverFeeSender(chain, config.stonkfunUrl);
    if (!current || feeSenders.includes(current)) return;
    log.warn('StonkFun names a new fee wallet; its transfers count as creator fees from now on', { wallet: current });
    feeSenders = [...feeSenders, current];
    fees.senders = feeSenders;
  };
  await refreshSenders();
  const sendersTimer = setInterval(() => void refreshSenders(), 30 * 60_000);
  const buyer = new Buyer({ chain, mint: config.mint, tokenProgram, priorityFee: config.priorityFee, slippagePct: config.slippagePct });
  const engine = new Engine({ config, chain, store, market, fees, buyer, creator: token.creator, tokenProgram });
  await engine.start();

  const supply0 = 1_000_000_000;
  const snapshot = (): Snapshot => {
    const state = store.state;
    const lamports = (value: string | bigint): number => toSol(BigInt(value));
    const live = market.token ?? token;
    return {
      now: Math.floor(Date.now() / 1000),
      dryRun: config.dryRun,
      armed: engine.blocker === null,
      syncing: trades.syncing,
      chain: 'Solana',
      launchpad: 'StonkFun',
      quoteSymbol: 'SOL',
      graduated: live.graduated,
      curveProgress: live.curveProgress,
      token: config.mint,
      name: live.name.trim(),
      symbol: live.symbol.trim(),
      poolId: live.graduatedPool ?? live.pool,
      wallet: config.engineAddress,
      feeRecipient: token.creator,
      rules: {
        intervalSec: config.intervalSec,
        minBuy: toSol(config.minBuy),
        gasReserve: toSol(config.reserve),
        slippagePct: config.slippagePct,
      },
      priceQuote: market.priceQuote,
      usdPerQuote: market.usdPerQuote,
      supply0,
      supply: market.supply || supply0,
      dead: 0,
      marketUpdatedAt: market.updatedAt,
      burns: state.burns.items,
      escrow: lamports(state.ledger.escrow),
      accruing: toSol(splitClaim(engine.pending, config.sharePct).toPulse),
      nextPulseAt: engine.nextPulseAt,
      pulsesRun: state.totals.pulsesRun,
      totalSpent: state.totals.totalSpent,
      totalBurned: state.totals.totalBurned,
      lastPulse: state.pulses.at(-1) ?? null,
      links: {
        buy: stonkfun.tokenUrl(config.mint),
        explorer: `${config.explorerUrl}/token/${config.mint}`,
        wallet: config.engineAddress ? `${config.explorerUrl}/account/${config.engineAddress}` : '',
        tx: `${config.explorerUrl}/tx/`,
      },
    };
  };

  const server = startApi(config.port, config.corsOrigin, {
    snapshot,
    store,
    health: () => ({
      ok: true,
      mode: config.dryRun ? 'dry-run' : 'live',
      chain: 'Solana',
      // Real pulses run only while armed. `blocker` says what is missing.
      armed: engine.blocker === null,
      blocker: engine.blocker,
      token: config.mint,
      symbol: (market.token ?? token).symbol,
      feeModel: token.feeModel,
      graduated: (market.token ?? token).graduated,
      engineWallet: config.engineAddress,
      feeRecipient: token.creator,
      engineSol: toSol(engine.balance),
      feeSenders,
      feesSeenSol: toSol(BigInt(store.state.fees.total)),
      feesWaitingSol: toSol(engine.pending),
      escrowSol: toSol(BigInt(store.state.ledger.escrow)),
      toBurn: store.state.ledger.toBurn,
      priceUsd: market.priceUsd,
      solUsd: market.usdPerQuote,
      syncing: trades.syncing,
      trades: store.state.index.trades.length,
      nextPulseAt: engine.nextPulseAt,
      lastPulse: store.state.pulses.at(-1)?.status ?? null,
      lastPulseNote: store.state.pulses.at(-1)?.note ?? null,
      lastSend: chain.last,
      inFlight: store.state.ledger.inFlight,
      rpc: chain.hosts,
    }),
  });

  const shutdown = async (signal: string): Promise<void> => {
    log.info(`${signal}: stopping`);
    engine.stop();
    clearInterval(sendersTimer);
    trades.stop();
    market.stop();
    server.close();
    await store.flush();
    process.exit(0);
  };
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
}

main().catch((error) => {
  log.error('engine could not start', shortError(error));
  process.exit(1);
});
