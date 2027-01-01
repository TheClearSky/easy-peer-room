/**
 * The rescue: when a room member is reachable only over the relay bus (no
 * direct Trystero peer after a grace period), try to build a direct link with
 * src/directlink, signalling over the bus, and hand it to a linkRoom.
 *
 * It implements the session's `MakeRescue` shape structurally; the session
 * knows nothing about directlink. Remove it by not passing `rescue` to the
 * session — or with `enabled: false` in its config.
 *
 * Debug URL params (before the #), read only through `rescueConfigFromUrl()`:
 *   link=off            no rescue
 *   linkwait=<ms>       grace before trying (default 10000)
 *   linkplan=birthday-offerer | birthday-answerer | plain   force a plan
 *   sockets=<n>         sockets on the strict side of a forced birthday (256)
 *   sprayrange=lo-hi    ports a forced birthday sprays (49152-65535)
 *   sprayip=<ip>        aim sprays at this IP (local tests)
 */
import type { JsonValue } from '@trystero-p2p/core';
import { connectLink, createProfileCache, LINK_ICE_SERVERS, LinkError } from '../directlink';
import type { LinkMessage, LinkPlan, LinkSignal, ProfileCache } from '../directlink';
import { NO_UDP_REASON } from '../directlink/plan';
import { createLinkRoom } from './linkRoom';
import { getLinkStatus, setLinkStatus } from './linkStatus';
import type { PeerRoomLogger } from './logger';
import { maskIp, noopLogger } from './logger';
import type { RelayServer, TransportCallbacks, TransportRoom } from './transport';

type RescueDeps = {
  selfId: string;
  myMemberId: string;
  callbacks: TransportCallbacks;
  handshakeTimeoutMs: number;
  sendSignal(memberId: string, data: JsonValue): void;
  /** Right after `restartTransport()`: the first attempt waits QUICK_WAIT_MS, not the whole grace. */
  quickStart?: boolean;
  /** The user's own relay (TURN) servers: a rescued link may go through them. */
  turnServers?: RelayServer[];
};

type Rescue = {
  room: TransportRoom;
  onSignal(memberId: string, data: unknown): void;
  notePresence(memberId: string, direct: boolean): void;
  networkChanged(): void;
  /** They left the room: no more attempts, and a fresh start if they come back. */
  forget?(memberId: string): void;
  stop(): Promise<void>;
};

type RescueConfig = {
  enabled: boolean;
  waitMs: number;
  adjustPlan?: (plan: LinkPlan) => LinkPlan;
  sprayIp?: string;
};

/** Failed attempts back off 30 s, 60 s, 120 s, then stay at this. The member
 *  is still reachable over the bus the whole time, so a retry is cheap, and a
 *  phone back from the background should not wait minutes (0.0.3; was 10 min). */
const MAX_BACKOFF_MS = 2 * 60_000;
/** The grace before trying, right after a restart or a nudge: long enough
 *  for WebRTC to re-form on its own (about 1 s when it can), short enough
 *  that a strict network does not wait the full grace again. */
const QUICK_WAIT_MS = 3_000;
/** A network change or the page coming back nudges the other side at most this often. */
const NUDGE_EVERY_MS = 5_000;
/** A relay (TURN) server works between any two networks, so a failed try means that it, or a line, was down: try again soon. */
const RELAY_RETRY_MS = 30_000;
/** A plan judged infeasible is retried after this (networks change). */
const INFEASIBLE_RETRY_MS = 3 * 60_000;
/** …but sooner when one side measured "no UDP at all": a phone between two
 *  networks reads like that too, and is measured anew for each attempt. */
const NO_UDP_RETRY_MS = 60_000;

/** The defaults: on, after a 10 s grace. */
const DEFAULT_RESCUE_CONFIG: RescueConfig = { enabled: true, waitMs: 6_000 };

/** The config from the page URL's debug params (see the top of this file). */
function rescueConfigFromUrl(search = typeof location === 'undefined' ? '' : location.search): RescueConfig {
  const params = new URLSearchParams(search);
  const forced = params.get('linkplan');
  const sockets = Number(params.get('sockets') ?? 256);
  const [lo, hi] = (params.get('sprayrange') ?? '49152-65535').split('-').map(Number);
  const count = Math.min(hi - lo + 1, Math.ceil((Math.log(100) * (hi - lo + 1)) / Math.max(1, sockets)));
  const strict = { sockets, spray: { kind: 'none' as const } };
  const sprayer = { sockets: 1, spray: { kind: 'range' as const, lo, hi, count } };
  const adjustPlan =
    forced === 'birthday-offerer' || forced === 'birthday-answerer' || forced === 'plain'
      ? (plan: LinkPlan): LinkPlan => ({
          ...plan,
          name: `forced-${forced}`,
          feasible: true,
          reason: `Forced by the page URL (linkplan=${forced}).`,
          offerer: forced === 'birthday-offerer' ? strict : forced === 'birthday-answerer' ? sprayer : { sockets: 1, spray: { kind: 'none' } },
          answerer: forced === 'birthday-answerer' ? strict : forced === 'birthday-offerer' ? sprayer : { sockets: 1, spray: { kind: 'none' } },
          timeoutMs: forced === 'plain' ? 20_000 : 25_000 + (count / 16) * 1000,
        })
      : undefined;
  return {
    enabled: params.get('link') !== 'off',
    waitMs: Number(params.get('linkwait') ?? 10_000),
    adjustPlan,
    sprayIp: params.get('sprayip') ?? undefined,
  };
}

/** Not part of the link handshake: "my network or page just changed, retry
 *  now". The receiver only resets its backoff for the sender. */
function isNudge(data: unknown): boolean {
  return !!data && (data as { t?: unknown }).t === 'nudge';
}

function isLinkMessage(data: unknown): data is LinkMessage {
  const m = data as { t?: unknown; attempt?: unknown } | null;
  return !!m && typeof m.t === 'string' && typeof m.attempt === 'string' && ['hello', 'ready', 'offer', 'answer', 'abort'].includes(m.t);
}

type MemberState = {
  firstSeen: number;
  running: string | null;
  failures: number;
  nextTryAt: number;
  linked: boolean;
  /** Attempts of theirs that were answered: a late copy of a `hello` starts nothing again. */
  answered: string[];
  /** Last presence kind written to the debug log, so it logs changes only. */
  seenAs?: 'direct' | 'relay';
};

type RescueFactoryOptions = {
  config?: RescueConfig;
  /** One NAT measurement shared by every room (made on first need). */
  profiles?: ProfileCache;
  /** Diagnostics (scopes `link` and `nat`). */
  logger?: PeerRoomLogger;
};

function createRescueFactory(options: RescueFactoryOptions = {}) {
  const config = options.config ?? DEFAULT_RESCUE_CONFIG;
  const debugLog = options.logger ?? noopLogger;
  const sharedProfiles = options.profiles ?? createProfileCache((event, data) => debugLog('nat', event, data));
  return (deps: RescueDeps): Rescue => {
    const room = createLinkRoom({
      selfId: deps.selfId,
      callbacks: deps.callbacks,
      handshakeTimeoutMs: deps.handshakeTimeoutMs,
      log: (event, data) => debugLog('link', event, data),
    });
    const turn = deps.turnServers ?? [];
    const members = new Map<string, MemberState>();
    const handlers = new Map<string, Set<(message: LinkMessage) => void>>();
    let stopped = !config.enabled;
    let lastNudgeAt = -Infinity;
    const createdAt = Date.now();
    /** A firstSeen that leaves only QUICK_WAIT_MS of grace from now. */
    const quickFirstSeen = () => Date.now() - Math.max(0, config.waitMs - QUICK_WAIT_MS);
    if (!config.enabled) debugLog('link', 'rescue disabled (link=off)');
    else debugLog('link', 'rescue on', { self: deps.selfId.slice(0, 6), waitMs: config.waitMs });

    const stateOf = (memberId: string): MemberState => {
      let state = members.get(memberId);
      if (!state) {
        const quick = deps.quickStart && Date.now() - createdAt < 10_000;
        state = { firstSeen: quick ? quickFirstSeen() : Date.now(), running: null, failures: 0, nextTryAt: 0, linked: false, answered: [] };
        members.set(memberId, state);
      }
      return state;
    };

    /** `may`: false once the attempt is void (room left, restarted) or, for a `hello`, no longer needed. */
    const signalFor = (memberId: string, may: (message: LinkMessage) => boolean): LinkSignal => ({
      send: (message) => {
        if (may(message)) deps.sendSignal(memberId, message as unknown as JsonValue);
      },
      onMessage: (handler) => {
        const set = handlers.get(memberId) ?? new Set();
        set.add(handler);
        handlers.set(memberId, set);
        return () => set.delete(handler);
      },
    });

    const run = async (memberId: string, role: 'offerer' | 'answerer', attempt: string, hello?: Extract<LinkMessage, { t: 'hello' }>) => {
      const state = stateOf(memberId);
      state.running = attempt;
      /** The room was left, by me or by them, while this attempt ran. */
      const over = () => stopped || members.get(memberId) !== state;
      const tag = memberId.slice(0, 6);
      const log = (event: string, data?: Record<string, unknown>) => debugLog('link', event, { member: tag, attempt, ...data });
      setLinkStatus(memberId, { state: 'trying', at: Date.now() });
      log('attempt start', { role });
      try {
        // With a relay (TURN) server on either side the networks do not matter, so nothing is measured. When that failed
        // (the server is down), every other attempt goes by the networks, if they allow a link at all.
        const mayRelay = hello ? !hello.byNet : state.failures % 2 === 0;
        const relay = mayRelay && (turn.length > 0 || hello?.relay === true);
        const profile = relay && (!hello || hello.relay !== undefined) ? null : await sharedProfiles.get();
        if (over()) return;
        const result = await connectLink({
          role,
          attempt,
          signal: signalFor(memberId, (message) => !over() && !(message.t === 'hello' && state.seenAs === 'direct')),
          profile,
          iceServers: [...LINK_ICE_SERVERS, ...turn],
          relay: turn.length > 0,
          mayRelay,
          log,
          hello,
          adjustPlan: config.adjustPlan,
          sprayIp: config.sprayIp,
          maskIp,
        });
        if (over()) {
          result.pc.close();
          return;
        }
        setLinkStatus(memberId, {
          state: 'trying',
          plan: result.plan.name,
          feasible: true,
          reason: 'Connected; checking who you are…',
          at: Date.now(),
        });
        await room.adopt({ pc: result.pc, channel: result.channel, initiator: role === 'offerer', drainEarly: result.drainEarly });
        if (over()) return;
        state.linked = true;
        state.failures = 0;
        setLinkStatus(memberId, { state: 'linked', plan: result.plan.name, feasible: true, reason: result.plan.reason, at: Date.now() });
      } catch (error) {
        if (over()) return;
        const plan = error instanceof LinkError ? error.plan : null;
        state.failures += 1;
        const ruledOut = plan && !plan.feasible ? (plan.reason === NO_UDP_REASON ? NO_UDP_RETRY_MS : INFEASIBLE_RETRY_MS) : null;
        const backoff = ruledOut ?? (plan?.name === 'relay' ? Math.min(RELAY_RETRY_MS, 10_000 * state.failures) : Math.min(MAX_BACKOFF_MS, 30_000 * 2 ** (state.failures - 1)));
        state.nextTryAt = Date.now() + backoff;
        setLinkStatus(memberId, {
          state: 'failed',
          plan: plan?.name,
          feasible: plan?.feasible,
          reason: plan && !plan.feasible ? plan.reason : `No direct link yet (${error instanceof Error ? error.message : String(error)}).`,
          at: Date.now(),
          nextTryAt: state.nextTryAt,
        });
        log('attempt failed', { retryInS: Math.round(backoff / 1000) });
      } finally {
        if (state.running === attempt) state.running = null;
      }
    };

    const maybeStart = (memberId: string) => {
      if (stopped) return;
      const state = stateOf(memberId);
      const now = Date.now();
      if (state.linked || state.seenAs === 'direct' || state.running || now < state.nextTryAt || now - state.firstSeen < config.waitMs) return;
      // One side offers: the smaller member id (both sides agree without talking).
      if (deps.myMemberId >= memberId) {
        if (!getLinkStatus(memberId)) setLinkStatus(memberId, { state: 'waiting', at: now });
        return;
      }
      void run(memberId, 'offerer', `${deps.myMemberId.slice(0, 4)}${now.toString(36)}`);
    };

    const tick = setInterval(() => {
      for (const memberId of members.keys()) maybeStart(memberId);
    }, 2000);

    return {
      room,
      onSignal(memberId, data) {
        if (stopped) return;
        if (isNudge(data)) {
          const state = stateOf(memberId);
          if (state.linked) return;
          debugLog('link', 'nudged: the other side changed network or came back, retrying soon', { member: memberId.slice(0, 6) });
          state.failures = 0;
          state.nextTryAt = 0;
          state.firstSeen = Math.min(state.firstSeen, quickFirstSeen());
          return;
        }
        if (!isLinkMessage(data)) return;
        if (data.t === 'hello') {
          const state = stateOf(memberId);
          if (state.running === data.attempt) {
            handlers.get(memberId)?.forEach((handler) => handler(data)); // (they still wait for our `ready`)
            return;
          }
          if (state.answered.includes(data.attempt)) return;
          state.answered = [...state.answered, data.attempt].slice(-20);
          debugLog('link', 'hello received', { member: memberId.slice(0, 6), attempt: data.attempt });
          void run(memberId, 'answerer', data.attempt, data);
          return;
        }
        handlers.get(memberId)?.forEach((handler) => handler(data));
      },
      notePresence(memberId, direct) {
        if (stopped) return;
        const state = stateOf(memberId);
        const seenAs = direct ? 'direct' : 'relay';
        // Was direct, now only over the relays: a network changed, so the old
        // failures say nothing; try again after the usual grace period.
        if (state.seenAs === 'direct' && !direct) {
          state.failures = 0;
          state.nextTryAt = 0;
        }
        if (state.seenAs !== seenAs) {
          state.seenAs = seenAs;
          debugLog('link', direct ? 'member reachable directly' : 'member reachable only over the relays', {
            member: memberId.slice(0, 6),
            linked: state.linked,
          });
        }
        if (direct) {
          if (!state.linked) setLinkStatus(memberId, null);
          state.firstSeen = Date.now();
          return;
        }
        // Someone is reachable only over the bus: measure our network now, so
        // the profile is ready when the grace period ends (cached after).
        void sharedProfiles.get();
        if (state.linked) {
          // The link dropped: start over after the grace period.
          state.linked = false;
          state.firstSeen = Date.now();
          setLinkStatus(memberId, { state: 'waiting', at: Date.now() });
        }
        maybeStart(memberId);
      },
      networkChanged() {
        if (stopped) return;
        debugLog('link', 'network changed: re-measuring, retrying soon');
        sharedProfiles.invalidate();
        const now = Date.now();
        const nudge = now - lastNudgeAt >= NUDGE_EVERY_MS;
        if (nudge) lastNudgeAt = now;
        for (const [memberId, state] of members) {
          state.failures = 0;
          state.nextTryAt = 0;
          // Whichever side offers, the other side's backoff is stale too.
          if (nudge && !state.linked && state.seenAs === 'relay') deps.sendSignal(memberId, { t: 'nudge' });
        }
      },
      forget(memberId) {
        if (!members.delete(memberId)) return;
        setLinkStatus(memberId, null);
      },
      async stop() {
        stopped = true;
        clearInterval(tick);
        for (const memberId of members.keys()) setLinkStatus(memberId, null);
        await room.leave();
      },
    };
  };
}

export { createRescueFactory, DEFAULT_RESCUE_CONFIG, rescueConfigFromUrl };
export type { Rescue, RescueConfig, RescueDeps, RescueFactoryOptions };
