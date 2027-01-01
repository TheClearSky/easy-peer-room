/**
 * Run one link attempt between two sides. Both sides call `connectLink` (the
 * offerer first; the answerer when the offerer's `hello` arrives) with the
 * same `attempt` id.
 *
 *   offerer                                answerer
 *   hello {profile} ───────────────────►   (again every 2 s until `ready`)
 *               ◄─────────────────────── ready {profile}
 *   plan = planLink(mine, theirs)
 *   N sockets (shared ICE login if N>1)
 *   offer {sdp of socket 0, plan} ─────►   N sockets per plan
 *               ◄─────────────────────── answer {sdp of socket 0}
 *   spray per plan                          spray per plan
 *   first socket whose data channel opens wins; the rest close.
 *
 * Every socket carries a NEGOTIATED data channel (id 0, `wt-link`), so the
 * winner needs no extra round trip, whichever socket it is.
 */
import { planLink, relayPlan } from './plan';
import { candidateLines, publicAddresses, randomIceLogin, sprayPorts, withIceLogin } from './sdp';
import type { LinkMessage, LinkPlan, LinkResult, LinkSignal, Logger, NatProfile, SidePlan } from './types';
import { LinkError } from './types';

type ConnectOptions = {
  role: 'offerer' | 'answerer';
  attempt: string;
  signal: LinkSignal;
  profile: NatProfile | null;
  iceServers: RTCIceServer[];
  log: Logger;
  /** This side brings a relay (TURN) server (it is among `iceServers`). */
  relay?: boolean;
  /** Offerer: false when the last try through a relay failed (then the plan goes by the networks). */
  mayRelay?: boolean;
  /** Answerer only: the `hello` that started this attempt. */
  hello?: Extract<LinkMessage, { t: 'hello' }>;
  /** Debug / tests: change the plan the offerer picked. */
  adjustPlan?: (plan: LinkPlan) => LinkPlan;
  /** Debug / tests: aim sprays at this IP instead of the other side's public IP. */
  sprayIp?: string;
  /** Mask IPs in logs (default: show only the last part). */
  maskIp?: (ip: string) => string;
};

// Generous: the other side measures its network before it answers, and a
// background tab's timers are slowed down a lot by the browser.
const SIGNAL_TIMEOUT_MS = 60_000;
/** The `hello` goes out again this often until `ready` comes: one sent while the other side was off the network is lost,
 *  and the attempt then blocked every other one for a minute. */
const HELLO_EVERY_MS = 2_000;
const CHANNEL_LABEL = 'wt-link';

const defaultMask = (ip: string) => (ip.includes(':') ? `*:${ip.split(':').pop()}` : `*.*.*.${ip.split('.').pop()}`);

/** Messages for one attempt, buffered so none is missed between awaits. */
function inbox(signal: LinkSignal, attempt: string) {
  const queue: LinkMessage[] = [];
  const waiters: { t: LinkMessage['t']; resolve: (m: LinkMessage) => void; reject: (e: Error) => void }[] = [];
  let aborted: string | null = null;
  const off = signal.onMessage((message) => {
    if (message.attempt !== attempt) return;
    if (message.t === 'abort') {
      aborted = message.reason;
      waiters.splice(0).forEach((w) => w.reject(new LinkError(`other side gave up: ${message.reason}`, null)));
      return;
    }
    const index = waiters.findIndex((w) => w.t === message.t);
    if (index >= 0) waiters.splice(index, 1)[0].resolve(message);
    else queue.push(message);
  });
  return {
    get aborted() {
      return aborted;
    },
    next<T extends LinkMessage['t']>(t: T, timeoutMs = SIGNAL_TIMEOUT_MS): Promise<Extract<LinkMessage, { t: T }>> {
      if (aborted) return Promise.reject(new LinkError(`other side gave up: ${aborted}`, null));
      const index = queue.findIndex((m) => m.t === t);
      if (index >= 0) return Promise.resolve(queue.splice(index, 1)[0] as Extract<LinkMessage, { t: T }>);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new LinkError(`no ${t} from the other side in ${timeoutMs / 1000} s`, null)), timeoutMs);
        waiters.push({
          t,
          resolve: (m) => {
            clearTimeout(timer);
            resolve(m as Extract<LinkMessage, { t: T }>);
          },
          reject: (e) => {
            clearTimeout(timer);
            reject(e);
          },
        });
      });
    },
    close: off,
  };
}

/** Wait until candidates are in: complete, or shortly after the first public one. */
function settleGathering(pc: RTCPeerConnection, relay = false, maxMs = 6000, afterPublicMs = relay ? 4000 : 1500): Promise<string> {
  if (pc.iceGatheringState === 'complete') return Promise.resolve('already complete');
  return new Promise((resolve) => {
    let afterTimer: ReturnType<typeof setTimeout> | undefined;
    const started = performance.now();
    const done = (why: string) => {
      clearTimeout(maxTimer);
      clearTimeout(afterTimer);
      pc.removeEventListener('icecandidate', onCandidate);
      pc.removeEventListener('icegatheringstatechange', onState);
      resolve(`${why} after ${Math.round(performance.now() - started)} ms`);
    };
    const maxTimer = setTimeout(() => done('time limit'), maxMs);
    const onCandidate = (event: RTCPeerConnectionIceEvent) => {
      if (!event.candidate) return done('end of candidates');
      if (relay && / typ relay /.test(event.candidate.candidate)) return done('relay address in');
      if (/ typ srflx /.test(event.candidate.candidate) && afterTimer === undefined)
        afterTimer = setTimeout(() => done('public address in'), afterPublicMs);
    };
    const onState = () => {
      if (pc.iceGatheringState === 'complete') done('complete');
    };
    pc.addEventListener('icecandidate', onCandidate);
    pc.addEventListener('icegatheringstatechange', onState);
  });
}

type Sockets = {
  pcs: RTCPeerConnection[];
  channels: RTCDataChannel[];
  /** Per channel: messages buffered until the caller drains them (see LinkResult.drainEarly). */
  drains: (() => unknown[])[];
  login: { ufrag: string; pwd: string } | null;
  /** Counted out of `socketsOpen`. */
  closed?: boolean;
};

async function openSockets(count: number, iceServers: RTCIceServer[]): Promise<Sockets> {
  const certificate = await RTCPeerConnection.generateCertificate({ name: 'ECDSA', namedCurve: 'P-256' } as EcKeyGenParams);
  const pcs: RTCPeerConnection[] = [];
  const channels: RTCDataChannel[] = [];
  const drains: (() => unknown[])[] = [];
  count = Math.max(1, Math.min(count, MAX_SOCKETS - socketsOpen));
  for (let i = 0; i < count; i += 1) {
    // Only socket 0 asks STUN for its public address (it is the one whose SDP
    // travels); the rest just need to exist and answer checks.
    const pc = new RTCPeerConnection({ iceServers: i === 0 ? iceServers : [], certificates: [certificate] });
    const channel = pc.createDataChannel(CHANNEL_LABEL, { negotiated: true, id: 0, ordered: true });
    // Buffer from birth: the other side may talk before our caller listens.
    const early: unknown[] = [];
    const keep = (event: MessageEvent) => early.push(event.data);
    channel.addEventListener('message', keep);
    drains.push(() => {
      channel.removeEventListener('message', keep);
      return early.splice(0);
    });
    channels.push(channel);
    pcs.push(pc);
  }
  socketsOpen += count;
  return { pcs, channels, drains, login: count > 1 ? randomIceLogin() : null };
}

/** A browser allows 500 peer connections per page, and refuses ALL new ones after that (also the ordinary links of other
 *  members). Two attempts of 256 at once passed it: the later one takes what is left. */
const MAX_SOCKETS = 320;
let socketsOpen = 0;

/** Run `fn` over items, 32 at a time (256 sockets one by one took ~5 s). */
async function inBatches<T>(items: T[], fn: (item: T) => Promise<unknown>, size = 32): Promise<void> {
  for (let i = 0; i < items.length; i += size) await Promise.all(items.slice(i, i + size).map(fn));
}

function closeAll(sockets: Sockets | null, except = -1) {
  if (sockets && !sockets.closed) ((sockets.closed = true), (socketsOpen -= sockets.pcs.length));
  sockets?.pcs.forEach((pc, i) => {
    if (i !== except) pc.close();
  });
}

function firstMid(sdp: string): string {
  return /a=mid:([^\r\n]+)/.exec(sdp)?.[1] ?? '0';
}

async function spray(
  pc: RTCPeerConnection,
  side: SidePlan,
  remoteSdp: string,
  opts: Pick<ConnectOptions, 'sprayIp' | 'log'> & { mask: (ip: string) => string },
): Promise<number> {
  if (side.spray.kind === 'none') return 0;
  const theirs = publicAddresses(remoteSdp).filter((a) => a.family === 4);
  const ip = opts.sprayIp ?? theirs[0]?.ip;
  if (!ip) {
    opts.log('spray skipped: no public IPv4 address from the other side');
    return 0;
  }
  const ports = sprayPorts(
    side.spray,
    theirs.filter((a) => a.ip === ip).map((a) => a.port),
  );
  const mid = firstMid(remoteSdp);
  const lines = candidateLines(ip, ports);
  opts.log('spray', { at: opts.mask(ip), tactic: side.spray, ports: ports.length, first: ports.slice(0, 5) });
  for (let i = 0; i < lines.length; i += 50) {
    await Promise.all(lines.slice(i, i + 50).map((candidate) => pc.addIceCandidate({ candidate, sdpMid: mid, sdpMLineIndex: 0 }).catch(() => {})));
  }
  return ports.length;
}

/**
 * Watch every socket's channel from the moment the sockets exist (a fast
 * link can open before the remote description's promise even settles), and
 * resolve with the first that is open. `arm` starts the time limit.
 */
function watchFirstOpen(sockets: Sockets, box: ReturnType<typeof inbox>, log: Logger) {
  let resolveWinner!: (index: number) => void;
  let rejectWinner!: (error: Error) => void;
  const winner = new Promise<number>((resolve, reject) => {
    resolveWinner = resolve;
    rejectWinner = reject;
  });
  void winner.catch(() => {}); // a rejection before anyone awaits is not "unhandled"
  const cleanups: (() => void)[] = [];
  let settled = false;
  const finish = (fn: () => void) => {
    if (settled) return;
    settled = true;
    cleanups.forEach((c) => c());
    fn();
  };
  sockets.channels.forEach((channel, i) => {
    const onOpen = () => finish(() => resolveWinner(i));
    channel.addEventListener('open', onOpen);
    cleanups.push(() => channel.removeEventListener('open', onOpen));
  });
  return {
    winner,
    arm(timeoutMs: number) {
      const already = sockets.channels.findIndex((channel) => channel.readyState === 'open');
      if (already >= 0) return finish(() => resolveWinner(already));
      const started = performance.now();
      const timer = setTimeout(
        () => finish(() => rejectWinner(new LinkError(`no direct path found in ${Math.round(timeoutMs / 1000)} s`, null))),
        timeoutMs,
      );
      cleanups.push(() => clearTimeout(timer));
      // Progress for the log every 5 s: states + checks sent by socket 0.
      const tick = setInterval(() => {
        void sockets.pcs[0]
          .getStats()
          .then((stats) => {
            let checks = 0;
            let responses = 0;
            stats.forEach((r: { type?: string; requestsSent?: number; responsesReceived?: number }) => {
              if (r.type === 'candidate-pair') {
                checks += r.requestsSent ?? 0;
                responses += r.responsesReceived ?? 0;
              }
            });
            const states: Record<string, number> = {};
            sockets.pcs.forEach((pc) => (states[pc.iceConnectionState] = (states[pc.iceConnectionState] ?? 0) + 1));
            log('waiting', { s: Math.round((performance.now() - started) / 1000), checks, responses, states });
          })
          .catch(() => {});
        if (box.aborted) finish(() => rejectWinner(new LinkError(`other side gave up: ${box.aborted}`, null)));
      }, 5000);
      cleanups.push(() => clearInterval(tick));
    },
    cancel() {
      finish(() => rejectWinner(new LinkError('cancelled', null)));
    },
  };
}

async function connectLink(options: ConnectOptions): Promise<LinkResult> {
  const { role, attempt, signal, profile, iceServers, log } = options;
  const mask = options.maskIp ?? defaultMask;
  const started = performance.now();
  const box = inbox(signal, attempt);
  let sockets: Sockets | null = null;
  let watch: ReturnType<typeof watchFirstOpen> | null = null;
  let plan: LinkPlan | null = null;
  try {
    let side: SidePlan;
    let remoteSdp: string;
    if (role === 'offerer') {
      const hello = () => signal.send({ t: 'hello', attempt, profile, relay: options.relay === true, byNet: options.mayRelay === false });
      hello();
      const again = setInterval(hello, HELLO_EVERY_MS);
      const ready = await box.next('ready').finally(() => clearInterval(again));
      plan = planLink(profile, ready.profile);
      if ((options.relay || ready.relay) && (options.mayRelay !== false || !plan.feasible)) plan = relayPlan;
      if (options.adjustPlan) plan = options.adjustPlan(plan);
      log('plan', { role, plan, mine: profile, theirs: ready.profile });
      side = plan.offerer;
      sockets = await openSockets(side.sockets, iceServers);
      watch = watchFirstOpen(sockets, box, log);
      const login = sockets.login;
      await inBatches(sockets.pcs, async (pc) => {
        const offer = await pc.createOffer();
        const sdp = login ? withIceLogin(offer.sdp ?? '', login) : (offer.sdp ?? '');
        await pc.setLocalDescription({ type: 'offer', sdp });
      });
      const gathered = await settleGathering(sockets.pcs[0], options.relay);
      const sdp = sockets.pcs[0].localDescription?.sdp ?? '';
      log('offer sent', { sockets: side.sockets, gathered, publicAddresses: publicAddresses(sdp).map((a) => `${mask(a.ip)}:${a.port}`) });
      signal.send({ t: 'offer', attempt, sdp, plan });
      const answer = await box.next('answer');
      remoteSdp = answer.sdp;
      await inBatches(sockets.pcs, (pc) => pc.setRemoteDescription({ type: 'answer', sdp: remoteSdp }));
    } else {
      const ready = () => signal.send({ t: 'ready', attempt, profile, relay: options.relay === true });
      // Another `hello` for this attempt: our `ready` did not get there (yet).
      const off = signal.onMessage((message) => message.t === 'hello' && message.attempt === attempt && ready());
      ready();
      const offer = await box.next('offer').finally(off);
      plan = offer.plan;
      log('plan', { role, plan, mine: profile, theirs: options.hello?.profile ?? null });
      side = plan.answerer;
      remoteSdp = offer.sdp;
      sockets = await openSockets(side.sockets, iceServers);
      watch = watchFirstOpen(sockets, box, log);
      const login = sockets.login;
      await inBatches(sockets.pcs, async (pc) => {
        await pc.setRemoteDescription({ type: 'offer', sdp: remoteSdp });
        const answer = await pc.createAnswer();
        const sdp = login ? withIceLogin(answer.sdp ?? '', login) : (answer.sdp ?? '');
        await pc.setLocalDescription({ type: 'answer', sdp });
      });
      const gathered = await settleGathering(sockets.pcs[0], options.relay);
      const sdp = sockets.pcs[0].localDescription?.sdp ?? '';
      log('answer sent', { sockets: side.sockets, gathered, publicAddresses: publicAddresses(sdp).map((a) => `${mask(a.ip)}:${a.port}`) });
      signal.send({ t: 'answer', attempt, sdp });
    }
    log('their addresses', { publicAddresses: publicAddresses(remoteSdp).map((a) => `${mask(a.ip)}:${a.port}`) });
    await spray(sockets.pcs[0], side, remoteSdp, { sprayIp: options.sprayIp, log, mask });
    watch.arm(plan.timeoutMs);
    const winner = await watch.winner;
    closeAll(sockets, winner);
    const pc = sockets.pcs[winner];
    const channel = sockets.channels[winner];
    const drainEarly = sockets.drains[winner];
    const ms = Math.round(performance.now() - started);
    const pair = await selectedPair(pc, mask);
    log('connected', { plan: plan.name, winner, ms, pair });
    return { pc, channel, plan, winner, ms, drainEarly };
  } catch (error) {
    watch?.cancel();
    closeAll(sockets);
    const reason = error instanceof Error ? error.message : String(error);
    if (!box.aborted) signal.send({ t: 'abort', attempt, reason });
    log('failed', { plan: plan?.name ?? null, reason, ms: Math.round(performance.now() - started) });
    throw error instanceof LinkError ? new LinkError(error.message, plan) : new LinkError(reason, plan);
  } finally {
    box.close();
  }
}

/** The address pair the winner uses, masked, for the log. */
async function selectedPair(pc: RTCPeerConnection, mask: (ip: string) => string): Promise<string | null> {
  try {
    const stats = await pc.getStats();
    let pairId: string | undefined;
    stats.forEach((r: { type?: string; selectedCandidatePairId?: string }) => {
      if (r.type === 'transport' && r.selectedCandidatePairId) pairId = r.selectedCandidatePairId;
    });
    const pair = pairId ? (stats.get(pairId) as { localCandidateId?: string; remoteCandidateId?: string } | undefined) : undefined;
    if (!pair) return null;
    const describe = (id?: string) => {
      const c = id ? (stats.get(id) as { address?: string; port?: number; candidateType?: string; protocol?: string } | undefined) : undefined;
      return c ? `${c.candidateType}:${c.address ? mask(c.address) : '?'}:${c.port}/${c.protocol}` : '?';
    };
    return `${describe(pair.localCandidateId)} ⇄ ${describe(pair.remoteCandidateId)}`;
  } catch {
    return null;
  }
}

export { connectLink, CHANNEL_LABEL };
export type { ConnectOptions };
