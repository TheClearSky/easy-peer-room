/**
 * Rescued direct links (src/directlink) dressed up as a room transport, so the
 * session, sharing and transfers use them exactly like Trystero peers:
 *
 *   TransportRoom  send / on / onPeerJoin / onPeerLeave / peers / closePeer / leave
 *   media          getPeers / addStream / removeStream / replaceTrack / onPeerStream
 *
 * Each adopted link is one RTCPeerConnection + its open `wt-link` channel. On
 * the channel, JSON frames: hs (the session's handshake, same as Trystero's),
 * m (an action message), sdp/ice (renegotiation for media — "perfect
 * negotiation"), meta (stream metadata), part (chunks of a big frame).
 * The link's DTLS fingerprint travelled over the signed relay bus, so the
 * handshake runs over an already-authenticated pipe.
 */
import type { JsonValue } from '@trystero-p2p/core';
import type { HandshakeSend, TransportCallbacks, TransportRoom } from './transport';

type MediaRoom = {
  getPeers(): Record<string, RTCPeerConnection>;
  addStream(stream: MediaStream, options?: { target?: string | string[] | null; metadata?: JsonValue }): Promise<void>[];
  removeStream(stream: MediaStream, options?: { target?: string | string[] | null }): void;
  replaceTrack(oldTrack: MediaStreamTrack, newTrack: MediaStreamTrack): Promise<void>[];
  onPeerStream: ((stream: MediaStream, peerId: string, metadata?: JsonValue) => void) | null;
};

type LinkRoom = TransportRoom & {
  readonly media: MediaRoom;
  /** Take over a connected link; resolves with its peer id once admitted (or rejects). */
  adopt(link: { pc: RTCPeerConnection; channel: RTCDataChannel; initiator: boolean; drainEarly?: () => unknown[] }): Promise<string>;
};

type Frame =
  | { k: 'hs'; d: JsonValue }
  | { k: 'm'; a: string; d: JsonValue }
  | { k: 'sdp'; d: RTCSessionDescriptionInit }
  | { k: 'ice'; d: RTCIceCandidateInit }
  | { k: 'meta'; s: string; d: JsonValue | null }
  | { k: 'part'; id: string; i: number; n: number; s: string }
  /** First frame each way: the sender's room selfId (peer ids become `link:<selfId>`). */
  | { k: 'id'; s: string };

/** Data channel messages above this are split (Chrome's limit is 256 KiB; stay well under). */
const CHUNK = 60_000;

type Link = {
  peerId: string;
  pc: RTCPeerConnection;
  channel: RTCDataChannel;
  active: boolean;
  senders: Map<string, RTCRtpSender[]>;
  metaByStream: Map<string, JsonValue | null>;
  emittedStreams: Set<string>;
  send(frame: Frame): void;
  close(): void;
};

let counter = 0;
const newId = () => `${Date.now().toString(36)}${(counter++).toString(36)}${Math.random().toString(36).slice(2, 6)}`;

function createLinkRoom(options: {
  selfId: string;
  callbacks: TransportCallbacks;
  handshakeTimeoutMs: number;
  log?: (event: string, data?: Record<string, unknown>) => void;
}): LinkRoom {
  const log = options.log ?? (() => {});
  const links = new Map<string, Link>();
  const handlers = new Map<string, (data: unknown, peerId: string) => void>();
  const joins: ((peerId: string) => void)[] = [];
  const leaves: ((peerId: string) => void)[] = [];
  let onPeerStream: MediaRoom['onPeerStream'] = null;

  const targetsOf = (target: string | string[] | null | undefined): Link[] => {
    const all = [...links.values()].filter((link) => link.active);
    if (target === undefined || target === null) return all;
    const wanted = new Set(([] as string[]).concat(target));
    return all.filter((link) => wanted.has(link.peerId));
  };

  const adopt: LinkRoom['adopt'] = ({ pc, channel, initiator, drainEarly }) => {
    // Until their id frame arrives; then `link:<their selfId>` — the same name
    // they use for themselves in signed handshake proofs.
    let peerId = `link:pending-${newId()}`;
    let resolveTheirId!: (id: string) => void;
    const theirId = new Promise<string>((resolve) => (resolveTheirId = resolve));
    const early: (() => void)[] = [];
    const hsQueue: JsonValue[] = [];
    const hsWaiters: ((value: { data: unknown }) => void)[] = [];
    const parts = new Map<string, string[]>();
    let makingOffer = false;
    let ignoreOffer = false;
    const polite = !initiator;

    const sendRaw = (text: string) => {
      if (channel.readyState !== 'open') return;
      if (text.length <= CHUNK) {
        channel.send(text);
        return;
      }
      const id = newId();
      const n = Math.ceil(text.length / CHUNK);
      for (let i = 0; i < n; i += 1) channel.send(JSON.stringify({ k: 'part', id, i, n, s: text.slice(i * CHUNK, (i + 1) * CHUNK) }));
    };

    const link: Link = {
      peerId,
      pc,
      channel,
      active: false,
      senders: new Map(),
      metaByStream: new Map(),
      emittedStreams: new Set(),
      send: (frame) => sendRaw(JSON.stringify(frame)),
      close: () => {
        channel.close();
        pc.close();
      },
    };
    let gone = false;
    const drop = (why: string) => {
      if (gone) return;
      gone = true;
      if (links.get(peerId) === link) links.delete(peerId);
      log('link closed', { peerId, why, wasActive: link.active });
      if (link.active) leaves.forEach((handler) => handler(peerId));
      link.active = false;
      try {
        link.close();
      } catch {
        // already closed
      }
    };
    channel.addEventListener('close', () => drop('channel closed'));
    pc.addEventListener('connectionstatechange', () => {
      if (pc.connectionState === 'failed' || pc.connectionState === 'closed') drop(`connection ${pc.connectionState}`);
    });

    // ── renegotiation for media (perfect negotiation over the link) ──
    pc.addEventListener('negotiationneeded', () => {
      void (async () => {
        try {
          makingOffer = true;
          await pc.setLocalDescription();
          if (pc.localDescription) link.send({ k: 'sdp', d: pc.localDescription.toJSON() as RTCSessionDescriptionInit });
        } catch (error) {
          log('renegotiate failed', { peerId, error: String(error) });
        } finally {
          makingOffer = false;
        }
      })();
    });
    pc.addEventListener('icecandidate', (event) => {
      if (event.candidate) link.send({ k: 'ice', d: event.candidate.toJSON() });
    });
    pc.addEventListener('track', (event) => {
      const stream = event.streams[0];
      // Keyed per track: a stream sent again (a viewer re-subscribed) keeps
      // its id but arrives with new tracks, and must reach the viewer again.
      const key = `${stream?.id}:${event.track.id}`;
      if (!stream || link.emittedStreams.has(key)) return;
      link.emittedStreams.add(key);
      onPeerStream?.(stream, peerId, link.metaByStream.get(stream.id) ?? undefined);
    });

    const onFrame = async (frame: Frame) => {
      switch (frame.k) {
        case 'id':
          resolveTheirId(String(frame.s));
          return;
        case 'hs': {
          const waiter = hsWaiters.shift();
          if (waiter) waiter({ data: frame.d });
          else hsQueue.push(frame.d);
          return;
        }
        case 'm':
          if (link.active) handlers.get(frame.a)?.(frame.d, peerId);
          else if (early.length < 64) early.push(() => handlers.get(frame.a)?.(frame.d, peerId));
          return;
        case 'meta':
          link.metaByStream.set(frame.s, frame.d);
          return;
        case 'sdp': {
          const description = frame.d;
          const collision = description.type === 'offer' && (makingOffer || pc.signalingState !== 'stable');
          ignoreOffer = !polite && collision;
          if (ignoreOffer) return;
          await pc.setRemoteDescription(description);
          if (description.type === 'offer') {
            await pc.setLocalDescription();
            if (pc.localDescription) link.send({ k: 'sdp', d: pc.localDescription.toJSON() as RTCSessionDescriptionInit });
          }
          return;
        }
        case 'ice':
          try {
            await pc.addIceCandidate(frame.d);
          } catch (error) {
            if (!ignoreOffer) log('ice add failed', { peerId, error: String(error) });
          }
          return;
        case 'part': {
          const list = parts.get(frame.id) ?? [];
          list[frame.i] = frame.s;
          parts.set(frame.id, list);
          if (list.filter((s) => s !== undefined).length === frame.n) {
            parts.delete(frame.id);
            await onFrame(JSON.parse(list.join('')) as Frame);
          }
          return;
        }
      }
    };
    const onData = (data: unknown) => {
      if (typeof data !== 'string') return;
      let frame: Frame;
      try {
        frame = JSON.parse(data) as Frame;
      } catch {
        return;
      }
      void onFrame(frame).catch((error: unknown) => log('frame failed', { peerId, kind: frame.k, error: String(error) }));
    };
    channel.addEventListener('message', (event) => onData(event.data));
    // Same tick as attaching: whatever arrived before we listened, in order.
    for (const data of drainEarly?.() ?? []) onData(data);

    // ── the session's own handshake (admission), over the link ──
    const send: HandshakeSend = async (data) => link.send({ k: 'hs', d: data });
    const receive = () =>
      new Promise<{ data: unknown }>((resolve) => {
        if (hsQueue.length > 0) resolve({ data: hsQueue.shift() });
        else hsWaiters.push(resolve);
      });
    link.send({ k: 'id', s: options.selfId });
    return new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => {
        drop('handshake timeout');
        reject(new Error('handshake timeout'));
      }, options.handshakeTimeoutMs);
      void theirId
        .then((id) => {
          peerId = `link:${id}`;
          link.peerId = peerId;
          const stale = links.get(peerId);
          if (stale && stale !== link) {
            stale.active = false; // replaced, not left: no leave event
            stale.close();
          }
          links.set(peerId, link);
          return options.callbacks.onPeerHandshake(peerId, send, receive, initiator, `link:${options.selfId}`);
        })
        .then(() => {
          clearTimeout(timer);
          if (gone) return reject(new Error('link closed during handshake'));
          link.active = true;
          log('link admitted', { peerId });
          joins.forEach((handler) => handler(peerId));
          for (const deliver of early.splice(0)) deliver();
          resolve(peerId);
        })
        .catch((error: unknown) => {
          clearTimeout(timer);
          options.callbacks.onJoinError?.({ peerId, error: String(error) });
          drop('handshake refused');
          reject(error instanceof Error ? error : new Error(String(error)));
        });
    });
  };

  const media: MediaRoom = {
    getPeers: () => Object.fromEntries(targetsOf(undefined).map((link) => [link.peerId, link.pc])),
    addStream(stream, opts = {}) {
      return targetsOf(opts.target).map(async (link) => {
        link.send({ k: 'meta', s: stream.id, d: opts.metadata ?? null });
        const senders = stream.getTracks().map((track) => link.pc.addTrack(track, stream));
        link.senders.set(stream.id, senders);
      });
    },
    removeStream(stream, opts = {}) {
      for (const link of targetsOf(opts.target)) {
        for (const sender of link.senders.get(stream.id) ?? []) {
          try {
            link.pc.removeTrack(sender);
          } catch {
            // connection already closed
          }
        }
        link.senders.delete(stream.id);
      }
    },
    replaceTrack(oldTrack, newTrack) {
      const out: Promise<void>[] = [];
      for (const link of links.values()) {
        for (const sender of link.pc.getSenders()) if (sender.track === oldTrack) out.push(sender.replaceTrack(newTrack));
      }
      return out;
    },
    get onPeerStream() {
      return onPeerStream;
    },
    set onPeerStream(handler) {
      onPeerStream = handler;
    },
  };

  return {
    selfId: options.selfId,
    async send(action, data, target) {
      for (const link of targetsOf(target)) link.send({ k: 'm', a: action, d: data });
    },
    on: (action, handler) => {
      handlers.set(action, handler);
    },
    onPeerJoin: (handler) => joins.push(handler),
    onPeerLeave: (handler) => leaves.push(handler),
    peers: () => targetsOf(undefined).map((link) => link.peerId),
    closePeer: (peerId) => links.get(peerId)?.close(),
    async leave() {
      for (const link of [...links.values()]) link.close();
    },
    media,
    adopt,
  };
}

export { createLinkRoom };
export type { LinkRoom, MediaRoom };
