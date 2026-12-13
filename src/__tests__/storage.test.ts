import { describe, expect, it, vi } from 'vitest';
import { createMemoryStore } from '../room/keyValueStore';
import { createEphemeralIdentity, loadIdentity } from '../room/identity';
import { createRelaySettings, relayUrls, validateRelay } from '../room/relaySettings';
import { createLocalPreferences, createMemoryPreferences, createMemoryRoomStorage, createSessionRoomStorage } from '../room/storage';

function fakeWebStorage() {
  const map = new Map<string, string>();
  return {
    map,
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => void map.set(key, value),
    removeItem: (key: string) => void map.delete(key),
  };
}

describe('injected storage', () => {
  it('the identity lives in any KeyValueStore and is the same after a reload', async () => {
    const store = createMemoryStore();
    const first = await loadIdentity(store);
    expect(await store.keys()).toEqual(['identity']);
    expect((await loadIdentity(store)).memberId).toBe(first.memberId);
    expect((await createEphemeralIdentity()).memberId).not.toBe(first.memberId);
  });

  it('TURN settings: kept under <namespace>.relay, validated before use', () => {
    const local = fakeWebStorage();
    vi.stubGlobal('localStorage', local);
    try {
      const settings = createRelaySettings(createLocalPreferences('my-app'));
      expect(settings.savedRelay()).toBeNull();
      expect(settings.relayServers()).toEqual([]);
      settings.saveRelay({ url: ' turn:relay.example.com:3478, turns:relay.example.com:5349 ', username: 'u', credential: 'p' });
      expect(JSON.parse(local.map.get('my-app.relay')!)).toMatchObject({ url: 'turn:relay.example.com:3478, turns:relay.example.com:5349' });
      expect(settings.relayServers()).toEqual([
        { urls: ['turn:relay.example.com:3478', 'turns:relay.example.com:5349'], username: 'u', credential: 'p' },
      ]);
      local.map.set('my-app.relay', '{not json');
      expect(settings.savedRelay()).toBeNull();
      settings.saveRelay(null);
      expect(local.map.get('my-app.relay')).toBe('null');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('an invalid TURN setting is never handed to the transport', () => {
    const settings = createRelaySettings(createMemoryPreferences());
    settings.saveRelay({ url: 'stun:nope.example.com', username: 'u', credential: 'p' });
    expect(settings.savedRelay()?.url).toBe('stun:nope.example.com');
    expect(settings.relayServers()).toEqual([]);
    expect(validateRelay({ url: 'turn:x', username: '', credential: '' })).toMatch(/username/);
    expect(relayUrls('turn:a turn:b,turn:c')).toEqual(['turn:a', 'turn:b', 'turn:c']);
  });

  it('the room for resume(): sessionStorage by default, or memory', () => {
    const session = fakeWebStorage();
    vi.stubGlobal('sessionStorage', session);
    try {
      const storage = createSessionRoomStorage('my-app.room');
      expect(storage.load()).toBeNull();
      storage.save({ code: 'lunar-otter-4821', envelope: null });
      expect(JSON.parse(session.map.get('my-app.room')!)).toEqual({ code: 'lunar-otter-4821', envelope: null });
      expect(storage.load()).toEqual({ code: 'lunar-otter-4821', envelope: null });
      storage.save(null);
      expect(session.map.has('my-app.room')).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
    const memory = createMemoryRoomStorage();
    memory.save({ code: 'a-b-0001', envelope: null });
    expect(memory.load()).toEqual({ code: 'a-b-0001', envelope: null });
  });
});
