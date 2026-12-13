/**
 * Where the room and the TURN settings are kept — interfaces with browser
 * defaults, so an app (or a test) can put them anywhere.
 *
 *   RoomStorage        the current room, so a reload rejoins it
 *                      (default: sessionStorage, per browser tab)
 *   PreferenceStore    small JSON preferences such as the TURN server
 *                      (default: localStorage under `<namespace>.<key>`)
 *
 * Every access is guarded: storage can be refused (private windows, blocked
 * site data), and a value that fails to persist never breaks the room.
 */
import type { StoredRoom } from './session';

type RoomStorage = { load(): StoredRoom | null; save(room: StoredRoom | null): void };

type PreferenceStore = {
  /** The stored value, or `undefined` when there is none (or it is unreadable). */
  read(key: string): unknown;
  write(key: string, value: unknown): void;
};

/** The room in `sessionStorage[key]` (one per browser tab). Lazy: nothing is touched until used. */
function createSessionRoomStorage(key: string): RoomStorage {
  return {
    load() {
      try {
        const raw = sessionStorage.getItem(key);
        return raw ? (JSON.parse(raw) as StoredRoom) : null;
      } catch {
        return null;
      }
    },
    save(room) {
      try {
        if (room) sessionStorage.setItem(key, JSON.stringify(room));
        else sessionStorage.removeItem(key);
      } catch {
        // Not persisted; the room still works for this page.
      }
    },
  };
}

function createMemoryRoomStorage(): RoomStorage {
  let stored: StoredRoom | null = null;
  return {
    load: () => (stored ? structuredClone(stored) : null),
    save(room) {
      stored = room ? structuredClone(room) : null;
    },
  };
}

/** JSON values in `localStorage['<namespace>.<key>']`. */
function createLocalPreferences(namespace: string): PreferenceStore {
  return {
    read(key) {
      try {
        const raw = localStorage.getItem(`${namespace}.${key}`);
        return raw === null ? undefined : (JSON.parse(raw) as unknown);
      } catch {
        return undefined;
      }
    },
    write(key, value) {
      try {
        localStorage.setItem(`${namespace}.${key}`, JSON.stringify(value));
      } catch {
        // Not persisted; the session keeps working.
      }
    },
  };
}

function createMemoryPreferences(): PreferenceStore {
  const map = new Map<string, string>();
  return {
    read: (key) => {
      const raw = map.get(key);
      return raw === undefined ? undefined : (JSON.parse(raw) as unknown);
    },
    write: (key, value) => {
      map.set(key, JSON.stringify(value));
    },
  };
}

export { createLocalPreferences, createMemoryPreferences, createMemoryRoomStorage, createSessionRoomStorage };
export type { PreferenceStore, RoomStorage };
