export { connectLink, CHANNEL_LABEL } from './connector';
export type { ConnectOptions } from './connector';
export { planLink } from './plan';
export { createProfileCache, measureProfile } from './profile';
export type { ProfileCache } from './profile';
export { LinkError } from './types';
export type { LinkMessage, LinkPlan, LinkResult, LinkSignal, Logger, NatProfile } from './types';

/** STUN servers with IPv4 AND IPv6 addresses (IPv6 public addresses only show
 *  through an IPv6-reachable server). Twilio first: fastest on IPv4-only. */
export const LINK_ICE_SERVERS: RTCIceServer[] = [
  { urls: 'stun:global.stun.twilio.com:3478' },
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun.cloudflare.com:3478' },
];
