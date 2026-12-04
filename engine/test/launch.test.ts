import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Keypair } from '@solana/web3.js';
import { WSOL_MINT } from '../src/config.ts';
import { launchMismatch, normaliseSymbol, readLaunchWatch, type LaunchWatch } from '../src/launch.ts';
import { armBlocker } from '../src/pulse.ts';

// Made-up wallets, new on every run.
const DEV = Keypair.generate().publicKey.toBase58();
const ENGINE = Keypair.generate().publicKey.toBase58();
const STRANGER = Keypair.generate().publicKey.toBase58();

const watch: LaunchWatch = { creators: [DEV], after: 1_000, symbol: 'PULSE' };
const launch = { creator: DEV, createdAt: 1_001, quoteMint: WSOL_MINT, symbol: 'PULSE', feeModel: 'standard' };

describe('finding the launch', () => {
  it('takes a standard PULSE launch on SOL from a trusted wallet, after the watch began', () => {
    assert.equal(launchMismatch(launch, watch), null);
    assert.equal(launchMismatch({ ...launch, symbol: 'Pulse ' }, watch), null);
    assert.equal(launchMismatch({ ...launch, createdAt: 1_000 }, watch), null);
  });

  it('refuses anyone else, however the coin is named', () => {
    assert.match(launchMismatch({ ...launch, creator: STRANGER }, watch) ?? '', /trusted/);
  });

  it('does not treat a wallet as trusted because its letters match in another case', () => {
    assert.match(launchMismatch({ ...launch, creator: DEV.toLowerCase() }, watch) ?? '', /trusted/);
  });

  it('refuses an earlier launch from the same wallet', () => {
    assert.match(launchMismatch({ ...launch, createdAt: 999 }, watch) ?? '', /before/);
  });

  it('refuses another ticker or another pair', () => {
    assert.match(launchMismatch({ ...launch, symbol: 'PULSE2' }, watch) ?? '', /ticker/);
    assert.match(launchMismatch({ ...launch, quoteMint: STRANGER }, watch) ?? '', /SOL/);
  });

  it('refuses a reward coin, which pays its creator nothing', () => {
    assert.match(launchMismatch({ ...launch, feeModel: 'holder-rewards' }, watch) ?? '', /standard/);
    assert.match(launchMismatch({ ...launch, feeModel: 'team-rewards' }, watch) ?? '', /standard/);
  });

  it('reads tickers the way people type them', () => {
    assert.equal(normaliseSymbol(' $pulse '), 'PULSE');
    assert.equal(normaliseSymbol('PULSE '), 'PULSE');
  });

  it('is off without a start time, and trusts the engine wallet by default', () => {
    const keep = { ...process.env };
    try {
      delete process.env.LAUNCH_AFTER;
      delete process.env.LAUNCH_CREATORS;
      delete process.env.LAUNCH_SYMBOL;
      delete process.env.ENGINE_SECRET_KEY;
      process.env.ENGINE_ADDRESS = ENGINE;
      assert.equal(readLaunchWatch(), null);

      process.env.LAUNCH_AFTER = '2026-12-03T18:00:00Z';
      assert.deepEqual(readLaunchWatch(), { creators: [ENGINE], after: 1_796_320_800, symbol: 'PULSE' });

      process.env.LAUNCH_AFTER = '1796320800';
      assert.equal(readLaunchWatch()?.after, 1_796_320_800);

      process.env.LAUNCH_CREATORS = `${DEV}, ${ENGINE}`;
      process.env.LAUNCH_SYMBOL = '$pulse';
      assert.deepEqual(readLaunchWatch()?.creators, [DEV, ENGINE]);
      assert.equal(readLaunchWatch()?.symbol, 'PULSE');

      process.env.LAUNCH_AFTER = 'soon';
      assert.throws(() => readLaunchWatch(), /date/);

      process.env.LAUNCH_AFTER = '1796320800';
      process.env.LAUNCH_CREATORS = `0x${'ab'.repeat(20)}`;
      assert.throws(() => readLaunchWatch(), /Solana address/);
    } finally {
      process.env = keep;
    }
  });
});

describe('arming', () => {
  const ready = { dryRun: false, engine: ENGINE, feeRecipient: ENGINE, balance: 10n ** 8n, minGas: 3_000_000n };

  it('is armed with the key, the fees coming to it, and SOL for network fees', () => {
    assert.equal(armBlocker(ready), null);
  });

  it('says what is missing, in the order it has to be fixed', () => {
    assert.equal(armBlocker({ ...ready, engine: null }), 'no-key');
    assert.equal(armBlocker({ ...ready, feeRecipient: DEV }), 'not-fee-recipient');
    assert.equal(armBlocker({ ...ready, feeRecipient: null }), 'not-fee-recipient');
    assert.equal(armBlocker({ ...ready, feeRecipient: ENGINE.toLowerCase() }), 'not-fee-recipient');
    assert.equal(armBlocker({ ...ready, balance: 0n }), 'no-gas');
  });

  it('never blocks a dry run, which sends nothing', () => {
    assert.equal(armBlocker({ ...ready, dryRun: true, engine: null, feeRecipient: null, balance: 0n }), null);
  });
});

describe('the list of burns outside the pulses', () => {
  it('never lets pulse burns crowd the dev burns out', async () => {
    const { Store } = await import('../src/store.ts');
    const { mkdtempSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const store = await Store.open(mkdtempSync(join(tmpdir(), 'pulse-store-')), 'mint');
    const pulse = new Set<string>();
    const isPulseBurn = (tx: string): boolean => pulse.has(tx);

    store.addBurns([{ t: 1, from: DEV, tokens: 10, tx: 'dev', how: 'burn' }], isPulseBurn);
    // 500 pulse burns from the same wallet, each known as a pulse's burn by the time it is seen.
    for (let i = 0; i < 500; i += 1) {
      pulse.add(`pulse${i}`);
      store.addBurns([{ t: 2 + i, from: DEV, tokens: 1, tx: `pulse${i}`, how: 'burn' }], isPulseBurn);
    }
    assert.deepEqual(store.state.burns.items.map((burn) => burn.tx), ['dev']);

    // One that was stored a moment before its pulse was recorded is dropped on the next pass.
    store.addBurns([{ t: 900, from: DEV, tokens: 1, tx: 'early', how: 'burn' }], isPulseBurn);
    assert.equal(store.state.burns.items.length, 2);
    pulse.add('early');
    store.addBurns([], isPulseBurn);
    assert.deepEqual(store.state.burns.items.map((burn) => burn.tx), ['dev']);
  });

  it('keeps a saved state only for the same mint, compared exactly', async () => {
    const { Store } = await import('../src/store.ts');
    const { mkdtempSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const dir = mkdtempSync(join(tmpdir(), 'pulse-store-'));
    const first = await Store.open(dir, DEV);
    first.state.pulseSeq = 7;
    await first.flush();
    assert.equal((await Store.open(dir, DEV)).state.pulseSeq, 7);
    assert.equal((await Store.open(dir, DEV.toLowerCase())).state.pulseSeq, 0);
  });
});
