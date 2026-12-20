/**
 * `createPeerRoom` — the batteries-included room: a `RoomSession` wired to
 * the real transports (Trystero WebRTC + the encrypted Nostr relay bus + the
 * direct-link rescue), a stored identity, typed channels, clock sync and
 * per-peer media.
 *
 * NOTHING HAPPENS UNTIL YOU ASK. Creating a PeerRoom opens no socket, starts
 * no timer and reads no storage. The identity is loaded and the transports
 * are built on the first `create()`, `join()`, `resume()` or `ready()`.
 *
 * The full low-level API stays available: `await room.ready()` resolves the
 * `RoomSession` (owner controls, kick, handover, …).
 */
import type { JsonValue } from '@trystero-p2p/core';
import { z } from 'zod';
import type { Channel, MessageSchema } from './channel';
import { createChannel } from './channel';
import { createEphemeralIdentity, loadIdentity } from './identity';
import type { Identity } from './identity';
import { createIndexedDbStore } from './keyValueStore';
import type { KeyValueStore } from './keyValueStore';
import { createRescueFactory } from './linkRescue';
import type { RescueConfig } from './linkRescue';
import type { MediaRoom } from './linkRoom';
import type { PeerRoomLogger } from './logger';
import { createNostrBus, DEFAULT_NOSTR_RELAYS } from './relayBus';
import type { JoinBus } from './relayBus';
import { DEFAULT_NAMESPACE } from './roomCode';
import type { MakeRescue, PeerGoneReason, RoomEvents, RoomSnapshot } from './session';
import { RoomSession } from './session';
import { createSessionRoomStorage } from './storage';
import type { RoomStorage } from './storage';
import type { JoinTransport, RelayServer, TransportRoom } from './transport';
import { createTrysteroTransport } from './transport';
import { ClockEstimate, clockSample, localTimeOf, scheduleAt } from '../sync/clockSync';
import { audioStatsOf, recentJitterMs } from './streamStats';
import type { StreamStats } from './streamStats';

type PeerRoomOptions = {
  /** My display name (1-40 characters). */
  name: string;
  /** A procedural-avatar seed, 0-65535 (optional). */
  avatar?: number;
  /** Keeps apps apart: rooms of two namespaces never meet (default `easy-peer-room`). */
  namespace?: string;
  /** Public Nostr relays for discovery AND the message bus (default `DEFAULT_NOSTR_RELAYS`). */
  relays?: readonly string[];
  /** The user's own TURN servers (a list, or a function read at every join;
   *  `restartTransport({ turnServers })` replaces it). */
  turnServers?: RelayServer[] | (() => RelayServer[]);
  /** Use this identity instead of the stored one. */
  identity?: Identity;
  /** Where the identity's signing key lives (default IndexedDB `<namespace>.identity`). */
  identityStore?: KeyValueStore;
  /** Where the current room is kept for `resume()` after a reload
   *  (default sessionStorage `<namespace>.room`; `null` keeps nothing). */
  roomStorage?: RoomStorage | null;
  /** The invite link shown for a code (default: this page + `#/room/<code>`). */
  inviteLink?: (code: string) => string;
  /** Diagnostics: `(scope, event, data)`. */
  logger?: PeerRoomLogger;
  /** The encrypted relay bus for members with no direct path (default on). */
  bus?: boolean;
  /** Try to build a direct link for members reachable only over the bus (default on; needs the bus). */
  directLinkRescue?: boolean | RescueConfig;
  /** Advanced / tests: replace Trystero. */
  transport?: JoinTransport;
  /** Advanced / tests: replace the Nostr bus (`null`: no bus). */
  joinBus?: JoinBus | null;
  /** Advanced / tests: shorter timings. */
  timing?: { handshakeTimeoutMs?: number; heartbeatMs?: number; healthMs?: number; presenceMs?: number; busPeerTimeoutMs?: number };
  /** The clock used for room time and clock sync (default `Date.now`). */
  now?: () => number;
};

/** A connection to a member became usable (`active`) or stopped (`gone`). */
type PeerEvent = {
  memberId: string | undefined;
  peerId: string;
  /** Over a direct path (WebRTC or a rescued link), not the relay bus. */
  direct: boolean;
} & (
  | { type: 'active' }
  /** `reason`: `left` on purpose, `dropped` (connection lost; may come back), or the owner `ended` the room. */
  | { type: 'gone'; reason: PeerGoneReason }
);

type StreamMeta = { memberId: string | undefined; peerId: string; metadata?: JsonValue };

/** A stream being sent; each receiving peer gets its own MediaStream object. */
type StreamSend = {
  /** Peer ids it is being sent to right now. */
  readonly peers: readonly string[];
  /** Send-side audio stats for one member (round trip and loss as their
   *  receiver reports them); null when it is not going to them directly. */
  stats(memberId: string): Promise<StreamStats | null>;
  stop(): void;
};

/** A clock synced to one member's clock ("room time" when it is the host's). */
type ClockSync = {
  readonly memberId: string;
  readonly estimate: ClockEstimate;
  /** Their clock minus mine, in ms (null until the first sample). */
  readonly offset: number | null;
  /** The round trip of the best recent sample, in ms. */
  readonly rtt: number | null;
  /** Resolves at the first sample. */
  readonly ready: Promise<void>;
  /** Their clock now (null until the first sample). */
  now(): number | null;
  /** My local time when their clock reads `remoteTime`. */
  localTimeOf(remoteTime: number): number | null;
  /** Run `callback(lateMs)` when their clock reads `remoteTime` (see `scheduleAt`). */
  scheduleAt(remoteTime: number, callback: (lateMs: number) => void): () => void;
  /** Called after every new sample. */
  subscribe(listener: () => void): () => void;
  stop(): void;
};

const clockMessage = z.discriminatedUnion('t', [
  z.object({ t: z.literal('ping'), t0: z.number() }),
  z.object({ t: z.literal('pong'), t0: z.number(), t1: z.number() }),
]);
const CLOCK_CHANNEL = 'epr.clock';

const idleSnapshot = (name: string, avatar: number | undefined): RoomSnapshot => ({
  status: { kind: 'idle' },
  me: { memberId: '', name, ...(avatar === undefined ? {} : { avatar }) },
  code: null,
  link: null,
  room: null,
  online: new Set(),
  requests: [],
  notice: null,
  departed: new Map(),
});

class PeerRoom {
  private readonly options: PeerRoomOptions;
  private readonly namespace: string;
  private sessionPromise: Promise<RoomSession> | null = null;
  private current: RoomSession | null = null;
  private readonly listeners = new Set<() => void>();
  private readonly roomEvents = new Set<RoomEvents>();
  private readonly peerHandlers = new Set<(event: PeerEvent) => void>();
  private readonly streamHandlers = new Set<(stream: MediaStream, from: StreamMeta) => void>();
  private readonly clocks = new Map<string, ClockSync & { add(t0: number, t1: number): void }>();
  private readonly clockChannel: Channel<z.infer<typeof clockMessage>>;
  private readonly now: () => number;
  private idle: RoomSnapshot;
  /** The `turnServers` option, as `restartTransport({ turnServers })` last set it. */
  private turn: PeerRoomOptions['turnServers'];

  constructor(options: PeerRoomOptions) {
    this.options = options;
    this.namespace = options.namespace ?? DEFAULT_NAMESPACE;
    this.now = options.now ?? Date.now;
    this.turn = options.turnServers;
    this.idle = idleSnapshot(options.name, options.avatar);
    // Clock sync rides a channel of its own: every room answers pings.
    this.clockChannel = createChannel(this, CLOCK_CHANNEL, clockMessage);
    this.clockChannel.on((message, from) => {
      if (message.t === 'ping') {
        void this.current?.transportRoom?.send('ch:' + CLOCK_CHANNEL, { t: 'pong', t0: message.t0, t1: this.now() }, from.peerId);
        return;
      }
      this.clocks.get(from.memberId)?.add(message.t0, message.t1);
    });
  }

  // ── store plumbing (works before the session exists) ───────────────────

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };
  getSnapshot = (): RoomSnapshot => this.current?.getSnapshot() ?? this.idle;

  /** My member id ('' until the identity is loaded). */
  get me(): string {
    return this.current?.me ?? '';
  }

  /** The Nostr relays this room uses for discovery and the bus (the `relays` option or `DEFAULT_NOSTR_RELAYS`). */
  get relaysInUse(): readonly string[] {
    return this.options.relays?.length ? [...this.options.relays] : DEFAULT_NOSTR_RELAYS;
  }

  /** The session, once built (null before the first create/join/resume/ready). */
  get session(): RoomSession | null {
    return this.current;
  }

  get transportRoom(): TransportRoom | null {
    return this.current?.transportRoom ?? null;
  }

  /** The peer connections (`getPeers()`, by peer id) and streams under the room, when connected. */
  get mediaRoom(): MediaRoom | null {
    return this.current?.mediaRoom ?? null;
  }

  /** Load the identity and build the session (once). Nothing connects yet. */
  ready(): Promise<RoomSession> {
    this.sessionPromise ??= this.build();
    return this.sessionPromise;
  }

  private async build(): Promise<RoomSession> {
    const options = this.options;
    const identity =
      options.identity ??
      (await loadIdentity(options.identityStore ?? createIndexedDbStore(`${this.namespace}.identity`)).catch((error: unknown) => {
        console.warn('[easy-peer-room] identity load failed; using one for this page only:', error);
        return createEphemeralIdentity();
      }));
    const relays = options.relays?.length ? [...options.relays] : [...DEFAULT_NOSTR_RELAYS];
    const joinBus =
      options.joinBus === undefined
        ? options.bus === false
          ? undefined
          : createNostrBus({ relays, namespace: this.namespace })
        : (options.joinBus ?? undefined);
    const rescueOption = options.directLinkRescue ?? true;
    let rescue: MakeRescue | undefined;
    if (rescueOption !== false && joinBus) {
      // Built on the first rescue need (a member reachable only over the bus).
      let factory: MakeRescue | null = null;
      rescue = (deps) => {
        factory ??= createRescueFactory({ config: rescueOption === true ? undefined : rescueOption, logger: options.logger });
        return factory(deps);
      };
    }
    const session = new RoomSession({
      identity,
      join: options.transport ?? createTrysteroTransport({ namespace: this.namespace, relays, logger: options.logger }),
      name: options.name,
      avatar: options.avatar,
      now: options.now,
      storage: options.roomStorage === undefined ? createSessionRoomStorage(`${this.namespace}.room`) : (options.roomStorage ?? undefined),
      turnServers: () => {
        const turn = this.turn;
        return typeof turn === 'function' ? turn() : (turn ?? []);
      },
      namespace: this.namespace,
      inviteLink: options.inviteLink,
      logger: options.logger,
      joinBus,
      rescue,
      ...options.timing,
    });
    this.current = session;
    session.subscribe(() => this.emit());
    session.listen({
      transport: (room) => {
        if (room) this.attachMedia(room);
        for (const events of this.roomEvents) events.transport?.(room);
      },
      peerActive: (peerId, memberId) => {
        for (const events of this.roomEvents) events.peerActive?.(peerId, memberId);
        this.emitPeer({ type: 'active', memberId, peerId, direct: !peerId.startsWith('bus:') });
      },
      peerGone: (peerId, memberId, reason) => {
        for (const events of this.roomEvents) events.peerGone?.(peerId, memberId, reason);
        this.emitPeer({ type: 'gone', memberId, peerId, direct: !peerId.startsWith('bus:'), reason });
      },
      leaving: () => {
        for (const events of this.roomEvents) events.leaving?.();
      },
    });
    this.emit();
    return session;
  }

  private emit() {
    for (const listener of [...this.listeners]) listener();
  }

  private emitPeer(event: PeerEvent) {
    for (const handler of [...this.peerHandlers]) handler(event);
  }

  // ── entering and leaving ────────────────────────────────────────────────

  /** A brand-new room with me as its owner; resolves its code. */
  async create(code?: string): Promise<string> {
    return (await this.ready()).create(code);
  }

  /** Ask to join `code` (the owner or an approver lets me in). */
  async join(code: string): Promise<void> {
    await (await this.ready()).join(code);
  }

  /** Rejoin the room kept in `roomStorage` before a reload; false when there is none. */
  async resume(): Promise<boolean> {
    return (await this.ready()).resume();
  }

  /** Nobody answered a join: own this code instead. */
  async createInstead(): Promise<void> {
    await (await this.ready()).createInstead();
  }

  /**
   * Leave the room. When the owner leaves, the room goes to the next member
   * in line (the default) — or, with `end: true`, it ends for everyone:
   * members' status becomes `ended`, their `onPeer` 'gone' events say
   * `reason: 'ended'`, and nobody owns an empty room. From a member who is
   * not the owner, `end` is a plain leave.
   *
   * `silent: true` goes without a goodbye: the others see a dropped
   * connection, and I stay a member who can come back without knocking (e.g.
   * to hand the room over to another tab of this browser). It clears
   * `roomStorage` like any leave, and wins over `end`.
   */
  async leave(options: { end?: boolean; silent?: boolean } = {}): Promise<void> {
    await this.current?.leave(options.silent ? { silent: true } : options.end ? { end: true } : {});
  }

  /**
   * Swap the WebRTC connections for new ones without leaving the room, e.g.
   * after the user saved a relay (TURN) server: `restartTransport({ turnServers })`
   * uses them now and on every later join (omitted: the `turnServers` option,
   * read again). Identity, membership, ownership, the code and the status are
   * kept. Peers see a brief drop (`onPeer` 'gone', reason `dropped`) and a
   * reconnect, never a leave. Messages ride the relay bus meanwhile; channels,
   * clock sync, `onStream` handlers and `sendStream` streams carry on (streams
   * are re-sent to each peer as it reconnects).
   *
   * Resolves `true` when the new connections are in place; `false`, doing
   * nothing, when there is nothing to restart (not in a room, still
   * connecting, or left meanwhile; given `turnServers` are still kept for
   * the next join).
   */
  async restartTransport(options: { turnServers?: RelayServer[] } = {}): Promise<boolean> {
    if (options.turnServers) this.turn = options.turnServers.map((server) => ({ ...server }));
    return (await this.current?.restartTransport()) ?? false;
  }

  /** Let a waiting joiner in (owner / approvers; see `snapshot.requests`). */
  async approve(memberId: string): Promise<void> {
    await this.current?.approve(memberId);
  }

  async reject(memberId: string): Promise<void> {
    await this.current?.reject(memberId);
  }

  /** Remove a member (owner only); their status becomes `kicked`. They cannot
   *  come back, unless `ban: false`: then they may knock again. */
  async kick(memberId: string, options: { ban?: boolean } = {}): Promise<void> {
    await this.current?.kick(memberId, options);
  }

  // ── what features ride on ───────────────────────────────────────────────

  /** Room events for features (the same shape as `RoomSession.listen`). */
  listen(events: RoomEvents): () => void {
    this.roomEvents.add(events);
    const room = this.current?.transportRoom;
    if (room) events.transport?.(room);
    return () => this.roomEvents.delete(events);
  }

  /** Connection events: a member's peer became usable or went away. */
  onPeer(handler: (event: PeerEvent) => void): () => void {
    this.peerHandlers.add(handler);
    return () => this.peerHandlers.delete(handler);
  }

  routeTo(memberId: string): string[] {
    return this.current?.routeTo(memberId) ?? [];
  }

  memberOfPeer(peerId: string): string | undefined {
    return this.current?.memberOfPeer(peerId);
  }

  nameOf(memberId: string): string {
    return this.current?.nameOf(memberId) ?? 'Someone';
  }

  /** Is this member reachable over a direct path (media needs one)? */
  isDirect(memberId: string): boolean {
    return this.current?.isDirect(memberId) ?? false;
  }

  /** `true` once a direct path to this member exists (at once if one does), `false` after `timeoutMs`
   *  (default 15 s). After `restartTransport()`: `await room.waitForDirect(host)` is "the path is back". */
  waitForDirect(memberId: string, timeoutMs = 15_000): Promise<boolean> {
    return this.current?.waitForDirect(memberId, timeoutMs) ?? Promise.resolve(false);
  }

  /**
   * Receive-side audio stats of the stream(s) `memberId` sends me, from the
   * direct connection's `getStats()`: the jitter buffer (and its average in
   * ms), round trip, packets lost and received. Null when there is no direct
   * connection to that member (the relays never carry media).
   *
   * Pass the previous reading as `since` to also get `jitterBufferMsRecent`,
   * the average over only the time in between (poll every few seconds and
   * keep the last result). A delay estimate is roughly
   * `jitterBufferMsRecent + roundTripTime * 1000 / 2`; neither includes the
   * receiving device's own audio output latency.
   */
  async streamStats(memberId: string, options: { since?: StreamStats | null } = {}): Promise<StreamStats | null> {
    const stats = await this.statsOver(this.directPeersOf(memberId), 'receive');
    if (!stats || !options.since) return stats;
    return { ...stats, jitterBufferMsRecent: recentJitterMs(stats, options.since) };
  }

  /** The direct (non-bus) live peer ids of a member. */
  private directPeersOf(memberId: string): string[] {
    return this.routeTo(memberId).filter((peerId) => !peerId.startsWith('bus:'));
  }

  /** Stats from the first of these peers' connections that has any; null when none has a connection. */
  private async statsOver(peerIds: readonly string[], side: 'receive' | 'send', trackIds?: readonly string[]): Promise<StreamStats | null> {
    const media = this.mediaRoom;
    if (!media || peerIds.length === 0) return null;
    const connections = media.getPeers();
    let best: StreamStats | null = null;
    for (const peerId of peerIds) {
      const pc = connections[peerId];
      if (!pc || typeof pc.getStats !== 'function') continue;
      let stats: StreamStats;
      try {
        stats = audioStatsOf(await pc.getStats(), side, trackIds);
      } catch {
        continue; // closed meanwhile
      }
      // Several connections to one member (tabs, a rescued link): the one that knows most.
      const known = (value: StreamStats) => Object.values(value).filter((field) => field !== null).length;
      if (!best || known(stats) > known(best)) best = stats;
    }
    return best;
  }

  /** A typed message channel (see `createChannel`). */
  channel<T>(name: string, schema: MessageSchema<T>): Channel<T> {
    return createChannel(this, name, schema);
  }

  // ── clock sync ──────────────────────────────────────────────────────────

  /**
   * A clock synced to `memberId`'s clock — use the host's (e.g. the room
   * owner, `snapshot.room.owner`) as "room time". Pings 5 times quickly, then
   * every 2 s, keeping the lowest-round-trip sample of the last 8. My own
   * member id gives a clock with offset 0 at once. The same member returns
   * the same clock until it is stopped.
   */
  clock(memberId: string): ClockSync {
    const existing = this.clocks.get(memberId);
    if (existing) return existing;
    const estimate = new ClockEstimate();
    const listeners = new Set<() => void>();
    let resolveReady!: () => void;
    const ready = new Promise<void>((resolve) => (resolveReady = resolve));
    let timer: ReturnType<typeof setInterval> | undefined;
    const add = (t0: number, t1: number) => {
      const sample = clockSample(t0, t1, this.now());
      if (!sample) return;
      estimate.add(sample);
      resolveReady();
      for (const listener of [...listeners]) listener();
    };
    const self = memberId === this.me && memberId !== '';
    if (self) {
      const at = this.now();
      add(at, at);
    } else {
      let count = 0;
      const ping = () => {
        count += 1;
        const peers = this.routeTo(memberId);
        if (peers.length > 0) void this.current?.transportRoom?.send('ch:' + CLOCK_CHANNEL, { t: 'ping', t0: this.now() }, peers);
        // Quick samples first, then every 2 s.
        if (count === 5) {
          clearInterval(timer);
          timer = setInterval(ping, 2000);
        }
      };
      timer = setInterval(ping, 300);
      ping();
    }
    const clock = {
      memberId,
      estimate,
      get offset() {
        return estimate.best?.offset ?? null;
      },
      get rtt() {
        return estimate.best?.rtt ?? null;
      },
      ready,
      now: () => estimate.remoteNow(this.now()),
      localTimeOf: (remoteTime: number) => localTimeOf(estimate, remoteTime),
      scheduleAt: (remoteTime: number, callback: (lateMs: number) => void) => scheduleAt(estimate, remoteTime, callback, { now: this.now }),
      subscribe(listener: () => void) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      stop: () => {
        clearInterval(timer);
        listeners.clear();
        if (this.clocks.get(memberId) === clock) this.clocks.delete(memberId);
      },
      add: self ? () => {} : add,
    };
    this.clocks.set(memberId, clock);
    return clock;
  }

  // ── media ───────────────────────────────────────────────────────────────

  private attachMedia(room: TransportRoom) {
    const media = room.media as MediaRoom | null;
    if (!media) return;
    media.onPeerStream = (stream, peerId, metadata) => {
      const from: StreamMeta = { memberId: this.memberOfPeer(peerId), peerId, ...(metadata === undefined ? {} : { metadata }) };
      for (const handler of [...this.streamHandlers]) handler(stream, from);
    };
  }

  /** Streams sent to me (each peer's stream arrives as its own MediaStream). */
  onStream(handler: (stream: MediaStream, from: StreamMeta) => void): () => void {
    this.streamHandlers.add(handler);
    return () => this.streamHandlers.delete(handler);
  }

  /**
   * Send a MediaStream (e.g. `audioContext.createMediaStreamDestination().stream`
   * or `audio.captureStream()`) to members over their DIRECT paths — to
   * everyone in the room (`to` omitted, later joiners included) or to the
   * listed members. Each receiving peer gets a FRESH `new MediaStream(tracks)`
   * (a stream object sent again arrives empty in Chrome), and a peer that
   * reconnects gets a new one by itself. Members reachable only over the
   * relays get nothing until a direct path forms: media never rides the relays.
   */
  sendStream(stream: MediaStream, options: { to?: string | readonly string[]; metadata?: JsonValue } = {}): StreamSend {
    const wanted = options.to === undefined ? null : new Set(([] as string[]).concat(options.to as string | string[]));
    const sent = new Map<string, MediaStream>();
    let stopped = false;
    const media = () => this.mediaRoom;
    const sendTo = (peerId: string, memberId: string | undefined) => {
      if (stopped || peerId.startsWith('bus:') || sent.has(peerId) || !memberId || memberId === this.me) return;
      if (wanted && !wanted.has(memberId)) return;
      const target = media();
      if (!target) return;
      const fresh = new MediaStream(stream.getTracks());
      sent.set(peerId, fresh);
      const sends = target.addStream(fresh, { target: peerId, ...(options.metadata === undefined ? {} : { metadata: options.metadata }) });
      void Promise.all(sends).catch(() => {});
    };
    const drop = (peerId: string) => {
      const fresh = sent.get(peerId);
      sent.delete(peerId);
      if (!fresh) return;
      try {
        media()?.removeStream(fresh, { target: peerId });
      } catch {
        // the peer may already be gone
      }
    };
    const unlisten = this.listen({
      transport: (room) => {
        if (!room) sent.clear(); // the connections went with the room
      },
      peerActive: (peerId, memberId) => sendTo(peerId, memberId),
      peerGone: (peerId) => {
        // A dead or closed connection: its stream died with it.
        sent.delete(peerId);
      },
    });
    // Peers already connected.
    const session = this.current;
    const room = session?.transportRoom;
    if (session && room) {
      const members = new Set(
        room
          .peers()
          .map((peerId) => session.memberOfPeer(peerId))
          .filter((id): id is string => !!id),
      );
      for (const memberId of members) for (const peerId of session.routeTo(memberId)) sendTo(peerId, memberId);
    }
    return {
      get peers() {
        return [...sent.keys()];
      },
      stats: (memberId: string) => {
        const peerIds = [...sent.keys()].filter((peerId) => this.memberOfPeer(peerId) === memberId);
        const audio = stream
          .getTracks()
          .filter((track) => track.kind === 'audio')
          .map((track) => track.id);
        return this.statsOver(peerIds, 'send', audio);
      },
      stop() {
        if (stopped) return;
        stopped = true;
        unlisten();
        for (const peerId of [...sent.keys()]) drop(peerId);
      },
    };
  }
}

/** A room that does nothing until `create()` / `join()` / `resume()`. */
function createPeerRoom(options: PeerRoomOptions): PeerRoom {
  return new PeerRoom(options);
}

export { createPeerRoom, PeerRoom };
export type { ClockSync, PeerEvent, PeerRoomOptions, StreamMeta, StreamSend, StreamStats };
