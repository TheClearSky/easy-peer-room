# Provenance — moved 2026-12-13 from watch-together (sole author Deepak Prasad, MIT)

Source: watch-together's `src/` working tree on 2026-12-13, including its then-uncommitted fixes to
`room/session.ts`. Every source file was copied byte for byte first, then changed only where the library needed it
(listed per file). "sha" is the first 16 hex digits of SHA-256 of the file's bytes.

```
ca1da0b44bd98e4a  src/room/encoding.ts  <-  src/room/encoding.ts  (source sha ca1da0b44bd98e4a; byte-identical)
9c67b0df2b5d61e5  src/room/identity.ts  <-  src/room/identity.ts  (source sha af9d852b9a8f3ccb; changed: KeyValueStore from ./keyValueStore (was easy-folder-management-ui); default store name easy-peer-room.identity; log prefix)
1c5f3a1116fe81a2  src/room/linkRescue.ts  <-  src/room/linkRescue.ts  (source sha 49af5414dea55bad; changed: logger injected (was debugLog); URL debug params only via rescueConfigFromUrl(); options object; 0.0.3: backoff capped at 2 min, nudge on network change, nextTryAt in the failed status, quickStart after a restart)
16e28e88212398af  src/room/linkRoom.ts  <-  src/room/linkRoom.ts  (source sha 16e28e88212398af; byte-identical)
510406efc6925f75  src/room/linkStatus.ts  <-  src/room/linkStatus.ts  (source sha 103df666598551fa; byte-identical until 0.0.3: nextTryAt)
9ac8ae060c49221c  src/room/mergeTransports.ts  <-  src/room/mergeTransports.ts  (source sha 9ac8ae060c49221c; byte-identical)
60f3620f19d8e2bc  src/room/protocol.ts  <-  src/room/protocol.ts  (source sha f768c89c524dc33c; reformatted (prettier) only; then the jukebox asks: the `bye` message)
2372fd81460a49d4  src/room/relayBus.ts  <-  src/room/relayBus.ts  (source sha 131d71c29a7f323b; changed: namespace + relays options; DEFAULT_RELAYS exported as DEFAULT_NOSTR_RELAYS (same six relays); then the jukebox asks: an unreachable relay backs off)
504299a9e1e18ba3  src/room/relaySettings.ts  <-  src/room/relaySettings.ts  (source sha 99c3360a13c42d49; changed: storage injected: createRelaySettings(PreferenceStore); timers without window.)
2c0cd5dbd6958bea  src/room/roomCode.ts  <-  src/room/roomCode.ts  (source sha e65620a5295843f9; changed: namespace parameter (default easy-peer-room); example link; then the jukebox asks: long codes, isRoomCode, parseRoomInput (short codes unchanged))
80c339ceab186932  src/room/roomModel.ts  <-  src/room/roomModel.ts  (source sha dc81f010fd8d66ca; reformatted (prettier) only)
7d54ab75d8b1451d  src/room/session.ts  <-  src/room/session.ts  (source sha 42918af23078c279; changed: logger, namespace, inviteLink options; relays option renamed turnServers; log prefix; then the jukebox asks: create/join validate codes, leave({ end }), gone reasons, snapshot.departed; then restartTransport() (transport joins numbered, the composite can be detached); 0.0.2: a member back in a new page is also reached over the bus for healthMs; 0.0.3: the page shown again counts as a network change, a restart notice over the bus, waitForDirect)
0d9c755ac3f3a872  src/room/signed.ts  <-  src/room/signed.ts  (source sha 0d9c755ac3f3a872; byte-identical)
fb784480d0b3d018  src/room/transport.ts  <-  src/room/transport.ts  (source sha 35d6c583eb604677; changed: createTrysteroTransport({ namespace, relays, net }); netModeFromUrl(); turnServers; memory network media option; then the jukebox asks: logger option, quiet normal close (quietPeerConnections); then leave() closes the peer connections Trystero made (quietPeerConnections onCreate))
fbe40d849cd72344  src/directlink/connector.ts  <-  src/directlink/connector.ts  (source sha e2eb572f710f27fd; reformatted (prettier) only)
979dd3e229a2eed3  src/directlink/index.ts  <-  src/directlink/index.ts  (source sha 979dd3e229a2eed3; byte-identical)
f2a7d98cdd76beb2  src/directlink/plan.ts  <-  src/directlink/plan.ts  (source sha f2a7d98cdd76beb2; byte-identical)
86436322b3776a43  src/directlink/profile.ts  <-  src/directlink/profile.ts  (source sha 86436322b3776a43; byte-identical)
6fa07a8fb3399619  src/directlink/sdp.ts  <-  src/directlink/sdp.ts  (source sha 6fa07a8fb3399619; byte-identical)
2b07a26e2aebc43c  src/directlink/types.ts  <-  src/directlink/types.ts  (source sha 2b07a26e2aebc43c; byte-identical)
2563a0e92e58265f  src/nat/analyze.ts  <-  src/nat/analyze.ts  (source sha 2563a0e92e58265f; byte-identical)
81d0c97445c73a0a  src/nat/probe.ts  <-  src/nat/probe.ts  (source sha d3bbeafea6e303be; reformatted (prettier) only)
7e2ab0c19da3bc3b  src/sync/clockSync.ts  <-  src/sync/clockSync.ts  (source sha 9a84d7d990cc65ae; changed: localTimeOf + scheduleAt added)
a111abe116646183  src/__tests__/session.test.ts  <-  src/__tests__/session.test.ts  (source sha a111abe116646183; byte-identical)
0279fcfa1349a2d2  src/__tests__/directlink.test.ts  <-  src/__tests__/directlink.test.ts  (source sha 0279fcfa1349a2d2; byte-identical)
1a062cf85ef57098  src/__tests__/roomModel.test.ts  <-  src/__tests__/roomModel.test.ts  (source sha 1a062cf85ef57098; byte-identical)
486d1de6a3b7e306  src/__tests__/netprobe.test.ts  <-  src/__tests__/netprobe.test.ts  (source sha 486d1de6a3b7e306; byte-identical)
d44823bfcb7b4ba0  src/__tests__/helpers/simulation.ts  <-  src/__tests__/helpers/simulation.ts  (source sha 9799d60d7d62c9fb; changed: createMediaWire installs on any object (no ShareController type import))
20cc781a7a53e7cb  src/__tests__/clockSync.test.ts  <-  src/__tests__/sync.test.ts  (source sha 192e4cd5363f2f6d; changed: the "clock sync" describe of sync.test.ts (drift controller tests stay in watch-together))
51b9ff878a1e0704  src/__tests__/failureHandling.test.ts  <-  src/__tests__/failureHandling.test.ts  (source sha 80c3cf2bb54d3664; changed: UI-3, UI-9, UI-2 describes; the UI-8 chat describe stays in watch-together)
b0d44cb1fc722679  src/__tests__/resilience.test.ts  <-  src/__tests__/resilience.test.ts  (source sha a1278e2a595e55ee; changed: one test from resilience.test.ts + one from control.test.ts, bodies unchanged, worlds without ShareController)
b0d44cb1fc722679  src/__tests__/resilience.test.ts  <-  src/__tests__/control.test.ts  (source sha 62ab69ecba83cf01; changed: one test from resilience.test.ts + one from control.test.ts, bodies unchanged, worlds without ShareController)
```

Adapted from @theclearsky/easy-folder-management-ui (same author, MIT):

```
9ab295bb5441b1fb  src/room/keyValueStore.ts  <-  src/core/keyValueStore.ts  (source sha 9a85e6744ac1e457; KeyValueStore + IndexedDB/memory stores, same IndexedDB layout)
```

New in this package (no source): `src/index.ts`, `src/react/index.ts`, `src/room/channel.ts`, `src/room/peerRoom.ts`,
`src/room/logger.ts` (`maskIp` is watch-together's `debuglog/log.ts` function), `src/room/logBuffer.ts` (0.0.3; the ring buffer, text dump and console capture follow watch-together's `debuglog/log.ts`, as one instance per call), `src/room/storage.ts`,
`src/room/streamStats.ts`, `src/__tests__/peerRoom.test.ts`, `src/__tests__/scheduleAt.test.ts`,
`src/__tests__/storage.test.ts`, `src/__tests__/roomCode.test.ts`, `src/__tests__/leaveEnd.test.ts`,
`src/__tests__/quietClose.test.ts`, `src/__tests__/streamStats.test.ts`, `src/__tests__/relayBackoff.test.ts`, `src/__tests__/restartTransport.test.ts`, `src/__tests__/rescueRetry.test.ts`, `src/__tests__/pageShown.test.ts`, `src/__tests__/logBuffer.test.ts`, `src/__tests__/restartNotice.test.ts`, `scripts/check-dist.ts` (extends
easy-folder-management-ui's).
