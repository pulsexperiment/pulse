/**
 * The price chart: candles and volume drawn by TradingView's Lightweight
 * Charts, so it reads like a real trading chart. Our buy-and-burn candles get
 * an arrow under them and an outline.
 *
 * Trades arrive as single price points; they are grouped here into candles of
 * the chosen length. Each candle opens where the previous one closed, and
 * minutes with no trades are skipped, the way trading terminals do it.
 */
import {
  CandlestickSeries,
  ColorType,
  CrosshairMode,
  HistogramSeries,
  LineStyle,
  TickMarkType,
  createChart,
  createSeriesMarkers,
  type CandlestickData,
  type HistogramData,
  type MouseEventParams,
  type SeriesMarker,
  type Time,
  type UTCTimestamp,
} from 'lightweight-charts';
import { config } from '../config';
import { compact, quote, usd } from '../format';
import type { ChartPoint, ChartPulse } from '../types';
import { $, el } from './dom';

interface Bar {
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
  /** SOL traded in the candle. */
  volume: number;
  ours: ChartPulse[];
}

const UP = '#39d6a3';
const DOWN = '#fb7185';
const UP_VOLUME = 'rgba(57, 214, 163, 0.24)';
const DOWN_VOLUME = 'rgba(251, 113, 133, 0.24)';
const GRID = 'rgba(164, 197, 207, 0.07)';
const AXIS = 'rgba(164, 197, 207, 0.16)';
const TEXT = '#86a0a8';
/** Candles shown when the chart first opens or the candle length changes. */
const START_BARS = 90;

const clockFmt = new Intl.DateTimeFormat('en-US', { hour: '2-digit', minute: '2-digit', hour12: false });
const dayFmt = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric' });
const monthFmt = new Intl.DateTimeFormat('en-US', { month: 'short' });
const fullFmt = new Intl.DateTimeFormat('en-US', {
  month: 'short',
  day: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
});

const toDate = (time: Time): Date => new Date((time as number) * 1000);

/** Groups price points into candles of `step` seconds. */
export function buildBars(points: ChartPoint[], pulses: ChartPulse[], step: number, volumes: number[]): Bar[] {
  const bars: Bar[] = [];
  let bar: Bar | null = null;
  let prevClose: number | null = null;
  let lastT = -Infinity;

  points.forEach((p, i) => {
    // The chart needs candles in time order; a point stamped a moment early joins the current candle.
    lastT = Math.max(lastT, p.t);
    const time = Math.floor(lastT / step) * step;
    if (!bar || bar.time !== time) {
      const open: number = prevClose ?? p.c;
      bar = { time, open, high: Math.max(open, p.c), low: Math.min(open, p.c), close: p.c, volume: 0, ours: [] };
      bars.push(bar);
    }
    bar.high = Math.max(bar.high, p.c);
    bar.low = Math.min(bar.low, p.c);
    bar.close = p.c;
    bar.volume += volumes[i] ?? 0;
    prevClose = p.c;
  });

  // Our buys land in the candle that holds their time.
  let index = 0;
  for (const pulse of pulses) {
    const time = Math.floor(pulse.t / step) * step;
    while (index < bars.length && bars[index].time < time) index += 1;
    if (index < bars.length && bars[index].time === time) bars[index].ours.push(pulse);
  }
  return bars;
}

export interface Chart {
  setData(points: ChartPoint[], pulses: ChartPulse[], now: number): void;
}

export function initChart(): Chart {
  const host = $('chart');
  const legend = $('chart-legend');
  const intervals = $('ranges');
  const accentColor = getComputedStyle(document.documentElement).getPropertyValue('--accent').trim() || '#8fc4d6';

  const chart = createChart(host, {
    autoSize: true,
    layout: {
      background: { type: ColorType.Solid, color: 'transparent' },
      textColor: TEXT,
      fontFamily: '"JetBrains Mono Variable", ui-monospace, monospace',
      fontSize: 11,
      attributionLogo: true,
    },
    grid: { vertLines: { color: GRID }, horzLines: { color: GRID } },
    rightPriceScale: { borderColor: AXIS, scaleMargins: { top: 0.14, bottom: 0.24 } },
    timeScale: {
      borderColor: AXIS,
      timeVisible: true,
      secondsVisible: false,
      rightOffset: 5,
      barSpacing: 9,
      minBarSpacing: 2,
      // Times on the viewer's own clock.
      tickMarkFormatter: (time: Time, type: TickMarkType) => {
        const date = toDate(time);
        if (type === TickMarkType.Year) return String(date.getFullYear());
        if (type === TickMarkType.Month) return monthFmt.format(date);
        if (type === TickMarkType.DayOfMonth) return dayFmt.format(date);
        return clockFmt.format(date);
      },
    },
    localization: {
      timeFormatter: (time: Time) => fullFmt.format(toDate(time)),
      priceFormatter: (price: number) => usd(price),
    },
    crosshair: {
      mode: CrosshairMode.Normal,
      vertLine: { color: 'rgba(164, 197, 207, 0.34)', style: LineStyle.Dashed, labelBackgroundColor: '#21404b' },
      horzLine: { color: 'rgba(164, 197, 207, 0.34)', style: LineStyle.Dashed, labelBackgroundColor: '#21404b' },
    },
    // The page scrolls with the wheel; the chart moves by dragging and zooms by pinch, axis drag or buttons.
    handleScroll: { mouseWheel: false, pressedMouseMove: true, horzTouchDrag: true, vertTouchDrag: false },
    handleScale: { mouseWheel: false, pinch: true, axisPressedMouseMove: true, axisDoubleClickReset: true },
  });

  const candles = chart.addSeries(CandlestickSeries, {
    upColor: UP,
    downColor: DOWN,
    borderUpColor: UP,
    borderDownColor: DOWN,
    wickUpColor: UP,
    wickDownColor: DOWN,
    borderVisible: true,
    priceLineColor: accentColor,
    priceFormat: { type: 'custom', formatter: (price: number) => usd(price), minMove: 1e-12 },
  });
  const volume = chart.addSeries(HistogramSeries, {
    priceScaleId: 'volume',
    priceFormat: { type: 'volume' },
    lastValueVisible: false,
    priceLineVisible: false,
  });
  chart.priceScale('volume').applyOptions({ scaleMargins: { top: 0.82, bottom: 0 }, visible: false });
  const markers = createSeriesMarkers(candles, []);

  let step = 60;
  let bars: Bar[] = [];
  let points: ChartPoint[] = [];
  let pulses: ChartPulse[] = [];
  let volumes: number[] = [];
  let barIndex = new Map<number, Bar>();

  const candleOf = (bar: Bar): CandlestickData<Time> => ({
    time: bar.time as UTCTimestamp,
    open: bar.open,
    high: bar.high,
    low: bar.low,
    close: bar.close,
    // Our candles keep their colour and get an accent outline.
    ...(bar.ours.length ? { borderColor: accentColor } : {}),
  });

  const volumeOf = (bar: Bar): HistogramData<Time> => ({
    time: bar.time as UTCTimestamp,
    value: bar.volume,
    color: bar.close >= bar.open ? UP_VOLUME : DOWN_VOLUME,
  });

  const markerList = (): SeriesMarker<Time>[] =>
    bars
      .filter((bar) => bar.ours.length)
      .map((bar) => ({ time: bar.time as UTCTimestamp, position: 'belowBar', color: accentColor, shape: 'arrowUp', size: 1 }));

  function showLegend(bar: Bar | null): void {
    if (!bar) {
      legend.replaceChildren();
      return;
    }
    const change = bar.open ? ((bar.close - bar.open) / bar.open) * 100 : 0;
    const tone = bar.close >= bar.open ? 'up' : 'down';
    const line = el('div');
    line.append(
      `${step >= 3600 ? `${step / 3600}h` : `${step / 60}m`}  O `,
      el('b', '', usd(bar.open)),
      ' H ',
      el('b', '', usd(bar.high)),
      ' L ',
      el('b', '', usd(bar.low)),
      ' C ',
      el('b', tone, usd(bar.close)),
      ' ',
      el('span', tone, `${change >= 0 ? '+' : ''}${change.toFixed(2)}%`),
      `  Vol ${quote(bar.volume)} ${config.quote}`,
    );
    const rows: HTMLElement[] = [line];
    if (bar.ours.length) {
      const spent = bar.ours.reduce((sum, p) => sum + p.spent, 0);
      const burned = bar.ours.reduce((sum, p) => sum + p.tokens, 0);
      rows.push(
        el('div', 'ours', `▲ Our buy: ${quote(spent)} ${config.quote} in, ${compact(burned)} $${config.symbol} burned`),
      );
    }
    legend.replaceChildren(...rows);
  }

  chart.subscribeCrosshairMove((param: MouseEventParams<Time>) => {
    const bar = param.time !== undefined ? barIndex.get(param.time as number) : undefined;
    showLegend(bar ?? bars[bars.length - 1] ?? null);
  });

  /** Rebuilds every candle: on first data, and when the candle length changes. */
  function rebuild(resetView: boolean): void {
    bars = buildBars(points, pulses, step, volumes);
    barIndex = new Map(bars.map((bar) => [bar.time, bar]));
    candles.setData(bars.map(candleOf));
    volume.setData(bars.map(volumeOf));
    markers.setMarkers(markerList());
    showLegend(bars[bars.length - 1] ?? null);
    if (resetView) {
      // As many candles as fit at a readable width, up to START_BARS.
      const fit = Math.max(30, Math.min(START_BARS, Math.floor(host.clientWidth / 9)));
      if (bars.length > fit) {
        chart.timeScale().setVisibleLogicalRange({ from: bars.length - fit, to: bars.length + 4 });
      } else {
        chart.timeScale().fitContent();
      }
    }
  }

  intervals.addEventListener('click', (event) => {
    const button = (event.target as Element).closest<HTMLButtonElement>('button[data-interval]');
    if (!button) return;
    step = Number(button.dataset.interval);
    intervals.querySelectorAll('button').forEach((b) => b.classList.toggle('is-on', b === button));
    rebuild(true);
  });

  const zoom = (factor: number): void => {
    const range = chart.timeScale().getVisibleLogicalRange();
    if (!range) return;
    // Zoom around the right edge, so the latest candle stays in view.
    const width = (range.to - range.from) * factor;
    chart.timeScale().setVisibleLogicalRange({ from: range.to - width, to: range.to });
  };
  $('zoom-in').addEventListener('click', () => zoom(0.66));
  $('zoom-out').addEventListener('click', () => zoom(1.5));

  return {
    setData(nextPoints, nextPulses) {
      const first = bars.length === 0;
      const appended =
        !first &&
        nextPoints.length >= points.length &&
        nextPoints[0]?.t === points[0]?.t &&
        nextPulses.length >= pulses.length;
      points = nextPoints;
      pulses = nextPulses;
      volumes = points.map((p) => p.q ?? 0);

      if (!appended) {
        rebuild(first);
        return;
      }

      // New trades only touch the last candle or add new ones: update those in place, so the view stays put.
      const next = buildBars(points, pulses, step, volumes);
      const from = Math.max(0, bars.length - 1);
      for (let i = from; i < next.length; i += 1) {
        candles.update(candleOf(next[i]));
        volume.update(volumeOf(next[i]));
      }
      const oursChanged = next.filter((b) => b.ours.length).length !== bars.filter((b) => b.ours.length).length;
      bars = next;
      barIndex = new Map(bars.map((bar) => [bar.time, bar]));
      if (oursChanged) markers.setMarkers(markerList());
      showLegend(bars[bars.length - 1] ?? null);
    },
  };
}
