import * as THREE from 'three';
import type { SplineSample, TrackSpline } from '../../sim/spline';
import { getChasmGapAtFrac, getDrawbridgeAtFrac } from '../../sim/stuntFeatures';
import type { TrackThemeId, TrackThemePalette } from '../../sim/types';
import { createArcadeFacetMaterial, createWaterShaderMaterial } from '../shaders';
import {
  clamp,
  createTrackRng,
  mergeGeometries,
  paintGeometryGradient,
  smoothstep,
  type AnimatedProp,
  type Disposable,
  type TerrainField,
} from './trackUtils';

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

function evalCoastalHeight(p: TerrainEvalParams): number {
  const coastSigned =
    ((p.gx - p.cx) * p.coastDirX + (p.gz - p.cz) * p.coastDirZ) / 340 +
    Math.sin(p.gx * 0.0042 + p.ph1) * 0.52 +
    Math.cos(p.gz * 0.0048 + p.ph2) * 0.44;
  const climbBoost = smoothstep(p.waterY + 11, p.waterY + 28, p.hugY) * 0.95;
  const islandBump = smoothstep(680, 1080, p.distFromCenter) * Math.max(0, p.w1) * 1.4;
  const landFactor = smoothstep(-0.35, 0.52, coastSigned + climbBoost + islandBump);
  const cliffHug = p.hugY + (p.ridge - 0.34) * clamp(p.distFromTrack * 0.38, 0, 52);
  const outerHill = smoothstep(460, 1280, p.distFromCenter) * (55 + p.ridge * 95) * landFactor;
  const seaBed = p.waterY - 8.5 + p.swell * 2.5;
  return seaBed + (Math.max(p.waterY + 1.8, cliffHug) - seaBed) * landFactor + outerHill;
}

function evalAlpineHeight(p: TerrainEvalParams): number {
  const localSlope = p.hugY + (p.ridge - 0.36) * clamp(p.distFromTrack * 0.52, 0, 74);
  const outerRange = smoothstep(380, 1250, p.distFromCenter) * (75 + p.ridge * 170);
  const valleyDip = Math.min(0, p.swell) * smoothstep(20, 140, p.distFromTrack) * 18;
  return localSlope + outerRange + valleyDip;
}

function evalNeoTokyoHeight(p: TerrainEvalParams): number {
  const harborLand =
    smoothstep(32, 85, p.distFromTrack) *
    smoothstep(-0.25, 0.45, Math.sin(p.gx * 0.0055 + p.ph1) + Math.cos(p.gz * 0.0055 + p.ph2));
  const waterfrontY = p.waterY + 3.8 + Math.floor(p.ridge * 3) * 3.5;
  const bayFloor = p.waterY - 7.5 + p.swell * 1.8;
  const distantHills = smoothstep(680, 1400, p.distFromCenter) * (42 + p.ridge * 95);
  return bayFloor + (waterfrontY - bayFloor) * harborLand + distantHills;
}

function evalEuropeHeight(p: TerrainEvalParams): number {
  const coveSigned =
    ((p.gx - p.cx) * p.coastDirX + (p.gz - p.cz) * p.coastDirZ) / 380 +
    Math.sin(p.gx * 0.0046 + p.ph2) * 0.48 +
    Math.cos(p.gz * 0.0041 + p.ph1) * 0.42;
  const climbBoost = smoothstep(p.waterY + 10, p.waterY + 26, p.hugY) * 1.1;
  const landFactor = smoothstep(-0.52, 0.36, coveSigned + climbBoost);
  const rollingHills = p.hugY + (p.ridge - 0.32) * clamp(p.distFromTrack * 0.42, 0, 56);
  const outerHills = smoothstep(480, 1300, p.distFromCenter) * (48 + p.ridge * 110) * landFactor;
  const bayBed = p.waterY - 8.0 + p.swell * 2.0;
  return bayBed + (Math.max(p.waterY + 2.2, rollingHills) - bayBed) * landFactor + outerHills;
}

function evalAmericanaHeight(p: TerrainEvalParams): number {
  const baseSlope = p.hugY + (p.ridge - 0.35) * clamp(p.distFromTrack * 0.46, 0, 68);
  const outerButtes = smoothstep(420, 1280, p.distFromCenter) * (58 + p.ridge * 135);
  const combined = baseSlope + outerButtes;
  if (combined <= 10) return combined;
  const stepH = 14;
  const layer = Math.floor(combined / stepH);
  const frac = (combined - layer * stepH) / stepH;
  return (layer + smoothstep(0.18, 0.82, frac)) * stepH;
}

function evalOutbackHeight(p: TerrainEvalParams): number {
  const duneWave =
    Math.sin(p.gx * 0.0115 + p.gz * 0.0062 + p.ph1) * 14 +
    Math.cos(p.gx * 0.0065 - p.gz * 0.0105 + p.ph2) * 10;
  const localSand = p.hugY + duneWave * smoothstep(14, 95, p.distFromTrack);
  const outerMesas = smoothstep(450, 1300, p.distFromCenter) * (48 + p.ridge * 115);
  return localSand + outerMesas;
}

function evalFrostHeight(p: TerrainEvalParams): number {
  const fjordChannel = Math.abs(
    ((p.gx - p.cx) * p.coastDirX + (p.gz - p.cz) * p.coastDirZ) / 260 +
      Math.sin(p.gx * 0.0045 + p.ph1) * 0.55,
  );
  const climbBoost = smoothstep(p.waterY + 12, p.waterY + 28, p.hugY) * 0.85;
  const landFactor = smoothstep(0.38, 0.88, fjordChannel + climbBoost);
  const fjordSlope = p.hugY + (p.ridge - 0.3) * clamp(p.distFromTrack * 0.54, 0, 72);
  const outerAlps = smoothstep(440, 1260, p.distFromCenter) * (72 + p.ridge * 145) * landFactor;
  const fjordBed = p.waterY - 10.5 + p.swell * 2.0;
  return fjordBed + (Math.max(p.waterY + 2.5, fjordSlope) - fjordBed) * landFactor + outerAlps;
}

function evalFantasyHeight(p: TerrainEvalParams): number {
  // Elevated cyber skyways over dark shimmering sea, flanked by terraced volcanic crystal canyons
  const canyonFlank = smoothstep(36, 120, p.distFromTrack);
  const seaFloor = p.waterY - 8.0 + p.swell * 2.5;
  const synthRidges =
    (p.waterY + 14 + p.ridge * 78) * canyonFlank +
    smoothstep(520, 1320, p.distFromCenter) * (64 + p.ridge * 135);
  return Math.max(
    seaFloor,
    seaFloor + synthRidges * smoothstep(0.24, 0.68, p.ridge + p.distFromCenter / 1200),
  );
}

const TERRAIN_HEIGHT_EVALUATORS: Record<TrackThemeId, (p: TerrainEvalParams) => number> = {
  coastal: evalCoastalHeight,
  alpine: evalAlpineHeight,
  neotokyo: evalNeoTokyoHeight,
  europe: evalEuropeHeight,
  americana: evalAmericanaHeight,
  outback: evalOutbackHeight,
  frost: evalFrostHeight,
  fantasy: evalFantasyHeight,
};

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
  _waterY: number,
  ridge: number,
  cTmp: THREE.Color,
  cTmp2: THREE.Color,
): void {
  if (gy < 28) cTmp.set('#46b256').lerp(cTmp2.set('#2f8c44'), clamp(ridge, 0, 1));
  else if (gy < 62) cTmp.set('#4c9a55').lerp(cTmp2.set('#73849c'), smoothstep(28, 56, gy));
  else if (gy < 92) cTmp.set('#73849c').lerp(cTmp2.set('#eef6ff'), smoothstep(64, 90, gy));
  else cTmp.set('#f4f9ff');
}

function assignNeoTokyoTerrainColor(
  gy: number,
  waterY: number,
  ridge: number,
  cTmp: THREE.Color,
  cTmp2: THREE.Color,
): void {
  if (gy < waterY + 0.2) cTmp.set('#09132e');
  else if (gy < 12) cTmp.set('#1e2542').lerp(cTmp2.set('#2b345c'), clamp(ridge, 0, 1));
  else cTmp.set('#22214a').lerp(cTmp2.set('#38286b'), smoothstep(12, 80, gy));
}

function assignEuropeTerrainColor(
  gy: number,
  waterY: number,
  ridge: number,
  cTmp: THREE.Color,
  cTmp2: THREE.Color,
): void {
  if (gy < waterY - 0.3) cTmp.set('#124e78');
  else if (gy < waterY + 4.2) cTmp.set('#e8c78b');
  else if (gy < 34) cTmp.set('#6aa646').lerp(cTmp2.set('#cfa455'), smoothstep(0.35, 0.72, ridge));
  else cTmp.set('#a59b78').lerp(cTmp2.set('#ddd0b4'), smoothstep(34, 88, gy));
}

function assignAmericanaTerrainColor(
  gy: number,
  _waterY: number,
  _ridge: number,
  cTmp: THREE.Color,
  cTmp2: THREE.Color,
): void {
  const strata = Math.sin(gy * 0.24) * 0.5 + 0.5;
  cTmp.set('#bd4f28').lerp(cTmp2.set('#e68d4c'), strata);
  if (gy > 48) cTmp.lerp(cTmp2.set('#f0b67f'), smoothstep(48, 120, gy) * 0.55);
}

function assignOutbackTerrainColor(
  gy: number,
  _waterY: number,
  ridge: number,
  cTmp: THREE.Color,
  cTmp2: THREE.Color,
): void {
  cTmp.set('#d97834').lerp(cTmp2.set('#f2b457'), clamp(ridge, 0, 1));
  if (gy > 32) cTmp.lerp(cTmp2.set('#b03e1e'), smoothstep(32, 95, gy) * 0.72);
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

function assignFantasyTerrainColor(
  gy: number,
  waterY: number,
  ridge: number,
  cTmp: THREE.Color,
  cTmp2: THREE.Color,
): void {
  if (gy < waterY + 0.5) cTmp.set('#140836');
  else if (gy < 28) cTmp.set('#281459').lerp(cTmp2.set('#4c1d85'), clamp(ridge, 0, 1));
  else cTmp.set('#5a189a').lerp(cTmp2.set('#9d2ea8'), smoothstep(28, 115, gy));
}

type TerrainColorAssigner = (
  gy: number,
  waterY: number,
  ridge: number,
  cTmp: THREE.Color,
  cTmp2: THREE.Color,
) => void;

const TERRAIN_COLOR_ASSIGNERS: Record<TrackThemeId, TerrainColorAssigner> = {
  coastal: assignCoastalTerrainColor,
  alpine: assignAlpineTerrainColor,
  neotokyo: assignNeoTokyoTerrainColor,
  europe: assignEuropeTerrainColor,
  americana: assignAmericanaTerrainColor,
  outback: assignOutbackTerrainColor,
  frost: assignFrostTerrainColor,
  fantasy: assignFantasyTerrainColor,
};

interface TrackClearanceSamples {
  cx: number;
  cz: number;
  minTx: number;
  maxTx: number;
  minTz: number;
  maxTz: number;
  sx: Float32Array;
  sz: Float32Array;
  sS: Float32Array;
  sSpan: Float32Array;
  sLowY: Float32Array;
  sHighY: Float32Array;
  actualCount: number;
}

function buildTrackClearanceSamples(spline: TrackSpline): TrackClearanceSamples {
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

  return { cx, cz, minTx, maxTx, minTz, maxTz, sx, sz, sS, sSpan, sLowY, sHighY, actualCount: ci };
}

interface CellTrackEnvelope {
  distFromTrack: number;
  minEnvelopeY: number;
  hugY: number;
}

function computeCellTrackEnvelope(
  gx: number,
  gz: number,
  flatMargin: number,
  clr: TrackClearanceSamples,
): CellTrackEnvelope {
  let minEdgeDist = Infinity;
  let minEnvelopeY = Infinity;
  let hugSum = 0;
  let hugWeight = 0;

  for (let k = 0; k < clr.actualCount; k++) {
    const d = Math.hypot(gx - clr.sx[k], gz - clr.sz[k]);
    const edgeDist = d - clr.sSpan[k];
    if (edgeDist < minEdgeDist) minEdgeDist = edgeDist;

    const safeBaseY = clr.sLowY[k] - 3.65;
    const allowedY =
      edgeDist <= flatMargin ? safeBaseY : safeBaseY + (edgeDist - flatMargin) * 0.64;
    if (allowedY < minEnvelopeY) minEnvelopeY = allowedY;

    if (d < 260) {
      const w = 1 / (Math.max(0, edgeDist) * Math.max(0, edgeDist) + 850);
      hugSum += (clr.sLowY[k] - 4.0) * w;
      hugWeight += w;
    }
  }

  return {
    distFromTrack: Math.max(0, minEdgeDist),
    minEnvelopeY,
    hugY: hugWeight > 1e-6 ? hugSum / hugWeight : -4.0,
  };
}

function sculptTerrainMesh(
  group: THREE.Group,
  theme: TrackThemePalette,
  clr: TrackClearanceSamples,
  rng: () => number,
  waterY: number,
  disposables: Disposable[],
): { heights: Float32Array; seg: number; grid: number } {
  const ph1 = rng() * Math.PI * 2;
  const ph2 = rng() * Math.PI * 2;
  const ph3 = rng() * Math.PI * 2;
  const ph4 = rng() * Math.PI * 2;
  const coastAngle = rng() * Math.PI * 2;
  const coastDirX = Math.cos(coastAngle);
  const coastDirZ = Math.sin(coastAngle);

  // High-resolution 72x72 non-uniformly warped terrain grid (dense ~22-33m around circuit, stretches to +-1550m)
  const seg = 72;
  const grid = seg + 1;
  const groundGeo = new THREE.PlaneGeometry(2, 2, seg, seg);
  groundGeo.rotateX(-Math.PI / 2);
  const posAttr = groundGeo.attributes.position;
  const heights = new Float32Array(grid * grid);
  const vColors = new Float32Array(posAttr.count * 3);
  const cTmp = new THREE.Color();
  const cTmp2 = new THREE.Color();
  const evalHeight = TERRAIN_HEIGHT_EVALUATORS[theme.id];
  const assignColor = TERRAIN_COLOR_ASSIGNERS[theme.id];
  const du = 2 / seg;

  for (let iz = 0; iz < grid; iz++) {
    for (let ix = 0; ix < grid; ix++) {
      const idx = iz * grid + ix;
      const u = posAttr.getX(idx);
      const v = posAttr.getZ(idx);
      const lx = warpTerrainCoord(u);
      const lz = warpTerrainCoord(v);
      const gx = clr.cx + lx;
      const gz = clr.cz + lz;

      // Local cell half-diagonal safety margin (guarantees zero triangle-edge road pokethrough!)
      const dxCell = Math.abs(warpTerrainCoord(Math.min(1, u + du)) - lx);
      const dzCell = Math.abs(warpTerrainCoord(Math.min(1, v + du)) - lz);
      const flatMargin = Math.max(36, Math.hypot(dxCell, dzCell) * 0.92);
      const env = computeCellTrackEnvelope(gx, gz, flatMargin, clr);

      const distFromCenter = Math.hypot(lx, lz);
      const w1 = Math.sin(gx * 0.0044 + ph1) * Math.cos(gz * 0.004 + ph2);
      const w2 = Math.sin(gx * 0.0098 - gz * 0.0084 + ph3);
      const w3 = Math.cos(gx * 0.0175 + gz * 0.0155 + ph4);
      const ridge = Math.abs(w1) * 0.56 + (w2 * 0.5 + 0.5) * 0.29 + (w3 * 0.5 + 0.5) * 0.15;
      const swell = w1 * 0.5 + w2 * 0.32 + w3 * 0.18;

      const rawY = evalHeight({
        themeId: theme.id,
        gx,
        gz,
        cx: clr.cx,
        cz: clr.cz,
        coastDirX,
        coastDirZ,
        ph1,
        ph2,
        hugY: env.hugY,
        w1,
        ridge,
        swell,
        distFromTrack: env.distFromTrack,
        distFromCenter,
        waterY,
      });

      // FINAL MATHEMATICAL CLEARANCE CLAMP: strictly below every road surface, bank edge & overpass!
      const gy = Math.min(rawY, env.minEnvelopeY);
      heights[idx] = gy;
      posAttr.setXYZ(idx, lx, gy, lz);

      assignColor(gy, waterY, ridge, cTmp, cTmp2);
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
  groundMesh.position.set(clr.cx, 0, clr.cz);
  group.add(groundMesh);
  disposables.push(groundGeo, groundMat);

  return { heights, seg, grid };
}

function createTerrainField(
  spline: TrackSpline,
  clr: TrackClearanceSamples,
  heights: Float32Array,
  seg: number,
  grid: number,
): TerrainField {
  const sampleY = (x: number, z: number): number => {
    const u = invWarpTerrainCoord(x - clr.cx);
    const v = invWarpTerrainCoord(z - clr.cz);
    const fx = clamp((u * 0.5 + 0.5) * seg, 0, seg - 1e-4);
    const fz = clamp((v * 0.5 + 0.5) * seg, 0, seg - 1e-4);
    const ix = Math.floor(fx);
    const iz = Math.floor(fz);
    const tx = fx - ix;
    const tz = fz - iz;
    const h00 = heights[iz * grid + ix];
    const h10 = heights[iz * grid + ix + 1];
    const h01 = heights[(iz + 1) * grid + ix];
    const h11 = heights[(iz + 1) * grid + ix + 1];
    const h0 = h00 + (h10 - h00) * tx;
    const h1 = h01 + (h11 - h01) * tx;
    return h0 + (h1 - h0) * tz;
  };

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

  const isClearOfTrack = (x: number, z: number, pad: number): boolean => {
    if (!isClearOfExclusions(x, z, pad)) return false;
    const margin = pad + 40;
    if (
      x < clr.minTx - margin ||
      x > clr.maxTx + margin ||
      z < clr.minTz - margin ||
      z > clr.maxTz + margin
    ) {
      return true;
    }
    for (let k = 0; k < clr.actualCount; k++) {
      const dx = x - clr.sx[k];
      const dz = z - clr.sz[k];
      const clear = clr.sSpan[k] + pad;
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
    for (let k = 0; k < clr.actualCount; k++) {
      if (Math.abs(spline.deltaS(localS, clr.sS[k])) < ignoreWindowM) continue;
      const dx = x - clr.sx[k];
      const dz = z - clr.sz[k];
      const clear = clr.sSpan[k] + pad;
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
    for (let k = 0; k < clr.actualCount; k++) {
      if (Math.abs(spline.deltaS(localS, clr.sS[k])) < ignoreWindowM) continue;
      if (yMax < clr.sLowY[k] - 2.6 || yMin > clr.sHighY[k] + 7.4) continue;
      const dx = x - clr.sx[k];
      const dz = z - clr.sz[k];
      const clear = clr.sSpan[k] + pad;
      if (dx * dx + dz * dz < clear * clear) return false;
    }
    return true;
  };

  const minTrackDist = (x: number, z: number): number => {
    let best = Infinity;
    for (let k = 0; k < clr.actualCount; k++) {
      const d = Math.hypot(x - clr.sx[k], z - clr.sz[k]) - clr.sSpan[k];
      if (d < best) best = d;
    }
    return best;
  };

  return {
    cx: clr.cx,
    cz: clr.cz,
    sampleY,
    isClearOfTrack,
    isClearOfExclusions,
    isClearOfNonLocalTrack,
    isClearOfNonLocalTrack3D,
    minTrackDist,
    addExclusionZone,
  };
}

function tryAppendViaductPier(
  smp: SplineSample,
  prevSmp: SplineSample,
  nextSmp: SplineSample,
  side: number,
  sampleY: (x: number, z: number) => number,
  isClearOfNonLocalTrack3D: TerrainField['isClearOfNonLocalTrack3D'],
  hasWater: boolean,
  waterY: number,
  dummy: THREE.Object3D,
  pillarMatrices: THREE.Matrix4[],
): void {
  const off = side * (smp.halfWidth * 0.78);
  const px = smp.pos.x + smp.right.x * off;
  const pz = smp.pos.z + smp.right.z * off;
  const deckYCurr = smp.pos.y + smp.right.y * off;
  const deckYPrev = prevSmp.pos.y + prevSmp.right.y * off;
  const deckYNext = nextSmp.pos.y + nextSmp.right.y * off;
  const capBankDrop = Math.abs(smp.right.y) * 2.1 + Math.abs(smp.tangent.y) * 1.5;
  const minDeckY = Math.min(deckYCurr, deckYPrev, deckYNext) - capBankDrop;
  const localGround = sampleY(px, pz);
  if (minDeckY - localGround < 4.5 && minDeckY < 5.0) return;

  const topY = minDeckY - 2.35; // strictly recessed inside the -2.2m bridge skirt apron
  const floorY = Math.min(localGround, hasWater ? waterY : localGround) - 3.0;
  const h = topY - floorY;
  if (h < 2.2) return;
  if (!isClearOfNonLocalTrack3D(px, pz, 3.6, floorY, topY + 0.5, smp.s, 36)) return;

  dummy.position.set(px, floorY + h * 0.5, pz);
  dummy.rotation.set(0, Math.atan2(smp.tangent.x, smp.tangent.z), 0);
  dummy.scale.set(1, h, 1);
  dummy.updateMatrix();
  pillarMatrices.push(dummy.matrix.clone());
}

function buildViaductPiers(
  group: THREE.Group,
  spline: TrackSpline,
  theme: TrackThemePalette,
  sampleY: (x: number, z: number) => number,
  isClearOfNonLocalTrack3D: TerrainField['isClearOfNonLocalTrack3D'],
  hasWater: boolean,
  waterY: number,
  disposables: Disposable[],
): void {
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
      tryAppendViaductPier(
        smp,
        prevSmp,
        nextSmp,
        side,
        sampleY,
        isClearOfNonLocalTrack3D,
        hasWater,
        waterY,
        dummy,
        pillarMatrices,
      );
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

function buildDistantHorizonRidges(
  group: THREE.Group,
  cx: number,
  cz: number,
  theme: TrackThemePalette,
  rng: () => number,
  disposables: Disposable[],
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
        geo = new THREE.CylinderGeometry(w * 0.52, w, h, 6);
      } else if (theme.id === 'neotokyo' || theme.id === 'fantasy') {
        geo = new THREE.ConeGeometry(w * 0.72, h, 4);
      } else {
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

export function buildGroundAndHorizon(
  group: THREE.Group,
  spline: TrackSpline,
  theme: TrackThemePalette,
  disposables: Disposable[],
  animatedProps: AnimatedProp[],
): TerrainField {
  const rng = createTrackRng(spline.def.seed * 4129 + 17);
  const clr = buildTrackClearanceSamples(spline);
  const hasWater = theme.waterColor !== undefined && theme.waterY !== undefined;
  const waterY = theme.waterY ?? -6.5;

  const { heights, seg, grid } = sculptTerrainMesh(group, theme, clr, rng, waterY, disposables);
  const terrain = createTerrainField(spline, clr, heights, seg, grid);

  // Animated shimmering ocean / bay / fjord shader on water themes!
  if (hasWater) {
    const waterGeo = new THREE.PlaneGeometry(4600, 4600, 1, 1);
    waterGeo.rotateX(-Math.PI / 2);
    const waterMat = createWaterShaderMaterial(theme);
    const waterMesh = new THREE.Mesh(waterGeo, waterMat);
    waterMesh.renderOrder = -1;
    waterMesh.position.set(clr.cx, waterY, clr.cz);
    group.add(waterMesh);
    disposables.push(waterGeo, waterMat);
    animatedProps.push({
      obj: waterMesh,
      update: (t) => {
        waterMat.uniforms.uTime.value = t;
      },
    });
  }

  buildDistantHorizonRidges(group, clr.cx, clr.cz, theme, rng, disposables);
  buildViaductPiers(
    group,
    spline,
    theme,
    terrain.sampleY,
    terrain.isClearOfNonLocalTrack3D,
    hasWater,
    waterY,
    disposables,
  );

  return terrain;
}
