import {
  DRAND_QUICKNET_GENESIS_SEC,
  DRAND_QUICKNET_PERIOD_SEC,
  fetchDailyDrandBeacon,
  fetchDrandRound as skyFetchDrandRound,
  getUtcDateString,
} from '@mike10010100/skygame-atproto/drand';
import { PROGRESS_CARS } from '../content/cars';
import { ALL_TRACKS } from '../content/tracks';
import { sha256Bytes, sha256Hex } from '../sim/sha256';
import type { CarSpec, TrackDefinition } from '../sim/types';

export {
  computeDailyDrandRound,
  DRAND_QUICKNET_CHAIN_HASH,
  DRAND_QUICKNET_GENESIS_SEC,
  DRAND_QUICKNET_PERIOD_SEC,
  getUtcDateString,
} from '@mike10010100/skygame-atproto/drand';

const DAILY_CACHE_KEY = 'bsc_drand_daily_cache_v1';

export interface DailyChallengeInfo {
  dateUtc: string; // e.g. "2026-12-24"
  round: number; // exact drand quicknet round at 00:00:00 UTC
  randomness: string; // 64-char hex beacon output
  anchored: boolean; // true when fetched from live drand beacon; false if offline fallback
  /** Cryptographic anchor string bound into BSC2 ExecutionChainHasher H_0 ("drand:<round>:<16hex>") */
  anchor: string;
  track: TrackDefinition;
  car: CarSpec;
  nextRolloverMs: number;
}

/**
 * Deterministically map a drand beacon randomness hex string into today's (track, car, anchor).
 */
export function deriveDailyChallengeFromBeacon(
  dateUtc: string,
  round: number,
  randomnessHex: string,
  anchored: boolean,
  nextRolloverMs: number,
): DailyChallengeInfo {
  const trBytes = sha256Bytes(
    new TextEncoder().encode(`BSC-DAILY-TRACK|${round}|${randomnessHex}`),
  );
  const carBytes = sha256Bytes(new TextEncoder().encode(`BSC-DAILY-CAR|${round}|${randomnessHex}`));
  const trIdx = new DataView(trBytes.buffer).getUint32(0, false) % ALL_TRACKS.length;
  const carIdx = new DataView(carBytes.buffer).getUint32(0, false) % PROGRESS_CARS.length;
  const track = ALL_TRACKS[trIdx];
  const car = PROGRESS_CARS[carIdx];
  const anchor = `drand:${round}:${randomnessHex.slice(0, 16)}`;

  return {
    dateUtc,
    round,
    randomness: randomnessHex,
    anchored,
    anchor,
    track,
    car,
    nextRolloverMs,
  };
}

/**
 * Fetch a specific drand quicknet round directly from League of Entropy CORS mirrors (or optional override URL).
 */
export async function fetchDrandRound(
  round: number,
  overrideBaseUrl?: string,
): Promise<{ round: number; randomness: string } | null> {
  return skyFetchDrandRound(round, { overrideBaseUrl });
}

/**
 * Resolve today's cryptographically time-anchored Daily Circuit Challenge.
 * Uses localStorage daily cache -> live drand quicknet beacon -> offline deterministic fallback.
 */
export async function loadTodayDailyChallenge(opts?: {
  nowMs?: number;
  drandBaseUrl?: string;
}): Promise<DailyChallengeInfo> {
  const beacon = await fetchDailyDrandBeacon({
    nowMs: opts?.nowMs,
    overrideBaseUrl: opts?.drandBaseUrl,
    cacheKey: DAILY_CACHE_KEY,
    fallbackHex: (round, dateUtc) => sha256Hex(`BSC-OFFLINE-DAILY|${dateUtc}|${round}`),
  });
  return deriveDailyChallengeFromBeacon(
    beacon.dateUtc,
    beacon.round,
    beacon.randomness,
    beacon.anchored,
    beacon.nextRolloverMs,
  );
}

/**
 * Independently verify a claimed `drand:<round>:<16hex>` anchor against the immutable drand archive!
 */
export async function verifyDrandAnchor(
  anchor: string,
  overrideBaseUrl?: string,
): Promise<{ ok: boolean; round?: number; dateUtc?: string }> {
  const m = anchor.match(/^drand:(\d+):([0-9a-f]{16})$/);
  if (!m) return { ok: false };
  const round = Number(m[1]);
  const prefix = m[2];
  if (!Number.isSafeInteger(round) || round < 1) return { ok: false };
  const live = await fetchDrandRound(round, overrideBaseUrl);
  if (!live || !live.randomness.startsWith(prefix)) return { ok: false };
  const roundSec = DRAND_QUICKNET_GENESIS_SEC + (round - 1) * DRAND_QUICKNET_PERIOD_SEC;
  return { ok: true, round, dateUtc: getUtcDateString(roundSec * 1000) };
}
