/**
 * This network's NatProfile, measured with the shared src/nat probe and kept
 * for a while (a network rarely changes; `invalidate` on online/offline).
 */
import { runProbe } from '../nat/probe';
import type { Logger, NatProfile } from './types';

const DEFAULT_TTL_MS = 10 * 60_000;

async function measureProfile(log: Logger): Promise<NatProfile> {
  const started = performance.now();
  const report = await runProbe('auto', () => {}, { sequenceCount: 12 });
  const profile: NatProfile = {
    mapping: report.mapping.kind,
    ports: report.sequence.kind,
    min: report.sequence.min,
    max: report.sequence.max,
    delta: report.sequence.step ?? report.sequence.medianDelta,
    ipv6: report.ipv6,
  };
  log('profile measured', {
    ...profile,
    ms: Math.round(performance.now() - started),
    servers: report.servers.map((s) => `${s.url}:${s.v4 ? '4' : ''}${s.v6 ? '6' : ''}${s.alive ? '' : 'dead'}`),
    ports: report.raw.sequence.map((c) => c.port),
    crossDeltas: report.mapping.crossDeltas,
  });
  return profile;
}

type ProfileCache = { get(): Promise<NatProfile | null>; invalidate(): void };

/** One measurement shared by every caller; null if measuring failed. */
function createProfileCache(log: Logger, ttlMs = DEFAULT_TTL_MS, measure = measureProfile): ProfileCache {
  let current: { at: number; value: Promise<NatProfile | null> } | null = null;
  const invalidate = () => {
    current = null;
  };
  if (typeof window !== 'undefined') {
    window.addEventListener('online', invalidate);
    window.addEventListener('offline', invalidate);
    // A wifi <-> mobile data switch fires neither online nor offline.
    (navigator as Navigator & { connection?: EventTarget }).connection?.addEventListener?.('change', invalidate);
  }
  return {
    get() {
      if (!current || Date.now() - current.at > ttlMs) {
        const entry: { at: number; value: Promise<NatProfile | null> } = {
          at: Date.now(),
          value: measure(log).then(
            (profile) => {
              // No server answered: most likely measured mid network switch.
              // Never keep that; measure again next time.
              if (profile.mapping === 'no-udp' && current === entry) current = null;
              return profile;
            },
            (error: unknown) => {
              log('profile failed', { error: String(error) });
              if (current === entry) current = null;
              return null;
            },
          ),
        };
        current = entry;
      }
      return current.value;
    },
    invalidate,
  };
}

export { createProfileCache, measureProfile };
export type { ProfileCache };
