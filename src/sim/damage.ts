import type { TrackSpline } from './spline';
import { getChasmGapAtFrac, getDrawbridgeAtFrac } from './stuntFeatures';
import type { CarSpec, CarState, TrackStuntFeatures } from './types';

export interface PitStripBounds {
  startS: number;
  endS: number;
  startFrac: number;
  endFrac: number;
  dMin: number;
  dMax: number;
  dCenter: number;
  halfWidth: number;
}

export interface DamagePerfScales {
  topSpeedScale: number;
  gripScale: number;
}

const PIT_REPAIR_RATE_PER_SEC = 0.92; // ~1.08s from 0% -> 100%, ~0.55s from 50% -> 100%
const PIT_LANE_SPEED_CAP = 0.86; // smooth fast arcade drive-through (never bogs down!)
const PIT_INSIDE_TIRE_TOLERANCE = 1.05; // triggers as soon as right wheels touch the glowing strip
const PIT_OUTSIDE_WALL_TOLERANCE = 1.25; // stays active all the way to the right barrier
const DAMAGE_COOLDOWN_SEC = 0.35; // prevents multi-frame impact stacking on a single tangle
const PIT_STRIP_CACHE = new WeakMap<TrackSpline, PitStripBounds>();

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function fracRangesOverlap(a0: number, a1: number, b0: number, b1: number): boolean {
  return a0 <= b1 && b0 <= a1;
}

function isSpanClearOfStuntHazards(
  spline: TrackSpline,
  startS: number,
  endS: number,
  stunt: TrackStuntFeatures | undefined,
): boolean {
  const len = spline.totalLength;
  const f0 = startS / len;
  const f1 = endS / len;

  for (let i = 0; i <= 4; i++) {
    const s = startS + ((endS - startS) * i) / 4;
    const smp = spline.sampleAtS(s);
    if (smp.isLoop) return false;
    if (stunt) {
      const f = s / len;
      if (getChasmGapAtFrac(stunt, f) || getDrawbridgeAtFrac(stunt, f)) return false;
    }
  }

  if (stunt?.splitDividers) {
    for (const div of stunt.splitDividers) {
      if (fracRangesOverlap(f0, f1, div.startFrac, div.endFrac)) return false;
    }
  }
  return true;
}

/**
 * Compute deterministic F-Zero / Daytona glowing Pit Repair Strip geometry along the right outer
 * lane of the front straight (cleanly clear of the d = +/-3.4m starting grid and any stunt hazards).
 */
export function getPitStripBounds(spline: TrackSpline): PitStripBounds {
  const cached = PIT_STRIP_CACHE.get(spline);
  if (cached) return cached;

  const len = spline.totalLength;
  const stripLen = clamp(len * 0.105, 115, 165);
  const stunt = spline.hasStuntFeatures ? spline.def.stuntFeatures : undefined;

  // Candidate start positions: prefer right before Start/Finish (Daytona/F-Zero home straight),
  // then right after Start/Finish, then probe around the loop for any custom Track Forge track.
  const candidates = [
    Math.max(0, len - stripLen - 8),
    Math.min(len - stripLen - 4, 24),
    len * 0.5,
    len * 0.25,
    len * 0.72,
  ];

  let chosenStart = candidates[0];
  for (const cand of candidates) {
    const end = Math.min(len - 2, cand + stripLen);
    if (end - cand >= 40 && isSpanClearOfStuntHazards(spline, cand, end, stunt)) {
      chosenStart = cand;
      break;
    }
  }

  const startS = clamp(chosenStart, 2, Math.max(2, len - stripLen - 2));
  const endS = Math.min(len - 2, startS + stripLen);
  const midSmp = spline.sampleAtS((startS + endS) * 0.5);
  // Generous 5m-6.4m wide right-hand drive-through lane, cleanly outside +/-3.4m starting grid boxes
  const dMin = Math.max(3.8, midSmp.halfWidth - 5.0);
  const dMax = midSmp.halfWidth + 1.4;
  const bounds: PitStripBounds = {
    startS,
    endS,
    startFrac: startS / len,
    endFrac: endS / len,
    dMin,
    dMax,
    dCenter: (dMin + dMax) * 0.5,
    halfWidth: (dMax - dMin) * 0.5,
  };
  PIT_STRIP_CACHE.set(spline, bounds);
  return bounds;
}

export function isPointInPitStrip(s: number, d: number, strip: PitStripBounds): boolean {
  return (
    s >= strip.startS &&
    s <= strip.endS &&
    d >= strip.dMin - PIT_INSIDE_TIRE_TOLERANCE &&
    d <= strip.dMax + PIT_OUTSIDE_WALL_TOLERANCE
  );
}

/**
 * Chassis structural durability multiplier (lower = tougher).
 * Heavy muscle/rally/stock cars shrug off hits better than ultra-light open-wheelers.
 */
export function getCarArmorFactor(spec: CarSpec): number {
  const massNorm = clamp((spec.massKg - 700) / 800, 0, 1); // 0 = 700kg F1, 1 = 1500kg muscle/truck
  const categoryBonus =
    spec.buildCategory === 'rally' ||
    spec.archetype === 'muscle' ||
    spec.archetype === 'raidtruck' ||
    spec.archetype === 'stockcar'
      ? -0.07
      : spec.archetype === 'formula' || spec.archetype === 'classicgp'
        ? 0.05
        : 0;
  return clamp(1.12 - massNorm * 0.28 + categoryBonus, 0.76, 1.18);
}

/**
 * Soft playable "limp" performance curve:
 * - 100%..60% health: zero penalty (clean racing margin!)
 * - 60%..0% health: smooth ramp up to max -14% top speed & -8% lateral grip (never DNF or bent steering!)
 */
export function getDamagePerformanceScales(
  health: number,
  damageEnabled: boolean,
): DamagePerfScales {
  if (!damageEnabled || health >= 0.6) {
    return { topSpeedScale: 1, gripScale: 1 };
  }
  const severity = clamp((0.6 - health) / 0.6, 0, 1);
  return {
    topSpeedScale: 1 - severity * 0.14,
    gripScale: 1 - severity * 0.08,
  };
}

function inflictCarDamage(car: CarState, rawAmount: number): void {
  if (rawAmount <= 0 || car.damageCooldown > 0 || car.isRemoteHuman) return;
  const scaled = rawAmount * getCarArmorFactor(car.spec);
  car.health = clamp(car.health - scaled, 0, 1);
  car.damageCooldown = DAMAGE_COOLDOWN_SEC;
}

/**
 * Nose-biased car-to-car collision damage:
 * - Light rubbing / gentle nudges (< 6.5 m/s closing speed) deal ZERO damage.
 * - Rear-end ramming taxes the RAMMER's front bumper 1.55x while shielding the victim (0.45x).
 * - Hard side slams apply moderate damage weighted slightly toward the faster lateral mover.
 */
export function applyCarCollisionDamage(
  a: CarState,
  b: CarState,
  relSpeed: number,
  isRearEnd: boolean,
  aIsAggressor: boolean,
  damageEnabled: boolean,
): void {
  if (!damageEnabled || relSpeed < 6.5) return;
  const baseDmg = clamp((relSpeed - 5.5) * 0.012, 0.025, 0.24);
  if (isRearEnd) {
    const multA = aIsAggressor ? 1.55 : 0.45;
    const multB = aIsAggressor ? 0.45 : 1.55;
    inflictCarDamage(a, baseDmg * multA);
    inflictCarDamage(b, baseDmg * multB);
    return;
  }
  const multA = aIsAggressor ? 1.15 : 0.8;
  const multB = aIsAggressor ? 0.8 : 1.15;
  inflictCarDamage(a, baseDmg * multA);
  inflictCarDamage(b, baseDmg * multB);
}

/**
 * Hard barrier slam damage (ignores light barrier grazing < 12 m/s).
 */
export function applyWallImpactDamage(
  car: CarState,
  impactSpeed: number,
  damageEnabled: boolean,
): void {
  if (!damageEnabled || impactSpeed < 12.0) return;
  const baseDmg = clamp((impactSpeed - 11.0) * 0.011, 0.02, 0.22);
  inflictCarDamage(car, baseDmg);
}

/**
 * Victim-protected damage applied when receiving a validated P2P remote bump impulse.
 */
export function applyRemoteBumpDamage(
  car: CarState,
  dVa: number,
  dVr: number,
  hitMag: number,
  damageEnabled: boolean,
): void {
  if (!damageEnabled || hitMag < 0.35) return;
  const deltaSpeed = Math.hypot(dVa, dVr);
  if (deltaSpeed < 6.5) return;
  const baseDmg = clamp((deltaSpeed - 5.5) * 0.012, 0.02, 0.22);
  inflictCarDamage(car, baseDmg * 0.45);
}

/**
 * Step damage cooldowns, glowing Pit Repair Strip healing, and effective performance scales.
 * When `damageEnabled` is false (e.g. Time Attack or Arcade OFF), returns `{ 1, 1 }` with zero physics change.
 */
export function stepCarPitRepair(
  car: CarState,
  spline: TrackSpline,
  dt: number,
  damageEnabled: boolean,
): DamagePerfScales {
  if (!damageEnabled) {
    car.inPitRepair = false;
    car.pitRepairFlash = 0;
    return { topSpeedScale: 1, gripScale: 1 };
  }

  if (car.damageCooldown > 0) {
    car.damageCooldown = Math.max(0, car.damageCooldown - dt);
  }
  if (car.pitRepairFlash > 0) {
    car.pitRepairFlash = Math.max(0, car.pitRepairFlash - dt * 1.1);
  }

  const strip = getPitStripBounds(spline);
  const inStrip = car.yOffset < 0.35 && car.lap >= 1 && isPointInPitStrip(car.s, car.d, strip);

  car.inPitRepair = inStrip;
  let pitCap = 1.0;

  if (inStrip) {
    pitCap = PIT_LANE_SPEED_CAP;
    if (car.health < 1.0) {
      const prevHealth = car.health;
      car.health = Math.min(1.0, car.health + PIT_REPAIR_RATE_PER_SEC * dt);
      if (prevHealth < 0.995 && car.health >= 1.0) {
        car.pitRepairFlash = 1.0;
        car.boostTimer = Math.max(car.boostTimer, 0.45);
      }
    }
  }

  const perf = getDamagePerformanceScales(car.health, true);
  return {
    topSpeedScale: perf.topSpeedScale * pitCap,
    gripScale: perf.gripScale,
  };
}

/**
 * Return the glowing Pit Repair Strip target lateral offset when a damaged AI car (< 42% health)
 * is approaching or inside the strip; otherwise returns null.
 */
export function getAiPitLaneOverride(
  car: CarState,
  spline: TrackSpline,
  damageEnabled: boolean,
): number | null {
  if (!damageEnabled || car.lap < 1 || car.health >= 0.42) return null;
  const strip = getPitStripBounds(spline);
  if (isPointInPitStrip(car.s, strip.dCenter, strip)) {
    return strip.dCenter;
  }
  const distToEntry = spline.deltaS(car.s, strip.startS);
  if (distToEntry > 0 && distToEntry < 135) {
    return strip.dCenter;
  }
  return null;
}
