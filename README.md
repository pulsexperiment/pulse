# PULSE

The site for $PULSE on Montra (Elysium). Every 5 minutes, 50% of the creator fees become one buy into the chart, and what that buy returned is burned. The page shows the clock, the pot, the trades, the totals, the price chart with every pulse marked, the rules, the launchpad split and the pulse log.

Static site: Vite and TypeScript, no framework, fonts bundled.

In this repo:

- the site (this folder)
- [engine/](engine/README.md): the service that claims the fees, buys, burns and serves the numbers. It finds the launch on chain and starts by itself.

## Run it

```
npm install
npm run dev        # http://localhost:5173
npm run build      # type-checks, then writes dist/
npm run preview    # serves dist/
```

Add `?fast` to the URL in preview mode to run the simulated clock every 20 seconds instead of every 5 minutes.

## Deploy

```
npm run deploy:site      # builds, then publishes to Cloudflare Pages (experimentalpulse.fun)
npm run deploy:engine    # type-checks, runs the tests, then publishes the engine to Railway
npm run deploy           # both
npm run status           # where the running engine stands
```

Both need their CLI logged in once: `npx wrangler login` and `railway login`. The engine's settings, including its key, live in Railway's variables and are not touched by a deploy.

## Preview mode and live mode

With no `VITE_API_BASE` set, the page runs on a simulated engine (`src/data/demo.ts`). It follows the real rules, moves every panel, and labels itself as simulated in a strip at the top. It is also marked `noindex`.

Set `VITE_API_BASE` and the page reads a real engine instead (`src/data/live.ts`). Nothing else changes.

## Switching parts of the page on

The launch is gradual, so some parts of the page start hidden. Anything marked data-feature in index.html stays out of the page until its switch is on:

| Variable | Shows |
| --- | --- |
| VITE_SHOW_LAUNCHPAD=true | The Launchpad section, its menu link and the Launch your own button |

Set the variable in .env, then rebuild and redeploy.

## The chart

The price chart is TradingView Lightweight Charts (Apache-2.0; the small TradingView logo on the chart is its required attribution). Trades are grouped into 1m, 5m, 15m or 1h candles in src/ui/chart.ts, with volume bars and an arrow under every candle that holds one of our buys.

## Going live

Set these on the host (or in `.env` locally). All of them are listed in `.env.example`.

| Variable | What it does |
| --- | --- |
| `VITE_API_BASE` | Engine API, no trailing slash. Switches the page from simulated to live. |
| `VITE_TOKEN_ADDRESS` | $PULSE contract. Shown in the hero, copied on click. |
| `VITE_ENGINE_WALLET` | Wallet that signs every claim, buy and burn. |
| `VITE_BUY_URL` | Where "Buy $PULSE" goes: the token's page on Montra. |
| `VITE_PAD_URL` | The launchpad app, for "Launch a coin" and "See the coins". |
| `VITE_X_URL` | X account. The X buttons stay hidden until this is set. |
| `VITE_CODE_URL` | The public repository. The GitHub links stay hidden until this is set. |

Until a link has a destination, its button stays on the page and explains itself when clicked instead of going nowhere.

The engine also reports the token address, the wallet and the explorer links, and those win over the variables when present.

## The engine

The engine that claims, buys, burns and serves these numbers lives in [engine/](engine/README.md). To run the site against a local engine: start it (`cd engine && npm start`), then `npm run dev -- --mode engine`; the dev server forwards `/api` to it using `.env.engine`.

## What the engine has to serve

Four JSON endpoints under `VITE_API_BASE`. The engine must allow this site's origin (CORS).

| Endpoint | Used for |
| --- | --- |
| `/api/token` | Status, market numbers, the pot, `nextPulseAt`, the rules, links |
| `/api/pulses` | The last pulses, newest first. Falls back to `/api/blasts`. |
| `/api/trades` | Recent trades, newest first |
| `/api/chart` | `points` (`t`, `c` in USD) and every pulse. Accepts `?since=<unix seconds>`. |

Field names are read leniently, so an engine that still uses the original names (`nextBlastAt`, `blastsRun`, `spentEth`, `potEth`, `unsweptEth`, ...) works without being renamed. The neutral names (`nextPulseAt`, `pulsesRun`, `spent`, `pot`, `accruing`, ...) work too. Amounts are in the quote asset, which on Elysium is HYPE.

To develop against a remote engine that does not allow localhost, set `DEV_API_PROXY` to the engine's URL and `VITE_API_BASE=http://localhost:5173`. The dev server then forwards `/api`.

## Defaults to check before launch

The pulse runs every 5 minutes with 50% of the creator fees. Both are set in `src/config.ts` (`intervalSec`, `sharePct`) and are also written into the page copy in `index.html` and the share card in `scripts/og.mjs`, so change all three together.

`src/config.ts` also holds the engine defaults shown in "The rules" while the page is in preview: smallest pulse `0.05 HYPE`, gas reserve `0.1 HYPE`, slippage `5%`. They are placeholders. In live mode the engine's own values replace them.

The explorer defaults to `https://elysium.kinetiq.xyz` with `/address/<hash>` and `/tx/<hash>` paths. Override with `VITE_EXPLORER_URL` if the engine does not send its own links.

## Layout

```
index.html              markup and copy
src/config.ts           brand, chain, links, engine defaults
src/data/demo.ts        simulated engine (preview mode)
src/data/live.ts        engine API reader (live mode)
src/ui/hero.ts          starfield, horizon heart trace, reflection
src/ui/chart.ts         price chart with pulse bars
src/ui/how.ts           the four-step walkthrough
src/ui/view.ts          clock, feed, totals, rules, log, links
src/styles/base.css     palette and shared pieces
src/styles/sections.css one block per section
scripts/og.mjs          regenerates public/og.png
```

The palette lives in the `:root` block of `src/styles/base.css`. The canvases read the accent from there, so changing `--accent` and `--accent-rgb` recolours the whole page.

## Deploy

Live at https://experimentalpulse.fun (Cloudflare Pages project `pulse-elysium`, also at https://pulse-elysium.pages.dev)

The project uses direct upload, so the site is built on this machine and the files are sent up:

```
npm run build
wrangler pages deploy dist --project-name pulse-elysium --branch main
```

Because the build runs locally, the variables for going live go in a local `.env` file (see `.env.example`), not in the Cloudflare dashboard. `.env.production` holds the public site address used for the share image.

`public/_headers` sets caching on Cloudflare. `vercel.json` and `netlify.toml` are also included, so the same build runs on Vercel or Netlify without setup.
