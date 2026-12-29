import { getAiPitLaneOverride } from './damage';
import { TrackSpline } from './spline';
import {
  deltaFrac,
  evalDrawbridgeOpenFactor,
  evalSplitDividerHalfWidth,
  evalSweeperCenterD,
  fracRangeProgress,
  isFracInRange,
} from './stuntFeatures';
import { computeOffroadAffinity, getActiveSurfaceAtS } from './surface';
import type { AiPersonality, CarState, Difficulty, DriverInput } from './types';

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function wrapAng(a: number): number {
  const twoPi = Math.PI * 2;
  return ((((a + Math.PI) % twoPi) + twoPi) % twoPi) - Math.PI;
}

const DIFFICULTY_PACE: Record<
  Difficulty,
  { base: number; rubberBand: number; catchupMax: number }
> = {
  novice: { base: 0.9, rubberBand: 0.05, catchupMax: 0.065 },
  pro: { base: 0.98, rubberBand: 0.045, catchupMax: 0.08 },
  ace: { base: 1.035, rubberBand: 0.03, catchupMax: 0.09 },
};

interface PersonalityProfile {
  apexWeight: number; // how closely they hug the geometric racing line
  laneBiasWeight: number; // how strongly they favor their personal lane offset
  brakeAggression: number; // >1 brakes later / carries more entry speed
  overtakeClear: number; // lateral margin when passing
  draftHunt: boolean; // actively seeks slipstreams on straights
  defendPlayer: boolean; // subtly blocks inside line when player closes behind
  driftAffinity: number; // willingness to throw car sideways in tight bends
  laneSlewRate: number; // m/s lateral lane transition smoothness
  straightSpeedBias: number;
}

export const AI_PERSONALITY_LIST: AiPersonality[] = [
  'apex-hunter',
  'late-braker',
  'slipstreamer',
  'drifter',
  'defensive',
  'wildcard',
];

const PERSONALITY_PROFILES: Record<AiPersonality, PersonalityProfile> = {
  'apex-hunter': {
    apexWeight: 1.0,
    laneBiasWeight: 0.15,
    brakeAggression: 1.01,
    overtakeClear: 3.6,
    draftHunt: false,
    defendPlayer: false,
    driftAffinity: 0.2,
    laneSlewRate: 5.5,
    straightSpeedBias: 1.0,
  },
  'late-braker': {
    apexWeight: 0.82,
    laneBiasWeight: 0.35,
    brakeAggression: 1.09,
    overtakeClear: 3.1,
    draftHunt: true,
    defendPlayer: false,
    driftAffinity: 0.55,
    laneSlewRate: 6.5,
    straightSpeedBias: 0.995,
  },
  slipstreamer: {
    apexWeight: 0.78,
    laneBiasWeight: 0.3,
    brakeAggression: 0.99,
    overtakeClear: 3.4,
    draftHunt: true,
    defendPlayer: false,
    driftAffinity: 0.35,
    laneSlewRate: 5.2,
    straightSpeedBias: 1.02,
  },
  drifter: {
    apexWeight: 0.72,
    laneBiasWeight: 0.45,
    brakeAggression: 1.04,
    overtakeClear: 3.8,
    draftHunt: false,
    defendPlayer: false,
    driftAffinity: 1.0,
    laneSlewRate: 6.0,
    straightSpeedBias: 0.99,
  },
  defensive: {
    apexWeight: 0.85,
    laneBiasWeight: 0.25,
    brakeAggression: 1.0,
    overtakeClear: 3.7,
    draftHunt: false,
    defendPlayer: true,
    driftAffinity: 0.3,
    laneSlewRate: 4.8,
    straightSpeedBias: 1.005,
  },
  wildcard: {
    apexWeight: 0.55,
    laneBiasWeight: 0.7,
    brakeAggression: 1.06,
    overtakeClear: 3.3,
    draftHunt: true,
    defendPlayer: false,
    driftAffinity: 0.8,
    laneSlewRate: 5.8,
    straightSpeedBias: 1.025,
  },
};

interface TrafficCorridorScan {
  leftCorridor: number;
  rightCorridor: number;
  boxedInBlocker: CarState | null;
  boxedInDs: number;
  quarterHookTarget: CarState | null;
}

function scanAiTrafficCorridor(
  car: CarState,
  allCars: CarState[],
  spline: TrackSpline,
  maxSafeOffset: number,
): TrafficCorridorScan {
  let leftCorridor = -maxSafeOffset;
  let rightCorridor = maxSafeOffset;
  let boxedInBlocker: CarState | null = null;
  let boxedInDs = 14.0;
  let quarterHookTarget: CarState | null = null;

  for (let i = 0; i < allCars.length; i++) {
    const other = allCars[i];
    if (other.index === car.index) continue;
    const ds = spline.deltaS(car.s, other.s); // >0 means other is ahead of car
    const dd = other.d - car.d; // >0 means other is to the right of car
    const closingSpeed = Math.max(0, car.vLong - other.vLong);

    // Detect if our front bumper is accidentally hooking a rival's rear quarter panel (the PIT pocket!)
    if (ds > 1.0 && ds < 4.9 && Math.abs(dd) < 2.55 && car.vLong >= other.vLong - 2.5) {
      quarterHookTarget = other;
    }

    // 1. Wheel-to-wheel / quarter-panel / fast-mirror overlap envelope (carLength=4.45m, carWidth=2.1m)
    const closingAhead = Math.max(0, car.vLong - other.vLong);
    const closingBehind = Math.max(0, other.vLong - car.vLong);
    const sideAhead = 8.2 + Math.min(10.0, closingAhead * 0.55);
    const sideBehind = -6.5 - Math.min(11.0, closingBehind * 0.55);
    const isSideBySide = ds > -6.5 && ds < 8.2 && Math.abs(dd) < 5.2;
    const isDiagonalApproach =
      ((ds >= 8.2 && ds < sideAhead) || (ds <= -6.5 && ds > sideBehind)) &&
      Math.abs(dd) >= 1.5 &&
      Math.abs(dd) < 4.8;

    if (isSideBySide || isDiagonalApproach) {
      // Predictive lateral position (0.3s lookahead) catches simultaneous double-merges before bumpers touch!
      const otherVr = -other.vLong * Math.sin(other.psi) + other.vLat * Math.cos(other.psi);
      const predOtherD = other.d + clamp(otherVr * 0.3, -1.6, 1.6);
      const effectiveOtherD =
        dd < 0 ? Math.max(other.d, predOtherD) : Math.min(other.d, predOtherD);
      // Required lateral center-to-center spacing (2.1m width + 1.1m clean racing room)
      const clearance = 3.2;
      if (dd < 0) {
        leftCorridor = Math.max(leftCorridor, effectiveOtherD + clearance);
      } else if (dd > 0) {
        rightCorridor = Math.min(rightCorridor, effectiveOtherD - clearance);
      }
    }

    // 2. Immediate bumper-to-bumper collision prevention (only when genuinely closing inside 8.5m!)
    const brakeWindow = 7.2 + Math.min(4.5, closingSpeed * 0.28);
    if (ds > 4.0 && ds < brakeWindow && Math.abs(dd) < 2.25 && other.vLong < car.vLong - 2.0) {
      if (ds < boxedInDs) {
        boxedInDs = ds;
        boxedInBlocker = other;
      }
    }
  }

  return { leftCorridor, rightCorridor, boxedInBlocker, boxedInDs, quarterHookTarget };
}

function isAiLaneOccupied(
  car: CarState,
  allCars: CarState[],
  spline: TrackSpline,
  candLane: number,
): boolean {
  for (let i = 0; i < allCars.length; i++) {
    const other = allCars[i];
    if (other.index === car.index) continue;
    const ds = spline.deltaS(car.s, other.s);
    const closingAhead = Math.max(0, car.vLong - other.vLong);
    const closingBehind = Math.max(0, other.vLong - car.vLong);
    const minDs = -6.8 - Math.min(10.0, closingBehind * 0.5);
    const maxDs = 13.5 + Math.min(10.0, closingAhead * 0.6);
    if (ds > minDs && ds < maxDs) {
      const otherVr = -other.vLong * Math.sin(other.psi) + other.vLat * Math.cos(other.psi);
      const predD = other.d + clamp(otherVr * 0.35, -1.8, 1.8);
      if (Math.abs(other.d - candLane) < 3.1 || Math.abs(predD - candLane) < 3.1) {
        return true;
      }
    }
  }
  return false;
}

function findAheadBlocker(
  car: CarState,
  allCars: CarState[],
  spline: TrackSpline,
): CarState | null {
  let blocker: CarState | null = null;
  let closestDs = 24.0;
  for (let i = 0; i < allCars.length; i++) {
    const other = allCars[i];
    if (other.index === car.index) continue;
    const ds = spline.deltaS(car.s, other.s);
    if (ds > 3.5 && ds < closestDs) {
      const dd = Math.abs(other.d - car.d);
      const isClosing =
        other.vLong < car.vLong - 0.8 || (ds < 9.0 && other.vLong < car.vLong + 0.15);
      if (dd < 2.65 && isClosing) {
        closestDs = ds;
        blocker = other;
      }
    }
  }
  return blocker;
}

function updateAiStrategicLane(
  car: CarState,
  allCars: CarState[],
  playerCar: CarState | null,
  spline: TrackSpline,
  sample: ReturnType<TrackSpline['sampleAtS']>,
  prof: PersonalityProfile,
  targetNear: ReturnType<TrackSpline['getAiTargetAtS']>,
  maxSafeOffset: number,
  dt: number,
): void {
  car.aiLaneTimer -= dt;
  if (car.aiLaneTimer > 0) return;

  // Hold 2-wide formation off the standing start (before crossing s=0 on Lap 0) unless passing a truly slower starter
  let chosenLane =
    car.lap === 0 && car.totalProgress < -2
      ? car.d
      : targetNear.offset * prof.apexWeight + car.aiPreferredLane * prof.laneBiasWeight;
  let nextDelay = car.lap === 0 ? 0.55 : 0.6 + (car.index % 5) * 0.14;

  // 1. Check for a genuinely slower car directly blocking ahead (NEVER treat same-speed grid launches as blockers!)
  const blocker = findAheadBlocker(car, allCars, spline);

  if (blocker) {
    // Evaluate both sides with mirror checks so we never swerve blindly into an adjacent rival
    const passMargin = Math.max(3.35, prof.overtakeClear);
    const candRight = clamp(blocker.d + passMargin, -maxSafeOffset, maxSafeOffset);
    const candLeft = clamp(blocker.d - passMargin, -maxSafeOffset, maxSafeOffset);
    const rightValid =
      maxSafeOffset - blocker.d >= 2.95 && !isAiLaneOccupied(car, allCars, spline, candRight);
    const leftValid =
      maxSafeOffset + blocker.d >= 2.95 && !isAiLaneOccupied(car, allCars, spline, candLeft);

    if (rightValid && leftValid) {
      const roomRight = maxSafeOffset - blocker.d;
      const roomLeft = maxSafeOffset + blocker.d;
      chosenLane = roomRight >= roomLeft ? candRight : candLeft;
      nextDelay = 1.05;
    } else if (rightValid) {
      chosenLane = candRight;
      nextDelay = 1.05;
    } else if (leftValid) {
      chosenLane = candLeft;
      nextDelay = 1.05;
    } else {
      // Both sides currently occupied in dense pack: hold our clean lane and re-check shortly!
      chosenLane = car.d;
      nextDelay = 0.3;
    }
  } else if (prof.defendPlayer && playerCar && !playerCar.finished && car.lap >= 1) {
    // Defensive veteran smoothly covers the player's lane when player closes within 22m behind
    const dsBehind = spline.deltaS(playerCar.s, car.s);
    if (dsBehind > 4 && dsBehind < 22 && Math.abs(sample.curvature) < 0.008) {
      chosenLane = clamp(
        playerCar.d * 0.7 + targetNear.offset * 0.3,
        -maxSafeOffset * 0.85,
        maxSafeOffset * 0.85,
      );
      nextDelay = 0.85;
    }
  } else if (prof.draftHunt && Math.abs(sample.curvature) < 0.0045 && car.lap >= 1) {
    // Slipstreamer tucks cleanly into the wake of a rival 12..34m ahead on straights
    for (let i = 0; i < allCars.length; i++) {
      const other = allCars[i];
      if (other.index === car.index) continue;
      const ds = spline.deltaS(car.s, other.s);
      if (ds > 12 && ds < 34 && Math.abs(other.d - car.d) < 4.5) {
        chosenLane = other.d;
        nextDelay = 0.9;
        break;
      }
    }
  }

  car.aiTargetLane = clamp(chosenLane, -maxSafeOffset, maxSafeOffset);
  car.aiLaneTimer = nextDelay;
}

function avoidAiSplitDividers(
  car: CarState,
  spline: TrackSpline,
  sFrac: number,
  splitDividers: NonNullable<NonNullable<TrackSpline['def']['stuntFeatures']>['splitDividers']>,
  safeTargetLane: number,
  maxSafeOffset: number,
): number {
  const L = spline.totalLength;
  const sLookFrac = spline.wrapS(car.s + clamp(car.speed * 0.72, 24, 62)) / L;
  let lane = safeTargetLane;
  for (let i = 0; i < splitDividers.length; i++) {
    const div = splitDividers[i];
    const uNow = fracRangeProgress(sFrac, div.startFrac, div.endFrac);
    const uLook = fracRangeProgress(sLookFrac, div.startFrac, div.endFrac);
    if (uNow >= 0 || uLook >= 0) {
      const effHw = evalSplitDividerHalfWidth(div, Math.max(0.25, uNow >= 0 ? uNow : uLook)) + 2.35;
      // Deterministic split choice per car index/personality so pack fans out thrillingly across BOTH branches!
      const preferRight =
        uNow >= 0
          ? car.d >= div.dCenter
          : (car.index + i) % 2 === 0 ||
            car.aiPersonality === 'wildcard' ||
            car.aiPersonality === 'drifter';
      if (preferRight) {
        const minD = div.dCenter + effHw;
        const maxD = Math.max(minD + 0.5, maxSafeOffset);
        lane = clamp(lane, minD, maxD);
      } else {
        const maxD = div.dCenter - effHw;
        const minD = Math.min(maxD - 0.5, -maxSafeOffset);
        lane = clamp(lane, minD, maxD);
      }
    }
  }
  return lane;
}

function navigateAiPadsRampsGaps(
  stuntF: NonNullable<TrackSpline['def']['stuntFeatures']>,
  sFrac: number,
  L: number,
  halfWidth: number,
  leftCorridor: number,
  rightCorridor: number,
  safeTargetLane: number,
  stuntForceFullThrottle: boolean,
): { safeTargetLane: number; stuntForceFullThrottle: boolean } {
  let lane = safeTargetLane;
  let forceThrottle = stuntForceFullThrottle;

  if (stuntF.boostPads) {
    for (let i = 0; i < stuntF.boostPads.length; i++) {
      const pad = stuntF.boostPads[i];
      const distAhead = deltaFrac(sFrac, pad.startFrac) * L;
      if ((distAhead > 0 && distAhead < 44) || isFracInRange(sFrac, pad.startFrac, pad.endFrac)) {
        if (Math.abs(lane - pad.dCenter) < pad.halfWidth + 4.0) {
          lane = clamp(pad.dCenter, leftCorridor, rightCorridor);
        }
        forceThrottle = true;
      }
    }
  }
  if (stuntF.ramps) {
    for (let i = 0; i < stuntF.ramps.length; i++) {
      const r = stuntF.ramps[i];
      const distAhead = deltaFrac(sFrac, r.startFrac) * L;
      if ((distAhead > -6 && distAhead < 50) || isFracInRange(sFrac, r.startFrac, r.endFrac)) {
        // Aim straight onto full-width jump ramps so AI clears chasm gaps cleanly!
        if (r.halfWidth >= halfWidth * 0.55) {
          lane = clamp(r.dCenter, -halfWidth * 0.55, halfWidth * 0.55);
          forceThrottle = true;
        }
      }
    }
  }
  if (stuntF.gaps) {
    for (let i = 0; i < stuntF.gaps.length; i++) {
      const gap = stuntF.gaps[i];
      const distAhead = deltaFrac(sFrac, gap.startFrac) * L;
      if ((distAhead > -12 && distAhead < 65) || isFracInRange(sFrac, gap.startFrac, gap.endFrac)) {
        forceThrottle = true;
      }
    }
  }

  return { safeTargetLane: lane, stuntForceFullThrottle: forceThrottle };
}

function avoidAiDrawbridges(
  car: CarState,
  drawbridges: NonNullable<NonNullable<TrackSpline['def']['stuntFeatures']>['drawbridges']>,
  sFrac: number,
  L: number,
  halfWidth: number,
  raceTimeSec: number,
  safeTargetLane: number,
  stuntForceFullThrottle: boolean,
): { safeTargetLane: number; stuntForceFullThrottle: boolean } {
  let lane = safeTargetLane;
  let forceThrottle = stuntForceFullThrottle;

  // 3. Timed Drawbridges: launch on flat/rising leaf, or duck onto side bypass when bridge is near peak!
  for (let i = 0; i < drawbridges.length; i++) {
    const db = drawbridges[i];
    const distAhead = deltaFrac(sFrac, db.startFrac) * L;
    if ((distAhead > 0 && distAhead < 68) || isFracInRange(sFrac, db.startFrac, db.endFrac)) {
      const etaSec = Math.max(0, distAhead) / Math.max(25, car.vLong);
      const predOpen = evalDrawbridgeOpenFactor(db, raceTimeSec + etaSec);
      if (predOpen > 0.72 && db.bypassSide) {
        const bw = db.bypassWidth ?? 5.5;
        lane = db.bypassSide === 'left' ? -halfWidth + bw * 0.48 : halfWidth - bw * 0.48;
      } else {
        forceThrottle = true;
      }
    }
  }

  return { safeTargetLane: lane, stuntForceFullThrottle: forceThrottle };
}

function avoidAiSweepers(
  car: CarState,
  hazards: NonNullable<NonNullable<TrackSpline['def']['stuntFeatures']>['hazards']>,
  sFrac: number,
  L: number,
  maxSafeOffset: number,
  raceTimeSec: number,
  safeTargetLane: number,
): number {
  let lane = safeTargetLane;

  // 4. Moving Sweeper Hazards: dodge around predicted sweeper bar position!
  for (let i = 0; i < hazards.length; i++) {
    const hz = hazards[i];
    if (hz.kind !== 'sweeper') continue;
    const distAhead = deltaFrac(sFrac, hz.sFrac) * L;
    if (distAhead > 2 && distAhead < 52) {
      const etaSec = distAhead / Math.max(25, car.vLong);
      const predSwD = evalSweeperCenterD(hz, raceTimeSec + etaSec);
      const clearNeeded = hz.barHalfWidth + 2.6;
      if (Math.abs(lane - predSwD) < clearNeeded) {
        const goRight = predSwD <= 0;
        lane = clamp(
          goRight ? predSwD + clearNeeded : predSwD - clearNeeded,
          -maxSafeOffset,
          maxSafeOffset,
        );
      }
    }
  }

  return lane;
}

function computeAiHazardAvoidance(
  car: CarState,
  spline: TrackSpline,
  sample: ReturnType<TrackSpline['sampleAtS']>,
  initialLane: number,
  leftCorridor: number,
  rightCorridor: number,
  maxSafeOffset: number,
  raceTimeSec: number,
): { safeTargetLane: number; stuntForceFullThrottle: boolean } {
  let safeTargetLane = initialLane;
  let stuntForceFullThrottle = false;
  if (!spline.hasStuntFeatures) {
    return { safeTargetLane, stuntForceFullThrottle };
  }

  const L = spline.totalLength;
  const sFrac = car.s / L;
  const stuntF = spline.def.stuntFeatures;

  // Floor it entering & riding 360° vertical loops!
  const aheadLoopSmp = spline.sampleAtS(car.s + 38);
  if (sample.isLoop || aheadLoopSmp.isLoop) {
    stuntForceFullThrottle = true;
    safeTargetLane = clamp(safeTargetLane, -sample.halfWidth * 0.55, sample.halfWidth * 0.55);
  }

  if (stuntF) {
    // 1. Split Divider Islands: pick a clean left/right branch early & clamp corridor cleanly outside the island!
    if (stuntF.splitDividers) {
      safeTargetLane = avoidAiSplitDividers(
        car,
        spline,
        sFrac,
        stuntF.splitDividers,
        safeTargetLane,
        maxSafeOffset,
      );
    }

    // 2. Boost Pads & Kicker Ramps ahead: hunt boost pads and hold full throttle over jump ramps & chasm gaps!
    const padsRes = navigateAiPadsRampsGaps(
      stuntF,
      sFrac,
      L,
      sample.halfWidth,
      leftCorridor,
      rightCorridor,
      safeTargetLane,
      stuntForceFullThrottle,
    );
    safeTargetLane = padsRes.safeTargetLane;
    stuntForceFullThrottle = padsRes.stuntForceFullThrottle;

    // 3. Timed Drawbridges
    if (stuntF.drawbridges) {
      const dbRes = avoidAiDrawbridges(
        car,
        stuntF.drawbridges,
        sFrac,
        L,
        sample.halfWidth,
        raceTimeSec,
        safeTargetLane,
        stuntForceFullThrottle,
      );
      safeTargetLane = dbRes.safeTargetLane;
      stuntForceFullThrottle = dbRes.stuntForceFullThrottle;
    }

    // 4. Moving Sweeper Hazards
    if (stuntF.hazards) {
      safeTargetLane = avoidAiSweepers(
        car,
        stuntF.hazards,
        sFrac,
        L,
        maxSafeOffset,
        raceTimeSec,
        safeTargetLane,
      );
    }
  }

  return { safeTargetLane, stuntForceFullThrottle };
}

function computeAiSpinRecovery(
  car: CarState,
  spline: TrackSpline,
  sample: ReturnType<TrackSpline['sampleAtS']>,
  dt: number,
): DriverInput {
  const speedMag = Math.hypot(car.vLong, car.vLat);
  if (car.spinFactor > 0.35 && speedMag > 16) {
    // Instinctive counter-steer against active spin rotation + light braking to bleed slide energy
    const counter = clamp(-Math.sign(car.yawVel || car.slipAngle) * 0.9, -1, 1);
    car.aiLastSteer = counter;
    return { throttle: 0.0, brake: 0.65, steer: counter, drift: false };
  }
  // Crisp low-speed J-turn back toward track forward (prevents getting wedged nose-first against barriers)
  const turnDir = car.psi >= 0 ? -1 : 1;
  car.aiLastSteer = turnDir;
  if (speedMag < 18 && Math.abs(car.psi) > 0.95) {
    car.yawVel += (turnDir * 3.8 - car.yawVel) * Math.min(1, dt * 8.0);
    const wallLimit = sample.halfWidth + spline.def.wallOffset - 0.9;
    if (Math.abs(car.d) > wallLimit) {
      car.d -= Math.sign(car.d) * 4.0 * dt;
    }
    return { throttle: 0.35, brake: 0.0, steer: turnDir, drift: false };
  }
  return { throttle: 0.65, brake: 0.0, steer: turnDir, drift: false };
}

function computeAiSteering(
  car: CarState,
  spline: TrackSpline,
  sample: ReturnType<TrackSpline['sampleAtS']>,
  lookaheadDist: number,
  yieldUrgent: boolean,
  dt: number,
): { steer: number; surfGripEff: number } {
  const speedSafe = Math.max(12, Math.abs(car.vLong));
  const lateralErr = car.aiSmoothLane - car.d;
  const mergeDist = clamp(24 + speedSafe * 0.46, 24, 62) * (yieldUrgent ? 0.58 : 1.0);
  const desiredTravelPsi = clamp(Math.atan2(-lateralErr, mergeDist), -0.36, 0.36);

  const actualTravelPsi = wrapAng(car.psi - car.slipAngle);
  const psiErr = wrapAng(desiredTravelPsi - actualTravelPsi);
  const curvatureFF = sample.curvature * speedSafe;
  // Counter-steer damping term on slipAngle lets AI organically catch minor rear-quarter bumps!
  const desiredYawVel = curvatureFF + psiErr * 2.25 - car.slipAngle * 0.72;

  // Match the real front-tire grip-limited yaw authority (including aero downforce & road surface)
  const surfNow = getActiveSurfaceAtS(spline.def, car.s, spline.totalLength);
  const surfAhead = getActiveSurfaceAtS(spline.def, car.s + lookaheadDist, spline.totalLength);
  const offAff = computeOffroadAffinity(car.spec.offroadGrip);
  const surfGripNow =
    surfNow === 'gravel' ? 0.6 + offAff * 0.38 : surfNow === 'ice' ? 0.52 + offAff * 0.36 : 1.0;
  const surfGripAhead =
    surfAhead === 'gravel' ? 0.6 + offAff * 0.38 : surfAhead === 'ice' ? 0.52 + offAff * 0.36 : 1.0;
  const surfGripEff = Math.min(surfGripNow, surfGripAhead);
  const vNorm = speedSafe / 80.0;
  const aeroLoad = car.spec.downforce * vNorm * vNorm * 0.54;
  const estFrontLatCap =
    56.0 * car.spec.grip * surfGripNow * (1.0 + aeroLoad) * (0.56 + car.frontLoadBias * 0.92);
  const maxYawAvail = Math.max(
    0.45,
    Math.min(2.2, (estFrontLatCap / Math.max(17.0, speedSafe)) * 1.12),
  );
  const rawSteer = (desiredYawVel + (desiredYawVel - car.yawVel) * 0.24) / maxYawAvail;

  // Low-pass filter AI steering (like smooth human hands on a wheel)
  const clampedSteer = clamp(rawSteer, -1, 1);
  car.aiLastSteer += (clampedSteer - car.aiLastSteer) * Math.min(1, dt * 10.5);
  return { steer: car.aiLastSteer, surfGripEff };
}

function computeAiPaceAndControls(params: {
  car: CarState;
  playerCar: CarState | null;
  sample: ReturnType<TrackSpline['sampleAtS']>;
  diffCfg: { base: number; rubberBand: number; catchupMax: number };
  prof: PersonalityProfile;
  targetNear: ReturnType<TrackSpline['getAiTargetAtS']>;
  targetAhead: ReturnType<TrackSpline['getAiTargetAtS']>;
  surfGripEff: number;
  boxedInBlocker: CarState | null;
  boxedInDs: number;
  quarterHookTarget: CarState | null;
  stuntForceFullThrottle: boolean;
  steer: number;
}): DriverInput {
  const {
    car,
    playerCar,
    sample,
    diffCfg,
    prof,
    targetNear,
    targetAhead,
    surfGripEff,
    boxedInBlocker,
    boxedInDs,
    quarterHookTarget,
    stuntForceFullThrottle,
    steer,
  } = params;

  // Competitive pace modulation
  let paceMult = diffCfg.base * car.aiSkill * prof.straightSpeedBias;
  if (playerCar && !playerCar.finished && !car.finished) {
    const gapToPlayer = car.totalProgress - playerCar.totalProgress;
    if (gapToPlayer > 110) {
      paceMult -= diffCfg.rubberBand * clamp((gapToPlayer - 110) / 140, 0, 1);
    } else if (gapToPlayer < -55) {
      paceMult += diffCfg.catchupMax * clamp((-gapToPlayer - 55) / 120, 0, 1);
    }
  }

  // Scale cornering speed limit by each chassis' real grip, aero downforce & active surface envelope
  const gripSpeedBonus = Math.sqrt(car.spec.grip * surfGripEff * (1.0 + car.spec.downforce * 0.22));
  const cornerCap =
    Math.min(targetNear.speed, targetAhead.speed) *
    gripSpeedBonus *
    car.aiBrakingMargin *
    prof.brakeAggression;
  let desiredSpeed = Math.min(
    car.spec.topSpeed * paceMult,
    cornerCap * clamp(paceMult * 1.03, 0.86, 1.12),
  );

  // If a slower car is directly ahead and we haven't cleared their rear bumper laterally yet,
  // lift off slightly instead of punting their rear quarter panel (only when truly close!)
  if (boxedInBlocker && boxedInDs < 9.5) {
    const gapFactor = clamp((boxedInDs - 4.7) / 4.8, 0, 1);
    const matchSpeed = Math.max(12, boxedInBlocker.vLong + gapFactor * 4.0);
    desiredSpeed = Math.min(desiredSpeed, matchSpeed);
  }
  // If our front bumper accidentally grazed a rival's rear quarter panel, feather throttle for a split second
  // so AI releases pressure instead of accidentally following through a full police PIT maneuver!
  if (quarterHookTarget) {
    desiredSpeed = Math.min(desiredSpeed, Math.max(10, quarterHookTarget.vLong - 2.0));
  }

  let throttle = 1.0;
  let brake = 0.0;
  if (!stuntForceFullThrottle) {
    if (car.vLong > desiredSpeed + 4.5) {
      throttle = 0.0;
      brake = clamp((car.vLong - desiredSpeed) / 15.0, 0.22, 0.95);
    } else if (car.vLong > desiredSpeed + 0.8) {
      throttle = 0.42;
    }
  }

  // Personality-driven drifting on sharp corners (drifters & wildcards throw stylish slides!)
  const driftThreshold = 0.021 - prof.driftAffinity * 0.007;
  const drift =
    prof.driftAffinity > 0.3 &&
    Math.abs(steer) > 0.56 &&
    Math.abs(sample.curvature) > driftThreshold &&
    car.vLong > 42;

  return { throttle, brake, steer, drift };
}

/**
 * Critically-damped PD + curvature-feedforward AI driver with distinct randomized personalities.
 * Produces smooth, wobble-free racing lines while creating varied overtakes, slipstream hunts,
 * defensive blocks, and late-braking dives across the pack.
 */
export function computeAiInput(
  car: CarState,
  allCars: CarState[],
  playerCar: CarState | null,
  spline: TrackSpline,
  difficulty: Difficulty,
  dt: number,
  raceTimeSec = 0,
  damageEnabled = false,
): DriverInput {
  const diffCfg = DIFFICULTY_PACE[difficulty];
  const prof = PERSONALITY_PROFILES[car.aiPersonality];
  const sample = spline.sampleAtS(car.s);
  const lookaheadDist = clamp(22 + car.speed * 0.52, 22, 68);
  const targetAhead = spline.getAiTargetAtS(car.s + lookaheadDist);
  const targetNear = spline.getAiTargetAtS(car.s + 18);
  const maxSafeOffset = sample.halfWidth - 2.0;

  // Side-by-side & diagonal-closure mirror awareness
  const { leftCorridor, rightCorridor, boxedInBlocker, boxedInDs, quarterHookTarget } =
    scanAiTrafficCorridor(car, allCars, spline, maxSafeOffset);

  // Periodic strategic lane choice (never flickers frame-to-frame!)
  updateAiStrategicLane(
    car,
    allCars,
    playerCar,
    spline,
    sample,
    prof,
    targetNear,
    maxSafeOffset,
    dt,
  );

  // Enforce continuous wheel-to-wheel safe corridor without mutating strategic intent
  const corridorLane =
    leftCorridor > rightCorridor
      ? // Squeezed 3-wide: calmly split the exact center of the gap!
        clamp((leftCorridor + rightCorridor) * 0.5, -maxSafeOffset, maxSafeOffset)
      : clamp(car.aiTargetLane, leftCorridor, rightCorridor);

  // Stunt track AI navigation (split divider islands, boost pads, drawbridges, chasm ramps, sweepers)
  const { safeTargetLane: hazardSafeLane, stuntForceFullThrottle } = computeAiHazardAvoidance(
    car,
    spline,
    sample,
    corridorLane,
    leftCorridor,
    rightCorridor,
    maxSafeOffset,
    raceTimeSec,
  );
  const pitLane = getAiPitLaneOverride(car, spline, damageEnabled);
  const safeTargetLane =
    pitLane !== null
      ? Math.max(leftCorridor, Math.min(pitLane, sample.halfWidth + 0.25))
      : hazardSafeLane;

  // Smoothly slew the tracked lane position so lane changes sweep gracefully without jerking.
  // Never let aiSmoothLane run >2.5m ahead of actual car.d (prevents stale lag when yielding to a rival!).
  const yieldUrgent = car.d < leftCorridor - 0.15 || car.d > rightCorridor + 0.15;
  if (yieldUrgent && Math.sign(safeTargetLane - car.d) !== Math.sign(car.aiSmoothLane - car.d)) {
    car.aiSmoothLane = car.d;
  } else {
    car.aiSmoothLane = clamp(car.aiSmoothLane, car.d - 2.6, car.d + 2.6);
  }
  const laneDiff = safeTargetLane - car.aiSmoothLane;
  const maxLaneStep = prof.laneSlewRate * (yieldUrgent ? 2.4 : 1.0) * dt;
  if (Math.abs(laneDiff) <= maxLaneStep) {
    car.aiSmoothLane = safeTargetLane;
  } else {
    car.aiSmoothLane += Math.sign(laneDiff) * maxLaneStep;
  }

  // Spinout & backwards/wall recovery: counter-steer into active spins; if ended facing >60° off-axis, J-turn cleanly!
  if (car.spinFactor > 0.35 || Math.abs(car.psi) > 1.05) {
    return computeAiSpinRecovery(car, spline, sample, dt);
  }

  // Critically-damped PD + curvature-feedforward controller tracking ACTUAL travel direction
  const { steer, surfGripEff } = computeAiSteering(
    car,
    spline,
    sample,
    lookaheadDist,
    yieldUrgent,
    dt,
  );

  return computeAiPaceAndControls({
    car,
    playerCar,
    sample,
    diffCfg,
    prof,
    targetNear,
    targetAhead,
    surfGripEff,
    boxedInBlocker,
    boxedInDs,
    quarterHookTarget,
    stuntForceFullThrottle,
    steer,
  });
}
