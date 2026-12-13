/**
 * 0.0.3: the page coming back into view (visibilitychange -> visible, or a
 * pageshow) counts as a network change: the session tells the rescue, which
 * retries now and nudges the other side, instead of waiting out its backoff.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createEphemeralIdentity } from '../room/identity';
import { createMemoryBusNetwork } from '../room/relayBus';
import type { MakeRescue } from '../room/session';
import { RoomSession } from '../room/session';
import { createMemoryNetwork } from '../room/transport';
import type { TransportRoom } from '../room/transport';
import { until } from './helpers/simulation';

const TIMING = { handshakeTimeoutMs: 2000, heartbeatMs: 40, healthMs: 200, presenceMs: 150, busPeerTimeoutMs: 1000 };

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

describe('page shown again (0.0.3)', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('a page shown again tells the rescue (once per show, never while hidden), and stops listening after leave', async () => {
    const win = new EventTarget();
    const doc = Object.assign(new EventTarget(), { visibilityState: 'visible' as DocumentVisibilityState });
    vi.stubGlobal('window', win);
    vi.stubGlobal('document', doc);

    let changes = 0;
    const rescue: MakeRescue = (deps) => ({
      room: emptyRoom(`link:${deps.selfId}`),
      onSignal() {},
      notePresence() {},
      networkChanged() {
        changes += 1;
      },
      async stop() {},
    });
    const net = createMemoryNetwork();
    const bus = createMemoryBusNetwork();
    const host = await createEphemeralIdentity().then(
      (identity) => new RoomSession({ identity, name: 'Host', join: net.join, joinBus: bus.joinBus, rescue, ...TIMING }),
    );
    await host.create();
    await until(() => host.inRoom, 'in the room', 6000);

    doc.visibilityState = 'hidden';
    doc.dispatchEvent(new Event('visibilitychange'));
    expect(changes).toBe(0);

    doc.visibilityState = 'visible';
    doc.dispatchEvent(new Event('visibilitychange'));
    expect(changes).toBe(1);

    win.dispatchEvent(new Event('pageshow'));
    expect(changes).toBe(2);

    await host.leave();
    doc.dispatchEvent(new Event('visibilitychange'));
    win.dispatchEvent(new Event('pageshow'));
    expect(changes).toBe(2);
  }, 15000);
});
