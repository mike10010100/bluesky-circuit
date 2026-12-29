import * as THREE from 'three';
import type { CarState, ChassisArchetype, TrackThemePalette } from '../sim/types';
import { CarMeshBatcher } from './car/geometry';
import { applyCarPoseTransform, buildGhostCarRig, updateGhostVisualRig } from './car/ghost';
import { DEFAULT_ARCHETYPE_NUMBER, getArchetypeLayout, resolveHeroArchetype } from './car/layouts';
import {
  attachNameplateSprite,
  buildBoostFlames,
  buildCockpitInterior,
  buildDamageFlames,
  buildNightHeadlightBeams,
  buildWheelAssemblies,
  createCarMaterials,
} from './car/parts';
import {
  sculptCanam,
  sculptClassicGp,
  sculptFormula,
  sculptHyperev,
  sculptPrototype,
  sculptSupercar,
} from './car/sculptorsAero';
import {
  sculptKei,
  sculptMuscle,
  sculptRaidtruck,
  sculptRally,
  sculptStockcar,
  sculptTuner,
} from './car/sculptorsStreet';
import { getContactShadowTexture } from './car/textures';
import type {
  CarMaterials,
  CarVisualRig,
  GhostVisualRig,
  HeroArchetype,
  InterpolatedCarPose,
} from './car/types';

export type { CarVisualRig, GhostVisualRig, InterpolatedCarPose };
export { buildGhostCarRig, updateGhostVisualRig };

const HERO_SCULPTORS: Record<HeroArchetype, (b: CarMeshBatcher, m: CarMaterials) => void> = {
  formula: sculptFormula,
  prototype: sculptPrototype,
  supercar: sculptSupercar,
  tuner: sculptTuner,
  muscle: sculptMuscle,
  stockcar: sculptStockcar,
  rally: sculptRally,
  raidtruck: sculptRaidtruck,
  hyperev: sculptHyperev,
  canam: sculptCanam,
  kei: sculptKei,
  classicgp: sculptClassicGp,
};

/**
 * Build a hyper-crisp sculpted '94 Sega Arcade low-poly car rig (+X right, +Y up, -Z forward).
 * Features candy-enamel clearcoat paint, metallic 5-spoke/classic/off-road wheels, crisp
 * cached racing number decals, altitude-reactive contact shadow, HDR bloom-ready brake lamps,
 * dual-layer boost flames, night headlight cones, and an upgraded interactive cockpit interior.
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
  raceNumber?: number,
): CarVisualRig {
  const hero = resolveHeroArchetype(archetype);
  const layout = getArchetypeLayout(hero);
  const effectiveNum = raceNumber !== undefined ? raceNumber : DEFAULT_ARCHETYPE_NUMBER[hero];

  const root = new THREE.Group();
  const bodyGroup = new THREE.Group();
  const exteriorGroup = new THREE.Group();
  const cockpitGroup = new THREE.Group();
  cockpitGroup.visible = false;

  root.add(bodyGroup);
  bodyGroup.add(exteriorGroup);
  bodyGroup.add(cockpitGroup);

  // Altitude-reactive grounded soft contact shadow sized per archetype
  const shadowGeo = new THREE.PlaneGeometry(layout.shadowW, layout.shadowL);
  shadowGeo.rotateX(-Math.PI / 2);
  const shadowMat = new THREE.MeshBasicMaterial({
    map: getContactShadowTexture(),
    transparent: true,
    opacity: 1.0,
    depthWrite: false,
    polygonOffset: true,
    polygonOffsetFactor: -1,
  });
  const shadowMesh = new THREE.Mesh(shadowGeo, shadowMat);
  shadowMesh.position.y = 0.04;
  root.add(shadowMesh);

  const mats = createCarMaterials(
    hero,
    primaryHex,
    secondaryHex,
    accentHex,
    theme,
    effectiveNum,
    layout.plateStyle,
  );

  const { frontWheels, allWheelMeshes } = buildWheelAssemblies(layout, exteriorGroup, mats);

  const batcher = new CarMeshBatcher();
  HERO_SCULPTORS[hero](batcher, mats);
  batcher.flush(exteriorGroup);

  // Mounted on bodyGroup (not exteriorGroup) so Garage thumbnail Box3 auto-framing stays laser-accurate
  const boostFlames = buildBoostFlames(layout, bodyGroup);
  const damageFlames = buildDamageFlames(bodyGroup);
  const headlightBeams = buildNightHeadlightBeams(hero, layout, theme, bodyGroup);
  const damageMaterials: THREE.ShaderMaterial[] = [
    mats.primary,
    mats.secondary,
    mats.accent,
    mats.dark,
    mats.glass,
    mats.decal,
    ...(mats.neonPrimary ? [mats.neonPrimary] : []),
    ...(mats.neonAccent ? [mats.neonAccent] : []),
  ];

  const steeringWheel = new THREE.Group();
  const cockpitData = includeCockpit
    ? buildCockpitInterior(hero, cockpitGroup, steeringWheel, mats)
    : undefined;

  if (nameplateLabel) {
    attachNameplateSprite(exteriorGroup, nameplateLabel, nameplateAvatarUrl, ghostStyle);
  }

  return {
    root,
    bodyGroup,
    exteriorGroup,
    cockpitGroup,
    shadowMesh,
    steeringWheel,
    frontWheels,
    allWheelMeshes,
    brakeLightMat: mats.brakeLight,
    damageMaterials,
    damageFlames,
    boostFlames,
    headlightBeams,
    cockpitShiftLedMats: cockpitData?.cockpitShiftLedMats,
    dashCanvas: cockpitData?.dashCanvas,
    dashCtx: cockpitData?.dashCtx,
    dashTexture: cockpitData?.dashTexture,
    lastDashUpdate: 0,
  };
}

function resolveShiftLedHex(index: number, rpmRatio: number, flashRed: boolean): string {
  if (flashRed) return '#ff1e38';
  const threshold = 0.66 + index * 0.065;
  if (rpmRatio < threshold) return '#182234';
  if (index >= 4) return '#ff243c';
  if (index >= 2) return '#ffd000';
  return '#00f59b';
}

function updateShiftLeds(mats: THREE.MeshBasicMaterial[], rpmRatio: number, nowMs: number): void {
  const flashRed = rpmRatio > 0.92 && Math.floor(nowMs / 65) % 2 === 0;
  for (let i = 0; i < mats.length; i++) {
    mats[i].color.set(resolveShiftLedHex(i, rpmRatio, flashRed));
  }
}

function drawTelemetryDash(
  ctx: CanvasRenderingContext2D,
  car: CarState,
  rpmRatio: number,
  speedUnit: 'kmh' | 'mph',
): void {
  ctx.fillStyle = '#070b14';
  ctx.fillRect(0, 0, 256, 96);

  const leds = 14;
  for (let i = 0; i < leds; i++) {
    const lit = i / leds < rpmRatio;
    let fill = '#1a2438';
    if (lit) {
      fill = i >= 11 ? '#ff2a3c' : i >= 8 ? '#ffd000' : '#00f0ff';
    }
    ctx.fillStyle = fill;
    ctx.fillRect(10 + i * 17, 10, 13, 14);
  }

  const speedVal = Math.round(car.speed * (speedUnit === 'mph' ? 2.23694 : 3.6));
  ctx.fillStyle = '#ffffff';
  ctx.font = 'bold 44px monospace';
  ctx.textAlign = 'left';
  ctx.fillText(String(speedVal).padStart(3, '0'), 14, 74);

  ctx.fillStyle = '#7dd3fc';
  ctx.font = 'bold 14px monospace';
  ctx.fillText(speedUnit.toUpperCase(), 102, 74);

  ctx.fillStyle = '#0f2544';
  ctx.fillRect(184, 32, 58, 52);
  ctx.fillStyle = '#ffd43b';
  ctx.font = 'bold 42px monospace';
  ctx.textAlign = 'center';
  ctx.fillText(String(car.gear), 213, 73);
}

function updateCockpitTelemetry(
  rig: CarVisualRig,
  car: CarState,
  speedUnit: 'kmh' | 'mph',
  nowMs: number,
): void {
  rig.steeringWheel.rotation.z = car.steerVisual * 1.15;
  const rpmRatio = Math.min(1, car.rpm / car.spec.maxRpm);

  if (rig.cockpitShiftLedMats) {
    updateShiftLeds(rig.cockpitShiftLedMats, rpmRatio, nowMs);
  }
  if (!rig.dashCtx || !rig.dashTexture || nowMs - rig.lastDashUpdate <= 33) return;
  rig.lastDashUpdate = nowMs;
  drawTelemetryDash(rig.dashCtx, car, rpmRatio, speedUnit);
  rig.dashTexture.needsUpdate = true;
}

function updateBoostFlameMeshes(
  boostFlames: THREE.Mesh[],
  boostTimer: number,
  isCockpitView: boolean,
  nowMs: number,
): void {
  const boosting = boostTimer > 0 && !isCockpitView;
  for (let i = 0; i < boostFlames.length; i++) {
    const f = boostFlames[i];
    f.visible = boosting;
    if (!boosting) continue;
    const boostFade = Math.min(1.0, boostTimer * 3.5);
    const lenPulse = (0.95 + Math.sin(nowMs * 0.075 + i * 1.9) * 0.38) * (0.55 + 0.65 * boostFade);
    const widPulse = 0.88 + Math.cos(nowMs * 0.09 + i) * 0.16;
    f.scale.set(widPulse, widPulse, lenPulse);
    const core = f.children[0];
    if (core) {
      const corePulse = 0.88 + Math.sin(nowMs * 0.13 + i * 2.7) * 0.22;
      core.scale.set(1, 1, corePulse);
    }
  }
}

function updateCarDamageVisuals(
  rig: CarVisualRig,
  car: CarState,
  isCockpitView: boolean,
  nowMs: number,
): void {
  const damage = Math.max(0, Math.min(1, 1 - car.health));
  const hitFlash = car.damageCooldown > 0.1 ? Math.min(1, (car.damageCooldown - 0.1) / 0.25) : 0;
  const repairGlow =
    car.inPitRepair && car.health < 0.999 ? 0.88 : Math.max(0, Math.min(1, car.pitRepairFlash));
  const repairPhase = nowMs * 0.012;

  for (let i = 0; i < rig.damageMaterials.length; i++) {
    const u = rig.damageMaterials[i].uniforms;
    u.uDamage.value = damage;
    u.uDamageHitFlash.value = hitFlash;
    u.uRepairGlow.value = repairGlow;
    u.uRepairPhase.value = repairPhase;
  }

  // Visible battered chassis tilt + engine-sputter rattle at high damage
  if (damage > 0.42) {
    const sev = (damage - 0.42) / 0.58;
    const rattle = Math.sin(nowMs * 0.095 + car.index * 1.7) * 0.014 * sev;
    rig.bodyGroup.rotation.z += 0.036 * sev + rattle;
    rig.bodyGroup.position.y = -0.025 * sev + Math.abs(rattle) * 0.4;
  } else {
    rig.bodyGroup.position.y = 0;
  }

  // Flickering 3D hood engine fire cones below 38% health
  const onFire = car.health < 0.38 && !isCockpitView && !(car.inPitRepair && car.health > 0.34);
  const fireSeverity = onFire ? Math.min(1, (0.38 - car.health) / 0.32) : 0;
  for (let i = 0; i < rig.damageFlames.length; i++) {
    const f = rig.damageFlames[i];
    f.visible = onFire;
    if (!onFire) continue;
    const hPulse = (0.65 + 0.55 * Math.sin(nowMs * 0.055 + i * 2.3)) * (0.45 + 0.75 * fireSeverity);
    const wPulse = 0.72 + 0.28 * Math.cos(nowMs * 0.072 + i * 1.4);
    f.scale.set(wPulse, hPulse, wPulse);
  }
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
  applyCarPoseTransform(rig.root, pose);

  // Suspension body roll & pitch
  rig.bodyGroup.rotation.z = pose.bodyRoll;
  rig.bodyGroup.rotation.x = pose.bodyPitch;

  // Altitude-reactive grounded contact shadow (projects down to road during crest jumps!)
  const alt = Math.max(0, car.yOffset);
  rig.shadowMesh.position.y = Math.max(-4.5, 0.04 - alt);
  const shadowScale = Math.max(0.54, 1.0 - alt * 0.14);
  rig.shadowMesh.scale.set(shadowScale, 1, shadowScale);
  const shadowMat = rig.shadowMesh.material as THREE.MeshBasicMaterial;
  shadowMat.opacity = Math.max(0.2, Math.min(1.0, 1.0 - alt * 0.45));

  rig.exteriorGroup.visible = !isCockpitView;
  rig.cockpitGroup.visible = isCockpitView;

  const steerAngle = car.steerVisual * 0.42;
  for (const fw of rig.frontWheels) {
    fw.rotation.y = steerAngle;
  }
  for (const w of rig.allWheelMeshes) {
    w.rotation.x = -pose.wheelSpin;
  }

  // HDR Kawase bloom-ready dynamic brake light glow (with subtle damaged flicker below 48% health!)
  const damagedFlicker =
    car.health < 0.48 && !car.braking && Math.sin(nowMs * 0.08 + car.index * 2.1) > 0.72;
  if (car.braking) {
    rig.brakeLightMat.uniforms.uEmissive.value.setRGB(2.4, 0.25, 0.15);
  } else if (damagedFlicker) {
    rig.brakeLightMat.uniforms.uEmissive.value.setRGB(1.45, 0.16, 0.08);
  } else {
    rig.brakeLightMat.uniforms.uEmissive.value.setRGB(0.45, 0.04, 0.04);
  }

  updateCarDamageVisuals(rig, car, isCockpitView, nowMs);
  updateBoostFlameMeshes(rig.boostFlames, car.boostTimer, isCockpitView, nowMs);

  if (isCockpitView) {
    updateCockpitTelemetry(rig, car, speedUnit, nowMs);
  }
}
