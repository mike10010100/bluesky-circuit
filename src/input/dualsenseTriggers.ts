import type { CarState, GameSettings, TrackSurfaceKind } from '../sim/types';

// Sony PlayStation 5 DualSense & DualSense Edge USB/Bluetooth HID IDs
export const SONY_VENDOR_ID = 0x054c;
export const DUALSENSE_PRODUCT_ID = 0x0ce6;
export const DUALSENSE_EDGE_PRODUCT_ID = 0x0df2;
export const HID_USAGE_PAGE_GENERIC_DESKTOP = 0x0001;
export const HID_USAGE_GAMEPAD = 0x0005;

export const DUALSENSE_USB_OUTPUT_REPORT_ID = 0x02;
export const DUALSENSE_USB_OUTPUT_PAYLOAD_SIZE = 47; // 48 bytes total incl. reportId 0x02

export const DUALSENSE_BT_OUTPUT_REPORT_ID = 0x31;
export const DUALSENSE_BT_OUTPUT_PAYLOAD_SIZE = 77; // 78 bytes total incl. reportId 0x31 + 4B CRC32
export const DUALSENSE_BT_OUTPUT_TAG = 0x10;
export const DUALSENSE_BT_CRC_SEED = 0xa2;

// Mainline Linux `hid-playstation.c` & SDL3 `SDL_hidapi_ps5.c` verified output report flags:
export const DS5_FLAG0_COMPATIBLE_VIBRATION = 0x01; // Legacy DS4 rumble emulation (fw < 0x0221)
export const DS5_FLAG0_HAPTICS_SELECT = 0x02; // Required to drive VCA chassis motors via HID
const DS5_FLAG0_RIGHT_TRIGGER = 0x04; // R2 adaptive trigger motor
const DS5_FLAG0_LEFT_TRIGGER = 0x08; // L2 adaptive trigger motor
export const DS5_FLAG0_TRIGGERS_ONLY = DS5_FLAG0_RIGHT_TRIGGER | DS5_FLAG0_LEFT_TRIGGER;
// common[1] (`valid_flag1`): Lightbar RGB & 5-LED player indicator strip
export const DS5_FLAG1_LIGHTBAR = 0x04;
export const DS5_FLAG1_PLAYER_LEDS = 0x10;
export const DS5_PLAYER_LED_INSTANT = 0x20;
// common[38] (`valid_flag2` / `ucEnableBits3`): Sony Firmware >= 2.21 / DualSense Edge Enhanced VCA Rumble!
export const DS5_FLAG2_COMPATIBLE_VIBRATION2 = 0x04;

// Official Sony libpad / Steamworks 1.55 / firmware v2+ Adaptive Trigger modes (11-byte blocks)
export const TRIGGER_MODE_OFF = 0x05;
export const TRIGGER_MODE_FEEDBACK = 0x21;
export const TRIGGER_MODE_WEAPON = 0x25;
export const TRIGGER_MODE_VIBRATION = 0x26;

export type DualSenseTransport = 'usb' | 'bluetooth';

export interface DualSenseStatus {
  webHidSupported: boolean;
  connected: boolean;
  transport: DualSenseTransport | null;
  productName: string | null;
  dualsenseGamepadDetected: boolean;
  lastError: string | null;
}

export interface DualSenseRumbleState {
  left: number; // 0..255 deep low-frequency left grip VCA
  right: number; // 0..255 crisp high-frequency right grip VCA
  useV2?: boolean;
}

export interface DualSenseLedState {
  rgb: [number, number, number]; // 0..255 touchpad lightbar RGB
  playerMask: number; // 5-bit LED mask (0x00..0x1f), instant bit 0x20 applied automatically
}

export type DualSenseDemoCue = 'curbs' | 'gravel' | 'shift' | 'boost' | 'impact' | 'grip-drop';

export interface DualSenseTriggerPair {
  r2: Uint8Array; // 11 bytes (R2 accelerator)
  l2: Uint8Array; // 11 bytes (L2 brake)
  r2EndForce: number; // 0..8 diagnostic peak resistance for telemetry/tests
  l2EndForce: number; // 0..8 diagnostic peak resistance for telemetry/tests
  highPriority: boolean;
}

// Minimal WebHID typings so TypeScript compiles cleanly without extra @types packages
interface WebHIDCollectionInfo {
  usagePage: number;
  usage: number;
  inputReports?: Array<{
    reportId: number;
    items?: Array<{ reportSize?: number; reportCount?: number }>;
  }>;
  outputReports?: Array<{
    reportId: number;
    items?: Array<{ reportSize?: number; reportCount?: number }>;
  }>;
}

export interface WebHIDInputReportEventLike {
  reportId: number;
  data: DataView;
}

export interface WebHIDDeviceLike {
  opened: boolean;
  vendorId: number;
  productId: number;
  productName: string;
  collections: WebHIDCollectionInfo[];
  open(): Promise<void>;
  close(): Promise<void>;
  sendReport(reportId: number, data: Uint8Array): Promise<void>;
  receiveFeatureReport(reportId: number): Promise<DataView>;
  addEventListener?(type: 'inputreport', listener: (ev: WebHIDInputReportEventLike) => void): void;
  removeEventListener?(
    type: 'inputreport',
    listener: (ev: WebHIDInputReportEventLike) => void,
  ): void;
}

interface WebHIDLike {
  getDevices(): Promise<WebHIDDeviceLike[]>;
  requestDevice(options: {
    filters: Array<{
      vendorId: number;
      productId: number;
      usagePage?: number;
      usage?: number;
    }>;
  }): Promise<WebHIDDeviceLike[]>;
  addEventListener(
    type: 'connect' | 'disconnect',
    listener: (ev: { device: WebHIDDeviceLike }) => void,
  ): void;
  removeEventListener(
    type: 'connect' | 'disconnect',
    listener: (ev: { device: WebHIDDeviceLike }) => void,
  ): void;
}

function getWebHID(): WebHIDLike | null {
  if (typeof navigator === 'undefined') return null;
  const nav = navigator as unknown as { hid?: WebHIDLike };
  return nav.hid && typeof nav.hid.requestDevice === 'function' ? nav.hid : null;
}

function clampInt(v: number, min: number, max: number): number {
  const r = Math.round(v);
  return r < min ? min : r > max ? max : r;
}

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

/**
 * Perceptual gamma shaping for DualSense linear voice-coil actuators (VCAs):
 * Keeps 0 strictly silent while lifting light surface textures above the VCA floor
 * and preserving wide dynamic separation up to full-scale 255 collisions/landings.
 */
export function mapDualSenseVcaMotor(norm01: number): number {
  const v = clamp01(norm01);
  if (v <= 0.012) return 0;
  return clampInt((0.08 + 0.92 * Math.pow(v, 0.82)) * 255, 1, 255);
}

// Precomputed IEEE-802.3 CRC32 table (polynomial 0xEDB88320 reflected) for DualSense Bluetooth 0x31 reports
const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? (0xedb88320 ^ (c >>> 1)) >>> 0 : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

/**
 * Compute standard IEEE-802.3 CRC32 over prefixBytes followed by payloadSlice.
 * For DualSense Bluetooth Output Report 0x31, prefixBytes = [0xA2, 0x31].
 */
export function computeDualSenseCrc32(
  prefixBytes: readonly number[],
  payloadSlice: Uint8Array,
): number {
  let crc = 0xffffffff;
  for (let i = 0; i < prefixBytes.length; i++) {
    crc = (crc >>> 8) ^ CRC32_TABLE[(crc ^ (prefixBytes[i] & 0xff)) & 0xff];
  }
  for (let i = 0; i < payloadSlice.length; i++) {
    crc = (crc >>> 8) ^ CRC32_TABLE[(crc ^ payloadSlice[i]) & 0xff];
  }
  return (crc ^ 0xffffffff) >>> 0;
}

// ==================== OFFICIAL SONY 11-BYTE ADAPTIVE TRIGGER ENCODERS ====================

/** Neutral off state (0x05) — returns trigger motor cleanly to feather-light rest. */
export function encodeTriggerOff(): Uint8Array {
  const out = new Uint8Array(11);
  out[0] = TRIGGER_MODE_OFF;
  return out;
}

/**
 * Official 10-zone multi-position Feedback mode (0x21).
 * `zoneStrengths` has 10 entries (zones 0..9 along trigger pull), each 0 (inactive) or 1..8 (force).
 */
export function encodeTriggerMultiFeedback(zoneStrengths: readonly number[]): Uint8Array {
  let activeZones = 0;
  let forceZones = 0;
  let anyActive = false;

  for (let i = 0; i < 10; i++) {
    const s = clampInt(zoneStrengths[i] ?? 0, 0, 8);
    if (s > 0) {
      anyActive = true;
      const forceVal = (s - 1) & 0x07;
      activeZones |= 1 << i;
      forceZones |= forceVal << (3 * i);
    }
  }

  if (!anyActive) return encodeTriggerOff();

  const out = new Uint8Array(11);
  out[0] = TRIGGER_MODE_FEEDBACK;
  out[1] = activeZones & 0xff;
  out[2] = (activeZones >>> 8) & 0xff;
  out[3] = forceZones & 0xff;
  out[4] = (forceZones >>> 8) & 0xff;
  out[5] = (forceZones >>> 16) & 0xff;
  out[6] = (forceZones >>> 24) & 0xff;
  return out;
}

/**
 * Progressive linear SlopeFeedback (0x21) — smooth hydraulic gas & brake pedal feel with zero buzz!
 * Ramps force linearly from `startStrength` (0..8) at `startZone` (0..8) to `endStrength` (0..8) at `endZone`.
 */
export function encodeTriggerSlopeFeedback(
  startZone: number,
  endZone: number,
  startStrength: number,
  endStrength: number,
): Uint8Array {
  const sPos = clampInt(startZone, 0, 8);
  const ePos = clampInt(endZone, sPos + 1, 9);
  const sStr = clampInt(startStrength, 0, 8);
  const eStr = clampInt(endStrength, 0, 8);
  if (sStr <= 0 && eStr <= 0) return encodeTriggerOff();

  const zones = new Array<number>(10).fill(0);
  const span = ePos - sPos;
  for (let i = sPos; i < 10; i++) {
    if (i <= ePos) {
      const t = (i - sPos) / span;
      zones[i] = clampInt(sStr + (eStr - sStr) * t, 0, 8);
    } else {
      zones[i] = eStr;
    }
  }
  return encodeTriggerMultiFeedback(zones);
}

/**
 * Official Weapon / Detent break mode (0x25) — kept for discrete mechanical effects when needed.
 */
export function encodeTriggerWeapon(
  startZone: number,
  endZone: number,
  strength: number,
): Uint8Array {
  const sPos = clampInt(startZone, 2, 7);
  const ePos = clampInt(endZone, sPos + 1, 8);
  const str = clampInt(strength, 0, 8);
  if (str <= 0) return encodeTriggerOff();

  const zonesMask = (1 << sPos) | (1 << ePos);
  const out = new Uint8Array(11);
  out[0] = TRIGGER_MODE_WEAPON;
  out[1] = zonesMask & 0xff;
  out[2] = (zonesMask >>> 8) & 0xff;
  out[3] = (str - 1) & 0x07;
  return out;
}

/**
 * Official Vibration mode (0x26) — mechanical oscillation past `startZone` (0..9) at `frequencyHz` (1..255).
 */
export function encodeTriggerVibration(
  startZone: number,
  amplitude: number,
  frequencyHz: number,
): Uint8Array {
  const sPos = clampInt(startZone, 0, 9);
  const amp = clampInt(amplitude, 0, 8);
  const freq = clampInt(frequencyHz, 0, 255);
  if (amp <= 0 || freq <= 0) return encodeTriggerOff();

  const ampVal = (amp - 1) & 0x07;
  let activeZones = 0;
  let ampZones = 0;
  for (let i = sPos; i < 10; i++) {
    activeZones |= 1 << i;
    ampZones |= ampVal << (3 * i);
  }

  const out = new Uint8Array(11);
  out[0] = TRIGGER_MODE_VIBRATION;
  out[1] = activeZones & 0xff;
  out[2] = (activeZones >>> 8) & 0xff;
  out[3] = ampZones & 0xff;
  out[4] = (ampZones >>> 8) & 0xff;
  out[5] = (ampZones >>> 16) & 0xff;
  out[6] = (ampZones >>> 24) & 0xff;
  out[7] = 0x00;
  out[8] = 0x00;
  out[9] = freq;
  out[10] = 0x00;
  return out;
}

// ==================== USB (0x02) & BLUETOOTH (0x31) PACKET BUILDERS ====================

/**
 * Detect DualSense USB vs Bluetooth transport from WebHID collection descriptors.
 */
export function detectDualSenseTransport(
  device: Pick<WebHIDDeviceLike, 'collections'>,
): DualSenseTransport {
  for (const c of device.collections ?? []) {
    if (c.outputReports?.some((r) => r.reportId === DUALSENSE_BT_OUTPUT_REPORT_ID)) {
      return 'bluetooth';
    }
    if (c.outputReports?.some((r) => r.reportId === DUALSENSE_USB_OUTPUT_REPORT_ID)) {
      return 'usb';
    }
  }

  // Fallback matching Chromium nondebug/dualsense bit-length heuristic (504b USB vs 616b BT)
  for (const c of device.collections ?? []) {
    if (c.usagePage !== HID_USAGE_PAGE_GENERIC_DESKTOP || c.usage !== HID_USAGE_GAMEPAD) continue;
    let maxInputBits = 0;
    for (const report of c.inputReports ?? []) {
      let bits = 0;
      for (const item of report.items ?? []) {
        bits += (item.reportSize ?? 0) * (item.reportCount ?? 0);
      }
      if (bits > maxInputBits) maxInputBits = bits;
    }
    if (maxInputBits >= 600) return 'bluetooth';
    if (maxInputBits >= 480) return 'usb';
  }

  return 'usb';
}

/**
 * Build a hardware-exact WebHID output report for USB (0x02, 47B) or Bluetooth (0x31, 77B + CRC32).
 *
 * - When `rumble` is provided, populates BOTH the Adaptive Triggers (`0x0C`) AND Sony's Enhanced V2 VCA
 *   chassis rumble (`valid_flag0 |= 0x02`, `valid_flag2[38] |= 0x04` on fw >= 2.21, or `valid_flag0 |= 0x01`
 *   fallback on older firmware) with independent 0..255 right (high-freq) & left (low-freq) motors!
 * - When `rumble` is omitted, ONLY sets `valid_flag0 = 0x0C` (triggers only).
 */
export function buildDualSenseTriggerReport(
  transport: DualSenseTransport,
  r2Block: Uint8Array,
  l2Block: Uint8Array,
  btSeq: number,
  rumble?: DualSenseRumbleState,
  leds?: DualSenseLedState,
): { reportId: number; data: Uint8Array } {
  const isBt = transport === 'bluetooth';
  const data = new Uint8Array(
    isBt ? DUALSENSE_BT_OUTPUT_PAYLOAD_SIZE : DUALSENSE_USB_OUTPUT_PAYLOAD_SIZE,
  );
  const off = isBt ? 2 : 0;

  if (isBt) {
    data[0] = (btSeq & 0x0f) << 4;
    data[1] = DUALSENSE_BT_OUTPUT_TAG; // 0x10
  }

  let flag0 = DS5_FLAG0_TRIGGERS_ONLY;
  let flag1 = 0x00;
  let flag2 = 0x00;

  if (rumble) {
    const useV2 = rumble.useV2 !== false;
    const rightByte = clampInt(rumble.right, 0, 255);
    const leftByte = clampInt(rumble.left, 0, 255);
    flag0 |= DS5_FLAG0_HAPTICS_SELECT;
    if (useV2) {
      flag2 |= DS5_FLAG2_COMPATIBLE_VIBRATION2;
      data[off + 2] = rightByte;
      data[off + 3] = leftByte;
    } else {
      flag0 |= DS5_FLAG0_COMPATIBLE_VIBRATION;
      data[off + 2] = rightByte >>> 1;
      data[off + 3] = leftByte >>> 1;
    }
  }

  if (leds) {
    flag1 |= DS5_FLAG1_LIGHTBAR | DS5_FLAG1_PLAYER_LEDS;
    data[off + 43] = (leds.playerMask & 0x1f) | DS5_PLAYER_LED_INSTANT;
    data[off + 44] = clampInt(leds.rgb[0], 0, 255);
    data[off + 45] = clampInt(leds.rgb[1], 0, 255);
    data[off + 46] = clampInt(leds.rgb[2], 0, 255);
  }

  data[off + 0] = flag0; // valid_flag0
  data[off + 1] = flag1; // valid_flag1 (lightbar + 5-LED RPM strip when provided)
  data.set(r2Block.subarray(0, 11), off + 10); // common[10..20] = R2 trigger
  data.set(l2Block.subarray(0, 11), off + 21); // common[21..31] = L2 trigger
  data[off + 38] = flag2; // valid_flag2 (`ucEnableBits3` in SDL3 / `valid_flag2` in Linux)

  if (isBt) {
    const crc = computeDualSenseCrc32(
      [DUALSENSE_BT_CRC_SEED, DUALSENSE_BT_OUTPUT_REPORT_ID],
      data.subarray(0, DUALSENSE_BT_OUTPUT_PAYLOAD_SIZE - 4),
    );
    data[73] = crc & 0xff;
    data[74] = (crc >>> 8) & 0xff;
    data[75] = (crc >>> 16) & 0xff;
    data[76] = (crc >>> 24) & 0xff;
    return { reportId: DUALSENSE_BT_OUTPUT_REPORT_ID, data };
  }

  return { reportId: DUALSENSE_USB_OUTPUT_REPORT_ID, data };
}

// ==================== PHYSICS-TO-TRIGGER RESISTANCE & TELEMETRY LED MAPPERS ====================

export interface DualSenseTriggerContext {
  surface?: TrackSurfaceKind;
  phase?: 'countdown' | 'racing' | 'finished';
  shiftKickActive?: boolean;
  countdownBeat?: number; // 3, 2, 1, 0 (GO)
}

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
 * Pure physics-to-adaptive-trigger mapper with custom 10-zone nonlinear hydraulic pedal curves:
 *
 * - **Zero trigger buzzing (`0x26`):** All tire scrub, gravel crunch, drift hum, and braking shudder
 *   route to the whole-controller VCA body motors — NEVER rattling the trigger gears!
 * - **Traction-Drop Pedal Feel (R2 Gas):** Custom 10-zone `0x21` curve with light initial takeup (zone 0),
 *   progressive hydraulic travel (zones 1..7), and a subtle full-throttle grip shelf (zones 8..9) that
 *   smoothly melts away whenever rear tires break traction in drifts, gravel, ice, or spinouts!
 * - **Hydraulic Brake Feel (L2 Brake):** Progressive 10-zone `0x21` pedal curve that builds firm threshold
 *   weight with speed and softens cleanly on gravel, ice, or lockup so you feel braking traction directly.
 * - **Independent Strength Slider (`triggerResistanceIntensity`, 0..1, default 0.55):** Linearly scales
 *   trigger resistance without affecting whole-controller rumble (`0` = triggers cleanly Off `0x05`).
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

  // Compute real-time tire grip factor (0.20..1.0): drops unmistakably when traction breaks!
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

  // ---------- R2: 10-ZONE NONLINEAR HYDRAULIC GAS PEDAL & TRACTION-DROP RELEASE (PURE 0x21) ----------
  const rpmNorm = clamp01((car.rpm - 1800) / Math.max(1000, car.spec.maxRpm - 1800));
  const massBias = clamp01((car.spec.massKg - 700) / 800) * 0.75;
  const aeroBias = clamp01(car.spec.downforce * speedNorm * speedNorm) * 0.45;
  const boostFirm = car.padBoostTimer > 0 ? 1.85 : car.boostTimer > 0 ? 1.25 : 0;
  const shiftCatch = ctx.shiftKickActive && car.speed > 14 ? 1.4 : 0;
  // Subtle full-throttle grip shelf at zones 8..9 when tires are firmly planted (melts away on slip!)
  const gripKickdownShelf = dynamicGrip > 0.78 ? (dynamicGrip - 0.78) * 3.2 : 0;

  const r2StartRaw = (0.85 + massBias * 0.35) * dynamicGrip;
  const r2EndRaw =
    (2.5 + speedNorm * 2.0 + rpmNorm * 1.0 + massBias + aeroBias + boostFirm + shiftCatch) *
    dynamicGrip;

  const r2Zones = new Array<number>(10).fill(0);
  let r2Peak = 0;
  for (let z = 1; z < 10; z++) {
    const t = (z - 1) / 8;
    // Slightly convex curve: supple mid-throttle modulation, firm full-load bite near floor
    const shaped = Math.pow(t, 1.18);
    const shelf = z >= 8 ? gripKickdownShelf : 0;
    const f = scaleForce(r2StartRaw + (r2EndRaw - r2StartRaw) * shaped + shelf);
    r2Zones[z] = f;
    if (f > r2Peak) r2Peak = f;
  }
  const r2 = r2Peak <= 0 ? encodeTriggerOff() : encodeTriggerMultiFeedback(r2Zones);

  // ---------- L2: 10-ZONE PROGRESSIVE HYDRAULIC BRAKE PEDAL (PURE 0x21, SOFTENS ON LOCKUP / LOW GRIP) ----------
  const brakeLockSoften = car.braking && car.tireSlip > 0.52 ? 0.7 : 1.0;
  const l2Grip = Math.max(0.3, surfaceGrip * brakeLockSoften * (1 - spinLoss * 0.52));
  const l2StartRaw = (0.9 + speedNorm * 0.85) * l2Grip;
  const l2EndRaw = (2.8 + speedNorm * 4.3) * l2Grip;

  const l2Zones = new Array<number>(10).fill(0);
  let l2Peak = 0;
  for (let z = 1; z < 10; z++) {
    const t = (z - 1) / 8;
    // Progressive hydraulic brake booster curve (builds strongly past 50% travel)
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
  // Alternating left/right sawtooth painted curb blocks with crisp silent gaps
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
  // First 420ms: high-grip planted R2 weight -> next 460ms: sudden traction-drop softening + drift body hum!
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

// ==================== WEBHID DUALSENSE CONTROLLER MANAGER ====================

export function isDualSenseGamepadId(id: string): boolean {
  if (/xbox|xinput|microsoft|045e|nintendo|057e/i.test(id)) return false;
  return /dualsense|054c.*0ce6|054c.*0df2|ps5|wireless controller/i.test(id);
}

export function hasDualSenseGamepadConnected(): boolean {
  if (typeof navigator === 'undefined' || typeof navigator.getGamepads !== 'function') return false;
  return Array.from(navigator.getGamepads()).some(
    (g) => g !== null && g.connected && isDualSenseGamepadId(g.id),
  );
}

/**
 * Manages WebHID connection, auto-reconnection, unified Adaptive Trigger + Enhanced V2 VCA
 * body rumble dispatch, and safe neutral release for PS5 DualSense & DualSense Edge (USB & Bluetooth).
 */
export class DualSenseWebHidManager {
  private device: WebHIDDeviceLike | null = null;
  private transport: DualSenseTransport | null = null;
  private useVibrationV2 = true;
  private btSeq = 1;
  private lastSignature = '';
  private lastSentMs = -1000;
  private inFlight = false;
  private lastError: string | null = null;
  private testUntilMs = 0;
  private pulseUntilMs = 0;
  private pulseLeftByte = 0;
  private pulseRightByte = 0;
  private lastR2: Uint8Array = encodeTriggerOff();
  private lastL2: Uint8Array = encodeTriggerOff();
  private lastLeds: DualSenseLedState = { rgb: [14, 110, 255], playerMask: 0x04 };
  private demoTimerId: number | null = null;
  private touchpadPressed = false;
  private touchpadListeners = new Set<() => void>();
  private listeners = new Set<(status: DualSenseStatus) => void>();
  private hidListenersBound = false;

  private readonly onInputReport = (ev: WebHIDInputReportEventLike): void => {
    // Hardware Touchpad Click bit (0x02): USB report 0x01 byte 9, BT report 0x31 byte 10 (Linux hid-playstation.c)
    let pressed = false;
    if (ev.reportId === 0x01 && ev.data.byteLength >= 10) {
      pressed = (ev.data.getUint8(9) & 0x02) !== 0;
    } else if (ev.reportId === 0x31 && ev.data.byteLength >= 11) {
      pressed = (ev.data.getUint8(10) & 0x02) !== 0;
    } else {
      return;
    }
    if (pressed && !this.touchpadPressed) {
      for (const cb of this.touchpadListeners) {
        try {
          cb();
        } catch {
          // ignore
        }
      }
    }
    this.touchpadPressed = pressed;
  };

  isTouchpadPressed(): boolean {
    return this.touchpadPressed;
  }

  onTouchpadClick(fn: () => void): () => void {
    this.touchpadListeners.add(fn);
    return () => this.touchpadListeners.delete(fn);
  }

  private readonly onHidConnect = (ev: { device: WebHIDDeviceLike }): void => {
    if (this.isSupportedDevice(ev.device) && !this.device) {
      void this.attachDevice(ev.device);
    }
  };

  private readonly onHidDisconnect = (ev: { device: WebHIDDeviceLike }): void => {
    if (this.device && ev.device === this.device) {
      this.device = null;
      this.transport = null;
      this.lastSignature = '';
      this.notify();
    }
  };

  private isSupportedDevice(dev: WebHIDDeviceLike): boolean {
    return (
      dev.vendorId === SONY_VENDOR_ID &&
      (dev.productId === DUALSENSE_PRODUCT_ID || dev.productId === DUALSENSE_EDGE_PRODUCT_ID)
    );
  }

  isSupported(): boolean {
    return getWebHID() !== null;
  }

  isConnected(): boolean {
    return this.device !== null && this.device.opened && this.transport !== null;
  }

  getStatus(): DualSenseStatus {
    return {
      webHidSupported: this.isSupported(),
      connected: this.isConnected(),
      transport: this.transport,
      productName: this.device?.productName ?? null,
      dualsenseGamepadDetected: hasDualSenseGamepadConnected(),
      lastError: this.lastError,
    };
  }

  onStatusChange(fn: (status: DualSenseStatus) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private notify(): void {
    const snap = this.getStatus();
    for (const fn of this.listeners) {
      try {
        fn(snap);
      } catch {
        // Ignore listener errors
      }
    }
  }

  /**
   * Silently reconnect to any previously-authorized PS5 DualSense on boot without prompting.
   */
  async initAutoReconnect(): Promise<boolean> {
    const hid = getWebHID();
    if (!hid) return false;
    if (!this.hidListenersBound) {
      this.hidListenersBound = true;
      hid.addEventListener('connect', this.onHidConnect);
      hid.addEventListener('disconnect', this.onHidDisconnect);
    }
    try {
      const devices = await hid.getDevices();
      const match = devices.find((d) => this.isSupportedDevice(d));
      if (match) {
        return await this.attachDevice(match);
      }
    } catch {
      // Silently ignore permissions/environment errors on auto-reconnect
    }
    return false;
  }

  /**
   * User-gesture WebHID picker to authorize PS5 DualSense / DualSense Edge Adaptive Triggers & V2 Rumble.
   */
  async requestConnect(triggerIntensity = 0.55, rumbleIntensity = 0.9): Promise<DualSenseStatus> {
    const hid = getWebHID();
    if (!hid) {
      this.lastError = 'WebHID requires desktop Chrome, Edge, or Brave over HTTPS.';
      this.notify();
      return this.getStatus();
    }
    this.lastError = null;
    try {
      const devices = await hid.requestDevice({
        filters: [
          {
            vendorId: SONY_VENDOR_ID,
            productId: DUALSENSE_PRODUCT_ID,
            usagePage: HID_USAGE_PAGE_GENERIC_DESKTOP,
            usage: HID_USAGE_GAMEPAD,
          },
          {
            vendorId: SONY_VENDOR_ID,
            productId: DUALSENSE_EDGE_PRODUCT_ID,
            usagePage: HID_USAGE_PAGE_GENERIC_DESKTOP,
            usage: HID_USAGE_GAMEPAD,
          },
        ],
      });
      if (!devices || devices.length === 0) {
        this.notify();
        return this.getStatus();
      }
      await this.attachDevice(devices[0]);
      if (this.isConnected()) {
        this.pulseTestEffect(triggerIntensity, rumbleIntensity);
      }
    } catch (err) {
      this.lastError =
        err instanceof Error ? err.message : 'Failed to open DualSense WebHID device.';
      this.notify();
    }
    return this.getStatus();
  }

  private async attachDevice(dev: WebHIDDeviceLike): Promise<boolean> {
    try {
      if (!dev.opened) {
        await dev.open();
      }
      const transport = detectDualSenseTransport(dev);
      if (transport === 'bluetooth') {
        // Feature report 0x05 switches Bluetooth DualSense into enhanced 0x31 report mode
        try {
          await dev.receiveFeatureReport(0x05);
        } catch {
          // Often already enabled by Chrome Gamepad API
        }
      }
      // Query firmware info (0x20) just like Linux hid-playstation / SDL3 to detect V2 VCA rumble support
      let useV2 = true;
      if (dev.productId !== DUALSENSE_EDGE_PRODUCT_ID) {
        try {
          const fwView = await dev.receiveFeatureReport(0x20);
          if (fwView && fwView.byteLength >= 46) {
            const fwVer = fwView.getUint16(44, true);
            if (fwVer > 0 && fwVer < 0x0221) {
              useV2 = false;
            }
          }
        } catch {
          useV2 = true; // Assume updated firmware (>= 2.21) when 0x20 isn't exposed over BT
        }
      }

      this.device = dev;
      this.transport = transport;
      this.useVibrationV2 = useV2;
      this.lastSignature = '';
      this.lastError = null;
      dev.addEventListener?.('inputreport', this.onInputReport);
      this.notify();
      await this.sendOutput(encodeTriggerOff(), encodeTriggerOff(), 0, 0, true, undefined, {
        rgb: [14, 110, 255],
        playerMask: 0x04,
      });
      return true;
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : 'Could not open DualSense device.';
      this.device = null;
      this.transport = null;
      this.notify();
      return false;
    }
  }

  /**
   * Smooth 480ms tactile confirmation test (R2 + L2 progressive resistance scaled to slider + brief body VCA pulse).
   */
  pulseTestEffect(triggerIntensity = 0.55, rumbleIntensity = 0.9): void {
    if (!this.isConnected()) return;
    const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
    this.testUntilMs = now + 480;
    const tForce = clampInt(6.5 * clamp01(triggerIntensity), 0, 8);
    const tStart = clampInt(1.5 * clamp01(triggerIntensity), 0, tForce);
    const r2 = tForce > 0 ? encodeTriggerSlopeFeedback(1, 8, tStart, tForce) : encodeTriggerOff();
    const l2 = tForce > 0 ? encodeTriggerSlopeFeedback(1, 8, tStart, tForce) : encodeTriggerOff();
    const bodyLeft = mapDualSenseVcaMotor(0.45 * clamp01(rumbleIntensity));
    const bodyRight = mapDualSenseVcaMotor(0.35 * clamp01(rumbleIntensity));
    void this.sendOutput(r2, l2, bodyLeft, bodyRight, true, now);
    setTimeout(() => {
      const t = typeof performance !== 'undefined' ? performance.now() : Date.now();
      if (t >= this.testUntilMs - 20) {
        void this.releaseAll();
      }
    }, 480);
  }

  /**
   * Short whole-controller VCA pulse (countdown beeps, GO launch kick, lap chime)
   * without disturbing the active R2/L2 trigger resistance curve.
   */
  pulseBodyRumble(strong01: number, weak01: number, durationMs: number): void {
    if (!this.isConnected()) return;
    const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
    this.pulseUntilMs = now + durationMs;
    this.pulseLeftByte = mapDualSenseVcaMotor(strong01);
    this.pulseRightByte = mapDualSenseVcaMotor(weak01);
    void this.sendOutput(
      this.lastR2,
      this.lastL2,
      this.pulseLeftByte,
      this.pulseRightByte,
      true,
      now,
    );
    setTimeout(() => {
      const t = typeof performance !== 'undefined' ? performance.now() : Date.now();
      if (t >= this.pulseUntilMs - 15) {
        this.pulseLeftByte = 0;
        this.pulseRightByte = 0;
        if (t - this.lastSentMs >= Math.max(40, durationMs - 20)) {
          void this.sendOutput(this.lastR2, this.lastL2, 0, 0, true, t);
        }
      }
    }, durationMs);
  }

  /**
   * Play a named tactile feel demonstration right inside Settings / Controls (curbs, gravel, shift, boost, impact, grip-drop).
   */
  playDemoCue(cue: DualSenseDemoCue, triggerIntensity = 0.55, rumbleIntensity = 0.9): void {
    if (!this.isConnected()) return;
    if (this.demoTimerId !== null) {
      window.clearInterval(this.demoTimerId);
      this.demoTimerId = null;
    }
    const startMs = typeof performance !== 'undefined' ? performance.now() : Date.now();
    const durationMs = cue === 'shift' || cue === 'impact' ? 520 : 880;
    this.testUntilMs = startMs + durationMs + 40;
    const tInt = clamp01(triggerIntensity);
    const rInt = clamp01(rumbleIntensity);

    const tickDemo = () => {
      if (!this.isConnected()) {
        if (this.demoTimerId !== null) window.clearInterval(this.demoTimerId);
        this.demoTimerId = null;
        return;
      }
      const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
      const elapsed = now - startMs;
      if (elapsed >= durationMs) {
        if (this.demoTimerId !== null) window.clearInterval(this.demoTimerId);
        this.demoTimerId = null;
        void this.releaseAll();
        return;
      }

      const frame = computeDemoCueFrame(cue, elapsed, tInt);
      void this.sendOutput(
        frame.r2,
        frame.l2,
        mapDualSenseVcaMotor(frame.left * rInt),
        mapDualSenseVcaMotor(frame.right * rInt),
        true,
        now,
        frame.leds,
      );
    };

    tickDemo();
    this.demoTimerId = window.setInterval(tickDemo, this.transport === 'bluetooth' ? 20 : 12);
  }

  /**
   * Unified per-frame dispatch of 10-zone Adaptive Triggers, Enhanced V2 VCA body rumble,
   * AND live RGB Lightbar + 5-LED RPM shift strip (120 Hz USB / 60 Hz Bluetooth).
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
    if (!this.isConnected()) return;
    if (nowMs < this.testUntilMs) return;

    const pair = computeDualSenseTriggerEffects(car, settings, isPaused, ctx);
    let leftByte = bodyRumble ? mapDualSenseVcaMotor(bodyRumble.strong) : 0;
    let rightByte = bodyRumble ? mapDualSenseVcaMotor(bodyRumble.weak) : 0;
    if (nowMs < this.pulseUntilMs && !isPaused) {
      leftByte = Math.max(leftByte, this.pulseLeftByte);
      rightByte = Math.max(rightByte, this.pulseRightByte);
    }

    const leds = computeDualSenseTelemetryLeds(car, ctx, nowMs, isPaused);
    const highPriority = pair.highPriority || Boolean(bodyRumble?.highPriority);
    // High-resolution VCA waveform cadence: 120 Hz over USB (8ms) and 60 Hz over Bluetooth (16ms)!
    const minIntervalMs = this.transport === 'bluetooth' ? 16 : 8;
    if (!highPriority && nowMs - this.lastSentMs < minIntervalMs) {
      return;
    }
    void this.sendOutput(pair.r2, pair.l2, leftByte, rightByte, highPriority, nowMs, leds);
  }

  async releaseTriggers(): Promise<void> {
    await this.releaseAll();
  }

  async releaseAll(): Promise<void> {
    if (!this.isConnected()) return;
    if (this.demoTimerId !== null) {
      window.clearInterval(this.demoTimerId);
      this.demoTimerId = null;
    }
    this.pulseUntilMs = 0;
    this.pulseLeftByte = 0;
    this.pulseRightByte = 0;
    await this.sendOutput(encodeTriggerOff(), encodeTriggerOff(), 0, 0, true, undefined, {
      rgb: [14, 110, 255],
      playerMask: 0x04,
    });
  }

  private async sendOutput(
    r2: Uint8Array,
    l2: Uint8Array,
    leftMotor: number,
    rightMotor: number,
    force = false,
    nowMs = typeof performance !== 'undefined' ? performance.now() : Date.now(),
    leds?: DualSenseLedState,
  ): Promise<void> {
    if (!this.device || !this.device.opened || !this.transport) return;

    const activeLeds = leds ?? this.lastLeds;
    const sig = `${r2.join(',')}|${l2.join(',')}|${leftMotor}|${rightMotor}|${activeLeds.rgb.join(',')}|${activeLeds.playerMask}`;
    if (!force && sig === this.lastSignature) return;
    if (this.inFlight && !force) return;

    this.inFlight = true;
    try {
      const seq = this.btSeq;
      this.btSeq = (this.btSeq + 1) & 0x0f;
      const packet = buildDualSenseTriggerReport(
        this.transport,
        r2,
        l2,
        seq,
        {
          left: leftMotor,
          right: rightMotor,
          useV2: this.useVibrationV2,
        },
        activeLeds,
      );
      await this.device.sendReport(packet.reportId, packet.data);
      this.lastR2 = r2;
      this.lastL2 = l2;
      this.lastLeds = activeLeds;
      this.lastSignature = sig;
      this.lastSentMs = nowMs;
    } catch (err) {
      if (this.device && !this.device.opened) {
        this.device = null;
        this.transport = null;
        this.lastSignature = '';
        this.notify();
      } else {
        this.lastError = err instanceof Error ? err.message : 'DualSense output report failed.';
      }
    } finally {
      this.inFlight = false;
    }
  }

  async destroy(): Promise<void> {
    await this.releaseAll();
    const hid = getWebHID();
    if (hid && this.hidListenersBound) {
      this.hidListenersBound = false;
      hid.removeEventListener('connect', this.onHidConnect);
      hid.removeEventListener('disconnect', this.onHidDisconnect);
    }
    if (this.device?.opened) {
      this.device.removeEventListener?.('inputreport', this.onInputReport);
      try {
        await this.device.close();
      } catch {
        // Ignore close errors
      }
    }
    this.device = null;
    this.transport = null;
  }
}
