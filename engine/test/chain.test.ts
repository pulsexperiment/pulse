import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Keypair, type ParsedTransactionWithMeta } from '@solana/web3.js';
import { WSOL_MINT } from '../src/config.ts';
import { feeIn } from '../src/fees.ts';
import { buyProblem, tokenAmount } from '../src/swap.ts';
import { fromGecko, fromRaydium, newer } from '../src/tradefeed.ts';
import { worthAPoint } from '../src/trades.ts';
import type { Trade } from '../src/types.ts';

// Made-up addresses, new on every run.
const key = (): string => Keypair.generate().publicKey.toBase58();
const WALLET = key();
const SENDER = key();
const STRANGER = key();
const MINT = key();

const transfer = (source: string, destination: string, lamports: number): unknown => ({
  program: 'system',
  programId: '11111111111111111111111111111111',
  parsed: { type: 'transfer', info: { source, destination, lamports } },
});
const tx = (instructions: unknown[], inner: unknown[] = [], err: unknown = null): ParsedTransactionWithMeta =>
  ({ transaction: { message: { instructions } }, meta: { err, innerInstructions: inner.length ? [{ index: 0, instructions: inner }] : [] } }) as unknown as ParsedTransactionWithMeta;

describe('creator fees that arrived', () => {
  it('counts SOL sent to the wallet by the fee sender', () => {
    assert.equal(feeIn(tx([transfer(SENDER, WALLET, 95_086_484)]), WALLET, [SENDER]), 95_086_484n);
  });

  it('does not count SOL from anyone else, such as the owner topping the wallet up', () => {
    assert.equal(feeIn(tx([transfer(STRANGER, WALLET, 5_000_000_000)]), WALLET, [SENDER]), 0n);
  });

  it('does not count what the fee sender paid to other wallets in the same transaction', () => {
    assert.equal(feeIn(tx([transfer(SENDER, STRANGER, 7), transfer(SENDER, WALLET, 11)]), WALLET, [SENDER]), 11n);
  });

  it('counts a transfer made inside another instruction', () => {
    assert.equal(feeIn(tx([], [transfer(SENDER, WALLET, 42)]), WALLET, [SENDER]), 42n);
  });

  it('counts nothing in a transaction that failed', () => {
    assert.equal(feeIn(tx([transfer(SENDER, WALLET, 42)], [], { InstructionError: [0, 'Custom'] }), WALLET, [SENDER]), 0n);
  });

  it('ignores instructions that are not plain transfers', () => {
    const other = { program: 'spl-token', programId: key(), parsed: { type: 'transfer', info: { source: SENDER, destination: WALLET, amount: '9' } } };
    const raw = { programId: key(), accounts: [], data: '' };
    assert.equal(feeIn(tx([other, raw]), WALLET, [SENDER]), 0n);
  });
});

describe('a buy built by someone else', () => {
  const spend = 50_000_000n;
  const minOut = 1_000_000n;

  it('is accepted when it spends what was asked and delivers the minimum', () => {
    assert.equal(buyProblem({ lamportsSpent: spend + 5_000n, tokensGained: minOut }, spend, minOut), null);
    // The first buy also pays the rent of the wallet's new token account.
    assert.equal(buyProblem({ lamportsSpent: spend + 2_100_000n, tokensGained: minOut * 2n }, spend, minOut), null);
  });

  it('is refused when it would deliver less than the minimum', () => {
    assert.match(buyProblem({ lamportsSpent: spend, tokensGained: minOut - 1n }, spend, minOut) ?? '', /under the minimum/);
    assert.match(buyProblem({ lamportsSpent: spend, tokensGained: 0n }, spend, minOut) ?? '', /under the minimum/);
  });

  it('is refused when it would take more SOL than the pulse is spending', () => {
    assert.match(buyProblem({ lamportsSpent: spend * 3n, tokensGained: minOut }, spend, minOut) ?? '', /more than/);
  });

  it('reads the amount in a token account', () => {
    const data = Buffer.alloc(165);
    data.writeBigUInt64LE(278_446_351_423n, 64);
    assert.equal(tokenAmount(data), 278_446_351_423n);
    assert.equal(tokenAmount(Buffer.alloc(10)), 0n);
  });
});

describe('the trade feed', () => {
  it('reads a curve trade from Raydium', () => {
    const trade = fromRaydium({ txid: 'a', owner: WALLET, blockTime: 1_796_316_170, side: 'sell', amountA: 21_391_083.957324, amountB: 0.732481948 }, 68, WALLET);
    assert.equal(trade?.side, 'sell');
    assert.equal(trade?.quote, 0.732481948);
    assert.equal(trade?.engine, true);
    assert.ok(Math.abs((trade?.priceQuote ?? 0) - 0.732481948 / 21_391_083.957324) < 1e-18);
    assert.equal(fromRaydium({ txid: 'a', amountA: 0, amountB: 1 }, 68, null), null);
  });

  it('reads a pool trade from GeckoTerminal, telling buy from sell by which side is SOL', () => {
    const base = { tx_hash: 'b', tx_from_address: STRANGER, block_timestamp: '2026-12-03T16:43:34Z' };
    const sell = fromGecko({ attributes: { ...base, from_token_address: MINT, to_token_address: WSOL_MINT, from_token_amount: '1413989.781153', to_token_amount: '0.462701613', price_to_in_usd: '68.79' } }, MINT, 60, null);
    assert.equal(sell?.side, 'sell');
    assert.equal(sell?.tokens, 1_413_989.781153);
    assert.equal(sell?.usdPerQuote, 68.79);
    assert.equal(sell?.t, 1_796_316_214);
    const buy = fromGecko({ attributes: { ...base, from_token_address: WSOL_MINT, to_token_address: MINT, from_token_amount: '0.5', to_token_amount: '1500000' } }, MINT, 60, null);
    assert.equal(buy?.side, 'buy');
    assert.equal(buy?.quote, 0.5);
    assert.equal(buy?.usdPerQuote, 60);
    // A trade of some other pair is not this coin's.
    assert.equal(fromGecko({ attributes: { ...base, from_token_address: key(), to_token_address: MINT, from_token_amount: '1', to_token_amount: '1' } }, MINT, 60, null), null);
  });

  const t = (tx: string, at: number): Trade => ({ t: at, side: 'buy', quote: 1, tokens: 1, priceQuote: 1, usdPerQuote: 1, wallet: '', tx, engine: false });

  it('takes only what is newer than the last trade it has, oldest first', () => {
    const list = [t('d', 40), t('c', 30), t('b', 20), t('a', 10)];
    assert.deepEqual(newer(list, 'b', 20).map((x) => x.tx), ['c', 'd']);
    assert.deepEqual(newer(list, 'd', 40), []);
  });

  it('starts from everything on the first read, and never goes back in time when the list changed', () => {
    const list = [t('d', 40), t('c', 30), t('b', 20), t('a', 10)];
    assert.deepEqual(newer(list, null, 0).map((x) => x.tx), ['a', 'b', 'c', 'd']);
    // The coin moved to its pool: the old trade is not in the new list.
    assert.deepEqual(newer(list, 'gone', 25).map((x) => x.tx), ['c', 'd']);
  });
});

describe('chart points from price samples', () => {
  const last = { t: 100, c: 1, s: 'buy' as const, q: 0 };

  it('keeps a point when the price moved', () => {
    assert.equal(worthAPoint(last, 110, 1.01), true);
    assert.equal(worthAPoint(undefined, 110, 1), true);
  });

  it('keeps one a minute when the price is still, and never goes back in time', () => {
    assert.equal(worthAPoint(last, 110, 1), false);
    assert.equal(worthAPoint(last, 160, 1), true);
    assert.equal(worthAPoint(last, 100, 2), false);
  });
});
