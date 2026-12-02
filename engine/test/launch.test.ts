import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { burnWallets } from '../src/burns.ts';
import { launchMismatch, normaliseSymbol, readLaunchWatch, type LaunchWatch } from '../src/launch.ts';
import { armBlocker } from '../src/pulse.ts';

// Made-up addresses. DEV is mixed case with a valid checksum, so the case checks below mean something.
const DEV = '0xABcdEFABcdEFabcdEfAbCdefabcdeFABcDEFabCD';
const ENGINE = '0x1111111111111111111111111111111111111111';
const STRANGER = '0x2222222222222222222222222222222222222222';
const HYPE = '0x0000000000000000000000000000000000000000';

const watch: LaunchWatch = { creators: [DEV], afterBlock: 100n, symbol: 'PULSE' };
const launch = { creator: DEV, block: 101n, quote: HYPE, symbol: 'PULSE' };

describe('finding the launch', () => {
  it('takes a PULSE launch on HYPE from a trusted wallet, after the start block', () => {
    assert.equal(launchMismatch(launch, watch), null);
    assert.equal(launchMismatch({ ...launch, creator: DEV.toLowerCase(), symbol: 'Pulse ' }, watch), null);
  });

  it('refuses anyone else, however the token is named', () => {
    assert.match(launchMismatch({ ...launch, creator: STRANGER }, watch) ?? '', /trusted/);
  });

  it('refuses an earlier launch from the same wallet', () => {
    assert.match(launchMismatch({ ...launch, block: 100n }, watch) ?? '', /older/);
    assert.match(launchMismatch({ ...launch, block: 5n }, watch) ?? '', /older/);
  });

  it('refuses another ticker or another pair', () => {
    assert.match(launchMismatch({ ...launch, symbol: 'PULSE2' }, watch) ?? '', /ticker/);
    assert.match(launchMismatch({ ...launch, quote: STRANGER }, watch) ?? '', /HYPE/);
  });

  it('reads tickers the way people type them', () => {
    assert.equal(normaliseSymbol(' $pulse '), 'PULSE');
    assert.equal(normaliseSymbol('PULSE '), 'PULSE');
  });

  it('is off without a start block, and trusts DEV_WALLET by default', () => {
    const keep = { ...process.env };
    try {
      delete process.env.LAUNCH_AFTER_BLOCK;
      delete process.env.LAUNCH_CREATORS;
      delete process.env.LAUNCH_SYMBOL;
      process.env.DEV_WALLET = DEV;
      assert.equal(readLaunchWatch(), null);

      process.env.LAUNCH_AFTER_BLOCK = '14000000';
      assert.deepEqual(readLaunchWatch(), { creators: [DEV], afterBlock: 14_000_000n, symbol: 'PULSE' });

      process.env.LAUNCH_CREATORS = `${DEV}, ${ENGINE}`;
      process.env.LAUNCH_SYMBOL = '$pulse';
      assert.deepEqual(readLaunchWatch()?.creators, [DEV, ENGINE]);

      process.env.LAUNCH_AFTER_BLOCK = 'soon';
      assert.throws(() => readLaunchWatch(), /block number/);
    } finally {
      process.env = keep;
    }
  });
});

describe('arming', () => {
  const ready = { dryRun: false, engine: ENGINE, feeRecipient: ENGINE, balance: 10n ** 17n, minGas: 10n ** 15n };

  it('is armed with the key, the fees and gas', () => {
    assert.equal(armBlocker(ready), null);
    assert.equal(armBlocker({ ...ready, feeRecipient: ENGINE.toUpperCase().replace('0X', '0x') }), null);
  });

  it('says what is missing, in the order it has to be fixed', () => {
    assert.equal(armBlocker({ ...ready, engine: null }), 'no-key');
    assert.equal(armBlocker({ ...ready, feeRecipient: DEV }), 'not-fee-recipient');
    assert.equal(armBlocker({ ...ready, feeRecipient: null }), 'not-fee-recipient');
    assert.equal(armBlocker({ ...ready, balance: 0n }), 'no-gas');
  });

  it('never blocks a dry run, which sends nothing', () => {
    assert.equal(armBlocker({ ...ready, dryRun: true, engine: null, feeRecipient: null, balance: 0n }), null);
  });
});

describe('whose burns are listed', () => {
  it('lists the creator and the dev wallet once, and never the engine wallet', () => {
    assert.deepEqual(burnWallets([DEV, DEV.toLowerCase(), null, ENGINE, STRANGER], ENGINE), [DEV, STRANGER]);
    assert.deepEqual(burnWallets([ENGINE], ENGINE), []);
  });
});

describe('the list of burns outside the pulses', () => {
  it('never lets pulse burns crowd the dev burns out', async () => {
    const { Store } = await import('../src/store.ts');
    const { mkdtempSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const store = await Store.open(mkdtempSync(join(tmpdir(), 'pulse-store-')), '0xtoken');
    const pulse = new Set<string>();
    const isPulseBurn = (tx: string): boolean => pulse.has(tx);

    store.addBurns([{ t: 1, from: DEV, tokens: 10, tx: '0xdev', how: 'dead' }], isPulseBurn);
    // 500 pulse burns from the same wallet, each known as a pulse's burn by the time it is seen.
    for (let i = 0; i < 500; i += 1) {
      pulse.add(`0xpulse${i}`);
      store.addBurns([{ t: 2 + i, from: DEV, tokens: 1, tx: `0xpulse${i}`, how: 'burn' }], isPulseBurn);
    }
    assert.deepEqual(store.state.burns.items.map((burn) => burn.tx), ['0xdev']);

    // One that was stored a moment before its pulse was recorded is dropped on the next pass.
    store.addBurns([{ t: 900, from: DEV, tokens: 1, tx: '0xearly', how: 'burn' }], isPulseBurn);
    assert.equal(store.state.burns.items.length, 2);
    pulse.add('0xearly');
    store.addBurns([], isPulseBurn);
    assert.deepEqual(store.state.burns.items.map((burn) => burn.tx), ['0xdev']);
  });
});
