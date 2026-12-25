import type { CarState, GameSettings, TrackSurfaceKind } from '../sim/types';
import {
  DualSenseWebHidManager,
  type DualSenseStatus,
} from './dualsenseTriggers';

export interface HapticFrame {
  strong: number;       // 0..1 Left heavy low-freq motor (curbs, gear kicks, impacts, landings)
  weak: number;         // 0..1 Right crisp high-freq motor (tire slip, drift hum, gravel, scrapes)
  leftTrigger: number;  // 0..1 L2 adaptive/trigger rumble (ABS braking feedback when supported)
  rightTrigger: number; // 0..1 R2 adaptive/trigger rumble (wheelspin / drift-boost surge when supported)
  highPriority: boolean;
}

export interface HapticSlotMemory {
  lastGear: number;
  lastYOffset: number;
  lastBoostActive: boolean;
  shiftKickUntilMs: number;
  shiftKickStrength: number;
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
    landingKickUntilMs: 0,
    landingKickStrength: 0,
    lastSentMs: -1000,
    wasActive: false,
  };
}

/**
 * Pure tactile physics-to-actuator mapper designed for fine-grained DualSense / modern gamepad haptics.
 * Separates low-frequency chassis weight & discrete hits (`strong`) from crisp tire-surface texture (`weak`),
 * keeping smooth straight-line cruising quiet so every apex curb, tire slip edge, gear kick & PIT hit pops.
 */
export function computeCarHaptics(
  car: CarState,
  mem: HapticSlotMemory,
  settings: Pick<GameSettings, 'hapticsEnabled' | 'hapticsIntensity'>,
  nowMs: number,
  isPaused: boolean,
): HapticFrame {
  const intensity = clamp01(settings.hapticsIntensity ?? 0.85);
  if (isPaused || !settings.hapticsEnabled || intensity <= 0.001) {
    return { strong: 0, weak: 0, leftTrigger: 0, rightTrigger: 0, highPriority: false };
  }

  let strong = 0;
  let weak = 0;
  let leftTrigger = 0;
  let rightTrigger = 0;
  let highPriority = false;

  const speedNorm = clamp01(car.speed / Math.max(25, car.spec.topSpeed));

  // 1. Discrete Gear-Shift Kick (upshift punch & crisp downshift blip)
  if (car.gear !== mem.lastGear && car.speed > 14) {
    if (car.gear > mem.lastGear) {
      mem.shiftKickUntilMs = nowMs + 58;
      mem.shiftKickStrength = 0.34 + 0.14 * speedNorm;
    } else {
      mem.shiftKickUntilMs = nowMs + 42;
      mem.shiftKickStrength = 0.19;
    }
    highPriority = true;
  }
  mem.lastGear = car.gear;
  if (nowMs < mem.shiftKickUntilMs) {
    strong = Math.max(strong, mem.shiftKickStrength);
    weak = Math.max(weak, mem.shiftKickStrength * 0.45);
  }

  // 2. Jump Touchdown & Heavy Suspension Compression Thump
  if (mem.lastYOffset > 0.08 && car.yOffset <= 0.025) {
    const dropForce = clamp01(mem.lastYOffset / 1.4);
    mem.landingKickUntilMs = nowMs + 95;
    mem.landingKickStrength = 0.35 + dropForce * 0.52;
    highPriority = true;
  }
  mem.lastYOffset = car.yOffset;
  if (nowMs < mem.landingKickUntilMs) {
    strong = Math.max(strong, mem.landingKickStrength);
  } else if (car.normalLoad > 1.38 && car.speed > 20) {
    const comp = clamp01((car.normalLoad - 1.38) / 0.55);
    strong = Math.max(strong, comp * 0.28);
  }

  // 3. Speed-Phased Sawtooth Curb Rumble (phase-locked to the road shader's 5.5m rumble stripe pitch!)
  if (car.onCurb && car.speed > 8) {
    const stripeWave = Math.sin((car.s / 5.5) * Math.PI * 2);
    if (stripeWave > -0.15) {
      const curbStrength = (0.28 + speedNorm * 0.36) * (0.55 + 0.45 * clamp01((stripeWave + 0.15) / 1.15));
      strong = Math.max(strong, curbStrength);
      weak = Math.max(weak, curbStrength * 0.62);
    }
  }

  // 4. Progressive Tire-Slip & Understeer Scrub Texture (tactile grip-limit warning in your palms!)
  if (car.speed > 14 && car.tireSlip > 0.34) {
    const slipFrac = clamp01((car.tireSlip - 0.34) / 0.66);
    weak = Math.max(weak, 0.06 + slipFrac * 0.42 * (0.4 + 0.6 * speedNorm));
    if (slipFrac > 0.45) {
      strong = Math.max(strong, (slipFrac - 0.45) * 0.22);
    }
  }

  // 5. Power-Drift Purr & Clean Drift-Exit Boost Surge
  if (car.isDrifting && car.speed > 16) {
    const driftMag = clamp01(Math.abs(car.slipAngle) / 0.52);
    weak = Math.max(weak, 0.16 + driftMag * 0.34);
    strong = Math.max(strong, 0.08 + driftMag * 0.16);
    rightTrigger = Math.max(rightTrigger, 0.14 + driftMag * 0.26);
  }
  const boosting = car.boostTimer > 0;
  if (boosting && !mem.lastBoostActive) {
    highPriority = true;
    strong = Math.max(strong, 0.48);
  }
  mem.lastBoostActive = boosting;
  if (boosting) {
    weak = Math.max(weak, 0.28);
    strong = Math.max(strong, 0.18);
    rightTrigger = Math.max(rightTrigger, 0.52);
  }

  // 6. Off-Track Gravel / Sand / Snow Chatter (coarse deterministic texture tied to travel distance)
  if (car.offTrack && car.speed > 6) {
    const bump = Math.abs(Math.sin(car.s * 1.85) * Math.cos(car.s * 3.1));
    const gravel = (0.16 + speedNorm * 0.34) * (0.55 + 0.45 * bump);
    strong = Math.max(strong, gravel);
    weak = Math.max(weak, gravel * 0.85);
  }

  // 7. Hard Braking ABS Pulse (left trigger + crisp low-amplitude chassis pulse)
  if (car.braking && car.speed > 18) {
    const absWave = Math.sin(nowMs * 0.085) > 0 ? 1.0 : 0.4;
    const brakeLoad = clamp01(-car.longG / 1.8) * speedNorm;
    leftTrigger = Math.max(leftTrigger, (0.22 + brakeLoad * 0.58) * absWave);
    weak = Math.max(weak, brakeLoad * 0.16 * absWave);
  }

  // 8. Slipstream Aero Buffet
  if (car.draftAmount > 0.25 && car.speed > 42) {
    weak = Math.max(weak, car.draftAmount * 0.14);
  }

  // 9. High-Angle Spinout Shudder (PIT maneuver traction break!)
  if (car.spinFactor > 0.25 && car.speed > 10) {
    const shudder = car.spinFactor * (0.65 + 0.35 * Math.abs(Math.sin(nowMs * 0.05)));
    strong = Math.max(strong, shudder * 0.58);
    weak = Math.max(weak, shudder * 0.62);
  }

  // 10. Barrier Wall Scrape (metallic buzzing grind)
  if (car.wallScraping > 0.15) {
    const scrape = clamp01(car.wallScraping);
    weak = Math.max(weak, 0.26 + scrape * 0.56);
    strong = Math.max(strong, 0.16 + scrape * 0.34);
  }

  // 11. Car-to-Car Collisions & PIT Impacts (highest priority punch!)
  if (car.collisionImpulse > 0.12) {
    const hit = clamp01(car.collisionImpulse);
    strong = Math.max(strong, 0.34 + hit * 0.66);
    weak = Math.max(weak, 0.25 + hit * 0.55);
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
 * Multi-player Gamepad Haptics Engine supporting PS5 DualSense (`dual-rumble` + `trigger-rumble`
 * + full WebHID Adaptive Trigger resistance via USB/Bluetooth) and all standard Web Gamepad API controllers.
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

  connectDualSense(): Promise<DualSenseStatus> {
    return this.dualsense.requestConnect();
  }

  testDualSenseTriggers(intensity = 0.85): void {
    this.dualsense.pulseTestEffect(intensity);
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

    // Compute P1 haptics first so gear-shift memory (`shiftKickUntilMs`) is fresh on the exact shift frame
    let p1Frame: HapticFrame | null = null;
    if (humanCars.length > 0 && (dsConnected || connectedPads.length > 0)) {
      p1Frame = computeCarHaptics(humanCars[0], this.slots[0], settings, nowMs, isPaused);
    }

    // 1. Update PS5 DualSense WebHID Adaptive Triggers for P1 (independent of Gamepad API chassis rumble!)
    if (humanCars.length > 0 && dsConnected) {
      const shiftKickActive = nowMs < this.slots[0].shiftKickUntilMs;
      this.dualsense.updateFromCar(humanCars[0], settings, nowMs, isPaused, {
        surface,
        phase,
        shiftKickActive,
      });
    }

    if (connectedPads.length === 0) return;

    for (let slot = 0; slot < Math.min(humanCars.length, connectedPads.length, 4); slot++) {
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
      // When WebHID owns DualSense adaptive triggers on slot 0, use dual-rumble only for chassis motors
      this.dispatchEffect(actuator, frame, slot === 0 && dsConnected);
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
    if (typeof navigator === 'undefined' || typeof navigator.getGamepads !== 'function') return;
    const connectedPads = Array.from(navigator.getGamepads()).filter(
      (g): g is Gamepad => g !== null && g.connected,
    );
    const pad = connectedPads[slot];
    const actuator = (pad as unknown as { vibrationActuator?: ExtendedVibrationActuator })
      ?.vibrationActuator;
    if (!actuator || typeof actuator.playEffect !== 'function') return;
    const scale = clamp01(settings.hapticsIntensity);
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
    void this.dualsense.releaseTriggers();
    if (typeof navigator === 'undefined' || typeof navigator.getGamepads !== 'function') return;
    const rawPads = Array.from(navigator.getGamepads());
    for (const pad of rawPads) {
      if (!pad || !pad.connected) continue;
      const actuator = (pad as unknown as { vibrationActuator?: ExtendedVibrationActuator })
        .vibrationActuator;
      if (actuator) this.stopActuator(actuator);
    }
  }

  private dispatchEffect(
    actuator: ExtendedVibrationActuator,
    frame: HapticFrame,
    dualRumbleOnly = false,
  ): void {
    const effects = actuator.effects;
    const supportsTrigger =
      !dualRumbleOnly && Array.isArray(effects) && effects.includes('trigger-rumble');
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
      // Fallback safely to basic dual-rumble if trigger-rumble fails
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
