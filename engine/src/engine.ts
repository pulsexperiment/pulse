/**
 * The pulse. On every interval:
 *   1. count the creator fees that reached the wallet since the last pulse
 *   2. split them: the pulse's share, and the dev's share
 *   3. spend the pulse's money on one buy of $PULSE
 *   4. burn exactly what that buy bought
 *
 * The engine never spends the dev share, the fee reserve, or any $PULSE the
 * wallet holds for another reason: it burns only what its own buys brought in.
 * Every transaction's signature is written down before it is sent, so after a
 * crash the engine looks up what happened instead of guessing.
 */
import { PublicKey, SystemProgram } from '@solana/web3.js';
import { createBurnCheckedInstruction, getAssociatedTokenAddressSync } from '@solana/spl-token';
import { toSol, type Config } from './config.ts';
import type { FeeSource } from './fees.ts';
import { log, shortError } from './log.ts';
import type { Market } from './market.ts';
import { armBlocker, minAmountOut, nextSlot, planPulse, priceMoved, type Blocker } from './pulse.ts';
import { tokenDelta, type Built, type Chain, type SendResult } from './solana.ts';
import type { Store } from './store.ts';
import type { Buyer } from './swap.ts';
import type { PulseRecord } from './types.ts';

const now = (): number => Math.floor(Date.now() / 1000);
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** How often a buy is quoted again when the price moved under it. */
const BUY_ATTEMPTS = 3;

export interface EngineParts {
  config: Config;
  chain: Chain;
  store: Store;
  market: Market;
  fees: FeeSource;
  buyer: Buyer;
  /** The wallet StonkFun pays this coin's creator fees to: the one that launched it. */
  creator: string | null;
  /** The token program that owns the mint. */
  tokenProgram: string;
}

export class Engine {
  nextPulseAt = 0;
  /** Lamports in the engine wallet, as last read. */
  balance = 0n;
  /** Creator fees seen in the wallet and not booked by a pulse yet, in lamports. */
  pending = 0n;

  private readonly parts: EngineParts;
  private timer: NodeJS.Timeout | null = null;
  private watch: NodeJS.Timeout | null = null;
  private reported: Blocker | null | undefined = undefined;
  private running = false;

  constructor(parts: EngineParts) {
    this.parts = parts;
  }

  private get ledger() {
    return this.parts.store.state.ledger;
  }

  /** The wallet that signs, or null when the engine has no key. */
  private get wallet(): string | null {
    return this.parts.config.keypair ? this.parts.config.keypair.publicKey.toBase58() : null;
  }

  /** What stops real pulses, or null when they can run. */
  get blocker(): Blocker | null {
    const { config, creator } = this.parts;
    return armBlocker({ dryRun: config.dryRun, engine: this.wallet, feeRecipient: creator, balance: this.balance, minGas: config.minFee });
  }

  private report(): void {
    const blocker = this.blocker;
    if (blocker === this.reported) return;
    this.reported = blocker;
    if (blocker === null) log.info(this.parts.config.dryRun ? 'dry run: pulses are simulated, nothing is sent' : 'ARMED: pulses are real');
    else {
      const why: Record<Blocker, string> = {
        'no-key': 'ENGINE_SECRET_KEY is not set, so the engine cannot buy or burn',
        'not-fee-recipient': `the engine wallet did not launch this coin, so its creator fees go to ${this.parts.creator ?? 'another wallet'}`,
        'no-gas': `the engine wallet has too little SOL for network fees (${toSol(this.balance)} SOL)`,
      };
      log.warn(`NOT ARMED: ${why[blocker]}`);
    }
  }

  private async refresh(): Promise<void> {
    const address = this.parts.config.engineAddress;
    if (!address) return;
    try {
      this.balance = await this.parts.chain.balance(address);
      this.pending = (await this.parts.fees.read()).amount;
    } catch (error) {
      log.warn('wallet not read', shortError(error));
    }
    this.report();
  }

  async start(): Promise<void> {
    await this.refresh();
    this.watch = setInterval(() => void this.refresh(), 20_000);
    this.schedule();
  }

  stop(): void {
    if (this.timer) clearTimeout(this.timer);
    if (this.watch) clearInterval(this.watch);
  }

  private schedule(): void {
    const slot = nextSlot(now(), this.parts.config.intervalSec);
    this.nextPulseAt = slot;
    this.timer = setTimeout(
      () => {
        void this.tick(slot);
      },
      Math.max(0, slot * 1000 - Date.now()),
    );
  }

  private async tick(slot: number): Promise<void> {
    if (!this.running) {
      this.running = true;
      try {
        if (this.blocker === null) {
          const record = await this.runPulse(slot);
          log.info(`pulse ${record.id}: ${record.status}`, { spent: record.spent, burned: record.tokensBurned, note: record.note });
        } else {
          this.report();
        }
      } catch (error) {
        log.error('pulse crashed', shortError(error));
      } finally {
        this.running = false;
      }
    }
    this.schedule();
  }

  /**
   * Looks up a transaction that was sent before and whose result was never
   * seen (the engine stopped mid-pulse), and books what it did.
   */
  private async settleInFlight(): Promise<void> {
    const pending = this.ledger.inFlight;
    if (!pending) return;
    const { chain, store } = this.parts;
    let result: SendResult | null = null;
    // It can still land for about a minute after it was sent.
    for (let i = 0; i < 60 && !result; i += 1) {
      result = await chain.settled(pending.signature, pending.lastValidBlockHeight).catch(() => null);
      if (!result) await sleep(2_000);
    }
    if (!result) throw new Error(`the result of ${pending.kind} ${pending.signature} could not be read`);

    if (result.status === 'confirmed') {
      const amount = BigInt(pending.amount);
      if (pending.kind === 'buy') {
        const bought = await this.boughtIn(pending.signature);
        this.ledger.escrow = String(BigInt(this.ledger.escrow) - amount);
        this.ledger.toBurn = String(BigInt(this.ledger.toBurn) + bought);
        store.state.totals.totalSpent += toSol(amount);
      } else if (pending.kind === 'burn') {
        this.ledger.toBurn = String(BigInt(this.ledger.toBurn) - amount);
        store.state.totals.totalBurned += Number(amount) / 10 ** this.parts.market.decimals;
      } else {
        this.ledger.devHeld = String(BigInt(this.ledger.devHeld) - amount);
        store.state.totals.devSent += toSol(amount);
      }
      log.info(`settled an earlier ${pending.kind}`, { signature: pending.signature });
    } else {
      log.info(`an earlier ${pending.kind} did not go through; nothing to book`, { signature: pending.signature, status: result.status });
    }
    this.ledger.inFlight = null;
    await store.flush();
  }

  /** Raw $PULSE the engine wallet gained in a confirmed buy. */
  private async boughtIn(signature: string): Promise<bigint> {
    const { chain, config } = this.parts;
    for (let i = 0; i < 10; i += 1) {
      const tx = await chain.transaction(signature).catch(() => null);
      if (tx) return tokenDelta(tx, this.wallet as string, config.mint);
      await sleep(1_500);
    }
    throw new Error(`the buy ${signature} landed but could not be read back`);
  }

  /** Sends a transaction with its signature written down first. */
  private send(kind: 'dev' | 'buy' | 'burn', built: Built, amount: bigint): Promise<SendResult> {
    return this.parts.chain.send(kind, built, async (signature) => {
      this.ledger.inFlight = { kind, signature, lastValidBlockHeight: built.lastValidBlockHeight, amount: amount.toString(), at: now() };
      await this.parts.store.flush();
    });
  }

  async runPulse(slot: number): Promise<PulseRecord> {
    const { config, chain, store, market, fees, buyer } = this.parts;
    const state = store.state;
    const record: PulseRecord = {
      id: state.pulseSeq + 1,
      t: slot,
      status: 'rolled',
      dry: config.dryRun,
      pot: 0,
      claimed: 0,
      spent: 0,
      tokensBurned: 0,
      devSent: 0,
      claimTx: null,
      devTx: null,
      buyTx: null,
      burnTx: null,
      note: null,
      reason: null,
      finishedAt: 0,
    };
    const finish = async (): Promise<PulseRecord> => {
      record.finishedAt = now();
      state.pulseSeq = record.id;
      state.totals.pulsesRun += record.status === 'burned' ? 1 : 0;
      store.addPulse(record);
      await store.flush();
      void this.refresh();
      return record;
    };

    try {
      if (!config.dryRun) await this.settleInFlight();
    } catch (error) {
      record.reason = 'in-flight';
      record.note = 'An earlier transaction is still being looked up. This pulse waits for it.';
      log.warn('pulse waits', shortError(error));
      return finish();
    }

    // 1 and 2: the fees that came in, split and booked.
    const wallet = config.engineAddress;
    const income = await fees.read();
    const balance = wallet ? await chain.balance(wallet) : null;
    const plan = planPulse({
      claimable: income.amount,
      escrow: BigInt(this.ledger.escrow),
      devHeld: BigInt(this.ledger.devHeld),
      // The new fees are already in the wallet, and the plan adds them to the balance itself,
      // so they are taken off here: the plan then works with exactly what the wallet holds.
      balance: balance === null ? null : balance - income.amount,
      sharePct: config.sharePct,
      minBuy: config.minBuy,
      gasReserve: config.reserve,
      hasDevWallet: config.devWallet !== null && config.devWallet !== wallet,
    });
    // Money leaves the ledger only when its transaction is confirmed.
    this.ledger.escrow = String(plan.escrowAfter + plan.spend);
    this.ledger.devHeld = String(plan.devHeldAfter + plan.forwardDev);
    fees.commit(income);
    await store.flush();
    record.claimed = toSol(income.amount);
    record.pot = toSol(plan.escrowAfter + plan.spend);
    this.pending = 0n;

    if (config.dryRun) {
      // A dry run sends nothing. It shows what the pulse would have done.
      if (plan.status === 'buy') {
        const quoted = await buyer.quote(plan.spend).catch(() => 0n);
        this.ledger.escrow = String(plan.escrowAfter);
        record.status = 'burned';
        record.spent = toSol(plan.spend);
        record.tokensBurned = Number(quoted) / 10 ** market.decimals;
        record.note = 'Dry run: nothing was sent.';
        state.totals.totalSpent += record.spent;
        state.totals.totalBurned += record.tokensBurned;
      } else {
        record.reason = plan.reason;
        record.note = this.rolledNote(plan.reason);
      }
      return finish();
    }

    const keypair = config.keypair;
    if (!keypair || !wallet) throw new Error('a live pulse needs the engine key');

    // The dev share, once it is worth a transaction.
    if (config.devWallet && plan.forwardDev >= config.devForwardMin) {
      try {
        const built = await chain.build(
          keypair,
          [SystemProgram.transfer({ fromPubkey: keypair.publicKey, toPubkey: new PublicKey(config.devWallet), lamports: plan.forwardDev })],
          { priorityFee: config.priorityFee, units: 2_000 },
        );
        const sent = await this.send('dev', built, plan.forwardDev);
        if (sent.status === 'confirmed') {
          this.ledger.devHeld = String(BigInt(this.ledger.devHeld) - plan.forwardDev);
          state.totals.devSent += toSol(plan.forwardDev);
          record.devSent = toSol(plan.forwardDev);
          record.devTx = sent.signature;
        }
        this.ledger.inFlight = null;
        await store.flush();
      } catch (error) {
        log.warn('dev share not forwarded; it stays in the wallet for the next pulse', shortError(error));
      }
    }

    // 3: one buy.
    let buyFailed: string | null = null;
    if (plan.status === 'buy') {
      for (let attempt = 1; attempt <= BUY_ATTEMPTS; attempt += 1) {
        try {
          const quoted = await buyer.quote(plan.spend);
          if (quoted <= 0n) throw new Error('the pool quoted nothing for this buy');
          const built = await buyer.build(keypair, plan.spend, minAmountOut(quoted, config.slippagePct));
          const sent = await this.send('buy', built, plan.spend);
          if (sent.status === 'confirmed') {
            const bought = await this.boughtIn(sent.signature);
            this.ledger.escrow = String(BigInt(this.ledger.escrow) - plan.spend);
            this.ledger.toBurn = String(BigInt(this.ledger.toBurn) + bought);
            this.ledger.inFlight = null;
            state.totals.totalSpent += toSol(plan.spend);
            record.spent = toSol(plan.spend);
            record.buyTx = sent.signature;
            await store.flush();
            buyFailed = null;
            break;
          }
          this.ledger.inFlight = null;
          await store.flush();
          buyFailed = sent.status === 'expired' ? 'the buy did not land in time' : sent.error;
          // A buy the price moved under, or one that never landed, cost nothing that matters: quote again.
          if (sent.status !== 'expired' && !priceMoved(buyFailed)) break;
        } catch (error) {
          buyFailed = shortError(error);
          if (!priceMoved(buyFailed)) break;
        }
        log.warn(`buy attempt ${attempt} did not go through`, buyFailed);
      }
    }

    // 4: burn what the pulses bought and have not burned yet. Also catches up a burn that failed earlier.
    const toBurn = BigInt(this.ledger.toBurn);
    let burnFailed: string | null = null;
    if (toBurn > 0n) {
      try {
        const mint = new PublicKey(config.mint);
        const program = new PublicKey(this.parts.tokenProgram);
        const account = getAssociatedTokenAddressSync(mint, keypair.publicKey, false, program);
        const built = await chain.build(
          keypair,
          [createBurnCheckedInstruction(account, mint, keypair.publicKey, toBurn, market.decimals, [], program)],
          { priorityFee: config.priorityFee, units: 20_000 },
        );
        const sent = await this.send('burn', built, toBurn);
        if (sent.status === 'confirmed') {
          this.ledger.toBurn = '0';
          record.tokensBurned = Number(toBurn) / 10 ** market.decimals;
          record.burnTx = sent.signature;
          state.totals.totalBurned += record.tokensBurned;
        } else {
          burnFailed = sent.status === 'expired' ? 'the burn did not land in time' : sent.error;
        }
        this.ledger.inFlight = null;
        await store.flush();
      } catch (error) {
        burnFailed = shortError(error);
      }
    }

    if (record.burnTx) {
      record.status = 'burned';
      if (buyFailed) record.note = 'This pulse burned what an earlier buy had bought. Its own buy is retried next time.';
    } else if (buyFailed || burnFailed) {
      record.status = 'failed';
      record.note = burnFailed
        ? 'The buy went through but the burn did not. The tokens are burned on the next pulse.'
        : 'The buy did not go through. Its money waits for the next pulse.';
      log.warn('pulse failed', { buy: buyFailed, burn: burnFailed });
    } else {
      record.reason = plan.reason;
      record.note = this.rolledNote(plan.reason);
    }
    return finish();
  }

  private rolledNote(reason: 'below-minimum' | 'gas-reserve' | null): string {
    const { config } = this.parts;
    if (reason === 'gas-reserve') return `The wallet is down to its fee reserve of ${toSol(config.reserve)} SOL. The pulse waits.`;
    return `Under ${toSol(config.minBuy)} SOL of fees so far. They wait for the next pulse.`;
  }
}
