export type CarClass = 'D' | 'C' | 'B' | 'A';
export type RaceCc = 100 | 150 | 200 | 300;
export type CarBuildCategory = 'aero' | 'drift' | 'rally' | 'agile';
export type EngineTimbre = 'v10' | 'v8' | 'turbo6' | 'rally4';
export type ChassisArchetype =
  | 'formula'
  | 'supercar'
  | 'tuner'
  | 'rally'
  | 'prototype'
  | 'gt1'
  | 'stockcar'
  | 'muscle'
  | 'kei'
  | 'cyberwedge'
  | 'barchetta'
  | 'trackday'
  | 'touring'
  | 'raidtruck'
  | 'roadster'
  | 'canam'
  | 'longtail'
  | 'hyperev'
  | 'classicgp'
  | 'interceptor';
export type TrackThemeId =
  'coastal' | 'alpine' | 'neotokyo' | 'europe' | 'americana' | 'outback' | 'frost' | 'fantasy';
export type TrackSurfaceKind = 'asphalt' | 'gravel' | 'ice' | 'mixed';
export type ActiveSurfaceKind = 'asphalt' | 'gravel' | 'ice';
export interface TrackSurfaceZone {
  startFrac: number; // 0..1 normalized lap arc-length start
  endFrac: number; // 0..1 normalized lap arc-length end
  surface: ActiveSurfaceKind;
}
export type WeatherKind = 'clear' | 'snow' | 'dust' | 'neon-rain';
export type Difficulty = 'novice' | 'pro' | 'ace';
export type AiPersonality =
  'apex-hunter' | 'late-braker' | 'slipstreamer' | 'drifter' | 'defensive' | 'wildcard';
export type CameraMode = 'chase-far' | 'chase-close' | 'hood' | 'cockpit';
export type AspectPreset = 'auto' | '4:3' | '16:9' | '21:9' | '32:9';
export type GameMode =
  'quick-race' | 'championship' | 'time-attack' | 'split-screen' | 'online-p2p';
export type ArcadeRuleset = 'standard' | 'elimination' | 'checkpoint-rush' | 'combo-attack';
export type P2PRuleset = 'standard' | 'elimination';
export type SplitScreenLayout = '2p-horizontal' | '2p-vertical' | '4p-quad';
export type ParMedal = 'none' | 'bronze' | 'silver' | 'gold';
export type GhostTargetKind =
  'gold' | 'silver' | 'bronze' | 'pb' | 'custom' | 'rival-pack' | 'none';

export interface Vec3 {
  x: number;
  y: number;
  z: number;
}

export interface TrackControlPoint {
  x: number;
  y: number;
  z: number;
  width?: number; // total road width in meters (default 18)
  bank?: number; // banking angle in degrees (+ tilts right side up, aiding left turns)
  /** When set (> 0), splices an exact C2-smooth 360° vertical helical loop from this point to the next control point */
  loopRadius?: number;
}

export interface BoostPadFeature {
  startFrac: number; // 0..1 normalized arc-length start
  endFrac: number; // 0..1 normalized arc-length end
  dCenter: number; // lateral center offset in meters (+ = right, - = left)
  halfWidth: number; // half-width of pad in meters
  boostSpeed?: number; // extra top speed m/s while active (default 15.5)
  duration?: number; // seconds of super-boost granted on hit (default 1.35)
}

export interface KickerRampFeature {
  startFrac: number; // 0..1 normalized arc-length start
  endFrac: number; // 0..1 normalized arc-length end
  dCenter: number; // lateral center offset (0 for full-width, +/- for half-width shortcut kicker)
  halfWidth: number; // half-width of ramp in meters
  height: number; // ramp crest height above road in meters (e.g. 2.2..4.5)
  launchVy: number; // upward launch velocity (m/s) at canonical reference speed (75 m/s)
  isShortcut?: boolean; // visual styling hint (orange-gold shortcut kicker)
}

export interface ChasmGapFeature {
  startFrac: number; // 0..1 where road deck opens into abyss
  endFrac: number; // 0..1 where landing deck resumes
  bypassSide?: 'left' | 'right'; // optional narrow slow side catwalk for safe fallback
  bypassWidth?: number; // width of side bypass catwalk (m, default 5.2)
  dropDepth?: number; // depth car falls before recovery drone catches it (m, default 2.6)
}

export interface SplitDividerFeature {
  startFrac: number;
  endFrac: number;
  dCenter: number;
  halfWidth: number; // physical half-width of divider island (m)
  style: 'concrete' | 'neon-island' | 'canyon-rock' | 'ice-ridge';
}

export interface TunnelFeature {
  startFrac: number;
  endFrac: number;
  style: 'neon-cyber' | 'underwater-glass' | 'alpine-bore' | 'crystal-cavern';
  height?: number; // arch ceiling height above road (m, default 11.5)
}

export interface DrawbridgeFeature {
  startFrac: number; // 0..1 hinge line where deck lifts
  endFrac: number; // 0..1 far lip where deck lands
  cycleSec: number; // full cycle period in seconds (e.g. 12s)
  phaseSec: number; // deterministic phase offset at t=0
  maxAngleDeg: number; // peak angle in degrees (e.g. 34°)
  bypassSide?: 'left' | 'right';
  bypassWidth?: number; // narrow side lane that stays flat (m, default 5.5)
}

export interface SmashGateFeature {
  sFrac: number; // 0..1 arc-length position
  dCenter: number; // lateral center offset
  halfWidth: number; // gate half-width (m)
  style: 'foam-chevron' | 'neon-glass' | 'rally-crates';
  boostBonus?: number; // optional tiny thrill burst or 0 (default 0)
}

export type TrackHazardFeature =
  | {
      kind: 'puddle';
      startFrac: number;
      endFrac: number;
      dCenter: number;
      halfWidth: number;
    }
  | {
      kind: 'crosswind';
      startFrac: number;
      endFrac: number;
      strength: number; // peak lateral acceleration m/s^2 (e.g. 8..13)
      cycleSec: number; // gust oscillation period
      phaseSec: number;
    }
  | {
      kind: 'sweeper';
      sFrac: number;
      sweepHalfSpan: number; // max +/- d sweep travel (m)
      barHalfWidth: number; // hazard obstacle half-width (m)
      cycleSec: number;
      phaseSec: number;
      style: 'laser' | 'crane' | 'drone';
    };

export interface TrackStuntFeatures {
  boostPads?: BoostPadFeature[];
  ramps?: KickerRampFeature[];
  gaps?: ChasmGapFeature[];
  splitDividers?: SplitDividerFeature[];
  tunnels?: TunnelFeature[];
  drawbridges?: DrawbridgeFeature[];
  smashGates?: SmashGateFeature[];
  hazards?: TrackHazardFeature[];
}

export interface TrackThemePalette {
  id: TrackThemeId;
  skyZenith: string;
  skyMid: string;
  skyHorizon: string;
  sunColor: string;
  sunDirection: Vec3;
  sunIntensity: number;
  ambientSky: string;
  ambientGround: string;
  fogColor: string;
  fogDensity: number;
  groundColor: string;
  groundAccent: string;
  waterColor?: string;
  waterY?: number;
  asphaltColor: string;
  asphaltLineColor: string;
  curbPrimary: string;
  curbSecondary: string;
  barrierPrimary: string;
  barrierSecondary: string;
  wetness: number; // 0 = dry sun sheen, 1 = night wet specular
  isNight: boolean;
  hasAurora?: boolean;
  weather?: WeatherKind;
}

export interface TrackCupDefinition {
  id: string;
  name: string;
  theme: TrackThemeId;
  region: string;
  description: string;
  isStunt?: boolean;
}

export interface TrackDefinition {
  id: string;
  name: string;
  cupId: string;
  cup: string;
  location: string;
  tagline: string;
  theme: TrackThemeId;
  surface: TrackSurfaceKind;
  surfaceZones?: TrackSurfaceZone[];
  isStunt?: boolean;
  stuntFeatures?: TrackStuntFeatures;
  /** True for user-forged / community-shared custom tracks (Track Forge & ATProto PDS) */
  isCustom?: boolean;
  authorHandle?: string;
  authorDid?: string;
  atUri?: string;
  shareCode?: string;
  createdAt?: string;
  laps: number;
  defaultWidth: number;
  vergeWidth: number;
  wallOffset: number; // extra distance outside road half-width to barrier wall
  parTimesMs: {
    bronze: number;
    silver: number;
    gold: number;
  };
  seed: number;
  controlPoints: TrackControlPoint[];
}

export interface CarSpec {
  id: string;
  name: string;
  subtitle: string;
  traitBadge?: string;
  carClass: CarClass;
  buildCategory?: CarBuildCategory;
  archetype: ChassisArchetype;
  /** True for the 20 core chassis unlockable in Championship/Progress mode; false for the 55 bonus livery/spec variants in Arcade & Time Attack */
  isProgressChassis?: boolean;
  baseChassisId?: string;
  engineTimbre: EngineTimbre;
  primaryColor: string;
  secondaryColor: string;
  accentColor: string;
  number: number;
  // Physical performance stats
  massKg: number; // chassis mass in kg (affects inertia, momentum carry & collisions)
  downforce: number; // aero downforce factor (increases lateral grip at high speed)
  frontBias: number; // static handling balance (>0.5 sharper turn-in, <0.5 livelier rear)
  suspensionStiffness: number; // suspension spring stiffness (0.75 plush rally .. 1.5 stiff F1)
  topSpeed: number; // m/s (e.g. 87 m/s = 313 km/h)
  accel: number; // base longitudinal acceleration m/s^2
  brakePower: number; // braking deceleration m/s^2
  grip: number; // lateral turning grip multiplier (0.85 - 1.25)
  driftFactor: number; // ease and control of power-sliding (0.85 - 1.35)
  driftBoostPower: number; // extra m/s^2 burst on clean drift exit
  offroadGrip: number; // speed & grip retention off asphalt (0.45 - 0.88)
  gears: number;
  maxRpm: number;
  // Display stat ratings 1-100 for menu UI
  ratings: {
    speed: number;
    accel: number;
    handling: number;
    drift: number;
  };
}

export interface DriverInput {
  throttle: number; // 0..1
  brake: number; // 0..1
  steer: number; // -1 (right) .. +1 (left)
  drift: boolean;
  shiftUp?: boolean;
  shiftDown?: boolean;
  lookBack?: boolean;
}

export interface CarState {
  id: string;
  index: number;
  name: string;
  avatarUrl?: string;
  isPlayer: boolean;
  isRemoteHuman?: boolean;
  remotePeerId?: string;
  p2pSuspect?: boolean;
  playerSlot: number; // 0..3 for local human players, -1 for AI / remote peers
  spec: CarSpec;
  liveryPrimary: string;
  liverySecondary: string;
  liveryAccent: string;
  raceNumber: number;

  // Spline-space coordinates
  s: number; // arc-length along track [0, trackLength)
  d: number; // lateral offset from centerline (+ = right, - = left)
  yOffset: number; // vertical height above road surface (for jumps/crests)
  vy: number; // vertical velocity relative to road

  // Previous fixed-step snapshot for silky render interpolation (alpha = accumulator / FIXED_DT)
  prevS: number;
  prevD: number;
  prevYOffset: number;
  prevPsi: number;
  prevSlipAngle: number;
  prevDriftAngle: number;
  prevBodyRoll: number;
  prevBodyPitch: number;
  prevWheelSpin: number;

  // World-space cached transform
  worldPos: Vec3;
  worldForward: Vec3; // visual car nose direction
  travelForward: Vec3; // actual momentum travel direction (anchors chase camera cleanly)
  worldRight: Vec3;
  worldUp: Vec3;

  // 2D Body-frame kinematics, momentum & weight transfer
  speed: number; // signed ground speed magnitude along travel (m/s)
  vLong: number; // body-frame longitudinal velocity along nose (m/s)
  vLat: number; // body-frame lateral velocity (+ = sliding right of nose, m/s)
  slipAngle: number; // true physical velocity slip angle atan2(vLat, vLong) (rad)
  tireSlip: number; // 0..1 normalized tire slip/scrub intensity (drives audio & smoke)
  latG: number; // smoothed lateral G-force (+ = right, - = left)
  longG: number; // smoothed longitudinal G-force (+ = accel, - = braking)
  normalLoad: number; // suspension compression load (1.0 nominal, <1 crest, >1 dip/bank)
  frontLoadBias: number; // dynamic front weight share (0.35..0.68)
  psi: number; // nose heading angle relative to track tangent (+ = left, - = right)
  yawVel: number; // world angular velocity around surface normal (+ = left, rad/s)
  throttleVisual: number; // smoothed throttle load (0..1) for audio intake/exhaust
  driftAngle: number; // tracked power-drift angle (radians)
  isDrifting: boolean;
  driftTime: number; // continuous seconds in current drift
  driftDir: number; // -1 right, +1 left, 0 none
  boostTimer: number; // seconds of drift-exit boost remaining
  draftAmount: number; // 0..1 slipstream charge
  steerVisual: number; // smoothed front wheel / steering wheel angle (-1..1)
  bodyRoll: number; // spring-driven chassis roll angle
  bodyRollVel: number; // chassis roll angular velocity
  bodyPitch: number; // spring-driven chassis pitch angle
  bodyPitchVel: number; // chassis pitch angular velocity
  wheelSpin: number; // accumulated wheel rotation radians

  // Powertrain
  gear: number; // 1..N
  rpm: number; // 1800..maxRpm
  braking: boolean;
  onCurb: boolean;
  offTrack: boolean;
  activeSurface: ActiveSurfaceKind;
  wallScraping: number; // 0..1 intensity for sparks & audio
  collisionImpulse: number; // transient hit impulse for audio/shake
  spinFactor: number; // 0..1 real physical traction loss during high-angle spinouts (>38 deg slip)
  health: number; // 0..1 chassis structural integrity (1.0 = 100%, restored in Pit Repair Strip)
  damageCooldown: number; // brief post-hit cooldown (s) preventing multi-frame damage stacking
  inPitRepair: boolean; // true while driving inside the glowing F-Zero/Daytona Pit Repair Strip
  pitRepairFlash: number; // 0..1 celebration flash timer when restored to 100%

  // Stunt & Chaos track runtime state (zero-overhead / inactive on classic tracks)
  padBoostTimer: number; // seconds of super boost-pad burst remaining
  airTime: number; // continuous airborne seconds (for clean landing mini-boost & MEGA AIR)
  inTunnel: number; // 0..1 smoothed tunnel enclosure factor (WebAudio reverb + bright headlights)
  onLoop: boolean; // true while riding inside a 360° vertical loop
  inPuddle: boolean; // true while hydroplaning through a water puddle trap
  crosswindForce: number; // signed lateral wind gust acceleration (m/s^2)
  smashedGateMask: number; // bitmask of smashable shortcut gates destroyed on current lap
  smashImpulse: number; // 0..1 transient shatter impulse for audio/haptics/debris burst
  padImpulse: number; // 0..1 transient boost-pad trigger pulse
  rampImpulse: number; // 0..1 transient ramp/drawbridge launch pulse
  puddleImpulse: number; // 0..1 transient hydroplane splash pulse
  recoveryTimer: number; // >0 while recovery drone resets car after falling into chasm gap
  stuntCallout: string; // active arcade HUD stunt banner text
  stuntCalloutTimer: number; // remaining seconds to display stuntCallout
  launchGrade: LaunchGrade; // countdown start launch grade (always 'none' in Time Attack)

  // Race timing & progress
  lap: number; // 1-indexed current lap (0 before start line)
  checkpointMask: number; // bitmask of passed sectors in current lap
  totalProgress: number; // monotonic distance for live standings
  lapStartTime: number; // race time (s) when current lap started
  currentLapMs: number;
  bestLapMs: number | null;
  lastLapMs: number | null;
  sectorTimesMs: number[];
  finished: boolean;
  finishTimeMs: number | null;
  eliminated: boolean;
  eliminatedOrder: number;
  wrongWay: boolean;
  position: number; // 1..N live race rank

  // AI personality parameters (only used when !isPlayer)
  aiPersonality: AiPersonality;
  aiSkill: number;
  aiPreferredLane: number;
  aiTargetLane: number;
  aiSmoothLane: number;
  aiLaneTimer: number;
  aiAggression: number;
  aiBrakingMargin: number;
  aiLastSteer: number;
}

export type RacePhase = 'countdown' | 'racing' | 'finished';
export type LaunchGrade = 'none' | 'good' | 'perfect' | 'wheelspin';

export interface GameSettings {
  cameraMode: CameraMode;
  retroFilter: boolean;
  aspectPreset: AspectPreset;
  manualTransmission: boolean;
  difficulty: Difficulty;
  raceCc: RaceCc; // 100 | 150 | 200 | 300 race-wide speed class (applies to every car on the grid!)
  damageEnabled: boolean; // Nose-biased arcade damage + glowing F-Zero/Daytona Pit Repair Strip (OFF in Time Attack)
  aiCount: number;
  lapsOverride: number; // 0 = use track default
  sfxVolume: number; // 0..1
  musicVolume: number; // 0..1
  muted: boolean;
  cameraShake: boolean;
  cornerCallouts: boolean;
  proximityRadar: boolean;
  speedUnit: 'kmh' | 'mph';
  playerTag: string;
  splitLayout: SplitScreenLayout;
  vrHorizonLock: boolean;
  hapticsEnabled: boolean;
  hapticsIntensity: number; // 0..1 whole-controller rumble strength
  triggerResistanceIntensity: number; // 0..1 PS5 DualSense adaptive trigger resistance strength
  touchControls: 'auto' | 'on' | 'off';
  atprotoRelayUrl: string; // Default: https://relay1.us-east.bsky.network (100% client-side discovery)
  refereeUrl: string; // Optional stateless ATProto Referee Worker URL for real-time pacing stamps
  autoPublishLaps: boolean; // auto-publish new Time Attack PBs to sovereign PDS when signed in
  instantClipBuffer?: boolean; // Optional rolling 6s WebM highlight buffer during desktop races
}

export const SIM_VERSION = '0.6.0';
export const FIXED_DT = 1 / 120;

/**
 * ATProto-aligned LapRecord schema (Milestone 1-2 local IndexedDB, Milestone 4 PDS/skybase).
 */
export interface LapRecord {
  id?: string;
  $type?: string;
  uri?: string;
  cid?: string;
  did?: string;
  handle: string;
  displayName?: string;
  avatar?: string;
  trackId: string;
  carId: string;
  lapMs: number;
  sectorMs: number[];
  simVersion: string;
  ghostCode?: string;
  /** Optional 120 Hz deterministic driver input log ('BSC2:...') from standing start t=0 for exact physics re-simulation */
  inputProof?: string;
  /** Rolling SHA-256 cryptographic execution chain digest binding inputs, timings, and state checkpoints */
  proofHash?: string;
  /** Optional cryptographic time/challenge anchor mixed into H_0 ("drand:<round>:<16hex>" or "referee:<nonce>") */
  anchor?: string;
  /** Optional Ed25519-signed real-time pacing attestation stamp ("BSCS1:...") from an ATProto Referee Worker */
  refereeStamp?: string;
  replayBlob?: Record<string, unknown>;
  verifiedHash?: string;
  /** True when cryptographically re-simulated from 120 Hz BSC2 input proof inside the Web Worker */
  replayVerified?: boolean;
  /** True when Ed25519 refereeStamp verified real-time wall-clock pacing (defeats slow-motion TAS) */
  liveAttested?: boolean;
  /** True when BSC2 input forensics detected sub-human / robotic TAS patterns */
  tasSuspect?: boolean;
  tasFlags?: string[];
  /** Client-side kinematic trajectory verification status & clone fingerprint */
  kinematicVerified?: boolean;
  trajectoryFingerprint?: string;
  isCloneSuspect?: boolean;
  createdAt: string;
}

export interface GhostSample {
  s: number; // track arc length [0, trackLength)
  d: number; // lateral offset (m)
  yOffset: number; // jump height above road (m)
  psi: number; // heading relative to track tangent (rad)
  steer: number; // steering wheel visual [-1, 1]
}

export interface GhostReplayData {
  version: 1;
  trackId: string;
  carId: string;
  lapMs: number;
  sectorMs: number[];
  handle: string;
  simVersion: string;
  hz: number;
  samples: GhostSample[];
}

interface ChampionshipCupResult {
  cupId: string;
  bestPoints: number;
  bestPosition: number;
  medal: ParMedal;
  completedAt: string;
}

export interface SaveProgressData {
  version: 1;
  unlockedTrackIds: string[];
  unlockedCarIds: string[];
  trackMedals: Record<string, ParMedal>;
  cupResults: Record<string, ChampionshipCupResult>;
  totalRacesCompleted: number;
  totalWins: number;
  dailyStreak?: number;
  bestDailyStreak?: number;
  lastDailyDateUtc?: string;
}
