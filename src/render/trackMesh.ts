import * as THREE from 'three';
import { TRACK_THEMES } from '../content/tracks';
import { TrackSpline } from '../sim/spline';
import {
  evalTunnelFactorAtFrac,
  getChasmGapAtFrac,
  getDrawbridgeAtFrac,
} from '../sim/stuntFeatures';
import type { TrackThemeId, TrackThemePalette } from '../sim/types';
import {
  createArcadeFacetMaterial,
  createBuildingWindowMaterial,
  createRoadShaderMaterial,
  createSkyDomeMaterial,
  createWaterShaderMaterial,
} from './shaders';
import { buildStuntTrackVisuals, type StuntSceneController } from './stuntMesh';

export interface BuiltTrackScene {
  group: THREE.Group;
  skyMesh: THREE.Mesh;
  skyMaterial: THREE.ShaderMaterial;
  startLightMats: THREE.ShaderMaterial[];
  animatedProps: Array<{ obj: THREE.Object3D; update: (t: number) => void }>;
  stuntController?: StuntSceneController;
  dispose: () => void;
}

interface TerrainField {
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

// Deterministic fast PRNG for reproducible trackside scenery placement
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = clamp((x - edge0) / (edge1 - edge0), 0, 1);
  return t * t * (3 - 2 * t);
}

/**
 * Browser-safe CanvasTexture helper (gracefully returns a 1x1 DataTexture in headless Node checks).
 */
function createCanvasTexture(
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
function paintGeometry(geo: THREE.BufferGeometry, colorHex: string | number): THREE.BufferGeometry {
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
function paintGeometryGradient(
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

/**
 * Merge multiple BufferGeometries (indexed or non-indexed) into a single BufferGeometry.
 * Preserves position, optional normal, optional uv, and optional vertex color attributes.
 */
function mergeGeometries(geos: THREE.BufferGeometry[], disposeInputs = true): THREE.BufferGeometry {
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
    for (let i = 0; i < vCount; i++) {
      const vi = (vOff + i) * 3;
      positions[vi] = posAttr.getX(i);
      positions[vi + 1] = posAttr.getY(i);
      positions[vi + 2] = posAttr.getZ(i);
    }

    if (normals && g.attributes.normal) {
      const nAttr = g.attributes.normal;
      for (let i = 0; i < vCount; i++) {
        const vi = (vOff + i) * 3;
        normals[vi] = nAttr.getX(i);
        normals[vi + 1] = nAttr.getY(i);
        normals[vi + 2] = nAttr.getZ(i);
      }
    }

    if (uvs) {
      const uvAttr = g.attributes.uv;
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

    if (colors) {
      const colAttr = g.attributes.color;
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

    if (g.index) {
      const idxAttr = g.index;
      for (let i = 0; i < idxAttr.count; i++) {
        indices[iOff + i] = idxAttr.getX(i) + vOff;
      }
      iOff += idxAttr.count;
    } else {
      for (let i = 0; i < vCount; i++) {
        indices[iOff + i] = vOff + i;
      }
      iOff += vCount;
    }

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

/**
 * Build the complete 3D environment for a TrackSpline using merged ribbon meshes,
 * sculpted track-hugging terrain, animated water, race-day atmosphere, and
 * THREE.InstancedMesh scenery props while staying lean (~36-48 draw calls per track).
 */
export function buildTrackScene(spline: TrackSpline): BuiltTrackScene {
  const theme = TRACK_THEMES[spline.def.theme];
  const group = new THREE.Group();
  const disposables: Array<{ dispose: () => void }> = [];
  const animatedProps: Array<{ obj: THREE.Object3D; update: (t: number) => void }> = [];

  // 1. Procedural Blue-Sky Dome
  const skyGeo = new THREE.SphereGeometry(2400, 28, 18);
  const skyMaterial = createSkyDomeMaterial(theme);
  const skyMesh = new THREE.Mesh(skyGeo, skyMaterial);
  group.add(skyMesh);
  disposables.push(skyGeo, skyMaterial);

  // 2. Road + Integrated Curbs Ribbon (with curvature-driven apex racing line + surface zones)
  const roadGeo = buildRoadRibbonGeometry(spline);
  const surfMode: 0 | 1 | 2 | 3 =
    spline.def.surface === 'gravel'
      ? 1
      : spline.def.surface === 'ice'
        ? 2
        : spline.def.surface === 'mixed'
          ? 3
          : 0;
  const encodeZone = (idx: number): [number, number, number] => {
    const z = spline.def.surfaceZones?.[idx];
    if (!z) return [-1, -1, 0];
    return [z.startFrac, z.endFrac, z.surface === 'gravel' ? 1 : z.surface === 'ice' ? 2 : 0];
  };
  const roadMat = createRoadShaderMaterial(theme, spline.totalLength, {
    mode: surfMode,
    zone0: encodeZone(0),
    zone1: encodeZone(1),
  });
  const roadMesh = new THREE.Mesh(roadGeo, roadMat);
  roadMesh.renderOrder = -2;
  group.add(roadMesh);
  disposables.push(roadGeo, roadMat);

  // 3. Verge / Grass Shoulder + Upgraded Armco Steel Barriers + Night Neon Strips + Bridge Apron
  buildTrackSurroundings(group, spline, theme, disposables);

  // 4. Sculpted 72x72 Track-Hugging Terrain + Animated Shimmering Water + Layered Horizon + Viaduct Piers
  const terrain = buildGroundAndHorizon(group, spline, theme, disposables, animatedProps);

  // 5. Iconic Start/Finish Gantry with 5 Live Countdown Lights
  const occupiedArchS: number[] = [0];
  if (theme.id === 'americana') {
    occupiedArchS.push(spline.totalLength * 0.48);
  }
  const startLightMats = buildStartGantry(group, spline, theme, terrain, disposables);

  // 6. Race-Day Atmosphere: Start/Finish Grandstands + Animated Cheering Crowds
  buildGrandstandsAndCrowds(group, spline, theme, terrain, disposables, animatedProps);

  // 7. 150m/100m/50m Braking Distance Marker Boards + Upgraded Corner Chevrons
  buildSignageAndBrakingBoards(group, spline, theme, terrain, disposables);

  // 8. Overhead Trackside Sponsor / Theme Arches
  buildSponsorArches(group, spline, theme, terrain, occupiedArchS, disposables);

  // 9. Theme-Specific Instanced Architectural & Natural Scenery (All 8 Themes)
  buildThemedScenery(group, spline, theme, terrain, occupiedArchS, disposables, animatedProps);

  // 10. Hyper Stunt Cup 3D Set-Pieces (loops, boost pads, ramps, split islands, tunnels, drawbridges, gates, hazards)
  const stuntController = spline.hasStuntFeatures
    ? buildStuntTrackVisuals(group, spline, theme, disposables)
    : undefined;

  return {
    group,
    skyMesh,
    skyMaterial,
    startLightMats,
    animatedProps,
    stuntController,
    dispose: () => {
      for (const d of disposables) d.dispose();
    },
  };
}

function buildRoadRibbonGeometry(spline: TrackSpline): THREE.BufferGeometry {
  const N = spline.sampleCount;
  const cols = 4; // left curb outer, left asphalt edge, right asphalt edge, right curb outer
  const positions: number[] = [];
  const normals: number[] = [];
  const uvs: number[] = [];
  const curvatures: number[] = [];
  const indices: number[] = [];

  for (let i = 0; i <= N; i++) {
    const smp = spline.samples[i % N];
    const sVal = i === N ? spline.totalLength : smp.s;
    const hw = smp.halfWidth;
    const curbW = 1.85;
    const offsets = [-(hw + curbW), -hw, hw, hw + curbW];
    const uVals = [-1.18, -1.0, 1.0, 1.18];

    for (let c = 0; c < cols; c++) {
      const d = offsets[c];
      const yLift = c === 0 || c === 3 ? 0.06 : 0.02;
      positions.push(
        smp.pos.x + smp.right.x * d + smp.up.x * yLift,
        smp.pos.y + smp.right.y * d + smp.up.y * yLift,
        smp.pos.z + smp.right.z * d + smp.up.z * yLift,
      );
      normals.push(smp.up.x, smp.up.y, smp.up.z);
      uvs.push(uVals[c], sVal);
      curvatures.push(smp.curvature);
    }
  }

  const stuntF = spline.hasStuntFeatures ? spline.def.stuntFeatures : undefined;

  for (let i = 0; i < N; i++) {
    const midFrac = ((i + 0.5) / N) % 1;
    const gap = stuntF ? getChasmGapAtFrac(stuntF, midFrac) : null;
    const db = stuntF ? getDrawbridgeAtFrac(stuntF, midFrac) : null;
    if (gap || db) {
      // Cut open main chasm/drawbridge deck, optionally preserving a narrow side bypass catwalk!
      const bypassSide = gap?.bypassSide ?? db?.bypassSide;
      if (bypassSide) {
        const bw = gap ? (gap.bypassWidth ?? 5.2) : (db?.bypassWidth ?? 5.5);
        const s0 = spline.samples[i];
        const s1 = spline.samples[(i + 1) % N];
        const dL0 = bypassSide === 'left' ? -s0.halfWidth : s0.halfWidth - bw;
        const dR0 = bypassSide === 'left' ? -s0.halfWidth + bw : s0.halfWidth;
        const dL1 = bypassSide === 'left' ? -s1.halfWidth : s1.halfWidth - bw;
        const dR1 = bypassSide === 'left' ? -s1.halfWidth + bw : s1.halfWidth;
        const baseV = positions.length / 3;
        const addV = (smp: typeof s0, d: number, u: number, sVal: number) => {
          positions.push(
            smp.pos.x + smp.right.x * d + smp.up.x * 0.03,
            smp.pos.y + smp.right.y * d + smp.up.y * 0.03,
            smp.pos.z + smp.right.z * d + smp.up.z * 0.03,
          );
          normals.push(smp.up.x, smp.up.y, smp.up.z);
          uvs.push(u, sVal);
          curvatures.push(smp.curvature);
        };
        addV(s0, dL0, -1.0, s0.s);
        addV(s0, dR0, 1.0, s0.s);
        addV(s1, dL1, -1.0, i + 1 === N ? spline.totalLength : s1.s);
        addV(s1, dR1, 1.0, i + 1 === N ? spline.totalLength : s1.s);
        indices.push(baseV, baseV + 1, baseV + 2, baseV + 1, baseV + 3, baseV + 2);
      }
      continue;
    }

    const row0 = i * cols;
    const row1 = (i + 1) * cols;
    for (let c = 0; c < cols - 1; c++) {
      const a = row0 + c;
      const b = row0 + c + 1;
      const d = row1 + c;
      const e = row1 + c + 1;
      indices.push(a, b, d, b, e, d);
    }
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geo.setAttribute('normal', new THREE.Float32BufferAttribute(normals, 3));
  geo.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  geo.setAttribute('aCurvature', new THREE.Float32BufferAttribute(curvatures, 1));
  geo.setIndex(indices);
  return geo;
}

function addTrackQuad(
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

function sampleOffsetPoint(
  smp: TrackSpline['samples'][number],
  d: number,
  yOff: number,
): THREE.Vector3 {
  return new THREE.Vector3(
    smp.pos.x + smp.right.x * d + smp.up.x * yOff,
    smp.pos.y + smp.right.y * d + smp.up.y * yOff,
    smp.pos.z + smp.right.z * d + smp.up.z * yOff,
  );
}

interface BarrierSegmentColors {
  plinthCol: THREE.Color;
  steelLo: THREE.Color;
  steelHi: THREE.Color;
  barA: THREE.Color;
  wallAccent: THREE.Color;
}

function appendBarrierPairSegment(
  bPos: number[],
  bCol: number[],
  bIdx: number[],
  s0: TrackSpline['samples'][number],
  s1: TrackSpline['samples'][number],
  wall0: number,
  wall1: number,
  wallH: number,
  wallT: number,
  stripe: boolean,
  colors: BarrierSegmentColors,
): void {
  const plinthH = 0.56;
  const railLoY0 = 0.62;
  const railLoY1 = 0.92;
  const railHiY0 = 1.0;
  const railHiY1 = wallH;
  const railOut = 0.14; // proud sculpted steel guardrail beam
  const lowerBandCol = stripe ? colors.steelHi : colors.wallAccent;

  // LEFT BARRIER: concrete base plinth + twin sculpted steel Armco bands + top rail
  addTrackQuad(
    bPos,
    bIdx,
    sampleOffsetPoint(s0, -wall0 + 0.1, 0),
    sampleOffsetPoint(s0, -wall0, plinthH),
    sampleOffsetPoint(s1, -wall1 + 0.1, 0),
    sampleOffsetPoint(s1, -wall1, plinthH),
    bCol,
    colors.plinthCol,
  );
  addTrackQuad(
    bPos,
    bIdx,
    sampleOffsetPoint(s0, -wall0, plinthH),
    sampleOffsetPoint(s0, -wall0 + railOut, railLoY0),
    sampleOffsetPoint(s1, -wall1, plinthH),
    sampleOffsetPoint(s1, -wall1 + railOut, railLoY0),
    bCol,
    colors.steelLo,
  );
  addTrackQuad(
    bPos,
    bIdx,
    sampleOffsetPoint(s0, -wall0 + railOut, railLoY0),
    sampleOffsetPoint(s0, -wall0 + railOut, railLoY1),
    sampleOffsetPoint(s1, -wall1 + railOut, railLoY0),
    sampleOffsetPoint(s1, -wall1 + railOut, railLoY1),
    bCol,
    lowerBandCol,
  );
  addTrackQuad(
    bPos,
    bIdx,
    sampleOffsetPoint(s0, -wall0 + railOut, railLoY1),
    sampleOffsetPoint(s0, -wall0, railHiY0),
    sampleOffsetPoint(s1, -wall1 + railOut, railLoY1),
    sampleOffsetPoint(s1, -wall1, railHiY0),
    bCol,
    colors.steelLo,
  );
  addTrackQuad(
    bPos,
    bIdx,
    sampleOffsetPoint(s0, -wall0, railHiY0),
    sampleOffsetPoint(s0, -wall0, railHiY1),
    sampleOffsetPoint(s1, -wall1, railHiY0),
    sampleOffsetPoint(s1, -wall1, railHiY1),
    bCol,
    colors.wallAccent,
  );
  addTrackQuad(
    bPos,
    bIdx,
    sampleOffsetPoint(s0, -wall0 - wallT, wallH),
    sampleOffsetPoint(s0, -wall0, wallH),
    sampleOffsetPoint(s1, -wall1 - wallT, wallH),
    sampleOffsetPoint(s1, -wall1, wallH),
    bCol,
    colors.barA,
  );

  // RIGHT BARRIER: concrete base plinth + twin sculpted steel Armco bands + top rail
  addTrackQuad(
    bPos,
    bIdx,
    sampleOffsetPoint(s0, wall0, plinthH),
    sampleOffsetPoint(s0, wall0 - 0.1, 0),
    sampleOffsetPoint(s1, wall1, plinthH),
    sampleOffsetPoint(s1, wall1 - 0.1, 0),
    bCol,
    colors.plinthCol,
  );
  addTrackQuad(
    bPos,
    bIdx,
    sampleOffsetPoint(s0, wall0 - railOut, railLoY0),
    sampleOffsetPoint(s0, wall0, plinthH),
    sampleOffsetPoint(s1, wall1 - railOut, railLoY0),
    sampleOffsetPoint(s1, wall1, plinthH),
    bCol,
    colors.steelLo,
  );
  addTrackQuad(
    bPos,
    bIdx,
    sampleOffsetPoint(s0, wall0 - railOut, railLoY1),
    sampleOffsetPoint(s0, wall0 - railOut, railLoY0),
    sampleOffsetPoint(s1, wall1 - railOut, railLoY1),
    sampleOffsetPoint(s1, wall1 - railOut, railLoY0),
    bCol,
    lowerBandCol,
  );
  addTrackQuad(
    bPos,
    bIdx,
    sampleOffsetPoint(s0, wall0, railHiY0),
    sampleOffsetPoint(s0, wall0 - railOut, railLoY1),
    sampleOffsetPoint(s1, wall1, railHiY0),
    sampleOffsetPoint(s1, wall1 - railOut, railLoY1),
    bCol,
    colors.steelLo,
  );
  addTrackQuad(
    bPos,
    bIdx,
    sampleOffsetPoint(s0, wall0, railHiY1),
    sampleOffsetPoint(s0, wall0, railHiY0),
    sampleOffsetPoint(s1, wall1, railHiY1),
    sampleOffsetPoint(s1, wall1, railHiY0),
    bCol,
    colors.wallAccent,
  );
  addTrackQuad(
    bPos,
    bIdx,
    sampleOffsetPoint(s0, wall0, wallH),
    sampleOffsetPoint(s0, wall0 + wallT, wallH),
    sampleOffsetPoint(s1, wall1, wallH),
    sampleOffsetPoint(s1, wall1 + wallT, wallH),
    bCol,
    colors.barA,
  );
}

function buildBarrierStanchionPosts(
  group: THREE.Group,
  spline: TrackSpline,
  theme: TrackThemePalette,
  wallExtra: number,
  wallH: number,
  wallT: number,
  stuntF: TrackSpline['def']['stuntFeatures'],
  disposables: Array<{ dispose: () => void }>,
): void {
  const N = spline.sampleCount;
  const postGeo = new THREE.BoxGeometry(0.28, wallH + 0.36, 0.28);
  postGeo.translate(0, (wallH + 0.36) * 0.5 - 0.08, 0);
  const postMat = createArcadeFacetMaterial(theme, {
    color: theme.isNight ? '#4c5c85' : '#cbd5e1',
    metallic: 0.45,
    specStrength: 0.5,
  });
  disposables.push(postGeo, postMat);

  const postMatrices: THREE.Matrix4[] = [];
  const dummy = new THREE.Object3D();
  const basisMat = new THREE.Matrix4();
  const postStep = Math.max(1, Math.round(14 / spline.sampleStep));
  for (let i = 0; i < N; i += postStep) {
    const smp = spline.samples[i];
    if (stuntF && getChasmGapAtFrac(stuntF, smp.s / spline.totalLength)) continue;
    const wOff = smp.halfWidth + (smp.isLoop ? 2.05 : wallExtra) + wallT * 0.52;
    basisMat.makeBasis(
      new THREE.Vector3(smp.right.x, smp.right.y, smp.right.z),
      new THREE.Vector3(smp.up.x, smp.up.y, smp.up.z),
      new THREE.Vector3(-smp.tangent.x, -smp.tangent.y, -smp.tangent.z),
    );
    dummy.quaternion.setFromRotationMatrix(basisMat);
    dummy.scale.set(1, 1, 1);
    for (const side of [-1, 1]) {
      const d = side * wOff;
      dummy.position.set(
        smp.pos.x + smp.right.x * d,
        smp.pos.y + smp.right.y * d,
        smp.pos.z + smp.right.z * d,
      );
      dummy.updateMatrix();
      postMatrices.push(dummy.matrix.clone());
    }
  }
  if (postMatrices.length > 0) {
    const posts = new THREE.InstancedMesh(postGeo, postMat, postMatrices.length);
    postMatrices.forEach((m, idx) => posts.setMatrixAt(idx, m));
    posts.instanceMatrix.needsUpdate = true;
    group.add(posts);
  }
}

function buildNightBarrierNeonRibbons(
  group: THREE.Group,
  theme: TrackThemePalette,
  nLeftPos: number[],
  nLeftIdx: number[],
  nRightPos: number[],
  nRightIdx: number[],
  disposables: Array<{ dispose: () => void }>,
): void {
  if (!theme.isNight || nLeftPos.length === 0) return;
  const leftNeonHex = theme.id === 'frost' ? '#00e5ff' : '#00f5ff';
  const rightNeonHex =
    theme.id === 'frost' ? '#58ffcf' : theme.id === 'fantasy' ? '#ff007f' : '#ff2a85';

  const nLeftGeo = new THREE.BufferGeometry();
  nLeftGeo.setAttribute('position', new THREE.Float32BufferAttribute(nLeftPos, 3));
  nLeftGeo.setIndex(nLeftIdx);
  const nLeftMat = createArcadeFacetMaterial(theme, {
    color: leftNeonHex,
    emissive: leftNeonHex,
    fogScale: 0.9,
    specStrength: 0.1,
  });
  nLeftMat.uniforms.uEmissive.value.multiplyScalar(1.35);

  const nRightGeo = new THREE.BufferGeometry();
  nRightGeo.setAttribute('position', new THREE.Float32BufferAttribute(nRightPos, 3));
  nRightGeo.setIndex(nRightIdx);
  const nRightMat = createArcadeFacetMaterial(theme, {
    color: rightNeonHex,
    emissive: rightNeonHex,
    fogScale: 0.9,
    specStrength: 0.1,
  });
  nRightMat.uniforms.uEmissive.value.multiplyScalar(1.35);

  group.add(new THREE.Mesh(nLeftGeo, nLeftMat), new THREE.Mesh(nRightGeo, nRightMat));
  disposables.push(nLeftGeo, nLeftMat, nRightGeo, nRightMat);
}

function buildTrackSurroundings(
  group: THREE.Group,
  spline: TrackSpline,
  theme: TrackThemePalette,
  disposables: Array<{ dispose: () => void }>,
): void {
  const N = spline.sampleCount;
  const wallExtra = spline.def.wallOffset + 0.5;

  const vPos: number[] = [];
  const vCol: number[] = [];
  const vIdx: number[] = [];

  const bPos: number[] = [];
  const bCol: number[] = [];
  const bIdx: number[] = [];

  const uPos: number[] = [];
  const uIdx: number[] = [];

  const nLeftPos: number[] = [];
  const nLeftIdx: number[] = [];
  const nRightPos: number[] = [];
  const nRightIdx: number[] = [];

  const gA = new THREE.Color(theme.groundColor);
  const gB = new THREE.Color(theme.groundAccent);
  const barA = new THREE.Color(theme.barrierPrimary);
  const barB = new THREE.Color(theme.barrierSecondary);
  const steelHi = new THREE.Color(theme.isNight ? '#6e7fa8' : '#e4ebf5');
  const steelLo = new THREE.Color(theme.isNight ? '#374263' : '#96a6bd');
  const plinthCol = new THREE.Color(theme.isNight ? '#28304d' : '#c9d2de');

  const wallH = theme.isNight ? 1.55 : 1.32;
  const wallT = 0.62;
  const stuntF = spline.hasStuntFeatures ? spline.def.stuntFeatures : undefined;

  for (let i = 0; i < N; i++) {
    const s0 = spline.samples[i];
    const s1 = spline.samples[(i + 1) % N];
    const midFrac = ((i + 0.5) / N) % 1;
    const isLoopSeg = Boolean(s0.isLoop || s1.isLoop);
    const gap = stuntF ? getChasmGapAtFrac(stuntF, midFrac) : null;
    const db = stuntF ? getDrawbridgeAtFrac(stuntF, midFrac) : null;
    if (gap) {
      // Leave chasm completely open visually so the abyss drop reads unmistakably!
      continue;
    }
    const stripe = Math.floor(s0.s / 14) % 2 === 0;
    const vergeColor = stripe ? gA : gB;
    const wallAccent = stripe ? barA : barB;

    const curb0 = s0.halfWidth + 1.8;
    const curb1 = s1.halfWidth + 1.8;
    const wall0 = s0.isLoop ? s0.halfWidth + 2.05 : s0.halfWidth + wallExtra;
    const wall1 = s1.isLoop ? s1.halfWidth + 2.05 : s1.halfWidth + wallExtra;

    // Left & Right verges (use sleek flush metallic coaster shoulder on 360° loops; skip on drawbridges)
    if (!db) {
      const shoulderCol = isLoopSeg ? steelLo : vergeColor;
      const vergeY = isLoopSeg ? 0.02 : -0.02;
      addTrackQuad(
        vPos,
        vIdx,
        sampleOffsetPoint(s0, -wall0, vergeY),
        sampleOffsetPoint(s0, -curb0, 0.0),
        sampleOffsetPoint(s1, -wall1, vergeY),
        sampleOffsetPoint(s1, -curb1, 0.0),
        vCol,
        shoulderCol,
      );
      addTrackQuad(
        vPos,
        vIdx,
        sampleOffsetPoint(s0, curb0, 0.0),
        sampleOffsetPoint(s0, wall0, vergeY),
        sampleOffsetPoint(s1, curb1, 0.0),
        sampleOffsetPoint(s1, wall1, vergeY),
        vCol,
        shoulderCol,
      );
    }

    appendBarrierPairSegment(bPos, bCol, bIdx, s0, s1, wall0, wall1, wallH, wallT, stripe, {
      plinthCol,
      steelLo,
      steelHi,
      barA,
      wallAccent,
    });

    // Glowing Ridge-Racer-style neon barrier light strips on night / fantasy tracks
    if (theme.isNight) {
      const stripY0 = wallH - 0.24;
      const stripY1 = wallH - 0.04;
      addTrackQuad(
        nLeftPos,
        nLeftIdx,
        sampleOffsetPoint(s0, -wall0 + 0.05, stripY0),
        sampleOffsetPoint(s0, -wall0 + 0.05, stripY1),
        sampleOffsetPoint(s1, -wall1 + 0.05, stripY0),
        sampleOffsetPoint(s1, -wall1 + 0.05, stripY1),
      );
      addTrackQuad(
        nRightPos,
        nRightIdx,
        sampleOffsetPoint(s0, wall0 - 0.05, stripY1),
        sampleOffsetPoint(s0, wall0 - 0.05, stripY0),
        sampleOffsetPoint(s1, wall1 - 0.05, stripY1),
        sampleOffsetPoint(s1, wall1 - 0.05, stripY0),
      );
    }

    // Bridge deck apron / skirt hanging below elevated track sections (sleek -0.95m structural chassis on 360° loops!)
    if (!db) {
      const apronDrop = isLoopSeg ? -0.95 : -2.2;
      addTrackQuad(
        uPos,
        uIdx,
        sampleOffsetPoint(s0, -wall0 - wallT, wallH),
        sampleOffsetPoint(s0, -wall0 - wallT, apronDrop),
        sampleOffsetPoint(s1, -wall1 - wallT, wallH),
        sampleOffsetPoint(s1, -wall1 - wallT, apronDrop),
      );
      addTrackQuad(
        uPos,
        uIdx,
        sampleOffsetPoint(s0, wall0 + wallT, apronDrop),
        sampleOffsetPoint(s0, wall0 + wallT, wallH),
        sampleOffsetPoint(s1, wall1 + wallT, apronDrop),
        sampleOffsetPoint(s1, wall1 + wallT, wallH),
      );
      addTrackQuad(
        uPos,
        uIdx,
        sampleOffsetPoint(s0, wall0 + wallT, apronDrop),
        sampleOffsetPoint(s0, -wall0 - wallT, apronDrop),
        sampleOffsetPoint(s1, wall1 + wallT, apronDrop),
        sampleOffsetPoint(s1, -wall1 - wallT, apronDrop),
      );
    }
  }

  const vergeGeo = new THREE.BufferGeometry();
  vergeGeo.setAttribute('position', new THREE.Float32BufferAttribute(vPos, 3));
  vergeGeo.setAttribute('color', new THREE.Float32BufferAttribute(vCol, 3));
  vergeGeo.setIndex(vIdx);

  const barrierGeo = new THREE.BufferGeometry();
  barrierGeo.setAttribute('position', new THREE.Float32BufferAttribute(bPos, 3));
  barrierGeo.setAttribute('color', new THREE.Float32BufferAttribute(bCol, 3));
  barrierGeo.setIndex(bIdx);

  const undersideGeo = new THREE.BufferGeometry();
  undersideGeo.setAttribute('position', new THREE.Float32BufferAttribute(uPos, 3));
  undersideGeo.setIndex(uIdx);

  const vergeMat = createArcadeFacetMaterial(theme, {
    vertexColors: true,
    specStrength: 0.08,
    rimStrength: 0.05,
  });
  const barrierMat = createArcadeFacetMaterial(theme, {
    vertexColors: true,
    specStrength: 0.36,
    metallic: 0.22,
    rimStrength: 0.22,
  });
  const undersideMat = createArcadeFacetMaterial(theme, {
    color: theme.isNight ? '#222842' : '#646f82',
    specStrength: 0.12,
    rimStrength: 0.08,
  });

  group.add(new THREE.Mesh(vergeGeo, vergeMat));
  group.add(new THREE.Mesh(barrierGeo, barrierMat));
  group.add(new THREE.Mesh(undersideGeo, undersideMat));
  disposables.push(vergeGeo, vergeMat, barrierGeo, barrierMat, undersideGeo, undersideMat);

  // Subtle corner-post steel stanchions lining the outer barriers (1 instanced draw call)
  buildBarrierStanchionPosts(group, spline, theme, wallExtra, wallH, wallT, stuntF, disposables);

  // Night / Fantasy glowing neon barrier ribbons (triggers silky Kawase bloom on banked curves!)
  buildNightBarrierNeonRibbons(group, theme, nLeftPos, nLeftIdx, nRightPos, nRightIdx, disposables);
}

const TERRAIN_HALF_SIZE = 1550;

function warpTerrainCoord(u: number): number {
  return (0.52 * u + 0.48 * u * u * u) * TERRAIN_HALF_SIZE;
}

function invWarpTerrainCoord(worldOff: number): number {
  const target = clamp(worldOff / TERRAIN_HALF_SIZE, -1, 1);
  let u = target;
  for (let it = 0; it < 5; it++) {
    const f = 0.52 * u + 0.48 * u * u * u - target;
    const df = 0.52 + 1.44 * u * u;
    u -= f / df;
  }
  return clamp(u, -1, 1);
}

interface TerrainEvalParams {
  themeId: TrackThemeId;
  gx: number;
  gz: number;
  cx: number;
  cz: number;
  coastDirX: number;
  coastDirZ: number;
  ph1: number;
  ph2: number;
  hugY: number;
  w1: number;
  ridge: number;
  swell: number;
  distFromTrack: number;
  distFromCenter: number;
  waterY: number;
}

function evaluateThemeTerrainHeight(p: TerrainEvalParams): number {
  const {
    themeId,
    gx,
    gz,
    cx,
    cz,
    coastDirX,
    coastDirZ,
    ph1,
    ph2,
    hugY,
    w1,
    ridge,
    swell,
    distFromTrack,
    distFromCenter,
    waterY,
  } = p;

  if (themeId === 'coastal') {
    const coastSigned =
      ((gx - cx) * coastDirX + (gz - cz) * coastDirZ) / 340 +
      Math.sin(gx * 0.0042 + ph1) * 0.52 +
      Math.cos(gz * 0.0048 + ph2) * 0.44;
    const climbBoost = smoothstep(waterY + 11, waterY + 28, hugY) * 0.95;
    const islandBump = smoothstep(680, 1080, distFromCenter) * Math.max(0, w1) * 1.4;
    const landFactor = smoothstep(-0.35, 0.52, coastSigned + climbBoost + islandBump);
    const cliffHug = hugY + (ridge - 0.34) * clamp(distFromTrack * 0.38, 0, 52);
    const outerHill = smoothstep(460, 1280, distFromCenter) * (55 + ridge * 95) * landFactor;
    const seaBed = waterY - 8.5 + swell * 2.5;
    return seaBed + (Math.max(waterY + 1.8, cliffHug) - seaBed) * landFactor + outerHill;
  }
  if (themeId === 'alpine') {
    const localSlope = hugY + (ridge - 0.36) * clamp(distFromTrack * 0.52, 0, 74);
    const outerRange = smoothstep(380, 1250, distFromCenter) * (75 + ridge * 170);
    const valleyDip = Math.min(0, swell) * smoothstep(20, 140, distFromTrack) * 18;
    return localSlope + outerRange + valleyDip;
  }
  if (themeId === 'neotokyo') {
    const harborLand =
      smoothstep(32, 85, distFromTrack) *
      smoothstep(-0.25, 0.45, Math.sin(gx * 0.0055 + ph1) + Math.cos(gz * 0.0055 + ph2));
    const waterfrontY = waterY + 3.8 + Math.floor(ridge * 3) * 3.5;
    const bayFloor = waterY - 7.5 + swell * 1.8;
    const distantHills = smoothstep(680, 1400, distFromCenter) * (42 + ridge * 95);
    return bayFloor + (waterfrontY - bayFloor) * harborLand + distantHills;
  }
  if (themeId === 'europe') {
    const coveSigned =
      ((gx - cx) * coastDirX + (gz - cz) * coastDirZ) / 380 +
      Math.sin(gx * 0.0046 + ph2) * 0.48 +
      Math.cos(gz * 0.0041 + ph1) * 0.42;
    const climbBoost = smoothstep(waterY + 10, waterY + 26, hugY) * 1.1;
    const landFactor = smoothstep(-0.52, 0.36, coveSigned + climbBoost);
    const rollingHills = hugY + (ridge - 0.32) * clamp(distFromTrack * 0.42, 0, 56);
    const outerHills = smoothstep(480, 1300, distFromCenter) * (48 + ridge * 110) * landFactor;
    const bayBed = waterY - 8.0 + swell * 2.0;
    return bayBed + (Math.max(waterY + 2.2, rollingHills) - bayBed) * landFactor + outerHills;
  }
  if (themeId === 'americana') {
    const baseSlope = hugY + (ridge - 0.35) * clamp(distFromTrack * 0.46, 0, 68);
    const outerButtes = smoothstep(420, 1280, distFromCenter) * (58 + ridge * 135);
    const combined = baseSlope + outerButtes;
    if (combined <= 10) return combined;
    const stepH = 14;
    const layer = Math.floor(combined / stepH);
    const frac = (combined - layer * stepH) / stepH;
    return (layer + smoothstep(0.18, 0.82, frac)) * stepH;
  }
  if (themeId === 'outback') {
    const duneWave =
      Math.sin(gx * 0.0115 + gz * 0.0062 + ph1) * 14 +
      Math.cos(gx * 0.0065 - gz * 0.0105 + ph2) * 10;
    const localSand = hugY + duneWave * smoothstep(14, 95, distFromTrack);
    const outerMesas = smoothstep(450, 1300, distFromCenter) * (48 + ridge * 115);
    return localSand + outerMesas;
  }
  if (themeId === 'frost') {
    const fjordChannel = Math.abs(
      ((gx - cx) * coastDirX + (gz - cz) * coastDirZ) / 260 + Math.sin(gx * 0.0045 + ph1) * 0.55,
    );
    const climbBoost = smoothstep(waterY + 12, waterY + 28, hugY) * 0.85;
    const landFactor = smoothstep(0.38, 0.88, fjordChannel + climbBoost);
    const fjordSlope = hugY + (ridge - 0.3) * clamp(distFromTrack * 0.54, 0, 72);
    const outerAlps = smoothstep(440, 1260, distFromCenter) * (72 + ridge * 145) * landFactor;
    const fjordBed = waterY - 10.5 + swell * 2.0;
    return fjordBed + (Math.max(waterY + 2.5, fjordSlope) - fjordBed) * landFactor + outerAlps;
  }

  // FANTASY: Elevated cyber skyways over dark shimmering sea, flanked by terraced volcanic crystal canyons
  const canyonFlank = smoothstep(36, 120, distFromTrack);
  const seaFloor = waterY - 8.0 + swell * 2.5;
  const synthRidges =
    (waterY + 14 + ridge * 78) * canyonFlank +
    smoothstep(520, 1320, distFromCenter) * (64 + ridge * 135);
  return Math.max(
    seaFloor,
    seaFloor + synthRidges * smoothstep(0.24, 0.68, ridge + distFromCenter / 1200),
  );
}

function assignCoastalTerrainColor(
  gy: number,
  waterY: number,
  ridge: number,
  cTmp: THREE.Color,
  cTmp2: THREE.Color,
): void {
  if (gy < waterY - 0.4) cTmp.set('#0a5f8c');
  else if (gy < waterY + 4.8) cTmp.set('#f2d085');
  else if (gy < 26) cTmp.set('#38c258').lerp(cTmp2.set('#289c46'), clamp(ridge, 0, 1));
  else if (gy < 54) cTmp.set('#4eb858').lerp(cTmp2.set('#c4beab'), smoothstep(26, 54, gy));
  else cTmp.set('#d5d0be');
}

function assignAlpineTerrainColor(
  gy: number,
  ridge: number,
  cTmp: THREE.Color,
  cTmp2: THREE.Color,
): void {
  if (gy < 28) cTmp.set('#46b256').lerp(cTmp2.set('#2f8c44'), clamp(ridge, 0, 1));
  else if (gy < 62) cTmp.set('#4c9a55').lerp(cTmp2.set('#73849c'), smoothstep(28, 56, gy));
  else if (gy < 92) cTmp.set('#73849c').lerp(cTmp2.set('#eef6ff'), smoothstep(64, 90, gy));
  else cTmp.set('#f4f9ff');
}

function assignFrostTerrainColor(
  gy: number,
  waterY: number,
  ridge: number,
  cTmp: THREE.Color,
  cTmp2: THREE.Color,
): void {
  if (gy < waterY - 0.5) cTmp.set('#092038');
  else if (gy < waterY + 3.5) cTmp.set('#74aacf');
  else if (gy < 45) cTmp.set('#d2e6f7').lerp(cTmp2.set('#f2f8ff'), clamp(ridge, 0, 1));
  else cTmp.set('#a0c7e6').lerp(cTmp2.set('#eef7ff'), smoothstep(45, 110, gy));
}

function assignThemeTerrainVertexColor(
  themeId: TrackThemeId,
  gy: number,
  waterY: number,
  ridge: number,
  cTmp: THREE.Color,
  cTmp2: THREE.Color,
): void {
  if (themeId === 'coastal') {
    assignCoastalTerrainColor(gy, waterY, ridge, cTmp, cTmp2);
    return;
  }
  if (themeId === 'alpine') {
    assignAlpineTerrainColor(gy, ridge, cTmp, cTmp2);
    return;
  }
  if (themeId === 'neotokyo') {
    if (gy < waterY + 0.2) cTmp.set('#09132e');
    else if (gy < 12) cTmp.set('#1e2542').lerp(cTmp2.set('#2b345c'), clamp(ridge, 0, 1));
    else cTmp.set('#22214a').lerp(cTmp2.set('#38286b'), smoothstep(12, 80, gy));
    return;
  }
  if (themeId === 'europe') {
    if (gy < waterY - 0.3) cTmp.set('#124e78');
    else if (gy < waterY + 4.2) cTmp.set('#e8c78b');
    else if (gy < 34) cTmp.set('#6aa646').lerp(cTmp2.set('#cfa455'), smoothstep(0.35, 0.72, ridge));
    else cTmp.set('#a59b78').lerp(cTmp2.set('#ddd0b4'), smoothstep(34, 88, gy));
    return;
  }
  if (themeId === 'americana') {
    const strata = Math.sin(gy * 0.24) * 0.5 + 0.5;
    cTmp.set('#bd4f28').lerp(cTmp2.set('#e68d4c'), strata);
    if (gy > 48) cTmp.lerp(cTmp2.set('#f0b67f'), smoothstep(48, 120, gy) * 0.55);
    return;
  }
  if (themeId === 'outback') {
    cTmp.set('#d97834').lerp(cTmp2.set('#f2b457'), clamp(ridge, 0, 1));
    if (gy > 32) cTmp.lerp(cTmp2.set('#b03e1e'), smoothstep(32, 95, gy) * 0.72);
    return;
  }
  if (themeId === 'frost') {
    assignFrostTerrainColor(gy, waterY, ridge, cTmp, cTmp2);
    return;
  }
  if (gy < waterY + 0.5) cTmp.set('#140836');
  else if (gy < 28) cTmp.set('#281459').lerp(cTmp2.set('#4c1d85'), clamp(ridge, 0, 1));
  else cTmp.set('#5a189a').lerp(cTmp2.set('#9d2ea8'), smoothstep(28, 115, gy));
}

function buildViaductPiers(
  group: THREE.Group,
  spline: TrackSpline,
  theme: TrackThemePalette,
  sampleY: (x: number, z: number) => number,
  isClearOfNonLocalTrack3D: TerrainField['isClearOfNonLocalTrack3D'],
  hasWater: boolean,
  waterY: number,
  disposables: Array<{ dispose: () => void }>,
): void {
  // Upgraded sleek T-headed concrete bridge viaduct piers anchored cleanly below banked decks,
  // strictly skipping any pier that would pass through a lower/adjacent non-local track corridor!
  const pierCol = new THREE.BoxGeometry(2.3, 1.0, 2.3);
  const pierCap = new THREE.BoxGeometry(3.8, 0.06, 2.7);
  pierCap.translate(0, 0.47, 0);
  const pierGeo = mergeGeometries([pierCol, pierCap], true);
  const pierMat = createArcadeFacetMaterial(theme, {
    color: theme.isNight ? '#28314c' : '#8692a6',
    specStrength: 0.14,
    rimStrength: 0.08,
  });
  const pillarMatrices: THREE.Matrix4[] = [];
  const dummy = new THREE.Object3D();
  const pillarStep = Math.max(1, Math.round(42 / spline.sampleStep));
  const N = spline.sampleCount;
  const stuntF = spline.hasStuntFeatures ? spline.def.stuntFeatures : undefined;

  for (let i = 0; i < N; i += pillarStep) {
    const smp = spline.samples[i];
    if (smp.isLoop || Math.abs(smp.bank) > 0.78) continue;
    if (stuntF) {
      const fFrac = smp.s / spline.totalLength;
      if (getChasmGapAtFrac(stuntF, fFrac) || getDrawbridgeAtFrac(stuntF, fFrac)) continue;
    }
    const prevSmp = spline.samples[(i - 2 + N) % N];
    const nextSmp = spline.samples[(i + 2) % N];
    for (const side of [-1, 1]) {
      const off = side * (smp.halfWidth * 0.78);
      const px = smp.pos.x + smp.right.x * off;
      const pz = smp.pos.z + smp.right.z * off;
      const deckYCurr = smp.pos.y + smp.right.y * off;
      const deckYPrev = prevSmp.pos.y + prevSmp.right.y * off;
      const deckYNext = nextSmp.pos.y + nextSmp.right.y * off;
      const capBankDrop = Math.abs(smp.right.y) * 2.1 + Math.abs(smp.tangent.y) * 1.5;
      const minDeckY = Math.min(deckYCurr, deckYPrev, deckYNext) - capBankDrop;
      const localGround = sampleY(px, pz);
      if (minDeckY - localGround < 4.5 && minDeckY < 5.0) continue;
      const topY = minDeckY - 2.35; // strictly recessed inside the -2.2m bridge skirt apron
      const floorY = Math.min(localGround, hasWater ? waterY : localGround) - 3.0;
      const h = topY - floorY;
      if (h < 2.2) continue;
      // Never drop a viaduct column through a lower or neighboring track roadway!
      if (!isClearOfNonLocalTrack3D(px, pz, 3.6, floorY, topY + 0.5, smp.s, 36)) continue;
      dummy.position.set(px, floorY + h * 0.5, pz);
      dummy.rotation.set(0, Math.atan2(smp.tangent.x, smp.tangent.z), 0);
      dummy.scale.set(1, h, 1);
      dummy.updateMatrix();
      pillarMatrices.push(dummy.matrix.clone());
    }
  }

  if (pillarMatrices.length > 0) {
    const inst = new THREE.InstancedMesh(pierGeo, pierMat, pillarMatrices.length);
    inst.name = 'viaduct-piers';
    pillarMatrices.forEach((m, idx) => inst.setMatrixAt(idx, m));
    inst.instanceMatrix.needsUpdate = true;
    group.add(inst);
    disposables.push(pierGeo, pierMat);
  } else {
    pierGeo.dispose();
    pierMat.dispose();
  }
}

function buildGroundAndHorizon(
  group: THREE.Group,
  spline: TrackSpline,
  theme: TrackThemePalette,
  disposables: Array<{ dispose: () => void }>,
  animatedProps: Array<{ obj: THREE.Object3D; update: (t: number) => void }>,
): TerrainField {
  const rng = mulberry32(spline.def.seed * 4129 + 17);

  // Compute track centroid & compact clearance sample arrays
  let cx = 0;
  let cz = 0;
  let minTx = Infinity;
  let maxTx = -Infinity;
  let minTz = Infinity;
  let maxTz = -Infinity;
  for (const s of spline.samples) {
    cx += s.pos.x;
    cz += s.pos.z;
    minTx = Math.min(minTx, s.pos.x);
    maxTx = Math.max(maxTx, s.pos.x);
    minTz = Math.min(minTz, s.pos.z);
    maxTz = Math.max(maxTz, s.pos.z);
  }
  cx /= spline.sampleCount;
  cz /= spline.sampleCount;

  const sampleStride = Math.max(1, Math.round(4.5 / spline.sampleStep));
  const cCount = Math.ceil(spline.sampleCount / sampleStride);
  const sx = new Float32Array(cCount);
  const sz = new Float32Array(cCount);
  const sS = new Float32Array(cCount);
  const sSpan = new Float32Array(cCount);
  const sLowY = new Float32Array(cCount);
  const sHighY = new Float32Array(cCount);

  let ci = 0;
  for (let i = 0; i < spline.sampleCount && ci < cCount; i += sampleStride) {
    const smp = spline.samples[i];
    // On steep banked turns (up to 34 deg), the 6.5m perpendicular roadway airspace projects outward horizontally
    // past the low inside wall by 6.5 * sin(|bank|); include this margin so tall vertical trees never overhang banked lanes!
    const bankAirspacePad = Math.abs(Math.sin(smp.bank)) * 7.2;
    const halfSpan = smp.halfWidth + spline.def.wallOffset + 1.6 + bankAirspacePad;
    const bankDrop = Math.abs(smp.right.y) * (smp.halfWidth + spline.def.wallOffset + 1.6);
    sx[ci] = smp.pos.x;
    sz[ci] = smp.pos.z;
    sS[ci] = smp.s;
    sSpan[ci] = halfSpan;
    sLowY[ci] = smp.pos.y - bankDrop;
    sHighY[ci] = smp.pos.y + bankDrop;
    ci++;
  }
  const actualCount = ci;

  // Deterministic landscape wave phases per track seed
  const ph1 = rng() * Math.PI * 2;
  const ph2 = rng() * Math.PI * 2;
  const ph3 = rng() * Math.PI * 2;
  const ph4 = rng() * Math.PI * 2;
  const coastAngle = rng() * Math.PI * 2;
  const coastDirX = Math.cos(coastAngle);
  const coastDirZ = Math.sin(coastAngle);

  // High-resolution 72x72 non-uniformly warped terrain grid (dense ~22-33m around circuit, stretches to +-1550m)
  const SEG = 72;
  const GRID = SEG + 1;
  const groundGeo = new THREE.PlaneGeometry(2, 2, SEG, SEG);
  groundGeo.rotateX(-Math.PI / 2);
  const posAttr = groundGeo.attributes.position;
  const heights = new Float32Array(GRID * GRID);
  const vColors = new Float32Array(posAttr.count * 3);

  const hasWater = theme.waterColor !== undefined && theme.waterY !== undefined;
  const waterY = theme.waterY ?? -6.5;

  const cTmp = new THREE.Color();
  const cTmp2 = new THREE.Color();

  // Compute sculpted terrain height & crisp faceted vertex colors
  for (let iz = 0; iz < GRID; iz++) {
    for (let ix = 0; ix < GRID; ix++) {
      const idx = iz * GRID + ix;
      const u = posAttr.getX(idx); // [-1, 1]
      const v = posAttr.getZ(idx); // [-1, 1]
      const lx = warpTerrainCoord(u);
      const lz = warpTerrainCoord(v);
      const gx = cx + lx;
      const gz = cz + lz;

      // Measure horizontal distance & strict vertical ceiling envelope against EVERY road segment
      let minEdgeDist = Infinity;
      let minEnvelopeY = Infinity;
      let hugSum = 0;
      let hugWeight = 0;

      // Local cell half-diagonal safety margin (guarantees zero triangle-edge road pokethrough!)
      const du = 2 / SEG;
      const dxCell = Math.abs(warpTerrainCoord(Math.min(1, u + du)) - lx);
      const dzCell = Math.abs(warpTerrainCoord(Math.min(1, v + du)) - lz);
      const flatMargin = Math.max(36, Math.hypot(dxCell, dzCell) * 0.92);

      for (let k = 0; k < actualCount; k++) {
        const d = Math.hypot(gx - sx[k], gz - sz[k]);
        const edgeDist = d - sSpan[k];
        if (edgeDist < minEdgeDist) minEdgeDist = edgeDist;

        const safeBaseY = sLowY[k] - 3.65;
        const allowedY =
          edgeDist <= flatMargin ? safeBaseY : safeBaseY + (edgeDist - flatMargin) * 0.64;
        if (allowedY < minEnvelopeY) minEnvelopeY = allowedY;

        if (d < 260) {
          const w = 1 / (Math.max(0, edgeDist) * Math.max(0, edgeDist) + 850);
          hugSum += (sLowY[k] - 4.0) * w;
          hugWeight += w;
        }
      }

      const distFromTrack = Math.max(0, minEdgeDist);
      const distFromCenter = Math.hypot(lx, lz);
      const hugY = hugWeight > 1e-6 ? hugSum / hugWeight : -4.0;

      // Multi-octave low-poly ridge & swell functions
      const w1 = Math.sin(gx * 0.0044 + ph1) * Math.cos(gz * 0.004 + ph2);
      const w2 = Math.sin(gx * 0.0098 - gz * 0.0084 + ph3);
      const w3 = Math.cos(gx * 0.0175 + gz * 0.0155 + ph4);
      const ridge = Math.abs(w1) * 0.56 + (w2 * 0.5 + 0.5) * 0.29 + (w3 * 0.5 + 0.5) * 0.15;
      const swell = w1 * 0.5 + w2 * 0.32 + w3 * 0.18;

      const rawY = evaluateThemeTerrainHeight({
        themeId: theme.id,
        gx,
        gz,
        cx,
        cz,
        coastDirX,
        coastDirZ,
        ph1,
        ph2,
        hugY,
        w1,
        ridge,
        swell,
        distFromTrack,
        distFromCenter,
        waterY,
      });

      // FINAL MATHEMATICAL CLEARANCE CLAMP: strictly below every road surface, bank edge & overpass!
      const gy = Math.min(rawY, minEnvelopeY);
      heights[idx] = gy;
      posAttr.setXYZ(idx, lx, gy, lz);

      // Assign vibrant Virtua Racing / Horizon Chase vertex color bands
      assignThemeTerrainVertexColor(theme.id, gy, waterY, ridge, cTmp, cTmp2);
      vColors[idx * 3] = cTmp.r;
      vColors[idx * 3 + 1] = cTmp.g;
      vColors[idx * 3 + 2] = cTmp.b;
    }
  }

  groundGeo.setAttribute('color', new THREE.BufferAttribute(vColors, 3));
  groundGeo.computeVertexNormals();
  const groundMat = createArcadeFacetMaterial(theme, {
    vertexColors: true,
    specStrength: theme.id === 'frost' ? 0.24 : 0.08,
    rimStrength: 0.07,
  });
  const groundMesh = new THREE.Mesh(groundGeo, groundMat);
  groundMesh.position.set(cx, 0, cz);
  group.add(groundMesh);
  disposables.push(groundGeo, groundMat);

  // Fast bilinear terrain height sampler matching the exact sculpted 72x72 mesh
  const sampleY = (x: number, z: number): number => {
    const u = invWarpTerrainCoord(x - cx);
    const v = invWarpTerrainCoord(z - cz);
    const fx = clamp((u * 0.5 + 0.5) * SEG, 0, SEG - 1e-4);
    const fz = clamp((v * 0.5 + 0.5) * SEG, 0, SEG - 1e-4);
    const ix = Math.floor(fx);
    const iz = Math.floor(fz);
    const tx = fx - ix;
    const tz = fz - iz;
    const h00 = heights[iz * GRID + ix];
    const h10 = heights[iz * GRID + ix + 1];
    const h01 = heights[(iz + 1) * GRID + ix];
    const h11 = heights[(iz + 1) * GRID + ix + 1];
    const h0 = h00 + (h10 - h00) * tx;
    const h1 = h01 + (h11 - h01) * tx;
    return h0 + (h1 - h0) * tz;
  };

  // Animated shimmering ocean / bay / fjord shader on water themes!
  if (hasWater) {
    const waterGeo = new THREE.PlaneGeometry(4600, 4600, 1, 1);
    waterGeo.rotateX(-Math.PI / 2);
    const waterMat = createWaterShaderMaterial(theme);
    const waterMesh = new THREE.Mesh(waterGeo, waterMat);
    waterMesh.renderOrder = -1;
    waterMesh.position.set(cx, waterY, cz);
    group.add(waterMesh);
    disposables.push(waterGeo, waterMat);
    animatedProps.push({
      obj: waterMesh,
      update: (t) => {
        waterMat.uniforms.uTime.value = t;
      },
    });
  }

  // Distant layered faceted horizon ridges/peaks with low fogScale: 0.42 (1 single merged draw call!)
  buildDistantHorizonRidges(group, cx, cz, theme, rng, disposables);

  // Exclusion zones (e.g., placed Start/Finish grandstands, landmarks & buildings) so props never clip structures
  const exclusions: Array<{ x: number; z: number; r: number }> = [];
  const addExclusionZone = (x: number, z: number, r: number): void => {
    exclusions.push({ x, z, r });
  };

  const isClearOfExclusions = (x: number, z: number, pad: number): boolean => {
    for (let j = 0; j < exclusions.length; j++) {
      const e = exclusions[j];
      const dx = x - e.x;
      const dz = z - e.z;
      const clear = e.r + pad;
      if (dx * dx + dz * dz < clear * clear) return false;
    }
    return true;
  };

  // Clearance helper functions using compact arrays
  const isClearOfTrack = (x: number, z: number, pad: number): boolean => {
    if (!isClearOfExclusions(x, z, pad)) return false;
    const margin = pad + 40;
    if (x < minTx - margin || x > maxTx + margin || z < minTz - margin || z > maxTz + margin) {
      return true;
    }
    for (let k = 0; k < actualCount; k++) {
      const dx = x - sx[k];
      const dz = z - sz[k];
      const clear = sSpan[k] + pad;
      if (dx * dx + dz * dz < clear * clear) return false;
    }
    return true;
  };

  const isClearOfNonLocalTrack = (
    x: number,
    z: number,
    pad: number,
    localS: number,
    ignoreWindowM = 42,
  ): boolean => {
    for (let k = 0; k < actualCount; k++) {
      if (Math.abs(spline.deltaS(localS, sS[k])) < ignoreWindowM) continue;
      const dx = x - sx[k];
      const dz = z - sz[k];
      const clear = sSpan[k] + pad;
      if (dx * dx + dz * dz < clear * clear) return false;
    }
    return true;
  };

  const isClearOfNonLocalTrack3D = (
    x: number,
    z: number,
    pad: number,
    yMin: number,
    yMax: number,
    localS: number,
    ignoreWindowM = 36,
  ): boolean => {
    for (let k = 0; k < actualCount; k++) {
      if (Math.abs(spline.deltaS(localS, sS[k])) < ignoreWindowM) continue;
      // Vertical envelope of non-local road deck (apron bottom -2.6m to +7.4m headroom)
      if (yMax < sLowY[k] - 2.6 || yMin > sHighY[k] + 7.4) continue;
      const dx = x - sx[k];
      const dz = z - sz[k];
      const clear = sSpan[k] + pad;
      if (dx * dx + dz * dz < clear * clear) return false;
    }
    return true;
  };

  const minTrackDist = (x: number, z: number): number => {
    let best = Infinity;
    for (let k = 0; k < actualCount; k++) {
      const d = Math.hypot(x - sx[k], z - sz[k]) - sSpan[k];
      if (d < best) best = d;
    }
    return best;
  };

  buildViaductPiers(
    group,
    spline,
    theme,
    sampleY,
    isClearOfNonLocalTrack3D,
    hasWater,
    waterY,
    disposables,
  );

  return {
    cx,
    cz,
    sampleY,
    isClearOfTrack,
    isClearOfExclusions,
    isClearOfNonLocalTrack,
    isClearOfNonLocalTrack3D,
    minTrackDist,
    addExclusionZone,
  };
}

function buildDistantHorizonRidges(
  group: THREE.Group,
  cx: number,
  cz: number,
  theme: TrackThemePalette,
  rng: () => number,
  disposables: Array<{ dispose: () => void }>,
): void {
  const parts: THREE.BufferGeometry[] = [];
  const paletteByTheme: Record<TrackThemeId, { base: string; peak: string; outer: string }> = {
    coastal: { base: '#2c7bb0', peak: '#7fc98c', outer: '#3b83bd' },
    alpine: { base: '#4a6082', peak: '#eef6ff', outer: '#5b76a3' },
    neotokyo: { base: '#15183b', peak: '#352668', outer: '#1d1c4d' },
    europe: { base: '#58785a', peak: '#d9c59c', outer: '#6e849e' },
    americana: { base: '#9e4022', peak: '#e8904a', outer: '#bd5b32' },
    outback: { base: '#a63c1c', peak: '#f5a94c', outer: '#c95e28' },
    frost: { base: '#1e4266', peak: '#d6f2ff', outer: '#2c5c85' },
    fantasy: { base: '#2a0d5c', peak: '#a32cc4', outer: '#42127a' },
  };
  const pal = paletteByTheme[theme.id];

  // Two staggered 360-degree faceted silhouette rings so horizon has rich parallax depth
  const ringConfigs = [
    {
      count: 24,
      radMin: 980,
      radVar: 180,
      hMin: 120,
      hVar: 125,
      rBase: 145,
      colorBot: pal.base,
      colorTop: pal.peak,
    },
    {
      count: 20,
      radMin: 1320,
      radVar: 210,
      hMin: 195,
      hVar: 175,
      rBase: 215,
      colorBot: pal.outer,
      colorTop: pal.peak,
    },
  ];

  for (let rIdx = 0; rIdx < ringConfigs.length; rIdx++) {
    const cfg = ringConfigs[rIdx];
    for (let k = 0; k < cfg.count; k++) {
      const ang = ((k + rIdx * 0.5) / cfg.count) * Math.PI * 2 + (rng() - 0.5) * 0.14;
      const rad = cfg.radMin + rng() * cfg.radVar;
      const h = cfg.hMin + rng() * cfg.hVar;
      const w = cfg.rBase * (0.75 + rng() * 0.65);

      let geo: THREE.BufferGeometry;
      if (theme.id === 'americana' || theme.id === 'outback') {
        // Broad stepped sandstone mesa silhouettes
        geo = new THREE.CylinderGeometry(w * 0.52, w, h, 6);
      } else if (theme.id === 'neotokyo' || theme.id === 'fantasy') {
        // Sharp dramatic faceted skyline/cyber spires
        geo = new THREE.ConeGeometry(w * 0.72, h, 4);
      } else {
        // Classic Virtua Racing / OutRun jagged low-poly mountain peaks
        geo = new THREE.ConeGeometry(w, h, 5);
      }

      geo.rotateY(rng() * Math.PI * 2);
      geo.scale(1.0 + rng() * 0.55, 1.0, 0.7 + rng() * 0.45);
      geo.translate(0, h * 0.5 - 32, 0);
      paintGeometryGradient(geo, cfg.colorBot, cfg.colorTop, -20, h * 0.85);
      geo.translate(cx + Math.cos(ang) * rad, 0, cz + Math.sin(ang) * rad);
      parts.push(geo);
    }
  }

  const horizonGeo = mergeGeometries(parts, true);
  const horizonMat = createArcadeFacetMaterial(theme, {
    vertexColors: true,
    fogScale: 0.42,
    specStrength: 0.14,
    rimStrength: 0.2,
  });
  group.add(new THREE.Mesh(horizonGeo, horizonMat));
  disposables.push(horizonGeo, horizonMat);
}

function buildStartGantry(
  group: THREE.Group,
  spline: TrackSpline,
  theme: TrackThemePalette,
  terrain: TerrainField,
  disposables: Array<{ dispose: () => void }>,
): THREE.ShaderMaterial[] {
  const s0 = spline.sampleAtS(2.0);
  const gantry = new THREE.Group();
  gantry.position.set(s0.pos.x, s0.pos.y, s0.pos.z);

  const basis = new THREE.Matrix4().makeBasis(
    new THREE.Vector3(s0.right.x, s0.right.y, s0.right.z),
    new THREE.Vector3(s0.up.x, s0.up.y, s0.up.z),
    new THREE.Vector3(-s0.tangent.x, -s0.tangent.y, -s0.tangent.z),
  );
  gantry.quaternion.setFromRotationMatrix(basis);

  // Sit strictly outside the barrier inner face (wallOffset + 0.50), with footing inner edge at wallOffset + 0.625
  const halfSpan = s0.halfWidth + spline.def.wallOffset + 1.65;
  const span = halfSpan * 2;
  const towerH = 11.4;
  const waterY = theme.waterY ?? Infinity;

  const towerMat = createArcadeFacetMaterial(theme, {
    color: theme.isNight ? '#cfd8ec' : '#eef3fa',
    specStrength: 0.38,
    metallic: 0.25,
    rimStrength: 0.22,
  });
  const accentMat = createArcadeFacetMaterial(theme, {
    color: theme.isNight ? '#00f5ff' : '#0b5cff',
    emissive: theme.isNight ? '#0088aa' : '#052266',
    specStrength: 0.42,
    rimStrength: 0.28,
  });
  const housingMat = createArcadeFacetMaterial(theme, { color: '#141824', specStrength: 0.25 });
  disposables.push(towerMat, accentMat, housingMat);

  // Twin sculpted gantry side towers (merged into 1 draw call!), extending pier bases down to terrain/water on elevated skyways
  const towerParts: THREE.BufferGeometry[] = [];
  for (const side of [-1, 1]) {
    const d = side * halfSpan;
    const tx = s0.pos.x + s0.right.x * d;
    const tz = s0.pos.z + s0.right.z * d;
    const deckY = s0.pos.y + s0.right.y * d;
    const localGround = Math.min(terrain.sampleY(tx, tz), waterY);
    const rawDrop = (deckY - localGround) / Math.max(0.85, s0.up.y) + 3.2;
    const canExtend =
      rawDrop > 2.2 &&
      terrain.isClearOfNonLocalTrack3D(tx, tz, 2.5, localGround - 3.0, deckY - 1.5, s0.s, 36);
    const botY = canExtend ? -rawDrop : -1.8;
    const colH = towerH - botY;

    const mainCol = new THREE.BoxGeometry(1.45, colH, 2.1);
    mainCol.translate(d, botY + colH * 0.5, 0);
    const footing = new THREE.BoxGeometry(2.05, 1.9, 2.8);
    footing.translate(d, 0.25, 0);
    const cap = new THREE.BoxGeometry(2.0, 0.7, 2.5);
    cap.translate(d, towerH + 0.25, 0);
    towerParts.push(mainCol, footing, cap);
    terrain.addExclusionZone(tx, tz, 4.0);
  }
  const towersGeo = mergeGeometries(towerParts, true);
  gantry.add(new THREE.Mesh(towersGeo, towerMat));
  disposables.push(towersGeo);

  // Overhead banner beam with crisp painted "BLUE SKY CIRCUIT" texture
  const bannerTex = createCanvasTexture(1024, 192, (ctx, w, h) => {
    const grad = ctx.createLinearGradient(0, 0, w, 0);
    grad.addColorStop(0, theme.isNight ? '#0e1640' : '#063ab8');
    grad.addColorStop(0.5, theme.isNight ? '#1b2b7a' : '#0e66ff');
    grad.addColorStop(1, theme.isNight ? '#0e1640' : '#063ab8');
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, w, h);

    // Crisp gold/cyan top & bottom Sega racing trim stripes
    ctx.fillStyle = theme.isNight ? '#00f5ff' : '#ffd000';
    ctx.fillRect(0, 0, w, 14);
    ctx.fillRect(0, h - 14, w, 14);

    // Checkered flag flanks
    for (let x = 0; x < 128; x += 32) {
      for (let y = 14; y < h - 14; y += 32) {
        const isWhite = (x / 32 + Math.floor((y - 14) / 32)) % 2 === 0;
        ctx.fillStyle = isWhite ? '#ffffff' : '#11131a';
        ctx.fillRect(x, y, 32, Math.min(32, h - 14 - y));
        ctx.fillRect(w - 128 + x, y, 32, Math.min(32, h - 14 - y));
      }
    }

    // Drop shadow + bold arcade title
    ctx.font = 'italic 900 74px system-ui, -apple-system, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = 'rgba(0,0,0,0.45)';
    ctx.fillText('BLUE SKY CIRCUIT', w * 0.5 + 4, h * 0.5 + 5);
    ctx.fillStyle = '#ffffff';
    ctx.fillText('BLUE SKY CIRCUIT', w * 0.5, h * 0.5);
  });

  const bannerMat = createArcadeFacetMaterial(theme, {
    map: bannerTex,
    specStrength: 0.22,
    rimStrength: 0.1,
  });
  if (theme.isNight) {
    bannerMat.uniforms.uColor.value.setRGB(1.65, 1.65, 1.65);
  }
  const beamGeo = new THREE.BoxGeometry(span + 1.8, 2.9, 1.5);
  const beam = new THREE.Mesh(beamGeo, [
    accentMat,
    accentMat,
    accentMat,
    accentMat,
    bannerMat,
    bannerMat,
  ]);
  beam.position.set(0, towerH - 1.35, 0);
  gantry.add(beam);
  disposables.push(bannerTex, bannerMat, beamGeo);

  // Suspended 5-light start signal housing
  const lightBoxGeo = new THREE.BoxGeometry(7.4, 1.5, 0.95);
  const lightBox = new THREE.Mesh(lightBoxGeo, housingMat);
  lightBox.position.set(0, towerH - 3.65, 0.3);
  gantry.add(lightBox);
  disposables.push(lightBoxGeo);

  const bulbGeo = new THREE.CylinderGeometry(0.43, 0.43, 0.28, 10);
  bulbGeo.rotateX(Math.PI / 2);
  disposables.push(bulbGeo);
  const startLightMats: THREE.ShaderMaterial[] = [];

  for (let i = 0; i < 5; i++) {
    const mat = createArcadeFacetMaterial(theme, {
      color: '#2c1014',
      emissive: '#180507',
      specStrength: 0.2,
    });
    const bulb = new THREE.Mesh(bulbGeo, mat);
    bulb.position.set(-2.4 + i * 1.2, towerH - 3.65, 0.74);
    gantry.add(bulb);
    startLightMats.push(mat);
    disposables.push(mat);
  }

  group.add(gantry);
  return startLightMats;
}

interface PlacedStand {
  cx: number;
  cy: number;
  cz: number;
  yaw: number;
  inX: number;
  inZ: number;
  alongX: number;
  alongZ: number;
}

function isGrandstandFootprintClear(
  gcx: number,
  gcz: number,
  ax: number,
  az: number,
  inX: number,
  inZ: number,
  standLen: number,
  standDepth: number,
  terrain: TerrainField,
  placed: PlacedStand[],
): boolean {
  // Verify dense 5x3 footprint grid (including front roof awning overhang) is strictly clear of EVERY track segment
  for (const lx of [-standLen * 0.52, -standLen * 0.26, 0, standLen * 0.26, standLen * 0.52]) {
    for (const lz of [-standDepth * 0.52, 0, standDepth * 0.52 + 1.8]) {
      const px = gcx + ax * lx + inX * lz;
      const pz = gcz + az * lx + inZ * lz;
      if (!terrain.isClearOfTrack(px, pz, 1.1)) return false;
    }
  }
  // Prevent overlapping another already-placed grandstand
  for (const prev of placed) {
    if (Math.hypot(gcx - prev.cx, gcz - prev.cz) < standLen * 0.96) return false;
  }
  return true;
}

function findGrandstandPlacements(
  spline: TrackSpline,
  terrain: TerrainField,
  standLen: number,
  standDepth: number,
): PlacedStand[] {
  // Candidate straight sections flanking Start/Finish + optional mid-lap straight
  const candidateS: number[] = [
    spline.wrapS(spline.totalLength - 32),
    spline.wrapS(34),
    spline.wrapS(spline.totalLength - 76),
  ];

  // Also search for one flat straight around mid-lap for a bonus mid-circuit grandstand
  for (let frac = 0.42; frac <= 0.65; frac += 0.07) {
    const sCand = spline.totalLength * frac;
    const a = spline.sampleAtS(sCand - 18);
    const b = spline.sampleAtS(sCand);
    const c = spline.sampleAtS(sCand + 18);
    if (
      Math.max(Math.abs(a.curvature), Math.abs(b.curvature), Math.abs(c.curvature)) < 0.0055 &&
      Math.abs(b.bank) < 0.14
    ) {
      candidateS.push(sCand);
      break;
    }
  }

  const placed: PlacedStand[] = [];
  for (const sVal of candidateS) {
    const smp = spline.sampleAtS(sVal);
    const sPrev = spline.sampleAtS(sVal - 16);
    const sNext = spline.sampleAtS(sVal + 16);
    if (
      Math.max(Math.abs(sPrev.curvature), Math.abs(smp.curvature), Math.abs(sNext.curvature)) >
        0.009 ||
      Math.abs(smp.bank) > 0.17
    ) {
      continue;
    }

    for (const side of [-1, 1]) {
      const setback = 5.6;
      const centerDist = smp.halfWidth + spline.def.wallOffset + setback + standDepth * 0.5;
      const gcx = smp.pos.x + smp.flatRight.x * side * centerDist;
      const gcz = smp.pos.z + smp.flatRight.z * side * centerDist;
      const inX = -smp.flatRight.x * side;
      const inZ = -smp.flatRight.z * side;
      const alongLen = Math.hypot(smp.tangent.x, smp.tangent.z) || 1;
      const ax = smp.tangent.x / alongLen;
      const az = smp.tangent.z / alongLen;

      if (
        !isGrandstandFootprintClear(
          gcx,
          gcz,
          ax,
          az,
          inX,
          inZ,
          standLen,
          standDepth,
          terrain,
          placed,
        )
      ) {
        continue;
      }

      placed.push({
        cx: gcx,
        cy: smp.pos.y - 0.35,
        cz: gcz,
        yaw: Math.atan2(inX, inZ),
        inX,
        inZ,
        alongX: ax,
        alongZ: az,
      });
      // Register 3 overlapping circles covering the 34m x 15m grandstand footprint + roof awning
      terrain.addExclusionZone(gcx, gcz, 12.0);
      terrain.addExclusionZone(gcx - ax * 11.5, gcz - az * 11.5, 11.0);
      terrain.addExclusionZone(gcx + ax * 11.5, gcz + az * 11.5, 11.0);
      if (placed.length >= 4) return placed;
    }
  }
  return placed;
}

function buildGrandstandStructures(
  group: THREE.Group,
  theme: TrackThemePalette,
  terrain: TerrainField,
  placed: PlacedStand[],
  standLen: number,
  standDepth: number,
  tierCount: number,
  disposables: Array<{ dispose: () => void }>,
): void {
  const baseParts: THREE.BufferGeometry[] = [];
  const baseDeck = paintGeometry(
    new THREE.BoxGeometry(standLen, 1.0, standDepth),
    theme.isNight ? '#242b45' : '#9ca8ba',
  );
  baseDeck.translate(0, -0.2, 0);
  baseParts.push(baseDeck);

  // 4 rising concrete bleacher tiers
  for (let t = 0; t < tierCount; t++) {
    const tierY = 1.0 + t * 1.45;
    const tierZ = 4.6 - t * 2.55;
    const step = paintGeometry(
      new THREE.BoxGeometry(standLen - 0.8, 1.5, 2.7),
      t % 2 === 0 ? (theme.isNight ? '#353f66' : '#dce3ee') : theme.isNight ? '#2b3354' : '#c6d0df',
    );
    step.translate(0, tierY, tierZ);
    baseParts.push(step);
  }

  // Front safety parapet + back wall + side wing walls + steel roof struts
  const parapet = paintGeometry(
    new THREE.BoxGeometry(standLen, 1.45, 0.55),
    theme.isNight ? '#445282' : '#eef2f7',
  );
  parapet.translate(0, 1.4, standDepth * 0.5 - 0.3);
  baseParts.push(parapet);

  const backWall = paintGeometry(
    new THREE.BoxGeometry(standLen, 10.6, 0.75),
    theme.isNight ? '#1e243d' : '#b7c2d4',
  );
  backWall.translate(0, 5.3, -standDepth * 0.5 + 0.4);
  baseParts.push(backWall);

  for (const s of [-1, 1]) {
    const sideWall = paintGeometry(
      new THREE.BoxGeometry(0.75, 7.2, standDepth),
      theme.isNight ? '#262e4d' : '#c9d3e2',
    );
    sideWall.translate(s * (standLen * 0.5 - 0.38), 3.6, 0);
    baseParts.push(sideWall);
  }
  for (let p = -2; p <= 2; p++) {
    const strut = paintGeometry(
      new THREE.BoxGeometry(0.55, 11.4, 0.55),
      theme.isNight ? '#586a9e' : '#e2e8f0',
    );
    strut.translate(p * (standLen * 0.22), 5.7, -standDepth * 0.5 + 0.9);
    baseParts.push(strut);
  }

  const standBaseGeo = mergeGeometries(baseParts, true);
  const standBaseMat = createArcadeFacetMaterial(theme, {
    vertexColors: true,
    specStrength: 0.2,
    rimStrength: 0.12,
  });

  // Sloped vibrant arcade awning roof + colored front fascia trim
  const roofParts: THREE.BufferGeometry[] = [];
  const awningColorA = theme.barrierSecondary;
  const awningColorB = theme.curbPrimary;
  const bayCount = 6;
  const bayW = (standLen + 1.2) / bayCount;
  for (let b = 0; b < bayCount; b++) {
    const bay = paintGeometry(
      new THREE.BoxGeometry(bayW - 0.08, 0.45, standDepth + 2.4),
      b % 2 === 0 ? awningColorA : '#f8fafc',
    );
    bay.rotateX(0.14);
    bay.translate(-((standLen + 1.2) * 0.5) + (b + 0.5) * bayW, 11.1, 0.7);
    roofParts.push(bay);
  }
  const fascia = paintGeometry(new THREE.BoxGeometry(standLen + 1.4, 1.15, 0.45), awningColorB);
  fascia.translate(0, 10.1, standDepth * 0.5 + 1.6);
  roofParts.push(fascia);

  const standRoofGeo = mergeGeometries(roofParts, true);
  const standRoofMat = createArcadeFacetMaterial(theme, {
    vertexColors: true,
    emissive: theme.isNight ? '#1a2448' : '#000000',
    specStrength: 0.34,
    rimStrength: 0.2,
  });

  const plinthGeo = new THREE.BoxGeometry(standLen, 1.0, standDepth);
  plinthGeo.translate(0, -0.5, 0);
  const plinthMat = createArcadeFacetMaterial(theme, {
    color: theme.isNight ? '#242b45' : '#9ca8ba',
    specStrength: 0.14,
    rimStrength: 0.08,
  });

  const baseInst = new THREE.InstancedMesh(standBaseGeo, standBaseMat, placed.length);
  baseInst.name = 'grandstand-base';
  const plinthInst = new THREE.InstancedMesh(plinthGeo, plinthMat, placed.length);
  plinthInst.name = 'grandstand-plinth';
  const roofInst = new THREE.InstancedMesh(standRoofGeo, standRoofMat, placed.length);
  roofInst.name = 'grandstand-roof';
  const dummy = new THREE.Object3D();
  const waterY = theme.waterY ?? Infinity;
  placed.forEach((st, idx) => {
    let minG = Math.min(terrain.sampleY(st.cx, st.cz), waterY);
    for (const lx of [-standLen * 0.48, standLen * 0.48]) {
      for (const lz of [-standDepth * 0.48, standDepth * 0.48]) {
        const px = st.cx + st.alongX * lx + st.inX * lz;
        const pz = st.cz + st.alongZ * lx + st.inZ * lz;
        const g = terrain.sampleY(px, pz);
        if (g < minG) minG = g;
      }
    }
    const plinthH = Math.max(4.0, st.cy - minG + 3.5);

    dummy.position.set(st.cx, st.cy, st.cz);
    dummy.rotation.set(0, st.yaw, 0);
    dummy.scale.set(1, 1, 1);
    dummy.updateMatrix();
    baseInst.setMatrixAt(idx, dummy.matrix);
    roofInst.setMatrixAt(idx, dummy.matrix);

    dummy.scale.set(1, plinthH, 1);
    dummy.updateMatrix();
    plinthInst.setMatrixAt(idx, dummy.matrix);
  });
  baseInst.instanceMatrix.needsUpdate = true;
  plinthInst.instanceMatrix.needsUpdate = true;
  roofInst.instanceMatrix.needsUpdate = true;
  group.add(baseInst, plinthInst, roofInst);
  disposables.push(standBaseGeo, standBaseMat, plinthGeo, plinthMat, standRoofGeo, standRoofMat);
}

function buildGrandstandCrowd(
  group: THREE.Group,
  theme: TrackThemePalette,
  placed: PlacedStand[],
  standLen: number,
  tierCount: number,
  rng: () => number,
  disposables: Array<{ dispose: () => void }>,
  animatedProps: Array<{ obj: THREE.Object3D; update: (t: number) => void }>,
): void {
  const torsoGeo = new THREE.BoxGeometry(0.62, 0.85, 0.36);
  torsoGeo.translate(0, 0.42, 0);
  const headGeo = new THREE.OctahedronGeometry(0.24, 0);
  headGeo.translate(0, 1.08, 0);
  const armL = new THREE.BoxGeometry(0.18, 0.58, 0.18);
  armL.rotateZ(0.45);
  armL.translate(-0.42, 1.02, 0.04);
  const armR = new THREE.BoxGeometry(0.18, 0.58, 0.18);
  armR.rotateZ(-0.45);
  armR.translate(0.42, 1.02, 0.04);
  const specGeo = mergeGeometries([torsoGeo, headGeo, armL, armR], true);
  const specMat = createArcadeFacetMaterial(theme, {
    color: '#ffffff',
    emissive: theme.isNight ? '#1f2847' : '#000000',
    specStrength: 0.18,
    rimStrength: 0.15,
  });
  disposables.push(specGeo, specMat);

  const crowdPalette = [
    '#ff2e4c',
    '#ffd000',
    '#00d4ff',
    '#ffffff',
    '#ff7a00',
    '#22e06b',
    '#3b82f6',
    '#ff52b8',
  ];
  const specData: Array<{
    x: number;
    y: number;
    z: number;
    cosY: number;
    sinY: number;
    sc: number;
    phase: number;
    speed: number;
    col: THREE.Color;
  }> = [];

  for (const st of placed) {
    const cosY = Math.cos(st.yaw);
    const sinY = Math.sin(st.yaw);
    for (let tier = 0; tier < tierCount; tier++) {
      const localY = 1.78 + tier * 1.45;
      const localZ = 4.65 - tier * 2.55;
      for (let lx = -standLen * 0.44; lx <= standLen * 0.44; lx += 1.95) {
        if (rng() > 0.78) continue;
        const jx = lx + (rng() - 0.5) * 0.65;
        const jz = localZ + (rng() - 0.5) * 0.38;
        const wx = st.cx + jx * cosY + jz * sinY;
        const wz = st.cz - jx * sinY + jz * cosY;
        specData.push({
          x: wx,
          y: st.cy + localY,
          z: wz,
          cosY,
          sinY,
          sc: 0.88 + rng() * 0.28,
          phase: rng() * Math.PI * 2,
          speed: 4.5 + rng() * 3.8,
          col: new THREE.Color(crowdPalette[Math.floor(rng() * crowdPalette.length)]),
        });
      }
    }
  }

  if (specData.length === 0) return;
  const dummy = new THREE.Object3D();
  const crowdInst = new THREE.InstancedMesh(specGeo, specMat, specData.length);
  crowdInst.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
  specData.forEach((sp, idx) => {
    dummy.position.set(sp.x, sp.y, sp.z);
    dummy.rotation.set(0, Math.atan2(sp.sinY, sp.cosY), 0);
    dummy.scale.set(sp.sc, sp.sc, sp.sc);
    dummy.updateMatrix();
    crowdInst.setMatrixAt(idx, dummy.matrix);
    crowdInst.setColorAt(idx, sp.col);
  });
  if (crowdInst.instanceColor) crowdInst.instanceColor.needsUpdate = true;
  crowdInst.instanceMatrix.needsUpdate = true;
  group.add(crowdInst);

  // Ultra-fast direct Matrix4 array update (zero allocations per frame!)
  const arr = crowdInst.instanceMatrix.array as Float32Array;
  animatedProps.push({
    obj: crowdInst,
    update: (t) => {
      for (let i = 0; i < specData.length; i++) {
        const sp = specData[i];
        const bounce = Math.abs(Math.sin(t * sp.speed + sp.phase)) * 0.44;
        const stretch = 1.0 + bounce * 0.24;
        const off = i * 16;
        arr[off + 5] = sp.sc * stretch;
        arr[off + 13] = sp.y + bounce;
      }
      crowdInst.instanceMatrix.needsUpdate = true;
    },
  });
}

/**
 * Race-Day Start/Finish Grandstands & Animated Cheering Crowds (3 draw calls total!).
 * Rigorously checks all 9 footprint points with `isClearOfTrack` so stands never clip any road.
 */
function buildGrandstandsAndCrowds(
  group: THREE.Group,
  spline: TrackSpline,
  theme: TrackThemePalette,
  terrain: TerrainField,
  disposables: Array<{ dispose: () => void }>,
  animatedProps: Array<{ obj: THREE.Object3D; update: (t: number) => void }>,
): void {
  const rng = mulberry32(spline.def.seed * 6131 + 99);
  const standLen = 34;
  const standDepth = 13.5;
  const tierCount = 4;

  const placed = findGrandstandPlacements(spline, terrain, standLen, standDepth);
  if (placed.length === 0) return;

  buildGrandstandStructures(
    group,
    theme,
    terrain,
    placed,
    standLen,
    standDepth,
    tierCount,
    disposables,
  );
  buildGrandstandCrowd(group, theme, placed, standLen, tierCount, rng, disposables, animatedProps);
}

function detectSharpCornerEntries(
  spline: TrackSpline,
): Array<{ sEntry: number; turnSign: number }> {
  const N = spline.sampleCount;
  const cornerEntries: Array<{ sEntry: number; turnSign: number }> = [];
  let inSharp = false;
  let curEntryS = 0;
  let curPeakK = 0;
  let curTurnSign = 1;

  for (let i = 0; i < N; i++) {
    const smp = spline.samples[i];
    const absK = Math.abs(smp.curvature);
    if (absK > 0.018) {
      if (!inSharp) {
        inSharp = true;
        curEntryS = smp.s;
        curPeakK = absK;
        curTurnSign = Math.sign(smp.curvature);
      } else if (absK > curPeakK) {
        curPeakK = absK;
        curTurnSign = Math.sign(smp.curvature);
      }
    } else if (inSharp && absK < 0.011) {
      inSharp = false;
      const prev = cornerEntries[cornerEntries.length - 1];
      if (!prev || Math.abs(spline.deltaS(prev.sEntry, curEntryS)) > 65) {
        cornerEntries.push({ sEntry: curEntryS, turnSign: curTurnSign });
      }
    }
  }
  if (inSharp) {
    const prev = cornerEntries[cornerEntries.length - 1];
    if (!prev || Math.abs(spline.deltaS(prev.sEntry, curEntryS)) > 65) {
      cornerEntries.push({ sEntry: curEntryS, turnSign: curTurnSign });
    }
  }
  return cornerEntries;
}

function buildBrakingDistanceBoards(
  group: THREE.Group,
  spline: TrackSpline,
  theme: TrackThemePalette,
  terrain: TerrainField,
  wallH: number,
  waterY: number,
  postMatrices: THREE.Matrix4[],
  bracketMatrices: THREE.Matrix4[],
  disposables: Array<{ dispose: () => void }>,
): void {
  const cornerEntries = detectSharpCornerEntries(spline);
  const brakeDistances = [150, 100, 50] as const;
  const brakeMatsByDist: Record<number, THREE.Matrix4[]> = { 150: [], 100: [], 50: [] };
  const brakeW = 2.2;
  const brakeH = 1.5;
  const dummy = new THREE.Object3D();
  const basisMat = new THREE.Matrix4();
  const q = new THREE.Quaternion();

  for (const entry of cornerEntries) {
    for (const distM of brakeDistances) {
      const sBoard = spline.wrapS(entry.sEntry - distM);
      if (Math.abs(spline.deltaS(0, sBoard)) < 18) continue;
      const smp = spline.sampleAtS(sBoard);
      if (Math.abs(smp.curvature) > 0.017) continue;

      const outside = entry.turnSign;
      const boardLat = outside * (smp.halfWidth + spline.def.wallOffset + 1.92);
      const boardCenterH = wallH + 1.35;
      const bx = smp.pos.x + smp.right.x * boardLat + smp.up.x * boardCenterH;
      const by = smp.pos.y + smp.right.y * boardLat + smp.up.y * boardCenterH;
      const bz = smp.pos.z + smp.right.z * boardLat + smp.up.z * boardCenterH;

      const outLat = outside * (smp.halfWidth + spline.def.wallOffset + 3.05);
      const ox = smp.pos.x + smp.right.x * outLat;
      const oz = smp.pos.z + smp.right.z * outLat;
      const deckY = smp.pos.y + smp.right.y * boardLat;
      if (
        !terrain.isClearOfNonLocalTrack3D(
          bx,
          bz,
          1.8,
          deckY - 1.0,
          deckY + boardCenterH + 1.2,
          sBoard,
          36,
        ) ||
        !terrain.isClearOfNonLocalTrack3D(
          ox,
          oz,
          1.4,
          deckY - 1.0,
          deckY + boardCenterH + 1.2,
          sBoard,
          36,
        ) ||
        !terrain.isClearOfExclusions(bx, bz, 1.8)
      ) {
        continue;
      }

      basisMat.makeBasis(
        new THREE.Vector3(smp.right.x, smp.right.y, smp.right.z),
        new THREE.Vector3(smp.up.x, smp.up.y, smp.up.z),
        new THREE.Vector3(-smp.tangent.x, -smp.tangent.y, -smp.tangent.z),
      );
      q.setFromRotationMatrix(basisMat);

      dummy.position.set(bx, by, bz);
      dummy.quaternion.copy(q);
      dummy.scale.set(1, 1, 1);
      dummy.updateMatrix();
      brakeMatsByDist[distM].push(dummy.matrix.clone());

      const minG = Math.min(
        Math.min(terrain.sampleY(ox, oz), waterY),
        Math.min(terrain.sampleY(bx, bz), waterY),
      );
      if (deckY - minG <= 4.5) {
        const halfSep = 0.68;
        for (const s of [-1, 1]) {
          const pLat = boardLat + s * halfSep;
          const px = smp.pos.x + smp.right.x * pLat;
          const pz = smp.pos.z + smp.right.z * pLat;
          const pDeckY = smp.pos.y + smp.right.y * pLat;
          const pg = Math.min(terrain.sampleY(px, pz), waterY);
          const topY = pDeckY + boardCenterH - brakeH * 0.44;
          const botY = pg - 0.8;
          const postH = Math.max(1.2, topY - botY);
          dummy.position.set(px, botY + postH * 0.5, pz);
          dummy.rotation.set(0, Math.atan2(-smp.tangent.x, -smp.tangent.z), 0);
          dummy.scale.set(1, postH, 1);
          dummy.updateMatrix();
          postMatrices.push(dummy.matrix.clone());
        }
      } else {
        const barLat = outside * (smp.halfWidth + spline.def.wallOffset + 0.84);
        dummy.position.set(
          smp.pos.x + smp.right.x * barLat + smp.up.x * wallH,
          smp.pos.y + smp.right.y * barLat + smp.up.y * wallH,
          smp.pos.z + smp.right.z * barLat + smp.up.z * wallH,
        );
        dummy.quaternion.copy(q);
        dummy.scale.set(outside, 1, 1);
        dummy.updateMatrix();
        bracketMatrices.push(dummy.matrix.clone());
      }
    }
  }

  const brakeGeo = new THREE.PlaneGeometry(brakeW, brakeH);
  let hasAnyBrakeBoards = false;
  for (let dIdx = 0; dIdx < brakeDistances.length; dIdx++) {
    const distM = brakeDistances[dIdx];
    const mats = brakeMatsByDist[distM];
    if (mats.length === 0) continue;
    hasAnyBrakeBoards = true;
    const barCount = 3 - dIdx;

    const tex = createCanvasTexture(256, 160, (ctx, w, h) => {
      ctx.fillStyle = theme.isNight ? '#0e1635' : '#f8fafc';
      ctx.fillRect(0, 0, w, h);

      ctx.strokeStyle = theme.isNight ? '#00f5ff' : '#111827';
      ctx.lineWidth = 10;
      ctx.strokeRect(5, 5, w - 10, h - 10);

      ctx.fillStyle = theme.isNight ? '#ff2a85' : '#e62429';
      const barW = 46;
      const gap = 14;
      const totalW = barCount * barW + (barCount - 1) * gap;
      const startX = (w - totalW) * 0.5;
      for (let b = 0; b < barCount; b++) {
        ctx.fillRect(startX + b * (barW + gap), 16, barW, 20);
      }

      ctx.fillStyle = theme.isNight ? '#ffffff' : '#0f172a';
      ctx.font = '900 84px system-ui, -apple-system, sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(String(distM), w * 0.5, 98);
    });

    const mat = createArcadeFacetMaterial(theme, {
      map: tex,
      specStrength: 0.22,
      rimStrength: 0.1,
      side: THREE.DoubleSide,
    });
    if (theme.isNight) mat.uniforms.uColor.value.setRGB(1.72, 1.72, 1.72);
    const inst = new THREE.InstancedMesh(brakeGeo, mat, mats.length);
    inst.name = 'braking-board';
    mats.forEach((m, idx) => inst.setMatrixAt(idx, m));
    inst.instanceMatrix.needsUpdate = true;
    group.add(inst);
    disposables.push(tex, mat);
  }
  if (hasAnyBrakeBoards) {
    disposables.push(brakeGeo);
  } else {
    brakeGeo.dispose();
  }
}

function buildCornerChevronBoards(
  group: THREE.Group,
  spline: TrackSpline,
  theme: TrackThemePalette,
  terrain: TerrainField,
  wallH: number,
  postMatrices: THREE.Matrix4[],
  disposables: Array<{ dispose: () => void }>,
): void {
  const N = spline.sampleCount;
  const dummy = new THREE.Object3D();
  const basisMat = new THREE.Matrix4();
  const q = new THREE.Quaternion();

  const chevTex = createCanvasTexture(256, 128, (ctx, w, h) => {
    ctx.fillStyle = theme.isNight ? '#0c1330' : '#ffd000';
    ctx.fillRect(0, 0, w, h);

    ctx.strokeStyle = theme.isNight ? '#00f5ff' : '#11141c';
    ctx.lineWidth = 8;
    ctx.strokeRect(4, 4, w - 8, h - 8);

    ctx.fillStyle = theme.isNight ? '#00f5ff' : '#11141c';
    for (let k = 0; k < 3; k++) {
      const ox = 20 + k * 74;
      ctx.beginPath();
      ctx.moveTo(ox, 16);
      ctx.lineTo(ox + 38, 16);
      ctx.lineTo(ox + 68, h * 0.5);
      ctx.lineTo(ox + 38, h - 16);
      ctx.lineTo(ox, h - 16);
      ctx.lineTo(ox + 30, h * 0.5);
      ctx.closePath();
      ctx.fill();
    }
  });
  const chevMat = createArcadeFacetMaterial(theme, {
    map: chevTex,
    specStrength: 0.25,
    rimStrength: 0.12,
    side: THREE.DoubleSide,
  });
  if (theme.isNight) chevMat.uniforms.uColor.value.setRGB(1.78, 1.78, 1.78);
  const chevGeo = new THREE.PlaneGeometry(3.6, 1.75);

  let maxTrackCurv = 0;
  for (let i = 0; i < N; i++) {
    const ak = Math.abs(spline.samples[i].curvature);
    if (ak > maxTrackCurv) maxTrackCurv = ak;
  }
  const curvThreshold = maxTrackCurv > 0.016 ? 0.016 : 0.0115;

  const chevMatrices: THREE.Matrix4[] = [];
  const chevStep = Math.max(1, Math.round(16 / spline.sampleStep));
  for (let i = 0; i < N; i += chevStep) {
    const smp = spline.samples[i];
    if (Math.abs(smp.curvature) < curvThreshold) continue;
    if (Math.abs(spline.deltaS(0, smp.s)) < 18) continue;

    const outside = Math.sign(smp.curvature);
    const barLat = outside * (smp.halfWidth + spline.def.wallOffset + 0.84);
    const boardH = wallH + 1.15;
    const cx = smp.pos.x + smp.right.x * barLat + smp.up.x * boardH;
    const cy = smp.pos.y + smp.right.y * barLat + smp.up.y * boardH;
    const cz = smp.pos.z + smp.right.z * barLat + smp.up.z * boardH;
    const deckY = smp.pos.y + smp.right.y * barLat;
    if (!terrain.isClearOfNonLocalTrack3D(cx, cz, 2.2, deckY, deckY + boardH + 1.2, smp.s, 32)) {
      continue;
    }

    basisMat.makeBasis(
      new THREE.Vector3(
        -outside * smp.tangent.x,
        -outside * smp.tangent.y,
        -outside * smp.tangent.z,
      ),
      new THREE.Vector3(smp.up.x, smp.up.y, smp.up.z),
      new THREE.Vector3(-outside * smp.right.x, -outside * smp.right.y, -outside * smp.right.z),
    );
    q.setFromRotationMatrix(basisMat);

    dummy.position.set(cx, cy, cz);
    dummy.quaternion.copy(q);
    dummy.scale.set(outside > 0 ? -1 : 1, 1, 1);
    dummy.updateMatrix();
    chevMatrices.push(dummy.matrix.clone());

    const postH = 1.75;
    const postCenterH = wallH - 0.65 + postH * 0.5;
    for (const s of [-1, 1]) {
      const alongOff = s * 1.15;
      dummy.position.set(
        smp.pos.x + smp.right.x * barLat + smp.tangent.x * alongOff + smp.up.x * postCenterH,
        smp.pos.y + smp.right.y * barLat + smp.tangent.y * alongOff + smp.up.y * postCenterH,
        smp.pos.z + smp.right.z * barLat + smp.tangent.z * alongOff + smp.up.z * postCenterH,
      );
      dummy.quaternion.copy(q);
      dummy.scale.set(1, postH, 1);
      dummy.updateMatrix();
      postMatrices.push(dummy.matrix.clone());
    }
  }

  if (chevMatrices.length > 0) {
    const inst = new THREE.InstancedMesh(chevGeo, chevMat, chevMatrices.length);
    inst.name = 'chevron-board';
    chevMatrices.forEach((m, idx) => inst.setMatrixAt(idx, m));
    inst.instanceMatrix.needsUpdate = true;
    group.add(inst);
    disposables.push(chevTex, chevMat, chevGeo);
  } else {
    chevTex.dispose();
    chevMat.dispose();
    chevGeo.dispose();
  }
}

function buildSignMountingHardware(
  group: THREE.Group,
  theme: TrackThemePalette,
  postMatrices: THREE.Matrix4[],
  bracketMatrices: THREE.Matrix4[],
  disposables: Array<{ dispose: () => void }>,
): void {
  const postMat = createArcadeFacetMaterial(theme, {
    color: theme.isNight ? '#586996' : '#cbd5e1',
    metallic: 0.45,
    specStrength: 0.4,
  });
  let usedPostMat = false;
  if (postMatrices.length > 0) {
    const postGeo = new THREE.BoxGeometry(0.16, 1.0, 0.16);
    const inst = new THREE.InstancedMesh(postGeo, postMat, postMatrices.length);
    inst.name = 'sign-posts';
    postMatrices.forEach((m, idx) => inst.setMatrixAt(idx, m));
    inst.instanceMatrix.needsUpdate = true;
    group.add(inst);
    disposables.push(postGeo);
    usedPostMat = true;
  }
  if (bracketMatrices.length > 0) {
    const vertBar = new THREE.BoxGeometry(0.18, 2.05, 0.18);
    vertBar.translate(0, 0.375, -0.09);
    const horizArm = new THREE.BoxGeometry(1.75, 0.16, 0.16);
    horizArm.translate(0.875, 1.35, -0.09);
    const brace = new THREE.BoxGeometry(0.14, 1.32, 0.14);
    brace.rotateZ(-0.78);
    brace.translate(0.46, 0.85, -0.09);
    const bracketGeo = mergeGeometries([vertBar, horizArm, brace], true);
    const inst = new THREE.InstancedMesh(bracketGeo, postMat, bracketMatrices.length);
    inst.name = 'sign-posts';
    bracketMatrices.forEach((m, idx) => inst.setMatrixAt(idx, m));
    inst.instanceMatrix.needsUpdate = true;
    group.add(inst);
    disposables.push(bracketGeo);
    usedPostMat = true;
  }
  if (usedPostMat) {
    disposables.push(postMat);
  } else {
    postMat.dispose();
  }
}

/**
 * Auto-place 150m / 100m / 50m Braking Distance Marker Boards before every sharp corner
 * (`|curvature| > 0.018`) AND crisp upgraded `>>>` Corner Chevron Warning Boards on sharp turns,
 * sharing 1 InstancedMesh for all mounting posts and properly tracking banked curve wall heights!
 */
function buildSignageAndBrakingBoards(
  group: THREE.Group,
  spline: TrackSpline,
  theme: TrackThemePalette,
  terrain: TerrainField,
  disposables: Array<{ dispose: () => void }>,
): void {
  const wallH = theme.isNight ? 1.55 : 1.32;
  const waterY = theme.waterY ?? Infinity;
  const postMatrices: THREE.Matrix4[] = [];
  const bracketMatrices: THREE.Matrix4[] = [];

  buildBrakingDistanceBoards(
    group,
    spline,
    theme,
    terrain,
    wallH,
    waterY,
    postMatrices,
    bracketMatrices,
    disposables,
  );
  buildCornerChevronBoards(group, spline, theme, terrain, wallH, postMatrices, disposables);
  buildSignMountingHardware(group, theme, postMatrices, bracketMatrices, disposables);
}

/**
 * Overhead Trackside Sponsor / Theme Arches (2-3 vibrant arcade banners spaced around each circuit).
 */
function buildSponsorArches(
  group: THREE.Group,
  spline: TrackSpline,
  theme: TrackThemePalette,
  terrain: TerrainField,
  occupiedArchS: number[],
  disposables: Array<{ dispose: () => void }>,
): void {
  const cupBannerByTheme: Record<
    TrackThemeId,
    { label: string; bgA: string; bgB: string; accent: string }
  > = {
    coastal: { label: 'COASTAL SUN GP', bgA: '#0077e6', bgB: '#00b4d8', accent: '#ffd000' },
    alpine: { label: 'ALPINE SUMMIT GP', bgA: '#0b47a1', bgB: '#1e88e5', accent: '#ff3131' },
    neotokyo: { label: 'SHUTO EXPRESSWAY', bgA: '#13163d', bgB: '#3a0ca3', accent: '#00f5ff' },
    europe: { label: 'GRAN PREMIO', bgA: '#145a32', bgB: '#1d8348', accent: '#ffd166' },
    americana: { label: 'RED ROCK 500', bgA: '#a4161a', bgB: '#d62828', accent: '#ffbe0b' },
    outback: { label: 'OUTBACK RALLY', bgA: '#9e2a2b', bgB: '#e07a22', accent: '#ffe66d' },
    frost: { label: 'AURORA CIRCUIT', bgA: '#0c2d4d', bgB: '#0077b6', accent: '#72efdd' },
    fantasy: { label: 'SKYWAY HYPER GP', bgA: '#240046', bgB: '#7b2cbf', accent: '#00f5d4' },
  };

  const bannerSpecs = [
    cupBannerByTheme[theme.id],
    {
      label: 'TURBO 300CC',
      bgA: theme.isNight ? '#1b0f3b' : '#d62828',
      bgB: theme.isNight ? '#ff007f' : '#ff6b00',
      accent: '#fff200',
    },
    {
      label: 'ATPROTO RACING',
      bgA: theme.isNight ? '#0a1f44' : '#0050d8',
      bgB: theme.isNight ? '#0077b6' : '#00a8ff',
      accent: '#ffffff',
    },
  ];

  const targetFracs = [0.28, 0.59, 0.83];
  const legMatrices: THREE.Matrix4[] = [];
  const neonTrimMatrices: THREE.Matrix4[] = [];
  const dummy = new THREE.Object3D();
  const basisMat = new THREE.Matrix4();
  const q = new THREE.Quaternion();
  const waterY = theme.waterY ?? Infinity;

  const archH = 10.6;
  let placedCount = 0;

  for (let idx = 0; idx < targetFracs.length; idx++) {
    const sCand = spline.totalLength * targetFracs[idx];
    // Skip if too close to any existing overhead arch (Start gantry or Suspension bridge)
    let conflict = false;
    for (const occ of occupiedArchS) {
      if (Math.abs(spline.deltaS(occ, sCand)) < 95) {
        conflict = true;
        break;
      }
    }
    if (conflict) continue;

    const smp = spline.sampleAtS(sCand);
    if (smp.isLoop || Math.abs(smp.bank) > 0.72) continue;
    if (spline.hasStuntFeatures && spline.def.stuntFeatures) {
      const tf = targetFracs[idx];
      if (
        evalTunnelFactorAtFrac(spline.def.stuntFeatures, tf) > 0.02 ||
        getChasmGapAtFrac(spline.def.stuntFeatures, tf) ||
        getDrawbridgeAtFrac(spline.def.stuntFeatures, tf)
      ) {
        continue;
      }
    }
    // Center legs cleanly on the outer concrete barrier cap (wallOffset + 0.94, width 0.78 -> inner face +0.55)
    const halfSpan = smp.halfWidth + spline.def.wallOffset + 0.94;
    const lx = smp.pos.x - smp.right.x * halfSpan;
    const lz = smp.pos.z - smp.right.z * halfSpan;
    const rx = smp.pos.x + smp.right.x * halfSpan;
    const rz = smp.pos.z + smp.right.z * halfSpan;
    const lDeckY = smp.pos.y - smp.right.y * halfSpan;
    const rDeckY = smp.pos.y + smp.right.y * halfSpan;
    if (
      !terrain.isClearOfNonLocalTrack3D(
        lx,
        lz,
        2.5,
        lDeckY - 2.0,
        lDeckY + archH + 1.5,
        sCand,
        40,
      ) ||
      !terrain.isClearOfNonLocalTrack3D(
        rx,
        rz,
        2.5,
        rDeckY - 2.0,
        rDeckY + archH + 1.5,
        sCand,
        40,
      ) ||
      !terrain.isClearOfNonLocalTrack3D(
        smp.pos.x,
        smp.pos.z,
        2.5,
        smp.pos.y + 7.5,
        smp.pos.y + archH + 1.5,
        sCand,
        40,
      )
    ) {
      continue;
    }

    occupiedArchS.push(sCand);
    const spec = bannerSpecs[placedCount % bannerSpecs.length];
    placedCount++;

    basisMat.makeBasis(
      new THREE.Vector3(smp.right.x, smp.right.y, smp.right.z),
      new THREE.Vector3(smp.up.x, smp.up.y, smp.up.z),
      new THREE.Vector3(-smp.tangent.x, -smp.tangent.y, -smp.tangent.z),
    );
    q.setFromRotationMatrix(basisMat);

    // Twin sleek steel gantry legs: rooted to ground on terrain roads, bolted flush onto concrete parapet on viaducts!
    for (const side of [-1, 1]) {
      const d = side * halfSpan;
      const px = smp.pos.x + smp.right.x * d;
      const pz = smp.pos.z + smp.right.z * d;
      const deckY = smp.pos.y + smp.right.y * d;
      const localGround = Math.min(terrain.sampleY(px, pz), waterY);
      const botRel =
        deckY - localGround <= 5.5
          ? -(deckY - localGround) / Math.max(0.82, smp.up.y) - 1.2
          : -1.75;
      const topRel = archH + 0.1;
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

    // Crisp arcade overhead sponsor banner beam
    const tex = createCanvasTexture(1024, 192, (ctx, w, h) => {
      const grad = ctx.createLinearGradient(0, 0, w, 0);
      grad.addColorStop(0, spec.bgA);
      grad.addColorStop(0.5, spec.bgB);
      grad.addColorStop(1, spec.bgA);
      ctx.fillStyle = grad;
      ctx.fillRect(0, 0, w, h);

      // Diagonal arcade speed chevrons on flanks
      ctx.fillStyle = spec.accent;
      ctx.fillRect(0, 0, w, 12);
      ctx.fillRect(0, h - 12, w, 12);
      for (let k = 0; k < 3; k++) {
        const bx = 26 + k * 34;
        ctx.beginPath();
        ctx.moveTo(bx, 18);
        ctx.lineTo(bx + 20, 18);
        ctx.lineTo(bx - 4, h - 18);
        ctx.lineTo(bx - 24, h - 18);
        ctx.closePath();
        ctx.fill();

        const rx2 = w - 26 - k * 34;
        ctx.beginPath();
        ctx.moveTo(rx2, 18);
        ctx.lineTo(rx2 - 20, 18);
        ctx.lineTo(rx2 + 4, h - 18);
        ctx.lineTo(rx2 + 24, h - 18);
        ctx.closePath();
        ctx.fill();
      }

      ctx.font = 'italic 900 72px system-ui, -apple-system, sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillStyle = 'rgba(0,0,0,0.42)';
      ctx.fillText(spec.label, w * 0.5 + 4, h * 0.5 + 4);
      ctx.fillStyle = '#ffffff';
      ctx.fillText(spec.label, w * 0.5, h * 0.5);
    });

    const bannerMat = createArcadeFacetMaterial(theme, {
      map: tex,
      specStrength: 0.25,
      rimStrength: 0.12,
    });
    if (theme.isNight) bannerMat.uniforms.uColor.value.setRGB(1.68, 1.68, 1.68);
    const frameMat = createArcadeFacetMaterial(theme, {
      color: spec.accent,
      emissive: theme.isNight ? spec.accent : '#000000',
      specStrength: 0.35,
    });
    const beamSpan = halfSpan * 2 + 1.4;
    const beamGeo = new THREE.BoxGeometry(beamSpan, 2.35, 1.15);
    const beam = new THREE.Mesh(beamGeo, [
      frameMat,
      frameMat,
      frameMat,
      frameMat,
      bannerMat,
      bannerMat,
    ]);
    beam.name = 'sponsor-arch-beam';
    beam.position.set(
      smp.pos.x + smp.up.x * (archH - 1.15),
      smp.pos.y + smp.up.y * (archH - 1.15),
      smp.pos.z + smp.up.z * (archH - 1.15),
    );
    beam.quaternion.copy(q);
    group.add(beam);
    disposables.push(tex, bannerMat, frameMat, beamGeo);

    if (theme.isNight) {
      dummy.position.set(
        smp.pos.x + smp.up.x * (archH - 2.42),
        smp.pos.y + smp.up.y * (archH - 2.42),
        smp.pos.z + smp.up.z * (archH - 2.42),
      );
      dummy.quaternion.copy(q);
      dummy.scale.set(beamSpan, 1, 1);
      dummy.updateMatrix();
      neonTrimMatrices.push(dummy.matrix.clone());
    }
  }

  if (legMatrices.length > 0) {
    const legGeo = new THREE.BoxGeometry(0.78, 1.0, 1.25);
    const legMat = createArcadeFacetMaterial(theme, {
      color: theme.isNight ? '#3d4c7a' : '#e2e8f0',
      metallic: 0.3,
      specStrength: 0.38,
    });
    const inst = new THREE.InstancedMesh(legGeo, legMat, legMatrices.length);
    inst.name = 'sponsor-arch-legs';
    legMatrices.forEach((m, i) => inst.setMatrixAt(i, m));
    inst.instanceMatrix.needsUpdate = true;
    group.add(inst);
    disposables.push(legGeo, legMat);
  }

  if (neonTrimMatrices.length > 0) {
    const trimGeo = new THREE.BoxGeometry(1.0, 0.24, 0.32);
    const trimMat = createArcadeFacetMaterial(theme, {
      color: '#00f5ff',
      emissive: '#00f5ff',
      fogScale: 0.9,
    });
    trimMat.uniforms.uEmissive.value.multiplyScalar(1.3);
    const inst = new THREE.InstancedMesh(trimGeo, trimMat, neonTrimMatrices.length);
    inst.name = 'sponsor-arch-neon-trim';
    neonTrimMatrices.forEach((m, i) => inst.setMatrixAt(i, m));
    inst.instanceMatrix.needsUpdate = true;
    group.add(inst);
    disposables.push(trimGeo, trimMat);
  }
}

interface SceneryContext {
  group: THREE.Group;
  spline: TrackSpline;
  theme: TrackThemePalette;
  terrain: TerrainField;
  occupiedArchS: number[];
  disposables: Array<{ dispose: () => void }>;
  animatedProps: Array<{ obj: THREE.Object3D; update: (t: number) => void }>;
  rng: () => number;
  dummy: THREE.Object3D;
  colorTmp: THREE.Color;
  waterY: number;
}

function buildCoastalFerrisWheel(sctx: SceneryContext): void {
  const { group, spline, theme, terrain, disposables, animatedProps, waterY } = sctx;
  const { sampleY, isClearOfTrack } = terrain;
  // 1. Upgraded Landmark Rotating Ferris Wheel (placed FIRST so villas & palms stay strictly clear!)
  let wheelX = 0;
  let wheelZ = 0;
  let wheelYaw = 0;
  let foundWheel = false;
  const wheelFracs = [0.14, 0.28, 0.62, 0.78];
  const wheelDists = [84, 108, 136];
  for (const frac of wheelFracs) {
    if (foundWheel) break;
    const anchor = spline.sampleAtS(spline.totalLength * frac);
    for (const side of [-1, 1]) {
      if (foundWheel) break;
      for (const dist of wheelDists) {
        const cx = anchor.pos.x + anchor.flatRight.x * side * dist;
        const cz = anchor.pos.z + anchor.flatRight.z * side * dist;
        if (isClearOfTrack(cx, cz, 34)) {
          wheelX = cx;
          wheelZ = cz;
          wheelYaw = Math.atan2(anchor.tangent.x, anchor.tangent.z) + Math.PI * 0.5;
          foundWheel = true;
          break;
        }
      }
    }
  }
  if (foundWheel) {
    const cosW = Math.cos(wheelYaw);
    const sinW = Math.sin(wheelYaw);
    let minWheelG = Math.min(sampleY(wheelX, wheelZ), waterY);
    for (const lx of [-13, 13]) {
      for (const lz of [-5.5, 5.5]) {
        const g = sampleY(wheelX + lx * cosW + lz * sinW, wheelZ - lx * sinW + lz * cosW);
        if (g < minWheelG) minWheelG = g;
      }
    }
    const wheelBaseY = Math.max(sampleY(wheelX, wheelZ) - 1.5, waterY - 1.0);
    const plinthDrop = Math.max(3.5, wheelBaseY - minWheelG + 4.0);
    const wheelGroup = new THREE.Group();
    wheelGroup.position.set(wheelX, wheelBaseY, wheelZ);
    wheelGroup.rotation.y = wheelYaw;

    const legParts: THREE.BufferGeometry[] = [];
    for (const s of [-1, 1]) {
      for (const zOff of [-3.2, 3.2]) {
        const leg = new THREE.BoxGeometry(2.0, 46, 2.0);
        leg.rotateZ(s * 0.22);
        leg.translate(s * 9.5, 20, zOff);
        legParts.push(leg);
      }
    }
    const baseDeck = new THREE.BoxGeometry(28, plinthDrop + 2.25, 12);
    baseDeck.translate(0, 2.25 - (plinthDrop + 2.25) * 0.5, 0);
    legParts.push(baseDeck);
    const legsGeo = mergeGeometries(legParts, true);
    const supportMat = createArcadeFacetMaterial(theme, { color: '#f8fafc', specStrength: 0.35 });
    const legsMesh = new THREE.Mesh(legsGeo, supportMat);
    legsMesh.name = 'coastal-ferris-wheel-legs';
    wheelGroup.add(legsMesh);
    disposables.push(legsGeo, supportMat);

    const spinner = new THREE.Group();
    spinner.position.set(0, 40, 0);

    // Dual outer rims + 12 radial spokes merged into 1 crisp wheel geometry
    const rimParts: THREE.BufferGeometry[] = [];
    for (const zOff of [-2.2, 2.2]) {
      const rim = paintGeometry(new THREE.TorusGeometry(27, 0.85, 6, 20), '#ff3131');
      rim.translate(0, 0, zOff);
      rimParts.push(rim);
      const innerRim = paintGeometry(new THREE.TorusGeometry(16, 0.5, 6, 16), '#ffffff');
      innerRim.translate(0, 0, zOff);
      rimParts.push(innerRim);
    }
    for (let k = 0; k < 12; k++) {
      const ang = (k / 12) * Math.PI * 2;
      const spoke = paintGeometry(new THREE.BoxGeometry(0.65, 54, 0.65), '#f1f5f9');
      spoke.rotateZ(ang);
      rimParts.push(spoke);
    }
    const wheelFrameGeo = mergeGeometries(rimParts, true);
    const wheelFrameMat = createArcadeFacetMaterial(theme, {
      vertexColors: true,
      specStrength: 0.4,
    });
    spinner.add(new THREE.Mesh(wheelFrameGeo, wheelFrameMat));
    disposables.push(wheelFrameGeo, wheelFrameMat);

    // Glowing hub star + neon hub ring (catches Kawase bloom!)
    const hubRing = new THREE.TorusGeometry(5.5, 0.75, 6, 14);
    const hubCore = new THREE.OctahedronGeometry(3.4, 0);
    const hubGeo = mergeGeometries([hubRing, hubCore], true);
    const hubGlowMat = createArcadeFacetMaterial(theme, {
      color: '#ffd000',
      emissive: '#ffaa00',
      specStrength: 0.7,
    });
    hubGlowMat.uniforms.uEmissive.value.multiplyScalar(1.25);
    spinner.add(new THREE.Mesh(hubGeo, hubGlowMat));
    disposables.push(hubGeo, hubGlowMat);

    // 14 vibrant alternating gondolas merged into 1 single draw call!
    const podParts: THREE.BufferGeometry[] = [];
    const podColors = ['#ffd000', '#00d4ff', '#ff3b5c', '#29e368'];
    for (let k = 0; k < 14; k++) {
      const ang = (k / 14) * Math.PI * 2;
      const pod = paintGeometry(
        new THREE.BoxGeometry(3.6, 3.4, 4.2),
        podColors[k % podColors.length],
      );
      pod.translate(Math.cos(ang) * 27, Math.sin(ang) * 27, 0);
      podParts.push(pod);
    }
    const podsGeo = mergeGeometries(podParts, true);
    const podsMat = createArcadeFacetMaterial(theme, { vertexColors: true, specStrength: 0.45 });
    spinner.add(new THREE.Mesh(podsGeo, podsMat));
    disposables.push(podsGeo, podsMat);

    wheelGroup.add(spinner);
    group.add(wheelGroup);
    terrain.addExclusionZone(wheelX, wheelZ, 32);
    animatedProps.push({
      obj: spinner,
      update: (t) => {
        spinner.rotation.z = t * 0.22;
      },
    });
  }
}

function buildCoastalVillas(sctx: SceneryContext): void {
  const { group, spline, theme, terrain, disposables, rng, dummy, waterY } = sctx;
  const { sampleY, isClearOfTrack } = terrain;
  // 2. Mediterranean Villas with Lit/Shuttered Windows + Terracotta Tiled Roofs + Pastel Balconies
  const villaGeo = new THREE.BoxGeometry(11.5, 11.5, 9.5);
  villaGeo.translate(0, 5.25, 0);
  const roofMain = new THREE.ConeGeometry(9.0, 4.0, 4);
  roofMain.rotateY(Math.PI / 4);
  roofMain.translate(0, 13.0, 0);
  const roofEave = new THREE.BoxGeometry(12.6, 0.55, 10.6);
  roofEave.translate(0, 11.0, 0);
  const roofGeo = mergeGeometries([roofMain, roofEave], true);

  const balcFront = paintGeometry(new THREE.BoxGeometry(7.2, 0.9, 1.6), '#ffffff');
  balcFront.translate(0, 5.4, 5.3);
  const balcSide = paintGeometry(new THREE.BoxGeometry(1.5, 0.9, 5.4), '#ffe8d6');
  balcSide.translate(6.3, 5.4, 0);
  const balcBase = paintGeometry(new THREE.BoxGeometry(12.2, 2.8, 10.2), '#ede2cf');
  balcBase.translate(0, -1.2, 0);
  const balconyGeo = mergeGeometries([balcFront, balcSide, balcBase], true);

  const villaMat = createBuildingWindowMaterial(theme, {
    style: 'villa',
    windowColorA: '#ffdb8a',
    windowColorB: '#52b8f0',
    floorHeight: 3.4,
    windowSpacing: 2.9,
  });
  const roofMat = createArcadeFacetMaterial(theme, { color: '#df552e', specStrength: 0.22 });
  const balconyMat = createArcadeFacetMaterial(theme, { vertexColors: true, specStrength: 0.16 });
  disposables.push(villaGeo, roofGeo, balconyGeo, villaMat, roofMat, balconyMat);

  const villaPalette = ['#fff6e8', '#ffe0bd', '#ffd4df', '#d6f2ff', '#fff0a8'];
  const vMats: THREE.Matrix4[] = [];
  const vCols: THREE.Color[] = [];
  const villaStep = Math.max(1, Math.round(32 / spline.sampleStep));
  for (let i = 0; i < spline.sampleCount; i += villaStep) {
    const smp = spline.samples[i];
    for (const side of [-1, 1]) {
      if (rng() > 0.58) continue;
      const sx = 0.85 + rng() * 0.75;
      const sy = 0.8 + rng() * 1.15;
      const sz = 0.85 + rng() * 0.7;
      const rad = Math.hypot(7.2 * sx, 6.2 * sz) + 2.2;
      const dist = smp.halfWidth + spline.def.wallOffset + rad + 12 + rng() * 52;
      const px = smp.pos.x + smp.flatRight.x * side * dist;
      const pz = smp.pos.z + smp.flatRight.z * side * dist;
      if (!isClearOfTrack(px, pz, rad)) continue;
      const gy = sampleY(px, pz);
      if (gy < waterY + 2.8) continue;
      const minG = Math.min(
        gy,
        sampleY(px + 5 * sx, pz + 5 * sz),
        sampleY(px - 5 * sx, pz - 5 * sz),
        sampleY(px + 5 * sx, pz - 5 * sz),
        sampleY(px - 5 * sx, pz + 5 * sz),
      );
      dummy.position.set(px, minG - 1.2, pz);
      dummy.rotation.set(0, Math.atan2(smp.tangent.x, smp.tangent.z), 0);
      dummy.scale.set(sx, sy, sz);
      dummy.updateMatrix();
      vMats.push(dummy.matrix.clone());
      vCols.push(new THREE.Color(villaPalette[Math.floor(rng() * villaPalette.length)]));
      terrain.addExclusionZone(px, pz, rad);
    }
  }
  if (vMats.length > 0) {
    const bodies = new THREE.InstancedMesh(villaGeo, villaMat, vMats.length);
    const roofs = new THREE.InstancedMesh(roofGeo, roofMat, vMats.length);
    const balconies = new THREE.InstancedMesh(balconyGeo, balconyMat, vMats.length);
    vMats.forEach((m, idx) => {
      bodies.setMatrixAt(idx, m);
      bodies.setColorAt(idx, vCols[idx]);
      roofs.setMatrixAt(idx, m);
      balconies.setMatrixAt(idx, m);
    });
    if (bodies.instanceColor) bodies.instanceColor.needsUpdate = true;
    group.add(bodies, roofs, balconies);
  }
}

function buildCoastalPalms(sctx: SceneryContext): void {
  const { group, spline, theme, terrain, disposables, rng, dummy, waterY } = sctx;
  const { sampleY, isClearOfTrack } = terrain;
  // 3. Multi-Frond Curved Palm Trees (4-segment arched trunk + 2-tier 14-frond drooping crown)
  const trunkSegs: THREE.BufferGeometry[] = [];
  const segPts = [
    { x: 0.0, y: 0.0, r: 0.52 },
    { x: 0.28, y: 2.3, r: 0.42 },
    { x: 0.72, y: 4.7, r: 0.34 },
    { x: 1.25, y: 7.0, r: 0.26 },
    { x: 1.65, y: 9.0, r: 0.2 },
  ];
  for (let s = 0; s < segPts.length - 1; s++) {
    const a = segPts[s];
    const b = segPts[s + 1];
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const len = Math.hypot(dx, dy);
    const seg = paintGeometry(
      new THREE.CylinderGeometry(b.r, a.r, len + 0.14, 6),
      s % 2 === 0 ? '#a86e3b' : '#8d592d',
    );
    seg.rotateZ(-Math.atan2(dx, dy));
    seg.translate((a.x + b.x) * 0.5, (a.y + b.y) * 0.5, 0);
    trunkSegs.push(seg);
  }
  const trunkGeo = mergeGeometries(trunkSegs, true);

  const topX = 1.65;
  const topY = 9.0;
  const frondPos: number[] = [];
  const frondCol: number[] = [];
  const frondIdx: number[] = [];
  const tiers = [
    {
      count: 8,
      yOff: 0.0,
      midR: 2.4,
      midY: 1.25,
      tipR: 5.5,
      tipY: -1.35,
      w: 0.78,
      colBase: '#1ea84a',
      colTip: '#47e86c',
    },
    {
      count: 6,
      yOff: 0.35,
      midR: 1.85,
      midY: 1.75,
      tipR: 4.1,
      tipY: 0.25,
      w: 0.62,
      colBase: '#27bd54',
      colTip: '#63f27b',
    },
  ];
  const cBase = new THREE.Color();
  const cTip = new THREE.Color();
  for (let t = 0; t < tiers.length; t++) {
    const tr = tiers[t];
    cBase.set(tr.colBase);
    cTip.set(tr.colTip);
    for (let f = 0; f < tr.count; f++) {
      const ang = (f / tr.count) * Math.PI * 2 + t * 0.45;
      const ca = Math.cos(ang);
      const sa = Math.sin(ang);
      const rx = -sa * tr.w;
      const rz = ca * tr.w;
      const base = frondPos.length / 3;
      // 5-vertex arched diamond-lance palm frond
      frondPos.push(
        topX,
        topY + tr.yOff,
        0,
        topX + ca * tr.midR + rx,
        topY + tr.yOff + tr.midY,
        sa * tr.midR + rz,
        topX + ca * tr.midR - rx,
        topY + tr.yOff + tr.midY,
        sa * tr.midR - rz,
        topX + ca * (tr.midR * 1.48),
        topY + tr.yOff + tr.midY * 0.55,
        sa * (tr.midR * 1.48),
        topX + ca * tr.tipR,
        topY + tr.yOff + tr.tipY,
        sa * tr.tipR,
      );
      frondCol.push(
        cBase.r,
        cBase.g,
        cBase.b,
        cTip.r,
        cTip.g,
        cTip.b,
        cTip.r,
        cTip.g,
        cTip.b,
        cBase.r,
        cBase.g,
        cBase.b,
        cTip.r,
        cTip.g,
        cTip.b,
      );
      frondIdx.push(
        base,
        base + 1,
        base + 3,
        base,
        base + 3,
        base + 2,
        base + 1,
        base + 4,
        base + 3,
        base + 3,
        base + 4,
        base + 2,
      );
    }
  }
  const crownGeo = new THREE.BufferGeometry();
  crownGeo.setAttribute('position', new THREE.Float32BufferAttribute(frondPos, 3));
  crownGeo.setAttribute('color', new THREE.Float32BufferAttribute(frondCol, 3));
  crownGeo.setIndex(frondIdx);
  const trunkMat = createArcadeFacetMaterial(theme, { vertexColors: true, specStrength: 0.14 });
  const crownMat = createArcadeFacetMaterial(theme, {
    vertexColors: true,
    specStrength: 0.3,
    rimStrength: 0.22,
    side: THREE.DoubleSide,
  });
  disposables.push(trunkGeo, crownGeo, trunkMat, crownMat);

  const palmMats: THREE.Matrix4[] = [];
  const palmStep = Math.max(1, Math.round(13 / spline.sampleStep));
  for (let i = 0; i < spline.sampleCount; i += palmStep) {
    const smp = spline.samples[i];
    for (const side of [-1, 1]) {
      if (rng() > 0.64) continue;
      const sc = 0.82 + rng() * 0.6;
      // Full crown reach including curved trunk lean (1.65 + 5.5 = 7.15) * sc so fronds never overhang the road
      const pad = 7.4 * sc + 1.2;
      const dist = smp.halfWidth + spline.def.wallOffset + pad + 1.5 + rng() * 34;
      const px = smp.pos.x + smp.flatRight.x * side * dist;
      const pz = smp.pos.z + smp.flatRight.z * side * dist;
      if (!isClearOfTrack(px, pz, pad)) continue;
      const gy = sampleY(px, pz);
      if (gy < waterY + 0.6) continue;
      dummy.position.set(px, gy - 0.55, pz);
      dummy.rotation.set(0, rng() * Math.PI * 2, 0);
      dummy.scale.set(sc, sc, sc);
      dummy.updateMatrix();
      palmMats.push(dummy.matrix.clone());
    }
  }
  if (palmMats.length > 0) {
    const trunks = new THREE.InstancedMesh(trunkGeo, trunkMat, palmMats.length);
    const crowns = new THREE.InstancedMesh(crownGeo, crownMat, palmMats.length);
    palmMats.forEach((m, idx) => {
      trunks.setMatrixAt(idx, m);
      crowns.setMatrixAt(idx, m);
    });
    group.add(trunks, crowns);
  }
}

function buildCoastalUmbrellas(sctx: SceneryContext): void {
  const { group, spline, theme, terrain, disposables, rng, dummy, waterY } = sctx;
  const { sampleY, isClearOfTrack } = terrain;
  // 4. Striped Beach Umbrellas along Golden Sandy Coves (1 merged draw call!)
  const umbParts: THREE.BufferGeometry[] = [];
  const uPole = paintGeometry(new THREE.CylinderGeometry(0.11, 0.13, 3.2, 5), '#f8fafc');
  uPole.translate(0, 1.6, 0);
  umbParts.push(uPole);
  const wedgeN = 8;
  for (let w = 0; w < wedgeN; w++) {
    const a0 = (w / wedgeN) * Math.PI * 2;
    const a1 = ((w + 1) / wedgeN) * Math.PI * 2;
    const r = 2.35;
    const wg = new THREE.BufferGeometry();
    wg.setAttribute(
      'position',
      new THREE.Float32BufferAttribute(
        [
          0,
          3.55,
          0,
          Math.cos(a0) * r,
          2.7,
          Math.sin(a0) * r,
          Math.cos(a1) * r,
          2.7,
          Math.sin(a1) * r,
        ],
        3,
      ),
    );
    paintGeometry(wg, w % 2 === 0 ? '#ffffff' : '#ff3131');
    umbParts.push(wg);
  }
  const umbGeo = mergeGeometries(umbParts, true);
  const umbMat = createArcadeFacetMaterial(theme, {
    vertexColors: true,
    specStrength: 0.25,
    side: THREE.DoubleSide,
  });
  const umbMats: THREE.Matrix4[] = [];
  const umbCols: THREE.Color[] = [];
  const umbTints = ['#ffffff', '#ffe885', '#b8f2ff', '#ffd6e0'];
  for (let k = 0; k < 240 && umbMats.length < 48; k++) {
    const smp = spline.samples[Math.floor(rng() * spline.sampleCount)];
    const side = rng() < 0.5 ? -1 : 1;
    const sc = 0.85 + rng() * 0.45;
    const dist = smp.halfWidth + spline.def.wallOffset + 12 + rng() * 95;
    const px = smp.pos.x + smp.flatRight.x * side * dist;
    const pz = smp.pos.z + smp.flatRight.z * side * dist;
    if (!isClearOfTrack(px, pz, 2.8 * sc + 2.0)) continue;
    const gy = sampleY(px, pz);
    if (gy < waterY + 0.45 || gy > waterY + 4.9) continue;
    dummy.position.set(px, gy - 0.15, pz);
    dummy.rotation.set((rng() - 0.5) * 0.16, rng() * Math.PI * 2, (rng() - 0.5) * 0.16);
    dummy.scale.set(sc, sc, sc);
    dummy.updateMatrix();
    umbMats.push(dummy.matrix.clone());
    umbCols.push(new THREE.Color(umbTints[Math.floor(rng() * umbTints.length)]));
  }
  if (umbMats.length > 0) {
    const umbs = new THREE.InstancedMesh(umbGeo, umbMat, umbMats.length);
    umbMats.forEach((m, idx) => {
      umbs.setMatrixAt(idx, m);
      umbs.setColorAt(idx, umbCols[idx]);
    });
    if (umbs.instanceColor) umbs.instanceColor.needsUpdate = true;
    group.add(umbs);
    disposables.push(umbGeo, umbMat);
  } else {
    umbGeo.dispose();
    umbMat.dispose();
  }
}

function buildCoastalSailboats(sctx: SceneryContext): void {
  const { group, theme, terrain, disposables, animatedProps, rng, waterY } = sctx;
  const { cx: trackCx, cz: trackCz, sampleY, isClearOfTrack } = terrain;
  // 5. Bobbing Low-Poly Sailboats on the Turquoise Bay (1 animated InstancedMesh!)
  const hull = paintGeometry(new THREE.BoxGeometry(3.2, 1.5, 9.5), '#ffffff');
  hull.translate(0, 0.55, 0);
  const hullStripe = paintGeometry(new THREE.BoxGeometry(3.32, 0.45, 9.6), '#0077ff');
  hullStripe.translate(0, 0.95, 0);
  const mast = paintGeometry(new THREE.CylinderGeometry(0.14, 0.18, 12.2, 5), '#e2e8f0');
  mast.translate(0, 7.1, 0.2);
  const mainSail = new THREE.BufferGeometry();
  mainSail.setAttribute(
    'position',
    new THREE.Float32BufferAttribute([0, 12.6, 0.3, 0, 2.3, 0.3, 0, 2.5, -4.6], 3),
  );
  paintGeometry(mainSail, '#fffef7');
  const jibSail = new THREE.BufferGeometry();
  jibSail.setAttribute(
    'position',
    new THREE.Float32BufferAttribute([0, 10.8, 0.5, 0, 2.4, 0.5, 0, 2.4, 4.4], 3),
  );
  paintGeometry(jibSail, '#ff5938');
  const boatGeo = mergeGeometries([hull, hullStripe, mast, mainSail, jibSail], true);
  const boatMat = createArcadeFacetMaterial(theme, {
    vertexColors: true,
    specStrength: 0.35,
    side: THREE.DoubleSide,
  });

  const boats: Array<{ x: number; z: number; yaw: number; sc: number; phase: number }> = [];
  for (let k = 0; k < 220 && boats.length < 22; k++) {
    const ang = rng() * Math.PI * 2;
    const rad = 110 + rng() * 580;
    const px = trackCx + Math.cos(ang) * rad;
    const pz = trackCz + Math.sin(ang) * rad;
    const sc = 0.9 + rng() * 0.95;
    if (!isClearOfTrack(px, pz, 6.0 * sc + 18)) continue;
    if (sampleY(px, pz) > waterY - 1.5) continue;
    boats.push({ x: px, z: pz, yaw: rng() * Math.PI * 2, sc, phase: rng() * Math.PI * 2 });
  }
  if (boats.length > 0) {
    const boatInst = new THREE.InstancedMesh(boatGeo, boatMat, boats.length);
    boatInst.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    const boatDummy = new THREE.Object3D();
    const updateBoats = (t: number) => {
      for (let i = 0; i < boats.length; i++) {
        const b = boats[i];
        boatDummy.position.set(b.x, waterY + Math.sin(t * 1.6 + b.phase) * 0.42, b.z);
        boatDummy.rotation.set(
          Math.sin(t * 1.3 + b.phase) * 0.06,
          b.yaw,
          Math.cos(t * 1.45 + b.phase) * 0.08,
        );
        boatDummy.scale.set(b.sc, b.sc, b.sc);
        boatDummy.updateMatrix();
        boatInst.setMatrixAt(i, boatDummy.matrix);
      }
      boatInst.instanceMatrix.needsUpdate = true;
    };
    updateBoats(0);
    group.add(boatInst);
    disposables.push(boatGeo, boatMat);
    animatedProps.push({ obj: boatInst, update: updateBoats });
  } else {
    boatGeo.dispose();
    boatMat.dispose();
  }
}

function buildAlpineSkiLift(sctx: SceneryContext): void {
  const { group, spline, theme, terrain, disposables, animatedProps, dummy } = sctx;
  const { sampleY, isClearOfTrack } = terrain;
  // 1. Ski-Lift / Cable-Car Pylons & Animated Gliding Alpine Gondolas (placed FIRST with contiguous cable check!)
  const liftAnchor = spline.sampleAtS(spline.totalLength * 0.32);
  const liftSide = 1;
  const liftDirX = liftAnchor.tangent.x;
  const liftDirZ = liftAnchor.tangent.z;
  const liftYaw = Math.atan2(liftDirX, liftDirZ);
  const liftBaseX = liftAnchor.pos.x + liftAnchor.flatRight.x * liftSide * 66;
  const liftBaseZ = liftAnchor.pos.z + liftAnchor.flatRight.z * liftSide * 66;

  // Pick longest contiguous sequence of clear pylons whose connecting cables also clear the track!
  let bestRun: Array<{ x: number; y: number; z: number }> = [];
  let curRun: Array<{ x: number; y: number; z: number }> = [];
  for (let k = -2; k <= 2; k++) {
    const px = liftBaseX + liftDirX * k * 48;
    const pz = liftBaseZ + liftDirZ * k * 48;
    let ok = isClearOfTrack(px, pz, 12);
    if (ok && curRun.length > 0) {
      const prev = curRun[curRun.length - 1];
      for (let step = 1; step <= 5; step++) {
        const t = step / 6;
        if (!isClearOfTrack(prev.x + (px - prev.x) * t, prev.z + (pz - prev.z) * t, 8)) {
          ok = false;
          break;
        }
      }
    }
    if (ok) {
      curRun.push({ x: px, y: sampleY(px, pz), z: pz });
      if (curRun.length > bestRun.length) bestRun = [...curRun];
    } else {
      curRun = [];
    }
  }
  const pylonPts = bestRun;
  if (pylonPts.length >= 2) {
    const mast = new THREE.CylinderGeometry(0.55, 1.1, 24, 6);
    mast.translate(0, 12, 0);
    const crossArm = new THREE.BoxGeometry(8.5, 0.8, 0.9);
    crossArm.translate(0, 23.6, 0);
    const pylonGeo = mergeGeometries([mast, crossArm], true);
    const pylonMat = createArcadeFacetMaterial(theme, {
      color: '#cbd5e1',
      metallic: 0.45,
      specStrength: 0.4,
    });
    const pylonInst = new THREE.InstancedMesh(pylonGeo, pylonMat, pylonPts.length);
    pylonPts.forEach((p, idx) => {
      dummy.position.set(p.x, p.y - 1.5, p.z);
      dummy.rotation.set(0, liftYaw, 0);
      dummy.scale.set(1, 1, 1);
      dummy.updateMatrix();
      pylonInst.setMatrixAt(idx, dummy.matrix);
      terrain.addExclusionZone(p.x, p.z, 9);
    });
    group.add(pylonInst);
    disposables.push(pylonGeo, pylonMat);

    // Suspended ski-lift cable connecting first and last pylon + gliding red/yellow gondolas
    const pStart = pylonPts[0];
    const pEnd = pylonPts[pylonPts.length - 1];
    const cableParts: THREE.BufferGeometry[] = [];
    const rx = Math.cos(liftYaw) * 3.6;
    const rz = -Math.sin(liftYaw) * 3.6;
    for (const s of [-1, 1]) {
      const a = new THREE.Vector3(pStart.x + rx * s, pStart.y + 22.1, pStart.z + rz * s);
      const b = new THREE.Vector3(pEnd.x + rx * s, pEnd.y + 22.1, pEnd.z + rz * s);
      const len = a.distanceTo(b);
      const cGeo = new THREE.CylinderGeometry(0.14, 0.14, len, 4);
      const dir = b.clone().sub(a).normalize();
      const mid = a.clone().add(b).multiplyScalar(0.5);
      cGeo.applyMatrix4(
        new THREE.Matrix4().compose(
          mid,
          new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 1, 0), dir),
          new THREE.Vector3(1, 1, 1),
        ),
      );
      cableParts.push(cGeo);
    }
    const cableGeo = mergeGeometries(cableParts, true);
    const cableMat = createArcadeFacetMaterial(theme, { color: '#2b3445' });
    group.add(new THREE.Mesh(cableGeo, cableMat));
    disposables.push(cableGeo, cableMat);

    const cabBody = paintGeometry(new THREE.BoxGeometry(2.6, 2.4, 3.4), '#e63946');
    cabBody.translate(0, -3.2, 0);
    const cabWin = paintGeometry(new THREE.BoxGeometry(2.7, 1.0, 2.5), '#bfe8ff');
    cabWin.translate(0, -2.8, 0);
    const cabArm = paintGeometry(new THREE.BoxGeometry(0.24, 2.2, 0.24), '#334155');
    cabArm.translate(0, -1.1, 0);
    const cabGeo = mergeGeometries([cabBody, cabWin, cabArm], true);
    const cabMat = createArcadeFacetMaterial(theme, { vertexColors: true, specStrength: 0.45 });
    const gondolaCount = 4;
    const cabInst = new THREE.InstancedMesh(cabGeo, cabMat, gondolaCount);
    cabInst.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    const cabDummy = new THREE.Object3D();
    const updateGondolas = (t: number) => {
      for (let g = 0; g < gondolaCount; g++) {
        const s = g % 2 === 0 ? 1 : -1;
        const phase = (((t * 0.045 * s + g * 0.27) % 1) + 1) % 1;
        const gx = pStart.x + (pEnd.x - pStart.x) * phase + rx * s;
        const gy = pStart.y + (pEnd.y - pStart.y) * phase + 22.1;
        const gz = pStart.z + (pEnd.z - pStart.z) * phase + rz * s;
        cabDummy.position.set(gx, gy, gz);
        cabDummy.rotation.set(Math.sin(t * 1.4 + g) * 0.04, liftYaw, 0);
        cabDummy.scale.set(1, 1, 1);
        cabDummy.updateMatrix();
        cabInst.setMatrixAt(g, cabDummy.matrix);
      }
      cabInst.instanceMatrix.needsUpdate = true;
    };
    updateGondolas(0);
    group.add(cabInst);
    disposables.push(cabGeo, cabMat);
    animatedProps.push({ obj: cabInst, update: updateGondolas });
  }
}

function buildAlpineChalets(sctx: SceneryContext): void {
  const { group, spline, theme, terrain, disposables, rng, dummy } = sctx;
  const { sampleY, isClearOfTrack } = terrain;
  // 2. Alpine Wooden Chalets with Warm Lit Windows & Snow-Frosted Steep Gables
  const chaletGeo = new THREE.BoxGeometry(11.5, 9.2, 9.5);
  chaletGeo.translate(0, 4.4, 0);
  const roofL = paintGeometry(new THREE.BoxGeometry(13.2, 0.65, 7.2), '#eef6ff');
  roofL.rotateX(0.54);
  roofL.translate(0, 10.6, 2.9);
  const roofR = paintGeometry(new THREE.BoxGeometry(13.2, 0.65, 7.2), '#eef6ff');
  roofR.rotateX(-0.54);
  roofR.translate(0, 10.6, -2.9);
  const gable = paintGeometry(new THREE.ConeGeometry(6.6, 3.6, 4), '#8a5630');
  gable.rotateY(Math.PI / 4);
  gable.scale(1.22, 1.0, 0.92);
  gable.translate(0, 10.4, 0);
  const chaletRoofGeo = mergeGeometries([roofL, roofR, gable], true);

  const chaletMat = createBuildingWindowMaterial(theme, {
    style: 'villa',
    windowColorA: '#ffd26a',
    windowColorB: '#5386b8',
    floorHeight: 3.0,
    windowSpacing: 2.5,
  });
  const chaletRoofMat = createArcadeFacetMaterial(theme, {
    vertexColors: true,
    specStrength: 0.35,
  });
  disposables.push(chaletGeo, chaletRoofGeo, chaletMat, chaletRoofMat);

  const chaletPalette = ['#a66b3c', '#8c552d', '#c78c54', '#b87b48'];
  const chMats: THREE.Matrix4[] = [];
  const chCols: THREE.Color[] = [];
  const chStep = Math.max(1, Math.round(46 / spline.sampleStep));
  for (let i = 0; i < spline.sampleCount; i += chStep) {
    const smp = spline.samples[i];
    const side = i % 2 === 0 ? 1 : -1;
    const sx = 0.9 + rng() * 0.55;
    const sy = 0.85 + rng() * 0.45;
    const sz = 0.9 + rng() * 0.55;
    const rad = Math.hypot(6.8 * sx, 6.8 * sz) + 2.2;
    const dist = smp.halfWidth + spline.def.wallOffset + rad + 12 + rng() * 38;
    const px = smp.pos.x + smp.flatRight.x * side * dist;
    const pz = smp.pos.z + smp.flatRight.z * side * dist;
    if (!isClearOfTrack(px, pz, rad)) continue;
    const gy = sampleY(px, pz);
    const minG = Math.min(gy, sampleY(px + 5 * sx, pz + 5 * sz), sampleY(px - 5 * sx, pz - 5 * sz));
    dummy.position.set(px, minG - 1.2, pz);
    dummy.rotation.set(0, Math.atan2(smp.tangent.x, smp.tangent.z), 0);
    dummy.scale.set(sx, sy, sz);
    dummy.updateMatrix();
    chMats.push(dummy.matrix.clone());
    chCols.push(new THREE.Color(chaletPalette[Math.floor(rng() * chaletPalette.length)]));
    terrain.addExclusionZone(px, pz, rad);
  }
  if (chMats.length > 0) {
    const bodies = new THREE.InstancedMesh(chaletGeo, chaletMat, chMats.length);
    const roofs = new THREE.InstancedMesh(chaletRoofGeo, chaletRoofMat, chMats.length);
    chMats.forEach((m, idx) => {
      bodies.setMatrixAt(idx, m);
      bodies.setColorAt(idx, chCols[idx]);
      roofs.setMatrixAt(idx, m);
    });
    if (bodies.instanceColor) bodies.instanceColor.needsUpdate = true;
    group.add(bodies, roofs);
  }
}

function buildAlpinePines(sctx: SceneryContext): void {
  const { group, spline, theme, terrain, disposables, rng, dummy } = sctx;
  const { sampleY, isClearOfTrack } = terrain;
  // 3. Multi-Tiered 3-Cone Stacked Low-Poly Pine Trees (with snow-dusted high-altitude tips!)
  const pineTrunkGeo = new THREE.CylinderGeometry(0.32, 0.56, 4.2, 5);
  pineTrunkGeo.translate(0, 2.1, 0);

  const tier1 = new THREE.ConeGeometry(4.4, 6.4, 6);
  tier1.translate(0, 6.2, 0);
  const tier2 = new THREE.ConeGeometry(3.4, 5.8, 6);
  tier2.rotateY(0.5);
  tier2.translate(0, 9.6, 0);
  const tier3 = new THREE.ConeGeometry(2.3, 5.0, 6);
  tier3.translate(0, 12.8, 0);
  const pineTopGeo = mergeGeometries([tier1, tier2, tier3], true);

  const snowCapGeo = new THREE.ConeGeometry(1.75, 3.3, 6);
  snowCapGeo.translate(0, 13.85, 0);

  const trunkMat = createArcadeFacetMaterial(theme, { color: '#5c3c24' });
  const pineMat = createArcadeFacetMaterial(theme, { color: '#ffffff', specStrength: 0.14 });
  const snowTipMat = createArcadeFacetMaterial(theme, { color: '#f2f8ff', specStrength: 0.48 });
  disposables.push(pineTrunkGeo, pineTopGeo, snowCapGeo, trunkMat, pineMat, snowTipMat);

  const pMats: THREE.Matrix4[] = [];
  const pCols: THREE.Color[] = [];
  const snowTipMats: THREE.Matrix4[] = [];
  const greens = ['#1d6b41', '#26804d', '#185736', '#2f9458'];
  const pineStep = Math.max(1, Math.round(9 / spline.sampleStep));
  for (let i = 0; i < spline.sampleCount; i += pineStep) {
    const smp = spline.samples[i];
    for (const side of [-1, 1]) {
      if (rng() > 0.68) continue;
      const sc = 0.78 + rng() * 1.05;
      const pad = 4.6 * sc + 1.2;
      const dist = smp.halfWidth + spline.def.wallOffset + pad + 1.0 + rng() * 50;
      const px = smp.pos.x + smp.flatRight.x * side * dist;
      const pz = smp.pos.z + smp.flatRight.z * side * dist;
      if (!isClearOfTrack(px, pz, pad)) continue;
      const gy = sampleY(px, pz);
      dummy.position.set(px, gy - 0.8, pz);
      dummy.rotation.set(0, rng() * Math.PI * 2, 0);
      dummy.scale.set(sc, sc * (0.9 + rng() * 0.4), sc);
      dummy.updateMatrix();
      const matCopy = dummy.matrix.clone();
      pMats.push(matCopy);
      pCols.push(new THREE.Color(greens[Math.floor(rng() * greens.length)]));
      // Subtle snow-dusted tips on high-altitude alpine trees!
      if (gy > 22 || rng() < 0.18) {
        snowTipMats.push(matCopy);
      }
    }
  }
  if (pMats.length > 0) {
    const trunks = new THREE.InstancedMesh(pineTrunkGeo, trunkMat, pMats.length);
    const tops = new THREE.InstancedMesh(pineTopGeo, pineMat, pMats.length);
    pMats.forEach((m, idx) => {
      trunks.setMatrixAt(idx, m);
      tops.setMatrixAt(idx, m);
      tops.setColorAt(idx, pCols[idx]);
    });
    if (tops.instanceColor) tops.instanceColor.needsUpdate = true;
    group.add(trunks, tops);
  }
  if (snowTipMats.length > 0) {
    const snows = new THREE.InstancedMesh(snowCapGeo, snowTipMat, snowTipMats.length);
    snowTipMats.forEach((m, idx) => snows.setMatrixAt(idx, m));
    group.add(snows);
  }
}

function buildAlpinePeaks(sctx: SceneryContext): void {
  const { group, theme, terrain, disposables, rng, dummy } = sctx;
  const { cx: trackCx, cz: trackCz, sampleY, isClearOfTrack } = terrain;
  // 4. Snow-Capped Jagged Alpine Mountain Peaks ringing the valley (strictly clear of track!)
  const peakGeo = new THREE.ConeGeometry(92, 210, 5);
  peakGeo.translate(0, 105, 0);
  const capGeo = new THREE.ConeGeometry(38, 78, 5);
  capGeo.translate(0, 174, 0);
  const rockMat = createArcadeFacetMaterial(theme, { color: '#657891', fogScale: 0.48 });
  const snowMat = createArcadeFacetMaterial(theme, {
    color: '#f5faff',
    specStrength: 0.48,
    fogScale: 0.48,
  });
  disposables.push(peakGeo, capGeo, rockMat, snowMat);

  const peakMats: THREE.Matrix4[] = [];
  const peakCount = 18;
  for (let k = 0; k < peakCount; k++) {
    const ang = (k / peakCount) * Math.PI * 2;
    let rad = 580 + rng() * 260;
    const sc = 0.85 + rng() * 1.15;
    const sy = sc * (0.85 + rng() * 0.65);
    const peakR = 92 * sc + 10;
    let px = trackCx + Math.cos(ang) * rad;
    let pz = trackCz + Math.sin(ang) * rad;
    while (!isClearOfTrack(px, pz, peakR) && rad < 1300) {
      rad += 80;
      px = trackCx + Math.cos(ang) * rad;
      pz = trackCz + Math.sin(ang) * rad;
    }
    if (!isClearOfTrack(px, pz, peakR)) continue;
    const baseY = Math.min(sampleY(px, pz) - 18, -20);
    dummy.position.set(px, baseY, pz);
    dummy.rotation.set(0, rng() * Math.PI, 0);
    dummy.scale.set(sc, sy, sc);
    dummy.updateMatrix();
    peakMats.push(dummy.matrix.clone());
  }
  if (peakMats.length > 0) {
    const rocks = new THREE.InstancedMesh(peakGeo, rockMat, peakMats.length);
    const caps = new THREE.InstancedMesh(capGeo, snowMat, peakMats.length);
    peakMats.forEach((m, k) => {
      rocks.setMatrixAt(k, m);
      caps.setMatrixAt(k, m);
    });
    group.add(rocks, caps);
  }
}

function createNeoTokyoHoloTexture(
  title: string,
  sub: string,
  border: string,
  glow: string,
): THREE.Texture {
  return createCanvasTexture(512, 256, (ctx, w, h) => {
    ctx.fillStyle = '#090b24';
    ctx.fillRect(0, 0, w, h);
    ctx.strokeStyle = border;
    ctx.lineWidth = 14;
    ctx.strokeRect(10, 10, w - 20, h - 20);
    // Subtle horizontal holo scanlines
    ctx.fillStyle = 'rgba(255,255,255,0.06)';
    for (let y = 20; y < h - 20; y += 12) ctx.fillRect(18, y, w - 36, 4);
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = glow;
    ctx.font = 'italic 900 84px system-ui, sans-serif';
    ctx.fillText(title, w * 0.5, 102);
    ctx.fillStyle = '#ffffff';
    ctx.font = '900 40px system-ui, sans-serif';
    ctx.fillText(sub, w * 0.5, 186);
  });
}

function buildNeoTokyoSpire(sctx: SceneryContext): void {
  const { group, spline, theme, terrain, disposables, animatedProps, waterY } = sctx;
  const { sampleY, isClearOfTrack } = terrain;
  // 1. Iconic Tall Red-and-White Tokyo Bay Spire (placed FIRST with verified clearance so skyscrapers never clip it!)
  let spX = 0;
  let spZ = 0;
  let foundSpire = false;
  for (const frac of [0.22, 0.45, 0.72, 0.88]) {
    if (foundSpire) break;
    const anchor = spline.sampleAtS(spline.totalLength * frac);
    for (const side of [-1, 1]) {
      if (foundSpire) break;
      for (const dist of [165, 200, 240, 285]) {
        const cx = anchor.pos.x + anchor.flatRight.x * side * dist;
        const cz = anchor.pos.z + anchor.flatRight.z * side * dist;
        if (isClearOfTrack(cx, cz, 40)) {
          spX = cx;
          spZ = cz;
          foundSpire = true;
          break;
        }
      }
    }
  }
  if (foundSpire) {
    const spBaseY = Math.min(sampleY(spX, spZ), waterY) - 4;
    const spireParts: THREE.BufferGeometry[] = [];
    const segHeights = [
      { y0: 0, y1: 58, r0: 26, r1: 15, col: '#ff2e2e' },
      { y0: 58, y1: 102, r0: 15, r1: 10, col: '#f8fafc' },
      { y0: 102, y1: 156, r0: 10, r1: 6.2, col: '#ff2e2e' },
      { y0: 156, y1: 196, r0: 6.2, r1: 3.4, col: '#f8fafc' },
      { y0: 196, y1: 245, r0: 3.4, r1: 0.7, col: '#ff2e2e' },
    ];
    for (const seg of segHeights) {
      const g = paintGeometry(
        new THREE.CylinderGeometry(seg.r1, seg.r0, seg.y1 - seg.y0, 4),
        seg.col,
      );
      g.rotateY(Math.PI / 4);
      g.translate(0, (seg.y0 + seg.y1) * 0.5, 0);
      spireParts.push(g);
    }
    const deck1 = paintGeometry(new THREE.BoxGeometry(26, 9, 26), '#1d284d');
    deck1.translate(0, 96, 0);
    const deck2 = paintGeometry(new THREE.BoxGeometry(15, 7, 15), '#1d284d');
    deck2.translate(0, 176, 0);
    spireParts.push(deck1, deck2);

    const spireGeo = mergeGeometries(spireParts, true);
    const spireMat = createArcadeFacetMaterial(theme, {
      vertexColors: true,
      emissive: '#3a1018',
      fogScale: 0.55,
      specStrength: 0.45,
    });
    const spireMesh = new THREE.Mesh(spireGeo, spireMat);
    spireMesh.position.set(spX, spBaseY, spZ);
    group.add(spireMesh);
    disposables.push(spireGeo, spireMat);

    const beaconGeo = new THREE.OctahedronGeometry(3.2, 0);
    const beaconMat = createArcadeFacetMaterial(theme, {
      color: '#ff2a55',
      emissive: '#ff1e42',
      fogScale: 0.4,
    });
    const beaconMesh = new THREE.Mesh(beaconGeo, beaconMat);
    beaconMesh.position.set(spX, spBaseY + 247, spZ);
    group.add(beaconMesh);
    disposables.push(beaconGeo, beaconMat);
    terrain.addExclusionZone(spX, spZ, 38);
    animatedProps.push({
      obj: beaconMesh,
      update: (t) => {
        const pulse = 0.8 + Math.max(0, Math.sin(t * 3.8)) * 1.4;
        beaconMat.uniforms.uEmissive.value.setRGB(pulse, pulse * 0.12, pulse * 0.24);
      },
    });
  }
}

function buildNeoTokyoSkyline(sctx: SceneryContext): {
  holoMatricesA: THREE.Matrix4[];
  holoMatricesB: THREE.Matrix4[];
} {
  const { group, spline, theme, terrain, disposables, rng, dummy, waterY } = sctx;
  const { sampleY, isClearOfTrack } = terrain;
  // 2. Dense Towering Neo-Tokyo Skyline with Glowing Lit Office Windows (`createBuildingWindowMaterial`)
  const bldgGeo = new THREE.BoxGeometry(24, 1.0, 24);
  bldgGeo.translate(0, 0.5, 0);
  const bldgMat = createBuildingWindowMaterial(theme, {
    style: 'neon-tower',
    windowColorA: '#00f5ff',
    windowColorB: '#ff3898',
    floorHeight: 4.3,
    windowSpacing: 3.1,
  });
  const neonCrownGeo = new THREE.BoxGeometry(24.8, 1.9, 24.8);
  const neonCrownMat = createArcadeFacetMaterial(theme, {
    color: '#ffffff',
    emissive: '#3a4a7a',
    specStrength: 0.3,
  });
  neonCrownMat.uniforms.uColor.value.setRGB(1.85, 1.85, 1.85);
  disposables.push(bldgGeo, bldgMat, neonCrownGeo, neonCrownMat);

  const bMats: THREE.Matrix4[] = [];
  const bCols: THREE.Color[] = [];
  const nMats: THREE.Matrix4[] = [];
  const nCols: THREE.Color[] = [];
  const holoMatricesA: THREE.Matrix4[] = [];
  const holoMatricesB: THREE.Matrix4[] = [];

  const bPalette = ['#181e3d', '#212752', '#141936', '#292152'];
  const nPalette = ['#00f5ff', '#ff2a85', '#ffbe0b', '#9d4edd'];
  const bldgStep = Math.max(1, Math.round(16 / spline.sampleStep));
  for (let i = 0; i < spline.sampleCount; i += bldgStep) {
    const smp = spline.samples[i];
    for (const side of [-1, 1]) {
      if (rng() > 0.76) continue;
      const h = 44 + rng() * 155;
      const sx = 0.78 + rng() * 1.15;
      const sz = 0.78 + rng() * 1.15;
      // Exact bounding radius including rotated square diagonal & 24.8m neon crown
      const rad = 12.6 * Math.hypot(sx, sz) + 3.0;
      const dist = smp.halfWidth + spline.def.wallOffset + rad + 8 + rng() * 90;
      const px = smp.pos.x + smp.flatRight.x * side * dist;
      const pz = smp.pos.z + smp.flatRight.z * side * dist;
      if (!isClearOfTrack(px, pz, rad)) continue;
      const baseY = Math.min(sampleY(px, pz), waterY) - 4;
      const yaw = Math.atan2(smp.tangent.x, smp.tangent.z);
      dummy.position.set(px, baseY, pz);
      dummy.rotation.set(0, yaw, 0);
      dummy.scale.set(sx, h, sz);
      dummy.updateMatrix();
      bMats.push(dummy.matrix.clone());
      bCols.push(new THREE.Color(bPalette[Math.floor(rng() * bPalette.length)]));
      terrain.addExclusionZone(px, pz, rad);

      const roofY = baseY + h;
      dummy.position.set(px, roofY - 4.5, pz);
      dummy.scale.set(sx, 1.2, sz);
      dummy.updateMatrix();
      nMats.push(dummy.matrix.clone());
      nCols.push(new THREE.Color(nPalette[Math.floor(rng() * nPalette.length)]));

      // Glowing holographic rooftop billboards perched atop tall skyscrapers
      if (h > 85 && rng() < 0.34) {
        dummy.position.set(px, roofY + 8.5, pz);
        dummy.rotation.set(0, Math.atan2(-smp.flatRight.x * side, -smp.flatRight.z * side), 0);
        dummy.scale.set(1, 1, 1);
        dummy.updateMatrix();
        if (holoMatricesA.length <= holoMatricesB.length) {
          holoMatricesA.push(dummy.matrix.clone());
        } else {
          holoMatricesB.push(dummy.matrix.clone());
        }
      }
    }
  }
  if (bMats.length > 0) {
    const towers = new THREE.InstancedMesh(bldgGeo, bldgMat, bMats.length);
    const crowns = new THREE.InstancedMesh(neonCrownGeo, neonCrownMat, nMats.length);
    bMats.forEach((m, idx) => {
      towers.setMatrixAt(idx, m);
      towers.setColorAt(idx, bCols[idx]);
      crowns.setMatrixAt(idx, nMats[idx]);
      crowns.setColorAt(idx, nCols[idx]);
    });
    if (towers.instanceColor) towers.instanceColor.needsUpdate = true;
    if (crowns.instanceColor) crowns.instanceColor.needsUpdate = true;
    group.add(towers, crowns);
  }
  return { holoMatricesA, holoMatricesB };
}

function buildNeoTokyoHoloBillboards(
  sctx: SceneryContext,
  holoMatricesA: THREE.Matrix4[],
  holoMatricesB: THREE.Matrix4[],
): void {
  const { group, theme, disposables } = sctx;
  // 3. Glowing Holographic Rooftop Billboards (2 crisp neon signage InstancedMeshes!)
  const holoGeo = new THREE.PlaneGeometry(24, 12);

  const holoConfigs = [
    {
      mats: holoMatricesA,
      title: 'NEO-TOKYO',
      sub: 'TURBO GP 2094',
      border: '#00f5ff',
      glow: '#00f5ff',
    },
    {
      mats: holoMatricesB,
      title: '300CC',
      sub: 'BLUE SKY BAY',
      border: '#ff2a85',
      glow: '#ff4da6',
    },
  ];
  let anyHolo = false;
  for (const hc of holoConfigs) {
    if (hc.mats.length === 0) continue;
    anyHolo = true;
    const tex = createNeoTokyoHoloTexture(hc.title, hc.sub, hc.border, hc.glow);
    const mat = createArcadeFacetMaterial(theme, {
      map: tex,
      side: THREE.DoubleSide,
      fogScale: 0.72,
    });
    mat.uniforms.uColor.value.setRGB(1.9, 1.9, 1.9);
    const inst = new THREE.InstancedMesh(holoGeo, mat, hc.mats.length);
    hc.mats.forEach((m, idx) => inst.setMatrixAt(idx, m));
    group.add(inst);
    disposables.push(tex, mat);
  }
  if (anyHolo) {
    disposables.push(holoGeo);
  } else {
    holoGeo.dispose();
  }
}

function buildNeoTokyoArches(sctx: SceneryContext): void {
  const { group, spline, theme, terrain, occupiedArchS, disposables, dummy, colorTmp, waterY } =
    sctx;
  const { sampleY } = terrain;
  // 4. Sleeker Dynamically Scaled Neon Expressway Arches (anchored cleanly on outer barrier cap + 3D non-local check!)
  const archSpanGeo = new THREE.BoxGeometry(1.0, 0.75, 0.85);
  const archLegGeo = new THREE.BoxGeometry(0.68, 1.0, 0.85);
  const archMat = createArcadeFacetMaterial(theme, {
    color: '#ffffff',
    emissive: '#00aacc',
    specStrength: 0.35,
  });
  archMat.uniforms.uColor.value.setRGB(1.75, 1.75, 1.75);
  disposables.push(archSpanGeo, archLegGeo, archMat);

  const archMatrices: THREE.Matrix4[] = [];
  const legMatrices: THREE.Matrix4[] = [];
  const archStart = Math.round(62 / spline.sampleStep);
  const archEnd = spline.sampleCount - Math.round(48 / spline.sampleStep);
  const archStep = Math.max(1, Math.round(130 / spline.sampleStep));
  for (let i = archStart; i < archEnd; i += archStep) {
    const smp = spline.samples[i];
    let skip = false;
    for (const occ of occupiedArchS) {
      if (Math.abs(spline.deltaS(occ, smp.s)) < 42) {
        skip = true;
        break;
      }
    }
    if (skip) continue;

    const halfSpan = smp.halfWidth + spline.def.wallOffset + 0.94;
    const lx = smp.pos.x - smp.right.x * halfSpan;
    const lz = smp.pos.z - smp.right.z * halfSpan;
    const rx = smp.pos.x + smp.right.x * halfSpan;
    const rz = smp.pos.z + smp.right.z * halfSpan;
    const lDeckY = smp.pos.y - smp.right.y * halfSpan;
    const rDeckY = smp.pos.y + smp.right.y * halfSpan;
    if (
      !terrain.isClearOfNonLocalTrack3D(lx, lz, 2.2, lDeckY - 1.8, lDeckY + 10.6, smp.s, 40) ||
      !terrain.isClearOfNonLocalTrack3D(rx, rz, 2.2, rDeckY - 1.8, rDeckY + 10.6, smp.s, 40) ||
      !terrain.isClearOfNonLocalTrack3D(
        smp.pos.x,
        smp.pos.z,
        2.2,
        smp.pos.y + 8.5,
        smp.pos.y + 10.6,
        smp.s,
        40,
      )
    ) {
      continue;
    }

    const basis = new THREE.Matrix4().makeBasis(
      new THREE.Vector3(smp.right.x, smp.right.y, smp.right.z),
      new THREE.Vector3(smp.up.x, smp.up.y, smp.up.z),
      new THREE.Vector3(-smp.tangent.x, -smp.tangent.y, -smp.tangent.z),
    );
    const q = new THREE.Quaternion().setFromRotationMatrix(basis);
    const spanW = halfSpan * 2 + 0.85;

    dummy.position.set(
      smp.pos.x + smp.up.x * 9.8,
      smp.pos.y + smp.up.y * 9.8,
      smp.pos.z + smp.up.z * 9.8,
    );
    dummy.quaternion.copy(q);
    dummy.scale.set(spanW, 1, 1);
    dummy.updateMatrix();
    archMatrices.push(dummy.matrix.clone());

    for (const side of [-1, 1]) {
      const d = side * halfSpan;
      const px = smp.pos.x + smp.right.x * d;
      const pz = smp.pos.z + smp.right.z * d;
      const deckY = smp.pos.y + smp.right.y * d;
      const localGround = Math.min(sampleY(px, pz), waterY);
      const botRel =
        deckY - localGround <= 5.5
          ? -(deckY - localGround) / Math.max(0.82, smp.up.y) - 1.2
          : -1.65; // anchored flush to bridge parapet/apron, strictly above viaduct pier cap (-2.35)
      const legH = 9.8 - botRel;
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
  if (archMatrices.length > 0) {
    const spans = new THREE.InstancedMesh(archSpanGeo, archMat, archMatrices.length);
    spans.name = 'neotokyo-arch-span';
    const legs = new THREE.InstancedMesh(archLegGeo, archMat, legMatrices.length);
    legs.name = 'neotokyo-arch-leg';
    archMatrices.forEach((m, idx) => {
      spans.setMatrixAt(idx, m);
      colorTmp.set(idx % 2 === 0 ? '#00f5ff' : '#ff2a85');
      spans.setColorAt(idx, colorTmp);
    });
    legMatrices.forEach((m, idx) => {
      legs.setMatrixAt(idx, m);
      colorTmp.set(Math.floor(idx / 2) % 2 === 0 ? '#00f5ff' : '#ff2a85');
      legs.setColorAt(idx, colorTmp);
    });
    if (spans.instanceColor) spans.instanceColor.needsUpdate = true;
    if (legs.instanceColor) legs.instanceColor.needsUpdate = true;
    group.add(spans, legs);
  }
}

function buildEuropeAqueduct(sctx: SceneryContext): void {
  const { group, spline, theme, terrain, disposables, dummy, waterY } = sctx;
  const { sampleY, isClearOfTrack } = terrain;
  // 1. Sculpted True-Arch Stone Roman Aqueduct Colonnade (placed FIRST; level top channel + full-depth stone piers!)
  const aqArchParts: THREE.BufferGeometry[] = [];
  const archR = 6.2;
  const archSegs = 6;
  for (let a = 0; a < archSegs; a++) {
    const ang0 = (a / archSegs) * Math.PI;
    const ang1 = ((a + 1) / archSegs) * Math.PI;
    const angM = (ang0 + ang1) * 0.5;
    const segLen = 2 * archR * Math.sin((ang1 - ang0) * 0.5) + 0.55;
    const voussoir = paintGeometry(new THREE.BoxGeometry(3.3, 1.85, segLen), '#e8dac0');
    voussoir.rotateX(angM - Math.PI * 0.5);
    voussoir.translate(0, 15.8 + Math.sin(angM) * archR, 8.0 + Math.cos(angM) * archR);
    aqArchParts.push(voussoir);
  }
  const cornice = paintGeometry(new THREE.BoxGeometry(4.0, 2.8, 16.4), '#d4c1a1');
  cornice.translate(0, 23.2, 8.0);
  aqArchParts.push(cornice);
  const aqArchGeo = mergeGeometries(aqArchParts, true);
  const aqPierGeo = paintGeometry(new THREE.BoxGeometry(3.4, 1.0, 3.8), '#dfd0b4');
  const aqMat = createArcadeFacetMaterial(theme, { vertexColors: true, specStrength: 0.16 });

  // Search for the longest contiguous clear run of 16m aqueduct bays (checking z=0, +8, +16!)
  let bestAqBays: Array<{ x: number; z: number; gy: number }> = [];
  let bestAqYaw = 0;
  let bestAqDirX = 0;
  let bestAqDirZ = 1;
  for (const frac of [0.25, 0.55, 0.72, 0.14]) {
    const aqAnchor = spline.sampleAtS(spline.totalLength * frac);
    const dirLen = Math.hypot(aqAnchor.tangent.x, aqAnchor.tangent.z) || 1;
    const dX = aqAnchor.tangent.x / dirLen;
    const dZ = aqAnchor.tangent.z / dirLen;
    const yaw = Math.atan2(dX, dZ);
    for (const side of [1, -1]) {
      for (const dist of [78, 98, 122]) {
        const baseX = aqAnchor.pos.x + aqAnchor.flatRight.x * side * dist;
        const baseZ = aqAnchor.pos.z + aqAnchor.flatRight.z * side * dist;
        let cur: Array<{ x: number; z: number; gy: number }> = [];
        for (let k = -6; k <= 6; k++) {
          const px = baseX + dX * k * 16.0;
          const pz = baseZ + dZ * k * 16.0;
          const mx = px + dX * 8.0;
          const mz = pz + dZ * 8.0;
          const ex = px + dX * 16.0;
          const ez = pz + dZ * 16.0;
          if (
            isClearOfTrack(px, pz, 7.0) &&
            isClearOfTrack(mx, mz, 7.0) &&
            isClearOfTrack(ex, ez, 7.0)
          ) {
            cur.push({ x: px, z: pz, gy: sampleY(px, pz) });
            if (cur.length > bestAqBays.length) {
              bestAqBays = [...cur];
              bestAqYaw = yaw;
              bestAqDirX = dX;
              bestAqDirZ = dZ;
            }
          } else {
            cur = [];
          }
        }
        if (bestAqBays.length >= 10) break;
      }
      if (bestAqBays.length >= 10) break;
    }
    if (bestAqBays.length >= 10) break;
  }

  if (bestAqBays.length >= 2) {
    // Compute a level channel elevation above the highest pier ground so all arches align cleanly like Pont du Gard
    let maxPierG = -Infinity;
    const pierPts: Array<{ x: number; z: number; gy: number }> = [...bestAqBays];
    const lastBay = bestAqBays[bestAqBays.length - 1];
    const endX = lastBay.x + bestAqDirX * 16.0;
    const endZ = lastBay.z + bestAqDirZ * 16.0;
    pierPts.push({ x: endX, z: endZ, gy: sampleY(endX, endZ) });
    for (const p of pierPts) {
      if (p.gy > maxPierG) maxPierG = p.gy;
    }
    const channelBaseY = maxPierG - 5.5; // pier top reaches channelBaseY + 23.0, always >= 17.5m tall!

    const aqArchInst = new THREE.InstancedMesh(aqArchGeo, aqMat, bestAqBays.length);
    aqArchInst.name = 'europe-roman-aqueduct-arches';
    bestAqBays.forEach((b, idx) => {
      dummy.position.set(b.x, channelBaseY, b.z);
      dummy.rotation.set(0, bestAqYaw, 0);
      dummy.scale.set(1, 1, 1);
      dummy.updateMatrix();
      aqArchInst.setMatrixAt(idx, dummy.matrix);
      terrain.addExclusionZone(b.x, b.z, 7.5);
      terrain.addExclusionZone(b.x + bestAqDirX * 8.0, b.z + bestAqDirZ * 8.0, 7.5);
    });
    terrain.addExclusionZone(endX, endZ, 7.5);

    const aqPierInst = new THREE.InstancedMesh(aqPierGeo, aqMat, pierPts.length);
    aqPierInst.name = 'europe-roman-aqueduct';
    pierPts.forEach((p, idx) => {
      const floorY = Math.min(p.gy, waterY) - 4.0;
      const topY = channelBaseY + 23.0;
      const pierH = Math.max(4.0, topY - floorY);
      dummy.position.set(p.x, floorY + pierH * 0.5, p.z);
      dummy.rotation.set(0, bestAqYaw, 0);
      dummy.scale.set(1, pierH, 1);
      dummy.updateMatrix();
      aqPierInst.setMatrixAt(idx, dummy.matrix);
    });
    group.add(aqArchInst, aqPierInst);
    disposables.push(aqArchGeo, aqPierGeo, aqMat);
  } else {
    aqArchGeo.dispose();
    aqPierGeo.dispose();
    aqMat.dispose();
  }
}

function buildEuropeVillas(sctx: SceneryContext): void {
  const { group, spline, theme, terrain, disposables, rng, dummy, waterY } = sctx;
  const { sampleY, isClearOfTrack } = terrain;
  // 2. Tuscan Ochre Hillside Villas with Warm Lit/Shuttered Windows (`createBuildingWindowMaterial`)
  const villaGeo = new THREE.BoxGeometry(12.2, 11.4, 9.6);
  villaGeo.translate(0, 5.4, 0);
  const roofCap = new THREE.ConeGeometry(9.2, 3.8, 4);
  roofCap.rotateY(Math.PI / 4);
  roofCap.translate(0, 13.0, 0);
  const roofTrim = new THREE.BoxGeometry(13.0, 0.55, 10.4);
  roofTrim.translate(0, 11.1, 0);
  const roofGeo = mergeGeometries([roofCap, roofTrim], true);

  const villaMat = createBuildingWindowMaterial(theme, {
    style: 'villa',
    windowColorA: '#ffda85',
    windowColorB: '#5386b8',
    floorHeight: 3.3,
    windowSpacing: 2.7,
  });
  const roofMat = createArcadeFacetMaterial(theme, { color: '#c44a2a', specStrength: 0.22 });
  disposables.push(villaGeo, roofGeo, villaMat, roofMat);

  const vPalette = ['#f7dfb8', '#f0c682', '#e8b584', '#f7ede2', '#e8d2b0'];
  const vMats: THREE.Matrix4[] = [];
  const vCols: THREE.Color[] = [];
  const vStep = Math.max(1, Math.round(32 / spline.sampleStep));
  for (let i = 0; i < spline.sampleCount; i += vStep) {
    const smp = spline.samples[i];
    for (const side of [-1, 1]) {
      if (rng() > 0.56) continue;
      const sx = 0.9 + rng() * 0.7;
      const sy = 0.85 + rng() * 1.1;
      const sz = 0.9 + rng() * 0.7;
      const rad = Math.hypot(6.6 * sx, 5.4 * sz) + 2.2;
      const dist = smp.halfWidth + spline.def.wallOffset + rad + 12 + rng() * 48;
      const px = smp.pos.x + smp.flatRight.x * side * dist;
      const pz = smp.pos.z + smp.flatRight.z * side * dist;
      if (!isClearOfTrack(px, pz, rad)) continue;
      const gy = sampleY(px, pz);
      if (gy < waterY + 2.5) continue;
      const minG = Math.min(
        gy,
        sampleY(px + 5 * sx, pz + 5 * sz),
        sampleY(px - 5 * sx, pz - 5 * sz),
      );
      dummy.position.set(px, minG - 1.2, pz);
      dummy.rotation.set(0, Math.atan2(smp.tangent.x, smp.tangent.z), 0);
      dummy.scale.set(sx, sy, sz);
      dummy.updateMatrix();
      vMats.push(dummy.matrix.clone());
      vCols.push(new THREE.Color(vPalette[Math.floor(rng() * vPalette.length)]));
      terrain.addExclusionZone(px, pz, rad);
    }
  }
  if (vMats.length > 0) {
    const bodies = new THREE.InstancedMesh(villaGeo, villaMat, vMats.length);
    const roofs = new THREE.InstancedMesh(roofGeo, roofMat, vMats.length);
    vMats.forEach((m, idx) => {
      bodies.setMatrixAt(idx, m);
      bodies.setColorAt(idx, vCols[idx]);
      roofs.setMatrixAt(idx, m);
    });
    if (bodies.instanceColor) bodies.instanceColor.needsUpdate = true;
    group.add(bodies, roofs);
  }
}

function buildEuropeCypressTrees(sctx: SceneryContext): void {
  const { group, spline, theme, terrain, disposables, rng, dummy, waterY } = sctx;
  const { sampleY, isClearOfTrack } = terrain;
  // 3. Slender 3-Tier Layered Tuscan Cypress Trees
  const cypressTrunkGeo = new THREE.CylinderGeometry(0.22, 0.36, 3.0, 5);
  cypressTrunkGeo.translate(0, 1.5, 0);
  const cTier1 = new THREE.ConeGeometry(1.75, 5.2, 6);
  cTier1.translate(0, 5.0, 0);
  const cTier2 = new THREE.ConeGeometry(1.48, 5.4, 6);
  cTier2.rotateY(0.5);
  cTier2.translate(0, 8.2, 0);
  const cTier3 = new THREE.ConeGeometry(1.05, 5.0, 6);
  cTier3.translate(0, 11.4, 0);
  const cypressFoliageGeo = mergeGeometries([cTier1, cTier2, cTier3], true);

  const trunkMat = createArcadeFacetMaterial(theme, { color: '#61432b' });
  const cypressMat = createArcadeFacetMaterial(theme, { color: '#ffffff', specStrength: 0.16 });
  disposables.push(cypressTrunkGeo, cypressFoliageGeo, trunkMat, cypressMat);

  const cMats: THREE.Matrix4[] = [];
  const cCols: THREE.Color[] = [];
  const cypressGreens = ['#235428', '#2d6831', '#1e4724', '#397536'];
  const cStep = Math.max(1, Math.round(12 / spline.sampleStep));
  for (let i = 0; i < spline.sampleCount; i += cStep) {
    const smp = spline.samples[i];
    for (const side of [-1, 1]) {
      if (rng() > 0.65) continue;
      const sc = 0.8 + rng() * 0.68;
      const pad = 2.0 * sc + 1.2;
      const dist = smp.halfWidth + spline.def.wallOffset + pad + 2.4 + rng() * 34;
      const px = smp.pos.x + smp.flatRight.x * side * dist;
      const pz = smp.pos.z + smp.flatRight.z * side * dist;
      if (!isClearOfTrack(px, pz, pad)) continue;
      const gy = sampleY(px, pz);
      if (gy < waterY + 0.8) continue;
      dummy.position.set(px, gy - 0.6, pz);
      dummy.rotation.set(0, rng() * Math.PI * 2, 0);
      dummy.scale.set(sc, sc * (0.95 + rng() * 0.45), sc);
      dummy.updateMatrix();
      cMats.push(dummy.matrix.clone());
      cCols.push(new THREE.Color(cypressGreens[Math.floor(rng() * cypressGreens.length)]));
    }
  }
  if (cMats.length > 0) {
    const trunks = new THREE.InstancedMesh(cypressTrunkGeo, trunkMat, cMats.length);
    const foliage = new THREE.InstancedMesh(cypressFoliageGeo, cypressMat, cMats.length);
    cMats.forEach((m, idx) => {
      trunks.setMatrixAt(idx, m);
      foliage.setMatrixAt(idx, m);
      foliage.setColorAt(idx, cCols[idx]);
    });
    if (foliage.instanceColor) foliage.instanceColor.needsUpdate = true;
    group.add(trunks, foliage);
  }
}

function buildEuropeRacingFlags(sctx: SceneryContext): void {
  const { group, spline, theme, terrain, disposables, animatedProps, dummy } = sctx;
  const { sampleY, isClearOfTrack } = terrain;
  // 4. Colorful Racing Flags Fluttering Near the Start Straight (`animatedProps`)
  const flagPoleGeo = new THREE.CylinderGeometry(0.11, 0.15, 11.0, 5);
  flagPoleGeo.translate(0, 5.5, 0);
  const flagPoleMat = createArcadeFacetMaterial(theme, { color: '#f1f5f9', metallic: 0.45 });
  const flagClothGeo = new THREE.PlaneGeometry(3.4, 1.9, 1, 1);
  flagClothGeo.translate(1.7, 0, 0);
  const flagClothMat = createArcadeFacetMaterial(theme, {
    color: '#ffffff',
    specStrength: 0.22,
    side: THREE.DoubleSide,
  });

  const flagPalette = ['#e63946', '#1d7a46', '#0050d8', '#ffd000', '#ffffff', '#ff6b35'];
  const flagAnchors: Array<{
    x: number;
    y: number;
    z: number;
    upX: number;
    upY: number;
    upZ: number;
    poleQuat: THREE.Quaternion;
    baseYaw: number;
    col: THREE.Color;
    phase: number;
  }> = [];
  const flagBasis = new THREE.Matrix4();
  const identQuat = new THREE.Quaternion();
  const wallH = theme.isNight ? 1.55 : 1.32;
  for (let sOff = -95; sOff <= 95; sOff += 18) {
    if (Math.abs(sOff) < 12) continue;
    const sWrap = spline.wrapS(sOff);
    const smp = spline.sampleAtS(sWrap);
    for (const side of [-1, 1]) {
      const bankPad = Math.abs(Math.sin(smp.bank)) * 7.5;
      const dist = smp.halfWidth + spline.def.wallOffset + 3.2 + bankPad;
      const px = smp.pos.x + smp.flatRight.x * side * dist;
      const pz = smp.pos.z + smp.flatRight.z * side * dist;
      const gy = sampleY(px, pz);
      if (smp.pos.y - gy <= 2.8) {
        if (!isClearOfTrack(px, pz, 1.6)) continue;
        flagAnchors.push({
          x: px,
          y: gy - 0.5,
          z: pz,
          upX: 0,
          upY: 1,
          upZ: 0,
          poleQuat: identQuat.clone(),
          baseYaw: Math.atan2(smp.tangent.x, smp.tangent.z) + 0.5,
          col: new THREE.Color(flagPalette[flagAnchors.length % flagPalette.length]),
          phase: flagAnchors.length * 0.85,
        });
      } else {
        // Elevated start section: anchor pole directly into the concrete barrier top cap aligned with banked smp.up!
        const barLat = side * (smp.halfWidth + spline.def.wallOffset + 0.86);
        const baseH = wallH - 0.5;
        const bx = smp.pos.x + smp.right.x * barLat + smp.up.x * baseH;
        const by = smp.pos.y + smp.right.y * barLat + smp.up.y * baseH;
        const bz = smp.pos.z + smp.right.z * barLat + smp.up.z * baseH;
        if (!terrain.isClearOfNonLocalTrack3D(bx, bz, 1.8, by, by + 12, sWrap, 32)) continue;
        flagBasis.makeBasis(
          new THREE.Vector3(smp.right.x, smp.right.y, smp.right.z),
          new THREE.Vector3(smp.up.x, smp.up.y, smp.up.z),
          new THREE.Vector3(-smp.tangent.x, -smp.tangent.y, -smp.tangent.z),
        );
        flagAnchors.push({
          x: bx,
          y: by,
          z: bz,
          upX: smp.up.x,
          upY: smp.up.y,
          upZ: smp.up.z,
          poleQuat: new THREE.Quaternion().setFromRotationMatrix(flagBasis),
          baseYaw: Math.atan2(smp.tangent.x, smp.tangent.z) + 0.5,
          col: new THREE.Color(flagPalette[flagAnchors.length % flagPalette.length]),
          phase: flagAnchors.length * 0.85,
        });
      }
    }
  }
  if (flagAnchors.length > 0) {
    const poles = new THREE.InstancedMesh(flagPoleGeo, flagPoleMat, flagAnchors.length);
    poles.name = 'europe-flag-pole';
    const flags = new THREE.InstancedMesh(flagClothGeo, flagClothMat, flagAnchors.length);
    flags.name = 'europe-flag-cloth';
    flags.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    flagAnchors.forEach((f, idx) => {
      dummy.position.set(f.x, f.y, f.z);
      dummy.quaternion.copy(f.poleQuat);
      dummy.scale.set(1, 1, 1);
      dummy.updateMatrix();
      poles.setMatrixAt(idx, dummy.matrix);
      flags.setColorAt(idx, f.col);
    });
    if (flags.instanceColor) flags.instanceColor.needsUpdate = true;
    const fDummy = new THREE.Object3D();
    const updateFlags = (t: number) => {
      for (let i = 0; i < flagAnchors.length; i++) {
        const f = flagAnchors[i];
        fDummy.position.set(f.x + f.upX * 9.9, f.y + f.upY * 9.9, f.z + f.upZ * 9.9);
        fDummy.rotation.set(
          Math.sin(t * 5.2 + f.phase) * 0.1,
          f.baseYaw + Math.sin(t * 3.8 + f.phase) * 0.32,
          Math.cos(t * 4.5 + f.phase) * 0.06,
        );
        fDummy.scale.set(1, 1, 1);
        fDummy.updateMatrix();
        flags.setMatrixAt(i, fDummy.matrix);
      }
      flags.instanceMatrix.needsUpdate = true;
    };
    updateFlags(0);
    group.add(poles, flags);
    disposables.push(flagPoleGeo, flagPoleMat, flagClothGeo, flagClothMat);
    animatedProps.push({ obj: flags, update: updateFlags });
  } else {
    flagPoleGeo.dispose();
    flagPoleMat.dispose();
    flagClothGeo.dispose();
    flagClothMat.dispose();
  }
}

function buildAmericanaSuspensionBridge(sctx: SceneryContext): void {
  const { group, spline, theme, terrain, disposables } = sctx;
  const { sampleY } = terrain;
  // 1. Upgraded Iconic Red Golden-Gate-Style Suspension Bridge Tower + Sweeping Cables (placed FIRST!)
  let bridgeSmp = spline.sampleAtS(spline.totalLength * 0.48);
  let bestBridgeScore = Infinity;
  for (const sOff of [0, -25, 25, -50, 50]) {
    const sCand = spline.wrapS(spline.totalLength * 0.48 + sOff);
    const cand = spline.sampleAtS(sCand);
    const hs = cand.halfWidth + spline.def.wallOffset + 3.2;
    const lx = cand.pos.x - cand.right.x * hs;
    const lz = cand.pos.z - cand.right.z * hs;
    const rx = cand.pos.x + cand.right.x * hs;
    const rz = cand.pos.z + cand.right.z * hs;
    const deckL = cand.pos.y - cand.right.y * hs;
    const deckR = cand.pos.y + cand.right.y * hs;
    const clearPylons =
      terrain.isClearOfNonLocalTrack3D(
        lx,
        lz,
        3.5,
        Math.min(sampleY(lx, lz), deckL) - 4,
        deckL + 48,
        cand.s,
        45,
      ) &&
      terrain.isClearOfNonLocalTrack3D(
        rx,
        rz,
        3.5,
        Math.min(sampleY(rx, rz), deckR) - 4,
        deckR + 48,
        cand.s,
        45,
      );
    // Verify cables (+-34m fore/aft) also clear any non-local tracks
    let clearCables = clearPylons;
    if (clearCables) {
      for (const zDir of [-1, 1]) {
        const cxL = lx - cand.tangent.x * zDir * 32;
        const czL = lz - cand.tangent.z * zDir * 32;
        const cxR = rx - cand.tangent.x * zDir * 32;
        const czR = rz - cand.tangent.z * zDir * 32;
        if (
          !terrain.isClearOfNonLocalTrack3D(cxL, czL, 2.5, deckL + 6, deckL + 46, cand.s, 55) ||
          !terrain.isClearOfNonLocalTrack3D(cxR, czR, 2.5, deckR + 6, deckR + 46, cand.s, 55)
        ) {
          clearCables = false;
          break;
        }
      }
    }
    if (clearCables) {
      const score = Math.abs(cand.curvature) * 1000 + Math.abs(sOff) * 0.1;
      if (score < bestBridgeScore) {
        bestBridgeScore = score;
        bridgeSmp = cand;
      }
    }
  }

  if (bestBridgeScore < Infinity) {
    const halfSpan = bridgeSmp.halfWidth + spline.def.wallOffset + 3.2;
    const blx = bridgeSmp.pos.x - bridgeSmp.right.x * halfSpan;
    const blz = bridgeSmp.pos.z - bridgeSmp.right.z * halfSpan;
    const brx = bridgeSmp.pos.x + bridgeSmp.right.x * halfSpan;
    const brz = bridgeSmp.pos.z + bridgeSmp.right.z * halfSpan;
    const bridgeParts: THREE.BufferGeometry[] = [];
    for (const side of [-1, 1]) {
      const px = side < 0 ? blx : brx;
      const pz = side < 0 ? blz : brz;
      const deckY = bridgeSmp.pos.y + bridgeSmp.right.y * side * halfSpan;
      const localGround = sampleY(px, pz);
      const dropNeeded = Math.max(
        3.0,
        (deckY - localGround) / Math.max(0.85, bridgeSmp.up.y) + 4.0,
      );
      const botY = -dropNeeded;
      const lowerTopY = 23.0;
      const lowerH = lowerTopY - botY;
      // Art-Deco stepped twin pylon legs anchored cleanly into the canyon floor!
      const pLower = new THREE.BoxGeometry(3.2, lowerH, 3.4);
      pLower.translate(side * halfSpan, botY + lowerH * 0.5, 0);
      const pUpper = new THREE.BoxGeometry(2.3, 24, 2.6);
      pUpper.translate(side * halfSpan, 34, 0);
      const pCap = new THREE.BoxGeometry(3.0, 2.2, 3.2);
      pCap.translate(side * halfSpan, 46.5, 0);
      bridgeParts.push(pLower, pUpper, pCap);
      terrain.addExclusionZone(px, pz, 6.0);
    }
    const spanW = halfSpan * 2 + 2.4;
    for (const cy of [18, 31, 43]) {
      const cross = new THREE.BoxGeometry(spanW, 2.5, 2.2);
      cross.translate(0, cy, 0);
      bridgeParts.push(cross);
    }
    // Graceful main suspension cables sloping fore & aft from tower peaks
    for (const side of [-1, 1]) {
      for (const zDir of [-1, 1]) {
        const cable = new THREE.CylinderGeometry(0.42, 0.42, 58, 5);
        cable.rotateX(zDir * 0.88);
        cable.translate(side * halfSpan, 27, zDir * 22);
        bridgeParts.push(cable);
      }
    }

    const bridgeGeo = mergeGeometries(bridgeParts, true);
    const bridgeRedMat = createArcadeFacetMaterial(theme, {
      color: '#d62828',
      specStrength: 0.42,
      rimStrength: 0.25,
    });
    const bridgeMesh = new THREE.Mesh(bridgeGeo, bridgeRedMat);
    bridgeMesh.name = 'americana-suspension-bridge';
    bridgeMesh.position.set(bridgeSmp.pos.x, bridgeSmp.pos.y, bridgeSmp.pos.z);
    const bBasis = new THREE.Matrix4().makeBasis(
      new THREE.Vector3(bridgeSmp.right.x, bridgeSmp.right.y, bridgeSmp.right.z),
      new THREE.Vector3(bridgeSmp.up.x, bridgeSmp.up.y, bridgeSmp.up.z),
      new THREE.Vector3(-bridgeSmp.tangent.x, -bridgeSmp.tangent.y, -bridgeSmp.tangent.z),
    );
    bridgeMesh.quaternion.setFromRotationMatrix(bBasis);
    group.add(bridgeMesh);
    disposables.push(bridgeGeo, bridgeRedMat);
  }
}

function buildAmericanaMesas(sctx: SceneryContext): void {
  const { group, theme, terrain, disposables, rng, dummy } = sctx;
  const { cx: trackCx, cz: trackCz, sampleY, isClearOfTrack } = terrain;
  // 2. Sculpted 3-Tier Stepped Red-Rock Sandstone Mesas (strictly clear of track & grounded on canyon floor!)
  const mBase = paintGeometry(new THREE.CylinderGeometry(40, 62, 46, 7), '#a83d20');
  mBase.translate(0, 23, 0);
  const mMid = paintGeometry(new THREE.CylinderGeometry(31, 41, 28, 7), '#cc5d2e');
  mMid.rotateY(0.3);
  mMid.translate(0, 58, 0);
  const mCap = paintGeometry(new THREE.CylinderGeometry(24, 30, 18, 7), '#e68c4c');
  mCap.translate(0, 80, 0);
  const mesaGeo = mergeGeometries([mBase, mMid, mCap], true);
  const mesaMat = createArcadeFacetMaterial(theme, {
    vertexColors: true,
    fogScale: 0.52,
    specStrength: 0.14,
  });
  disposables.push(mesaGeo, mesaMat);

  const mesaMats: THREE.Matrix4[] = [];
  const mesaCount = 18;
  for (let k = 0; k < mesaCount; k++) {
    const ang = (k / mesaCount) * Math.PI * 2;
    let rad = 490 + rng() * 260;
    const sc = 0.8 + rng() * 1.15;
    const sy = sc * (0.85 + rng() * 0.72);
    const mesaR = 62 * sc * 1.25 + 10;
    let px = trackCx + Math.cos(ang) * rad;
    let pz = trackCz + Math.sin(ang) * rad;
    while (!isClearOfTrack(px, pz, mesaR) && rad < 1350) {
      rad += 75;
      px = trackCx + Math.cos(ang) * rad;
      pz = trackCz + Math.sin(ang) * rad;
    }
    if (!isClearOfTrack(px, pz, mesaR)) continue;
    const rOff = mesaR * 0.65;
    const minG = Math.min(
      sampleY(px, pz),
      sampleY(px + rOff, pz),
      sampleY(px - rOff, pz),
      sampleY(px, pz + rOff),
      sampleY(px, pz - rOff),
    );
    dummy.position.set(px, Math.min(minG - 8.0, -18.0), pz);
    dummy.rotation.set(0, rng() * Math.PI, 0);
    dummy.scale.set(sc * 1.25, sy, sc);
    dummy.updateMatrix();
    mesaMats.push(dummy.matrix.clone());
  }
  if (mesaMats.length > 0) {
    const mesas = new THREE.InstancedMesh(mesaGeo, mesaMat, mesaMats.length);
    mesaMats.forEach((m, k) => mesas.setMatrixAt(k, m));
    group.add(mesas);
  }
}

function buildAmericanaFloodlights(sctx: SceneryContext): void {
  const { group, spline, theme, terrain, disposables, dummy } = sctx;
  const { sampleY, isClearOfTrack } = terrain;
  // 3. Towering Stadium Floodlight Banks around Banked Ovals & Straights
  const poleMast = new THREE.CylinderGeometry(0.45, 0.85, 25, 6);
  poleMast.translate(0, 12.5, 0);
  const poleHead = new THREE.BoxGeometry(7.6, 0.65, 1.5);
  poleHead.translate(0, 25.0, 0.2);
  const poleGeo = mergeGeometries([poleMast, poleHead], true);

  const bankGeo = new THREE.BoxGeometry(7.2, 2.8, 0.9);
  bankGeo.rotateX(0.24);
  bankGeo.translate(0, 26.2, 0.6);
  const poleMat = createArcadeFacetMaterial(theme, { color: '#cbd5e1', metallic: 0.4 });
  const bankMat = createArcadeFacetMaterial(theme, {
    color: '#fffce0',
    emissive: '#ffdf85',
    specStrength: 0.5,
  });
  disposables.push(poleGeo, bankGeo, poleMat, bankMat);

  const towerMats: THREE.Matrix4[] = [];
  const towerStep = Math.max(1, Math.round(105 / spline.sampleStep));
  for (let i = 0; i < spline.sampleCount; i += towerStep) {
    const smp = spline.samples[i];
    const side = i % 2 === 0 ? 1 : -1;
    const dist = smp.halfWidth + spline.def.wallOffset + 10.5;
    const px = smp.pos.x + smp.flatRight.x * side * dist;
    const pz = smp.pos.z + smp.flatRight.z * side * dist;
    if (!isClearOfTrack(px, pz, 5.5)) continue;
    const gy = sampleY(px, pz);
    dummy.position.set(px, Math.min(gy - 1.0, smp.pos.y - 1.0), pz);
    dummy.rotation.set(0, Math.atan2(-smp.flatRight.x * side, -smp.flatRight.z * side), 0);
    dummy.scale.set(1, 1, 1);
    dummy.updateMatrix();
    towerMats.push(dummy.matrix.clone());
    terrain.addExclusionZone(px, pz, 5.5);
  }
  if (towerMats.length > 0) {
    const poles = new THREE.InstancedMesh(poleGeo, poleMat, towerMats.length);
    const banks = new THREE.InstancedMesh(bankGeo, bankMat, towerMats.length);
    towerMats.forEach((m, idx) => {
      poles.setMatrixAt(idx, m);
      banks.setMatrixAt(idx, m);
    });
    group.add(poles, banks);
  }
}

function buildAmericanaCacti(sctx: SceneryContext): void {
  const { group, spline, theme, terrain, disposables, rng, dummy } = sctx;
  const { sampleY, isClearOfTrack } = terrain;
  // 4. Branching Multi-Arm Saguaro Cacti (1 merged draw call!)
  const cTrunk = new THREE.CylinderGeometry(0.46, 0.58, 6.8, 6);
  cTrunk.translate(0, 3.4, 0);
  const cArmLH = new THREE.CylinderGeometry(0.32, 0.35, 1.65, 5);
  cArmLH.rotateZ(Math.PI / 2);
  cArmLH.translate(-1.05, 3.3, 0);
  const cArmLV = new THREE.CylinderGeometry(0.3, 0.34, 2.5, 5);
  cArmLV.translate(-1.75, 4.4, 0);
  const cArmRH = new THREE.CylinderGeometry(0.3, 0.33, 1.5, 5);
  cArmRH.rotateZ(Math.PI / 2);
  cArmRH.translate(0.95, 4.1, 0);
  const cArmRV = new THREE.CylinderGeometry(0.28, 0.32, 2.2, 5);
  cArmRV.translate(1.58, 5.05, 0);
  const cactusGeo = mergeGeometries([cTrunk, cArmLH, cArmLV, cArmRH, cArmRV], true);
  const cactusMat = createArcadeFacetMaterial(theme, { color: '#398f46', specStrength: 0.16 });
  disposables.push(cactusGeo, cactusMat);

  const cacMats: THREE.Matrix4[] = [];
  const cacStep = Math.max(1, Math.round(14 / spline.sampleStep));
  for (let i = 0; i < spline.sampleCount; i += cacStep) {
    const smp = spline.samples[i];
    for (const side of [-1, 1]) {
      if (rng() > 0.56) continue;
      const sc = 0.78 + rng() * 0.78;
      const pad = 2.2 * sc + 1.2;
      const dist = smp.halfWidth + spline.def.wallOffset + pad + 2.4 + rng() * 38;
      const px = smp.pos.x + smp.flatRight.x * side * dist;
      const pz = smp.pos.z + smp.flatRight.z * side * dist;
      if (!isClearOfTrack(px, pz, pad)) continue;
      const gy = sampleY(px, pz);
      dummy.position.set(px, gy - 0.5, pz);
      dummy.rotation.set(0, rng() * Math.PI * 2, 0);
      dummy.scale.set(sc, sc, sc);
      dummy.updateMatrix();
      cacMats.push(dummy.matrix.clone());
    }
  }
  if (cacMats.length > 0) {
    const cacti = new THREE.InstancedMesh(cactusGeo, cactusMat, cacMats.length);
    cacMats.forEach((m, idx) => cacti.setMatrixAt(idx, m));
    group.add(cacti);
  }
}

function buildOutbackWindTurbines(sctx: SceneryContext): void {
  const { group, spline, theme, terrain, disposables, animatedProps, rng, dummy } = sctx;
  const { sampleY, isClearOfTrack } = terrain;
  // 1. Animated Rotating White Desert Wind Turbines (placed FIRST so rock arches & monoliths stay strictly clear!)
  const mastCyl = paintGeometry(new THREE.CylinderGeometry(0.65, 1.45, 38, 7), '#f8fafc');
  mastCyl.translate(0, 19, 0);
  const nacelle = paintGeometry(new THREE.BoxGeometry(2.1, 2.2, 4.4), '#e2e8f0');
  nacelle.translate(0, 38.2, -0.4);
  const mastGeo = mergeGeometries([mastCyl, nacelle], true);

  const rotorParts: THREE.BufferGeometry[] = [];
  const nose = paintGeometry(new THREE.ConeGeometry(1.25, 2.5, 6), '#ff6b35');
  nose.rotateX(Math.PI / 2);
  nose.translate(0, 0, 0.8);
  rotorParts.push(nose);
  for (let b = 0; b < 3; b++) {
    const blade = paintGeometry(new THREE.BoxGeometry(1.05, 16.5, 0.32), '#ffffff');
    blade.translate(0, 8.25, 0);
    blade.rotateZ((b / 3) * Math.PI * 2);
    rotorParts.push(blade);
  }
  const rotorGeo = mergeGeometries(rotorParts, true);
  const turbineMat = createArcadeFacetMaterial(theme, { vertexColors: true, specStrength: 0.48 });
  disposables.push(mastGeo, rotorGeo, turbineMat);

  const mastMats: THREE.Matrix4[] = [];
  const rotorAnchors: Array<{ x: number; y: number; z: number; yaw: number; phase: number }> = [];
  for (let k = 0; k < 7; k++) {
    const smp = spline.sampleAtS((k / 7) * spline.totalLength + 60);
    const side = k % 2 === 0 ? -1 : 1;
    const dist = smp.halfWidth + spline.def.wallOffset + 46 + rng() * 34;
    const px = smp.pos.x + smp.flatRight.x * side * dist;
    const pz = smp.pos.z + smp.flatRight.z * side * dist;
    if (!isClearOfTrack(px, pz, 20)) continue;
    const gy = sampleY(px, pz);
    const yaw = Math.atan2(-smp.flatRight.x * side, -smp.flatRight.z * side);
    dummy.position.set(px, gy - 1.5, pz);
    dummy.rotation.set(0, yaw, 0);
    dummy.scale.set(1, 1, 1);
    dummy.updateMatrix();
    mastMats.push(dummy.matrix.clone());
    terrain.addExclusionZone(px, pz, 20);
    rotorAnchors.push({
      x: px + Math.sin(yaw) * 1.9,
      y: gy - 1.5 + 38.2,
      z: pz + Math.cos(yaw) * 1.9,
      yaw,
      phase: k * 1.15,
    });
  }
  if (mastMats.length > 0) {
    const masts = new THREE.InstancedMesh(mastGeo, turbineMat, mastMats.length);
    mastMats.forEach((m, idx) => masts.setMatrixAt(idx, m));
    const rotors = new THREE.InstancedMesh(rotorGeo, turbineMat, rotorAnchors.length);
    rotors.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    const rDummy = new THREE.Object3D();
    const updateRotors = (t: number) => {
      for (let i = 0; i < rotorAnchors.length; i++) {
        const ra = rotorAnchors[i];
        rDummy.position.set(ra.x, ra.y, ra.z);
        rDummy.rotation.set(0, ra.yaw, 0);
        rDummy.rotateZ(t * 1.4 + ra.phase);
        rDummy.scale.set(1, 1, 1);
        rDummy.updateMatrix();
        rotors.setMatrixAt(i, rDummy.matrix);
      }
      rotors.instanceMatrix.needsUpdate = true;
    };
    updateRotors(0);
    group.add(masts, rotors);
    animatedProps.push({ obj: rotors, update: updateRotors });
  }
}

function buildOutbackRockArches(sctx: SceneryContext): void {
  const { group, spline, theme, terrain, disposables, dummy } = sctx;
  const { sampleY, isClearOfTrack } = terrain;
  // 2. Sculpted Multi-Segment Curved Natural Red-Sandstone Rock Arches (1 instanced draw call!)
  const archParts: THREE.BufferGeometry[] = [];
  const legL = paintGeometry(new THREE.CylinderGeometry(3.2, 5.4, 24, 6), '#ab3c1e');
  legL.rotateZ(-0.18);
  legL.translate(-10.5, 7.5, 0);
  const legR = paintGeometry(new THREE.CylinderGeometry(3.2, 5.4, 24, 6), '#ab3c1e');
  legR.rotateZ(0.18);
  legR.translate(10.5, 7.5, 0);
  archParts.push(legL, legR);
  for (let s = 0; s < 5; s++) {
    const ang = ((s + 0.5) / 5) * Math.PI;
    const seg = paintGeometry(
      new THREE.DodecahedronGeometry(4.2, 0),
      s % 2 === 0 ? '#c94f26' : '#b8421f',
    );
    seg.scale(1.45, 0.85, 1.15);
    seg.translate(-Math.cos(ang) * 9.5, 18.0 + Math.sin(ang) * 6.2, 0);
    archParts.push(seg);
  }
  const rockArchGeo = mergeGeometries(archParts, true);
  const rockArchMat = createArcadeFacetMaterial(theme, { vertexColors: true, specStrength: 0.14 });
  const raMats: THREE.Matrix4[] = [];
  const raStep = Math.max(1, Math.round(215 / spline.sampleStep));
  for (
    let i = Math.round(140 / spline.sampleStep);
    i < spline.sampleCount - Math.round(110 / spline.sampleStep);
    i += raStep
  ) {
    const smp = spline.samples[i];
    const side = i % 2 === 0 ? 1 : -1;
    const dist = smp.halfWidth + spline.def.wallOffset + 40;
    const px = smp.pos.x + smp.flatRight.x * side * dist;
    const pz = smp.pos.z + smp.flatRight.z * side * dist;
    if (!isClearOfTrack(px, pz, 20)) continue;
    const yaw = Math.atan2(smp.tangent.x, smp.tangent.z);
    const cosY = Math.cos(yaw);
    const sinY = Math.sin(yaw);
    const minG = Math.min(
      sampleY(px, pz),
      sampleY(px - 10.5 * cosY, pz + 10.5 * sinY),
      sampleY(px + 10.5 * cosY, pz - 10.5 * sinY),
    );
    dummy.position.set(px, minG - 1.5, pz);
    dummy.rotation.set(0, yaw, 0);
    dummy.scale.set(1, 1, 1);
    dummy.updateMatrix();
    raMats.push(dummy.matrix.clone());
    terrain.addExclusionZone(px, pz, 18);
  }
  if (raMats.length > 0) {
    const arches = new THREE.InstancedMesh(rockArchGeo, rockArchMat, raMats.length);
    raMats.forEach((m, idx) => arches.setMatrixAt(idx, m));
    group.add(arches);
    disposables.push(rockArchGeo, rockArchMat);
  } else {
    rockArchGeo.dispose();
    rockArchMat.dispose();
  }
}

function buildOutbackMonoliths(sctx: SceneryContext): void {
  const { group, spline, theme, terrain, disposables, rng, dummy } = sctx;
  const { sampleY, isClearOfTrack } = terrain;
  // 3. Sweeping Uluru-Style Red-Ochre Monoliths & Dome Ridges (exact scaled-radius clearance!)
  const monoBase = paintGeometry(new THREE.CylinderGeometry(36, 56, 36, 8), '#a83a1b');
  monoBase.translate(0, 18, 0);
  const monoDome = paintGeometry(
    new THREE.SphereGeometry(38, 8, 5, 0, Math.PI * 2, 0, Math.PI * 0.5),
    '#c94c24',
  );
  monoDome.scale(1.0, 0.55, 1.0);
  monoDome.translate(0, 34, 0);
  const monoGeo = mergeGeometries([monoBase, monoDome], true);
  const monoMat = createArcadeFacetMaterial(theme, {
    vertexColors: true,
    fogScale: 0.55,
    specStrength: 0.14,
  });
  disposables.push(monoGeo, monoMat);

  const mMats: THREE.Matrix4[] = [];
  const mStep = Math.max(1, Math.round(58 / spline.sampleStep));
  for (let i = 0; i < spline.sampleCount; i += mStep) {
    const smp = spline.samples[i];
    for (const side of [-1, 1]) {
      if (rng() > 0.56) continue;
      const sc = 0.68 + rng() * 0.95;
      const sy = sc * (0.65 + rng() * 0.55);
      // Exact scaled outer base radius (56 * sc * 1.45) + generous margin so Uluru never engulfs the track!
      const monoR = 56 * sc * 1.45 + 8;
      const dist = smp.halfWidth + spline.def.wallOffset + monoR + 22 + rng() * 95;
      const px = smp.pos.x + smp.flatRight.x * side * dist;
      const pz = smp.pos.z + smp.flatRight.z * side * dist;
      if (!isClearOfTrack(px, pz, monoR)) continue;
      const rOff = monoR * 0.65;
      const minG = Math.min(
        sampleY(px, pz),
        sampleY(px + rOff, pz),
        sampleY(px - rOff, pz),
        sampleY(px, pz + rOff),
        sampleY(px, pz - rOff),
      );
      dummy.position.set(px, minG - 8.0, pz);
      dummy.rotation.set(0, rng() * Math.PI * 2, 0);
      dummy.scale.set(sc * 1.45, sy, sc);
      dummy.updateMatrix();
      mMats.push(dummy.matrix.clone());
      terrain.addExclusionZone(px, pz, monoR * 0.85);
    }
  }
  if (mMats.length > 0) {
    const monos = new THREE.InstancedMesh(monoGeo, monoMat, mMats.length);
    mMats.forEach((m, idx) => monos.setMatrixAt(idx, m));
    group.add(monos);
  }
}

function buildOutbackScrubAndBoulders(sctx: SceneryContext): void {
  const { group, spline, theme, terrain, disposables, rng, dummy } = sctx;
  const { sampleY, isClearOfTrack } = terrain;
  // 4. Desert Scrub Tufts & Faceted Red Boulders hugging sandy verges (2 lean draw calls!)
  const b1 = paintGeometry(new THREE.DodecahedronGeometry(2.4, 0), '#c45328');
  b1.scale(1.3, 0.72, 1.0);
  b1.translate(0, 1.0, 0);
  const b2 = paintGeometry(new THREE.DodecahedronGeometry(1.5, 0), '#d96b34');
  b2.translate(1.8, 0.65, 0.9);
  const boulderGeo = mergeGeometries([b1, b2], true);
  const boulderMat = createArcadeFacetMaterial(theme, { vertexColors: true, specStrength: 0.12 });

  const s1 = new THREE.ConeGeometry(1.2, 2.2, 5);
  s1.rotateZ(0.28);
  s1.translate(-0.5, 1.0, 0);
  const s2 = new THREE.ConeGeometry(1.0, 1.9, 5);
  s2.rotateZ(-0.32);
  s2.translate(0.55, 0.85, 0.35);
  const scrubGeo = mergeGeometries([s1, s2], true);
  const scrubMat = createArcadeFacetMaterial(theme, { color: '#7b8c3b', specStrength: 0.1 });

  const boulderMats: THREE.Matrix4[] = [];
  const scrubMats: THREE.Matrix4[] = [];
  const dStep = Math.max(1, Math.round(13 / spline.sampleStep));
  for (let i = 0; i < spline.sampleCount; i += dStep) {
    const smp = spline.samples[i];
    for (const side of [-1, 1]) {
      if (rng() > 0.58) continue;
      const sc = 0.7 + rng() * 1.1;
      const isBoulder = rng() < 0.45;
      const rad = isBoulder ? 3.5 * sc + 1.2 : 2.0 * sc + 1.0;
      const dist = smp.halfWidth + spline.def.wallOffset + rad + 2.0 + rng() * 36;
      const px = smp.pos.x + smp.flatRight.x * side * dist;
      const pz = smp.pos.z + smp.flatRight.z * side * dist;
      if (!isClearOfTrack(px, pz, rad)) continue;
      const gy = sampleY(px, pz);
      dummy.position.set(px, gy - 0.3, pz);
      dummy.rotation.set(0, rng() * Math.PI * 2, 0);
      dummy.scale.set(sc, sc, sc);
      dummy.updateMatrix();
      if (isBoulder) {
        boulderMats.push(dummy.matrix.clone());
      } else {
        scrubMats.push(dummy.matrix.clone());
      }
    }
  }
  if (boulderMats.length > 0) {
    const inst = new THREE.InstancedMesh(boulderGeo, boulderMat, boulderMats.length);
    boulderMats.forEach((m, idx) => inst.setMatrixAt(idx, m));
    group.add(inst);
    disposables.push(boulderGeo, boulderMat);
  } else {
    boulderGeo.dispose();
    boulderMat.dispose();
  }
  if (scrubMats.length > 0) {
    const inst = new THREE.InstancedMesh(scrubGeo, scrubMat, scrubMats.length);
    scrubMats.forEach((m, idx) => inst.setMatrixAt(idx, m));
    group.add(inst);
    disposables.push(scrubGeo, scrubMat);
  } else {
    scrubGeo.dispose();
    scrubMat.dispose();
  }
}

function buildFrostResearchDomes(sctx: SceneryContext): void {
  const { group, spline, theme, terrain, disposables, rng, dummy, waterY } = sctx;
  const { sampleY, isClearOfTrack } = terrain;
  // 1. Aurora-Lit Arctic Research Domes with Warm Lit Golden Windows (placed FIRST!)
  const habGeo = new THREE.CylinderGeometry(8.8, 9.4, 5.4, 8);
  habGeo.translate(0, 2.7, 0);
  const domeCap = paintGeometry(
    new THREE.SphereGeometry(9.0, 8, 5, 0, Math.PI * 2, 0, Math.PI * 0.5),
    '#d9eefc',
  );
  domeCap.translate(0, 5.2, 0);
  const antenna = paintGeometry(new THREE.CylinderGeometry(0.18, 0.28, 7.5, 5), '#72efdd');
  antenna.translate(0, 17.0, 0);
  const domeGeo = mergeGeometries([domeCap, antenna], true);

  const habMat = createBuildingWindowMaterial(theme, {
    style: 'neon-tower',
    windowColorA: '#ffba49',
    windowColorB: '#ffe082',
    floorHeight: 2.5,
    windowSpacing: 2.4,
  });
  const domeMat = createArcadeFacetMaterial(theme, {
    vertexColors: true,
    emissive: '#0c2c4a',
    specStrength: 0.6,
    rimStrength: 0.45,
  });
  disposables.push(habGeo, domeGeo, habMat, domeMat);

  const domeMats: THREE.Matrix4[] = [];
  const domeCols: THREE.Color[] = [];
  const domeStep = Math.max(1, Math.round(95 / spline.sampleStep));
  for (let i = 0; i < spline.sampleCount && domeMats.length < 10; i += domeStep) {
    const smp = spline.samples[i];
    const side = i % 2 === 0 ? -1 : 1;
    const sc = 0.85 + rng() * 0.55;
    const rad = 9.8 * sc + 2.5;
    const dist = smp.halfWidth + spline.def.wallOffset + rad + 14 + rng() * 38;
    const px = smp.pos.x + smp.flatRight.x * side * dist;
    const pz = smp.pos.z + smp.flatRight.z * side * dist;
    if (!isClearOfTrack(px, pz, rad)) continue;
    const gy = sampleY(px, pz);
    if (gy < waterY + 1.5) continue;
    const minG = Math.min(
      gy,
      sampleY(px + 7 * sc, pz),
      sampleY(px - 7 * sc, pz),
      sampleY(px, pz + 7 * sc),
      sampleY(px, pz - 7 * sc),
    );
    dummy.position.set(px, minG - 1.5, pz);
    dummy.rotation.set(0, rng() * Math.PI * 2, 0);
    dummy.scale.set(sc, sc, sc);
    dummy.updateMatrix();
    domeMats.push(dummy.matrix.clone());
    domeCols.push(new THREE.Color('#2c4463'));
    terrain.addExclusionZone(px, pz, rad);
  }
  if (domeMats.length > 0) {
    const habs = new THREE.InstancedMesh(habGeo, habMat, domeMats.length);
    const domes = new THREE.InstancedMesh(domeGeo, domeMat, domeMats.length);
    domeMats.forEach((m, idx) => {
      habs.setMatrixAt(idx, m);
      habs.setColorAt(idx, domeCols[idx]);
      domes.setMatrixAt(idx, m);
    });
    if (habs.instanceColor) habs.instanceColor.needsUpdate = true;
    group.add(habs, domes);
  }
}

function buildFrostCrystalMonoliths(sctx: SceneryContext): void {
  const { group, spline, theme, terrain, disposables, rng, dummy, waterY } = sctx;
  const { sampleY, isClearOfTrack } = terrain;
  // 2. Multi-Shard Glowing Translucent Cyan Glacier Crystal Monoliths
  const crMain = new THREE.OctahedronGeometry(6.2, 0);
  crMain.scale(0.82, 2.8, 0.82);
  crMain.translate(0, 14, 0);
  const crSide1 = new THREE.OctahedronGeometry(4.2, 0);
  crSide1.scale(0.75, 2.2, 0.75);
  crSide1.rotateZ(0.32);
  crSide1.translate(-4.6, 8.2, 1.5);
  const crSide2 = new THREE.OctahedronGeometry(3.8, 0);
  crSide2.scale(0.75, 2.0, 0.75);
  crSide2.rotateZ(-0.28);
  crSide2.rotateX(0.2);
  crSide2.translate(4.2, 7.2, -1.8);
  const crystalGeo = mergeGeometries([crMain, crSide1, crSide2], true);
  const crystalMat = createArcadeFacetMaterial(theme, {
    color: '#72efdd',
    emissive: '#126e8a',
    specStrength: 0.95,
    shininess: 72,
    rimStrength: 0.7,
    transparent: true,
    opacity: 0.86,
  });
  disposables.push(crystalGeo, crystalMat);

  const crMats: THREE.Matrix4[] = [];
  const crStep = Math.max(1, Math.round(38 / spline.sampleStep));
  for (let i = 0; i < spline.sampleCount; i += crStep) {
    const smp = spline.samples[i];
    const side = i % 2 === 0 ? 1 : -1;
    const sc = 0.68 + rng() * 1.25;
    const rad = 8.0 * sc + 2.0;
    const dist = smp.halfWidth + spline.def.wallOffset + rad + 8 + rng() * 44;
    const px = smp.pos.x + smp.flatRight.x * side * dist;
    const pz = smp.pos.z + smp.flatRight.z * side * dist;
    if (!isClearOfTrack(px, pz, rad)) continue;
    const gy = sampleY(px, pz);
    if (gy < waterY + 0.5) continue;
    dummy.position.set(px, gy - 2.0, pz);
    dummy.rotation.set((rng() - 0.5) * 0.2, rng() * Math.PI * 2, (rng() - 0.5) * 0.2);
    dummy.scale.set(sc, sc * (0.85 + rng() * 0.75), sc);
    dummy.updateMatrix();
    crMats.push(dummy.matrix.clone());
    terrain.addExclusionZone(px, pz, rad * 0.85);
  }
  if (crMats.length > 0) {
    const crystals = new THREE.InstancedMesh(crystalGeo, crystalMat, crMats.length);
    crMats.forEach((m, idx) => crystals.setMatrixAt(idx, m));
    group.add(crystals);
  }
}

function buildFrostSpruceTrees(sctx: SceneryContext): void {
  const { group, spline, theme, terrain, disposables, rng, dummy, waterY } = sctx;
  const { sampleY, isClearOfTrack } = terrain;
  // 3. Layered 3-Tier Snow-Covered Arctic Spruce Trees
  const spruceTrunkGeo = new THREE.CylinderGeometry(0.32, 0.52, 3.8, 5);
  spruceTrunkGeo.translate(0, 1.9, 0);
  const l1 = new THREE.ConeGeometry(4.2, 5.8, 6);
  l1.translate(0, 5.8, 0);
  const l2 = new THREE.ConeGeometry(3.2, 5.2, 6);
  l2.rotateY(0.5);
  l2.translate(0, 9.0, 0);
  const l3 = new THREE.ConeGeometry(2.1, 4.4, 6);
  l3.translate(0, 11.8, 0);
  const spruceLeafGeo = mergeGeometries([l1, l2, l3], true);

  const sn1 = new THREE.ConeGeometry(3.6, 2.2, 6);
  sn1.translate(0, 7.6, 0);
  const sn2 = new THREE.ConeGeometry(2.7, 2.1, 6);
  sn2.rotateY(0.5);
  sn2.translate(0, 10.6, 0);
  const sn3 = new THREE.ConeGeometry(1.9, 3.2, 6);
  sn3.translate(0, 12.9, 0);
  const spruceSnowGeo = mergeGeometries([sn1, sn2, sn3], true);

  const sTrunkMat = createArcadeFacetMaterial(theme, { color: '#42332a' });
  const sLeafMat = createArcadeFacetMaterial(theme, { color: '#184e61', specStrength: 0.16 });
  const sSnowMat = createArcadeFacetMaterial(theme, { color: '#f0f8ff', specStrength: 0.56 });
  disposables.push(spruceTrunkGeo, spruceLeafGeo, spruceSnowGeo, sTrunkMat, sLeafMat, sSnowMat);

  const spMats: THREE.Matrix4[] = [];
  const spStep = Math.max(1, Math.round(12 / spline.sampleStep));
  for (let i = 0; i < spline.sampleCount; i += spStep) {
    const smp = spline.samples[i];
    for (const side of [-1, 1]) {
      if (rng() > 0.6) continue;
      const sc = 0.8 + rng() * 0.95;
      const pad = 4.4 * sc + 1.2;
      const dist = smp.halfWidth + spline.def.wallOffset + pad + 1.0 + rng() * 42;
      const px = smp.pos.x + smp.flatRight.x * side * dist;
      const pz = smp.pos.z + smp.flatRight.z * side * dist;
      if (!isClearOfTrack(px, pz, pad)) continue;
      const gy = sampleY(px, pz);
      if (gy < waterY + 1.0) continue;
      dummy.position.set(px, gy - 0.7, pz);
      dummy.rotation.set(0, rng() * Math.PI * 2, 0);
      dummy.scale.set(sc, sc * (0.9 + rng() * 0.4), sc);
      dummy.updateMatrix();
      spMats.push(dummy.matrix.clone());
    }
  }
  if (spMats.length > 0) {
    const trunks = new THREE.InstancedMesh(spruceTrunkGeo, sTrunkMat, spMats.length);
    const lowers = new THREE.InstancedMesh(spruceLeafGeo, sLeafMat, spMats.length);
    const snows = new THREE.InstancedMesh(spruceSnowGeo, sSnowMat, spMats.length);
    spMats.forEach((m, idx) => {
      trunks.setMatrixAt(idx, m);
      lowers.setMatrixAt(idx, m);
      snows.setMatrixAt(idx, m);
    });
    group.add(trunks, lowers, snows);
  }
}

function buildFrostIcebergs(sctx: SceneryContext): void {
  const { group, theme, terrain, disposables, animatedProps, rng, waterY } = sctx;
  const { cx: trackCx, cz: trackCz, sampleY, isClearOfTrack } = terrain;
  // 4. Crisp Tabular Icebergs Floating on the Dark Fjord (`animatedProps`)
  const bergBase = paintGeometry(new THREE.CylinderGeometry(11, 14, 5.2, 7), '#52c8e8');
  bergBase.translate(0, 1.4, 0);
  const bergTop = paintGeometry(new THREE.CylinderGeometry(7.5, 10.5, 4.5, 6), '#eef9ff');
  bergTop.rotateY(0.4);
  bergTop.translate(1.5, 5.6, -1.0);
  const bergSpire = paintGeometry(new THREE.ConeGeometry(4.6, 8.2, 5), '#d4f3ff');
  bergSpire.translate(-3.4, 7.4, 1.8);
  const bergGeo = mergeGeometries([bergBase, bergTop, bergSpire], true);
  const bergMat = createArcadeFacetMaterial(theme, {
    vertexColors: true,
    emissive: '#0a2b42',
    specStrength: 0.72,
    rimStrength: 0.48,
  });

  const bergs: Array<{ x: number; z: number; yaw: number; sc: number; phase: number }> = [];
  for (let k = 0; k < 220 && bergs.length < 18; k++) {
    const ang = rng() * Math.PI * 2;
    const rad = 95 + rng() * 560;
    const px = trackCx + Math.cos(ang) * rad;
    const pz = trackCz + Math.sin(ang) * rad;
    const sc = 0.75 + rng() * 1.45;
    const pad = 14.5 * sc + 4.0;
    if (!isClearOfTrack(px, pz, pad)) continue;
    if (sampleY(px, pz) > waterY - 1.5) continue;
    bergs.push({ x: px, z: pz, yaw: rng() * Math.PI * 2, sc, phase: rng() * Math.PI * 2 });
    terrain.addExclusionZone(px, pz, pad);
  }
  if (bergs.length > 0) {
    const bergInst = new THREE.InstancedMesh(bergGeo, bergMat, bergs.length);
    bergInst.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    const bDummy = new THREE.Object3D();
    const updateBergs = (t: number) => {
      for (let i = 0; i < bergs.length; i++) {
        const b = bergs[i];
        bDummy.position.set(b.x, waterY - 0.6 + Math.sin(t * 0.75 + b.phase) * 0.35, b.z);
        bDummy.rotation.set(
          Math.sin(t * 0.6 + b.phase) * 0.025,
          b.yaw,
          Math.cos(t * 0.55 + b.phase) * 0.025,
        );
        bDummy.scale.set(b.sc, b.sc * 0.85, b.sc);
        bDummy.updateMatrix();
        bergInst.setMatrixAt(i, bDummy.matrix);
      }
      bergInst.instanceMatrix.needsUpdate = true;
    };
    updateBergs(0);
    group.add(bergInst);
    disposables.push(bergGeo, bergMat);
    animatedProps.push({ obj: bergInst, update: updateBergs });
  } else {
    bergGeo.dispose();
    bergMat.dispose();
  }
}

function buildFantasyCyberPillars(sctx: SceneryContext): void {
  const { group, spline, theme, terrain, disposables, rng, dummy, waterY } = sctx;
  const { sampleY, isClearOfTrack } = terrain;
  // 1. Towering Glowing Cyber-Pillars using `createBuildingWindowMaterial` (cyan/magenta)
  const pillarGeo = new THREE.BoxGeometry(20, 1.0, 20);
  pillarGeo.translate(0, 0.5, 0);
  const pillarMat = createBuildingWindowMaterial(theme, {
    style: 'neon-tower',
    windowColorA: '#00f5d4',
    windowColorB: '#ff007f',
    floorHeight: 4.5,
    windowSpacing: 3.0,
  });
  const crownRingGeo = new THREE.TorusGeometry(13.5, 0.85, 6, 8);
  crownRingGeo.rotateX(Math.PI / 2);
  const crownRingMat = createArcadeFacetMaterial(theme, {
    color: '#ffffff',
    emissive: '#00c4aa',
    specStrength: 0.7,
  });
  crownRingMat.uniforms.uColor.value.setRGB(1.8, 1.8, 1.8);
  disposables.push(pillarGeo, pillarMat, crownRingGeo, crownRingMat);

  const pMats: THREE.Matrix4[] = [];
  const pCols: THREE.Color[] = [];
  const crMats: THREE.Matrix4[] = [];
  const crCols: THREE.Color[] = [];
  const cyberPalette = ['#230e4d', '#311268', '#1b0a3d', '#3e1478'];
  const pStep = Math.max(1, Math.round(24 / spline.sampleStep));
  for (let i = 0; i < spline.sampleCount; i += pStep) {
    const smp = spline.samples[i];
    for (const side of [-1, 1]) {
      if (rng() > 0.68) continue;
      const h = 55 + rng() * 145;
      const sx = 0.75 + rng() * 0.9;
      const rad = 14.6 * sx + 3.0;
      const dist = smp.halfWidth + spline.def.wallOffset + rad + 10 + rng() * 88;
      const px = smp.pos.x + smp.flatRight.x * side * dist;
      const pz = smp.pos.z + smp.flatRight.z * side * dist;
      if (!isClearOfTrack(px, pz, rad)) continue;
      const baseY = Math.min(sampleY(px, pz), waterY) - 6;
      dummy.position.set(px, baseY, pz);
      dummy.rotation.set(0, Math.atan2(smp.tangent.x, smp.tangent.z), 0);
      dummy.scale.set(sx, h, sx);
      dummy.updateMatrix();
      pMats.push(dummy.matrix.clone());
      pCols.push(new THREE.Color(cyberPalette[Math.floor(rng() * cyberPalette.length)]));
      terrain.addExclusionZone(px, pz, rad);

      dummy.position.set(px, baseY + h - 4, pz);
      dummy.scale.set(sx, 1, sx);
      dummy.updateMatrix();
      crMats.push(dummy.matrix.clone());
      crCols.push(new THREE.Color(pMats.length % 2 === 0 ? '#00f5d4' : '#ff007f'));
    }
  }
  if (pMats.length > 0) {
    const pillars = new THREE.InstancedMesh(pillarGeo, pillarMat, pMats.length);
    const crowns = new THREE.InstancedMesh(crownRingGeo, crownRingMat, crMats.length);
    pMats.forEach((m, idx) => {
      pillars.setMatrixAt(idx, m);
      pillars.setColorAt(idx, pCols[idx]);
      crowns.setMatrixAt(idx, crMats[idx]);
      crowns.setColorAt(idx, crCols[idx]);
    });
    if (pillars.instanceColor) pillars.instanceColor.needsUpdate = true;
    if (crowns.instanceColor) crowns.instanceColor.needsUpdate = true;
    group.add(pillars, crowns);
  }
}

function buildFantasyEnergyRings(sctx: SceneryContext): void {
  const { group, spline, theme, terrain, occupiedArchS, disposables, animatedProps } = sctx;
  // 2. Rotating Neon Skyway Energy Rings Framing Elevated Viaducts (`animatedProps`, 1 draw call!)
  // 12-sided torus sized via exact inscribed-circle clearance so NO rotation phase ever clips roadway or barriers!
  const ringSides = 12;
  const ringMajorR = 15.5;
  const ringTubeR = 0.68;
  const outerRing = new THREE.TorusGeometry(ringMajorR, ringTubeR, 6, ringSides);
  const innerNodes: THREE.BufferGeometry[] = [outerRing];
  for (let k = 0; k < 4; k++) {
    const ang = (k / 4) * Math.PI * 2;
    const fin = new THREE.BoxGeometry(2.2, 0.9, 1.4);
    fin.rotateZ(ang);
    fin.translate(Math.cos(ang) * 16.9, Math.sin(ang) * 16.9, 0);
    innerNodes.push(fin);
  }
  const ringGeo = mergeGeometries(innerNodes, true);
  const ringMat = createArcadeFacetMaterial(theme, {
    color: '#ffffff',
    emissive: '#00b8a4',
    specStrength: 0.78,
    rimStrength: 0.55,
  });
  ringMat.uniforms.uColor.value.setRGB(1.85, 1.85, 1.85);
  disposables.push(ringGeo, ringMat);

  const baseInnerR = ringMajorR * Math.cos(Math.PI / ringSides) - ringTubeR;
  const baseOuterR = 18.1;
  const ringCenterH = 5.0;

  const ringAnchors: Array<{
    pos: THREE.Vector3;
    baseQuat: THREE.Quaternion;
    scale: number;
    speed: number;
    phase: number;
    col: THREE.Color;
  }> = [];
  const ringPalette = ['#00f5d4', '#ff007f', '#ffea00', '#9d4edd'];
  const rStart = Math.round(58 / spline.sampleStep);
  const rEnd = spline.sampleCount - Math.round(48 / spline.sampleStep);
  const rStep = Math.max(1, Math.round(140 / spline.sampleStep));
  for (let i = rStart; i < rEnd; i += rStep) {
    const smp = spline.samples[i];
    let skip = false;
    for (const occ of occupiedArchS) {
      if (Math.abs(spline.deltaS(occ, smp.s)) < 42) {
        skip = true;
        break;
      }
    }
    if (skip) continue;

    const clearHalfW = smp.halfWidth + spline.def.wallOffset + 1.5;
    const reqInnerR = Math.hypot(clearHalfW, Math.max(ringCenterH, 7.2 - ringCenterH)) + 1.1;
    const scale = Math.max(1.0, reqInnerR / baseInnerR);
    const outerR = baseOuterR * scale;

    const rcx = smp.pos.x + smp.up.x * ringCenterH;
    const rcy = smp.pos.y + smp.up.y * ringCenterH;
    const rcz = smp.pos.z + smp.up.z * ringCenterH;

    // Ensure full rotating ring envelope clears any non-local track (e.g., figure-8 overpass below or above!)
    const yMin = rcy - outerR - 1.0;
    const yMax = rcy + outerR + 1.0;
    let clearNonLocal = true;
    for (const latFrac of [-0.65, 0, 0.65]) {
      const px = rcx + smp.right.x * outerR * latFrac;
      const pz = rcz + smp.right.z * outerR * latFrac;
      if (!terrain.isClearOfNonLocalTrack3D(px, pz, outerR * 0.45, yMin, yMax, smp.s, 48)) {
        clearNonLocal = false;
        break;
      }
    }
    if (!clearNonLocal) continue;

    const basis = new THREE.Matrix4().makeBasis(
      new THREE.Vector3(smp.right.x, smp.right.y, smp.right.z),
      new THREE.Vector3(smp.up.x, smp.up.y, smp.up.z),
      new THREE.Vector3(-smp.tangent.x, -smp.tangent.y, -smp.tangent.z),
    );
    ringAnchors.push({
      pos: new THREE.Vector3(rcx, rcy, rcz),
      baseQuat: new THREE.Quaternion().setFromRotationMatrix(basis),
      scale,
      speed: ringAnchors.length % 2 === 0 ? 0.62 : -0.62,
      phase: ringAnchors.length * 0.7,
      col: new THREE.Color(ringPalette[ringAnchors.length % ringPalette.length]),
    });
  }
  if (ringAnchors.length > 0) {
    const rings = new THREE.InstancedMesh(ringGeo, ringMat, ringAnchors.length);
    rings.name = 'fantasy-energy-ring';
    rings.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    ringAnchors.forEach((ra, idx) => rings.setColorAt(idx, ra.col));
    if (rings.instanceColor) rings.instanceColor.needsUpdate = true;

    const rDummy = new THREE.Object3D();
    const spinQuat = new THREE.Quaternion();
    const zAxis = new THREE.Vector3(0, 0, 1);
    const updateRings = (t: number) => {
      for (let i = 0; i < ringAnchors.length; i++) {
        const ra = ringAnchors[i];
        rDummy.position.copy(ra.pos);
        spinQuat.setFromAxisAngle(zAxis, t * ra.speed + ra.phase);
        rDummy.quaternion.copy(ra.baseQuat).multiply(spinQuat);
        rDummy.scale.set(ra.scale, ra.scale, ra.scale);
        rDummy.updateMatrix();
        rings.setMatrixAt(i, rDummy.matrix);
      }
      rings.instanceMatrix.needsUpdate = true;
    };
    updateRings(0);
    group.add(rings);
    animatedProps.push({ obj: rings, update: updateRings });
  }
}

function buildFantasyFloatingIslands(sctx: SceneryContext): void {
  const { group, spline, theme, terrain, disposables, animatedProps, rng } = sctx;
  const { isClearOfTrack } = terrain;
  // 3. Floating Geometric Crystal Islands (`animatedProps`, 2 instanced draw calls!)
  const islandRock = paintGeometry(new THREE.ConeGeometry(13.5, 22, 6), '#3c1570');
  islandRock.rotateX(Math.PI);
  islandRock.translate(0, -11, 0);
  const islandCap = paintGeometry(new THREE.CylinderGeometry(13.8, 12.6, 2.2, 6), '#6b21a8');
  islandCap.translate(0, 0.8, 0);
  const islandGeo = mergeGeometries([islandRock, islandCap], true);
  const islandMat = createArcadeFacetMaterial(theme, {
    vertexColors: true,
    emissive: '#1d0840',
    specStrength: 0.4,
    rimStrength: 0.55,
  });

  const crA = paintGeometry(new THREE.OctahedronGeometry(5.2, 0), '#00f5d4');
  crA.scale(0.8, 2.3, 0.8);
  crA.translate(0, 10.5, 0);
  const crB = paintGeometry(new THREE.OctahedronGeometry(3.4, 0), '#ff007f');
  crB.scale(0.75, 1.9, 0.75);
  crB.rotateZ(0.28);
  crB.translate(-4.8, 6.2, 1.8);
  const crC = paintGeometry(new THREE.OctahedronGeometry(3.1, 0), '#ffea00');
  crC.scale(0.75, 1.8, 0.75);
  crC.rotateZ(-0.24);
  crC.translate(4.6, 5.8, -2.0);
  const islandCrystalGeo = mergeGeometries([crA, crB, crC], true);
  const islandCrystalMat = createArcadeFacetMaterial(theme, {
    vertexColors: true,
    emissive: '#28104a',
    specStrength: 0.92,
    shininess: 68,
    rimStrength: 0.7,
  });
  islandCrystalMat.uniforms.uColor.value.setRGB(1.6, 1.6, 1.6);
  disposables.push(islandGeo, islandMat, islandCrystalGeo, islandCrystalMat);

  const islands: Array<{ x: number; baseY: number; z: number; sc: number; phase: number }> = [];
  for (let k = 0; k < 12; k++) {
    const smp = spline.sampleAtS((k / 12) * spline.totalLength + 40);
    const side = k % 2 === 0 ? 1 : -1;
    const sc = 0.75 + rng() * 0.85;
    const rad = 14.5 * sc + 3.0;
    const dist = smp.halfWidth + spline.def.wallOffset + rad + 18 + rng() * 44;
    const px = smp.pos.x + smp.flatRight.x * side * dist;
    const pz = smp.pos.z + smp.flatRight.z * side * dist;
    if (!isClearOfTrack(px, pz, rad)) continue;
    islands.push({
      x: px,
      baseY: smp.pos.y + 18 + rng() * 20,
      z: pz,
      sc,
      phase: k * 0.92,
    });
    terrain.addExclusionZone(px, pz, rad);
  }
  if (islands.length > 0) {
    const islInst = new THREE.InstancedMesh(islandGeo, islandMat, islands.length);
    const crInst = new THREE.InstancedMesh(islandCrystalGeo, islandCrystalMat, islands.length);
    islInst.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    crInst.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    const iDummy = new THREE.Object3D();
    const updateIslands = (t: number) => {
      for (let i = 0; i < islands.length; i++) {
        const isl = islands[i];
        iDummy.position.set(isl.x, isl.baseY + Math.sin(t * 1.15 + isl.phase) * 3.4, isl.z);
        iDummy.rotation.set(0, t * 0.24 + isl.phase, 0);
        iDummy.scale.set(isl.sc, isl.sc, isl.sc);
        iDummy.updateMatrix();
        islInst.setMatrixAt(i, iDummy.matrix);
        crInst.setMatrixAt(i, iDummy.matrix);
      }
      islInst.instanceMatrix.needsUpdate = true;
      crInst.instanceMatrix.needsUpdate = true;
    };
    updateIslands(0);
    group.add(islInst, crInst);
    animatedProps.push({ obj: islInst, update: updateIslands });
  }
}

function buildThemedScenery(
  group: THREE.Group,
  spline: TrackSpline,
  theme: TrackThemePalette,
  terrain: TerrainField,
  occupiedArchS: number[],
  disposables: Array<{ dispose: () => void }>,
  animatedProps: Array<{ obj: THREE.Object3D; update: (t: number) => void }>,
): void {
  const sc: SceneryContext = {
    group,
    spline,
    theme,
    terrain,
    occupiedArchS,
    disposables,
    animatedProps,
    rng: mulberry32(spline.def.seed * 7919),
    dummy: new THREE.Object3D(),
    colorTmp: new THREE.Color(),
    waterY: theme.waterY ?? -8,
  };

  switch (theme.id) {
    case 'coastal':
      buildCoastalFerrisWheel(sc);
      buildCoastalVillas(sc);
      buildCoastalPalms(sc);
      buildCoastalUmbrellas(sc);
      buildCoastalSailboats(sc);
      break;
    case 'alpine':
      buildAlpineSkiLift(sc);
      buildAlpineChalets(sc);
      buildAlpinePines(sc);
      buildAlpinePeaks(sc);
      break;
    case 'neotokyo': {
      buildNeoTokyoSpire(sc);
      const { holoMatricesA, holoMatricesB } = buildNeoTokyoSkyline(sc);
      buildNeoTokyoHoloBillboards(sc, holoMatricesA, holoMatricesB);
      buildNeoTokyoArches(sc);
      break;
    }
    case 'europe':
      buildEuropeAqueduct(sc);
      buildEuropeVillas(sc);
      buildEuropeCypressTrees(sc);
      buildEuropeRacingFlags(sc);
      break;
    case 'americana':
      buildAmericanaSuspensionBridge(sc);
      buildAmericanaMesas(sc);
      buildAmericanaFloodlights(sc);
      buildAmericanaCacti(sc);
      break;
    case 'outback':
      buildOutbackWindTurbines(sc);
      buildOutbackRockArches(sc);
      buildOutbackMonoliths(sc);
      buildOutbackScrubAndBoulders(sc);
      break;
    case 'frost':
      buildFrostResearchDomes(sc);
      buildFrostCrystalMonoliths(sc);
      buildFrostSpruceTrees(sc);
      buildFrostIcebergs(sc);
      break;
    default:
      buildFantasyCyberPillars(sc);
      buildFantasyEnergyRings(sc);
      buildFantasyFloatingIslands(sc);
      break;
  }
}
