import * as THREE from 'three';
import type { ChassisArchetype } from '../../sim/types';
import { CarMeshBatcher } from './geometry';
import { getArchetypeLayout, resolveHeroArchetype } from './layouts';
import type { GhostVisualRig, HeroArchetype } from './types';

const tempMat4 = new THREE.Matrix4();
const tempRight = new THREE.Vector3();
const tempUp = new THREE.Vector3();
const tempBack = new THREE.Vector3();

export interface PoseBasisInput {
  pos: { x: number; y: number; z: number };
  forward: { x: number; y: number; z: number };
  right: { x: number; y: number; z: number };
  up: { x: number; y: number; z: number };
}

/**
 * Apply world position and right-handed basis orientation (+X right, +Y up, +Z = -forward)
 * to any car or ghost rig root group with zero per-frame allocations.
 */
export function applyCarPoseTransform(root: THREE.Group, pose: PoseBasisInput): void {
  root.position.set(pose.pos.x, pose.pos.y, pose.pos.z);
  tempRight.set(pose.right.x, pose.right.y, pose.right.z);
  tempUp.set(pose.up.x, pose.up.y, pose.up.z);
  tempBack.set(-pose.forward.x, -pose.forward.y, -pose.forward.z);
  tempMat4.makeBasis(tempRight, tempUp, tempBack);
  root.quaternion.setFromRotationMatrix(tempMat4);
}

function addGhostFormula(batch: CarMeshBatcher, mat: THREE.Material): void {
  batch.tapered(
    {
      zFront: -2.26,
      zBack: -0.52,
      yBottomFront: 0.21,
      yBottomBack: 0.2,
      wBottomFront: 0.2,
      wBottomBack: 0.68,
      yTopFront: 0.33,
      yTopBack: 0.66,
      wTopFront: 0.14,
      wTopBack: 0.54,
    },
    mat,
  );
  batch.tapered(
    {
      zFront: -0.52,
      zBack: 1.88,
      yBottomFront: 0.2,
      yBottomBack: 0.24,
      wBottomFront: 1.56,
      wBottomBack: 0.68,
      yTopFront: 0.66,
      yTopBack: 0.58,
      wTopFront: 1.24,
      wTopBack: 0.42,
    },
    mat,
  );
  batch.box(1.96, 0.08, 0.44, 0, 0.22, -2.06, mat);
  batch.box(1.74, 0.08, 0.42, 0, 1.06, 1.88, mat, 0.18);
}

function addGhostClassicGp(batch: CarMeshBatcher, mat: THREE.Material): void {
  batch.loft(
    [
      { z: -2.32, yCenter: 0.45, rx: 0.22, ry: 0.18 },
      { z: -1.3, yCenter: 0.49, rx: 0.42, ry: 0.27 },
      { z: 0.15, yCenter: 0.54, rx: 0.47, ry: 0.31 },
      { z: 1.48, yCenter: 0.54, rx: 0.38, ry: 0.27 },
      { z: 2.18, yCenter: 0.52, rx: 0.22, ry: 0.19 },
    ],
    8,
    mat,
  );
}

function addGhostRaidtruck(batch: CarMeshBatcher, mat: THREE.Material): void {
  batch.tapered(
    {
      zFront: -2.14,
      zBack: 2.16,
      yBottomFront: 0.68,
      yBottomBack: 0.72,
      wBottomFront: 1.92,
      wBottomBack: 1.98,
      yTopFront: 1.12,
      yTopBack: 1.24,
      wTopFront: 1.74,
      wTopBack: 1.82,
    },
    mat,
  );
  batch.tapered(
    {
      zFront: -0.96,
      zBack: 0.56,
      yBottomFront: 1.22,
      yBottomBack: 1.24,
      wBottomFront: 1.66,
      wBottomBack: 1.68,
      yTopFront: 1.78,
      yTopBack: 1.78,
      wTopFront: 1.44,
      wTopBack: 1.46,
      zTopFront: -0.44,
      zTopBack: 0.46,
    },
    mat,
  );
}

function addGhostKei(batch: CarMeshBatcher, mat: THREE.Material): void {
  batch.profile(
    [
      [-1.62, 0.24],
      [1.6, 0.25],
      [1.6, 0.78],
      [-0.64, 0.78],
      [-1.38, 0.64],
      [-1.62, 0.44],
    ],
    1.54,
    mat,
  );
  batch.tapered(
    {
      zFront: -0.68,
      zBack: 1.48,
      yBottomFront: 0.76,
      yBottomBack: 0.78,
      wBottomFront: 1.36,
      wBottomBack: 1.32,
      yTopFront: 1.28,
      yTopBack: 1.28,
      wTopFront: 1.14,
      wTopBack: 1.12,
      zTopFront: -0.16,
      zTopBack: 0.96,
    },
    mat,
  );
  batch.box(1.62, 0.07, 0.34, 0, 1.32, 1.54, mat, 0.14);
}

function addGhostProtoAero(batch: CarMeshBatcher, mat: THREE.Material): void {
  batch.profile(
    [
      [-2.32, 0.22],
      [2.28, 0.26],
      [2.28, 0.78],
      [1.1, 0.8],
      [-0.86, 0.7],
      [-1.96, 0.5],
      [-2.32, 0.34],
    ],
    1.98,
    mat,
  );
  batch.tapered(
    {
      zFront: -0.96,
      zBack: 1.06,
      yBottomFront: 0.62,
      yBottomBack: 0.68,
      wBottomFront: 1.24,
      wBottomBack: 1.14,
      yTopFront: 1.08,
      yTopBack: 1.08,
      wTopFront: 0.92,
      wTopBack: 0.8,
      zTopFront: -0.24,
      zTopBack: 0.4,
    },
    mat,
  );
  batch.box(2.02, 0.08, 0.42, 0, 1.06, 2.12, mat, 0.12);
}

function addGhostCanam(batch: CarMeshBatcher, mat: THREE.Material): void {
  batch.tapered(
    {
      zFront: -2.2,
      zBack: 2.14,
      yBottomFront: 0.22,
      yBottomBack: 0.24,
      wBottomFront: 1.98,
      wBottomBack: 2.08,
      yTopFront: 0.42,
      yTopBack: 0.72,
      wTopFront: 1.84,
      wTopBack: 1.96,
    },
    mat,
  );
  batch.box(2.16, 0.09, 0.54, 0, 1.52, 1.84, mat, 0.15);
}

function addGhostGtCoupe(batch: CarMeshBatcher, mat: THREE.Material, withWing: boolean): void {
  batch.profile(
    [
      [-2.2, 0.24],
      [2.16, 0.26],
      [2.18, 0.8],
      [-0.86, 0.78],
      [-1.84, 0.6],
      [-2.2, 0.4],
    ],
    1.94,
    mat,
  );
  batch.tapered(
    {
      zFront: -0.92,
      zBack: 1.46,
      yBottomFront: 0.78,
      yBottomBack: 0.82,
      wBottomFront: 1.54,
      wBottomBack: 1.48,
      yTopFront: 1.24,
      yTopBack: 1.24,
      wTopFront: 1.22,
      wTopBack: 1.18,
      zTopFront: -0.22,
      zTopBack: 0.56,
    },
    mat,
  );
  if (withWing) {
    batch.box(1.94, 0.07, 0.38, 0, 1.18, 1.92, mat, 0.1);
  }
}

const GHOST_BODY_BUILDERS: Record<
  HeroArchetype,
  (batch: CarMeshBatcher, mat: THREE.Material) => void
> = {
  formula: addGhostFormula,
  classicgp: addGhostClassicGp,
  raidtruck: addGhostRaidtruck,
  kei: addGhostKei,
  prototype: addGhostProtoAero,
  hyperev: addGhostProtoAero,
  canam: addGhostCanam,
  supercar: (b, m) => addGhostGtCoupe(b, m, true),
  tuner: (b, m) => addGhostGtCoupe(b, m, true),
  rally: (b, m) => addGhostGtCoupe(b, m, true),
  stockcar: (b, m) => addGhostGtCoupe(b, m, false),
  muscle: (b, m) => addGhostGtCoupe(b, m, false),
};

function createGhostLabelSprite(
  label: string,
  accentHex: string,
  disposables: Array<{ dispose: () => void }>,
): THREE.Sprite {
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
  const spriteMat = new THREE.SpriteMaterial({
    map: spriteTex,
    transparent: true,
    depthTest: false,
  });
  const labelSprite = new THREE.Sprite(spriteMat);
  labelSprite.position.set(0, 2.35, 0);
  labelSprite.scale.set(3.4, 0.85, 1);
  disposables.push(spriteTex, spriteMat);
  return labelSprite;
}

/**
 * Build a translucent sculpted holographic ghost car rig matching the real archetype
 * silhouette, complete with wireframe edge overlay and floating nameplate sprite.
 */
export function buildGhostCarRig(
  archetype: ChassisArchetype,
  label: string,
  accentHex = '#00f5ff',
): GhostVisualRig {
  const hero = resolveHeroArchetype(archetype);
  const layout = getArchetypeLayout(hero);

  const root = new THREE.Group();
  const disposables: Array<{ dispose: () => void }> = [];

  const bodyMat = new THREE.MeshBasicMaterial({
    color: accentHex,
    transparent: true,
    opacity: 0.3,
    depthWrite: false,
  });
  const wireMat = new THREE.MeshBasicMaterial({
    color: '#ffffff',
    transparent: true,
    opacity: 0.48,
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

  const holoBatch = new CarMeshBatcher();
  GHOST_BODY_BUILDERS[hero](holoBatch, bodyMat);

  const holoGroup = new THREE.Group();
  holoBatch.flush(holoGroup);
  for (const child of holoGroup.children) {
    if (child instanceof THREE.Mesh) {
      disposables.push(child.geometry);
      root.add(new THREE.Mesh(child.geometry, bodyMat));
      root.add(new THREE.Mesh(child.geometry, wireMat));
    }
  }

  const frontWheels: THREE.Group[] = [];
  for (const wc of layout.wheels) {
    const wheelGeo = new THREE.CylinderGeometry(wc.r, wc.r, wc.w, 10);
    wheelGeo.rotateZ(Math.PI / 2);
    disposables.push(wheelGeo);
    const pivot = new THREE.Group();
    pivot.position.set(wc.x, wc.y, wc.z);
    pivot.add(new THREE.Mesh(wheelGeo, wheelMat));
    root.add(pivot);
    if (wc.front) frontWheels.push(pivot);
  }

  const labelSprite = createGhostLabelSprite(label, accentHex, disposables);
  root.add(labelSprite);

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
  pose: PoseBasisInput & { steer: number },
): void {
  applyCarPoseTransform(rig.root, pose);
  for (const fw of rig.frontWheels) {
    fw.rotation.y = pose.steer * 0.42;
  }
}
