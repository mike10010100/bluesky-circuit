import { resolveCarSpecById } from '../content/cars';
import {
  decodeInputProof,
  dequantizeDriverInput,
  encodeInputProof,
  InputProofRecorder,
  type InputProofData,
} from '../sim/inputProof';
import { RaceSimulation } from '../sim/raceState';
import { ExecutionChainHasher } from '../sim/sha256';
import {
  FIXED_DT,
  type CarSpec,
  type GhostReplayData,
  type LapRecord,
  type TrackDefinition,
} from '../sim/types';
import type { AtprotoSessionInfo } from '../storage/atprotoAuth';
import type { AtprotoLeaderboardProvider } from '../storage/atprotoLeaderboard';
import { encodeGhostCode } from '../storage/ghostCodec';
import {
  startRefereeSession,
  submitRefereeVerification,
  type RefereeSessionChallenge,
} from '../storage/refereeClient';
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
  stepTick: (sim: RaceSimulation, dt: number) => boolean;
  toHudState: () => ReplayInspectHudState;
}

export function createTimeAttackProofRecorder(params: {
  trackId: string;
  carId: string;
  driverHandle: string;
  manualTransmission: boolean;
  anchor: string;
}): InputProofRecorder {
  return new InputProofRecorder(
    params.trackId,
    params.carId,
    params.driverHandle,
    params.manualTransmission,
    params.anchor,
  );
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

function stepReplayInspectTick(ri: ReplayInspectState, sim: RaceSimulation, dt: number): boolean {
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

function buildReplayInspectHudState(ri: ReplayInspectState): ReplayInspectHudState {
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
    stepTick: (s, dt) => stepReplayInspectTick(replayInspect, s, dt),
    toHudState: () => buildReplayInspectHudState(replayInspect),
  };
  return { track, spec, sim, replayInspect };
}
