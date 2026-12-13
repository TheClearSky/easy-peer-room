/** 0.0.3: `createLogBuffer`, a ready-made log for a "Copy debug log" button. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createLogBuffer } from '../room/logBuffer';

describe('createLogBuffer', () => {
  afterEach(() => vi.restoreAllMocks());

  it('keeps the newest entries only, as one line each with the time since start', () => {
    let t = 1_000;
    const buffer = createLogBuffer({ maxEntries: 3, title: 'jukebox debug log', now: () => t });
    for (let i = 1; i <= 5; i++) {
      t += 500;
      buffer.logger('room', `event ${i}`, { i });
    }
    expect(buffer.size()).toBe(3);
    const text = buffer.text();
    expect(text.split('\n')[0]).toMatch(/^jukebox debug log: /);
    expect(text).toContain('entries: 3 (max 3)');
    expect(text).not.toContain('event 2');
    expect(text).toContain('    1.50s [room] event 3 {"i":3}');
    expect(text).toContain('    2.50s [room] event 5 {"i":5}');
  });

  it('masks any IPv4 address left in the entries, but not version numbers in the header', () => {
    vi.stubGlobal('navigator', { userAgent: 'Mozilla/5.0 Chrome/120.0.0.0 Mobile' });
    const buffer = createLogBuffer();
    buffer.log('app', 'candidate', { address: '203.0.113.84', note: 'peer at 198.51.100.7:4433' });
    const text = buffer.text();
    expect(text).not.toContain('203.0.113.84');
    expect(text).not.toContain('198.51.100.7');
    expect(text).toContain('*.*.*.84');
    expect(text).toContain('*.*.*.7:4433');
    expect(text).toContain('Chrome/120.0.0.0');
    vi.unstubAllGlobals();
  });

  it('notifies subscribers, clears, and captures the console until undone', () => {
    const buffer = createLogBuffer();
    const seen = vi.fn();
    const unsubscribe = buffer.subscribe(seen);
    buffer.log('app', 'one');
    expect(seen).toHaveBeenCalledTimes(1);

    const quiet = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const undo = buffer.captureConsole();
    console.warn('relay slow', new Error('boom'));
    expect(quiet).toHaveBeenCalledTimes(1);
    expect(buffer.entries().at(-1)).toMatchObject({ scope: 'console', event: 'warn', data: ['relay slow', { error: 'Error', message: 'boom' }] });
    undo();
    console.warn('after undo');
    expect(buffer.entries().some((entry) => JSON.stringify(entry.data ?? '').includes('after undo'))).toBe(false);

    buffer.clear();
    expect(buffer.size()).toBe(0);
    unsubscribe();
    buffer.log('app', 'two');
    expect(seen).toHaveBeenCalledTimes(3); // one, clear; not two
  });
});
