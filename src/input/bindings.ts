import {
  isValidGamepadBinding,
  type ButtonPromptStyle,
  type GamepadBinding,
} from '@mike10010100/skygame-input/bindings';

export {
  detectGamepadFamily,
  formatGamepadBinding,
  formatGamepadBindingShort,
  formatKeyCode,
  gamepadBindingEquals,
  isGamepadActionPressed,
  isValidGamepadBinding,
  readGamepadActionAnalog,
  readGamepadBindingValue,
  resolvePromptFamily,
  type ButtonPromptStyle,
  type GamepadBinding,
  type ResolvedPromptFamily,
} from '@mike10010100/skygame-input/bindings';

export type GameAction =
  | 'throttle'
  | 'brake'
  | 'steerLeft'
  | 'steerRight'
  | 'drift'
  | 'shiftUp'
  | 'shiftDown'
  | 'camera'
  | 'lookBack'
  | 'pause'
  | 'restart';

export const GAME_ACTIONS: ReadonlyArray<{
  id: GameAction;
  label: string;
  desc: string;
  analogFriendly?: boolean;
}> = [
  {
    id: 'throttle',
    label: 'ACCELERATE / GAS',
    desc: 'Analog trigger, stick axis, or digital button',
    analogFriendly: true,
  },
  {
    id: 'brake',
    label: 'BRAKE / REVERSE',
    desc: 'Analog trigger, stick axis, or digital button',
    analogFriendly: true,
  },
  {
    id: 'steerLeft',
    label: 'STEER LEFT',
    desc: 'Analog stick left or digital button / D-Pad',
    analogFriendly: true,
  },
  {
    id: 'steerRight',
    label: 'STEER RIGHT',
    desc: 'Analog stick right or digital button / D-Pad',
    analogFriendly: true,
  },
  {
    id: 'drift',
    label: 'DRIFT / HANDBRAKE',
    desc: 'Hold into corners to power-slide & charge boost',
  },
  { id: 'shiftUp', label: 'SHIFT UP (MANUAL)', desc: 'Next gear when Manual Gears is enabled' },
  {
    id: 'shiftDown',
    label: 'SHIFT DOWN (MANUAL)',
    desc: 'Previous gear when Manual Gears is enabled',
  },
  { id: 'camera', label: 'CYCLE CAMERA', desc: 'Switch Chase Far / Close / Hood / Cockpit' },
  {
    id: 'lookBack',
    label: 'LOOK BACK',
    desc: 'Hold to glance behind your car at rivals & PIT threats',
  },
  { id: 'pause', label: 'PAUSE / UNPAUSE', desc: 'Open or resume the Pause menu anytime' },
  { id: 'restart', label: 'QUICK RESTART', desc: 'Instant restart from standing grid' },
];

export interface ControlBindings {
  version: 1;
  keyboard: Record<GameAction, string[]>;
  gamepad: Record<GameAction, GamepadBinding[]>;
  gamepadDeadzone: number; // 0.04..0.35
  steeringSensitivity: number; // 0.6..1.8
  autoAccelerate: boolean; // Accessibility: automatic gas so you can drive 1-handed!
  invertSteer: boolean;
  buttonPromptStyle: ButtonPromptStyle;
}

const BINDINGS_STORAGE_KEY = 'bsc_controls_v1';

export function createDefaultBindings(): ControlBindings {
  return {
    version: 1,
    keyboard: {
      throttle: ['KeyW', 'ArrowUp'],
      brake: ['KeyS', 'ArrowDown'],
      steerLeft: ['KeyA', 'ArrowLeft'],
      steerRight: ['KeyD', 'ArrowRight'],
      drift: ['Space', 'ShiftLeft', 'ShiftRight'],
      shiftUp: ['KeyE'],
      shiftDown: ['KeyQ'],
      camera: ['KeyC'],
      lookBack: ['KeyB', 'KeyV'],
      pause: ['Escape', 'KeyP'],
      restart: ['KeyR'],
    },
    gamepad: {
      throttle: [{ kind: 'button', index: 7 }], // R2 / RT
      brake: [
        { kind: 'button', index: 6 }, // L2 / LT
        { kind: 'button', index: 2 }, // Square / X
      ],
      steerLeft: [
        { kind: 'axis', index: 0, dir: -1 }, // Left Stick Left
        { kind: 'button', index: 14 }, // D-Pad Left
      ],
      steerRight: [
        { kind: 'axis', index: 0, dir: 1 }, // Left Stick Right
        { kind: 'button', index: 15 }, // D-Pad Right
      ],
      drift: [
        { kind: 'button', index: 4 }, // L1 / LB
        { kind: 'button', index: 0 }, // Cross / A (GTA-style alt handbrake)
        { kind: 'button', index: 1 }, // Circle / B
      ],
      shiftUp: [{ kind: 'button', index: 5 }], // R1 / RB
      shiftDown: [{ kind: 'button', index: 4 }], // L1 / LB
      camera: [{ kind: 'button', index: 3 }], // Triangle / Y
      lookBack: [
        { kind: 'button', index: 11 }, // R3 click
        { kind: 'axis', index: 3, dir: 1 }, // Right Stick Down
      ],
      pause: [
        { kind: 'button', index: 9 }, // Options / Start
        { kind: 'button', index: 17 }, // PS5 DualSense Touchpad Click
      ],
      restart: [{ kind: 'button', index: 8 }], // Share / Create / Select
    },
    gamepadDeadzone: 0.12,
    steeringSensitivity: 1.0,
    autoAccelerate: false,
    invertSteer: false,
    buttonPromptStyle: 'auto',
  };
}

export type GamepadPresetId =
  'arcade-triggers' | 'classic-face' | 'one-handed-left' | 'one-handed-right';

export type KeyboardPresetId = 'dual-wasd-arrows' | 'one-handed-wasd' | 'one-handed-arrows';

export const GAMEPAD_PRESETS: ReadonlyArray<{
  id: GamepadPresetId;
  label: string;
  summary: string;
}> = [
  {
    id: 'arcade-triggers',
    label: 'ARCADE TRIGGERS (DEFAULT)',
    summary: 'R2 Gas · L2/□ Brake · L1/✕/○ Drift · △ Cam · Options/Touchpad Pause',
  },
  {
    id: 'classic-face',
    label: 'CLASSIC FACE BUTTONS',
    summary: '✕ Gas · □ Brake · ○/L1/R2 Drift · L-Stick Steer · Options/Touchpad Pause',
  },
  {
    id: 'one-handed-left',
    label: 'ONE-HANDED LEFT (ACCESSIBLE)',
    summary: 'Auto-Gas ON · L-Stick Steer · L2 Brake · L1 Drift · L3 Cam · Touchpad Pause',
  },
  {
    id: 'one-handed-right',
    label: 'ONE-HANDED RIGHT (ACCESSIBLE)',
    summary: 'R-Stick Steer · R2 Gas · R1 Brake · ✕/○ Drift · △ Cam · Options/Touchpad Pause',
  },
];

export const KEYBOARD_PRESETS: ReadonlyArray<{
  id: KeyboardPresetId;
  label: string;
  summary: string;
}> = [
  {
    id: 'dual-wasd-arrows',
    label: 'WASD + ARROWS (DEFAULT)',
    summary: 'Both WASD and Arrow keys drive P1',
  },
  {
    id: 'one-handed-wasd',
    label: 'ONE-HANDED LEFT (WASD)',
    summary: 'W/A/S/D + Space Drift + E/Q Shift + C Cam + R Restart + Tab Pause',
  },
  {
    id: 'one-handed-arrows',
    label: 'ONE-HANDED RIGHT (ARROWS)',
    summary: 'Arrows + RShift Drift + Enter Cam + Backspace Restart + Esc Pause',
  },
];

export function applyGamepadPreset(
  current: ControlBindings,
  presetId: GamepadPresetId,
): ControlBindings {
  const base = createDefaultBindings();
  const next: ControlBindings = {
    ...current,
    gamepad: { ...base.gamepad },
  };
  if (presetId === 'arcade-triggers') {
    next.autoAccelerate = false;
    return next;
  }
  if (presetId === 'classic-face') {
    next.autoAccelerate = false;
    next.gamepad = {
      ...base.gamepad,
      throttle: [
        { kind: 'button', index: 0 },
        { kind: 'button', index: 7 },
      ],
      brake: [
        { kind: 'button', index: 2 },
        { kind: 'button', index: 6 },
      ],
      drift: [
        { kind: 'button', index: 1 },
        { kind: 'button', index: 4 },
      ],
    };
    return next;
  }
  if (presetId === 'one-handed-left') {
    next.autoAccelerate = true;
    next.gamepad = {
      ...base.gamepad,
      throttle: [{ kind: 'button', index: 12 }],
      brake: [
        { kind: 'button', index: 6 },
        { kind: 'button', index: 13 },
      ],
      steerLeft: [
        { kind: 'axis', index: 0, dir: -1 },
        { kind: 'button', index: 14 },
      ],
      steerRight: [
        { kind: 'axis', index: 0, dir: 1 },
        { kind: 'button', index: 15 },
      ],
      drift: [{ kind: 'button', index: 4 }],
      camera: [{ kind: 'button', index: 10 }],
      lookBack: [
        { kind: 'button', index: 11 },
        { kind: 'button', index: 13 },
      ],
      pause: [
        { kind: 'button', index: 17 },
        { kind: 'button', index: 8 },
        { kind: 'button', index: 9 },
      ],
      restart: [{ kind: 'button', index: 8 }],
    };
    return next;
  }
  next.autoAccelerate = false;
  next.gamepad = {
    ...base.gamepad,
    throttle: [{ kind: 'button', index: 7 }],
    brake: [
      { kind: 'button', index: 5 },
      { kind: 'button', index: 2 },
    ],
    steerLeft: [{ kind: 'axis', index: 2, dir: -1 }],
    steerRight: [{ kind: 'axis', index: 2, dir: 1 }],
    drift: [
      { kind: 'button', index: 0 },
      { kind: 'button', index: 1 },
    ],
    camera: [{ kind: 'button', index: 3 }],
    lookBack: [{ kind: 'button', index: 13 }],
    shiftUp: [{ kind: 'button', index: 11 }],
    shiftDown: [{ kind: 'button', index: 2 }],
    pause: [
      { kind: 'button', index: 9 },
      { kind: 'button', index: 17 },
    ],
    restart: [{ kind: 'button', index: 11 }],
  };
  return next;
}

export function applyKeyboardPreset(
  current: ControlBindings,
  presetId: KeyboardPresetId,
): ControlBindings {
  const base = createDefaultBindings();
  if (presetId === 'dual-wasd-arrows') {
    return { ...current, keyboard: { ...base.keyboard } };
  }
  if (presetId === 'one-handed-wasd') {
    return {
      ...current,
      keyboard: {
        throttle: ['KeyW'],
        brake: ['KeyS'],
        steerLeft: ['KeyA'],
        steerRight: ['KeyD'],
        drift: ['Space', 'ShiftLeft'],
        shiftUp: ['KeyE'],
        shiftDown: ['KeyQ'],
        camera: ['KeyC'],
        lookBack: ['KeyF', 'KeyB'],
        pause: ['Escape', 'Tab'],
        restart: ['KeyR'],
      },
    };
  }
  return {
    ...current,
    keyboard: {
      throttle: ['ArrowUp'],
      brake: ['ArrowDown'],
      steerLeft: ['ArrowLeft'],
      steerRight: ['ArrowRight'],
      drift: ['ShiftRight', 'ControlRight'],
      shiftUp: ['BracketRight', 'PageUp'],
      shiftDown: ['BracketLeft', 'PageDown'],
      camera: ['Enter', 'Slash'],
      lookBack: ['Period', 'KeyB'],
      pause: ['Escape', 'KeyP'],
      restart: ['Backspace'],
    },
  };
}

export function cloneBindings(b: ControlBindings): ControlBindings {
  return JSON.parse(JSON.stringify(b)) as ControlBindings;
}

export function loadControlBindings(): ControlBindings {
  const def = createDefaultBindings();
  if (typeof localStorage === 'undefined') return def;
  try {
    const raw = localStorage.getItem(BINDINGS_STORAGE_KEY);
    if (!raw) return def;
    const parsed = JSON.parse(raw) as Partial<ControlBindings>;
    const merged = createDefaultBindings();
    if (parsed.keyboard && typeof parsed.keyboard === 'object') {
      for (const act of GAME_ACTIONS) {
        const list = parsed.keyboard[act.id];
        if (Array.isArray(list)) {
          merged.keyboard[act.id] = list
            .filter((k): k is string => typeof k === 'string' && k.length > 0)
            .slice(0, 3);
        }
      }
    }
    if (parsed.gamepad && typeof parsed.gamepad === 'object') {
      for (const act of GAME_ACTIONS) {
        const list = parsed.gamepad[act.id];
        if (Array.isArray(list)) {
          merged.gamepad[act.id] = list.filter(isValidGamepadBinding).slice(0, 3);
        }
      }
    }
    if (typeof parsed.gamepadDeadzone === 'number' && Number.isFinite(parsed.gamepadDeadzone)) {
      merged.gamepadDeadzone = Math.max(0.03, Math.min(0.4, parsed.gamepadDeadzone));
    }
    if (
      typeof parsed.steeringSensitivity === 'number' &&
      Number.isFinite(parsed.steeringSensitivity)
    ) {
      merged.steeringSensitivity = Math.max(0.5, Math.min(2.0, parsed.steeringSensitivity));
    }
    if (typeof parsed.autoAccelerate === 'boolean') merged.autoAccelerate = parsed.autoAccelerate;
    if (typeof parsed.invertSteer === 'boolean') merged.invertSteer = parsed.invertSteer;
    if (
      parsed.buttonPromptStyle === 'auto' ||
      parsed.buttonPromptStyle === 'playstation' ||
      parsed.buttonPromptStyle === 'xbox' ||
      parsed.buttonPromptStyle === 'nintendo' ||
      parsed.buttonPromptStyle === 'generic'
    ) {
      merged.buttonPromptStyle = parsed.buttonPromptStyle;
    }
    return merged;
  } catch {
    return def;
  }
}

export function saveControlBindings(bindings: ControlBindings): void {
  if (typeof localStorage === 'undefined') return;
  try {
    localStorage.setItem(BINDINGS_STORAGE_KEY, JSON.stringify(bindings));
  } catch {
    // ignore storage quota errors
  }
}
