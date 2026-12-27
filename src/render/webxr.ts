import * as THREE from 'three';
import type { CarState, GameSettings } from '../sim/types';
import { formatLapTime, ordinalSuffix } from '../ui/hud';

export interface WebXRCallbacks {
  onSessionStart: () => void;
  onSessionEnd: () => void;
}

/**
 * WebXR VR Cockpit Mode controller:
 * - Feature-detects `navigator.xr.isSessionSupported('immersive-vr')` cleanly.
 * - Mounts an XRCameraRig anchored inside the player's 3D cockpit seat with optional
 *   horizon-leveling comfort stabilization (cancels extreme track banking/slope roll).
 * - Renders a diegetic 3D holographic windshield HUD directly in stereo space so VR
 *   players can read speed, gear, lap, position, and ghost split delta without DOM overlays.
 */
export class WebXRCockpitController {
  private renderer: THREE.WebGLRenderer;
  private callbacks: WebXRCallbacks;
  private supported = false;
  private activeSession: XRSession | null = null;

  readonly rig = new THREE.Group();
  private holoCanvas: HTMLCanvasElement;
  private holoCtx: CanvasRenderingContext2D | null;
  private holoTexture: THREE.CanvasTexture;
  private holoMesh: THREE.Mesh;
  private lastHoloUpdate = 0;

  // Scratch vectors to avoid per-frame GC allocations
  private tmpPos = new THREE.Vector3();
  private tmpFwd = new THREE.Vector3();
  private tmpUp = new THREE.Vector3();
  private tmpRight = new THREE.Vector3();
  private tmpBack = new THREE.Vector3();
  private tmpMat = new THREE.Matrix4();

  constructor(renderer: THREE.WebGLRenderer, callbacks: WebXRCallbacks) {
    this.renderer = renderer;
    this.callbacks = callbacks;

    // Build translucent diegetic 3D windshield HUD floating cleanly above the dash in stereo VR
    this.holoCanvas = document.createElement('canvas');
    this.holoCanvas.width = 512;
    this.holoCanvas.height = 128;
    this.holoCtx = this.holoCanvas.getContext('2d');
    this.holoTexture = new THREE.CanvasTexture(this.holoCanvas);
    const holoMat = new THREE.MeshBasicMaterial({
      map: this.holoTexture,
      transparent: true,
      depthTest: false,
      opacity: 0.92,
    });
    this.holoMesh = new THREE.Mesh(new THREE.PlaneGeometry(0.95, 0.24), holoMat);
    this.holoMesh.position.set(0, 0.16, -1.25);
    this.holoMesh.renderOrder = 20;
    this.holoMesh.visible = false;
    this.rig.add(this.holoMesh);
  }

  async checkSupport(): Promise<boolean> {
    try {
      const xr = (navigator as Navigator & { xr?: XRSystem }).xr;
      if (!xr || typeof xr.isSessionSupported !== 'function') {
        this.supported = false;
        return false;
      }
      this.supported = await xr.isSessionSupported('immersive-vr');
      return this.supported;
    } catch {
      this.supported = false;
      return false;
    }
  }

  isSupported(): boolean {
    return this.supported;
  }

  isPresenting(): boolean {
    return this.activeSession !== null && this.renderer.xr.isPresenting;
  }

  attachCamera(camera: THREE.PerspectiveCamera, scene: THREE.Scene): void {
    if (!this.rig.children.includes(camera)) {
      this.rig.add(camera);
    }
    if (!scene.children.includes(this.rig)) {
      scene.add(this.rig);
    }
  }

  detachCamera(camera: THREE.PerspectiveCamera, scene: THREE.Scene): void {
    if (this.rig.children.includes(camera)) {
      this.rig.remove(camera);
    }
    if (scene.children.includes(this.rig)) {
      scene.remove(this.rig);
    }
    camera.position.set(0, 0, 0);
    camera.quaternion.identity();
  }

  async enterVR(): Promise<boolean> {
    if (this.activeSession) return true;
    const xr = (navigator as Navigator & { xr?: XRSystem }).xr;
    if (!xr) return false;
    try {
      const session = await xr.requestSession('immersive-vr', {
        optionalFeatures: ['local-floor', 'bounded-floor'],
      });
      this.activeSession = session;
      this.renderer.xr.enabled = true;
      await this.renderer.xr.setSession(session);
      this.holoMesh.visible = true;

      session.addEventListener('end', () => {
        this.activeSession = null;
        this.holoMesh.visible = false;
        this.renderer.xr.enabled = false;
        this.callbacks.onSessionEnd();
      });

      this.callbacks.onSessionStart();
      return true;
    } catch {
      this.activeSession = null;
      this.renderer.xr.enabled = false;
      return false;
    }
  }

  async exitVR(): Promise<void> {
    if (this.activeSession) {
      await this.activeSession.end();
    }
  }

  /**
   * Position the XR cockpit rig inside the player's car seat and refresh the diegetic 3D windshield HUD.
   */
  updateRig(
    car: CarState,
    pose: {
      pos: { x: number; y: number; z: number };
      forward: { x: number; y: number; z: number };
      right: { x: number; y: number; z: number };
      up: { x: number; y: number; z: number };
    },
    totalCars: number,
    totalLaps: number,
    ghostDeltaMs: number | null,
    settings: GameSettings,
    nowMs: number,
  ): void {
    this.tmpPos.set(pose.pos.x, pose.pos.y, pose.pos.z);
    this.tmpFwd.set(pose.forward.x, pose.forward.y, pose.forward.z).normalize();
    this.tmpUp.set(pose.up.x, pose.up.y, pose.up.z).normalize();

    if (settings.vrHorizonLock) {
      // Comfort mode: flatten roll/pitch onto horizontal yaw plane so banked corners stay rock-steady in VR
      this.tmpFwd.y = 0;
      if (this.tmpFwd.lengthSq() < 1e-4) this.tmpFwd.set(0, 0, -1);
      this.tmpFwd.normalize();
      this.tmpUp.set(0, 1, 0);
    }

    this.tmpRight.crossVectors(this.tmpFwd, this.tmpUp).normalize();
    this.tmpUp.crossVectors(this.tmpRight, this.tmpFwd).normalize();
    this.tmpBack.copy(this.tmpFwd).negate();
    this.tmpMat.makeBasis(this.tmpRight, this.tmpUp, this.tmpBack);

    // Seat eye anchor cleanly above dash cowl & steering wheel
    this.rig.position
      .copy(this.tmpPos)
      .addScaledVector(this.tmpUp, 1.06)
      .addScaledVector(this.tmpFwd, -0.05);
    this.rig.quaternion.setFromRotationMatrix(this.tmpMat);

    // Refresh diegetic holographic windshield HUD at ~20 Hz
    if (this.holoCtx && nowMs - this.lastHoloUpdate > 50) {
      this.lastHoloUpdate = nowMs;
      this.drawHoloHud(this.holoCtx, car, totalCars, totalLaps, ghostDeltaMs, settings);
      this.holoTexture.needsUpdate = true;
    }
  }

  private drawHoloHud(
    ctx: CanvasRenderingContext2D,
    car: CarState,
    totalCars: number,
    totalLaps: number,
    ghostDeltaMs: number | null,
    settings: GameSettings,
  ): void {
    ctx.clearRect(0, 0, 512, 128);
    ctx.fillStyle = 'rgba(5, 14, 34, 0.72)';
    ctx.fillRect(0, 0, 512, 128);
    ctx.strokeStyle = 'rgba(0, 229, 255, 0.65)';
    ctx.lineWidth = 3;
    ctx.strokeRect(2, 2, 508, 124);

    const speedVal = Math.round(
      Math.abs(car.speed) * (settings.speedUnit === 'mph' ? 2.23694 : 3.6),
    );
    ctx.fillStyle = '#ffd43b';
    ctx.font = 'bold 34px monospace';
    ctx.textAlign = 'left';
    ctx.fillText(`${car.position}${ordinalSuffix(car.position)}/${totalCars}`, 16, 46);

    ctx.fillStyle = '#7dd3fc';
    ctx.font = 'bold 20px monospace';
    ctx.fillText(`LAP ${Math.max(1, car.lap)}/${totalLaps > 999 ? 'TA' : totalLaps}`, 16, 86);
    ctx.fillStyle = '#ffffff';
    ctx.fillText(car.lap >= 1 ? formatLapTime(car.currentLapMs) : '00:00.00', 16, 114);

    if (ghostDeltaMs !== null) {
      const sign = ghostDeltaMs <= 0 ? '-' : '+';
      const sec = (Math.abs(ghostDeltaMs) / 1000).toFixed(2);
      ctx.fillStyle = ghostDeltaMs <= 0 ? '#4eff8f' : '#ff5566';
      ctx.font = 'bold 26px monospace';
      ctx.textAlign = 'center';
      ctx.fillText(`${sign}${sec}s`, 268, 72);
    }

    ctx.textAlign = 'right';
    ctx.fillStyle = '#ffffff';
    ctx.font = 'italic bold 54px monospace';
    ctx.fillText(String(speedVal).padStart(3, '0'), 456, 76);
    ctx.fillStyle = '#00f5ff';
    ctx.font = 'bold 18px monospace';
    ctx.fillText(settings.speedUnit.toUpperCase(), 496, 76);
    ctx.fillStyle = '#ffd43b';
    ctx.font = 'bold 28px monospace';
    ctx.fillText(`G${car.gear}`, 496, 112);
  }
}
