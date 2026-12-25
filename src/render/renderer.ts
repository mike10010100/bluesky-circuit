import * as THREE from 'three';
import { TRACK_THEMES } from '../content/tracks';
import { RaceSimulation } from '../sim/raceState';
import type {
  CarClass,
  CarSpec,
  CameraMode,
  ChassisArchetype,
  GameSettings,
  GhostReplayData,
  TrackDefinition,
  TrackThemePalette,
  WeatherKind,
} from '../sim/types';
import { sampleGhostAtTime } from '../storage/ghostCodec';
import {
  buildCarVisualRig,
  buildGhostCarRig,
  updateCarVisualRig,
  updateGhostVisualRig,
  type CarVisualRig,
  type GhostVisualRig,
} from './carMesh';
import { createPostProcessMaterial, createSkyDomeMaterial, createArcadeFacetMaterial } from './shaders';
import {
  computeSplitViewports,
  createPlayerCameraState,
  getPlayerCameraMode,
  type PlayerCameraRigState,
} from './splitScreen';
import { buildTrackScene, type BuiltTrackScene } from './trackMesh';
import { WebXRCockpitController } from './webxr';

interface Particle {
  active: boolean;
  pos: THREE.Vector3;
  vel: THREE.Vector3;
  age: number;
  life: number;
  size: number;
  color: THREE.Color;
}

const MAX_PARTICLES = 240;

export class ArcadeRenderer {
  readonly renderer: THREE.WebGLRenderer;
  readonly canvas: HTMLCanvasElement;

  private raceScene = new THREE.Scene();
  private menuScene = new THREE.Scene();
  private cameraSlots: PlayerCameraRigState[] = [
    createPlayerCameraState(),
    createPlayerCameraState(),
    createPlayerCameraState(),
    createPlayerCameraState(),
  ];
  private camera = this.cameraSlots[0].camera;
  private menuCamera = new THREE.PerspectiveCamera(46, 16 / 9, 0.2, 1200);
  readonly webxr: WebXRCockpitController;

  // Post-processing offscreen target + single full-screen quad pass
  private renderTarget: THREE.WebGLRenderTarget;
  private postScene = new THREE.Scene();
  private postCamera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  private postMaterial: THREE.ShaderMaterial;

  // Active race state
  private currentTrackScene: BuiltTrackScene | null = null;
  private carRigs: CarVisualRig[] = [];
  private ghostRig: GhostVisualRig | null = null;
  private ghostRigKey = '';

  // Particle system (drift tire smoke + barrier sparks + boost pops)
  private particles: Particle[] = [];
  private particleMesh: THREE.InstancedMesh | null = null;
  private particleCursor = 0;

  // Lightweight atmospheric weather field (snow, desert dust, neon rain — 1 instanced draw call)
  private weatherMesh: THREE.InstancedMesh | null = null;
  private weatherKind: WeatherKind = 'clear';
  private weatherOffsets: Float32Array = new Float32Array(0);

  // Menu showcase turntable
  private menuTurntable = new THREE.Group();
  private menuSkyMat: THREE.ShaderMaterial | null = null;
  private menuFloorMat: THREE.ShaderMaterial | null = null;
  private menuCarRig: CarVisualRig | null = null;
  private menuCarSpecId = '';
  private menuThemeId = '';

  // Lazy offscreen 3D showroom studio for Garage card thumbnails (reuses main WebGL context)
  private thumbCache = new Map<string, string>();
  private thumbScene: THREE.Scene | null = null;
  private thumbMount: THREE.Group | null = null;
  private thumbRingMat: THREE.MeshBasicMaterial | null = null;
  private thumbCam: THREE.PerspectiveCamera | null = null;
  private thumbRawTarget: THREE.WebGLRenderTarget | null = null;
  private thumbPostTarget: THREE.WebGLRenderTarget | null = null;
  private thumbPixelBuf: Uint8Array | null = null;
  private thumbCanvas: HTMLCanvasElement | null = null;
  private thumbCtx: CanvasRenderingContext2D | null = null;
  private thumbImgData: ImageData | null = null;
  private thumbStudioTheme: TrackThemePalette | null = null;

  private reducedMotion = false;
  private lastLogicalW = 1280;
  private lastLogicalH = 720;

  // Pre-allocated scratch math objects (zero per-frame GC allocations!)
  private tmpPos = new THREE.Vector3();
  private tmpFwd = new THREE.Vector3();
  private tmpTravelFwd = new THREE.Vector3();
  private tmpUp = new THREE.Vector3();
  private tmpRight = new THREE.Vector3();
  private tmpCamRight = new THREE.Vector3();
  private tmpTargetUp = new THREE.Vector3();
  private tmpEye = new THREE.Vector3();
  private tmpLook = new THREE.Vector3();
  private particleDummy = new THREE.Object3D();

  constructor(
    canvas: HTMLCanvasElement,
    xrCallbacks?: { onSessionStart: () => void; onSessionEnd: () => void },
  ) {
    this.canvas = canvas;
    this.renderer = new THREE.WebGLRenderer({
      canvas,
      antialias: true,
      powerPreference: 'high-performance',
      alpha: false,
    });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.toneMapping = THREE.NoToneMapping; // Handled in our custom ACES post shader

    const w = Math.max(1, canvas.clientWidth || window.innerWidth);
    const h = Math.max(1, canvas.clientHeight || window.innerHeight);
    this.lastLogicalW = w;
    this.lastLogicalH = h;
    this.renderer.setSize(w, h, false);

    // WebGL2 MSAA render target for crisp edges + single-pass post-processing
    this.renderTarget = new THREE.WebGLRenderTarget(w, h, {
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
      type: THREE.UnsignedByteType,
      samples: 4,
    });

    this.postMaterial = createPostProcessMaterial();
    const quadGeo = new THREE.PlaneGeometry(2, 2);
    this.postScene.add(new THREE.Mesh(quadGeo, this.postMaterial));

    this.webxr = new WebXRCockpitController(this.renderer, {
      onSessionStart: () => {
        this.webxr.attachCamera(this.camera, this.raceScene);
        xrCallbacks?.onSessionStart();
      },
      onSessionEnd: () => {
        this.webxr.detachCamera(this.camera, this.raceScene);
        this.resize(this.lastLogicalW, this.lastLogicalH);
        xrCallbacks?.onSessionEnd();
      },
    });

    this.reducedMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;
    this.initParticles();
    this.initMenuScene();
  }

  private initParticles(): void {
    for (let i = 0; i < MAX_PARTICLES; i++) {
      this.particles.push({
        active: false,
        pos: new THREE.Vector3(),
        vel: new THREE.Vector3(),
        age: 0,
        life: 0.5,
        size: 0.4,
        color: new THREE.Color('#ffffff'),
      });
    }
  }

  private initMenuScene(): void {
    const theme = TRACK_THEMES.coastal;
    const skyGeo = new THREE.SphereGeometry(900, 24, 16);
    this.menuSkyMat = createSkyDomeMaterial(theme);
    this.menuScene.add(new THREE.Mesh(skyGeo, this.menuSkyMat));

    // Stylized arcade showroom podium + glowing ring
    const podiumGeo = new THREE.CylinderGeometry(4.4, 4.9, 0.5, 16);
    const podiumMat = createArcadeFacetMaterial(theme, {
      color: '#1b243b',
      specStrength: 0.45,
      rimStrength: 0.3,
    });
    const podium = new THREE.Mesh(podiumGeo, podiumMat);
    podium.position.y = -0.25;
    this.menuScene.add(podium);

    const ringGeo = new THREE.TorusGeometry(4.55, 0.09, 6, 32);
    ringGeo.rotateX(Math.PI / 2);
    const ringMat = new THREE.MeshBasicMaterial({ color: '#00d9ff' });
    const ring = new THREE.Mesh(ringGeo, ringMat);
    ring.position.y = 0.02;
    this.menuScene.add(ring);

    const floorGeo = new THREE.PlaneGeometry(600, 600);
    floorGeo.rotateX(-Math.PI / 2);
    this.menuFloorMat = createArcadeFacetMaterial(theme, {
      color: '#0e3c94',
      specStrength: 0.3,
      rimStrength: 0.1,
    });
    const floor = new THREE.Mesh(floorGeo, this.menuFloorMat);
    floor.position.y = -0.52;
    this.menuScene.add(floor);

    this.menuScene.add(this.menuTurntable);
    this.menuCamera.position.set(5.9, 2.7, 7.5);
    this.menuCamera.lookAt(0.35, 0.42, 0);
  }

  /**
   * Update the 3D showcase car & backdrop theme behind the main menu.
   */
  setMenuShowcase(spec: CarSpec, track: TrackDefinition): void {
    const theme = TRACK_THEMES[track.theme];
    const themeChanged = this.menuThemeId !== track.theme;
    if (themeChanged && this.menuSkyMat) {
      this.menuThemeId = track.theme;
      this.menuSkyMat.uniforms.uZenith.value.set(theme.skyZenith);
      this.menuSkyMat.uniforms.uMid.value.set(theme.skyMid);
      this.menuSkyMat.uniforms.uHorizon.value.set(theme.skyHorizon);
      this.menuSkyMat.uniforms.uSunColor.value.set(theme.sunColor);
      this.menuSkyMat.uniforms.uIsNight.value = theme.isNight ? 1.0 : 0.0;
      this.menuSkyMat.uniforms.uAurora.value = theme.hasAurora ? 1.0 : 0.0;
      this.menuSkyMat.uniforms.uAuroraColorA.value.set(theme.id === 'fantasy' ? '#ff007f' : '#00ffaa');
      this.menuSkyMat.uniforms.uAuroraColorB.value.set(theme.id === 'fantasy' ? '#00f5d4' : '#38bdf8');
      if (this.menuFloorMat) {
        this.menuFloorMat.uniforms.uColor.value.set(theme.waterColor ?? theme.groundColor);
        this.menuFloorMat.uniforms.uFogColor.value.set(theme.fogColor);
        this.menuFloorMat.uniforms.uSunColor.value.set(theme.sunColor);
        this.menuFloorMat.uniforms.uIsNight.value = theme.isNight ? 1.0 : 0.0;
      }
    }

    if (this.menuCarSpecId !== spec.id || themeChanged || !this.menuCarRig) {
      this.menuCarSpecId = spec.id;
      while (this.menuTurntable.children.length > 0) {
        this.menuTurntable.remove(this.menuTurntable.children[0]);
      }
      this.menuCarRig = buildCarVisualRig(
        spec.archetype,
        spec.primaryColor,
        spec.secondaryColor,
        spec.accentColor,
        theme,
        false,
      );
      this.menuTurntable.add(this.menuCarRig.root);
    }
  }

  getCachedCarThumbnail(carId: string): string | undefined {
    return this.thumbCache.get(carId);
  }

  private ensureThumbStudio(): void {
    if (this.thumbScene) return;
    const THUMB_W = 280;
    const THUMB_H = 158;
    const studioTheme: TrackThemePalette = {
      ...TRACK_THEMES.coastal,
      skyZenith: '#07122b',
      skyMid: '#0e2554',
      skyHorizon: '#1e4b94',
      sunColor: '#fff5df',
      sunDirection: { x: 0.68, y: 0.86, z: -0.56 },
      ambientSky: '#9be0ff',
      ambientGround: '#1a2c54',
      fogColor: '#0e2554',
      fogDensity: 0,
      isNight: false,
      hasAurora: false,
    };
    this.thumbStudioTheme = studioTheme;

    const scene = new THREE.Scene();
    const skyGeo = new THREE.SphereGeometry(80, 20, 12);
    const skyMat = createSkyDomeMaterial(studioTheme);
    scene.add(new THREE.Mesh(skyGeo, skyMat));

    const podiumGeo = new THREE.CylinderGeometry(3.45, 3.8, 0.24, 24);
    const podiumMat = createArcadeFacetMaterial(studioTheme, {
      color: '#13203d',
      specStrength: 0.35,
      rimStrength: 0.25,
    });
    const podium = new THREE.Mesh(podiumGeo, podiumMat);
    podium.position.y = -0.12;
    scene.add(podium);

    const ringGeo = new THREE.TorusGeometry(3.52, 0.06, 6, 32);
    ringGeo.rotateX(Math.PI / 2);
    this.thumbRingMat = new THREE.MeshBasicMaterial({ color: '#38bdf8' });
    const ring = new THREE.Mesh(ringGeo, this.thumbRingMat);
    ring.position.y = 0.01;
    scene.add(ring);

    const floorGeo = new THREE.PlaneGeometry(140, 140);
    floorGeo.rotateX(-Math.PI / 2);
    const floorMat = createArcadeFacetMaterial(studioTheme, {
      color: '#09142c',
      specStrength: 0.2,
      rimStrength: 0.08,
    });
    const floor = new THREE.Mesh(floorGeo, floorMat);
    floor.position.y = -0.25;
    scene.add(floor);

    this.thumbMount = new THREE.Group();
    scene.add(this.thumbMount);
    this.thumbScene = scene;

    this.thumbCam = new THREE.PerspectiveCamera(32, THUMB_W / THUMB_H, 0.2, 120);
    this.thumbRawTarget = new THREE.WebGLRenderTarget(THUMB_W * 2, THUMB_H * 2, {
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
      type: THREE.UnsignedByteType,
      samples: 0,
    });
    this.thumbPostTarget = new THREE.WebGLRenderTarget(THUMB_W, THUMB_H, {
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
      type: THREE.UnsignedByteType,
      samples: 0,
    });
    this.thumbPixelBuf = new Uint8Array(THUMB_W * THUMB_H * 4);
    this.thumbCanvas = document.createElement('canvas');
    this.thumbCanvas.width = THUMB_W;
    this.thumbCanvas.height = THUMB_H;
    this.thumbCtx = this.thumbCanvas.getContext('2d');
    this.thumbImgData = this.thumbCtx ? this.thumbCtx.createImageData(THUMB_W, THUMB_H) : null;
  }

  /**
   * Render & cache a supersampled 3D front-3/4 showroom thumbnail for any CarSpec
   * using the active WebGLRenderer and exact in-game flat-shaded shaders.
   */
  renderCarThumbnail(spec: CarSpec): string {
    const cached = this.thumbCache.get(spec.id);
    if (cached) return cached;
    if (this.renderer.getContext().isContextLost()) return '';

    this.ensureThumbStudio();
    if (
      !this.thumbScene ||
      !this.thumbMount ||
      !this.thumbCam ||
      !this.thumbRawTarget ||
      !this.thumbPostTarget ||
      !this.thumbPixelBuf ||
      !this.thumbCanvas ||
      !this.thumbCtx ||
      !this.thumbImgData ||
      !this.thumbStudioTheme
    ) {
      return '';
    }

    const tierRingHex: Record<CarClass, string> = {
      D: '#34d399',
      C: '#38bdf8',
      B: '#c084fc',
      A: '#fb923c',
    };
    if (this.thumbRingMat) {
      this.thumbRingMat.color.set(tierRingHex[spec.carClass]);
    }

    const rig = buildCarVisualRig(
      spec.archetype,
      spec.primaryColor,
      spec.secondaryColor,
      spec.accentColor,
      this.thumbStudioTheme,
      false,
    );
    for (const fw of rig.frontWheels) {
      fw.rotation.y = 0.24;
    }
    this.thumbMount.add(rig.root);
    rig.root.updateMatrixWorld(true);

    // Auto-frame every archetype (from compact Kei to tall Raid Truck & stretched Longtail)
    const box = new THREE.Box3().setFromObject(rig.exteriorGroup);
    const center = box.getCenter(new THREE.Vector3());
    const size = box.getSize(new THREE.Vector3());
    const yaw = 0.66; // front-right 3/4 hero angle
    const pitch = 0.26;
    const dir = new THREE.Vector3(
      Math.sin(yaw) * Math.cos(pitch),
      Math.sin(pitch),
      -Math.cos(yaw) * Math.cos(pitch),
    );
    const projHalfW = 0.5 * (size.x * Math.abs(Math.cos(yaw)) + size.z * Math.abs(Math.sin(yaw)));
    const projHalfH =
      0.5 *
      (size.y * Math.cos(pitch) +
        (size.x * Math.sin(yaw) + size.z * Math.cos(yaw)) * Math.sin(pitch) * 0.45);
    const vFov = THREE.MathUtils.degToRad(this.thumbCam.fov);
    const hFov = 2 * Math.atan(Math.tan(vFov / 2) * this.thumbCam.aspect);
    const dist =
      Math.max(projHalfH / Math.tan(vFov / 2), projHalfW / Math.tan(hFov / 2)) * 1.28 +
      Math.max(size.x, size.z) * 0.24;

    const lookAt = new THREE.Vector3(center.x, Math.max(0.46, center.y + 0.03), center.z + 0.04);
    this.thumbCam.position.copy(lookAt).addScaledVector(dir, dist);
    this.thumbCam.lookAt(lookAt);

    const w = this.thumbCanvas.width;
    const h = this.thumbCanvas.height;

    // Save main post-process uniform state before rendering offscreen thumbnail
    const prevTarget = this.renderer.getRenderTarget();
    const prevResX = this.postMaterial.uniforms.uResolution.value.x;
    const prevResY = this.postMaterial.uniforms.uResolution.value.y;
    const prevRetro = this.postMaterial.uniforms.uRetro.value;
    const prevSpeed = this.postMaterial.uniforms.uSpeedFactor.value;
    const prevBoost = this.postMaterial.uniforms.uBoostFactor.value;
    const prevDiffuse = this.postMaterial.uniforms.tDiffuse.value;

    this.renderer.setScissorTest(false);
    this.renderer.setRenderTarget(this.thumbRawTarget);
    this.renderer.clear(true, true, true);
    this.renderer.render(this.thumbScene, this.thumbCam);

    this.postMaterial.uniforms.tDiffuse.value = this.thumbRawTarget.texture;
    this.postMaterial.uniforms.uResolution.value.set(w, h);
    this.postMaterial.uniforms.uRetro.value = 0;
    this.postMaterial.uniforms.uSpeedFactor.value = 0;
    this.postMaterial.uniforms.uBoostFactor.value = 0;

    this.renderer.setRenderTarget(this.thumbPostTarget);
    this.renderer.clear(true, true, true);
    this.renderer.render(this.postScene, this.postCamera);

    this.renderer.readRenderTargetPixels(this.thumbPostTarget, 0, 0, w, h, this.thumbPixelBuf);

    // Restore renderer & post-process state cleanly
    this.postMaterial.uniforms.tDiffuse.value = prevDiffuse;
    this.postMaterial.uniforms.uResolution.value.set(prevResX, prevResY);
    this.postMaterial.uniforms.uRetro.value = prevRetro;
    this.postMaterial.uniforms.uSpeedFactor.value = prevSpeed;
    this.postMaterial.uniforms.uBoostFactor.value = prevBoost;
    this.renderer.setRenderTarget(prevTarget);

    // Cleanly dispose temporary car rig geometries & materials (preserve shared shadow texture)
    this.thumbMount.remove(rig.root);
    rig.root.traverse((obj) => {
      if (obj instanceof THREE.Mesh) {
        obj.geometry.dispose();
        if (Array.isArray(obj.material)) {
          for (const m of obj.material) m.dispose();
        } else {
          obj.material.dispose();
        }
      }
    });

    // Guard against transient WebGL context loss / incomplete readback returning blank alpha=0
    const midAlpha = this.thumbPixelBuf[(Math.floor(h / 2) * w + Math.floor(w / 2)) * 4 + 3];
    if (this.renderer.getContext().isContextLost() || this.thumbPixelBuf[3] === 0 || midAlpha === 0) {
      return '';
    }

    // Flip WebGL bottom-up rows into 2D canvas top-down ImageData
    const dst = this.thumbImgData.data;
    const rowBytes = w * 4;
    for (let y = 0; y < h; y++) {
      const srcOffset = (h - 1 - y) * rowBytes;
      const dstOffset = y * rowBytes;
      dst.set(this.thumbPixelBuf.subarray(srcOffset, srcOffset + rowBytes), dstOffset);
    }
    this.thumbCtx.putImageData(this.thumbImgData, 0, 0);
    const dataUrl = this.thumbCanvas.toDataURL('image/png');

    this.thumbCache.set(spec.id, dataUrl);
    return dataUrl;
  }

  /**
   * Load track world and spawn visual rigs for every car in the RaceSimulation.
   */
  loadRace(sim: RaceSimulation): void {
    this.clearRaceScene();
    const theme = TRACK_THEMES[sim.config.track.theme];

    this.currentTrackScene = buildTrackScene(sim.spline);
    this.raceScene.add(this.currentTrackScene.group);

    this.carRigs = sim.cars.map((car) => {
      const rig = buildCarVisualRig(
        car.spec.archetype,
        car.liveryPrimary,
        car.liverySecondary,
        car.liveryAccent,
        theme,
        car.isPlayer,
        car.isRemoteHuman ? car.name : undefined,
        car.isRemoteHuman ? car.avatarUrl : undefined,
        Boolean(car.isRemoteHuman && sim.config.noRemoteContact),
      );
      this.raceScene.add(rig.root);
      return rig;
    });

    // Particle InstancedMesh (faceted octahedrons for crisp low-poly smoke & sparks)
    const pGeo = new THREE.OctahedronGeometry(0.45, 0);
    const pMat = new THREE.MeshBasicMaterial({
      color: '#ffffff',
      transparent: true,
      opacity: 0.85,
    });
    this.particleMesh = new THREE.InstancedMesh(pGeo, pMat, MAX_PARTICLES);
    this.particleMesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    const zeroMat = new THREE.Matrix4().makeScale(0, 0, 0);
    for (let i = 0; i < MAX_PARTICLES; i++) {
      this.particles[i].active = false;
      this.particleMesh.setMatrixAt(i, zeroMat);
    }
    this.raceScene.add(this.particleMesh);
    this.setupWeatherParticles(theme.weather ?? 'clear');
    for (const slot of this.cameraSlots) {
      slot.camInitialized = false;
    }
    if (this.webxr.isPresenting()) {
      this.webxr.attachCamera(this.camera, this.raceScene);
    }
  }

  private setupWeatherParticles(kind: WeatherKind): void {
    this.weatherKind = kind;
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
    this.weatherMesh = new THREE.InstancedMesh(geo, mat, count);
    this.weatherMesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.weatherOffsets = new Float32Array(count * 3);
    for (let i = 0; i < count; i++) {
      this.weatherOffsets[i * 3] = (Math.random() - 0.5) * 64;
      this.weatherOffsets[i * 3 + 1] = Math.random() * 24;
      this.weatherOffsets[i * 3 + 2] = (Math.random() - 0.5) * 64;
    }
    this.raceScene.add(this.weatherMesh);
  }

  private updateWeatherParticles(anchor: THREE.Vector3, timeSec: number): void {
    if (!this.weatherMesh || this.weatherKind === 'clear') return;
    const count = this.weatherOffsets.length / 3;
    const fallSpeed =
      this.weatherKind === 'neon-rain' ? 38.0 : this.weatherKind === 'snow' ? 4.2 : 1.1;
    const driftSpeed =
      this.weatherKind === 'dust' ? 9.5 : this.weatherKind === 'snow' ? 2.6 : 1.5;
    const dummy = this.particleDummy;
    const boxXZ = 64;
    const boxY = 24;

    const wrap = (v: number, span: number) => ((((v % span) + span) % span) - span * 0.5);

    for (let i = 0; i < count; i++) {
      const ox = this.weatherOffsets[i * 3];
      const oy = this.weatherOffsets[i * 3 + 1];
      const oz = this.weatherOffsets[i * 3 + 2];

      const wx = anchor.x + wrap(ox + timeSec * driftSpeed - anchor.x, boxXZ);
      const wy = anchor.y - 2 + ((((oy - timeSec * fallSpeed) % boxY) + boxY) % boxY);
      const wz = anchor.z + wrap(oz + Math.sin(timeSec + i) * 1.4 - anchor.z, boxXZ);

      dummy.position.set(wx, wy, wz);
      if (this.weatherKind === 'neon-rain') {
        dummy.rotation.set(0.18, 0, 0.06);
      } else {
        dummy.rotation.set(timeSec * 1.5 + i, timeSec + i, 0);
      }
      dummy.scale.set(1, 1, 1);
      dummy.updateMatrix();
      this.weatherMesh.setMatrixAt(i, dummy.matrix);
    }
    this.weatherMesh.instanceMatrix.needsUpdate = true;
  }

  setGhostCar(ghost: GhostReplayData | null, archetype: ChassisArchetype = 'formula'): void {
    const key = ghost ? `${ghost.handle}:${ghost.lapMs}:${archetype}` : '';
    if (key === this.ghostRigKey) return;
    this.ghostRigKey = key;
    if (this.ghostRig) {
      this.raceScene.remove(this.ghostRig.root);
      this.ghostRig.dispose();
      this.ghostRig = null;
    }
    if (ghost) {
      const accent =
        ghost.handle === 'GOLD PAR'
          ? '#ffd43b'
          : ghost.handle === 'SILVER PAR'
            ? '#cbd5e1'
            : ghost.handle === 'BRONZE PAR'
              ? '#fb923c'
              : '#00f5ff';
      this.ghostRig = buildGhostCarRig(archetype, ghost.handle, accent);
      this.raceScene.add(this.ghostRig.root);
    }
  }

  private clearRaceScene(): void {
    if (this.currentTrackScene) {
      this.raceScene.remove(this.currentTrackScene.group);
      this.currentTrackScene.dispose();
      this.currentTrackScene = null;
    }
    for (const rig of this.carRigs) {
      this.raceScene.remove(rig.root);
    }
    this.carRigs = [];
    if (this.ghostRig) {
      this.raceScene.remove(this.ghostRig.root);
      this.ghostRig.dispose();
      this.ghostRig = null;
      this.ghostRigKey = '';
    }
    if (this.particleMesh) {
      this.raceScene.remove(this.particleMesh);
      this.particleMesh.geometry.dispose();
      (this.particleMesh.material as THREE.Material).dispose();
      this.particleMesh = null;
    }
    if (this.weatherMesh) {
      this.raceScene.remove(this.weatherMesh);
      this.weatherMesh.geometry.dispose();
      (this.weatherMesh.material as THREE.Material).dispose();
      this.weatherMesh = null;
      this.weatherKind = 'clear';
    }
  }

  resize(width: number, height: number): void {
    const w = Math.max(1, Math.floor(width));
    const h = Math.max(1, Math.floor(height));
    this.lastLogicalW = w;
    this.lastLogicalH = h;
    const pr = Math.min(window.devicePixelRatio || 1, 2);
    if (!this.webxr.isPresenting()) {
      this.renderer.setPixelRatio(pr);
      this.renderer.setSize(w, h, false);
    }
    this.renderTarget.setSize(Math.floor(w * pr), Math.floor(h * pr));

    const aspect = w / h;
    for (const slot of this.cameraSlots) {
      slot.camera.aspect = aspect;
      slot.camera.updateProjectionMatrix();
    }
    this.menuCamera.aspect = aspect;
    this.menuCamera.updateProjectionMatrix();

    this.postMaterial.uniforms.uResolution.value.set(w * pr, h * pr);
  }

  renderMenu(nowMs: number, settings: GameSettings): void {
    const t = nowMs * 0.001;
    if (this.menuSkyMat) {
      this.menuSkyMat.uniforms.uTime.value = t;
    }
    this.menuTurntable.rotation.y = t * 0.55;
    if (this.menuCarRig) {
      for (const w of this.menuCarRig.allWheelMeshes) {
        w.rotation.x = -t * 5.0;
      }
    }

    this.postMaterial.uniforms.uTime.value = t;
    this.postMaterial.uniforms.uSpeedFactor.value = 0;
    this.postMaterial.uniforms.uBoostFactor.value = 0;
    this.postMaterial.uniforms.uRetro.value = settings.retroFilter ? 1.0 : 0.0;
    this.postMaterial.uniforms.uReducedMotion.value = this.reducedMotion ? 1.0 : 0.0;

    this.renderer.setScissorTest(false);
    this.renderer.setViewport(0, 0, this.lastLogicalW, this.lastLogicalH);
    this.renderer.setRenderTarget(this.renderTarget);
    this.renderer.clear(true, true, true);
    this.renderer.render(this.menuScene, this.menuCamera);
    this.postMaterial.uniforms.tDiffuse.value = this.renderTarget.texture;
    this.renderer.setRenderTarget(null);
    this.renderer.setViewport(0, 0, this.lastLogicalW, this.lastLogicalH);
    this.renderer.render(this.postScene, this.postCamera);
  }

  renderRace(
    sim: RaceSimulation,
    dt: number,
    nowMs: number,
    settings: GameSettings,
    extras?: {
      playerCameraModes?: CameraMode[];
      activeGhost?: GhostReplayData | null;
      ghostDeltaMs?: number | null;
    },
  ): void {
    const t = nowMs * 0.001;
    const player = sim.playerCar;
    const humanCount = sim.humanCars.length;
    const inVR = this.webxr.isPresenting();
    const cameraModes = extras?.playerCameraModes ?? [settings.cameraMode];

    // 1. Update start gantry countdown lights & animated props
    if (this.currentTrackScene) {
      this.currentTrackScene.skyMaterial.uniforms.uTime.value = t;

      const lights = this.currentTrackScene.startLightMats;
      for (let i = 0; i < lights.length; i++) {
        if (sim.phase === 'countdown') {
          const litCount = Math.max(0, Math.min(5, Math.ceil((3.2 - sim.countdownSec) * 1.75)));
          const on = i < litCount;
          lights[i].uniforms.uColor.value.set(on ? '#ff2a2a' : '#2c1014');
          lights[i].uniforms.uEmissive.value.set(on ? '#ff2020' : '#180507');
        } else if (sim.raceTimeSec < 2.2) {
          lights[i].uniforms.uColor.value.set('#22ff66');
          lights[i].uniforms.uEmissive.value.set('#18dd55');
        } else {
          lights[i].uniforms.uColor.value.set('#18202c');
          lights[i].uniforms.uEmissive.value.set('#05080f');
        }
      }

      for (const prop of this.currentTrackScene.animatedProps) {
        prop.update(t);
      }
    }

    // 2. Sync all 3D car rigs using exact fractional-step interpolated poses
    const humanPoses = sim.humanCars.map((hc) => sim.getInterpolatedPose(hc));
    for (let i = 0; i < sim.cars.length; i++) {
      const car = sim.cars[i];
      const rig = this.carRigs[i];
      if (!rig) continue;
      const pose = car.isPlayer ? humanPoses[car.playerSlot] : sim.getInterpolatedPose(car);
      const isSingleCockpit =
        humanCount === 1 &&
        car.isPlayer &&
        (inVR || getPlayerCameraMode(cameraModes, 0, settings.cameraMode) === 'cockpit');
      updateCarVisualRig(rig, car, pose, isSingleCockpit, settings.speedUnit, nowMs);

      if (sim.phase !== 'countdown') {
        const speedMag = Math.hypot(car.vLong, car.vLat);
        const spinning = car.spinFactor > 0.35;
        const looseSurface = car.activeSurface !== 'asphalt' && speedMag > 20;
        const smokingTires =
          spinning ||
          (car.isDrifting && Math.abs(car.slipAngle) > 0.14) ||
          (car.tireSlip > 0.56 && speedMag > 20) ||
          looseSurface;
        const smokeProb = spinning
          ? 0.90
          : car.isPlayer
            ? car.isDrifting || car.tireSlip > 0.5
              ? 0.72
              : looseSurface
                ? 0.42
                : 0.68
            : looseSurface
              ? 0.16
              : 0.22;
        if (smokingTires && Math.random() < smokeProb) {
          const offsetBack = spinning ? (Math.random() - 0.5) * 2.8 : -1.55;
          const particleColor =
            car.activeSurface === 'gravel'
              ? '#d48b52'
              : car.activeSurface === 'ice'
                ? '#d8f3ff'
                : '#edf4ff';
          this.spawnParticle(
            pose.pos.x + pose.forward.x * offsetBack + (Math.random() - 0.5) * 1.4,
            pose.pos.y + 0.28,
            pose.pos.z + pose.forward.z * offsetBack + (Math.random() - 0.5) * 1.4,
            (Math.random() - 0.5) * (spinning ? 4.5 : 2.8),
            1.8 + Math.random() * (looseSurface ? 2.8 : 2.2),
            (Math.random() - 0.5) * (spinning ? 4.5 : 2.8),
            spinning ? 0.52 : looseSurface ? 0.44 : 0.38,
            spinning ? 0.78 : (looseSurface ? 0.58 : 0.48) + car.tireSlip * 0.22,
            particleColor,
          );
        }
        if (car.wallScraping > 0.35 && Math.random() < 0.7) {
          this.spawnParticle(
            pose.pos.x + pose.right.x * Math.sign(car.d) * 0.95,
            pose.pos.y + 0.45,
            pose.pos.z + pose.right.z * Math.sign(car.d) * 0.95,
            -pose.forward.x * 8 + (Math.random() - 0.5) * 6,
            3.5 + Math.random() * 4.0,
            -pose.forward.z * 8 + (Math.random() - 0.5) * 6,
            0.24,
            0.28,
            '#ffaa22',
          );
        }
      }
    }

    // 2b. Sync Time Attack Ghost Car rig using exact sub-millisecond interpolated lap clock
    // (matches sim.getInterpolatedPose so ghost never suffers 8.33ms physics substep aliasing!)
    const activeGhost = extras?.activeGhost ?? null;
    if (this.ghostRig && activeGhost) {
      const ghostElapsedMs =
        sim.phase === 'countdown' || player.lap < 1
          ? 0
          : Math.max(0, (sim.raceTimeSec + sim.accumulator - player.lapStartTime) * 1000);
      const ghostVisible = sim.phase !== 'countdown' && player.lap >= 1;
      this.ghostRig.root.visible = ghostVisible;
      if (ghostVisible) {
        const gPose = sampleGhostAtTime(activeGhost, sim.spline, ghostElapsedMs);
        updateGhostVisualRig(this.ghostRig, gPose);
      }
    }

    this.stepParticles(dt);

    // 3a. Stereoscopic WebXR VR Cockpit rendering path
    if (inVR) {
      this.webxr.updateRig(
        player,
        humanPoses[0],
        sim.cars.length,
        sim.config.timeAttack ? 9999 : sim.config.laps,
        extras?.ghostDeltaMs ?? null,
        settings,
        nowMs,
      );
      if (this.currentTrackScene) {
        this.currentTrackScene.skyMesh.position.copy(this.webxr.rig.position);
      }
      this.updateWeatherParticles(this.webxr.rig.position, t);
      this.renderer.setRenderTarget(null);
      this.renderer.render(this.raceScene, this.camera);
      return;
    }

    // 3b. Standard 1P or 2P/4P Multi-Viewport Split-Screen rendering into MSAA target + post-process
    // Note: THREE.WebGLRenderer.setViewport/setScissor multiply by devicePixelRatio automatically,
    // so pass logical CSS dimensions (lastLogicalW, lastLogicalH) for pixel-exact HiDPI / Retina split-screen!
    const logW = this.lastLogicalW;
    const logH = this.lastLogicalH;
    const viewports = computeSplitViewports(humanCount, settings.splitLayout, logW, logH);

    this.renderer.setRenderTarget(this.renderTarget);
    const prevAutoClear = this.renderer.autoClear;
    this.renderer.autoClear = false;
    this.renderer.setScissorTest(false);
    this.renderer.setViewport(0, 0, logW, logH);
    this.renderer.clear(true, true, true);

    for (let v = 0; v < viewports.length; v++) {
      const vp = viewports[v];
      const hc = sim.humanCars[vp.slot];
      const hPose = humanPoses[vp.slot];
      const camSlot = this.cameraSlots[vp.slot];
      const mode = getPlayerCameraMode(cameraModes, vp.slot, settings.cameraMode);

      const vpAspect = vp.w / Math.max(1, vp.h);
      if (Math.abs(camSlot.camera.aspect - vpAspect) > 1e-4) {
        camSlot.camera.aspect = vpAspect;
      }

      this.updateCamera(
        camSlot,
        hc,
        hPose,
        mode,
        dt,
        t,
        settings.cameraShake && !this.reducedMotion,
      );

      // In split-screen, toggle Cockpit visibility ONLY for the car currently being rendered in Cockpit mode!
      if (humanCount > 1) {
        for (let k = 0; k < sim.humanCars.length; k++) {
          const rig = this.carRigs[sim.humanCars[k].index];
          if (!rig) continue;
          const showCockpit = k === vp.slot && mode === 'cockpit';
          rig.exteriorGroup.visible = !showCockpit;
          rig.cockpitGroup.visible = showCockpit;
        }
      }

      if (this.currentTrackScene) {
        this.currentTrackScene.skyMesh.position.copy(camSlot.camera.position);
      }
      this.updateWeatherParticles(camSlot.camera.position, t);

      if (humanCount > 1) {
        this.renderer.setScissorTest(true);
        this.renderer.setViewport(vp.x, vp.y, vp.w, vp.h);
        this.renderer.setScissor(vp.x, vp.y, vp.w, vp.h);
      } else {
        this.renderer.setScissorTest(false);
        this.renderer.setViewport(0, 0, logW, logH);
      }

      this.renderer.clearDepth();
      this.renderer.render(this.raceScene, camSlot.camera);
    }

    this.renderer.setScissorTest(false);
    this.renderer.setViewport(0, 0, logW, logH);
    this.renderer.autoClear = prevAutoClear;

    // 4. Single-pass custom post-process shader (Sharp Arcade or Retro '94 CRT)
    const speedNorm =
      humanCount > 1 ? 0 : Math.max(0, Math.min(1, (player.speed - 52) / 36));
    this.postMaterial.uniforms.uTime.value = t;
    this.postMaterial.uniforms.uSpeedFactor.value = speedNorm;
    this.postMaterial.uniforms.uBoostFactor.value = humanCount === 1 && player.boostTimer > 0 ? 1.0 : 0.0;
    this.postMaterial.uniforms.uRetro.value = settings.retroFilter ? 1.0 : 0.0;
    this.postMaterial.uniforms.uReducedMotion.value = this.reducedMotion ? 1.0 : 0.0;

    this.postMaterial.uniforms.tDiffuse.value = this.renderTarget.texture;
    this.renderer.setRenderTarget(null);
    this.renderer.render(this.postScene, this.postCamera);
  }

  private updateCamera(
    slot: PlayerCameraRigState,
    car: RaceSimulation['playerCar'],
    pose: ReturnType<RaceSimulation['getInterpolatedPose']>,
    mode: CameraMode,
    dt: number,
    timeSec: number,
    allowShake: boolean,
  ): void {
    const cam = slot.camera;
    const pos = this.tmpPos.set(pose.pos.x, pose.pos.y, pose.pos.z);
    const fwd = this.tmpFwd.set(pose.forward.x, pose.forward.y, pose.forward.z);
    const travelFwd = this.tmpTravelFwd.set(pose.travelForward.x, pose.travelForward.y, pose.travelForward.z);
    const up = this.tmpUp.set(pose.up.x, pose.up.y, pose.up.z);
    const right = this.tmpRight.set(pose.right.x, pose.right.y, pose.right.z);

    // True Hor+ vertical FOV: keeps vertical view stable across 16:9 / 21:9 / 32:9, widens slightly for 4:3 / narrow 2P vertical
    const baseVfov = mode === 'cockpit' ? 68 : mode === 'hood' ? 66 : 60;
    const aspectAdjust = cam.aspect < 1.5 ? (1.5 - cam.aspect) * 14 : 0;
    const speedFov = Math.max(0, (car.speed - 35) * 0.22) + (car.boostTimer > 0 ? 5.5 : 0);
    const targetFov = Math.min(92, baseVfov + aspectAdjust + speedFov);
    cam.fov += (targetFov - cam.fov) * Math.min(1, dt * 8);
    cam.updateProjectionMatrix();

    // Smooth harmonic tactile rumble on curbs, off-track gravel, impacts & boost
    let shakeX = 0;
    let shakeY = 0;
    if (allowShake) {
      const mag =
        (car.onCurb ? 0.038 : 0) +
        (car.offTrack ? 0.05 : 0) +
        car.collisionImpulse * 0.22 +
        (car.boostTimer > 0 ? 0.022 : 0);
      if (mag > 0.004) {
        shakeX = Math.sin(timeSec * 53.0) * mag * 0.65;
        shakeY = Math.cos(timeSec * 67.0) * mag * 0.65;
      }
    }

    if (mode === 'cockpit') {
      const eye = this.tmpEye
        .copy(pos)
        .addScaledVector(up, 1.12)
        .addScaledVector(fwd, -0.02)
        .addScaledVector(right, shakeX * 0.35)
        .addScaledVector(up, shakeY * 0.35);
      const look = this.tmpLook.copy(eye).addScaledVector(fwd, 36).addScaledVector(up, -2.2);
      cam.position.copy(eye);
      cam.up.copy(up);
      cam.lookAt(look);
      slot.camInitialized = false;
      return;
    }

    if (mode === 'hood') {
      const eye = this.tmpEye
        .copy(pos)
        .addScaledVector(up, 1.05)
        .addScaledVector(fwd, 1.05)
        .addScaledVector(right, shakeX * 0.45)
        .addScaledVector(up, shakeY * 0.45);
      const look = this.tmpLook.copy(eye).addScaledVector(fwd, 40).addScaledVector(up, -1.0);
      cam.position.copy(eye);
      cam.up.copy(up);
      cam.lookAt(look);
      slot.camInitialized = false;
      return;
    }

    // Car-relative damped chase camera with physical G-force weight feel
    const baseBack = mode === 'chase-close' ? 6.0 : 8.1;
    const speedStretch = Math.max(0, (car.speed - 30) / 60) * 0.8 + (car.boostTimer > 0 ? 0.6 : 0);
    const longGPull = Math.max(-0.55, Math.min(0.45, car.longG * 0.14));
    const targetBack = baseBack + speedStretch + longGPull;
    const targetLatShift = Math.max(-0.85, Math.min(0.85, -car.latG * 0.15));
    const height = mode === 'chase-close' ? 2.4 : 3.2;
    const lookAhead = mode === 'chase-close' ? 14.5 : 18.0;

    if (!slot.camInitialized) {
      slot.camSmoothFwd.copy(travelFwd);
      slot.camSmoothUp.set(0, 1, 0).lerp(up, 0.42).normalize();
      slot.camSmoothBackDist = targetBack;
      slot.camSmoothLatShift = 0;
      slot.camInitialized = true;
    } else {
      const orientAlpha = 1 - Math.exp(-dt * 9.5);
      const distAlpha = 1 - Math.exp(-dt * 6.0);
      const latAlpha = 1 - Math.exp(-dt * 6.5);
      slot.camSmoothFwd.lerp(travelFwd, orientAlpha).normalize();
      this.tmpTargetUp.set(0, 1, 0).lerp(up, 0.42).normalize();
      slot.camSmoothUp.lerp(this.tmpTargetUp, orientAlpha).normalize();
      slot.camSmoothBackDist += (targetBack - slot.camSmoothBackDist) * distAlpha;
      slot.camSmoothLatShift += (targetLatShift - slot.camSmoothLatShift) * latAlpha;
    }

    this.tmpCamRight.crossVectors(slot.camSmoothFwd, slot.camSmoothUp).normalize();

    cam.position
      .copy(pos)
      .addScaledVector(slot.camSmoothFwd, -slot.camSmoothBackDist)
      .addScaledVector(this.tmpCamRight, slot.camSmoothLatShift)
      .addScaledVector(up, height)
      .addScaledVector(right, shakeX)
      .addScaledVector(up, shakeY);
    cam.up.copy(slot.camSmoothUp);
    cam.lookAt(
      pos.x + slot.camSmoothFwd.x * lookAhead + up.x * 1.1,
      pos.y + slot.camSmoothFwd.y * lookAhead + up.y * 1.1,
      pos.z + slot.camSmoothFwd.z * lookAhead + up.z * 1.1,
    );
  }

  private spawnParticle(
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
    const p = this.particles[this.particleCursor];
    this.particleCursor = (this.particleCursor + 1) % MAX_PARTICLES;
    p.active = true;
    p.pos.set(x, y, z);
    p.vel.set(vx, vy, vz);
    p.age = 0;
    p.life = life;
    p.size = size;
    p.color.set(hex);
  }

  private stepParticles(dt: number): void {
    if (!this.particleMesh) return;
    const dummy = this.particleDummy;
    let dirty = false;

    for (let i = 0; i < MAX_PARTICLES; i++) {
      const p = this.particles[i];
      if (!p.active) continue;
      dirty = true;
      p.age += dt;
      if (p.age >= p.life) {
        p.active = false;
        dummy.scale.set(0, 0, 0);
        dummy.updateMatrix();
        this.particleMesh.setMatrixAt(i, dummy.matrix);
        continue;
      }
      p.pos.addScaledVector(p.vel, dt);
      p.vel.y -= 3.5 * dt;
      const t = p.age / p.life;
      const sc = p.size * (1.0 - t * 0.75);
      dummy.position.copy(p.pos);
      dummy.rotation.set(p.age * 4, p.age * 3, 0);
      dummy.scale.set(sc, sc, sc);
      dummy.updateMatrix();
      this.particleMesh.setMatrixAt(i, dummy.matrix);
      this.particleMesh.setColorAt(i, p.color);
    }

    if (dirty) {
      this.particleMesh.instanceMatrix.needsUpdate = true;
      if (this.particleMesh.instanceColor) this.particleMesh.instanceColor.needsUpdate = true;
    }
  }
}
