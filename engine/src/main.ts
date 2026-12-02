/**
 * Starts the PULSE engine.
 *
 * Before the token exists it serves the pre-launch API and watches Montra
 * for the launch (waiting.ts, launch.ts). Once there is a token, from
 * TOKEN_ADDRESS or from that watch, it finds the token's pool, indexes its
 * trades, runs a pulse on every interval and serves the numbers the site reads.
 */
import { formatEther } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { startApi } from './api.ts';
import { Burns, burnWallets } from './burns.ts';
import { connect } from './chain.ts';
import { loadConfig } from './config.ts';
import { Engine } from './engine.ts';
import { Indexer } from './indexer.ts';
import { log, shortError } from './log.ts';
import { Market } from './market.ts';
import { findPool, resolveContracts, tokenAbi } from './montra.ts';
import { Sender } from './sender.ts';
import { splitClaim } from './pulse.ts';
import type { Snapshot } from './payload.ts';
import { Store } from './store.ts';
import { waitForLaunch } from './waiting.ts';

async function main(): Promise<void> {
  if (!(process.env.TOKEN_ADDRESS ?? '').trim()) {
    // No token yet: wait for the launch. This returns only once it is on chain.
    const launch = await waitForLaunch();
    process.env.TOKEN_ADDRESS = launch.token;
    if (!(process.env.START_BLOCK ?? '').trim()) process.env.START_BLOCK = launch.block;
  }
  await run();
}

async function run(): Promise<void> {
  const config = loadConfig();
  const { chain, client } = await connect(config.rpcUrls, config.explorerUrl);

  // Transactions go out through Montra's RPC, which gets them to Elysium's sequencer.
  const sender = config.privateKey
    ? new Sender({
        account: privateKeyToAccount(config.privateKey),
        chain,
        sendUrl: config.sendRpcUrl,
        fallbackUrl: config.sendFallbackRpcUrl || null,
      })
    : null;

  const contracts = await resolveContracts(client, config.registry);
  const pool = await findPool(client, contracts, config.token, config.startBlock, config.poolId);
  const [name, symbol] = await Promise.all([
    client.readContract({ address: config.token, abi: tokenAbi, functionName: 'name' }),
    client.readContract({ address: config.token, abi: tokenAbi, functionName: 'symbol' }),
  ]);

  log.info('starting', {
    mode: config.dryRun ? 'dry run' : 'LIVE',
    token: config.token,
    symbol,
    poolId: pool.launch.poolId,
    launchBlock: pool.launch.block,
    creator: pool.launch.creator,
    engineWallet: config.engineAddress,
    devWallet: config.devWallet,
    intervalSec: config.intervalSec,
    sharePct: config.sharePct,
  });
  if (!config.devWallet) log.warn('DEV_WALLET is not set: the dev share stays in the engine wallet until it is.');

  const store = await Store.open(config.dataDir, config.token);
  const market = new Market(client, config.token);
  await market.start();

  const indexer = new Indexer({
    client,
    pool,
    poolManager: contracts.poolManager,
    store,
    market,
    engineAddress: config.engineAddress,
  });
  indexer.start();

  // A pulse's own burn, told apart from any other burn by its transaction.
  let pulseBurns = new Set<string>();
  let pulseBurnsAt = -1;
  const isPulseBurn = (tx: string): boolean => {
    if (pulseBurnsAt !== store.state.pulseSeq) {
      pulseBurns = new Set(store.state.pulses.map((p) => p.burnTx).filter((hash): hash is string => hash !== null));
      pulseBurnsAt = store.state.pulseSeq;
    }
    return pulseBurns.has(tx) || tx === store.state.ledger.inFlight?.hash;
  };

  const burns = new Burns({
    client,
    token: config.token,
    // The engine wallet is watched too: it may be the dev wallet. Its pulse burns are told apart by their transaction.
    wallets: burnWallets([pool.launch.creator, config.devWallet, ...config.extraBurnWallets], null),
    launchBlock: pool.launch.block,
    store,
    isPulseBurn,
  });
  burns.start();

  const engine = new Engine({ config, client, sender, pool, router: contracts.router, lens: contracts.lens, store });
  await engine.start();

  // Burns by the project's wallets that are not a pulse's own burn. The watcher leaves those out already;
  // this also covers one it stored a moment before its pulse was recorded.
  const ownBurns = (): typeof store.state.burns.items => store.state.burns.items.filter((burn) => !isPulseBurn(burn.tx));
  if (config.devWallet && config.engineAddress && config.devWallet.toLowerCase() === config.engineAddress.toLowerCase()) {
    log.info('the dev wallet is the engine wallet: the dev share stays in it and nothing is forwarded');
  }

  const supply0 = Number(formatEther(pool.launch.supply));
  const snapshot = (): Snapshot => {
    const state = store.state;
    const wei = (value: string | bigint): number => Number(formatEther(BigInt(value)));
    return {
      now: Math.floor(Date.now() / 1000),
      dryRun: config.dryRun,
      armed: engine.blocker === null,
      syncing: indexer.syncing,
      chain: 'Elysium',
      launchpad: 'Montra',
      token: config.token,
      name: name.trim(),
      symbol: symbol.trim(),
      poolId: pool.launch.poolId,
      wallet: config.engineAddress,
      feeRecipient: engine.feeRecipient,
      rules: {
        intervalSec: config.intervalSec,
        minBuy: wei(config.minBuy),
        gasReserve: wei(config.gasReserve),
        slippagePct: config.slippagePct,
      },
      priceQuote: indexer.priceQuote,
      usdPerQuote: market.usdPerQuote,
      supply0,
      supply: market.supply || supply0,
      dead: market.dead,
      marketUpdatedAt: market.updatedAt,
      burns: ownBurns(),
      escrow: wei(state.ledger.escrow),
      accruing: wei(splitClaim(engine.pending, config.sharePct).toPulse),
      nextPulseAt: engine.nextPulseAt,
      pulsesRun: state.totals.pulsesRun,
      totalSpent: state.totals.totalSpent,
      totalBurned: state.totals.totalBurned,
      lastPulse: state.pulses.at(-1) ?? null,
      links: {
        buy: `${config.montraUrl}/token/${config.token}`,
        explorer: `${config.explorerUrl}/address/${config.token}`,
        wallet: config.engineAddress ? `${config.explorerUrl}/address/${config.engineAddress}` : '',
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
      // Real pulses run only while armed. `blocker` says what is missing.
      armed: engine.blocker === null,
      blocker: engine.blocker,
      token: config.token,
      symbol: symbol.trim(),
      engineWallet: config.engineAddress,
      feeRecipient: engine.feeRecipient,
      engineHype: Number(formatEther(engine.balance)),
      claimableHype: Number(formatEther(engine.claimable)),
      buyFeePct: engine.buyFeePct,
      syncing: indexer.syncing,
      indexedBlock: store.state.index.lastBlock,
      headBlock: String(indexer.headBlock),
      nextPulseAt: engine.nextPulseAt,
      lastPulse: store.state.pulses.at(-1)?.status ?? null,
      lastPulseNote: store.state.pulses.at(-1)?.note ?? null,
      lastSend: sender?.last ?? null,
      inFlight: store.state.ledger.inFlight ?? null,
    }),
  });

  const shutdown = async (signal: string): Promise<void> => {
    log.info(`${signal}: stopping`);
    engine.stop();
    indexer.stop();
    burns.stop();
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
