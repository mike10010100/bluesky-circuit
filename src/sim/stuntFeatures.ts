import { detCos, detSin } from './detMath';
import type {
  ChasmGapFeature,
  DrawbridgeFeature,
  KickerRampFeature,
  SplitDividerFeature,
  TrackDefinition,
  TrackHazardFeature,
  TrackStuntFeatures,
} from './types';

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

/** Check if normalized lap fraction `f` in [0, 1) lies inside [startFrac, endFrac] (supports wrap-around). */
export function isFracInRange(f: number, startFrac: number, endFrac: number): boolean {
  if (startFrac <= endFrac) {
    return f >= startFrac && f <= endFrac;
  }
  return f >= startFrac || f <= endFrac;
}

/** Normalized progress u in [0, 1] along [startFrac, endFrac] (returns -1 if outside). */
export function fracRangeProgress(f: number, startFrac: number, endFrac: number): number {
  if (startFrac <= endFrac) {
    if (f < startFrac || f > endFrac) return -1;
    const span = Math.max(1e-5, endFrac - startFrac);
    return (f - startFrac) / span;
  }
  const span = Math.max(1e-5, 1 - startFrac + endFrac);
  if (f >= startFrac) return (f - startFrac) / span;
  if (f <= endFrac) return (1 - startFrac + f) / span;
  return -1;
}

/** Signed shortest wrapped fraction delta from `a` to `b` in [-0.5, +0.5]. */
export function deltaFrac(a: number, b: number): number {
  let d = b - a;
  if (d > 0.5) d -= 1;
  if (d < -0.5) d += 1;
  return d;
}

export function trackHasStuntFeatures(def: TrackDefinition): boolean {
  if (def.isStunt) return true;
  const f = def.stuntFeatures;
  if (!f) {
    return def.controlPoints.some((p) => (p.loopRadius ?? 0) > 0);
  }
  return (
    (f.boostPads && f.boostPads.length > 0) ||
    (f.ramps && f.ramps.length > 0) ||
    (f.gaps && f.gaps.length > 0) ||
    (f.splitDividers && f.splitDividers.length > 0) ||
    (f.tunnels && f.tunnels.length > 0) ||
    (f.drawbridges && f.drawbridges.length > 0) ||
    (f.smashGates && f.smashGates.length > 0) ||
    (f.hazards && f.hazards.length > 0) ||
    def.controlPoints.some((p) => (p.loopRadius ?? 0) > 0)
  );
}

/**
 * Deterministic periodic drawbridge lift factor in [0, 1] at `raceTimeSec`:
 * - 0.00..0.30 of cycle: FLAT (0) — smooth flat crossing
 * - 0.30..0.52 of cycle: RISING (0 -> 0.55) — prime sweet-spot launch ramp!
 * - 0.52..0.78 of cycle: HIGH PEAK (0.55 -> 1.0 -> 0.55) — extreme launch or side bypass
 * - 0.78..1.00 of cycle: LOWERING (0.55 -> 0) — closing ramp!
 */
export function evalDrawbridgeOpenFactor(db: DrawbridgeFeature, raceTimeSec: number): number {
  const period = Math.max(4.0, db.cycleSec);
  const raw = (((raceTimeSec + db.phaseSec) % period) + period) % period;
  const u = raw / period;
  if (u < 0.28) return 0;
  if (u < 0.64) {
    const t = (u - 0.28) / 0.36;
    // Smooth cosine rise 0 -> 1
    return 0.5 - 0.5 * detCos(t * Math.PI);
  }
  const t = (u - 0.64) / 0.36;
  return 0.5 + 0.5 * detCos(t * Math.PI);
}

export function evalDrawbridgeAngleRad(db: DrawbridgeFeature, raceTimeSec: number): number {
  const open = evalDrawbridgeOpenFactor(db, raceTimeSec);
  return ((db.maxAngleDeg * Math.PI) / 180) * open;
}

/**
 * Compute whether lateral offset `d` is on a drawbridge's flat side bypass catwalk.
 */
export function isOnDrawbridgeBypass(
  db: DrawbridgeFeature,
  d: number,
  roadHalfWidth: number,
): boolean {
  if (!db.bypassSide) return false;
  const bw = db.bypassWidth ?? 5.5;
  if (db.bypassSide === 'left') {
    return d <= -roadHalfWidth + bw;
  }
  return d >= roadHalfWidth - bw;
}

/**
 * Compute whether lateral offset `d` is on a chasm gap's safe side bypass catwalk.
 */
export function isOnGapBypass(gap: ChasmGapFeature, d: number, roadHalfWidth: number): boolean {
  if (!gap.bypassSide) return false;
  const bw = gap.bypassWidth ?? 5.2;
  if (gap.bypassSide === 'left') {
    return d <= -roadHalfWidth + bw;
  }
  return d >= roadHalfWidth - bw;
}

/**
 * Deterministic sweeper obstacle center lateral position `d` (meters) at `raceTimeSec`.
 */
export function evalSweeperCenterD(
  hazard: Extract<TrackHazardFeature, { kind: 'sweeper' }>,
  raceTimeSec: number,
): number {
  const omega = (Math.PI * 2) / Math.max(2.0, hazard.cycleSec);
  return detSin(raceTimeSec * omega + hazard.phaseSec) * hazard.sweepHalfSpan;
}

/**
 * Deterministic crosswind lateral acceleration (m/s^2) at `raceTimeSec`.
 */
export function evalCrosswindAccel(
  hazard: Extract<TrackHazardFeature, { kind: 'crosswind' }>,
  raceTimeSec: number,
): number {
  const omega = (Math.PI * 2) / Math.max(2.0, hazard.cycleSec);
  // Pulsing gust that stays strongly directional with rhythmic surges
  const wave = 0.62 + 0.38 * detSin(raceTimeSec * omega + hazard.phaseSec);
  return hazard.strength * wave;
}

/**
 * Smooth ramp deck height at normalized progress `u` in [0, 1] along a KickerRampFeature.
 * Uses a gentle curved ski-jump profile (u^1.35) for crisp arcade launches!
 */
export function evalRampHeight(ramp: KickerRampFeature, u: number): number {
  if (u <= 0 || u >= 1) return 0;
  // Approximate smooth curve using pure algebraic polynomial (100% deterministic across engines)
  const u2 = u * u;
  return ramp.height * (0.45 * u + 0.55 * u2);
}

interface StuntDeckSample {
  floorY: number;
  launchVy: number;
  isRamp: boolean;
  isDrawbridge: boolean;
  drawbridgeOpen: number;
  overGap: boolean;
  gapEndFrac: number;
  gapDropDepth: number;
}

function applyDrawbridgesToDeck(
  drawbridges: DrawbridgeFeature[],
  sFrac: number,
  d: number,
  roadHalfWidth: number,
  trackLength: number,
  raceTimeSec: number,
  deck: StuntDeckSample,
): void {
  for (let i = 0; i < drawbridges.length; i++) {
    const db = drawbridges[i];
    const u = fracRangeProgress(sFrac, db.startFrac, db.endFrac);
    if (u < 0 || isOnDrawbridgeBypass(db, d, roadHalfWidth)) continue;
    const open = evalDrawbridgeOpenFactor(db, raceTimeSec);
    deck.isDrawbridge = true;
    deck.drawbridgeOpen = open;
    if (open <= 0.04) continue;

    const spanMeters =
      (db.endFrac >= db.startFrac ? db.endFrac - db.startFrac : 1 - db.startFrac + db.endFrac) *
      trackLength;
    const leafSpan = Math.min(34.0, spanMeters * 0.56); // physical lifting leaf height-scaled for thrilling 8-14m jumps!
    const angleRad = evalDrawbridgeAngleRad(db, raceTimeSec);
    if (u <= 0.56) {
      const leafU = u / 0.56;
      const deckH = Math.min(11.5, leafU * leafSpan * detSin(angleRad));
      deck.floorY = Math.max(deck.floorY, deckH);
      if (leafU >= 0.8 && open >= 0.14) {
        // Rising leaf shoots cars cleanly across the open gap!
        const idealLaunch = 6.8 + clamp(open, 0, 1) * 7.2;
        deck.launchVy = Math.max(deck.launchVy, idealLaunch);
      }
    } else if (open > 0.24) {
      // Open drawbridge water/abyss gap behind the raised leaf!
      deck.overGap = true;
      deck.gapEndFrac = db.endFrac;
      deck.gapDropDepth = 2.8;
    }
  }
}

/**
 * Evaluate the effective road deck elevation offset (from ramps or rising drawbridges) at (sFrac, d).
 * Returns `{ floorY, launchVy, isRamp, isDrawbridge, drawbridgeOpen }`.
 */
export function sampleStuntDeckAt(
  features: TrackStuntFeatures,
  sFrac: number,
  d: number,
  roadHalfWidth: number,
  trackLength: number,
  raceTimeSec: number,
): StuntDeckSample {
  const deck: StuntDeckSample = {
    floorY: 0,
    launchVy: 0,
    isRamp: false,
    isDrawbridge: false,
    drawbridgeOpen: 0,
    overGap: false,
    gapEndFrac: 0,
    gapDropDepth: 2.6,
  };

  // 1. Kicker Ramps
  if (features.ramps) {
    for (let i = 0; i < features.ramps.length; i++) {
      const r = features.ramps[i];
      const u = fracRangeProgress(sFrac, r.startFrac, r.endFrac);
      if (u >= 0 && Math.abs(d - r.dCenter) <= r.halfWidth + 0.65) {
        const h = evalRampHeight(r, u);
        if (h > deck.floorY) {
          deck.floorY = h;
          deck.isRamp = true;
          if (u >= 0.84) {
            deck.launchVy = Math.max(deck.launchVy, r.launchVy);
          }
        }
      }
    }
  }

  // 2. Timed Hydraulic Drawbridges (rise into launch ramps from startFrac -> mid, open gap past hinge lip!)
  if (features.drawbridges) {
    applyDrawbridgesToDeck(
      features.drawbridges,
      sFrac,
      d,
      roadHalfWidth,
      trackLength,
      raceTimeSec,
      deck,
    );
  }

  // 3. Dedicated Chasm Gaps
  if (features.gaps) {
    for (let i = 0; i < features.gaps.length; i++) {
      const gap = features.gaps[i];
      if (
        isFracInRange(sFrac, gap.startFrac, gap.endFrac) &&
        !isOnGapBypass(gap, d, roadHalfWidth)
      ) {
        deck.overGap = true;
        deck.gapEndFrac = gap.endFrac;
        deck.gapDropDepth = gap.dropDepth ?? 2.6;
      }
    }
  }

  return deck;
}

/**
 * Evaluate tunnel enclosure intensity [0..1] at `sFrac` with smooth entry/exit fade.
 */
export function evalTunnelFactorAtFrac(
  features: TrackStuntFeatures | undefined,
  sFrac: number,
): number {
  if (!features?.tunnels || features.tunnels.length === 0) return 0;
  let peak = 0;
  for (let i = 0; i < features.tunnels.length; i++) {
    const t = features.tunnels[i];
    const u = fracRangeProgress(sFrac, t.startFrac, t.endFrac);
    if (u >= 0) {
      const edgeFade = Math.min(1, Math.min(u, 1 - u) * 14);
      if (edgeFade > peak) peak = edgeFade;
    }
  }
  return peak;
}

/**
 * Check if a road sample index is inside an open chasm gap (so road mesh cuts cleanly open).
 */
export function getChasmGapAtFrac(
  features: TrackStuntFeatures | undefined,
  sFrac: number,
): ChasmGapFeature | null {
  if (!features?.gaps) return null;
  for (let i = 0; i < features.gaps.length; i++) {
    if (isFracInRange(sFrac, features.gaps[i].startFrac, features.gaps[i].endFrac)) {
      return features.gaps[i];
    }
  }
  return null;
}

/**
 * Check if a road sample index is inside a drawbridge span (so static road ribbon leaves room for animated deck).
 */
export function getDrawbridgeAtFrac(
  features: TrackStuntFeatures | undefined,
  sFrac: number,
): DrawbridgeFeature | null {
  if (!features?.drawbridges) return null;
  for (let i = 0; i < features.drawbridges.length; i++) {
    if (isFracInRange(sFrac, features.drawbridges[i].startFrac, features.drawbridges[i].endFrac)) {
      return features.drawbridges[i];
    }
  }
  return null;
}

/**
 * Effective physical half-width of a SplitDivider at normalized progress `u` in [0, 1]
 * (tapers cleanly at the front and rear wedge noses so cars glide left or right smoothly!).
 */
export function evalSplitDividerHalfWidth(div: SplitDividerFeature, u: number): number {
  if (u < 0 || u > 1) return 0;
  const noseFrac = 0.08;
  if (u < noseFrac) {
    return div.halfWidth * (0.18 + 0.82 * (u / noseFrac));
  }
  if (u > 1 - noseFrac) {
    return div.halfWidth * (0.18 + 0.82 * ((1 - u) / noseFrac));
  }
  return div.halfWidth;
}
