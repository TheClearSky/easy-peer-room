/**
 * How far the sharer's clock is from ours, from ping/pong round trips
 * (NTP's idea, simplified): we send `t0` (our clock), the sharer answers with
 * `t1` (theirs), we receive at `t2` (ours). Assuming the two legs take equal
 * time, the sharer's clock read `t1` at our `t0 + rtt / 2`, so
 *
 *   offset = t1 − (t0 + rtt / 2)        sharerNow = ourNow + offset
 *
 * The leg-symmetry assumption is wrong by up to half the RTT, so the sample
 * with the SMALLEST round trip is the most trustworthy — we keep that one
 * among the recent samples rather than averaging in noisy ones.
 *
 * Dry run (plan §7): t0 = 10 000, t1 = 52 040, t2 = 10 080
 *   → rtt = 80, offset = 52 040 − 10 040 = 42 000.
 */

type ClockSample = { offset: number; rtt: number; at: number };

/** One round trip → one sample. `null` for an impossible one (clock went
 *  backwards, or a reply to a ping we never sent). */
function clockSample(t0: number, t1: number, t2: number): ClockSample | null {
  const rtt = t2 - t0;
  if (!Number.isFinite(rtt) || rtt < 0) return null;
  return { offset: t1 - (t0 + rtt / 2), rtt, at: t2 };
}

class ClockEstimate {
  private samples: ClockSample[] = [];

  constructor(
    /** How many recent samples compete for "best" (5 minutes of them: while a file fills the line, every reply is late for that long). */
    private readonly window = 150,
  ) {}

  add(sample: ClockSample | null): void {
    if (!sample) return;
    // The true offset is within rtt / 2 of each sample. Two that cannot both be true: one of the clocks was set, the older ones are worth nothing.
    const apart = (s: ClockSample) => Math.abs(s.offset - sample.offset) > (s.rtt + sample.rtt) / 2 + 20;
    this.samples = [...this.samples.filter((s) => !apart(s)), sample].slice(-this.window);
  }

  /** The best (lowest-RTT) recent sample, or `null` before the first. */
  get best(): ClockSample | null {
    let best: ClockSample | null = null;
    // (an older one counts for less, 1 ms a second: clocks drift)
    const now = this.samples[this.samples.length - 1]?.at ?? 0;
    const error = (s: ClockSample) => s.rtt / 2 + Math.abs(now - s.at) / 1000;
    for (const sample of this.samples) if (best === null || error(sample) < error(best)) best = sample;
    return best;
  }

  /** The sharer's clock now, given ours; `null` until a sample exists. */
  remoteNow(localNow: number): number | null {
    const best = this.best;
    return best === null ? null : localNow + best.offset;
  }

  get sampleCount(): number {
    return this.samples.length;
  }
}

/** The local time at which the remote clock reads `remoteTime`; `null` until a sample exists. */
function localTimeOf(estimate: ClockEstimate, remoteTime: number): number | null {
  const best = estimate.best;
  return best === null ? null : remoteTime - best.offset;
}

type ScheduleOptions = {
  /** The local clock (default `Date.now`; must be the clock the samples used). */
  now?: () => number;
};

/**
 * Run `callback` when the remote clock reads `remoteTime` ("room time").
 * The callback gets how late it fired, in ms (0 or more — timers are never
 * early by design, and a time already past fires at once with its lateness),
 * so audio code can skip ahead by that much. Returns a cancel function.
 *
 * Throws when there is no clock sample yet: wait for one first (the room's
 * `clock().ready`).
 *
 * For sample-accurate audio, schedule on the AudioContext instead and use
 * this only to know WHEN: `ctx.currentTime + (localTimeOf(est, t) - Date.now()) / 1000`.
 */
function scheduleAt(estimate: ClockEstimate, remoteTime: number, callback: (lateMs: number) => void, options: ScheduleOptions = {}): () => void {
  const now = options.now ?? Date.now;
  const due = localTimeOf(estimate, remoteTime);
  if (due === null) throw new Error('scheduleAt: no clock sample yet');
  let cancelled = false;
  const timer = setTimeout(
    () => {
      if (!cancelled) callback(Math.max(0, now() - due));
    },
    Math.max(0, due - now()),
  );
  return () => {
    cancelled = true;
    clearTimeout(timer);
  };
}

export { ClockEstimate, clockSample, localTimeOf, scheduleAt };
export type { ClockSample, ScheduleOptions };
