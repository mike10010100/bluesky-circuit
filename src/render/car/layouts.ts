import type { ChassisArchetype } from '../../sim/types';
import type { ArchetypeLayout, HeroArchetype } from './types';

export const DEFAULT_ARCHETYPE_NUMBER: Record<HeroArchetype, number> = {
  formula: 1,
  prototype: 2,
  supercar: 7,
  tuner: 86,
  muscle: 69,
  stockcar: 41,
  rally: 4,
  raidtruck: 44,
  hyperev: 0,
  canam: 5,
  kei: 12,
  classicgp: 6,
};

export function resolveHeroArchetype(archetype: ChassisArchetype): HeroArchetype {
  switch (archetype) {
    case 'formula':
    case 'trackday':
      return 'formula';
    case 'prototype':
    case 'longtail':
      return 'prototype';
    case 'supercar':
    case 'gt1':
    case 'interceptor':
      return 'supercar';
    case 'tuner':
    case 'touring':
      return 'tuner';
    case 'muscle':
      return 'muscle';
    case 'stockcar':
      return 'stockcar';
    case 'rally':
      return 'rally';
    case 'raidtruck':
      return 'raidtruck';
    case 'hyperev':
    case 'cyberwedge':
      return 'hyperev';
    case 'canam':
    case 'barchetta':
    case 'roadster':
      return 'canam';
    case 'kei':
      return 'kei';
    case 'classicgp':
      return 'classicgp';
    default:
      return 'supercar';
  }
}

const ARCHETYPE_LAYOUTS: Record<HeroArchetype, ArchetypeLayout> = {
  formula: {
    wheels: [
      { x: -1.0, y: 0.34, z: -1.42, r: 0.34, w: 0.34, front: true },
      { x: 1.0, y: 0.34, z: -1.42, r: 0.34, w: 0.34, front: true },
      { x: -1.04, y: 0.38, z: 1.38, r: 0.38, w: 0.46, front: false },
      { x: 1.04, y: 0.38, z: 1.38, r: 0.38, w: 0.46, front: false },
    ],
    rimStyle: 'centerlock5',
    knobbyTires: false,
    showCalipers: true,
    plateStyle: 'roundel',
    shadowW: 2.6,
    shadowL: 5.1,
    exhausts: [
      { x: -0.22, y: 0.36, z: 2.02, scale: 0.92 },
      { x: 0.22, y: 0.36, z: 2.02, scale: 0.92 },
    ],
    headlightBeams: [],
    flameOuterHex: '#ff9618',
    flameCoreHex: '#fff9d0',
  },
  prototype: {
    wheels: [
      { x: -0.96, y: 0.34, z: -1.44, r: 0.34, w: 0.33, front: true },
      { x: 0.96, y: 0.34, z: -1.44, r: 0.34, w: 0.33, front: true },
      { x: -0.98, y: 0.37, z: 1.38, r: 0.37, w: 0.42, front: false },
      { x: 0.98, y: 0.37, z: 1.38, r: 0.37, w: 0.42, front: false },
    ],
    rimStyle: 'centerlock5',
    knobbyTires: false,
    showCalipers: true,
    plateStyle: 'roundel',
    shadowW: 2.68,
    shadowL: 5.55,
    exhausts: [
      { x: -0.2, y: 0.34, z: 2.4, scale: 0.95 },
      { x: 0.2, y: 0.34, z: 2.4, scale: 0.95 },
    ],
    headlightBeams: [
      { x: -0.74, y: 0.56, z: -2.26 },
      { x: 0.74, y: 0.56, z: -2.26 },
    ],
    flameOuterHex: '#ff9014',
    flameCoreHex: '#fff8cc',
  },
  supercar: {
    wheels: [
      { x: -0.94, y: 0.34, z: -1.34, r: 0.34, w: 0.31, front: true },
      { x: 0.94, y: 0.34, z: -1.34, r: 0.34, w: 0.31, front: true },
      { x: -0.97, y: 0.37, z: 1.3, r: 0.37, w: 0.38, front: false },
      { x: 0.97, y: 0.37, z: 1.3, r: 0.37, w: 0.38, front: false },
    ],
    rimStyle: 'star5',
    knobbyTires: false,
    showCalipers: true,
    plateStyle: 'roundel',
    shadowW: 2.65,
    shadowL: 5.15,
    exhausts: [
      { x: -0.26, y: 0.3, z: 2.24, scale: 0.95 },
      { x: 0.26, y: 0.3, z: 2.24, scale: 0.95 },
    ],
    headlightBeams: [
      { x: -0.64, y: 0.54, z: -2.18 },
      { x: 0.64, y: 0.54, z: -2.18 },
    ],
    flameOuterHex: '#ff8e18',
    flameCoreHex: '#fff8d4',
  },
  tuner: {
    wheels: [
      { x: -0.94, y: 0.34, z: -1.32, r: 0.34, w: 0.31, front: true },
      { x: 0.94, y: 0.34, z: -1.32, r: 0.34, w: 0.31, front: true },
      { x: -0.96, y: 0.35, z: 1.28, r: 0.35, w: 0.37, front: false },
      { x: 0.96, y: 0.35, z: 1.28, r: 0.35, w: 0.37, front: false },
    ],
    rimStyle: 'star5',
    knobbyTires: false,
    showCalipers: true,
    plateStyle: 'plate',
    shadowW: 2.66,
    shadowL: 5.05,
    exhausts: [
      { x: -0.54, y: 0.3, z: 2.22, scale: 1.05 },
      { x: 0.54, y: 0.3, z: 2.22, scale: 1.05 },
    ],
    headlightBeams: [
      { x: -0.66, y: 0.6, z: -2.14 },
      { x: 0.66, y: 0.6, z: -2.14 },
    ],
    flameOuterHex: '#38bdf8',
    flameCoreHex: '#f8feff',
  },
  muscle: {
    wheels: [
      { x: -0.94, y: 0.35, z: -1.36, r: 0.35, w: 0.3, front: true },
      { x: 0.94, y: 0.35, z: -1.36, r: 0.35, w: 0.3, front: true },
      { x: -0.97, y: 0.39, z: 1.28, r: 0.39, w: 0.4, front: false },
      { x: 0.97, y: 0.39, z: 1.28, r: 0.39, w: 0.4, front: false },
    ],
    rimStyle: 'star5',
    knobbyTires: false,
    showCalipers: true,
    plateStyle: 'roundel',
    shadowW: 2.68,
    shadowL: 5.3,
    exhausts: [
      { x: -0.52, y: 0.28, z: 2.3, scale: 1.08 },
      { x: 0.52, y: 0.28, z: 2.3, scale: 1.08 },
    ],
    headlightBeams: [
      { x: -0.6, y: 0.6, z: -2.26 },
      { x: 0.6, y: 0.6, z: -2.26 },
    ],
    flameOuterHex: '#ff7b14',
    flameCoreHex: '#fff5b8',
  },
  stockcar: {
    wheels: [
      { x: -0.94, y: 0.36, z: -1.34, r: 0.36, w: 0.34, front: true },
      { x: 0.94, y: 0.36, z: -1.34, r: 0.36, w: 0.34, front: true },
      { x: -0.96, y: 0.36, z: 1.3, r: 0.36, w: 0.36, front: false },
      { x: 0.96, y: 0.36, z: 1.3, r: 0.36, w: 0.36, front: false },
    ],
    rimStyle: 'star5',
    knobbyTires: false,
    showCalipers: false,
    plateStyle: 'plate',
    shadowW: 2.64,
    shadowL: 5.2,
    exhausts: [
      { x: -0.48, y: 0.27, z: 2.26, scale: 0.95 },
      { x: 0.48, y: 0.27, z: 2.26, scale: 0.95 },
    ],
    headlightBeams: [
      { x: -0.62, y: 0.54, z: -2.22 },
      { x: 0.62, y: 0.54, z: -2.22 },
    ],
    flameOuterHex: '#ff991a',
    flameCoreHex: '#fff9cc',
  },
  rally: {
    wheels: [
      { x: -0.94, y: 0.36, z: -1.22, r: 0.36, w: 0.32, front: true },
      { x: 0.94, y: 0.36, z: -1.22, r: 0.36, w: 0.32, front: true },
      { x: -0.96, y: 0.36, z: 1.18, r: 0.36, w: 0.34, front: false },
      { x: 0.96, y: 0.36, z: 1.18, r: 0.36, w: 0.34, front: false },
    ],
    rimStyle: 'star5',
    knobbyTires: false,
    showCalipers: true,
    plateStyle: 'plate',
    shadowW: 2.66,
    shadowL: 4.7,
    exhausts: [
      { x: -0.44, y: 0.29, z: 2.02, scale: 0.96 },
      { x: 0.44, y: 0.29, z: 2.02, scale: 0.96 },
    ],
    headlightBeams: [
      { x: -0.46, y: 0.72, z: -2.14 },
      { x: 0.46, y: 0.72, z: -2.14 },
    ],
    flameOuterHex: '#ff8a18',
    flameCoreHex: '#fff7cc',
  },
  raidtruck: {
    wheels: [
      { x: -1.04, y: 0.5, z: -1.36, r: 0.5, w: 0.42, front: true },
      { x: 1.04, y: 0.5, z: -1.36, r: 0.5, w: 0.42, front: true },
      { x: -1.06, y: 0.51, z: 1.32, r: 0.51, w: 0.44, front: false },
      { x: 1.06, y: 0.51, z: 1.32, r: 0.51, w: 0.44, front: false },
    ],
    rimStyle: 'offroad6',
    knobbyTires: true,
    showCalipers: false,
    plateStyle: 'plate',
    shadowW: 2.9,
    shadowL: 5.3,
    exhausts: [
      { x: -0.48, y: 0.54, z: 2.22, scale: 1.08 },
      { x: 0.48, y: 0.54, z: 2.22, scale: 1.08 },
    ],
    headlightBeams: [
      { x: -0.68, y: 0.96, z: -2.18 },
      { x: 0.68, y: 0.96, z: -2.18 },
    ],
    flameOuterHex: '#ff8214',
    flameCoreHex: '#fff4bc',
  },
  hyperev: {
    wheels: [
      { x: -0.96, y: 0.35, z: -1.36, r: 0.35, w: 0.34, front: true },
      { x: 0.96, y: 0.35, z: -1.36, r: 0.35, w: 0.34, front: true },
      { x: -0.99, y: 0.38, z: 1.32, r: 0.38, w: 0.4, front: false },
      { x: 0.99, y: 0.38, z: 1.32, r: 0.38, w: 0.4, front: false },
    ],
    rimStyle: 'centerlock5',
    knobbyTires: false,
    showCalipers: true,
    plateStyle: 'plate',
    shadowW: 2.72,
    shadowL: 5.25,
    exhausts: [
      { x: -0.34, y: 0.36, z: 2.28, scale: 1.05 },
      { x: 0.34, y: 0.36, z: 2.28, scale: 1.05 },
    ],
    headlightBeams: [
      { x: -0.64, y: 0.5, z: -2.22 },
      { x: 0.64, y: 0.5, z: -2.22 },
    ],
    flameOuterHex: '#00f5ff',
    flameCoreHex: '#ffffff',
  },
  canam: {
    wheels: [
      { x: -0.98, y: 0.34, z: -1.34, r: 0.34, w: 0.35, front: true },
      { x: 0.98, y: 0.34, z: -1.34, r: 0.34, w: 0.35, front: true },
      { x: -1.04, y: 0.4, z: 1.28, r: 0.4, w: 0.48, front: false },
      { x: 1.04, y: 0.4, z: 1.28, r: 0.4, w: 0.48, front: false },
    ],
    rimStyle: 'star5',
    knobbyTires: false,
    showCalipers: true,
    plateStyle: 'roundel',
    shadowW: 2.82,
    shadowL: 5.15,
    exhausts: [
      { x: -0.34, y: 0.36, z: 2.2, scale: 1.05 },
      { x: 0.34, y: 0.36, z: 2.2, scale: 1.05 },
    ],
    headlightBeams: [
      { x: -0.68, y: 0.46, z: -2.14 },
      { x: 0.68, y: 0.46, z: -2.14 },
    ],
    flameOuterHex: '#ff8a14',
    flameCoreHex: '#fff8cc',
  },
  kei: {
    wheels: [
      { x: -0.78, y: 0.3, z: -1.04, r: 0.3, w: 0.25, front: true },
      { x: 0.78, y: 0.3, z: -1.04, r: 0.3, w: 0.25, front: true },
      { x: -0.8, y: 0.31, z: 1.02, r: 0.31, w: 0.28, front: false },
      { x: 0.8, y: 0.31, z: 1.02, r: 0.31, w: 0.28, front: false },
    ],
    rimStyle: 'star5',
    knobbyTires: false,
    showCalipers: true,
    plateStyle: 'roundel',
    shadowW: 2.18,
    shadowL: 3.95,
    exhausts: [{ x: 0.0, y: 0.28, z: 1.66, scale: 1.1 }],
    headlightBeams: [
      { x: -0.5, y: 0.58, z: -1.58 },
      { x: 0.5, y: 0.58, z: -1.58 },
    ],
    flameOuterHex: '#ffaa18',
    flameCoreHex: '#fff9d6',
  },
  classicgp: {
    wheels: [
      { x: -0.9, y: 0.39, z: -1.38, r: 0.39, w: 0.21, front: true },
      { x: 0.9, y: 0.39, z: -1.38, r: 0.39, w: 0.21, front: true },
      { x: -0.94, y: 0.42, z: 1.3, r: 0.42, w: 0.26, front: false },
      { x: 0.94, y: 0.42, z: 1.3, r: 0.42, w: 0.26, front: false },
    ],
    rimStyle: 'classic8',
    knobbyTires: false,
    showCalipers: false,
    plateStyle: 'roundel',
    shadowW: 2.35,
    shadowL: 5.05,
    exhausts: [
      { x: -0.44, y: 0.46, z: 2.12, scale: 0.85 },
      { x: 0.44, y: 0.46, z: 2.12, scale: 0.85 },
    ],
    headlightBeams: [],
    flameOuterHex: '#ff9620',
    flameCoreHex: '#fff7cc',
  },
};

export function getArchetypeLayout(hero: HeroArchetype): ArchetypeLayout {
  return ARCHETYPE_LAYOUTS[hero] ?? ARCHETYPE_LAYOUTS.supercar;
}
