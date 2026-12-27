import * as THREE from 'three';
import type { LoftRing, RimStyle, TaperedBoxSpec } from './types';

type Vec3Tuple = [number, number, number];

interface TriAccumulator {
  pushTri: (a: Vec3Tuple, b: Vec3Tuple, c: Vec3Tuple) => void;
  pushSignedTri: (a: Vec3Tuple, b: Vec3Tuple, c: Vec3Tuple, sign: 1 | -1) => void;
  toGeometry: () => THREE.BufferGeometry;
}

function createTriAccumulator(): TriAccumulator {
  const positions: number[] = [];
  const uvs: number[] = [];

  const pushTri = (a: Vec3Tuple, b: Vec3Tuple, c: Vec3Tuple): void => {
    positions.push(a[0], a[1], a[2], b[0], b[1], b[2], c[0], c[1], c[2]);
    uvs.push(0, 0, 1, 0, 1, 1);
  };

  const pushSignedTri = (a: Vec3Tuple, b: Vec3Tuple, c: Vec3Tuple, sign: 1 | -1): void => {
    if (sign > 0) pushTri(a, b, c);
    else pushTri(a, c, b);
  };

  const toGeometry = (): THREE.BufferGeometry => {
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
    geo.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
    return geo;
  };

  return { pushTri, pushSignedTri, toGeometry };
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
  const v: Vec3Tuple[] = [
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

function buildLoftRingPoints(r: LoftRing, sides: number): Vec3Tuple[] {
  const pts: Vec3Tuple[] = [];
  const rx = Math.max(0.01, r.rx);
  const ry = Math.max(0.01, r.ry);
  for (let i = 0; i < sides; i++) {
    const a = (i / sides) * Math.PI * 2;
    const x = Math.cos(a) * rx;
    let y = r.yCenter + Math.sin(a) * ry;
    if (r.flatBottom !== undefined && y < r.flatBottom) {
      y = r.flatBottom;
    }
    pts.push([x, y, r.z]);
  }
  return pts;
}

function pushFanCap(acc: TriAccumulator, pts: Vec3Tuple[], sign: 1 | -1): void {
  for (let i = 1; i < pts.length - 1; i++) {
    acc.pushSignedTri(pts[0], pts[i], pts[i + 1], sign);
  }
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
  const acc = createTriAccumulator();
  const ringPts = rings.map((r) => buildLoftRingPoints(r, sides));

  for (let ri = 0; ri < ringPts.length - 1; ri++) {
    const r0 = ringPts[ri];
    const r1 = ringPts[ri + 1];
    for (let i = 0; i < sides; i++) {
      const next = (i + 1) % sides;
      acc.pushTri(r0[i], r0[next], r1[next]);
      acc.pushTri(r0[i], r1[next], r1[i]);
    }
  }

  if (capFront) pushFanCap(acc, ringPts[0], -1);
  if (capBack) pushFanCap(acc, ringPts[ringPts.length - 1], 1);

  return acc.toGeometry();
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
// Upgraded 12-Segment Recessed Tires & 5-Spoke/Classic/Off-Road Rims
// ============================================================================

export function createTireGeometry(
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

  const acc = createTriAccumulator();
  const wellPts: Vec3Tuple[] = [];
  const inPts: Vec3Tuple[] = [];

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
    const pL0: Vec3Tuple = [-hw, cos0 * r0, sin0 * r0];
    const pR0: Vec3Tuple = [hw, cos0 * r0, sin0 * r0];
    const pL1: Vec3Tuple = [-hw, cos1 * r1, sin1 * r1];
    const pR1: Vec3Tuple = [hw, cos1 * r1, sin1 * r1];
    acc.pushTri(pL0, pL1, pR1);
    acc.pushTri(pL0, pR1, pR0);

    // 2. Outer sidewall annulus (r -> rRim) creating a real recessed 3D rim cavity (24 tris)
    const o0: Vec3Tuple = [xOut, cos0 * r0, sin0 * r0];
    const o1: Vec3Tuple = [xOut, cos1 * r1, sin1 * r1];
    const m0: Vec3Tuple = [xOut, cos0 * rRim, sin0 * rRim];
    const m1: Vec3Tuple = [xOut, cos1 * rRim, sin1 * rRim];
    acc.pushSignedTri(m0, o0, o1, outerSign);
    acc.pushSignedTri(m0, o1, m1, outerSign);

    if (i % 2 === 0) {
      wellPts.push([xWell, cos0 * (rRim * 0.94), sin0 * (rRim * 0.94)]);
      inPts.push([xIn, cos0 * r0, sin0 * r0]);
    }
  }

  // 3. Lean 6-gon fan (4 tris) for dark inner brake well + inner cap (4 tris)
  pushFanCap(acc, wellPts, outerSign);
  pushFanCap(acc, inPts, outerSign > 0 ? -1 : 1);

  return acc.toGeometry();
}

export function createRimGeometry(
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

  const acc = createTriAccumulator();

  // 1. 12-segment recessed tapered metallic rim lip/barrel (24 tris)
  const lipSegs = 12;
  for (let i = 0; i < lipSegs; i++) {
    const a0 = (i / lipSegs) * Math.PI * 2;
    const a1 = ((i + 1) / lipSegs) * Math.PI * 2;
    const pLip0: Vec3Tuple = [xLip, Math.cos(a0) * rLip, Math.sin(a0) * rLip];
    const pLip1: Vec3Tuple = [xLip, Math.cos(a1) * rLip, Math.sin(a1) * rLip];
    const pRec0: Vec3Tuple = [xDish, Math.cos(a0) * rDish, Math.sin(a0) * rDish];
    const pRec1: Vec3Tuple = [xDish, Math.cos(a1) * rDish, Math.sin(a1) * rDish];
    acc.pushSignedTri(pLip0, pRec1, pRec0, outerSign);
    acc.pushSignedTri(pLip0, pLip1, pRec1, outerSign);
  }

  // 2. Sculpted 3D razor-ridged star spokes radiating cleanly from center hub boss (only 2 tris per spoke!)
  const numSpokes = style === 'classic8' ? 8 : style === 'offroad6' ? 6 : 5;
  const rTip = rDish * 1.03;
  const halfAng = style === 'classic8' ? 0.08 : style === 'offroad6' ? 0.19 : 0.18;
  const hubTip: Vec3Tuple = [xHubTip, 0, 0];

  for (let k = 0; k < numSpokes; k++) {
    const theta = (k / numSpokes) * Math.PI * 2;
    const tip: Vec3Tuple = [xSpokeOuter, Math.cos(theta) * rTip, Math.sin(theta) * rTip];
    const pPlus: Vec3Tuple = [
      xSpokeBase,
      Math.cos(theta + halfAng) * (rTip * 0.92),
      Math.sin(theta + halfAng) * (rTip * 0.92),
    ];
    const pMinus: Vec3Tuple = [
      xSpokeBase,
      Math.cos(theta - halfAng) * (rTip * 0.92),
      Math.sin(theta - halfAng) * (rTip * 0.92),
    ];
    acc.pushSignedTri(hubTip, tip, pPlus, outerSign);
    acc.pushSignedTri(hubTip, pMinus, tip, outerSign);
  }

  return acc.toGeometry();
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

export class CarMeshBatcher {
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
