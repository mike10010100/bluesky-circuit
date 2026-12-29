import { ALL_CARS, PROGRESS_CARS, resolveCarSpecById } from '../content/cars';
import { ALL_TRACKS } from '../content/tracks';
import type { DualSenseStatus } from '../input/dualsenseTriggers';
import {
  decodeInputProof,
  dequantizeDriverInput,
  encodeInputProof,
  type InputProofData,
} from '../sim/inputProof';
import { RaceSimulation } from '../sim/raceState';
import { ExecutionChainHasher } from '../sim/sha256';
import { CANONICAL_TIME_ATTACK_CC, sanitizeRaceCc } from '../sim/surface';
import {
  FIXED_DT,
  type CameraMode,
  type CarSpec,
  type GameMode,
  type GameSettings,
  type GhostReplayData,
  type GhostTargetKind,
  type LapRecord,
  type ParMedal,
  type RaceCc,
  type SaveProgressData,
  type TrackDefinition,
} from '../sim/types';
import type { AtprotoSessionInfo } from '../storage/atprotoAuth';
import type { AtprotoLeaderboardProvider, AtprotoSyncStatus } from '../storage/atprotoLeaderboard';
import type { DailyChallengeInfo } from '../storage/drandDaily';
import { decodeGhostCode, encodeGhostCode, synthesizeParGhost } from '../storage/ghostCodec';
import {
  startRefereeSession,
  submitRefereeVerification,
  type RefereeSessionChallenge,
} from '../storage/refereeClient';
import {
  applyRaceProgression,
  finalizeChampionshipCup,
  persistSaveData,
  recordChampionshipRound,
  type ChampionshipSession,
} from '../storage/saveData';
import type { ClientErrorTelemetry } from '../storage/telemetry';
import { formatLapTime } from '../ui/format';
import type { ReplayInspectHudState } from '../ui/hud';

export interface ReplayInspectState {
  proof: InputProofData;
  record: LapRecord;
  carName: string;
  hasher: ExecutionChainHasher;
  tickIdx: number;
  speedMult: 1 | 2;
  lastInput: { steer: number; throttle: number; brake: number; drift: boolean };
  finished: boolean;
  accumTicks: number;
}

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

  const aiCount = isTA
    ? 0
    : isSplit
      ? splitAiCount
      : gameMode === 'championship'
        ? 23
        : settings.aiCount;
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
    damageEnabled: !isTA && settings.damageEnabled,
  });

  return { track, car, humanSpecs, isSplit, isTA, driverHandle, sim };
}

export async function resolveTimeAttackAnchor(params: {
  isTA: boolean;
  dailyAnchor?: string;
  refereeUrl: string;
  trackId: string;
  carId: string;
  did?: string;
  manualTransmission: boolean;
}): Promise<{ refereeSession: RefereeSessionChallenge | null; anchor: string }> {
  if (!params.isTA) return { refereeSession: null, anchor: '' };
  if (params.dailyAnchor) {
    return { refereeSession: null, anchor: params.dailyAnchor };
  }
  if (!params.refereeUrl) return { refereeSession: null, anchor: '' };
  const challenge = await startRefereeSession(params.refereeUrl, {
    trackId: params.trackId,
    carId: params.carId,
    did: params.did,
    manualTransmission: params.manualTransmission,
  });
  if (!challenge) return { refereeSession: null, anchor: '' };
  return { refereeSession: challenge, anchor: challenge.anchor };
}

export async function resolveTimeAttackGhost(params: {
  gameMode: GameMode;
  ghostTarget: GhostTargetKind;
  importedGhost: GhostReplayData | null;
  sim: RaceSimulation;
  leaderboard: AtprotoLeaderboardProvider;
}): Promise<GhostReplayData | null> {
  const { gameMode, ghostTarget, importedGhost, sim, leaderboard } = params;
  if (gameMode !== 'time-attack' || ghostTarget === 'none') return null;
  const trackId = sim.config.track.id;

  if (ghostTarget === 'custom' && importedGhost && importedGhost.trackId === trackId) {
    return importedGhost;
  }

  if (ghostTarget === 'pb') {
    const best = await leaderboard.fetchPersonalBest(trackId);
    if (best?.ghostCode) {
      try {
        return await decodeGhostCode(best.ghostCode);
      } catch {
        // Fall through to silver par ghost if stored code invalid
      }
    }
    return synthesizeParGhost(sim.spline, 'silver', sim.playerCar.spec.id);
  }

  if (ghostTarget === 'gold' || ghostTarget === 'silver' || ghostTarget === 'bronze') {
    return synthesizeParGhost(sim.spline, ghostTarget, sim.playerCar.spec.id);
  }

  return null;
}

interface ProofAttestationResult {
  inputProofCode?: string;
  proofHash?: string;
  anchor?: string;
  refereeStamp?: string;
  liveAttested: boolean;
}

async function encodeAndAttestInputProof(
  completedProof: InputProofData | null | undefined,
  isSoloTimeAttack: boolean,
  refSession: RefereeSessionChallenge | null,
): Promise<ProofAttestationResult> {
  if (!completedProof || !isSoloTimeAttack) {
    return { liveAttested: false };
  }
  try {
    const inputProofCode = await encodeInputProof(completedProof);
    let refereeStamp: string | undefined;
    let liveAttested = false;
    if (refSession) {
      const refRes = await submitRefereeVerification(refSession, inputProofCode);
      if (refRes.ok && refRes.stamp) {
        refereeStamp = refRes.stamp;
        liveAttested = true;
      }
    }
    return {
      inputProofCode,
      proofHash: completedProof.proofHash,
      anchor: completedProof.anchor,
      refereeStamp,
      liveAttested,
    };
  } catch (proofErr) {
    console.warn(
      '[BlueSkyCircuit] BSC2 input proof exceeded size budget; falling back to BSC1:',
      proofErr,
    );
    return { liveAttested: false };
  }
}

function formatLapPublishOutcome(params: {
  lapTimeStr: string;
  session: AtprotoSessionInfo | null;
  publishedToPds: boolean;
  publishError?: string | null;
  recordHandle: string;
  recordUri?: string;
  liveAttested: boolean;
  proofHash?: string;
}): {
  toastText: string;
  toastKind: 'ok' | 'err';
  toastDurationMs: number;
  banner?: string;
  pdsError?: string;
} {
  const { lapTimeStr, session, publishedToPds, publishError, recordHandle, recordUri } = params;
  if (publishedToPds) {
    const proofTag = params.liveAttested
      ? ' · LIVE ★ REFEREE ATTESTED'
      : params.proofHash
        ? ` · SIM PROOF ${params.proofHash.slice(7, 15)}… ✓`
        : '';
    return {
      toastText: `LAP ${lapTimeStr}${proofTag} · PUBLISHED TO @${recordHandle} PDS!`,
      toastKind: 'ok',
      toastDurationMs: 7500,
      banner: `LAP ${lapTimeStr}${proofTag} PUBLISHED TO YOUR BLUESKY PDS (${recordUri?.slice(0, 42) ?? 'OK'})`,
    };
  }
  if (publishError) {
    return {
      toastText: `LAP ${lapTimeStr} SAVED LOCALLY · PDS ERROR: ${publishError.slice(0, 110)}`,
      toastKind: 'err',
      toastDurationMs: 12000,
      banner: `LAP ${lapTimeStr} SAVED LOCALLY · PDS PUBLISH FAILED: ${publishError.slice(0, 120)}`,
      pdsError: publishError,
    };
  }
  return {
    toastText: session
      ? `LAP ${lapTimeStr} · SAVED LOCALLY (AUTO-PUBLISH OFF)`
      : `LAP ${lapTimeStr} · SAVED LOCALLY (SIGN IN FOR GLOBAL PDS)`,
    toastKind: 'ok',
    toastDurationMs: 6000,
  };
}

export async function processCompletedGhostLap(params: {
  completed: GhostReplayData;
  completedProof?: InputProofData | null;
  isSoloTimeAttack: boolean;
  willAutoPublish: boolean;
  session: AtprotoSessionInfo | null;
  refSession: RefereeSessionChallenge | null;
  leaderboard: AtprotoLeaderboardProvider;
  telemetry: ClientErrorTelemetry;
  onEncodedGhostCode: (code: string) => void;
  onToast: (text: string, kind: 'info' | 'ok' | 'err', durationMs?: number) => void;
  onStatusBanner: (banner: string) => void;
  onMaybeUpdatePbGhost: (completed: GhostReplayData) => void;
  onApplyLapProgression: (trackId: string, lapMs: number) => void;
  onAfterSaveRefresh: () => void;
}): Promise<void> {
  const { completed, completedProof, isSoloTimeAttack, willAutoPublish, session, refSession } =
    params;
  const lapTimeStr = formatLapTime(completed.lapMs);
  try {
    const code = await encodeGhostCode(completed);
    params.onEncodedGhostCode(code);

    const proof = await encodeAndAttestInputProof(completedProof, isSoloTimeAttack, refSession);
    const res = await params.leaderboard.submitRunDetailed(
      {
        handle: completed.handle,
        trackId: completed.trackId,
        carId: completed.carId,
        lapMs: completed.lapMs,
        sectorMs: completed.sectorMs,
        simVersion: completed.simVersion,
        ghostCode: code,
        inputProof: proof.inputProofCode,
        proofHash: proof.proofHash,
        anchor: proof.anchor,
        refereeStamp: proof.refereeStamp,
        replayVerified: Boolean(proof.inputProofCode && proof.proofHash),
        liveAttested: proof.liveAttested,
        kinematicVerified: true,
      },
      { autoPublish: willAutoPublish },
    );

    const outcome = formatLapPublishOutcome({
      lapTimeStr,
      session,
      publishedToPds: res.publishedToPds,
      publishError: res.publishError,
      recordHandle: res.record.handle,
      recordUri: res.record.uri,
      liveAttested: proof.liveAttested,
      proofHash: proof.proofHash,
    });
    if (outcome.pdsError) params.telemetry.report('pds_error', outcome.pdsError);
    params.onToast(outcome.toastText, outcome.toastKind, outcome.toastDurationMs);
    if (outcome.banner) params.onStatusBanner(outcome.banner);

    params.onMaybeUpdatePbGhost(completed);
    params.onApplyLapProgression(completed.trackId, completed.lapMs);
    params.onAfterSaveRefresh();
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[BlueSkyCircuit] Lap ghost encoding/storage failed:', err);
    params.onToast(`LAP ${lapTimeStr} SAVE ERROR: ${msg.slice(0, 110)}`, 'err', 12000);
    params.onStatusBanner(`LAP SAVE ERROR: ${msg.slice(0, 120)}`);
  }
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

export function stepReplayInspectTick(
  ri: ReplayInspectState,
  sim: RaceSimulation,
  dt: number,
): boolean {
  if (ri.finished) return false;
  ri.accumTicks += dt * 120 * ri.speedMult;
  let steps = Math.min(12, Math.floor(ri.accumTicks));
  ri.accumTicks -= steps;
  while (steps > 0 && ri.tickIdx < ri.proof.totalTicks) {
    const k = ri.tickIdx++;
    const sQ = ri.proof.steerQ[k];
    const tQ = ri.proof.throttleQ[k];
    const bQ = ri.proof.brakeQ[k];
    const fl = ri.proof.flags[k];
    const inp = dequantizeDriverInput(sQ, tQ, bQ, fl);
    ri.lastInput = {
      steer: inp.steer,
      throttle: inp.throttle,
      brake: inp.brake,
      drift: inp.drift,
    };
    sim.step(FIXED_DT, inp, {
      manualTransmission: ri.proof.manualTransmission,
    });
    const p = sim.playerCar;
    ri.hasher.pushTick(sQ, tQ, bQ, fl, p.s, p.d, p.vLong, p.psi, p.lap, p.checkpointMask);
    steps--;
  }
  if (ri.tickIdx >= ri.proof.totalTicks) {
    ri.finished = true;
    return true;
  }
  return false;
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

export async function prepareProofReplaySession(
  record: LapRecord,
  allTracks: TrackDefinition[],
): Promise<{
  track: TrackDefinition;
  spec: CarSpec;
  sim: RaceSimulation;
  replayInspect: ReplayInspectState;
} | null> {
  if (!record.inputProof) return null;
  const proof = await decodeInputProof(record.inputProof);
  const track = allTracks.find((t) => t.id === proof.trackId);
  const spec = resolveCarSpecById(proof.carId);
  if (!track || !spec) return null;

  const sim = new RaceSimulation({
    track,
    playerSpec: spec,
    allSpecs: [spec],
    aiCount: 0,
    difficulty: 'pro',
    laps: 9999,
    manualTransmission: proof.manualTransmission,
    playerName: record.handle || proof.handle,
    rngSeed: 1,
    timeAttack: true,
  });
  sim.phase = 'racing';
  sim.countdownSec = 0;
  sim.lastCountdownBeat = 0;

  const replayInspect: ReplayInspectState = {
    proof,
    record,
    carName: spec.name,
    hasher: new ExecutionChainHasher(
      proof.simVersion,
      proof.trackId,
      proof.carId,
      proof.manualTransmission,
      proof.anchor ?? '',
    ),
    tickIdx: 0,
    speedMult: 1,
    lastInput: { steer: 0, throttle: 0, brake: 0, drift: false },
    finished: false,
    accumTicks: 0,
  };
  return { track, spec, sim, replayInspect };
}

export function buildReplayInspectHudState(
  ri: ReplayInspectState | null,
): ReplayInspectHudState | null {
  if (!ri) return null;
  return {
    handle: ri.record.handle || ri.proof.handle,
    carName: ri.carName,
    claimedLapMs: ri.proof.lapMs,
    tick: ri.tickIdx,
    totalTicks: ri.proof.totalTicks,
    steer: ri.lastInput.steer,
    throttle: ri.lastInput.throttle,
    brake: ri.lastInput.brake,
    drift: ri.lastInput.drift,
    speedMult: ri.speedMult,
    chainPreviewHex: ri.hasher.getLivePreviewHex(),
    anchor: ri.proof.anchor,
    tasSuspect: ri.record.tasSuspect,
    finished: ri.finished,
  };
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
