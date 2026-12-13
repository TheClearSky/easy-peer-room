/**
 * Room codes: the short `adj-noun-NNNN` codes behave exactly as before (same
 * normalisation, same room ids), and every code `create(code)` accepts — a
 * `crypto.randomUUID()` included — is accepted by `parseRoomInput`,
 * `normalizeRoomCode` and `join()`.
 */
import { describe, expect, it } from 'vitest';
import { createEphemeralIdentity } from '../room/identity';
import { isRoomCode, newRoomCode, normalizeRoomCode, parseRoomInput, transportPassword, transportRoomId } from '../room/roomCode';
import { RoomSession } from '../room/session';
import { createMemoryNetwork } from '../room/transport';
import { until } from './helpers/simulation';

const UUID = '3b241101-e2bb-4255-8caf-4136c566a962';

describe('short codes (unchanged)', () => {
  it('normalises what people type, as before', () => {
    expect(normalizeRoomCode('lunar-otter-4821')).toBe('lunar-otter-4821');
    expect(normalizeRoomCode('  Lunar Otter 4821 ')).toBe('lunar-otter-4821');
    expect(normalizeRoomCode('LUNAR_OTTER_4821')).toBe('lunar-otter-4821');
    expect(normalizeRoomCode('https://example.com/app/#/room/lunar-otter-4821')).toBe('lunar-otter-4821');
    expect(normalizeRoomCode('https://example.com/app/#/room/Lunar%20Otter%204821')).toBe('lunar-otter-4821');
  });

  it('still refuses what is not a code, typos included', () => {
    for (const input of ['', 'hello', 'lunar-otter-48', 'lunar-otter-48211', 'Lunar-Otter-48211', 'lunar otter', '#/room/', '%E0%A4%A']) {
      expect(parseRoomInput(input), input).toBeNull();
    }
  });

  it('derives byte-identical room ids and passwords (old and new clients meet)', async () => {
    expect(await transportRoomId('lunar-otter-4821', 'watch-together')).toBe('d8bfcd502db50f94dafe839d203f0018');
    expect(await transportRoomId('lunar-otter-4821')).toBe('fed0f12b33429251edca7f06b0d1bc03');
    expect(transportPassword('lunar-otter-4821', 'watch-together')).toBe('watch-together-code:lunar-otter-4821');
  });
});

describe('long codes', () => {
  it('accepts a UUID exactly as written, bare or in a link', () => {
    expect(parseRoomInput(UUID)).toBe(UUID);
    expect(normalizeRoomCode(` ${UUID} `)).toBe(UUID);
    expect(parseRoomInput(`https://example.com/jukebox/#/listen/${UUID}`)).toBe(UUID);
    expect(parseRoomInput(`https://example.com/#/room/${UUID}?from=share`)).toBe(UUID);
    expect(parseRoomInput(`#/any/thing/${UUID}/`)).toBe(UUID);
    // Case is kept: the room id comes from the exact string.
    expect(parseRoomInput(UUID.toUpperCase())).toBe(UUID.toUpperCase());
    expect(parseRoomInput('Ab3_x-9.~Qw7RtY2Zp')).toBe('Ab3_x-9.~Qw7RtY2Zp');
  });

  it('refuses strings that are too short, too long or not URL-safe', () => {
    expect(isRoomCode('abc123')).toBe(false);
    expect(isRoomCode('a'.repeat(129))).toBe(false);
    expect(isRoomCode('has spaces in it 1234')).toBe(false);
    expect(isRoomCode('slash/inside/the/code1')).toBe(false);
  });

  it('every code create() accepts round-trips unchanged', () => {
    const codes = [...Array.from({ length: 300 }, () => newRoomCode()), ...Array.from({ length: 100 }, () => crypto.randomUUID())];
    for (const code of codes) {
      expect(isRoomCode(code), code).toBe(true);
      expect(parseRoomInput(code), code).toBe(code);
      expect(parseRoomInput(`https://example.com/#/room/${code}`), code).toBe(code);
    }
  });

  it('create() refuses a non-code; join() takes a pasted link to a UUID room and meets it', async () => {
    const net = createMemoryNetwork();
    const host = new RoomSession({ identity: await createEphemeralIdentity(), join: net.join, name: 'Deepak', handshakeTimeoutMs: 2000 });
    const guest = new RoomSession({ identity: await createEphemeralIdentity(), join: net.join, name: 'Asha', handshakeTimeoutMs: 2000 });
    await expect(host.create('not a code')).rejects.toThrow(/not a room code/);
    await expect(guest.join('hello')).rejects.toThrow(/not a room code/);
    expect(host.getSnapshot().status.kind).toBe('idle');
    const code = await host.create(crypto.randomUUID());
    await guest.join(`https://example.com/jukebox/#/listen/${code}`);
    expect(guest.getSnapshot().code).toBe(code);
    await until(() => host.getSnapshot().requests.length === 1, 'the knock arrives', 6000);
    await host.approve(guest.me);
    await until(() => guest.getSnapshot().status.kind === 'in-room', 'guest in', 6000);
    await host.leave();
    await guest.leave();
  }, 20000);
});
