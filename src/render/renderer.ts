import * as THREE from 'three';
import { TRACK_THEMES } from '../content/tracks';
import type { RaceSimulation } from '../sim/raceState';
import type {
  CarSpec,
  CameraMode,
  ChassisArchetype,
  GameSettings,
  GhostReplayData,
  TrackDefinition,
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
import { RaceCameraRig } from './scene/cameraRig';
import { CarThumbnailStudio } from './scene/carThumbStudio';
import { MenuShowroomScene } from './scene/menuShowroom';
import { RaceRibbonManager, SkidmarkSystem } from './scene/skidRibbons';
import { RaceParticleSystem, WeatherFieldSystem } from './scene/weatherParticles';
import {
  createBloomExtractMaterial,
  createKawaseBlurMaterial,
  createPostProcessMaterial,
} from './shaders';
import { computeSplitViewports, getPlayerCameraMode, type SplitViewport } from './splitScreen';
import type { BuiltTrackScene } from './trackMesh';
import { WebXRCockpitController } from './webxr';

type RacePose = ReturnType<RaceSimulation['getInterpolatedPose']>;

function createResilientWebGLRenderer(canvas: HTMLCanvasElement): {
  renderer: THREE.WebGLRenderer;
  fallbackMode: boolean;
} {
  try {
    return {
      renderer: new THREE.WebGLRenderer({
        canvas,
        antialias: true,
        powerPreference: 'high-performance',
        alpha: false,
      }),
      fallbackMode: false,
    };
  } catch {
    // Graceful recovery on blocklisted GPUs, low-VRAM drivers, or browsers that reject MSAA / high-performance hints
    return {
      renderer: new THREE.WebGLRenderer({
        canvas,
        antialias: false,
        powerPreference: 'default',
        failIfMajorPerformanceCaveat: false,
        alpha: false,
      }),
      fallbackMode: true,
    };
  }
}

function resolveGhostAccentHex(handle: string, explicitAccent?: string): string {
  if (explicitAccent) return explicitAccent;
  if (handle === 'GOLD PAR') return '#ffd43b';
  if (handle === 'SILVER PAR') return '#cbd5e1';
  if (handle === 'BRONZE PAR') return '#fb923c';
  if (handle === 'PB' || handle === 'YOU (PB)') return '#34d399';
  return '#00f5ff';
}

interface GhostRigEntry {
  key: string;
  ghost: GhostReplayData;
  rig: GhostVisualRig;
}

export class ArcadeRenderer {
  readonly renderer: THREE.WebGLRenderer;
  readonly canvas: HTMLCanvasElement;
  readonly fallbackWebglMode: boolean;
  private contextLost = false;
  private raceLoadSeq = 0;

  private raceScene = new THREE.Scene();
  private cameraRig = new RaceCameraRig();
  private menuShowroom = new MenuShowroomScene();
  private thumbStudio = new CarThumbnailStudio();
  private particles = new RaceParticleSystem();
  private weather = new WeatherFieldSystem();
  private skidmarks = new SkidmarkSystem();
  private ribbons = new RaceRibbonManager();
  readonly webxr: WebXRCockpitController;

  // Post-processing MSAA target + True Multi-Pass Kawase Bloom ping-pong targets
  private renderTarget: THREE.WebGLRenderTarget;
  private bloomTargetA: THREE.WebGLRenderTarget;
  private bloomTargetB: THREE.WebGLRenderTarget;
  private bloomTargetC: THREE.WebGLRenderTarget;
  private bloomScene = new THREE.Scene();
  private bloomExtractMat: THREE.ShaderMaterial;
  private kawaseBlurMat: THREE.ShaderMaterial;
  private bloomQuad: THREE.Mesh;
  private postScene = new THREE.Scene();
  private postCamera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  private postMaterial: THREE.ShaderMaterial;

  // Active race state
  private currentTrackScene: BuiltTrackScene | null = null;
  private activeRaceIsNight = false;
  private carRigs: CarVisualRig[] = [];
  private ghostRigs: GhostRigEntry[] = [];

  private reducedMotion = false;
  private lastLogicalW = 1280;
  private lastLogicalH = 720;

  constructor(
    canvas: HTMLCanvasElement,
    xrCallbacks?: {
      onSessionStart: () => void;
      onSessionEnd: () => void;
      onContextLost?: () => void;
      onContextRestored?: () => void;
    },
  ) {
    this.canvas = canvas;
    const created = createResilientWebGLRenderer(canvas);
    this.renderer = created.renderer;
    this.fallbackWebglMode = created.fallbackMode;
    const pr = Math.min(window.devicePixelRatio || 1, 2);
    this.renderer.setPixelRatio(pr);
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.toneMapping = THREE.NoToneMapping; // Handled in our custom ACES post shader

    const w = Math.max(1, canvas.clientWidth || window.innerWidth);
    const h = Math.max(1, canvas.clientHeight || window.innerHeight);
    this.lastLogicalW = w;
    this.lastLogicalH = h;
    this.renderer.setSize(w, h, false);

    const pxW = Math.max(1, Math.floor(w * pr));
    const pxH = Math.max(1, Math.floor(h * pr));

    // WebGL2 MSAA render target for crisp edges (auto-disables MSAA in fallback/WebGL1 mode)
    const msaaSamples = !this.fallbackWebglMode && this.renderer.capabilities.isWebGL2 ? 4 : 0;
    this.renderTarget = new THREE.WebGLRenderTarget(pxW, pxH, {
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
      type: THREE.UnsignedByteType,
      samples: msaaSamples,
    });

    canvas.addEventListener('webglcontextlost', (ev) => {
      ev.preventDefault();
      this.contextLost = true;
      xrCallbacks?.onContextLost?.();
    });
    canvas.addEventListener('webglcontextrestored', () => {
      this.contextLost = false;
      this.thumbStudio.clearCache();
      this.resize(this.lastLogicalW, this.lastLogicalH);
      xrCallbacks?.onContextRestored?.();
    });

    const bloomOpts: THREE.RenderTargetOptions = {
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
      type: THREE.UnsignedByteType,
      samples: 0,
      depthBuffer: false,
      stencilBuffer: false,
    };
    this.bloomTargetA = new THREE.WebGLRenderTarget(
      Math.max(1, Math.floor(pxW / 4)),
      Math.max(1, Math.floor(pxH / 4)),
      bloomOpts,
    );
    this.bloomTargetB = new THREE.WebGLRenderTarget(
      Math.max(1, Math.floor(pxW / 8)),
      Math.max(1, Math.floor(pxH / 8)),
      bloomOpts,
    );
    this.bloomTargetC = new THREE.WebGLRenderTarget(
      Math.max(1, Math.floor(pxW / 4)),
      Math.max(1, Math.floor(pxH / 4)),
      bloomOpts,
    );

    const quadGeo = new THREE.PlaneGeometry(2, 2);
    this.bloomExtractMat = createBloomExtractMaterial();
    this.kawaseBlurMat = createKawaseBlurMaterial();
    this.bloomQuad = new THREE.Mesh(quadGeo, this.bloomExtractMat);
    this.bloomScene.add(this.bloomQuad);

    this.postMaterial = createPostProcessMaterial();
    this.postScene.add(new THREE.Mesh(quadGeo, this.postMaterial));

    this.webxr = new WebXRCockpitController(this.renderer, {
      onSessionStart: () => {
        this.webxr.attachCamera(this.cameraRig.primaryCamera, this.raceScene);
        xrCallbacks?.onSessionStart();
      },
      onSessionEnd: () => {
        this.webxr.detachCamera(this.cameraRig.primaryCamera, this.raceScene);
        this.resize(this.lastLogicalW, this.lastLogicalH);
        xrCallbacks?.onSessionEnd();
      },
    });

    this.reducedMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;
  }

  /**
   * 3-pass quarter/eighth-resolution Kawase Bloom extractor & blur cascade.
   */
  private runBloomPass(sourceTex: THREE.Texture, isNight: boolean): void {
    const prevAutoClear = this.renderer.autoClear;
    this.renderer.autoClear = false;
    this.renderer.setScissorTest(false);

    // Pass 1: Extract bright emissives & glints (renderTarget -> bloomTargetA @ 1/4 res)
    this.bloomExtractMat.uniforms.tDiffuse.value = sourceTex;
    this.bloomExtractMat.uniforms.uThreshold.value = isNight ? 0.72 : 0.87;
    this.bloomExtractMat.uniforms.uSoftKnee.value = isNight ? 0.36 : 0.28;
    this.bloomQuad.material = this.bloomExtractMat;
    this.renderer.setRenderTarget(this.bloomTargetA);
    this.renderer.render(this.bloomScene, this.postCamera);

    // Pass 2: Kawase blur downsample (bloomTargetA -> bloomTargetB @ 1/8 res, offset 1.5)
    this.kawaseBlurMat.uniforms.tDiffuse.value = this.bloomTargetA.texture;
    this.kawaseBlurMat.uniforms.uTexelSize.value.set(
      1 / Math.max(1, this.bloomTargetA.width),
      1 / Math.max(1, this.bloomTargetA.height),
    );
    this.kawaseBlurMat.uniforms.uOffset.value = 1.5;
    this.bloomQuad.material = this.kawaseBlurMat;
    this.renderer.setRenderTarget(this.bloomTargetB);
    this.renderer.render(this.bloomScene, this.postCamera);

    // Pass 3: Kawase blur upsample (bloomTargetB -> bloomTargetC @ 1/4 res, offset 2.5)
    this.kawaseBlurMat.uniforms.tDiffuse.value = this.bloomTargetB.texture;
    this.kawaseBlurMat.uniforms.uTexelSize.value.set(
      1 / Math.max(1, this.bloomTargetB.width),
      1 / Math.max(1, this.bloomTargetB.height),
    );
    this.kawaseBlurMat.uniforms.uOffset.value = 2.5;
    this.bloomQuad.material = this.kawaseBlurMat;
    this.renderer.setRenderTarget(this.bloomTargetC);
    this.renderer.render(this.bloomScene, this.postCamera);

    this.renderer.autoClear = prevAutoClear;
  }

  private compositeBloomPost(
    t: number,
    speedFactor: number,
    boostFactor: number,
    retroFilter: boolean,
    isNight: boolean,
  ): void {
    this.runBloomPass(this.renderTarget.texture, isNight);

    const u = this.postMaterial.uniforms;
    u.uTime.value = t;
    u.uSpeedFactor.value = speedFactor;
    u.uBoostFactor.value = boostFactor;
    u.uRetro.value = retroFilter ? 1.0 : 0.0;
    u.uReducedMotion.value = this.reducedMotion ? 1.0 : 0.0;
    u.tDiffuse.value = this.renderTarget.texture;
    u.tBloom.value = this.bloomTargetC.texture;
    u.uHasBloom.value = 1.0;
    u.uBloomStrength.value = isNight ? 0.85 : 0.52;

    this.renderer.setRenderTarget(null);
    this.renderer.setViewport(0, 0, this.lastLogicalW, this.lastLogicalH);
    this.renderer.render(this.postScene, this.postCamera);
  }

  /**
   * Update the 3D showcase car & backdrop theme behind the main menu.
   */
  setMenuShowcase(spec: CarSpec, track: TrackDefinition): void {
    this.menuShowroom.setShowcase(spec, track);
  }

  getCachedCarThumbnail(carId: string, expectedSpec?: CarSpec): string | undefined {
    return this.thumbStudio.getCached(carId, expectedSpec);
  }

  invalidateCarThumbnail(carId?: string): void {
    this.thumbStudio.invalidate(carId);
  }

  /**
   * Render & cache a supersampled 3D front-3/4 showroom thumbnail for any CarSpec
   * using the active WebGLRenderer and exact in-game flat-shaded shaders.
   */
  renderCarThumbnail(spec: CarSpec): string {
    return this.thumbStudio.render(
      spec,
      this.renderer,
      this.postScene,
      this.postCamera,
      this.postMaterial,
    );
  }

  /**
   * Lazily load track world and spawn visual rigs for every car in the RaceSimulation.
   * Guarded by a monotonic load sequence so rapid overlapping calls dispose stale tracks cleanly.
   */
  async loadRace(sim: RaceSimulation): Promise<void> {
    const loadSeq = ++this.raceLoadSeq;
    this.clearRaceScene();
    const theme = TRACK_THEMES[sim.config.track.theme];

    const { buildTrackScene } = await import('./trackMesh');
    if (loadSeq !== this.raceLoadSeq) return;

    const builtTrack = await buildTrackScene(sim.spline, {
      showPitStrip: Boolean(sim.config.damageEnabled && !sim.config.timeAttack),
    });
    if (loadSeq !== this.raceLoadSeq) {
      builtTrack.dispose();
      return;
    }

    this.activeRaceIsNight = theme.isNight;
    this.currentTrackScene = builtTrack;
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
        car.raceNumber,
      );
      this.raceScene.add(rig.root);
      return rig;
    });

    this.particles.attach(this.raceScene, theme);
    this.skidmarks.attach(this.raceScene, sim.cars.length);
    this.ribbons.attach(this.raceScene, theme.isNight);
    this.weather.setup(this.raceScene, theme.weather ?? 'clear');
    this.cameraRig.reset();

    if (this.webxr.isPresenting()) {
      this.webxr.attachCamera(this.cameraRig.primaryCamera, this.raceScene);
    }
  }

  setGhostCars(
    entries: ReadonlyArray<{
      ghost: GhostReplayData;
      archetype?: ChassisArchetype;
      accentHex?: string;
    }>,
  ): void {
    const capped = entries.slice(0, 4);
    const nextKeys = capped.map((e) => {
      const arch = e.archetype ?? 'formula';
      const acc = resolveGhostAccentHex(e.ghost.handle, e.accentHex);
      return `${e.ghost.handle}:${e.ghost.lapMs}:${arch}:${acc}`;
    });
    const unchanged =
      nextKeys.length === this.ghostRigs.length &&
      nextKeys.every((k, i) => k === this.ghostRigs[i].key);
    if (unchanged) {
      for (let i = 0; i < capped.length; i++) {
        this.ghostRigs[i].ghost = capped[i].ghost;
      }
      return;
    }

    const reusable = new Map<string, GhostRigEntry>();
    for (const old of this.ghostRigs) reusable.set(old.key, old);

    const nextRigs: GhostRigEntry[] = [];
    for (let i = 0; i < capped.length; i++) {
      const key = nextKeys[i];
      const existing = reusable.get(key);
      if (existing) {
        existing.ghost = capped[i].ghost;
        reusable.delete(key);
        nextRigs.push(existing);
      } else {
        const arch = capped[i].archetype ?? 'formula';
        const acc = resolveGhostAccentHex(capped[i].ghost.handle, capped[i].accentHex);
        const rig = buildGhostCarRig(arch, capped[i].ghost.handle, acc);
        this.raceScene.add(rig.root);
        nextRigs.push({ key, ghost: capped[i].ghost, rig });
      }
    }

    for (const stale of reusable.values()) {
      this.raceScene.remove(stale.rig.root);
      stale.rig.dispose();
    }
    this.ghostRigs = nextRigs;
  }

  setGhostCar(ghost: GhostReplayData | null, archetype: ChassisArchetype = 'formula'): void {
    this.setGhostCars(ghost ? [{ ghost, archetype }] : []);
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
    for (const entry of this.ghostRigs) {
      this.raceScene.remove(entry.rig.root);
      entry.rig.dispose();
    }
    this.ghostRigs = [];
    this.particles.dispose(this.raceScene);
    this.skidmarks.dispose(this.raceScene);
    this.ribbons.dispose(this.raceScene);
    this.weather.dispose(this.raceScene);
  }

  resize(width: number, height: number): void {
    const w = Math.max(1, Math.floor(width));
    const h = Math.max(1, Math.floor(height));
    this.lastLogicalW = w;
    this.lastLogicalH = h;
    if (this.contextLost) return;
    const pr = Math.min(window.devicePixelRatio || 1, 2);
    if (!this.webxr.isPresenting()) {
      this.renderer.setPixelRatio(pr);
      this.renderer.setSize(w, h, false);
    }
    const pxW = Math.max(1, Math.floor(w * pr));
    const pxH = Math.max(1, Math.floor(h * pr));
    this.renderTarget.setSize(pxW, pxH);
    this.bloomTargetA.setSize(Math.max(1, Math.floor(pxW / 4)), Math.max(1, Math.floor(pxH / 4)));
    this.bloomTargetB.setSize(Math.max(1, Math.floor(pxW / 8)), Math.max(1, Math.floor(pxH / 8)));
    this.bloomTargetC.setSize(Math.max(1, Math.floor(pxW / 4)), Math.max(1, Math.floor(pxH / 4)));

    const aspect = w / h;
    this.cameraRig.resizeAspect(aspect);
    this.menuShowroom.resizeAspect(aspect);
    this.postMaterial.uniforms.uResolution.value.set(pxW, pxH);
  }

  renderMenu(nowMs: number, settings: GameSettings): void {
    if (this.contextLost) return;
    const t = nowMs * 0.001;
    this.menuShowroom.renderToTarget(
      t,
      this.lastLogicalW,
      this.lastLogicalH,
      this.reducedMotion,
      this.renderer,
      this.renderTarget,
    );
    this.compositeBloomPost(t, 0, 0, settings.retroFilter, this.menuShowroom.isNightTheme);
  }

  private updateTrackSceneFrame(sim: RaceSimulation, t: number): void {
    if (!this.currentTrackScene) return;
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
    this.currentTrackScene.stuntController?.update(sim.raceTimeSec, t, sim.playerCar);
  }

  private syncRaceCarsAndVfx(
    sim: RaceSimulation,
    dt: number,
    nowMs: number,
    t: number,
    settings: GameSettings,
    humanPoses: RacePose[],
    cameraModes: CameraMode[],
    inVR: boolean,
    isNight: boolean,
    spectateActive = false,
  ): void {
    const humanCount = sim.humanCars.length;
    const pPose0 = humanPoses[0];
    let skidEmitted = false;
    const ribbonSlots = this.ribbons.assignSlots(sim, humanPoses);
    this.ribbons.updateBoostShimmer(t);

    const singleCockpitActive =
      humanCount === 1 &&
      !spectateActive &&
      (inVR || getPlayerCameraMode(cameraModes, 0, settings.cameraMode) === 'cockpit');

    const startShieldActive = sim.startGhostShieldRemainingSec > 0;
    const shieldBlink = startShieldActive ? (Math.floor(nowMs / 95) & 1) === 0 : false;

    for (let i = 0; i < sim.cars.length; i++) {
      const car = sim.cars[i];
      const rig = this.carRigs[i];
      if (!rig) continue;
      const pose = car.isPlayer ? humanPoses[car.playerSlot] : sim.getInterpolatedPose(car);
      const isSingleCockpit = singleCockpitActive && car.isPlayer;
      updateCarVisualRig(rig, car, pose, isSingleCockpit, settings.speedUnit, nowMs);

      if (car.eliminated) {
        rig.root.visible = car.speed > 2.5 && (Math.floor(nowMs / 110) & 1) === 0;
      } else if (startShieldActive && car.isRemoteHuman) {
        rig.exteriorGroup.visible = !shieldBlink || rig.cockpitGroup.visible;
      } else if (!isSingleCockpit) {
        rig.root.visible = true;
      }

      const dxP = pose.pos.x - pPose0.pos.x;
      const dyP = pose.pos.y - pPose0.pos.y;
      const dzP = pose.pos.z - pPose0.pos.z;
      const nearPlayer = car.isPlayer || dxP * dxP + dyP * dyP + dzP * dzP < 85 * 85;
      const speedMag = Math.hypot(car.vLong, car.vLat);

      if (this.skidmarks.updateCar(i, car, pose, sim.phase, nearPlayer, speedMag, dt)) {
        skidEmitted = true;
      }
      this.ribbons.updateCar(i, ribbonSlots[i], car, pose, sim.phase, speedMag, isNight, dt);

      if (sim.phase !== 'countdown' && dt > 0 && nearPlayer) {
        this.particles.emitCarVfx(car, pose, speedMag, isNight);
      }
    }

    this.skidmarks.step(dt, skidEmitted);
    this.ribbons.flush();
  }

  private syncTimeAttackGhosts(sim: RaceSimulation, fallbackGhost: GhostReplayData | null): void {
    if (this.ghostRigs.length === 0) return;
    const player = sim.playerCar;
    const ghostVisible = sim.phase !== 'countdown' && player.lap >= 1;
    const ghostElapsedMs = ghostVisible
      ? Math.max(0, (sim.raceTimeSec + sim.accumulator - player.lapStartTime) * 1000)
      : 0;
    for (let i = 0; i < this.ghostRigs.length; i++) {
      const entry = this.ghostRigs[i];
      entry.rig.root.visible = ghostVisible;
      if (!ghostVisible) continue;
      const gData = entry.ghost ?? fallbackGhost;
      if (!gData) continue;
      const gPose = sampleGhostAtTime(gData, sim.spline, ghostElapsedMs);
      updateGhostVisualRig(entry.rig, gPose);
    }
  }

  private applySplitCockpitVisibility(
    sim: RaceSimulation,
    activeSlot: number,
    mode: CameraMode,
  ): void {
    for (let k = 0; k < sim.humanCars.length; k++) {
      const rig = this.carRigs[sim.humanCars[k].index];
      if (!rig) continue;
      const showCockpit = k === activeSlot && mode === 'cockpit';
      rig.exteriorGroup.visible = !showCockpit;
      rig.cockpitGroup.visible = showCockpit;
    }
  }

  private renderSplitViewport(
    vp: SplitViewport,
    sim: RaceSimulation,
    humanPoses: RacePose[],
    cameraModes: CameraMode[],
    playerLookBack: boolean[] | undefined,
    settings: GameSettings,
    dt: number,
    t: number,
    spectate?: { car: RaceSimulation['playerCar']; tvDirector: boolean },
  ): void {
    const humanCount = sim.humanCars.length;
    const hc = humanCount === 1 && spectate ? spectate.car : sim.humanCars[vp.slot];
    const hPose =
      humanCount === 1 && spectate ? sim.getInterpolatedPose(spectate.car) : humanPoses[vp.slot];
    const camSlot = this.cameraRig.getSlot(vp.slot);
    const mode =
      humanCount === 1 && spectate
        ? 'chase-far'
        : getPlayerCameraMode(cameraModes, vp.slot, settings.cameraMode);

    const vpAspect = vp.w / Math.max(1, vp.h);
    if (Math.abs(camSlot.camera.aspect - vpAspect) > 1e-4) {
      camSlot.camera.aspect = vpAspect;
    }

    if (humanCount === 1 && spectate?.tvDirector) {
      this.cameraRig.updateTvDirector(vp.slot, hc, hPose, sim, dt, t);
    } else {
      this.cameraRig.updateSlot(
        vp.slot,
        hc,
        hPose,
        mode,
        dt,
        t,
        settings.cameraShake && !this.reducedMotion && !spectate,
        this.reducedMotion,
        !spectate && Boolean(playerLookBack?.[vp.slot]),
      );
    }

    if (humanCount > 1) {
      this.applySplitCockpitVisibility(sim, vp.slot, mode);
    }
    if (this.currentTrackScene) {
      this.currentTrackScene.skyMesh.position.copy(camSlot.camera.position);
    }
    this.weather.update(camSlot.camera.position, t);

    if (humanCount > 1) {
      this.renderer.setScissorTest(true);
      this.renderer.setViewport(vp.x, vp.y, vp.w, vp.h);
      this.renderer.setScissor(vp.x, vp.y, vp.w, vp.h);
    } else {
      this.renderer.setScissorTest(false);
      this.renderer.setViewport(0, 0, this.lastLogicalW, this.lastLogicalH);
    }

    this.renderer.clearDepth();
    this.renderer.render(this.raceScene, camSlot.camera);
  }

  private renderRaceViewportsAndPost(
    sim: RaceSimulation,
    humanPoses: RacePose[],
    cameraModes: CameraMode[],
    playerLookBack: boolean[] | undefined,
    settings: GameSettings,
    dt: number,
    t: number,
    isNight: boolean,
    spectate?: { car: RaceSimulation['playerCar']; tvDirector: boolean },
  ): void {
    const focusCar = spectate?.car ?? sim.playerCar;
    const humanCount = sim.humanCars.length;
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
      this.renderSplitViewport(
        viewports[v],
        sim,
        humanPoses,
        cameraModes,
        playerLookBack,
        settings,
        dt,
        t,
        spectate,
      );
    }

    this.renderer.setScissorTest(false);
    this.renderer.setViewport(0, 0, logW, logH);
    this.renderer.autoClear = prevAutoClear;

    const speedNorm = humanCount > 1 ? 0 : Math.max(0, Math.min(1, (focusCar.speed - 52) / 36));
    const boostFactor =
      humanCount === 1 && (focusCar.boostTimer > 0 || focusCar.padBoostTimer > 0) ? 1.0 : 0.0;
    this.compositeBloomPost(t, speedNorm, boostFactor, settings.retroFilter, isNight);
  }

  renderRace(
    sim: RaceSimulation,
    dt: number,
    nowMs: number,
    settings: GameSettings,
    extras?: {
      playerCameraModes?: CameraMode[];
      playerLookBack?: boolean[];
      activeGhost?: GhostReplayData | null;
      ghostDeltaMs?: number | null;
      spectateCarIndex?: number | null;
      spectateTvDirector?: boolean;
    },
  ): void {
    if (this.contextLost) return;
    const t = nowMs * 0.001;
    const player = sim.playerCar;
    const inVR = this.webxr.isPresenting();
    const cameraModes = extras?.playerCameraModes ?? [settings.cameraMode];
    const isNight = this.activeRaceIsNight;
    const specCar =
      !inVR &&
      sim.humanCars.length === 1 &&
      extras?.spectateCarIndex !== undefined &&
      extras?.spectateCarIndex !== null
        ? (sim.cars[extras.spectateCarIndex] ?? null)
        : null;
    const spectate = specCar
      ? { car: specCar, tvDirector: Boolean(extras?.spectateTvDirector) }
      : undefined;

    this.updateTrackSceneFrame(sim, t);

    const humanPoses = sim.humanCars.map((hc) => sim.getInterpolatedPose(hc));
    this.syncRaceCarsAndVfx(
      sim,
      dt,
      nowMs,
      t,
      settings,
      humanPoses,
      cameraModes,
      inVR,
      isNight,
      Boolean(spectate),
    );
    this.syncTimeAttackGhosts(sim, extras?.activeGhost ?? null);
    this.particles.step(dt);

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
      this.weather.update(this.webxr.rig.position, t);
      this.renderer.setRenderTarget(null);
      this.renderer.render(this.raceScene, this.cameraRig.primaryCamera);
      return;
    }

    this.renderRaceViewportsAndPost(
      sim,
      humanPoses,
      cameraModes,
      extras?.playerLookBack,
      settings,
      dt,
      t,
      isNight,
      spectate,
    );
  }
}
