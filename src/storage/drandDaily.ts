import { PROGRESS_CARS } from '../content/cars';
import { ALL_TRACKS } from '../content/tracks';
import { stripTrailingSlashes } from '../sim/codecUtils';
import { sha256Bytes, sha256Hex } from '../sim/sha256';
import type { CarSpec, TrackDefinition } from '../sim/types';

/**
 * League of Entropy (`drand`) Quicknet public unchained randomness beacon (3-second rounds, CORS: *).
 * Publicly verifiable by every browser on earth with zero backend server owned by Blue Sky Circuit!
 */
export const DRAND_QUICKNET_CHAIN_HASH =
  '52db9ba70e0cc0f6eaf7803dd07447a1f5477735fd3f661792ba94600c84e971';
export const DRAND_QUICKNET_GENESIS_SEC = 1692803367;
export const DRAND_QUICKNET_PERIOD_SEC = 3;

const DRAND_MIRRORS = [
  'https://api.drand.sh',
  'https://api2.drand.sh',
  'https://drand.cloudflare.com',
];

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

export function getUtcDateString(nowMs = Date.now()): string {
  const d = new Date(nowMs);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

export function computeDailyDrandRound(nowMs = Date.now()): {
  dateUtc: string;
  round: number;
  utcMidnightSec: number;
  nextRolloverMs: number;
} {
  const d = new Date(nowMs);
  const utcMidnightMs = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), 0, 0, 0);
  const utcMidnightSec = Math.floor(utcMidnightMs / 1000);
  const round = Math.max(
    1,
    Math.floor((utcMidnightSec - DRAND_QUICKNET_GENESIS_SEC) / DRAND_QUICKNET_PERIOD_SEC) + 1,
  );
  return {
    dateUtc: getUtcDateString(nowMs),
    round,
    utcMidnightSec,
    nextRolloverMs: utcMidnightMs + 86_400_000,
  };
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
  const mirrors = overrideBaseUrl ? [overrideBaseUrl] : DRAND_MIRRORS;
  for (const base of mirrors) {
    const clean = stripTrailingSlashes(base);
    const url = `${clean}/${DRAND_QUICKNET_CHAIN_HASH}/public/${round}`;
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(4000) });
      if (!res.ok) continue;
      const body = (await res.json()) as { round?: number; randomness?: string };
      if (
        body.round === round &&
        typeof body.randomness === 'string' &&
        /^[0-9a-f]{64}$/i.test(body.randomness)
      ) {
        return { round: body.round, randomness: body.randomness.toLowerCase() };
      }
    } catch {
      // try next mirror
    }
  }
  return null;
}

/**
 * Resolve today's cryptographically time-anchored Daily Circuit Challenge.
 * Uses localStorage daily cache -> live drand quicknet beacon -> offline deterministic fallback.
 */
export async function loadTodayDailyChallenge(opts?: {
  nowMs?: number;
  drandBaseUrl?: string;
}): Promise<DailyChallengeInfo> {
  const { dateUtc, round, nextRolloverMs } = computeDailyDrandRound(opts?.nowMs ?? Date.now());

  // 1. Check same-day localStorage cache (only when using default live mirrors)
  if (!opts?.drandBaseUrl && typeof localStorage !== 'undefined') {
    try {
      const raw = localStorage.getItem(DAILY_CACHE_KEY);
      if (raw) {
        const cached = JSON.parse(raw) as { dateUtc?: string; round?: number; randomness?: string };
        if (
          cached.dateUtc === dateUtc &&
          cached.round === round &&
          typeof cached.randomness === 'string' &&
          /^[0-9a-f]{64}$/.test(cached.randomness)
        ) {
          return deriveDailyChallengeFromBeacon(
            dateUtc,
            round,
            cached.randomness,
            true,
            nextRolloverMs,
          );
        }
      }
    } catch {
      // ignore storage errors
    }
  }

  // 2. Live drand League of Entropy beacon fetch
  const live = await fetchDrandRound(round, opts?.drandBaseUrl);
  if (live) {
    if (!opts?.drandBaseUrl && typeof localStorage !== 'undefined') {
      try {
        localStorage.setItem(
          DAILY_CACHE_KEY,
          JSON.stringify({ dateUtc, round: live.round, randomness: live.randomness }),
        );
      } catch {
        // ignore quota
      }
    }
    return deriveDailyChallengeFromBeacon(
      dateUtc,
      live.round,
      live.randomness,
      true,
      nextRolloverMs,
    );
  }

  // 3. Offline deterministic fallback (marked `anchored: false`)
  const offlineHex = sha256Hex(`BSC-OFFLINE-DAILY|${dateUtc}|${round}`);
  return deriveDailyChallengeFromBeacon(dateUtc, round, offlineHex, false, nextRolloverMs);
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
