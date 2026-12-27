import * as THREE from 'three';
import type { SplineSample } from '../../sim/spline';
import { createArcadeFacetMaterial, createBuildingWindowMaterial } from '../shaders';
import {
  appendOverheadArchLegs,
  createCanvasTexture,
  hasArchSConflict,
  isOverheadArchClear3D,
  makeTrackBasisQuaternion,
  mergeGeometries,
  paintGeometry,
  type SceneryContext,
} from './trackUtils';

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

function findNeoTokyoSpireSpot(sctx: SceneryContext): { x: number; z: number } | null {
  const { spline, terrain } = sctx;
  for (const frac of [0.22, 0.45, 0.72, 0.88]) {
    const anchor = spline.sampleAtS(spline.totalLength * frac);
    for (const side of [-1, 1]) {
      for (const dist of [165, 200, 240, 285]) {
        const cx = anchor.pos.x + anchor.flatRight.x * side * dist;
        const cz = anchor.pos.z + anchor.flatRight.z * side * dist;
        if (terrain.isClearOfTrack(cx, cz, 40)) {
          return { x: cx, z: cz };
        }
      }
    }
  }
  return null;
}

function buildNeoTokyoSpire(sctx: SceneryContext): void {
  const { group, theme, terrain, disposables, animatedProps, waterY } = sctx;
  const spot = findNeoTokyoSpireSpot(sctx);
  if (!spot) return;

  const { x: spX, z: spZ } = spot;
  const spBaseY = Math.min(terrain.sampleY(spX, spZ), waterY) - 4;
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

interface SkylineAccum {
  bMats: THREE.Matrix4[];
  bCols: THREE.Color[];
  nMats: THREE.Matrix4[];
  nCols: THREE.Color[];
  holoMatricesA: THREE.Matrix4[];
  holoMatricesB: THREE.Matrix4[];
}

const NEOTOKYO_BLDG_PALETTE = ['#181e3d', '#212752', '#141936', '#292152'];
const NEOTOKYO_CROWN_PALETTE = ['#00f5ff', '#ff2a85', '#ffbe0b', '#9d4edd'];

function tryAddNeoTokyoBuilding(
  smp: SplineSample,
  side: number,
  sctx: SceneryContext,
  acc: SkylineAccum,
): void {
  const { spline, terrain, rng, dummy, waterY } = sctx;
  if (rng() > 0.76) return;
  const h = 44 + rng() * 155;
  const sx = 0.78 + rng() * 1.15;
  const sz = 0.78 + rng() * 1.15;
  const rad = 12.6 * Math.hypot(sx, sz) + 3.0;
  const dist = smp.halfWidth + spline.def.wallOffset + rad + 8 + rng() * 90;
  const px = smp.pos.x + smp.flatRight.x * side * dist;
  const pz = smp.pos.z + smp.flatRight.z * side * dist;
  if (!terrain.isClearOfTrack(px, pz, rad)) return;

  const baseY = Math.min(terrain.sampleY(px, pz), waterY) - 4;
  const yaw = Math.atan2(smp.tangent.x, smp.tangent.z);
  dummy.position.set(px, baseY, pz);
  dummy.rotation.set(0, yaw, 0);
  dummy.scale.set(sx, h, sz);
  dummy.updateMatrix();
  acc.bMats.push(dummy.matrix.clone());
  acc.bCols.push(
    new THREE.Color(NEOTOKYO_BLDG_PALETTE[Math.floor(rng() * NEOTOKYO_BLDG_PALETTE.length)]),
  );
  terrain.addExclusionZone(px, pz, rad);

  const roofY = baseY + h;
  dummy.position.set(px, roofY - 4.5, pz);
  dummy.scale.set(sx, 1.2, sz);
  dummy.updateMatrix();
  acc.nMats.push(dummy.matrix.clone());
  acc.nCols.push(
    new THREE.Color(NEOTOKYO_CROWN_PALETTE[Math.floor(rng() * NEOTOKYO_CROWN_PALETTE.length)]),
  );

  if (h > 85 && rng() < 0.34) {
    dummy.position.set(px, roofY + 8.5, pz);
    dummy.rotation.set(0, Math.atan2(-smp.flatRight.x * side, -smp.flatRight.z * side), 0);
    dummy.scale.set(1, 1, 1);
    dummy.updateMatrix();
    const target =
      acc.holoMatricesA.length <= acc.holoMatricesB.length ? acc.holoMatricesA : acc.holoMatricesB;
    target.push(dummy.matrix.clone());
  }
}

function buildNeoTokyoSkyline(sctx: SceneryContext): {
  holoMatricesA: THREE.Matrix4[];
  holoMatricesB: THREE.Matrix4[];
} {
  const { group, spline, theme, disposables } = sctx;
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

  const acc: SkylineAccum = {
    bMats: [],
    bCols: [],
    nMats: [],
    nCols: [],
    holoMatricesA: [],
    holoMatricesB: [],
  };

  const bldgStep = Math.max(1, Math.round(16 / spline.sampleStep));
  for (let i = 0; i < spline.sampleCount; i += bldgStep) {
    const smp = spline.samples[i];
    for (const side of [-1, 1]) {
      tryAddNeoTokyoBuilding(smp, side, sctx, acc);
    }
  }
  if (acc.bMats.length > 0) {
    const towers = new THREE.InstancedMesh(bldgGeo, bldgMat, acc.bMats.length);
    const crowns = new THREE.InstancedMesh(neonCrownGeo, neonCrownMat, acc.nMats.length);
    acc.bMats.forEach((m, idx) => {
      towers.setMatrixAt(idx, m);
      towers.setColorAt(idx, acc.bCols[idx]);
      crowns.setMatrixAt(idx, acc.nMats[idx]);
      crowns.setColorAt(idx, acc.nCols[idx]);
    });
    if (towers.instanceColor) towers.instanceColor.needsUpdate = true;
    if (crowns.instanceColor) crowns.instanceColor.needsUpdate = true;
    group.add(towers, crowns);
  }
  return { holoMatricesA: acc.holoMatricesA, holoMatricesB: acc.holoMatricesB };
}

function buildNeoTokyoHoloBillboards(
  sctx: SceneryContext,
  holoMatricesA: THREE.Matrix4[],
  holoMatricesB: THREE.Matrix4[],
): void {
  const { group, theme, disposables } = sctx;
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
  const basisMat = new THREE.Matrix4();
  const q = new THREE.Quaternion();
  const archStart = Math.round(62 / spline.sampleStep);
  const archEnd = spline.sampleCount - Math.round(48 / spline.sampleStep);
  const archStep = Math.max(1, Math.round(130 / spline.sampleStep));

  for (let i = archStart; i < archEnd; i += archStep) {
    const smp = spline.samples[i];
    if (hasArchSConflict(spline, occupiedArchS, smp.s, 42)) continue;

    const halfSpan = smp.halfWidth + spline.def.wallOffset + 0.94;
    if (
      !isOverheadArchClear3D(smp, halfSpan, terrain, {
        pad: 2.2,
        legMinYOff: -1.8,
        legMaxYOff: 10.6,
        centerMinYOff: 8.5,
        centerMaxYOff: 10.6,
        localS: smp.s,
        ignoreWindowM: 40,
      })
    ) {
      continue;
    }

    makeTrackBasisQuaternion(smp, basisMat, q);
    dummy.position.set(
      smp.pos.x + smp.up.x * 9.8,
      smp.pos.y + smp.up.y * 9.8,
      smp.pos.z + smp.up.z * 9.8,
    );
    dummy.quaternion.copy(q);
    dummy.scale.set(halfSpan * 2 + 0.85, 1, 1);
    dummy.updateMatrix();
    archMatrices.push(dummy.matrix.clone());

    appendOverheadArchLegs(smp, halfSpan, terrain, waterY, 9.8, -1.65, q, dummy, legMatrices);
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

export function buildNeoTokyoScenery(sctx: SceneryContext): void {
  buildNeoTokyoSpire(sctx);
  const { holoMatricesA, holoMatricesB } = buildNeoTokyoSkyline(sctx);
  buildNeoTokyoHoloBillboards(sctx, holoMatricesA, holoMatricesB);
  buildNeoTokyoArches(sctx);
}

function buildFantasyCyberPillars(sctx: SceneryContext): void {
  const { group, spline, theme, terrain, disposables, rng, dummy, waterY } = sctx;
  const { sampleY, isClearOfTrack } = terrain;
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

function isEnergyRingClear3D(
  smp: SplineSample,
  rcx: number,
  rcy: number,
  rcz: number,
  outerR: number,
  terrain: SceneryContext['terrain'],
): boolean {
  const yMin = rcy - outerR - 1.0;
  const yMax = rcy + outerR + 1.0;
  for (const latFrac of [-0.65, 0, 0.65]) {
    const px = rcx + smp.right.x * outerR * latFrac;
    const pz = rcz + smp.right.z * outerR * latFrac;
    if (!terrain.isClearOfNonLocalTrack3D(px, pz, outerR * 0.45, yMin, yMax, smp.s, 48)) {
      return false;
    }
  }
  return true;
}

function buildFantasyEnergyRings(sctx: SceneryContext): void {
  const { group, spline, theme, terrain, occupiedArchS, disposables, animatedProps } = sctx;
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
  const ringPalette = ['#00f5d4', '#ff007f', '#ffea00', '#9d4edd'];
  const ringAnchors: Array<{
    pos: THREE.Vector3;
    baseQuat: THREE.Quaternion;
    scale: number;
    speed: number;
    phase: number;
    col: THREE.Color;
  }> = [];

  const basisMat = new THREE.Matrix4();
  const rStart = Math.round(58 / spline.sampleStep);
  const rEnd = spline.sampleCount - Math.round(48 / spline.sampleStep);
  const rStep = Math.max(1, Math.round(140 / spline.sampleStep));

  for (let i = rStart; i < rEnd; i += rStep) {
    const smp = spline.samples[i];
    if (hasArchSConflict(spline, occupiedArchS, smp.s, 42)) continue;

    const clearHalfW = smp.halfWidth + spline.def.wallOffset + 1.5;
    const reqInnerR = Math.hypot(clearHalfW, Math.max(ringCenterH, 7.2 - ringCenterH)) + 1.1;
    const scale = Math.max(1.0, reqInnerR / baseInnerR);
    const outerR = baseOuterR * scale;

    const rcx = smp.pos.x + smp.up.x * ringCenterH;
    const rcy = smp.pos.y + smp.up.y * ringCenterH;
    const rcz = smp.pos.z + smp.up.z * ringCenterH;
    if (!isEnergyRingClear3D(smp, rcx, rcy, rcz, outerR, terrain)) continue;

    ringAnchors.push({
      pos: new THREE.Vector3(rcx, rcy, rcz),
      baseQuat: makeTrackBasisQuaternion(smp, basisMat, new THREE.Quaternion()),
      scale,
      speed: ringAnchors.length % 2 === 0 ? 0.62 : -0.62,
      phase: ringAnchors.length * 0.7,
      col: new THREE.Color(ringPalette[ringAnchors.length % ringPalette.length]),
    });
  }

  if (ringAnchors.length === 0) return;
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

function buildFantasyFloatingIslands(sctx: SceneryContext): void {
  const { group, spline, theme, terrain, disposables, animatedProps, rng } = sctx;
  const { isClearOfTrack } = terrain;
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

export function buildFantasyScenery(sctx: SceneryContext): void {
  buildFantasyCyberPillars(sctx);
  buildFantasyEnergyRings(sctx);
  buildFantasyFloatingIslands(sctx);
}
