import { detCos, detHypot3, detSin } from './detMath';
import type { TrackControlPoint, TrackDefinition, Vec3 } from './types';

export interface SplineSample {
  s: number;           // cumulative arc length [0, totalLength)
  pos: Vec3;           // centerline position on road surface
  tangent: Vec3;       // unit forward direction along track
  right: Vec3;         // unit rightward vector (banked)
  up: Vec3;            // unit upward surface normal (banked)
  flatRight: Vec3;     // unbanked horizontal right vector
  width: number;       // full road width (m)
  halfWidth: number;   // width / 2
  bank: number;        // radians (+ tilts right edge up)
  curvature: number;   // signed horizontal curvature (+ = left turn, - = right turn)
  slope: number;       // dy/ds
}

export interface TrackProjection {
  s: number;
  d: number;
  yOffset: number;
  sample: SplineSample;
}

function sub(a: Vec3, b: Vec3): Vec3 {
  return { x: a.x - b.x, y: a.y - b.y, z: a.z - b.z };
}

function add(a: Vec3, b: Vec3): Vec3 {
  return { x: a.x + b.x, y: a.y + b.y, z: a.z + b.z };
}

function scale(a: Vec3, k: number): Vec3 {
  return { x: a.x * k, y: a.y * k, z: a.z * k };
}

function dot(a: Vec3, b: Vec3): number {
  return a.x * b.x + a.y * b.y + a.z * b.z;
}

function cross(a: Vec3, b: Vec3): Vec3 {
  return {
    x: a.y * b.z - a.z * b.y,
    y: a.z * b.x - a.x * b.z,
    z: a.x * b.y - a.y * b.x,
  };
}

function len(a: Vec3): number {
  return detHypot3(a.x, a.y, a.z);
}

function normalize(a: Vec3): Vec3 {
  const l = len(a);
  if (l < 1e-8) return { x: 0, y: 1, z: 0 };
  return { x: a.x / l, y: a.y / l, z: a.z / l };
}

function catmullRom(p0: number, p1: number, p2: number, p3: number, t: number): number {
  const t2 = t * t;
  const t3 = t2 * t;
  return (
    0.5 *
    (2 * p1 +
      (-p0 + p2) * t +
      (2 * p0 - 5 * p1 + 4 * p2 - p3) * t2 +
      (-p0 + 3 * p1 - 3 * p2 + p3) * t3)
  );
}

function catmullRomVec(p0: Vec3, p1: Vec3, p2: Vec3, p3: Vec3, t: number): Vec3 {
  return {
    x: catmullRom(p0.x, p1.x, p2.x, p3.x, t),
    y: catmullRom(p0.y, p1.y, p2.y, p3.y, t),
    z: catmullRom(p0.z, p1.z, p2.z, p3.z, t),
  };
}

export class TrackSpline {
  readonly def: TrackDefinition;
  readonly samples: SplineSample[];
  readonly totalLength: number;
  readonly sampleStep: number;
  readonly sampleCount: number;
  readonly aiTargetSpeed: Float32Array;
  readonly aiIdealOffset: Float32Array;

  constructor(def: TrackDefinition, targetStepMeters = 1.5) {
    this.def = def;
    const pts = def.controlPoints;
    const n = pts.length;
    if (n < 4) {
      throw new Error(`Track ${def.id} must have at least 4 control points`);
    }

    // Step 1: dense oversampling along Catmull-Rom to measure true arc length
    const subPerSeg = 32;
    const rawCount = n * subPerSeg;
    const rawPos: Vec3[] = new Array(rawCount);
    const rawWidth: number[] = new Array(rawCount);
    const rawBank: number[] = new Array(rawCount);
    const rawArc: number[] = new Array(rawCount + 1);
    rawArc[0] = 0;

    const getPt = (idx: number): TrackControlPoint => pts[((idx % n) + n) % n];

    for (let i = 0; i < n; i++) {
      const p0 = getPt(i - 1);
      const p1 = getPt(i);
      const p2 = getPt(i + 1);
      const p3 = getPt(i + 2);
      const w0 = p0.width ?? def.defaultWidth;
      const w1 = p1.width ?? def.defaultWidth;
      const w2 = p2.width ?? def.defaultWidth;
      const w3 = p3.width ?? def.defaultWidth;
      const b0 = ((p0.bank ?? 0) * Math.PI) / 180;
      const b1 = ((p1.bank ?? 0) * Math.PI) / 180;
      const b2 = ((p2.bank ?? 0) * Math.PI) / 180;
      const b3 = ((p3.bank ?? 0) * Math.PI) / 180;

      for (let j = 0; j < subPerSeg; j++) {
        const idx = i * subPerSeg + j;
        const t = j / subPerSeg;
        rawPos[idx] = catmullRomVec(p0, p1, p2, p3, t);
        rawWidth[idx] = Math.max(10, catmullRom(w0, w1, w2, w3, t));
        rawBank[idx] = catmullRom(b0, b1, b2, b3, t);
      }
    }

    for (let i = 0; i < rawCount; i++) {
      const a = rawPos[i];
      const b = rawPos[(i + 1) % rawCount];
      rawArc[i + 1] = rawArc[i] + len(sub(b, a));
    }

    this.totalLength = rawArc[rawCount];
    this.sampleCount = Math.max(240, Math.round(this.totalLength / targetStepMeters));
    this.sampleStep = this.totalLength / this.sampleCount;

    // Step 2: resample uniformly by arc length
    const uniformPos: Vec3[] = new Array(this.sampleCount);
    const uniformWidth: number[] = new Array(this.sampleCount);
    const uniformBank: number[] = new Array(this.sampleCount);

    let cursor = 0;
    for (let i = 0; i < this.sampleCount; i++) {
      const targetS = i * this.sampleStep;
      while (cursor < rawCount - 1 && rawArc[cursor + 1] < targetS) {
        cursor++;
      }
      const s0 = rawArc[cursor];
      const s1 = rawArc[cursor + 1];
      const alpha = s1 > s0 ? (targetS - s0) / (s1 - s0) : 0;
      const nextIdx = (cursor + 1) % rawCount;
      const pA = rawPos[cursor];
      const pB = rawPos[nextIdx];
      uniformPos[i] = {
        x: pA.x + (pB.x - pA.x) * alpha,
        y: pA.y + (pB.y - pA.y) * alpha,
        z: pA.z + (pB.z - pA.z) * alpha,
      };
      uniformWidth[i] = rawWidth[cursor] + (rawWidth[nextIdx] - rawWidth[cursor]) * alpha;
      uniformBank[i] = rawBank[cursor] + (rawBank[nextIdx] - rawBank[cursor]) * alpha;
    }

    // Step 3: compute smooth frames (tangent, right, banked normal, curvature, slope)
    const worldUp: Vec3 = { x: 0, y: 1, z: 0 };
    const samples: SplineSample[] = new Array(this.sampleCount);

    for (let i = 0; i < this.sampleCount; i++) {
      const prev = uniformPos[(i - 1 + this.sampleCount) % this.sampleCount];
      const curr = uniformPos[i];
      const next = uniformPos[(i + 1) % this.sampleCount];
      const tangent = normalize(sub(next, prev));
      const flatRight = normalize(cross(tangent, worldUp));
      const flatUp = normalize(cross(flatRight, tangent));
      const bank = uniformBank[i];
      const cb = detCos(bank);
      const sb = detSin(bank);
      const right = normalize(add(scale(flatRight, cb), scale(flatUp, sb)));
      const up = normalize(sub(scale(flatUp, cb), scale(flatRight, sb)));
      const width = uniformWidth[i];

      samples[i] = {
        s: i * this.sampleStep,
        pos: curr,
        tangent,
        right,
        up,
        flatRight,
        width,
        halfWidth: width * 0.5,
        bank,
        curvature: 0,
        slope: tangent.y,
      };
    }

    // Compute signed horizontal curvature (+ = left turn, - = right turn) over a 2-sample window
    for (let i = 0; i < this.sampleCount; i++) {
      const tPrev = samples[(i - 2 + this.sampleCount) % this.sampleCount].tangent;
      const tNext = samples[(i + 2) % this.sampleCount].tangent;
      const dT = scale(sub(tNext, tPrev), 1 / (4 * this.sampleStep));
      // Left direction is -flatRight
      samples[i].curvature = -dot(dT, samples[i].flatRight);
    }

    this.samples = samples;

    // Step 4: precompute AI speed profile & smooth apex racing line
    this.aiTargetSpeed = new Float32Array(this.sampleCount);
    this.aiIdealOffset = new Float32Array(this.sampleCount);
    this.computeAiProfile();
  }

  private computeAiProfile(): void {
    const N = this.sampleCount;
    // Match real Weighty Arcade base mechanical tire grip envelope (individual cars scale by grip & aero)
    const maxLatAccel = 58.0;
    const maxSpeed = 102.0;

    // Raw curvature speed limit + banking boost
    for (let i = 0; i < N; i++) {
      const smp = this.samples[i];
      const absK = Math.abs(smp.curvature);
      // Banking helps when bank sign matches turn sign (+bank helps +curvature left turn)
      const helpfulBank = Math.max(0, Math.sign(smp.curvature) * smp.bank);
      const effectiveLat = maxLatAccel + helpfulBank * 42.0;
      const cornerSpeed = absK > 1e-4 ? Math.sqrt(effectiveLat / absK) : maxSpeed;
      this.aiTargetSpeed[i] = Math.min(maxSpeed, Math.max(38, cornerSpeed));

      // Ideal apex offset: hug inside of turn (-d for left turn, +d for right turn)
      const rawOffset = Math.max(-1, Math.min(1, -smp.curvature * 115)) * (smp.halfWidth * 0.68);
      this.aiIdealOffset[i] = rawOffset;
    }

    // Backward braking propagation pass (2 loops around closed track for wrap-around)
    const aiBrakeDecel = 46.0;
    for (let pass = 0; pass < 2; pass++) {
      for (let i = N - 1; i >= 0; i--) {
        const nextIdx = (i + 1) % N;
        const vNext = this.aiTargetSpeed[nextIdx];
        const vReachable = Math.sqrt(vNext * vNext + 2 * aiBrakeDecel * this.sampleStep);
        if (vReachable < this.aiTargetSpeed[i]) {
          this.aiTargetSpeed[i] = vReachable;
        }
      }
    }

    // Smooth the ideal lateral offset with a circular box filter so AI weaves gracefully
    const smoothed = new Float32Array(N);
    const radius = 8;
    for (let i = 0; i < N; i++) {
      let sum = 0;
      for (let k = -radius; k <= radius; k++) {
        sum += this.aiIdealOffset[(i + k + N) % N];
      }
      smoothed[i] = sum / (radius * 2 + 1);
    }
    this.aiIdealOffset.set(smoothed);
  }

  wrapS(s: number): number {
    const L = this.totalLength;
    return ((s % L) + L) % L;
  }

  /**
   * Zero-allocation scalar track sample for 120 Hz physics & headless replay verification
   * (returns bit-identical `halfWidth`, `bank`, `curvature`, `slope` without allocating Vec3 frames).
   */
  sampleScalarAtS(
    sRaw: number,
    out: { halfWidth: number; bank: number; curvature: number; slope: number },
  ): void {
    const s = this.wrapS(sRaw);
    const fIdx = s / this.sampleStep;
    const i0 = Math.floor(fIdx) % this.sampleCount;
    const i1 = (i0 + 1) % this.sampleCount;
    const a = fIdx - Math.floor(fIdx);
    const s0 = this.samples[i0];
    const s1 = this.samples[i1];
    out.halfWidth = (s0.width + (s1.width - s0.width) * a) * 0.5;
    out.bank = s0.bank + (s1.bank - s0.bank) * a;
    out.curvature = s0.curvature + (s1.curvature - s0.curvature) * a;
    out.slope = s0.slope + (s1.slope - s0.slope) * a;
  }

  sampleAtS(sRaw: number): SplineSample {
    const s = this.wrapS(sRaw);
    const fIdx = s / this.sampleStep;
    const i0 = Math.floor(fIdx) % this.sampleCount;
    const i1 = (i0 + 1) % this.sampleCount;
    const a = fIdx - Math.floor(fIdx);

    const s0 = this.samples[i0];
    const s1 = this.samples[i1];

    const pos: Vec3 = {
      x: s0.pos.x + (s1.pos.x - s0.pos.x) * a,
      y: s0.pos.y + (s1.pos.y - s0.pos.y) * a,
      z: s0.pos.z + (s1.pos.z - s0.pos.z) * a,
    };
    const tangent = normalize({
      x: s0.tangent.x + (s1.tangent.x - s0.tangent.x) * a,
      y: s0.tangent.y + (s1.tangent.y - s0.tangent.y) * a,
      z: s0.tangent.z + (s1.tangent.z - s0.tangent.z) * a,
    });
    const right = normalize({
      x: s0.right.x + (s1.right.x - s0.right.x) * a,
      y: s0.right.y + (s1.right.y - s0.right.y) * a,
      z: s0.right.z + (s1.right.z - s0.right.z) * a,
    });
    const up = normalize(cross(right, tangent));
    const flatRight = normalize({
      x: s0.flatRight.x + (s1.flatRight.x - s0.flatRight.x) * a,
      y: s0.flatRight.y + (s1.flatRight.y - s0.flatRight.y) * a,
      z: s0.flatRight.z + (s1.flatRight.z - s0.flatRight.z) * a,
    });
    const width = s0.width + (s1.width - s0.width) * a;

    return {
      s,
      pos,
      tangent,
      right,
      up,
      flatRight,
      width,
      halfWidth: width * 0.5,
      bank: s0.bank + (s1.bank - s0.bank) * a,
      curvature: s0.curvature + (s1.curvature - s0.curvature) * a,
      slope: s0.slope + (s1.slope - s0.slope) * a,
    };
  }

  getAiTargetAtS(sRaw: number): { speed: number; offset: number } {
    const s = this.wrapS(sRaw);
    const fIdx = s / this.sampleStep;
    const i0 = Math.floor(fIdx) % this.sampleCount;
    const i1 = (i0 + 1) % this.sampleCount;
    const a = fIdx - Math.floor(fIdx);
    return {
      speed: this.aiTargetSpeed[i0] + (this.aiTargetSpeed[i1] - this.aiTargetSpeed[i0]) * a,
      offset: this.aiIdealOffset[i0] + (this.aiIdealOffset[i1] - this.aiIdealOffset[i0]) * a,
    };
  }

  /**
   * Convert spline coordinates (s, d, yOffset) + relative heading psi into world-space pose.
   */
  toWorldPose(
    s: number,
    d: number,
    yOffset: number,
    psi: number,
  ): {
    sample: SplineSample;
    pos: Vec3;
    forward: Vec3;
    right: Vec3;
    up: Vec3;
  } {
    const sample = this.sampleAtS(s);
    const pos: Vec3 = {
      x: sample.pos.x + sample.right.x * d + sample.up.x * yOffset,
      y: sample.pos.y + sample.right.y * d + sample.up.y * yOffset,
      z: sample.pos.z + sample.right.z * d + sample.up.z * yOffset,
    };

    const cp = detCos(psi);
    const sp = detSin(psi);
    // +psi turns LEFT (-right)
    const forward = normalize({
      x: sample.tangent.x * cp - sample.right.x * sp,
      y: sample.tangent.y * cp - sample.right.y * sp,
      z: sample.tangent.z * cp - sample.right.z * sp,
    });
    const right = normalize({
      x: sample.right.x * cp + sample.tangent.x * sp,
      y: sample.right.y * cp + sample.tangent.y * sp,
      z: sample.right.z * cp + sample.tangent.z * sp,
    });
    const up = sample.up;

    return { sample, pos, forward, right, up };
  }

  /**
   * Signed forward distance from sA to sB along the closed loop in [-L/2, +L/2].
   */
  deltaS(sA: number, sB: number): number {
    const L = this.totalLength;
    let diff = this.wrapS(sB) - this.wrapS(sA);
    if (diff > L * 0.5) diff -= L;
    if (diff < -L * 0.5) diff += L;
    return diff;
  }

  /**
   * Geometric sanity validator used by automated fleet verification:
   * checks that non-adjacent segments never collide horizontally unless vertically separated by >= minBridgeClearance.
   */
  validateGeometry(minBridgeClearance = 8.0): {
    valid: boolean;
    minNonAdjacentDist: number;
    maxCurvature: number;
    maxSlope: number;
    issues: string[];
  } {
    const issues: string[] = [];
    const N = this.sampleCount;
    let minNonAdjacentDist = Infinity;
    let maxCurvature = 0;
    let maxSlope = 0;

    for (let i = 0; i < N; i++) {
      const s = this.samples[i];
      if (!Number.isFinite(s.pos.x) || !Number.isFinite(s.pos.y) || !Number.isFinite(s.pos.z)) {
        issues.push(`Non-finite spline sample at index ${i}`);
      }
      maxCurvature = Math.max(maxCurvature, Math.abs(s.curvature));
      maxSlope = Math.max(maxSlope, Math.abs(s.slope));
    }

    if (maxCurvature > 0.045) {
      issues.push(`Excessive curvature ${maxCurvature.toFixed(4)} (min radius ${(1 / maxCurvature).toFixed(1)}m)`);
    }
    if (maxSlope > 0.32) {
      issues.push(`Excessive slope grade ${(maxSlope * 100).toFixed(1)}%`);
    }

    const skipSamples = Math.ceil(65 / this.sampleStep);
    const stride = 2;
    for (let i = 0; i < N; i += stride) {
      const a = this.samples[i];
      for (let j = i + skipSamples; j < N; j += stride) {
        const circularGap = Math.min(j - i, N - (j - i));
        if (circularGap < skipSamples) continue;
        const b = this.samples[j];
        const horizDist = Math.hypot(a.pos.x - b.pos.x, a.pos.z - b.pos.z);
        const minClear = a.halfWidth + b.halfWidth + 4.0;
        if (horizDist < minClear) {
          const vertDist = Math.abs(a.pos.y - b.pos.y);
          if (vertDist < minBridgeClearance) {
            issues.push(
              `Track self-overlap between s=${a.s.toFixed(0)}m and s=${b.s.toFixed(0)}m ` +
                `(horiz=${horizDist.toFixed(1)}m < ${minClear.toFixed(1)}m, vert=${vertDist.toFixed(1)}m)`,
            );
          }
        }
        if (horizDist < minNonAdjacentDist) {
          minNonAdjacentDist = horizDist;
        }
      }
    }

    return {
      valid: issues.length === 0,
      minNonAdjacentDist,
      maxCurvature,
      maxSlope,
      issues,
    };
  }
}
