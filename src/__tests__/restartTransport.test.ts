/**
 * `restartTransport()`: swap the WebRTC connections (e.g. after the user saved
 * a TURN server) without leaving the room. Identity, membership, ownership,
 * epoch and status stay; peers see a brief drop ('dropped') and a reconnect,
 * never a leave; the relay bus carries messages meanwhile; channels, clock
 * sync, onStream handlers and streams being sent survive.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { createEphemeralIdentity } from '../room/identity';
import { createPeerRoom } from '../room/peerRoom';
import type { PeerEvent, PeerRoom, PeerRoomOptions } from '../room/peerRoom';
import { createMemoryBusNetwork } from '../room/relayBus';
import type { MakeRescue } from '../room/session';
import { RoomSession } from '../room/session';
import { createMemoryNetwork, createTrysteroTransport } from '../room/transport';
import type { JoinTransport, RelayServer, TransportRoom } from '../room/transport';
import { FakeMediaStream, fakeTrack, installMediaFakes, sleep, until } from './helpers/simulation';

installMediaFakes();

const TIMING = { handshakeTimeoutMs: 2000, heartbeatMs: 40, healthMs: 200, presenceMs: 150, busPeerTimeoutMs: 1000 };
const chatSchema = z.object({ text: z.string().min(1), seq: z.number().int() });

function makeWorld() {
  const net = createMemoryNetwork({ media: true });
  const bus = createMemoryBusNetwork();
  /** While set, every NEW transport join waits for it (a slow reconnect). */
  let gate: Promise<void> | null = null;
  const join: JoinTransport = async (...args) => {
    if (gate) await gate;
    return net.join(...args);
  };
  const rooms: PeerRoom[] = [];
  const add = async (name: string, extra: Partial<PeerRoomOptions> = {}) => {
    const room = createPeerRoom({
      name,
      identity: await createEphemeralIdentity(),
      transport: join,
      joinBus: bus.joinBus,
      directLinkRescue: false,
      roomStorage: null,
      timing: TIMING,
      ...extra,
    });
    rooms.push(room);
    return room;
  };
  const hold = () => {
    let open!: () => void;
    gate = new Promise<void>((resolve) => (open = resolve));
    return () => {
      gate = null;
      open();
    };
  };
  const leaveAll = async () => {
    for (const room of rooms) await room.leave();
  };
  return { net, add, hold, leaveAll };
}

async function admit(host: PeerRoom, code: string, ...guests: PeerRoom[]) {
  for (const guest of guests) {
    await guest.join(code);
    await until(() => host.getSnapshot().requests.some((request) => request.memberId === guest.me), 'the knock', 6000);
    await host.approve(guest.me);
    await until(() => guest.getSnapshot().status.kind === 'in-room', 'guest in', 6000);
  }
  const everyone = [host, ...guests];
  await until(() => everyone.every((room) => room.getSnapshot().online.size === everyone.length), 'everyone online', 6000);
  await until(() => everyone.every((a) => everyone.every((b) => a === b || a.isDirect(b.me))), 'everyone direct', 6000);
}

const peerEvents = (room: PeerRoom) => {
  const events: PeerEvent[] = [];
  room.onPeer((event) => events.push(event));
  return events;
};
const gone = (events: PeerEvent[], memberId: string) => events.filter((event) => event.type === 'gone' && event.memberId === memberId);
const cameBackDirect = (events: PeerEvent[], memberId: string) => {
  let lastGone = -1;
  events.forEach((event, index) => {
    if (event.type === 'gone' && event.memberId === memberId) lastGone = index;
  });
  return lastGone >= 0 && events.slice(lastGone + 1).some((event) => event.type === 'active' && event.memberId === memberId && event.direct);
};

describe('restartTransport()', () => {
  it('keeps the member in the room with the same owner and epoch, and the peers reconnect', async () => {
    const world = makeWorld();
    const logger = vi.fn();
    const host = await world.add('Deepak');
    const guest = await world.add('Asha', { logger });
    const code = await host.create();
    await admit(host, code, guest);
    const atHost = peerEvents(host);
    const before = guest.getSnapshot();
    const oldTransport = guest.transportRoom;

    expect(await guest.restartTransport()).toBe(true);

    expect(guest.transportRoom).not.toBe(oldTransport);
    await until(() => cameBackDirect(atHost, guest.me), 'the host sees the guest drop and come back directly', 6000);
    await until(() => guest.isDirect(host.me) && host.isDirect(guest.me), 'direct both ways again', 6000);
    const after = guest.getSnapshot();
    expect(after.status).toEqual({ kind: 'in-room' });
    expect(after.code).toBe(code);
    expect(after.me).toEqual(before.me);
    expect(after.room?.owner).toBe(host.me);
    expect(after.room?.epoch).toBe(before.room?.epoch);
    expect(Object.keys(after.room?.members ?? {}).sort()).toEqual([host.me, guest.me].sort());
    expect(host.getSnapshot().online.has(guest.me)).toBe(true);
    expect(host.getSnapshot().room?.owner).toBe(host.me);
    expect(logger).toHaveBeenCalledWith('room', 'transport restarted', { turn: 0 });
    await world.leaveAll();
  }, 20000);

  it("fires no 'gone' with reason 'left' or 'ended' on the peers: only 'dropped'", async () => {
    const world = makeWorld();
    const host = await world.add('Deepak');
    const a = await world.add('Asha');
    const b = await world.add('Ravi');
    const code = await host.create();
    await admit(host, code, a, b);
    const atHost = peerEvents(host);
    const atA = peerEvents(a);

    await b.restartTransport();
    await until(() => cameBackDirect(atHost, b.me) && cameBackDirect(atA, b.me), 'both see b come back', 6000);
    await sleep(300);

    const goneOfB = [...gone(atHost, b.me), ...gone(atA, b.me)];
    expect(goneOfB.length).toBeGreaterThan(0);
    expect(goneOfB.every((event) => event.type === 'gone' && event.reason === 'dropped')).toBe(true);
    const all = [...atHost, ...atA].filter((event) => event.type === 'gone');
    expect(all.some((event) => event.type === 'gone' && (event.reason === 'left' || event.reason === 'ended'))).toBe(false);
    for (const room of [host, a]) {
      expect([...room.getSnapshot().departed.values()]).not.toContain('left');
      expect(room.getSnapshot().online.size).toBe(3);
    }
    expect(Object.keys(host.getSnapshot().room!.members)).toHaveLength(3);
    await world.leaveAll();
  }, 20000);

  it('a channel message sent right after the restart arrives, over the bus while the direct link reconnects', async () => {
    const world = makeWorld();
    const host = await world.add('Deepak');
    const guest = await world.add('Asha');
    const code = await host.create();
    await admit(host, code, guest);
    const hostChat = host.channel('chat', chatSchema);
    const guestChat = guest.channel('chat', chatSchema);
    const atHost: { text: string; viaRelay: boolean }[] = [];
    const atGuest: { text: string; viaRelay: boolean }[] = [];
    hostChat.on((message, from) => atHost.push({ text: message.text, viaRelay: from.viaRelay }));
    guestChat.on((message, from) => atGuest.push({ text: message.text, viaRelay: from.viaRelay }));

    const release = world.hold(); // the new connections take a while
    const restarting = guest.restartTransport();
    // Sent synchronously right after the call.
    expect(guestChat.send({ text: 'right after', seq: 1 })).toBe(true);
    await until(() => !host.isDirect(guest.me) && !guest.isDirect(host.me), 'the old direct link is gone', 4000);
    expect(guestChat.send({ text: 'to the host', seq: 2 }, host.me)).toBe(true);
    expect(hostChat.send({ text: 'to the guest', seq: 3 }, guest.me)).toBe(true);
    await until(() => atHost.length === 2 && atGuest.length === 1, 'messages during the swap', 4000);
    expect(atHost).toEqual([
      { text: 'right after', viaRelay: true },
      { text: 'to the host', viaRelay: true },
    ]);
    expect(atGuest).toEqual([{ text: 'to the guest', viaRelay: true }]);
    // Still no direct path: those really went over the bus.
    expect(host.isDirect(guest.me)).toBe(false);

    release();
    expect(await restarting).toBe(true);
    await until(() => host.isDirect(guest.me) && guest.isDirect(host.me), 'direct again', 6000);
    expect(guestChat.send({ text: 'after', seq: 4 }, host.me)).toBe(true);
    expect(hostChat.send({ text: 'back', seq: 5 })).toBe(true);
    await until(() => atHost.length === 3 && atGuest.length === 2, 'messages after the swap', 4000);
    expect(atHost[2]).toEqual({ text: 'after', viaRelay: false });
    expect(atGuest[1]).toEqual({ text: 'back', viaRelay: false });
    // Clock sync survives too (pings ride a channel).
    const clock = guest.clock(host.me);
    await clock.ready;
    expect(clock.offset).not.toBeNull();
    clock.stop();
    await world.leaveAll();
  }, 20000);

  it('a stream being sent reaches the peer again after either side restarts', async () => {
    const world = makeWorld();
    const host = await world.add('Deepak');
    const guest = await world.add('Asha');
    const code = await host.create();
    await admit(host, code, guest);
    const arrived: { stream: FakeMediaStream; memberId: string | undefined; metadata: unknown }[] = [];
    guest.onStream((stream, from) =>
      arrived.push({ stream: stream as unknown as FakeMediaStream, memberId: from.memberId, metadata: from.metadata }),
    );
    const source = new FakeMediaStream([fakeTrack('audio')]);
    const sending = host.sendStream(source as unknown as MediaStream, { metadata: { song: 'raag' } });
    await until(() => arrived.length === 1, 'the first stream', 4000);

    await guest.restartTransport();
    await until(() => arrived.length === 2, 'the stream again after the guest restarted', 6000);
    await host.restartTransport();
    await until(() => arrived.length === 3, 'the stream again after the host restarted', 6000);

    for (const entry of arrived) {
      expect(entry.memberId).toBe(host.me);
      expect(entry.metadata).toEqual({ song: 'raag' });
      expect(entry.stream.getTracks()).toEqual(source.getTracks());
    }
    // Each time a fresh MediaStream object (a re-sent stream object arrives empty in Chrome).
    expect(new Set(arrived.map((entry) => entry.stream)).size).toBe(3);
    expect(sending.peers).toHaveLength(1);
    sending.stop();
    await world.leaveAll();
  }, 20000);

  it('the owner restarting does not hand the room over', async () => {
    const world = makeWorld();
    const host = await world.add('Deepak');
    const a = await world.add('Asha');
    const b = await world.add('Ravi');
    const code = await host.create();
    await admit(host, code, a, b);
    const atA = peerEvents(a);
    const atB = peerEvents(b);
    const epoch = host.getSnapshot().room!.epoch;

    expect(await host.restartTransport()).toBe(true);
    await until(() => cameBackDirect(atA, host.me) && cameBackDirect(atB, host.me), 'the owner comes back', 6000);
    await sleep(300);

    for (const room of [host, a, b]) {
      expect(room.getSnapshot().room?.owner).toBe(host.me);
      expect(room.getSnapshot().room?.epoch).toBe(epoch);
      expect(room.getSnapshot().notice).toBeNull();
    }
    expect(gone(atA, host.me).every((event) => event.type === 'gone' && event.reason === 'dropped')).toBe(true);
    // Still the owner in practice: a newcomer knocks and is approved.
    const c = await world.add('Meera');
    await c.join(code);
    await until(() => host.getSnapshot().requests.some((request) => request.memberId === c.me), 'the knock after the restart', 6000);
    await host.approve(c.me);
    await until(() => c.getSnapshot().status.kind === 'in-room', 'the newcomer is in', 6000);
    expect(c.getSnapshot().room?.owner).toBe(host.me);
    await world.leaveAll();
  }, 25000);

  it('restarting twice in a row (awaited, and at once) is safe', async () => {
    const world = makeWorld();
    const host = await world.add('Deepak');
    const guest = await world.add('Asha');
    const code = await host.create();
    await admit(host, code, guest);
    const atHost = peerEvents(host);
    const first = guest.transportRoom;

    expect(await guest.restartTransport()).toBe(true);
    const second = guest.transportRoom;
    expect(await guest.restartTransport()).toBe(true);
    const both = await Promise.all([guest.restartTransport(), guest.restartTransport()]);
    expect(both).toEqual([true, true]);
    expect(new Set([first, second, guest.transportRoom]).size).toBe(3);

    await until(() => cameBackDirect(atHost, guest.me) && host.isDirect(guest.me) && guest.isDirect(host.me), 'direct again', 6000);
    // Every old connection was closed: one live transport per member.
    expect(world.net.sim.ids()).toHaveLength(2);
    expect(guest.getSnapshot().status.kind).toBe('in-room');
    expect(guest.getSnapshot().room?.owner).toBe(host.me);
    expect(gone(atHost, guest.me).every((event) => event.type === 'gone' && event.reason === 'dropped')).toBe(true);
    const received: string[] = [];
    host.channel('chat', chatSchema).on((message) => received.push(message.text));
    guest.channel('chat', chatSchema).send({ text: 'still here', seq: 1 }, host.me);
    await until(() => received.includes('still here'), 'a message after four restarts', 4000);
    await world.leaveAll();
  }, 20000);

  it('a joiner still waiting for approval keeps waiting, knocks again, and gets in', async () => {
    const world = makeWorld();
    const host = await world.add('Deepak');
    const guest = await world.add('Asha');
    const code = await host.create();
    await guest.join(code);
    await until(() => host.getSnapshot().requests.some((request) => request.memberId === guest.me), 'the knock', 6000);
    const since = guest.getSnapshot().status.kind === 'waiting' ? (guest.getSnapshot().status as { since: number }).since : -1;
    const oldTransport = guest.transportRoom;

    expect(await guest.restartTransport()).toBe(true);
    expect(guest.transportRoom).not.toBe(oldTransport);
    expect(guest.getSnapshot().status).toMatchObject({ kind: 'waiting', since });
    await until(() => host.getSnapshot().requests.some((request) => request.memberId === guest.me), 'the knock is (still) there', 6000);
    await host.approve(guest.me);
    await until(() => guest.getSnapshot().status.kind === 'in-room', 'the guest is in', 6000);
    await until(() => host.isDirect(guest.me) && guest.isDirect(host.me), 'direct', 6000);
    expect(guest.getSnapshot().room?.owner).toBe(host.me);
    await world.leaveAll();
  }, 20000);

  it('outside a room it does nothing and resolves false; given TURN servers are used now and on later joins', async () => {
    const net = createMemoryNetwork();
    const seen: (RelayServer[] | undefined)[] = [];
    const join: JoinTransport = async (roomId, password, callbacks, options) => {
      seen.push(options.turnServers);
      return net.join(roomId, password, callbacks, options);
    };
    const turnA: RelayServer = { urls: 'turn:a.example.com:3478', username: 'u', credential: 'p' };
    const turnB: RelayServer = { urls: 'turns:b.example.com:443', username: 'u', credential: 'p' };
    const logger = vi.fn();
    const room = createPeerRoom({
      name: 'Deepak',
      identity: await createEphemeralIdentity(),
      transport: join,
      joinBus: null,
      roomStorage: null,
      turnServers: [turnA],
      logger,
    });

    expect(await room.restartTransport({ turnServers: [turnB] })).toBe(false); // no session yet: nothing to restart
    expect(seen).toEqual([]);
    await room.create();
    expect(seen).toEqual([[turnB]]); // the updated option was kept
    expect(await room.restartTransport({ turnServers: [turnA, turnB] })).toBe(true);
    expect(seen).toEqual([[turnB], [turnA, turnB]]);
    expect(logger).toHaveBeenCalledWith('room', 'transport restarted', { turn: 2 });
    expect(await room.restartTransport()).toBe(true); // re-reads the option: still the given servers
    expect(seen[2]).toEqual([turnA, turnB]);
    expect(room.getSnapshot().status.kind).toBe('in-room');

    await room.leave();
    expect(await room.restartTransport()).toBe(false); // left: nothing to restart
    expect(seen).toHaveLength(3);
  });

  it('tears down the direct-link rescue and arms a new one on the new connections', async () => {
    const net = createMemoryNetwork();
    const bus = createMemoryBusNetwork();
    const rescues: { selfId: string; stopped: number }[] = [];
    const emptyRoom = (selfId: string): TransportRoom => ({
      selfId,
      send: async () => {},
      on: () => {},
      onPeerJoin: () => {},
      onPeerLeave: () => {},
      peers: () => [],
      closePeer: () => {},
      leave: async () => {},
      media: null,
    });
    const rescue: MakeRescue = (deps) => {
      const record = { selfId: deps.selfId, stopped: 0 };
      rescues.push(record);
      return {
        room: emptyRoom(`link:${deps.selfId}`),
        onSignal() {},
        notePresence() {},
        async stop() {
          record.stopped += 1;
        },
      };
    };
    const session = (name: string) =>
      createEphemeralIdentity().then((identity) => new RoomSession({ identity, name, join: net.join, joinBus: bus.joinBus, rescue, ...TIMING }));
    const host = await session('Deepak');
    const guest = await session('Asha');
    const code = await host.create();
    await guest.join(code);
    await until(() => host.getSnapshot().requests.length === 1, 'the knock', 6000);
    await host.approve(guest.me);
    await until(() => guest.inRoom && guest.isDirect(host.me), 'guest in, direct', 6000);
    const before = rescues.length;
    const oldSelf = guest.transportRoom!.selfId;

    expect(await guest.restartTransport()).toBe(true);

    expect(rescues).toHaveLength(before + 1);
    const [old, fresh] = rescues.slice(-2);
    expect(old).toMatchObject({ selfId: oldSelf, stopped: 1 });
    expect(fresh).toMatchObject({ selfId: guest.transportRoom!.selfId, stopped: 0 });
    expect(fresh.selfId).not.toBe(oldSelf);
    await until(() => guest.isDirect(host.me) && host.isDirect(guest.me), 'direct again', 6000);
    await guest.leave();
    expect(fresh.stopped).toBe(1);
    await host.leave();
  }, 20000);
});

/** The parts of an RTCPeerConnection Trystero's peer uses on close. */
class FakePeerConnection extends EventTarget {
  connectionState: RTCPeerConnectionState = 'connected';
  iceConnectionState: RTCIceConnectionState = 'connected';
  onconnectionstatechange: ((event: Event) => void) | null = null;
  closeCalls = 0;
  constructor(readonly configuration?: RTCConfiguration) {
    super();
    this.addEventListener('connectionstatechange', (event) => this.onconnectionstatechange?.(event));
  }
  createDataChannel(label: string) {
    return Object.assign(new EventTarget(), { label, readyState: 'open', close() {} });
  }
  close() {
    this.closeCalls += 1;
    this.connectionState = 'closed';
    this.iceConnectionState = 'closed';
  }
}

describe('the Trystero transport on leave', () => {
  afterEach(() => {
    vi.doUnmock('trystero');
    delete (globalThis as { RTCPeerConnection?: unknown }).RTCPeerConnection;
  });

  it('closes the peer connections it made, after Trystero left the room, so a rejoin builds fresh ones', async () => {
    (globalThis as { RTCPeerConnection?: unknown }).RTCPeerConnection = FakePeerConnection;
    let config: Record<string, unknown> = {};
    const order: string[] = [];
    const room = {
      makeAction: () => ({}),
      getPeers: () => ({}),
      leave: async () => {
        order.push('trystero left');
      },
      onPeerJoin: null,
      onPeerLeave: null,
    };
    vi.doMock('trystero', () => ({ selfId: 'self', joinRoom: (options: Record<string, unknown>) => ((config = options), room) }));
    const join = createTrysteroTransport({ namespace: 'test', relays: ['wss://relay.example'] });
    const transport = await join('room', 'password', { onPeerHandshake: async () => {} }, { handshakeTimeoutMs: 1000 });
    const Polyfill = config.rtcPolyfill as unknown as typeof FakePeerConnection;
    // Trystero's peers: one live (its close handler must run), one Trystero already closed.
    const live = new Polyfill({ iceServers: [] });
    const done = new Polyfill({ iceServers: [] });
    done.close();
    live.onconnectionstatechange = () => order.push(`state ${live.connectionState}`);

    await transport.leave();

    expect(live.closeCalls).toBe(1);
    expect(done.closeCalls).toBe(1); // not closed twice
    expect(order).toEqual(['trystero left', 'state closed']);
  });
});
