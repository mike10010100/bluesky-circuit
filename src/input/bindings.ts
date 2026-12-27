export type GameAction =
  | 'throttle'
  | 'brake'
  | 'steerLeft'
  | 'steerRight'
  | 'drift'
  | 'shiftUp'
  | 'shiftDown'
  | 'camera'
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
  { id: 'pause', label: 'PAUSE / UNPAUSE', desc: 'Open or resume the Pause menu anytime' },
  { id: 'restart', label: 'QUICK RESTART', desc: 'Instant restart from standing grid' },
];

export type GamepadBinding =
  { kind: 'button'; index: number } | { kind: 'axis'; index: number; dir: 1 | -1 };

export type ButtonPromptStyle = 'auto' | 'playstation' | 'xbox' | 'nintendo' | 'generic';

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
      throttle: [{ kind: 'button', index: 12 }], // D-Pad Up manual boost/override
      brake: [
        { kind: 'button', index: 6 },
        { kind: 'button', index: 13 },
      ], // L2 / D-Pad Down
      steerLeft: [
        { kind: 'axis', index: 0, dir: -1 },
        { kind: 'button', index: 14 },
      ],
      steerRight: [
        { kind: 'axis', index: 0, dir: 1 },
        { kind: 'button', index: 15 },
      ],
      drift: [{ kind: 'button', index: 4 }], // L1
      camera: [{ kind: 'button', index: 10 }], // L3
      pause: [
        { kind: 'button', index: 17 },
        { kind: 'button', index: 8 },
        { kind: 'button', index: 9 },
      ],
      restart: [{ kind: 'button', index: 8 }],
    };
    return next;
  }
  // one-handed-right
  next.autoAccelerate = false;
  next.gamepad = {
    ...base.gamepad,
    throttle: [{ kind: 'button', index: 7 }], // R2
    brake: [
      { kind: 'button', index: 5 },
      { kind: 'button', index: 2 },
    ], // R1 / Square
    steerLeft: [{ kind: 'axis', index: 2, dir: -1 }], // Right Stick Left
    steerRight: [{ kind: 'axis', index: 2, dir: 1 }], // Right Stick Right
    drift: [
      { kind: 'button', index: 0 },
      { kind: 'button', index: 1 },
    ],
    camera: [{ kind: 'button', index: 3 }],
    shiftUp: [{ kind: 'button', index: 11 }], // R3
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
        pause: ['Escape', 'Tab'],
        restart: ['KeyR'],
      },
    };
  }
  // one-handed-arrows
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
      pause: ['Escape', 'KeyP'],
      restart: ['Backspace'],
    },
  };
}

export function cloneBindings(b: ControlBindings): ControlBindings {
  return JSON.parse(JSON.stringify(b)) as ControlBindings;
}

function isValidGamepadBinding(x: unknown): x is GamepadBinding {
  if (!x || typeof x !== 'object') return false;
  const o = x as Record<string, unknown>;
  if (o.kind === 'button') return typeof o.index === 'number' && o.index >= 0 && o.index <= 31;
  if (o.kind === 'axis')
    return (
      typeof o.index === 'number' && o.index >= 0 && o.index <= 15 && (o.dir === 1 || o.dir === -1)
    );
  return false;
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

export type ResolvedPromptFamily = 'playstation' | 'xbox' | 'nintendo' | 'generic';

export function detectGamepadFamily(padId?: string | null): ResolvedPromptFamily {
  if (!padId) return 'playstation';
  const id = padId.toLowerCase();
  if (/nintendo|switch|pro controller|joy-con|057e/.test(id)) return 'nintendo';
  if (/xbox|xinput|045e|microsoft/.test(id)) return 'xbox';
  if (/dualsense|dualshock|054c|playstation|ps5|ps4|wireless controller/.test(id))
    return 'playstation';
  return 'generic';
}

export function resolvePromptFamily(
  style: ButtonPromptStyle,
  activePadId?: string | null,
): ResolvedPromptFamily {
  if (style !== 'auto') return style;
  return activePadId ? detectGamepadFamily(activePadId) : 'playstation';
}

export function formatGamepadBinding(
  binding: GamepadBinding,
  family: ResolvedPromptFamily,
): string {
  if (binding.kind === 'axis') {
    const axisNames: Record<number, [string, string]> = {
      0: ['L-STICK ←', 'L-STICK →'],
      1: ['L-STICK ↑', 'L-STICK ↓'],
      2: ['R-STICK ←', 'R-STICK →'],
      3: ['R-STICK ↑', 'R-STICK ↓'],
    };
    const named = axisNames[binding.index];
    if (named) return binding.dir < 0 ? named[0] : named[1];
    return `AXIS ${binding.index} ${binding.dir < 0 ? '-' : '+'}`;
  }

  const idx = binding.index;
  const psNames: Record<number, string> = {
    0: '✕ CROSS',
    1: '○ CIRCLE',
    2: '□ SQUARE',
    3: '△ TRIANGLE',
    4: 'L1',
    5: 'R1',
    6: 'L2',
    7: 'R2',
    8: 'CREATE',
    9: 'OPTIONS',
    10: 'L3',
    11: 'R3',
    12: 'D-PAD ↑',
    13: 'D-PAD ↓',
    14: 'D-PAD ←',
    15: 'D-PAD →',
    16: 'PS BTN',
    17: 'TOUCHPAD',
  };
  const xboxNames: Record<number, string> = {
    0: 'A',
    1: 'B',
    2: 'X',
    3: 'Y',
    4: 'LB',
    5: 'RB',
    6: 'LT',
    7: 'RT',
    8: 'VIEW',
    9: 'MENU',
    10: 'LS',
    11: 'RS',
    12: 'D-PAD ↑',
    13: 'D-PAD ↓',
    14: 'D-PAD ←',
    15: 'D-PAD →',
    16: 'XBOX',
    17: 'SHARE',
  };
  const ninNames: Record<number, string> = {
    0: 'B',
    1: 'A',
    2: 'Y',
    3: 'X',
    4: 'L',
    5: 'R',
    6: 'ZL',
    7: 'ZR',
    8: '−',
    9: '+',
    10: 'LS',
    11: 'RS',
    12: 'D-PAD ↑',
    13: 'D-PAD ↓',
    14: 'D-PAD ←',
    15: 'D-PAD →',
    16: 'HOME',
    17: 'CAPTURE',
  };
  const map =
    family === 'playstation'
      ? psNames
      : family === 'xbox'
        ? xboxNames
        : family === 'nintendo'
          ? ninNames
          : null;
  if (map && map[idx]) return map[idx];
  return `BTN ${idx}`;
}

export function formatGamepadBindingShort(
  binding: GamepadBinding,
  family: ResolvedPromptFamily,
): string {
  const full = formatGamepadBinding(binding, family);
  return full
    .replace(' CROSS', '')
    .replace(' CIRCLE', '')
    .replace(' SQUARE', '')
    .replace(' TRIANGLE', '')
    .replace('D-PAD ', 'D');
}

export function formatKeyCode(code: string): string {
  if (code.startsWith('Key')) return code.slice(3);
  if (code.startsWith('Digit')) return code.slice(5);
  const map: Record<string, string> = {
    ArrowUp: '↑',
    ArrowDown: '↓',
    ArrowLeft: '←',
    ArrowRight: '→',
    Space: 'SPACE',
    ShiftLeft: 'L-SHIFT',
    ShiftRight: 'R-SHIFT',
    ControlLeft: 'L-CTRL',
    ControlRight: 'R-CTRL',
    AltLeft: 'L-ALT',
    AltRight: 'R-ALT',
    Escape: 'ESC',
    Backspace: 'BKSP',
    Enter: 'ENTER',
    Tab: 'TAB',
    Slash: '/',
    Backslash: '\\',
    BracketLeft: '[',
    BracketRight: ']',
    Semicolon: ';',
    Quote: "'",
    Comma: ',',
    Period: '.',
    Minus: '-',
    Equal: '=',
  };
  return map[code] ?? code.toUpperCase();
}

export function gamepadBindingEquals(a: GamepadBinding, b: GamepadBinding): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind === 'button' && b.kind === 'button') return a.index === b.index;
  if (a.kind === 'axis' && b.kind === 'axis') return a.index === b.index && a.dir === b.dir;
  return false;
}

/**
 * Evaluate a single GamepadBinding against a Gamepad snapshot -> continuous [0..1] value.
 */
export function readGamepadBindingValue(
  pad: Gamepad,
  binding: GamepadBinding,
  deadzone: number,
  sensitivity = 1.0,
): number {
  if (binding.kind === 'button') {
    const btn = pad.buttons[binding.index];
    if (!btn) return 0;
    const raw = typeof btn.value === 'number' && btn.value > 0 ? btn.value : btn.pressed ? 1 : 0;
    // Slight deadzone on analog triggers (indices 6, 7) to prevent accidental drag
    if ((binding.index === 6 || binding.index === 7) && raw < 0.04) return 0;
    return raw > 1 ? 1 : raw;
  }
  const rawAxis = pad.axes[binding.index] ?? 0;
  const directed = rawAxis * binding.dir;
  if (directed <= deadzone) return 0;
  const norm = Math.min(1, (directed - deadzone) / Math.max(0.05, 1 - deadzone));
  // sensitivity > 1 makes response snappier (lower exponent); < 1 makes center gentler
  const exp = Math.max(0.55, Math.min(2.1, 1.25 / Math.max(0.5, sensitivity)));
  return Math.pow(norm, exp);
}

/**
 * Read the strongest analog value [0..1] across all bindings for an action on a Gamepad.
 */
export function readGamepadActionAnalog(
  pad: Gamepad,
  bindings: readonly GamepadBinding[],
  deadzone: number,
  sensitivity = 1.0,
): number {
  let peak = 0;
  for (let i = 0; i < bindings.length; i++) {
    const v = readGamepadBindingValue(pad, bindings[i], deadzone, sensitivity);
    if (v > peak) peak = v;
  }
  return peak;
}

export function isGamepadActionPressed(
  pad: Gamepad,
  bindings: readonly GamepadBinding[],
  deadzone: number,
): boolean {
  for (let i = 0; i < bindings.length; i++) {
    const b = bindings[i];
    if (b.kind === 'button') {
      const btn = pad.buttons[b.index];
      if (btn && (btn.pressed || btn.value > 0.35)) return true;
    } else {
      const rawAxis = (pad.axes[b.index] ?? 0) * b.dir;
      if (rawAxis > Math.max(0.5, deadzone + 0.25)) return true;
    }
  }
  return false;
}
