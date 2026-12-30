import type { TrackSpline } from '../sim/spline';
import type { CarState, EngineTimbre, RacePhase } from '../sim/types';

export interface PackVoiceTarget {
  pan: number; // -1..1
  gain: number; // 0..0.16
  freq: number; // Hz
  cutoff: number; // Hz
  active: boolean;
}

const SPEED_OF_SOUND = 343;
const MAX_PACK_DIST_M = 55;

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function timbreBaseFreq(timbre: EngineTimbre, rpmNorm: number): number {
  if (timbre === 'v10') return 108 + rpmNorm * 285;
  if (timbre === 'v8') return 58 + rpmNorm * 155;
  if (timbre === 'turbo6') return 76 + rpmNorm * 195;
  return 62 + rpmNorm * 165;
}

/**
 * Pure 3D spatialized pack audio & Doppler solver for the nearest rival engines.
 * Prioritizes live P2P human opponents (`0.75x` distance weight).
 */
export function computePackVoiceTargets(
  player: CarState,
  cars: readonly CarState[],
  _spline: TrackSpline,
  phase: RacePhase,
  countdownSec: number,
  maxVoices = 3,
): PackVoiceTarget[] {
  if (cars.length <= 1 || maxVoices <= 0) return [];

  const candidates: Array<{
    car: CarState;
    dist: number;
    weight: number;
    dx: number;
    dy: number;
    dz: number;
  }> = [];
  for (let i = 0; i < cars.length; i++) {
    const other = cars[i];
    if (other.index === player.index) continue;
    const dx = other.worldPos.x - player.worldPos.x;
    const dy = other.worldPos.y - player.worldPos.y;
    const dz = other.worldPos.z - player.worldPos.z;
    const dist = Math.hypot(dx, dy, dz);
    if (dist > MAX_PACK_DIST_M) continue;
    const weight = other.isRemoteHuman ? dist * 0.75 : dist;
    candidates.push({ car: other, dist, weight, dx, dy, dz });
  }

  candidates.sort((a, b) => a.weight - b.weight);
  const count = Math.min(maxVoices, candidates.length);
  const out: PackVoiceTarget[] = [];

  for (let i = 0; i < count; i++) {
    const c = candidates[i];
    const other = c.car;
    const rightDot =
      c.dx * player.worldRight.x + c.dy * player.worldRight.y + c.dz * player.worldRight.z;
    const pan = clamp(rightDot / Math.max(4.5, c.dist), -0.95, 0.95);

    const invD = 1 / Math.max(0.5, c.dist);
    const dirToPlayerX = -c.dx * invD;
    const dirToPlayerY = -c.dy * invD;
    const dirToPlayerZ = -c.dz * invD;
    const relVx = other.travelForward.x * other.speed - player.travelForward.x * player.speed;
    const relVy = other.travelForward.y * other.speed - player.travelForward.y * player.speed;
    const relVz = other.travelForward.z * other.speed - player.travelForward.z * player.speed;
    const closing = clamp(
      relVx * dirToPlayerX + relVy * dirToPlayerY + relVz * dirToPlayerZ,
      -95,
      95,
    );
    const doppler = clamp(SPEED_OF_SOUND / (SPEED_OF_SOUND - closing), 0.78, 1.32);

    const rpmNorm = clamp((other.rpm - 1800) / Math.max(1000, other.spec.maxRpm - 1800), 0, 1.04);
    const freq = timbreBaseFreq(other.spec.engineTimbre, rpmNorm) * doppler;

    let gain: number;
    let cutoff: number;
    if (phase === 'countdown') {
      const pulse = 0.75 + 0.25 * Math.sin(countdownSec * 7.5 + other.index * 1.3);
      gain = (0.042 * pulse) / (1 + c.dist * 0.04);
      cutoff = 620;
    } else {
      const edgeFade = clamp((MAX_PACK_DIST_M - c.dist) / 15, 0, 1);
      gain = (0.115 / (1 + Math.pow(c.dist / 9.5, 1.65))) * edgeFade;
      cutoff = clamp(2600 / (1 + c.dist * 0.055), 360, 2600);
    }

    out.push({ pan, gain, freq, cutoff, active: gain > 0.002 });
  }

  return out;
}

interface PackVoiceNodes {
  osc: OscillatorNode;
  subOsc: OscillatorNode;
  filter: BiquadFilterNode;
  gain: GainNode;
  panner: StereoPannerNode;
}

/**
 * Fixed 3-voice zero-allocation Web Audio pool for nearby rival engines + overtake whoosh tracker.
 */
export class SpatialPackAudioPool {
  private readonly voices: PackVoiceNodes[] = [];
  private readonly prevDsSign = new Map<number, number>();
  private lastWhooshSec = -10;

  constructor(ctx: AudioContext, destination: AudioNode, voiceCount = 3) {
    for (let i = 0; i < voiceCount; i++) {
      const osc = ctx.createOscillator();
      osc.type = 'sawtooth';
      osc.frequency.value = 100;

      const subOsc = ctx.createOscillator();
      subOsc.type = 'triangle';
      subOsc.frequency.value = 50;
      const subGain = ctx.createGain();
      subGain.gain.value = 0.5;

      const filter = ctx.createBiquadFilter();
      filter.type = 'lowpass';
      filter.frequency.value = 900;
      filter.Q.value = 1.6;

      const gain = ctx.createGain();
      gain.gain.value = 0;

      const panner = ctx.createStereoPanner();
      panner.pan.value = 0;

      osc.connect(filter);
      subOsc.connect(subGain).connect(filter);
      filter.connect(gain).connect(panner).connect(destination);

      osc.start();
      subOsc.start();
      this.voices.push({ osc, subOsc, filter, gain, panner });
    }
  }

  resetTracker(): void {
    this.prevDsSign.clear();
    this.lastWhooshSec = -10;
  }

  update(targets: readonly PackVoiceTarget[], now: number, muted: boolean): void {
    for (let i = 0; i < this.voices.length; i++) {
      const v = this.voices[i];
      const t = targets[i];
      if (!t || !t.active || muted) {
        v.gain.gain.setTargetAtTime(0, now, 0.04);
        continue;
      }
      v.osc.frequency.setTargetAtTime(t.freq, now, 0.025);
      v.subOsc.frequency.setTargetAtTime(t.freq * 0.5, now, 0.025);
      v.filter.frequency.setTargetAtTime(t.cutoff, now, 0.03);
      v.panner.pan.setTargetAtTime(t.pan, now, 0.03);
      v.gain.gain.setTargetAtTime(t.gain, now, 0.03);
    }
  }

  silence(now: number): void {
    for (let i = 0; i < this.voices.length; i++) {
      this.voices[i].gain.gain.setTargetAtTime(0, now, 0.04);
    }
  }

  detectOvertakeWhoosh(
    player: CarState,
    cars: readonly CarState[],
    spline: TrackSpline,
    nowSec: number,
  ): { pan: number } | null {
    let triggeredPan: number | null = null;
    for (let i = 0; i < cars.length; i++) {
      const other = cars[i];
      if (other.index === player.index) continue;
      const ds = spline.deltaS(player.s, other.s);
      const sign = ds >= 0 ? 1 : -1;
      const prev = this.prevDsSign.get(other.index);
      this.prevDsSign.set(other.index, sign);
      if (prev === undefined || prev === sign) continue;
      if (nowSec - this.lastWhooshSec < 0.45) continue;
      const dd = other.d - player.d;
      if (Math.abs(ds) < 6.0 && Math.abs(dd) < 7.5 && Math.abs(player.speed - other.speed) > 11) {
        this.lastWhooshSec = nowSec;
        triggeredPan = clamp(dd / 5.5, -0.9, 0.9);
      }
    }
    return triggeredPan !== null ? { pan: triggeredPan } : null;
  }
}
