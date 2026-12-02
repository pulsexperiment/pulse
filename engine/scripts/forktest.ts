/**
 * Runs real pulses on a local fork of Elysium, with a throwaway key and play
 * money. It is the whole live path (claim, dev share, buy, burn, through the
 * same Sender the engine uses) against Montra's real contracts, with nothing
 * at stake.
 *
 * Start a fork first (any tool that serves a fork of Elysium on a local port
 * and supports hardhat_impersonateAccount / hardhat_setBalance), then:
 *
 *   FORK_TOKEN=0x… FORK_START_BLOCK=… node scripts/forktest.ts        (from engine/)
 *
 * FORK_TOKEN is any token launched on Montra and FORK_START_BLOCK the block it
 * launched in. That token is the fixture: on the fork the script hands its
 * pool's creator fees to the throwaway wallet, makes a trade to produce fees,
 * and lets the engine pulse.
 */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPublicClient, createTestClient, createWalletClient, formatEther, http, parseAbi, parseEther, type Address } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { elysium } from '../src/chain.ts';
import { loadConfig, MONTRA_REGISTRY } from '../src/config.ts';
import { Engine } from '../src/engine.ts';
import { findPool, hookAbi, lensAbi, resolveContracts, routerAbi, tokenAbi } from '../src/montra.ts';
import { Sender } from '../src/sender.ts';
import { Store } from '../src/store.ts';

const FORK = process.env.FORK_URL ?? 'http://127.0.0.1:8545';
const TOKEN = need('FORK_TOKEN') as Address;
const START_BLOCK = need('FORK_START_BLOCK');

/** The fixture is named on the command line: a token launched on Montra and the block it launched in. */
function need(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Set ${name}. FORK_TOKEN is a token launched on Montra, FORK_START_BLOCK the block it launched in.`);
  return value;
}

const chain = elysium(FORK, 'https://elysium.kinetiq.xyz');
const transport = http(FORK, { timeout: 120_000, retryCount: 1 });
const client = createPublicClient({ chain, transport });
const test = createTestClient({ chain, transport, mode: 'hardhat' });

let failures = 0;
const check = (ok: boolean, what: string): void => {
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${what}`);
  if (!ok) failures += 1;
};
const near = (a: bigint, b: bigint, tolerance: bigint): boolean => (a > b ? a - b : b - a) <= tolerance;
const hype = (wei: bigint): string => Number(formatEther(wei)).toFixed(6);

const extraAbi = parseAbi([
  'function updateRecipient(bytes32 poolId, address newRecipient)',
  'function transfer(address to, uint256 value) returns (bool)',
]);

/** Sends a transaction as any address: the fork lets us act as it. */
async function as(address: Address): Promise<ReturnType<typeof createWalletClient>> {
  await test.impersonateAccount({ address });
  await test.setBalance({ address, value: parseEther('200') });
  return createWalletClient({ account: address, chain, transport });
}

/** The fork reads the real chain as it goes, and that RPC sometimes says it is busy: try again. */
async function patiently<T>(what: string, run: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await run();
    } catch (error) {
      const text = error instanceof Error ? error.message : String(error);
      if (attempt >= 8 || !/busy|rate limit|429|timed out|timeout|too many/i.test(text)) throw error;
      console.log(`  (${what}: the upstream RPC is busy, retry ${attempt})`);
      await new Promise((resolve) => setTimeout(resolve, 2500 * attempt));
    }
  }
}

const contracts = await patiently('contracts', () => resolveContracts(client, MONTRA_REGISTRY));
const pool = await patiently('pool', () => findPool(client, contracts, TOKEN, BigInt(START_BLOCK), null));
const poolId = pool.launch.poolId;
console.log(`Fork at block ${await client.getBlockNumber()}, token ${TOKEN}, pool ${poolId.slice(0, 12)}…`);

const balanceOf = (wallet: Address): Promise<bigint> => client.readContract({ address: TOKEN, abi: tokenAbi, functionName: 'balanceOf', args: [wallet] });
const supply = (): Promise<bigint> => client.readContract({ address: TOKEN, abi: tokenAbi, functionName: 'totalSupply' });
const claimable = (): Promise<bigint> => client.readContract({ address: contracts.lens, abi: lensAbi, functionName: 'creatorClaimable', args: [pool.hook, poolId] });

/** A trader buys with `amount` HYPE through Montra's router, which leaves creator fees in the hook. */
async function trade(amount: string): Promise<Address> {
  const trader = privateKeyToAccount(generatePrivateKey()).address;
  const wallet = await as(trader);
  const amountIn = parseEther(amount);
  const { result: quoted } = await client.simulateContract({ address: contracts.router, abi: routerAbi, functionName: 'quoteExactIn', args: [pool.key, pool.buyZeroForOne, amountIn] });
  const hash = await wallet.writeContract({
    chain,
    account: trader,
    address: contracts.router,
    abi: routerAbi,
    functionName: 'swapExactIn',
    args: [{ key: pool.key, zeroForOne: pool.buyZeroForOne, amountIn, minAmountOut: (quoted * 90n) / 100n, recipient: trader, deadline: BigInt(Math.floor(Date.now() / 1000) + 3600) }],
    value: amountIn,
  });
  const receipt = await client.waitForTransactionReceipt({ hash });
  if (receipt.status !== 'success') throw new Error('the test trade reverted');
  return trader;
}

/** Builds the engine exactly as main.ts does, pointed at the fork. */
async function engineFor(key: `0x${string}`, devWallet: Address): Promise<{ engine: Engine; store: Store; sender: Sender }> {
  Object.assign(process.env, {
    TOKEN_ADDRESS: TOKEN,
    START_BLOCK,
    RPC_URL: FORK,
    SEND_RPC_URL: FORK,
    SEND_FALLBACK_RPC_URL: '',
    ENGINE_PRIVATE_KEY: key,
    DEV_WALLET: devWallet,
    DRY_RUN: 'false',
    GAS_RESERVE_HYPE: '0.05',
    DATA_DIR: mkdtempSync(join(tmpdir(), 'pulse-fork-')),
  });
  const config = loadConfig();
  const store = await Store.open(config.dataDir, config.token);
  const sender = new Sender({ account: privateKeyToAccount(key), chain, sendUrl: config.sendRpcUrl, fallbackUrl: config.sendFallbackRpcUrl || null });
  const engine = new Engine({ config, client, sender, pool, router: contracts.router, lens: contracts.lens, store });
  await engine.start();
  engine.stop();
  return { engine, store, sender };
}

const refresh = (engine: Engine): Promise<void> => (engine as unknown as { refresh(): Promise<void> }).refresh();

// ---------------------------------------------------------------------------
console.log('\n1. One wallet launches, takes the fees and pulses (the launch-day setup)');
{
  const key = generatePrivateKey();
  const me = privateKeyToAccount(key).address;

  // Hand the pool's creator fees to the throwaway wallet, as a launch from it would.
  const recipient = await client.readContract({ address: pool.hook, abi: hookAbi, functionName: 'recipientOf', args: [poolId] });
  const owner = await as(recipient);
  await client.waitForTransactionReceipt({
    hash: await owner.writeContract({ chain, account: recipient, address: pool.hook, abi: extraAbi, functionName: 'updateRecipient', args: [poolId, me] }),
  });

  // A trade makes fees. The trader also sends the wallet 1,000,000 tokens: the dev's own bag, which must survive.
  const trader = await trade('20');
  const traderWallet = createWalletClient({ account: trader, chain, transport });
  const bag = parseEther('1000000');
  await client.waitForTransactionReceipt({ hash: await traderWallet.writeContract({ chain, account: trader, address: TOKEN, abi: extraAbi, functionName: 'transfer', args: [me, bag] }) });
  await test.setBalance({ address: me, value: parseEther('0.2') });

  const waiting = await claimable();
  console.log(`  fees waiting: ${hype(waiting)} HYPE, wallet: 0.2 HYPE and 1,000,000 tokens of its own`);

  const { engine, store } = await engineFor(key, me);
  check(engine.blocker === null, `armed (blocker: ${engine.blocker})`);
  check(engine.feeRecipient?.toLowerCase() === me.toLowerCase(), 'the wallet is the pool\'s fee recipient');

  const before = { supply: await supply(), tokens: await balanceOf(me), hype: await client.getBalance({ address: me }) };
  const record = await engine.runPulse(Math.floor(Date.now() / 1000));
  const after = { supply: await supply(), tokens: await balanceOf(me), hype: await client.getBalance({ address: me }) };
  console.log(`  pulse: ${record.status}, claimed ${record.claimed} HYPE, spent ${record.spent} HYPE, burned ${Math.round(record.tokensBurned).toLocaleString('en-US')} tokens${record.note ? `, note: ${record.note}` : ''}`);

  check(record.status === 'burned', 'the pulse burned');
  check(Boolean(record.claimTx && record.buyTx && record.burnTx), 'claim, buy and burn each have a transaction');
  check(record.devTx === null, 'no forward was sent: the dev share is already in the wallet');
  check(near(parseEther(String(record.claimed)), waiting, waiting / 50n), `claimed what was waiting (${record.claimed} of ${hype(waiting)})`);
  check(near(parseEther(String(record.spent)), waiting / 2n, waiting / 50n), `spent half of it on the buy (${record.spent})`);
  check(before.supply - after.supply > 0n, `the supply fell by ${Math.round(Number(formatEther(before.supply - after.supply))).toLocaleString('en-US')} tokens`);
  check(near(before.supply - after.supply, parseEther(String(record.tokensBurned)), parseEther('1')), 'the supply fell by exactly what the pulse says it burned');
  check(after.tokens === bag && before.tokens === bag, 'the wallet\'s own 1,000,000 tokens were not touched');
  const kept = after.hype - before.hype;
  check(kept > (waiting * 45n) / 100n && kept < (waiting * 51n) / 100n, `the dev half stayed in the wallet (+${hype(kept)} HYPE after gas)`);
  check(store.state.ledger.devHeld === '0' && (store.state.ledger.toBurn ?? '0') === '0', 'the ledger is settled: nothing owed to the dev or to the burn');
  check(BigInt(store.state.ledger.escrow) < parseEther('0.001'), `no pulse money left over (${hype(BigInt(store.state.ledger.escrow))} HYPE)`);
  check(store.state.totals.pulsesRun === 1, 'the totals count one pulse');

  // Straight after, with no new fees: it must wait and send nothing.
  await refresh(engine);
  const nonce = await client.getTransactionCount({ address: me });
  const second = await engine.runPulse(Math.floor(Date.now() / 1000) + 300);
  check(second.status === 'rolled' && second.reason === 'below-minimum', `with no new fees the next pulse waits (${second.status}, ${second.reason})`);
  check((await client.getTransactionCount({ address: me })) === nonce, 'and it sent no transaction');

  // More trading, then a third pulse: the cycle repeats.
  await trade('15');
  await refresh(engine);
  const third = await engine.runPulse(Math.floor(Date.now() / 1000) + 600);
  check(third.status === 'burned' && (await balanceOf(me)) === bag, `after more trading it pulses again (${third.status}, ${third.spent} HYPE), bag still untouched`);
}

// ---------------------------------------------------------------------------
console.log('\n2. A separate dev wallet: half is forwarded to it');
{
  const key = generatePrivateKey();
  const me = privateKeyToAccount(key).address;
  const dev = privateKeyToAccount(generatePrivateKey()).address;

  const recipient = await client.readContract({ address: pool.hook, abi: hookAbi, functionName: 'recipientOf', args: [poolId] });
  const owner = await as(recipient);
  await client.waitForTransactionReceipt({
    hash: await owner.writeContract({ chain, account: recipient, address: pool.hook, abi: extraAbi, functionName: 'updateRecipient', args: [poolId, me] }),
  });
  await trade('20');
  await test.setBalance({ address: me, value: parseEther('0.2') });
  const waiting = await claimable();

  const { engine, store } = await engineFor(key, dev);
  const record = await engine.runPulse(Math.floor(Date.now() / 1000));
  const devGot = await client.getBalance({ address: dev });
  console.log(`  pulse: ${record.status}, claimed ${record.claimed} HYPE, to dev ${record.devSent} HYPE, spent ${record.spent} HYPE`);
  check(record.status === 'burned', 'the pulse burned');
  check(Boolean(record.devTx), 'the dev share was forwarded in its own transaction');
  check(near(devGot, waiting / 2n, waiting / 50n), `the dev wallet received half (${hype(devGot)} of ${hype(waiting)})`);
  check((await balanceOf(me)) === 0n, 'the engine wallet kept no tokens');
  check(store.state.ledger.devHeld === '0', 'nothing is still owed to the dev');
}

// ---------------------------------------------------------------------------
console.log('\n3. Not armed: nothing can be claimed by a wallet that is not the fee recipient');
{
  const key = generatePrivateKey();
  const me = privateKeyToAccount(key).address;
  await trade('10');
  await test.setBalance({ address: me, value: parseEther('0.2') });
  const { engine } = await engineFor(key, me);
  check(engine.blocker === 'not-fee-recipient', `the engine reports why it is not armed (${engine.blocker})`);
}

console.log(failures === 0 ? '\nAll checks passed.' : `\n${failures} check(s) FAILED.`);
process.exit(failures === 0 ? 0 : 1);
