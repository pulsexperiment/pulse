import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Keypair } from '@solana/web3.js';
import bs58 from 'bs58';
import { isAddress, parseSecretKey, parseSol, toSol, WSOL_MINT } from '../src/config.ts';

describe('the engine wallet key', () => {
  // A throwaway key made for this test run. It never holds anything.
  const wallet = Keypair.generate();
  const address = wallet.publicKey.toBase58();

  it('reads the base58 text a wallet app exports', () => {
    assert.equal(parseSecretKey(bs58.encode(wallet.secretKey)).publicKey.toBase58(), address);
    assert.equal(parseSecretKey(`  ${bs58.encode(wallet.secretKey)}\n`).publicKey.toBase58(), address);
  });

  it('reads the list of 64 numbers solana-keygen writes', () => {
    assert.equal(parseSecretKey(JSON.stringify([...wallet.secretKey])).publicKey.toBase58(), address);
  });

  it('reads a 32-byte seed', () => {
    assert.equal(parseSecretKey(bs58.encode(wallet.secretKey.slice(0, 32))).publicKey.toBase58(), address);
  });

  it('turns down anything else without repeating it', () => {
    // The shape of a key from another kind of chain: made up, not a real one.
    const evmKey = `0x${'cd'.repeat(32)}`;
    for (const bad of [evmKey, 'not a key', '[1,2,3]', bs58.encode(wallet.secretKey).slice(0, 40)]) {
      assert.throws(
        () => parseSecretKey(bad),
        (error: Error) => /ENGINE_SECRET_KEY/.test(error.message) && !error.message.includes(bad),
      );
    }
  });
});

describe('addresses and amounts', () => {
  it('knows a Solana address, and that its case matters', () => {
    assert.equal(isAddress(WSOL_MINT), true);
    assert.equal(isAddress(Keypair.generate().publicKey.toBase58()), true);
    assert.equal(isAddress(`0x${'ab'.repeat(20)}`), false);
    assert.equal(isAddress('So1111111111111111111111111111111111111111O'), false);
    assert.equal(isAddress(''), false);
  });

  it('reads SOL amounts to the lamport', () => {
    assert.equal(parseSol('0.01'), 10_000_000n);
    assert.equal(parseSol('1'), 1_000_000_000n);
    assert.equal(parseSol('0.000000001'), 1n);
    assert.equal(toSol(parseSol('0.02')), 0.02);
    assert.throws(() => parseSol('0.0000000001'));
    assert.throws(() => parseSol('-1'));
    assert.throws(() => parseSol('1e9'));
  });
});
