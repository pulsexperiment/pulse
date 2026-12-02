import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { parseEther } from 'viem';
import { forwardAmount, minAmountOut, nextSlot, planPulse, spendAmount, splitClaim, type PlanInput } from '../src/pulse.ts';

const h = (value: string): bigint => parseEther(value);

const base: PlanInput = {
  claimable: 0n,
  escrow: 0n,
  devHeld: 0n,
  balance: h('1'),
  sharePct: 50,
  minBuy: h('0.05'),
  gasReserve: h('0.1'),
  hasDevWallet: true,
};

describe('splitClaim', () => {
  it('gives the pulse half and the dev wallet half', () => {
    assert.deepEqual(splitClaim(h('2'), 50), { toPulse: h('1'), toDev: h('1') });
  });

  it('never loses a wei to rounding', () => {
    const { toPulse, toDev } = splitClaim(3n, 50);
    assert.equal(toPulse + toDev, 3n);
  });

  it('handles 100% and 0%', () => {
    assert.deepEqual(splitClaim(h('1'), 100), { toPulse: h('1'), toDev: 0n });
    assert.deepEqual(splitClaim(h('1'), 0), { toPulse: 0n, toDev: h('1') });
  });
});

describe('planPulse', () => {
  it('claims, forwards half and buys with half', () => {
    const plan = planPulse({ ...base, claimable: h('1') });
    assert.equal(plan.status, 'buy');
    assert.equal(plan.claim, true);
    assert.equal(plan.forwardDev, h('0.5'));
    assert.equal(plan.spend, h('0.5'));
    assert.equal(plan.escrowAfter, 0n);
    assert.equal(plan.devHeldAfter, 0n);
  });

  it('leaves fees on Montra when the pulse share is under the minimum', () => {
    const plan = planPulse({ ...base, claimable: h('0.09') });
    assert.equal(plan.status, 'rolled');
    assert.equal(plan.reason, 'below-minimum');
    assert.equal(plan.claim, false);
    assert.equal(plan.spend, 0n);
  });

  it('counts escrow from an earlier pulse toward the minimum', () => {
    const plan = planPulse({ ...base, claimable: h('0.06'), escrow: h('0.03'), balance: h('1.03') });
    assert.equal(plan.status, 'buy');
    assert.equal(plan.spend, h('0.06'));
  });

  it('keeps the dev share in the wallet when no dev wallet is set', () => {
    const plan = planPulse({ ...base, claimable: h('1'), hasDevWallet: false });
    assert.equal(plan.forwardDev, 0n);
    assert.equal(plan.devHeldAfter, h('0.5'));
    assert.equal(plan.spend, h('0.5'));
  });

  it('never spends the gas reserve or the dev share', () => {
    // The wallet holds only its reserve; the claim brings 0.2, half of it for the pulse.
    const plan = planPulse({ ...base, claimable: h('0.2'), balance: h('0.1'), hasDevWallet: false });
    assert.equal(plan.spend, h('0.1'));
    assert.equal(plan.devHeldAfter, h('0.1'));
  });

  it('rolls over, but still claims, when the wallet is below its gas reserve', () => {
    const plan = planPulse({ ...base, claimable: h('0.2'), balance: 0n });
    assert.equal(plan.claim, true);
    assert.equal(plan.status, 'rolled');
    assert.equal(plan.reason, 'gas-reserve');
    assert.equal(plan.escrowAfter, h('0.1'));
  });

  it('forwards dev money held from before even when the pulse rolls over', () => {
    const plan = planPulse({ ...base, claimable: 0n, devHeld: h('0.3'), balance: h('1') });
    assert.equal(plan.status, 'rolled');
    assert.equal(plan.forwardDev, h('0.3'));
    assert.equal(plan.devHeldAfter, 0n);
  });

  it('ignores wallet limits when there is no wallet (dry run)', () => {
    const plan = planPulse({ ...base, claimable: h('2'), balance: null });
    assert.equal(plan.spend, h('1'));
    assert.equal(plan.forwardDev, h('1'));
  });
});

describe('wallet helpers', () => {
  it('forwardAmount stays above the gas reserve', () => {
    assert.equal(forwardAmount(h('1'), h('0.5'), h('0.1'), true), h('0.4'));
    assert.equal(forwardAmount(h('1'), h('0.05'), h('0.1'), true), 0n);
    assert.equal(forwardAmount(h('1'), h('5'), h('0.1'), false), 0n);
  });

  it('spendAmount leaves the dev share and the reserve alone', () => {
    assert.equal(spendAmount(h('1'), h('0.5'), h('1.6'), h('0.1')), h('1'));
    assert.equal(spendAmount(h('1'), h('0.5'), h('1.0'), h('0.1')), h('0.4'));
  });

  it('minAmountOut applies the slippage limit', () => {
    assert.equal(minAmountOut(1_000_000n, 5), 950_000n);
    assert.equal(minAmountOut(1_000_000n, 0), 1_000_000n);
  });
});

describe('nextSlot', () => {
  it('lands on round 5-minute times', () => {
    assert.equal(nextSlot(1_000, 300), 1_200);
    assert.equal(nextSlot(1_200, 300), 1_500);
  });
});

describe('a buy the price moved under', () => {
  it('is recognised by Montra\'s refusal, however the RPC words it', async () => {
    const { priceMoved } = await import('../src/pulse.ts');
    assert.equal(priceMoved('The contract function "swapExactIn" reverted. Error: TooLittleReceived(uint256 amountOut, uint256 minAmountOut)'), true);
    assert.equal(priceMoved('reverted with an unrecognized custom error (return data: 0x4e86d23a0000000000000000)'), true);
  });

  it('is not confused with a buy that cannot run at all', async () => {
    const { priceMoved } = await import('../src/pulse.ts');
    assert.equal(priceMoved('insufficient funds for gas * price + value'), false);
    assert.equal(priceMoved('Expired(1796135670)'), false);
    assert.equal(priceMoved('Transaction 0xabc is not confirmed after 12 minutes. It may still land.'), false);
  });
});
