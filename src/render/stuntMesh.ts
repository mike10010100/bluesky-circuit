import * as THREE from 'three';
import { TrackSpline, type SplineSample } from '../sim/spline';
import {
  evalCrosswindAccel,
  evalDrawbridgeAngleRad,
  evalDrawbridgeOpenFactor,
  evalRampHeight,
  evalSplitDividerHalfWidth,
  evalSweeperCenterD,
} from '../sim/stuntFeatures';
import type { CarState, TrackThemePalette } from '../sim/types';
import { createArcadeFacetMaterial } from './shaders';

export interface StuntSceneController {
  /** Synchronized to deterministic raceTimeSec so drawbridges, sweepers & gates match physics 100%! */
  update: (raceTimeSec: number, visualTimeSec: number, refCar: CarState | null) => void;
}

function pt(smp: SplineSample, d: number, yOff: number): THREE.Vector3 {
  return new THREE.Vector3(
    smp.pos.x + smp.right.x * d + smp.up.x * yOff,
    smp.pos.y + smp.right.y * d + smp.up.y * yOff,
    smp.pos.z + smp.right.z * d + smp.up.z * yOff,
  );
}

function addQuad(
  pos: number[],
  idx: number[],
  p0: THREE.Vector3,
  p1: THREE.Vector3,
  p2: THREE.Vector3,
  p3: THREE.Vector3,
  col?: number[],
  color?: THREE.Color,
  uvs?: number[],
  uv0?: [number, number],
  uv1?: [number, number],
  uv2?: [number, number],
  uv3?: [number, number],
): void {
  const base = pos.length / 3;
  pos.push(p0.x, p0.y, p0.z, p1.x, p1.y, p1.z, p2.x, p2.y, p2.z, p3.x, p3.y, p3.z);
  if (col && color) {
    for (let k = 0; k < 4; k++) col.push(color.r, color.g, color.b);
  }
  if (uvs && uv0 && uv1 && uv2 && uv3) {
    uvs.push(uv0[0], uv0[1], uv1[0], uv1[1], uv2[0], uv2[1], uv3[0], uv3[1]);
  }
  idx.push(base, base + 1, base + 2, base + 1, base + 3, base + 2);
}

function makeBasisMatrix(smp: SplineSample, pos: THREE.Vector3): THREE.Matrix4 {
  const xAxis = new THREE.Vector3(smp.right.x, smp.right.y, smp.right.z).normalize();
  const yAxis = new THREE.Vector3(smp.up.x, smp.up.y, smp.up.z).normalize();
  // Local -Z points along track forward tangent so standard Three.js meshes face forward
  const zAxis = new THREE.Vector3(-smp.tangent.x, -smp.tangent.y, -smp.tangent.z).normalize();
  const m = new THREE.Matrix4().makeBasis(xAxis, yAxis, zAxis);
  m.setPosition(pos);
  return m;
}

function createBoostPadShaderMaterial(): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    transparent: true,
    depthWrite: false,
    side: THREE.DoubleSide,
    polygonOffset: true,
    polygonOffsetFactor: -2,
    uniforms: {
      uTime: { value: 0 },
    },
    vertexShader: /* glsl */ `
      varying vec2 vUv;
      void main() {
        vUv = uv;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      uniform float uTime;
      varying vec2 vUv;
      void main() {
        float x = abs(vUv.x * 2.0 - 1.0);
        // Animated scrolling forward chevron stripes!
        float scroll = fract(vUv.y * 5.0 - uTime * 3.8 + x * 0.85);
        float chev = smoothstep(0.18, 0.30, scroll) * (1.0 - smoothstep(0.58, 0.72, scroll));
        float rail = smoothstep(0.84, 0.96, x);
        float endFade = smoothstep(0.0, 0.08, vUv.y) * (1.0 - smoothstep(0.92, 1.0, vUv.y));
        vec3 baseCol = vec3(0.03, 0.16, 0.34);
        vec3 cyanCol = vec3(0.0, 0.96, 1.0);
        vec3 goldCol = vec3(1.0, 0.86, 0.18);
        vec3 col = mix(baseCol, cyanCol * 1.35, chev);
        col = mix(col, goldCol * 1.4, rail * 0.9 + chev * smoothstep(0.5, 0.8, scroll) * 0.45);
        float alpha = clamp(0.45 + chev * 0.55 + rail * 0.5, 0.0, 0.96) * endFade;
        gl_FragColor = vec4(col, alpha);
      }
    `,
  });
}

function createRampChevronShaderMaterial(isShortcut: boolean): THREE.ShaderMaterial {
  const cA = isShortcut ? new THREE.Color('#ff7b00') : new THREE.Color('#ff9f1c');
  const cB = isShortcut ? new THREE.Color('#ffe600') : new THREE.Color('#00f5ff');
  return new THREE.ShaderMaterial({
    side: THREE.DoubleSide,
    uniforms: {
      uTime: { value: 0 },
      uColA: { value: cA },
      uColB: { value: cB },
    },
    vertexShader: /* glsl */ `
      varying vec2 vUv;
      void main() {
        vUv = uv;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      uniform float uTime;
      uniform vec3 uColA;
      uniform vec3 uColB;
      varying vec2 vUv;
      void main() {
        float x = abs(vUv.x * 2.0 - 1.0);
        float scroll = fract(vUv.y * 4.0 - uTime * 2.6 + x * 0.65);
        float chev = smoothstep(0.24, 0.34, scroll) * (1.0 - smoothstep(0.56, 0.68, scroll));
        float lipGlow = smoothstep(0.84, 0.98, vUv.y);
        float edge = smoothstep(0.86, 0.96, x);
        vec3 deck = vec3(0.18, 0.21, 0.28);
        vec3 col = mix(deck, uColA * 1.25, chev * 0.92 + edge * 0.85);
        col = mix(col, uColB * 1.4, lipGlow * 0.9);
        gl_FragColor = vec4(col, 1.0);
      }
    `,
  });
}

type StuntUpdater = (raceTimeSec: number, visualTimeSec: number, refCar: CarState | null) => void;
type StuntFeatures = NonNullable<TrackSpline['def']['stuntFeatures']>;

interface StuntBuildContext {
  group: THREE.Group;
  spline: TrackSpline;
  theme: TrackThemePalette;
  disposables: Array<{ dispose: () => void }>;
  updaters: StuntUpdater[];
  solidMat: THREE.Material;
  solidPos: number[];
  solidCol: number[];
  solidIdx: number[];
}

function fracSpan(startFrac: number, endFrac: number): number {
  return endFrac >= startFrac ? endFrac - startFrac : 1 - startFrac + endFrac;
}

function buildLoopSupportArches(ctx: StuntBuildContext): void {
  const { group, spline, theme, disposables, solidMat } = ctx;
  const loopArchPos: number[] = [];
  const loopArchCol: number[] = [];
  const loopArchIdx: number[] = [];
  const glowRingMat = new THREE.MeshBasicMaterial({
    color: theme.id === 'coastal' ? '#00f5ff' : theme.id === 'americana' ? '#ffbe0b' : '#ff2a85',
    side: THREE.DoubleSide,
  });
  const steelCol = new THREE.Color(theme.isNight ? '#3c4b75' : '#cfd9e8');
  const accentCol = new THREE.Color(theme.id === 'coastal' ? '#00d9ff' : '#ff6b35');
  const ringGeoParts: number[] = [];
  const ringIdx: number[] = [];

  for (let i = 0; i < spline.sampleCount; i++) {
    const s0 = spline.samples[i];
    if (!s0.isLoop || i % 9 !== 0) continue;
    // Glowing overhead energy frame ribs every ~14m anchored flush with the tightened loop guardrails!
    const hw = s0.halfWidth + 2.15;
    const archH = 10.2;
    const nextSmp = spline.samples[(i + 1) % spline.sampleCount];
    const segs = 10;
    for (let k = 0; k < segs; k++) {
      const a0 = (k / segs) * Math.PI;
      const a1 = ((k + 1) / segs) * Math.PI;
      const d0 = -Math.cos(a0) * hw;
      const y0 = Math.sin(a0) * archH;
      const d1 = -Math.cos(a1) * hw;
      const y1 = Math.sin(a1) * archH;
      addQuad(
        ringGeoParts,
        ringIdx,
        pt(s0, d0, y0),
        pt(s0, d1, y1),
        pt(nextSmp, d0, y0),
        pt(nextSmp, d1, y1),
      );
    }
    // Under-deck structural steel spine beneath loop track
    addQuad(
      loopArchPos,
      loopArchIdx,
      pt(s0, -s0.halfWidth - 1.5, -1.6),
      pt(s0, s0.halfWidth + 1.5, -1.6),
      pt(nextSmp, -nextSmp.halfWidth - 1.5, -1.6),
      pt(nextSmp, nextSmp.halfWidth + 1.5, -1.6),
      loopArchCol,
      i % 18 === 0 ? accentCol : steelCol,
    );
  }

  if (ringGeoParts.length > 0) {
    const rGeo = new THREE.BufferGeometry();
    rGeo.setAttribute('position', new THREE.Float32BufferAttribute(ringGeoParts, 3));
    rGeo.setIndex(ringIdx);
    group.add(new THREE.Mesh(rGeo, glowRingMat));
    disposables.push(rGeo, glowRingMat);
  }
  if (loopArchPos.length > 0) {
    const lGeo = new THREE.BufferGeometry();
    lGeo.setAttribute('position', new THREE.Float32BufferAttribute(loopArchPos, 3));
    lGeo.setAttribute('color', new THREE.Float32BufferAttribute(loopArchCol, 3));
    lGeo.setIndex(loopArchIdx);
    lGeo.computeVertexNormals();
    group.add(new THREE.Mesh(lGeo, solidMat));
    disposables.push(lGeo);
  }
}

function buildBoostPads(
  ctx: StuntBuildContext,
  boostPads: NonNullable<StuntFeatures['boostPads']>,
): void {
  const { group, spline, disposables, updaters } = ctx;
  const L = spline.totalLength;
  const padMat = createBoostPadShaderMaterial();
  disposables.push(padMat);
  const pPos: number[] = [];
  const pUv: number[] = [];
  const pIdx: number[] = [];

  for (const pad of boostPads) {
    const span = fracSpan(pad.startFrac, pad.endFrac);
    const steps = Math.max(8, Math.round((span * L) / 2.2));
    for (let k = 0; k < steps; k++) {
      const u0 = k / steps;
      const u1 = (k + 1) / steps;
      const s0 = spline.sampleAtS((pad.startFrac + span * u0) * L);
      const s1 = spline.sampleAtS((pad.startFrac + span * u1) * L);
      const dL = pad.dCenter - pad.halfWidth;
      const dR = pad.dCenter + pad.halfWidth;
      addQuad(
        pPos,
        pIdx,
        pt(s0, dL, 0.09),
        pt(s0, dR, 0.09),
        pt(s1, dL, 0.09),
        pt(s1, dR, 0.09),
        undefined,
        undefined,
        pUv,
        [0, u0],
        [1, u0],
        [0, u1],
        [1, u1],
      );
    }
  }

  const padGeo = new THREE.BufferGeometry();
  padGeo.setAttribute('position', new THREE.Float32BufferAttribute(pPos, 3));
  padGeo.setAttribute('uv', new THREE.Float32BufferAttribute(pUv, 2));
  padGeo.setIndex(pIdx);
  const padMesh = new THREE.Mesh(padGeo, padMat);
  padMesh.renderOrder = 1;
  group.add(padMesh);
  disposables.push(padGeo);

  updaters.push((_rt, vt) => {
    padMat.uniforms.uTime.value = vt;
  });
}

function buildKickerRamps(
  ctx: StuntBuildContext,
  ramps: NonNullable<StuntFeatures['ramps']>,
): void {
  const { group, spline, disposables, updaters, solidPos, solidCol, solidIdx } = ctx;
  const L = spline.totalLength;
  const mainRampMat = createRampChevronShaderMaterial(false);
  const shortRampMat = createRampChevronShaderMaterial(true);
  disposables.push(mainRampMat, shortRampMat);
  const sideCol = new THREE.Color('#ff7b00');
  const frameCol = new THREE.Color('#1f263a');

  for (const ramp of ramps) {
    const span = fracSpan(ramp.startFrac, ramp.endFrac);
    const steps = Math.max(10, Math.round((span * L) / 2.5));
    const topPos: number[] = [];
    const topUv: number[] = [];
    const topIdx: number[] = [];
    const dL = ramp.dCenter - ramp.halfWidth;
    const dR = ramp.dCenter + ramp.halfWidth;

    for (let k = 0; k < steps; k++) {
      const u0 = k / steps;
      const u1 = (k + 1) / steps;
      const h0 = evalRampHeight(ramp, u0) + 0.05;
      const h1 = evalRampHeight(ramp, u1) + 0.05;
      const s0 = spline.sampleAtS((ramp.startFrac + span * u0) * L);
      const s1 = spline.sampleAtS((ramp.startFrac + span * u1) * L);

      // Top glowing ski-jump deck
      addQuad(
        topPos,
        topIdx,
        pt(s0, dL, h0),
        pt(s0, dR, h0),
        pt(s1, dL, h1),
        pt(s1, dR, h1),
        undefined,
        undefined,
        topUv,
        [0, u0],
        [1, u0],
        [0, u1],
        [1, u1],
      );
      // Solid left & right steel wedge side walls
      addQuad(
        solidPos,
        solidIdx,
        pt(s0, dL, 0.02),
        pt(s0, dL, h0),
        pt(s1, dL, 0.02),
        pt(s1, dL, h1),
        solidCol,
        k % 2 === 0 ? sideCol : frameCol,
      );
      addQuad(
        solidPos,
        solidIdx,
        pt(s0, dR, h0),
        pt(s0, dR, 0.02),
        pt(s1, dR, h1),
        pt(s1, dR, 0.02),
        solidCol,
        k % 2 === 0 ? sideCol : frameCol,
      );
    }

    // Vertical back face at launch lip
    const sEnd = spline.sampleAtS((ramp.startFrac + span) * L);
    const hEnd = ramp.height + 0.05;
    addQuad(
      solidPos,
      solidIdx,
      pt(sEnd, dL, 0.02),
      pt(sEnd, dR, 0.02),
      pt(sEnd, dL, hEnd),
      pt(sEnd, dR, hEnd),
      solidCol,
      frameCol,
    );

    const rGeo = new THREE.BufferGeometry();
    rGeo.setAttribute('position', new THREE.Float32BufferAttribute(topPos, 3));
    rGeo.setAttribute('uv', new THREE.Float32BufferAttribute(topUv, 2));
    rGeo.setIndex(topIdx);
    group.add(new THREE.Mesh(rGeo, ramp.isShortcut ? shortRampMat : mainRampMat));
    disposables.push(rGeo);
  }

  updaters.push((_rt, vt) => {
    mainRampMat.uniforms.uTime.value = vt;
    shortRampMat.uniforms.uTime.value = vt;
  });
}

function buildChasmGaps(ctx: StuntBuildContext, gaps: NonNullable<StuntFeatures['gaps']>): void {
  const { group, spline, disposables, updaters, solidPos, solidCol, solidIdx } = ctx;
  const L = spline.totalLength;
  const hazardYellow = new THREE.Color('#ffbe0b');
  const hazardDark = new THREE.Color('#181c26');
  const beaconMat = new THREE.MeshBasicMaterial({ color: '#ff6b00' });
  const beaconGeo = new THREE.OctahedronGeometry(0.95, 0);
  disposables.push(beaconMat, beaconGeo);
  const beacons: THREE.Mesh[] = [];

  for (const gap of gaps) {
    const sStart = spline.sampleAtS(gap.startFrac * L);
    const sEnd = spline.sampleAtS(gap.endFrac * L);
    for (const edgeSmp of [sStart, sEnd]) {
      const hw = edgeSmp.halfWidth + 1.8;
      // Bold steel edge beam under open chasm lip
      addQuad(
        solidPos,
        solidIdx,
        pt(edgeSmp, -hw, 0.05),
        pt(edgeSmp, hw, 0.05),
        pt(edgeSmp, -hw, -3.2),
        pt(edgeSmp, hw, -3.2),
        solidCol,
        hazardYellow,
      );
      // Twin glowing cliff-edge strobe pylons
      for (const side of [-1, 1]) {
        const pylonPos = pt(edgeSmp, side * (hw + 0.8), 2.2);
        const pBase = pt(edgeSmp, side * (hw + 0.8), 0);
        addQuad(
          solidPos,
          solidIdx,
          pBase.clone().add(new THREE.Vector3(-0.35, 0, -0.35)),
          pBase.clone().add(new THREE.Vector3(0.35, 0, 0.35)),
          pylonPos.clone().add(new THREE.Vector3(-0.25, 0, -0.25)),
          pylonPos.clone().add(new THREE.Vector3(0.25, 0, 0.25)),
          solidCol,
          hazardDark,
        );
        const orb = new THREE.Mesh(beaconGeo, beaconMat);
        orb.position
          .copy(pylonPos)
          .addScaledVector(new THREE.Vector3(edgeSmp.up.x, edgeSmp.up.y, edgeSmp.up.z), 0.7);
        group.add(orb);
        beacons.push(orb);
      }
    }
  }

  if (beacons.length > 0) {
    updaters.push((_rt, vt) => {
      const pulse = 0.75 + 0.45 * Math.sin(vt * 8.5);
      for (const b of beacons) b.scale.setScalar(pulse);
    });
  }
}

function getSplitDividerStyleColors(
  style: NonNullable<StuntFeatures['splitDividers']>[number]['style'],
): { islandH: number; colMain: THREE.Color; colStripe: THREE.Color } {
  if (style === 'neon-island') {
    return {
      islandH: 2.1,
      colMain: new THREE.Color('#1e2444'),
      colStripe: new THREE.Color('#ff007f'),
    };
  }
  if (style === 'canyon-rock') {
    return {
      islandH: 3.2,
      colMain: new THREE.Color('#bd5228'),
      colStripe: new THREE.Color('#f09d51'),
    };
  }
  if (style === 'ice-ridge') {
    return {
      islandH: 3.0,
      colMain: new THREE.Color('#74d6f5'),
      colStripe: new THREE.Color('#e8fbff'),
    };
  }
  return {
    islandH: 2.1,
    colMain: new THREE.Color('#dce4f0'),
    colStripe: new THREE.Color('#ff3b30'),
  };
}

function buildSplitDividers(
  ctx: StuntBuildContext,
  splitDividers: NonNullable<StuntFeatures['splitDividers']>,
): void {
  const { group, spline, disposables, solidPos, solidCol, solidIdx } = ctx;
  const L = spline.totalLength;

  for (const div of splitDividers) {
    const span = fracSpan(div.startFrac, div.endFrac);
    const steps = Math.max(16, Math.round((span * L) / 3.0));
    const { islandH, colMain, colStripe } = getSplitDividerStyleColors(div.style);

    for (let k = 0; k < steps; k++) {
      const u0 = k / steps;
      const u1 = (k + 1) / steps;
      const hw0 = evalSplitDividerHalfWidth(div, u0);
      const hw1 = evalSplitDividerHalfWidth(div, u1);
      const s0 = spline.sampleAtS((div.startFrac + span * u0) * L);
      const s1 = spline.sampleAtS((div.startFrac + span * u1) * L);
      const c = k % 2 === 0 ? colMain : colStripe;
      const l0 = div.dCenter - hw0;
      const r0 = div.dCenter + hw0;
      const l1 = div.dCenter - hw1;
      const r1 = div.dCenter + hw1;

      // Top cap + both slanted crash walls
      addQuad(
        solidPos,
        solidIdx,
        pt(s0, l0 * 0.85 + div.dCenter * 0.15, islandH),
        pt(s0, r0 * 0.85 + div.dCenter * 0.15, islandH),
        pt(s1, l1 * 0.85 + div.dCenter * 0.15, islandH),
        pt(s1, r1 * 0.85 + div.dCenter * 0.15, islandH),
        solidCol,
        c,
      );
      addQuad(
        solidPos,
        solidIdx,
        pt(s0, l0, 0),
        pt(s0, l0 * 0.85 + div.dCenter * 0.15, islandH),
        pt(s1, l1, 0),
        pt(s1, l1 * 0.85 + div.dCenter * 0.15, islandH),
        solidCol,
        c,
      );
      addQuad(
        solidPos,
        solidIdx,
        pt(s0, r0 * 0.85 + div.dCenter * 0.15, islandH),
        pt(s0, r0, 0),
        pt(s1, r1 * 0.85 + div.dCenter * 0.15, islandH),
        pt(s1, r1, 0),
        solidCol,
        c,
      );
    }

    // Bold glowing split chevron pylon at nose of divider island so players see the fork 200m ahead!
    const sNose = spline.sampleAtS(div.startFrac * L);
    const chevronMat = new THREE.MeshBasicMaterial({
      color: div.style === 'neon-island' ? '#00f5ff' : '#ffea00',
      side: THREE.DoubleSide,
    });
    const signGeo = new THREE.ConeGeometry(2.1, 4.2, 4);
    const signMesh = new THREE.Mesh(signGeo, chevronMat);
    signMesh.position.copy(pt(sNose, div.dCenter, islandH + 2.4));
    group.add(signMesh);
    disposables.push(signGeo, chevronMat);
  }
}

interface TunnelStylePalette {
  isGlass: boolean;
  isNeon: boolean;
  isCrystal: boolean;
  baseColA: THREE.Color;
  baseColB: THREE.Color;
  ribColor: string;
}

function getTunnelStylePalette(
  style: NonNullable<StuntFeatures['tunnels']>[number]['style'],
): TunnelStylePalette {
  if (style === 'underwater-glass') {
    return {
      isGlass: true,
      isNeon: false,
      isCrystal: false,
      baseColA: new THREE.Color('#18c8e8'),
      baseColB: new THREE.Color('#44e5ff'),
      ribColor: '#b8f7ff',
    };
  }
  if (style === 'neon-cyber') {
    return {
      isGlass: false,
      isNeon: true,
      isCrystal: false,
      baseColA: new THREE.Color('#121530'),
      baseColB: new THREE.Color('#1e224a'),
      ribColor: '#00f5ff',
    };
  }
  if (style === 'crystal-cavern') {
    return {
      isGlass: false,
      isNeon: false,
      isCrystal: true,
      baseColA: new THREE.Color('#1b4965'),
      baseColB: new THREE.Color('#38a3c7'),
      ribColor: '#72efdd',
    };
  }
  return {
    isGlass: false,
    isNeon: false,
    isCrystal: false,
    baseColA: new THREE.Color('#4a4e5c'),
    baseColB: new THREE.Color('#383b47'),
    ribColor: '#ffd166',
  };
}

function buildTunnelGeometryBuffers(
  spline: TrackSpline,
  tun: NonNullable<StuntFeatures['tunnels']>[number],
  palette: TunnelStylePalette,
): {
  shellPos: number[];
  shellCol: number[];
  shellIdx: number[];
  ribPos: number[];
  ribIdx: number[];
} {
  const L = spline.totalLength;
  const span = fracSpan(tun.startFrac, tun.endFrac);
  const steps = Math.max(24, Math.round((span * L) / 6.0));
  const archH = tun.height ?? 11.5;
  const arcSegs = 10;

  const shellPos: number[] = [];
  const shellCol: number[] = [];
  const shellIdx: number[] = [];
  const ribPos: number[] = [];
  const ribIdx: number[] = [];

  for (let k = 0; k < steps; k++) {
    const u0 = k / steps;
    const u1 = (k + 1) / steps;
    const s0 = spline.sampleAtS((tun.startFrac + span * u0) * L);
    const s1 = spline.sampleAtS((tun.startFrac + span * u1) * L);
    const rx0 = s0.halfWidth + spline.def.wallOffset + 0.9;
    const rx1 = s1.halfWidth + spline.def.wallOffset + 0.9;
    const sMid =
      k % 3 === 0 ? spline.sampleAtS((tun.startFrac + span * (u0 + (u1 - u0) * 0.22)) * L) : null;
    const rIn0 = rx0 - 0.35;
    const rInM = sMid ? sMid.halfWidth + spline.def.wallOffset + 0.55 : 0;
    const hIn = archH - 0.32;

    for (let a = 0; a < arcSegs; a++) {
      const th0 = (a / arcSegs) * Math.PI;
      const th1 = ((a + 1) / arcSegs) * Math.PI;
      const c0 = -Math.cos(th0);
      const si0 = Math.sin(th0);
      const c1 = -Math.cos(th1);
      const si1 = Math.sin(th1);

      addQuad(
        shellPos,
        shellIdx,
        pt(s0, c0 * rx0, si0 * archH),
        pt(s0, c1 * rx0, si1 * archH),
        pt(s1, c0 * rx1, si0 * archH),
        pt(s1, c1 * rx1, si1 * archH),
        shellCol,
        (k + a) % 2 === 0 ? palette.baseColA : palette.baseColB,
      );

      if (sMid && a >= 1 && a <= arcSegs - 2) {
        addQuad(
          ribPos,
          ribIdx,
          pt(s0, c0 * rIn0, si0 * hIn),
          pt(s0, c1 * rIn0, si1 * hIn),
          pt(sMid, c0 * rInM, si0 * hIn),
          pt(sMid, c1 * rInM, si1 * hIn),
        );
      }
    }
  }

  return { shellPos, shellCol, shellIdx, ribPos, ribIdx };
}

function addTunnelShellMesh(
  ctx: StuntBuildContext,
  shellPos: number[],
  shellCol: number[],
  shellIdx: number[],
  palette: TunnelStylePalette,
): void {
  const tGeo = new THREE.BufferGeometry();
  tGeo.setAttribute('position', new THREE.Float32BufferAttribute(shellPos, 3));
  tGeo.setAttribute('color', new THREE.Float32BufferAttribute(shellCol, 3));
  tGeo.setIndex(shellIdx);
  tGeo.computeVertexNormals();

  if (palette.isGlass) {
    const glassMat = new THREE.MeshBasicMaterial({
      vertexColors: true,
      transparent: true,
      opacity: 0.42,
      side: THREE.DoubleSide,
      depthWrite: false,
    });
    const tMesh = new THREE.Mesh(tGeo, glassMat);
    tMesh.renderOrder = 3;
    ctx.group.add(tMesh);
    ctx.disposables.push(tGeo, glassMat);
    return;
  }

  const tMat = createArcadeFacetMaterial(ctx.theme, {
    vertexColors: true,
    specStrength: palette.isCrystal ? 0.55 : 0.22,
  });
  tMat.side = THREE.DoubleSide;
  ctx.group.add(new THREE.Mesh(tGeo, tMat));
  ctx.disposables.push(tGeo, tMat);
}

function addTunnelRibMesh(
  ctx: StuntBuildContext,
  ribPos: number[],
  ribIdx: number[],
  palette: TunnelStylePalette,
): void {
  if (ribPos.length === 0) return;
  const ribMat = new THREE.MeshBasicMaterial({ color: palette.ribColor, side: THREE.DoubleSide });
  const rGeo = new THREE.BufferGeometry();
  rGeo.setAttribute('position', new THREE.Float32BufferAttribute(ribPos, 3));
  rGeo.setIndex(ribIdx);
  ctx.group.add(new THREE.Mesh(rGeo, ribMat));
  ctx.disposables.push(rGeo, ribMat);

  if (palette.isNeon || palette.isCrystal) {
    const baseC = new THREE.Color(palette.ribColor);
    const altC = new THREE.Color(palette.isNeon ? '#ff2a85' : '#38bdf8');
    ctx.updaters.push((_rt, vt) => {
      const blend = 0.5 + 0.5 * Math.sin(vt * 3.5);
      ribMat.color.copy(baseC).lerp(altC, blend);
    });
  }
}

function buildSingleTunnel(
  ctx: StuntBuildContext,
  tun: NonNullable<StuntFeatures['tunnels']>[number],
): void {
  const palette = getTunnelStylePalette(tun.style);
  const { shellPos, shellCol, shellIdx, ribPos, ribIdx } = buildTunnelGeometryBuffers(
    ctx.spline,
    tun,
    palette,
  );
  addTunnelShellMesh(ctx, shellPos, shellCol, shellIdx, palette);
  addTunnelRibMesh(ctx, ribPos, ribIdx, palette);
}

function buildTimedDrawbridges(
  ctx: StuntBuildContext,
  drawbridges: NonNullable<StuntFeatures['drawbridges']>,
): void {
  const { group, spline, theme, disposables, updaters } = ctx;
  const L = spline.totalLength;
  const deckMat = createArcadeFacetMaterial(theme, {
    vertexColors: false,
    color: '#2b3348',
    specStrength: 0.35,
  });
  const trussMat = createArcadeFacetMaterial(theme, {
    vertexColors: false,
    color: '#e63946',
    specStrength: 0.4,
  });
  const stripeMat = new THREE.MeshBasicMaterial({ color: '#ffbe0b', side: THREE.DoubleSide });
  disposables.push(deckMat, trussMat, stripeMat);

  for (const db of drawbridges) {
    const span = fracSpan(db.startFrac, db.endFrac);
    const spanMeters = span * L;
    const physLeafLen = Math.min(34.0, spanMeters * 0.56);
    const visualLeafLen = spanMeters * 0.56;
    const sHinge = spline.sampleAtS(db.startFrac * L);
    const bw = db.bypassSide ? (db.bypassWidth ?? 5.5) : 0;
    const fullW = sHinge.halfWidth * 2;
    const deckW = Math.max(10, fullW - bw);
    const deckCenterD =
      db.bypassSide === 'right' ? -bw * 0.5 : db.bypassSide === 'left' ? bw * 0.5 : 0;

    // Anchor hinge pivot directly in the exact spline frame at db.startFrac!
    const anchor = new THREE.Group();
    const hingePos = pt(sHinge, deckCenterD, 0.04);
    anchor.matrixAutoUpdate = false;
    anchor.matrix.copy(makeBasisMatrix(sHinge, hingePos));
    anchor.matrixWorldNeedsUpdate = true;

    const pivot = new THREE.Group();
    anchor.add(pivot);

    // Lifting steel road leaf extending forward along local -Z from 0 -> -visualLeafLen
    const leafGeo = new THREE.BoxGeometry(deckW, 0.85, visualLeafLen);
    leafGeo.translate(0, -0.4, -visualLeafLen * 0.5);
    pivot.add(new THREE.Mesh(leafGeo, deckMat));
    disposables.push(leafGeo);

    // Twin red steel bridge side trusses + yellow launch chevrons on the lifting leaf!
    const trussGeo = new THREE.BoxGeometry(0.75, 2.4, visualLeafLen);
    for (const side of [-1, 1]) {
      const tr = new THREE.Mesh(trussGeo, trussMat);
      tr.position.set(side * (deckW * 0.5 - 0.35), 1.0, -visualLeafLen * 0.5);
      pivot.add(tr);
    }
    disposables.push(trussGeo);

    const lipGeo = new THREE.PlaneGeometry(deckW - 1.2, 3.6);
    lipGeo.rotateX(-Math.PI / 2);
    const lipMesh = new THREE.Mesh(lipGeo, stripeMat);
    lipMesh.position.set(0, 0.09, -visualLeafLen + 2.2);
    pivot.add(lipMesh);
    disposables.push(lipGeo);

    // Far-side landing approach deck (static visual ramp edge on the opposite bank)
    const beaconMat = new THREE.MeshBasicMaterial({ color: '#00ff88' });
    const beaconGeo = new THREE.SphereGeometry(1.15, 8, 8);
    const beaconL = new THREE.Mesh(beaconGeo, beaconMat);
    beaconL.position.set(-deckW * 0.5 - 1.2, 5.2, 0);
    const beaconR = new THREE.Mesh(beaconGeo, beaconMat);
    beaconR.position.set(deckW * 0.5 + 1.2, 5.2, 0);
    anchor.add(beaconL, beaconR);
    disposables.push(beaconMat, beaconGeo);

    // Twin bridge towers flanking the hinge
    const towerGeo = new THREE.BoxGeometry(1.4, 6.4, 1.8);
    for (const side of [-1, 1]) {
      const tw = new THREE.Mesh(towerGeo, trussMat);
      tw.position.set(side * (deckW * 0.5 + 1.2), 2.8, 0);
      anchor.add(tw);
    }
    disposables.push(towerGeo);

    group.add(anchor);

    // Sync visual rotation pitch angle cleanly with deterministic physics height!
    const heightRatio = Math.min(1, physLeafLen / Math.max(1, visualLeafLen));
    updaters.push((raceTimeSec) => {
      const open = evalDrawbridgeOpenFactor(db, raceTimeSec);
      const rawAngle = evalDrawbridgeAngleRad(db, raceTimeSec);
      // Pitch upward around local +X (tilting local -Z end UP toward +Y!)
      pivot.rotation.x = Math.asin(Math.min(0.65, Math.sin(rawAngle) * heightRatio));
      if (open < 0.08) {
        beaconMat.color.set('#00ff88'); // FLAT: green
      } else if (open < 0.68) {
        beaconMat.color.set('#ffbe0b'); // RISING RAMP LAUNCH ZONE: pulsing amber!
      } else {
        beaconMat.color.set('#ff2a55'); // HIGH PEAK: red warning!
      }
    });
  }
}

function createSmashableGateMaterials(
  theme: TrackThemePalette,
  style: NonNullable<StuntFeatures['smashGates']>[number]['style'],
): { mat: THREE.Material; stripeGMat: THREE.MeshBasicMaterial } {
  const isGlass = style === 'neon-glass';
  const mat = isGlass
    ? new THREE.MeshBasicMaterial({
        color: '#00f5ff',
        transparent: true,
        opacity: 0.62,
        side: THREE.DoubleSide,
      })
    : createArcadeFacetMaterial(theme, {
        vertexColors: false,
        color: style === 'rally-crates' ? '#d9822b' : '#ff5400',
        specStrength: 0.35,
      });
  const stripeGMat = new THREE.MeshBasicMaterial({ color: isGlass ? '#ff2a85' : '#ffea00' });
  return { mat, stripeGMat };
}

function populateSmashableCrateStack(
  g: THREE.Group,
  fullW: number,
  mat: THREE.Material,
  stripeGMat: THREE.Material,
  disposables: Array<{ dispose: () => void }>,
): void {
  const cols = Math.max(3, Math.round(fullW / 1.8));
  const crateW = fullW / cols;
  const crateGeo = new THREE.BoxGeometry(crateW * 0.9, 1.35, 1.15);
  disposables.push(crateGeo);
  for (let c = 0; c < cols; c++) {
    const x = -fullW * 0.5 + (c + 0.5) * crateW;
    const bot = new THREE.Mesh(crateGeo, mat);
    bot.position.set(x, 0.72, 0);
    g.add(bot);
    if (c > 0 && c < cols - 1) {
      const top = new THREE.Mesh(crateGeo, c % 2 === 0 ? stripeGMat : mat);
      top.position.set(x, 2.05, 0);
      g.add(top);
    }
  }
}

function populateSmashablePanel(
  g: THREE.Group,
  fullW: number,
  mat: THREE.Material,
  stripeGMat: THREE.Material,
  disposables: Array<{ dispose: () => void }>,
): void {
  const panelGeo = new THREE.BoxGeometry(fullW, 2.9, 0.38);
  const panel = new THREE.Mesh(panelGeo, mat);
  panel.position.set(0, 1.5, 0);
  g.add(panel);
  const barGeo = new THREE.BoxGeometry(fullW + 0.4, 0.42, 0.55);
  const topBar = new THREE.Mesh(barGeo, stripeGMat);
  topBar.position.set(0, 3.05, 0);
  g.add(topBar);
  disposables.push(panelGeo, barGeo);
}

function buildSmashableGates(
  ctx: StuntBuildContext,
  smashGates: NonNullable<StuntFeatures['smashGates']>,
): void {
  const { group, spline, theme, disposables, updaters } = ctx;
  const L = spline.totalLength;
  const gateGroups: Array<{ idx: number; obj: THREE.Group }> = [];

  for (let i = 0; i < smashGates.length && i < 30; i++) {
    const gate = smashGates[i];
    const smp = spline.sampleAtS(gate.sFrac * L);
    const g = new THREE.Group();
    g.matrixAutoUpdate = false;
    g.matrix.copy(makeBasisMatrix(smp, pt(smp, gate.dCenter, 0)));
    g.matrixWorldNeedsUpdate = true;

    const fullW = gate.halfWidth * 2;
    const { mat, stripeGMat } = createSmashableGateMaterials(theme, gate.style);
    disposables.push(mat, stripeGMat);

    if (gate.style === 'rally-crates') {
      populateSmashableCrateStack(g, fullW, mat, stripeGMat, disposables);
    } else {
      populateSmashablePanel(g, fullW, mat, stripeGMat, disposables);
    }

    group.add(g);
    gateGroups.push({ idx: i, obj: g });
  }

  updaters.push((_rt, _vt, refCar) => {
    const mask = refCar ? refCar.smashedGateMask : 0;
    for (const item of gateGroups) {
      item.obj.visible = (mask & (1 << item.idx)) === 0;
    }
  });
}

function appendPuddleHazard(
  spline: TrackSpline,
  hz: Extract<NonNullable<StuntFeatures['hazards']>[number], { kind: 'puddle' }>,
  puddlePos: number[],
  puddleIdx: number[],
): void {
  const L = spline.totalLength;
  const span = fracSpan(hz.startFrac, hz.endFrac);
  const steps = Math.max(8, Math.round((span * L) / 3.0));
  for (let k = 0; k < steps; k++) {
    const u0 = k / steps;
    const u1 = (k + 1) / steps;
    // Tapered organic oval puddle ends
    const w0 = hz.halfWidth * Math.sin(Math.PI * Math.max(0.08, Math.min(0.92, u0)));
    const w1 = hz.halfWidth * Math.sin(Math.PI * Math.max(0.08, Math.min(0.92, u1)));
    const s0 = spline.sampleAtS((hz.startFrac + span * u0) * L);
    const s1 = spline.sampleAtS((hz.startFrac + span * u1) * L);
    addQuad(
      puddlePos,
      puddleIdx,
      pt(s0, hz.dCenter - w0, 0.08),
      pt(s0, hz.dCenter + w0, 0.08),
      pt(s1, hz.dCenter - w1, 0.08),
      pt(s1, hz.dCenter + w1, 0.08),
    );
  }
}

function buildCrosswindHazard(
  ctx: StuntBuildContext,
  hz: Extract<NonNullable<StuntFeatures['hazards']>[number], { kind: 'crosswind' }>,
): void {
  const { group, spline, disposables, updaters } = ctx;
  const L = spline.totalLength;
  const span = fracSpan(hz.startFrac, hz.endFrac);
  const streakMat = new THREE.MeshBasicMaterial({
    color: '#d4f5ff',
    transparent: true,
    opacity: 0.42,
    side: THREE.DoubleSide,
    depthWrite: false,
  });
  const streakGeo = new THREE.PlaneGeometry(7.5, 0.35);
  disposables.push(streakMat, streakGeo);

  const streaks: Array<{ mesh: THREE.Mesh; smp: SplineSample; phase: number; h: number }> = [];
  const count = 12;
  for (let k = 0; k < count; k++) {
    const u = (k + 0.5) / count;
    const smp = spline.sampleAtS((hz.startFrac + span * u) * L);
    const m = new THREE.Mesh(streakGeo, streakMat);
    group.add(m);
    streaks.push({ mesh: m, smp, phase: (k * 0.37) % 1, h: 1.4 + (k % 3) * 1.4 });
  }

  updaters.push((raceTimeSec) => {
    const accel = evalCrosswindAccel(hz, raceTimeSec);
    const dir = accel >= 0 ? 1 : -1;
    const speed = 0.75 + Math.abs(accel) * 0.06;
    for (const st of streaks) {
      const p = ((raceTimeSec * speed + st.phase) % 1) * 2 - 1; // -1..+1 across road
      const d = p * dir * (st.smp.halfWidth + 3.0);
      st.mesh.position.copy(pt(st.smp, d, st.h));
      st.mesh.rotation.y = Math.atan2(st.smp.tangent.x, st.smp.tangent.z);
    }
  });
}

function buildSweeperHazard(
  ctx: StuntBuildContext,
  hz: Extract<NonNullable<StuntFeatures['hazards']>[number], { kind: 'sweeper' }>,
): void {
  const { group, spline, theme, disposables, updaters } = ctx;
  const smp = spline.sampleAtS(hz.sFrac * spline.totalLength);
  const anchor = new THREE.Group();
  anchor.matrixAutoUpdate = false;
  anchor.matrix.copy(makeBasisMatrix(smp, pt(smp, 0, 0)));
  anchor.matrixWorldNeedsUpdate = true;

  // Overhead rail gantry spanning across track
  const railW = (smp.halfWidth + spline.def.wallOffset) * 2;
  const gantryMat = createArcadeFacetMaterial(theme, {
    vertexColors: false,
    color: '#273049',
    specStrength: 0.35,
  });
  const railGeo = new THREE.BoxGeometry(railW, 0.7, 0.9);
  const rail = new THREE.Mesh(railGeo, gantryMat);
  rail.position.set(0, 6.2, 0);
  anchor.add(rail);
  disposables.push(gantryMat, railGeo);

  // Moving obstacle carriage sliding smoothly along local +X (d axis!)
  const mover = new THREE.Group();
  const beamCol = hz.style === 'laser' ? '#ff0054' : hz.style === 'crane' ? '#ffbe0b' : '#00f5ff';
  const beamMat = new THREE.MeshBasicMaterial({ color: beamCol });
  const beamGeo = new THREE.BoxGeometry(hz.barHalfWidth * 2, 2.4, 1.2);
  const beam = new THREE.Mesh(beamGeo, beamMat);
  beam.position.set(0, 1.35, 0);
  const tetherGeo = new THREE.BoxGeometry(0.45, 3.8, 0.45);
  const tether = new THREE.Mesh(tetherGeo, gantryMat);
  tether.position.set(0, 4.2, 0);
  mover.add(beam, tether);
  anchor.add(mover);
  group.add(anchor);
  disposables.push(beamMat, beamGeo, tetherGeo);

  updaters.push((raceTimeSec) => {
    mover.position.x = evalSweeperCenterD(hz, raceTimeSec);
  });
}

function buildDynamicHazards(
  ctx: StuntBuildContext,
  hazards: NonNullable<StuntFeatures['hazards']>,
): void {
  const { group, spline, disposables } = ctx;
  const puddlePos: number[] = [];
  const puddleIdx: number[] = [];

  for (const hz of hazards) {
    if (hz.kind === 'puddle') {
      appendPuddleHazard(spline, hz, puddlePos, puddleIdx);
    } else if (hz.kind === 'crosswind') {
      buildCrosswindHazard(ctx, hz);
    } else if (hz.kind === 'sweeper') {
      buildSweeperHazard(ctx, hz);
    }
  }

  if (puddlePos.length === 0) return;
  const pGeo = new THREE.BufferGeometry();
  pGeo.setAttribute('position', new THREE.Float32BufferAttribute(puddlePos, 3));
  pGeo.setIndex(puddleIdx);
  const puddleMat = new THREE.MeshBasicMaterial({
    color: '#2ec4f6',
    transparent: true,
    opacity: 0.56,
    side: THREE.DoubleSide,
    depthWrite: false,
  });
  const pMesh = new THREE.Mesh(pGeo, puddleMat);
  pMesh.renderOrder = 1;
  group.add(pMesh);
  disposables.push(pGeo, puddleMat);
}

function buildStuntFeatureSet(ctx: StuntBuildContext, f: StuntFeatures): void {
  if (f.boostPads?.length) buildBoostPads(ctx, f.boostPads);
  if (f.ramps?.length) buildKickerRamps(ctx, f.ramps);
  if (f.gaps?.length) buildChasmGaps(ctx, f.gaps);
  if (f.splitDividers?.length) buildSplitDividers(ctx, f.splitDividers);
  if (f.tunnels?.length) {
    for (const tun of f.tunnels) buildSingleTunnel(ctx, tun);
  }
  if (f.drawbridges?.length) buildTimedDrawbridges(ctx, f.drawbridges);
  if (f.smashGates?.length) buildSmashableGates(ctx, f.smashGates);
  if (f.hazards?.length) buildDynamicHazards(ctx, f.hazards);
}

/**
 * Build all 3D visual & animated stunt set-pieces for Hyper Stunt Cup tracks:
 *   - Animated glowing chevron Boost Pads
 *   - Sculpted 3D Kicker Ramps (exact match to evalRampHeight physics!)
 *   - Chasm Gap hazard lip beacons & drop edges
 *   - Physical 3D Split-Route Center Divider Islands (exact match to evalSplitDividerHalfWidth!)
 *   - 3D Enclosed Tunnels (Underwater Acrylic Glass Tube, Neon Cyber Strobe, Alpine Bore, Crystal Cavern)
 *   - Animated 3D Hydraulic Timed Drawbridges + 3-state warning strobes
 *   - Destructible 3D Smashable Shortcut Gates (vanish cleanly when smashed, respawn each lap!)
 *   - 3D Dynamic Hazards (Reflective Hydroplane Puddles, Animated Crosswind Ribbons, Sweeping Lasers/Cranes/Drones)
 *   - Monumental 360° Vertical Loop Neon/Steel Support Archways!
 */
export function buildStuntTrackVisuals(
  group: THREE.Group,
  spline: TrackSpline,
  theme: TrackThemePalette,
  disposables: Array<{ dispose: () => void }>,
): StuntSceneController {
  const f = spline.def.stuntFeatures;
  const updaters: StuntUpdater[] = [];

  // Shared facet material for vertex-colored solid stunt structures
  const solidMat = createArcadeFacetMaterial(theme, {
    vertexColors: true,
    specStrength: 0.32,
  });
  solidMat.side = THREE.DoubleSide;
  disposables.push(solidMat);

  const ctx: StuntBuildContext = {
    group,
    spline,
    theme,
    disposables,
    updaters,
    solidMat,
    solidPos: [],
    solidCol: [],
    solidIdx: [],
  };

  if (spline.hasLoops) {
    buildLoopSupportArches(ctx);
  }

  if (!f) {
    return { update: () => {} };
  }

  buildStuntFeatureSet(ctx, f);

  // Final merged solid stunt structures mesh (single draw call for ramp trusses, split islands & gap lips!)
  if (ctx.solidPos.length > 0) {
    const sGeo = new THREE.BufferGeometry();
    sGeo.setAttribute('position', new THREE.Float32BufferAttribute(ctx.solidPos, 3));
    sGeo.setAttribute('color', new THREE.Float32BufferAttribute(ctx.solidCol, 3));
    sGeo.setIndex(ctx.solidIdx);
    sGeo.computeVertexNormals();
    group.add(new THREE.Mesh(sGeo, solidMat));
    disposables.push(sGeo);
  }

  return {
    update: (raceTimeSec, visualTimeSec, refCar) => {
      for (let i = 0; i < updaters.length; i++) {
        updaters[i](raceTimeSec, visualTimeSec, refCar);
      }
    },
  };
}
