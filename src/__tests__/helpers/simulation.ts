/**
 * Mocked media + network helpers for the resilience simulations: a fake
 * capturable <video>, fake MediaStreams, and a "media wire" that delivers a
 * sharer's addStream to the viewer's onPeerStream the way WebRTC would.
 */
import { vi } from 'vitest';

type FakeTrack = {
  kind: string;
  id: string;
  readyState: 'live' | 'ended';
  contentHint: string;
  stop(): void;
  addEventListener(name: string, fn: () => void): void;
};
let trackCount = 0;

function fakeTrack(kind: string): FakeTrack {
  trackCount += 1;
  const listeners: (() => void)[] = [];
  const track: FakeTrack = {
    kind,
    id: `${kind}-${trackCount}`,
    readyState: 'live',
    contentHint: '',
    stop() {
      if (track.readyState === 'ended') return;
      track.readyState = 'ended';
      listeners.forEach((fn) => fn());
    },
    addEventListener(name, fn) {
      if (name === 'ended') listeners.push(fn);
    },
  };
  return track;
}

class FakeMediaStream {
  static count = 0;
  id: string;
  tracks: FakeTrack[];
  constructor(tracks: FakeTrack[] = []) {
    FakeMediaStream.count += 1;
    this.id = `stream-${FakeMediaStream.count}`;
    this.tracks = [...tracks];
  }
  getTracks() {
    return [...this.tracks];
  }
  getVideoTracks() {
    return this.tracks.filter((t) => t.kind === 'video');
  }
  addTrack(track: FakeTrack) {
    this.tracks.push(track);
  }
  removeTrack(track: FakeTrack) {
    this.tracks = this.tracks.filter((t) => t !== track);
  }
}

function installMediaFakes() {
  vi.stubGlobal('MediaStream', FakeMediaStream);
}

async function until(check: () => boolean, label: string, ms = 4000) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error(`timed out waiting for: ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** A capturable video that behaves like Chrome's on 'ended' (captured tracks stop). */
function capturableVideo(start = 30) {
  const listeners = new Map<string, Set<() => void>>();
  const captured: FakeTrack[] = [];
  const video = {
    paused: false,
    ended: false,
    currentTime: start,
    playbackRate: 1,
    readyState: 4,
    duration: 1420,
    videoHeight: 720,
    addEventListener(name: string, listener: () => void) {
      if (!listeners.has(name)) listeners.set(name, new Set());
      listeners.get(name)!.add(listener);
    },
    removeEventListener(name: string, listener: () => void) {
      listeners.get(name)?.delete(listener);
    },
    fire(name: string) {
      if (name === 'ended') captured.forEach((t) => t.stop());
      listeners.get(name)?.forEach((listener) => listener());
    },
    captureStream() {
      const track = fakeTrack('video');
      captured.push(track);
      return new FakeMediaStream([track]);
    },
    async play() {
      video.paused = false;
      video.fire('play');
    },
    pause() {
      video.paused = true;
      video.fire('pause');
    },
  };
  return video;
}

/**
 * WebRTC media between any objects with a `media` getter (watch-together's
 * ShareController), keyed by each side's transport selfId:
 * sharer.addStream(stream, {target}) → the target's onPeerStream.
 * Install BEFORE the session opens a room (attach reads it). The room's own
 * media is simulated by `createMemoryNetwork({ media: true })`.
 */
function createMediaWire() {
  const byPeer = new Map<string, { onPeerStream: ((stream: unknown, peerId: string, metadata?: unknown) => void) | null }>();
  const log = { added: [] as { from: string; to: string; stream: FakeMediaStream }[], removed: 0 };
  const install = (controller: object, selfId: () => string | undefined) => {
    const media = {
      onPeerStream: null as ((stream: unknown, peerId: string, metadata?: unknown) => void) | null,
      addStream(stream: FakeMediaStream, options: { target: string; metadata?: unknown }) {
        const from = selfId() ?? '?';
        log.added.push({ from, to: options.target, stream });
        queueMicrotask(() => byPeer.get(options.target)?.onPeerStream?.(stream, from, options.metadata));
        return [Promise.resolve()];
      },
      removeStream() {
        log.removed += 1;
      },
      replaceTrack() {
        return [Promise.resolve()];
      },
      getPeers: () => ({}),
    };
    Object.defineProperty(controller, 'media', { get: () => media });
    return {
      register: () => {
        const id = selfId();
        if (id) byPeer.set(id, media);
      },
    };
  };
  return { install, log };
}

export { capturableVideo, createMediaWire, fakeTrack, FakeMediaStream, installMediaFakes, sleep, until };
export type { FakeTrack };
