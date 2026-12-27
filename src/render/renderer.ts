import * as THREE from 'three';
import { TRACK_THEMES } from '../content/tracks';
import { RaceSimulation } from '../sim/raceState';
import type {
  ActiveSurfaceKind,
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
import {
  createArcadeFacetMaterial,
  createBloomExtractMaterial,
  createBuildingWindowMaterial,
  createKawaseBlurMaterial,
  createPostProcessMaterial,
  createSkidmarkMaterial,
  createSkyDomeMaterial,
  createTrailRibbonMaterial,
  createWaterShaderMaterial,
} from './shaders';
import {
  computeSplitViewports,
  createPlayerCameraState,
  getPlayerCameraMode,
  type PlayerCameraRigState,
} from './splitScreen';
import { buildTrackScene, type BuiltTrackScene } from './trackMesh';
import { WebXRCockpitController } from './webxr';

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

interface CarSkidTracker {
  active: boolean;
  prevLeft: THREE.Vector3;
  prevRight: THREE.Vector3;
}

interface CameraExtraState {
  smoothRoll: number;
  smoothAirLag: number;
}

interface MenuDioramaContext {
  theme: TrackThemePalette;
  g: THREE.Group;
  disp: Array<{ dispose: () => void }>;
  rng: () => number;
  backAz: number;
  addGeo: <T extends THREE.BufferGeometry>(geo: T) => T;
  addMat: <T extends THREE.Material>(mat: T) => T;
  placeArc: (angOffset: number, radius: number, y: number) => [number, number, number];
}

function wrapSignedSpan(v: number, span: number): number {
  return (((v % span) + span) % span) - span * 0.5;
}

const MAX_SMOKE_PARTICLES = 280;
const MAX_SPARK_PARTICLES = 140; // Total MAX_PARTICLES = 420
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

    let reset = this.slotCarIdx[slotIdx] !== carIndex;
    if (!reset) {
      const dx = leftPos.x - this.ptsX[baseL];
      const dy = leftPos.y - this.ptsY[baseL];
      const dz = leftPos.z - this.ptsZ[baseL];
      if (dx * dx + dy * dy + dz * dz > 196) {
        reset = true;
      }
    }

    if (reset) {
      this.slotCarIdx[slotIdx] = carIndex;
      this.slotSampleTimer[slotIdx] = 0;
      for (let p = 0; p < n; p++) {
        this.ptsX[baseL + p] = leftPos.x;
        this.ptsY[baseL + p] = leftPos.y;
        this.ptsZ[baseL + p] = leftPos.z;
        this.ptsSideX[baseL + p] = leftSideAxis.x;
        this.ptsSideY[baseL + p] = leftSideAxis.y;
        this.ptsSideZ[baseL + p] = leftSideAxis.z;
        this.ptsAlpha[baseL + p] = 0;

        this.ptsX[baseR + p] = rightPos.x;
        this.ptsY[baseR + p] = rightPos.y;
        this.ptsZ[baseR + p] = rightPos.z;
        this.ptsSideX[baseR + p] = rightSideAxis.x;
        this.ptsSideY[baseR + p] = rightSideAxis.y;
        this.ptsSideZ[baseR + p] = rightSideAxis.z;
        this.ptsAlpha[baseR + p] = 0;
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
      for (let p = n - 1; p >= 1; p--) {
        const dstL = baseL + p;
        const srcL = dstL - 1;
        this.ptsX[dstL] = this.ptsX[srcL];
        this.ptsY[dstL] = this.ptsY[srcL];
        this.ptsZ[dstL] = this.ptsZ[srcL];
        this.ptsSideX[dstL] = this.ptsSideX[srcL];
        this.ptsSideY[dstL] = this.ptsSideY[srcL];
        this.ptsSideZ[dstL] = this.ptsSideZ[srcL];
        this.ptsAlpha[dstL] = this.ptsAlpha[srcL];

        const dstR = baseR + p;
        const srcR = dstR - 1;
        this.ptsX[dstR] = this.ptsX[srcR];
        this.ptsY[dstR] = this.ptsY[srcR];
        this.ptsZ[dstR] = this.ptsZ[srcR];
        this.ptsSideX[dstR] = this.ptsSideX[srcR];
        this.ptsSideY[dstR] = this.ptsSideY[srcR];
        this.ptsSideZ[dstR] = this.ptsSideZ[srcR];
        this.ptsAlpha[dstR] = this.ptsAlpha[srcR];
      }
    }

    // Keep head anchored directly to current taillight / exhaust nozzle
    this.ptsX[baseL] = leftPos.x;
    this.ptsY[baseL] = leftPos.y;
    this.ptsZ[baseL] = leftPos.z;
    this.ptsSideX[baseL] = leftSideAxis.x;
    this.ptsSideY[baseL] = leftSideAxis.y;
    this.ptsSideZ[baseL] = leftSideAxis.z;
    this.ptsAlpha[baseL] = emitAlpha;

    this.ptsX[baseR] = rightPos.x;
    this.ptsY[baseR] = rightPos.y;
    this.ptsZ[baseR] = rightPos.z;
    this.ptsSideX[baseR] = rightSideAxis.x;
    this.ptsSideY[baseR] = rightSideAxis.y;
    this.ptsSideZ[baseR] = rightSideAxis.z;
    this.ptsAlpha[baseR] = emitAlpha;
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

/**
 * Deterministic PRNG for showroom diorama backdrop placement (reproducible across reloads).
 */
function showroomRng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Generate a crisp circular checkered racing-trim texture for the showroom turntable deck.
 */
function createCheckeredTrimTexture(): THREE.CanvasTexture {
  const c = document.createElement('canvas');
  c.width = 128;
  c.height = 64;
  const ctx = c.getContext('2d');
  if (ctx) {
    ctx.fillStyle = '#0c1222';
    ctx.fillRect(0, 0, 128, 64);
    // Thin outer & inner metallic pinstripes
    ctx.fillStyle = '#38bdf8';
    ctx.fillRect(0, 0, 128, 6);
    ctx.fillRect(0, 58, 128, 6);
    // Crisp 2-row racing checkerboard band
    for (let row = 0; row < 2; row++) {
      for (let col = 0; col < 4; col++) {
        ctx.fillStyle = (row + col) % 2 === 0 ? '#f8fafc' : '#11182c';
        ctx.fillRect(col * 32, 8 + row * 24, 32, 24);
      }
    }
  }
  const tex = new THREE.CanvasTexture(c);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 4;
  return tex;
}

/**
 * Build a flat ring geometry with true polar UVs so radial racing checker stripes wrap seamlessly.
 */
function createPolarRingGeometry(
  innerRadius: number,
  outerRadius: number,
  thetaSegments: number,
  uRepeats: number,
): THREE.BufferGeometry {
  const geo = new THREE.RingGeometry(innerRadius, outerRadius, thetaSegments, 1);
  const uv = geo.getAttribute('uv') as THREE.BufferAttribute;
  const ringVerts = thetaSegments + 1;
  for (let i = 0; i < uv.count; i++) {
    const ringIdx = Math.floor(i / ringVerts);
    const segIdx = i % ringVerts;
    uv.setXY(i, (segIdx / thetaSegments) * uRepeats, ringIdx);
  }
  uv.needsUpdate = true;
  geo.rotateX(-Math.PI / 2);
  return geo;
}

/**
 * Sync shared lighting uniforms on any createArcadeFacetMaterial instance when theme switches.
 */
function syncFacetMaterialTheme(mat: THREE.ShaderMaterial, theme: TrackThemePalette): void {
  const u = mat.uniforms;
  if (!u.uSunDir) return;
  u.uSunDir.value.set(theme.sunDirection.x, theme.sunDirection.y, theme.sunDirection.z).normalize();
  u.uSunColor.value.set(theme.sunColor);
  u.uSkyColor.value.set(theme.ambientSky);
  u.uGroundColor.value.set(theme.ambientGround);
  u.uFogColor.value.set(theme.fogColor);
  u.uFogDensity.value = theme.fogDensity;
  u.uIsNight.value = theme.isNight ? 1.0 : 0.0;
}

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
  private cameraExtraSlots: CameraExtraState[] = [
    { smoothRoll: 0, smoothAirLag: 0 },
    { smoothRoll: 0, smoothAirLag: 0 },
    { smoothRoll: 0, smoothAirLag: 0 },
    { smoothRoll: 0, smoothAirLag: 0 },
  ];
  private camera = this.cameraSlots[0].camera;
  private menuCamera = new THREE.PerspectiveCamera(46, 16 / 9, 0.2, 1200);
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
  private ghostRig: GhostVisualRig | null = null;
  private ghostRigKey = '';

  // Upgraded 2-pool particle system (280 volumetric smoke/roost/snow + 140 directional bloom sparks = 420)
  private smokeParticles: SmokeParticle[] = [];
  private smokeMesh: THREE.InstancedMesh | null = null;
  private smokeCursor = 0;

  private sparkParticles: SparkParticle[] = [];
  private sparkMesh: THREE.InstancedMesh | null = null;
  private sparkCursor = 0;

  // Persistent ring-buffered tire skidmarks (zero per-frame GC!)
  private skidMesh: THREE.Mesh | null = null;
  private skidGeo: THREE.BufferGeometry | null = null;
  private skidMat: THREE.ShaderMaterial | null = null;
  private skidPositions = new Float32Array(MAX_SKID_SEGMENTS * 4 * 3);
  private skidColors = new Float32Array(MAX_SKID_SEGMENTS * 4 * 4);
  private skidBaseAlphas = new Float32Array(MAX_SKID_SEGMENTS);
  private skidAges = new Float32Array(MAX_SKID_SEGMENTS);
  private skidActive = new Uint8Array(MAX_SKID_SEGMENTS);
  private skidCursor = 0;
  private skidTrackers: CarSkidTracker[] = [];

  // Glowing additive tail-light & boost-flame ribbons
  private tailRibbons: PooledRibbonSystem | null = null;
  private boostRibbons: PooledRibbonSystem | null = null;

  // Lightweight atmospheric weather field (snow, desert dust, neon rain — 1 instanced draw call)
  private weatherMesh: THREE.InstancedMesh | null = null;
  private weatherKind: WeatherKind = 'clear';
  private weatherOffsets: Float32Array = new Float32Array(0);

  // Live 3D Arcade Showroom Diorama (Menu Scene)
  private menuTurntable = new THREE.Group();
  private menuCarMount = new THREE.Group();
  private menuDioramaGroup = new THREE.Group();
  private menuDioramaDisposables: Array<{ dispose: () => void }> = [];
  private menuAnimatedUpdaters: Array<(t: number) => void> = [];
  private menuSkyMat: THREE.ShaderMaterial | null = null;
  private menuWaterMat: THREE.ShaderMaterial | null = null;
  private menuPodiumFacetMats: THREE.ShaderMaterial[] = [];
  private menuNeonRingMat: THREE.MeshBasicMaterial | null = null;
  private menuInnerRingMat: THREE.MeshBasicMaterial | null = null;
  private menuLampMats: THREE.MeshBasicMaterial[] = [];
  private menuBeamMats: THREE.MeshBasicMaterial[] = [];
  private menuCarRig: CarVisualRig | null = null;
  private menuCarSpecId = '';
  private menuThemeId = '';
  private menuThemeIsNight = false;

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
  private tmpRolledUp = new THREE.Vector3();
  private tmpEye = new THREE.Vector3();
  private tmpLook = new THREE.Vector3();
  private tmpV1 = new THREE.Vector3();
  private tmpV2 = new THREE.Vector3();
  private tmpV3 = new THREE.Vector3();
  private tmpV4 = new THREE.Vector3();
  private tmpV5 = new THREE.Vector3();
  private tmpColorA = new THREE.Color('#00f5ff');
  private tmpColorB = new THREE.Color('#ffd43b');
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

    // WebGL2 MSAA render target for crisp edges + multi-pass Kawase Bloom targets
    this.renderTarget = new THREE.WebGLRenderTarget(pxW, pxH, {
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
      type: THREE.UnsignedByteType,
      samples: 4,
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
    this.initParticlePools();
    this.initMenuScene();
  }

  private initParticlePools(): void {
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

  private initMenuScene(): void {
    const theme = TRACK_THEMES.coastal;
    const skyGeo = new THREE.SphereGeometry(900, 24, 16);
    this.menuSkyMat = createSkyDomeMaterial(theme);
    this.menuScene.add(new THREE.Mesh(skyGeo, this.menuSkyMat));

    // Upgraded Beveled Multi-Tier Arcade Showroom Pedestal (static base)
    const baseSkirtMat = createArcadeFacetMaterial(theme, {
      color: '#131d33',
      specStrength: 0.52,
      shininess: 46,
      rimStrength: 0.34,
      metallic: 0.45,
      clearcoat: 0.5,
      fogScale: 0.25,
    });
    const collarMat = createArcadeFacetMaterial(theme, {
      color: '#1f2e4f',
      specStrength: 0.62,
      shininess: 56,
      rimStrength: 0.38,
      metallic: 0.55,
      clearcoat: 0.65,
      fogScale: 0.25,
    });
    const deckMat = createArcadeFacetMaterial(theme, {
      color: '#192642',
      specStrength: 0.78,
      shininess: 72,
      rimStrength: 0.44,
      metallic: 0.68,
      clearcoat: 0.85,
      fogScale: 0.2,
    });
    const checkerTex = createCheckeredTrimTexture();
    const checkerMat = createArcadeFacetMaterial(theme, {
      color: '#ffffff',
      map: checkerTex,
      specStrength: 0.58,
      shininess: 52,
      rimStrength: 0.26,
      clearcoat: 0.65,
      fogScale: 0.2,
    });
    const bollardBodyMat = createArcadeFacetMaterial(theme, {
      color: '#1b2640',
      specStrength: 0.6,
      shininess: 48,
      rimStrength: 0.35,
      metallic: 0.6,
      clearcoat: 0.45,
      fogScale: 0.25,
    });
    this.menuPodiumFacetMats.push(baseSkirtMat, collarMat, deckMat, checkerMat, bollardBodyMat);

    // Tier 1: broad beveled outer skirt
    const skirtMesh = new THREE.Mesh(
      new THREE.CylinderGeometry(5.18, 5.95, 0.44, 32),
      baseSkirtMat,
    );
    skirtMesh.position.y = -0.34;
    this.menuScene.add(skirtMesh);

    // Tier 2: machined metallic bevel collar
    const collarMesh = new THREE.Mesh(new THREE.CylinderGeometry(4.82, 5.12, 0.16, 32), collarMat);
    collarMesh.position.y = -0.09;
    this.menuScene.add(collarMesh);

    // Glowing outer neon rim ring (feeds Kawase bloom!)
    const outerRingGeo = new THREE.TorusGeometry(4.88, 0.085, 8, 48);
    outerRingGeo.rotateX(Math.PI / 2);
    this.menuNeonRingMat = new THREE.MeshBasicMaterial({ color: '#00e5ff' });
    const outerRing = new THREE.Mesh(outerRingGeo, this.menuNeonRingMat);
    outerRing.position.y = 0.01;
    this.menuScene.add(outerRing);

    // Secondary recessed accent ring inside deck
    const innerRingGeo = new THREE.TorusGeometry(3.46, 0.036, 6, 44);
    innerRingGeo.rotateX(Math.PI / 2);
    this.menuInnerRingMat = new THREE.MeshBasicMaterial({ color: '#ffd43b' });
    const innerRing = new THREE.Mesh(innerRingGeo, this.menuInnerRingMat);
    innerRing.position.y = 0.016;
    this.menuScene.add(innerRing);

    // 4 low-profile perimeter spotlight bollards placed cleanly away from the camera sightline
    const bollardAngles = [0.14, 1.72, 3.29, 4.86];
    const pylonGeo = new THREE.CylinderGeometry(0.14, 0.22, 0.56, 8);
    const lensGeo = new THREE.BoxGeometry(0.32, 0.14, 0.12);
    const beamGeo = new THREE.ConeGeometry(1.15, 3.8, 10, 1, true);
    beamGeo.translate(0, -1.9, 0);
    beamGeo.rotateX(-Math.PI / 2);

    for (let i = 0; i < bollardAngles.length; i++) {
      const a = bollardAngles[i];
      const bx = Math.cos(a) * 5.42;
      const bz = Math.sin(a) * 5.42;
      const bollard = new THREE.Group();
      bollard.position.set(bx, -0.08, bz);
      bollard.lookAt(0, 0.45, 0);

      const post = new THREE.Mesh(pylonGeo, bollardBodyMat);
      post.position.y = 0.22;
      bollard.add(post);

      const lampMat = new THREE.MeshBasicMaterial({ color: i % 2 === 0 ? '#9cf4ff' : '#ffe899' });
      this.menuLampMats.push(lampMat);
      const lens = new THREE.Mesh(lensGeo, lampMat);
      lens.position.set(0, 0.46, 0.14);
      bollard.add(lens);

      const beamMat = new THREE.MeshBasicMaterial({
        color: i % 2 === 0 ? '#38bdf8' : '#ffd43b',
        transparent: true,
        opacity: 0.09,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
        side: THREE.DoubleSide,
      });
      this.menuBeamMats.push(beamMat);
      const beam = new THREE.Mesh(beamGeo, beamMat);
      beam.position.set(0, 0.46, 0.2);
      bollard.add(beam);

      this.menuScene.add(bollard);
    }

    // Rotating upper turntable deck + checkered racing trim + car mount
    const deckMesh = new THREE.Mesh(new THREE.CylinderGeometry(4.56, 4.74, 0.14, 32), deckMat);
    deckMesh.position.y = -0.07;
    this.menuTurntable.add(deckMesh);

    const checkerRing = new THREE.Mesh(createPolarRingGeometry(4.04, 4.54, 64, 16), checkerMat);
    checkerRing.position.y = 0.008;
    this.menuTurntable.add(checkerRing);

    const centerPadRing = new THREE.Mesh(createPolarRingGeometry(2.85, 2.96, 48, 1), collarMat);
    centerPadRing.position.y = 0.006;
    this.menuTurntable.add(centerPadRing);

    this.menuTurntable.add(this.menuCarMount);
    this.menuScene.add(this.menuTurntable);
    this.menuScene.add(this.menuDioramaGroup);

    this.menuCamera.position.set(5.9, 2.65, 7.5);
    this.menuCamera.lookAt(0.22, 0.28, 0);
  }

  private clearMenuDiorama(): void {
    while (this.menuDioramaGroup.children.length > 0) {
      this.menuDioramaGroup.remove(this.menuDioramaGroup.children[0]);
    }
    for (const d of this.menuDioramaDisposables) {
      d.dispose();
    }
    this.menuDioramaDisposables = [];
    this.menuAnimatedUpdaters = [];
    this.menuWaterMat = null;
  }

  /**
   * Build a dramatic theme-matched 3D arcade showroom diorama around the hero turntable.
   * Centered along the camera sightline (-X, -Z) with a full 360-degree scenic horizon ring.
   */
  private buildMenuDiorama(theme: TrackThemePalette): void {
    this.clearMenuDiorama();
    const g = this.menuDioramaGroup;
    const disp = this.menuDioramaDisposables;
    const rng = showroomRng(
      theme.id.split('').reduce((acc, ch) => acc * 31 + ch.charCodeAt(0), 17),
    );

    // Camera is at (+5.9, 2.65, +7.5) looking toward (0, 0, 0), so backdrop center azimuth is ~4.05 rad
    const backAz = Math.atan2(-7.5, -5.9);

    const addGeo = <T extends THREE.BufferGeometry>(geo: T): T => {
      disp.push(geo);
      return geo;
    };
    const addMat = <T extends THREE.Material>(mat: T): T => {
      disp.push(mat);
      return mat;
    };
    const placeArc = (angOffset: number, radius: number, y: number): [number, number, number] => {
      const a = backAz + angOffset;
      return [Math.cos(a) * radius, y, Math.sin(a) * radius];
    };

    // Theme-specific neon rim & spotlight colors
    const accentByTheme: Record<TrackThemePalette['id'], [string, string]> = {
      coastal: ['#00e5ff', '#ffd43b'],
      alpine: ['#38bdf8', '#f8fafc'],
      neotokyo: ['#00f5ff', '#ff2a85'],
      europe: ['#ffd166', '#4cc9f0'],
      americana: ['#ffbe0b', '#ff595e'],
      outback: ['#ff9f1c', '#ffe66d'],
      frost: ['#72efdd', '#56cfe1'],
      fantasy: ['#00f5d4', '#ff007f'],
    };
    const [neonA, neonB] = accentByTheme[theme.id];
    if (this.menuNeonRingMat) this.menuNeonRingMat.color.set(neonA);
    if (this.menuInnerRingMat) this.menuInnerRingMat.color.set(neonB);
    for (let i = 0; i < this.menuLampMats.length; i++) {
      this.menuLampMats[i].color.set(i % 2 === 0 ? neonA : neonB);
    }
    for (let i = 0; i < this.menuBeamMats.length; i++) {
      this.menuBeamMats[i].color.set(i % 2 === 0 ? neonA : neonB);
      this.menuBeamMats[i].opacity = theme.isNight ? 0.14 : 0.065;
    }

    const dctx: MenuDioramaContext = { theme, g, disp, rng, backAz, addGeo, addMat, placeArc };

    // 1. Floor / Shimmering Ocean Bay vs Sculpted Land Apron
    this.buildMenuDioramaFloor(dctx, neonA);

    // 2. Theme-Matched Iconic Low-Poly Diorama Landmarks
    switch (theme.id) {
      case 'coastal':
        this.buildMenuCoastalDiorama(dctx);
        break;
      case 'alpine':
        this.buildMenuAlpineDiorama(dctx);
        break;
      case 'neotokyo':
        this.buildMenuNeoTokyoDiorama(dctx);
        break;
      case 'europe':
        this.buildMenuEuropeDiorama(dctx);
        break;
      case 'americana':
      case 'outback':
        this.buildMenuDesertDiorama(dctx);
        break;
      case 'frost':
        this.buildMenuFrostDiorama(dctx);
        break;
      default:
        this.buildMenuFantasyDiorama(dctx);
        break;
    }
  }

  private buildMenuDioramaFloor(dctx: MenuDioramaContext, neonA: string): void {
    const { theme, g, backAz, addGeo, addMat } = dctx;
    const usesWater =
      theme.id === 'coastal' ||
      theme.id === 'neotokyo' ||
      theme.id === 'frost' ||
      theme.id === 'fantasy';

    if (usesWater) {
      const waterGeo = addGeo(new THREE.PlaneGeometry(760, 760));
      waterGeo.rotateX(-Math.PI / 2);
      this.menuWaterMat = addMat(createWaterShaderMaterial(theme));
      const waterMesh = new THREE.Mesh(waterGeo, this.menuWaterMat);
      waterMesh.position.y = -0.62;
      g.add(waterMesh);

      const pierMat = addMat(
        createArcadeFacetMaterial(theme, {
          color: theme.isNight ? '#1b2340' : '#dce6f2',
          specStrength: 0.45,
          rimStrength: 0.25,
          clearcoat: theme.isNight ? 0.65 : 0.25,
        }),
      );
      const pierGeo = addGeo(new THREE.CylinderGeometry(7.8, 8.6, 0.36, 12));
      const pier = new THREE.Mesh(pierGeo, pierMat);
      pier.position.y = -0.56;
      g.add(pier);

      const causewayGeo = addGeo(new THREE.BoxGeometry(6.8, 0.28, 30));
      const causeway = new THREE.Mesh(causewayGeo, pierMat);
      causeway.position.set(Math.cos(backAz) * 18, -0.58, Math.sin(backAz) * 18);
      causeway.rotation.y = -backAz + Math.PI / 2;
      g.add(causeway);

      const stripMat = addMat(new THREE.MeshBasicMaterial({ color: neonA }));
      const stripGeo = addGeo(new THREE.BoxGeometry(0.16, 0.08, 28));
      for (const side of [-1, 1]) {
        const s = new THREE.Mesh(stripGeo, stripMat);
        const perpX = -Math.sin(backAz) * side * 3.25;
        const perpZ = Math.cos(backAz) * side * 3.25;
        s.position.set(Math.cos(backAz) * 18 + perpX, -0.43, Math.sin(backAz) * 18 + perpZ);
        s.rotation.y = -backAz + Math.PI / 2;
        g.add(s);
      }
      return;
    }

    // Sculpted stylized land apron + pit-lane tarmac runway for Alpine / Europe / Americana / Outback
    const groundGeo = addGeo(new THREE.PlaneGeometry(760, 760));
    groundGeo.rotateX(-Math.PI / 2);
    const groundMat = addMat(
      createArcadeFacetMaterial(theme, {
        color: theme.groundColor,
        specStrength: 0.14,
        rimStrength: 0.12,
      }),
    );
    const groundMesh = new THREE.Mesh(groundGeo, groundMat);
    groundMesh.position.y = -0.58;
    g.add(groundMesh);

    const apronMat = addMat(
      createArcadeFacetMaterial(theme, {
        color: theme.asphaltColor,
        specStrength: 0.32,
        rimStrength: 0.18,
        clearcoat: 0.2,
      }),
    );
    const plazaGeo = addGeo(new THREE.CylinderGeometry(8.6, 9.2, 0.16, 24));
    const plaza = new THREE.Mesh(plazaGeo, apronMat);
    plaza.position.y = -0.52;
    g.add(plaza);

    const curbMat = addMat(
      createArcadeFacetMaterial(theme, {
        color: theme.curbPrimary,
        specStrength: 0.2,
        rimStrength: 0.15,
      }),
    );
    const curbGeo = addGeo(new THREE.TorusGeometry(8.72, 0.16, 6, 36));
    curbGeo.rotateX(Math.PI / 2);
    const curb = new THREE.Mesh(curbGeo, curbMat);
    curb.position.y = -0.46;
    g.add(curb);

    const runwayGeo = addGeo(new THREE.BoxGeometry(7.2, 0.12, 42));
    const runway = new THREE.Mesh(runwayGeo, apronMat);
    runway.position.set(Math.cos(backAz) * 24, -0.52, Math.sin(backAz) * 24);
    runway.rotation.y = -backAz + Math.PI / 2;
    g.add(runway);
  }

  private buildMenuCoastalDiorama(dctx: MenuDioramaContext): void {
    const { theme, g, disp, rng, backAz, addGeo, addMat, placeArc } = dctx;
    // Sunlit ochre coastal cliffs behind the turquoise bay
    const cliffMat = addMat(
      createArcadeFacetMaterial(theme, { color: '#d89b62', specStrength: 0.16, rimStrength: 0.14 }),
    );
    const grassCapMat = addMat(
      createArcadeFacetMaterial(theme, { color: '#39b556', specStrength: 0.12, rimStrength: 0.16 }),
    );
    const cliffGeo = addGeo(new THREE.ConeGeometry(18, 22, 6));
    const capGeo = addGeo(new THREE.ConeGeometry(13, 6, 6));
    const cliffOffsets = [-1.25, -0.82, -0.35, 0.38, 0.85, 1.32, 2.2, -2.3];
    for (const off of cliffOffsets) {
      const dist = 76 + rng() * 38;
      const scX = 0.85 + rng() * 1.1;
      const scY = 0.75 + rng() * 1.25;
      const [x, , z] = placeArc(off, dist, 0);
      const cliff = new THREE.Mesh(cliffGeo, cliffMat);
      cliff.position.set(x, scY * 9.5 - 2.0, z);
      cliff.scale.set(scX, scY, scX * 0.8);
      cliff.rotation.y = rng() * Math.PI;
      g.add(cliff);

      const cap = new THREE.Mesh(capGeo, grassCapMat);
      cap.position.set(x, scY * 18.2 - 1.5, z);
      cap.scale.set(scX * 0.9, scY * 0.55, scX * 0.75);
      g.add(cap);
    }

    // Mediterranean coastal resort buildings with crisp sunlit villa windows & warm plaster facades
    const villaMat = addMat(
      createBuildingWindowMaterial(theme, {
        style: 'villa',
        windowColorA: '#ffd98a',
        windowColorB: '#74c6f7',
        floorHeight: 3.1,
        windowSpacing: 2.6,
      }),
    );
    const roofMat = addMat(
      createArcadeFacetMaterial(theme, { color: '#d95d39', specStrength: 0.2, rimStrength: 0.18 }),
    );
    const villaGeo = addGeo(new THREE.BoxGeometry(1, 1, 1));
    const roofGeo = addGeo(new THREE.ConeGeometry(0.78, 0.35, 4));
    roofGeo.rotateY(Math.PI / 4);
    const villaSpots: Array<[number, number, number, number, number, string]> = [
      [-0.58, 38, 9, 10, 7, '#f8efe0'],
      [-0.42, 46, 11, 14, 8, '#f5d9b0'],
      [0.48, 40, 10, 12, 7.5, '#f6ebe0'],
      [0.64, 48, 8.5, 9, 7, '#f2cfa0'],
      [-0.95, 52, 12, 11, 8, '#fae8cc'],
    ];
    const villaInst = new THREE.InstancedMesh(villaGeo, villaMat, villaSpots.length);
    const col = new THREE.Color();
    for (let i = 0; i < villaSpots.length; i++) {
      const [off, r, bw, bh, bd, hex] = villaSpots[i];
      const [x, , z] = placeArc(off, r, 0);
      this.particleDummy.position.set(x, bh * 0.5 - 0.6, z);
      this.particleDummy.rotation.set(0, -backAz - off, 0);
      this.particleDummy.scale.set(bw, bh, bd);
      this.particleDummy.updateMatrix();
      villaInst.setMatrixAt(i, this.particleDummy.matrix);
      villaInst.setColorAt(i, col.set(hex));
      const rf = new THREE.Mesh(roofGeo, roofMat);
      rf.position.set(x, bh - 0.5 + bh * 0.12, z);
      rf.scale.set(bw * 1.04, bh * 0.6, bd * 1.04);
      rf.rotation.y = -backAz - off;
      g.add(rf);
    }
    villaInst.instanceMatrix.needsUpdate = true;
    if (villaInst.instanceColor) villaInst.instanceColor.needsUpdate = true;
    disp.push(villaInst);
    g.add(villaInst);

    // Iconic leaning OutRun palm trees along the promenade flanks
    const trunkMat = addMat(
      createArcadeFacetMaterial(theme, { color: '#9c6638', specStrength: 0.12, rimStrength: 0.14 }),
    );
    const frondMat = addMat(
      createArcadeFacetMaterial(theme, {
        color: '#22c55e',
        specStrength: 0.25,
        rimStrength: 0.3,
        side: THREE.DoubleSide,
      }),
    );
    const trunkGeo = addGeo(new THREE.CylinderGeometry(0.16, 0.3, 7.2, 6));
    const frondGeo = addGeo(new THREE.ConeGeometry(0.72, 3.9, 4));
    frondGeo.rotateX(Math.PI * 0.44);
    frondGeo.translate(0, 0, 1.75);
    const palmSpots: Array<[number, number, number]> = [
      [-0.36, 28, 0.86],
      [-0.58, 34, 0.82],
      [-0.82, 31, 0.9],
      [0.34, 29, 0.84],
      [0.56, 35, 0.88],
      [0.8, 32, 0.8],
      [-0.18, 38, 0.92],
      [0.2, 39, 0.85],
    ];
    for (const [off, r, sc] of palmSpots) {
      const [x, , z] = placeArc(off, r, -0.58);
      const palm = new THREE.Group();
      palm.position.set(x, -0.58, z);
      palm.scale.setScalar(sc);
      const trunk = new THREE.Mesh(trunkGeo, trunkMat);
      trunk.position.y = 3.5;
      trunk.rotation.z = (off < 0 ? -1 : 1) * 0.14;
      palm.add(trunk);

      const crown = new THREE.Group();
      crown.position.set((off < 0 ? 1 : -1) * 0.48, 7.0, 0);
      for (let f = 0; f < 6; f++) {
        const frond = new THREE.Mesh(frondGeo, frondMat);
        frond.rotation.y = (f / 6) * Math.PI * 2 + off;
        frond.rotation.x = 0.18 + (f % 2) * 0.12;
        crown.add(frond);
      }
      palm.add(crown);
      g.add(palm);
    }

    // Crisp white sailboat gliding gently across the background bay
    const sailMat = addMat(
      createArcadeFacetMaterial(theme, { color: '#ffffff', specStrength: 0.35, rimStrength: 0.3 }),
    );
    const hullMat = addMat(
      createArcadeFacetMaterial(theme, { color: '#ef4444', specStrength: 0.4, rimStrength: 0.2 }),
    );
    const boat = new THREE.Group();
    const hull = new THREE.Mesh(addGeo(new THREE.BoxGeometry(1.6, 0.65, 4.4)), hullMat);
    hull.position.y = 0.15;
    const sail = new THREE.Mesh(addGeo(new THREE.ConeGeometry(1.8, 5.2, 3)), sailMat);
    sail.position.set(0, 3.0, 0);
    boat.add(hull, sail);
    const [bx, , bz] = placeArc(0.06, 46, -0.55);
    boat.position.set(bx, -0.55, bz);
    boat.rotation.y = backAz + Math.PI * 0.5;
    g.add(boat);
    this.menuAnimatedUpdaters.push((t) => {
      boat.position.y = -0.55 + Math.sin(t * 1.4) * 0.14;
      boat.rotation.z = Math.sin(t * 1.1) * 0.05;
    });
  }

  private buildMenuAlpineDiorama(dctx: MenuDioramaContext): void {
    const { theme, g, rng, addGeo, addMat, placeArc } = dctx;
    // Dramatic snow-capped Swiss/Dolomite Alpine peaks
    const rockMat = addMat(
      createArcadeFacetMaterial(theme, { color: '#5c6e85', specStrength: 0.16, rimStrength: 0.22 }),
    );
    const snowMat = addMat(
      createArcadeFacetMaterial(theme, { color: '#f2f9ff', specStrength: 0.45, rimStrength: 0.35 }),
    );
    const peakGeo = addGeo(new THREE.ConeGeometry(22, 46, 5));
    const snowGeo = addGeo(new THREE.ConeGeometry(10.5, 22, 5));
    const peakOffsets = [-1.4, -0.95, -0.45, 0.02, 0.48, 0.98, 1.45, 2.35, -2.35];
    for (let i = 0; i < peakOffsets.length; i++) {
      const off = peakOffsets[i];
      const dist = 68 + (i % 3) * 24;
      const scX = 0.9 + rng() * 0.85;
      const scY = 0.85 + rng() * 1.05;
      const [x, , z] = placeArc(off, dist, 0);
      const peak = new THREE.Mesh(peakGeo, rockMat);
      peak.position.set(x, scY * 21 - 2, z);
      peak.scale.set(scX, scY, scX);
      peak.rotation.y = i * 0.9;
      g.add(peak);

      const cap = new THREE.Mesh(snowGeo, snowMat);
      cap.position.set(x, scY * 33 - 1.5, z);
      cap.scale.set(scX * 1.02, scY * 1.02, scX * 1.02);
      cap.rotation.y = i * 0.9;
      g.add(cap);
    }

    // Dense tiered alpine spruce pines flanking the showcase apron
    const pineTrunkMat = addMat(
      createArcadeFacetMaterial(theme, { color: '#5a3b28', specStrength: 0.08, rimStrength: 0.1 }),
    );
    const pineMatA = addMat(
      createArcadeFacetMaterial(theme, { color: '#1b6e42', specStrength: 0.15, rimStrength: 0.2 }),
    );
    const pineMatB = addMat(
      createArcadeFacetMaterial(theme, { color: '#248c52', specStrength: 0.15, rimStrength: 0.22 }),
    );
    const pTrunkGeo = addGeo(new THREE.CylinderGeometry(0.2, 0.32, 2.6, 5));
    const tier1Geo = addGeo(new THREE.ConeGeometry(2.1, 4.2, 6));
    const tier2Geo = addGeo(new THREE.ConeGeometry(1.55, 3.6, 6));
    const tier3Geo = addGeo(new THREE.ConeGeometry(1.0, 2.8, 6));
    for (let i = 0; i < 18; i++) {
      const off = -1.25 + (i / 17) * 2.5;
      if (Math.abs(off) < 0.16) continue;
      const r = 17 + rng() * 20;
      const sc = 0.85 + rng() * 0.7;
      const [x, , z] = placeArc(off, r, -0.56);
      const tree = new THREE.Group();
      tree.position.set(x, -0.56, z);
      tree.scale.setScalar(sc);
      const tr = new THREE.Mesh(pTrunkGeo, pineTrunkMat);
      tr.position.y = 1.2;
      const fMat = i % 2 === 0 ? pineMatA : pineMatB;
      const t1 = new THREE.Mesh(tier1Geo, fMat);
      t1.position.y = 3.6;
      const t2 = new THREE.Mesh(tier2Geo, fMat);
      t2.position.y = 5.6;
      const t3 = new THREE.Mesh(tier3Geo, fMat);
      t3.position.y = 7.3;
      tree.add(tr, t1, t2, t3);
      g.add(tree);
    }
  }

  private buildMenuNeoTokyoDiorama(dctx: MenuDioramaContext): void {
    const { theme, g, disp, rng, backAz, addGeo, addMat, placeArc } = dctx;
    // Towering lit-window Tokyo Bay skyscrapers (single instanced draw call with dark midnight facades!)
    const towerMat = addMat(
      createBuildingWindowMaterial(theme, {
        style: 'neon-tower',
        windowColorA: '#00f5ff',
        windowColorB: '#ff47a3',
        floorHeight: 4.2,
        windowSpacing: 3.1,
      }),
    );
    const towerGeo = addGeo(new THREE.BoxGeometry(1, 1, 1));
    const beaconMatA = addMat(new THREE.MeshBasicMaterial({ color: '#ff2a85' }));
    const beaconMatB = addMat(new THREE.MeshBasicMaterial({ color: '#00f5ff' }));
    const beaconGeo = addGeo(new THREE.BoxGeometry(1.2, 0.5, 1.2));

    const towerCount = 20;
    const towerInst = new THREE.InstancedMesh(towerGeo, towerMat, towerCount);
    const towerPalette = ['#181f3d', '#1d254a', '#151936', '#24224f'];
    const col = new THREE.Color();

    for (let i = 0; i < towerCount; i++) {
      const off = -1.45 + (i / (towerCount - 1)) * 2.9;
      const dist = 42 + (i % 3) * 18 + rng() * 14;
      const bw = 6.5 + rng() * 8.5;
      const bh = 22 + rng() * 44;
      const bd = 6.5 + rng() * 8.0;
      const [x, , z] = placeArc(off, dist, 0);
      this.particleDummy.position.set(x, bh * 0.5 - 1.0, z);
      this.particleDummy.rotation.set(0, -backAz - off, 0);
      this.particleDummy.scale.set(bw, bh, bd);
      this.particleDummy.updateMatrix();
      towerInst.setMatrixAt(i, this.particleDummy.matrix);
      towerInst.setColorAt(i, col.set(towerPalette[i % towerPalette.length]));

      const roof = new THREE.Mesh(beaconGeo, i % 2 === 0 ? beaconMatA : beaconMatB);
      roof.position.set(x, bh - 0.7, z);
      roof.scale.set(bw * 0.72, 1.1, bd * 0.72);
      roof.rotation.y = -backAz - off;
      g.add(roof);
    }
    towerInst.instanceMatrix.needsUpdate = true;
    if (towerInst.instanceColor) towerInst.instanceColor.needsUpdate = true;
    disp.push(towerInst);
    g.add(towerInst);

    // Dramatic glowing Neo-Tokyo expressway neon gantry arch directly behind the turntable
    const gantryFrameMat = addMat(
      createArcadeFacetMaterial(theme, {
        color: '#1b2240',
        metallic: 0.7,
        clearcoat: 0.6,
        specStrength: 0.6,
        rimStrength: 0.4,
      }),
    );
    const gantry = new THREE.Group();
    const [gx, , gz] = placeArc(0, 14.5, -0.58);
    gantry.position.set(gx, -0.58, gz);
    gantry.rotation.y = -backAz + Math.PI / 2;

    const pillarGeo = addGeo(new THREE.BoxGeometry(0.9, 8.8, 0.9));
    const pL = new THREE.Mesh(pillarGeo, gantryFrameMat);
    pL.position.set(-6.4, 4.4, 0);
    const pR = new THREE.Mesh(pillarGeo, gantryFrameMat);
    pR.position.set(6.4, 4.4, 0);
    const topBeam = new THREE.Mesh(addGeo(new THREE.BoxGeometry(14.2, 1.1, 1.1)), gantryFrameMat);
    topBeam.position.set(0, 8.6, 0);
    const neonBarTop = new THREE.Mesh(addGeo(new THREE.BoxGeometry(13.6, 0.24, 1.24)), beaconMatB);
    neonBarTop.position.set(0, 8.95, 0);
    const neonBarBot = new THREE.Mesh(addGeo(new THREE.BoxGeometry(12.2, 0.22, 1.24)), beaconMatA);
    neonBarBot.position.set(0, 8.15, 0);
    const neonVertL = new THREE.Mesh(addGeo(new THREE.BoxGeometry(0.18, 7.6, 1.02)), beaconMatA);
    neonVertL.position.set(-6.4, 4.2, 0);
    const neonVertR = new THREE.Mesh(addGeo(new THREE.BoxGeometry(0.18, 7.6, 1.02)), beaconMatB);
    neonVertR.position.set(6.4, 4.2, 0);

    gantry.add(pL, pR, topBeam, neonBarTop, neonBarBot, neonVertL, neonVertR);
    g.add(gantry);
  }

  private buildMenuEuropeDiorama(dctx: MenuDioramaContext): void {
    const { theme, g, disp, rng, backAz, addGeo, addMat, placeArc } = dctx;
    // Golden-hour Tuscan hills, terracotta villas, cypress trees & stone heritage aqueduct
    const villaMat = addMat(
      createBuildingWindowMaterial(theme, {
        style: 'villa',
        windowColorA: '#ffd27f',
        windowColorB: '#7ab8e8',
        floorHeight: 3.0,
        windowSpacing: 2.5,
      }),
    );
    const roofMat = addMat(
      createArcadeFacetMaterial(theme, { color: '#b9482e', specStrength: 0.22, rimStrength: 0.2 }),
    );
    const stoneMat = addMat(
      createArcadeFacetMaterial(theme, { color: '#dfd3bc', specStrength: 0.18, rimStrength: 0.2 }),
    );
    const cypressMat = addMat(
      createArcadeFacetMaterial(theme, { color: '#225934', specStrength: 0.14, rimStrength: 0.2 }),
    );

    const aqGroup = new THREE.Group();
    const [ax, , az] = placeArc(0, 26, -0.58);
    aqGroup.position.set(ax, -0.58, az);
    aqGroup.rotation.y = -backAz + Math.PI / 2;
    const aqColGeo = addGeo(new THREE.BoxGeometry(1.4, 9.2, 1.6));
    for (let i = -3; i <= 3; i++) {
      const colMesh = new THREE.Mesh(aqColGeo, stoneMat);
      colMesh.position.set(i * 4.8, 4.6, 0);
      aqGroup.add(colMesh);
    }
    const aqDeck = new THREE.Mesh(addGeo(new THREE.BoxGeometry(33, 1.5, 2.0)), stoneMat);
    aqDeck.position.set(0, 9.6, 0);
    aqGroup.add(aqDeck);
    g.add(aqGroup);

    const villaGeo = addGeo(new THREE.BoxGeometry(1, 1, 1));
    const roofGeo = addGeo(new THREE.ConeGeometry(0.78, 0.36, 4));
    roofGeo.rotateY(Math.PI / 4);
    const villas: Array<[number, number, number, number, number, string]> = [
      [-0.55, 36, 9, 8.5, 7, '#f2d9b1'],
      [-0.85, 44, 11, 10, 8, '#e8be8c'],
      [0.52, 38, 10, 9, 7.5, '#f5e2c4'],
      [0.88, 46, 12, 11, 8, '#e5b887'],
    ];
    const villaInst = new THREE.InstancedMesh(villaGeo, villaMat, villas.length);
    const col = new THREE.Color();
    for (let i = 0; i < villas.length; i++) {
      const [off, r, bw, bh, bd, hex] = villas[i];
      const [x, , z] = placeArc(off, r, 0);
      this.particleDummy.position.set(x, bh * 0.5 - 0.55, z);
      this.particleDummy.rotation.set(0, -backAz - off, 0);
      this.particleDummy.scale.set(bw, bh, bd);
      this.particleDummy.updateMatrix();
      villaInst.setMatrixAt(i, this.particleDummy.matrix);
      villaInst.setColorAt(i, col.set(hex));
      const rf = new THREE.Mesh(roofGeo, roofMat);
      rf.position.set(x, bh - 0.5 + bh * 0.14, z);
      rf.scale.set(bw * 1.06, bh * 0.55, bd * 1.06);
      rf.rotation.y = -backAz - off;
      g.add(rf);
    }
    villaInst.instanceMatrix.needsUpdate = true;
    if (villaInst.instanceColor) villaInst.instanceColor.needsUpdate = true;
    disp.push(villaInst);
    g.add(villaInst);

    const cypGeo = addGeo(new THREE.ConeGeometry(1.05, 8.4, 6));
    for (let i = 0; i < 16; i++) {
      const off = -1.2 + (i / 15) * 2.4;
      if (Math.abs(off) < 0.22) continue;
      const r = 17 + rng() * 18;
      const [x, , z] = placeArc(off, r, -0.58);
      const c = new THREE.Mesh(cypGeo, cypressMat);
      const sc = 0.8 + rng() * 0.55;
      c.position.set(x, 4.0 * sc - 0.58, z);
      c.scale.set(sc * 0.85, sc, sc * 0.85);
      g.add(c);
    }
  }

  private buildMenuDesertDiorama(dctx: MenuDioramaContext): void {
    const { theme, g, rng, backAz, addGeo, addMat, placeArc } = dctx;
    // Sculpted layered sandstone mesas & canyon buttes
    const mesaMatA = addMat(
      createArcadeFacetMaterial(theme, {
        color: theme.id === 'outback' ? '#c85528' : '#b84f2b',
        specStrength: 0.14,
        rimStrength: 0.22,
      }),
    );
    const mesaMatB = addMat(
      createArcadeFacetMaterial(theme, {
        color: theme.id === 'outback' ? '#e3843b' : '#d67c42',
        specStrength: 0.16,
        rimStrength: 0.24,
      }),
    );
    const mesaGeo = addGeo(new THREE.CylinderGeometry(11, 18, 22, 7));
    const mesaTopGeo = addGeo(new THREE.CylinderGeometry(9.2, 11.4, 6, 7));

    const mesaSpots = [-1.35, -0.82, -0.34, 0.28, 0.78, 1.32, 2.25, -2.25];
    for (let i = 0; i < mesaSpots.length; i++) {
      const off = mesaSpots[i];
      const dist = 54 + (i % 3) * 22 + rng() * 14;
      const scX = 0.8 + rng() * 1.1;
      const scY = 0.75 + rng() * 1.05;
      const [x, , z] = placeArc(off, dist, 0);
      const base = new THREE.Mesh(mesaGeo, i % 2 === 0 ? mesaMatA : mesaMatB);
      base.position.set(x, scY * 10 - 1, z);
      base.scale.set(scX, scY, scX * 0.85);
      base.rotation.y = i * 1.1;
      g.add(base);

      const cap = new THREE.Mesh(mesaTopGeo, mesaMatB);
      cap.position.set(x, scY * 22 - 1, z);
      cap.scale.set(scX, scY * 0.75, scX * 0.85);
      cap.rotation.y = i * 1.1;
      g.add(cap);
    }

    if (theme.id === 'outback') {
      const turbMat = addMat(
        createArcadeFacetMaterial(theme, {
          color: '#f8fafc',
          specStrength: 0.45,
          rimStrength: 0.32,
        }),
      );
      const mastGeo = addGeo(new THREE.CylinderGeometry(0.22, 0.45, 19, 6));
      const bladeGeo = addGeo(new THREE.BoxGeometry(0.32, 5.8, 0.12));
      bladeGeo.translate(0, 2.9, 0);
      const turbAngles = [-0.52, -0.14, 0.24, 0.62];
      for (let i = 0; i < turbAngles.length; i++) {
        const [x, , z] = placeArc(turbAngles[i], 36 + (i % 2) * 10, -0.58);
        const mast = new THREE.Mesh(mastGeo, turbMat);
        mast.position.set(x, 9.0, z);
        g.add(mast);

        const hub = new THREE.Group();
        hub.position.set(x, 18.2, z);
        hub.rotation.y = -backAz + Math.PI / 2;
        for (let b = 0; b < 3; b++) {
          const bl = new THREE.Mesh(bladeGeo, turbMat);
          bl.rotation.z = (b / 3) * Math.PI * 2;
          hub.add(bl);
        }
        g.add(hub);
        const phase = i * 1.3;
        this.menuAnimatedUpdaters.push((t) => {
          hub.rotation.z = t * 1.45 + phase;
        });
      }
      return;
    }

    // Americana iconic Golden-Gate-style red suspension tower silhouettes in the backdrop
    const steelMat = addMat(
      createArcadeFacetMaterial(theme, { color: '#d62828', specStrength: 0.45, rimStrength: 0.35 }),
    );
    const towerGrp = new THREE.Group();
    const [tx, , tz] = placeArc(0.0, 32, -0.58);
    towerGrp.position.set(tx, -0.58, tz);
    towerGrp.rotation.y = -backAz + Math.PI / 2;
    const legGeo = addGeo(new THREE.BoxGeometry(1.1, 18, 1.1));
    const l1 = new THREE.Mesh(legGeo, steelMat);
    l1.position.set(-7.5, 9, 0);
    const l2 = new THREE.Mesh(legGeo, steelMat);
    l2.position.set(7.5, 9, 0);
    const bar1 = new THREE.Mesh(addGeo(new THREE.BoxGeometry(16, 1.0, 1.0)), steelMat);
    bar1.position.set(0, 11.5, 0);
    const bar2 = new THREE.Mesh(addGeo(new THREE.BoxGeometry(16, 1.1, 1.0)), steelMat);
    bar2.position.set(0, 16.5, 0);
    towerGrp.add(l1, l2, bar1, bar2);
    g.add(towerGrp);
  }

  private buildMenuFrostDiorama(dctx: MenuDioramaContext): void {
    const { theme, g, rng, backAz, addGeo, addMat, placeArc } = dctx;
    // Aurora crystalline glacier spires catching the northern lights
    const iceMatA = addMat(
      createArcadeFacetMaterial(theme, {
        color: '#7ee8fa',
        emissive: '#08324a',
        specStrength: 0.92,
        shininess: 84,
        rimStrength: 0.65,
        clearcoat: 0.9,
      }),
    );
    const iceMatB = addMat(
      createArcadeFacetMaterial(theme, {
        color: '#b8f3ff',
        emissive: '#0d445c',
        specStrength: 0.85,
        shininess: 72,
        rimStrength: 0.55,
        clearcoat: 0.8,
      }),
    );
    const spireGeo = addGeo(new THREE.ConeGeometry(5.5, 28, 5));
    const spireSpots = [-1.35, -0.92, -0.52, -0.18, 0.22, 0.58, 0.98, 1.38, 2.2, -2.2];
    for (let i = 0; i < spireSpots.length; i++) {
      const off = spireSpots[i];
      const dist = 34 + (i % 3) * 16 + rng() * 14;
      const scX = 0.75 + rng() * 1.1;
      const scY = 0.7 + rng() * 1.15;
      const [x, , z] = placeArc(off, dist, 0);
      const spire = new THREE.Mesh(spireGeo, i % 2 === 0 ? iceMatA : iceMatB);
      spire.position.set(x, scY * 12.5 - 1.5, z);
      spire.scale.set(scX, scY, scX);
      spire.rotation.z = (rng() - 0.5) * 0.22;
      spire.rotation.y = i * 0.8;
      g.add(spire);
    }

    const archMat = addMat(new THREE.MeshBasicMaterial({ color: '#72efdd' }));
    const archGeo = addGeo(new THREE.TorusGeometry(8.8, 0.18, 8, 36, Math.PI));
    const arch = new THREE.Mesh(archGeo, archMat);
    const [ax, , az] = placeArc(0, 15.5, -0.58);
    arch.position.set(ax, -0.58, az);
    arch.rotation.y = -backAz + Math.PI / 2;
    g.add(arch);
  }

  private buildMenuFantasyDiorama(dctx: MenuDioramaContext): void {
    const { theme, g, disp, rng, backAz, addGeo, addMat, placeArc } = dctx;
    // Fantasy: Glowing rotating cyber-rings + neon horizon towers
    const towerMat = addMat(
      createBuildingWindowMaterial(theme, {
        style: 'neon-tower',
        windowColorA: '#00f5d4',
        windowColorB: '#ffea00',
        floorHeight: 4.5,
        windowSpacing: 3.0,
      }),
    );
    const towerGeo = addGeo(new THREE.BoxGeometry(1, 1, 1));
    const fantasyTowers: Array<[number, number, number, number]> = [];
    for (let i = 0; i < 14; i++) {
      const off = -1.4 + (i / 13) * 2.8;
      if (Math.abs(off) < 0.2) continue;
      fantasyTowers.push([off, 44 + (i % 3) * 18, 5.5 + rng() * 6.5, 22 + rng() * 38]);
    }
    const towerInst = new THREE.InstancedMesh(towerGeo, towerMat, fantasyTowers.length);
    const fantasyCols = ['#26144a', '#311a63', '#1d103d'];
    const col = new THREE.Color();
    for (let i = 0; i < fantasyTowers.length; i++) {
      const [off, dist, bw, bh] = fantasyTowers[i];
      const [x, , z] = placeArc(off, dist, 0);
      this.particleDummy.position.set(x, bh * 0.5 - 1.2, z);
      this.particleDummy.rotation.set(0, -backAz - off, 0);
      this.particleDummy.scale.set(bw, bh, bw);
      this.particleDummy.updateMatrix();
      towerInst.setMatrixAt(i, this.particleDummy.matrix);
      towerInst.setColorAt(i, col.set(fantasyCols[i % fantasyCols.length]));
    }
    towerInst.instanceMatrix.needsUpdate = true;
    if (towerInst.instanceColor) towerInst.instanceColor.needsUpdate = true;
    disp.push(towerInst);
    g.add(towerInst);

    const ringMatA = addMat(new THREE.MeshBasicMaterial({ color: '#00f5d4' }));
    const ringMatB = addMat(new THREE.MeshBasicMaterial({ color: '#ff007f' }));
    const ringMatC = addMat(new THREE.MeshBasicMaterial({ color: '#ffea00' }));

    const [cx, , cz] = placeArc(0, 26, 7.2);
    const cyberHub = new THREE.Group();
    cyberHub.position.set(cx, 7.2, cz);
    cyberHub.rotation.y = -backAz + Math.PI / 2;

    const r1 = new THREE.Mesh(addGeo(new THREE.TorusGeometry(11.5, 0.24, 8, 48)), ringMatA);
    const r2 = new THREE.Mesh(addGeo(new THREE.TorusGeometry(8.6, 0.2, 8, 44)), ringMatB);
    const r3 = new THREE.Mesh(addGeo(new THREE.TorusGeometry(14.5, 0.16, 6, 52)), ringMatC);
    r2.rotation.x = 0.35;
    r3.rotation.y = 0.45;
    cyberHub.add(r1, r2, r3);
    g.add(cyberHub);

    this.menuAnimatedUpdaters.push((t) => {
      r1.rotation.z = t * 0.35;
      r2.rotation.y = -t * 0.55;
      r2.rotation.x = 0.35 + Math.sin(t * 0.7) * 0.22;
      r3.rotation.x = t * 0.22;
    });
  }

  /**
   * Update the 3D showcase car & backdrop theme behind the main menu.
   */
  setMenuShowcase(spec: CarSpec, track: TrackDefinition): void {
    const theme = TRACK_THEMES[track.theme];
    const themeChanged = this.menuThemeId !== track.theme;
    if (themeChanged && this.menuSkyMat) {
      this.menuThemeId = track.theme;
      this.menuThemeIsNight = theme.isNight;
      this.menuSkyMat.uniforms.uZenith.value.set(theme.skyZenith);
      this.menuSkyMat.uniforms.uMid.value.set(theme.skyMid);
      this.menuSkyMat.uniforms.uHorizon.value.set(theme.skyHorizon);
      this.menuSkyMat.uniforms.uSunColor.value.set(theme.sunColor);
      this.menuSkyMat.uniforms.uSunDir.value
        .set(theme.sunDirection.x, theme.sunDirection.y, theme.sunDirection.z)
        .normalize();
      this.menuSkyMat.uniforms.uIsNight.value = theme.isNight ? 1.0 : 0.0;
      this.menuSkyMat.uniforms.uAurora.value = theme.hasAurora ? 1.0 : 0.0;
      this.menuSkyMat.uniforms.uAuroraColorA.value.set(
        theme.id === 'fantasy' ? '#ff007f' : '#00ffaa',
      );
      this.menuSkyMat.uniforms.uAuroraColorB.value.set(
        theme.id === 'fantasy' ? '#00f5d4' : '#38bdf8',
      );

      for (const pMat of this.menuPodiumFacetMats) {
        syncFacetMaterialTheme(pMat, theme);
      }
      this.buildMenuDiorama(theme);
    }

    if (this.menuCarSpecId !== spec.id || themeChanged || !this.menuCarRig) {
      this.menuCarSpecId = spec.id;
      while (this.menuCarMount.children.length > 0) {
        const prev = this.menuCarMount.children[0];
        this.menuCarMount.remove(prev);
        prev.traverse((obj) => {
          if (obj instanceof THREE.Mesh) {
            obj.geometry.dispose();
            if (Array.isArray(obj.material)) {
              for (const m of obj.material) m.dispose();
            } else {
              obj.material.dispose();
            }
          }
        });
      }
      this.menuCarRig = buildCarVisualRig(
        spec.archetype,
        spec.primaryColor,
        spec.secondaryColor,
        spec.accentColor,
        theme,
        false,
        undefined,
        undefined,
        false,
        spec.number,
      );
      this.menuCarMount.add(this.menuCarRig.root);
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
      skyZenith: '#06112b',
      skyMid: '#0f2a5e',
      skyHorizon: '#2359ad',
      sunColor: '#fff7e6',
      sunDirection: { x: 0.68, y: 0.84, z: -0.54 },
      ambientSky: '#a8e4ff',
      ambientGround: '#1b3160',
      fogColor: '#0f2a5e',
      fogDensity: 0,
      isNight: false,
      hasAurora: false,
    };
    this.thumbStudioTheme = studioTheme;

    const scene = new THREE.Scene();
    const skyGeo = new THREE.SphereGeometry(80, 20, 12);
    const skyMat = createSkyDomeMaterial(studioTheme);
    scene.add(new THREE.Mesh(skyGeo, skyMat));

    // Dual-tier beveled metallic showroom miniature pedestal
    const lowerGeo = new THREE.CylinderGeometry(3.75, 4.15, 0.22, 28);
    const lowerMat = createArcadeFacetMaterial(studioTheme, {
      color: '#101c36',
      specStrength: 0.45,
      rimStrength: 0.3,
      metallic: 0.5,
      clearcoat: 0.55,
    });
    const lowerPodium = new THREE.Mesh(lowerGeo, lowerMat);
    lowerPodium.position.y = -0.22;
    scene.add(lowerPodium);

    const podiumGeo = new THREE.CylinderGeometry(3.42, 3.64, 0.14, 28);
    const podiumMat = createArcadeFacetMaterial(studioTheme, {
      color: '#192a4f',
      specStrength: 0.68,
      shininess: 64,
      rimStrength: 0.42,
      metallic: 0.65,
      clearcoat: 0.85,
    });
    const podium = new THREE.Mesh(podiumGeo, podiumMat);
    podium.position.y = -0.07;
    scene.add(podium);

    // Outer class-colored neon rim ring + crisp inner chrome ring
    const ringGeo = new THREE.TorusGeometry(3.52, 0.068, 8, 36);
    ringGeo.rotateX(Math.PI / 2);
    this.thumbRingMat = new THREE.MeshBasicMaterial({ color: '#38bdf8' });
    const ring = new THREE.Mesh(ringGeo, this.thumbRingMat);
    ring.position.y = 0.015;
    scene.add(ring);

    const innerChromeGeo = new THREE.TorusGeometry(2.72, 0.025, 6, 32);
    innerChromeGeo.rotateX(Math.PI / 2);
    const innerChrome = new THREE.Mesh(
      innerChromeGeo,
      createArcadeFacetMaterial(studioTheme, {
        color: '#dbeafe',
        metallic: 0.9,
        clearcoat: 0.9,
        specStrength: 0.9,
      }),
    );
    innerChrome.position.y = 0.008;
    scene.add(innerChrome);

    const floorGeo = new THREE.PlaneGeometry(140, 140);
    floorGeo.rotateX(-Math.PI / 2);
    const floorMat = createArcadeFacetMaterial(studioTheme, {
      color: '#08132a',
      specStrength: 0.25,
      rimStrength: 0.12,
      clearcoat: 0.35,
    });
    const floor = new THREE.Mesh(floorGeo, floorMat);
    floor.position.y = -0.34;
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
      undefined,
      undefined,
      false,
      spec.number,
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

    // Save main post-process uniform state (including Kawase bloom!) before rendering offscreen thumbnail
    const prevTarget = this.renderer.getRenderTarget();
    const prevResX = this.postMaterial.uniforms.uResolution.value.x;
    const prevResY = this.postMaterial.uniforms.uResolution.value.y;
    const prevRetro = this.postMaterial.uniforms.uRetro.value;
    const prevSpeed = this.postMaterial.uniforms.uSpeedFactor.value;
    const prevBoost = this.postMaterial.uniforms.uBoostFactor.value;
    const prevDiffuse = this.postMaterial.uniforms.tDiffuse.value;
    const prevHasBloom = this.postMaterial.uniforms.uHasBloom.value;
    const prevBloomStrength = this.postMaterial.uniforms.uBloomStrength.value;
    const prevBloomTex = this.postMaterial.uniforms.tBloom.value;

    this.renderer.setScissorTest(false);
    this.renderer.setRenderTarget(this.thumbRawTarget);
    this.renderer.clear(true, true, true);
    this.renderer.render(this.thumbScene, this.thumbCam);

    this.postMaterial.uniforms.tDiffuse.value = this.thumbRawTarget.texture;
    this.postMaterial.uniforms.tBloom.value = null;
    this.postMaterial.uniforms.uHasBloom.value = 0.0;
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
    this.postMaterial.uniforms.tBloom.value = prevBloomTex;
    this.postMaterial.uniforms.uHasBloom.value = prevHasBloom;
    this.postMaterial.uniforms.uBloomStrength.value = prevBloomStrength;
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
    if (
      this.renderer.getContext().isContextLost() ||
      this.thumbPixelBuf[3] === 0 ||
      midAlpha === 0
    ) {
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
    this.activeRaceIsNight = theme.isNight;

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
        car.raceNumber,
      );
      this.raceScene.add(rig.root);
      return rig;
    });

    const zeroMat = new THREE.Matrix4().makeScale(0, 0, 0);
    const initColor = new THREE.Color('#ffffff');

    // Pool 1: Volumetric Drift Smoke / Gravel Roost / Snow Spray (faceted icosahedrons)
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
    this.raceScene.add(this.smokeMesh);

    // Pool 2: High-Velocity Directional Bloom Sparks (sleek stretched additive streaks)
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
    this.raceScene.add(this.sparkMesh);

    // Persistent Pooled Tire Skidmarks (360 quads ring buffer, zero per-frame allocs)
    this.initSkidmarkMesh(sim.cars.length);

    // Glowing Tail-Light & Boost-Flame Ribbons (pooled zero-GC meshes)
    const tailMat = createTrailRibbonMaterial({
      color: '#ff2436',
      opacity: theme.isNight ? 0.94 : 0.82,
      coreBoost: theme.isNight ? 1.75 : 1.48,
    });
    this.tailRibbons = new PooledRibbonSystem(MAX_RIBBON_CARS, TRAIL_POINTS, 0.085, 4.8, tailMat);
    this.raceScene.add(this.tailRibbons.mesh);

    const boostMat = createTrailRibbonMaterial({
      color: '#00f5ff',
      opacity: 0.96,
      coreBoost: 1.9,
    });
    this.boostRibbons = new PooledRibbonSystem(MAX_RIBBON_CARS, TRAIL_POINTS, 0.16, 6.2, boostMat);
    this.raceScene.add(this.boostRibbons.mesh);

    this.setupWeatherParticles(theme.weather ?? 'clear');
    for (let i = 0; i < this.cameraSlots.length; i++) {
      this.cameraSlots[i].camInitialized = false;
      this.cameraExtraSlots[i].smoothRoll = 0;
      this.cameraExtraSlots[i].smoothAirLag = 0;
    }
    if (this.webxr.isPresenting()) {
      this.webxr.attachCamera(this.camera, this.raceScene);
    }
  }

  private initSkidmarkMesh(carCount: number): void {
    this.skidPositions.fill(0);
    this.skidColors.fill(0);
    this.skidBaseAlphas.fill(0);
    this.skidAges.fill(0);
    this.skidActive.fill(0);
    this.skidCursor = 0;

    this.skidTrackers = [];
    for (let i = 0; i < carCount; i++) {
      this.skidTrackers.push({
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

    this.skidGeo = new THREE.BufferGeometry();
    const posAttr = new THREE.BufferAttribute(this.skidPositions, 3);
    posAttr.setUsage(THREE.DynamicDrawUsage);
    const colAttr = new THREE.BufferAttribute(this.skidColors, 4);
    colAttr.setUsage(THREE.DynamicDrawUsage);
    this.skidGeo.setAttribute('position', posAttr);
    this.skidGeo.setAttribute('aColorAlpha', colAttr);
    this.skidGeo.setIndex(new THREE.BufferAttribute(indices, 1));

    this.skidMat = createSkidmarkMaterial();
    this.skidMesh = new THREE.Mesh(this.skidGeo, this.skidMat);
    this.skidMesh.frustumCulled = false;
    this.skidMesh.renderOrder = 2;
    this.raceScene.add(this.skidMesh);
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

    const slot = this.skidCursor;
    this.skidCursor = (this.skidCursor + 1) % MAX_SKID_SEGMENTS;

    const pBase = slot * 12;
    this.skidPositions[pBase] = p0.x - side.x;
    this.skidPositions[pBase + 1] = p0.y - side.y;
    this.skidPositions[pBase + 2] = p0.z - side.z;

    this.skidPositions[pBase + 3] = p0.x + side.x;
    this.skidPositions[pBase + 4] = p0.y + side.y;
    this.skidPositions[pBase + 5] = p0.z + side.z;

    this.skidPositions[pBase + 6] = p1.x - side.x;
    this.skidPositions[pBase + 7] = p1.y - side.y;
    this.skidPositions[pBase + 8] = p1.z - side.z;

    this.skidPositions[pBase + 9] = p1.x + side.x;
    this.skidPositions[pBase + 10] = p1.y + side.y;
    this.skidPositions[pBase + 11] = p1.z + side.z;

    const cBase = slot * 16;
    for (let v = 0; v < 4; v++) {
      const o = cBase + v * 4;
      this.skidColors[o] = r;
      this.skidColors[o + 1] = g;
      this.skidColors[o + 2] = b;
      this.skidColors[o + 3] = alpha;
    }

    this.skidBaseAlphas[slot] = alpha;
    this.skidAges[slot] = 0;
    this.skidActive[slot] = 1;
  }

  private stepSkidmarks(dt: number, emitted: boolean): void {
    if (!this.skidGeo) return;
    let colorDirty = emitted;

    if (dt > 0) {
      const ringFadeStart = MAX_SKID_SEGMENTS * 0.68;
      const ringFadeSpan = MAX_SKID_SEGMENTS * 0.32;
      for (let q = 0; q < MAX_SKID_SEGMENTS; q++) {
        if (!this.skidActive[q]) continue;
        this.skidAges[q] += dt;
        const ringAge = (this.skidCursor - 1 - q + MAX_SKID_SEGMENTS) % MAX_SKID_SEGMENTS;
        const ringFade =
          ringAge > ringFadeStart ? Math.max(0, 1 - (ringAge - ringFadeStart) / ringFadeSpan) : 1;
        const age = this.skidAges[q];
        const timeFade = age > 9.0 ? Math.max(0, 1 - (age - 9.0) / 8.0) : 1;
        const effAlpha = this.skidBaseAlphas[q] * ringFade * timeFade;
        const cBase = q * 16;
        if (effAlpha <= 0.008) {
          this.skidActive[q] = 0;
          this.skidColors[cBase + 3] = 0;
          this.skidColors[cBase + 7] = 0;
          this.skidColors[cBase + 11] = 0;
          this.skidColors[cBase + 15] = 0;
        } else {
          this.skidColors[cBase + 3] = effAlpha;
          this.skidColors[cBase + 7] = effAlpha;
          this.skidColors[cBase + 11] = effAlpha;
          this.skidColors[cBase + 15] = effAlpha;
        }
        colorDirty = true;
      }
    }

    if (emitted) {
      (this.skidGeo.getAttribute('position') as THREE.BufferAttribute).needsUpdate = true;
    }
    if (colorDirty) {
      (this.skidGeo.getAttribute('aColorAlpha') as THREE.BufferAttribute).needsUpdate = true;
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
    const driftSpeed = this.weatherKind === 'dust' ? 9.5 : this.weatherKind === 'snow' ? 2.6 : 1.5;
    const dummy = this.particleDummy;
    const boxXZ = 64;
    const boxY = 24;

    for (let i = 0; i < count; i++) {
      const ox = this.weatherOffsets[i * 3];
      const oy = this.weatherOffsets[i * 3 + 1];
      const oz = this.weatherOffsets[i * 3 + 2];

      const wx = anchor.x + wrapSignedSpan(ox + timeSec * driftSpeed - anchor.x, boxXZ);
      const wy = anchor.y - 2 + ((((oy - timeSec * fallSpeed) % boxY) + boxY) % boxY);
      const wz = anchor.z + wrapSignedSpan(oz + Math.sin(timeSec + i) * 1.4 - anchor.z, boxXZ);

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
    if (this.smokeMesh) {
      this.raceScene.remove(this.smokeMesh);
      this.smokeMesh.geometry.dispose();
      (this.smokeMesh.material as THREE.Material).dispose();
      this.smokeMesh.dispose();
      this.smokeMesh = null;
    }
    if (this.sparkMesh) {
      this.raceScene.remove(this.sparkMesh);
      this.sparkMesh.geometry.dispose();
      (this.sparkMesh.material as THREE.Material).dispose();
      this.sparkMesh.dispose();
      this.sparkMesh = null;
    }
    if (this.skidMesh) {
      this.raceScene.remove(this.skidMesh);
      this.skidGeo?.dispose();
      this.skidMat?.dispose();
      this.skidMesh = null;
      this.skidGeo = null;
      this.skidMat = null;
      this.skidTrackers = [];
    }
    if (this.tailRibbons) {
      this.raceScene.remove(this.tailRibbons.mesh);
      this.tailRibbons.dispose();
      this.tailRibbons = null;
    }
    if (this.boostRibbons) {
      this.raceScene.remove(this.boostRibbons.mesh);
      this.boostRibbons.dispose();
      this.boostRibbons = null;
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
    const pxW = Math.max(1, Math.floor(w * pr));
    const pxH = Math.max(1, Math.floor(h * pr));
    this.renderTarget.setSize(pxW, pxH);
    this.bloomTargetA.setSize(Math.max(1, Math.floor(pxW / 4)), Math.max(1, Math.floor(pxH / 4)));
    this.bloomTargetB.setSize(Math.max(1, Math.floor(pxW / 8)), Math.max(1, Math.floor(pxH / 8)));
    this.bloomTargetC.setSize(Math.max(1, Math.floor(pxW / 4)), Math.max(1, Math.floor(pxH / 4)));

    const aspect = w / h;
    for (const slot of this.cameraSlots) {
      slot.camera.aspect = aspect;
      slot.camera.updateProjectionMatrix();
    }
    this.menuCamera.aspect = aspect;
    this.menuCamera.updateProjectionMatrix();

    this.postMaterial.uniforms.uResolution.value.set(pxW, pxH);
  }

  renderMenu(nowMs: number, settings: GameSettings): void {
    const t = nowMs * 0.001;
    if (this.menuSkyMat) {
      this.menuSkyMat.uniforms.uTime.value = t;
    }
    if (this.menuWaterMat) {
      this.menuWaterMat.uniforms.uTime.value = t;
    }
    for (let i = 0; i < this.menuAnimatedUpdaters.length; i++) {
      this.menuAnimatedUpdaters[i](t);
    }

    this.menuTurntable.rotation.y = this.reducedMotion ? 0.5 : t * 0.48;
    if (this.menuCarRig) {
      for (const w of this.menuCarRig.allWheelMeshes) {
        w.rotation.x = this.reducedMotion ? 0 : -t * 4.5;
      }
    }

    // Gentle cinematic camera breathing around the hero turntable while keeping car cleanly framed
    const aspect = this.lastLogicalW / Math.max(1, this.lastLogicalH);
    const portraitPull = aspect < 1.1 ? (1.1 - aspect) * 4.0 : 0;
    const baseAngle = 0.904; // atan2(7.5, 5.9) hero front-right 3/4 view
    const baseDist = 9.45 + portraitPull;
    const angle = this.reducedMotion ? baseAngle : baseAngle + Math.sin(t * 0.35) * 0.14;
    const elev = this.reducedMotion ? 2.62 : 2.62 + Math.sin(t * 0.27 + 0.6) * 0.16;
    const dist = this.reducedMotion ? baseDist : baseDist + Math.cos(t * 0.31) * 0.24;
    this.menuCamera.position.set(Math.cos(angle) * dist, elev, Math.sin(angle) * dist);
    this.menuCamera.lookAt(0.22, 0.24, 0);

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

    // True multi-pass Kawase Bloom on the live 3D Lobby Showroom!
    this.runBloomPass(this.renderTarget.texture, this.menuThemeIsNight);

    this.postMaterial.uniforms.tDiffuse.value = this.renderTarget.texture;
    this.postMaterial.uniforms.tBloom.value = this.bloomTargetC.texture;
    this.postMaterial.uniforms.uHasBloom.value = 1.0;
    this.postMaterial.uniforms.uBloomStrength.value = this.menuThemeIsNight ? 0.85 : 0.52;

    this.renderer.setRenderTarget(null);
    this.renderer.setViewport(0, 0, this.lastLogicalW, this.lastLogicalH);
    this.renderer.render(this.postScene, this.postCamera);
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
    if (this.currentTrackScene.stuntController) {
      this.currentTrackScene.stuntController.update(sim.raceTimeSec, t, sim.playerCar);
    }
  }

  private updateCarSkidmarks(
    carIdx: number,
    car: RaceSimulation['cars'][number],
    pose: ReturnType<RaceSimulation['getInterpolatedPose']>,
    simPhase: RaceSimulation['phase'],
    nearPlayer: boolean,
    speedMag: number,
    dt: number,
  ): boolean {
    const tracker = this.skidTrackers[carIdx];
    if (!tracker || dt <= 0) return false;

    const grounded = car.yOffset < 0.08;
    const shouldSkid =
      simPhase !== 'countdown' &&
      nearPlayer &&
      grounded &&
      speedMag > 8 &&
      (car.isDrifting ||
        car.tireSlip > 0.55 ||
        car.spinFactor > 0.25 ||
        (car.activeSurface !== 'asphalt' && speedMag > 26 && Math.abs(car.slipAngle) > 0.08));

    if (!shouldSkid) {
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
      // Teleport / lap reset guard
      tracker.prevLeft.copy(curL);
      tracker.prevRight.copy(curR);
      return false;
    }
    if (stepSq < 0.22) return false;

    const intensity = Math.min(
      1,
      Math.max(
        car.isDrifting ? 0.65 + Math.min(0.35, Math.abs(car.slipAngle) * 0.9) : 0,
        (car.tireSlip - 0.45) * 1.4,
        car.spinFactor * 1.15,
        car.activeSurface !== 'asphalt' ? 0.55 : 0,
      ),
    );
    const { r, g, b, a } = this.getSkidColor(car.activeSurface, intensity);
    this.tmpUp.set(pose.up.x, pose.up.y, pose.up.z);
    this.tmpRight.set(pose.right.x, pose.right.y, pose.right.z);
    const halfW = car.activeSurface === 'asphalt' ? 0.165 : 0.21;
    this.emitSkidQuad(tracker.prevLeft, curL, this.tmpUp, this.tmpRight, halfW, r, g, b, a);
    this.emitSkidQuad(tracker.prevRight, curR, this.tmpUp, this.tmpRight, halfW, r, g, b, a);
    tracker.prevLeft.copy(curL);
    tracker.prevRight.copy(curR);
    return true;
  }

  private updateCarRibbons(
    carIdx: number,
    rSlot: number,
    car: RaceSimulation['cars'][number],
    pose: ReturnType<RaceSimulation['getInterpolatedPose']>,
    simPhase: RaceSimulation['phase'],
    speedMag: number,
    isNight: boolean,
    dt: number,
  ): void {
    if (rSlot < 0 || !this.tailRibbons || !this.boostRibbons) return;

    const tailAlpha =
      simPhase === 'countdown'
        ? car.braking
          ? 0.55
          : 0
        : car.braking
          ? 0.95
          : car.isDrifting && speedMag > 30
            ? 0.72
            : isNight && speedMag > 24
              ? 0.62
              : 0;

    // Tail lamp world anchor points (rear deck left & right)
    this.tmpV1.set(
      pose.pos.x - pose.forward.x * 1.98 - pose.right.x * 0.66 + pose.up.x * 0.56,
      pose.pos.y - pose.forward.y * 1.98 - pose.right.y * 0.66 + pose.up.y * 0.56,
      pose.pos.z - pose.forward.z * 1.98 - pose.right.z * 0.66 + pose.up.z * 0.56,
    );
    this.tmpV2.set(
      pose.pos.x - pose.forward.x * 1.98 + pose.right.x * 0.66 + pose.up.x * 0.56,
      pose.pos.y - pose.forward.y * 1.98 + pose.right.y * 0.66 + pose.up.y * 0.56,
      pose.pos.z - pose.forward.z * 1.98 + pose.right.z * 0.66 + pose.up.z * 0.56,
    );
    // Diagonal cross-rib axes so ribbon stays bright and legible from chase, side, and banked angles
    this.tmpV3
      .set(
        pose.up.x * 0.74 + pose.right.x * 0.67,
        pose.up.y * 0.74 + pose.right.y * 0.67,
        pose.up.z * 0.74 + pose.right.z * 0.67,
      )
      .normalize();
    this.tmpV4
      .set(
        pose.up.x * 0.74 - pose.right.x * 0.67,
        pose.up.y * 0.74 - pose.right.y * 0.67,
        pose.up.z * 0.74 - pose.right.z * 0.67,
      )
      .normalize();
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

    // Twin exhaust boost-flame ribbons (blazing cyan/gold when boostTimer > 0)
    const boostAlpha = simPhase !== 'countdown' && car.boostTimer > 0 ? 1.0 : 0.0;
    this.tmpV1.set(
      pose.pos.x - pose.forward.x * 2.08 - pose.right.x * 0.36 + pose.up.x * 0.36,
      pose.pos.y - pose.forward.y * 2.08 - pose.right.y * 0.36 + pose.up.y * 0.36,
      pose.pos.z - pose.forward.z * 2.08 - pose.right.z * 0.36 + pose.up.z * 0.36,
    );
    this.tmpV2.set(
      pose.pos.x - pose.forward.x * 2.08 + pose.right.x * 0.36 + pose.up.x * 0.36,
      pose.pos.y - pose.forward.y * 2.08 + pose.right.y * 0.36 + pose.up.y * 0.36,
      pose.pos.z - pose.forward.z * 2.08 + pose.right.z * 0.36 + pose.up.z * 0.36,
    );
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

  private emitCarTireSmoke(
    car: RaceSimulation['cars'][number],
    pose: ReturnType<RaceSimulation['getInterpolatedPose']>,
    speedMag: number,
    isNight: boolean,
  ): void {
    const spinning = car.spinFactor > 0.35;
    const looseSurface = car.activeSurface !== 'asphalt' && speedMag > 18;
    const smokingTires =
      car.yOffset < 0.14 &&
      (spinning ||
        (car.isDrifting && Math.abs(car.slipAngle) > 0.13) ||
        (car.tireSlip > 0.54 && speedMag > 18) ||
        looseSurface);

    const smokeProb = spinning
      ? 0.94
      : car.isPlayer
        ? car.isDrifting || car.tireSlip > 0.52
          ? 0.86
          : looseSurface
            ? 0.62
            : 0.72
        : looseSurface
          ? 0.28
          : 0.32;

    if (!smokingTires || Math.random() >= smokeProb) return;

    const kind: SmokeParticle['kind'] =
      car.activeSurface === 'gravel' ? 'gravel' : car.activeSurface === 'ice' ? 'snow' : 'smoke';
    const tireSide = Math.random() < 0.5 ? -0.88 : 0.88;
    const offsetBack = spinning ? (Math.random() - 0.5) * 2.5 : -1.42;
    const colorHex =
      kind === 'gravel'
        ? Math.random() < 0.5
          ? '#d98c4e'
          : '#b86430'
        : kind === 'snow'
          ? Math.random() < 0.5
            ? '#e6f8ff'
            : '#b6e8ff'
          : isNight
            ? '#c8daff'
            : '#eef5ff';

    this.spawnSmokeParticle(
      pose.pos.x +
        pose.forward.x * offsetBack +
        pose.right.x * tireSide +
        (Math.random() - 0.5) * 0.45,
      pose.pos.y + 0.24,
      pose.pos.z +
        pose.forward.z * offsetBack +
        pose.right.z * tireSide +
        (Math.random() - 0.5) * 0.45,
      -pose.forward.x * (kind === 'gravel' ? 5.5 : 2.8) +
        (Math.random() - 0.5) * (spinning ? 5.2 : 3.2),
      (kind === 'gravel' ? 3.2 : 1.9) + Math.random() * (looseSurface ? 3.0 : 2.1),
      -pose.forward.z * (kind === 'gravel' ? 5.5 : 2.8) +
        (Math.random() - 0.5) * (spinning ? 5.2 : 3.2),
      spinning ? 0.62 : kind === 'smoke' ? 0.56 : 0.46,
      (spinning ? 0.82 : looseSurface ? 0.6 : 0.54) + car.tireSlip * 0.26,
      kind,
      colorHex,
    );
  }

  private emitCarImpactAndStuntVfx(
    car: RaceSimulation['cars'][number],
    pose: ReturnType<RaceSimulation['getInterpolatedPose']>,
    speedMag: number,
  ): void {
    // Directional orange-gold barrier scrape sparks (bloom-hot!)
    if (car.wallScraping > 0.25) {
      const burst = car.isPlayer ? 3 : 1;
      const wallSign = Math.sign(car.d) || 1;
      for (let s = 0; s < burst; s++) {
        if (Math.random() > 0.85) continue;
        const sparkHex =
          Math.random() < 0.45 ? '#fff2aa' : Math.random() < 0.72 ? '#ffdd66' : '#ff6611';
        this.spawnSparkParticle(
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

    // Stunt VFX: Smashable Shortcut Gate explosion debris + Hydroplane water spray + Boost Pad cyan sparks!
    if (car.smashImpulse > 0.78) {
      const count = car.isPlayer ? 14 : 6;
      for (let k = 0; k < count; k++) {
        const hex = k % 3 === 0 ? '#00f5ff' : k % 3 === 1 ? '#ffea00' : '#ff5400';
        this.spawnSparkParticle(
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
    if (car.inPuddle && speedMag > 16 && Math.random() < (car.isPlayer ? 0.92 : 0.4)) {
      const side = Math.random() < 0.5 ? -0.95 : 0.95;
      this.spawnSmokeParticle(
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
      this.spawnSparkParticle(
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

  private emitCarCollisionAndBoostSparks(
    car: RaceSimulation['cars'][number],
    pose: ReturnType<RaceSimulation['getInterpolatedPose']>,
  ): void {
    // Door-to-door collision spark burst!
    if (car.collisionImpulse > 0.16) {
      const burst = car.isPlayer ? 5 : 2;
      for (let s = 0; s < burst; s++) {
        const ang = Math.random() * Math.PI * 2;
        const spd = 7 + Math.random() * 11;
        const sparkHex = Math.random() < 0.5 ? '#ffdd66' : '#ff6611';
        this.spawnSparkParticle(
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

    // Active drift-boost electric cyan/gold exhaust embers + deep tarmac drift skidplate sparks
    if (car.boostTimer > 0 && Math.random() < (car.isPlayer ? 0.72 : 0.22)) {
      const pipeSide = Math.random() < 0.5 ? -0.36 : 0.36;
      this.spawnSparkParticle(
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
    } else if (
      car.isPlayer &&
      car.isDrifting &&
      car.driftTime > 0.55 &&
      car.activeSurface === 'asphalt' &&
      car.yOffset < 0.08 &&
      Math.random() < 0.34
    ) {
      this.spawnSparkParticle(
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

  private syncRaceCarsAndVfx(
    sim: RaceSimulation,
    dt: number,
    nowMs: number,
    t: number,
    settings: GameSettings,
    humanPoses: Array<ReturnType<RaceSimulation['getInterpolatedPose']>>,
    cameraModes: CameraMode[],
    inVR: boolean,
    isNight: boolean,
  ): void {
    const humanCount = sim.humanCars.length;
    const pPose0 = humanPoses[0];
    let skidEmitted = false;
    const ribbonSlots = this.assignRibbonSlots(sim, humanPoses);

    // Subtle electric cyan-gold shimmer on boost-flame ribbons
    if (this.boostRibbons) {
      const shimmer = 0.5 + 0.5 * Math.sin(t * 24.0);
      this.boostRibbons.material.uniforms.uColor.value.lerpColors(
        this.tmpColorA,
        this.tmpColorB,
        shimmer * 0.55,
      );
    }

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

      const dxP = pose.pos.x - pPose0.pos.x;
      const dyP = pose.pos.y - pPose0.pos.y;
      const dzP = pose.pos.z - pPose0.pos.z;
      const nearPlayer = car.isPlayer || dxP * dxP + dyP * dyP + dzP * dzP < 85 * 85;
      const speedMag = Math.hypot(car.vLong, car.vLat);

      if (this.updateCarSkidmarks(i, car, pose, sim.phase, nearPlayer, speedMag, dt)) {
        skidEmitted = true;
      }
      this.updateCarRibbons(i, ribbonSlots[i], car, pose, sim.phase, speedMag, isNight, dt);

      if (sim.phase !== 'countdown' && dt > 0 && nearPlayer) {
        this.emitCarTireSmoke(car, pose, speedMag, isNight);
        this.emitCarImpactAndStuntVfx(car, pose, speedMag);
        this.emitCarCollisionAndBoostSparks(car, pose);
      }
    }

    // Flush pooled skidmarks & ribbons once per frame
    this.stepSkidmarks(dt, skidEmitted);
    this.tailRibbons?.flush();
    this.boostRibbons?.flush();
  }

  private syncTimeAttackGhost(sim: RaceSimulation, activeGhost: GhostReplayData | null): void {
    if (!this.ghostRig || !activeGhost) return;
    const player = sim.playerCar;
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

  private renderRaceViewportsAndPost(
    sim: RaceSimulation,
    humanPoses: Array<ReturnType<RaceSimulation['getInterpolatedPose']>>,
    cameraModes: CameraMode[],
    settings: GameSettings,
    dt: number,
    t: number,
    isNight: boolean,
  ): void {
    const player = sim.playerCar;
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
      const vp = viewports[v];
      const hc = sim.humanCars[vp.slot];
      const hPose = humanPoses[vp.slot];
      const camSlot = this.cameraSlots[vp.slot];
      const extraCam = this.cameraExtraSlots[vp.slot];
      const mode = getPlayerCameraMode(cameraModes, vp.slot, settings.cameraMode);

      const vpAspect = vp.w / Math.max(1, vp.h);
      if (Math.abs(camSlot.camera.aspect - vpAspect) > 1e-4) {
        camSlot.camera.aspect = vpAspect;
      }

      this.updateCamera(
        camSlot,
        extraCam,
        hc,
        hPose,
        mode,
        dt,
        t,
        settings.cameraShake && !this.reducedMotion,
      );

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

    // 4. Multi-Pass Kawase Bloom + Composite Post-Process (Sharp Arcade or Retro '94 CRT)
    this.runBloomPass(this.renderTarget.texture, isNight);

    const speedNorm = humanCount > 1 ? 0 : Math.max(0, Math.min(1, (player.speed - 52) / 36));
    this.postMaterial.uniforms.uTime.value = t;
    this.postMaterial.uniforms.uSpeedFactor.value = speedNorm;
    this.postMaterial.uniforms.uBoostFactor.value =
      humanCount === 1 && (player.boostTimer > 0 || player.padBoostTimer > 0) ? 1.0 : 0.0;
    this.postMaterial.uniforms.uRetro.value = settings.retroFilter ? 1.0 : 0.0;
    this.postMaterial.uniforms.uReducedMotion.value = this.reducedMotion ? 1.0 : 0.0;
    this.postMaterial.uniforms.tDiffuse.value = this.renderTarget.texture;
    this.postMaterial.uniforms.tBloom.value = this.bloomTargetC.texture;
    this.postMaterial.uniforms.uHasBloom.value = 1.0;
    this.postMaterial.uniforms.uBloomStrength.value = isNight ? 0.85 : 0.52;

    this.renderer.setRenderTarget(null);
    this.renderer.setViewport(0, 0, logW, logH);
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
    const inVR = this.webxr.isPresenting();
    const cameraModes = extras?.playerCameraModes ?? [settings.cameraMode];
    const isNight = this.activeRaceIsNight;

    // 1. Update start gantry countdown lights & animated props
    this.updateTrackSceneFrame(sim, t);

    // 2. Sync all 3D car rigs, persistent tire skidmarks, glowing ribbons, smoke & bloom sparks
    const humanPoses = sim.humanCars.map((hc) => sim.getInterpolatedPose(hc));
    this.syncRaceCarsAndVfx(sim, dt, nowMs, t, settings, humanPoses, cameraModes, inVR, isNight);

    // 2d. Sync Time Attack Ghost Car rig using exact sub-millisecond interpolated lap clock
    this.syncTimeAttackGhost(sim, extras?.activeGhost ?? null);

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

    // 3b & 4. Standard 1P or 2P/4P Multi-Viewport Split-Screen rendering into MSAA target + Kawase Bloom post-process
    this.renderRaceViewportsAndPost(sim, humanPoses, cameraModes, settings, dt, t, isNight);
  }

  /**
   * Stable zero-thrash assignment of ribbon pool slots (humans pinned to slots 0..H-1,
   * remaining slots assigned to closest active pack rivals within 95m).
   */
  private ribbonSlotByCar: Int8Array = new Int8Array(64);
  private assignRibbonSlots(
    sim: RaceSimulation,
    humanPoses: Array<ReturnType<RaceSimulation['getInterpolatedPose']>>,
  ): Int8Array {
    if (this.ribbonSlotByCar.length < sim.cars.length) {
      this.ribbonSlotByCar = new Int8Array(sim.cars.length);
    }
    this.ribbonSlotByCar.fill(-1);
    if (!this.tailRibbons || !this.boostRibbons) return this.ribbonSlotByCar;

    const p0 = humanPoses[0].pos;
    const humanCount = Math.min(sim.humanCars.length, MAX_RIBBON_CARS);
    for (let h = 0; h < humanCount; h++) {
      this.ribbonSlotByCar[sim.humanCars[h].index] = h;
    }

    // Preserve currently assigned nearby rivals (hysteresis 110m) to avoid flickering ribbon breaks
    for (let s = humanCount; s < MAX_RIBBON_CARS; s++) {
      const assigned = this.tailRibbons.getAssignedCar(s);
      if (assigned >= 0 && assigned < sim.cars.length && this.ribbonSlotByCar[assigned] === -1) {
        const c = sim.cars[assigned];
        const dx = c.worldPos.x - p0.x;
        const dy = c.worldPos.y - p0.y;
        const dz = c.worldPos.z - p0.z;
        if (dx * dx + dy * dy + dz * dz < 110 * 110) {
          this.ribbonSlotByCar[assigned] = s;
        } else {
          this.tailRibbons.clearSlot(s);
          this.boostRibbons.clearSlot(s);
        }
      }
    }

    // Fill any open slots with nearest unassigned rivals within 90m
    for (let s = humanCount; s < MAX_RIBBON_CARS; s++) {
      if (this.tailRibbons.getAssignedCar(s) >= 0) continue;
      let bestCar = -1;
      let bestDistSq = 90 * 90;
      for (let i = 0; i < sim.cars.length; i++) {
        if (this.ribbonSlotByCar[i] !== -1) continue;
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
      if (bestCar >= 0) {
        this.ribbonSlotByCar[bestCar] = s;
      }
    }

    return this.ribbonSlotByCar;
  }

  private getSkidColor(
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

  private updateCamera(
    slot: PlayerCameraRigState,
    extra: CameraExtraState,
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
    const travelFwd = this.tmpTravelFwd.set(
      pose.travelForward.x,
      pose.travelForward.y,
      pose.travelForward.z,
    );
    const up = this.tmpUp.set(pose.up.x, pose.up.y, pose.up.z);
    const right = this.tmpRight.set(pose.right.x, pose.right.y, pose.right.z);

    // True Hor+ vertical FOV: keeps vertical view stable across 16:9 / 21:9 / 32:9, widens slightly for 4:3 / narrow 2P vertical
    const baseVfov = mode === 'cockpit' ? 68 : mode === 'hood' ? 66 : 60;
    const aspectAdjust = cam.aspect < 1.5 ? (1.5 - cam.aspect) * 14 : 0;
    const speedFov =
      Math.max(0, (car.speed - 35) * 0.22) +
      (car.boostTimer > 0 ? 5.5 : 0) +
      (car.padBoostTimer > 0 ? 7.0 : 0);
    const targetFov = Math.min(96, baseVfov + aspectAdjust + speedFov);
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
      extra.smoothRoll = 0;
      extra.smoothAirLag = 0;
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
      extra.smoothRoll = 0;
      extra.smoothAirLag = 0;
      return;
    }

    // Car-relative damped chase camera with physical G-force weight, banked-turn roll & crest-jump airtime follow
    const baseBack = mode === 'chase-close' ? 6.0 : 8.1;
    const speedStretch = Math.max(0, (car.speed - 30) / 60) * 0.8 + (car.boostTimer > 0 ? 0.6 : 0);
    const longGPull = Math.max(-0.55, Math.min(0.45, car.longG * 0.14));
    const targetBack = baseBack + speedStretch + longGPull;
    const targetLatShift = Math.max(-0.85, Math.min(0.85, -car.latG * 0.15));
    const height = mode === 'chase-close' ? 2.4 : 3.2;
    const lookAhead = mode === 'chase-close' ? 14.5 : 18.0;

    // Subtle banked-turn camera roll + smooth stomach-drop crest-jump airtime lag
    const targetRoll = this.reducedMotion
      ? 0
      : THREE.MathUtils.clamp(-car.latG * 0.0085 - car.driftAngle * 0.055, -0.082, 0.082);
    const targetAirLag = this.reducedMotion
      ? 0
      : car.yOffset > 0.1
        ? Math.min(1.38, (car.yOffset - 0.1) * 0.44)
        : 0;

    // Smoothly track steep 76° wall-rides AND upside-down 360° vertical loops with zero gimbal collapse!
    // (All 48 classic tracks keep up.y >= 0.82 -> exact unchanged 0.46 blend!)
    const extremeBankBlend = car.onLoop
      ? 1.0
      : up.y < 0.78
        ? THREE.MathUtils.clamp(0.46 + (0.78 - up.y) * 0.95, 0.46, 1.0)
        : 0.46;

    if (!slot.camInitialized) {
      slot.camSmoothFwd.copy(travelFwd);
      if (extremeBankBlend >= 0.99) {
        slot.camSmoothUp.copy(up);
      } else {
        slot.camSmoothUp.set(0, 1, 0).lerp(up, extremeBankBlend).normalize();
      }
      slot.camSmoothBackDist = targetBack;
      slot.camSmoothLatShift = 0;
      extra.smoothRoll = 0;
      extra.smoothAirLag = 0;
      slot.camInitialized = true;
    } else if (dt > 0) {
      const orientRate = car.onLoop || up.y < 0.55 ? 14.5 : 9.5;
      const orientAlpha = 1 - Math.exp(-dt * orientRate);
      const distAlpha = 1 - Math.exp(-dt * 6.0);
      const latAlpha = 1 - Math.exp(-dt * 6.5);
      const rollAlpha = 1 - Math.exp(-dt * 7.2);
      const airAlpha = 1 - Math.exp(-dt * (targetAirLag > extra.smoothAirLag ? 4.8 : 8.6));

      slot.camSmoothFwd.lerp(travelFwd, orientAlpha).normalize();
      if (extremeBankBlend >= 0.99) {
        this.tmpTargetUp.copy(up);
      } else {
        this.tmpTargetUp.set(0, 1, 0).lerp(up, extremeBankBlend).normalize();
      }
      slot.camSmoothUp.lerp(this.tmpTargetUp, orientAlpha);
      if (slot.camSmoothUp.lengthSq() < 1e-4) {
        slot.camSmoothUp.copy(up);
      } else {
        slot.camSmoothUp.normalize();
      }
      slot.camSmoothBackDist += (targetBack - slot.camSmoothBackDist) * distAlpha;
      slot.camSmoothLatShift += (targetLatShift - slot.camSmoothLatShift) * latAlpha;
      extra.smoothRoll += (targetRoll - extra.smoothRoll) * rollAlpha;
      extra.smoothAirLag += (targetAirLag - extra.smoothAirLag) * airAlpha;
    }

    this.tmpCamRight.crossVectors(slot.camSmoothFwd, slot.camSmoothUp).normalize();
    this.tmpRolledUp
      .copy(slot.camSmoothUp)
      .addScaledVector(this.tmpCamRight, Math.sin(extra.smoothRoll))
      .normalize();

    cam.position
      .copy(pos)
      .addScaledVector(slot.camSmoothFwd, -slot.camSmoothBackDist)
      .addScaledVector(this.tmpCamRight, slot.camSmoothLatShift)
      .addScaledVector(up, height - extra.smoothAirLag)
      .addScaledVector(right, shakeX)
      .addScaledVector(up, shakeY);
    cam.up.copy(this.tmpRolledUp);
    const lookUpOff = 1.1 - extra.smoothAirLag * 0.35;
    cam.lookAt(
      pos.x + slot.camSmoothFwd.x * lookAhead + up.x * lookUpOff,
      pos.y + slot.camSmoothFwd.y * lookAhead + up.y * lookUpOff,
      pos.z + slot.camSmoothFwd.z * lookAhead + up.z * lookUpOff,
    );
  }

  private spawnSmokeParticle(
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

  private spawnSparkParticle(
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

  private stepParticles(dt: number): void {
    if (dt <= 0) return;
    const dummy = this.particleDummy;

    // 1. Volumetric Smoke / Gravel Roost / Snow Spray Pool
    if (this.smokeMesh) {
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

        const t = p.age / p.life;
        // Expand gracefully then dissolve smoothly in final quarter of lifetime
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

    // 2. High-Velocity Directional Bloom Sparks Pool
    if (this.sparkMesh) {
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

        const t = p.age / p.life;
        const fade = 1.0 - t;
        const spd = p.vel.length();
        const stretch = Math.min(2.8, 0.45 + spd * 0.068);
        const thickness = p.size * (0.35 + 0.65 * fade);

        dummy.position.copy(p.pos);
        this.tmpV5.copy(p.pos).add(p.vel);
        dummy.lookAt(this.tmpV5);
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
  }
}
