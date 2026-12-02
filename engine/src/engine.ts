/**
 * The clock and the pulse itself.
 *
 * Every interval, on round times (12:00, 12:05, ...):
 *   1. read the creator fees waiting on Montra
 *   2. if the pulse's share (plus any escrow) reaches the minimum: claim them all
 *   3. forward the dev share to DEV_WALLET, if one is set
 *   4. buy $PULSE with the pulse's money through Montra's router
 *   5. burn what the pulse bought
 *
 * The engine burns only what its own pulses bought, never the rest of the
 * wallet. The dev wallet may be the engine wallet: then the dev share simply
 * stays where it is, and nothing is forwarded.
 *
 * Real pulses run only while the engine is armed: it has its key, Montra pays
 * the pool's creator fees to that wallet, and the wallet has gas. Until then
 * the clock keeps ticking and no pulse is recorded. Right after a launch with
 * an anti-snipe fee, pulses wait until Montra's fee on buys is back to normal.
 *
 * Each step re-reads the wallet before it spends, and the ledger is saved after
 * each step, so a failed or interrupted pulse resumes cleanly on the next one.
 * A transaction that was sent and never seen to land is remembered and settled
 * before the next pulse does anything, so no money is counted or sent twice.
 * In a dry run nothing is sent: amounts come from the chain and from quotes.
 */
import {
  encodeFunctionData,
  formatEther,
  parseEventLogs,
  type Address,
  type Hash,
  type PublicClient,
  type TransactionReceipt,
} from 'viem';
import type { Config } from './config.ts';
import { log, shortError } from './log.ts';
import { claimedEvent, hookAbi, lensAbi, routerAbi, tokenAbi, transferEvent, type Pool } from './montra.ts';
import { armBlocker, forwardAmount, minAmountOut, nextSlot, planPulse, priceMoved, spendAmount, splitClaim, type Blocker } from './pulse.ts';
import { UnconfirmedError, type SendRequest, type Sender } from './sender.ts';
import type { InFlight, Store } from './store.ts';
import type { PulseRecord } from './types.ts';

const hype = (wei: bigint): number => Number(formatEther(wei));
const now = (): number => Math.floor(Date.now() / 1000);
const max0 = (value: bigint): bigint => (value > 0n ? value : 0n);
/** A buy can wait minutes on its way to Elysium, so its deadline leaves room. */
const BUY_DEADLINE_SEC = 600;
/** How often a buy is quoted again and retried in one pulse when the price moved under it. */
const BUY_ATTEMPTS = 4;

export class Engine {
  nextPulseAt = 0;
  /** Fees waiting on Montra, last read. */
  claimable = 0n;
  /** Who Montra pays the creator fees to. The engine can only claim if that is its own wallet. */
  feeRecipient: Address | null = null;
  /** What a buy pays on Montra right now, in percent. */
  buyFeePct = 0;
  /** The engine wallet's HYPE, last read. */
  balance = 0n;
  running = false;

  private readonly config: Config;
  private readonly client: PublicClient;
  private readonly sender: Sender | null;
  private readonly pool: Pool;
  private readonly router: Address;
  private readonly lens: Address;
  private readonly store: Store;
  private timer: NodeJS.Timeout | null = null;
  private watch: NodeJS.Timeout | null = null;
  private reported: Blocker | null | undefined = undefined;

  constructor(options: {
    config: Config;
    client: PublicClient;
    /** Sends the engine wallet's transactions. Null without a key: no pulse can run. */
    sender: Sender | null;
    pool: Pool;
    router: Address;
    lens: Address;
    store: Store;
  }) {
    this.config = options.config;
    this.client = options.client;
    this.sender = options.sender;
    this.pool = options.pool;
    this.router = options.router;
    this.lens = options.lens;
    this.store = options.store;
  }

  get escrow(): bigint {
    return BigInt(this.store.state.ledger.escrow);
  }

  get devHeld(): bigint {
    return BigInt(this.store.state.ledger.devHeld);
  }

  /** $PULSE the pulses bought and have not burned yet. */
  get toBurn(): bigint {
    return BigInt(this.store.state.ledger.toBurn ?? '0');
  }

  /** True when the dev share is paid to the engine's own wallet: it is already there, so nothing is sent. */
  private get devIsEngine(): boolean {
    return this.config.devWallet !== null && this.sender !== null && this.config.devWallet.toLowerCase() === this.sender.address.toLowerCase();
  }

  /** Fees waiting on Montra that this engine has not counted yet (dry runs subtract what they pretended to claim). */
  get pending(): bigint {
    const counted = BigInt(this.store.state.ledger.dryClaimed);
    return this.claimable > counted ? this.claimable - counted : 0n;
  }

  /** Why real pulses cannot run right now, or null when they can. */
  get blocker(): Blocker | null {
    return armBlocker({
      dryRun: this.config.dryRun,
      engine: this.sender?.address ?? null,
      feeRecipient: this.feeRecipient,
      balance: this.balance,
      minGas: this.config.minGas,
    });
  }

  /** Says once, in the log, each time the engine becomes armed or blocked. */
  private report(): void {
    const blocker = this.blocker;
    if (blocker === this.reported) return;
    this.reported = blocker;
    if (!blocker) {
      log.info(this.config.dryRun ? 'dry run: pulses are simulated' : 'ARMED: real pulses run on every interval');
      return;
    }
    const me = this.sender?.address ?? '';
    const why: Record<Blocker, string> = {
      'no-key': 'ENGINE_PRIVATE_KEY is not set',
      'not-fee-recipient': `Montra pays this pool's creator fees to ${this.feeRecipient ?? 'an unknown wallet'}, not the engine wallet ${me}`,
      'no-gas': `the engine wallet ${me} has no HYPE for gas`,
    };
    log.warn(`not armed, no pulses run: ${why[blocker]}`);
  }

  async start(): Promise<void> {
    await this.refresh();
    this.report();
    // Keep the pot on the page fresh between pulses.
    this.watch = setInterval(() => void this.refresh(), 10_000);
    this.schedule();
  }

  stop(): void {
    if (this.timer) clearTimeout(this.timer);
    if (this.watch) clearInterval(this.watch);
  }

  /** Sets the timer for the next slot: always one after `after`, so a timer that fires a moment early never runs the same slot twice. */
  private schedule(after = 0): void {
    this.nextPulseAt = nextSlot(Math.max(after, now()), this.config.intervalSec);
    const wait = Math.max(0, this.nextPulseAt * 1000 - Date.now());
    this.timer = setTimeout(() => void this.tick(), wait);
  }

  private async tick(): Promise<void> {
    const slot = this.nextPulseAt;
    // The next slot is set first, so the page's clock never waits on a slow pulse.
    this.schedule(slot);
    await this.refresh();
    if (this.blocker) {
      // Not armed: nothing is recorded, so the page never shows a pulse that did not happen.
      return;
    }
    if (this.running) {
      log.warn('previous pulse still running; skipping this slot', { slot });
      return;
    }
    this.running = true;
    try {
      await this.runPulse(slot);
    } finally {
      this.running = false;
    }
  }

  private async refresh(): Promise<void> {
    try {
      const me = this.sender?.address;
      const [claimable, recipient, buyFee, balance] = await Promise.all([
        this.client.readContract({
          address: this.lens,
          abi: lensAbi,
          functionName: 'creatorClaimable',
          args: [this.pool.hook, this.pool.launch.poolId],
        }),
        this.client.readContract({
          address: this.pool.hook,
          abi: hookAbi,
          functionName: 'recipientOf',
          args: [this.pool.launch.poolId],
        }),
        this.client
          .readContract({
            address: this.pool.hook,
            abi: hookAbi,
            functionName: 'currentBuyFeeRate',
            args: [this.pool.launch.poolId],
          })
          .catch(() => null),
        me ? this.client.getBalance({ address: me }) : Promise.resolve(0n),
      ]);
      // Someone else claimed for real: what a dry run pretended to claim is gone too.
      if (claimable < BigInt(this.store.state.ledger.dryClaimed)) this.store.state.ledger.dryClaimed = '0';
      this.claimable = claimable;
      this.feeRecipient = recipient;
      if (buyFee !== null) this.buyFeePct = Number(buyFee) / 10_000;
      this.balance = balance;
      this.report();
    } catch (error) {
      log.warn('could not read the claimable fees', shortError(error));
    }
  }

  async runPulse(slot: number): Promise<PulseRecord> {
    const id = ++this.store.state.pulseSeq;
    const record: PulseRecord = {
      id,
      t: slot,
      status: 'rolled',
      dry: this.config.dryRun,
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

    try {
      if (this.config.dryRun) await this.dryPulse(record);
      else await this.livePulse(record);
    } catch (error) {
      record.status = 'failed';
      record.note = shortError(error);
      log.error(`pulse #${id} failed`, record.note);
    }

    record.finishedAt = now();
    if (record.status === 'burned') {
      this.store.state.totals.pulsesRun += 1;
      this.store.state.totals.totalSpent += record.spent;
      this.store.state.totals.totalBurned += record.tokensBurned;
    }
    this.store.state.totals.devSent += record.devSent;
    this.store.addPulse(record);
    await this.store.flush();
    log.info(`pulse #${id} ${record.status}${record.dry ? ' (dry run)' : ''}`, {
      pot: record.pot,
      spent: record.spent,
      burned: record.tokensBurned,
      devSent: record.devSent,
      note: record.note,
    });
    return record;
  }

  /** Same decisions as a live pulse, with quotes instead of transactions. */
  private async dryPulse(record: PulseRecord): Promise<void> {
    const plan = planPulse({
      claimable: this.pending,
      escrow: this.escrow,
      devHeld: this.devHeld,
      // A dry run's wallet never receives the claim, so wallet limits would always bite; skip them.
      balance: null,
      sharePct: this.config.sharePct,
      minBuy: this.config.minBuy,
      gasReserve: this.config.gasReserve,
      hasDevWallet: this.config.devWallet !== null,
    });
    record.pot = hype(this.escrow + splitClaim(this.pending, this.config.sharePct).toPulse);
    if (this.waitsForLaunchFee(record)) return;

    if (plan.claim) {
      record.claimed = hype(this.pending);
      this.store.state.ledger.dryClaimed = String(BigInt(this.store.state.ledger.dryClaimed) + this.pending);
    }
    record.devSent = hype(plan.forwardDev);
    this.store.state.ledger.escrow = String(plan.escrowAfter);
    this.store.state.ledger.devHeld = String(plan.devHeldAfter);

    if (plan.status !== 'buy') {
      record.reason = plan.reason;
      record.note = this.rolledNote(plan.reason);
      return;
    }
    const tokens = await this.quote(plan.spend);
    record.status = 'burned';
    record.spent = hype(plan.spend);
    record.tokensBurned = hype(tokens);
  }

  private async livePulse(record: PulseRecord): Promise<void> {
    const sender = this.sender;
    if (!sender) throw new Error('No engine wallet: set ENGINE_PRIVATE_KEY or keep DRY_RUN on.');
    const me = sender.address;

    // 0. A transaction an earlier pulse sent and never saw land is settled first.
    if (!(await this.settleInFlight(sender))) {
      record.reason = 'in-flight';
      record.note = 'An earlier transaction is still on its way, so this pulse waits for it.';
      return;
    }

    const claimable = this.claimable;
    const balance = await this.client.getBalance({ address: me });

    const plan = planPulse({
      claimable,
      escrow: this.escrow,
      devHeld: this.devHeld,
      balance,
      sharePct: this.config.sharePct,
      minBuy: this.config.minBuy,
      gasReserve: this.config.gasReserve,
      hasDevWallet: this.config.devWallet !== null,
    });
    record.pot = hype(this.escrow + splitClaim(claimable, this.config.sharePct).toPulse);
    if (this.waitsForLaunchFee(record)) return;

    // 1. Claim everything waiting on Montra.
    if (plan.claim) {
      if (this.feeRecipient?.toLowerCase() !== me.toLowerCase()) {
        throw new Error(
          `Montra pays this pool's creator fees to ${this.feeRecipient ?? 'an unknown wallet'}, not the engine wallet ${me}, so the engine cannot claim them.`,
        );
      }
      const args = [this.pool.launch.poolId, me] as const;
      const before = await this.client.getBalance({ address: me });
      await this.client.simulateContract({ account: me, address: this.pool.hook, abi: hookAbi, functionName: 'claim', args });
      const receipt = await this.sendTracked(sender, 'claim', 0n, {
        to: this.pool.hook,
        data: encodeFunctionData({ abi: hookAbi, functionName: 'claim', args }),
      });
      record.claimTx = receipt.transactionHash;
      // What actually arrived: Montra's own event, or failing that the change in the wallet.
      let claimed = this.claimedIn(receipt);
      if (claimed === null) {
        const after = await this.client.getBalance({ address: me });
        claimed = max0(after - before + receipt.gasUsed * receipt.effectiveGasPrice);
      }
      this.creditClaim(claimed);
      record.claimed = hype(claimed);
      record.pot = hype(this.escrow);
      await this.store.flush();
    }

    // 2. Forward the dev share, once it is worth a transaction.
    if (this.devIsEngine) {
      // The dev wallet is this wallet: the share is already where it belongs. The pulse never spends it,
      // because a pulse spends only its own escrow.
      if (this.devHeld > 0n) {
        record.devSent = hype(this.devHeld);
        this.store.state.ledger.devHeld = '0';
        await this.store.flush();
      }
    } else if (this.config.devWallet) {
      const amount = forwardAmount(
        this.devHeld,
        await this.client.getBalance({ address: me }),
        this.config.gasReserve,
        true,
      );
      if (amount > 0n && amount >= this.config.devForwardMin) {
        const receipt = await this.sendTracked(sender, 'dev', amount, { to: this.config.devWallet, value: amount });
        record.devTx = receipt.transactionHash;
        record.devSent = hype(amount);
        this.store.state.ledger.devHeld = String(max0(this.devHeld - amount));
        await this.store.flush();
      }
    }

    // 3. Buy.
    const spend = spendAmount(
      this.escrow,
      this.devHeld,
      await this.client.getBalance({ address: me }),
      this.config.gasReserve,
    );
    if (spend < this.config.minBuy) {
      record.reason = plan.claim ? 'gas-reserve' : plan.reason;
      record.note = this.rolledNote(record.reason);
      // What an earlier pulse bought and could not burn still gets burned.
      await this.burnOwed(record, sender);
      if (record.tokensBurned > 0) record.status = 'burned';
      return;
    }

    // The price can move between the quote and the buy. Montra's router then refuses the buy before it
    // costs anything, so it is quoted again at the new price and retried, with the same slippage limit.
    const heldBefore = await this.held(me);
    let buy: TransactionReceipt;
    for (let attempt = 1; ; attempt += 1) {
      // The deadline is set on the chain's own clock, read from its latest block, because that is the clock
      // Montra checks it against. A server clock that is off can then never make a buy look expired.
      const [quoted, block] = await Promise.all([this.quote(spend), this.client.getBlock()]);
      const swap = {
        key: this.pool.key,
        zeroForOne: this.pool.buyZeroForOne,
        amountIn: spend,
        minAmountOut: minAmountOut(quoted, this.config.slippagePct),
        recipient: me,
        deadline: block.timestamp + BigInt(BUY_DEADLINE_SEC),
      };
      try {
        await this.client.simulateContract({
          account: me,
          address: this.router,
          abi: routerAbi,
          functionName: 'swapExactIn',
          args: [swap],
          value: spend,
        });
        buy = await this.sendTracked(sender, 'buy', spend, {
          to: this.router,
          data: encodeFunctionData({ abi: routerAbi, functionName: 'swapExactIn', args: [swap] }),
          value: spend,
        });
        break;
      } catch (error) {
        const text = error instanceof Error ? `${error.message} ${shortError(error)}` : String(error);
        if (error instanceof UnconfirmedError || attempt >= BUY_ATTEMPTS || !priceMoved(text)) throw error;
        log.warn('the price moved before the buy could run; quoting again', { attempt });
        await new Promise((resolve) => setTimeout(resolve, 1_200));
      }
    }
    record.buyTx = buy.transactionHash;
    record.spent = hype(spend);
    this.store.state.ledger.escrow = String(max0(this.escrow - spend));
    // What the buy delivered: the token's own Transfer to this wallet, or failing that the change in its balance.
    const bought = this.boughtIn(buy, me) ?? max0((await this.held(me)) - heldBefore);
    this.store.state.ledger.toBurn = String(this.toBurn + bought);
    await this.store.flush();

    // 4. Burn what was bought.
    await this.burnOwed(record, sender);
    record.status = 'burned';
  }

  /** Adds a claimed amount to the ledger, split between the pulse and the dev wallet. */
  private creditClaim(claimed: bigint): void {
    const split = splitClaim(claimed, this.config.sharePct);
    this.store.state.ledger.escrow = String(this.escrow + split.toPulse);
    this.store.state.ledger.devHeld = String(this.devHeld + split.toDev);
  }

  /** The amount Montra says it paid out in a claim's receipt, or null if the event is not there. */
  private claimedIn(receipt: TransactionReceipt): bigint | null {
    try {
      const events = parseEventLogs({ abi: [claimedEvent], logs: receipt.logs });
      const mine = events.filter(
        (event) =>
          event.address.toLowerCase() === this.pool.hook.toLowerCase() &&
          event.args.poolId.toLowerCase() === this.pool.launch.poolId.toLowerCase(),
      );
      if (!mine.length) return null;
      return mine.reduce((sum, event) => sum + event.args.amount, 0n);
    } catch {
      return null;
    }
  }

  /**
   * Sends one transaction and waits for it. If the wait runs out while the
   * transaction may still land, it is written to the ledger so the next pulse
   * settles it before spending anything.
   */
  private async sendTracked(sender: Sender, kind: InFlight['kind'], amount: bigint, request: SendRequest): Promise<TransactionReceipt> {
    try {
      return await sender.send(request);
    } catch (error) {
      if (error instanceof UnconfirmedError) {
        this.store.state.ledger.inFlight = { kind, hash: error.hash, nonce: error.nonce, amount: String(amount), at: now() };
        await this.store.flush();
      }
      throw error;
    }
  }

  /**
   * Finds out what became of a transaction an earlier pulse lost sight of, and
   * books it. Returns false while it is still unknown: nothing may be sent
   * until it is settled.
   */
  private async settleInFlight(sender: Sender): Promise<boolean> {
    const flight = this.store.state.ledger.inFlight;
    if (!flight) return true;

    const outcome = await sender.outcome(flight.hash as Hash, flight.nonce);
    if (outcome.state === 'unknown') {
      log.warn('an earlier transaction is still on its way', { kind: flight.kind, hash: flight.hash });
      return false;
    }
    if (outcome.state === 'landed') {
      const amount = BigInt(flight.amount);
      if (flight.kind === 'claim') this.creditClaim(this.claimedIn(outcome.receipt) ?? 0n);
      if (flight.kind === 'dev') {
        this.store.state.ledger.devHeld = String(max0(this.devHeld - amount));
        this.store.state.totals.devSent += hype(amount);
      }
      if (flight.kind === 'buy') {
        // What it bought is added to what is owed to the burn, and this pulse burns it.
        this.store.state.ledger.escrow = String(max0(this.escrow - amount));
        this.store.state.totals.totalSpent += hype(amount);
        this.store.state.ledger.toBurn = String(this.toBurn + (this.boughtIn(outcome.receipt, sender.address) ?? 0n));
      }
      if (flight.kind === 'burn') {
        this.store.state.ledger.toBurn = String(max0(this.toBurn - amount));
        this.store.state.totals.totalBurned += hype(amount);
      }
      log.info('an earlier transaction landed after all; booked', { kind: flight.kind, hash: flight.hash });
    } else {
      log.info('an earlier transaction never ran; nothing to book', { kind: flight.kind, hash: flight.hash });
    }
    this.store.state.ledger.inFlight = null;
    await this.store.flush();
    return true;
  }

  /**
   * Right after a launch with an anti-snipe fee, a buy pays up to 99% to
   * Montra's fee instead of into the chart. The pulse waits, and its fees
   * stay on Montra, until the fee on buys is back under the limit.
   */
  private waitsForLaunchFee(record: PulseRecord): boolean {
    if (this.buyFeePct <= this.config.maxBuyFeePct) return false;
    record.reason = 'launch-fee';
    record.note = `Montra's launch fee on buys is still ${Math.round(this.buyFeePct)}%, so this pulse waits for it to drop.`;
    return true;
  }

  private held(wallet: Address): Promise<bigint> {
    return this.client.readContract({ address: this.config.token, abi: tokenAbi, functionName: 'balanceOf', args: [wallet] });
  }

  /** The $PULSE a buy's receipt shows arriving in the wallet, or null if no such transfer is in it. */
  private boughtIn(receipt: TransactionReceipt, wallet: Address): bigint | null {
    try {
      const transfers = parseEventLogs({ abi: [transferEvent], logs: receipt.logs }).filter(
        (event) => event.address.toLowerCase() === this.config.token.toLowerCase() && event.args.to.toLowerCase() === wallet.toLowerCase(),
      );
      if (!transfers.length) return null;
      return transfers.reduce((sum, event) => sum + event.args.value, 0n);
    } catch {
      return null;
    }
  }

  /**
   * Burns what the pulses bought and have not burned yet, and nothing else:
   * $PULSE the wallet holds for any other reason stays where it is.
   */
  private async burnOwed(record: PulseRecord, sender: Sender): Promise<void> {
    const me = sender.address;
    const owed = this.toBurn;
    if (owed === 0n) return;
    const held = await this.held(me);
    const amount = owed < held ? owed : held;
    if (amount === 0n) return;
    await this.client.simulateContract({ account: me, address: this.config.token, abi: tokenAbi, functionName: 'burn', args: [amount] });
    const receipt = await this.sendTracked(sender, 'burn', amount, {
      to: this.config.token,
      data: encodeFunctionData({ abi: tokenAbi, functionName: 'burn', args: [amount] }),
    });
    this.store.state.ledger.toBurn = String(owed - amount);
    await this.store.flush();
    record.burnTx = receipt.transactionHash;
    record.tokensBurned = hype(amount);
  }

  /** $PULSE out for an amount of HYPE in, after Montra's fee. */
  private async quote(amountIn: bigint): Promise<bigint> {
    const { result } = await this.client.simulateContract({
      address: this.router,
      abi: routerAbi,
      functionName: 'quoteExactIn',
      args: [this.pool.key, this.pool.buyZeroForOne, amountIn],
    });
    return result;
  }

  private rolledNote(reason: 'below-minimum' | 'gas-reserve' | null): string {
    return reason === 'gas-reserve'
      ? 'The engine wallet is down to its gas reserve, so the pulse waits. Top up the wallet with HYPE.'
      : 'Under the minimum, so the fees wait for the next pulse.';
  }
}
