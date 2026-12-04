import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { chartPayload, pulsesPayload, tokenPayload, tradesPayload, type Snapshot } from '../src/payload.ts';
import type { PulseRecord } from '../src/types.ts';

const pulse = (id: number, status: PulseRecord['status']): PulseRecord => ({
  id,
  t: 1_000 + id * 300,
  status,
  dry: false,
  pot: 1,
  claimed: 2,
  spent: status === 'burned' ? 1 : 0,
  tokensBurned: status === 'burned' ? 50_000 : 0,
  devSent: 1,
  claimTx: null,
  devTx: null,
  buyTx: null,
  burnTx: null,
  note: null,
  finishedAt: 0,
});

const snapshot: Snapshot = {
  now: 2_000,
  dryRun: false,
  armed: true,
  syncing: false,
  chain: 'Solana',
  launchpad: 'StonkFun',
  quoteSymbol: 'SOL',
  graduated: false,
  curveProgress: 0.4,
  token: 'mint',
  name: 'PULSE',
  symbol: 'PULSE',
  poolId: 'pool',
  wallet: 'engine',
  feeRecipient: 'engine',
  rules: { intervalSec: 300, minBuy: 0.05, gasReserve: 0.1, slippagePct: 5 },
  priceQuote: 0.000001,
  usdPerQuote: 40,
  supply0: 1_000_000_000,
  supply: 900_000_000,
  dead: 0,
  marketUpdatedAt: 1_990,
  burns: [],
  escrow: 0.2,
  accruing: 0.3,
  nextPulseAt: 2_100,
  pulsesRun: 3,
  totalSpent: 1.5,
  totalBurned: 100_000_000,
  lastPulse: pulse(3, 'burned'),
  links: { buy: 'b', explorer: 'e', wallet: 'w', tx: 't/' },
};

type Json = Record<string, any>;

describe('token payload', () => {
  it('has every field the site reads', () => {
    const p = tokenPayload(snapshot) as Json;
    const keys = [
      'token', 'wallet', 'priceUsd', 'priceQuote', 'usdPerQuote', 'supply0', 'supply', 'burned', 'burnedPct',
      'mcapUsd', 'realMcapUsd', 'marketUpdatedAt', 'graduated', 'nextPulseAt', 'pulsesRun', 'totalSpent', 'totalBurned', 'now',
    ];
    for (const key of keys) assert.ok(key in p, `missing ${key}`);
    assert.deepEqual(Object.keys(p.rules).sort(), ['gasReserve', 'intervalSec', 'minBuy', 'slippagePct']);
    assert.ok('escrow' in p.pot && 'accruing' in p.pot && 'estTokens' in p.pot);
    assert.ok('buy' in p.links && 'explorer' in p.links && 'wallet' in p.links && 'tx' in p.links);
  });

  it('does not publish the fee split', () => {
    const p = tokenPayload(snapshot) as Json;
    for (const key of ['devWallet', 'devSent', 'sharePct']) assert.ok(!(key in p), `token payload has ${key}`);
    assert.ok(!('sharePct' in p.rules) && !('devHeld' in p.pot));
    const [row] = pulsesPayload([pulse(1, 'burned')]);
    for (const key of ['claimed', 'devSent', 'devTx']) assert.ok(!(key in row), `pulse payload has ${key}`);
  });

  it('computes burns and market caps from supply', () => {
    const p = tokenPayload(snapshot) as Json;
    assert.equal(p.burned, 100_000_000);
    assert.equal(p.burnedPct, 0.1);
    assert.ok(Math.abs(p.priceUsd - 0.00004) < 1e-12);
    assert.ok(Math.abs(p.mcapUsd - 40_000) < 1e-6);
    assert.ok(Math.abs(p.realMcapUsd - 36_000) < 1e-6);
    assert.ok(Math.abs(p.pot.estTokens - 500_000) < 1e-6);
  });
});

describe('burns outside the pulses', () => {
  it('counts tokens at the dead address as burned, and out of the real market cap', () => {
    const p = tokenPayload({ ...snapshot, dead: 50_000_000 }) as Json;
    assert.equal(p.burned, 150_000_000);
    assert.equal(p.burnedPct, 0.15);
    assert.ok(Math.abs(p.realMcapUsd - 34_000) < 1e-6);
    assert.ok(Math.abs(p.mcapUsd - 40_000) < 1e-6);
  });

  it('lists them newest first, and says whether pulses are armed', () => {
    const burns = [
      { t: 10, from: '0xdev', tokens: 5, tx: '0xa', how: 'dead' as const },
      { t: 20, from: '0xdev', tokens: 7, tx: '0xb', how: 'burn' as const },
    ];
    const p = tokenPayload({ ...snapshot, burns, armed: false }) as Json;
    assert.deepEqual(p.burns.map((b: { tx: string }) => b.tx), ['0xb', '0xa']);
    assert.equal(p.armed, false);
  });

  it('carries why a pulse rolled over', () => {
    const [row] = pulsesPayload([{ ...pulse(1, 'rolled'), reason: 'in-flight', note: 'waits' }]);
    assert.equal(row.reason, 'in-flight');
  });
});

describe('lists', () => {
  it('returns pulses and trades newest first', () => {
    const list = pulsesPayload([pulse(1, 'rolled'), pulse(2, 'burned')]);
    assert.deepEqual(list.map((p) => p.id), [2, 1]);
    const trades = tradesPayload([
      { t: 1, side: 'buy', quote: 1, tokens: 1, priceQuote: 1, usdPerQuote: 2, wallet: 'a', tx: 'x', engine: false },
      { t: 2, side: 'sell', quote: 1, tokens: 1, priceQuote: 1, usdPerQuote: 2, wallet: 'b', tx: 'y', engine: true },
    ]);
    assert.deepEqual(trades.map((t) => t.t), [2, 1]);
    assert.equal(trades[0].engine, true);
  });

  it('chart sends only new points and only burned pulses', () => {
    const chart = chartPayload(
      [
        { t: 1, c: 1, s: 'buy', q: 1 },
        { t: 5, c: 2, s: 'sell', q: 1 },
      ],
      [pulse(1, 'rolled'), pulse(2, 'burned')],
      3,
      0.1,
      10,
    ) as Json;
    assert.equal(chart.points.length, 1);
    assert.deepEqual(chart.pulses.map((p: { id: number }) => p.id), [2]);
  });
});
