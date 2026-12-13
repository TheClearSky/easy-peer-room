/**
 * Per-member state of the direct-link rescue, for the UI to explain itself
 * ("trying a direct link…", "your two networks can't connect directly").
 * A dependency-free store: the rescue writes, components read.
 */

type LinkStatus = {
  state: 'waiting' | 'trying' | 'linked' | 'failed';
  /** Plan name (plain, birthday, …) once known. */
  plan?: string;
  /** False when the plan itself says a direct link is impossible. */
  feasible?: boolean;
  /** Plain words. */
  reason?: string;
  at: number;
  /** With `failed`: when the next attempt is due (ms since the epoch), so the
   *  UI can say "retrying in 40 s". The page coming back into view or a
   *  network change can bring it forward. */
  nextTryAt?: number;
};

const statuses = new Map<string, LinkStatus>();
const listeners = new Set<() => void>();
let version = 0;

function setLinkStatus(memberId: string, status: LinkStatus | null) {
  if (status) statuses.set(memberId, status);
  else statuses.delete(memberId);
  version += 1;
  listeners.forEach((listener) => listener());
}

function getLinkStatus(memberId: string): LinkStatus | null {
  return statuses.get(memberId) ?? null;
}

function linkStatusVersion(): number {
  return version;
}

function subscribeLinkStatus(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export { getLinkStatus, linkStatusVersion, setLinkStatus, subscribeLinkStatus };
export type { LinkStatus };
