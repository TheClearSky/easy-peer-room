/**
 * Build gate:
 *  1. every file the package manifest points at exists;
 *  2. every entry (ESM and CJS) evaluates in plain Node — no DOM — so a module
 *     that touched `window` / `document` at import time would crash here;
 *  3. importing has NO side effects: no socket, peer connection, timer, fetch
 *     or storage access happens at import time. The jukebox's requirement (a):
 *     nothing connects until `create()` / `join()`. Every such API is replaced
 *     by a recorder before the imports, and any call fails the gate.
 */
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const root = path.resolve(import.meta.dirname, '..');
const manifest = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')) as {
  exports: Record<string, string | Record<string, string>>;
};

let failed = false;
const fail = (message: string) => {
  failed = true;
  console.error(`[check-dist] FAIL ${message}`);
};

// ── recorders for everything that could connect, wait or store ──────────
const calls: string[] = [];
const g = globalThis as Record<string, unknown>;
const record = (name: string) => calls.push(name);
const original = {
  setTimeout: globalThis.setTimeout,
  setInterval: globalThis.setInterval,
  setImmediate: globalThis.setImmediate,
  fetch: globalThis.fetch,
};
const recorderClass = (name: string) =>
  class {
    constructor() {
      record(`new ${name}`);
    }
  };
g.setTimeout = (...args: unknown[]) => (record('setTimeout'), (original.setTimeout as (...a: unknown[]) => unknown)(...args));
g.setInterval = (...args: unknown[]) => (record('setInterval'), (original.setInterval as (...a: unknown[]) => unknown)(...args));
g.setImmediate = (...args: unknown[]) => (record('setImmediate'), (original.setImmediate as (...a: unknown[]) => unknown)(...args));
g.fetch = () => (record('fetch'), Promise.reject(new Error('no fetch at import time')));
g.WebSocket = recorderClass('WebSocket');
g.RTCPeerConnection = recorderClass('RTCPeerConnection');
g.indexedDB = { open: () => (record('indexedDB.open'), {}) };
const storage = (name: string) => ({
  getItem: () => (record(`${name}.getItem`), null),
  setItem: () => record(`${name}.setItem`),
  removeItem: () => record(`${name}.removeItem`),
});
g.localStorage = storage('localStorage');
g.sessionStorage = storage('sessionStorage');

const require = createRequire(import.meta.url);

for (const [subpath, target] of Object.entries(manifest.exports)) {
  const targets = typeof target === 'string' ? { file: target } : target;
  for (const [condition, file] of Object.entries(targets)) {
    if (!existsSync(path.join(root, file))) fail(`${subpath} → ${condition}: ${file} is missing`);
  }
  if (typeof target === 'string') continue;
  if (target.import) {
    const before = calls.length;
    try {
      const module = (await import(pathToFileURL(path.join(root, target.import)).href)) as Record<string, unknown>;
      const names = Object.keys(module);
      if (names.length === 0) fail(`${subpath}: no exports`);
      else console.log(`[check-dist] PASS ${subpath} (ESM) loads (${names.length} exports)`);
    } catch (error) {
      fail(`${subpath}: ESM import failed — ${error instanceof Error ? error.message : String(error)}`);
    }
    const made = calls.slice(before);
    if (made.length > 0) fail(`${subpath} (ESM): side effects at import time: ${made.join(', ')}`);
    else console.log(`[check-dist] PASS ${subpath} (ESM) import has no side effects`);
  }
  if (target.require) {
    const before = calls.length;
    try {
      const module = require(path.join(root, target.require)) as Record<string, unknown>;
      const names = Object.keys(module);
      if (names.length === 0) fail(`${subpath}: no CJS exports`);
      else console.log(`[check-dist] PASS ${subpath} (CJS) loads (${names.length} exports)`);
    } catch (error) {
      fail(`${subpath}: CJS require failed — ${error instanceof Error ? error.message : String(error)}`);
    }
    const made = calls.slice(before);
    if (made.length > 0) fail(`${subpath} (CJS): side effects at import time: ${made.join(', ')}`);
    else console.log(`[check-dist] PASS ${subpath} (CJS) require has no side effects`);
  }
}

// ── the public promises the README makes ─────────────────────────────────
{
  const before = calls.length;
  const core = (await import(pathToFileURL(path.join(root, 'dist/index.js')).href)) as {
    DEFAULT_NOSTR_RELAYS?: readonly string[];
    createPeerRoom?: (options: { name: string }) => { getSnapshot(): { status: { kind: string } } };
  };
  if (!Array.isArray(core.DEFAULT_NOSTR_RELAYS) || !core.DEFAULT_NOSTR_RELAYS.every((url) => url.startsWith('wss://'))) {
    fail('DEFAULT_NOSTR_RELAYS is not an exported list of wss:// URLs');
  } else console.log(`[check-dist] PASS DEFAULT_NOSTR_RELAYS (${core.DEFAULT_NOSTR_RELAYS.length} relays)`);
  // Making a room is not joining one: still nothing may happen.
  const room = core.createPeerRoom?.({ name: 'check' });
  if (room?.getSnapshot().status.kind !== 'idle') fail('createPeerRoom() did not start idle');
  const made = calls.slice(before);
  if (made.length > 0) fail(`createPeerRoom() before create()/join() had side effects: ${made.join(', ')}`);
  else console.log('[check-dist] PASS createPeerRoom() before create()/join() has no side effects');
}

if (failed) process.exit(1);
console.log('[check-dist] OK');
