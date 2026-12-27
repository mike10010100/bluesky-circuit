import { beforeAll, describe, expect, it, vi } from 'vitest';
import {
  handleRefereeRequest,
  default as refereeWorkerDefault,
  type RefereeWorkerEnv,
} from '../referee-worker/src/index';
import { ALL_CARS } from '../src/content/cars';
import { ALL_TRACKS } from '../src/content/tracks';
import { crc32, toBase64Url } from '../src/sim/codecUtils';
import {
  computeTrajectoryFingerprint,
  getCanonicalTrack,
  getMinTheoreticalLapMs,
  registerDynamicTrack,
  unregisterDynamicTrack,
  verifyAtprotoLapRecord,
} from '../src/sim/ghostVerifier';
import { analyzeInputForensics } from '../src/sim/inputForensics';
import {
  decodeInputProof,
  encodeInputProof,
  INPUT_PROOF_PREFIX,
  InputProofRecorder,
  MAX_PROOF_ENCODED_LEN,
  verifyInputProofDeterministic,
  verifyInputProofInputChainFast,
  type InputProofData,
} from '../src/sim/inputProof';
import { RaceSimulation } from '../src/sim/raceState';
import { ExecutionChainHasher } from '../src/sim/sha256';
import { TrackSpline } from '../src/sim/spline';
import { SIM_VERSION, type GhostReplayData, type TrackDefinition } from '../src/sim/types';
import { encodeGhostCode, GhostRecorder, synthesizeParGhost } from '../src/storage/ghostCodec';
import { clearRefereeKeyCache, verifyRefereeStamp } from '../src/storage/refereeClient';

const CLASSIC_TRACK = ALL_TRACKS.find((t) => t.id === 'azure-bay-sprint')!;
const LOOP_STUNT_TRACK = ALL_TRACKS.find((t) => t.id === 'stunt-aqua-tube')!;
const TEST_CAR = ALL_CARS.find((c) => c.id === 'vectra-f94')!;

interface RecordedLapBundle {
  proof: InputProofData;
  bsc2: string;
  ghost: GhostReplayData;
  ghostCode: string;
}

async function recordSoloLap(
  track: TrackDefinition,
  anchor = '',
  manualTransmission = false,
): Promise<RecordedLapBundle> {
  const sim = new RaceSimulation({
    track,
    playerSpec: TEST_CAR,
    allSpecs: [TEST_CAR],
    aiCount: 0,
    difficulty: 'pro',
    laps: 3,
    manualTransmission,
    playerName: 'mike10010100.com',
    rngSeed: 42,
    timeAttack: true,
  });
  sim.phase = 'racing';
  sim.countdownSec = 0;
  sim.lastCountdownBeat = 0;

  const rec = new InputProofRecorder(
    track.id,
    TEST_CAR.id,
    'mike10010100.com',
    manualTransmission,
    anchor,
  );
  const ghostRec = new GhostRecorder(track.id, TEST_CAR.id, 'mike10010100.com');
  let capturedProof: InputProofData | null = null;
  let capturedGhost: GhostReplayData | null = null;

  for (let i = 0; i < 60 * 75; i++) {
    sim.step(
      1 / 60,
      { throttle: 0, brake: 0, steer: 0, drift: false },
      {
        autopilotPlayer: true,
        onFixedStep: (dt) => {
          const g = ghostRec.recordStep(sim.playerCar, dt);
          const p = sim.lastTimeAttackTick
            ? rec.recordTick(sim.lastTimeAttackTick, sim.playerCar)
            : null;
          if (p && !capturedProof) {
            capturedProof = p;
            capturedGhost = g;
          }
        },
      },
    );
    if (capturedProof) break;
  }

  if (!capturedProof || !capturedGhost) {
    throw new Error(`Failed to record autopilot lap on ${track.id}`);
  }
  const bsc2 = await encodeInputProof(capturedProof);
  const ghostCode = await encodeGhostCode(capturedGhost);
  return { proof: capturedProof, bsc2, ghost: capturedGhost, ghostCode };
}

function buildRawBsc2(
  headerObj: Record<string, unknown>,
  payload: Uint8Array,
  corruptCrc = false,
): string {
  const headerBytes = new TextEncoder().encode(JSON.stringify(headerObj));
  const bodyLen = 2 + headerBytes.byteLength + payload.byteLength;
  const full = new Uint8Array(bodyLen + 4);
  const dv = new DataView(full.buffer);
  dv.setUint16(0, headerBytes.byteLength, false);
  full.set(headerBytes, 2);
  full.set(payload, 2 + headerBytes.byteLength);
  const crc = crc32(full.subarray(0, bodyLen));
  dv.setUint32(bodyLen, corruptCrc ? (crc ^ 1) >>> 0 : crc, false);
  return `${INPUT_PROOF_PREFIX}${toBase64Url(full)}`;
}

function makeSignedFastProof(overrides: {
  trackId?: string;
  carId?: string;
  lapMs?: number;
  simVersion?: string;
  anchor?: string;
  totalTicks?: number;
  steerFn?: (i: number) => number;
}): InputProofData {
  const trackId = overrides.trackId ?? CLASSIC_TRACK.id;
  const carId = overrides.carId ?? TEST_CAR.id;
  const lapMs = overrides.lapMs ?? 24_000;
  const simVersion = overrides.simVersion ?? SIM_VERSION;
  const anchor = overrides.anchor ?? '';
  const n = overrides.totalTicks ?? 2400; // 20s @ 120Hz
  const steerQ = new Int8Array(n);
  const throttleQ = new Uint8Array(n).fill(255);
  const brakeQ = new Uint8Array(n);
  const flags = new Uint8Array(n);
  const sectorMs = [Math.round(lapMs * 0.25), Math.round(lapMs * 0.5), Math.round(lapMs * 0.75)];

  const hasher = new ExecutionChainHasher(simVersion, trackId, carId, false, anchor);
  for (let i = 0; i < n; i++) {
    const s = overrides.steerFn ? overrides.steerFn(i) : Math.round(Math.sin(i / 45) * 85);
    steerQ[i] = s;
    hasher.pushTick(s, 255, 0, 0, 0, 0, 0, 0, 1, 0);
  }
  const commit = hasher.snapshotLapCommitments({
    targetLap: 1,
    totalTicks: n,
    lapMs,
    sectorMs,
    stateS: 0,
    stateD: 0,
    stateVLong: 0,
    statePsi: 0,
    lap: 1,
    checkpointMask: 0,
  });

  return {
    version: 2,
    trackId,
    carId,
    lapMs,
    sectorMs,
    handle: 'mike10010100.com',
    simVersion,
    manualTransmission: false,
    targetLap: 1,
    totalTicks: n,
    hz: 120,
    proofHash: commit.proofHash,
    stateHash: commit.stateHash,
    ...(anchor ? { anchor } : {}),
    steerQ,
    throttleQ,
    brakeQ,
    flags,
  };
}

function reSignProof(
  base: InputProofData,
  patch: { simVersion?: string; lapMs?: number; sectorMs?: number[] },
): InputProofData {
  const sv = patch.simVersion ?? base.simVersion;
  const lapMs = patch.lapMs ?? base.lapMs;
  const sectorMs = patch.sectorMs ?? base.sectorMs;
  const hasher = new ExecutionChainHasher(
    sv,
    base.trackId,
    base.carId,
    base.manualTransmission,
    base.anchor ?? '',
  );
  for (let i = 0; i < base.totalTicks; i++) {
    hasher.pushTick(
      base.steerQ[i],
      base.throttleQ[i],
      base.brakeQ[i],
      base.flags[i],
      0,
      0,
      0,
      0,
      0,
      0,
    );
  }
  const commit = hasher.snapshotLapCommitments({
    targetLap: base.targetLap,
    totalTicks: base.totalTicks,
    lapMs,
    sectorMs,
    stateS: 0,
    stateD: 0,
    stateVLong: 0,
    statePsi: 0,
    lap: 0,
    checkpointMask: 0,
  });
  return { ...base, simVersion: sv, lapMs, sectorMs, proofHash: commit.proofHash };
}

let classicLap: RecordedLapBundle;
let stuntLap: RecordedLapBundle;

beforeAll(async () => {
  classicLap = await recordSoloLap(CLASSIC_TRACK, 'drand:12345:0123456789abcdef');
  stuntLap = await recordSoloLap(LOOP_STUNT_TRACK, '');
});

describe('inputForensics (human vs bot / TAS detection)', () => {
  it('returns clean report for short samples, smooth analog steering, and normal digital keyboard input', () => {
    const shortRes = analyzeInputForensics(
      new Int8Array(80),
      new Uint8Array(80),
      new Uint8Array(80),
    );
    expect(shortRes.suspect).toBe(false);
    expect(shortRes.score).toBe(0);
    expect(shortRes.summary).toBe('Short sample');

    const n = 1200;
    const smoothSteer = new Int8Array(n);
    const fullThrottle = new Uint8Array(n).fill(255);
    const noBrake = new Uint8Array(n);
    for (let i = 0; i < n; i++) {
      smoothSteer[i] = Math.round(Math.sin(i / 45) * 90);
    }
    const humanAnalog = analyzeInputForensics(smoothSteer, fullThrottle, noBrake);
    expect(humanAnalog.suspect).toBe(false);
    expect(humanAnalog.score).toBe(0);
    expect(humanAnalog.stats.analogTickRatio).toBeGreaterThan(0.5);

    // Clean keyboard driver holding full lock for 20 ticks at a time with generous gaps
    const kbSteer = new Int8Array(n);
    for (let i = 0; i < n; i++) {
      const phase = i % 100;
      kbSteer[i] = phase < 25 ? 127 : phase >= 50 && phase < 75 ? -127 : 0;
    }
    const humanKb = analyzeInputForensics(kbSteer, fullThrottle, noBrake);
    expect(humanKb.suspect).toBe(false);
    expect(humanKb.stats.analogTickRatio).toBe(0);
  });

  it('flags bang-bang reversals, analog stick teleports, and inhuman PWM micro-tapping', () => {
    const n = 1200;
    const fullThrottle = new Uint8Array(n).fill(255);
    const noBrake = new Uint8Array(n);

    // 1. Bang-bang robotic steering (+127 <-> -127 every 2 ticks = 16.6ms)
    const bangSteer = new Int8Array(n);
    for (let i = 0; i < n; i++) bangSteer[i] = i % 4 < 2 ? 127 : -127;
    const bangReport = analyzeInputForensics(bangSteer, fullThrottle, noBrake);
    expect(bangReport.suspect).toBe(true);
    expect(bangReport.flags.some((f) => f.startsWith('SUBHUMAN_REVERSALS'))).toBe(true);
    expect(bangReport.stats.subHumanReversals).toBeGreaterThan(100);

    // 2. Analog stick teleport (uses intermediate analog values + instant -125 -> +125 jumps)
    const teleSteer = new Int8Array(n);
    for (let i = 0; i < n; i++) teleSteer[i] = Math.round(Math.sin(i / 30) * 70);
    for (let k = 100; k < 700; k += 50) {
      teleSteer[k] = -125;
      teleSteer[k + 1] = 125;
    }
    const teleReport = analyzeInputForensics(teleSteer, fullThrottle, noBrake);
    expect(teleReport.suspect).toBe(true);
    expect(teleReport.flags.some((f) => f.startsWith('ANALOG_TELEPORT'))).toBe(true);
    expect(teleReport.stats.analogTeleports).toBeGreaterThanOrEqual(10);

    // 3. Inhuman rapid PWM micro-tapping on throttle & brake (0 -> 255 -> 0 every single tick!)
    const calmSteer = new Int8Array(n);
    const pwmThrottle = new Uint8Array(n);
    const pwmBrake = new Uint8Array(n);
    for (let i = 0; i < n; i++) {
      pwmThrottle[i] = i % 2 === 0 ? 255 : 0;
      pwmBrake[i] = i % 4 === 1 ? 255 : 0;
    }
    const pwmReport = analyzeInputForensics(calmSteer, pwmThrottle, pwmBrake);
    expect(pwmReport.suspect).toBe(true);
    expect(pwmReport.flags.some((f) => f.startsWith('PWM_MICRO_TAPPING'))).toBe(true);
    expect(pwmReport.stats.pwmPulseBursts).toBeGreaterThan(10);
  });
});

describe('inputProof (BSC2 encode/decode, deterministic replay & fast chain verifier)', () => {
  it('verifies real recorded classic and 360°-loop stunt laps bit-exactly (0 ms & exact stateHash)', async () => {
    const decoded = await decodeInputProof(classicLap.bsc2);
    expect(decoded.trackId).toBe(CLASSIC_TRACK.id);
    expect(decoded.carId).toBe(TEST_CAR.id);
    expect(decoded.anchor).toBe('drand:12345:0123456789abcdef');
    expect(decoded.totalTicks).toBe(classicLap.proof.totalTicks);

    // Full deterministic 120 Hz replay + ghost parity check on classic track
    const resClassic = await verifyInputProofDeterministic(classicLap.bsc2, {
      trackId: CLASSIC_TRACK.id,
      carId: TEST_CAR.id,
      lapMs: classicLap.proof.lapMs,
      simVersion: SIM_VERSION,
      proofHash: classicLap.proof.proofHash,
      anchor: classicLap.proof.anchor,
      ghostCode: classicLap.ghostCode,
    });
    expect(resClassic.ok).toBe(true);
    expect(resClassic.reason).toBe('SIM_VERIFIED_EXACT');
    expect(resClassic.exactStateMatch).toBe(true);
    expect(resClassic.simLapMs).toBe(classicLap.proof.lapMs);
    expect(resClassic.fingerprint).toMatch(/^fp1-[0-9a-f]{8}$/);
    expect(resClassic.forensics?.suspect).toBe(false);

    // Full deterministic 120 Hz replay on stunt track with 360° loop, ramp, gap, boost pads, tunnel & sweepers
    const resStunt = await verifyInputProofDeterministic(stuntLap.bsc2, {
      trackId: LOOP_STUNT_TRACK.id,
      carId: TEST_CAR.id,
      ghostCode: stuntLap.ghostCode,
    });
    expect(resStunt.ok).toBe(true);
    expect(resStunt.exactStateMatch).toBe(true);
    expect(resStunt.simLapMs).toBe(stuntLap.proof.lapMs);

    // Fast input-chain verifier happy path
    const resFast = await verifyInputProofInputChainFast(classicLap.bsc2, {
      trackId: CLASSIC_TRACK.id,
      carId: TEST_CAR.id,
      lapMs: classicLap.proof.lapMs,
      proofHash: classicLap.proof.proofHash,
      anchor: classicLap.proof.anchor,
    });
    expect(resFast.ok).toBe(true);
    expect(resFast.reason).toBe('INPUT_CHAIN_VERIFIED');
  });

  it('rejects malformed BSC2 envelopes, tampered CRCs, bad headers, and expectation mismatches', async () => {
    // encodeInputProof tick bounds
    const tooShort = { ...classicLap.proof, totalTicks: 10 };
    await expect(encodeInputProof(tooShort)).rejects.toThrow('out of bounds');

    // decodeInputProof rejection paths
    await expect(decodeInputProof('BSC1:abc')).rejects.toThrow('must start with "BSC2:"');
    await expect(decodeInputProof(`BSC2:${'A'.repeat(MAX_PROOF_ENCODED_LEN)}`)).rejects.toThrow(
      'maximum allowed length',
    );
    await expect(decodeInputProof(`BSC2:${toBase64Url(new Uint8Array(6))}`)).rejects.toThrow(
      'truncated',
    );

    // Tampered CRC
    const validHeader = {
      v: 2,
      t: CLASSIC_TRACK.id,
      c: TEST_CAR.id,
      l: 25000,
      sec: [6000, 12000, 18000],
      h: 'tester',
      sv: SIM_VERSION,
      mt: 0,
      tl: 1,
      nt: 60,
      hz: 120,
      z: 0,
      ph: classicLap.proof.proofHash,
      sh: classicLap.proof.stateHash,
    };
    const raw60 = new Uint8Array(60 * 4);
    await expect(decodeInputProof(buildRawBsc2(validHeader, raw60, true))).rejects.toThrow('CRC32');

    // Uncompressed (z: 0) valid payload decodes cleanly
    const uncompressed = await decodeInputProof(buildRawBsc2(validHeader, raw60, false));
    expect(uncompressed.totalTicks).toBe(60);

    // Invalid headerLen (< 20)
    const tinyHdr = new Uint8Array(16);
    const dvTiny = new DataView(tinyHdr.buffer);
    dvTiny.setUint16(0, 5, false);
    dvTiny.setUint32(12, crc32(tinyHdr.subarray(0, 12)), false);
    await expect(decodeInputProof(`BSC2:${toBase64Url(tinyHdr)}`)).rejects.toThrow(
      'header length invalid',
    );

    // Malformed header JSON
    const badJsonBytes = new TextEncoder().encode('{not valid json at all!!!');
    const badJsonFull = new Uint8Array(2 + badJsonBytes.byteLength + 4);
    const dvBad = new DataView(badJsonFull.buffer);
    dvBad.setUint16(0, badJsonBytes.byteLength, false);
    badJsonFull.set(badJsonBytes, 2);
    dvBad.setUint32(
      2 + badJsonBytes.byteLength,
      crc32(badJsonFull.subarray(0, 2 + badJsonBytes.byteLength)),
      false,
    );
    await expect(decodeInputProof(`BSC2:${toBase64Url(badJsonFull)}`)).rejects.toThrow(
      'header JSON malformed',
    );

    // Invalid header metadata (bad lapMs, bad hash format, bad version)
    await expect(decodeInputProof(buildRawBsc2({ ...validHeader, l: 100 }, raw60))).rejects.toThrow(
      'metadata failed',
    );
    await expect(
      decodeInputProof(buildRawBsc2({ ...validHeader, ph: 'sha256-short' }, raw60)),
    ).rejects.toThrow('metadata failed');
    await expect(decodeInputProof(buildRawBsc2({ ...validHeader, v: 99 }, raw60))).rejects.toThrow(
      'metadata failed',
    );

    // Expectation mismatches in verifyInputProofDeterministic & verifyInputProofInputChainFast
    expect((await verifyInputProofDeterministic('BSC1:nope')).reason).toMatch(/^INVALID_BSC2:/);
    expect(
      (await verifyInputProofDeterministic(classicLap.bsc2, { trackId: 'wrong-track' })).reason,
    ).toBe('TRACK_MISMATCH');
    expect(
      (await verifyInputProofDeterministic(classicLap.bsc2, { carId: 'wrong-car' })).reason,
    ).toBe('CAR_MISMATCH');
    expect(
      (await verifyInputProofDeterministic(classicLap.bsc2, { simVersion: '0.3.0' })).reason,
    ).toBe('SIM_VERSION_MISMATCH');
    expect((await verifyInputProofDeterministic(classicLap.bsc2, { lapMs: 99999 })).reason).toBe(
      'LAP_MS_HEADER_MISMATCH',
    );
    expect(
      (
        await verifyInputProofDeterministic(classicLap.bsc2, {
          proofHash: `sha256-${'0'.repeat(64)}`,
        })
      ).reason,
    ).toBe('PROOF_HASH_HEADER_MISMATCH');
    expect(
      (await verifyInputProofDeterministic(classicLap.bsc2, { anchor: 'drand:0:0' })).reason,
    ).toBe('ANCHOR_HEADER_MISMATCH');

    expect((await verifyInputProofInputChainFast('BSC1:nope')).reason).toMatch(/^INVALID_BSC2:/);
    expect(
      (await verifyInputProofInputChainFast(classicLap.bsc2, { trackId: 'other' })).reason,
    ).toBe('TRACK_MISMATCH');

    // Unknown track / car / unsupported simVersion
    const unkTrackBsc2 = await encodeInputProof(
      makeSignedFastProof({ trackId: 'nonexistent-track' }),
    );
    expect((await verifyInputProofDeterministic(unkTrackBsc2)).reason).toBe('UNKNOWN_TRACK');
    expect((await verifyInputProofInputChainFast(unkTrackBsc2)).reason).toBe('UNKNOWN_TRACK');

    const unkCarBsc2 = await encodeInputProof(makeSignedFastProof({ carId: 'nonexistent-car' }));
    expect((await verifyInputProofDeterministic(unkCarBsc2)).reason).toBe('UNKNOWN_CAR');
    expect((await verifyInputProofInputChainFast(unkCarBsc2)).reason).toBe('UNKNOWN_CAR');

    const badVerBsc2 = await encodeInputProof(makeSignedFastProof({ simVersion: '0.1.0' }));
    expect((await verifyInputProofDeterministic(badVerBsc2)).reason).toBe(
      'UNSUPPORTED_SIM_VERSION',
    );
    expect((await verifyInputProofInputChainFast(badVerBsc2)).reason).toBe(
      'UNSUPPORTED_SIM_VERSION',
    );

    // Tampered stateHash -> STRICT_STATE_HASH_MISMATCH
    const flippedState =
      classicLap.proof.stateHash.slice(0, -1) +
      (classicLap.proof.stateHash.endsWith('0') ? '1' : '0');
    const badStateBsc2 = await encodeInputProof({ ...classicLap.proof, stateHash: flippedState });
    expect((await verifyInputProofDeterministic(badStateBsc2)).reason).toBe(
      'STRICT_STATE_HASH_MISMATCH',
    );

    // Tampered anchor -> CRYPTO_PROOF_HASH_MISMATCH
    const badAnchorBsc2 = await encodeInputProof({
      ...classicLap.proof,
      anchor: 'drand:999:ffffffffffffffff',
    });
    expect((await verifyInputProofDeterministic(badAnchorBsc2)).reason).toBe(
      'CRYPTO_PROOF_HASH_MISMATCH',
    );
    expect((await verifyInputProofInputChainFast(badAnchorBsc2)).reason).toBe(
      'CRYPTO_PROOF_HASH_MISMATCH',
    );

    // Valid proofHash for inputs that do NOT complete a lap -> SIM_DID_NOT_COMPLETE_LAP
    const shortValidBsc2 = await encodeInputProof(makeSignedFastProof({ totalTicks: 180 }));
    expect((await verifyInputProofDeterministic(shortValidBsc2)).reason).toBe(
      'SIM_DID_NOT_COMPLETE_LAP',
    );

    // Claimed ghostCode spoofing checks
    expect(
      (await verifyInputProofDeterministic(classicLap.bsc2, { ghostCode: 'BSC1:corrupt' })).reason,
    ).toBe('CLAIMED_GHOST_DECODE_FAILED');
    const wrongHdrGhost = await encodeGhostCode({
      ...classicLap.ghost,
      lapMs: classicLap.ghost.lapMs + 500,
    });
    expect(
      (await verifyInputProofDeterministic(classicLap.bsc2, { ghostCode: wrongHdrGhost })).reason,
    ).toBe('CLAIMED_GHOST_HEADER_MISMATCH');
    const shortGhost = await encodeGhostCode({
      ...classicLap.ghost,
      samples: classicLap.ghost.samples.slice(0, 20),
    });
    expect(
      (await verifyInputProofDeterministic(classicLap.bsc2, { ghostCode: shortGhost })).reason,
    ).toBe('CLAIMED_GHOST_LENGTH_MISMATCH');
    const spoofedSamples = classicLap.ghost.samples.map((s, idx) =>
      idx === 40 ? { ...s, d: s.d + 3.0 } : s,
    );
    const spoofedGhost = await encodeGhostCode({ ...classicLap.ghost, samples: spoofedSamples });
    expect(
      (await verifyInputProofDeterministic(classicLap.bsc2, { ghostCode: spoofedGhost })).reason,
    ).toBe('CLAIMED_GHOST_TRAJECTORY_MISMATCH');

    // InputProofRecorder live preview, growth (>4096 ticks), lap transitions & reset
    const rec = new InputProofRecorder(CLASSIC_TRACK.id, TEST_CAR.id, '', false);
    expect(rec.totalTicks).toBe(0);
    expect(rec.isOverflowed).toBe(false);
    expect(rec.getLiveChainPreview()).toMatch(/^[0-9a-f]{8}$/);
    const dummySim = new RaceSimulation({
      track: CLASSIC_TRACK,
      playerSpec: TEST_CAR,
      allSpecs: [TEST_CAR],
      aiCount: 0,
      difficulty: 'pro',
      laps: 3,
      manualTransmission: false,
      timeAttack: true,
      rngSeed: 1,
    });
    const dummyCar = dummySim.playerCar;
    dummyCar.lap = 0;
    expect(rec.recordTick({ steerQ: 0, throttleQ: 255, brakeQ: 0, flags: 0 }, dummyCar)).toBeNull();
    dummyCar.lap = 1;
    // Grow internal buffer past initial 4096 capacity
    for (let i = 0; i < 4100; i++) {
      rec.recordTick({ steerQ: 0, throttleQ: 255, brakeQ: 0, flags: 0 }, dummyCar);
    }
    expect(rec.totalTicks).toBe(4101);

    // Re-signed timing/sector mismatch checks on strict SIM_VERSION & legacy 0.3.0 tolerance branch
    const strictBadLap = await encodeInputProof(
      reSignProof(classicLap.proof, { lapMs: classicLap.proof.lapMs + 50 }),
    );
    expect((await verifyInputProofDeterministic(strictBadLap)).reason).toMatch(
      /^STRICT_LAP_TIME_MISMATCH/,
    );

    const legacyOk = await encodeInputProof(reSignProof(classicLap.proof, { simVersion: '0.3.0' }));
    const legacyOkRes = await verifyInputProofDeterministic(legacyOk);
    expect(legacyOkRes.ok).toBe(true);
    expect(legacyOkRes.reason).toBe('SIM_VERIFIED_CROSS_ENGINE');

    const legacyBadLap = await encodeInputProof(
      reSignProof(classicLap.proof, { simVersion: '0.3.0', lapMs: classicLap.proof.lapMs + 100 }),
    );
    expect((await verifyInputProofDeterministic(legacyBadLap)).reason).toMatch(
      /^SIM_LAP_TIME_MISMATCH/,
    );

    const legacyBadSec = await encodeInputProof(
      reSignProof(classicLap.proof, {
        simVersion: '0.3.0',
        sectorMs: [
          classicLap.proof.sectorMs[0] + 100,
          classicLap.proof.sectorMs[1],
          classicLap.proof.sectorMs[2],
        ],
      }),
    );
    expect((await verifyInputProofDeterministic(legacyBadSec)).reason).toBe(
      'SIM_SECTOR_TIME_MISMATCH',
    );
  });
});

describe('ghostVerifier (dynamic tracks, built-in protection & kinematic anti-cheat)', () => {
  it('registers/unregisters custom tracks while protecting built-in tracks from overwrite or deletion', () => {
    const builtInId = CLASSIC_TRACK.id;
    const original = getCanonicalTrack(builtInId)!;

    // Attempting to overwrite or unregister a built-in track MUST be ignored
    registerDynamicTrack({ ...original, name: 'HACKED TRACK' });
    expect(getCanonicalTrack(builtInId)?.name).toBe(original.name);
    unregisterDynamicTrack(builtInId);
    expect(getCanonicalTrack(builtInId)?.id).toBe(builtInId);

    // Dynamic custom track registration + min lap time + unregistration
    const customTrack: TrackDefinition = {
      ...original,
      id: 'custom-test-track-42',
      name: 'CUSTOM TEST',
      isCustom: true,
    };
    registerDynamicTrack(customTrack);
    expect(getCanonicalTrack('custom-test-track-42')?.name).toBe('CUSTOM TEST');
    expect(getMinTheoreticalLapMs('custom-test-track-42', TEST_CAR.id)).toBeGreaterThan(10_000);
    // Repeat call hits minLapMsCache
    expect(getMinTheoreticalLapMs('custom-test-track-42', TEST_CAR.id)).toBeGreaterThan(10_000);
    unregisterDynamicTrack('custom-test-track-42');
    expect(getCanonicalTrack('custom-test-track-42')).toBeUndefined();
    expect(getMinTheoreticalLapMs('unknown-track', TEST_CAR.id)).toBe(10_000);
  });

  it('verifies authentic classic & 360°-loop stunt laps and catches every kinematic anti-cheat violation', async () => {
    const baseRecord = {
      trackId: CLASSIC_TRACK.id,
      carId: TEST_CAR.id,
      lapMs: classicLap.ghost.lapMs,
      sectorMs: classicLap.ghost.sectorMs,
      simVersion: SIM_VERSION,
      ghostCode: classicLap.ghostCode,
    };

    // Happy paths: authentic classic lap + authentic 360°-loop stunt lap (loop exemption!)
    const okClassic = await verifyAtprotoLapRecord(baseRecord);
    expect(okClassic.ok).toBe(true);
    expect(okClassic.reason).toBe('VERIFIED');
    expect(okClassic.fingerprint).toMatch(/^fp1-[0-9a-f]{8}$/);

    const okStuntLoop = await verifyAtprotoLapRecord({
      trackId: LOOP_STUNT_TRACK.id,
      carId: TEST_CAR.id,
      lapMs: stuntLap.ghost.lapMs,
      sectorMs: stuntLap.ghost.sectorMs,
      simVersion: SIM_VERSION,
      ghostCode: stuntLap.ghostCode,
    });
    expect(okStuntLoop.ok).toBe(true);
    expect(okStuntLoop.reason).toBe('VERIFIED');

    // Gate 0: basic metadata & theoretical lower-bound rejections
    expect((await verifyAtprotoLapRecord({ ...baseRecord, trackId: 'no-such-track' })).reason).toBe(
      'UNKNOWN_TRACK',
    );
    expect((await verifyAtprotoLapRecord({ ...baseRecord, carId: 'no-such-car' })).reason).toBe(
      'UNKNOWN_CAR',
    );
    expect((await verifyAtprotoLapRecord({ ...baseRecord, simVersion: '0.1.0' })).reason).toBe(
      'UNSUPPORTED_SIM_VERSION',
    );
    expect((await verifyAtprotoLapRecord({ ...baseRecord, ghostCode: undefined })).reason).toBe(
      'MISSING_GHOST',
    );
    expect((await verifyAtprotoLapRecord({ ...baseRecord, lapMs: 5000 })).reason).toBe(
      'IMPOSSIBLE_LAP_TIME',
    );
    expect((await verifyAtprotoLapRecord({ ...baseRecord, lapMs: 700_000 })).reason).toBe(
      'IMPOSSIBLE_LAP_TIME',
    );
    expect(
      (await verifyAtprotoLapRecord({ ...baseRecord, ghostCode: 'BSC1:not-valid' })).reason,
    ).toBe('INVALID_GHOST_PAYLOAD');

    // Gate 1: header mismatch
    expect(
      (await verifyAtprotoLapRecord({ ...baseRecord, lapMs: baseRecord.lapMs + 1000 })).reason,
    ).toBe('HEADER_MISMATCH');

    // Gate 2: sample count mismatch
    const shortSamplesCode = await encodeGhostCode({
      ...classicLap.ghost,
      samples: classicLap.ghost.samples.slice(0, 40),
    });
    expect(
      (await verifyAtprotoLapRecord({ ...baseRecord, ghostCode: shortSamplesCode })).reason,
    ).toBe('SAMPLE_COUNT_MISMATCH');

    // Gate 3: start/finish open
    const openStartSamples = classicLap.ghost.samples.map((s, i) =>
      i === 0 ? { ...s, s: 120 } : s,
    );
    expect(
      (
        await verifyAtprotoLapRecord({
          ...baseRecord,
          ghostCode: await encodeGhostCode({ ...classicLap.ghost, samples: openStartSamples }),
        })
      ).reason,
    ).toBe('START_FINISH_OPEN');

    // Gate 4: invalid altitude (> 2.8m on classic track)
    const highAltSamples = classicLap.ghost.samples.map((s, i) =>
      i === 20 ? { ...s, yOffset: 5.0 } : s,
    );
    expect(
      (
        await verifyAtprotoLapRecord({
          ...baseRecord,
          ghostCode: await encodeGhostCode({ ...classicLap.ghost, samples: highAltSamples }),
        })
      ).reason,
    ).toBe('INVALID_ALTITUDE');

    // Gate 4: out of bounds (|d| > wallLimit)
    const oobSamples = classicLap.ghost.samples.map((s, i) => (i === 20 ? { ...s, d: 40 } : s));
    expect(
      (
        await verifyAtprotoLapRecord({
          ...baseRecord,
          ghostCode: await encodeGhostCode({ ...classicLap.ghost, samples: oobSamples }),
        })
      ).reason,
    ).toBe('OUT_OF_BOUNDS');

    // Gate 4: missing checkpoints / arc length mismatch (drive out and back to s=0)
    const n = classicLap.ghost.samples.length;
    const halfSamples = classicLap.ghost.samples.map((s, i) => ({
      ...s,
      s: i < n / 2 ? i * 1.5 : (n - 1 - i) * 1.5,
    }));
    expect(
      (
        await verifyAtprotoLapRecord({
          ...baseRecord,
          ghostCode: await encodeGhostCode({ ...classicLap.ghost, samples: halfSamples }),
        })
      ).reason,
    ).toBe('ARC_LENGTH_MISMATCH');

    // Gate 4: checkpoint order violation (skip directly over CP2 so cpMask never hits 7 while still covering L)
    const spline = new TrackSpline(CLASSIC_TRACK);
    const L = spline.totalLength;
    const skipCpSamples = classicLap.ghost.samples.map((s) => ({ ...s }));
    // Collapse the middle section so unwrapped jumps across 0.25*L and 0.50*L in a single step
    for (let i = 0; i < skipCpSamples.length; i++) {
      const frac = i / (skipCpSamples.length - 1);
      const sVal =
        frac < 0.3 ? frac * 0.6 * L : Math.min(L - 0.1, (0.55 + (frac - 0.3) * 0.64) * L);
      skipCpSamples[i] = { ...skipCpSamples[i], s: sVal };
    }
    expect(
      (
        await verifyAtprotoLapRecord({
          ...baseRecord,
          sectorMs: [],
          ghostCode: await encodeGhostCode({ ...classicLap.ghost, samples: skipCpSamples }),
        })
      ).reason,
    ).toBe('CHECKPOINT_ORDER');

    // Gate 4: sector time mismatch (> 350ms off trajectory crossings)
    expect(
      (
        await verifyAtprotoLapRecord({
          ...baseRecord,
          sectorMs: [baseRecord.sectorMs[0] + 2000, baseRecord.sectorMs[1], baseRecord.sectorMs[2]],
        })
      ).reason,
    ).toBe('SECTOR_TIME_MISMATCH');

    // Gate 5: teleport speed (single-step massive s jump)
    const teleSamples = classicLap.ghost.samples.map((s, i) =>
      i === 60 ? { ...s, s: s.s + 25 } : s,
    );
    expect(
      (
        await verifyAtprotoLapRecord({
          ...baseRecord,
          ghostCode: await encodeGhostCode({ ...classicLap.ghost, samples: teleSamples }),
        })
      ).reason,
    ).toBe('TELEPORT_SPEED');

    // Gate 5: heading incoherent (pointing backwards +PI all lap)
    const backSamples = classicLap.ghost.samples.map((s) => ({ ...s, psi: Math.PI }));
    expect(
      (
        await verifyAtprotoLapRecord({
          ...baseRecord,
          ghostCode: await encodeGhostCode({ ...classicLap.ghost, samples: backSamples }),
        })
      ).reason,
    ).toBe('HEADING_INCOHERENT');

    // Gate 5: off-track overspeed (smoothly drift off-track and sustain > 1.5s at highway speed)
    const offTrackSamples = classicLap.ghost.samples.map((s, i) => {
      const ts = spline.sampleAtS(s.s);
      const targetD = ts.halfWidth + 2.4;
      if (i >= 70 && i < 80) {
        const alpha = (i - 70 + 1) / 10;
        return { ...s, d: s.d + (targetD - s.d) * alpha };
      }
      if (i >= 80 && i <= 140) {
        return { ...s, d: targetD };
      }
      if (i > 140 && i <= 150) {
        const alpha = (150 - i) / 10;
        return { ...s, d: s.d + (targetD - s.d) * alpha };
      }
      return s;
    });
    expect(
      (
        await verifyAtprotoLapRecord({
          ...baseRecord,
          ghostCode: await encodeGhostCode({ ...classicLap.ghost, samples: offTrackSamples }),
        })
      ).reason,
    ).toBe('OFFTRACK_OVERSPEED');

    // Gate 5: impossible longitudinal acceleration (clean 45s lap with 15 m/s -> 75 m/s step jump = 240 m/s^2!)
    const accelLapMs = 45_000;
    const accelN = Math.round((accelLapMs / 1000) * 20) + 2;
    const accelSamples: GhostReplayData['samples'] = [];
    let accS = 0;
    const restCount = accelN - 31;
    for (let i = 0; i < accelN; i++) {
      if (i > 0) {
        if (i <= 20)
          accS += 0.75; // 15 m/s
        else if (i <= 30)
          accS += 3.75; // 75 m/s (<= maxSingleStepSpeed, but +240 m/s^2 over 0.25s!)
        else accS += (L - (20 * 0.75 + 10 * 3.75)) / restCount;
      }
      accelSamples.push({ s: Math.min(L - 0.1, accS), d: 0, yOffset: 0, psi: 0, steer: 0 });
    }
    expect(
      (
        await verifyAtprotoLapRecord({
          trackId: CLASSIC_TRACK.id,
          carId: TEST_CAR.id,
          lapMs: accelLapMs,
          sectorMs: [],
          simVersion: SIM_VERSION,
          ghostCode: await encodeGhostCode({
            version: 1,
            trackId: CLASSIC_TRACK.id,
            carId: TEST_CAR.id,
            lapMs: accelLapMs,
            sectorMs: [],
            handle: 'booster',
            simVersion: SIM_VERSION,
            hz: 20,
            samples: accelSamples,
          }),
        })
      ).reason,
    ).toBe('IMPOSSIBLE_ACCEL');

    // Gate 5: sustained overspeed (compress a 20s-pace lap to 17.5s with high speed across whole lap)
    const fastSamples: GhostReplayData['samples'] = [];
    const fastLapMs = getMinTheoreticalLapMs(CLASSIC_TRACK.id, TEST_CAR.id) + 500;
    const fastN = Math.round((fastLapMs / 1000) * 20) + 2;
    const fastL = spline.totalLength;
    for (let i = 0; i < fastN; i++) {
      const frac = i / (fastN - 1);
      fastSamples.push({
        s: Math.min(fastL - 0.1, frac * fastL),
        d: 0,
        yOffset: 0,
        psi: 0,
        steer: 0,
      });
    }
    const fastGhost: GhostReplayData = {
      version: 1,
      trackId: CLASSIC_TRACK.id,
      carId: TEST_CAR.id,
      lapMs: fastLapMs,
      sectorMs: [
        Math.round(fastLapMs * 0.25),
        Math.round(fastLapMs * 0.5),
        Math.round(fastLapMs * 0.75),
      ],
      handle: 'cheater',
      simVersion: SIM_VERSION,
      hz: 20,
      samples: fastSamples,
    };
    expect(
      (
        await verifyAtprotoLapRecord({
          trackId: CLASSIC_TRACK.id,
          carId: TEST_CAR.id,
          lapMs: fastLapMs,
          sectorMs: fastGhost.sectorMs,
          simVersion: SIM_VERSION,
          ghostCode: await encodeGhostCode(fastGhost),
        })
      ).reason,
    ).toBe('SUSTAINED_OVERSPEED');

    // Gate 5: impossible lateral G (constant 45 m/s speed with rapid triangular wave d -> huge omega * v, low accel!)
    const zigLapMs = 45_000;
    const zigN = Math.round((zigLapMs / 1000) * 20) + 2;
    const zigSamples: GhostReplayData['samples'] = [];
    for (let i = 0; i < zigN; i++) {
      const frac = i / (zigN - 1);
      const phase = i % 12;
      // 6-sample triangle sweep [-5.5m .. +5.5m] -> vLat alternates +/-36.6 m/s while vLong = 43 m/s (spd ~56 m/s, heading flips ~1.4 rad in 0.30s -> aLat ~260 m/s^2!)
      const dWave =
        i >= 20 && i < 160 ? (phase < 6 ? -5.5 + phase * 2.2 : 5.5 - (phase - 6) * 2.2) : 0;
      zigSamples.push({
        s: Math.min(L - 0.1, frac * L),
        d: dWave,
        yOffset: 0,
        psi: 0,
        steer: 0,
      });
    }
    const zigRes = await verifyAtprotoLapRecord({
      trackId: CLASSIC_TRACK.id,
      carId: TEST_CAR.id,
      lapMs: zigLapMs,
      sectorMs: [],
      simVersion: SIM_VERSION,
      ghostCode: await encodeGhostCode({
        version: 1,
        trackId: CLASSIC_TRACK.id,
        carId: TEST_CAR.id,
        lapMs: zigLapMs,
        sectorMs: [],
        handle: 'zigger',
        simVersion: SIM_VERSION,
        hz: 20,
        samples: zigSamples,
      }),
    });
    expect(zigRes.reason).toBe('IMPOSSIBLE_LATERAL_G');

    // Gate 6: Par-ghost clone detection vs allowParGhosts bypass
    const parGhost = synthesizeParGhost(spline, 'gold', TEST_CAR.id);
    const parCode = await encodeGhostCode(parGhost);
    const parRec = {
      trackId: CLASSIC_TRACK.id,
      carId: TEST_CAR.id,
      lapMs: parGhost.lapMs,
      sectorMs: [],
      simVersion: SIM_VERSION,
      ghostCode: parCode,
    };
    expect((await verifyAtprotoLapRecord(parRec)).reason).toBe('PAR_GHOST_CLONE');
    expect((await verifyAtprotoLapRecord(parRec, { allowParGhosts: true })).ok).toBe(true);
    expect(computeTrajectoryFingerprint(parGhost, spline)).toMatch(/^fp1-[0-9a-f]{8}$/);
  });
});

describe('referee-worker (Cloudflare stateless HMAC + pacing + Ed25519 BSCS1 stamps + telemetry)', () => {
  const BASE = 'https://referee.blueskycircuit.test';
  const ENV: RefereeWorkerEnv = {
    REFEREE_HMAC_SECRET: 'unit-test-hmac-secret-bluesky-circuit',
    REFEREE_KEY_ID: 'ref-unit-v1',
    REFEREE_ISSUER: BASE,
  };

  function postJson(path: string, body: unknown): Request {
    return new Request(`${BASE}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    });
  }

  it('serves CORS preflight, health, Ed25519 pubkey (both ephemeral & explicit private JWK), and 404 for unknown routes', async () => {
    const optRes = await handleRefereeRequest(
      new Request(`${BASE}/v1/session/start`, { method: 'OPTIONS' }),
      ENV,
    );
    expect(optRes.status).toBe(204);
    expect(optRes.headers.get('access-control-allow-origin')).toBe('*');

    const healthRes = await handleRefereeRequest(new Request(`${BASE}/health`), ENV);
    expect(healthRes.status).toBe(200);
    const healthJson = (await healthRes.json()) as { ok: boolean; service: string; kid: string };
    expect(healthJson.ok).toBe(true);
    expect(healthJson.service).toBe('bluesky-circuit-referee');
    expect(healthJson.kid).toBe('ref-unit-v1');

    const rootRes = await refereeWorkerDefault.fetch(new Request(`${BASE}/`), ENV);
    expect(rootRes.status).toBe(200);

    // Ephemeral pubkey endpoint
    const pkRes = await handleRefereeRequest(
      new Request(`${BASE}/.well-known/referee-pubkey.json`),
      ENV,
    );
    expect(pkRes.status).toBe(200);
    expect(pkRes.headers.get('cache-control')).toContain('max-age=3600');
    const pkJson = (await pkRes.json()) as {
      iss: string;
      kid: string;
      alg: string;
      jwk: JsonWebKey;
    };
    expect(pkJson.alg).toBe('Ed25519');
    expect(pkJson.kid).toBe('ref-unit-v1');
    expect(pkJson.jwk.kty).toBe('OKP');
    expect(pkJson.jwk.d).toBeUndefined();

    // Explicit REFEREE_ED25519_PRIVATE_JWK env var strips private `d` when publishing JWK
    const kp = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']);
    if (!('privateKey' in kp)) throw new Error('Expected Ed25519 key pair');
    const privJwk = await crypto.subtle.exportKey('jwk', kp.privateKey);
    const envWithPriv: RefereeWorkerEnv = {
      ...ENV,
      REFEREE_ED25519_PRIVATE_JWK: JSON.stringify(privJwk),
      REFEREE_KEY_ID: 'ref-pinned-v2',
    };
    const pinnedPkRes = await handleRefereeRequest(
      new Request(`${BASE}/.well-known/referee-pubkey.json`),
      envWithPriv,
    );
    const pinnedPkJson = (await pinnedPkRes.json()) as { kid: string; jwk: JsonWebKey };
    expect(pinnedPkJson.kid).toBe('ref-pinned-v2');
    expect(pinnedPkJson.jwk.d).toBeUndefined();
    expect(pinnedPkJson.jwk.x).toBe(privJwk.x);

    // 404 unknown route
    const notFound = await handleRefereeRequest(new Request(`${BASE}/v1/does-not-exist`), ENV);
    expect(notFound.status).toBe(404);
    expect((await notFound.json()) as { reason: string }).toEqual({
      ok: false,
      reason: 'NOT_FOUND',
    });
  });

  it('validates /v1/session/start, issues real Ed25519 BSCS1 stamps on /v1/session/verify, verifies via verifyRefereeStamp, and rejects every attack', async () => {
    let mockNowMs = Date.UTC(2026, 11, 27, 12, 0, 0);
    const nowFn = () => mockNowMs;

    // /v1/session/start error paths: invalid JSON, invalid slug, oversized body
    expect(
      (await handleRefereeRequest(postJson('/v1/session/start', '{bad-json'), ENV, nowFn)).status,
    ).toBe(400);
    expect(
      (
        await handleRefereeRequest(
          postJson('/v1/session/start', { trackId: 'a', carId: TEST_CAR.id }),
          ENV,
          nowFn,
        )
      ).status,
    ).toBe(400);
    expect(
      (
        await handleRefereeRequest(
          postJson('/v1/session/start', { trackId: CLASSIC_TRACK.id, carId: 'bad slug!' }),
          ENV,
          nowFn,
        )
      ).status,
    ).toBe(400);
    expect(
      (
        await handleRefereeRequest(
          postJson('/v1/session/start', JSON.stringify({ pad: 'x'.repeat(70_000) })),
          ENV,
          nowFn,
        )
      ).status,
    ).toBe(413);

    // /v1/session/start happy path
    const startRes = await handleRefereeRequest(
      postJson('/v1/session/start', {
        trackId: CLASSIC_TRACK.id,
        carId: TEST_CAR.id,
        did: 'did:plc:tester123',
        manualTransmission: false,
      }),
      ENV,
      nowFn,
    );
    expect(startRes.status).toBe(200);
    const startBody = (await startRes.json()) as {
      ok: boolean;
      token: string;
      nonce: string;
      anchor: string;
      issuedAtMs: number;
      expiresAtMs: number;
    };
    expect(startBody.ok).toBe(true);
    expect(startBody.anchor).toBe(`referee:${startBody.nonce}`);

    // Build a validly signed 20-second BSC2 proof bound to this session's nonce
    const signedProof = makeSignedFastProof({
      trackId: CLASSIC_TRACK.id,
      carId: TEST_CAR.id,
      lapMs: 20_000,
      anchor: startBody.anchor,
      totalTicks: 2400, // simMs = 20,000 ms
    });
    const signedBsc2 = await encodeInputProof(signedProof);

    // 1. Missing fields -> 400
    expect(
      (
        await handleRefereeRequest(
          postJson('/v1/session/verify', { token: startBody.token }),
          ENV,
          nowFn,
        )
      ).status,
    ).toBe(400);

    // Default env & ephemeral HMAC secret fallback + manualTransmission=true & anon DID
    const ephemStart = await handleRefereeRequest(
      postJson('/v1/session/start', {
        trackId: CLASSIC_TRACK.id,
        carId: TEST_CAR.id,
        manualTransmission: true,
      }),
    );
    expect(ephemStart.status).toBe(200);

    // 2. Bad HMAC / malformed tokens / wrong secret -> 403 INVALID_CHALLENGE_TOKEN
    for (const badToken of [`${startBody.token}X`, 'nodot', 'a.b.c', 'valid.!!!invalid!!!']) {
      const badHmacRes = await handleRefereeRequest(
        postJson('/v1/session/verify', { token: badToken, inputProof: signedBsc2 }),
        ENV,
        nowFn,
      );
      expect(badHmacRes.status).toBe(403);
      expect(((await badHmacRes.json()) as { reason: string }).reason).toBe(
        'INVALID_CHALLENGE_TOKEN',
      );
    }

    const wrongSecretRes = await handleRefereeRequest(
      postJson('/v1/session/verify', { token: startBody.token, inputProof: signedBsc2 }),
      { ...ENV, REFEREE_HMAC_SECRET: 'different-secret' },
      nowFn,
    );
    expect(wrongSecretRes.status).toBe(403);

    // 3. Invalid BSC2 payloads (bad prefix, truncated, bad CRC, bad headerLen, bad metadata) -> 400 INVALID_BSC2
    const badBsc2Header = {
      v: 2,
      t: CLASSIC_TRACK.id,
      c: TEST_CAR.id,
      l: 20000,
      sec: [5000, 10000, 15000],
      h: 'tester',
      sv: SIM_VERSION,
      mt: 0,
      tl: 1,
      nt: 60,
      hz: 120,
      z: 0,
      ph: signedProof.proofHash,
      sh: signedProof.stateHash,
    };
    const tinyHdrEdge = new Uint8Array(16);
    const dvEdge = new DataView(tinyHdrEdge.buffer);
    dvEdge.setUint16(0, 4, false);
    dvEdge.setUint32(12, crc32(tinyHdrEdge.subarray(0, 12)), false);
    const badProofCases = [
      'BSC1:wrong',
      `BSC2:${toBase64Url(new Uint8Array(6))}`,
      buildRawBsc2(badBsc2Header, new Uint8Array(60 * 4), true),
      `BSC2:${toBase64Url(tinyHdrEdge)}`,
      buildRawBsc2({ ...badBsc2Header, v: 99 }, new Uint8Array(60 * 4), false),
    ];
    for (const badProof of badProofCases) {
      const badBsc2Res = await handleRefereeRequest(
        postJson('/v1/session/verify', { token: startBody.token, inputProof: badProof }),
        ENV,
        nowFn,
      );
      expect(badBsc2Res.status).toBe(400);
      expect(((await badBsc2Res.json()) as { reason: string }).reason).toMatch(/^INVALID_BSC2:/);
    }

    // 4. Wrong nonce -> 403 CHALLENGE_NONCE_MISMATCH
    const wrongNonceBsc2 = await encodeInputProof(
      makeSignedFastProof({ anchor: 'referee:000000000000000000000000', totalTicks: 2400 }),
    );
    const wrongNonceRes = await handleRefereeRequest(
      postJson('/v1/session/verify', { token: startBody.token, inputProof: wrongNonceBsc2 }),
      ENV,
      nowFn,
    );
    expect(wrongNonceRes.status).toBe(403);
    expect(((await wrongNonceRes.json()) as { reason: string }).reason).toBe(
      'CHALLENGE_NONCE_MISMATCH',
    );

    // 5. Wrong track/car -> 403 CHALLENGE_TRACK_CAR_MISMATCH
    const wrongCarBsc2 = await encodeInputProof(
      makeSignedFastProof({ carId: 'banzai-rspec', anchor: startBody.anchor, totalTicks: 2400 }),
    );
    const wrongCarRes = await handleRefereeRequest(
      postJson('/v1/session/verify', { token: startBody.token, inputProof: wrongCarBsc2 }),
      ENV,
      nowFn,
    );
    expect(wrongCarRes.status).toBe(403);
    expect(((await wrongCarRes.json()) as { reason: string }).reason).toBe(
      'CHALLENGE_TRACK_CAR_MISMATCH',
    );

    // 6. Speedup bot (elapsed = 5s < simMs 20s + 3.2s - 1s) -> 403 SPEEDUP_BOT_DETECTED
    mockNowMs = startBody.issuedAtMs + 5_000;
    const speedupRes = await handleRefereeRequest(
      postJson('/v1/session/verify', { token: startBody.token, inputProof: signedBsc2 }),
      ENV,
      nowFn,
    );
    expect(speedupRes.status).toBe(403);
    expect(((await speedupRes.json()) as { reason: string }).reason).toMatch(
      /^SPEEDUP_BOT_DETECTED/,
    );

    // 7. Slowmo TAS (elapsed = 60s > simMs 20s + 3.2s + 14s) -> 403 SLOWMO_TAS_DETECTED
    mockNowMs = startBody.issuedAtMs + 60_000;
    const slowmoRes = await handleRefereeRequest(
      postJson('/v1/session/verify', { token: startBody.token, inputProof: signedBsc2 }),
      ENV,
      nowFn,
    );
    expect(slowmoRes.status).toBe(403);
    expect(((await slowmoRes.json()) as { reason: string }).reason).toMatch(/^SLOWMO_TAS_DETECTED/);

    // 8. Expired challenge token (elapsed = 400s > 360s TTL) -> 403 CHALLENGE_EXPIRED
    mockNowMs = startBody.expiresAtMs + 5_000;
    const expiredRes = await handleRefereeRequest(
      postJson('/v1/session/verify', { token: startBody.token, inputProof: signedBsc2 }),
      ENV,
      nowFn,
    );
    expect(expiredRes.status).toBe(403);
    expect(((await expiredRes.json()) as { reason: string }).reason).toBe('CHALLENGE_EXPIRED');

    // 9. Bad proofHash at valid wall-clock time -> 403 CRYPTO_PROOF_HASH_MISMATCH
    mockNowMs = startBody.issuedAtMs + 20_000 + 3_500;
    const badHashBsc2 = await encodeInputProof({
      ...signedProof,
      proofHash: `sha256-${'f'.repeat(64)}`,
    });
    const badHashRes = await handleRefereeRequest(
      postJson('/v1/session/verify', { token: startBody.token, inputProof: badHashBsc2 }),
      ENV,
      nowFn,
    );
    expect(badHashRes.status).toBe(403);
    expect(((await badHashRes.json()) as { reason: string }).reason).toBe(
      'CRYPTO_PROOF_HASH_MISMATCH',
    );

    // 10. Happy path at real-time wall-clock pacing -> 200 issues Ed25519 BSCS1 stamp!
    const okRes = await handleRefereeRequest(
      postJson('/v1/session/verify', { token: startBody.token, inputProof: signedBsc2 }),
      ENV,
      nowFn,
    );
    expect(okRes.status).toBe(200);
    const okBody = (await okRes.json()) as {
      ok: boolean;
      stamp: string;
      elapsedMs: number;
      simMs: number;
    };
    expect(okBody.ok).toBe(true);
    expect(okBody.stamp).toMatch(/^BSCS1:[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
    expect(okBody.simMs).toBe(20_000);
    expect(okBody.elapsedMs).toBe(23_500);

    // 11. Verify Ed25519 BSCS1 stamp using verifyRefereeStamp (hermetic fetch routed directly to handleRefereeRequest)
    clearRefereeKeyCache();
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request) => {
        const reqUrl =
          typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        return handleRefereeRequest(new Request(reqUrl), ENV, nowFn);
      }),
    );
    try {
      const verified = await verifyRefereeStamp(okBody.stamp, {
        trackId: CLASSIC_TRACK.id,
        carId: TEST_CAR.id,
        lapMs: 20_000,
        proofHash: signedProof.proofHash,
        anchor: startBody.anchor,
        trustedRefereeUrl: BASE,
      });
      expect(verified.ok).toBe(true);
      expect(verified.reason).toBe('LIVE_ATTESTED');
      expect(verified.payload?.did).toBe('did:plc:tester123');
      expect(verified.payload?.tasSuspect).toBe(false);

      // Tampered signature byte (flip an interior signature char, avoiding trailing Base64 padding bits)
      const sigDot = okBody.stamp.lastIndexOf('.');
      const sigFirst = okBody.stamp[sigDot + 1];
      const tamperedStamp =
        okBody.stamp.slice(0, sigDot + 1) +
        (sigFirst === 'A' ? 'B' : 'A') +
        okBody.stamp.slice(sigDot + 2);
      const badSig = await verifyRefereeStamp(tamperedStamp, {
        trackId: CLASSIC_TRACK.id,
        carId: TEST_CAR.id,
        lapMs: 20_000,
        trustedRefereeUrl: BASE,
      });
      expect(badSig.ok).toBe(false);
      expect(badSig.reason).toBe('INVALID_ED25519_SIGNATURE');

      // Untrusted issuer & binding mismatch checks
      const untrusted = await verifyRefereeStamp(okBody.stamp, {
        trackId: CLASSIC_TRACK.id,
        carId: TEST_CAR.id,
        lapMs: 20_000,
        trustedRefereeUrl: 'https://other-referee.example',
      });
      expect(untrusted.reason).toBe('UNTRUSTED_REFEREE_ISSUER');

      const wrongBinding = await verifyRefereeStamp(okBody.stamp, {
        trackId: CLASSIC_TRACK.id,
        carId: TEST_CAR.id,
        lapMs: 19_999,
        trustedRefereeUrl: BASE,
      });
      expect(wrongBinding.reason).toBe('STAMP_BINDING_MISMATCH');
    } finally {
      vi.unstubAllGlobals();
      clearRefereeKeyCache();
    }
  });

  it('validates /v1/telemetry/error (valid 204, invalid 400, oversized 413)', async () => {
    const okTel = await handleRefereeRequest(
      postJson('/v1/telemetry/error', {
        kind: 'pds_error',
        message: 'PDS write failed\n\twith control chars',
        appVersion: '0.6.0',
        simVersion: SIM_VERSION,
        trackId: CLASSIC_TRACK.id,
        carId: TEST_CAR.id,
      }),
      ENV,
    );
    expect(okTel.status).toBe(204);

    // Invalid kind -> 400
    const badKind = await handleRefereeRequest(
      postJson('/v1/telemetry/error', { kind: 'arbitrary_kind', message: 'boom' }),
      ENV,
    );
    expect(badKind.status).toBe(400);
    expect(((await badKind.json()) as { reason: string }).reason).toBe('INVALID_TELEMETRY');

    // Empty message -> 400
    const emptyMsg = await handleRefereeRequest(
      postJson('/v1/telemetry/error', { kind: 'pageerror', message: '   ' }),
      ENV,
    );
    expect(emptyMsg.status).toBe(400);

    // Invalid JSON -> 400
    expect((await handleRefereeRequest(postJson('/v1/telemetry/error', '{oops'), ENV)).status).toBe(
      400,
    );

    // Oversized > 4 KB -> 413
    const hugeTel = await handleRefereeRequest(
      postJson('/v1/telemetry/error', { kind: 'pageerror', message: 'x'.repeat(5000) }),
      ENV,
    );
    expect(hugeTel.status).toBe(413);
  });
});
