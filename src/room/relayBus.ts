/**
 * The relay bus (feature D) — a messages-only fallback over public Nostr
 * relays, for peers that have NO direct WebRTC path (phone on cellular ↔
 * IPv4-only PC: the direct connection never forms, so NOTHING rides the data
 * channel). It carries only SMALL signed+encrypted control messages — join,
 * approvals, room state, chat, and share control/sync (play/pause/seek + the
 * clock ping/pong). It MUST NOT carry media, file transfers or font blobs:
 * those need WebRTC/TURN.
 *
 * This module is transport only: it connects to the relays, encrypts each
 * message with a key derived from the room CODE (so a relay only ever sees
 * ciphertext), wraps it in an ephemeral Nostr event signed with a throwaway
 * key (relays require a valid schnorr signature), publishes to every relay,
 * and de-duplicates what comes back across them. AUTHENTICITY of who-sent-what
 * is the session's job: it signs the plaintext with the member's identity key
 * and verifies on receive (see session.ts `wrapBus`/`unwrapBus`).
 *
 * Gotchas baked in (R4 research, measured 2026-10-04):
 *  - strfry rejects ephemeral events whose `created_at` is >60 s old, so a
 *    skewed phone clock would break everything — we stamp with Date.now and,
 *    on RECEIVE, never drop on age.
 *  - relays rate-limit; traffic is tiny (sync ~2/s) and we back off a relay
 *    that answers `rate-limited:`.
 *  - max event size ~64 KiB — callers keep messages small; media never here.
 */
import { schnorr } from '@noble/secp256k1';
import { DEFAULT_NAMESPACE } from './roomCode';

type BusHandlers = {
  onMessage(plaintext: string): void;
  /** A relay socket opened again after a drop (announce yourself now). */
  onReopen?(): void;
};
type Bus = {
  send(plaintext: string): void;
  /** Something suggests that the network changed: ask every relay socket for a sign of life. */
  prove?(): void;
  leave(): Promise<void>;
};
type JoinBus = (roomId: string, code: string, handlers: BusHandlers) => Promise<Bus>;

/**
 * The public Nostr relays used when an app passes none. Measured reliable on
 * 2026-10-04 (7/8 delivered 40/40 in watch-together's relay-fallback test).
 * Frozen: copy it to build your own list.
 */
const DEFAULT_NOSTR_RELAYS: readonly string[] = Object.freeze([
  'wss://nos.lol',
  'wss://purplerelay.com',
  'wss://relay.sigit.io',
  'wss://yabu.me/v2',
  'wss://nostr.data.haus',
  'wss://nostr-01.yakihonne.com',
]);

const encoder = new TextEncoder();
const decoder = new TextDecoder();

async function sha256(bytes: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', bytes as Uint8Array<ArrayBuffer>));
}

function toHex(bytes: Uint8Array): string {
  let out = '';
  for (const byte of bytes) out += byte.toString(16).padStart(2, '0');
  return out;
}

function hexToBytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i += 1) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function toBase64(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function fromBase64(text: string): Uint8Array {
  const binary = atob(text);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) out[i] = binary.charCodeAt(i);
  return out;
}

/** An ephemeral kind (20000–29999) and a topic tag, both from the room id. */
async function topicFor(roomId: string, namespace: string): Promise<{ kind: number; xtag: string }> {
  const digest = await sha256(encoder.encode(`${namespace}-bus-topic:${roomId}`));
  const kind = 20000 + (((digest[0] << 8) | digest[1]) % 10000);
  return { kind, xtag: toHex(digest).slice(0, 32) };
}

async function aesKeyFor(code: string, namespace: string): Promise<CryptoKey> {
  const material = await sha256(encoder.encode(`${namespace}-bus-key:${code}`));
  return crypto.subtle.importKey('raw', material as Uint8Array<ArrayBuffer>, 'AES-GCM', false, ['encrypt', 'decrypt']);
}

async function encrypt(key: CryptoKey, plaintext: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const cipher = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, encoder.encode(plaintext)));
  const out = new Uint8Array(iv.length + cipher.length);
  out.set(iv);
  out.set(cipher, iv.length);
  return toBase64(out);
}

async function decrypt(key: CryptoKey, content: string): Promise<string | null> {
  try {
    const bytes = fromBase64(content);
    const iv = bytes.slice(0, 12);
    const cipher = bytes.slice(12);
    const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, cipher as Uint8Array<ArrayBuffer>);
    return decoder.decode(plain);
  } catch {
    return null; // not ours (different room code) or corrupt
  }
}

type NostrEvent = { id: string; pubkey: string; created_at: number; kind: number; tags: string[][]; content: string; sig: string };

async function makeEvent(sk: Uint8Array, pubkey: string, kind: number, xtag: string, content: string): Promise<NostrEvent> {
  const created_at = Math.floor(Date.now() / 1000);
  const tags = [['x', xtag]];
  const serialized = JSON.stringify([0, pubkey, created_at, kind, tags, content]);
  const id = toHex(await sha256(encoder.encode(serialized)));
  // signAsync (not the sync sign) uses WebCrypto's digest, which the browser
  // always has; the sync path needs a hash configured on @noble.
  const sig = toHex(await schnorr.signAsync(hexToBytes(id), sk));
  return { id, pubkey, created_at, kind, tags, content, sig };
}

/** A socket that hears nothing for this long is presumed dead (every relay
 *  echoes our own 8 s presence back). */
const SILENT_MS = 25_000;
/** How long a relay may take to answer a question (prove). */
const PROOF_MS = 5_000;
/** A socket still connecting after this long is retried. */
const CONNECT_MS = 6_000;

/** One relay socket, with reconnect, a rate-limit backoff, and a liveness
 *  check (a socket can stay "open" for minutes after the network changed). */
function relaySocket(
  url: string,
  subscribe: (ws: WebSocket) => void,
  onEvent: (event: NostrEvent) => void,
  isLeaving: () => boolean,
  onReopen: () => void,
  /** Is any OTHER relay of this bus connected right now? */
  othersUp: () => boolean = () => false,
) {
  let ws: WebSocket | null = null;
  let backoffMs = 1500;
  let rateLimitedUntil = 0;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let openedAt = 0;
  let lastFrameAt = 0;
  let everOpened = false;

  const open = () => {
    if (isLeaving()) return;
    openedAt = Date.now();
    try {
      ws = new WebSocket(url);
    } catch {
      schedule();
      return;
    }
    ws.onopen = () => {
      backoffMs = 1500;
      lastFrameAt = Date.now();
      if (ws) subscribe(ws);
      onReopen(); // (also the first time: what was announced before it was open went nowhere)
      everOpened = true;
    };
    ws.onmessage = (message) => {
      lastFrameAt = Date.now();
      try {
        const data = JSON.parse(String(message.data));
        if (data[0] === 'EVENT' && data[2]) onEvent(data[2] as NostrEvent);
        else if (data[0] === 'OK' && data[2] === false && /rate-limit/i.test(String(data[3]))) rateLimitedUntil = Date.now() + 10_000;
      } catch {
        // ignore malformed relay frames
      }
    };
    const self = ws;
    ws.onclose = () => {
      if (ws !== self) return; // an old socket we already replaced
      ws = null;
      schedule();
    };
    ws.onerror = () => self.close();
  };
  /** Drop the current socket (its close is ignored: `ws` no longer points at it). */
  const drop = () => {
    const old = ws;
    ws = null;
    try {
      old?.close();
    } catch {
      // already closing
    }
  };
  /** Drop the current socket and connect again now, with a fresh backoff:
   *  only for a network change / tab shown, or a socket that went silent. */
  const restart = () => {
    drop();
    clearTimeout(retry);
    retry = undefined;
    backoffMs = 1500;
    open();
  };
  const check = (urgent: boolean) => {
    if (isLeaving()) return;
    const now = Date.now();
    // A relay that never answered this session, while others work, keeps its
    // backoff even on a tab switch / network change: it is likely down.
    const quiet = !everOpened && othersUp();
    if (!ws) {
      if (urgent && !quiet) restart(); // waiting out a backoff: the network just changed, try now
      return;
    }
    if (ws.readyState === WebSocket.CONNECTING && now - openedAt > (urgent ? 1_000 : CONNECT_MS)) {
      // Still not connected: a relay that is down or unreachable from here.
      // A failed attempt like any other: wait out the (growing) backoff, so an
      // unreachable relay is tried ever less often instead of every 10 s.
      // (Each attempt is a console line the browser writes; we can't hide it.)
      if (urgent && !quiet) restart();
      else {
        drop();
        schedule();
      }
    } else if (ws.readyState === WebSocket.OPEN && now - lastFrameAt > (urgent ? 10_000 : SILENT_MS)) restart();
  };
  const schedule = () => {
    if (isLeaving() || retry) return;
    retry = setTimeout(() => {
      retry = undefined;
      open();
    }, backoffMs);
    // A relay that has never answered this session is retried up to every
    // 2 min while others work; one that worked before, or when none works, up to every 8 s.
    backoffMs = Math.min(backoffMs * 2, everOpened || !othersUp() ? 8_000 : 120_000);
  };
  open();

  /** Is this socket alive? Asks the relay (the same subscription again: it answers EOSE) and starts anew without an
   *  answer. Frames that a frozen page finds waiting say nothing about the network now, so they do not count. */
  let proving: ReturnType<typeof setTimeout> | undefined;
  const prove = () => {
    if (proving || isLeaving()) return;
    proving = setTimeout(() => {
      const asked = ws;
      if (isLeaving() || !asked || asked.readyState !== WebSocket.OPEN) return void (proving = undefined);
      subscribe(asked);
      const at = Date.now();
      proving = setTimeout(() => {
        proving = undefined;
        if (!isLeaving() && ws === asked && lastFrameAt < at) restart();
      }, PROOF_MS);
    }, 1000);
  };

  return {
    prove,
    publish(frame: string) {
      if (ws?.readyState === WebSocket.OPEN && Date.now() >= rateLimitedUntil) ws.send(frame);
    },
    isOpen: () => ws?.readyState === WebSocket.OPEN,
    /** Periodic (urgent=false) or after a network change / tab shown (urgent). */
    check,
    close() {
      clearTimeout(proving);
      clearTimeout(retry);
      retry = undefined;
      try {
        ws?.close();
      } catch {
        // already closing
      }
      ws = null;
    },
  };
}

type NostrBusOptions = {
  /** Relay URLs (`wss://…`). Default: `DEFAULT_NOSTR_RELAYS`. */
  relays?: readonly string[];
  /** Keeps apps apart (part of the topic and key derivation). */
  namespace?: string;
};

/** The real bus over public Nostr relays. Nothing connects until a room is joined. */
function createNostrBus(options: NostrBusOptions = {}): JoinBus {
  const relays = options.relays?.length ? [...options.relays] : [...DEFAULT_NOSTR_RELAYS];
  const namespace = options.namespace ?? DEFAULT_NAMESPACE;
  return async (roomId, code, handlers) => {
    const { kind, xtag } = await topicFor(roomId, namespace);
    const key = await aesKeyFor(code, namespace);
    const { secretKey: sk, publicKey } = schnorr.keygen();
    const pubkey = toHex(publicKey); // x-only (32 bytes) already
    const subId = toHex(crypto.getRandomValues(new Uint8Array(8)));
    const seen = new Set<string>();
    let leaving = false;

    const onEvent = (event: NostrEvent) => {
      if (event.kind !== kind || seen.has(event.id)) return;
      seen.add(event.id);
      if (seen.size > 2000) seen.clear(); // bounded
      void decrypt(key, event.content).then((plaintext) => {
        if (plaintext !== null && !leaving) handlers.onMessage(plaintext);
      });
    };
    const subscribe = (ws: WebSocket) => {
      // `since` back a little so a message sent moments before our socket
      // opened is not missed; never an age filter on our own matching.
      ws.send(JSON.stringify(['REQ', subId, { kinds: [kind], '#x': [xtag], since: Math.floor(Date.now() / 1000) - 10 }]));
    };
    let reopenTimer: ReturnType<typeof setTimeout> | undefined;
    const onReopen = () => {
      // Several sockets reopen together after a network change: tell once.
      clearTimeout(reopenTimer);
      reopenTimer = setTimeout(() => handlers.onReopen?.(), 300);
    };
    const sockets: ReturnType<typeof relaySocket>[] = [];
    relays.forEach((url, index) =>
      sockets.push(
        relaySocket(
          url,
          subscribe,
          onEvent,
          () => leaving,
          onReopen,
          () => sockets.some((socket, other) => other !== index && socket.isOpen()),
        ),
      ),
    );
    let lastTick = Date.now();
    const watchdog = setInterval(() => {
      const slept = Date.now() - lastTick > 6_000;
      lastTick = Date.now();
      sockets.forEach((socket) => socket.check(slept));
      if (slept) prove();
    }, 2_000);
    const prove = () => sockets.forEach((socket) => socket.prove());
    const urgent = () => {
      sockets.forEach((socket) => socket.check(true));
      prove();
    };
    const onVisible = () => {
      if (document.visibilityState === 'visible') urgent();
    };
    const connection = typeof navigator === 'undefined' ? undefined : (navigator as Navigator & { connection?: EventTarget }).connection;
    if (typeof window !== 'undefined') {
      window.addEventListener('online', urgent);
      document.addEventListener('visibilitychange', onVisible);
      connection?.addEventListener?.('change', urgent);
    }

    return {
      prove,
      send(plaintext) {
        if (leaving) return;
        void (async () => {
          const event = await makeEvent(sk, pubkey, kind, xtag, await encrypt(key, plaintext));
          const frame = JSON.stringify(['EVENT', event]);
          for (const socket of sockets) socket.publish(frame);
        })();
      },
      async leave() {
        leaving = true;
        clearInterval(watchdog);
        clearTimeout(reopenTimer);
        if (typeof window !== 'undefined') {
          window.removeEventListener('online', urgent);
          document.removeEventListener('visibilitychange', onVisible);
          connection?.removeEventListener?.('change', urgent);
        }
        for (const socket of sockets) socket.close();
      },
    };
  };
}

/**
 * An in-memory bus network for unit tests: buses sharing a room id + code see
 * each other's messages (and their own are echoed back, like real relays, so
 * the session's self-drop is exercised), de-duplicated by message id.
 */
function createMemoryBusNetwork() {
  const buses: { roomId: string; code: string; handlers: BusHandlers; left: boolean; offline: boolean }[] = [];
  const joinBus: JoinBus = async (roomId, code, handlers) => {
    const self = { roomId, code, handlers, left: false, offline: false };
    buses.push(self);
    return {
      send(plaintext) {
        if (self.left || self.offline) return; // offline: the frame is lost, like a real dead socket
        const id = Math.random().toString(36).slice(2);
        const envelope = JSON.stringify([id, plaintext]);
        for (const bus of buses) {
          if (bus.left || bus.offline || bus.roomId !== roomId || bus.code !== code) continue;
          queueMicrotask(() => {
            if (!bus.left) bus.handlers.onMessage(JSON.parse(envelope)[1] as string);
          });
        }
      },
      async leave() {
        self.left = true;
      },
    };
  };
  /** Simulations: the most recently joined bus at `index` (join order) goes
   *  offline (sends and receives are lost) or comes back (and "reopens"). */
  const setOffline = (index: number, offline: boolean) => {
    const bus = buses[index];
    if (!bus) throw new Error(`no bus ${index}`);
    const was = bus.offline;
    bus.offline = offline;
    if (was && !offline) queueMicrotask(() => bus.handlers.onReopen?.());
  };
  return { joinBus, setOffline, count: () => buses.length };
}

export { createMemoryBusNetwork, createNostrBus, DEFAULT_NOSTR_RELAYS };
export type { Bus, BusHandlers, JoinBus, NostrBusOptions };
