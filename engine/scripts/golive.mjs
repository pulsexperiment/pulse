/**
 * The fallback for launch day. Normally the engine finds the launch by itself
 * (src/launch.ts). If the coin was launched from a wallet it does not watch,
 * or under another ticker, point the engine at it by hand:
 *
 *   npm run golive -- <mint address>            (from the repo root or from engine/)
 *
 * It checks the mint is a StonkFun launch, shows who created it and how, then
 * sets TOKEN_MINT on the Railway service and waits for the engine to come up
 * on it. It changes nothing else: whether pulses run is still decided by the
 * engine's key, who launched the coin, and SOL for network fees.
 */
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ENGINE = (process.env.ENGINE_URL ?? 'https://engine-production-9e80fa62.up.railway.app').replace(/\/+$/, '');
const STONKFUN = (process.env.STONKFUN_URL ?? 'https://www.stonkfun.xyz').replace(/\/+$/, '');
const SOL = 'So11111111111111111111111111111111111111112';

const mint = (process.argv[2] ?? '').trim();
if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(mint)) {
  console.error('Usage: npm run golive -- <mint address>');
  process.exit(1);
}

const response = await fetch(`${STONKFUN}/api/public/v1/tokens/${mint}`, { signal: AbortSignal.timeout(15_000) });
if (!response.ok) {
  console.error(`StonkFun does not list ${mint} (it answered ${response.status}). Check the address.`);
  process.exit(1);
}
const { token = {}, launch = {} } = (await response.json()).data ?? {};
const feeModel = token.feeModel ?? token.mode;
console.log(`Found: ${String(token.name).trim()} (${String(token.symbol).trim()}) ${mint}`);
console.log(`  launched ${token.createdAt ?? launch.createdAt} by ${launch.creator ?? '(creator not listed)'}`);
console.log(`  kind: ${feeModel}, paired with ${token.quote?.symbol}, status ${token.status}`);
if (token.quote?.mint !== SOL) {
  console.error('It is not paired with SOL. The engine only handles SOL pairs.');
  process.exit(1);
}
if (feeModel !== 'standard') {
  console.log(`\n  WARNING: this is a "${feeModel}" coin. StonkFun pays its creator nothing, so there will be no fees to pulse with.`);
}

const engineDir = join(dirname(fileURLToPath(import.meta.url)), '..');
console.log('\nSetting TOKEN_MINT on Railway…');
const set = spawnSync('railway', ['variables', '--service', 'engine', '--set', `TOKEN_MINT=${mint}`], { cwd: engineDir, stdio: 'inherit', shell: true });
if (set.status !== 0) {
  console.error('Railway did not take the variable. Run `railway login` and `railway link` in engine/, or set it in the dashboard.');
  process.exit(1);
}

console.log('Waiting for the engine to restart on the coin…');
for (let i = 0; i < 60; i += 1) {
  await new Promise((resolve) => setTimeout(resolve, 5_000));
  try {
    const health = await (await fetch(`${ENGINE}/health`, { signal: AbortSignal.timeout(8_000) })).json();
    if (health.token === mint) {
      console.log(`\nThe engine is on ${health.symbol}. ${health.armed ? 'Armed: pulses run every interval.' : `Not armed yet: ${health.blocker}.`}`);
      console.log('Run `npm run status` for the full picture.');
      process.exit(0);
    }
  } catch {
    // Restarting.
  }
}
console.error('The engine has not come up on the coin after 5 minutes. Check its logs: railway logs --service engine');
process.exit(1);
