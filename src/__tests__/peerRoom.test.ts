/**
 * The library's own API on top of the moved session: createPeerRoom, typed
 * channels, clock sync and per-peer media — on the in-memory WebRTC network
 * and the in-memory relay bus (no sockets).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { createChannel } from '../room/channel';
import { createEphemeralIdentity } from '../room/identity';
import { createPeerRoom } from '../room/peerRoom';
import type { PeerEvent, PeerRoom, PeerRoomOptions } from '../room/peerRoom';
import { createMemoryBusNetwork } from '../room/relayBus';
import { createMemoryRoomStorage } from '../room/storage';
import { RoomSession } from '../room/session';
import { createMemoryNetwork } from '../room/transport';
import type { JoinTransport, TransportRoom } from '../room/transport';
import { FakeMediaStream, fakeTrack, installMediaFakes, sleep, until } from './helpers/simulation';

installMediaFakes();

const TIMING = { handshakeTimeoutMs: 2000, heartbeatMs: 40, healthMs: 200, presenceMs: 150, busPeerTimeoutMs: 1000 };

/** A WebRTC transport that never connects anyone: the bus is the only path. */
const isolatedJoin: JoinTransport = async () => {
  const room: TransportRoom = {
    selfId: `iso-${Math.random().toString(36).slice(2)}`,
    send: async () => {},
    on: () => {},
    onPeerJoin: () => {},
    onPeerLeave: () => {},
    peers: () => [],
    closePeer: () => {},
    leave: async () => {},
    media: null,
  };
  return room;
};

function makeWorld(options: { direct?: boolean; bus?: boolean } = {}) {
  const net = createMemoryNetwork({ media: true });
  const bus = createMemoryBusNetwork();
  const rooms: PeerRoom[] = [];
  const add = async (name: string, extra: Partial<PeerRoomOptions> = {}) => {
    const room = createPeerRoom({
      name,
      identity: await createEphemeralIdentity(),
      transport: options.direct === false ? isolatedJoin : net.join,
      joinBus: options.bus === false ? null : bus.joinBus,
      directLinkRescue: false,
      roomStorage: null,
      timing: TIMING,
      ...extra,
    });
    rooms.push(room);
    return room;
  };
  const leaveAll = async () => {
    for (const room of rooms) await room.leave();
  };
  return { net, bus, add, leaveAll };
}

/** Host creates, guest knocks, host approves (owner approval), both online. */
async function pair(host: PeerRoom, guest: PeerRoom) {
  const code = await host.create();
  await guest.join(code);
  await until(() => host.getSnapshot().requests.length === 1, 'the knock reaches the host', 6000);
  expect(host.getSnapshot().requests[0]).toMatchObject({ memberId: guest.me, name: guest.getSnapshot().me.name });
  await host.approve(guest.me);
  await until(() => guest.getSnapshot().status.kind === 'in-room', 'guest in', 6000);
  await until(() => host.getSnapshot().online.size === 2 && guest.getSnapshot().online.size === 2, 'both online', 6000);
  return code;
}

const chatSchema = z.object({ text: z.string().min(1), seq: z.number().int() });

afterEach(() => {
  vi.restoreAllMocks();
});

describe('createPeerRoom', () => {
  it('does nothing until create(): no transport, no timers, an idle snapshot', async () => {
    const join = vi.fn(createMemoryNetwork().join);
    const timeouts = vi.spyOn(globalThis, 'setTimeout');
    const intervals = vi.spyOn(globalThis, 'setInterval');
    const room = createPeerRoom({ name: 'Deepak', transport: join, joinBus: null, identity: await createEphemeralIdentity(), roomStorage: null });
    room.channel('chat', chatSchema);
    expect(room.getSnapshot().status.kind).toBe('idle');
    expect(room.getSnapshot().me.name).toBe('Deepak');
    expect(room.session).toBeNull();
    expect(join).not.toHaveBeenCalled();
    expect(timeouts).not.toHaveBeenCalled();
    expect(intervals).not.toHaveBeenCalled();
    const seen: string[] = [];
    room.subscribe(() => seen.push(room.getSnapshot().status.kind));
    const code = await room.create();
    expect(join).toHaveBeenCalledTimes(1);
    expect(room.getSnapshot()).toMatchObject({ code, status: { kind: 'in-room' } });
    expect(room.me).toMatch(/^[a-z2-7]{16}$/);
    expect(seen).toContain('in-room');
    await room.leave();
    expect(room.getSnapshot().status.kind).toBe('idle');
  });

  it('host and guest: room code, owner approval, typed messages both ways and to one member', async () => {
    const world = makeWorld();
    const host = await world.add('Deepak');
    const guest = await world.add('Asha');
    const hostChat = host.channel('chat', chatSchema);
    const guestChat = guest.channel('chat', chatSchema);
    const atGuest: { text: string; from: string; name: string; viaRelay: boolean }[] = [];
    const atHost: string[] = [];
    guestChat.on((message, from) => atGuest.push({ text: message.text, from: from.memberId, name: from.name, viaRelay: from.viaRelay }));
    hostChat.on((message) => atHost.push(message.text));
    expect(hostChat.send({ text: 'too early', seq: 0 })).toBe(false); // not in a room yet
    await pair(host, guest);

    expect(hostChat.send({ text: 'welcome', seq: 1 })).toBe(true);
    await until(() => atGuest.length === 1, 'the guest gets the broadcast');
    expect(atGuest[0]).toEqual({ text: 'welcome', from: host.me, name: 'Deepak', viaRelay: false });
    expect(guestChat.send({ text: 'thanks', seq: 2 }, host.me)).toBe(true);
    await until(() => atHost.includes('thanks'), 'the host gets the direct message');
    expect(guestChat.send({ text: 'to nobody', seq: 3 }, 'aaaaaaaaaaaaaaaa')).toBe(false);
    await sleep(100);
    expect(atGuest).toHaveLength(1);
    expect(atHost).toEqual(['thanks']);
    await world.leaveAll();
  }, 20000);

  it('drops messages that fail the schema, and refuses to send them', async () => {
    const world = makeWorld();
    const host = await world.add('Deepak');
    const guest = await world.add('Asha');
    const hostChat = host.channel('chat', chatSchema);
    const received: unknown[] = [];
    guest.channel('chat', chatSchema).on((message) => received.push(message));
    await pair(host, guest);
    expect(() => hostChat.send({ text: '', seq: 1 })).toThrow(/does not match/);
    // A peer running other code sends junk on the same channel name.
    await host.transportRoom!.send('ch:chat', { text: 42 });
    await host.transportRoom!.send('ch:chat', { text: 'fine', seq: 2 });
    await until(() => received.length === 1, 'the valid one arrives');
    await sleep(100);
    expect(received).toEqual([{ text: 'fine', seq: 2 }]);
    await world.leaveAll();
  }, 20000);

  it('channel names are checked and open once per room', async () => {
    const world = makeWorld();
    const room = await world.add('Deepak');
    expect(() => room.channel('has space', chatSchema)).toThrow(/channel name/);
    expect(() => room.channel('x'.repeat(25), chatSchema)).toThrow(/channel name/);
    const first = room.channel('chat', chatSchema);
    expect(() => room.channel('chat', chatSchema)).toThrow(/already open/);
    first.close();
    expect(() => first.send({ text: 'x', seq: 1 })).toThrow(/closed/);
    expect(room.channel('chat', chatSchema).name).toBe('chat');
  });

  it('connection events: active and gone, with the path', async () => {
    const world = makeWorld();
    const host = await world.add('Deepak');
    const guest = await world.add('Asha');
    const events: PeerEvent[] = [];
    host.onPeer((event) => events.push(event));
    await pair(host, guest);
    await until(() => events.some((e) => e.type === 'active' && e.memberId === guest.me && e.direct), 'guest active, direct');
    expect(host.isDirect(guest.me)).toBe(true);
    world.net.sim.drop(host.transportRoom!.selfId, guest.transportRoom!.selfId);
    await until(() => events.some((e) => e.type === 'gone' && e.memberId === guest.me && e.direct), 'direct peer gone');
    // Still reachable over the relay bus.
    await until(() => events.some((e) => e.type === 'active' && e.memberId === guest.me && !e.direct), 'bus peer active');
    expect(host.routeTo(guest.me)).toEqual(['bus:' + guest.me]);
    await world.leaveAll();
  }, 20000);
});

describe('channels over the relay bus', () => {
  it('join, approve and messages with NO direct path (all over the bus)', async () => {
    const world = makeWorld({ direct: false });
    const host = await world.add('Deepak');
    const guest = await world.add('Asha');
    const got: { text: string; viaRelay: boolean }[] = [];
    guest.channel('chat', chatSchema).on((message, from) => got.push({ text: message.text, viaRelay: from.viaRelay }));
    const hostChat = host.channel('chat', chatSchema);
    await pair(host, guest);
    expect(host.isDirect(guest.me)).toBe(false);
    expect(hostChat.send({ text: 'over the relays', seq: 1 }, guest.me)).toBe(true);
    await until(() => got.length === 1, 'arrives over the bus', 4000);
    expect(got[0]).toEqual({ text: 'over the relays', viaRelay: true });
    await world.leaveAll();
  }, 20000);

  it('a directly-connected pair handles each message once (the bus copy is dropped)', async () => {
    const world = makeWorld();
    const host = await world.add('Deepak');
    const guest = await world.add('Asha');
    const got: string[] = [];
    guest.channel('chat', chatSchema).on((message) => got.push(message.text));
    const hostChat = host.channel('chat', chatSchema);
    await pair(host, guest);
    hostChat.send({ text: 'hello', seq: 1 });
    await until(() => got.includes('hello'), 'arrives', 4000);
    await sleep(300);
    expect(got.filter((text) => text === 'hello')).toHaveLength(1);
    await world.leaveAll();
  }, 20000);

  it('a silently dead direct path loses nothing: the bus carries on, the healed path takes over', async () => {
    const world = makeWorld();
    const host = await world.add('Deepak');
    const guest = await world.add('Asha');
    const got: string[] = [];
    guest.channel('chat', chatSchema).on((message) => got.push(message.text));
    const hostChat = host.channel('chat', chatSchema);
    await pair(host, guest);
    const [a, b] = [host.transportRoom!.selfId, guest.transportRoom!.selfId];
    world.net.sim.kill(a, b);
    hostChat.send({ text: 'during', seq: 1 }); // a broadcast, before anyone notices
    await until(() => got.includes('during'), 'the bus copy arrives', 2000);
    await until(() => !host.isDirect(guest.me), 'the host sees the direct path as dead', 2000);
    world.net.sim.heal(a, b);
    await until(() => host.isDirect(guest.me) && guest.isDirect(host.me), 'direct again', 2000);
    hostChat.send({ text: 'after', seq: 2 });
    await until(() => got.includes('after'), 'after arrives');
    await sleep(200);
    expect(got).toEqual(['during', 'after']);
    await world.leaveAll();
  }, 20000);

  it('a member resumed in a NEW tab gets messages sent to it at once, while the old tab still looks alive (ask #10)', async () => {
    // The old tab closes without a goodbye: its direct path dies silently and
    // still counts as healthy for `healthMs`. The new tab is on the bus only.
    const world = makeWorld();
    const slow = { ...TIMING, healthMs: 4000 };
    const host = await world.add('Deepak', { timing: slow });
    const identity = await createEphemeralIdentity();
    const storage = createMemoryRoomStorage();
    const oldTab = await world.add('Asha', { identity, roomStorage: storage, timing: slow });
    const hostChat = host.channel('chat', chatSchema);
    await pair(host, oldTab);
    await until(() => storage.load()?.envelope != null, 'the guest stored the room');
    world.net.sim.kill(host.transportRoom!.selfId, oldTab.transportRoom!.selfId);
    world.bus.setOffline(1, true); // the old tab's relay socket is gone too
    const newTab = createPeerRoom({
      name: 'Asha',
      identity,
      transport: isolatedJoin,
      joinBus: world.bus.joinBus,
      directLinkRescue: false,
      roomStorage: storage,
      timing: slow,
    });
    const got: string[] = [];
    newTab.channel('chat', chatSchema).on((message) => got.push(message.text));
    expect(await newTab.resume()).toBe(true);
    await until(() => newTab.getSnapshot().online.has(host.me), 'the new tab sees the host', 4000);
    expect(host.isDirect(oldTab.me)).toBe(true); // the dead old path still looks alive
    hostChat.send({ text: 'lyrics', seq: 1 }, oldTab.me);
    await until(() => got.includes('lyrics'), 'the member-addressed message reaches the new tab', 1500);
    await newTab.leave();
    await world.leaveAll();
  }, 20000);
});

describe('clock sync', () => {
  it('a guest learns the host clock (offset + RTT) and schedules in room time', async () => {
    const world = makeWorld();
    const skew = 42_000;
    const host = await world.add('Deepak', { now: () => Date.now() + skew });
    const guest = await world.add('Asha');
    await pair(host, guest);
    const clock = guest.clock(host.me);
    expect(guest.clock(host.me)).toBe(clock);
    await clock.ready;
    expect(clock.rtt).not.toBeNull();
    expect(Math.abs(clock.offset! - skew)).toBeLessThanOrEqual(clock.rtt! / 2 + 5);
    expect(Math.abs(clock.now()! - (Date.now() + skew))).toBeLessThan(50);
    const roomTime = clock.now()! + 120;
    const fired = await new Promise<{ late: number; at: number }>((resolve) =>
      clock.scheduleAt(roomTime, (late) => resolve({ late, at: Date.now() })),
    );
    expect(fired.late).toBeGreaterThanOrEqual(0);
    expect(Math.abs(fired.at - clock.localTimeOf(roomTime)!)).toBeLessThan(60);
    // My own clock is room time when I am the host.
    const own = host.clock(host.me);
    await own.ready;
    expect(own.offset).toBe(0);
    clock.stop();
    expect(guest.clock(host.me)).not.toBe(clock);
    guest.clock(host.me).stop();
    await world.leaveAll();
  }, 20000);

  it('works over the relay bus too', async () => {
    const world = makeWorld({ direct: false });
    const host = await world.add('Deepak', { now: () => Date.now() - 5000 });
    const guest = await world.add('Asha');
    await pair(host, guest);
    const clock = guest.clock(host.me);
    await clock.ready;
    expect(Math.abs(clock.offset! + 5000)).toBeLessThanOrEqual(clock.rtt! / 2 + 5);
    clock.stop();
    await world.leaveAll();
  }, 20000);
});

describe('media', () => {
  it('each peer gets its OWN MediaStream object, and a reconnected peer a new one', async () => {
    const world = makeWorld();
    const host = await world.add('Deepak');
    const guest = await world.add('Asha');
    const arrived: { stream: FakeMediaStream; from: string | undefined; metadata: unknown }[] = [];
    guest.onStream((stream, from) => arrived.push({ stream: stream as unknown as FakeMediaStream, from: from.memberId, metadata: from.metadata }));
    await pair(host, guest);
    const source = new FakeMediaStream([fakeTrack('audio')]) as unknown as MediaStream;
    const send = host.sendStream(source, { metadata: { kind: 'music' } });
    await until(() => arrived.length === 1, 'the guest gets the stream');
    expect(arrived[0].from).toBe(host.me);
    expect(arrived[0].metadata).toEqual({ kind: 'music' });
    expect(arrived[0].stream).not.toBe(source);
    expect(arrived[0].stream.getTracks()).toEqual(source.getTracks());
    expect(send.peers).toHaveLength(1);

    // The direct connection drops and re-forms: a fresh stream object.
    const [a, b] = [host.transportRoom!.selfId, guest.transportRoom!.selfId];
    world.net.sim.drop(a, b);
    await until(() => send.peers.length === 0, 'the dead peer is forgotten');
    await world.net.sim.reconnect(a, b);
    await until(() => arrived.length === 2, 'sent again after the reconnect', 4000);
    expect(arrived[1].stream).not.toBe(arrived[0].stream);
    expect(world.net.sim.media.added.map((entry) => entry.stream).filter((s) => s === source)).toHaveLength(0);

    send.stop();
    expect(world.net.sim.media.removed).toHaveLength(1);
    expect(send.peers).toHaveLength(0);
    await world.leaveAll();
  }, 20000);

  it('a late joiner gets the running stream; `to` limits who gets it; the bus never carries media', async () => {
    const world = makeWorld();
    const host = await world.add('Deepak');
    const asha = await world.add('Asha');
    const got: string[] = [];
    asha.onStream(() => got.push('asha'));
    await pair(host, asha);
    const source = new FakeMediaStream([fakeTrack('audio')]) as unknown as MediaStream;
    const toAsha = host.sendStream(source, { to: asha.me });
    const everyone = host.sendStream(source);
    await until(() => got.length === 2, 'asha gets both');
    const ravi = await world.add('Ravi');
    ravi.onStream(() => got.push('ravi'));
    await ravi.join(host.getSnapshot().code!);
    await until(() => host.getSnapshot().requests.length === 1, 'ravi knocks', 6000);
    await host.approve(ravi.me);
    await until(() => got.includes('ravi'), 'the late joiner gets the everyone stream', 6000);
    await sleep(100);
    expect(got.filter((who) => who === 'ravi')).toHaveLength(1);
    toAsha.stop();
    everyone.stop();

    // No direct path at all: nothing is sent.
    const relayOnly = makeWorld({ direct: false });
    const h = await relayOnly.add('Deepak');
    const g = await relayOnly.add('Asha');
    await pair(h, g);
    const none = h.sendStream(source);
    await sleep(200);
    expect(none.peers).toHaveLength(0);
    none.stop();
    await relayOnly.leaveAll();
    await world.leaveAll();
  }, 30000);
});

describe('createChannel on a plain RoomSession', () => {
  it('works on the low-level session too', async () => {
    const net = createMemoryNetwork();
    const a = new RoomSession({ identity: await createEphemeralIdentity(), join: net.join, name: 'Deepak', handshakeTimeoutMs: 2000 });
    const b = new RoomSession({ identity: await createEphemeralIdentity(), join: net.join, name: 'Asha', handshakeTimeoutMs: 2000 });
    const got: string[] = [];
    createChannel(b, 'chat', chatSchema).on((message, from) => got.push(`${from.name}: ${message.text}`));
    const chat = createChannel(a, 'chat', chatSchema);
    const code = await a.create();
    await b.join(code);
    await until(() => a.getSnapshot().requests.length === 1, 'request', 6000);
    await a.approve(b.me);
    await until(() => b.inRoom && a.getSnapshot().online.size === 2, 'in', 6000);
    chat.send({ text: 'hi', seq: 1 });
    await until(() => got.length === 1, 'arrives');
    expect(got).toEqual(['Deepak: hi']);
    await a.leave();
    await b.leave();
  }, 20000);
});
