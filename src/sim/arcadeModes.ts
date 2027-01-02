import type { ArcadeRuleset, CarState, TrackDefinition } from './types';

export const START_GHOST_SHIELD_SEC = 3.5;
export const ELIMINATION_FIRST_GRACE_SEC = 22;
export const ELIMINATION_INTERVAL_SEC = 20;
export const COMBO_DECAY_SEC = 3.2;
export const COMBO_MAX_MULT = 8;
export const COMBO_ATTACK_DURATION_SEC = 90;

export interface ArcadeModeRuntimeState {
  ruleset: ArcadeRuleset;
  // Elimination / Knockout
  nextElimInSec: number;
  eliminatedCount: number;
  survivorsLeft: number;
  lastEliminatedName: string | null;
  lastElimBannerTimer: number;
  // OutRun Checkpoint Rush
  rushTimeLeftSec: number;
  rushCheckpointsCleared: number;
  rushLastExtendSec: number;
  rushExtendFlashTimer: number;
  rushTimeOver: boolean;
  rushCoastTimer: number;
  rushLastSectorMask: number;
  rushLastLap: number;
  // Stunt & Drift Combo Attack
  comboTimeLeftSec: number;
  comboBankedScore: number;
  comboChainScore: number;
  comboMultiplier: number;
  comboDecayTimer: number;
  comboTrickLabel: string;
  comboTrickTimer: number;
  comboWasAirborne: boolean;
  comboAirPeakSec: number;
  comboWasOnLoop: boolean;
  comboLastSmashedMask: number;
  comboLastPadActive: boolean;
  comboLastPosition: number;
}

export interface ArcadeStepEvents {
  eliminatedCar: CarState | null;
  checkpointExtendSec: number;
  comboBankedDelta: number;
  comboBroken: boolean;
  raceEnded: boolean;
}

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function countBits(mask: number): number {
  let m = mask & 0x7fffffff;
  let n = 0;
  while (m > 0) {
    n += m & 1;
    m >>>= 1;
  }
  return n;
}

/**
 * Compute initial OutRun Checkpoint Rush clock scaled fairly from track bronze par time.
 */
export function computeCheckpointRushStartSec(track: TrackDefinition): number {
  const bronzeSec = track.parTimesMs.bronze / 1000;
  return Math.round(clamp(bronzeSec * 0.92, 28, 48) * 10) / 10;
}

/**
 * Compute time extension granted on passing a sector/lap checkpoint in OutRun Checkpoint Rush.
 * Gently tightens on higher laps for escalating arcade urgency.
 */
export function computeCheckpointExtendSec(
  track: TrackDefinition,
  checkpointsCleared: number,
): number {
  const quarterSilver = track.parTimesMs.silver / 4000;
  const lapIndex = Math.floor(checkpointsCleared / 4);
  const scale = Math.max(0.88, 1.12 - lapIndex * 0.05);
  return Math.round(clamp(quarterSilver * scale, 7.0, 18.0) * 10) / 10;
}

/**
 * Pure P2P start-line ghost shield check: suppresses human-to-human physical contact for the
 * first 3.5 seconds off the line in Online P2P rooms (never affects solo Time Attack 0.6.0).
 */
export function shouldSuppressRemoteContact(
  isOnlineP2P: boolean,
  noRemoteContact: boolean | undefined,
  raceTimeSec: number,
): boolean {
  if (noRemoteContact) return true;
  return isOnlineP2P && raceTimeSec < START_GHOST_SHIELD_SEC;
}

export function createArcadeModeState(
  ruleset: ArcadeRuleset,
  track: TrackDefinition,
  totalCars: number,
): ArcadeModeRuntimeState {
  return {
    ruleset,
    nextElimInSec: ELIMINATION_FIRST_GRACE_SEC,
    eliminatedCount: 0,
    survivorsLeft: Math.max(1, totalCars),
    lastEliminatedName: null,
    lastElimBannerTimer: 0,
    rushTimeLeftSec: computeCheckpointRushStartSec(track),
    rushCheckpointsCleared: 0,
    rushLastExtendSec: 0,
    rushExtendFlashTimer: 0,
    rushTimeOver: false,
    rushCoastTimer: 0,
    rushLastSectorMask: 0,
    rushLastLap: 1,
    comboTimeLeftSec: COMBO_ATTACK_DURATION_SEC,
    comboBankedScore: 0,
    comboChainScore: 0,
    comboMultiplier: 1,
    comboDecayTimer: 0,
    comboTrickLabel: '',
    comboTrickTimer: 0,
    comboWasAirborne: false,
    comboAirPeakSec: 0,
    comboWasOnLoop: false,
    comboLastSmashedMask: 0,
    comboLastPadActive: false,
    comboLastPosition: Math.max(1, totalCars),
  };
}

/**
 * Find the lowest-ranked active (non-eliminated) car in an Elimination Knockout race.
 */
export function findLowestActiveCar(cars: readonly CarState[]): CarState | null {
  let victim: CarState | null = null;
  for (let i = 0; i < cars.length; i++) {
    const c = cars[i];
    if (c.eliminated) continue;
    if (
      !victim ||
      c.totalProgress < victim.totalProgress ||
      (c.totalProgress === victim.totalProgress && c.index > victim.index)
    ) {
      victim = c;
    }
  }
  return victim;
}

/**
 * Apply an elimination knockout to a specific car and check whether 1 lone survivor remains.
 */
export function applyCarElimination(
  car: CarState,
  state: ArcadeModeRuntimeState,
  cars: readonly CarState[],
  raceTimeSec: number,
  explicitOrder?: number,
): { raceEnded: boolean; winner: CarState | null } {
  if (!car.eliminated) {
    state.eliminatedCount = explicitOrder ?? state.eliminatedCount + 1;
    car.eliminated = true;
    car.eliminatedOrder = state.eliminatedCount;
    car.finished = true;
    car.finishTimeMs = Math.round(raceTimeSec * 1000);
    car.collisionImpulse = Math.max(car.collisionImpulse, 0.72);
    car.stuntCallout = 'KNOCKED OUT!';
    car.stuntCalloutTimer = Math.max(car.stuntCalloutTimer, 2.4);
    state.lastEliminatedName = car.name;
    state.lastElimBannerTimer = 2.8;
  }

  let survivors = 0;
  let loneSurvivor: CarState | null = null;
  for (let i = 0; i < cars.length; i++) {
    if (!cars[i].eliminated) {
      survivors++;
      loneSurvivor = cars[i];
    }
  }
  state.survivorsLeft = survivors;

  if (survivors <= 1) {
    if (loneSurvivor && !loneSurvivor.finished) {
      loneSurvivor.finished = true;
      loneSurvivor.finishTimeMs = Math.round(raceTimeSec * 1000);
      loneSurvivor.stuntCallout = 'LAST SURVIVOR!';
      loneSurvivor.stuntCalloutTimer = 3.0;
    }
    return { raceEnded: true, winner: loneSurvivor };
  }
  return { raceEnded: false, winner: null };
}

function stepEliminationMode(
  state: ArcadeModeRuntimeState,
  cars: readonly CarState[],
  raceTimeSec: number,
  dt: number,
  isOnlineGuest: boolean,
): ArcadeStepEvents {
  if (state.lastElimBannerTimer > 0) {
    state.lastElimBannerTimer = Math.max(0, state.lastElimBannerTimer - dt);
  }
  if (state.survivorsLeft <= 1) {
    return {
      eliminatedCar: null,
      checkpointExtendSec: 0,
      comboBankedDelta: 0,
      comboBroken: false,
      raceEnded: true,
    };
  }

  state.nextElimInSec = Math.max(0, state.nextElimInSec - dt);
  if (isOnlineGuest || state.nextElimInSec > 0) {
    return {
      eliminatedCar: null,
      checkpointExtendSec: 0,
      comboBankedDelta: 0,
      comboBroken: false,
      raceEnded: false,
    };
  }

  const victim = findLowestActiveCar(cars);
  state.nextElimInSec = ELIMINATION_INTERVAL_SEC;
  if (!victim) {
    return {
      eliminatedCar: null,
      checkpointExtendSec: 0,
      comboBankedDelta: 0,
      comboBroken: false,
      raceEnded: true,
    };
  }
  const res = applyCarElimination(victim, state, cars, raceTimeSec);
  return {
    eliminatedCar: victim,
    checkpointExtendSec: 0,
    comboBankedDelta: 0,
    comboBroken: false,
    raceEnded: res.raceEnded,
  };
}

function stepCheckpointRushMode(
  state: ArcadeModeRuntimeState,
  playerCar: CarState,
  track: TrackDefinition,
  raceTimeSec: number,
  dt: number,
): ArcadeStepEvents {
  if (state.rushExtendFlashTimer > 0) {
    state.rushExtendFlashTimer = Math.max(0, state.rushExtendFlashTimer - dt);
  }

  if (state.rushTimeOver) {
    state.rushCoastTimer += dt;
    playerCar.vLong = Math.max(0, playerCar.vLong - dt * 24);
    playerCar.vLat *= Math.max(0, 1 - dt * 6);
    playerCar.speed = Math.hypot(playerCar.vLong, playerCar.vLat);
    const done = playerCar.speed < 2.5 || state.rushCoastTimer >= 1.8;
    if (done && !playerCar.finished) {
      playerCar.finished = true;
      playerCar.finishTimeMs = Math.round(raceTimeSec * 1000);
    }
    return {
      eliminatedCar: null,
      checkpointExtendSec: 0,
      comboBankedDelta: 0,
      comboBroken: false,
      raceEnded: done,
    };
  }

  let gainedCount = 0;
  if (playerCar.lap > state.rushLastLap) {
    gainedCount += playerCar.lap - state.rushLastLap;
    state.rushLastLap = playerCar.lap;
    state.rushLastSectorMask = playerCar.checkpointMask;
  } else {
    const newBits = playerCar.checkpointMask & ~state.rushLastSectorMask;
    if (newBits !== 0) {
      gainedCount += countBits(newBits);
      state.rushLastSectorMask = playerCar.checkpointMask;
    }
  }

  let totalExtend = 0;
  for (let i = 0; i < gainedCount; i++) {
    const ext = computeCheckpointExtendSec(track, state.rushCheckpointsCleared);
    state.rushCheckpointsCleared++;
    totalExtend += ext;
  }
  if (totalExtend > 0) {
    state.rushTimeLeftSec = Math.min(60, state.rushTimeLeftSec + totalExtend);
    state.rushLastExtendSec = Math.round(totalExtend * 10) / 10;
    state.rushExtendFlashTimer = 2.2;
    playerCar.stuntCallout = `+${state.rushLastExtendSec.toFixed(1)}s TIME EXTEND!`;
    playerCar.stuntCalloutTimer = Math.max(playerCar.stuntCalloutTimer, 1.8);
  }

  state.rushTimeLeftSec = Math.max(0, state.rushTimeLeftSec - dt);
  if (state.rushTimeLeftSec <= 0) {
    state.rushTimeOver = true;
    state.rushCoastTimer = 0;
    playerCar.stuntCallout = 'TIME OVER!';
    playerCar.stuntCalloutTimer = 2.4;
  }

  return {
    eliminatedCar: null,
    checkpointExtendSec: totalExtend,
    comboBankedDelta: 0,
    comboBroken: false,
    raceEnded: false,
  };
}

function awardComboPoints(state: ArcadeModeRuntimeState, pts: number, label: string): void {
  if (pts <= 0) return;
  state.comboChainScore += pts;
  state.comboMultiplier = Math.min(COMBO_MAX_MULT, 1 + Math.floor(state.comboChainScore / 450));
  state.comboDecayTimer = COMBO_DECAY_SEC;
  if (label) {
    state.comboTrickLabel = label;
    state.comboTrickTimer = 1.6;
  }
}

function detectComboTricks(state: ArcadeModeRuntimeState, playerCar: CarState, dt: number): void {
  if (playerCar.isDrifting && playerCar.speed > 18) {
    const driftPts = (180 + Math.min(140, Math.abs(playerCar.driftAngle) * 280)) * dt;
    awardComboPoints(
      state,
      driftPts,
      state.comboTrickTimer <= 0.15 ? `DRIFT +${Math.round(state.comboChainScore)}` : '',
    );
  }

  const airborne = playerCar.yOffset > 0.35;
  if (airborne) {
    state.comboWasAirborne = true;
    state.comboAirPeakSec = Math.max(state.comboAirPeakSec, playerCar.airTime);
  } else if (state.comboWasAirborne) {
    if (state.comboAirPeakSec >= 0.25) {
      const airPts = Math.round(250 + state.comboAirPeakSec * 450);
      awardComboPoints(state, airPts, `MEGA AIR +${airPts}`);
    }
    state.comboWasAirborne = false;
    state.comboAirPeakSec = 0;
  }

  if (state.comboWasOnLoop && !playerCar.onLoop) {
    awardComboPoints(state, 1200, '360° LOOP +1200');
  }
  state.comboWasOnLoop = playerCar.onLoop;

  const padActive = playerCar.padBoostTimer > 0.1;
  if (padActive && !state.comboLastPadActive) {
    awardComboPoints(state, 260, 'BOOST PAD +260');
  }
  state.comboLastPadActive = padActive;

  const newSmashed = playerCar.smashedGateMask & ~state.comboLastSmashedMask;
  if (newSmashed !== 0) {
    const gatePts = countBits(newSmashed) * 500;
    awardComboPoints(state, gatePts, `SMASH GATE +${gatePts}`);
  }
  state.comboLastSmashedMask = playerCar.smashedGateMask;

  if (playerCar.position < state.comboLastPosition && playerCar.speed > 20) {
    const passed = state.comboLastPosition - playerCar.position;
    const passPts = passed * 350;
    awardComboPoints(state, passPts, `OVERTAKE +${passPts}`);
  }
  state.comboLastPosition = playerCar.position;
}

function stepComboAttackMode(
  state: ArcadeModeRuntimeState,
  playerCar: CarState,
  raceTimeSec: number,
  dt: number,
): ArcadeStepEvents {
  if (state.comboTrickTimer > 0) {
    state.comboTrickTimer = Math.max(0, state.comboTrickTimer - dt);
  }

  let comboBroken = false;
  let comboBankedDelta = 0;

  if (
    state.comboChainScore > 0 &&
    (playerCar.wallScraping > 0.45 || playerCar.collisionImpulse > 0.55)
  ) {
    state.comboChainScore = 0;
    state.comboMultiplier = 1;
    state.comboDecayTimer = 0;
    state.comboTrickLabel = 'COMBO LOST!';
    state.comboTrickTimer = 1.6;
    comboBroken = true;
  } else {
    detectComboTricks(state, playerCar, dt);
    if (state.comboChainScore > 0) {
      state.comboDecayTimer = Math.max(0, state.comboDecayTimer - dt);
      if (state.comboDecayTimer <= 0) {
        comboBankedDelta = Math.round(state.comboChainScore * state.comboMultiplier);
        state.comboBankedScore += comboBankedDelta;
        state.comboChainScore = 0;
        state.comboMultiplier = 1;
        state.comboTrickLabel = `BANKED +${comboBankedDelta.toLocaleString()}`;
        state.comboTrickTimer = 1.8;
      }
    }
  }

  state.comboTimeLeftSec = Math.max(0, state.comboTimeLeftSec - dt);
  if (state.comboTimeLeftSec <= 0) {
    if (state.comboChainScore > 0) {
      comboBankedDelta += Math.round(state.comboChainScore * state.comboMultiplier);
      state.comboBankedScore += Math.round(state.comboChainScore * state.comboMultiplier);
      state.comboChainScore = 0;
      state.comboMultiplier = 1;
    }
    if (!playerCar.finished) {
      playerCar.finished = true;
      playerCar.finishTimeMs = Math.round(raceTimeSec * 1000);
    }
    return {
      eliminatedCar: null,
      checkpointExtendSec: 0,
      comboBankedDelta,
      comboBroken,
      raceEnded: true,
    };
  }

  return {
    eliminatedCar: null,
    checkpointExtendSec: 0,
    comboBankedDelta,
    comboBroken,
    raceEnded: false,
  };
}

/**
 * Step active non-standard arcade ruleset on a 120 Hz fixed tick.
 * Completely skipped (`standard` early return) for Standard Race, Championship, and Time Attack 0.6.0.
 */
export function stepArcadeRulesetTick(
  state: ArcadeModeRuntimeState,
  cars: readonly CarState[],
  playerCar: CarState,
  track: TrackDefinition,
  raceTimeSec: number,
  dt: number,
  isOnlineGuest: boolean,
): ArcadeStepEvents {
  if (state.ruleset === 'elimination') {
    return stepEliminationMode(state, cars, raceTimeSec, dt, isOnlineGuest);
  }
  if (state.ruleset === 'checkpoint-rush') {
    return stepCheckpointRushMode(state, playerCar, track, raceTimeSec, dt);
  }
  if (state.ruleset === 'combo-attack') {
    return stepComboAttackMode(state, playerCar, raceTimeSec, dt);
  }
  return {
    eliminatedCar: null,
    checkpointExtendSec: 0,
    comboBankedDelta: 0,
    comboBroken: false,
    raceEnded: false,
  };
}

/**
 * Total live score in Combo Attack (banked + unbanked active chain × multiplier).
 */
export function getComboLiveScore(state: ArcadeModeRuntimeState): number {
  return state.comboBankedScore + Math.round(state.comboChainScore * state.comboMultiplier);
}
