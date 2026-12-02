import '@fontsource-variable/inter';
import '@fontsource-variable/jetbrains-mono';
import '@fontsource/instrument-serif/400-italic.css';
import './styles/site.css';

import { config, isDemo } from './config';
import { createDemo } from './data/demo';
import { createLive } from './data/live';
import { createPrelaunch } from './data/prelaunch';
import { initChart } from './ui/chart';
import { initMotion } from './ui/motion';
import { initOcean } from './ui/ocean';
import { initView } from './ui/view';
import type { Source } from './types';

// Parts of the page that are not switched on yet are taken out before anything else runs.
document.querySelectorAll<HTMLElement>('[data-feature]').forEach((node) => {
  if (!config.features[node.dataset.feature ?? '']) node.remove();
});

initMotion();
initOcean(document.getElementById('ocean') as HTMLCanvasElement);
const chart = initChart();
const view = initView();

/** Reads the engine once to see whether the token has launched yet. Null if it can't be reached. */
async function engineStarted(): Promise<boolean | null> {
  try {
    const response = await fetch(`${config.apiBase}/api/token`, { signal: AbortSignal.timeout(6000) });
    const token = (await response.json()) as { started?: boolean };
    return token.started !== false;
  } catch {
    return null;
  }
}

/**
 * Before launch the engine answers `started: false`: the page shows the real,
 * empty pre-launch state and checks back every 15 seconds, reloading itself
 * into live data once the engine has found the token. An engine that can't be reached counts as
 * live, so the page shows "reconnecting". Simulated data is only for local
 * development without an engine (VITE_API_BASE empty).
 */
async function pickSource(): Promise<Source> {
  if (isDemo) return createDemo();
  if ((await engineStarted()) !== false) return createLive();
  window.setInterval(async () => {
    if ((await engineStarted()) === true) location.reload();
  }, 15_000);
  return createPrelaunch();
}

const source = await pickSource();

let chartRev = -1;
let chartPushedAt = 0;

source.subscribe((state, event) => {
  view.render(state);

  // The chart redraws on new data, and at least every 5s so "now" keeps moving.
  const nowMs = Date.now();
  if (state.rev.chart !== chartRev || nowMs - chartPushedAt > 5000) {
    chartRev = state.rev.chart;
    chartPushedAt = nowMs;
    chart.setData(state.chart.points, state.chart.pulses, (nowMs + state.clockOffsetMs) / 1000);
  }

  if (event.pulse) view.firePulse(event.pulse);
});

source.start();
view.tick(source.state);
window.setInterval(() => view.tick(source.state), 250);
