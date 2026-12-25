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

// valid_flag0 bits: ONLY touch Right (0x04) & Left (0x08) Adaptive Trigger motors
// Leaving bits 0x01/0x02 clear guarantees zero interference with Web Gamepad API chassis rumble!
export const DS5_FLAG0_RIGHT_TRIGGER = 0x04;
export const DS5_FLAG0_LEFT_TRIGGER = 0x08;
export const DS5_FLAG0_TRIGGERS_ONLY = DS5_FLAG0_RIGHT_TRIGGER | DS5_FLAG0_LEFT_TRIGGER;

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

export interface DualSenseTriggerPair {
  r2: Uint8Array; // 11 bytes (R2 accelerator)
  l2: Uint8Array; // 11 bytes (L2 brake)
  highPriority: boolean;
}

// Minimal WebHID typings so TypeScript compiles cleanly without extra @types packages
export interface WebHIDCollectionInfo {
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

export interface WebHIDDeviceLike {
  opened: boolean;
  vendorId: number;
  productId: number;
  productName: string;
  collections: WebHIDCollectionInfo[];
  open(): Promise<void>;
  close(): Promise<void>;
  sendReport(reportId: number, data: Uint8Array<ArrayBufferLike>): Promise<void>;
  receiveFeatureReport(reportId: number): Promise<DataView>;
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
  addEventListener(type: 'connect' | 'disconnect', listener: (ev: { device: WebHIDDeviceLike }) => void): void;
  removeEventListener(type: 'connect' | 'disconnect', listener: (ev: { device: WebHIDDeviceLike }) => void): void;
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
export function computeDualSenseCrc32(prefixBytes: readonly number[], payloadSlice: Uint8Array): number {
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
 * Progressive linear SlopeFeedback (0x21) — ideal for realistic gas & hydraulic brake pedals!
 * Ramps force smoothly from `startStrength` (1..8) at `startZone` (0..8) to `endStrength` (1..8) at `endZone` (start+1..9).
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
  if (sStr === 0 && eStr === 0) return encodeTriggerOff();

  const s1 = Math.max(1, sStr);
  const s2 = Math.max(1, eStr);
  const zones = new Array<number>(10).fill(0);
  const span = ePos - sPos;
  for (let i = sPos; i < 10; i++) {
    if (i <= ePos) {
      const t = (i - sPos) / span;
      zones[i] = clampInt(s1 + (s2 - s1) * t, 1, 8);
    } else {
      zones[i] = s2;
    }
  }
  return encodeTriggerMultiFeedback(zones);
}

/**
 * Official Weapon / Detent break mode (0x25) — crisp mechanical click-through notch (used for upshift kick).
 */
export function encodeTriggerWeapon(startZone: number, endZone: number, strength: number): Uint8Array {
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
 * Ideal for ABS brake pulsation, gravel/dirt wheelspin chatter, and drift-boost turbo hum!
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
export function detectDualSenseTransport(device: Pick<WebHIDDeviceLike, 'collections'>): DualSenseTransport {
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
 * Only sets `valid_flag0 = 0x0C` (Right + Left adaptive triggers) so Gamepad API chassis rumble stays intact.
 */
export function buildDualSenseTriggerReport(
  transport: DualSenseTransport,
  r2Block: Uint8Array,
  l2Block: Uint8Array,
  btSeq: number,
): { reportId: number; data: Uint8Array } {
  if (transport === 'bluetooth') {
    const data = new Uint8Array(DUALSENSE_BT_OUTPUT_PAYLOAD_SIZE);
    data[0] = (btSeq & 0x0f) << 4;
    data[1] = DUALSENSE_BT_OUTPUT_TAG; // 0x10

    // common block starts at offset 2
    data[2] = DS5_FLAG0_TRIGGERS_ONLY; // valid_flag0 = 0x0C (R2 + L2 triggers only)
    data[3] = 0x00;                    // valid_flag1 = 0x00 (don't alter LEDs/mute/audio)
    data.set(r2Block.subarray(0, 11), 12); // common[10..20] -> data[12..22]
    data.set(l2Block.subarray(0, 11), 23); // common[21..31] -> data[23..33]

    // Append little-endian CRC32 seeded with [0xA2, 0x31] over data[0..72]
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

  // USB: 47-byte payload sent with Report ID 0x02 (common starts at offset 0)
  const data = new Uint8Array(DUALSENSE_USB_OUTPUT_PAYLOAD_SIZE);
  data[0] = DS5_FLAG0_TRIGGERS_ONLY; // valid_flag0 = 0x0C (R2 + L2 triggers only)
  data[1] = 0x00;                    // valid_flag1 = 0x00
  data.set(r2Block.subarray(0, 11), 10); // common[10..20]
  data.set(l2Block.subarray(0, 11), 21); // common[21..31]
  return { reportId: DUALSENSE_USB_OUTPUT_REPORT_ID, data };
}

// ==================== PHYSICS-TO-TRIGGER RESISTANCE MAPPER ====================

export interface DualSenseTriggerContext {
  surface?: TrackSurfaceKind;
  phase?: 'countdown' | 'racing' | 'finished';
  shiftKickActive?: boolean;
}

/**
 * Pure physics-to-adaptive-trigger mapper for motorsport-grade R2 (throttle) & L2 (brake) resistance.
 *
 * - L2 (Brake): Progressive hydraulic pedal stiffness proportional to speed (firmer at high speed,
 *   softer threshold on Snow/Ice), switching to mechanical ABS pulsation (0x26) under hard braking.
 * - R2 (Throttle): Smooth progressive gas-pedal tension scaling with chassis weight & RPM,
 *   crisp shift-notch detent (0x25) on gear upshifts, tactile slip/gravel chatter (0x26) during
 *   wheelspin/drift/off-road, and a tight high-frequency turbo hum during drift-exit boost!
 * - Paused / Finished / Haptics Off: Instantly returns both triggers to feather-light Off (0x05).
 */
export function computeDualSenseTriggerEffects(
  car: CarState,
  settings: Pick<GameSettings, 'hapticsEnabled' | 'hapticsIntensity'>,
  isPaused: boolean,
  ctx: DualSenseTriggerContext = {},
): DualSenseTriggerPair {
  const intensity = clamp01(settings.hapticsIntensity ?? 0.85);
  if (isPaused || !settings.hapticsEnabled || intensity <= 0.01 || ctx.phase === 'finished') {
    return {
      r2: encodeTriggerOff(),
      l2: encodeTriggerOff(),
      highPriority: true,
    };
  }

  const scaleForce = (raw: number, minWhenActive = 1): number =>
    clampInt(Math.max(minWhenActive, raw * (0.35 + 0.65 * intensity)), 1, 8);

  const activeSurface =
    ctx.surface && ctx.surface !== 'mixed' ? ctx.surface : (car.activeSurface ?? 'asphalt');
  const speedNorm = clamp01(car.speed / Math.max(25, car.spec.topSpeed));
  const isSnow = activeSurface === 'ice';
  const isGravel = activeSurface === 'gravel';
  const looseUnderfoot = car.offTrack || isGravel || isSnow;

  let highPriority = false;

  // ---------- L2: HYDRAULIC BRAKE PEDAL & ABS PULSATION ----------
  let l2: Uint8Array;
  const hardBrakeG = clamp01(-car.longG / 1.5);
  const absActive =
    car.braking &&
    car.speed > 15 &&
    (hardBrakeG > 0.32 || car.tireSlip > 0.42 || (isSnow && car.speed > 12));

  if (absActive) {
    // Mechanical ABS pulsation right under the left trigger finger
    const absAmp = scaleForce(2.6 + hardBrakeG * 3.8 + (car.tireSlip > 0.55 ? 1.2 : 0), 2);
    const baseFreq = isSnow ? 17 : isGravel ? 21 : 27;
    const absFreq = clampInt(baseFreq + speedNorm * 11, 14, 42);
    const startZone = isSnow ? 1 : 2;
    l2 = encodeTriggerVibration(startZone, absAmp, absFreq);
    highPriority = true;
  } else if (car.spinFactor > 0.3 && car.speed > 12) {
    // Low-frequency spinout shudder in L2 warning of lost rear grip
    l2 = encodeTriggerVibration(2, scaleForce(2.5 + car.spinFactor * 3.2, 2), 18);
  } else {
    // Progressive hydraulic brake pedal: firmer at 300 km/h, softer on ice where lockup hits sooner
    const surfaceCap = isSnow ? 0.68 : isGravel ? 0.84 : 1.0;
    const startStr = scaleForce((1.1 + speedNorm * 1.1) * surfaceCap, 1);
    const endStr = scaleForce((2.8 + speedNorm * 4.4) * surfaceCap, Math.min(8, startStr + 1));
    const startZone = car.speed > 12 ? 1 : 2;
    l2 = encodeTriggerSlopeFeedback(startZone, 8, startStr, Math.max(startStr, endStr));
  }

  // ---------- R2: ACCELERATOR WEIGHT, SHIFT NOTCH, WHEELSPIN & BOOST ----------
  let r2: Uint8Array;
  const heavySlip =
    car.speed > 12 &&
    (car.spinFactor > 0.28 ||
      (car.offTrack && car.speed > 14) ||
      (car.isDrifting && Math.abs(car.slipAngle) > 0.16) ||
      (car.tireSlip > (looseUnderfoot ? 0.44 : 0.58)));

  if (car.boostTimer > 0) {
    // Tight high-frequency turbo surge hum during drift-exit boost
    const amp = scaleForce(3.2 + clamp01(car.boostTimer) * 2.4, 2);
    const freq = clampInt(40 + speedNorm * 14, 34, 58);
    r2 = encodeTriggerVibration(2, amp, freq);
    highPriority = true;
  } else if (ctx.shiftKickActive && car.speed > 14) {
    // Brief tactile gear-shift detent notch on upshift
    r2 = encodeTriggerWeapon(3, 6, scaleForce(4.8 + speedNorm * 2.2, 3));
    highPriority = true;
  } else if (heavySlip) {
    // Tactile wheelspin / drift / gravel traction-break chatter in the gas trigger
    const slipMag = Math.max(
      car.spinFactor,
      clamp01((car.tireSlip - 0.35) / 0.65),
      car.isDrifting ? clamp01(Math.abs(car.slipAngle) / 0.48) : 0,
      car.offTrack ? 0.45 + speedNorm * 0.4 : 0,
    );
    const amp = scaleForce(2.0 + slipMag * 3.8, 2);
    const freq = car.offTrack || isGravel
      ? clampInt(16 + speedNorm * 10, 14, 30)
      : isSnow
        ? clampInt(18 + speedNorm * 12, 16, 32)
        : clampInt(26 + speedNorm * 14, 22, 44);
    r2 = encodeTriggerVibration(2, amp, freq);
  } else {
    // Progressive throttle cable / aero-load pedal curve (comfortable for long sessions!)
    const rpmNorm = clamp01((car.rpm - 1800) / Math.max(1000, car.spec.maxRpm - 1800));
    const massBias = clamp01((car.spec.massKg - 700) / 800) * 0.8; // heavier GT/muscle = slightly meatier pedal
    const startStr = scaleForce(1.0 + massBias * 0.4, 1);
    const endStr = scaleForce(2.4 + speedNorm * 1.9 + rpmNorm * 1.1 + massBias, Math.min(8, startStr + 1));
    r2 = encodeTriggerSlopeFeedback(1, 8, startStr, Math.max(startStr, endStr));
  }

  return { r2, l2, highPriority };
}

// ==================== WEBHID DUALSENSE CONTROLLER MANAGER ====================

export function isDualSenseGamepadId(id: string): boolean {
  return /dualsense|054c.*0ce6|054c.*0df2|ps5|wireless controller/i.test(id);
}

export function hasDualSenseGamepadConnected(): boolean {
  if (typeof navigator === 'undefined' || typeof navigator.getGamepads !== 'function') return false;
  return Array.from(navigator.getGamepads()).some(
    (g) => g !== null && g.connected && isDualSenseGamepadId(g.id),
  );
}

/**
 * Manages WebHID connection, auto-reconnection, diff-throttled adaptive trigger dispatch,
 * and safe neutral release for Sony PS5 DualSense & DualSense Edge controllers (USB & Bluetooth).
 */
export class DualSenseWebHidManager {
  private device: WebHIDDeviceLike | null = null;
  private transport: DualSenseTransport | null = null;
  private btSeq = 1;
  private lastSignature = '';
  private lastSentMs = -1000;
  private inFlight = false;
  private lastError: string | null = null;
  private testUntilMs = 0;
  private listeners = new Set<(status: DualSenseStatus) => void>();
  private hidListenersBound = false;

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
   * User-gesture WebHID picker to authorize PS5 DualSense / DualSense Edge Adaptive Triggers.
   */
  async requestConnect(): Promise<DualSenseStatus> {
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
        // User cancelled picker cleanly
        this.notify();
        return this.getStatus();
      }
      await this.attachDevice(devices[0]);
      // Give an immediate tactile confirmation click on connect so the player feels it work!
      if (this.isConnected()) {
        this.pulseTestEffect(0.85);
      }
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : 'Failed to open DualSense WebHID device.';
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
        // Reading feature report 0x05 switches Bluetooth DualSense into enhanced 0x31 report mode
        try {
          await dev.receiveFeatureReport(0x05);
        } catch {
          // Often already in enhanced mode if Chrome Gamepad API enumerated it first
        }
      }
      this.device = dev;
      this.transport = transport;
      this.lastSignature = '';
      this.lastError = null;
      this.notify();
      await this.sendTriggerPair(encodeTriggerOff(), encodeTriggerOff(), true);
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
   * Short 450ms tactile confirmation test (L2 hydraulic brake wall + R2 progressive click), then neutral Off.
   */
  pulseTestEffect(intensity = 0.85): void {
    if (!this.isConnected()) return;
    const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
    this.testUntilMs = now + 520;
    const s = clampInt(3 + intensity * 4, 3, 7);
    const r2 = encodeTriggerWeapon(3, 6, s);
    const l2 = encodeTriggerSlopeFeedback(1, 7, 2, s);
    void this.sendTriggerPair(r2, l2, true);
    setTimeout(() => {
      const t = typeof performance !== 'undefined' ? performance.now() : Date.now();
      if (t >= this.testUntilMs - 20) {
        void this.releaseTriggers();
      }
    }, 520);
  }

  /**
   * Update adaptive triggers from live car physics (diff-checked and throttled for smooth USB & BT).
   */
  updateFromCar(
    car: CarState,
    settings: Pick<GameSettings, 'hapticsEnabled' | 'hapticsIntensity'>,
    nowMs: number,
    isPaused: boolean,
    ctx: DualSenseTriggerContext = {},
  ): void {
    if (!this.isConnected()) return;
    if (nowMs < this.testUntilMs) return;

    const pair = computeDualSenseTriggerEffects(car, settings, isPaused, ctx);
    const minIntervalMs = this.transport === 'bluetooth' ? 45 : 32;
    if (!pair.highPriority && nowMs - this.lastSentMs < minIntervalMs) {
      return;
    }
    void this.sendTriggerPair(pair.r2, pair.l2, pair.highPriority, nowMs);
  }

  async releaseTriggers(): Promise<void> {
    if (!this.isConnected()) return;
    await this.sendTriggerPair(encodeTriggerOff(), encodeTriggerOff(), true);
  }

  private async sendTriggerPair(
    r2: Uint8Array,
    l2: Uint8Array,
    force = false,
    nowMs = typeof performance !== 'undefined' ? performance.now() : Date.now(),
  ): Promise<void> {
    if (!this.device || !this.device.opened || !this.transport) return;

    const sig = `${r2.join(',')}|${l2.join(',')}`;
    if (!force && sig === this.lastSignature) return;
    if (this.inFlight && !force) return;

    this.inFlight = true;
    try {
      const seq = this.btSeq;
      this.btSeq = (this.btSeq + 1) & 0x0f;
      const packet = buildDualSenseTriggerReport(this.transport, r2, l2, seq);
      await this.device.sendReport(packet.reportId, packet.data);
      this.lastSignature = sig;
      this.lastSentMs = nowMs;
    } catch (err) {
      // Device unplugged or BT link dropped
      if (this.device && !this.device.opened) {
        this.device = null;
        this.transport = null;
        this.lastSignature = '';
        this.notify();
      } else {
        this.lastError = err instanceof Error ? err.message : 'Adaptive trigger send failed.';
      }
    } finally {
      this.inFlight = false;
    }
  }

  async destroy(): Promise<void> {
    await this.releaseTriggers();
    const hid = getWebHID();
    if (hid && this.hidListenersBound) {
      this.hidListenersBound = false;
      hid.removeEventListener('connect', this.onHidConnect);
      hid.removeEventListener('disconnect', this.onHidDisconnect);
    }
    if (this.device?.opened) {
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
