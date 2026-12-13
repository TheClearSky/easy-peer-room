/**
 * NAT probe — the pure half: parse ICE candidates and read a network's NAT
 * behaviour out of the public ports it hands out (2026-12-12: "why cant we do
 * the tailscale trick?" → measure every network first, then pick the trick).
 *
 *   one socket ──► STUN server A   sees  ip:5001 ┐ same port   → FORGIVING (easy side)
 *              └─► STUN server B   sees  ip:5001 ┘ diff. port  → STRICT
 *
 *   many sockets, one after another → the ports a STRICT network hands out:
 *     5001, 5003, 5004, 5007 …  SEQUENTIAL (predictable)
 *     40112, 40980, 40377 …     BLOCK (all inside a small range)
 *     5001, 61234, 23090 …      RANDOM
 *
 * What a browser CANNOT measure: filtering (which senders the NAT lets in).
 * Public STUN servers do not answer from a second address, so the probe
 * assumes the worst (port-restricted) when it says what a network needs.
 */

type Candidate = {
  /** Which peer connection (socket) produced it, in creation order. */
  pc: number;
  /** The STUN server that answered, when the browser says (`event.url`). */
  server: string | null;
  /** Anonymised public address: `ip1`, `ip2`, … (never the real IP). */
  ip: string;
  port: number;
  family: 4 | 6;
  /** ms since the phase started. */
  at: number;
};

type ParsedCandidate = { protocol: string; ip: string; port: number; type: string };

/** `candidate:842163049 1 udp 1677729535 203.0.113.7 5001 typ srflx raddr …` */
function parseCandidate(line: string): ParsedCandidate | null {
  const parts = line.trim().replace(/^a=/, '').split(/\s+/);
  const typ = parts.indexOf('typ');
  if (parts.length < 8 || typ < 0 || typ + 1 >= parts.length) return null;
  const port = Number(parts[5]);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return null;
  return { protocol: parts[2].toLowerCase(), ip: parts[4], port, type: parts[typ + 1] };
}

type MappingKind = 'forgiving' | 'strict' | 'unknown' | 'no-udp';

type MappingVerdict = {
  kind: MappingKind;
  /** The public IP itself differed between destinations (one socket). */
  ipVaries: boolean;
  /** Port differences between destinations on the same socket (strict only). */
  crossDeltas: number[];
};

/**
 * `pcs[i]` = the IPv4 public candidates one socket got from every live STUN
 * server. Browsers drop a candidate that repeats an earlier one, so a
 * FORGIVING socket shows ONE candidate even though every server answered —
 * that is why the caller passes how many servers are known to be alive.
 */
function classifyMapping(pcs: Candidate[][], aliveServers: number): MappingVerdict {
  if (aliveServers === 0) return { kind: 'no-udp', ipVaries: false, crossDeltas: [] };
  let strict = false;
  let ipVaries = false;
  let everyOneAnswer = pcs.length > 0;
  const crossDeltas: number[] = [];
  for (const cands of pcs) {
    const v4 = cands.filter((c) => c.family === 4).sort((a, b) => a.at - b.at);
    const distinct = new Map(v4.map((c) => [`${c.ip}:${c.port}`, c]));
    if (new Set(v4.map((c) => c.ip)).size > 1) ipVaries = true;
    if (distinct.size > 1) {
      strict = true;
      const list = [...distinct.values()];
      for (let i = 1; i < list.length; i += 1) crossDeltas.push(list[i].port - list[i - 1].port);
    }
    if (distinct.size !== 1) everyOneAnswer = false;
  }
  if (strict) return { kind: 'strict', ipVaries, crossDeltas };
  if (everyOneAnswer && aliveServers >= 2) return { kind: 'forgiving', ipVaries, crossDeltas };
  return { kind: 'unknown', ipVaries, crossDeltas };
}

type PortPattern = {
  kind: 'sequential' | 'block' | 'random' | 'too-few';
  min: number;
  max: number;
  span: number;
  deltas: number[];
  medianDelta: number;
  /** A step that repeats in at least half the deltas (e.g. always +2). */
  step: number | null;
};

const SEQUENTIAL_MAX_STEP = 256;
const BLOCK_MAX_SPAN = 4096;

/** Ports in the order the sockets were opened. */
function classifyPorts(ports: number[]): PortPattern {
  const min = ports.length ? Math.min(...ports) : 0;
  const max = ports.length ? Math.max(...ports) : 0;
  const deltas = ports.slice(1).map((port, i) => port - ports[i]);
  const sorted = [...deltas].sort((a, b) => a - b);
  const medianDelta = sorted.length ? sorted[Math.floor(sorted.length / 2)] : 0;
  const base = { min, max, span: max - min, deltas, medianDelta };
  if (ports.length < 5) return { ...base, kind: 'too-few', step: null };

  const counts = new Map<number, number>();
  for (const d of deltas) counts.set(d, (counts.get(d) ?? 0) + 1);
  const [topStep, topCount] = [...counts.entries()].sort((a, b) => b[1] - a[1])[0];
  const step = topStep !== 0 && topCount * 2 >= deltas.length ? topStep : null;

  const up = deltas.filter((d) => d > 0 && d <= SEQUENTIAL_MAX_STEP).length;
  const down = deltas.filter((d) => d < 0 && -d <= SEQUENTIAL_MAX_STEP).length;
  if (Math.max(up, down) / deltas.length >= 0.6) return { ...base, kind: 'sequential', step };
  if (max - min <= BLOCK_MAX_SPAN) return { ...base, kind: 'block', step };
  return { ...base, kind: 'random', step };
}

type BurstResult = { asked: number; got: number; uniquePorts: number; ms: number; pattern: PortPattern };

type ProbeReport = {
  version: 1;
  at: string;
  label: string;
  userAgent: string;
  servers: { url: string; alive: boolean; v4: boolean; v6: boolean }[];
  mapping: MappingVerdict;
  sequence: PortPattern;
  ipv6: boolean;
  burst: BurstResult | null;
  /** Raw candidates per phase, IPs anonymised. */
  raw: { liveness: Candidate[]; mapping: Candidate[][]; sequence: Candidate[] };
};

type Tone = 'good' | 'warn' | 'bad' | 'info';
type VerdictLine = { tone: Tone; title: string; body: string };

/** What the numbers mean, in plain words, and what each case needs. */
function verdictLines(report: Pick<ProbeReport, 'mapping' | 'sequence' | 'ipv6' | 'burst'>): VerdictLine[] {
  const lines: VerdictLine[] = [];
  const { mapping, sequence } = report;
  if (mapping.kind === 'no-udp') {
    lines.push({
      tone: 'bad',
      title: 'UDP is blocked here',
      body: 'No STUN server answered. A browser can make no direct link from this network, with or without tricks.',
    });
  } else if (mapping.kind === 'forgiving') {
    lines.push({
      tone: 'good',
      title: 'Forgiving network (the easy side)',
      body:
        'It keeps one public port for every destination. It connects directly to other forgiving networks. ' +
        'To a strict network it needs the birthday trick, unless its router lets strangers in (a browser cannot test that).',
    });
  } else if (mapping.kind === 'strict') {
    if (sequence.kind === 'sequential') {
      lines.push({
        tone: 'warn',
        title: 'Strict, but the ports are predictable',
        body:
          `A new public port for every destination, handed out in order (typical step ${sequence.step ?? sequence.medianDelta}). ` +
          'Port prediction could connect it, even to another strict network.',
      });
    } else if (sequence.kind === 'block') {
      const fewer = Math.max(1, Math.round(64512 / Math.max(1, sequence.span)));
      lines.push({
        tone: 'warn',
        title: 'Strict, ports from a fixed block',
        body:
          `Every port stayed inside ${sequence.min}–${sequence.max} (${sequence.span} wide). Guessing only has to cover that ` +
          `block, about ${fewer}× fewer tries, so strict-to-strict may be possible.`,
      });
    } else if (sequence.kind === 'random') {
      lines.push({
        tone: 'bad',
        title: 'Strict, random ports',
        body:
          'It connects to a forgiving network only with the birthday trick. Two strict-random networks cannot connect ' +
          'directly; no browser trick fixes that.',
      });
    } else {
      lines.push({ tone: 'warn', title: 'Strict', body: 'Too few ports came back to tell whether they are predictable. Run it again.' });
    }
  } else {
    lines.push({
      tone: 'info',
      title: 'Could not tell forgiving from strict',
      body: 'Fewer than two STUN servers answered, so there was nothing to compare. Run it again.',
    });
  }
  if (mapping.ipVaries) {
    lines.push({
      tone: 'warn',
      title: 'The public IP changes per destination',
      body: 'Even the address is not stable, which makes every trick harder.',
    });
  }
  lines.push(
    report.ipv6
      ? { tone: 'good', title: 'Has public IPv6', body: 'Links directly to any other IPv6 device with no tricks, when the other side has IPv6 too.' }
      : { tone: 'info', title: 'No IPv6', body: 'Only IPv4 works from here.' },
  );
  if (report.burst) {
    const { asked, got, uniquePorts } = report.burst;
    lines.push({
      tone: got >= Math.min(asked, 256) ? 'good' : 'warn',
      title: `Port capacity: ${got} of ${asked} sockets got a public port`,
      body:
        `${uniquePorts} different ports. The birthday trick holds about 256 open on the strict side` +
        (got < asked ? '; fewer came back, so the browser or the network limits it.' : '.'),
    });
  }
  return lines;
}

export { classifyMapping, classifyPorts, parseCandidate, verdictLines, BLOCK_MAX_SPAN, SEQUENTIAL_MAX_STEP };
export type { BurstResult, Candidate, MappingVerdict, PortPattern, ProbeReport, Tone, VerdictLine };
