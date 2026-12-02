/**
 * Runs a pulse's three calls (claim, buy, burn) as a real wallet, on a local
 * fork of Elysium. It answers one question before a launch: does Montra accept
 * this wallet as it is today? A wallet that an app has turned into a delegated
 * smart account (EIP-7702) runs that app's code whenever it receives HYPE, so
 * it can behave differently from a plain wallet.
 *
 * The fork must run Elysium's current rules (hardfork "prague") and be taken at
 * a block where the wallet already is what it is now. No key is needed: the
 * fork lets the script act as the wallet.
 *
 *   FORK_URL=http://127.0.0.1:8546 FORK_WALLET=0x… FORK_TOKEN=0x… FORK_START_BLOCK=… node scripts/forkwallet.ts     (from engine/)
 */
import { createPublicClient, createTestClient, createWalletClient, formatEther, http, parseAbi, parseEther, type Address, type Hex } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { elysium } from '../src/chain.ts';
import { MONTRA_REGISTRY } from '../src/config.ts';
import { findPool, hookAbi, lensAbi, resolveContracts, routerAbi, tokenAbi } from '../src/montra.ts';

const FORK = process.env.FORK_URL ?? 'http://127.0.0.1:8546';
const WALLET = process.env.FORK_WALLET as Address | undefined;
const TOKEN = need('FORK_TOKEN') as Address;
const START_BLOCK = need('FORK_START_BLOCK');

/** The fixture is named on the command line: a token launched on Montra and the block it launched in. */
function need(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Set ${name}. FORK_TOKEN is a token launched on Montra, FORK_START_BLOCK the block it launched in.`);
  return value;
}
if (!WALLET) throw new Error('Set FORK_WALLET to the wallet to test.');

const chain = elysium(FORK, 'https://elysium.kinetiq.xyz');
const transport = http(FORK, { timeout: 180_000, retryCount: 2 });
const client = createPublicClient({ chain, transport });
const test = createTestClient({ chain, transport, mode: 'hardhat' });

let failures = 0;
const check = (ok: boolean, what: string): void => {
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${what}`);
  if (!ok) failures += 1;
};
const hype = (wei: bigint): string => Number(formatEther(wei)).toFixed(6);
const updateAbi = parseAbi(['function updateRecipient(bytes32 poolId, address newRecipient)']);

async function as(address: Address, fund = true): Promise<ReturnType<typeof createWalletClient>> {
  await test.impersonateAccount({ address });
  if (fund) await test.setBalance({ address, value: parseEther('200') });
  return createWalletClient({ account: address, chain, transport });
}

/** Sends a call as the wallet and says how it went, without throwing on a revert. */
async function attempt(what: string, run: () => Promise<Hex>): Promise<{ ok: boolean; gas: bigint }> {
  try {
    const receipt = await client.waitForTransactionReceipt({ hash: await run() });
    return { ok: receipt.status === 'success', gas: receipt.gasUsed };
  } catch (error) {
    console.log(`  (${what} failed: ${error instanceof Error ? error.message.split('\n')[0] : String(error)})`);
    return { ok: false, gas: 0n };
  }
}

const code = await client.getCode({ address: WALLET });
const delegated = Boolean(code?.startsWith('0xef0100'));
console.log(`Wallet ${WALLET} on the fork at block ${await client.getBlockNumber()}`);
console.log(delegated ? `  it is a delegated smart account: its code is the app contract 0x${code!.slice(8, 48)}` : `  it is a plain wallet (${code ?? 'no code'})`);

const contracts = await resolveContracts(client, MONTRA_REGISTRY);
const pool = await findPool(client, contracts, TOKEN, BigInt(START_BLOCK), null);
const poolId = pool.launch.poolId;
const balance = (): Promise<bigint> => client.getBalance({ address: WALLET });
const tokens = (): Promise<bigint> => client.readContract({ address: TOKEN, abi: tokenAbi, functionName: 'balanceOf', args: [WALLET] });
const supply = (): Promise<bigint> => client.readContract({ address: TOKEN, abi: tokenAbi, functionName: 'totalSupply' });
const claimable = (): Promise<bigint> => client.readContract({ address: contracts.lens, abi: lensAbi, functionName: 'creatorClaimable', args: [pool.hook, poolId] });

// Make the wallet the pool's fee recipient, as a launch from it would, and let a trade leave fees.
const recipient = await client.readContract({ address: pool.hook, abi: hookAbi, functionName: 'recipientOf', args: [poolId] });
const owner = await as(recipient);
await client.waitForTransactionReceipt({ hash: await owner.writeContract({ chain, account: recipient, address: pool.hook, abi: updateAbi, functionName: 'updateRecipient', args: [poolId, WALLET] }) });
const trader = privateKeyToAccount(generatePrivateKey()).address;
const traderWallet = await as(trader);
const tradeIn = parseEther('20');
const { result: tradeQuote } = await client.simulateContract({ address: contracts.router, abi: routerAbi, functionName: 'quoteExactIn', args: [pool.key, pool.buyZeroForOne, tradeIn] });
await client.waitForTransactionReceipt({
  hash: await traderWallet.writeContract({
    chain,
    account: trader,
    address: contracts.router,
    abi: routerAbi,
    functionName: 'swapExactIn',
    args: [{ key: pool.key, zeroForOne: pool.buyZeroForOne, amountIn: tradeIn, minAmountOut: (tradeQuote * 90n) / 100n, recipient: trader, deadline: BigInt(Math.floor(Date.now() / 1000) + 3600) }],
    value: tradeIn,
  }),
});

const me = await as(WALLET, false);
await test.setBalance({ address: WALLET, value: parseEther('0.2') });
const waiting = await claimable();
console.log(`  fees waiting: ${hype(waiting)} HYPE; the wallet starts with 0.2 HYPE`);

console.log('\n1. A plain payment of HYPE into the wallet');
{
  const before = await balance();
  const sent = await attempt('payment', () => traderWallet.sendTransaction({ chain, account: trader, to: WALLET, value: parseEther('0.01') }));
  const got = (await balance()) - before;
  check(sent.ok, `the payment went through (gas ${sent.gas})`);
  check(got === parseEther('0.01'), `all of it stayed in the wallet (+${hype(got)} HYPE)`);
}

console.log('\n2. Claim the creator fees, as the engine does');
let claimed = 0n;
{
  const before = await balance();
  const sent = await attempt('claim', () => me.writeContract({ chain, account: WALLET, address: pool.hook, abi: hookAbi, functionName: 'claim', args: [poolId, WALLET] }));
  claimed = (await balance()) - before;
  check(sent.ok, `the claim went through (gas ${sent.gas})`);
  check(claimed > (waiting * 95n) / 100n, `the fees arrived and stayed in the wallet (+${hype(claimed)} of ${hype(waiting)} HYPE, after gas)`);
}

console.log('\n3. Buy with half of it, as the engine does');
let bought = 0n;
{
  const amountIn = waiting / 2n;
  const before = await tokens();
  const { result: quoted } = await client.simulateContract({ account: WALLET, address: contracts.router, abi: routerAbi, functionName: 'quoteExactIn', args: [pool.key, pool.buyZeroForOne, amountIn] });
  const block = await client.getBlock();
  const sent = await attempt('buy', () =>
    me.writeContract({
      chain,
      account: WALLET,
      address: contracts.router,
      abi: routerAbi,
      functionName: 'swapExactIn',
      args: [{ key: pool.key, zeroForOne: pool.buyZeroForOne, amountIn, minAmountOut: (quoted * 95n) / 100n, recipient: WALLET, deadline: block.timestamp + 600n }],
      value: amountIn,
    }),
  );
  bought = (await tokens()) - before;
  check(sent.ok, `the buy went through (gas ${sent.gas})`);
  check(bought > 0n, `the tokens arrived in the wallet (+${Math.round(Number(formatEther(bought))).toLocaleString('en-US')})`);
}

console.log('\n4. Burn what it bought, as the engine does');
{
  const before = await supply();
  const sent = bought > 0n ? await attempt('burn', () => me.writeContract({ chain, account: WALLET, address: TOKEN, abi: tokenAbi, functionName: 'burn', args: [bought] })) : { ok: false, gas: 0n };
  check(sent.ok, `the burn went through (gas ${sent.gas})`);
  check(before - (await supply()) === bought && bought > 0n, 'the supply fell by exactly what was bought');
}

console.log(`\n  the wallet ends with ${hype(await balance())} HYPE`);
console.log(failures === 0 ? '\nAll checks passed: Montra accepts this wallet as it is.' : `\n${failures} check(s) FAILED.`);
process.exit(failures === 0 ? 0 : 1);
