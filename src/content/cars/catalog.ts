import type { CarSpec } from '../../sim/types';
import { PROGRESS_CARS } from './chassis';

interface VariantPreset {
  suffix: string;
  tag: string;
  primary: string;
  secondary: string;
  accent: string;
  topSpeedMult: number;
  accelMult: number;
  gripMult: number;
  driftMult: number;
  downforceMult: number;
  numberOffset: number;
}

const TEAM_VARIANTS: VariantPreset[] = [
  {
    suffix: 'works',
    tag: 'WORKS EDITION',
    primary: '#ffffff',
    secondary: '#0b4fd6',
    accent: '#ff3131',
    topSpeedMult: 1.012,
    accelMult: 1.015,
    gripMult: 1.01,
    driftMult: 0.98,
    downforceMult: 1.06,
    numberOffset: 10,
  },
  {
    suffix: 'drift',
    tag: 'DRIFT SPEC',
    primary: '#ff006e',
    secondary: '#111827',
    accent: '#00f5ff',
    topSpeedMult: 0.99,
    accelMult: 1.02,
    gripMult: 0.98,
    driftMult: 1.09,
    downforceMult: 0.92,
    numberOffset: 20,
  },
  {
    suffix: 'enduro',
    tag: 'ENDURANCE TEAM',
    primary: '#06d6a0',
    secondary: '#073b4c',
    accent: '#ffd166',
    topSpeedMult: 1.018,
    accelMult: 0.992,
    gripMult: 1.02,
    driftMult: 0.97,
    downforceMult: 1.08,
    numberOffset: 30,
  },
];

function clampRating(v: number): number {
  return Math.max(55, Math.min(100, Math.round(v)));
}

/**
 * Generate the full 75-car Arcade / Time Attack roster:
 * - All 20 flagship Progress chassis (isProgressChassis = true)
 * - 55 curated team livery & spec variants (3 variants for the first 15 chassis + 2 variants for the remaining 5 = 55)
 * Total: 20 + 55 = 75 distinct entries!
 */
const BONUS_VARIANTS: CarSpec[] = [];

PROGRESS_CARS.forEach((base, idx) => {
  const variantCount = idx < 15 ? 3 : 2;
  for (let v = 0; v < variantCount; v++) {
    const preset = TEAM_VARIANTS[v];
    // Rotate vivid team palettes slightly by chassis index so every single one of the 75 entries pops uniquely
    const paletteSwaps: Array<[string, string, string]> = [
      [preset.primary, preset.secondary, preset.accent],
      ['#ffbe0b', '#14142b', '#00a8ff'],
      ['#38b000', '#f8fafc', '#ffea00'],
      ['#ff5400', '#0f172a', '#00f5d4'],
      ['#3a86ff', '#f8fafc', '#ff006e'],
      ['#e63946', '#111827', '#ffd43b'],
    ];
    const [pCol, sCol, aCol] = paletteSwaps[(idx + v * 2) % paletteSwaps.length];

    BONUS_VARIANTS.push({
      ...base,
      id: `${base.id}-${preset.suffix}`,
      name: `${base.name} ${preset.suffix.toUpperCase()}`,
      subtitle: `CLASS ${base.carClass} · ${preset.tag}`,
      isProgressChassis: false,
      baseChassisId: base.id,
      primaryColor: pCol,
      secondaryColor: sCol,
      accentColor: aCol,
      number: ((base.number + preset.numberOffset + idx) % 98) + 1,
      topSpeed: Math.round(base.topSpeed * preset.topSpeedMult * 10) / 10,
      accel: Math.round(base.accel * preset.accelMult * 10) / 10,
      grip: Math.round(base.grip * preset.gripMult * 100) / 100,
      driftFactor: Math.round(base.driftFactor * preset.driftMult * 100) / 100,
      downforce: Math.round(base.downforce * preset.downforceMult * 100) / 100,
      ratings: {
        speed: clampRating(base.ratings.speed * preset.topSpeedMult),
        accel: clampRating(base.ratings.accel * preset.accelMult),
        handling: clampRating(base.ratings.handling * preset.gripMult),
        drift: clampRating(base.ratings.drift * preset.driftMult),
      },
    });
  }
});

/** All 75 curated car & livery entries (20 flagship Progress chassis + 55 team/spec variants) */
export const ALL_CARS: CarSpec[] = [...PROGRESS_CARS, ...BONUS_VARIANTS];

/** Backwards-compatible reference to the original 4 Milestone 1 showcase machines */
export const MILESTONE_1_CARS: CarSpec[] = [
  PROGRESS_CARS.find((c) => c.id === 'vectra-f94')!,
  PROGRESS_CARS.find((c) => c.id === 'corsa-stratos')!,
  PROGRESS_CARS.find((c) => c.id === 'banzai-rspec')!,
  PROGRESS_CARS.find((c) => c.id === 'rallye-delta')!,
];
