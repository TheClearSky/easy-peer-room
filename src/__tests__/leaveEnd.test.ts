/**
 * The owner leaving: a handover by default (what watch-together relies on),
 * or `leave({ end: true })`, which ends the room for everyone. Every 'gone'
 * says why (`left`, `dropped`, `ended`), in `onPeer` and in
 * `snapshot.departed`. An older client that does not know the `bye` message
 * ignores it: no handover, nothing breaks.
 */
import { describe, expect, it } from 'vitest';
import { createEphemeralIdentity } from '../room/identity';
import { createPeerRoom } from '../room/peerRoom';
import type { PeerEvent, PeerRoom, PeerRoomOptions } from '../room/peerRoom';
import { createMemoryBusNetwork } from '../room/relayBus';
import type { JoinBus } from '../room/relayBus';
import { createMemoryRoomStorage } from '../room/storage';
import { createMemoryNetwork } from '../room/transport';
import type { JoinTransport } from '../room/transport';
import { sleep, until } from './helpers/simulation';

const TIMING = { handshakeTimeoutMs: 2000, heartbeatMs: 40, healthMs: 200, presenceMs: 150, busPeerTimeoutMs: 1000 };

function makeWorld(options: { bus?: boolean } = {}) {
  const net = createMemoryNetwork({ media: true });
  const bus = createMemoryBusNetwork();
  const rooms: PeerRoom[] = [];
  /** A client from before `bye` existed: it never registers the action, on either path. */
  const oldTransport: JoinTransport = async (...args) => {
    const room = await net.join(...args);
    return { ...room, on: (action, handler) => (action === 'bye' ? undefined : room.on(action, handler)) };
  };
  const oldBus: JoinBus = (roomId, code, handlers) =>
    bus.joinBus(roomId, code, {
      ...handlers,
      onMessage: (plaintext) => {
        const action = (JSON.parse(plaintext) as { payload?: { action?: string } }).payload?.action;
        if (action !== 'bye') handlers.onMessage(plaintext);
      },
    });
  const add = async (name: string, extra: Partial<PeerRoomOptions> & { old?: boolean } = {}) => {
    const { old, ...rest } = extra;
    const room = createPeerRoom({
      name,
      identity: await createEphemeralIdentity(),
      transport: old ? oldTransport : net.join,
      joinBus: options.bus === false ? null : old ? oldBus : bus.joinBus,
      directLinkRescue: false,
      roomStorage: null,
      timing: TIMING,
      ...rest,
    });
    rooms.push(room);
    return room;
  };
  const leaveAll = async () => {
    for (const room of rooms) await room.leave();
  };
  return { net, bus, add, leaveAll };
}

async function admit(host: PeerRoom, code: string, ...guests: PeerRoom[]) {
  for (const guest of guests) {
    await guest.join(code);
    await until(() => host.getSnapshot().requests.some((request) => request.memberId === guest.me), `${guest.getSnapshot().me.name} knocks`, 6000);
    await host.approve(guest.me);
    await until(() => guest.getSnapshot().status.kind === 'in-room', `${guest.getSnapshot().me.name} in`, 6000);
  }
  const everyone = [host, ...guests];
  await until(() => everyone.every((room) => room.getSnapshot().online.size === everyone.length), 'everyone online', 6000);
}

const goneEvents = (room: PeerRoom) => {
  const events: Extract<PeerEvent, { type: 'gone' }>[] = [];
  room.onPeer((event) => {
    if (event.type === 'gone') events.push(event);
  });
  return events;
};

describe('the owner leaving', () => {
  it('is "left" even when the handover arrives last, after a last word over the relays', async () => {
    const world = makeWorld();
    const host = await world.add('Asha');
    // Everything reaches the guest at once, but room states are slow.
    let slow = false;
    const net = world.net;
    const guest = await world.add('Ravi', {
      transport: async (...args) => {
        const room = await net.join(...args);
        return {
          ...room,
          on: (action, handler) =>
            room.on(action, action === 'room-state' ? (data, from) => void sleep(slow ? 500 : 0).then(() => handler(data, from)) : handler),
        };
      },
      joinBus: (roomId, code, handlers) =>
        world.bus.joinBus(roomId, code, {
          ...handlers,
          onMessage: (plaintext) => {
            const action = (JSON.parse(plaintext) as { payload?: { action?: string } }).payload?.action;
            void sleep(slow && action === 'room-state' ? 500 : 0).then(() => handlers.onMessage(plaintext));
          },
        }),
    });
    const code = await host.create();
    await admit(host, code, guest);
    const hostId = host.me;
    const events = goneEvents(guest);
    slow = true;
    await host.leave();
    await until(() => guest.getSnapshot().room?.owner === guest.me, 'the handover is here', 6000);
    expect(guest.getSnapshot().departed.get(hostId)).toBe('left');
    expect(new Set(events.map((event) => event.reason))).toEqual(new Set(['left']));
    await world.leaveAll();
  });

  it('by default hands the room over; the others see the owner gone with reason "left"', async () => {
    const world = makeWorld();
    const host = await world.add('Deepak');
    const asha = await world.add('Asha');
    const code = await host.create();
    await admit(host, code, asha);
    const events = goneEvents(asha);
    const hostId = host.me;
    await host.leave();
    await until(() => asha.getSnapshot().room?.owner === asha.me, 'Asha owns the room now', 6000);
    await until(() => asha.getSnapshot().departed.get(hostId) === 'left', 'departed: left', 6000);
    expect(asha.getSnapshot().status.kind).toBe('in-room');
    expect(events.filter((event) => event.memberId === hostId).every((event) => event.reason === 'left')).toBe(true);
    expect(events.some((event) => event.memberId === hostId)).toBe(true);
    await world.leaveAll();
  }, 20000);

  it('leave({ end: true }) ends the room for everyone: status "ended", reason "ended", no new owner', async () => {
    const world = makeWorld();
    const host = await world.add('Deepak');
    const storage = createMemoryRoomStorage();
    const asha = await world.add('Asha', { roomStorage: storage });
    const ravi = await world.add('Ravi');
    const code = await host.create();
    await admit(host, code, asha, ravi);
    expect(storage.load()?.code).toBe(code);
    const ashaGone = goneEvents(asha);
    const raviGone = goneEvents(ravi);
    const hostId = host.me;
    await host.leave({ end: true });
    expect(host.getSnapshot().status.kind).toBe('idle');
    for (const guest of [asha, ravi]) {
      await until(() => guest.getSnapshot().status.kind === 'ended', `${guest.getSnapshot().me.name} sees the end`, 6000);
      expect(guest.getSnapshot().status).toEqual({ kind: 'ended', by: hostId });
      expect(guest.getSnapshot().room?.owner).toBe(hostId); // nobody took it over
      expect(guest.getSnapshot().notice).toBe('Deepak ended the room.');
      expect(guest.getSnapshot().departed.get(hostId)).toBe('ended');
      expect(guest.transportRoom).toBeNull(); // left the room's connections
    }
    expect(ashaGone.length).toBeGreaterThan(0);
    expect([...ashaGone, ...raviGone].every((event) => event.reason === 'ended')).toBe(true);
    expect(storage.load()).toBeNull(); // a reload does not resume an ended room
    // Nobody becomes owner of the empty room later either.
    await sleep(300);
    expect(asha.getSnapshot().status.kind).toBe('ended');
    expect(asha.getSnapshot().room?.owner).toBe(hostId);
    await world.leaveAll();
  }, 20000);

  it('end from a member who is not the owner is a plain leave (reason "left")', async () => {
    const world = makeWorld();
    const host = await world.add('Deepak');
    const asha = await world.add('Asha');
    const ravi = await world.add('Ravi');
    const code = await host.create();
    await admit(host, code, asha, ravi);
    const hostGone = goneEvents(host);
    const raviGone = goneEvents(ravi);
    const ashaId = asha.me;
    await asha.leave({ end: true });
    await until(() => host.getSnapshot().departed.get(ashaId) === 'left', 'host: Asha left', 6000);
    await until(() => ravi.getSnapshot().departed.get(ashaId) === 'left', 'Ravi: Asha left', 6000);
    expect(host.getSnapshot().status.kind).toBe('in-room');
    expect(ravi.getSnapshot().status.kind).toBe('in-room');
    expect(host.getSnapshot().room?.members[ashaId]).toBeUndefined();
    expect([...hostGone, ...raviGone].filter((event) => event.memberId === ashaId).every((event) => event.reason === 'left')).toBe(true);
    await world.leaveAll();
  }, 20000);

  it('a lost connection is "dropped", and a member who comes back is no longer departed', async () => {
    const world = makeWorld({ bus: false });
    const host = await world.add('Deepak');
    const asha = await world.add('Asha');
    const code = await host.create();
    await admit(host, code, asha);
    const events = goneEvents(host);
    world.net.sim.drop(host.transportRoom!.selfId, asha.transportRoom!.selfId);
    await until(() => host.getSnapshot().departed.get(asha.me) === 'dropped', 'dropped', 6000);
    expect(events.find((event) => event.memberId === asha.me)?.reason).toBe('dropped');
    expect(host.getSnapshot().room?.members[asha.me]).toBeDefined(); // still in the room
    void world.net.sim.reconnect(host.transportRoom!.selfId, asha.transportRoom!.selfId);
    await until(() => host.getSnapshot().online.has(asha.me), 'back online', 6000);
    expect(host.getSnapshot().departed.has(asha.me)).toBe(false);
    await world.leaveAll();
  }, 20000);
});

describe('an older client', () => {
  it('ignores the end safely: stays in the room, nobody is handed an empty room', async () => {
    const world = makeWorld();
    const host = await world.add('Deepak');
    const old = await world.add('Old', { old: true });
    const fresh = await world.add('Asha');
    const code = await host.create();
    await admit(host, code, old, fresh);
    const before = old.getSnapshot().room!;
    const hostId = host.me;
    await host.leave({ end: true });
    await until(() => fresh.getSnapshot().status.kind === 'ended', 'the new client sees the end', 6000);
    await until(() => !old.getSnapshot().online.has(hostId), 'the old client sees the owner go', 6000);
    await sleep(300);
    const after = old.getSnapshot();
    expect(after.status.kind).toBe('in-room'); // as before this release: the owner merely went away
    expect(after.room?.owner).toBe(hostId); // no handover was published
    expect(after.room?.epoch).toBe(before.epoch);
    expect(after.departed.get(hostId)).toBe('dropped'); // it never heard why
    await world.leaveAll();
  }, 20000);
});
