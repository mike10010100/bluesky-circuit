import { afterEach, describe, expect, it, vi } from 'vitest';
import { ALL_CARS } from '../src/content/cars';
import {
  applyGamepadPreset,
  applyKeyboardPreset,
  cloneBindings,
  createDefaultBindings,
  detectGamepadFamily,
  formatGamepadBinding,
  formatGamepadBindingShort,
  formatKeyCode,
  GAME_ACTIONS,
  GAMEPAD_PRESETS,
  gamepadBindingEquals,
  isGamepadActionPressed,
  KEYBOARD_PRESETS,
  loadControlBindings,
  readGamepadActionAnalog,
  readGamepadBindingValue,
  resolvePromptFamily,
  saveControlBindings,
  type ControlBindings,
  type GamepadBinding,
} from '../src/input/bindings';
import {
  buildDualSenseTriggerReport,
  computeDualSenseCrc32,
  computeDualSenseTelemetryLeds,
  computeDualSenseTriggerEffects,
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
  DualSenseWebHidManager,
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
  type DualSenseDemoCue,
  type WebHIDDeviceLike,
  type WebHIDInputReportEventLike,
} from '../src/input/dualsenseTriggers';
import { findSpatialCandidate, GamepadUiNavigator } from '../src/input/gamepadNav';
import {
  computeCarHaptics,
  createHapticSlotMemory,
  GamepadHapticsEngine,
} from '../src/input/haptics';
import { crc32 } from '../src/sim/codecUtils';
import type { CarState, GameSettings } from '../src/sim/types';

function makeCarState(overrides: Partial<CarState> = {}): CarState {
  const spec = overrides.spec ?? ALL_CARS[0];
  return {
    id: 'p1',
    index: 0,
    name: 'PLAYER 1',
    isPlayer: true,
    playerSlot: 0,
    spec,
    liveryPrimary: spec.primaryColor,
    liverySecondary: spec.secondaryColor,
    liveryAccent: spec.accentColor,
    raceNumber: spec.number,
    s: 100,
    d: 0,
    yOffset: 0,
    vy: 0,
    prevS: 100,
    prevD: 0,
    prevYOffset: 0,
    prevPsi: 0,
    prevSlipAngle: 0,
    prevDriftAngle: 0,
    prevBodyRoll: 0,
    prevBodyPitch: 0,
    prevWheelSpin: 0,
    worldPos: { x: 0, y: 0, z: 0 },
    worldForward: { x: 0, y: 0, z: -1 },
    travelForward: { x: 0, y: 0, z: -1 },
    worldRight: { x: 1, y: 0, z: 0 },
    worldUp: { x: 0, y: 1, z: 0 },
    speed: 0,
    vLong: 0,
    vLat: 0,
    slipAngle: 0,
    tireSlip: 0,
    latG: 0,
    longG: 0,
    normalLoad: 1.0,
    frontLoadBias: 0.5,
    psi: 0,
    yawVel: 0,
    throttleVisual: 0,
    driftAngle: 0,
    isDrifting: false,
    driftTime: 0,
    driftDir: 0,
    boostTimer: 0,
    draftAmount: 0,
    steerVisual: 0,
    bodyRoll: 0,
    bodyRollVel: 0,
    bodyPitch: 0,
    bodyPitchVel: 0,
    wheelSpin: 0,
    gear: 1,
    rpm: 2000,
    braking: false,
    onCurb: false,
    offTrack: false,
    activeSurface: 'asphalt',
    wallScraping: 0,
    collisionImpulse: 0,
    spinFactor: 0,
    health: 1,
    damageCooldown: 0,
    inPitRepair: false,
    pitRepairFlash: 0,
    padBoostTimer: 0,
    airTime: 0,
    inTunnel: 0,
    onLoop: false,
    inPuddle: false,
    crosswindForce: 0,
    smashedGateMask: 0,
    smashImpulse: 0,
    padImpulse: 0,
    rampImpulse: 0,
    puddleImpulse: 0,
    recoveryTimer: 0,
    stuntCallout: '',
    stuntCalloutTimer: 0,
    launchGrade: 'none',
    lap: 1,
    checkpointMask: 0,
    totalProgress: 100,
    lapStartTime: 0,
    currentLapMs: 0,
    bestLapMs: null,
    lastLapMs: null,
    sectorTimesMs: [],
    finished: false,
    finishTimeMs: null,
    eliminated: false,
    eliminatedOrder: 0,
    wrongWay: false,
    position: 1,
    aiPersonality: 'apex-hunter',
    aiSkill: 1,
    aiPreferredLane: 0,
    aiTargetLane: 0,
    aiSmoothLane: 0,
    aiLaneTimer: 0,
    aiAggression: 0.5,
    aiBrakingMargin: 1,
    aiLastSteer: 0,
    ...overrides,
  };
}

function makeSettings(overrides: Partial<GameSettings> = {}): GameSettings {
  return {
    cameraMode: 'chase-far',
    retroFilter: false,
    aspectPreset: 'auto',
    manualTransmission: false,
    difficulty: 'pro',
    raceCc: 200,
    aiCount: 7,
    lapsOverride: 0,
    sfxVolume: 0.8,
    musicVolume: 0.6,
    muted: false,
    cameraShake: true,
    cornerCallouts: true,
    proximityRadar: true,
    speedUnit: 'kmh',
    playerTag: 'RACER',
    splitLayout: '2p-horizontal',
    vrHorizonLock: false,
    hapticsEnabled: true,
    hapticsIntensity: 1.0,
    triggerResistanceIntensity: 0.8,
    touchControls: 'auto',
    atprotoRelayUrl: 'https://relay1.us-east.bsky.network',
    refereeUrl: '',
    autoPublishLaps: false,
    damageEnabled: true,
    ...overrides,
  };
}

interface MockActuator {
  effects?: string[];
  playEffect: ReturnType<
    typeof vi.fn<(type: string, params: Record<string, number | undefined>) => void>
  >;
  reset?: ReturnType<typeof vi.fn<() => void>>;
}

function makeMockGamepad(
  opts: {
    id?: string;
    connected?: boolean;
    buttons?: Record<number, { pressed?: boolean; value?: number }>;
    axes?: number[];
    vibrationActuator?: MockActuator;
  } = {},
): Gamepad {
  const buttons: GamepadButton[] = Array.from({ length: 18 }, (_, i) => {
    const b = opts.buttons?.[i];
    const pressed = b?.pressed ?? false;
    const value = b?.value ?? (pressed ? 1 : 0);
    return { pressed, touched: pressed || value > 0, value };
  });
  return {
    id: opts.id ?? 'DualSense Wireless Controller (STANDARD GAMEPAD Vendor: 054c Product: 0ce6)',
    index: 0,
    connected: opts.connected ?? true,
    mapping: 'standard',
    timestamp: 0,
    axes: opts.axes ?? [0, 0, 0, 0],
    buttons,
    hapticActuators: [],
    vibrationActuator: opts.vibrationActuator as unknown as GamepadHapticActuator,
  } as unknown as Gamepad;
}

function createMockLocalStorage(throwOnSet = false): Storage & { store: Map<string, string> } {
  const store = new Map<string, string>();
  return {
    store,
    get length() {
      return store.size;
    },
    clear: () => store.clear(),
    getItem: (key: string) => store.get(key) ?? null,
    key: (idx: number) => Array.from(store.keys())[idx] ?? null,
    removeItem: (key: string) => {
      store.delete(key);
    },
    setItem: (key: string, value: string) => {
      if (throwOnSet) throw new Error('QuotaExceededError');
      store.set(key, value);
    },
  };
}

function makeRectElement(
  left: number,
  top: number,
  width: number,
  height: number,
  id = '',
): HTMLElement {
  const rect = {
    left,
    top,
    right: left + width,
    bottom: top + height,
    width,
    height,
    x: left,
    y: top,
    toJSON: () => ({}),
  };
  return {
    id,
    getBoundingClientRect: () => rect,
  } as unknown as HTMLElement;
}

interface FakeHidDeviceBundle {
  device: WebHIDDeviceLike;
  sentReports: Array<{ reportId: number; data: Uint8Array }>;
  openMock: ReturnType<typeof vi.fn<() => Promise<void>>>;
  closeMock: ReturnType<typeof vi.fn<() => Promise<void>>>;
  sendReportMock: ReturnType<typeof vi.fn<(reportId: number, data: Uint8Array) => Promise<void>>>;
  receiveFeatureReportMock: ReturnType<typeof vi.fn<(reportId: number) => Promise<DataView>>>;
  emitInputReport: (reportId: number, bytes: Uint8Array) => void;
}

function makeFakeHidDevice(
  opts: {
    transport?: 'usb' | 'bluetooth';
    productId?: number;
    fwVersion?: number;
    openFail?: boolean;
    sendFail?: boolean;
    closeOnSendFail?: boolean;
  } = {},
): FakeHidDeviceBundle {
  const listeners = new Map<string, Set<(ev: WebHIDInputReportEventLike) => void>>();
  const sentReports: Array<{ reportId: number; data: Uint8Array }> = [];

  const openMock = vi.fn<() => Promise<void>>(async () => {
    if (opts.openFail) throw new Error('Device busy');
    device.opened = true;
  });
  const closeMock = vi.fn<() => Promise<void>>(async () => {
    device.opened = false;
  });
  const sendReportMock = vi.fn<(reportId: number, data: Uint8Array) => Promise<void>>(
    async (reportId: number, data: Uint8Array) => {
      if (opts.sendFail) {
        if (opts.closeOnSendFail) device.opened = false;
        throw new Error('HID transfer failed');
      }
      sentReports.push({ reportId, data: new Uint8Array(data) });
    },
  );
  const receiveFeatureReportMock = vi.fn<(reportId: number) => Promise<DataView>>(
    async (reportId: number) => {
      const buf = new ArrayBuffer(64);
      const dv = new DataView(buf);
      if (reportId === 0x20 && opts.fwVersion !== undefined) {
        dv.setUint16(44, opts.fwVersion, true);
      }
      return dv;
    },
  );

  const device: WebHIDDeviceLike = {
    opened: false,
    vendorId: SONY_VENDOR_ID,
    productId: opts.productId ?? DUALSENSE_PRODUCT_ID,
    productName: 'DualSense Test Controller',
    collections: [
      {
        usagePage: HID_USAGE_PAGE_GENERIC_DESKTOP,
        usage: HID_USAGE_GAMEPAD,
        outputReports: [
          {
            reportId:
              opts.transport === 'bluetooth'
                ? DUALSENSE_BT_OUTPUT_REPORT_ID
                : DUALSENSE_USB_OUTPUT_REPORT_ID,
          },
        ],
      },
    ],
    open: openMock,
    close: closeMock,
    sendReport: sendReportMock,
    receiveFeatureReport: receiveFeatureReportMock,
    addEventListener: (type, fn) => {
      let set = listeners.get(type);
      if (!set) {
        set = new Set();
        listeners.set(type, set);
      }
      set.add(fn);
    },
    removeEventListener: (type, fn) => {
      listeners.get(type)?.delete(fn);
    },
  };

  return {
    device,
    sentReports,
    openMock,
    closeMock,
    sendReportMock,
    receiveFeatureReportMock,
    emitInputReport: (reportId, bytes) => {
      const ev: WebHIDInputReportEventLike = {
        reportId,
        data: new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength),
      };
      for (const fn of listeners.get('inputreport') ?? []) fn(ev);
    },
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

// ==================== 1. src/input/bindings.ts ====================

describe('src/input/bindings — Defaults, presets, persistence, formatting & gamepad sampling', () => {
  it('provides complete default bindings, clones deeply, and applies all gamepad & keyboard presets', () => {
    const def = createDefaultBindings();
    expect(def.version).toBe(1);
    expect(def.gamepadDeadzone).toBe(0.12);
    expect(def.steeringSensitivity).toBe(1.0);
    expect(def.autoAccelerate).toBe(false);
    expect(def.invertSteer).toBe(false);
    expect(def.buttonPromptStyle).toBe('auto');

    for (const action of GAME_ACTIONS) {
      expect(def.keyboard[action.id].length).toBeGreaterThan(0);
      expect(def.gamepad[action.id].length).toBeGreaterThan(0);
    }

    // Deep clone independence
    const cloned = cloneBindings(def);
    cloned.keyboard.throttle.push('KeyZ');
    cloned.gamepad.throttle.push({ kind: 'button', index: 12 });
    expect(def.keyboard.throttle).not.toContain('KeyZ');
    expect(def.gamepad.throttle).toHaveLength(1);

    // Gamepad presets
    expect(GAMEPAD_PRESETS.map((p) => p.id)).toEqual([
      'arcade-triggers',
      'classic-face',
      'one-handed-left',
      'one-handed-right',
    ]);
    const classic = applyGamepadPreset(def, 'classic-face');
    expect(classic.autoAccelerate).toBe(false);
    expect(classic.gamepad.throttle[0]).toEqual({ kind: 'button', index: 0 });
    expect(classic.keyboard).toEqual(def.keyboard);

    const leftHanded = applyGamepadPreset(def, 'one-handed-left');
    expect(leftHanded.autoAccelerate).toBe(true);
    expect(leftHanded.gamepad.throttle).toEqual([{ kind: 'button', index: 12 }]);
    expect(leftHanded.gamepad.camera).toEqual([{ kind: 'button', index: 10 }]);

    const rightHanded = applyGamepadPreset(leftHanded, 'one-handed-right');
    expect(rightHanded.autoAccelerate).toBe(false);
    expect(rightHanded.gamepad.steerLeft).toEqual([{ kind: 'axis', index: 2, dir: -1 }]);
    expect(rightHanded.gamepad.steerRight).toEqual([{ kind: 'axis', index: 2, dir: 1 }]);
    expect(def.keyboard.lookBack).toEqual(['KeyB', 'KeyV']);
    expect(def.gamepad.lookBack.length).toBe(2);
    expect(leftHanded.gamepad.lookBack).toContainEqual({ kind: 'button', index: 13 });
    expect(rightHanded.gamepad.lookBack).toEqual([{ kind: 'button', index: 13 }]);
    // Backward-compatible merge when saved JSON predates lookBack
    const legacyJson = JSON.stringify({
      version: 1,
      keyboard: { throttle: ['KeyW'] },
      gamepad: { throttle: [{ kind: 'button', index: 7 }] },
    });
    const prevStorage = globalThis.localStorage;
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: {
        getItem: () => legacyJson,
        setItem: () => {},
        removeItem: () => {},
      },
    });
    try {
      const merged = createDefaultBindings();
      expect(merged.keyboard.lookBack).toEqual(['KeyB', 'KeyV']);
    } finally {
      Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: prevStorage });
    }

    const backToArcade = applyGamepadPreset(leftHanded, 'arcade-triggers');
    expect(backToArcade.autoAccelerate).toBe(false);
    expect(backToArcade.gamepad.throttle).toEqual([{ kind: 'button', index: 7 }]);

    // Keyboard presets
    expect(KEYBOARD_PRESETS.map((p) => p.id)).toEqual([
      'dual-wasd-arrows',
      'one-handed-wasd',
      'one-handed-arrows',
    ]);
    const wasdOnly = applyKeyboardPreset(def, 'one-handed-wasd');
    expect(wasdOnly.keyboard.throttle).toEqual(['KeyW']);
    expect(wasdOnly.keyboard.pause).toEqual(['Escape', 'Tab']);
    const arrowsOnly = applyKeyboardPreset(def, 'one-handed-arrows');
    expect(arrowsOnly.keyboard.throttle).toEqual(['ArrowUp']);
    expect(arrowsOnly.keyboard.restart).toEqual(['Backspace']);
    const dual = applyKeyboardPreset(arrowsOnly, 'dual-wasd-arrows');
    expect(dual.keyboard.throttle).toEqual(['KeyW', 'ArrowUp']);
  });

  it('persists, recovers from corrupt JSON, sanitizes malformed fields, and handles missing/quota localStorage', () => {
    // Missing localStorage -> defaults & no-op save
    vi.stubGlobal('localStorage', undefined);
    expect(loadControlBindings()).toEqual(createDefaultBindings());
    expect(() => saveControlBindings(createDefaultBindings())).not.toThrow();

    // Shimmed localStorage
    const ls = createMockLocalStorage();
    vi.stubGlobal('localStorage', ls);
    expect(loadControlBindings()).toEqual(createDefaultBindings());

    // Save + reload custom settings + reset back to defaults
    const custom: ControlBindings = {
      ...createDefaultBindings(),
      gamepadDeadzone: 0.2,
      steeringSensitivity: 1.45,
      autoAccelerate: true,
      invertSteer: true,
      buttonPromptStyle: 'xbox',
    };
    custom.keyboard.throttle = ['KeyI', 'KeyW'];
    custom.gamepad.drift = [{ kind: 'button', index: 1 }];
    saveControlBindings(custom);

    const reloaded = loadControlBindings();
    expect(reloaded.keyboard.throttle).toEqual(['KeyI', 'KeyW']);
    expect(reloaded.gamepad.drift).toEqual([{ kind: 'button', index: 1 }]);
    expect(reloaded.gamepadDeadzone).toBe(0.2);
    expect(reloaded.steeringSensitivity).toBe(1.45);
    expect(reloaded.autoAccelerate).toBe(true);
    expect(reloaded.invertSteer).toBe(true);
    expect(reloaded.buttonPromptStyle).toBe('xbox');

    // Resetting to defaults persists cleanly
    saveControlBindings(createDefaultBindings());
    expect(loadControlBindings()).toEqual(createDefaultBindings());

    // Corrupt JSON & null JSON recovery
    ls.setItem('bsc_controls_v1', '{not valid json');
    expect(loadControlBindings()).toEqual(createDefaultBindings());
    ls.setItem('bsc_controls_v1', 'null');
    expect(loadControlBindings()).toEqual(createDefaultBindings());

    // Field clamping, invalid binding filtering, and max-3 truncation
    ls.setItem(
      'bsc_controls_v1',
      JSON.stringify({
        keyboard: {
          throttle: ['', 123, 'KeyA', 'KeyB', 'KeyC', 'KeyD'],
        },
        gamepad: {
          throttle: [
            null,
            { kind: 'button', index: -1 },
            { kind: 'button', index: 32 },
            { kind: 'axis', index: 16, dir: 1 },
            { kind: 'axis', index: 0, dir: 2 },
            { kind: 'hat', index: 0 },
            { kind: 'button', index: 7 },
            { kind: 'axis', index: 2, dir: -1 },
            { kind: 'button', index: 0 },
            { kind: 'button', index: 1 },
          ],
        },
        gamepadDeadzone: 99,
        steeringSensitivity: 0.1,
        buttonPromptStyle: 'atari',
      }),
    );
    const sanitized = loadControlBindings();
    expect(sanitized.keyboard.throttle).toEqual(['KeyA', 'KeyB', 'KeyC']);
    expect(sanitized.gamepad.throttle).toEqual([
      { kind: 'button', index: 7 },
      { kind: 'axis', index: 2, dir: -1 },
      { kind: 'button', index: 0 },
    ]);
    expect(sanitized.gamepadDeadzone).toBe(0.4);
    expect(sanitized.steeringSensitivity).toBe(0.5);
    expect(sanitized.buttonPromptStyle).toBe('auto');

    // Quota error during saveControlBindings is silently ignored
    vi.stubGlobal('localStorage', createMockLocalStorage(true));
    expect(() => saveControlBindings(createDefaultBindings())).not.toThrow();
  });

  it('detects gamepad families, resolves prompt styles, and formats gamepad & keyboard bindings', () => {
    expect(detectGamepadFamily(null)).toBe('playstation');
    expect(detectGamepadFamily(undefined)).toBe('playstation');
    expect(detectGamepadFamily('DualSense Wireless Controller (Vendor: 054c Product: 0ce6)')).toBe(
      'playstation',
    );
    expect(detectGamepadFamily('DualShock 4 Wireless Controller')).toBe('playstation');
    expect(detectGamepadFamily('Sony PS5 Gamepad')).toBe('playstation');
    expect(detectGamepadFamily('Nintendo Switch Pro Controller (057e)')).toBe('nintendo');
    expect(detectGamepadFamily('Joy-Con (L+R)')).toBe('nintendo');
    expect(detectGamepadFamily('Xbox 360 Controller (Vendor: 045e)')).toBe('xbox');
    expect(detectGamepadFamily('XInput STANDARD GAMEPAD')).toBe('xbox');
    expect(detectGamepadFamily('Microsoft Controller')).toBe('xbox');
    expect(detectGamepadFamily('8BitDo SN30 Pro')).toBe('generic');

    expect(resolvePromptFamily('auto', null)).toBe('playstation');
    expect(resolvePromptFamily('auto', 'Xbox 360 Controller')).toBe('xbox');
    expect(resolvePromptFamily('nintendo', 'DualSense')).toBe('nintendo');

    // Axis formatting (0..3 named + >=4 generic)
    expect(formatGamepadBinding({ kind: 'axis', index: 0, dir: -1 }, 'playstation')).toBe(
      'L-STICK ←',
    );
    expect(formatGamepadBinding({ kind: 'axis', index: 0, dir: 1 }, 'playstation')).toBe(
      'L-STICK →',
    );
    expect(formatGamepadBinding({ kind: 'axis', index: 1, dir: -1 }, 'xbox')).toBe('L-STICK ↑');
    expect(formatGamepadBinding({ kind: 'axis', index: 1, dir: 1 }, 'xbox')).toBe('L-STICK ↓');
    expect(formatGamepadBinding({ kind: 'axis', index: 2, dir: -1 }, 'nintendo')).toBe('R-STICK ←');
    expect(formatGamepadBinding({ kind: 'axis', index: 2, dir: 1 }, 'nintendo')).toBe('R-STICK →');
    expect(formatGamepadBinding({ kind: 'axis', index: 3, dir: -1 }, 'generic')).toBe('R-STICK ↑');
    expect(formatGamepadBinding({ kind: 'axis', index: 3, dir: 1 }, 'generic')).toBe('R-STICK ↓');
    expect(formatGamepadBinding({ kind: 'axis', index: 5, dir: -1 }, 'generic')).toBe('AXIS 5 -');
    expect(formatGamepadBinding({ kind: 'axis', index: 5, dir: 1 }, 'generic')).toBe('AXIS 5 +');

    // Button formatting across all families + fallback
    expect(formatGamepadBinding({ kind: 'button', index: 0 }, 'playstation')).toBe('✕ CROSS');
    expect(formatGamepadBinding({ kind: 'button', index: 17 }, 'playstation')).toBe('TOUCHPAD');
    expect(formatGamepadBinding({ kind: 'button', index: 0 }, 'xbox')).toBe('A');
    expect(formatGamepadBinding({ kind: 'button', index: 7 }, 'xbox')).toBe('RT');
    expect(formatGamepadBinding({ kind: 'button', index: 0 }, 'nintendo')).toBe('B');
    expect(formatGamepadBinding({ kind: 'button', index: 7 }, 'nintendo')).toBe('ZR');
    expect(formatGamepadBinding({ kind: 'button', index: 0 }, 'generic')).toBe('BTN 0');
    expect(formatGamepadBinding({ kind: 'button', index: 25 }, 'playstation')).toBe('BTN 25');

    // Short formatting
    expect(formatGamepadBindingShort({ kind: 'button', index: 0 }, 'playstation')).toBe('✕');
    expect(formatGamepadBindingShort({ kind: 'button', index: 1 }, 'playstation')).toBe('○');
    expect(formatGamepadBindingShort({ kind: 'button', index: 2 }, 'playstation')).toBe('□');
    expect(formatGamepadBindingShort({ kind: 'button', index: 3 }, 'playstation')).toBe('△');
    expect(formatGamepadBindingShort({ kind: 'button', index: 14 }, 'xbox')).toBe('D←');

    // Key code formatting
    expect(formatKeyCode('KeyW')).toBe('W');
    expect(formatKeyCode('Digit7')).toBe('7');
    expect(formatKeyCode('ArrowUp')).toBe('↑');
    expect(formatKeyCode('Space')).toBe('SPACE');
    expect(formatKeyCode('ShiftLeft')).toBe('L-SHIFT');
    expect(formatKeyCode('Escape')).toBe('ESC');
    expect(formatKeyCode('Backspace')).toBe('BKSP');
    expect(formatKeyCode('BracketRight')).toBe(']');
    expect(formatKeyCode('PageUp')).toBe('PAGEUP');
  });

  it('compares gamepad bindings accurately for dedup/add/remove and evaluates analog/digital values', () => {
    const bBtn0: GamepadBinding = { kind: 'button', index: 0 };
    const bBtn1: GamepadBinding = { kind: 'button', index: 1 };
    const bAxisL: GamepadBinding = { kind: 'axis', index: 0, dir: -1 };
    const bAxisR: GamepadBinding = { kind: 'axis', index: 0, dir: 1 };

    expect(gamepadBindingEquals(bBtn0, { kind: 'button', index: 0 })).toBe(true);
    expect(gamepadBindingEquals(bBtn0, bBtn1)).toBe(false);
    expect(gamepadBindingEquals(bBtn0, bAxisL)).toBe(false);
    expect(gamepadBindingEquals(bAxisL, { kind: 'axis', index: 0, dir: -1 })).toBe(true);
    expect(gamepadBindingEquals(bAxisL, bAxisR)).toBe(false);

    // Dedup & remove workflow using gamepadBindingEquals
    let list: GamepadBinding[] = [bBtn0, bAxisL];
    const addUnique = (b: GamepadBinding) => {
      if (!list.some((x) => gamepadBindingEquals(x, b))) list = [...list, b];
    };
    addUnique({ kind: 'button', index: 0 });
    expect(list).toHaveLength(2);
    addUnique(bBtn1);
    expect(list).toHaveLength(3);
    list = list.filter((x) => !gamepadBindingEquals(x, bAxisL));
    expect(list).toEqual([bBtn0, bBtn1]);

    // readGamepadBindingValue: buttons, trigger deadzone, clamping, missing indices
    const pad = makeMockGamepad({
      buttons: {
        0: { pressed: true, value: 0 }, // digital fallback -> 1
        1: { pressed: false, value: 0.02 }, // non-trigger retains small value
        6: { pressed: false, value: 0.03 }, // L2 trigger deadzone (< 0.04 -> 0)
        7: { pressed: false, value: 0.72 }, // R2 analog pull
        8: { pressed: true, value: 1.4 }, // clamped to 1
      },
      axes: [-0.6, 0.08, 0.9, 0],
    });

    expect(readGamepadBindingValue(pad, { kind: 'button', index: 99 }, 0.12)).toBe(0);
    expect(readGamepadBindingValue(pad, { kind: 'button', index: 0 }, 0.12)).toBe(1);
    expect(readGamepadBindingValue(pad, { kind: 'button', index: 1 }, 0.12)).toBeCloseTo(0.02, 4);
    expect(readGamepadBindingValue(pad, { kind: 'button', index: 6 }, 0.12)).toBe(0);
    expect(readGamepadBindingValue(pad, { kind: 'button', index: 7 }, 0.12)).toBeCloseTo(0.72, 4);
    expect(readGamepadBindingValue(pad, { kind: 'button', index: 8 }, 0.12)).toBe(1);

    // Axes: positive/negative direction, deadzone, missing axis, and sensitivity curve ordering
    expect(readGamepadBindingValue(pad, { kind: 'axis', index: 1, dir: 1 }, 0.12)).toBe(0);
    expect(readGamepadBindingValue(pad, { kind: 'axis', index: 0, dir: 1 }, 0.12)).toBe(0);
    expect(readGamepadBindingValue(pad, { kind: 'axis', index: 9, dir: 1 }, 0.12)).toBe(0);

    const gentle = readGamepadBindingValue(pad, { kind: 'axis', index: 0, dir: -1 }, 0.12, 0.6);
    const normal = readGamepadBindingValue(pad, { kind: 'axis', index: 0, dir: -1 }, 0.12, 1.0);
    const snappy = readGamepadBindingValue(pad, { kind: 'axis', index: 0, dir: -1 }, 0.12, 1.6);
    expect(gentle).toBeGreaterThan(0);
    expect(normal).toBeGreaterThan(gentle);
    expect(snappy).toBeGreaterThan(normal);

    // readGamepadActionAnalog picks peak across bindings
    expect(readGamepadActionAnalog(pad, [], 0.12)).toBe(0);
    expect(
      readGamepadActionAnalog(
        pad,
        [
          { kind: 'button', index: 6 },
          { kind: 'button', index: 7 },
        ],
        0.12,
      ),
    ).toBeCloseTo(0.72, 4);

    // isGamepadActionPressed checks button press / value > 0.35 and axis > max(0.5, deadzone + 0.25)
    expect(isGamepadActionPressed(pad, [{ kind: 'button', index: 7 }], 0.12)).toBe(true);
    expect(isGamepadActionPressed(pad, [{ kind: 'button', index: 6 }], 0.12)).toBe(false);
    expect(isGamepadActionPressed(pad, [{ kind: 'axis', index: 2, dir: 1 }], 0.12)).toBe(true);
    expect(isGamepadActionPressed(pad, [{ kind: 'axis', index: 0, dir: -1 }], 0.36)).toBe(false);
    expect(isGamepadActionPressed(pad, [{ kind: 'axis', index: 0, dir: -1 }], 0.12)).toBe(true);
  });
});

// ==================== 2. src/input/dualsenseTriggers.ts ====================

describe('src/input/dualsenseTriggers — Encoders, USB/BT HID reports, LEDs, trigger curves & WebHID manager', () => {
  it('encodes all 11-byte adaptive trigger modes (Off, MultiFeedback, SlopeFeedback, Weapon, Vibration) accurately', () => {
    const off = encodeTriggerOff();
    expect(off).toHaveLength(11);
    expect(off[0]).toBe(TRIGGER_MODE_OFF);
    expect(Array.from(off.slice(1))).toEqual(new Array(10).fill(0));

    // MultiFeedback: all zeros -> Off
    expect(encodeTriggerMultiFeedback([0, 0, 0, 0, 0, 0, 0, 0, 0, 0])[0]).toBe(TRIGGER_MODE_OFF);
    // MultiFeedback: zones 0 (force 1 -> val 0) and 9 (force 8 -> val 7)
    const multi = encodeTriggerMultiFeedback([1, 0, 0, 0, 0, 0, 0, 0, 0, 12]);
    expect(multi[0]).toBe(TRIGGER_MODE_FEEDBACK);
    const activeMask = multi[1] | (multi[2] << 8);
    expect(activeMask).toBe((1 << 0) | (1 << 9));
    const forcePacked = (multi[3] | (multi[4] << 8) | (multi[5] << 16) | (multi[6] << 24)) >>> 0;
    expect(forcePacked & 0x7).toBe(0);
    expect((forcePacked >>> 27) & 0x7).toBe(7);

    // SlopeFeedback: zero -> Off; positive ramp fills startZone..9
    expect(encodeTriggerSlopeFeedback(1, 8, 0, 0)[0]).toBe(TRIGGER_MODE_OFF);
    const slope = encodeTriggerSlopeFeedback(1, 7, 2, 7);
    expect(slope[0]).toBe(TRIGGER_MODE_FEEDBACK);
    const slopeMask = slope[1] | (slope[2] << 8);
    expect(slopeMask).toBe(0x03fe);

    // Weapon mode (0x25)
    expect(encodeTriggerWeapon(2, 6, 0)[0]).toBe(TRIGGER_MODE_OFF);
    const weapon = encodeTriggerWeapon(0, 12, 6);
    expect(weapon[0]).toBe(TRIGGER_MODE_WEAPON);
    expect(weapon[1] | (weapon[2] << 8)).toBe((1 << 2) | (1 << 8));
    expect(weapon[3]).toBe(5);

    // Vibration mode (0x26)
    expect(encodeTriggerVibration(2, 0, 40)[0]).toBe(TRIGGER_MODE_OFF);
    expect(encodeTriggerVibration(2, 5, 0)[0]).toBe(TRIGGER_MODE_OFF);
    const vib = encodeTriggerVibration(3, 5, 42);
    expect(vib[0]).toBe(TRIGGER_MODE_VIBRATION);
    expect(vib[1] | (vib[2] << 8)).toBe(0x03f8);
    expect(vib[9]).toBe(42);
  });

  it('builds exact USB (0x02, 48B total) and Bluetooth (0x31, 78B total + CRC32 0xA2) HID reports', () => {
    expect(computeDualSenseCrc32([], new TextEncoder().encode('123456789'))).toBe(0xcbf43926);

    expect(mapDualSenseVcaMotor(-0.5)).toBe(0);
    expect(mapDualSenseVcaMotor(0.012)).toBe(0);
    expect(mapDualSenseVcaMotor(0.05)).toBeGreaterThan(20);
    expect(mapDualSenseVcaMotor(0.5)).toBeGreaterThan(mapDualSenseVcaMotor(0.2));
    expect(mapDualSenseVcaMotor(1.0)).toBe(255);
    expect(mapDualSenseVcaMotor(2.5)).toBe(255);

    const r2 = encodeTriggerSlopeFeedback(1, 8, 2, 6);
    const l2 = encodeTriggerWeapon(3, 7, 5);

    // USB triggers-only (47B payload + 1B reportId = 48B total)
    const usbTrigOnly = buildDualSenseTriggerReport('usb', r2, l2, 3);
    expect(usbTrigOnly.reportId).toBe(DUALSENSE_USB_OUTPUT_REPORT_ID);
    expect(usbTrigOnly.data.byteLength).toBe(DUALSENSE_USB_OUTPUT_PAYLOAD_SIZE);
    expect(usbTrigOnly.data[0]).toBe(DS5_FLAG0_TRIGGERS_ONLY);
    expect(usbTrigOnly.data[1]).toBe(0);
    expect(usbTrigOnly.data[38]).toBe(0);
    expect(Array.from(usbTrigOnly.data.subarray(10, 21))).toEqual(Array.from(r2));
    expect(Array.from(usbTrigOnly.data.subarray(21, 32))).toEqual(Array.from(l2));

    // USB with V2 rumble + lightbar + player LEDs
    const usbV2 = buildDualSenseTriggerReport(
      'usb',
      r2,
      l2,
      4,
      { left: 200, right: 140, useV2: true },
      { rgb: [255, 128, 32], playerMask: 0x0e },
    );
    expect(usbV2.data[0]).toBe(DS5_FLAG0_TRIGGERS_ONLY | DS5_FLAG0_HAPTICS_SELECT);
    expect(usbV2.data[1]).toBe(DS5_FLAG1_LIGHTBAR | DS5_FLAG1_PLAYER_LEDS);
    expect(usbV2.data[2]).toBe(140);
    expect(usbV2.data[3]).toBe(200);
    expect(usbV2.data[38]).toBe(DS5_FLAG2_COMPATIBLE_VIBRATION2);
    expect(usbV2.data[43]).toBe(0x0e | DS5_PLAYER_LED_INSTANT);
    expect(Array.from(usbV2.data.subarray(44, 47))).toEqual([255, 128, 32]);

    // USB with legacy V1 rumble (useV2: false)
    const usbV1 = buildDualSenseTriggerReport('usb', r2, l2, 5, {
      left: 200,
      right: 140,
      useV2: false,
    });
    expect(usbV1.data[0]).toBe(
      DS5_FLAG0_TRIGGERS_ONLY | DS5_FLAG0_HAPTICS_SELECT | DS5_FLAG0_COMPATIBLE_VIBRATION,
    );
    expect(usbV1.data[2]).toBe(70);
    expect(usbV1.data[3]).toBe(100);
    expect(usbV1.data[38]).toBe(0);

    // Bluetooth 0x31 report (77B payload + 1B reportId = 78B total) with exact 0xA2-seeded CRC32
    const btReport = buildDualSenseTriggerReport(
      'bluetooth',
      r2,
      l2,
      0x1b,
      { left: 180, right: 90, useV2: true },
      { rgb: [0, 220, 255], playerMask: 0x1f },
    );
    expect(btReport.reportId).toBe(DUALSENSE_BT_OUTPUT_REPORT_ID);
    expect(btReport.data.byteLength).toBe(DUALSENSE_BT_OUTPUT_PAYLOAD_SIZE);
    expect(btReport.data[0]).toBe(0xb0);
    expect(btReport.data[1]).toBe(DUALSENSE_BT_OUTPUT_TAG);
    expect(btReport.data[2]).toBe(DS5_FLAG0_TRIGGERS_ONLY | DS5_FLAG0_HAPTICS_SELECT);
    expect(btReport.data[3]).toBe(DS5_FLAG1_LIGHTBAR | DS5_FLAG1_PLAYER_LEDS);
    expect(btReport.data[4]).toBe(90);
    expect(btReport.data[5]).toBe(180);
    expect(Array.from(btReport.data.subarray(12, 23))).toEqual(Array.from(r2));
    expect(Array.from(btReport.data.subarray(23, 34))).toEqual(Array.from(l2));
    expect(btReport.data[40]).toBe(DS5_FLAG2_COMPATIBLE_VIBRATION2);
    expect(btReport.data[45]).toBe(0x1f | DS5_PLAYER_LED_INSTANT);
    expect(Array.from(btReport.data.subarray(46, 49))).toEqual([0, 220, 255]);

    const crcInput = new Uint8Array(2 + 73);
    crcInput[0] = DUALSENSE_BT_CRC_SEED;
    crcInput[1] = DUALSENSE_BT_OUTPUT_REPORT_ID;
    crcInput.set(btReport.data.subarray(0, 73), 2);
    const expectedCrc = crc32(crcInput);
    const storedCrc = new DataView(btReport.data.buffer).getUint32(73, true);
    expect(storedCrc).toBe(expectedCrc);
    expect(storedCrc).toBe(
      computeDualSenseCrc32(
        [DUALSENSE_BT_CRC_SEED, DUALSENSE_BT_OUTPUT_REPORT_ID],
        btReport.data.subarray(0, 73),
      ),
    );
  });

  it('detects USB vs Bluetooth transport from WebHID descriptors and identifies DualSense gamepads', () => {
    expect(
      detectDualSenseTransport({
        collections: [{ usagePage: 1, usage: 5, outputReports: [{ reportId: 0x31 }] }],
      }),
    ).toBe('bluetooth');
    expect(
      detectDualSenseTransport({
        collections: [{ usagePage: 1, usage: 5, outputReports: [{ reportId: 0x02 }] }],
      }),
    ).toBe('usb');
    expect(
      detectDualSenseTransport({
        collections: [
          {
            usagePage: 0xff00,
            usage: 1,
            inputReports: [{ reportId: 1, items: [{ reportSize: 8, reportCount: 90 }] }],
          },
          {
            usagePage: HID_USAGE_PAGE_GENERIC_DESKTOP,
            usage: HID_USAGE_GAMEPAD,
            inputReports: [{ reportId: 0x31, items: [{ reportSize: 8, reportCount: 77 }] }],
          },
        ],
      }),
    ).toBe('bluetooth');
    expect(
      detectDualSenseTransport({
        collections: [
          {
            usagePage: HID_USAGE_PAGE_GENERIC_DESKTOP,
            usage: HID_USAGE_GAMEPAD,
            inputReports: [{ reportId: 0x01, items: [{ reportSize: 8, reportCount: 63 }] }],
          },
        ],
      }),
    ).toBe('usb');
    expect(detectDualSenseTransport({ collections: [] })).toBe('usb');

    expect(isDualSenseGamepadId('DualSense Edge Wireless Controller')).toBe(true);
    expect(isDualSenseGamepadId('Sony Interactive Entertainment (054c-0ce6)')).toBe(true);
    expect(isDualSenseGamepadId('Vendor: 054c Product: 0df2')).toBe(true);
    expect(isDualSenseGamepadId('PS5 Controller')).toBe(true);
    expect(isDualSenseGamepadId('Wireless Controller')).toBe(true);
    expect(isDualSenseGamepadId('Xbox 360 Controller')).toBe(false);
    expect(isDualSenseGamepadId('Nintendo Switch Pro Controller')).toBe(false);

    vi.stubGlobal('navigator', {
      getGamepads: () => [null, makeMockGamepad({ id: 'Xbox 360 Controller' })],
    });
    expect(hasDualSenseGamepadConnected()).toBe(false);
    vi.stubGlobal('navigator', {
      getGamepads: () => [makeMockGamepad({ id: 'DualSense', connected: false })],
    });
    expect(hasDualSenseGamepadConnected()).toBe(false);
    vi.stubGlobal('navigator', {
      getGamepads: () => [
        makeMockGamepad({ id: 'DualSense Wireless Controller', connected: true }),
      ],
    });
    expect(hasDualSenseGamepadConnected()).toBe(true);
  });

  it('computes telemetry lightbar RGB and 5-LED RPM strip across every race phase and state priority', () => {
    const baseCar = makeCarState({ speed: 60 });
    const maxRpm = baseCar.spec.maxRpm;
    const rpmAt = (ratio: number) => 1800 + (maxRpm - 1800) * ratio;

    expect(computeDualSenseTelemetryLeds(null, {}, 0, false)).toEqual({
      rgb: [14, 110, 255],
      playerMask: 0x04,
    });
    expect(computeDualSenseTelemetryLeds(baseCar, {}, 0, true)).toEqual({
      rgb: [14, 110, 255],
      playerMask: 0x04,
    });

    expect(
      computeDualSenseTelemetryLeds(baseCar, { phase: 'countdown', countdownBeat: 3 }, 0, false),
    ).toEqual({
      rgb: [255, 22, 18],
      playerMask: 0x04,
    });
    expect(
      computeDualSenseTelemetryLeds(baseCar, { phase: 'countdown', countdownBeat: 2 }, 0, false),
    ).toEqual({
      rgb: [255, 22, 18],
      playerMask: 0x0e,
    });
    expect(
      computeDualSenseTelemetryLeds(baseCar, { phase: 'countdown', countdownBeat: 1 }, 0, false),
    ).toEqual({
      rgb: [255, 165, 0],
      playerMask: 0x1f,
    });
    expect(
      computeDualSenseTelemetryLeds(baseCar, { phase: 'countdown', countdownBeat: 0 }, 0, false),
    ).toEqual({
      rgb: [0, 255, 95],
      playerMask: 0x1f,
    });

    expect(computeDualSenseTelemetryLeds(baseCar, { phase: 'finished' }, 0, false)).toEqual({
      rgb: [255, 212, 59],
      playerMask: 0x1f,
    });
    expect(computeDualSenseTelemetryLeds(baseCar, { phase: 'finished' }, 240, false)).toEqual({
      rgb: [0, 220, 255],
      playerMask: 0x0a,
    });

    expect(
      computeDualSenseTelemetryLeds(makeCarState({ rpm: rpmAt(0.2) }), {}, 0, false).playerMask,
    ).toBe(0x00);
    expect(
      computeDualSenseTelemetryLeds(makeCarState({ rpm: rpmAt(0.5) }), {}, 0, false).playerMask,
    ).toBe(0x04);
    expect(
      computeDualSenseTelemetryLeds(makeCarState({ rpm: rpmAt(0.7) }), {}, 0, false).playerMask,
    ).toBe(0x0a);
    expect(computeDualSenseTelemetryLeds(makeCarState({ rpm: rpmAt(0.8) }), {}, 0, false)).toEqual({
      rgb: [255, 190, 10],
      playerMask: 0x0e,
    });
    expect(
      computeDualSenseTelemetryLeds(makeCarState({ rpm: rpmAt(0.89) }), {}, 0, false).playerMask,
    ).toBe(0x1b);
    expect(computeDualSenseTelemetryLeds(makeCarState({ rpm: rpmAt(0.95) }), {}, 0, false)).toEqual(
      {
        rgb: [255, 24, 34],
        playerMask: 0x1f,
      },
    );
    expect(
      computeDualSenseTelemetryLeds(makeCarState({ rpm: rpmAt(0.95) }), {}, 70, false),
    ).toEqual({
      rgb: [255, 24, 34],
      playerMask: 0x00,
    });

    expect(computeDualSenseTelemetryLeds(makeCarState({ wrongWay: true }), {}, 0, false)).toEqual({
      rgb: [255, 35, 0],
      playerMask: 0x1f,
    });
    expect(computeDualSenseTelemetryLeds(makeCarState({ wrongWay: true }), {}, 150, false)).toEqual(
      {
        rgb: [255, 175, 0],
        playerMask: 0x00,
      },
    );
    expect(
      computeDualSenseTelemetryLeds(makeCarState({ padBoostTimer: 0.5 }), {}, 10, false).playerMask,
    ).toBe(0x1f);
    expect(
      computeDualSenseTelemetryLeds(makeCarState({ onLoop: true }), {}, 10, false).rgb[0],
    ).toBe(255);
    expect(
      computeDualSenseTelemetryLeds(makeCarState({ boostTimer: 0.5 }), {}, 10, false).rgb[2],
    ).toBe(255);
    expect(
      computeDualSenseTelemetryLeds(makeCarState({ inPuddle: true }), {}, 0, false).rgb,
    ).toEqual([30, 225, 255]);
    expect(
      computeDualSenseTelemetryLeds(makeCarState({ isDrifting: true }), {}, 0, false).rgb,
    ).toEqual([255, 195, 0]);
    expect(
      computeDualSenseTelemetryLeds(
        makeCarState({ activeSurface: 'ice' }),
        { surface: 'mixed' },
        0,
        false,
      ).rgb,
    ).toEqual([40, 215, 255]);
    expect(
      computeDualSenseTelemetryLeds(makeCarState(), { surface: 'gravel' }, 0, false).rgb,
    ).toEqual([255, 118, 28]);
    expect(
      computeDualSenseTelemetryLeds(makeCarState({ rpm: rpmAt(0.3) }), {}, 0, false).rgb,
    ).toEqual([0, 155, 255]);
  });

  it('computes hydraulic 10-zone DualSense trigger curves that soften on low grip/slip and firm up on boost/shift', () => {
    const settings = makeSettings({ hapticsEnabled: true, triggerResistanceIntensity: 1.0 });
    const planted = makeCarState({
      speed: 65,
      rpm: 7000,
      activeSurface: 'asphalt',
      tireSlip: 0.05,
    });

    expect(computeDualSenseTriggerEffects(planted, settings, true).r2[0]).toBe(TRIGGER_MODE_OFF);
    expect(
      computeDualSenseTriggerEffects(planted, { ...settings, hapticsEnabled: false }, false).l2[0],
    ).toBe(TRIGGER_MODE_OFF);
    expect(
      computeDualSenseTriggerEffects(planted, { ...settings, triggerResistanceIntensity: 0 }, false)
        .r2EndForce,
    ).toBe(0);
    expect(
      computeDualSenseTriggerEffects(planted, settings, false, { phase: 'finished' }).r2[0],
    ).toBe(TRIGGER_MODE_OFF);

    const asphaltFx = computeDualSenseTriggerEffects(planted, settings, false);
    expect(asphaltFx.r2[0]).toBe(TRIGGER_MODE_FEEDBACK);
    expect(asphaltFx.l2[0]).toBe(TRIGGER_MODE_FEEDBACK);
    expect(asphaltFx.r2EndForce).toBeGreaterThanOrEqual(4);
    expect(asphaltFx.l2EndForce).toBeGreaterThanOrEqual(5);
    expect(asphaltFx.highPriority).toBe(false);

    const iceFx = computeDualSenseTriggerEffects(
      makeCarState({ ...planted, activeSurface: 'ice' }),
      settings,
      false,
    );
    const gravelFx = computeDualSenseTriggerEffects(
      makeCarState({ ...planted, activeSurface: 'gravel' }),
      settings,
      false,
    );
    const driftSpinFx = computeDualSenseTriggerEffects(
      makeCarState({
        ...planted,
        isDrifting: true,
        slipAngle: 0.45,
        tireSlip: 0.85,
        spinFactor: 0.6,
        offTrack: true,
        inPuddle: true,
      }),
      settings,
      false,
    );
    expect(iceFx.r2EndForce).toBeLessThan(asphaltFx.r2EndForce);
    expect(gravelFx.r2EndForce).toBeLessThan(asphaltFx.r2EndForce);
    expect(driftSpinFx.r2EndForce).toBeLessThan(iceFx.r2EndForce);

    const brakeLockFx = computeDualSenseTriggerEffects(
      makeCarState({ ...planted, braking: true, tireSlip: 0.8 }),
      settings,
      false,
    );
    expect(brakeLockFx.l2EndForce).toBeLessThan(asphaltFx.l2EndForce);

    const driftBoostFx = computeDualSenseTriggerEffects(
      makeCarState({ ...planted, speed: 30, boostTimer: 0.5 }),
      { ...settings, triggerResistanceIntensity: 0.7 },
      false,
    );
    const boostFx = computeDualSenseTriggerEffects(
      makeCarState({ ...planted, speed: 30, padBoostTimer: 0.8 }),
      { ...settings, triggerResistanceIntensity: 0.7 },
      false,
      { shiftKickActive: true },
    );
    const baseMidFx = computeDualSenseTriggerEffects(
      makeCarState({ ...planted, speed: 30 }),
      { ...settings, triggerResistanceIntensity: 0.7 },
      false,
    );
    expect(driftBoostFx.r2EndForce).toBeGreaterThan(baseMidFx.r2EndForce);
    expect(driftBoostFx.highPriority).toBe(true);
    expect(boostFx.r2EndForce).toBeGreaterThan(baseMidFx.r2EndForce);
    expect(boostFx.highPriority).toBe(true);

    const softFx = computeDualSenseTriggerEffects(
      planted,
      { ...settings, triggerResistanceIntensity: 0.15 },
      false,
    );
    expect(softFx.r2EndForce).toBeLessThan(asphaltFx.r2EndForce);
  });

  it('drives DualSenseWebHidManager across USB/BT connect, touchpad clicks, demo cues, errors & teardown', async () => {
    vi.useFakeTimers();

    // Without WebHID support
    vi.stubGlobal('navigator', {});
    const unsupportedMgr = new DualSenseWebHidManager();
    expect(unsupportedMgr.isSupported()).toBe(false);
    expect(await unsupportedMgr.initAutoReconnect()).toBe(false);
    const errStatus = await unsupportedMgr.requestConnect();
    expect(errStatus.connected).toBe(false);
    expect(errStatus.lastError).toMatch(/WebHID requires/i);

    // With mocked WebHID + window timers
    const hidListeners = new Map<string, Set<(ev: { device: WebHIDDeviceLike }) => void>>();
    let authorizedDevices: WebHIDDeviceLike[] = [];
    let requestedDevices: WebHIDDeviceLike[] = [];
    const mockHid = {
      getDevices: vi.fn<() => Promise<WebHIDDeviceLike[]>>(async () => authorizedDevices),
      requestDevice: vi.fn<() => Promise<WebHIDDeviceLike[]>>(async () => requestedDevices),
      addEventListener: vi.fn<
        (type: string, fn: (ev: { device: WebHIDDeviceLike }) => void) => void
      >((type, fn) => {
        let set = hidListeners.get(type);
        if (!set) {
          set = new Set();
          hidListeners.set(type, set);
        }
        set.add(fn);
      }),
      removeEventListener: vi.fn<
        (type: string, fn: (ev: { device: WebHIDDeviceLike }) => void) => void
      >((type, fn) => {
        hidListeners.get(type)?.delete(fn);
      }),
    };
    vi.stubGlobal('navigator', { hid: mockHid, getGamepads: () => [] });
    vi.stubGlobal('window', {
      setInterval: globalThis.setInterval.bind(globalThis),
      clearInterval: globalThis.clearInterval.bind(globalThis),
    });

    const mgr = new DualSenseWebHidManager();
    const statuses: boolean[] = [];
    const unsubStatus = mgr.onStatusChange((s) => statuses.push(s.connected));

    // Auto-reconnect on Bluetooth DualSense with legacy firmware (< 0x0221 -> V1 rumble fallback)
    const bt = makeFakeHidDevice({ transport: 'bluetooth', fwVersion: 0x0190 });
    authorizedDevices = [bt.device];
    expect(await mgr.initAutoReconnect()).toBe(true);
    expect(mgr.isConnected()).toBe(true);
    expect(mgr.getStatus().transport).toBe('bluetooth');
    expect(bt.receiveFeatureReportMock).toHaveBeenCalledWith(0x05);
    expect(bt.receiveFeatureReportMock).toHaveBeenCalledWith(0x20);
    expect(bt.sentReports[0].reportId).toBe(DUALSENSE_BT_OUTPUT_REPORT_ID);
    expect(bt.sentReports[0].data[2] & DS5_FLAG0_COMPATIBLE_VIBRATION).toBe(
      DS5_FLAG0_COMPATIBLE_VIBRATION,
    );

    // Touchpad click rising edge over BT report 0x31 byte 10 & USB report 0x01 byte 9
    let tpClicks = 0;
    const unsubTp = mgr.onTouchpadClick(() => tpClicks++);
    const btIn = new Uint8Array(12);
    btIn[10] = 0x02;
    bt.emitInputReport(0x31, btIn);
    bt.emitInputReport(0x31, btIn);
    expect(tpClicks).toBe(1);
    expect(mgr.isTouchpadPressed()).toBe(true);
    btIn[10] = 0x00;
    bt.emitInputReport(0x31, btIn);
    expect(mgr.isTouchpadPressed()).toBe(false);
    const usbIn = new Uint8Array(12);
    usbIn[9] = 0x02;
    bt.emitInputReport(0x01, usbIn);
    expect(tpClicks).toBe(2);
    bt.emitInputReport(0x99, new Uint8Array(2));
    unsubTp();

    // Play all 6 demo cues (including interrupting an active demo cue and stopping via releaseAll)
    const cues: DualSenseDemoCue[] = ['curbs', 'gravel', 'shift', 'boost', 'impact', 'grip-drop'];
    mgr.playDemoCue('curbs', 0.8, 0.9);
    mgr.playDemoCue('gravel', 0.8, 0.9); // clears prior timer cleanly
    await mgr.releaseAll(); // clears active demo timer cleanly
    for (const cue of cues) {
      mgr.playDemoCue(cue, 0.8, 0.9);
      await vi.advanceTimersByTimeAsync(950);
    }

    // Body rumble pulse + updateFromCar cadence gating, dedup & highPriority bypass
    const countBefore = bt.sentReports.length;
    mgr.pulseBodyRumble(0.7, 0.4, 80);
    expect(bt.sentReports.length).toBe(countBefore + 1);
    const car = makeCarState({ speed: 60, rpm: 7000 });
    const now = performance.now();
    mgr.updateFromCar(car, makeSettings(), now + 5, false, {}, { strong: 0.4, weak: 0.3 });
    mgr.updateFromCar(
      car,
      makeSettings(),
      now + 20,
      false,
      {},
      { strong: 0.5, weak: 0.3, highPriority: true },
    );
    expect(bt.sentReports.length).toBeGreaterThan(countBefore + 1);
    await vi.advanceTimersByTimeAsync(120);

    // Disconnect event clears device cleanly
    for (const fn of hidListeners.get('disconnect') ?? []) fn({ device: bt.device });
    expect(mgr.isConnected()).toBe(false);

    // Hot-plug connect event attaches supported USB device automatically
    const hotplug = makeFakeHidDevice({ transport: 'usb', productId: DUALSENSE_PRODUCT_ID });
    for (const fn of hidListeners.get('connect') ?? []) fn({ device: hotplug.device });
    await vi.advanceTimersByTimeAsync(10);
    expect(mgr.isConnected()).toBe(true);
    for (const fn of hidListeners.get('disconnect') ?? []) fn({ device: hotplug.device });
    expect(mgr.isConnected()).toBe(false);

    // Open failure records lastError and returns disconnected status
    const broken = makeFakeHidDevice({ openFail: true });
    requestedDevices = [broken.device];
    const failStatus = await mgr.requestConnect();
    expect(failStatus.connected).toBe(false);
    expect(failStatus.lastError).toMatch(/Device busy/i);

    // Send failure while still opened records lastError; while closed drops device
    const flaky = makeFakeHidDevice({ sendFail: true, closeOnSendFail: false });
    requestedDevices = [flaky.device];
    await mgr.requestConnect();
    expect(mgr.getStatus().lastError).toMatch(/HID transfer failed/i);
    for (const fn of hidListeners.get('disconnect') ?? []) fn({ device: flaky.device });

    const dropping = makeFakeHidDevice({ sendFail: true, closeOnSendFail: true });
    requestedDevices = [dropping.device];
    await mgr.requestConnect();
    expect(mgr.isConnected()).toBe(false);

    // requestConnect: user cancels (empty list)
    requestedDevices = [];
    expect((await mgr.requestConnect()).connected).toBe(false);

    // requestConnect: USB DualSense Edge skips 0x20 firmware query & runs pulseTestEffect
    const edge = makeFakeHidDevice({ transport: 'usb', productId: DUALSENSE_EDGE_PRODUCT_ID });
    requestedDevices = [edge.device];
    const edgeStatus = await mgr.requestConnect(0.8, 0.9);
    expect(edgeStatus.connected).toBe(true);
    expect(edgeStatus.transport).toBe('usb');
    expect(edge.receiveFeatureReportMock).not.toHaveBeenCalledWith(0x20);
    // While testUntilMs is active, updateFromCar defers to test effect
    mgr.updateFromCar(car, makeSettings(), performance.now() + 10, false);
    await vi.advanceTimersByTimeAsync(520);

    await mgr.releaseTriggers();
    await mgr.destroy();
    expect(mgr.isConnected()).toBe(false);
    expect(edge.closeMock).toHaveBeenCalledTimes(1);
    expect(statuses.length).toBeGreaterThan(0);
    unsubStatus();
  });
});

// ==================== 3. src/input/gamepadNav.ts ====================

describe('src/input/gamepadNav — findSpatialCandidate & GamepadUiNavigator', () => {
  it('selects exact 2D grid neighbors, honors alignment & overlap priority, and returns null at boundaries', () => {
    const grid: HTMLElement[][] = [];
    for (let r = 0; r < 3; r++) {
      const row: HTMLElement[] = [];
      for (let c = 0; c < 3; c++) {
        row.push(makeRectElement(c * 120, r * 60, 100, 40, `r${r}c${c}`));
      }
      grid.push(row);
    }
    const all = grid.flat();
    const center = grid[1][1];

    expect(findSpatialCandidate(center, all, 'right')).toBe(grid[1][2]);
    expect(findSpatialCandidate(center, all, 'left')).toBe(grid[1][0]);
    expect(findSpatialCandidate(center, all, 'down')).toBe(grid[2][1]);
    expect(findSpatialCandidate(center, all, 'up')).toBe(grid[0][1]);

    // Grid boundaries return null (no wrapping)
    expect(findSpatialCandidate(grid[0][0], all, 'up')).toBeNull();
    expect(findSpatialCandidate(grid[0][0], all, 'left')).toBeNull();
    expect(findSpatialCandidate(grid[2][2], all, 'down')).toBeNull();
    expect(findSpatialCandidate(grid[2][2], all, 'right')).toBeNull();
    expect(findSpatialCandidate(center, [center], 'right')).toBeNull();
    expect(findSpatialCandidate(center, [], 'down')).toBeNull();

    // Perpendicular overlap candidate beats closer diagonal non-overlapping candidate
    const origin = makeRectElement(0, 100, 100, 40, 'origin');
    const closeDiagonal = makeRectElement(110, 150, 100, 40, 'diag');
    const fartherAligned = makeRectElement(220, 100, 100, 40, 'aligned');
    expect(findSpatialCandidate(origin, [origin, closeDiagonal, fartherAligned], 'right')).toBe(
      fartherAligned,
    );

    // Tie-break within 4px primary gap prefers smaller perpendicular center offset
    const offsetAligned = makeRectElement(140, 118, 100, 40, 'offset');
    const deadCenterAligned = makeRectElement(143, 100, 100, 40, 'deadCenter');
    expect(findSpatialCandidate(origin, [origin, offsetAligned, deadCenterAligned], 'right')).toBe(
      deadCenterAligned,
    );

    // Fallback when NO overlapping candidate exists uses weighted gap + 2.4 * perp
    const diagSmallPerp = makeRectElement(150, 150, 80, 40, 'smallPerp');
    const diagLargePerp = makeRectElement(105, 220, 80, 40, 'largePerp');
    expect(findSpatialCandidate(origin, [origin, diagLargePerp, diagSmallPerp], 'right')).toBe(
      diagSmallPerp,
    );

    // Slight edge overlap within tol=6px is accepted (gap=0); deeper overlap (>6px) is excluded
    const slightOverlap = makeRectElement(95, 100, 80, 40, 'slight');
    const deepOverlap = makeRectElement(90, 100, 80, 40, 'deep');
    expect(findSpatialCandidate(origin, [origin, deepOverlap, slightOverlap], 'right')).toBe(
      slightOverlap,
    );
    expect(findSpatialCandidate(origin, [origin, deepOverlap], 'right')).toBeNull();
  });

  it('drives GamepadUiNavigator polling for D-pad/stick move, auto-repeat, popover hints, controls, tabs & scope switches', () => {
    class FakeClassList {
      private set = new Set<string>();
      add(...cls: string[]) {
        for (const c of cls) this.set.add(c);
      }
      remove(...cls: string[]) {
        for (const c of cls) this.set.delete(c);
      }
      toggle(c: string, force?: boolean) {
        if (force === undefined) {
          if (this.set.has(c)) this.set.delete(c);
          else this.set.add(c);
        } else if (force) {
          this.set.add(c);
        } else {
          this.set.delete(c);
        }
      }
      contains(c: string) {
        return this.set.has(c);
      }
    }

    let activeElement: FakeEl | null = null;
    const setActiveElement = (el: FakeEl | null) => {
      activeElement = el;
    };

    class FakeEl {
      id = '';
      isConnected = true;
      popover = '';
      popoverOpen = false;
      visible = true;
      classList = new FakeClassList();
      attrs = new Map<string, string>();
      innerHTML = '';
      clicked = 0;
      scrolled = 0;
      rect: {
        left: number;
        top: number;
        right: number;
        bottom: number;
        width: number;
        height: number;
        x: number;
        y: number;
        toJSON: () => Record<string, never>;
      };
      children: FakeEl[] = [];
      constructor(id: string, left = 0, top = 0, w = 100, h = 40) {
        this.id = id;
        this.rect = {
          left,
          top,
          right: left + w,
          bottom: top + h,
          width: w,
          height: h,
          x: left,
          y: top,
          toJSON: () => ({}),
        };
      }
      set className(v: string) {
        this.classList = new FakeClassList();
        for (const c of v.split(/\s+/).filter(Boolean)) this.classList.add(c);
      }
      setAttribute(k: string, v: string) {
        this.attrs.set(k, v);
      }
      getAttribute(k: string) {
        return this.attrs.get(k) ?? null;
      }
      hasAttribute(k: string) {
        return this.attrs.has(k);
      }
      getAttributeNames() {
        return Array.from(this.attrs.keys());
      }
      checkVisibility() {
        return this.visible;
      }
      matches(sel: string) {
        return sel === ':popover-open' && this.popoverOpen;
      }
      showPopover() {
        this.popoverOpen = true;
      }
      hidePopover() {
        this.popoverOpen = false;
      }
      closest(sel: string) {
        if (sel === '.hidden' && this.classList.contains('hidden')) return this;
        return null;
      }
      getBoundingClientRect() {
        return this.rect;
      }
      contains(el: FakeEl | null) {
        return el === this || this.children.includes(el as FakeEl);
      }
      querySelector(sel: string): FakeEl | null {
        if (sel.startsWith('#')) {
          const targetId = sel.slice(1);
          return this.children.find((c) => c.id === targetId) ?? null;
        }
        if (sel.includes('[autofocus]'))
          return this.children.find((c) => c.hasAttribute('autofocus')) ?? null;
        if (sel.includes('.is-selected'))
          return this.children.find((c) => c.classList.contains('is-selected')) ?? null;
        if (sel.includes('.btn-primary'))
          return this.children.find((c) => c.classList.contains('btn-primary')) ?? null;
        if (sel === 'button, a') return this.children[0] ?? null;
        return null;
      }
      querySelectorAll(sel: string): FakeEl[] {
        if (sel.includes('.mode-tabs'))
          return this.children.filter((c) => c.classList.contains('mode-tab'));
        if (sel.includes('button:not(:disabled)')) return this.children;
        return [];
      }
      focus() {
        setActiveElement(this);
      }
      scrollIntoView() {}
      scrollBy() {
        this.scrolled++;
      }
      click() {
        this.clicked++;
      }
      dispatchEvent() {
        return true;
      }
      remove() {}
      appendChild(child: FakeEl) {
        this.children.push(child);
        return child;
      }
    }
    // Expose `popover` on prototype so `'popover' in HTMLElement.prototype` branch executes
    Object.defineProperty(FakeEl.prototype, 'popover', {
      value: 'manual',
      writable: true,
      configurable: true,
    });

    class FakeInput extends FakeEl {
      type: string;
      value: string;
      min = '0';
      max = '100';
      step = '10';
      checked = false;
      selected = false;
      constructor(id: string, type: string, value = '50', left = 0, top = 0) {
        super(id, left, top);
        this.type = type;
        this.value = value;
      }
      select() {
        this.selected = true;
      }
    }

    class FakeSelect extends FakeEl {
      options: Array<{ disabled: boolean; value: string }>;
      selectedIndex = 0;
      constructor(
        id: string,
        options: Array<{ disabled: boolean; value?: string }>,
        left = 0,
        top = 0,
      ) {
        super(id, left, top);
        this.options = options.map((o, i) => ({
          disabled: o.disabled,
          value: o.value ?? String(i),
        }));
      }
      get value(): string {
        return this.options[this.selectedIndex]?.value ?? '';
      }
      set value(v: string) {
        const idx = this.options.findIndex((o) => o.value === v);
        if (idx >= 0) this.selectedIndex = idx;
      }
    }

    const winListeners = new Map<string, Set<(e: { clientX: number; clientY: number }) => void>>();
    const body = new FakeEl('body');

    vi.stubGlobal('HTMLElement', FakeEl);
    vi.stubGlobal('HTMLInputElement', FakeInput);
    vi.stubGlobal('HTMLSelectElement', FakeSelect);
    vi.stubGlobal('window', {
      addEventListener: (type: string, fn: (e: { clientX: number; clientY: number }) => void) => {
        let s = winListeners.get(type);
        if (!s) {
          s = new Set();
          winListeners.set(type, s);
        }
        s.add(fn);
      },
      removeEventListener: (
        type: string,
        fn: (e: { clientX: number; clientY: number }) => void,
      ) => {
        winListeners.get(type)?.delete(fn);
      },
    });
    vi.stubGlobal('document', {
      body,
      get activeElement() {
        return activeElement;
      },
      getElementById: () => null,
      createElement: () => new FakeEl('hint'),
    });

    const scopeA = new FakeEl('pause-dialog');
    const btnPrimary = new FakeEl('start-btn', 0, 0, 100, 40);
    btnPrimary.classList.add('btn-primary');
    const hiddenEl = new FakeEl('hidden-btn', 0, 30, 100, 40);
    hiddenEl.classList.add('hidden');
    const rangeSlider = new FakeInput('vol', 'range', '50', 0, 60);
    const selectEl = new FakeSelect(
      'diff',
      [{ disabled: false }, { disabled: true }, { disabled: false }],
      0,
      120,
    );
    const checkEl = new FakeInput('chk', 'checkbox', 'on', 0, 180);
    const textEl = new FakeInput('tag', 'text', 'MIKE', 0, 240);
    const tab1 = new FakeEl('t1', 200, 0);
    tab1.classList.add('mode-tab', 'active');
    const tab2 = new FakeEl('t2', 320, 0);
    tab2.classList.add('mode-tab');
    scopeA.children.push(btnPrimary, hiddenEl, rangeSlider, selectEl, checkEl, textEl, tab1, tab2);

    const scopeB = new FakeEl('settings-dialog');
    const btnB = new FakeEl('ok-btn', 0, 0, 100, 40);
    btnB.setAttribute('autofocus', 'true');
    scopeB.children.push(btnB);

    let activeScope: FakeEl | null = scopeA;
    let currentPad: Gamepad | null = makeMockGamepad();
    vi.stubGlobal('navigator', { getGamepads: () => [currentPad] });

    const onBack = vi.fn<() => void>();
    const onPauseToggle = vi.fn<() => void>();
    const feedback: string[] = [];
    const nav = new GamepadUiNavigator({
      getActiveScope: () => activeScope as unknown as HTMLElement | null,
      getBindings: () => createDefaultBindings(),
      onBack,
      onPauseToggle,
      onFeedback: (k) => feedback.push(k),
    });

    // D-pad down moves from btnPrimary -> rangeSlider (skipping hiddenEl!)
    currentPad = makeMockGamepad({ buttons: { 13: { pressed: true } } });
    nav.poll(100);
    expect(activeElement).toBe(rangeSlider);

    // Holding down past REPEAT_INITIAL_MS (360ms) auto-repeats -> selectEl
    nav.poll(470);
    expect(activeElement).toBe(selectEl);

    // D-Pad Right on <select> WITHOUT Edit Mode moves focus cleanly WITHOUT mutating value!
    currentPad = makeMockGamepad({ buttons: { 15: { pressed: true } } });
    nav.poll(500);
    expect(selectEl.selectedIndex).toBe(0);
    expect(activeElement).toBe(tab1);
    selectEl.focus();
    // Enter Edit Mode with Cross, adjust skipping disabled option (0 -> 2), then Cross commits & exits!
    currentPad = makeMockGamepad({ buttons: { 0: { pressed: true } } });
    nav.poll(505);
    expect(nav.isEditingControl()).toBe(true);
    currentPad = makeMockGamepad({ buttons: { 15: { pressed: true } } });
    nav.poll(510);
    expect(selectEl.selectedIndex).toBe(2);
    currentPad = makeMockGamepad({ buttons: { 0: { pressed: true } } });
    nav.poll(515);
    expect(nav.isEditingControl()).toBe(false);
    expect(selectEl.selectedIndex).toBe(2);

    // Stick down moves to checkbox, Cross toggles it
    currentPad = makeMockGamepad({ axes: [0, 0.9, 0, 0] });
    nav.poll(520);
    expect(activeElement).toBe(checkEl);
    currentPad = makeMockGamepad();
    nav.poll(530);
    currentPad = makeMockGamepad({ buttons: { 0: { pressed: true } } });
    nav.poll(540);
    expect(checkEl.checked).toBe(true);

    // Stick down to text input -> Cross selects text; pushing down at bottom scrolls scope!
    currentPad = makeMockGamepad({ axes: [0, 0.9, 0, 0] });
    nav.poll(550);
    expect(activeElement).toBe(textEl);
    currentPad = makeMockGamepad();
    nav.poll(555);
    currentPad = makeMockGamepad({ buttons: { 0: { pressed: true } } });
    nav.poll(560);
    expect(textEl.selected).toBe(true);
    currentPad = makeMockGamepad({ buttons: { 13: { pressed: true } } });
    nav.poll(570);
    expect(scopeA.scrolled).toBe(1);

    // Range slider Edit Mode: Cross locks Edit Mode, Right adjusts 50 -> 60, Circle reverts to 50 without calling onBack!
    rangeSlider.focus();
    currentPad = makeMockGamepad();
    nav.poll(575);
    currentPad = makeMockGamepad({ buttons: { 0: { pressed: true } } });
    nav.poll(580);
    expect(nav.isEditingControl()).toBe(true);
    currentPad = makeMockGamepad({ buttons: { 15: { pressed: true } } });
    nav.poll(585);
    expect(rangeSlider.value).toBe('60');
    currentPad = makeMockGamepad({ buttons: { 1: { pressed: true } } });
    nav.poll(590);
    expect(nav.isEditingControl()).toBe(false);
    expect(rangeSlider.value).toBe('50');
    expect(onBack).toHaveBeenCalledTimes(0);

    currentPad = makeMockGamepad({ buttons: { 12: { pressed: true } } });
    nav.poll(600);
    expect(activeElement).toBe(btnPrimary);
    currentPad = makeMockGamepad();
    nav.poll(605);
    currentPad = makeMockGamepad({ buttons: { 0: { pressed: true } } });
    nav.poll(610);
    expect(btnPrimary.clicked).toBe(1);

    // Stick horizontal (right -> tab1, wait past 190ms snap-back guard, left -> btnPrimary) & D-pad left
    currentPad = makeMockGamepad();
    nav.poll(615);
    currentPad = makeMockGamepad({ axes: [0.9, 0, 0, 0] });
    nav.poll(620);
    expect(activeElement).toBe(tab1);
    currentPad = makeMockGamepad();
    nav.poll(625);
    currentPad = makeMockGamepad({ axes: [-0.9, 0, 0, 0] });
    nav.poll(840);
    expect(activeElement).toBe(btnPrimary);
    currentPad = makeMockGamepad();
    nav.poll(845);
    currentPad = makeMockGamepad({ buttons: { 14: { pressed: true } } });
    nav.poll(850);

    // R1 cycles tabs forward (tab1 -> tab2), L1 cycles tabs backward (tab2 -> tab1)
    currentPad = makeMockGamepad({ buttons: { 5: { pressed: true } } });
    nav.poll(860);
    expect(tab2.clicked).toBe(1);
    tab1.classList.remove('active');
    tab2.classList.add('active');
    currentPad = makeMockGamepad({ buttons: { 4: { pressed: true } } });
    nav.poll(870);
    expect(tab1.clicked).toBe(1);

    // Circle -> onBack; Options -> onPauseToggle (with 220ms debounce)
    currentPad = makeMockGamepad({ buttons: { 1: { pressed: true } } });
    nav.poll(880);
    expect(onBack).toHaveBeenCalledTimes(1);
    currentPad = makeMockGamepad({ buttons: { 9: { pressed: true } } });
    nav.poll(890);
    expect(onPauseToggle).toHaveBeenCalledTimes(1);
    currentPad = makeMockGamepad();
    nav.poll(900);
    currentPad = makeMockGamepad({ buttons: { 9: { pressed: true } } });
    nav.poll(950);
    expect(onPauseToggle).toHaveBeenCalledTimes(1);

    // Scope switch while active snaps focus & promotes hint bar above new dialog (with Nintendo & Xbox hint labels)
    activeScope = scopeB;
    currentPad = makeMockGamepad({ id: 'Nintendo Switch Pro Controller' });
    nav.poll(1200);
    expect(activeElement).toBe(btnB);
    currentPad = makeMockGamepad({ id: 'Xbox 360 Controller' });
    nav.poll(1250);

    // Pointer jitter (<28px) keeps gamepad nav active; real mouse move (>28px) deactivates cleanly
    for (const fn of winListeners.get('pointermove') ?? []) fn({ clientX: 100, clientY: 100 });
    for (const fn of winListeners.get('pointermove') ?? []) fn({ clientX: 105, clientY: 104 });
    expect(body.classList.contains('gamepad-nav-active')).toBe(true);
    for (const fn of winListeners.get('pointermove') ?? []) fn({ clientX: 150, clientY: 100 });
    expect(body.classList.contains('gamepad-nav-active')).toBe(false);

    // Null scope (racing live) keeps edge state synced and hides hint bar
    activeScope = null;
    nav.poll(1300);
    currentPad = null;
    nav.syncSnapshot();
    nav.poll(1350);

    nav.setSuspended(true);
    nav.poll(1400);
    nav.setSuspended(false);

    nav.destroy();
    expect(feedback.length).toBeGreaterThan(0);
  });
});

// ==================== 4. src/input/haptics.ts ====================

describe('src/input/haptics — computeCarHaptics pure evaluator & GamepadHapticsEngine', () => {
  const fullSettings = { hapticsEnabled: true, hapticsIntensity: 1.0 };

  it('stays strictly silent when idle, cruising on flat asphalt, paused, disabled, or intensity=0', () => {
    const mem = createHapticSlotMemory();
    const idleCar = makeCarState({ speed: 0, gear: 1 });
    expect(computeCarHaptics(idleCar, mem, fullSettings, 1000, false)).toEqual({
      strong: 0,
      weak: 0,
      leftTrigger: 0,
      rightTrigger: 0,
      highPriority: false,
    });

    mem.lastGear = 4;
    const cruiseCar = makeCarState({ speed: 70, gear: 4, rpm: 6000, activeSurface: 'asphalt' });
    expect(computeCarHaptics(cruiseCar, mem, fullSettings, 1100, false)).toEqual({
      strong: 0,
      weak: 0,
      leftTrigger: 0,
      rightTrigger: 0,
      highPriority: false,
    });

    const crashCar = makeCarState({ speed: 60, gear: 4, collisionImpulse: 1.0 });
    expect(
      computeCarHaptics(crashCar, createHapticSlotMemory(), fullSettings, 1200, true).strong,
    ).toBe(0);
    expect(
      computeCarHaptics(
        crashCar,
        createHapticSlotMemory(),
        { hapticsEnabled: false, hapticsIntensity: 1 },
        1200,
        false,
      ).strong,
    ).toBe(0);
    expect(
      computeCarHaptics(
        crashCar,
        createHapticSlotMemory(),
        { hapticsEnabled: true, hapticsIntensity: 0 },
        1200,
        false,
      ).strong,
    ).toBe(0);
  });

  it('evaluates surface micro-textures (gravel, ice, off-track) and directional phase-locked rumble curbs', () => {
    const gravel = computeCarHaptics(
      makeCarState({ speed: 55, gear: 3, activeSurface: 'gravel', s: 12.3 }),
      { ...createHapticSlotMemory(), lastGear: 3 },
      fullSettings,
      1000,
      false,
    );
    expect(gravel.strong).toBeGreaterThan(0.1);
    expect(gravel.weak).toBeGreaterThan(0.15);

    const iceSilent = computeCarHaptics(
      makeCarState({ speed: 55, gear: 3, activeSurface: 'ice', tireSlip: 0.05, latG: 0.1 }),
      { ...createHapticSlotMemory(), lastGear: 3 },
      fullSettings,
      1000,
      false,
    );
    expect(iceSilent.weak).toBe(0);
    const iceSkid = computeCarHaptics(
      makeCarState({ speed: 55, gear: 3, activeSurface: 'ice', tireSlip: 0.25, latG: 0.8 }),
      { ...createHapticSlotMemory(), lastGear: 3 },
      fullSettings,
      1000,
      false,
    );
    expect(iceSkid.weak).toBeGreaterThan(0.1);
    expect(iceSkid.strong).toBeGreaterThan(0.08);

    const offTrack = computeCarHaptics(
      makeCarState({ speed: 40, gear: 2, offTrack: true, s: 5.0 }),
      { ...createHapticSlotMemory(), lastGear: 2 },
      fullSettings,
      1000,
      false,
    );
    expect(offTrack.strong).toBeGreaterThan(0.2);
    expect(offTrack.weak).toBeGreaterThan(0.18);

    const leftCurb = computeCarHaptics(
      makeCarState({ speed: 50, gear: 3, onCurb: true, s: 1.375, d: -6 }),
      { ...createHapticSlotMemory(), lastGear: 3 },
      fullSettings,
      1000,
      false,
    );
    const centerCurb = computeCarHaptics(
      makeCarState({ speed: 50, gear: 3, onCurb: true, s: 1.375, d: 0 }),
      { ...createHapticSlotMemory(), lastGear: 3 },
      fullSettings,
      1000,
      false,
    );
    const rightCurb = computeCarHaptics(
      makeCarState({ speed: 50, gear: 3, onCurb: true, s: 1.375, d: 6 }),
      { ...createHapticSlotMemory(), lastGear: 3 },
      fullSettings,
      1000,
      false,
    );
    const troughCurb = computeCarHaptics(
      makeCarState({ speed: 50, gear: 3, onCurb: true, s: 4.125, d: 6 }),
      { ...createHapticSlotMemory(), lastGear: 3 },
      fullSettings,
      1000,
      false,
    );
    expect(leftCurb.highPriority).toBe(true);
    expect(leftCurb.strong).toBeGreaterThan(leftCurb.weak);
    expect(centerCurb.strong).toBeGreaterThan(centerCurb.weak);
    expect(rightCurb.weak).toBeGreaterThan(rightCurb.strong);
    expect(troughCurb.strong).toBe(0);
    expect(troughCurb.weak).toBe(0);
  });

  it('produces 2-stage upshift clunk, downshift blip, airborne silence, landing shock, banked load & lap pulse', () => {
    const shiftMem = createHapticSlotMemory();
    shiftMem.lastGear = 2;
    // Low-speed shift (<= 14 m/s) suppressed
    expect(
      computeCarHaptics(makeCarState({ speed: 10, gear: 3 }), shiftMem, fullSettings, 900, false)
        .strong,
    ).toBe(0);
    shiftMem.lastGear = 2;

    const upCar = makeCarState({ speed: 50, gear: 3 });
    const strike = computeCarHaptics(upCar, shiftMem, fullSettings, 1000, false);
    const gap = computeCarHaptics(upCar, shiftMem, fullSettings, 1034, false);
    const settle = computeCarHaptics(upCar, shiftMem, fullSettings, 1055, false);
    const ended = computeCarHaptics(upCar, shiftMem, fullSettings, 1100, false);
    expect(strike.highPriority).toBe(true);
    expect(strike.strong).toBeGreaterThan(0.5);
    expect(gap.strong).toBeLessThan(strike.strong * 0.5);
    expect(settle.strong).toBeGreaterThan(gap.strong);
    expect(ended.strong).toBe(0);

    const downCar = makeCarState({ speed: 50, gear: 2 });
    const down = computeCarHaptics(downCar, shiftMem, fullSettings, 1200, false);
    expect(down.highPriority).toBe(true);
    expect(down.weak).toBeGreaterThan(down.strong);

    const airMem = { ...createHapticSlotMemory(), lastGear: 4 };
    const airborneCar = makeCarState({
      speed: 70,
      gear: 4,
      yOffset: 1.1,
      activeSurface: 'gravel',
      onCurb: true,
      offTrack: true,
      isDrifting: true,
      braking: true,
      spinFactor: 0.7,
      s: 1.375,
    });
    const inAir = computeCarHaptics(airborneCar, airMem, fullSettings, 2000, false);
    expect(inAir.strong).toBe(0);
    expect(inAir.weak).toBe(0);

    const landedCar = makeCarState({ speed: 70, gear: 4, yOffset: 0.0 });
    const touchDown = computeCarHaptics(landedCar, airMem, fullSettings, 2050, false);
    const rebound = computeCarHaptics(landedCar, airMem, fullSettings, 2100, false);
    expect(touchDown.highPriority).toBe(true);
    expect(touchDown.strong).toBeGreaterThan(0.8);
    expect(rebound.strong).toBeGreaterThan(0);
    expect(rebound.strong).toBeLessThan(touchDown.strong);

    const banked = computeCarHaptics(
      makeCarState({ speed: 60, gear: 4, normalLoad: 1.7 }),
      { ...createHapticSlotMemory(), lastGear: 4 },
      fullSettings,
      3000,
      false,
    );
    expect(banked.strong).toBeGreaterThan(0.25);

    const lapMem = { ...createHapticSlotMemory(), lastGear: 4, lastLap: 0 };
    expect(
      computeCarHaptics(
        makeCarState({ speed: 60, gear: 4, lap: 1 }),
        lapMem,
        fullSettings,
        4000,
        false,
      ).weak,
    ).toBe(0);
    const lap2 = computeCarHaptics(
      makeCarState({ speed: 60, gear: 4, lap: 2 }),
      lapMem,
      fullSettings,
      4100,
      false,
    );
    expect(lap2.highPriority).toBe(true);
    expect(lap2.weak).toBeCloseTo(0.26, 3);
    expect(lap2.strong).toBeCloseTo(0.16, 3);
  });

  it('evaluates slip, drift, boost pad vs drift boost, stunts, hazards, ABS, slipstream, redline, spinout, walls, collisions & intensity scaling', () => {
    const drift = computeCarHaptics(
      makeCarState({ speed: 55, gear: 3, tireSlip: 0.8, isDrifting: true, slipAngle: 0.4 }),
      { ...createHapticSlotMemory(), lastGear: 3 },
      fullSettings,
      1000,
      false,
    );
    expect(drift.strong).toBeGreaterThan(0.35);
    expect(drift.weak).toBeGreaterThan(0.5);
    expect(drift.rightTrigger).toBeGreaterThan(0.3);

    const boostMem = { ...createHapticSlotMemory(), lastGear: 4 };
    const driftBoost = computeCarHaptics(
      makeCarState({ speed: 75, gear: 4, boostTimer: 0.6 }),
      boostMem,
      fullSettings,
      1000,
      false,
    );
    const padMem = { ...createHapticSlotMemory(), lastGear: 4 };
    const padBoost = computeCarHaptics(
      makeCarState({ speed: 75, gear: 4, padBoostTimer: 1.0 }),
      padMem,
      fullSettings,
      1000,
      false,
    );
    const padBoostDecay = computeCarHaptics(
      makeCarState({ speed: 75, gear: 4, padBoostTimer: 0.8 }),
      padMem,
      fullSettings,
      1080,
      false,
    );
    expect(driftBoost.highPriority).toBe(true);
    expect(padBoost.strong).toBeGreaterThan(driftBoost.strong);
    expect(padBoostDecay.strong).toBeLessThan(padBoost.strong);
    expect(padBoost.rightTrigger).toBeGreaterThanOrEqual(0.52);

    const smash = computeCarHaptics(
      makeCarState({ speed: 65, gear: 4, smashImpulse: 0.9 }),
      { ...createHapticSlotMemory(), lastGear: 4 },
      fullSettings,
      1000,
      false,
    );
    expect(smash.highPriority).toBe(true);
    expect(smash.weak).toBeGreaterThan(0.75);

    const ramp = computeCarHaptics(
      makeCarState({ speed: 65, gear: 4, rampImpulse: 0.8 }),
      { ...createHapticSlotMemory(), lastGear: 4 },
      fullSettings,
      1000,
      false,
    );
    expect(ramp.highPriority).toBe(true);
    expect(ramp.strong).toBeGreaterThan(0.5);

    const puddle = computeCarHaptics(
      makeCarState({ speed: 45, gear: 3, inPuddle: true }),
      { ...createHapticSlotMemory(), lastGear: 3 },
      fullSettings,
      1000,
      false,
    );
    expect(puddle.weak).toBeGreaterThan(0.25);
    expect(puddle.strong).toBeGreaterThan(0.15);

    const loop = computeCarHaptics(
      makeCarState({ speed: 70, gear: 4, onLoop: true }),
      { ...createHapticSlotMemory(), lastGear: 4 },
      fullSettings,
      1000,
      false,
    );
    expect(loop.strong).toBeCloseTo(0.34, 3);

    const crosswind = computeCarHaptics(
      makeCarState({ speed: 50, gear: 3, crosswindForce: -9.5 }),
      { ...createHapticSlotMemory(), lastGear: 3 },
      fullSettings,
      1000,
      false,
    );
    expect(crosswind.weak).toBeGreaterThan(0.1);

    const braking = computeCarHaptics(
      makeCarState({ speed: 60, gear: 3, braking: true, longG: -1.4 }),
      { ...createHapticSlotMemory(), lastGear: 3 },
      fullSettings,
      10,
      false,
    );
    expect(braking.leftTrigger).toBeGreaterThan(0.5);

    const draft = computeCarHaptics(
      makeCarState({ speed: 65, gear: 4, draftAmount: 0.9 }),
      { ...createHapticSlotMemory(), lastGear: 4 },
      fullSettings,
      28,
      false,
    );
    expect(draft.weak).toBeGreaterThan(0.2);
    expect(draft.strong).toBeGreaterThan(0.17);

    const redline = computeCarHaptics(
      makeCarState({ speed: 65, gear: 4, rpm: ALL_CARS[0].maxRpm, throttleVisual: 1.0 }),
      { ...createHapticSlotMemory(), lastGear: 4 },
      fullSettings,
      10,
      false,
    );
    expect(redline.weak).toBeGreaterThan(0.15);
    expect(redline.strong).toBeGreaterThan(redline.weak * 0.85);

    // Light/moderate tire slip (launch wheelspin & cornering) must engage both grips symmetrically — never right-only!
    const mildSlip = computeCarHaptics(
      makeCarState({ speed: 45, gear: 2, tireSlip: 0.38 }),
      { ...createHapticSlotMemory(), lastGear: 2 },
      fullSettings,
      1000,
      false,
    );
    expect(mildSlip.weak).toBeGreaterThan(0.15);
    expect(mildSlip.strong).toBeGreaterThan(mildSlip.weak * 0.7);

    const spinout = computeCarHaptics(
      makeCarState({ speed: 45, gear: 3, spinFactor: 0.9 }),
      { ...createHapticSlotMemory(), lastGear: 3 },
      fullSettings,
      1000,
      false,
    );
    expect(spinout.highPriority).toBe(true);
    expect(spinout.strong).toBeGreaterThan(0.5);

    const rightWall = computeCarHaptics(
      makeCarState({ speed: 50, gear: 3, wallScraping: 0.8, d: 8 }),
      { ...createHapticSlotMemory(), lastGear: 3 },
      fullSettings,
      1000,
      false,
    );
    const leftWall = computeCarHaptics(
      makeCarState({ speed: 50, gear: 3, wallScraping: 0.8, d: -8 }),
      { ...createHapticSlotMemory(), lastGear: 3 },
      fullSettings,
      1000,
      false,
    );
    expect(rightWall.weak).toBeGreaterThan(leftWall.weak);
    expect(leftWall.strong).toBeGreaterThan(rightWall.strong);

    const hitMem = { ...createHapticSlotMemory(), lastGear: 4 };
    const slamFull = computeCarHaptics(
      makeCarState({ speed: 60, gear: 4, collisionImpulse: 0.78 }),
      hitMem,
      fullSettings,
      2000,
      false,
    );
    const crunchTail = computeCarHaptics(
      makeCarState({ speed: 60, gear: 4, collisionImpulse: 0 }),
      hitMem,
      fullSettings,
      2060,
      false,
    );
    const afterEnd = computeCarHaptics(
      makeCarState({ speed: 60, gear: 4, collisionImpulse: 0 }),
      hitMem,
      fullSettings,
      2110,
      false,
    );
    expect(slamFull.highPriority).toBe(true);
    expect(slamFull.strong).toBeGreaterThan(0.8);
    expect(crunchTail.strong).toBeGreaterThan(0);
    expect(crunchTail.strong).toBeLessThan(slamFull.strong);
    expect(afterEnd.strong).toBe(0);

    const fullLoop = computeCarHaptics(
      makeCarState({ speed: 70, gear: 4, onLoop: true }),
      { ...createHapticSlotMemory(), lastGear: 4 },
      { hapticsEnabled: true, hapticsIntensity: 1.0 },
      1000,
      false,
    );
    const halfLoop = computeCarHaptics(
      makeCarState({ speed: 70, gear: 4, onLoop: true }),
      { ...createHapticSlotMemory(), lastGear: 4 },
      { hapticsEnabled: true, hapticsIntensity: 0.5 },
      1000,
      false,
    );
    expect(halfLoop.strong).toBeCloseTo(fullLoop.strong * 0.5, 5);
    expect(halfLoop.weak).toBeCloseTo(fullLoop.weak * 0.5, 5);
  });

  it('orchestrates GamepadHapticsEngine across Gamepad API fallback and connected DualSense WebHID routing', async () => {
    vi.useFakeTimers();

    const xboxPlay = vi.fn<(type: string, params: Record<string, number | undefined>) => void>();
    const xboxReset = vi.fn<() => void>();
    const xboxActuator: MockActuator = {
      effects: ['dual-rumble', 'trigger-rumble'],
      playEffect: xboxPlay,
      reset: xboxReset,
    };
    const genericPlay = vi.fn<(type: string, params: Record<string, number | undefined>) => void>();
    const genericActuator: MockActuator = {
      playEffect: genericPlay,
    };

    const ds = makeFakeHidDevice({ transport: 'usb', productId: DUALSENSE_EDGE_PRODUCT_ID });
    const mockHid = {
      getDevices: vi.fn<() => Promise<WebHIDDeviceLike[]>>(async () => []),
      requestDevice: vi.fn<() => Promise<WebHIDDeviceLike[]>>(async () => [ds.device]),
      addEventListener: vi.fn<() => void>(),
      removeEventListener: vi.fn<() => void>(),
    };

    vi.stubGlobal('window', {
      setInterval: globalThis.setInterval.bind(globalThis),
      clearInterval: globalThis.clearInterval.bind(globalThis),
    });
    vi.stubGlobal('navigator', {
      hid: mockHid,
      getGamepads: () => [
        makeMockGamepad({ id: 'Xbox 360 Controller', vibrationActuator: xboxActuator }),
        makeMockGamepad({ id: 'Generic Pad', vibrationActuator: genericActuator }),
      ],
    });

    const engine = new GamepadHapticsEngine();
    engine.init();
    const statusChanges: boolean[] = [];
    const unsub = engine.onDualSenseStatusChange((s) => statusChanges.push(s.connected));
    expect(engine.getDualSenseStatus().connected).toBe(false);

    const settings = makeSettings({ hapticsEnabled: true, hapticsIntensity: 0.8 });
    const brakingCar = makeCarState({ speed: 60, gear: 1, braking: true, longG: -1.4 });
    const gravelCar = makeCarState({ speed: 50, gear: 1, activeSurface: 'gravel', s: 10 });

    // Standard Gamepad API path: trigger-rumble on P1, dual-rumble on P2
    engine.update([brakingCar, gravelCar], settings, 1000, false);
    expect(xboxPlay).toHaveBeenCalledWith(
      'trigger-rumble',
      expect.objectContaining({ leftTrigger: expect.any(Number) }),
    );
    expect(genericPlay).toHaveBeenCalledWith(
      'dual-rumble',
      expect.objectContaining({ strongMagnitude: expect.any(Number) }),
    );

    // Routine update within 33ms is throttled
    const callsAfterFirst = xboxPlay.mock.calls.length;
    engine.update([brakingCar, gravelCar], settings, 1015, false);
    expect(xboxPlay.mock.calls.length).toBe(callsAfterFirst);

    // Transition to silent stops actuator cleanly (reset on xbox, zero playEffect on generic)
    const silentCar = makeCarState({ speed: 0, gear: 1 });
    engine.update([silentCar, silentCar], settings, 1050, false);
    expect(xboxReset).toHaveBeenCalledTimes(1);
    expect(genericPlay).toHaveBeenLastCalledWith('dual-rumble', {
      startDelay: 0,
      duration: 1,
      strongMagnitude: 0,
      weakMagnitude: 0,
    });

    // Error fallback from trigger-rumble -> dual-rumble
    xboxPlay.mockImplementationOnce(() => {
      throw new Error('trigger-rumble rejected');
    });
    engine.update([brakingCar], settings, 1200, false);
    expect(xboxPlay).toHaveBeenLastCalledWith(
      'dual-rumble',
      expect.objectContaining({ strongMagnitude: expect.any(Number) }),
    );

    // UI ticks & demo cues fallback when DualSense WebHID is not connected
    engine.pulseUiTick('move', settings);
    engine.pulseUiTick('confirm', settings);
    engine.pulseUiTick('back', settings);
    engine.pulseUiTick('move', { hapticsEnabled: false, hapticsIntensity: 1 });
    engine.playDemoCue('curbs', settings);
    engine.playDemoCue('impact', { ...settings, hapticsEnabled: false });

    // Connect DualSense via engine -> P1 routes to WebHID (skipping Gamepad API slot 0) while P2 still uses Gamepad API
    const connectedStatus = await engine.connectDualSense(0.8, 0.9);
    expect(connectedStatus.connected).toBe(true);
    await vi.advanceTimersByTimeAsync(520);

    const xboxCallsBeforeDs = xboxPlay.mock.calls.length;
    const genericCallsBeforeDs = genericPlay.mock.calls.length;
    const dsReportsBefore = ds.sentReports.length;
    engine.update(
      [brakingCar, gravelCar],
      settings,
      performance.now() + 2000,
      false,
      'asphalt',
      'racing',
    );
    expect(xboxPlay.mock.calls.length).toBe(xboxCallsBeforeDs); // slot 0 skipped Gamepad API!
    expect(genericPlay.mock.calls.length).toBeGreaterThan(genericCallsBeforeDs); // slot 1 still driven!
    expect(ds.sentReports.length).toBeGreaterThan(dsReportsBefore);

    // DualSense demo cue, test trigger pulse, and pulseEvent(0) route to WebHID
    engine.testDualSenseTriggers(0.7, 0.8);
    engine.pulseEvent(0, 0.8, 0.5, 60, settings);
    engine.playDemoCue('boost', settings);
    await vi.advanceTimersByTimeAsync(950);

    engine.reset();
    unsub();
    expect(statusChanges.length).toBeGreaterThan(0);
  });
});

// ==================== 4. src/input/gamepadNav.ts ====================

function makeTestNavZone(cls: string): HTMLElement {
  return {
    classList: { contains: (c: string) => c === cls },
  } as unknown as HTMLElement;
}

function makeSnapbackFakeBtn(id: string, left: number, right: number) {
  return {
    id,
    classList: { contains: () => false, add: () => {}, remove: () => {} },
    hasAttribute: () => false,
    getAttribute: () => null,
    closest: () => null,
    querySelector: () => null,
    focus: vi.fn<() => void>(),
    scrollIntoView: vi.fn<() => void>(),
    getBoundingClientRect: () => ({
      left,
      top: 100,
      right,
      bottom: 140,
      width: right - left,
      height: 40,
      x: left,
      y: 100,
      toJSON: () => ({}),
    }),
  };
}

function StubElementCtor(): void {}

describe('src/input/gamepadNav — Card-aware spatial nav, Edit Mode & stick snap-back guard', () => {
  it('steps row-by-row inside cards without skipping sliders, hops cards cleanly, and contains horizontal bars', () => {
    const header = makeTestNavZone('menu-header');
    const modeTabs = makeTestNavZone('mode-tabs');
    const cardLeft = makeTestNavZone('lobby-card');
    const cardRight = makeTestNavZone('lobby-card');
    const footer = makeTestNavZone('p2p-footer-actions');

    const makeEl = (
      id: string,
      zone: HTMLElement,
      left: number,
      top: number,
      right: number,
      bottom: number,
      classes: string[] = [],
    ) =>
      ({
        id,
        classList: { contains: (c: string) => classes.includes(c) },
        closest: (sel: string) => {
          if (sel === '.mode-tabs') return zone === modeTabs ? modeTabs : null;
          return zone;
        },
        getBoundingClientRect: () => ({
          left,
          top,
          right,
          bottom,
          width: right - left,
          height: bottom - top,
          x: left,
          y: top,
          toJSON: () => ({}),
        }),
      }) as unknown as HTMLElement;

    const settingsBtn = makeEl('btn-settings', header, 1080, 20, 1200, 56);
    const activeTab = makeEl('tab-quick', modeTabs, 40, 80, 180, 114, ['active']);
    const champTab = makeEl('tab-champ', modeTabs, 190, 80, 340, 114);
    const resetBtn = makeEl('gp-reset', cardLeft, 250, 220, 377, 252);
    const sliderSens = makeEl('slider-sens', cardLeft, 476, 264, 616, 280);
    const toggleAim = makeEl('toggle-aim', cardLeft, 250, 318, 377, 350);
    const rightBtn = makeEl('btn-right-card', cardRight, 662, 220, 820, 252);
    const startBtn = makeEl('btn-start', footer, 235, 420, 400, 460);
    const leaveBtn = makeEl('btn-leave', footer, 412, 420, 540, 460);

    const all = [
      settingsBtn,
      activeTab,
      champTab,
      resetBtn,
      sliderSens,
      toggleAim,
      rightBtn,
      startBtn,
      leaveBtn,
    ];

    // Ergonomic DOWN from header lands cleanly on active mode tab
    expect(findSpatialCandidate(settingsBtn, all, 'down')).toBe(activeTab);

    // DOWN inside card hits narrow right-aligned slider without skipping it to toggleAim
    expect(findSpatialCandidate(resetBtn, all, 'down')).toBe(sliderSens);
    expect(findSpatialCandidate(sliderSens, all, 'down')).toBe(toggleAim);

    // RIGHT from card control hops across gutter to adjacent card
    expect(findSpatialCandidate(resetBtn, all, 'right')).toBe(rightBtn);

    // RIGHT inside horizontal footer/tab bar stays strictly contained (never flies diagonally into cards)
    expect(findSpatialCandidate(startBtn, all, 'right')).toBe(leaveBtn);
    expect(findSpatialCandidate(leaveBtn, all, 'right')).toBeNull();
    expect(findSpatialCandidate(activeTab, all, 'right')).toBe(champTab);
    expect(findSpatialCandidate(champTab, all, 'right')).toBeNull();
  });

  it('suppresses Left-Stick mechanical spring snap-back within 190ms while keeping D-Pad immediate', () => {
    let activePad: Gamepad | null = null;
    const bodyClasses = new Set<string>();
    const moveFeedbacks: string[] = [];

    const btnLeft = makeSnapbackFakeBtn('btn-left', 100, 220);
    const btnRight = makeSnapbackFakeBtn('btn-right', 260, 380);
    let currentFocus: unknown = btnLeft;
    btnLeft.focus.mockImplementation(() => {
      currentFocus = btnLeft;
    });
    btnRight.focus.mockImplementation(() => {
      currentFocus = btnRight;
    });

    const scope = {
      id: 'test-scope',
      contains: (el: unknown) => el === btnLeft || el === btnRight,
      querySelector: () => btnLeft,
      querySelectorAll: () => [btnLeft, btnRight],
      scrollBy: vi.fn<() => void>(),
    } as unknown as HTMLElement;

    vi.stubGlobal('window', {
      addEventListener: vi.fn<() => void>(),
      removeEventListener: vi.fn<() => void>(),
    });
    vi.stubGlobal('document', {
      get activeElement() {
        return currentFocus;
      },
      getElementById: () => null,
      createElement: () => ({
        id: '',
        className: '',
        innerHTML: '',
        classList: { add: vi.fn<() => void>(), remove: vi.fn<() => void>() },
        setAttribute: vi.fn<() => void>(),
        remove: vi.fn<() => void>(),
        matches: () => false,
      }),
      body: {
        appendChild: vi.fn<() => void>(),
        classList: {
          toggle: (cls: string, force?: boolean) => {
            if (force) bodyClasses.add(cls);
            else bodyClasses.delete(cls);
          },
          add: (cls: string) => bodyClasses.add(cls),
          remove: (...clss: string[]) => {
            for (const c of clss) bodyClasses.delete(c);
          },
        },
      },
    });
    vi.stubGlobal('HTMLElement', StubElementCtor);
    vi.stubGlobal('HTMLSelectElement', StubElementCtor);
    vi.stubGlobal('HTMLInputElement', StubElementCtor);
    vi.stubGlobal('navigator', {
      getGamepads: () => (activePad ? [activePad] : []),
    });

    const nav = new GamepadUiNavigator({
      getActiveScope: () => scope,
      getBindings: () => createDefaultBindings(),
      onBack: vi.fn<() => void>(),
      onPauseToggle: vi.fn<() => void>(),
      onFeedback: (k) => moveFeedbacks.push(k),
    });

    // Flick stick RIGHT (+0.9) at t=1000 -> moves focus to btnRight
    activePad = makeMockGamepad({ axes: [0.9, 0, 0, 0] });
    nav.poll(1000);
    expect(currentFocus).toBe(btnRight);

    // Release stick to center (0.0) at t=1040 -> unlatches
    activePad = makeMockGamepad({ axes: [0, 0, 0, 0] });
    nav.poll(1040);

    // Mechanical spring snap-back overshoots LEFT (-0.75) 50ms later (t=1090 < 1040+190) -> MUST BE IGNORED!
    activePad = makeMockGamepad({ axes: [-0.75, 0, 0, 0] });
    nav.poll(1090);
    expect(currentFocus).toBe(btnRight);

    // Deliberate opposite-direction flick AFTER 190ms lockout (t=1260) -> moves cleanly back to btnLeft!
    activePad = makeMockGamepad({ axes: [-0.85, 0, 0, 0] });
    nav.poll(1260);
    expect(currentFocus).toBe(btnLeft);

    nav.destroy();
  });

  it('produces bilateral repair hum and emerald DualSense lightbar while in Pit Repair Strip', () => {
    const settings = makeSettings({ hapticsEnabled: true, hapticsIntensity: 1.0 });
    const mem = createHapticSlotMemory();
    const repairingCar = makeCarState({
      speed: 45,
      inPitRepair: true,
      health: 0.55,
      pitRepairFlash: 0,
    });
    const frame = computeCarHaptics(repairingCar, mem, settings, 1200, false);
    expect(frame.strong).toBeGreaterThan(0.12);
    expect(frame.weak).toBeGreaterThan(0.15);

    const leds = computeDualSenseTelemetryLeds(repairingCar, { phase: 'racing' }, 1200, false);
    expect(leds.rgb[0]).toBe(0);
    expect(leds.rgb[1]).toBe(255);
    expect(leds.rgb[2]).toBeGreaterThanOrEqual(110);
    expect(leds.playerMask).toBe(0x1f);

    const completedCar = makeCarState({
      speed: 55,
      inPitRepair: false,
      health: 1,
      pitRepairFlash: 0.9,
    });
    const completeFrame = computeCarHaptics(completedCar, mem, settings, 1250, false);
    expect(completeFrame.highPriority).toBe(true);
    expect(completeFrame.strong).toBeGreaterThan(0.35);
    expect(completeFrame.weak).toBeGreaterThan(0.4);
  });
});
