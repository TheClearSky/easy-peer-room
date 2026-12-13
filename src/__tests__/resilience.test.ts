/**
 * Session-level network simulations, moved from watch-together's
 * resilience.test.ts ("a member whose relay socket was down …") and
 * control.test.ts ("a missed handover"). Their bodies are unchanged; the
 * worlds they run in are the same minus the app's ShareController (neither
 * test used it). In-memory WebRTC + in-memory relay bus, with the network's
 * sim controls.
 */
import { describe, expect, it } from 'vitest';
import { createEphemeralIdentity } from '../room/identity';
import type { Identity } from '../room/identity';
import { RoomSession } from '../room/session';
import { createMemoryBusNetwork } from '../room/relayBus';
import { createMemoryNetwork } from '../room/transport';
import type { JoinTransport, TransportRoom } from '../room/transport';
import { sleep, until } from './helpers/simulation';

// ── the resilience world (watch-together resilience.test.ts) ──

const TIMING = { heartbeatMs: 40, healthMs: 200 };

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

type Member = Awaited<ReturnType<typeof makeWorld>>['add'] extends (...args: never[]) => Promise<infer M> ? M : never;

async function makeWorld(options: { direct: boolean }) {
  const net = createMemoryNetwork();
  const bus = createMemoryBusNetwork();
  const add = async (name: string, identity?: Identity) => {
    const id = identity ?? (await createEphemeralIdentity());
    const session = new RoomSession({
      identity: id,
      join: options.direct ? net.join : isolatedJoin,
      joinBus: bus.joinBus,
      name,
      handshakeTimeoutMs: 2000,
      ...TIMING,
    });
    return { name, session, id: id.memberId, identity: id, selfId: () => session.transportRoom!.selfId };
  };
  return { net, bus, add };
}

async function admitted(owner: Member, guest: Member) {
  const code = await owner.session.create();
  await guest.session.join(code);
  await until(() => owner.session.getSnapshot().requests.length === 1, 'join request', 6000);
  await owner.session.approve(guest.id);
  await until(() => guest.session.getSnapshot().status.kind === 'in-room', 'guest in', 6000);
  await until(() => owner.session.getSnapshot().online.size === 2 && guest.session.getSnapshot().online.size === 2, 'both online', 6000);
  return code;
}

describe('resilience simulations', () => {
  it('a member whose relay socket was down while the room changed is resynced when back', async () => {
    const world = await makeWorld({ direct: false });
    const deepak = await world.add('Deepak');
    const asha = await world.add('Asha');
    await admitted(deepak, asha);
    world.bus.setOffline(1, true); // Asha's socket dies
    deepak.session.setShareRule(asha.id, 'deny');
    await sleep(300);
    expect(asha.session.getSnapshot().room?.shareRules[asha.id]).toBeUndefined(); // she missed it
    world.bus.setOffline(1, false); // back: she announces herself, Deepak sees she is behind
    await until(() => asha.session.getSnapshot().room?.shareRules[asha.id] === 'deny', 'Asha resynced', 4000);
    await deepak.session.leave();
    await asha.session.leave();
  }, 20000);
});

// ── the control world (watch-together control.test.ts) ──

const CONTROL_TIMING = { heartbeatMs: 40, healthMs: 200, presenceMs: 150, busPeerTimeoutMs: 1000 };

async function makeControlWorld() {
  const net = createMemoryNetwork();
  const bus = createMemoryBusNetwork();
  const add = async (name: string) => {
    const identity = await createEphemeralIdentity();
    const session = new RoomSession({ identity, join: net.join, joinBus: bus.joinBus, name, handshakeTimeoutMs: 2000, ...CONTROL_TIMING });
    return { name, session, id: identity.memberId, selfId: () => session.transportRoom!.selfId };
  };
  return { net, bus, add };
}
type ControlMember = Awaited<ReturnType<Awaited<ReturnType<typeof makeControlWorld>>['add']>>;

async function room(owner: ControlMember, ...guests: ControlMember[]) {
  const code = await owner.session.create();
  for (const guest of guests) {
    await guest.session.join(code);
    await until(() => owner.session.getSnapshot().requests.some((r) => r.memberId === guest.id), `${guest.name} asks`, 6000);
    await owner.session.approve(guest.id);
    await until(() => guest.session.getSnapshot().status.kind === 'in-room', `${guest.name} in`, 6000);
  }
  const everyone = [owner, ...guests];
  await until(() => everyone.every((m) => m.session.getSnapshot().online.size === everyone.length), 'all online', 8000);
  return code;
}

async function leaveAll(...members: ControlMember[]) {
  for (const member of members) await member.session.leave();
}

describe('a missed handover', () => {
  it('a member offline during "Make owner" accepts the new owner when back', async () => {
    const world = await makeControlWorld();
    const a = await world.add('Deepak');
    const c = await world.add('Asha');
    const d = await world.add('Ravi');
    await room(a, c, d);
    // Ravi drops off completely (direct paths and relay socket).
    world.net.sim.kill(a.selfId(), d.selfId());
    world.net.sim.kill(c.selfId(), d.selfId());
    world.bus.setOffline(2, true);
    await until(() => a.session.routeTo(d.id).length === 0 && c.session.routeTo(d.id).length === 0, 'ravi unreachable', 6000);
    await a.session.transferOwnership(c.id);
    await until(() => c.session.getSnapshot().room?.owner === c.id && a.session.getSnapshot().room?.owner === c.id, 'handover done', 6000);
    // The new owner changes something after the handover (signed by Asha).
    c.session.setApprover(a.id, true);
    await sleep(300);
    expect(d.session.getSnapshot().room?.owner).toBe(a.id);
    // Ravi is back.
    world.bus.setOffline(2, false);
    world.net.sim.heal(a.selfId(), d.selfId());
    world.net.sim.heal(c.selfId(), d.selfId());
    await until(() => d.session.getSnapshot().room?.owner === c.id, 'ravi accepts the new owner', 8000);
    await until(() => d.session.getSnapshot().room?.version === c.session.getSnapshot().room?.version, 'ravi has the new owner’s latest state', 8000);
    await leaveAll(a, c, d);
  }, 30000);
});
