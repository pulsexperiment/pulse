/**
 * A rehearsal with real money: small, and once.
 *
 * Solana has no test copy of StonkFun to practise on, so before the launch the
 * engine can do the two things a pulse does, for real, on a coin that already
 * trades there: buy a little of it with SOL, then burn exactly what it bought.
 * It proves the engine wallet's key, the buy route, the safety check and the
 * burn, with a few cents at stake.
 *
 * It runs only when REHEARSE_MINT is set, by the owner, to one or more coins
 * (comma separated). REHEARSE_SOL is how much to spend on each, 0.002 by
 * default. Each coin is rehearsed once; the result is kept in DATA_DIR and
 * shown on /health.
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createBurnCheckedInstruction, createCloseAccountInstruction, getAssociatedTokenAddressSync } from '@solana/spl-token';
import { PublicKey } from '@solana/web3.js';
import { isAddress, parseSol, readEngineKey, readRules, toSol } from './config.ts';
import { log, shortError } from './log.ts';
import { minAmountOut } from './pulse.ts';
import { tokenDelta, type Chain } from './solana.ts';
import { Buyer } from './swap.ts';

const env = (name: string, fallback = ''): string => (process.env[name] ?? fallback).trim();
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const now = (): number => Math.floor(Date.now() / 1000);

export type Rehearsal = Record<string, unknown>;

/** Runs the rehearsals that have not passed yet. `report` gets the list every time something changes. */
export async function rehearse(chain: Chain, dataDir: string, report: (results: Rehearsal[]) => void): Promise<void> {
  const mints = env('REHEARSE_MINT')
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean);
  const keypair = readEngineKey();
  if (!mints.length || !keypair) return;
  for (const mint of mints) {
    if (!isAddress(mint)) throw new Error(`REHEARSE_MINT has a value that is not a Solana address: "${mint}"`);
  }

  const wallet = keypair.publicKey;
  const address = wallet.toBase58();
  const lamports = parseSol(env('REHEARSE_SOL', '0.002'), 'REHEARSE_SOL');
  const priorityFee = Number(env('PRIORITY_FEE_MICROLAMPORTS', '100000'));
  const { slippagePct } = readRules();
  const results: Rehearsal[] = [];
  const show = (index: number, result: Rehearsal): void => {
    results[index] = result;
    report([...results]);
  };

  for (const [index, mint] of mints.entries()) {
    const file = join(dataDir, `rehearsal-${mint}.json`);
    try {
      const saved = JSON.parse(await readFile(file, 'utf8')) as Rehearsal;
      if (saved.address === address && saved.ok === true) {
        show(index, saved);
        continue;
      }
    } catch {
      /* not rehearsed yet */
    }

    // The wallet may be funded only shortly before the launch.
    for (;;) {
      const balance = await chain.balance(address).catch(() => 0n);
      if (balance >= lamports + 8_000_000n) break;
      show(index, { mint, address, ok: false, waiting: `the wallet needs about ${toSol(lamports + 8_000_000n)} SOL first` });
      await sleep(20_000);
    }

    const started = Date.now();
    let result: Rehearsal = { mint, address, ok: false };
    try {
      const mintKey = new PublicKey(mint);
      const info = await chain.read((c) => c.getAccountInfo(mintKey, 'confirmed'));
      if (!info) throw new Error('the mint does not exist');
      const program = info.owner;
      const { decimals } = (await chain.read((c) => c.getTokenSupply(mintKey, 'confirmed'))).value;
      const heldBefore = await chain.tokenBalance(address, mint);

      const buyer = new Buyer({ chain, mint, tokenProgram: program.toBase58(), priorityFee, slippagePct });
      const quoted = await buyer.quote(lamports);
      const built = await buyer.build(keypair, lamports, minAmountOut(quoted, slippagePct));
      const buy = await chain.send('rehearsal buy', built);
      if (buy.status !== 'confirmed') throw new Error(`the buy was ${buy.status}${'error' in buy ? `: ${buy.error}` : ''}`);
      result = { ...result, spentSol: toSol(lamports), buy: buy.signature };

      let bought = 0n;
      for (let i = 0; i < 12 && bought === 0n; i += 1) {
        const tx = await chain.transaction(buy.signature).catch(() => null);
        if (tx) bought = tokenDelta(tx, address, mint);
        else await sleep(1_500);
      }
      if (bought <= 0n) throw new Error('the buy landed but what it bought could not be read');

      const account = getAssociatedTokenAddressSync(mintKey, wallet, false, program);
      const instructions = [createBurnCheckedInstruction(account, mintKey, wallet, bought, decimals, [], program)];
      // The wallet held none of this coin before, so its account is empty after the burn: close it and take its rent back.
      if (heldBefore === 0n) instructions.push(createCloseAccountInstruction(account, wallet, wallet, [], program));
      const burn = await chain.send('rehearsal burn', await chain.build(keypair, instructions, { priorityFee, units: 30_000 }));
      if (burn.status !== 'confirmed') throw new Error(`the buy went through but the burn was ${burn.status}${'error' in burn ? `: ${burn.error}` : ''}`);
      result = { ...result, ok: true, tokensBurned: Number(bought) / 10 ** decimals, burn: burn.signature };
    } catch (error) {
      result.error = shortError(error);
    }
    result.seconds = Math.round((Date.now() - started) / 1000);
    result.at = now();
    await mkdir(dataDir, { recursive: true });
    await writeFile(file, JSON.stringify(result, null, 2));
    show(index, result);
    log.info('rehearsal', result);
  }
}
