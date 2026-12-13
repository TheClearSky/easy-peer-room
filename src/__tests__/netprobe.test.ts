import { describe, expect, it } from 'vitest';
import type { Candidate } from '../nat/analyze';
import { classifyMapping, classifyPorts, parseCandidate, verdictLines } from '../nat/analyze';

const cand = (pc: number, port: number, at: number, ip = 'ip1', family: 4 | 6 = 4): Candidate => ({
  pc,
  server: null,
  ip,
  port,
  family,
  at,
});

describe('parseCandidate', () => {
  it('reads a srflx line', () => {
    expect(parseCandidate('candidate:842163049 1 udp 1677729535 203.0.113.7 5001 typ srflx raddr 0.0.0.0 rport 0 generation 0')).toEqual({
      protocol: 'udp',
      ip: '203.0.113.7',
      port: 5001,
      type: 'srflx',
    });
  });
  it('reads IPv6 and an a= prefix', () => {
    expect(parseCandidate('a=candidate:1 1 UDP 1 2001:db8::1 40000 typ srflx')?.ip).toBe('2001:db8::1');
  });
  it('rejects junk', () => {
    expect(parseCandidate('')).toBeNull();
    expect(parseCandidate('candidate:1 1 udp 1 1.2.3.4 99999 typ srflx')).toBeNull();
  });
});

describe('classifyMapping', () => {
  it('no live server = no UDP', () => {
    expect(classifyMapping([], 0).kind).toBe('no-udp');
  });
  it('one port per socket with several live servers = forgiving (browser deduped the repeats)', () => {
    expect(classifyMapping([[cand(0, 5001, 10)], [cand(1, 6001, 12)], [cand(2, 7001, 9)]], 3).kind).toBe('forgiving');
  });
  it('different ports on one socket = strict, with the cross deltas', () => {
    const v = classifyMapping([[cand(0, 5001, 10), cand(0, 5002, 20), cand(0, 5004, 30)], [cand(1, 6001, 5)]], 3);
    expect(v.kind).toBe('strict');
    expect(v.crossDeltas).toEqual([1, 2]);
  });
  it('only one live server cannot tell', () => {
    expect(classifyMapping([[cand(0, 5001, 10)]], 1).kind).toBe('unknown');
  });
  it('flags a public IP that changes per destination', () => {
    expect(classifyMapping([[cand(0, 5001, 1, 'ip1'), cand(0, 5001, 2, 'ip2')]], 2).ipVaries).toBe(true);
  });
  it('ignores IPv6 when judging the IPv4 mapping', () => {
    expect(classifyMapping([[cand(0, 5001, 1), cand(0, 40000, 2, 'ip2', 6)]], 2).kind).toBe('forgiving');
  });
});

describe('classifyPorts', () => {
  it('in-order ports = sequential, with the repeating step', () => {
    const p = classifyPorts([5000, 5002, 5004, 5006, 5008, 5011]);
    expect(p.kind).toBe('sequential');
    expect(p.step).toBe(2);
  });
  it('ports inside a small range = block', () => {
    expect(classifyPorts([40100, 41900, 40500, 43000, 40020, 42600]).kind).toBe('block');
  });
  it('scattered ports = random', () => {
    expect(classifyPorts([5001, 61234, 23090, 40112, 11000, 52000]).kind).toBe('random');
  });
  it('too few samples', () => {
    expect(classifyPorts([5001, 5002]).kind).toBe('too-few');
  });
});

describe('verdictLines', () => {
  const sequence = classifyPorts([5001, 61234, 23090, 40112, 11000, 52000]);
  it('strict + random says strict-to-strict is impossible', () => {
    const lines = verdictLines({ mapping: { kind: 'strict', ipVaries: false, crossDeltas: [7] }, sequence, ipv6: false, burst: null });
    expect(lines[0].title).toBe('Strict, random ports');
    expect(lines.some((l) => l.title === 'No IPv6')).toBe(true);
  });
  it('reports a burst that came back short', () => {
    const lines = verdictLines({
      mapping: { kind: 'forgiving', ipVaries: false, crossDeltas: [] },
      sequence,
      ipv6: true,
      burst: { asked: 256, got: 120, uniquePorts: 120, ms: 900, pattern: sequence },
    });
    expect(lines.find((l) => l.title.startsWith('Port capacity'))?.tone).toBe('warn');
  });
});
