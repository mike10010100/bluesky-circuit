import * as THREE from 'three';
import type { SplineSample } from '../../sim/spline';
import { createArcadeFacetMaterial, createBuildingWindowMaterial } from '../shaders';
import {
  makeTrackBasisQuaternion,
  mergeGeometries,
  paintGeometry,
  type SceneryContext,
} from './trackUtils';

function isBridgeCandidateClear(cand: SplineSample, sctx: SceneryContext): boolean {
  const { spline, terrain } = sctx;
  const hs = cand.halfWidth + spline.def.wallOffset + 3.2;
  const lx = cand.pos.x - cand.right.x * hs;
  const lz = cand.pos.z - cand.right.z * hs;
  const rx = cand.pos.x + cand.right.x * hs;
  const rz = cand.pos.z + cand.right.z * hs;
  const deckL = cand.pos.y - cand.right.y * hs;
  const deckR = cand.pos.y + cand.right.y * hs;

  if (
    !terrain.isClearOfNonLocalTrack3D(
      lx,
      lz,
      3.5,
      Math.min(terrain.sampleY(lx, lz), deckL) - 4,
      deckL + 48,
      cand.s,
      45,
    ) ||
    !terrain.isClearOfNonLocalTrack3D(
      rx,
      rz,
      3.5,
      Math.min(terrain.sampleY(rx, rz), deckR) - 4,
      deckR + 48,
      cand.s,
      45,
    )
  ) {
    return false;
  }

  for (const zDir of [-1, 1]) {
    const cxL = lx - cand.tangent.x * zDir * 32;
    const czL = lz - cand.tangent.z * zDir * 32;
    const cxR = rx - cand.tangent.x * zDir * 32;
    const czR = rz - cand.tangent.z * zDir * 32;
    if (
      !terrain.isClearOfNonLocalTrack3D(cxL, czL, 2.5, deckL + 6, deckL + 46, cand.s, 55) ||
      !terrain.isClearOfNonLocalTrack3D(cxR, czR, 2.5, deckR + 6, deckR + 46, cand.s, 55)
    ) {
      return false;
    }
  }
  return true;
}

function findSuspensionBridgeSample(sctx: SceneryContext): SplineSample | null {
  const { spline } = sctx;
  let bridgeSmp: SplineSample | null = null;
  let bestScore = Infinity;
  for (const sOff of [0, -25, 25, -50, 50]) {
    const sCand = spline.wrapS(spline.totalLength * 0.48 + sOff);
    const cand = spline.sampleAtS(sCand);
    if (!isBridgeCandidateClear(cand, sctx)) continue;
    const score = Math.abs(cand.curvature) * 1000 + Math.abs(sOff) * 0.1;
    if (score < bestScore) {
      bestScore = score;
      bridgeSmp = cand;
    }
  }
  return bridgeSmp;
}

function buildAmericanaSuspensionBridge(sctx: SceneryContext): void {
  const { group, spline, theme, terrain, disposables } = sctx;
  const bridgeSmp = findSuspensionBridgeSample(sctx);
  if (!bridgeSmp) return;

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
    const localGround = terrain.sampleY(px, pz);
    const dropNeeded = Math.max(3.0, (deckY - localGround) / Math.max(0.85, bridgeSmp.up.y) + 4.0);
    const botY = -dropNeeded;
    const lowerH = 23.0 - botY;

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
  makeTrackBasisQuaternion(bridgeSmp, new THREE.Matrix4(), bridgeMesh.quaternion);
  group.add(bridgeMesh);
  disposables.push(bridgeGeo, bridgeRedMat);
}

function buildAmericanaMesas(sctx: SceneryContext): void {
  const { group, theme, terrain, disposables, rng, dummy } = sctx;
  const { cx: trackCx, cz: trackCz, sampleY, isClearOfTrack } = terrain;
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

export function buildAmericanaScenery(sctx: SceneryContext): void {
  buildAmericanaSuspensionBridge(sctx);
  buildAmericanaMesas(sctx);
  buildAmericanaFloodlights(sctx);
  buildAmericanaCacti(sctx);
}

function buildOutbackWindTurbines(sctx: SceneryContext): void {
  const { group, spline, theme, terrain, disposables, animatedProps, rng, dummy } = sctx;
  const { sampleY, isClearOfTrack } = terrain;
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

function addOrDisposeInstancedProp(
  group: THREE.Group,
  geo: THREE.BufferGeometry,
  mat: THREE.Material,
  mats: THREE.Matrix4[],
  disposables: SceneryContext['disposables'],
): void {
  if (mats.length > 0) {
    const inst = new THREE.InstancedMesh(geo, mat, mats.length);
    mats.forEach((m, idx) => inst.setMatrixAt(idx, m));
    group.add(inst);
    disposables.push(geo, mat);
  } else {
    geo.dispose();
    mat.dispose();
  }
}

function buildOutbackScrubAndBoulders(sctx: SceneryContext): void {
  const { group, spline, theme, terrain, disposables, rng, dummy } = sctx;
  const { sampleY, isClearOfTrack } = terrain;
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
      (isBoulder ? boulderMats : scrubMats).push(dummy.matrix.clone());
    }
  }
  addOrDisposeInstancedProp(group, boulderGeo, boulderMat, boulderMats, disposables);
  addOrDisposeInstancedProp(group, scrubGeo, scrubMat, scrubMats, disposables);
}

export function buildOutbackScenery(sctx: SceneryContext): void {
  buildOutbackWindTurbines(sctx);
  buildOutbackRockArches(sctx);
  buildOutbackMonoliths(sctx);
  buildOutbackScrubAndBoulders(sctx);
}

function buildFrostResearchDomes(sctx: SceneryContext): void {
  const { group, spline, theme, terrain, disposables, rng, dummy, waterY } = sctx;
  const { sampleY, isClearOfTrack } = terrain;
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

export function buildFrostScenery(sctx: SceneryContext): void {
  buildFrostResearchDomes(sctx);
  buildFrostCrystalMonoliths(sctx);
  buildFrostSpruceTrees(sctx);
  buildFrostIcebergs(sctx);
}
