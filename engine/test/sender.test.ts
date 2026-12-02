import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { nextStep, readRefusal } from '../src/sender.ts';

/** An error shaped like viem's: the RPC's own error sits a few causes down. */
const rpcError = (message: string, data?: unknown): Error => {
  const inner = Object.assign(new Error(message), { code: -32005, data });
  const middle = Object.assign(new Error('RPC Request failed.'), { cause: inner, details: message });
  return Object.assign(new Error('Missing or invalid parameters.'), { cause: middle, shortMessage: 'RPC Request failed.', details: message });
};

describe('reading a refused send', () => {
  it("finds Montra's reason, wait and next nonce wherever the error carries them", () => {
    const refusal = readRefusal(rpcError('limit reached', { montra: 'limit', scope: 'sender-minute', retryAfter: 12 }));
    assert.equal(refusal.montra, 'limit');
    assert.equal(refusal.retryAfter, 12);
    assert.equal(readRefusal(rpcError('nonce', { montra: 'nonce-low', next: 7 })).next, 7);
  });

  it('reads an error that is not Montra\'s as having no reason', () => {
    const refusal = readRefusal(rpcError('insufficient funds for gas * price + value'));
    assert.equal(refusal.montra, null);
    assert.match(refusal.message, /insufficient funds/);
  });
});

describe('what to do after a refused send', () => {
  const step = (montra: string | null, message = 'x', next: number | null = null) =>
    nextStep({ montra, retryAfter: null, next, message });

  it('tries again when the RPC is busy or a limit is reached', () => {
    for (const reason of ['limit', 'busy', 'nodes', 'in-flight', 'budget', 'paused']) assert.equal(step(reason), 'retry');
  });

  it('waits by the hash, and sends nothing more, when the transaction may be on its way', () => {
    assert.equal(step('not-posted'), 'wait');
    assert.equal(step('nonce-pending'), 'wait');
    assert.equal(step(null, 'already known'), 'wait');
  });

  it('signs again only when the RPC names the nonce to use', () => {
    assert.equal(step('nonce-low', 'x', 4), 'renonce');
    assert.equal(step('nonce-high', 'x', null), 'fail');
  });

  it('tries the other route only when the RPC could not be reached', () => {
    assert.equal(step(null, 'The request took too long to respond. timed out'), 'reroute');
    assert.equal(step(null, 'HTTP request failed. fetch failed'), 'reroute');
  });

  it('gives up on a transaction that cannot run', () => {
    assert.equal(step(null, 'insufficient funds for gas * price + value'), 'fail');
    assert.equal(step(null, 'execution reverted'), 'fail');
    assert.equal(step('scope'), 'fail');
    assert.equal(step('funds'), 'fail');
  });
});
