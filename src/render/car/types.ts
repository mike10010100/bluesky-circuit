import type * as THREE from 'three';

export interface CarVisualRig {
  root: THREE.Group;
  bodyGroup: THREE.Group;
  exteriorGroup: THREE.Group;
  cockpitGroup: THREE.Group;
  shadowMesh: THREE.Mesh;
  steeringWheel: THREE.Group;
  frontWheels: THREE.Group[];
  allWheelMeshes: THREE.Mesh[];
  brakeLightMat: THREE.ShaderMaterial;
  damageMaterials: THREE.ShaderMaterial[];
  damageFlames: THREE.Mesh[];
  boostFlames: THREE.Mesh[];
  headlightBeams?: THREE.Mesh[];
  cockpitShiftLedMats?: THREE.MeshBasicMaterial[];
  dashCanvas?: HTMLCanvasElement;
  dashCtx?: CanvasRenderingContext2D;
  dashTexture?: THREE.CanvasTexture;
  lastDashUpdate: number;
}

export interface InterpolatedCarPose {
  pos: { x: number; y: number; z: number };
  forward: { x: number; y: number; z: number };
  right: { x: number; y: number; z: number };
  up: { x: number; y: number; z: number };
  bodyRoll: number;
  bodyPitch: number;
  wheelSpin: number;
}

export interface GhostVisualRig {
  root: THREE.Group;
  frontWheels: THREE.Group[];
  labelSprite: THREE.Sprite;
  dispose: () => void;
}

export type HeroArchetype =
  | 'formula'
  | 'prototype'
  | 'supercar'
  | 'tuner'
  | 'muscle'
  | 'stockcar'
  | 'rally'
  | 'raidtruck'
  | 'hyperev'
  | 'canam'
  | 'kei'
  | 'classicgp';

export type RimStyle = 'star5' | 'centerlock5' | 'offroad6' | 'classic8';
export type NumberPlateStyle = 'roundel' | 'plate';

interface WheelDef {
  x: number;
  y: number;
  z: number;
  r: number;
  w: number;
  front: boolean;
}

interface ExhaustPos {
  x: number;
  y: number;
  z: number;
  scale?: number;
}

interface HeadlightBeamPos {
  x: number;
  y: number;
  z: number;
}

export interface ArchetypeLayout {
  wheels: WheelDef[];
  rimStyle: RimStyle;
  knobbyTires: boolean;
  showCalipers: boolean;
  plateStyle: NumberPlateStyle;
  shadowW: number;
  shadowL: number;
  exhausts: ExhaustPos[];
  headlightBeams: HeadlightBeamPos[];
  flameOuterHex: string;
  flameCoreHex: string;
}

export interface CarMaterials {
  primary: THREE.ShaderMaterial;
  secondary: THREE.ShaderMaterial;
  accent: THREE.ShaderMaterial;
  dark: THREE.ShaderMaterial;
  glass: THREE.ShaderMaterial;
  chrome: THREE.ShaderMaterial;
  titanium: THREE.ShaderMaterial;
  tire: THREE.ShaderMaterial;
  caliper: THREE.ShaderMaterial;
  headlight: THREE.ShaderMaterial;
  brakeLight: THREE.ShaderMaterial;
  decal: THREE.ShaderMaterial;
  neonPrimary?: THREE.ShaderMaterial;
  neonAccent?: THREE.ShaderMaterial;
}

export interface TaperedBoxSpec {
  zFront: number;
  zBack: number;
  yBottomFront: number;
  yBottomBack: number;
  wBottomFront: number;
  wBottomBack: number;
  yTopFront: number;
  yTopBack: number;
  wTopFront: number;
  wTopBack: number;
  zTopFront?: number;
  zTopBack?: number;
  xOffset?: number;
  xBottomFront?: number;
  xBottomBack?: number;
  xTopFront?: number;
  xTopBack?: number;
}

export interface LoftRing {
  z: number;
  yCenter: number;
  rx: number;
  ry: number;
  flatBottom?: number;
}
