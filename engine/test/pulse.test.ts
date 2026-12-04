import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { parseSol } from '../src/config.ts';
import { forwardAmount, minAmountOut, nextSlot, planPulse, priceMoved, spendAmount, splitClaim, type PlanInput } from '../src/pulse.ts';

const s = (value: string): bigint => parseSol(value);

const base: PlanInput = {
  claimable: 0n,
  escrow: 0n,
  devHeld: 0n,
  balance: s('1'),
  sharePct: 50,
  minBuy: s('0.05'),
  gasReserve: s('0.1'),
  hasDevWallet: true,
};

describe('splitClaim', () => {
  it('gives the pulse half and the dev wallet half', () => {
    assert.deepEqual(splitClaim(s('2'), 50), { toPulse: s('1'), toDev: s('1') });
  });

  it('never loses a lamport to rounding', () => {
    const { toPulse, toDev } = splitClaim(3n, 50);
    assert.equal(toPulse + toDev, 3n);
  });

  it('handles 100% and 0%', () => {
    assert.deepEqual(splitClaim(s('1'), 100), { toPulse: s('1'), toDev: 0n });
    assert.deepEqual(splitClaim(s('1'), 0), { toPulse: 0n, toDev: s('1') });
  });
});

describe('planPulse', () => {
  it('books the fees, forwards half and buys with half', () => {
    const plan = planPulse({ ...base, claimable: s('1') });
    assert.equal(plan.status, 'buy');
    assert.equal(plan.claim, true);
    assert.equal(plan.forwardDev, s('0.5'));
    assert.equal(plan.spend, s('0.5'));
    assert.equal(plan.escrowAfter, 0n);
    assert.equal(plan.devHeldAfter, 0n);
  });

  it('books fees that are too small for a buy, so they wait and are not lost', () => {
    const plan = planPulse({ ...base, claimable: s('0.09'), hasDevWallet: false });
    assert.equal(plan.status, 'rolled');
    assert.equal(plan.reason, 'below-minimum');
    assert.equal(plan.claim, true);
    assert.equal(plan.spend, 0n);
    assert.equal(plan.escrowAfter, s('0.045'));
    assert.equal(plan.devHeldAfter, s('0.045'));
  });

  it('adds small fees up over several pulses until they make a buy', () => {
    let escrow = 0n;
    let devHeld = 0n;
    let balance = s('0.1');
    const statuses: string[] = [];
    for (let i = 0; i < 3; i += 1) {
      const plan = planPulse({ ...base, claimable: s('0.04'), escrow, devHeld, balance, hasDevWallet: false });
      statuses.push(plan.status);
      balance += s('0.04') - plan.spend;
      escrow = plan.escrowAfter;
      devHeld = plan.devHeldAfter;
    }
    assert.deepEqual(statuses, ['rolled', 'rolled', 'buy']);
    assert.equal(escrow, 0n);
    assert.equal(devHeld, s('0.06'));
    // What is left is the reserve and the dev share: the pulse spent exactly its own half.
    assert.equal(balance, s('0.16'));
  });

  it('counts money waiting from an earlier pulse toward the minimum', () => {
    const plan = planPulse({ ...base, claimable: s('0.06'), escrow: s('0.03'), balance: s('1.03') });
    assert.equal(plan.status, 'buy');
    assert.equal(plan.spend, s('0.06'));
  });

  it('keeps the dev share in the wallet when no dev wallet is set', () => {
    const plan = planPulse({ ...base, claimable: s('1'), hasDevWallet: false });
    assert.equal(plan.forwardDev, 0n);
    assert.equal(plan.devHeldAfter, s('0.5'));
    assert.equal(plan.spend, s('0.5'));
  });

  it('never spends the fee reserve or the dev share', () => {
    // The wallet holds only its reserve; 0.2 of fees came in, half of it for the pulse.
    const plan = planPulse({ ...base, claimable: s('0.2'), balance: s('0.1'), hasDevWallet: false });
    assert.equal(plan.spend, s('0.1'));
    assert.equal(plan.devHeldAfter, s('0.1'));
  });

  it('rolls over, with the fees booked, when the wallet is below its reserve', () => {
    const plan = planPulse({ ...base, claimable: s('0.2'), balance: 0n });
    assert.equal(plan.claim, true);
    assert.equal(plan.status, 'rolled');
    assert.equal(plan.reason, 'gas-reserve');
    assert.equal(plan.escrowAfter, s('0.1'));
  });

  it('forwards dev money held from before even when the pulse rolls over', () => {
    const plan = planPulse({ ...base, claimable: 0n, devHeld: s('0.3'), balance: s('1') });
    assert.equal(plan.status, 'rolled');
    assert.equal(plan.forwardDev, s('0.3'));
    assert.equal(plan.devHeldAfter, 0n);
  });

  it('ignores wallet limits when there is no wallet (dry run)', () => {
    const plan = planPulse({ ...base, claimable: s('2'), balance: null });
    assert.equal(plan.spend, s('1'));
    assert.equal(plan.forwardDev, s('1'));
  });
});

describe('wallet helpers', () => {
  it('forwardAmount stays above the fee reserve', () => {
    assert.equal(forwardAmount(s('1'), s('0.5'), s('0.1'), true), s('0.4'));
    assert.equal(forwardAmount(s('1'), s('0.05'), s('0.1'), true), 0n);
    assert.equal(forwardAmount(s('1'), s('5'), s('0.1'), false), 0n);
  });

  it('spendAmount leaves the dev share and the reserve alone', () => {
    assert.equal(spendAmount(s('1'), s('0.5'), s('1.6'), s('0.1')), s('1'));
    assert.equal(spendAmount(s('1'), s('0.5'), s('1.0'), s('0.1')), s('0.4'));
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
  it('is recognised by the pool\'s refusal, however it is worded', () => {
    assert.equal(priceMoved('{"InstructionError":[3,{"Custom":6005}]} Program log: AnchorError occurred. Error Code: ExceededSlippage. Error Number: 6005. Error Message: exceeds desired slippage limit.'), true);
    assert.equal(priceMoved('Program log: Error: TooLittleOutputReceived'), true);
    assert.equal(priceMoved('Slippage tolerance exceeded'), true);
  });

  it('is not confused with a buy that cannot run at all', () => {
    assert.equal(priceMoved('Transfer: insufficient lamports 1000, need 50000000'), false);
    assert.equal(priceMoved('{"InstructionError":[2,"InvalidAccountData"]}'), false);
    assert.equal(priceMoved('it did not land in time'), false);
  });
});
