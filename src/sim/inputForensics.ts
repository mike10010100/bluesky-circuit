/**
 * Human-vs-Bot / TAS Input Forensics Analyzer for 120 Hz `BSC2:` input logs.
 *
 * Inspects neuromuscular & physical hardware invariants on raw 120 Hz quantized driver inputs:
 *  1. Sub-human rapid full-lock steering reversals (<= 4 ticks / 33 ms between opposite locks)
 *  2. Impossible single-tick analog stick teleporting (|Δsteer| >= 210 in 8.3 ms while using analog values)
 *  3. Robotic 1-tick PWM micro-tapping patterns on throttle/brake/steer typical of TAS/RL scripts
 *
 * NOTE: Forensics are strictly transparent & advisory (`TAS?` badge + Speedrun Proof Cam inspection)
 * — they never silently delete a run, so legitimate pro players never suffer false bans.
 */

export interface InputForensicsReport {
  suspect: boolean;
  score: number; // 0..100 anomaly score (>= 55 triggers transparent TAS? badge)
  flags: string[];
  summary: string;
  stats: {
    totalTicks: number;
    analogTickRatio: number;
    subHumanReversals: number;
    analogTeleports: number;
    pwmPulseBursts: number;
  };
}

export function analyzeInputForensics(
  steerQ: Int8Array,
  throttleQ: Uint8Array,
  brakeQ: Uint8Array,
): InputForensicsReport {
  const n = steerQ.length;
  if (n < 120) {
    return {
      suspect: false,
      score: 0,
      flags: [],
      summary: 'Short sample',
      stats: {
        totalTicks: n,
        analogTickRatio: 0,
        subHumanReversals: 0,
        analogTeleports: 0,
        pwmPulseBursts: 0,
      },
    };
  }

  // 1. Detect whether the player used intermediate analog steering values (gamepad/touch) vs digital keyboard
  let analogTicks = 0;
  let activeSteerTicks = 0;
  for (let i = 0; i < n; i++) {
    const s = steerQ[i];
    if (s !== 0) activeSteerTicks++;
    const abs = s < 0 ? -s : s;
    if (abs >= 6 && abs <= 120) analogTicks++;
  }
  const analogTickRatio = activeSteerTicks > 0 ? analogTicks / activeSteerTicks : 0;
  const usesAnalogSteer = analogTickRatio > 0.18;

  // 2. Sub-human full-lock steering reversals: switching from >= +110 to <= -110 (or vice versa) in <= 4 ticks (33ms)
  // Human keyboard finger lift + opposite press floor is ~65-100ms; analog thumbstick sweep across deadzone is ~70-120ms.
  let subHumanReversals = 0;
  let lastLockSign = 0;
  let lastLockTick = -999;
  for (let i = 0; i < n; i++) {
    const s = steerQ[i];
    const lockSign = s >= 110 ? 1 : s <= -110 ? -1 : 0;
    if (lockSign !== 0) {
      if (lastLockSign !== 0 && lockSign !== lastLockSign && i - lastLockTick <= 4) {
        subHumanReversals++;
      }
      lastLockSign = lockSign;
      lastLockTick = i;
    }
  }

  // 3. Impossible 1-tick analog teleport: on an analog stick/touch input, jumping >= 210 units in 8.3ms
  let analogTeleports = 0;
  if (usesAnalogSteer) {
    for (let i = 1; i < n; i++) {
      const diff = Math.abs(steerQ[i] - steerQ[i - 1]);
      if (diff >= 210) {
        analogTeleports++;
      }
    }
  }

  // 4. Robotic 1-tick PWM micro-tapping bursts on steering/throttle/brake (e.g. 0->255->0->255 every 1-2 ticks)
  let pwmPulseBursts = 0;
  const countPwm = (arr: ArrayLike<number>, threshold: number): number => {
    let bursts = 0;
    let runLength = 0;
    let prevSign = 0;
    let rapidToggleStreak = 0;
    for (let i = 0; i < n; i++) {
      const v = arr[i];
      const sign = v > threshold ? 1 : v < -threshold ? -1 : 0;
      if (sign === prevSign) {
        runLength++;
      } else {
        if (runLength <= 2 && prevSign !== 0) {
          rapidToggleStreak++;
          if (rapidToggleStreak === 5) {
            bursts++;
            rapidToggleStreak = 0;
          }
        } else if (runLength >= 6) {
          rapidToggleStreak = 0;
        }
        prevSign = sign;
        runLength = 1;
      }
    }
    return bursts;
  };
  pwmPulseBursts += countPwm(throttleQ, 128);
  pwmPulseBursts += countPwm(brakeQ, 128);
  pwmPulseBursts += countPwm(steerQ, 40);

  const flags: string[] = [];
  let score = 0;

  if (subHumanReversals >= 6) {
    flags.push(`SUBHUMAN_REVERSALS(${subHumanReversals})`);
    score += Math.min(60, 25 + subHumanReversals * 5);
  }
  if (analogTeleports >= 4) {
    flags.push(`ANALOG_TELEPORT(${analogTeleports})`);
    score += Math.min(55, 25 + analogTeleports * 8);
  }
  if (pwmPulseBursts >= 4) {
    flags.push(`PWM_MICRO_TAPPING(${pwmPulseBursts})`);
    score += Math.min(55, 20 + pwmPulseBursts * 8);
  }

  score = Math.min(100, score);
  const suspect = score >= 55;
  const summary = suspect
    ? `Robotic input pattern detected (${flags.join(', ')})`
    : 'Human-consistent 120 Hz input profile';

  return {
    suspect,
    score,
    flags,
    summary,
    stats: {
      totalTicks: n,
      analogTickRatio: Math.round(analogTickRatio * 1000) / 1000,
      subHumanReversals,
      analogTeleports,
      pwmPulseBursts,
    },
  };
}
