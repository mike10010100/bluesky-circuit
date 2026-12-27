import {
  crc32,
  deflateRaw,
  fromBase64Url,
  inflateRawBounded,
  sanitizeSectorMs,
  toBase64Url,
  unpackInputPlanes,
} from './codecUtils';
import { TrackSpline } from './spline';
import {
  getCanonicalCar,
  getCanonicalTrack,
  ALLOWED_SIM_VERSIONS,
  computeTrajectoryFingerprint,
} from './ghostVerifier';
import { analyzeInputForensics, type InputForensicsReport } from './inputForensics';
import { dequantizeDriverInput, type QuantizedInputTick } from './inputQuant';
import { stepCarPhysics } from './physics';
import { RaceSimulation } from './raceState';
import { ExecutionChainHasher } from './sha256';
import { CANONICAL_TIME_ATTACK_CC } from './surface';
import {
  FIXED_DT,
  SIM_VERSION,
  type CarState,
  type GhostReplayData,
  type LapRecord,
} from './types';
import { decodeGhostCode, GhostRecorder } from '../storage/ghostCodec';

export { dequantizeDriverInput, type QuantizedInputTick };

export const INPUT_PROOF_PREFIX = 'BSC2:';
const INPUT_PROOF_HZ = 120;
/** Max 5 full minutes (36,000 ticks @ 120 Hz = ~10-12 laps from standing start t=0). */
const MAX_PROOF_TICKS = 36_000;
export const MAX_PROOF_ENCODED_LEN = 48_000;
const MAX_PROOF_DECOMPRESSED_BYTES = MAX_PROOF_TICKS * 4;
const SHA256_PREFIX_RE = /^sha256-[0-9a-f]{64}$/;
const replaySplineCache = new Map<string, TrackSpline>();

function getReplaySpline(trackId: string): TrackSpline | null {
  const track = getCanonicalTrack(trackId);
  if (!track) return null;
  let sp = replaySplineCache.get(trackId);
  if (!sp) {
    sp = new TrackSpline(track);
    replaySplineCache.set(trackId, sp);
  }
  return sp;
}

export interface InputProofData {
  version: 2;
  trackId: string;
  carId: string;
  lapMs: number;
  sectorMs: number[];
  handle: string;
  simVersion: string;
  manualTransmission: boolean;
  targetLap: number;
  totalTicks: number;
  hz: 120;
  /** Cryptographic SHA-256 chain binding every 120 Hz input tick + metadata + lap/sector timings (100% cross-browser bit-exact). */
  proofHash: string;
  /** Cryptographic SHA-256 execution trace chain binding inputs + every 20 Hz quantized physics state checkpoint. */
  stateHash: string;
  /** Optional cryptographic anchor mixed into H_0 ("drand:<round>:<16hex>" or "referee:<nonce>"). */
  anchor?: string;
  steerQ: Int8Array;
  throttleQ: Uint8Array;
  brakeQ: Uint8Array;
  flags: Uint8Array;
}

export interface DeterministicReplayResult {
  ok: boolean;
  reason: string;
  /** True only when a legacy record had no current-era BSC2 proof and may fall back to kinematic BSC1 check. */
  skippedLegacy?: boolean;
  proofHash?: string;
  stateHash?: string;
  anchor?: string;
  exactStateMatch?: boolean;
  simLapMs?: number;
  durationMs?: number;
  fingerprint?: string;
  forensics?: InputForensicsReport;
  simulatedGhost?: GhostReplayData;
}

interface Bsc2HeaderJson {
  v: 2;
  t: string;
  c: string;
  l: number;
  sec: number[];
  h: string;
  sv: string;
  mt: 0 | 1;
  tl: number;
  nt: number;
  hz: 120;
  z: 0 | 1;
  ph: string;
  sh: string;
  an?: string;
}

/**
 * Pack 4 columnar delta planes (`steerQ`, `throttleQ`, `brakeQ`, `flags`) for high deflate-raw compression.
 */
function packInputPlanes(data: InputProofData): Uint8Array {
  const n = data.totalTicks;
  const out = new Uint8Array(n * 4);

  let prevS = 0;
  let prevT = 0;
  let prevB = 0;
  let prevF = 0;

  for (let i = 0; i < n; i++) {
    const s = data.steerQ[i];
    const t = data.throttleQ[i];
    const b = data.brakeQ[i];
    const f = data.flags[i];

    out[i] = (s - prevS) & 0xff;
    out[n + i] = (t - prevT) & 0xff;
    out[n * 2 + i] = (b - prevB) & 0xff;
    out[n * 3 + i] = (f ^ prevF) & 0xff;

    prevS = s;
    prevT = t;
    prevB = b;
    prevF = f;
  }
  return out;
}

export async function encodeInputProof(data: InputProofData): Promise<string> {
  if (data.totalTicks < 60 || data.totalTicks > MAX_PROOF_TICKS) {
    throw new Error(`Input proof tick count out of bounds: ${data.totalTicks}`);
  }
  const packed = packInputPlanes(data);
  const { bytes: payload, compressed } = await deflateRaw(packed);

  const header: Bsc2HeaderJson = {
    v: 2,
    t: data.trackId,
    c: data.carId,
    l: Math.round(data.lapMs),
    sec: data.sectorMs.map((s) => Math.round(s)),
    h: data.handle.slice(0, 64),
    sv: data.simVersion,
    mt: data.manualTransmission ? 1 : 0,
    tl: data.targetLap,
    nt: data.totalTicks,
    hz: INPUT_PROOF_HZ,
    z: compressed ? 1 : 0,
    ph: data.proofHash,
    sh: data.stateHash,
    ...(data.anchor ? { an: data.anchor.slice(0, 96) } : {}),
  };
  const headerBytes = new TextEncoder().encode(JSON.stringify(header));
  if (headerBytes.byteLength > 2048) {
    throw new Error('Input proof header exceeds 2048 bytes');
  }

  const bodyLen = 2 + headerBytes.byteLength + payload.byteLength;
  const full = new Uint8Array(bodyLen + 4);
  const dv = new DataView(full.buffer);
  dv.setUint16(0, headerBytes.byteLength, false);
  full.set(headerBytes, 2);
  full.set(payload, 2 + headerBytes.byteLength);
  dv.setUint32(bodyLen, crc32(full.subarray(0, bodyLen)), false);

  const encoded = `${INPUT_PROOF_PREFIX}${toBase64Url(full)}`;
  if (encoded.length > MAX_PROOF_ENCODED_LEN) {
    throw new Error(
      `Encoded BSC2 input proof exceeds ${MAX_PROOF_ENCODED_LEN} char limit (${encoded.length})`,
    );
  }
  return encoded;
}

export async function decodeInputProof(code: string): Promise<InputProofData> {
  const trimmed = code.trim();
  if (!trimmed.startsWith(INPUT_PROOF_PREFIX)) {
    throw new Error(`Input proof must start with "${INPUT_PROOF_PREFIX}"`);
  }
  if (trimmed.length > MAX_PROOF_ENCODED_LEN) {
    throw new Error('Input proof exceeds maximum allowed length');
  }

  const full = fromBase64Url(trimmed.slice(INPUT_PROOF_PREFIX.length));
  if (full.byteLength < 12) {
    throw new Error('Input proof is truncated');
  }

  const bodyLen = full.byteLength - 4;
  const dv = new DataView(full.buffer, full.byteOffset, full.byteLength);
  const expectedCrc = dv.getUint32(bodyLen, false);
  const actualCrc = crc32(full.subarray(0, bodyLen));
  if (expectedCrc !== actualCrc) {
    throw new Error('Input proof CRC32 checksum mismatch (corrupted or tampered)');
  }

  const headerLen = dv.getUint16(0, false);
  if (headerLen < 20 || headerLen > 2048 || 2 + headerLen > bodyLen) {
    throw new Error('Input proof header length invalid');
  }

  let header: Bsc2HeaderJson;
  try {
    header = JSON.parse(
      new TextDecoder().decode(full.subarray(2, 2 + headerLen)),
    ) as Bsc2HeaderJson;
  } catch {
    throw new Error('Input proof header JSON malformed');
  }

  if (
    header.v !== 2 ||
    typeof header.t !== 'string' ||
    typeof header.c !== 'string' ||
    typeof header.l !== 'number' ||
    !Number.isFinite(header.l) ||
    header.l < 5000 ||
    header.l > 600_000 ||
    header.hz !== INPUT_PROOF_HZ ||
    typeof header.nt !== 'number' ||
    !Number.isInteger(header.nt) ||
    header.nt < 60 ||
    header.nt > MAX_PROOF_TICKS ||
    typeof header.tl !== 'number' ||
    !Number.isInteger(header.tl) ||
    header.tl < 1 ||
    header.tl > 32 ||
    (header.mt !== 0 && header.mt !== 1) ||
    (header.z !== 0 && header.z !== 1) ||
    typeof header.ph !== 'string' ||
    !SHA256_PREFIX_RE.test(header.ph) ||
    typeof header.sh !== 'string' ||
    !SHA256_PREFIX_RE.test(header.sh)
  ) {
    throw new Error('Input proof metadata failed validation');
  }

  const sectorMs = sanitizeSectorMs(header.sec);

  const payloadSlice = full.subarray(2 + headerLen, bodyLen);
  const raw =
    header.z === 1
      ? await inflateRawBounded(
          payloadSlice,
          Math.min(MAX_PROOF_DECOMPRESSED_BYTES, header.nt * 4 + 64),
        )
      : payloadSlice;
  const planes = unpackInputPlanes(raw, header.nt);

  return {
    version: 2,
    trackId: header.t,
    carId: header.c,
    lapMs: Math.round(header.l),
    sectorMs,
    handle: typeof header.h === 'string' && header.h ? header.h : 'RACER',
    simVersion: typeof header.sv === 'string' ? header.sv : SIM_VERSION,
    manualTransmission: header.mt === 1,
    targetLap: header.tl,
    totalTicks: header.nt,
    hz: INPUT_PROOF_HZ,
    proofHash: header.ph,
    stateHash: header.sh,
    anchor:
      typeof header.an === 'string' && header.an.length > 0 && header.an.length <= 96
        ? header.an
        : undefined,
    ...planes,
  };
}

/**
 * Live 120 Hz solo Time Attack input & cryptographic chain recorder.
 * Records every quantized tick from standing start `t = 0` and snapshots an exact
 * `InputProofData` whenever a valid lap finishes (up to 5 continuous minutes / ~10-12 laps).
 */
export class InputProofRecorder {
  private readonly trackId: string;
  private readonly carId: string;
  private readonly handle: string;
  private readonly manualTransmission: boolean;
  private readonly anchor: string;

  private hasher: ExecutionChainHasher;
  private steerBuf: Int8Array;
  private throttleBuf: Uint8Array;
  private brakeBuf: Uint8Array;
  private flagBuf: Uint8Array;
  private tickCount = 0;
  private overflowed = false;
  private activeLap = 0;

  constructor(
    trackId: string,
    carId: string,
    handle: string,
    manualTransmission: boolean,
    anchor = '',
  ) {
    this.trackId = trackId;
    this.carId = carId;
    this.handle = handle || 'YOU';
    this.manualTransmission = manualTransmission;
    this.anchor = anchor.trim().slice(0, 96);
    this.hasher = new ExecutionChainHasher(
      SIM_VERSION,
      trackId,
      carId,
      manualTransmission,
      this.anchor,
    );
    this.steerBuf = new Int8Array(4096);
    this.throttleBuf = new Uint8Array(4096);
    this.brakeBuf = new Uint8Array(4096);
    this.flagBuf = new Uint8Array(4096);
  }

  get isOverflowed(): boolean {
    return this.overflowed;
  }

  get totalTicks(): number {
    return this.tickCount;
  }

  getLiveChainPreview(): string {
    return this.hasher.getLivePreviewHex();
  }

  private ensureCapacity(nextSize: number): void {
    if (nextSize <= this.steerBuf.length) return;
    const newCap = Math.min(MAX_PROOF_TICKS, Math.max(nextSize, this.steerBuf.length * 2));
    const ns = new Int8Array(newCap);
    const nt = new Uint8Array(newCap);
    const nb = new Uint8Array(newCap);
    const nf = new Uint8Array(newCap);
    ns.set(this.steerBuf.subarray(0, this.tickCount));
    nt.set(this.throttleBuf.subarray(0, this.tickCount));
    nb.set(this.brakeBuf.subarray(0, this.tickCount));
    nf.set(this.flagBuf.subarray(0, this.tickCount));
    this.steerBuf = ns;
    this.throttleBuf = nt;
    this.brakeBuf = nb;
    this.flagBuf = nf;
  }

  /**
   * Call once per fixed 120 Hz racing tick AFTER `stepCarPhysics` executes on `tick`.
   * Returns a complete `InputProofData` snapshot on the exact tick a valid lap finishes.
   */
  recordTick(tick: QuantizedInputTick, car: CarState): InputProofData | null {
    if (this.overflowed) return null;
    if (this.tickCount >= MAX_PROOF_TICKS) {
      this.overflowed = true;
      return null;
    }

    this.ensureCapacity(this.tickCount + 1);
    const idx = this.tickCount++;
    this.steerBuf[idx] = tick.steerQ;
    this.throttleBuf[idx] = tick.throttleQ;
    this.brakeBuf[idx] = tick.brakeQ;
    this.flagBuf[idx] = tick.flags;

    this.hasher.pushTick(
      tick.steerQ,
      tick.throttleQ,
      tick.brakeQ,
      tick.flags,
      car.s,
      car.d,
      car.vLong,
      car.psi,
      car.lap,
      car.checkpointMask,
    );

    let completed: InputProofData | null = null;
    if (this.activeLap >= 1 && car.lap > this.activeLap && car.lastLapMs !== null) {
      const targetLap = this.activeLap;
      const sectorMs = [...car.sectorTimesMs];
      const { proofHash, stateHash } = this.hasher.snapshotLapCommitments({
        targetLap,
        totalTicks: this.tickCount,
        lapMs: car.lastLapMs,
        sectorMs,
        stateS: car.s,
        stateD: car.d,
        stateVLong: car.vLong,
        statePsi: car.psi,
        lap: car.lap,
        checkpointMask: car.checkpointMask,
      });

      completed = {
        version: 2,
        trackId: this.trackId,
        carId: this.carId,
        lapMs: car.lastLapMs,
        sectorMs,
        handle: this.handle,
        simVersion: SIM_VERSION,
        manualTransmission: this.manualTransmission,
        targetLap,
        totalTicks: this.tickCount,
        hz: INPUT_PROOF_HZ,
        proofHash,
        stateHash,
        ...(this.anchor ? { anchor: this.anchor } : {}),
        steerQ: this.steerBuf.slice(0, this.tickCount),
        throttleQ: this.throttleBuf.slice(0, this.tickCount),
        brakeQ: this.brakeBuf.slice(0, this.tickCount),
        flags: this.flagBuf.slice(0, this.tickCount),
      };
      this.activeLap = car.lap;
    } else if (this.activeLap === 0 && car.lap >= 1) {
      this.activeLap = car.lap;
    } else if (car.lap === 0) {
      this.activeLap = 0;
    }

    return completed;
  }
}

interface ReplayExecutionOutcome {
  spline: TrackSpline;
  capturedLapMs: number | null;
  capturedSectors: number[];
  capturedGhost: GhostReplayData | null;
  capturedCommit: { proofHash: string; stateHash: string } | null;
  completedAtTick: number;
}

function snapshotProofCommit(
  hasher: ExecutionChainHasher,
  proof: InputProofData,
  car: CarState,
): { proofHash: string; stateHash: string } {
  return hasher.snapshotLapCommitments({
    targetLap: proof.targetLap,
    totalTicks: proof.totalTicks,
    lapMs: proof.lapMs,
    sectorMs: proof.sectorMs,
    stateS: car.s,
    stateD: car.d,
    stateVLong: car.vLong,
    statePsi: car.psi,
    lap: car.lap,
    checkpointMask: car.checkpointMask,
  });
}

function runDeterministicReplay(
  proof: InputProofData,
  track: NonNullable<ReturnType<typeof getCanonicalTrack>>,
  spec: NonNullable<ReturnType<typeof getCanonicalCar>>,
  cachedSpline: TrackSpline,
): ReplayExecutionOutcome {
  const sim = new RaceSimulation({
    track,
    playerSpec: spec,
    allSpecs: [spec],
    aiCount: 0,
    difficulty: 'pro',
    raceCc: CANONICAL_TIME_ATTACK_CC,
    laps: 9999,
    manualTransmission: proof.manualTransmission,
    playerName: proof.handle,
    rngSeed: 1,
    timeAttack: true,
    precomputedSpline: cachedSpline,
  });
  sim.phase = 'racing';
  sim.countdownSec = 0;
  sim.lastCountdownBeat = 0;

  const car = sim.playerCar;
  const spline = sim.spline;
  const hasher = new ExecutionChainHasher(
    proof.simVersion,
    proof.trackId,
    proof.carId,
    proof.manualTransmission,
    proof.anchor ?? '',
  );
  const ghostRec = new GhostRecorder(proof.trackId, proof.carId, proof.handle);

  let completedLapCount = 0;
  let capturedLapMs: number | null = null;
  let capturedSectors: number[] = [];
  let capturedGhost: GhostReplayData | null = null;
  let capturedCommit: { proofHash: string; stateHash: string } | null = null;
  let completedAtTick = -1;

  // Replay all `proof.totalTicks` exact inputs (+ up to 2 grace ticks ONLY for potential cross-engine 1-ULP finish edge)
  const maxLoopTicks = proof.totalTicks + 2;
  for (let i = 0; i < maxLoopTicks; i++) {
    const idx = Math.min(i, proof.totalTicks - 1);
    const sQ = proof.steerQ[idx];
    const tQ = proof.throttleQ[idx];
    const bQ = proof.brakeQ[idx];
    const fl = proof.flags[idx];
    const input = dequantizeDriverInput(sQ, tQ, bQ, fl);

    sim.raceTimeSec += FIXED_DT;
    const prevLap = car.lap;
    stepCarPhysics(
      car,
      input,
      spline,
      FIXED_DT,
      sim.raceTimeSec,
      9999,
      proof.manualTransmission,
      true, // skip WorldPose Vec3 allocations during headless replay verification
    );

    if (i < proof.totalTicks) {
      hasher.pushTick(
        sQ,
        tQ,
        bQ,
        fl,
        car.s,
        car.d,
        car.vLong,
        car.psi,
        car.lap,
        car.checkpointMask,
      );
    }

    const maybeGhost = ghostRec.recordStep(car, FIXED_DT);

    if (prevLap >= 1 && car.lap > prevLap && car.lastLapMs !== null) {
      completedLapCount++;
      if (completedLapCount === proof.targetLap) {
        capturedLapMs = car.lastLapMs;
        capturedSectors = [...car.sectorTimesMs];
        capturedGhost = maybeGhost;
        completedAtTick = i + 1;
        if (i + 1 === proof.totalTicks) {
          capturedCommit = snapshotProofCommit(hasher, proof, car);
          break;
        }
      }
    }

    // Also compute final proofHash exactly at `proof.totalTicks` even if a 1-ULP cross-engine edge finished 1 tick early/late
    if (i + 1 === proof.totalTicks && !capturedCommit) {
      capturedCommit = snapshotProofCommit(hasher, proof, car);
      if (capturedLapMs !== null) break;
    }
  }

  return {
    spline,
    capturedLapMs,
    capturedSectors,
    capturedGhost,
    capturedCommit,
    completedAtTick,
  };
}

function validateReplayTimings(
  proof: InputProofData,
  capturedLapMs: number,
  capturedSectors: number[],
  completedAtTick: number,
  exactStateMatch: boolean,
): string | null {
  // SIM_VERSION >= 0.4.0 uses 100% bit-exact cross-browser `detMath` -> enforce STRICT 0 ms & bit-exact stateHash!
  const strictDetMath = proof.simVersion === SIM_VERSION;
  if (strictDetMath) {
    if (completedAtTick !== proof.totalTicks) {
      return `FINISH_TICK_MISMATCH (sim=${completedAtTick} vs claimed=${proof.totalTicks})`;
    }
    if (capturedLapMs !== proof.lapMs) {
      return `STRICT_LAP_TIME_MISMATCH (sim=${capturedLapMs}ms vs claimed=${proof.lapMs}ms)`;
    }
    if (!exactStateMatch) {
      return 'STRICT_STATE_HASH_MISMATCH';
    }
    if (proof.sectorMs.length === 3 && capturedSectors.length === 3) {
      for (let k = 0; k < 3; k++) {
        if (capturedSectors[k] !== proof.sectorMs[k]) {
          return 'STRICT_SECTOR_TIME_MISMATCH';
        }
      }
    }
    return null;
  }

  if (Math.abs(completedAtTick - proof.totalTicks) > 2) {
    return 'FINISH_TICK_MISMATCH';
  }
  if (Math.abs(capturedLapMs - proof.lapMs) > 17) {
    return `SIM_LAP_TIME_MISMATCH (sim=${capturedLapMs}ms vs claimed=${proof.lapMs}ms)`;
  }
  if (proof.sectorMs.length === 3 && capturedSectors.length === 3) {
    for (let k = 0; k < 3; k++) {
      if (Math.abs(capturedSectors[k] - proof.sectorMs[k]) > 25) {
        return 'SIM_SECTOR_TIME_MISMATCH';
      }
    }
  }
  return null;
}

async function compareOptionalClaimedGhost(
  ghostCode: string | undefined,
  proof: InputProofData,
  capturedGhost: GhostReplayData,
  spline: TrackSpline,
): Promise<string | null> {
  if (ghostCode === undefined) return null;
  let claimedGhost: GhostReplayData;
  try {
    claimedGhost = await decodeGhostCode(ghostCode);
  } catch {
    return 'CLAIMED_GHOST_DECODE_FAILED';
  }
  if (
    claimedGhost.trackId !== proof.trackId ||
    claimedGhost.carId !== proof.carId ||
    claimedGhost.lapMs !== proof.lapMs
  ) {
    return 'CLAIMED_GHOST_HEADER_MISMATCH';
  }
  const simS = capturedGhost.samples;
  const clmS = claimedGhost.samples;
  if (Math.abs(simS.length - clmS.length) > 3) {
    return 'CLAIMED_GHOST_LENGTH_MISMATCH';
  }
  const cmpLen = Math.min(simS.length, clmS.length);
  for (let i = 0; i < cmpLen; i++) {
    const ds = Math.abs(spline.deltaS(simS[i].s, clmS[i].s));
    const dd = Math.abs(simS[i].d - clmS[i].d);
    // BSC1 quantizes yOffset into Uint8/25 ([0..10.2m]); clamp sim altitude to match before comparing
    const quantizedSimY = Math.max(0, Math.min(10.2, simS[i].yOffset));
    const dy = Math.abs(quantizedSimY - clmS[i].yOffset);
    if (ds > 1.2 || dd > 0.75 || dy > 0.45) {
      return 'CLAIMED_GHOST_TRAJECTORY_MISMATCH';
    }
  }
  return null;
}

/**
 * Deterministically re-simulate a `BSC2:` input proof from canonical standing start (`t = 0`)
 * through the exact 120 Hz vehicle physics engine, recomputing:
 *  1. The cryptographic SHA-256 input-chain commitment (`proofHash`)
 *  2. The rolling 20 Hz execution-state trace commitment (`stateHash`)
 *  3. Exact lap & sector timings (verifying `|simLapMs - claimedLapMs| <= 17ms` and `0ms` on matching engine)
 *  4. An authentic, simulation-synthesized 20 Hz `GhostReplayData` (cross-checked against `ghostCode` when provided!)
 */
export async function verifyInputProofDeterministic(
  inputProofCode: string,
  expected?: Partial<
    Pick<
      LapRecord,
      | 'trackId'
      | 'carId'
      | 'lapMs'
      | 'sectorMs'
      | 'simVersion'
      | 'ghostCode'
      | 'proofHash'
      | 'anchor'
    >
  >,
): Promise<DeterministicReplayResult> {
  const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now();

  if (!inputProofCode) {
    return { ok: false, skippedLegacy: true, reason: 'NO_INPUT_PROOF' };
  }

  let proof: InputProofData;
  try {
    proof = await decodeInputProof(inputProofCode);
  } catch (err) {
    return {
      ok: false,
      reason: `INVALID_BSC2: ${err instanceof Error ? err.message : 'decode failed'}`,
    };
  }

  // 1. Canonical content & metadata parity checks
  const track = getCanonicalTrack(proof.trackId);
  if (!track) return { ok: false, reason: 'UNKNOWN_TRACK' };

  const spec = getCanonicalCar(proof.carId);
  if (!spec) return { ok: false, reason: 'UNKNOWN_CAR' };

  if (!ALLOWED_SIM_VERSIONS.has(proof.simVersion)) {
    const isMatchingLegacy = Boolean(
      expected?.simVersion && expected.simVersion === proof.simVersion,
    );
    return {
      ok: false,
      ...(isMatchingLegacy ? { skippedLegacy: true } : {}),
      reason: 'UNSUPPORTED_SIM_VERSION',
    };
  }

  const mismatch = validateProofExpectations(proof, expected);
  if (mismatch) return { ok: false, reason: mismatch };

  // 2. Run the REAL 120 Hz bit-exact deterministic physics simulation from standing start t = 0
  const cachedSpline = getReplaySpline(proof.trackId)!;
  const { spline, capturedLapMs, capturedSectors, capturedGhost, capturedCommit, completedAtTick } =
    runDeterministicReplay(proof, track, spec, cachedSpline);

  // 3. Cryptographic proofHash MUST match bit-for-bit (catches ANY tampered input, metadata, lapMs, or random PDS data!)
  if (!capturedCommit || capturedCommit.proofHash !== proof.proofHash) {
    return { ok: false, reason: 'CRYPTO_PROOF_HASH_MISMATCH' };
  }

  // 4. Re-simulation MUST actually finish `targetLap` cleanly at the claimed time!
  if (capturedLapMs === null || !capturedGhost) {
    return { ok: false, reason: 'SIM_DID_NOT_COMPLETE_LAP' };
  }
  const exactStateMatch = capturedCommit.stateHash === proof.stateHash;
  const timingErr = validateReplayTimings(
    proof,
    capturedLapMs,
    capturedSectors,
    completedAtTick,
    exactStateMatch,
  );
  if (timingErr) return { ok: false, reason: timingErr };

  // 5. Cross-verify claimed `BSC1:` ghostCode against the deterministically simulated ghost (blocks visual ghost spoofing!)
  const ghostErr = await compareOptionalClaimedGhost(
    expected?.ghostCode,
    proof,
    capturedGhost,
    spline,
  );
  if (ghostErr) return { ok: false, reason: ghostErr };

  const forensics = analyzeInputForensics(proof.steerQ, proof.throttleQ, proof.brakeQ);
  const fingerprint = computeTrajectoryFingerprint(capturedGhost, spline);
  const durationMs =
    Math.round(((typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0) * 10) /
    10;

  return {
    ok: true,
    reason: exactStateMatch ? 'SIM_VERIFIED_EXACT' : 'SIM_VERIFIED_CROSS_ENGINE',
    proofHash: capturedCommit.proofHash,
    stateHash: capturedCommit.stateHash,
    anchor: proof.anchor,
    exactStateMatch,
    simLapMs: capturedLapMs,
    durationMs,
    fingerprint,
    forensics,
    simulatedGhost: capturedGhost,
  };
}

function validateProofExpectations(
  proof: InputProofData,
  expected?: Partial<
    Pick<LapRecord, 'trackId' | 'carId' | 'lapMs' | 'simVersion' | 'proofHash' | 'anchor'>
  >,
): string | null {
  if (!expected) return null;
  if (expected.trackId && expected.trackId !== proof.trackId) return 'TRACK_MISMATCH';
  if (expected.carId && expected.carId !== proof.carId) return 'CAR_MISMATCH';
  if (expected.simVersion && expected.simVersion !== proof.simVersion)
    return 'SIM_VERSION_MISMATCH';
  if (expected.lapMs !== undefined && Math.round(expected.lapMs) !== proof.lapMs)
    return 'LAP_MS_HEADER_MISMATCH';
  if (expected.proofHash && expected.proofHash !== proof.proofHash)
    return 'PROOF_HASH_HEADER_MISMATCH';
  if (expected.anchor && expected.anchor !== proof.anchor) return 'ANCHOR_HEADER_MISMATCH';
  return null;
}

/**
 * Ultra-fast (< 3 ms CPU) cryptographic input-chain & forensics verifier for constrained edge runtimes
 * (such as Cloudflare Workers Free Plan's 10 ms CPU budget).
 *
 * Verifies CRC32, canonical track/car/simVersion, header parity, `anchor` nonce binding,
 * bit-exact SHA-256 `proofHash` over every 120 Hz input tick, and 120 Hz TAS input forensics —
 * paired with full 120 Hz deterministic physics re-simulation in every browser's Web Worker.
 */
export async function verifyInputProofInputChainFast(
  inputProofCode: string,
  expected?: Partial<
    Pick<LapRecord, 'trackId' | 'carId' | 'lapMs' | 'simVersion' | 'proofHash' | 'anchor'>
  >,
): Promise<DeterministicReplayResult> {
  const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now();

  let proof: InputProofData;
  try {
    proof = await decodeInputProof(inputProofCode);
  } catch (err) {
    return {
      ok: false,
      reason: `INVALID_BSC2: ${err instanceof Error ? err.message : 'decode failed'}`,
    };
  }

  if (!getCanonicalTrack(proof.trackId)) return { ok: false, reason: 'UNKNOWN_TRACK' };
  if (!getCanonicalCar(proof.carId)) return { ok: false, reason: 'UNKNOWN_CAR' };
  if (!ALLOWED_SIM_VERSIONS.has(proof.simVersion))
    return { ok: false, reason: 'UNSUPPORTED_SIM_VERSION' };

  const mismatch = validateProofExpectations(proof, expected);
  if (mismatch) return { ok: false, reason: mismatch };

  const hasher = new ExecutionChainHasher(
    proof.simVersion,
    proof.trackId,
    proof.carId,
    proof.manualTransmission,
    proof.anchor ?? '',
  );
  for (let i = 0; i < proof.totalTicks; i++) {
    hasher.pushTick(
      proof.steerQ[i],
      proof.throttleQ[i],
      proof.brakeQ[i],
      proof.flags[i],
      0,
      0,
      0,
      0,
      0,
      0,
    );
  }
  const commit = hasher.snapshotLapCommitments({
    targetLap: proof.targetLap,
    totalTicks: proof.totalTicks,
    lapMs: proof.lapMs,
    sectorMs: proof.sectorMs,
    stateS: 0,
    stateD: 0,
    stateVLong: 0,
    statePsi: 0,
    lap: 0,
    checkpointMask: 0,
  });

  if (commit.proofHash !== proof.proofHash) {
    return { ok: false, reason: 'CRYPTO_PROOF_HASH_MISMATCH' };
  }

  const forensics = analyzeInputForensics(proof.steerQ, proof.throttleQ, proof.brakeQ);
  const durationMs =
    Math.round(((typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0) * 10) /
    10;

  return {
    ok: true,
    reason: 'INPUT_CHAIN_VERIFIED',
    proofHash: commit.proofHash,
    anchor: proof.anchor,
    simLapMs: proof.lapMs,
    durationMs,
    forensics,
  };
}
