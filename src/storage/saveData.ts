import type { CarSpec, ParMedal, SaveProgressData, TrackDefinition } from '../sim/types';

const SAVE_KEY = 'bsc_save_v1';

export const CHAMPIONSHIP_POINTS = [10, 6, 4, 3, 2, 1];

interface CupStanding {
  id: string;
  name: string;
  isPlayer: boolean;
  carId: string;
  points: number;
  wins: number;
  lastPosition: number;
}

export interface ChampionshipSession {
  cupId: string;
  cupName: string;
  trackIds: string[];
  currentRound: number; // 0-indexed
  playerCarId: string;
  standings: CupStanding[];
  completed: boolean;
}

export function pointsForPosition(position: number): number {
  if (position < 1 || position > CHAMPIONSHIP_POINTS.length) return 0;
  return CHAMPIONSHIP_POINTS[position - 1];
}

export function medalRank(medal: ParMedal): number {
  return medal === 'gold' ? 3 : medal === 'silver' ? 2 : medal === 'bronze' ? 1 : 0;
}

export function evaluateParMedal(lapMs: number, par: TrackDefinition['parTimesMs']): ParMedal {
  if (lapMs <= par.gold) return 'gold';
  if (lapMs <= par.silver) return 'silver';
  if (lapMs <= par.bronze) return 'bronze';
  return 'none';
}

export function createDefaultSaveData(
  tracks: TrackDefinition[],
  cars: CarSpec[],
): SaveProgressData {
  // Championship starts with Circuit 1 and 4 distinct starter builds (1 per style: Aero, Drift, Rally, Agile)
  // so every player immediately has a competitive tarmac, drift, offroad & hairpin machine!
  const firstTrack = tracks[0]?.id ? [tracks[0].id] : [];
  const progressCars = cars.filter((c) => c.isProgressChassis !== false);
  const preferredStarters = ['corsa-stratos', 'banzai-rspec', 'rallye-delta', 'kaze-kei'];
  const starterCars = preferredStarters.filter((id) => progressCars.some((c) => c.id === id));
  if (starterCars.length === 0) {
    starterCars.push(...progressCars.slice(0, 4).map((c) => c.id));
  }
  if (starterCars.length === 0 && cars[0]) starterCars.push(cars[0].id);

  return {
    version: 1,
    unlockedTrackIds: firstTrack,
    unlockedCarIds: starterCars,
    trackMedals: {},
    cupResults: {},
    totalRacesCompleted: 0,
    totalWins: 0,
  };
}

export function serializeSaveData(data: SaveProgressData): string {
  return JSON.stringify(data);
}

export function deserializeSaveData(
  raw: string | null,
  tracks: TrackDefinition[],
  cars: CarSpec[],
): SaveProgressData {
  const defaults = createDefaultSaveData(tracks, cars);
  if (!raw) return defaults;
  try {
    const parsed = JSON.parse(raw) as Partial<SaveProgressData>;
    const unlockedTrackIds = Array.isArray(parsed.unlockedTrackIds)
      ? Array.from(new Set([...defaults.unlockedTrackIds, ...parsed.unlockedTrackIds]))
      : defaults.unlockedTrackIds;
    const unlockedCarIds = Array.isArray(parsed.unlockedCarIds)
      ? Array.from(new Set([...defaults.unlockedCarIds, ...parsed.unlockedCarIds]))
      : defaults.unlockedCarIds;
    return {
      version: 1,
      unlockedTrackIds,
      unlockedCarIds,
      trackMedals:
        parsed.trackMedals && typeof parsed.trackMedals === 'object'
          ? { ...parsed.trackMedals }
          : {},
      cupResults:
        parsed.cupResults && typeof parsed.cupResults === 'object' ? { ...parsed.cupResults } : {},
      totalRacesCompleted:
        typeof parsed.totalRacesCompleted === 'number' ? parsed.totalRacesCompleted : 0,
      totalWins: typeof parsed.totalWins === 'number' ? parsed.totalWins : 0,
      ...(typeof parsed.dailyStreak === 'number' ? { dailyStreak: parsed.dailyStreak } : {}),
      ...(typeof parsed.bestDailyStreak === 'number'
        ? { bestDailyStreak: parsed.bestDailyStreak }
        : {}),
      ...(typeof parsed.lastDailyDateUtc === 'string'
        ? { lastDailyDateUtc: parsed.lastDailyDateUtc }
        : {}),
    };
  } catch {
    return defaults;
  }
}

export function loadSaveData(tracks: TrackDefinition[], cars: CarSpec[]): SaveProgressData {
  try {
    const raw = typeof localStorage !== 'undefined' ? localStorage.getItem(SAVE_KEY) : null;
    return deserializeSaveData(raw, tracks, cars);
  } catch {
    return createDefaultSaveData(tracks, cars);
  }
}

export function persistSaveData(data: SaveProgressData): void {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(SAVE_KEY, serializeSaveData(data));
    }
  } catch {
    // Ignore storage quota / private-mode issues
  }
}

function parseUtcDayNumber(dateUtc: string): number | null {
  const m = dateUtc.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return null;
  return Math.floor(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) / 86_400_000);
}

/**
 * Pure daily-challenge streak tracker using strict UTC YYYY-MM-DD day arithmetic.
 */
export function recordDailyCompletion(prev: SaveProgressData, dateUtc: string): SaveProgressData {
  const todayNum = parseUtcDayNumber(dateUtc);
  if (todayNum === null) return prev;
  const lastStr = prev.lastDailyDateUtc;
  const lastNum = lastStr ? parseUtcDayNumber(lastStr) : null;
  if (lastNum === todayNum) return prev;

  const curStreak = prev.dailyStreak ?? 0;
  const nextStreak = lastNum !== null && todayNum - lastNum === 1 ? curStreak + 1 : 1;
  const nextBest = Math.max(prev.bestDailyStreak ?? 0, nextStreak);
  return {
    ...prev,
    dailyStreak: nextStreak,
    bestDailyStreak: nextBest,
    lastDailyDateUtc: dateUtc,
  };
}

function unlockNextProgressionTier(
  next: SaveProgressData,
  trackId: string,
  tracks: TrackDefinition[],
  cars: CarSpec[],
): { newlyUnlockedTracks: string[]; newlyUnlockedCars: string[] } {
  const newlyUnlockedTracks: string[] = [];
  const newlyUnlockedCars: string[] = [];
  const idx = tracks.findIndex((t) => t.id === trackId);
  if (idx >= 0 && idx + 1 < tracks.length) {
    const nextTrackId = tracks[idx + 1].id;
    if (!next.unlockedTrackIds.includes(nextTrackId)) {
      next.unlockedTrackIds.push(nextTrackId);
      newlyUnlockedTracks.push(nextTrackId);
    }
  }
  const rank = { D: 0, C: 1, B: 2, A: 3 };
  const carUnlockOrder = cars
    .filter((c) => c.isProgressChassis !== false)
    .sort((a, b) => rank[a.carClass] - rank[b.carClass]);
  const nextLockedCar = carUnlockOrder.find((c) => !next.unlockedCarIds.includes(c.id));
  if (nextLockedCar) {
    next.unlockedCarIds.push(nextLockedCar.id);
    newlyUnlockedCars.push(nextLockedCar.id);
  }
  return { newlyUnlockedTracks, newlyUnlockedCars };
}

/**
 * Pure progression evaluator: awards unlocks & medals when finishing a Championship race or Time Attack lap.
 * - Finishing Top 3 in a Championship round unlocks the next circuit and next locked chassis tier!
 * - Finishing 4th or lower awards race credit & points without unlocking the next tier.
 */
export function applyRaceProgression(
  prev: SaveProgressData,
  params: {
    trackId: string;
    finishPosition: number;
    bestLapMs: number | null;
    tracks: TrackDefinition[];
    cars: CarSpec[];
    isChampionship: boolean;
  },
): {
  next: SaveProgressData;
  newlyUnlockedTracks: string[];
  newlyUnlockedCars: string[];
  earnedMedal: ParMedal;
} {
  const next: SaveProgressData = {
    ...prev,
    unlockedTrackIds: [...prev.unlockedTrackIds],
    unlockedCarIds: [...prev.unlockedCarIds],
    trackMedals: { ...prev.trackMedals },
    cupResults: { ...prev.cupResults },
    totalRacesCompleted: prev.totalRacesCompleted + 1,
    totalWins: prev.totalWins + (params.finishPosition === 1 ? 1 : 0),
  };

  // Evaluate Time Attack / Race best lap against Bronze/Silver/Gold par times
  const trackDef = params.tracks.find((t) => t.id === params.trackId);
  let earnedMedal: ParMedal = 'none';
  if (trackDef && params.bestLapMs !== null) {
    earnedMedal = evaluateParMedal(params.bestLapMs, trackDef.parTimesMs);
    const existing = next.trackMedals[params.trackId] ?? 'none';
    if (medalRank(earnedMedal) > medalRank(existing)) {
      next.trackMedals[params.trackId] = earnedMedal;
    }
  }

  // Unlock next track & next locked chassis when finishing Top 3 in Championship (or earning Silver+ medal)
  const qualifiesForUnlock =
    (params.isChampionship && params.finishPosition <= 3) ||
    (!params.isChampionship && medalRank(earnedMedal) >= medalRank('silver'));

  const unlocked = qualifiesForUnlock
    ? unlockNextProgressionTier(next, params.trackId, params.tracks, params.cars)
    : { newlyUnlockedTracks: [], newlyUnlockedCars: [] };

  return { next, ...unlocked, earnedMedal };
}

export function createChampionshipSession(
  cupId: string,
  cupName: string,
  tracks: TrackDefinition[],
  playerCarId: string,
  playerTag: string,
): ChampionshipSession {
  return {
    cupId,
    cupName,
    trackIds: tracks.map((t) => t.id),
    currentRound: 0,
    playerCarId,
    standings: [
      {
        id: 'player',
        name: playerTag || 'YOU',
        isPlayer: true,
        carId: playerCarId,
        points: 0,
        wins: 0,
        lastPosition: 0,
      },
    ],
    completed: false,
  };
}

function upsertCupFinisher(
  byKey: Map<string, CupStanding>,
  fin: { id: string; name: string; isPlayer: boolean; carId: string; position: number },
): void {
  const key = fin.isPlayer ? 'player' : fin.name;
  const pts = pointsForPosition(fin.position);
  const existing = byKey.get(key);
  if (existing) {
    existing.points += pts;
    if (fin.position === 1) existing.wins += 1;
    existing.lastPosition = fin.position;
    return;
  }
  if (pts > 0 || byKey.size < 10) {
    byKey.set(key, {
      id: fin.id,
      name: fin.name,
      isPlayer: fin.isPlayer,
      carId: fin.carId,
      points: pts,
      wins: fin.position === 1 ? 1 : 0,
      lastPosition: fin.position,
    });
  }
}

export function recordChampionshipRound(
  session: ChampionshipSession,
  finishers: Array<{
    id: string;
    name: string;
    isPlayer: boolean;
    carId: string;
    position: number;
  }>,
): ChampionshipSession {
  const byKey = new Map<string, CupStanding>();
  for (const row of session.standings) {
    byKey.set(row.isPlayer ? 'player' : row.name, { ...row });
  }
  for (const fin of finishers) upsertCupFinisher(byKey, fin);

  const standings = Array.from(byKey.values()).sort(
    (a, b) => b.points - a.points || b.wins - a.wins || a.lastPosition - b.lastPosition,
  );
  const nextRound = session.currentRound + 1;
  return {
    ...session,
    standings,
    currentRound: nextRound,
    completed: nextRound >= session.trackIds.length,
  };
}

export function finalizeChampionshipCup(
  prev: SaveProgressData,
  session: ChampionshipSession,
): { next: SaveProgressData; finalRank: number; cupMedal: ParMedal } {
  const idx = session.standings.findIndex((s) => s.isPlayer);
  const finalRank = idx >= 0 ? idx + 1 : session.standings.length + 1;
  const playerPts = idx >= 0 ? session.standings[idx].points : 0;
  const cupMedal: ParMedal =
    finalRank === 1 ? 'gold' : finalRank === 2 ? 'silver' : finalRank === 3 ? 'bronze' : 'none';

  const existing = prev.cupResults[session.cupId];
  const existingMedal: ParMedal = existing?.medal ?? 'none';
  const next: SaveProgressData = {
    ...prev,
    cupResults: {
      ...prev.cupResults,
      [session.cupId]: {
        cupId: session.cupId,
        bestPoints: Math.max(existing?.bestPoints ?? 0, playerPts),
        bestPosition: existing ? Math.min(existing.bestPosition, finalRank) : finalRank,
        medal: medalRank(cupMedal) >= medalRank(existingMedal) ? cupMedal : existingMedal,
        completedAt: new Date().toISOString(),
      },
    },
  };
  return { next, finalRank, cupMedal };
}
