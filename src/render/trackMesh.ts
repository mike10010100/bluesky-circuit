import * as THREE from 'three';
import { TRACK_THEMES } from '../content/tracks';
import { TrackSpline } from '../sim/spline';
import type { TrackThemePalette } from '../sim/types';
import { createArcadeFacetMaterial, createRoadShaderMaterial, createSkyDomeMaterial } from './shaders';

export interface BuiltTrackScene {
  group: THREE.Group;
  skyMesh: THREE.Mesh;
  skyMaterial: THREE.ShaderMaterial;
  startLightMats: THREE.ShaderMaterial[];
  animatedProps: Array<{ obj: THREE.Object3D; update: (t: number) => void }>;
  dispose: () => void;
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

/**
 * Build the complete 3D environment for a TrackSpline using merged ribbon meshes
 * and THREE.InstancedMesh scenery props to stay under ~35 draw calls per frame.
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

  // 2. Road + Integrated Curbs Ribbon (with real Asphalt / Gravel / Snow-Ice / Mixed Rally shader!)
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
  group.add(roadMesh);
  disposables.push(roadGeo, roadMat);

  // 3. Verge / Grass Shoulder + Outer Barriers + Bridge Deck & Pillars
  const { vergeGeo, barrierGeo, undersideGeo } = buildTrackSurroundings(spline, theme);
  const vergeMat = createArcadeFacetMaterial(theme, {
    vertexColors: true,
    specStrength: 0.08,
    rimStrength: 0.05,
  });
  const barrierMat = createArcadeFacetMaterial(theme, {
    vertexColors: true,
    specStrength: 0.3,
    rimStrength: 0.18,
  });
  const undersideMat = createArcadeFacetMaterial(theme, {
    color: theme.isNight ? '#262b40' : '#6c7585',
    specStrength: 0.12,
    rimStrength: 0.08,
  });

  group.add(new THREE.Mesh(vergeGeo, vergeMat));
  group.add(new THREE.Mesh(barrierGeo, barrierMat));
  group.add(new THREE.Mesh(undersideGeo, undersideMat));
  disposables.push(vergeGeo, vergeMat, barrierGeo, barrierMat, undersideGeo, undersideMat);

  // 4. Sweeping Ground / Ocean Plane + Horizon Mountains
  buildGroundAndHorizon(group, spline, theme, disposables);

  // 5. Iconic Start/Finish Gantry with 5 Live Countdown Lights
  const startLightMats = buildStartGantry(group, spline, theme, disposables);

  // 6. Auto-placed Corner Chevron Warning Boards on Sharp Turns
  buildCornerChevrons(group, spline, theme, disposables);

  // 7. Theme-Specific Instanced Trackside Scenery (Palm trees / Villas / Ferris Wheel / Pines / Skyscrapers / Neon Arches)
  buildThemedScenery(group, spline, theme, disposables, animatedProps);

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
      // Slight raised curb lip
      const yLift = c === 0 || c === 3 ? 0.06 : 0.02;
      positions.push(
        smp.pos.x + smp.right.x * d + smp.up.x * yLift,
        smp.pos.y + smp.right.y * d + smp.up.y * yLift,
        smp.pos.z + smp.right.z * d + smp.up.z * yLift,
      );
      normals.push(smp.up.x, smp.up.y, smp.up.z);
      uvs.push(uVals[c], sVal);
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
  geo.setIndex(indices);
  return geo;
}

function buildTrackSurroundings(
  spline: TrackSpline,
  theme: TrackThemePalette,
): {
  vergeGeo: THREE.BufferGeometry;
  barrierGeo: THREE.BufferGeometry;
  undersideGeo: THREE.BufferGeometry;
} {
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

  const gA = new THREE.Color(theme.groundColor);
  const gB = new THREE.Color(theme.groundAccent);
  const barA = new THREE.Color(theme.barrierPrimary);
  const barB = new THREE.Color(theme.barrierSecondary);

  // Verge strips on left & right (between curb outer edge and barrier wall)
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

  for (let i = 0; i < N; i++) {
    const s0 = spline.samples[i];
    const s1 = spline.samples[(i + 1) % N];
    const stripe = Math.floor(s0.s / 14) % 2 === 0;
    const vergeColor = stripe ? gA : gB;
    const wallColor = stripe ? barA : barB;

    const curb0 = s0.halfWidth + 1.8;
    const curb1 = s1.halfWidth + 1.8;
    const wall0 = s0.halfWidth + wallExtra;
    const wall1 = s1.halfWidth + wallExtra;

    // Left & Right verges
    addQuad(vPos, vIdx, pt(s0, -wall0, -0.02), pt(s0, -curb0, 0.0), pt(s1, -wall1, -0.02), pt(s1, -curb1, 0.0), vCol, vergeColor);
    addQuad(vPos, vIdx, pt(s0, curb0, 0.0), pt(s0, wall0, -0.02), pt(s1, curb1, 0.0), pt(s1, wall1, -0.02), vCol, vergeColor);

    // Outer barrier walls (facing inward + crisp top rail)
    const wallH = theme.isNight ? 1.55 : 1.25;
    const wallT = 0.6;
    // Left wall inner face + top
    addQuad(bPos, bIdx, pt(s0, -wall0, 0), pt(s0, -wall0, wallH), pt(s1, -wall1, 0), pt(s1, -wall1, wallH), bCol, wallColor);
    addQuad(bPos, bIdx, pt(s0, -wall0 - wallT, wallH), pt(s0, -wall0, wallH), pt(s1, -wall1 - wallT, wallH), pt(s1, -wall1, wallH), bCol, barA);
    // Right wall inner face + top
    addQuad(bPos, bIdx, pt(s0, wall0, wallH), pt(s0, wall0, 0), pt(s1, wall1, wallH), pt(s1, wall1, 0), bCol, wallColor);
    addQuad(bPos, bIdx, pt(s0, wall0, wallH), pt(s0, wall0 + wallT, wallH), pt(s1, wall1, wallH), pt(s1, wall1 + wallT, wallH), bCol, barA);

    // Bridge deck apron / skirt hanging below elevated track sections so overpasses look solid from underneath
    const apronDrop = -2.2;
    addQuad(uPos, uIdx, pt(s0, -wall0 - wallT, wallH), pt(s0, -wall0 - wallT, apronDrop), pt(s1, -wall1 - wallT, wallH), pt(s1, -wall1 - wallT, apronDrop));
    addQuad(uPos, uIdx, pt(s0, wall0 + wallT, apronDrop), pt(s0, wall0 + wallT, wallH), pt(s1, wall1 + wallT, apronDrop), pt(s1, wall1 + wallT, wallH));
    addQuad(uPos, uIdx, pt(s0, wall0 + wallT, apronDrop), pt(s0, -wall0 - wallT, apronDrop), pt(s1, wall1 + wallT, apronDrop), pt(s1, -wall1 - wallT, apronDrop));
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

  return { vergeGeo, barrierGeo, undersideGeo };
}

function buildGroundAndHorizon(
  group: THREE.Group,
  spline: TrackSpline,
  theme: TrackThemePalette,
  disposables: Array<{ dispose: () => void }>,
): void {
  // Compute track center for placing surrounding world
  let cx = 0;
  let cz = 0;
  for (const s of spline.samples) {
    cx += s.pos.x;
    cz += s.pos.z;
  }
  cx /= spline.sampleCount;
  cz /= spline.sampleCount;

  // Base terrain plane (sits slightly below y=0 so flat sections blend seamlessly)
  const groundGeo = new THREE.PlaneGeometry(3600, 3600, 32, 32);
  groundGeo.rotateX(-Math.PI / 2);
  const posAttr = groundGeo.attributes.position;
  for (let i = 0; i < posAttr.count; i++) {
    const gx = posAttr.getX(i) + cx;
    const gz = posAttr.getZ(i) + cz;
    const distFromCenter = Math.hypot(gx - cx, gz - cz);
    // Keep inner track basin clean below y = -2.5; raise scenic distant mountains outside 620m
    let gy = theme.waterY !== undefined ? theme.waterY - 1.5 : -2.6;
    if (distFromCenter > 650) {
      const hill = (distFromCenter - 650) * 0.14;
      const ridge =
        Math.sin(gx * 0.008) * Math.cos(gz * 0.007) * 55 +
        Math.sin(gx * 0.019 + gz * 0.015) * 26;
      gy += hill + Math.max(0, ridge);
    }
    posAttr.setY(i, gy);
  }
  groundGeo.computeVertexNormals();
  const groundMat = createArcadeFacetMaterial(theme, {
    color: theme.groundColor,
    specStrength: 0.05,
    rimStrength: 0.04,
  });
  const groundMesh = new THREE.Mesh(groundGeo, groundMat);
  groundMesh.position.set(cx, 0, cz);
  group.add(groundMesh);
  disposables.push(groundGeo, groundMat);

  // Sparkling low-poly ocean/bay water plane on coastal & bay tracks
  if (theme.waterColor && theme.waterY !== undefined) {
    const waterGeo = new THREE.PlaneGeometry(4600, 4600, 1, 1);
    waterGeo.rotateX(-Math.PI / 2);
    const waterMat = createArcadeFacetMaterial(theme, {
      color: theme.waterColor,
      specStrength: 0.72,
      shininess: 54,
      rimStrength: 0.35,
    });
    const waterMesh = new THREE.Mesh(waterGeo, waterMat);
    waterMesh.position.set(cx, theme.waterY, cz);
    group.add(waterMesh);
    disposables.push(waterGeo, waterMat);
  }

  // Concrete bridge pillars underneath elevated track sections (strictly anchored below banked deck underside!)
  const pillarGeo = new THREE.BoxGeometry(2.4, 1.0, 2.4);
  const pillarMat = createArcadeFacetMaterial(theme, {
    color: theme.isNight ? '#2b324a' : '#8590a2',
    specStrength: 0.1,
    rimStrength: 0.06,
  });
  const pillarMatrices: THREE.Matrix4[] = [];
  const dummy = new THREE.Object3D();
  const floorY = theme.waterY !== undefined ? theme.waterY - 2 : -4;
  const pillarStep = Math.max(1, Math.round(42 / spline.sampleStep));
  const N = spline.sampleCount;
  for (let i = 0; i < N; i += pillarStep) {
    const smp = spline.samples[i];
    if (smp.pos.y < 5.0) continue;
    const prevSmp = spline.samples[(i - 2 + N) % N];
    const nextSmp = spline.samples[(i + 2) % N];
    for (const side of [-1, 1]) {
      const off = side * (smp.halfWidth * 0.78);
      // Sample actual banked deck elevation across [i-2, i, i+2] so pillars NEVER poke through banked curves or crests!
      const deckYCurr = smp.pos.y + smp.right.y * off;
      const deckYPrev = prevSmp.pos.y + prevSmp.right.y * off;
      const deckYNext = nextSmp.pos.y + nextSmp.right.y * off;
      const minDeckY = Math.min(deckYCurr, deckYPrev, deckYNext);
      const topY = minDeckY - 2.35; // cleanly recessed inside the -2.2m bridge skirt apron
      const h = topY - floorY;
      if (h < 1.5) continue;
      dummy.position.set(
        smp.pos.x + smp.right.x * off,
        floorY + h * 0.5,
        smp.pos.z + smp.right.z * off,
      );
      dummy.rotation.set(0, Math.atan2(smp.tangent.x, smp.tangent.z), 0);
      dummy.scale.set(1, h, 1);
      dummy.updateMatrix();
      pillarMatrices.push(dummy.matrix.clone());
    }
  }
  if (pillarMatrices.length > 0) {
    const inst = new THREE.InstancedMesh(pillarGeo, pillarMat, pillarMatrices.length);
    pillarMatrices.forEach((m, idx) => inst.setMatrixAt(idx, m));
    inst.instanceMatrix.needsUpdate = true;
    group.add(inst);
    disposables.push(pillarGeo, pillarMat);
  }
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
  const towerH = 11.2;

  const towerMat = createArcadeFacetMaterial(theme, {
    color: '#e8eef7',
    specStrength: 0.35,
    rimStrength: 0.2,
  });
  const accentMat = createArcadeFacetMaterial(theme, {
    color: theme.isNight ? '#00e5ff' : '#0b5cff',
    emissive: theme.isNight ? '#007799' : '#052266',
    specStrength: 0.4,
    rimStrength: 0.25,
  });
  const housingMat = createArcadeFacetMaterial(theme, { color: '#141824' });
  disposables.push(towerMat, accentMat, housingMat);

  // Twin side towers
  const towerGeo = new THREE.BoxGeometry(1.6, towerH, 2.2);
  const leftTower = new THREE.Mesh(towerGeo, towerMat);
  leftTower.position.set(-span * 0.5, towerH * 0.5, 0);
  const rightTower = new THREE.Mesh(towerGeo, towerMat);
  rightTower.position.set(span * 0.5, towerH * 0.5, 0);
  gantry.add(leftTower, rightTower);
  disposables.push(towerGeo);

  // Overhead banner beam with crisp painted "BLUE SKY CIRCUIT" texture
  const bannerCanvas = document.createElement('canvas');
  bannerCanvas.width = 1024;
  bannerCanvas.height = 192;
  const ctx = bannerCanvas.getContext('2d');
  if (ctx) {
    ctx.fillStyle = theme.isNight ? '#11183a' : '#0b4fd6';
    ctx.fillRect(0, 0, 1024, 192);
    // Checkered edges
    for (let x = 0; x < 128; x += 32) {
      for (let y = 0; y < 192; y += 32) {
        const isWhite = ((x / 32 + y / 32) % 2) === 0;
        ctx.fillStyle = isWhite ? '#ffffff' : '#11131a';
        ctx.fillRect(x, y, 32, 32);
        ctx.fillRect(1024 - 128 + x, y, 32, 32);
      }
    }
    ctx.fillStyle = '#ffffff';
    ctx.font = 'italic 900 72px system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('BLUE SKY CIRCUIT', 512, 98);
  }
  const bannerTex = new THREE.CanvasTexture(bannerCanvas);
  const bannerMat = new THREE.MeshBasicMaterial({ map: bannerTex });
  const beamGeo = new THREE.BoxGeometry(span + 1.6, 2.8, 1.5);
  const beam = new THREE.Mesh(beamGeo, [accentMat, accentMat, accentMat, accentMat, bannerMat, bannerMat]);
  beam.position.set(0, towerH - 1.4, 0);
  gantry.add(beam);
  disposables.push(bannerTex, bannerMat, beamGeo);

  // Suspended 5-light start signal housing
  const lightBoxGeo = new THREE.BoxGeometry(7.2, 1.45, 0.9);
  const lightBox = new THREE.Mesh(lightBoxGeo, housingMat);
  lightBox.position.set(0, towerH - 3.6, 0.3);
  gantry.add(lightBox);
  disposables.push(lightBoxGeo);

  const bulbGeo = new THREE.CylinderGeometry(0.42, 0.42, 0.26, 10);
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
    bulb.position.set(-2.4 + i * 1.2, towerH - 3.6, 0.72);
    gantry.add(bulb);
    startLightMats.push(mat);
    disposables.push(mat);
  }

  group.add(gantry);
  return startLightMats;
}

function buildCornerChevrons(
  group: THREE.Group,
  spline: TrackSpline,
  theme: TrackThemePalette,
  disposables: Array<{ dispose: () => void }>,
): void {
  const c = document.createElement('canvas');
  c.width = 128;
  c.height = 128;
  const ctx = c.getContext('2d');
  if (ctx) {
    ctx.fillStyle = theme.isNight ? '#0e1633' : '#ffd000';
    ctx.fillRect(0, 0, 128, 128);
    ctx.fillStyle = theme.isNight ? '#00f5ff' : '#11141c';
    ctx.beginPath();
    ctx.moveTo(24, 16);
    ctx.lineTo(74, 16);
    ctx.lineTo(108, 64);
    ctx.lineTo(74, 112);
    ctx.lineTo(24, 112);
    ctx.lineTo(58, 64);
    ctx.closePath();
    ctx.fill();
  }
  const tex = new THREE.CanvasTexture(c);
  const mat = new THREE.MeshBasicMaterial({ map: tex, side: THREE.DoubleSide });
  const geo = new THREE.PlaneGeometry(3.2, 2.2);
  disposables.push(tex, mat, geo);

  const matrices: THREE.Matrix4[] = [];
  const dummy = new THREE.Object3D();
  const chevronStep = Math.max(1, Math.round(18 / spline.sampleStep));
  for (let i = 0; i < spline.sampleCount; i += chevronStep) {
    const smp = spline.samples[i];
    if (Math.abs(smp.curvature) < 0.0082) continue;
    // Outside of turn: left turn (+curvature) -> outside is right (+1)
    const outside = Math.sign(smp.curvature);
    const offset = outside * (smp.halfWidth + spline.def.wallOffset + 1.1);
    dummy.position.set(
      smp.pos.x + smp.right.x * offset,
      smp.pos.y + 2.35,
      smp.pos.z + smp.right.z * offset,
    );
    // Face oncoming traffic along -tangent
    const yaw = Math.atan2(-smp.tangent.x, -smp.tangent.z);
    dummy.rotation.set(0, yaw, 0);
    // Flip chevron horizontally so arrow points into the turn
    dummy.scale.set(outside > 0 ? -1 : 1, 1, 1);
    dummy.updateMatrix();
    matrices.push(dummy.matrix.clone());
  }

  if (matrices.length > 0) {
    const inst = new THREE.InstancedMesh(geo, mat, matrices.length);
    matrices.forEach((m, idx) => inst.setMatrixAt(idx, m));
    inst.instanceMatrix.needsUpdate = true;
    group.add(inst);
  }
}

function buildThemedScenery(
  group: THREE.Group,
  spline: TrackSpline,
  theme: TrackThemePalette,
  disposables: Array<{ dispose: () => void }>,
  animatedProps: Array<{ obj: THREE.Object3D; update: (t: number) => void }>,
): void {
  const rng = mulberry32(spline.def.seed * 7919);
  const dummy = new THREE.Object3D();
  const colorTmp = new THREE.Color();

  // Compute track centroid for horizon landmark rings
  let trackCx = 0;
  let trackCz = 0;
  for (const s of spline.samples) {
    trackCx += s.pos.x;
    trackCz += s.pos.z;
  }
  trackCx /= spline.sampleCount;
  trackCz /= spline.sampleCount;

  // Check if a candidate world XZ point is safely clear of every road segment
  const clearStep = Math.max(1, Math.round(9 / spline.sampleStep));
  const isClearOfTrack = (x: number, z: number, pad: number): boolean => {
    for (let i = 0; i < spline.sampleCount; i += clearStep) {
      const smp = spline.samples[i];
      const dx = x - smp.pos.x;
      const dz = z - smp.pos.z;
      const clear = smp.halfWidth + spline.def.wallOffset + pad;
      if (dx * dx + dz * dz < clear * clear) return false;
    }
    return true;
  };

  if (theme.id === 'coastal') {
    // 1. Instanced Palm Trees (tapered trunks + crossed low-poly palm frond clusters)
    const trunkGeo = new THREE.CylinderGeometry(0.24, 0.50, 8.6, 6);
    trunkGeo.translate(0, 4.3, 0);
    const frondPos: number[] = [];
    const frondIdx: number[] = [];
    const frondCount = 6;
    for (let f = 0; f < frondCount; f++) {
      const ang = (f / frondCount) * Math.PI * 2;
      const ca = Math.cos(ang);
      const sa = Math.sin(ang);
      const base = frondPos.length / 3;
      const rx = -sa * 0.72;
      const rz = ca * 0.72;
      // 4 vertices forming a crisp arched diamond palm blade radiating from top of trunk (y=8.6)
      frondPos.push(
        0, 8.65, 0,
        ca * 2.1 + rx, 9.55, sa * 2.1 + rz,
        ca * 2.1 - rx, 9.55, sa * 2.1 - rz,
        ca * 4.9, 7.65, sa * 4.9,
      );
      frondIdx.push(base, base + 1, base + 3, base, base + 3, base + 2);
    }
    const crownGeo = new THREE.BufferGeometry();
    crownGeo.setAttribute('position', new THREE.Float32BufferAttribute(frondPos, 3));
    crownGeo.setIndex(frondIdx);
    const trunkMat = createArcadeFacetMaterial(theme, { color: '#9c6638' });
    const crownMat = createArcadeFacetMaterial(theme, {
      color: '#29cf5a',
      specStrength: 0.28,
      side: THREE.DoubleSide,
    });
    disposables.push(trunkGeo, crownGeo, trunkMat, crownMat);

    const palmMats: THREE.Matrix4[] = [];
    const palmStep = Math.max(1, Math.round(15 / spline.sampleStep));
    for (let i = 0; i < spline.sampleCount; i += palmStep) {
      const smp = spline.samples[i];
      for (const side of [-1, 1]) {
        if (rng() > 0.58) continue;
        const dist = smp.halfWidth + spline.def.wallOffset + 4.5 + rng() * 24;
        const px = smp.pos.x + smp.flatRight.x * side * dist;
        const pz = smp.pos.z + smp.flatRight.z * side * dist;
        if (!isClearOfTrack(px, pz, 3.0)) continue;
        const sc = 0.85 + rng() * 0.55;
        dummy.position.set(px, smp.pos.y - 0.6, pz);
        dummy.rotation.set((rng() - 0.5) * 0.14, rng() * Math.PI * 2, (rng() - 0.5) * 0.14);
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

    // 2. Colorful Mediterranean Villas & Grandstands
    const villaGeo = new THREE.BoxGeometry(11, 10, 9);
    villaGeo.translate(0, 5, 0);
    const roofGeo = new THREE.ConeGeometry(8.5, 4.2, 4);
    roofGeo.rotateY(Math.PI / 4);
    roofGeo.translate(0, 12.1, 0);
    const villaMat = createArcadeFacetMaterial(theme, { color: '#ffffff' });
    const roofMat = createArcadeFacetMaterial(theme, { color: '#df5a34' });
    disposables.push(villaGeo, roofGeo, villaMat, roofMat);

    const villaPalette = ['#fff6e8', '#ffe3c4', '#ffd6e0', '#d8f3ff', '#fff3b0'];
    const vMats: THREE.Matrix4[] = [];
    const vCols: THREE.Color[] = [];
    const villaStep = Math.max(1, Math.round(39 / spline.sampleStep));
    for (let i = 0; i < spline.sampleCount; i += villaStep) {
      const smp = spline.samples[i];
      const side = i % 26 === 0 ? -1 : 1;
      const dist = smp.halfWidth + spline.def.wallOffset + 22 + rng() * 35;
      const px = smp.pos.x + smp.flatRight.x * side * dist;
      const pz = smp.pos.z + smp.flatRight.z * side * dist;
      if (!isClearOfTrack(px, pz, 11)) continue;
      dummy.position.set(px, smp.pos.y - 1.5, pz);
      dummy.rotation.set(0, Math.atan2(smp.tangent.x, smp.tangent.z), 0);
      dummy.scale.set(0.9 + rng() * 0.8, 0.8 + rng() * 1.4, 0.9 + rng() * 0.7);
      dummy.updateMatrix();
      vMats.push(dummy.matrix.clone());
      vCols.push(new THREE.Color(villaPalette[Math.floor(rng() * villaPalette.length)]));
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

    // 3. Landmark Rotating Ferris Wheel positioned safely clear of any Coastal track layout
    const wheelAnchor = spline.sampleAtS(spline.totalLength * 0.14);
    let wheelX = wheelAnchor.pos.x - wheelAnchor.flatRight.x * 78;
    let wheelZ = wheelAnchor.pos.z - wheelAnchor.flatRight.z * 78;
    if (!isClearOfTrack(wheelX, wheelZ, 26)) {
      wheelX = wheelAnchor.pos.x + wheelAnchor.flatRight.x * 92;
      wheelZ = wheelAnchor.pos.z + wheelAnchor.flatRight.z * 92;
    }
    const wheelGroup = new THREE.Group();
    wheelGroup.position.set(wheelX, wheelAnchor.pos.y - 2, wheelZ);
    wheelGroup.rotation.y = Math.atan2(wheelAnchor.tangent.x, wheelAnchor.tangent.z) + Math.PI * 0.5;
    const supportMat = createArcadeFacetMaterial(theme, { color: '#f8fafc' });
    const hubMat = createArcadeFacetMaterial(theme, { color: '#ff3131' });
    const podMat = createArcadeFacetMaterial(theme, { color: '#ffd000' });
    disposables.push(supportMat, hubMat, podMat);

    const legGeo = new THREE.BoxGeometry(2.2, 42, 2.2);
    const legA = new THREE.Mesh(legGeo, supportMat);
    legA.position.set(-9, 20, 0);
    legA.rotation.z = -0.22;
    const legB = new THREE.Mesh(legGeo, supportMat);
    legB.position.set(9, 20, 0);
    legB.rotation.z = 0.22;
    wheelGroup.add(legA, legB);
    disposables.push(legGeo);

    const spinner = new THREE.Group();
    spinner.position.set(0, 38, 0);
    const rimGeo = new THREE.TorusGeometry(26, 1.0, 6, 16);
    spinner.add(new THREE.Mesh(rimGeo, hubMat));
    disposables.push(rimGeo);

    const podGeo = new THREE.BoxGeometry(3.4, 3.4, 3.4);
    disposables.push(podGeo);
    for (let k = 0; k < 12; k++) {
      const ang = (k / 12) * Math.PI * 2;
      const pod = new THREE.Mesh(podGeo, podMat);
      pod.position.set(Math.cos(ang) * 26, Math.sin(ang) * 26, 0);
      spinner.add(pod);
    }
    wheelGroup.add(spinner);
    group.add(wheelGroup);
    animatedProps.push({
      obj: spinner,
      update: (t) => {
        spinner.rotation.z = t * 0.22;
      },
    });
  } else if (theme.id === 'alpine') {
    // 1. Dense Instanced Low-Poly Pine Forest
    const pineTrunkGeo = new THREE.CylinderGeometry(0.35, 0.55, 4.0, 5);
    pineTrunkGeo.translate(0, 2.0, 0);
    const pineTopGeo = new THREE.ConeGeometry(3.8, 12.5, 6);
    pineTopGeo.translate(0, 9.0, 0);
    const trunkMat = createArcadeFacetMaterial(theme, { color: '#5c3c24' });
    const pineMat = createArcadeFacetMaterial(theme, { color: '#ffffff' });
    disposables.push(pineTrunkGeo, pineTopGeo, trunkMat, pineMat);

    const pMats: THREE.Matrix4[] = [];
    const pCols: THREE.Color[] = [];
    const greens = ['#1f6e43', '#27824e', '#1a5a38', '#309457'];
    const pineStep = Math.max(1, Math.round(9 / spline.sampleStep));
    for (let i = 0; i < spline.sampleCount; i += pineStep) {
      const smp = spline.samples[i];
      for (const side of [-1, 1]) {
        if (rng() > 0.65) continue;
        const dist = smp.halfWidth + spline.def.wallOffset + 5.0 + rng() * 42;
        const px = smp.pos.x + smp.flatRight.x * side * dist;
        const pz = smp.pos.z + smp.flatRight.z * side * dist;
        if (!isClearOfTrack(px, pz, 3.5)) continue;
        const sc = 0.8 + rng() * 1.1;
        dummy.position.set(px, smp.pos.y - 1.2, pz);
        dummy.rotation.set(0, rng() * Math.PI * 2, 0);
        dummy.scale.set(sc, sc * (0.9 + rng() * 0.45), sc);
        dummy.updateMatrix();
        pMats.push(dummy.matrix.clone());
        pCols.push(new THREE.Color(greens[Math.floor(rng() * greens.length)]));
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

    // 2. Jagged Snow-Capped Alpine Peaks ringing the horizon
    const peakGeo = new THREE.ConeGeometry(85, 195, 5);
    peakGeo.translate(0, 97.5, 0);
    const capGeo = new THREE.ConeGeometry(34, 72, 5);
    capGeo.translate(0, 160, 0);
    const rockMat = createArcadeFacetMaterial(theme, { color: '#6b7b92' });
    const snowMat = createArcadeFacetMaterial(theme, { color: '#f5f9ff', specStrength: 0.45 });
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
  } else if (theme.id === 'neotokyo') {
    // NEO-TOKYO: Towering lit skyscrapers + glowing neon expressway arches + bay spire
    const bldgGeo = new THREE.BoxGeometry(24, 1.0, 24);
    bldgGeo.translate(0, 0.5, 0);
    const bldgMat = createArcadeFacetMaterial(theme, {
      color: '#ffffff',
      specStrength: 0.4,
      rimStrength: 0.35,
    });
    const neonStripGeo = new THREE.BoxGeometry(24.6, 1.8, 24.6);
    const neonStripMat = createArcadeFacetMaterial(theme, {
      color: '#ffffff',
      emissive: '#333333',
      specStrength: 0.2,
    });
    disposables.push(bldgGeo, bldgMat, neonStripGeo, neonStripMat);

    const bMats: THREE.Matrix4[] = [];
    const bCols: THREE.Color[] = [];
    const nMats: THREE.Matrix4[] = [];
    const nCols: THREE.Color[] = [];
    const bPalette = ['#1b2040', '#232952', '#171c36', '#2b2452'];
    const nPalette = ['#00f5ff', '#ff2a85', '#ffbe0b', '#7b2cbf'];
    const bldgStep = Math.max(1, Math.round(18 / spline.sampleStep));
    for (let i = 0; i < spline.sampleCount; i += bldgStep) {
      const smp = spline.samples[i];
      for (const side of [-1, 1]) {
        if (rng() > 0.72) continue;
        const dist = smp.halfWidth + spline.def.wallOffset + 24 + rng() * 75;
        const px = smp.pos.x + smp.flatRight.x * side * dist;
        const pz = smp.pos.z + smp.flatRight.z * side * dist;
        if (!isClearOfTrack(px, pz, 16)) continue;
        const h = 38 + rng() * 145;
        const sx = 0.8 + rng() * 1.1;
        const sz = 0.8 + rng() * 1.1;
        dummy.position.set(px, -8, pz);
        dummy.rotation.set(0, Math.atan2(smp.tangent.x, smp.tangent.z), 0);
        dummy.scale.set(sx, h, sz);
        dummy.updateMatrix();
        bMats.push(dummy.matrix.clone());
        bCols.push(new THREE.Color(bPalette[Math.floor(rng() * bPalette.length)]));

        // Glowing neon crown stripe near top of skyscraper
        dummy.position.set(px, h - 14, pz);
        dummy.scale.set(sx, 1.2, sz);
        dummy.updateMatrix();
        nMats.push(dummy.matrix.clone());
        nCols.push(new THREE.Color(nPalette[Math.floor(rng() * nPalette.length)]));
      }
    }
    if (bMats.length > 0) {
      const towers = new THREE.InstancedMesh(bldgGeo, bldgMat, bMats.length);
      const stripes = new THREE.InstancedMesh(neonStripGeo, neonStripMat, nMats.length);
      bMats.forEach((m, idx) => {
        towers.setMatrixAt(idx, m);
        towers.setColorAt(idx, bCols[idx]);
        stripes.setMatrixAt(idx, nMats[idx]);
        stripes.setColorAt(idx, nCols[idx]);
      });
      if (towers.instanceColor) towers.instanceColor.needsUpdate = true;
      if (stripes.instanceColor) stripes.instanceColor.needsUpdate = true;
      group.add(towers, stripes);
    }

    // Glowing overhead highway neon arches spanning the track every ~135m
    const archSpanGeo = new THREE.BoxGeometry(27.5, 0.85, 0.9);
    const archLegGeo = new THREE.BoxGeometry(0.85, 9.5, 0.9);
    const archMat = createArcadeFacetMaterial(theme, {
      color: '#ffffff',
      emissive: '#00aacc',
      specStrength: 0.3,
    });
    disposables.push(archSpanGeo, archLegGeo, archMat);

    const archMatrices: THREE.Matrix4[] = [];
    const legMatrices: THREE.Matrix4[] = [];
    const archStart = Math.round(60 / spline.sampleStep);
    const archEnd = spline.sampleCount - Math.round(45 / spline.sampleStep);
    const archStep = Math.max(1, Math.round(132 / spline.sampleStep));
    for (let i = archStart; i < archEnd; i += archStep) {
      const smp = spline.samples[i];
      const basis = new THREE.Matrix4().makeBasis(
        new THREE.Vector3(smp.right.x, smp.right.y, smp.right.z),
        new THREE.Vector3(smp.up.x, smp.up.y, smp.up.z),
        new THREE.Vector3(-smp.tangent.x, -smp.tangent.y, -smp.tangent.z),
      );
      const q = new THREE.Quaternion().setFromRotationMatrix(basis);

      dummy.position.set(smp.pos.x + smp.up.x * 9.5, smp.pos.y + smp.up.y * 9.5, smp.pos.z + smp.up.z * 9.5);
      dummy.quaternion.copy(q);
      dummy.scale.set(1, 1, 1);
      dummy.updateMatrix();
      archMatrices.push(dummy.matrix.clone());

      for (const side of [-1, 1]) {
        const d = side * (smp.halfWidth + spline.def.wallOffset + 0.6);
        dummy.position.set(
          smp.pos.x + smp.right.x * d + smp.up.x * 4.75,
          smp.pos.y + smp.right.y * d + smp.up.y * 4.75,
          smp.pos.z + smp.right.z * d + smp.up.z * 4.75,
        );
        dummy.quaternion.copy(q);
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
  } else if (theme.id === 'europe') {
    // OLD EUROPE: Slender Tuscan cypress trees, terracotta hillside villas, and Roman stone aqueduct arches
    const cypressTrunkGeo = new THREE.CylinderGeometry(0.22, 0.34, 2.8, 5);
    cypressTrunkGeo.translate(0, 1.4, 0);
    const cypressFoliageGeo = new THREE.ConeGeometry(1.55, 11.8, 6);
    cypressFoliageGeo.translate(0, 8.2, 0);
    const trunkMat = createArcadeFacetMaterial(theme, { color: '#61432b' });
    const cypressMat = createArcadeFacetMaterial(theme, { color: '#ffffff' });
    disposables.push(cypressTrunkGeo, cypressFoliageGeo, trunkMat, cypressMat);

    const cMats: THREE.Matrix4[] = [];
    const cCols: THREE.Color[] = [];
    const cypressGreens = ['#26532b', '#2f6632', '#1f4725', '#3c7338'];
    const cStep = Math.max(1, Math.round(13 / spline.sampleStep));
    for (let i = 0; i < spline.sampleCount; i += cStep) {
      const smp = spline.samples[i];
      for (const side of [-1, 1]) {
        if (rng() > 0.62) continue;
        const dist = smp.halfWidth + spline.def.wallOffset + 4.5 + rng() * 28;
        const px = smp.pos.x + smp.flatRight.x * side * dist;
        const pz = smp.pos.z + smp.flatRight.z * side * dist;
        if (!isClearOfTrack(px, pz, 3.0)) continue;
        const sc = 0.8 + rng() * 0.65;
        dummy.position.set(px, smp.pos.y - 0.8, pz);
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

    // Warm ochre & terracotta European hillside villas
    const villaGeo = new THREE.BoxGeometry(12, 11, 9);
    villaGeo.translate(0, 5.5, 0);
    const roofGeo = new THREE.ConeGeometry(8.8, 3.8, 4);
    roofGeo.rotateY(Math.PI / 4);
    roofGeo.translate(0, 12.9, 0);
    const villaMat = createArcadeFacetMaterial(theme, { color: '#ffffff' });
    const roofMat = createArcadeFacetMaterial(theme, { color: '#c44b2c' });
    disposables.push(villaGeo, roofGeo, villaMat, roofMat);

    const vPalette = ['#f7dfb8', '#f0c987', '#e8b98a', '#f7ede2', '#e8d5b7'];
    const vMats: THREE.Matrix4[] = [];
    const vCols: THREE.Color[] = [];
    const vStep = Math.max(1, Math.round(36 / spline.sampleStep));
    for (let i = 0; i < spline.sampleCount; i += vStep) {
      const smp = spline.samples[i];
      const side = i % 2 === 0 ? 1 : -1;
      const dist = smp.halfWidth + spline.def.wallOffset + 24 + rng() * 38;
      const px = smp.pos.x + smp.flatRight.x * side * dist;
      const pz = smp.pos.z + smp.flatRight.z * side * dist;
      if (!isClearOfTrack(px, pz, 12)) continue;
      dummy.position.set(px, smp.pos.y - 1.5, pz);
      dummy.rotation.set(0, Math.atan2(smp.tangent.x, smp.tangent.z), 0);
      dummy.scale.set(0.9 + rng() * 0.7, 0.85 + rng() * 1.1, 0.9 + rng() * 0.7);
      dummy.updateMatrix();
      vMats.push(dummy.matrix.clone());
      vCols.push(new THREE.Color(vPalette[Math.floor(rng() * vPalette.length)]));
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

    // Roman Stone Aqueduct colonnade lining a sweeping flank of the circuit
    const stoneMat = createArcadeFacetMaterial(theme, { color: '#e2d2b5', specStrength: 0.16 });
    const pierGeo = new THREE.BoxGeometry(3.2, 22, 3.6);
    const lintelGeo = new THREE.BoxGeometry(3.6, 3.2, 16.5);
    disposables.push(stoneMat, pierGeo, lintelGeo);
    const aqPiers: THREE.Matrix4[] = [];
    const aqLintels: THREE.Matrix4[] = [];
    const aqAnchor = spline.sampleAtS(spline.totalLength * 0.25);
    const aqDirX = aqAnchor.tangent.x;
    const aqDirZ = aqAnchor.tangent.z;
    const aqYaw = Math.atan2(aqDirX, aqDirZ);
    const aqBaseX = aqAnchor.pos.x + aqAnchor.flatRight.x * 78;
    const aqBaseZ = aqAnchor.pos.z + aqAnchor.flatRight.z * 78;
    for (let k = -6; k <= 6; k++) {
      const px = aqBaseX + aqDirX * k * 15.5;
      const pz = aqBaseZ + aqDirZ * k * 15.5;
      if (!isClearOfTrack(px, pz, 12)) continue;
      dummy.position.set(px, aqAnchor.pos.y + 9.5, pz);
      dummy.rotation.set(0, aqYaw, 0);
      dummy.scale.set(1, 1, 1);
      dummy.updateMatrix();
      aqPiers.push(dummy.matrix.clone());
      dummy.position.set(px, aqAnchor.pos.y + 21.5, pz);
      dummy.updateMatrix();
      aqLintels.push(dummy.matrix.clone());
    }
    if (aqPiers.length > 0) {
      const piers = new THREE.InstancedMesh(pierGeo, stoneMat, aqPiers.length);
      const lintels = new THREE.InstancedMesh(lintelGeo, stoneMat, aqLintels.length);
      aqPiers.forEach((m, idx) => piers.setMatrixAt(idx, m));
      aqLintels.forEach((m, idx) => lintels.setMatrixAt(idx, m));
      group.add(piers, lintels);
    }
  } else if (theme.id === 'americana') {
    // AMERICANA: Layered red-rock sandstone mesas, saguaro cacti, speedway floodlight towers & twin red bridge towers
    const mesaBaseGeo = new THREE.CylinderGeometry(36, 56, 62, 7);
    mesaBaseGeo.translate(0, 31, 0);
    const mesaCapGeo = new THREE.CylinderGeometry(28, 36, 26, 7);
    mesaCapGeo.translate(0, 74, 0);
    const mesaBaseMat = createArcadeFacetMaterial(theme, { color: '#b54a28' });
    const mesaCapMat = createArcadeFacetMaterial(theme, { color: '#d96b38' });
    disposables.push(mesaBaseGeo, mesaCapGeo, mesaBaseMat, mesaCapMat);

    const mesaCount = 16;
    const mesaBases = new THREE.InstancedMesh(mesaBaseGeo, mesaBaseMat, mesaCount);
    const mesaCaps = new THREE.InstancedMesh(mesaCapGeo, mesaCapMat, mesaCount);
    for (let k = 0; k < mesaCount; k++) {
      const ang = (k / mesaCount) * Math.PI * 2;
      const rad = 480 + rng() * 260;
      const sc = 0.8 + rng() * 1.15;
      dummy.position.set(trackCx + Math.cos(ang) * rad, -10, trackCz + Math.sin(ang) * rad);
      dummy.rotation.set(0, rng() * Math.PI, 0);
      dummy.scale.set(sc * 1.2, sc * (0.8 + rng() * 0.7), sc);
      dummy.updateMatrix();
      mesaBases.setMatrixAt(k, dummy.matrix);
      mesaCaps.setMatrixAt(k, dummy.matrix);
    }
    group.add(mesaBases, mesaCaps);

    // Saguaro cacti along desert roadside
    const cactusGeo = new THREE.CylinderGeometry(0.45, 0.55, 6.2, 6);
    cactusGeo.translate(0, 3.1, 0);
    const cactusArmGeo = new THREE.BoxGeometry(2.6, 0.75, 0.75);
    cactusArmGeo.translate(0, 3.8, 0);
    const cactusMat = createArcadeFacetMaterial(theme, { color: '#3b8c47' });
    disposables.push(cactusGeo, cactusArmGeo, cactusMat);

    const cacMats: THREE.Matrix4[] = [];
    const cacStep = Math.max(1, Math.round(16 / spline.sampleStep));
    for (let i = 0; i < spline.sampleCount; i += cacStep) {
      const smp = spline.samples[i];
      for (const side of [-1, 1]) {
        if (rng() > 0.52) continue;
        const dist = smp.halfWidth + spline.def.wallOffset + 5.0 + rng() * 34;
        const px = smp.pos.x + smp.flatRight.x * side * dist;
        const pz = smp.pos.z + smp.flatRight.z * side * dist;
        if (!isClearOfTrack(px, pz, 3.5)) continue;
        const sc = 0.75 + rng() * 0.75;
        dummy.position.set(px, smp.pos.y - 0.8, pz);
        dummy.rotation.set(0, rng() * Math.PI * 2, 0);
        dummy.scale.set(sc, sc, sc);
        dummy.updateMatrix();
        cacMats.push(dummy.matrix.clone());
      }
    }
    if (cacMats.length > 0) {
      const trunks = new THREE.InstancedMesh(cactusGeo, cactusMat, cacMats.length);
      const arms = new THREE.InstancedMesh(cactusArmGeo, cactusMat, cacMats.length);
      cacMats.forEach((m, idx) => {
        trunks.setMatrixAt(idx, m);
        arms.setMatrixAt(idx, m);
      });
      group.add(trunks, arms);
    }

    // Stadium speedway floodlight towers & glowing lamp banks
    const poleGeo = new THREE.BoxGeometry(1.1, 24, 1.1);
    poleGeo.translate(0, 12, 0);
    const bankGeo = new THREE.BoxGeometry(6.8, 2.6, 1.4);
    bankGeo.translate(0, 24.4, 0);
    const poleMat = createArcadeFacetMaterial(theme, { color: '#cbd5e1' });
    const bankMat = createArcadeFacetMaterial(theme, { color: '#fff9d6', emissive: '#ffdd88' });
    disposables.push(poleGeo, bankGeo, poleMat, bankMat);

    const towerMats: THREE.Matrix4[] = [];
    const towerStep = Math.max(1, Math.round(115 / spline.sampleStep));
    for (let i = 0; i < spline.sampleCount; i += towerStep) {
      const smp = spline.samples[i];
      const side = i % 2 === 0 ? 1 : -1;
      const dist = smp.halfWidth + spline.def.wallOffset + 9.5;
      const px = smp.pos.x + smp.flatRight.x * side * dist;
      const pz = smp.pos.z + smp.flatRight.z * side * dist;
      if (!isClearOfTrack(px, pz, 4.5)) continue;
      dummy.position.set(px, smp.pos.y - 0.5, pz);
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

    // Iconic red Golden-Gate-style Suspension Bridge Tower arch straddling mid-track
    const bridgeSmp = spline.sampleAtS(spline.totalLength * 0.48);
    const bridgeGroup = new THREE.Group();
    bridgeGroup.position.set(bridgeSmp.pos.x, bridgeSmp.pos.y, bridgeSmp.pos.z);
    const bBasis = new THREE.Matrix4().makeBasis(
      new THREE.Vector3(bridgeSmp.right.x, bridgeSmp.right.y, bridgeSmp.right.z),
      new THREE.Vector3(bridgeSmp.up.x, bridgeSmp.up.y, bridgeSmp.up.z),
      new THREE.Vector3(-bridgeSmp.tangent.x, -bridgeSmp.tangent.y, -bridgeSmp.tangent.z),
    );
    bridgeGroup.quaternion.setFromRotationMatrix(bBasis);
    const bridgeRedMat = createArcadeFacetMaterial(theme, { color: '#d62828', specStrength: 0.38 });
    const legGeo = new THREE.BoxGeometry(2.4, 44, 2.8);
    const crossGeo = new THREE.BoxGeometry(bridgeSmp.width + spline.def.wallOffset * 2 + 8, 2.4, 2.2);
    disposables.push(bridgeRedMat, legGeo, crossGeo);
    const halfSpan = bridgeSmp.halfWidth + spline.def.wallOffset + 3.0;
    const bL = new THREE.Mesh(legGeo, bridgeRedMat);
    bL.position.set(-halfSpan, 20, 0);
    const bR = new THREE.Mesh(legGeo, bridgeRedMat);
    bR.position.set(halfSpan, 20, 0);
    const bTop = new THREE.Mesh(crossGeo, bridgeRedMat);
    bTop.position.set(0, 38, 0);
    const bMid = new THREE.Mesh(crossGeo, bridgeRedMat);
    bMid.position.set(0, 22, 0);
    bridgeGroup.add(bL, bR, bTop, bMid);
    group.add(bridgeGroup);
  } else if (theme.id === 'outback') {
    // OUTBACK & DUNES: Golden sand dune mounds, red sandstone monolith arches & animated rotating wind turbines
    const duneGeo = new THREE.ConeGeometry(44, 22, 6);
    duneGeo.translate(0, 10, 0);
    const duneMat = createArcadeFacetMaterial(theme, { color: '#ffffff', specStrength: 0.14 });
    disposables.push(duneGeo, duneMat);

    const dMats: THREE.Matrix4[] = [];
    const dCols: THREE.Color[] = [];
    const duneCols = ['#e69845', '#d97a38', '#c96228', '#f0b156'];
    const dStep = Math.max(1, Math.round(45 / spline.sampleStep));
    for (let i = 0; i < spline.sampleCount; i += dStep) {
      const smp = spline.samples[i];
      for (const side of [-1, 1]) {
        if (rng() > 0.58) continue;
        const dist = smp.halfWidth + spline.def.wallOffset + 58 + rng() * 85;
        const px = smp.pos.x + smp.flatRight.x * side * dist;
        const pz = smp.pos.z + smp.flatRight.z * side * dist;
        if (!isClearOfTrack(px, pz, 36)) continue;
        const sc = 0.8 + rng() * 1.4;
        dummy.position.set(px, -4, pz);
        dummy.rotation.set(0, rng() * Math.PI * 2, 0);
        dummy.scale.set(sc * 1.4, sc * (0.65 + rng() * 0.55), sc);
        dummy.updateMatrix();
        dMats.push(dummy.matrix.clone());
        dCols.push(new THREE.Color(duneCols[Math.floor(rng() * duneCols.length)]));
      }
    }
    if (dMats.length > 0) {
      const dunes = new THREE.InstancedMesh(duneGeo, duneMat, dMats.length);
      dMats.forEach((m, idx) => {
        dunes.setMatrixAt(idx, m);
        dunes.setColorAt(idx, dCols[idx]);
      });
      if (dunes.instanceColor) dunes.instanceColor.needsUpdate = true;
      group.add(dunes);
    }

    // Natural red sandstone desert rock arches flanking the road
    const rockArchMat = createArcadeFacetMaterial(theme, { color: '#b84222', specStrength: 0.15 });
    const rockPillarGeo = new THREE.BoxGeometry(5.5, 22, 6.5);
    const rockTopGeo = new THREE.BoxGeometry(24, 5.2, 6.8);
    disposables.push(rockArchMat, rockPillarGeo, rockTopGeo);
    const rPiers: THREE.Matrix4[] = [];
    const rTops: THREE.Matrix4[] = [];
    const archStep = Math.max(1, Math.round(230 / spline.sampleStep));
    for (let i = Math.round(160 / spline.sampleStep); i < spline.sampleCount - Math.round(120 / spline.sampleStep); i += archStep) {
      const smp = spline.samples[i];
      const side = i % 2 === 0 ? 1 : -1;
      const dist = smp.halfWidth + spline.def.wallOffset + 42;
      const px = smp.pos.x + smp.flatRight.x * side * dist;
      const pz = smp.pos.z + smp.flatRight.z * side * dist;
      if (!isClearOfTrack(px, pz, 22)) continue;
      const yaw = Math.atan2(smp.tangent.x, smp.tangent.z);
      dummy.rotation.set(0, yaw, 0);
      dummy.scale.set(1, 1, 1);
      dummy.position.set(px + smp.flatRight.x * -9, smp.pos.y + 9, pz + smp.flatRight.z * -9);
      dummy.updateMatrix();
      rPiers.push(dummy.matrix.clone());
      dummy.position.set(px + smp.flatRight.x * 9, smp.pos.y + 9, pz + smp.flatRight.z * 9);
      dummy.updateMatrix();
      rPiers.push(dummy.matrix.clone());
      dummy.position.set(px, smp.pos.y + 21, pz);
      dummy.updateMatrix();
      rTops.push(dummy.matrix.clone());
    }
    if (rPiers.length > 0) {
      const piers = new THREE.InstancedMesh(rockPillarGeo, rockArchMat, rPiers.length);
      const tops = new THREE.InstancedMesh(rockTopGeo, rockArchMat, rTops.length);
      rPiers.forEach((m, idx) => piers.setMatrixAt(idx, m));
      rTops.forEach((m, idx) => tops.setMatrixAt(idx, m));
      group.add(piers, tops);
    }

    // Animated rotating white desert wind turbines along the horizon ridges
    const mastGeo = new THREE.CylinderGeometry(0.65, 1.35, 36, 7);
    mastGeo.translate(0, 18, 0);
    const bladeGeo = new THREE.BoxGeometry(1.1, 15.5, 0.35);
    bladeGeo.translate(0, 7.75, 0);
    const turbineMat = createArcadeFacetMaterial(theme, { color: '#f8fafc', specStrength: 0.45 });
    const hubAccentMat = createArcadeFacetMaterial(theme, { color: '#ff6b35', specStrength: 0.4 });
    disposables.push(mastGeo, bladeGeo, turbineMat, hubAccentMat);

    for (let k = 0; k < 6; k++) {
      const smp = spline.sampleAtS((k / 6) * spline.totalLength + 60);
      const side = k % 2 === 0 ? -1 : 1;
      const dist = smp.halfWidth + spline.def.wallOffset + 46 + rng() * 32;
      const px = smp.pos.x + smp.flatRight.x * side * dist;
      const pz = smp.pos.z + smp.flatRight.z * side * dist;
      if (!isClearOfTrack(px, pz, 16)) continue;

      const tGroup = new THREE.Group();
      tGroup.position.set(px, smp.pos.y - 2, pz);
      tGroup.rotation.y = Math.atan2(-smp.flatRight.x * side, -smp.flatRight.z * side);
      tGroup.add(new THREE.Mesh(mastGeo, turbineMat));

      const rotor = new THREE.Group();
      rotor.position.set(0, 35.5, 1.2);
      const nose = new THREE.Mesh(new THREE.ConeGeometry(1.2, 2.4, 6), hubAccentMat);
      nose.rotation.x = Math.PI / 2;
      rotor.add(nose);
      for (let b = 0; b < 3; b++) {
        const blade = new THREE.Mesh(bladeGeo, turbineMat);
        blade.rotation.z = (b / 3) * Math.PI * 2;
        rotor.add(blade);
      }
      tGroup.add(rotor);
      group.add(tGroup);
      const phase = k * 1.1;
      animatedProps.push({
        obj: rotor,
        update: (t) => {
          rotor.rotation.z = t * 1.35 + phase;
        },
      });
    }
  } else if (theme.id === 'frost') {
    // FROST & BOREALIS: Snow-dusted Arctic spruces, translucent glacier crystal monoliths & frozen fjord peaks
    const spruceTrunkGeo = new THREE.CylinderGeometry(0.32, 0.52, 3.6, 5);
    spruceTrunkGeo.translate(0, 1.8, 0);
    const spruceLowGeo = new THREE.ConeGeometry(3.8, 9.5, 6);
    spruceLowGeo.translate(0, 7.6, 0);
    const spruceSnowGeo = new THREE.ConeGeometry(2.6, 5.2, 6);
    spruceSnowGeo.translate(0, 11.4, 0);
    const sTrunkMat = createArcadeFacetMaterial(theme, { color: '#42332a' });
    const sLeafMat = createArcadeFacetMaterial(theme, { color: '#1a4c5e' });
    const sSnowMat = createArcadeFacetMaterial(theme, { color: '#eef7ff', specStrength: 0.55 });
    disposables.push(spruceTrunkGeo, spruceLowGeo, spruceSnowGeo, sTrunkMat, sLeafMat, sSnowMat);

    const spMats: THREE.Matrix4[] = [];
    const spStep = Math.max(1, Math.round(12 / spline.sampleStep));
    for (let i = 0; i < spline.sampleCount; i += spStep) {
      const smp = spline.samples[i];
      for (const side of [-1, 1]) {
        if (rng() > 0.56) continue;
        const dist = smp.halfWidth + spline.def.wallOffset + 5.5 + rng() * 36;
        const px = smp.pos.x + smp.flatRight.x * side * dist;
        const pz = smp.pos.z + smp.flatRight.z * side * dist;
        if (!isClearOfTrack(px, pz, 3.5)) continue;
        const sc = 0.8 + rng() * 0.95;
        dummy.position.set(px, smp.pos.y - 1.0, pz);
        dummy.rotation.set(0, rng() * Math.PI * 2, 0);
        dummy.scale.set(sc, sc * (0.9 + rng() * 0.4), sc);
        dummy.updateMatrix();
        spMats.push(dummy.matrix.clone());
      }
    }
    if (spMats.length > 0) {
      const trunks = new THREE.InstancedMesh(spruceTrunkGeo, sTrunkMat, spMats.length);
      const lowers = new THREE.InstancedMesh(spruceLowGeo, sLeafMat, spMats.length);
      const snows = new THREE.InstancedMesh(spruceSnowGeo, sSnowMat, spMats.length);
      spMats.forEach((m, idx) => {
        trunks.setMatrixAt(idx, m);
        lowers.setMatrixAt(idx, m);
        snows.setMatrixAt(idx, m);
      });
      group.add(trunks, lowers, snows);
    }

    // Faceted translucent Aurora-lit glacier crystal monoliths
    const crystalGeo = new THREE.OctahedronGeometry(7.5, 0);
    crystalGeo.scale(0.85, 2.6, 0.85);
    crystalGeo.translate(0, 14, 0);
    const crystalMat = createArcadeFacetMaterial(theme, {
      color: '#72efdd',
      emissive: '#0c4a6e',
      specStrength: 0.92,
      shininess: 68,
      rimStrength: 0.65,
      transparent: true,
      opacity: 0.86,
    });
    disposables.push(crystalGeo, crystalMat);

    const crMats: THREE.Matrix4[] = [];
    const crStep = Math.max(1, Math.round(42 / spline.sampleStep));
    for (let i = 0; i < spline.sampleCount; i += crStep) {
      const smp = spline.samples[i];
      const side = i % 2 === 0 ? 1 : -1;
      const dist = smp.halfWidth + spline.def.wallOffset + 18 + rng() * 38;
      const px = smp.pos.x + smp.flatRight.x * side * dist;
      const pz = smp.pos.z + smp.flatRight.z * side * dist;
      if (!isClearOfTrack(px, pz, 10)) continue;
      const sc = 0.7 + rng() * 1.4;
      dummy.position.set(px, smp.pos.y - 2, pz);
      dummy.rotation.set((rng() - 0.5) * 0.25, rng() * Math.PI * 2, (rng() - 0.5) * 0.25);
      dummy.scale.set(sc, sc * (0.9 + rng() * 0.8), sc);
      dummy.updateMatrix();
      crMats.push(dummy.matrix.clone());
    }
    if (crMats.length > 0) {
      const crystals = new THREE.InstancedMesh(crystalGeo, crystalMat, crMats.length);
      crMats.forEach((m, idx) => crystals.setMatrixAt(idx, m));
      group.add(crystals);
    }

    // Frozen Arctic fjord peaks encircling the horizon
    const fPeakGeo = new THREE.ConeGeometry(92, 185, 5);
    fPeakGeo.translate(0, 92, 0);
    const fPeakMat = createArcadeFacetMaterial(theme, {
      color: '#bfe6ff',
      emissive: '#082038',
      specStrength: 0.52,
    });
    disposables.push(fPeakGeo, fPeakMat);
    const fPeaks = new THREE.InstancedMesh(fPeakGeo, fPeakMat, 16);
    for (let k = 0; k < 16; k++) {
      const ang = (k / 16) * Math.PI * 2;
      const rad = 560 + rng() * 240;
      const sc = 0.85 + rng() * 1.1;
      dummy.position.set(trackCx + Math.cos(ang) * rad, -14, trackCz + Math.sin(ang) * rad);
      dummy.rotation.set(0, rng() * Math.PI, 0);
      dummy.scale.set(sc, sc * (0.85 + rng() * 0.55), sc);
      dummy.updateMatrix();
      fPeaks.setMatrixAt(k, dummy.matrix);
    }
    group.add(fPeaks);
  } else {
    // ARCADE FANTASY: Floating glowing neon speed rings over the track, bobbing iridescent monolith pyramids & cyber horizon spires
    const ringGeo = new THREE.TorusGeometry(15.5, 0.65, 6, 8);
    const ringMat = createArcadeFacetMaterial(theme, {
      color: '#ffffff',
      emissive: '#00a896',
      specStrength: 0.75,
      rimStrength: 0.5,
    });
    disposables.push(ringGeo, ringMat);

    const ringMats: THREE.Matrix4[] = [];
    const ringCols: THREE.Color[] = [];
    const ringPalette = ['#00f5d4', '#ff007f', '#ffea00', '#9d4edd'];
    const rStart = Math.round(55 / spline.sampleStep);
    const rEnd = spline.sampleCount - Math.round(45 / spline.sampleStep);
    const rStep = Math.max(1, Math.round(145 / spline.sampleStep));
    for (let i = rStart; i < rEnd; i += rStep) {
      const smp = spline.samples[i];
      const basis = new THREE.Matrix4().makeBasis(
        new THREE.Vector3(smp.right.x, smp.right.y, smp.right.z),
        new THREE.Vector3(smp.up.x, smp.up.y, smp.up.z),
        new THREE.Vector3(-smp.tangent.x, -smp.tangent.y, -smp.tangent.z),
      );
      dummy.position.set(
        smp.pos.x + smp.up.x * 7.8,
        smp.pos.y + smp.up.y * 7.8,
        smp.pos.z + smp.up.z * 7.8,
      );
      dummy.quaternion.setFromRotationMatrix(basis);
      dummy.scale.set(1, 1, 1);
      dummy.updateMatrix();
      ringMats.push(dummy.matrix.clone());
      ringCols.push(new THREE.Color(ringPalette[ringMats.length % ringPalette.length]));
    }
    if (ringMats.length > 0) {
      const rings = new THREE.InstancedMesh(ringGeo, ringMat, ringMats.length);
      ringMats.forEach((m, idx) => {
        rings.setMatrixAt(idx, m);
        rings.setColorAt(idx, ringCols[idx]);
      });
      if (rings.instanceColor) rings.instanceColor.needsUpdate = true;
      group.add(rings);
    }

    // Hovering iridescent monolith pyramids (animated gentle levitation + slow spin)
    const pyrGeo = new THREE.OctahedronGeometry(11, 0);
    pyrGeo.scale(1.0, 1.9, 1.0);
    const pyrMat = createArcadeFacetMaterial(theme, {
      color: '#ff007f',
      emissive: '#3c096c',
      specStrength: 0.9,
      shininess: 64,
      rimStrength: 0.7,
    });
    const pyrTrimMat = createArcadeFacetMaterial(theme, {
      color: '#00f5d4',
      emissive: '#007766',
      specStrength: 0.7,
    });
    disposables.push(pyrGeo, pyrMat, pyrTrimMat);

    for (let k = 0; k < 8; k++) {
      const smp = spline.sampleAtS((k / 8) * spline.totalLength + 45);
      const side = k % 2 === 0 ? 1 : -1;
      const dist = smp.halfWidth + spline.def.wallOffset + 32 + rng() * 34;
      const px = smp.pos.x + smp.flatRight.x * side * dist;
      const pz = smp.pos.z + smp.flatRight.z * side * dist;
      if (!isClearOfTrack(px, pz, 14)) continue;

      const baseY = smp.pos.y + 18 + rng() * 14;
      const mono = new THREE.Mesh(pyrGeo, k % 2 === 0 ? pyrMat : pyrTrimMat);
      mono.position.set(px, baseY, pz);
      const sc = 0.75 + rng() * 0.7;
      mono.scale.set(sc, sc, sc);
      group.add(mono);
      const phase = k * 0.9;
      animatedProps.push({
        obj: mono,
        update: (t) => {
          mono.position.y = baseY + Math.sin(t * 1.4 + phase) * 3.2;
          mono.rotation.y = t * 0.45 + phase;
        },
      });
    }

    // Glowing Cyber Horizon Spires ringing the distant skyline
    const spireGeo = new THREE.ConeGeometry(28, 220, 4);
    spireGeo.translate(0, 110, 0);
    const spireMat = createArcadeFacetMaterial(theme, {
      color: '#3c096c',
      emissive: '#240046',
      specStrength: 0.6,
      rimStrength: 0.65,
    });
    disposables.push(spireGeo, spireMat);
    const spires = new THREE.InstancedMesh(spireGeo, spireMat, 18);
    for (let k = 0; k < 18; k++) {
      const ang = (k / 18) * Math.PI * 2;
      const rad = 520 + rng() * 240;
      const sc = 0.8 + rng() * 1.25;
      dummy.position.set(trackCx + Math.cos(ang) * rad, -22, trackCz + Math.sin(ang) * rad);
      dummy.rotation.set(0, rng() * Math.PI, 0);
      dummy.scale.set(sc, sc * (0.9 + rng() * 0.7), sc);
      dummy.updateMatrix();
      spires.setMatrixAt(k, dummy.matrix);
    }
    group.add(spires);
  }
}
