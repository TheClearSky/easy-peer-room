/**
 * Pure helpers over SDP text and ICE candidates — no WebRTC objects here.
 */
import type { Spray } from './types';

type PublicAddress = { ip: string; port: number; family: 4 | 6 };

/** The public (srflx, UDP) addresses inside an SDP. */
function publicAddresses(sdp: string): PublicAddress[] {
  const out: PublicAddress[] = [];
  for (const raw of sdp.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line.startsWith('a=candidate:')) continue;
    const parts = line.slice(2).split(/\s+/);
    const typ = parts.indexOf('typ');
    if (typ < 0 || parts[typ + 1] !== 'srflx' || parts[2]?.toLowerCase() !== 'udp') continue;
    const port = Number(parts[5]);
    if (!Number.isInteger(port)) continue;
    out.push({ ip: parts[4], port, family: parts[4].includes(':') ? 6 : 4 });
  }
  return out;
}

const ICE_CHARS = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';

function randomIceString(length: number, rng: () => number = Math.random): string {
  let out = '';
  for (let i = 0; i < length; i += 1) out += ICE_CHARS[Math.floor(rng() * ICE_CHARS.length)];
  return out;
}

/** A fresh shared ICE login (ufrag ≥ 4 chars, pwd ≥ 22 chars per RFC 8839). */
function randomIceLogin(rng?: () => number): { ufrag: string; pwd: string } {
  return { ufrag: randomIceString(8, rng), pwd: randomIceString(24, rng) };
}

/** Give a description our shared ICE login (every m-section). */
function withIceLogin(sdp: string, login: { ufrag: string; pwd: string }): string {
  return sdp.replace(/a=ice-ufrag:[^\r\n]*/g, `a=ice-ufrag:${login.ufrag}`).replace(/a=ice-pwd:[^\r\n]*/g, `a=ice-pwd:${login.pwd}`);
}

/**
 * The ports to aim at. `theirPorts` = the other side's public ports from its
 * SDP. Never returns a port outside 1024–65535 or one already in `theirPorts`.
 */
function sprayPorts(spray: Spray, theirPorts: number[], rng: () => number = Math.random): number[] {
  const known = new Set(theirPorts);
  const ok = (port: number) => port >= 1024 && port <= 65535 && !known.has(port);
  if (spray.kind === 'none') return [];
  if (spray.kind === 'predict') {
    if (theirPorts.length === 0) return [];
    // The newest mapping is the furthest one in the direction ports move.
    const base = spray.step >= 0 ? Math.max(...theirPorts) : Math.min(...theirPorts);
    const out: number[] = [];
    for (let i = 1; out.length < spray.count && i <= spray.count * 2; i += 1) {
      const port = base + spray.step * i;
      if (ok(port)) out.push(port);
    }
    return out;
  }
  const size = spray.hi - spray.lo + 1;
  const want = Math.min(spray.count, size - [...known].filter((p) => p >= spray.lo && p <= spray.hi).length);
  const picked = new Set<number>();
  // Dense ranges: shuffle; sparse: rejection sampling.
  if (want * 2 > size) {
    const all: number[] = [];
    for (let port = spray.lo; port <= spray.hi; port += 1) if (ok(port)) all.push(port);
    for (let i = all.length - 1; i > 0; i -= 1) {
      const j = Math.floor(rng() * (i + 1));
      [all[i], all[j]] = [all[j], all[i]];
    }
    return all.slice(0, want);
  }
  while (picked.size < want) {
    const port = spray.lo + Math.floor(rng() * size);
    if (ok(port)) picked.add(port);
  }
  return [...picked];
}

/** Remote candidate lines, highest priority first so they are checked in this order. */
function candidateLines(ip: string, ports: number[]): string[] {
  const top = 1_677_729_535;
  return ports.map((port, i) => `candidate:9${i} 1 udp ${top - i} ${ip} ${port} typ srflx raddr 0.0.0.0 rport 0`);
}

export { candidateLines, publicAddresses, randomIceLogin, sprayPorts, withIceLogin };
export type { PublicAddress };
