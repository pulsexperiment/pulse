# PULSE engine

The service behind https://experimentalpulse.fun. Every 5 minutes it claims the $PULSE creator fees on Montra, sends half to the dev wallet, buys $PULSE with the other half and burns what it bought. It also indexes the pool's trades and serves the numbers the site reads.

Node 22.18 or newer, TypeScript run directly by Node (no build step), [viem](https://viem.sh) for the chain.

```
cd engine
npm install
cp .env.example .env
npm start                # dry run by default
npm test                 # the pulse math, launch detection, sending decisions, API shapes
npm run check            # type-check
npm run status           # where the running engine stands
npm run golive -- 0x…    # fallback: point the Railway engine at a token by hand
npm run forktest         # real pulses on a local fork of Elysium (see below)
```

## Testing a real pulse without real money

`npm run forktest` runs the whole live path against Montra's real contracts on a local fork of Elysium, with a throwaway key: it hands a pool's creator fees to that key, makes a trade to produce fees, and lets the engine claim, buy and burn. It checks the amounts, that the supply fell by what was burned, that $PULSE the wallet already held is untouched, that the dev share ends up where it should, and that a pulse with no fees sends nothing.

```
cd engine/fork && npm install && npm run node     # the fork, leave it running
cd engine && FORK_TOKEN=0x… FORK_START_BLOCK=… npm run forktest     # in another terminal
```

`FORK_TOKEN` is any token launched on Montra and `FORK_START_BLOCK` the block it launched in. The fork scripts use that token's pool as their fixture.

For a full rehearsal with the site, keep the fork busy and run the engine against it with a short interval:

```
FORK_TOKEN=0x… FORK_START_BLOCK=… npm run forkplay -- ./play.key   # hands the fixture pool's fees to a throwaway wallet, then trades every 20 s
TOKEN_ADDRESS=0x… START_BLOCK=… \
  RPC_URL=http://127.0.0.1:8545 SEND_RPC_URL=http://127.0.0.1:8545 SEND_FALLBACK_RPC_URL= \
  ENGINE_PRIVATE_KEY=$(cat ./play.key) DRY_RUN=false INTERVAL_SEC=30 npm start
```

Then `npm run dev -- --mode engine` in the repo root shows the site on those pulses. A fork adds a second to its clock for every transaction, so after a few hundred pulses its time runs ahead of the real one; the engine sets its deadlines from the chain's clock, so that does not matter.

The fork sends to itself, so the one thing it does not cover is Montra's RPC carrying a transaction to Elysium. `SEND_TEST=true` covers that on the real chain.

### Rehearsing the launch as the real wallet

Two more scripts act as a real wallet on the fork, with no key. They need the fork at Elysium's current rules and at a recent block, so the wallet is on the fork what it is on the chain. That matters for a wallet an app has turned into a delegated smart account, which runs the app's code whenever it receives HYPE.

```sh
cd engine/fork && FORK_HARDFORK=prague FORK_FROM=https://rpc.elysium.kinetiq.xyz FORK_BLOCK=<a recent block> npm run node -- --port 8546
cd engine && FORK_URL=http://127.0.0.1:8546 FORK_WALLET=0x… FORK_TOKEN=0x… FORK_START_BLOCK=… npm run forkwallet   # claim, buy and burn as the wallet
cd engine && FORK_URL=http://127.0.0.1:8546 FORK_WALLET=0x… FORK_CONFIG_ID=22 npm run forklaunch     # the launch itself, then a pulse
```

`forklaunch` launches PULSE through Montra's factory as the wallet, checks the engine's watcher finds it and would be armed, waits out the anti-snipe fee, and runs a pulse's three calls on the new token. `FORK_CONFIG_ID` is the row of Montra's menu: 22 was the 3% fee with a 60 second anti-snipe window on 2 Dec 2026. Without it the script reads the first sixty rows, which is slow through a fork.

## Before the token exists

With no `TOKEN_ADDRESS` the engine serves the same API paths answering `started: false`, so the site shows its pre-launch state.

With `LAUNCH_AFTER_BLOCK` set it also watches Montra's factory for the launch (`src/launch.ts`) and starts on the token the moment it is on chain. A launch counts only when:

- a trusted wallet created it: `LAUNCH_CREATORS`, or `DEV_WALLET` if that is not set. The creator is part of Montra's `TokenLaunched` event, so nobody else can fake a match.
- it is in a block after `LAUNCH_AFTER_BLOCK`, so an earlier launch from the same wallet is never picked up again
- it is paired with HYPE and its ticker is `LAUNCH_SYMBOL` (default `PULSE`)

The match is saved in `DATA_DIR/launch.json`, so a restart goes straight back to it. Raising `LAUNCH_AFTER_BLOCK` past it discards it.

With `SEND_TEST=true`, once the engine wallet has its key and some HYPE, the engine sends itself 0 HYPE, once, to prove the wallet can get a transaction onto Elysium. `/health` reports how it went.

## What a pulse does

On round times (12:00, 12:05, 12:10, ...):

1. Read the creator fees waiting on Montra.
2. If the pulse's share of them (`FEE_SHARE_PCT`, 50%), plus anything left over from before, is under `MIN_BUY_HYPE`, do nothing: the fees wait on Montra for the next pulse.
3. Otherwise claim all of them to the engine wallet.
4. Forward the other share to `DEV_WALLET`, once it reaches `DEV_FORWARD_MIN_HYPE`. With no dev wallet set, it stays in the engine wallet and is forwarded once one is set. If `DEV_WALLET` is the engine's own wallet, nothing is sent: the share is already there, and a pulse never spends it.
5. Buy $PULSE with the pulse's share through Montra's router, with the `SLIPPAGE_PCT` limit.
6. Burn what the buy returned (`burn()` on the token, so the total supply goes down). The engine burns only what its pulses bought: any other $PULSE in the wallet, such as the dev's own buy, is never touched.

`GAS_RESERVE_HYPE` is never spent by the pulse or the dev forward.

**Armed.** Real pulses run only while the engine has its key, Montra pays the pool's creator fees to that wallet (`recipientOf` on the hook), and the wallet holds at least `MIN_GAS_HYPE`. Until then the clock keeps ticking and nothing is recorded, so the site never shows a pulse that did not happen. `/health` says `armed` and, if not, the `blocker`: `no-key`, `not-fee-recipient` or `no-gas`.

**Launch fee.** Right after a launch with an anti-snipe fee, a buy pays up to 99%. The pulse waits, and its fees stay on Montra, while the fee on buys (`currentBuyFeeRate` on the hook) is above `MAX_BUY_FEE_PCT`.

**Ledger.** The engine keeps a small ledger (pulse money claimed but not yet spent, dev money not yet forwarded) and saves it after every step. If a pulse fails halfway, the next one picks up where it stopped. A failed burn is retried: the ledger remembers how much the pulses bought and have not burned yet.

In a dry run (`DRY_RUN=true`) nothing is sent: the fees come from the chain and the buy amount from Montra's quote. Dry pulses are recorded like real ones, so use a dry run for testing only, never on the engine the public site reads.

## Sending transactions

Elysium's sequencer takes transactions from only a few parties, so an ordinary RPC may not get one through. The engine sends through Montra's RPC (`SEND_RPC_URL`, https://rpc.montramarkets.xyz), which forwards them, sometimes through Elysium's inbox on HyperEVM where a transaction waits about 30 seconds and now and then minutes. See https://montramarkets.xyz/docs/rpc.

`src/sender.ts` therefore:

- signs locally and sends the signed bytes, so the hash is known even when the RPC's answer is lost
- sends one transaction at a time and waits until it has landed, was dropped, or 12 minutes pass
- offers twice the base fee, as Montra's docs ask; only the base fee is charged
- waits and retries when the RPC says it is busy or a limit is reached
- falls back to `SEND_FALLBACK_RPC_URL` only when Montra's RPC did not take the transaction

A transaction that was sent and not seen to land in time is written to the ledger (`inFlight`). The next pulse settles it first, from its receipt, and sends nothing until it has: no money is counted or sent twice.

## Burns outside the pulses

When the token's creator, `DEV_WALLET` or a wallet in `DEV_BURN_WALLETS` burns $PULSE or sends it to `0x…dEaD`, the engine reads that from the token's `Transfer` events (`src/burns.ts`) and the site lists it next to the pulses with its transaction. The engine wallet is watched too, since it can be the dev wallet; a pulse's own burn is told apart by its transaction. `burned` in the API is what left the supply plus what sits at the dead address.

## Settings

All in `.env.example`. The main ones:

| Variable | Default | What it does |
| --- | --- | --- |
| `TOKEN_ADDRESS` | | The $PULSE contract. Leave empty to wait for the launch. |
| `LAUNCH_AFTER_BLOCK` | | Turns the launch watch on: only launches after this block count. |
| `LAUNCH_CREATORS` | `DEV_WALLET` | Wallets whose launch is trusted, comma separated. |
| `LAUNCH_SYMBOL` | `PULSE` | The ticker to wait for. |
| `DRY_RUN` | `true` | `false`: pulses are real once the engine is armed. |
| `ENGINE_PRIVATE_KEY` | | Key of the engine wallet, which must be the pool's fee recipient. Set it on the host only. |
| `DEV_WALLET` | | Gets the share that is not pulsed. |
| `FEE_SHARE_PCT` | `50` | Share of the claimed fees that goes into the pulse. |
| `INTERVAL_SEC` | `300` | Time between pulses. |
| `MIN_BUY_HYPE` | `0.05` | Smallest pulse. Below it the fees wait. |
| `GAS_RESERVE_HYPE` | `0.1` | HYPE always left in the wallet for gas. |
| `SLIPPAGE_PCT` | `5` | Worst accepted price move on the buy. |
| `MAX_BUY_FEE_PCT` | `10` | A pulse waits while Montra charges buys more than this. |
| `RPC_URL` | Montra's RPC, then Elysium's | Where the engine reads. Several, comma separated, in order. |
| `SEND_RPC_URL` | Montra's RPC | Where transactions are sent. |
| `SEND_TEST` | off | `true`: the one-time 0 HYPE self-send. |
| `DATA_DIR` | `./data` | Where history is kept. Mount a volume here on Railway. |
| `CORS_ORIGIN` | `*` | Sites allowed to read the API. |

## API

Read-only JSON, never cached, CORS per `CORS_ORIGIN`.

| Path | What |
| --- | --- |
| `/api/token` | Market numbers, supply and burns, the pot, the next pulse time, `armed`, burns outside the pulses, the rules, links |
| `/api/pulses` | The last 60 pulses, newest first (`/api/blasts` is the same) |
| `/api/trades` | The last 60 trades, newest first, with `engine: true` on the engine's own buys |
| `/api/chart?since=<unix>` | Price points (USD) and the burned pulses, after `since` |
| `/health` | Before launch: what it is watching for, the engine wallet, the send test. After: `armed`, `blocker`, the wallet's gas, the fees waiting, the last send. |

The fee split is not in the API. The site states it in words.

## Deploy on Railway

1. New service from the GitHub repo, with **root directory** `engine`. `railway.json` sets the start command and the `/health` check.
2. Add a **volume** mounted at `/data` and set `DATA_DIR=/data`.
3. Set `DEV_WALLET`, `CORS_ORIGIN`, `LAUNCH_AFTER_BLOCK` (the chain's height now), `DRY_RUN=false` and `SEND_TEST=true`.
4. Generate a public domain for the service and use it as the site's `VITE_API_BASE`.
5. Add `ENGINE_PRIVATE_KEY` yourself, in Railway's variables.

## How it reads Montra

The engine reads Montra's contract addresses from its registry (`0xF1E2FA75422F889e565F3142bdbf60B28dce2aa7` on Elysium, chain 99901). The function and event signatures are from Montra's docs (https://montramarkets.xyz/docs/reference):

- factory `TokenLaunched` event: the token's creator, pool id and fee recipient
- hook `poolKey`, `recipientOf`, `currentBuyFeeRate`, `claim(poolId, to)` and its `CreatorFeesClaimed` event: claim works only for the fee recipient
- lens `creatorClaimable(hook, poolId)`: the creator fees waiting
- router `quoteExactIn` and `swapExactIn((key, zeroForOne, amountIn, minAmountOut, recipient, deadline))`, paid in native HYPE with `msg.value` equal to `amountIn`
- Uniswap v4 PoolManager `Swap` events: trades and prices
- the token's `burn(uint256)` and `Transfer` events

Claim, quote, buy and burn were each simulated against mainnet before launch: claim succeeds for the fee recipient and is refused for anyone else, the buy and the burn go through.

Not used yet: Montra's fee splitter, which could split the fees between the engine and the dev wallet on chain instead.
