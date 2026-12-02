/** Small DOM helpers shared by the views. */

export function $<T extends HTMLElement = HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (!el) throw new Error(`Missing #${id}`);
  return el as T;
}

export const reducedMotion = (): boolean =>
  window.matchMedia('(prefers-reduced-motion: reduce)').matches;

/** Builds an element with text set through textContent, so API data is never parsed as HTML. */
export function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className = '',
  text = '',
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

const bound = new Map<string, HTMLElement[]>();
const lastText = new Map<string, string>();

/** Writes text into every [data-b="key"] element, skipping the DOM when nothing changed. */
export function setText(key: string, value: string): void {
  if (lastText.get(key) === value) return;
  lastText.set(key, value);
  let targets = bound.get(key);
  if (!targets) {
    targets = Array.from(document.querySelectorAll<HTMLElement>(`[data-b="${key}"]`));
    bound.set(key, targets);
  }
  for (const target of targets) target.textContent = value;
}

/**
 * Like setText, but a trailing unit ("M", "K", "%") is wrapped so it can take
 * the accent colour: "386.08M" becomes 386.08<i>M</i>.
 */
export function setFigure(key: string, value: string): void {
  if (lastText.get(key) === value) return;
  lastText.set(key, value);
  const match = /^(.*?)([A-Za-z%]+)$/.exec(value);
  for (const target of document.querySelectorAll<HTMLElement>(`[data-b="${key}"]`)) {
    if (!match) {
      target.textContent = value;
      continue;
    }
    target.replaceChildren(document.createTextNode(match[1]), el('i', '', match[2]));
  }
}

let toastTimer = 0;

export function toast(message: string): void {
  const node = $('toast');
  node.textContent = message;
  node.classList.add('is-on');
  window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => node.classList.remove('is-on'), 3200);
}

export function isHttpUrl(value: string): boolean {
  return /^https?:\/\//i.test(value);
}
