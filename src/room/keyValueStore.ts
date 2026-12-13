/**
 * The storage the identity needs: async get / set / delete by string key,
 * holding structured-cloneable values. The signing key is a NON-EXTRACTABLE
 * CryptoKey, which only IndexedDB can keep across reloads (localStorage holds
 * strings only), so the default store is IndexedDB.
 *
 * Adapted from @theclearsky/easy-folder-management-ui's `keyValueStore.ts`
 * (same author, MIT). The IndexedDB layout is the same (database `<name>`,
 * version 1, object store `kv`), so an identity stored by an app that used
 * that package's store reads unchanged through this one.
 */

interface KeyValueStore {
  /** The database name of a persistent store; absent for one in memory. */
  readonly name?: string;
  get<T = unknown>(key: string): Promise<T | undefined>;
  set(key: string, value: unknown): Promise<void>;
  delete(key: string): Promise<void>;
  keys(): Promise<string[]>;
}

const STORE_NAME = 'kv';

function requestToPromise<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('IndexedDB request failed'));
  });
}

/** An IndexedDB-backed store. The database opens on first use, not here. */
function createIndexedDbStore(databaseName: string): KeyValueStore {
  let opening: Promise<IDBDatabase> | undefined;
  const open = () => {
    opening ??= new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(databaseName, 1);
      request.onupgradeneeded = () => {
        if (!request.result.objectStoreNames.contains(STORE_NAME)) request.result.createObjectStore(STORE_NAME);
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => {
        opening = undefined; // allow a retry after a transient failure
        reject(request.error ?? new Error(`Could not open the database ${databaseName}`));
      };
      request.onblocked = () => reject(new Error(`The database ${databaseName} is blocked by another tab`));
    });
    return opening;
  };
  const run = async <T>(mode: IDBTransactionMode, work: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> => {
    const database = await open();
    const transaction = database.transaction(STORE_NAME, mode);
    // Listen BEFORE issuing the request, so completion is never missed, and
    // resolve a write only once it is durable.
    const committed = new Promise<void>((resolve, reject) => {
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error);
      transaction.onabort = () => reject(transaction.error ?? new Error('IndexedDB write was aborted'));
    });
    const result = await requestToPromise(work(transaction.objectStore(STORE_NAME)));
    await committed;
    return result;
  };
  return {
    name: databaseName,
    get: <T>(key: string) => run('readonly', (store) => store.get(key)) as Promise<T | undefined>,
    set: async (key, value) => {
      await run('readwrite', (store) => store.put(value, key));
    },
    delete: async (key) => {
      await run('readwrite', (store) => store.delete(key));
    },
    keys: async () => (await run('readonly', (store) => store.getAllKeys())).map(String),
  };
}

/** Same contract, held in a Map: tests, and private windows without IndexedDB. */
function createMemoryStore(): KeyValueStore {
  const map = new Map<string, unknown>();
  return {
    get: async <T>(key: string) => map.get(key) as T | undefined,
    set: async (key, value) => {
      map.set(key, value);
    },
    delete: async (key) => {
      map.delete(key);
    },
    keys: async () => [...map.keys()],
  };
}

export { createIndexedDbStore, createMemoryStore };
export type { KeyValueStore };
