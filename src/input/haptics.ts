import type { CarState, GameSettings, TrackSurfaceKind } from '../sim/types';
import {
  DualSenseWebHidManager,
  type DualSenseStatus,
} from './dualsenseTriggers';

export interface HapticFrame {
  strong: number;       // 0..1 Left heavy low-freq motor (curbs, gear kicks, impacts, landings, gravel thuds)
  weak: number;         // 0..1 Right crisp high-freq motor (tire slip, drift hum, ice/gravel grit, scrapes)
  leftTrigger: number;  // 0..1 L2 fallback trigger rumble (for Xbox Impulse Triggers when WebHID not used)
  rightTrigger: number; // 0..1 R2 fallback trigger rumble (for Xbox Impulse Triggers when WebHID not used)
  highPriority: boolean;
}

export interface HapticSlotMemory {
  lastGear: number;
  lastYOffset: number;
  lastBoostActive: boolean;
  shiftKickUntilMs: number;
  shiftKickStrength: number;
  shiftKickIsDown: boolean;
  boostKickUntilMs: number;
  landingKickUntilMs: number;
  landingKickStrength: number;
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
    shiftKickUntilMs: 0,
    shiftKickStrength: 0,
    shiftKickIsDown: false,
    boostKickUntilMs: 0,
    landingKickUntilMs: 0,
    landingKickStrength: 0,
    lastSentMs: -1000,
    wasActive: false,
  };
}

/**
 * High-contrast tactile physics-to-actuator mapper for PS5 DualSense VCA body motors & standard gamepads.
 *
 * Keeps smooth straight tarmac dead-quiet (0.00) for wide dynamic contrast so every surface change
 * (Gravel crunch, Ice hiss), painted apex curb strike, tire-slip edge, drift slide, ABS brake pulse,
 * gearshift thump, jump landing & PIT collision feels unmistakably distinct in your hands.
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

  let strong = 0;
  let weak = 0;
  let leftTrigger = 0;
  let rightTrigger = 0;
  let highPriority = false;

  const speedNorm = clamp01(car.speed / Math.max(25, car.spec.topSpeed));

  // 1. Discrete Gear-Shift Kick (punchy 90ms low-end upshift thump & crisp 55ms downshift blip)
  if (car.gear !== mem.lastGear && car.speed > 14) {
    if (car.gear > mem.lastGear) {
      mem.shiftKickUntilMs = nowMs + 90;
      mem.shiftKickStrength = 0.46 + 0.22 * speedNorm;
      mem.shiftKickIsDown = false;
    } else {
      mem.shiftKickUntilMs = nowMs + 55;
      mem.shiftKickStrength = 0.28;
      mem.shiftKickIsDown = true;
    }
    highPriority = true;
  }
  mem.lastGear = car.gear;
  if (nowMs < mem.shiftKickUntilMs) {
    if (mem.shiftKickIsDown) {
      weak = Math.max(weak, mem.shiftKickStrength);
      strong = Math.max(strong, mem.shiftKickStrength * 0.55);
    } else {
      strong = Math.max(strong, mem.shiftKickStrength);
      weak = Math.max(weak, mem.shiftKickStrength * 0.36);
    }
  }

  // 2. Jump Touchdown & Heavy Suspension Compression Thump
  if (mem.lastYOffset > 0.08 && car.yOffset <= 0.025) {
    const dropForce = clamp01(mem.lastYOffset / 1.3);
    mem.landingKickUntilMs = nowMs + 115;
    mem.landingKickStrength = 0.48 + dropForce * 0.48;
    highPriority = true;
  }
  mem.lastYOffset = car.yOffset;
  if (nowMs < mem.landingKickUntilMs) {
    strong = Math.max(strong, mem.landingKickStrength);
    weak = Math.max(weak, mem.landingKickStrength * 0.35);
  } else if (car.normalLoad > 1.34 && car.speed > 18) {
    const comp = clamp01((car.normalLoad - 1.34) / 0.52);
    strong = Math.max(strong, comp * 0.42);
  }

  // 3. On-Track Active Surface Texture (Gravel rocky crunch vs Ice glassy skid vs Quiet Asphalt!)
  if (!car.offTrack && car.speed > 8) {
    if (car.activeSurface === 'gravel') {
      const pebble = Math.abs(Math.sin(car.s * 2.4) * Math.cos(car.s * 4.7));
      const gravelWeak = (0.22 + speedNorm * 0.36) * (0.55 + 0.45 * pebble);
      const gravelStrong = (0.14 + speedNorm * 0.24) * (0.45 + 0.55 * pebble);
      weak = Math.max(weak, gravelWeak);
      strong = Math.max(strong, gravelStrong);
    } else if (car.activeSurface === 'ice' && (car.tireSlip > 0.2 || Math.abs(car.latG) > 0.4)) {
      const iceSkid = clamp01(Math.max(car.tireSlip, Math.abs(car.latG) / 2.2));
      weak = Math.max(weak, 0.14 + iceSkid * 0.32 * (0.4 + 0.6 * speedNorm));
    }
  }

  // 4. Speed-Phased Sawtooth Curb Rumble (phase-locked to 5.5m painted red/white blocks with crisp silent gaps!)
  if (car.onCurb && car.speed > 8) {
    const stripeWave = Math.sin((car.s / 5.5) * Math.PI * 2);
    if (stripeWave > -0.1) {
      const curbStrength = (0.42 + speedNorm * 0.42) * (0.55 + 0.45 * clamp01((stripeWave + 0.1) / 1.1));
      strong = Math.max(strong, curbStrength);
      weak = Math.max(weak, curbStrength * 0.66);
      highPriority = true;
    }
  }

  // 5. Progressive Tire-Slip & Understeer Scrub Texture (wide dynamic ramp in your palms!)
  if (car.speed > 12 && car.tireSlip > 0.28) {
    const slipFrac = clamp01((car.tireSlip - 0.28) / 0.72);
    weak = Math.max(weak, 0.14 + slipFrac * 0.52 * (0.4 + 0.6 * speedNorm));
    if (slipFrac > 0.35) {
      strong = Math.max(strong, (slipFrac - 0.35) * 0.46);
    }
  }

  // 6. Power-Drift Twin-Motor Slide Hum & Bold Drift-Exit Boost Surge
  if (car.isDrifting && car.speed > 14) {
    const driftMag = clamp01(Math.abs(car.slipAngle) / 0.48);
    weak = Math.max(weak, 0.34 + driftMag * 0.42);
    strong = Math.max(strong, 0.18 + driftMag * 0.28);
    rightTrigger = Math.max(rightTrigger, 0.14 + driftMag * 0.26);
  }
  const boosting = car.boostTimer > 0;
  if (boosting && !mem.lastBoostActive) {
    mem.boostKickUntilMs = nowMs + 140;
    highPriority = true;
  }
  mem.lastBoostActive = boosting;
  if (nowMs < mem.boostKickUntilMs) {
    strong = Math.max(strong, 0.76);
    weak = Math.max(weak, 0.52);
  }
  if (boosting) {
    weak = Math.max(weak, 0.44);
    strong = Math.max(strong, 0.32);
    rightTrigger = Math.max(rightTrigger, 0.52);
  }

  // 7. Off-Track Verge Heavy Rough Chatter (noticeably heavier than on-track gravel)
  if (car.offTrack && car.speed > 6) {
    const bump = Math.abs(Math.sin(car.s * 1.85) * Math.cos(car.s * 3.1));
    const verge = (0.32 + speedNorm * 0.42) * (0.5 + 0.5 * bump);
    strong = Math.max(strong, verge);
    weak = Math.max(weak, verge * 0.85);
  }

  // 8. Hard Braking ABS Pulse (rhythmic body shudder + fallback trigger pulse for non-WebHID)
  if (car.braking && car.speed > 16) {
    const absWave = Math.sin(nowMs * 0.09) > 0 ? 1.0 : 0.35;
    const brakeLoad = clamp01(-car.longG / 1.55) * (0.35 + 0.65 * speedNorm);
    leftTrigger = Math.max(leftTrigger, (0.22 + brakeLoad * 0.58) * absWave);
    strong = Math.max(strong, (0.14 + brakeLoad * 0.34) * absWave);
    weak = Math.max(weak, (0.2 + brakeLoad * 0.36) * absWave);
  }

  // 9. Slipstream Aero Buffet
  if (car.draftAmount > 0.25 && car.speed > 40) {
    weak = Math.max(weak, car.draftAmount * 0.24);
  }

  // 10. High-Angle Spinout Shudder (PIT maneuver traction break!)
  if (car.spinFactor > 0.22 && car.speed > 10) {
    const shudder = car.spinFactor * (0.62 + 0.38 * Math.abs(Math.sin(nowMs * 0.055)));
    strong = Math.max(strong, shudder * 0.88);
    weak = Math.max(weak, shudder * 0.82);
    highPriority = true;
  }

  // 11. Barrier Wall Scrape (metallic grinding buzz)
  if (car.wallScraping > 0.12) {
    const scrape = clamp01(car.wallScraping);
    weak = Math.max(weak, 0.4 + scrape * 0.54);
    strong = Math.max(strong, 0.24 + scrape * 0.38);
  }

  // 12. Car-to-Car Collisions & PIT Impacts (full-scale heavy slam!)
  if (car.collisionImpulse > 0.1) {
    const hit = clamp01(car.collisionImpulse);
    strong = Math.max(strong, 0.48 + hit * 0.52);
    weak = Math.max(weak, 0.36 + hit * 0.56);
    highPriority = true;
  }

  return {
    strong: clamp01(strong * intensity),
    weak: clamp01(weak * intensity),
    leftTrigger: clamp01(leftTrigger * intensity),
    rightTrigger: clamp01(rightTrigger * intensity),
    highPriority,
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

    // 1. When WebHID owns P1 DualSense, drive BOTH Adaptive Triggers AND Enhanced V2 VCA body rumble
    //    in one unified packet (zero contention with Chrome's Gamepad API vibrationActuator!)
    if (humanCars.length > 0 && dsConnected) {
      const shiftKickActive = nowMs < this.slots[0].shiftKickUntilMs && !this.slots[0].shiftKickIsDown;
      this.dualsense.updateFromCar(
        humanCars[0],
        settings,
        nowMs,
        isPaused,
        { surface, phase, shiftKickActive },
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
    const supportsTrigger =
      Array.isArray(effects) && effects.includes('trigger-rumble');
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
