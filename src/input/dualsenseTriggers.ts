import {
  DualSenseWebHidDriver,
  encodeTriggerMultiFeedback,
  encodeTriggerOff,
  encodeTriggerSlopeFeedback,
  type DualSenseLedState,
} from '@mike10010100/skygame-input/dualsense';
import type { CarState, GameSettings, TrackSurfaceKind } from '../sim/types';

export {
  buildDualSenseTriggerReport,
  computeDualSenseCrc32,
  detectDualSenseTransport,
  DS5_FLAG0_COMPATIBLE_VIBRATION,
  DS5_FLAG0_HAPTICS_SELECT,
  DS5_FLAG0_TRIGGERS_ONLY,
  DS5_FLAG1_LIGHTBAR,
  DS5_FLAG1_PLAYER_LEDS,
  DS5_FLAG2_COMPATIBLE_VIBRATION2,
  DS5_PLAYER_LED_INSTANT,
  DUALSENSE_BT_CRC_SEED,
  DUALSENSE_BT_OUTPUT_PAYLOAD_SIZE,
  DUALSENSE_BT_OUTPUT_REPORT_ID,
  DUALSENSE_BT_OUTPUT_TAG,
  DUALSENSE_EDGE_PRODUCT_ID,
  DUALSENSE_PRODUCT_ID,
  DUALSENSE_USB_OUTPUT_PAYLOAD_SIZE,
  DUALSENSE_USB_OUTPUT_REPORT_ID,
  encodeTriggerMultiFeedback,
  encodeTriggerOff,
  encodeTriggerSlopeFeedback,
  encodeTriggerVibration,
  encodeTriggerWeapon,
  hasDualSenseGamepadConnected,
  HID_USAGE_GAMEPAD,
  HID_USAGE_PAGE_GENERIC_DESKTOP,
  isDualSenseGamepadId,
  mapDualSenseVcaMotor,
  SONY_VENDOR_ID,
  TRIGGER_MODE_FEEDBACK,
  TRIGGER_MODE_OFF,
  TRIGGER_MODE_VIBRATION,
  TRIGGER_MODE_WEAPON,
  type DualSenseLedState,
  type DualSenseRumbleState,
  type DualSenseStatus,
  type DualSenseTransport,
  type WebHIDDeviceLike,
  type WebHIDInputReportEventLike,
} from '@mike10010100/skygame-input/dualsense';

export type DualSenseDemoCue = 'curbs' | 'gravel' | 'shift' | 'boost' | 'impact' | 'grip-drop';

export interface DualSenseTriggerPair {
  r2: Uint8Array;
  l2: Uint8Array;
  r2EndForce: number;
  l2EndForce: number;
  highPriority: boolean;
}

export interface DualSenseTriggerContext {
  surface?: TrackSurfaceKind;
  phase?: 'countdown' | 'racing' | 'finished';
  shiftKickActive?: boolean;
  countdownBeat?: number;
}

function clampInt(v: number, min: number, max: number): number {
  const r = Math.round(v);
  return r < min ? min : Math.min(r, max);
}

function clamp01(v: number): number {
  return v < 0 ? 0 : Math.min(v, 1);
}

// ==================== RACING PHYSICS-TO-TRIGGER RESISTANCE & TELEMETRY LED MAPPERS ====================

function computeRpmPlayerLedMask(rpmRatio: number, nowMs: number): number {
  if (rpmRatio >= 0.93) {
    return Math.floor(nowMs / 70) % 2 === 0 ? 0x1f : 0x00;
  }
  if (rpmRatio >= 0.87) return 0x1b;
  if (rpmRatio >= 0.78) return 0x0e;
  if (rpmRatio >= 0.66) return 0x0a;
  if (rpmRatio >= 0.45) return 0x04;
  return 0x00;
}

function computeRacingLightbarState(
  car: CarState,
  ctx: DualSenseTriggerContext,
  rpmRatio: number,
  playerMask: number,
  nowMs: number,
): DualSenseLedState {
  if (car.wrongWay) {
    const flash = Math.floor(nowMs / 150) % 2 === 0;
    return { rgb: flash ? [255, 35, 0] : [255, 175, 0], playerMask: flash ? 0x1f : 0x00 };
  }
  if ((car.inPitRepair && car.health < 0.999) || car.pitRepairFlash > 0.1) {
    const pulse = Math.sin(nowMs * 0.04) * 0.5 + 0.5;
    return {
      rgb: [0, 255, Math.round(110 + 100 * pulse)],
      playerMask: 0x1f,
    };
  }
  if (car.padBoostTimer > 0) {
    const pulse = Math.sin(nowMs * 0.045) * 0.5 + 0.5;
    return {
      rgb: [
        Math.round(255 * pulse),
        Math.round(230 + 25 * (1 - pulse)),
        Math.round(255 * (1 - pulse)),
      ],
      playerMask: 0x1f,
    };
  }
  if (car.onLoop) {
    const pulse = Math.sin(nowMs * 0.025) * 0.5 + 0.5;
    return {
      rgb: [255, Math.round(24 + 80 * pulse), 225],
      playerMask: 0x1f,
    };
  }
  if (car.boostTimer > 0) {
    const pulse = Math.sin(nowMs * 0.03) * 0.5 + 0.5;
    return {
      rgb: [Math.round(255 * (1 - pulse)), Math.round(45 + 210 * pulse), 255],
      playerMask: 0x1f,
    };
  }
  if (car.inPuddle) {
    return { rgb: [30, 225, 255], playerMask };
  }
  if (rpmRatio > 0.92) {
    return { rgb: [255, 24, 34], playerMask };
  }
  if (car.isDrifting) {
    return { rgb: [255, 195, 0], playerMask };
  }
  const activeSurface =
    ctx.surface && ctx.surface !== 'mixed' ? ctx.surface : (car.activeSurface ?? 'asphalt');
  if (activeSurface === 'ice') {
    return { rgb: [40, 215, 255], playerMask };
  }
  if (activeSurface === 'gravel') {
    return { rgb: [255, 118, 28], playerMask };
  }
  if (rpmRatio > 0.78) {
    return { rgb: [255, 190, 10], playerMask };
  }
  return { rgb: [0, 155, 255], playerMask };
}

/**
 * Live RGB Lightbar + 5-LED RPM shift strip telemetry for PS5 DualSense.
 */
export function computeDualSenseTelemetryLeds(
  car: CarState | null,
  ctx: DualSenseTriggerContext,
  nowMs: number,
  isPaused: boolean,
): DualSenseLedState {
  if (!car || isPaused) {
    return { rgb: [14, 110, 255], playerMask: 0x04 };
  }

  if (ctx.phase === 'countdown') {
    const beat = ctx.countdownBeat ?? 3;
    if (beat <= 0) return { rgb: [0, 255, 95], playerMask: 0x1f };
    if (beat === 1) return { rgb: [255, 165, 0], playerMask: 0x1f };
    return { rgb: [255, 22, 18], playerMask: beat === 2 ? 0x0e : 0x04 };
  }

  if (ctx.phase === 'finished') {
    const blink = Math.floor(nowMs / 240) % 2 === 0;
    return { rgb: blink ? [255, 212, 59] : [0, 220, 255], playerMask: blink ? 0x1f : 0x0a };
  }

  const rpmRatio = clamp01((car.rpm - 1800) / Math.max(1000, car.spec.maxRpm - 1800));
  const playerMask = computeRpmPlayerLedMask(rpmRatio, nowMs);
  return computeRacingLightbarState(car, ctx, rpmRatio, playerMask, nowMs);
}

/**
 * Pure physics-to-adaptive-trigger mapper with custom 10-zone nonlinear hydraulic pedal curves.
 */
export function computeDualSenseTriggerEffects(
  car: CarState,
  settings: Pick<GameSettings, 'hapticsEnabled' | 'hapticsIntensity'> & {
    triggerResistanceIntensity?: number;
  },
  isPaused: boolean,
  ctx: DualSenseTriggerContext = {},
): DualSenseTriggerPair {
  const triggerIntensity = clamp01(settings.triggerResistanceIntensity ?? 0.55);
  if (
    isPaused ||
    !settings.hapticsEnabled ||
    triggerIntensity <= 0.01 ||
    ctx.phase === 'finished'
  ) {
    return {
      r2: encodeTriggerOff(),
      l2: encodeTriggerOff(),
      r2EndForce: 0,
      l2EndForce: 0,
      highPriority: true,
    };
  }

  const activeSurface =
    ctx.surface && ctx.surface !== 'mixed' ? ctx.surface : (car.activeSurface ?? 'asphalt');
  const speedNorm = clamp01(car.speed / Math.max(25, car.spec.topSpeed));
  const isIce = activeSurface === 'ice';
  const isGravel = activeSurface === 'gravel';

  const surfaceGrip =
    (car.offTrack ? 0.54 : isIce ? 0.5 : isGravel ? 0.72 : 1.0) * (car.inPuddle ? 0.58 : 1.0);
  const slipLoss = clamp01((car.tireSlip - 0.22) / 0.72);
  const driftLoss = car.isDrifting ? clamp01(Math.abs(car.slipAngle) / 0.48) * 0.58 : 0;
  const spinLoss = clamp01(car.spinFactor) * 0.76;
  const dynamicGrip = Math.max(
    0.2,
    surfaceGrip * (1 - Math.max(slipLoss * 0.64, driftLoss, spinLoss)),
  );

  const scaleForce = (raw0to8: number): number => clampInt(raw0to8 * triggerIntensity, 0, 8);

  const rpmNorm = clamp01((car.rpm - 1800) / Math.max(1000, car.spec.maxRpm - 1800));
  const massBias = clamp01((car.spec.massKg - 700) / 800) * 0.75;
  const aeroBias = clamp01(car.spec.downforce * speedNorm * speedNorm) * 0.45;
  const boostFirm = car.padBoostTimer > 0 ? 1.85 : car.boostTimer > 0 ? 1.25 : 0;
  const shiftCatch = ctx.shiftKickActive && car.speed > 14 ? 1.4 : 0;
  const gripKickdownShelf = dynamicGrip > 0.78 ? (dynamicGrip - 0.78) * 3.2 : 0;

  const r2StartRaw = (0.85 + massBias * 0.35) * dynamicGrip;
  const r2EndRaw =
    (2.5 + speedNorm * 2.0 + rpmNorm * 1.0 + massBias + aeroBias + boostFirm + shiftCatch) *
    dynamicGrip;

  const r2Zones = new Array<number>(10).fill(0);
  let r2Peak = 0;
  for (let z = 1; z < 10; z++) {
    const t = (z - 1) / 8;
    const shaped = Math.pow(t, 1.18);
    const shelf = z >= 8 ? gripKickdownShelf : 0;
    const f = scaleForce(r2StartRaw + (r2EndRaw - r2StartRaw) * shaped + shelf);
    r2Zones[z] = f;
    if (f > r2Peak) r2Peak = f;
  }
  const r2 = r2Peak <= 0 ? encodeTriggerOff() : encodeTriggerMultiFeedback(r2Zones);

  const brakeLockSoften = car.braking && car.tireSlip > 0.52 ? 0.7 : 1.0;
  const l2Grip = Math.max(0.3, surfaceGrip * brakeLockSoften * (1 - spinLoss * 0.52));
  const l2StartRaw = (0.9 + speedNorm * 0.85) * l2Grip;
  const l2EndRaw = (2.8 + speedNorm * 4.3) * l2Grip;

  const l2Zones = new Array<number>(10).fill(0);
  let l2Peak = 0;
  for (let z = 1; z < 10; z++) {
    const t = (z - 1) / 8;
    const shaped = Math.pow(t, 1.32);
    const f = scaleForce(l2StartRaw + (l2EndRaw - l2StartRaw) * shaped);
    l2Zones[z] = f;
    if (f > l2Peak) l2Peak = f;
  }
  const l2 = l2Peak <= 0 ? encodeTriggerOff() : encodeTriggerMultiFeedback(l2Zones);

  return {
    r2,
    l2,
    r2EndForce: r2Peak,
    l2EndForce: l2Peak,
    highPriority: (ctx.shiftKickActive ?? false) || car.boostTimer > 0 || car.padBoostTimer > 0,
  };
}

interface DualSenseDemoCueFrame {
  left: number;
  right: number;
  r2: Uint8Array;
  l2: Uint8Array;
  leds: DualSenseLedState;
}

function defaultDemoCueFrame(): DualSenseDemoCueFrame {
  return {
    left: 0,
    right: 0,
    r2: encodeTriggerOff(),
    l2: encodeTriggerOff(),
    leds: { rgb: [14, 110, 255], playerMask: 0x04 },
  };
}

function evalCurbsDemoCue(elapsed: number): DualSenseDemoCueFrame {
  const frame = defaultDemoCueFrame();
  const block = Math.floor(elapsed / 85);
  const phase = (elapsed % 85) / 85;
  if (phase < 0.55) {
    const isLeft = block < 5;
    frame.left = isLeft ? 0.78 : 0.42;
    frame.right = isLeft ? 0.44 : 0.84;
    frame.leds = { rgb: [255, 50, 45], playerMask: isLeft ? 0x03 : 0x18 };
  }
  return frame;
}

function evalGravelDemoCue(elapsed: number, tInt: number): DualSenseDemoCueFrame {
  const pebble = Math.pow(Math.abs(Math.sin(elapsed * 0.095) * Math.cos(elapsed * 0.043)), 1.6);
  const f = clampInt(3.8 * tInt, 0, 8);
  return {
    left: 0.24 + pebble * 0.34,
    right: 0.3 + pebble * 0.56,
    r2: f > 0 ? encodeTriggerSlopeFeedback(1, 8, Math.max(1, f - 2), f) : encodeTriggerOff(),
    l2: encodeTriggerOff(),
    leds: { rgb: [255, 118, 28], playerMask: 0x0e },
  };
}

function evalShiftDemoCue(elapsed: number): DualSenseDemoCueFrame {
  const frame = defaultDemoCueFrame();
  if (elapsed < 45) {
    frame.left = 0.78;
    frame.right = 0.42;
    frame.leds = { rgb: [255, 215, 0], playerMask: 0x1f };
  } else if (elapsed > 75 && elapsed < 150) {
    frame.left = 0.48 * (1 - (elapsed - 75) / 75);
    frame.right = 0.22;
  } else if (elapsed > 260 && elapsed < 310) {
    frame.left = 0.85;
    frame.right = 0.48;
    frame.leds = { rgb: [255, 30, 35], playerMask: 0x1f };
  }
  return frame;
}

function evalBoostDemoCue(elapsed: number, tInt: number): DualSenseDemoCueFrame {
  const ramp = clamp01(elapsed / 120);
  const pulse = 0.75 + 0.25 * Math.sin(elapsed * 0.07);
  const f = clampInt(6.5 * tInt, 0, 8);
  return {
    left: (elapsed < 120 ? 0.85 : 0.38) * pulse,
    right: (0.48 + 0.22 * ramp) * pulse,
    r2: f > 0 ? encodeTriggerSlopeFeedback(1, 8, Math.max(1, f - 3), f) : encodeTriggerOff(),
    l2: encodeTriggerOff(),
    leds: { rgb: [0, 245, 255], playerMask: 0x1f },
  };
}

function evalImpactDemoCue(elapsed: number): DualSenseDemoCueFrame {
  const frame = defaultDemoCueFrame();
  if (elapsed < 40) {
    frame.left = 1.0;
    frame.right = 0.92;
    frame.leds = { rgb: [255, 25, 25], playerMask: 0x1f };
  } else if (elapsed < 180) {
    const decay = 1 - (elapsed - 40) / 140;
    frame.left = 0.58 * decay * decay;
    frame.right = 0.72 * decay;
  }
  return frame;
}

function evalGripDropDemoCue(elapsed: number, tInt: number): DualSenseDemoCueFrame {
  const slipping = elapsed > 420;
  const rawEnd = slipping ? 2.1 : 6.6;
  const fEnd = clampInt(rawEnd * tInt, 0, 8);
  const fStart = clampInt((slipping ? 0.6 : 1.6) * tInt, 0, fEnd);
  const trig = fEnd > 0 ? encodeTriggerSlopeFeedback(1, 8, fStart, fEnd) : encodeTriggerOff();
  return {
    left: slipping ? 0.34 : 0,
    right: slipping ? 0.64 : 0,
    r2: trig,
    l2: trig,
    leds: slipping
      ? { rgb: [255, 195, 0], playerMask: 0x0e }
      : { rgb: [0, 185, 255], playerMask: 0x1f },
  };
}

function computeDemoCueFrame(
  cue: DualSenseDemoCue,
  elapsed: number,
  tInt: number,
): DualSenseDemoCueFrame {
  switch (cue) {
    case 'curbs':
      return evalCurbsDemoCue(elapsed);
    case 'gravel':
      return evalGravelDemoCue(elapsed, tInt);
    case 'shift':
      return evalShiftDemoCue(elapsed);
    case 'boost':
      return evalBoostDemoCue(elapsed, tInt);
    case 'impact':
      return evalImpactDemoCue(elapsed);
    case 'grip-drop':
      return evalGripDropDemoCue(elapsed, tInt);
    default:
      return defaultDemoCueFrame();
  }
}

/**
 * Blue Sky Circuit DualSense WebHID manager built on `@mike10010100/skygame-input/dualsense`.
 */
export class DualSenseWebHidManager extends DualSenseWebHidDriver {
  /**
   * Play a named racing tactile demonstration right inside Settings / Controls.
   */
  playDemoCue(cue: DualSenseDemoCue, triggerIntensity = 0.55, rumbleIntensity = 0.9): void {
    const durationMs = cue === 'shift' || cue === 'impact' ? 520 : 880;
    const tInt = clamp01(triggerIntensity);
    const rInt = clamp01(rumbleIntensity);
    this.startTimedSequence(durationMs, (elapsed) => {
      const frame = computeDemoCueFrame(cue, elapsed, tInt);
      return {
        r2: frame.r2,
        l2: frame.l2,
        leftNorm: frame.left * rInt,
        rightNorm: frame.right * rInt,
        leds: frame.leds,
      };
    });
  }

  /**
   * Unified per-frame dispatch of racing Adaptive Triggers, Enhanced V2 VCA body rumble,
   * and live RGB Lightbar + 5-LED RPM shift strip.
   */
  updateFromCar(
    car: CarState,
    settings: Pick<GameSettings, 'hapticsEnabled' | 'hapticsIntensity'> & {
      triggerResistanceIntensity?: number;
    },
    nowMs: number,
    isPaused: boolean,
    ctx: DualSenseTriggerContext = {},
    bodyRumble?: { strong: number; weak: number; highPriority?: boolean },
  ): void {
    const pair = computeDualSenseTriggerEffects(car, settings, isPaused, ctx);
    const leds = computeDualSenseTelemetryLeds(car, ctx, nowMs, isPaused);
    this.dispatchFrame(
      {
        r2: pair.r2,
        l2: pair.l2,
        leftNorm: bodyRumble?.strong ?? 0,
        rightNorm: bodyRumble?.weak ?? 0,
        leds,
        highPriority: pair.highPriority || Boolean(bodyRumble?.highPriority),
        suppressPulseOverlay: isPaused,
      },
      nowMs,
    );
  }
}
