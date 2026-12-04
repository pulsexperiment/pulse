/**
 * Renders public/og.png, the image shown when the site is shared.
 *
 *   npm i --no-save @resvg/resvg-js
 *   node scripts/og.mjs
 *
 * The result is committed, so this only needs running when the artwork changes.
 */
import { writeFileSync } from 'node:fs';
import { Resvg } from '@resvg/resvg-js';

const W = 1200;
const H = 630;
const HORIZON = 398;

// A fixed scatter of stars above the horizon.
let seed = 7;
const rand = () => {
  seed = (seed * 16807) % 2147483647;
  return seed / 2147483647;
};
const stars = Array.from({ length: 90 }, () => {
  const x = (rand() * W).toFixed(1);
  const y = (rand() * (HORIZON - 30)).toFixed(1);
  const o = (0.15 + rand() * 0.5).toFixed(2);
  return `<rect x="${x}" y="${y}" width="2" height="2" fill="#d3e2e6" opacity="${o}"/>`;
}).join('');

// Rows of short dashes under the horizon, fading with distance.
const water = Array.from({ length: 12 }, (_, k) => {
  const y = HORIZON + 12 + Math.pow(k, 1.5) * 6;
  const fade = Math.pow(1 - k / 12, 1.5);
  return Array.from({ length: 16 - k }, () => {
    const x = (rand() * W).toFixed(1);
    const w = (10 + rand() * (30 + k * 4)).toFixed(1);
    const o = ((0.12 + rand() * 0.4) * fade).toFixed(2);
    return `<rect x="${x}" y="${y.toFixed(1)}" width="${w}" height="2" fill="#69aac1" opacity="${o}"/>`;
  }).join('');
}).join('');

// Small candles along the horizon, a big glowing one in the middle.
const candle = (x, h, w, o) => {
  const top = HORIZON - 3 - h;
  return '<g opacity="' + o + '"><line x1="' + x + '" y1="' + (top - h * 0.3) + '" x2="' + x + '" y2="' + (HORIZON - 1) + '" stroke="#69aac1" stroke-width="' + (w > 12 ? 3 : 1.6) + '"/>' +
    '<rect x="' + (x - w / 2) + '" y="' + top + '" width="' + w + '" height="' + h + '" rx="2" fill="#39d6a3" stroke="#69aac1" stroke-width="' + (w > 12 ? 2 : 0) + '"/></g>';
};
const smalls = [[150, 22, 8, 0.6], [228, 38, 8, 0.75], [300, 16, 7, 0.5], [880, 30, 8, 0.7], [960, 18, 7, 0.5], [1046, 42, 8, 0.75]]
  .map(([x, h, w, o]) => candle(x, h, w, o)).join('');
const big = candle(W / 2, 52, 22, 1);

const svg = `
<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">
  <defs>
    <pattern id="stripes" width="10" height="10" patternUnits="userSpaceOnUse">
      <rect width="10" height="6" fill="#fff"/>
    </pattern>
    <mask id="led"><rect width="${W}" height="${H}" fill="url(#stripes)"/></mask>
    <filter id="glow" x="-20%" y="-60%" width="140%" height="220%"><feGaussianBlur stdDeviation="13"/></filter>
    <filter id="soft" x="-10%" y="-400%" width="120%" height="900%"><feGaussianBlur stdDeviation="7"/></filter>
    <radialGradient id="haze" cx="50%" cy="50%" r="50%">
      <stop offset="0" stop-color="#69aac1" stop-opacity="0.34"/>
      <stop offset="1" stop-color="#69aac1" stop-opacity="0"/>
    </radialGradient>
  </defs>

  <rect width="${W}" height="${H}" fill="#071013"/>
  ${stars}
  <ellipse cx="${W / 2}" cy="${HORIZON}" rx="580" ry="74" fill="url(#haze)"/>
  ${water}

  <g font-family="Arial Black, Segoe UI Black, Impact, sans-serif" font-weight="900" text-anchor="middle" font-size="92">
    <text x="${W / 2}" y="222" fill="#f3f8f8" opacity="0.3" filter="url(#glow)">THE CHART NOW</text>
    <text x="${W / 2}" y="314" fill="#69aac1" opacity="0.75" filter="url(#glow)">HAS A PULSE</text>
    <g mask="url(#led)">
      <text x="${W / 2}" y="222" fill="#f3f8f8">THE CHART NOW</text>
      <text x="${W / 2}" y="314" fill="#8fc4d6">HAS A PULSE</text>
    </g>
  </g>

  <line x1="0" y1="${HORIZON}" x2="${W}" y2="${HORIZON}" stroke="#69aac1" stroke-width="10" opacity="0.45" filter="url(#soft)"/>
  <line x1="0" y1="${HORIZON}" x2="${W}" y2="${HORIZON}" stroke="#69aac1" stroke-width="3"/>
  <line x1="0" y1="${HORIZON}" x2="${W}" y2="${HORIZON}" stroke="#f3f8f8" stroke-width="1" opacity="0.8"/>
  ${smalls}
  <g filter="url(#soft)" opacity="0.8">${big}</g>
  ${big}

  <g transform="translate(64 56)">
    <path d="M2 17h7l3-6 4.4 14 4.2-20 3 12H30" transform="scale(1.25)" fill="none" stroke="#69aac1" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"/>
    <text x="52" y="29" font-family="Arial Black, Segoe UI Black, sans-serif" font-weight="900" font-size="26" fill="#f3f8f8" letter-spacing="1">PULSE</text>
  </g>

  <text x="${W / 2}" y="506" font-family="Segoe UI, Arial, sans-serif" font-size="30" fill="#d3e2e6" text-anchor="middle">Every 5 min, a fresh green candle. One buy, then burned.</text>
  <text x="${W / 2}" y="560" font-family="Consolas, Courier New, monospace" font-size="21" fill="#86a0a8" text-anchor="middle">$PULSE on StonkFun, Solana</text>
</svg>`;

const png = new Resvg(svg, {
  font: { loadSystemFonts: true, defaultFontFamily: 'Arial' },
  fitTo: { mode: 'width', value: W },
}).render().asPng();

writeFileSync(new URL('../public/og.png', import.meta.url), png);
console.log(`public/og.png written (${(png.length / 1024).toFixed(0)} KB)`);
