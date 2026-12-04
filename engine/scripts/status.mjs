/**
 * Where the launch stands, read from the running engine, and the next posts
 * with the real numbers filled in.
 *   npm run status            (from the repo root or from engine/)
 *   ENGINE_URL=http://localhost:8787 npm run status
 * It only reads: nothing here changes the engine or sends anything.
 */
const ENGINE = (process.env.ENGINE_URL ?? 'https://engine-production-9e80fa62.up.railway.app').replace(/\/+$/, '');

const get = async (path) => {
  const response = await fetch(`${ENGINE}${path}`, { signal: AbortSignal.timeout(10_000) });
  if (!response.ok) throw new Error(`${path} answered ${response.status}`);
  return response.json();
};

const compact = (n) => {
  if (n >= 1e9) return `${(n / 1e9).toFixed(2)}B`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(n >= 1e7 ? 1 : 2)}M`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(1)}K`;
  return String(Math.round(n));
};
const sol = (n) => (n >= 10 ? n.toFixed(1) : n >= 1 ? n.toFixed(2) : n >= 0.1 ? n.toFixed(3) : n.toFixed(4));
const yes = (ok, text) => console.log(`  ${ok ? '[x]' : '[ ]'} ${text}`);
const post = (title, lines) => console.log(`\n--- ${title} ---\n${lines.join('\n')}`);

let health;
try {
  health = await get('/health');
} catch (error) {
  console.log(`The engine at ${ENGINE} is not answering: ${error.message}`);
  process.exit(1);
}

console.log(`Engine: ${ENGINE}\n`);

if (health.mode === 'waiting-for-launch') {
  const w = health.watching;
  console.log('WAITING FOR THE LAUNCH');
  if (!w) {
    console.log('  The launch watch is off. Set LAUNCH_AFTER, or set TOKEN_MINT once the coin exists (npm run golive -- <mint>).');
  } else {
    console.log(`  Starts by itself when ${w.creators.join(' or ')} launches ${w.symbol} on StonkFun, as a standard coin against SOL.`);
    const age = w.checkedAt ? Math.floor(Date.now() / 1000) - w.checkedAt : null;
    yes(age !== null && age < 120 && !w.lastError, `asking StonkFun${age === null ? ' (no answer yet)' : ` (last answer ${age}s ago)`}${w.lastError ? `, last error: ${w.lastError}` : ''}`);
    if (w.refused) console.log(`  [!] a launch was turned down: ${w.refused.symbol} ${w.refused.mint}: ${w.refused.why}`);
  }
  yes(Boolean(health.engineWallet), health.engineWallet ? `engine wallet: ${health.engineWallet} (${sol(health.engineSol ?? 0)} SOL)` : 'engine key is NOT set: add ENGINE_SECRET_KEY in Railway (never in chat)');
  const test = health.sendTest;
  if (test) yes(test.ok === true, test.ok === true ? `send test passed in ${test.seconds}s` : `send test: ${test.waiting ?? test.error ?? 'not run'}`);
  console.log(`  Pulses: ${health.pulses}`);
  if (health.engineWallet) {
    // StonkFun pays a coin's creator fees to the wallet that launched it, so that wallet has to be the engine's.
    console.log(`
  Launch on stonkfun.xyz from ${health.engineWallet}: Standard, paired with SOL, ticker ${w?.symbol ?? 'PULSE'}.`);
  }
  process.exit(0);
}

const [token, pulses] = await Promise.all([get('/api/token'), get('/api/pulses')]);
const fix = {
  'no-key': 'add ENGINE_SECRET_KEY in Railway (never in chat)',
  'not-fee-recipient': `StonkFun pays this coin's creator fees to ${health.feeRecipient}, the wallet that launched it. The engine needs that wallet's key; the fees cannot be pointed at ${health.engineWallet ?? 'another wallet'}`,
  'no-gas': `send about 0.05 SOL to the engine wallet ${health.engineWallet ?? ''}`,
};

console.log(`LIVE: ${health.symbol} ${health.token}`);
console.log(`  ${token.links?.buy ?? ''}`);
yes(health.armed, health.armed ? 'armed: real pulses run every interval' : `NOT armed. To fix: ${fix[health.blocker] ?? health.blocker}`);
yes(!health.syncing, health.syncing ? 'still reading the trades' : 'trades are up to date');
console.log(`  engine wallet: ${health.engineWallet ?? 'none'}   SOL in it: ${sol(health.engineSol ?? 0)}`);
console.log(`  creator fees seen so far: ${sol(health.feesSeenSol ?? 0)} SOL   pulse money waiting: ${sol(health.escrowSol ?? 0)} SOL`);
if (health.feeModel && health.feeModel !== 'standard') console.log(`  [!] launched as "${health.feeModel}": StonkFun pays its creator nothing, so no pulse will ever have fees`);
console.log(`  next pulse in ${Math.max(0, health.nextPulseAt - Math.floor(Date.now() / 1000))}s   last pulse: ${health.lastPulse ?? 'none yet'}${health.lastPulseNote ? ` (${health.lastPulseNote})` : ''}`);
if (health.inFlight) console.log(`  a transaction is still on its way: ${health.inFlight.kind} ${health.inFlight.signature}`);
console.log(`  price $${token.priceUsd?.toPrecision(3)}   market cap $${compact(token.mcapUsd ?? 0)}   burned ${compact(token.burned ?? 0)} (${((token.burnedPct ?? 0) * 100).toFixed(2)}%)`);

const burned = pulses.filter((p) => p.status === 'burned' && !p.dry);
post('Launch post: the line to add', [`CA: ${health.token}`]);
if (burned.length) {
  // Every post has one shape: a flat first line, the mechanism, one ending.
  const txLink = (hash) => (hash && token.links?.tx ? `Burn transaction: ${token.links.tx}${hash}` : 'Burn transaction: (not recorded)');
  const first = burned[burned.length - 1];
  post('The contract (launch day, post 2)', [
    'There is one $PULSE.',
    '',
    `Contract: ${health.token}`,
    '',
    'Launched on @launchonsf, on Solana. The site shows the same address, and every pulse.',
    '',
    "If a contract or link doesn't match, it isn't us.",
  ]);
  post('The first pulse (launch day, post 4)', [
    'The first pulse just fired.',
    '',
    `${sol(first.spent)} SOL of creator fees went in as one buy. ${compact(first.tokensBurned)} $PULSE was burned.`,
    '',
    txLink(first.burnTx),
    '',
    'This is the first of many. Every pulse is listed on the site with its buy and its burn.',
  ]);
  post('The question (launch day, post 7)', [
    'Creator fees should do something you can see.',
    '',
    'On PULSE, half of what @launchonsf pays the creator becomes one buy every 5 minutes, and the buy is burned.',
    '',
    `${token.pulsesRun} pulses so far. ${compact(token.totalBurned)} $PULSE burned.`,
    '',
    'What should they do next?',
  ]);
  post('A run of pulses', [
    `${token.pulsesRun} pulses.`,
    '',
    `${sol(token.totalSpent)} SOL of creator fees went into the chart, one buy at a time. ${compact(token.totalBurned)} $PULSE was burned.`,
    '',
    'Every one is on the site with its transactions.',
  ]);
  const big = burned.reduce((a, b) => (b.spent > a.spent ? b : a));
  post('The biggest so far', [`The biggest pulse so far: ${sol(big.spent)} SOL in one buy.`, '', `${compact(big.tokensBurned)} $PULSE burned.`, '', txLink(big.burnTx)]);
  post('Supply', [
    `${((token.burnedPct ?? 0) * 100).toFixed(2)}% of $PULSE is burned.`,
    '',
    `${token.pulsesRun} pulses did that, each one a single buy paid for by creator fees. The supply on the explorer shows it.`,
  ]);
} else {
  console.log('\nNo pulse has burned yet, so there are no numbers to post.');
}
