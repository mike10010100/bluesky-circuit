import { sanitizeRaceCc } from '../sim/surface';
import type { Difficulty, RaceCc } from '../sim/types';
import { sanitizeBlueskyAvatarUrl, sanitizeHandleText } from '../storage/atprotoAuth';
import { crc32 } from '../storage/ghostCodec';

export const TELEMETRY_MAGIC = 0xb5;
export const TELEMETRY_BYTES = 48;
export const P2P_OFFER_PREFIX = 'BSCR1:';
export const P2P_ANSWER_PREFIX = 'BSCA1:';

export interface TelemetryPacket {
  slot: number;          // 0..7 human slot index
  seq: number;           // 0..65535 wrapping packet sequence
  simTimeMs: number;     // sender simulation race time (ms)
  s: number;
  d: number;
  yOffset: number;
  psi: number;
  vLong: number;
  vLat: number;
  yawVel: number;
  totalProgress: number;
  steer: number;         // -1..1
  rpm: number;
  gear: number;          // 1..8
  isDrifting: boolean;
  boosting: boolean;
  braking: boolean;
  finished: boolean;
  lap: number;           // 0..255
  bodyRoll: number;      // radians
}

export interface P2PPeerSummary {
  peerId: string;
  slot: number;
  handle: string;
  did?: string;
  avatar?: string;
  carId: string;
  ready: boolean;
  rttMs: number;
  isHost: boolean;
  connected: boolean;
}

export interface P2PLobbyConfig {
  roomId: string;
  trackId: string;
  laps: number;
  aiCount: number;
  difficulty: Difficulty;
  raceCc: RaceCc;
  maxPlayers: number;
  noContact: boolean;
}

export interface P2PRaceStartPayload {
  roomId: string;
  trackId: string;
  laps: number;
  aiCount: number;
  difficulty: Difficulty;
  raceCc: RaceCc;
  noContact: boolean;
  rngSeed: number;
  countdownDelayMs: number;
  peers: Array<{
    peerId: string;
    slot: number;
    handle: string;
    did?: string;
    avatar?: string;
    carId: string;
    isHost: boolean;
  }>;
}

export type P2PControlMessage =
  | {
      type: 'hello';
      peerId: string;
      handle: string;
      did?: string;
      avatar?: string;
      carId: string;
    }
  | {
      type: 'lobby_state';
      config: P2PLobbyConfig;
      peers: P2PPeerSummary[];
      yourSlot: number;
    }
  | {
      type: 'peer_update';
      carId: string;
      ready: boolean;
      handle?: string;
    }
  | {
      type: 'ping';
      t0: number;
      hostNow: number;
    }
  | {
      type: 'pong';
      t0: number;
      peerNow: number;
    }
  | {
      type: 'start_race';
      payload: P2PRaceStartPayload;
    }
  | {
      type: 'finish_report';
      slot: number;
      finishTimeMs: number;
      bestLapMs: number | null;
    }
  | {
      type: 'bump';
      fromSlot: number;
      targetSlot: number;
      dVa: number;
      dVr: number;
      dYaw: number;
      hitMag: number;
    }
  | {
      type: 'return_lobby';
    };

export interface ManualSignalEnvelope {
  v: 1;
  kind: 'offer' | 'answer';
  roomId: string;
  handle: string;
  carId: string;
  did?: string;
  avatar?: string;
  trackId?: string;
  laps?: number;
  aiCount?: number;
  difficulty?: Difficulty;
  raceCc?: RaceCc;
  noContact?: boolean;
  sdp: string;
}

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

/**
 * Pack a single car's realtime kinematic snapshot into a fixed 48-byte little-endian ArrayBuffer
 * for zero-GC 20 Hz unreliable WebRTC DataChannel delivery.
 */
export function encodeTelemetryPacket(p: TelemetryPacket): ArrayBuffer {
  const buf = new ArrayBuffer(TELEMETRY_BYTES);
  const v = new DataView(buf);
  v.setUint8(0, TELEMETRY_MAGIC);
  v.setUint8(1, p.slot & 0xff);
  v.setUint16(2, p.seq & 0xffff, true);
  v.setFloat32(4, p.simTimeMs, true);
  v.setFloat32(8, p.s, true);
  v.setFloat32(12, p.d, true);
  v.setFloat32(16, p.yOffset, true);
  v.setFloat32(20, p.psi, true);
  v.setFloat32(24, p.vLong, true);
  v.setFloat32(28, p.vLat, true);
  v.setFloat32(32, p.yawVel, true);
  v.setFloat32(36, p.totalProgress, true);
  v.setInt16(40, Math.round(clamp(p.steer, -1, 1) * 32000), true);
  v.setUint16(42, Math.round(clamp(p.rpm, 0, 25000)), true);

  const gearBits = clamp(Math.round(p.gear), 1, 15) & 0x0f;
  const lapBits = clamp(Math.round(p.lap), 0, 255) & 0xff;
  const flags =
    gearBits |
    (p.isDrifting ? 1 << 4 : 0) |
    (p.boosting ? 1 << 5 : 0) |
    (p.braking ? 1 << 6 : 0) |
    (p.finished ? 1 << 7 : 0) |
    (lapBits << 8);
  v.setUint16(44, flags, true);
  v.setInt16(46, Math.round(clamp(p.bodyRoll, -1, 1) * 32000), true);
  return buf;
}

/**
 * Decode & strictly validate a 48-byte binary WebRTC telemetry packet.
 * Returns null if truncated, wrong magic byte, or contains NaN/Infinity.
 */
export function decodeTelemetryPacket(raw: ArrayBuffer | Uint8Array): TelemetryPacket | null {
  const bytes = raw instanceof Uint8Array ? raw : new Uint8Array(raw);
  if (bytes.byteLength !== TELEMETRY_BYTES) return null;

  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (v.getUint8(0) !== TELEMETRY_MAGIC) return null;

  const slot = v.getUint8(1);
  const seq = v.getUint16(2, true);
  const simTimeMs = v.getFloat32(4, true);
  const s = v.getFloat32(8, true);
  const d = v.getFloat32(12, true);
  const yOffset = v.getFloat32(16, true);
  const psi = v.getFloat32(20, true);
  const vLong = v.getFloat32(24, true);
  const vLat = v.getFloat32(28, true);
  const yawVel = v.getFloat32(32, true);
  const totalProgress = v.getFloat32(36, true);

  if (
    slot > 7 ||
    !Number.isFinite(simTimeMs) ||
    !Number.isFinite(s) ||
    !Number.isFinite(d) ||
    !Number.isFinite(yOffset) ||
    !Number.isFinite(psi) ||
    !Number.isFinite(vLong) ||
    !Number.isFinite(vLat) ||
    !Number.isFinite(yawVel) ||
    !Number.isFinite(totalProgress)
  ) {
    return null;
  }

  const steer = v.getInt16(40, true) / 32000;
  const rpm = v.getUint16(42, true);
  const flags = v.getUint16(44, true);
  const bodyRoll = v.getInt16(46, true) / 32000;

  return {
    slot,
    seq,
    simTimeMs,
    s,
    d: clamp(d, -40, 40),
    yOffset: clamp(yOffset, 0, 30),
    psi,
    vLong: clamp(vLong, -40, 140),
    vLat: clamp(vLat, -60, 60),
    yawVel: clamp(yawVel, -15, 15),
    totalProgress,
    steer: clamp(steer, -1, 1),
    rpm: clamp(rpm, 0, 25000),
    gear: Math.max(1, flags & 0x0f),
    isDrifting: (flags & (1 << 4)) !== 0,
    boosting: (flags & (1 << 5)) !== 0,
    braking: (flags & (1 << 6)) !== 0,
    finished: (flags & (1 << 7)) !== 0,
    lap: (flags >>> 8) & 0xff,
    bodyRoll: clamp(bodyRoll, -0.5, 0.5),
  };
}

/**
 * Wrap-safe 16-bit sequence comparison: returns true if `nextSeq` is strictly newer than `prevSeq`.
 */
export function isNewerSeq16(nextSeq: number, prevSeq: number): boolean {
  const diff = (nextSeq - prevSeq) & 0xffff;
  return diff > 0 && diff < 0x8000;
}

// ==================== COMPRESSED MANUAL INVITE CODE (BSCR1: / BSCA1:) ====================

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
    throw new Error('Invite code contains invalid Base64URL characters');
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

async function deflateBytes(input: Uint8Array): Promise<{ bytes: Uint8Array; compressed: boolean }> {
  if (typeof CompressionStream === 'undefined') {
    return { bytes: input, compressed: false };
  }
  try {
    const cs = new CompressionStream('deflate-raw');
    const writer = cs.writable.getWriter();
    const copy = new Uint8Array(input.byteLength);
    copy.set(input);
    const writeDone = writer.write(copy).then(() => writer.close());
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
    await writeDone;
    const out = new Uint8Array(total);
    let off = 0;
    for (const c of chunks) {
      out.set(c, off);
      off += c.byteLength;
    }
    return { bytes: out, compressed: true };
  } catch {
    return { bytes: input, compressed: false };
  }
}

async function inflateBytes(input: Uint8Array): Promise<Uint8Array> {
  if (typeof DecompressionStream === 'undefined') {
    throw new Error('Browser lacks DecompressionStream support for invite codes');
  }
  const ds = new DecompressionStream('deflate-raw');
  const writer = ds.writable.getWriter();
  const copy = new Uint8Array(input.byteLength);
  copy.set(input);
  const writeDone = writer.write(copy).then(() => writer.close()).catch(() => {});
  const reader = ds.readable.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > 64 * 1024) {
          throw new Error('Invite payload exceeds maximum allowed size');
        }
        chunks.push(value);
      }
    }
    await writeDone;
  } finally {
    await reader.cancel().catch(() => {});
    await writer.abort().catch(() => {});
  }
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.byteLength;
  }
  return out;
}

/**
 * Encode a WebRTC Offer (`BSCR1:...`) or Answer (`BSCA1:...`) into a compact,
 * CRC32-verified, deflate-raw Base64URL string usable without any server or account.
 */
export async function encodeManualSignalCode(envelope: ManualSignalEnvelope): Promise<string> {
  const jsonBytes = new TextEncoder().encode(JSON.stringify(envelope));
  const { bytes: payload, compressed } = await deflateBytes(jsonBytes);
  const full = new Uint8Array(1 + payload.byteLength + 4);
  full[0] = compressed ? 1 : 0;
  full.set(payload, 1);
  const view = new DataView(full.buffer);
  view.setUint32(1 + payload.byteLength, crc32(full.subarray(0, 1 + payload.byteLength)), true);
  const prefix = envelope.kind === 'offer' ? P2P_OFFER_PREFIX : P2P_ANSWER_PREFIX;
  return `${prefix}${toBase64Url(full)}`;
}

/**
 * Decode and strictly validate a `BSCR1:...` (offer) or `BSCA1:...` (answer) invite code.
 */
export async function decodeManualSignalCode(rawInput: string): Promise<ManualSignalEnvelope> {
  if (rawInput.length > 24_000) {
    throw new Error('Invite code exceeds maximum allowed length');
  }
  let cleaned = rawInput.trim();
  const hashMatch = cleaned.match(/#?race=((?:BSCR1:|BSCA1:)[A-Za-z0-9_-]+)/i);
  if (hashMatch) cleaned = hashMatch[1];

  const isOffer = cleaned.startsWith(P2P_OFFER_PREFIX);
  const isAnswer = cleaned.startsWith(P2P_ANSWER_PREFIX);
  if (!isOffer && !isAnswer) {
    throw new Error(`Expected invite code starting with "${P2P_OFFER_PREFIX}" or "${P2P_ANSWER_PREFIX}"`);
  }
  const prefixLen = isOffer ? P2P_OFFER_PREFIX.length : P2P_ANSWER_PREFIX.length;
  const full = fromBase64Url(cleaned.slice(prefixLen));
  if (full.byteLength < 8) {
    throw new Error('Invite code is truncated or too short');
  }
  const bodyLen = full.byteLength - 4;
  const view = new DataView(full.buffer, full.byteOffset, full.byteLength);
  const expectedCrc = view.getUint32(bodyLen, true);
  const actualCrc = crc32(full.subarray(0, bodyLen));
  if (expectedCrc !== actualCrc) {
    throw new Error('Invite code checksum failed (corrupted or incomplete paste)');
  }

  const isCompressed = full[0] === 1;
  const payload = full.subarray(1, bodyLen);
  const rawJson = isCompressed ? await inflateBytes(payload) : payload;
  let parsed: Partial<ManualSignalEnvelope>;
  try {
    parsed = JSON.parse(new TextDecoder().decode(rawJson)) as Partial<ManualSignalEnvelope>;
  } catch {
    throw new Error('Invite code JSON is malformed');
  }

  if (
    parsed.v !== 1 ||
    (parsed.kind !== 'offer' && parsed.kind !== 'answer') ||
    typeof parsed.roomId !== 'string' ||
    typeof parsed.sdp !== 'string' ||
    !parsed.sdp.includes('v=0')
  ) {
    throw new Error('Invite code failed WebRTC SDP schema validation');
  }
  if ((isOffer && parsed.kind !== 'offer') || (isAnswer && parsed.kind !== 'answer')) {
    throw new Error('Invite code prefix does not match SDP kind');
  }

  return {
    v: 1,
    kind: parsed.kind,
    roomId: parsed.roomId.slice(0, 32),
    handle: sanitizeHandleText(
      typeof parsed.handle === 'string' && parsed.handle.trim() ? parsed.handle : 'RACER',
    ).slice(0, 48),
    carId: typeof parsed.carId === 'string' && parsed.carId ? parsed.carId : 'vectra-f94',
    did: typeof parsed.did === 'string' ? parsed.did : undefined,
    avatar: sanitizeBlueskyAvatarUrl(typeof parsed.avatar === 'string' ? parsed.avatar : undefined),
    trackId: typeof parsed.trackId === 'string' ? parsed.trackId : undefined,
    laps: typeof parsed.laps === 'number' ? parsed.laps : undefined,
    aiCount: typeof parsed.aiCount === 'number' ? parsed.aiCount : undefined,
    difficulty: parsed.difficulty,
    raceCc: parsed.raceCc !== undefined ? sanitizeRaceCc(parsed.raceCc) : undefined,
    noContact: Boolean(parsed.noContact),
    sdp: parsed.sdp,
  };
}

// ==================== HASH ROUTING HELPERS (#race=...) ====================

export type RaceInviteHashTarget =
  | { kind: 'aturi'; value: string }
  | { kind: 'code'; value: string };

export function buildAtUriRaceInviteUrl(lobbyUri: string, baseHref?: string): string {
  const base = (baseHref ?? (typeof window !== 'undefined' ? window.location.href : 'http://127.0.0.1:5173/')).split('#')[0];
  return `${base}#race=${lobbyUri}`;
}

export function buildCodeRaceInviteUrl(offerCode: string, baseHref?: string): string {
  const base = (baseHref ?? (typeof window !== 'undefined' ? window.location.href : 'http://127.0.0.1:5173/')).split('#')[0];
  return `${base}#race=${offerCode}`;
}

export function extractRaceInviteFromHash(hash: string): RaceInviteHashTarget | null {
  if (!hash) return null;
  const mCode = hash.match(/(?:^|[#&])race=((?:BSCR1:|BSCA1:)[A-Za-z0-9_-]+)/);
  if (mCode) return { kind: 'code', value: mCode[1] };

  const mAt = hash.match(/(?:^|[#&])race=(at:\/\/[^\s&#]+)/);
  if (mAt) {
    try {
      return { kind: 'aturi', value: decodeURIComponent(mAt[1]) };
    } catch {
      return { kind: 'aturi', value: mAt[1] };
    }
  }
  const mEncAt = hash.match(/(?:^|[#&])race=(at%3A%2F%2F[^\s&#]+)/i);
  if (mEncAt) {
    try {
      return { kind: 'aturi', value: decodeURIComponent(mEncAt[1]) };
    } catch {
      return null;
    }
  }
  return null;
}
