import { ALL_CARS, resolveCarSpecById } from '../content/cars';
import { ALL_TRACKS } from '../content/tracks';
import { TrackSpline } from './spline';
import { applyRaceCcToSpec, CANONICAL_TIME_ATTACK_CC, sanitizeRaceCc } from './surface';
import {
  SIM_VERSION,
  type CarSpec,
  type GhostReplayData,
  type LapRecord,
  type RaceCc,
  type TrackDefinition,
} from './types';
import { crc32, decodeGhostCode, GHOST_SAMPLE_HZ, synthesizeParGhost } from '../storage/ghostCodec';

export const ALLOWED_SIM_VERSIONS = new Set<string>(['0.3.0', '0.4.0', '0.5.0', SIM_VERSION]);

export interface GhostVerificationResult {
  ok: boolean;
  reason: string;
  fingerprint?: string;
  decoded?: GhostReplayData;
}

const builtInTrackIds = new Set<string>(ALL_TRACKS.map((t) => t.id));
const trackMap = new Map<string, TrackDefinition>(ALL_TRACKS.map((t) => [t.id, t]));
const carMap = new Map<string, CarSpec>(ALL_CARS.map((c) => [c.id, c]));
const splineCache = new Map<string, TrackSpline>();
const minLapMsCache = new Map<string, number>();
const parGhostCache = new Map<string, GhostReplayData[]>();

export function getCanonicalTrack(trackId: string): TrackDefinition | undefined {
  return trackMap.get(trackId);
}

/**
 * Dynamically register a validated custom/community forged track so Time Attack ghosts,
 * 120 Hz BSC2 proofs, kinematic anti-cheat, and per-track leaderboards work seamlessly.
 * Built-in official tracks can never be overwritten.
 */
export function registerDynamicTrack(track: TrackDefinition): void {
  if (!track.id || builtInTrackIds.has(track.id)) return;
  trackMap.set(track.id, track);
  splineCache.delete(track.id);
  parGhostCache.delete(track.id);
  for (const key of Array.from(minLapMsCache.keys())) {
    if (key.startsWith(`${track.id}|`)) minLapMsCache.delete(key);
  }
}

export function unregisterDynamicTrack(trackId: string): void {
  if (!trackId || builtInTrackIds.has(trackId)) return;
  trackMap.delete(trackId);
  splineCache.delete(trackId);
  parGhostCache.delete(trackId);
  for (const key of Array.from(minLapMsCache.keys())) {
    if (key.startsWith(`${trackId}|`)) minLapMsCache.delete(key);
  }
}

export function getCanonicalCar(carId: string): CarSpec | undefined {
  return carMap.get(carId) ?? resolveCarSpecById(carId);
}

function getCachedSpline(track: TrackDefinition): TrackSpline {
  let sp = splineCache.get(track.id);
  if (!sp) {
    sp = new TrackSpline(track);
    splineCache.set(track.id, sp);
  }
  return sp;
}

/**
 * Compute a conservative theoretical lower-bound lap time (ms) for a given `(track, car, raceCc)`
 * in solo Time Attack (canonical 200CC) or live P2P (any Race CC), used as an O(1) pre-decompression reject gate.
 */
export function getMinTheoreticalLapMs(
  trackId: string,
  carId: string,
  raceCc: RaceCc = CANONICAL_TIME_ATTACK_CC,
): number {
  const safeCc = sanitizeRaceCc(raceCc);
  const track = trackMap.get(trackId);
  const baseCar = getCanonicalCar(carId);
  if (!track || !baseCar) return 10_000;

  const key = `${trackId}|${baseCar.id}|${safeCc}`;
  const cached = minLapMsCache.get(key);
  if (cached !== undefined) return cached;

  const car = applyRaceCcToSpec(baseCar, safeCc);
  const spline = getCachedSpline(track);
  // Solo peak speed (full drift-exit boost + stunt boost-pad burst when applicable)
  const stuntSpeedExtra = spline.hasStuntFeatures ? 16.5 : 0;
  const peakSoloSpeed = car.topSpeed + 7.4 + stuntSpeedExtra + 4.0;
  // Minimum possible path distance hugging inside curbs all lap
  const minPathMeters = Math.max(
    spline.totalLength * 0.84,
    spline.totalLength - 2 * Math.PI * (track.defaultWidth * 0.5 + track.wallOffset),
  );
  const absoluteMinMs = Math.round((minPathMeters / peakSoloSpeed) * 1000 * 0.86);
  minLapMsCache.set(key, absoluteMinMs);
  return absoluteMinMs;
}

function getCachedParGhosts(track: TrackDefinition): GhostReplayData[] {
  let list = parGhostCache.get(track.id);
  if (!list) {
    const sp = getCachedSpline(track);
    list = [
      synthesizeParGhost(sp, 'gold', 'vectra-f94'),
      synthesizeParGhost(sp, 'silver', 'vectra-f94'),
      synthesizeParGhost(sp, 'bronze', 'vectra-f94'),
    ];
    parGhostCache.set(track.id, list);
  }
  return list;
}

function wrapAngle(a: number): number {
  const twoPi = Math.PI * 2;
  return ((((a + Math.PI) % twoPi) + twoPi) % twoPi) - Math.PI;
}

/**
 * Deterministic trajectory fingerprint hashing `(s, d)` at 19 arc-length quantiles (5%..95%)
 * quantized to 0.5m, used to spot verbatim ghost clones republished under another DID.
 */
export function computeTrajectoryFingerprint(ghost: GhostReplayData, spline: TrackSpline): string {
  const L = spline.totalLength;
  const samples = ghost.samples;
  const parts: string[] = [ghost.trackId, ghost.carId, String(Math.round(ghost.lapMs / 100))];
  const unwrapped = new Float64Array(samples.length);
  for (let i = 1; i < samples.length; i++) {
    unwrapped[i] = unwrapped[i - 1] + spline.deltaS(samples[i - 1].s, samples[i].s);
  }

  let cursor = 0;
  for (let q = 1; q <= 19; q++) {
    const targetU = (q / 20) * L;
    while (cursor + 1 < samples.length && unwrapped[cursor] < targetU) cursor++;
    const smp = samples[Math.min(cursor, samples.length - 1)];
    const qD = Math.round(smp.d * 2);
    parts.push(`${q}:${qD}`);
  }
  const bytes = new TextEncoder().encode(parts.join('|'));
  return `fp1-${crc32(bytes).toString(16).padStart(8, '0')}`;
}

interface GhostSampleScanResult {
  ok: true;
  posX: Float64Array;
  posY: Float64Array;
  posZ: Float64Array;
  offTrackFlags: Uint8Array;
  wallTouchFlags: Uint8Array;
}

interface GhostSegmentKinematicsResult {
  ok: true;
  stepSpeed: Float64Array;
  stepVx: Float64Array;
  stepVz: Float64Array;
}

function validateGhostSampleScalars(
  smp: GhostReplayData['samples'][number],
  L: number,
  minAltitude: number,
  maxAltitude: number,
): string | null {
  if (
    !Number.isFinite(smp.s) ||
    !Number.isFinite(smp.d) ||
    !Number.isFinite(smp.yOffset) ||
    !Number.isFinite(smp.psi) ||
    smp.s < -0.5 ||
    smp.s > L + 0.5
  ) {
    return 'INVALID_SAMPLE_VALUE';
  }
  if (smp.yOffset < minAltitude || smp.yOffset > maxAltitude) {
    return 'INVALID_ALTITUDE';
  }
  return null;
}

function advanceGhostCheckpointMask(
  cpMask: number,
  prevUnwrapped: number,
  unwrapped: number,
  L: number,
  tMs: number,
  cpTimesMs: [number, number, number],
): number {
  if (cpMask === 0 && prevUnwrapped < 0.25 * L && unwrapped >= 0.25 * L) {
    cpTimesMs[0] = tMs;
    return 1;
  }
  if (cpMask === 1 && prevUnwrapped < 0.5 * L && unwrapped >= 0.5 * L) {
    cpTimesMs[1] = tMs;
    return 3;
  }
  if (cpMask === 3 && prevUnwrapped < 0.75 * L && unwrapped >= 0.75 * L) {
    cpTimesMs[2] = tMs;
    return 7;
  }
  return cpMask;
}

function validateGhostCheckpointsAndSectors(
  unwrapped: number,
  L: number,
  cpMask: number,
  cpTimesMs: [number, number, number],
  recordSectorMs: number[],
): string | null {
  if (Math.abs(unwrapped - L) > 32) {
    return 'ARC_LENGTH_MISMATCH';
  }
  if (
    cpMask !== 7 ||
    !(cpTimesMs[0] > 0 && cpTimesMs[1] > cpTimesMs[0] && cpTimesMs[2] > cpTimesMs[1])
  ) {
    return 'CHECKPOINT_ORDER';
  }
  if (recordSectorMs.length === 3) {
    for (let k = 0; k < 3; k++) {
      if (Math.abs(recordSectorMs[k] - cpTimesMs[k]) > 350) {
        return 'SECTOR_TIME_MISMATCH';
      }
    }
  }
  return null;
}

function scanGhostSamplesAndCheckpoints(
  ghost: GhostReplayData,
  recordSectorMs: number[],
  spline: TrackSpline,
): GhostSampleScanResult | { ok: false; reason: string } {
  const samples = ghost.samples;
  const n = samples.length;
  const dt = 1 / ghost.hz;
  const L = spline.totalLength;
  const maxAltitude = spline.hasStuntFeatures ? 28.0 : 2.8;
  const minAltitude = spline.hasStuntFeatures ? -3.5 : -0.05;

  const posX = new Float64Array(n);
  const posY = new Float64Array(n);
  const posZ = new Float64Array(n);
  const offTrackFlags = new Uint8Array(n);
  const wallTouchFlags = new Uint8Array(n);

  let unwrapped = 0;
  let cpMask = 0;
  const cpTimesMs: [number, number, number] = [0, 0, 0];

  for (let i = 0; i < n; i++) {
    const smp = samples[i];
    const scalarErr = validateGhostSampleScalars(smp, L, minAltitude, maxAltitude);
    if (scalarErr) return { ok: false, reason: scalarErr };

    const sWrapped = spline.wrapS(smp.s);
    const ts = spline.sampleAtS(sWrapped);
    const wallLimit = ts.halfWidth + spline.def.wallOffset;
    if (Math.abs(smp.d) > wallLimit + 0.35) {
      return { ok: false, reason: 'OUT_OF_BOUNDS' };
    }
    if (Math.abs(smp.d) > ts.halfWidth + 1.8) offTrackFlags[i] = 1;
    if (Math.abs(smp.d) >= wallLimit - 0.6) wallTouchFlags[i] = 1;

    const pose = spline.toWorldPose(sWrapped, smp.d, smp.yOffset, 0);
    posX[i] = pose.pos.x;
    posY[i] = pose.pos.y;
    posZ[i] = pose.pos.z;

    if (i > 0) {
      const prevUnwrapped = unwrapped;
      unwrapped += spline.deltaS(samples[i - 1].s, smp.s);
      const tMs = i === n - 1 ? ghost.lapMs : Math.round(i * dt * 1000);
      cpMask = advanceGhostCheckpointMask(cpMask, prevUnwrapped, unwrapped, L, tMs, cpTimesMs);
    }
  }

  const cpErr = validateGhostCheckpointsAndSectors(unwrapped, L, cpMask, cpTimesMs, recordSectorMs);
  if (cpErr) return { ok: false, reason: cpErr };

  return { ok: true, posX, posY, posZ, offTrackFlags, wallTouchFlags };
}

function isSegmentHeadingCoherent(
  spline: TrackSpline,
  smp: GhostReplayData['samples'][number],
  vx: number,
  vy: number,
  vz: number,
  spd: number,
): boolean {
  const sWrapped = spline.wrapS(smp.s);
  const pose = spline.toWorldPose(sWrapped, smp.d, smp.yOffset, smp.psi);
  if (pose.sample.isLoop) {
    const dot3 =
      (pose.forward.x * vx + pose.forward.y * vy + pose.forward.z * vz) / Math.max(1, spd);
    return dot3 > 0.35;
  }
  const hSpd = Math.hypot(vx, vz);
  if (hSpd <= 1) return false;
  const dot = (pose.forward.x * vx + pose.forward.z * vz) / hSpd;
  // Allow up to ~65 deg drift/spin slip, just verify car isn't driving backwards or sideways constantly
  return dot > 0.35;
}

function analyzeSegmentKinematics(
  ghost: GhostReplayData,
  spline: TrackSpline,
  spec: CarSpec,
  posX: Float64Array,
  posY: Float64Array,
  posZ: Float64Array,
  offTrackFlags: Uint8Array,
): GhostSegmentKinematicsResult | { ok: false; reason: string } {
  const samples = ghost.samples;
  const n = samples.length;
  const lapSec = ghost.lapMs * 0.001;
  const dt = 1 / ghost.hz;
  const stepSpeed = new Float64Array(n - 1);
  const stepVx = new Float64Array(n - 1);
  const stepVz = new Float64Array(n - 1);
  const lastStepDt = Math.max(0.012, lapSec - (n - 2) * dt);
  const stuntSpeedMargin = spline.hasStuntFeatures ? 18.0 : 0;
  const maxSingleStepSpeed = spec.topSpeed * 1.28 + 8.0 + stuntSpeedMargin; // generous for 0.1m quantization + downhill/pad boost

  let headingChecks = 0;
  let headingMatches = 0;
  let consecOffTrack = 0;

  for (let i = 0; i < n - 1; i++) {
    const segDt = i === n - 2 ? lastStepDt : dt;
    const vx = (posX[i + 1] - posX[i]) / segDt;
    const vy = (posY[i + 1] - posY[i]) / segDt;
    const vz = (posZ[i + 1] - posZ[i]) / segDt;
    const spd = Math.hypot(vx, vy, vz);
    stepSpeed[i] = spd;
    stepVx[i] = vx;
    stepVz[i] = vz;

    // Single-step teleport check (skip the tiny closing tail if < 20ms to avoid 0.1m quantization spikes)
    if (segDt >= 0.025 && spd > maxSingleStepSpeed) {
      return { ok: false, reason: 'TELEPORT_SPEED' };
    }

    // Heading coherence check when driving forward at highway speed
    if (segDt >= 0.04 && spd > 22) {
      headingChecks++;
      if (isSegmentHeadingCoherent(spline, samples[i], vx, vy, vz, spd)) {
        headingMatches++;
      }
    }

    if (offTrackFlags[i]) consecOffTrack++;
    else consecOffTrack = 0;

    // Sustained off-track overspeed (> 1.5s continuously off asphalt)
    if (consecOffTrack >= 30 && i >= 10) {
      let avgOff = 0;
      for (let k = i - 9; k <= i; k++) avgOff += stepSpeed[k];
      avgOff /= 10;
      const offCap = (spec.topSpeed + 7.4) * spec.offroadGrip * 1.12 + 4.5;
      if (avgOff > offCap) {
        return { ok: false, reason: 'OFFTRACK_OVERSPEED' };
      }
    }
  }

  if (headingChecks >= 20 && headingMatches / headingChecks < 0.72) {
    return { ok: false, reason: 'HEADING_INCOHERENT' };
  }

  return { ok: true, stepSpeed, stepVx, stepVz };
}

function exceedsWindowAccelEnvelope(
  i: number,
  stepSpeed: Float64Array,
  samples: GhostReplayData['samples'],
  spline: TrackSpline,
  spec: CarSpec,
): boolean {
  let prevV = 0;
  let curV = 0;
  for (let k = 0; k < 5; k++) {
    prevV += stepSpeed[i - 5 + k];
    curV += stepSpeed[i + k];
  }
  const dvDt = (curV / 5 - prevV / 5) / 0.25;
  const ts = spline.sampleAtS(spline.wrapS(samples[i].s));
  const slopeAssist = Math.max(0, -ts.slope * 9.81);
  const maxAccel =
    spec.accel * 1.32 +
    spec.driftBoostPower +
    (spline.hasStuntFeatures ? 40.0 : 0) +
    slopeAssist +
    9.0;
  return dvDt > maxAccel;
}

function exceedsWindowLateralG(
  i: number,
  avgV: number,
  stepVx: Float64Array,
  stepVz: Float64Array,
  samples: GhostReplayData['samples'],
  spline: TrackSpline,
  spec: CarSpec,
): boolean {
  const ts0 = spline.sampleAtS(spline.wrapS(samples[i].s));
  const ts = spline.sampleAtS(spline.wrapS(samples[i + 3].s));
  const ts1 = spline.sampleAtS(spline.wrapS(samples[i + 6].s));
  if (ts0.isLoop || ts.isLoop || ts1.isLoop) return false;

  const h0 = Math.atan2(stepVz[i], stepVx[i]);
  const h1 = Math.atan2(stepVz[i + 6], stepVx[i + 6]);
  const omega = Math.abs(wrapAngle(h1 - h0)) / 0.3;
  const aLat = avgV * omega;
  const bankFactor = 1 + Math.abs(Math.sin(ts.bank)) * (Math.abs(ts.bank) > 0.7 ? 0.95 : 0.24);
  const aeroFactor = 1 + spec.downforce * Math.pow(avgV / 80, 2) * 0.54;
  const maxLat = 56.0 * spec.grip * (1.35 * bankFactor * aeroFactor) * 1.3 + 8.0;
  return aLat > maxLat;
}

function checkRollingKinematicEnvelopes(
  ghost: GhostReplayData,
  spline: TrackSpline,
  spec: CarSpec,
  stepSpeed: Float64Array,
  stepVx: Float64Array,
  stepVz: Float64Array,
  wallTouchFlags: Uint8Array,
): string | null {
  const samples = ghost.samples;
  const n = samples.length;
  const stuntSpeedMargin = spline.hasStuntFeatures ? 18.0 : 0;
  const maxSustainedSoloSpeed = (spec.topSpeed + 7.4 + stuntSpeedMargin) * 1.055 + 1.5; // solo topSpeed + drift/pad boost + slope tolerance
  const usableSegs = n - 2; // exclude potentially short closing tail from fixed-window averages
  let overLatCount = 0;

  for (let i = 0; i <= usableSegs - 10; i++) {
    let sumV = 0;
    for (let k = 0; k < 10; k++) sumV += stepSpeed[i + k];
    const avgV = sumV / 10;
    if (avgV > maxSustainedSoloSpeed) {
      return 'SUSTAINED_OVERSPEED';
    }

    // 0.25s (5-sample) longitudinal acceleration envelope
    if (i >= 5 && exceedsWindowAccelEnvelope(i, stepSpeed, samples, spline, spec)) {
      return 'IMPOSSIBLE_ACCEL';
    }

    // 0.30s (6-sample) cornering lateral-G envelope (exempt barriers & vertical 360° loops where horizontal atan2 flips 180°)
    if (
      i + 6 < usableSegs &&
      avgV > 28 &&
      !wallTouchFlags[i] &&
      !wallTouchFlags[i + 3] &&
      !wallTouchFlags[i + 6] &&
      exceedsWindowLateralG(i, avgV, stepVx, stepVz, samples, spline, spec)
    ) {
      overLatCount++;
      if (overLatCount > 4) {
        return 'IMPOSSIBLE_LATERAL_G';
      }
    }
  }
  return null;
}

function isParGhostClone(ghost: GhostReplayData, track: TrackDefinition): boolean {
  const samples = ghost.samples;
  const n = samples.length;
  const parGhosts = getCachedParGhosts(track);
  for (const par of parGhosts) {
    if (Math.abs(ghost.lapMs - par.lapMs) <= 200 && Math.abs(n - par.samples.length) <= 4) {
      const checkLen = Math.min(n, par.samples.length);
      let sqErr = 0;
      for (let i = 0; i < checkLen; i += 4) {
        const dd = samples[i].d - par.samples[i].d;
        sqErr += dd * dd;
      }
      const rmsD = Math.sqrt(sqErr / Math.max(1, Math.ceil(checkLen / 4)));
      if (rmsD < 0.08) {
        return true;
      }
    }
  }
  return false;
}

/**
 * 100% Pure Client-Side Kinematic Anti-Cheat Verifier for ATProto `com.mike10010100.blueskycircuit.lap` records.
 * Verifies metadata parity, sample count vs lapMs, start/finish closure, full-lap arc length,
 * ordered 25%/50%/75% checkpoints + sector times, track width & jump height bounds, true 3D Euclidean
 * speed/accel/off-track/lateral-G envelopes for the claimed CarSpec, heading coherence, and par-ghost cloning.
 */
export async function verifyAtprotoLapRecord(
  record: Pick<LapRecord, 'trackId' | 'carId' | 'lapMs' | 'sectorMs' | 'simVersion' | 'ghostCode'>,
  opts?: { allowParGhosts?: boolean },
): Promise<GhostVerificationResult> {
  const track = trackMap.get(record.trackId);
  if (!track) return { ok: false, reason: 'UNKNOWN_TRACK' };

  const baseSpec = getCanonicalCar(record.carId);
  if (!baseSpec) return { ok: false, reason: 'UNKNOWN_CAR' };
  const spec = applyRaceCcToSpec(baseSpec, CANONICAL_TIME_ATTACK_CC);

  if (!ALLOWED_SIM_VERSIONS.has(record.simVersion)) {
    return { ok: false, reason: 'UNSUPPORTED_SIM_VERSION' };
  }
  if (!record.ghostCode) {
    return { ok: false, reason: 'MISSING_GHOST' };
  }

  const minMs = getMinTheoreticalLapMs(track.id, spec.id);
  if (record.lapMs < minMs || record.lapMs > 600_000) {
    return { ok: false, reason: 'IMPOSSIBLE_LAP_TIME' };
  }

  // Decode & verify CRC32
  let ghost: GhostReplayData;
  try {
    ghost = await decodeGhostCode(record.ghostCode);
  } catch {
    return { ok: false, reason: 'INVALID_GHOST_PAYLOAD' };
  }

  // Gate 1: Strict PDS JSON <-> BSC1 Header Parity
  if (
    ghost.trackId !== record.trackId ||
    ghost.carId !== record.carId ||
    ghost.lapMs !== Math.round(record.lapMs) ||
    ghost.simVersion !== record.simVersion
  ) {
    return { ok: false, reason: 'HEADER_MISMATCH' };
  }
  if (ghost.hz !== GHOST_SAMPLE_HZ) {
    return { ok: false, reason: 'INVALID_SAMPLE_HZ' };
  }

  const samples = ghost.samples;
  const n = samples.length;
  const lapSec = ghost.lapMs * 0.001;

  // Gate 2: Sample count <-> lapMs timing agreement (kills truncated / sped-up / minimal-sample ghosts)
  const expectedIntervalCount = lapSec * ghost.hz;
  if (n < 20 || Math.abs(n - 2 - expectedIntervalCount) > 6) {
    return { ok: false, reason: 'SAMPLE_COUNT_MISMATCH' };
  }

  const spline = getCachedSpline(track);

  // Gate 3: Start/finish closure
  if (
    Math.abs(spline.deltaS(0, samples[0].s)) > 18 ||
    Math.abs(spline.deltaS(0, samples[n - 1].s)) > 18
  ) {
    return { ok: false, reason: 'START_FINISH_OPEN' };
  }

  // Gate 4: Every-sample boundary/altitude check + 3D world positions + unwrapped arc-length & ordered checkpoints
  const scan = scanGhostSamplesAndCheckpoints(ghost, record.sectorMs, spline);
  if (!scan.ok) return scan;

  // Gate 5: True 3D Euclidean speed, sustained solo top-speed, off-track speed, acceleration, & lateral-G envelopes
  // Note: Use true 3D displacement (not ds/dt) so inner-apex curvature compression never causes false positives!
  const segs = analyzeSegmentKinematics(
    ghost,
    spline,
    spec,
    scan.posX,
    scan.posY,
    scan.posZ,
    scan.offTrackFlags,
  );
  if (!segs.ok) return segs;

  const envelopeErr = checkRollingKinematicEnvelopes(
    ghost,
    spline,
    spec,
    segs.stepSpeed,
    segs.stepVx,
    segs.stepVz,
    scan.wallTouchFlags,
  );
  if (envelopeErr) return { ok: false, reason: envelopeErr };

  // Gate 6: Anti-Par-Ghost theft (reject verbatim synthesizeParGhost submissions unless test explicitly allows par ghosts)
  if (!opts?.allowParGhosts && isParGhostClone(ghost, track)) {
    return { ok: false, reason: 'PAR_GHOST_CLONE' };
  }

  const fingerprint = computeTrajectoryFingerprint(ghost, spline);
  return { ok: true, reason: 'VERIFIED', fingerprint, decoded: ghost };
}
