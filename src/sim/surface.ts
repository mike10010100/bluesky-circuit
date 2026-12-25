import type { ActiveSurfaceKind, CarClass, TrackDefinition, TrackSurfaceKind } from './types';

export interface ClassTierMeta {
  carClass: CarClass;
  cc: string;
  label: string;
  shortLabel: string;
  desc: string;
}

export const CLASS_TIER_META: Record<CarClass, ClassTierMeta> = {
  D: {
    carClass: 'D',
    cc: '100CC',
    label: '100CC · CLASS D',
    shortLabel: '100CC',
    desc: 'Clubsport, Kei & Raid 4x4 (~225 km/h)',
  },
  C: {
    carClass: 'C',
    cc: '150CC',
    label: '150CC · CLASS C',
    shortLabel: '150CC',
    desc: 'Drift, Muscle & Group-B Rally (~275 km/h)',
  },
  B: {
    carClass: 'B',
    cc: '200CC',
    label: '200CC · CLASS B',
    shortLabel: '200CC',
    desc: 'Supercars, GT1 & Trackday (~312 km/h)',
  },
  A: {
    carClass: 'A',
    cc: '300CC',
    label: '300CC · CLASS A',
    shortLabel: '300CC',
    desc: 'Formula, Prototype-X & Hyper-EV (~345 km/h)',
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
    tip: 'High-grip tarmac — Aero, GT1 & Formula dominate',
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
    tip: 'Slick Arctic snow & ice — 4WD Rally, Raid & nimble cars hook up best',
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
