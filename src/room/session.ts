/**
 * A room, live: identity + transport + the room model, glued together.
 *
 * JOINING (spike S1 + research R2 R14–R16). Every pair of browsers runs a
 * handshake before Trystero lets them talk:
 *   1. both send `hello` {public key, name, nonce, inRoom}
 *   2. both send `proof`: a signature over THIS pair's transcript (room, both
 *      peer ids, both nonces) — so a hello cannot be replayed by someone else
 *      — plus, for a freshly admitted member, the approver's signed ticket
 *   3. a member answering a JOINER sends `verdict`: accept or reject.
 * A member lets in: known members (by key — a reload rejoins silently), and
 * people holding a valid ticket. A joiner nobody knows is shown to every
 * approver (the owner, plus whoever the owner appointed — Q6); the first
 * decision is signed and broadcast, and every member applies it.
 *
 * AUTHORITY. The owner's room state is the truth: signed, versioned
 * (`epoch` changes only with ownership), adopted only when newer and signed
 * by the owner it names (or by the old owner handing over when they EXPLICITLY
 * leave — merely going offline never transfers ownership).
 */
import { canonicalJson, randomToken, utf8 } from './encoding';
import type { Identity } from './identity';
import { memberIdOf, verifySignature } from './identity';
import type { ByePayload, DecisionPayload, Hello, MemberOpPayload, RoomStatePayload, TicketPayload } from './protocol';
import {
  byeSchema,
  decisionSchema,
  helloSchema,
  kickSchema,
  memberOpSchema,
  proofSchema,
  roomStateSchema,
  ticketSchema,
  verdictSchema,
} from './protocol';
import { DEFAULT_NAMESPACE, inviteLink, isRoomCode, newRoomCode, parseRoomInput, transportPassword, transportRoomId } from './roomCode';
import type { Bus, JoinBus } from './relayBus';
import type { JsonValue } from '@trystero-p2p/core';
import type { MemberId, RoomAction, RoomState, ShareRule } from './roomModel';
import { canApprove, createRoom, isMember, isNewer, roomReducer, successorOf } from './roomModel';
import type { Signed } from './signed';
import { openSigned, seal } from './signed';
import type { HandshakeReceive, HandshakeSend, JoinTransport, RelayServer, TransportCallbacks, TransportRoom } from './transport';
import type { MediaRoom } from './linkRoom';
import { mergeTransports } from './mergeTransports';
import type { PeerRoomLogger } from './logger';
import { noopLogger } from './logger';

const PRESENCE_MS = 8_000;
const BUS_PEER_TIMEOUT_MS = 30_000;
/** Direct peers ping each other this often (any message counts as a sign of life)… */
const HEARTBEAT_MS = 2_000;
/** A restart notice closes only direct peers admitted at least this long before it. */
const RESTART_NOTICE_MARGIN_MS = 1_000;
/** …and one silent for this long no longer counts as a working direct path. */
const HEALTH_MS = 6_000;
/** Message ids remembered for de-duplication (the same message may arrive
 *  over WebRTC AND the relay bus). */
const SEEN_IDS = 4096;
/** A member reporting an older room state gets ours, at most this often. */
const RESYNC_MS = 5_000;
/** The composite transport's wire wrapper: `{ i: id, d: data }`. */
const WIRE_KEY = 'i';

const HANDSHAKE_TIMEOUT_MS = 150_000;
/** "Let in" holds this long for somebody the owner's room state does not have
 *  (yet): normally it has them at once, and then membership counts. */
const ADMITTED_FOR_MS = 30_000;

type RoomStatus =
  | { kind: 'idle' }
  | { kind: 'connecting' }
  /** Asked to join; `heard` = how many people in the room answered so far;
   *  `unreachable` = peers found through the relays whose connection could
   *  not be opened (no direct path between the two networks). */
  | { kind: 'waiting'; since: number; heard: number; unreachable?: number }
  | { kind: 'in-room' }
  | { kind: 'rejected'; reason: 'rejected' | 'banned' | 'timeout' }
  | { kind: 'kicked' }
  /** The owner ended the room (`leave({ end: true })`); `by` is the owner. */
  | { kind: 'ended'; by: MemberId }
  | { kind: 'error'; message: string };

/**
 * Why a member's connection went away:
 *  - `left`: they left on purpose (or the owner removed them);
 *  - `dropped`: the connection was lost; they are still in the room and may come back;
 *  - `ended`: the owner ended the room.
 */
type PeerGoneReason = 'left' | 'dropped' | 'ended';

type JoinRequest = { memberId: string; name: string; avatar?: number; since: number };

type RoomSnapshot = {
  status: RoomStatus;
  me: { memberId: string; name: string; avatar?: number };
  code: string | null;
  link: string | null;
  room: RoomState | null;
  /** Members connected right now (yourself included). */
  online: ReadonlySet<MemberId>;
  /** Joiners waiting for YOUR decision (approvers only). */
  requests: readonly JoinRequest[];
  /** Something worth telling the user (owner handoff, a decision…). */
  notice: string | null;
  /** Members seen online in this session who are not online now, and why
   *  (see `PeerGoneReason`). A member who comes back is removed. */
  departed: ReadonlyMap<MemberId, PeerGoneReason>;
};

type StoredRoom = { code: string; envelope: Signed<RoomStatePayload> | null };

/**
 * An optional DIRECT-LINK RESCUE for members reachable only over the bus
 * (2026-12-12; `createRescueFactory` in linkRescue.ts). The session only knows
 * this shape: it gives the rescue a bus signal path + the handshake, merges
 * the rescue's transport beside WebRTC, and reports presence.
 */
type RescueDeps = {
  selfId: string;
  myMemberId: string;
  callbacks: TransportCallbacks;
  handshakeTimeoutMs: number;
  sendSignal(memberId: string, data: JsonValue): void;
  /** Armed by `restartTransport()`: the path was just cut on purpose, so the
   *  first attempt need not wait out the whole grace period. */
  quickStart?: boolean;
  /** The user's own relay (TURN) servers: a rescued link may go through them. */
  turnServers?: RelayServer[];
};
type Rescue = {
  room: TransportRoom;
  onSignal(memberId: string, data: unknown): void;
  notePresence(memberId: string, direct: boolean): void;
  /** Our network may have changed (re-measure, retry soon). */
  networkChanged?(): void;
  /** They left the room: no more attempts, and a fresh start if they come back. */
  forget?(memberId: string): void;
  stop(): Promise<void>;
};
type MakeRescue = (deps: RescueDeps) => Rescue;

type SessionOptions = {
  identity: Identity;
  join: JoinTransport;
  name: string;
  avatar?: number;
  now?: () => number;
  /** Persist the current room across reloads (e.g. `createSessionRoomStorage`). */
  storage?: { load(): StoredRoom | null; save(room: StoredRoom | null): void };
  handshakeTimeoutMs?: number;
  /** Accepted for tests; ownership no longer auto-transfers on disconnect. */
  ownerGraceMs?: number;
  /** The user's own relay (TURN) servers, read at every join. */
  turnServers?: () => RelayServer[];
  /** Keeps apps apart: part of the room id and password derived from a code
   *  (default `easy-peer-room`). Give the bus and transport the same one. */
  namespace?: string;
  /** The invite link shown for a code (default: this page + `#/room/<code>`). */
  inviteLink?: (code: string) => string;
  /** Diagnostics (scope `room`). */
  logger?: PeerRoomLogger;
  /** A Nostr-relay message bus (feature D) — the fallback for peers with no
   *  direct WebRTC path. Omitted in unit tests that use only the memory net. */
  joinBus?: JoinBus;
  /** Direct-link rescue over the bus (needs `joinBus`). */
  rescue?: MakeRescue;
  /** Liveness of direct peers (tests shorten these). */
  heartbeatMs?: number;
  healthMs?: number;
  /** Bus presence period, and how long a silent bus member still counts as
   *  reachable (tests shorten both). */
  presenceMs?: number;
  busPeerTimeoutMs?: number;
};

type PeerInfo = { memberId: string; pub: string; name: string; avatar?: number };

/**
 * One join of the WebRTC transport. Callbacks from an older one (before a
 * `restartTransport()`) are ignored. Handshakes wait for `ready`: the
 * composite over it is installed and its join/leave handlers are registered.
 */
type TransportLink = { readonly seq: number; selfId: string | null; readonly ready: Promise<void>; open(selfId: string): void };

/** An avatar field only when there is one (signed/sent payloads never carry `undefined`). */
const avatarField = (avatar: number | undefined): { avatar: number } | Record<string, never> => (avatar === undefined ? {} : { avatar });

/** For features riding on the room's connections (sharing, chat). */
type RoomEvents = {
  /** A transport is up (a room was entered); `null` when it went away. */
  transport?(room: TransportRoom | null): void;
  /** An ADMITTED peer became reachable. */
  peerActive?(peerId: string, memberId: string): void;
  peerGone?(peerId: string, memberId: string | undefined, reason: PeerGoneReason): void;
  /** About to leave the room on purpose (connections still open): last words. */
  leaving?(): void;
};

class RoomSession {
  private readonly identity: Identity;
  private readonly joinTransport: JoinTransport;
  private readonly now: () => number;
  private readonly storage: SessionOptions['storage'];
  private readonly handshakeTimeoutMs: number;
  /** Read at every join; `restartTransport({ turnServers })` replaces it. */
  private turnServers: () => RelayServer[];
  private readonly namespace: string;
  private readonly linkFor: (code: string) => string;
  private readonly log: PeerRoomLogger;
  private readonly joinBus?: JoinBus;
  private readonly makeRescue?: MakeRescue;
  private rescue: Rescue | null = null;
  private name: string;
  private avatar: number | undefined;

  private transport: TransportRoom | null = null;
  /** Cuts the current composite loose from its WebRTC transport (a restart). */
  private detachComposite: (() => void) | null = null;
  /** The number of the current transport join (see `TransportLink`). */
  private linkSeq = 0;
  /** A `restartTransport()` in progress (restarts run one after another). */
  private restarting: Promise<boolean> | null = null;
  /** The raw Nostr bus under the composite transport (feature D). */
  private bus: Bus | null = null;
  /** Members reachable only over the bus: memberId → last-seen ms. */
  private readonly busPeers = new Map<string, number>();
  /** Action handlers, shared by the WebRTC transport and the bus. */
  private readonly onHandlers = new Map<string, (data: unknown, peerId: string) => void>();
  private presenceTimer: ReturnType<typeof setInterval> | undefined;
  private healthTimer: ReturnType<typeof setInterval> | undefined;
  private readonly heartbeatMs: number;
  private readonly healthMs: number;
  private readonly presenceMs: number;
  private readonly busPeerTimeoutMs: number;
  /** Last time anything arrived from a direct peer. */
  private readonly lastHeard = new Map<string, number>();
  /** Direct peers the transport admitted (the handshake finished). */
  private readonly admitted = new Set<string>();
  /** Admitted direct peers that are alive right now. */
  private readonly healthy = new Set<string>();
  /** Recently delivered message ids (insertion-ordered: oldest first). */
  private readonly seenIds = new Set<string>();
  /** Each member's page id from their bus presence (a reload changes it). */
  private readonly busPage = new Map<string, string>();
  /** Each member's last goodbye on the bus, by their own clock. */
  private readonly busByeAt = new Map<string, number>();
  /** Members that just came back in a new page (a reload or a new tab), until
   *  when: their old direct peer may be a closed tab that still looks alive
   *  for up to `healthMs`, so messages to them also go over the bus. */
  private readonly newPageUntil = new Map<string, number>();
  /** When each direct peer was admitted, so a member's restart notice closes
   *  only the connections it had before (never one that just formed). */
  private readonly peerSince = new Map<string, number>();
  private readonly presenceReplyAt = new Map<string, number>();
  /** Last resync sent to each member: when, and for which reported version. */
  private readonly resyncAt = new Map<string, { at: number; theirs: string }>();
  /** This page load's id, sent in bus presence. */
  private readonly pageId = randomToken(8);
  private readonly onPageHide = () => this.sayBusBye();
  private readonly onNetworkChange = () => this.networkChanged();
  /** The page is shown again (a phone back from the background, a tab
   *  switched back, a back/forward-cache restore): it may have been frozen
   *  and its network may have changed meanwhile, so treat it like a network
   *  change: retry the direct link now instead of after the backoff. */
  private readonly onPageShown = () => {
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
    this.log('room', 'page shown again: retrying the direct link soon');
    this.networkChanged();
  };
  private busPruneTimer: ReturnType<typeof setInterval> | undefined;
  private lastPresenceReplyAt = 0;
  private code: string | null = null;
  private roomId = '';
  private state: RoomState | null = null;
  private keys: Record<string, string> = {};
  private envelope: Signed<RoomStatePayload> | null = null;
  /** The epoch of `envelope` (to notice an epoch change on the next one). */
  private envelopeEpoch: number | undefined;
  /**
   * The last few envelopes that CHANGED the epoch (a handover or a claim),
   * oldest first. Sent before the latest state to a member who may be
   * behind: someone who missed a handover can only verify the new owner's
   * states after seeing the old owner's signed handover (the review's NET-7).
   */
  private handovers: Signed<RoomStatePayload>[] = [];
  /** Room states are checked one at a time, in arrival order (a handover
   *  and the state after it must not race). */
  private roomStateQueue: Promise<void> = Promise.resolve();
  private status: RoomStatus = { kind: 'idle' };
  private notice: string | null = null;
  private generation = 0;

  private readonly peers = new Map<string, PeerInfo>();
  /** My ticket, once admitted by an approver (shown to members who have not
   *  yet heard about me). */
  private myTicket: Signed<TicketPayload> | null = null;
  /** Joiners held for a human decision (approvers) or a broadcast decision
   *  (everyone else). */
  private readonly held = new Map<
    string,
    { name: string; avatar?: number; pub: string; since: number; resolvers: ((accept: boolean) => void)[]; human: boolean }
  >();
  /** What was decided about each joiner. A "yes" is only for the moment until
   *  the room state has them; it ends when they leave (see `decisionOn`). */
  private readonly decided = new Map<string, { accept: boolean; at: number }>();
  /** Tickets seen for admitted joiners (handed to them in the verdict). */
  private readonly tickets = new Map<string, Signed<TicketPayload>>();
  private readonly inRoomWaiters = new Set<() => void>();
  private rejections = 0;
  /** Members whose departure was on purpose: a `bye`, or the owner's state dropped them. */
  private readonly leftOnPurpose = new Set<MemberId>();
  /** The last reason each member went away (shown while they are offline). */
  private readonly departed = new Map<MemberId, PeerGoneReason>();
  /** Set while the room is closing: I am leaving (`left`), or it was ended (`ended`). */
  private closing: PeerGoneReason | null = null;
  private ownerTimer: ReturnType<typeof setTimeout> | undefined;

  private readonly listeners = new Set<() => void>();
  private readonly roomEvents = new Set<RoomEvents>();
  private snapshot: RoomSnapshot;

  constructor(options: SessionOptions) {
    this.identity = options.identity;
    this.joinTransport = options.join;
    this.now = options.now ?? Date.now;
    this.storage = options.storage;
    this.handshakeTimeoutMs = options.handshakeTimeoutMs ?? HANDSHAKE_TIMEOUT_MS;
    this.turnServers = options.turnServers ?? (() => []);
    this.namespace = options.namespace ?? DEFAULT_NAMESPACE;
    this.linkFor = options.inviteLink ?? ((code) => inviteLink(code, typeof location === 'undefined' ? 'https://example.invalid/' : undefined));
    this.log = options.logger ?? noopLogger;
    this.joinBus = options.joinBus;
    this.makeRescue = options.rescue;
    this.heartbeatMs = options.heartbeatMs ?? HEARTBEAT_MS;
    this.healthMs = options.healthMs ?? HEALTH_MS;
    this.presenceMs = options.presenceMs ?? PRESENCE_MS;
    this.busPeerTimeoutMs = options.busPeerTimeoutMs ?? BUS_PEER_TIMEOUT_MS;
    this.name = options.name;
    this.avatar = options.avatar;
    this.snapshot = this.build();
  }

  // ── store plumbing ──────────────────────────────────────────────────────

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };
  getSnapshot = () => this.snapshot;

  private build(): RoomSnapshot {
    const online = new Set<MemberId>([this.identity.memberId]);
    for (const peer of this.peers.values()) if (this.state && isMember(this.state, peer.memberId)) online.add(peer.memberId);
    return {
      status: this.status,
      me: { memberId: this.identity.memberId, name: this.name, ...avatarField(this.avatar) },
      code: this.code,
      link: this.code ? this.linkFor(this.code) : null,
      room: this.state,
      online,
      requests: [...this.held.entries()]
        .filter(([, entry]) => entry.human)
        .map(([memberId, entry]) => ({ memberId, name: entry.name, ...avatarField(entry.avatar), since: entry.since })),
      notice: this.notice,
      departed: new Map([...this.departed].filter(([memberId]) => !online.has(memberId))),
    };
  }

  private emit() {
    this.snapshot = this.build();
    for (const listener of this.listeners) listener();
  }

  private setStatus(status: RoomStatus) {
    const became = status.kind === 'in-room' && this.status.kind !== 'in-room';
    this.status = status;
    if (status.kind === 'in-room') for (const waiter of [...this.inRoomWaiters]) waiter();
    if (became) this.pokePresence();
    this.emit();
  }

  get inRoom(): boolean {
    return this.status.kind === 'in-room';
  }

  get me(): MemberId {
    return this.identity.memberId;
  }

  /** The Trystero room (media for sharing), when connected. */
  get media(): unknown {
    return this.transport?.media ?? null;
  }

  get transportRoom(): TransportRoom | null {
    return this.transport;
  }

  /** `media`, typed: the peer connections (`getPeers()`, by peer id) and streams. */
  get mediaRoom(): MediaRoom | null {
    return (this.transport?.media as MediaRoom | null | undefined) ?? null;
  }

  /** Listen to transport and peer events; returns an unsubscribe. */
  listen(events: RoomEvents): () => void {
    this.roomEvents.add(events);
    if (this.transport) events.transport?.(this.transport);
    return () => this.roomEvents.delete(events);
  }

  /** Is this member reachable by a DIRECT WebRTC peer (not only the bus)?
   *  Streaming and file copies need a direct connection; "My copy" does not. */
  isDirect(memberId: string): boolean {
    return this.hasDirectPeer(memberId);
  }

  /**
   * Resolves `true` as soon as a direct path to this member exists (at once
   * if one does now), or `false` after `timeoutMs` without one. Use it after
   * `restartTransport()`, which resolves when the new connections are in
   * place, before any peer has reconnected over them.
   */
  waitForDirect(memberId: string, timeoutMs = 15_000): Promise<boolean> {
    if (this.isDirect(memberId)) return Promise.resolve(true);
    return new Promise((resolve) => {
      let done = false;
      const check = () => {
        if (this.isDirect(memberId)) finish(true);
      };
      const unsubscribe = this.subscribe(check);
      // Health changes do not always emit; a light poll covers them.
      const poll = setInterval(check, 250);
      const timer = setTimeout(() => finish(false), timeoutMs);
      function finish(value: boolean) {
        if (done) return;
        done = true;
        unsubscribe();
        clearInterval(poll);
        clearTimeout(timer);
        resolve(value);
      }
    });
  }

  /** Where to send something for one member: its live direct peers, else its
   *  relay-bus peer, else nowhere. (A dead direct peer is never chosen.) */
  routeTo(memberId: string): string[] {
    const direct = this.healthyPeersOf(memberId);
    if (direct.length > 0) return direct;
    return this.peers.has('bus:' + memberId) ? ['bus:' + memberId] : [];
  }

  /** The member a connected peer is (after its handshake). */
  memberOfPeer(peerId: string): string | undefined {
    return this.peers.get(peerId)?.memberId;
  }

  /** Connected peers of a member (a member may have several tabs open). */
  peersOfMember(memberId: string): string[] {
    return [...this.peers.entries()].filter(([, info]) => info.memberId === memberId).map(([peerId]) => peerId);
  }

  /** Display name of a member, from the room or their handshake. */
  nameOf(memberId: string): string {
    return this.state?.members[memberId]?.name ?? [...this.peers.values()].find((info) => info.memberId === memberId)?.name ?? 'Someone';
  }

  dismissNotice() {
    this.notice = null;
    this.emit();
  }

  // ── entering a room ─────────────────────────────────────────────────────

  /** A brand-new room, with you as its owner. `code` must be a room code
   *  (`isRoomCode`: a short one or 16-128 URL-safe characters such as a UUID). */
  async create(code: string = newRoomCode()): Promise<string> {
    if (!isRoomCode(code)) throw new TypeError(`not a room code: ${JSON.stringify(code)} (use newRoomCode() or 16-128 URL-safe characters)`);
    await this.open(code, { create: true });
    return code;
  }

  /** Ask to join a room: a code, or anything `parseRoomInput` understands (a pasted link). */
  async join(input: string): Promise<void> {
    const code = parseRoomInput(input);
    if (!code) throw new TypeError(`not a room code: ${JSON.stringify(input)}`);
    await this.open(code, { create: false });
  }

  /** Nobody answered: become the owner of this code yourself. */
  async createInstead(): Promise<void> {
    if (!this.code || this.inRoom) return;
    this.becomeOwnerOfNewRoom();
  }

  /** Rejoin the room stored before a reload, if any. */
  async resume(): Promise<boolean> {
    const stored = this.storage?.load();
    if (!stored) return false;
    await this.open(stored.code, { create: false, envelope: stored.envelope });
    return true;
  }

  private async open(code: string, how: { create: boolean; envelope?: Signed<RoomStatePayload> | null }) {
    await this.leave({ silent: true });
    const generation = ++this.generation;
    // Whatever was built before a failure (the review's UI-3): torn down, and
    // the status says what went wrong instead of "in the room" forever.
    let webrtc: TransportRoom | null = null;
    try {
      await this.enter(code, how, generation, (built) => (webrtc = built));
    } catch (error) {
      console.warn('[easy-peer-room] could not open the room:', error);
      if (generation !== this.generation) return;
      const half = webrtc as TransportRoom | null;
      if (half && half !== this.transport) void Promise.resolve(half.leave()).catch(() => {});
      await this.leave({ silent: true, keepStatus: true });
      this.code = null;
      this.state = null;
      this.storage?.save(null);
      this.setStatus({ kind: 'error', message: error instanceof Error ? error.message : String(error) });
    }
  }

  private async enter(
    code: string,
    how: { create: boolean; envelope?: Signed<RoomStatePayload> | null },
    generation: number,
    built: (webrtc: TransportRoom) => void,
  ) {
    this.code = code;
    this.roomId = await transportRoomId(code, this.namespace);
    this.rejections = 0;
    this.notice = null;
    this.closing = null;
    this.leftOnPurpose.clear();
    this.departed.clear();
    if (how.create) {
      this.becomeOwnerOfNewRoom();
    } else if (how.envelope && (await this.adoptStored(how.envelope))) {
      this.setStatus({ kind: 'in-room' });
    } else {
      this.setStatus({ kind: 'waiting', since: this.now(), heard: 0 });
    }
    const link = this.newLink();
    const webrtc = await this.joinTransport(this.roomId, transportPassword(code, this.namespace), this.webrtcCallbacks(link), {
      handshakeTimeoutMs: this.handshakeTimeoutMs,
      turnServers: this.turnServers(),
    });
    built(webrtc);
    if (generation !== this.generation) {
      void webrtc.leave();
      return;
    }
    // The bus runs ALONGSIDE WebRTC: a composite transport fans out sends to
    // both and merges what comes back, so the session and every feature ride
    // both paths unchanged. A directly-connected pair prefers WebRTC (bus
    // duplicates are dropped in `busDeliver`).
    if (this.joinBus) {
      try {
        this.bus = await this.joinBus(this.roomId, code, {
          onMessage: (plaintext) => void this.busDeliver(plaintext),
          // Back on the relays after a drop: announce now (others resync us).
          onReopen: () => this.pokePresence(),
        });
      } catch {
        this.bus = null; // relays unreachable: WebRTC still works
      }
      if (generation !== this.generation) {
        void webrtc.leave();
        void this.bus?.leave();
        return;
      }
    }
    this.install(webrtc, link);
    if (typeof window !== 'undefined') {
      window.addEventListener('pagehide', this.onPageHide);
      window.addEventListener('online', this.onNetworkChange);
      window.addEventListener('pageshow', this.onPageShown);
      if (typeof document !== 'undefined') document.addEventListener('visibilitychange', this.onPageShown);
      (navigator as Navigator & { connection?: EventTarget }).connection?.addEventListener?.('change', this.onNetworkChange);
    }
    if (this.bus) this.startBusPresence();
    this.persist();
  }

  /** A new transport join: older joins' callbacks are ignored from now on. */
  private newLink(): TransportLink {
    let open!: () => void;
    const ready = new Promise<void>((resolve) => (open = resolve));
    const link: TransportLink = {
      seq: ++this.linkSeq,
      selfId: null,
      ready,
      open: (selfId) => {
        link.selfId = selfId;
        open();
      },
    };
    return link;
  }

  private isLive(link: TransportLink): boolean {
    return link.seq === this.linkSeq;
  }

  /** What the WebRTC transport calls back (ignored once that join is replaced). */
  private webrtcCallbacks(link: TransportLink): TransportCallbacks {
    return {
      onPeerHandshake: (peerId, send, receive) => this.handshake(peerId, send, receive, link),
      onJoinError: ({ peerId, error }) => {
        if (!this.isLive(link)) return;
        // Found through the relays, but the two networks have no direct WebRTC
        // path. With the bus (feature D) this is no longer fatal — join, chat
        // and "My copy" still work over the relays — so only note it while we
        // are still waiting AND the bus is not carrying us.
        if (/after exchanging SDP/i.test(error) && this.status.kind === 'waiting' && !this.bus) {
          this.setStatus({ ...this.status, unreachable: (this.status.unreachable ?? 0) + 1 });
        }
        this.onHandshakeFailed(peerId);
      },
    };
  }

  /** The direct-link rescue beside WebRTC (with the bus and a rescue factory). */
  private armRescue(webrtc: TransportRoom, link: TransportLink, quickStart = false): TransportRoom {
    if (!this.bus || !this.makeRescue) return webrtc;
    const rescue = this.makeRescue({
      selfId: webrtc.selfId,
      myMemberId: this.me,
      callbacks: {
        onPeerHandshake: (peerId, send, receive, _initiator, selfIdAsSeen) => this.handshake(peerId, send, receive, link, selfIdAsSeen),
        onJoinError: ({ peerId, error }) => {
          if (!this.isLive(link)) return;
          console.warn('[easy-peer-room] direct link handshake failed:', peerId, error);
          this.onHandshakeFailed(peerId);
        },
      },
      handshakeTimeoutMs: this.handshakeTimeoutMs,
      sendSignal: (memberId, data) => void this.sendBus('link', data, [memberId]),
      quickStart,
      turnServers: this.turnServers(),
    });
    this.rescue = rescue;
    return mergeTransports(webrtc, rescue.room);
  }

  /** Put a joined WebRTC transport (+ the rescue) under the composite and wire the session to it. */
  private install(webrtc: TransportRoom, link: TransportLink, options: { restarted?: boolean } = {}) {
    const direct = this.armRescue(webrtc, link, options.restarted);
    const { room: transport, detach } = this.makeComposite(direct);
    this.transport = transport;
    this.detachComposite = detach;
    for (const events of this.roomEvents) events.transport?.(transport);
    transport.onPeerJoin((peerId) => this.onPeerJoin(peerId));
    transport.onPeerLeave((peerId) => this.onPeerLeave(peerId));
    transport.on('room-state', (data) => void this.onRoomState(data));
    transport.on('decision', (data) => void this.onDecision(data));
    transport.on('member-op', (data, peerId) => void this.onMemberOp(data, peerId));
    transport.on('kick', (data) => void this.onKick(data));
    transport.on('bye', (data) => void this.onBye(data));
    this.startHealth(direct);
    link.open(transport.selfId);
  }

  private becomeOwnerOfNewRoom() {
    this.state = createRoom(this.code!, { id: this.me, name: this.name, avatar: this.avatar }, this.now());
    this.keys = { [this.me]: this.identity.publicKey };
    this.setStatus({ kind: 'in-room' });
    void this.publish();
  }

  private async adoptStored(envelope: Signed<RoomStatePayload>): Promise<boolean> {
    const parsed = roomStateSchema.safeParse(envelope);
    if (!parsed.success) return false;
    const payload = await openSigned('wt-room-state', parsed.data);
    if (!payload || payload.state.code !== this.code || payload.keys[parsed.data.by] !== parsed.data.pub) return false;
    if (!payload.state.members[this.me]) return false;
    this.state = payload.state as RoomState;
    this.keys = payload.keys;
    this.envelope = parsed.data;
    this.envelopeEpoch = this.state.epoch;
    return true;
  }

  // ── the handshake ───────────────────────────────────────────────────────

  private transcript(from: string, to: string, fromNonce: string, toNonce: string) {
    return utf8(`wt-proof\n${canonicalJson({ room: this.roomId, from, to, fromNonce, toNonce })}`);
  }

  private async handshake(peerId: string, send: HandshakeSend, receive: HandshakeReceive, link: TransportLink, selfIdAsSeen?: string): Promise<void> {
    if (!this.isLive(link)) throw new Error('transport restarted');
    if (!selfIdAsSeen && link.selfId === null) await link.ready;
    const selfId = selfIdAsSeen ?? link.selfId!;
    const nonce = randomToken(16);
    await send({
      t: 'hello',
      v: 1,
      pub: this.identity.publicKey,
      name: this.name,
      ...avatarField(this.avatar),
      nonce,
      inRoom: this.inRoom,
    });
    const hello: Hello = helloSchema.parse((await receive()).data);
    const theirId = await memberIdOf(hello.pub);
    const sig = await this.identity.sign(this.transcript(selfId, peerId, nonce, hello.nonce));
    await send({ t: 'proof', sig, ...(this.myTicket ? { ticket: this.myTicket } : {}) });
    const proof = proofSchema.parse((await receive()).data);
    if (!(await verifySignature(hello.pub, proof.sig, this.transcript(peerId, selfId, hello.nonce, nonce)))) {
      throw new Error('bad proof');
    }
    if (!this.isLive(link)) throw new Error('transport restarted');
    this.peers.set(peerId, { memberId: theirId, pub: hello.pub, name: hello.name, ...avatarField(hello.avatar) });

    let theyInRoom = hello.inRoom;
    let pendingReceive: Promise<{ data: unknown }> | null = null;
    if (!this.inRoom && !theyInRoom) {
      // Neither of us is in yet: wait for whichever gets in first.
      pendingReceive = receive();
      const first = await Promise.race([this.whenInRoom().then(() => 'me' as const), pendingReceive.then(() => 'them' as const)]);
      if (first === 'me') {
        await send({ t: 'status', inRoom: true, ...(this.myTicket ? { ticket: this.myTicket } : {}) });
      } else {
        const status = (await pendingReceive).data as { t?: string; inRoom?: boolean; ticket?: unknown };
        pendingReceive = null;
        if (status?.t !== 'status' || status.inRoom !== true) throw new Error('bad status');
        theyInRoom = true;
        if (status.ticket) proof.ticket = ticketSchema.parse(status.ticket);
        if (this.inRoom) await send({ t: 'status', inRoom: true, ...(this.myTicket ? { ticket: this.myTicket } : {}) });
      }
    }

    if (this.inRoom && theyInRoom) {
      if (this.state && isMember(this.state, theirId)) return;
      if (proof.ticket && (await this.acceptTicket(proof.ticket, theirId))) return;
      throw new Error('not a member of this room');
    }
    if (!this.inRoom && theyInRoom) {
      // Someone in the room has my knock NOW, while they decide. Counting
      // only once their verdict came back left the joiner reading "Nobody from
      // this room is online yet" for the whole decision (the 2026-12-12 flow
      // review measured a minute of it while the owner already had the toast).
      if (this.status.kind === 'waiting') this.setStatus({ ...this.status, heard: this.status.heard + 1 });
      const verdict = verdictSchema.parse((await (pendingReceive ?? receive())).data);
      if (!verdict.accept) {
        this.noteRejection(verdict.reason === 'banned' ? 'banned' : 'rejected');
        throw new Error('rejected');
      }
      if (verdict.ticket && !this.myTicket) {
        const mine = await openSigned('wt-ticket', verdict.ticket);
        if (mine?.member === this.me && mine.room === this.roomId) this.myTicket = verdict.ticket;
      }
      return; // the room state follows as a message
    }
    // I am in the room; they are asking to join.
    if (!this.state) throw new Error('left the room');
    const accept = await this.decideJoiner(theirId, hello.name, hello.pub, hello.avatar);
    const banned = this.state?.banned.includes(theirId) ?? false;
    const ticket = accept ? this.tickets.get(theirId) : undefined;
    await send({
      t: 'verdict',
      accept,
      ...(accept ? {} : { reason: banned ? 'banned' : 'rejected' }),
      ...(ticket ? { ticket } : {}),
    });
    if (!accept) throw new Error('denied');
  }

  private whenInRoom(): Promise<void> {
    if (this.inRoom) return Promise.resolve();
    return new Promise((resolve) => {
      const waiter = () => {
        this.inRoomWaiters.delete(waiter);
        resolve();
      };
      this.inRoomWaiters.add(waiter);
    });
  }

  private decideJoiner(memberId: string, name: string, pub: string, avatar?: number): Promise<boolean> {
    const state = this.state!;
    if (state.banned.includes(memberId)) return Promise.resolve(false);
    if (isMember(state, memberId)) return Promise.resolve(true);
    const known = this.decisionOn(memberId);
    if (known !== undefined) return Promise.resolve(known);
    return new Promise((resolve) => {
      const entry = this.held.get(memberId) ?? {
        name,
        ...avatarField(avatar),
        pub,
        since: this.now(),
        resolvers: [],
        human: canApprove(state, this.me),
      };
      entry.resolvers.push(resolve);
      this.held.set(memberId, entry);
      this.emit();
    });
  }

  /** What was decided about a joiner who is not a member, if it still holds. */
  private decisionOn(memberId: string): boolean | undefined {
    const decision = this.decided.get(memberId);
    if (decision?.accept && this.now() - decision.at > ADMITTED_FOR_MS) {
      this.decided.delete(memberId);
      return undefined;
    }
    return decision?.accept;
  }

  private settle(memberId: string, accept: boolean) {
    this.decided.set(memberId, { accept, at: this.now() });
    const entry = this.held.get(memberId);
    this.held.delete(memberId);
    entry?.resolvers.forEach((resolve) => resolve(accept));
    this.emit();
  }

  private onHandshakeFailed(peerId: string) {
    const info = this.peers.get(peerId);
    this.peers.delete(peerId);
    if (info) this.dropKnock(info.memberId);
  }

  /** A joiner gave up, went away or timed out: their request goes, unless
   *  another connection of theirs is still asking. */
  private dropKnock(memberId: string) {
    if (!this.held.has(memberId)) return;
    if ([...this.peers.values()].some((peer) => peer.memberId === memberId)) return;
    this.held.delete(memberId);
    this.emit();
  }

  private noteRejection(reason: 'rejected' | 'banned') {
    this.rejections += 1;
    this.setStatus({ kind: 'rejected', reason });
    void this.transport?.leave();
    this.transport = null;
    this.detachComposite = null;
    this.storage?.save(null);
  }

  // ── the relay bus (feature D) ─────────────────────────────────────────────

  /**
   * One transport over WebRTC (+ rescued links) AND the relay bus. Every
   * message carries an id, goes over every path that may work, and is
   * delivered once (whichever copy lands first): a direct peer that died
   * without a goodbye can no longer swallow messages.
   *
   * `detach()` (a transport restart) cuts it loose from `webrtc`: nothing
   * from those connections reaches the session any more, and whatever is
   * still sent through it goes over the bus only.
   */
  private makeComposite(webrtc: TransportRoom): { room: TransportRoom; detach(): void } {
    const joins: ((peerId: string) => void)[] = [];
    const leaves: ((peerId: string) => void)[] = [];
    let detached = false;
    let left: Promise<void> | null = null;
    webrtc.onPeerJoin((peerId) => {
      if (!detached) joins.forEach((handler) => handler(peerId));
    });
    webrtc.onPeerLeave((peerId) => {
      if (!detached) leaves.forEach((handler) => handler(peerId));
    });
    const toBus = async (action: string, data: JsonValue, to?: string[]) => {
      const bus = this.bus;
      if (bus) bus.send(await this.wrapBus(action, data, to));
    };
    webrtc.on('hb', (_data, peerId) => {
      if (!detached) this.heard(peerId);
    });
    const room: TransportRoom = {
      selfId: webrtc.selfId,
      send: async (action, data, target) => {
        const wire: JsonValue = { [WIRE_KEY]: randomToken(8), d: data };
        if (target === undefined) {
          await Promise.all([detached ? null : webrtc.send(action, wire), toBus(action, wire)]);
          return;
        }
        const targets = ([] as string[]).concat(target);
        const direct = targets.filter((id) => !id.startsWith('bus:'));
        const busMembers = new Set(targets.filter((id) => id.startsWith('bus:')).map((id) => id.slice(4)));
        // A direct peer that has gone quiet may be dead: send over the bus too.
        for (const id of direct) {
          const member = this.peers.get(id)?.memberId;
          if (member && (detached || !this.healthy.has(id) || this.isNewPage(member) || this.now() - (this.lastHeard.get(id) ?? 0) > this.heartbeatMs * 1.5) && this.bus) busMembers.add(member);
        }
        await Promise.all([direct.length > 0 && !detached ? webrtc.send(action, wire, direct) : null, busMembers.size > 0 ? toBus(action, wire, [...busMembers]) : null]);
      },
      on: (action, handler) => {
        this.onHandlers.set(action, handler);
        webrtc.on(action, (data, peerId) => {
          if (detached) return;
          this.heard(peerId);
          const unwrapped = this.unwrapWire(data);
          if (unwrapped) handler(unwrapped.data as JsonValue, peerId);
        });
      },
      onPeerJoin: (handler) => joins.push(handler),
      onPeerLeave: (handler) => leaves.push(handler),
      peers: () => (detached ? [] : webrtc.peers()),
      closePeer: (peerId) => {
        if (!detached && !peerId.startsWith('bus:')) webrtc.closePeer(peerId);
      },
      // Once: a restart and a leave() racing must not leave Trystero's room twice.
      leave: () => (left ??= Promise.resolve(webrtc.leave())),
      media: webrtc.media,
    };
    return {
      room,
      detach: () => {
        detached = true;
      },
    };
  }

  /** `{i, d}` → the data, once per id; null for a duplicate. Data without an
   *  id (an older client) is delivered as is. */
  private unwrapWire(data: unknown): { data: unknown } | null {
    if (data && typeof data === 'object' && !Array.isArray(data) && typeof (data as Record<string, unknown>)[WIRE_KEY] === 'string' && 'd' in data) {
      const id = (data as Record<string, unknown>)[WIRE_KEY] as string;
      if (this.seenIds.has(id)) return null;
      this.seenIds.add(id);
      if (this.seenIds.size > SEEN_IDS) this.seenIds.delete(this.seenIds.values().next().value as string);
      return { data: (data as { d: unknown }).d };
    }
    return { data };
  }

  // ── direct-peer health ─────────────────────────────────────────────────

  private heard(peerId: string) {
    this.lastHeard.set(peerId, this.now());
    if (this.admitted.has(peerId) && !this.healthy.has(peerId)) this.setHealth(peerId, true);
  }

  private healthyPeersOf(memberId: string): string[] {
    return [...this.healthy].filter((peerId) => this.peers.get(peerId)?.memberId === memberId);
  }

  private startHealth(webrtc: TransportRoom) {
    clearInterval(this.healthTimer);
    this.healthTimer = setInterval(() => {
      if (webrtc.peers().length > 0) void webrtc.send('hb', 0);
      const cutoff = this.now() - this.healthMs;
      for (const peerId of [...this.healthy]) {
        if ((this.lastHeard.get(peerId) ?? 0) < cutoff) this.setHealth(peerId, false);
      }
    }, this.heartbeatMs);
  }

  /**
   * A direct peer went quiet (or came back). Features see a quiet peer as
   * gone (streams over it are dead) and the member falls back to the bus at
   * once; a peer that recovers is active again (features re-announce).
   */
  private setHealth(peerId: string, alive: boolean) {
    const info = this.peers.get(peerId);
    if (!info) return;
    this.log('room', alive ? 'direct peer alive again' : 'direct peer went quiet', { peer: peerId.slice(0, 6), member: info.memberId.slice(0, 6) });
    if (alive) {
      this.healthy.add(peerId);
      this.dropBusPeer(info.memberId);
      this.onPeerJoin(peerId, { revived: true });
      return;
    }
    if (!this.healthy.delete(peerId)) return;
    this.bus?.prove?.();
    const reason = this.goneReason(info.memberId);
    this.departed.set(info.memberId, reason);
    for (const events of this.roomEvents) events.peerGone?.(peerId, info.memberId, reason);
    if (this.healthyPeersOf(info.memberId).length === 0) this.ensureBusPeer(info.memberId);
    this.emit();
  }

  /** A member with no live direct peer is reached over the bus. */
  private ensureBusPeer(memberId: string) {
    const peerId = 'bus:' + memberId;
    if (!this.bus || !this.state || !isMember(this.state, memberId) || this.peers.has(peerId)) return;
    const seen = this.busPeers.get(memberId);
    if (seen === undefined || seen < this.now() - this.busPeerTimeoutMs) return; // not on the bus either
    const known = [...this.peers.values()].find((info) => info.memberId === memberId);
    this.peers.set(peerId, {
      memberId,
      pub: known?.pub ?? this.keys[memberId] ?? '',
      name: this.state.members[memberId]?.name ?? known?.name ?? 'Someone',
      ...avatarField(this.state.members[memberId]?.avatar),
    });
    this.onPeerJoin(peerId);
    this.rescue?.notePresence(memberId, false);
  }

  /** The member has a live direct peer again: its bus peer goes. */
  private dropBusPeer(memberId: string) {
    const peerId = 'bus:' + memberId;
    if (this.peers.has(peerId)) this.onPeerLeave(peerId);
  }

  private networkChanged() {
    // Our address may have changed: tell everyone now (the bus reconnects by
    // itself), and let the rescue re-measure and retry (it also nudges the
    // members it has no direct link to, so their side retries too).
    this.pokePresence();
    this.rescue?.networkChanged?.();
  }

  private sayBusBye() {
    const bus = this.bus;
    if (!bus) return;
    void this.wrapBus('bus-bye', {}).then((plaintext) => bus.send(plaintext));
  }

  private async sendBus(action: string, data: JsonValue, to?: string[]) {
    const bus = this.bus;
    if (bus) bus.send(await this.wrapBus(action, data, to));
  }

  /** Sign + tag an outgoing bus message (authenticity is the identity key's;
   *  the bus itself only encrypts). `to` restricts it to named members. */
  private async wrapBus(action: string, data: JsonValue, to?: string[]): Promise<string> {
    const sealed = await seal(this.identity, 'wt-bus', {
      room: this.roomId,
      action,
      data,
      to: to ?? null,
      at: this.now(),
      n: randomToken(8),
    });
    return JSON.stringify(sealed);
  }

  private async unwrapBus(
    plaintext: string,
  ): Promise<{ action: string; data: unknown; by: string; pub: string; to: string[] | null; at: number } | null> {
    let sealed: Signed<unknown>;
    try {
      sealed = JSON.parse(plaintext) as Signed<unknown>;
    } catch {
      return null;
    }
    if (!sealed || typeof sealed !== 'object' || !('payload' in sealed)) return null;
    const payload = (await openSigned('wt-bus', sealed)) as {
      room: string;
      action: string;
      data: unknown;
      to: string[] | null;
      at?: unknown;
    } | null;
    if (!payload || payload.room !== this.roomId) return null;
    const at = typeof payload.at === 'number' ? payload.at : 0;
    return { action: payload.action, data: payload.data, by: sealed.by, pub: sealed.pub, to: payload.to ?? null, at };
  }

  private async busDeliver(plaintext: string) {
    const generation = this.generation;
    const msg = await this.unwrapBus(plaintext);
    if (generation !== this.generation) return; // left while it was being checked
    if (!msg || msg.by === this.me) return; // malformed, or our own echo
    if (msg.to && !msg.to.includes(this.me)) return; // addressed to someone else
    if (msg.action === 'bus-presence') {
      // Relays repeat the last seconds to a page that just opened, newest
      // first: "I am here" from before their goodbye is not a new knock.
      if (msg.at <= (this.busByeAt.get(msg.by) ?? -Infinity)) return;
      if (this.busByeAt.delete(msg.by)) this.leftOnPurpose.delete(msg.by);
      this.onBusPresence(msg.by, msg.pub, msg.data);
      return;
    }
    if (msg.action === 'bus-bye') {
      this.busByeAt.set(msg.by, Math.max(msg.at, this.busByeAt.get(msg.by) ?? 0));
      this.onBusBye('bus:' + msg.by);
      return;
    }
    if (msg.action === 'transport-restarted') {
      this.onMemberRestarted(msg.by, msg.at);
      return;
    }
    // Direct-link rescue signalling (its own protocol, never a room action).
    if (msg.action === 'link') {
      this.rescue?.onSignal(msg.by, msg.data);
      return;
    }
    // Both paths carry everything; each message is handled once (by id).
    const unwrapped = this.unwrapWire(msg.data);
    if (!unwrapped) return;
    // Attribute it to the member's live direct peer when there is one (so
    // replies take the fast path); else to its bus peer, registered first so
    // features know the sender (a presence may still be on its way).
    const direct = this.healthyPeersOf(msg.by)[0];
    if (!direct && this.state && isMember(this.state, msg.by) && !this.peers.has('bus:' + msg.by) && msg.at > (this.busByeAt.get(msg.by) ?? -Infinity)) {
      this.busPeers.set(msg.by, this.now());
      this.ensureBusPeer(msg.by);
    }
    this.onHandlers.get(msg.action)?.(unwrapped.data as JsonValue, direct ?? 'bus:' + msg.by);
  }

  /** The member came back in a new page moments ago (see `newPageUntil`). */
  private isNewPage(memberId: string): boolean {
    const until = this.newPageUntil.get(memberId);
    if (until === undefined) return false;
    if (until > this.now()) return true;
    this.newPageUntil.delete(memberId);
    return false;
  }

  /** A live (heard-from) direct peer of this member exists. */
  private hasDirectPeer(memberId: string): boolean {
    return this.healthyPeersOf(memberId).length > 0;
  }

  private onBusPresence(by: string, pub: string, data: unknown) {
    const info = (data ?? {}) as {
      name?: string;
      avatar?: number;
      inRoom?: boolean;
      reply?: boolean;
      page?: string;
      epoch?: number;
      version?: number;
    };
    this.busPeers.set(by, this.now());
    const name = typeof info.name === 'string' ? info.name : 'Someone';
    const avatar = typeof info.avatar === 'number' ? info.avatar : undefined;
    // A new page id = they reloaded or rejoined: features must re-sync, so
    // their bus peer leaves and joins again.
    const page = typeof info.page === 'string' ? info.page : undefined;
    const previousPage = this.busPage.get(by);
    if (page) this.busPage.set(by, page);
    if (page && previousPage && previousPage !== page) {
      // Until the old page's direct peer is known dead (or the new page's is
      // up), whatever we send them goes over the bus too (dedup is by id).
      this.newPageUntil.set(by, this.now() + this.healthMs);
      if (this.peers.has('bus:' + by)) this.onPeerLeave('bus:' + by);
    }
    // A fresh presence (a tick, or "I'm back") always gets a resync if behind;
    // a mere reply only if we did not just send one for that version.
    // Let in, but no state has reached them at all: behind on everything.
    const without = info.inRoom === false && info.epoch === undefined;
    this.resyncIfBehind(by, without ? 0 : info.epoch, without ? 0 : info.version, !info.reply);
    if (!this.hasDirectPeer(by)) {
      const peerId = 'bus:' + by;
      if (this.state && isMember(this.state, by)) {
        const existing = this.peers.get(peerId);
        this.peers.set(peerId, { memberId: by, pub, name, ...avatarField(avatar) });
        if (existing) this.emit();
        else this.onPeerJoin(peerId);
      } else if (this.inRoom && this.state && !this.held.has(by) && this.decisionOn(by) === undefined) {
        // A joiner reachable only over the bus: show it (approvers) and record
        // the context (everyone), exactly as the WebRTC handshake would. On
        // approve, the decision + room-state broadcast over the bus admit them.
        void this.decideJoiner(by, name, pub, avatar);
        if (this.isOwner) void this.publish();
      }
    }
    if (this.inRoom && this.state && isMember(this.state, by)) this.rescue?.notePresence(by, this.hasDirectPeer(by));
    // A new (non-reply) presence: echo ours back once, throttled per member
    // (a room-wide throttle let one member's presence eat another's reply).
    if (!info.reply && this.now() - (this.presenceReplyAt.get(by) ?? 0) > 800 && this.now() - this.lastPresenceReplyAt > 150) {
      this.presenceReplyAt.set(by, this.now());
      this.lastPresenceReplyAt = this.now();
      this.broadcastPresence(true);
    }
  }

  /** A member's presence says their room state is older than ours: send ours
   *  (the bus is lossy, and a room-state broadcast goes out only once). */
  private resyncIfBehind(memberId: string, epoch: unknown, version: unknown, fresh = false) {
    if (!this.state || !this.envelope || typeof epoch !== 'number' || typeof version !== 'number') return;
    if (!isMember(this.state, memberId)) return;
    const theirs = { ...this.state, epoch, version };
    if (!isNewer(this.state, theirs)) return;
    // Rate-limited per reported version: a member still behind on the SAME
    // version gets it again only after a while; a newer gap goes out now.
    const key = `${epoch}.${version}`;
    const last = this.resyncAt.get(memberId);
    if (!fresh && last && last.theirs === key && this.now() - last.at < RESYNC_MS) return;
    this.resyncAt.set(memberId, { at: this.now(), theirs: key });
    const route = this.routeTo(memberId);
    this.sendState(route.length > 0 ? route : ['bus:' + memberId]);
  }

  private onBusBye(peerId: string) {
    this.busPeers.delete(peerId.slice(4));
    if (this.peers.has(peerId)) this.onPeerLeave(peerId);
    this.dropKnock(peerId.slice(4));
  }

  private broadcastPresence(reply = false) {
    if (!this.bus) return;
    const version: Record<string, number> = this.state ? { epoch: this.state.epoch, version: this.state.version } : {};
    void this.wrapBus('bus-presence', {
      name: this.name,
      ...avatarField(this.avatar),
      inRoom: this.inRoom,
      reply,
      page: this.pageId,
      ...version,
    }).then((plaintext) => this.bus?.send(plaintext));
  }

  /** Announce presence now (on a membership/status change), not in 8 s. */
  private pokePresence() {
    if (this.bus) this.broadcastPresence(false);
  }

  private startBusPresence() {
    this.broadcastPresence();
    this.presenceTimer = setInterval(() => this.broadcastPresence(), this.presenceMs);
    this.busPruneTimer = setInterval(
      () => {
        const cutoff = this.now() - this.busPeerTimeoutMs;
        for (const [by, last] of this.busPeers) {
          if (last >= cutoff) continue;
          this.busPeers.delete(by);
          if (this.peers.has('bus:' + by)) this.onPeerLeave('bus:' + by);
          this.dropKnock(by);
        }
      },
      Math.min(5_000, this.busPeerTimeoutMs / 2),
    );
  }

  // ── approvals ───────────────────────────────────────────────────────────

  async approve(memberId: string): Promise<void> {
    const entry = this.held.get(memberId);
    if (!entry || !this.state || !canApprove(this.state, this.me)) return;
    const ticket = await seal<TicketPayload>(this.identity, 'wt-ticket', {
      kind: 'ticket',
      room: this.roomId,
      member: memberId,
      pub: entry.pub,
      name: entry.name,
      ...avatarField(entry.avatar),
      at: this.now(),
    });
    const decision = await seal<DecisionPayload>(this.identity, 'wt-decision', {
      kind: 'admitted',
      room: this.roomId,
      member: memberId,
      ticket,
    });
    this.tickets.set(memberId, ticket);
    if (this.isOwner) this.admitWithTicket(ticket.payload);
    this.settle(memberId, true);
    await this.transport?.send('decision', decision);
  }

  async reject(memberId: string): Promise<void> {
    if (!this.held.has(memberId) || !this.state || !canApprove(this.state, this.me)) return;
    const decision = await seal<DecisionPayload>(this.identity, 'wt-decision', {
      kind: 'rejected',
      room: this.roomId,
      member: memberId,
    });
    this.settle(memberId, false);
    await this.transport?.send('decision', decision);
  }

  /** A ticket signed by someone who may approve in OUR view of the room. */
  private async acceptTicket(ticket: Signed<TicketPayload>, expectedMember?: string): Promise<boolean> {
    const generation = this.generation;
    const parsed = ticketSchema.safeParse(ticket);
    if (!parsed.success || !this.state) return false;
    const payload = await openSigned('wt-ticket', parsed.data);
    if (!payload || payload.room !== this.roomId) return false;
    if (expectedMember && payload.member !== expectedMember) return false;
    if ((await memberIdOf(payload.pub)) !== payload.member) return false;
    if (generation !== this.generation || !this.state) return false; // left while it was being checked
    if (!canApprove(this.state, parsed.data.by) || this.keys[parsed.data.by] !== parsed.data.pub) return false;
    if (this.state.banned.includes(payload.member)) return false;
    if (this.isOwner) this.admitWithTicket(payload);
    return true;
  }

  private admitWithTicket(ticket: TicketPayload) {
    if (!this.state || isMember(this.state, ticket.member)) return;
    this.keys = { ...this.keys, [ticket.member]: ticket.pub };
    this.applyAsOwner({ type: 'request', id: ticket.member, name: ticket.name, avatar: ticket.avatar, at: ticket.at });
    this.applyAsOwner({ type: 'admit', by: this.state.owner, id: ticket.member, at: this.now() });
  }

  private async onDecision(data: unknown) {
    const parsed = decisionSchema.safeParse(data);
    if (!parsed.success || !this.state) return;
    const generation = this.generation;
    const payload = await openSigned('wt-decision', parsed.data);
    if (generation !== this.generation) return;
    if (!payload || payload.room !== this.roomId || !this.state) return;
    if (!canApprove(this.state, parsed.data.by) || this.keys[parsed.data.by] !== parsed.data.pub) return;
    if (payload.kind === 'admitted') {
      if (!payload.ticket || !(await this.acceptTicket(payload.ticket, payload.member)) || generation !== this.generation) return;
      if (payload.member === this.me) return;
      this.tickets.set(payload.member, payload.ticket);
      this.settle(payload.member, true);
    } else {
      this.settle(payload.member, false);
    }
  }

  // ── room state ──────────────────────────────────────────────────────────

  get isOwner(): boolean {
    return this.state?.owner === this.me;
  }

  private applyAsOwner(action: RoomAction) {
    if (!this.state || !this.isOwner) return;
    const before = this.state;
    this.state = roomReducer(this.state, action);
    this.noteChanges(before, this.state);
    // Keys of people no longer in the room are dropped with them. (Pending
    // joiners keep theirs: admitting is request → admit, and dropping the
    // key in between made every later signature of theirs unverifiable.)
    this.keys = Object.fromEntries(Object.entries(this.keys).filter(([id]) => this.state!.members[id] || this.state!.pending[id]));
    // Published even when this action handed ownership AWAY (leave,
    // transfer): the old owner's signature is what makes the handover valid.
    void this.publish({ handover: true });
    this.pokePresence();
    this.emit();
  }

  /**
   * Sign and broadcast the current state. Only the owner signs — or the
   * previous owner, once, for the state that hands the room over.
   */
  private async publish(options: { target?: string; handover?: boolean } = {}) {
    if (!this.state || (!this.isOwner && !options.handover)) return;
    const previousEpoch = this.envelopeEpoch;
    const epoch = this.state.epoch;
    this.envelope = await seal<RoomStatePayload>(this.identity, 'wt-room-state', {
      kind: 'room-state',
      state: this.state,
      // The signer's key always travels, so receivers can verify it — even
      // when the signer just left the room.
      keys: { ...this.keys, [this.me]: this.identity.publicKey },
    } as RoomStatePayload);
    this.envelopeEpoch = epoch;
    if (previousEpoch !== undefined && previousEpoch !== epoch) this.noteHandover(this.envelope);
    this.persist();
    if (options.target) this.sendState(options.target);
    else await this.transport?.send('room-state', this.envelope, options.target);
  }

  private noteHandover(envelope: Signed<RoomStatePayload>) {
    this.handovers = [...this.handovers, envelope].slice(-4);
  }

  /** My latest state to someone who may be behind: the handovers first. */
  private sendState(target: string | string[]) {
    if (!this.envelope) return;
    for (const handover of this.handovers) {
      if (handover !== this.envelope) void this.transport?.send('room-state', handover, target);
    }
    void this.transport?.send('room-state', this.envelope, target);
  }

  private onRoomState(data: unknown): Promise<void> {
    const generation = this.generation;
    const apply = () => this.applyRoomState(data, generation);
    this.roomStateQueue = this.roomStateQueue.then(apply, apply);
    return this.roomStateQueue;
  }

  private async applyRoomState(data: unknown, generation: number) {
    const parsed = roomStateSchema.safeParse(data);
    if (!parsed.success) return;
    const envelope = parsed.data;
    const payload = await openSigned('wt-room-state', envelope);
    // Meant for the room as I had it then. Taken after I came back to the
    // same room, the owner's own copy would look like old news, and the
    // status would stay "waiting".
    if (generation !== this.generation) return;
    if (!payload || payload.state.code !== this.code) return;
    if (payload.keys[envelope.by] !== envelope.pub) return;
    const incoming = payload.state as RoomState;
    const current = this.state;
    const signer = envelope.by;
    if (current) {
      if (!isNewer(incoming, current)) return;
      const sameEpoch = incoming.epoch === current.epoch;
      const byOwner = signer === current.owner;
      // A claim: the next in line took over an owner who vanished. Valid when
      // that owner is not here — or IS here because it is me, back after
      // dropping out (then my own presence must not count against it).
      const ownerAway = current.owner === this.me || !this.snapshot.online.has(current.owner);
      const byClaimant =
        !sameEpoch &&
        signer === incoming.owner &&
        ownerAway &&
        successorOf(current, (id) => this.snapshot.online.has(id) || id === signer) === signer;
      if (sameEpoch ? !(byOwner && incoming.owner === current.owner) : !(byOwner || byClaimant)) return;
    } else if (signer !== incoming.owner) {
      return;
    }
    const wasOwner = this.isOwner;
    if (current) this.noteChanges(current, incoming);
    this.state = incoming;
    this.keys = payload.keys;
    this.envelope = envelope;
    this.envelopeEpoch = incoming.epoch;
    if (current && current.epoch !== incoming.epoch) this.noteHandover(envelope);
    if (current && current.owner !== incoming.owner) {
      const name = incoming.members[incoming.owner]?.name ?? 'Someone';
      this.notice = incoming.owner === this.me ? 'You are now the room owner.' : `${name} is now the room owner.`;
    }
    if (incoming.banned.includes(this.me)) {
      this.removedFromRoom();
      return;
    }
    if (isMember(incoming, this.me) && !this.inRoom) this.setStatus({ kind: 'in-room' });
    if (!wasOwner && this.isOwner) void this.publish();
    if (wasOwner && !this.isOwner) this.notice ??= 'You are no longer the room owner.';
    // Joiners I was holding may have been decided meanwhile.
    for (const memberId of [...this.held.keys()]) if (isMember(incoming, memberId)) this.settle(memberId, true);
    this.pokePresence();
    this.persist();
    this.emit();
  }

  private onPeerJoin(peerId: string, how: { revived?: boolean } = {}) {
    const info = this.peers.get(peerId);
    if (info) this.log('room', 'peer active', { peer: peerId.slice(0, 6), member: info.memberId.slice(0, 6), revived: !!how.revived });
    if (info) {
      // Back (or here for the first time): no longer departed, for any reason.
      this.departed.delete(info.memberId);
      // A goodbye holds until they really are back: a new connection, or word
      // over the relays from after it (see `busDeliver`). Merely falling back
      // to the relays while they go, or a last heartbeat, is not that.
      if (!peerId.startsWith('bus:') && !how.revived) this.leftOnPurpose.delete(info.memberId);
    }
    if (info && !peerId.startsWith('bus:') && !how.revived) {
      // Admitted over a direct path: alive now; its bus peer is redundant.
      this.admitted.add(peerId);
      this.peerSince.set(peerId, this.now());
      this.lastHeard.set(peerId, this.now());
      this.healthy.add(peerId);
      this.dropBusPeer(info.memberId);
    }
    if (info && !peerId.startsWith('bus:') && this.state && isMember(this.state, info.memberId)) this.rescue?.notePresence(info.memberId, true);
    if (info && this.ownerTimer && info.memberId === this.state?.owner) {
      clearTimeout(this.ownerTimer);
      this.ownerTimer = undefined;
    }
    // The owner signs the CURRENT state for a newcomer (an envelope taken
    // mid-update could be stale); others forward the owner's latest.
    if (this.isOwner) void this.publish({ target: peerId });
    else if (this.envelope) this.sendState(peerId);
    this.emit();
    if (info) for (const events of this.roomEvents) events.peerActive?.(peerId, info.memberId);
  }

  private onPeerLeave(peerId: string) {
    const info = this.peers.get(peerId);
    const wasHealthy = this.healthy.delete(peerId);
    const reason = this.goneReason(info?.memberId);
    if (info) this.log('room', 'peer gone', { peer: peerId.slice(0, 6), member: info.memberId.slice(0, 6), reason });
    this.admitted.delete(peerId);
    this.peerSince.delete(peerId);
    this.lastHeard.delete(peerId);
    this.peers.delete(peerId);
    if (info) this.departed.set(info.memberId, reason);
    this.emit();
    // A peer that already went quiet was reported gone then.
    if (wasHealthy || peerId.startsWith('bus:') || !info) for (const events of this.roomEvents) events.peerGone?.(peerId, info?.memberId, reason);
    // Lost the last direct path to a member who is still on the bus: carry on there at once.
    if (info && !peerId.startsWith('bus:') && this.healthyPeersOf(info.memberId).length === 0) this.ensureBusPeer(info.memberId);
    // The owner merely going OFFLINE no longer hands the room to anyone
    // (2026-10-04: "the room owner going offline shouldn't make someone else
    // owner"). Phones drop off constantly — the file picker, a lock, a tunnel
    // switch — and the owner resumes as owner when they return. Ownership
    // moves only when the owner EXPLICITLY leaves (the 'leave' action, which
    // hands over via successorOf).
  }

  /** Why a member's connection is going away right now. */
  private goneReason(memberId: string | undefined): PeerGoneReason {
    if (this.closing) return this.closing;
    return memberId !== undefined && this.leftOnPurpose.has(memberId) ? 'left' : 'dropped';
  }

  /** Members a new room state no longer has left on purpose (or were removed).
   *  Their "let in" is over with that: coming back is a new knock. */
  private noteChanges(before: RoomState, after: RoomState) {
    for (const memberId of Object.keys(after.members)) if (!before.members[memberId]) this.leftOnPurpose.delete(memberId);
    for (const memberId of Object.keys(before.members)) {
      if (after.members[memberId]) continue;
      this.leftOnPurpose.add(memberId);
      this.decided.delete(memberId);
      this.tickets.delete(memberId);
      this.rescue?.forget?.(memberId);
    }
  }

  // ── owner controls (Q5, Q6) ─────────────────────────────────────────────

  setShareDefault(value: 'everyone' | 'nobody') {
    if (this.isOwner) this.applyAsOwner({ type: 'setShareDefault', by: this.me, value });
  }

  setShareRule(memberId: string, rule: ShareRule | 'inherit') {
    if (this.isOwner) this.applyAsOwner({ type: 'setShareRule', by: this.me, id: memberId, rule });
  }

  setApprover(memberId: string, approver: boolean) {
    if (this.isOwner) this.applyAsOwner({ type: 'setApprover', by: this.me, id: memberId, approver });
  }

  transferOwnership(to: string) {
    if (this.isOwner) this.applyAsOwner({ type: 'transferOwnership', by: this.me, to });
  }

  /** Remove a member (owner only). They cannot come back, unless `ban: false`:
   *  then they may knock again. */
  async kick(memberId: string, options: { ban?: boolean } = {}) {
    if (!this.isOwner || memberId === this.me) return;
    if (options.ban === false) this.applyAsOwner({ type: 'leave', id: memberId });
    else this.applyAsOwner({ type: 'kick', by: this.me, id: memberId });
    const message = await seal(this.identity, 'wt-kick', { kind: 'kick' as const, room: this.roomId, member: memberId });
    await this.transport?.send('kick', message);
    this.dropMember(memberId);
  }

  private async onKick(data: unknown) {
    const parsed = kickSchema.safeParse(data);
    if (!parsed.success || !this.state) return;
    const generation = this.generation;
    const payload = await openSigned('wt-kick', parsed.data);
    if (generation !== this.generation || !payload || payload.room !== this.roomId || parsed.data.by !== this.state.owner) return;
    if (payload.member === this.me) {
      this.removedFromRoom();
      return;
    }
    this.dropMember(payload.member);
  }

  /** I was removed: nothing to come back to after a reload either. */
  private removedFromRoom() {
    this.storage?.save(null);
    this.setStatus({ kind: 'kicked' });
    void this.leave({ silent: true, keepStatus: true });
  }

  /** A member says goodbye on purpose; from the owner with `end`, the room is over. */
  private async onBye(data: unknown) {
    const parsed = byeSchema.safeParse(data);
    if (!parsed.success || !this.state || !this.inRoom) return;
    const generation = this.generation;
    const payload = await openSigned('wt-bye', parsed.data);
    const by = parsed.data.by;
    if (generation !== this.generation || !payload || payload.room !== this.roomId || !this.state || this.keys[by] !== parsed.data.pub || by === this.me) return;
    if (!payload.end) {
      this.leftOnPurpose.add(by);
      return;
    }
    // Only the owner of THIS ownership epoch can end the room.
    if (by !== this.state.owner || payload.epoch !== this.state.epoch) return;
    this.log('room', 'room ended by the owner', { owner: by.slice(0, 6) });
    this.closing = 'ended';
    this.notice = `${this.nameOf(by)} ended the room.`;
    this.storage?.save(null);
    this.setStatus({ kind: 'ended', by });
    await this.leave({ silent: true, keepStatus: true });
  }

  private async sendBye(end: boolean) {
    if (!this.state) return;
    const bye = await seal<ByePayload>(this.identity, 'wt-bye', { kind: 'bye', room: this.roomId, end, epoch: this.state.epoch });
    await this.transport?.send('bye', bye);
  }

  /** A member restarted its connections (`restartTransport()`): our direct
   *  peers to it are dead even if they still look open, so close them now
   *  (only those older than the notice) and let a fresh one form at once. */
  private onMemberRestarted(memberId: string, at: number) {
    if (!this.inRoom || !this.state || !isMember(this.state, memberId)) return;
    const cutoff = Math.min(this.now(), at) - RESTART_NOTICE_MARGIN_MS;
    for (const [peerId, info] of [...this.peers]) {
      if (info.memberId !== memberId || peerId.startsWith('bus:')) continue;
      if ((this.peerSince.get(peerId) ?? 0) > cutoff) continue;
      this.log('room', 'member restarted its connections: closing the old one', { peer: peerId.slice(0, 6), member: memberId.slice(0, 6) });
      this.transport?.closePeer(peerId);
    }
    this.rescue?.onSignal(memberId, { t: 'nudge' });
  }

  private dropMember(memberId: string) {
    for (const [peerId, info] of this.peers) if (info.memberId === memberId) this.transport?.closePeer(peerId);
  }

  // ── member requests to the owner ────────────────────────────────────────

  /** Change my name (and avatar). Before joining, this is what the room will see. */
  async rename(name: string, avatar?: number) {
    const clean = name.trim().slice(0, 40);
    if (!clean) return;
    this.name = clean;
    if (avatar !== undefined) this.avatar = avatar;
    if (this.isOwner) this.applyAsOwner({ type: 'rename', id: this.me, name: clean, avatar: this.avatar });
    else if (this.inRoom) {
      await this.sendToOwner({ kind: 'member-op', room: this.roomId, op: 'rename', name: clean, ...avatarField(this.avatar) });
    }
    this.emit();
  }

  /** A member's avatar seed, from the room or their handshake (undefined: derive from the id). */
  avatarOf(memberId: string): number | undefined {
    if (memberId === this.me) return this.avatar;
    return (
      this.state?.members[memberId]?.avatar ??
      this.state?.pending[memberId]?.avatar ??
      [...this.peers.values()].find((info) => info.memberId === memberId)?.avatar ??
      this.held.get(memberId)?.avatar
    );
  }

  private async sendToOwner(payload: MemberOpPayload) {
    const owner = this.state?.owner;
    if (owner === undefined) return;
    // Not connected to them yet (just let in, over the relays): the bus finds
    // them. A goodbye that went nowhere left me a member for good.
    const peerId = [...this.peers.entries()].find(([, info]) => info.memberId === owner)?.[0] ?? 'bus:' + owner;
    await this.transport?.send('member-op', await seal(this.identity, 'wt-member-op', payload), payload.op === 'leave' && !peerId.startsWith('bus:') ? [peerId, 'bus:' + owner] : peerId);
  }

  private async onMemberOp(data: unknown, peerId: string) {
    if (!this.isOwner) return;
    const parsed = memberOpSchema.safeParse(data);
    if (!parsed.success) return;
    const generation = this.generation;
    const sender = this.peers.get(peerId)?.memberId ?? (peerId.startsWith('bus:') ? peerId.slice(4) : undefined);
    const payload = await openSigned('wt-member-op', parsed.data);
    const by = parsed.data.by;
    if (generation !== this.generation || !payload || payload.room !== this.roomId || sender !== by) return;
    if (payload.op === 'leave') this.applyAsOwner({ type: 'leave', id: by });
    else this.applyAsOwner({ type: 'rename', id: by, name: payload.name, avatar: payload.avatar });
  }

  // ── leaving ─────────────────────────────────────────────────────────────

  /**
   * Leave the room. An owner who leaves hands the room to the next in line,
   * unless `end: true`: then the room ends for everyone (members see
   * `status.kind === 'ended'`) and nobody takes it over. `end` from a member
   * who is not the owner is a plain leave.
   */
  async leave(options: { silent?: boolean; keepStatus?: boolean; end?: boolean } = {}) {
    this.generation += 1;
    clearTimeout(this.ownerTimer);
    // Every network step is best effort: one throwing must never leave the
    // page half in a room (the review's UI-9).
    const safely = async (step: () => unknown) => {
      try {
        await step();
      } catch (error) {
        console.warn('[easy-peer-room] leaving: a step failed', error);
      }
    };
    if (this.transport) for (const events of this.roomEvents) await safely(() => events.leaving?.());
    if (!options.silent && this.inRoom && this.state) {
      const end = options.end === true && this.isOwner;
      this.closing = end ? 'ended' : 'left';
      await safely(async () => {
        // Everyone hears why I go (older clients ignore `bye`).
        await this.sendBye(end);
        if (end) return; // no handover: the room is over
        if (this.isOwner) this.applyAsOwner({ type: 'leave', id: this.me });
        else await this.sendToOwner({ kind: 'member-op', room: this.roomId, op: 'leave' });
      });
      // Give the goodbye a moment to go out before the connections close.
      await new Promise((resolve) => setTimeout(resolve, end ? 250 : 150));
    }
    if (this.bus) {
      try {
        this.bus.send(await this.wrapBus('bus-bye', {}));
      } catch {
        // best effort — we are leaving anyway
      }
    }
    clearInterval(this.presenceTimer);
    clearInterval(this.busPruneTimer);
    clearInterval(this.healthTimer);
    this.presenceTimer = undefined;
    this.busPruneTimer = undefined;
    this.healthTimer = undefined;
    if (typeof window !== 'undefined') {
      window.removeEventListener('pagehide', this.onPageHide);
      window.removeEventListener('online', this.onNetworkChange);
      window.removeEventListener('pageshow', this.onPageShown);
      if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', this.onPageShown);
      (navigator as Navigator & { connection?: EventTarget }).connection?.removeEventListener?.('change', this.onNetworkChange);
    }
    const rescue = this.rescue;
    this.rescue = null;
    await safely(() => rescue?.stop());
    const transport = this.transport;
    const bus = this.bus;
    this.transport = null;
    this.detachComposite = null;
    this.bus = null;
    if (transport) for (const events of this.roomEvents) await safely(() => events.transport?.(null));
    await safely(() => transport?.leave());
    await safely(() => bus?.leave());
    this.busPeers.clear();
    this.busPage.clear();
    this.busByeAt.clear();
    this.newPageUntil.clear();
    this.healthy.clear();
    this.admitted.clear();
    this.lastHeard.clear();
    this.presenceReplyAt.clear();
    this.resyncAt.clear();
    this.onHandlers.clear();
    for (const entry of this.held.values()) entry.resolvers.forEach((resolve) => resolve(false));
    this.held.clear();
    this.decided.clear();
    this.tickets.clear();
    this.peers.clear();
    this.myTicket = null;
    if (!options.keepStatus) {
      this.departed.clear();
      this.leftOnPurpose.clear();
      this.state = null;
      this.keys = {};
      this.envelope = null;
      this.envelopeEpoch = undefined;
      this.handovers = [];
      this.code = null;
      this.storage?.save(null);
      this.status = { kind: 'idle' };
    }
    this.emit();
  }

  // ── restarting the transport ────────────────────────────────────────────

  /**
   * Swap the WebRTC connections for new ones without leaving the room, e.g.
   * after the user saved a relay (TURN) server. `turnServers`, when given,
   * replaces the `turnServers` option from now on (this join and later ones);
   * omitted, the option is read again.
   *
   * Kept: identity, membership, ownership, epoch, tickets, the code and the
   * status. Every direct peer drops (`peerGone` reason `dropped`) and
   * reconnects through a fresh handshake; peers see the same, never a leave.
   * The relay bus keeps running, so messages flow meanwhile. Listeners get
   * `transport(newRoom)` (never `null`): register handlers again there, as for
   * any new transport. A running direct-link rescue is stopped and a new one
   * armed on the new connections.
   *
   * Resolves `true` once the new transport is in place, `false` (doing
   * nothing) when there is no transport to restart: not in a room, still
   * connecting, or left meanwhile. Calls made while one runs wait for it.
   */
  restartTransport(options: { turnServers?: RelayServer[] } = {}): Promise<boolean> {
    if (options.turnServers) {
      const given = options.turnServers.map((server) => ({ ...server }));
      this.turnServers = () => given;
    }
    const run = () => this.restartNow();
    // The first one starts NOW (synchronously): a message sent right after
    // the call already takes the bus.
    const next = this.restarting ? this.restarting.then(run, run) : run();
    this.restarting = next;
    const settled = () => {
      if (this.restarting === next) this.restarting = null;
    };
    next.then(settled, settled);
    return next;
  }

  private async restartNow(): Promise<boolean> {
    const old = this.transport;
    const code = this.code;
    if (!old || !code || !this.detachComposite) return false;
    const generation = this.generation;
    // 1. The old connections stop counting: their events are ignored, and what
    //    is still sent through the old composite goes over the bus.
    this.detachComposite();
    this.detachComposite = null;
    const link = this.newLink();
    // The rescue goes with the old connections (a new one is armed on the new ones).
    const rescue = this.rescue;
    this.rescue = null;
    // 2. Every direct peer drops (a drop, never a leave): members fall back to
    //    the bus at once. Handshakes in flight on the old connections are dropped.
    for (const peerId of [...this.peers.keys()]) {
      if (peerId.startsWith('bus:')) continue;
      if (this.admitted.has(peerId)) this.onPeerLeave(peerId);
      else this.peers.delete(peerId);
    }
    // A joiner still waiting knocks again over the new connections.
    if (this.status.kind === 'waiting') this.setStatus({ kind: 'waiting', since: this.status.since, heard: 0 });
    this.pokePresence();
    // 3. Close the old connections and the rescue (Trystero must have left the
    //    room before it can be joined again with the new settings).
    try {
      await rescue?.stop();
    } catch (error) {
      console.warn('[easy-peer-room] restart: stopping the direct-link rescue failed', error);
    }
    try {
      await old.leave();
    } catch (error) {
      console.warn('[easy-peer-room] restart: closing the old connections failed', error);
    }
    if (generation !== this.generation || this.transport !== old) return false;
    // The others may still hold our old connection open (it looks alive to
    // them until it times out, and they ignore fresh offers from us until
    // then): tell them over the bus to close it, before the new offers go out.
    void this.sendBus('transport-restarted', {});
    // 4. Join again.
    const turn = this.turnServers();
    let webrtc: TransportRoom;
    try {
      webrtc = await this.joinTransport(this.roomId, transportPassword(code, this.namespace), this.webrtcCallbacks(link), {
        handshakeTimeoutMs: this.handshakeTimeoutMs,
        turnServers: turn,
      });
    } catch (error) {
      // Still in the room over the bus (the old composite carries on there);
      // a later restartTransport() may try again.
      this.log('room', 'transport restart failed', { error: error instanceof Error ? error.message : String(error) });
      if (this.transport === old) this.detachComposite = () => {};
      throw error;
    }
    if (generation !== this.generation || this.transport !== old) {
      void Promise.resolve(webrtc.leave()).catch(() => {});
      return false;
    }
    this.install(webrtc, link, { restarted: true });
    this.log('room', 'transport restarted', { turn: turn.length });
    this.pokePresence();
    this.emit();
    return true;
  }

  private persist() {
    if (!this.code) return;
    this.storage?.save({ code: this.code, envelope: this.inRoom ? this.envelope : null });
  }
}

export { HANDSHAKE_TIMEOUT_MS, RoomSession };
export type { JoinRequest, MakeRescue, PeerGoneReason, Rescue, RescueDeps, RoomEvents, RoomSnapshot, RoomStatus, StoredRoom };
