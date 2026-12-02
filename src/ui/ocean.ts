/**
 * The ocean behind the page: a ribbon of thin cyan lines, each a sum of two slow
 * sine waves, drifting across the dark ground. About 35 seconds per swell, drawn
 * at 30 frames a second, paused while the tab is hidden.
 */
import { reducedMotion } from './dom';

const LINES = 18;
const FRAME_MS = 1000 / 30;

export function initOcean(canvas: HTMLCanvasElement): void {
  const ctx = canvas.getContext('2d');
  if (!ctx) return;

  let width = 0;
  let height = 0;
  let raf = 0;
  let last = 0;

  const resize = (): void => {
    const dpr = Math.min(window.devicePixelRatio || 1, 1.5);
    width = window.innerWidth;
    height = window.innerHeight;
    canvas.width = Math.round(width * dpr);
    canvas.height = Math.round(height * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  };

  const draw = (time: number): void => {
    ctx.clearRect(0, 0, width, height);
    const base = height * 0.68;
    const spread = height * 0.24;
    const amp = Math.min(64, height * 0.075);
    const step = Math.max(6, width / 180);
    ctx.lineWidth = 1;
    for (let i = 0; i < LINES; i += 1) {
      const f = i / (LINES - 1);
      // Lines in the middle of the ribbon are brightest, the edges fade out.
      const middle = 1 - Math.abs(f - 0.5) * 2;
      ctx.strokeStyle = `rgba(94, 212, 244, ${(0.025 + 0.11 * middle * middle).toFixed(3)})`;
      ctx.beginPath();
      for (let x = 0; x <= width + step; x += step) {
        const y =
          base +
          (f - 0.5) * spread +
          Math.sin(x * 0.0021 + time * 0.00018 + f * 2.4) * amp +
          Math.sin(x * 0.0047 - time * 0.00011 + f * 4.1) * amp * 0.35;
        if (x === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.stroke();
    }
  };

  const loop = (time: number): void => {
    raf = requestAnimationFrame(loop);
    if (time - last < FRAME_MS) return;
    last = time;
    draw(time);
  };

  resize();
  window.addEventListener('resize', () => {
    resize();
    if (!raf) draw(performance.now());
  });

  if (reducedMotion()) {
    draw(0);
    return;
  }
  raf = requestAnimationFrame(loop);
  document.addEventListener('visibilitychange', () => {
    cancelAnimationFrame(raf);
    raf = 0;
    if (!document.hidden) raf = requestAnimationFrame(loop);
  });
}
