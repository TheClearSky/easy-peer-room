/**
 * A ready-made in-memory log for a "Copy debug log" button: pass `logger` to
 * `createPeerRoom({ logger })`, then copy `text()` when a connection fails.
 *
 * A bounded ring buffer (oldest entries go first). The library already masks
 * the IP addresses it logs; `text()` masks any IPv4 address left in the
 * buffer as well (an app's own entries, console output), keeping only the
 * last number, so a pasted log never carries a full address.
 */
import type { PeerRoomLogger } from './logger';
import { maskIp } from './logger';

type LogEntry = { t: number; scope: string; event: string; data?: unknown };

type LogBufferOptions = {
  /** Most entries kept (default 3000). */
  maxEntries?: number;
  /** First line of `text()` (default "debug log"). */
  title?: string;
  /** Clock, for tests (default `Date.now`). */
  now?: () => number;
};

type LogBuffer = {
  /** Pass this as the room's `logger`. */
  logger: PeerRoomLogger;
  /** Add an entry of the app's own (same shape as the library's). */
  log(scope: string, event: string, data?: unknown): void;
  /** Everything as plain text, ready to paste: a short header, then one line per entry. */
  text(): string;
  /** The entries themselves (a copy). */
  entries(): LogEntry[];
  size(): number;
  clear(): void;
  /** Called after every change; returns an unsubscribe. */
  subscribe(listener: () => void): () => void;
  /** Mirror console.log/info/warn/error/debug into the buffer too. Returns an undo. */
  captureConsole(): () => void;
};

const IPV4 = /\b(?:\d{1,3}\.){3}\d{1,3}\b/g;

function plain(value: unknown): unknown {
  if (value instanceof Error) return { error: value.name, message: value.message };
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean' || value === null) return value;
  try {
    return JSON.parse(JSON.stringify(value)) as unknown;
  } catch {
    return String(value);
  }
}

function createLogBuffer(options: LogBufferOptions = {}): LogBuffer {
  const maxEntries = Math.max(1, options.maxEntries ?? 3000);
  const now = options.now ?? Date.now;
  const startedAt = now();
  const list: LogEntry[] = [];
  const listeners = new Set<() => void>();

  const push = (entry: LogEntry) => {
    list.push(entry);
    if (list.length > maxEntries) list.splice(0, list.length - maxEntries);
    listeners.forEach((listener) => listener());
  };
  const log = (scope: string, event: string, data?: unknown) => {
    push({ t: now(), scope, event, ...(data === undefined ? {} : { data: plain(data) }) });
  };

  return {
    logger: (scope, event, data) => log(scope, event, data),
    log,
    text() {
      const head = [
        `${options.title ?? 'debug log'}: ${new Date(now()).toISOString()}`,
        `page: ${typeof location === 'undefined' ? '' : location.pathname + location.search}`,
        `ua: ${typeof navigator === 'undefined' ? '' : navigator.userAgent}`,
        `entries: ${list.length} (max ${maxEntries})`,
        '',
      ];
      const lines = list.map((entry) => {
        const time = ((entry.t - startedAt) / 1000).toFixed(2).padStart(8);
        const data = entry.data === undefined ? '' : ' ' + (typeof entry.data === 'string' ? entry.data : JSON.stringify(entry.data));
        // Entries only: the header's user agent has version numbers like 120.0.0.0.
        return `${time}s [${entry.scope}] ${entry.event}${data}`.replace(IPV4, (ip) => maskIp(ip));
      });
      return head.concat(lines).join('\n');
    },
    entries: () => list.map((entry) => ({ ...entry })),
    size: () => list.length,
    clear() {
      list.length = 0;
      listeners.forEach((listener) => listener());
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    captureConsole() {
      if (typeof console === 'undefined') return () => {};
      const levels = ['log', 'info', 'warn', 'error', 'debug'] as const;
      const originals = levels.map((level) => console[level]);
      levels.forEach((level, index) => {
        const original = originals[index].bind(console);
        console[level] = (...args: unknown[]) => {
          original(...args);
          push({ t: now(), scope: 'console', event: level, data: args.map(plain) });
        };
      });
      return () => levels.forEach((level, index) => (console[level] = originals[index]));
    },
  };
}

export { createLogBuffer };
export type { LogBuffer, LogBufferOptions, LogEntry };
