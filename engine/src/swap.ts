/**
 * The buy. Raydium's trade API quotes a swap of SOL for $PULSE and builds its
 * transaction, on the launch curve and, after the coin graduates, on its
 * Raydium pool: one route for both, no key needed.
 *
 * A transaction built by someone else's server is not signed on trust. Before
 * the engine signs it, it checks that the wallet is the only signer, runs the
 * transaction without sending it, and reads what it would do to the wallet:
 * it must take no more SOL than the pulse is spending (plus fees and the rent
 * of a new token account), and it must deliver at least the minimum of $PULSE.
 * Anything else is refused.
 */
import { getAssociatedTokenAddressSync } from '@solana/spl-token';
import { PublicKey, VersionedTransaction, type Keypair } from '@solana/web3.js';
import { WSOL_MINT } from './config.ts';
import type { Built, Chain } from './solana.ts';

const RAYDIUM_TRADE = 'https://transaction-v1.raydium.io';
/** What a buy may cost on top of what it spends: network and priority fees, and the rent of the wallet's first $PULSE account. */
const MAX_EXTRA_LAMPORTS = 6_000_000n;
/** A quote older than this is asked for again before it is built. */
const QUOTE_FRESH_MS = 8_000;

type Json = Record<string, unknown>;

export interface BuyerParts {
  chain: Chain;
  mint: string;
  /** The token program that owns the mint. */
  tokenProgram: string;
  /** Micro-lamports per compute unit. */
  priorityFee: number;
  slippagePct: number;
}

/** What a transaction would do to the wallet, read from a dry run. */
export interface BuyEffect {
  lamportsSpent: bigint;
  tokensGained: bigint;
}

/**
 * Whether a built buy does what was asked and nothing more. Returns why not,
 * or null when it is fine. A plain function so the rule can be tested.
 */
export function buyProblem(effect: BuyEffect, spend: bigint, minOut: bigint): string | null {
  if (effect.tokensGained < minOut) return `it would deliver ${effect.tokensGained} of the coin, under the minimum of ${minOut}`;
  if (effect.lamportsSpent > spend + MAX_EXTRA_LAMPORTS) return `it would take ${effect.lamportsSpent} lamports, more than the ${spend} the pulse is spending plus fees`;
  if (effect.lamportsSpent < 0n) return 'it would add SOL to the wallet, which a buy never does';
  return null;
}

async function getJson(url: string, init?: RequestInit): Promise<Json> {
  const response = await fetch(url, { ...init, signal: AbortSignal.timeout(12_000) });
  if (!response.ok) throw new Error(`Raydium's trade API answered ${response.status}`);
  return (await response.json()) as Json;
}

export class Buyer {
  private readonly parts: BuyerParts;
  private last: { lamports: bigint; at: number; response: Json } | null = null;

  constructor(parts: BuyerParts) {
    this.parts = parts;
  }

  private get slippageBps(): number {
    return Math.round(this.parts.slippagePct * 100);
  }

  private async ask(lamports: bigint): Promise<Json> {
    const url =
      `${RAYDIUM_TRADE}/compute/swap-base-in?inputMint=${WSOL_MINT}&outputMint=${this.parts.mint}` +
      `&amount=${lamports}&slippageBps=${this.slippageBps}&txVersion=V0`;
    const response = await getJson(url);
    if (response.success !== true) throw new Error(`Raydium has no route for this buy: ${String(response.msg ?? 'no reason given').slice(0, 120)}`);
    this.last = { lamports, at: Date.now(), response };
    return response;
  }

  /** Raw $PULSE that `lamports` of SOL buys right now. */
  async quote(lamports: bigint): Promise<bigint> {
    const response = await this.ask(lamports);
    return BigInt(String((response.data as Json).outputAmount ?? '0'));
  }

  /**
   * A signed buy of `lamports` of SOL that delivers at least `minOut` raw
   * $PULSE, checked as described at the top of this file.
   */
  async build(keypair: Keypair, lamports: bigint, minOut: bigint): Promise<Built> {
    const { chain, mint, tokenProgram, priorityFee } = this.parts;
    const wallet = keypair.publicKey;
    const fresh = this.last && this.last.lamports === lamports && Date.now() - this.last.at < QUOTE_FRESH_MS;
    const swapResponse = fresh && this.last ? this.last.response : await this.ask(lamports);
    this.last = null;

    const built = await getJson(`${RAYDIUM_TRADE}/transaction/swap-base-in`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        computeUnitPriceMicroLamports: String(Math.max(1, Math.round(priorityFee))),
        swapResponse,
        txVersion: 'V0',
        wallet: wallet.toBase58(),
        wrapSol: true,
        unwrapSol: false,
      }),
    });
    const list = Array.isArray(built.data) ? (built.data as Json[]) : [];
    if (built.success !== true || list.length !== 1) {
      throw new Error(`Raydium did not build the buy: ${String(built.msg ?? `${list.length} transactions returned`).slice(0, 120)}`);
    }
    const tx = VersionedTransaction.deserialize(Buffer.from(String(list[0].transaction), 'base64'));

    // The wallet pays and is the only signer.
    const message = tx.message;
    if (message.header.numRequiredSignatures !== 1 || !message.staticAccountKeys[0].equals(wallet)) {
      throw new Error('the buy Raydium built wants a signer other than the engine wallet; refused');
    }

    // What it would do to the wallet, read from a dry run.
    const account = getAssociatedTokenAddressSync(new PublicKey(mint), wallet, false, new PublicKey(tokenProgram));
    const [lamportsBefore, tokensBefore, blockhash] = await Promise.all([
      chain.balance(wallet.toBase58()),
      chain.read(async (c) => {
        const info = await c.getAccountInfo(account, 'confirmed');
        return info ? tokenAmount(info.data) : 0n;
      }),
      chain.read((c) => c.getLatestBlockhash('confirmed')),
    ]);
    const { value } = await chain.read((c) =>
      c.simulateTransaction(tx, {
        sigVerify: false,
        commitment: 'confirmed',
        accounts: { encoding: 'base64', addresses: [wallet.toBase58(), account.toBase58()] },
      }),
    );
    if (value.err) {
      const hint = (value.logs ?? []).filter((line) => /error|failed|insufficient|slippage|exceed/i.test(line)).slice(-3).join(' | ');
      throw new Error(`the buy would fail: ${JSON.stringify(value.err)}${hint ? ` ${hint}` : ''}`.slice(0, 400));
    }
    const [walletAfter, accountAfter] = value.accounts ?? [];
    if (!walletAfter) throw new Error('the dry run did not return the wallet; the buy is not signed');
    const effect: BuyEffect = {
      lamportsSpent: lamportsBefore - BigInt(walletAfter.lamports),
      tokensGained: (accountAfter ? tokenAmount(Buffer.from(accountAfter.data[0], 'base64')) : 0n) - tokensBefore,
    };
    const problem = buyProblem(effect, lamports, minOut);
    if (problem) throw new Error(`the buy Raydium built is refused: ${problem}`);

    tx.sign([keypair]);
    // The transaction carries Raydium's blockhash, a little older than this one, so it expires no later than this height.
    return { tx, lastValidBlockHeight: blockhash.lastValidBlockHeight };
  }
}

/** The amount held by a token account, from its raw data. The same place for both token programs. */
export function tokenAmount(data: Uint8Array): bigint {
  if (data.length < 72) return 0n;
  return Buffer.from(data).readBigUInt64LE(64);
}
