# Changelog

## 0.0.6 — 2027-01-01

Found by running the library in thousands of simulated sessions; each has a test that failed before.

- A direct link that was lost may now come back through your own relay (TURN) server. Before, the rescue never used it, and two strict networks waited for minutes. When the relay server was the problem, every other try goes by the networks. Members on 0.0.5 or older still work.
- The rescue starts 6 s after a loss (was 10 s), and no longer starts when the link is back.
- A relay socket that died silently (sleep, a network change) is found out in seconds instead of 25 to 35 s. What was announced before a socket was open is announced again.
- A page never opens more than 320 peer connections for link attempts. Two big attempts at once passed the browser's limit of 500, and then every new connection was refused.
- A late "I restarted" notice no longer closes the link that came after it.
- Messages sent while a link is going silent also go over the relays, and the first messages over a rescued link are kept.
- Somebody who leaves while the host is frozen or offline for a moment is taken off the list.
- The clock: a file that fills the line no longer pushes the good samples out, and a clock that was set is noticed at once.

## 0.0.5 — 2026-12-31

- Fix: **a direct link could take a minute and a half to come back after one side had lost its network for a while.** The
  direct-link rescue said `hello` once. Sent while the other side was away, it was lost; the attempt waited 60 s for an
  answer and 30 s more before the next one, although both sides were back. `hello` now goes out every 2 s until it is
  answered, and an answer that was lost is repeated. It stops when the member is reachable directly again or the room is
  left. The side that starts the attempt (the smaller member id) needs this version.
- Fix: an attempt that was still waiting when the room was left or its connections were restarted could send one more
  message.

## 0.0.4 — 2026-12-20

- Fix: **somebody who left on purpose could never come back.** The earlier "let in" was remembered, so the others
  accepted the new knock by themselves, while the owner's room state no longer had that person: they stayed `waiting`
  for ever and nobody was asked. Leaving now ends the "let in", and coming back is a new knock. The side that lets
  people in needs this version; the joiner's version does not matter.
- Fix: a message whose signature was still being checked when you left a room could count after you had joined the same
  room again, and leave you `waiting` for ever.
- Fix: a member who was let in while the relays lost every copy of the room state gets it on their next sign of life.
- Fix: a joiner reachable only over the relays stayed in `requests` after cancelling or closing the page. The request
  now goes at once, or after about 30 s of silence (`busPeerTimeoutMs`), and is back when they are.
- Fix: after the owner's page reloaded, somebody who had just left could show up in `requests`: relays repeat the last
  seconds newest first, so their goodbye came before an older "I am here".
- Fix: leaving right after being let in over the relays could say goodbye to nobody, so you stayed a member.
- Fix: a member who left on purpose could be reported as `dropped` when the goodbye overtook the new room state.
- Fix: the unhandled "reading 'owner' of null" when leaving while an admission was being checked.
- Fix: the stored room is cleared when you are removed, so a reload does not try to resume it.
- Fix: the direct-link rescue went on trying for somebody who had left, and its waits still counted when they came back.
- A direct link ruled out because one side measured "no UDP" is retried after 1 min, not 3: a phone between two
  networks measures the same.
- New: `room.kick(memberId, { ban? })`, `room.leave({ silent: true })` and `room.mediaRoom` (the typed `media`: peer
  connections by peer id, and streams). `session.kick` takes `{ ban: false }` too.

## 0.0.3 — 2026-12-13

- Fix: a lost direct link could take minutes to come back after a phone returned from the background. Failed
  attempts backed off up to 10 min, the page coming back into view did not retry, and a network change reset only
  the local side (the other side may be the one that offers). Now: the backoff is 30 s, 60 s, then at most 2 min;
  `visibilitychange` (to visible) and `pageshow` count as a network change; and a network change nudges the members
  this side has no direct link to over the bus (at most every 5 s), which resets their backoff too. Older clients
  ignore the nudge. Seen in the jukebox's Listen together (about 5 min to recover after minimising Chrome on Android).
- Fix: after a ONE-SIDED `restartTransport()`, the other side kept the old connection, which still looked alive, and
  ignored fresh offers until it timed out (13 s to 43 s measured). The restarting side now sends a notice over the
  bus, and the other side closes its connections to that member that are older than the notice, so the new one forms
  at once. The new rescue also tries after about 3 s instead of the 10 s grace, and a nudge shortens a running grace
  the same way.
- `waitForDirect(memberId, timeoutMs = 15000)` on the room and the session: resolves `true` as soon as a direct path to
  the member exists, or `false` after the timeout. `restartTransport()` still resolves when its own connections are
  in place; await `waitForDirect` for "the path is back".
- `LinkStatus.nextTryAt`: while `failed`, when the next attempt is due, so an app can say "retrying in 40 s".
- `createLogBuffer({ maxEntries, title })`: a bounded in-memory log for a "Copy debug log" button. Pass its
  `logger` to the room; `text()` gives a paste-ready dump with any IPv4 address masked; `captureConsole()` mirrors
  the console until undone.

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
