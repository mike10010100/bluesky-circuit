import type { TrackControlPoint, TrackDefinition, TrackSurfaceKind } from '../sim/types';

export interface TrackChaosRating {
  score: number;
  tier: 'clean' | 'technical' | 'wild' | 'insane';
  label: string;
  tags: string[];
}

function computeControlPointElevationSpan(controlPoints: TrackControlPoint[]): number {
  let minY = Infinity;
  let maxY = -Infinity;
  for (const cp of controlPoints) {
    if (cp.y < minY) minY = cp.y;
    if (cp.y > maxY) maxY = cp.y;
  }
  return Number.isFinite(maxY - minY) ? Math.max(0, maxY - minY) : 0;
}

function collectChaosTags(
  counts: {
    loops: number;
    gaps: number;
    bridges: number;
    splits: number;
    tunnels: number;
    hazards: number;
  },
  surface: TrackSurfaceKind,
): string[] {
  const specs: Array<[boolean, string]> = [
    [counts.loops > 0, '360° LOOP'],
    [counts.gaps > 0, 'CHASM JUMP'],
    [counts.bridges > 0, 'DRAWBRIDGE'],
    [counts.splits > 0, 'SPLIT ROUTE'],
    [counts.tunnels > 0, 'TUNNEL'],
    [counts.hazards > 0, 'HAZARDS'],
    [surface === 'ice', 'ICE'],
  ];
  return specs
    .filter(([present]) => present)
    .map(([, label]) => label)
    .slice(0, 4);
}

function classifyChaosTier(score: number): Pick<TrackChaosRating, 'tier' | 'label'> {
  if (score >= 65) return { tier: 'insane', label: 'INSANE CHAOS' };
  if (score >= 35) return { tier: 'wild', label: 'WILD STUNT' };
  if (score >= 14) return { tier: 'technical', label: 'TECHNICAL' };
  return { tier: 'clean', label: 'CLEAN GP' };
}

/**
 * Pure deterministic stunt & difficulty estimator for Track Forge & Community Track cards.
 */
export function computeTrackChaosRating(
  track: Pick<TrackDefinition, 'controlPoints' | 'stuntFeatures' | 'surface'>,
): TrackChaosRating {
  const sf = track.stuntFeatures;
  const counts = {
    loops: track.controlPoints.filter((cp) => (cp.loopRadius ?? 0) > 0).length,
    gaps: sf?.gaps?.length ?? 0,
    bridges: sf?.drawbridges?.length ?? 0,
    ramps: sf?.ramps?.length ?? 0,
    splits: sf?.splitDividers?.length ?? 0,
    tunnels: sf?.tunnels?.length ?? 0,
    boosts: sf?.boostPads?.length ?? 0,
    hazards: sf?.hazards?.length ?? 0,
    gates: sf?.smashGates?.length ?? 0,
  };
  const elevSpan = computeControlPointElevationSpan(track.controlPoints);
  const surfaceBonus = track.surface === 'ice' ? 14 : track.surface === 'gravel' ? 8 : 0;
  const score = Math.round(
    counts.loops * 28 +
      counts.gaps * 20 +
      counts.bridges * 16 +
      counts.ramps * 8 +
      counts.splits * 9 +
      counts.tunnels * 6 +
      counts.boosts * 4 +
      counts.hazards * 7 +
      counts.gates * 5 +
      Math.min(20, elevSpan * 0.5) +
      surfaceBonus,
  );
  return {
    score,
    ...classifyChaosTier(score),
    tags: collectChaosTags(counts, track.surface),
  };
}
