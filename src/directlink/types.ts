/**
 * directlink — make ONE direct RTCPeerConnection between two browsers whose
 * networks defeat plain WebRTC, with no server of ours (2026-12-12: "build a
 * fix for all scenarios possible … keep it modular and swappable").
 *
 * Standalone: it imports nothing from the app. The caller supplies a
 * `LinkSignal` (any authenticated message path to the other side — the app
 * uses its Nostr relay bus), a `Logger`, and its measured `NatProfile`.
 */

/** How this network maps ports (from src/nat measurements). */
type NatProfile = {
  mapping: 'forgiving' | 'strict' | 'unknown' | 'no-udp';
  ports: 'sequential' | 'block' | 'random' | 'too-few';
  /** Lowest / highest public port seen when opening fresh sockets. */
  min: number;
  max: number;
  /** Typical change between consecutive new ports (sign = direction). */
  delta: number;
  ipv6: boolean;
};

/** What one side shoots at the OTHER side's ports. */
type Spray =
  | { kind: 'none' }
  /** Ports just after (or before) the other side's public port. */
  | { kind: 'predict'; step: number; count: number }
  /** Random ports inside a range. */
  | { kind: 'range'; lo: number; hi: number; count: number };

type SidePlan = {
  /** Peer connections sharing one ICE login (1 = normal; ~256 = the strict side of the birthday trick). */
  sockets: number;
  spray: Spray;
};

type LinkPlan = {
  /** Short id for logs: plain | ipv6 | predict | birthday | impossible. */
  name: string;
  /** Whether a direct link is expected to be possible at all. */
  feasible: boolean;
  /** Plain words, shown to people and logged. */
  reason: string;
  offerer: SidePlan;
  answerer: SidePlan;
  timeoutMs: number;
};

/** Messages between the two sides (carried by the caller's signal). */
type LinkMessage =
  /** `relay`: this side can bring a relay (TURN) server (absent: an older version, which cannot). `byNet`: this try goes by the
   *  networks (the last one through a relay failed), so both are measured. */
  | { t: 'hello'; attempt: string; profile: NatProfile | null; relay?: boolean; byNet?: boolean }
  | { t: 'ready'; attempt: string; profile: NatProfile | null; relay?: boolean }
  | { t: 'offer'; attempt: string; sdp: string; plan: LinkPlan }
  | { t: 'answer'; attempt: string; sdp: string }
  | { t: 'abort'; attempt: string; reason: string };

/** One authenticated message path to ONE other side. */
type LinkSignal = {
  send(message: LinkMessage): void;
  /** Returns an unsubscribe. */
  onMessage(handler: (message: LinkMessage) => void): () => void;
};

type Logger = (event: string, data?: Record<string, unknown>) => void;

type LinkResult = {
  pc: RTCPeerConnection;
  /** Negotiated channel id 0, label `wt-link`, already open. */
  channel: RTCDataChannel;
  plan: LinkPlan;
  /** Which of this side's sockets won (0 when there is only one). */
  winner: number;
  ms: number;
  /**
   * Messages that arrived on `channel` before the caller attached its own
   * listener. Attach your listener first, then call this ONCE in the same
   * tick: it returns what was buffered and stops buffering.
   */
  drainEarly(): unknown[];
};

class LinkError extends Error {
  constructor(
    message: string,
    readonly plan: LinkPlan | null,
  ) {
    super(message);
    this.name = 'LinkError';
  }
}

export { LinkError };
export type { LinkMessage, LinkPlan, LinkResult, LinkSignal, Logger, NatProfile, SidePlan, Spray };
