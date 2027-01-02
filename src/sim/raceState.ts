import { AI_PERSONALITY_LIST, computeAiInput } from './ai';
import {
  applyCarElimination,
  createArcadeModeState,
  shouldSuppressRemoteContact,
  START_GHOST_SHIELD_SEC,
  stepArcadeRulesetTick,
  type ArcadeModeRuntimeState,
  type ArcadeStepEvents,
} from './arcadeModes';
import { applyRemoteBumpDamage } from './damage';
import { detCos, detHypot2, detSin } from './detMath';
import { quantizeDriverInput, type QuantizedInputTick } from './inputQuant';
import type { RemoteCarInterpolator } from '../net/remoteInterpolator';
import { resolveCarInteractions, stepCarPhysics, type RemoteBumpEvent } from './physics';
import { TrackSpline } from './spline';
import {
  applyRaceCcToSpec,
  CANONICAL_TIME_ATTACK_CC,
  getActiveSurfaceAtS,
  sanitizeRaceCc,
} from './surface';
import {
  FIXED_DT,
  type ArcadeRuleset,
  type CarSpec,
  type CarState,
  type Difficulty,
  type DriverInput,
  type LaunchGrade,
  type RaceCc,
  type RacePhase,
  type TrackDefinition,
} from './types';

export const LAUNCH_SWEET_MIN = 0.64;
export const LAUNCH_SWEET_MAX = 0.84;
export const LAUNCH_GOOD_MIN = 0.5;
export const LAUNCH_OVERREV_MIN = 0.91;

export function evaluateCountdownLaunch(rpmRatio: number): LaunchGrade {
  if (rpmRatio >= LAUNCH_SWEET_MIN && rpmRatio <= LAUNCH_SWEET_MAX) return 'perfect';
  if (rpmRatio > LAUNCH_OVERREV_MIN) return 'wheelspin';
  if (rpmRatio >= LAUNCH_GOOD_MIN && rpmRatio <= LAUNCH_OVERREV_MIN) return 'good';
  return 'none';
}

const _zeroInput: DriverInput = { throttle: 0, brake: 0, steer: 0, drift: false };

function stepCountdownGridRev(
  humanCars: CarState[],
  playerInputs: DriverInput[],
  timeAttack: boolean,
  dt: number,
): void {
  for (let i = 0; i < humanCars.length; i++) {
    const p = humanCars[i];
    const inp = playerInputs[i] ?? _zeroInput;
    if (timeAttack) {
      // Bit-exact legacy Time Attack countdown RPM curve (SIM_VERSION 0.6.0 parity)
      const revTarget = 1800 + inp.throttle * (p.spec.maxRpm * 0.72);
      p.rpm += (revTarget - p.rpm) * Math.min(1, dt * 10);
    } else {
      const revTarget = 1800 + inp.throttle * (p.spec.maxRpm - 1800);
      const rate = revTarget >= p.rpm ? 2.6 : 3.2;
      p.rpm += (revTarget - p.rpm) * Math.min(1, dt * rate);
    }
    p.steerVisual += (inp.steer - p.steerVisual) * Math.min(1, dt * 10);
  }
}

function applyCountdownLaunchBonuses(humanCars: CarState[], timeAttack: boolean): void {
  for (let i = 0; i < humanCars.length; i++) {
    const c = humanCars[i];
    if (timeAttack) {
      c.launchGrade = 'none';
      continue;
    }
    const grade = evaluateCountdownLaunch(c.rpm / Math.max(1, c.spec.maxRpm));
    c.launchGrade = grade;
    if (grade === 'perfect') {
      c.vLong = Math.max(c.vLong, 10.5);
      c.speed = c.vLong;
      c.boostTimer = Math.max(c.boostTimer, 1.05);
      c.stuntCallout = 'PERFECT START!';
      c.stuntCalloutTimer = Math.max(c.stuntCalloutTimer, 1.6);
    } else if (grade === 'good') {
      c.vLong = Math.max(c.vLong, 5.5);
      c.speed = c.vLong;
      c.boostTimer = Math.max(c.boostTimer, 0.55);
      c.stuntCallout = 'GOOD START!';
      c.stuntCalloutTimer = Math.max(c.stuntCalloutTimer, 1.2);
    } else if (grade === 'wheelspin') {
      c.tireSlip = Math.max(c.tireSlip, 0.85);
      c.stuntCallout = 'WHEELSPIN!';
      c.stuntCalloutTimer = Math.max(c.stuntCalloutTimer, 1.0);
    }
  }
}

function makeRng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const AI_DRIVER_NAMES = [
  'K. SATO',
  'M. ROSSI',
  'L. VANCE',
  'E. MOREAU',
  'H. TANAKA',
  'S. KOWALSKI',
  'R. SILVA',
  'J. MERCER',
  'A. LINDBERG',
  'C. VEGA',
  'T. NAKAMURA',
  'D. BISHOP',
  'P. CONTI',
  'N. VOS',
  'G. ALVAREZ',
  'F. MULLER',
  'Y. CHEN',
  'B. CALLAHAN',
  'O. PETROV',
  'I. COSTA',
  'V. SORENSEN',
  'W. TAKAHASHI',
  'Z. HARPER',
  'K. DUBOIS',
  'M. KANE',
  'S. FERRARI',
  'R. HOFFMAN',
  'T. PATEL',
  'A. NOVAK',
];

const AI_LIVERIES: Array<[string, string, string]> = [
  ['#e63946', '#ffffff', '#ffd166'],
  ['#1d70f5', '#f1faee', '#00d9ff'],
  ['#ffbe0b', '#1b1e28', '#ff006e'],
  ['#00c896', '#ffffff', '#0a2540'],
  ['#ff6b35', '#1a1a2e', '#ffe66d'],
  ['#8338ec', '#ffffff', '#3a86ff'],
  ['#f72585', '#14142b', '#4cc9f0'],
  ['#38b000', '#f8f9fa', '#ffea00'],
  ['#e85d04', '#ffffff', '#03071e'],
  ['#0096c7', '#caf0f8', '#ff9f1c'],
  ['#d90429', '#2b2d42', '#edf2f4'],
  ['#06d6a0', '#073b4c', '#ffd166'],
];

export interface RaceConfig {
  track: TrackDefinition;
  playerSpec: CarSpec;
  allSpecs: CarSpec[];
  aiCount: number; // 0..29
  difficulty: Difficulty;
  /** Race-wide speed class (100CC / 150CC / 200CC / 300CC). Time Attack always uses canonical 200CC. */
  raceCc?: RaceCc;
  laps: number;
  manualTransmission: boolean;
  playerName?: string;
  rngSeed?: number; // optional deterministic seed for tests; randomized per live race if omitted
  /** Optional multi-human roster (2..4 players for local split-screen). Overrides playerSpec when provided. */
  humanSpecs?: CarSpec[];
  humanNames?: string[];
  /** Optional online P2P live multiplayer roster (all connected human drivers sorted by slot) */
  onlinePeers?: Array<{
    slot: number;
    handle: string;
    avatarUrl?: string;
    spec: CarSpec;
    isLocal: boolean;
  }>;
  /** When true in Online P2P, remote human cars pass through without laggy bumper collisions (slipstream stays active!) */
  noRemoteContact?: boolean;
  /** Enable nose-biased arcade chassis damage + glowing F-Zero/Daytona Pit Repair Strip (always false in Time Attack). */
  damageEnabled?: boolean;
  /** Unlimited hot-lapping Time Attack mode (laps never force race finish; every lap triggers PB/Ghost check) */
  timeAttack?: boolean;
  /** Optional arcade ruleset (Elimination Knockout, OutRun Checkpoint Rush, or Stunt/Drift Combo Attack). Always 'standard' in Time Attack. */
  ruleset?: ArcadeRuleset;
  /** Role in Online P2P rooms (host is authoritative for Elimination knockouts). */
  onlineRole?: 'host' | 'guest';
  /** Optional cached TrackSpline to avoid rebuilding spline tables during replay verification */
  precomputedSpline?: TrackSpline;
}

const HUMAN_SPLIT_LIVERIES: Array<[string, string, string]> = [
  ['#e62e3d', '#f8fafc', '#ffd43b'], // P1 Crimson/Gold
  ['#00a8ff', '#f8fafc', '#00f5ff'], // P2 Electric Cyan
  ['#00d67d', '#111827', '#ffea00'], // P3 Emerald/Volt
  ['#ff9f1c', '#14142b', '#ff2e93'], // P4 Solar Orange/Magenta
];

function wrapAng(ang: number): number {
  const twoPi = Math.PI * 2;
  return ((((ang + Math.PI) % twoPi) + twoPi) % twoPi) - Math.PI;
}

type OnlinePeerConfig = NonNullable<RaceConfig['onlinePeers']>[number];

interface GridCarIdentity {
  id: string;
  name: string;
  remotePeerId: string | undefined;
  liveryPrimary: string;
  liverySecondary: string;
  liveryAccent: string;
  raceNumber: number;
}

function resolveGridCarIdentity(params: {
  gridSlot: number;
  humanSlot: number;
  humanCount: number;
  isPlayer: boolean;
  isRemoteHuman: boolean;
  localSlotIdx: number;
  onlinePeer: OnlinePeerConfig | null;
  hasOnlinePeers: boolean;
  spec: CarSpec;
  config: RaceConfig;
  shuffledNames: string[];
  shuffledLiveries: Array<[string, string, string]>;
}): GridCarIdentity {
  const {
    gridSlot,
    humanSlot,
    humanCount,
    isPlayer,
    isRemoteHuman,
    localSlotIdx,
    onlinePeer,
    hasOnlinePeers,
    spec,
    config,
    shuffledNames,
    shuffledLiveries,
  } = params;
  const isHuman = isPlayer || isRemoteHuman;
  const useSplitLivery = !hasOnlinePeers && humanCount > 1;
  const livery =
    !hasOnlinePeers && isPlayer && humanCount > 1
      ? HUMAN_SPLIT_LIVERIES[humanSlot % HUMAN_SPLIT_LIVERIES.length]
      : shuffledLiveries[gridSlot % shuffledLiveries.length];

  let id: string;
  if (isPlayer) {
    id = localSlotIdx === 0 ? 'player' : `player-${localSlotIdx + 1}`;
  } else if (isRemoteHuman && onlinePeer) {
    id = `remote-${onlinePeer.slot}`;
  } else {
    id = `ai-${gridSlot}`;
  }

  let humanName: string;
  if (onlinePeer) {
    humanName = onlinePeer.handle;
  } else if (config.humanNames?.[humanSlot] !== undefined) {
    humanName = config.humanNames[humanSlot];
  } else {
    humanName = humanCount === 1 ? (config.playerName ?? 'YOU') : `P${humanSlot + 1}`;
  }

  const useSpecColors = isHuman && !useSplitLivery;
  const raceNumber = isHuman
    ? useSplitLivery
      ? humanSlot + 1
      : spec.number
    : ((gridSlot * 7 + 3) % 98) + 1;

  return {
    id,
    name: isHuman ? humanName : shuffledNames[gridSlot % shuffledNames.length],
    remotePeerId: isRemoteHuman && onlinePeer ? `slot-${onlinePeer.slot}` : undefined,
    liveryPrimary: useSpecColors ? spec.primaryColor : livery[0],
    liverySecondary: useSpecColors ? spec.secondaryColor : livery[1],
    liveryAccent: useSpecColors ? spec.accentColor : livery[2],
    raceNumber,
  };
}

function buildGridCarState(params: {
  gridSlot: number;
  totalCars: number;
  firstHumanSlot: number;
  humanCount: number;
  humanSpecs: CarSpec[];
  onlinePeers: OnlinePeerConfig[] | null;
  config: RaceConfig;
  raceCc: RaceCc;
  spline: TrackSpline;
  rng: () => number;
  shuffledNames: string[];
  shuffledLiveries: Array<[string, string, string]>;
}): CarState {
  const {
    gridSlot,
    totalCars,
    firstHumanSlot,
    humanCount,
    humanSpecs,
    onlinePeers,
    config,
    raceCc,
    spline,
    rng,
    shuffledNames,
    shuffledLiveries,
  } = params;

  const humanSlot =
    gridSlot >= firstHumanSlot && gridSlot < firstHumanSlot + humanCount
      ? gridSlot - firstHumanSlot
      : -1;
  const onlinePeer = onlinePeers && humanSlot >= 0 ? onlinePeers[humanSlot] : null;
  const isPlayer = onlinePeer ? onlinePeer.isLocal : humanSlot >= 0;
  const isRemoteHuman = onlinePeer !== null && !onlinePeer.isLocal;
  const localSlotIdx = onlinePeer ? (onlinePeer.isLocal ? 0 : -1) : humanSlot;

  const baseAiSpec = applyRaceCcToSpec(
    config.allSpecs[Math.floor(rng() * config.allSpecs.length)],
    raceCc,
  );
  // Every car in the 12-chassis garage is balanced to compete at the active Race CC!
  // Preserve each AI chassis' authentic aero/drift/offroad profile with small race-day tune variance.
  const spec: CarSpec =
    isPlayer || isRemoteHuman
      ? humanSpecs[humanSlot]
      : {
          ...baseAiSpec,
          topSpeed: baseAiSpec.topSpeed * (0.985 + rng() * 0.032),
          accel: baseAiSpec.accel * (0.985 + rng() * 0.035),
        };

  const row = Math.floor(gridSlot / 2);
  const col = gridSlot % 2; // 0 = left, 1 = right
  const startS = config.timeAttack
    ? spline.wrapS(-6.0)
    : spline.wrapS(-10.0 - row * 7.4 - col * 2.0);
  const startD = config.timeAttack ? 0 : col === 0 ? -3.4 : 3.4;

  const pose = spline.toWorldPose(startS, startD, 0, 0);

  // Competitive spread: front-runners are genuinely fast, midfield battles wheel-to-wheel
  const frontRank = 1.0 - gridSlot / Math.max(1, totalCars);
  const aiSkill = 0.93 + frontRank * 0.1 + (rng() - 0.5) * 0.04;
  const aiPersonality = AI_PERSONALITY_LIST[Math.floor(rng() * AI_PERSONALITY_LIST.length)];

  const identity = resolveGridCarIdentity({
    gridSlot,
    humanSlot,
    humanCount,
    isPlayer,
    isRemoteHuman,
    localSlotIdx,
    onlinePeer,
    hasOnlinePeers: onlinePeers !== null,
    spec,
    config,
    shuffledNames,
    shuffledLiveries,
  });

  return {
    id: identity.id,
    index: gridSlot,
    name: identity.name,
    avatarUrl: onlinePeer?.avatarUrl,
    isPlayer,
    isRemoteHuman,
    remotePeerId: identity.remotePeerId,
    playerSlot: localSlotIdx,
    spec,
    liveryPrimary: identity.liveryPrimary,
    liverySecondary: identity.liverySecondary,
    liveryAccent: identity.liveryAccent,
    raceNumber: identity.raceNumber,

    s: startS,
    d: startD,
    yOffset: 0,
    vy: 0,
    prevS: startS,
    prevD: startD,
    prevYOffset: 0,
    prevPsi: 0,
    prevSlipAngle: 0,
    prevDriftAngle: 0,
    prevBodyRoll: 0,
    prevBodyPitch: 0,
    prevWheelSpin: 0,
    worldPos: pose.pos,
    worldForward: pose.forward,
    travelForward: pose.forward,
    worldRight: pose.right,
    worldUp: pose.up,

    speed: 0,
    vLong: 0,
    vLat: 0,
    slipAngle: 0,
    tireSlip: 0,
    latG: 0,
    longG: 0,
    normalLoad: 1.0,
    frontLoadBias: spec.frontBias,
    psi: 0,
    yawVel: 0,
    throttleVisual: 0,
    driftAngle: 0,
    isDrifting: false,
    driftTime: 0,
    driftDir: 0,
    boostTimer: 0,
    draftAmount: 0,
    steerVisual: 0,
    bodyRoll: 0,
    bodyRollVel: 0,
    bodyPitch: 0,
    bodyPitchVel: 0,
    wheelSpin: 0,

    gear: 1,
    rpm: 1800,
    braking: false,
    onCurb: false,
    offTrack: false,
    activeSurface: getActiveSurfaceAtS(config.track, startS, spline.totalLength),
    wallScraping: 0,
    collisionImpulse: 0,
    spinFactor: 0,
    health: 1.0,
    damageCooldown: 0,
    inPitRepair: false,
    pitRepairFlash: 0,

    padBoostTimer: 0,
    airTime: 0,
    inTunnel: 0,
    onLoop: false,
    inPuddle: false,
    crosswindForce: 0,
    smashedGateMask: 0,
    smashImpulse: 0,
    padImpulse: 0,
    rampImpulse: 0,
    puddleImpulse: 0,
    recoveryTimer: 0,
    stuntCallout: '',
    stuntCalloutTimer: 0,
    launchGrade: 'none',

    lap: 0,
    checkpointMask: 0,
    totalProgress: -10.0 - row * 7.4 - col * 2.0,
    lapStartTime: 0,
    currentLapMs: 0,
    bestLapMs: null,
    lastLapMs: null,
    sectorTimesMs: [],
    finished: false,
    finishTimeMs: null,
    eliminated: false,
    eliminatedOrder: 0,
    wrongWay: false,
    position: gridSlot + 1,

    aiPersonality,
    aiSkill,
    aiPreferredLane: (rng() - 0.5) * 6.5,
    aiTargetLane: startD,
    aiSmoothLane: startD,
    aiLaneTimer: 0.25 + rng() * 0.7,
    aiAggression: 0.4 + rng() * 0.6,
    aiBrakingMargin: 0.94 + rng() * 0.11,
    aiLastSteer: 0,
  };
}

export class RaceSimulation {
  readonly spline: TrackSpline;
  readonly config: RaceConfig;
  readonly raceCc: RaceCc;
  readonly isOnlineP2P: boolean;
  readonly arcadeMode: ArcadeModeRuntimeState;
  readonly cars: CarState[] = [];
  readonly humanCars: CarState[] = [];
  readonly playerCar: CarState;

  phase: RacePhase = 'countdown';
  countdownSec = 3.2; // 3..2..1..GO!
  raceTimeSec = 0;
  accumulator = 0;

  // Event callbacks for audio/HUD feedback
  lastCountdownBeat = 4;
  /** Exact 4-byte quantized input consumed on the most recent 120 Hz solo Time Attack racing tick. */
  lastTimeAttackTick: QuantizedInputTick | null = null;

  constructor(config: RaceConfig) {
    this.config = config;
    this.raceCc = config.timeAttack ? CANONICAL_TIME_ATTACK_CC : sanitizeRaceCc(config.raceCc);
    this.spline = config.precomputedSpline ?? new TrackSpline(config.track);

    const onlinePeers =
      config.onlinePeers && config.onlinePeers.length > 0
        ? [...config.onlinePeers].sort((a, b) => a.slot - b.slot)
        : null;
    this.isOnlineP2P = onlinePeers !== null;
    const rawHumanSpecs = onlinePeers
      ? onlinePeers.map((p) => p.spec)
      : config.humanSpecs && config.humanSpecs.length > 0
        ? config.humanSpecs.slice(0, 4)
        : [config.playerSpec];
    const humanSpecs = rawHumanSpecs.map((s) => applyRaceCcToSpec(s, this.raceCc));
    const humanCount = humanSpecs.length;
    const aiCount = config.timeAttack ? 0 : Math.max(0, Math.min(29, config.aiCount));
    const totalCars = humanCount + aiCount;
    const activeRuleset: ArcadeRuleset = config.timeAttack
      ? 'standard'
      : (config.ruleset ?? 'standard');
    this.arcadeMode = createArcadeModeState(activeRuleset, config.track, totalCars);

    // Place human racers near the 72% grid mark (or front rows in Online P2P, pure human split-screen, or Time Attack)
    const firstHumanSlot =
      aiCount === 0 || onlinePeers !== null
        ? 0
        : Math.max(
            0,
            Math.min(totalCars - humanCount, Math.floor(totalCars * 0.72) - (humanCount - 1)),
          );

    // Shuffle driver names, liveries, and AI personalities freshly every race (or deterministically when seeded)
    const rng = makeRng(config.rngSeed ?? Math.floor(Math.random() * 0xffffffff));
    const shuffledNames = [...AI_DRIVER_NAMES].sort(() => rng() - 0.5);
    const shuffledLiveries = [...AI_LIVERIES].sort(() => rng() - 0.5);

    // Build staggered 2-wide starting grid behind the start line
    for (let gridSlot = 0; gridSlot < totalCars; gridSlot++) {
      const car = buildGridCarState({
        gridSlot,
        totalCars,
        firstHumanSlot,
        humanCount,
        humanSpecs,
        onlinePeers,
        config,
        raceCc: this.raceCc,
        spline: this.spline,
        rng,
        shuffledNames,
        shuffledLiveries,
      });

      this.cars.push(car);
      if (car.isPlayer) {
        this.humanCars.push(car);
      }
    }

    this.humanCars.sort((a, b) => a.playerSlot - b.playerSlot);
    if (this.humanCars.length === 0) {
      throw new Error('Player car failed to initialize');
    }
    this.playerCar = this.humanCars[0];
    this.updateStandings();
  }

  get startGhostShieldRemainingSec(): number {
    if (!this.isOnlineP2P || this.phase !== 'racing') return 0;
    return Math.max(0, START_GHOST_SHIELD_SEC - this.raceTimeSec);
  }

  /**
   * Advance simulation using fixed 120 Hz substeps.
   * Accepts either a single DriverInput (1P) or an array of DriverInputs (2P/4P split-screen).
   */
  step(
    frameDt: number,
    playerInputs: DriverInput | DriverInput[],
    options?: {
      autopilotPlayer?: boolean;
      manualTransmission?: boolean;
      onFixedStep?: (dt: number) => void;
      remoteInterpolator?: RemoteCarInterpolator | null;
      nowMs?: number;
      onRemoteBump?: (evt: RemoteBumpEvent) => void;
    },
  ): {
    steps: number;
    countdownTick: number | null; // 3, 2, 1, or 0 for GO!
    playerLapCompleted: boolean;
    playerFinished: boolean;
    playerLaunchGrade: LaunchGrade | null;
    finalLapTriggered: boolean;
    eliminatedCar: CarState | null;
    checkpointExtendSec: number;
    comboBankedDelta: number;
    comboBroken: boolean;
  } {
    const rawArr = Array.isArray(playerInputs) ? playerInputs : [playerInputs];
    // Clone so one-shot shift pulses are consumed on the first 120 Hz substep only
    const inputsArr: DriverInput[] = [];
    for (let i = 0; i < rawArr.length; i++) {
      inputsArr.push({ ...rawArr[i] });
    }
    const clampedDt = Math.min(frameDt, 0.05);
    this.accumulator += clampedDt;

    let steps = 0;
    let countdownTick: number | null = null;
    let eliminatedCar: CarState | null = null;
    let checkpointExtendSec = 0;
    let comboBankedDelta = 0;
    let comboBroken = false;
    const prevPlayerLap = this.playerCar.lap;
    const prevPlayerFinished = this.playerCar.finished;

    while (this.accumulator >= FIXED_DT) {
      this.accumulator -= FIXED_DT;
      const tickRes = this.stepFixed(
        inputsArr,
        options?.autopilotPlayer ?? false,
        options?.manualTransmission ?? this.config.manualTransmission,
        options?.remoteInterpolator ?? null,
        options?.nowMs ?? performance.now(),
        options?.onRemoteBump,
      );
      for (let k = 0; k < inputsArr.length; k++) {
        inputsArr[k].shiftUp = false;
        inputsArr[k].shiftDown = false;
      }
      if (options?.onFixedStep) options.onFixedStep(FIXED_DT);
      if (tickRes.countdownTick !== null) countdownTick = tickRes.countdownTick;
      if (tickRes.arcade?.eliminatedCar) eliminatedCar = tickRes.arcade.eliminatedCar;
      if (tickRes.arcade && tickRes.arcade.checkpointExtendSec > 0) {
        checkpointExtendSec += tickRes.arcade.checkpointExtendSec;
      }
      if (tickRes.arcade && tickRes.arcade.comboBankedDelta > 0) {
        comboBankedDelta += tickRes.arcade.comboBankedDelta;
      }
      if (tickRes.arcade?.comboBroken) comboBroken = true;
      steps++;
    }

    const playerLapCompleted = this.playerCar.lap > prevPlayerLap && prevPlayerLap >= 1;
    const playerLaunchGrade: LaunchGrade | null =
      countdownTick === 0 && !this.config.timeAttack ? this.playerCar.launchGrade : null;
    const finalLapTriggered =
      playerLapCompleted &&
      !this.config.timeAttack &&
      this.arcadeMode.ruleset === 'standard' &&
      this.config.laps > 1 &&
      this.playerCar.lap === this.config.laps;

    return {
      steps,
      countdownTick,
      playerLapCompleted,
      playerFinished: !prevPlayerFinished && this.playerCar.finished,
      playerLaunchGrade,
      finalLapTriggered,
      eliminatedCar,
      checkpointExtendSec,
      comboBankedDelta,
      comboBroken,
    };
  }

  /**
   * Hand off a disconnected online peer's car smoothly to AI autopilot instead of freezing on track.
   */
  handOffRemotePeerToAi(slot: number): void {
    const targetId = `slot-${slot}`;
    const car = this.cars.find((c) => c.remotePeerId === targetId);
    if (!car) return;
    car.isRemoteHuman = false;
    car.remotePeerId = undefined;
    if (!car.name.endsWith(' (AI)')) {
      car.name = `${car.name} (AI)`;
    }
  }

  /**
   * Apply a proximity-validated physical bump impulse sent by a remote P2P human peer
   * over WebRTC DataChannel so BOTH drivers feel solid contact, sparks, and PIT wiggles!
   */
  applyRemoteBump(
    fromSlot: number,
    dVa: number,
    dVr: number,
    dYaw: number,
    hitMag: number,
  ): boolean {
    if (
      shouldSuppressRemoteContact(
        this.isOnlineP2P,
        this.config.noRemoteContact,
        this.raceTimeSec,
      ) ||
      this.phase !== 'racing'
    ) {
      return false;
    }
    const sender = this.cars.find((c) => c.remotePeerId === `slot-${fromSlot}`);
    const p = this.playerCar;
    if (!sender || sender.p2pSuspect) return false;

    // Anti-grief proximity gate: account for ~120ms netcode latency at 350 km/h (~12m) + car length
    const ds = Math.abs(this.spline.deltaS(p.s, sender.s));
    const dd = Math.abs(p.d - sender.d);
    if (ds > 24.0 || dd > 6.5) return false;

    const clampedVa = Math.max(-16, Math.min(16, dVa));
    const clampedVr = Math.max(-12, Math.min(12, dVr));
    const clampedYaw = Math.max(-4.5, Math.min(4.5, dYaw));
    const clampedHit = Math.max(0.15, Math.min(0.95, hitMag));

    const cp = detCos(p.psi);
    const sp = detSin(p.psi);
    p.vLong += clampedVa * cp - clampedVr * sp;
    p.vLat += clampedVa * sp + clampedVr * cp;
    p.speed = detHypot2(p.vLong, p.vLat);
    p.yawVel = Math.max(-9.5, Math.min(9.5, p.yawVel + clampedYaw));
    p.collisionImpulse = Math.max(p.collisionImpulse, clampedHit);
    applyRemoteBumpDamage(
      p,
      clampedVa,
      clampedVr,
      clampedHit,
      Boolean(this.config.damageEnabled && !this.config.timeAttack),
    );
    return true;
  }

  /**
   * Record an authoritative checkered-flag finish report from a remote P2P human peer.
   */
  applyRemoteFinish(slot: number, finishTimeMs: number, bestLapMs: number | null): void {
    const targetId = `slot-${slot}`;
    const car = this.cars.find((c) => c.remotePeerId === targetId);
    if (!car) return;
    car.finished = true;
    car.finishTimeMs = finishTimeMs;
    if (bestLapMs !== null && (car.bestLapMs === null || bestLapMs < car.bestLapMs)) {
      car.bestLapMs = bestLapMs;
    }
    car.totalProgress = (this.config.laps + 10) * this.spline.totalLength - finishTimeMs * 0.001;
    this.updateStandings();
  }

  /**
   * Apply an authoritative Elimination Knockout event synced from the Online P2P room host.
   */
  applyRemoteElimination(carId: string, elimOrder: number, nextElimInSec: number): CarState | null {
    if (this.arcadeMode.ruleset !== 'elimination') return null;
    const car = this.cars.find((c) => c.id === carId);
    if (!car) return null;
    this.arcadeMode.nextElimInSec = nextElimInSec;
    const res = applyCarElimination(car, this.arcadeMode, this.cars, this.raceTimeSec, elimOrder);
    this.updateStandings();
    if (res.raceEnded && this.phase === 'racing') {
      this.phase = 'finished';
    }
    return car;
  }

  private snapshotPreviousStates(): void {
    for (let i = 0; i < this.cars.length; i++) {
      const c = this.cars[i];
      c.prevS = c.s;
      c.prevD = c.d;
      c.prevYOffset = c.yOffset;
      c.prevPsi = c.psi;
      c.prevSlipAngle = c.slipAngle;
      c.prevDriftAngle = c.driftAngle;
      c.prevBodyRoll = c.bodyRoll;
      c.prevBodyPitch = c.bodyPitch;
      c.prevWheelSpin = c.wheelSpin;
    }
  }

  /**
   * Compute sub-millimeter interpolated world pose for a car at fractional render alpha
   * (this.accumulator / FIXED_DT), eliminating 60Hz/120Hz/144Hz substep aliasing jitter.
   */
  getInterpolatedPose(car: CarState): {
    s: number;
    d: number;
    pos: { x: number; y: number; z: number };
    forward: { x: number; y: number; z: number };
    travelForward: { x: number; y: number; z: number };
    right: { x: number; y: number; z: number };
    up: { x: number; y: number; z: number };
    bodyRoll: number;
    bodyPitch: number;
    wheelSpin: number;
  } {
    const a =
      this.phase === 'countdown' ? 1 : Math.max(0, Math.min(1, this.accumulator / FIXED_DT));
    const s = this.spline.wrapS(car.prevS + this.spline.deltaS(car.prevS, car.s) * a);
    const d = car.prevD + (car.d - car.prevD) * a;
    const yOff = car.prevYOffset + (car.yOffset - car.prevYOffset) * a;
    // Shortest-path angular interpolation across +/-PI so full 360° real-physics spins never snap!
    const psi = wrapAng(car.prevPsi + wrapAng(car.psi - car.prevPsi) * a);
    const slipAngle = wrapAng(car.prevSlipAngle + wrapAng(car.slipAngle - car.prevSlipAngle) * a);

    // Visual car nose points at TRUE physical heading `psi`; chase camera tracks travel trajectory cleanly
    // (when sliding backwards/sideways during a spin, travel angle stays smoothly aimed down the velocity vector!)
    const travelPsi =
      car.spinFactor > 0.05
        ? wrapAng(psi - slipAngle * (0.82 + 0.18 * car.spinFactor))
        : psi - slipAngle * 0.82;
    const visualPose = this.spline.toWorldPose(s, d, yOff, psi);
    const travelPose = this.spline.toWorldPose(s, d, yOff, travelPsi);

    return {
      s,
      d,
      pos: visualPose.pos,
      forward: visualPose.forward,
      travelForward: travelPose.forward,
      right: visualPose.right,
      up: visualPose.up,
      bodyRoll: car.prevBodyRoll + (car.bodyRoll - car.prevBodyRoll) * a,
      bodyPitch: car.prevBodyPitch + (car.bodyPitch - car.prevBodyPitch) * a,
      wheelSpin: car.prevWheelSpin + (car.wheelSpin - car.prevWheelSpin) * a,
    };
  }

  private resolveDriverInputForCar(
    car: CarState,
    playerInputs: DriverInput[],
    autopilotPlayer: boolean,
    damageEnabled: boolean,
  ): DriverInput {
    if (car.eliminated) {
      return { throttle: 0, brake: 0.55, steer: 0, drift: false };
    }
    if (
      car.isPlayer &&
      this.arcadeMode.ruleset === 'checkpoint-rush' &&
      this.arcadeMode.rushTimeOver
    ) {
      return _zeroInput;
    }
    if (car.isPlayer && !autopilotPlayer && !car.finished) {
      return playerInputs[car.playerSlot] ?? _zeroInput;
    }
    return computeAiInput(
      car,
      this.cars,
      car.isPlayer ? null : this.playerCar,
      this.spline,
      this.config.difficulty,
      FIXED_DT,
      this.raceTimeSec,
      damageEnabled,
    );
  }

  private stepFixed(
    playerInputs: DriverInput[],
    autopilotPlayer: boolean,
    manualTransmission: boolean,
    remoteInterpolator: RemoteCarInterpolator | null,
    nowMs: number,
    onRemoteBump?: (evt: RemoteBumpEvent) => void,
  ): { countdownTick: number | null; arcade: ArcadeStepEvents | null } {
    this.snapshotPreviousStates();
    this.lastTimeAttackTick = null;
    let countdownTick: number | null = null;

    if (this.phase === 'countdown') {
      this.countdownSec -= FIXED_DT;
      const beat = Math.ceil(this.countdownSec);
      if (beat < this.lastCountdownBeat && beat >= 1 && beat <= 3) {
        this.lastCountdownBeat = beat;
        countdownTick = beat;
      }

      // Allow all human players to rev engines on the starting grid (timeAttack stays bit-exact 0.6.0)!
      stepCountdownGridRev(this.humanCars, playerInputs, Boolean(this.config.timeAttack), FIXED_DT);

      if (this.countdownSec <= 0) {
        this.phase = 'racing';
        this.countdownSec = 0;
        this.lastCountdownBeat = 0;
        countdownTick = 0; // GO!
        applyCountdownLaunchBonuses(this.humanCars, Boolean(this.config.timeAttack));
      }
      return { countdownTick, arcade: null };
    }

    this.raceTimeSec += FIXED_DT;
    const isStandard = this.arcadeMode.ruleset === 'standard';
    const effectiveLaps = this.config.timeAttack || !isStandard ? 9999 : this.config.laps;
    const damageEnabled = Boolean(this.config.damageEnabled && !this.config.timeAttack);

    for (let i = 0; i < this.cars.length; i++) {
      const car = this.cars[i];
      if (car.isRemoteHuman) {
        if (remoteInterpolator) {
          remoteInterpolator.applyToCar(car, this.spline, FIXED_DT, nowMs);
        }
        continue;
      }
      let input = this.resolveDriverInputForCar(car, playerInputs, autopilotPlayer, damageEnabled);
      if (this.config.timeAttack && car.isPlayer) {
        const q = quantizeDriverInput(input);
        input = q.quantized;
        this.lastTimeAttackTick = q.tick;
      }
      stepCarPhysics(
        car,
        input,
        this.spline,
        FIXED_DT,
        this.raceTimeSec,
        effectiveLaps,
        car.isPlayer ? manualTransmission : false,
        false,
        damageEnabled,
      );
    }

    resolveCarInteractions(this.cars, this.spline, FIXED_DT, {
      noRemoteContact: shouldSuppressRemoteContact(
        this.isOnlineP2P,
        this.config.noRemoteContact,
        this.raceTimeSec,
      ),
      damageEnabled,
      onRemoteBump,
    });
    this.updateStandings();

    let arcade: ArcadeStepEvents | null = null;
    if (!isStandard && this.phase === 'racing') {
      arcade = stepArcadeRulesetTick(
        this.arcadeMode,
        this.cars,
        this.playerCar,
        this.config.track,
        this.raceTimeSec,
        FIXED_DT,
        this.isOnlineP2P && this.config.onlineRole === 'guest',
      );
      if (arcade.eliminatedCar) this.updateStandings();
      if (arcade.raceEnded) this.phase = 'finished';
    } else if (
      !this.config.timeAttack &&
      this.phase === 'racing' &&
      this.humanCars.every((c) => c.finished)
    ) {
      // Finish standard race once ALL human players cross the checkered flag
      this.phase = 'finished';
    }

    return { countdownTick: null, arcade };
  }

  private updateStandings(): void {
    const isElim = this.arcadeMode.ruleset === 'elimination';
    const sorted = [...this.cars].sort((a, b) => {
      if (isElim && a.eliminated !== b.eliminated) return a.eliminated ? 1 : -1;
      if (isElim && a.eliminated && b.eliminated) return b.eliminatedOrder - a.eliminatedOrder;
      return b.totalProgress - a.totalProgress;
    });
    for (let i = 0; i < sorted.length; i++) {
      sorted[i].position = i + 1;
    }
  }

  getStandings(): CarState[] {
    return [...this.cars].sort((a, b) => a.position - b.position);
  }
}
