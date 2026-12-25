import type { DriverInput } from '../sim/types';
import type { TouchDriverState } from './touchControls';

export interface InputCallbacks {
  onCycleCamera: (playerSlot: number) => void;
  onTogglePause: (viaEscape: boolean) => boolean; // returns true if key was consumed to open/toggle pause
  onRestart: () => void;
}

/**
 * Unified 1P–4P Keyboard + Multi-Gamepad API input manager.
 * - 1P mode: BOTH WASD and Arrow keys drive P1 seamlessly (plus Gamepad 0).
 * - Split-Screen (2P/4P):
 *     P1: WASD + Left Shift / Space (Cam: C) + Gamepad 0
 *     P2: Arrows + Right Shift / Enter (Cam: Slash / M) + Gamepad 1
 *     P3: IJKL + N (Cam: U) + Gamepad 2
 *     P4: Numpad 8/5/4/6 + Numpad 0 (Cam: Numpad 9) + Gamepad 3
 */
export class InputManager {
  private keys = new Set<string>();
  private smoothSteers = [0, 0, 0, 0];
  private shiftUpPending = [false, false, false, false];
  private shiftDownPending = [false, false, false, false];
  private prevGamepadButtons: boolean[][] = [[], [], [], []];
  private callbacks: InputCallbacks;
  private gamepadConnected = false;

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

  hasGamepad(): boolean {
    return this.gamepadConnected;
  }

  private handleKeyDown = (e: KeyboardEvent): void => {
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
      if (code === 'KeyC') this.callbacks.onCycleCamera(0);
      if (code === 'Slash' || code === 'KeyM') this.callbacks.onCycleCamera(1);
      if (code === 'KeyU') this.callbacks.onCycleCamera(2);
      if (code === 'Numpad9') this.callbacks.onCycleCamera(3);
      if (code === 'KeyP') this.callbacks.onTogglePause(false);
      if (code === 'Escape') {
        if (this.callbacks.onTogglePause(true)) {
          e.preventDefault();
        }
      }
      if (code === 'KeyR') this.callbacks.onRestart();
      if (code === 'KeyE') this.shiftUpPending[0] = true;
      if (code === 'KeyQ') this.shiftDownPending[0] = true;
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
      const step = 6.2 * dt;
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

    const results: DriverInput[] = [];

    for (let slot = 0; slot < count; slot++) {
      let keyThrottle = 0;
      let keyBrake = 0;
      let keyLeft = 0;
      let keyRight = 0;
      let keyDrift = false;

      if (slot === 0) {
        keyThrottle = this.keys.has('KeyW') || (!isSplit && this.keys.has('ArrowUp')) ? 1 : 0;
        keyBrake = this.keys.has('KeyS') || (!isSplit && this.keys.has('ArrowDown')) ? 1 : 0;
        keyLeft = this.keys.has('KeyA') || (!isSplit && this.keys.has('ArrowLeft')) ? 1 : 0;
        keyRight = this.keys.has('KeyD') || (!isSplit && this.keys.has('ArrowRight')) ? 1 : 0;
        keyDrift =
          this.keys.has('Space') ||
          this.keys.has('ShiftLeft') ||
          (!isSplit && this.keys.has('ShiftRight'));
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

      // Map Gamepad `slot` to human player `slot`
      const pad = connectedPads[slot];
      if (pad) {
        const deadzone = 0.12;
        const axisX = pad.axes[0] ?? 0;
        if (Math.abs(axisX) > deadzone) {
          const norm = (Math.abs(axisX) - deadzone) / (1 - deadzone);
          steer = -Math.sign(axisX) * Math.pow(norm, 1.25);
        } else if (pad.buttons[14]?.pressed) {
          steer = 1;
        } else if (pad.buttons[15]?.pressed) {
          steer = -1;
        }

        // Analog triggers (R2 = gas, L2 = brake) + face buttons (GTA / PlayStation style):
        // Cross / A (0), Circle / B (1), and L1 / LB (4) all act as handbrake/drift;
        // Square / X (2) acts as alternate brake; Triangle / Y (3) cycles camera.
        const rt = pad.buttons[7]?.value ?? 0;
        throttle = Math.max(throttle, rt);

        const lt = pad.buttons[6]?.value ?? 0;
        const btnSquare = pad.buttons[2]?.pressed ? 1 : 0;
        brake = Math.max(brake, lt, btnSquare);

        if (pad.buttons[0]?.pressed || pad.buttons[1]?.pressed || pad.buttons[4]?.pressed) {
          drift = true;
        }

        const prevBtns = this.prevGamepadButtons[slot] ?? [];
        const justPressed = (idx: number): boolean =>
          Boolean(pad.buttons[idx]?.pressed && !prevBtns[idx]);

        if (justPressed(3)) this.callbacks.onCycleCamera(slot);
        if (justPressed(9) && slot === 0) this.callbacks.onTogglePause(false);
        if (justPressed(5)) shiftUp = true;
        if (justPressed(4)) shiftDown = true;

        this.prevGamepadButtons[slot] = pad.buttons.map((b) => b.pressed);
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
