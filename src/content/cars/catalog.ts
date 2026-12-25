import type { CarSpec } from '../../sim/types';
import { PROGRESS_CARS } from './chassis';

/**
 * Curated 12-machine quality-over-quantity roster (zero filler palette clones!).
 * Every single car is a unique 3D chassis balanced to compete head-to-head at any Race CC.
 */
export const ALL_CARS: CarSpec[] = [...PROGRESS_CARS];

/**
 * Backwards-compatibility alias map for retired v0.5.0 chassis & team-variant IDs
 * so historical ATProto PDS lap records & saved preferences resolve cleanly without errors.
 */
const LEGACY_CAR_ALIASES: Record<string, string> = {
  'solis-roadster': 'monza-cigar-67',
  'euro-tourer': 'corsa-stratos',
  'midnight-interceptor': 'banzai-rspec',
  'apex-gt1': 'corsa-stratos',
  'cyber-wedge-99': 'volt-hyper-zero',
  'bellagio-barchetta': 'thunder-canam',
  'zephyr-trackday': 'kaze-kei',
  'mistral-longtail': 'sarthe-proto-v12',
};

export function resolveCarSpecById(carId: string): CarSpec | undefined {
  const direct = ALL_CARS.find((c) => c.id === carId);
  if (direct) return direct;
  // Strip legacy `-works` / `-drift` / `-enduro` team variant suffixes
  const baseId = carId.replace(/-(works|drift|enduro)$/, '');
  const mappedId = LEGACY_CAR_ALIASES[baseId] ?? baseId;
  return ALL_CARS.find((c) => c.id === mappedId);
}

/** Backwards-compatible reference to the original 4 Milestone 1 showcase machines */
export const MILESTONE_1_CARS: CarSpec[] = [
  PROGRESS_CARS.find((c) => c.id === 'vectra-f94')!,
  PROGRESS_CARS.find((c) => c.id === 'corsa-stratos')!,
  PROGRESS_CARS.find((c) => c.id === 'banzai-rspec')!,
  PROGRESS_CARS.find((c) => c.id === 'rallye-delta')!,
];
