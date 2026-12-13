import { afterEach, describe, expect, it, vi } from 'vitest';
import { ClockEstimate, clockSample, localTimeOf, scheduleAt } from '../sync/clockSync';

afterEach(() => {
  vi.useRealTimers();
});

describe('scheduling in room time', () => {
  it('maps a remote time to my local time with the best sample', () => {
    const clock = new ClockEstimate();
    expect(localTimeOf(clock, 50_000)).toBeNull();
    clock.add(clockSample(10_000, 52_040, 10_080)); // offset 42 000
    expect(localTimeOf(clock, 52_500)).toBe(10_500);
  });

  it('fires when the remote clock reaches the time, reporting lateness', () => {
    vi.useFakeTimers();
    let now = 10_100;
    const clock = new ClockEstimate();
    clock.add(clockSample(10_000, 52_040, 10_080)); // their 52 500 = my 10 500
    const fired: number[] = [];
    scheduleAt(clock, 52_500, (late) => fired.push(late), { now: () => now });
    vi.advanceTimersByTime(399);
    expect(fired).toEqual([]);
    now = 10_530; // the timer ran 30 ms late
    vi.advanceTimersByTime(1);
    expect(fired).toEqual([30]);
  });

  it('a time already past fires at once; cancel stops it; no sample throws', () => {
    vi.useFakeTimers();
    const clock = new ClockEstimate();
    expect(() => scheduleAt(clock, 1, () => {})).toThrow(/no clock sample/);
    clock.add(clockSample(0, 1_000, 0)); // offset 1 000
    const fired: number[] = [];
    scheduleAt(clock, 500, (late) => fired.push(late), { now: () => 2_000 }); // due at my -500
    const cancel = scheduleAt(clock, 9_000, (late) => fired.push(late), { now: () => 2_000 });
    vi.advanceTimersByTime(0);
    expect(fired).toEqual([2_500]);
    cancel();
    vi.advanceTimersByTime(10_000);
    expect(fired).toEqual([2_500]);
  });
});
