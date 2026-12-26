import * as THREE from 'three';
import { TRACK_THEMES } from '../content/tracks';
import { TrackSpline } from '../sim/spline';
import type { TrackThemeId, TrackThemePalette } from '../sim/types';
import {
  createArcadeFacetMaterial,
  createBuildingWindowMaterial,
  createRoadShaderMaterial,
  createSkyDomeMaterial,
  createWaterShaderMaterial,
} from './shaders';

export interface BuiltTrackScene {
  group: THREE.Group;
  skyMesh: THREE.Mesh;
  skyMaterial: THREE.ShaderMaterial;
  startLightMats: THREE.ShaderMaterial[];
  animatedProps: Array<{ obj: THREE.Object3D; update: (t: number) => void }>;
  dispose: () => void;
}

interface TerrainField {
  cx: number;
  cz: number;
  sampleY: (x: number, z: number) => number;
  isClearOfTrack: (x: number, z: number, pad: number) => boolean;
  isClearOfNonLocalTrack: (
    x: number,
    z: number,
    pad: number,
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
function mergeGeometries(
  geos: THREE.BufferGeometry[],
  disposeInputs = true,
): THREE.BufferGeometry {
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
  const startLightMats = buildStartGantry(group, spline, theme, disposables);

  // 6. Race-Day Atmosphere: Start/Finish Grandstands + Animated Cheering Crowds
  buildGrandstandsAndCrowds(group, spline, theme, terrain, disposables, animatedProps);

  // 7. 150m/100m/50m Braking Distance Marker Boards + Upgraded Corner Chevrons
  buildSignageAndBrakingBoards(group, spline, theme, terrain, disposables);

  // 8. Overhead Trackside Sponsor / Theme Arches
  buildSponsorArches(group, spline, theme, terrain, occupiedArchS, disposables);

  // 9. Theme-Specific Instanced Architectural & Natural Scenery (All 8 Themes)
  buildThemedScenery(group, spline, theme, terrain, occupiedArchS, disposables, animatedProps);

  return {
    group,
    skyMesh,
    skyMaterial,
    startLightMats,
    animatedProps,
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

  for (let i = 0; i < N; i++) {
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

  const addQuad = (
    posArr: number[],
    idxArr: number[],
    p0: THREE.Vector3,
    p1: THREE.Vector3,
    p2: THREE.Vector3,
    p3: THREE.Vector3,
    colArr?: number[],
    color?: THREE.Color,
  ) => {
    const base = posArr.length / 3;
    posArr.push(p0.x, p0.y, p0.z, p1.x, p1.y, p1.z, p2.x, p2.y, p2.z, p3.x, p3.y, p3.z);
    if (colArr && color) {
      for (let k = 0; k < 4; k++) colArr.push(color.r, color.g, color.b);
    }
    idxArr.push(base, base + 1, base + 2, base + 1, base + 3, base + 2);
  };

  const pt = (
    smp: (typeof spline.samples)[number],
    d: number,
    yOff: number,
  ): THREE.Vector3 =>
    new THREE.Vector3(
      smp.pos.x + smp.right.x * d + smp.up.x * yOff,
      smp.pos.y + smp.right.y * d + smp.up.y * yOff,
      smp.pos.z + smp.right.z * d + smp.up.z * yOff,
    );

  const wallH = theme.isNight ? 1.55 : 1.32;
  const wallT = 0.62;
  const plinthH = 0.56;
  const railLoY0 = 0.62;
  const railLoY1 = 0.92;
  const railHiY0 = 1.00;
  const railHiY1 = wallH;
  const railOut = 0.14; // proud sculpted steel guardrail beam

  for (let i = 0; i < N; i++) {
    const s0 = spline.samples[i];
    const s1 = spline.samples[(i + 1) % N];
    const stripe = Math.floor(s0.s / 14) % 2 === 0;
    const vergeColor = stripe ? gA : gB;
    const wallAccent = stripe ? barA : barB;

    const curb0 = s0.halfWidth + 1.8;
    const curb1 = s1.halfWidth + 1.8;
    const wall0 = s0.halfWidth + wallExtra;
    const wall1 = s1.halfWidth + wallExtra;

    // Left & Right verges
    addQuad(
      vPos,
      vIdx,
      pt(s0, -wall0, -0.02),
      pt(s0, -curb0, 0.0),
      pt(s1, -wall1, -0.02),
      pt(s1, -curb1, 0.0),
      vCol,
      vergeColor,
    );
    addQuad(
      vPos,
      vIdx,
      pt(s0, curb0, 0.0),
      pt(s0, wall0, -0.02),
      pt(s1, curb1, 0.0),
      pt(s1, wall1, -0.02),
      vCol,
      vergeColor,
    );

    // LEFT BARRIER: concrete base plinth + twin sculpted steel Armco bands + top rail
    addQuad(
      bPos,
      bIdx,
      pt(s0, -wall0 + 0.1, 0),
      pt(s0, -wall0, plinthH),
      pt(s1, -wall1 + 0.1, 0),
      pt(s1, -wall1, plinthH),
      bCol,
      plinthCol,
    );
    // Lower guardrail steel band (recessed shadow + proud silver band)
    addQuad(
      bPos,
      bIdx,
      pt(s0, -wall0, plinthH),
      pt(s0, -wall0 + railOut, railLoY0),
      pt(s1, -wall1, plinthH),
      pt(s1, -wall1 + railOut, railLoY0),
      bCol,
      steelLo,
    );
    addQuad(
      bPos,
      bIdx,
      pt(s0, -wall0 + railOut, railLoY0),
      pt(s0, -wall0 + railOut, railLoY1),
      pt(s1, -wall1 + railOut, railLoY0),
      pt(s1, -wall1 + railOut, railLoY1),
      bCol,
      stripe ? steelHi : wallAccent,
    );
    // Groove between lower & upper band
    addQuad(
      bPos,
      bIdx,
      pt(s0, -wall0 + railOut, railLoY1),
      pt(s0, -wall0, railHiY0),
      pt(s1, -wall1 + railOut, railLoY1),
      pt(s1, -wall1, railHiY0),
      bCol,
      steelLo,
    );
    // Upper colored Armco band + crisp top cap
    addQuad(
      bPos,
      bIdx,
      pt(s0, -wall0, railHiY0),
      pt(s0, -wall0, railHiY1),
      pt(s1, -wall1, railHiY0),
      pt(s1, -wall1, railHiY1),
      bCol,
      wallAccent,
    );
    addQuad(
      bPos,
      bIdx,
      pt(s0, -wall0 - wallT, wallH),
      pt(s0, -wall0, wallH),
      pt(s1, -wall1 - wallT, wallH),
      pt(s1, -wall1, wallH),
      bCol,
      barA,
    );

    // RIGHT BARRIER: concrete base plinth + twin sculpted steel Armco bands + top rail
    addQuad(
      bPos,
      bIdx,
      pt(s0, wall0, plinthH),
      pt(s0, wall0 - 0.1, 0),
      pt(s1, wall1, plinthH),
      pt(s1, wall1 - 0.1, 0),
      bCol,
      plinthCol,
    );
    addQuad(
      bPos,
      bIdx,
      pt(s0, wall0 - railOut, railLoY0),
      pt(s0, wall0, plinthH),
      pt(s1, wall1 - railOut, railLoY0),
      pt(s1, wall1, plinthH),
      bCol,
      steelLo,
    );
    addQuad(
      bPos,
      bIdx,
      pt(s0, wall0 - railOut, railLoY1),
      pt(s0, wall0 - railOut, railLoY0),
      pt(s1, wall1 - railOut, railLoY1),
      pt(s1, wall1 - railOut, railLoY0),
      bCol,
      stripe ? steelHi : wallAccent,
    );
    addQuad(
      bPos,
      bIdx,
      pt(s0, wall0, railHiY0),
      pt(s0, wall0 - railOut, railLoY1),
      pt(s1, wall1, railHiY0),
      pt(s1, wall1 - railOut, railLoY1),
      bCol,
      steelLo,
    );
    addQuad(
      bPos,
      bIdx,
      pt(s0, wall0, railHiY1),
      pt(s0, wall0, railHiY0),
      pt(s1, wall1, railHiY1),
      pt(s1, wall1, railHiY0),
      bCol,
      wallAccent,
    );
    addQuad(
      bPos,
      bIdx,
      pt(s0, wall0, wallH),
      pt(s0, wall0 + wallT, wallH),
      pt(s1, wall1, wallH),
      pt(s1, wall1 + wallT, wallH),
      bCol,
      barA,
    );

    // Glowing Ridge-Racer-style neon barrier light strips on night / fantasy tracks
    if (theme.isNight) {
      const stripY0 = wallH - 0.24;
      const stripY1 = wallH - 0.04;
      addQuad(
        nLeftPos,
        nLeftIdx,
        pt(s0, -wall0 + 0.05, stripY0),
        pt(s0, -wall0 + 0.05, stripY1),
        pt(s1, -wall1 + 0.05, stripY0),
        pt(s1, -wall1 + 0.05, stripY1),
      );
      addQuad(
        nRightPos,
        nRightIdx,
        pt(s0, wall0 - 0.05, stripY1),
        pt(s0, wall0 - 0.05, stripY0),
        pt(s1, wall1 - 0.05, stripY1),
        pt(s1, wall1 - 0.05, stripY0),
      );
    }

    // Bridge deck apron / skirt hanging below elevated track sections
    const apronDrop = -2.2;
    addQuad(
      uPos,
      uIdx,
      pt(s0, -wall0 - wallT, wallH),
      pt(s0, -wall0 - wallT, apronDrop),
      pt(s1, -wall1 - wallT, wallH),
      pt(s1, -wall1 - wallT, apronDrop),
    );
    addQuad(
      uPos,
      uIdx,
      pt(s0, wall0 + wallT, apronDrop),
      pt(s0, wall0 + wallT, wallH),
      pt(s1, wall1 + wallT, apronDrop),
      pt(s1, wall1 + wallT, wallH),
    );
    addQuad(
      uPos,
      uIdx,
      pt(s0, wall0 + wallT, apronDrop),
      pt(s0, -wall0 - wallT, apronDrop),
      pt(s1, wall1 + wallT, apronDrop),
      pt(s1, -wall1 - wallT, apronDrop),
    );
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
    const wOff = smp.halfWidth + wallExtra + wallT * 0.52;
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

  // Night / Fantasy glowing neon barrier ribbons (triggers silky Kawase bloom on banked curves!)
  if (theme.isNight && nLeftPos.length > 0) {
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
    if (s.pos.x < minTx) minTx = s.pos.x;
    if (s.pos.x > maxTx) maxTx = s.pos.x;
    if (s.pos.z < minTz) minTz = s.pos.z;
    if (s.pos.z > maxTz) maxTz = s.pos.z;
  }
  cx /= spline.sampleCount;
  cz /= spline.sampleCount;

  const sampleStride = Math.max(1, Math.round(7.5 / spline.sampleStep));
  const cCount = Math.ceil(spline.sampleCount / sampleStride);
  const sx = new Float32Array(cCount);
  const sz = new Float32Array(cCount);
  const sS = new Float32Array(cCount);
  const sSpan = new Float32Array(cCount);
  const sLowY = new Float32Array(cCount);

  let ci = 0;
  for (let i = 0; i < spline.sampleCount && ci < cCount; i += sampleStride) {
    const smp = spline.samples[i];
    const halfSpan = smp.halfWidth + spline.def.wallOffset + 1.6;
    const bankDrop = Math.abs(smp.right.y) * halfSpan;
    sx[ci] = smp.pos.x;
    sz[ci] = smp.pos.z;
    sS[ci] = smp.s;
    sSpan[ci] = halfSpan;
    sLowY[ci] = smp.pos.y - bankDrop;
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
  const HALF_SIZE = 1550;
  const warpCoord = (u: number): number => (0.52 * u + 0.48 * u * u * u) * HALF_SIZE;
  const invWarpCoord = (worldOff: number): number => {
    const target = clamp(worldOff / HALF_SIZE, -1, 1);
    let u = target;
    for (let it = 0; it < 5; it++) {
      const f = 0.52 * u + 0.48 * u * u * u - target;
      const df = 0.52 + 1.44 * u * u;
      u -= f / df;
    }
    return clamp(u, -1, 1);
  };

  const groundGeo = new THREE.PlaneGeometry(2, 2, SEG, SEG);
  groundGeo.rotateX(-Math.PI / 2);
  const posAttr = groundGeo.attributes.position;
  const heights = new Float32Array(GRID * GRID);
  const vColors = new Float32Array(posAttr.count * 3);

  const hasWater = theme.waterColor !== undefined && theme.waterY !== undefined;
  const waterY = theme.waterY ?? -6.5;

  // Theme vertex color palettes
  const cTmp = new THREE.Color();
  const cTmp2 = new THREE.Color();

  // Compute sculpted terrain height & crisp faceted vertex colors
  for (let iz = 0; iz < GRID; iz++) {
    for (let ix = 0; ix < GRID; ix++) {
      const idx = iz * GRID + ix;
      const u = posAttr.getX(idx); // [-1, 1]
      const v = posAttr.getZ(idx); // [-1, 1]
      const lx = warpCoord(u);
      const lz = warpCoord(v);
      const gx = cx + lx;
      const gz = cz + lz;

      // Measure horizontal distance & strict vertical ceiling envelope against EVERY road segment
      let minEdgeDist = Infinity;
      let minEnvelopeY = Infinity;
      let hugSum = 0;
      let hugWeight = 0;

      // Local cell half-diagonal safety margin (guarantees zero triangle-edge road pokethrough!)
      const du = 2 / SEG;
      const dxCell = Math.abs(warpCoord(Math.min(1, u + du)) - lx);
      const dzCell = Math.abs(warpCoord(Math.min(1, v + du)) - lz);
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

      let rawY = -4.0;

      if (theme.id === 'coastal') {
        // Seaward bay vs lush terraced Mediterranean headland cliffs hugging elevated roads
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
        rawY = seaBed + (Math.max(waterY + 1.8, cliffHug) - seaBed) * landFactor + outerHill;
      } else if (theme.id === 'alpine') {
        // Lush alpine valleys & dramatic terraced granite mountain slopes hugging 60-95m climbs
        const localSlope = hugY + (ridge - 0.36) * clamp(distFromTrack * 0.52, 0, 74);
        const outerRange = smoothstep(380, 1250, distFromCenter) * (75 + ridge * 170);
        const valleyDip = Math.min(0, swell) * smoothstep(20, 140, distFromTrack) * 18;
        rawY = localSlope + outerRange + valleyDip;
      } else if (theme.id === 'neotokyo') {
        // Open shimmering Tokyo Bay beneath expressways + stepped waterfront islands + distant bay mountains
        const harborLand = smoothstep(32, 85, distFromTrack) * smoothstep(-0.25, 0.45, Math.sin(gx * 0.0055 + ph1) + Math.cos(gz * 0.0055 + ph2));
        const waterfrontY = waterY + 3.8 + Math.floor(ridge * 3) * 3.5;
        const bayFloor = waterY - 7.5 + swell * 1.8;
        const distantHills = smoothstep(680, 1400, distFromCenter) * (42 + ridge * 95);
        rawY = bayFloor + (waterfrontY - bayFloor) * harborLand + distantHills;
      } else if (theme.id === 'europe') {
        // Rolling sunlit Tuscan & Riviera hills hugging elevated sweepers + harbor cove
        const coveSigned =
          ((gx - cx) * coastDirX + (gz - cz) * coastDirZ) / 380 +
          Math.sin(gx * 0.0046 + ph2) * 0.48 +
          Math.cos(gz * 0.0041 + ph1) * 0.42;
        const climbBoost = smoothstep(waterY + 10, waterY + 26, hugY) * 1.1;
        const landFactor = smoothstep(-0.52, 0.36, coveSigned + climbBoost);
        const rollingHills = hugY + (ridge - 0.32) * clamp(distFromTrack * 0.42, 0, 56);
        const outerHills = smoothstep(480, 1300, distFromCenter) * (48 + ridge * 110) * landFactor;
        const bayBed = waterY - 8.0 + swell * 2.0;
        rawY = bayBed + (Math.max(waterY + 2.2, rollingHills) - bayBed) * landFactor + outerHills;
      } else if (theme.id === 'americana') {
        // Sculpted stepped red-rock sandstone canyons & flat-top mesas hugging the circuit
        const baseSlope = hugY + (ridge - 0.35) * clamp(distFromTrack * 0.46, 0, 68);
        const outerButtes = smoothstep(420, 1280, distFromCenter) * (58 + ridge * 135);
        const combined = baseSlope + outerButtes;
        // Subtle terraced sandstone strata quantization on elevated cliffs (> 10m)
        if (combined > 10) {
          const stepH = 14;
          const layer = Math.floor(combined / stepH);
          const frac = (combined - layer * stepH) / stepH;
          rawY = (layer + smoothstep(0.18, 0.82, frac)) * stepH;
        } else {
          rawY = combined;
        }
      } else if (theme.id === 'outback') {
        // Sweeping undulating desert sand dunes + warm ochre canyon ridges
        const duneWave = Math.sin(gx * 0.0115 + gz * 0.0062 + ph1) * 14 + Math.cos(gx * 0.0065 - gz * 0.0105 + ph2) * 10;
        const localSand = hugY + duneWave * smoothstep(14, 95, distFromTrack);
        const outerMesas = smoothstep(450, 1300, distFromCenter) * (48 + ridge * 115);
        rawY = localSand + outerMesas;
      } else if (theme.id === 'frost') {
        // Deep dark Arctic fjord channel flanked by steep snow-clad fjord cliffs
        const fjordChannel =
          Math.abs(
            ((gx - cx) * coastDirX + (gz - cz) * coastDirZ) / 260 +
              Math.sin(gx * 0.0045 + ph1) * 0.55,
          );
        const climbBoost = smoothstep(waterY + 12, waterY + 28, hugY) * 0.85;
        const landFactor = smoothstep(0.38, 0.88, fjordChannel + climbBoost);
        const fjordSlope = hugY + (ridge - 0.30) * clamp(distFromTrack * 0.54, 0, 72);
        const outerAlps = smoothstep(440, 1260, distFromCenter) * (72 + ridge * 145) * landFactor;
        const fjordBed = waterY - 10.5 + swell * 2.0;
        rawY = fjordBed + (Math.max(waterY + 2.5, fjordSlope) - fjordBed) * landFactor + outerAlps;
      } else {
        // FANTASY: Elevated cyber skyways over dark shimmering sea, flanked by terraced volcanic crystal canyons
        const canyonFlank = smoothstep(36, 120, distFromTrack);
        const seaFloor = waterY - 8.0 + swell * 2.5;
        const synthRidges =
          (waterY + 14 + ridge * 78) * canyonFlank +
          smoothstep(520, 1320, distFromCenter) * (64 + ridge * 135);
        rawY = Math.max(seaFloor, seaFloor + synthRidges * smoothstep(0.24, 0.68, ridge + distFromCenter / 1200));
      }

      // FINAL MATHEMATICAL CLEARANCE CLAMP: strictly below every road surface, bank edge & overpass!
      const gy = Math.min(rawY, minEnvelopeY);
      heights[idx] = gy;
      posAttr.setXYZ(idx, lx, gy, lz);

      // Assign vibrant Virtua Racing / Horizon Chase vertex color bands
      if (theme.id === 'coastal') {
        if (gy < waterY - 0.4) {
          cTmp.set('#0a5f8c');
        } else if (gy < waterY + 4.8) {
          cTmp.set('#f2d085'); // sunlit golden sand beach
        } else if (gy < 26) {
          cTmp.set('#38c258').lerp(cTmp2.set('#289c46'), clamp(ridge, 0, 1));
        } else if (gy < 54) {
          cTmp.set('#4eb858').lerp(cTmp2.set('#c4beab'), smoothstep(26, 54, gy));
        } else {
          cTmp.set('#d5d0be'); // bright sunlit Mediterranean limestone peak
        }
      } else if (theme.id === 'alpine') {
        if (gy < 28) {
          cTmp.set('#46b256').lerp(cTmp2.set('#2f8c44'), clamp(ridge, 0, 1));
        } else if (gy < 62) {
          cTmp.set('#4c9a55').lerp(cTmp2.set('#73849c'), smoothstep(28, 56, gy));
        } else if (gy < 92) {
          cTmp.set('#73849c').lerp(cTmp2.set('#eef6ff'), smoothstep(64, 90, gy));
        } else {
          cTmp.set('#f4f9ff'); // crisp alpine snow cap
        }
      } else if (theme.id === 'neotokyo') {
        if (gy < waterY + 0.2) {
          cTmp.set('#09132e');
        } else if (gy < 12) {
          cTmp.set('#1e2542').lerp(cTmp2.set('#2b345c'), clamp(ridge, 0, 1));
        } else {
          cTmp.set('#22214a').lerp(cTmp2.set('#38286b'), smoothstep(12, 80, gy));
        }
      } else if (theme.id === 'europe') {
        if (gy < waterY - 0.3) {
          cTmp.set('#124e78');
        } else if (gy < waterY + 4.2) {
          cTmp.set('#e8c78b');
        } else if (gy < 34) {
          cTmp.set('#6aa646').lerp(cTmp2.set('#cfa455'), smoothstep(0.35, 0.72, ridge));
        } else {
          cTmp.set('#a59b78').lerp(cTmp2.set('#ddd0b4'), smoothstep(34, 88, gy));
        }
      } else if (theme.id === 'americana') {
        const strata = Math.sin(gy * 0.24) * 0.5 + 0.5;
        cTmp.set('#bd4f28').lerp(cTmp2.set('#e68d4c'), strata);
        if (gy > 48) cTmp.lerp(cTmp2.set('#f0b67f'), smoothstep(48, 120, gy) * 0.55);
      } else if (theme.id === 'outback') {
        cTmp.set('#d97834').lerp(cTmp2.set('#f2b457'), clamp(ridge, 0, 1));
        if (gy > 32) cTmp.lerp(cTmp2.set('#b03e1e'), smoothstep(32, 95, gy) * 0.72);
      } else if (theme.id === 'frost') {
        if (gy < waterY - 0.5) {
          cTmp.set('#092038');
        } else if (gy < waterY + 3.5) {
          cTmp.set('#74aacf');
        } else if (gy < 45) {
          cTmp.set('#d2e6f7').lerp(cTmp2.set('#f2f8ff'), clamp(ridge, 0, 1));
        } else {
          cTmp.set('#a0c7e6').lerp(cTmp2.set('#eef7ff'), smoothstep(45, 110, gy));
        }
      } else {
        // fantasy
        if (gy < waterY + 0.5) {
          cTmp.set('#140836');
        } else if (gy < 28) {
          cTmp.set('#281459').lerp(cTmp2.set('#4c1d85'), clamp(ridge, 0, 1));
        } else {
          cTmp.set('#5a189a').lerp(cTmp2.set('#9d2ea8'), smoothstep(28, 115, gy));
        }
      }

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
    const u = invWarpCoord(x - cx);
    const v = invWarpCoord(z - cz);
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

  // Upgraded sleek T-headed concrete bridge viaduct piers anchored cleanly below banked decks
  const pierCol = new THREE.BoxGeometry(2.3, 1.0, 2.3);
  const pierCap = new THREE.BoxGeometry(3.8, 0.12, 2.7);
  pierCap.translate(0, 0.44, 0);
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
  for (let i = 0; i < N; i += pillarStep) {
    const smp = spline.samples[i];
    const prevSmp = spline.samples[(i - 2 + N) % N];
    const nextSmp = spline.samples[(i + 2) % N];
    for (const side of [-1, 1]) {
      const off = side * (smp.halfWidth * 0.78);
      const px = smp.pos.x + smp.right.x * off;
      const pz = smp.pos.z + smp.right.z * off;
      const deckYCurr = smp.pos.y + smp.right.y * off;
      const deckYPrev = prevSmp.pos.y + prevSmp.right.y * off;
      const deckYNext = nextSmp.pos.y + nextSmp.right.y * off;
      const minDeckY = Math.min(deckYCurr, deckYPrev, deckYNext);
      const localGround = sampleY(px, pz);
      if (minDeckY - localGround < 4.5 && minDeckY < 5.0) continue;
      const topY = minDeckY - 2.35; // strictly recessed inside the -2.2m bridge skirt apron
      const floorY = Math.min(localGround, hasWater ? waterY : localGround) - 3.0;
      const h = topY - floorY;
      if (h < 2.2) continue;
      dummy.position.set(px, floorY + h * 0.5, pz);
      dummy.rotation.set(0, Math.atan2(smp.tangent.x, smp.tangent.z), 0);
      dummy.scale.set(1, h, 1);
      dummy.updateMatrix();
      pillarMatrices.push(dummy.matrix.clone());
    }
  }
  if (pillarMatrices.length > 0) {
    const inst = new THREE.InstancedMesh(pierGeo, pierMat, pillarMatrices.length);
    pillarMatrices.forEach((m, idx) => inst.setMatrixAt(idx, m));
    inst.instanceMatrix.needsUpdate = true;
    group.add(inst);
    disposables.push(pierGeo, pierMat);
  } else {
    pierGeo.dispose();
    pierMat.dispose();
  }

  // Exclusion zones (e.g., placed Start/Finish grandstands) so trees & props never clip structures
  const exclusions: Array<{ x: number; z: number; r: number }> = [];
  const addExclusionZone = (x: number, z: number, r: number): void => {
    exclusions.push({ x, z, r });
  };

  // Clearance helper functions using compact arrays
  const isClearOfTrack = (x: number, z: number, pad: number): boolean => {
    for (let j = 0; j < exclusions.length; j++) {
      const e = exclusions[j];
      const dx = x - e.x;
      const dz = z - e.z;
      const clear = e.r + pad;
      if (dx * dx + dz * dz < clear * clear) return false;
    }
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

  const minTrackDist = (x: number, z: number): number => {
    let best = Infinity;
    for (let k = 0; k < actualCount; k++) {
      const d = Math.hypot(x - sx[k], z - sz[k]) - sSpan[k];
      if (d < best) best = d;
    }
    return best;
  };

  return { cx, cz, sampleY, isClearOfTrack, isClearOfNonLocalTrack, minTrackDist, addExclusionZone };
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
    { count: 24, radMin: 980, radVar: 180, hMin: 120, hVar: 125, rBase: 145, colorBot: pal.base, colorTop: pal.peak },
    { count: 20, radMin: 1320, radVar: 210, hMin: 195, hVar: 175, rBase: 215, colorBot: pal.outer, colorTop: pal.peak },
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

  const span = s0.width + spline.def.wallOffset * 2 + 2.5;
  const towerH = 11.4;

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

  // Twin sculpted gantry side towers (merged into 1 draw call!)
  const towerParts: THREE.BufferGeometry[] = [];
  for (const side of [-1, 1]) {
    const mainCol = new THREE.BoxGeometry(1.65, towerH + 1.8, 2.2);
    mainCol.translate(side * span * 0.5, towerH * 0.5 - 0.9, 0);
    const footing = new THREE.BoxGeometry(2.5, 2.0, 3.0);
    footing.translate(side * span * 0.5, 0.2, 0);
    const cap = new THREE.BoxGeometry(2.2, 0.7, 2.6);
    cap.translate(side * span * 0.5, towerH + 0.25, 0);
    towerParts.push(mainCol, footing, cap);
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
        const isWhite = ((x / 32 + Math.floor((y - 14) / 32)) % 2) === 0;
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
  const beam = new THREE.Mesh(beamGeo, [accentMat, accentMat, accentMat, accentMat, bannerMat, bannerMat]);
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
      const setback = 5.0;
      const centerDist = smp.halfWidth + spline.def.wallOffset + setback + standDepth * 0.5;
      const gcx = smp.pos.x + smp.flatRight.x * side * centerDist;
      const gcz = smp.pos.z + smp.flatRight.z * side * centerDist;
      const inX = -smp.flatRight.x * side;
      const inZ = -smp.flatRight.z * side;
      const alongX = smp.tangent.x;
      const alongZ = smp.tangent.z;
      const alongLen = Math.hypot(alongX, alongZ) || 1;
      const ax = alongX / alongLen;
      const az = alongZ / alongLen;

      // Verify all 9 footprint points are strictly clear of EVERY track segment & other placed stands
      let clear = true;
      for (const lx of [-standLen * 0.5, 0, standLen * 0.5]) {
        for (const lz of [-standDepth * 0.5, 0, standDepth * 0.5]) {
          const px = gcx + ax * lx + inX * lz;
          const pz = gcz + az * lx + inZ * lz;
          if (!terrain.isClearOfTrack(px, pz, 2.2)) {
            clear = false;
            break;
          }
        }
        if (!clear) break;
      }
      if (!clear) continue;

      // Prevent overlapping another already-placed grandstand
      for (const prev of placed) {
        if (Math.hypot(gcx - prev.cx, gcz - prev.cz) < standLen * 0.92) {
          clear = false;
          break;
        }
      }
      if (!clear) continue;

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
      // Register 3 overlapping circles covering the 34m x 13.5m grandstand footprint + roof awning
      terrain.addExclusionZone(gcx, gcz, 10.5);
      terrain.addExclusionZone(gcx - ax * 11, gcz - az * 11, 9.5);
      terrain.addExclusionZone(gcx + ax * 11, gcz + az * 11, 9.5);
      if (placed.length >= 4) break;
    }
    if (placed.length >= 4) break;
  }

  if (placed.length === 0) return;

  // Build reusable Grandstand Concrete Structure + Tiered Bleachers (local +Z faces toward track!)
  const baseParts: THREE.BufferGeometry[] = [];
  // Deep anchored concrete foundation plinth so grandstands sit solidly on slopes & harbor walls
  const plinth = paintGeometry(new THREE.BoxGeometry(standLen, 16, standDepth), theme.isNight ? '#242b45' : '#9ca8ba');
  plinth.translate(0, -8, 0);
  baseParts.push(plinth);

  // 4 rising concrete bleacher tiers
  const tierCount = 4;
  for (let t = 0; t < tierCount; t++) {
    const tierY = 1.0 + t * 1.45;
    const tierZ = 4.6 - t * 2.55;
    const step = paintGeometry(
      new THREE.BoxGeometry(standLen - 0.8, 1.5, 2.7),
      t % 2 === 0 ? (theme.isNight ? '#353f66' : '#dce3ee') : (theme.isNight ? '#2b3354' : '#c6d0df'),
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
  const fascia = paintGeometry(
    new THREE.BoxGeometry(standLen + 1.4, 1.15, 0.45),
    awningColorB,
  );
  fascia.translate(0, 10.1, standDepth * 0.5 + 1.6);
  roofParts.push(fascia);

  const standRoofGeo = mergeGeometries(roofParts, true);
  const standRoofMat = createArcadeFacetMaterial(theme, {
    vertexColors: true,
    emissive: theme.isNight ? '#1a2448' : '#000000',
    specStrength: 0.34,
    rimStrength: 0.2,
  });

  const baseInst = new THREE.InstancedMesh(standBaseGeo, standBaseMat, placed.length);
  const roofInst = new THREE.InstancedMesh(standRoofGeo, standRoofMat, placed.length);
  const dummy = new THREE.Object3D();
  placed.forEach((st, idx) => {
    dummy.position.set(st.cx, st.cy, st.cz);
    dummy.rotation.set(0, st.yaw, 0);
    dummy.scale.set(1, 1, 1);
    dummy.updateMatrix();
    baseInst.setMatrixAt(idx, dummy.matrix);
    roofInst.setMatrixAt(idx, dummy.matrix);
  });
  baseInst.instanceMatrix.needsUpdate = true;
  roofInst.instanceMatrix.needsUpdate = true;
  group.add(baseInst, roofInst);
  disposables.push(standBaseGeo, standBaseMat, standRoofGeo, standRoofMat);

  // Populate bleachers with 1 single InstancedMesh of colorful animated cheering spectators!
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
        // Rotate local (jx, localY, jz) by st.yaw around Y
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

  if (specData.length > 0) {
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
  const N = spline.sampleCount;
  const dummy = new THREE.Object3D();
  const postMatrices: THREE.Matrix4[] = [];

  const pushTwinPosts = (
    cx: number,
    cy: number,
    cz: number,
    yaw: number,
    halfSep: number,
    postH: number,
  ) => {
    const cosY = Math.cos(yaw);
    const sinY = Math.sin(yaw);
    for (const s of [-1, 1]) {
      const px = cx + s * halfSep * cosY;
      const pz = cz - s * halfSep * sinY;
      dummy.position.set(px, cy - postH * 0.5, pz);
      dummy.rotation.set(0, yaw, 0);
      dummy.scale.set(1, postH, 1);
      dummy.updateMatrix();
      postMatrices.push(dummy.matrix.clone());
    }
  };

  // --- A. 150m / 100m / 50m Braking Distance Marker Boards ---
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

  const brakeDistances = [150, 100, 50] as const;
  const brakeMatsByDist: Record<number, THREE.Matrix4[]> = { 150: [], 100: [], 50: [] };

  for (const entry of cornerEntries) {
    for (const distM of brakeDistances) {
      const sBoard = spline.wrapS(entry.sEntry - distM);
      // Skip right around the Start/Finish Gantry
      if (Math.abs(spline.deltaS(0, sBoard)) < 18) continue;
      const smp = spline.sampleAtS(sBoard);
      // Skip if the marker itself falls inside a prior sharp corner
      if (Math.abs(smp.curvature) > 0.017) continue;

      const outside = entry.turnSign; // +1 = right outside of left turn, -1 = left outside of right turn
      const offset = outside * (smp.halfWidth + spline.def.wallOffset + 1.35);
      const bx = smp.pos.x + smp.right.x * offset;
      const by = smp.pos.y + smp.right.y * offset + smp.up.y * 2.55;
      const bz = smp.pos.z + smp.right.z * offset;
      if (!terrain.isClearOfNonLocalTrack(bx, bz, 1.5, sBoard, 30)) continue;

      const yaw = Math.atan2(-smp.tangent.x, -smp.tangent.z);
      dummy.position.set(bx, by, bz);
      dummy.rotation.set(0, yaw, 0);
      dummy.scale.set(1, 1, 1); // NEVER flip X on numeric distance boards!
      dummy.updateMatrix();
      brakeMatsByDist[distM].push(dummy.matrix.clone());
      pushTwinPosts(bx, by - 0.78, bz, yaw, 0.85, 2.75);
    }
  }

  const brakeGeo = new THREE.PlaneGeometry(2.55, 1.65);
  let hasAnyBrakeBoards = false;
  for (let dIdx = 0; dIdx < brakeDistances.length; dIdx++) {
    const distM = brakeDistances[dIdx];
    const mats = brakeMatsByDist[distM];
    if (mats.length === 0) continue;
    hasAnyBrakeBoards = true;
    const barCount = 3 - dIdx; // 3 bars for 150m, 2 for 100m, 1 for 50m

    const tex = createCanvasTexture(256, 160, (ctx, w, h) => {
      ctx.fillStyle = theme.isNight ? '#0e1635' : '#f8fafc';
      ctx.fillRect(0, 0, w, h);

      // High-contrast racing border
      ctx.strokeStyle = theme.isNight ? '#00f5ff' : '#111827';
      ctx.lineWidth = 10;
      ctx.strokeRect(5, 5, w - 10, h - 10);

      // Classic FIA / arcade red-orange braking distance bars along top
      ctx.fillStyle = theme.isNight ? '#ff2a85' : '#e62429';
      const barW = 46;
      const gap = 14;
      const totalW = barCount * barW + (barCount - 1) * gap;
      const startX = (w - totalW) * 0.5;
      for (let b = 0; b < barCount; b++) {
        ctx.fillRect(startX + b * (barW + gap), 16, barW, 20);
      }

      // Ultra-legible bold distance numeral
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

  // --- B. Upgraded Bold `>>>` Corner Chevron Warning Boards ---
  const chevTex = createCanvasTexture(256, 128, (ctx, w, h) => {
    ctx.fillStyle = theme.isNight ? '#0c1330' : '#ffd000';
    ctx.fillRect(0, 0, w, h);

    // Crisp outer frame
    ctx.strokeStyle = theme.isNight ? '#00f5ff' : '#11141c';
    ctx.lineWidth = 8;
    ctx.strokeRect(4, 4, w - 8, h - 8);

    // Three bold high-contrast `>>>` chevrons pointing toward +X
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
  const chevGeo = new THREE.PlaneGeometry(3.6, 1.9);

  // Use crisp sharp-turn threshold 0.016 (gracefully lowering to 0.0115 on fast-sweeper tracks with zero >0.016 turns)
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
    const outside = Math.sign(smp.curvature);
    const offset = outside * (smp.halfWidth + spline.def.wallOffset + 1.15);
    const cx = smp.pos.x + smp.right.x * offset;
    const cy = smp.pos.y + smp.right.y * offset + smp.up.y * 2.5;
    const cz = smp.pos.z + smp.right.z * offset;
    const yaw = Math.atan2(-smp.tangent.x, -smp.tangent.z);

    dummy.position.set(cx, cy, cz);
    dummy.rotation.set(0, yaw, 0);
    // Flip chevron horizontally so `>>>` points INTO the turn (left turn -> <<<, right turn -> >>>)
    dummy.scale.set(outside > 0 ? -1 : 1, 1, 1);
    dummy.updateMatrix();
    chevMatrices.push(dummy.matrix.clone());
    pushTwinPosts(cx, cy - 0.9, cz, yaw, 1.15, 2.7);
  }

  if (chevMatrices.length > 0) {
    const inst = new THREE.InstancedMesh(chevGeo, chevMat, chevMatrices.length);
    chevMatrices.forEach((m, idx) => inst.setMatrixAt(idx, m));
    inst.instanceMatrix.needsUpdate = true;
    group.add(inst);
    disposables.push(chevTex, chevMat, chevGeo);
  } else {
    chevTex.dispose();
    chevMat.dispose();
    chevGeo.dispose();
  }

  // Shared steel mounting posts for all braking boards & chevrons (1 instanced draw call)
  if (postMatrices.length > 0) {
    const postGeo = new THREE.BoxGeometry(0.16, 1.0, 0.16);
    const postMat = createArcadeFacetMaterial(theme, {
      color: theme.isNight ? '#586996' : '#cbd5e1',
      metallic: 0.45,
      specStrength: 0.4,
    });
    const inst = new THREE.InstancedMesh(postGeo, postMat, postMatrices.length);
    postMatrices.forEach((m, idx) => inst.setMatrixAt(idx, m));
    inst.instanceMatrix.needsUpdate = true;
    group.add(inst);
    disposables.push(postGeo, postMat);
  }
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
  const cupBannerByTheme: Record<TrackThemeId, { label: string; bgA: string; bgB: string; accent: string }> = {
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
    const halfSpan = smp.halfWidth + spline.def.wallOffset + 1.4;
    const lx = smp.pos.x - smp.right.x * halfSpan;
    const lz = smp.pos.z - smp.right.z * halfSpan;
    const rx = smp.pos.x + smp.right.x * halfSpan;
    const rz = smp.pos.z + smp.right.z * halfSpan;
    if (
      !terrain.isClearOfNonLocalTrack(lx, lz, 2.5, sCand, 45) ||
      !terrain.isClearOfNonLocalTrack(rx, rz, 2.5, sCand, 45)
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

    // Twin sleek angled steel gantry legs
    for (const side of [-1, 1]) {
      const d = side * halfSpan;
      dummy.position.set(
        smp.pos.x + smp.right.x * d + smp.up.x * (archH * 0.5 - 0.6),
        smp.pos.y + smp.right.y * d + smp.up.y * (archH * 0.5 - 0.6),
        smp.pos.z + smp.right.z * d + smp.up.z * (archH * 0.5 - 0.6),
      );
      dummy.quaternion.copy(q);
      dummy.scale.set(1, 1, 1);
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
    const beamSpan = halfSpan * 2 + 1.6;
    const beamGeo = new THREE.BoxGeometry(beamSpan, 2.35, 1.15);
    const beam = new THREE.Mesh(beamGeo, [frameMat, frameMat, frameMat, frameMat, bannerMat, bannerMat]);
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
    const legGeo = new THREE.BoxGeometry(1.15, archH + 1.4, 1.4);
    const legMat = createArcadeFacetMaterial(theme, {
      color: theme.isNight ? '#3d4c7a' : '#e2e8f0',
      metallic: 0.3,
      specStrength: 0.38,
    });
    const inst = new THREE.InstancedMesh(legGeo, legMat, legMatrices.length);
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
    neonTrimMatrices.forEach((m, i) => inst.setMatrixAt(i, m));
    inst.instanceMatrix.needsUpdate = true;
    group.add(inst);
    disposables.push(trimGeo, trimMat);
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
  const rng = mulberry32(spline.def.seed * 7919);
  const dummy = new THREE.Object3D();
  const colorTmp = new THREE.Color();
  const { cx: trackCx, cz: trackCz, sampleY, isClearOfTrack } = terrain;
  const waterY = theme.waterY ?? -8;

  if (theme.id === 'coastal') {
    // 1. Multi-Frond Curved Palm Trees (4-segment arched trunk + 2-tier 14-frond drooping crown + coconuts!)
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
      { count: 8, yOff: 0.0, midR: 2.4, midY: 1.25, tipR: 5.5, tipY: -1.35, w: 0.78, colBase: '#1ea84a', colTip: '#47e86c' },
      { count: 6, yOff: 0.35, midR: 1.85, midY: 1.75, tipR: 4.1, tipY: 0.25, w: 0.62, colBase: '#27bd54', colTip: '#63f27b' },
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
          topX, topY + tr.yOff, 0,
          topX + ca * tr.midR + rx, topY + tr.yOff + tr.midY, sa * tr.midR + rz,
          topX + ca * tr.midR - rx, topY + tr.yOff + tr.midY, sa * tr.midR - rz,
          topX + ca * (tr.midR * 1.48), topY + tr.yOff + tr.midY * 0.55, sa * (tr.midR * 1.48),
          topX + ca * tr.tipR, topY + tr.yOff + tr.tipY, sa * tr.tipR,
        );
        frondCol.push(
          cBase.r, cBase.g, cBase.b,
          cTip.r, cTip.g, cTip.b,
          cTip.r, cTip.g, cTip.b,
          cBase.r, cBase.g, cBase.b,
          cTip.r, cTip.g, cTip.b,
        );
        frondIdx.push(
          base, base + 1, base + 3,
          base, base + 3, base + 2,
          base + 1, base + 4, base + 3,
          base + 3, base + 4, base + 2,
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
        const dist = smp.halfWidth + spline.def.wallOffset + 5.6 + rng() * 34;
        const px = smp.pos.x + smp.flatRight.x * side * dist;
        const pz = smp.pos.z + smp.flatRight.z * side * dist;
        if (!isClearOfTrack(px, pz, 2.6)) continue;
        const gy = sampleY(px, pz);
        if (gy < waterY + 0.6) continue;
        const sc = 0.82 + rng() * 0.6;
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
    const balcBase = paintGeometry(new THREE.BoxGeometry(12.2, 1.4, 10.2), '#ede2cf');
    balcBase.translate(0, -0.5, 0);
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
        const dist = smp.halfWidth + spline.def.wallOffset + 24 + rng() * 52;
        const px = smp.pos.x + smp.flatRight.x * side * dist;
        const pz = smp.pos.z + smp.flatRight.z * side * dist;
        if (!isClearOfTrack(px, pz, 12)) continue;
        const gy = sampleY(px, pz);
        if (gy < waterY + 2.8) continue;
        dummy.position.set(px, gy - 1.2, pz);
        dummy.rotation.set(0, Math.atan2(smp.tangent.x, smp.tangent.z), 0);
        dummy.scale.set(0.85 + rng() * 0.75, 0.8 + rng() * 1.15, 0.85 + rng() * 0.7);
        dummy.updateMatrix();
        vMats.push(dummy.matrix.clone());
        vCols.push(new THREE.Color(villaPalette[Math.floor(rng() * villaPalette.length)]));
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

    // 3. Striped Beach Umbrellas along Golden Sandy Coves (1 merged draw call!)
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
          [0, 3.55, 0, Math.cos(a0) * r, 2.7, Math.sin(a0) * r, Math.cos(a1) * r, 2.7, Math.sin(a1) * r],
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
      const dist = smp.halfWidth + spline.def.wallOffset + 12 + rng() * 95;
      const px = smp.pos.x + smp.flatRight.x * side * dist;
      const pz = smp.pos.z + smp.flatRight.z * side * dist;
      if (!isClearOfTrack(px, pz, 5)) continue;
      const gy = sampleY(px, pz);
      if (gy < waterY + 0.45 || gy > waterY + 4.9) continue;
      const sc = 0.85 + rng() * 0.45;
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

    // 4. Bobbing Low-Poly Sailboats on the Turquoise Bay (1 animated InstancedMesh!)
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
      if (!isClearOfTrack(px, pz, 24)) continue;
      if (sampleY(px, pz) > waterY - 1.5) continue;
      boats.push({ x: px, z: pz, yaw: rng() * Math.PI * 2, sc: 0.9 + rng() * 0.95, phase: rng() * Math.PI * 2 });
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

    // 5. Upgraded Landmark Rotating Ferris Wheel with Lattice Spokes & Glowing Hub Lights
    const wheelAnchor = spline.sampleAtS(spline.totalLength * 0.14);
    let wheelX = wheelAnchor.pos.x - wheelAnchor.flatRight.x * 84;
    let wheelZ = wheelAnchor.pos.z - wheelAnchor.flatRight.z * 84;
    if (!isClearOfTrack(wheelX, wheelZ, 28)) {
      wheelX = wheelAnchor.pos.x + wheelAnchor.flatRight.x * 96;
      wheelZ = wheelAnchor.pos.z + wheelAnchor.flatRight.z * 96;
    }
    const wheelBaseY = Math.max(sampleY(wheelX, wheelZ) - 1.5, waterY - 1.0);
    const wheelGroup = new THREE.Group();
    wheelGroup.position.set(wheelX, wheelBaseY, wheelZ);
    wheelGroup.rotation.y = Math.atan2(wheelAnchor.tangent.x, wheelAnchor.tangent.z) + Math.PI * 0.5;

    const legParts: THREE.BufferGeometry[] = [];
    for (const s of [-1, 1]) {
      for (const zOff of [-3.2, 3.2]) {
        const leg = new THREE.BoxGeometry(2.0, 46, 2.0);
        leg.rotateZ(s * 0.22);
        leg.translate(s * 9.5, 20, zOff);
        legParts.push(leg);
      }
    }
    const baseDeck = new THREE.BoxGeometry(28, 3.5, 12);
    baseDeck.translate(0, 0.5, 0);
    legParts.push(baseDeck);
    const legsGeo = mergeGeometries(legParts, true);
    const supportMat = createArcadeFacetMaterial(theme, { color: '#f8fafc', specStrength: 0.35 });
    wheelGroup.add(new THREE.Mesh(legsGeo, supportMat));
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
    const wheelFrameMat = createArcadeFacetMaterial(theme, { vertexColors: true, specStrength: 0.4 });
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
      const pod = paintGeometry(new THREE.BoxGeometry(3.6, 3.4, 4.2), podColors[k % podColors.length]);
      pod.translate(Math.cos(ang) * 27, Math.sin(ang) * 27, 0);
      podParts.push(pod);
    }
    const podsGeo = mergeGeometries(podParts, true);
    const podsMat = createArcadeFacetMaterial(theme, { vertexColors: true, specStrength: 0.45 });
    spinner.add(new THREE.Mesh(podsGeo, podsMat));
    disposables.push(podsGeo, podsMat);

    wheelGroup.add(spinner);
    group.add(wheelGroup);
    animatedProps.push({
      obj: spinner,
      update: (t) => {
        spinner.rotation.z = t * 0.22;
      },
    });
  } else if (theme.id === 'alpine') {
    // 1. Multi-Tiered 3-Cone Stacked Low-Poly Pine Trees (with snow-dusted high-altitude tips!)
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
        const dist = smp.halfWidth + spline.def.wallOffset + 5.5 + rng() * 52;
        const px = smp.pos.x + smp.flatRight.x * side * dist;
        const pz = smp.pos.z + smp.flatRight.z * side * dist;
        if (!isClearOfTrack(px, pz, 2.8)) continue;
        const gy = sampleY(px, pz);
        const sc = 0.78 + rng() * 1.05;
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
    const chaletRoofMat = createArcadeFacetMaterial(theme, { vertexColors: true, specStrength: 0.35 });
    disposables.push(chaletGeo, chaletRoofGeo, chaletMat, chaletRoofMat);

    const chaletPalette = ['#a66b3c', '#8c552d', '#c78c54', '#b87b48'];
    const chMats: THREE.Matrix4[] = [];
    const chCols: THREE.Color[] = [];
    const chStep = Math.max(1, Math.round(46 / spline.sampleStep));
    for (let i = 0; i < spline.sampleCount; i += chStep) {
      const smp = spline.samples[i];
      const side = i % 2 === 0 ? 1 : -1;
      const dist = smp.halfWidth + spline.def.wallOffset + 24 + rng() * 38;
      const px = smp.pos.x + smp.flatRight.x * side * dist;
      const pz = smp.pos.z + smp.flatRight.z * side * dist;
      if (!isClearOfTrack(px, pz, 12)) continue;
      const gy = sampleY(px, pz);
      dummy.position.set(px, gy - 1.2, pz);
      dummy.rotation.set(0, Math.atan2(smp.tangent.x, smp.tangent.z), 0);
      dummy.scale.set(0.9 + rng() * 0.55, 0.85 + rng() * 0.45, 0.9 + rng() * 0.55);
      dummy.updateMatrix();
      chMats.push(dummy.matrix.clone());
      chCols.push(new THREE.Color(chaletPalette[Math.floor(rng() * chaletPalette.length)]));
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

    // 3. Snow-Capped Jagged Alpine Mountain Peaks ringing the valley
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

    const peakCount = 18;
    const rocks = new THREE.InstancedMesh(peakGeo, rockMat, peakCount);
    const caps = new THREE.InstancedMesh(capGeo, snowMat, peakCount);
    for (let k = 0; k < peakCount; k++) {
      const ang = (k / peakCount) * Math.PI * 2;
      const rad = 580 + rng() * 260;
      const sc = 0.85 + rng() * 1.15;
      dummy.position.set(trackCx + Math.cos(ang) * rad, -15, trackCz + Math.sin(ang) * rad);
      dummy.rotation.set(0, rng() * Math.PI, 0);
      dummy.scale.set(sc, sc * (0.85 + rng() * 0.65), sc);
      dummy.updateMatrix();
      rocks.setMatrixAt(k, dummy.matrix);
      caps.setMatrixAt(k, dummy.matrix);
    }
    group.add(rocks, caps);

    // 4. Ski-Lift / Cable-Car Pylons & Animated Gliding Alpine Gondolas!
    const liftAnchor = spline.sampleAtS(spline.totalLength * 0.32);
    const liftSide = 1;
    const liftDirX = liftAnchor.tangent.x;
    const liftDirZ = liftAnchor.tangent.z;
    const liftYaw = Math.atan2(liftDirX, liftDirZ);
    const liftBaseX = liftAnchor.pos.x + liftAnchor.flatRight.x * liftSide * 66;
    const liftBaseZ = liftAnchor.pos.z + liftAnchor.flatRight.z * liftSide * 66;

    const pylonPts: Array<{ x: number; y: number; z: number }> = [];
    for (let k = -2; k <= 2; k++) {
      const px = liftBaseX + liftDirX * k * 48;
      const pz = liftBaseZ + liftDirZ * k * 48;
      if (!isClearOfTrack(px, pz, 12)) continue;
      pylonPts.push({ x: px, y: sampleY(px, pz), z: pz });
    }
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
          const phase = ((t * 0.045 * s + g * 0.27) % 1 + 1) % 1;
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
  } else if (theme.id === 'neotokyo') {
    // 1. Dense Towering Neo-Tokyo Skyline with Glowing Lit Office Windows (`createBuildingWindowMaterial`)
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
        const dist = smp.halfWidth + spline.def.wallOffset + 24 + rng() * 92;
        const px = smp.pos.x + smp.flatRight.x * side * dist;
        const pz = smp.pos.z + smp.flatRight.z * side * dist;
        if (!isClearOfTrack(px, pz, 16)) continue;
        const h = 44 + rng() * 155;
        const sx = 0.78 + rng() * 1.15;
        const sz = 0.78 + rng() * 1.15;
        const yaw = Math.atan2(smp.tangent.x, smp.tangent.z);
        dummy.position.set(px, waterY - 4, pz);
        dummy.rotation.set(0, yaw, 0);
        dummy.scale.set(sx, h, sz);
        dummy.updateMatrix();
        bMats.push(dummy.matrix.clone());
        bCols.push(new THREE.Color(bPalette[Math.floor(rng() * bPalette.length)]));

        const roofY = waterY - 4 + h;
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

    // 2. Glowing Holographic Rooftop Billboards (2 crisp neon signage InstancedMeshes!)
    const holoGeo = new THREE.PlaneGeometry(24, 12);
    const makeHoloTex = (title: string, sub: string, border: string, glow: string) =>
      createCanvasTexture(512, 256, (ctx, w, h) => {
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

    const holoConfigs = [
      { mats: holoMatricesA, title: 'NEO-TOKYO', sub: 'TURBO GP 2094', border: '#00f5ff', glow: '#00f5ff' },
      { mats: holoMatricesB, title: '300CC', sub: 'BLUE SKY BAY', border: '#ff2a85', glow: '#ff4da6' },
    ];
    let anyHolo = false;
    for (const hc of holoConfigs) {
      if (hc.mats.length === 0) continue;
      anyHolo = true;
      const tex = makeHoloTex(hc.title, hc.sub, hc.border, hc.glow);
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

    // 3. Sleeker Dynamically Scaled Neon Expressway Arches (skipping Start & Sponsor Arches!)
    const archSpanGeo = new THREE.BoxGeometry(1.0, 0.75, 0.85);
    const archLegGeo = new THREE.BoxGeometry(0.85, 9.8, 0.9);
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

      const basis = new THREE.Matrix4().makeBasis(
        new THREE.Vector3(smp.right.x, smp.right.y, smp.right.z),
        new THREE.Vector3(smp.up.x, smp.up.y, smp.up.z),
        new THREE.Vector3(-smp.tangent.x, -smp.tangent.y, -smp.tangent.z),
      );
      const q = new THREE.Quaternion().setFromRotationMatrix(basis);
      const spanW = smp.width + spline.def.wallOffset * 2 + 2.2;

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
        const d = side * (smp.halfWidth + spline.def.wallOffset + 0.75);
        dummy.position.set(
          smp.pos.x + smp.right.x * d + smp.up.x * 4.9,
          smp.pos.y + smp.right.y * d + smp.up.y * 4.9,
          smp.pos.z + smp.right.z * d + smp.up.z * 4.9,
        );
        dummy.quaternion.copy(q);
        dummy.scale.set(1, 1, 1);
        dummy.updateMatrix();
        legMatrices.push(dummy.matrix.clone());
      }
    }
    if (archMatrices.length > 0) {
      const spans = new THREE.InstancedMesh(archSpanGeo, archMat, archMatrices.length);
      const legs = new THREE.InstancedMesh(archLegGeo, archMat, legMatrices.length);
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

    // 4. Iconic Tall Red-and-White Tokyo Bay Spire with Observation Decks & Blinking Beacon
    const spireAnchor = spline.sampleAtS(spline.totalLength * 0.22);
    let spX = spireAnchor.pos.x - spireAnchor.flatRight.x * 165;
    let spZ = spireAnchor.pos.z - spireAnchor.flatRight.z * 165;
    if (!isClearOfTrack(spX, spZ, 38)) {
      spX = spireAnchor.pos.x + spireAnchor.flatRight.x * 185;
      spZ = spireAnchor.pos.z + spireAnchor.flatRight.z * 185;
    }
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
    spireMesh.position.set(spX, waterY - 4, spZ);
    group.add(spireMesh);
    disposables.push(spireGeo, spireMat);

    // Pulsing aviation beacon + glowing deck trim bands
    const beaconGeo = new THREE.OctahedronGeometry(3.2, 0);
    const beaconMat = createArcadeFacetMaterial(theme, {
      color: '#ff2a55',
      emissive: '#ff1e42',
      fogScale: 0.4,
    });
    const beaconMesh = new THREE.Mesh(beaconGeo, beaconMat);
    beaconMesh.position.set(spX, waterY - 4 + 247, spZ);
    group.add(beaconMesh);
    disposables.push(beaconGeo, beaconMat);
    animatedProps.push({
      obj: beaconMesh,
      update: (t) => {
        const pulse = 0.8 + Math.max(0, Math.sin(t * 3.8)) * 1.4;
        beaconMat.uniforms.uEmissive.value.setRGB(pulse, pulse * 0.12, pulse * 0.24);
      },
    });
  } else if (theme.id === 'europe') {
    // 1. Slender 3-Tier Layered Tuscan Cypress Trees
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
        const dist = smp.halfWidth + spline.def.wallOffset + 5.4 + rng() * 34;
        const px = smp.pos.x + smp.flatRight.x * side * dist;
        const pz = smp.pos.z + smp.flatRight.z * side * dist;
        if (!isClearOfTrack(px, pz, 2.6)) continue;
        const gy = sampleY(px, pz);
        if (gy < waterY + 0.8) continue;
        const sc = 0.8 + rng() * 0.68;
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
        const dist = smp.halfWidth + spline.def.wallOffset + 24 + rng() * 48;
        const px = smp.pos.x + smp.flatRight.x * side * dist;
        const pz = smp.pos.z + smp.flatRight.z * side * dist;
        if (!isClearOfTrack(px, pz, 12)) continue;
        const gy = sampleY(px, pz);
        if (gy < waterY + 2.5) continue;
        dummy.position.set(px, gy - 1.2, pz);
        dummy.rotation.set(0, Math.atan2(smp.tangent.x, smp.tangent.z), 0);
        dummy.scale.set(0.9 + rng() * 0.7, 0.85 + rng() * 1.1, 0.9 + rng() * 0.7);
        dummy.updateMatrix();
        vMats.push(dummy.matrix.clone());
        vCols.push(new THREE.Color(vPalette[Math.floor(rng() * vPalette.length)]));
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

    // 3. Sculpted True-Arch Stone Roman Aqueduct Colonnade (1 instanced draw call!)
    const aqParts: THREE.BufferGeometry[] = [];
    const pier = paintGeometry(new THREE.BoxGeometry(3.4, 24, 3.8), '#dfd0b4');
    pier.translate(0, 12, 0);
    aqParts.push(pier);
    // Curved Roman arch segments spanning between piers (spacing = 16m along local +Z)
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
      aqParts.push(voussoir);
    }
    const cornice = paintGeometry(new THREE.BoxGeometry(4.0, 2.8, 16.4), '#d4c1a1');
    cornice.translate(0, 23.2, 8.0);
    aqParts.push(cornice);
    const aqGeo = mergeGeometries(aqParts, true);
    const aqMat = createArcadeFacetMaterial(theme, { vertexColors: true, specStrength: 0.16 });

    const aqMats: THREE.Matrix4[] = [];
    const aqAnchor = spline.sampleAtS(spline.totalLength * 0.25);
    const aqDirX = aqAnchor.tangent.x;
    const aqDirZ = aqAnchor.tangent.z;
    const aqYaw = Math.atan2(aqDirX, aqDirZ);
    const aqBaseX = aqAnchor.pos.x + aqAnchor.flatRight.x * 78;
    const aqBaseZ = aqAnchor.pos.z + aqAnchor.flatRight.z * 78;
    for (let k = -6; k <= 6; k++) {
      const px = aqBaseX + aqDirX * k * 16.0;
      const pz = aqBaseZ + aqDirZ * k * 16.0;
      if (!isClearOfTrack(px, pz, 13)) continue;
      const gy = sampleY(px, pz);
      dummy.position.set(px, Math.max(gy - 2, aqAnchor.pos.y - 4), pz);
      dummy.rotation.set(0, aqYaw, 0);
      dummy.scale.set(1, 1, 1);
      dummy.updateMatrix();
      aqMats.push(dummy.matrix.clone());
    }
    if (aqMats.length > 0) {
      const aqInst = new THREE.InstancedMesh(aqGeo, aqMat, aqMats.length);
      aqMats.forEach((m, idx) => aqInst.setMatrixAt(idx, m));
      group.add(aqInst);
      disposables.push(aqGeo, aqMat);
    } else {
      aqGeo.dispose();
      aqMat.dispose();
    }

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
    const flagAnchors: Array<{ x: number; y: number; z: number; baseYaw: number; col: THREE.Color; phase: number }> = [];
    for (let sOff = -95; sOff <= 95; sOff += 18) {
      if (Math.abs(sOff) < 10) continue;
      const smp = spline.sampleAtS(spline.wrapS(sOff));
      for (const side of [-1, 1]) {
        const dist = smp.halfWidth + spline.def.wallOffset + 3.2;
        const px = smp.pos.x + smp.flatRight.x * side * dist;
        const pz = smp.pos.z + smp.flatRight.z * side * dist;
        if (!isClearOfTrack(px, pz, 1.0)) continue;
        flagAnchors.push({
          x: px,
          y: smp.pos.y - 0.4,
          z: pz,
          baseYaw: Math.atan2(smp.tangent.x, smp.tangent.z) + 0.5,
          col: new THREE.Color(flagPalette[flagAnchors.length % flagPalette.length]),
          phase: flagAnchors.length * 0.85,
        });
      }
    }
    if (flagAnchors.length > 0) {
      const poles = new THREE.InstancedMesh(flagPoleGeo, flagPoleMat, flagAnchors.length);
      const flags = new THREE.InstancedMesh(flagClothGeo, flagClothMat, flagAnchors.length);
      flags.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
      flagAnchors.forEach((f, idx) => {
        dummy.position.set(f.x, f.y, f.z);
        dummy.rotation.set(0, 0, 0);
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
          fDummy.position.set(f.x, f.y + 9.9, f.z);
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
  } else if (theme.id === 'americana') {
    // 1. Sculpted 3-Tier Stepped Red-Rock Sandstone Mesas (1 merged draw call!)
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

    const mesaCount = 18;
    const mesas = new THREE.InstancedMesh(mesaGeo, mesaMat, mesaCount);
    for (let k = 0; k < mesaCount; k++) {
      const ang = (k / mesaCount) * Math.PI * 2;
      const rad = 490 + rng() * 260;
      const sc = 0.8 + rng() * 1.15;
      dummy.position.set(trackCx + Math.cos(ang) * rad, -10, trackCz + Math.sin(ang) * rad);
      dummy.rotation.set(0, rng() * Math.PI, 0);
      dummy.scale.set(sc * 1.25, sc * (0.85 + rng() * 0.72), sc);
      dummy.updateMatrix();
      mesas.setMatrixAt(k, dummy.matrix);
    }
    group.add(mesas);

    // 2. Branching Multi-Arm Saguaro Cacti (1 merged draw call!)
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
        const dist = smp.halfWidth + spline.def.wallOffset + 5.4 + rng() * 38;
        const px = smp.pos.x + smp.flatRight.x * side * dist;
        const pz = smp.pos.z + smp.flatRight.z * side * dist;
        if (!isClearOfTrack(px, pz, 2.6)) continue;
        const gy = sampleY(px, pz);
        const sc = 0.78 + rng() * 0.78;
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
      if (!isClearOfTrack(px, pz, 5.0)) continue;
      const gy = sampleY(px, pz);
      dummy.position.set(px, Math.min(gy - 1.0, smp.pos.y - 1.0), pz);
      dummy.rotation.set(0, Math.atan2(-smp.flatRight.x * side, -smp.flatRight.z * side), 0);
      dummy.scale.set(1, 1, 1);
      dummy.updateMatrix();
      towerMats.push(dummy.matrix.clone());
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

    // 4. Upgraded Iconic Red Golden-Gate-Style Suspension Bridge Tower + Sweeping Cables
    const bridgeSmp = spline.sampleAtS(spline.totalLength * 0.48);
    const halfSpan = bridgeSmp.halfWidth + spline.def.wallOffset + 3.2;
    const blx = bridgeSmp.pos.x - bridgeSmp.right.x * halfSpan;
    const blz = bridgeSmp.pos.z - bridgeSmp.right.z * halfSpan;
    const brx = bridgeSmp.pos.x + bridgeSmp.right.x * halfSpan;
    const brz = bridgeSmp.pos.z + bridgeSmp.right.z * halfSpan;

    if (
      terrain.isClearOfNonLocalTrack(blx, blz, 3.0, bridgeSmp.s, 45) &&
      terrain.isClearOfNonLocalTrack(brx, brz, 3.0, bridgeSmp.s, 45)
    ) {
      const bridgeParts: THREE.BufferGeometry[] = [];
      for (const side of [-1, 1]) {
        // Art-Deco stepped twin pylon legs
        const pLower = new THREE.BoxGeometry(3.2, 26, 3.4);
        pLower.translate(side * halfSpan, 10, 0);
        const pUpper = new THREE.BoxGeometry(2.3, 24, 2.6);
        pUpper.translate(side * halfSpan, 34, 0);
        const pCap = new THREE.BoxGeometry(3.0, 2.2, 3.2);
        pCap.translate(side * halfSpan, 46.5, 0);
        bridgeParts.push(pLower, pUpper, pCap);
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
  } else if (theme.id === 'outback') {
    // 1. Sweeping Uluru-Style Red-Ochre Monoliths & Dome Ridges
    const monoBase = paintGeometry(new THREE.CylinderGeometry(36, 56, 36, 8), '#a83a1b');
    monoBase.translate(0, 18, 0);
    const monoDome = paintGeometry(new THREE.SphereGeometry(38, 8, 5, 0, Math.PI * 2, 0, Math.PI * 0.5), '#c94c24');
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
        const dist = smp.halfWidth + spline.def.wallOffset + 66 + rng() * 95;
        const px = smp.pos.x + smp.flatRight.x * side * dist;
        const pz = smp.pos.z + smp.flatRight.z * side * dist;
        if (!isClearOfTrack(px, pz, 42)) continue;
        const gy = sampleY(px, pz);
        const sc = 0.72 + rng() * 1.15;
        dummy.position.set(px, gy - 6, pz);
        dummy.rotation.set(0, rng() * Math.PI * 2, 0);
        dummy.scale.set(sc * 1.45, sc * (0.65 + rng() * 0.55), sc);
        dummy.updateMatrix();
        mMats.push(dummy.matrix.clone());
      }
    }
    if (mMats.length > 0) {
      const monos = new THREE.InstancedMesh(monoGeo, monoMat, mMats.length);
      mMats.forEach((m, idx) => monos.setMatrixAt(idx, m));
      group.add(monos);
    }

    // 2. Sculpted Multi-Segment Curved Natural Red-Sandstone Rock Arches (1 instanced draw call!)
    const archParts: THREE.BufferGeometry[] = [];
    const legL = paintGeometry(new THREE.CylinderGeometry(3.2, 5.4, 20, 6), '#ab3c1e');
    legL.rotateZ(-0.18);
    legL.translate(-10.5, 9.5, 0);
    const legR = paintGeometry(new THREE.CylinderGeometry(3.2, 5.4, 20, 6), '#ab3c1e');
    legR.rotateZ(0.18);
    legR.translate(10.5, 9.5, 0);
    archParts.push(legL, legR);
    for (let s = 0; s < 5; s++) {
      const ang = ((s + 0.5) / 5) * Math.PI;
      const seg = paintGeometry(new THREE.DodecahedronGeometry(4.2, 0), s % 2 === 0 ? '#c94f26' : '#b8421f');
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
      if (!isClearOfTrack(px, pz, 22)) continue;
      const gy = sampleY(px, pz);
      dummy.position.set(px, gy - 2.0, pz);
      dummy.rotation.set(0, Math.atan2(smp.tangent.x, smp.tangent.z), 0);
      dummy.scale.set(1, 1, 1);
      dummy.updateMatrix();
      raMats.push(dummy.matrix.clone());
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

    // 3. Desert Scrub Tufts & Faceted Red Boulders hugging sandy verges (2 lean draw calls!)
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
        const dist = smp.halfWidth + spline.def.wallOffset + 5.4 + rng() * 36;
        const px = smp.pos.x + smp.flatRight.x * side * dist;
        const pz = smp.pos.z + smp.flatRight.z * side * dist;
        if (!isClearOfTrack(px, pz, 2.4)) continue;
        const gy = sampleY(px, pz);
        const sc = 0.7 + rng() * 1.1;
        dummy.position.set(px, gy - 0.3, pz);
        dummy.rotation.set(0, rng() * Math.PI * 2, 0);
        dummy.scale.set(sc, sc, sc);
        dummy.updateMatrix();
        if (rng() < 0.45) {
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

    // 4. Animated Rotating White Desert Wind Turbines (shared & disposed geometries!)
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
      if (!isClearOfTrack(px, pz, 16)) continue;
      const gy = sampleY(px, pz);
      const yaw = Math.atan2(-smp.flatRight.x * side, -smp.flatRight.z * side);
      dummy.position.set(px, gy - 1.5, pz);
      dummy.rotation.set(0, yaw, 0);
      dummy.scale.set(1, 1, 1);
      dummy.updateMatrix();
      mastMats.push(dummy.matrix.clone());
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
  } else if (theme.id === 'frost') {
    // 1. Layered 3-Tier Snow-Covered Arctic Spruce Trees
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
        const dist = smp.halfWidth + spline.def.wallOffset + 5.5 + rng() * 42;
        const px = smp.pos.x + smp.flatRight.x * side * dist;
        const pz = smp.pos.z + smp.flatRight.z * side * dist;
        if (!isClearOfTrack(px, pz, 2.8)) continue;
        const gy = sampleY(px, pz);
        if (gy < waterY + 1.0) continue;
        const sc = 0.8 + rng() * 0.95;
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
      const dist = smp.halfWidth + spline.def.wallOffset + 18 + rng() * 44;
      const px = smp.pos.x + smp.flatRight.x * side * dist;
      const pz = smp.pos.z + smp.flatRight.z * side * dist;
      if (!isClearOfTrack(px, pz, 11)) continue;
      const gy = sampleY(px, pz);
      if (gy < waterY + 0.5) continue;
      const sc = 0.68 + rng() * 1.25;
      dummy.position.set(px, gy - 2.0, pz);
      dummy.rotation.set((rng() - 0.5) * 0.2, rng() * Math.PI * 2, (rng() - 0.5) * 0.2);
      dummy.scale.set(sc, sc * (0.85 + rng() * 0.75), sc);
      dummy.updateMatrix();
      crMats.push(dummy.matrix.clone());
    }
    if (crMats.length > 0) {
      const crystals = new THREE.InstancedMesh(crystalGeo, crystalMat, crMats.length);
      crMats.forEach((m, idx) => crystals.setMatrixAt(idx, m));
      group.add(crystals);
    }

    // 3. Aurora-Lit Arctic Research Domes with Warm Lit Golden Windows
    const habGeo = new THREE.CylinderGeometry(8.8, 9.4, 5.4, 8);
    habGeo.translate(0, 2.7, 0);
    const domeCap = paintGeometry(new THREE.SphereGeometry(9.0, 8, 5, 0, Math.PI * 2, 0, Math.PI * 0.5), '#d9eefc');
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
      const dist = smp.halfWidth + spline.def.wallOffset + 28 + rng() * 38;
      const px = smp.pos.x + smp.flatRight.x * side * dist;
      const pz = smp.pos.z + smp.flatRight.z * side * dist;
      if (!isClearOfTrack(px, pz, 14)) continue;
      const gy = sampleY(px, pz);
      if (gy < waterY + 1.5) continue;
      const sc = 0.85 + rng() * 0.55;
      dummy.position.set(px, gy - 1.2, pz);
      dummy.rotation.set(0, rng() * Math.PI * 2, 0);
      dummy.scale.set(sc, sc, sc);
      dummy.updateMatrix();
      domeMats.push(dummy.matrix.clone());
      domeCols.push(new THREE.Color('#2c4463'));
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
      if (!isClearOfTrack(px, pz, 22)) continue;
      if (sampleY(px, pz) > waterY - 1.5) continue;
      bergs.push({ x: px, z: pz, yaw: rng() * Math.PI * 2, sc: 0.75 + rng() * 1.45, phase: rng() * Math.PI * 2 });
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
  } else {
    // ARCADE FANTASY:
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
        const dist = smp.halfWidth + spline.def.wallOffset + 28 + rng() * 88;
        const px = smp.pos.x + smp.flatRight.x * side * dist;
        const pz = smp.pos.z + smp.flatRight.z * side * dist;
        if (!isClearOfTrack(px, pz, 17)) continue;
        const h = 55 + rng() * 145;
        const sx = 0.75 + rng() * 0.9;
        dummy.position.set(px, waterY - 6, pz);
        dummy.rotation.set(0, Math.atan2(smp.tangent.x, smp.tangent.z), 0);
        dummy.scale.set(sx, h, sx);
        dummy.updateMatrix();
        pMats.push(dummy.matrix.clone());
        pCols.push(new THREE.Color(cyberPalette[Math.floor(rng() * cyberPalette.length)]));

        dummy.position.set(px, waterY - 6 + h - 4, pz);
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

    // 2. Rotating Neon Skyway Energy Rings Framing Elevated Viaducts (`animatedProps`, 1 draw call!)
    const outerRing = new THREE.TorusGeometry(15.5, 0.72, 6, 8);
    const innerNodes: THREE.BufferGeometry[] = [outerRing];
    for (let k = 0; k < 4; k++) {
      const ang = (k / 4) * Math.PI * 2;
      const fin = new THREE.BoxGeometry(2.4, 0.9, 1.4);
      fin.rotateZ(ang);
      fin.translate(Math.cos(ang) * 16.6, Math.sin(ang) * 16.6, 0);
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

      const basis = new THREE.Matrix4().makeBasis(
        new THREE.Vector3(smp.right.x, smp.right.y, smp.right.z),
        new THREE.Vector3(smp.up.x, smp.up.y, smp.up.z),
        new THREE.Vector3(-smp.tangent.x, -smp.tangent.y, -smp.tangent.z),
      );
      const scale = Math.max(1.0, (smp.halfWidth + spline.def.wallOffset + 3.4) / 15.5);
      ringAnchors.push({
        pos: new THREE.Vector3(
          smp.pos.x + smp.up.x * (7.8 * scale),
          smp.pos.y + smp.up.y * (7.8 * scale),
          smp.pos.z + smp.up.z * (7.8 * scale),
        ),
        baseQuat: new THREE.Quaternion().setFromRotationMatrix(basis),
        scale,
        speed: ringAnchors.length % 2 === 0 ? 0.62 : -0.62,
        phase: ringAnchors.length * 0.7,
        col: new THREE.Color(ringPalette[ringAnchors.length % ringPalette.length]),
      });
    }
    if (ringAnchors.length > 0) {
      const rings = new THREE.InstancedMesh(ringGeo, ringMat, ringAnchors.length);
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
      const dist = smp.halfWidth + spline.def.wallOffset + 38 + rng() * 44;
      const px = smp.pos.x + smp.flatRight.x * side * dist;
      const pz = smp.pos.z + smp.flatRight.z * side * dist;
      if (!isClearOfTrack(px, pz, 19)) continue;
      islands.push({
        x: px,
        baseY: smp.pos.y + 18 + rng() * 20,
        z: pz,
        sc: 0.75 + rng() * 0.85,
        phase: k * 0.92,
      });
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
}
