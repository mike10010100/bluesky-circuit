import * as THREE from 'three';
import type { CarState, ChassisArchetype, TrackThemePalette } from '../sim/types';
import { createArcadeFacetMaterial } from './shaders';

export interface CarVisualRig {
  root: THREE.Group;
  bodyGroup: THREE.Group;
  exteriorGroup: THREE.Group;
  cockpitGroup: THREE.Group;
  steeringWheel: THREE.Group;
  frontWheels: THREE.Group[];
  allWheelMeshes: THREE.Mesh[];
  brakeLightMat: THREE.ShaderMaterial;
  boostFlames: THREE.Mesh[];
  dashCanvas?: HTMLCanvasElement;
  dashCtx?: CanvasRenderingContext2D;
  dashTexture?: THREE.CanvasTexture;
  lastDashUpdate: number;
}

let sharedShadowTexture: THREE.CanvasTexture | null = null;

function getContactShadowTexture(): THREE.CanvasTexture {
  if (sharedShadowTexture) return sharedShadowTexture;
  const c = document.createElement('canvas');
  c.width = 128;
  c.height = 128;
  const ctx = c.getContext('2d');
  if (ctx) {
    const grad = ctx.createRadialGradient(64, 64, 14, 64, 64, 60);
    grad.addColorStop(0, 'rgba(6, 10, 22, 0.72)');
    grad.addColorStop(0.62, 'rgba(6, 10, 22, 0.42)');
    grad.addColorStop(1, 'rgba(6, 10, 22, 0.0)');
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, 128, 128);
  }
  sharedShadowTexture = new THREE.CanvasTexture(c);
  return sharedShadowTexture;
}

function addBox(
  parent: THREE.Group,
  w: number,
  h: number,
  d: number,
  x: number,
  y: number,
  z: number,
  mat: THREE.Material,
  rx = 0,
  ry = 0,
  rz = 0,
): THREE.Mesh {
  const m = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), mat);
  m.position.set(x, y, z);
  m.rotation.set(rx, ry, rz);
  parent.add(m);
  return m;
}

/**
 * Build a distinct flat-shaded 1990s low-poly car rig (+X right, +Y up, -Z forward).
 * Includes grounded contact shadow, steering/spinning wheels, glowing brake lamps,
 * drift-boost exhaust flames, and an interactive Cockpit interior for the player car.
 */
export function buildCarVisualRig(
  archetype: ChassisArchetype,
  primaryHex: string,
  secondaryHex: string,
  accentHex: string,
  theme: TrackThemePalette,
  includeCockpit: boolean,
  nameplateLabel?: string,
  nameplateAvatarUrl?: string,
  ghostStyle = false,
): CarVisualRig {
  const root = new THREE.Group();
  const bodyGroup = new THREE.Group();
  const exteriorGroup = new THREE.Group();
  const cockpitGroup = new THREE.Group();
  cockpitGroup.visible = false;

  root.add(bodyGroup);
  bodyGroup.add(exteriorGroup);
  bodyGroup.add(cockpitGroup);

  // Grounded soft contact shadow under the car so it feels planted on the tarmac
  const shadowGeo = new THREE.PlaneGeometry(2.65, 5.2);
  shadowGeo.rotateX(-Math.PI / 2);
  const shadowMat = new THREE.MeshBasicMaterial({
    map: getContactShadowTexture(),
    transparent: true,
    depthWrite: false,
    polygonOffset: true,
    polygonOffsetFactor: -1,
  });
  const shadowMesh = new THREE.Mesh(shadowGeo, shadowMat);
  shadowMesh.position.y = 0.04;
  root.add(shadowMesh);

  // Materials using our custom hue-shifted faceted arcade shader
  const primaryMat = createArcadeFacetMaterial(theme, {
    color: primaryHex,
    specStrength: 0.55,
    shininess: 38,
    rimStrength: 0.36,
  });
  const secondaryMat = createArcadeFacetMaterial(theme, {
    color: secondaryHex,
    specStrength: 0.42,
    shininess: 30,
    rimStrength: 0.25,
  });
  const accentMat = createArcadeFacetMaterial(theme, {
    color: accentHex,
    specStrength: 0.5,
    shininess: 32,
    rimStrength: 0.3,
  });
  const darkMat = createArcadeFacetMaterial(theme, {
    color: '#181c26',
    specStrength: 0.22,
    shininess: 18,
    rimStrength: 0.14,
  });
  const glassMat = createArcadeFacetMaterial(theme, {
    color: '#193556',
    emissive: '#071426',
    specStrength: 0.92,
    shininess: 72,
    rimStrength: 0.48,
  });
  const tireMat = createArcadeFacetMaterial(theme, {
    color: '#16181f',
    specStrength: 0.12,
    shininess: 10,
    rimStrength: 0.12,
  });
  const rimMat = createArcadeFacetMaterial(theme, {
    color: '#dce4f0',
    specStrength: 0.72,
    shininess: 48,
    rimStrength: 0.3,
  });
  const headlightMat = createArcadeFacetMaterial(theme, {
    color: '#fffce8',
    emissive: theme.isNight ? '#fff5ba' : '#887b44',
    specStrength: 0.4,
    rimStrength: 0.2,
  });
  const brakeLightMat = createArcadeFacetMaterial(theme, {
    color: '#ff2424',
    emissive: '#7a0a0a',
    specStrength: 0.3,
    rimStrength: 0.15,
  });
  const flameMat = new THREE.MeshBasicMaterial({
    color: '#ffcf33',
    transparent: true,
    opacity: 0.9,
  });

  // Archetype-specific wheel positions & proportions across all 20 chassis classes
  type WheelDef = { x: number; y: number; z: number; r: number; w: number; front: boolean };
  let wheelCoords: WheelDef[];
  if (archetype === 'formula' || archetype === 'trackday') {
    wheelCoords = [
      { x: -0.98, y: 0.34, z: -1.42, r: 0.34, w: 0.34, front: true },
      { x: 0.98, y: 0.34, z: -1.42, r: 0.34, w: 0.34, front: true },
      { x: -1.04, y: 0.38, z: 1.38, r: 0.38, w: 0.46, front: false },
      { x: 1.04, y: 0.38, z: 1.38, r: 0.38, w: 0.46, front: false },
    ];
  } else if (archetype === 'classicgp') {
    wheelCoords = [
      { x: -0.88, y: 0.39, z: -1.36, r: 0.39, w: 0.21, front: true },
      { x: 0.88, y: 0.39, z: -1.36, r: 0.39, w: 0.21, front: true },
      { x: -0.92, y: 0.41, z: 1.28, r: 0.41, w: 0.25, front: false },
      { x: 0.92, y: 0.41, z: 1.28, r: 0.41, w: 0.25, front: false },
    ];
  } else if (archetype === 'raidtruck') {
    wheelCoords = [
      { x: -1.02, y: 0.49, z: -1.34, r: 0.49, w: 0.40, front: true },
      { x: 1.02, y: 0.49, z: -1.34, r: 0.49, w: 0.40, front: true },
      { x: -1.04, y: 0.50, z: 1.32, r: 0.50, w: 0.42, front: false },
      { x: 1.04, y: 0.50, z: 1.32, r: 0.50, w: 0.42, front: false },
    ];
  } else if (archetype === 'kei') {
    wheelCoords = [
      { x: -0.76, y: 0.30, z: -1.04, r: 0.30, w: 0.24, front: true },
      { x: 0.76, y: 0.30, z: -1.04, r: 0.30, w: 0.24, front: true },
      { x: -0.78, y: 0.31, z: 1.02, r: 0.31, w: 0.26, front: false },
      { x: 0.78, y: 0.31, z: 1.02, r: 0.31, w: 0.26, front: false },
    ];
  } else if (archetype === 'longtail' || archetype === 'prototype') {
    wheelCoords = [
      { x: -0.96, y: 0.34, z: -1.42, r: 0.34, w: 0.33, front: true },
      { x: 0.96, y: 0.34, z: -1.42, r: 0.34, w: 0.33, front: true },
      { x: -0.98, y: 0.37, z: 1.36, r: 0.37, w: 0.42, front: false },
      { x: 0.98, y: 0.37, z: 1.36, r: 0.37, w: 0.42, front: false },
    ];
  } else {
    wheelCoords = [
      { x: -0.92, y: 0.35, z: -1.32, r: 0.35, w: 0.30, front: true },
      { x: 0.92, y: 0.35, z: -1.32, r: 0.35, w: 0.30, front: true },
      { x: -0.94, y: 0.36, z: 1.28, r: 0.36, w: 0.36, front: false },
      { x: 0.94, y: 0.36, z: 1.28, r: 0.36, w: 0.36, front: false },
    ];
  }

  const frontWheels: THREE.Group[] = [];
  const allWheelMeshes: THREE.Mesh[] = [];

  for (const wc of wheelCoords) {
    const pivot = new THREE.Group();
    pivot.position.set(wc.x, wc.y, wc.z);
    const tireGeo = new THREE.CylinderGeometry(wc.r, wc.r, wc.w, 10);
    tireGeo.rotateZ(Math.PI / 2);
    const tire = new THREE.Mesh(tireGeo, tireMat);
    const hubGeo = new THREE.CylinderGeometry(wc.r * 0.56, wc.r * 0.56, wc.w + 0.03, 6);
    hubGeo.rotateZ(Math.PI / 2);
    const hub = new THREE.Mesh(hubGeo, rimMat);
    tire.add(hub);
    pivot.add(tire);
    exteriorGroup.add(pivot);
    allWheelMeshes.push(tire);
    if (wc.front) frontWheels.push(pivot);
  }

  // Sculpted silhouette per archetype (all 100% original geometry)
  if (archetype === 'formula') {
    // Low pointed nose cone & monocoque tub
    addBox(exteriorGroup, 0.78, 0.34, 2.9, 0, 0.46, 0.15, primaryMat);
    addBox(exteriorGroup, 0.46, 0.24, 1.35, 0, 0.40, -1.55, primaryMat, 0.09);
    // White nose stripe
    addBox(exteriorGroup, 0.34, 0.05, 2.2, 0, 0.64, -0.55, secondaryMat);
    // Wide front wing + endplates
    addBox(exteriorGroup, 1.98, 0.08, 0.52, 0, 0.22, -2.02, secondaryMat);
    addBox(exteriorGroup, 0.07, 0.26, 0.56, -0.99, 0.31, -2.02, accentMat);
    addBox(exteriorGroup, 0.07, 0.26, 0.56, 0.99, 0.31, -2.02, accentMat);
    // Sculpted sidepods + radiator intakes
    addBox(exteriorGroup, 0.52, 0.38, 1.65, -0.64, 0.46, 0.36, primaryMat);
    addBox(exteriorGroup, 0.52, 0.38, 1.65, 0.64, 0.46, 0.36, primaryMat);
    addBox(exteriorGroup, 0.44, 0.24, 0.12, -0.64, 0.46, -0.45, darkMat);
    addBox(exteriorGroup, 0.44, 0.24, 0.12, 0.64, 0.46, -0.45, darkMat);
    // Overhead airbox + engine cover fin
    addBox(exteriorGroup, 0.48, 0.42, 1.15, 0, 0.84, 0.62, primaryMat, -0.14);
    addBox(exteriorGroup, 0.36, 0.14, 0.14, 0, 0.98, 0.08, darkMat);
    // Open cockpit helmeted driver
    const helmet = new THREE.Mesh(new THREE.IcosahedronGeometry(0.21, 0), accentMat);
    helmet.position.set(0, 0.84, -0.16);
    exteriorGroup.add(helmet);
    addBox(exteriorGroup, 0.26, 0.09, 0.12, 0, 0.86, -0.32, glassMat);
    // Tall dual-plane rear wing + endplates
    addBox(exteriorGroup, 1.76, 0.09, 0.48, 0, 1.06, 1.88, secondaryMat, 0.14);
    addBox(exteriorGroup, 1.76, 0.08, 0.26, 0, 0.84, 1.94, primaryMat, 0.1);
    addBox(exteriorGroup, 0.08, 0.66, 0.58, -0.88, 0.84, 1.88, primaryMat);
    addBox(exteriorGroup, 0.08, 0.66, 0.58, 0.88, 0.84, 1.88, primaryMat);
    // Central F1 rain/brake light + diffuser
    addBox(exteriorGroup, 0.96, 0.22, 0.44, 0, 0.26, 1.82, darkMat);
    addBox(exteriorGroup, 0.22, 0.18, 0.08, 0, 0.48, 2.02, brakeLightMat);
  } else if (archetype === 'supercar') {
    // Low wide Italian wedge body
    addBox(exteriorGroup, 1.96, 0.46, 4.35, 0, 0.50, 0.0, primaryMat);
    // Sloped hood wedge
    addBox(exteriorGroup, 1.84, 0.26, 1.55, 0, 0.68, -1.25, primaryMat, 0.15);
    // Dark lower aero splitter & diffuser
    addBox(exteriorGroup, 2.04, 0.14, 4.48, 0, 0.24, 0.0, darkMat);
    // Sculpted teardrop canopy & side glass
    addBox(exteriorGroup, 1.38, 0.42, 1.68, 0, 0.92, -0.05, glassMat);
    addBox(exteriorGroup, 1.30, 0.12, 1.15, 0, 1.12, 0.05, secondaryMat);
    // Louvered rear engine deck
    addBox(exteriorGroup, 1.34, 0.18, 1.15, 0, 0.84, 1.25, secondaryMat, -0.14);
    // Racing center stripe
    addBox(exteriorGroup, 0.36, 0.04, 4.18, 0, 0.76, -0.05, accentMat);
    // Wide GT rear wing on twin struts
    addBox(exteriorGroup, 1.96, 0.08, 0.44, 0, 1.06, 1.92, secondaryMat, 0.08);
    addBox(exteriorGroup, 0.07, 0.34, 0.36, -0.62, 0.88, 1.92, darkMat);
    addBox(exteriorGroup, 0.07, 0.34, 0.36, 0.62, 0.88, 1.92, darkMat);
    addBox(exteriorGroup, 0.06, 0.24, 0.48, -0.98, 1.06, 1.92, accentMat);
    addBox(exteriorGroup, 0.06, 0.24, 0.48, 0.98, 1.06, 1.92, accentMat);
    // Headlights & wide brake lamp bar
    addBox(exteriorGroup, 0.46, 0.14, 0.1, -0.62, 0.56, -2.17, headlightMat);
    addBox(exteriorGroup, 0.46, 0.14, 0.1, 0.62, 0.56, -2.17, headlightMat);
    addBox(exteriorGroup, 1.72, 0.14, 0.1, 0, 0.58, 2.18, brakeLightMat);
  } else if (archetype === 'tuner') {
    // 90s JDM widebody street coupe
    addBox(exteriorGroup, 1.92, 0.54, 4.30, 0, 0.56, 0.0, primaryMat);
    // Wide flared fenders
    addBox(exteriorGroup, 2.06, 0.34, 0.96, 0, 0.46, -1.32, primaryMat);
    addBox(exteriorGroup, 2.06, 0.34, 1.02, 0, 0.46, 1.28, primaryMat);
    // Front intercooler mouth & lip spoiler
    addBox(exteriorGroup, 2.02, 0.14, 0.55, 0, 0.24, -1.96, darkMat);
    addBox(exteriorGroup, 0.92, 0.22, 0.12, 0, 0.36, -2.14, rimMat);
    // Side neon/accent trim stripe
    addBox(exteriorGroup, 1.98, 0.12, 3.8, 0, 0.46, 0.0, accentMat);
    // Distinct greenhouse cabin
    addBox(exteriorGroup, 1.48, 0.48, 1.85, 0, 1.04, 0.10, glassMat);
    addBox(exteriorGroup, 1.42, 0.10, 1.28, 0, 1.28, 0.15, secondaryMat);
    // Hood vent
    addBox(exteriorGroup, 0.56, 0.08, 0.55, 0, 0.84, -1.25, darkMat);
    // High drift wing
    addBox(exteriorGroup, 1.90, 0.08, 0.38, 0, 1.18, 1.86, darkMat, 0.06);
    addBox(exteriorGroup, 0.08, 0.38, 0.26, -0.72, 0.98, 1.86, darkMat);
    addBox(exteriorGroup, 0.08, 0.38, 0.26, 0.72, 0.98, 1.86, darkMat);
    // Headlights & twin square JDM tail lamps
    addBox(exteriorGroup, 0.44, 0.16, 0.1, -0.66, 0.64, -2.14, headlightMat);
    addBox(exteriorGroup, 0.44, 0.16, 0.1, 0.66, 0.64, -2.14, headlightMat);
    addBox(exteriorGroup, 0.56, 0.18, 0.1, -0.58, 0.66, 2.15, brakeLightMat);
    addBox(exteriorGroup, 0.56, 0.18, 0.1, 0.58, 0.66, 2.15, brakeLightMat);
  } else if (archetype === 'rally') {
    // Group-B wide-box rally hatchback
    addBox(exteriorGroup, 1.94, 0.58, 3.92, 0, 0.60, 0.0, primaryMat);
    // Boxy rally arches
    addBox(exteriorGroup, 2.08, 0.38, 0.94, 0, 0.48, -1.20, primaryMat);
    addBox(exteriorGroup, 2.08, 0.38, 0.96, 0, 0.48, 1.18, primaryMat);
    // Tall hatchback cabin
    addBox(exteriorGroup, 1.56, 0.54, 2.05, 0, 1.12, 0.34, glassMat);
    addBox(exteriorGroup, 1.50, 0.12, 1.72, 0, 1.38, 0.36, primaryMat);
    // Roof rally scoop & livery stripes
    addBox(exteriorGroup, 0.36, 0.14, 0.48, 0, 1.48, 0.02, secondaryMat);
    addBox(exteriorGroup, 1.98, 0.14, 3.7, 0, 0.58, 0.0, secondaryMat);
    addBox(exteriorGroup, 1.98, 0.08, 3.7, 0, 0.46, 0.0, accentMat);
    // Quad yellow rally fog light pod on nose
    addBox(exteriorGroup, 1.16, 0.22, 0.24, 0, 0.72, -2.02, darkMat);
    for (const lx of [-0.42, -0.14, 0.14, 0.42]) {
      addBox(exteriorGroup, 0.20, 0.18, 0.08, lx, 0.72, -2.14, headlightMat);
    }
    // Roofline rear rally spoiler & mudflaps
    addBox(exteriorGroup, 1.66, 0.10, 0.42, 0, 1.42, 1.46, accentMat, 0.18);
    addBox(exteriorGroup, 0.36, 0.24, 0.05, -0.92, 0.24, 1.68, accentMat);
    addBox(exteriorGroup, 0.36, 0.24, 0.05, 0.92, 0.24, 1.68, accentMat);
    // Rear tail lamps
    addBox(exteriorGroup, 0.48, 0.22, 0.1, -0.66, 0.70, 1.96, brakeLightMat);
    addBox(exteriorGroup, 0.48, 0.22, 0.1, 0.66, 0.70, 1.96, brakeLightMat);
  } else if (archetype === 'prototype') {
    // Group-C Le Mans endurance prototype: low wide fender pods, bubble canopy & dorsal shark fin
    addBox(exteriorGroup, 2.04, 0.38, 4.65, 0, 0.42, 0.06, primaryMat);
    addBox(exteriorGroup, 2.08, 0.12, 4.78, 0, 0.20, 0.04, darkMat);
    // Raised front wheel-arch pontoons flanking a sunken nose channel
    addBox(exteriorGroup, 0.56, 0.28, 1.75, -0.74, 0.64, -1.25, primaryMat, 0.14);
    addBox(exteriorGroup, 0.56, 0.28, 1.75, 0.74, 0.64, -1.25, primaryMat, 0.14);
    addBox(exteriorGroup, 0.84, 0.16, 1.50, 0, 0.52, -1.38, secondaryMat, 0.18);
    // Teardrop bubble endurance canopy
    addBox(exteriorGroup, 1.06, 0.44, 1.68, 0, 0.86, -0.18, glassMat);
    addBox(exteriorGroup, 0.94, 0.12, 1.10, 0, 1.06, -0.05, secondaryMat);
    // Dorsal LMP shark fin & sculpted rear deck
    addBox(exteriorGroup, 0.10, 0.46, 1.75, 0, 0.94, 1.15, accentMat);
    addBox(exteriorGroup, 1.92, 0.26, 1.45, 0, 0.68, 1.45, primaryMat, -0.05);
    // Integrated low-drag endurance rear wing
    addBox(exteriorGroup, 2.02, 0.09, 0.46, 0, 1.04, 2.18, secondaryMat, 0.10);
    addBox(exteriorGroup, 0.08, 0.56, 0.68, -0.98, 0.82, 2.12, primaryMat);
    addBox(exteriorGroup, 0.08, 0.56, 0.68, 0.98, 0.82, 2.12, primaryMat);
    addBox(exteriorGroup, 0.34, 0.18, 0.10, -0.74, 0.56, -2.26, headlightMat);
    addBox(exteriorGroup, 0.34, 0.18, 0.10, 0.74, 0.56, -2.26, headlightMat);
    addBox(exteriorGroup, 1.76, 0.12, 0.10, 0, 0.54, 2.38, brakeLightMat);
  } else if (archetype === 'gt1') {
    // Homologation GT1 race coupe: ultra-wide splitter, roof snorkel & giant swan-neck wing
    addBox(exteriorGroup, 2.06, 0.44, 4.48, 0, 0.46, 0.0, primaryMat);
    addBox(exteriorGroup, 2.16, 0.12, 4.66, 0, 0.21, -0.04, darkMat);
    addBox(exteriorGroup, 1.92, 0.24, 1.55, 0, 0.66, -1.25, primaryMat, 0.14);
    addBox(exteriorGroup, 0.62, 0.07, 0.68, 0, 0.80, -1.25, darkMat);
    addBox(exteriorGroup, 1.38, 0.42, 1.65, 0, 0.92, -0.05, glassMat);
    addBox(exteriorGroup, 1.32, 0.12, 1.12, 0, 1.12, 0.02, primaryMat);
    // Roof air snorkel intake
    addBox(exteriorGroup, 0.32, 0.22, 0.88, 0, 1.24, 0.28, accentMat);
    addBox(exteriorGroup, 0.24, 0.14, 0.10, 0, 1.24, -0.16, darkMat);
    // Side stripe + giant high GT1 rear wing
    addBox(exteriorGroup, 2.10, 0.12, 3.7, 0, 0.48, 0.0, secondaryMat);
    addBox(exteriorGroup, 2.10, 0.09, 0.50, 0, 1.24, 2.04, darkMat, 0.12);
    addBox(exteriorGroup, 0.08, 0.52, 0.36, -0.66, 0.96, 1.96, darkMat);
    addBox(exteriorGroup, 0.08, 0.52, 0.36, 0.66, 0.96, 1.96, darkMat);
    addBox(exteriorGroup, 0.07, 0.34, 0.58, -1.05, 1.20, 2.04, accentMat);
    addBox(exteriorGroup, 0.07, 0.34, 0.58, 1.05, 1.20, 2.04, accentMat);
    addBox(exteriorGroup, 0.46, 0.14, 0.10, -0.68, 0.54, -2.24, headlightMat);
    addBox(exteriorGroup, 0.46, 0.14, 0.10, 0.68, 0.54, -2.24, headlightMat);
    addBox(exteriorGroup, 0.62, 0.16, 0.10, -0.58, 0.56, 2.24, brakeLightMat);
    addBox(exteriorGroup, 0.62, 0.16, 0.10, 0.58, 0.56, 2.24, brakeLightMat);
  } else if (archetype === 'stockcar') {
    // Banked-oval Stock Car: smooth slab sides, rounded roof & steep ducktail blade spoiler (no tall wing)
    addBox(exteriorGroup, 1.96, 0.58, 4.46, 0, 0.54, 0.0, primaryMat);
    addBox(exteriorGroup, 1.90, 0.24, 1.48, 0, 0.72, -1.45, primaryMat, 0.12);
    addBox(exteriorGroup, 2.00, 0.18, 4.52, 0, 0.24, 0.0, secondaryMat);
    addBox(exteriorGroup, 1.54, 0.48, 1.92, 0, 1.04, 0.04, glassMat);
    addBox(exteriorGroup, 1.46, 0.12, 1.32, 0, 1.28, 0.05, accentMat);
    // Bold racing side stripe
    addBox(exteriorGroup, 2.00, 0.16, 3.8, 0, 0.58, 0.0, accentMat);
    // Steep low NASCAR ducktail blade
    addBox(exteriorGroup, 1.88, 0.28, 0.09, 0, 0.94, 2.16, secondaryMat, -0.35);
    addBox(exteriorGroup, 0.42, 0.16, 0.08, -0.62, 0.58, -2.23, headlightMat);
    addBox(exteriorGroup, 0.42, 0.16, 0.08, 0.62, 0.58, -2.23, headlightMat);
    addBox(exteriorGroup, 0.56, 0.16, 0.08, -0.58, 0.64, 2.23, brakeLightMat);
    addBox(exteriorGroup, 0.56, 0.16, 0.08, 0.58, 0.64, 2.23, brakeLightMat);
  } else if (archetype === 'muscle') {
    // Classic wide American Muscle Fastback with exposed chrome supercharger blower scoop
    addBox(exteriorGroup, 1.98, 0.58, 4.56, 0, 0.58, 0.0, primaryMat);
    addBox(exteriorGroup, 2.02, 0.18, 4.62, 0, 0.26, 0.0, darkMat);
    // Twin full-length racing stripes
    addBox(exteriorGroup, 0.26, 0.04, 4.46, -0.24, 0.89, 0.0, secondaryMat);
    addBox(exteriorGroup, 0.26, 0.04, 4.46, 0.24, 0.89, 0.0, secondaryMat);
    // Exposed chrome V8 supercharger blower + red butterfly intake scoop on the long hood!
    addBox(exteriorGroup, 0.54, 0.30, 0.72, 0, 1.00, -1.12, rimMat);
    addBox(exteriorGroup, 0.48, 0.14, 0.18, 0, 1.12, -1.48, accentMat);
    // Sloped fastback cabin & rear louvers
    addBox(exteriorGroup, 1.52, 0.46, 1.82, 0, 1.06, 0.22, glassMat);
    addBox(exteriorGroup, 1.46, 0.12, 1.15, 0, 1.28, 0.12, primaryMat);
    addBox(exteriorGroup, 1.38, 0.22, 0.96, 0, 0.98, 1.24, darkMat, -0.28);
    // Rear chin spoiler
    addBox(exteriorGroup, 1.92, 0.14, 0.30, 0, 0.94, 2.12, darkMat, 0.18);
    // Quad round-style headlights & tri-bar tail lamps
    for (const hx of [-0.74, -0.46, 0.46, 0.74]) {
      addBox(exteriorGroup, 0.18, 0.18, 0.08, hx, 0.62, -2.28, headlightMat);
    }
    addBox(exteriorGroup, 1.74, 0.18, 0.09, 0, 0.64, 2.28, brakeLightMat);
  } else if (archetype === 'kei') {
    // Compact Japanese Kei micro-coupe: short, narrow, tall boxy peppy stance
    addBox(exteriorGroup, 1.56, 0.56, 3.16, 0, 0.54, 0.0, primaryMat);
    addBox(exteriorGroup, 1.62, 0.14, 3.22, 0, 0.24, 0.0, darkMat);
    addBox(exteriorGroup, 1.42, 0.58, 1.72, 0, 1.08, 0.16, glassMat);
    addBox(exteriorGroup, 1.38, 0.12, 1.52, 0, 1.38, 0.18, secondaryMat);
    // Two-tone lower body band + cute roof lip spoiler
    addBox(exteriorGroup, 1.60, 0.16, 3.10, 0, 0.42, 0.0, accentMat);
    addBox(exteriorGroup, 1.44, 0.09, 0.32, 0, 1.40, 1.12, accentMat, 0.15);
    // Oversized bright circular-style headlights & chunky rear bumper lamps
    addBox(exteriorGroup, 0.32, 0.26, 0.10, -0.50, 0.60, -1.58, headlightMat);
    addBox(exteriorGroup, 0.32, 0.26, 0.10, 0.50, 0.60, -1.58, headlightMat);
    addBox(exteriorGroup, 0.40, 0.24, 0.10, -0.48, 0.64, 1.58, brakeLightMat);
    addBox(exteriorGroup, 0.40, 0.24, 0.10, 0.48, 0.64, 1.58, brakeLightMat);
  } else if (archetype === 'cyberwedge') {
    // 90s futuristic concept razor-wedge: extreme angled wedge plane, neon visor strip & twin vertical tailfins
    addBox(exteriorGroup, 2.02, 0.30, 4.58, 0, 0.38, 0.05, primaryMat);
    addBox(exteriorGroup, 1.94, 0.36, 3.92, 0, 0.64, 0.24, primaryMat, 0.16);
    // Recessed wedge canopy glass flush with slope
    addBox(exteriorGroup, 1.42, 0.26, 1.85, 0, 0.90, 0.02, glassMat, 0.16);
    // Full-width glowing neon visor headlight & rear lightblade
    addBox(exteriorGroup, 1.92, 0.10, 0.12, 0, 0.42, -2.26, headlightMat);
    addBox(exteriorGroup, 1.96, 0.12, 0.12, 0, 0.62, 2.34, brakeLightMat);
    // Glowing accent side blades + twin vertical stabilizer fins
    addBox(exteriorGroup, 2.08, 0.08, 4.10, 0, 0.34, 0.05, accentMat);
    addBox(exteriorGroup, 0.08, 0.48, 1.38, -0.94, 0.96, 1.58, secondaryMat);
    addBox(exteriorGroup, 0.08, 0.48, 1.38, 0.94, 0.96, 1.58, secondaryMat);
    addBox(exteriorGroup, 1.96, 0.07, 0.38, 0, 1.18, 2.12, accentMat);
  } else if (archetype === 'barchetta') {
    // Open-top Italian Speedster / Barchetta: roofless, aero wind-deflector, dual humps & helmeted driver
    addBox(exteriorGroup, 1.96, 0.46, 4.28, 0, 0.50, 0.0, primaryMat);
    addBox(exteriorGroup, 2.02, 0.14, 4.38, 0, 0.23, 0.0, darkMat);
    addBox(exteriorGroup, 1.84, 0.24, 1.50, 0, 0.66, -1.24, primaryMat, 0.14);
    addBox(exteriorGroup, 0.34, 0.04, 4.10, 0, 0.75, -0.02, secondaryMat);
    // Low frameless wrap-around speedster aero screen
    addBox(exteriorGroup, 1.46, 0.24, 0.14, 0, 0.84, -0.66, glassMat, -0.45);
    // Open cockpit tub + dual sculpted speedster rollover fairings
    addBox(exteriorGroup, 1.32, 0.16, 1.12, 0, 0.72, -0.02, darkMat);
    addBox(exteriorGroup, 0.44, 0.34, 1.18, -0.44, 0.86, 0.92, primaryMat, -0.14);
    addBox(exteriorGroup, 0.44, 0.34, 1.18, 0.44, 0.86, 0.92, primaryMat, -0.14);
    const helmet = new THREE.Mesh(new THREE.IcosahedronGeometry(0.21, 0), accentMat);
    helmet.position.set(-0.34, 0.92, 0.04);
    exteriorGroup.add(helmet);
    addBox(exteriorGroup, 0.44, 0.14, 0.10, -0.64, 0.56, -2.14, headlightMat);
    addBox(exteriorGroup, 0.44, 0.14, 0.10, 0.64, 0.56, -2.14, headlightMat);
    addBox(exteriorGroup, 1.66, 0.14, 0.10, 0, 0.58, 2.14, brakeLightMat);
  } else if (archetype === 'trackday') {
    // Exposed-wheel featherweight Track-Day weapon: tubular roll-cage exoskeleton, open wheels & big wing
    addBox(exteriorGroup, 1.08, 0.36, 3.12, 0, 0.44, 0.05, primaryMat);
    addBox(exteriorGroup, 0.72, 0.22, 1.12, 0, 0.38, -1.52, primaryMat, 0.12);
    // Exposed front splitter + dual side exoskeleton frame rails
    addBox(exteriorGroup, 1.88, 0.08, 0.46, 0, 0.20, -1.92, darkMat);
    addBox(exteriorGroup, 0.12, 0.12, 2.15, -0.62, 0.74, 0.08, accentMat, 0.08);
    addBox(exteriorGroup, 0.12, 0.12, 2.15, 0.62, 0.74, 0.08, accentMat, 0.08);
    // Tall roll hoop behind helmeted driver
    addBox(exteriorGroup, 0.10, 0.62, 0.10, -0.44, 0.92, 0.48, secondaryMat);
    addBox(exteriorGroup, 0.10, 0.62, 0.10, 0.44, 0.92, 0.48, secondaryMat);
    addBox(exteriorGroup, 0.96, 0.10, 0.10, 0, 1.22, 0.48, secondaryMat);
    const helmet = new THREE.Mesh(new THREE.IcosahedronGeometry(0.21, 0), secondaryMat);
    helmet.position.set(0, 0.88, -0.08);
    exteriorGroup.add(helmet);
    // Exposed rear engine deck + high track-day rear wing
    addBox(exteriorGroup, 0.88, 0.34, 1.08, 0, 0.66, 1.18, darkMat);
    addBox(exteriorGroup, 1.84, 0.09, 0.44, 0, 1.16, 1.86, accentMat, 0.12);
    addBox(exteriorGroup, 0.08, 0.66, 0.42, -0.72, 0.82, 1.82, darkMat);
    addBox(exteriorGroup, 0.08, 0.66, 0.42, 0.72, 0.82, 1.82, darkMat);
    addBox(exteriorGroup, 0.24, 0.14, 0.08, -0.42, 0.50, -2.02, headlightMat);
    addBox(exteriorGroup, 0.24, 0.14, 0.08, 0.42, 0.50, -2.02, headlightMat);
    addBox(exteriorGroup, 0.78, 0.14, 0.08, 0, 0.54, 1.82, brakeLightMat);
  } else if (archetype === 'touring') {
    // 90s DTM / BTCC 3-box Touring Sedan with crisp boxy fender flares & trunk wing
    addBox(exteriorGroup, 1.90, 0.58, 4.34, 0, 0.58, 0.0, primaryMat);
    addBox(exteriorGroup, 2.08, 0.36, 0.96, 0, 0.46, -1.32, primaryMat);
    addBox(exteriorGroup, 2.08, 0.36, 1.00, 0, 0.46, 1.28, primaryMat);
    addBox(exteriorGroup, 2.02, 0.14, 0.52, 0, 0.22, -2.04, darkMat);
    // Upright crisp 3-box sedan cabin
    addBox(exteriorGroup, 1.56, 0.54, 1.94, 0, 1.12, 0.06, glassMat);
    addBox(exteriorGroup, 1.50, 0.12, 1.52, 0, 1.38, 0.08, primaryMat);
    // Bold diagonal DTM livery side stripes
    addBox(exteriorGroup, 1.96, 0.16, 4.10, 0, 0.56, 0.0, secondaryMat);
    addBox(exteriorGroup, 1.98, 0.09, 4.10, 0, 0.42, 0.0, accentMat);
    // Boxy trunk-mounted touring wing
    addBox(exteriorGroup, 1.84, 0.09, 0.38, 0, 1.12, 1.94, secondaryMat, 0.08);
    addBox(exteriorGroup, 0.08, 0.30, 0.26, -0.68, 0.96, 1.94, darkMat);
    addBox(exteriorGroup, 0.08, 0.30, 0.26, 0.68, 0.96, 1.94, darkMat);
    addBox(exteriorGroup, 0.48, 0.20, 0.10, -0.64, 0.66, -2.17, headlightMat);
    addBox(exteriorGroup, 0.48, 0.20, 0.10, 0.64, 0.66, -2.17, headlightMat);
    addBox(exteriorGroup, 0.56, 0.20, 0.10, -0.60, 0.68, 2.17, brakeLightMat);
    addBox(exteriorGroup, 0.56, 0.20, 0.10, 0.60, 0.68, 2.17, brakeLightMat);
  } else if (archetype === 'raidtruck') {
    // Dakar Rally Raid Desert Trophy Truck: lifted tall body, giant tires, dual rear spares & roof lightbar
    addBox(exteriorGroup, 2.02, 0.68, 4.38, 0, 0.92, 0.0, primaryMat);
    addBox(exteriorGroup, 1.66, 0.26, 4.12, 0, 0.48, 0.0, darkMat);
    // High desert truck cab
    addBox(exteriorGroup, 1.68, 0.58, 1.68, 0, 1.52, -0.22, glassMat);
    addBox(exteriorGroup, 1.64, 0.14, 1.50, 0, 1.82, -0.20, secondaryMat);
    // Sloped rear trophy-truck bed cage & twin visible spare tires
    addBox(exteriorGroup, 1.72, 0.52, 1.58, 0, 1.38, 1.32, darkMat, -0.28);
    const spareGeo = new THREE.CylinderGeometry(0.42, 0.42, 0.34, 10);
    spareGeo.rotateZ(Math.PI / 2);
    for (const sx of [-0.46, 0.46]) {
      const sp = new THREE.Mesh(spareGeo, tireMat);
      sp.position.set(sx, 1.36, 1.48);
      sp.rotation.x = 0.45;
      exteriorGroup.add(sp);
    }
    // Roof LED floodlight bar & skid plate bumper
    addBox(exteriorGroup, 1.48, 0.16, 0.18, 0, 1.94, -0.84, darkMat);
    addBox(exteriorGroup, 1.36, 0.11, 0.08, 0, 1.94, -0.94, headlightMat);
    addBox(exteriorGroup, 1.72, 0.26, 0.38, 0, 0.56, -2.12, rimMat, -0.35);
    addBox(exteriorGroup, 2.06, 0.16, 4.10, 0, 0.88, 0.0, accentMat);
    addBox(exteriorGroup, 0.42, 0.22, 0.10, -0.68, 0.98, -2.19, headlightMat);
    addBox(exteriorGroup, 0.42, 0.22, 0.10, 0.68, 0.98, -2.19, headlightMat);
    addBox(exteriorGroup, 0.44, 0.26, 0.10, -0.70, 0.98, 2.19, brakeLightMat);
    addBox(exteriorGroup, 0.44, 0.26, 0.10, 0.70, 0.98, 2.19, brakeLightMat);
  } else if (archetype === 'roadster') {
    // Classic lightweight open-top Roadster: compact body, swept windshield, chrome roll hoop, clean deck
    addBox(exteriorGroup, 1.82, 0.50, 3.86, 0, 0.52, 0.0, primaryMat);
    addBox(exteriorGroup, 1.74, 0.18, 1.35, 0, 0.72, -1.16, primaryMat, 0.08);
    addBox(exteriorGroup, 1.86, 0.12, 3.92, 0, 0.25, 0.0, darkMat);
    // Open interior + driver helmet + classic chrome roll hoop
    addBox(exteriorGroup, 1.36, 0.18, 1.18, 0, 0.74, 0.08, darkMat);
    addBox(exteriorGroup, 1.44, 0.42, 0.09, 0, 0.96, -0.54, glassMat, -0.38);
    addBox(exteriorGroup, 1.48, 0.07, 0.10, 0, 1.16, -0.44, rimMat);
    addBox(exteriorGroup, 0.96, 0.08, 0.08, 0, 1.14, 0.66, rimMat);
    addBox(exteriorGroup, 0.08, 0.40, 0.08, -0.46, 0.94, 0.66, rimMat);
    addBox(exteriorGroup, 0.08, 0.40, 0.08, 0.46, 0.94, 0.66, rimMat);
    const helmet = new THREE.Mesh(new THREE.IcosahedronGeometry(0.20, 0), accentMat);
    helmet.position.set(-0.34, 0.96, 0.10);
    exteriorGroup.add(helmet);
    addBox(exteriorGroup, 0.28, 0.04, 3.74, 0, 0.80, -0.02, secondaryMat);
    addBox(exteriorGroup, 0.36, 0.18, 0.10, -0.58, 0.60, -1.93, headlightMat);
    addBox(exteriorGroup, 0.36, 0.18, 0.10, 0.58, 0.60, -1.93, headlightMat);
    addBox(exteriorGroup, 0.44, 0.16, 0.10, -0.56, 0.62, 1.93, brakeLightMat);
    addBox(exteriorGroup, 0.44, 0.16, 0.10, 0.56, 0.62, 1.93, brakeLightMat);
  } else if (archetype === 'canam') {
    // Unlimited Can-Am open-cockpit downforce monster: ultra-wide pontoons, chrome intake stacks & skyscraper wing
    addBox(exteriorGroup, 2.14, 0.40, 4.32, 0, 0.44, 0.0, primaryMat);
    addBox(exteriorGroup, 2.20, 0.12, 4.44, 0, 0.20, 0.0, darkMat);
    addBox(exteriorGroup, 0.62, 0.24, 1.65, -0.74, 0.64, -1.18, primaryMat, 0.12);
    addBox(exteriorGroup, 0.62, 0.24, 1.65, 0.74, 0.64, -1.18, primaryMat, 0.12);
    // Open cockpit + helmet + exposed gleaming V8 velocity intake stacks behind driver!
    addBox(exteriorGroup, 1.12, 0.16, 1.12, 0, 0.64, -0.15, darkMat);
    const helmet = new THREE.Mesh(new THREE.IcosahedronGeometry(0.21, 0), secondaryMat);
    helmet.position.set(0.22, 0.88, -0.16);
    exteriorGroup.add(helmet);
    for (const sx of [-0.24, 0.24]) {
      for (const sz of [0.58, 0.86, 1.14]) {
        addBox(exteriorGroup, 0.11, 0.28, 0.11, sx, 0.78, sz, rimMat);
      }
    }
    // Iconic skyscraper Can-Am strut rear wing
    addBox(exteriorGroup, 2.16, 0.10, 0.56, 0, 1.54, 1.84, accentMat, 0.14);
    addBox(exteriorGroup, 0.08, 0.98, 0.34, -0.68, 1.06, 1.78, rimMat);
    addBox(exteriorGroup, 0.08, 0.98, 0.34, 0.68, 1.06, 1.78, rimMat);
    addBox(exteriorGroup, 0.07, 0.36, 0.62, -1.08, 1.52, 1.84, secondaryMat);
    addBox(exteriorGroup, 0.07, 0.36, 0.62, 1.08, 1.52, 1.84, secondaryMat);
    addBox(exteriorGroup, 1.82, 0.12, 0.10, 0, 0.50, 2.16, brakeLightMat);
  } else if (archetype === 'longtail') {
    // Mulsanne Low-Drag Longtail Hypercar: stretched 4.95m tapering tail & sleek teardrop canopy
    addBox(exteriorGroup, 1.98, 0.42, 4.92, 0, 0.45, 0.24, primaryMat);
    addBox(exteriorGroup, 2.04, 0.12, 5.04, 0, 0.21, 0.24, darkMat);
    addBox(exteriorGroup, 1.84, 0.22, 1.62, 0, 0.64, -1.36, primaryMat, 0.15);
    addBox(exteriorGroup, 1.26, 0.40, 1.78, 0, 0.88, -0.18, glassMat);
    addBox(exteriorGroup, 1.16, 0.10, 1.22, 0, 1.08, -0.05, secondaryMat);
    // Elongated sloping engine cover & twin low-drag tailfin stabilizers
    addBox(exteriorGroup, 1.48, 0.24, 1.88, 0, 0.72, 1.56, secondaryMat, -0.11);
    addBox(exteriorGroup, 0.08, 0.34, 1.45, -0.84, 0.82, 1.92, accentMat);
    addBox(exteriorGroup, 0.08, 0.34, 1.45, 0.84, 0.82, 1.92, accentMat);
    addBox(exteriorGroup, 1.72, 0.08, 0.36, 0, 0.96, 2.52, primaryMat, 0.06);
    addBox(exteriorGroup, 0.44, 0.14, 0.10, -0.66, 0.54, -2.22, headlightMat);
    addBox(exteriorGroup, 0.44, 0.14, 0.10, 0.66, 0.54, -2.22, headlightMat);
    addBox(exteriorGroup, 1.74, 0.12, 0.10, 0, 0.54, 2.70, brakeLightMat);
  } else if (archetype === 'hyperev') {
    // Aero Electric Hypercar: flying buttresses, glowing cyan energy rails & active split aero blade
    addBox(exteriorGroup, 2.00, 0.42, 4.42, 0, 0.46, 0.0, primaryMat);
    addBox(exteriorGroup, 2.08, 0.12, 4.54, 0, 0.20, 0.0, darkMat);
    // Glowing accent energy strips along lower skirts & grille-less nose
    addBox(exteriorGroup, 2.12, 0.07, 3.65, 0, 0.30, 0.02, accentMat);
    addBox(exteriorGroup, 1.32, 0.42, 1.76, 0, 0.90, -0.08, glassMat);
    addBox(exteriorGroup, 1.22, 0.10, 1.18, 0, 1.10, 0.0, secondaryMat);
    // Flying aero buttress arches from roof to rear fenders
    addBox(exteriorGroup, 0.22, 0.18, 1.55, -0.78, 0.92, 0.96, primaryMat, -0.22);
    addBox(exteriorGroup, 0.22, 0.18, 1.55, 0.78, 0.92, 0.96, primaryMat, -0.22);
    // Active split dual-plane rear aero wing
    addBox(exteriorGroup, 0.84, 0.08, 0.40, -0.52, 1.04, 1.98, accentMat, 0.10);
    addBox(exteriorGroup, 0.84, 0.08, 0.40, 0.52, 1.04, 1.98, accentMat, 0.10);
    addBox(exteriorGroup, 1.82, 0.09, 0.10, 0, 0.52, -2.22, headlightMat);
    addBox(exteriorGroup, 1.84, 0.10, 0.10, 0, 0.58, 2.22, brakeLightMat);
  } else if (archetype === 'classicgp') {
    // 1960s Cigar-Body Grand Prix Racer: slender bullet fuselage, exposed skinny wheels, side exhausts, NO wings!
    addBox(exteriorGroup, 0.86, 0.46, 3.45, 0, 0.50, 0.05, primaryMat);
    addBox(exteriorGroup, 0.64, 0.36, 1.08, 0, 0.46, -1.78, primaryMat, 0.06);
    addBox(exteriorGroup, 0.48, 0.26, 0.14, 0, 0.46, -2.32, secondaryMat);
    addBox(exteriorGroup, 0.34, 0.16, 0.10, 0, 0.46, -2.38, darkMat);
    // Classic racing stripe + rounded tail cone
    addBox(exteriorGroup, 0.26, 0.05, 2.95, 0, 0.74, -0.25, secondaryMat);
    addBox(exteriorGroup, 0.66, 0.38, 0.82, 0, 0.54, 1.92, primaryMat, -0.14);
    // Tiny Brooklands aero screen + exposed driver helmet + chrome roll hoop
    addBox(exteriorGroup, 0.56, 0.18, 0.08, 0, 0.82, -0.52, glassMat, -0.45);
    const helmet = new THREE.Mesh(new THREE.IcosahedronGeometry(0.21, 0), accentMat);
    helmet.position.set(0, 0.90, -0.02);
    exteriorGroup.add(helmet);
    addBox(exteriorGroup, 0.52, 0.08, 0.08, 0, 1.08, 0.42, rimMat);
    addBox(exteriorGroup, 0.07, 0.34, 0.07, -0.24, 0.92, 0.42, rimMat);
    addBox(exteriorGroup, 0.07, 0.34, 0.07, 0.24, 0.92, 0.42, rimMat);
    // Twin gleaming chrome side exhaust pipes
    addBox(exteriorGroup, 0.10, 0.10, 2.35, -0.50, 0.44, 0.86, rimMat);
    addBox(exteriorGroup, 0.10, 0.10, 2.35, 0.50, 0.44, 0.86, rimMat);
    addBox(exteriorGroup, 0.24, 0.16, 0.08, 0, 0.52, 2.32, brakeLightMat);
  } else {
    // Cyber-Arcade Pursuit GT Interceptor: ram-splitter, roof pursuit lightbar & twin jet nacelles
    addBox(exteriorGroup, 2.00, 0.54, 4.48, 0, 0.54, 0.0, primaryMat);
    addBox(exteriorGroup, 2.12, 0.16, 4.62, 0, 0.24, -0.04, darkMat);
    addBox(exteriorGroup, 1.52, 0.48, 1.88, 0, 1.04, 0.06, glassMat);
    addBox(exteriorGroup, 1.46, 0.12, 1.32, 0, 1.28, 0.08, secondaryMat);
    // Iconic twin-color pursuit lightbar mounted on the roof!
    const redBeaconMat = createArcadeFacetMaterial(theme, { color: '#ff2233', emissive: '#cc1122' });
    const blueBeaconMat = createArcadeFacetMaterial(theme, { color: '#00ccff', emissive: '#0088cc' });
    addBox(exteriorGroup, 0.56, 0.15, 0.24, -0.32, 1.40, 0.04, redBeaconMat);
    addBox(exteriorGroup, 0.56, 0.15, 0.24, 0.32, 1.40, 0.04, blueBeaconMat);
    addBox(exteriorGroup, 0.14, 0.16, 0.26, 0, 1.40, 0.04, darkMat);
    // Aggressive side striping + rear pursuit spoiler + twin exhaust pods
    addBox(exteriorGroup, 2.04, 0.14, 4.10, 0, 0.52, 0.0, accentMat);
    addBox(exteriorGroup, 1.94, 0.09, 0.40, 0, 1.10, 1.98, darkMat, 0.10);
    addBox(exteriorGroup, 0.08, 0.34, 0.32, -0.72, 0.92, 1.98, darkMat);
    addBox(exteriorGroup, 0.08, 0.34, 0.32, 0.72, 0.92, 1.98, darkMat);
    addBox(exteriorGroup, 0.54, 0.16, 0.10, -0.64, 0.62, -2.24, headlightMat);
    addBox(exteriorGroup, 0.54, 0.16, 0.10, 0.64, 0.62, -2.24, headlightMat);
    addBox(exteriorGroup, 1.78, 0.16, 0.10, 0, 0.64, 2.24, brakeLightMat);
  }

  // Dual boost exhaust flames (hidden until boostTimer > 0)
  const boostFlames: THREE.Mesh[] = [];
  const flameGeo = new THREE.ConeGeometry(0.14, 0.85, 6);
  flameGeo.rotateX(Math.PI / 2);
  for (const fx of [-0.32, 0.32]) {
    const flame = new THREE.Mesh(flameGeo, flameMat);
    flame.position.set(fx, 0.34, 2.42);
    flame.visible = false;
    exteriorGroup.add(flame);
    boostFlames.push(flame);
  }

  // Interactive Cockpit interior (for Cockpit cam & future WebXR VR seat!)
  const steeringWheel = new THREE.Group();
  let dashCanvas: HTMLCanvasElement | undefined;
  let dashCtx: CanvasRenderingContext2D | undefined;
  let dashTexture: THREE.CanvasTexture | undefined;

  if (includeCockpit) {
    const isOpenWheel = archetype === 'formula' || archetype === 'trackday' || archetype === 'classicgp';
    const isOpenTop = isOpenWheel || archetype === 'barchetta' || archetype === 'roadster' || archetype === 'canam';

    // Sculpted matte dash cowl + hood visible ahead
    addBox(cockpitGroup, 1.48, 0.28, 0.65, 0, 0.56, -0.78, darkMat);
    // Visible painted hood nose stretching out in front of the driver
    addBox(cockpitGroup, isOpenWheel ? 0.54 : 1.56, 0.16, 1.48, 0, 0.54, -1.72, primaryMat, 0.04);
    addBox(cockpitGroup, 0.26, 0.04, 1.38, 0, 0.64, -1.68, secondaryMat);
    // Left/right cockpit framing pillars or open-wheel/open-top mirrors
    if (!isOpenTop) {
      addBox(cockpitGroup, 0.07, 0.68, 0.07, -0.72, 1.08, -0.72, darkMat, -0.32, 0, -0.14);
      addBox(cockpitGroup, 0.07, 0.68, 0.07, 0.72, 1.08, -0.72, darkMat, -0.32, 0, 0.14);
      addBox(cockpitGroup, 1.42, 0.08, 0.12, 0, 1.38, -0.58, darkMat);
    } else {
      // Side mirrors + exposed front tires for open-wheelers
      addBox(cockpitGroup, 0.24, 0.12, 0.12, -0.68, 0.80, -0.82, primaryMat);
      addBox(cockpitGroup, 0.24, 0.12, 0.12, 0.68, 0.80, -0.82, primaryMat);
      if (isOpenWheel) {
        addBox(cockpitGroup, 0.36, 0.56, 0.72, -0.98, 0.42, -1.42, tireMat);
        addBox(cockpitGroup, 0.36, 0.56, 0.72, 0.98, 0.42, -1.42, tireMat);
      }
    }

    // Diegetic digital dash screen canvas (Speed + Gear + LED RPM strip) cleanly above cowl
    dashCanvas = document.createElement('canvas');
    dashCanvas.width = 256;
    dashCanvas.height = 96;
    dashCtx = dashCanvas.getContext('2d') ?? undefined;
    dashTexture = new THREE.CanvasTexture(dashCanvas);
    const dashPlane = new THREE.Mesh(
      new THREE.PlaneGeometry(0.46, 0.17),
      new THREE.MeshBasicMaterial({ map: dashTexture }),
    );
    dashPlane.position.set(0, 0.82, -0.76);
    dashPlane.rotation.x = -0.18;
    cockpitGroup.add(dashPlane);

    // Steering wheel assembly mounted cleanly below eye line
    steeringWheel.position.set(0, 0.72, -0.48);
    steeringWheel.rotation.x = -0.22;
    const wheelRimGeo = new THREE.TorusGeometry(0.16, 0.022, 6, 12);
    const wheelRim = new THREE.Mesh(wheelRimGeo, darkMat);
    steeringWheel.add(wheelRim);
    addBox(steeringWheel, 0.28, 0.04, 0.03, 0, 0, 0, rimMat);
    addBox(steeringWheel, 0.045, 0.14, 0.03, 0, -0.07, 0, rimMat);
    // Top center alignment stripe on steering wheel (bright red/yellow)
    addBox(steeringWheel, 0.035, 0.045, 0.05, 0, 0.16, 0, accentMat);
    cockpitGroup.add(steeringWheel);
  }

  if (nameplateLabel) {
    const cleanTag = nameplateLabel.startsWith('@') ? nameplateLabel : `@${nameplateLabel}`;
    const c = document.createElement('canvas');
    c.width = 360;
    c.height = 76;
    const ctx = c.getContext('2d');
    const borderColor = ghostStyle ? '#7dd3fc' : '#00f5ff';

    const drawBadge = (avatarImg?: HTMLImageElement) => {
      if (!ctx) return;
      ctx.clearRect(0, 0, c.width, c.height);
      ctx.fillStyle = ghostStyle ? 'rgba(5, 22, 52, 0.78)' : 'rgba(5, 16, 40, 0.90)';
      ctx.fillRect(6, 10, 348, 56);
      ctx.strokeStyle = borderColor;
      ctx.lineWidth = 3;
      ctx.strokeRect(6, 10, 348, 56);

      const hasAvatar = Boolean(avatarImg);
      if (avatarImg) {
        ctx.save();
        ctx.beginPath();
        ctx.arc(40, 38, 20, 0, Math.PI * 2);
        ctx.closePath();
        ctx.clip();
        ctx.drawImage(avatarImg, 20, 18, 40, 40);
        ctx.restore();
        ctx.beginPath();
        ctx.arc(40, 38, 20, 0, Math.PI * 2);
        ctx.strokeStyle = borderColor;
        ctx.lineWidth = 2.5;
        ctx.stroke();
      }

      ctx.fillStyle = '#e0f7ff';
      ctx.font = 'bold 24px monospace';
      ctx.textAlign = hasAvatar ? 'left' : 'center';
      ctx.textBaseline = 'middle';
      const labelStr = cleanTag.slice(0, hasAvatar ? 18 : 21);
      ctx.fillText(labelStr, hasAvatar ? 70 : 180, 39);
    };

    drawBadge();
    const tex = new THREE.CanvasTexture(c);
    const mat = new THREE.SpriteMaterial({ map: tex, transparent: true, depthTest: false });
    const sprite = new THREE.Sprite(mat);
    sprite.position.set(0, 2.18, 0);
    sprite.scale.set(3.15, 0.66, 1);
    exteriorGroup.add(sprite);

    // Load verified Bluesky HTTPS avatar cleanly onto the 3D nameplate badge (strict cdn.bsky.app only!)
    if (nameplateAvatarUrl) {
      try {
        const u = new URL(nameplateAvatarUrl);
        if (u.protocol === 'https:' && u.hostname === 'cdn.bsky.app') {
          const img = new Image();
          img.crossOrigin = 'anonymous';
          img.onload = () => {
            drawBadge(img);
            tex.needsUpdate = true;
          };
          img.src = u.href;
        }
      } catch {
        // Ignore invalid avatar URL
      }
    }
  }

  return {
    root,
    bodyGroup,
    exteriorGroup,
    cockpitGroup,
    steeringWheel,
    frontWheels,
    allWheelMeshes,
    brakeLightMat,
    boostFlames,
    dashCanvas,
    dashCtx,
    dashTexture,
    lastDashUpdate: 0,
  };
}

const tempMat4 = new THREE.Matrix4();
const tempRight = new THREE.Vector3();
const tempUp = new THREE.Vector3();
const tempBack = new THREE.Vector3();

export interface InterpolatedCarPose {
  pos: { x: number; y: number; z: number };
  forward: { x: number; y: number; z: number };
  right: { x: number; y: number; z: number };
  up: { x: number; y: number; z: number };
  bodyRoll: number;
  bodyPitch: number;
  wheelSpin: number;
}

/**
 * Sync a CarVisualRig to the current CarState using its exact interpolated pose.
 */
export function updateCarVisualRig(
  rig: CarVisualRig,
  car: CarState,
  pose: InterpolatedCarPose,
  isCockpitView: boolean,
  speedUnit: 'kmh' | 'mph',
  nowMs: number,
): void {
  rig.root.position.set(pose.pos.x, pose.pos.y, pose.pos.z);

  // Basis matrix: +X = right, +Y = up, +Z = -forward (so -Z faces forward)
  tempRight.set(pose.right.x, pose.right.y, pose.right.z);
  tempUp.set(pose.up.x, pose.up.y, pose.up.z);
  tempBack.set(-pose.forward.x, -pose.forward.y, -pose.forward.z);
  tempMat4.makeBasis(tempRight, tempUp, tempBack);
  rig.root.quaternion.setFromRotationMatrix(tempMat4);

  // Suspension body roll & pitch
  rig.bodyGroup.rotation.z = pose.bodyRoll;
  rig.bodyGroup.rotation.x = pose.bodyPitch;

  // Toggle exterior vs cockpit interior cleanly for the active player camera
  rig.exteriorGroup.visible = !isCockpitView;
  rig.cockpitGroup.visible = isCockpitView;

  // Steering & wheel spin
  const steerAngle = car.steerVisual * 0.42;
  for (const fw of rig.frontWheels) {
    fw.rotation.y = steerAngle;
  }
  for (const w of rig.allWheelMeshes) {
    w.rotation.x = -pose.wheelSpin;
  }

  // Dynamic brake light glow
  rig.brakeLightMat.uniforms.uEmissive.value.set(car.braking ? '#ff3020' : '#550909');

  // Exhaust boost flames
  const boosting = car.boostTimer > 0;
  for (let i = 0; i < rig.boostFlames.length; i++) {
    const f = rig.boostFlames[i];
    f.visible = boosting;
    if (boosting) {
      const pulse = 0.85 + Math.sin(nowMs * 0.06 + i) * 0.35;
      f.scale.set(1, 1, pulse);
    }
  }

  // Live Cockpit wheel rotation + diegetic digital dash update (throttled to ~30 Hz)
  if (isCockpitView) {
    rig.steeringWheel.rotation.z = car.steerVisual * 1.15;
    if (rig.dashCtx && rig.dashTexture && nowMs - rig.lastDashUpdate > 33) {
      rig.lastDashUpdate = nowMs;
      const ctx = rig.dashCtx;
      ctx.fillStyle = '#070b14';
      ctx.fillRect(0, 0, 256, 96);

      // RPM LED strip across top
      const rpmRatio = Math.min(1, car.rpm / car.spec.maxRpm);
      const leds = 14;
      for (let i = 0; i < leds; i++) {
        const lit = i / leds < rpmRatio;
        ctx.fillStyle = !lit
          ? '#1a2438'
          : i >= 11
            ? '#ff2a3c'
            : i >= 8
              ? '#ffd000'
              : '#00f0ff';
        ctx.fillRect(10 + i * 17, 10, 13, 14);
      }

      // Speed readout
      const speedVal = Math.round(car.speed * (speedUnit === 'mph' ? 2.23694 : 3.6));
      ctx.fillStyle = '#ffffff';
      ctx.font = 'bold 44px monospace';
      ctx.textAlign = 'left';
      ctx.fillText(String(speedVal).padStart(3, '0'), 14, 74);

      ctx.fillStyle = '#7dd3fc';
      ctx.font = 'bold 14px monospace';
      ctx.fillText(speedUnit.toUpperCase(), 102, 74);

      // Gear box
      ctx.fillStyle = '#0f2544';
      ctx.fillRect(184, 32, 58, 52);
      ctx.fillStyle = '#ffd43b';
      ctx.font = 'bold 42px monospace';
      ctx.textAlign = 'center';
      ctx.fillText(String(car.gear), 213, 73);

      rig.dashTexture.needsUpdate = true;
    }
  }
}

export interface GhostVisualRig {
  root: THREE.Group;
  frontWheels: THREE.Group[];
  labelSprite: THREE.Sprite;
  dispose: () => void;
}

/**
 * Build a translucent glowing holographic ghost car rig with a crisp floating nameplate sprite
 * (`GOLD PAR`, `PB`, or `@handle`) for Time Attack & imported Ghost Codes.
 */
export function buildGhostCarRig(
  archetype: ChassisArchetype,
  label: string,
  accentHex = '#00f5ff',
): GhostVisualRig {
  const root = new THREE.Group();
  const disposables: Array<{ dispose: () => void }> = [];

  const bodyMat = new THREE.MeshBasicMaterial({
    color: accentHex,
    transparent: true,
    opacity: 0.34,
    depthWrite: false,
  });
  const wireMat = new THREE.MeshBasicMaterial({
    color: '#ffffff',
    transparent: true,
    opacity: 0.45,
    wireframe: true,
    depthWrite: false,
  });
  const wheelMat = new THREE.MeshBasicMaterial({
    color: accentHex,
    transparent: true,
    opacity: 0.42,
    depthWrite: false,
  });
  disposables.push(bodyMat, wireMat, wheelMat);

  const addHoloBox = (w: number, h: number, d: number, x: number, y: number, z: number, rx = 0) => {
    const geo = new THREE.BoxGeometry(w, h, d);
    disposables.push(geo);
    const m = new THREE.Mesh(geo, bodyMat);
    m.position.set(x, y, z);
    m.rotation.x = rx;
    root.add(m);
    const wMesh = new THREE.Mesh(geo, wireMat);
    wMesh.position.set(x, y, z);
    wMesh.rotation.x = rx;
    root.add(wMesh);
  };

  if (archetype === 'formula' || archetype === 'trackday' || archetype === 'classicgp') {
    addHoloBox(0.80, 0.36, 3.05, 0, 0.46, 0.05);
    addHoloBox(0.48, 0.24, 1.35, 0, 0.40, -1.55, 0.09);
    if (archetype !== 'classicgp') {
      addHoloBox(1.94, 0.08, 0.50, 0, 0.22, -2.00);
      addHoloBox(1.76, 0.09, 0.46, 0, 1.06, 1.88, 0.14);
    }
  } else if (archetype === 'raidtruck') {
    addHoloBox(2.02, 0.68, 4.36, 0, 0.92, 0);
    addHoloBox(1.66, 0.58, 1.70, 0, 1.52, -0.20);
  } else if (archetype === 'kei') {
    addHoloBox(1.56, 0.56, 3.16, 0, 0.54, 0);
    addHoloBox(1.40, 0.58, 1.72, 0, 1.08, 0.16);
  } else if (archetype === 'longtail' || archetype === 'prototype') {
    addHoloBox(2.00, 0.42, 4.86, 0, 0.45, 0.18);
    addHoloBox(1.22, 0.42, 1.74, 0, 0.88, -0.14);
    addHoloBox(1.96, 0.08, 0.42, 0, 1.02, 2.34, 0.08);
  } else {
    addHoloBox(1.94, 0.50, 4.25, 0, 0.52, 0);
    addHoloBox(1.44, 0.46, 1.82, 0, 0.98, 0.05);
    addHoloBox(1.90, 0.08, 0.42, 0, 1.16, 1.88, 0.08);
  }

  const frontWheels: THREE.Group[] = [];
  const wheelGeo = new THREE.CylinderGeometry(0.35, 0.35, 0.32, 8);
  wheelGeo.rotateZ(Math.PI / 2);
  disposables.push(wheelGeo);
  for (const wc of [
    { x: -0.94, y: 0.35, z: -1.35, front: true },
    { x: 0.94, y: 0.35, z: -1.35, front: true },
    { x: -0.96, y: 0.36, z: 1.32, front: false },
    { x: 0.96, y: 0.36, z: 1.32, front: false },
  ]) {
    const pivot = new THREE.Group();
    pivot.position.set(wc.x, wc.y, wc.z);
    pivot.add(new THREE.Mesh(wheelGeo, wheelMat));
    root.add(pivot);
    if (wc.front) frontWheels.push(pivot);
  }

  // Floating nameplate sprite above ghost car
  const c = document.createElement('canvas');
  c.width = 256;
  c.height = 64;
  const ctx = c.getContext('2d');
  if (ctx) {
    ctx.fillStyle = 'rgba(5, 14, 34, 0.82)';
    ctx.fillRect(6, 10, 244, 44);
    ctx.strokeStyle = accentHex;
    ctx.lineWidth = 3;
    ctx.strokeRect(6, 10, 244, 44);
    ctx.fillStyle = '#ffffff';
    ctx.font = 'bold 24px monospace';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(label.slice(0, 16).toUpperCase(), 128, 33);
  }
  const spriteTex = new THREE.CanvasTexture(c);
  const spriteMat = new THREE.SpriteMaterial({ map: spriteTex, transparent: true, depthTest: false });
  const labelSprite = new THREE.Sprite(spriteMat);
  labelSprite.position.set(0, 2.35, 0);
  labelSprite.scale.set(3.4, 0.85, 1);
  root.add(labelSprite);
  disposables.push(spriteTex, spriteMat);

  return {
    root,
    frontWheels,
    labelSprite,
    dispose: () => {
      for (const d of disposables) d.dispose();
    },
  };
}

export function updateGhostVisualRig(
  rig: GhostVisualRig,
  pose: {
    pos: { x: number; y: number; z: number };
    forward: { x: number; y: number; z: number };
    right: { x: number; y: number; z: number };
    up: { x: number; y: number; z: number };
    steer: number;
  },
): void {
  rig.root.position.set(pose.pos.x, pose.pos.y, pose.pos.z);
  tempRight.set(pose.right.x, pose.right.y, pose.right.z);
  tempUp.set(pose.up.x, pose.up.y, pose.up.z);
  tempBack.set(-pose.forward.x, -pose.forward.y, -pose.forward.z);
  tempMat4.makeBasis(tempRight, tempUp, tempBack);
  rig.root.quaternion.setFromRotationMatrix(tempMat4);
  for (const fw of rig.frontWheels) {
    fw.rotation.y = pose.steer * 0.42;
  }
}
