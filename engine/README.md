# PULSE engine

The service behind https://experimentalpulse.fun. Every 5 minutes it counts the $PULSE creator fees that StonkFun paid to its wallet, spends half on one buy of $PULSE and burns what that buy bought. It also follows the coin's price and trades and serves the numbers the site reads.

Node 22.18 or newer, TypeScript run directly by Node (no build step), [@solana/web3.js](https://github.com/solana-foundation/solana-web3.js) for the chain.

```
cd engine
npm install
cp .env.example .env
npm start                # dry run by default
npm test                 # the pulse rules, launch detection, fee counting, the buy check, API shapes
npm run check            # type-check
npm run status           # where the running engine stands
npm run golive -- <mint> # fallback: point the Railway engine at a coin by hand
```

## How a pulse works on StonkFun

StonkFun runs on Raydium's LaunchLab. A coin launched there as **standard** pays its creator half of the pool's 1% fee, 0.5% of every trade, in SOL. The creator does not claim it: StonkFun's fee wallet sends it to the wallet that launched the coin as a plain SOL transfer, every minute or two while the coin is busy and about every five minutes otherwise, and keeps doing so after the coin moves to its Raydium pool. Small amounts are held back until they add up. (Read from the chain on 3 Dec 2026. A coin launched as a reward coin pays its creator nothing, and the engine refuses to treat one as $PULSE.)

So the engine wallet has to be **the wallet that launches $PULSE**, and on every interval the engine:

1. **Counts the fees that came in** (`src/fees.ts`): the SOL StonkFun's fee wallet sent to the engine wallet since the last pulse. Nothing else that arrives counts, so SOL you send the wallet yourself is never pulsed. The fee wallet's address is read from StonkFun's record on chain, so a change of address is followed; `FEE_SENDERS` overrides it.
2. **Splits them** (`src/pulse.ts`): `FEE_SHARE_PCT` for the pulse, the rest for the dev, forwarded to `DEV_WALLET` or left in the wallet.
3. **Buys once** (`src/swap.ts`): Raydium's trade API quotes and builds the swap, on the launch curve and on the Raydium pool after graduation. Before signing, the engine checks that its wallet is the only signer and, from a dry run, that the transaction takes no more SOL than the pulse is spending and delivers at least the quoted amount less `SLIPPAGE_PCT`. Anything else is refused.
4. **Burns what it bought**: the exact number of tokens that buy delivered, read from the confirmed transaction. $PULSE the wallet holds for any other reason is never touched.

Fees under `MIN_BUY_SOL` wait in the ledger and join the next pulse. `FEE_RESERVE_SOL` always stays in the wallet for network fees.

A Solana transaction can only land while its blockhash is fresh, about a minute, so every send ends in one of three known results: confirmed, refused by the program (only the network fee was paid), or expired (nothing happened). The engine writes a transaction's signature down before sending it and looks the result up after a restart, so money is never counted or sent twice.

## Going live

The engine starts in the state its settings put it in:

| State | When |
| --- | --- |
| Waiting for the launch | No `TOKEN_MINT`. With `LAUNCH_AFTER` set it asks StonkFun every few seconds which coins its wallet has launched, and starts on the first one that is `$PULSE`, standard, paired with SOL and newer than `LAUNCH_AFTER`. |
| Following, not armed | The coin exists but something is missing: no key, the wallet is not the coin's creator, or no SOL for fees. `/health` says which under `blocker`. |
| Armed | `DRY_RUN=false`, `ENGINE_SECRET_KEY` set, the wallet launched the coin and holds SOL. Pulses are real. |

`ENGINE_SECRET_KEY` is the wallet's secret key as a wallet app exports it (base58), or the list of 64 numbers `solana-keygen` writes. Set it on the host yourself. It is never logged, and `/health` only ever shows the address.

Before the launch, two checks can run once each, with real money but very little of it:

- `SEND_TEST=true`: the wallet sends itself 0 SOL to prove a transaction of its own reaches the chain.
- `REHEARSE_MINT=<mint>[,<mint>]`: the wallet buys `REHEARSE_SOL` (default 0.002) of a coin that already trades on StonkFun, then burns exactly what it bought. It is the whole pulse path on a stranger's coin. Use one coin still on its curve and one that has graduated to cover both routes.

Both report on `/health`.

## What the site reads

`GET` only, JSON, never cached. `CORS_ORIGIN` lists the sites allowed to read it.

| Endpoint | What |
| --- | --- |
| `/api/token` | Status, price, supply, burned, the pot, `nextPulseAt`, the rules, links |
| `/api/pulses` | The last 60 pulses, newest first (`/api/blasts` is the same) |
| `/api/trades` | The last 60 trades, newest first |
| `/api/chart?since=` | Price points and every pulse |
| `/health` | The engine's own state, for `npm run status` |

Price and status come from StonkFun's public API, with Jupiter's price as a second source. Trades come from Raydium's launch history while the coin is on its curve and from GeckoTerminal after it graduates. None of them needs a key.

## Settings

All in `.env.example`, with what each does. The ones that matter most:

| Variable | Default | What |
| --- | --- | --- |
| `ENGINE_SECRET_KEY` | none | The engine wallet's key. Must be the wallet that launches the coin. |
| `RPC_URL` | two public RPCs | Solana RPCs, comma separated. A private one lands transactions more reliably. |
| `LAUNCH_AFTER` | none | Turns the launch watch on. A date such as `2026-12-03T18:00:00Z`. |
| `TOKEN_MINT` | none | Skips the watch and starts on this coin. |
| `DRY_RUN` | `true` | `true` reads and quotes and sends nothing. |
| `INTERVAL_SEC` | `300` | How often a pulse runs. |
| `FEE_SHARE_PCT` | `50` | The pulse's share of the creator fees. |
| `MIN_BUY_SOL` | `0.01` | The smallest pulse. |
| `FEE_RESERVE_SOL` | `0.02` | SOL the engine never spends. |
| `SLIPPAGE_PCT` | `5` | How far the price may move under a buy. |

## What it depends on

- **StonkFun keeps paying.** The creator's share is sent by StonkFun's own wallet. If it stopped, or changed how it pays, the engine would see no fees and every pulse would wait. `/health` shows the fees seen so far.
- **The engine wallet launches only $PULSE.** The share is paid per creator, not per coin, so fees from any other coin that wallet launched would be pulsed into $PULSE too.
- **Raydium's trade API** for the buy, and an RPC for everything on chain. If either is down a pulse fails and its money waits for the next one.

## Deploying

The service runs on Railway from this folder (`railway.json`), with a volume mounted at `DATA_DIR` so its history survives deploys:

```
npm run deploy:engine      # from the repo root: type-checks, runs the tests, then `railway up`
```
