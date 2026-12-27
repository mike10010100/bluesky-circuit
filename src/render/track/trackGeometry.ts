import * as THREE from 'three';
import type { SplineSample, TrackSpline } from '../../sim/spline';
import { getChasmGapAtFrac, getDrawbridgeAtFrac } from '../../sim/stuntFeatures';
import type { ChasmGapFeature, DrawbridgeFeature, TrackThemePalette } from '../../sim/types';
import { createArcadeFacetMaterial } from '../shaders';
import {
  addTrackQuad,
  makeTrackBasisQuaternion,
  sampleOffsetPoint,
  type Disposable,
} from './trackUtils';

interface RoadRibbonBuffers {
  positions: number[];
  normals: number[];
  uvs: number[];
  curvatures: number[];
  indices: number[];
}

function appendRoadVertex(
  buf: RoadRibbonBuffers,
  smp: SplineSample,
  d: number,
  yLift: number,
  u: number,
  sVal: number,
): void {
  buf.positions.push(
    smp.pos.x + smp.right.x * d + smp.up.x * yLift,
    smp.pos.y + smp.right.y * d + smp.up.y * yLift,
    smp.pos.z + smp.right.z * d + smp.up.z * yLift,
  );
  buf.normals.push(smp.up.x, smp.up.y, smp.up.z);
  buf.uvs.push(u, sVal);
  buf.curvatures.push(smp.curvature);
}

function appendRoadBypassCatwalk(
  buf: RoadRibbonBuffers,
  spline: TrackSpline,
  i: number,
  gap: ChasmGapFeature | null,
  db: DrawbridgeFeature | null,
): void {
  const bypassSide = gap?.bypassSide ?? db?.bypassSide;
  if (!bypassSide) return;
  const N = spline.sampleCount;
  const bw = gap ? (gap.bypassWidth ?? 5.2) : (db?.bypassWidth ?? 5.5);
  const s0 = spline.samples[i];
  const s1 = spline.samples[(i + 1) % N];
  const dL0 = bypassSide === 'left' ? -s0.halfWidth : s0.halfWidth - bw;
  const dR0 = bypassSide === 'left' ? -s0.halfWidth + bw : s0.halfWidth;
  const dL1 = bypassSide === 'left' ? -s1.halfWidth : s1.halfWidth - bw;
  const dR1 = bypassSide === 'left' ? -s1.halfWidth + bw : s1.halfWidth;
  const baseV = buf.positions.length / 3;
  const nextS = i + 1 === N ? spline.totalLength : s1.s;
  appendRoadVertex(buf, s0, dL0, 0.03, -1.0, s0.s);
  appendRoadVertex(buf, s0, dR0, 0.03, 1.0, s0.s);
  appendRoadVertex(buf, s1, dL1, 0.03, -1.0, nextS);
  appendRoadVertex(buf, s1, dR1, 0.03, 1.0, nextS);
  buf.indices.push(baseV, baseV + 1, baseV + 2, baseV + 1, baseV + 3, baseV + 2);
}

function appendRoadStripIndices(indices: number[], i: number, cols: number): void {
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

export function buildRoadRibbonGeometry(spline: TrackSpline): THREE.BufferGeometry {
  const N = spline.sampleCount;
  const cols = 4; // left curb outer, left asphalt edge, right asphalt edge, right curb outer
  const buf: RoadRibbonBuffers = {
    positions: [],
    normals: [],
    uvs: [],
    curvatures: [],
    indices: [],
  };
  const uVals = [-1.18, -1.0, 1.0, 1.18];

  for (let i = 0; i <= N; i++) {
    const smp = spline.samples[i % N];
    const sVal = i === N ? spline.totalLength : smp.s;
    const hw = smp.halfWidth;
    const curbW = 1.85;
    const offsets = [-(hw + curbW), -hw, hw, hw + curbW];

    for (let c = 0; c < cols; c++) {
      const yLift = c === 0 || c === 3 ? 0.06 : 0.02;
      appendRoadVertex(buf, smp, offsets[c], yLift, uVals[c], sVal);
    }
  }

  const stuntF = spline.hasStuntFeatures ? spline.def.stuntFeatures : undefined;
  for (let i = 0; i < N; i++) {
    const midFrac = ((i + 0.5) / N) % 1;
    const gap = stuntF ? getChasmGapAtFrac(stuntF, midFrac) : null;
    const db = stuntF ? getDrawbridgeAtFrac(stuntF, midFrac) : null;
    if (gap || db) {
      // Cut open main chasm/drawbridge deck, optionally preserving a narrow side bypass catwalk!
      appendRoadBypassCatwalk(buf, spline, i, gap, db);
      continue;
    }
    appendRoadStripIndices(buf.indices, i, cols);
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(buf.positions, 3));
  geo.setAttribute('normal', new THREE.Float32BufferAttribute(buf.normals, 3));
  geo.setAttribute('uv', new THREE.Float32BufferAttribute(buf.uvs, 2));
  geo.setAttribute('aCurvature', new THREE.Float32BufferAttribute(buf.curvatures, 1));
  geo.setIndex(buf.indices);
  return geo;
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
  s0: SplineSample,
  s1: SplineSample,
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

function appendVergeSegment(
  vPos: number[],
  vCol: number[],
  vIdx: number[],
  s0: SplineSample,
  s1: SplineSample,
  curb0: number,
  curb1: number,
  wall0: number,
  wall1: number,
  vergeY: number,
  shoulderCol: THREE.Color,
): void {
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

function appendNightNeonSegment(
  nLeftPos: number[],
  nLeftIdx: number[],
  nRightPos: number[],
  nRightIdx: number[],
  s0: SplineSample,
  s1: SplineSample,
  wall0: number,
  wall1: number,
  wallH: number,
): void {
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

function appendBridgeApronSegment(
  uPos: number[],
  uIdx: number[],
  s0: SplineSample,
  s1: SplineSample,
  wall0: number,
  wall1: number,
  wallH: number,
  wallT: number,
  apronDrop: number,
): void {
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

function buildBarrierStanchionPosts(
  group: THREE.Group,
  spline: TrackSpline,
  theme: TrackThemePalette,
  wallExtra: number,
  wallH: number,
  wallT: number,
  stuntF: TrackSpline['def']['stuntFeatures'],
  disposables: Disposable[],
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
    makeTrackBasisQuaternion(smp, basisMat, dummy.quaternion);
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
  disposables: Disposable[],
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

interface SurroundingsBuffers {
  vPos: number[];
  vCol: number[];
  vIdx: number[];
  bPos: number[];
  bCol: number[];
  bIdx: number[];
  uPos: number[];
  uIdx: number[];
  nLeftPos: number[];
  nLeftIdx: number[];
  nRightPos: number[];
  nRightIdx: number[];
}

function finalizeSurroundingsMeshes(
  group: THREE.Group,
  theme: TrackThemePalette,
  buf: SurroundingsBuffers,
  disposables: Disposable[],
): void {
  const vergeGeo = new THREE.BufferGeometry();
  vergeGeo.setAttribute('position', new THREE.Float32BufferAttribute(buf.vPos, 3));
  vergeGeo.setAttribute('color', new THREE.Float32BufferAttribute(buf.vCol, 3));
  vergeGeo.setIndex(buf.vIdx);

  const barrierGeo = new THREE.BufferGeometry();
  barrierGeo.setAttribute('position', new THREE.Float32BufferAttribute(buf.bPos, 3));
  barrierGeo.setAttribute('color', new THREE.Float32BufferAttribute(buf.bCol, 3));
  barrierGeo.setIndex(buf.bIdx);

  const undersideGeo = new THREE.BufferGeometry();
  undersideGeo.setAttribute('position', new THREE.Float32BufferAttribute(buf.uPos, 3));
  undersideGeo.setIndex(buf.uIdx);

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
}

interface SurroundingsPalette {
  gA: THREE.Color;
  gB: THREE.Color;
  barA: THREE.Color;
  barB: THREE.Color;
  steelHi: THREE.Color;
  steelLo: THREE.Color;
  plinthCol: THREE.Color;
}

function appendSurroundingsSegment(
  buf: SurroundingsBuffers,
  s0: SplineSample,
  s1: SplineSample,
  wallExtra: number,
  wallH: number,
  wallT: number,
  hasDrawbridge: boolean,
  isNight: boolean,
  pal: SurroundingsPalette,
): void {
  const isLoopSeg = Boolean(s0.isLoop || s1.isLoop);
  const stripe = Math.floor(s0.s / 14) % 2 === 0;
  const wall0 = s0.halfWidth + (s0.isLoop ? 2.05 : wallExtra);
  const wall1 = s1.halfWidth + (s1.isLoop ? 2.05 : wallExtra);

  if (!hasDrawbridge) {
    const vergeColor = stripe ? pal.gA : pal.gB;
    const shoulderCol = isLoopSeg ? pal.steelLo : vergeColor;
    appendVergeSegment(
      buf.vPos,
      buf.vCol,
      buf.vIdx,
      s0,
      s1,
      s0.halfWidth + 1.8,
      s1.halfWidth + 1.8,
      wall0,
      wall1,
      isLoopSeg ? 0.02 : -0.02,
      shoulderCol,
    );
    appendBridgeApronSegment(
      buf.uPos,
      buf.uIdx,
      s0,
      s1,
      wall0,
      wall1,
      wallH,
      wallT,
      isLoopSeg ? -0.95 : -2.2,
    );
  }

  appendBarrierPairSegment(
    buf.bPos,
    buf.bCol,
    buf.bIdx,
    s0,
    s1,
    wall0,
    wall1,
    wallH,
    wallT,
    stripe,
    {
      plinthCol: pal.plinthCol,
      steelLo: pal.steelLo,
      steelHi: pal.steelHi,
      barA: pal.barA,
      wallAccent: stripe ? pal.barA : pal.barB,
    },
  );

  if (isNight) {
    appendNightNeonSegment(
      buf.nLeftPos,
      buf.nLeftIdx,
      buf.nRightPos,
      buf.nRightIdx,
      s0,
      s1,
      wall0,
      wall1,
      wallH,
    );
  }
}

export function buildTrackSurroundings(
  group: THREE.Group,
  spline: TrackSpline,
  theme: TrackThemePalette,
  disposables: Disposable[],
): void {
  const N = spline.sampleCount;
  const wallExtra = spline.def.wallOffset + 0.5;
  const buf: SurroundingsBuffers = {
    vPos: [],
    vCol: [],
    vIdx: [],
    bPos: [],
    bCol: [],
    bIdx: [],
    uPos: [],
    uIdx: [],
    nLeftPos: [],
    nLeftIdx: [],
    nRightPos: [],
    nRightIdx: [],
  };

  const pal: SurroundingsPalette = {
    gA: new THREE.Color(theme.groundColor),
    gB: new THREE.Color(theme.groundAccent),
    barA: new THREE.Color(theme.barrierPrimary),
    barB: new THREE.Color(theme.barrierSecondary),
    steelHi: new THREE.Color(theme.isNight ? '#6e7fa8' : '#e4ebf5'),
    steelLo: new THREE.Color(theme.isNight ? '#374263' : '#96a6bd'),
    plinthCol: new THREE.Color(theme.isNight ? '#28304d' : '#c9d2de'),
  };

  const wallH = theme.isNight ? 1.55 : 1.32;
  const wallT = 0.62;
  const stuntF = spline.hasStuntFeatures ? spline.def.stuntFeatures : undefined;

  for (let i = 0; i < N; i++) {
    const midFrac = ((i + 0.5) / N) % 1;
    // Leave chasm completely open visually so the abyss drop reads unmistakably!
    if (stuntF && getChasmGapAtFrac(stuntF, midFrac)) continue;

    const s0 = spline.samples[i];
    const s1 = spline.samples[(i + 1) % N];
    const hasDrawbridge = Boolean(stuntF && getDrawbridgeAtFrac(stuntF, midFrac));
    appendSurroundingsSegment(
      buf,
      s0,
      s1,
      wallExtra,
      wallH,
      wallT,
      hasDrawbridge,
      theme.isNight,
      pal,
    );
  }

  finalizeSurroundingsMeshes(group, theme, buf, disposables);
  buildBarrierStanchionPosts(group, spline, theme, wallExtra, wallH, wallT, stuntF, disposables);
  buildNightBarrierNeonRibbons(
    group,
    theme,
    buf.nLeftPos,
    buf.nLeftIdx,
    buf.nRightPos,
    buf.nRightIdx,
    disposables,
  );
}
