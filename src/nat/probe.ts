/**
 * NAT probe — the WebRTC half. Only public STUN servers are contacted (the same
 * kind the app already uses); nothing of ours, no relay.
 *
 *  1. liveness  one connection per server, alone   → which servers answer, IPv6?
 *  2. mapping   3 connections, ALL servers each    → same port per server? (forgiving/strict)
 *  3. sequence  20 connections opened one by one   → the order ports are handed out in
 *  4. burst     (on demand) N connections at once  → how many public ports we can hold
 *
 * Public IPs are replaced by labels (`ip1`, `ip2`) before anything is stored.
 */
import type { BurstResult, Candidate, ProbeReport } from './analyze';
import { classifyMapping, classifyPorts, parseCandidate } from './analyze';

/** Three operators = three different server addresses. Twilio first: it
 *  answers in ~0.1 s on IPv4-only networks (see room/transport.ts). */
const STUN_SERVERS = ['stun:global.stun.twilio.com:3478', 'stun:stun.l.google.com:19302', 'stun:stun.cloudflare.com:3478'];
const SEQUENCE_COUNT = 20;

type Progress = (text: string) => void;

class IpLabels {
  private readonly labels = new Map<string, string>();
  label(ip: string): string {
    let label = this.labels.get(ip);
    if (!label) {
      label = `ip${this.labels.size + 1}`;
      this.labels.set(ip, label);
    }
    return label;
  }
}

type Gathered = { pc: RTCPeerConnection; cands: Candidate[] };

/** Open one connection and collect its public (srflx) candidates. */
async function gather(
  index: number,
  servers: string[],
  labels: IpLabels,
  t0: number,
  opts: { timeoutMs: number; stopWhen?: (cands: Candidate[]) => boolean },
): Promise<Gathered> {
  const pc = new RTCPeerConnection({ iceServers: servers.map((urls) => ({ urls })) });
  pc.createDataChannel('probe');
  const cands: Candidate[] = [];
  const done = new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, opts.timeoutMs);
    const finish = () => {
      clearTimeout(timer);
      resolve();
    };
    pc.onicecandidate = (event) => {
      if (!event.candidate) return finish();
      const parsed = parseCandidate(event.candidate.candidate);
      if (!parsed || parsed.type !== 'srflx' || parsed.protocol !== 'udp') return;
      const url = (event as RTCPeerConnectionIceEvent & { url?: string | null }).url ?? null;
      cands.push({
        pc: index,
        server: url,
        ip: labels.label(parsed.ip),
        port: parsed.port,
        family: parsed.ip.includes(':') ? 6 : 4,
        at: Math.round(performance.now() - t0),
      });
      if (opts.stopWhen?.(cands)) finish();
    };
  });
  try {
    await pc.setLocalDescription(await pc.createOffer());
    await done;
  } catch {
    // a browser that refuses more connections: report what we have
  }
  return { pc, cands };
}

const hasV4 = (cands: Candidate[]) => cands.some((c) => c.family === 4);

async function runProbe(label: string, progress: Progress, options: { sequenceCount?: number } = {}): Promise<ProbeReport> {
  const sequenceCount = options.sequenceCount ?? SEQUENCE_COUNT;
  const labels = new IpLabels();
  const open: RTCPeerConnection[] = [];
  try {
    // 1. liveness — all servers in parallel; wait a little for IPv6 too.
    progress('Asking each STUN server for my public address…');
    let t0 = performance.now();
    const live = await Promise.all(
      STUN_SERVERS.map((url, i) => gather(i, [url], labels, t0, { timeoutMs: 4000, stopWhen: (c) => hasV4(c) && c.some((x) => x.family === 6) })),
    );
    live.forEach((g) => g.pc.close());
    const servers = STUN_SERVERS.map((url, i) => ({
      url,
      alive: live[i].cands.length > 0,
      v4: hasV4(live[i].cands),
      v6: live[i].cands.some((c) => c.family === 6),
    }));
    const aliveV4 = servers.filter((s) => s.v4).map((s) => s.url);

    // 2. mapping — one socket talking to every live server.
    progress('Checking whether my public port changes per server…');
    t0 = performance.now();
    const mapping = aliveV4.length ? await Promise.all([0, 1, 2].map((i) => gather(i, aliveV4, labels, t0, { timeoutMs: 5000 }))) : [];
    mapping.forEach((g) => g.pc.close());

    // 3. sequence — new sockets one after another, kept open so none is reused.
    const sequence: Candidate[] = [];
    if (aliveV4.length) {
      t0 = performance.now();
      for (let i = 0; i < sequenceCount; i += 1) {
        progress(`Opening connection ${i + 1} of ${sequenceCount} to see how ports are handed out…`);
        const g = await gather(i, [aliveV4[0]], labels, t0, { timeoutMs: 3000, stopWhen: hasV4 });
        open.push(g.pc);
        const first = g.cands.find((c) => c.family === 4);
        if (first) sequence.push(first);
      }
    }

    const ipv6 = servers.some((s) => s.v6) || mapping.some((g) => g.cands.some((c) => c.family === 6));
    return {
      version: 1,
      at: new Date().toISOString(),
      label,
      userAgent: navigator.userAgent,
      servers,
      mapping: classifyMapping(
        mapping.map((g) => g.cands),
        aliveV4.length,
      ),
      sequence: classifyPorts(sequence.map((c) => c.port)),
      ipv6,
      burst: null,
      raw: { liveness: live.flatMap((g) => g.cands), mapping: mapping.map((g) => g.cands), sequence },
    };
  } finally {
    open.forEach((pc) => pc.close());
  }
}

/** N connections at once to one server: how many public ports can we hold? */
async function runBurst(count: number, server: string, progress: Progress): Promise<BurstResult> {
  const labels = new IpLabels();
  const t0 = performance.now();
  progress(`Opening ${count} connections at once…`);
  const all = await Promise.all(Array.from({ length: count }, (_, i) => gather(i, [server], labels, t0, { timeoutMs: 10_000, stopWhen: hasV4 })));
  const ms = Math.round(performance.now() - t0);
  all.forEach((g) => g.pc.close());
  const firsts = all
    .map((g) => g.cands.find((c) => c.family === 4))
    .filter((c): c is Candidate => !!c)
    .sort((a, b) => a.at - b.at);
  const ports = firsts.map((c) => c.port);
  return { asked: count, got: firsts.length, uniquePorts: new Set(ports).size, ms, pattern: classifyPorts(ports) };
}

export { runBurst, runProbe, STUN_SERVERS };
