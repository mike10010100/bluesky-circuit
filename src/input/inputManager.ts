import type { DriverInput } from '../sim/types';
import {
  isGamepadActionPressed,
  loadControlBindings,
  readGamepadActionAnalog,
  saveControlBindings,
  type ControlBindings,
  type GameAction,
} from './bindings';
import type { TouchDriverState } from './touchControls';

export interface InputCallbacks {
  onCycleCamera: (playerSlot: number) => void;
  onTogglePause: (viaEscape: boolean) => boolean; // returns true if key was consumed to open/toggle pause
  onRestart: () => void;
}

/**
 * Unified 1P–4P Keyboard + Multi-Gamepad API input manager with persistent custom remapping,
 * PS5 DualSense Touchpad pause/unpause, and accessibility tuning (deadzone, sensitivity, auto-accelerate).
 * - 1P mode: Uses P1 custom Keyboard + Gamepad bindings (defaults: WASD + Arrows, R2/L2, L1/Cross/Circle Drift,
 *   Options + Touchpad Pause).
 * - Split-Screen (2P/4P):
 *     P1: WASD + Space/LShift (or custom P1 non-arrow bindings) + Gamepad 0
 *     P2: Arrows + RShift/Enter (Cam: Slash/M) + Gamepad 1
 *     P3: IJKL + N (Cam: U) + Gamepad 2
 *     P4: Numpad 8/5/4/6 + Numpad 0 (Cam: Numpad 9) + Gamepad 3
 */
export class InputManager {
  private keys = new Set<string>();
  private smoothSteers = [0, 0, 0, 0];
  private shiftUpPending = [false, false, false, false];
  private shiftDownPending = [false, false, false, false];
  private prevActionState: Array<Record<string, boolean>> = [{}, {}, {}, {}];
  private callbacks: InputCallbacks;
  private gamepadConnected = false;
  private bindings: ControlBindings = loadControlBindings();
  private suspendedForRemap = false;
  private raceLaunchGuardUntilMs = 0;

  constructor(callbacks: InputCallbacks) {
    this.callbacks = callbacks;
    window.addEventListener('keydown', this.handleKeyDown);
    window.addEventListener('keyup', this.handleKeyUp);
    window.addEventListener('blur', this.handleBlur);
    window.addEventListener('gamepadconnected', () => {
      this.gamepadConnected = true;
    });
    window.addEventListener('gamepaddisconnected', () => {
      this.gamepadConnected = navigator.getGamepads?.().some((g) => g !== null) ?? false;
    });
  }

  getBindings(): ControlBindings {
    return this.bindings;
  }

  setBindings(next: ControlBindings): void {
    this.bindings = next;
    saveControlBindings(next);
  }

  /** Suspend game input dispatch while the Controls Remapping dialog is capturing a new key/button. */
  setSuspendedForRemap(suspended: boolean): void {
    this.suspendedForRemap = suspended;
    if (suspended) {
      this.keys.clear();
    } else {
      this.syncCurrentGamepadSnapshot();
    }
  }

  /**
   * Brief guard after resuming/starting a race with Cross/A or Options so a held menu button
   * never triggers an immediate unintended drift or re-pause on the first frame.
   */
  markMenuTransition(guardMs = 240): void {
    this.raceLaunchGuardUntilMs = performance.now() + guardMs;
    this.syncCurrentGamepadSnapshot();
  }

  private syncCurrentGamepadSnapshot(): void {
    const rawPads = navigator.getGamepads ? Array.from(navigator.getGamepads()) : [];
    const connectedPads = rawPads.filter((g): g is Gamepad => g !== null && g.connected);
    for (let slot = 0; slot < Math.min(connectedPads.length, 4); slot++) {
      const pad = connectedPads[slot];
      const dz = this.bindings.gamepadDeadzone;
      this.prevActionState[slot] = {
        camera: isGamepadActionPressed(pad, this.bindings.gamepad.camera, dz),
        pause: isGamepadActionPressed(pad, this.bindings.gamepad.pause, dz),
        restart: isGamepadActionPressed(pad, this.bindings.gamepad.restart, dz),
        shiftUp: isGamepadActionPressed(pad, this.bindings.gamepad.shiftUp, dz),
        shiftDown: isGamepadActionPressed(pad, this.bindings.gamepad.shiftDown, dz),
      };
    }
  }

  hasGamepad(): boolean {
    const rawPads = navigator.getGamepads ? Array.from(navigator.getGamepads()) : [];
    this.gamepadConnected = rawPads.some((g) => g !== null && g.connected);
    return this.gamepadConnected;
  }

  getPrimaryGamepad(): Gamepad | null {
    const rawPads = navigator.getGamepads ? Array.from(navigator.getGamepads()) : [];
    return rawPads.find((g): g is Gamepad => g !== null && g.connected) ?? null;
  }

  private isKeyBound(action: GameAction, code: string): boolean {
    return this.bindings.keyboard[action]?.includes(code) ?? false;
  }

  private isAnyKeyDown(action: GameAction, excludeArrows = false): boolean {
    const list = this.bindings.keyboard[action];
    if (!list) return false;
    for (let i = 0; i < list.length; i++) {
      const k = list[i];
      if (excludeArrows && (k === 'ArrowUp' || k === 'ArrowDown' || k === 'ArrowLeft' || k === 'ArrowRight' || k === 'ShiftRight')) {
        continue;
      }
      if (this.keys.has(k)) return true;
    }
    return false;
  }

  private handleKeyDown = (e: KeyboardEvent): void => {
    if (this.suspendedForRemap) return;
    const target = e.target as HTMLElement | null;
    if (target && (target.tagName === 'INPUT' || target.tagName === 'SELECT' || target.tagName === 'TEXTAREA')) {
      return;
    }
    const code = e.code;
    if (
      code === 'ArrowUp' ||
      code === 'ArrowDown' ||
      code === 'ArrowLeft' ||
      code === 'ArrowRight' ||
      code === 'Space'
    ) {
      e.preventDefault();
    }

    if (!e.repeat) {
      if (this.isKeyBound('camera', code)) this.callbacks.onCycleCamera(0);
      if (code === 'Slash' || code === 'KeyM') this.callbacks.onCycleCamera(1);
      if (code === 'KeyU') this.callbacks.onCycleCamera(2);
      if (code === 'Numpad9') this.callbacks.onCycleCamera(3);
      if (code === 'Escape') {
        if (this.callbacks.onTogglePause(true)) {
          e.preventDefault();
        }
      } else if (this.isKeyBound('pause', code)) {
        if (this.callbacks.onTogglePause(false)) {
          e.preventDefault();
        }
      }
      if (this.isKeyBound('restart', code)) this.callbacks.onRestart();
      if (this.isKeyBound('shiftUp', code)) this.shiftUpPending[0] = true;
      if (this.isKeyBound('shiftDown', code)) this.shiftDownPending[0] = true;
    }

    this.keys.add(code);
  };

  private handleKeyUp = (e: KeyboardEvent): void => {
    this.keys.delete(e.code);
  };

  private handleBlur = (): void => {
    this.keys.clear();
  };

  private updateSmoothSteer(slot: number, rawKeySteer: number, dt: number): number {
    let cur = this.smoothSteers[slot];
    if (rawKeySteer !== 0) {
      if (Math.sign(cur) !== 0 && Math.sign(cur) !== rawKeySteer) {
        cur *= 0.25;
      }
      const step = 6.2 * this.bindings.steeringSensitivity * dt;
      cur += Math.sign(rawKeySteer - cur) * Math.min(Math.abs(rawKeySteer - cur), step);
    } else {
      const returnStep = 9.5 * dt;
      if (Math.abs(cur) <= returnStep) {
        cur = 0;
      } else {
        cur -= Math.sign(cur) * returnStep;
      }
    }
    this.smoothSteers[slot] = cur;
    return cur;
  }

  poll(dt: number): DriverInput {
    return this.pollAll(dt, 1)[0];
  }

  pollAll(dt: number, humanCount: number, touchInput?: TouchDriverState): DriverInput[] {
    const count = Math.max(1, Math.min(4, humanCount));
    const isSplit = count > 1;
    const rawPads = navigator.getGamepads ? Array.from(navigator.getGamepads()) : [];
    const connectedPads = rawPads.filter((g): g is Gamepad => g !== null && g.connected);
    this.gamepadConnected = connectedPads.length > 0;

    if (this.suspendedForRemap) {
      return Array.from({ length: count }, () => ({ throttle: 0, brake: 0, steer: 0, drift: false }));
    }

    const nowMs = performance.now();
    const inGuard = nowMs < this.raceLaunchGuardUntilMs;
    const b = this.bindings;
    const dz = b.gamepadDeadzone;
    const sens = b.steeringSensitivity;

    const results: DriverInput[] = [];

    for (let slot = 0; slot < count; slot++) {
      let keyThrottle = 0;
      let keyBrake = 0;
      let keyLeft = 0;
      let keyRight = 0;
      let keyDrift = false;

      if (slot === 0) {
        keyThrottle = this.isAnyKeyDown('throttle', isSplit) ? 1 : 0;
        keyBrake = this.isAnyKeyDown('brake', isSplit) ? 1 : 0;
        keyLeft = this.isAnyKeyDown('steerLeft', isSplit) ? 1 : 0;
        keyRight = this.isAnyKeyDown('steerRight', isSplit) ? 1 : 0;
        keyDrift = this.isAnyKeyDown('drift', isSplit);
      } else if (slot === 1) {
        keyThrottle = this.keys.has('ArrowUp') ? 1 : 0;
        keyBrake = this.keys.has('ArrowDown') ? 1 : 0;
        keyLeft = this.keys.has('ArrowLeft') ? 1 : 0;
        keyRight = this.keys.has('ArrowRight') ? 1 : 0;
        keyDrift = this.keys.has('ShiftRight') || this.keys.has('Enter');
      } else if (slot === 2) {
        keyThrottle = this.keys.has('KeyI') ? 1 : 0;
        keyBrake = this.keys.has('KeyK') ? 1 : 0;
        keyLeft = this.keys.has('KeyJ') ? 1 : 0;
        keyRight = this.keys.has('KeyL') ? 1 : 0;
        keyDrift = this.keys.has('KeyN');
      } else if (slot === 3) {
        keyThrottle = this.keys.has('Numpad8') ? 1 : 0;
        keyBrake = this.keys.has('Numpad5') ? 1 : 0;
        keyLeft = this.keys.has('Numpad4') ? 1 : 0;
        keyRight = this.keys.has('Numpad6') ? 1 : 0;
        keyDrift = this.keys.has('Numpad0');
      }

      let throttle = keyThrottle;
      let brake = keyBrake;
      let steer = this.updateSmoothSteer(slot, keyLeft - keyRight, dt);
      let drift = keyDrift;
      let shiftUp = this.shiftUpPending[slot];
      let shiftDown = this.shiftDownPending[slot];
      this.shiftUpPending[slot] = false;
      this.shiftDownPending[slot] = false;

      // Map Gamepad `slot` to human player `slot` using custom ControlBindings!
      const pad = connectedPads[slot];
      if (pad) {
        const gpSteerLeft = readGamepadActionAnalog(pad, b.gamepad.steerLeft, dz, sens);
        const gpSteerRight = readGamepadActionAnalog(pad, b.gamepad.steerRight, dz, sens);
        const gpSteerNet = gpSteerLeft - gpSteerRight;
        if (Math.abs(gpSteerNet) > 0.005) {
          steer = gpSteerNet;
        }

        const gpThrottle = readGamepadActionAnalog(pad, b.gamepad.throttle, dz, 1.0);
        const gpBrake = readGamepadActionAnalog(pad, b.gamepad.brake, dz, 1.0);
        throttle = Math.max(throttle, gpThrottle);
        brake = Math.max(brake, gpBrake);

        if (!inGuard && isGamepadActionPressed(pad, b.gamepad.drift, dz)) {
          drift = true;
        }

        const prev = this.prevActionState[slot] ?? {};
        const curCam = isGamepadActionPressed(pad, b.gamepad.camera, dz);
        const curPause = isGamepadActionPressed(pad, b.gamepad.pause, dz);
        const curRestart = isGamepadActionPressed(pad, b.gamepad.restart, dz);
        const curShiftUp = isGamepadActionPressed(pad, b.gamepad.shiftUp, dz);
        const curShiftDown = isGamepadActionPressed(pad, b.gamepad.shiftDown, dz);

        if (!inGuard) {
          if (curCam && !prev.camera) this.callbacks.onCycleCamera(slot);
          if (curPause && !prev.pause && slot === 0) this.callbacks.onTogglePause(false);
          if (curRestart && !prev.restart && slot === 0) this.callbacks.onRestart();
          if (curShiftUp && !prev.shiftUp) shiftUp = true;
          if (curShiftDown && !prev.shiftDown) shiftDown = true;
        }

        this.prevActionState[slot] = {
          camera: curCam,
          pause: curPause,
          restart: curRestart,
          shiftUp: curShiftUp,
          shiftDown: curShiftDown,
        };
      }

      // Accessibility: Auto-Accelerate holds full throttle unless actively braking!
      if (slot === 0 && b.autoAccelerate && brake < 0.15) {
        throttle = Math.max(throttle, 1.0);
      }

      // Accessibility: Invert Steering toggle
      if (slot === 0 && b.invertSteer) {
        steer = -steer;
      }

      // Blend multi-touch mobile controls cleanly for P1
      if (slot === 0 && touchInput?.active) {
        if (Math.abs(touchInput.steer) > 0.01) {
          steer = touchInput.steer;
        }
        throttle = Math.max(throttle, touchInput.throttle);
        brake = Math.max(brake, touchInput.brake);
        if (touchInput.drift) drift = true;
      }

      results.push({ throttle, brake, steer, drift, shiftUp, shiftDown });
    }

    return results;
  }

  destroy(): void {
    window.removeEventListener('keydown', this.handleKeyDown);
    window.removeEventListener('keyup', this.handleKeyUp);
    window.removeEventListener('blur', this.handleBlur);
  }
}
