import { applyCarCollisionDamage, applyWallImpactDamage, stepCarPitRepair } from './damage';
import { detAtan, detAtan2, detCos, detHypot2, detPow, detSin } from './detMath';
import { TrackSpline } from './spline';
import {
  deltaFrac,
  evalCrosswindAccel,
  evalSplitDividerHalfWidth,
  evalSweeperCenterD,
  evalTunnelFactorAtFrac,
  fracRangeProgress,
  isFracInRange,
  sampleStuntDeckAt,
} from './stuntFeatures';
import { computeOffroadAffinity, getActiveSurfaceAtS } from './surface';
import type { ActiveSurfaceKind, CarState, DriverInput, TrackStuntFeatures } from './types';

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function approach(current: number, target: number, rate: number, dt: number): number {
  const diff = target - current;
  const maxStep = rate * dt;
  if (Math.abs(diff) <= maxStep) return target;
  return current + Math.sign(diff) * maxStep;
}

function wrapAngle(a: number): number {
  const twoPi = Math.PI * 2;
  return ((((a + Math.PI) % twoPi) + twoPi) % twoPi) - Math.PI;
}

/**
 * Step a single car's Weighty Arcade 2D rigid-body vehicle dynamics:
 * - True 2D body-frame velocity (vLong, vLat) with exact rotating-frame momentum coupling
 * - Unclamped 360° physical heading `psi` so genuine lever-arm PIT torque can break rear tires loose
 *   past peak slip (~38°-45°) into an emergent, non-scripted physical spinout — and half-slides can be caught!
 * - Soft-peak Pacejka lateral tire curve + friction circle + induced tire-scrub drag
 * - Dynamic longitudinal weight transfer, elevation load & v^2 aero downforce
 * - Heroic Sega-Rally / OutRun 2 controllable power-drifting + spring-damped G-force suspension
 */
// Reusable zero-allocation scratch scalars for stepCarPhysics (synchronous single-threaded)
const _smpCurr = {
  halfWidth: 0,
  bank: 0,
  curvature: 0,
  slope: 0,
  isLoop: false,
  loopRadius: 0,
  upY: 1,
};
const _smpAhead = {
  halfWidth: 0,
  bank: 0,
  curvature: 0,
  slope: 0,
  isLoop: false,
  loopRadius: 0,
  upY: 1,
};
const _smpNext = {
  halfWidth: 0,
  bank: 0,
  curvature: 0,
  slope: 0,
  isLoop: false,
  loopRadius: 0,
  upY: 1,
};
type ScalarSample = typeof _smpCurr;

const _stuntPre = {
  padBoostSpeedBonus: 0,
  padBoostAccelBonus: 0,
  puddleLatMult: 1.0,
  puddleDrag: 0,
  crosswindLatAccel: 0,
  stuntDeckFloorY: 0,
  stuntDeckLaunchVy: 0,
  stuntDeckIsDrawbridge: false,
  stuntOverGap: false,
};

const _surfParams = {
  roadSurfaceLatGrip: 1.0,
  roadSurfaceSpeedCap: 1.0,
  roadSurfaceBrakeScale: 1.0,
  roadSurfaceDrag: 0.0,
  surfaceLatGrip: 1.0,
};

const _latOut = {
  aLatTire: 0,
  normSlip: 0,
};

const _longOut = {
  rawLongAccel: 0,
  effectiveTopSpeed: 0,
  isoSlideLat: 0,
};

function setStuntCallout(car: CarState, text: string, durationSec: number): void {
  car.stuntCallout = text;
  car.stuntCalloutTimer = Math.max(car.stuntCalloutTimer, durationSec);
}

function tickCalloutTimer(car: CarState, dt: number): void {
  if (car.stuntCalloutTimer <= 0) return;
  car.stuntCalloutTimer = Math.max(0, car.stuntCalloutTimer - dt);
  if (car.stuntCalloutTimer <= 0) car.stuntCallout = '';
}

function applyStuntBoostPads(
  car: CarState,
  boostPads: NonNullable<TrackStuntFeatures['boostPads']>,
  sFrac: number,
): void {
  if (car.yOffset >= 1.35) return;
  for (let i = 0; i < boostPads.length; i++) {
    const pad = boostPads[i];
    if (
      isFracInRange(sFrac, pad.startFrac, pad.endFrac) &&
      Math.abs(car.d - pad.dCenter) <= pad.halfWidth + 0.85
    ) {
      const wasActive = car.padBoostTimer > 0.35;
      const dur = pad.duration ?? 1.4;
      const padSpd = pad.boostSpeed ?? 16.0;
      car.padBoostTimer = Math.max(car.padBoostTimer, dur);
      if (!wasActive) {
        car.padImpulse = 1.0;
        // Crisp immediate arcade turbo kick without snapping uncontrollably
        if (car.vLong > 10 && car.vLong < car.spec.topSpeed + padSpd * 0.72) {
          car.vLong = Math.min(car.spec.topSpeed + padSpd * 0.72, car.vLong + 7.5);
        }
        setStuntCallout(car, 'BOOST PAD!', 1.15);
      }
      break;
    }
  }
}

function evaluateStuntPreHazards(
  car: CarState,
  hazards: NonNullable<TrackStuntFeatures['hazards']> | undefined,
  sFrac: number,
  raceTimeSec: number,
): void {
  let hitPuddleNow = false;
  let crosswindLatAccel = 0;
  if (hazards) {
    for (let i = 0; i < hazards.length; i++) {
      const hz = hazards[i];
      if (hz.kind === 'puddle') {
        if (
          car.yOffset < 0.25 &&
          isFracInRange(sFrac, hz.startFrac, hz.endFrac) &&
          Math.abs(car.d - hz.dCenter) <= hz.halfWidth + 0.7
        ) {
          hitPuddleNow = true;
          _stuntPre.puddleLatMult = 0.5;
          _stuntPre.puddleDrag = 5.5;
        }
      } else if (hz.kind === 'crosswind') {
        if (isFracInRange(sFrac, hz.startFrac, hz.endFrac)) {
          crosswindLatAccel += evalCrosswindAccel(hz, raceTimeSec);
        }
      }
    }
  }
  if (hitPuddleNow && !car.inPuddle && car.vLong > 22) {
    car.puddleImpulse = 1.0;
    setStuntCallout(car, 'HYDROPLANE!', 0.95);
  }
  car.inPuddle = hitPuddleNow;
  car.crosswindForce = crosswindLatAccel;
  _stuntPre.crosswindLatAccel = crosswindLatAccel;
}

function evaluateStuntPreStep(
  car: CarState,
  spline: TrackSpline,
  sample: ScalarSample,
  stuntFeatures: TrackStuntFeatures | undefined,
  sFrac: number,
  dt: number,
  raceTimeSec: number,
): void {
  car.smashImpulse = Math.max(0, car.smashImpulse - dt * 5.0);
  car.padImpulse = Math.max(0, car.padImpulse - dt * 4.2);
  car.rampImpulse = Math.max(0, car.rampImpulse - dt * 4.5);
  car.puddleImpulse = Math.max(0, car.puddleImpulse - dt * 4.0);
  if (car.recoveryTimer > 0) car.recoveryTimer = Math.max(0, car.recoveryTimer - dt);
  if (car.stuntCalloutTimer > 0) {
    car.stuntCalloutTimer = Math.max(0, car.stuntCalloutTimer - dt);
    if (car.stuntCalloutTimer <= 0) car.stuntCallout = '';
  }
  if (car.padBoostTimer > 0) {
    car.padBoostTimer = Math.max(0, car.padBoostTimer - dt);
  }

  // 360° vertical loop awareness
  const wasOnLoop = car.onLoop;
  car.onLoop = sample.isLoop;
  if (car.onLoop && !wasOnLoop) {
    setStuntCallout(car, '360° LOOP!', 1.4);
  }

  if (!stuntFeatures) {
    car.inTunnel = 0;
    car.inPuddle = false;
    car.crosswindForce = 0;
    return;
  }

  // Tunnel acoustic/visual blend
  const targetTunnel = evalTunnelFactorAtFrac(stuntFeatures, sFrac);
  car.inTunnel += (targetTunnel - car.inTunnel) * Math.min(1, dt * 10.0);

  // Boost Pads (glowing turbo chevron strips)
  if (stuntFeatures.boostPads) {
    applyStuntBoostPads(car, stuntFeatures.boostPads, sFrac);
  }
  if (car.padBoostTimer > 0) {
    _stuntPre.padBoostSpeedBonus = 16.0;
    _stuntPre.padBoostAccelBonus = 34.0;
  }

  // Deck elevation (kicker ramps, timed hydraulic drawbridges, and chasm gaps)
  const deck = sampleStuntDeckAt(
    stuntFeatures,
    sFrac,
    car.d,
    sample.halfWidth,
    spline.totalLength,
    raceTimeSec,
  );
  _stuntPre.stuntDeckFloorY = deck.floorY;
  _stuntPre.stuntDeckLaunchVy = deck.launchVy;
  _stuntPre.stuntDeckIsDrawbridge = deck.isDrawbridge;
  _stuntPre.stuntOverGap = deck.overGap;

  // Hazards: hydroplane puddles & crosswind gusts (sweepers checked after s/d update)
  evaluateStuntPreHazards(car, stuntFeatures.hazards, sFrac, raceTimeSec);
}

function evaluateSurfaceParams(
  activeSurface: ActiveSurfaceKind,
  offroadAff: number,
  car: CarState,
  puddleLatMult: number,
): void {
  // Surface lateral traction:
  // - Asphalt: full 1.00 grip (aero rails dominate)
  // - Gravel: 0.60..0.98 based on offroadGrip (Rally & Raid 4x4 shred dirt; F1 slides!)
  // - Snow/Ice: 0.52..0.88 based on offroadGrip (wide sweeping slides; 4WD Rally/Raid hook up!)
  let roadSurfaceLatGrip = 1.0;
  let roadSurfaceSpeedCap = 1.0;
  let roadSurfaceBrakeScale = 1.0;
  let roadSurfaceDrag = 0.0;
  if (activeSurface === 'gravel') {
    roadSurfaceLatGrip = 0.6 + offroadAff * 0.38;
    roadSurfaceSpeedCap = 0.72 + offroadAff * 0.28;
    roadSurfaceBrakeScale = 0.78 + offroadAff * 0.2;
    roadSurfaceDrag = (1.0 - offroadAff) * 9.5;
  } else if (activeSurface === 'ice') {
    roadSurfaceLatGrip = 0.52 + offroadAff * 0.36;
    roadSurfaceSpeedCap = 0.76 + offroadAff * 0.24;
    roadSurfaceBrakeScale = 0.7 + offroadAff * 0.24;
    roadSurfaceDrag = (1.0 - offroadAff) * 5.0;
  }

  const surfaceLatGrip =
    (car.offTrack
      ? Math.min(roadSurfaceLatGrip, 0.44 + car.spec.offroadGrip * 0.54)
      : car.onCurb
        ? roadSurfaceLatGrip * 0.94
        : roadSurfaceLatGrip) * puddleLatMult;

  _surfParams.roadSurfaceLatGrip = roadSurfaceLatGrip;
  _surfParams.roadSurfaceSpeedCap = roadSurfaceSpeedCap;
  _surfParams.roadSurfaceBrakeScale = roadSurfaceBrakeScale;
  _surfParams.roadSurfaceDrag = roadSurfaceDrag;
  _surfParams.surfaceLatGrip = surfaceLatGrip;
}

function stepCarDriftState(
  car: CarState,
  input: DriverInput,
  sample: ScalarSample,
  activeSurface: ActiveSurfaceKind,
  absD: number,
  steer: number,
  slipAngle: number,
  spinF: number,
  airborne: boolean,
  dt: number,
): void {
  const spec = car.spec;
  const minDriftSpeed = activeSurface === 'asphalt' ? 24.0 : 18.0;
  const canStartDrift = !car.offTrack || spec.offroadGrip >= 0.8;
  const canKeepDrift = absD <= sample.halfWidth + 3.4 || spec.offroadGrip >= 0.8;
  const counterSteerExit = car.isDrifting && !input.drift && steer * car.driftDir < -0.52;

  const naturalBreakaway =
    !car.isDrifting &&
    spinF < 0.2 &&
    (spec.driftFactor >= 1.08 || activeSurface !== 'asphalt') &&
    Math.abs(slipAngle) > (activeSurface === 'asphalt' ? 0.2 : 0.15) &&
    Math.abs(steer) > 0.52 &&
    Math.sign(steer) === Math.sign(slipAngle);

  const wantsDrift =
    spinF < 0.35 &&
    !airborne &&
    car.vLong >= minDriftSpeed &&
    !counterSteerExit &&
    (car.isDrifting ? canKeepDrift : canStartDrift) &&
    ((input.drift && Math.abs(steer) > 0.12) ||
      (car.isDrifting && input.drift && Math.abs(steer) > 0.04) ||
      (car.isDrifting && steer * car.driftDir > 0.14) ||
      (input.brake > 0.35 && Math.abs(steer) > 0.58) ||
      naturalBreakaway);

  if (wantsDrift) {
    if (!car.isDrifting) {
      car.isDrifting = true;
      car.driftDir = Math.sign(steer) || Math.sign(slipAngle) || 1;
      car.driftTime = 0;
    }
    car.driftTime += dt;
    const insideBias = steer * car.driftDir;
    const targetDriftSlip =
      car.driftDir * (0.22 + clamp(insideBias, -0.65, 1.0) * 0.18) * spec.driftFactor;
    car.driftAngle = approach(car.driftAngle, clamp(targetDriftSlip, -0.54, 0.54), 4.2, dt);
  } else {
    if (car.isDrifting) {
      if (spinF < 0.3 && car.driftTime >= 0.42 && canKeepDrift && car.wallScraping < 0.2) {
        car.boostTimer = clamp(0.52 + car.driftTime * 0.25, 0.55, 1.2);
      }
      car.isDrifting = false;
      car.driftDir = 0;
      car.driftTime = 0;
    }
    car.driftAngle = approach(car.driftAngle, clamp(slipAngle, -0.6, 0.6), 6.5, dt);
  }
}

function stepCarLateralGrip(
  car: CarState,
  steer: number,
  slipAngle: number,
  maxLatAccel: number,
  groundSpeedPrev: number,
  spinF: number,
  airborne: boolean,
  dt: number,
): void {
  const spec = car.spec;
  const peakSlip = car.isDrifting ? 0.28 * spec.driftFactor : 0.135;
  const normSlip = slipAngle / Math.max(0.06, peakSlip);
  const pacejka = detSin(1.26 * detAtan(1.38 * normSlip));
  const driftLatMult = car.isDrifting ? 0.88 : 1.0;
  // As spinF rises (tires skidding broadside/backwards), directional lateral grip falls off into isotropic sliding scrub
  let aLatTire = -maxLatAccel * driftLatMult * pacejka * (1.0 - spinF * 0.78);

  if (!airborne && groundSpeedPrev < 8.5 && spinF < 0.2) {
    const blend = clamp(groundSpeedPrev / 8.5, 0, 1);
    const staticDamp = clamp(-car.vLat * 15.0, -maxLatAccel, maxLatAccel);
    aLatTire = staticDamp * (1 - blend) + aLatTire * blend;
  }

  const massNorm = spec.massKg / 1100.0;
  const inertiaResponse = 1.0 / detPow(massNorm, 0.42);
  const lowSpeedScale = clamp(groundSpeedPrev / 11.0, 0, 1);
  const dirSign = car.vLong >= -0.2 ? 1 : -1;

  const frontGripShare = 0.56 + car.frontLoadBias * 0.92;
  const frontLatCap = maxLatAccel * frontGripShare;
  const gripLimitedYaw = (frontLatCap / Math.max(17.0, Math.abs(car.vLong))) * 1.08;
  const kinematicYawCap = Math.min(2.35, Math.abs(car.vLong) * 0.145);
  const maxTurnYaw = Math.min(kinematicYawCap, gripLimitedYaw);

  if (airborne) {
    car.yawVel *= 1.0 - 0.5 * dt;
  } else if (spinF > 0.05) {
    // EMERGENT SPINOUT PHYSICS:
    // Rotational inertia carries the car through 90°/180°/360° naturally without artificial yaw killing!
    // Counter-steering against yawVel still exerts partial front-tire catch torque (so skilled drivers can catch early slides!).
    const counterAuthority = steer * Math.sign(car.yawVel) < 0 ? 1.0 : 0.35;
    const frontCatchTorque = steer * 4.8 * counterAuthority * (1.0 - spinF * 0.55);
    // Natural tire sliding angular drag slows the spin gradually as speed bleeds off
    const spinAngularDamp = 1.05 + (1.0 - spinF) * 4.5 + (groundSpeedPrev < 16 ? 2.8 : 0);
    // Once nearly straight again or slow, blend back smoothly toward normal steering target
    const targetNormalYaw =
      steer * maxTurnYaw * lowSpeedScale * dirSign - slipAngle * 2.2 * lowSpeedScale;
    const normalBlend = (1.0 - spinF) * 6.0 * inertiaResponse;
    car.yawVel +=
      ((targetNormalYaw - car.yawVel) * normalBlend +
        frontCatchTorque -
        car.yawVel * spinAngularDamp * spinF) *
      dt;
    car.yawVel = clamp(car.yawVel, -10.5, 10.5);
  } else {
    let targetYawVel = 0;
    if (car.isDrifting) {
      const insideBias = steer * car.driftDir;
      const physicalTurnRate =
        (-aLatTire / Math.max(16.0, Math.abs(car.vLong))) * (1.02 + insideBias * 0.16);
      const baseArcYaw =
        Math.abs(physicalTurnRate) > 0.25
          ? physicalTurnRate
          : car.driftDir * Math.min(1.45, gripLimitedYaw * (0.68 + insideBias * 0.25));
      const slipGovernor = clamp((car.driftAngle - slipAngle) * 4.4, -1.4, 1.4);
      targetYawVel = clamp(baseArcYaw + slipGovernor, -2.15, 2.15) * lowSpeedScale * dirSign;
    } else {
      const steerYaw = steer * maxTurnYaw * lowSpeedScale * dirSign;
      const weathervaneStrength = Math.abs(steer) < 0.05 ? 3.2 : 1.05;
      const rearStabilize = -slipAngle * weathervaneStrength * lowSpeedScale;
      targetYawVel = steerYaw + rearStabilize;
    }

    // Notice: if an external collision/PIT just imparted high |yawVel| > 2.4 rad/s, tire resistance builds
    // progressively instead of instantly deleting angular momentum on tick 1!
    const excessSpin = clamp((Math.abs(car.yawVel - targetYawVel) - 1.6) / 3.2, 0, 1);
    const yawResponse = (car.isDrifting ? 9.5 : 13.5) * inertiaResponse * (1.0 - excessSpin * 0.62);
    car.yawVel += (targetYawVel - car.yawVel) * Math.min(1, dt * yawResponse);
  }

  // Prevent lateral tire force from overshooting vLat=0 in a single step during low-speed grip driving
  if (spinF < 0.1 && Math.abs(car.vLat) > 1e-4 && Math.sign(aLatTire) === -Math.sign(car.vLat)) {
    const maxStopAccel = Math.abs(car.vLat) / dt;
    if (
      Math.abs(aLatTire) > maxStopAccel &&
      Math.abs(car.yawVel * car.vLong) < maxStopAccel * 0.5
    ) {
      aLatTire = -Math.sign(car.vLat) * maxStopAccel;
    }
  }

  // Physical tire slip/scrub intensity (0..1) for audio howl & tire smoke
  const steerDemandRatio =
    Math.abs(steer) > 0.15 && gripLimitedYaw < 1.35
      ? clamp((Math.abs(steer) * 1.35 - gripLimitedYaw) * 0.75, 0, 0.85)
      : 0;
  const rawTireSlip = airborne
    ? 0
    : clamp(
        Math.max(
          spinF > 0.15 ? 0.65 + spinF * 0.35 : 0,
          Math.abs(normSlip) * 0.65,
          steerDemandRatio,
          car.isDrifting ? 0.55 + Math.abs(slipAngle) : 0,
        ),
        0,
        1,
      );
  car.tireSlip += (rawTireSlip - car.tireSlip) * Math.min(1, dt * 12.0);

  _latOut.aLatTire = aLatTire;
  _latOut.normSlip = normSlip;
}

function computeDriveAndBrakeForce(
  car: CarState,
  input: DriverInput,
  sample: ScalarSample,
  activeSurface: ActiveSurfaceKind,
  offroadAff: number,
  effectiveTopSpeed: number,
  boostAccelBonus: number,
  roadSurfaceBrakeScale: number,
  spinF: number,
  gripControl: number,
  groundSpeedPrev: number,
  airborne: boolean,
  hasStunt: boolean,
): number {
  const spec = car.spec;
  const speedRatio = clamp(Math.max(0, car.vLong) / Math.max(1, effectiveTopSpeed), 0, 1.2);
  const torqueCurve = Math.max(0.32, 1.18 - 0.72 * speedRatio * speedRatio);
  const draftAccelBonus = car.draftAmount * 5.2;
  const surfaceDriveTraction = activeSurface === 'asphalt' ? 1.0 : 0.74 + offroadAff * 0.28;

  let accelForce = 0;
  if (!airborne && input.throttle > 0.01) {
    const driveTraction =
      (car.isDrifting ? 0.9 + (spec.offroadGrip - 0.5) * 0.18 : 1.0) *
      surfaceDriveTraction *
      (1.0 - spinF * 0.75);
    accelForce +=
      input.throttle *
      (spec.accel * torqueCurve * driveTraction + draftAccelBonus + boostAccelBonus);
  }
  // Safety magnetic loop assist: if a slow car enters a 360° vertical loop too slow, keep it rolling over the top (never stalls upside down!)
  if (
    hasStunt &&
    sample.isLoop &&
    car.vLong < 42 &&
    (sample.slope > 0.2 || (sample.upY ?? 1) < 0.2)
  ) {
    accelForce += 28.0;
  }

  car.braking = input.brake > 0.08 && car.vLong > 2 && spinF < 0.4;
  if (!airborne && input.brake > 0.01) {
    if (car.vLong > 1.0) {
      const driftBrakeScale = car.isDrifting ? 0.42 : 1.0;
      accelForce -=
        input.brake * spec.brakePower * roadSurfaceBrakeScale * driftBrakeScale * gripControl;
    } else if (groundSpeedPrev < 5.0 && Math.abs(car.psi) < 1.25) {
      accelForce -= input.brake * 13.0;
    }
  }

  return accelForce;
}

function subtractLongitudinalDrags(
  baseForce: number,
  car: CarState,
  input: DriverInput,
  roadSurfaceDrag: number,
  puddleDrag: number,
  aLatTire: number,
  normSlip: number,
  slipAngle: number,
  spinF: number,
  groundSpeedPrev: number,
): number {
  const aeroDrag = 0.00125 * car.vLong * Math.abs(car.vLong);
  const rollingDrag = car.vLong > 0.1 ? 1.4 : car.vLong < -0.1 ? -1.4 : 0;
  const coastDrag = input.throttle < 0.05 && car.vLong > 1.0 && spinF < 0.3 ? 5.0 : 0;
  const offroadDrag =
    car.offTrack && groundSpeedPrev > 14
      ? (1.0 - car.spec.offroadGrip) * 24.0 * Math.sign(car.vLong || 1)
      : roadSurfaceDrag > 0 && groundSpeedPrev > 18
        ? roadSurfaceDrag * Math.sign(car.vLong || 1)
        : 0;
  const slipMag = Math.abs(slipAngle);
  const overcookScrub =
    !car.isDrifting && spinF < 0.2 && Math.abs(normSlip) > 0.9
      ? (Math.abs(normSlip) - 0.9) * 3.8
      : 0;
  const tireScrubDrag =
    (Math.abs(aLatTire) * detSin(slipMag) * (car.isDrifting ? 0.11 : 0.17) + overcookScrub) *
    (car.vLong >= 0 ? 1 : -1);

  return baseForce - aeroDrag - rollingDrag - coastDrag - offroadDrag - puddleDrag - tireScrubDrag;
}

function computeLongitudinalForces(
  car: CarState,
  input: DriverInput,
  sample: ScalarSample,
  activeSurface: ActiveSurfaceKind,
  offroadAff: number,
  draftSpeedBonus: number,
  boostSpeedBonus: number,
  boostAccelBonus: number,
  slipAngle: number,
  spinF: number,
  gripControl: number,
  groundSpeedPrev: number,
  airborne: boolean,
  hasStunt: boolean,
  damageTopSpeedScale: number,
): void {
  const spec = car.spec;
  const { roadSurfaceSpeedCap, roadSurfaceBrakeScale, roadSurfaceDrag, surfaceLatGrip } =
    _surfParams;
  const { aLatTire, normSlip } = _latOut;
  const { puddleDrag } = _stuntPre;

  const surfaceCap = car.offTrack
    ? Math.min(roadSurfaceSpeedCap, spec.offroadGrip)
    : roadSurfaceSpeedCap;
  const loopGravityScale = hasStunt && sample.isLoop && sample.slope > 0 ? 0.52 : 0.88;
  const slopeGravity = -sample.slope * 9.81 * loopGravityScale * detCos(car.psi);
  const effectiveTopSpeed =
    (spec.topSpeed + draftSpeedBonus + boostSpeedBonus) * surfaceCap * damageTopSpeedScale;

  const accelForce = computeDriveAndBrakeForce(
    car,
    input,
    sample,
    activeSurface,
    offroadAff,
    effectiveTopSpeed,
    boostAccelBonus,
    roadSurfaceBrakeScale,
    spinF,
    gripControl,
    groundSpeedPrev,
    airborne,
    hasStunt,
  );

  // Isotropic 4-wheel sliding friction when spinning out (opposes total 2D velocity cleanly in all 360°!)
  let isoSlideLong = 0;
  let isoSlideLat = 0;
  if (!airborne && spinF > 0.05 && groundSpeedPrev > 0.5) {
    const slideDecel = (15.5 + input.brake * 12.0) * spinF * surfaceLatGrip;
    isoSlideLong = -(car.vLong / groundSpeedPrev) * slideDecel;
    isoSlideLat = -(car.vLat / groundSpeedPrev) * slideDecel;
  }

  _longOut.rawLongAccel =
    subtractLongitudinalDrags(
      accelForce + slopeGravity,
      car,
      input,
      roadSurfaceDrag,
      puddleDrag,
      aLatTire,
      normSlip,
      slipAngle,
      spinF,
      groundSpeedPrev,
    ) + isoSlideLong;
  _longOut.effectiveTopSpeed = effectiveTopSpeed;
  _longOut.isoSlideLat = isoSlideLat;
}

function integrateCarVelocity(
  car: CarState,
  input: DriverInput,
  spinF: number,
  hasStunt: boolean,
  dt: number,
): void {
  const { rawLongAccel, effectiveTopSpeed, isoSlideLat } = _longOut;
  const { aLatTire } = _latOut;
  const { crosswindLatAccel } = _stuntPre;

  // ---- 6. EXACT ENERGY-CONSERVING 2D ROTATING-FRAME VELOCITY UPDATE ----
  const dTheta = car.yawVel * dt;
  const cosT = detCos(dTheta);
  const sinT = detSin(dTheta);
  let nextVLong = car.vLong * cosT - car.vLat * sinT + rawLongAccel * dt;
  let nextVLat = car.vLong * sinT + car.vLat * cosT + (aLatTire + isoSlideLat) * dt;
  if (crosswindLatAccel !== 0) {
    nextVLat += crosswindLatAccel * detCos(car.psi) * dt * 0.62;
  }

  // Smooth top-speed governor when pointing forward
  if (spinF < 0.2 && nextVLong > effectiveTopSpeed) {
    nextVLong = approach(nextVLong, effectiveTopSpeed, car.offTrack ? 26 : 16, dt);
  }
  const nextSpeedMag = detHypot2(nextVLong, nextVLat);
  const maxAllowedSpeed = hasStunt ? car.spec.topSpeed * 1.38 + 10.0 : car.spec.topSpeed * 1.22;
  if (nextSpeedMag > maxAllowedSpeed) {
    const scale = maxAllowedSpeed / nextSpeedMag;
    nextVLong *= scale;
    nextVLat *= scale;
  }
  if (spinF < 0.1 && nextVLong < -12) {
    nextVLong = -12;
  }

  // Note: NO artificial 38° vLat clamp during real spins — only keep low-speed reverse clean
  if (detHypot2(nextVLong, nextVLat) < 0.08 && input.throttle < 0.02 && input.brake < 0.02) {
    nextVLong = 0;
    nextVLat = 0;
  }

  car.vLong = nextVLong;
  car.vLat = nextVLat;
  const groundSpeed = detHypot2(car.vLong, car.vLat);
  car.speed = car.vLong >= -0.05 || spinF > 0.2 ? groundSpeed : -groundSpeed;
  car.slipAngle = groundSpeed > 3.5 ? detAtan2(car.vLat, car.vLong) : 0;
  car.throttleVisual = approach(car.throttleVisual, input.throttle * (1.0 - spinF * 0.6), 10.0, dt);
}

function stepCarLongitudinalAndVelocity(
  car: CarState,
  input: DriverInput,
  sample: ScalarSample,
  activeSurface: ActiveSurfaceKind,
  offroadAff: number,
  draftSpeedBonus: number,
  boostSpeedBonus: number,
  boostAccelBonus: number,
  slipAngle: number,
  spinF: number,
  gripControl: number,
  groundSpeedPrev: number,
  airborne: boolean,
  hasStunt: boolean,
  damageTopSpeedScale: number,
  dt: number,
): number {
  computeLongitudinalForces(
    car,
    input,
    sample,
    activeSurface,
    offroadAff,
    draftSpeedBonus,
    boostSpeedBonus,
    boostAccelBonus,
    slipAngle,
    spinF,
    gripControl,
    groundSpeedPrev,
    airborne,
    hasStunt,
    damageTopSpeedScale,
  );
  integrateCarVelocity(car, input, spinF, hasStunt, dt);
  return _longOut.rawLongAccel;
}

function resolveBarrierCollision(
  car: CarState,
  wallLimit: number,
  vAlongTrack: number,
  vAcrossTrack: number,
  groundSpeed: number,
  spinF: number,
  dt: number,
  damageEnabled: boolean,
): void {
  car.wallScraping = Math.max(0, car.wallScraping - dt * 4.0);
  car.collisionImpulse = Math.max(0, car.collisionImpulse - dt * 6.0);
  if (Math.abs(car.d) <= wallLimit) return;

  const wallSide = Math.sign(car.d); // +1 right wall, -1 left wall
  car.d = wallSide * wallLimit;

  const impactSpeed = vAcrossTrack * wallSide;
  const noseIntoWall = -detSin(car.psi) * wallSide > 0.35;
  if (impactSpeed > 0.4) {
    const impactRatio = clamp(impactSpeed / Math.max(15, groundSpeed), 0.04, 0.72);
    const keepFactor = 1.0 - clamp(0.08 + impactRatio * 0.36, 0.08, 0.42);
    const newVAlong = vAlongTrack * keepFactor;
    const newVAcross = -wallSide * Math.min(4.2, impactSpeed * 0.22); // crisp elastic wall bounce

    if (spinF > 0.25 || (Math.abs(car.psi) > 1.2 && groundSpeed > 18)) {
      // Spinning car bounces off barrier naturally in world velocity while wall friction nudges spin!
      const cP = detCos(car.psi);
      const sP = detSin(car.psi);
      car.vLong = newVAlong * cP - newVAcross * sP;
      car.vLat = newVAlong * sP + newVAcross * cP;
      car.yawVel = clamp(car.yawVel * 0.65 - wallSide * impactRatio * 2.2, -9.5, 9.5);
    } else {
      // Normal angled wall scrape glides smoothly along barrier without ever nose-wedging
      car.psi *= 0.28;
      car.yawVel *= 0.35;
      const cP = detCos(car.psi);
      const sP = detSin(car.psi);
      car.vLong = newVAlong * cP - newVAcross * sP;
      car.vLat = newVAlong * sP + newVAcross * cP;
    }
    car.speed = detHypot2(car.vLong, car.vLat);
    car.wallScraping = 1.0;
    car.collisionImpulse = Math.max(car.collisionImpulse, clamp(impactRatio * 2.2, 0.22, 1.0));
    applyWallImpactDamage(car, impactSpeed, damageEnabled);
    if (car.isDrifting) car.driftTime = 0;
  } else {
    // Prevent low-speed nose-first wedging into a barrier (bumper slides smoothly parallel to wall!)
    if (noseIntoWall && groundSpeed < 16) {
      car.psi = approach(car.psi, 0, 2.8, dt);
    }
    car.wallScraping = Math.max(car.wallScraping, 0.45);
    // Stronger grazing drag when scrubbing against outside barriers (prevents hairpin wall-riding exploit)
    const grazeDrag = groundSpeed > 22 ? 1.65 : 0.45;
    car.vLong *= Math.max(0, 1.0 - grazeDrag * dt);
    car.vLat *= 0.86;
    car.speed = detHypot2(car.vLong, car.vLat);
  }
}

function resolveSplitDividerCollisions(
  car: CarState,
  splitDividers: NonNullable<TrackStuntFeatures['splitDividers']>,
  newSFrac: number,
): void {
  if (car.yOffset >= 2.3) return;
  for (let i = 0; i < splitDividers.length; i++) {
    const div = splitDividers[i];
    const u = fracRangeProgress(newSFrac, div.startFrac, div.endFrac);
    if (u < 0) continue;
    const effHw = evalSplitDividerHalfWidth(div, u) + 1.15;
    const relD = car.d - div.dCenter;
    if (Math.abs(relD) < effHw) {
      const side = relD >= 0 ? 1 : -1;
      car.d = div.dCenter + side * effHw;
      const cP = detCos(car.psi);
      const sP = detSin(car.psi);
      const curVa = car.vLong * cP + car.vLat * sP;
      const curVr = -car.vLong * sP + car.vLat * cP;
      const bounceVr = side * Math.max(3.2, Math.abs(curVr) * 0.45);
      const keepVa = curVa * (u < 0.1 ? 0.86 : 0.93);
      car.vLong = keepVa * cP - bounceVr * sP;
      car.vLat = keepVa * sP + bounceVr * cP;
      car.speed = detHypot2(car.vLong, car.vLat);
      car.psi *= 0.45;
      car.wallScraping = 1.0;
      car.collisionImpulse = Math.max(car.collisionImpulse, u < 0.1 ? 0.55 : 0.35);
    }
  }
}

function resolveSmashGateCollisions(
  car: CarState,
  smashGates: NonNullable<TrackStuntFeatures['smashGates']>,
  newSFrac: number,
  totalLength: number,
): void {
  if (car.yOffset >= 3.4) return;
  for (let i = 0; i < smashGates.length && i < 30; i++) {
    const bit = 1 << i;
    if ((car.smashedGateMask & bit) !== 0) continue;
    const gate = smashGates[i];
    const distM = Math.abs(deltaFrac(newSFrac, gate.sFrac)) * totalLength;
    if (distM < 3.2 && Math.abs(car.d - gate.dCenter) <= gate.halfWidth + 1.05) {
      car.smashedGateMask |= bit;
      car.smashImpulse = 1.0;
      car.collisionImpulse = Math.max(car.collisionImpulse, 0.48);
      car.vLong *= 0.96;
      if (gate.boostBonus && gate.boostBonus > 0) {
        car.boostTimer = Math.max(car.boostTimer, gate.boostBonus);
      }
      setStuntCallout(car, 'SHORTCUT SMASH!', 1.2);
    }
  }
}

function resolveSweeperHazardCollisions(
  car: CarState,
  hazards: NonNullable<TrackStuntFeatures['hazards']>,
  newSFrac: number,
  totalLength: number,
  wallLimit: number,
  raceTimeSec: number,
): void {
  if (car.yOffset >= 2.5) return;
  for (let i = 0; i < hazards.length; i++) {
    const hz = hazards[i];
    if (hz.kind !== 'sweeper') continue;
    const distM = Math.abs(deltaFrac(newSFrac, hz.sFrac)) * totalLength;
    if (distM >= 2.6) continue;
    const swD = evalSweeperCenterD(hz, raceTimeSec);
    const relD = car.d - swD;
    const hitHw = hz.barHalfWidth + 1.05;
    if (Math.abs(relD) < hitHw) {
      const pushSide = relD >= 0 ? 1 : -1;
      car.d = clamp(swD + pushSide * (hitHw + 0.4), -wallLimit + 0.5, wallLimit - 0.5);
      car.vLong *= 0.82;
      car.vLat += pushSide * 8.5;
      car.yawVel = clamp(car.yawVel - pushSide * 2.2, -6.5, 6.5);
      car.speed = detHypot2(car.vLong, car.vLat);
      car.collisionImpulse = Math.max(car.collisionImpulse, 0.78);
      setStuntCallout(car, 'HAZARD CLIP!', 0.95);
    }
  }
}

function resolveStuntObstacles(
  car: CarState,
  spline: TrackSpline,
  stuntFeatures: TrackStuntFeatures,
  wallLimit: number,
  raceTimeSec: number,
): void {
  const newSFrac = car.s / spline.totalLength;
  if (stuntFeatures.splitDividers) {
    resolveSplitDividerCollisions(car, stuntFeatures.splitDividers, newSFrac);
  }
  if (stuntFeatures.smashGates) {
    resolveSmashGateCollisions(car, stuntFeatures.smashGates, newSFrac, spline.totalLength);
  }
  if (stuntFeatures.hazards) {
    resolveSweeperHazardCollisions(
      car,
      stuntFeatures.hazards,
      newSFrac,
      spline.totalLength,
      wallLimit,
      raceTimeSec,
    );
  }
}

const DEFAULT_STUNT_DECK = {
  floorY: 0,
  launchVy: 0,
  isRamp: false,
  isDrawbridge: false,
  drawbridgeOpen: 0,
  overGap: false,
  gapEndFrac: 0,
  gapDropDepth: 2.6,
};

type StuntDeckPostSample = ReturnType<typeof sampleStuntDeckAt>;

function applyStuntRampOrCrestLaunch(
  car: CarState,
  spline: TrackSpline,
  sample: ScalarSample,
  deckPost: StuntDeckPostSample,
  stuntDeckLaunchVy: number,
  stuntDeckIsDrawbridge: boolean,
  floorY: number,
  vAlongTrack: number,
  dt: number,
): void {
  // 9a. Riding up a kicker ramp or rising drawbridge leaf
  if (!deckPost.overGap && deckPost.floorY > 0.01 && car.yOffset <= deckPost.floorY + 0.35) {
    car.yOffset = Math.max(car.yOffset, deckPost.floorY);
    car.bodyPitch = approach(car.bodyPitch, -0.11, 14.0, dt);
    const launchTarget = Math.max(stuntDeckLaunchVy, deckPost.launchVy);
    if (launchTarget > 0 && vAlongTrack > 20) {
      const scaledVy = launchTarget * clamp(vAlongTrack / 70.0, 0.48, 1.42);
      if (scaledVy > car.vy) {
        car.vy = scaledVy;
        car.rampImpulse = 1.0;
        setStuntCallout(
          car,
          stuntDeckIsDrawbridge || deckPost.isDrawbridge ? 'DRAWBRIDGE LAUNCH!' : 'MEGA AIR!',
          1.3,
        );
      }
    }
    return;
  }

  if (!sample.isLoop && !deckPost.overGap) {
    // Passive crest jumps (never inside 360° vertical loops where centripetal force glues you to the track!)
    spline.sampleScalarAtS(car.s + 12.5, _smpNext);
    if (!_smpNext.isLoop) {
      const crestDrop = (sample.slope - _smpNext.slope) * Math.max(0, vAlongTrack);
      if (car.yOffset <= floorY + 0.005 && crestDrop > 4.2 && vAlongTrack > 46) {
        car.vy = Math.min(9.5, (crestDrop - 3.6) * 0.92);
      }
    }
  }
}

function recoverCarFromChasmGap(
  car: CarState,
  spline: TrackSpline,
  sample: ScalarSample,
  gapEndFrac: number,
): void {
  car.s = spline.wrapS(gapEndFrac * spline.totalLength + 6.0);
  car.d = clamp(car.d, -sample.halfWidth * 0.65, sample.halfWidth * 0.65);
  car.yOffset = 0.75;
  car.vy = 0;
  car.airTime = 0;
  car.vLong = clamp(car.vLong * 0.55, 22, 40);
  car.vLat = 0;
  car.psi = 0;
  car.yawVel = 0;
  car.speed = car.vLong;
  car.recoveryTimer = 1.1;
  car.collisionImpulse = Math.max(car.collisionImpulse, 0.55);
  setStuntCallout(car, 'RECOVERY DRONE!', 1.25);
}

function stepStuntAirborneFlight(
  car: CarState,
  spline: TrackSpline,
  sample: ScalarSample,
  deckPost: StuntDeckPostSample,
  floorY: number,
  dt: number,
): void {
  // 9b. Airborne ballistic flight & chasm recovery drone
  if (car.yOffset <= floorY + 0.005 && car.vy <= 0 && !deckPost.overGap) {
    car.airTime = 0;
    return;
  }

  car.vy -= 21.5 * dt;
  car.yOffset += car.vy * dt;
  if (car.yOffset > floorY + 0.12) {
    car.airTime += dt;
  }

  if (deckPost.overGap) {
    // Fell short into a chasm or open drawbridge gap -> instant deterministic Recovery Drone!
    if (car.yOffset <= -deckPost.gapDropDepth) {
      recoverCarFromChasmGap(car, spline, sample, deckPost.gapEndFrac);
    }
  } else if (car.yOffset <= floorY) {
    // Touchdown! Award Clean Landing Mini-Boost on big straight jumps!
    const landImpact = clamp(-car.vy * 0.075, 0, 0.42);
    if (car.airTime >= 0.42 && Math.abs(car.slipAngle) < 0.44 && car.vLong > 28) {
      car.boostTimer = Math.max(car.boostTimer, 0.9);
      setStuntCallout(car, 'CLEAN LANDING +BOOST!', 1.25);
    }
    car.bodyPitchVel += landImpact * 2.5;
    car.normalLoad = Math.min(1.85, 1.0 + landImpact * 2.1);
    car.yOffset = floorY;
    car.vy = 0;
    car.airTime = 0;
  }
}

function handleStuntGroundAirborne(
  car: CarState,
  spline: TrackSpline,
  sample: ScalarSample,
  stuntFeatures: TrackStuntFeatures | undefined,
  stuntDeckLaunchVy: number,
  stuntDeckIsDrawbridge: boolean,
  vAlongTrack: number,
  dt: number,
  raceTimeSec: number,
): void {
  const newSFrac = car.s / spline.totalLength;
  const deckPost = stuntFeatures
    ? sampleStuntDeckAt(
        stuntFeatures,
        newSFrac,
        car.d,
        sample.halfWidth,
        spline.totalLength,
        raceTimeSec,
      )
    : DEFAULT_STUNT_DECK;
  const floorY = deckPost.overGap ? -999 : deckPost.floorY;

  applyStuntRampOrCrestLaunch(
    car,
    spline,
    sample,
    deckPost,
    stuntDeckLaunchVy,
    stuntDeckIsDrawbridge,
    floorY,
    vAlongTrack,
    dt,
  );
  stepStuntAirborneFlight(car, spline, sample, deckPost, floorY, dt);
}

function handleClassicCrestJump(
  car: CarState,
  spline: TrackSpline,
  sample: ScalarSample,
  vAlongTrack: number,
  dt: number,
): void {
  // Classic 48 tracks: exact untouched bit-identical crest jump physics
  spline.sampleScalarAtS(car.s + 12.5, _smpNext);
  const crestDrop = (sample.slope - _smpNext.slope) * Math.max(0, vAlongTrack);
  if (car.yOffset <= 0.001 && crestDrop > 4.2 && vAlongTrack > 46) {
    car.vy = Math.min(9.0, (crestDrop - 3.6) * 0.92);
  }
  if (car.yOffset > 0 || car.vy > 0) {
    car.vy -= 22.0 * dt;
    car.yOffset += car.vy * dt;
    if (car.yOffset <= 0) {
      const landImpact = clamp(-car.vy * 0.075, 0, 0.34);
      car.bodyPitchVel += landImpact * 2.5;
      car.normalLoad = Math.min(1.6, 1.0 + landImpact * 1.9);
      car.yOffset = 0;
      car.vy = 0;
    }
  }
}

export function stepCarPhysics(
  car: CarState,
  input: DriverInput,
  spline: TrackSpline,
  dt: number,
  raceTimeSec: number,
  totalLaps: number,
  manualTransmission: boolean,
  skipWorldPose = false,
  damageEnabled = false,
): void {
  const spec = car.spec;
  spline.sampleScalarAtS(car.s, _smpCurr);
  const sample = _smpCurr;
  const absD = Math.abs(car.d);

  // Sync body-frame velocity if an external caller/test overwrote car.speed directly
  const prevMag = detHypot2(car.vLong, car.vLat);
  const signedPrevMag = car.vLong >= 0 ? prevMag : -prevMag;
  if (Math.abs(car.speed - signedPrevMag) > 0.75 && Math.abs(car.psi) < 1.3) {
    car.vLong = car.speed;
    car.vLat = 0;
  }

  // Surface classification (real Asphalt / Gravel / Snow-Ice / Mixed-Surface physics!)
  const curbOuter = sample.halfWidth + 1.8;
  const wallLimit = sample.halfWidth + (sample.isLoop ? 1.95 : spline.def.wallOffset);
  car.onCurb = absD > sample.halfWidth - 0.35 && absD <= curbOuter;
  car.offTrack = absD > curbOuter;
  const activeSurface = getActiveSurfaceAtS(spline.def, car.s, spline.totalLength);
  car.activeSurface = activeSurface;
  const offroadAff = computeOffroadAffinity(spec.offroadGrip);

  // Stunt & Chaos track pre-step evaluation (strict zero-overhead bypass for all 48 classic tracks!)
  const hasStunt = spline.hasStuntFeatures;
  const stuntFeatures = hasStunt ? spline.def.stuntFeatures : undefined;
  const sFrac = hasStunt ? car.s / spline.totalLength : 0;
  _stuntPre.padBoostSpeedBonus = 0;
  _stuntPre.padBoostAccelBonus = 0;
  _stuntPre.puddleLatMult = 1.0;
  _stuntPre.puddleDrag = 0;
  _stuntPre.crosswindLatAccel = 0;
  _stuntPre.stuntDeckFloorY = 0;
  _stuntPre.stuntDeckLaunchVy = 0;
  _stuntPre.stuntDeckIsDrawbridge = false;
  _stuntPre.stuntOverGap = false;

  if (hasStunt) {
    evaluateStuntPreStep(car, spline, sample, stuntFeatures, sFrac, dt, raceTimeSec);
  } else {
    tickCalloutTimer(car, dt);
  }

  // Slipstream & drift boost bonuses
  const draftSpeedBonus = car.draftAmount * 6.4;
  const boostSpeedBonus = (car.boostTimer > 0 ? 7.4 : 0) + _stuntPre.padBoostSpeedBonus;
  const boostAccelBonus =
    (car.boostTimer > 0 ? spec.driftBoostPower : 0) + _stuntPre.padBoostAccelBonus;
  if (car.boostTimer > 0) {
    car.boostTimer = Math.max(0, car.boostTimer - dt);
  }

  // ---- 1. NORMAL LOAD, ELEVATION COMPRESSION & AERO DOWNFORCE ----
  const airborne = hasStunt
    ? car.yOffset > _stuntPre.stuntDeckFloorY + 0.08 ||
      (_stuntPre.stuntOverGap && car.yOffset > -0.2)
    : car.yOffset > 0.04;
  const groundSpeedPrev = detHypot2(car.vLong, car.vLat);
  spline.sampleScalarAtS(car.s + 6.5, _smpAhead);
  const slopeRate = ((_smpAhead.slope - sample.slope) / 6.5) * Math.max(0, car.vLong);
  const vertLoad = airborne ? 0.06 : clamp(1.0 + slopeRate * 0.055, 0.56, 1.35);
  const bankCompression = 1.0 + Math.abs(detSin(sample.bank)) * 0.24;
  const loopCentripetalLoad =
    hasStunt && sample.isLoop
      ? clamp(
          (Math.max(0, car.vLong) * Math.max(0, car.vLong)) /
            (Math.max(18, sample.loopRadius ?? 26) * 20.0),
          0.35,
          1.35,
        )
      : 0;
  const targetNormalLoad = airborne ? 0.06 : vertLoad * bankCompression + loopCentripetalLoad;
  car.normalLoad = approach(car.normalLoad, targetNormalLoad, 14.0, dt);

  const vNorm = Math.max(0, car.vLong) / 80.0;
  const aeroLoad = airborne ? 0 : spec.downforce * vNorm * vNorm * 0.54;
  const totalTireLoad = car.normalLoad + aeroLoad;

  // Dynamic front/rear weight transfer driven by actual longitudinal G-force
  const weightTransfer = clamp(-car.longG * 0.042, -0.09, 0.15);
  car.frontLoadBias = clamp(spec.frontBias + weightTransfer, 0.34, 0.68);

  // ---- 2. FULL-360° SLIP ANGLE & EMERGENT TRACTION BREAKAWAY (`spinFactor`) ----
  const steer = clamp(input.steer, -1, 1);
  // True full-360° angle between car nose and velocity vector (0=forward, ±90°=broadside, ±180°=backwards)
  const fullSlip = groundSpeedPrev > 3.5 ? detAtan2(car.vLat, car.vLong) : 0;
  const slipAngle = detAtan2(car.vLat, Math.max(7.5, Math.abs(car.vLong)));
  car.slipAngle = fullSlip;

  // Genuine physical spinout emerges naturally when real rotational momentum pushes slip past ~38° (0.66 rad)
  // OR when car is spinning backwards at speed — zero scripted timer, fully counter-steer-saveable before ~45°!
  const rawSpinFactor =
    groundSpeedPrev > 9.0
      ? clamp((Math.abs(fullSlip) - 0.66) / 0.34, 0, 1)
      : Math.abs(car.psi) > 1.45 && groundSpeedPrev > 2.5
        ? 0.5
        : 0;
  // Slight hysteresis on recovery so tires hook back smoothly once angular speed & slip drop
  const spinRate = rawSpinFactor > car.spinFactor ? 16.0 : 5.5;
  car.spinFactor += (rawSpinFactor - car.spinFactor) * Math.min(1, dt * spinRate);
  const spinF = car.spinFactor;
  const gripControl = 1.0 - spinF;

  const dmgPerf = stepCarPitRepair(car, spline, dt, damageEnabled);
  evaluateSurfaceParams(activeSurface, offroadAff, car, _stuntPre.puddleLatMult);
  const brakeFrictionCircle = 1.0 - input.brake * 0.15;
  const maxLatAccel =
    56.0 *
    spec.grip *
    _surfParams.surfaceLatGrip *
    totalTireLoad *
    brakeFrictionCircle *
    dmgPerf.gripScale;

  // ---- 3. POWER-DRIFT ENGAGEMENT, NATURAL MOMENTUM BREAKAWAY & ARC CONTROL ----
  stepCarDriftState(car, input, sample, activeSurface, absD, steer, slipAngle, spinF, airborne, dt);

  // ---- 4. PACEJKA LATERAL TIRE FORCE & REAL ROTATIONAL INERTIA YAW DYNAMICS ----
  stepCarLateralGrip(car, steer, slipAngle, maxLatAccel, groundSpeedPrev, spinF, airborne, dt);

  // ---- 5-6. LONGITUDINAL POWERTRAIN, BRAKING, DRAG & 2D ROTATING-FRAME VELOCITY UPDATE ----
  const rawLongAccel = stepCarLongitudinalAndVelocity(
    car,
    input,
    sample,
    activeSurface,
    offroadAff,
    draftSpeedBonus,
    boostSpeedBonus,
    boostAccelBonus,
    slipAngle,
    spinF,
    gripControl,
    groundSpeedPrev,
    airborne,
    hasStunt,
    dmgPerf.topSpeedScale,
    dt,
  );
  const groundSpeed = detHypot2(car.vLong, car.vLat);

  // ---- 7. ADVANCE UNCLAMPED 360° HEADING `psi` & SPLINE COORDINATES (s, d) ----
  const cosP = detCos(car.psi);
  const sinP = detSin(car.psi);
  const vAlongTrack = car.vLong * cosP + car.vLat * sinP;
  const vAcrossTrack = -car.vLong * sinP + car.vLat * cosP;
  const curvatureDenom = Math.max(0.4, 1.0 + sample.curvature * car.d);
  const dsDt = vAlongTrack / curvatureDenom;

  // True world-space heading integration wrapped cleanly in [-PI, PI] (zero artificial ±70° clamp!)
  car.psi = wrapAngle(car.psi + (car.yawVel - sample.curvature * dsDt) * dt);

  // Tiny straight-line deadzone trim ONLY on dead-straight tarmac with nearly zero slip & zero spin
  if (
    spinF < 0.05 &&
    Math.abs(steer) < 0.04 &&
    !car.isDrifting &&
    Math.abs(sample.curvature) < 0.0006 &&
    Math.abs(car.psi) < 0.035 &&
    Math.abs(car.vLat) < 0.6 &&
    Math.abs(car.yawVel) < 0.15
  ) {
    car.psi = approach(car.psi, 0, 0.3, dt);
  }

  const prevS = car.s;
  car.s = spline.wrapS(car.s + dsDt * dt);
  car.d += vAcrossTrack * dt;

  // ---- 8. REAL MOMENTUM-DEFLECTING BARRIER COLLISION (WORKS AT ALL 360° ANGLES!) ----
  resolveBarrierCollision(
    car,
    wallLimit,
    vAlongTrack,
    vAcrossTrack,
    groundSpeed,
    spinF,
    dt,
    damageEnabled,
  );

  // ---- 8b. STUNT TRACK PHYSICAL OBSTACLES (SPLIT DIVIDER ISLANDS, SMASH GATES, MOVING SWEEPERS) ----
  if (hasStunt && stuntFeatures) {
    resolveStuntObstacles(car, spline, stuntFeatures, wallLimit, raceTimeSec);
  }

  // ---- 9. CREST JUMP, KICKER RAMP, DRAWBRIDGE LAUNCH & CHASM GAP PHYSICS ----
  if (hasStunt) {
    handleStuntGroundAirborne(
      car,
      spline,
      sample,
      stuntFeatures,
      _stuntPre.stuntDeckLaunchVy,
      _stuntPre.stuntDeckIsDrawbridge,
      vAlongTrack,
      dt,
      raceTimeSec,
    );
  } else {
    handleClassicCrestJump(car, spline, sample, vAlongTrack, dt);
  }

  // ---- 10. REAL G-FORCE TELEMETRY & SPRING-DAMPED SUSPENSION ROLL / PITCH ----
  const rawLatG = clamp(-_latOut.aLatTire / 9.81, -11.0, 11.0);
  const rawLongG = clamp(rawLongAccel / 9.81, -5.5, 4.0);
  car.latG += (rawLatG - car.latG) * Math.min(1, dt * 11.5);
  car.longG += (rawLongG - car.longG) * Math.min(1, dt * 10.5);

  const springOmega = 11.5 * Math.sqrt(spec.suspensionStiffness);
  const springDamp = 2.0 * 0.68 * springOmega;

  const targetRoll = clamp((-car.latG * 0.022) / spec.suspensionStiffness, -0.15, 0.15);
  const rollAcc =
    (targetRoll - car.bodyRoll) * springOmega * springOmega - car.bodyRollVel * springDamp;
  car.bodyRollVel += rollAcc * dt;
  car.bodyRoll = clamp(car.bodyRoll + car.bodyRollVel * dt, -0.17, 0.17);

  const targetPitch = clamp((-car.longG * 0.017) / spec.suspensionStiffness, -0.055, 0.075);
  const pitchAcc =
    (targetPitch - car.bodyPitch) * springOmega * springOmega - car.bodyPitchVel * springDamp;
  car.bodyPitchVel += pitchAcc * dt;
  car.bodyPitch = clamp(car.bodyPitch + car.bodyPitchVel * dt, -0.07, 0.09);

  // Powertrain gears, RPM & wheel visuals
  updatePowertrain(car, input, dt, manualTransmission);
  car.steerVisual = approach(car.steerVisual, steer, 11.0, dt);
  car.wheelSpin += (car.vLong / 0.36) * dt;

  // Lap & checkpoint progression
  updateLapProgress(car, prevS, spline.totalLength, raceTimeSec, totalLaps);

  // Sync world-space transform (skip during headless BSC2 replay verification to save ~50% CPU)
  if (!skipWorldPose) {
    const travelPsi =
      spinF > 0.05
        ? wrapAngle(car.psi - car.slipAngle * (0.82 + 0.18 * spinF))
        : car.psi - car.slipAngle * 0.82;
    const visualPose = spline.toWorldPose(car.s, car.d, car.yOffset, car.psi);
    const travelPose = spline.toWorldPose(car.s, car.d, car.yOffset, travelPsi);
    car.worldPos = visualPose.pos;
    car.worldForward = visualPose.forward;
    car.travelForward = travelPose.forward;
    car.worldRight = visualPose.right;
    car.worldUp = visualPose.up;
  }
}

function updatePowertrain(
  car: CarState,
  input: DriverInput,
  dt: number,
  manualTransmission: boolean,
): void {
  const gears = car.spec.gears;
  const maxSpeed = car.spec.topSpeed;
  const maxRpm = car.spec.maxRpm;
  const idleRpm = 2100;
  const fwdSpeed = Math.max(0, car.vLong);

  const gearMaxSpeed = (g: number): number => {
    const t = g / gears;
    return maxSpeed * detPow(t, 0.86);
  };

  if (manualTransmission) {
    if (input.shiftUp && car.gear < gears) car.gear++;
    if (input.shiftDown && car.gear > 1) car.gear--;
  } else {
    if (car.gear < gears && fwdSpeed > gearMaxSpeed(car.gear) * 0.96) {
      car.gear++;
    } else if (car.gear > 1 && fwdSpeed < gearMaxSpeed(car.gear - 1) * 0.8) {
      car.gear--;
    }
  }

  const gTop = gearMaxSpeed(car.gear);
  const gFloor = car.gear === 1 ? 0 : gearMaxSpeed(car.gear - 1) * 0.62;
  const inGearRatio = clamp((fwdSpeed - gFloor) / Math.max(4, gTop - gFloor), 0, 1.03);
  const minInGearRpm = car.gear === 1 ? idleRpm : idleRpm + (maxRpm - idleRpm) * 0.42;
  const targetRpm =
    minInGearRpm +
    inGearRatio * (maxRpm - minInGearRpm) +
    (car.isDrifting ? 520 : 0) +
    (fwdSpeed < 2 && input.throttle > 0.1 ? input.throttle * 3800 : 0);

  car.rpm = approach(car.rpm, clamp(targetRpm, idleRpm, maxRpm * 1.03), 32000, dt);
}

function updateCarCheckpoints(
  car: CarState,
  normPrev: number,
  normCurr: number,
  raceTimeSec: number,
): void {
  const cp1 = 0.25;
  const cp2 = 0.5;
  const cp3 = 0.75;
  // Enforce sequential checkpoint order (cp1 -> cp2 -> cp3) so reverse/out-of-order loops never trigger laps
  if ((car.checkpointMask & 1) === 0 && normPrev < cp1 && normCurr >= cp1 && normCurr < 0.45) {
    car.checkpointMask |= 1;
    car.sectorTimesMs[0] = Math.round((raceTimeSec - car.lapStartTime) * 1000);
  }
  if (
    (car.checkpointMask & 1) !== 0 &&
    (car.checkpointMask & 2) === 0 &&
    normPrev < cp2 &&
    normCurr >= cp2 &&
    normCurr < 0.7
  ) {
    car.checkpointMask |= 2;
    car.sectorTimesMs[1] = Math.round((raceTimeSec - car.lapStartTime) * 1000);
  }
  if (
    (car.checkpointMask & 3) === 3 &&
    (car.checkpointMask & 4) === 0 &&
    normPrev < cp3 &&
    normCurr >= cp3 &&
    normCurr < 0.95
  ) {
    car.checkpointMask |= 4;
    car.sectorTimesMs[2] = Math.round((raceTimeSec - car.lapStartTime) * 1000);
  }
}

function handleStartFinishCrossing(
  car: CarState,
  normPrev: number,
  normCurr: number,
  raceTimeSec: number,
  totalLaps: number,
): void {
  const crossedForward = normPrev > 0.85 && normCurr < 0.15;
  const crossedBackward = normPrev < 0.15 && normCurr > 0.85;
  if (crossedBackward && car.lap >= 1 && car.checkpointMask === 0) {
    // Reversing back behind the start line on Lap 1 reverts cleanly to pre-start without jumping +1 full lap!
    car.lap = Math.max(0, car.lap - 1);
    return;
  }
  if (!crossedForward) return;

  if (car.lap === 0) {
    car.lap = 1;
    car.lapStartTime = raceTimeSec;
    car.checkpointMask = 0;
    car.smashedGateMask = 0; // respawn smashable shortcut gates fresh every lap!
    car.sectorTimesMs = [];
  } else if (car.checkpointMask === 7) {
    const lapMs = Math.round((raceTimeSec - car.lapStartTime) * 1000);
    car.lastLapMs = lapMs;
    if (car.bestLapMs === null || lapMs < car.bestLapMs) {
      car.bestLapMs = lapMs;
    }
    car.lapStartTime = raceTimeSec;
    car.checkpointMask = 0;
    car.smashedGateMask = 0; // respawn smashable shortcut gates fresh every lap!

    if (!car.finished && car.lap >= totalLaps) {
      car.finished = true;
      car.finishTimeMs = Math.round(raceTimeSec * 1000);
    } else {
      car.lap++;
    }
  }
}

function updateLapProgress(
  car: CarState,
  prevS: number,
  trackLength: number,
  raceTimeSec: number,
  totalLaps: number,
): void {
  const normPrev = prevS / trackLength;
  const normCurr = car.s / trackLength;

  // Only flag wrong-way when actually driving backwards (not mid-360° spinout!)
  car.wrongWay =
    (Math.abs(car.psi) > 1.45 && car.spinFactor < 0.25 && Math.abs(car.yawVel) < 1.2) ||
    (car.vLong < -3.0 && car.spinFactor < 0.25);

  updateCarCheckpoints(car, normPrev, normCurr, raceTimeSec);
  handleStartFinishCrossing(car, normPrev, normCurr, raceTimeSec, totalLaps);

  car.currentLapMs =
    car.lap >= 1 ? Math.max(0, Math.round((raceTimeSec - car.lapStartTime) * 1000)) : 0;

  // Prevent reverse-crossing behind s=0 from jumping +1 full lap in standings
  const effectiveLap =
    car.lap === 0
      ? normCurr > 0.5
        ? normCurr - 1
        : normCurr
      : car.checkpointMask === 0 && normCurr > 0.75
        ? car.lap - 1 + (normCurr - 1)
        : car.lap - 1 + normCurr;
  car.totalProgress =
    car.finished && car.finishTimeMs !== null
      ? (totalLaps + 10) * trackLength - car.finishTimeMs * 0.001
      : effectiveLap * trackLength;
}

export interface RemoteBumpEvent {
  targetSlot: number;
  dVa: number;
  dVr: number;
  dYaw: number;
  hitMag: number;
}

function parseRemoteSlot(car: CarState): number | null {
  if (!car.isRemoteHuman || !car.remotePeerId) return null;
  const m = car.remotePeerId.match(/^slot-(\d+)$/);
  return m ? Number(m[1]) : null;
}

const COLLISION_CAR_LENGTH = 4.45;
const COLLISION_CAR_WIDTH = 2.1;

function getTrackVel(c: CarState): { va: number; vr: number } {
  const cp = detCos(c.psi);
  const sp = detSin(c.psi);
  return {
    va: c.vLong * cp + c.vLat * sp,
    vr: -c.vLong * sp + c.vLat * cp,
  };
}

function applyTrackVelDelta(c: CarState, dVa: number, dVr: number): void {
  const cp = detCos(c.psi);
  const sp = detSin(c.psi);
  c.vLong += dVa * cp - dVr * sp;
  c.vLat += dVa * sp + dVr * cp;
  c.speed = detHypot2(c.vLong, c.vLat);
}

// Newtonian mass + aerodynamic downforce + rotational inertia (Iz) pairwise contact helpers
function computeAeroLoad(c: CarState): number {
  const fwd = Math.max(0, c.vLong);
  const vNorm = fwd / 62.0; // ~1.0 at 223 km/h, ~1.45 at 324 km/h
  return c.spec.downforce * clamp(vNorm * vNorm, 0, 2.35);
}

function computeLatEffMass(c: CarState, aeroLoad: number): number {
  const gripPlant = 1.0 - c.spinFactor * 0.72;
  const offTrackFactor = c.offTrack ? 0.55 : 1.0;
  return c.spec.massKg * (1.0 + aeroLoad * 0.85 * gripPlant * offTrackFactor);
}

function computeEffIz(c: CarState, aeroLoad: number): number {
  const baseIz =
    (c.spec.massKg *
      (COLLISION_CAR_LENGTH * COLLISION_CAR_LENGTH + COLLISION_CAR_WIDTH * COLLISION_CAR_WIDTH)) /
    12.0;
  const gripPlant = 1.0 - c.spinFactor * 0.78;
  const offTrackFactor = c.offTrack ? 0.55 : 1.0;
  return baseIz * (1.0 + aeroLoad * 0.9 * gripPlant * offTrackFactor);
}

function updateSlipstreamDrafting(cars: CarState[], spline: TrackSpline, dt: number): void {
  const n = cars.length;
  for (let i = 0; i < n; i++) {
    const car = cars[i];
    let bestDraft = 0;

    for (let j = 0; j < n; j++) {
      if (i === j) continue;
      const other = cars[j];
      const ds = spline.deltaS(car.s, other.s);
      if (ds > 3.5 && ds < 32.0 && car.vLong > 32 && car.spinFactor < 0.2) {
        const dd = Math.abs(car.d - other.d);
        if (dd < 2.2) {
          const distFactor = 1.0 - Math.abs(ds - 14.0) / 18.0;
          const latFactor = 1.0 - dd / 2.2;
          bestDraft = Math.max(bestDraft, clamp(distFactor * latFactor * 1.25, 0, 1));
        }
      }
    }

    const rate = bestDraft > car.draftAmount ? 1.8 : 2.6;
    car.draftAmount = approach(car.draftAmount, bestDraft, rate, dt);
  }
}

interface PairContactContext {
  a: CarState;
  b: CarState;
  spline: TrackSpline;
  dt: number;
  ds: number;
  dd: number;
  overlapS: number;
  overlapD: number;
  aRemote: boolean;
  bRemote: boolean;
  hasRemote: boolean;
  invLongA: number;
  invLongB: number;
  invLongSum: number;
  longShareA: number;
  longShareB: number;
  invLatA: number;
  invLatB: number;
  invLatSum: number;
  latShareA: number;
  latShareB: number;
  izEffA: number;
  izEffB: number;
  velA: { va: number; vr: number };
  velB: { va: number; vr: number };
  damageEnabled: boolean;
}

interface PairImpulseResult {
  dVaA: number;
  dVrA: number;
  dYawA: number;
  dVaB: number;
  dVrB: number;
  dYawB: number;
  hitMag: number;
}

function resolveSideQuarterContact(ctx: PairContactContext): PairImpulseResult {
  const {
    a,
    b,
    dt,
    ds,
    dd,
    overlapD,
    aRemote,
    bRemote,
    hasRemote,
    invLongA,
    invLongB,
    invLongSum,
    invLatA,
    invLatB,
    invLatSum,
    latShareA,
    latShareB,
    izEffA,
    izEffB,
    velA,
    velB,
  } = ctx;

  // Side / quarter-panel contact with mass + downforce tire planting + Iz lever-arm torque
  const pushDir = dd >= 0 ? 1 : -1; // points from A -> B (+1 right, -1 left)

  if (hasRemote) {
    // Solid 100% local separation against remote human cars so local car CANNOT phase through telemetry!
    const solidSep = Math.min(0.95, overlapD * 0.92 + 0.04);
    if (!aRemote) a.d -= pushDir * solidSep;
    if (!bRemote) b.d += pushDir * solidSep;
  } else {
    // Mass & downforce-weighted positional separation (soft enough for sustained fender-to-fender PIT engagement)
    const sep = Math.min(0.22, overlapD * 0.42);
    a.d -= pushDir * sep * latShareA;
    b.d += pushDir * sep * latShareB;
  }

  const absDs = Math.abs(ds);
  const leverArm = clamp(absDs - 0.85, 0, 2.25);
  const bIsVictim = ds > 0;
  const victimIz = bIsVictim ? izEffB : izEffA;
  const attackerIz = bIsVictim ? izEffA : izEffB;

  // Textbook 2D rigid-body contact compliance denominator: 1/mA + 1/mB + r_victim^2/Iz_victim
  // Center door-to-door hits (leverArm ~ 0) transfer pure linear momentum; off-center rear-quarter
  // hits naturally partition energy into yaw rotation instead of bouncing fenders apart like pinballs!
  const rotCompliance = leverArm > 0.12 ? (leverArm * leverArm) / victimIz : 0;
  const invContactMass = invLatSum + rotCompliance;
  const mEffContact = 1.0 / invContactMass;

  const closingLat = Math.max(0, (velA.vr - velB.vr) * pushDir);
  const eLat = hasRemote ? 0.28 : 0.08; // Inelastic sheet-metal door rub (zero bouncy pinball!)
  const jImpact = (1.0 + eLat) * closingLat * mEffContact;
  const jPush = Math.min(0.65, overlapD) * (hasRemote ? 36.0 : 32.0) * mEffContact * dt;
  const jLat = clamp(
    jImpact + jPush,
    hasRemote ? 0.45 * mEffContact : 0,
    (hasRemote ? 7.5 : 5.8) * mEffContact,
  );

  // Linear center-of-mass impulse (exact conservation: mLatA * dVrA + mLatB * dVrB = 0)
  // Attenuate linear rebound during sustained quarter-panel PIT contact so fenders stay engaged
  const linScale = leverArm > 0.6 && !hasRemote ? 0.62 : 1.0;
  const dVrA = -pushDir * (jLat * invLatA) * linScale;
  const dVrB = pushDir * (jLat * invLatB) * linScale;

  // Tangential fender-rubbing friction (conserves longitudinal momentum!)
  let dVaA = 0;
  let dVaB = 0;
  if (overlapD > 0.04) {
    const relVa = velA.va - velB.va;
    const jRub = clamp(relVa * 0.08, -1.5, 1.5) / invLongSum;
    dVaA = -jRub * invLongA;
    dVaB = jRub * invLongB;
  }

  if (!aRemote) {
    applyTrackVelDelta(a, dVaA, dVrA);
    a.bodyRollVel = clamp(a.bodyRollVel + dVrA * 0.24, -2.6, 2.6);
  }
  if (!bRemote) {
    applyTrackVelDelta(b, dVaB, dVrB);
    b.bodyRollVel = clamp(b.bodyRollVel + dVrB * 0.24, -2.6, 2.6);
  }

  // REAL LEVER-ARM ROTATIONAL TORQUE: d(omega) = (r x J) / IzEff
  // Heavy & high-downforce cars resist deflection proportionally to IzEff, while committed PIT pushes
  // break rear tire peak slip organically past ~40°!
  let dYawA = 0;
  let dYawB = 0;
  if (leverArm > 0.12) {
    const signDs = ds >= 0 ? 1 : -1;
    const tauImpulse = leverArm * (jImpact * (hasRemote ? 0.58 : 0.4) + jPush * 6.8);
    const victimYawDelta = pushDir * signDs * (tauImpulse / victimIz);
    const attackerYawDelta = pushDir * signDs * ((tauImpulse * 0.16) / attackerIz);

    if (bIsVictim) {
      dYawB = victimYawDelta;
      dYawA = attackerYawDelta;
    } else {
      dYawA = victimYawDelta;
      dYawB = attackerYawDelta;
    }
    if (!aRemote) a.yawVel = clamp(a.yawVel + dYawA, -9.5, 9.5);
    if (!bRemote) b.yawVel = clamp(b.yawVel + dYawB, -9.5, 9.5);
  }

  const hitMag = clamp(0.14 + closingLat * 0.07 + overlapD * 0.18, 0.14, 0.88);
  a.collisionImpulse = Math.max(a.collisionImpulse, hitMag);
  b.collisionImpulse = Math.max(b.collisionImpulse, hitMag);
  applyCarCollisionDamage(
    a,
    b,
    closingLat,
    false,
    Math.abs(velA.vr) >= Math.abs(velB.vr),
    ctx.damageEnabled,
  );

  return { dVaA, dVrA, dYawA, dVaB, dVrB, dYawB, hitMag };
}

function resolveRearEndContact(ctx: PairContactContext): PairImpulseResult {
  const {
    a,
    b,
    spline,
    ds,
    dd,
    overlapS,
    aRemote,
    bRemote,
    hasRemote,
    invLongA,
    invLongB,
    invLongSum,
    longShareA,
    longShareB,
    izEffA,
    izEffB,
    velA,
    velB,
  } = ctx;

  // Rear-end / bump-drafting contact with EXACT Newtonian linear momentum conservation (mA*dVaA + mB*dVaB = 0)
  const pushDir = ds >= 0 ? 1 : -1;
  if (hasRemote) {
    const solidSep = Math.min(1.4, overlapS * 0.92 + 0.06);
    if (!aRemote) a.s = spline.wrapS(a.s - pushDir * solidSep);
    if (!bRemote) b.s = spline.wrapS(b.s + pushDir * solidSep);
  } else {
    const sep = Math.min(0.45, overlapS * 0.65);
    a.s = spline.wrapS(a.s - pushDir * sep * longShareA);
    b.s = spline.wrapS(b.s + pushDir * sep * longShareB);
  }

  let dVaA = 0;
  let dVaB = 0;
  let dYawA = 0;
  let dYawB = 0;
  const relLong = (velA.va - velB.va) * pushDir;
  if (relLong > 0 || hasRemote) {
    const effRel = Math.max(relLong, hasRemote ? 2.5 : 0);
    const eLong = 0.22;
    const jLong = ((1.0 + eLong) * effRel) / invLongSum;
    const rawDVaA = -pushDir * (jLong * invLongA);
    const rawDVaB = pushDir * (jLong * invLongB);
    const peakDelta = Math.max(Math.abs(rawDVaA), Math.abs(rawDVaB));
    const capScale = peakDelta > 24.0 ? 24.0 / peakDelta : 1.0;

    dVaA = rawDVaA * capScale;
    dVaB = rawDVaB * capScale;
    if (!aRemote) {
      applyTrackVelDelta(a, dVaA, 0);
      a.bodyPitchVel = clamp(a.bodyPitchVel - dVaA * 0.055, -1.2, 1.2);
    }
    if (!bRemote) {
      applyTrackVelDelta(b, dVaB, 0);
      b.bodyPitchVel = clamp(b.bodyPitchVel - dVaB * 0.055, -1.2, 1.2);
    }

    if (Math.abs(dd) > 0.6 && relLong > 3.2) {
      const latArm = clamp(Math.abs(dd) - 0.5, 0, 1.45);
      const sideSign = dd >= 0 ? 1 : -1;
      const cornerTau = latArm * jLong * capScale * 0.18;
      if (ds > 0) {
        dYawB = -sideSign * clamp(cornerTau / izEffB, 0, 2.8);
        dYawA = sideSign * clamp((cornerTau * 0.18) / izEffA, 0, 1.2);
      } else {
        dYawA = sideSign * clamp(cornerTau / izEffA, 0, 2.8);
        dYawB = -sideSign * clamp((cornerTau * 0.18) / izEffB, 0, 1.2);
      }
      if (!aRemote) a.yawVel = clamp(a.yawVel + dYawA, -10.5, 10.5);
      if (!bRemote) b.yawVel = clamp(b.yawVel + dYawB, -10.5, 10.5);
    }
  }
  const hitMag = clamp(0.24 + Math.max(0, relLong) * 0.05, 0.24, 0.95);
  a.collisionImpulse = Math.max(a.collisionImpulse, hitMag);
  b.collisionImpulse = Math.max(b.collisionImpulse, hitMag);
  applyCarCollisionDamage(a, b, Math.max(0, relLong), true, ds >= 0, ctx.damageEnabled);

  return { dVaA, dVrA: 0, dYawA, dVaB, dVrB: 0, dYawB, hitMag };
}

function emitRemoteBumpIfNeeded(
  a: CarState,
  b: CarState,
  bRemote: boolean,
  imp: PairImpulseResult,
  onRemoteBump: (evt: RemoteBumpEvent) => void,
): void {
  if (!a.isPlayer && !b.isPlayer) return;
  const remoteCar = bRemote ? b : a;
  const targetSlot = parseRemoteSlot(remoteCar);
  if (targetSlot === null) return;
  const rVa = bRemote ? imp.dVaB : imp.dVaA;
  const rVr = bRemote ? imp.dVrB : imp.dVrA;
  const rYaw = bRemote ? imp.dYawB : imp.dYawA;
  if (Math.abs(rVa) + Math.abs(rVr) + Math.abs(rYaw) > 0.25) {
    onRemoteBump({
      targetSlot,
      dVa: clamp(rVa, -16, 16),
      dVr: clamp(rVr, -12, 12),
      dYaw: clamp(rYaw, -4.5, 4.5),
      hitMag: clamp(imp.hitMag, 0.15, 0.95),
    });
  }
}

function resolveCarPairCollision(
  a: CarState,
  b: CarState,
  spline: TrackSpline,
  dt: number,
  noRemoteContact: boolean,
  damageEnabled: boolean,
  onRemoteBump: ((evt: RemoteBumpEvent) => void) | undefined,
): void {
  const aRemote = Boolean(a.isRemoteHuman);
  const bRemote = Boolean(b.isRemoteHuman);
  if (noRemoteContact && (aRemote || bRemote)) return;
  if (aRemote && bRemote) return;
  // Disable collision impulses from teleporting/speed-hacking P2P griefers
  if (a.p2pSuspect || b.p2pSuspect) return;
  const ds = spline.deltaS(a.s, b.s); // >0 means b is ahead of a
  if (Math.abs(ds) >= COLLISION_CAR_LENGTH) return;
  const dd = b.d - a.d; // >0 means b is to the right of a
  if (Math.abs(dd) >= COLLISION_CAR_WIDTH) return;
  // Allow airborne stunt jumpers to soar cleanly OVER rival roofs!
  if (spline.hasStuntFeatures && Math.abs(a.yOffset - b.yOffset) > 1.85) return;

  const invLongA = 1 / a.spec.massKg;
  const invLongB = 1 / b.spec.massKg;
  const invLongSum = invLongA + invLongB;
  const longShareA = invLongA / invLongSum;
  const longShareB = invLongB / invLongSum;

  const aeroA = computeAeroLoad(a);
  const aeroB = computeAeroLoad(b);
  const invLatA = 1 / computeLatEffMass(a, aeroA);
  const invLatB = 1 / computeLatEffMass(b, aeroB);
  const invLatSum = invLatA + invLatB;
  const latShareA = invLatA / invLatSum;
  const latShareB = invLatB / invLatSum;
  const izEffA = computeEffIz(a, aeroA);
  const izEffB = computeEffIz(b, aeroB);

  const overlapS = COLLISION_CAR_LENGTH - Math.abs(ds);
  const overlapD = COLLISION_CAR_WIDTH - Math.abs(dd);
  const hasRemote = aRemote || bRemote;

  const ctx: PairContactContext = {
    a,
    b,
    spline,
    dt,
    ds,
    dd,
    overlapS,
    overlapD,
    aRemote,
    bRemote,
    hasRemote,
    invLongA,
    invLongB,
    invLongSum,
    longShareA,
    longShareB,
    invLatA,
    invLatB,
    invLatSum,
    latShareA,
    latShareB,
    izEffA,
    izEffB,
    velA: getTrackVel(a),
    velB: getTrackVel(b),
    damageEnabled,
  };

  const imp = overlapD < overlapS ? resolveSideQuarterContact(ctx) : resolveRearEndContact(ctx);

  // Notify WebRTC P2P session when our local player car physically bumps a remote human peer!
  if (hasRemote && onRemoteBump) {
    emitRemoteBumpIfNeeded(a, b, bRemote, imp, onRemoteBump);
  }
}

/**
 * Resolve continuous rigid-body pairwise collisions with REAL lever-arm torque (tau = r x F / Iz)
 * and slipstream drafting.
 * - Light taps on a rear quarter give a realistic 10-15° wiggle that the rival catches.
 * - Sustained firm pressure pushing through a rival's rear quarter continuously applies torque
 *   until their rear tires break past peak slip (~40°), causing an authentic physics-driven spinout!
 * - In live P2P FULL CONTACT mode, collisions with `isRemoteHuman` cars apply solid 100% separation
 *   to the local car (zero phasing through remote telemetry!) and emit a bounded `RemoteBumpEvent`
 *   so the remote player also receives the real physical bump impulse over WebRTC!
 */
export function resolveCarInteractions(
  cars: CarState[],
  spline: TrackSpline,
  dt: number,
  options?: {
    noRemoteContact?: boolean;
    damageEnabled?: boolean;
    onRemoteBump?: (evt: RemoteBumpEvent) => void;
  },
): void {
  updateSlipstreamDrafting(cars, spline, dt);

  // Newtonian mass + aerodynamic downforce + rotational inertia (Iz) pairwise contact
  // (zero canned spin triggers; 100% solo Time Attack compatible since loop is skipped when n === 1)
  const n = cars.length;
  const noRemoteContact = Boolean(options?.noRemoteContact);
  const damageEnabled = Boolean(options?.damageEnabled);
  const onRemoteBump = options?.onRemoteBump;
  for (let i = 0; i < n; i++) {
    const a = cars[i];
    if (a.eliminated) continue;
    for (let j = i + 1; j < n; j++) {
      const b = cars[j];
      if (b.eliminated) continue;
      resolveCarPairCollision(a, b, spline, dt, noRemoteContact, damageEnabled, onRemoteBump);
    }
  }
}
