/**
 * Sets a local fork up for a full rehearsal and keeps it busy: it hands the
 * fixture pool's creator fees to a throwaway wallet, writes that wallet's key
 * to a file for a locally run engine to use, then trades every 20 seconds so
 * there are fees for every pulse. See the rehearsal steps in ../README.md.
 *
 *   FORK_TOKEN=0x… FORK_START_BLOCK=… node scripts/forkplay.ts <file to write the throwaway key to>
 *
 * The key is made here, only ever funded with the fork's play money, and is
 * worthless on the real chain.
 */
import { writeFileSync } from 'node:fs';
import { createPublicClient, createTestClient, createWalletClient, http, parseAbi, parseEther, type Address } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { elysium } from '../src/chain.ts';
import { MONTRA_REGISTRY } from '../src/config.ts';
import { findPool, hookAbi, resolveContracts, routerAbi, tokenAbi } from '../src/montra.ts';

const FORK = process.env.FORK_URL ?? 'http://127.0.0.1:8545';
const TOKEN = need('FORK_TOKEN') as Address;
const START_BLOCK = need('FORK_START_BLOCK');

/** The fixture is named on the command line: a token launched on Montra and the block it launched in. */
function need(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Set ${name}. FORK_TOKEN is a token launched on Montra, FORK_START_BLOCK the block it launched in.`);
  return value;
}
const keyFile = process.argv[2];
if (!keyFile) throw new Error('Usage: node scripts/forkplay.ts <key file>');

const chain = elysium(FORK, 'https://elysium.kinetiq.xyz');
const transport = http(FORK, { timeout: 120_000, retryCount: 1 });
const client = createPublicClient({ chain, transport });
const test = createTestClient({ chain, transport, mode: 'hardhat' });
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function patiently<T>(run: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await run();
    } catch (error) {
      if (attempt >= 8) throw error;
      await sleep(2500 * attempt);
    }
  }
}

const contracts = await patiently(() => resolveContracts(client, MONTRA_REGISTRY));
const pool = await patiently(() => findPool(client, contracts, TOKEN, BigInt(START_BLOCK), null));

const key = generatePrivateKey();
const engine = privateKeyToAccount(key).address;
const recipient = await client.readContract({ address: pool.hook, abi: hookAbi, functionName: 'recipientOf', args: [pool.launch.poolId] });
await test.impersonateAccount({ address: recipient });
await test.setBalance({ address: recipient, value: parseEther('10') });
const owner = createWalletClient({ account: recipient, chain, transport });
await client.waitForTransactionReceipt({
  hash: await owner.writeContract({
    chain,
    account: recipient,
    address: pool.hook,
    abi: parseAbi(['function updateRecipient(bytes32 poolId, address newRecipient)']),
    functionName: 'updateRecipient',
    args: [pool.launch.poolId, engine],
  }),
});
await test.setBalance({ address: engine, value: parseEther('0.3') });
writeFileSync(keyFile, key);
console.log(`fork ready: the pool's fees go to the throwaway wallet ${engine}`);

// A few traders buy and sell, so every pulse has fees and the chart moves.
const traders: Address[] = [];
for (let i = 0; i < 4; i += 1) {
  const trader = privateKeyToAccount(generatePrivateKey()).address;
  await test.impersonateAccount({ address: trader });
  await test.setBalance({ address: trader, value: parseEther('500') });
  traders.push(trader);
}

for (let round = 0; ; round += 1) {
  const trader = traders[round % traders.length];
  const wallet = createWalletClient({ account: trader, chain, transport });
  try {
    const held = await client.readContract({ address: TOKEN, abi: tokenAbi, functionName: 'balanceOf', args: [trader] });
    const sell = round % 3 === 2 && held > 0n;
    if (sell) {
      // The router pulls the tokens, so it needs an approval first.
      const amountIn = held / 3n;
      await client.waitForTransactionReceipt({
        hash: await wallet.writeContract({ chain, account: trader, address: TOKEN, abi: parseAbi(['function approve(address spender, uint256 value) returns (bool)']), functionName: 'approve', args: [contracts.router, amountIn] }),
      });
      const hash = await wallet.writeContract({
        chain,
        account: trader,
        address: contracts.router,
        abi: routerAbi,
        functionName: 'swapExactIn',
        args: [{ key: pool.key, zeroForOne: !pool.buyZeroForOne, amountIn, minAmountOut: 0n, recipient: trader, deadline: BigInt(Math.floor(Date.now() / 1000) + 3600) }],
      });
      await client.waitForTransactionReceipt({ hash });
      console.log(`trade ${round}: sell`);
    } else {
      const amountIn = parseEther(String(4 + (round % 5) * 3));
      const hash = await wallet.writeContract({
        chain,
        account: trader,
        address: contracts.router,
        abi: routerAbi,
        functionName: 'swapExactIn',
        args: [{ key: pool.key, zeroForOne: pool.buyZeroForOne, amountIn, minAmountOut: 0n, recipient: trader, deadline: BigInt(Math.floor(Date.now() / 1000) + 3600) }],
        value: amountIn,
      });
      await client.waitForTransactionReceipt({ hash });
      console.log(`trade ${round}: buy ${4 + (round % 5) * 3} HYPE`);
    }
  } catch (error) {
    console.log(`trade ${round} failed: ${error instanceof Error ? error.message.split('\n')[0] : error}`);
  }
  await sleep(20_000);
}
