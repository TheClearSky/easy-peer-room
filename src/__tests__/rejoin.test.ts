/**
 * Leaving on purpose and coming back: the room has forgotten the earlier
 * "let in", so it is a new knock, shown to whoever may answer it. (It used to
 * be accepted on the old decision while the room state no longer had the
 * person: they waited for ever and nobody was asked.)
 */
import { describe, expect, it, vi } from 'vitest';
import { createEphemeralIdentity } from '../room/identity';
import type { Identity } from '../room/identity';
import { createPeerRoom } from '../room/peerRoom';
import type { PeerRoom, PeerRoomOptions } from '../room/peerRoom';
import { createMemoryBusNetwork } from '../room/relayBus';
import type { JoinBus } from '../room/relayBus';
import { createMemoryRoomStorage } from '../room/storage';
import { createMemoryNetwork } from '../room/transport';
import type { JoinTransport } from '../room/transport';
import { sleep, until } from './helpers/simulation';

const TIMING = { handshakeTimeoutMs: 3000, heartbeatMs: 40, healthMs: 200, presenceMs: 150, busPeerTimeoutMs: 1000 };

/** Which paths the people have: both, WebRTC alone, or the relay bus alone. */
type Paths = 'both' | 'direct' | 'bus';

function makeWorld(paths: Paths = 'both') {
  const net = createMemoryNetwork({ media: true });
  const bus = createMemoryBusNetwork();
  const rooms: PeerRoom[] = [];
  let islands = 0;
  const alone: JoinTransport = (roomId, ...rest) => net.join(`${roomId}:${(islands += 1)}`, ...rest);
  const add = async (name: string, extra: Partial<PeerRoomOptions> = {}) => {
    const room = createPeerRoom({
      name,
      identity: extra.identity ?? (await createEphemeralIdentity()),
      transport: paths === 'bus' ? alone : net.join,
      joinBus: paths === 'direct' ? null : bus.joinBus,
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
  return { add, leaveAll };
}

const asks = (host: PeerRoom, guest: PeerRoom) => host.getSnapshot().requests.some((request) => request.memberId === guest.me);
const isIn = (room: PeerRoom) => room.getSnapshot().status.kind === 'in-room';
const knows = (room: PeerRoom, guest: PeerRoom) => room.getSnapshot().room?.members[guest.me] !== undefined;

async function letIn(host: PeerRoom, code: string, guest: PeerRoom, what: string) {
  await guest.join(code);
  await until(() => asks(host, guest), `${what}: the knock is shown`, 3000);
  await host.approve(guest.me);
  await until(() => isIn(guest) && knows(guest, guest), `${what}: in`, 3000);
}

describe.each<Paths>(['both', 'direct', 'bus'])('leaving and joining again (%s)', (paths) => {
  it('in the same page, again and again', async () => {
    const world = makeWorld(paths);
    const host = await world.add('Asha');
    const guest = await world.add('Ravi');
    const code = await host.create();
    await letIn(host, code, guest, 'first');
    for (const again of ['second', 'third']) {
      await guest.leave();
      await until(() => !knows(host, guest), 'the host sees them gone', 3000);
      await letIn(host, code, guest, again);
    }
    await world.leaveAll();
  }, 30_000);

  it('in a new page, with a second guest in the room', async () => {
    const world = makeWorld(paths);
    const identity: Identity = await createEphemeralIdentity();
    const host = await world.add('Asha');
    const other = await world.add('Meera');
    const guest = await world.add('Ravi', { identity });
    const code = await host.create();
    await letIn(host, code, other, 'the other guest');
    await letIn(host, code, guest, 'first');
    await until(() => knows(other, guest), 'the other guest knows', 3000);
    await guest.leave();
    await until(() => !knows(host, guest) && !knows(other, guest), 'everybody sees them gone', 3000);
    const back = await world.add('Ravi', { identity });
    await letIn(host, code, back, 'back');
    await until(() => knows(other, back), 'the other guest knows again', 3000);
    expect(other.getSnapshot().status.kind).toBe('in-room');
    await world.leaveAll();
  }, 30_000);
});

describe('a knock that is over', () => {
  it('goes when the joiner closes the page, with the relay bus as the only path', async () => {
    const world = makeWorld('bus');
    const host = await world.add('Asha');
    const guest = await world.add('Ravi');
    const code = await host.create();
    await guest.join(code);
    await until(() => asks(host, guest), 'the knock is shown', 3000);
    await guest.leave();
    await until(() => !asks(host, guest), 'the knock is gone', 3000);
    await world.leaveAll();
  });

  it('goes when a joiner on the bus falls silent without a goodbye', async () => {
    const net = createMemoryBusNetwork();
    const transport = createMemoryNetwork();
    const make = async (name: string, at: string) =>
      createPeerRoom({
        name,
        identity: await createEphemeralIdentity(),
        transport: (roomId, ...rest) => transport.join(roomId + at, ...rest),
        joinBus: net.joinBus,
        directLinkRescue: false,
        roomStorage: null,
        timing: TIMING,
      });
    const host = await make('Asha', 'a');
    const guest = await make('Ravi', 'b');
    await guest.join(await host.create());
    await until(() => asks(host, guest), 'the knock is shown', 3000);
    net.setOffline(1, true);
    await sleep(500);
    expect(asks(host, guest)).toBe(true); // a short silence is nothing
    await until(() => !asks(host, guest), 'the knock is gone', 3000);
    net.setOffline(1, false);
    await until(() => asks(host, guest), 'back, and asking again', 3000);
    await guest.leave();
    await host.leave();
  });

  it('is not shown again when relays repeat the last seconds, newest first, to a reloaded page', async () => {
    const bus = createMemoryBusNetwork();
    const past: string[] = [];
    let replay = false;
    const joinBus: JoinBus = async (roomId, code, handlers) => {
      const inner = await bus.joinBus(roomId, code, handlers);
      if (replay) for (const plaintext of [...past].reverse()) setTimeout(() => handlers.onMessage(plaintext), 0);
      return {
        send: (plaintext) => {
          past.push(plaintext);
          inner.send(plaintext);
        },
        leave: () => inner.leave(),
      };
    };
    const world = makeWorld();
    const identity = await createEphemeralIdentity();
    const roomStorage = createMemoryRoomStorage();
    const host = await world.add('Asha', { identity, roomStorage, joinBus });
    const guest = await world.add('Ravi', { joinBus });
    const code = await host.create();
    await letIn(host, code, guest, 'first');
    const stored = () => roomStorage.load();
    await guest.leave();
    await until(() => !knows(host, guest), 'the host sees them gone', 3000);
    const kept = stored();
    await host.leave({ silent: true });
    roomStorage.save(kept);
    replay = true;
    const reloaded = await world.add('Asha', { identity, roomStorage, joinBus });
    expect(await reloaded.resume()).toBe(true);
    for (let i = 0; i < 20; i += 1) {
      expect(asks(reloaded, guest)).toBe(false);
      await sleep(25);
    }
    // Really coming back is still seen.
    replay = false;
    await letIn(reloaded, code, guest, 'really back');
    await world.leaveAll();
  });
});

describe('removing somebody', () => {
  it('for good: they cannot come back, and their tab keeps no room to resume', async () => {
    const world = makeWorld();
    const roomStorage = createMemoryRoomStorage();
    const host = await world.add('Asha');
    const guest = await world.add('Ravi', { roomStorage });
    const code = await host.create();
    await letIn(host, code, guest, 'first');
    expect(roomStorage.load()).not.toBeNull();
    await host.kick(guest.me);
    await until(() => guest.getSnapshot().status.kind === 'kicked', 'told', 3000);
    await sleep(100);
    expect(roomStorage.load()).toBeNull();
    await guest.join(code);
    // Refused at the door, or told by the room's state: whichever is first.
    await until(() => ['rejected', 'kicked'].includes(guest.getSnapshot().status.kind), 'turned away', 3000);
    expect(asks(host, guest)).toBe(false);
    await world.leaveAll();
  });

  it('with ban: false they may knock again', async () => {
    const world = makeWorld();
    const host = await world.add('Asha');
    const guest = await world.add('Ravi');
    const code = await host.create();
    await letIn(host, code, guest, 'first');
    await host.kick(guest.me, { ban: false });
    await until(() => guest.getSnapshot().status.kind === 'kicked', 'told', 3000);
    await letIn(host, code, guest, 'again');
    await host.kick(host.me, { ban: false });
    expect(host.getSnapshot().room?.owner).toBe(host.me);
    await guest.kick(host.me);
    expect(knows(guest, host)).toBe(true);
    await world.leaveAll();
  });
});

describe('leave({ silent: true })', () => {
  it('is a dropped connection to the others; coming back needs no knock', async () => {
    const world = makeWorld();
    const host = await world.add('Asha');
    const guest = await world.add('Ravi');
    const code = await host.create();
    await letIn(host, code, guest, 'first');
    await guest.leave({ silent: true });
    await until(() => host.getSnapshot().departed.get(guest.me) === 'dropped', 'dropped, not left', 3000);
    expect(knows(host, guest)).toBe(true);
    await guest.join(code);
    await until(() => isIn(guest), 'in again', 3000);
    expect(asks(host, guest)).toBe(false);
    await world.leaveAll();
  });
});

describe('messages that were still being checked', () => {
  it('when I left do not count in the room I join next', async () => {
    const world = makeWorld('direct');
    const host = await world.add('Asha');
    const guest = await world.add('Ravi');
    const code = await host.create();
    await letIn(host, code, guest, 'first');
    // The host's next room state arrives, and its signature takes a while.
    const verify = crypto.subtle.verify.bind(crypto.subtle);
    let checked!: () => void;
    const slow = new Promise<void>((resolve) => (checked = resolve));
    const spy = vi.spyOn(crypto.subtle, 'verify').mockImplementationOnce(async (...args) => {
      const good = await verify(...(args as Parameters<typeof verify>));
      await slow;
      return good;
    });
    host.session!.setShareDefault('nobody');
    await until(() => spy.mock.calls.length > 0, 'it is being checked', 3000);
    await guest.leave({ silent: true });
    // Back in the same room; the check ends just as that begins.
    const digest = crypto.subtle.digest.bind(crypto.subtle);
    const digests = vi.spyOn(crypto.subtle, 'digest').mockImplementation(async (...args) => {
      checked();
      await sleep(20);
      return digest(...(args as Parameters<typeof digest>));
    });
    const joined = guest.join(code);
    await sleep(60);
    digests.mockRestore();
    spy.mockRestore();
    await joined;
    await until(() => isIn(guest), 'in again', 3000);
    expect(guest.getSnapshot().room?.shareDefault).toBe('nobody');
    await world.leaveAll();
  });
});

describe('a member without any room state', () => {
  it('gets it on their next sign of life when every copy until then was lost', async () => {
    const bus = createMemoryBusNetwork();
    const transport = createMemoryNetwork();
    let lose = true;
    let lost = 0;
    const make = async (name: string, at: string, joinBus: JoinBus) =>
      createPeerRoom({
        name,
        identity: await createEphemeralIdentity(),
        transport: (roomId, ...rest) => transport.join(roomId + at, ...rest),
        joinBus,
        directLinkRescue: false,
        roomStorage: null,
        timing: TIMING,
      });
    const host = await make('Asha', 'a', bus.joinBus);
    const guest = await make('Ravi', 'b', (roomId, code, handlers) =>
      bus.joinBus(roomId, code, {
        ...handlers,
        onMessage: (plaintext) => {
          if (lose && (JSON.parse(plaintext) as { payload?: { action?: string } }).payload?.action === 'room-state') lost += 1;
          else handlers.onMessage(plaintext);
        },
      }),
    );
    await guest.join(await host.create());
    await until(() => asks(host, guest), 'the knock is shown', 3000);
    await host.approve(guest.me);
    await sleep(700);
    expect(lost).toBeGreaterThan(1);
    expect(isIn(guest)).toBe(false);
    lose = false;
    await until(() => isIn(guest), 'in', 3000);
    await guest.leave();
    await host.leave();
  });
});

describe('an approver who is not the owner', () => {
  it('is asked again too, and can let them in again', async () => {
    const world = makeWorld();
    const host = await world.add('Asha');
    const approver = await world.add('Meera');
    const guest = await world.add('Ravi');
    const code = await host.create();
    await letIn(host, code, approver, 'the approver');
    host.session!.setApprover(approver.me, true);
    await until(() => approver.getSnapshot().room?.approvers.includes(approver.me) === true, 'appointed', 3000);
    await letIn(approver, code, guest, 'first');
    await guest.leave();
    await until(() => !knows(host, guest) && !knows(approver, guest), 'gone everywhere', 3000);
    await letIn(approver, code, guest, 'again');
    await until(() => knows(host, guest), 'the owner has them', 3000);
    await world.leaveAll();
  });
});

it('mediaRoom is the peer connections and streams, while connected', async () => {
  const world = makeWorld();
  const host = await world.add('Asha');
  expect(host.mediaRoom).toBeNull();
  await host.create();
  expect(typeof host.mediaRoom?.getPeers).toBe('function');
  await world.leaveAll();
  expect(host.mediaRoom).toBeNull();
});
