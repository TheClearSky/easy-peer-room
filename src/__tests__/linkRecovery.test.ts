/**
 * 0.0.6: how a link comes back (each of these was found by simulating thousands of sessions, and failed before).
 *  - a rescued link may go through the user's own relay (TURN) server, and tries again soon when that was down
 *  - no rescue attempt over a link that is fine; a page never opens more peer connections than a browser allows
 *  - a relay socket that died silently is found out in seconds; what was said before a socket was open is said again
 *  - a late "I restarted" notice does not close the link that came after it
 *  - messages sent over a link that is going silent also go over the relays; the first ones over a rescued link are kept
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { JsonValue } from '@trystero-p2p/core';

const connect = vi.hoisted(() => ({ fn: vi.fn(), real: null as null | ((o: unknown) => Promise<unknown>) }));
vi.mock('../directlink', async (importOriginal) => {
  const real = await importOriginal<typeof import('../directlink')>();
  connect.real = real.connectLink as never;
  return { ...real, connectLink: connect.fn };
});
const { LinkError } = await import('../directlink');
const { createRescueFactory } = await import('../room/linkRescue');
const { getLinkStatus, setLinkStatus } = await import('../room/linkStatus');
const { createLinkRoom } = await import('../room/linkRoom');
const { createMemoryBusNetwork, createNostrBus } = await import('../room/relayBus');
const { createEphemeralIdentity } = await import('../room/identity');
const { RoomSession } = await import('../room/session');
const { createMemoryNetwork } = await import('../room/transport');
const { sleep, until } = await import('./helpers/simulation');

const OTHER = 'bbbb-other';
const TURN = { urls: 'turn:relay.example.net:3478', username: 'asha', credential: 'open-sesame' };
type Asked = { iceServers: { urls: string | string[] }[]; mayRelay?: boolean; relay?: boolean };
function rescueOf(turnServers: (typeof TURN)[] = [], waitMs?: number) {
  return createRescueFactory({ ...(waitMs === undefined ? {} : { config: { enabled: true, waitMs } }), profiles: { get: async () => null, invalidate: () => {} } as never })({
    selfId: 'self-a', myMemberId: 'aaaa-me', callbacks: { onPeerHandshake: async () => {} }, handshakeTimeoutMs: 1000, sendSignal: () => {}, turnServers,
  });
}

describe('the rescue of a link', () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: 1_000_000 });
    connect.fn.mockReset();
  });
  afterEach(() => {
    setLinkStatus(OTHER, null);
    vi.useRealTimers();
  });
  const plan = { name: 'relay', feasible: true, reason: '', offerer: { sockets: 1, spray: { kind: 'none' } }, answerer: { sockets: 1, spray: { kind: 'none' } }, timeoutMs: 1000 } as never;

  it('uses the relay (TURN) server of the user; when that failed, every other try goes by the networks, and soon', async () => {
    connect.fn.mockRejectedValue(new LinkError('timed out', plan));
    const rescue = rescueOf([TURN]);
    rescue.notePresence(OTHER, false);
    await vi.advanceTimersByTimeAsync(60_000);
    const asked = connect.fn.mock.calls.map(([o]) => o as Asked);
    expect(asked.length).toBeGreaterThanOrEqual(3);
    for (const a of asked) expect(a.iceServers.flatMap((s) => s.urls)).toContain(TURN.urls);
    expect(asked.slice(0, 3).map((a) => a.mayRelay)).toEqual([true, false, true]);
    await rescue.stop();
  });
  it('starts about 6 s after the link was lost, and not at all once the link is back', async () => {
    connect.fn.mockRejectedValue(new Error('timed out'));
    const rescue = rescueOf();
    rescue.notePresence(OTHER, false);
    await vi.advanceTimersByTimeAsync(8_500);
    expect(connect.fn).toHaveBeenCalledTimes(1);
    rescue.notePresence(OTHER, true);
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(connect.fn).toHaveBeenCalledTimes(1);
    expect(getLinkStatus(OTHER)).toBeNull();
    await rescue.stop();
  });
});

describe('peer connections of a page', () => {
  it('two big attempts at once stay under what a browser allows (500)', async () => {
    let open = 0, most = 0;
    class Pc extends EventTarget {
      static generateCertificate = async () => ({});
      iceGatheringState = 'new';
      localDescription = null;
      constructor() {
        super();
        most = Math.max(most, ++open);
      }
      createDataChannel = () => Object.assign(new EventTarget(), { close() {}, readyState: 'connecting' });
      createOffer = () => new Promise(() => {});
      close = () => void open--;
    }
    vi.stubGlobal('RTCPeerConnection', Pc);
    const many = { sockets: 256, spray: { kind: 'none' } };
    let n = 0;
    const attempt = () => {
      let hear: ((m: unknown) => void) | null = null;
      return connect.real!({
        role: 'offerer', attempt: `attempt-${++n}`, iceServers: [], profile: null, log: () => {},
        signal: {
          send: (m: { t: string; attempt: string }) => void (m.t === 'hello' && queueMicrotask(() => hear?.({ t: 'ready', attempt: m.attempt, profile: null }))),
          onMessage: (h: (m: unknown) => void) => ((hear = h), () => {}),
        },
        adjustPlan: (p: object) => ({ ...p, feasible: true, offerer: many }),
      }).catch(() => {});
    };
    void attempt();
    void attempt();
    await sleep(300);
    expect(most).toBeGreaterThan(256);
    expect(most).toBeLessThan(400);
    vi.unstubAllGlobals();
  });
});

describe('relay sockets', () => {
  class Sock {
    static CONNECTING = 0; static OPEN = 1; static CLOSING = 2; static CLOSED = 3;
    static all: Sock[] = [];
    /** Answers questions (a live relay); false: the network died under it, and it still looks open. */
    alive = true;
    readyState = 0;
    onopen: (() => void) | null = null;
    onmessage: ((m: { data: string }) => void) | null = null;
    onclose: (() => void) | null = null;
    onerror: (() => void) | null = null;
    constructor(readonly url: string) {
      Sock.all.push(this);
      setTimeout(() => ((this.readyState = 1), this.onopen?.()), 50);
    }
    send(d: string) {
      if (this.alive && d.startsWith('["REQ"')) setTimeout(() => this.onmessage?.({ data: JSON.stringify(['EOSE', 'x']) }), 30);
    }
    close() {
      if (this.readyState === 3) return;
      this.readyState = 3;
      setTimeout(() => this.onclose?.(), 0);
    }
  }
  beforeEach(() => {
    Sock.all = [];
    vi.useFakeTimers();
    vi.stubGlobal('WebSocket', Sock);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });
  it('the network changed: a socket that died silently is replaced within 10 s, a live one is kept', async () => {
    const bus = await createNostrBus({ relays: ['wss://one.example', 'wss://two.example'] })('room-id', 'quiet-otter-1234', { onMessage: () => {} });
    await vi.advanceTimersByTimeAsync(3_000);
    expect(Sock.all).toHaveLength(2);
    Sock.all[0].alive = false;
    (bus as { prove?: () => void }).prove?.();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(Sock.all.map((s) => s.url)).toEqual(['wss://one.example', 'wss://two.example', 'wss://one.example']);
    await bus.leave();
  });
  it('says so when a socket opens for the first time (what was announced before went nowhere)', async () => {
    const opened = vi.fn();
    const bus = await createNostrBus({ relays: ['wss://one.example'] })('room-id', 'quiet-otter-1234', { onMessage: () => {}, onReopen: opened });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(opened).toHaveBeenCalledTimes(1);
    await bus.leave();
  });
});

describe('a session while its link changes', () => {
  const TIMING = { handshakeTimeoutMs: 2000, heartbeatMs: 40, healthMs: 2000, presenceMs: 150, busPeerTimeoutMs: 1000 };
  async function pair() {
    const net = createMemoryNetwork(), bus = createMemoryBusNetwork();
    const make = async (name: string) => new RoomSession({ identity: await createEphemeralIdentity(), name, join: net.join, joinBus: bus.joinBus, ...TIMING });
    const [host, guest] = [await make('Host'), await make('Guest')];
    await guest.join(await host.create());
    await until(() => host.getSnapshot().requests.length === 1, 'the knock', 6000);
    await host.approve(guest.me);
    await until(() => guest.inRoom && host.isDirect(guest.me) && guest.isDirect(host.me), 'guest in, direct', 6000);
    return { host, guest };
  }
  it('a late "I restarted" notice leaves the newer link alone', async () => {
    const { host, guest } = await pair();
    const before = Date.now();
    await sleep(1300); // (older than the margin of the notice)
    const closed = vi.spyOn(host.transportRoom!, 'closePeer');
    const inner = host as unknown as { onMemberRestarted(id: string, at: number): void };
    inner.onMemberRestarted(guest.me, before - 2000); // (sent before this link was made)
    expect(closed).not.toHaveBeenCalled();
    expect(host.isDirect(guest.me)).toBe(true);
    await guest.leave();
    await host.leave();
  }, 20_000);
});

describe('a rescued link', () => {
  it('keeps the messages that come before both sides have admitted each other', async () => {
    class Chan extends EventTarget {
      readyState = 'open';
      other: Chan | null = null;
      bufferedAmount = 0;
      binaryType = 'arraybuffer';
      send(data: string) {
        queueMicrotask(() => this.other?.dispatchEvent(new MessageEvent('message', { data })));
      }
      close() {}
    }
    const pc = () => Object.assign(new EventTarget(), { close() {}, connectionState: 'connected', getSenders: () => [], addTrack() {} });
    const [a, b] = [new Chan(), new Chan()];
    [a.other, b.other] = [b, a];
    let admit = () => {};
    const slow = new Promise<void>((r) => (admit = r));
    const mine = createLinkRoom({ selfId: 'a', callbacks: { onPeerHandshake: () => slow }, handshakeTimeoutMs: 3000 });
    const theirs = createLinkRoom({ selfId: 'b', callbacks: { onPeerHandshake: async () => {} }, handshakeTimeoutMs: 3000 });
    const got: unknown[] = [];
    mine.on('chat', (d) => void got.push(d));
    theirs.onPeerJoin((id) => void theirs.send('chat', 'first words' as JsonValue, id));
    const both = [mine.adopt({ pc: pc(), channel: a, initiator: true, drainEarly: () => [] } as never), theirs.adopt({ pc: pc(), channel: b, initiator: false, drainEarly: () => [] } as never)];
    await sleep(50);
    admit();
    await Promise.all(both);
    await sleep(20);
    expect(got).toEqual(['first words']);
  });
});
