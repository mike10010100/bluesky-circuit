import * as THREE from 'three';
import type { CarState, ChassisArchetype, TrackThemePalette } from '../sim/types';
import { createArcadeFacetMaterial } from './shaders';

export interface CarVisualRig {
  root: THREE.Group;
  bodyGroup: THREE.Group;
  exteriorGroup: THREE.Group;
  cockpitGroup: THREE.Group;
  shadowMesh: THREE.Mesh;
  steeringWheel: THREE.Group;
  frontWheels: THREE.Group[];
  allWheelMeshes: THREE.Mesh[];
  brakeLightMat: THREE.ShaderMaterial;
  boostFlames: THREE.Mesh[];
  headlightBeams?: THREE.Mesh[];
  cockpitShiftLedMats?: THREE.MeshBasicMaterial[];
  dashCanvas?: HTMLCanvasElement;
  dashCtx?: CanvasRenderingContext2D;
  dashTexture?: THREE.CanvasTexture;
  lastDashUpdate: number;
}

type HeroArchetype =
  | 'formula'
  | 'prototype'
  | 'supercar'
  | 'tuner'
  | 'muscle'
  | 'stockcar'
  | 'rally'
  | 'raidtruck'
  | 'hyperev'
  | 'canam'
  | 'kei'
  | 'classicgp';

type RimStyle = 'star5' | 'centerlock5' | 'offroad6' | 'classic8';
type NumberPlateStyle = 'roundel' | 'plate';

interface WheelDef {
  x: number;
  y: number;
  z: number;
  r: number;
  w: number;
  front: boolean;
}

interface ExhaustPos {
  x: number;
  y: number;
  z: number;
  scale?: number;
}

interface HeadlightBeamPos {
  x: number;
  y: number;
  z: number;
}

interface ArchetypeLayout {
  wheels: WheelDef[];
  rimStyle: RimStyle;
  knobbyTires: boolean;
  showCalipers: boolean;
  plateStyle: NumberPlateStyle;
  shadowW: number;
  shadowL: number;
  exhausts: ExhaustPos[];
  headlightBeams: HeadlightBeamPos[];
  flameOuterHex: string;
  flameCoreHex: string;
}

const DEFAULT_ARCHETYPE_NUMBER: Record<HeroArchetype, number> = {
  formula: 1,
  prototype: 2,
  supercar: 7,
  tuner: 86,
  muscle: 69,
  stockcar: 41,
  rally: 4,
  raidtruck: 44,
  hyperev: 0,
  canam: 5,
  kei: 12,
  classicgp: 6,
};

function resolveHeroArchetype(archetype: ChassisArchetype): HeroArchetype {
  switch (archetype) {
    case 'formula':
    case 'trackday':
      return 'formula';
    case 'prototype':
    case 'longtail':
      return 'prototype';
    case 'supercar':
    case 'gt1':
    case 'interceptor':
      return 'supercar';
    case 'tuner':
    case 'touring':
      return 'tuner';
    case 'muscle':
      return 'muscle';
    case 'stockcar':
      return 'stockcar';
    case 'rally':
      return 'rally';
    case 'raidtruck':
      return 'raidtruck';
    case 'hyperev':
    case 'cyberwedge':
      return 'hyperev';
    case 'canam':
    case 'barchetta':
    case 'roadster':
      return 'canam';
    case 'kei':
      return 'kei';
    case 'classicgp':
      return 'classicgp';
    default:
      return 'supercar';
  }
}

// ============================================================================
// Cached Procedural Textures (NEVER disposed by Material.dispose()!)
// ============================================================================

let sharedShadowTexture: THREE.CanvasTexture | null = null;
let sharedHeadlightBeamTexture: THREE.CanvasTexture | null = null;
const numberPlateTextureCache = new Map<string, THREE.CanvasTexture>();

function getContactShadowTexture(): THREE.CanvasTexture {
  if (sharedShadowTexture) return sharedShadowTexture;
  const c = document.createElement('canvas');
  c.width = 128;
  c.height = 128;
  const ctx = c.getContext('2d');
  if (ctx) {
    const grad = ctx.createRadialGradient(64, 64, 16, 64, 64, 61);
    grad.addColorStop(0.0, 'rgba(4, 7, 18, 0.84)');
    grad.addColorStop(0.55, 'rgba(6, 10, 24, 0.52)');
    grad.addColorStop(0.84, 'rgba(8, 14, 30, 0.16)');
    grad.addColorStop(1.0, 'rgba(8, 14, 30, 0.0)');
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, 128, 128);
  }
  sharedShadowTexture = new THREE.CanvasTexture(c);
  return sharedShadowTexture;
}

function getHeadlightBeamTexture(): THREE.CanvasTexture {
  if (sharedHeadlightBeamTexture) return sharedHeadlightBeamTexture;
  const c = document.createElement('canvas');
  c.width = 4;
  c.height = 64;
  const ctx = c.getContext('2d');
  if (ctx) {
    // Top of canvas (v = 1) = cone apex at headlight lens; bottom (v = 0) = far open mouth
    const grad = ctx.createLinearGradient(0, 0, 0, 64);
    grad.addColorStop(0.0, 'rgba(255, 255, 255, 0.95)');
    grad.addColorStop(0.28, 'rgba(255, 255, 255, 0.45)');
    grad.addColorStop(0.7, 'rgba(255, 255, 255, 0.12)');
    grad.addColorStop(1.0, 'rgba(255, 255, 255, 0.0)');
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, 4, 64);
  }
  sharedHeadlightBeamTexture = new THREE.CanvasTexture(c);
  return sharedHeadlightBeamTexture;
}

function getNumberPlateTexture(raceNumber: number, style: NumberPlateStyle): THREE.CanvasTexture {
  const cleanNum = Math.max(0, Math.min(999, Math.floor(raceNumber)));
  const label = String(cleanNum);
  const key = `${style}:${label}`;
  const cached = numberPlateTextureCache.get(key);
  if (cached) return cached;

  const c = document.createElement('canvas');
  c.width = 64;
  c.height = 64;
  const ctx = c.getContext('2d');
  if (ctx) {
    ctx.clearRect(0, 0, 64, 64);
    if (style === 'roundel') {
      ctx.beginPath();
      ctx.arc(32, 32, 29, 0, Math.PI * 2);
      ctx.fillStyle = '#f8f8f2';
      ctx.fill();
      ctx.lineWidth = 3.5;
      ctx.strokeStyle = '#121622';
      ctx.stroke();
    } else {
      const rx = 5;
      const ry = 8;
      const rw = 54;
      const rh = 48;
      ctx.fillStyle = '#f8f9fc';
      ctx.fillRect(rx, ry, rw, rh);
      // Crisp motorsport header band
      ctx.fillStyle = '#141a29';
      ctx.fillRect(rx, ry, rw, 9);
      ctx.lineWidth = 3;
      ctx.strokeStyle = '#121622';
      ctx.strokeRect(rx, ry, rw, rh);
    }

    ctx.fillStyle = '#0e1320';
    const fontSize = label.length >= 3 ? 23 : label.length === 2 ? 30 : 36;
    ctx.font = `italic 900 ${fontSize}px "Arial Black", Impact, sans-serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    const textY = style === 'roundel' ? 34 : 37;
    ctx.fillText(label, 31, textY);
  }

  const tex = new THREE.CanvasTexture(c);
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.generateMipmaps = true;
  numberPlateTextureCache.set(key, tex);
  return tex;
}

// ============================================================================
// Sculpted Low-Poly Geometry Primitives (Verified Outward CCW Winding + UVs)
// ============================================================================

interface TaperedBoxSpec {
  zFront: number;
  zBack: number;
  yBottomFront: number;
  yBottomBack: number;
  wBottomFront: number;
  wBottomBack: number;
  yTopFront: number;
  yTopBack: number;
  wTopFront: number;
  wTopBack: number;
  zTopFront?: number;
  zTopBack?: number;
  xOffset?: number;
  xBottomFront?: number;
  xBottomBack?: number;
  xTopFront?: number;
  xTopBack?: number;
}

/**
 * 8-vertex, 12-triangle sculpted trapezoidal prism.
 * Independently tapers front/back widths, heights, horizontal offsets & longitudinal rake
 * (turns boxy primitives into razor-sharp '94 Sega Arcade wedges, canopies, noses & pods).
 */
function createTaperedBoxGeometry(s: TaperedBoxSpec): THREE.BufferGeometry {
  const xo = s.xOffset ?? 0;
  const xBF = s.xBottomFront ?? xo;
  const xBB = s.xBottomBack ?? xo;
  const xTF = s.xTopFront ?? xo;
  const xTB = s.xTopBack ?? xo;
  const zTF = s.zTopFront ?? s.zFront;
  const zTB = s.zTopBack ?? s.zBack;

  const hBF = Math.max(0.005, s.wBottomFront * 0.5);
  const hBB = Math.max(0.005, s.wBottomBack * 0.5);
  const hTF = Math.max(0.005, s.wTopFront * 0.5);
  const hTB = Math.max(0.005, s.wTopBack * 0.5);

  // 0:FLB, 1:FRB, 2:FRT, 3:FLT, 4:BLB, 5:BRB, 6:BRT, 7:BLT
  const v: Array<[number, number, number]> = [
    [xBF - hBF, s.yBottomFront, s.zFront],
    [xBF + hBF, s.yBottomFront, s.zFront],
    [xTF + hTF, s.yTopFront, zTF],
    [xTF - hTF, s.yTopFront, zTF],
    [xBB - hBB, s.yBottomBack, s.zBack],
    [xBB + hBB, s.yBottomBack, s.zBack],
    [xTB + hTB, s.yTopBack, zTB],
    [xTB - hTB, s.yTopBack, zTB],
  ];

  // Symmetric outward CCW triangles across all 6 faces
  const faces: Array<[number, number, number, number]> = [
    [0, 3, 2, 1], // Front (-Z)
    [4, 5, 6, 7], // Back (+Z)
    [3, 7, 6, 2], // Top (+Y)
    [0, 1, 5, 4], // Bottom (-Y)
    [1, 2, 6, 5], // Right (+X)
    [0, 4, 7, 3], // Left (-X)
  ];

  const positions: number[] = [];
  const uvs: number[] = [];
  const pushTri = (
    a: number,
    b: number,
    c: number,
    ua: number,
    va: number,
    ub: number,
    vb: number,
    uc: number,
    vc: number,
  ) => {
    positions.push(v[a][0], v[a][1], v[a][2], v[b][0], v[b][1], v[b][2], v[c][0], v[c][1], v[c][2]);
    uvs.push(ua, va, ub, vb, uc, vc);
  };

  for (const [a, b, c, d] of faces) {
    pushTri(a, b, c, 0, 0, 0, 1, 1, 1);
    pushTri(a, c, d, 0, 0, 1, 1, 1, 0);
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geo.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  return geo;
}

/**
 * Extrude a 2D car side-silhouette profile `[z, y][]` across `width` along X
 * with `bevelEnabled: false` for crisp flat-shaded '94 Sega Arcade facets.
 * Optional `taperFn(z, y)` smoothly tapers width for tumblehome/pinched noses without extra tris!
 */
function createSideProfileGeometry(
  points: Array<[number, number]>,
  width: number,
  taperFn?: (z: number, y: number) => number,
): THREE.BufferGeometry {
  const shape = new THREE.Shape();
  shape.moveTo(-points[0][0], points[0][1]);
  for (let i = 1; i < points.length; i++) {
    shape.lineTo(-points[i][0], points[i][1]);
  }
  shape.closePath();

  const geo = new THREE.ExtrudeGeometry(shape, {
    depth: width,
    bevelEnabled: false,
    curveSegments: 1,
  });
  geo.translate(0, 0, -width * 0.5);
  geo.rotateY(Math.PI / 2);

  if (taperFn) {
    const pos = geo.attributes.position;
    for (let i = 0; i < pos.count; i++) {
      const x = pos.getX(i);
      const y = pos.getY(i);
      const z = pos.getZ(i);
      const s = Math.max(0.08, taperFn(z, y));
      pos.setX(i, x * s);
    }
    pos.needsUpdate = true;
  }

  return geo;
}

interface LoftRing {
  z: number;
  yCenter: number;
  rx: number;
  ry: number;
  flatBottom?: number;
}

/**
 * Multi-ring lofted hull along Z (front-to-back) with verified outward CCW winding.
 * Ideal for tapered cigar-tube vintage GP fuselages and sculpted aero cowlings.
 */
function createLoftedTubeGeometry(
  rings: LoftRing[],
  sides: number,
  capFront = true,
  capBack = true,
): THREE.BufferGeometry {
  const positions: number[] = [];
  const uvs: number[] = [];
  const ringPts: Array<Array<[number, number, number]>> = [];

  for (const r of rings) {
    const pts: Array<[number, number, number]> = [];
    for (let i = 0; i < sides; i++) {
      const a = (i / sides) * Math.PI * 2;
      const x = Math.cos(a) * Math.max(0.01, r.rx);
      let y = r.yCenter + Math.sin(a) * Math.max(0.01, r.ry);
      if (r.flatBottom !== undefined && y < r.flatBottom) {
        y = r.flatBottom;
      }
      pts.push([x, y, r.z]);
    }
    ringPts.push(pts);
  }

  const pushTri = (
    a: [number, number, number],
    b: [number, number, number],
    c: [number, number, number],
  ) => {
    positions.push(a[0], a[1], a[2], b[0], b[1], b[2], c[0], c[1], c[2]);
    uvs.push(0, 0, 1, 0, 1, 1);
  };

  for (let ri = 0; ri < ringPts.length - 1; ri++) {
    const r0 = ringPts[ri];
    const r1 = ringPts[ri + 1];
    for (let i = 0; i < sides; i++) {
      const next = (i + 1) % sides;
      pushTri(r0[i], r0[next], r1[next]);
      pushTri(r0[i], r1[next], r1[i]);
    }
  }

  // Front cap (-Z) using lean (sides - 2) fan
  if (capFront) {
    const fPts = ringPts[0];
    for (let i = 1; i < sides - 1; i++) {
      pushTri(fPts[0], fPts[i + 1], fPts[i]);
    }
  }

  // Rear cap (+Z) using lean (sides - 2) fan
  if (capBack) {
    const bPts = ringPts[ringPts.length - 1];
    for (let i = 1; i < sides - 1; i++) {
      pushTri(bPts[0], bPts[i], bPts[i + 1]);
    }
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geo.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  return geo;
}

/**
 * Create a 2-triangle decal plane pre-oriented so canvas text/numbers read
 * 100% crisp & un-mirrored on hood, roof, left flank, or right flank!
 */
function createDecalPlaneGeometry(
  w: number,
  h: number,
  face: 'hood' | 'roof' | 'right' | 'left',
): THREE.BufferGeometry {
  const geo = new THREE.PlaneGeometry(w, h);
  if (face === 'hood' || face === 'roof') {
    geo.rotateX(-Math.PI / 2);
    geo.rotateY(Math.PI); // Readable right-side-up from front-3/4 camera!
  } else if (face === 'right') {
    geo.rotateY(Math.PI / 2);
  } else {
    geo.rotateY(-Math.PI / 2);
  }
  return geo;
}

// ============================================================================
// Upgraded 12-Segment Recessed Tires, 5-Spoke/Classic/Off-Road Rims & Calipers
// ============================================================================

function createTireGeometry(
  r: number,
  w: number,
  outerSign: 1 | -1,
  knobby: boolean,
): THREE.BufferGeometry {
  const segs = 12;
  const hw = w * 0.5;
  const xOut = outerSign * hw;
  const xIn = -outerSign * hw;
  const rRim = r * 0.62;
  const xWell = outerSign * Math.max(0.01, hw - Math.min(0.075, w * 0.28));

  const positions: number[] = [];
  const uvs: number[] = [];
  const pushTri = (
    a: [number, number, number],
    b: [number, number, number],
    c: [number, number, number],
  ) => {
    positions.push(a[0], a[1], a[2], b[0], b[1], b[2], c[0], c[1], c[2]);
    uvs.push(0, 0, 1, 0, 1, 1);
  };
  const pushSideTri = (
    a: [number, number, number],
    b: [number, number, number],
    c: [number, number, number],
    sign: 1 | -1,
  ) => {
    if (sign > 0) pushTri(a, b, c);
    else pushTri(a, c, b);
  };

  const wellPts: Array<[number, number, number]> = [];
  const inPts: Array<[number, number, number]> = [];

  for (let i = 0; i < segs; i++) {
    const a0 = (i / segs) * Math.PI * 2;
    const a1 = ((i + 1) / segs) * Math.PI * 2;
    const cos0 = Math.cos(a0);
    const sin0 = Math.sin(a0);
    const cos1 = Math.cos(a1);
    const sin1 = Math.sin(a1);

    // Chunky knobby tread lugs on Dakar Raid Truck (grooves carved inward so outer r stays exact!)
    const r0 = knobby && i % 2 === 1 ? r * 0.945 : r;
    const r1 = knobby && (i + 1) % 2 === 1 ? r * 0.945 : r;

    // 1. Outer tread band (24 tris)
    const pL0: [number, number, number] = [-hw, cos0 * r0, sin0 * r0];
    const pR0: [number, number, number] = [hw, cos0 * r0, sin0 * r0];
    const pL1: [number, number, number] = [-hw, cos1 * r1, sin1 * r1];
    const pR1: [number, number, number] = [hw, cos1 * r1, sin1 * r1];
    pushTri(pL0, pL1, pR1);
    pushTri(pL0, pR1, pR0);

    // 2. Outer sidewall annulus (r -> rRim) creating a real recessed 3D rim cavity (24 tris)
    const o0: [number, number, number] = [xOut, cos0 * r0, sin0 * r0];
    const o1: [number, number, number] = [xOut, cos1 * r1, sin1 * r1];
    const m0: [number, number, number] = [xOut, cos0 * rRim, sin0 * rRim];
    const m1: [number, number, number] = [xOut, cos1 * rRim, sin1 * rRim];
    pushSideTri(m0, o0, o1, outerSign);
    pushSideTri(m0, o1, m1, outerSign);

    if (i % 2 === 0) {
      wellPts.push([xWell, cos0 * (rRim * 0.94), sin0 * (rRim * 0.94)]);
      inPts.push([xIn, cos0 * r0, sin0 * r0]);
    }
  }

  // 3. Lean 6-gon fan (4 tris) for dark inner brake well + inner cap (4 tris)
  for (let i = 1; i < wellPts.length - 1; i++) {
    pushSideTri(wellPts[0], wellPts[i], wellPts[i + 1], outerSign);
    pushSideTri(inPts[0], inPts[i], inPts[i + 1], outerSign > 0 ? -1 : 1);
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geo.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  return geo;
}

function createRimGeometry(
  r: number,
  w: number,
  outerSign: 1 | -1,
  style: RimStyle,
): THREE.BufferGeometry {
  const hw = w * 0.5;
  const rLip = r * 0.635;
  const rDish = r * 0.54;
  const dishDepth = Math.min(0.068, w * 0.25);
  const xLip = outerSign * (hw + 0.005);
  const xDish = outerSign * Math.max(0.012, hw - dishDepth);
  const xHubTip =
    outerSign * (hw + (style === 'classic8' || style === 'centerlock5' ? 0.016 : -dishDepth * 0.1));
  const xSpokeOuter = outerSign * (hw - dishDepth * 0.58);
  const xSpokeBase = outerSign * (hw - dishDepth * 0.84);

  const positions: number[] = [];
  const uvs: number[] = [];
  const pushTri = (
    a: [number, number, number],
    b: [number, number, number],
    c: [number, number, number],
  ) => {
    positions.push(a[0], a[1], a[2], b[0], b[1], b[2], c[0], c[1], c[2]);
    uvs.push(0, 0, 1, 0, 1, 1);
  };
  const pushOutTri = (
    a: [number, number, number],
    b: [number, number, number],
    c: [number, number, number],
  ) => {
    if (outerSign > 0) pushTri(a, b, c);
    else pushTri(a, c, b);
  };

  // 1. 12-segment recessed tapered metallic rim lip/barrel (24 tris)
  const lipSegs = 12;
  for (let i = 0; i < lipSegs; i++) {
    const a0 = (i / lipSegs) * Math.PI * 2;
    const a1 = ((i + 1) / lipSegs) * Math.PI * 2;
    const pLip0: [number, number, number] = [xLip, Math.cos(a0) * rLip, Math.sin(a0) * rLip];
    const pLip1: [number, number, number] = [xLip, Math.cos(a1) * rLip, Math.sin(a1) * rLip];
    const pRec0: [number, number, number] = [xDish, Math.cos(a0) * rDish, Math.sin(a0) * rDish];
    const pRec1: [number, number, number] = [xDish, Math.cos(a1) * rDish, Math.sin(a1) * rDish];
    if (outerSign > 0) {
      pushTri(pLip0, pRec1, pRec0);
      pushTri(pLip0, pLip1, pRec1);
    } else {
      pushTri(pLip0, pRec0, pRec1);
      pushTri(pLip0, pRec1, pLip1);
    }
  }

  // 2. Sculpted 3D razor-ridged star spokes radiating cleanly from center hub boss (only 2 tris per spoke!)
  const numSpokes = style === 'classic8' ? 8 : style === 'offroad6' ? 6 : 5;
  const rTip = rDish * 1.03;
  const halfAng = style === 'classic8' ? 0.08 : style === 'offroad6' ? 0.19 : 0.18;
  const hubTip: [number, number, number] = [xHubTip, 0, 0];

  for (let k = 0; k < numSpokes; k++) {
    const theta = (k / numSpokes) * Math.PI * 2;
    const tip: [number, number, number] = [
      xSpokeOuter,
      Math.cos(theta) * rTip,
      Math.sin(theta) * rTip,
    ];
    const pPlus: [number, number, number] = [
      xSpokeBase,
      Math.cos(theta + halfAng) * (rTip * 0.92),
      Math.sin(theta + halfAng) * (rTip * 0.92),
    ];
    const pMinus: [number, number, number] = [
      xSpokeBase,
      Math.cos(theta - halfAng) * (rTip * 0.92),
      Math.sin(theta - halfAng) * (rTip * 0.92),
    ];
    // Crisp pitched V-ridge catching dual sun/shadow facets on every spoke!
    pushOutTri(hubTip, tip, pPlus);
    pushOutTri(hubTip, pMinus, tip);
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geo.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  return geo;
}

// ============================================================================
// Per-Material Static Mesh Batcher (Slashes Draw Calls ~65% with Zero Leaks)
// ============================================================================

const batchMat4 = new THREE.Matrix4();
const batchPos = new THREE.Vector3();
const batchQuat = new THREE.Quaternion();
const batchEuler = new THREE.Euler();
const batchScale = new THREE.Vector3(1, 1, 1);
const batchDir = new THREE.Vector3();
const batchMid = new THREE.Vector3();
const batchUp = new THREE.Vector3(0, 1, 0);

class CarMeshBatcher {
  private buckets = new Map<THREE.Material, { pos: number[]; uv: number[] }>();

  private getBucket(mat: THREE.Material) {
    let b = this.buckets.get(mat);
    if (!b) {
      b = { pos: [], uv: [] };
      this.buckets.set(mat, b);
    }
    return b;
  }

  addGeometry(geo: THREE.BufferGeometry, mat: THREE.Material, matrix?: THREE.Matrix4): void {
    const bucket = this.getBucket(mat);
    const posAttr = geo.attributes.position;
    const uvAttr = geo.attributes.uv;
    const idx = geo.index;

    const pushVertex = (vi: number) => {
      batchPos.fromBufferAttribute(posAttr, vi);
      if (matrix) batchPos.applyMatrix4(matrix);
      bucket.pos.push(batchPos.x, batchPos.y, batchPos.z);
      if (uvAttr) {
        bucket.uv.push(uvAttr.getX(vi), uvAttr.getY(vi));
      } else {
        bucket.uv.push(0, 0);
      }
    };

    if (idx) {
      for (let i = 0; i < idx.count; i++) {
        pushVertex(idx.getX(i));
      }
    } else {
      for (let i = 0; i < posAttr.count; i++) {
        pushVertex(i);
      }
    }
    geo.dispose();
  }

  box(
    w: number,
    h: number,
    d: number,
    x: number,
    y: number,
    z: number,
    mat: THREE.Material,
    rx = 0,
    ry = 0,
    rz = 0,
  ): void {
    const geo = new THREE.BoxGeometry(w, h, d);
    batchEuler.set(rx, ry, rz);
    batchQuat.setFromEuler(batchEuler);
    batchPos.set(x, y, z);
    batchMat4.compose(batchPos, batchQuat, batchScale);
    this.addGeometry(geo, mat, batchMat4);
  }

  tapered(spec: TaperedBoxSpec, mat: THREE.Material): void {
    this.addGeometry(createTaperedBoxGeometry(spec), mat);
  }

  profile(
    points: Array<[number, number]>,
    width: number,
    mat: THREE.Material,
    taperFn?: (z: number, y: number) => number,
    xOffset = 0,
  ): void {
    const geo = createSideProfileGeometry(points, width, taperFn);
    if (xOffset !== 0) {
      batchMat4.makeTranslation(xOffset, 0, 0);
      this.addGeometry(geo, mat, batchMat4);
    } else {
      this.addGeometry(geo, mat);
    }
  }

  loft(
    rings: LoftRing[],
    sides: number,
    mat: THREE.Material,
    xOffset = 0,
    capFront = true,
    capBack = true,
  ): void {
    const geo = createLoftedTubeGeometry(rings, sides, capFront, capBack);
    if (xOffset !== 0) {
      batchMat4.makeTranslation(xOffset, 0, 0);
      this.addGeometry(geo, mat, batchMat4);
    } else {
      this.addGeometry(geo, mat);
    }
  }

  cylinder(
    rTop: number,
    rBot: number,
    len: number,
    segs: number,
    x: number,
    y: number,
    z: number,
    mat: THREE.Material,
    rx = 0,
    ry = 0,
    rz = 0,
    openEnded = true,
  ): void {
    const geo = new THREE.CylinderGeometry(rTop, rBot, len, segs, 1, openEnded);
    batchEuler.set(rx, ry, rz);
    batchQuat.setFromEuler(batchEuler);
    batchPos.set(x, y, z);
    batchMat4.compose(batchPos, batchQuat, batchScale);
    this.addGeometry(geo, mat, batchMat4);
  }

  strut(
    x0: number,
    y0: number,
    z0: number,
    x1: number,
    y1: number,
    z1: number,
    radius: number,
    mat: THREE.Material,
    segs = 4,
  ): void {
    batchDir.set(x1 - x0, y1 - y0, z1 - z0);
    const len = batchDir.length();
    if (len < 0.005) return;
    batchDir.divideScalar(len);
    batchMid.set((x0 + x1) * 0.5, (y0 + y1) * 0.5, (z0 + z1) * 0.5);
    batchQuat.setFromUnitVectors(batchUp, batchDir);
    batchMat4.compose(batchMid, batchQuat, batchScale);
    const geo = new THREE.CylinderGeometry(radius, radius, len, segs, 1, true);
    this.addGeometry(geo, mat, batchMat4);
  }

  icosahedron(r: number, x: number, y: number, z: number, mat: THREE.Material): void {
    const geo = new THREE.IcosahedronGeometry(r, 0);
    batchMat4.makeTranslation(x, y, z);
    this.addGeometry(geo, mat, batchMat4);
  }

  decal(
    w: number,
    h: number,
    x: number,
    y: number,
    z: number,
    face: 'hood' | 'roof' | 'right' | 'left',
    mat: THREE.Material,
    rx = 0,
    ry = 0,
    rz = 0,
  ): void {
    const geo = createDecalPlaneGeometry(w, h, face);
    batchEuler.set(rx, ry, rz);
    batchQuat.setFromEuler(batchEuler);
    batchPos.set(x, y, z);
    batchMat4.compose(batchPos, batchQuat, batchScale);
    this.addGeometry(geo, mat, batchMat4);
  }

  flush(parent: THREE.Group): void {
    for (const [mat, data] of this.buckets) {
      if (data.pos.length === 0) continue;
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.Float32BufferAttribute(data.pos, 3));
      geo.setAttribute('uv', new THREE.Float32BufferAttribute(data.uv, 2));
      geo.computeVertexNormals();
      parent.add(new THREE.Mesh(geo, mat));
    }
    this.buckets.clear();
  }
}

// ============================================================================
// Archetype Proportions, Wheels, Exhaust & Lighting Layout Table
// ============================================================================

function getArchetypeLayout(hero: HeroArchetype): ArchetypeLayout {
  switch (hero) {
    case 'formula':
      return {
        wheels: [
          { x: -1.0, y: 0.34, z: -1.42, r: 0.34, w: 0.34, front: true },
          { x: 1.0, y: 0.34, z: -1.42, r: 0.34, w: 0.34, front: true },
          { x: -1.04, y: 0.38, z: 1.38, r: 0.38, w: 0.46, front: false },
          { x: 1.04, y: 0.38, z: 1.38, r: 0.38, w: 0.46, front: false },
        ],
        rimStyle: 'centerlock5',
        knobbyTires: false,
        showCalipers: true,
        plateStyle: 'roundel',
        shadowW: 2.6,
        shadowL: 5.1,
        exhausts: [
          { x: -0.22, y: 0.36, z: 2.02, scale: 0.92 },
          { x: 0.22, y: 0.36, z: 2.02, scale: 0.92 },
        ],
        headlightBeams: [],
        flameOuterHex: '#ff9618',
        flameCoreHex: '#fff9d0',
      };
    case 'prototype':
      return {
        wheels: [
          { x: -0.96, y: 0.34, z: -1.44, r: 0.34, w: 0.33, front: true },
          { x: 0.96, y: 0.34, z: -1.44, r: 0.34, w: 0.33, front: true },
          { x: -0.98, y: 0.37, z: 1.38, r: 0.37, w: 0.42, front: false },
          { x: 0.98, y: 0.37, z: 1.38, r: 0.37, w: 0.42, front: false },
        ],
        rimStyle: 'centerlock5',
        knobbyTires: false,
        showCalipers: true,
        plateStyle: 'roundel',
        shadowW: 2.68,
        shadowL: 5.55,
        exhausts: [
          { x: -0.2, y: 0.34, z: 2.4, scale: 0.95 },
          { x: 0.2, y: 0.34, z: 2.4, scale: 0.95 },
        ],
        headlightBeams: [
          { x: -0.74, y: 0.56, z: -2.26 },
          { x: 0.74, y: 0.56, z: -2.26 },
        ],
        flameOuterHex: '#ff9014',
        flameCoreHex: '#fff8cc',
      };
    case 'supercar':
      return {
        wheels: [
          { x: -0.94, y: 0.34, z: -1.34, r: 0.34, w: 0.31, front: true },
          { x: 0.94, y: 0.34, z: -1.34, r: 0.34, w: 0.31, front: true },
          { x: -0.97, y: 0.37, z: 1.3, r: 0.37, w: 0.38, front: false },
          { x: 0.97, y: 0.37, z: 1.3, r: 0.37, w: 0.38, front: false },
        ],
        rimStyle: 'star5',
        knobbyTires: false,
        showCalipers: true,
        plateStyle: 'roundel',
        shadowW: 2.65,
        shadowL: 5.15,
        exhausts: [
          { x: -0.26, y: 0.3, z: 2.24, scale: 0.95 },
          { x: 0.26, y: 0.3, z: 2.24, scale: 0.95 },
        ],
        headlightBeams: [
          { x: -0.64, y: 0.54, z: -2.18 },
          { x: 0.64, y: 0.54, z: -2.18 },
        ],
        flameOuterHex: '#ff8e18',
        flameCoreHex: '#fff8d4',
      };
    case 'tuner':
      return {
        wheels: [
          { x: -0.94, y: 0.34, z: -1.32, r: 0.34, w: 0.31, front: true },
          { x: 0.94, y: 0.34, z: -1.32, r: 0.34, w: 0.31, front: true },
          { x: -0.96, y: 0.35, z: 1.28, r: 0.35, w: 0.37, front: false },
          { x: 0.96, y: 0.35, z: 1.28, r: 0.35, w: 0.37, front: false },
        ],
        rimStyle: 'star5',
        knobbyTires: false,
        showCalipers: true,
        plateStyle: 'plate',
        shadowW: 2.66,
        shadowL: 5.05,
        exhausts: [
          { x: -0.54, y: 0.3, z: 2.22, scale: 1.05 },
          { x: 0.54, y: 0.3, z: 2.22, scale: 1.05 },
        ],
        headlightBeams: [
          { x: -0.66, y: 0.6, z: -2.14 },
          { x: 0.66, y: 0.6, z: -2.14 },
        ],
        flameOuterHex: '#38bdf8',
        flameCoreHex: '#f8feff',
      };
    case 'muscle':
      return {
        wheels: [
          { x: -0.94, y: 0.35, z: -1.36, r: 0.35, w: 0.3, front: true },
          { x: 0.94, y: 0.35, z: -1.36, r: 0.35, w: 0.3, front: true },
          { x: -0.97, y: 0.39, z: 1.28, r: 0.39, w: 0.4, front: false },
          { x: 0.97, y: 0.39, z: 1.28, r: 0.39, w: 0.4, front: false },
        ],
        rimStyle: 'star5',
        knobbyTires: false,
        showCalipers: true,
        plateStyle: 'roundel',
        shadowW: 2.68,
        shadowL: 5.3,
        exhausts: [
          { x: -0.52, y: 0.28, z: 2.3, scale: 1.08 },
          { x: 0.52, y: 0.28, z: 2.3, scale: 1.08 },
        ],
        headlightBeams: [
          { x: -0.6, y: 0.6, z: -2.26 },
          { x: 0.6, y: 0.6, z: -2.26 },
        ],
        flameOuterHex: '#ff7b14',
        flameCoreHex: '#fff5b8',
      };
    case 'stockcar':
      return {
        wheels: [
          { x: -0.94, y: 0.36, z: -1.34, r: 0.36, w: 0.34, front: true },
          { x: 0.94, y: 0.36, z: -1.34, r: 0.36, w: 0.34, front: true },
          { x: -0.96, y: 0.36, z: 1.3, r: 0.36, w: 0.36, front: false },
          { x: 0.96, y: 0.36, z: 1.3, r: 0.36, w: 0.36, front: false },
        ],
        rimStyle: 'star5',
        knobbyTires: false,
        showCalipers: false,
        plateStyle: 'plate',
        shadowW: 2.64,
        shadowL: 5.2,
        exhausts: [
          { x: -0.48, y: 0.27, z: 2.26, scale: 0.95 },
          { x: 0.48, y: 0.27, z: 2.26, scale: 0.95 },
        ],
        headlightBeams: [
          { x: -0.62, y: 0.54, z: -2.22 },
          { x: 0.62, y: 0.54, z: -2.22 },
        ],
        flameOuterHex: '#ff991a',
        flameCoreHex: '#fff9cc',
      };
    case 'rally':
      return {
        wheels: [
          { x: -0.94, y: 0.36, z: -1.22, r: 0.36, w: 0.32, front: true },
          { x: 0.94, y: 0.36, z: -1.22, r: 0.36, w: 0.32, front: true },
          { x: -0.96, y: 0.36, z: 1.18, r: 0.36, w: 0.34, front: false },
          { x: 0.96, y: 0.36, z: 1.18, r: 0.36, w: 0.34, front: false },
        ],
        rimStyle: 'star5',
        knobbyTires: false,
        showCalipers: true,
        plateStyle: 'plate',
        shadowW: 2.66,
        shadowL: 4.7,
        exhausts: [
          { x: -0.44, y: 0.29, z: 2.02, scale: 0.96 },
          { x: 0.44, y: 0.29, z: 2.02, scale: 0.96 },
        ],
        headlightBeams: [
          { x: -0.46, y: 0.72, z: -2.14 },
          { x: 0.46, y: 0.72, z: -2.14 },
        ],
        flameOuterHex: '#ff8a18',
        flameCoreHex: '#fff7cc',
      };
    case 'raidtruck':
      return {
        wheels: [
          { x: -1.04, y: 0.5, z: -1.36, r: 0.5, w: 0.42, front: true },
          { x: 1.04, y: 0.5, z: -1.36, r: 0.5, w: 0.42, front: true },
          { x: -1.06, y: 0.51, z: 1.32, r: 0.51, w: 0.44, front: false },
          { x: 1.06, y: 0.51, z: 1.32, r: 0.51, w: 0.44, front: false },
        ],
        rimStyle: 'offroad6',
        knobbyTires: true,
        showCalipers: false,
        plateStyle: 'plate',
        shadowW: 2.9,
        shadowL: 5.3,
        exhausts: [
          { x: -0.48, y: 0.54, z: 2.22, scale: 1.08 },
          { x: 0.48, y: 0.54, z: 2.22, scale: 1.08 },
        ],
        headlightBeams: [
          { x: -0.68, y: 0.96, z: -2.18 },
          { x: 0.68, y: 0.96, z: -2.18 },
        ],
        flameOuterHex: '#ff8214',
        flameCoreHex: '#fff4bc',
      };
    case 'hyperev':
      return {
        wheels: [
          { x: -0.96, y: 0.35, z: -1.36, r: 0.35, w: 0.34, front: true },
          { x: 0.96, y: 0.35, z: -1.36, r: 0.35, w: 0.34, front: true },
          { x: -0.99, y: 0.38, z: 1.32, r: 0.38, w: 0.4, front: false },
          { x: 0.99, y: 0.38, z: 1.32, r: 0.38, w: 0.4, front: false },
        ],
        rimStyle: 'centerlock5',
        knobbyTires: false,
        showCalipers: true,
        plateStyle: 'plate',
        shadowW: 2.72,
        shadowL: 5.25,
        exhausts: [
          { x: -0.34, y: 0.36, z: 2.28, scale: 1.05 },
          { x: 0.34, y: 0.36, z: 2.28, scale: 1.05 },
        ],
        headlightBeams: [
          { x: -0.64, y: 0.5, z: -2.22 },
          { x: 0.64, y: 0.5, z: -2.22 },
        ],
        flameOuterHex: '#00f5ff',
        flameCoreHex: '#ffffff',
      };
    case 'canam':
      return {
        wheels: [
          { x: -0.98, y: 0.34, z: -1.34, r: 0.34, w: 0.35, front: true },
          { x: 0.98, y: 0.34, z: -1.34, r: 0.34, w: 0.35, front: true },
          { x: -1.04, y: 0.4, z: 1.28, r: 0.4, w: 0.48, front: false },
          { x: 1.04, y: 0.4, z: 1.28, r: 0.4, w: 0.48, front: false },
        ],
        rimStyle: 'star5',
        knobbyTires: false,
        showCalipers: true,
        plateStyle: 'roundel',
        shadowW: 2.82,
        shadowL: 5.15,
        exhausts: [
          { x: -0.34, y: 0.36, z: 2.2, scale: 1.05 },
          { x: 0.34, y: 0.36, z: 2.2, scale: 1.05 },
        ],
        headlightBeams: [
          { x: -0.68, y: 0.46, z: -2.14 },
          { x: 0.68, y: 0.46, z: -2.14 },
        ],
        flameOuterHex: '#ff8a14',
        flameCoreHex: '#fff8cc',
      };
    case 'kei':
      return {
        wheels: [
          { x: -0.78, y: 0.3, z: -1.04, r: 0.3, w: 0.25, front: true },
          { x: 0.78, y: 0.3, z: -1.04, r: 0.3, w: 0.25, front: true },
          { x: -0.8, y: 0.31, z: 1.02, r: 0.31, w: 0.28, front: false },
          { x: 0.8, y: 0.31, z: 1.02, r: 0.31, w: 0.28, front: false },
        ],
        rimStyle: 'star5',
        knobbyTires: false,
        showCalipers: true,
        plateStyle: 'roundel',
        shadowW: 2.18,
        shadowL: 3.95,
        exhausts: [{ x: 0.0, y: 0.28, z: 1.66, scale: 1.1 }],
        headlightBeams: [
          { x: -0.5, y: 0.58, z: -1.58 },
          { x: 0.5, y: 0.58, z: -1.58 },
        ],
        flameOuterHex: '#ffaa18',
        flameCoreHex: '#fff9d6',
      };
    case 'classicgp':
      return {
        wheels: [
          { x: -0.9, y: 0.39, z: -1.38, r: 0.39, w: 0.21, front: true },
          { x: 0.9, y: 0.39, z: -1.38, r: 0.39, w: 0.21, front: true },
          { x: -0.94, y: 0.42, z: 1.3, r: 0.42, w: 0.26, front: false },
          { x: 0.94, y: 0.42, z: 1.3, r: 0.42, w: 0.26, front: false },
        ],
        rimStyle: 'classic8',
        knobbyTires: false,
        showCalipers: false,
        plateStyle: 'roundel',
        shadowW: 2.35,
        shadowL: 5.05,
        exhausts: [
          { x: -0.44, y: 0.46, z: 2.12, scale: 0.85 },
          { x: 0.44, y: 0.46, z: 2.12, scale: 0.85 },
        ],
        headlightBeams: [],
        flameOuterHex: '#ff9620',
        flameCoreHex: '#fff7cc',
      };
    default:
      return getArchetypeLayout('supercar');
  }
}

// ============================================================================
// Rig Material Bundle
// ============================================================================

interface CarMaterials {
  primary: THREE.ShaderMaterial;
  secondary: THREE.ShaderMaterial;
  accent: THREE.ShaderMaterial;
  dark: THREE.ShaderMaterial;
  glass: THREE.ShaderMaterial;
  chrome: THREE.ShaderMaterial;
  titanium: THREE.ShaderMaterial;
  tire: THREE.ShaderMaterial;
  caliper: THREE.ShaderMaterial;
  headlight: THREE.ShaderMaterial;
  brakeLight: THREE.ShaderMaterial;
  decal: THREE.ShaderMaterial;
  neonPrimary?: THREE.ShaderMaterial;
  neonAccent?: THREE.ShaderMaterial;
}

// ============================================================================
// 12 Flagship Sculpted Archetype Builders (Zero Boxy "Minecraft Rectangles"!)
// ============================================================================

function sculptFormula(b: CarMeshBatcher, m: CarMaterials): void {
  // 1. Carbon ground-effect floor & multi-strake rear diffuser
  b.tapered(
    {
      zFront: -0.58,
      zBack: 1.72,
      yBottomFront: 0.14,
      yBottomBack: 0.14,
      wBottomFront: 1.56,
      wBottomBack: 1.18,
      yTopFront: 0.2,
      yTopBack: 0.2,
      wTopFront: 1.52,
      wTopBack: 1.1,
    },
    m.dark,
  );
  // Upward-swept rear diffuser tunnel + 3 vertical F1 diffuser strakes
  b.tapered(
    {
      zFront: 1.58,
      zBack: 2.04,
      yBottomFront: 0.14,
      yBottomBack: 0.26,
      wBottomFront: 1.02,
      wBottomBack: 0.94,
      yTopFront: 0.34,
      yTopBack: 0.38,
      wTopFront: 0.88,
      wTopBack: 0.82,
    },
    m.dark,
  );
  for (const sx of [-0.3, 0.0, 0.3]) {
    b.box(0.035, 0.2, 0.44, sx, 0.22, 1.82, m.dark, 0.14);
  }

  // 2. Razor-tapered pointed F1 nose cone + sculpted monocoque tub
  b.tapered(
    {
      zFront: -2.26,
      zBack: -0.52,
      yBottomFront: 0.21,
      yBottomBack: 0.2,
      wBottomFront: 0.2,
      wBottomBack: 0.68,
      yTopFront: 0.33,
      yTopBack: 0.66,
      wTopFront: 0.14,
      wTopBack: 0.54,
    },
    m.primary,
  );
  // Contrasting white nose livery stripe matching exact nose taper
  b.tapered(
    {
      zFront: -2.14,
      zBack: -0.56,
      yBottomFront: 0.32,
      yBottomBack: 0.64,
      wBottomFront: 0.1,
      wBottomBack: 0.3,
      yTopFront: 0.35,
      yTopBack: 0.68,
      wTopFront: 0.09,
      wTopBack: 0.28,
    },
    m.secondary,
  );
  // Central monocoque tub & rear engine cowling tapering to narrow gearbox
  b.tapered(
    {
      zFront: -0.52,
      zBack: 0.55,
      yBottomFront: 0.2,
      yBottomBack: 0.2,
      wBottomFront: 0.68,
      wBottomBack: 0.72,
      yTopFront: 0.66,
      yTopBack: 0.68,
      wTopFront: 0.56,
      wTopBack: 0.58,
    },
    m.primary,
  );
  b.tapered(
    {
      zFront: 0.55,
      zBack: 1.92,
      yBottomFront: 0.2,
      yBottomBack: 0.26,
      wBottomFront: 0.72,
      wBottomBack: 0.34,
      yTopFront: 0.68,
      yTopBack: 0.54,
      wTopFront: 0.56,
      wTopBack: 0.24,
    },
    m.primary,
  );

  // 3. Sculpted curved sidepods sweeping inward to Coke-bottle rear + recessed radiator scoops
  for (const s of [-1, 1] as const) {
    // Leading sidepod cheek
    b.tapered(
      {
        zFront: -0.46,
        zBack: 0.52,
        yBottomFront: 0.2,
        yBottomBack: 0.2,
        wBottomFront: 0.46,
        wBottomBack: 0.52,
        yTopFront: 0.58,
        yTopBack: 0.62,
        wTopFront: 0.38,
        wTopBack: 0.42,
        xBottomFront: s * 0.54,
        xBottomBack: s * 0.58,
        xTopFront: s * 0.5,
        xTopBack: s * 0.54,
      },
      m.primary,
    );
    // Coke-bottle tapered rear sidepod tail
    b.tapered(
      {
        zFront: 0.52,
        zBack: 1.54,
        yBottomFront: 0.2,
        yBottomBack: 0.22,
        wBottomFront: 0.52,
        wBottomBack: 0.22,
        yTopFront: 0.62,
        yTopBack: 0.44,
        wTopFront: 0.42,
        wTopBack: 0.16,
        xBottomFront: s * 0.58,
        xBottomBack: s * 0.34,
        xTopFront: s * 0.54,
        xTopBack: s * 0.3,
      },
      m.primary,
    );
    // Recessed dark radiator scoop mouth + accent aero bargeboard vane
    b.box(0.36, 0.26, 0.08, s * 0.53, 0.4, -0.48, m.dark);
    b.box(0.05, 0.1, 0.88, s * 0.78, 0.52, 0.08, m.accent, -0.06);
    // Sculpted side mirror on stalk
    b.box(0.18, 0.09, 0.11, s * 0.46, 0.74, -0.44, m.accent);
  }

  // 4. Overhead roll-hoop airbox + razor-thin shark-fin engine cover
  b.tapered(
    {
      zFront: 0.08,
      zBack: 0.96,
      yBottomFront: 0.66,
      yBottomBack: 0.6,
      wBottomFront: 0.46,
      wBottomBack: 0.28,
      yTopFront: 1.04,
      yTopBack: 0.84,
      wTopFront: 0.24,
      wTopBack: 0.1,
      zTopFront: 0.2,
    },
    m.primary,
  );
  b.box(0.22, 0.16, 0.08, 0, 0.94, 0.14, m.dark); // Airbox intake mouth
  // Crisp extruded shark-fin spine sweeping from airbox to rear wing
  b.profile(
    [
      [0.42, 0.64],
      [1.68, 0.52],
      [1.68, 0.86],
      [0.82, 0.96],
      [0.34, 1.02],
    ],
    0.055,
    m.secondary,
  );

  // 5. Open cockpit + detailed driver helmet & angled dark visor
  b.box(0.48, 0.1, 0.72, 0, 0.64, -0.14, m.dark);
  b.icosahedron(0.19, 0, 0.84, -0.14, m.accent);
  b.tapered(
    {
      zFront: -0.34,
      zBack: -0.16,
      yBottomFront: 0.8,
      yBottomBack: 0.82,
      wBottomFront: 0.2,
      wBottomBack: 0.3,
      yTopFront: 0.88,
      yTopBack: 0.91,
      wTopFront: 0.18,
      wTopBack: 0.28,
    },
    m.glass,
  );

  // 6. Exposed suspension wishbone struts to all 4 open wheels!
  for (const s of [-1, 1] as const) {
    // Front upper & lower wishbones (V-arms!)
    b.strut(s * 0.22, 0.44, -1.56, s * 0.86, 0.42, -1.42, 0.024, m.titanium, 4);
    b.strut(s * 0.26, 0.46, -1.16, s * 0.86, 0.42, -1.42, 0.024, m.titanium, 4);
    b.strut(s * 0.2, 0.24, -1.54, s * 0.86, 0.27, -1.42, 0.024, m.dark, 4);
    b.strut(s * 0.25, 0.24, -1.16, s * 0.86, 0.27, -1.42, 0.024, m.dark, 4);
    // Rear upper & lower wishbones
    b.strut(s * 0.24, 0.46, 1.18, s * 0.84, 0.46, 1.38, 0.026, m.titanium, 4);
    b.strut(s * 0.2, 0.44, 1.56, s * 0.84, 0.46, 1.38, 0.026, m.titanium, 4);
    b.strut(s * 0.24, 0.26, 1.2, s * 0.84, 0.3, 1.38, 0.026, m.dark, 4);
  }

  // 7. Swept multi-element front wing + sculpted trapezoidal endplates
  b.tapered(
    {
      zFront: -2.28,
      zBack: -1.86,
      yBottomFront: 0.16,
      yBottomBack: 0.2,
      wBottomFront: 1.92,
      wBottomBack: 2.04,
      yTopFront: 0.21,
      yTopBack: 0.26,
      wTopFront: 1.92,
      wTopBack: 2.04,
    },
    m.secondary,
  );
  // Secondary upper aero flaps flanking nose cone
  for (const s of [-1, 1] as const) {
    b.box(0.68, 0.05, 0.24, s * 0.62, 0.29, -1.88, m.primary, 0.18);
    b.box(0.06, 0.14, 0.26, s * 0.12, 0.26, -2.02, m.dark); // Nose pylons
    b.profile(
      [
        [-2.28, 0.15],
        [-1.78, 0.16],
        [-1.78, 0.44],
        [-2.14, 0.36],
        [-2.28, 0.24],
      ],
      0.06,
      m.accent,
      undefined,
      s * 1.0,
    );
  }

  // 8. Tall swept dual-element rear wing + sculpted side endplates
  b.box(1.74, 0.07, 0.38, 0, 1.08, 1.88, m.secondary, 0.22);
  b.box(1.74, 0.06, 0.24, 0, 0.88, 1.96, m.primary, 0.14);
  b.box(0.88, 0.05, 0.22, 0, 0.56, 1.88, m.dark, 0.08); // Lower beam wing
  for (const s of [-1, 1] as const) {
    b.profile(
      [
        [1.56, 0.44],
        [2.08, 0.44],
        [2.14, 1.18],
        [1.64, 1.16],
      ],
      0.06,
      m.primary,
      undefined,
      s * 0.88,
    );
    // Twin metallic exhaust outlets
    b.cylinder(0.055, 0.065, 0.26, 6, s * 0.22, 0.36, 1.92, m.titanium, Math.PI / 2);
  }

  // 9. Central F1 rain/brake LED light
  b.box(0.18, 0.16, 0.07, 0, 0.46, 2.05, m.brakeLight);

  // 10. Crisp racing number roundels (nose + sidepod flanks)
  b.decal(0.34, 0.34, 0, 0.54, -1.24, 'hood', m.decal, -0.19);
  b.decal(0.36, 0.36, 0.82, 0.41, 0.16, 'right', m.decal, 0, 0, 0.1);
  b.decal(0.36, 0.36, -0.82, 0.41, 0.16, 'left', m.decal, 0, 0, -0.1);
}

function sculptPrototype(b: CarMeshBatcher, m: CarMaterials): void {
  // 1. Carbon venturi floor splitter & deep rear diffuser
  b.tapered(
    {
      zFront: -2.4,
      zBack: 2.38,
      yBottomFront: 0.14,
      yBottomBack: 0.14,
      wBottomFront: 1.96,
      wBottomBack: 2.02,
      yTopFront: 0.22,
      yTopBack: 0.24,
      wTopFront: 2.04,
      wTopBack: 2.08,
    },
    m.dark,
  );
  for (const sx of [-0.46, -0.16, 0.16, 0.46]) {
    b.box(0.04, 0.22, 0.56, sx, 0.25, 2.12, m.dark, 0.16);
  }

  // 2. Sculpted sunken aero nose & main Group-C tub
  b.tapered(
    {
      zFront: -2.34,
      zBack: -0.68,
      yBottomFront: 0.22,
      yBottomBack: 0.22,
      wBottomFront: 1.02,
      wBottomBack: 1.32,
      yTopFront: 0.34,
      yTopBack: 0.62,
      wTopFront: 0.82,
      wTopBack: 1.12,
    },
    m.secondary,
  );
  // Low wide sculpted mid-body waist
  b.tapered(
    {
      zFront: -0.68,
      zBack: 2.28,
      yBottomFront: 0.22,
      yBottomBack: 0.26,
      wBottomFront: 1.88,
      wBottomBack: 1.94,
      yTopFront: 0.62,
      yTopBack: 0.66,
      wTopFront: 1.76,
      wTopBack: 1.84,
    },
    m.primary,
  );

  // 3. Sculpted raised front wheel-arch pontoons & muscular rear fender haunches!
  for (const s of [-1, 1] as const) {
    // Arched front wheel pontoon via extruded profile
    b.profile(
      [
        [-2.32, 0.22],
        [-0.42, 0.22],
        [-0.42, 0.66],
        [-1.08, 0.76],
        [-1.68, 0.76],
        [-2.14, 0.54],
        [-2.32, 0.34],
      ],
      0.56,
      m.primary,
      (z, y) => (y > 0.62 ? 0.86 : 1.0) * (z < -1.95 ? 0.88 : 1.0),
      s * 0.76,
    );
    // Side intake scallop & accent livery blade along doors
    b.box(0.08, 0.2, 0.62, s * 0.96, 0.44, 0.42, m.dark);
    b.box(0.04, 0.11, 2.24, s * 0.96, 0.38, 0.12, m.accent);
    // Sculpted rear fender arch pontoon
    b.profile(
      [
        [0.45, 0.24],
        [2.32, 0.28],
        [2.32, 0.74],
        [1.56, 0.82],
        [0.92, 0.8],
        [0.45, 0.64],
      ],
      0.56,
      m.primary,
      (_z, y) => (y > 0.68 ? 0.84 : 1.0),
      s * 0.75,
    );
    // Recessed endurance headlight lenses in front pontoon tips
    b.tapered(
      {
        zFront: -2.3,
        zBack: -2.06,
        yBottomFront: 0.42,
        yBottomBack: 0.54,
        wBottomFront: 0.34,
        wBottomBack: 0.36,
        yTopFront: 0.48,
        yTopBack: 0.6,
        wTopFront: 0.3,
        wTopBack: 0.32,
        xOffset: s * 0.74,
      },
      m.headlight,
    );
  }

  // 4. Tapered teardrop endurance bubble canopy + roof intake
  b.tapered(
    {
      zFront: -0.92,
      zBack: 0.94,
      yBottomFront: 0.58,
      yBottomBack: 0.64,
      wBottomFront: 1.06,
      wBottomBack: 1.04,
      yTopFront: 1.02,
      yTopBack: 1.02,
      wTopFront: 0.78,
      wTopBack: 0.72,
      zTopFront: -0.24,
      zTopBack: 0.36,
    },
    m.glass,
  );
  b.tapered(
    {
      zFront: -0.26,
      zBack: 0.44,
      yBottomFront: 1.0,
      yBottomBack: 1.0,
      wBottomFront: 0.76,
      wBottomBack: 0.7,
      yTopFront: 1.08,
      yTopBack: 1.07,
      wTopFront: 0.64,
      wTopBack: 0.56,
    },
    m.secondary,
  );
  // Roof snorkel scoop
  b.tapered(
    {
      zFront: 0.08,
      zBack: 0.78,
      yBottomFront: 1.06,
      yBottomBack: 0.94,
      wBottomFront: 0.24,
      wBottomBack: 0.18,
      yTopFront: 1.18,
      yTopBack: 1.04,
      wTopFront: 0.18,
      wTopBack: 0.12,
    },
    m.primary,
  );
  b.box(0.16, 0.09, 0.06, 0, 1.12, 0.06, m.dark);

  // 5. Swept dorsal LMP shark fin & louvered rear engine deck
  b.profile(
    [
      [0.46, 0.7],
      [2.16, 0.66],
      [2.16, 1.04],
      [1.22, 1.12],
      [0.44, 1.08],
    ],
    0.07,
    m.accent,
  );
  // Louvered dark rear engine cover panel
  b.tapered(
    {
      zFront: 0.72,
      zBack: 2.2,
      yBottomFront: 0.66,
      yBottomBack: 0.64,
      wBottomFront: 1.02,
      wBottomBack: 0.94,
      yTopFront: 0.74,
      yTopBack: 0.68,
      wTopFront: 0.92,
      wTopBack: 0.86,
    },
    m.dark,
  );

  // 6. Wide endurance rear wing + sculpted endplates + dual central exhausts
  b.box(2.04, 0.08, 0.44, 0, 1.06, 2.22, m.secondary, 0.12);
  for (const s of [-1, 1] as const) {
    b.profile(
      [
        [1.82, 0.64],
        [2.38, 0.66],
        [2.44, 1.16],
        [1.94, 1.14],
      ],
      0.06,
      m.primary,
      undefined,
      s * 1.0,
    );
    b.box(0.05, 0.4, 0.24, s * 0.36, 0.86, 2.18, m.dark);
    b.cylinder(0.065, 0.072, 0.24, 6, s * 0.2, 0.34, 2.3, m.chrome, Math.PI / 2);
  }
  b.box(1.8, 0.12, 0.08, 0, 0.54, 2.38, m.brakeLight);

  // 7. Racing number roundels (sunken nose + both sidepod flanks)
  b.decal(0.42, 0.42, 0, 0.51, -1.42, 'hood', m.decal, -0.17);
  b.decal(0.4, 0.4, 0.97, 0.48, -0.1, 'right', m.decal, 0, 0, 0.12);
  b.decal(0.4, 0.4, -0.97, 0.48, -0.1, 'left', m.decal, 0, 0, -0.12);
}

function sculptSupercar(b: CarMeshBatcher, m: CarMaterials): void {
  // 1. Carbon front splitter, aero side skirts & aggressive rear diffuser
  b.tapered(
    {
      zFront: -2.28,
      zBack: 2.22,
      yBottomFront: 0.15,
      yBottomBack: 0.16,
      wBottomFront: 1.96,
      wBottomBack: 2.02,
      yTopFront: 0.23,
      yTopBack: 0.26,
      wTopFront: 2.02,
      wTopBack: 2.06,
    },
    m.dark,
  );

  // 2. Razor-sharp Italian wedge side-profile extrusion with smooth 3D tumblehome taper!
  b.profile(
    [
      [-2.24, 0.23],
      [2.18, 0.25],
      [2.2, 0.78],
      [1.46, 0.84],
      [0.62, 0.78],
      [-0.86, 0.74],
      [-1.78, 0.54],
      [-2.22, 0.36],
    ],
    1.98,
    m.primary,
    (z, y) => {
      const topPinch = y > 0.52 ? 1.0 - (y - 0.52) * 0.28 : 1.0;
      const nosePinch = z < -1.55 ? 1.0 - (-1.55 - z) * 0.16 : 1.0;
      const rearHaunch = z > 0.55 && z < 1.85 ? 1.03 : 1.0;
      return topPinch * nosePinch * rearHaunch;
    },
  );

  // Center supercar racing stripe conforming to sloped hood
  b.tapered(
    {
      zFront: -2.14,
      zBack: -0.84,
      yBottomFront: 0.4,
      yBottomBack: 0.74,
      wBottomFront: 0.26,
      wBottomBack: 0.34,
      yTopFront: 0.42,
      yTopBack: 0.76,
      wTopFront: 0.26,
      wTopBack: 0.34,
    },
    m.accent,
  );

  // 3. Angled raked windshield, sculpted canopy & fastback glass engine deck
  b.tapered(
    {
      zFront: -0.96,
      zBack: 1.38,
      yBottomFront: 0.72,
      yBottomBack: 0.8,
      wBottomFront: 1.54,
      wBottomBack: 1.46,
      yTopFront: 1.12,
      yTopBack: 1.12,
      wTopFront: 1.18,
      wTopBack: 1.14,
      zTopFront: -0.22,
      zTopBack: 0.46,
    },
    m.glass,
  );
  // Contrasting sculpted roof panel + rear deck engine louvers
  b.tapered(
    {
      zFront: -0.24,
      zBack: 0.5,
      yBottomFront: 1.1,
      yBottomBack: 1.1,
      wBottomFront: 1.18,
      wBottomBack: 1.14,
      yTopFront: 1.17,
      yTopBack: 1.16,
      wTopFront: 1.08,
      wTopBack: 1.04,
    },
    m.secondary,
  );
  for (let i = 0; i < 3; i++) {
    const lz = 0.76 + i * 0.26;
    const ly = 1.04 - i * 0.08;
    b.box(1.1 - i * 0.04, 0.04, 0.14, 0, ly, lz, m.dark, -0.32);
  }

  // 4. Side air-intake gills carving into rear haunches + sculpted side mirrors
  for (const s of [-1, 1] as const) {
    b.tapered(
      {
        zFront: 0.16,
        zBack: 0.88,
        yBottomFront: 0.38,
        yBottomBack: 0.42,
        wBottomFront: 0.12,
        wBottomBack: 0.16,
        yTopFront: 0.62,
        yTopBack: 0.68,
        wTopFront: 0.1,
        wTopBack: 0.14,
        xOffset: s * 0.98,
      },
      m.dark,
    );
    // Horizontal gill strake blade
    b.box(0.14, 0.045, 0.66, s * 1.0, 0.52, 0.52, m.accent);
    b.box(0.18, 0.08, 0.11, s * 0.88, 0.84, -0.44, m.secondary);
  }

  // 5. Sculpted twin-pillar GT wing + endplates
  b.box(1.98, 0.07, 0.4, 0, 1.12, 1.98, m.secondary, 0.1);
  for (const s of [-1, 1] as const) {
    b.box(0.06, 0.34, 0.28, s * 0.56, 0.94, 1.94, m.dark, 0.14);
    b.profile(
      [
        [1.76, 1.0],
        [2.22, 1.02],
        [2.24, 1.24],
        [1.82, 1.2],
      ],
      0.05,
      m.accent,
      undefined,
      s * 0.99,
    );
  }

  // 6. Angular wedge headlights, recessed dark rear fascia, LED tail-light bar & quad exhausts
  for (const s of [-1, 1] as const) {
    b.tapered(
      {
        zFront: -2.18,
        zBack: -1.86,
        yBottomFront: 0.42,
        yBottomBack: 0.52,
        wBottomFront: 0.4,
        wBottomBack: 0.44,
        yTopFront: 0.47,
        yTopBack: 0.57,
        wTopFront: 0.36,
        wTopBack: 0.4,
        xOffset: s * 0.62,
      },
      m.headlight,
    );
  }
  b.box(1.86, 0.34, 0.08, 0, 0.56, 2.18, m.dark); // Rear recessed tail panel
  b.box(1.78, 0.1, 0.09, 0, 0.64, 2.21, m.brakeLight); // Sleek LED tail-light bar
  // Quad gleaming metallic exhaust pipes + diffuser fins
  for (const ex of [-0.34, -0.18, 0.18, 0.34]) {
    b.cylinder(0.052, 0.058, 0.22, 6, ex, 0.3, 2.18, m.chrome, Math.PI / 2);
  }
  for (const fx of [-0.62, 0.0, 0.62]) {
    b.box(0.04, 0.18, 0.34, fx, 0.26, 2.08, m.dark);
  }

  // 7. Racing number roundels (sloped hood + doors)
  b.decal(0.44, 0.44, 0, 0.65, -1.34, 'hood', m.decal, -0.23);
  b.decal(0.42, 0.42, 0.99, 0.52, -0.22, 'right', m.decal, 0, 0, 0.14);
  b.decal(0.42, 0.42, -0.99, 0.52, -0.22, 'left', m.decal, 0, 0, -0.14);
}

function sculptTuner(b: CarMeshBatcher, m: CarMaterials): void {
  // 1. Deep front JDM drift splitter, canards & lower aero skirts
  b.tapered(
    {
      zFront: -2.24,
      zBack: 2.16,
      yBottomFront: 0.16,
      yBottomBack: 0.17,
      wBottomFront: 2.02,
      wBottomBack: 2.02,
      yTopFront: 0.24,
      yTopBack: 0.25,
      wTopFront: 2.06,
      wTopBack: 2.04,
    },
    m.dark,
  );

  // 2. Sculpted JDM widebody coupe silhouette (tapered hood + sleek beltline + ducked rear deck)
  b.profile(
    [
      [-2.16, 0.24],
      [2.14, 0.25],
      [2.16, 0.8],
      [1.56, 0.84],
      [-0.86, 0.8],
      [-1.82, 0.66],
      [-2.18, 0.48],
    ],
    1.94,
    m.primary,
    (z, y) => {
      const topTaper = y > 0.56 ? 1.0 - (y - 0.56) * 0.26 : 1.0;
      const frontTaper = z < -1.65 ? 1.0 - (-1.65 - z) * 0.14 : 1.0;
      return topTaper * frontTaper;
    },
  );

  // 3. Flared widebody overfenders (front & rear sculpted blisters!) + hot accent skirt stripe
  for (const s of [-1, 1] as const) {
    // Front widebody blister flare
    b.tapered(
      {
        zFront: -1.82,
        zBack: -0.78,
        yBottomFront: 0.26,
        yBottomBack: 0.26,
        wBottomFront: 0.18,
        wBottomBack: 0.2,
        yTopFront: 0.68,
        yTopBack: 0.74,
        wTopFront: 0.12,
        wTopBack: 0.14,
        xOffset: s * 0.99,
      },
      m.primary,
    );
    // Rear widebody overfender flare
    b.tapered(
      {
        zFront: 0.74,
        zBack: 1.84,
        yBottomFront: 0.26,
        yBottomBack: 0.28,
        wBottomFront: 0.22,
        wBottomBack: 0.2,
        yTopFront: 0.76,
        yTopBack: 0.76,
        wTopFront: 0.14,
        wTopBack: 0.12,
        xOffset: s * 1.0,
      },
      m.primary,
    );
    // Front bumper drift canards & neon/accent rocker trim
    b.box(0.14, 0.04, 0.24, s * 0.98, 0.34, -2.02, m.accent, 0.2);
    b.box(0.05, 0.09, 3.65, s * 0.98, 0.34, -0.02, m.accent);
  }

  // 4. Recessed front intercooler mouth + gleaming metallic core + bright front tow hook!
  b.box(1.12, 0.28, 0.14, 0, 0.38, -2.14, m.dark);
  b.box(0.92, 0.2, 0.1, 0, 0.38, -2.12, m.chrome);
  // Subtle horizontal intercooler core fins
  b.box(0.88, 0.025, 0.12, 0, 0.42, -2.13, m.dark);
  b.box(0.88, 0.025, 0.12, 0, 0.34, -2.13, m.dark);
  // Bright JDM front tow hook ring offset to right side
  b.box(0.11, 0.04, 0.14, 0.62, 0.28, -2.24, m.accent);
  // Carbon hood extraction vent
  b.tapered(
    {
      zFront: -1.56,
      zBack: -1.04,
      yBottomFront: 0.7,
      yBottomBack: 0.78,
      wBottomFront: 0.56,
      wBottomBack: 0.64,
      yTopFront: 0.74,
      yTopBack: 0.82,
      wTopFront: 0.52,
      wTopBack: 0.6,
    },
    m.dark,
  );

  // 5. Sloped windshield & fastback rear glass coupe greenhouse
  b.tapered(
    {
      zFront: -0.92,
      zBack: 1.38,
      yBottomFront: 0.78,
      yBottomBack: 0.82,
      wBottomFront: 1.56,
      wBottomBack: 1.5,
      yTopFront: 1.24,
      yTopBack: 1.24,
      wTopFront: 1.24,
      wTopBack: 1.18,
      zTopFront: -0.24,
      zTopBack: 0.54,
    },
    m.glass,
  );
  b.tapered(
    {
      zFront: -0.26,
      zBack: 0.56,
      yBottomFront: 1.22,
      yBottomBack: 1.22,
      wBottomFront: 1.24,
      wBottomBack: 1.18,
      yTopFront: 1.3,
      yTopBack: 1.29,
      wTopFront: 1.14,
      wTopBack: 1.08,
    },
    m.secondary,
  );

  // 6. Tall carbon GT drift wing + swan-neck uprights & hot endplates
  b.box(1.94, 0.07, 0.36, 0, 1.24, 1.92, m.dark, 0.09);
  for (const s of [-1, 1] as const) {
    b.box(0.06, 0.44, 0.24, s * 0.66, 1.02, 1.9, m.dark, 0.12);
    b.profile(
      [
        [1.7, 1.12],
        [2.16, 1.14],
        [2.18, 1.38],
        [1.76, 1.34],
      ],
      0.05,
      m.accent,
      undefined,
      s * 0.97,
    );
  }

  // 7. Dual angled titanium exhaust cannons + aggressive rear diffuser
  b.box(1.56, 0.18, 0.24, 0, 0.26, 2.08, m.dark);
  for (const s of [-1, 1] as const) {
    b.cylinder(
      0.075,
      0.082,
      0.34,
      6,
      s * 0.54,
      0.3,
      2.12,
      m.titanium,
      Math.PI / 2 - 0.16,
      s * 0.14,
    );
  }

  // 8. Sharp angular JDM headlights & recessed twin tail lamps
  for (const s of [-1, 1] as const) {
    b.box(0.46, 0.14, 0.09, s * 0.64, 0.62, -2.14, m.headlight, 0, s * -0.14);
    b.box(0.58, 0.18, 0.09, s * 0.58, 0.66, 2.15, m.brakeLight);
  }

  // 9. Crisp JDM drift number plates (hood + both doors)
  b.decal(0.44, 0.44, 0, 0.77, -1.26, 'hood', m.decal, -0.14);
  b.decal(0.44, 0.44, 0.99, 0.56, 0.06, 'right', m.decal, 0, 0, 0.1);
  b.decal(0.44, 0.44, -0.99, 0.56, 0.06, 'left', m.decal, 0, 0, -0.1);
}

function sculptMuscle(b: CarMeshBatcher, m: CarMaterials): void {
  // 1. Aggressive lower chin spoiler & dark under-sill rocker
  b.tapered(
    {
      zFront: -2.3,
      zBack: 2.26,
      yBottomFront: 0.18,
      yBottomBack: 0.2,
      wBottomFront: 1.94,
      wBottomBack: 1.98,
      yTopFront: 0.28,
      yTopBack: 0.3,
      wTopFront: 1.98,
      wTopBack: 2.0,
    },
    m.dark,
  );

  // 2. Sculpted classic fastback pony body with muscular rear haunch kick-up!
  b.profile(
    [
      [-2.28, 0.28],
      [2.24, 0.3],
      [2.26, 0.84],
      [1.36, 0.92],
      [0.42, 0.84],
      [-0.86, 0.84],
      [-2.2, 0.74],
      [-2.28, 0.46],
    ],
    1.98,
    m.primary,
    (z, y) => {
      const tumble = y > 0.62 ? 1.0 - (y - 0.62) * 0.22 : 1.0;
      const cokeBottle = z > -0.35 && z < 0.65 ? 0.96 : 1.02;
      return tumble * cokeBottle;
    },
  );

  // Bold twin white full-length racing stripes (hood + trunk!)
  for (const sx of [-0.24, 0.24]) {
    b.tapered(
      {
        zFront: -2.18,
        zBack: -0.84,
        yBottomFront: 0.74,
        yBottomBack: 0.84,
        wBottomFront: 0.24,
        wBottomBack: 0.24,
        yTopFront: 0.76,
        yTopBack: 0.86,
        wTopFront: 0.24,
        wTopBack: 0.24,
        xOffset: sx,
      },
      m.secondary,
    );
    b.box(0.24, 0.03, 0.86, sx, 0.88, 1.8, m.secondary, -0.08);
  }

  // 3. Exposed gleaming chrome V8 supercharger blower + crimson triple butterfly scoop!
  b.tapered(
    {
      zFront: -1.48,
      zBack: -0.86,
      yBottomFront: 0.78,
      yBottomBack: 0.82,
      wBottomFront: 0.5,
      wBottomBack: 0.54,
      yTopFront: 1.02,
      yTopBack: 1.02,
      wTopFront: 0.46,
      wTopBack: 0.48,
    },
    m.chrome,
  );
  // Chrome bug-catcher intake hat
  b.tapered(
    {
      zFront: -1.62,
      zBack: -0.96,
      yBottomFront: 1.02,
      yBottomBack: 1.02,
      wBottomFront: 0.52,
      wBottomBack: 0.42,
      yTopFront: 1.18,
      yTopBack: 1.14,
      wTopFront: 0.48,
      wTopBack: 0.36,
    },
    m.chrome,
  );
  // Recessed dark intake throat + 3 glowing crimson butterfly valves!
  b.box(0.46, 0.13, 0.06, 0, 1.1, -1.62, m.dark);
  for (const bx of [-0.14, 0.0, 0.14]) {
    b.box(0.1, 0.1, 0.07, bx, 1.1, -1.64, m.accent);
  }

  // 4. Sculpted sloped fastback greenhouse + iconic stepped rear window louvers!
  b.tapered(
    {
      zFront: -0.86,
      zBack: 1.66,
      yBottomFront: 0.82,
      yBottomBack: 0.88,
      wBottomFront: 1.56,
      wBottomBack: 1.52,
      yTopFront: 1.28,
      yTopBack: 1.28,
      wTopFront: 1.28,
      wTopBack: 1.22,
      zTopFront: -0.22,
      zTopBack: 0.56,
    },
    m.glass,
  );
  b.tapered(
    {
      zFront: -0.24,
      zBack: 0.58,
      yBottomFront: 1.26,
      yBottomBack: 1.26,
      wBottomFront: 1.28,
      wBottomBack: 1.22,
      yTopFront: 1.33,
      yTopBack: 1.32,
      wTopFront: 1.2,
      wTopBack: 1.14,
    },
    m.primary,
  );
  for (const sx of [-0.24, 0.24]) {
    b.box(0.24, 0.03, 0.82, sx, 1.335, 0.16, m.secondary);
  }
  // 4 crisp stepped dark fastback rear window louvers!
  for (let i = 0; i < 4; i++) {
    const lz = 0.74 + i * 0.24;
    const ly = 1.22 - i * 0.095;
    b.box(1.18 + i * 0.04, 0.045, 0.16, 0, ly, lz, m.dark, -0.34);
  }

  // 5. Recessed dark front grille with quad glowing headlights
  b.box(1.78, 0.28, 0.1, 0, 0.58, -2.26, m.dark);
  for (const hx of [-0.72, -0.46, 0.46, 0.72]) {
    b.box(0.18, 0.18, 0.09, hx, 0.58, -2.29, m.headlight);
  }
  // Chrome front & rear muscle bumper blades
  b.box(1.94, 0.09, 0.12, 0, 0.36, -2.3, m.chrome);
  b.box(1.94, 0.09, 0.12, 0, 0.38, 2.28, m.chrome);

  // 6. Sculpted rear ducktail lip, tri-bar muscle tail lamps & dual chrome exhausts!
  b.tapered(
    {
      zFront: 2.04,
      zBack: 2.3,
      yBottomFront: 0.84,
      yBottomBack: 0.84,
      wBottomFront: 1.88,
      wBottomBack: 1.86,
      yTopFront: 0.88,
      yTopBack: 1.0,
      wTopFront: 1.86,
      wTopBack: 1.82,
    },
    m.dark,
  );
  b.box(1.8, 0.24, 0.08, 0, 0.62, 2.24, m.dark);
  for (const tx of [-0.72, -0.54, -0.36, 0.36, 0.54, 0.72]) {
    b.box(0.11, 0.18, 0.09, tx, 0.62, 2.27, m.brakeLight);
  }
  for (const s of [-1, 1] as const) {
    b.cylinder(0.068, 0.072, 0.3, 6, s * 0.52, 0.28, 2.22, m.chrome, Math.PI / 2);
  }

  // 7. Classic racing number roundels on doors
  b.decal(0.46, 0.46, 1.0, 0.58, 0.12, 'right', m.decal, 0, 0, 0.06);
  b.decal(0.46, 0.46, -1.0, 0.58, 0.12, 'left', m.decal, 0, 0, -0.06);
}

function sculptStockcar(b: CarMeshBatcher, m: CarMaterials): void {
  // 1. Low-drag NASCAR front valence air dam & secondary lower livery skirt
  b.tapered(
    {
      zFront: -2.28,
      zBack: 2.24,
      yBottomFront: 0.15,
      yBottomBack: 0.18,
      wBottomFront: 1.96,
      wBottomBack: 1.98,
      yTopFront: 0.34,
      yTopBack: 0.36,
      wTopFront: 1.98,
      wTopBack: 2.0,
    },
    m.secondary,
  );

  // 2. Smooth sculpted superspeedway stock-car wedge body (Daytona USA Hornet vibes!)
  b.profile(
    [
      [-2.26, 0.3],
      [2.24, 0.32],
      [2.24, 0.84],
      [1.3, 0.86],
      [-0.86, 0.84],
      [-1.92, 0.66],
      [-2.26, 0.44],
    ],
    1.98,
    m.primary,
    (z, y) => {
      const topPinch = y > 0.58 ? 1.0 - (y - 0.58) * 0.24 : 1.0;
      const noseRound = z < -1.7 ? 1.0 - (-1.7 - z) * 0.18 : 1.0;
      return topPinch * noseRound;
    },
  );

  // Bold NASCAR side racing stripe & dark nose grille air-duct decal
  for (const s of [-1, 1] as const) {
    b.box(0.05, 0.14, 3.82, s * 0.99, 0.44, 0.0, m.accent);
    // Side NASCAR boom-tube exhaust ports emerging under both rocker panels!
    b.cylinder(0.055, 0.055, 0.28, 6, s * 0.96, 0.22, 0.36, m.titanium, 0, s * 0.45, Math.PI / 2);
  }
  b.box(1.1, 0.13, 0.08, 0, 0.28, -2.26, m.dark);

  // 3. Heavily raked aero stock-car greenhouse + bold roof + driver window net!
  b.tapered(
    {
      zFront: -0.96,
      zBack: 1.56,
      yBottomFront: 0.82,
      yBottomBack: 0.84,
      wBottomFront: 1.6,
      wBottomBack: 1.56,
      yTopFront: 1.28,
      yTopBack: 1.28,
      wTopFront: 1.32,
      wTopBack: 1.28,
      zTopFront: -0.2,
      zTopBack: 0.64,
    },
    m.glass,
  );
  b.tapered(
    {
      zFront: -0.22,
      zBack: 0.66,
      yBottomFront: 1.26,
      yBottomBack: 1.26,
      wBottomFront: 1.32,
      wBottomBack: 1.28,
      yTopFront: 1.34,
      yTopBack: 1.33,
      wTopFront: 1.24,
      wTopBack: 1.2,
    },
    m.secondary,
  );
  // Driver-side safety window net mesh bars (-X window!)
  for (let i = 0; i < 3; i++) {
    const wy = 0.94 + i * 0.11;
    const wx = -0.75 + i * 0.04;
    b.box(0.03, 0.025, 0.66, wx, wy, 0.06, m.dark);
  }
  for (const wz of [-0.12, 0.1, 0.3]) {
    b.strut(-0.76, 0.88, wz, -0.66, 1.24, wz, 0.015, m.dark, 4);
  }

  // 4. Steep contoured NASCAR superspeedway ducktail spoiler blade + brace struts!
  b.box(1.88, 0.3, 0.07, 0, 0.96, 2.2, m.secondary, -0.44);
  for (const sx of [-0.66, 0.0, 0.66]) {
    b.box(0.04, 0.22, 0.22, sx, 0.9, 2.1, m.dark);
  }

  // 5. Flush racing headlight & tail-light graphic clusters
  for (const s of [-1, 1] as const) {
    b.tapered(
      {
        zFront: -2.2,
        zBack: -1.96,
        yBottomFront: 0.44,
        yBottomBack: 0.56,
        wBottomFront: 0.42,
        wBottomBack: 0.44,
        yTopFront: 0.5,
        yTopBack: 0.6,
        wTopFront: 0.38,
        wTopBack: 0.4,
        xOffset: s * 0.62,
      },
      m.headlight,
    );
    b.box(0.58, 0.16, 0.08, s * 0.58, 0.64, 2.24, m.brakeLight);
  }

  // 6. Bold Daytona-style NASCAR racing numbers on HOOD, ROOF, AND BOTH DOORS!
  b.decal(0.66, 0.66, 0, 0.77, -1.42, 'hood', m.decal, -0.17);
  b.decal(0.62, 0.62, 0, 1.355, 0.22, 'roof', m.decal);
  b.decal(0.54, 0.54, 1.01, 0.6, 0.06, 'right', m.decal, 0, 0, 0.08);
  b.decal(0.54, 0.54, -1.01, 0.6, 0.06, 'left', m.decal, 0, 0, -0.08);
}

function sculptRally(b: CarMeshBatcher, m: CarMaterials): void {
  // 1. Protective front rally skid lip & lower rockers
  b.tapered(
    {
      zFront: -2.02,
      zBack: 1.98,
      yBottomFront: 0.2,
      yBottomBack: 0.22,
      wBottomFront: 1.88,
      wBottomBack: 1.9,
      yTopFront: 0.32,
      yTopBack: 0.32,
      wTopFront: 1.92,
      wTopBack: 1.94,
    },
    m.dark,
  );

  // 2. Compact iconic Group-B hatchback wedge silhouette (Lancia Delta Integrale vibes!)
  b.profile(
    [
      [-1.98, 0.3],
      [1.96, 0.3],
      [1.98, 0.86],
      [-0.78, 0.86],
      [-1.78, 0.74],
      [-2.0, 0.56],
    ],
    1.9,
    m.primary,
    (_z, y) => (y > 0.62 ? 1.0 - (y - 0.62) * 0.22 : 1.0),
  );

  // 3. Blistered Group-B box-flare widebody wheel arches + rally livery stripes + bright mudflaps!
  for (const s of [-1, 1] as const) {
    // Blistered front box flare
    b.tapered(
      {
        zFront: -1.68,
        zBack: -0.74,
        yBottomFront: 0.3,
        yBottomBack: 0.3,
        wBottomFront: 0.22,
        wBottomBack: 0.24,
        yTopFront: 0.72,
        yTopBack: 0.78,
        wTopFront: 0.14,
        wTopBack: 0.16,
        xOffset: s * 0.99,
      },
      m.primary,
    );
    // Blistered rear box flare with dark brake-cooling duct
    b.tapered(
      {
        zFront: 0.68,
        zBack: 1.66,
        yBottomFront: 0.3,
        yBottomBack: 0.32,
        wBottomFront: 0.24,
        wBottomBack: 0.22,
        yTopFront: 0.8,
        yTopBack: 0.8,
        wTopFront: 0.16,
        wTopBack: 0.14,
        xOffset: s * 1.0,
      },
      m.primary,
    );
    b.box(0.16, 0.16, 0.08, s * 1.0, 0.48, 0.68, m.dark);
    // Iconic Martini-style bold side rally livery stripes
    b.box(0.05, 0.13, 3.68, s * 0.96, 0.58, -0.02, m.secondary);
    b.box(0.05, 0.07, 3.68, s * 0.97, 0.47, -0.02, m.accent);
    // Bright flexible rally mudflaps behind all 4 wheel wells!
    b.box(0.36, 0.24, 0.045, s * 0.92, 0.24, -0.76, m.accent, 0.12);
    b.box(0.38, 0.26, 0.045, s * 0.94, 0.24, 1.68, m.accent, 0.14);
  }

  // 4. Angled hatchback windshield & crisp sloped C-pillar greenhouse + roof intake scoop
  b.tapered(
    {
      zFront: -0.82,
      zBack: 1.84,
      yBottomFront: 0.84,
      yBottomBack: 0.86,
      wBottomFront: 1.56,
      wBottomBack: 1.54,
      yTopFront: 1.38,
      yTopBack: 1.38,
      wTopFront: 1.34,
      wTopBack: 1.32,
      zTopFront: -0.22,
      zTopBack: 1.34,
    },
    m.glass,
  );
  b.tapered(
    {
      zFront: -0.24,
      zBack: 1.36,
      yBottomFront: 1.36,
      yBottomBack: 1.36,
      wBottomFront: 1.34,
      wBottomBack: 1.32,
      yTopFront: 1.44,
      yTopBack: 1.43,
      wTopFront: 1.28,
      wTopBack: 1.26,
    },
    m.primary,
  );
  // Roof rally ventilation scoop
  b.tapered(
    {
      zFront: -0.1,
      zBack: 0.44,
      yBottomFront: 1.43,
      yBottomBack: 1.43,
      wBottomFront: 0.36,
      wBottomBack: 0.28,
      yTopFront: 1.56,
      yTopBack: 1.49,
      wTopFront: 0.32,
      wTopBack: 0.22,
    },
    m.secondary,
  );
  b.box(0.28, 0.08, 0.06, 0, 1.49, -0.12, m.dark);

  // 5. Quad glowing rally fog-light pod mounted on nose + recessed bumper grille & headlights
  b.tapered(
    {
      zFront: -2.14,
      zBack: -1.82,
      yBottomFront: 0.62,
      yBottomBack: 0.72,
      wBottomFront: 1.18,
      wBottomBack: 1.1,
      yTopFront: 0.82,
      yTopBack: 0.84,
      wTopFront: 1.12,
      wTopBack: 1.0,
    },
    m.dark,
  );
  for (const fx of [-0.42, -0.14, 0.14, 0.42]) {
    b.cylinder(0.11, 0.11, 0.08, 6, fx, 0.72, -2.14, m.headlight, Math.PI / 2, 0, 0, false);
  }
  for (const s of [-1, 1] as const) {
    b.box(0.32, 0.14, 0.08, s * 0.7, 0.62, -1.99, m.headlight);
  }

  // 6. Angled upper WRC bi-plane rear wing + twin rally exhausts + classic tail lamps
  b.box(1.56, 0.08, 0.38, 0, 1.5, 1.62, m.accent, 0.24);
  b.box(1.52, 0.06, 0.24, 0, 1.32, 1.72, m.secondary, 0.16);
  for (const s of [-1, 1] as const) {
    b.profile(
      [
        [1.36, 1.24],
        [1.86, 1.24],
        [1.9, 1.6],
        [1.42, 1.56],
      ],
      0.06,
      m.secondary,
      undefined,
      s * 0.78,
    );
    b.cylinder(0.062, 0.068, 0.26, 6, s * 0.44, 0.29, 1.94, m.chrome, Math.PI / 2);
    b.box(0.48, 0.22, 0.08, s * 0.64, 0.7, 1.97, m.brakeLight);
  }

  // 7. Crisp WRC rally number plates (hood + both doors)
  b.decal(0.48, 0.48, 0, 0.83, -1.26, 'hood', m.decal, -0.12);
  b.decal(0.46, 0.46, 0.98, 0.64, 0.08, 'right', m.decal, 0, 0, 0.08);
  b.decal(0.46, 0.46, -0.98, 0.64, 0.08, 'left', m.decal, 0, 0, -0.08);
}

function sculptRaidtruck(b: CarMeshBatcher, m: CarMaterials): void {
  // 1. High-clearance desert chassis rails + visible long-travel coilover suspension struts!
  b.tapered(
    {
      zFront: -2.06,
      zBack: 2.08,
      yBottomFront: 0.48,
      yBottomBack: 0.5,
      wBottomFront: 1.28,
      wBottomBack: 1.32,
      yTopFront: 0.72,
      yTopBack: 0.74,
      wTopFront: 1.56,
      wTopBack: 1.62,
    },
    m.dark,
  );
  // Long-travel Baja coilover springs & suspension arms (bright accent shock towers!)
  for (const s of [-1, 1] as const) {
    b.strut(s * 0.58, 0.92, -1.36, s * 0.88, 0.5, -1.36, 0.042, m.accent, 5);
    b.strut(s * 0.56, 0.56, -1.36, s * 0.88, 0.46, -1.36, 0.036, m.titanium, 4);
    b.strut(s * 0.6, 0.96, 1.32, s * 0.9, 0.51, 1.32, 0.044, m.accent, 5);
    b.strut(s * 0.58, 0.56, 1.32, s * 0.9, 0.47, 1.32, 0.036, m.titanium, 4);
  }

  // 2. Angled heavy-duty metallic front skid plate + tubular bullbar bumper!
  b.tapered(
    {
      zFront: -2.28,
      zBack: -1.78,
      yBottomFront: 0.72,
      yBottomBack: 0.42,
      wBottomFront: 1.54,
      wBottomBack: 1.28,
      yTopFront: 0.8,
      yTopBack: 0.5,
      wTopFront: 1.56,
      wTopBack: 1.3,
    },
    m.chrome,
  );
  // Tubular steel bullbar frame
  b.strut(-0.76, 0.8, -2.24, 0.76, 0.8, -2.24, 0.042, m.dark, 5);
  b.strut(-0.62, 1.06, -2.26, 0.62, 1.06, -2.26, 0.038, m.dark, 5);
  b.strut(-0.76, 0.8, -2.24, -0.62, 1.06, -2.26, 0.038, m.dark, 5);
  b.strut(0.76, 0.8, -2.24, 0.62, 1.06, -2.26, 0.038, m.dark, 5);

  // 3. Sculpted Dakar trophy truck front body & flared desert fenders + side bed panels
  b.tapered(
    {
      zFront: -2.14,
      zBack: 0.52,
      yBottomFront: 0.76,
      yBottomBack: 0.7,
      wBottomFront: 1.88,
      wBottomBack: 1.98,
      yTopFront: 1.12,
      yTopBack: 1.26,
      wTopFront: 1.72,
      wTopBack: 1.82,
    },
    m.primary,
  );
  // Sculpted open-bed trophy truck rear flanks leaving bed open for spare tire & rollcage!
  for (const s of [-1, 1] as const) {
    b.profile(
      [
        [0.44, 0.72],
        [2.16, 0.78],
        [2.18, 1.22],
        [1.36, 1.3],
        [0.44, 1.26],
      ],
      0.34,
      m.primary,
      undefined,
      s * 0.84,
    );
    // Desert racing graphic accent stripe
    b.box(0.06, 0.14, 3.85, s * 1.01, 0.96, 0.02, m.accent);
  }

  // 4. Swept trophy truck cab + roof LED floodlight bar!
  b.tapered(
    {
      zFront: -0.96,
      zBack: 0.56,
      yBottomFront: 1.22,
      yBottomBack: 1.24,
      wBottomFront: 1.66,
      wBottomBack: 1.68,
      yTopFront: 1.76,
      yTopBack: 1.78,
      wTopFront: 1.44,
      wTopBack: 1.46,
      zTopFront: -0.44,
      zTopBack: 0.46,
    },
    m.glass,
  );
  b.tapered(
    {
      zFront: -0.48,
      zBack: 0.48,
      yBottomFront: 1.75,
      yBottomBack: 1.76,
      wBottomFront: 1.44,
      wBottomBack: 1.46,
      yTopFront: 1.84,
      yTopBack: 1.84,
      wTopFront: 1.38,
      wTopBack: 1.4,
    },
    m.secondary,
  );
  // Roof LED lightbar housing + glowing LED strip
  b.box(1.32, 0.11, 0.14, 0, 1.9, -0.48, m.dark);
  b.box(1.22, 0.08, 0.08, 0, 1.9, -0.54, m.headlight);

  // 5. Exposed tubular rear roll-cage + spare off-road tire mounted cleanly in rear bed!
  for (const s of [-1, 1] as const) {
    b.strut(s * 0.64, 1.76, 0.44, s * 0.72, 1.24, 2.04, 0.042, m.chrome, 5);
    b.strut(s * 0.64, 1.26, 0.54, s * 0.72, 1.48, 1.24, 0.036, m.chrome, 5);
  }
  b.strut(-0.68, 1.5, 1.24, 0.68, 1.5, 1.24, 0.038, m.chrome, 5);
  b.strut(-0.72, 1.24, 2.04, 0.72, 1.24, 2.04, 0.038, m.chrome, 5);
  // Cleanly angled spare tire + metallic hub nestled inside the rear roll-cage bed!
  b.cylinder(0.46, 0.46, 0.36, 10, 0, 1.14, 1.36, m.tire, -0.52, 0, 0, false);
  b.cylinder(0.24, 0.24, 0.39, 6, 0, 1.14, 1.36, m.chrome, -0.52, 0, 0, false);

  // 6. Headlights, vertical off-road brake lamps & high-mount dual exhausts
  for (const s of [-1, 1] as const) {
    b.box(0.42, 0.2, 0.08, s * 0.66, 0.98, -2.14, m.headlight);
    b.box(0.26, 0.34, 0.09, s * 0.84, 1.0, 2.18, m.brakeLight);
    b.cylinder(0.07, 0.076, 0.34, 6, s * 0.48, 0.54, 2.08, m.chrome, Math.PI / 2);
  }

  // 7. Bold Dakar Raid number plates (hood + both doors)
  b.decal(0.54, 0.54, 0, 1.2, -1.48, 'hood', m.decal, -0.1);
  b.decal(0.48, 0.48, 1.0, 1.02, -0.12, 'right', m.decal, 0, 0, 0.06);
  b.decal(0.48, 0.48, -1.0, 1.02, -0.12, 'left', m.decal, 0, 0, -0.06);
}

function sculptHyperev(b: CarMeshBatcher, m: CarMaterials): void {
  const neonA = m.neonPrimary ?? m.primary;
  const neonB = m.neonAccent ?? m.accent;

  // 1. Razor-thin carbon ground-effect underfloor + futuristic multi-fin venturi diffuser
  b.tapered(
    {
      zFront: -2.32,
      zBack: 2.26,
      yBottomFront: 0.14,
      yBottomBack: 0.14,
      wBottomFront: 2.0,
      wBottomBack: 2.06,
      yTopFront: 0.21,
      yTopBack: 0.23,
      wTopFront: 2.06,
      wTopBack: 2.1,
    },
    m.dark,
  );
  for (const fx of [-0.62, -0.24, 0.24, 0.62]) {
    b.box(0.04, 0.24, 0.52, fx, 0.24, 2.02, m.dark, 0.18);
  }

  // 2. Sculpted grille-less wedge nose + central hyper-EV fuselage (leaving hollowed flank aero tunnels!)
  b.tapered(
    {
      zFront: -2.28,
      zBack: -0.78,
      yBottomFront: 0.21,
      yBottomBack: 0.21,
      wBottomFront: 1.64,
      wBottomBack: 1.94,
      yTopFront: 0.4,
      yTopBack: 0.72,
      wTopFront: 1.38,
      wTopBack: 1.72,
    },
    m.primary,
  );
  // Pinched central carbon monocoque spine creating real hollowed side venturi tunnels!
  b.tapered(
    {
      zFront: -0.78,
      zBack: 2.18,
      yBottomFront: 0.21,
      yBottomBack: 0.26,
      wBottomFront: 1.36,
      wBottomBack: 1.48,
      yTopFront: 0.72,
      yTopBack: 0.76,
      wTopFront: 1.3,
      wTopBack: 1.38,
    },
    m.secondary,
  );

  // 3. Sculpted outer aero tunnel pods + flying buttress arches bridging roof to rear fenders!
  for (const s of [-1, 1] as const) {
    // Swept rear fender haunch pod
    b.profile(
      [
        [0.42, 0.24],
        [2.22, 0.28],
        [2.24, 0.8],
        [1.46, 0.86],
        [0.86, 0.76],
        [0.42, 0.44],
      ],
      0.44,
      m.primary,
      (_z, y) => (y > 0.68 ? 0.86 : 1.0),
      s * 0.82,
    );
    // Flying aero buttress bridging canopy roof down onto the rear haunch (real open tunnel underneath!)
    b.tapered(
      {
        zFront: 0.16,
        zBack: 1.62,
        yBottomFront: 0.96,
        yBottomBack: 0.78,
        wBottomFront: 0.16,
        wBottomBack: 0.22,
        yTopFront: 1.08,
        yTopBack: 0.88,
        wTopFront: 0.12,
        wTopBack: 0.16,
        xBottomFront: s * 0.56,
        xBottomBack: s * 0.84,
        xTopFront: s * 0.54,
        xTopBack: s * 0.82,
      },
      m.primary,
    );
    // Glowing neon aero accent rails along lower skirts & flying buttresses (pops under Kawase bloom!)
    b.box(0.055, 0.055, 3.45, s * 1.02, 0.25, 0.02, neonA);
    b.strut(s * 0.55, 1.09, 0.2, s * 0.83, 0.89, 1.62, 0.026, neonB, 4);
  }

  // 4. Jet-fighter wrap-around tinted visor canopy
  b.tapered(
    {
      zFront: -1.04,
      zBack: 1.18,
      yBottomFront: 0.66,
      yBottomBack: 0.74,
      wBottomFront: 1.32,
      wBottomBack: 1.2,
      yTopFront: 1.1,
      yTopBack: 1.09,
      wTopFront: 1.0,
      wTopBack: 0.86,
      zTopFront: -0.24,
      zTopBack: 0.44,
    },
    m.glass,
  );
  b.tapered(
    {
      zFront: -0.24,
      zBack: 0.48,
      yBottomFront: 1.08,
      yBottomBack: 1.08,
      wBottomFront: 0.96,
      wBottomBack: 0.84,
      yTopFront: 1.14,
      yTopBack: 1.13,
      wTopFront: 0.84,
      wTopBack: 0.72,
    },
    m.secondary,
  );
  // Central glowing dorsal energy spine
  b.box(0.06, 0.05, 1.48, 0, 0.82, 1.38, neonA, -0.06);

  // 5. Aggressive twin-blade active rear wing + glowing magenta wing tips!
  for (const s of [-1, 1] as const) {
    b.box(0.88, 0.065, 0.4, s * 0.56, 1.06, 2.02, m.primary, 0.14, s * -0.05);
    b.box(0.88, 0.035, 0.06, s * 0.56, 1.1, 2.22, neonB);
    b.box(0.06, 0.3, 0.24, s * 0.48, 0.9, 1.98, m.dark, 0.16);
    b.box(0.05, 0.24, 0.44, s * 1.01, 1.08, 2.02, m.secondary);
  }

  // 6. Full-width razor LED front visor & futuristic glowing rear plasma tail bar
  b.box(1.76, 0.08, 0.09, 0, 0.46, -2.26, m.headlight);
  b.box(1.56, 0.04, 0.08, 0, 0.38, -2.28, neonA);
  b.box(1.9, 0.1, 0.09, 0, 0.62, 2.24, m.brakeLight);
  b.box(1.1, 0.05, 0.09, 0, 0.44, 2.24, neonB);

  // 7. Crisp futuristic number plates (sloped nose + rear fender flanks)
  b.decal(0.42, 0.42, 0, 0.6, -1.42, 'hood', m.decal, -0.21);
  b.decal(0.38, 0.38, 1.04, 0.54, 1.12, 'right', m.decal, 0, 0, 0.08);
  b.decal(0.38, 0.38, -1.04, 0.54, 1.12, 'left', m.decal, 0, 0, -0.08);
}

function sculptCanam(b: CarMeshBatcher, m: CarMaterials): void {
  // 1. Low wide ground-effect splitter & flat undertray
  b.tapered(
    {
      zFront: -2.24,
      zBack: 2.18,
      yBottomFront: 0.15,
      yBottomBack: 0.16,
      wBottomFront: 2.06,
      wBottomBack: 2.14,
      yTopFront: 0.22,
      yTopBack: 0.24,
      wTopFront: 2.1,
      wTopBack: 2.16,
    },
    m.dark,
  );

  // 2. Ultra-wide open-cockpit wedge Can-Am spyder hull + raised wheel pontoons!
  b.tapered(
    {
      zFront: -2.2,
      zBack: 2.14,
      yBottomFront: 0.22,
      yBottomBack: 0.24,
      wBottomFront: 1.98,
      wBottomBack: 2.08,
      yTopFront: 0.4,
      yTopBack: 0.66,
      wTopFront: 1.84,
      wTopBack: 1.96,
    },
    m.primary,
  );
  // Sculpted raised front & rear wheel arch pontoons flanking the open cockpit
  for (const s of [-1, 1] as const) {
    b.profile(
      [
        [-2.18, 0.22],
        [-0.52, 0.22],
        [-0.52, 0.66],
        [-1.12, 0.74],
        [-1.68, 0.72],
        [-2.18, 0.42],
      ],
      0.56,
      m.primary,
      (_z, y) => (y > 0.6 ? 0.88 : 1.0),
      s * 0.78,
    );
    b.profile(
      [
        [0.48, 0.24],
        [2.14, 0.26],
        [2.16, 0.76],
        [1.46, 0.82],
        [0.86, 0.78],
        [0.48, 0.64],
      ],
      0.58,
      m.primary,
      (_z, y) => (y > 0.66 ? 0.86 : 1.0),
      s * 0.78,
    );
    // Bold racing stripe trim
    b.box(0.05, 0.12, 3.85, s * 1.06, 0.38, -0.02, m.secondary);
  }
  // Recessed central nose radiator exhaust vent
  b.box(0.76, 0.08, 0.56, 0, 0.52, -1.52, m.dark, 0.16);

  // 3. Open cockpit tub, low wrap-around windscreen, driver helmet & gleaming chrome rollbar hoop!
  b.box(1.16, 0.12, 1.06, 0, 0.6, -0.14, m.dark);
  b.tapered(
    {
      zFront: -0.74,
      zBack: -0.52,
      yBottomFront: 0.6,
      yBottomBack: 0.6,
      wBottomFront: 1.18,
      wBottomBack: 1.16,
      yTopFront: 0.76,
      yTopBack: 0.84,
      wTopFront: 1.04,
      wTopBack: 1.02,
      zTopFront: -0.56,
    },
    m.glass,
  );
  // Offset driver helmet + dark visor
  b.icosahedron(0.2, 0.22, 0.86, -0.14, m.secondary);
  b.box(0.24, 0.08, 0.1, 0.22, 0.88, -0.3, m.glass);
  // Sculpted tubular chrome rollbar hoop + rear diagonal brace behind helmet!
  b.strut(-0.08, 0.64, 0.34, -0.04, 1.1, 0.34, 0.036, m.chrome, 5);
  b.strut(0.52, 0.64, 0.34, 0.48, 1.1, 0.34, 0.036, m.chrome, 5);
  b.strut(-0.04, 1.1, 0.34, 0.48, 1.1, 0.34, 0.036, m.chrome, 5);
  b.strut(0.22, 1.08, 0.34, 0.22, 0.68, 0.88, 0.032, m.chrome, 5);

  // 4. EIGHT gleaming chrome velocity-stack V8 intake trumpets behind cockpit!
  b.box(0.76, 0.1, 1.1, 0, 0.66, 1.06, m.dark);
  for (const sx of [-0.21, 0.21]) {
    for (const sz of [0.64, 0.9, 1.16, 1.42]) {
      b.cylinder(0.068, 0.048, 0.3, 6, sx, 0.82, sz, m.chrome, 0, 0, sx * -0.25);
    }
  }

  // 5. Iconic huge twin-pillar high-mounted Can-Am skyscraper rear wing!
  b.box(2.16, 0.09, 0.54, 0, 1.52, 1.84, m.primary, 0.15);
  for (const s of [-1, 1] as const) {
    // Tall gleaming airfoil struts
    b.box(0.065, 0.94, 0.3, s * 0.62, 1.04, 1.8, m.chrome, 0.08);
    // Big sculpted Can-Am endplates
    b.profile(
      [
        [1.5, 1.34],
        [2.16, 1.38],
        [2.18, 1.72],
        [1.56, 1.68],
      ],
      0.06,
      m.secondary,
      undefined,
      s * 1.08,
    );
    // Low flush nose lamps + quad big-block exhausts
    b.box(0.32, 0.11, 0.08, s * 0.72, 0.44, -2.16, m.headlight);
    b.cylinder(0.058, 0.064, 0.26, 6, s * 0.38, 0.36, 2.12, m.chrome, Math.PI / 2);
    b.cylinder(0.058, 0.064, 0.26, 6, s * 0.24, 0.36, 2.12, m.chrome, Math.PI / 2);
  }
  b.box(1.86, 0.13, 0.09, 0, 0.52, 2.15, m.brakeLight);

  // 6. Vintage Can-Am racing number roundels (sloped nose + wide pontoons)
  b.decal(0.46, 0.46, 0, 0.49, -1.9, 'hood', m.decal, -0.18);
  b.decal(0.44, 0.44, 1.07, 0.5, 0.04, 'right', m.decal, 0, 0, 0.06);
  b.decal(0.44, 0.44, -1.07, 0.5, 0.04, 'left', m.decal, 0, 0, -0.06);
}

function sculptKei(b: CarMeshBatcher, m: CarMaterials): void {
  // 1. Sporty mini chin splitter & dark lower diffuser skirt
  b.tapered(
    {
      zFront: -1.66,
      zBack: 1.62,
      yBottomFront: 0.15,
      yBottomBack: 0.16,
      wBottomFront: 1.56,
      wBottomBack: 1.58,
      yTopFront: 0.24,
      yTopBack: 0.25,
      wTopFront: 1.6,
      wTopBack: 1.6,
    },
    m.dark,
  );

  // 2. Charming ultra-crisp cute-aggressive pocket-GT wedge body!
  b.profile(
    [
      [-1.62, 0.24],
      [1.6, 0.25],
      [1.6, 0.78],
      [-0.64, 0.78],
      [-1.38, 0.64],
      [-1.62, 0.44],
    ],
    1.54,
    m.primary,
    (z, y) => {
      const topPinch = y > 0.52 ? 1.0 - (y - 0.52) * 0.24 : 1.0;
      const noseCute = z < -1.25 ? 1.0 - (-1.25 - z) * 0.16 : 1.0;
      return topPinch * noseCute;
    },
  );

  // 3. Flared mini overfenders + vibrant racing rocker accent band
  for (const s of [-1, 1] as const) {
    b.tapered(
      {
        zFront: -1.42,
        zBack: -0.66,
        yBottomFront: 0.24,
        yBottomBack: 0.24,
        wBottomFront: 0.18,
        wBottomBack: 0.18,
        yTopFront: 0.6,
        yTopBack: 0.64,
        wTopFront: 0.11,
        wTopBack: 0.12,
        xOffset: s * 0.8,
      },
      m.primary,
    );
    b.tapered(
      {
        zFront: 0.62,
        zBack: 1.4,
        yBottomFront: 0.25,
        yBottomBack: 0.26,
        wBottomFront: 0.2,
        wBottomBack: 0.18,
        yTopFront: 0.66,
        yTopBack: 0.66,
        wTopFront: 0.12,
        wTopBack: 0.11,
        xOffset: s * 0.81,
      },
      m.primary,
    );
    b.box(0.05, 0.1, 2.95, s * 0.79, 0.34, 0.0, m.accent);
  }
  // Cheeky front mini intercooler smile grille
  b.box(0.84, 0.18, 0.09, 0, 0.34, -1.61, m.dark);
  b.box(0.68, 0.11, 0.07, 0, 0.34, -1.6, m.chrome);

  // 4. Angled windshield & sporty angled rear hatch greenhouse
  b.tapered(
    {
      zFront: -0.68,
      zBack: 1.48,
      yBottomFront: 0.76,
      yBottomBack: 0.78,
      wBottomFront: 1.36,
      wBottomBack: 1.32,
      yTopFront: 1.28,
      yTopBack: 1.28,
      wTopFront: 1.14,
      wTopBack: 1.12,
      zTopFront: -0.16,
      zTopBack: 0.96,
    },
    m.glass,
  );
  b.tapered(
    {
      zFront: -0.18,
      zBack: 0.98,
      yBottomFront: 1.26,
      yBottomBack: 1.26,
      wBottomFront: 1.14,
      wBottomBack: 1.12,
      yTopFront: 1.34,
      yTopBack: 1.33,
      wTopFront: 1.08,
      wTopBack: 1.06,
    },
    m.secondary,
  );

  // 5. Oversized time-attack pocket-GT track wing + center-exit exhaust cannon!
  b.box(1.62, 0.07, 0.34, 0, 1.32, 1.54, m.secondary, 0.14);
  for (const s of [-1, 1] as const) {
    b.box(0.055, 0.56, 0.2, s * 0.48, 1.04, 1.48, m.dark, 0.1);
    b.profile(
      [
        [1.34, 1.2],
        [1.76, 1.22],
        [1.78, 1.46],
        [1.4, 1.42],
      ],
      0.05,
      m.accent,
      undefined,
      s * 0.81,
    );
  }
  // Iconic single oversized center-exit metallic exhaust pipe!
  b.cylinder(0.082, 0.088, 0.28, 6, 0, 0.28, 1.58, m.chrome, Math.PI / 2 - 0.1);

  // 6. Cute-aggressive oversized headlights & chunky bright tail lamps
  for (const s of [-1, 1] as const) {
    b.box(0.34, 0.22, 0.09, s * 0.5, 0.56, -1.58, m.headlight, -0.14);
    b.box(0.42, 0.22, 0.09, s * 0.48, 0.6, 1.6, m.brakeLight);
  }

  // 7. Bold charming circular number roundels (hood + doors)
  b.decal(0.42, 0.42, 0, 0.74, -1.04, 'hood', m.decal, -0.19);
  b.decal(0.42, 0.42, 0.8, 0.54, 0.06, 'right', m.decal, 0, 0, 0.08);
  b.decal(0.42, 0.42, -0.8, 0.54, 0.06, 'left', m.decal, 0, 0, -0.08);
}

function sculptClassicGp(b: CarMeshBatcher, m: CarMaterials): void {
  // 1. True multi-ring lofted 1967 vintage cigar-tube fuselage! (Zero boxes!)
  b.loft(
    [
      { z: -2.32, yCenter: 0.45, rx: 0.22, ry: 0.18 },
      { z: -1.86, yCenter: 0.46, rx: 0.35, ry: 0.25, flatBottom: 0.23 },
      { z: -0.95, yCenter: 0.5, rx: 0.44, ry: 0.28, flatBottom: 0.22 },
      { z: 0.25, yCenter: 0.54, rx: 0.47, ry: 0.31, flatBottom: 0.22 },
      { z: 1.42, yCenter: 0.54, rx: 0.38, ry: 0.27, flatBottom: 0.26 },
      { z: 2.18, yCenter: 0.52, rx: 0.22, ry: 0.19 },
    ],
    8,
    m.primary,
  );

  // Classic contrasting vintage nose-band stripe (open-ended sleeve conforming to cigar nose!)
  b.loft(
    [
      { z: -2.34, yCenter: 0.45, rx: 0.23, ry: 0.19 },
      { z: -2.02, yCenter: 0.46, rx: 0.33, ry: 0.24, flatBottom: 0.23 },
    ],
    8,
    m.secondary,
    0,
    false,
    false,
  );
  // Brass/chrome oval front radiator grille opening bezel + dark mesh core
  b.cylinder(0.21, 0.22, 0.07, 8, 0, 0.45, -2.34, m.chrome, Math.PI / 2, 0, 0, false);
  b.cylinder(0.16, 0.16, 0.08, 8, 0, 0.45, -2.35, m.dark, Math.PI / 2, 0, 0, false);

  // Longitudinal vintage racing stripe along upper spine
  b.tapered(
    {
      zFront: -2.04,
      zBack: -0.68,
      yBottomFront: 0.68,
      yBottomBack: 0.77,
      wBottomFront: 0.14,
      wBottomBack: 0.18,
      yTopFront: 0.7,
      yTopBack: 0.79,
      wTopFront: 0.14,
      wTopBack: 0.18,
    },
    m.secondary,
  );

  // 2. Open vintage cockpit, small curved Brooklands flyscreen, driver helmet & chrome roll hoop!
  b.box(0.54, 0.1, 0.84, 0, 0.78, -0.04, m.dark);
  // Curved tiny Brooklands clear/tinted flyscreen (3 angled facets!)
  b.box(0.34, 0.18, 0.04, 0, 0.87, -0.54, m.glass, -0.52);
  b.box(0.18, 0.16, 0.04, -0.22, 0.86, -0.46, m.glass, -0.45, 0.55);
  b.box(0.18, 0.16, 0.04, 0.22, 0.86, -0.46, m.glass, -0.45, -0.55);
  // Vintage open-face helmet + dark racing goggles
  b.icosahedron(0.2, 0, 0.96, -0.02, m.accent);
  b.box(0.24, 0.07, 0.09, 0, 0.98, -0.19, m.dark);
  // Gleaming tubular chrome roll hoop behind driver
  b.strut(-0.22, 0.76, 0.44, -0.18, 1.12, 0.44, 0.032, m.chrome, 5);
  b.strut(0.22, 0.76, 0.44, 0.18, 1.12, 0.44, 0.032, m.chrome, 5);
  b.strut(-0.18, 1.12, 0.44, 0.18, 1.12, 0.44, 0.032, m.chrome, 5);
  b.strut(0, 1.11, 0.44, 0, 0.78, 0.98, 0.028, m.chrome, 5);

  // 3. Exposed vintage chrome/steel suspension links to all 4 skinny spoked wheels!
  for (const s of [-1, 1] as const) {
    // Front wishbones & coilover strut
    b.strut(s * 0.28, 0.5, -1.52, s * 0.82, 0.48, -1.38, 0.022, m.chrome, 4);
    b.strut(s * 0.3, 0.5, -1.16, s * 0.82, 0.48, -1.38, 0.022, m.chrome, 4);
    b.strut(s * 0.26, 0.28, -1.48, s * 0.82, 0.3, -1.38, 0.022, m.titanium, 4);
    b.strut(s * 0.28, 0.28, -1.18, s * 0.82, 0.3, -1.38, 0.022, m.titanium, 4);
    // Rear suspension radius arms
    b.strut(s * 0.32, 0.52, 1.1, s * 0.84, 0.5, 1.3, 0.024, m.chrome, 4);
    b.strut(s * 0.28, 0.32, 1.08, s * 0.84, 0.34, 1.3, 0.024, m.titanium, 4);
    b.strut(s * 0.26, 0.46, 1.56, s * 0.84, 0.44, 1.3, 0.024, m.chrome, 4);
  }

  // 4. Exposed gleaming chrome exhaust manifolds sweeping down BOTH flanks into megaphone tips!
  for (const s of [-1, 1] as const) {
    // Main side collector pipe running along engine bay flank
    b.cylinder(0.052, 0.064, 1.62, 6, s * 0.46, 0.48, 1.24, m.chrome, Math.PI / 2);
    // Swept upper header branch pipes from V12/V8 engine into side collector
    b.strut(s * 0.32, 0.64, 0.54, s * 0.46, 0.5, 0.8, 0.032, m.chrome, 4);
    b.strut(s * 0.3, 0.64, 0.86, s * 0.46, 0.5, 1.12, 0.032, m.chrome, 4);
    b.strut(s * 0.28, 0.62, 1.18, s * 0.44, 0.49, 1.44, 0.032, m.chrome, 4);
    // Flared chrome megaphone tailpipe tip
    b.cylinder(0.068, 0.052, 0.28, 6, s * 0.44, 0.46, 2.04, m.chrome, Math.PI / 2);
  }

  // 5. Classic round central tail/brake lamp at rear cigar tip
  b.cylinder(0.085, 0.085, 0.08, 6, 0, 0.52, 2.2, m.brakeLight, Math.PI / 2, 0, 0, false);

  // 6. Iconic white vintage racing roundels on cigar nose & BOTH flanks!
  b.decal(0.36, 0.36, 0, 0.78, -1.12, 'hood', m.decal, -0.08);
  b.decal(0.38, 0.38, 0.48, 0.53, 0.02, 'right', m.decal);
  b.decal(0.38, 0.38, -0.48, 0.53, 0.02, 'left', m.decal);
}

// ============================================================================
// Main Hero Car Visual Rig Builder
// ============================================================================

function createCarMaterials(
  hero: HeroArchetype,
  primaryHex: string,
  secondaryHex: string,
  accentHex: string,
  theme: TrackThemePalette,
  effectiveNum: number,
  plateStyle: ArchetypeLayout['plateStyle'],
): CarMaterials {
  const primaryMat = createArcadeFacetMaterial(theme, {
    color: primaryHex,
    clearcoat: 0.85,
    specStrength: 0.65,
    shininess: 46,
    rimStrength: 0.38,
  });
  const secondaryMat = createArcadeFacetMaterial(theme, {
    color: secondaryHex,
    clearcoat: 0.78,
    specStrength: 0.56,
    shininess: 42,
    rimStrength: 0.32,
  });
  const accentMat = createArcadeFacetMaterial(theme, {
    color: accentHex,
    clearcoat: 0.82,
    specStrength: 0.6,
    shininess: 44,
    rimStrength: 0.34,
  });
  const darkMat = createArcadeFacetMaterial(theme, {
    color: '#171b26',
    clearcoat: 0.22,
    specStrength: 0.24,
    shininess: 20,
    rimStrength: 0.14,
  });
  const glassMat = createArcadeFacetMaterial(theme, {
    color: '#142d4f',
    emissive: '#061224',
    clearcoat: 1.0,
    specStrength: 1.0,
    shininess: 90,
    rimStrength: 0.5,
  });
  const chromeMat = createArcadeFacetMaterial(theme, {
    color: '#dce6f4',
    metallic: 0.85,
    clearcoat: 0.6,
    specStrength: 0.85,
    shininess: 68,
    rimStrength: 0.38,
  });
  const titaniumMat = createArcadeFacetMaterial(theme, {
    color: '#9aa8bc',
    metallic: 0.82,
    clearcoat: 0.5,
    specStrength: 0.78,
    shininess: 60,
    rimStrength: 0.34,
  });
  const tireMat = createArcadeFacetMaterial(theme, {
    color: '#151820',
    clearcoat: 0.04,
    specStrength: 0.14,
    shininess: 12,
    rimStrength: 0.12,
  });
  const caliperMat = createArcadeFacetMaterial(theme, {
    color: hero === 'hyperev' ? '#00f5d4' : '#e61d24',
    emissive: hero === 'hyperev' ? '#005e50' : '#260404',
    clearcoat: 0.65,
    specStrength: 0.52,
    shininess: 36,
    rimStrength: 0.22,
  });
  const headlightMat = createArcadeFacetMaterial(theme, {
    color: '#fffef4',
    emissive: theme.isNight ? '#fff8cc' : '#a89c68',
    clearcoat: 0.9,
    specStrength: 0.65,
    shininess: 64,
    rimStrength: 0.24,
  });
  if (theme.isNight) {
    headlightMat.uniforms.uEmissive.value.setRGB(1.55, 1.48, 1.18);
  }
  const brakeLightMat = createArcadeFacetMaterial(theme, {
    color: '#ff2424',
    emissive: '#6e0a0a',
    clearcoat: 0.9,
    specStrength: 0.5,
    shininess: 56,
    rimStrength: 0.2,
  });
  const decalMat = createArcadeFacetMaterial(theme, {
    color: '#ffffff',
    map: getNumberPlateTexture(effectiveNum, plateStyle),
    alphaTest: 0.5,
    clearcoat: 0.75,
    specStrength: 0.52,
    shininess: 40,
    rimStrength: 0.25,
  });

  const mats: CarMaterials = {
    primary: primaryMat,
    secondary: secondaryMat,
    accent: accentMat,
    dark: darkMat,
    glass: glassMat,
    chrome: chromeMat,
    titanium: titaniumMat,
    tire: tireMat,
    caliper: caliperMat,
    headlight: headlightMat,
    brakeLight: brakeLightMat,
    decal: decalMat,
  };

  // Dedicated high-emissive HDR neon materials for Hyperion Volt-0 (pops under Kawase bloom!)
  if (hero === 'hyperev') {
    const neonPrimary = createArcadeFacetMaterial(theme, {
      color: primaryHex,
      emissive: primaryHex,
      clearcoat: 0.9,
      specStrength: 0.7,
      shininess: 64,
    });
    neonPrimary.uniforms.uEmissive.value.multiplyScalar(theme.isNight ? 1.75 : 1.25);

    const neonAccent = createArcadeFacetMaterial(theme, {
      color: accentHex,
      emissive: accentHex,
      clearcoat: 0.9,
      specStrength: 0.7,
      shininess: 64,
    });
    neonAccent.uniforms.uEmissive.value.multiplyScalar(theme.isNight ? 1.75 : 1.25);

    mats.neonPrimary = neonPrimary;
    mats.neonAccent = neonAccent;
  }

  return mats;
}

function buildWheelAssemblies(
  layout: ArchetypeLayout,
  exteriorGroup: THREE.Group,
  mats: CarMaterials,
): { frontWheels: THREE.Group[]; allWheelMeshes: THREE.Mesh[] } {
  const frontWheels: THREE.Group[] = [];
  const allWheelMeshes: THREE.Mesh[] = [];

  for (const wc of layout.wheels) {
    const outerSign: 1 | -1 = wc.x >= 0 ? 1 : -1;
    const pivot = new THREE.Group();
    pivot.position.set(wc.x, wc.y, wc.z);

    const tireGeo = createTireGeometry(wc.r, wc.w, outerSign, layout.knobbyTires);
    tireGeo.computeVertexNormals();
    const tire = new THREE.Mesh(tireGeo, mats.tire);

    const rimGeo = createRimGeometry(wc.r, wc.w, outerSign, layout.rimStyle);
    rimGeo.computeVertexNormals();
    const rim = new THREE.Mesh(rimGeo, mats.chrome);
    tire.add(rim);

    // Stationary colored brake caliper peeking cleanly behind the spinning spokes!
    if (layout.showCalipers) {
      const calX = outerSign * (wc.w * 0.5 - Math.min(0.056, wc.w * 0.21));
      const calZ = wc.front ? wc.r * 0.34 : -wc.r * 0.34;
      const calGeo = new THREE.BoxGeometry(0.032, wc.r * 0.32, wc.r * 0.24);
      const calMesh = new THREE.Mesh(calGeo, mats.caliper);
      calMesh.position.set(calX, wc.r * 0.14, calZ);
      pivot.add(calMesh);
    }

    pivot.add(tire);
    exteriorGroup.add(pivot);
    allWheelMeshes.push(tire);
    if (wc.front) frontWheels.push(pivot);
  }

  return { frontWheels, allWheelMeshes };
}

const HERO_SCULPTORS: Record<HeroArchetype, (b: CarMeshBatcher, m: CarMaterials) => void> = {
  formula: sculptFormula,
  prototype: sculptPrototype,
  supercar: sculptSupercar,
  tuner: sculptTuner,
  muscle: sculptMuscle,
  stockcar: sculptStockcar,
  rally: sculptRally,
  raidtruck: sculptRaidtruck,
  hyperev: sculptHyperev,
  canam: sculptCanam,
  kei: sculptKei,
  classicgp: sculptClassicGp,
};

function buildBoostFlames(layout: ArchetypeLayout, bodyGroup: THREE.Group): THREE.Mesh[] {
  const boostFlames: THREE.Mesh[] = [];
  const outerFlameMat = new THREE.MeshBasicMaterial({
    color: layout.flameOuterHex,
    transparent: true,
    opacity: 0.78,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
  });
  const coreFlameMat = new THREE.MeshBasicMaterial({
    color: layout.flameCoreHex,
    transparent: true,
    opacity: 0.96,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
  });

  for (const ex of layout.exhausts) {
    const s = ex.scale ?? 1.0;
    const outerGeo = new THREE.ConeGeometry(0.145 * s, 0.95 * s, 6, 1, true);
    outerGeo.rotateX(Math.PI / 2);
    outerGeo.translate(0, 0, 0.475 * s); // Base anchored at z = 0 (inside exhaust mouth!)
    const outerMesh = new THREE.Mesh(outerGeo, outerFlameMat);
    outerMesh.position.set(ex.x, ex.y, ex.z);
    outerMesh.visible = false;

    const coreGeo = new THREE.ConeGeometry(0.08 * s, 0.62 * s, 6, 1, true);
    coreGeo.rotateX(Math.PI / 2);
    coreGeo.translate(0, 0, 0.31 * s);
    const coreMesh = new THREE.Mesh(coreGeo, coreFlameMat);
    outerMesh.add(coreMesh);

    bodyGroup.add(outerMesh);
    boostFlames.push(outerMesh);
  }
  return boostFlames;
}

function buildNightHeadlightBeams(
  hero: HeroArchetype,
  layout: ArchetypeLayout,
  theme: TrackThemePalette,
  bodyGroup: THREE.Group,
): THREE.Mesh[] {
  const headlightBeams: THREE.Mesh[] = [];
  if (!theme.isNight || layout.headlightBeams.length === 0) return headlightBeams;

  const beamMat = new THREE.MeshBasicMaterial({
    map: getHeadlightBeamTexture(),
    color: hero === 'hyperev' ? '#c8f8ff' : '#fff4d4',
    transparent: true,
    opacity: 0.11,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
    side: THREE.DoubleSide,
  });
  for (const hb of layout.headlightBeams) {
    const beamLen = 7.4;
    const beamGeo = new THREE.ConeGeometry(0.92, beamLen, 8, 1, true);
    beamGeo.rotateX(Math.PI / 2);
    beamGeo.translate(0, 0, -beamLen * 0.5); // Apex at z = 0 (headlight lens), mouth at -Z!
    const beam = new THREE.Mesh(beamGeo, beamMat);
    beam.position.set(hb.x, hb.y, hb.z);
    beam.rotation.x = -0.055; // Slight downward pitch skimming the tarmac
    bodyGroup.add(beam);
    headlightBeams.push(beam);
  }
  return headlightBeams;
}

function sculptCockpitHood(
  cockpitBatcher: CarMeshBatcher,
  hero: HeroArchetype,
  isOpenWheel: boolean,
  mats: CarMaterials,
): void {
  if (isOpenWheel) {
    cockpitBatcher.tapered(
      {
        zFront: -2.28,
        zBack: -0.96,
        yBottomFront: 0.24,
        yBottomBack: 0.34,
        wBottomFront: 0.24,
        wBottomBack: 0.62,
        yTopFront: 0.38,
        yTopBack: 0.66,
        wTopFront: 0.18,
        wTopBack: 0.52,
      },
      mats.primary,
    );
    cockpitBatcher.tapered(
      {
        zFront: -2.14,
        zBack: -0.98,
        yBottomFront: 0.38,
        yBottomBack: 0.65,
        wBottomFront: 0.1,
        wBottomBack: 0.26,
        yTopFront: 0.41,
        yTopBack: 0.68,
        wTopFront: 0.1,
        wTopBack: 0.24,
      },
      mats.secondary,
    );
    // Exposed front tires & wishbone struts visible from the driver's seat!
    for (const s of [-1, 1] as const) {
      cockpitBatcher.cylinder(
        0.35,
        0.35,
        0.34,
        10,
        s * 0.98,
        0.35,
        -1.42,
        mats.tire,
        0,
        0,
        Math.PI / 2,
        false,
      );
      cockpitBatcher.strut(s * 0.24, 0.46, -1.36, s * 0.84, 0.42, -1.42, 0.025, mats.titanium, 4);
    }
    return;
  }

  // Sculpted sloping colored hood + raised left & right sculpted fender crests!
  cockpitBatcher.tapered(
    {
      zFront: -2.18,
      zBack: -0.94,
      yBottomFront: 0.42,
      yBottomBack: 0.52,
      wBottomFront: 1.56,
      wBottomBack: 1.68,
      yTopFront: 0.52,
      yTopBack: 0.68,
      wTopFront: 1.44,
      wTopBack: 1.58,
    },
    mats.primary,
  );
  for (const s of [-1, 1] as const) {
    cockpitBatcher.tapered(
      {
        zFront: -2.12,
        zBack: -0.96,
        yBottomFront: 0.48,
        yBottomBack: 0.58,
        wBottomFront: 0.34,
        wBottomBack: 0.38,
        yTopFront: 0.58,
        yTopBack: 0.74,
        wTopFront: 0.24,
        wTopBack: 0.28,
        xOffset: s * 0.72,
      },
      mats.primary,
    );
  }
  // Center livery stripe along visible hood
  cockpitBatcher.tapered(
    {
      zFront: -2.14,
      zBack: -0.96,
      yBottomFront: 0.52,
      yBottomBack: 0.68,
      wBottomFront: 0.24,
      wBottomBack: 0.3,
      yTopFront: 0.54,
      yTopBack: 0.7,
      wTopFront: 0.24,
      wTopBack: 0.3,
    },
    mats.secondary,
  );
  // Hero hood details visible from cockpit!
  if (hero === 'muscle') {
    cockpitBatcher.box(0.46, 0.24, 0.58, 0, 0.8, -1.38, mats.chrome);
    cockpitBatcher.box(0.42, 0.11, 0.08, 0, 0.88, -1.68, mats.accent);
  } else if (hero === 'rally') {
    cockpitBatcher.box(1.06, 0.14, 0.22, 0, 0.64, -2.06, mats.dark);
  }
}

function buildCockpitInterior(
  hero: HeroArchetype,
  cockpitGroup: THREE.Group,
  steeringWheel: THREE.Group,
  mats: CarMaterials,
): {
  cockpitShiftLedMats: THREE.MeshBasicMaterial[];
  dashCanvas: HTMLCanvasElement;
  dashCtx: CanvasRenderingContext2D | undefined;
  dashTexture: THREE.CanvasTexture;
} {
  const isOpenWheel = hero === 'formula' || hero === 'classicgp';
  const isOpenTop = isOpenWheel || hero === 'canam';
  const isFormulaWheel = hero === 'formula' || hero === 'prototype' || hero === 'hyperev';
  const cockpitBatcher = new CarMeshBatcher();

  // Sculpted wrap-around matte carbon dash cowl
  cockpitBatcher.tapered(
    {
      zFront: -1.12,
      zBack: -0.46,
      yBottomFront: 0.4,
      yBottomBack: 0.42,
      wBottomFront: 1.54,
      wBottomBack: 1.44,
      yTopFront: 0.68,
      yTopBack: 0.72,
      wTopFront: 1.44,
      wTopBack: 1.38,
    },
    mats.dark,
  );

  // Archetype-accurate painted hood, sculpted fenders & hero nose details ahead of steering wheel!
  sculptCockpitHood(cockpitBatcher, hero, isOpenWheel, mats);

  // A-pillars & roof header (closed cars) or side mirrors (open-top racers)
  if (!isOpenTop) {
    cockpitBatcher.box(0.065, 0.7, 0.075, -0.72, 1.08, -0.72, mats.dark, -0.32, 0, -0.14);
    cockpitBatcher.box(0.065, 0.7, 0.075, 0.72, 1.08, -0.72, mats.dark, -0.32, 0, 0.14);
    cockpitBatcher.box(1.44, 0.08, 0.12, 0, 1.38, -0.58, mats.dark);
    // Colored A-pillar exterior accents
    cockpitBatcher.box(0.18, 0.09, 0.1, -0.82, 0.82, -0.84, mats.primary);
    cockpitBatcher.box(0.18, 0.09, 0.1, 0.82, 0.82, -0.84, mats.primary);
  } else {
    cockpitBatcher.box(0.22, 0.11, 0.11, -0.68, 0.8, -0.82, mats.accent);
    cockpitBatcher.box(0.22, 0.11, 0.11, 0.68, 0.8, -0.82, mats.accent);
  }
  cockpitBatcher.flush(cockpitGroup);

  // Diegetic digital telemetry dash screen cleanly above cowl
  const dashCanvas = document.createElement('canvas');
  dashCanvas.width = 256;
  dashCanvas.height = 96;
  const dashCtx = dashCanvas.getContext('2d') ?? undefined;
  const dashTexture = new THREE.CanvasTexture(dashCanvas);
  const dashPlane = new THREE.Mesh(
    new THREE.PlaneGeometry(0.46, 0.17),
    new THREE.MeshBasicMaterial({ map: dashTexture }),
  );
  dashPlane.position.set(0, 0.82, -0.76);
  dashPlane.rotation.x = -0.18;
  cockpitGroup.add(dashPlane);

  // Sculpted steering wheel assembly + live 5-LED redline shift-light strip on wheel top!
  steeringWheel.position.set(0, 0.72, -0.48);
  steeringWheel.rotation.x = -0.22;

  const wheelBatcher = new CarMeshBatcher();
  if (isFormulaWheel) {
    // Modern F1/LMP butterfly racing yoke
    wheelBatcher.box(0.3, 0.045, 0.032, 0, 0.115, 0, mats.dark);
    wheelBatcher.box(0.26, 0.042, 0.032, 0, -0.105, 0, mats.dark);
    wheelBatcher.box(0.048, 0.24, 0.036, -0.145, 0.005, 0, mats.dark);
    wheelBatcher.box(0.048, 0.24, 0.036, 0.145, 0.005, 0, mats.dark);
    wheelBatcher.box(0.22, 0.11, 0.028, 0, 0.0, 0, mats.titanium);
  } else {
    const wheelRimGeo = new THREE.TorusGeometry(0.16, 0.022, 6, 14);
    wheelBatcher.addGeometry(wheelRimGeo, mats.dark);
    wheelBatcher.box(0.28, 0.038, 0.026, 0, 0, 0, mats.chrome);
    wheelBatcher.box(0.044, 0.14, 0.026, 0, -0.07, 0, mats.chrome);
  }
  // Center boss + top alignment marker
  wheelBatcher.cylinder(0.045, 0.048, 0.04, 6, 0, 0, 0.005, mats.dark, Math.PI / 2, 0, 0, false);
  wheelBatcher.box(0.032, 0.044, 0.044, 0, isFormulaWheel ? 0.12 : 0.16, 0, mats.accent);
  wheelBatcher.flush(steeringWheel);

  // 5-LED redline shift-light bar right along the top crown of the steering wheel!
  const cockpitShiftLedMats: THREE.MeshBasicMaterial[] = [];
  const ledY = isFormulaWheel ? 0.142 : 0.172;
  for (let i = 0; i < 5; i++) {
    const ledMat = new THREE.MeshBasicMaterial({ color: '#182234' });
    const led = new THREE.Mesh(new THREE.BoxGeometry(0.022, 0.014, 0.026), ledMat);
    led.position.set((i - 2) * 0.03, ledY, 0.012);
    steeringWheel.add(led);
    cockpitShiftLedMats.push(ledMat);
  }

  cockpitGroup.add(steeringWheel);
  return { cockpitShiftLedMats, dashCanvas, dashCtx, dashTexture };
}

function drawNameplateBadge(
  ctx: CanvasRenderingContext2D | null,
  width: number,
  height: number,
  cleanTag: string,
  borderColor: string,
  ghostStyle: boolean,
  avatarImg?: HTMLImageElement,
): void {
  if (!ctx) return;
  ctx.clearRect(0, 0, width, height);
  ctx.fillStyle = ghostStyle ? 'rgba(5, 22, 52, 0.78)' : 'rgba(5, 16, 40, 0.90)';
  ctx.fillRect(6, 10, 348, 56);
  ctx.strokeStyle = borderColor;
  ctx.lineWidth = 3;
  ctx.strokeRect(6, 10, 348, 56);

  const hasAvatar = Boolean(avatarImg);
  if (avatarImg) {
    ctx.save();
    ctx.beginPath();
    ctx.arc(40, 38, 20, 0, Math.PI * 2);
    ctx.closePath();
    ctx.clip();
    ctx.drawImage(avatarImg, 20, 18, 40, 40);
    ctx.restore();
    ctx.beginPath();
    ctx.arc(40, 38, 20, 0, Math.PI * 2);
    ctx.strokeStyle = borderColor;
    ctx.lineWidth = 2.5;
    ctx.stroke();
  }

  ctx.fillStyle = '#e0f7ff';
  ctx.font = 'bold 24px monospace';
  ctx.textAlign = hasAvatar ? 'left' : 'center';
  ctx.textBaseline = 'middle';
  const labelStr = cleanTag.slice(0, hasAvatar ? 18 : 21);
  ctx.fillText(labelStr, hasAvatar ? 70 : 180, 39);
}

function attachNameplateSprite(
  exteriorGroup: THREE.Group,
  nameplateLabel: string,
  nameplateAvatarUrl: string | undefined,
  ghostStyle: boolean,
): void {
  const cleanTag = nameplateLabel.startsWith('@') ? nameplateLabel : `@${nameplateLabel}`;
  const c = document.createElement('canvas');
  c.width = 360;
  c.height = 76;
  const ctx = c.getContext('2d');
  const borderColor = ghostStyle ? '#7dd3fc' : '#00f5ff';

  drawNameplateBadge(ctx, c.width, c.height, cleanTag, borderColor, ghostStyle);
  const tex = new THREE.CanvasTexture(c);
  const mat = new THREE.SpriteMaterial({ map: tex, transparent: true, depthTest: false });
  const sprite = new THREE.Sprite(mat);
  sprite.position.set(0, 2.18, 0);
  sprite.scale.set(3.15, 0.66, 1);
  exteriorGroup.add(sprite);

  if (!nameplateAvatarUrl) return;
  try {
    const u = new URL(nameplateAvatarUrl);
    if (u.protocol === 'https:' && u.hostname === 'cdn.bsky.app') {
      const img = new Image();
      img.crossOrigin = 'anonymous';
      img.addEventListener(
        'load',
        () => {
          drawNameplateBadge(ctx, c.width, c.height, cleanTag, borderColor, ghostStyle, img);
          tex.needsUpdate = true;
        },
        { once: true },
      );
      img.src = u.href;
    }
  } catch {
    // Ignore invalid avatar URL
  }
}

/**
 * Build a hyper-crisp sculpted '94 Sega Arcade low-poly car rig (+X right, +Y up, -Z forward).
 * Features candy-enamel clearcoat paint, metallic 5-spoke/classic/off-road wheels, crisp
 * cached racing number decals, altitude-reactive contact shadow, HDR bloom-ready brake lamps,
 * dual-layer boost flames, night headlight cones, and an upgraded interactive cockpit interior.
 */
export function buildCarVisualRig(
  archetype: ChassisArchetype,
  primaryHex: string,
  secondaryHex: string,
  accentHex: string,
  theme: TrackThemePalette,
  includeCockpit: boolean,
  nameplateLabel?: string,
  nameplateAvatarUrl?: string,
  ghostStyle = false,
  raceNumber?: number,
): CarVisualRig {
  const hero = resolveHeroArchetype(archetype);
  const layout = getArchetypeLayout(hero);
  const effectiveNum = raceNumber !== undefined ? raceNumber : DEFAULT_ARCHETYPE_NUMBER[hero];

  const root = new THREE.Group();
  const bodyGroup = new THREE.Group();
  const exteriorGroup = new THREE.Group();
  const cockpitGroup = new THREE.Group();
  cockpitGroup.visible = false;

  root.add(bodyGroup);
  bodyGroup.add(exteriorGroup);
  bodyGroup.add(cockpitGroup);

  // Altitude-reactive grounded soft contact shadow sized per archetype
  const shadowGeo = new THREE.PlaneGeometry(layout.shadowW, layout.shadowL);
  shadowGeo.rotateX(-Math.PI / 2);
  const shadowMat = new THREE.MeshBasicMaterial({
    map: getContactShadowTexture(),
    transparent: true,
    opacity: 1.0,
    depthWrite: false,
    polygonOffset: true,
    polygonOffsetFactor: -1,
  });
  const shadowMesh = new THREE.Mesh(shadowGeo, shadowMat);
  shadowMesh.position.y = 0.04;
  root.add(shadowMesh);

  // Candy-enamel, metallic alloy, reflective canopy & HDR bloom-ready materials (rig-local!)
  const mats = createCarMaterials(
    hero,
    primaryHex,
    secondaryHex,
    accentHex,
    theme,
    effectiveNum,
    layout.plateStyle,
  );

  // 1. Upgraded 12-segment recessed wheels + 5-spoke/classic/off-road metallic hubs + calipers
  const { frontWheels, allWheelMeshes } = buildWheelAssemblies(layout, exteriorGroup, mats);

  // 2. Sculpted archetype exterior geometry batched cleanly per material (~8-10 draw calls!)
  const batcher = new CarMeshBatcher();
  HERO_SCULPTORS[hero](batcher, mats);
  batcher.flush(exteriorGroup);

  // 3. Glowing dual-layer additive boost flames pinned at exact archetype exhaust ports!
  // Mounted on bodyGroup (not exteriorGroup) so Garage thumbnail Box3 auto-framing stays laser-accurate!
  const boostFlames = buildBoostFlames(layout, bodyGroup);

  // 4. Night / Frost additive tapered headlight light-cones cutting through night fog!
  const headlightBeams = buildNightHeadlightBeams(hero, layout, theme, bodyGroup);

  // 5. Upgraded Interactive Cockpit Interior (sculpted hood/fender silhouette + redline LED wheel strip!)
  const steeringWheel = new THREE.Group();
  const cockpitData = includeCockpit
    ? buildCockpitInterior(hero, cockpitGroup, steeringWheel, mats)
    : undefined;

  // 6. Floating multiplayer nameplate badge (with verified cdn.bsky.app avatar loading)
  if (nameplateLabel) {
    attachNameplateSprite(exteriorGroup, nameplateLabel, nameplateAvatarUrl, ghostStyle);
  }

  return {
    root,
    bodyGroup,
    exteriorGroup,
    cockpitGroup,
    shadowMesh,
    steeringWheel,
    frontWheels,
    allWheelMeshes,
    brakeLightMat: mats.brakeLight,
    boostFlames,
    headlightBeams,
    cockpitShiftLedMats: cockpitData?.cockpitShiftLedMats,
    dashCanvas: cockpitData?.dashCanvas,
    dashCtx: cockpitData?.dashCtx,
    dashTexture: cockpitData?.dashTexture,
    lastDashUpdate: 0,
  };
}

// ============================================================================
// Per-Frame Visual Synchronization
// ============================================================================

const tempMat4 = new THREE.Matrix4();
const tempRight = new THREE.Vector3();
const tempUp = new THREE.Vector3();
const tempBack = new THREE.Vector3();

export interface InterpolatedCarPose {
  pos: { x: number; y: number; z: number };
  forward: { x: number; y: number; z: number };
  right: { x: number; y: number; z: number };
  up: { x: number; y: number; z: number };
  bodyRoll: number;
  bodyPitch: number;
  wheelSpin: number;
}

function updateCockpitTelemetry(
  rig: CarVisualRig,
  car: CarState,
  speedUnit: 'kmh' | 'mph',
  nowMs: number,
): void {
  rig.steeringWheel.rotation.z = car.steerVisual * 1.15;
  const rpmRatio = Math.min(1, car.rpm / car.spec.maxRpm);

  if (rig.cockpitShiftLedMats) {
    const flashRed = rpmRatio > 0.92 && Math.floor(nowMs / 65) % 2 === 0;
    for (let i = 0; i < rig.cockpitShiftLedMats.length; i++) {
      const threshold = 0.66 + i * 0.065;
      const mat = rig.cockpitShiftLedMats[i];
      if (flashRed) {
        mat.color.set('#ff1e38');
      } else if (rpmRatio >= threshold) {
        mat.color.set(i >= 4 ? '#ff243c' : i >= 2 ? '#ffd000' : '#00f59b');
      } else {
        mat.color.set('#182234');
      }
    }
  }

  if (!rig.dashCtx || !rig.dashTexture || nowMs - rig.lastDashUpdate <= 33) return;
  rig.lastDashUpdate = nowMs;
  const ctx = rig.dashCtx;
  ctx.fillStyle = '#070b14';
  ctx.fillRect(0, 0, 256, 96);

  // RPM LED strip across top
  const leds = 14;
  for (let i = 0; i < leds; i++) {
    const lit = i / leds < rpmRatio;
    ctx.fillStyle = !lit ? '#1a2438' : i >= 11 ? '#ff2a3c' : i >= 8 ? '#ffd000' : '#00f0ff';
    ctx.fillRect(10 + i * 17, 10, 13, 14);
  }

  // Speed readout
  const speedVal = Math.round(car.speed * (speedUnit === 'mph' ? 2.23694 : 3.6));
  ctx.fillStyle = '#ffffff';
  ctx.font = 'bold 44px monospace';
  ctx.textAlign = 'left';
  ctx.fillText(String(speedVal).padStart(3, '0'), 14, 74);

  ctx.fillStyle = '#7dd3fc';
  ctx.font = 'bold 14px monospace';
  ctx.fillText(speedUnit.toUpperCase(), 102, 74);

  // Gear box
  ctx.fillStyle = '#0f2544';
  ctx.fillRect(184, 32, 58, 52);
  ctx.fillStyle = '#ffd43b';
  ctx.font = 'bold 42px monospace';
  ctx.textAlign = 'center';
  ctx.fillText(String(car.gear), 213, 73);

  rig.dashTexture.needsUpdate = true;
}

/**
 * Sync a CarVisualRig to the current CarState using its exact interpolated pose.
 */
export function updateCarVisualRig(
  rig: CarVisualRig,
  car: CarState,
  pose: InterpolatedCarPose,
  isCockpitView: boolean,
  speedUnit: 'kmh' | 'mph',
  nowMs: number,
): void {
  rig.root.position.set(pose.pos.x, pose.pos.y, pose.pos.z);

  // Basis matrix: +X = right, +Y = up, +Z = -forward (so -Z faces forward)
  tempRight.set(pose.right.x, pose.right.y, pose.right.z);
  tempUp.set(pose.up.x, pose.up.y, pose.up.z);
  tempBack.set(-pose.forward.x, -pose.forward.y, -pose.forward.z);
  tempMat4.makeBasis(tempRight, tempUp, tempBack);
  rig.root.quaternion.setFromRotationMatrix(tempMat4);

  // Suspension body roll & pitch
  rig.bodyGroup.rotation.z = pose.bodyRoll;
  rig.bodyGroup.rotation.x = pose.bodyPitch;

  // Altitude-reactive grounded contact shadow (projects down to road during crest jumps!)
  const alt = Math.max(0, car.yOffset);
  rig.shadowMesh.position.y = Math.max(-4.5, 0.04 - alt);
  const shadowScale = Math.max(0.54, 1.0 - alt * 0.14);
  rig.shadowMesh.scale.set(shadowScale, 1, shadowScale);
  const shadowMat = rig.shadowMesh.material as THREE.MeshBasicMaterial;
  shadowMat.opacity = Math.max(0.2, Math.min(1.0, 1.0 - alt * 0.45));

  // Toggle exterior vs cockpit interior cleanly for the active player camera
  rig.exteriorGroup.visible = !isCockpitView;
  rig.cockpitGroup.visible = isCockpitView;

  // Steering & wheel spin
  const steerAngle = car.steerVisual * 0.42;
  for (const fw of rig.frontWheels) {
    fw.rotation.y = steerAngle;
  }
  for (const w of rig.allWheelMeshes) {
    w.rotation.x = -pose.wheelSpin;
  }

  // HDR Kawase bloom-ready dynamic brake light glow!
  if (car.braking) {
    rig.brakeLightMat.uniforms.uEmissive.value.setRGB(2.4, 0.25, 0.15);
  } else {
    rig.brakeLightMat.uniforms.uEmissive.value.setRGB(0.45, 0.04, 0.04);
  }

  // Dual-layer glowing exhaust boost flames (outer cyan/gold + inner white-hot core shimmer!)
  const boosting = car.boostTimer > 0 && !isCockpitView;
  for (let i = 0; i < rig.boostFlames.length; i++) {
    const f = rig.boostFlames[i];
    f.visible = boosting;
    if (boosting) {
      const boostFade = Math.min(1.0, car.boostTimer * 3.5);
      const lenPulse =
        (0.95 + Math.sin(nowMs * 0.075 + i * 1.9) * 0.38) * (0.55 + 0.65 * boostFade);
      const widPulse = 0.88 + Math.cos(nowMs * 0.09 + i) * 0.16;
      f.scale.set(widPulse, widPulse, lenPulse);
      const core = f.children[0];
      if (core) {
        const corePulse = 0.88 + Math.sin(nowMs * 0.13 + i * 2.7) * 0.22;
        core.scale.set(1, 1, corePulse);
      }
    }
  }

  // Live Cockpit wheel rotation + steering-wheel redline LEDs + 30 Hz diegetic telemetry dash
  if (isCockpitView) {
    updateCockpitTelemetry(rig, car, speedUnit, nowMs);
  }
}

// ============================================================================
// Sculpted Holographic Ghost Car Rig (Time Attack & Imported Ghost Codes)
// ============================================================================

export interface GhostVisualRig {
  root: THREE.Group;
  frontWheels: THREE.Group[];
  labelSprite: THREE.Sprite;
  dispose: () => void;
}

/**
 * Build a translucent sculpted holographic ghost car rig matching the real archetype
 * silhouette, complete with wireframe edge overlay and floating nameplate sprite.
 */
export function buildGhostCarRig(
  archetype: ChassisArchetype,
  label: string,
  accentHex = '#00f5ff',
): GhostVisualRig {
  const hero = resolveHeroArchetype(archetype);
  const layout = getArchetypeLayout(hero);

  const root = new THREE.Group();
  const disposables: Array<{ dispose: () => void }> = [];

  const bodyMat = new THREE.MeshBasicMaterial({
    color: accentHex,
    transparent: true,
    opacity: 0.3,
    depthWrite: false,
  });
  const wireMat = new THREE.MeshBasicMaterial({
    color: '#ffffff',
    transparent: true,
    opacity: 0.48,
    wireframe: true,
    depthWrite: false,
  });
  const wheelMat = new THREE.MeshBasicMaterial({
    color: accentHex,
    transparent: true,
    opacity: 0.42,
    depthWrite: false,
  });
  disposables.push(bodyMat, wireMat, wheelMat);

  // Batch sculpted silhouette into 1 translucent shell mesh + 1 wireframe overlay mesh
  const holoBatch = new CarMeshBatcher();
  if (hero === 'formula') {
    holoBatch.tapered(
      {
        zFront: -2.26,
        zBack: -0.52,
        yBottomFront: 0.21,
        yBottomBack: 0.2,
        wBottomFront: 0.2,
        wBottomBack: 0.68,
        yTopFront: 0.33,
        yTopBack: 0.66,
        wTopFront: 0.14,
        wTopBack: 0.54,
      },
      bodyMat,
    );
    holoBatch.tapered(
      {
        zFront: -0.52,
        zBack: 1.88,
        yBottomFront: 0.2,
        yBottomBack: 0.24,
        wBottomFront: 1.56,
        wBottomBack: 0.68,
        yTopFront: 0.66,
        yTopBack: 0.58,
        wTopFront: 1.24,
        wTopBack: 0.42,
      },
      bodyMat,
    );
    holoBatch.box(1.96, 0.08, 0.44, 0, 0.22, -2.06, bodyMat);
    holoBatch.box(1.74, 0.08, 0.42, 0, 1.06, 1.88, bodyMat, 0.18);
  } else if (hero === 'classicgp') {
    holoBatch.loft(
      [
        { z: -2.32, yCenter: 0.45, rx: 0.22, ry: 0.18 },
        { z: -1.3, yCenter: 0.49, rx: 0.42, ry: 0.27 },
        { z: 0.15, yCenter: 0.54, rx: 0.47, ry: 0.31 },
        { z: 1.48, yCenter: 0.54, rx: 0.38, ry: 0.27 },
        { z: 2.18, yCenter: 0.52, rx: 0.22, ry: 0.19 },
      ],
      8,
      bodyMat,
    );
  } else if (hero === 'raidtruck') {
    holoBatch.tapered(
      {
        zFront: -2.14,
        zBack: 2.16,
        yBottomFront: 0.68,
        yBottomBack: 0.72,
        wBottomFront: 1.92,
        wBottomBack: 1.98,
        yTopFront: 1.12,
        yTopBack: 1.24,
        wTopFront: 1.74,
        wTopBack: 1.82,
      },
      bodyMat,
    );
    holoBatch.tapered(
      {
        zFront: -0.96,
        zBack: 0.56,
        yBottomFront: 1.22,
        yBottomBack: 1.24,
        wBottomFront: 1.66,
        wBottomBack: 1.68,
        yTopFront: 1.78,
        yTopBack: 1.78,
        wTopFront: 1.44,
        wTopBack: 1.46,
        zTopFront: -0.44,
        zTopBack: 0.46,
      },
      bodyMat,
    );
  } else if (hero === 'kei') {
    holoBatch.profile(
      [
        [-1.62, 0.24],
        [1.6, 0.25],
        [1.6, 0.78],
        [-0.64, 0.78],
        [-1.38, 0.64],
        [-1.62, 0.44],
      ],
      1.54,
      bodyMat,
    );
    holoBatch.tapered(
      {
        zFront: -0.68,
        zBack: 1.48,
        yBottomFront: 0.76,
        yBottomBack: 0.78,
        wBottomFront: 1.36,
        wBottomBack: 1.32,
        yTopFront: 1.28,
        yTopBack: 1.28,
        wTopFront: 1.14,
        wTopBack: 1.12,
        zTopFront: -0.16,
        zTopBack: 0.96,
      },
      bodyMat,
    );
    holoBatch.box(1.62, 0.07, 0.34, 0, 1.32, 1.54, bodyMat, 0.14);
  } else if (hero === 'prototype' || hero === 'hyperev') {
    holoBatch.profile(
      [
        [-2.32, 0.22],
        [2.28, 0.26],
        [2.28, 0.78],
        [1.1, 0.8],
        [-0.86, 0.7],
        [-1.96, 0.5],
        [-2.32, 0.34],
      ],
      1.98,
      bodyMat,
    );
    holoBatch.tapered(
      {
        zFront: -0.96,
        zBack: 1.06,
        yBottomFront: 0.62,
        yBottomBack: 0.68,
        wBottomFront: 1.24,
        wBottomBack: 1.14,
        yTopFront: 1.08,
        yTopBack: 1.08,
        wTopFront: 0.92,
        wTopBack: 0.8,
        zTopFront: -0.24,
        zTopBack: 0.4,
      },
      bodyMat,
    );
    holoBatch.box(2.02, 0.08, 0.42, 0, 1.06, 2.12, bodyMat, 0.12);
  } else if (hero === 'canam') {
    holoBatch.tapered(
      {
        zFront: -2.2,
        zBack: 2.14,
        yBottomFront: 0.22,
        yBottomBack: 0.24,
        wBottomFront: 1.98,
        wBottomBack: 2.08,
        yTopFront: 0.42,
        yTopBack: 0.72,
        wTopFront: 1.84,
        wTopBack: 1.96,
      },
      bodyMat,
    );
    holoBatch.box(2.16, 0.09, 0.54, 0, 1.52, 1.84, bodyMat, 0.15);
  } else {
    // Sleek sculpted GT / Tuner / Muscle / Stockcar / Rally wedge silhouette
    holoBatch.profile(
      [
        [-2.2, 0.24],
        [2.16, 0.26],
        [2.18, 0.8],
        [-0.86, 0.78],
        [-1.84, 0.6],
        [-2.2, 0.4],
      ],
      1.94,
      bodyMat,
    );
    holoBatch.tapered(
      {
        zFront: -0.92,
        zBack: 1.46,
        yBottomFront: 0.78,
        yBottomBack: 0.82,
        wBottomFront: 1.54,
        wBottomBack: 1.48,
        yTopFront: 1.24,
        yTopBack: 1.24,
        wTopFront: 1.22,
        wTopBack: 1.18,
        zTopFront: -0.22,
        zTopBack: 0.56,
      },
      bodyMat,
    );
    if (hero !== 'stockcar' && hero !== 'muscle') {
      holoBatch.box(1.94, 0.07, 0.38, 0, 1.18, 1.92, bodyMat, 0.1);
    }
  }

  const holoGroup = new THREE.Group();
  holoBatch.flush(holoGroup);
  for (const child of holoGroup.children) {
    if (child instanceof THREE.Mesh) {
      disposables.push(child.geometry);
      root.add(new THREE.Mesh(child.geometry, bodyMat));
      root.add(new THREE.Mesh(child.geometry, wireMat));
    }
  }

  const frontWheels: THREE.Group[] = [];
  for (const wc of layout.wheels) {
    const wheelGeo = new THREE.CylinderGeometry(wc.r, wc.r, wc.w, 10);
    wheelGeo.rotateZ(Math.PI / 2);
    disposables.push(wheelGeo);
    const pivot = new THREE.Group();
    pivot.position.set(wc.x, wc.y, wc.z);
    pivot.add(new THREE.Mesh(wheelGeo, wheelMat));
    root.add(pivot);
    if (wc.front) frontWheels.push(pivot);
  }

  // Floating nameplate sprite above ghost car
  const c = document.createElement('canvas');
  c.width = 256;
  c.height = 64;
  const ctx = c.getContext('2d');
  if (ctx) {
    ctx.fillStyle = 'rgba(5, 14, 34, 0.82)';
    ctx.fillRect(6, 10, 244, 44);
    ctx.strokeStyle = accentHex;
    ctx.lineWidth = 3;
    ctx.strokeRect(6, 10, 244, 44);
    ctx.fillStyle = '#ffffff';
    ctx.font = 'bold 24px monospace';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(label.slice(0, 16).toUpperCase(), 128, 33);
  }
  const spriteTex = new THREE.CanvasTexture(c);
  const spriteMat = new THREE.SpriteMaterial({
    map: spriteTex,
    transparent: true,
    depthTest: false,
  });
  const labelSprite = new THREE.Sprite(spriteMat);
  labelSprite.position.set(0, 2.35, 0);
  labelSprite.scale.set(3.4, 0.85, 1);
  root.add(labelSprite);
  disposables.push(spriteTex, spriteMat);

  return {
    root,
    frontWheels,
    labelSprite,
    dispose: () => {
      for (const d of disposables) d.dispose();
    },
  };
}

export function updateGhostVisualRig(
  rig: GhostVisualRig,
  pose: {
    pos: { x: number; y: number; z: number };
    forward: { x: number; y: number; z: number };
    right: { x: number; y: number; z: number };
    up: { x: number; y: number; z: number };
    steer: number;
  },
): void {
  rig.root.position.set(pose.pos.x, pose.pos.y, pose.pos.z);
  tempRight.set(pose.right.x, pose.right.y, pose.right.z);
  tempUp.set(pose.up.x, pose.up.y, pose.up.z);
  tempBack.set(-pose.forward.x, -pose.forward.y, -pose.forward.z);
  tempMat4.makeBasis(tempRight, tempUp, tempBack);
  rig.root.quaternion.setFromRotationMatrix(tempMat4);
  for (const fw of rig.frontWheels) {
    fw.rotation.y = pose.steer * 0.42;
  }
}
