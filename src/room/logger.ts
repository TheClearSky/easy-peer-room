/**
 * Diagnostics are the app's: the library never keeps a log of its own. Pass
 * a `logger` and it is called with a scope (`room`, `link`, `nat`), an event
 * name and plain data. Public IP addresses are masked before they are logged
 * (see `maskIp`).
 */

type PeerRoomLogger = (scope: string, event: string, data?: Record<string, unknown>) => void;

const noopLogger: PeerRoomLogger = () => {};

/** `203.0.113.84` → `*.*.*.84`; IPv6 keeps only its last group. */
function maskIp(ip: string): string {
  if (ip.includes(':')) return `*:${ip.split(':').filter(Boolean).pop() ?? ''}`;
  const parts = ip.split('.');
  return parts.length === 4 ? `*.*.*.${parts[3]}` : ip;
}

export { maskIp, noopLogger };
export type { PeerRoomLogger };
