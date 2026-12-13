/**
 * @theclearsky/easy-peer-room — serverless browser-to-browser rooms.
 *
 * Importing this module has NO side effects: no socket, timer, probe or
 * storage access happens until a room is created or joined.
 *
 *   createPeerRoom      the batteries-included room (start here)
 *   createChannel       typed messages on a room
 *   RoomSession         the room itself (owner approval, signed state, presence, …)
 *   transports          Trystero WebRTC, the encrypted Nostr bus, the direct-link rescue
 *   clock sync          offset / RTT estimates and scheduling in room time
 */

// ── the easy way ──────────────────────────────────────────────────────────
export { createPeerRoom, PeerRoom } from './room/peerRoom';
export type { ClockSync, PeerEvent, PeerRoomOptions, StreamMeta, StreamSend, StreamStats } from './room/peerRoom';
export { createChannel } from './room/channel';
export { recentJitterMs } from './room/streamStats';
export type { Channel, ChannelHost, MessageMeta, MessageSchema } from './room/channel';

// ── the room ──────────────────────────────────────────────────────────────
export { HANDSHAKE_TIMEOUT_MS, RoomSession } from './room/session';
export type { JoinRequest, MakeRescue, PeerGoneReason, Rescue, RescueDeps, RoomEvents, RoomSnapshot, RoomStatus, StoredRoom } from './room/session';
export { canApprove, canShare, createRoom, isMember, isNewer, roomReducer, RoomRuleError, shareRuleOf, successorOf } from './room/roomModel';
export type { Member, MemberId, PendingRequest, RoomAction, RoomState, ShareRule } from './room/roomModel';
export {
  DEFAULT_NAMESPACE,
  inviteLink,
  isRoomCode,
  newRoomCode,
  normalizeRoomCode,
  parseRoomInput,
  transportPassword,
  transportRoomId,
} from './room/roomCode';

// ── identity and signatures ───────────────────────────────────────────────
export { createEphemeralIdentity, loadIdentity, memberIdOf, verifySignature } from './room/identity';
export type { Identity } from './room/identity';
export { openSigned, seal } from './room/signed';
export type { Signed } from './room/signed';
export { canonicalJson, fromBase64Url, randomToken, toBase64Url, utf8 } from './room/encoding';

// ── storage (injectable) ──────────────────────────────────────────────────
export { createIndexedDbStore, createMemoryStore } from './room/keyValueStore';
export type { KeyValueStore } from './room/keyValueStore';
export { createLocalPreferences, createMemoryPreferences, createMemoryRoomStorage, createSessionRoomStorage } from './room/storage';
export type { PreferenceStore, RoomStorage } from './room/storage';
export { checkRelay, createRelaySettings, relayUrls, validateRelay } from './room/relaySettings';
export type { RelaySetting, RelaySettings } from './room/relaySettings';

// ── transports ────────────────────────────────────────────────────────────
export { createMemoryNetwork, createTrysteroTransport, netModeFromUrl, trysteroTransport } from './room/transport';
export type {
  HandshakeReceive,
  HandshakeSend,
  JoinTransport,
  NetMode,
  RelayServer,
  TransportCallbacks,
  TransportRoom,
  TrysteroTransportOptions,
} from './room/transport';
export { createMemoryBusNetwork, createNostrBus, DEFAULT_NOSTR_RELAYS } from './room/relayBus';
export type { Bus, BusHandlers, JoinBus, NostrBusOptions } from './room/relayBus';
export { mergeTransports } from './room/mergeTransports';
export { createLinkRoom } from './room/linkRoom';
export type { LinkRoom, MediaRoom } from './room/linkRoom';
export { createRescueFactory, DEFAULT_RESCUE_CONFIG, rescueConfigFromUrl } from './room/linkRescue';
export type { RescueConfig, RescueFactoryOptions } from './room/linkRescue';
export { getLinkStatus, linkStatusVersion, setLinkStatus, subscribeLinkStatus } from './room/linkStatus';
export type { LinkStatus } from './room/linkStatus';

// ── the direct link and the NAT probe ─────────────────────────────────────
export { CHANNEL_LABEL, connectLink, createProfileCache, LINK_ICE_SERVERS, LinkError, measureProfile, planLink } from './directlink';
export type { ConnectOptions, LinkMessage, LinkPlan, LinkResult, LinkSignal, Logger as LinkLogger, NatProfile, ProfileCache } from './directlink';
export { runBurst, runProbe, STUN_SERVERS } from './nat/probe';
export { BLOCK_MAX_SPAN, classifyMapping, classifyPorts, parseCandidate, SEQUENTIAL_MAX_STEP, verdictLines } from './nat/analyze';
export type { BurstResult, Candidate, MappingVerdict, PortPattern, ProbeReport, Tone, VerdictLine } from './nat/analyze';

// ── clock sync ────────────────────────────────────────────────────────────
export { ClockEstimate, clockSample, localTimeOf, scheduleAt } from './sync/clockSync';
export type { ClockSample, ScheduleOptions } from './sync/clockSync';

// ── diagnostics ───────────────────────────────────────────────────────────
export { maskIp, noopLogger } from './room/logger';
export type { PeerRoomLogger } from './room/logger';
export { createLogBuffer } from './room/logBuffer';
export type { LogBuffer, LogBufferOptions, LogEntry } from './room/logBuffer';
