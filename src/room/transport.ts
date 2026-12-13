/**
 * The slice of Trystero the room uses, as an interface — so the session can
 * run on real WebRTC (`trysteroTransport`) or on an in-memory network in
 * unit tests (`createMemoryNetwork`), which reproduces the semantics that
 * matter: a held, two-sided handshake before a peer becomes active
 * (spike S1), denial on either side, per-peer targeting, and leave/close.
 */
import type { JsonValue, MessageAction } from '@trystero-p2p/core';
import type { PeerRoomLogger } from './logger';
import { noopLogger } from './logger';
import { DEFAULT_NAMESPACE } from './roomCode';

type HandshakeSend = (data: JsonValue) => Promise<void>;
type HandshakeReceive = () => Promise<{ data: unknown }>;

type TransportCallbacks = {
  /** Resolve to admit the peer, throw to deny it. Runs on BOTH sides.
   *  `selfIdAsSeen`: my id as THIS peer knows it, when it is not the room's
   *  `selfId` (rescued links use `link:<selfId>`), so signed proofs match. */
  onPeerHandshake(peerId: string, send: HandshakeSend, receive: HandshakeReceive, isInitiator: boolean, selfIdAsSeen?: string): Promise<void>;
  onJoinError?(details: { peerId: string; error: string }): void;
};

interface TransportRoom {
  readonly selfId: string;
  /** Send a JSON message on `action` to everyone, or only to `target`. */
  send(action: string, data: JsonValue, target?: string | string[]): Promise<void>;
  on(action: string, handler: (data: unknown, peerId: string) => void): void;
  onPeerJoin(handler: (peerId: string) => void): void;
  onPeerLeave(handler: (peerId: string) => void): void;
  /** Active (admitted) peers. */
  peers(): string[];
  /** Drop a peer (a kick). */
  closePeer(peerId: string): void;
  leave(): Promise<void>;
  /** The underlying Trystero room, for media (P3). `null` in memory tests. */
  readonly media: unknown;
}

/** A relay (TURN) server the user added themselves (Q-NET-1 C). */
type RelayServer = { urls: string | string[]; username?: string; credential?: string };

type JoinTransport = (
  roomId: string,
  password: string,
  callbacks: TransportCallbacks,
  options: { handshakeTimeoutMs: number; turnServers?: RelayServer[] },
) => Promise<TransportRoom>;

/**
 * How Trystero's peer connections are made:
 *  - `auto`: Trystero's default (ICE candidates trickle over the relays);
 *  - `full`: every candidate inside the offer/answer, with fast STUN;
 *  - `bus`:  a peer connection that never connects (tests: members then meet
 *            only over the relay bus and the direct-link rescue).
 */
type NetMode = 'auto' | 'full' | 'bus';

type TrysteroTransportOptions = {
  /** Keeps apps apart: Trystero's app id is `<namespace>-v1`. */
  namespace?: string;
  /** Nostr relay URLs for discovery. Omitted: Trystero picks 8 of its
   *  built-in public relays (the same 8 for a given namespace). */
  relays?: string[];
  /** Read at every join (a function may read the page URL). */
  net?: NetMode | (() => NetMode);
  /** Diagnostics (scope `room`): e.g. a peer's data channel closed normally. */
  logger?: PeerRoomLogger;
};

// ── Trystero (real WebRTC over Nostr discovery) ────────────────────────────

/**
 * How candidates travel (experiment, 2026-10-04 — R4 research): by default
 * Trystero "trickles" each ICE candidate as its own short-lived relay
 * message; in the phone-on-cellular field failure NONE of the phone's
 * candidates ever arrived. `?net=full` (before the #) sends every candidate
 * inside the offer/answer instead, using STUN servers that finish gathering
 * fast (Google's and Cloudflare's stall ~40 s on IPv4-only networks while
 * their IPv6 addresses time out — measured; Twilio's completes in ~0.1 s).
 */
const FAST_STUN = [{ urls: 'stun:global.stun.twilio.com:3478' }];
/**
 * `?net=bus` (tests): Trystero gets a peer connection that never connects, so
 * members reach each other only over the relay bus — and the direct-link
 * rescue (src/room/linkRescue.ts, real RTCPeerConnections) is the only way
 * to a direct path.
 */
class NeverConnects {
  iceGatheringState = 'complete';
  connectionState = 'new';
  iceConnectionState = 'new';
  signalingState = 'stable';
  localDescription = null;
  remoteDescription = null;
  createDataChannel() {
    return { addEventListener() {}, removeEventListener() {}, send() {}, close() {}, readyState: 'connecting' };
  }
  addEventListener() {}
  removeEventListener() {}
  async createOffer() {
    return { type: 'offer', sdp: 'v=0\r\n' };
  }
  async createAnswer() {
    return { type: 'answer', sdp: 'v=0\r\n' };
  }
  async setLocalDescription() {}
  async setRemoteDescription() {}
  async addIceCandidate() {}
  getSenders() {
    return [];
  }
  getTransceivers() {
    return [];
  }
  addTrack() {}
  removeTrack() {}
  restartIce() {}
  close() {}
}

/**
 * A data channel closed by the other side (a reload, `leave()`, a closed tab)
 * fires an `error` event in Chrome: "OperationError: User-Initiated Abort,
 * reason=Close called". Trystero reports every channel error through
 * `console.error("Trystero peer error: …")`, so a normal goodbye looked like a
 * failure. It is not one: the channel's `close` event follows and Trystero
 * ends the peer from that.
 */
const NORMAL_CLOSE = /User-Initiated Abort|Close called/i;

function isNormalClose(error: unknown): boolean {
  const message =
    error instanceof Error ? error.message : error && typeof error === 'object' && 'message' in error ? String(error.message) : String(error ?? '');
  return NORMAL_CLOSE.test(message);
}

/** Normal-close errors go to the logger and never reach the channel's `onerror`; every other error does. */
function quietChannel(channel: RTCDataChannel, log: PeerRoomLogger): RTCDataChannel {
  let handler: RTCDataChannel['onerror'] = null;
  channel.addEventListener('error', (event) => {
    const error = (event as RTCErrorEvent).error as unknown;
    if (isNormalClose(error)) {
      log('room', 'peer channel closed', { label: channel.label, reason: error instanceof Error ? error.message : String(error) });
      // The close event normally follows on its own; make sure of it.
      if (channel.readyState !== 'closed') channel.close();
      return;
    }
    handler?.call(channel, event as RTCErrorEvent);
  });
  Object.defineProperty(channel, 'onerror', {
    configurable: true,
    enumerable: true,
    get: () => handler,
    set: (next: unknown) => {
      handler = typeof next === 'function' ? (next as RTCDataChannel['onerror']) : null;
    },
  });
  return channel;
}

/**
 * `RTCPeerConnection` for Trystero (its `rtcPolyfill` option): real peer
 * connections whose data channels report a normal close to the logger
 * instead of as an error. Built at join time, never at import. `onCreate`
 * sees every connection made (the transport closes them on leave).
 */
function quietPeerConnections(
  Base: typeof RTCPeerConnection,
  log: PeerRoomLogger = noopLogger,
  onCreate?: (pc: RTCPeerConnection) => void,
): typeof RTCPeerConnection {
  function QuietPeerConnection(configuration?: RTCConfiguration): RTCPeerConnection {
    const pc = new Base(configuration);
    onCreate?.(pc);
    const create = pc.createDataChannel.bind(pc);
    pc.createDataChannel = (label: string, init?: RTCDataChannelInit) => quietChannel(create(label, init), log);
    // Registered before Trystero's `ondatachannel`, so it runs first.
    pc.addEventListener('datachannel', (event) => quietChannel((event as RTCDataChannelEvent).channel, log));
    return pc;
  }
  QuietPeerConnection.prototype = Base.prototype; // `instanceof RTCPeerConnection` still holds
  Object.setPrototypeOf(QuietPeerConnection, Base); // and the statics (generateCertificate)
  return QuietPeerConnection as unknown as typeof RTCPeerConnection;
}

/** `?net=full` / `?net=bus` in the page URL (before the #); `auto` otherwise. */
function netModeFromUrl(search = typeof location === 'undefined' ? '' : location.search): NetMode {
  const net = new URLSearchParams(search).get('net');
  return net === 'full' || net === 'bus' ? net : 'auto';
}

function connectionMode(
  net: NetMode,
  turnConfig: RelayServer[] | undefined,
  log: PeerRoomLogger,
  onCreate?: (pc: RTCPeerConnection) => void,
): Record<string, unknown> {
  if (net === 'bus') return { rtcPolyfill: NeverConnects as unknown as typeof RTCPeerConnection };
  const quiet = typeof RTCPeerConnection === 'undefined' ? {} : { rtcPolyfill: quietPeerConnections(RTCPeerConnection, log, onCreate) };
  const full = net === 'full';
  if (!full) return { ...quiet, ...(turnConfig ? { turnConfig } : {}) };
  return { ...quiet, trickleIce: false, rtcConfig: { iceServers: [...FAST_STUN, ...(turnConfig ?? [])] } };
}

/**
 * Close a peer connection Trystero made, for good. `close()` fires no event,
 * so the state change Trystero's peer listens for is dispatched too: its
 * shared-peer entry for that browser then goes at once.
 */
function closeForGood(pc: RTCPeerConnection) {
  if (pc.connectionState === 'closed') return; // Trystero closed it already
  try {
    pc.close();
    pc.dispatchEvent(new Event('connectionstatechange'));
  } catch {
    // already gone
  }
}

/**
 * The real transport: Trystero (WebRTC, discovered over public Nostr relays).
 * Trystero is loaded on the first join, never at import time.
 *
 * Leaving closes the peer connections this join made. Trystero alone keeps
 * one per remote browser for about two minutes and re-attaches it to a later
 * join of the same room; such a connection keeps the old ICE (TURN) servers,
 * and its media never renegotiates again (measured 2026-12-13 in Chrome: a
 * stream re-sent after a rejoin never arrived). A rejoin, or
 * `RoomSession.restartTransport()`, must build fresh ones.
 */
function createTrysteroTransport(transportOptions: TrysteroTransportOptions = {}): JoinTransport {
  const appId = `${transportOptions.namespace ?? DEFAULT_NAMESPACE}-v1`;
  const relayUrls = transportOptions.relays?.length ? [...transportOptions.relays] : undefined;
  return async (roomId, password, callbacks, options) => {
    const net = typeof transportOptions.net === 'function' ? transportOptions.net() : (transportOptions.net ?? 'auto');
    const { joinRoom, selfId } = await import('trystero');
    const handlers = new Map<string, (data: unknown, peerId: string) => void>();
    /** Every peer connection Trystero made for this join (closed ones are pruned). */
    const connections = new Set<RTCPeerConnection>();
    const track = (pc: RTCPeerConnection) => {
      for (const old of connections) if (old.connectionState === 'closed') connections.delete(old);
      connections.add(pc);
    };
    const joins: ((peerId: string) => void)[] = [];
    const leaves: ((peerId: string) => void)[] = [];
    // More relays than Trystero's default 5: public Nostr relays come and go
    // (two of the default picks for this app id were down on 2026-10-03), and
    // discovery only needs one shared relay to work.
    // Relay servers are optional and the user's own (Settings → Connection):
    // browsers still prefer a direct path and use a relay only when none works.
    const turnConfig = options.turnServers?.length ? options.turnServers : undefined;
    const relayConfig = relayUrls ? { urls: relayUrls } : { redundancy: 8 };
    const room = joinRoom(
      { appId, password, relayConfig, ...connectionMode(net, turnConfig, transportOptions.logger ?? noopLogger, track) },
      roomId,
      {
        handshakeTimeoutMs: options.handshakeTimeoutMs,
        onPeerHandshake: (peerId, send, receive, isInitiator) =>
          callbacks.onPeerHandshake(
            peerId,
            (data) => send(data),
            () => receive(),
            isInitiator,
          ),
        onJoinError: (details) => {
          // Observability: this is how a failed connection shows (e.g. "could not
          // connect to peer … after exchanging SDP" — the networks block a direct
          // connection, or a handshake was refused/timed out).
          console.warn('[easy-peer-room] peer connection failed:', details.peerId, String(details.error));
          callbacks.onJoinError?.({ peerId: details.peerId, error: String(details.error) });
        },
      },
    );
    const actions = new Map<string, MessageAction<JsonValue>>();
    const action = (name: string): MessageAction<JsonValue> => {
      let existing = actions.get(name);
      if (!existing) {
        existing = room.makeAction<JsonValue>(name) as MessageAction<JsonValue>;
        existing.onMessage = (data, context) => handlers.get(name)?.(data, context.peerId);
        actions.set(name, existing);
      }
      return existing;
    };
    room.onPeerJoin = (peerId) => joins.forEach((handler) => handler(peerId));
    room.onPeerLeave = (peerId) => leaves.forEach((handler) => handler(peerId));
    return {
      selfId,
      send: (name, data, target) => action(name).send(data, target === undefined ? undefined : { target }),
      on: (name, handler) => {
        handlers.set(name, handler);
        action(name);
      },
      onPeerJoin: (handler) => joins.push(handler),
      onPeerLeave: (handler) => leaves.push(handler),
      peers: () => Object.keys(room.getPeers()),
      closePeer: (peerId) => room.getPeers()[peerId]?.close(),
      leave: async () => {
        await room.leave(); // tells every peer first, then detaches
        for (const pc of [...connections]) closeForGood(pc);
        connections.clear();
      },
      media: room,
    };
  };
}

/** `createTrysteroTransport()` with every default. */
const trysteroTransport: JoinTransport = createTrysteroTransport();

// ── In-memory network (unit tests) ─────────────────────────────────────────

type MemoryMedia = {
  getPeers(): Record<string, RTCPeerConnection>;
  addStream(stream: MediaStream, options?: { target?: string | string[] | null; metadata?: JsonValue }): Promise<void>[];
  removeStream(stream: MediaStream, options?: { target?: string | string[] | null }): void;
  replaceTrack(oldTrack: MediaStreamTrack, newTrack: MediaStreamTrack): Promise<void>[];
  onPeerStream: ((stream: MediaStream, peerId: string, metadata?: JsonValue) => void) | null;
};

type MemoryPeer = {
  id: string;
  media: MemoryMedia | null;
  roomKey: string;
  callbacks: TransportCallbacks;
  timeoutMs: number;
  handlers: Map<string, (data: unknown, peerId: string) => void>;
  joins: ((peerId: string) => void)[];
  leaves: ((peerId: string) => void)[];
  active: Set<string>;
  left: boolean;
};

/** A queue of handshake messages from one side to the other. */
function channel() {
  const queue: unknown[] = [];
  const waiting: ((value: { data: unknown }) => void)[] = [];
  return {
    push(data: unknown) {
      const next = waiting.shift();
      if (next) next({ data: structuredClone(data) });
      else queue.push(structuredClone(data));
    },
    pull(): Promise<{ data: unknown }> {
      if (queue.length > 0) return Promise.resolve({ data: queue.shift() });
      return new Promise((resolve) => waiting.push(resolve));
    },
  };
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('handshake timeout')), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

/**
 * `media: true` gives every room a media object that hands `addStream` to the
 * target's `onPeerStream` (the same stream object, on a microtask), and logs
 * every add/remove in `sim.media` — WebRTC media without WebRTC.
 */
function createMemoryNetwork(networkOptions: { media?: boolean } = {}) {
  const peers: MemoryPeer[] = [];
  const mediaLog = {
    added: [] as { from: string; to: string; stream: MediaStream; metadata?: JsonValue }[],
    removed: [] as { from: string; to: string; stream: MediaStream }[],
  };
  let counter = 0;
  /** Simulated dead paths ("a|b"): still connected, every message lost. */
  const dead = new Set<string>();
  const pair = (a: string, b: string) => [a, b].sort().join('|');

  const connect = async (a: MemoryPeer, b: MemoryPeer) => {
    const aToB = channel();
    const bToA = channel();
    const run = (self: MemoryPeer, other: MemoryPeer, out: ReturnType<typeof channel>, inbox: ReturnType<typeof channel>, initiator: boolean) =>
      withTimeout(
        self.callbacks.onPeerHandshake(
          other.id,
          async (data) => out.push(data),
          () => inbox.pull(),
          initiator,
        ),
        self.timeoutMs,
      );
    const results = await Promise.allSettled([run(a, b, aToB, bToA, true), run(b, a, bToA, aToB, false)]);
    if (a.left || b.left) return;
    if (results.every((result) => result.status === 'fulfilled')) {
      a.active.add(b.id);
      b.active.add(a.id);
      a.joins.forEach((handler) => handler(b.id));
      b.joins.forEach((handler) => handler(a.id));
    } else {
      const error = results.find((result) => result.status === 'rejected') as PromiseRejectedResult;
      a.callbacks.onJoinError?.({ peerId: b.id, error: String(error.reason) });
      b.callbacks.onJoinError?.({ peerId: a.id, error: String(error.reason) });
    }
  };

  const disconnect = (a: MemoryPeer, b: MemoryPeer) => {
    if (!a.active.delete(b.id)) return;
    b.active.delete(a.id);
    a.leaves.forEach((handler) => handler(b.id));
    b.leaves.forEach((handler) => handler(a.id));
  };

  const join: JoinTransport = async (roomId, password, callbacks, options) => {
    const self: MemoryPeer = {
      id: `peer${++counter}`,
      media: null,
      roomKey: `${roomId}|${password}`,
      callbacks,
      timeoutMs: options.handshakeTimeoutMs,
      handlers: new Map(),
      joins: [],
      leaves: [],
      active: new Set(),
      left: false,
    };
    const others = peers.filter((peer) => peer.roomKey === self.roomKey && !peer.left);
    peers.push(self);
    // Connect asynchronously, like real discovery.
    queueMicrotask(() => others.forEach((other) => void connect(other, self)));
    const find = (id: string) => peers.find((peer) => peer.id === id);
    const targetsOf = (target: string | string[] | null | undefined) =>
      (target === undefined || target === null ? [...self.active] : ([] as string[]).concat(target)).filter(
        (id) => self.active.has(id) && !dead.has(pair(self.id, id)),
      );
    if (networkOptions.media) {
      self.media = {
        getPeers: () => ({}),
        addStream(stream, opts = {}) {
          return targetsOf(opts.target).map(async (id) => {
            mediaLog.added.push({ from: self.id, to: id, stream, ...(opts.metadata === undefined ? {} : { metadata: opts.metadata }) });
            queueMicrotask(() => find(id)?.media?.onPeerStream?.(stream, self.id, opts.metadata));
          });
        },
        removeStream(stream, opts = {}) {
          for (const id of targetsOf(opts.target)) mediaLog.removed.push({ from: self.id, to: id, stream });
        },
        replaceTrack: () => [],
        onPeerStream: null,
      };
    }
    return {
      selfId: self.id,
      async send(action, data, target) {
        const targets = target === undefined ? [...self.active] : ([] as string[]).concat(target);
        for (const id of targets) {
          const other = find(id);
          if (!other || !self.active.has(id) || other.left || dead.has(pair(self.id, id))) continue;
          const payload = structuredClone(data);
          queueMicrotask(() => other.handlers.get(action)?.(payload, self.id));
        }
      },
      on: (action, handler) => self.handlers.set(action, handler),
      onPeerJoin: (handler) => self.joins.push(handler),
      onPeerLeave: (handler) => self.leaves.push(handler),
      peers: () => [...self.active],
      closePeer(peerId) {
        const other = find(peerId);
        if (other) disconnect(self, other);
      },
      async leave() {
        self.left = true;
        for (const id of [...self.active]) {
          const other = find(id);
          if (other) disconnect(self, other);
        }
      },
      media: self.media,
    };
  };

  const byId = (id: string) => {
    const peer = peers.find((candidate) => candidate.id === id);
    if (!peer) throw new Error(`no peer ${id}`);
    return peer;
  };
  return {
    join,
    /** Simulations (peer ids are 'peer1', 'peer2', … in join order). */
    sim: {
      /** The path dies silently (a network switch before anyone notices). */
      kill: (a: string, b: string) => dead.add(pair(a, b)),
      /** The path works again (same connection). */
      heal: (a: string, b: string) => dead.delete(pair(a, b)),
      /** The connection closes (both sides see the peer leave). */
      drop: (a: string, b: string) => {
        dead.delete(pair(a, b));
        disconnect(byId(a), byId(b));
      },
      /** A new connection forms (a fresh handshake, like WebRTC re-forming). */
      reconnect: (a: string, b: string) => connect(byId(a), byId(b)),
      ids: () => peers.filter((peer) => !peer.left).map((peer) => peer.id),
      /** Every addStream / removeStream (with `media: true`). */
      media: mediaLog,
    },
  };
}

export { createMemoryNetwork, createTrysteroTransport, isNormalClose, netModeFromUrl, quietPeerConnections, trysteroTransport };
export type { NetMode, RelayServer, TrysteroTransportOptions };
export type { HandshakeReceive, HandshakeSend, JoinTransport, TransportCallbacks, TransportRoom };
