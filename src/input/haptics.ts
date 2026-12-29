import type { CarState, GameSettings, TrackSurfaceKind } from '../sim/types';
import {
  DualSenseWebHidManager,
  type DualSenseDemoCue,
  type DualSenseStatus,
} from './dualsenseTriggers';

export interface HapticFrame {
  strong: number; // 0..1 Left heavy low-freq motor (curbs, gear kicks, impacts, landings, gravel thuds)
  weak: number; // 0..1 Right crisp high-freq motor (tire slip, drift hum, ice/gravel grit, scrapes)
  leftTrigger: number; // 0..1 L2 fallback trigger rumble (for Xbox Impulse Triggers when WebHID not used)
  rightTrigger: number; // 0..1 R2 fallback trigger rumble (for Xbox Impulse Triggers when WebHID not used)
  highPriority: boolean;
}

export interface HapticSlotMemory {
  lastGear: number;
  lastYOffset: number;
  lastBoostActive: boolean;
  shiftStartMs: number;
  shiftKickUntilMs: number;
  shiftKickStrength: number;
  shiftKickIsDown: boolean;
  boostKickStartMs: number;
  boostKickUntilMs: number;
  landingStartMs: number;
  landingKickUntilMs: number;
  landingKickStrength: number;
  hitStartMs: number;
  hitUntilMs: number;
  hitPeak: number;
  lastLap: number;
  lapTickUntilMs: number;
  lastSentMs: number;
  wasActive: boolean;
}

interface ExtendedVibrationActuator {
  type?: string;
  effects?: readonly string[];
  playEffect?: (
    type: string,
    params: {
      startDelay?: number;
      duration: number;
      weakMagnitude?: number;
      strongMagnitude?: number;
      leftTrigger?: number;
      rightTrigger?: number;
    },
  ) => Promise<string> | void;
  reset?: () => Promise<string> | void;
}

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

export function createHapticSlotMemory(): HapticSlotMemory {
  return {
    lastGear: 1,
    lastYOffset: 0,
    lastBoostActive: false,
    shiftStartMs: -1000,
    shiftKickUntilMs: 0,
    shiftKickStrength: 0,
    shiftKickIsDown: false,
    boostKickStartMs: -1000,
    boostKickUntilMs: 0,
    landingStartMs: -1000,
    landingKickUntilMs: 0,
    landingKickStrength: 0,
    hitStartMs: -1000,
    hitUntilMs: 0,
    hitPeak: 0,
    lastLap: 0,
    lapTickUntilMs: 0,
    lastSentMs: -1000,
    wasActive: false,
  };
}

interface HapticAccum {
  strong: number;
  weak: number;
  leftTrigger: number;
  rightTrigger: number;
  highPriority: boolean;
}

function applyGearShiftHaptics(
  acc: HapticAccum,
  car: CarState,
  mem: HapticSlotMemory,
  speedNorm: number,
  nowMs: number,
): void {
  // 1. 2-Stage Mechanical Gear-Shift Clunk (initial torque strike -> crisp clutch gap -> lockup settle)
  if (car.gear !== mem.lastGear && car.speed > 14) {
    const massPunch = clamp01((car.spec.massKg - 680) / 900) * 0.14;
    mem.shiftStartMs = nowMs;
    if (car.gear > mem.lastGear) {
      mem.shiftKickUntilMs = nowMs + 95;
      mem.shiftKickStrength = clamp01(0.48 + 0.22 * speedNorm + massPunch);
      mem.shiftKickIsDown = false;
    } else {
      mem.shiftKickUntilMs = nowMs + 58;
      mem.shiftKickStrength = 0.3;
      mem.shiftKickIsDown = true;
    }
    acc.highPriority = true;
  }
  mem.lastGear = car.gear;
  if (nowMs >= mem.shiftKickUntilMs) return;

  const elapsed = Math.max(0, nowMs - mem.shiftStartMs);
  if (mem.shiftKickIsDown) {
    // Crisp rev-match blip centered across both grips with subtle right-grip treble edge
    const env = 1 - elapsed / 58;
    acc.weak = Math.max(acc.weak, mem.shiftKickStrength * (0.45 + 0.55 * env));
    acc.strong = Math.max(acc.strong, mem.shiftKickStrength * (0.34 + 0.34 * env));
    return;
  }
  // 0..26ms crisp initial strike -> 26..42ms mechanical gap -> 42..95ms clutch lockup settle
  let env = 1.0;
  if (elapsed > 26 && elapsed <= 42) {
    env = 0.28;
  } else if (elapsed > 42) {
    env = 0.68 * (1 - (elapsed - 42) / 53);
  }
  acc.strong = Math.max(acc.strong, mem.shiftKickStrength * env);
  acc.weak = Math.max(acc.weak, mem.shiftKickStrength * (elapsed <= 26 ? 0.62 : 0.52) * env);
}

function applyAirborneLandingAndLapHaptics(
  acc: HapticAccum,
  car: CarState,
  mem: HapticSlotMemory,
  airborne: boolean,
  nowMs: number,
): void {
  // 2. Weightless Crest Liftoff Silence -> 2-Stage Shock-Absorber Touchdown & Rebound
  if (mem.lastYOffset > 0.08 && car.yOffset <= 0.025) {
    const dropForce = clamp01(mem.lastYOffset / 1.25);
    mem.landingStartMs = nowMs;
    mem.landingKickUntilMs = nowMs + 130;
    mem.landingKickStrength = 0.5 + dropForce * 0.48;
    acc.highPriority = true;
  }
  mem.lastYOffset = car.yOffset;
  if (nowMs < mem.landingKickUntilMs) {
    const elapsed = Math.max(0, nowMs - mem.landingStartMs);
    const env = elapsed < 34 ? 1.0 : Math.pow(1 - (elapsed - 34) / 96, 1.5);
    acc.strong = Math.max(acc.strong, mem.landingKickStrength * env);
    acc.weak = Math.max(acc.weak, mem.landingKickStrength * (elapsed < 34 ? 0.64 : 0.52) * env);
  } else if (!airborne && car.normalLoad > 1.3 && car.speed > 18) {
    // Banked bowl / valley compression thrum balanced across both grips
    const comp = clamp01((car.normalLoad - 1.3) / 0.5);
    acc.strong = Math.max(acc.strong, comp * 0.4);
    acc.weak = Math.max(acc.weak, comp * 0.3);
  }

  // Subtle lap-crossing double micro-tap (only when lap increments during live racing)
  if (mem.lastLap > 0 && car.lap > mem.lastLap) {
    mem.lapTickUntilMs = nowMs + 55;
    acc.highPriority = true;
  }
  mem.lastLap = car.lap;
  if (nowMs < mem.lapTickUntilMs) {
    acc.weak = Math.max(acc.weak, 0.26);
    acc.strong = Math.max(acc.strong, 0.16);
  }
}

function applySurfaceAndCurbHaptics(
  acc: HapticAccum,
  car: CarState,
  airborne: boolean,
  speedNorm: number,
  nowMs: number,
): void {
  if (airborne) return;

  // 3. On-Track Active Surface Micro-Textures (suppressed cleanly while airborne!)
  if (!car.offTrack && car.speed > 8) {
    if (car.activeSurface === 'gravel') {
      // Dual-layer stochastic gravel: sharp stone pings (right VCA) + loose washboard rumble (left VCA)
      const pebblePing = Math.pow(Math.abs(Math.sin(car.s * 3.85) * Math.cos(car.s * 6.3)), 1.7);
      const washboard = 0.55 + 0.45 * Math.abs(Math.sin(car.s * 1.9));
      const gravelWeak = (0.22 + speedNorm * 0.38) * (0.48 + 0.52 * pebblePing);
      const gravelStrong = (0.14 + speedNorm * 0.26) * washboard;
      acc.weak = Math.max(acc.weak, gravelWeak);
      acc.strong = Math.max(acc.strong, gravelStrong);
    } else if (car.activeSurface === 'ice' && (car.tireSlip > 0.18 || Math.abs(car.latG) > 0.35)) {
      // Crystalline ice-shaving flutter balanced across both grips
      const shimmer = 0.72 + 0.28 * Math.abs(Math.sin(nowMs * 0.12));
      const iceSkid = clamp01(Math.max(car.tireSlip, Math.abs(car.latG) / 2.1));
      const iceMag = (0.14 + iceSkid * 0.34 * (0.4 + 0.6 * speedNorm)) * shimmer;
      acc.weak = Math.max(acc.weak, iceMag);
      acc.strong = Math.max(acc.strong, iceMag * 0.78);
    }
  }

  // 4. Directional Speed-Phased Sawtooth Curbs (phase-locked to 5.5m painted blocks + L/R stereo bias!)
  if (car.onCurb && car.speed > 8) {
    const stripeWave = Math.sin((car.s / 5.5) * Math.PI * 2);
    if (stripeWave > -0.1) {
      const sharpEdge = Math.pow(clamp01((stripeWave + 0.1) / 1.1), 0.75);
      const curbStrength = (0.44 + speedNorm * 0.42) * (0.52 + 0.48 * sharpEdge);
      const isRightCurb = car.d > 0.5;
      const isLeftCurb = car.d < -0.5;
      const leftBias = isRightCurb ? 0.84 : 1.0;
      const rightBias = isLeftCurb ? 0.54 : isRightCurb ? 0.94 : 0.68;
      acc.strong = Math.max(acc.strong, curbStrength * leftBias);
      acc.weak = Math.max(acc.weak, curbStrength * rightBias);
      acc.highPriority = true;
    }
  }

  // 7. Off-Track Verge Heavy Rough Chatter
  if (car.offTrack && car.speed > 6) {
    const bump = Math.abs(Math.sin(car.s * 1.85) * Math.cos(car.s * 3.1));
    const verge = (0.34 + speedNorm * 0.44) * (0.48 + 0.52 * bump);
    acc.strong = Math.max(acc.strong, verge);
    acc.weak = Math.max(acc.weak, verge * 0.88);
  }
}

function applySlipDriftAndBoostHaptics(
  acc: HapticAccum,
  car: CarState,
  mem: HapticSlotMemory,
  airborne: boolean,
  speedNorm: number,
  nowMs: number,
): void {
  // 5. Progressive Tire-Slip & Grip-Limit Scrub (bilateral from onset so launch/corner slip never feels one-sided!)
  if (!airborne && car.speed > 12 && car.tireSlip > 0.28) {
    const slipFrac = clamp01((car.tireSlip - 0.28) / 0.72);
    const freqMod = 0.9 + 0.1 * Math.sin(nowMs * (0.04 + slipFrac * 0.08));
    const slipWeak = (0.14 + slipFrac * 0.58 * (0.4 + 0.6 * speedNorm)) * freqMod;
    acc.weak = Math.max(acc.weak, slipWeak);
    acc.strong = Math.max(
      acc.strong,
      slipWeak * 0.78,
      slipFrac > 0.32 ? (slipFrac - 0.32) * 0.48 : 0,
    );
  }

  // 6. Power-Drift Twin-Motor Slide Hum & Multi-Stage Drift-Exit Boost Ignition Wave
  if (!airborne && car.isDrifting && car.speed > 14) {
    const driftMag = clamp01(Math.abs(car.slipAngle) / 0.48);
    const slideFlutter = 0.84 + 0.16 * Math.sin(nowMs * 0.065);
    acc.weak = Math.max(acc.weak, (0.34 + driftMag * 0.44) * slideFlutter);
    acc.strong = Math.max(acc.strong, 0.18 + driftMag * 0.3);
    acc.rightTrigger = Math.max(acc.rightTrigger, 0.14 + driftMag * 0.26);
  }
  const boosting = car.boostTimer > 0 || car.padBoostTimer > 0;
  if (boosting && !mem.lastBoostActive) {
    mem.boostKickStartMs = nowMs;
    mem.boostKickUntilMs = nowMs + 145;
    acc.highPriority = true;
  }
  mem.lastBoostActive = boosting;
  if (nowMs < mem.boostKickUntilMs) {
    const bEl = Math.max(0, nowMs - mem.boostKickStartMs);
    const bEnv = bEl < 40 ? 1.0 : 1 - (bEl - 40) / 105;
    acc.strong = Math.max(acc.strong, (car.padBoostTimer > 0 ? 0.94 : 0.82) * bEnv);
    acc.weak = Math.max(acc.weak, (car.padBoostTimer > 0 ? 0.72 : 0.56) * bEnv);
  }
  if (boosting) {
    const burnPulse = 0.82 + 0.18 * Math.sin(nowMs * 0.085);
    acc.weak = Math.max(acc.weak, (car.padBoostTimer > 0 ? 0.56 : 0.46) * burnPulse);
    acc.strong = Math.max(acc.strong, (car.padBoostTimer > 0 ? 0.42 : 0.32) * burnPulse);
    acc.rightTrigger = Math.max(acc.rightTrigger, 0.52);
  }
}

function applyStuntAndHazardHaptics(
  acc: HapticAccum,
  car: CarState,
  airborne: boolean,
  nowMs: number,
): void {
  // 6b. Stunt & Chaos Track Tactile Textures (Smash Gates, Ramps, 360° Loop G-Load, Hydroplane Splash, Crosswinds!)
  if (car.smashImpulse > 0.2) {
    acc.strong = Math.max(acc.strong, car.smashImpulse * 0.88);
    acc.weak = Math.max(acc.weak, car.smashImpulse * 0.92);
    acc.highPriority = true;
  }
  if (car.rampImpulse > 0.25) {
    acc.strong = Math.max(acc.strong, car.rampImpulse * 0.68);
    acc.weak = Math.max(acc.weak, car.rampImpulse * 0.44);
    acc.highPriority = true;
  }
  if (car.inPuddle && !airborne && car.speed > 14) {
    const splashWave = 0.65 + 0.35 * Math.abs(Math.sin(nowMs * 0.095));
    acc.weak = Math.max(acc.weak, 0.46 * splashWave);
    acc.strong = Math.max(acc.strong, 0.28 * splashWave);
  }
  if (car.onLoop && car.speed > 20) {
    // Deep centripetal G-compression hum balanced across both grips while riding a 360° loop!
    acc.strong = Math.max(acc.strong, 0.34);
    acc.weak = Math.max(acc.weak, 0.26);
  }
  if (Math.abs(car.crosswindForce) > 3.5 && car.speed > 16) {
    const gust = clamp01((Math.abs(car.crosswindForce) - 3.5) / 8.0);
    const buff = 0.7 + 0.3 * Math.sin(nowMs * 0.06);
    const windMag = gust * 0.28 * buff;
    const leftPush = car.crosswindForce > 0;
    acc.strong = Math.max(acc.strong, windMag * (leftPush ? 0.95 : 0.72));
    acc.weak = Math.max(acc.weak, windMag * (leftPush ? 0.72 : 0.95));
  }
}

function applyBrakingAeroAndSpinHaptics(
  acc: HapticAccum,
  car: CarState,
  airborne: boolean,
  speedNorm: number,
  nowMs: number,
): void {
  // 8. Hard Braking ABS Pulse (rhythmic ~14 Hz body shudder + fallback trigger pulse for non-WebHID)
  if (!airborne && car.braking && car.speed > 16) {
    const absWave = Math.sin(nowMs * 0.09) > 0 ? 1.0 : 0.32;
    const brakeLoad = clamp01(-car.longG / 1.55) * (0.35 + 0.65 * speedNorm);
    acc.leftTrigger = Math.max(acc.leftTrigger, (0.22 + brakeLoad * 0.58) * absWave);
    acc.strong = Math.max(acc.strong, (0.14 + brakeLoad * 0.36) * absWave);
    acc.weak = Math.max(acc.weak, (0.2 + brakeLoad * 0.38) * absWave);
  }

  // 9. Slipstream Aero Buffet + High-RPM Redline Engine Pulse (bilateral across both grips; strictly zero at normal cruise!)
  if (car.draftAmount > 0.25 && car.speed > 40) {
    const buffet = 0.72 + 0.28 * Math.sin(nowMs * 0.055);
    const draftMag = car.draftAmount * 0.26 * buffet;
    acc.weak = Math.max(acc.weak, draftMag);
    acc.strong = Math.max(acc.strong, draftMag * 0.88);
  }
  const rpmRatio = clamp01((car.rpm - 1800) / Math.max(1000, car.spec.maxRpm - 1800));
  if (!airborne && rpmRatio > 0.91 && car.throttleVisual > 0.55 && car.speed > 20) {
    const redPulse = Math.sin(nowMs * 0.11) > 0 ? 1.0 : 0.25;
    const redStrength = clamp01((rpmRatio - 0.91) / 0.09);
    const redMag = (0.1 + redStrength * 0.16) * redPulse;
    acc.strong = Math.max(acc.strong, redMag * 0.92);
    acc.weak = Math.max(acc.weak, redMag);
  }

  // 10. High-Angle Spinout Shudder (PIT maneuver traction break!)
  if (!airborne && car.spinFactor > 0.22 && car.speed > 10) {
    const shudder = car.spinFactor * (0.62 + 0.38 * Math.abs(Math.sin(nowMs * 0.058)));
    acc.strong = Math.max(acc.strong, shudder * 0.9);
    acc.weak = Math.max(acc.weak, shudder * 0.84);
    acc.highPriority = true;
  }
}

function applyWallAndCollisionHaptics(
  acc: HapticAccum,
  car: CarState,
  mem: HapticSlotMemory,
  nowMs: number,
): void {
  // 11. Directional Barrier Wall Scrape (metallic grinding buzz biased toward scraped wall side!)
  if (car.wallScraping > 0.12) {
    const scrape = clamp01(car.wallScraping);
    const grit = 0.78 + 0.22 * Math.abs(Math.sin(nowMs * 0.14));
    const rightWall = car.d > 0;
    acc.weak = Math.max(acc.weak, (0.4 + scrape * 0.56) * grit * (rightWall ? 1.0 : 0.82));
    acc.strong = Math.max(acc.strong, (0.24 + scrape * 0.4) * grit * (rightWall ? 0.78 : 1.0));
  }

  // 12. Multi-Stage Car-to-Car Collision & PIT Slam (28ms heavy impact -> 75ms metallic crunch decay!)
  if (car.collisionImpulse > 0.1) {
    const hit = clamp01(car.collisionImpulse);
    if (hit > mem.hitPeak || nowMs >= mem.hitUntilMs) {
      mem.hitStartMs = nowMs;
      mem.hitUntilMs = nowMs + 100;
      mem.hitPeak = hit;
    }
    acc.highPriority = true;
  }
  if (nowMs < mem.hitUntilMs) {
    const hEl = Math.max(0, nowMs - mem.hitStartMs);
    const hEnv = hEl < 28 ? 1.0 : Math.pow(1 - (hEl - 28) / 72, 1.35);
    acc.strong = Math.max(acc.strong, (0.5 + mem.hitPeak * 0.5) * hEnv);
    acc.weak = Math.max(acc.weak, (0.38 + mem.hitPeak * 0.56) * (hEl < 28 ? 1.0 : 0.82 * hEnv));
  } else {
    mem.hitPeak = 0;
  }
}

function applyPitRepairHaptics(acc: HapticAccum, car: CarState, nowMs: number): void {
  if (car.inPitRepair && car.health < 0.999) {
    const wave = 0.78 + 0.22 * Math.sin(nowMs * 0.075);
    acc.strong = Math.max(acc.strong, 0.22 * wave);
    acc.weak = Math.max(acc.weak, 0.26 * wave);
  } else if (car.pitRepairFlash > 0.78) {
    acc.strong = Math.max(acc.strong, 0.42);
    acc.weak = Math.max(acc.weak, 0.48);
    acc.highPriority = true;
  }
}

/**
 * High-resolution tactile physics-to-actuator synthesizer for PS5 DualSense VCA body motors
 * (120 Hz USB / 60 Hz BT) and standard Web Gamepad API controllers.
 *
 * - Keeps smooth flat straight tarmac strictly silent (0.00) for wide dynamic range.
 * - Uses multi-stage mechanical envelopes (2-stage upshift clunk, shock-absorber landing rebound,
 *   metallic collision slam + crunch tail), directional Left/Right curb & wall stereo bias,
 *   stochastic gravel stone pings, crystalline ice shear, and redline shift tickle.
 */
export function computeCarHaptics(
  car: CarState,
  mem: HapticSlotMemory,
  settings: Pick<GameSettings, 'hapticsEnabled' | 'hapticsIntensity'>,
  nowMs: number,
  isPaused: boolean,
): HapticFrame {
  const intensity = clamp01(settings.hapticsIntensity ?? 0.9);
  if (isPaused || !settings.hapticsEnabled || intensity <= 0.001) {
    return { strong: 0, weak: 0, leftTrigger: 0, rightTrigger: 0, highPriority: false };
  }

  const acc: HapticAccum = {
    strong: 0,
    weak: 0,
    leftTrigger: 0,
    rightTrigger: 0,
    highPriority: false,
  };
  const speedNorm = clamp01(car.speed / Math.max(25, car.spec.topSpeed));
  const airborne = car.yOffset > 0.06;

  applyGearShiftHaptics(acc, car, mem, speedNorm, nowMs);
  applyAirborneLandingAndLapHaptics(acc, car, mem, airborne, nowMs);
  applySurfaceAndCurbHaptics(acc, car, airborne, speedNorm, nowMs);
  applySlipDriftAndBoostHaptics(acc, car, mem, airborne, speedNorm, nowMs);
  applyStuntAndHazardHaptics(acc, car, airborne, nowMs);
  applyBrakingAeroAndSpinHaptics(acc, car, airborne, speedNorm, nowMs);
  applyWallAndCollisionHaptics(acc, car, mem, nowMs);
  applyPitRepairHaptics(acc, car, nowMs);

  // DualSense VCAs are isolated per grip: enforce a subtle bilateral coupling floor (>= 50% of the
  // louder grip) whenever rumble is active so no cue buzzes only one side of the controller, while
  // preserving directional L/R stereo panning on curbs and barrier scrapes.
  if (acc.strong > 0 || acc.weak > 0) {
    acc.strong = Math.max(acc.strong, acc.weak * 0.5);
    acc.weak = Math.max(acc.weak, acc.strong * 0.5);
  }

  return {
    strong: clamp01(acc.strong * intensity),
    weak: clamp01(acc.weak * intensity),
    leftTrigger: clamp01(acc.leftTrigger * intensity),
    rightTrigger: clamp01(acc.rightTrigger * intensity),
    highPriority: acc.highPriority,
  };
}

/**
 * Multi-player Gamepad Haptics Engine supporting PS5 DualSense unified WebHID
 * (Adaptive Triggers + Sony Enhanced V2 VCA chassis rumble) and standard Web Gamepad API controllers.
 */
export class GamepadHapticsEngine {
  private slots: HapticSlotMemory[] = [
    createHapticSlotMemory(),
    createHapticSlotMemory(),
    createHapticSlotMemory(),
    createHapticSlotMemory(),
  ];
  readonly dualsense = new DualSenseWebHidManager();

  init(): void {
    void this.dualsense.initAutoReconnect();
  }

  getDualSenseStatus(): DualSenseStatus {
    return this.dualsense.getStatus();
  }

  onDualSenseStatusChange(fn: (status: DualSenseStatus) => void): () => void {
    return this.dualsense.onStatusChange(fn);
  }

  connectDualSense(triggerIntensity = 0.55, rumbleIntensity = 0.9): Promise<DualSenseStatus> {
    return this.dualsense.requestConnect(triggerIntensity, rumbleIntensity);
  }

  testDualSenseTriggers(triggerIntensity = 0.55, rumbleIntensity = 0.9): void {
    this.dualsense.pulseTestEffect(triggerIntensity, rumbleIntensity);
  }

  playDemoCue(
    cue: DualSenseDemoCue,
    settings: Pick<
      GameSettings,
      'hapticsEnabled' | 'hapticsIntensity' | 'triggerResistanceIntensity'
    >,
  ): void {
    if (!settings.hapticsEnabled) return;
    if (this.dualsense.isConnected()) {
      this.dualsense.playDemoCue(
        cue,
        settings.triggerResistanceIntensity ?? 0.55,
        settings.hapticsIntensity ?? 0.9,
      );
      return;
    }
    // Standard Gamepad API fallback demo pulse
    const map: Record<DualSenseDemoCue, [number, number, number]> = {
      curbs: [0.68, 0.52, 260],
      gravel: [0.35, 0.58, 360],
      shift: [0.72, 0.38, 120],
      boost: [0.65, 0.55, 380],
      impact: [0.95, 0.85, 220],
      'grip-drop': [0.32, 0.62, 340],
    };
    const [s, w, dur] = map[cue];
    this.pulseEvent(0, s, w, dur, settings as GameSettings);
  }

  pulseUiTick(
    kind: 'move' | 'confirm' | 'back',
    settings: Pick<GameSettings, 'hapticsEnabled' | 'hapticsIntensity'>,
  ): void {
    if (!settings.hapticsEnabled || settings.hapticsIntensity <= 0.05) return;
    const scale = clamp01(settings.hapticsIntensity) * 0.45;
    if (kind === 'move') {
      this.pulseEvent(0, 0.16 * scale, 0.22 * scale, 18, settings as GameSettings);
    } else if (kind === 'confirm') {
      this.pulseEvent(0, 0.22 * scale, 0.36 * scale, 28, settings as GameSettings);
    } else {
      this.pulseEvent(0, 0.16 * scale, 0.18 * scale, 24, settings as GameSettings);
    }
  }

  reset(): void {
    for (let i = 0; i < this.slots.length; i++) {
      this.slots[i] = createHapticSlotMemory();
    }
    this.stopAll();
  }

  update(
    humanCars: CarState[],
    settings: GameSettings,
    nowMs: number,
    isPaused: boolean,
    surface?: TrackSurfaceKind,
    phase?: 'countdown' | 'racing' | 'finished',
    countdownBeat?: number,
  ): void {
    const dsConnected = this.dualsense.isConnected();
    const rawPads =
      typeof navigator !== 'undefined' && typeof navigator.getGamepads === 'function'
        ? Array.from(navigator.getGamepads())
        : [];
    const connectedPads = rawPads.filter((g): g is Gamepad => g !== null && g.connected);

    // Compute P1 haptics first so shift memory & VCA rumble values are fresh on the exact shift frame
    let p1Frame: HapticFrame | null = null;
    if (humanCars.length > 0 && (dsConnected || connectedPads.length > 0)) {
      p1Frame = computeCarHaptics(humanCars[0], this.slots[0], settings, nowMs, isPaused);
    }

    // 1. When WebHID owns P1 DualSense, drive 10-zone Adaptive Triggers, Enhanced V2 VCA body rumble,
    //    AND live RGB Lightbar + 5-LED RPM strip in one unified packet (zero Chrome Gamepad contention!)
    if (humanCars.length > 0 && dsConnected) {
      const shiftKickActive =
        nowMs < this.slots[0].shiftKickUntilMs && !this.slots[0].shiftKickIsDown;
      this.dualsense.updateFromCar(
        humanCars[0],
        settings,
        nowMs,
        isPaused,
        { surface, phase, shiftKickActive, countdownBeat },
        p1Frame
          ? { strong: p1Frame.strong, weak: p1Frame.weak, highPriority: p1Frame.highPriority }
          : { strong: 0, weak: 0 },
      );
    }

    if (connectedPads.length === 0) return;

    for (let slot = 0; slot < Math.min(humanCars.length, connectedPads.length, 4); slot++) {
      // Skip Chrome Gamepad API vibration on slot 0 while DualSense WebHID drives Enhanced V2 VCA directly
      if (slot === 0 && dsConnected) continue;

      const pad = connectedPads[slot];
      const actuator = (pad as unknown as { vibrationActuator?: ExtendedVibrationActuator })
        .vibrationActuator;
      if (!actuator || typeof actuator.playEffect !== 'function') continue;

      const mem = this.slots[slot];
      const frame =
        slot === 0 && p1Frame
          ? p1Frame
          : computeCarHaptics(humanCars[slot], mem, settings, nowMs, isPaused);
      const isActive =
        frame.strong > 0.015 ||
        frame.weak > 0.015 ||
        frame.leftTrigger > 0.015 ||
        frame.rightTrigger > 0.015;

      // Throttle routine updates to ~30 Hz (33 ms); send immediately on discrete hits or clean zero-out
      if (!isActive) {
        if (mem.wasActive) {
          mem.wasActive = false;
          mem.lastSentMs = nowMs;
          this.stopActuator(actuator);
        }
        continue;
      }

      if (!frame.highPriority && nowMs - mem.lastSentMs < 33) {
        continue;
      }

      mem.wasActive = true;
      mem.lastSentMs = nowMs;
      this.dispatchEffect(actuator, frame);
    }
  }

  /**
   * Short tactile confirmation pulse (e.g. countdown beep / GO launch / lap crossed).
   */
  pulseEvent(
    slot: number,
    strong: number,
    weak: number,
    durationMs: number,
    settings: GameSettings,
  ): void {
    if (!settings.hapticsEnabled || settings.hapticsIntensity <= 0.001) return;
    const scale = clamp01(settings.hapticsIntensity);
    if (slot === 0 && this.dualsense.isConnected()) {
      this.dualsense.pulseBodyRumble(clamp01(strong * scale), clamp01(weak * scale), durationMs);
      return;
    }
    if (typeof navigator === 'undefined' || typeof navigator.getGamepads !== 'function') return;
    const connectedPads = Array.from(navigator.getGamepads()).filter(
      (g): g is Gamepad => g !== null && g.connected,
    );
    const pad = connectedPads[slot];
    const actuator = (pad as unknown as { vibrationActuator?: ExtendedVibrationActuator })
      ?.vibrationActuator;
    if (!actuator || typeof actuator.playEffect !== 'function') return;
    try {
      void actuator.playEffect('dual-rumble', {
        startDelay: 0,
        duration: durationMs,
        strongMagnitude: clamp01(strong * scale),
        weakMagnitude: clamp01(weak * scale),
      });
    } catch {
      // Ignore browser-specific actuator rejection
    }
  }

  stopAll(): void {
    for (const mem of this.slots) {
      mem.wasActive = false;
    }
    void this.dualsense.releaseAll();
    if (typeof navigator === 'undefined' || typeof navigator.getGamepads !== 'function') return;
    const rawPads = Array.from(navigator.getGamepads());
    for (const pad of rawPads) {
      if (!pad || !pad.connected) continue;
      const actuator = (pad as unknown as { vibrationActuator?: ExtendedVibrationActuator })
        .vibrationActuator;
      if (actuator) this.stopActuator(actuator);
    }
  }

  private dispatchEffect(actuator: ExtendedVibrationActuator, frame: HapticFrame): void {
    const effects = actuator.effects;
    const supportsTrigger = Array.isArray(effects) && effects.includes('trigger-rumble');
    const duration = frame.highPriority ? 75 : 58;

    try {
      if (supportsTrigger && (frame.leftTrigger > 0.02 || frame.rightTrigger > 0.02)) {
        void actuator.playEffect?.('trigger-rumble', {
          startDelay: 0,
          duration,
          strongMagnitude: frame.strong,
          weakMagnitude: frame.weak,
          leftTrigger: frame.leftTrigger,
          rightTrigger: frame.rightTrigger,
        });
      } else {
        void actuator.playEffect?.('dual-rumble', {
          startDelay: 0,
          duration,
          strongMagnitude: frame.strong,
          weakMagnitude: frame.weak,
        });
      }
    } catch {
      try {
        void actuator.playEffect?.('dual-rumble', {
          startDelay: 0,
          duration,
          strongMagnitude: frame.strong,
          weakMagnitude: frame.weak,
        });
      } catch {
        // Ignore unsupported browser quirks
      }
    }
  }

  private stopActuator(actuator: ExtendedVibrationActuator): void {
    try {
      if (typeof actuator.reset === 'function') {
        void actuator.reset();
      } else {
        void actuator.playEffect?.('dual-rumble', {
          startDelay: 0,
          duration: 1,
          strongMagnitude: 0,
          weakMagnitude: 0,
        });
      }
    } catch {
      // Ignore
    }
  }
}
