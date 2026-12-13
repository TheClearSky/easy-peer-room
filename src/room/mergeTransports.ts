/**
 * Two room transports as one: messages and media go to whichever transport
 * owns the target peer (or both for a broadcast), events come from both.
 * Used to put rescued direct links (linkRoom) beside Trystero without the
 * session, sharing or transfers knowing there are two.
 */
import type { JsonValue } from '@trystero-p2p/core';
import type { MediaRoom } from './linkRoom';
import type { TransportRoom } from './transport';

type Target = string | string[] | null | undefined;

function split(target: Target, ownsSecond: (peerId: string) => boolean): { first: Target; second: Target } | null {
  if (target === undefined || target === null) return null;
  const ids = ([] as string[]).concat(target);
  return { first: ids.filter((id) => !ownsSecond(id)), second: ids.filter(ownsSecond) };
}

function mergeMedia(first: MediaRoom | null, second: MediaRoom | null, ownsSecond: (peerId: string) => boolean): MediaRoom | null {
  if (!first) return second;
  if (!second) return first;
  let handler: MediaRoom['onPeerStream'] = null;
  return {
    getPeers: () => ({ ...first.getPeers(), ...second.getPeers() }),
    addStream(stream, options = {}) {
      const parts = split(options.target, ownsSecond);
      if (!parts) return [...first.addStream(stream, options), ...second.addStream(stream, options)];
      const a = parts.first as string[];
      const b = parts.second as string[];
      return [
        ...(a.length ? first.addStream(stream, { ...options, target: a }) : []),
        ...(b.length ? second.addStream(stream, { ...options, target: b }) : []),
      ];
    },
    removeStream(stream, options = {}) {
      const parts = split(options.target, ownsSecond);
      if (!parts) {
        first.removeStream(stream, options);
        second.removeStream(stream, options);
        return;
      }
      if ((parts.first as string[]).length) first.removeStream(stream, { target: parts.first });
      if ((parts.second as string[]).length) second.removeStream(stream, { target: parts.second });
    },
    replaceTrack: (oldTrack, newTrack) => [...first.replaceTrack(oldTrack, newTrack), ...second.replaceTrack(oldTrack, newTrack)],
    get onPeerStream() {
      return handler;
    },
    set onPeerStream(next) {
      handler = next;
      first.onPeerStream = next;
      second.onPeerStream = next;
    },
  };
}

function mergeTransports(first: TransportRoom, second: TransportRoom): TransportRoom {
  const ownsSecond = (peerId: string) => second.peers().includes(peerId);
  return {
    selfId: first.selfId,
    async send(action: string, data: JsonValue, target?: string | string[]) {
      const parts = split(target, ownsSecond);
      if (!parts) {
        await Promise.all([first.send(action, data), second.send(action, data)]);
        return;
      }
      const a = parts.first as string[];
      const b = parts.second as string[];
      await Promise.all([a.length ? first.send(action, data, a) : null, b.length ? second.send(action, data, b) : null]);
    },
    on(action, handler) {
      first.on(action, handler);
      second.on(action, handler);
    },
    onPeerJoin(handler) {
      first.onPeerJoin(handler);
      second.onPeerJoin(handler);
    },
    onPeerLeave(handler) {
      first.onPeerLeave(handler);
      second.onPeerLeave(handler);
    },
    peers: () => [...first.peers(), ...second.peers()],
    closePeer: (peerId) => (ownsSecond(peerId) ? second.closePeer(peerId) : first.closePeer(peerId)),
    async leave() {
      await Promise.all([first.leave(), second.leave()]);
    },
    media: mergeMedia(first.media as MediaRoom | null, second.media as MediaRoom | null, ownsSecond),
  };
}

export { mergeTransports };
