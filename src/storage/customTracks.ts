import { registerDynamicTrack, unregisterDynamicTrack } from '../sim/ghostVerifier';
import { TrackSpline } from '../sim/spline';
import { trackHasStuntFeatures } from '../sim/stuntFeatures';
import type {
  BoostPadFeature,
  ChasmGapFeature,
  DrawbridgeFeature,
  KickerRampFeature,
  SmashGateFeature,
  SplitDividerFeature,
  TrackControlPoint,
  TrackDefinition,
  TrackHazardFeature,
  TrackStuntFeatures,
  TrackSurfaceKind,
  TrackSurfaceZone,
  TrackThemeId,
  TunnelFeature,
} from '../sim/types';
import {
  crc32,
  deflateRaw,
  fromBase64Url,
  inflateRawBounded,
  toBase64Url,
} from '../sim/codecUtils';

export const ATPROTO_TRACK_NSID = 'com.mike10010100.blueskycircuit.track';
export const TRACK_CODE_PREFIX = 'BSCT1:';
export const CUSTOM_TRACK_CUP_ID = 'custom-forge';

const LOCAL_CUSTOM_TRACKS_KEY = 'bsc_custom_tracks_v1';
const MAX_LOCAL_CUSTOM_TRACKS = 64;
const MAX_TRACK_CODE_LEN = 12_000;
const MAX_DECOMPRESSED_TRACK_BYTES = 24_000;

const VALID_THEMES = new Set<TrackThemeId>([
  'coastal',
  'alpine',
  'neotokyo',
  'europe',
  'americana',
  'outback',
  'frost',
  'fantasy',
]);
const VALID_SURFACES = new Set<TrackSurfaceKind>(['asphalt', 'gravel', 'ice', 'mixed']);

export interface CustomTrackDraft {
  name: string;
  location: string;
  tagline?: string;
  theme: TrackThemeId;
  surface: TrackSurfaceKind;
  surfaceZones?: TrackSurfaceZone[];
  laps: number;
  defaultWidth?: number;
  wallOffset?: number;
  seed?: number;
  controlPoints: TrackControlPoint[];
  stuntFeatures?: TrackStuntFeatures;
  authorHandle?: string;
  authorDid?: string;
  atUri?: string;
  createdAt?: string;
}

export interface CustomTrackValidationResult {
  ok: boolean;
  reason?: string;
  issues: string[];
  track?: TrackDefinition;
  lengthMeters?: number;
  elevationGainMeters?: number;
}

export interface TrackTemplateDef {
  id: string;
  label: string;
  summary: string;
  draft: CustomTrackDraft;
}

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function round1(v: number): number {
  return Math.round(v * 10) / 10;
}

function round3(v: number): number {
  return Math.round(v * 1000) / 1000;
}

function cleanText(raw: unknown, maxLen: number, fallback: string): string {
  const str = typeof raw === 'string' ? raw : typeof raw === 'number' ? String(raw) : '';
  const cleaned = str
    .replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069<>]/g, '')
    .trim()
    .slice(0, maxLen);
  return cleaned || fallback;
}

async function compressRaw(input: Uint8Array): Promise<{ bytes: Uint8Array; compressed: boolean }> {
  return deflateRaw(input, true);
}

async function decompressRaw(input: Uint8Array, maxBytes: number): Promise<Uint8Array> {
  return inflateRawBounded(input, maxBytes, 'Decompressed track payload exceeded safety cap');
}

function sanitizeControlPoints(raw: unknown): TrackControlPoint[] | null {
  if (!Array.isArray(raw) || raw.length < 6 || raw.length > 28) return null;
  const out: TrackControlPoint[] = [];
  let loopCount = 0;
  for (const item of raw) {
    if (!item || typeof item !== 'object') return null;
    const p = item as Record<string, unknown>;
    const x = typeof p.x === 'number' && Number.isFinite(p.x) ? p.x : NaN;
    const y = typeof p.y === 'number' && Number.isFinite(p.y) ? p.y : NaN;
    const z = typeof p.z === 'number' && Number.isFinite(p.z) ? p.z : NaN;
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return null;
    if (Math.abs(x) > 1800 || Math.abs(z) > 1800 || y < -15 || y > 220) return null;
    const width =
      typeof p.width === 'number' && Number.isFinite(p.width) ? round1(clamp(p.width, 16, 38)) : 22;
    const bank =
      typeof p.bank === 'number' && Number.isFinite(p.bank) ? round1(clamp(p.bank, -78, 78)) : 0;
    let loopRadius: number | undefined;
    if (typeof p.loopRadius === 'number' && Number.isFinite(p.loopRadius) && p.loopRadius > 0) {
      loopCount++;
      if (loopCount > 2) return null;
      loopRadius = round1(clamp(p.loopRadius, 22, 36));
    }
    out.push({
      x: round1(x),
      y: round1(y),
      z: round1(z),
      width,
      bank,
      ...(loopRadius ? { loopRadius } : {}),
    });
  }
  return out;
}

const VALID_SPLIT_DIVIDER_STYLES = new Set(['concrete', 'neon-island', 'canyon-rock', 'ice-ridge']);
const VALID_TUNNEL_STYLES = new Set([
  'neon-cyber',
  'underwater-glass',
  'alpine-bore',
  'crystal-cavern',
]);
const VALID_SMASH_GATE_STYLES = new Set(['foam-chevron', 'neon-glass', 'rally-crates']);

function asFiniteFracRange(
  item: unknown,
): (Record<string, unknown> & { startFrac: number; endFrac: number }) | null {
  if (!item || typeof item !== 'object') return null;
  const o = item as Record<string, unknown>;
  if (typeof o.startFrac !== 'number' || typeof o.endFrac !== 'number') return null;
  if (!Number.isFinite(o.startFrac) || !Number.isFinite(o.endFrac)) return null;
  return o as Record<string, unknown> & { startFrac: number; endFrac: number };
}

function sanitizeBoostPads(raw: unknown): BoostPadFeature[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const arr: BoostPadFeature[] = [];
  for (const item of raw.slice(0, 10)) {
    const o = asFiniteFracRange(item);
    if (!o) continue;
    arr.push({
      startFrac: round3(clamp(o.startFrac, 0.01, 0.98)),
      endFrac: round3(clamp(o.endFrac, 0.02, 0.99)),
      dCenter: round1(clamp(Number(o.dCenter) || 0, -14, 14)),
      halfWidth: round1(clamp(Number(o.halfWidth) || 5.5, 2.5, 11)),
      boostSpeed: round1(clamp(Number(o.boostSpeed) || 17, 10, 22)),
      duration: round3(clamp(Number(o.duration) || 1.5, 0.6, 2.5)),
    });
  }
  return arr.length > 0 ? arr : undefined;
}

function sanitizeKickerRamps(raw: unknown): KickerRampFeature[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const arr: KickerRampFeature[] = [];
  for (const item of raw.slice(0, 8)) {
    const o = asFiniteFracRange(item);
    if (!o) continue;
    arr.push({
      startFrac: round3(clamp(o.startFrac, 0.01, 0.98)),
      endFrac: round3(clamp(o.endFrac, 0.02, 0.99)),
      dCenter: round1(clamp(Number(o.dCenter) || 0, -12, 12)),
      halfWidth: round1(clamp(Number(o.halfWidth) || 8.5, 3, 12)),
      height: round1(clamp(Number(o.height) || 3.2, 1.5, 5.2)),
      launchVy: round1(clamp(Number(o.launchVy) || 14.5, 8, 18)),
      ...(o.isShortcut ? { isShortcut: true } : {}),
    });
  }
  return arr.length > 0 ? arr : undefined;
}

function sanitizeChasmGaps(raw: unknown): ChasmGapFeature[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const arr: ChasmGapFeature[] = [];
  for (const item of raw.slice(0, 4)) {
    const o = asFiniteFracRange(item);
    if (!o) continue;
    const bypassSide =
      o.bypassSide === 'left' || o.bypassSide === 'right' ? o.bypassSide : undefined;
    arr.push({
      startFrac: round3(clamp(o.startFrac, 0.02, 0.96)),
      endFrac: round3(clamp(o.endFrac, 0.03, 0.98)),
      ...(bypassSide
        ? { bypassSide, bypassWidth: round1(clamp(Number(o.bypassWidth) || 5.4, 4.2, 8)) }
        : {}),
      dropDepth: round1(clamp(Number(o.dropDepth) || 2.8, 2.0, 5.0)),
    });
  }
  return arr.length > 0 ? arr : undefined;
}

function sanitizeSplitDividers(raw: unknown): SplitDividerFeature[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const arr: SplitDividerFeature[] = [];
  for (const item of raw.slice(0, 4)) {
    const o = asFiniteFracRange(item);
    if (!o) continue;
    const style = (
      typeof o.style === 'string' && VALID_SPLIT_DIVIDER_STYLES.has(o.style) ? o.style : 'concrete'
    ) as SplitDividerFeature['style'];
    arr.push({
      startFrac: round3(clamp(o.startFrac, 0.03, 0.95)),
      endFrac: round3(clamp(o.endFrac, 0.05, 0.98)),
      dCenter: round1(clamp(Number(o.dCenter) || 0, -6, 6)),
      halfWidth: round1(clamp(Number(o.halfWidth) || 3.2, 1.8, 5.0)),
      style,
    });
  }
  return arr.length > 0 ? arr : undefined;
}

function sanitizeTunnels(raw: unknown): TunnelFeature[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const arr: TunnelFeature[] = [];
  for (const item of raw.slice(0, 4)) {
    const o = asFiniteFracRange(item);
    if (!o) continue;
    const style = (
      typeof o.style === 'string' && VALID_TUNNEL_STYLES.has(o.style) ? o.style : 'neon-cyber'
    ) as TunnelFeature['style'];
    arr.push({
      startFrac: round3(clamp(o.startFrac, 0.02, 0.95)),
      endFrac: round3(clamp(o.endFrac, 0.04, 0.98)),
      style,
      height: round1(clamp(Number(o.height) || 11.5, 9, 16)),
    });
  }
  return arr.length > 0 ? arr : undefined;
}

function sanitizeDrawbridges(raw: unknown): DrawbridgeFeature[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const arr: DrawbridgeFeature[] = [];
  for (const item of raw.slice(0, 4)) {
    const o = asFiniteFracRange(item);
    if (!o) continue;
    const bypassSide =
      o.bypassSide === 'left' || o.bypassSide === 'right' ? o.bypassSide : undefined;
    arr.push({
      startFrac: round3(clamp(o.startFrac, 0.02, 0.95)),
      endFrac: round3(clamp(o.endFrac, 0.04, 0.98)),
      cycleSec: round1(clamp(Number(o.cycleSec) || 12, 6, 22)),
      phaseSec: round1(
        clamp(
          typeof o.phaseSec === 'number' && Number.isFinite(o.phaseSec) ? o.phaseSec : 1.5,
          0,
          22,
        ),
      ),
      maxAngleDeg: round1(clamp(Number(o.maxAngleDeg) || 30, 16, 36)),
      ...(bypassSide
        ? { bypassSide, bypassWidth: round1(clamp(Number(o.bypassWidth) || 5.8, 4.5, 8)) }
        : {}),
    });
  }
  return arr.length > 0 ? arr : undefined;
}

function sanitizeSmashGates(raw: unknown): SmashGateFeature[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const arr: SmashGateFeature[] = [];
  for (const item of raw.slice(0, 12)) {
    if (!item || typeof item !== 'object') continue;
    const o = item as Record<string, unknown>;
    if (typeof o.sFrac !== 'number' || !Number.isFinite(o.sFrac)) continue;
    const style = (
      typeof o.style === 'string' && VALID_SMASH_GATE_STYLES.has(o.style) ? o.style : 'foam-chevron'
    ) as SmashGateFeature['style'];
    arr.push({
      sFrac: round3(clamp(o.sFrac, 0.02, 0.98)),
      dCenter: round1(clamp(Number(o.dCenter) || 0, -14, 14)),
      halfWidth: round1(clamp(Number(o.halfWidth) || 5.0, 2.5, 10)),
      style,
      boostBonus: round3(
        clamp(
          typeof o.boostBonus === 'number' && Number.isFinite(o.boostBonus) ? o.boostBonus : 0.5,
          0,
          1.0,
        ),
      ),
    });
  }
  return arr.length > 0 ? arr : undefined;
}

function sanitizeHazardItem(item: unknown): TrackHazardFeature | null {
  if (!item || typeof item !== 'object') return null;
  const o = item as Record<string, unknown>;
  if (
    o.kind === 'puddle' &&
    typeof o.startFrac === 'number' &&
    Number.isFinite(o.startFrac) &&
    typeof o.endFrac === 'number' &&
    Number.isFinite(o.endFrac)
  ) {
    return {
      kind: 'puddle',
      startFrac: round3(clamp(o.startFrac, 0.02, 0.96)),
      endFrac: round3(clamp(o.endFrac, 0.03, 0.98)),
      dCenter: round1(clamp(Number(o.dCenter) || 0, -12, 12)),
      halfWidth: round1(clamp(Number(o.halfWidth) || 4.8, 2.5, 9)),
    };
  }
  if (
    o.kind === 'crosswind' &&
    typeof o.startFrac === 'number' &&
    Number.isFinite(o.startFrac) &&
    typeof o.endFrac === 'number' &&
    Number.isFinite(o.endFrac)
  ) {
    return {
      kind: 'crosswind',
      startFrac: round3(clamp(o.startFrac, 0.02, 0.96)),
      endFrac: round3(clamp(o.endFrac, 0.04, 0.98)),
      strength: round1(clamp(Number(o.strength) || 9.5, -14, 14)),
      cycleSec: round1(clamp(Number(o.cycleSec) || 5.0, 2.5, 14)),
      phaseSec: round1(clamp(Number(o.phaseSec) || 0, 0, 14)),
    };
  }
  if (o.kind === 'sweeper' && typeof o.sFrac === 'number' && Number.isFinite(o.sFrac)) {
    const style = o.style === 'crane' || o.style === 'drone' ? o.style : 'laser';
    return {
      kind: 'sweeper',
      sFrac: round3(clamp(o.sFrac, 0.03, 0.97)),
      sweepHalfSpan: round1(clamp(Number(o.sweepHalfSpan) || 6.5, 2.5, 12)),
      barHalfWidth: round1(clamp(Number(o.barHalfWidth) || 2.2, 1.2, 4.0)),
      cycleSec: round1(clamp(Number(o.cycleSec) || 4.5, 2.4, 10)),
      phaseSec: round1(clamp(Number(o.phaseSec) || 0, 0, 10)),
      style,
    };
  }
  return null;
}

function sanitizeHazards(raw: unknown): TrackHazardFeature[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const arr: TrackHazardFeature[] = [];
  for (const item of raw.slice(0, 12)) {
    const hazard = sanitizeHazardItem(item);
    if (hazard) arr.push(hazard);
  }
  return arr.length > 0 ? arr : undefined;
}

function sanitizeStuntFeatures(raw: unknown): TrackStuntFeatures {
  const out: TrackStuntFeatures = {};
  if (!raw || typeof raw !== 'object') return out;
  const f = raw as Record<string, unknown>;

  const boostPads = sanitizeBoostPads(f.boostPads);
  if (boostPads) out.boostPads = boostPads;

  const ramps = sanitizeKickerRamps(f.ramps);
  if (ramps) out.ramps = ramps;

  const gaps = sanitizeChasmGaps(f.gaps);
  if (gaps) out.gaps = gaps;

  const splitDividers = sanitizeSplitDividers(f.splitDividers);
  if (splitDividers) out.splitDividers = splitDividers;

  const tunnels = sanitizeTunnels(f.tunnels);
  if (tunnels) out.tunnels = tunnels;

  const drawbridges = sanitizeDrawbridges(f.drawbridges);
  if (drawbridges) out.drawbridges = drawbridges;

  const smashGates = sanitizeSmashGates(f.smashGates);
  if (smashGates) out.smashGates = smashGates;

  const hazards = sanitizeHazards(f.hazards);
  if (hazards) out.hazards = hazards;

  return out;
}

/**
 * Compute deterministic content-addressed ID (`ct-<8hex>`) from canonical geometry + stunt features
 * so everyone loading the same track via `#track=BSCT1:...` or `#track=at://...` competes on the SAME leaderboard!
 */
export function computeCustomTrackId(
  controlPoints: TrackControlPoint[],
  surface: TrackSurfaceKind,
  stuntFeatures: TrackStuntFeatures | undefined,
  surfaceZones?: TrackSurfaceZone[],
): string {
  const canonical = JSON.stringify({
    cp: controlPoints,
    su: surface,
    sz: surfaceZones ?? [],
    sf: stuntFeatures ?? {},
  });
  const hash = crc32(new TextEncoder().encode(canonical)).toString(16).padStart(8, '0');
  return `ct-${hash}`;
}

function sanitizeSurfaceZones(
  raw: unknown,
  surface: TrackSurfaceKind,
  theme: TrackThemeId,
): TrackSurfaceZone[] | undefined {
  if (surface !== 'mixed') return undefined;
  if (!Array.isArray(raw)) {
    return [{ startFrac: 0.35, endFrac: 0.65, surface: theme === 'frost' ? 'ice' : 'gravel' }];
  }
  const zOut: TrackSurfaceZone[] = [];
  for (const item of raw.slice(0, 2)) {
    if (!item || typeof item !== 'object') continue;
    const zo = item as Record<string, unknown>;
    if (
      typeof zo.startFrac !== 'number' ||
      !Number.isFinite(zo.startFrac) ||
      typeof zo.endFrac !== 'number' ||
      !Number.isFinite(zo.endFrac)
    ) {
      continue;
    }
    const sKind = zo.surface === 'gravel' || zo.surface === 'ice' ? zo.surface : 'asphalt';
    zOut.push({
      startFrac: round3(clamp(zo.startFrac, 0, 0.99)),
      endFrac: round3(clamp(zo.endFrac, 0.01, 1)),
      surface: sKind,
    });
  }
  return zOut.length > 0 ? zOut : undefined;
}

function extractTrackAuthorMeta(v: Record<string, unknown>): {
  authorHandle?: string;
  authorDid?: string;
  atUri?: string;
  createdAt: string;
} {
  const authorHandle =
    typeof v.authorHandle === 'string' ? cleanText(v.authorHandle, 48, '') : undefined;
  const authorDid =
    typeof v.authorDid === 'string' && /^did:[a-z]+:[A-Za-z0-9._:%-]+$/.test(v.authorDid.trim())
      ? v.authorDid.trim()
      : undefined;
  const trimmedAtUri = typeof v.atUri === 'string' ? v.atUri.trim() : '';
  const atUri =
    trimmedAtUri.startsWith('at://') && trimmedAtUri.length < 240 ? trimmedAtUri : undefined;
  const createdAt =
    typeof v.createdAt === 'string' && !Number.isNaN(Date.parse(v.createdAt))
      ? v.createdAt
      : new Date().toISOString();
  return { authorHandle, authorDid, atUri, createdAt };
}

function buildAutoTrackTagline(
  controlPoints: TrackControlPoint[],
  stuntFeatures: TrackStuntFeatures,
  authorHandle?: string,
): string {
  const featureSummary: string[] = [];
  if (controlPoints.some((p) => (p.loopRadius ?? 0) > 0)) featureSummary.push('360° Loop');
  if (stuntFeatures.drawbridges?.length) featureSummary.push('Drawbridge');
  if (stuntFeatures.gaps?.length) featureSummary.push('Chasm Leap');
  if (stuntFeatures.tunnels?.length) featureSummary.push('Tunnel');
  if (stuntFeatures.splitDividers?.length) featureSummary.push('Split Route');
  if (stuntFeatures.boostPads?.length)
    featureSummary.push(`${stuntFeatures.boostPads.length}× Boost`);
  const bySuffix = authorHandle ? ` by @${authorHandle}` : '';
  return featureSummary.length > 0
    ? `Forged ${featureSummary.join(' · ')}${bySuffix}`
    : `Custom forged circuit${bySuffix}`;
}

function sampleSplineElevationAndPace(spline: TrackSpline): {
  elevationGainMeters: number;
  avgAiSpeed: number;
} {
  let minY = Infinity;
  let maxY = -Infinity;
  let avgAiSpeed = 0;
  for (let i = 0; i < spline.sampleCount; i++) {
    const y = spline.samples[i].pos.y;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
    avgAiSpeed += spline.aiTargetSpeed[i];
  }
  avgAiSpeed /= Math.max(1, spline.sampleCount);
  return {
    elevationGainMeters: Math.max(0, Math.round(maxY - minY)),
    avgAiSpeed,
  };
}

function computeCalibratedParTimes(
  totalLength: number,
  avgAiSpeed: number,
  surface: TrackSurfaceKind,
  stuntFeatures: TrackStuntFeatures,
): TrackDefinition['parTimesMs'] {
  const padBonusSpeed = Math.min(8, (stuntFeatures.boostPads?.length ?? 0) * 1.4);
  const surfScale = surface === 'gravel' ? 0.9 : surface === 'ice' ? 0.88 : 1.0;
  const estPaceMs = Math.round(
    (totalLength / clamp((avgAiSpeed * 0.86 + padBonusSpeed) * surfScale, 52, 92)) * 1000,
  );
  const goldMs = Math.max(14_000, estPaceMs);
  return {
    gold: goldMs,
    silver: Math.round(goldMs * 1.11),
    bronze: Math.round(goldMs * 1.24),
  };
}

/**
 * Strictly validate, sanitize, auto-calibrate par times, and build a race-ready `TrackDefinition`
 * from an editor draft, imported `BSCT1:` share code, or untrusted public Bluesky PDS record!
 */
export function validateAndBuildCustomTrack(raw: unknown): CustomTrackValidationResult {
  if (!raw || typeof raw !== 'object') {
    return { ok: false, reason: 'INVALID_OBJECT', issues: ['Track data must be a valid object'] };
  }
  const v = raw as Record<string, unknown>;
  const controlPoints = sanitizeControlPoints(v.controlPoints);
  if (!controlPoints) {
    return {
      ok: false,
      reason: 'INVALID_CONTROL_POINTS',
      issues: ['Need 6..28 valid control points within bounds (max 2 loops)'],
    };
  }

  const theme: TrackThemeId =
    typeof v.theme === 'string' && VALID_THEMES.has(v.theme as TrackThemeId)
      ? (v.theme as TrackThemeId)
      : 'fantasy';
  const surface: TrackSurfaceKind =
    typeof v.surface === 'string' && VALID_SURFACES.has(v.surface as TrackSurfaceKind)
      ? (v.surface as TrackSurfaceKind)
      : 'asphalt';
  const laps = Math.round(clamp(Number(v.laps) || 3, 1, 5));
  const defaultWidth = round1(clamp(Number(v.defaultWidth) || 22, 17, 30));
  const wallOffset = round1(clamp(Number(v.wallOffset) || 4.8, 3.2, 6.5));
  const stuntFeatures = sanitizeStuntFeatures(v.stuntFeatures);
  const surfaceZones = sanitizeSurfaceZones(v.surfaceZones, surface, theme);

  const name = cleanText(v.name, 36, 'CUSTOM CIRCUIT').toUpperCase();
  const location = cleanText(v.location, 32, 'TRACK FORGE').toUpperCase();
  const { authorHandle, authorDid, atUri, createdAt } = extractTrackAuthorMeta(v);

  const id = computeCustomTrackId(controlPoints, surface, stuntFeatures, surfaceZones);
  const seed =
    typeof v.seed === 'number' && Number.isFinite(v.seed)
      ? Math.abs(Math.round(v.seed)) % 1_000_000 || 9001
      : parseInt(id.slice(3), 16) % 1_000_000;

  const autoTagline = buildAutoTrackTagline(controlPoints, stuntFeatures, authorHandle);
  const tagline = cleanText(v.tagline, 110, autoTagline);

  const prelimTrack: TrackDefinition = {
    id,
    name,
    cupId: CUSTOM_TRACK_CUP_ID,
    cup: 'TRACK FORGE',
    location,
    tagline,
    theme,
    surface,
    ...(surfaceZones ? { surfaceZones } : {}),
    isStunt: false,
    isCustom: true,
    stuntFeatures,
    ...(authorHandle ? { authorHandle } : {}),
    ...(authorDid ? { authorDid } : {}),
    ...(atUri ? { atUri } : {}),
    createdAt,
    laps,
    defaultWidth,
    vergeWidth: theme === 'neotokyo' ? 2.6 : 4.2,
    wallOffset,
    parTimesMs: { gold: 30_000, silver: 33_500, bronze: 37_500 },
    seed,
    controlPoints,
  };
  prelimTrack.isStunt = trackHasStuntFeatures(prelimTrack);

  let spline: TrackSpline;
  try {
    spline = new TrackSpline(prelimTrack);
  } catch (err) {
    return {
      ok: false,
      reason: 'SPLINE_BUILD_FAILED',
      issues: [err instanceof Error ? err.message : 'Failed building spline'],
    };
  }

  const issues: string[] = [];
  if (spline.totalLength < 900) {
    issues.push(`Track too short (${Math.round(spline.totalLength)}m < 900m minimum)`);
  }
  if (spline.totalLength > 6000) {
    issues.push(`Track too long (${Math.round(spline.totalLength)}m > 6000m maximum)`);
  }
  // Guard length cap before O(N^2) pairwise geometry validation so oversized tracks cannot DoS the tab
  if (issues.length === 0) {
    const geom = spline.validateGeometry(8.0);
    issues.push(...geom.issues);
  }

  const { elevationGainMeters, avgAiSpeed } = sampleSplineElevationAndPace(spline);

  if (issues.length > 0) {
    return {
      ok: false,
      reason: 'GEOMETRY_INVALID',
      issues,
      lengthMeters: Math.round(spline.totalLength),
      elevationGainMeters,
    };
  }

  // Auto-calibrate realistic Gold / Silver / Bronze par times at canonical 200CC pace
  prelimTrack.parTimesMs = computeCalibratedParTimes(
    spline.totalLength,
    avgAiSpeed,
    surface,
    stuntFeatures,
  );

  return {
    ok: true,
    issues: [],
    track: prelimTrack,
    lengthMeters: Math.round(spline.totalLength),
    elevationGainMeters,
  };
}

/**
 * Compact zero-login compressed share code (`BSCT1:...`) with CRC32 integrity protection.
 */
export async function encodeTrackCode(track: TrackDefinition): Promise<string> {
  const payloadObj: Record<string, unknown> = {
    v: 1,
    n: track.name,
    lo: track.location,
    tg: track.tagline,
    th: track.theme,
    su: track.surface,
    ...(track.surfaceZones?.length ? { sz: track.surfaceZones } : {}),
    la: track.laps,
    dw: track.defaultWidth,
    wo: track.wallOffset,
    sd: track.seed,
    ...(track.authorHandle ? { ah: track.authorHandle } : {}),
    cp: track.controlPoints,
    ...(track.stuntFeatures ? { sf: track.stuntFeatures } : {}),
  };
  const jsonBytes = new TextEncoder().encode(JSON.stringify(payloadObj));
  const { bytes, compressed } = await compressRaw(jsonBytes);

  // Wire format: [1B flags (bit0=compressed)] [payload...] [4B CRC32 LE]
  const body = new Uint8Array(1 + bytes.byteLength + 4);
  body[0] = compressed ? 1 : 0;
  body.set(bytes, 1);
  const checksum = crc32(body.subarray(0, 1 + bytes.byteLength));
  const dv = new DataView(body.buffer, body.byteOffset, body.byteLength);
  dv.setUint32(1 + bytes.byteLength, checksum, true);

  return `${TRACK_CODE_PREFIX}${toBase64Url(body)}`;
}

export async function decodeTrackCode(rawCode: string): Promise<TrackDefinition> {
  const trimmed = rawCode.trim();
  if (!trimmed.startsWith(TRACK_CODE_PREFIX)) {
    throw new Error(`Track code must start with "${TRACK_CODE_PREFIX}"`);
  }
  if (trimmed.length > MAX_TRACK_CODE_LEN) {
    throw new Error('Track code exceeds maximum safety length');
  }
  const bytes = fromBase64Url(trimmed.slice(TRACK_CODE_PREFIX.length));
  if (bytes.byteLength < 8) {
    throw new Error('Track code is truncated');
  }
  const bodyLen = bytes.byteLength - 4;
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const expectedCrc = dv.getUint32(bodyLen, true);
  const actualCrc = crc32(bytes.subarray(0, bodyLen));
  if (expectedCrc !== actualCrc) {
    throw new Error('Track code checksum mismatch (corrupted or tampered)');
  }

  const compressed = (bytes[0] & 1) !== 0;
  const payloadBytes = bytes.subarray(1, bodyLen);
  const jsonBytes = compressed
    ? await decompressRaw(payloadBytes, MAX_DECOMPRESSED_TRACK_BYTES)
    : payloadBytes;
  if (jsonBytes.byteLength > MAX_DECOMPRESSED_TRACK_BYTES) {
    throw new Error('Track payload exceeds maximum byte cap');
  }

  const parsed = JSON.parse(new TextDecoder().decode(jsonBytes)) as Record<string, unknown>;
  if (parsed.v !== 1) {
    throw new Error(`Unsupported track code version: ${String(parsed.v)}`);
  }

  const res = validateAndBuildCustomTrack({
    name: parsed.n,
    location: parsed.lo,
    tagline: parsed.tg,
    theme: parsed.th,
    surface: parsed.su,
    surfaceZones: parsed.sz,
    laps: parsed.la,
    defaultWidth: parsed.dw,
    wallOffset: parsed.wo,
    seed: parsed.sd,
    authorHandle: parsed.ah,
    controlPoints: parsed.cp,
    stuntFeatures: parsed.sf,
  });
  if (!res.ok || !res.track) {
    throw new Error(`Invalid forged track: ${res.issues[0] ?? res.reason}`);
  }
  res.track.shareCode = trimmed;
  return res.track;
}

export type TrackHashTarget = { kind: 'code'; value: string } | { kind: 'aturi'; value: string };

/**
 * Parse `#track=BSCT1:...` or `#track=at://did/com.mike10010100.blueskycircuit.track/rkey` from URL hash or paste input.
 */
export function extractTrackTargetFromInput(raw: string): TrackHashTarget | null {
  let clean = raw.trim();
  if (!clean) return null;
  const hashIdx = clean.indexOf('#');
  if (hashIdx >= 0) {
    clean = clean.slice(hashIdx + 1);
  }
  if (clean.startsWith('track=')) {
    clean = clean.slice(6);
  } else {
    const m = clean.match(/(?:^|&)track=([^&]+)/);
    if (m) clean = m[1];
  }
  try {
    clean = decodeURIComponent(clean).trim();
  } catch {
    // keep raw
  }
  if (clean.startsWith(TRACK_CODE_PREFIX)) {
    return { kind: 'code', value: clean };
  }
  if (clean.startsWith('at://') && clean.includes(`/${ATPROTO_TRACK_NSID}/`)) {
    return { kind: 'aturi', value: clean };
  }
  return null;
}

export function extractTrackTargetFromHash(hash: string): TrackHashTarget | null {
  if (!hash || !hash.includes('track=')) return null;
  return extractTrackTargetFromInput(hash);
}

export function buildTrackShareUrl(targetValue: string, originHref?: string): string {
  const base = (
    originHref ??
    (typeof window !== 'undefined' ? window.location.href : 'https://circuit.mike10010100.com/')
  ).split('#')[0];
  return `${base}#track=${encodeURIComponent(targetValue)}`;
}

// ==================== PERSISTENT LOCAL CUSTOM TRACK STORE ====================

let cachedCustomTracks: TrackDefinition[] | null = null;

export function loadSavedCustomTracks(): TrackDefinition[] {
  if (cachedCustomTracks) return cachedCustomTracks;
  const loaded: TrackDefinition[] = [];
  try {
    if (typeof localStorage !== 'undefined') {
      const raw = localStorage.getItem(LOCAL_CUSTOM_TRACKS_KEY);
      if (raw) {
        const arr = JSON.parse(raw);
        if (Array.isArray(arr)) {
          for (const item of arr.slice(0, MAX_LOCAL_CUSTOM_TRACKS)) {
            const res = validateAndBuildCustomTrack(item);
            if (res.ok && res.track) {
              if (typeof (item as Record<string, unknown>).shareCode === 'string') {
                res.track.shareCode = (item as Record<string, unknown>).shareCode as string;
              }
              registerDynamicTrack(res.track);
              loaded.push(res.track);
            }
          }
        }
      }
    }
  } catch {
    // ignore storage errors
  }
  cachedCustomTracks = loaded;
  return loaded;
}

function persistCustomTracks(list: TrackDefinition[]): void {
  cachedCustomTracks = list.slice(0, MAX_LOCAL_CUSTOM_TRACKS);
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(LOCAL_CUSTOM_TRACKS_KEY, JSON.stringify(cachedCustomTracks));
    }
  } catch {
    // ignore quota errors
  }
}

export function upsertCustomTrack(track: TrackDefinition): TrackDefinition[] {
  registerDynamicTrack(track);
  const current = [...loadSavedCustomTracks()];
  const idx = current.findIndex(
    (t) => t.id === track.id || (track.atUri && t.atUri === track.atUri),
  );
  if (idx >= 0) {
    current[idx] = { ...current[idx], ...track };
  } else {
    current.unshift(track);
  }
  persistCustomTracks(current);
  return loadSavedCustomTracks();
}

export function removeCustomTrack(trackId: string): TrackDefinition[] {
  unregisterDynamicTrack(trackId);
  const next = loadSavedCustomTracks().filter((t) => t.id !== trackId);
  persistCustomTracks(next);
  return loadSavedCustomTracks();
}

// ==================== 6 READY-TO-REMIX TRACK FORGE STARTER TEMPLATES ====================

export const TRACK_FORGE_TEMPLATES: TrackTemplateDef[] = [
  {
    id: 'sky-loop-ring',
    label: '🌀 SKY-LOOP RING',
    summary: 'Fast coastal straight launching straight into a 360° vertical sky-loop + boost pads',
    draft: {
      name: 'MY SKY-LOOP RING',
      location: 'FORGE ARENA',
      theme: 'coastal',
      surface: 'asphalt',
      laps: 3,
      controlPoints: [
        { x: 0, y: 0, z: 120, width: 22, bank: 0 },
        { x: 0, y: 0, z: -120, width: 22, bank: 0 },
        { x: 0, y: 2, z: -280, width: 20, bank: 0, loopRadius: 27 },
        { x: 30, y: 2, z: -280, width: 20, bank: 0 },
        { x: 30, y: 4, z: -420, width: 22, bank: 0 },
        { x: 185, y: 18, z: -500, width: 23, bank: -30 },
        { x: 345, y: 20, z: -380, width: 23, bank: -32 },
        { x: 365, y: 12, z: -80, width: 24, bank: -14 },
        { x: 345, y: 14, z: 215, width: 23, bank: -28 },
        { x: 165, y: 8, z: 315, width: 22, bank: -26 },
        { x: 20, y: 0, z: 240, width: 22, bank: -10 },
      ],
      stuntFeatures: {
        boostPads: [
          {
            startFrac: 0.08,
            endFrac: 0.115,
            dCenter: 0,
            halfWidth: 6.5,
            boostSpeed: 17.5,
            duration: 1.7,
          },
          {
            startFrac: 0.58,
            endFrac: 0.615,
            dCenter: 0,
            halfWidth: 6.0,
            boostSpeed: 16.5,
            duration: 1.5,
          },
        ],
        ramps: [
          {
            startFrac: 0.62,
            endFrac: 0.65,
            dCenter: 0,
            halfWidth: 8.5,
            height: 3.0,
            launchVy: 13.5,
          },
        ],
      },
    },
  },
  {
    id: 'drawbridge-bay',
    label: '🌉 NEON DRAWBRIDGE',
    summary:
      'Midnight Neo-Tokyo expressway with a timed hydraulic drawbridge, neon tunnel & smash glass',
    draft: {
      name: 'MIDNIGHT BRIDGE',
      location: 'CYBER BAY',
      theme: 'neotokyo',
      surface: 'asphalt',
      laps: 3,
      controlPoints: [
        { x: 0, y: 4, z: 135, width: 23, bank: 0 },
        { x: 0, y: 6, z: -55, width: 24, bank: 0 },
        { x: 0, y: 8, z: -295, width: 24, bank: 0 },
        { x: 130, y: 16, z: -435, width: 22, bank: -26 },
        { x: 320, y: 18, z: -395, width: 22, bank: -28 },
        { x: 425, y: 10, z: -200, width: 24, bank: -12 },
        { x: 425, y: 8, z: 85, width: 34, bank: 0 },
        { x: 385, y: 12, z: 290, width: 24, bank: -26 },
        { x: 200, y: 10, z: 365, width: 23, bank: -24 },
        { x: 35, y: 4, z: 270, width: 23, bank: -14 },
      ],
      stuntFeatures: {
        boostPads: [
          {
            startFrac: 0.05,
            endFrac: 0.08,
            dCenter: -2,
            halfWidth: 6,
            boostSpeed: 16.5,
            duration: 1.5,
          },
          {
            startFrac: 0.57,
            endFrac: 0.605,
            dCenter: -9.5,
            halfWidth: 4.5,
            boostSpeed: 17.5,
            duration: 1.6,
          },
        ],
        drawbridges: [
          {
            startFrac: 0.085,
            endFrac: 0.13,
            cycleSec: 11.5,
            phaseSec: 1.5,
            maxAngleDeg: 30,
            bypassSide: 'right',
            bypassWidth: 6,
          },
        ],
        tunnels: [{ startFrac: 0.34, endFrac: 0.46, style: 'neon-cyber', height: 11.5 }],
        splitDividers: [
          { startFrac: 0.54, endFrac: 0.65, dCenter: 0, halfWidth: 3.4, style: 'neon-island' },
        ],
        smashGates: [
          { sFrac: 0.555, dCenter: -9.5, halfWidth: 5.0, style: 'neon-glass', boostBonus: 0.6 },
        ],
      },
    },
  },
  {
    id: 'canyon-chasm',
    label: '🏜️ CANYON CHASM',
    summary: 'Outback mixed-rally canyon with boost-fed chasm leap, gravel split & crosswinds',
    draft: {
      name: 'OUTBACK LEAP',
      location: 'RED MESA',
      theme: 'outback',
      surface: 'mixed',
      surfaceZones: [{ startFrac: 0.42, endFrac: 0.68, surface: 'gravel' }],
      laps: 3,
      controlPoints: [
        { x: 0, y: 10, z: 140, width: 23, bank: 0 },
        { x: 0, y: 14, z: -70, width: 23, bank: 0 },
        { x: 0, y: 18, z: -310, width: 23, bank: 0 },
        { x: 145, y: 24, z: -450, width: 23, bank: -30 },
        { x: 345, y: 30, z: -400, width: 23, bank: -32 },
        { x: 445, y: 20, z: -180, width: 34, bank: 0 },
        { x: 445, y: 18, z: 80, width: 34, bank: 0 },
        { x: 350, y: 28, z: 295, width: 23, bank: -24 },
        { x: 170, y: 22, z: 365, width: 23, bank: -24 },
        { x: 25, y: 10, z: 270, width: 23, bank: -12 },
      ],
      stuntFeatures: {
        boostPads: [
          {
            startFrac: 0.055,
            endFrac: 0.088,
            dCenter: 0,
            halfWidth: 8.5,
            boostSpeed: 18,
            duration: 1.7,
          },
          {
            startFrac: 0.51,
            endFrac: 0.545,
            dCenter: 9.5,
            halfWidth: 4.8,
            boostSpeed: 17,
            duration: 1.6,
          },
        ],
        ramps: [
          {
            startFrac: 0.09,
            endFrac: 0.12,
            dCenter: 0,
            halfWidth: 10,
            height: 3.4,
            launchVy: 15.2,
          },
        ],
        gaps: [
          { startFrac: 0.122, endFrac: 0.15, bypassSide: 'left', bypassWidth: 5.4, dropDepth: 2.8 },
        ],
        splitDividers: [
          { startFrac: 0.48, endFrac: 0.62, dCenter: 0, halfWidth: 3.5, style: 'canyon-rock' },
        ],
        smashGates: [
          { sFrac: 0.495, dCenter: 9.5, halfWidth: 5.2, style: 'rally-crates', boostBonus: 0.6 },
        ],
        hazards: [
          {
            kind: 'crosswind',
            startFrac: 0.68,
            endFrac: 0.8,
            strength: 10,
            cycleSec: 5.0,
            phaseSec: 0.5,
          },
        ],
      },
    },
  },
  {
    id: 'wallride-bowl',
    label: '⚡ 74° WALL-RIDE BOWL',
    summary:
      'Synthwave F-Zero half-pipe arena with 74° vertical banks, laser sweepers & turbo strips',
    draft: {
      name: 'HYPER HALF-PIPE',
      location: 'NEON ORBIT',
      theme: 'fantasy',
      surface: 'asphalt',
      laps: 3,
      controlPoints: [
        { x: 0, y: 12, z: 145, width: 24, bank: 0 },
        { x: 0, y: 12, z: -135, width: 24, bank: 0 },
        { x: 115, y: 22, z: -325, width: 24, bank: -62 },
        { x: 295, y: 28, z: -345, width: 24, bank: -74 },
        { x: 430, y: 18, z: -185, width: 24, bank: -54 },
        { x: 445, y: 14, z: 15, width: 24, bank: -14 },
        { x: 425, y: 20, z: 215, width: 24, bank: -58 },
        { x: 285, y: 28, z: 355, width: 24, bank: -74 },
        { x: 105, y: 20, z: 325, width: 24, bank: -56 },
      ],
      stuntFeatures: {
        boostPads: [
          {
            startFrac: 0.04,
            endFrac: 0.075,
            dCenter: 0,
            halfWidth: 7.5,
            boostSpeed: 18,
            duration: 1.7,
          },
          {
            startFrac: 0.48,
            endFrac: 0.515,
            dCenter: 0,
            halfWidth: 7.5,
            boostSpeed: 18,
            duration: 1.7,
          },
          {
            startFrac: 0.84,
            endFrac: 0.875,
            dCenter: 0,
            halfWidth: 7.5,
            boostSpeed: 18,
            duration: 1.7,
          },
        ],
        hazards: [
          {
            kind: 'sweeper',
            sFrac: 0.55,
            sweepHalfSpan: 7.0,
            barHalfWidth: 2.2,
            cycleSec: 4.5,
            phaseSec: 0.2,
            style: 'laser',
          },
        ],
      },
    },
  },
  {
    id: 'figure8-stunt',
    label: '∞ FIGURE-8 SKYBRIDGE',
    summary: 'Elevated 24m figure-8 crossover bridge over Start/Finish with twin boost sweepers',
    draft: {
      name: 'SKYBRIDGE EIGHT',
      location: 'ALPINE CROSSING',
      theme: 'alpine',
      surface: 'asphalt',
      laps: 3,
      controlPoints: [
        { x: 0, y: 0, z: 145, width: 21, bank: 0 },
        { x: 0, y: 0, z: -40, width: 21, bank: 0 },
        { x: 0, y: 6, z: -230, width: 21, bank: 0 },
        { x: 130, y: 20, z: -365, width: 21, bank: -26 },
        { x: 305, y: 30, z: -305, width: 21, bank: -28 },
        { x: 310, y: 24, z: -135, width: 21, bank: -22 },
        { x: 145, y: 24, z: -45, width: 21, bank: 0 },
        { x: 0, y: 24, z: -40, width: 21, bank: 0 },
        { x: -165, y: 24, z: -35, width: 21, bank: 0 },
        { x: -325, y: 16, z: 55, width: 21, bank: 24 },
        { x: -330, y: 26, z: 225, width: 21, bank: 28 },
        { x: -185, y: 10, z: 335, width: 21, bank: 22 },
        { x: -30, y: 0, z: 270, width: 21, bank: 12 },
      ],
      stuntFeatures: {
        boostPads: [
          {
            startFrac: 0.44,
            endFrac: 0.48,
            dCenter: 0,
            halfWidth: 6.5,
            boostSpeed: 17,
            duration: 1.5,
          },
        ],
        tunnels: [{ startFrac: 0.22, endFrac: 0.31, style: 'alpine-bore', height: 11.5 }],
      },
    },
  },
  {
    id: 'blank-oval',
    label: '✨ CLEAN SANDBOX RING',
    summary: 'Clean wide oval canvas ready for you to sculpt freely from scratch!',
    draft: {
      name: 'SANDBOX CIRCUIT',
      location: 'BLUE SKY LAB',
      theme: 'frost',
      surface: 'asphalt',
      laps: 3,
      controlPoints: [
        { x: 0, y: 0, z: 145, width: 23, bank: 0 },
        { x: 0, y: 0, z: -145, width: 23, bank: 0 },
        { x: 120, y: 6, z: -325, width: 23, bank: -24 },
        { x: 300, y: 10, z: -325, width: 23, bank: -26 },
        { x: 420, y: 6, z: -145, width: 23, bank: -20 },
        { x: 420, y: 4, z: 145, width: 23, bank: -20 },
        { x: 300, y: 10, z: 325, width: 23, bank: -26 },
        { x: 120, y: 6, z: 325, width: 23, bank: -24 },
      ],
      stuntFeatures: {},
    },
  },
];
