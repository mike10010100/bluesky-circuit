import { TrackSpline } from '../sim/spline';
import {
  SIM_VERSION,
  type CarState,
  type GhostReplayData,
  type GhostSample,
  type ParMedal,
} from '../sim/types';

export const GHOST_CODE_PREFIX = 'BSC1:';
export const GHOST_SAMPLE_HZ = 20;
const BYTES_PER_SAMPLE = 8;
const MAX_DECOMPRESSED_BYTES = 192 * 1024; // 192 KB safety cap against zip bombs

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function wrapAngle(a: number): number {
  const twoPi = Math.PI * 2;
  return ((((a + Math.PI) % twoPi) + twoPi) % twoPi) - Math.PI;
}

// Standard IEEE 802.3 CRC32 table
const CRC32_TABLE = (() => {
  const tbl = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    tbl[i] = c >>> 0;
  }
  return tbl;
})();

export function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    crc = CRC32_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function toBase64Url(bytes: Uint8Array): string {
  let bin = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function fromBase64Url(str: string): Uint8Array {
  const cleaned = str.replace(/\s+/g, '');
  if (!/^[A-Za-z0-9_-]+$/.test(cleaned)) {
    throw new Error('Ghost code contains invalid Base64URL characters');
  }
  const padLen = (4 - (cleaned.length % 4)) % 4;
  const b64 = cleaned.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat(padLen);
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    out[i] = bin.charCodeAt(i);
  }
  return out;
}

async function deflateRaw(input: Uint8Array): Promise<{ bytes: Uint8Array; compressed: boolean }> {
  if (typeof CompressionStream === 'undefined') {
    return { bytes: input, compressed: false };
  }
  try {
    const cs = new CompressionStream('deflate-raw');
    const writer = cs.writable.getWriter();
    const copy = new Uint8Array(input.byteLength);
    copy.set(input);
    const writePromise = writer.write(copy).then(() => writer.close());
    const reader = cs.readable.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value) {
        chunks.push(value);
        total += value.byteLength;
      }
    }
    await writePromise;
    const out = new Uint8Array(total);
    let offset = 0;
    for (const c of chunks) {
      out.set(c, offset);
      offset += c.byteLength;
    }
    return { bytes: out, compressed: true };
  } catch {
    return { bytes: input, compressed: false };
  }
}

async function inflateRaw(input: Uint8Array): Promise<Uint8Array> {
  if (typeof DecompressionStream === 'undefined') {
    throw new Error('Browser lacks DecompressionStream support for compressed ghost codes');
  }
  const ds = new DecompressionStream('deflate-raw');
  const writer = ds.writable.getWriter();
  const copy = new Uint8Array(input.byteLength);
  copy.set(input);
  const writePromise = writer.write(copy).then(() => writer.close()).catch(() => {});
  const reader = ds.readable.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > MAX_DECOMPRESSED_BYTES) {
          throw new Error('Ghost payload exceeds maximum allowed size');
        }
        chunks.push(value);
      }
    }
    await writePromise;
  } finally {
    await reader.cancel().catch(() => {});
    await writer.abort().catch(() => {});
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}

/**
 * Planar delta-encoded quantization for ultra-compact deflate-raw compression (~3x smaller BSC1 codes!):
 * Channel layout:
 *  - s:     Int16 delta (0.1m resolution, 2*N bytes)
 *  - d:     Int16 delta (0.01m resolution, 2*N bytes)
 *  - yOff:  Uint8 raw   (0.04m resolution, 1*N bytes; mostly zeros -> compresses to ~10 bytes!)
 *  - psi:   Int16 delta (0.001 rad resolution, 2*N bytes)
 *  - steer: Int8 delta  ([-127..127], 1*N bytes)
 */
function packSamples(samples: GhostSample[]): Uint8Array {
  const n = samples.length;
  const buf = new ArrayBuffer(n * BYTES_PER_SAMPLE);
  const view = new DataView(buf);
  const offS = 0;
  const offD = n * 2;
  const offY = n * 4;
  const offPsi = n * 5;
  const offSteer = n * 7;

  let prevS = 0;
  let prevD = 0;
  let prevPsi = 0;
  let prevSteer = 0;

  for (let i = 0; i < n; i++) {
    const smp = samples[i];
    const qS = clamp(Math.round(smp.s * 10), 0, 65535);
    const qD = clamp(Math.round(smp.d * 100), -32768, 32767);
    const qY = clamp(Math.round(smp.yOffset * 25), 0, 255);
    const qPsi = clamp(Math.round(wrapAngle(smp.psi) * 1000), -3142, 3142);
    const qSteer = clamp(Math.round(smp.steer * 127), -127, 127);

    // Modular Int16 / Int8 wrapping delta is exact and lossless across any jump (including s=0 lap wrap!)
    view.setInt16(offS + i * 2, ((qS - prevS) << 16) >> 16, true);
    view.setInt16(offD + i * 2, ((qD - prevD) << 16) >> 16, true);
    view.setUint8(offY + i, qY);
    view.setInt16(offPsi + i * 2, ((qPsi - prevPsi) << 16) >> 16, true);
    view.setInt8(offSteer + i, ((qSteer - prevSteer) << 24) >> 24);

    prevS = qS;
    prevD = qD;
    prevPsi = qPsi;
    prevSteer = qSteer;
  }
  return new Uint8Array(buf);
}

function unpackSamples(bytes: Uint8Array, expectedCount: number): GhostSample[] {
  if (bytes.byteLength !== expectedCount * BYTES_PER_SAMPLE) {
    throw new Error(
      `Ghost sample byte length mismatch (got ${bytes.byteLength}, expected ${expectedCount * BYTES_PER_SAMPLE})`,
    );
  }
  const n = expectedCount;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const offS = 0;
  const offD = n * 2;
  const offY = n * 4;
  const offPsi = n * 5;
  const offSteer = n * 7;

  const out: GhostSample[] = new Array(n);
  let accS = 0;
  let accD = 0;
  let accPsi = 0;
  let accSteer = 0;

  for (let i = 0; i < n; i++) {
    accS = (accS + view.getInt16(offS + i * 2, true)) & 0xffff;
    accD = ((accD + view.getInt16(offD + i * 2, true)) << 16) >> 16;
    const qY = view.getUint8(offY + i);
    accPsi = ((accPsi + view.getInt16(offPsi + i * 2, true)) << 16) >> 16;
    accSteer = ((accSteer + view.getInt8(offSteer + i)) << 24) >> 24;

    out[i] = {
      s: accS / 10,
      d: accD / 100,
      yOffset: qY / 25,
      psi: accPsi / 1000,
      steer: accSteer / 127,
    };
  }
  return out;
}

interface GhostEnvelopeHeader {
  v: 1;
  t: string;       // trackId
  c: string;       // carId
  l: number;       // lapMs
  sec: number[];   // sectorMs
  h: string;       // handle
  sv: string;      // simVersion
  hz: number;      // sample Hz
  n: number;       // sample count
  z: 0 | 1;        // 1 = deflate-raw compressed samples, 0 = raw
}

/**
 * Encode a GhostReplayData into a compact, checksummed, deflate-raw Base64URL `BSC1:...` string.
 * Binary envelope: [2-byte headerLen LE][UTF-8 JSON header][samplePayloadBytes][4-byte CRC32 LE]
 */
export async function encodeGhostCode(data: GhostReplayData): Promise<string> {
  if (!data.trackId || !data.carId || data.lapMs <= 0 || data.samples.length < 2) {
    throw new Error('Cannot encode invalid or empty ghost replay');
  }

  const rawSamples = packSamples(data.samples);
  const { bytes: samplePayload, compressed } = await deflateRaw(rawSamples);

  const headerObj: GhostEnvelopeHeader = {
    v: 1,
    t: data.trackId,
    c: data.carId,
    l: Math.round(data.lapMs),
    sec: data.sectorMs.map((n) => Math.round(n)),
    h: (data.handle || 'RACER').slice(0, 24),
    sv: data.simVersion || SIM_VERSION,
    hz: data.hz || GHOST_SAMPLE_HZ,
    n: data.samples.length,
    z: compressed ? 1 : 0,
  };

  const headerBytes = new TextEncoder().encode(JSON.stringify(headerObj));
  const bodyLen = 2 + headerBytes.byteLength + samplePayload.byteLength;
  const full = new Uint8Array(bodyLen + 4);
  const view = new DataView(full.buffer);

  view.setUint16(0, headerBytes.byteLength, true);
  full.set(headerBytes, 2);
  full.set(samplePayload, 2 + headerBytes.byteLength);

  const checksum = crc32(full.subarray(0, bodyLen));
  view.setUint32(bodyLen, checksum, true);

  return `${GHOST_CODE_PREFIX}${toBase64Url(full)}`;
}

/**
 * Decode and strictly validate a `BSC1:...` Ghost Code (or a URL containing `#ghost=BSC1:...`).
 * Rejects corrupted checksums, malformed headers, or truncated payloads cleanly.
 */
export async function decodeGhostCode(rawInput: string): Promise<GhostReplayData> {
  let cleaned = rawInput.trim();
  const hashMatch = cleaned.match(/#?ghost=(BSC1:[A-Za-z0-9_-]+)/i);
  if (hashMatch) {
    cleaned = hashMatch[1];
  }
  if (!cleaned.startsWith(GHOST_CODE_PREFIX)) {
    throw new Error(`Ghost code must start with "${GHOST_CODE_PREFIX}"`);
  }

  const full = fromBase64Url(cleaned.slice(GHOST_CODE_PREFIX.length));
  if (full.byteLength < 12) {
    throw new Error('Ghost code is truncated or too short');
  }

  const bodyLen = full.byteLength - 4;
  const view = new DataView(full.buffer, full.byteOffset, full.byteLength);
  const expectedCrc = view.getUint32(bodyLen, true);
  const actualCrc = crc32(full.subarray(0, bodyLen));
  if (expectedCrc !== actualCrc) {
    throw new Error('Ghost code checksum failed (corrupted or incomplete code)');
  }

  const headerLen = view.getUint16(0, true);
  if (headerLen < 10 || 2 + headerLen > bodyLen) {
    throw new Error('Ghost code header length is invalid');
  }

  const headerJson = new TextDecoder().decode(full.subarray(2, 2 + headerLen));
  let header: GhostEnvelopeHeader;
  try {
    header = JSON.parse(headerJson) as GhostEnvelopeHeader;
  } catch {
    throw new Error('Ghost code header JSON is malformed');
  }

  if (
    header.v !== 1 ||
    typeof header.t !== 'string' ||
    typeof header.c !== 'string' ||
    typeof header.l !== 'number' ||
    !Number.isFinite(header.l) ||
    header.l <= 0 ||
    typeof header.hz !== 'number' ||
    header.hz !== GHOST_SAMPLE_HZ ||
    typeof header.n !== 'number' ||
    !Number.isInteger(header.n) ||
    header.n < 2 ||
    header.n > 20000
  ) {
    throw new Error('Ghost code metadata failed validation');
  }

  const sectorMs = Array.isArray(header.sec)
    ? header.sec
        .slice(0, 10)
        .filter((v): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 600_000)
        .map((v) => Math.round(v))
    : [];

  const payloadSlice = full.subarray(2 + headerLen, bodyLen);
  const rawSamples = header.z === 1 ? await inflateRaw(payloadSlice) : payloadSlice;
  const samples = unpackSamples(rawSamples, header.n);

  return {
    version: 1,
    trackId: header.t,
    carId: header.c,
    lapMs: Math.round(header.l),
    sectorMs,
    handle: header.h || 'GHOST',
    simVersion: header.sv || SIM_VERSION,
    hz: header.hz,
    samples,
  };
}

export function extractGhostCodeFromHash(hash: string): string | null {
  if (!hash) return null;
  const m = hash.match(/(?:^|[#&])ghost=(BSC1:[A-Za-z0-9_-]+)/);
  return m ? m[1] : null;
}

export type GhostHashTarget =
  | { kind: 'code'; value: string }
  | { kind: 'proof'; value: string }
  | { kind: 'aturi'; value: string };

/**
 * Extract a `BSC1:...` ghost code, `BSC2:...` deterministic input proof, OR an ATProto `at://did/.../rkey` URI from `#ghost=...`.
 */
export function extractGhostTargetFromHash(hash: string): GhostHashTarget | null {
  if (!hash) return null;
  const code = extractGhostCodeFromHash(hash);
  if (code) return { kind: 'code', value: code };
  const mProof = hash.match(/(?:^|[#&])ghost=(BSC2:[A-Za-z0-9_-]+)/);
  if (mProof) return { kind: 'proof', value: mProof[1] };
  const mAt = hash.match(/(?:^|[#&])ghost=(at:\/\/[^\s&#]+)/);
  if (mAt) {
    try {
      return { kind: 'aturi', value: decodeURIComponent(mAt[1]) };
    } catch {
      return { kind: 'aturi', value: mAt[1] };
    }
  }
  const mEncAt = hash.match(/(?:^|[#&])ghost=(at%3A%2F%2F[^\s&#]+)/i);
  if (mEncAt) {
    try {
      return { kind: 'aturi', value: decodeURIComponent(mEncAt[1]) };
    } catch {
      return null;
    }
  }
  return null;
}

export function buildGhostShareUrl(ghostCode: string, baseHref?: string): string {
  const base = (baseHref ?? (typeof window !== 'undefined' ? window.location.href : 'http://localhost:5173/')).split('#')[0];
  return `${base}#ghost=${ghostCode}`;
}

export function buildAtUriGhostShareUrl(atUri: string, baseHref?: string): string {
  const base = (baseHref ?? (typeof window !== 'undefined' ? window.location.href : 'http://localhost:5173/')).split('#')[0];
  return `${base}#ghost=${atUri}`;
}

/**
 * Deterministic CRC32-based integrity digest tying lap metadata to its compressed ghost payload.
 */
export function computeLapVerificationHash(
  trackId: string,
  carId: string,
  lapMs: number,
  simVersion: string,
  ghostCode: string,
): string {
  const payload = `${trackId}|${carId}|${Math.round(lapMs)}|${simVersion}|${ghostCode}`;
  const bytes = new TextEncoder().encode(payload);
  return `v1-${crc32(bytes).toString(16).padStart(8, '0')}`;
}

/**
 * Records a player's active lap at 20 Hz and yields a complete GhostReplayData on lap completion.
 */
export class GhostRecorder {
  private trackId: string;
  private carId: string;
  private handle: string;
  private activeLap = 0;
  private finishedCaptured = false;
  private accumSec = 0;
  private samples: GhostSample[] = [];
  private readonly sampleInterval = 1 / GHOST_SAMPLE_HZ;

  constructor(trackId: string, carId: string, handle: string) {
    this.trackId = trackId;
    this.carId = carId;
    this.handle = handle || 'YOU';
  }

  reset(): void {
    this.activeLap = 0;
    this.finishedCaptured = false;
    this.accumSec = 0;
    this.samples = [];
  }

  /**
   * Call once per fixed simulation step (or frame) during racing.
   * Returns a completed GhostReplayData when a valid lap finishes (including the final lap
   * of a Quick Race / Championship when `car.finished` flips true without incrementing `car.lap`).
   */
  recordStep(car: CarState, dt: number): GhostReplayData | null {
    if (car.lap < 1) {
      this.activeLap = 0;
      this.finishedCaptured = false;
      this.samples = [];
      this.accumSec = 0;
      return null;
    }

    const lapAdvanced = this.activeLap >= 1 && car.lap > this.activeLap;
    const raceJustFinished = this.activeLap >= 1 && car.finished && !this.finishedCaptured;

    // Detect lap completion (either lap incremented OR final checkered-flag crossing)
    let completed: GhostReplayData | null = null;
    if ((lapAdvanced || raceJustFinished) && car.lastLapMs !== null && this.samples.length >= 10) {
      // Push closing sample right at finish
      this.samples.push({
        s: car.s,
        d: car.d,
        yOffset: car.yOffset,
        psi: car.psi,
        steer: car.steerVisual,
      });
      completed = {
        version: 1,
        trackId: this.trackId,
        carId: this.carId,
        lapMs: car.lastLapMs,
        sectorMs: [...car.sectorTimesMs],
        handle: this.handle,
        simVersion: SIM_VERSION,
        hz: GHOST_SAMPLE_HZ,
        samples: this.samples,
      };
      this.samples = [];
      this.accumSec = 0;
      this.activeLap = car.lap;
      if (car.finished) {
        this.finishedCaptured = true;
      }
    } else if (this.activeLap === 0 && car.lap >= 1) {
      this.activeLap = car.lap;
      this.finishedCaptured = false;
      this.samples = [];
      this.accumSec = this.sampleInterval; // sample immediately on start crossing
    }

    if (this.finishedCaptured) {
      return completed;
    }

    this.accumSec += dt;
    // Small epsilon guards against IEEE-754 drift (e.g. 6 * (1/120) = 0.049999999999999996 < 0.05)
    while (this.accumSec + 1e-9 >= this.sampleInterval) {
      this.accumSec = Math.max(0, this.accumSec - this.sampleInterval);
      this.samples.push({
        s: car.s,
        d: car.d,
        yOffset: car.yOffset,
        psi: car.psi,
        steer: car.steerVisual,
      });
    }

    return completed;
  }
}

function catmullRom(p0: number, p1: number, p2: number, p3: number, t: number): number {
  const t2 = t * t;
  const t3 = t2 * t;
  return (
    0.5 *
    (2 * p1 +
      (-p0 + p2) * t +
      (2 * p0 - 5 * p1 + 4 * p2 - p3) * t2 +
      (-p0 + 3 * p1 - 3 * p2 + p3) * t3)
  );
}

/**
 * Smoothly sample an active GhostReplayData at `elapsedLapMs` (wrapping cleanly across laps)
 * using C1-continuous Catmull-Rom cubic interpolation across 20 Hz keyframes for silky 60-240 FPS playback.
 */
export function sampleGhostAtTime(
  ghost: GhostReplayData,
  spline: TrackSpline,
  elapsedLapMs: number,
): {
  s: number;
  d: number;
  yOffset: number;
  psi: number;
  steer: number;
  pos: { x: number; y: number; z: number };
  forward: { x: number; y: number; z: number };
  right: { x: number; y: number; z: number };
  up: { x: number; y: number; z: number };
} {
  const samples = ghost.samples;
  const maxIdx = samples.length - 1;
  const tSec = Math.max(0, elapsedLapMs) * 0.001;
  const lapSec = Math.max(0.5, ghost.lapMs * 0.001);
  const loopedSec = tSec % lapSec;

  // The closing sample at `maxIdx` is recorded right on finish crossing (`lapSec`),
  // which may be a shorter partial step (< 1/hz) after `samples[maxIdx - 1]`.
  const lastRegularIdx = Math.max(0, maxIdx - 1);
  const lastRegularSec = lastRegularIdx / ghost.hz;
  const inClosingTail = lastRegularIdx >= 1 && loopedSec >= lastRegularSec && lapSec > lastRegularSec;

  let i1: number;
  let i2: number;
  let a: number;
  if (inClosingTail) {
    i1 = lastRegularIdx;
    i2 = maxIdx;
    a = clamp((loopedSec - lastRegularSec) / Math.max(1e-4, lapSec - lastRegularSec), 0, 1);
  } else {
    const fIdx = clamp(loopedSec * ghost.hz, 0, lastRegularIdx);
    i1 = Math.min(maxIdx, Math.floor(fIdx));
    i2 = Math.min(maxIdx, i1 + 1);
    a = fIdx - i1;
  }

  const g1 = samples[i1];
  const g2 = samples[i2];

  let s: number;
  let d: number;
  let yOffset: number;
  let psi: number;
  let steer: number;

  if (!inClosingTail && maxIdx >= 3 && i2 < maxIdx) {
    const g0 = samples[Math.max(0, i1 - 1)];
    const g3 = samples[Math.min(lastRegularIdx, i2 + 1)];

    // Relative-unwrapped Catmull-Rom across s (start/finish wrap-safe) & psi (+/-PI wrap-safe)
    const s0 = spline.deltaS(g1.s, g0.s);
    const s2 = spline.deltaS(g1.s, g2.s);
    const s3 = s2 + spline.deltaS(g2.s, g3.s);
    s = spline.wrapS(g1.s + catmullRom(s0, 0, s2, s3, a));

    d = catmullRom(g0.d, g1.d, g2.d, g3.d, a);
    yOffset = Math.max(0, catmullRom(g0.yOffset, g1.yOffset, g2.yOffset, g3.yOffset, a));

    const psi0 = wrapAngle(g0.psi - g1.psi);
    const psi2 = wrapAngle(g2.psi - g1.psi);
    const psi3 = psi2 + wrapAngle(g3.psi - g2.psi);
    psi = wrapAngle(g1.psi + catmullRom(psi0, 0, psi2, psi3, a));

    steer = clamp(catmullRom(g0.steer, g1.steer, g2.steer, g3.steer, a), -1, 1);
  } else {
    s = spline.wrapS(g1.s + spline.deltaS(g1.s, g2.s) * a);
    d = g1.d + (g2.d - g1.d) * a;
    yOffset = Math.max(0, g1.yOffset + (g2.yOffset - g1.yOffset) * a);
    psi = wrapAngle(g1.psi + wrapAngle(g2.psi - g1.psi) * a);
    steer = g1.steer + (g2.steer - g1.steer) * a;
  }

  const pose = spline.toWorldPose(s, d, yOffset, psi);
  return {
    s,
    d,
    yOffset,
    psi,
    steer,
    pos: pose.pos,
    forward: pose.forward,
    right: pose.right,
    up: pose.up,
  };
}

/**
 * Compute live split delta in ms (playerCurrentLapMs - ghostTimeAtPlayerS).
 * Negative = player is AHEAD of ghost (green); Positive = player is BEHIND ghost (red).
 */
export function computeGhostDeltaMs(
  ghost: GhostReplayData,
  playerS: number,
  playerCurrentLapMs: number,
  trackLength: number,
): number | null {
  const samples = ghost.samples;
  if (samples.length < 4 || playerCurrentLapMs <= 0) return null;

  // Monotonic unwrapped progress along ghost lap
  const targetS = clamp(playerS, 0, trackLength);
  let prevUnwrapped = 0;
  for (let i = 1; i < samples.length; i++) {
    let curS = samples[i].s;
    let delta = curS - samples[i - 1].s;
    if (delta < -trackLength * 0.5) delta += trackLength;
    else if (delta > trackLength * 0.5) delta -= trackLength;
    const curUnwrapped = prevUnwrapped + Math.max(0, delta);

    if (curUnwrapped >= targetS) {
      const span = Math.max(1e-4, curUnwrapped - prevUnwrapped);
      const frac = clamp((targetS - prevUnwrapped) / span, 0, 1);
      const ghostTimeMs = ((i - 1 + frac) / ghost.hz) * 1000;
      return Math.round(playerCurrentLapMs - ghostTimeMs);
    }
    prevUnwrapped = curUnwrapped;
  }
  return Math.round(playerCurrentLapMs - ghost.lapMs);
}

/**
 * Synthesize an authentic Bronze / Silver / Gold Par Ghost directly from the TrackSpline's
 * physics speed curve & racing apex line, calibrated accurately to the track's par time.
 */
export function synthesizeParGhost(
  spline: TrackSpline,
  medal: Exclude<ParMedal, 'none'>,
  carId: string,
): GhostReplayData {
  const targetLapMs = spline.def.parTimesMs[medal];
  const targetSec = targetLapMs * 0.001;
  const L = spline.totalLength;

  // First integrate unscaled traversal time along spline.aiTargetSpeed to get exact scale ratio
  const N = spline.sampleCount;
  let baseTimeSec = 0;
  for (let i = 0; i < N; i++) {
    const v = Math.max(25, spline.aiTargetSpeed[i]);
    baseTimeSec += spline.sampleStep / v;
  }
  const speedScale = baseTimeSec / Math.max(5, targetSec);

  // Step along track at 20 Hz recording realistic racing-line apex positions & headings
  const dt = 1 / GHOST_SAMPLE_HZ;
  const totalSteps = Math.max(20, Math.ceil(targetSec * GHOST_SAMPLE_HZ));
  const samples: GhostSample[] = [];
  let sAccum = 0;
  let prevD = spline.getAiTargetAtS(0).offset;

  for (let i = 0; i <= totalSteps; i++) {
    const sWrapped = spline.wrapS(Math.min(L - 0.01, sAccum));
    const target = spline.getAiTargetAtS(sWrapped);
    const v = Math.max(22, target.speed * speedScale);
    const d = target.offset * (medal === 'gold' ? 0.95 : medal === 'silver' ? 0.78 : 0.58);
    const ddDt = i === 0 ? 0 : (d - prevD) / dt;
    const psi = clamp(Math.atan2(-ddDt, v), -0.35, 0.35);
    const smp = spline.sampleAtS(sWrapped);
    const steer = clamp(smp.curvature * 32, -1, 1);

    samples.push({ s: sWrapped, d, yOffset: 0, psi, steer });
    prevD = d;
    sAccum += v * dt;
  }

  const label = medal === 'gold' ? 'GOLD PAR' : medal === 'silver' ? 'SILVER PAR' : 'BRONZE PAR';
  const sectorMs = [
    Math.round(targetLapMs * 0.26),
    Math.round(targetLapMs * 0.52),
    Math.round(targetLapMs * 0.77),
  ];

  return {
    version: 1,
    trackId: spline.def.id,
    carId,
    lapMs: targetLapMs,
    sectorMs,
    handle: label,
    simVersion: SIM_VERSION,
    hz: GHOST_SAMPLE_HZ,
    samples,
  };
}
