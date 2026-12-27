import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ALL_CARS, PROGRESS_CARS } from '../src/content/cars';
import { ALL_TRACKS } from '../src/content/tracks';
import { crc32, deflateRaw, toBase64Url } from '../src/sim/codecUtils';
import { TrackSpline } from '../src/sim/spline';
import {
  SIM_VERSION,
  type CarSpec,
  type CarState,
  type GhostReplayData,
  type GhostSample,
  type TrackDefinition,
} from '../src/sim/types';
import {
  computeDailyDrandRound,
  deriveDailyChallengeFromBeacon,
  DRAND_QUICKNET_CHAIN_HASH,
  DRAND_QUICKNET_GENESIS_SEC,
  DRAND_QUICKNET_PERIOD_SEC,
  fetchDrandRound,
  getUtcDateString,
  loadTodayDailyChallenge,
  verifyDrandAnchor,
} from '../src/storage/drandDaily';
import {
  buildAtUriGhostShareUrl,
  buildGhostShareUrl,
  computeGhostDeltaMs,
  computeLapVerificationHash,
  decodeGhostCode,
  encodeGhostCode,
  extractGhostCodeFromHash,
  extractGhostTargetFromHash,
  GHOST_CODE_PREFIX,
  GHOST_SAMPLE_HZ,
  GhostRecorder,
  sampleGhostAtTime,
  synthesizeParGhost,
} from '../src/storage/ghostCodec';
import {
  clearRefereeKeyCache,
  isValidRefereeUrl,
  parseRefereeStamp,
  REFEREE_STAMP_PREFIX,
  startRefereeSession,
  submitRefereeVerification,
  verifyRefereeStamp,
  type RefereeSessionChallenge,
  type RefereeStampPayload,
} from '../src/storage/refereeClient';
import {
  applyRaceProgression,
  CHAMPIONSHIP_POINTS,
  createChampionshipSession,
  createDefaultSaveData,
  deserializeSaveData,
  evaluateParMedal,
  finalizeChampionshipCup,
  loadSaveData,
  medalRank,
  persistSaveData,
  pointsForPosition,
  recordChampionshipRound,
  serializeSaveData,
} from '../src/storage/saveData';
import {
  DEFAULT_REFEREE_URL,
  DEFAULT_SETTINGS,
  loadLocalBestRecords,
  loadSettings,
  saveLocalLapRecord,
  saveSettings,
} from '../src/storage/settings';
import { APP_VERSION, ClientErrorTelemetry } from '../src/storage/telemetry';

function createStorageMock(opts?: {
  throwOnGet?: boolean;
  throwOnSet?: boolean;
}): Storage & { store: Map<string, string> } {
  const store = new Map<string, string>();
  return {
    store,
    get length() {
      return store.size;
    },
    clear() {
      store.clear();
    },
    getItem(key: string) {
      if (opts?.throwOnGet) throw new Error('storage read error');
      return store.has(key) ? (store.get(key) ?? null) : null;
    },
    key(index: number) {
      return Array.from(store.keys())[index] ?? null;
    },
    removeItem(key: string) {
      store.delete(key);
    },
    setItem(key: string, value: string) {
      if (opts?.throwOnSet) throw new Error('storage write error');
      store.set(key, value);
    },
  };
}

function makeRawGhostEnvelope(
  headerBytes: Uint8Array,
  payloadBytes: Uint8Array,
  overrideHeaderLen?: number,
): string {
  const bodyLen = 2 + headerBytes.byteLength + payloadBytes.byteLength;
  const full = new Uint8Array(bodyLen + 4);
  const view = new DataView(full.buffer);
  view.setUint16(0, overrideHeaderLen ?? headerBytes.byteLength, true);
  full.set(headerBytes, 2);
  full.set(payloadBytes, 2 + headerBytes.byteLength);
  view.setUint32(bodyLen, crc32(full.subarray(0, bodyLen)), true);
  return `${GHOST_CODE_PREFIX}${toBase64Url(full)}`;
}

function makeMockCarState(overrides: Partial<CarState> = {}): CarState {
  return {
    s: 0,
    d: 0,
    yOffset: 0,
    psi: 0,
    steerVisual: 0,
    lap: 1,
    lastLapMs: null,
    sectorTimesMs: [8000, 16000, 24000],
    finished: false,
    ...overrides,
  } as CarState;
}

function makeJsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

async function createSignedStamp(
  payload: RefereeStampPayload,
  keyPair: CryptoKeyPair,
): Promise<{ stamp: string; jwk: JsonWebKey }> {
  const payloadB64 = toBase64Url(new TextEncoder().encode(JSON.stringify(payload)));
  const payloadBytes = new TextEncoder().encode(payloadB64);
  const sigBuf = await crypto.subtle.sign('Ed25519', keyPair.privateKey, payloadBytes);
  const sigB64 = toBase64Url(new Uint8Array(sigBuf));
  const jwk = await crypto.subtle.exportKey('jwk', keyPair.publicKey);
  return { stamp: `${REFEREE_STAMP_PREFIX}${payloadB64}.${sigB64}`, jwk };
}

function stubBrowserEnv(opts: {
  hostname?: string;
  userAgent?: string;
  sendBeacon?: (url: string, data?: BodyInit | null) => boolean;
}) {
  const listeners = new Map<string, Array<(ev: unknown) => void>>();
  const mockWindow = {
    location: { hostname: opts.hostname ?? 'circuit.mike10010100.com' },
    innerWidth: 1920,
    innerHeight: 1080,
    addEventListener(type: string, fn: (ev: unknown) => void) {
      const list = listeners.get(type) ?? [];
      list.push(fn);
      listeners.set(type, list);
    },
  };
  vi.stubGlobal('window', mockWindow);
  vi.stubGlobal('navigator', {
    userAgent:
      opts.userAgent ??
      'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36',
    ...(opts.sendBeacon ? { sendBeacon: opts.sendBeacon } : {}),
  });
  return { listeners };
}

afterEach(() => {
  clearRefereeKeyCache();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

// ==================== 1. GHOST CODEC ====================

describe('ghostCodec: GhostRecorder, BSC1 codec, interpolation, par ghost, delta & hashes', () => {
  const track = ALL_TRACKS[0];
  const spline = new TrackSpline(track);

  it('records 20 Hz laps across lap transitions, final checkered flags, resets, and short-lap guards', () => {
    const rec = new GhostRecorder(track.id, 'vectra-f94', '');

    // Pre-start (lap < 1) resets state and emits nothing
    expect(rec.recordStep(makeMockCarState({ lap: 0, s: 0 }), 1 / 120)).toBeNull();

    // Advance 120 Hz steps for 0.6s (12 samples at 20 Hz, verifying 6 * (1/120) IEEE-754 drift guard)
    const car = makeMockCarState({
      lap: 1,
      s: 10,
      d: 1.2,
      yOffset: 0.2,
      psi: 0.05,
      steerVisual: -0.3,
    });
    for (let i = 0; i < 72; i++) {
      car.s = 10 + i * 2;
      expect(rec.recordStep(car, 1 / 120)).toBeNull();
    }

    // Cross into lap 2 -> emits completed Lap 1 ghost with closing sample
    car.lap = 2;
    car.lastLapMs = 28_450;
    car.sectorTimesMs = [7100, 14200, 21300];
    car.s = 2;
    const lap1Ghost = rec.recordStep(car, 1 / 120);
    expect(lap1Ghost).not.toBeNull();
    expect(lap1Ghost!.handle).toBe('YOU');
    expect(lap1Ghost!.lapMs).toBe(28_450);
    expect(lap1Ghost!.sectorMs).toEqual([7100, 14200, 21300]);
    expect(lap1Ghost!.hz).toBe(GHOST_SAMPLE_HZ);
    expect(lap1Ghost!.samples.length).toBeGreaterThanOrEqual(12);

    // Accumulate >=10 samples on lap 2, then flip car.finished without incrementing car.lap
    for (let i = 0; i < 66; i++) {
      car.s = 20 + i * 3;
      expect(rec.recordStep(car, 1 / 120)).toBeNull();
    }
    car.finished = true;
    car.lastLapMs = 27_900;
    const finalGhost = rec.recordStep(car, 1 / 120);
    expect(finalGhost).not.toBeNull();
    expect(finalGhost!.lapMs).toBe(27_900);

    // Subsequent calls after finishedCaptured remain null until reset()
    expect(rec.recordStep(car, 1 / 120)).toBeNull();

    // Short-lap (<10 samples) and null lastLapMs guards on fresh recorders
    rec.reset();
    const shortCar = makeMockCarState({ lap: 1, s: 5 });
    expect(rec.recordStep(shortCar, 1 / 120)).toBeNull();
    shortCar.lap = 2;
    shortCar.lastLapMs = 500;
    expect(rec.recordStep(shortCar, 1 / 120)).toBeNull();

    rec.reset();
    const freshCar = makeMockCarState({ lap: 1, s: 5 });
    for (let i = 0; i < 66; i++) {
      freshCar.s = 5 + i * 2;
      expect(rec.recordStep(freshCar, 1 / 120)).toBeNull();
    }
    freshCar.lap = 2;
    freshCar.lastLapMs = null; // null lastLapMs must not emit
    expect(rec.recordStep(freshCar, 1 / 120)).toBeNull();
  });

  it('round-trips compressed and uncompressed BSC1 ghost codes with wrap-safe delta quantization', async () => {
    const samples: GhostSample[] = [
      { s: spline.totalLength - 10, d: -5.25, yOffset: 0, psi: 3.1, steer: -1 },
      { s: 5.5, d: 3.75, yOffset: 1.4, psi: -3.05, steer: 0.5 },
      { s: 40.2, d: 0.0, yOffset: 0.08, psi: 0.12, steer: 1 },
      { s: 75.8, d: -1.5, yOffset: 0, psi: -0.25, steer: 0 },
    ];
    const ghost: GhostReplayData = {
      version: 1,
      trackId: track.id,
      carId: 'vectra-f94',
      lapMs: 25_123.6,
      sectorMs: [6200.4, 12500.7, 19000.2],
      handle: 'very-long-handle-that-exceeds-24-chars.bsky.social',
      simVersion: SIM_VERSION,
      hz: GHOST_SAMPLE_HZ,
      samples,
    };

    const code = await encodeGhostCode(ghost);
    expect(code.startsWith(GHOST_CODE_PREFIX)).toBe(true);

    // Decode raw code and URL-wrapped #ghost=BSC1:...
    const decoded = await decodeGhostCode(`  https://circuit.example/#ghost=${code}  `);
    expect(decoded.trackId).toBe(track.id);
    expect(decoded.carId).toBe('vectra-f94');
    expect(decoded.lapMs).toBe(25_124);
    expect(decoded.sectorMs).toEqual([6200, 12501, 19000]);
    expect(decoded.handle).toHaveLength(24);
    expect(decoded.samples).toHaveLength(samples.length);
    expect(decoded.samples[0].s).toBeCloseTo(samples[0].s, 0);
    expect(decoded.samples[1].s).toBeCloseTo(samples[1].s, 1);
    expect(decoded.samples[1].d).toBeCloseTo(samples[1].d, 2);
    expect(decoded.samples[1].yOffset).toBeCloseTo(samples[1].yOffset, 1);
    expect(decoded.samples[0].psi).toBeCloseTo(samples[0].psi, 2);
    expect(decoded.samples[0].steer).toBeCloseTo(-1, 2);

    // Uncompressed fallback (z = 0) when CompressionStream is unavailable
    vi.stubGlobal('CompressionStream', undefined);
    const rawCode = await encodeGhostCode({ ...ghost, handle: '', simVersion: '', hz: 0 });
    const decodedRaw = await decodeGhostCode(rawCode);
    expect(decodedRaw.handle).toBe('RACER');
    expect(decodedRaw.simVersion).toBe(SIM_VERSION);
    expect(decodedRaw.hz).toBe(GHOST_SAMPLE_HZ);
    expect(decodedRaw.samples).toHaveLength(samples.length);
  });

  it('rejects invalid encode inputs and malformed, tampered, truncated, bad-version, or oversized BSC1 codes', async () => {
    const validSample: GhostSample = { s: 0, d: 0, yOffset: 0, psi: 0, steer: 0 };
    const baseGhost: GhostReplayData = {
      version: 1,
      trackId: track.id,
      carId: 'vectra-f94',
      lapMs: 25_000,
      sectorMs: [8000, 16000, 20000],
      handle: 'TEST',
      simVersion: SIM_VERSION,
      hz: GHOST_SAMPLE_HZ,
      samples: [validSample, { ...validSample, s: 10 }],
    };

    await expect(encodeGhostCode({ ...baseGhost, trackId: '' })).rejects.toThrow(
      /invalid or empty/i,
    );
    await expect(encodeGhostCode({ ...baseGhost, carId: '' })).rejects.toThrow(/invalid or empty/i);
    await expect(encodeGhostCode({ ...baseGhost, lapMs: 0 })).rejects.toThrow(/invalid or empty/i);
    await expect(encodeGhostCode({ ...baseGhost, samples: [validSample] })).rejects.toThrow(
      /invalid or empty/i,
    );

    const goodCode = await encodeGhostCode(baseGhost);

    // Bad prefix & bad Base64URL & truncated
    await expect(decodeGhostCode('BSC2:abcdef')).rejects.toThrow(/must start with/i);
    await expect(decodeGhostCode('BSC1:@@@invalid@@@')).rejects.toThrow(/invalid Base64URL/i);
    await expect(decodeGhostCode(`BSC1:${toBase64Url(new Uint8Array(8))}`)).rejects.toThrow(
      /truncated/i,
    );

    // CRC tamper
    const tampered = goodCode.slice(0, -3) + (goodCode.endsWith('AAA') ? 'BBB' : 'AAA');
    await expect(decodeGhostCode(tampered)).rejects.toThrow(/checksum failed/i);

    // Invalid headerLen (< 10 and > bodyLen - 2)
    const tinyHdr = makeRawGhostEnvelope(new Uint8Array(20), new Uint8Array(16), 4);
    await expect(decodeGhostCode(tinyHdr)).rejects.toThrow(/header length is invalid/i);
    const hugeHdr = makeRawGhostEnvelope(new Uint8Array(20), new Uint8Array(16), 999);
    await expect(decodeGhostCode(hugeHdr)).rejects.toThrow(/header length is invalid/i);

    // Malformed JSON header
    const badJson = makeRawGhostEnvelope(
      new TextEncoder().encode('{not-json!!'),
      new Uint8Array(16),
    );
    await expect(decodeGhostCode(badJson)).rejects.toThrow(/header JSON is malformed/i);

    // Metadata validation failures: bad version, wrong hz, n < 2, n > 20000, lapMs <= 0
    for (const badHeader of [
      { v: 2, t: 'x', c: 'y', l: 1000, sec: [], h: 'A', sv: SIM_VERSION, hz: 20, n: 2, z: 0 },
      { v: 1, t: 'x', c: 'y', l: 1000, sec: [], h: 'A', sv: SIM_VERSION, hz: 60, n: 2, z: 0 },
      { v: 1, t: 'x', c: 'y', l: 1000, sec: [], h: 'A', sv: SIM_VERSION, hz: 20, n: 1, z: 0 },
      { v: 1, t: 'x', c: 'y', l: 1000, sec: [], h: 'A', sv: SIM_VERSION, hz: 20, n: 20001, z: 0 },
      { v: 1, t: 'x', c: 'y', l: -5, sec: [], h: 'A', sv: SIM_VERSION, hz: 20, n: 2, z: 0 },
    ]) {
      const code = makeRawGhostEnvelope(
        new TextEncoder().encode(JSON.stringify(badHeader)),
        new Uint8Array(16),
      );
      await expect(decodeGhostCode(code)).rejects.toThrow(/metadata failed validation/i);
    }

    // Sample byte length mismatch (n=3 expects 24 bytes, give 16)
    const lenMismatchHdr = {
      v: 1,
      t: 'x',
      c: 'y',
      l: 1000,
      sec: 'bad',
      h: '',
      sv: '',
      hz: 20,
      n: 3,
      z: 0,
    };
    const mismatchCode = makeRawGhostEnvelope(
      new TextEncoder().encode(JSON.stringify(lenMismatchHdr)),
      new Uint8Array(16),
    );
    await expect(decodeGhostCode(mismatchCode)).rejects.toThrow(/byte length mismatch/i);

    // Sector sanitization + default handle ('GHOST') & simVersion fallback
    const dirtySecHdr = {
      v: 1,
      t: 'x',
      c: 'y',
      l: 1000,
      sec: [-10, 500.6, 700_000, 'nope', 900],
      h: '',
      sv: '',
      hz: 20,
      n: 2,
      z: 0,
    };
    const dirtySecCode = makeRawGhostEnvelope(
      new TextEncoder().encode(JSON.stringify(dirtySecHdr)),
      new Uint8Array(16),
    );
    const cleaned = await decodeGhostCode(dirtySecCode);
    expect(cleaned.sectorMs).toEqual([501, 900]);
    expect(cleaned.handle).toBe('GHOST');
    expect(cleaned.simVersion).toBe(SIM_VERSION);

    // Zip-bomb (> 192 KB decompressed) rejected by inflateRawBounded
    const bomb = new Uint8Array(200 * 1024);
    const { bytes: zippedBomb, compressed } = await deflateRaw(bomb);
    expect(compressed).toBe(true);
    const bombHdr = {
      v: 1,
      t: 'x',
      c: 'y',
      l: 25_000,
      sec: [],
      h: 'B',
      sv: SIM_VERSION,
      hz: 20,
      n: 2,
      z: 1,
    };
    const bombCode = makeRawGhostEnvelope(
      new TextEncoder().encode(JSON.stringify(bombHdr)),
      zippedBomb,
    );
    await expect(decodeGhostCode(bombCode)).rejects.toThrow(/maximum allowed size/i);
  });

  it('interpolates cleanly via sampleGhostAtTime across Catmull-Rom, closing tail, short ghosts, and wrap boundaries', () => {
    const L = spline.totalLength;
    const ghost: GhostReplayData = {
      version: 1,
      trackId: track.id,
      carId: 'vectra-f94',
      lapMs: 280, // lastRegularIdx = 4 -> 0.20s; closing tail in [0.20s, 0.28s) -> clamped lapSec=0.5s!
      sectorMs: [],
      handle: 'INTERP',
      simVersion: SIM_VERSION,
      hz: GHOST_SAMPLE_HZ,
      samples: [
        { s: L - 20, d: -2, yOffset: 0, psi: 3.0, steer: -0.5 },
        { s: L - 5, d: -1, yOffset: 0.5, psi: 3.1, steer: 0 },
        { s: 10, d: 1, yOffset: 1.0, psi: -3.05, steer: 0.5 },
        { s: 25, d: 2, yOffset: 0.2, psi: -2.9, steer: 0.8 },
        { s: 40, d: 0, yOffset: 0, psi: 0, steer: 0 },
        { s: 50, d: 0.5, yOffset: 0, psi: 0.1, steer: 0.2 },
      ],
    };

    // Negative timestamp clamps to 0
    const atNeg = sampleGhostAtTime(ghost, spline, -100);
    expect(atNeg.s).toBeCloseTo(L - 20, 2);
    expect(Number.isFinite(atNeg.pos.x)).toBe(true);

    // Mid-segment Catmull-Rom crossing start/finish (s wraps around L -> 0) and psi wraps across +/-PI
    const atWrap = sampleGhostAtTime(ghost, spline, 75); // fIdx = 1.5 -> between sample 1 (L-5) and sample 2 (10)
    expect(atWrap.s >= L - 10 || atWrap.s <= 15).toBe(true);
    expect(Math.abs(atWrap.psi)).toBeGreaterThan(2.5);
    expect(atWrap.yOffset).toBeGreaterThanOrEqual(0);
    expect(atWrap.steer).toBeGreaterThanOrEqual(-1);
    expect(atWrap.steer).toBeLessThanOrEqual(1);

    // Closing-tail linear interpolation branch (loopedSec >= 0.20s, lapSec = 0.5s)
    const atTail = sampleGhostAtTime({ ...ghost, lapMs: 600 }, spline, 400);
    expect(atTail.s).toBeGreaterThan(40);
    expect(atTail.s).toBeLessThan(50);

    // Wrapping past lapMs loops back cleanly
    const atLoop = sampleGhostAtTime({ ...ghost, lapMs: 600 }, spline, 675);
    expect(atLoop.s).toBeCloseTo(atWrap.s, 4);

    // Short 2-sample ghost uses linear fallback (maxIdx < 3)
    const shortGhost: GhostReplayData = {
      ...ghost,
      lapMs: 1000,
      samples: [
        { s: 0, d: 0, yOffset: 0, psi: 0, steer: 0 },
        { s: 40, d: 4, yOffset: 2, psi: 0.4, steer: 1 },
      ],
    };
    const atShortMid = sampleGhostAtTime(shortGhost, spline, 25);
    expect(atShortMid.d).toBeGreaterThanOrEqual(0);
    expect(atShortMid.yOffset).toBeGreaterThanOrEqual(0);
  });

  it('computes live split deltas with computeGhostDeltaMs and synthesizes bronze/silver/gold par ghosts', async () => {
    const goldGhost = synthesizeParGhost(spline, 'gold', 'vectra-f94');
    const silverGhost = synthesizeParGhost(spline, 'silver', 'vectra-f94');
    const bronzeGhost = synthesizeParGhost(spline, 'bronze', 'vectra-f94');

    expect(goldGhost.handle).toBe('GOLD PAR');
    expect(silverGhost.handle).toBe('SILVER PAR');
    expect(bronzeGhost.handle).toBe('BRONZE PAR');
    expect(goldGhost.lapMs).toBe(track.parTimesMs.gold);
    expect(silverGhost.lapMs).toBe(track.parTimesMs.silver);
    expect(bronzeGhost.lapMs).toBe(track.parTimesMs.bronze);
    expect(goldGhost.sectorMs).toHaveLength(3);
    expect(goldGhost.samples.length).toBeGreaterThan(20);

    // Par ghost round-trips cleanly through BSC1 codec
    const encodedPar = await encodeGhostCode(goldGhost);
    const decodedPar = await decodeGhostCode(encodedPar);
    expect(decodedPar.lapMs).toBe(goldGhost.lapMs);

    // computeGhostDeltaMs edge & wrap cases
    expect(
      computeGhostDeltaMs(
        { ...goldGhost, samples: goldGhost.samples.slice(0, 3) },
        100,
        5000,
        spline.totalLength,
      ),
    ).toBeNull();
    expect(computeGhostDeltaMs(goldGhost, 100, 0, spline.totalLength)).toBeNull();

    const aheadDelta = computeGhostDeltaMs(
      goldGhost,
      spline.totalLength * 0.5,
      1000,
      spline.totalLength,
    );
    expect(aheadDelta).not.toBeNull();
    expect(aheadDelta!).toBeLessThan(0);

    const behindDelta = computeGhostDeltaMs(
      goldGhost,
      spline.totalLength * 0.2,
      60_000,
      spline.totalLength,
    );
    expect(behindDelta!).toBeGreaterThan(0);

    // Wrap-around deltas (both forward wrap and backward delta) + beyond-end fallback
    const wrapGhost: GhostReplayData = {
      ...goldGhost,
      lapMs: 1000,
      samples: [
        { s: 980, d: 0, yOffset: 0, psi: 0, steer: 0 },
        { s: 10, d: 0, yOffset: 0, psi: 0, steer: 0 }, // delta = -970 -> +30
        { s: 990, d: 0, yOffset: 0, psi: 0, steer: 0 }, // delta = +980 -> -20 -> clamped 0
        { s: 50, d: 0, yOffset: 0, psi: 0, steer: 0 }, // delta = -940 -> +60
      ],
    };
    const pastEnd = computeGhostDeltaMs(wrapGhost, 500, 1250, 1000);
    expect(pastEnd).toBe(250);
  });

  it('computes deterministic verification hashes and extracts BSC1, BSC2, and at:// targets from hashes', () => {
    const h1 = computeLapVerificationHash(
      'riviera',
      'vectra-f94',
      24_500.4,
      SIM_VERSION,
      'BSC1:abc',
    );
    const h2 = computeLapVerificationHash(
      'riviera',
      'vectra-f94',
      24_500.2,
      SIM_VERSION,
      'BSC1:abc',
    );
    const h3 = computeLapVerificationHash('riviera', 'vectra-f94', 24_501, SIM_VERSION, 'BSC1:abc');
    expect(h1).toMatch(/^v1-[0-9a-f]{8}$/);
    expect(h1).toBe(h2);
    expect(h1).not.toBe(h3);

    expect(extractGhostCodeFromHash('')).toBeNull();
    expect(extractGhostCodeFromHash('#ghost=BSC1:Abc_123-xyz')).toBe('BSC1:Abc_123-xyz');
    expect(extractGhostCodeFromHash('foo=1&ghost=BSC1:Abc_123-xyz')).toBe('BSC1:Abc_123-xyz');

    expect(extractGhostTargetFromHash('')).toBeNull();
    expect(extractGhostTargetFromHash('#ghost=BSC1:abc123')).toEqual({
      kind: 'code',
      value: 'BSC1:abc123',
    });
    expect(extractGhostTargetFromHash('#ghost=BSC2:proof_99')).toEqual({
      kind: 'proof',
      value: 'BSC2:proof_99',
    });

    const atUri = 'at://did:plc:racer1/com.mike10010100.blueskycircuit.lap/3kabc';
    expect(extractGhostTargetFromHash(`#ghost=${atUri}`)).toEqual({ kind: 'aturi', value: atUri });
    expect(extractGhostTargetFromHash(`#ghost=${encodeURIComponent(atUri)}`)).toEqual({
      kind: 'aturi',
      value: atUri,
    });
    expect(extractGhostTargetFromHash('#ghost=at://did:plc:bad%E0%A4%A/col/rkey')).toEqual({
      kind: 'aturi',
      value: 'at://did:plc:bad%E0%A4%A/col/rkey',
    });
    expect(extractGhostTargetFromHash('#ghost=at%3A%2F%2Fbad%E0%A4%A')).toBeNull();
    expect(extractGhostTargetFromHash('#other=123')).toBeNull();

    expect(buildGhostShareUrl('BSC1:abc', 'https://circuit.example/app#old')).toBe(
      'https://circuit.example/app#ghost=BSC1:abc',
    );
    expect(buildAtUriGhostShareUrl(atUri, 'https://circuit.example/app#old')).toBe(
      `https://circuit.example/app#ghost=${atUri}`,
    );
    expect(buildGhostShareUrl('BSC1:abc')).toBe('http://localhost:5173/#ghost=BSC1:abc');
    vi.stubGlobal('window', { location: { href: 'https://race.test/#prev' } });
    expect(buildAtUriGhostShareUrl(atUri)).toBe(`https://race.test/#ghost=${atUri}`);
  });
});

// ==================== 2. SAVE DATA ====================

describe('saveData: progression, medals, cup championships & storage recovery', () => {
  it('scores championship positions, medal ranks, and par medal boundaries accurately', () => {
    expect(CHAMPIONSHIP_POINTS).toEqual([10, 6, 4, 3, 2, 1]);
    expect(pointsForPosition(1)).toBe(10);
    expect(pointsForPosition(6)).toBe(1);
    expect(pointsForPosition(0)).toBe(0);
    expect(pointsForPosition(-1)).toBe(0);
    expect(pointsForPosition(7)).toBe(0);

    expect(medalRank('gold')).toBe(3);
    expect(medalRank('silver')).toBe(2);
    expect(medalRank('bronze')).toBe(1);
    expect(medalRank('none')).toBe(0);

    const par = { gold: 25_000, silver: 28_000, bronze: 32_000 };
    expect(evaluateParMedal(25_000, par)).toBe('gold');
    expect(evaluateParMedal(25_001, par)).toBe('silver');
    expect(evaluateParMedal(28_000, par)).toBe('silver');
    expect(evaluateParMedal(32_000, par)).toBe('bronze');
    expect(evaluateParMedal(32_001, par)).toBe('none');
  });

  it('creates default saves across full catalog, custom progress cars, non-progress fallback, and empty catalogs', () => {
    const def = createDefaultSaveData(ALL_TRACKS, ALL_CARS);
    expect(def.version).toBe(1);
    expect(def.unlockedTrackIds).toEqual([ALL_TRACKS[0].id]);
    expect(def.unlockedCarIds).toEqual([
      'corsa-stratos',
      'banzai-rspec',
      'rallye-delta',
      'kaze-kei',
    ]);

    // Custom progress cars without preferred starter IDs -> takes first 4 progress cars
    const customCars = PROGRESS_CARS.filter(
      (c) => !['corsa-stratos', 'banzai-rspec', 'rallye-delta', 'kaze-kei'].includes(c.id),
    ).slice(0, 5);
    const customDef = createDefaultSaveData(ALL_TRACKS, customCars);
    expect(customDef.unlockedCarIds).toEqual(customCars.slice(0, 4).map((c) => c.id));

    // Only non-progress chassis -> falls back to cars[0]
    const bonusOnly: CarSpec[] = [{ ...ALL_CARS[0], id: 'bonus-car', isProgressChassis: false }];
    const bonusDef = createDefaultSaveData([], bonusOnly);
    expect(bonusDef.unlockedTrackIds).toEqual([]);
    expect(bonusDef.unlockedCarIds).toEqual(['bonus-car']);
  });

  it('serializes, deserializes, persists, and recovers from corrupt JSON or storage errors', () => {
    const storage = createStorageMock();
    vi.stubGlobal('localStorage', storage);

    expect(deserializeSaveData(null, ALL_TRACKS, ALL_CARS)).toEqual(
      createDefaultSaveData(ALL_TRACKS, ALL_CARS),
    );
    expect(deserializeSaveData('{corrupt', ALL_TRACKS, ALL_CARS)).toEqual(
      createDefaultSaveData(ALL_TRACKS, ALL_CARS),
    );

    // Partial / malformed fields merge safely with starter defaults
    const partial = deserializeSaveData(
      JSON.stringify({
        unlockedTrackIds: [ALL_TRACKS[1].id],
        unlockedCarIds: 'not-array',
        trackMedals: null,
        cupResults: 'nope',
        totalRacesCompleted: 'nan',
        totalWins: 4,
      }),
      ALL_TRACKS,
      ALL_CARS,
    );
    expect(partial.unlockedTrackIds).toContain(ALL_TRACKS[0].id);
    expect(partial.unlockedTrackIds).toContain(ALL_TRACKS[1].id);
    expect(partial.unlockedCarIds).toHaveLength(4);
    expect(partial.trackMedals).toEqual({});
    expect(partial.cupResults).toEqual({});
    expect(partial.totalRacesCompleted).toBe(0);
    expect(partial.totalWins).toBe(4);

    // Persist & reload via localStorage
    persistSaveData(partial);
    const reloaded = loadSaveData(ALL_TRACKS, ALL_CARS);
    expect(serializeSaveData(reloaded)).toBe(serializeSaveData(partial));

    // Throwing storage falls back silently
    vi.stubGlobal('localStorage', createStorageMock({ throwOnGet: true, throwOnSet: true }));
    expect(loadSaveData(ALL_TRACKS, ALL_CARS)).toEqual(createDefaultSaveData(ALL_TRACKS, ALL_CARS));
    expect(() => persistSaveData(partial)).not.toThrow();
  });

  it('applies race progression: unlocks next tracks & cars in Class D->A order and upgrades medals without downgrading', () => {
    const tracks: TrackDefinition[] = ALL_TRACKS.slice(0, 3);
    const cars: CarSpec[] = [
      { ...PROGRESS_CARS[0], id: 'corsa-stratos', carClass: 'D', isProgressChassis: true },
      { ...PROGRESS_CARS[1], id: 'bonus-skip', carClass: 'D', isProgressChassis: false },
      { ...PROGRESS_CARS[2], id: 'car-class-a', carClass: 'A', isProgressChassis: true },
      { ...PROGRESS_CARS[3], id: 'car-class-c', carClass: 'C', isProgressChassis: true },
      { ...PROGRESS_CARS[4], id: 'car-class-b', carClass: 'B', isProgressChassis: true },
    ];
    const start = createDefaultSaveData(tracks, cars);

    // Championship 4th place: increments races, earns gold medal, does NOT unlock next track/car
    const r4 = applyRaceProgression(start, {
      trackId: tracks[0].id,
      finishPosition: 4,
      bestLapMs: tracks[0].parTimesMs.gold - 100,
      tracks,
      cars,
      isChampionship: true,
    });
    expect(r4.earnedMedal).toBe('gold');
    expect(r4.next.trackMedals[tracks[0].id]).toBe('gold');
    expect(r4.newlyUnlockedTracks).toEqual([]);
    expect(r4.newlyUnlockedCars).toEqual([]);
    expect(r4.next.totalRacesCompleted).toBe(1);
    expect(r4.next.totalWins).toBe(0);
    expect(start.totalRacesCompleted).toBe(0); // immutable

    // Championship 1st place with slower bronze lap: keeps gold medal, unlocks track[1] and Class C car (skipping bonus)
    const r1 = applyRaceProgression(r4.next, {
      trackId: tracks[0].id,
      finishPosition: 1,
      bestLapMs: tracks[0].parTimesMs.bronze,
      tracks,
      cars,
      isChampionship: true,
    });
    expect(r1.earnedMedal).toBe('bronze');
    expect(r1.next.trackMedals[tracks[0].id]).toBe('gold'); // never downgrades
    expect(r1.newlyUnlockedTracks).toEqual([tracks[1].id]);
    expect(r1.newlyUnlockedCars).toEqual(['car-class-c']);
    expect(r1.next.totalWins).toBe(1);

    // Non-championship Bronze does NOT unlock; Silver DOES unlock track[2] and Class B car
    const taBronze = applyRaceProgression(r1.next, {
      trackId: tracks[1].id,
      finishPosition: 1,
      bestLapMs: tracks[1].parTimesMs.bronze,
      tracks,
      cars,
      isChampionship: false,
    });
    expect(taBronze.newlyUnlockedTracks).toEqual([]);
    expect(taBronze.newlyUnlockedCars).toEqual([]);

    const taSilver = applyRaceProgression(taBronze.next, {
      trackId: tracks[1].id,
      finishPosition: 1,
      bestLapMs: tracks[1].parTimesMs.silver,
      tracks,
      cars,
      isChampionship: false,
    });
    expect(taSilver.newlyUnlockedTracks).toEqual([tracks[2].id]);
    expect(taSilver.newlyUnlockedCars).toEqual(['car-class-b']);

    // Last track + null lapMs in championship P2 unlocks remaining Class A car, no next track
    const lastTrackRes = applyRaceProgression(taSilver.next, {
      trackId: tracks[2].id,
      finishPosition: 2,
      bestLapMs: null,
      tracks,
      cars,
      isChampionship: true,
    });
    expect(lastTrackRes.earnedMedal).toBe('none');
    expect(lastTrackRes.newlyUnlockedTracks).toEqual([]);
    expect(lastTrackRes.newlyUnlockedCars).toEqual(['car-class-a']);
  });

  it('tracks multi-round ChampionshipSession standings, tie-breakers, 10-racer cap, and finalizeChampionshipCup', () => {
    const cupTracks = ALL_TRACKS.slice(0, 2);
    let session = createChampionshipSession('sun-cup', 'SUN CUP', cupTracks, 'vectra-f94', '');
    expect(session.standings[0].name).toBe('YOU');
    expect(session.completed).toBe(false);

    // Round 1: 12 finishers (position 11-12 have 0 points and get pruned once standings reach 10)
    const round1Finishers = [
      { id: 'ai-1', name: 'RIVAL-A', isPlayer: false, carId: 'c1', position: 1 },
      { id: 'player', name: 'YOU', isPlayer: true, carId: 'vectra-f94', position: 2 },
      ...Array.from({ length: 10 }, (_, idx) => ({
        id: `ai-${idx + 2}`,
        name: `BOT-${idx + 2}`,
        isPlayer: false,
        carId: 'c2',
        position: idx + 3,
      })),
    ];
    session = recordChampionshipRound(session, round1Finishers);
    expect(session.currentRound).toBe(1);
    expect(session.completed).toBe(false);
    expect(session.standings.length).toBeLessThanOrEqual(10);
    expect(session.standings[0].name).toBe('RIVAL-A');

    // Round 2: Player wins (10+6=16, 1 win), RIVAL-A P2 (10+6=16, 1 win) -> tie-breaker by lastPosition gives Player #1!
    session = recordChampionshipRound(session, [
      { id: 'player', name: 'YOU', isPlayer: true, carId: 'vectra-f94', position: 1 },
      { id: 'ai-1', name: 'RIVAL-A', isPlayer: false, carId: 'c1', position: 2 },
    ]);
    expect(session.completed).toBe(true);
    expect(session.standings[0].isPlayer).toBe(true);

    const baseSave = createDefaultSaveData(cupTracks, ALL_CARS);
    const finGold = finalizeChampionshipCup(baseSave, session);
    expect(finGold.finalRank).toBe(1);
    expect(finGold.cupMedal).toBe('gold');
    expect(finGold.next.cupResults['sun-cup'].bestPoints).toBe(16);
    expect(finGold.next.cupResults['sun-cup'].bestPosition).toBe(1);

    // Re-running and finishing 3rd (bronze) preserves gold medal & bestPosition=1
    const bronzeSession = {
      ...session,
      standings: [
        { id: 'a', name: 'A', isPlayer: false, carId: 'c1', points: 20, wins: 2, lastPosition: 1 },
        { id: 'b', name: 'B', isPlayer: false, carId: 'c1', points: 12, wins: 0, lastPosition: 2 },
        {
          id: 'player',
          name: 'YOU',
          isPlayer: true,
          carId: 'vectra-f94',
          points: 8,
          wins: 0,
          lastPosition: 3,
        },
      ],
    };
    const finBronze = finalizeChampionshipCup(finGold.next, bronzeSession);
    expect(finBronze.finalRank).toBe(3);
    expect(finBronze.cupMedal).toBe('bronze');
    expect(finBronze.next.cupResults['sun-cup'].medal).toBe('gold');
    expect(finBronze.next.cupResults['sun-cup'].bestPosition).toBe(1);
    expect(finBronze.next.cupResults['sun-cup'].bestPoints).toBe(16);

    // Missing player from standings -> rank = length + 1, medal = 'none'
    const missingPlayer = finalizeChampionshipCup(baseSave, {
      ...session,
      standings: [
        { id: 'a', name: 'A', isPlayer: false, carId: 'c1', points: 10, wins: 1, lastPosition: 1 },
      ],
    });
    expect(missingPlayer.finalRank).toBe(2);
    expect(missingPlayer.cupMedal).toBe('silver');

    const fourthPlace = finalizeChampionshipCup(baseSave, {
      ...session,
      standings: [
        { id: 'a', name: 'A', isPlayer: false, carId: 'c1', points: 20, wins: 2, lastPosition: 1 },
        { id: 'b', name: 'B', isPlayer: false, carId: 'c1', points: 15, wins: 0, lastPosition: 2 },
        { id: 'c', name: 'C', isPlayer: false, carId: 'c1', points: 10, wins: 0, lastPosition: 3 },
        {
          id: 'player',
          name: 'YOU',
          isPlayer: true,
          carId: 'vectra-f94',
          points: 4,
          wins: 0,
          lastPosition: 4,
        },
      ],
    });
    expect(fourthPlace.finalRank).toBe(4);
    expect(fourthPlace.cupMedal).toBe('none');
  });
});

// ==================== 3. SETTINGS ====================

describe('settings: loadSettings, saveSettings, referee URL migration & local lap records', () => {
  beforeEach(() => {
    vi.stubGlobal('localStorage', createStorageMock());
  });

  it('returns fresh defaults on empty/corrupt storage and merges partial JSON cleanly', () => {
    const first = loadSettings();
    expect(first).toEqual(DEFAULT_SETTINGS);
    first.raceCc = 300;
    expect(loadSettings().raceCc).toBe(200);

    localStorage.setItem('bsc_settings_v1', '{bad json');
    expect(loadSettings()).toEqual(DEFAULT_SETTINGS);

    localStorage.setItem(
      'bsc_settings_v1',
      JSON.stringify({
        raceCc: 150,
        hapticsIntensity: 0.4,
        triggerResistanceIntensity: 0.25,
        manualTransmission: true,
        speedUnit: 'mph',
      }),
    );
    const merged = loadSettings();
    expect(merged.raceCc).toBe(150);
    expect(merged.hapticsIntensity).toBe(0.4);
    expect(merged.triggerResistanceIntensity).toBe(0.25);
    expect(merged.manualTransmission).toBe(true);
    expect(merged.speedUnit).toBe('mph');
    expect(merged.cameraMode).toBe(DEFAULT_SETTINGS.cameraMode);
  });

  it('auto-migrates legacy workers.dev and pre-migration empty refereeUrl, while respecting explicit opt-out', () => {
    // Legacy workers.dev with trailing slash upgrades automatically
    localStorage.setItem(
      'bsc_settings_v1',
      JSON.stringify({
        refereeUrl: 'https://bluesky-circuit-referee.saas-economics-simulator.workers.dev///',
      }),
    );
    expect(loadSettings().refereeUrl).toBe(DEFAULT_REFEREE_URL);
    expect(localStorage.getItem('bsc_referee_default_v1')).toBe('1');

    // Empty refereeUrl BEFORE migration flag -> upgrades
    localStorage.clear();
    localStorage.setItem('bsc_settings_v1', JSON.stringify({ refereeUrl: '' }));
    expect(loadSettings().refereeUrl).toBe(DEFAULT_REFEREE_URL);

    // Explicit opt-out via saveSettings sets migration flag and preserves blank refereeUrl
    saveSettings({ ...DEFAULT_SETTINGS, refereeUrl: '' });
    expect(loadSettings().refereeUrl).toBe('');

    // Non-string refereeUrl in corrupted JSON safely falls back to defaults
    localStorage.setItem('bsc_settings_v1', JSON.stringify({ refereeUrl: null }));
    expect(loadSettings()).toEqual(DEFAULT_SETTINGS);

    // Storage errors never throw
    vi.stubGlobal('localStorage', createStorageMock({ throwOnGet: true, throwOnSet: true }));
    expect(loadSettings()).toEqual(DEFAULT_SETTINGS);
    expect(() => saveSettings(DEFAULT_SETTINGS)).not.toThrow();
  });

  it('loads and updates local best lap records without overwriting faster times', () => {
    expect(loadLocalBestRecords()).toEqual({});

    localStorage.setItem('bsc_records_v1', '{broken');
    expect(loadLocalBestRecords()).toEqual({});
    localStorage.clear();

    const first = saveLocalLapRecord('riviera-sunway', 'vectra-f94', 27_500, [7000, 14000, 21000]);
    expect(first.isNewBest).toBe(true);
    expect(first.record.lapMs).toBe(27_500);
    expect(first.record.handle).toBe('LOCAL');

    const slower = saveLocalLapRecord('riviera-sunway', 'vectra-f94', 28_000, [7100, 14200, 21300]);
    expect(slower.isNewBest).toBe(false);
    expect(slower.record.lapMs).toBe(27_500);

    const equal = saveLocalLapRecord('riviera-sunway', 'vectra-f94', 27_500, [7000, 14000, 21000]);
    expect(equal.isNewBest).toBe(false);

    const faster = saveLocalLapRecord(
      'riviera-sunway',
      'sarthe-proto-v12',
      25_900,
      [6500, 13000, 19500],
    );
    expect(faster.isNewBest).toBe(true);
    expect(loadLocalBestRecords()['riviera-sunway'].carId).toBe('sarthe-proto-v12');

    // Storage write error does not throw
    vi.stubGlobal('localStorage', createStorageMock({ throwOnSet: true }));
    expect(() => saveLocalLapRecord('riviera-sunway', 'vectra-f94', 20_000, [])).not.toThrow();
  });
});

// ==================== 4. DRAND DAILY ====================

describe('drandDaily: UTC date, round math, deterministic challenge, mirrors, cache & anchor verification', () => {
  const sampleHex = 'a3f1908c7b2e4d5590123456789abcdef0123456789abcdef0123456789abcde';

  it('formats UTC dates, computes exact quicknet rounds, and clamps pre-genesis dates to round 1', () => {
    expect(getUtcDateString(Date.UTC(2026, 0, 5, 23, 59, 59))).toBe('2026-01-05');
    expect(getUtcDateString(Date.UTC(2026, 11, 27, 0, 0, 0))).toBe('2026-12-27');

    const morning = computeDailyDrandRound(Date.UTC(2026, 11, 27, 4, 30, 0));
    const night = computeDailyDrandRound(Date.UTC(2026, 11, 27, 23, 59, 59));
    expect(morning).toEqual(night);
    const expectedMidnightSec = Math.floor(Date.UTC(2026, 11, 27, 0, 0, 0) / 1000);
    expect(morning.utcMidnightSec).toBe(expectedMidnightSec);
    expect(morning.round).toBe(
      Math.floor((expectedMidnightSec - DRAND_QUICKNET_GENESIS_SEC) / DRAND_QUICKNET_PERIOD_SEC) +
        1,
    );
    expect(morning.nextRolloverMs).toBe(expectedMidnightSec * 1000 + 86_400_000);

    const preGenesis = computeDailyDrandRound(Date.UTC(2020, 0, 1));
    expect(preGenesis.round).toBe(1);
  });

  it('deterministically derives track, progress car, and drand anchor from randomness hex', () => {
    const c1 = deriveDailyChallengeFromBeacon('2026-12-27', 35_000_000, sampleHex, true, 123456);
    const c2 = deriveDailyChallengeFromBeacon('2026-12-27', 35_000_000, sampleHex, true, 123456);
    const c3 = deriveDailyChallengeFromBeacon(
      '2026-12-27',
      35_000_000,
      'f'.repeat(64),
      false,
      123456,
    );

    expect(c1).toEqual(c2);
    expect(ALL_TRACKS.some((t) => t.id === c1.track.id)).toBe(true);
    expect(PROGRESS_CARS.some((c) => c.id === c1.car.id)).toBe(true);
    expect(c1.anchor).toBe(`drand:35000000:${sampleHex.slice(0, 16)}`);
    expect(c1.anchored).toBe(true);
    expect(c3.anchored).toBe(false);
    expect(c3.anchor).not.toBe(c1.anchor);
  });

  it('fetches drand rounds with mirror fallback retry and handles all-mirrors-failed gracefully', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockRejectedValueOnce(new Error('network down'))
      .mockResolvedValueOnce(makeJsonResponse({ round: 999, randomness: sampleHex }, 200)) // wrong round
      .mockResolvedValueOnce(
        makeJsonResponse({ round: 42, randomness: sampleHex.toUpperCase() }, 200),
      );
    vi.stubGlobal('fetch', fetchMock);

    const res = await fetchDrandRound(42);
    expect(res).toEqual({ round: 42, randomness: sampleHex.toLowerCase() });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(fetchMock.mock.calls[0][0]).toBe(
      `https://api.drand.sh/${DRAND_QUICKNET_CHAIN_HASH}/public/42`,
    );
    expect(fetchMock.mock.calls[2][0]).toBe(
      `https://drand.cloudflare.com/${DRAND_QUICKNET_CHAIN_HASH}/public/42`,
    );

    // Override URL strips trailing slashes and returns null on HTTP error or invalid randomness
    const overrideFetch = vi.fn<typeof fetch>().mockResolvedValueOnce(makeJsonResponse({}, 503));
    vi.stubGlobal('fetch', overrideFetch);
    expect(await fetchDrandRound(42, 'https://mirror.test///')).toBeNull();
    expect(overrideFetch).toHaveBeenCalledTimes(1);
    expect(overrideFetch.mock.calls[0][0]).toBe(
      `https://mirror.test/${DRAND_QUICKNET_CHAIN_HASH}/public/42`,
    );

    // All mirrors fail -> null
    vi.stubGlobal(
      'fetch',
      vi
        .fn<typeof fetch>()
        .mockImplementation(async () => makeJsonResponse({ round: 42, randomness: 'short' }, 200)),
    );
    expect(await fetchDrandRound(42)).toBeNull();
  });

  it('loads today daily challenge using live fetch -> localStorage cache hit -> offline fallback', async () => {
    const storage = createStorageMock();
    vi.stubGlobal('localStorage', storage);
    const nowMs = Date.UTC(2026, 11, 27, 12, 0, 0);
    const { round } = computeDailyDrandRound(nowMs);

    // 1. Live fetch populates cache
    const liveFetch = vi
      .fn<typeof fetch>()
      .mockImplementation(async () => makeJsonResponse({ round, randomness: sampleHex }, 200));
    vi.stubGlobal('fetch', liveFetch);

    const live = await loadTodayDailyChallenge({ nowMs });
    expect(live.anchored).toBe(true);
    expect(live.randomness).toBe(sampleHex);
    expect(liveFetch).toHaveBeenCalledTimes(1);
    expect(storage.getItem('bsc_drand_daily_cache_v1')).toContain(sampleHex);

    // 2. Cache hit -> ZERO fetch calls
    liveFetch.mockClear();
    const cached = await loadTodayDailyChallenge({ nowMs });
    expect(cached).toEqual(live);
    expect(liveFetch).not.toHaveBeenCalled();

    // 3. Override base URL bypasses cache
    const override = await loadTodayDailyChallenge({
      nowMs,
      drandBaseUrl: 'https://custom-drand.test',
    });
    expect(override.anchored).toBe(true);
    expect(liveFetch).toHaveBeenCalledTimes(1);

    // 4. Corrupt cache falls through to offline deterministic fallback when all mirrors fail
    storage.setItem('bsc_drand_daily_cache_v1', '{bad-json');
    vi.stubGlobal('fetch', vi.fn<typeof fetch>().mockRejectedValue(new Error('offline')));
    const offline1 = await loadTodayDailyChallenge({ nowMs });
    const offline2 = await loadTodayDailyChallenge({ nowMs });
    expect(offline1.anchored).toBe(false);
    expect(offline1).toEqual(offline2);
    expect(offline1.randomness).toMatch(/^[0-9a-f]{64}$/);
  });

  it('verifies valid and invalid drand anchors via verifyDrandAnchor', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(makeJsonResponse({ round: 100, randomness: sampleHex }, 200))
      .mockResolvedValueOnce(makeJsonResponse({ round: 100, randomness: '0'.repeat(64) }, 200));
    vi.stubGlobal('fetch', fetchMock);

    // Malformed / invalid round rejected before calling fetch
    expect(await verifyDrandAnchor('not-an-anchor')).toEqual({ ok: false });
    expect(await verifyDrandAnchor('drand:0:0123456789abcdef')).toEqual({ ok: false });
    expect(fetchMock).not.toHaveBeenCalled();

    // Valid prefix match
    const okRes = await verifyDrandAnchor(
      `drand:100:${sampleHex.slice(0, 16)}`,
      'https://drand.test',
    );
    expect(okRes.ok).toBe(true);
    expect(okRes.round).toBe(100);
    expect(okRes.dateUtc).toMatch(/^\d{4}-\d{2}-\d{2}$/);

    // Prefix mismatch
    const mismatchRes = await verifyDrandAnchor(
      `drand:100:${sampleHex.slice(0, 16)}`,
      'https://drand.test',
    );
    expect(mismatchRes).toEqual({ ok: false });
  });
});

// ==================== 5. REFEREE CLIENT ====================

describe('refereeClient: BSCS1 parsing, real Ed25519 verification & session endpoints', () => {
  const basePayload: RefereeStampPayload = {
    v: 1,
    iss: 'https://circuit-ref.mike10010100.com',
    kid: 'ref-key-1',
    did: 'did:plc:driver001',
    trackId: 'riviera-sunway',
    carId: 'vectra-f94',
    lapMs: 24_120,
    proofHash: 'abcd1234',
    anchor: 'referee:nonce999',
    simMs: 24_120,
    elapsedMs: 27_900,
    verifiedAt: '2026-12-27T12:00:00.000Z',
    tasSuspect: false,
  };

  it('validates referee URLs strictly (https and loopback http only)', () => {
    expect(isValidRefereeUrl('https://circuit-ref.mike10010100.com')).toBe(true);
    expect(isValidRefereeUrl('http://localhost:8787')).toBe(true);
    expect(isValidRefereeUrl('http://127.0.0.1:8787/path')).toBe(true);
    expect(isValidRefereeUrl('http://evil.example.com')).toBe(false);
    expect(isValidRefereeUrl('javascript:alert(1)')).toBe(false);
    expect(isValidRefereeUrl('')).toBe(false);
    expect(isValidRefereeUrl('not a url')).toBe(false);
  });

  it('parses valid BSCS1 stamps and rejects malformed formats, lengths, signatures, and schemas', () => {
    const payloadB64 = toBase64Url(new TextEncoder().encode(JSON.stringify(basePayload)));
    const sig64 = toBase64Url(new Uint8Array(64).fill(7));
    const valid = parseRefereeStamp(`  ${REFEREE_STAMP_PREFIX}${payloadB64}.${sig64}  `);
    expect(valid).not.toBeNull();
    expect(valid!.payload).toEqual(basePayload);
    expect(valid!.sigBytes.byteLength).toBe(64);

    // Rejections
    expect(parseRefereeStamp('WRONG:abc.def')).toBeNull();
    expect(parseRefereeStamp(`${REFEREE_STAMP_PREFIX}${'a'.repeat(2050)}`)).toBeNull();
    expect(parseRefereeStamp(`${REFEREE_STAMP_PREFIX}nodot`)).toBeNull();
    expect(parseRefereeStamp(`${REFEREE_STAMP_PREFIX}.leadingdot`)).toBeNull();
    expect(parseRefereeStamp(`${REFEREE_STAMP_PREFIX}a.b.c`)).toBeNull();
    expect(parseRefereeStamp(`${REFEREE_STAMP_PREFIX}bad+char.${sig64}`)).toBeNull();
    expect(
      parseRefereeStamp(`${REFEREE_STAMP_PREFIX}${payloadB64}.${toBase64Url(new Uint8Array(63))}`),
    ).toBeNull();
    expect(
      parseRefereeStamp(
        `${REFEREE_STAMP_PREFIX}${toBase64Url(new TextEncoder().encode('{bad'))}.${sig64}`,
      ),
    ).toBeNull();

    // Schema field rejections (bad version, untrusted http iss, non-number lapMs)
    const badVersion = toBase64Url(
      new TextEncoder().encode(JSON.stringify({ ...basePayload, v: 2 })),
    );
    const badIss = toBase64Url(
      new TextEncoder().encode(JSON.stringify({ ...basePayload, iss: 'http://remote.test' })),
    );
    const badLap = toBase64Url(
      new TextEncoder().encode(JSON.stringify({ ...basePayload, lapMs: '24000' })),
    );
    expect(parseRefereeStamp(`${REFEREE_STAMP_PREFIX}${badVersion}.${sig64}`)).toBeNull();
    expect(parseRefereeStamp(`${REFEREE_STAMP_PREFIX}${badIss}.${sig64}`)).toBeNull();
    expect(parseRefereeStamp(`${REFEREE_STAMP_PREFIX}${badLap}.${sig64}`)).toBeNull();
  });

  it('verifies real Ed25519 BSCS1 stamps, caches pubkeys, and rejects tampered payloads, wrong keys, and issuer/binding mismatches', async () => {
    const keyPairA = await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify']);
    const keyPairB = await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify']);
    const { stamp, jwk: jwkA } = await createSignedStamp(basePayload, keyPairA);
    const jwkB = await crypto.subtle.exportKey('jwk', keyPairB.publicKey);

    const fetchMock = vi
      .fn<typeof fetch>()
      .mockImplementation(async () =>
        makeJsonResponse(
          { iss: basePayload.iss, kid: basePayload.kid, alg: 'Ed25519', jwk: jwkA },
          200,
        ),
      );
    vi.stubGlobal('fetch', fetchMock);

    const expected = {
      trackId: basePayload.trackId,
      carId: basePayload.carId,
      lapMs: basePayload.lapMs,
      proofHash: basePayload.proofHash,
      anchor: basePayload.anchor,
      trustedRefereeUrl: basePayload.iss,
    };

    // Valid verification + pubkey cache hit on second call
    const ok1 = await verifyRefereeStamp(stamp, expected);
    expect(ok1).toEqual({ ok: true, reason: 'LIVE_ATTESTED', payload: basePayload });
    const ok2 = await verifyRefereeStamp(stamp, expected);
    expect(ok2.ok).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Malformed stamp
    expect(await verifyRefereeStamp('BSCS1:broken', expected)).toEqual({
      ok: false,
      reason: 'MALFORMED_STAMP',
    });

    // Issuer mismatch
    expect(
      await verifyRefereeStamp(stamp, {
        ...expected,
        trustedRefereeUrl: 'https://other-referee.example.com',
      }),
    ).toEqual({ ok: false, reason: 'UNTRUSTED_REFEREE_ISSUER' });

    // Binding mismatches
    expect(await verifyRefereeStamp(stamp, { ...expected, trackId: 'other-track' })).toEqual({
      ok: false,
      reason: 'STAMP_BINDING_MISMATCH',
    });
    expect(await verifyRefereeStamp(stamp, { ...expected, lapMs: basePayload.lapMs + 1 })).toEqual({
      ok: false,
      reason: 'STAMP_BINDING_MISMATCH',
    });
    expect(await verifyRefereeStamp(stamp, { ...expected, proofHash: 'wrong-hash' })).toEqual({
      ok: false,
      reason: 'STAMP_BINDING_MISMATCH',
    });
    expect(await verifyRefereeStamp(stamp, { ...expected, anchor: 'referee:wrong' })).toEqual({
      ok: false,
      reason: 'STAMP_BINDING_MISMATCH',
    });

    // Tampered payload (re-encoded payload with original signature) -> INVALID_ED25519_SIGNATURE
    const [, origSig] = stamp.slice(REFEREE_STAMP_PREFIX.length).split('.');
    const tamperedPayload = { ...basePayload, did: 'did:plc:attacker' };
    const tamperedStamp = `${REFEREE_STAMP_PREFIX}${toBase64Url(new TextEncoder().encode(JSON.stringify(tamperedPayload)))}.${origSig}`;
    expect(await verifyRefereeStamp(tamperedStamp, expected)).toEqual({
      ok: false,
      reason: 'INVALID_ED25519_SIGNATURE',
    });

    // Wrong public key after clearing cache -> INVALID_ED25519_SIGNATURE
    clearRefereeKeyCache();
    vi.stubGlobal(
      'fetch',
      vi
        .fn<typeof fetch>()
        .mockImplementation(async () =>
          makeJsonResponse(
            { iss: basePayload.iss, kid: basePayload.kid, alg: 'Ed25519', jwk: jwkB },
            200,
          ),
        ),
    );
    expect(await verifyRefereeStamp(stamp, expected)).toEqual({
      ok: false,
      reason: 'INVALID_ED25519_SIGNATURE',
    });

    // Pubkey fetch failures (HTTP 500, wrong kid, network throw) -> REFEREE_PUBKEY_UNAVAILABLE and NOT stuck in cache
    clearRefereeKeyCache();
    const flakyFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(makeJsonResponse({}, 500))
      .mockResolvedValueOnce(
        makeJsonResponse(
          { iss: basePayload.iss, kid: 'wrong-kid', alg: 'Ed25519', jwk: jwkA },
          200,
        ),
      )
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(
        makeJsonResponse(
          { iss: basePayload.iss, kid: basePayload.kid, alg: 'Ed25519', jwk: jwkA },
          200,
        ),
      );
    vi.stubGlobal('fetch', flakyFetch);

    expect(await verifyRefereeStamp(stamp, expected)).toEqual({
      ok: false,
      reason: 'REFEREE_PUBKEY_UNAVAILABLE',
    });
    expect(await verifyRefereeStamp(stamp, expected)).toEqual({
      ok: false,
      reason: 'REFEREE_PUBKEY_UNAVAILABLE',
    });
    expect(await verifyRefereeStamp(stamp, expected)).toEqual({
      ok: false,
      reason: 'REFEREE_PUBKEY_UNAVAILABLE',
    });
    expect((await verifyRefereeStamp(stamp, expected)).ok).toBe(true);

    // Subtle verify throw -> ED25519_VERIFY_UNSUPPORTED
    vi.spyOn(crypto.subtle, 'verify').mockRejectedValueOnce(new Error('unsupported'));
    expect(await verifyRefereeStamp(stamp, expected)).toEqual({
      ok: false,
      reason: 'ED25519_VERIFY_UNSUPPORTED',
    });
  });

  it('starts referee sessions and submits verifications handling success, HTTP rejections, and network errors', async () => {
    const fetchMock = vi.fn<typeof fetch>();
    vi.stubGlobal('fetch', fetchMock);

    // Invalid URL returns null without fetch
    expect(
      await startRefereeSession('http://remote.insecure', {
        trackId: 't1',
        carId: 'c1',
        manualTransmission: false,
      }),
    ).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();

    // Happy path startRefereeSession
    fetchMock.mockResolvedValueOnce(
      makeJsonResponse({
        token: 'tok-1',
        nonce: 'n-1',
        anchor: 'referee:n-1',
        issuedAtMs: 1000,
        expiresAtMs: 90_000,
      }),
    );
    const session = await startRefereeSession('https://circuit-ref.mike10010100.com///', {
      trackId: 'riviera-sunway',
      carId: 'vectra-f94',
      did: 'did:plc:u1',
      manualTransmission: true,
    });
    expect(session).toEqual({
      refereeUrl: 'https://circuit-ref.mike10010100.com',
      token: 'tok-1',
      nonce: 'n-1',
      anchor: 'referee:n-1',
      issuedAtMs: 1000,
      expiresAtMs: 90_000,
    });

    // startRefereeSession failures: HTTP 503, incomplete body, network throw
    fetchMock.mockResolvedValueOnce(makeJsonResponse({}, 503));
    expect(
      await startRefereeSession('https://circuit-ref.mike10010100.com', {
        trackId: 't',
        carId: 'c',
        manualTransmission: false,
      }),
    ).toBeNull();

    fetchMock.mockResolvedValueOnce(makeJsonResponse({ token: 'only-token' }, 200));
    expect(
      await startRefereeSession('https://circuit-ref.mike10010100.com', {
        trackId: 't',
        carId: 'c',
        manualTransmission: false,
      }),
    ).toBeNull();

    fetchMock.mockRejectedValueOnce(new Error('timeout'));
    expect(
      await startRefereeSession('https://circuit-ref.mike10010100.com', {
        trackId: 't',
        carId: 'c',
        manualTransmission: false,
      }),
    ).toBeNull();

    // submitRefereeVerification: success, explicit reason, HTTP fallback, Error throw, non-Error throw
    const activeSession: RefereeSessionChallenge = session!;
    fetchMock.mockResolvedValueOnce(
      makeJsonResponse({ ok: true, stamp: 'BSCS1:abc.def', elapsedMs: 25_000 }, 200),
    );
    expect(await submitRefereeVerification(activeSession, 'BSC2:proof')).toEqual({
      ok: true,
      stamp: 'BSCS1:abc.def',
      elapsedMs: 25_000,
    });

    fetchMock.mockResolvedValueOnce(
      makeJsonResponse({ ok: false, reason: 'SLOWMO_TAS_DETECTED' }, 422),
    );
    expect(await submitRefereeVerification(activeSession, 'BSC2:proof')).toEqual({
      ok: false,
      reason: 'SLOWMO_TAS_DETECTED',
    });

    fetchMock.mockResolvedValueOnce(makeJsonResponse({ ok: false }, 502));
    expect(await submitRefereeVerification(activeSession, 'BSC2:proof')).toEqual({
      ok: false,
      reason: 'HTTP_502',
    });

    fetchMock.mockRejectedValueOnce(new Error('ECONNRESET'));
    expect(await submitRefereeVerification(activeSession, 'BSC2:proof')).toEqual({
      ok: false,
      reason: 'ECONNRESET',
    });

    fetchMock.mockRejectedValueOnce('weird-non-error');
    expect(await submitRefereeVerification(activeSession, 'BSC2:proof')).toEqual({
      ok: false,
      reason: 'REFEREE_UNREACHABLE',
    });
  });
});

// ==================== 6. TELEMETRY ====================

describe('telemetry: ClientErrorTelemetry gating, scrubbing, dedup, rate-limit, sendBeacon/fetch & listeners', () => {
  it('stays disabled on loopback hosts, missing window, or blank/invalid endpoints', () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 204 }));
    vi.stubGlobal('fetch', fetchMock);

    // No window: both installGlobalListeners and report are safe no-ops
    const noWin = new ClientErrorTelemetry('https://circuit-ref.mike10010100.com', () => ({}));
    noWin.installGlobalListeners();
    noWin.report('pageerror', 'boom');
    expect(fetchMock).not.toHaveBeenCalled();

    // Loopback hosts
    for (const host of ['localhost', '127.0.0.1', '::1']) {
      stubBrowserEnv({ hostname: host });
      const tel = new ClientErrorTelemetry('https://circuit-ref.mike10010100.com', () => ({}));
      tel.report('pageerror', 'local crash');
    }
    expect(fetchMock).not.toHaveBeenCalled();

    // Production host but blank or non-HTTPS remote endpoint
    stubBrowserEnv({ hostname: 'circuit.mike10010100.com' });
    const noUrl = new ClientErrorTelemetry('', () => ({}));
    noUrl.report('pageerror', 'no endpoint');
    noUrl.setEndpoint('http://insecure.example.com');
    noUrl.report('pageerror', 'bad endpoint');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('uses sendBeacon when available, scrubs PII/tokens, deduplicates, and caps at 6 beacons per session', async () => {
    const sentBlobs: Array<{ url: string; blob: Blob }> = [];
    const sendBeacon = vi.fn<(url: string, data?: BodyInit | null) => boolean>((url, data) => {
      sentBlobs.push({ url, blob: data as Blob });
      return true;
    });
    const fetchMock = vi.fn<typeof fetch>();
    vi.stubGlobal('fetch', fetchMock);
    stubBrowserEnv({
      userAgent:
        'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Version/18.0 Mobile/15E148 Safari/604.1',
      sendBeacon,
    });

    const tel = new ClientErrorTelemetry('https://circuit-ref.mike10010100.com///', () => ({
      mode: 'racing',
      gameMode: 'time-attack',
      trackId: 'riviera-sunway',
      carId: 'vectra-f94',
    }));

    // Blank message ignored
    tel.report('pageerror', '   ');
    expect(sendBeacon).not.toHaveBeenCalled();

    // Scrubs DIDs, JWTs, query/hash secrets, and BSC codes in message & stack
    tel.report(
      'pds_error',
      'Failed for did:plc:secretuser123 token eyJhbGciOiJIUzI1NiJ9.payload.sig ?code=secret123&state=xyz #ghost=BSC1:abcdef123456',
      'Error at https://app.test/#race=room999 BSC2:1234567890abcdef',
    );
    expect(sendBeacon).toHaveBeenCalledTimes(1);
    expect(fetchMock).not.toHaveBeenCalled();

    const firstPayload = JSON.parse(await sentBlobs[0].blob.text()) as Record<string, unknown>;
    expect(sentBlobs[0].url).toBe('https://circuit-ref.mike10010100.com/v1/telemetry/error');
    expect(firstPayload.appVersion).toBe(APP_VERSION);
    expect(firstPayload.simVersion).toBe(SIM_VERSION);
    expect(firstPayload.uaFamily).toBe('mobile/ios/safari');
    expect(firstPayload.viewport).toBe('1920x1080');
    expect(String(firstPayload.message)).not.toContain('secretuser123');
    expect(String(firstPayload.message)).toContain('did:<redacted>');
    expect(String(firstPayload.message)).toContain('<jwt>');
    expect(String(firstPayload.message)).toContain('?code=<redacted>');
    expect(String(firstPayload.message)).toContain('&state=<redacted>');
    expect(String(firstPayload.message)).toContain('#ghost=<redacted>');
    expect(String(firstPayload.stack)).toContain('<bsc-code>');
    expect(String(firstPayload.stack)).toContain('#race=<redacted>');

    // Exact duplicate (same kind + message) is deduplicated
    tel.report(
      'pds_error',
      'Failed for did:plc:secretuser123 token eyJhbGciOiJIUzI1NiJ9.payload.sig ?code=secret123&state=xyz #ghost=BSC1:abcdef123456',
    );
    expect(sendBeacon).toHaveBeenCalledTimes(1);

    // Rate-limit: send 5 more unique errors (total 6) -> 7th is dropped!
    for (let i = 2; i <= 8; i++) {
      tel.report('worker_error', `Unique error #${i}`);
    }
    expect(sendBeacon).toHaveBeenCalledTimes(6);
  });

  it('falls back to fetch when sendBeacon returns false or is missing, detects UA families, and wires global listeners safely', () => {
    const fetchMock = vi.fn<typeof fetch>().mockRejectedValue(new Error('network fail'));
    vi.stubGlobal('fetch', fetchMock);

    // sendBeacon returns false -> fetch fallback (swallows rejected fetch!)
    const { listeners } = stubBrowserEnv({
      userAgent:
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/130.0.0.0 Edg/130.0.0.0',
      sendBeacon: () => false,
    });
    const tel = new ClientErrorTelemetry('https://circuit-ref.mike10010100.com', () => ({
      mode: 'menu',
    }));

    const canvasListeners = new Map<string, Array<() => void>>();
    const mockCanvas = {
      addEventListener(type: string, fn: () => void) {
        const list = canvasListeners.get(type) ?? [];
        list.push(fn);
        canvasListeners.set(type, list);
      },
    } as unknown as HTMLCanvasElement;

    tel.installGlobalListeners(mockCanvas);
    tel.installGlobalListeners(mockCanvas); // idempotent second call
    expect(listeners.get('error')).toHaveLength(1);
    expect(listeners.get('unhandledrejection')).toHaveLength(1);
    expect(canvasListeners.get('webglcontextlost')).toHaveLength(1);

    // Trigger window error variants: message+filename, Error object without message, and empty fallback
    listeners.get('error')![0]({ message: 'Crash A', filename: 'main.js', lineno: 42 });
    listeners.get('error')![0]({ message: '', error: new Error('Error object crash') });
    listeners.get('error')![0]({ message: '', error: null });

    // Trigger unhandledrejection: benign iOS DB closed (suppressed!), real Error, string, unknown object
    const preventDefault = vi.fn<() => void>();
    listeners.get('unhandledrejection')![0]({
      reason: Object.assign(new Error('Database closed'), { stack: 'at cleanup (oauth.js:12)' }),
      preventDefault,
    });
    expect(preventDefault).toHaveBeenCalledTimes(1);

    listeners.get('unhandledrejection')![0]({
      reason: new Error('Real rejection error'),
      preventDefault: vi.fn<() => void>(),
    });
    listeners.get('unhandledrejection')![0]({
      reason: 'Rejected string reason',
      preventDefault: vi.fn<() => void>(),
    });
    canvasListeners.get('webglcontextlost')![0]();

    // 6 real errors reported (hits max 6 cap; benign iOS DB closed skipped!)
    expect(fetchMock).toHaveBeenCalledTimes(6);
    const firstBody = JSON.parse(fetchMock.mock.calls[0][1]?.body as string) as Record<
      string,
      unknown
    >;
    expect(firstBody.uaFamily).toBe('desktop/windows/edge');
    expect(firstBody.kind).toBe('pageerror');

    // Also test installGlobalListeners without canvas + unknown rejection reason + Linux Chrome UA
    const envLinux = stubBrowserEnv({
      userAgent:
        'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36',
    });
    const telLinux = new ClientErrorTelemetry('https://circuit-ref.mike10010100.com', () => ({}));
    telLinux.installGlobalListeners();
    envLinux.listeners.get('unhandledrejection')![0]({
      reason: { unknown: true },
      preventDefault: vi.fn<() => void>(),
    });
    const linuxBody = JSON.parse(fetchMock.mock.calls[6][1]?.body as string) as Record<
      string,
      unknown
    >;
    expect(linuxBody.uaFamily).toBe('desktop/linux/chrome');
    expect(linuxBody.message).toBe('Unhandled promise rejection');

    // Android Firefox UA
    stubBrowserEnv({
      userAgent: 'Mozilla/5.0 (Android 14; Mobile; rv:130.0) Gecko/130.0 Firefox/130.0',
    });
    const tel2 = new ClientErrorTelemetry('https://circuit-ref.mike10010100.com', () => ({}));
    tel2.report('p2p_error', 'webrtc ice failure');
    const body2 = JSON.parse(fetchMock.mock.calls[7][1]?.body as string) as Record<string, unknown>;
    expect(body2.uaFamily).toBe('mobile/android/firefox');

    // macOS custom UA + empty UA ('desktop/other/other') + throwing sendBeacon
    stubBrowserEnv({
      userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) CustomAgent/1.0',
      sendBeacon: () => {
        throw new Error('beacon threw');
      },
    });
    const tel3 = new ClientErrorTelemetry('https://circuit-ref.mike10010100.com', () => ({}));
    expect(() => tel3.report('referee_error', 'referee failed')).not.toThrow();

    stubBrowserEnv({ userAgent: '' });
    const telEmptyUa = new ClientErrorTelemetry('https://circuit-ref.mike10010100.com', () => ({}));
    telEmptyUa.report('referee_error', 'empty ua error');
    const bodyEmptyUa = JSON.parse(fetchMock.mock.calls[8][1]?.body as string) as Record<
      string,
      unknown
    >;
    expect(bodyEmptyUa.uaFamily).toBe('desktop/other/other');

    // Undefined navigator -> uaFamily 'unknown'
    vi.stubGlobal('navigator', undefined);
    const tel4 = new ClientErrorTelemetry('https://circuit-ref.mike10010100.com', () => ({}));
    tel4.report('referee_error', 'no navigator error');
    const body4 = JSON.parse(fetchMock.mock.calls[9][1]?.body as string) as Record<string, unknown>;
    expect(body4.uaFamily).toBe('unknown');
  });
});
