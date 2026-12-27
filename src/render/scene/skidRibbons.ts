import * as THREE from 'three';
import type { RaceSimulation } from '../../sim/raceState';
import type { ActiveSurfaceKind } from '../../sim/types';
import { createSkidmarkMaterial, createTrailRibbonMaterial } from '../shaders';

type RaceCar = RaceSimulation['cars'][number];
type RacePose = ReturnType<RaceSimulation['getInterpolatedPose']>;

interface CarSkidTracker {
  active: boolean;
  prevLeft: THREE.Vector3;
  prevRight: THREE.Vector3;
}

const MAX_SKID_SEGMENTS = 360;
const MAX_RIBBON_CARS = 8;
const TRAIL_POINTS = 14;

/**
 * Zero-GC pooled additive ribbon mesh for twin glowing brake-light & boost-flame trails.
 */
class PooledRibbonSystem {
  readonly mesh: THREE.Mesh;
  readonly material: THREE.ShaderMaterial;
  private readonly geometry: THREE.BufferGeometry;
  private readonly maxCarSlots: number;
  private readonly pointsPerRibbon: number;
  private readonly totalRibbons: number;
  private readonly halfWidth: number;
  private readonly fadeRate: number;

  private readonly positions: Float32Array;
  private readonly alphas: Float32Array;
  private readonly ptsX: Float32Array;
  private readonly ptsY: Float32Array;
  private readonly ptsZ: Float32Array;
  private readonly ptsSideX: Float32Array;
  private readonly ptsSideY: Float32Array;
  private readonly ptsSideZ: Float32Array;
  private readonly ptsAlpha: Float32Array;
  private readonly slotCarIdx: Int16Array;
  private readonly slotSampleTimer: Float32Array;

  constructor(
    maxCarSlots: number,
    pointsPerRibbon: number,
    halfWidth: number,
    fadeRate: number,
    material: THREE.ShaderMaterial,
  ) {
    this.maxCarSlots = maxCarSlots;
    this.pointsPerRibbon = pointsPerRibbon;
    this.totalRibbons = maxCarSlots * 2;
    this.halfWidth = halfWidth;
    this.fadeRate = fadeRate;
    this.material = material;

    const totalSamples = this.totalRibbons * pointsPerRibbon;
    const totalVerts = totalSamples * 2;
    const totalIndices = this.totalRibbons * (pointsPerRibbon - 1) * 6;

    this.positions = new Float32Array(totalVerts * 3);
    this.alphas = new Float32Array(totalVerts);
    const uvs = new Float32Array(totalVerts * 2);
    const indices = new Uint16Array(totalIndices);

    let uvPtr = 0;
    let idxPtr = 0;
    for (let r = 0; r < this.totalRibbons; r++) {
      const baseVert = r * pointsPerRibbon * 2;
      for (let p = 0; p < pointsPerRibbon; p++) {
        const u = p / (pointsPerRibbon - 1);
        uvs[uvPtr++] = u;
        uvs[uvPtr++] = 0;
        uvs[uvPtr++] = u;
        uvs[uvPtr++] = 1;
        if (p < pointsPerRibbon - 1) {
          const v0 = baseVert + p * 2;
          const v1 = v0 + 1;
          const v2 = v0 + 2;
          const v3 = v0 + 3;
          indices[idxPtr++] = v0;
          indices[idxPtr++] = v1;
          indices[idxPtr++] = v2;
          indices[idxPtr++] = v1;
          indices[idxPtr++] = v3;
          indices[idxPtr++] = v2;
        }
      }
    }

    this.ptsX = new Float32Array(totalSamples);
    this.ptsY = new Float32Array(totalSamples);
    this.ptsZ = new Float32Array(totalSamples);
    this.ptsSideX = new Float32Array(totalSamples);
    this.ptsSideY = new Float32Array(totalSamples);
    this.ptsSideZ = new Float32Array(totalSamples);
    this.ptsAlpha = new Float32Array(totalSamples);
    this.slotCarIdx = new Int16Array(maxCarSlots);
    this.slotCarIdx.fill(-1);
    this.slotSampleTimer = new Float32Array(maxCarSlots);

    this.geometry = new THREE.BufferGeometry();
    const posAttr = new THREE.BufferAttribute(this.positions, 3);
    posAttr.setUsage(THREE.DynamicDrawUsage);
    const alphaAttr = new THREE.BufferAttribute(this.alphas, 1);
    alphaAttr.setUsage(THREE.DynamicDrawUsage);

    this.geometry.setAttribute('position', posAttr);
    this.geometry.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
    this.geometry.setAttribute('aAlpha', alphaAttr);
    this.geometry.setIndex(new THREE.BufferAttribute(indices, 1));

    this.mesh = new THREE.Mesh(this.geometry, this.material);
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = 4;
  }

  getAssignedCar(slotIdx: number): number {
    return this.slotCarIdx[slotIdx];
  }

  clearSlot(slotIdx: number): void {
    this.slotCarIdx[slotIdx] = -1;
    this.slotSampleTimer[slotIdx] = 0;
    const n = this.pointsPerRibbon;
    for (let side = 0; side < 2; side++) {
      const base = (slotIdx * 2 + side) * n;
      for (let p = 0; p < n; p++) {
        this.ptsAlpha[base + p] = 0;
      }
    }
  }

  private writeRibbonSample(
    idx: number,
    pos: THREE.Vector3,
    sideAxis: THREE.Vector3,
    alpha: number,
  ): void {
    this.ptsX[idx] = pos.x;
    this.ptsY[idx] = pos.y;
    this.ptsZ[idx] = pos.z;
    this.ptsSideX[idx] = sideAxis.x;
    this.ptsSideY[idx] = sideAxis.y;
    this.ptsSideZ[idx] = sideAxis.z;
    this.ptsAlpha[idx] = alpha;
  }

  private shiftRibbonTail(base: number): void {
    for (let p = this.pointsPerRibbon - 1; p >= 1; p--) {
      const dst = base + p;
      const src = dst - 1;
      this.ptsX[dst] = this.ptsX[src];
      this.ptsY[dst] = this.ptsY[src];
      this.ptsZ[dst] = this.ptsZ[src];
      this.ptsSideX[dst] = this.ptsSideX[src];
      this.ptsSideY[dst] = this.ptsSideY[src];
      this.ptsSideZ[dst] = this.ptsSideZ[src];
      this.ptsAlpha[dst] = this.ptsAlpha[src];
    }
  }

  private shouldResetSlot(
    slotIdx: number,
    carIndex: number,
    baseL: number,
    leftPos: THREE.Vector3,
  ): boolean {
    if (this.slotCarIdx[slotIdx] !== carIndex) return true;
    const dx = leftPos.x - this.ptsX[baseL];
    const dy = leftPos.y - this.ptsY[baseL];
    const dz = leftPos.z - this.ptsZ[baseL];
    return dx * dx + dy * dy + dz * dz > 196;
  }

  updateSlot(
    slotIdx: number,
    carIndex: number,
    leftPos: THREE.Vector3,
    rightPos: THREE.Vector3,
    leftSideAxis: THREE.Vector3,
    rightSideAxis: THREE.Vector3,
    emitAlpha: number,
    dt: number,
  ): void {
    if (slotIdx < 0 || slotIdx >= this.maxCarSlots) return;
    const n = this.pointsPerRibbon;
    const baseL = slotIdx * 2 * n;
    const baseR = baseL + n;

    if (this.shouldResetSlot(slotIdx, carIndex, baseL, leftPos)) {
      this.slotCarIdx[slotIdx] = carIndex;
      this.slotSampleTimer[slotIdx] = 0;
      for (let p = 0; p < n; p++) {
        this.writeRibbonSample(baseL + p, leftPos, leftSideAxis, 0);
        this.writeRibbonSample(baseR + p, rightPos, rightSideAxis, 0);
      }
      return;
    }

    if (dt <= 0) return;

    const decay = Math.exp(-dt * this.fadeRate);
    for (let p = 0; p < n; p++) {
      this.ptsAlpha[baseL + p] *= decay;
      this.ptsAlpha[baseR + p] *= decay;
    }

    this.slotSampleTimer[slotIdx] += dt;
    const dx1 = leftPos.x - this.ptsX[baseL + 1];
    const dy1 = leftPos.y - this.ptsY[baseL + 1];
    const dz1 = leftPos.z - this.ptsZ[baseL + 1];
    const movedSq = dx1 * dx1 + dy1 * dy1 + dz1 * dz1;

    if (this.slotSampleTimer[slotIdx] >= 0.015 || movedSq > 0.36) {
      this.slotSampleTimer[slotIdx] = 0;
      this.shiftRibbonTail(baseL);
      this.shiftRibbonTail(baseR);
    }

    this.writeRibbonSample(baseL, leftPos, leftSideAxis, emitAlpha);
    this.writeRibbonSample(baseR, rightPos, rightSideAxis, emitAlpha);
  }

  flush(): void {
    const n = this.pointsPerRibbon;
    const posArr = this.positions;
    const alphaArr = this.alphas;
    let vPtr = 0;
    let aPtr = 0;

    for (let r = 0; r < this.totalRibbons; r++) {
      const base = r * n;
      for (let p = 0; p < n; p++) {
        const idx = base + p;
        const frac = p / (n - 1);
        const fade = (1 - frac) * (1 - frac);
        const a = this.ptsAlpha[idx] * fade;
        const hw = a > 0.008 ? this.halfWidth * (1.0 - frac * 0.72) : 0;

        const px = this.ptsX[idx];
        const py = this.ptsY[idx];
        const pz = this.ptsZ[idx];
        const sx = this.ptsSideX[idx] * hw;
        const sy = this.ptsSideY[idx] * hw;
        const sz = this.ptsSideZ[idx] * hw;

        posArr[vPtr++] = px - sx;
        posArr[vPtr++] = py - sy;
        posArr[vPtr++] = pz - sz;
        posArr[vPtr++] = px + sx;
        posArr[vPtr++] = py + sy;
        posArr[vPtr++] = pz + sz;

        alphaArr[aPtr++] = a;
        alphaArr[aPtr++] = a;
      }
    }

    (this.geometry.getAttribute('position') as THREE.BufferAttribute).needsUpdate = true;
    (this.geometry.getAttribute('aAlpha') as THREE.BufferAttribute).needsUpdate = true;
  }

  dispose(): void {
    this.geometry.dispose();
    this.material.dispose();
  }
}

function getSkidColor(
  surface: ActiveSurfaceKind,
  intensity: number,
): { r: number; g: number; b: number; a: number } {
  if (surface === 'gravel') {
    return { r: 0.27, g: 0.14, b: 0.07, a: 0.44 + intensity * 0.34 };
  }
  if (surface === 'ice') {
    return { r: 0.78, g: 0.93, b: 1.0, a: 0.46 + intensity * 0.36 };
  }
  return { r: 0.06, g: 0.07, b: 0.1, a: 0.42 + intensity * 0.36 };
}

function shouldCarEmitSkid(
  car: RaceCar,
  simPhase: RaceSimulation['phase'],
  nearPlayer: boolean,
  speedMag: number,
): boolean {
  if (simPhase === 'countdown' || !nearPlayer || car.yOffset >= 0.08 || speedMag <= 8) {
    return false;
  }
  if (car.isDrifting || car.tireSlip > 0.55 || car.spinFactor > 0.25) return true;
  return car.activeSurface !== 'asphalt' && speedMag > 26 && Math.abs(car.slipAngle) > 0.08;
}

function computeSkidIntensity(car: RaceCar): number {
  const driftLevel = car.isDrifting ? 0.65 + Math.min(0.35, Math.abs(car.slipAngle) * 0.9) : 0;
  const looseLevel = car.activeSurface !== 'asphalt' ? 0.55 : 0;
  return Math.min(
    1,
    Math.max(driftLevel, (car.tireSlip - 0.45) * 1.4, car.spinFactor * 1.15, looseLevel),
  );
}

/**
 * Persistent ring-buffered tire skidmark system (360 quads, zero per-frame allocations).
 */
export class SkidmarkSystem {
  private mesh: THREE.Mesh | null = null;
  private geo: THREE.BufferGeometry | null = null;
  private mat: THREE.ShaderMaterial | null = null;
  private positions = new Float32Array(MAX_SKID_SEGMENTS * 4 * 3);
  private colors = new Float32Array(MAX_SKID_SEGMENTS * 4 * 4);
  private baseAlphas = new Float32Array(MAX_SKID_SEGMENTS);
  private ages = new Float32Array(MAX_SKID_SEGMENTS);
  private active = new Uint8Array(MAX_SKID_SEGMENTS);
  private cursor = 0;
  private trackers: CarSkidTracker[] = [];

  private tmpV1 = new THREE.Vector3();
  private tmpV2 = new THREE.Vector3();
  private tmpV3 = new THREE.Vector3();
  private tmpV4 = new THREE.Vector3();
  private tmpUp = new THREE.Vector3();
  private tmpRight = new THREE.Vector3();

  attach(scene: THREE.Scene, carCount: number): void {
    this.positions.fill(0);
    this.colors.fill(0);
    this.baseAlphas.fill(0);
    this.ages.fill(0);
    this.active.fill(0);
    this.cursor = 0;

    this.trackers = [];
    for (let i = 0; i < carCount; i++) {
      this.trackers.push({
        active: false,
        prevLeft: new THREE.Vector3(),
        prevRight: new THREE.Vector3(),
      });
    }

    const indices = new Uint16Array(MAX_SKID_SEGMENTS * 6);
    for (let q = 0; q < MAX_SKID_SEGMENTS; q++) {
      const b = q * 4;
      const o = q * 6;
      indices[o] = b;
      indices[o + 1] = b + 1;
      indices[o + 2] = b + 2;
      indices[o + 3] = b + 1;
      indices[o + 4] = b + 3;
      indices[o + 5] = b + 2;
    }

    this.geo = new THREE.BufferGeometry();
    const posAttr = new THREE.BufferAttribute(this.positions, 3);
    posAttr.setUsage(THREE.DynamicDrawUsage);
    const colAttr = new THREE.BufferAttribute(this.colors, 4);
    colAttr.setUsage(THREE.DynamicDrawUsage);
    this.geo.setAttribute('position', posAttr);
    this.geo.setAttribute('aColorAlpha', colAttr);
    this.geo.setIndex(new THREE.BufferAttribute(indices, 1));

    this.mat = createSkidmarkMaterial();
    this.mesh = new THREE.Mesh(this.geo, this.mat);
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = 2;
    scene.add(this.mesh);
  }

  dispose(scene: THREE.Scene): void {
    if (!this.mesh) return;
    scene.remove(this.mesh);
    this.geo?.dispose();
    this.mat?.dispose();
    this.mesh = null;
    this.geo = null;
    this.mat = null;
    this.trackers = [];
  }

  private emitSkidQuad(
    p0: THREE.Vector3,
    p1: THREE.Vector3,
    up: THREE.Vector3,
    fallbackRight: THREE.Vector3,
    halfWidth: number,
    r: number,
    g: number,
    b: number,
    alpha: number,
  ): void {
    const segDir = this.tmpV3.subVectors(p1, p0);
    const side = this.tmpV4.crossVectors(segDir, up);
    if (side.lengthSq() < 1e-6) {
      side.copy(fallbackRight);
    } else {
      side.normalize();
    }
    side.multiplyScalar(halfWidth);

    const slot = this.cursor;
    this.cursor = (this.cursor + 1) % MAX_SKID_SEGMENTS;

    const pBase = slot * 12;
    this.positions[pBase] = p0.x - side.x;
    this.positions[pBase + 1] = p0.y - side.y;
    this.positions[pBase + 2] = p0.z - side.z;

    this.positions[pBase + 3] = p0.x + side.x;
    this.positions[pBase + 4] = p0.y + side.y;
    this.positions[pBase + 5] = p0.z + side.z;

    this.positions[pBase + 6] = p1.x - side.x;
    this.positions[pBase + 7] = p1.y - side.y;
    this.positions[pBase + 8] = p1.z - side.z;

    this.positions[pBase + 9] = p1.x + side.x;
    this.positions[pBase + 10] = p1.y + side.y;
    this.positions[pBase + 11] = p1.z + side.z;

    const cBase = slot * 16;
    for (let v = 0; v < 4; v++) {
      const o = cBase + v * 4;
      this.colors[o] = r;
      this.colors[o + 1] = g;
      this.colors[o + 2] = b;
      this.colors[o + 3] = alpha;
    }

    this.baseAlphas[slot] = alpha;
    this.ages[slot] = 0;
    this.active[slot] = 1;
  }

  updateCar(
    carIdx: number,
    car: RaceCar,
    pose: RacePose,
    simPhase: RaceSimulation['phase'],
    nearPlayer: boolean,
    speedMag: number,
    dt: number,
  ): boolean {
    const tracker = this.trackers[carIdx];
    if (!tracker || dt <= 0) return false;

    if (!shouldCarEmitSkid(car, simPhase, nearPlayer, speedMag)) {
      tracker.active = false;
      return false;
    }

    const lift = 0.036;
    const rearDist = 1.32;
    const halfTrack = 0.88;
    const curL = this.tmpV1.set(
      pose.pos.x - pose.forward.x * rearDist - pose.right.x * halfTrack + pose.up.x * lift,
      pose.pos.y - pose.forward.y * rearDist - pose.right.y * halfTrack + pose.up.y * lift,
      pose.pos.z - pose.forward.z * rearDist - pose.right.z * halfTrack + pose.up.z * lift,
    );
    const curR = this.tmpV2.set(
      pose.pos.x - pose.forward.x * rearDist + pose.right.x * halfTrack + pose.up.x * lift,
      pose.pos.y - pose.forward.y * rearDist + pose.right.y * halfTrack + pose.up.y * lift,
      pose.pos.z - pose.forward.z * rearDist + pose.right.z * halfTrack + pose.up.z * lift,
    );

    if (!tracker.active) {
      tracker.active = true;
      tracker.prevLeft.copy(curL);
      tracker.prevRight.copy(curR);
      return false;
    }

    const stepSq = tracker.prevLeft.distanceToSquared(curL);
    if (stepSq > 42.0) {
      tracker.prevLeft.copy(curL);
      tracker.prevRight.copy(curR);
      return false;
    }
    if (stepSq < 0.22) return false;

    const intensity = computeSkidIntensity(car);
    const { r, g, b, a } = getSkidColor(car.activeSurface, intensity);
    this.tmpUp.set(pose.up.x, pose.up.y, pose.up.z);
    this.tmpRight.set(pose.right.x, pose.right.y, pose.right.z);
    const halfW = car.activeSurface === 'asphalt' ? 0.165 : 0.21;
    this.emitSkidQuad(tracker.prevLeft, curL, this.tmpUp, this.tmpRight, halfW, r, g, b, a);
    this.emitSkidQuad(tracker.prevRight, curR, this.tmpUp, this.tmpRight, halfW, r, g, b, a);
    tracker.prevLeft.copy(curL);
    tracker.prevRight.copy(curR);
    return true;
  }

  private setSegmentAlpha(slot: number, alpha: number): void {
    const cBase = slot * 16;
    this.colors[cBase + 3] = alpha;
    this.colors[cBase + 7] = alpha;
    this.colors[cBase + 11] = alpha;
    this.colors[cBase + 15] = alpha;
  }

  private updateSegmentFade(slot: number, dt: number, fadeStart: number, fadeSpan: number): void {
    this.ages[slot] += dt;
    const ringAge = (this.cursor - 1 - slot + MAX_SKID_SEGMENTS) % MAX_SKID_SEGMENTS;
    const ringFade = ringAge > fadeStart ? Math.max(0, 1 - (ringAge - fadeStart) / fadeSpan) : 1;
    const age = this.ages[slot];
    const timeFade = age > 9.0 ? Math.max(0, 1 - (age - 9.0) / 8.0) : 1;
    const effAlpha = this.baseAlphas[slot] * ringFade * timeFade;
    if (effAlpha <= 0.008) {
      this.active[slot] = 0;
      this.setSegmentAlpha(slot, 0);
    } else {
      this.setSegmentAlpha(slot, effAlpha);
    }
  }

  step(dt: number, emitted: boolean): void {
    if (!this.geo) return;
    let colorDirty = emitted;

    if (dt > 0) {
      const fadeStart = MAX_SKID_SEGMENTS * 0.68;
      const fadeSpan = MAX_SKID_SEGMENTS * 0.32;
      for (let q = 0; q < MAX_SKID_SEGMENTS; q++) {
        if (!this.active[q]) continue;
        this.updateSegmentFade(q, dt, fadeStart, fadeSpan);
        colorDirty = true;
      }
    }

    if (emitted) {
      (this.geo.getAttribute('position') as THREE.BufferAttribute).needsUpdate = true;
    }
    if (colorDirty) {
      (this.geo.getAttribute('aColorAlpha') as THREE.BufferAttribute).needsUpdate = true;
    }
  }
}

function computeTailRibbonAlpha(
  car: RaceCar,
  simPhase: RaceSimulation['phase'],
  speedMag: number,
  isNight: boolean,
): number {
  if (simPhase === 'countdown') {
    return car.braking ? 0.55 : 0;
  }
  if (car.braking) return 0.95;
  if (car.isDrifting && speedMag > 30) return 0.72;
  if (isNight && speedMag > 24) return 0.62;
  return 0;
}

function writeSymmetricRearPair(
  pose: RacePose,
  backDist: number,
  halfTrack: number,
  upLift: number,
  outL: THREE.Vector3,
  outR: THREE.Vector3,
): void {
  const bx = pose.pos.x - pose.forward.x * backDist + pose.up.x * upLift;
  const by = pose.pos.y - pose.forward.y * backDist + pose.up.y * upLift;
  const bz = pose.pos.z - pose.forward.z * backDist + pose.up.z * upLift;
  outL.set(
    bx - pose.right.x * halfTrack,
    by - pose.right.y * halfTrack,
    bz - pose.right.z * halfTrack,
  );
  outR.set(
    bx + pose.right.x * halfTrack,
    by + pose.right.y * halfTrack,
    bz + pose.right.z * halfTrack,
  );
}

function writeSymmetricCrossAxes(
  pose: RacePose,
  upWeight: number,
  rightWeight: number,
  outL: THREE.Vector3,
  outR: THREE.Vector3,
): void {
  outL
    .set(
      pose.up.x * upWeight + pose.right.x * rightWeight,
      pose.up.y * upWeight + pose.right.y * rightWeight,
      pose.up.z * upWeight + pose.right.z * rightWeight,
    )
    .normalize();
  outR
    .set(
      pose.up.x * upWeight - pose.right.x * rightWeight,
      pose.up.y * upWeight - pose.right.y * rightWeight,
      pose.up.z * upWeight - pose.right.z * rightWeight,
    )
    .normalize();
}

/**
 * Coordinates pooled glowing tail-light & boost-flame ribbons across up to 8 active cars.
 */
export class RaceRibbonManager {
  private tailRibbons: PooledRibbonSystem | null = null;
  private boostRibbons: PooledRibbonSystem | null = null;
  private slotByCar: Int8Array = new Int8Array(64);

  private tmpV1 = new THREE.Vector3();
  private tmpV2 = new THREE.Vector3();
  private tmpV3 = new THREE.Vector3();
  private tmpV4 = new THREE.Vector3();
  private tmpColorA = new THREE.Color('#00f5ff');
  private tmpColorB = new THREE.Color('#ffd43b');

  attach(scene: THREE.Scene, isNight: boolean): void {
    const tailMat = createTrailRibbonMaterial({
      color: '#ff2436',
      opacity: isNight ? 0.94 : 0.82,
      coreBoost: isNight ? 1.75 : 1.48,
    });
    this.tailRibbons = new PooledRibbonSystem(MAX_RIBBON_CARS, TRAIL_POINTS, 0.085, 4.8, tailMat);
    scene.add(this.tailRibbons.mesh);

    const boostMat = createTrailRibbonMaterial({
      color: '#00f5ff',
      opacity: 0.96,
      coreBoost: 1.9,
    });
    this.boostRibbons = new PooledRibbonSystem(MAX_RIBBON_CARS, TRAIL_POINTS, 0.16, 6.2, boostMat);
    scene.add(this.boostRibbons.mesh);
  }

  dispose(scene: THREE.Scene): void {
    if (this.tailRibbons) {
      scene.remove(this.tailRibbons.mesh);
      this.tailRibbons.dispose();
      this.tailRibbons = null;
    }
    if (this.boostRibbons) {
      scene.remove(this.boostRibbons.mesh);
      this.boostRibbons.dispose();
      this.boostRibbons = null;
    }
  }

  updateBoostShimmer(t: number): void {
    if (!this.boostRibbons) return;
    const shimmer = 0.5 + 0.5 * Math.sin(t * 24.0);
    this.boostRibbons.material.uniforms.uColor.value.lerpColors(
      this.tmpColorA,
      this.tmpColorB,
      shimmer * 0.55,
    );
  }

  private preserveNearbySlots(
    sim: RaceSimulation,
    p0: { x: number; y: number; z: number },
    humanCount: number,
  ): void {
    if (!this.tailRibbons || !this.boostRibbons) return;
    for (let s = humanCount; s < MAX_RIBBON_CARS; s++) {
      const assigned = this.tailRibbons.getAssignedCar(s);
      if (assigned < 0 || assigned >= sim.cars.length || this.slotByCar[assigned] !== -1) {
        continue;
      }
      const c = sim.cars[assigned];
      const dx = c.worldPos.x - p0.x;
      const dy = c.worldPos.y - p0.y;
      const dz = c.worldPos.z - p0.z;
      if (dx * dx + dy * dy + dz * dz < 110 * 110) {
        this.slotByCar[assigned] = s;
      } else {
        this.tailRibbons.clearSlot(s);
        this.boostRibbons.clearSlot(s);
      }
    }
  }

  private findNearestUnassignedCar(
    sim: RaceSimulation,
    p0: { x: number; y: number; z: number },
  ): number {
    let bestCar = -1;
    let bestDistSq = 90 * 90;
    for (let i = 0; i < sim.cars.length; i++) {
      if (this.slotByCar[i] !== -1) continue;
      const c = sim.cars[i];
      const dx = c.worldPos.x - p0.x;
      const dy = c.worldPos.y - p0.y;
      const dz = c.worldPos.z - p0.z;
      const dSq = dx * dx + dy * dy + dz * dz;
      if (dSq < bestDistSq) {
        bestDistSq = dSq;
        bestCar = i;
      }
    }
    return bestCar;
  }

  assignSlots(sim: RaceSimulation, humanPoses: RacePose[]): Int8Array {
    if (this.slotByCar.length < sim.cars.length) {
      this.slotByCar = new Int8Array(sim.cars.length);
    }
    this.slotByCar.fill(-1);
    if (!this.tailRibbons || !this.boostRibbons) return this.slotByCar;

    const p0 = humanPoses[0].pos;
    const humanCount = Math.min(sim.humanCars.length, MAX_RIBBON_CARS);
    for (let h = 0; h < humanCount; h++) {
      this.slotByCar[sim.humanCars[h].index] = h;
    }

    this.preserveNearbySlots(sim, p0, humanCount);

    for (let s = humanCount; s < MAX_RIBBON_CARS; s++) {
      if (this.tailRibbons.getAssignedCar(s) >= 0) continue;
      const bestCar = this.findNearestUnassignedCar(sim, p0);
      if (bestCar >= 0) {
        this.slotByCar[bestCar] = s;
      }
    }
    return this.slotByCar;
  }

  updateCar(
    carIdx: number,
    rSlot: number,
    car: RaceCar,
    pose: RacePose,
    simPhase: RaceSimulation['phase'],
    speedMag: number,
    isNight: boolean,
    dt: number,
  ): void {
    if (rSlot < 0 || !this.tailRibbons || !this.boostRibbons) return;

    const tailAlpha = computeTailRibbonAlpha(car, simPhase, speedMag, isNight);
    writeSymmetricRearPair(pose, 1.98, 0.66, 0.56, this.tmpV1, this.tmpV2);
    writeSymmetricCrossAxes(pose, 0.74, 0.67, this.tmpV3, this.tmpV4);
    this.tailRibbons.updateSlot(
      rSlot,
      carIdx,
      this.tmpV1,
      this.tmpV2,
      this.tmpV3,
      this.tmpV4,
      tailAlpha,
      dt,
    );

    const boostAlpha = simPhase !== 'countdown' && car.boostTimer > 0 ? 1.0 : 0.0;
    writeSymmetricRearPair(pose, 2.08, 0.36, 0.36, this.tmpV1, this.tmpV2);
    // Boost ribbons keep right-primary diagonal cross axes (flipped vs tail axes)
    this.tmpV3
      .set(
        pose.right.x * 0.82 + pose.up.x * 0.57,
        pose.right.y * 0.82 + pose.up.y * 0.57,
        pose.right.z * 0.82 + pose.up.z * 0.57,
      )
      .normalize();
    this.tmpV4
      .set(
        pose.right.x * 0.82 - pose.up.x * 0.57,
        pose.right.y * 0.82 - pose.up.y * 0.57,
        pose.right.z * 0.82 - pose.up.z * 0.57,
      )
      .normalize();
    this.boostRibbons.updateSlot(
      rSlot,
      carIdx,
      this.tmpV1,
      this.tmpV2,
      this.tmpV3,
      this.tmpV4,
      boostAlpha,
      dt,
    );
  }

  flush(): void {
    this.tailRibbons?.flush();
    this.boostRibbons?.flush();
  }
}
