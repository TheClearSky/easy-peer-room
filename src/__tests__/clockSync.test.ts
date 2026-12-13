import { describe, expect, it } from 'vitest';
import { ClockEstimate, clockSample } from '../sync/clockSync';

describe('clock sync', () => {
  it('reproduces the plan dry run', () => {
    expect(clockSample(10_000, 52_040, 10_080)).toEqual({ offset: 42_000, rtt: 80, at: 10_080 });
  });

  it('trusts the lowest-RTT sample, not an average', () => {
    const clock = new ClockEstimate();
    clock.add(clockSample(0, 42_400, 600)); // slow leg: offset 42 100, rtt 600
    clock.add(clockSample(1_000, 43_020, 1_040)); // fast: offset 42 000, rtt 40
    clock.add(clockSample(2_000, 44_300, 2_400)); // offset 42 100, rtt 400
    expect(clock.best?.rtt).toBe(40);
    expect(clock.remoteNow(10_600)).toBe(52_600);
  });

  it('ignores impossible samples and forgets old ones', () => {
    const clock = new ClockEstimate(2);
    clock.add(clockSample(100, 5, 50)); // negative rtt
    expect(clock.sampleCount).toBe(0);
    clock.add(clockSample(0, 100, 10));
    clock.add(clockSample(0, 100, 200));
    clock.add(clockSample(0, 100, 300));
    expect(clock.sampleCount).toBe(2);
    expect(clock.best?.rtt).toBe(200);
  });
});
