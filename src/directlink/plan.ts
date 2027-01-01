/**
 * Pick the tactic for a pair of networks — pure, so both sides would compute
 * the same thing (the offerer's plan is still sent along and is authoritative).
 *
 *  their network ──►  forgiving   strict+ordered  strict+block   strict+random   no UDP
 *  forgiving          plain       predict         block spray    BIRTHDAY        ✗
 *  strict+ordered     predict     predict both    predict both   long shot       ✗
 *  strict+block       block       predict both    predict both   long shot       ✗
 *  strict+random      BIRTHDAY    long shot       long shot      ✗ impossible    ✗
 *
 * Measured basis (2026-12-12): Chrome sends ~16 connectivity checks per second
 * per connection, accepts one ICE login on many connections (shared
 * certificate), and held 256 public ports at once.
 */
import type { LinkPlan, NatProfile, SidePlan, Spray } from './types';

const CHECKS_PER_SECOND = 16;
const BIRTHDAY_SOCKETS = 256;
const MAX_SPRAY = 1500;
const PREDICT_COUNT = 240;
const BASE_TIMEOUT_MS = 15_000;

type Kind = 'open' | 'ordered' | 'block' | 'random' | 'blocked';

function kindOf(profile: NatProfile | null): Kind {
  if (!profile || profile.mapping === 'unknown' || profile.mapping === 'forgiving') return 'open';
  if (profile.mapping === 'no-udp') return 'blocked';
  if (profile.ports === 'sequential') return 'ordered';
  if (profile.ports === 'block') return 'block';
  // 'random' and 'too-few' (strict but unreadable): assume the worst.
  return 'random';
}

/** The port range a strict network draws from, padded past what we saw. */
function rangeOf(profile: NatProfile): { lo: number; hi: number } {
  const span = Math.max(0, profile.max - profile.min);
  const pad = Math.round(span * 0.08) + 256;
  return { lo: Math.max(1024, profile.min - pad), hi: Math.min(65535, profile.max + pad) };
}

/** Random tries for ~99 % odds against `targets` open ports in `size` ports. */
function triesFor(size: number, targets: number): number {
  return Math.min(MAX_SPRAY, Math.ceil((Math.log(100) * size) / Math.max(1, targets)));
}

/** What to shoot at a network of this kind, when the shooter is a single socket. */
function sprayAt(profile: NatProfile | null, kind: Kind, targets: number): Spray {
  if (!profile) return { kind: 'none' };
  if (kind === 'ordered') {
    const step = Math.abs(profile.delta) >= 1 && Math.abs(profile.delta) <= 64 ? Math.round(profile.delta) : profile.delta < 0 ? -1 : 1;
    return { kind: 'predict', step, count: PREDICT_COUNT };
  }
  if (kind === 'block' || kind === 'random') {
    const { lo, hi } = rangeOf(profile);
    const size = hi - lo + 1;
    return { kind: 'range', lo, hi, count: Math.min(size, triesFor(size, targets)) };
  }
  return { kind: 'none' };
}

function sprayCount(spray: Spray): number {
  return spray.kind === 'none' ? 0 : spray.count;
}

function timeoutFor(a: SidePlan, b: SidePlan): number {
  const sprayMs = (Math.max(sprayCount(a.spray), sprayCount(b.spray)) / CHECKS_PER_SECOND) * 1000;
  const socketsMs = Math.max(a.sockets, b.sockets) > 1 ? 8000 : 0;
  return Math.round(BASE_TIMEOUT_MS + sprayMs + socketsMs);
}

/** The reason of a plan ruled out by a "no UDP" measurement, which is often
 *  only a network that was gone for a moment. */
const NO_UDP_REASON = 'One network blocks UDP, so no direct link is possible from it.';

const plain: SidePlan = { sockets: 1, spray: { kind: 'none' } };

/** One side has a relay (TURN) server: one ordinary connection each, which works between any two networks. */
const relayPlan: LinkPlan = { name: 'relay', feasible: true, reason: 'A relay server is set, so a link through it should work.', offerer: plain, answerer: plain, timeoutMs: BASE_TIMEOUT_MS };

function planLink(offerer: NatProfile | null, answerer: NatProfile | null): LinkPlan {
  const a = kindOf(offerer);
  const b = kindOf(answerer);
  const bothV6 = !!offerer?.ipv6 && !!answerer?.ipv6;
  const make = (name: string, feasible: boolean, reason: string, off: SidePlan, ans: SidePlan): LinkPlan => ({
    name: bothV6 ? `ipv6+${name}` : name,
    feasible: feasible || bothV6,
    reason: bothV6 ? `Both sides have IPv6, so a direct link should work. (${reason})` : reason,
    offerer: off,
    answerer: ans,
    timeoutMs: timeoutFor(off, ans),
  });

  if (a === 'blocked' || b === 'blocked') {
    return make('impossible', false, NO_UDP_REASON, plain, plain);
  }
  if (a === 'open' && b === 'open') {
    return make('plain', true, 'Both networks are forgiving; a normal direct link should work.', plain, plain);
  }
  // Exactly one strict side, the other forgiving.
  if (a === 'open' || b === 'open') {
    const strictIsOfferer = a !== 'open';
    const strictProfile = strictIsOfferer ? offerer : answerer;
    const strictKind = strictIsOfferer ? a : b;
    const birthday = strictKind === 'random';
    const strict: SidePlan = { sockets: birthday ? BIRTHDAY_SOCKETS : 1, spray: { kind: 'none' } };
    const open: SidePlan = { sockets: 1, spray: sprayAt(strictProfile, strictKind, birthday ? BIRTHDAY_SOCKETS : 1) };
    const name = birthday ? 'birthday' : strictKind === 'ordered' ? 'predict' : 'block';
    const reason = birthday
      ? 'One network is strict with random ports: opening many ports on it and spraying from the other (the birthday trick).'
      : strictKind === 'ordered'
        ? 'One network is strict but hands out ports in order: aiming at the next ports.'
        : 'One network is strict but uses a small block of ports: spraying that block.';
    return strictIsOfferer ? make(name, true, reason, strict, open) : make(name, true, reason, open, strict);
  }
  // Both strict.
  if (a === 'random' && b === 'random') {
    return make(
      'impossible',
      false,
      'Both networks are strict with random ports, and the usual way to connect did not work between them. Only a plain retry is left.',
      plain,
      plain,
    );
  }
  if (a === 'random' || b === 'random') {
    // One random, one predictable: a long shot — many ports on the random side,
    // the predictable side sprays its range, the random side aims at predictions.
    const randomIsOfferer = a === 'random';
    const randomProfile = randomIsOfferer ? offerer : answerer;
    const otherProfile = randomIsOfferer ? answerer : offerer;
    const otherKind = randomIsOfferer ? b : a;
    const randomSide: SidePlan = { sockets: BIRTHDAY_SOCKETS, spray: sprayAt(otherProfile, otherKind, 1) };
    const otherSide: SidePlan = { sockets: 1, spray: sprayAt(randomProfile, 'random', BIRTHDAY_SOCKETS) };
    const reason = 'Both networks are strict; one hands out random ports. Trying a long shot that rarely works.';
    return randomIsOfferer ? make('long-shot', false, reason, randomSide, otherSide) : make('long-shot', false, reason, otherSide, randomSide);
  }
  return make(
    'predict-both',
    true,
    'Both networks are strict but predictable: each side aims at the ports the other will use next.',
    { sockets: 1, spray: sprayAt(answerer, b, 1) },
    { sockets: 1, spray: sprayAt(offerer, a, 1) },
  );
}

export { BIRTHDAY_SOCKETS, CHECKS_PER_SECOND, kindOf, NO_UDP_REASON, planLink, rangeOf, relayPlan, triesFor };
