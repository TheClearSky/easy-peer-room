/**
 * Typed message channels on a room: one name, one schema, many listeners.
 *
 *   const chat = createChannel(room, 'chat', z.object({ text: z.string() }));
 *   chat.on((message, from) => console.log(from.name, message.text));
 *   chat.send({ text: 'hi' });              // everyone in the room
 *   chat.send({ text: 'psst' }, memberId);  // one member (or a list)
 *
 * Every message is validated on arrival (a peer is someone else's browser
 * running who-knows-what) and, when sending, before it leaves (a bug of ours
 * fails loudly here instead of silently at the other end). The schema is
 * anything with zod's `safeParse` shape.
 *
 * Delivery: messages ride the room's composite transport. A BROADCAST goes
 * over every direct WebRTC path AND the encrypted relay bus; each copy carries
 * an id and is handled once, whichever lands first — so a direct path that
 * died silently loses nothing. A message TO MEMBERS goes over their live
 * direct path, or over the relay bus when they have none (or theirs went
 * quiet: no sign of life for 6 s). Over a direct path delivery is reliable
 * and ordered; over the relays it is best effort (a relay can drop or reorder
 * a message), so make messages idempotent or carry a sequence number.
 * Messages should be small (the relays cap an event at ~64 KiB).
 */
import type { JsonValue } from '@trystero-p2p/core';
import type { RoomEvents } from './session';
import type { TransportRoom } from './transport';

/** Anything with zod's `safeParse` (zod 3 or 4, valibot adapters, …). */
type MessageSchema<T> = {
  safeParse(data: unknown): { success: true; data: T } | { success: false; error?: unknown };
};

/** Who sent a message, as the room's handshake proved it. */
type MessageMeta = {
  memberId: string;
  /** The connection it came over (`bus:<memberId>` for the relays). */
  peerId: string;
  /** Display name, from the room. */
  name: string;
  /** True when it came over the relay bus (no direct path, or a lost one). */
  viaRelay: boolean;
};

type Channel<T> = {
  readonly name: string;
  /**
   * Send to everyone in the room (`to` omitted) or to members by id. False
   * when it could not go out: not in a room, or none of `to` is reachable.
   * Throws when `data` does not match the schema.
   */
  send(data: T, to?: string | readonly string[]): boolean;
  /** Listen; returns an unsubscribe. */
  on(handler: (data: T, from: MessageMeta) => void): () => void;
  /** Stop listening for good (the name can then be opened again). */
  close(): void;
};

/** What a channel needs from a room: a `RoomSession` or a `PeerRoom`. */
type ChannelHost = {
  listen(events: RoomEvents): () => void;
  readonly transportRoom: TransportRoom | null;
  routeTo(memberId: string): string[];
  memberOfPeer(peerId: string): string | undefined;
  nameOf(memberId: string): string;
};

/** Channel names: short (Trystero caps an action name at 32 bytes). */
const NAME_PATTERN = /^[A-Za-z0-9_.-]{1,24}$/;
const PREFIX = 'ch:';

const open = new WeakMap<ChannelHost, Set<string>>();

function createChannel<T>(host: ChannelHost, name: string, schema: MessageSchema<T>): Channel<T> {
  if (!NAME_PATTERN.test(name)) throw new Error(`channel name "${name}": use 1-24 letters, digits, '_', '.' or '-'`);
  const names = open.get(host) ?? new Set<string>();
  if (names.has(name)) throw new Error(`channel "${name}" is already open on this room (close it first)`);
  names.add(name);
  open.set(host, names);

  const action = PREFIX + name;
  const handlers = new Set<(data: T, from: MessageMeta) => void>();
  let closed = false;

  const receive = (data: unknown, peerId: string) => {
    if (closed) return;
    const memberId = host.memberOfPeer(peerId);
    if (!memberId) return; // not (or no longer) an admitted member
    const parsed = schema.safeParse(data);
    if (!parsed.success) return;
    const meta: MessageMeta = { memberId, peerId, name: host.nameOf(memberId), viaRelay: peerId.startsWith('bus:') };
    for (const handler of [...handlers]) handler(parsed.data, meta);
  };
  const unlisten = host.listen({
    transport: (room) => {
      if (room) room.on(action, receive);
    },
  });

  return {
    name,
    send(data, to) {
      if (closed) throw new Error(`channel "${name}" is closed`);
      const parsed = schema.safeParse(data);
      if (!parsed.success) throw new TypeError(`channel "${name}": the message does not match its schema`);
      const room = host.transportRoom;
      if (!room) return false;
      if (to === undefined) {
        void Promise.resolve(room.send(action, data as JsonValue)).catch(() => {});
        return true;
      }
      const targets = ([] as string[]).concat(to as string | string[]).flatMap((memberId) => host.routeTo(memberId));
      if (targets.length === 0) return false;
      void Promise.resolve(room.send(action, data as JsonValue, targets)).catch(() => {});
      return true;
    },
    on(handler) {
      handlers.add(handler);
      return () => handlers.delete(handler);
    },
    close() {
      if (closed) return;
      closed = true;
      handlers.clear();
      unlisten();
      open.get(host)?.delete(name);
    },
  };
}

export { createChannel };
export type { Channel, ChannelHost, MessageMeta, MessageSchema };
