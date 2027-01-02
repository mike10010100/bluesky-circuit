import { isNewerSeq16 as skymatchIsNewerSeq16 } from '@mike10010100/skymatch';
import {
  crc32,
  deflateRaw,
  fromBase64Url,
  inflateRawBounded,
  toBase64Url,
} from '../sim/codecUtils';
import { sanitizeRaceCc } from '../sim/surface';
import type {
  Difficulty,
  P2PRuleset,
  RaceCc,
  TrackDefinition,
  TrackSurfaceKind,
} from '../sim/types';
import { sanitizeBlueskyAvatarUrl, sanitizeHandleText } from '../storage/atprotoAuth';
import type { CarLiveryOverride } from '../storage/racerProfile';

export const TELEMETRY_MAGIC = 0xb5;
export const TELEMETRY_BYTES = 48;
export const START_GHOST_SHIELD_SEC = 3.5;
export const P2P_TRACK_VOTE_DURATION_MS = 12_000;
export const P2P_OFFER_PREFIX = 'BSCR1:';
export const P2P_ANSWER_PREFIX = 'BSCA1:';
export const SKYMATCH_OFFER_PREFIX = 'SKM1:';
export const SKYMATCH_ANSWER_PREFIX = 'SKMA1:';

export interface TelemetryPacket {
  slot: number; // 0..7 human slot index
  seq: number; // 0..65535 wrapping packet sequence
  simTimeMs: number; // sender simulation race time (ms)
  s: number;
  d: number;
  yOffset: number;
  psi: number;
  vLong: number;
  vLat: number;
  yawVel: number;
  totalProgress: number;
  steer: number; // -1..1
  rpm: number;
  gear: number; // 1..8
  isDrifting: boolean;
  boosting: boolean;
  braking: boolean;
  finished: boolean;
  lap: number; // 0..255
  bodyRoll: number; // radians
}

export interface P2PPeerSummary {
  peerId: string;
  slot: number;
  handle: string;
  did?: string;
  avatar?: string;
  carId: string;
  livery?: CarLiveryOverride;
  ready: boolean;
  rttMs: number;
  jitterMs?: number;
  packetLoss?: number;
  isHost: boolean;
  connected: boolean;
}

export interface P2PLobbyConfig {
  roomId: string;
  trackId: string;
  trackUri?: string;
  trackShareCode?: string;
  laps: number;
  aiCount: number;
  difficulty: Difficulty;
  raceCc: RaceCc;
  maxPlayers: number;
  noContact: boolean;
  damageEnabled: boolean;
  ruleset?: P2PRuleset;
}

export type P2PReactionId = 'gg' | 'nice-pass' | 'my-bad' | 'rematch';

export interface P2PReactionMeta {
  id: P2PReactionId;
  key: '1' | '2' | '3' | '4';
  label: string;
  accentHex: string;
}

export const P2P_REACTIONS: readonly P2PReactionMeta[] = [
  { id: 'gg', key: '1', label: 'GG!', accentHex: '#34d399' },
  { id: 'nice-pass', key: '2', label: 'NICE PASS!', accentHex: '#00e5ff' },
  { id: 'my-bad', key: '3', label: 'MY BAD!', accentHex: '#fbbf24' },
  { id: 'rematch', key: '4', label: 'REMATCH!', accentHex: '#f472b6' },
];

export function isValidP2PReaction(raw: unknown): raw is P2PReactionId {
  return raw === 'gg' || raw === 'nice-pass' || raw === 'my-bad' || raw === 'rematch';
}

export interface P2PTrackVoteOption {
  trackId: string;
  trackName: string;
  tag: 'CLASSIC' | 'STUNT' | 'CUSTOM' | 'WILDCARD';
  surface: TrackSurfaceKind;
}

export interface P2PTrackVoteState {
  roundId: number;
  options: P2PTrackVoteOption[];
  votesBySlot: Record<number, number>;
  endsAtMs: number;
}

function pickFromBucket(
  bucket: readonly TrackDefinition[],
  usedIds: Set<string>,
  seed: number,
): TrackDefinition | null {
  const candidates = bucket.filter((t) => !usedIds.has(t.id));
  if (candidates.length === 0) return null;
  const pick = candidates[Math.abs(Math.floor(seed)) % candidates.length];
  usedIds.add(pick.id);
  return pick;
}

function toVoteOption(track: TrackDefinition, tag: P2PTrackVoteOption['tag']): P2PTrackVoteOption {
  return {
    trackId: track.id,
    trackName: track.name,
    tag,
    surface: track.surface,
  };
}

/**
 * Deterministically roll 3 diverse between-race track vote cards (1 Classic, 1 Stunt/Chaos,
 * 1 Community Custom or Wildcard), avoiding the track that was just raced when alternatives exist.
 */
export function rollP2PTrackVoteOptions(
  tracks: readonly TrackDefinition[],
  currentTrackId: string,
  seed: number,
): P2PTrackVoteOption[] {
  if (tracks.length === 0) return [];
  const used = new Set<string>(tracks.length > 3 ? [currentTrackId] : []);
  const classics = tracks.filter((t) => !t.isCustom && t.cupId !== 'stunt-cup');
  const stunts = tracks.filter((t) => !t.isCustom && t.cupId === 'stunt-cup');
  const customs = tracks.filter((t) => t.isCustom);
  const out: P2PTrackVoteOption[] = [];

  const c1 = pickFromBucket(classics, used, seed);
  if (c1) out.push(toVoteOption(c1, 'CLASSIC'));

  const c2 = pickFromBucket(stunts, used, seed * 7 + 3);
  if (c2) out.push(toVoteOption(c2, 'STUNT'));

  const c3Custom = pickFromBucket(customs, used, seed * 13 + 5);
  if (c3Custom) {
    out.push(toVoteOption(c3Custom, 'CUSTOM'));
  } else {
    const c3Wild = pickFromBucket(tracks, used, seed * 17 + 11);
    if (c3Wild) out.push(toVoteOption(c3Wild, 'WILDCARD'));
  }

  let pad = 0;
  while (out.length < 3 && out.length < tracks.length) {
    const fallback = pickFromBucket(tracks, used, seed + pad * 29 + 1);
    if (!fallback) break;
    out.push(toVoteOption(fallback, 'WILDCARD'));
    pad++;
  }
  return out;
}

/**
 * Tally active P2P track votes and pick the winning option index (highest vote count;
 * lowest index wins ties deterministically).
 */
export function tallyP2PTrackVotes(
  options: readonly P2PTrackVoteOption[],
  votesBySlot: Readonly<Record<number, number>>,
): { counts: number[]; winnerIndex: number; totalVotes: number } {
  const counts = options.map(() => 0);
  let totalVotes = 0;
  for (const idx of Object.values(votesBySlot)) {
    if (typeof idx === 'number' && Number.isInteger(idx) && idx >= 0 && idx < counts.length) {
      counts[idx]++;
      totalVotes++;
    }
  }
  let winnerIndex = 0;
  for (let i = 1; i < counts.length; i++) {
    if (counts[i] > counts[winnerIndex]) winnerIndex = i;
  }
  return { counts, winnerIndex, totalVotes };
}

export interface P2PSeriesEntry {
  key: string;
  handle: string;
  points: number;
  wins: number;
  races: number;
  lastPos?: number;
}

const P2P_SERIES_POINTS = [10, 8, 6, 5, 4, 3, 2, 1] as const;

/**
 * Accumulate cumulative Grand Prix points & wins across a continuous chain of P2P races
 * without ever disconnecting or resetting the room.
 */
export function computeNextP2PSeriesStandings(
  prev: readonly P2PSeriesEntry[],
  raceResults: ReadonlyArray<{ key: string; handle: string; position: number }>,
): P2PSeriesEntry[] {
  const byKey = new Map<string, P2PSeriesEntry>();
  for (const row of prev) {
    byKey.set(row.key, { ...row });
  }
  for (const res of raceResults) {
    const pos = Math.max(1, Math.floor(res.position));
    const pts = P2P_SERIES_POINTS[pos - 1] ?? 1;
    const existing = byKey.get(res.key);
    if (existing) {
      existing.handle = res.handle;
      existing.points += pts;
      existing.wins += pos === 1 ? 1 : 0;
      existing.races += 1;
      existing.lastPos = pos;
    } else {
      byKey.set(res.key, {
        key: res.key,
        handle: res.handle,
        points: pts,
        wins: pos === 1 ? 1 : 0,
        races: 1,
        lastPos: pos,
      });
    }
  }
  return Array.from(byKey.values()).sort(
    (a, b) => b.points - a.points || b.wins - a.wins || a.handle.localeCompare(b.handle),
  );
}

export interface P2PRaceStartPayload {
  roomId: string;
  trackId: string;
  trackUri?: string;
  trackShareCode?: string;
  laps: number;
  aiCount: number;
  difficulty: Difficulty;
  raceCc: RaceCc;
  noContact: boolean;
  damageEnabled: boolean;
  ruleset?: P2PRuleset;
  rngSeed: number;
  countdownDelayMs: number;
  peers: Array<{
    peerId: string;
    slot: number;
    handle: string;
    did?: string;
    avatar?: string;
    carId: string;
    livery?: CarLiveryOverride;
    isHost: boolean;
  }>;
}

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
  damageEnabled?: boolean;
  ruleset?: P2PRuleset;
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
 * Wrap-safe 16-bit sequence comparison (powered by `@mike10010100/skymatch`):
 * returns true if `nextSeq` is strictly newer than `prevSeq`.
 */
export function isNewerSeq16(nextSeq: number, prevSeq: number): boolean {
  return skymatchIsNewerSeq16(nextSeq, prevSeq);
}

// ==================== COMPRESSED MANUAL INVITE CODE (BSCR1: / BSCA1:) ====================

async function deflateBytes(
  input: Uint8Array,
): Promise<{ bytes: Uint8Array; compressed: boolean }> {
  return deflateRaw(input);
}

async function inflateBytes(input: Uint8Array): Promise<Uint8Array> {
  return inflateRawBounded(input, 64 * 1024, 'Invite payload exceeds maximum allowed size');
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
    throw new Error(
      `Expected invite code starting with "${P2P_OFFER_PREFIX}" or "${P2P_ANSWER_PREFIX}"`,
    );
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
    handle:
      (typeof parsed.handle === 'string' ? sanitizeHandleText(parsed.handle) : '').slice(0, 48) ||
      'RACER',
    carId: typeof parsed.carId === 'string' && parsed.carId ? parsed.carId : 'vectra-f94',
    did: typeof parsed.did === 'string' ? parsed.did : undefined,
    avatar: sanitizeBlueskyAvatarUrl(typeof parsed.avatar === 'string' ? parsed.avatar : undefined),
    trackId: typeof parsed.trackId === 'string' ? parsed.trackId : undefined,
    laps: typeof parsed.laps === 'number' ? parsed.laps : undefined,
    aiCount: typeof parsed.aiCount === 'number' ? parsed.aiCount : undefined,
    difficulty: parsed.difficulty,
    raceCc: parsed.raceCc !== undefined ? sanitizeRaceCc(parsed.raceCc) : undefined,
    noContact: Boolean(parsed.noContact),
    ...(typeof parsed.damageEnabled === 'boolean' ? { damageEnabled: parsed.damageEnabled } : {}),
    ...(parsed.ruleset === 'elimination' ? { ruleset: 'elimination' as const } : {}),
    sdp: parsed.sdp,
  };
}

// ==================== HASH ROUTING HELPERS (#match=... & legacy #race=...) ====================

export type RaceInviteHashTarget =
  { kind: 'aturi'; value: string } | { kind: 'code'; value: string };

export function buildAtUriRaceInviteUrl(lobbyUri: string, baseHref?: string): string {
  const base = (
    baseHref ?? (typeof window !== 'undefined' ? window.location.href : 'http://127.0.0.1:5173/')
  ).split('#')[0];
  return `${base}#race=${lobbyUri}`;
}

export function buildCodeRaceInviteUrl(offerCode: string, baseHref?: string): string {
  const base = (
    baseHref ?? (typeof window !== 'undefined' ? window.location.href : 'http://127.0.0.1:5173/')
  ).split('#')[0];
  const key =
    offerCode.startsWith(SKYMATCH_OFFER_PREFIX) || offerCode.startsWith(SKYMATCH_ANSWER_PREFIX)
      ? 'match'
      : 'race';
  return `${base}#${key}=${offerCode}`;
}

export function extractRaceInviteFromHash(hash: string): RaceInviteHashTarget | null {
  if (!hash) return null;
  const mCode = hash.match(
    /(?:^|[#&])(?:match|race)=((?:SKM1:|SKMA1:|BSCR1:|BSCA1:)[A-Za-z0-9_-]+)/,
  );
  if (mCode) return { kind: 'code', value: mCode[1] };

  const mAt = hash.match(/(?:^|[#&])(?:match|race)=(at:\/\/[^\s&#]+)/);
  if (mAt) {
    try {
      return { kind: 'aturi', value: decodeURIComponent(mAt[1]) };
    } catch {
      return { kind: 'aturi', value: mAt[1] };
    }
  }
  const mEncAt = hash.match(/(?:^|[#&])(?:match|race)=(at%3A%2F%2F[^\s&#]+)/i);
  if (mEncAt) {
    try {
      return { kind: 'aturi', value: decodeURIComponent(mEncAt[1]) };
    } catch {
      return null;
    }
  }
  return null;
}
