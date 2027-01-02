import { ALL_CARS, PROGRESS_CARS } from '../content/cars';
import { ALL_TRACKS } from '../content/tracks';
import type { DualSenseStatus } from '../input/dualsenseTriggers';
import { RaceSimulation } from '../sim/raceState';
import { CANONICAL_TIME_ATTACK_CC, sanitizeRaceCc } from '../sim/surface';
import {
  type ArcadeRuleset,
  type CameraMode,
  type CarSpec,
  type GameMode,
  type GameSettings,
  type GhostReplayData,
  type LapRecord,
  type ParMedal,
  type RaceCc,
  type SaveProgressData,
  type TrackDefinition,
} from '../sim/types';
import type { AtprotoLeaderboardProvider, AtprotoSyncStatus } from '../storage/atprotoLeaderboard';
import type { DailyChallengeInfo } from '../storage/drandDaily';
import { decodeGhostCode } from '../storage/ghostCodec';
import {
  applyRaceProgression,
  finalizeChampionshipCup,
  persistSaveData,
  recordChampionshipRound,
  type ChampionshipSession,
} from '../storage/saveData';
import type { ReplayInspectState } from './proofSession';

export interface FinishUnlocksState {
  tracks: string[];
  cars: string[];
  medal: ParMedal;
  cupRank?: number;
  cupMedal?: ParMedal;
}

export interface RaceLaunchSetup {
  track: TrackDefinition;
  car: CarSpec;
  humanSpecs: CarSpec[];
  isSplit: boolean;
  isTA: boolean;
  driverHandle: string;
  sim: RaceSimulation;
}

export function buildRaceLaunchSetup(params: {
  gameMode: GameMode;
  arcadeRuleset?: ArcadeRuleset;
  track: TrackDefinition;
  car: CarSpec;
  splitCarIds: string[];
  splitAiCount: number;
  driverHandle: string;
  settings: GameSettings;
}): RaceLaunchSetup {
  const { gameMode, track, car, splitCarIds, splitAiCount, driverHandle, settings } = params;
  const isSplit = gameMode === 'split-screen';
  const isTA = gameMode === 'time-attack';
  const ruleset: ArcadeRuleset =
    gameMode === 'quick-race' ? (params.arcadeRuleset ?? 'standard') : 'standard';
  const humanCount = isSplit ? (settings.splitLayout === '4p-quad' ? 4 : 2) : 1;

  const humanSpecs = isSplit
    ? Array.from({ length: humanCount }, (_, slot) => {
        const cid = splitCarIds[slot] ?? PROGRESS_CARS[slot % PROGRESS_CARS.length].id;
        return ALL_CARS.find((c) => c.id === cid) ?? PROGRESS_CARS[0];
      })
    : [car];

  const humanNames = isSplit
    ? Array.from({ length: humanCount }, (_, slot) => `P${slot + 1}`)
    : [driverHandle];

  const baseAiCount = isTA
    ? 0
    : isSplit
      ? splitAiCount
      : gameMode === 'championship'
        ? 23
        : settings.aiCount;
  // Elimination Knockout needs at least 7 AI opponents in solo so knockouts are immediately exciting!
  const aiCount = ruleset === 'elimination' ? Math.max(7, baseAiCount) : baseAiCount;
  const activeRaceCc: RaceCc = isTA ? CANONICAL_TIME_ATTACK_CC : sanitizeRaceCc(settings.raceCc);

  const sim = new RaceSimulation({
    track,
    playerSpec: humanSpecs[0],
    humanSpecs,
    humanNames,
    allSpecs: PROGRESS_CARS,
    aiCount,
    difficulty: settings.difficulty,
    raceCc: activeRaceCc,
    laps: settings.lapsOverride > 0 ? settings.lapsOverride : track.laps,
    manualTransmission: settings.manualTransmission,
    playerName: driverHandle,
    timeAttack: isTA,
    ruleset,
    damageEnabled: !isTA && settings.damageEnabled,
  });

  return { track, car, humanSpecs, isSplit, isTA, driverHandle, sim };
}

export function computeRaceFinishProgression(params: {
  sim: RaceSimulation;
  saveData: SaveProgressData;
  gameMode: GameMode;
  championship: ChampionshipSession | null;
}): {
  saveData: SaveProgressData;
  championship: ChampionshipSession | null;
  finishUnlocks: FinishUnlocksState;
} {
  const { sim, gameMode } = params;
  const p = sim.playerCar;
  const prog = applyRaceProgression(params.saveData, {
    trackId: sim.config.track.id,
    finishPosition: p.position,
    bestLapMs: p.bestLapMs,
    tracks: ALL_TRACKS,
    cars: PROGRESS_CARS,
    isChampionship: gameMode === 'championship',
  });
  let nextSave = prog.next;
  let nextChamp = params.championship;
  let cupRank: number | undefined;
  let cupMedal: ParMedal | undefined;

  if (nextChamp) {
    nextChamp = recordChampionshipRound(
      nextChamp,
      sim.getStandings().map((c) => ({
        id: c.id,
        name: c.name,
        isPlayer: c.isPlayer,
        carId: c.spec.id,
        position: c.position,
      })),
    );
    if (nextChamp.completed) {
      const fin = finalizeChampionshipCup(nextSave, nextChamp);
      nextSave = fin.next;
      cupRank = fin.finalRank;
      cupMedal = fin.cupMedal;
    }
  }

  persistSaveData(nextSave);
  return {
    saveData: nextSave,
    championship: nextChamp,
    finishUnlocks: {
      tracks: prog.newlyUnlockedTracks,
      cars: prog.newlyUnlockedCars,
      medal: prog.earnedMedal,
      cupRank,
      cupMedal,
    },
  };
}

export async function resolveGhostForRecord(
  record: LapRecord,
  leaderboard: AtprotoLeaderboardProvider,
): Promise<{ ghost: GhostReplayData; ghostCode: string | null } | null> {
  if (record.ghostCode) {
    const ghost = await decodeGhostCode(record.ghostCode);
    ghost.handle = record.handle || ghost.handle;
    return { ghost, ghostCode: record.ghostCode };
  }
  if (record.uri?.startsWith('at://')) {
    const res = await leaderboard.importAtUriGhost(record.uri);
    return { ghost: res.ghost, ghostCode: res.record.ghostCode ?? null };
  }
  return null;
}

export interface DebugSnapshotContext {
  mode: 'menu' | 'race';
  gameMode: GameMode;
  paused: boolean;
  settings: GameSettings;
  playerCameraModes: CameraMode[];
  sim: RaceSimulation | null;
  selectedCupId: string;
  selectedTrackId: string;
  selectedCarId: string;
  customTrackCount: number;
  forgeOpen: boolean;
  dualsenseStatus: DualSenseStatus;
  atprotoSignedIn: boolean;
  atprotoHandle: string | null;
  syncStatus: AtprotoSyncStatus;
  lastPublishNotice: string | null;
  p2pStats: {
    role: string;
    connectedPeers: number;
    rttMs: number;
    telemetryRxCount: number;
  };
  activeGhostHandle: string | null;
  ghostDeltaMs: number | null;
  latestGhostCode: string | null;
  saveData: SaveProgressData;
  vrSupported: boolean;
  replayInspect: ReplayInspectState | null;
  dailyChallenge: DailyChallengeInfo | null;
}

function buildSimDebugFields(
  sim: RaceSimulation | null,
  gameMode: GameMode,
  settingsRaceCc: RaceCc,
) {
  const defaultCc = gameMode === 'time-attack' ? CANONICAL_TIME_ATTACK_CC : settingsRaceCc;
  if (!sim) {
    return {
      phase: null as string | null,
      speedKmh: 0,
      playerDrifting: false,
      humanCount: 0,
      humanSpeedsKmh: [] as number[],
      lap: 0,
      position: 0,
      s: 0,
      d: 0,
      totalCars: 0,
      raceCc: defaultCc,
      damageEnabled: false,
      playerHealth: 1,
      inPitRepair: false,
      ruleset: 'standard' as ArcadeRuleset,
      startShieldRemainingSec: 0,
      p2pRemoteProgress: [] as number[],
    };
  }
  const p = sim.playerCar;
  return {
    phase: sim.phase as string | null,
    speedKmh: Math.round(p.speed * 3.6),
    playerDrifting: p.isDrifting,
    humanCount: sim.humanCars.length,
    humanSpeedsKmh: sim.humanCars.map((c) => Math.round(c.speed * 3.6)),
    lap: p.lap,
    position: p.position,
    s: Math.round(p.s),
    d: Number(p.d.toFixed(2)),
    totalCars: sim.cars.length,
    raceCc: sim.raceCc,
    damageEnabled: Boolean(sim.config.damageEnabled && !sim.config.timeAttack),
    playerHealth: Number(p.health.toFixed(3)),
    inPitRepair: p.inPitRepair,
    ruleset: sim.arcadeMode.ruleset,
    startShieldRemainingSec: Number(sim.startGhostShieldRemainingSec.toFixed(2)),
    p2pRemoteProgress: sim.cars
      .filter((c) => c.isRemoteHuman)
      .map((c) => Number(c.totalProgress.toFixed(1))),
  };
}

export type AppDebugSnapshot = ReturnType<typeof buildAppDebugSnapshot>;

export function buildAppDebugSnapshot(ctx: DebugSnapshotContext) {
  const simFields = buildSimDebugFields(ctx.sim, ctx.gameMode, ctx.settings.raceCc);
  return {
    mode: ctx.mode,
    gameMode: ctx.gameMode,
    paused: ctx.paused,
    retroFilter: ctx.settings.retroFilter,
    cameraMode: ctx.playerCameraModes[0] ?? ctx.settings.cameraMode,
    playerCameraModes: [...ctx.playerCameraModes],
    ...simFields,
    cupId: ctx.selectedCupId,
    trackId: ctx.selectedTrackId,
    carId: ctx.selectedCarId,
    trackCount: ALL_TRACKS.length,
    customTrackCount: ctx.customTrackCount,
    forgeOpen: ctx.forgeOpen,
    carCount: ALL_CARS.length,
    progressCarCount: PROGRESS_CARS.length,
    hapticsEnabled: ctx.settings.hapticsEnabled,
    dualsenseConnected: ctx.dualsenseStatus.connected,
    dualsenseTransport: ctx.dualsenseStatus.transport,
    atprotoSignedIn: ctx.atprotoSignedIn,
    atprotoHandle: ctx.atprotoHandle,
    jetstreamConnected: ctx.syncStatus.jetstreamConnected,
    syncedRepos: ctx.syncStatus.syncedRepos,
    discoveredRepos: ctx.syncStatus.discoveredRepos,
    hasMoreRepos: ctx.syncStatus.hasMoreRepos,
    lastPublishNotice: ctx.lastPublishNotice,
    p2pRole: ctx.p2pStats.role,
    p2pConnectedPeers: ctx.p2pStats.connectedPeers,
    p2pRttMs: ctx.p2pStats.rttMs,
    p2pTelemetryRxCount: ctx.p2pStats.telemetryRxCount,
    activeGhostHandle: ctx.activeGhostHandle,
    ghostDeltaMs: ctx.ghostDeltaMs,
    latestGhostCode: ctx.latestGhostCode,
    unlockedTracks: [...ctx.saveData.unlockedTrackIds],
    unlockedCars: [...ctx.saveData.unlockedCarIds],
    vrSupported: ctx.vrSupported,
    replayInspectActive: ctx.replayInspect !== null,
    replayInspectTick: ctx.replayInspect?.tickIdx ?? 0,
    dailyRound: ctx.dailyChallenge?.round ?? null,
  };
}
