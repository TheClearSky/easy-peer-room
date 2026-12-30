/**
 * 0.0.5: a `hello` sent while the other side was off the network is lost. The attempt then waited 60 s for an answer and
 * 30 s more before the next one, while both sides were back. It now goes out every 2 s until it is answered.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { JsonValue } from '@trystero-p2p/core';
import { connectLink } from '../directlink';
import type { LinkMessage, LinkSignal } from '../directlink';
import { createRescueFactory } from '../room/linkRescue';
import { setLinkStatus } from '../room/linkStatus';

const log = () => {};
const OTHER = 'bbbb-other';

function path() {
  const sent: LinkMessage[] = [];
  const handlers = new Set<(m: LinkMessage) => void>();
  const signal: LinkSignal = {
    send: (m) => sent.push(m),
    onMessage: (h) => {
      handlers.add(h);
      return () => handlers.delete(h);
    },
  };
  return {
    sent,
    signal,
    count: (t: string) => sent.filter((m) => m.t === t).length,
    receive: (m: LinkMessage) => [...handlers].forEach((h) => h(m)),
  };
}

function rescue(myMemberId: string) {
  const sent: { t: string; attempt?: string }[] = [];
  const profiles = { get: async () => null, invalidate: () => {} };
  const r = createRescueFactory({ config: { enabled: true, waitMs: 10_000 }, profiles: profiles as never })({
    selfId: 'self',
    myMemberId,
    callbacks: { onPeerHandshake: async () => {} },
    handshakeTimeoutMs: 1000,
    sendSignal: (_to: string, data: JsonValue) => sent.push(data as never),
  });
  return { r, sent, count: (t: string) => sent.filter((m) => m.t === t).length };
}

describe('hello again until it is answered (0.0.5)', () => {
  beforeEach(() => void vi.useFakeTimers({ now: 1_000_000 }));
  afterEach(() => {
    setLinkStatus(OTHER, null);
    vi.useRealTimers();
  });

  it('the offerer repeats its hello every 2 s and stops when the attempt ends', async () => {
    const p = path();
    const done = connectLink({ role: 'offerer', attempt: 'x1', signal: p.signal, profile: null, iceServers: [], log }).catch((e: Error) => e.message);
    await vi.advanceTimersByTimeAsync(9_000);
    expect(p.count('hello')).toBe(5);
    expect(new Set(p.sent.map((m) => m.attempt))).toEqual(new Set(['x1']));
    await vi.advanceTimersByTimeAsync(52_000);
    expect(await done).toMatch(/no ready/);
    const n = p.sent.length;
    await vi.advanceTimersByTimeAsync(20_000);
    expect(p.sent.length).toBe(n);
  });

  it('the answerer answers each hello of its attempt until the offer is here', async () => {
    const p = path();
    const hello = { t: 'hello', attempt: 'x1', profile: null } as const;
    void connectLink({ role: 'answerer', attempt: 'x1', signal: p.signal, profile: null, iceServers: [], log, hello }).catch(() => {});
    p.receive(hello);
    p.receive({ ...hello, attempt: 'other' });
    expect(p.count('ready')).toBe(2);
    await vi.advanceTimersByTimeAsync(61_000); // (no offer: given up)
    p.receive(hello);
    expect(p.count('ready')).toBe(2);
  });

  it('a room member: repeats stop when it is reachable directly again, and when the room is left', async () => {
    for (const end of ['direct', 'left', 'forgotten'] as const) {
      const { r, count } = rescue('aaaa-me');
      r.notePresence(OTHER, false);
      await vi.advanceTimersByTimeAsync(17_000);
      const n = count('hello');
      expect(n).toBeGreaterThan(2);
      if (end === 'direct') r.notePresence(OTHER, true);
      else if (end === 'left') await r.stop();
      else r.forget!(OTHER);
      await vi.advanceTimersByTimeAsync(12_000);
      expect(count('hello')).toBe(n);
      await r.stop();
    }
  });

  it('a late copy of an old hello starts nothing; a new attempt does', async () => {
    const { r, count } = rescue('cccc-me');
    const hello = (attempt: string) => r.onSignal(OTHER, { t: 'hello', attempt, profile: null });
    r.notePresence(OTHER, false);
    hello('x1');
    await vi.advanceTimersByTimeAsync(10);
    hello('x1'); // (it runs: the `ready` goes out once more)
    expect(count('ready')).toBe(2);
    r.onSignal(OTHER, { t: 'abort', attempt: 'x1', reason: 'test' });
    await vi.advanceTimersByTimeAsync(10);
    hello('x1');
    await vi.advanceTimersByTimeAsync(10);
    expect(count('ready')).toBe(2);
    hello('x2');
    await vi.advanceTimersByTimeAsync(10);
    expect(count('ready')).toBe(3);
    await r.stop();
  });
});
