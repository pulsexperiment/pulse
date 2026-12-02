/** One-line logs with a timestamp. Nothing secret is ever passed in here. */

const stamp = (): string => new Date().toISOString();

const line = (level: string, message: string, detail?: unknown): string =>
  detail === undefined ? `${stamp()} ${level} ${message}` : `${stamp()} ${level} ${message} ${format(detail)}`;

function format(detail: unknown): string {
  if (detail instanceof Error) return detail.message;
  try {
    return JSON.stringify(detail, (_key, value) => (typeof value === 'bigint' ? value.toString() : value));
  } catch {
    return String(detail);
  }
}

export const log = {
  info: (message: string, detail?: unknown): void => console.log(line('info ', message, detail)),
  warn: (message: string, detail?: unknown): void => console.warn(line('warn ', message, detail)),
  error: (message: string, detail?: unknown): void => console.error(line('error', message, detail)),
};

/** The first line of an error, without viem's long request dumps. */
export function shortError(error: unknown): string {
  if (error && typeof error === 'object' && 'shortMessage' in error && typeof error.shortMessage === 'string') {
    // viem keeps the useful part (the RPC's own message, a revert reason) in `details`.
    const details = 'details' in error && typeof error.details === 'string' ? error.details : '';
    return details && !error.shortMessage.includes(details) ? `${error.shortMessage} ${details}`.slice(0, 300) : error.shortMessage;
  }
  const text = error instanceof Error ? error.message : String(error);
  return text.split('\n')[0].slice(0, 240);
}
