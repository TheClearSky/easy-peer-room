import { describe, expect, it } from 'vitest';
import { planLink, rangeOf, triesFor } from '../directlink/plan';
import { candidateLines, publicAddresses, randomIceLogin, sprayPorts, withIceLogin } from '../directlink/sdp';
import type { NatProfile } from '../directlink/types';
import { mergeTransports } from '../room/mergeTransports';
import { createMemoryNetwork } from '../room/transport';

const forgiving: NatProfile = { mapping: 'forgiving', ports: 'random', min: 40000, max: 60000, delta: 300, ipv6: false };
const strictRandom: NatProfile = { mapping: 'strict', ports: 'random', min: 1052, max: 32536, delta: 2714, ipv6: false };
const strictOrdered: NatProfile = { mapping: 'strict', ports: 'sequential', min: 5000, max: 5040, delta: 2, ipv6: false };
const strictBlock: NatProfile = { mapping: 'strict', ports: 'block', min: 40100, max: 43000, delta: 900, ipv6: false };
const noUdp: NatProfile = { mapping: 'no-udp', ports: 'too-few', min: 0, max: 0, delta: 0, ipv6: false };

describe('planLink', () => {
  it('forgiving + forgiving (or unknown) = plain', () => {
    expect(planLink(forgiving, forgiving).name).toBe('plain');
    expect(planLink(null, null).name).toBe('plain');
  });
  it('strict-random + forgiving = birthday: strict side opens 256, forgiving side sprays ~99% worth', () => {
    const plan = planLink(strictRandom, forgiving);
    expect(plan.name).toBe('birthday');
    expect(plan.feasible).toBe(true);
    expect(plan.offerer.sockets).toBe(256);
    expect(plan.answerer.sockets).toBe(1);
    const spray = plan.answerer.spray;
    expect(spray.kind).toBe('range');
    if (spray.kind === 'range') {
      expect(spray.lo).toBe(1024);
      expect(spray.hi).toBeGreaterThan(32536);
      expect(spray.count).toBe(triesFor(spray.hi - spray.lo + 1, 256));
    }
    // mirrored roles
    const mirrored = planLink(forgiving, strictRandom);
    expect(mirrored.answerer.sockets).toBe(256);
    expect(mirrored.offerer.spray.kind).toBe('range');
  });
  it('strict-ordered + forgiving = predict with the measured step', () => {
    const plan = planLink(forgiving, strictOrdered);
    expect(plan.name).toBe('predict');
    expect(plan.offerer.spray).toEqual({ kind: 'predict', step: 2, count: 240 });
  });
  it('strict-block + forgiving = block spray inside the padded block', () => {
    const plan = planLink(strictBlock, forgiving);
    expect(plan.name).toBe('block');
    const spray = plan.answerer.spray;
    expect(spray.kind === 'range' && spray.lo < 40100 && spray.hi > 43000).toBe(true);
  });
  it('strict-random both = impossible (unless both have IPv6)', () => {
    expect(planLink(strictRandom, strictRandom)).toMatchObject({ name: 'impossible', feasible: false });
    const v6 = planLink({ ...strictRandom, ipv6: true }, { ...strictRandom, ipv6: true });
    expect(v6.feasible).toBe(true);
    expect(v6.name).toBe('ipv6+impossible');
  });
  it('predictable both = predict-both; random + predictable = long shot', () => {
    expect(planLink(strictOrdered, strictBlock).name).toBe('predict-both');
    expect(planLink(strictRandom, strictOrdered)).toMatchObject({ name: 'long-shot', feasible: false });
  });
  it('no UDP = impossible', () => {
    expect(planLink(noUdp, forgiving)).toMatchObject({ name: 'impossible', feasible: false });
  });
  it('timeouts grow with the spray', () => {
    expect(planLink(strictRandom, forgiving).timeoutMs).toBeGreaterThan(planLink(forgiving, forgiving).timeoutMs + 30_000);
  });
  it('rangeOf pads but stays in 1024–65535', () => {
    expect(rangeOf({ ...strictRandom, min: 1100, max: 65000 })).toEqual({ lo: 1024, hi: 65535 });
  });
});

describe('sdp helpers', () => {
  const sdp = [
    'v=0',
    'a=ice-ufrag:abcd',
    'a=ice-pwd:aaaaaaaaaaaaaaaaaaaaaaaa',
    'a=candidate:1 1 udp 2113937151 x.local 50000 typ host generation 0',
    'a=candidate:2 1 udp 1677729535 203.0.113.7 30951 typ srflx raddr 0.0.0.0 rport 0',
    'a=candidate:3 1 udp 1677729535 2001:db8::5 40000 typ srflx raddr :: rport 0',
    'a=candidate:4 1 tcp 1518280447 203.0.113.7 9 typ srflx tcptype active',
  ].join('\r\n');
  it('publicAddresses: UDP srflx only, both families', () => {
    expect(publicAddresses(sdp)).toEqual([
      { ip: '203.0.113.7', port: 30951, family: 4 },
      { ip: '2001:db8::5', port: 40000, family: 6 },
    ]);
  });
  it('withIceLogin replaces every ufrag/pwd', () => {
    const login = randomIceLogin();
    const out = withIceLogin(sdp + '\r\na=ice-ufrag:zzzz', login);
    expect(out.match(/a=ice-ufrag:(\S+)/g)).toEqual([`a=ice-ufrag:${login.ufrag}`, `a=ice-ufrag:${login.ufrag}`]);
    expect(out).toContain(`a=ice-pwd:${login.pwd}`);
    expect(login.ufrag).toHaveLength(8);
    expect(login.pwd).toHaveLength(24);
  });
  it('sprayPorts predict: steps from the newest port, skipping known ones', () => {
    expect(sprayPorts({ kind: 'predict', step: 2, count: 3 }, [5000, 5004])).toEqual([5006, 5008, 5010]);
    expect(sprayPorts({ kind: 'predict', step: -1, count: 2 }, [5000, 5004])).toEqual([4999, 4998]);
    expect(sprayPorts({ kind: 'predict', step: 1, count: 2 }, [])).toEqual([]);
  });
  it('sprayPorts range: unique, inside, never a known port', () => {
    const ports = sprayPorts({ kind: 'range', lo: 1024, hi: 1100, count: 50 }, [1030]);
    expect(new Set(ports).size).toBe(50);
    expect(ports.every((p) => p >= 1024 && p <= 1100 && p !== 1030)).toBe(true);
    // dense: asking for everything returns the whole range minus the known port
    expect(sprayPorts({ kind: 'range', lo: 2000, hi: 2009, count: 10 }, [2005]).length).toBe(9);
  });
  it('candidateLines: descending priorities', () => {
    const lines = candidateLines('203.0.113.7', [1111, 2222]);
    expect(lines[0]).toBe('candidate:90 1 udp 1677729535 203.0.113.7 1111 typ srflx raddr 0.0.0.0 rport 0');
    expect(lines[1]).toContain(' 1677729534 203.0.113.7 2222 ');
  });
});

describe('mergeTransports', () => {
  it('routes targeted sends to the owning transport and broadcasts to both', async () => {
    const netA = createMemoryNetwork();
    const netB = createMemoryNetwork();
    const callbacks = { onPeerHandshake: async () => {} };
    const opts = { handshakeTimeoutMs: 1000 };
    const a1 = await netA.join('r', 'p', callbacks, opts);
    const a2 = await netA.join('r', 'p', callbacks, opts);
    const b1 = await netB.join('r', 'p', callbacks, opts);
    const b2 = await netB.join('r', 'p', callbacks, opts);
    await new Promise((r) => setTimeout(r, 10));
    const merged = mergeTransports(a1, b1);
    expect(merged.peers().sort()).toEqual([...a1.peers(), ...b1.peers()].sort());
    const gotA: unknown[] = [];
    const gotB: unknown[] = [];
    a2.on('x', (d) => gotA.push(d));
    b2.on('x', (d) => gotB.push(d));
    await merged.send('x', 'to-b', b1.peers()[0]);
    await merged.send('x', 'all');
    await new Promise((r) => setTimeout(r, 10));
    expect(gotA).toEqual(['all']);
    expect(gotB).toEqual(['to-b', 'all']);
  });
});

describe('profile cache (field log 2026-12-12)', () => {
  it('never keeps a check where no server answered (measured mid network switch)', async () => {
    const { createProfileCache } = await import('../directlink/profile');
    let calls = 0;
    const answers = [
      { mapping: 'no-udp', ports: 'too-few', min: 0, max: 0, delta: 0, ipv6: false },
      { mapping: 'strict', ports: 'random', min: 1000, max: 30000, delta: 5, ipv6: true },
    ] as const;
    const cache = createProfileCache(() => {}, 60_000, async () => ({ ...answers[Math.min(calls++, 1)] }) as never);
    expect((await cache.get())?.mapping).toBe('no-udp');
    expect((await cache.get())?.mapping).toBe('strict'); // measured again, not cached
    expect((await cache.get())?.mapping).toBe('strict'); // a good result is kept
    expect(calls).toBe(2);
  });

  it('a failed measurement is not kept either', async () => {
    const { createProfileCache } = await import('../directlink/profile');
    let calls = 0;
    const cache = createProfileCache(() => {}, 60_000, async () => {
      calls += 1;
      if (calls === 1) throw new Error('boom');
      return { mapping: 'forgiving', ports: 'sequential', min: 1, max: 2, delta: 1, ipv6: false } as never;
    });
    expect(await cache.get()).toBeNull();
    expect((await cache.get())?.mapping).toBe('forgiving');
  });
});
