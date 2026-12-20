# @theclearsky/easy-peer-room

Serverless browser-to-browser rooms. Two or more browsers meet with a room code (`lunar-otter-4821`) and then talk
directly: typed messages, a shared clock, and audio or video streams from one device to another. There is no backend to
run. Browsers find each other through public [Nostr](https://nostr.com) relays, connect with WebRTC, and fall back to an
end-to-end encrypted message bus over those relays when no direct path can be opened.

It is the room layer of [watch-together](https://github.com/TheClearSky/watch-together), extracted as a library:

- **Room codes and invite links**: short ones that are easy to read out loud, or long random ones such as
  `crypto.randomUUID()`. The relays only ever see a hash of the code.
- **Owner approval**: joiners knock and the owner (or an approver the owner picked) lets them in. Members are proven by
  a signing key, so a reload rejoins without asking again.
- **Typed message channels**, validated with zod (or anything with `safeParse`).
- **Clock sync** (offset and round trip) plus `scheduleAt(roomTime)`.
- **Media**: send a `MediaStream` from one device to the others. Each peer gets its own stream object, and a peer that
  reconnects gets a fresh one automatically.
- **Presence and connection state** for your UI.
- **Resilience**: a message bus over the relays for members with no direct path, a heartbeat that notices dead
  connections, and a direct-link rescue (IPv6, port prediction, the birthday trick) for networks that block plain WebRTC.
- **Nothing happens at import**: no socket, no timer, no NAT probe and no storage access until you call `create()`,
  `join()` or `resume()`.
- A framework-free core, plus an optional React hook at `@theclearsky/easy-peer-room/react`.

```sh
npm install @theclearsky/easy-peer-room zod
```

`zod` is a dependency of the package. Install it yourself only if you write schemas with it, as the examples below do.

## A minimal host and guest

The host creates a room, approves whoever knocks, announces what is playing in room time, and streams audio:

```ts
import { createPeerRoom } from '@theclearsky/easy-peer-room';
import { z } from 'zod';

const NowPlaying = z.object({ track: z.string(), startAt: z.number() });

const room = createPeerRoom({ name: 'Deepak', namespace: 'my-jukebox' });
const code = await room.create(); // e.g. "lunar-otter-4821": show it, or room.getSnapshot().link

// Owner approval: everyone who knocks shows up in snapshot.requests.
room.subscribe(() => {
  for (const request of room.getSnapshot().requests) void room.approve(request.memberId); // or show a button
});

// A typed channel (the same name and schema on both sides).
const nowPlaying = room.channel('now-playing', NowPlaying);

// Audio host→guests: any MediaStream, here from Web Audio.
const ctx = new AudioContext();
const destination = ctx.createMediaStreamDestination();
// someSourceNode.connect(destination);
const sending = room.sendStream(destination.stream, { metadata: { kind: 'music' } });

// Room time = the host's clock (Date.now() on the host). Start in 2 s for everyone.
nowPlaying.send({ track: 'song-42', startAt: Date.now() + 2000 });

// Later: sending.stop(); await room.leave();
```

The guest joins with the code, follows the host's clock, plays the stream, and starts things on time:

```ts
import { createPeerRoom } from '@theclearsky/easy-peer-room';
import { z } from 'zod';

const NowPlaying = z.object({ track: z.string(), startAt: z.number() });

const room = createPeerRoom({ name: 'Asha', namespace: 'my-jukebox' });
await room.join('lunar-otter-4821'); // knocks; the owner decides

// Wait until we are in (status: connecting → waiting → in-room, or rejected).
await new Promise<void>((resolve) => {
  const check = () => room.getSnapshot().status.kind === 'in-room' && (off(), resolve());
  const off = room.subscribe(check);
  check();
});

const host = room.getSnapshot().room!.owner;
const clock = room.clock(host); // pings the host: offset + RTT

room.onStream((stream, from) => {
  const audio = new Audio();
  audio.srcObject = stream; // from.memberId === host, from.metadata = { kind: 'music' }
  void audio.play();
});

room.channel('now-playing', NowPlaying).on(async (message, from) => {
  await clock.ready;
  clock.scheduleAt(message.startAt, (lateMs) => {
    // lateMs ≥ 0: how late this fired. Skip ahead by that much.
    console.log(`${from.name} started ${message.track}; ${lateMs} ms late`);
  });
});

// Presence and connection state:
room.subscribe(() => {
  const { status, online, departed, room: state } = room.getSnapshot();
  // status.kind: 'idle' | 'connecting' | 'waiting' | 'in-room' | 'rejected' | 'kicked' | 'ended' | 'error'
  // online: member ids connected right now (me included); state?.members: everyone in the room
  // departed: member id → 'left' | 'dropped' | 'ended', for members seen this session who are offline now
});
room.onPeer((event) => {
  // { type: 'active' | 'gone', memberId, peerId, direct } — direct = WebRTC, not the relay bus
  // 'gone' events also carry reason: 'left' | 'dropped' | 'ended'
});
```

For sample-accurate audio, schedule on the `AudioContext` and use the clock only to know **when**:

```ts
const at = ctx.currentTime + (clock.localTimeOf(startAt)! - Date.now()) / 1000;
source.start(at);
```

### Channels

`room.channel(name, schema)` returns `{ send(data, to?), on(handler), close() }`:

- `send(data)` goes to everyone in the room, and `send(data, memberId | memberIds)` to some members. It returns `false`
  when the message could not go out (not in a room, or nobody in `to` is reachable). It throws when `data` does not
  match the schema.
- `on((data, from) => …)` receives only messages that pass the schema, from admitted members. `from` carries
  `memberId`, `peerId`, `name` and `viaRelay`.
- A broadcast travels over every direct path **and** the relay bus. Each copy carries an id and is handled once, so a
  connection that died silently loses nothing. A message to members uses their live direct path, or the relay bus when
  they have none.
- Delivery is reliable and ordered over a direct path. It is best effort over the relays, which can drop or reorder
  messages, so carry a sequence number when order matters. Keep messages small: the relays cap an event at about 64 KiB.
- Names are 1-24 characters from letters, digits, `_`, `.` and `-`. One open channel per name per room.

`createChannel(session, name, schema)` does the same on a low-level `RoomSession`.

### Clock sync

`room.clock(memberId)` pings that member 5 times quickly, then every 2 s, and keeps the lowest-round-trip sample of the
last 8 (the NTP idea, simplified: `offset = t1 − (t0 + rtt / 2)`). It returns:

- `offset` and `rtt` in ms (`null` until the first sample), and `ready` (a promise for the first sample);
- `now()`: their clock now;
- `localTimeOf(t)`: my local time when their clock reads `t`;
- `scheduleAt(t, cb)`: runs `cb(lateMs)` at that time and returns a cancel function;
- `subscribe(listener)` and `stop()`.

Use the host's member id for "room time". `room.clock(room.me)` gives offset 0 at once. The pure helpers
`ClockEstimate`, `clockSample`, `localTimeOf` and `scheduleAt` are exported too.

### Media

`room.sendStream(stream, { to?, metadata? })` sends to everyone (later joiners included) or to the listed members. It
returns `{ peers, stats(memberId), stop() }`. Each receiving peer gets a **fresh** `new MediaStream(tracks)`, because
Chrome delivers an empty stream when the same stream object is sent again. A peer whose connection drops and re-forms
gets a new one without any action from you. `room.onStream((stream, from) => …)` receives. Media only travels over
direct paths (see [Limits](#limits)). Check with `room.isDirect(memberId)`.

**Stream stats.** Both ends can read the audio fields of the connection's `getStats()`, with no test signal, so they
work for quiet songs too:

```ts
// Guest (receive side): the stream from the host.
const stats = await room.streamStats(host);
// { jitterBufferDelay, jitterBufferEmittedCount, jitterBufferMs, roundTripTime, packetsLost, packetsReceived } or null
if (stats?.jitterBufferMs != null && stats.roundTripTime != null) {
  const delayMs = stats.jitterBufferMs + (stats.roundTripTime * 1000) / 2; // network one way + jitter buffer
}

// Host (send side): what the guest's receiver reports back.
const sendStats = await sending.stats(guestId); // roundTripTime and packetsLost; the receiver-only fields are null
```

- `jitterBufferDelay` (seconds, summed) and `jitterBufferEmittedCount` are the browser's counters. `jitterBufferMs`
  is their average over the WHOLE call, so after a hiccup it lags for minutes. For the figure right now, pass the
  previous reading: `room.streamStats(host, { since: previous })` adds `jitterBufferMsRecent`, the average over only
  the time in between (or use the pure `recentJitterMs(current, previous)`):

  ```ts
  let previous: StreamStats | null = null;
  setInterval(async () => {
    const stats = await room.streamStats(host, { since: previous });
    if (stats?.jitterBufferMsRecent != null && stats.roundTripTime != null) {
      showDelay(stats.jitterBufferMsRecent + (stats.roundTripTime * 1000) / 2);
    }
    previous = stats;
  }, 3000);
  ```

- `roundTripTime` is in seconds: from the RTCP reports when the browser has them, else from the selected candidate pair.
- Both return `null` when there is no direct connection to that member (relays only, not in the room, or the stream is
  not being sent to them). The delay figure leaves out the audio device's own output latency
  (`AudioContext.outputLatency`).

## Owner approval

- The member who creates a room owns it. Everyone else **knocks**. The knock appears in `snapshot.requests` for the
  owner and for members the owner made approvers (`session.setApprover(memberId, true)`). `approve(memberId)` or
  `reject(memberId)` decides. The first decision is signed and broadcast, and every member applies it.
- An approval is a **signed ticket**. The joiner shows it to members who have not heard the decision yet.
- Members are identified by a signing key kept in IndexedDB (Ed25519, or ECDSA P-256 where Ed25519 is missing). The
  member id is derived from the public key, so nobody can claim another member's id. A reload rejoins without
  knocking, and `room.resume()` re-enters the room stored for this tab.
- The owner's signed, versioned room state is the truth: members, approvers, bans and per-member rules. Ownership moves
  only when the owner leaves on purpose (to the next in line) or hands it over (`session.transferOwnership(id)`). Going
  offline does not hand it over. `room.kick(id)` removes a member for good; with `{ ban: false }` they may knock again.
  Their status becomes `kicked`, and their stored room is cleared.
- **Leaving and coming back.** Whoever leaves on purpose is out: coming back is a new knock. Whoever only dropped out
  (closed the tab, lost the network, or left with `room.leave({ silent: true })`) is still a member and gets back in
  without one.
- A knock disappears from `snapshot.requests` when the joiner cancels, closes the page, or has not been heard from for
  about 30 s. It is back as soon as they are.
- **Ending the room.** `room.leave()` from the owner hands the room to the next in line. `room.leave({ end: true })`
  ends it for everyone instead: each member's status becomes `{ kind: 'ended', by: ownerId }`, their `onPeer` 'gone'
  events and `snapshot.departed` say `'ended'`, they leave the room's connections, and the stored room is cleared so a
  reload does not resume it. Nobody becomes the owner of an empty room. From a member who is not the owner, `end` is a
  plain leave. The end travels as a signed `bye` message that only the current owner can send. A client built before
  `bye` existed ignores it: to that client the owner just went offline, as before.
- `await room.ready()` resolves the full `RoomSession` with every owner control.

To let everyone in automatically, approve each request as it appears (as in the host example above).

## Room codes and links

A room code is either:

- **short**, `adjective-noun-NNNN` (`newRoomCode()`, the default of `create()`): easy to read out, about 36 million
  possibilities; or
- **long**: 16-128 characters from `A-Z a-z 0-9 _ . ~ -`, for example `crypto.randomUUID()`. Use one when the relay
  traffic must stay unreadable to someone guessing codes (see [What a relay sees](#what-a-relay-sees-what-peers-see)).

`create(code)` and `join(code)` accept exactly these (`isRoomCode(code)` tells), and throw a `TypeError` for anything
else. `join()` also takes a pasted link.

`parseRoomInput(input)` finds the code in what someone typed or pasted, or returns `null`:

```ts
import { parseRoomInput } from '@theclearsky/easy-peer-room';

parseRoomInput('Lunar Otter 4821'); // 'lunar-otter-4821' (short codes: any case, spaces or underscores)
parseRoomInput('3b241101-e2bb-4255-8caf-4136c566a962'); // the UUID, exactly as written
parseRoomInput('https://example.com/app/#/room/lunar-otter-4821'); // 'lunar-otter-4821'
parseRoomInput('https://example.com/app/#/listen/3b241101-e2bb-4255-8caf-4136c566a962'); // the UUID: any #/<route>/<code>
parseRoomInput('hello'); // null
```

`normalizeRoomCode` is the same function under its older name. Every code `create()` accepts comes back unchanged, and
short codes derive the same room id as before, so older clients still meet newer ones.

## React

```tsx
import { usePeerRoom } from '@theclearsky/easy-peer-room/react';

function Party() {
  const { room, snapshot } = usePeerRoom({ name: 'Deepak', namespace: 'my-jukebox' });
  if (snapshot.status.kind === 'idle') return <button onClick={() => void room.create()}>Start a room</button>;
  return (
    <p>
      Room {snapshot.code}: {snapshot.online.size} online
    </p>
  );
}
```

`usePeerRoom(options | () => room)` creates the room once per component, using `useState`, never `useMemo`. The room is
not left on unmount, because StrictMode's rehearsal unmount would tear down a room that is then used again. Call
`room.leave()` yourself. `useRoomSnapshot(roomOrSession)` follows any room. React is an optional peer dependency.

## Relays: `DEFAULT_NOSTR_RELAYS` and the `relays` option

```ts
import { createPeerRoom, DEFAULT_NOSTR_RELAYS } from '@theclearsky/easy-peer-room';

// The default list (frozen):
// wss://nos.lol, wss://purplerelay.com, wss://relay.sigit.io, wss://yabu.me/v2,
// wss://nostr.data.haus, wss://nostr-01.yakihonne.com
const room = createPeerRoom({ name: 'Deepak', relays: [...DEFAULT_NOSTR_RELAYS, 'wss://relay.example.com'] });
```

`createPeerRoom` uses the same list for discovery (WebRTC signalling) **and** for the message bus. Peers only meet if
they share at least one working relay, so give every client of your app the same list. If you build your own room from
the low-level parts, `createTrysteroTransport()` without `relays` uses 8 of Trystero's built-in public relays instead,
picked from the namespace.

**A relay that is down.** Public relays come and go. One that doesn't answer is retried less and less often (up to
every 2 minutes while the others work), and the room carries on through the rest. The browser still writes each
failed attempt to the console itself (`WebSocket connection to 'wss://…' failed`); no script can hide those lines, and
they are expected when one relay is down.

What to tell your users, built from the list you actually use:

```ts
const hosts = room.relaysInUse.map((url) => new URL(url).host).join(', ');
const notice =
  `Uses the public Nostr relays ${hosts} to find each other. ` +
  'Messages through them are encrypted with a key derived from the room code. ' +
  'Audio and video go directly from device to device.';
```

`room.relaysInUse` is the `relays` option, or `DEFAULT_NOSTR_RELAYS`. Read the next section before you promise more
than that.

## Changing the relay server without a reload

On a network that can't connect directly, the user may add their own relay (TURN) server. `restartTransport()` applies
it to the room they are in, with no page reload:

```ts
// createPeerRoom: the given servers are used now and on every later join.
await room.restartTransport({ turnServers: [{ urls: 'turn:relay.example.com:3478', username: 'me', credential: 'secret' }] });

// RoomSession whose `turnServers` option is a function (read again on a restart), e.g. createRelaySettings:
relaySettings.saveRelay({ url: 'turn:relay.example.com:3478', username: 'me', credential: 'secret' });
await session.restartTransport();
```

What happens:

- The WebRTC connections close, and the transport joins the same room again with the current TURN servers. Every
  peer connection is new, so the servers apply to every peer, including the ones that could not connect before.
- **Kept:** identity, membership, ownership and epoch, tickets, the room code and the status. A joiner who is still
  waiting keeps waiting and knocks again.
- **Peers see a short drop, not a leave:** an `onPeer` 'gone' with reason `'dropped'`, then 'active' again. Nobody takes
  over the room, even when the owner restarts. In Chrome over the public relays the direct path was back in under a
  second.
- The encrypted relay bus keeps running, so messages sent during the swap arrive over it (`viaRelay: true`). With no bus
  (`bus: false`) they are lost until the direct path is back.
- Channels, clock sync and `onStream` handlers carry on. A stream from `sendStream` is sent again to each peer as it
  reconnects.
- `listen()` listeners get `transport(newRoom)` with no `transport(null)` first (`null` still means the room was left).
  Register your handlers on the new one, as for any transport.
- The others are told over the bus. They close their connections to you that are older than the notice: a connection
  you closed can look alive to them until it times out, and WebRTC (Trystero) ignores your fresh offers meanwhile. So a
  restart on ONE side is enough, even after the path was cut.
- A direct-link rescue is stopped and a new one armed on the new connections. Its first attempt comes after about 3 s
  (not the usual 10 s grace), in case WebRTC cannot re-form on its own.
- It resolves `true` once the new connections are in place, before any peer has reconnected over them. For "the path is
  back", wait for a member: `await room.waitForDirect(hostId, 10_000)` resolves `true` as soon as a direct path to
  `hostId` exists, or `false` after the timeout. It resolves `false`, doing nothing, when there is nothing to
  restart: not in a room (idle, left, ended, kicked, rejected or failed) or still connecting. Given `turnServers` are kept
  for the next join even then. A call made while one runs waits for it, so calling twice is safe.
- The `logger` gets `('room', 'transport restarted', { turn: <number of TURN servers> })`.

## What a relay sees, what peers see

This section is checked against the code: `src/room/relayBus.ts`, `src/room/roomCode.ts`, `src/room/transport.ts`, and
Trystero 0.25's Nostr strategy.

**A relay operator (or anyone reading the relay) sees:**

- **A hash of the room code, never the code.** Discovery events are tagged with
  `SHA-1("Trystero@<namespace>-v1@<roomId>")`. Bus events are tagged with the first 128 bits of
  `SHA-256("<namespace>-bus-topic:<roomId>")`. Here `roomId` is itself the first 128 bits of
  `SHA-256("<namespace>-room:<code>")`. The Nostr event `kind` (20000-29999) is derived from the same hashes.
- **Encrypted payloads.** Bus messages are AES-GCM with a key of `SHA-256("<namespace>-bus-key:<code>")` and a random
  IV. Inside sits a message signed with the member's identity key: action, data, member id, public key, names. WebRTC
  offers, answers and ICE candidates (which contain IP addresses) are AES-GCM encrypted by Trystero with a key derived
  from the room code.
- **Trystero's peer id in clear.** Discovery messages carry `peerId` (a random id, new on every page load) and an
  offer id, unencrypted.
- **Timing and sizes.** When each message is sent, how big it is, and how many there are. Every member announces
  itself on the bus every 8 s, so a relay can count members and see how long they stay. Each broadcast message also
  travels over the bus.
- **The client's IP address**, as the end of its WebSocket connection, plus the usual browser connection metadata.
- **An ephemeral Nostr public key** per event author: a throwaway key made fresh for each bus join, and one per page
  load for discovery. It is never the member's identity key.

**The limit of "encrypted":** the keys come from the room code. The default codes are friendly
(`adjective-noun-NNNN`, about 36 million possibilities), so an operator willing to brute-force the hash can recover the
code in moments and then read bus messages and connection details. What a code-guesser **cannot** do is join, or speak
as a member: entry needs the owner's signed approval, every message on the relay bus is signed with the sender's
identity key, and a direct connection carries messages only after a signed handshake proves who is on the other end.
If the contents must stay private from relay operators, use a long random code: `room.create(crypto.randomUUID())`.
The joiner needs the same string (`parseRoomInput` finds it in a link; see [Room codes and links](#room-codes-and-links)).

**WebRTC peers see each other's:**

- **IP addresses**: public IPv4/IPv6 and ports, from ICE candidates. Browsers hide local addresses behind mDNS names
  unless media permission was granted. The direct-link rescue also exchanges, over the encrypted bus, each side's NAT
  profile and SDP with public addresses, and sends connectivity checks to ranges of the other side's ports.
- **Identity in the room**: member id, public key, display name and avatar seed, plus Trystero's peer id.
- Everything sent to them: messages and streams. Media is encrypted in transit (DTLS-SRTP).

**Others on the path:** public STUN servers (`stun.l.google.com`, `stun.cloudflare.com`, `global.stun.twilio.com`) see
your IP address when a connection gathers candidates, and so does the NAT measurement the rescue runs when a member is
reachable only over the bus. A TURN server you configure sees both IPs and relays encrypted traffic.

## Limits

- **Media needs a direct path.** Two networks that both hand out random ports for every destination ("strict + random"
  NATs, common on mobile carriers), with no IPv6 between them and no TURN server, cannot open a direct connection.
  Messages, presence, approval and clock sync still work over the relay bus. Media never rides the relays. Add the
  user's own TURN server with `turnServers` (see `createRelaySettings`, `checkRelay`), and apply it to a room already
  joined with [`restartTransport()`](#changing-the-relay-server-without-a-reload).
- **iOS Safari cannot `captureStream()` a media element.** Use Web Audio instead: route the audio into
  `audioContext.createMediaStreamDestination()` and send `destination.stream`. That works on iOS.
- **Mobile background throttling.** A backgrounded tab or phone slows or freezes timers and may close sockets. Heartbeats
  and clock pings stall, the member may show as gone, and relay sockets reconnect when the page is visible again
  (`online`, `visibilitychange` and `navigator.connection` changes trigger an immediate check). A lost direct link is
  retried by the rescue: failed attempts wait 30 s, 60 s, then at most 2 min, and the page coming back into view or a
  network change retries within seconds on both sides (the other side is nudged over the bus). Show the state with
  `getLinkStatus(memberId)` (`state`, `reason`, and `nextTryAt` while `failed`), and offer a "Reconnect now" button
  that calls `restartTransport()`. A peer silent for `healthMs` (default 6 s) counts as gone; raise it for phones
  that freeze briefly. Re-check the clock (`clock.ready` and fresh samples) after resuming, and keep the screen awake
  while playing if you can.
- **Public relays** come and go and rate-limit, and an event is capped at about 64 KiB. The bus is best effort.

### Controls still work without audio

A member reachable only over the relays gets messages, presence, approval and clock sync, but no media. Tell the user
so, and keep the controls working:

```ts
room.subscribe(() => {
  const host = room.getSnapshot().room?.owner;
  const inRoom = room.getSnapshot().status.kind === 'in-room';
  const audioCanReach = !!host && room.isDirect(host);
  showBanner(inRoom && !audioCanReach ? "Audio can't reach this device on this network; controls still work." : null);
});
```

`isDirect(memberId)` is true while a live direct connection (WebRTC or a rescued link) exists. It changes as paths come
and go, so re-check on every snapshot (or on `onPeer` events), and `room.streamStats(host)` returns `null` meanwhile.
The jukebox verified this case with a guest Chrome started with `--force-webrtc-ip-handling-policy=disable_non_proxied_udp`:
`isDirect()` stayed false, the stream never arrived, and its play/pause controls round-tripped over the relays in about
0.7 s.

## Lazy loading

### Vite: `optimizeDeps.include`

An app that loads this library with a dynamic `import()` makes Vite's dev server discover its dependencies only when
that chunk first loads. Vite then re-optimizes and reloads the page once, mid-session. List them up front:

```ts
// vite.config.ts
export default defineConfig({
  optimizeDeps: {
    include: ['@theclearsky/easy-peer-room', 'zod', '@noble/secp256k1', 'trystero', '@trystero-p2p/nostr', '@trystero-p2p/core'],
  },
});
```

These are everything the library loads at runtime: `zod` and `@noble/secp256k1` directly, `trystero` (loaded on the
first join), and Trystero's Nostr strategy with its core. With a package manager that does not hoist dependencies
(pnpm), name the nested ones through the library: `'@theclearsky/easy-peer-room > trystero'`, and so on. A production
build needs nothing extra.

### A snapshot store without the React entry

`@theclearsky/easy-peer-room/react` imports the library itself, so an app that keeps the library out of its entry chunk
cannot use it, and hooks cannot wait for a module to load. A small store in your entry chunk does the same job. It
imports only **types** from the library, so the library stays in its own chunk until `load()`:

```ts
// roomStore.ts
import type { PeerRoom, PeerRoomOptions, RoomSnapshot } from '@theclearsky/easy-peer-room';

let room: PeerRoom | null = null;
let loading: Promise<PeerRoom> | null = null;
const listeners = new Set<() => void>();
const notify = () => listeners.forEach((listener) => listener());

export const roomStore = {
  subscribe(listener: () => void) {
    listeners.add(listener);
    return () => void listeners.delete(listener);
  },
  /** null until the library has loaded; then the room's snapshot (the same object until something changes). */
  getSnapshot: (): RoomSnapshot | null => room?.getSnapshot() ?? null,
  load(options: PeerRoomOptions): Promise<PeerRoom> {
    loading ??= import('@theclearsky/easy-peer-room').then(({ createPeerRoom }) => {
      room = createPeerRoom(options);
      room.subscribe(notify);
      notify();
      return room;
    });
    return loading;
  },
};
```

```tsx
// React: no library code in this chunk.
const snapshot = useSyncExternalStore(roomStore.subscribe, roomStore.getSnapshot);
const start = async () => (await roomStore.load({ name: 'Deepak', namespace: 'my-jukebox' })).create(crypto.randomUUID());
```

`getSnapshot()` returns the same object until the room changes, as `useSyncExternalStore` requires. The library does
not ship this helper on purpose: anything imported from the package at runtime would pull the package into your entry
chunk.

## Advanced: the building blocks

`createPeerRoom` wires these together. Use them directly for full control. watch-together does exactly that.

| Export                                                       | What it is                                                                                                                 |
| ------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------- |
| `RoomSession`                                                | The room: handshake, approval, signed state, presence, heartbeat, bus fallback, owner controls (`subscribe`/`getSnapshot`) |
| `createTrysteroTransport({ namespace, relays, net })`        | WebRTC via Trystero (loaded on first join)                                                                                 |
| `createNostrBus({ relays, namespace })`                      | The encrypted relay bus                                                                                                    |
| `createRescueFactory({ config, logger })`                    | The direct-link rescue (`rescueConfigFromUrl()` reads debug params)                                                        |
| `loadIdentity(store)`, `createEphemeralIdentity()`           | The member's signing key (`createIndexedDbStore(name)`, `createMemoryStore()`)                                             |
| `createSessionRoomStorage(key)`, `createMemoryRoomStorage()` | Where the current room is kept for `resume()`                                                                              |
| `createRelaySettings(store)`, `createLocalPreferences(ns)`   | The user's TURN server, persisted                                                                                          |
| `createMemoryNetwork({ media })`, `createMemoryBusNetwork()` | In-memory WebRTC and bus for tests, with `sim.kill/heal/drop/reconnect`                                                    |
| `getLinkStatus`, `subscribeLinkStatus`                       | Per-member state of the direct-link rescue, for UI (`nextTryAt` while `failed`)                                            |
| `createLogBuffer({ maxEntries, title })`                     | A bounded log for a "Copy debug log" button: `logger`, `log`, `text()` (IPv4 masked), `clear`, `captureConsole()`          |
| `runProbe`, `classifyMapping`, `planLink`, `connectLink`     | The NAT probe and the direct link itself                                                                                   |
| `parseRoomInput`, `isRoomCode`, `newRoomCode`, `inviteLink`  | Room codes                                                                                                                 |
| `canShare`, `canApprove`, `roomReducer`, …                   | The pure room model                                                                                                        |

Options shared by `RoomSession` and `createPeerRoom`: `namespace` (rooms of two namespaces never meet; default
`easy-peer-room`), `logger: (scope, event, data) => void` (diagnostics, debug level; public IPs are masked), `inviteLink(code)`
(default: this page plus `#/room/<code>`). A peer that closes normally (a reload, a closed tab: Chrome's
"User-Initiated Abort, reason=Close called") is logged there as `('room', 'peer channel closed', …)`, never as an error
in the console. `createTrysteroTransport` takes the same `logger`.

For a "Copy debug log" button, pass a buffer's logger and copy its text when something fails:

```ts
const debug = createLogBuffer({ title: 'my-app debug log' });
const room = createPeerRoom({ name, logger: debug.logger });
copyButton.onclick = () => navigator.clipboard.writeText(debug.text());
```

## License

MIT © Deepak Prasad
