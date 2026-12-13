# Changelog

## 0.0.2 — 2026-12-13

- Fix: a member who comes back in a NEW page (a reload, or the room resumed in a new tab) could miss messages sent
  to them for up to `healthMs` (6 s): their old tab's direct connection still looked alive, so member-addressed
  messages went only there. Now, for `healthMs` after a member's presence shows a new page id, everything sent to
  that member also goes over the relay bus (each message is still delivered once). Seen in the jukebox's Listen
  together e2e (a lyrics reply lost after a guest resumed in a new tab).

## 0.0.1 — 2026-12-13

First release: watch-together's serverless room layer, extracted into a library (see PROVENANCE.md).

- `createPeerRoom(options)`: the batteries-included room. It does nothing until `create()`, `join()` or `resume()`:
  no socket, timer, NAT probe or storage access before then, and none at import time (proven by
  `scripts/check-dist.ts`). It provides owner approval (`snapshot.requests`, `approve`, `reject`), presence
  (`subscribe` / `getSnapshot`, `onPeer`), `isDirect`, `routeTo`, and `ready()` for the full `RoomSession`.
- Typed message channels: `room.channel(name, schema)` / `createChannel(session, name, schema)`. Messages are validated
  on send and on arrival, broadcast or sent to members, and delivered once over direct WebRTC and the relay bus.
- Clock sync: `room.clock(memberId)` (offset, RTT, `ready`, `now()`, `localTimeOf`, `scheduleAt`), plus the pure
  `ClockEstimate`, `clockSample`, `localTimeOf`, `scheduleAt`.
- Media: `room.sendStream(stream, { to?, metadata? })` gives each receiving peer a fresh `MediaStream` and re-sends to
  peers that reconnect. `room.onStream(handler)` receives.
- `DEFAULT_NOSTR_RELAYS` and the `relays` option (discovery and the bus), `namespace`, `turnServers`, `logger`,
  `identityStore`, `roomStorage`, `inviteLink`.
- The building blocks, moved with unchanged behaviour: `RoomSession` (signed handshake, tickets, owner-signed room
  state, handovers, heartbeat, bus fallback), the Trystero transport (`createTrysteroTransport`), the encrypted Nostr
  bus (`createNostrBus`), the composite transport, the direct-link rescue (`createRescueFactory`, `connectLink`,
  `planLink`), the NAT probe, identities, room codes, the room model, in-memory networks for tests.
- Injected instead of imported: the logger, a `KeyValueStore` for the identity (`createIndexedDbStore`,
  `createMemoryStore`), `RoomStorage` for the current room (`createSessionRoomStorage`, `createMemoryRoomStorage`) and a
  `PreferenceStore` for the TURN setting (`createRelaySettings`, `createLocalPreferences`, `createMemoryPreferences`).
  The page-URL debug switches are opt-in (`netModeFromUrl`, `rescueConfigFromUrl`).
- React: `usePeerRoom`, `useRoomSnapshot` from `@theclearsky/easy-peer-room/react`.
- Room codes: short `adjective-noun-NNNN` codes, or long codes of 16-128 URL-safe characters such as
  `crypto.randomUUID()`. `isRoomCode(code)`; `parseRoomInput(input)` finds the code in a bare code, a UUID or a link
  (`#/room/<code>`, any `#/<route>/<code>`); `normalizeRoomCode` is the same function. `create(code)` and `join(code)`
  accept exactly these and throw a `TypeError` otherwise; `join()` also takes a link. Short codes normalise and derive
  room ids exactly as watch-together always did.
- Leaving: `leave()` from the owner hands the room over; `leave({ end: true })` ends it for everyone (status
  `{ kind: 'ended', by }`, no new owner, the stored room cleared). It travels as a new signed `bye` message, which a
  client built before it ignores. `onPeer` 'gone' events, `RoomEvents.peerGone` and the new `snapshot.departed` say why
  a member went: `'left' | 'dropped' | 'ended'` (`PeerGoneReason`).
- A peer that closes normally (Chrome's "User-Initiated Abort, reason=Close called") goes to the `logger` as
  `('room', 'peer channel closed')` instead of Trystero's `console.error`. `createTrysteroTransport` takes a `logger`.
- Stream stats: `room.streamStats(memberId)` (receive side) and `sendStream(...).stats(memberId)` (send side) return
  the `getStats()` audio fields (`jitterBufferDelay`, `jitterBufferEmittedCount`, the average `jitterBufferMs`,
  `roundTripTime`, `packetsLost`, `packetsReceived`; type `StreamStats`), or `null` without a direct connection.
  `streamStats(memberId, { since: previous })` adds `jitterBufferMsRecent`, the jitter-buffer average since that
  earlier reading (the whole-call `jitterBufferMs` lags for minutes after a hiccup); also the pure `recentJitterMs`.
- The Nostr bus backs off a relay that doesn't connect: a socket still connecting after 10 s now waits out a growing
  backoff (up to 2 min for a relay never reached this session, 30 s for one that worked), where it used to be redialled
  about every 10 s. A tab switch or network change no longer redials a never-reached relay while others work.
- `room.restartTransport({ turnServers? })` / `session.restartTransport(...)`: swap the WebRTC connections without
  leaving the room, e.g. after the user saved a TURN server (given servers replace the `turnServers` option). Identity,
  membership, ownership, epoch, tickets, the code and the status are kept; peers see a `'dropped'` and a reconnect,
  never a leave; the relay bus carries messages meanwhile; streams are re-sent as peers reconnect; a direct-link rescue
  is re-armed. Resolves `false` and does nothing when not in a room.
- The Trystero transport's `leave()` now closes the peer connections it made. Trystero kept them for about two minutes
  and re-attached them to a later join of the same room, with the old ICE servers and media that no longer renegotiated
  (a stream sent again after a rejoin never arrived).
- README: room codes and links, ending a room, stream stats, Vite `optimizeDeps.include` for lazy-loading apps, a
  snapshot store for `useSyncExternalStore` without the React entry, "controls still work without audio", and changing
  the relay server without a reload.
