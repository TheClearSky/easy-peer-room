/**
 * The audio fields of `RTCPeerConnection.getStats()` that tell how a stream
 * is doing, read the same way on both ends.
 *
 *   receive side   inbound-rtp (audio): the jitter buffer, packets lost and received;
 *                  the round trip from remote-outbound-rtp, else the selected candidate pair
 *   send side      remote-inbound-rtp (audio, the receiver's reports): packets lost and the
 *                  round trip, else the selected candidate pair. The jitter buffer and
 *                  packets received exist only at the receiver: null here.
 */

type StreamStats = {
  /** Seconds, summed over every audio sample that left the jitter buffer (`jitterBufferDelay`). */
  jitterBufferDelay: number | null;
  /** Samples that left the jitter buffer (`jitterBufferEmittedCount`). */
  jitterBufferEmittedCount: number | null;
  /** The average time audio waits in the jitter buffer, in ms: delay / count, over the WHOLE call
   *  (after a hiccup it lags for minutes; see `jitterBufferMsRecent`). */
  jitterBufferMs: number | null;
  /** The same average over only the time since an earlier reading (`streamStats(id, { since })`),
   *  in ms; null without `since`, or when no audio left the buffer in between. */
  jitterBufferMsRecent: number | null;
  /** Seconds. */
  roundTripTime: number | null;
  packetsLost: number | null;
  packetsReceived: number | null;
};

/** One entry of an `RTCStatsReport` (only the fields read here). */
type Stat = { id: string; type: string; kind?: string; mediaType?: string; [field: string]: unknown };
/** An `RTCStatsReport` (or any map of stats). */
type StatsReport = { forEach(callback: (stat: Record<string, unknown>) => void): void };

const num = (value: unknown): number | null => (typeof value === 'number' && Number.isFinite(value) ? value : null);
const isAudio = (stat: Stat) => (stat.kind ?? stat.mediaType) === 'audio';

/** The round trip of the connection itself: the selected (or nominated, succeeded) candidate pair. */
function pairRoundTrip(byId: Map<string, Stat>, all: Stat[]): number | null {
  const transport = all.find((stat) => stat.type === 'transport' && typeof stat.selectedCandidatePairId === 'string');
  const selected = transport ? byId.get(transport.selectedCandidatePairId as string) : undefined;
  const pair =
    selected ??
    all.find((stat) => stat.type === 'candidate-pair' && (stat.selected === true || (stat.nominated === true && stat.state === 'succeeded')));
  return num(pair?.currentRoundTripTime);
}

/**
 * Read a `getStats()` report. `trackIds` (send side): only the RTP streams
 * carrying these tracks, when the browser says which track each one carries.
 * With several audio streams, the busiest is used.
 */
function audioStatsOf(report: StatsReport, side: 'receive' | 'send', trackIds?: readonly string[]): StreamStats {
  const all: Stat[] = [];
  report.forEach((stat) => all.push(stat as Stat));
  const byId = new Map(all.map((stat) => [stat.id, stat]));
  const busiest = (stats: Stat[], field: string) => stats.sort((a, b) => (num(b[field]) ?? 0) - (num(a[field]) ?? 0))[0];
  if (side === 'receive') {
    const inbound = busiest(
      all.filter((stat) => stat.type === 'inbound-rtp' && isAudio(stat)),
      'packetsReceived',
    );
    const remote = typeof inbound?.remoteId === 'string' ? byId.get(inbound.remoteId) : undefined;
    const delay = num(inbound?.jitterBufferDelay);
    const count = num(inbound?.jitterBufferEmittedCount);
    return {
      jitterBufferDelay: delay,
      jitterBufferEmittedCount: count,
      jitterBufferMs: delay !== null && count ? (delay / count) * 1000 : null,
      jitterBufferMsRecent: null,
      roundTripTime: num(remote?.roundTripTime) ?? pairRoundTrip(byId, all),
      packetsLost: num(inbound?.packetsLost),
      packetsReceived: num(inbound?.packetsReceived),
    };
  }
  let outbound = all.filter((stat) => stat.type === 'outbound-rtp' && isAudio(stat));
  if (trackIds?.length) {
    const carries = (stat: Stat) => {
      const source = typeof stat.mediaSourceId === 'string' ? byId.get(stat.mediaSourceId) : undefined;
      return typeof source?.trackIdentifier === 'string' ? trackIds.includes(source.trackIdentifier) : null;
    };
    const known = outbound.filter((stat) => carries(stat) !== null);
    if (known.length > 0) outbound = known.filter((stat) => carries(stat) === true);
  }
  const sent = busiest(outbound, 'packetsSent');
  const remote = sent
    ? ((typeof sent.remoteId === 'string' ? byId.get(sent.remoteId) : undefined) ??
      all.find((stat) => stat.type === 'remote-inbound-rtp' && stat.localId === sent.id))
    : undefined;
  return {
    jitterBufferDelay: null,
    jitterBufferEmittedCount: null,
    jitterBufferMs: null,
    jitterBufferMsRecent: null,
    roundTripTime: num(remote?.roundTripTime) ?? pairRoundTrip(byId, all),
    packetsLost: num(remote?.packetsLost),
    packetsReceived: null,
  };
}

/**
 * The jitter-buffer average between two readings of the same stream, in ms:
 * (delay now - delay then) / (count now - count then). Null when either
 * reading lacks the counters, or no audio left the buffer in between (or the
 * counters went backwards: a new connection, so the readings don't compare).
 */
function recentJitterMs(current: StreamStats, previous: StreamStats): number | null {
  const { jitterBufferDelay: d1, jitterBufferEmittedCount: c1 } = current;
  const { jitterBufferDelay: d0, jitterBufferEmittedCount: c0 } = previous;
  if (d1 === null || c1 === null || d0 === null || c0 === null) return null;
  const count = c1 - c0;
  const delay = d1 - d0;
  if (count <= 0 || delay < 0) return null;
  return (delay / count) * 1000;
}

export { audioStatsOf, recentJitterMs };
export type { StreamStats };
