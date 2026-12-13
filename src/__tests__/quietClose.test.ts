/**
 * A peer closing normally (Chrome: "OperationError: User-Initiated Abort,
 * reason=Close called" on the data channel) must not reach console.error
 * through Trystero's "peer error" handler. It goes to the injected logger;
 * every other channel error still reaches Trystero.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createTrysteroTransport, isNormalClose, quietPeerConnections } from '../room/transport';

const ABORT = 'User-Initiated Abort, reason=Close called';

/** Behaves like the browser's RTCDataChannel: `onerror` is an event-handler attribute. */
class FakeChannel extends EventTarget {
  readyState: RTCDataChannelState = 'open';
  #handler: ((event: Event) => void) | null = null;
  #registered = false;
  constructor(readonly label: string) {
    super();
  }
  get onerror() {
    return this.#handler;
  }
  set onerror(next: ((event: Event) => void) | null) {
    if (!this.#registered) {
      this.#registered = true;
      this.addEventListener('error', (event) => this.#handler?.(event));
    }
    this.#handler = next;
  }
  close() {
    if (this.readyState === 'closed') return;
    this.readyState = 'closed';
    this.dispatchEvent(new Event('close'));
  }
  fail(error: unknown) {
    this.dispatchEvent(Object.assign(new Event('error'), { error }));
  }
}

class FakePeerConnection extends EventTarget {
  static generateCertificate = () => 'cert';
  constructor(readonly configuration?: RTCConfiguration) {
    super();
  }
  createDataChannel(label: string) {
    return new FakeChannel(label);
  }
  receive(label: string) {
    const channel = new FakeChannel(label);
    this.dispatchEvent(Object.assign(new Event('datachannel'), { channel }));
    return channel;
  }
  set ondatachannel(handler: (event: Event & { channel: FakeChannel }) => void) {
    this.addEventListener('datachannel', handler as unknown as EventListener);
  }
}

/** What Trystero does with a channel (peer.mjs `setupDataChannel` + room.mjs's error handler). */
function trysteroSetup(channel: FakeChannel, closed: () => void) {
  channel.onerror = (event) => console.error('Trystero peer error:', (event as Event & { error: unknown }).error);
  channel.addEventListener('close', closed);
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.doUnmock('trystero');
  delete (globalThis as { RTCPeerConnection?: unknown }).RTCPeerConnection;
});

describe('a normal peer close', () => {
  it('recognises the close messages', () => {
    expect(isNormalClose(Object.assign(new Error(ABORT), { name: 'OperationError' }))).toBe(true);
    expect(isNormalClose({ message: 'Close called' })).toBe(true);
    expect(isNormalClose(new Error('SCTP failure'))).toBe(false);
    expect(isNormalClose(undefined)).toBe(false);
  });

  it('goes to the logger, not console.error, on both ends of a connection; real errors still pass', () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const log = vi.fn();
    const Quiet = quietPeerConnections(FakePeerConnection as unknown as typeof RTCPeerConnection, log);
    const pc = new Quiet({ iceServers: [] }) as unknown as FakePeerConnection;
    expect(pc).toBeInstanceOf(FakePeerConnection);
    expect((Quiet as unknown as typeof FakePeerConnection).generateCertificate()).toBe('cert');
    expect(pc.configuration).toEqual({ iceServers: [] });

    // The initiator's channel, and the answerer's (arrives as a datachannel event).
    const created = pc.createDataChannel('data') as FakeChannel;
    let answered: FakeChannel | null = null;
    pc.ondatachannel = ({ channel }) => (answered = channel);
    pc.receive('data');
    const closes: string[] = [];
    for (const channel of [created, answered!]) {
      trysteroSetup(channel, () => closes.push(channel.label));
      channel.fail(Object.assign(new Error(ABORT), { name: 'OperationError' }));
    }
    expect(errors).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledTimes(2);
    expect(log).toHaveBeenCalledWith('room', 'peer channel closed', { label: 'data', reason: ABORT });
    expect(closes).toEqual(['data', 'data']); // the peer still ends, through `close`

    const other = pc.createDataChannel('data') as FakeChannel;
    trysteroSetup(other, () => {});
    other.fail(new Error('SCTP failure'));
    expect(errors).toHaveBeenCalledTimes(1);
    expect(String(errors.mock.calls[0][1])).toContain('SCTP failure');
  });

  it('createTrysteroTransport hands Trystero the quiet peer connection, with the logger', async () => {
    (globalThis as { RTCPeerConnection?: unknown }).RTCPeerConnection = FakePeerConnection;
    let config: Record<string, unknown> = {};
    const room = { makeAction: () => ({}), getPeers: () => ({}), leave: async () => {}, onPeerJoin: null, onPeerLeave: null };
    vi.doMock('trystero', () => ({
      selfId: 'self',
      joinRoom: (options: Record<string, unknown>) => ((config = options), room),
    }));
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const log = vi.fn();
    const join = createTrysteroTransport({ namespace: 'test', relays: ['wss://relay.example'], logger: log });
    await join('room', 'password', { onPeerHandshake: async () => {} }, { handshakeTimeoutMs: 1000 });
    const Polyfill = config.rtcPolyfill as unknown as typeof FakePeerConnection;
    expect(Polyfill).toBeTypeOf('function');
    const channel = new Polyfill().createDataChannel('data');
    trysteroSetup(channel, () => {});
    channel.fail(new Error(ABORT));
    expect(errors).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledWith('room', 'peer channel closed', expect.objectContaining({ reason: ABORT }));
  });
});
