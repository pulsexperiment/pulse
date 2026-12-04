/**
 * The creator fees that reached the wallet.
 *
 * StonkFun does not hold a creator's share for claiming. Every few minutes its
 * fee wallet sends each creator their share as a plain SOL transfer (seen on
 * chain on 3 Dec 2026: one transfer about every five minutes while a coin
 * trades, from the address below). So the fees that came in are exactly the
 * SOL that wallet sent to the engine wallet, and nothing else that arrives
 * there counts: SOL you send it yourself is never mistaken for fees.
 *
 * The share is paid per creator, not per coin. A wallet that launched other
 * coins too would get their fees in the same transfers, so the engine wallet
 * should launch $PULSE and nothing else.
 */
import { PublicKey, type ParsedInstruction, type ParsedTransactionWithMeta, type PartiallyDecodedInstruction } from '@solana/web3.js';
import { isAddress } from './config.ts';
import { log, shortError } from './log.ts';
import type { Chain } from './solana.ts';
import type { Store } from './store.ts';

/** The wallet StonkFun pays creators from, as seen on 3 Dec 2026. The engine also reads the current one from the chain. */
export const STONKFUN_FEE_SENDER = '5CEbueQnq1Ym2uSSx2xXds3jQAqT1BDnkA59RZobSPAG';

/**
 * The fee wallet StonkFun names today. Its record on Raydium's launch program
 * (the "platform config" its standard launches belong to) holds the wallet
 * that collects the platform's fees, which is the one that pays creators.
 * Null when it cannot be read.
 */
export async function discoverFeeSender(chain: Chain, stonkfunUrl: string): Promise<string | null> {
  try {
    const response = await fetch(`${stonkfunUrl}/api/public/v1/launchlab/platforms`, { signal: AbortSignal.timeout(10_000) });
    if (!response.ok) throw new Error(`StonkFun answered ${response.status}`);
    const platform = ((await response.json()) as { data?: { platform?: { standard?: string } } }).data?.platform?.standard;
    if (!platform || !isAddress(platform)) throw new Error('no standard platform in the answer');
    const account = await chain.read((c) => c.getAccountInfo(new PublicKey(platform), 'confirmed'));
    if (!account || account.data.length < 48) throw new Error('the platform record could not be read');
    return new PublicKey(account.data.subarray(16, 48)).toBase58();
  } catch (error) {
    log.warn('the fee wallet StonkFun names could not be read from the chain; using the known one', shortError(error));
    return null;
  }
}

export interface FeeIncome {
  /** Lamports of creator fees that arrived and no pulse has booked yet. */
  amount: bigint;
  /** The transactions they arrived in. */
  signatures: string[];
  /** Newest transaction of the wallet that was looked at. */
  cursor: string | null;
}

export interface FeeSource {
  /** What arrived and is not booked yet. Reading changes nothing. */
  read(): Promise<FeeIncome>;
  /** Books what `read` returned, so it is never counted again. */
  commit(income: FeeIncome): void;
}

type AnyInstruction = ParsedInstruction | PartiallyDecodedInstruction;

/** Lamports a transaction moved to `wallet` from one of `senders`, by plain SOL transfer. A failed transaction moved nothing. */
export function feeIn(tx: ParsedTransactionWithMeta, wallet: string, senders: string[]): bigint {
  if (!tx.meta || tx.meta.err) return 0n;
  const all: AnyInstruction[] = [...tx.transaction.message.instructions, ...(tx.meta.innerInstructions ?? []).flatMap((group) => group.instructions)];
  let total = 0n;
  for (const instruction of all) {
    if (!('parsed' in instruction) || instruction.program !== 'system') continue;
    const parsed = instruction.parsed as { type?: string; info?: { source?: string; destination?: string; lamports?: number | string } };
    if (parsed.type !== 'transfer' || !parsed.info) continue;
    if (parsed.info.destination !== wallet || !senders.includes(parsed.info.source ?? '')) continue;
    total += BigInt(parsed.info.lamports ?? 0);
  }
  return total;
}

/** The fee senders named in FEE_SENDERS, or StonkFun's known one. FEE_SENDERS, when set, is the whole list. */
export function readFeeSenders(): string[] {
  const listed = (process.env.FEE_SENDERS ?? '')
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean);
  for (const value of listed) {
    if (!isAddress(value)) throw new Error(`FEE_SENDERS has a value that is not a Solana address: "${value}"`);
  }
  return listed.length ? listed : [STONKFUN_FEE_SENDER];
}

export interface FeesParts {
  chain: Chain;
  store: Store;
  /** The engine wallet. Null: nothing to watch. */
  wallet: string | null;
  /** Unix seconds. Transfers before the coin existed are not its fees. */
  since: number;
  senders?: string[];
}

const PAGE = 200;
const MAX_PAGES = 5;

export class Fees implements FeeSource {
  private readonly parts: FeesParts;
  /** Wallets whose transfers count as creator fees. */
  senders: string[];
  /** Fee transfers found and not booked yet: signature to lamports. */
  private readonly found = new Map<string, bigint>();
  /** Newest transaction already looked at, booked or not. */
  private newest: string | null;
  private reading: Promise<void> = Promise.resolve();

  constructor(parts: FeesParts) {
    this.parts = parts;
    this.senders = parts.senders ?? readFeeSenders();
    this.newest = parts.store.state.fees.cursor;
  }

  async read(): Promise<FeeIncome> {
    // One scan at a time: the pulse and the wallet watch both ask.
    this.reading = this.reading.then(() => this.scan()).catch((error) => log.warn('creator fees not read', shortError(error)));
    await this.reading;
    let amount = 0n;
    for (const lamports of this.found.values()) amount += lamports;
    return { amount, signatures: [...this.found.keys()], cursor: this.newest };
  }

  commit(income: FeeIncome): void {
    const { store } = this.parts;
    let booked = 0n;
    for (const signature of income.signatures) {
      booked += this.found.get(signature) ?? 0n;
      this.found.delete(signature);
    }
    store.state.fees.total = String(BigInt(store.state.fees.total) + booked);
    // Everything up to this transaction is booked. Transfers found since are newer and stay waiting.
    store.state.fees.cursor = income.cursor;
    store.save();
  }

  /** Looks at the wallet's transactions since the last scan and keeps the fee transfers among them. */
  private async scan(): Promise<void> {
    const { chain, wallet, since } = this.parts;
    if (!wallet) return;
    const address = new PublicKey(wallet);

    // Newest first, back to the last one looked at, or on the very first scan back to when the coin was made.
    const fresh: { signature: string; failed: boolean }[] = [];
    let before: string | undefined;
    for (let page = 0; page < MAX_PAGES; page += 1) {
      const batch = await chain.read((c) => c.getSignaturesForAddress(address, { limit: PAGE, before, until: this.newest ?? undefined }, 'confirmed'));
      let reachedStart = false;
      for (const entry of batch) {
        if (this.newest === null && (entry.blockTime ?? 0) < since) {
          reachedStart = true;
          break;
        }
        fresh.push({ signature: entry.signature, failed: entry.err !== null });
      }
      if (reachedStart || batch.length < PAGE) break;
      before = batch.at(-1)?.signature;
    }
    if (!fresh.length) return;

    // Oldest first, so a failure part way leaves a clean point to continue from.
    for (const entry of fresh.reverse()) {
      if (!entry.failed) {
        const tx = await chain.transaction(entry.signature);
        // Not readable yet: stop here and come back to it, so a fee transfer is never passed over.
        if (!tx) throw new Error(`transaction ${entry.signature} is not readable yet`);
        const lamports = feeIn(tx, wallet, this.senders);
        if (lamports > 0n) {
          this.found.set(entry.signature, lamports);
          log.info('creator fees arrived', { sol: Number(lamports) / 1e9, signature: entry.signature });
        }
      }
      this.newest = entry.signature;
    }
  }
}
