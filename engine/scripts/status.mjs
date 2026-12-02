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
const hype = (n) => (n >= 10 ? n.toFixed(1) : n >= 1 ? n.toFixed(2) : n.toFixed(3));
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
    console.log('  The launch watch is off. Set LAUNCH_AFTER_BLOCK, or set TOKEN_ADDRESS once the token exists (npm run golive -- <address>).');
  } else {
    console.log(`  Starts by itself when ${w.creators.join(' or ')} launches ${w.symbol} on Montra.`);
    const behind = w.scannedTo && w.headBlock ? Number(w.headBlock) - Number(w.scannedTo) : null;
    yes(behind !== null && behind < 600 && !w.lastError, `watching the chain${behind === null ? '' : ` (${behind} blocks behind)`}${w.lastError ? `, last error: ${w.lastError}` : ''}`);
  }
  yes(Boolean(health.engineWallet), health.engineWallet ? `engine key is set: wallet ${health.engineWallet}` : 'engine key is NOT set: add ENGINE_PRIVATE_KEY in Railway (never in chat)');
  if (health.keyProblem) console.log(`      problem with the key: ${health.keyProblem}`);
  const test = health.sendTest;
  if (test) yes(test.ok === true, test.ok === true ? `send test passed in ${test.seconds}s through ${test.route}` : `send test: ${test.state ?? test.error ?? 'not run'}`);
  console.log(`  Pulses: ${health.pulses}`);
  if (health.engineWallet) {
    // When the wallet that launches is the engine's own, Montra's default already pays it the fees.
    const launcher = (w?.creators ?? []).some((creator) => creator.toLowerCase() === health.engineWallet.toLowerCase());
    console.log(
      launcher
        ? `\n  Launch from ${health.engineWallet} and leave "Where your share goes" on "Your wallet".`
        : `\n  In Montra's launch form, under "Where your share goes", choose "Another address" and paste:\n  ${health.engineWallet}`,
    );
  }
  process.exit(0);
}

const [token, pulses] = await Promise.all([get('/api/token'), get('/api/pulses')]);
const fix = {
  'no-key': 'add ENGINE_PRIVATE_KEY in Railway (never in chat)',
  'not-fee-recipient': `on the token's Montra page, hand the creator fees to the engine wallet ${health.engineWallet ?? ''}. They go to ${health.feeRecipient} now`,
  'no-gas': `send about 0.1 HYPE on Elysium to the engine wallet ${health.engineWallet ?? ''}`,
};

console.log(`LIVE: ${health.symbol} ${health.token}`);
console.log(`  ${token.links?.buy ?? ''}`);
yes(health.armed, health.armed ? 'armed: real pulses run every interval' : `NOT armed. To fix: ${fix[health.blocker] ?? health.blocker}`);
yes(!health.syncing, health.syncing ? 'still reading the trades' : 'trades are up to date');
console.log(`  engine wallet: ${health.engineWallet ?? 'none'}   HYPE for gas: ${hype(health.engineHype ?? 0)}`);
console.log(`  fees waiting on Montra: ${hype(health.claimableHype ?? 0)} HYPE   fee on buys now: ${health.buyFeePct}%`);
console.log(`  next pulse in ${Math.max(0, health.nextPulseAt - Math.floor(Date.now() / 1000))}s   last pulse: ${health.lastPulse ?? 'none yet'}${health.lastPulseNote ? ` (${health.lastPulseNote})` : ''}`);
if (health.inFlight) console.log(`  a transaction is still on its way: ${health.inFlight.kind} ${health.inFlight.hash}`);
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
    'Launched on @MontraXYZ, on @Enter_Elysium. The site shows the same address, and every pulse.',
    '',
    "If a contract or link doesn't match, it isn't us.",
  ]);
  post('The first pulse (launch day, post 4)', [
    'The first pulse just fired.',
    '',
    `${hype(first.spent)} HYPE of creator fees went in as one buy. ${compact(first.tokensBurned)} $PULSE was burned.`,
    '',
    txLink(first.burnTx),
    '',
    'This is the first of many. Every pulse is listed on the site with its claim, its buy and its burn.',
  ]);
  post('The question (launch day, post 7)', [
    'Creator fees should do something you can see.',
    '',
    'On PULSE, half of what @MontraXYZ pays the creator becomes one buy every 5 minutes, and the buy is burned.',
    '',
    `${token.pulsesRun} pulses so far. ${compact(token.totalBurned)} $PULSE burned.`,
    '',
    'What should they do next?',
  ]);
  post('A run of pulses', [
    `${token.pulsesRun} pulses.`,
    '',
    `${hype(token.totalSpent)} HYPE of creator fees went into the chart, one buy at a time. ${compact(token.totalBurned)} $PULSE was burned.`,
    '',
    'Every one is on the site with its transactions.',
  ]);
  const big = burned.reduce((a, b) => (b.spent > a.spent ? b : a));
  post('The biggest so far', [`The biggest pulse so far: ${hype(big.spent)} HYPE in one buy.`, '', `${compact(big.tokensBurned)} $PULSE burned.`, '', txLink(big.burnTx)]);
  post('Supply', [
    `${((token.burnedPct ?? 0) * 100).toFixed(2)}% of $PULSE is burned.`,
    '',
    `${token.pulsesRun} pulses did that, each one a single buy paid for by creator fees. The supply on the explorer shows it.`,
  ]);
} else {
  console.log('\nNo pulse has burned yet, so there are no numbers to post.');
}
