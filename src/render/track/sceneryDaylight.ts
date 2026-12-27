import * as THREE from 'three';
import { createArcadeFacetMaterial, createBuildingWindowMaterial } from '../shaders';
import {
  makeTrackBasisQuaternion,
  mergeGeometries,
  paintGeometry,
  type SceneryContext,
} from './trackUtils';

function findCoastalFerrisWheelSpot(
  sctx: SceneryContext,
): { x: number; z: number; yaw: number } | null {
  const { spline, terrain } = sctx;
  const wheelFracs = [0.14, 0.28, 0.62, 0.78];
  const wheelDists = [84, 108, 136];
  for (const frac of wheelFracs) {
    const anchor = spline.sampleAtS(spline.totalLength * frac);
    for (const side of [-1, 1]) {
      for (const dist of wheelDists) {
        const cx = anchor.pos.x + anchor.flatRight.x * side * dist;
        const cz = anchor.pos.z + anchor.flatRight.z * side * dist;
        if (terrain.isClearOfTrack(cx, cz, 34)) {
          return {
            x: cx,
            z: cz,
            yaw: Math.atan2(anchor.tangent.x, anchor.tangent.z) + Math.PI * 0.5,
          };
        }
      }
    }
  }
  return null;
}

function buildFerrisWheelSpinner(sctx: SceneryContext): THREE.Group {
  const { theme, disposables } = sctx;
  const spinner = new THREE.Group();
  spinner.position.set(0, 40, 0);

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

  return spinner;
}

function buildCoastalFerrisWheel(sctx: SceneryContext): void {
  const { group, theme, terrain, disposables, animatedProps, waterY } = sctx;
  const spot = findCoastalFerrisWheelSpot(sctx);
  if (!spot) return;

  const { x: wheelX, z: wheelZ, yaw: wheelYaw } = spot;
  const cosW = Math.cos(wheelYaw);
  const sinW = Math.sin(wheelYaw);
  let minWheelG = Math.min(terrain.sampleY(wheelX, wheelZ), waterY);
  for (const lx of [-13, 13]) {
    for (const lz of [-5.5, 5.5]) {
      const g = terrain.sampleY(wheelX + lx * cosW + lz * sinW, wheelZ - lx * sinW + lz * cosW);
      if (g < minWheelG) minWheelG = g;
    }
  }
  const wheelBaseY = Math.max(terrain.sampleY(wheelX, wheelZ) - 1.5, waterY - 1.0);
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

  const spinner = buildFerrisWheelSpinner(sctx);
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

function buildCoastalVillas(sctx: SceneryContext): void {
  const { group, spline, theme, terrain, disposables, rng, dummy, waterY } = sctx;
  const { sampleY, isClearOfTrack } = terrain;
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

function buildPalmCrownGeometry(topX: number, topY: number): THREE.BufferGeometry {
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
  return crownGeo;
}

function buildCoastalPalms(sctx: SceneryContext): void {
  const { group, spline, theme, terrain, disposables, rng, dummy, waterY } = sctx;
  const { sampleY, isClearOfTrack } = terrain;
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
  const crownGeo = buildPalmCrownGeometry(1.65, 9.0);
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

function buildUmbrellaGeometry(): THREE.BufferGeometry {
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
  return mergeGeometries(umbParts, true);
}

function buildCoastalUmbrellas(sctx: SceneryContext): void {
  const { group, spline, theme, terrain, disposables, rng, dummy, waterY } = sctx;
  const { sampleY, isClearOfTrack } = terrain;
  const umbGeo = buildUmbrellaGeometry();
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

export function buildCoastalScenery(sctx: SceneryContext): void {
  buildCoastalFerrisWheel(sctx);
  buildCoastalVillas(sctx);
  buildCoastalPalms(sctx);
  buildCoastalUmbrellas(sctx);
  buildCoastalSailboats(sctx);
}

function isCableSpanClear(
  prev: { x: number; z: number },
  px: number,
  pz: number,
  isClearOfTrack: (x: number, z: number, pad: number) => boolean,
): boolean {
  for (let step = 1; step <= 5; step++) {
    const t = step / 6;
    if (!isClearOfTrack(prev.x + (px - prev.x) * t, prev.z + (pz - prev.z) * t, 8)) {
      return false;
    }
  }
  return true;
}

function findSkiLiftPylonRun(
  sctx: SceneryContext,
  liftBaseX: number,
  liftBaseZ: number,
  liftDirX: number,
  liftDirZ: number,
): Array<{ x: number; y: number; z: number }> {
  const { sampleY, isClearOfTrack } = sctx.terrain;
  let bestRun: Array<{ x: number; y: number; z: number }> = [];
  let curRun: Array<{ x: number; y: number; z: number }> = [];
  for (let k = -2; k <= 2; k++) {
    const px = liftBaseX + liftDirX * k * 48;
    const pz = liftBaseZ + liftDirZ * k * 48;
    const spanOk =
      curRun.length === 0 || isCableSpanClear(curRun[curRun.length - 1], px, pz, isClearOfTrack);
    if (isClearOfTrack(px, pz, 12) && spanOk) {
      curRun.push({ x: px, y: sampleY(px, pz), z: pz });
      if (curRun.length > bestRun.length) bestRun = [...curRun];
    } else {
      curRun = [];
    }
  }
  return bestRun;
}

function buildAlpineSkiLift(sctx: SceneryContext): void {
  const { group, spline, theme, terrain, disposables, animatedProps, dummy } = sctx;
  const liftAnchor = spline.sampleAtS(spline.totalLength * 0.32);
  const liftDirX = liftAnchor.tangent.x;
  const liftDirZ = liftAnchor.tangent.z;
  const liftYaw = Math.atan2(liftDirX, liftDirZ);
  const liftBaseX = liftAnchor.pos.x + liftAnchor.flatRight.x * 66;
  const liftBaseZ = liftAnchor.pos.z + liftAnchor.flatRight.z * 66;

  const pylonPts = findSkiLiftPylonRun(sctx, liftBaseX, liftBaseZ, liftDirX, liftDirZ);
  if (pylonPts.length < 2) return;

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

function buildAlpineChalets(sctx: SceneryContext): void {
  const { group, spline, theme, terrain, disposables, rng, dummy } = sctx;
  const { sampleY, isClearOfTrack } = terrain;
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

export function buildAlpineScenery(sctx: SceneryContext): void {
  buildAlpineSkiLift(sctx);
  buildAlpineChalets(sctx);
  buildAlpinePines(sctx);
  buildAlpinePeaks(sctx);
}

interface AqueductBay {
  x: number;
  z: number;
  gy: number;
}

interface AqueductPlacement {
  bays: AqueductBay[];
  yaw: number;
  dirX: number;
  dirZ: number;
}

function buildAqueductArchGeometry(): THREE.BufferGeometry {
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
  return mergeGeometries(aqArchParts, true);
}

function findContiguousAqueductBays(
  baseX: number,
  baseZ: number,
  dX: number,
  dZ: number,
  sampleY: (x: number, z: number) => number,
  isClearOfTrack: (x: number, z: number, pad: number) => boolean,
): AqueductBay[] {
  let best: AqueductBay[] = [];
  let cur: AqueductBay[] = [];
  for (let k = -6; k <= 6; k++) {
    const px = baseX + dX * k * 16.0;
    const pz = baseZ + dZ * k * 16.0;
    const mx = px + dX * 8.0;
    const mz = pz + dZ * 8.0;
    const ex = px + dX * 16.0;
    const ez = pz + dZ * 16.0;
    if (isClearOfTrack(px, pz, 7.0) && isClearOfTrack(mx, mz, 7.0) && isClearOfTrack(ex, ez, 7.0)) {
      cur.push({ x: px, z: pz, gy: sampleY(px, pz) });
      if (cur.length > best.length) best = [...cur];
    } else {
      cur = [];
    }
  }
  return best;
}

function findBestAqueductPlacement(sctx: SceneryContext): AqueductPlacement {
  const { spline, terrain } = sctx;
  let best: AqueductPlacement = { bays: [], yaw: 0, dirX: 0, dirZ: 1 };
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
        const candidate = findContiguousAqueductBays(
          baseX,
          baseZ,
          dX,
          dZ,
          terrain.sampleY,
          terrain.isClearOfTrack,
        );
        if (candidate.length > best.bays.length) {
          best = { bays: candidate, yaw, dirX: dX, dirZ: dZ };
        }
        if (best.bays.length >= 10) return best;
      }
    }
  }
  return best;
}

function buildEuropeAqueduct(sctx: SceneryContext): void {
  const { group, theme, terrain, disposables, dummy, waterY } = sctx;
  const aqArchGeo = buildAqueductArchGeometry();
  const aqPierGeo = paintGeometry(new THREE.BoxGeometry(3.4, 1.0, 3.8), '#dfd0b4');
  const aqMat = createArcadeFacetMaterial(theme, { vertexColors: true, specStrength: 0.16 });

  const best = findBestAqueductPlacement(sctx);
  if (best.bays.length < 2) {
    aqArchGeo.dispose();
    aqPierGeo.dispose();
    aqMat.dispose();
    return;
  }

  let maxPierG = -Infinity;
  const pierPts: AqueductBay[] = [...best.bays];
  const lastBay = best.bays[best.bays.length - 1];
  const endX = lastBay.x + best.dirX * 16.0;
  const endZ = lastBay.z + best.dirZ * 16.0;
  pierPts.push({ x: endX, z: endZ, gy: terrain.sampleY(endX, endZ) });
  for (const p of pierPts) {
    if (p.gy > maxPierG) maxPierG = p.gy;
  }
  const channelBaseY = maxPierG - 5.5;

  const aqArchInst = new THREE.InstancedMesh(aqArchGeo, aqMat, best.bays.length);
  aqArchInst.name = 'europe-roman-aqueduct-arches';
  best.bays.forEach((b, idx) => {
    dummy.position.set(b.x, channelBaseY, b.z);
    dummy.rotation.set(0, best.yaw, 0);
    dummy.scale.set(1, 1, 1);
    dummy.updateMatrix();
    aqArchInst.setMatrixAt(idx, dummy.matrix);
    terrain.addExclusionZone(b.x, b.z, 7.5);
    terrain.addExclusionZone(b.x + best.dirX * 8.0, b.z + best.dirZ * 8.0, 7.5);
  });
  terrain.addExclusionZone(endX, endZ, 7.5);

  const aqPierInst = new THREE.InstancedMesh(aqPierGeo, aqMat, pierPts.length);
  aqPierInst.name = 'europe-roman-aqueduct';
  pierPts.forEach((p, idx) => {
    const floorY = Math.min(p.gy, waterY) - 4.0;
    const topY = channelBaseY + 23.0;
    const pierH = Math.max(4.0, topY - floorY);
    dummy.position.set(p.x, floorY + pierH * 0.5, p.z);
    dummy.rotation.set(0, best.yaw, 0);
    dummy.scale.set(1, pierH, 1);
    dummy.updateMatrix();
    aqPierInst.setMatrixAt(idx, dummy.matrix);
  });
  group.add(aqArchInst, aqPierInst);
  disposables.push(aqArchGeo, aqPierGeo, aqMat);
}

function buildEuropeVillas(sctx: SceneryContext): void {
  const { group, spline, theme, terrain, disposables, rng, dummy, waterY } = sctx;
  const { sampleY, isClearOfTrack } = terrain;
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

interface FlagAnchor {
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
}

function collectEuropeFlagAnchors(sctx: SceneryContext): FlagAnchor[] {
  const { spline, theme, terrain } = sctx;
  const flagPalette = ['#e63946', '#1d7a46', '#0050d8', '#ffd000', '#ffffff', '#ff6b35'];
  const anchors: FlagAnchor[] = [];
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
      const gy = terrain.sampleY(px, pz);
      const col = new THREE.Color(flagPalette[anchors.length % flagPalette.length]);
      const baseYaw = Math.atan2(smp.tangent.x, smp.tangent.z) + 0.5;
      const phase = anchors.length * 0.85;

      if (smp.pos.y - gy <= 2.8) {
        if (!terrain.isClearOfTrack(px, pz, 1.6)) continue;
        anchors.push({
          x: px,
          y: gy - 0.5,
          z: pz,
          upX: 0,
          upY: 1,
          upZ: 0,
          poleQuat: identQuat.clone(),
          baseYaw,
          col,
          phase,
        });
      } else {
        const barLat = side * (smp.halfWidth + spline.def.wallOffset + 0.86);
        const baseH = wallH - 0.5;
        const bx = smp.pos.x + smp.right.x * barLat + smp.up.x * baseH;
        const by = smp.pos.y + smp.right.y * barLat + smp.up.y * baseH;
        const bz = smp.pos.z + smp.right.z * barLat + smp.up.z * baseH;
        if (!terrain.isClearOfNonLocalTrack3D(bx, bz, 1.8, by, by + 12, sWrap, 32)) continue;
        anchors.push({
          x: bx,
          y: by,
          z: bz,
          upX: smp.up.x,
          upY: smp.up.y,
          upZ: smp.up.z,
          poleQuat: makeTrackBasisQuaternion(smp, flagBasis, new THREE.Quaternion()),
          baseYaw,
          col,
          phase,
        });
      }
    }
  }
  return anchors;
}

function buildEuropeRacingFlags(sctx: SceneryContext): void {
  const { group, theme, disposables, animatedProps, dummy } = sctx;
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

  const flagAnchors = collectEuropeFlagAnchors(sctx);
  if (flagAnchors.length === 0) {
    flagPoleGeo.dispose();
    flagPoleMat.dispose();
    flagClothGeo.dispose();
    flagClothMat.dispose();
    return;
  }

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
}

export function buildEuropeScenery(sctx: SceneryContext): void {
  buildEuropeAqueduct(sctx);
  buildEuropeVillas(sctx);
  buildEuropeCypressTrees(sctx);
  buildEuropeRacingFlags(sctx);
}
