/**
 * An unreachable relay is retried ever less often (jukebox ask #9). The real
 * Nostr bus against a fake WebSocket: `wss://down.example` never connects
 * (like nos.lol timing out on one network), `wss://up.example` connects and
 * keeps talking. Every dial of the dead relay is a console line the browser
 * writes, so the number of dials is what matters.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createNostrBus } from '../room/relayBus';

class FakeSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  static dials = new Map<string, number>();
  readyState = FakeSocket.CONNECTING;
  onopen: (() => void) | null = null;
  onmessage: ((message: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  private ticker: ReturnType<typeof setInterval> | undefined;
  constructor(readonly url: string) {
    FakeSocket.dials.set(url, (FakeSocket.dials.get(url) ?? 0) + 1);
    if (url.includes('up.')) {
      setTimeout(() => {
        this.readyState = FakeSocket.OPEN;
        this.onopen?.();
        // a live relay sends something now and then (EOSE, others' events)
        this.ticker = setInterval(() => this.onmessage?.({ data: JSON.stringify(['EOSE', 'x']) }), 5_000);
      }, 50);
    }
    // a down relay stays CONNECTING (the TCP connect never completes)
  }
  send() {}
  close() {
    clearInterval(this.ticker);
    if (this.readyState === FakeSocket.CLOSED) return;
    this.readyState = FakeSocket.CLOSED;
    setTimeout(() => this.onclose?.(), 0);
  }
}

describe('relay bus: an unreachable relay backs off', () => {
  beforeEach(() => {
    FakeSocket.dials.clear();
    vi.useFakeTimers();
    vi.stubGlobal('WebSocket', FakeSocket);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('dials a relay that never answers a handful of times in 10 minutes, not every 10 s', async () => {
    const join = createNostrBus({ relays: ['wss://up.example', 'wss://down.example'] });
    const bus = await join('room-id', 'quiet-otter-1234', { onMessage: () => {} });
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    const down = FakeSocket.dials.get('wss://down.example') ?? 0;
    const up = FakeSocket.dials.get('wss://up.example') ?? 0;
    await bus.leave();
    // Before the fix: the 5 s watchdog redialled it every ~10 s: about 60 dials.
    // After: 10 s connect timeout, then 1.5, 3, 6, 12, 24, 48, 96, 120, 120... s waits.
    expect(down).toBeGreaterThanOrEqual(3);
    expect(down).toBeLessThanOrEqual(12);
    expect(up).toBe(1); // the healthy relay is left alone
  });
});
