import { getPitStripBounds } from './damage';
import type { TrackSpline } from './spline';
import { deltaFrac, evalDrawbridgeOpenFactor } from './stuntFeatures';
import type { CarState } from './types';

export type CalloutSeverity = 'gentle' | 'sharp' | 'hairpin' | 'hazard' | 'pit';

export interface RacecraftCallout {
  kind: 'turn-left' | 'turn-right' | 'loop' | 'gap' | 'drawbridge' | 'split' | 'pit';
  severity: CalloutSeverity;
  label: string;
  arrows: string;
  distanceM: number;
  urgency: number; // 0..1
}

export interface ProximityBlip {
  relForwardM: number;
  relRightM: number;
  danger: number; // 0..1
  isHuman: boolean;
}

export interface ProximityRadarState {
  blips: ProximityBlip[];
  leftDanger: number;
  rightDanger: number;
  rearDanger: number;
  active: boolean;
}

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function scanPitCallout(
  spline: TrackSpline,
  car: CarState,
  damageEnabled: boolean,
): RacecraftCallout | null {
  if (!damageEnabled || car.health >= 0.55) return null;
  const strip = getPitStripBounds(spline);
  const dsPit = spline.deltaS(car.s, strip.startS);
  if (dsPit < 15 || dsPit > 220) return null;
  const isRight = strip.dCenter >= 0;
  return {
    kind: 'pit',
    severity: 'pit',
    label: isRight ? 'PIT STRIP RIGHT' : 'PIT STRIP LEFT',
    arrows: isRight ? '✚ ⮞' : '⮜ ✚',
    distanceM: Math.round(dsPit / 10) * 10,
    urgency: clamp(1 - dsPit / 220, 0.25, 1),
  };
}

function pickCloserHazard(
  best: RacecraftCallout | null,
  candidate: RacecraftCallout,
): RacecraftCallout {
  return !best || candidate.distanceM < best.distanceM ? candidate : best;
}

function scanLoopCue(spline: TrackSpline, carS: number, maxAhead: number): RacecraftCallout | null {
  for (let d = 20; d <= maxAhead; d += 12) {
    if (spline.sampleAtS(spline.wrapS(carS + d)).isLoop) {
      return {
        kind: 'loop',
        severity: 'hazard',
        label: '360° LOOP!',
        arrows: '⟳',
        distanceM: Math.round(d / 10) * 10,
        urgency: clamp(1 - d / maxAhead, 0.3, 1),
      };
    }
  }
  return null;
}

function scanStuntHazardCallout(
  spline: TrackSpline,
  car: CarState,
  maxAhead: number,
  raceTimeSec: number,
): RacecraftCallout | null {
  const sf = spline.def.stuntFeatures;
  const totalLen = spline.totalLength;
  const carFrac = car.s / totalLen;
  let best: RacecraftCallout | null = scanLoopCue(spline, car.s, maxAhead);

  if (!sf) return best;

  for (const gap of sf.gaps ?? []) {
    const dist = deltaFrac(carFrac, gap.startFrac) * totalLen;
    if (dist >= 18 && dist <= maxAhead) {
      best = pickCloserHazard(best, {
        kind: 'gap',
        severity: 'hazard',
        label: 'CHASM JUMP!',
        arrows: '▲▲',
        distanceM: Math.round(dist / 10) * 10,
        urgency: clamp(1 - dist / maxAhead, 0.35, 1),
      });
    }
  }

  for (const db of sf.drawbridges ?? []) {
    const dist = deltaFrac(carFrac, db.startFrac) * totalLen;
    if (dist >= 18 && dist <= maxAhead) {
      const openNow = evalDrawbridgeOpenFactor(db, raceTimeSec);
      const openSoon = evalDrawbridgeOpenFactor(db, raceTimeSec + 1.2);
      if (openNow > 0.12 || openSoon > 0.12) {
        best = pickCloserHazard(best, {
          kind: 'drawbridge',
          severity: 'hazard',
          label: 'DRAWBRIDGE!',
          arrows: '▲!',
          distanceM: Math.round(dist / 10) * 10,
          urgency: clamp(1 - dist / maxAhead, 0.35, 1),
        });
      }
    }
  }

  for (const split of sf.splitDividers ?? []) {
    const dist = deltaFrac(carFrac, split.startFrac) * totalLen;
    if (dist >= 20 && dist <= maxAhead) {
      best = pickCloserHazard(best, {
        kind: 'split',
        severity: 'hazard',
        label: 'SPLIT FORK',
        arrows: '⮜ ⮞',
        distanceM: Math.round(dist / 10) * 10,
        urgency: clamp(1 - dist / maxAhead, 0.2, 0.9),
      });
    }
  }

  return best;
}

function classifyCorner(
  peakK: number,
  signedAngle: number,
  startDist: number,
  maxAhead: number,
): RacecraftCallout | null {
  const absPeak = Math.abs(peakK);
  const absAngle = Math.abs(signedAngle);
  if (absPeak < 0.0052 && absAngle < 0.78) return null;

  const isLeft = signedAngle >= 0;
  const distRounded = Math.round(startDist / 10) * 10;
  const urgency = clamp(1 - startDist / maxAhead, 0.2, 1);

  if (absPeak >= 0.0155 || absAngle >= 1.35) {
    return {
      kind: isLeft ? 'turn-left' : 'turn-right',
      severity: 'hairpin',
      label: isLeft ? 'HAIRPIN LEFT' : 'HAIRPIN RIGHT',
      arrows: isLeft ? '⮜⮜⮜' : '⮞⮞⮞',
      distanceM: distRounded,
      urgency,
    };
  }
  if (absPeak >= 0.0092 || absAngle >= 0.78) {
    return {
      kind: isLeft ? 'turn-left' : 'turn-right',
      severity: 'sharp',
      label: isLeft ? 'SHARP LEFT' : 'SHARP RIGHT',
      arrows: isLeft ? '⮜⮜' : '⮞⮞',
      distanceM: distRounded,
      urgency,
    };
  }
  return {
    kind: isLeft ? 'turn-left' : 'turn-right',
    severity: 'gentle',
    label: isLeft ? 'FAST LEFT' : 'FAST RIGHT',
    arrows: isLeft ? '⮜' : '⮞',
    distanceM: distRounded,
    urgency,
  };
}

function scanCornerCallout(
  spline: TrackSpline,
  car: CarState,
  maxAhead: number,
): RacecraftCallout | null {
  const stepM = 10;
  let inBend = false;
  let bendSign = 0;
  let bendStart = 0;
  let peakK = 0;
  let signedAngle = 0;

  for (let d = 25; d <= maxAhead; d += stepM) {
    const smp = spline.sampleAtS(spline.wrapS(car.s + d));
    if (smp.isLoop) {
      if (inBend) break;
      continue;
    }
    const k = smp.curvature;
    const absK = Math.abs(k);
    if (absK >= 0.0042) {
      const sign = k >= 0 ? 1 : -1;
      if (!inBend) {
        inBend = true;
        bendSign = sign;
        bendStart = d;
      } else if (sign !== bendSign) {
        break;
      }
      if (absK > Math.abs(peakK)) peakK = k;
      signedAngle += k * stepM;
    } else if (inBend) {
      break;
    }
  }

  return inBend ? classifyCorner(peakK, signedAngle, bendStart, maxAhead) : null;
}

/**
 * Pure Sega-Rally-style upcoming corner, pit-strip, and stunt hazard foresight scanner.
 */
export function computeUpcomingRacecraftCue(
  spline: TrackSpline,
  car: CarState,
  raceTimeSec: number,
  damageEnabled: boolean,
): RacecraftCallout | null {
  if (car.speed < 14 || car.wrongWay || car.finished || car.onLoop) return null;
  const maxAhead = clamp(car.speed * 2.35, 95, 210);

  const pitCue = scanPitCallout(spline, car, damageEnabled);
  if (pitCue) return pitCue;

  const hazardCue = scanStuntHazardCallout(spline, car, maxAhead, raceTimeSec);
  if (hazardCue && hazardCue.kind !== 'split') return hazardCue;

  const cornerCue = scanCornerCallout(spline, car, maxAhead);
  if (cornerCue && (cornerCue.severity === 'hairpin' || cornerCue.severity === 'sharp')) {
    return cornerCue;
  }

  return hazardCue ?? cornerCue;
}

function evaluateCarProximity(
  player: CarState,
  other: CarState,
  spline: TrackSpline,
  maxRangeM: number,
): { blip: ProximityBlip; leftDanger: number; rightDanger: number; rearDanger: number } | null {
  const ds = spline.deltaS(player.s, other.s);
  const dd = other.d - player.d;
  if (Math.abs(ds) > maxRangeM || Math.abs(dd) > 14) return null;

  let danger = 0;
  let leftDanger = 0;
  let rightDanger = 0;
  let rearDanger = 0;

  if (ds >= -6.5 && ds <= 6.0 && Math.abs(dd) < 5.8) {
    const sideD = clamp(1 - (Math.abs(dd) - 2.0) / 3.8, 0.2, 1.0);
    danger = sideD;
    if (dd < 0) leftDanger = sideD;
    else rightDanger = sideD;
  }

  if (ds < -2.2 && ds >= -17 && Math.abs(dd) < 4.5) {
    const closing = Math.max(0, other.vLong - player.vLong);
    const rearDist = clamp(1 - (Math.abs(ds) - 2.2) / 14.8, 0.15, 1.0);
    rearDanger = clamp(rearDist * (0.55 + Math.min(0.45, closing * 0.045)), 0.15, 1.0);
    danger = Math.max(danger, rearDanger);
  }

  return {
    blip: {
      relForwardM: ds,
      relRightM: dd,
      danger,
      isHuman: other.isRemoteHuman || other.isPlayer,
    },
    leftDanger,
    rightDanger,
    rearDanger,
  };
}

/**
 * Pure blind-spot & rear-quarter PIT-pocket proximity radar calculator.
 */
export function computeProximityContacts(
  player: CarState,
  cars: readonly CarState[],
  spline: TrackSpline,
  maxRangeM = 22,
): ProximityRadarState {
  const blips: ProximityBlip[] = [];
  let leftDanger = 0;
  let rightDanger = 0;
  let rearDanger = 0;

  for (let i = 0; i < cars.length; i++) {
    const other = cars[i];
    if (other.index === player.index) continue;
    const contact = evaluateCarProximity(player, other, spline, maxRangeM);
    if (!contact) continue;
    leftDanger = Math.max(leftDanger, contact.leftDanger);
    rightDanger = Math.max(rightDanger, contact.rightDanger);
    rearDanger = Math.max(rearDanger, contact.rearDanger);
    blips.push(contact.blip);
  }

  blips.sort(
    (a, b) => Math.hypot(a.relForwardM, a.relRightM) - Math.hypot(b.relForwardM, b.relRightM),
  );
  const trimmed = blips.slice(0, 8);
  const active = trimmed.some((b) => Math.hypot(b.relForwardM, b.relRightM) <= 18);

  return { blips: trimmed, leftDanger, rightDanger, rearDanger, active };
}

export type SectorSplitStatus = 'purple' | 'green' | 'red' | 'neutral';

export interface SectorSplitFeedback {
  sectorIndex: number; // 0..2
  label: string; // e.g. "S1 -0.18s" or "S2 +0.09s"
  status: SectorSplitStatus;
  deltaMs: number | null;
}

/**
 * Pure S1/S2/S3 sector split delta evaluator comparing current checkpoint time against
 * the active ghost reference and personal best sector splits.
 */
export function computeSectorSplitFeedback(
  sectorIdx: number,
  currentSectorMs: number,
  referenceSectorMs: readonly number[] | null | undefined,
  personalBestSectorMs: readonly number[] | null | undefined,
): SectorSplitFeedback | null {
  if (sectorIdx < 0 || sectorIdx > 2 || !Number.isFinite(currentSectorMs) || currentSectorMs <= 0) {
    return null;
  }
  const refMs = referenceSectorMs?.[sectorIdx];
  const pbMs = personalBestSectorMs?.[sectorIdx];
  const hasRef = typeof refMs === 'number' && Number.isFinite(refMs) && refMs > 0;
  const hasPb = typeof pbMs === 'number' && Number.isFinite(pbMs) && pbMs > 0;
  const sTag = `S${sectorIdx + 1}`;

  if (!hasRef && !hasPb) {
    return {
      sectorIndex: sectorIdx,
      label: `${sTag} ${(currentSectorMs / 1000).toFixed(2)}s`,
      status: 'neutral',
      deltaMs: null,
    };
  }

  const compareMs = hasRef ? refMs : pbMs!;
  const deltaMs = Math.round(currentSectorMs - compareMs);
  const beatsBoth = (!hasRef || currentSectorMs <= refMs) && (!hasPb || currentSectorMs <= pbMs);
  const status: SectorSplitStatus = beatsBoth ? 'purple' : deltaMs <= 0 ? 'green' : 'red';
  const sign = deltaMs <= 0 ? '-' : '+';
  return {
    sectorIndex: sectorIdx,
    label: `${sTag} ${sign}${(Math.abs(deltaMs) / 1000).toFixed(2)}s`,
    status,
    deltaMs,
  };
}
