import { TrackSpline } from './spline';
import { computeOffroadAffinity, getActiveSurfaceAtS } from './surface';
import type { AiPersonality, CarState, Difficulty, DriverInput } from './types';

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

const DIFFICULTY_PACE: Record<Difficulty, { base: number; rubberBand: number; catchupMax: number }> = {
  novice: { base: 0.90, rubberBand: 0.05, catchupMax: 0.065 },
  pro: { base: 0.98, rubberBand: 0.045, catchupMax: 0.08 },
  ace: { base: 1.035, rubberBand: 0.03, catchupMax: 0.09 },
};

interface PersonalityProfile {
  apexWeight: number;      // how closely they hug the geometric racing line
  laneBiasWeight: number;  // how strongly they favor their personal lane offset
  brakeAggression: number; // >1 brakes later / carries more entry speed
  overtakeClear: number;   // lateral margin when passing
  draftHunt: boolean;      // actively seeks slipstreams on straights
  defendPlayer: boolean;   // subtly blocks inside line when player closes behind
  driftAffinity: number;   // willingness to throw car sideways in tight bends
  laneSlewRate: number;    // m/s lateral lane transition smoothness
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
): DriverInput {
  const diffCfg = DIFFICULTY_PACE[difficulty];
  const prof = PERSONALITY_PROFILES[car.aiPersonality];
  const sample = spline.sampleAtS(car.s);
  const lookaheadDist = clamp(22 + car.speed * 0.52, 22, 68);
  const targetAhead = spline.getAiTargetAtS(car.s + lookaheadDist);
  const targetNear = spline.getAiTargetAtS(car.s + 18);
  const maxSafeOffset = sample.halfWidth - 2.0;

  // Periodic strategic lane choice (never flickers frame-to-frame!)
  car.aiLaneTimer -= dt;
  if (car.aiLaneTimer <= 0) {
    let chosenLane = targetNear.offset * prof.apexWeight + car.aiPreferredLane * prof.laneBiasWeight;
    let nextDelay = 0.6 + (car.index % 5) * 0.14;

    // 1. Check for a slower car directly blocking ahead
    let blocker: CarState | null = null;
    let closestDs = 24.0;
    for (let i = 0; i < allCars.length; i++) {
      const other = allCars[i];
      if (other.index === car.index) continue;
      const ds = spline.deltaS(car.s, other.s);
      if (ds > 2.5 && ds < closestDs) {
        const dd = Math.abs(other.d - car.d);
        if (dd < 2.8 && other.speed < car.speed + 2.5) {
          closestDs = ds;
          blocker = other;
        }
      }
    }

    if (blocker) {
      // Pick the cleaner open side with plenty of clearance and commit for ~1.1s
      const roomRight = maxSafeOffset - blocker.d;
      const roomLeft = maxSafeOffset + blocker.d;
      const goRight = roomRight >= roomLeft;
      chosenLane = blocker.d + (goRight ? prof.overtakeClear : -prof.overtakeClear);
      nextDelay = 1.05;
    } else if (prof.defendPlayer && playerCar && !playerCar.finished) {
      // Defensive veteran smoothly covers the player's lane when player closes within 22m behind
      const dsBehind = spline.deltaS(playerCar.s, car.s);
      if (dsBehind > 4 && dsBehind < 22 && Math.abs(sample.curvature) < 0.008) {
        chosenLane = clamp(playerCar.d * 0.7 + targetNear.offset * 0.3, -maxSafeOffset * 0.85, maxSafeOffset * 0.85);
        nextDelay = 0.85;
      }
    } else if (prof.draftHunt && Math.abs(sample.curvature) < 0.0045) {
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

  // Smoothly slew the tracked lane position so lane changes sweep gracefully without jerking
  const laneDiff = car.aiTargetLane - car.aiSmoothLane;
  const maxLaneStep = prof.laneSlewRate * dt;
  if (Math.abs(laneDiff) <= maxLaneStep) {
    car.aiSmoothLane = car.aiTargetLane;
  } else {
    car.aiSmoothLane += Math.sign(laneDiff) * maxLaneStep;
  }

  // Critically-damped PD + curvature-feedforward controller tracking ACTUAL travel direction
  // (car.psi - car.slipAngle) so AI naturally counter-steers real slides and executes clean spin recovery!
  const wrapAng = (a: number): number => {
    const twoPi = Math.PI * 2;
    return ((((a + Math.PI) % twoPi) + twoPi) % twoPi) - Math.PI;
  };

  // Spinout & backwards/wall recovery: counter-steer into active spins; if ended facing >60° off-axis, J-turn cleanly!
  if (car.spinFactor > 0.35 || Math.abs(car.psi) > 1.05) {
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

  const speedSafe = Math.max(12, Math.abs(car.vLong));
  const lateralErr = car.aiSmoothLane - car.d;
  const mergeDist = clamp(24 + speedSafe * 0.46, 24, 62);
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
    surfNow === 'gravel' ? 0.60 + offAff * 0.38 : surfNow === 'ice' ? 0.52 + offAff * 0.36 : 1.0;
  const surfGripAhead =
    surfAhead === 'gravel' ? 0.60 + offAff * 0.38 : surfAhead === 'ice' ? 0.52 + offAff * 0.36 : 1.0;
  const surfGripEff = Math.min(surfGripNow, surfGripAhead);
  const vNorm = speedSafe / 80.0;
  const aeroLoad = car.spec.downforce * vNorm * vNorm * 0.54;
  const estFrontLatCap = 56.0 * car.spec.grip * surfGripNow * (1.0 + aeroLoad) * (0.56 + car.frontLoadBias * 0.92);
  const maxYawAvail = Math.max(0.45, Math.min(2.2, (estFrontLatCap / Math.max(17.0, speedSafe)) * 1.12));
  const rawSteer = (desiredYawVel + (desiredYawVel - car.yawVel) * 0.24) / maxYawAvail;

  // Low-pass filter AI steering (like smooth human hands on a wheel)
  const clampedSteer = clamp(rawSteer, -1, 1);
  car.aiLastSteer += (clampedSteer - car.aiLastSteer) * Math.min(1, dt * 10.5);
  const steer = car.aiLastSteer;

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
    Math.min(targetNear.speed, targetAhead.speed) * gripSpeedBonus * car.aiBrakingMargin * prof.brakeAggression;
  const desiredSpeed = Math.min(
    car.spec.topSpeed * paceMult,
    cornerCap * clamp(paceMult * 1.03, 0.86, 1.12),
  );

  let throttle = 1.0;
  let brake = 0.0;
  if (car.vLong > desiredSpeed + 4.5) {
    throttle = 0.0;
    brake = clamp((car.vLong - desiredSpeed) / 15.0, 0.22, 0.95);
  } else if (car.vLong > desiredSpeed + 0.8) {
    throttle = 0.42;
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
