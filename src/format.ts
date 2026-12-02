const trimZeros = (s: string): string => (s.includes('.') ? s.replace(/\.?0+$/, '') : s);

/** 386075486 -> "386.08M", 440460 -> "440.46K", 861.234 -> "861.23". */
export function compact(n: number, digits = 2): string {
  if (!Number.isFinite(n)) return '0';
  const abs = Math.abs(n);
  if (abs >= 1e9) return `${trimZeros((n / 1e9).toFixed(digits))}B`;
  if (abs >= 1e6) return `${trimZeros((n / 1e6).toFixed(digits))}M`;
  if (abs >= 1e3) return `${trimZeros((n / 1e3).toFixed(digits))}K`;
  return trimZeros(n.toFixed(digits));
}

/** Amounts in the quote asset. Small amounts keep enough decimals to be read. */
export function quote(n: number): string {
  if (!Number.isFinite(n) || n === 0) return '0';
  const abs = Math.abs(n);
  if (abs >= 1000) return n.toLocaleString('en-US', { maximumFractionDigits: 0 });
  if (abs >= 100) return trimZeros(n.toFixed(1));
  if (abs >= 1) return trimZeros(n.toFixed(2));
  if (abs >= 0.01) return trimZeros(n.toFixed(3));
  return trimZeros(n.toFixed(4));
}

/** "$13,043", "$12.40", "$0.0000130". */
export function usd(n: number): string {
  if (!Number.isFinite(n) || n === 0) return '$0';
  const abs = Math.abs(n);
  if (abs >= 1000) return `$${n.toLocaleString('en-US', { maximumFractionDigits: 0 })}`;
  if (abs >= 1) return `$${n.toFixed(2)}`;
  if (abs >= 0.01) return `$${n.toFixed(4)}`;
  // Three significant figures for sub-cent prices.
  const lead = Math.ceil(-Math.log10(abs));
  return `$${n.toFixed(Math.min(12, lead + 2))}`;
}

export function percent(fraction: number, digits = 2): string {
  return `${(fraction * 100).toFixed(digits)}%`;
}

export function ago(t: number, now: number): string {
  const d = Math.max(0, Math.floor(now - t));
  if (d < 5) return 'just now';
  if (d < 60) return `${d}s ago`;
  if (d < 3600) return `${Math.floor(d / 60)}m ago`;
  if (d < 172800) return `${Math.floor(d / 3600)}h ago`;
  return `${Math.floor(d / 86400)}d ago`;
}

export function agoShort(t: number, now: number): string {
  const d = Math.max(0, Math.floor(now - t));
  if (d < 5) return 'now';
  if (d < 60) return `${d}s`;
  if (d < 3600) return `${Math.floor(d / 60)}m`;
  if (d < 172800) return `${Math.floor(d / 3600)}h`;
  return `${Math.floor(d / 86400)}d`;
}

export function shortAddress(a: string): string {
  return a.length > 12 ? `${a.slice(0, 4)}…${a.slice(-4)}` : a;
}

const dateFmt = new Intl.DateTimeFormat('en-US', {
  month: 'short',
  day: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
});

export function dateTime(t: number): string {
  return dateFmt.format(new Date(t * 1000));
}

/** Seconds -> "2:41". */
export function clock(seconds: number): string {
  const s = Math.max(0, Math.ceil(seconds));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

/** "3 min", "45 sec". */
export function interval(seconds: number): string {
  return seconds % 60 === 0 ? `${seconds / 60} min` : `${seconds} sec`;
}
