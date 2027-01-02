import * as THREE from 'three';
import type { RaceSimulation } from '../../sim/raceState';
import type { CameraMode } from '../../sim/types';
import { createPlayerCameraState, type PlayerCameraRigState } from '../splitScreen';

type RaceCar = RaceSimulation['playerCar'];
type RacePose = ReturnType<RaceSimulation['getInterpolatedPose']>;

interface CameraExtraState {
  smoothRoll: number;
  smoothAirLag: number;
}

interface ChaseTargets {
  backDist: number;
  latShift: number;
  roll: number;
  airLag: number;
  height: number;
  lookAhead: number;
  extremeBankBlend: number;
}

function updateCameraFov(
  cam: THREE.PerspectiveCamera,
  car: RaceCar,
  mode: CameraMode,
  dt: number,
): void {
  // True Hor+ vertical FOV: keeps vertical view stable across 16:9 / 21:9 / 32:9, widens for narrow splits
  const baseVfov = mode === 'cockpit' ? 68 : mode === 'hood' ? 66 : 60;
  const aspectAdjust = cam.aspect < 1.5 ? (1.5 - cam.aspect) * 14 : 0;
  const speedFov =
    Math.max(0, (car.speed - 35) * 0.22) +
    (car.boostTimer > 0 ? 5.5 : 0) +
    (car.padBoostTimer > 0 ? 7.0 : 0);
  const targetFov = Math.min(96, baseVfov + aspectAdjust + speedFov);
  cam.fov += (targetFov - cam.fov) * Math.min(1, dt * 8);
  cam.updateProjectionMatrix();
}

function computeCameraShake(
  car: RaceCar,
  timeSec: number,
  allowShake: boolean,
): { shakeX: number; shakeY: number } {
  if (!allowShake) return { shakeX: 0, shakeY: 0 };
  const mag =
    (car.onCurb ? 0.038 : 0) +
    (car.offTrack ? 0.05 : 0) +
    car.collisionImpulse * 0.22 +
    (car.boostTimer > 0 ? 0.022 : 0);
  if (mag <= 0.004) return { shakeX: 0, shakeY: 0 };
  return {
    shakeX: Math.sin(timeSec * 53.0) * mag * 0.65,
    shakeY: Math.cos(timeSec * 67.0) * mag * 0.65,
  };
}

function computeChaseTargets(
  car: RaceCar,
  upY: number,
  mode: CameraMode,
  reducedMotion: boolean,
): ChaseTargets {
  const close = mode === 'chase-close';
  const baseBack = close ? 6.0 : 8.1;
  const speedStretch = Math.max(0, (car.speed - 30) / 60) * 0.8 + (car.boostTimer > 0 ? 0.6 : 0);
  const longGPull = Math.max(-0.55, Math.min(0.45, car.longG * 0.14));
  const roll = reducedMotion
    ? 0
    : THREE.MathUtils.clamp(-car.latG * 0.0085 - car.driftAngle * 0.055, -0.082, 0.082);
  const airLag =
    reducedMotion || car.yOffset <= 0.1 ? 0 : Math.min(1.38, (car.yOffset - 0.1) * 0.44);

  // Smoothly track steep 76° wall-rides AND upside-down 360° vertical loops with zero gimbal collapse
  let extremeBankBlend = 0.46;
  if (car.onLoop) {
    extremeBankBlend = 1.0;
  } else if (upY < 0.78) {
    extremeBankBlend = THREE.MathUtils.clamp(0.46 + (0.78 - upY) * 0.95, 0.46, 1.0);
  }

  return {
    backDist: baseBack + speedStretch + longGPull,
    latShift: Math.max(-0.85, Math.min(0.85, -car.latG * 0.15)),
    roll,
    airLag,
    height: close ? 2.4 : 3.2,
    lookAhead: close ? 14.5 : 18.0,
    extremeBankBlend,
  };
}

function blendTargetUp(out: THREE.Vector3, up: THREE.Vector3, bankBlend: number): void {
  if (bankBlend >= 0.99) {
    out.copy(up);
  } else {
    out.set(0, 1, 0).lerp(up, bankBlend).normalize();
  }
}

/**
 * Multi-player damped race camera rig supporting cockpit, hood, chase-close, chase-far,
 * steep wall-rides, 360° loops, and up to 4-player split-screen slots.
 */
export class RaceCameraRig {
  private slots: PlayerCameraRigState[] = [
    createPlayerCameraState(),
    createPlayerCameraState(),
    createPlayerCameraState(),
    createPlayerCameraState(),
  ];
  private extraSlots: CameraExtraState[] = [
    { smoothRoll: 0, smoothAirLag: 0 },
    { smoothRoll: 0, smoothAirLag: 0 },
    { smoothRoll: 0, smoothAirLag: 0 },
    { smoothRoll: 0, smoothAirLag: 0 },
  ];

  private tmpPos = new THREE.Vector3();
  private tmpFwd = new THREE.Vector3();
  private tmpTravelFwd = new THREE.Vector3();
  private tmpUp = new THREE.Vector3();
  private tmpRight = new THREE.Vector3();
  private tmpCamRight = new THREE.Vector3();
  private tmpTargetUp = new THREE.Vector3();
  private tmpRolledUp = new THREE.Vector3();
  private tmpEye = new THREE.Vector3();
  private tmpLook = new THREE.Vector3();
  private tvShotIndex = -1;
  private tvAnchorPos = new THREE.Vector3();
  private tvAnchorUp = new THREE.Vector3(0, 1, 0);

  get primaryCamera(): THREE.PerspectiveCamera {
    return this.slots[0].camera;
  }

  getSlot(index: number): PlayerCameraRigState {
    return this.slots[index];
  }

  reset(): void {
    for (let i = 0; i < this.slots.length; i++) {
      this.slots[i].camInitialized = false;
      this.extraSlots[i].smoothRoll = 0;
      this.extraSlots[i].smoothAirLag = 0;
    }
    this.tvShotIndex = -1;
  }

  resizeAspect(aspect: number): void {
    for (const slot of this.slots) {
      slot.camera.aspect = aspect;
      slot.camera.updateProjectionMatrix();
    }
  }

  private applyFirstPerson(
    slot: PlayerCameraRigState,
    extra: CameraExtraState,
    mode: 'cockpit' | 'hood',
    shakeX: number,
    shakeY: number,
  ): void {
    const cam = slot.camera;
    const isCockpit = mode === 'cockpit';
    const upOff = isCockpit ? 1.12 : 1.05;
    const fwdOff = isCockpit ? -0.02 : 1.05;
    const shakeScale = isCockpit ? 0.35 : 0.45;
    const lookDist = isCockpit ? 36 : 40;
    const lookDrop = isCockpit ? -2.2 : -1.0;

    const eye = this.tmpEye
      .copy(this.tmpPos)
      .addScaledVector(this.tmpUp, upOff)
      .addScaledVector(this.tmpFwd, fwdOff)
      .addScaledVector(this.tmpRight, shakeX * shakeScale)
      .addScaledVector(this.tmpUp, shakeY * shakeScale);
    const look = this.tmpLook
      .copy(eye)
      .addScaledVector(this.tmpFwd, lookDist)
      .addScaledVector(this.tmpUp, lookDrop);

    cam.position.copy(eye);
    cam.up.copy(this.tmpUp);
    cam.lookAt(look);
    slot.camInitialized = false;
    extra.smoothRoll = 0;
    extra.smoothAirLag = 0;
  }

  private applyLookBackFirstPerson(
    slot: PlayerCameraRigState,
    extra: CameraExtraState,
    shakeX: number,
    shakeY: number,
  ): void {
    const cam = slot.camera;
    const eye = this.tmpEye
      .copy(this.tmpPos)
      .addScaledVector(this.tmpUp, 1.28)
      .addScaledVector(this.tmpFwd, -0.35)
      .addScaledVector(this.tmpRight, shakeX * 0.35)
      .addScaledVector(this.tmpUp, shakeY * 0.35);
    const look = this.tmpLook
      .copy(eye)
      .addScaledVector(this.tmpFwd, -36)
      .addScaledVector(this.tmpUp, -1.2);
    cam.position.copy(eye);
    cam.up.copy(this.tmpUp);
    cam.lookAt(look);
    slot.camInitialized = false;
    extra.smoothRoll = 0;
    extra.smoothAirLag = 0;
  }

  private applyLookBackChase(
    slot: PlayerCameraRigState,
    targets: ChaseTargets,
    shakeX: number,
    shakeY: number,
  ): void {
    const cam = slot.camera;
    cam.position
      .copy(this.tmpPos)
      .addScaledVector(slot.camSmoothFwd, slot.camSmoothBackDist * 0.85)
      .addScaledVector(this.tmpUp, targets.height * 0.92)
      .addScaledVector(this.tmpRight, shakeX)
      .addScaledVector(this.tmpUp, shakeY);
    cam.up.copy(slot.camSmoothUp);
    cam.lookAt(
      this.tmpPos.x - slot.camSmoothFwd.x * 16 + this.tmpUp.x * 1.1,
      this.tmpPos.y - slot.camSmoothFwd.y * 16 + this.tmpUp.y * 1.1,
      this.tmpPos.z - slot.camSmoothFwd.z * 16 + this.tmpUp.z * 1.1,
    );
  }

  private advanceChaseSmoothing(
    slot: PlayerCameraRigState,
    extra: CameraExtraState,
    targets: ChaseTargets,
    onSteepBank: boolean,
    dt: number,
  ): void {
    if (!slot.camInitialized) {
      slot.camSmoothFwd.copy(this.tmpTravelFwd);
      blendTargetUp(slot.camSmoothUp, this.tmpUp, targets.extremeBankBlend);
      slot.camSmoothBackDist = targets.backDist;
      slot.camSmoothLatShift = 0;
      extra.smoothRoll = 0;
      extra.smoothAirLag = 0;
      slot.camInitialized = true;
      return;
    }

    if (dt <= 0) return;

    const orientAlpha = 1 - Math.exp(-dt * (onSteepBank ? 14.5 : 9.5));
    const distAlpha = 1 - Math.exp(-dt * 6.0);
    const latAlpha = 1 - Math.exp(-dt * 6.5);
    const rollAlpha = 1 - Math.exp(-dt * 7.2);
    const airAlpha = 1 - Math.exp(-dt * (targets.airLag > extra.smoothAirLag ? 4.8 : 8.6));

    slot.camSmoothFwd.lerp(this.tmpTravelFwd, orientAlpha).normalize();
    blendTargetUp(this.tmpTargetUp, this.tmpUp, targets.extremeBankBlend);
    slot.camSmoothUp.lerp(this.tmpTargetUp, orientAlpha);
    if (slot.camSmoothUp.lengthSq() < 1e-4) {
      slot.camSmoothUp.copy(this.tmpUp);
    } else {
      slot.camSmoothUp.normalize();
    }

    slot.camSmoothBackDist += (targets.backDist - slot.camSmoothBackDist) * distAlpha;
    slot.camSmoothLatShift += (targets.latShift - slot.camSmoothLatShift) * latAlpha;
    extra.smoothRoll += (targets.roll - extra.smoothRoll) * rollAlpha;
    extra.smoothAirLag += (targets.airLag - extra.smoothAirLag) * airAlpha;
  }

  updateSlot(
    slotIndex: number,
    car: RaceCar,
    pose: RacePose,
    mode: CameraMode,
    dt: number,
    timeSec: number,
    allowShake: boolean,
    reducedMotion: boolean,
    lookBack = false,
  ): void {
    const slot = this.slots[slotIndex];
    const extra = this.extraSlots[slotIndex];
    const cam = slot.camera;

    this.tmpPos.set(pose.pos.x, pose.pos.y, pose.pos.z);
    this.tmpFwd.set(pose.forward.x, pose.forward.y, pose.forward.z);
    this.tmpTravelFwd.set(pose.travelForward.x, pose.travelForward.y, pose.travelForward.z);
    this.tmpUp.set(pose.up.x, pose.up.y, pose.up.z);
    this.tmpRight.set(pose.right.x, pose.right.y, pose.right.z);

    updateCameraFov(cam, car, mode, dt);
    const { shakeX, shakeY } = computeCameraShake(car, timeSec, allowShake);

    if (mode === 'cockpit' || mode === 'hood') {
      if (lookBack) {
        this.applyLookBackFirstPerson(slot, extra, shakeX, shakeY);
      } else {
        this.applyFirstPerson(slot, extra, mode, shakeX, shakeY);
      }
      return;
    }

    const targets = computeChaseTargets(car, this.tmpUp.y, mode, reducedMotion);
    const onSteepBank = car.onLoop || this.tmpUp.y < 0.55;
    this.advanceChaseSmoothing(slot, extra, targets, onSteepBank, dt);

    if (lookBack) {
      this.applyLookBackChase(slot, targets, shakeX, shakeY);
      return;
    }

    this.tmpCamRight.crossVectors(slot.camSmoothFwd, slot.camSmoothUp).normalize();
    this.tmpRolledUp
      .copy(slot.camSmoothUp)
      .addScaledVector(this.tmpCamRight, Math.sin(extra.smoothRoll))
      .normalize();

    cam.position
      .copy(this.tmpPos)
      .addScaledVector(slot.camSmoothFwd, -slot.camSmoothBackDist)
      .addScaledVector(this.tmpCamRight, slot.camSmoothLatShift)
      .addScaledVector(this.tmpUp, targets.height - extra.smoothAirLag)
      .addScaledVector(this.tmpRight, shakeX)
      .addScaledVector(this.tmpUp, shakeY);
    cam.up.copy(this.tmpRolledUp);

    const lookUpOff = 1.1 - extra.smoothAirLag * 0.35;
    cam.lookAt(
      this.tmpPos.x + slot.camSmoothFwd.x * targets.lookAhead + this.tmpUp.x * lookUpOff,
      this.tmpPos.y + slot.camSmoothFwd.y * targets.lookAhead + this.tmpUp.y * lookUpOff,
      this.tmpPos.z + slot.camSmoothFwd.z * targets.lookAhead + this.tmpUp.z * lookUpOff,
    );
  }

  /**
   * Sweeping TV Broadcast Director camera for live P2P Spectating & Elimination Knockout:
   * automatically alternates every 4.5s between Trackside Apex Pan, Elevated Helicopter Follow,
   * and Tight Low Hero Chase along the active TrackSpline.
   */
  updateTvDirector(
    slotIndex: number,
    car: RaceCar,
    pose: RacePose,
    sim: RaceSimulation,
    dt: number,
    timeSec: number,
  ): void {
    const slot = this.slots[slotIndex];
    const cam = slot.camera;
    this.tmpPos.set(pose.pos.x, pose.pos.y, pose.pos.z);
    this.tmpFwd.set(pose.travelForward.x, pose.travelForward.y, pose.travelForward.z);
    this.tmpUp.set(pose.up.x, pose.up.y, pose.up.z);
    this.tmpRight.set(pose.right.x, pose.right.y, pose.right.z);

    const shotBucket = Math.floor(timeSec / 4.5);
    const angleKind = shotBucket % 3;

    if (angleKind === 0) {
      // Trackside low-angle apex pan positioned ahead on the outer shoulder
      if (shotBucket !== this.tvShotIndex) {
        this.tvShotIndex = shotBucket;
        const aheadS = sim.spline.wrapS(pose.s + Math.max(32, Math.min(72, car.speed * 1.15)));
        const sideSign = shotBucket % 2 === 0 ? 1 : -1;
        const wp = sim.spline.toWorldPose(aheadS, sideSign * 14.5, 4.2, 0);
        this.tvAnchorPos.set(wp.pos.x, wp.pos.y, wp.pos.z);
        this.tvAnchorUp.set(0, 1, 0);
      }
      const dist = this.tvAnchorPos.distanceTo(this.tmpPos);
      const zoomFov = THREE.MathUtils.clamp(62 - dist * 0.34, 28, 60);
      cam.fov += (zoomFov - cam.fov) * Math.min(1, dt * 8);
      cam.updateProjectionMatrix();
      cam.position.copy(this.tvAnchorPos);
      cam.up.copy(this.tvAnchorUp);
      cam.lookAt(this.tmpPos.x, this.tmpPos.y + 1.0, this.tmpPos.z);
      slot.camInitialized = false;
      return;
    }

    this.tvShotIndex = shotBucket;
    const isHeli = angleKind === 1;
    const targetFov = isHeli ? 52 : 66;
    cam.fov += (targetFov - cam.fov) * Math.min(1, dt * 6);
    cam.updateProjectionMatrix();

    const sideSweep = isHeli ? Math.sin(timeSec * 0.55) * 11.5 : -3.4;
    const back = isHeli ? 15.5 : 5.4;
    const elev = isHeli ? 10.5 : 1.7;
    this.tmpEye
      .copy(this.tmpPos)
      .addScaledVector(this.tmpFwd, -back)
      .addScaledVector(this.tmpRight, sideSweep)
      .addScaledVector(this.tmpUp, elev);

    const alpha = slot.camInitialized ? 1 - Math.exp(-dt * 5.5) : 1;
    cam.position.lerp(this.tmpEye, alpha);
    cam.up
      .set(0, 1, 0)
      .lerp(this.tmpUp, isHeli ? 0.15 : 0.45)
      .normalize();
    cam.lookAt(
      this.tmpPos.x + this.tmpFwd.x * (isHeli ? 8 : 12),
      this.tmpPos.y + this.tmpFwd.y * (isHeli ? 8 : 12) + 0.9,
      this.tmpPos.z + this.tmpFwd.z * (isHeli ? 8 : 12),
    );
    slot.camInitialized = true;
  }
}
