import * as THREE from 'three';
import { getPitStripBounds } from '../../sim/damage';
import type { TrackSpline } from '../../sim/spline';
import {
  evalTunnelFactorAtFrac,
  getChasmGapAtFrac,
  getDrawbridgeAtFrac,
} from '../../sim/stuntFeatures';
import type { TrackThemeId, TrackThemePalette } from '../../sim/types';
import { createArcadeFacetMaterial } from '../shaders';
import {
  appendOverheadArchLegs,
  createCanvasTexture,
  createTrackRng,
  hasArchSConflict,
  isOverheadArchClear3D,
  makeTrackBasisQuaternion,
  mergeGeometries,
  paintGeometry,
  type AnimatedProp,
  type Disposable,
  type TerrainField,
} from './trackUtils';

function drawStartGantryBanner(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  isNight: boolean,
): void {
  const grad = ctx.createLinearGradient(0, 0, w, 0);
  grad.addColorStop(0, isNight ? '#0e1640' : '#063ab8');
  grad.addColorStop(0.5, isNight ? '#1b2b7a' : '#0e66ff');
  grad.addColorStop(1, isNight ? '#0e1640' : '#063ab8');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, w, h);

  // Crisp gold/cyan top & bottom Sega racing trim stripes
  ctx.fillStyle = isNight ? '#00f5ff' : '#ffd000';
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
}

export function buildStartGantry(
  group: THREE.Group,
  spline: TrackSpline,
  theme: TrackThemePalette,
  terrain: TerrainField,
  disposables: Disposable[],
): THREE.ShaderMaterial[] {
  const s0 = spline.sampleAtS(2.0);
  const gantry = new THREE.Group();
  gantry.position.set(s0.pos.x, s0.pos.y, s0.pos.z);
  makeTrackBasisQuaternion(s0, new THREE.Matrix4(), gantry.quaternion);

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
  const bannerTex = createCanvasTexture(1024, 192, (ctx, w, h) =>
    drawStartGantryBanner(ctx, w, h, theme.isNight),
  );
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
  for (const lx of [-standLen * 0.52, -standLen * 0.26, 0, standLen * 0.26, standLen * 0.52]) {
    for (const lz of [-standDepth * 0.52, 0, standDepth * 0.52 + 1.8]) {
      const px = gcx + ax * lx + inX * lz;
      const pz = gcz + az * lx + inZ * lz;
      if (!terrain.isClearOfTrack(px, pz, 1.1)) return false;
    }
  }
  for (const prev of placed) {
    if (Math.hypot(gcx - prev.cx, gcz - prev.cz) < standLen * 0.96) return false;
  }
  return true;
}

function findMidLapStraightS(spline: TrackSpline): number | null {
  for (let frac = 0.42; frac <= 0.65; frac += 0.07) {
    const sCand = spline.totalLength * frac;
    const a = spline.sampleAtS(sCand - 18);
    const b = spline.sampleAtS(sCand);
    const c = spline.sampleAtS(sCand + 18);
    if (
      Math.max(Math.abs(a.curvature), Math.abs(b.curvature), Math.abs(c.curvature)) < 0.0055 &&
      Math.abs(b.bank) < 0.14
    ) {
      return sCand;
    }
  }
  return null;
}

function isStraightEnoughForGrandstand(spline: TrackSpline, sVal: number): boolean {
  const smp = spline.sampleAtS(sVal);
  const sPrev = spline.sampleAtS(sVal - 16);
  const sNext = spline.sampleAtS(sVal + 16);
  return (
    Math.max(Math.abs(sPrev.curvature), Math.abs(smp.curvature), Math.abs(sNext.curvature)) <=
      0.009 && Math.abs(smp.bank) <= 0.17
  );
}

function findGrandstandPlacements(
  spline: TrackSpline,
  terrain: TerrainField,
  standLen: number,
  standDepth: number,
): PlacedStand[] {
  const candidateS: number[] = [
    spline.wrapS(spline.totalLength - 32),
    spline.wrapS(34),
    spline.wrapS(spline.totalLength - 76),
  ];
  const midS = findMidLapStraightS(spline);
  if (midS !== null) candidateS.push(midS);

  const placed: PlacedStand[] = [];
  for (const sVal of candidateS) {
    if (!isStraightEnoughForGrandstand(spline, sVal)) continue;
    const smp = spline.sampleAtS(sVal);
    const alongLen = Math.hypot(smp.tangent.x, smp.tangent.z) || 1;
    const ax = smp.tangent.x / alongLen;
    const az = smp.tangent.z / alongLen;
    const centerDist = smp.halfWidth + spline.def.wallOffset + 5.6 + standDepth * 0.5;

    for (const side of [-1, 1]) {
      const gcx = smp.pos.x + smp.flatRight.x * side * centerDist;
      const gcz = smp.pos.z + smp.flatRight.z * side * centerDist;
      const inX = -smp.flatRight.x * side;
      const inZ = -smp.flatRight.z * side;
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
      terrain.addExclusionZone(gcx, gcz, 12.0);
      terrain.addExclusionZone(gcx - ax * 11.5, gcz - az * 11.5, 11.0);
      terrain.addExclusionZone(gcx + ax * 11.5, gcz + az * 11.5, 11.0);
      if (placed.length >= 4) return placed;
    }
  }
  return placed;
}

function buildGrandstandBaseGeometry(
  theme: TrackThemePalette,
  standLen: number,
  standDepth: number,
  tierCount: number,
): THREE.BufferGeometry {
  const baseParts: THREE.BufferGeometry[] = [];
  const baseDeck = paintGeometry(
    new THREE.BoxGeometry(standLen, 1.0, standDepth),
    theme.isNight ? '#242b45' : '#9ca8ba',
  );
  baseDeck.translate(0, -0.2, 0);
  baseParts.push(baseDeck);

  const evenTierCol = theme.isNight ? '#353f66' : '#dce3ee';
  const oddTierCol = theme.isNight ? '#2b3354' : '#c6d0df';
  for (let t = 0; t < tierCount; t++) {
    const tierY = 1.0 + t * 1.45;
    const tierZ = 4.6 - t * 2.55;
    const step = paintGeometry(
      new THREE.BoxGeometry(standLen - 0.8, 1.5, 2.7),
      t % 2 === 0 ? evenTierCol : oddTierCol,
    );
    step.translate(0, tierY, tierZ);
    baseParts.push(step);
  }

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

  return mergeGeometries(baseParts, true);
}

function buildGrandstandRoofGeometry(
  theme: TrackThemePalette,
  standLen: number,
  standDepth: number,
): THREE.BufferGeometry {
  const roofParts: THREE.BufferGeometry[] = [];
  const bayCount = 6;
  const bayW = (standLen + 1.2) / bayCount;
  for (let b = 0; b < bayCount; b++) {
    const bay = paintGeometry(
      new THREE.BoxGeometry(bayW - 0.08, 0.45, standDepth + 2.4),
      b % 2 === 0 ? theme.barrierSecondary : '#f8fafc',
    );
    bay.rotateX(0.14);
    bay.translate(-((standLen + 1.2) * 0.5) + (b + 0.5) * bayW, 11.1, 0.7);
    roofParts.push(bay);
  }
  const fascia = paintGeometry(
    new THREE.BoxGeometry(standLen + 1.4, 1.15, 0.45),
    theme.curbPrimary,
  );
  fascia.translate(0, 10.1, standDepth * 0.5 + 1.6);
  roofParts.push(fascia);
  return mergeGeometries(roofParts, true);
}

function computeStandMinGround(
  st: PlacedStand,
  standLen: number,
  standDepth: number,
  terrain: TerrainField,
  waterY: number,
): number {
  let minG = Math.min(terrain.sampleY(st.cx, st.cz), waterY);
  for (const lx of [-standLen * 0.48, standLen * 0.48]) {
    for (const lz of [-standDepth * 0.48, standDepth * 0.48]) {
      const px = st.cx + st.alongX * lx + st.inX * lz;
      const pz = st.cz + st.alongZ * lx + st.inZ * lz;
      const g = terrain.sampleY(px, pz);
      if (g < minG) minG = g;
    }
  }
  return minG;
}

function buildGrandstandStructures(
  group: THREE.Group,
  theme: TrackThemePalette,
  terrain: TerrainField,
  placed: PlacedStand[],
  standLen: number,
  standDepth: number,
  tierCount: number,
  disposables: Disposable[],
): void {
  const standBaseGeo = buildGrandstandBaseGeometry(theme, standLen, standDepth, tierCount);
  const standBaseMat = createArcadeFacetMaterial(theme, {
    vertexColors: true,
    specStrength: 0.2,
    rimStrength: 0.12,
  });
  const standRoofGeo = buildGrandstandRoofGeometry(theme, standLen, standDepth);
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
    const minG = computeStandMinGround(st, standLen, standDepth, terrain, waterY);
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
  disposables: Disposable[],
  animatedProps: AnimatedProp[],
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
export function buildGrandstandsAndCrowds(
  group: THREE.Group,
  spline: TrackSpline,
  theme: TrackThemePalette,
  terrain: TerrainField,
  disposables: Disposable[],
  animatedProps: AnimatedProp[],
): void {
  const rng = createTrackRng(spline.def.seed * 6131 + 99);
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

function pushCornerEntryIfSpaced(
  spline: TrackSpline,
  entries: Array<{ sEntry: number; turnSign: number }>,
  sEntry: number,
  turnSign: number,
): void {
  const prev = entries[entries.length - 1];
  if (!prev || Math.abs(spline.deltaS(prev.sEntry, sEntry)) > 65) {
    entries.push({ sEntry, turnSign });
  }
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
      pushCornerEntryIfSpaced(spline, cornerEntries, curEntryS, curTurnSign);
    }
  }
  if (inSharp) {
    pushCornerEntryIfSpaced(spline, cornerEntries, curEntryS, curTurnSign);
  }
  return cornerEntries;
}

function tryPlaceSingleBrakingBoard(
  spline: TrackSpline,
  terrain: TerrainField,
  entry: { sEntry: number; turnSign: number },
  distM: number,
  wallH: number,
  waterY: number,
  brakeH: number,
  dummy: THREE.Object3D,
  basisMat: THREE.Matrix4,
  q: THREE.Quaternion,
  targetMats: THREE.Matrix4[],
  postMatrices: THREE.Matrix4[],
  bracketMatrices: THREE.Matrix4[],
): void {
  const sBoard = spline.wrapS(entry.sEntry - distM);
  if (Math.abs(spline.deltaS(0, sBoard)) < 18) return;
  const smp = spline.sampleAtS(sBoard);
  if (Math.abs(smp.curvature) > 0.017) return;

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
    return;
  }

  makeTrackBasisQuaternion(smp, basisMat, q);
  dummy.position.set(bx, by, bz);
  dummy.quaternion.copy(q);
  dummy.scale.set(1, 1, 1);
  dummy.updateMatrix();
  targetMats.push(dummy.matrix.clone());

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

function createBrakingBoardTexture(
  distM: number,
  barCount: number,
  isNight: boolean,
): THREE.Texture {
  return createCanvasTexture(256, 160, (ctx, w, h) => {
    ctx.fillStyle = isNight ? '#0e1635' : '#f8fafc';
    ctx.fillRect(0, 0, w, h);

    ctx.strokeStyle = isNight ? '#00f5ff' : '#111827';
    ctx.lineWidth = 10;
    ctx.strokeRect(5, 5, w - 10, h - 10);

    ctx.fillStyle = isNight ? '#ff2a85' : '#e62429';
    const barW = 46;
    const gap = 14;
    const totalW = barCount * barW + (barCount - 1) * gap;
    const startX = (w - totalW) * 0.5;
    for (let b = 0; b < barCount; b++) {
      ctx.fillRect(startX + b * (barW + gap), 16, barW, 20);
    }

    ctx.fillStyle = isNight ? '#ffffff' : '#0f172a';
    ctx.font = '900 84px system-ui, -apple-system, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(String(distM), w * 0.5, 98);
  });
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
  disposables: Disposable[],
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
      tryPlaceSingleBrakingBoard(
        spline,
        terrain,
        entry,
        distM,
        wallH,
        waterY,
        brakeH,
        dummy,
        basisMat,
        q,
        brakeMatsByDist[distM],
        postMatrices,
        bracketMatrices,
      );
    }
  }

  const brakeGeo = new THREE.PlaneGeometry(brakeW, brakeH);
  let hasAnyBrakeBoards = false;
  for (let dIdx = 0; dIdx < brakeDistances.length; dIdx++) {
    const distM = brakeDistances[dIdx];
    const mats = brakeMatsByDist[distM];
    if (mats.length === 0) continue;
    hasAnyBrakeBoards = true;

    const tex = createBrakingBoardTexture(distM, 3 - dIdx, theme.isNight);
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

function createChevronBoardTexture(isNight: boolean): THREE.Texture {
  return createCanvasTexture(256, 128, (ctx, w, h) => {
    ctx.fillStyle = isNight ? '#0c1330' : '#ffd000';
    ctx.fillRect(0, 0, w, h);

    ctx.strokeStyle = isNight ? '#00f5ff' : '#11141c';
    ctx.lineWidth = 8;
    ctx.strokeRect(4, 4, w - 8, h - 8);

    ctx.fillStyle = isNight ? '#00f5ff' : '#11141c';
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
}

function computeMaxTrackCurvature(spline: TrackSpline): number {
  let maxCurv = 0;
  for (let i = 0; i < spline.sampleCount; i++) {
    const ak = Math.abs(spline.samples[i].curvature);
    if (ak > maxCurv) maxCurv = ak;
  }
  return maxCurv;
}

function buildCornerChevronBoards(
  group: THREE.Group,
  spline: TrackSpline,
  theme: TrackThemePalette,
  terrain: TerrainField,
  wallH: number,
  postMatrices: THREE.Matrix4[],
  disposables: Disposable[],
): void {
  const N = spline.sampleCount;
  const dummy = new THREE.Object3D();
  const basisMat = new THREE.Matrix4();
  const q = new THREE.Quaternion();

  const chevTex = createChevronBoardTexture(theme.isNight);
  const chevMat = createArcadeFacetMaterial(theme, {
    map: chevTex,
    specStrength: 0.25,
    rimStrength: 0.12,
    side: THREE.DoubleSide,
  });
  if (theme.isNight) chevMat.uniforms.uColor.value.setRGB(1.78, 1.78, 1.78);
  const chevGeo = new THREE.PlaneGeometry(3.6, 1.75);

  const curvThreshold = computeMaxTrackCurvature(spline) > 0.016 ? 0.016 : 0.0115;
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
  disposables: Disposable[],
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
export function buildSignageAndBrakingBoards(
  group: THREE.Group,
  spline: TrackSpline,
  theme: TrackThemePalette,
  terrain: TerrainField,
  disposables: Disposable[],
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

interface SponsorBannerSpec {
  label: string;
  bgA: string;
  bgB: string;
  accent: string;
}

const CUP_BANNER_BY_THEME: Record<TrackThemeId, SponsorBannerSpec> = {
  coastal: { label: 'COASTAL SUN GP', bgA: '#0077e6', bgB: '#00b4d8', accent: '#ffd000' },
  alpine: { label: 'ALPINE SUMMIT GP', bgA: '#0b47a1', bgB: '#1e88e5', accent: '#ff3131' },
  neotokyo: { label: 'SHUTO EXPRESSWAY', bgA: '#13163d', bgB: '#3a0ca3', accent: '#00f5ff' },
  europe: { label: 'GRAN PREMIO', bgA: '#145a32', bgB: '#1d8348', accent: '#ffd166' },
  americana: { label: 'RED ROCK 500', bgA: '#a4161a', bgB: '#d62828', accent: '#ffbe0b' },
  outback: { label: 'OUTBACK RALLY', bgA: '#9e2a2b', bgB: '#e07a22', accent: '#ffe66d' },
  frost: { label: 'AURORA CIRCUIT', bgA: '#0c2d4d', bgB: '#0077b6', accent: '#72efdd' },
  fantasy: { label: 'SKYWAY HYPER GP', bgA: '#240046', bgB: '#7b2cbf', accent: '#00f5d4' },
};

function isStuntBlockedForArch(spline: TrackSpline, frac: number): boolean {
  const f = spline.hasStuntFeatures ? spline.def.stuntFeatures : undefined;
  if (!f) return false;
  return (
    evalTunnelFactorAtFrac(f, frac) > 0.02 ||
    Boolean(getChasmGapAtFrac(f, frac)) ||
    Boolean(getDrawbridgeAtFrac(f, frac))
  );
}

function createSponsorArchBannerTexture(spec: SponsorBannerSpec): THREE.Texture {
  return createCanvasTexture(1024, 192, (ctx, w, h) => {
    const grad = ctx.createLinearGradient(0, 0, w, 0);
    grad.addColorStop(0, spec.bgA);
    grad.addColorStop(0.5, spec.bgB);
    grad.addColorStop(1, spec.bgA);
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, w, h);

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
}

function addInstancedArchHardware(
  group: THREE.Group,
  theme: TrackThemePalette,
  legMatrices: THREE.Matrix4[],
  neonTrimMatrices: THREE.Matrix4[],
  disposables: Disposable[],
): void {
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

/**
 * Overhead Trackside Sponsor / Theme Arches (2-3 vibrant arcade banners spaced around each circuit).
 */
export function buildSponsorArches(
  group: THREE.Group,
  spline: TrackSpline,
  theme: TrackThemePalette,
  terrain: TerrainField,
  occupiedArchS: number[],
  disposables: Disposable[],
): void {
  const bannerSpecs: SponsorBannerSpec[] = [
    CUP_BANNER_BY_THEME[theme.id],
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
    const tf = targetFracs[idx];
    const sCand = spline.totalLength * tf;
    if (hasArchSConflict(spline, occupiedArchS, sCand, 95)) continue;

    const smp = spline.sampleAtS(sCand);
    if (smp.isLoop || Math.abs(smp.bank) > 0.72 || isStuntBlockedForArch(spline, tf)) continue;

    const halfSpan = smp.halfWidth + spline.def.wallOffset + 0.94;
    if (
      !isOverheadArchClear3D(smp, halfSpan, terrain, {
        pad: 2.5,
        legMinYOff: -2.0,
        legMaxYOff: archH + 1.5,
        centerMinYOff: 7.5,
        centerMaxYOff: archH + 1.5,
        localS: sCand,
        ignoreWindowM: 40,
      })
    ) {
      continue;
    }

    occupiedArchS.push(sCand);
    const spec = bannerSpecs[placedCount % bannerSpecs.length];
    placedCount++;

    makeTrackBasisQuaternion(smp, basisMat, q);
    appendOverheadArchLegs(
      smp,
      halfSpan,
      terrain,
      waterY,
      archH + 0.1,
      -1.75,
      q,
      dummy,
      legMatrices,
    );

    const tex = createSponsorArchBannerTexture(spec);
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

  addInstancedArchHardware(group, theme, legMatrices, neonTrimMatrices, disposables);
}

function drawPitStripTexture(ctx: CanvasRenderingContext2D, w: number, h: number): void {
  ctx.clearRect(0, 0, w, h);
  // Translucent dark-emerald lane surface backing
  ctx.fillStyle = 'rgba(2, 34, 24, 0.72)';
  ctx.fillRect(0, 0, w, h);

  // Glowing emerald side guide rails
  const railGradL = ctx.createLinearGradient(0, 0, 28, 0);
  railGradL.addColorStop(0, '#00ff99');
  railGradL.addColorStop(1, 'rgba(0, 255, 153, 0)');
  ctx.fillStyle = railGradL;
  ctx.fillRect(0, 0, 28, h);

  const railGradR = ctx.createLinearGradient(w - 28, 0, w, 0);
  railGradR.addColorStop(0, 'rgba(0, 255, 153, 0)');
  railGradR.addColorStop(1, '#00ff99');
  ctx.fillStyle = railGradR;
  ctx.fillRect(w - 28, 0, 28, h);

  ctx.fillStyle = '#66ffd9';
  ctx.fillRect(0, 0, 8, h);
  ctx.fillRect(w - 8, 0, 8, h);

  // Crisp F-Zero / Daytona forward chevrons pointing along +V (travel direction)
  for (let i = 0; i < 2; i++) {
    const cy = 64 + i * 128;
    ctx.beginPath();
    ctx.moveTo(36, cy + 32);
    ctx.lineTo(w * 0.5, cy - 26);
    ctx.lineTo(w - 36, cy + 32);
    ctx.lineTo(w - 36, cy + 54);
    ctx.lineTo(w * 0.5, cy - 4);
    ctx.lineTo(36, cy + 54);
    ctx.closePath();
    ctx.fillStyle = i === 0 ? '#00ff99' : '#38f8c4';
    ctx.fill();
  }

  // Repair "+" cross center mark
  ctx.fillStyle = '#e6fff7';
  ctx.fillRect(w * 0.5 - 6, h * 0.5 - 18, 12, 36);
  ctx.fillRect(w * 0.5 - 18, h * 0.5 - 6, 36, 12);
}

function drawPitSignTexture(ctx: CanvasRenderingContext2D, w: number, h: number): void {
  const grad = ctx.createLinearGradient(0, 0, w, 0);
  grad.addColorStop(0, '#043826');
  grad.addColorStop(0.5, '#07583c');
  grad.addColorStop(1, '#043826');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, w, h);

  ctx.fillStyle = '#00ff99';
  ctx.fillRect(0, 0, w, 10);
  ctx.fillRect(0, h - 10, w, 10);

  // Twin bright "+" repair crosses flanking the banner text
  for (const cx of [48, w - 48]) {
    ctx.fillStyle = '#00ff99';
    ctx.fillRect(cx - 8, h * 0.5 - 28, 16, 56);
    ctx.fillRect(cx - 28, h * 0.5 - 8, 56, 16);
  }

  ctx.font = 'italic 900 54px system-ui, -apple-system, sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillStyle = 'rgba(0, 0, 0, 0.45)';
  ctx.fillText('PIT REPAIR', w * 0.5 + 3, h * 0.5 + 3);
  ctx.fillStyle = '#ecfff8';
  ctx.fillText('PIT REPAIR', w * 0.5, h * 0.5);
}

function buildPitStripRibbonGeometry(
  spline: TrackSpline,
  startS: number,
  endS: number,
  dMin: number,
  dMax: number,
): THREE.BufferGeometry {
  const segs = 28;
  const positions: number[] = [];
  const uvs: number[] = [];
  const indices: number[] = [];
  const stripLen = Math.max(1, endS - startS);
  const vRepeat = stripLen / 7.5;

  for (let i = 0; i <= segs; i++) {
    const t = i / segs;
    const s = startS + stripLen * t;
    const smp = spline.sampleAtS(s);
    const lift = 0.068;
    const lx = smp.pos.x + smp.right.x * dMin + smp.up.x * lift;
    const ly = smp.pos.y + smp.right.y * dMin + smp.up.y * lift;
    const lz = smp.pos.z + smp.right.z * dMin + smp.up.z * lift;
    const rx = smp.pos.x + smp.right.x * dMax + smp.up.x * lift;
    const ry = smp.pos.y + smp.right.y * dMax + smp.up.y * lift;
    const rz = smp.pos.z + smp.right.z * dMax + smp.up.z * lift;
    positions.push(lx, ly, lz, rx, ry, rz);
    uvs.push(0, t * vRepeat, 1, t * vRepeat);
    if (i < segs) {
      const a = i * 2;
      const b = a + 1;
      const c = a + 2;
      const d = a + 3;
      indices.push(a, b, c, b, d, c);
    }
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geo.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  geo.setIndex(indices);
  geo.computeVertexNormals();
  return geo;
}

/**
 * Build the glowing neon-emerald F-Zero / Daytona drive-through Pit Repair Strip along the
 * right outer lane near Start/Finish, plus verge indicator beacons and an entry sign.
 */
export function buildPitRepairStrip(
  group: THREE.Group,
  spline: TrackSpline,
  theme: TrackThemePalette,
  disposables: Disposable[],
  animatedProps: AnimatedProp[],
): void {
  const strip = getPitStripBounds(spline);
  const stripTex = createCanvasTexture(256, 256, drawPitStripTexture);
  stripTex.wrapS = THREE.ClampToEdgeWrapping;
  stripTex.wrapT = THREE.RepeatWrapping;

  const ribbonGeo = buildPitStripRibbonGeometry(
    spline,
    strip.startS,
    strip.endS,
    strip.dMin,
    strip.dMax,
  );
  const ribbonMat = new THREE.MeshBasicMaterial({
    map: stripTex,
    transparent: true,
    opacity: theme.isNight ? 0.95 : 0.88,
    depthWrite: false,
    polygonOffset: true,
    polygonOffsetFactor: -2,
    polygonOffsetUnits: -2,
  });
  const ribbonMesh = new THREE.Mesh(ribbonGeo, ribbonMat);
  ribbonMesh.name = 'pit-repair-strip';
  ribbonMesh.renderOrder = 2;
  group.add(ribbonMesh);
  disposables.push(stripTex, ribbonGeo, ribbonMat);

  animatedProps.push({
    obj: ribbonMesh,
    update: (t) => {
      stripTex.offset.y = -((t * 1.45) % 1);
    },
  });

  // Glowing emerald verge beacons along the outer edge of the Pit Strip (1 InstancedMesh draw call)
  const beaconCount = 11;
  const beaconGeo = new THREE.BoxGeometry(0.32, 1.55, 0.32);
  const beaconMat = new THREE.MeshBasicMaterial({ color: '#00ff99' });
  const beacons = new THREE.InstancedMesh(beaconGeo, beaconMat, beaconCount);
  const dummy = new THREE.Object3D();
  const basisMat = new THREE.Matrix4();
  const q = new THREE.Quaternion();
  for (let i = 0; i < beaconCount; i++) {
    const s = strip.startS + ((strip.endS - strip.startS) * i) / (beaconCount - 1);
    const smp = spline.sampleAtS(s);
    const dOut = smp.halfWidth + spline.def.wallOffset + 0.38;
    makeTrackBasisQuaternion(smp, basisMat, q);
    dummy.position.set(
      smp.pos.x + smp.right.x * dOut + smp.up.x * 1.65,
      smp.pos.y + smp.right.y * dOut + smp.up.y * 1.65,
      smp.pos.z + smp.right.z * dOut + smp.up.z * 1.65,
    );
    dummy.quaternion.copy(q);
    dummy.scale.set(1, 1, 1);
    dummy.updateMatrix();
    beacons.setMatrixAt(i, dummy.matrix);
  }
  beacons.instanceMatrix.needsUpdate = true;
  group.add(beacons);
  disposables.push(beaconGeo, beaconMat);

  // Cantilevered overhead neon-emerald "PIT REPAIR" entry arch directly over the Pit Strip!
  const entrySmp = spline.sampleAtS(spline.wrapS(strip.startS));
  const towerD = entrySmp.halfWidth + spline.def.wallOffset + 1.35;
  const bannerSpan = strip.dMax - strip.dMin + 1.4;
  makeTrackBasisQuaternion(entrySmp, basisMat, q);
  const signTex = createCanvasTexture(512, 128, drawPitSignTexture);
  const signMat = new THREE.MeshBasicMaterial({ map: signTex });
  const neonTrimMat = new THREE.MeshBasicMaterial({ color: '#00ff99' });
  const frameMat = createArcadeFacetMaterial(theme, {
    color: '#084c35',
    emissive: '#006640',
    specStrength: 0.4,
  });
  const archGroup = new THREE.Group();
  archGroup.name = 'pit-repair-arch';
  archGroup.position.set(entrySmp.pos.x, entrySmp.pos.y, entrySmp.pos.z);
  archGroup.quaternion.copy(q);

  // Right-verge vertical support column (strictly outside barrier) + overhead cantilever arm
  const postGeo = new THREE.BoxGeometry(0.55, 6.4, 0.72);
  const postMesh = new THREE.Mesh(postGeo, frameMat);
  postMesh.position.set(towerD, 3.0, 0);
  archGroup.add(postMesh);

  const postNeonGeo = new THREE.BoxGeometry(0.16, 6.0, 0.8);
  const postNeonMesh = new THREE.Mesh(postNeonGeo, neonTrimMat);
  postNeonMesh.position.set(towerD - 0.25, 3.1, 0);
  archGroup.add(postNeonMesh);

  const armLen = Math.max(2.0, towerD - strip.dMin + 0.5);
  const armGeo = new THREE.BoxGeometry(armLen, 0.36, 0.48);
  const armMesh = new THREE.Mesh(armGeo, frameMat);
  armMesh.position.set(towerD - armLen * 0.5, 6.05, 0);
  archGroup.add(armMesh);

  const boardGeo = new THREE.BoxGeometry(bannerSpan, 1.45, 0.32);
  const boardMesh = new THREE.Mesh(boardGeo, [
    frameMat,
    frameMat,
    frameMat,
    frameMat,
    signMat,
    signMat,
  ]);
  boardMesh.position.set(strip.dCenter, 5.25, 0);
  archGroup.add(boardMesh);

  const glowBarGeo = new THREE.BoxGeometry(bannerSpan + 0.3, 0.16, 0.4);
  const glowBarMesh = new THREE.Mesh(glowBarGeo, neonTrimMat);
  glowBarMesh.position.set(strip.dCenter, 4.46, 0);
  archGroup.add(glowBarMesh);

  group.add(archGroup);
  disposables.push(
    signTex,
    signMat,
    neonTrimMat,
    frameMat,
    postGeo,
    postNeonGeo,
    armGeo,
    boardGeo,
    glowBarGeo,
  );
}
