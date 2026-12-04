/**
 * The engine's line to Solana: reads that fall back to a second RPC, and a way
 * to send a transaction that always ends in one known result.
 *
 * A Solana transaction names a recent blockhash and can only land while that
 * blockhash is fresh, about a minute. So after sending, exactly one of three
 * things becomes true, and each is safe to act on:
 *   confirmed  it landed and did what it says
 *   failed     it landed and the program refused it: only the network fee was paid
 *   expired    it never landed and no longer can: nothing happened, send a new one
 */
import {
  ComputeBudgetProgram,
  Connection,
  PublicKey,
  TransactionMessage,
  VersionedTransaction,
  type AddressLookupTableAccount,
  type Keypair,
  type ParsedTransactionWithMeta,
  type TransactionInstruction,
} from '@solana/web3.js';
import bs58 from 'bs58';
import { log, shortError } from './log.ts';

export type SendResult =
  | { status: 'confirmed'; signature: string; slot: number }
  | { status: 'failed'; signature: string; error: string }
  | { status: 'expired'; signature: string }
  /** The dry run before sending already failed, so nothing was sent and nothing was paid. */
  | { status: 'refused'; error: string };

export interface Built {
  tx: VersionedTransaction;
  lastValidBlockHeight: number;
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const RESEND_MS = 2_000;

export class Chain {
  private readonly connections: Connection[];
  /** What the last send did, for /health. Never holds a key. */
  last: { label: string; status: string; signature: string | null; seconds: number; at: number; error?: string } | null = null;

  constructor(rpcUrls: string[]) {
    if (!rpcUrls.length) throw new Error('No RPC_URL to connect to.');
    this.connections = rpcUrls.map((url) => new Connection(url, { commitment: 'confirmed', disableRetryOnRateLimit: true }));
  }

  /** The RPC host names, for logs. An RPC URL often carries its key in the path or query, so only the host is shown. */
  get hosts(): string[] {
    return this.connections.map((c) => new URL(c.rpcEndpoint).host);
  }

  /** Runs a read on the first RPC that answers. */
  async read<T>(run: (connection: Connection) => Promise<T>): Promise<T> {
    let lastError: unknown = new Error('no RPC');
    for (const connection of this.connections) {
      try {
        return await run(connection);
      } catch (error) {
        lastError = error;
      }
    }
    throw lastError;
  }

  balance(address: string): Promise<bigint> {
    return this.read(async (c) => BigInt(await c.getBalance(new PublicKey(address), 'confirmed')));
  }

  /** Raw token units `owner` holds of `mint`, across its token accounts. */
  tokenBalance(owner: string, mint: string): Promise<bigint> {
    return this.read(async (c) => {
      const { value } = await c.getParsedTokenAccountsByOwner(new PublicKey(owner), { mint: new PublicKey(mint) }, 'confirmed');
      return value.reduce((sum, account) => sum + BigInt(account.account.data.parsed.info.tokenAmount.amount as string), 0n);
    });
  }

  /**
   * A confirmed transaction, parsed, or null while it cannot be read yet.
   * Asked for directly rather than through the library, which only reads
   * transactions up to version 0 and refuses the newer kind outright.
   */
  async transaction(signature: string): Promise<ParsedTransactionWithMeta | null> {
    const result = await this.rpc('getTransaction', [signature, { encoding: 'jsonParsed', commitment: 'confirmed', maxSupportedTransactionVersion: 1 }]);
    if (!result) return null;
    const tx = result as { transaction: { message: { accountKeys: { pubkey: string | PublicKey }[] } } };
    // Account keys arrive as text; the rest of the engine reads them as the library's keys.
    for (const key of tx.transaction.message.accountKeys) {
      if (typeof key.pubkey === 'string') key.pubkey = new PublicKey(key.pubkey);
    }
    return result as ParsedTransactionWithMeta;
  }

  /** One JSON-RPC call, on the first RPC that answers. */
  async rpc(method: string, params: unknown[]): Promise<unknown> {
    let lastError: unknown = new Error('no RPC');
    for (const connection of this.connections) {
      try {
        const response = await fetch(connection.rpcEndpoint, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
          signal: AbortSignal.timeout(15_000),
        });
        if (!response.ok) throw new Error(`${method} answered ${response.status}`);
        const body = (await response.json()) as { result?: unknown; error?: { message?: string } };
        if (body.error) throw new Error(`${method}: ${body.error.message ?? 'refused'}`);
        return body.result ?? null;
      } catch (error) {
        lastError = error;
      }
    }
    throw lastError;
  }

  /** Puts instructions into one signed transaction, with a compute budget and a priority fee in front. */
  async build(
    payer: Keypair,
    instructions: TransactionInstruction[],
    options: { priorityFee: number; units?: number; lookupTables?: AddressLookupTableAccount[]; signers?: Keypair[] },
  ): Promise<Built> {
    const { blockhash, lastValidBlockHeight } = await this.read((c) => c.getLatestBlockhash('confirmed'));
    const budget = [
      ...(options.units ? [ComputeBudgetProgram.setComputeUnitLimit({ units: options.units })] : []),
      ...(options.priorityFee > 0 ? [ComputeBudgetProgram.setComputeUnitPrice({ microLamports: options.priorityFee })] : []),
    ];
    const message = new TransactionMessage({
      payerKey: payer.publicKey,
      recentBlockhash: blockhash,
      instructions: [...budget, ...instructions],
    }).compileToV0Message(options.lookupTables ?? []);
    const tx = new VersionedTransaction(message);
    tx.sign([payer, ...(options.signers ?? [])]);
    return { tx, lastValidBlockHeight };
  }

  /** Runs a signed transaction without sending it. Returns null when it would go through, or why it would not. */
  async wouldFail(tx: VersionedTransaction): Promise<string | null> {
    const { value } = await this.read((c) => c.simulateTransaction(tx, { sigVerify: false, commitment: 'confirmed' }));
    if (!value.err) return null;
    const hint = (value.logs ?? []).filter((line) => /error|failed|insufficient|slippage|exceed/i.test(line)).slice(-3).join(' | ');
    return `${JSON.stringify(value.err)}${hint ? ` ${hint}` : ''}`.slice(0, 400);
  }

  /**
   * Sends a signed transaction and waits for its one known result. It is sent
   * again every two seconds through every RPC until it lands or its blockhash
   * runs out. `onSent` is called once, before the first send, so the caller
   * can write the signature down first.
   */
  async send(label: string, built: Built, onSent?: (signature: string) => Promise<void> | void): Promise<SendResult> {
    const started = Date.now();
    const finish = (result: SendResult): SendResult => {
      this.last = {
        label,
        status: result.status,
        signature: 'signature' in result ? result.signature : null,
        seconds: Math.round((Date.now() - started) / 1000),
        at: Math.floor(Date.now() / 1000),
        ...('error' in result ? { error: result.error } : {}),
      };
      log.info(`${label}: ${result.status}`, this.last);
      return result;
    };

    const refusal = await this.wouldFail(built.tx).catch((error) => {
      // A dry run that cannot be done is not a refusal: the send itself decides.
      log.warn(`${label}: could not be tried before sending`, shortError(error));
      return null;
    });
    if (refusal) return finish({ status: 'refused', error: refusal });

    const raw = built.tx.serialize();
    const signature = signatureOf(built.tx);
    await onSent?.(signature);

    for (;;) {
      await Promise.allSettled(this.connections.map((c) => c.sendRawTransaction(raw, { skipPreflight: true, maxRetries: 0 })));
      await sleep(RESEND_MS);
      const result = await this.settled(signature, built.lastValidBlockHeight).catch((error) => {
        log.warn(`${label}: status not read`, shortError(error));
        return null;
      });
      if (result) return finish(result);
    }
  }

  /**
   * The result of a transaction that was sent earlier, or null while it can
   * still land. Used after a send, and after a restart for a transaction
   * whose result was never seen.
   */
  async settled(signature: string, lastValidBlockHeight: number): Promise<SendResult | null> {
    const status = (await this.read((c) => c.getSignatureStatuses([signature], { searchTransactionHistory: true }))).value[0];
    if (status?.err) return { status: 'failed', signature, error: JSON.stringify(status.err).slice(0, 300) };
    if (status && (status.confirmationStatus === 'confirmed' || status.confirmationStatus === 'finalized')) {
      return { status: 'confirmed', signature, slot: status.slot };
    }
    const height = await this.read((c) => c.getBlockHeight('confirmed'));
    // A margin past the last valid height, so a transaction that landed in the last block is not called expired.
    if (!status && height > lastValidBlockHeight + 20) return { status: 'expired', signature };
    return null;
  }
}

/** A transaction's signature, as the explorer shows it. */
export function signatureOf(tx: VersionedTransaction): string {
  return bs58.encode(tx.signatures[0]);
}

/** How many raw units of `mint` the token accounts of `owner` gained (or lost) in a transaction. */
export function tokenDelta(tx: ParsedTransactionWithMeta, owner: string, mint: string): bigint {
  const sum = (balances: NonNullable<ParsedTransactionWithMeta['meta']>['preTokenBalances']): bigint =>
    (balances ?? [])
      .filter((b) => b.owner === owner && b.mint === mint)
      .reduce((total, b) => total + BigInt(b.uiTokenAmount.amount), 0n);
  return sum(tx.meta?.postTokenBalances) - sum(tx.meta?.preTokenBalances);
}

/** How many lamports `address` gained (or lost) in a transaction, network fee included. */
export function solDelta(tx: ParsedTransactionWithMeta, address: string): bigint {
  const index = tx.transaction.message.accountKeys.findIndex((key) => key.pubkey.toBase58() === address);
  if (index < 0 || !tx.meta) return 0n;
  return BigInt(tx.meta.postBalances[index]) - BigInt(tx.meta.preBalances[index]);
}
