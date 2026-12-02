/**
 * The fallback for launch day. Normally the engine finds the launch by itself
 * (src/launch.ts). If the token was launched from a wallet it does not watch,
 * or under another ticker, point the engine at it by hand:
 *
 *   npm run golive -- 0xTOKEN            (from the repo root or from engine/)
 *
 * It checks the address is a Montra launch on Elysium, shows who created it
 * and who gets its fees, then sets TOKEN_ADDRESS and START_BLOCK on the
 * Railway service and waits for the engine to come up on it. It changes
 * nothing else: whether pulses run is still decided by the engine's key, the
 * fee recipient and gas.
 */
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPublicClient, formatEther, getAddress, http, isAddress, parseAbi, parseAbiItem, stringToHex } from 'viem';

const ENGINE = (process.env.ENGINE_URL ?? 'https://engine-production-9e80fa62.up.railway.app').replace(/\/+$/, '');
const REGISTRY = '0xF1E2FA75422F889e565F3142bdbf60B28dce2aa7';
const WINDOW = 100_000n;
/** How far back to look for the launch: about a day of Elysium's 100 ms blocks. */
const LOOK_BACK = 900_000n;

const raw = process.argv[2] ?? '';
if (!isAddress(raw, { strict: false })) {
  console.error('Usage: npm run golive -- 0xTOKEN_ADDRESS');
  process.exit(1);
}
const token = getAddress(raw);

const client = createPublicClient({ transport: http(process.env.RPC_URL ?? 'https://rpc.montramarkets.xyz', { retryCount: 3 }) });
const factory = await client.readContract({
  address: REGISTRY,
  abi: parseAbi(['function get(bytes32 key) view returns (address)']),
  functionName: 'get',
  args: [stringToHex('factory', { size: 32 })],
});
const launched = parseAbiItem(
  'event TokenLaunched(address indexed token, address indexed creator, bytes32 indexed poolId, uint256 configId, address quote, bool quoteIsCurrency0, uint256 supply, int24 startTick, address feeRecipient, bool feeLocked, uint256 firstBuyIn, uint256 firstBuyOut)',
);

const head = await client.getBlockNumber();
let found = null;
for (let to = head; to > head - LOOK_BACK && to > 0n && !found; to -= WINDOW) {
  const from = to - WINDOW + 1n > 0n ? to - WINDOW + 1n : 0n;
  const logs = await client.getLogs({ address: factory, event: launched, args: { token }, fromBlock: from, toBlock: to });
  found = logs[0] ?? null;
}
if (!found) {
  console.error(`${token} is not a Montra launch from the last day on Elysium. Check the address.`);
  process.exit(1);
}

const erc20 = parseAbi(['function name() view returns (string)', 'function symbol() view returns (string)']);
const [name, symbol] = await Promise.all([
  client.readContract({ address: token, abi: erc20, functionName: 'name' }),
  client.readContract({ address: token, abi: erc20, functionName: 'symbol' }),
]);
const a = found.args;
console.log(`Found: ${name.trim()} (${symbol.trim()}) ${token}`);
console.log(`  launched in block ${found.blockNumber} by ${a.creator}`);
console.log(`  creator fees go to ${a.feeRecipient}${a.feeLocked ? ' (locked)' : ''}`);
console.log(`  supply ${formatEther(a.supply ?? 0n)}, first buy ${formatEther(a.firstBuyIn ?? 0n)} HYPE`);
if (a.quote !== '0x0000000000000000000000000000000000000000') {
  console.error('It is not paired with HYPE. The engine only handles HYPE launches.');
  process.exit(1);
}

const engineDir = join(dirname(fileURLToPath(import.meta.url)), '..');
console.log('\nSetting TOKEN_ADDRESS and START_BLOCK on Railway…');
const set = spawnSync(
  'railway',
  ['variables', '--service', 'engine', '--set', `TOKEN_ADDRESS=${token}`, '--set', `START_BLOCK=${found.blockNumber}`],
  { cwd: engineDir, stdio: 'inherit', shell: true },
);
if (set.status !== 0) {
  console.error('Railway did not take the variables. Run `railway login` and `railway link` in engine/, or set them in the dashboard.');
  process.exit(1);
}

console.log('Waiting for the engine to restart on the token…');
for (let i = 0; i < 60; i += 1) {
  await new Promise((resolve) => setTimeout(resolve, 5_000));
  try {
    const health = await (await fetch(`${ENGINE}/health`, { signal: AbortSignal.timeout(8_000) })).json();
    if (health.token?.toLowerCase() === token.toLowerCase()) {
      console.log(`\nThe engine is on ${health.symbol}. ${health.armed ? 'Armed: pulses run every interval.' : `Not armed yet: ${health.blocker}.`}`);
      console.log('Run `npm run status` for the full picture.');
      process.exit(0);
    }
  } catch {
    // Restarting.
  }
}
console.error('The engine has not come up on the token after 5 minutes. Check its logs: railway logs --service engine');
process.exit(1);
