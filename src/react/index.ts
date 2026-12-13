// React bindings: every room speaks `subscribe` / `getSnapshot`, so a hook is
// `useSyncExternalStore` plus a stable instance.
import { useState, useSyncExternalStore } from 'react';
import { createPeerRoom } from '../room/peerRoom';
import type { PeerRoom, PeerRoomOptions } from '../room/peerRoom';
import type { RoomSnapshot } from '../room/session';

type SnapshotSource = { subscribe(listener: () => void): () => void; getSnapshot(): RoomSnapshot };

const noopSubscribe = () => () => {};
const nothing = () => null;

/** A room's snapshot (a `PeerRoom` or a `RoomSession`); null while there is no room. */
function useRoomSnapshot(room: SnapshotSource | null | undefined): RoomSnapshot | null {
  return useSyncExternalStore(room?.subscribe ?? noopSubscribe, room?.getSnapshot ?? nothing, room?.getSnapshot ?? nothing);
}

/**
 * Create a PeerRoom ONCE for the component's lifetime and follow its
 * snapshot. Nothing connects until you call `room.create()` / `room.join()`
 * / `room.resume()`.
 *
 * The room is made with `useState(() => …)`, never `useMemo` (React may
 * discard a memo). It is NOT left on unmount: StrictMode's rehearsal unmount
 * would tear down a room that is then used again. Call `room.leave()`
 * yourself when the user leaves.
 */
function usePeerRoom(options: PeerRoomOptions | (() => PeerRoom)): { room: PeerRoom; snapshot: RoomSnapshot } {
  const [room] = useState(() => (typeof options === 'function' ? options() : createPeerRoom(options)));
  const snapshot = useSyncExternalStore(room.subscribe, room.getSnapshot, room.getSnapshot);
  return { room, snapshot };
}

export { usePeerRoom, useRoomSnapshot };
