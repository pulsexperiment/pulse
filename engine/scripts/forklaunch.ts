/**
 * A dress rehearsal of launch day, on a local fork of Elysium, as the real
 * launch wallet: launch PULSE through Montra's factory, let the engine's
 * watcher find it, wait out the anti-snipe fee, then run a pulse's three calls
 * (claim, buy, burn) on the new token. No key is needed and nothing touches
 * the real chain: the fork lets the script act as the wallet.
 *
 * The fork must run Elysium's current rules (hardfork "prague"), taken at a
 * recent block, so the wallet is on the fork what it is on the chain.
 *
 *   FORK_URL=http://127.0.0.1:8546 FORK_WALLET=0x… node scripts/forklaunch.ts     (from engine/)
 *   FORK_FEE_PCT=3 FORK_SNIPE_SECONDS=60 pick the row: the fee tier and the anti-snipe window
 *   FORK_CONFIG_ID=22 names the row outright (3% with 60 s on 2 Dec 2026), which is much faster:
 *   the menu has hundreds of rows and a fork reads each one from the real chain
 */
import { createPublicClient, createTestClient, createWalletClient, formatEther, http, parseAbi, parseEther, parseEventLogs, zeroAddress, zeroHash, type Address, type Hex } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { elysium } from '../src/chain.ts';
import { MONTRA_REGISTRY } from '../src/config.ts';
import { LaunchWatcher } from '../src/launch.ts';
import { findPool, hookAbi, lensAbi, resolveContracts, routerAbi, tokenAbi } from '../src/montra.ts';
import { armBlocker } from '../src/pulse.ts';

const FORK = process.env.FORK_URL ?? 'http://127.0.0.1:8546';
const WALLET = process.env.FORK_WALLET as Address | undefined;
const FEE_PIPS = Math.round(Number(process.env.FORK_FEE_PCT ?? '3') * 10_000);
const SNIPE_SECONDS = Number(process.env.FORK_SNIPE_SECONDS ?? '60');
const CONFIG_ID = process.env.FORK_CONFIG_ID ? Number(process.env.FORK_CONFIG_ID) : null;
if (!WALLET) throw new Error('Set FORK_WALLET to the launch wallet.');

const chain = elysium(FORK, 'https://elysium.kinetiq.xyz');
const transport = http(FORK, { timeout: 180_000, retryCount: 2 });
const client = createPublicClient({ chain, transport });
const test = createTestClient({ chain, transport, mode: 'hardhat' });

const factoryAbi = parseAbi([
  'struct Socials { string telegram; string twitter; string discord; string website; string extra; }',
  'struct Profile { string logo; string description; Socials socials; }',
  'struct Permit { uint256 deadline; uint8 v; bytes32 r; bytes32 s; }',
  'struct LaunchParams { string name; string symbol; string metadataURI; Profile profile; uint256 configId; uint256 supply; bytes32 salt; address[] feeRecipients; uint16[] feeShares; uint256 firstBuyAmount; uint256 firstBuyMinOut; Permit permit; }',
  'struct LaunchConfig { uint256 moduleSetId; address quote; uint256 baseSupply; int24 tickSpacing; int24 startTick; uint24 graduationTicks; uint24 lpLineTicks; uint24 totalFeePips; uint24 totalFeeMinPips; uint24 protocolFeePips; uint24 lpFeePips; uint24 earlyBuyFeeStartPips; uint32 earlyBuyFeeWindow; address liquidityPolicy; bool liquiditySealed; uint32 streamDuration; uint16 pushBountyBps; uint128 pushFloor; bool enabled; bool exists; }',
  'function launch(LaunchParams p) payable returns (address token, bytes32 poolId)',
  'function launchFee() view returns (uint256)',
  'function launchEnabled() view returns (bool)',
  'function configCount() view returns (uint256)',
  'function getConfig(uint256 id) view returns (LaunchConfig cfg)',
  'event TokenLaunched(address indexed token, address indexed creator, bytes32 indexed poolId, uint256 configId, address quote, bool quoteIsCurrency0, uint256 supply, int24 startTick, address feeRecipient, bool feeLocked, uint256 firstBuyIn, uint256 firstBuyOut)',
]);

let failures = 0;
const check = (ok: boolean, what: string): void => {
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${what}`);
  if (!ok) failures += 1;
};
const hype = (wei: bigint): string => Number(formatEther(wei)).toFixed(6);
const same = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

async function as(address: Address, balance?: string): Promise<ReturnType<typeof createWalletClient>> {
  await test.impersonateAccount({ address });
  if (balance) await test.setBalance({ address, value: parseEther(balance) });
  return createWalletClient({ account: address, chain, transport });
}

async function landed(what: string, run: () => Promise<Hex>): Promise<{ ok: boolean; gas: bigint }> {
  try {
    const receipt = await client.waitForTransactionReceipt({ hash: await run() });
    return { ok: receipt.status === 'success', gas: receipt.gasUsed };
  } catch (error) {
    console.log(`  (${what} failed: ${error instanceof Error ? error.message.split('\n')[0] : String(error)})`);
    return { ok: false, gas: 0n };
  }
}

const code = await client.getCode({ address: WALLET });
const startBlock = await client.getBlockNumber();
console.log(`Launch wallet ${WALLET}, fork at block ${startBlock}`);
console.log(code?.startsWith('0xef0100') ? `  a delegated smart account (app contract 0x${code.slice(8, 48)})` : '  a plain wallet');

const contracts = await resolveContracts(client, MONTRA_REGISTRY);
const factory = contracts.factory;

// ---------------------------------------------------------------------------
console.log('\n1. Montra\'s launch menu, for a coin paired with HYPE');
const count = Number(await client.readContract({ address: factory, abi: factoryAbi, functionName: 'configCount' }));
const rows: Array<{ id: number; fee: number; snipeStart: number; snipeWindow: number }> = [];
// The HYPE rows come first. Reading every row through a fork takes many minutes, so look at the named one or the first sixty.
const ids = CONFIG_ID !== null ? [CONFIG_ID] : Array.from({ length: Math.min(count, 60) }, (_, i) => i);
for (const id of ids) {
  const row = await client.readContract({ address: factory, abi: factoryAbi, functionName: 'getConfig', args: [BigInt(id)] });
  if (!row.enabled || !same(row.quote, zeroAddress)) continue;
  rows.push({ id, fee: row.totalFeePips, snipeStart: row.earlyBuyFeeStartPips, snipeWindow: row.earlyBuyFeeWindow });
}
const windows = [...new Set(rows.filter((row) => row.fee === FEE_PIPS).map((row) => row.snipeWindow))].sort((a, b) => a - b);
console.log(`  the menu has ${count} rows; looked at ${ids.length}, ${rows.length} open for HYPE; fee tiers: ${[...new Set(rows.map((row) => `${row.fee / 10_000}%`))].join(', ')}`);
console.log(`  at ${FEE_PIPS / 10_000}%, the anti-snipe windows on offer (seconds): ${windows.join(', ')}`);
const row = rows.find((r) => r.fee === FEE_PIPS && r.snipeWindow === SNIPE_SECONDS);
check(Boolean(row), `there is a row for a ${FEE_PIPS / 10_000}% fee with a ${SNIPE_SECONDS} s anti-snipe window${row ? ` (id ${row.id}, the first second pays ${row.snipeStart / 10_000}%)` : ''}`);
if (!row) process.exit(1);
check(await client.readContract({ address: factory, abi: factoryAbi, functionName: 'launchEnabled' }), 'launches are switched on');
const launchFee = await client.readContract({ address: factory, abi: factoryAbi, functionName: 'launchFee' });
console.log(`  Montra's launch fee: ${hype(launchFee)} HYPE`);

// ---------------------------------------------------------------------------
console.log('\n2. Launch PULSE from the wallet, fees left on "Your wallet", with a first buy');
const me = await as(WALLET, '2');
const firstBuy = parseEther('0.5');
const params = {
  name: 'PULSE',
  symbol: 'PULSE',
  metadataURI: 'ipfs://rehearsal',
  profile: { logo: 'ipfs://rehearsal', description: 'Rehearsal.', socials: { telegram: '', twitter: 'https://x.com/pulsexperiment', discord: '', website: 'https://experimentalpulse.fun', extra: '' } },
  configId: BigInt(row.id),
  supply: 0n,
  salt: zeroHash.replace(/00$/, '01') as Hex,
  feeRecipients: [],
  feeShares: [],
  firstBuyAmount: firstBuy,
  firstBuyMinOut: 0n,
  permit: { deadline: 0n, v: 0, r: zeroHash, s: zeroHash },
} as const;
let token: Address | null = null;
let launchBlock = 0n;
try {
  const hash = await me.writeContract({ chain, account: WALLET, address: factory, abi: factoryAbi, functionName: 'launch', args: [params], value: launchFee + firstBuy });
  const receipt = await client.waitForTransactionReceipt({ hash });
  const [event] = parseEventLogs({ abi: factoryAbi, eventName: 'TokenLaunched', logs: receipt.logs });
  check(receipt.status === 'success' && Boolean(event), `the launch went through (gas ${receipt.gasUsed})`);
  if (event) {
    token = event.args.token;
    launchBlock = receipt.blockNumber;
    check(same(event.args.creator, WALLET), 'the wallet is the creator');
    check(same(event.args.feeRecipient, WALLET), `the creator fees go to the wallet (${event.args.feeRecipient})`);
    check(!event.args.feeLocked, 'the fee route is not locked');
    check(event.args.firstBuyOut > 0n, `the first buy returned ${Math.round(Number(formatEther(event.args.firstBuyOut))).toLocaleString('en-US')} PULSE for ${hype(event.args.firstBuyIn)} HYPE`);
  }
} catch (error) {
  check(false, `the launch went through (${error instanceof Error ? error.message.split('\n').slice(0, 3).join(' ') : String(error)})`);
}
if (!token) process.exit(1);

// ---------------------------------------------------------------------------
console.log('\n3. The engine finds it by itself');
const watcher = new LaunchWatcher(client, factory, { creators: [WALLET], afterBlock: startBlock, symbol: 'PULSE' });
const found = await Promise.race([watcher.find(), new Promise<null>((resolve) => setTimeout(() => resolve(null), 90_000))]);
watcher.stop();
check(Boolean(found) && same(found!.token, token), `the watcher picked up the launch (${found ? found.token : 'nothing in 90 s'})`);
const pool = await findPool(client, contracts, token, launchBlock - 1n, null);
const poolId = pool.launch.poolId;
const recipient = await client.readContract({ address: pool.hook, abi: hookAbi, functionName: 'recipientOf', args: [poolId] });
const blocker = armBlocker({ dryRun: false, engine: WALLET, feeRecipient: recipient, balance: await client.getBalance({ address: WALLET }), minGas: parseEther('0.001') });
check(blocker === null, `the engine would be armed (blocker: ${blocker})`);
const feeAtLaunch = Number(await client.readContract({ address: pool.hook, abi: hookAbi, functionName: 'currentBuyFeeRate', args: [poolId] })) / 10_000;
console.log(`  the fee on buys right after launch: ${feeAtLaunch}%`);

// ---------------------------------------------------------------------------
console.log('\n4. After the anti-snipe window, a pulse');
await test.increaseTime({ seconds: SNIPE_SECONDS + 15 });
await test.mine({ blocks: 1 });
const feeLater = Number(await client.readContract({ address: pool.hook, abi: hookAbi, functionName: 'currentBuyFeeRate', args: [poolId] })) / 10_000;
check(feeLater <= 10, `the fee on buys is back to ${feeLater}%, under the engine's 10% limit`);

const trader = privateKeyToAccount(generatePrivateKey()).address;
const traderWallet = await as(trader, '200');
const tradeIn = parseEther('10');
const now = (await client.getBlock()).timestamp;
const { result: tradeQuote } = await client.simulateContract({ account: trader, address: contracts.router, abi: routerAbi, functionName: 'quoteExactIn', args: [pool.key, pool.buyZeroForOne, tradeIn] });
const traded = await landed('trade', () =>
  traderWallet.writeContract({
    chain,
    account: trader,
    address: contracts.router,
    abi: routerAbi,
    functionName: 'swapExactIn',
    args: [{ key: pool.key, zeroForOne: pool.buyZeroForOne, amountIn: tradeIn, minAmountOut: (tradeQuote * 90n) / 100n, recipient: trader, deadline: now + 3600n }],
    value: tradeIn,
  }),
);
check(traded.ok, 'somebody else bought 10 HYPE of PULSE');
const waiting = await client.readContract({ address: contracts.lens, abi: lensAbi, functionName: 'creatorClaimable', args: [pool.hook, poolId] });
console.log(`  creator fees waiting: ${hype(waiting)} HYPE (the launch's first buy and the trade)`);

const balance = (): Promise<bigint> => client.getBalance({ address: WALLET });
const tokens = (): Promise<bigint> => client.readContract({ address: token!, abi: tokenAbi, functionName: 'balanceOf', args: [WALLET] });
const supply = (): Promise<bigint> => client.readContract({ address: token!, abi: tokenAbi, functionName: 'totalSupply' });

const beforeClaim = await balance();
const claim = await landed('claim', () => me.writeContract({ chain, account: WALLET, address: pool.hook, abi: hookAbi, functionName: 'claim', args: [poolId, WALLET] }));
const claimed = (await balance()) - beforeClaim;
check(claim.ok && claimed > (waiting * 95n) / 100n, `claim: the fees arrived in the wallet (+${hype(claimed)} HYPE, gas ${claim.gas})`);

const bag = await tokens();
const amountIn = waiting / 2n;
const { result: quoted } = await client.simulateContract({ account: WALLET, address: contracts.router, abi: routerAbi, functionName: 'quoteExactIn', args: [pool.key, pool.buyZeroForOne, amountIn] });
const stamp = (await client.getBlock()).timestamp;
const buy = await landed('buy', () =>
  me.writeContract({
    chain,
    account: WALLET,
    address: contracts.router,
    abi: routerAbi,
    functionName: 'swapExactIn',
    args: [{ key: pool.key, zeroForOne: pool.buyZeroForOne, amountIn, minAmountOut: (quoted * 95n) / 100n, recipient: WALLET, deadline: stamp + 600n }],
    value: amountIn,
  }),
);
const bought = (await tokens()) - bag;
check(buy.ok && bought > 0n, `buy: half the fees bought ${Math.round(Number(formatEther(bought))).toLocaleString('en-US')} PULSE (gas ${buy.gas})`);

const supplyBefore = await supply();
const burn = bought > 0n ? await landed('burn', () => me.writeContract({ chain, account: WALLET, address: token!, abi: tokenAbi, functionName: 'burn', args: [bought] })) : { ok: false, gas: 0n };
check(burn.ok && supplyBefore - (await supply()) === bought, `burn: the supply fell by exactly that (gas ${burn.gas})`);
check((await tokens()) === bag, 'the wallet\'s own PULSE from the first buy was not touched');

console.log(failures === 0 ? '\nAll checks passed: the launch and a pulse work from this wallet.' : `\n${failures} check(s) FAILED.`);
process.exit(failures === 0 ? 0 : 1);
