import * as THREE from 'three';
import type { TrackThemePalette } from '../../sim/types';
import { createArcadeFacetMaterial } from '../shaders';
import { CarMeshBatcher, createRimGeometry, createTireGeometry } from './geometry';
import { getHeadlightBeamTexture, getNumberPlateTexture } from './textures';
import type { ArchetypeLayout, CarMaterials, HeroArchetype } from './types';

export function createCarMaterials(
  hero: HeroArchetype,
  primaryHex: string,
  secondaryHex: string,
  accentHex: string,
  theme: TrackThemePalette,
  effectiveNum: number,
  plateStyle: ArchetypeLayout['plateStyle'],
): CarMaterials {
  const primaryMat = createArcadeFacetMaterial(theme, {
    color: primaryHex,
    clearcoat: 0.85,
    specStrength: 0.65,
    shininess: 46,
    rimStrength: 0.38,
  });
  const secondaryMat = createArcadeFacetMaterial(theme, {
    color: secondaryHex,
    clearcoat: 0.78,
    specStrength: 0.56,
    shininess: 42,
    rimStrength: 0.32,
  });
  const accentMat = createArcadeFacetMaterial(theme, {
    color: accentHex,
    clearcoat: 0.82,
    specStrength: 0.6,
    shininess: 44,
    rimStrength: 0.34,
  });
  const darkMat = createArcadeFacetMaterial(theme, {
    color: '#171b26',
    clearcoat: 0.22,
    specStrength: 0.24,
    shininess: 20,
    rimStrength: 0.14,
  });
  const glassMat = createArcadeFacetMaterial(theme, {
    color: '#142d4f',
    emissive: '#061224',
    clearcoat: 1.0,
    specStrength: 1.0,
    shininess: 90,
    rimStrength: 0.5,
  });
  const chromeMat = createArcadeFacetMaterial(theme, {
    color: '#dce6f4',
    metallic: 0.85,
    clearcoat: 0.6,
    specStrength: 0.85,
    shininess: 68,
    rimStrength: 0.38,
  });
  const titaniumMat = createArcadeFacetMaterial(theme, {
    color: '#9aa8bc',
    metallic: 0.82,
    clearcoat: 0.5,
    specStrength: 0.78,
    shininess: 60,
    rimStrength: 0.34,
  });
  const tireMat = createArcadeFacetMaterial(theme, {
    color: '#151820',
    clearcoat: 0.04,
    specStrength: 0.14,
    shininess: 12,
    rimStrength: 0.12,
  });
  const caliperMat = createArcadeFacetMaterial(theme, {
    color: hero === 'hyperev' ? '#00f5d4' : '#e61d24',
    emissive: hero === 'hyperev' ? '#005e50' : '#260404',
    clearcoat: 0.65,
    specStrength: 0.52,
    shininess: 36,
    rimStrength: 0.22,
  });
  const headlightMat = createArcadeFacetMaterial(theme, {
    color: '#fffef4',
    emissive: theme.isNight ? '#fff8cc' : '#a89c68',
    clearcoat: 0.9,
    specStrength: 0.65,
    shininess: 64,
    rimStrength: 0.24,
  });
  if (theme.isNight) {
    headlightMat.uniforms.uEmissive.value.setRGB(1.55, 1.48, 1.18);
  }
  const brakeLightMat = createArcadeFacetMaterial(theme, {
    color: '#ff2424',
    emissive: '#6e0a0a',
    clearcoat: 0.9,
    specStrength: 0.5,
    shininess: 56,
    rimStrength: 0.2,
  });
  const decalMat = createArcadeFacetMaterial(theme, {
    color: '#ffffff',
    map: getNumberPlateTexture(effectiveNum, plateStyle),
    alphaTest: 0.5,
    clearcoat: 0.75,
    specStrength: 0.52,
    shininess: 40,
    rimStrength: 0.25,
  });

  const mats: CarMaterials = {
    primary: primaryMat,
    secondary: secondaryMat,
    accent: accentMat,
    dark: darkMat,
    glass: glassMat,
    chrome: chromeMat,
    titanium: titaniumMat,
    tire: tireMat,
    caliper: caliperMat,
    headlight: headlightMat,
    brakeLight: brakeLightMat,
    decal: decalMat,
  };

  // Dedicated high-emissive HDR neon materials for Hyperion Volt-0 (pops under Kawase bloom!)
  if (hero === 'hyperev') {
    const neonPrimary = createArcadeFacetMaterial(theme, {
      color: primaryHex,
      emissive: primaryHex,
      clearcoat: 0.9,
      specStrength: 0.7,
      shininess: 64,
    });
    neonPrimary.uniforms.uEmissive.value.multiplyScalar(theme.isNight ? 1.75 : 1.25);

    const neonAccent = createArcadeFacetMaterial(theme, {
      color: accentHex,
      emissive: accentHex,
      clearcoat: 0.9,
      specStrength: 0.7,
      shininess: 64,
    });
    neonAccent.uniforms.uEmissive.value.multiplyScalar(theme.isNight ? 1.75 : 1.25);

    mats.neonPrimary = neonPrimary;
    mats.neonAccent = neonAccent;
  }

  return mats;
}

export function buildWheelAssemblies(
  layout: ArchetypeLayout,
  exteriorGroup: THREE.Group,
  mats: CarMaterials,
): { frontWheels: THREE.Group[]; allWheelMeshes: THREE.Mesh[] } {
  const frontWheels: THREE.Group[] = [];
  const allWheelMeshes: THREE.Mesh[] = [];

  for (const wc of layout.wheels) {
    const outerSign: 1 | -1 = wc.x >= 0 ? 1 : -1;
    const pivot = new THREE.Group();
    pivot.position.set(wc.x, wc.y, wc.z);

    const tireGeo = createTireGeometry(wc.r, wc.w, outerSign, layout.knobbyTires);
    tireGeo.computeVertexNormals();
    const tire = new THREE.Mesh(tireGeo, mats.tire);

    const rimGeo = createRimGeometry(wc.r, wc.w, outerSign, layout.rimStyle);
    rimGeo.computeVertexNormals();
    const rim = new THREE.Mesh(rimGeo, mats.chrome);
    tire.add(rim);

    // Stationary colored brake caliper peeking cleanly behind the spinning spokes!
    if (layout.showCalipers) {
      const calX = outerSign * (wc.w * 0.5 - Math.min(0.056, wc.w * 0.21));
      const calZ = wc.front ? wc.r * 0.34 : -wc.r * 0.34;
      const calGeo = new THREE.BoxGeometry(0.032, wc.r * 0.32, wc.r * 0.24);
      const calMesh = new THREE.Mesh(calGeo, mats.caliper);
      calMesh.position.set(calX, wc.r * 0.14, calZ);
      pivot.add(calMesh);
    }

    pivot.add(tire);
    exteriorGroup.add(pivot);
    allWheelMeshes.push(tire);
    if (wc.front) frontWheels.push(pivot);
  }

  return { frontWheels, allWheelMeshes };
}

export function buildBoostFlames(layout: ArchetypeLayout, bodyGroup: THREE.Group): THREE.Mesh[] {
  const boostFlames: THREE.Mesh[] = [];
  const outerFlameMat = new THREE.MeshBasicMaterial({
    color: layout.flameOuterHex,
    transparent: true,
    opacity: 0.78,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
  });
  const coreFlameMat = new THREE.MeshBasicMaterial({
    color: layout.flameCoreHex,
    transparent: true,
    opacity: 0.96,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
  });

  for (const ex of layout.exhausts) {
    const s = ex.scale ?? 1.0;
    const outerGeo = new THREE.ConeGeometry(0.145 * s, 0.95 * s, 6, 1, true);
    outerGeo.rotateX(Math.PI / 2);
    outerGeo.translate(0, 0, 0.475 * s); // Base anchored at z = 0 (inside exhaust mouth!)
    const outerMesh = new THREE.Mesh(outerGeo, outerFlameMat);
    outerMesh.position.set(ex.x, ex.y, ex.z);
    outerMesh.visible = false;

    const coreGeo = new THREE.ConeGeometry(0.08 * s, 0.62 * s, 6, 1, true);
    coreGeo.rotateX(Math.PI / 2);
    coreGeo.translate(0, 0, 0.31 * s);
    const coreMesh = new THREE.Mesh(coreGeo, coreFlameMat);
    outerMesh.add(coreMesh);

    bodyGroup.add(outerMesh);
    boostFlames.push(outerMesh);
  }
  return boostFlames;
}

/**
 * Compact flickering hood/engine fire cones shown only when chassis health drops critically low (< 38%).
 */
export function buildDamageFlames(bodyGroup: THREE.Group): THREE.Mesh[] {
  const flames: THREE.Mesh[] = [];
  const outerMat = new THREE.MeshBasicMaterial({
    color: '#ff4d00',
    transparent: true,
    opacity: 0.85,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
  });
  const coreMat = new THREE.MeshBasicMaterial({
    color: '#ffea55',
    transparent: true,
    opacity: 0.95,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
  });
  const spots: ReadonlyArray<readonly [number, number, number, number]> = [
    [-0.24, 0.64, -1.18, 1.0],
    [0.22, 0.62, -1.04, 0.84],
  ];
  for (const [x, y, z, sc] of spots) {
    const outerGeo = new THREE.ConeGeometry(0.18 * sc, 0.72 * sc, 6, 1, true);
    outerGeo.translate(0, 0.36 * sc, 0);
    const outer = new THREE.Mesh(outerGeo, outerMat);
    outer.position.set(x, y, z);
    outer.rotation.x = 0.24; // swept slightly backward by airflow
    outer.visible = false;

    const coreGeo = new THREE.ConeGeometry(0.1 * sc, 0.45 * sc, 6, 1, true);
    coreGeo.translate(0, 0.22 * sc, 0);
    outer.add(new THREE.Mesh(coreGeo, coreMat));
    bodyGroup.add(outer);
    flames.push(outer);
  }
  return flames;
}

export function buildNightHeadlightBeams(
  hero: HeroArchetype,
  layout: ArchetypeLayout,
  theme: TrackThemePalette,
  bodyGroup: THREE.Group,
): THREE.Mesh[] {
  const headlightBeams: THREE.Mesh[] = [];
  if (!theme.isNight || layout.headlightBeams.length === 0) return headlightBeams;

  const beamMat = new THREE.MeshBasicMaterial({
    map: getHeadlightBeamTexture(),
    color: hero === 'hyperev' ? '#c8f8ff' : '#fff4d4',
    transparent: true,
    opacity: 0.11,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
    side: THREE.DoubleSide,
  });
  for (const hb of layout.headlightBeams) {
    const beamLen = 7.4;
    const beamGeo = new THREE.ConeGeometry(0.92, beamLen, 8, 1, true);
    beamGeo.rotateX(Math.PI / 2);
    beamGeo.translate(0, 0, -beamLen * 0.5); // Apex at z = 0 (headlight lens), mouth at -Z!
    const beam = new THREE.Mesh(beamGeo, beamMat);
    beam.position.set(hb.x, hb.y, hb.z);
    beam.rotation.x = -0.055; // Slight downward pitch skimming the tarmac
    bodyGroup.add(beam);
    headlightBeams.push(beam);
  }
  return headlightBeams;
}

function sculptCockpitHood(
  cockpitBatcher: CarMeshBatcher,
  hero: HeroArchetype,
  isOpenWheel: boolean,
  mats: CarMaterials,
): void {
  if (isOpenWheel) {
    cockpitBatcher.tapered(
      {
        zFront: -2.28,
        zBack: -0.96,
        yBottomFront: 0.24,
        yBottomBack: 0.34,
        wBottomFront: 0.24,
        wBottomBack: 0.62,
        yTopFront: 0.38,
        yTopBack: 0.66,
        wTopFront: 0.18,
        wTopBack: 0.52,
      },
      mats.primary,
    );
    cockpitBatcher.tapered(
      {
        zFront: -2.14,
        zBack: -0.98,
        yBottomFront: 0.38,
        yBottomBack: 0.65,
        wBottomFront: 0.1,
        wBottomBack: 0.26,
        yTopFront: 0.41,
        yTopBack: 0.68,
        wTopFront: 0.1,
        wTopBack: 0.24,
      },
      mats.secondary,
    );
    for (const s of [-1, 1] as const) {
      cockpitBatcher.cylinder(
        0.35,
        0.35,
        0.34,
        10,
        s * 0.98,
        0.35,
        -1.42,
        mats.tire,
        0,
        0,
        Math.PI / 2,
        false,
      );
      cockpitBatcher.strut(s * 0.24, 0.46, -1.36, s * 0.84, 0.42, -1.42, 0.025, mats.titanium, 4);
    }
    return;
  }

  cockpitBatcher.tapered(
    {
      zFront: -2.18,
      zBack: -0.94,
      yBottomFront: 0.42,
      yBottomBack: 0.52,
      wBottomFront: 1.56,
      wBottomBack: 1.68,
      yTopFront: 0.52,
      yTopBack: 0.68,
      wTopFront: 1.44,
      wTopBack: 1.58,
    },
    mats.primary,
  );
  for (const s of [-1, 1] as const) {
    cockpitBatcher.tapered(
      {
        zFront: -2.12,
        zBack: -0.96,
        yBottomFront: 0.48,
        yBottomBack: 0.58,
        wBottomFront: 0.34,
        wBottomBack: 0.38,
        yTopFront: 0.58,
        yTopBack: 0.74,
        wTopFront: 0.24,
        wTopBack: 0.28,
        xOffset: s * 0.72,
      },
      mats.primary,
    );
  }
  cockpitBatcher.tapered(
    {
      zFront: -2.14,
      zBack: -0.96,
      yBottomFront: 0.52,
      yBottomBack: 0.68,
      wBottomFront: 0.24,
      wBottomBack: 0.3,
      yTopFront: 0.54,
      yTopBack: 0.7,
      wTopFront: 0.24,
      wTopBack: 0.3,
    },
    mats.secondary,
  );
  if (hero === 'muscle') {
    cockpitBatcher.box(0.46, 0.24, 0.58, 0, 0.8, -1.38, mats.chrome);
    cockpitBatcher.box(0.42, 0.11, 0.08, 0, 0.88, -1.68, mats.accent);
  } else if (hero === 'rally') {
    cockpitBatcher.box(1.06, 0.14, 0.22, 0, 0.64, -2.06, mats.dark);
  }
}

export function buildCockpitInterior(
  hero: HeroArchetype,
  cockpitGroup: THREE.Group,
  steeringWheel: THREE.Group,
  mats: CarMaterials,
): {
  cockpitShiftLedMats: THREE.MeshBasicMaterial[];
  dashCanvas: HTMLCanvasElement;
  dashCtx: CanvasRenderingContext2D | undefined;
  dashTexture: THREE.CanvasTexture;
} {
  const isOpenWheel = hero === 'formula' || hero === 'classicgp';
  const isOpenTop = isOpenWheel || hero === 'canam';
  const isFormulaWheel = hero === 'formula' || hero === 'prototype' || hero === 'hyperev';
  const cockpitBatcher = new CarMeshBatcher();

  cockpitBatcher.tapered(
    {
      zFront: -1.12,
      zBack: -0.46,
      yBottomFront: 0.4,
      yBottomBack: 0.42,
      wBottomFront: 1.54,
      wBottomBack: 1.44,
      yTopFront: 0.68,
      yTopBack: 0.72,
      wTopFront: 1.44,
      wTopBack: 1.38,
    },
    mats.dark,
  );

  sculptCockpitHood(cockpitBatcher, hero, isOpenWheel, mats);

  if (!isOpenTop) {
    cockpitBatcher.box(0.065, 0.7, 0.075, -0.72, 1.08, -0.72, mats.dark, -0.32, 0, -0.14);
    cockpitBatcher.box(0.065, 0.7, 0.075, 0.72, 1.08, -0.72, mats.dark, -0.32, 0, 0.14);
    cockpitBatcher.box(1.44, 0.08, 0.12, 0, 1.38, -0.58, mats.dark);
    cockpitBatcher.box(0.18, 0.09, 0.1, -0.82, 0.82, -0.84, mats.primary);
    cockpitBatcher.box(0.18, 0.09, 0.1, 0.82, 0.82, -0.84, mats.primary);
  } else {
    cockpitBatcher.box(0.22, 0.11, 0.11, -0.68, 0.8, -0.82, mats.accent);
    cockpitBatcher.box(0.22, 0.11, 0.11, 0.68, 0.8, -0.82, mats.accent);
  }
  cockpitBatcher.flush(cockpitGroup);

  const dashCanvas = document.createElement('canvas');
  dashCanvas.width = 256;
  dashCanvas.height = 96;
  const dashCtx = dashCanvas.getContext('2d') ?? undefined;
  const dashTexture = new THREE.CanvasTexture(dashCanvas);
  const dashPlane = new THREE.Mesh(
    new THREE.PlaneGeometry(0.46, 0.17),
    new THREE.MeshBasicMaterial({ map: dashTexture }),
  );
  dashPlane.position.set(0, 0.82, -0.76);
  dashPlane.rotation.x = -0.18;
  cockpitGroup.add(dashPlane);

  steeringWheel.position.set(0, 0.72, -0.48);
  steeringWheel.rotation.x = -0.22;

  const wheelBatcher = new CarMeshBatcher();
  if (isFormulaWheel) {
    wheelBatcher.box(0.3, 0.045, 0.032, 0, 0.115, 0, mats.dark);
    wheelBatcher.box(0.26, 0.042, 0.032, 0, -0.105, 0, mats.dark);
    wheelBatcher.box(0.048, 0.24, 0.036, -0.145, 0.005, 0, mats.dark);
    wheelBatcher.box(0.048, 0.24, 0.036, 0.145, 0.005, 0, mats.dark);
    wheelBatcher.box(0.22, 0.11, 0.028, 0, 0.0, 0, mats.titanium);
  } else {
    const wheelRimGeo = new THREE.TorusGeometry(0.16, 0.022, 6, 14);
    wheelBatcher.addGeometry(wheelRimGeo, mats.dark);
    wheelBatcher.box(0.28, 0.038, 0.026, 0, 0, 0, mats.chrome);
    wheelBatcher.box(0.044, 0.14, 0.026, 0, -0.07, 0, mats.chrome);
  }
  wheelBatcher.cylinder(0.045, 0.048, 0.04, 6, 0, 0, 0.005, mats.dark, Math.PI / 2, 0, 0, false);
  wheelBatcher.box(0.032, 0.044, 0.044, 0, isFormulaWheel ? 0.12 : 0.16, 0, mats.accent);
  wheelBatcher.flush(steeringWheel);

  const cockpitShiftLedMats: THREE.MeshBasicMaterial[] = [];
  const ledY = isFormulaWheel ? 0.142 : 0.172;
  for (let i = 0; i < 5; i++) {
    const ledMat = new THREE.MeshBasicMaterial({ color: '#182234' });
    const led = new THREE.Mesh(new THREE.BoxGeometry(0.022, 0.014, 0.026), ledMat);
    led.position.set((i - 2) * 0.03, ledY, 0.012);
    steeringWheel.add(led);
    cockpitShiftLedMats.push(ledMat);
  }

  cockpitGroup.add(steeringWheel);
  return { cockpitShiftLedMats, dashCanvas, dashCtx, dashTexture };
}

function drawNameplateBadge(
  ctx: CanvasRenderingContext2D | null,
  width: number,
  height: number,
  cleanTag: string,
  borderColor: string,
  ghostStyle: boolean,
  avatarImg?: HTMLImageElement,
): void {
  if (!ctx) return;
  ctx.clearRect(0, 0, width, height);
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
}

export function attachNameplateSprite(
  exteriorGroup: THREE.Group,
  nameplateLabel: string,
  nameplateAvatarUrl: string | undefined,
  ghostStyle: boolean,
): void {
  const cleanTag = nameplateLabel.startsWith('@') ? nameplateLabel : `@${nameplateLabel}`;
  const c = document.createElement('canvas');
  c.width = 360;
  c.height = 76;
  const ctx = c.getContext('2d');
  const borderColor = ghostStyle ? '#7dd3fc' : '#00f5ff';

  drawNameplateBadge(ctx, c.width, c.height, cleanTag, borderColor, ghostStyle);
  const tex = new THREE.CanvasTexture(c);
  const mat = new THREE.SpriteMaterial({ map: tex, transparent: true, depthTest: false });
  const sprite = new THREE.Sprite(mat);
  sprite.position.set(0, 2.18, 0);
  sprite.scale.set(3.15, 0.66, 1);
  exteriorGroup.add(sprite);

  if (!nameplateAvatarUrl) return;
  try {
    const u = new URL(nameplateAvatarUrl);
    if (u.protocol === 'https:' && u.hostname === 'cdn.bsky.app') {
      const img = new Image();
      img.crossOrigin = 'anonymous';
      img.addEventListener(
        'load',
        () => {
          drawNameplateBadge(ctx, c.width, c.height, cleanTag, borderColor, ghostStyle, img);
          tex.needsUpdate = true;
        },
        { once: true },
      );
      img.src = u.href;
    }
  } catch {
    // Ignore invalid avatar URL
  }
}
