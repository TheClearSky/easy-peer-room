/**
 * Stream stats: the getStats() audio fields, receive side (`room.streamStats`)
 * and send side (`sendStream(...).stats`). Null without a direct connection.
 * The memory network has no RTCPeerConnection, so the connections here are
 * stand-ins that return a recorded-shape report.
 */
import { describe, expect, it } from 'vitest';
import { createEphemeralIdentity } from '../room/identity';
import { createPeerRoom } from '../room/peerRoom';
import type { PeerRoom } from '../room/peerRoom';
import { createMemoryBusNetwork } from '../room/relayBus';
import { audioStatsOf } from '../room/streamStats';
import { createMemoryNetwork } from '../room/transport';
import type { JoinTransport, TransportRoom } from '../room/transport';
import { FakeMediaStream, fakeTrack, installMediaFakes, until } from './helpers/simulation';

installMediaFakes();

const TIMING = { handshakeTimeoutMs: 2000, heartbeatMs: 40, healthMs: 200, presenceMs: 150, busPeerTimeoutMs: 1000 };

/** The shape Chrome reports for an audio receiver and sender (trimmed). */
const receiverReport = () =>
  new Map<string, Record<string, unknown>>([
    ['T1', { id: 'T1', type: 'transport', selectedCandidatePairId: 'CP1' }],
    ['CP1', { id: 'CP1', type: 'candidate-pair', currentRoundTripTime: 0.004 }],
    ['IV', { id: 'IV', type: 'inbound-rtp', kind: 'video', packetsReceived: 9000 }],
    [
      'IA',
      {
        id: 'IA',
        type: 'inbound-rtp',
        kind: 'audio',
        jitterBufferDelay: 48,
        jitterBufferEmittedCount: 960_000,
        packetsLost: 3,
        packetsReceived: 2000,
        remoteId: 'RO',
      },
    ],
    ['RO', { id: 'RO', type: 'remote-outbound-rtp', kind: 'audio' }],
  ]);
const senderReport = (trackId: string) =>
  new Map<string, Record<string, unknown>>([
    ['CP1', { id: 'CP1', type: 'candidate-pair', nominated: true, state: 'succeeded', currentRoundTripTime: 0.004 }],
    ['MS', { id: 'MS', type: 'media-source', kind: 'audio', trackIdentifier: trackId }],
    ['MO', { id: 'MO', type: 'media-source', kind: 'audio', trackIdentifier: 'another-track' }],
    ['OA', { id: 'OA', type: 'outbound-rtp', kind: 'audio', packetsSent: 2100, mediaSourceId: 'MS', remoteId: 'RI' }],
    ['OB', { id: 'OB', type: 'outbound-rtp', kind: 'audio', packetsSent: 9999, mediaSourceId: 'MO', remoteId: 'RB' }],
    ['RI', { id: 'RI', type: 'remote-inbound-rtp', kind: 'audio', roundTripTime: 0.012, packetsLost: 5 }],
    ['RB', { id: 'RB', type: 'remote-inbound-rtp', kind: 'audio', roundTripTime: 0.5, packetsLost: 500 }],
  ]);

describe('audioStatsOf', () => {
  it('receive side: jitter buffer (and its average in ms), round trip, loss', () => {
    expect(audioStatsOf(receiverReport(), 'receive')).toEqual({
      jitterBufferDelay: 48,
      jitterBufferEmittedCount: 960_000,
      jitterBufferMs: 0.05,
      jitterBufferMsRecent: null,
      roundTripTime: 0.004, // remote-outbound has none: the selected candidate pair
      packetsLost: 3,
      packetsReceived: 2000,
    });
  });

  it('send side: the receiver-reported round trip and loss of THIS stream; receiver-only fields are null', () => {
    expect(audioStatsOf(senderReport('track-1'), 'send', ['track-1'])).toEqual({
      jitterBufferDelay: null,
      jitterBufferEmittedCount: null,
      jitterBufferMs: null,
      jitterBufferMsRecent: null,
      roundTripTime: 0.012,
      packetsLost: 5,
      packetsReceived: null,
    });
  });

  it('an empty report gives nulls', () => {
    expect(Object.values(audioStatsOf(new Map(), 'receive')).every((value) => value === null)).toBe(true);
  });
});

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

async function pairUp(direct: boolean) {
  const net = createMemoryNetwork({ media: true });
  const bus = createMemoryBusNetwork();
  const make = async (name: string) =>
    createPeerRoom({
      name,
      identity: await createEphemeralIdentity(),
      transport: direct ? net.join : isolatedJoin,
      joinBus: bus.joinBus,
      directLinkRescue: false,
      roomStorage: null,
      timing: TIMING,
    });
  const host = await make('Deepak');
  const guest = await make('Asha');
  const code = await host.create();
  await guest.join(code);
  await until(() => host.getSnapshot().requests.length === 1, 'knock', 6000);
  await host.approve(guest.me);
  await until(() => host.getSnapshot().online.size === 2 && guest.getSnapshot().online.size === 2, 'both online', 6000);
  return { host, guest };
}

/** Give a room's media a peer connection per peer id (the memory network has none). */
function withConnections(room: PeerRoom, report: () => Map<string, Record<string, unknown>>) {
  const media = room.transportRoom!.media as { getPeers(): Record<string, unknown> };
  media.getPeers = () => Object.fromEntries(room.transportRoom!.peers().map((peerId) => [peerId, { getStats: async () => report() }]));
}

describe('room.streamStats and StreamSend.stats', () => {
  it('read the direct connection to a member', async () => {
    const { host, guest } = await pairUp(true);
    const track = fakeTrack('audio');
    const sending = host.sendStream(new FakeMediaStream([track]) as unknown as MediaStream);
    await until(() => sending.peers.length === 1, 'sent');
    withConnections(guest, receiverReport);
    withConnections(host, () => senderReport(track.id));
    expect(await guest.streamStats(host.me)).toMatchObject({ jitterBufferMs: 0.05, packetsReceived: 2000, packetsLost: 3 });
    expect(await sending.stats(guest.me)).toMatchObject({ roundTripTime: 0.012, packetsLost: 5 });
    expect(await sending.stats('nobody-like-that')).toBeNull();
    expect(await guest.streamStats('nobody-like-that')).toBeNull();
    sending.stop();
    expect(await sending.stats(guest.me)).toBeNull(); // no longer sent to them
    await host.leave();
    await guest.leave();
    expect(await guest.streamStats(host.me)).toBeNull(); // no room, no connection
  }, 20000);

  it('are null for a member reachable only over the relays', async () => {
    const { host, guest } = await pairUp(false);
    expect(guest.isDirect(host.me)).toBe(false);
    expect(await guest.streamStats(host.me)).toBeNull();
    const sending = host.sendStream(new FakeMediaStream([fakeTrack('audio')]) as unknown as MediaStream);
    expect(await sending.stats(guest.me)).toBeNull();
    sending.stop();
    await host.leave();
    await guest.leave();
  }, 20000);
});

describe('recentJitterMs (the jitter buffer since an earlier reading)', () => {
  const reading = (delay: number | null, count: number | null) => ({
    jitterBufferDelay: delay,
    jitterBufferEmittedCount: count,
    jitterBufferMs: delay !== null && count ? (delay / count) * 1000 : null,
    jitterBufferMsRecent: null,
    roundTripTime: 0.004,
    packetsLost: 0,
    packetsReceived: 100,
  });

  it('averages only the samples in between, so a past hiccup does not linger', async () => {
    const { recentJitterMs } = await import('../room/streamStats');
    // 1000 s of call at 50 ms, a hiccup pushed the whole-call average to 60 ms...
    const before = reading(48_000 * 1.2, 960_000); // 60 ms average
    // ...then 2 s (96 000 samples) at 40 ms each: 3840 s of delay more.
    const after = reading(48_000 * 1.2 + 96_000 * 0.04, 960_000 + 96_000);
    expect(after.jitterBufferMs).toBeCloseTo(58.2, 1); // whole call: still lagging
    expect(recentJitterMs(after, before)).toBeCloseTo(40, 6); // recent: the truth now
  });

  it('is null without counters, with no new samples, or when the counters restarted', async () => {
    const { recentJitterMs } = await import('../room/streamStats');
    expect(recentJitterMs(reading(null, null), reading(1, 100))).toBeNull();
    expect(recentJitterMs(reading(1, 100), reading(1, 100))).toBeNull();
    expect(recentJitterMs(reading(0.5, 50), reading(1, 100))).toBeNull(); // a new connection
  });
});
