/**
 * 0.0.3: after a ONE-SIDED `restartTransport()`, the other side may still
 * hold the old connection open (real WebRTC keeps it "live" until it times
 * out, and Trystero ignores fresh offers from that peer meanwhile). The
 * restarting side now sends a notice over the bus; the other side closes its
 * connections to that member that are older than the notice, so a fresh one
 * forms at once. `waitForDirect()` is "the path is back".
 */
import { describe, expect, it } from 'vitest';
import { createEphemeralIdentity } from '../room/identity';
import { createMemoryBusNetwork } from '../room/relayBus';
import type { MakeRescue } from '../room/session';
import { RoomSession } from '../room/session';
import { createMemoryNetwork } from '../room/transport';
import type { JoinTransport, TransportRoom } from '../room/transport';
import { sleep, until } from './helpers/simulation';

const TIMING = { handshakeTimeoutMs: 2000, heartbeatMs: 40, healthMs: 200, presenceMs: 150, busPeerTimeoutMs: 1000 };

describe('restart notice and waitForDirect (0.0.3)', () => {
  it("closes the other side's stale connection to a member that restarted, never the fresh one", async () => {
    const net = createMemoryNetwork();
    const bus = createMemoryBusNetwork();
    const closed: string[] = [];
    // The host's transport hides peer leaves (a stale connection that still
    // looks open) until the host itself closes the peer.
    const staleJoin: JoinTransport = async (...args) => {
      const room = await net.join(...args);
      return {
        ...room,
        selfId: room.selfId,
        onPeerLeave: (handler) => room.onPeerLeave((peerId) => closed.includes(peerId) && handler(peerId)),
        closePeer: (peerId) => {
          closed.push(peerId);
          room.closePeer(peerId);
        },
      } satisfies TransportRoom;
    };
    const host = await createEphemeralIdentity().then(
      (identity) => new RoomSession({ identity, name: 'Host', join: staleJoin, joinBus: bus.joinBus, ...TIMING }),
    );
    const guest = await createEphemeralIdentity().then(
      (identity) => new RoomSession({ identity, name: 'Guest', join: net.join, joinBus: bus.joinBus, ...TIMING }),
    );
    const code = await host.create();
    await guest.join(code);
    await until(() => host.getSnapshot().requests.length === 1, 'the knock', 6000);
    await host.approve(guest.me);
    await until(() => guest.inRoom && host.isDirect(guest.me), 'guest in, direct', 6000);
    const oldGuestPeer = guest.transportRoom!.selfId;
    await sleep(1200); // older than the notice margin

    expect(await guest.restartTransport()).toBe(true);
    const newGuestPeer = guest.transportRoom!.selfId;
    expect(newGuestPeer).not.toBe(oldGuestPeer);

    expect(await host.waitForDirect(guest.me, 5000)).toBe(true);
    expect(await guest.waitForDirect(host.me, 5000)).toBe(true);
    await until(() => closed.includes(oldGuestPeer), 'host closed the old connection', 3000);
    expect(closed).not.toContain(newGuestPeer);
    await guest.leave();
    await host.leave();
  }, 20000);

  it('the new rescue after a restart is armed with quickStart; the first one is not', async () => {
    const net = createMemoryNetwork();
    const bus = createMemoryBusNetwork();
    const armed: boolean[] = [];
    const rescue: MakeRescue = (deps) => {
      armed.push(!!deps.quickStart);
      return {
        room: {
          selfId: `link:${deps.selfId}`,
          send: async () => {},
          on: () => {},
          onPeerJoin: () => {},
          onPeerLeave: () => {},
          peers: () => [],
          closePeer: () => {},
          leave: async () => {},
          media: null,
        },
        onSignal() {},
        notePresence() {},
        async stop() {},
      };
    };
    const host = await createEphemeralIdentity().then(
      (identity) => new RoomSession({ identity, name: 'Host', join: net.join, joinBus: bus.joinBus, rescue, ...TIMING }),
    );
    await host.create();
    await until(() => host.inRoom, 'in the room', 6000);
    expect(await host.restartTransport()).toBe(true);
    expect(armed).toEqual([false, true]);
    await host.leave();
  }, 15000);

  it('waitForDirect resolves false after its timeout when no direct path comes', async () => {
    const net = createMemoryNetwork();
    const bus = createMemoryBusNetwork();
    const host = await createEphemeralIdentity().then(
      (identity) => new RoomSession({ identity, name: 'Host', join: net.join, joinBus: bus.joinBus, ...TIMING }),
    );
    await host.create();
    const started = Date.now();
    expect(await host.waitForDirect('nobody-here', 300)).toBe(false);
    expect(Date.now() - started).toBeGreaterThanOrEqual(290);
    await host.leave();
  }, 10000);
});
