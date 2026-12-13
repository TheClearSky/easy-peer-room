/**
 * 0.0.3: the direct-link rescue retries promptly. Failed attempts back off
 * 30 s, 60 s, then at most 2 min (was up to 10 min); the failed status says
 * when the next try is due; a network change (or the page coming back, which
 * the session maps to one) nudges the other side over the bus, and a nudge
 * resets the receiver's backoff, so whichever side offers retries at once.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { JsonValue } from '@trystero-p2p/core';

const connectLink = vi.fn();
vi.mock('../directlink', async (importOriginal) => ({ ...(await importOriginal<typeof import('../directlink')>()), connectLink }));

const { createRescueFactory } = await import('../room/linkRescue');
const { getLinkStatus, setLinkStatus } = await import('../room/linkStatus');

const fakeProfiles = { get: async () => null, invalidate: () => {} };
const callbacks = { onPeerHandshake: async () => {} };

/** A rescue where I ("a…") offer to member "b…" (the smaller id offers). */
function makeRescue(quickStart = false) {
  const signals: { to: string; data: JsonValue }[] = [];
  const rescue = createRescueFactory({ config: { enabled: true, waitMs: 10_000 }, profiles: fakeProfiles as never })({
    selfId: 'self-a',
    myMemberId: 'aaaa-me',
    callbacks,
    handshakeTimeoutMs: 1000,
    sendSignal: (to, data) => signals.push({ to, data }),
    quickStart,
  });
  return { rescue, signals };
}

const OTHER = 'bbbb-other';

describe('rescue retry timing (0.0.3)', () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: 1_000_000 });
    connectLink.mockReset();
    connectLink.mockRejectedValue(new Error('timed out'));
  });
  afterEach(() => {
    setLinkStatus(OTHER, null);
    vi.useRealTimers();
  });

  it('backs off 30 s, 60 s, 120 s, 120 s and says when the next try is due', async () => {
    const { rescue } = makeRescue();
    rescue.notePresence(OTHER, false);
    const gaps: number[] = [];
    let lastAttemptAt = 0;
    for (let i = 0; i < 4; i++) {
      // Run the clock until the next attempt fails.
      const before = connectLink.mock.calls.length;
      while (connectLink.mock.calls.length === before) await vi.advanceTimersByTimeAsync(1000);
      await vi.advanceTimersByTimeAsync(0);
      const status = getLinkStatus(OTHER);
      expect(status?.state).toBe('failed');
      if (i > 0) gaps.push(Math.round((Date.now() - lastAttemptAt) / 1000));
      lastAttemptAt = Date.now();
      expect(status?.nextTryAt).toBeDefined();
      const wait = Math.round((status!.nextTryAt! - Date.now()) / 1000);
      expect(wait).toBe([30, 60, 120, 120][i]);
    }
    // The attempts really happened at those gaps (give or take the 2 s tick).
    gaps.forEach((gap, i) => expect(Math.abs(gap - [30, 60, 120][i])).toBeLessThanOrEqual(2));
    await rescue.stop();
  });

  it('a nudge from the other side resets the backoff: the next attempt comes within one tick', async () => {
    const { rescue } = makeRescue();
    rescue.notePresence(OTHER, false);
    await vi.advanceTimersByTimeAsync(12_000);
    expect(connectLink).toHaveBeenCalledTimes(1);
    // Fail twice more so the backoff is long.
    await vi.advanceTimersByTimeAsync(31_000);
    await vi.advanceTimersByTimeAsync(61_000);
    expect(connectLink).toHaveBeenCalledTimes(3);
    expect(getLinkStatus(OTHER)!.nextTryAt! - Date.now()).toBeGreaterThan(100_000);

    rescue.onSignal(OTHER, { t: 'nudge' });
    await vi.advanceTimersByTimeAsync(2_100);
    expect(connectLink).toHaveBeenCalledTimes(4);
    await rescue.stop();
  });

  it('a network change nudges members it has no direct link to, at most every 5 s', async () => {
    const { rescue, signals } = makeRescue();
    rescue.notePresence(OTHER, false);
    rescue.notePresence('cccc-direct', true);
    rescue.networkChanged();
    expect(signals).toEqual([{ to: OTHER, data: { t: 'nudge' } }]);
    rescue.networkChanged();
    expect(signals).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(5_000);
    rescue.networkChanged();
    expect(signals).toHaveLength(2);
    await rescue.stop();
  });

  it('waits the full 10 s grace normally, but only about 3 s right after a restart (quickStart)', async () => {
    const normal = makeRescue();
    normal.rescue.notePresence(OTHER, false);
    await vi.advanceTimersByTimeAsync(8_000);
    expect(connectLink).not.toHaveBeenCalled();
    await normal.rescue.stop();

    const quick = makeRescue(true);
    quick.rescue.notePresence(OTHER, false);
    await vi.advanceTimersByTimeAsync(4_100);
    expect(connectLink).toHaveBeenCalledTimes(1);
    await quick.rescue.stop();
  });

  it('a nudge also shortens a running grace to about 3 s', async () => {
    const { rescue } = makeRescue();
    rescue.notePresence(OTHER, false);
    await vi.advanceTimersByTimeAsync(1_000);
    rescue.onSignal(OTHER, { t: 'nudge' });
    await vi.advanceTimersByTimeAsync(4_100);
    expect(connectLink).toHaveBeenCalledTimes(1);
    await rescue.stop();
  });

  it('a nudge to an old client is ignored there (not a link message), and nudges after stop do nothing', async () => {
    const { rescue } = makeRescue();
    await rescue.stop();
    expect(() => rescue.onSignal(OTHER, { t: 'nudge' })).not.toThrow();
    expect(connectLink).not.toHaveBeenCalled();
  });
});
