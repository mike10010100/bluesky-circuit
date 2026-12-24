import type { DriverInput } from './types';

export interface QuantizedInputTick {
  steerQ: number;    // signed int8 [-127..127]
  throttleQ: number; // uint8 [0..255]
  brakeQ: number;    // uint8 [0..255]
  flags: number;     // bit0=drift, bit1=shiftUp, bit2=shiftDown
}

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

/**
 * Quantize continuous `DriverInput` into canonical 4-byte integer form AND return
 * the exact reconstructed `DriverInput` so live Time Attack gameplay and deterministic
 * Web Worker re-simulation execute on 100% identical numbers.
 */
export function quantizeDriverInput(inp: DriverInput): {
  quantized: DriverInput;
  tick: QuantizedInputTick;
} {
  const steerQ = Math.round(clamp(inp.steer, -1, 1) * 127);
  const throttleQ = Math.round(clamp(inp.throttle, 0, 1) * 255);
  const brakeQ = Math.round(clamp(inp.brake, 0, 1) * 255);
  const flags =
    (inp.drift ? 1 : 0) |
    (inp.shiftUp ? 2 : 0) |
    (inp.shiftDown ? 4 : 0);

  return {
    tick: { steerQ, throttleQ, brakeQ, flags },
    quantized: {
      steer: steerQ / 127,
      throttle: throttleQ / 255,
      brake: brakeQ / 255,
      drift: (flags & 1) !== 0,
      shiftUp: (flags & 2) !== 0,
      shiftDown: (flags & 4) !== 0,
    },
  };
}

export function dequantizeDriverInput(
  steerQ: number,
  throttleQ: number,
  brakeQ: number,
  flags: number,
): DriverInput {
  return {
    steer: steerQ / 127,
    throttle: throttleQ / 255,
    brake: brakeQ / 255,
    drift: (flags & 1) !== 0,
    shiftUp: (flags & 2) !== 0,
    shiftDown: (flags & 4) !== 0,
  };
}
