import * as THREE from 'three';
import type { RaceSimulation } from '../../sim/raceState';
import type { ActiveSurfaceKind, TrackThemePalette, WeatherKind } from '../../sim/types';
import { createArcadeFacetMaterial } from '../shaders';

type RaceCar = RaceSimulation['cars'][number];
type RacePose = ReturnType<RaceSimulation['getInterpolatedPose']>;

interface SmokeParticle {
  active: boolean;
  pos: THREE.Vector3;
  vel: THREE.Vector3;
  age: number;
  life: number;
  size: number;
  kind: 'smoke' | 'gravel' | 'snow';
  color: THREE.Color;
}

interface SparkParticle {
  active: boolean;
  pos: THREE.Vector3;
  vel: THREE.Vector3;
  age: number;
  life: number;
  size: number;
  color: THREE.Color;
}

const MAX_SMOKE_PARTICLES = 280;
const MAX_SPARK_PARTICLES = 140; // Total MAX_PARTICLES = 420

function wrapSignedSpan(v: number, span: number): number {
  return (((v % span) + span) % span) - span * 0.5;
}

function computeTireSmokeProb(car: RaceCar, spinning: boolean, looseSurface: boolean): number {
  if (spinning) return 0.94;
  if (car.isPlayer) {
    if (car.isDrifting || car.tireSlip > 0.52) return 0.86;
    return looseSurface ? 0.62 : 0.72;
  }
  return looseSurface ? 0.28 : 0.32;
}

function pickTireSmokeStyle(
  surface: ActiveSurfaceKind,
  isNight: boolean,
): { kind: SmokeParticle['kind']; colorHex: string } {
  if (surface === 'gravel') {
    return { kind: 'gravel', colorHex: Math.random() < 0.5 ? '#d98c4e' : '#b86430' };
  }
  if (surface === 'ice') {
    return { kind: 'snow', colorHex: Math.random() < 0.5 ? '#e6f8ff' : '#b6e8ff' };
  }
  return { kind: 'smoke', colorHex: isNight ? '#c8daff' : '#eef5ff' };
}

function computeSmokeProfile(
  spinning: boolean,
  looseSurface: boolean,
  kind: SmokeParticle['kind'],
): {
  offsetBack: number;
  backKick: number;
  spread: number;
  upBase: number;
  upRand: number;
  life: number;
  baseSize: number;
} {
  const isGravel = kind === 'gravel';
  return {
    offsetBack: spinning ? (Math.random() - 0.5) * 2.5 : -1.42,
    backKick: isGravel ? 5.5 : 2.8,
    spread: spinning ? 5.2 : 3.2,
    upBase: isGravel ? 3.2 : 1.9,
    upRand: looseSurface ? 3.0 : 2.1,
    life: spinning ? 0.62 : kind === 'smoke' ? 0.56 : 0.46,
    baseSize: spinning ? 0.82 : looseSurface ? 0.6 : 0.54,
  };
}

function isCarEmittingTireSmoke(
  car: RaceCar,
  speedMag: number,
  spinning: boolean,
  looseSurface: boolean,
): boolean {
  if (spinning || looseSurface) return true;
  if (car.isDrifting && Math.abs(car.slipAngle) > 0.13) return true;
  return car.tireSlip > 0.54 && speedMag > 18;
}

function applySmokeParticleDrag(
  p: SmokeParticle,
  dt: number,
  dragSmoke: number,
  dragGravel: number,
  dragSnow: number,
): void {
  p.pos.addScaledVector(p.vel, dt);
  if (p.kind === 'smoke') {
    p.vel.x *= dragSmoke;
    p.vel.z *= dragSmoke;
    p.vel.y = p.vel.y * dragSmoke + 1.45 * dt;
  } else if (p.kind === 'gravel') {
    p.vel.x *= dragGravel;
    p.vel.z *= dragGravel;
    p.vel.y -= 8.2 * dt;
  } else {
    p.vel.x *= dragSnow;
    p.vel.z *= dragSnow;
    p.vel.y -= 3.2 * dt;
  }
}

/**
 * 2-pool zero-GC instanced particle system (280 volumetric smoke/roost/snow + 140 bloom sparks).
 */
export class RaceParticleSystem {
  private smokeParticles: SmokeParticle[] = [];
  private smokeMesh: THREE.InstancedMesh | null = null;
  private smokeCursor = 0;

  private sparkParticles: SparkParticle[] = [];
  private sparkMesh: THREE.InstancedMesh | null = null;
  private sparkCursor = 0;

  private dummy = new THREE.Object3D();
  private tmpLook = new THREE.Vector3();

  constructor() {
    for (let i = 0; i < MAX_SMOKE_PARTICLES; i++) {
      this.smokeParticles.push({
        active: false,
        pos: new THREE.Vector3(),
        vel: new THREE.Vector3(),
        age: 0,
        life: 0.5,
        size: 0.4,
        kind: 'smoke',
        color: new THREE.Color('#ffffff'),
      });
    }
    for (let i = 0; i < MAX_SPARK_PARTICLES; i++) {
      this.sparkParticles.push({
        active: false,
        pos: new THREE.Vector3(),
        vel: new THREE.Vector3(),
        age: 0,
        life: 0.25,
        size: 0.25,
        color: new THREE.Color('#ffdd66'),
      });
    }
  }

  attach(scene: THREE.Scene, theme: TrackThemePalette): void {
    const zeroMat = new THREE.Matrix4().makeScale(0, 0, 0);
    const initColor = new THREE.Color('#ffffff');

    const smokeGeo = new THREE.IcosahedronGeometry(0.46, 0);
    const smokeMat = createArcadeFacetMaterial(theme, {
      color: '#ffffff',
      transparent: true,
      opacity: 0.78,
      depthWrite: false,
      specStrength: 0.14,
      rimStrength: 0.3,
    });
    this.smokeMesh = new THREE.InstancedMesh(smokeGeo, smokeMat, MAX_SMOKE_PARTICLES);
    this.smokeMesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.smokeMesh.frustumCulled = false;
    this.smokeCursor = 0;
    for (let i = 0; i < MAX_SMOKE_PARTICLES; i++) {
      this.smokeParticles[i].active = false;
      this.smokeMesh.setMatrixAt(i, zeroMat);
      this.smokeMesh.setColorAt(i, initColor);
    }
    this.smokeMesh.instanceMatrix.needsUpdate = true;
    if (this.smokeMesh.instanceColor) this.smokeMesh.instanceColor.needsUpdate = true;
    scene.add(this.smokeMesh);

    const sparkGeo = new THREE.BoxGeometry(0.052, 0.052, 0.84);
    const sparkMat = new THREE.MeshBasicMaterial({
      color: '#ffffff',
      transparent: true,
      opacity: 0.96,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
    });
    this.sparkMesh = new THREE.InstancedMesh(sparkGeo, sparkMat, MAX_SPARK_PARTICLES);
    this.sparkMesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.sparkMesh.frustumCulled = false;
    this.sparkCursor = 0;
    for (let i = 0; i < MAX_SPARK_PARTICLES; i++) {
      this.sparkParticles[i].active = false;
      this.sparkMesh.setMatrixAt(i, zeroMat);
      this.sparkMesh.setColorAt(i, initColor);
    }
    this.sparkMesh.instanceMatrix.needsUpdate = true;
    if (this.sparkMesh.instanceColor) this.sparkMesh.instanceColor.needsUpdate = true;
    scene.add(this.sparkMesh);
  }

  dispose(scene: THREE.Scene): void {
    if (this.smokeMesh) {
      scene.remove(this.smokeMesh);
      this.smokeMesh.geometry.dispose();
      (this.smokeMesh.material as THREE.Material).dispose();
      this.smokeMesh.dispose();
      this.smokeMesh = null;
    }
    if (this.sparkMesh) {
      scene.remove(this.sparkMesh);
      this.sparkMesh.geometry.dispose();
      (this.sparkMesh.material as THREE.Material).dispose();
      this.sparkMesh.dispose();
      this.sparkMesh = null;
    }
  }

  private spawnSmoke(
    x: number,
    y: number,
    z: number,
    vx: number,
    vy: number,
    vz: number,
    life: number,
    size: number,
    kind: SmokeParticle['kind'],
    hex: string,
  ): void {
    const p = this.smokeParticles[this.smokeCursor];
    this.smokeCursor = (this.smokeCursor + 1) % MAX_SMOKE_PARTICLES;
    p.active = true;
    p.pos.set(x, y, z);
    p.vel.set(vx, vy, vz);
    p.age = 0;
    p.life = life;
    p.size = size;
    p.kind = kind;
    p.color.set(hex);
  }

  private spawnSpark(
    x: number,
    y: number,
    z: number,
    vx: number,
    vy: number,
    vz: number,
    life: number,
    size: number,
    hex: string,
  ): void {
    const p = this.sparkParticles[this.sparkCursor];
    this.sparkCursor = (this.sparkCursor + 1) % MAX_SPARK_PARTICLES;
    p.active = true;
    p.pos.set(x, y, z);
    p.vel.set(vx, vy, vz);
    p.age = 0;
    p.life = life;
    p.size = size;
    p.color.set(hex);
  }

  private emitTireSmoke(car: RaceCar, pose: RacePose, speedMag: number, isNight: boolean): void {
    if (car.yOffset >= 0.14) return;
    const spinning = car.spinFactor > 0.35;
    const looseSurface = car.activeSurface !== 'asphalt' && speedMag > 18;
    if (!isCarEmittingTireSmoke(car, speedMag, spinning, looseSurface)) return;
    if (Math.random() >= computeTireSmokeProb(car, spinning, looseSurface)) return;

    const { kind, colorHex } = pickTireSmokeStyle(car.activeSurface, isNight);
    const tireSide = Math.random() < 0.5 ? -0.88 : 0.88;
    const prof = computeSmokeProfile(spinning, looseSurface, kind);

    this.spawnSmoke(
      pose.pos.x +
        pose.forward.x * prof.offsetBack +
        pose.right.x * tireSide +
        (Math.random() - 0.5) * 0.45,
      pose.pos.y + 0.24,
      pose.pos.z +
        pose.forward.z * prof.offsetBack +
        pose.right.z * tireSide +
        (Math.random() - 0.5) * 0.45,
      -pose.forward.x * prof.backKick + (Math.random() - 0.5) * prof.spread,
      prof.upBase + Math.random() * prof.upRand,
      -pose.forward.z * prof.backKick + (Math.random() - 0.5) * prof.spread,
      prof.life,
      prof.baseSize + car.tireSlip * 0.26,
      kind,
      colorHex,
    );
  }

  private emitWallScrapeSparks(car: RaceCar, pose: RacePose): void {
    if (car.wallScraping <= 0.25) return;
    const burst = car.isPlayer ? 3 : 1;
    const wallSign = Math.sign(car.d) || 1;
    for (let s = 0; s < burst; s++) {
      if (Math.random() > 0.85) continue;
      const r = Math.random();
      const sparkHex = r < 0.45 ? '#fff2aa' : r < 0.72 ? '#ffdd66' : '#ff6611';
      this.spawnSpark(
        pose.pos.x + pose.right.x * wallSign * 1.02 + (Math.random() - 0.5) * 0.4,
        pose.pos.y + 0.42 + Math.random() * 0.25,
        pose.pos.z + pose.right.z * wallSign * 1.02 + (Math.random() - 0.5) * 0.4,
        -pose.forward.x * (12 + Math.random() * 9) -
          pose.right.x * wallSign * (2.5 + Math.random() * 4),
        3.4 + Math.random() * 5.2,
        -pose.forward.z * (12 + Math.random() * 9) -
          pose.right.z * wallSign * (2.5 + Math.random() * 4),
        0.22 + Math.random() * 0.14,
        0.34 + Math.random() * 0.16,
        sparkHex,
      );
    }
  }

  private emitSmashGateDebris(car: RaceCar, pose: RacePose): void {
    if (car.smashImpulse <= 0.78) return;
    const count = car.isPlayer ? 14 : 6;
    for (let k = 0; k < count; k++) {
      const hex = k % 3 === 0 ? '#00f5ff' : k % 3 === 1 ? '#ffea00' : '#ff5400';
      this.spawnSpark(
        pose.pos.x + pose.forward.x * 1.4 + (Math.random() - 0.5) * 2.4,
        pose.pos.y + 0.9 + Math.random() * 1.2,
        pose.pos.z + pose.forward.z * 1.4 + (Math.random() - 0.5) * 2.4,
        pose.forward.x * (8 + Math.random() * 14) + (Math.random() - 0.5) * 14,
        4.5 + Math.random() * 8.5,
        pose.forward.z * (8 + Math.random() * 14) + (Math.random() - 0.5) * 14,
        0.42 + Math.random() * 0.28,
        0.46 + Math.random() * 0.28,
        hex,
      );
    }
  }

  private emitPuddleAndPadVfx(car: RaceCar, pose: RacePose, speedMag: number): void {
    if (car.inPuddle && speedMag > 16 && Math.random() < (car.isPlayer ? 0.92 : 0.4)) {
      const side = Math.random() < 0.5 ? -0.95 : 0.95;
      this.spawnSmoke(
        pose.pos.x + pose.right.x * side,
        pose.pos.y + 0.3,
        pose.pos.z + pose.right.z * side,
        -pose.forward.x * 4.5 + pose.right.x * side * (4.5 + Math.random() * 3.5),
        3.8 + Math.random() * 3.6,
        -pose.forward.z * 4.5 + pose.right.z * side * (4.5 + Math.random() * 3.5),
        0.44,
        0.68,
        'snow',
        '#7ce8ff',
      );
    }
    if (car.padBoostTimer > 0 && Math.random() < (car.isPlayer ? 0.82 : 0.25)) {
      this.spawnSpark(
        pose.pos.x - pose.forward.x * 1.9 + (Math.random() - 0.5) * 0.9,
        pose.pos.y + 0.35 + Math.random() * 0.25,
        pose.pos.z - pose.forward.z * 1.9 + (Math.random() - 0.5) * 0.9,
        -pose.forward.x * (16 + Math.random() * 10) + (Math.random() - 0.5) * 3.0,
        1.4 + Math.random() * 2.2,
        -pose.forward.z * (16 + Math.random() * 10) + (Math.random() - 0.5) * 3.0,
        0.22,
        0.36,
        Math.random() < 0.65 ? '#00f5ff' : '#ffea00',
      );
    }
  }

  private emitCollisionSparks(car: RaceCar, pose: RacePose): void {
    if (car.collisionImpulse <= 0.16) return;
    const burst = car.isPlayer ? 5 : 2;
    for (let s = 0; s < burst; s++) {
      const ang = Math.random() * Math.PI * 2;
      const spd = 7 + Math.random() * 11;
      const sparkHex = Math.random() < 0.5 ? '#ffdd66' : '#ff6611';
      this.spawnSpark(
        pose.pos.x + (Math.random() - 0.5) * 1.2,
        pose.pos.y + 0.52,
        pose.pos.z + (Math.random() - 0.5) * 1.6,
        Math.cos(ang) * spd - pose.forward.x * 5,
        4.2 + Math.random() * 5.5,
        Math.sin(ang) * spd - pose.forward.z * 5,
        0.24 + Math.random() * 0.14,
        0.38 + Math.random() * 0.18,
        sparkHex,
      );
    }
  }

  private emitBoostAndDriftSparks(car: RaceCar, pose: RacePose): void {
    if (car.boostTimer > 0 && Math.random() < (car.isPlayer ? 0.72 : 0.22)) {
      const pipeSide = Math.random() < 0.5 ? -0.36 : 0.36;
      this.spawnSpark(
        pose.pos.x - pose.forward.x * 2.08 + pose.right.x * pipeSide,
        pose.pos.y + 0.36,
        pose.pos.z - pose.forward.z * 2.08 + pose.right.z * pipeSide,
        -pose.forward.x * (14 + Math.random() * 10) + (Math.random() - 0.5) * 3.5,
        1.4 + Math.random() * 2.4,
        -pose.forward.z * (14 + Math.random() * 10) + (Math.random() - 0.5) * 3.5,
        0.18 + Math.random() * 0.1,
        0.3,
        Math.random() < 0.55 ? '#00f5ff' : '#ffd43b',
      );
      return;
    }

    const deepAsphaltDrift =
      car.isPlayer &&
      car.isDrifting &&
      car.driftTime > 0.55 &&
      car.activeSurface === 'asphalt' &&
      car.yOffset < 0.08;
    if (deepAsphaltDrift && Math.random() < 0.34) {
      this.spawnSpark(
        pose.pos.x - pose.forward.x * 1.65 + (Math.random() - 0.5) * 1.1,
        pose.pos.y + 0.14,
        pose.pos.z - pose.forward.z * 1.65 + (Math.random() - 0.5) * 1.1,
        -pose.forward.x * (9 + Math.random() * 6) + (Math.random() - 0.5) * 3,
        1.6 + Math.random() * 2.4,
        -pose.forward.z * (9 + Math.random() * 6) + (Math.random() - 0.5) * 3,
        0.16 + Math.random() * 0.08,
        0.22,
        '#ffdd66',
      );
    }
  }

  private emitHoodDamageSmoke(car: RaceCar, pose: RacePose): void {
    // Progressive visible hood damage: white steam (< 85%), gray smoke (< 60%), dark plume + embers (< 38%)
    if (car.health >= 0.85) return;
    const isCritical = car.health < 0.38;
    const isModerate = car.health < 0.6;
    const smokeProb = isCritical
      ? car.isPlayer
        ? 0.88
        : 0.38
      : isModerate
        ? car.isPlayer
          ? 0.56
          : 0.22
        : car.isPlayer
          ? 0.3
          : 0.1;
    if (Math.random() < smokeProb) {
      const hex = isCritical ? '#2d3340' : isModerate ? '#94a3b8' : '#e2edf7';
      this.spawnSmoke(
        pose.pos.x + pose.forward.x * 1.25 + (Math.random() - 0.5) * 0.55,
        pose.pos.y + 0.78,
        pose.pos.z + pose.forward.z * 1.25 + (Math.random() - 0.5) * 0.55,
        -pose.forward.x * 1.8 + (Math.random() - 0.5) * 1.5,
        2.6 + Math.random() * 2.0,
        -pose.forward.z * 1.8 + (Math.random() - 0.5) * 1.5,
        isCritical ? 0.58 : 0.48,
        isCritical ? 0.7 : isModerate ? 0.5 : 0.38,
        'smoke',
        hex,
      );
    }
    if (isCritical && Math.random() < (car.isPlayer ? 0.58 : 0.2)) {
      this.spawnSpark(
        pose.pos.x + pose.forward.x * 1.3 + (Math.random() - 0.5) * 0.75,
        pose.pos.y + 0.74,
        pose.pos.z + pose.forward.z * 1.3 + (Math.random() - 0.5) * 0.75,
        -pose.forward.x * 7.2 + (Math.random() - 0.5) * 4.5,
        3.2 + Math.random() * 3.8,
        -pose.forward.z * 7.2 + (Math.random() - 0.5) * 4.5,
        0.24,
        0.28,
        Math.random() < 0.5 ? '#ff5511' : '#ffdd44',
      );
    }
  }

  private emitDamageAndRepairVfx(car: RaceCar, pose: RacePose): void {
    // Rising neon-emerald sparkles while driving through the Pit Repair Strip (or on 100% completion!)
    const repairing = car.inPitRepair && car.health < 0.999;
    if ((repairing || car.pitRepairFlash > 0.25) && Math.random() < (car.isPlayer ? 0.92 : 0.38)) {
      const burst = car.pitRepairFlash > 0.72 ? 5 : 2;
      for (let i = 0; i < burst; i++) {
        const ang = Math.random() * Math.PI * 2;
        const rad = 0.75 + Math.random() * 0.85;
        this.spawnSpark(
          pose.pos.x + Math.cos(ang) * rad,
          pose.pos.y + 0.35 + Math.random() * 0.65,
          pose.pos.z + Math.sin(ang) * rad,
          pose.forward.x * 2.5 + (Math.random() - 0.5) * 2.4,
          4.4 + Math.random() * 4.8,
          pose.forward.z * 2.5 + (Math.random() - 0.5) * 2.4,
          0.34 + Math.random() * 0.16,
          0.34 + Math.random() * 0.16,
          Math.random() < 0.65 ? '#00ff99' : '#66ffd9',
        );
      }
      return;
    }

    // Immediate fiery burst on the exact frame a damaging hit lands
    if (car.damageCooldown > 0.24 && Math.random() < (car.isPlayer ? 0.9 : 0.4)) {
      this.spawnSpark(
        pose.pos.x + pose.forward.x * 1.15 + (Math.random() - 0.5) * 0.9,
        pose.pos.y + 0.62,
        pose.pos.z + pose.forward.z * 1.15 + (Math.random() - 0.5) * 0.9,
        -pose.forward.x * 6.0 + (Math.random() - 0.5) * 8.0,
        4.0 + Math.random() * 4.0,
        -pose.forward.z * 6.0 + (Math.random() - 0.5) * 8.0,
        0.26,
        0.34,
        '#ff8822',
      );
    }

    this.emitHoodDamageSmoke(car, pose);
  }

  emitCarVfx(car: RaceCar, pose: RacePose, speedMag: number, isNight: boolean): void {
    this.emitTireSmoke(car, pose, speedMag, isNight);
    this.emitWallScrapeSparks(car, pose);
    this.emitSmashGateDebris(car, pose);
    this.emitPuddleAndPadVfx(car, pose, speedMag);
    this.emitCollisionSparks(car, pose);
    this.emitBoostAndDriftSparks(car, pose);
    this.emitDamageAndRepairVfx(car, pose);
  }

  private stepSmokePool(dt: number): void {
    if (!this.smokeMesh) return;
    const dummy = this.dummy;
    let dirty = false;
    const dragSmoke = Math.exp(-dt * 2.2);
    const dragGravel = Math.exp(-dt * 1.1);
    const dragSnow = Math.exp(-dt * 1.8);

    for (let i = 0; i < MAX_SMOKE_PARTICLES; i++) {
      const p = this.smokeParticles[i];
      if (!p.active) continue;
      dirty = true;
      p.age += dt;
      if (p.age >= p.life) {
        p.active = false;
        dummy.scale.set(0, 0, 0);
        dummy.updateMatrix();
        this.smokeMesh.setMatrixAt(i, dummy.matrix);
        continue;
      }

      applySmokeParticleDrag(p, dt, dragSmoke, dragGravel, dragSnow);
      const t = p.age / p.life;
      const grow = p.kind === 'gravel' ? 0.65 + t * 0.55 : 0.52 + Math.sqrt(t) * 1.32;
      const fadeOut = t > 0.72 ? (1.0 - t) / 0.28 : 1.0;
      const sc = p.size * grow * fadeOut;

      dummy.position.copy(p.pos);
      dummy.rotation.set(p.age * 3.1 + i * 0.3, p.age * 2.4 + i * 0.7, p.age * 1.5);
      dummy.scale.set(sc, sc * (p.kind === 'smoke' ? 0.88 : 1.0), sc);
      dummy.updateMatrix();
      this.smokeMesh.setMatrixAt(i, dummy.matrix);
      this.smokeMesh.setColorAt(i, p.color);
    }

    if (dirty) {
      this.smokeMesh.instanceMatrix.needsUpdate = true;
      if (this.smokeMesh.instanceColor) this.smokeMesh.instanceColor.needsUpdate = true;
    }
  }

  private stepSparkPool(dt: number): void {
    if (!this.sparkMesh) return;
    const dummy = this.dummy;
    let dirty = false;
    const dragSpark = Math.exp(-dt * 1.4);

    for (let i = 0; i < MAX_SPARK_PARTICLES; i++) {
      const p = this.sparkParticles[i];
      if (!p.active) continue;
      dirty = true;
      p.age += dt;
      if (p.age >= p.life) {
        p.active = false;
        dummy.scale.set(0, 0, 0);
        dummy.updateMatrix();
        this.sparkMesh.setMatrixAt(i, dummy.matrix);
        continue;
      }

      p.pos.addScaledVector(p.vel, dt);
      p.vel.x *= dragSpark;
      p.vel.z *= dragSpark;
      p.vel.y -= 15.0 * dt;

      const fade = 1.0 - p.age / p.life;
      const spd = p.vel.length();
      const stretch = Math.min(2.8, 0.45 + spd * 0.068);
      const thickness = p.size * (0.35 + 0.65 * fade);

      dummy.position.copy(p.pos);
      this.tmpLook.copy(p.pos).add(p.vel);
      dummy.lookAt(this.tmpLook);
      dummy.scale.set(thickness, thickness, p.size * stretch * (0.35 + 0.65 * fade));
      dummy.updateMatrix();
      this.sparkMesh.setMatrixAt(i, dummy.matrix);
      this.sparkMesh.setColorAt(i, p.color);
    }

    if (dirty) {
      this.sparkMesh.instanceMatrix.needsUpdate = true;
      if (this.sparkMesh.instanceColor) this.sparkMesh.instanceColor.needsUpdate = true;
    }
  }

  step(dt: number): void {
    if (dt <= 0) return;
    this.stepSmokePool(dt);
    this.stepSparkPool(dt);
  }
}

/**
 * Lightweight atmospheric weather field (snow, desert dust, neon rain — 1 instanced draw call).
 */
export class WeatherFieldSystem {
  private mesh: THREE.InstancedMesh | null = null;
  private kind: WeatherKind = 'clear';
  private offsets: Float32Array = new Float32Array(0);
  private dummy = new THREE.Object3D();

  setup(scene: THREE.Scene, kind: WeatherKind): void {
    this.kind = kind;
    if (kind === 'clear') return;
    const count = 180;
    const geo =
      kind === 'neon-rain'
        ? new THREE.BoxGeometry(0.05, 1.35, 0.05)
        : kind === 'snow'
          ? new THREE.OctahedronGeometry(0.14, 0)
          : new THREE.OctahedronGeometry(0.11, 0);
    const mat = new THREE.MeshBasicMaterial({
      color: kind === 'snow' ? '#eef8ff' : kind === 'neon-rain' ? '#70f8ff' : '#ffd599',
      transparent: true,
      opacity: kind === 'neon-rain' ? 0.45 : kind === 'snow' ? 0.78 : 0.42,
      depthWrite: false,
    });
    this.mesh = new THREE.InstancedMesh(geo, mat, count);
    this.mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.offsets = new Float32Array(count * 3);
    for (let i = 0; i < count; i++) {
      this.offsets[i * 3] = (Math.random() - 0.5) * 64;
      this.offsets[i * 3 + 1] = Math.random() * 24;
      this.offsets[i * 3 + 2] = (Math.random() - 0.5) * 64;
    }
    scene.add(this.mesh);
  }

  update(anchor: THREE.Vector3, timeSec: number): void {
    if (!this.mesh || this.kind === 'clear') return;
    const count = this.offsets.length / 3;
    const fallSpeed = this.kind === 'neon-rain' ? 38.0 : this.kind === 'snow' ? 4.2 : 1.1;
    const driftSpeed = this.kind === 'dust' ? 9.5 : this.kind === 'snow' ? 2.6 : 1.5;
    const dummy = this.dummy;
    const boxXZ = 64;
    const boxY = 24;

    for (let i = 0; i < count; i++) {
      const ox = this.offsets[i * 3];
      const oy = this.offsets[i * 3 + 1];
      const oz = this.offsets[i * 3 + 2];

      const wx = anchor.x + wrapSignedSpan(ox + timeSec * driftSpeed - anchor.x, boxXZ);
      const wy = anchor.y - 2 + ((((oy - timeSec * fallSpeed) % boxY) + boxY) % boxY);
      const wz = anchor.z + wrapSignedSpan(oz + Math.sin(timeSec + i) * 1.4 - anchor.z, boxXZ);

      dummy.position.set(wx, wy, wz);
      if (this.kind === 'neon-rain') {
        dummy.rotation.set(0.18, 0, 0.06);
      } else {
        dummy.rotation.set(timeSec * 1.5 + i, timeSec + i, 0);
      }
      dummy.scale.set(1, 1, 1);
      dummy.updateMatrix();
      this.mesh.setMatrixAt(i, dummy.matrix);
    }
    this.mesh.instanceMatrix.needsUpdate = true;
  }

  dispose(scene: THREE.Scene): void {
    if (!this.mesh) return;
    scene.remove(this.mesh);
    this.mesh.geometry.dispose();
    (this.mesh.material as THREE.Material).dispose();
    this.mesh = null;
    this.kind = 'clear';
  }
}
