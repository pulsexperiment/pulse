/**
 * Sends the engine's transactions and waits for each one to land.
 *
 * Elysium's sequencer takes transactions from only a few parties, so an
 * ordinary RPC may not get one through. Montra's RPC does: it checks the
 * signed transaction, runs it once, and forwards it, sometimes through
 * Elysium's inbox on HyperEVM, where it waits about 30 seconds and now and
 * then minutes. So this sender:
 *
 *   - signs here and sends the signed bytes, so the hash is known even when
 *     the RPC's answer is lost
 *   - sends one transaction at a time and waits until it has landed, was
 *     dropped, or a long timeout passes
 *   - offers twice the base fee, as Montra's docs ask; only the base fee is charged
 *   - waits and retries when the RPC says it is busy or a limit is reached
 *   - falls back to the direct RPC only when Montra's did not take the transaction
 *
 * Montra's RPC docs: https://montramarkets.xyz/docs/rpc
 */
import {
  createPublicClient,
  http,
  keccak256,
  type Account,
  type Address,
  type Chain,
  type Hash,
  type Hex,
  type PublicClient,
  type TransactionReceipt,
} from 'viem';
import { log, shortError } from './log.ts';

const POLL_MS = 2_000;
/** A transaction in the inbox can wait minutes. Past this it is reported as not confirmed. */
const LAND_TIMEOUT_MS = 12 * 60_000;
const MAX_RETRY_WAIT_S = 45;
const RETRIES = 3;

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** What Montra's RPC says about a refused send, read from wherever the error carries it. */
export interface Refusal {
  /** Montra's reason code, such as 'limit', 'busy', 'not-posted' or 'nonce-low'. Null when the error is not Montra's. */
  montra: string | null;
  retryAfter: number | null;
  /** The nonce to use instead, on a nonce error. */
  next: number | null;
  message: string;
}

export function readRefusal(error: unknown): Refusal {
  let montra: string | null = null;
  let retryAfter: number | null = null;
  let next: number | null = null;
  const seen = new Set<unknown>();
  let current: unknown = error;
  while (current && typeof current === 'object' && !seen.has(current)) {
    seen.add(current);
    const data = (current as { data?: unknown }).data;
    if (data && typeof data === 'object') {
      const d = data as { montra?: unknown; retryAfter?: unknown; next?: unknown };
      if (typeof d.montra === 'string') montra ??= d.montra;
      if (typeof d.retryAfter === 'number') retryAfter ??= d.retryAfter;
      if (d.next !== undefined && d.next !== null && Number.isFinite(Number(d.next))) next ??= Number(d.next);
    }
    current = (current as { cause?: unknown }).cause;
  }
  return { montra, retryAfter, next, message: shortError(error) };
}

export type SendStep =
  /** The RPC is busy or a limit is reached: nothing was sent, try again shortly. */
  | 'retry'
  /** The transaction may be on its way: wait for it by its hash, do not send another. */
  | 'wait'
  /** The nonce was out of turn: sign again with the one the RPC named. */
  | 'renonce'
  /** The RPC could not be reached or would not answer: nothing known was sent, another route may be tried. */
  | 'reroute'
  /** The transaction itself cannot run: funds, a revert, out of scope. Give up. */
  | 'fail';

/** What to do after a send was refused. Kept apart from the sending so it can be tested. */
export function nextStep(refusal: Refusal): SendStep {
  const text = refusal.message.toLowerCase();
  switch (refusal.montra) {
    case 'limit':
    case 'busy':
    case 'nodes':
    case 'in-flight':
    case 'budget':
    case 'paused':
      return 'retry';
    case 'not-posted':
    case 'nonce-pending':
      return 'wait';
    case 'nonce-low':
    case 'nonce-high':
      return refusal.next !== null ? 'renonce' : 'fail';
    case null:
      break;
    default:
      return 'fail';
  }
  if (/already known|already imported|known transaction/.test(text)) return 'wait';
  if (/timed out|timeout|fetch failed|http request failed|socket|econn|network|503|502|504|deadline exceeded/.test(text)) return 'reroute';
  return 'fail';
}

/**
 * A transaction that was sent and had not landed when the wait ran out. It may
 * still run, so whoever sent it must settle it (Sender.outcome) before sending
 * anything that depends on it.
 */
export class UnconfirmedError extends Error {
  readonly hash: Hash;
  readonly nonce: number;
  constructor(hash: Hash, nonce: number, minutes: number) {
    super(`Transaction ${hash} is not confirmed after ${minutes} minutes. It may still land.`);
    this.name = 'UnconfirmedError';
    this.hash = hash;
    this.nonce = nonce;
  }
}

export type Outcome = { state: 'landed'; receipt: TransactionReceipt } | { state: 'gone' } | { state: 'unknown' };

export interface SendRequest {
  to: Address;
  data?: Hex;
  value?: bigint;
}

export class Sender {
  readonly address: Address;
  /** How the last transaction went, for /health. */
  last: { hash: Hash; ok: boolean; seconds: number; route: string; at: number; error?: string } | null = null;

  private readonly account: Account;
  private readonly chain: Chain;
  private readonly primary: PublicClient;
  private readonly fallback: PublicClient | null;
  private readonly primaryName: string;
  private readonly fallbackName: string;

  constructor(options: { account: Account; chain: Chain; sendUrl: string; fallbackUrl: string | null }) {
    if (!options.account.signTransaction) throw new Error('The engine wallet cannot sign transactions.');
    this.account = options.account;
    this.address = options.account.address;
    this.chain = options.chain;
    const client = (url: string): PublicClient =>
      createPublicClient({ chain: options.chain, transport: http(url, { retryCount: 2, retryDelay: 500, timeout: 30_000 }) });
    this.primary = client(options.sendUrl);
    this.primaryName = new URL(options.sendUrl).host;
    const other = options.fallbackUrl && options.fallbackUrl !== options.sendUrl ? options.fallbackUrl : null;
    this.fallback = other ? client(other) : null;
    this.fallbackName = other ? new URL(other).host : '';
  }

  /** Signs, sends and waits. Resolves with the receipt of a successful transaction; throws otherwise. */
  async send(request: SendRequest): Promise<TransactionReceipt> {
    const started = Date.now();
    let hash: Hash | null = null;
    let route = this.primaryName;
    try {
      const sent = await this.submit(request);
      hash = sent.hash;
      route = sent.route;
      const receipt = await this.land(sent.hash, sent.nonce);
      const seconds = Math.round((Date.now() - started) / 1000);
      this.last = { hash: sent.hash, ok: true, seconds, route, at: Math.floor(Date.now() / 1000) };
      log.info('tx landed', { hash: sent.hash, seconds, route, gasUsed: receipt.gasUsed });
      return receipt;
    } catch (error) {
      if (hash) {
        this.last = {
          hash,
          ok: false,
          seconds: Math.round((Date.now() - started) / 1000),
          route,
          at: Math.floor(Date.now() / 1000),
          error: shortError(error),
        };
      }
      throw error;
    }
  }

  /** Twice the base fee leaves room for the seconds a transaction may wait; only the base fee is charged. */
  private async fees(): Promise<{ maxFeePerGas: bigint; maxPriorityFeePerGas: bigint }> {
    const block = await this.primary.getBlock({ blockTag: 'latest' });
    const base = block.baseFeePerGas ?? (await this.primary.getGasPrice());
    return { maxFeePerGas: base * 2n, maxPriorityFeePerGas: 0n };
  }

  private async sign(request: SendRequest, nonce: number): Promise<{ raw: Hex; hash: Hash }> {
    const estimate = await this.primary.estimateGas({
      account: this.address,
      to: request.to,
      data: request.data,
      value: request.value ?? 0n,
    });
    const fees = await this.fees();
    const raw = await this.account.signTransaction!({
      chainId: this.chain.id,
      type: 'eip1559',
      to: request.to,
      data: request.data,
      value: request.value ?? 0n,
      nonce,
      // Room for the chain's state moving while the transaction waits.
      gas: (estimate * 3n) / 2n + 10_000n,
      ...fees,
    });
    return { raw, hash: keccak256(raw) };
  }

  /**
   * What became of a transaction sent earlier: it landed, it can never run
   * (reverted, dropped, or its nonce was used by another), or it is still unknown.
   */
  async outcome(hash: Hash, nonce: number): Promise<Outcome> {
    const receipt = await this.receipt(hash);
    if (receipt) return receipt.status === 'success' ? { state: 'landed', receipt } : { state: 'gone' };
    const status = await this.status(hash);
    if (status && (status.state === 'dropped' || status.state === 'failed')) return { state: 'gone' };
    try {
      const confirmed = await this.primary.getTransactionCount({ address: this.address, blockTag: 'latest' });
      if (confirmed > nonce) {
        const late = await this.receipt(hash);
        if (late) return late.status === 'success' ? { state: 'landed', receipt: late } : { state: 'gone' };
        return { state: 'gone' };
      }
    } catch {
      // Could not tell: stay unknown.
    }
    return { state: 'unknown' };
  }

  private async submit(request: SendRequest): Promise<{ hash: Hash; route: string; nonce: number }> {
    let nonce = await this.primary.getTransactionCount({ address: this.address, blockTag: 'pending' });
    let signed = await this.sign(request, nonce);

    for (let attempt = 0; ; attempt++) {
      try {
        await this.primary.request({ method: 'eth_sendRawTransaction', params: [signed.raw] });
        return { hash: signed.hash, route: this.primaryName, nonce };
      } catch (error) {
        const refusal = readRefusal(error);
        const step = nextStep(refusal);
        log.warn(`send refused by ${this.primaryName}: ${step}`, { montra: refusal.montra, message: refusal.message });

        if (step === 'wait') return { hash: signed.hash, route: this.primaryName, nonce };
        if (step === 'fail') throw error;

        if (step === 'renonce' && attempt < RETRIES && refusal.next !== null) {
          nonce = refusal.next;
          signed = await this.sign(request, nonce);
          continue;
        }
        if (step === 'retry' && attempt < RETRIES) {
          await sleep(Math.min(MAX_RETRY_WAIT_S, Math.max(3, refusal.retryAfter ?? 5)) * 1000);
          continue;
        }

        // Montra's RPC did not take it. Unless it landed anyway, try the direct route with the same signed bytes.
        if (await this.seen(signed.hash)) return { hash: signed.hash, route: this.primaryName, nonce };
        if (!this.fallback) throw error;
        try {
          await this.fallback.request({ method: 'eth_sendRawTransaction', params: [signed.raw] });
          log.warn(`sent through ${this.fallbackName} instead`);
          return { hash: signed.hash, route: this.fallbackName, nonce };
        } catch (fallbackError) {
          if (nextStep(readRefusal(fallbackError)) === 'wait') return { hash: signed.hash, route: this.fallbackName, nonce };
          throw new Error(`${refusal.message}; and through ${this.fallbackName}: ${shortError(fallbackError)}`);
        }
      }
    }
  }

  /** True if the chain or Montra's RPC already knows the transaction. */
  private async seen(hash: Hash): Promise<boolean> {
    for (let i = 0; i < 5; i++) {
      if (await this.receipt(hash)) return true;
      const status = await this.status(hash);
      if (status && status.state !== 'dropped' && status.state !== 'failed') return true;
      await sleep(POLL_MS);
    }
    return false;
  }

  private async receipt(hash: Hash): Promise<TransactionReceipt | null> {
    for (const client of [this.primary, this.fallback]) {
      if (!client) continue;
      try {
        return await client.getTransactionReceipt({ hash });
      } catch {
        // Not found yet, or this RPC is not answering: try the next.
      }
    }
    return null;
  }

  /** Where Montra's RPC says a send is: queued, posted, landed, dropped or failed. Null when it does not know it. */
  private async status(hash: Hash): Promise<{ state: string; code: string | null } | null> {
    try {
      const answer = (await this.primary.request({ method: 'montra_sendStatus' as never, params: [hash] as never })) as unknown;
      if (!answer) return null;
      if (typeof answer === 'string') return { state: answer, code: null };
      const a = answer as { status?: unknown; state?: unknown; code?: unknown };
      const state = typeof a.status === 'string' ? a.status : typeof a.state === 'string' ? a.state : null;
      return state ? { state, code: typeof a.code === 'string' ? a.code : null } : null;
    } catch {
      return null;
    }
  }

  private async land(hash: Hash, nonce: number): Promise<TransactionReceipt> {
    const deadline = Date.now() + LAND_TIMEOUT_MS;
    for (let poll = 0; Date.now() < deadline; poll++) {
      const receipt = await this.receipt(hash);
      if (receipt) {
        if (receipt.status !== 'success') throw new Error(`Transaction ${hash} reverted.`);
        return receipt;
      }
      // Every few polls, ask Montra's RPC whether it gave up on the transaction.
      if (poll % 3 === 2) {
        const status = await this.status(hash);
        if (status && (status.state === 'dropped' || status.state === 'failed')) {
          // One last look: a transaction can land between the two reads.
          const late = await this.receipt(hash);
          if (late?.status === 'success') return late;
          throw new Error(`Transaction ${hash} was ${status.state}${status.code ? ` (${status.code})` : ''}: it did not run and cost nothing.`);
        }
      }
      await sleep(POLL_MS);
    }
    throw new UnconfirmedError(hash, nonce, LAND_TIMEOUT_MS / 60_000);
  }
}
