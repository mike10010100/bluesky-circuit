import * as THREE from 'three';
import type { SplineSample, TrackSpline } from '../../sim/spline';
import type { TrackThemePalette } from '../../sim/types';

export type Disposable = { dispose: () => void };
export type AnimatedProp = { obj: THREE.Object3D; update: (t: number) => void };

export interface TerrainField {
  cx: number;
  cz: number;
  sampleY: (x: number, z: number) => number;
  isClearOfTrack: (x: number, z: number, pad: number) => boolean;
  isClearOfExclusions: (x: number, z: number, pad: number) => boolean;
  isClearOfNonLocalTrack: (
    x: number,
    z: number,
    pad: number,
    localS: number,
    ignoreWindowM?: number,
  ) => boolean;
  isClearOfNonLocalTrack3D: (
    x: number,
    z: number,
    pad: number,
    yMin: number,
    yMax: number,
    localS: number,
    ignoreWindowM?: number,
  ) => boolean;
  minTrackDist: (x: number, z: number) => number;
  addExclusionZone: (x: number, z: number, r: number) => void;
}

export interface SceneryContext {
  group: THREE.Group;
  spline: TrackSpline;
  theme: TrackThemePalette;
  terrain: TerrainField;
  occupiedArchS: number[];
  disposables: Disposable[];
  animatedProps: AnimatedProp[];
  rng: () => number;
  dummy: THREE.Object3D;
  colorTmp: THREE.Color;
  waterY: number;
}

/** Deterministic Mulberry32 PRNG for reproducible trackside scenery placement. */
export function createTrackRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    const mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    const scrambled = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((scrambled ^ (scrambled >>> 14)) >>> 0) / 4294967296;
  };
}

export function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

export function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = clamp((x - edge0) / (edge1 - edge0), 0, 1);
  return t * t * (3 - 2 * t);
}

/**
 * Browser-safe CanvasTexture helper (gracefully returns a 1x1 DataTexture in headless Node checks).
 */
export function createCanvasTexture(
  width: number,
  height: number,
  draw: (ctx: CanvasRenderingContext2D, w: number, h: number) => void,
): THREE.Texture {
  if (typeof document === 'undefined') {
    const data = new Uint8Array([255, 255, 255, 255]);
    const fallback = new THREE.DataTexture(data, 1, 1);
    fallback.needsUpdate = true;
    return fallback;
  }
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (ctx) draw(ctx, width, height);
  const tex = new THREE.CanvasTexture(canvas);
  tex.anisotropy = 4;
  tex.needsUpdate = true;
  return tex;
}

/**
 * Attach a uniform vertex color attribute to a BufferGeometry for low-draw-call merged props.
 */
export function paintGeometry(
  geo: THREE.BufferGeometry,
  colorHex: string | number,
): THREE.BufferGeometry {
  const count = geo.attributes.position.count;
  const c = new THREE.Color(colorHex);
  const colors = new Float32Array(count * 3);
  for (let i = 0; i < count; i++) {
    colors[i * 3] = c.r;
    colors[i * 3 + 1] = c.g;
    colors[i * 3 + 2] = c.b;
  }
  geo.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  return geo;
}

/**
 * Attach a vertical gradient vertex color attribute to a BufferGeometry.
 */
export function paintGeometryGradient(
  geo: THREE.BufferGeometry,
  bottomHex: string | number,
  topHex: string | number,
  yMin: number,
  yMax: number,
): THREE.BufferGeometry {
  const pos = geo.attributes.position;
  const cBot = new THREE.Color(bottomHex);
  const cTop = new THREE.Color(topHex);
  const tmp = new THREE.Color();
  const colors = new Float32Array(pos.count * 3);
  const span = Math.max(1e-4, yMax - yMin);
  for (let i = 0; i < pos.count; i++) {
    const t = clamp((pos.getY(i) - yMin) / span, 0, 1);
    tmp.copy(cBot).lerp(cTop, t);
    colors[i * 3] = tmp.r;
    colors[i * 3 + 1] = tmp.g;
    colors[i * 3 + 2] = tmp.b;
  }
  geo.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  return geo;
}

function copyVec3Attribute(
  attr: THREE.BufferAttribute | THREE.InterleavedBufferAttribute,
  target: Float32Array,
  vOff: number,
  vCount: number,
): void {
  for (let i = 0; i < vCount; i++) {
    const vi = (vOff + i) * 3;
    target[vi] = attr.getX(i);
    target[vi + 1] = attr.getY(i);
    target[vi + 2] = attr.getZ(i);
  }
}

function copyOptionalUvAttribute(
  uvAttr: THREE.BufferAttribute | THREE.InterleavedBufferAttribute | undefined,
  uvs: Float32Array,
  vOff: number,
  vCount: number,
): void {
  for (let i = 0; i < vCount; i++) {
    const ui = (vOff + i) * 2;
    if (uvAttr) {
      uvs[ui] = uvAttr.getX(i);
      uvs[ui + 1] = uvAttr.getY(i);
    } else {
      uvs[ui] = 0;
      uvs[ui + 1] = 0;
    }
  }
}

function copyOptionalColorAttribute(
  colAttr: THREE.BufferAttribute | THREE.InterleavedBufferAttribute | undefined,
  colors: Float32Array,
  vOff: number,
  vCount: number,
): void {
  for (let i = 0; i < vCount; i++) {
    const ci = (vOff + i) * 3;
    if (colAttr) {
      colors[ci] = colAttr.getX(i);
      colors[ci + 1] = colAttr.getY(i);
      colors[ci + 2] = colAttr.getZ(i);
    } else {
      colors[ci] = 1;
      colors[ci + 1] = 1;
      colors[ci + 2] = 1;
    }
  }
}

function copyGeometryIndices(
  g: THREE.BufferGeometry,
  indices: Uint32Array,
  vOff: number,
  iOff: number,
  vCount: number,
): number {
  if (g.index) {
    const idxAttr = g.index;
    for (let i = 0; i < idxAttr.count; i++) {
      indices[iOff + i] = idxAttr.getX(i) + vOff;
    }
    return iOff + idxAttr.count;
  }
  for (let i = 0; i < vCount; i++) {
    indices[iOff + i] = vOff + i;
  }
  return iOff + vCount;
}

function inspectGeometryBatch(geos: THREE.BufferGeometry[]): {
  totalVerts: number;
  totalIndices: number;
  hasColor: boolean;
  hasUv: boolean;
  hasNormal: boolean;
} {
  let totalVerts = 0;
  let totalIndices = 0;
  let hasColor = false;
  let hasUv = false;
  let hasNormal = true;

  for (const g of geos) {
    const vCount = g.attributes.position.count;
    totalVerts += vCount;
    totalIndices += g.index ? g.index.count : vCount;
    if (g.attributes.color) hasColor = true;
    if (g.attributes.uv) hasUv = true;
    if (!g.attributes.normal) hasNormal = false;
  }

  return { totalVerts, totalIndices, hasColor, hasUv, hasNormal };
}

/**
 * Merge multiple BufferGeometries (indexed or non-indexed) into a single BufferGeometry.
 * Preserves position, optional normal, optional uv, and optional vertex color attributes.
 */
export function mergeGeometries(
  geos: THREE.BufferGeometry[],
  disposeInputs = true,
): THREE.BufferGeometry {
  const { totalVerts, totalIndices, hasColor, hasUv, hasNormal } = inspectGeometryBatch(geos);

  const positions = new Float32Array(totalVerts * 3);
  const normals = hasNormal ? new Float32Array(totalVerts * 3) : null;
  const uvs = hasUv ? new Float32Array(totalVerts * 2) : null;
  const colors = hasColor ? new Float32Array(totalVerts * 3) : null;
  const indices = new Uint32Array(totalIndices);

  let vOff = 0;
  let iOff = 0;

  for (const g of geos) {
    const posAttr = g.attributes.position;
    const vCount = posAttr.count;
    copyVec3Attribute(posAttr, positions, vOff, vCount);
    if (normals && g.attributes.normal) {
      copyVec3Attribute(g.attributes.normal, normals, vOff, vCount);
    }
    if (uvs) copyOptionalUvAttribute(g.attributes.uv, uvs, vOff, vCount);
    if (colors) copyOptionalColorAttribute(g.attributes.color, colors, vOff, vCount);
    iOff = copyGeometryIndices(g, indices, vOff, iOff, vCount);
    vOff += vCount;
    if (disposeInputs) g.dispose();
  }

  const merged = new THREE.BufferGeometry();
  merged.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  if (normals) merged.setAttribute('normal', new THREE.BufferAttribute(normals, 3));
  if (uvs) merged.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
  if (colors) merged.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  merged.setIndex(new THREE.BufferAttribute(indices, 1));
  return merged;
}

export function addTrackQuad(
  posArr: number[],
  idxArr: number[],
  p0: THREE.Vector3,
  p1: THREE.Vector3,
  p2: THREE.Vector3,
  p3: THREE.Vector3,
  colArr?: number[],
  color?: THREE.Color,
): void {
  const base = posArr.length / 3;
  posArr.push(p0.x, p0.y, p0.z, p1.x, p1.y, p1.z, p2.x, p2.y, p2.z, p3.x, p3.y, p3.z);
  if (colArr && color) {
    for (let k = 0; k < 4; k++) colArr.push(color.r, color.g, color.b);
  }
  idxArr.push(base, base + 1, base + 2, base + 1, base + 3, base + 2);
}

export function sampleOffsetPoint(smp: SplineSample, d: number, yOff: number): THREE.Vector3 {
  return new THREE.Vector3(
    smp.pos.x + smp.right.x * d + smp.up.x * yOff,
    smp.pos.y + smp.right.y * d + smp.up.y * yOff,
    smp.pos.z + smp.right.z * d + smp.up.z * yOff,
  );
}

export function makeTrackBasisQuaternion(
  smp: SplineSample,
  basisMat = new THREE.Matrix4(),
  target = new THREE.Quaternion(),
): THREE.Quaternion {
  basisMat.makeBasis(
    new THREE.Vector3(smp.right.x, smp.right.y, smp.right.z),
    new THREE.Vector3(smp.up.x, smp.up.y, smp.up.z),
    new THREE.Vector3(-smp.tangent.x, -smp.tangent.y, -smp.tangent.z),
  );
  return target.setFromRotationMatrix(basisMat);
}

export function hasArchSConflict(
  spline: TrackSpline,
  occupiedArchS: number[],
  sCand: number,
  minSpacing: number,
): boolean {
  for (const occ of occupiedArchS) {
    if (Math.abs(spline.deltaS(occ, sCand)) < minSpacing) return true;
  }
  return false;
}

export interface OverheadArchClearanceOpts {
  pad: number;
  legMinYOff: number;
  legMaxYOff: number;
  centerMinYOff: number;
  centerMaxYOff: number;
  localS: number;
  ignoreWindowM?: number;
}

/**
 * Verify left leg, right leg, and overhead span of an arch straddling the outer barrier cap
 * are clear of non-local roadways in 3D (e.g. figure-8 overpasses or spiral switchbacks).
 */
export function isOverheadArchClear3D(
  smp: SplineSample,
  halfSpan: number,
  terrain: TerrainField,
  opts: OverheadArchClearanceOpts,
): boolean {
  const lx = smp.pos.x - smp.right.x * halfSpan;
  const lz = smp.pos.z - smp.right.z * halfSpan;
  const rx = smp.pos.x + smp.right.x * halfSpan;
  const rz = smp.pos.z + smp.right.z * halfSpan;
  const lDeckY = smp.pos.y - smp.right.y * halfSpan;
  const rDeckY = smp.pos.y + smp.right.y * halfSpan;
  const win = opts.ignoreWindowM ?? 40;
  return (
    terrain.isClearOfNonLocalTrack3D(
      lx,
      lz,
      opts.pad,
      lDeckY + opts.legMinYOff,
      lDeckY + opts.legMaxYOff,
      opts.localS,
      win,
    ) &&
    terrain.isClearOfNonLocalTrack3D(
      rx,
      rz,
      opts.pad,
      rDeckY + opts.legMinYOff,
      rDeckY + opts.legMaxYOff,
      opts.localS,
      win,
    ) &&
    terrain.isClearOfNonLocalTrack3D(
      smp.pos.x,
      smp.pos.z,
      opts.pad,
      smp.pos.y + opts.centerMinYOff,
      smp.pos.y + opts.centerMaxYOff,
      opts.localS,
      win,
    )
  );
}

/**
 * Append left and right gantry leg transforms rooted to ground on terrain roads or bolted
 * flush onto the outer concrete parapet on elevated viaducts.
 */
export function appendOverheadArchLegs(
  smp: SplineSample,
  halfSpan: number,
  terrain: TerrainField,
  waterY: number,
  topRel: number,
  elevatedBotRel: number,
  q: THREE.Quaternion,
  dummy: THREE.Object3D,
  legMatrices: THREE.Matrix4[],
): void {
  for (const side of [-1, 1]) {
    const d = side * halfSpan;
    const px = smp.pos.x + smp.right.x * d;
    const pz = smp.pos.z + smp.right.z * d;
    const deckY = smp.pos.y + smp.right.y * d;
    const localGround = Math.min(terrain.sampleY(px, pz), waterY);
    const botRel =
      deckY - localGround <= 5.5
        ? -(deckY - localGround) / Math.max(0.82, smp.up.y) - 1.2
        : elevatedBotRel;
    const legH = topRel - botRel;
    const midRel = botRel + legH * 0.5;
    dummy.position.set(
      smp.pos.x + smp.right.x * d + smp.up.x * midRel,
      smp.pos.y + smp.right.y * d + smp.up.y * midRel,
      smp.pos.z + smp.right.z * d + smp.up.z * midRel,
    );
    dummy.quaternion.copy(q);
    dummy.scale.set(1, legH, 1);
    dummy.updateMatrix();
    legMatrices.push(dummy.matrix.clone());
  }
}
