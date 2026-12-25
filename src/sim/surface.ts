import type {
  ActiveSurfaceKind,
  CarBuildCategory,
  CarClass,
  CarSpec,
  RaceCc,
  TrackDefinition,
  TrackSurfaceKind,
} from './types';

export interface RaceCcMeta {
  cc: RaceCc;
  label: string;
  shortLabel: string;
  tagline: string;
  speedMult: number;
  accelMult: number;
  brakeMult: number;
  boostMult: number;
  gripMult: number;
  downforceMult: number;
}

/**
 * Race-wide CC speed tiers (Mario Kart / arcade style):
 * Every car in the garage is balanced to compete head-to-head at ANY CC!
 */
export const RACE_CC_LIST: RaceCc[] = [100, 150, 200, 300];

export const RACE_CC_META: Record<RaceCc, RaceCcMeta> = {
  100: {
    cc: 100,
    label: '100CC · CRUISE',
    shortLabel: '100CC',
    tagline: 'Approachable arcade pace (~235 km/h) — great for learning wild layouts',
    speedMult: 0.80,
    accelMult: 0.84,
    brakeMult: 0.90,
    boostMult: 0.86,
    gripMult: 1.05,
    downforceMult: 0.95,
  },
  150: {
    cc: 150,
    label: '150CC · PRO',
    shortLabel: '150CC',
    tagline: 'Classic 90s Sega arcade rhythm (~275 km/h) with crisp power-drifts',
    speedMult: 0.94,
    accelMult: 0.96,
    brakeMult: 0.98,
    boostMult: 0.96,
    gripMult: 1.02,
    downforceMult: 1.00,
  },
  200: {
    cc: 200,
    label: '200CC · TURBO',
    shortLabel: '200CC',
    tagline: 'Blistering arcade speed (~320 km/h) — big crest air & explosive drift boosts',
    speedMult: 1.08,
    accelMult: 1.10,
    brakeMult: 1.08,
    boostMult: 1.10,
    gripMult: 1.04,
    downforceMult: 1.08,
  },
  300: {
    cc: 300,
    label: '300CC · HYPER',
    shortLabel: '300CC',
    tagline: 'Unhinged F-Zero warp speed (~375 km/h) — massive jumps & reflex hairpins',
    speedMult: 1.26,
    accelMult: 1.28,
    brakeMult: 1.20,
    boostMult: 1.24,
    gripMult: 1.12,
    downforceMult: 1.24,
  },
};

/** Canonical Race CC used for fair apples-to-apples Time Attack & Global ATProto Leaderboards */
export const CANONICAL_TIME_ATTACK_CC: RaceCc = 200;

export function sanitizeRaceCc(raw: unknown): RaceCc {
  return raw === 100 || raw === 150 || raw === 200 || raw === 300 ? raw : 200;
}

/**
 * Deterministically scale any CarSpec to the active Race CC speed class.
 * Keeps every chassis' unique mass, drift feel, aero balance & offroad edge intact
 * while ensuring all 12 flagship builds race competitively at 100CC, 150CC, 200CC & 300CC!
 */
export function applyRaceCcToSpec(spec: CarSpec, cc: RaceCc): CarSpec {
  const m = RACE_CC_META[sanitizeRaceCc(cc)];
  return {
    ...spec,
    topSpeed: Math.round(spec.topSpeed * m.speedMult * 10) / 10,
    accel: Math.round(spec.accel * m.accelMult * 10) / 10,
    brakePower: Math.round(spec.brakePower * m.brakeMult * 10) / 10,
    driftBoostPower: Math.round(spec.driftBoostPower * m.boostMult * 10) / 10,
    grip: Math.round(spec.grip * m.gripMult * 1000) / 1000,
    downforce: Math.round(spec.downforce * m.downforceMult * 1000) / 1000,
  };
}

export interface BuildCategoryMeta {
  id: CarBuildCategory;
  label: string;
  shortLabel: string;
  desc: string;
}

export const BUILD_CATEGORY_META: Record<CarBuildCategory, BuildCategoryMeta> = {
  aero: {
    id: 'aero',
    label: 'AERO · SPEED',
    shortLabel: 'AERO',
    desc: 'Razor-sharp tarmac downforce & blistering top speed',
  },
  drift: {
    id: 'drift',
    label: 'DRIFT · MUSCLE',
    shortLabel: 'DRIFT',
    desc: 'Deep sideways slides, huge exit boosts & heavy PIT weight',
  },
  rally: {
    id: 'rally',
    label: 'RALLY · 4X4',
    shortLabel: 'RALLY',
    desc: 'Explosive launch & dominates Gravel, Snow-Ice & Mixed stages',
  },
  agile: {
    id: 'agile',
    label: 'AGILE · CLASSIC',
    shortLabel: 'AGILE',
    desc: 'Featherweight nimbleness through tight hairpins & chicanes',
  },
};

export interface ClassTierMeta {
  carClass: CarClass;
  cc: string;
  label: string;
  shortLabel: string;
  desc: string;
}

/** Legacy badge metadata kept for visual accent compatibility */
export const CLASS_TIER_META: Record<CarClass, ClassTierMeta> = {
  D: {
    carClass: 'D',
    cc: 'AGILE',
    label: 'AGILE · CLASSIC',
    shortLabel: 'AGILE',
    desc: 'Featherweight corner carvers & pure classic sliders',
  },
  C: {
    carClass: 'C',
    cc: 'DRIFT',
    label: 'DRIFT · MUSCLE',
    shortLabel: 'DRIFT',
    desc: 'Widebody drifters, V8 bruisers & banked-oval racers',
  },
  B: {
    carClass: 'B',
    cc: 'RALLY',
    label: 'RALLY · 4X4',
    shortLabel: 'RALLY',
    desc: 'All-surface rally monsters & offroad raid trucks',
  },
  A: {
    carClass: 'A',
    cc: 'AERO',
    label: 'AERO · SPEED',
    shortLabel: 'AERO',
    desc: 'Formula, Prototype-X & high-downforce tarmac rockets',
  },
};

export interface SurfaceMeta {
  kind: TrackSurfaceKind;
  label: string;
  shortLabel: string;
  tip: string;
}

export const SURFACE_META: Record<TrackSurfaceKind, SurfaceMeta> = {
  asphalt: {
    kind: 'asphalt',
    label: 'ASPHALT',
    shortLabel: 'TARMAC',
    tip: 'High-grip tarmac — Aero & Drift builds fly here',
  },
  gravel: {
    kind: 'gravel',
    label: 'GRAVEL · DIRT',
    shortLabel: 'GRAVEL',
    tip: 'Loose desert dirt — Rally & 4x4 builds crush low-slung aero cars',
  },
  ice: {
    kind: 'ice',
    label: 'SNOW · ICE',
    shortLabel: 'ICE',
    tip: 'Slick Arctic snow & ice — Rally, 4x4 & Quad-EV hook up best',
  },
  mixed: {
    kind: 'mixed',
    label: 'MIXED RALLY',
    shortLabel: 'MIXED',
    tip: 'Asphalt sectors switching live into Gravel & Snow — rewards versatile builds',
  },
};

/**
 * Deterministic, allocation-free active surface lookup at arc length `s` along `track`.
 * Used identically by physics (120 Hz), AI, road GLSL shader uniforms, particles & HUD.
 */
export function getActiveSurfaceAtS(
  track: TrackDefinition,
  s: number,
  totalLength: number,
): ActiveSurfaceKind {
  if (track.surface !== 'mixed') {
    return track.surface;
  }
  const zones = track.surfaceZones;
  if (!zones || zones.length === 0 || totalLength <= 0) {
    return 'asphalt';
  }
  const wrapped = ((s % totalLength) + totalLength) % totalLength;
  const frac = wrapped / totalLength;
  for (let i = 0; i < zones.length; i++) {
    const z = zones[i];
    if (frac >= z.startFrac && frac <= z.endFrac) {
      return z.surface;
    }
  }
  return 'asphalt';
}

/**
 * Normalize a car's offroad affinity (0 = pure tarmac Formula/LMP, 1 = Dakar Raid 4x4 / Group-B Rally).
 */
export function computeOffroadAffinity(offroadGrip: number): number {
  const v = (offroadGrip - 0.44) / 0.55;
  return v < 0 ? 0 : v > 1 ? 1 : v;
}
