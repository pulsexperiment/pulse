/**
 * Everything on the page that shows engine data as text: the badge, the clock,
 * the ticker, the totals, the market line, the rules, the pulse log and links.
 */
import { config } from '../config';
import { ago, clock, compact, dateTime, interval, percent, quote, shortAddress, usd } from '../format';
import type { Pulse, State } from '../types';
import { $, el, isHttpUrl, setFigure, setText, toast } from './dom';

const FIRING_MS = 2800;
const TICKER_TRADES = 30;
const TICKER_PULSES = 8;
/** A Solana transaction signature: base58, 64 bytes. */
const TX_HASH = /^[1-9A-HJ-NP-Za-km-z]{64,88}$/;
const SYMBOL = `$${config.symbol}`;
const Q = config.quote;

export interface View {
  render(state: State): void;
  tick(state: State): void;
  /** Lights the countdown when a pulse finishes. */
  firePulse(pulse: Pulse): void;
}

export function initView(): View {
  const bigClock = $('big-clock');
  const clockFill = $('clock-fill');
  const stageLabel = $('stage-lbl');
  const stageDot = $('stage-dot');
  const badgeDot = $('badge-dot');
  const badgeText = $('badge-text');
  const ticker = $('ticker');
  const lane = $('lane');
  const logList = $('log-list');
  const burnFill = $('burn-fill');
  const chartEmpty = $('chart-empty');
  const caButton = $('ca');
  const caText = $('ca-text');

  let firingUntil = 0;
  let tickerKey = '';
  let logKey = '';
  let linkKey = '';
  let logMore: HTMLButtonElement | null = null;
  let contractAddress = '';

  /* Countdown */

  function tick(state: State): void {
    if (!state.ready) return;
    if (state.prelaunch) {
      bigClock.textContent = 'soon';
      bigClock.classList.remove('hot');
      clockFill.style.width = '0%';
      const launched = Boolean(state.tokenAddress);
      stageLabel.textContent = launched ? 'first pulse coming' : 'first pulse at launch';
      stageDot.className = 'dot amber';
      badgeDot.className = launched ? 'dot' : 'dot amber';
      badgeText.textContent = launched ? `live on ${config.launchpad}` : `launching soon on ${config.launchpad}`;
      return;
    }
    if (!state.demo && !state.armed) {
      // The token trades, the engine is not running pulses yet: no countdown to a pulse that will not fire.
      bigClock.textContent = 'soon';
      bigClock.classList.remove('hot');
      clockFill.style.width = '0%';
      stageLabel.textContent = state.pulsesRun > 0 ? 'pulses paused' : 'first pulse coming';
      stageDot.className = 'dot amber';
      badgeDot.className = state.stale ? 'dot amber' : 'dot';
      badgeText.textContent = state.stale ? 'reconnecting to the engine' : `live on ${config.launchpad}`;
      return;
    }
    const nowMs = Date.now();
    const remaining = state.nextPulseAt - (nowMs + state.clockOffsetMs) / 1000;
    const firing = nowMs < firingUntil;
    const text = clock(remaining);

    bigClock.textContent = firing ? 'BURN' : text;
    bigClock.classList.toggle('hot', firing || remaining <= 10);
    clockFill.style.width = `${Math.min(100, Math.max(0, (1 - remaining / state.rules.intervalSec) * 100))}%`;
    stageLabel.textContent = firing ? 'pulse fired' : state.stale ? 'reconnecting' : remaining <= 0 ? 'pulsing…' : 'next pulse in';
    stageDot.className = `dot${state.stale ? ' amber' : ''}`;

    badgeDot.className = `dot${state.demo || state.stale ? ' amber' : ''}`;
    badgeText.textContent = state.demo ? 'preview · simulated numbers' : state.stale ? 'reconnecting to the engine' : 'live · real burns';
  }

  /* Ticker: trades and pulses running along the top */

  function renderTicker(state: State, now: number): void {
    const key = `${state.rev.trades}:${state.rev.pulses}:${Math.floor(now / 30)}`;
    if (key === tickerKey) return;
    tickerKey = key;

    type Entry = { t: number; node: HTMLElement };
    const pulses: Entry[] = state.pulses
      .filter((pulse) => pulse.status === 'burned')
      .slice(0, TICKER_PULSES)
      .map((pulse) => ({
        t: pulse.t,
        node: el('span', 'item pulse', `pulse #${pulse.id} · ${quote(pulse.spent)} ${Q} → 🔥 ${compact(pulse.tokensBurned)} · ${ago(pulse.t, now)}`),
      }));
    const trades: Entry[] = state.trades.slice(0, TICKER_TRADES).map((trade) => {
      const node = el('span', `item ${trade.side}`, `${trade.side === 'buy' ? '🟢 buy' : '🔴 sell'} `);
      node.append(el('span', 'mono', shortAddress(trade.wallet)), ` ${quote(trade.quote)} ${Q} · ${ago(trade.t, now)}`);
      return { t: trade.t, node };
    });
    const entries = [...pulses, ...trades].sort((a, b) => b.t - a.t).slice(0, TICKER_TRADES);

    ticker.hidden = entries.length === 0;
    if (!entries.length) return;
    // Two copies side by side so the lane loops without a gap.
    lane.replaceChildren(...entries.map((e) => e.node), ...entries.map((e) => e.node.cloneNode(true)));
  }

  /* Pulse log */

  function proofLinks(state: State, pulse: Pulse): Node[] {
    const txs: Array<[string, string | null]> = [
      ['claim', pulse.claimTx],
      ['buy', pulse.buyTx],
      ['burn', pulse.burnTx],
    ];
    const nodes: Node[] = [];
    for (const [label, hash] of txs) {
      if (!hash || !TX_HASH.test(hash) || !isHttpUrl(state.links.tx)) continue;
      const link = el('a', '', `${label} ↗`);
      link.href = `${state.links.tx}${hash}`;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      if (nodes.length) nodes.push(document.createTextNode(' · '));
      nodes.push(link);
    }
    return nodes;
  }

  function renderLog(state: State): void {
    const key = `${state.rev.pulses}:${state.pulses[0]?.id ?? ''}:${state.pulses.length}:${state.burns.length}:${state.burns[0]?.tx ?? ''}:${state.armed}`;
    if (key === logKey) return;
    logKey = key;

    if (!state.pulses.length && !state.burns.length) {
      logList.replaceChildren(
        el(
          'p',
          'empty-note',
          state.prelaunch
            ? `No pulses yet. The first one fires ${interval(state.rules.intervalSec)} after launch.`
            : state.armed
              ? 'No pulses yet. The first one fires when the clock hits zero.'
              : 'No pulses yet. The first one is coming.',
        ),
      );
      logMore?.remove();
      logMore = null;
      return;
    }

    // Burns by the project's own wallets outside the pulses, read from the chain by the engine.
    const devRows = state.burns.map((burn) => {
      const row = el('div', 'round dev');
      const id = el('div', 'n', 'Dev burn');
      id.append(el('small', '', dateTime(burn.t)));
      const who = el('div', 'who');
      who.append(
        'The dev wallet ',
        burn.how === 'burn' ? 'burned ' : 'sent ',
        el('span', '', `${compact(burn.tokens)} ${SYMBOL}`),
        burn.how === 'burn' ? '.' : ' to the dead address.',
      );
      if (TX_HASH.test(burn.tx) && isHttpUrl(state.links.tx)) {
        const link = el('a', '', 'burn ↗');
        link.href = `${state.links.tx}${burn.tx}`;
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        who.append(el('br'), link);
      }
      const amt = el('div', 'amt paid', `🔥 ${compact(burn.tokens)}`);
      row.append(id, who, amt);
      return { t: burn.t, row };
    });

    const pulseRows = state.pulses.map((pulse) => {
      const row = el('div', 'round');
      const id = el('div', 'n', `Pulse #${pulse.id}`);
      id.append(el('small', '', dateTime(pulse.t)));

      const who = el('div', 'who');
      const amt = el('div', 'amt');
      if (pulse.status === 'burned') {
        who.append(el('span', '', `${quote(pulse.spent)} ${Q}`), ' into the chart, burned ', el('span', '', `${compact(pulse.tokensBurned)} ${SYMBOL}`));
        const links = proofLinks(state, pulse);
        if (links.length) who.append(el('br'), ...links);
        amt.classList.add('paid');
        amt.textContent = `🔥 ${compact(pulse.tokensBurned)}`;
        if (state.usdPerQuote) amt.append(el('small', '', usd(pulse.spent * state.usdPerQuote)));
      } else if (pulse.status === 'failed') {
        who.textContent = 'Did not go through. It is retried on the next pulse.';
        amt.classList.add('dry');
        amt.textContent = 'failed';
      } else {
        // The engine explains a wait that is not about the amount: the wallet is down to its reserve, or a transaction is still on its way.
        const explained = (pulse.reason === 'gas-reserve' || pulse.reason === 'in-flight') && pulse.note;
        who.textContent = explained
          ? (pulse.note as string)
          : pulse.pot < 0.00005
            ? 'No fees came in, so there was nothing to buy.'
            : `${quote(pulse.pot)} ${Q} is under the ${quote(state.rules.minBuy)} ${Q} minimum, so it waits for the next pulse.`;
        amt.classList.add('dry');
        amt.textContent = 'rolled';
      }
      row.append(id, who, amt);
      return { t: pulse.t, row };
    });
    const rows = [...pulseRows, ...devRows].sort((a, b) => b.t - a.t).map((entry) => entry.row);
    if (!state.pulses.length) {
      rows.unshift(
        el(
          'p',
          'empty-note',
          state.armed
            ? 'No pulses yet. The first one fires when the clock hits zero. Burns so far:'
            : 'No pulses yet. The first one is coming. Burns so far:',
        ),
      );
    }
    logList.replaceChildren(...rows);

    if (rows.length > 12 && !logMore) {
      logMore = el('button', 'pill ghost log-more');
      logMore.type = 'button';
      logMore.addEventListener('click', () => {
        const open = logList.classList.toggle('is-open');
        if (logMore) logMore.textContent = open ? 'Show fewer' : `Show all ${logList.children.length} rows`;
      });
      logList.after(logMore);
    }
    if (logMore && !logList.classList.contains('is-open')) logMore.textContent = `Show all ${rows.length} rows`;
  }

  /* Links: anything without a destination yet explains itself instead of going nowhere */

  function setLink(name: string, url: string, pending: string, hideWhenEmpty = false): void {
    const ready = isHttpUrl(url);
    document.querySelectorAll<HTMLAnchorElement>(`[data-link="${name}"]`).forEach((link) => {
      link.hidden = hideWhenEmpty && !ready;
      if (ready) {
        link.href = url;
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        link.removeAttribute('aria-disabled');
        link.removeAttribute('role');
        link.removeAttribute('tabindex');
        delete link.dataset.pending;
      } else {
        link.removeAttribute('href');
        link.removeAttribute('target');
        link.setAttribute('aria-disabled', 'true');
        link.setAttribute('role', 'link');
        link.tabIndex = 0;
        link.dataset.pending = pending;
      }
    });
  }

  function renderLinks(state: State): void {
    const key = JSON.stringify([state.links, state.tokenAddress, state.engineWallet]);
    if (key === linkKey) return;
    linkKey = key;

    const pad = config.links.pad;
    setLink('buy', state.links.buy, `${SYMBOL} is not live yet. This button opens ${config.launchpad} at launch.`);
    setLink('venue', config.links.venue, '');
    setLink('x', config.links.x, '', true);
    setLink('code', config.links.code, '', true);
    // A sentence that only makes sense with its link stays out until the link exists.
    document.querySelectorAll<HTMLElement>('[data-when-link="code"]').forEach((note) => {
      note.hidden = !isHttpUrl(config.links.code);
    });
    setLink('pad', pad, `The pad opens after ${SYMBOL} launches.`);
    setLink('pad-coins', pad ? `${pad}/#coins` : '', `The pad opens after ${SYMBOL} launches.`);
    setLink('explorer', state.links.explorerToken, `The explorer link appears once ${SYMBOL} has a contract address.`);
    setLink('wallet', state.links.explorerWallet, 'The engine wallet is published at launch.');

    contractAddress = state.tokenAddress;
    caText.textContent = contractAddress ? shortAddress(contractAddress) : 'soon';
    caButton.setAttribute(
      'aria-label',
      contractAddress ? `Copy the contract address ${contractAddress}` : 'Contract address, posted at launch',
    );
    setText('wallet', state.engineWallet ? shortAddress(state.engineWallet) : 'set at launch');
    setText('wallet-full', state.engineWallet || 'set at launch');
  }

  const explainPending = (event: Event): void => {
    const link = (event.target as Element).closest<HTMLElement>('[data-link][aria-disabled="true"]');
    if (!link) return;
    if (event instanceof KeyboardEvent && event.key !== 'Enter' && event.key !== ' ') return;
    event.preventDefault();
    if (link.dataset.pending) toast(link.dataset.pending);
  };
  document.addEventListener('click', explainPending);
  document.addEventListener('keydown', explainPending);

  caButton.addEventListener('click', () => {
    if (!contractAddress) {
      toast('The contract address is posted here at launch.');
      return;
    }
    navigator.clipboard.writeText(contractAddress).then(
      () => {
        caText.textContent = 'copied';
        window.setTimeout(() => (caText.textContent = shortAddress(contractAddress)), 1200);
      },
      () => toast(contractAddress),
    );
  });

  /* Everything else */

  function render(state: State): void {
    if (!state.ready) return;
    const now = (Date.now() + state.clockOffsetMs) / 1000;
    const last = state.lastPulse;

    setText('pot', quote(state.potEscrow + state.potAccruing));
    setText(
      'last-big',
      !last ? 'none yet' : last.status === 'burned' ? `🔥 ${compact(last.tokensBurned)}` : last.status === 'failed' ? 'failed' : 'rolled over',
    );
    setText(
      'last-sub',
      !last
        ? state.prelaunch
          ? 'first pulse at launch'
          : 'last pulse'
        : last.status === 'burned'
          ? `last pulse · ${quote(last.spent)} ${Q} · ${ago(last.t, now)}`
          : `last pulse · ${ago(last.t, now)}`,
    );

    // Everything gone for good, as the engine reads it from the chain: what left the supply and what sits at the dead address.
    const supply0 = state.supply0 || 1_000_000_000;
    const burnedAll = state.burned;
    const burnedAllPct = burnedAll / supply0;
    const devBurned = state.burns.reduce((sum, burn) => sum + burn.tokens, 0);
    setFigure('burned', compact(burnedAll));
    setText('burned-pct', percent(burnedAllPct, 3));
    setText('spent', quote(state.totalSpent));
    setText('spent-usd', state.usdPerQuote ? usd(state.totalSpent * state.usdPerQuote) : '');
    setText('runs', state.pulsesRun.toLocaleString('en-US'));

    const market = !state.prelaunch && state.priceUsd > 0;
    setText('mcap', market ? usd(state.mcapUsd) : '–');
    setText('price', market ? usd(state.priceUsd) : '–');
    setText('real-mcap', market ? usd(state.realMcapUsd) : '–');
    setText('quote-usd', state.usdPerQuote ? usd(state.usdPerQuote) : '–');
    setText('updated', market ? ago(state.marketUpdatedAt, now) : 'at launch');
    chartEmpty.hidden = state.chart.points.length > 0;

    setText('escrow', quote(state.potEscrow));
    setText('escrow-usd', state.potEscrow > 0 && state.usdPerQuote ? ` (${usd(state.potEscrow * state.usdPerQuote)})` : '');
    setText('accruing', quote(state.potAccruing));
    setText('est', compact(state.potEstTokens));
    setText('supply', compact(state.supply));
    setText('supply0', compact(state.supply0));
    setText(
      'venue',
      state.graduated ? 'buys via its Raydium pool' : `${config.launchpad} curve, ${percent(state.curveProgress, 0)} filled`,
    );
    burnFill.style.width = `${Math.max(0, Math.min(100, burnedAllPct * 100))}%`;
    const onChain = `${Math.round(burnedAll).toLocaleString('en-US')} ${SYMBOL} burned on chain (${percent(burnedAllPct, 3)} of ${compact(supply0)})`;
    const acrossPulses = `${state.pulsesRun.toLocaleString('en-US')} ${state.pulsesRun === 1 ? 'pulse' : 'pulses'}`;
    setText(
      'burn-line',
      state.prelaunch
        ? 'Burns start with the first pulse after launch.'
        : devBurned > 0
          ? `${onChain}: ${compact(state.totalBurned)} by ${acrossPulses}, ${compact(devBurned)} by the dev wallet.`
          : `${onChain}: ${compact(state.totalBurned)} by ${acrossPulses}.`,
    );

    setText('interval', interval(state.rules.intervalSec));
    setText('min-buy', quote(state.rules.minBuy));
    setText('gas', quote(state.rules.gasReserve));
    setText('slip', String(state.rules.slippagePct));

    renderTicker(state, now);
    renderLog(state);
    renderLinks(state);
  }

  return {
    render,
    tick,
    firePulse(pulse) {
      if (pulse.status === 'burned') firingUntil = Date.now() + FIRING_MS;
    },
  };
}
