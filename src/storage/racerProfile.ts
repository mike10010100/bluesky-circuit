import type { CarSpec } from '../sim/types';

export const ATPROTO_PROFILE_NSID = 'com.mike10010100.blueskycircuit.profile';
export const ATPROTO_PROFILE_RKEY = 'self';
const LOCAL_PROFILE_KEY = 'bsc_driver_profile_v1';
const MAX_LIVERIES = 24;
const MAX_TAGLINE_LEN = 48;

export interface CarLiveryOverride {
  primary: string;
  secondary: string;
  accent: string;
  carNumber?: number;
}

export interface DriverProfile {
  version: 1;
  carNumber: number;
  tagline: string;
  favoriteCarId?: string;
  customLiveries: Record<string, CarLiveryOverride>;
  updatedAt: string;
}

const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;
const SAFE_CAR_ID_RE = /^[a-z0-9-]{2,40}$/;

export function sanitizeHexColor(raw: unknown, fallback: string): string {
  if (typeof raw !== 'string') return fallback;
  const trimmed = raw.trim();
  return HEX_COLOR_RE.test(trimmed) ? trimmed.toLowerCase() : fallback;
}

export function sanitizeCarNumber(raw: unknown, fallback = 7): number {
  const n = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(0, Math.min(999, Math.floor(n)));
}

export function sanitizeDriverMotto(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  let out = '';
  for (let i = 0; i < raw.length; i++) {
    const chCode = raw.charCodeAt(i);
    if (chCode >= 0x20 && chCode !== 0x7f) out += raw[i];
  }
  return out.replace(/\s+/g, ' ').trim().slice(0, MAX_TAGLINE_LEN);
}

export function sanitizeCarLiveryOverride(raw: unknown): CarLiveryOverride | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const primary = sanitizeHexColor(obj.primary ?? obj.p, '');
  const secondary = sanitizeHexColor(obj.secondary ?? obj.s, '');
  const accent = sanitizeHexColor(obj.accent ?? obj.a, '');
  if (!primary || !secondary || !accent) return null;
  const numRaw = obj.carNumber ?? obj.n;
  const hasNum = numRaw !== undefined && numRaw !== null && numRaw !== '';
  return {
    primary,
    secondary,
    accent,
    ...(hasNum ? { carNumber: sanitizeCarNumber(numRaw, 7) } : {}),
  };
}

export function createDefaultDriverProfile(): DriverProfile {
  return {
    version: 1,
    carNumber: 7,
    tagline: '',
    customLiveries: {},
    updatedAt: '',
  };
}

function sanitizeUpdatedAt(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 40) return '';
  return Number.isFinite(Date.parse(trimmed)) ? trimmed : '';
}

function sanitizeLiveriesMap(raw: unknown): Record<string, CarLiveryOverride> {
  const customLiveries: Record<string, CarLiveryOverride> = {};
  if (!raw || typeof raw !== 'object') return customLiveries;
  let count = 0;
  for (const [carId, val] of Object.entries(raw as Record<string, unknown>)) {
    if (count >= MAX_LIVERIES) break;
    if (!SAFE_CAR_ID_RE.test(carId)) continue;
    const clean = sanitizeCarLiveryOverride(val);
    if (clean) {
      customLiveries[carId] = clean;
      count++;
    }
  }
  return customLiveries;
}

export function sanitizeDriverProfile(raw: unknown): DriverProfile {
  const base = createDefaultDriverProfile();
  if (!raw || typeof raw !== 'object') return base;
  const obj = raw as Record<string, unknown>;
  const fav =
    typeof obj.favoriteCarId === 'string' && SAFE_CAR_ID_RE.test(obj.favoriteCarId)
      ? obj.favoriteCarId
      : undefined;
  return {
    version: 1,
    carNumber: sanitizeCarNumber(obj.carNumber, base.carNumber),
    tagline: sanitizeDriverMotto(obj.tagline),
    ...(fav ? { favoriteCarId: fav } : {}),
    customLiveries: sanitizeLiveriesMap(obj.customLiveries),
    updatedAt: sanitizeUpdatedAt(obj.updatedAt),
  };
}

export function applyDirectLiveryToCarSpec(
  spec: CarSpec,
  livery: CarLiveryOverride | null | undefined,
): CarSpec {
  if (!livery) return spec;
  return {
    ...spec,
    primaryColor: livery.primary,
    secondaryColor: livery.secondary,
    accentColor: livery.accent,
    number: livery.carNumber !== undefined ? livery.carNumber : spec.number,
  };
}

export function applyLiveryToCarSpec(
  spec: CarSpec,
  profile: DriverProfile | null | undefined,
): CarSpec {
  if (!profile) return spec;
  const custom = profile.customLiveries[spec.id];
  if (custom) {
    return {
      ...spec,
      primaryColor: custom.primary,
      secondaryColor: custom.secondary,
      accentColor: custom.accent,
      number: custom.carNumber !== undefined ? custom.carNumber : profile.carNumber,
    };
  }
  if (profile.updatedAt && profile.carNumber !== spec.number) {
    return {
      ...spec,
      number: profile.carNumber,
    };
  }
  return spec;
}

export function getEffectiveLiveryForCar(
  spec: CarSpec,
  profile: DriverProfile | null | undefined,
): CarLiveryOverride {
  const custom = profile?.customLiveries[spec.id];
  if (custom) {
    return {
      primary: custom.primary,
      secondary: custom.secondary,
      accent: custom.accent,
      carNumber: custom.carNumber !== undefined ? custom.carNumber : profile?.carNumber,
    };
  }
  return {
    primary: spec.primaryColor,
    secondary: spec.secondaryColor,
    accent: spec.accentColor,
    carNumber: profile?.updatedAt ? profile.carNumber : spec.number,
  };
}

export function buildCarRigVisualKey(spec: CarSpec): string {
  return `${spec.id}:${spec.primaryColor}:${spec.secondaryColor}:${spec.accentColor}:${spec.number}`;
}

export function toAtprotoProfileRecord(profile: DriverProfile): Record<string, unknown> {
  const clean = sanitizeDriverProfile(profile);
  const updatedAt = clean.updatedAt || new Date().toISOString();
  return {
    $type: ATPROTO_PROFILE_NSID,
    version: 1,
    carNumber: clean.carNumber,
    tagline: clean.tagline,
    ...(clean.favoriteCarId ? { favoriteCarId: clean.favoriteCarId } : {}),
    customLiveries: clean.customLiveries,
    updatedAt,
  };
}

export function loadLocalDriverProfile(): DriverProfile {
  try {
    const raw =
      typeof localStorage !== 'undefined' ? localStorage.getItem(LOCAL_PROFILE_KEY) : null;
    if (!raw) return createDefaultDriverProfile();
    return sanitizeDriverProfile(JSON.parse(raw));
  } catch {
    return createDefaultDriverProfile();
  }
}

export function saveLocalDriverProfile(profile: DriverProfile): void {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(LOCAL_PROFILE_KEY, JSON.stringify(sanitizeDriverProfile(profile)));
    }
  } catch {
    // Ignore storage quota / private-mode issues
  }
}
