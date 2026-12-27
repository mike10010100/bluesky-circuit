import './styles/main.css';

import type { ArcadeSoundEngine } from './audio/soundEngine';
import { ALL_CARS, PROGRESS_CARS, resolveCarSpecById } from './content/cars';
import { ALL_TRACKS, getTracksForCup, TRACK_CUPS } from './content/tracks';
import type { DualSenseStatus } from './input/dualsenseTriggers';
import { GamepadUiNavigator } from './input/gamepadNav';
import type { GamepadHapticsEngine } from './input/haptics';
import { InputManager } from './input/inputManager';
import type { TouchControlsOverlay } from './input/touchControls';
import type { P2PRaceSession, P2PSessionSnapshot } from './net/p2pSession';
import type { P2PRaceStartPayload } from './net/protocol';
import type { RemoteCarInterpolator } from './net/remoteInterpolator';
import { ArcadeRenderer } from './render/renderer';
import { getCachedTrackThumbnail, renderTrackThumbnail } from './render/trackThumbnails';
import {
  decodeInputProof,
  dequantizeDriverInput,
  encodeInputProof,
  InputProofRecorder,
  type InputProofData,
} from './sim/inputProof';
import { RaceSimulation } from './sim/raceState';
import { ExecutionChainHasher } from './sim/sha256';
import { CANONICAL_TIME_ATTACK_CC, sanitizeRaceCc } from './sim/surface';
import {
  FIXED_DT,
  type CameraMode,
  type CarClass,
  type GameMode,
  type GameSettings,
  type GhostReplayData,
  type GhostTargetKind,
  type LapRecord,
  type ParMedal,
  type RaceCc,
  type SaveProgressData,
  type TrackSurfaceKind,
} from './sim/types';
import { AtprotoAuthManager } from './storage/atprotoAuth';
import {
  AtprotoLeaderboardProvider,
  type ClientAtprotoOptions,
} from './storage/atprotoLeaderboard';
import { CommunityTrackHub } from './storage/atprotoTracks';
import { CUSTOM_TRACK_CUP_ID, extractTrackTargetFromHash } from './storage/customTracks';
import type { DailyChallengeInfo } from './storage/drandDaily';
import {
  computeGhostDeltaMs,
  decodeGhostCode,
  encodeGhostCode,
  extractGhostTargetFromHash,
  GhostRecorder,
  synthesizeParGhost,
} from './storage/ghostCodec';
import {
  startRefereeSession,
  submitRefereeVerification,
  type RefereeSessionChallenge,
} from './storage/refereeClient';
import {
  applyRaceProgression,
  createChampionshipSession,
  finalizeChampionshipCup,
  loadSaveData,
  persistSaveData,
  recordChampionshipRound,
  type ChampionshipSession,
} from './storage/saveData';
import {
  loadLocalBestRecords,
  loadSettings,
  saveLocalLapRecord,
  saveSettings,
} from './storage/settings';
import { ClientErrorTelemetry } from './storage/telemetry';
import type { ControlsDialogController, ControlsDialogTab } from './ui/controlsDialog';
import { formatLapTime, RaceHud, type ReplayInspectHudState } from './ui/hud';
import type { TrackForgeStudio } from './ui/trackForge';
import {
  installCopyCommandHandlers,
  renderAuthDialog,
  renderCarPickerDialog,
  renderGhostLeaderboardDialog,
  renderMainMenu,
  renderP2PLobbyDialog,
  renderSettingsForm,
  renderTrackPickerDialog,
  type LeaderboardScope,
} from './ui/menus';

type AppMode = 'menu' | 'race';

const CAMERA_CYCLE: CameraMode[] = ['chase-far', 'chase-close', 'hood', 'cockpit'];

const lightDismissBoundDialogs = new WeakSet<HTMLDialogElement>();

function isPointerOutsideDialog(e: PointerEvent, dlg: HTMLDialogElement): boolean {
  const r = dlg.getBoundingClientRect();
  return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
}

function bindDialogLightDismiss(dlg: HTMLDialogElement): void {
  if (lightDismissBoundDialogs.has(dlg)) return;
  lightDismissBoundDialogs.add(dlg);
  let downOut = false;
  dlg.addEventListener('pointerdown', (e) => {
    downOut = isPointerOutsideDialog(e, dlg);
  });
  dlg.addEventListener('pointerup', (e) => {
    if (downOut && isPointerOutsideDialog(e, dlg) && dlg.open) dlg.close();
    downOut = false;
  });
}

function isCoarsePointerDevice(): boolean {
  if (typeof window === 'undefined') return false;
  return (
    (typeof window.matchMedia === 'function' && window.matchMedia('(pointer: coarse)').matches) ||
    (typeof navigator !== 'undefined' && navigator.maxTouchPoints > 0)
  );
}

function isDualSenseGamepadConnected(): boolean {
  if (typeof navigator === 'undefined' || typeof navigator.getGamepads !== 'function') return false;
  return Array.from(navigator.getGamepads()).some(
    (g) =>
      g !== null &&
      g.connected &&
      /dualsense|054c.*0ce6|054c.*0df2|ps5|wireless controller/i.test(g.id),
  );
}

declare global {
  interface Window {
    __BSC_ATPROTO_ENDPOINTS__?: ClientAtprotoOptions & {
      drandBaseUrl?: string;
      refereeUrl?: string;
    };
    __BSC_DEBUG__?: () => {
      mode: AppMode;
      gameMode: GameMode;
      paused: boolean;
      retroFilter: boolean;
      cameraMode: CameraMode;
      playerCameraModes: CameraMode[];
      phase: string | null;
      speedKmh: number;
      playerDrifting: boolean;
      humanCount: number;
      humanSpeedsKmh: number[];
      lap: number;
      position: number;
      s: number;
      d: number;
      totalCars: number;
      cupId: string;
      trackId: string;
      carId: string;
      raceCc: RaceCc;
      trackCount: number;
      customTrackCount: number;
      forgeOpen: boolean;
      carCount: number;
      progressCarCount: number;
      hapticsEnabled: boolean;
      dualsenseConnected: boolean;
      dualsenseTransport: string | null;
      atprotoSignedIn: boolean;
      atprotoHandle: string | null;
      jetstreamConnected: boolean;
      syncedRepos: number;
      discoveredRepos: number;
      hasMoreRepos: boolean;
      lastPublishNotice: string | null;
      p2pRole: string;
      p2pConnectedPeers: number;
      p2pRttMs: number;
      p2pTelemetryRxCount: number;
      p2pRemoteProgress: number[];
      activeGhostHandle: string | null;
      ghostDeltaMs: number | null;
      latestGhostCode: string | null;
      unlockedTracks: string[];
      unlockedCars: string[];
      vrSupported: boolean;
      replayInspectActive: boolean;
      replayInspectTick: number;
      dailyRound: number | null;
    };
  }
}

class BlueSkyCircuitApp {
  private viewportFrame = document.getElementById('viewport-frame')!;
  private canvas = document.getElementById('game-canvas') as HTMLCanvasElement;
  private menuLayer = document.getElementById('menu-layer')!;
  private hudLayer = document.getElementById('hud-layer')!;
  private srStatus = document.getElementById('sr-status')!;
  private pauseDialog = document.getElementById('pause-dialog') as HTMLDialogElement;
  private controlsDialog = document.getElementById('controls-dialog') as HTMLDialogElement;
  private controlsBody = document.getElementById('controls-body')!;
  private settingsDialog = document.getElementById('settings-dialog') as HTMLDialogElement;
  private settingsBody = document.getElementById('settings-body')!;
  private ghostDialog = document.getElementById('ghost-dialog') as HTMLDialogElement;
  private ghostBody = document.getElementById('ghost-body')!;
  private authDialog = document.getElementById('auth-dialog') as HTMLDialogElement;
  private authBody = document.getElementById('auth-body')!;
  private p2pDialog = document.getElementById('p2p-dialog') as HTMLDialogElement;
  private p2pBody = document.getElementById('p2p-body')!;
  private trackPickerDialog = document.getElementById('track-picker-dialog') as HTMLDialogElement;
  private trackPickerBody = document.getElementById('track-picker-body')!;
  private carPickerDialog = document.getElementById('car-picker-dialog') as HTMLDialogElement;
  private carPickerBody = document.getElementById('car-picker-body')!;
  private trackForgeDialog = document.getElementById('track-forge-dialog') as HTMLDialogElement;
  private trackForgeBody = document.getElementById('track-forge-body')!;

  private renderer!: ArcadeRenderer;
  private sound: ArcadeSoundEngine | null = null;
  private soundLoadPromise: Promise<ArcadeSoundEngine> | null = null;
  private haptics: GamepadHapticsEngine | null = null;
  private hapticsLoadPromise: Promise<GamepadHapticsEngine> | null = null;
  private input!: InputManager;
  private gamepadNav!: GamepadUiNavigator;
  private controlsCtrl: ControlsDialogController | null = null;
  private controlsLoadPromise: Promise<ControlsDialogController> | null = null;
  private trackHub!: CommunityTrackHub;
  private trackForge: TrackForgeStudio | null = null;
  private trackForgeLoadPromise: Promise<TrackForgeStudio> | null = null;
  private controlsReturnTo: 'none' | 'pause' | 'settings' = 'none';
  private lastPauseToggleMs = -1000;
  private touchControls: TouchControlsOverlay | null = null;
  private touchControlsLoadPromise: Promise<TouchControlsOverlay> | null = null;
  private hud!: RaceHud;

  private settings: GameSettings = loadSettings();
  private auth: AtprotoAuthManager;
  private telemetry: ClientErrorTelemetry;
  private leaderboard: AtprotoLeaderboardProvider;
  private leaderboardScope: LeaderboardScope = 'global';
  private injectedEndpoints?: ClientAtprotoOptions & { drandBaseUrl?: string; refereeUrl?: string };
  private p2p: P2PRaceSession | null = null;
  private p2pLoadPromise: Promise<P2PRaceSession> | null = null;
  private remoteInterpolator: RemoteCarInterpolator | null = null;
  private p2pAiCount = 8;
  private p2pLaps = 3;
  private p2pNoContact = false;
  private p2pTelemetryAccumSec = 0;
  private p2pTelemetryRxCount = 0;
  private lastP2PLobbyRenderKey = '';
  private p2pFinishSent = false;
  private pendingRaceAtUri: string | null = null;

  private mode: AppMode = 'menu';
  private gameMode: GameMode = 'quick-race';
  private paused = false;
  private selectedCupId = TRACK_CUPS[0].id;
  private trackSurfaceFilter: TrackSurfaceKind | 'ALL' = 'ALL';
  private selectedTrackId = ALL_TRACKS[0].id;
  private selectedCarId =
    PROGRESS_CARS.find((c) => c.id === 'vectra-f94')?.id ?? PROGRESS_CARS[0].id;
  private carClassFilter: CarClass | 'ALL' = 'ALL';
  private splitCarIds: string[] = ['vectra-f94', 'corsa-stratos', 'banzai-rspec', 'rallye-delta'];
  private splitAiCount = 10;
  private ghostTarget: GhostTargetKind = 'gold';
  private importedGhost: GhostReplayData | null = null;
  private activeGhost: GhostReplayData | null = null;
  private activeGhostDeltaMs: number | null = null;
  private latestGhostCode: string | null = null;
  private ghostRecorder: GhostRecorder | null = null;
  private inputProofRecorder: InputProofRecorder | null = null;
  private dailyChallenge: DailyChallengeInfo | null = null;
  private activeRunAnchor = '';
  private activeRefereeSession: RefereeSessionChallenge | null = null;
  private injectedRefereeUrl: string | undefined = undefined;
  private injectedDrandBaseUrl?: string;
  private launchSeq = 0;
  private replayInspect: {
    proof: InputProofData;
    record: LapRecord;
    carName: string;
    hasher: ExecutionChainHasher;
    tickIdx: number;
    speedMult: 1 | 2;
    lastInput: { steer: number; throttle: number; brake: number; drift: boolean };
    finished: boolean;
    accumTicks: number;
  } | null = null;
  private leaderboardTrackFilter = ALL_TRACKS[0].id;

  private saveData: SaveProgressData = loadSaveData(ALL_TRACKS, PROGRESS_CARS);
  private bestRecords = loadLocalBestRecords();
  private playerCameraModes: CameraMode[] = [
    this.settings.cameraMode,
    this.settings.cameraMode,
    this.settings.cameraMode,
    this.settings.cameraMode,
  ];

  private championship: ChampionshipSession | null = null;
  private finishUnlocks?: {
    tracks: string[];
    cars: string[];
    medal: ParMedal;
    cupRank?: number;
    cupMedal?: ParMedal;
  };
  private finishHandled = false;

  private sim: RaceSimulation | null = null;
  private isNewBestLap = false;
  private vrSupported = false;
  private inXR = false;
  private statusBanner: string | null = null;
  private lapToast: { text: string; kind: 'info' | 'ok' | 'err'; expiresMs: number } | null = null;
  private lastPublishNotice: { text: string; kind: 'info' | 'ok' | 'err' } | null = null;
  private pendingLapSave: Promise<void> | null = null;
  private carThumbQueueRaf = 0;
  private trackThumbQueueRaf = 0;

  private lastFrameMs = performance.now();

  constructor() {
    installCopyCommandHandlers();
    // Progressive light-dismiss fallback for browsers lacking native <dialog closedby="any"> (Safari)
    if (typeof HTMLDialogElement !== 'undefined' && !('closedBy' in HTMLDialogElement.prototype)) {
      document.querySelectorAll<HTMLDialogElement>('dialog[closedby="any"]').forEach((dlg) => {
        bindDialogLightDismiss(dlg);
      });
    }
    // Only honor test endpoint injection on local loopback (never allow production hijacking)
    const allowInjected =
      typeof window !== 'undefined' &&
      (window.location.hostname === '127.0.0.1' || window.location.hostname === 'localhost');
    const injectedEndpoints = allowInjected ? window.__BSC_ATPROTO_ENDPOINTS__ : undefined;
    this.injectedEndpoints = injectedEndpoints;
    this.auth = new AtprotoAuthManager({
      publicAppViewUrl: injectedEndpoints?.publicAppViewUrl,
    });
    this.injectedRefereeUrl = injectedEndpoints?.refereeUrl;
    this.injectedDrandBaseUrl = injectedEndpoints?.drandBaseUrl;
    const effectiveRefereeUrl = this.getEffectiveRefereeUrl();
    this.telemetry = new ClientErrorTelemetry(effectiveRefereeUrl, () => ({
      mode: this.mode,
      gameMode: this.gameMode,
      trackId: this.selectedTrackId,
      carId: this.selectedCarId,
    }));
    this.telemetry.installGlobalListeners(this.canvas);

    this.leaderboard = new AtprotoLeaderboardProvider(this.auth, undefined, {
      relayUrl: injectedEndpoints?.relayUrl ?? this.settings.atprotoRelayUrl,
      slingshotUrl: injectedEndpoints?.slingshotUrl,
      jetstreamUrl: injectedEndpoints?.jetstreamUrl,
      publicAppViewUrl: injectedEndpoints?.publicAppViewUrl,
      plcDirectoryUrl: injectedEndpoints?.plcDirectoryUrl,
      pdsOverrideUrl: injectedEndpoints?.pdsOverrideUrl,
      maxConcurrentFetches: injectedEndpoints?.maxConcurrentFetches,
      maxReposPerSync: injectedEndpoints?.maxReposPerSync,
      repoCacheTtlMs: injectedEndpoints?.repoCacheTtlMs,
      maxEntriesPerTrack: injectedEndpoints?.maxEntriesPerTrack,
      trustedRefereeUrl: effectiveRefereeUrl,
    });

    this.trackHub = new CommunityTrackHub(this.auth, {
      relayUrl: injectedEndpoints?.relayUrl ?? this.settings.atprotoRelayUrl,
      slingshotUrl: injectedEndpoints?.slingshotUrl,
      publicAppViewUrl: injectedEndpoints?.publicAppViewUrl,
      plcDirectoryUrl: injectedEndpoints?.plcDirectoryUrl,
      pdsOverrideUrl: injectedEndpoints?.pdsOverrideUrl,
    });

    this.trackPickerDialog.addEventListener('close', () => {
      if (this.trackThumbQueueRaf) {
        cancelAnimationFrame(this.trackThumbQueueRaf);
        this.trackThumbQueueRaf = 0;
      }
      if (this.mode === 'menu') {
        const track = this.resolveTrackById(this.selectedTrackId);
        const car = ALL_CARS.find((c) => c.id === this.selectedCarId) ?? PROGRESS_CARS[0];
        this.renderer.setMenuShowcase(car, track);
      }
    });

    this.trackForgeDialog.addEventListener('close', () => {
      this.trackForgeDialog.returnValue = '';
      if (this.mode === 'menu') {
        this.refreshMenu();
      } else if (this.mode === 'race' && this.paused) {
        this.pauseDialog.showModal();
      }
    });

    this.carPickerDialog.addEventListener('close', () => {
      if (this.carThumbQueueRaf) {
        cancelAnimationFrame(this.carThumbQueueRaf);
        this.carThumbQueueRaf = 0;
      }
      if (this.mode === 'menu') {
        const track = this.resolveTrackById(this.selectedTrackId);
        const car = ALL_CARS.find((c) => c.id === this.selectedCarId) ?? PROGRESS_CARS[0];
        this.renderer.setMenuShowcase(car, track);
      }
    });

    try {
      this.renderer = new ArcadeRenderer(this.canvas, {
        onSessionStart: () => {
          this.inXR = true;
          this.renderer.renderer.setAnimationLoop(this.xrLoop);
        },
        onSessionEnd: () => {
          this.inXR = false;
          this.renderer.renderer.setAnimationLoop(null);
          this.lastFrameMs = performance.now();
          requestAnimationFrame(this.loop);
        },
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.telemetry.report('webgl_context_lost', `init: ${msg}`);
      this.renderWebglFallback(msg);
      return;
    }
    this.input = new InputManager({
      onCycleCamera: (slot) => this.cycleCamera(slot),
      onTogglePause: (viaEscape) => this.togglePause(viaEscape),
      onRestart: () => {
        if (this.mode === 'race' && !this.paused) this.restartCurrentRace();
      },
    });
    this.gamepadNav = new GamepadUiNavigator({
      getActiveScope: () => this.getActiveUiScope(),
      getBindings: () => this.input.getBindings(),
      onBack: () => this.handleGamepadBack(),
      onPauseToggle: () => this.handleGamepadPauseToggle(),
      onFeedback: (kind) => this.haptics?.pulseUiTick(kind, this.settings),
    });
    this.hud = new RaceHud(this.hudLayer, {
      onPause: () => this.openPause(),
      onRestart: () => this.restartCurrentRace(),
      onMenu: () => this.returnToMenu(),
      onCycleCamera: (slot) => this.cycleCamera(slot),
      onNextChampionshipRound: () => this.startNextChampionshipRound(),
      onOpenGhostDialog: () => void this.openGhostDialog(),
      onToggleReplaySpeed: () => {
        if (this.replayInspect) {
          this.replayInspect.speedMult = this.replayInspect.speedMult === 1 ? 2 : 1;
        }
      },
      onRestartReplayInspect: () => {
        if (this.replayInspect) {
          void this.startWatchProofReplay(this.replayInspect.record);
        }
      },
      onExitReplayInspect: () => this.returnToMenu(),
    });

    this.setupDialogs();
    this.applyAspectPreset();
    window.addEventListener('resize', () => this.applyAspectPreset());
    window.addEventListener('hashchange', () => void this.checkUrlHash());
    window.addEventListener('beforeunload', () => {
      this.haptics?.stopAll();
      if (this.p2p?.isActive()) void this.p2p.leave();
    });
    this.maybeWarmHapticsOnBoot();
    window.addEventListener('gamepadconnected', () => {
      void this.ensureHaptics();
      if (this.mode === 'menu') this.refreshMenu();
      if (this.settingsDialog.open) this.refreshSettingsDialog();
      if (this.mode === 'race')
        this.hud.setControlHints(this.input.getBindings(), this.input.getPrimaryGamepad());
    });
    window.addEventListener('gamepaddisconnected', () => {
      if (this.mode === 'menu') this.refreshMenu();
      if (this.settingsDialog.open) this.refreshSettingsDialog();
      if (this.mode === 'race')
        this.hud.setControlHints(this.input.getBindings(), this.input.getPrimaryGamepad());
    });
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) {
        this.haptics?.stopAll();
        // Do not auto-pause live online P2P races on tab focus loss so remote peers stay synced
        if (
          this.mode === 'race' &&
          !this.paused &&
          this.gameMode !== 'online-p2p' &&
          this.sim?.phase !== 'finished'
        ) {
          this.openPause();
        }
      }
    });

    void this.renderer.webxr.checkSupport().then((supported) => {
      this.vrSupported = supported;
      if (this.mode === 'menu') this.refreshMenu();
    });

    // Load today's League of Entropy `drand` time-anchored Daily Circuit Challenge (zero server!)
    void import('./storage/drandDaily')
      .then(({ loadTodayDailyChallenge }) =>
        loadTodayDailyChallenge({ drandBaseUrl: this.injectedDrandBaseUrl }),
      )
      .then((daily) => {
        this.dailyChallenge = daily;
        if (this.mode === 'menu') this.refreshMenu();
      });

    // Initialize zero-custody ATProto auth & connect browser-direct Jetstream
    void this.initAtprotoServices();

    this.refreshMenu();
    this.installDebugSnapshot();
    void this.checkUrlHash();
    requestAnimationFrame(this.loop);
  }

  private maybeWarmHapticsOnBoot(): void {
    const hasPad =
      typeof navigator !== 'undefined' &&
      typeof navigator.getGamepads === 'function' &&
      Array.from(navigator.getGamepads()).some((g) => g !== null && g.connected);
    if (hasPad) {
      void this.ensureHaptics();
      return;
    }
    const hid = (navigator as unknown as { hid?: { getDevices?: () => Promise<unknown[]> } }).hid;
    if (hid?.getDevices) {
      void hid
        .getDevices()
        .then((devices) => {
          if (devices.length > 0) void this.ensureHaptics();
        })
        .catch(() => {});
    }
  }

  private getDualSenseStatus(): DualSenseStatus {
    if (this.haptics) return this.haptics.getDualSenseStatus();
    return {
      webHidSupported: typeof navigator !== 'undefined' && 'hid' in navigator,
      connected: false,
      transport: null,
      productName: null,
      dualsenseGamepadDetected: isDualSenseGamepadConnected(),
      lastError: null,
    };
  }

  private getP2PSnapshot(): P2PSessionSnapshot {
    if (this.p2p) return this.p2p.getSnapshot();
    return {
      role: 'idle',
      roomId: '',
      config: {
        roomId: '',
        trackId: this.selectedTrackId,
        laps: this.p2pLaps,
        aiCount: this.p2pAiCount,
        difficulty: this.settings.difficulty,
        raceCc: this.settings.raceCc,
        maxPlayers: 8,
        noContact: this.p2pNoContact,
      },
      localSlot: 0,
      peers: [],
      lobbyUri: null,
      inviteUrl: null,
      manualOfferCode: null,
      manualAnswerCode: null,
      signalingState: 'Ready to host or join a live P2P race',
      iceWarning: null,
      connectedPeerCount: 0,
      averageRttMs: 0,
    };
  }

  private ensureSoundEngine(): Promise<ArcadeSoundEngine> {
    if (this.sound) return Promise.resolve(this.sound);
    if (!this.soundLoadPromise) {
      this.soundLoadPromise = import('./audio/soundEngine')
        .then(({ ArcadeSoundEngine }) => {
          const eng = new ArcadeSoundEngine();
          eng.applySettings(this.settings);
          this.sound = eng;
          return eng;
        })
        .catch((err) => {
          this.soundLoadPromise = null;
          throw err;
        });
    }
    return this.soundLoadPromise;
  }

  private ensureHaptics(): Promise<GamepadHapticsEngine> {
    if (this.haptics) return Promise.resolve(this.haptics);
    if (!this.hapticsLoadPromise) {
      this.hapticsLoadPromise = import('./input/haptics')
        .then(({ GamepadHapticsEngine }) => {
          const engine = new GamepadHapticsEngine();
          this.haptics = engine;
          engine.init();
          engine.dualsense.onTouchpadClick(() => {
            if (this.controlsCtrl?.isCapturing()) return;
            if (this.mode === 'race') {
              this.togglePause(false);
            } else if (this.controlsDialog.open) {
              this.controlsDialog.close();
            } else if (this.settingsDialog.open) {
              this.settingsDialog.close();
            }
          });
          engine.onDualSenseStatusChange(() => {
            if (this.mode === 'menu') this.refreshMenu();
            if (this.settingsDialog.open) this.refreshSettingsDialog();
            if (this.controlsDialog.open && this.controlsCtrl) {
              this.controlsCtrl.setData(
                this.input.getBindings(),
                this.settings,
                engine.getDualSenseStatus(),
              );
            }
          });
          return engine;
        })
        .catch((err) => {
          this.hapticsLoadPromise = null;
          throw err;
        });
    }
    return this.hapticsLoadPromise;
  }

  private ensureTouchControls(): Promise<TouchControlsOverlay> {
    if (this.touchControls) return Promise.resolve(this.touchControls);
    if (!this.touchControlsLoadPromise) {
      this.touchControlsLoadPromise = import('./input/touchControls')
        .then(({ TouchControlsOverlay }) => {
          const overlay = new TouchControlsOverlay(this.hudLayer);
          this.touchControls = overlay;
          return overlay;
        })
        .catch((err) => {
          this.touchControlsLoadPromise = null;
          throw err;
        });
    }
    return this.touchControlsLoadPromise;
  }

  private ensureTrackForge(): Promise<TrackForgeStudio> {
    if (this.trackForge) return Promise.resolve(this.trackForge);
    if (!this.trackForgeLoadPromise) {
      this.trackForgeLoadPromise = import('./ui/trackForge')
        .then(({ TrackForgeStudio }) => {
          const studio = new TrackForgeStudio(this.trackForgeBody, {
            isSignedIn: () => this.auth.isSignedIn(),
            getAuthorHandle: () => this.auth.getSession()?.handle,
            getCurrentTrack: () => this.resolveTrackById(this.selectedTrackId),
            onTestDrive: (track) => {
              this.selectedTrackId = track.id;
              this.selectedCupId = CUSTOM_TRACK_CUP_ID;
              this.leaderboardTrackFilter = track.id;
              if (this.trackForgeDialog.open) this.trackForgeDialog.close();
              if (this.gameMode === 'championship') this.gameMode = 'quick-race';
              this.paused = false;
              void this.launchRaceForCurrentSelection();
            },
            onSaveLocal: (track) => {
              this.trackHub.saveLocalTrack(track);
              this.selectedTrackId = track.id;
              this.selectedCupId = CUSTOM_TRACK_CUP_ID;
              if (this.mode === 'menu') this.refreshMenu();
            },
            onPublishToPds: async (track) => {
              const res = await this.trackHub.publishTrackToPds(track);
              this.selectedTrackId = res.track.id;
              this.selectedCupId = CUSTOM_TRACK_CUP_ID;
              if (this.mode === 'menu') this.refreshMenu();
              return { uri: res.uri, track: res.track };
            },
            onPostToBluesky: async (track, shareUrl) => {
              const res = await this.auth.postCustomTrackToBluesky({
                trackName: track.name,
                tagline: track.tagline,
                shareUrl,
              });
              return { bskyUrl: res.bskyUrl };
            },
            onRequireSignIn: () => {
              this.openAuthDialog();
            },
          });
          this.trackForge = studio;
          return studio;
        })
        .catch((err) => {
          this.trackForgeLoadPromise = null;
          throw err;
        });
    }
    return this.trackForgeLoadPromise;
  }

  private ensureControlsCtrl(): Promise<ControlsDialogController> {
    if (this.controlsCtrl) return Promise.resolve(this.controlsCtrl);
    if (!this.controlsLoadPromise) {
      this.controlsLoadPromise = import('./ui/controlsDialog')
        .then(({ ControlsDialogController }) => {
          const ctrl = new ControlsDialogController(
            this.controlsBody,
            this.input.getBindings(),
            this.settings,
            this.getDualSenseStatus(),
            {
              onChangeBindings: (next) => {
                this.input.setBindings(next);
                this.hud.setControlHints(next, this.input.getPrimaryGamepad());
              },
              onUpdateSettings: (patch) => this.updateSettings(patch),
              onCaptureStateChange: (capturing) => {
                this.input.setSuspendedForRemap(capturing);
                this.gamepadNav.setSuspended(capturing);
              },
              onConnectDualSense: () => void this.handleConnectDualSense(),
              onPlayHapticDemo: (cue) => {
                void this.ensureHaptics().then((h) => h.playDemoCue(cue, this.settings));
              },
            },
          );
          this.controlsCtrl = ctrl;
          return ctrl;
        })
        .catch((err) => {
          this.controlsLoadPromise = null;
          throw err;
        });
    }
    return this.controlsLoadPromise;
  }

  private ensureP2PSession(): Promise<P2PRaceSession> {
    if (this.p2p) return Promise.resolve(this.p2p);
    if (!this.p2pLoadPromise) {
      this.p2pLoadPromise = Promise.all([
        import('./net/p2pSession'),
        import('./net/remoteInterpolator'),
      ])
        .then(([{ P2PRaceSession }, { RemoteCarInterpolator }]) => {
          this.remoteInterpolator = new RemoteCarInterpolator();
          const session = new P2PRaceSession(
            this.auth,
            {
              onStateChange: () => {
                if (this.p2pDialog.open) {
                  this.refreshP2PDialog();
                } else if (this.mode === 'menu') {
                  this.refreshMenu();
                }
              },
              onRaceStart: (payload, localSlot) => {
                void this.launchOnlineP2PRace(payload, localSlot);
              },
              onTelemetry: (packet) => {
                this.p2pTelemetryRxCount++;
                this.remoteInterpolator?.pushPacket(packet, performance.now());
              },
              onBump: (evt) => {
                this.sim?.applyRemoteBump(evt.fromSlot, evt.dVa, evt.dVr, evt.dYaw, evt.hitMag);
              },
              onFinishReport: (slot, finishTimeMs, bestLapMs) => {
                this.sim?.applyRemoteFinish(slot, finishTimeMs, bestLapMs);
              },
              onPeerDisconnected: (peer) => {
                this.remoteInterpolator?.removeSlot(peer.slot);
                if (this.sim && this.mode === 'race') {
                  this.sim.handOffRemotePeerToAi(peer.slot);
                  this.setLapToast(`@${peer.handle} DISCONNECTED · AI TOOK OVER`, 'info', 5500);
                }
              },
              onReturnLobby: () => {
                if (this.mode === 'race') this.returnToMenu();
                this.openP2PDialog();
              },
            },
            {
              endpoints: this.injectedEndpoints,
              iceServers: this.injectedEndpoints?.iceServers,
            },
          );
          this.p2p = session;
          return session;
        })
        .catch((err) => {
          this.p2pLoadPromise = null;
          throw err;
        });
    }
    return this.p2pLoadPromise;
  }

  private handleGamepadPauseToggle(): void {
    if (this.mode === 'race') {
      this.togglePause(false);
      return;
    }
    const openDialog = [
      this.controlsDialog,
      this.settingsDialog,
      this.trackPickerDialog,
      this.carPickerDialog,
      this.ghostDialog,
      this.authDialog,
      this.p2pDialog,
    ].find((d) => d.open);
    if (openDialog) {
      openDialog.close();
    } else {
      this.openSettings();
    }
  }

  private async initAtprotoServices(): Promise<void> {
    const session = await this.auth.init().catch(() => null);
    if (session) {
      this.statusBanner = `SIGNED IN AS @${session.handle} · SOVEREIGN PDS READY`;
      let storedRaceUri: string | null = null;
      try {
        storedRaceUri = sessionStorage.getItem('bsc_pending_race_uri_v1');
        if (storedRaceUri) sessionStorage.removeItem('bsc_pending_race_uri_v1');
      } catch {
        // ignore
      }
      const uri = this.pendingRaceAtUri ?? storedRaceUri;
      if (uri) {
        this.pendingRaceAtUri = null;
        void this.joinP2PInput(uri);
      }
    }
    if (this.mode === 'menu') this.refreshMenu();

    // Connect 100% client-side directly to Bluesky Jetstream filtered strictly to our lap lexicon!
    let jetstreamRefreshTimer: number | null = null;
    this.leaderboard.subscribeLive((ev) => {
      if (ev.type === 'connected' || ev.type === 'disconnected') {
        if (this.mode === 'menu') this.refreshMenu();
        if (this.ghostDialog.open) void this.refreshGhostDialog();
      } else if (
        (ev.type === 'lap_upsert' || ev.type === 'lap_delete') &&
        this.ghostDialog.open &&
        this.leaderboardScope !== 'local' &&
        (!ev.trackId || ev.trackId === this.leaderboardTrackFilter)
      ) {
        if (jetstreamRefreshTimer === null) {
          jetstreamRefreshTimer = window.setTimeout(() => {
            jetstreamRefreshTimer = null;
            if (this.ghostDialog.open) void this.refreshGhostDialog();
          }, 500);
        }
      }
    });
  }

  private setupDialogs(): void {
    // Fallback click-outside dismissal for browsers without native closedby="any"
    if (typeof HTMLDialogElement !== 'undefined' && !('closedBy' in HTMLDialogElement.prototype)) {
      bindDialogLightDismiss(this.settingsDialog);
      bindDialogLightDismiss(this.controlsDialog);
      bindDialogLightDismiss(this.ghostDialog);
      bindDialogLightDismiss(this.authDialog);
    }

    this.pauseDialog.addEventListener('close', () => {
      const choice = this.pauseDialog.returnValue;
      this.pauseDialog.returnValue = '';
      if (choice === 'restart') {
        this.paused = false;
        this.input.markMenuTransition();
        this.restartCurrentRace();
      } else if (choice === 'forge') {
        const activeTr = this.sim?.config.track;
        void this.openTrackForge(activeTr?.isCustom ? activeTr : undefined);
      } else if (choice === 'controls') {
        void this.openControls('gamepad', 'pause');
      } else if (choice === 'settings') {
        this.openSettings();
      } else if (choice === 'menu') {
        this.paused = false;
        this.returnToMenu();
      } else {
        this.paused = false;
        this.input.markMenuTransition();
        this.syncTouchControlsVisibility();
      }
    });

    this.controlsDialog.addEventListener('close', () => {
      this.controlsDialog.returnValue = '';
      this.controlsCtrl?.close();
      const ret = this.controlsReturnTo;
      this.controlsReturnTo = 'none';
      if (ret === 'settings') {
        this.openSettings();
      } else if (ret === 'pause' && this.mode === 'race' && this.paused) {
        this.pauseDialog.showModal();
      }
    });

    this.settingsDialog.addEventListener('close', () => {
      const choice = this.settingsDialog.returnValue;
      this.settingsDialog.returnValue = '';
      if (choice === 'open-controls') return;
      if (this.mode === 'race' && this.paused && !this.controlsDialog.open) {
        this.pauseDialog.showModal();
      }
    });

    this.ghostDialog.addEventListener('close', () => {
      this.ghostDialog.returnValue = '';
      if (this.mode === 'race' && this.paused && !this.pauseDialog.open) {
        this.paused = false;
        this.syncTouchControlsVisibility();
      }
    });

    this.authDialog.addEventListener('close', () => {
      this.authDialog.returnValue = '';
      if (this.mode === 'menu') this.refreshMenu();
    });

    this.p2pDialog.addEventListener('close', () => {
      this.p2pDialog.returnValue = '';
      if (this.mode === 'menu') this.refreshMenu();
    });
  }

  private async checkUrlHash(): Promise<void> {
    const hash = window.location.hash;
    const trackTarget = extractTrackTargetFromHash(hash);
    if (trackTarget) {
      await this.handleTrackUrlHash(hash);
      return;
    }

    if (/(?:^|[#&])race=/.test(hash)) {
      const { extractRaceInviteFromHash } = await import('./net/protocol');
      const raceInvite = extractRaceInviteFromHash(hash);
      if (raceInvite) {
        await this.handleRaceInviteUrlHash(raceInvite);
        return;
      }
    }

    const target = extractGhostTargetFromHash(hash);
    if (!target) return;
    await this.handleGhostUrlHash(target);
  }

  private async handleTrackUrlHash(hash: string): Promise<void> {
    try {
      const importedTrack = await this.trackHub.importTrackFromInput(hash);
      this.selectedTrackId = importedTrack.id;
      this.selectedCupId = CUSTOM_TRACK_CUP_ID;
      this.leaderboardTrackFilter = importedTrack.id;
      if (this.gameMode === 'championship') this.gameMode = 'quick-race';
      this.statusBanner = `🛠️ Loaded custom forged circuit "${importedTrack.name}"${
        importedTrack.authorHandle ? ` by @${importedTrack.authorHandle}` : ''
      } — hit START RACE!`;
      this.refreshMenu();
    } catch (err) {
      this.statusBanner = `Could not load shared track: ${err instanceof Error ? err.message : String(err)}`;
      this.refreshMenu();
    }
  }

  private async handleRaceInviteUrlHash(raceInvite: {
    kind: 'aturi' | 'code';
    value: string;
  }): Promise<void> {
    this.gameMode = 'online-p2p';
    if (raceInvite.kind === 'aturi' && !this.auth.isSignedIn()) {
      this.pendingRaceAtUri = raceInvite.value;
      try {
        sessionStorage.setItem('bsc_pending_race_uri_v1', raceInvite.value);
      } catch {
        // ignore
      }
      this.statusBanner = 'Sign in with Bluesky to auto-join the live #race=at://... P2P lobby!';
      this.refreshMenu();
      return;
    }
    const res = await this.joinP2PInput(raceInvite.value);
    if (!res.ok) {
      this.statusBanner = `Live race invite failed: ${res.message}`;
      this.refreshMenu();
    }
  }

  private async handleGhostUrlHash(target: {
    kind: 'aturi' | 'proof' | 'code';
    value: string;
  }): Promise<void> {
    try {
      const imported =
        target.kind === 'aturi'
          ? await this.leaderboard.importAtUriGhost(target.value)
          : target.kind === 'proof'
            ? await this.leaderboard.importInputProofCode(target.value)
            : await this.leaderboard.importGhostCode(target.value);

      const { ghost, record } = imported;
      this.importedGhost = ghost;
      this.latestGhostCode = record.ghostCode ?? (target.kind === 'code' ? target.value : null);
      const matchedTrack = ALL_TRACKS.find((t) => t.id === ghost.trackId);
      if (matchedTrack) {
        this.selectedTrackId = matchedTrack.id;
        this.selectedCupId = matchedTrack.cupId;
      }
      this.leaderboardTrackFilter = this.selectedTrackId;
      this.gameMode = 'time-attack';
      this.ghostTarget = 'custom';
      const sourceLabel =
        target.kind === 'aturi'
          ? record.replayVerified
            ? 'SIM-VERIFIED ATPROTO GHOST'
            : 'ATPROTO PDS GHOST'
          : target.kind === 'proof'
            ? 'SIM-VERIFIED BSC2 PROOF'
            : 'SHARED GHOST';
      this.statusBanner = `LOADED ${sourceLabel}: ${ghost.handle} (${formatLapTime(ghost.lapMs)}) · READY IN TIME ATTACK!`;
      if (this.mode === 'race') {
        this.sound?.stopRaceAudio();
        this.haptics?.stopAll();
        this.mode = 'menu';
        this.paused = false;
        this.sim = null;
        this.hud.hide();
        this.menuLayer.classList.remove('hidden');
      }
      this.refreshMenu();
    } catch (err) {
      this.statusBanner = `Ghost link invalid: ${err instanceof Error ? err.message : 'corrupted code'}`;
      if (this.mode === 'menu') this.refreshMenu();
    }
  }

  private applyAspectPreset(): void {
    const winW = window.innerWidth;
    const winH = window.innerHeight;
    let targetW = winW;
    let targetH = winH;

    if (this.settings.aspectPreset !== 'auto') {
      const [rw, rh] = this.settings.aspectPreset.split(':').map(Number);
      const desiredRatio = rw / rh;
      const winRatio = winW / Math.max(1, winH);
      if (winRatio > desiredRatio) {
        targetH = winH;
        targetW = Math.floor(winH * desiredRatio);
      } else {
        targetW = winW;
        targetH = Math.floor(winW / desiredRatio);
      }
      this.viewportFrame.classList.add('constrained');
    } else {
      this.viewportFrame.classList.remove('constrained');
    }

    this.viewportFrame.style.width = `${targetW}px`;
    this.viewportFrame.style.height = `${targetH}px`;
    this.renderer.resize(targetW, targetH);
  }

  private updateSettings(patch: Partial<GameSettings>): void {
    this.settings = { ...this.settings, ...patch };
    saveSettings(this.settings);
    this.sound?.applySettings(this.settings);
    if (
      ('hapticsEnabled' in patch && !this.settings.hapticsEnabled) ||
      ('triggerResistanceIntensity' in patch &&
        (this.settings.triggerResistanceIntensity ?? 0.55) <= 0.01)
    ) {
      if (!this.settings.hapticsEnabled) {
        this.haptics?.stopAll();
      } else {
        void this.haptics?.dualsense.releaseTriggers();
      }
    }
    if ('atprotoRelayUrl' in patch) {
      this.leaderboard.setRelayUrl(this.settings.atprotoRelayUrl);
    }
    if ('refereeUrl' in patch) {
      const eff = this.getEffectiveRefereeUrl();
      this.leaderboard.setTrustedRefereeUrl(eff);
      this.telemetry.setEndpoint(eff);
    }
    if ('cameraMode' in patch && patch.cameraMode) {
      this.playerCameraModes[0] = patch.cameraMode;
    }
    if ('aspectPreset' in patch) {
      this.applyAspectPreset();
    }
    if ('touchControls' in patch) {
      this.syncTouchControlsVisibility();
    }
    if ('raceCc' in patch && this.p2p?.getRole() === 'host') {
      this.p2p.updateLobbyConfig({ raceCc: this.settings.raceCc });
    }
    if (this.mode === 'menu') {
      this.refreshMenu();
    }
  }

  private renderWebglFallback(reason: string): void {
    this.menuLayer.classList.remove('hidden');
    this.menuLayer.innerHTML = `
      <div class="webgl-fallback-overlay" role="alert">
        <div class="webgl-fallback-card">
          <div class="logo-kicker">BLUE SKY CIRCUIT</div>
          <h1>WEBGL REQUIRED</h1>
          <p>Your browser couldn't start a 3D WebGL graphics context. Blue Sky Circuit needs WebGL / hardware acceleration enabled to render tracks and cars.</p>
          <p>In Chrome or Firefox, make sure <strong>Use graphics acceleration when available</strong> is enabled in browser settings, then reload.</p>
          <code>${reason.replace(/[<>&"']/g, '')}</code>
          <button type="button" class="btn btn-primary" data-reload-webgl>RELOAD GAME</button>
        </div>
      </div>
    `;
    this.menuLayer.querySelector('[data-reload-webgl]')?.addEventListener('click', () => {
      window.location.reload();
    });
  }

  private shouldShowTouchControls(): boolean {
    if (this.mode !== 'race' || this.inXR || this.finishHandled || this.replayInspect) return false;
    if (this.sim && (this.sim.humanCars.length > 1 || this.sim.phase === 'finished')) return false;
    if (this.settings.touchControls === 'on') return true;
    if (this.settings.touchControls === 'off') return false;
    return isCoarsePointerDevice();
  }

  private syncTouchControlsVisibility(): void {
    const visible = this.shouldShowTouchControls() && !this.paused;
    if (!visible) {
      this.touchControls?.setVisible(false);
      return;
    }
    if (this.touchControls) {
      this.touchControls.setVisible(true);
    } else {
      void this.ensureTouchControls().then((overlay) => {
        overlay.setVisible(this.shouldShowTouchControls() && !this.paused);
      });
    }
  }

  private ensureValidChampSelection(): void {
    if (this.gameMode !== 'championship') return;
    if (!this.saveData.unlockedTrackIds.includes(this.selectedTrackId)) {
      this.selectedTrackId = this.saveData.unlockedTrackIds[0] ?? ALL_TRACKS[0].id;
    }
    const selTrack = ALL_TRACKS.find((t) => t.id === this.selectedTrackId);
    if (selTrack) this.selectedCupId = selTrack.cupId;
    if (!this.saveData.unlockedCarIds.includes(this.selectedCarId)) {
      this.selectedCarId = this.saveData.unlockedCarIds[0] ?? PROGRESS_CARS[0].id;
    }
  }

  private activeDriverHandle(): string {
    return this.auth.getSession()?.handle || this.settings.playerTag || 'YOU';
  }

  private getAllAvailableTracks() {
    return [...ALL_TRACKS, ...this.trackHub.getAllCustomTracks()];
  }

  private resolveTrackById(trackId: string) {
    return (
      ALL_TRACKS.find((t) => t.id === trackId) ??
      this.trackHub.getAllCustomTracks().find((t) => t.id === trackId) ??
      ALL_TRACKS[0]
    );
  }

  private async openTrackForge(
    track?: ReturnType<BlueSkyCircuitApp['resolveTrackById']>,
  ): Promise<void> {
    if (this.trackPickerDialog.open) this.trackPickerDialog.close();
    const studio = await this.ensureTrackForge();
    studio.openWithTrack(track ?? null);
    if (!this.trackForgeDialog.open) this.trackForgeDialog.showModal();
  }

  private refreshMenu(): void {
    this.ensureValidChampSelection();
    const allTracks = this.getAllAvailableTracks();
    const track = this.resolveTrackById(this.selectedTrackId);
    const car = ALL_CARS.find((c) => c.id === this.selectedCarId) ?? PROGRESS_CARS[0];
    this.renderer.setMenuShowcase(car, track);
    renderMainMenu(
      this.menuLayer,
      {
        activeMode: this.gameMode,
        cups: TRACK_CUPS,
        selectedCupId: this.selectedCupId,
        tracks: allTracks,
        allCars: ALL_CARS,
        progressCars: PROGRESS_CARS,
        carClassFilter: this.carClassFilter,
        selectedTrackId: this.selectedTrackId,
        selectedCarId: this.selectedCarId,
        splitCarIds: this.splitCarIds,
        splitAiCount: this.splitAiCount,
        ghostTarget: this.ghostTarget,
        importedGhost: this.importedGhost,
        settings: this.settings,
        saveData: this.saveData,
        bestRecords: this.bestRecords,
        vrSupported: this.vrSupported,
        dualsenseStatus: this.getDualSenseStatus(),
        atprotoSession: this.auth.getSession(),
        jetstreamConnected: this.leaderboard.getSyncStatus().jetstreamConnected,
        p2pSnapshot: this.getP2PSnapshot(),
        p2pAiCount: this.p2pAiCount,
        p2pLaps: this.p2pLaps,
        p2pNoContact: this.p2pNoContact,
        dailyChallenge: this.dailyChallenge,
        statusBanner: this.statusBanner,
      },
      {
        onSelectMode: (mode) => {
          this.gameMode = mode;
          this.statusBanner = null;
          this.refreshMenu();
        },
        onStartDailyChallenge: () => {
          if (!this.dailyChallenge) return;
          this.gameMode = 'time-attack';
          this.selectedTrackId = this.dailyChallenge.track.id;
          this.selectedCupId = this.dailyChallenge.track.cupId;
          this.selectedCarId = this.dailyChallenge.car.id;
          this.leaderboardTrackFilter = this.dailyChallenge.track.id;
          void this.launchRaceForCurrentSelection({ dailyAnchor: this.dailyChallenge.anchor });
        },
        onOpenTrackPicker: () => this.openTrackPickerDialog(),
        onOpenCarPicker: () => this.openCarPickerDialog(),
        onOpenTrackForge: () => {
          const cur = this.resolveTrackById(this.selectedTrackId);
          void this.openTrackForge(cur.isCustom ? cur : undefined);
        },
        onSelectSplitCar: (slot, carId) => {
          this.splitCarIds[slot] = carId;
          if (slot === 0) this.selectedCarId = carId;
          this.refreshMenu();
        },
        onChangeSplitAi: (count) => {
          this.splitAiCount = count;
          this.refreshMenu();
        },
        onSelectGhostTarget: (target) => {
          this.ghostTarget = target;
          this.refreshMenu();
        },
        onChangeP2PAi: (count) => {
          this.p2pAiCount = count;
          if (this.p2p?.getRole() === 'host') this.p2p.updateLobbyConfig({ aiCount: count });
          this.refreshMenu();
        },
        onChangeP2PLaps: (laps) => {
          this.p2pLaps = laps;
          if (this.p2p?.getRole() === 'host') this.p2p.updateLobbyConfig({ laps });
          this.refreshMenu();
        },
        onChangeP2PNoContact: (noContact) => {
          this.p2pNoContact = noContact;
          if (this.p2p?.getRole() === 'host') this.p2p.updateLobbyConfig({ noContact });
          this.refreshMenu();
        },
        onHostP2PAtproto: () => void this.hostP2PAtproto(),
        onHostP2PManual: () => void this.hostP2PManual(),
        onJoinP2PInput: (raw) => this.joinP2PInput(raw),
        onOpenP2PDialog: () => this.openP2PDialog(),
        onStartRace: () => void this.startSelectedMode(),
        onOpenSettings: () => this.openSettings(),
        onOpenControls: () => void this.openControls('gamepad', 'none'),
        onOpenGhostDialog: () => void this.openGhostDialog(),
        onOpenAuthDialog: () => this.openAuthDialog(),
        onEnterVR: () => void this.handleEnterVR(),
        onConnectDualSense: () => void this.handleConnectDualSense(),
        onUpdateSettings: (patch) => this.updateSettings(patch),
      },
    );
  }

  private queueTrackThumbnails(): void {
    if (this.trackThumbQueueRaf) {
      cancelAnimationFrame(this.trackThumbQueueRaf);
      this.trackThumbQueueRaf = 0;
    }
    const pending = Array.from(
      this.trackPickerBody.querySelectorAll<HTMLImageElement>(
        'img[data-track-thumb]:not(.is-ready)',
      ),
    );
    if (pending.length === 0) return;

    const trackMap = new Map(this.getAllAvailableTracks().map((t) => [t.id, t]));
    const renderBatch = () => {
      this.trackThumbQueueRaf = 0;
      if (!this.trackPickerDialog.open) return;
      let renderedThisFrame = 0;
      while (pending.length > 0 && renderedThisFrame < 6) {
        const img = pending.shift()!;
        if (!img.isConnected) continue;
        const trackId = img.dataset.trackThumb;
        const tr = trackId ? trackMap.get(trackId) : undefined;
        if (!tr) continue;
        const url = renderTrackThumbnail(tr);
        if (!url) continue;
        img.src = url;
        img.classList.add('is-ready');
        renderedThisFrame++;
      }
      if (pending.length > 0) {
        this.trackThumbQueueRaf = requestAnimationFrame(renderBatch);
      }
    };
    this.trackThumbQueueRaf = requestAnimationFrame(renderBatch);
  }

  private openTrackPickerDialog(): void {
    const render = () => {
      const customTracks = this.trackHub.getAllCustomTracks();
      renderTrackPickerDialog(
        this.trackPickerBody,
        {
          activeMode: this.gameMode,
          cups: TRACK_CUPS,
          selectedCupId: this.selectedCupId,
          surfaceFilter: this.trackSurfaceFilter,
          tracks: ALL_TRACKS,
          customTracks,
          communityStatus: this.trackHub.getStatus(),
          selectedTrackId: this.selectedTrackId,
          saveData: this.saveData,
          bestRecords: this.bestRecords,
          getTrackThumbnail: (trackId) => getCachedTrackThumbnail(trackId),
        },
        {
          onSelectCup: (cupId) => {
            this.trackSurfaceFilter = 'ALL';
            this.selectedCupId = cupId;
            if (cupId === CUSTOM_TRACK_CUP_ID) {
              const firstCustom = this.trackHub.getAllCustomTracks()[0];
              if (firstCustom) {
                this.selectedTrackId = firstCustom.id;
                this.leaderboardTrackFilter = firstCustom.id;
              }
              if (!this.trackHub.getStatus().lastSyncMs) {
                void this.trackHub.syncCommunityTracks().then(() => {
                  if (this.trackPickerDialog.open) render();
                });
              }
            } else {
              const cTracks = getTracksForCup(cupId);
              const pick =
                this.gameMode === 'championship'
                  ? (cTracks.find((t) => this.saveData.unlockedTrackIds.includes(t.id)) ??
                    cTracks[0])
                  : cTracks[0];
              if (pick) {
                this.selectedTrackId = pick.id;
                this.leaderboardTrackFilter = pick.id;
                if (this.p2p?.getRole() === 'host')
                  this.p2p.updateLobbyConfig({ trackId: pick.id });
              }
            }
            render();
            this.refreshMenu();
          },
          onSelectSurfaceFilter: (filter) => {
            this.trackSurfaceFilter = filter;
            render();
          },
          onSelectTrack: (trackId) => {
            this.selectedTrackId = trackId;
            const tr = this.resolveTrackById(trackId);
            if (tr) this.selectedCupId = tr.cupId;
            this.leaderboardTrackFilter = trackId;
            if (this.p2p?.getRole() === 'host') this.p2p.updateLobbyConfig({ trackId });
            if (this.trackPickerDialog.open) this.trackPickerDialog.close();
            this.refreshMenu();
          },
          onPreviewTrack: (trackId) => {
            const previewTrack = this.resolveTrackById(trackId);
            const activeCar = ALL_CARS.find((c) => c.id === this.selectedCarId) ?? PROGRESS_CARS[0];
            if (previewTrack && this.mode === 'menu') {
              this.renderer.setMenuShowcase(activeCar, previewTrack);
            }
          },
          onOpenTrackForge: (track) => {
            void this.openTrackForge(track);
          },
          onDeleteCustomTrack: (trackId) => {
            this.trackHub.deleteLocalTrack(trackId);
            if (this.selectedTrackId === trackId) {
              this.selectedTrackId = ALL_TRACKS[0].id;
            }
            render();
            this.refreshMenu();
          },
          onImportCustomTrack: async (raw) => {
            try {
              const tr = await this.trackHub.importTrackFromInput(raw);
              this.selectedTrackId = tr.id;
              this.selectedCupId = CUSTOM_TRACK_CUP_ID;
              this.leaderboardTrackFilter = tr.id;
              render();
              this.refreshMenu();
              return { ok: true, message: `Imported "${tr.name}" (${tr.id}) — ready to race!` };
            } catch (err) {
              return { ok: false, message: err instanceof Error ? err.message : 'Import failed' };
            }
          },
          onSyncCommunityTracks: async () => {
            render();
            await this.trackHub.syncCommunityTracks();
            if (this.trackPickerDialog.open) render();
          },
        },
      );
      this.queueTrackThumbnails();
    };
    if (!this.trackPickerDialog.open) this.trackPickerDialog.showModal();
    render();
  }

  private queueGarageThumbnails(): void {
    if (this.carThumbQueueRaf) {
      cancelAnimationFrame(this.carThumbQueueRaf);
      this.carThumbQueueRaf = 0;
    }
    const pending = Array.from(
      this.carPickerBody.querySelectorAll<HTMLImageElement>('img[data-car-thumb]:not(.is-ready)'),
    );
    if (pending.length === 0) return;

    const specMap = new Map(ALL_CARS.map((c) => [c.id, c]));
    let retries = 0;
    const renderBatch = () => {
      this.carThumbQueueRaf = 0;
      if (!this.carPickerDialog.open) return;
      let renderedThisFrame = 0;
      let stalledThisFrame = false;
      while (pending.length > 0 && renderedThisFrame < 4) {
        const img = pending[0];
        if (!img.isConnected) {
          pending.shift();
          continue;
        }
        const carId = img.dataset.carThumb;
        const spec = carId ? specMap.get(carId) : undefined;
        if (!spec) {
          pending.shift();
          continue;
        }
        const url = this.renderer.renderCarThumbnail(spec);
        if (!url) {
          // Transient WebGL context loss/restore — retry next animation frame
          stalledThisFrame = true;
          break;
        }
        pending.shift();
        img.src = url;
        img.classList.add('is-ready');
        renderedThisFrame++;
      }
      if (pending.length > 0 && (!stalledThisFrame || ++retries < 180)) {
        this.carThumbQueueRaf = requestAnimationFrame(renderBatch);
      }
    };
    this.carThumbQueueRaf = requestAnimationFrame(renderBatch);
  }

  private openCarPickerDialog(): void {
    const render = () => {
      const activeTrack = this.resolveTrackById(this.selectedTrackId);
      const activeRaceCc: RaceCc =
        this.gameMode === 'time-attack'
          ? CANONICAL_TIME_ATTACK_CC
          : sanitizeRaceCc(this.settings.raceCc);
      renderCarPickerDialog(
        this.carPickerBody,
        {
          activeMode: this.gameMode,
          allCars: ALL_CARS,
          progressCars: PROGRESS_CARS,
          carClassFilter: this.carClassFilter,
          activeRaceCc,
          selectedCarId: this.selectedCarId,
          activeTrack,
          speedUnit: this.settings.speedUnit,
          saveData: this.saveData,
          getCarThumbnail: (carId) => this.renderer.getCachedCarThumbnail(carId),
        },
        {
          onSelectCarClassFilter: (filter) => {
            this.carClassFilter = filter;
            render();
          },
          onPreviewCar: (carId) => {
            const spec = ALL_CARS.find((c) => c.id === carId);
            if (spec) this.renderer.setMenuShowcase(spec, activeTrack);
          },
          onSelectCar: (carId) => {
            this.selectedCarId = carId;
            if (this.p2p?.isActive()) this.p2p.updateLocalCar(carId);
            if (this.carPickerDialog.open) this.carPickerDialog.close();
            this.refreshMenu();
          },
        },
      );
      this.queueGarageThumbnails();
    };
    if (!this.carPickerDialog.open) this.carPickerDialog.showModal();
    render();
  }

  private openAuthDialog(): void {
    const render = () => {
      renderAuthDialog(
        this.authBody,
        {
          session: this.auth.getSession(),
          oauthAvail: this.auth.isOAuthAvailable(),
          autoPublishLaps: this.settings.autoPublishLaps,
        },
        {
          onOAuthSignIn: async (handle) => {
            await this.auth.signInWithOAuth(handle);
          },
          onAppPassSignIn: async (handle, appPass, remember) => {
            const info = await this.auth.signInWithAppPassword(handle, appPass, remember);
            this.statusBanner = `SIGNED IN AS @${info.handle} · SOVEREIGN PDS CONNECTED`;
            render();
            if (this.mode === 'menu') this.refreshMenu();
            if (this.ghostDialog.open) void this.refreshGhostDialog();
            if (this.pendingRaceAtUri) {
              const uri = this.pendingRaceAtUri;
              this.pendingRaceAtUri = null;
              if (this.authDialog.open) this.authDialog.close();
              void this.joinP2PInput(uri);
            }
          },
          onSignOut: async () => {
            await this.auth.signOut();
            this.statusBanner = 'Signed out of Bluesky / ATProto';
            render();
            if (this.mode === 'menu') this.refreshMenu();
            if (this.ghostDialog.open) void this.refreshGhostDialog();
          },
          onToggleAutoPublish: (val) => {
            this.updateSettings({ autoPublishLaps: val });
          },
        },
      );
    };
    render();
    if (!this.authDialog.open) {
      this.authDialog.showModal();
    }
  }

  private async handleEnterVR(): Promise<void> {
    if (this.mode === 'menu') {
      await this.startSelectedMode();
    }
    await this.renderer.webxr.enterVR();
  }

  private async startSelectedMode(): Promise<void> {
    this.statusBanner = null;
    if (this.gameMode === 'online-p2p') {
      if (this.p2p?.isActive()) {
        this.openP2PDialog();
      } else if (this.auth.isSignedIn()) {
        await this.hostP2PAtproto();
      } else {
        await this.hostP2PManual();
      }
      return;
    }
    if (this.gameMode === 'championship') {
      this.ensureValidChampSelection();
      const cup = TRACK_CUPS.find((c) => c.id === this.selectedCupId) ?? TRACK_CUPS[0];
      const cupTracks = getTracksForCup(cup.id);
      this.championship = createChampionshipSession(
        cup.id,
        cup.name,
        cupTracks,
        this.selectedCarId,
        this.activeDriverHandle(),
      );
      this.selectedTrackId = this.championship.trackIds[0];
    } else {
      this.championship = null;
    }
    await this.launchRaceForCurrentSelection();
  }

  private openP2PDialog(): void {
    this.refreshP2PDialog(true);
    if (!this.p2pDialog.open) {
      this.p2pDialog.showModal();
    }
  }

  private buildP2PLobbyRenderKey(snapshot: P2PSessionSnapshot): string {
    const authDid = this.auth.getSession()?.did ?? '';
    const peersKey = snapshot.peers
      .map(
        (p) =>
          `${p.slot}:${p.did ?? ''}:${p.handle}:${p.carId}:${p.connected ? 1 : 0}:${p.ready ? 1 : 0}:${p.isHost ? 1 : 0}`,
      )
      .join('|');
    const c = snapshot.config;
    return [
      snapshot.role,
      snapshot.roomId,
      snapshot.lobbyUri ?? '',
      snapshot.inviteUrl ?? '',
      snapshot.manualOfferCode ?? '',
      snapshot.manualAnswerCode ?? '',
      snapshot.signalingState,
      snapshot.iceWarning ?? '',
      `${c.trackId}:${c.laps}:${c.aiCount}:${c.difficulty}:${c.raceCc}:${c.noContact ? 1 : 0}`,
      this.selectedCarId,
      authDid,
      peersKey,
    ].join('||');
  }

  private refreshP2PDialog(force = false): void {
    const snapshot = this.getP2PSnapshot();
    const renderKey = this.buildP2PLobbyRenderKey(snapshot);
    if (!force && renderKey === this.lastP2PLobbyRenderKey) {
      // Patch live ping RTT values in place so 2s pings never detach lobby buttons or steal focus!
      for (const p of snapshot.peers) {
        const cell = this.p2pBody.querySelector<HTMLElement>(`[data-peer-rtt="${p.slot}"]`);
        if (!cell) continue;
        const isMe = p.slot === snapshot.localSlot;
        cell.textContent = p.isHost && isMe ? 'LOCAL' : p.connected ? `${p.rttMs || 1} ms` : '...';
      }
      return;
    }
    this.lastP2PLobbyRenderKey = renderKey;
    renderP2PLobbyDialog(
      this.p2pBody,
      {
        snapshot,
        tracks: ALL_TRACKS,
        cars: ALL_CARS,
        atprotoSession: this.auth.getSession(),
        localCarId: this.selectedCarId,
      },
      {
        onCreateManualSlot: async () => {
          const p2p = await this.ensureP2PSession();
          await p2p.createManualInviteCode({
            trackId: this.selectedTrackId,
            laps: this.p2pLaps,
            aiCount: this.p2pAiCount,
            difficulty: this.settings.difficulty,
            raceCc: this.settings.raceCc,
            noContact: this.p2pNoContact,
            carId: this.selectedCarId,
            handleFallback: this.activeDriverHandle(),
          });
        },
        onAcceptManualAnswer: async (code) => {
          try {
            const p2p = await this.ensureP2PSession();
            await p2p.acceptManualAnswerCode(code);
            return {
              ok: true,
              message: 'Answer accepted — establishing direct WebRTC DataChannel!',
            };
          } catch (err) {
            return {
              ok: false,
              message: err instanceof Error ? err.message : 'Invalid BSCA1 answer code',
            };
          }
        },
        onPostInviteToBluesky: async (inviteUrl) => {
          try {
            const snap = this.getP2PSnapshot();
            const tr = ALL_TRACKS.find((t) => t.id === snap.config.trackId);
            const posted = await this.auth.postRaceInviteToBluesky({
              trackName: tr?.name ?? snap.config.trackId,
              laps: snap.config.laps,
              inviteUrl,
            });
            return { ok: true, message: 'Posted!', bskyUrl: posted.bskyUrl };
          } catch (err) {
            return {
              ok: false,
              message: err instanceof Error ? err.message : 'Failed posting invite',
            };
          }
        },
        onChangeLocalCar: (carId) => {
          this.selectedCarId = carId;
          this.p2p?.updateLocalCar(carId);
        },
        onChangeNoContact: (noContact) => {
          this.p2pNoContact = noContact;
          this.p2p?.updateLobbyConfig({ noContact });
        },
        onToggleReady: () => {
          this.p2p?.toggleLocalReady();
        },
        onStartLiveRace: () => {
          try {
            this.p2p?.startLiveRace();
          } catch (err) {
            this.statusBanner = err instanceof Error ? err.message : 'Could not start P2P race';
            this.refreshP2PDialog();
          }
        },
        onLeaveLobby: async () => {
          await this.p2p?.leave();
          if (this.p2pDialog.open) this.p2pDialog.close();
          if (this.mode === 'menu') this.refreshMenu();
        },
      },
    );
  }

  private async hostP2PAtproto(): Promise<void> {
    if (!this.auth.isSignedIn()) {
      this.statusBanner =
        'Sign in with Bluesky for 1-click ATProto Jetstream lobbies (or use Host Direct Code!).';
      this.refreshMenu();
      this.openAuthDialog();
      return;
    }
    try {
      const p2p = await this.ensureP2PSession();
      this.openP2PDialog();
      await p2p.hostAtprotoLobby({
        trackId: this.selectedTrackId,
        laps: this.p2pLaps,
        aiCount: this.p2pAiCount,
        difficulty: this.settings.difficulty,
        raceCc: this.settings.raceCc,
        noContact: this.p2pNoContact,
        carId: this.selectedCarId,
        handleFallback: this.activeDriverHandle(),
      });
    } catch (err) {
      this.statusBanner = err instanceof Error ? err.message : 'Failed hosting ATProto P2P room';
      if (this.p2pDialog.open) this.p2pDialog.close();
      this.refreshMenu();
    }
  }

  private async hostP2PManual(): Promise<void> {
    try {
      const p2p = await this.ensureP2PSession();
      this.openP2PDialog();
      await p2p.createManualInviteCode({
        trackId: this.selectedTrackId,
        laps: this.p2pLaps,
        aiCount: this.p2pAiCount,
        difficulty: this.settings.difficulty,
        raceCc: this.settings.raceCc,
        noContact: this.p2pNoContact,
        carId: this.selectedCarId,
        handleFallback: this.activeDriverHandle(),
      });
    } catch (err) {
      this.statusBanner =
        err instanceof Error ? err.message : 'Failed generating Direct Invite Code';
      if (this.p2pDialog.open) this.p2pDialog.close();
      this.refreshMenu();
    }
  }

  private async joinP2PInput(rawInput: string): Promise<{ ok: boolean; message: string }> {
    try {
      const trimmed = rawInput.trim();
      const { extractRaceInviteFromHash } = await import('./net/protocol');
      const target = extractRaceInviteFromHash(
        trimmed.includes('#') ? trimmed.slice(trimmed.indexOf('#')) : `#race=${trimmed}`,
      );
      if (!target) {
        return { ok: false, message: 'Paste a #race=at://... invite link or BSCR1:... code.' };
      }

      this.gameMode = 'online-p2p';
      if (target.kind === 'aturi') {
        if (!this.auth.isSignedIn()) {
          this.pendingRaceAtUri = target.value;
          this.openAuthDialog();
          return {
            ok: false,
            message: 'Sign in with Bluesky to join an ATProto at:// live lobby.',
          };
        }
        const p2p = await this.ensureP2PSession();
        this.openP2PDialog();
        await p2p.joinAtprotoLobby(target.value, {
          carId: this.selectedCarId,
          handleFallback: this.activeDriverHandle(),
        });
        return { ok: true, message: 'ATProto WebRTC handshake started!' };
      }

      const p2p = await this.ensureP2PSession();
      this.openP2PDialog();
      await p2p.joinManualOfferCode(target.value, {
        carId: this.selectedCarId,
        handleFallback: this.activeDriverHandle(),
      });
      return { ok: true, message: 'Answer code ready! Send BSCA1:... back to the host.' };
    } catch (err) {
      return { ok: false, message: err instanceof Error ? err.message : 'Failed joining P2P room' };
    }
  }

  private async launchOnlineP2PRace(
    payload: P2PRaceStartPayload,
    localSlot: number,
  ): Promise<void> {
    const [sound, haptics] = await Promise.all([this.ensureSoundEngine(), this.ensureHaptics()]);
    const track = ALL_TRACKS.find((t) => t.id === payload.trackId) ?? ALL_TRACKS[0];
    this.selectedTrackId = track.id;
    this.selectedCupId = track.cupId;
    this.gameMode = 'online-p2p';

    const onlinePeers = payload.peers.map((p) => ({
      slot: p.slot,
      handle: p.handle,
      avatarUrl: p.avatar,
      spec: resolveCarSpecById(p.carId) ?? PROGRESS_CARS[0],
      isLocal: p.slot === localSlot,
    }));
    const localPeer = onlinePeers.find((p) => p.isLocal) ?? onlinePeers[0];

    this.remoteInterpolator?.reset();
    this.p2pTelemetryAccumSec = 0;
    this.p2pTelemetryRxCount = 0;
    this.p2pFinishSent = false;

    this.sim = new RaceSimulation({
      track,
      playerSpec: localPeer.spec,
      allSpecs: PROGRESS_CARS,
      aiCount: payload.aiCount,
      difficulty: payload.difficulty,
      raceCc: sanitizeRaceCc(payload.raceCc),
      laps: payload.laps,
      manualTransmission: this.settings.manualTransmission,
      playerName: localPeer.handle,
      rngSeed: payload.rngSeed,
      onlinePeers,
      noRemoteContact: payload.noContact,
      timeAttack: false,
    });
    // Sync countdown length with host RTT compensation
    this.sim.countdownSec = Math.max(1.8, 2.8 + payload.countdownDelayMs * 0.001);

    this.playerCameraModes = [
      this.settings.cameraMode,
      this.settings.cameraMode,
      this.settings.cameraMode,
      this.settings.cameraMode,
    ];
    this.isNewBestLap = false;
    this.finishHandled = false;
    this.finishUnlocks = undefined;
    this.activeGhost = null;
    this.activeGhostDeltaMs = null;
    this.lapToast = null;
    this.paused = false;
    this.mode = 'race';
    if (this.p2pDialog.open) this.p2pDialog.close();
    this.menuLayer.classList.add('hidden');

    this.ghostRecorder = new GhostRecorder(track.id, localPeer.spec.id, localPeer.handle);
    haptics.reset();
    this.hud.show();
    this.hud.resetForRace(this.sim, this.settings, { championship: null });
    if (this.shouldShowTouchControls()) {
      await this.ensureTouchControls();
    }
    this.syncTouchControlsVisibility();
    this.renderer.loadRace(this.sim);
    this.renderer.setGhostCar(null);
    sound.startRaceAudio(localPeer.spec.engineTimbre, track.theme, this.settings);
    this.srStatus.textContent = `Starting live P2P race on ${track.name} with ${onlinePeers.length} drivers.`;
  }

  private restartCurrentRace(): void {
    if (this.gameMode === 'online-p2p' && this.p2p?.isActive()) {
      if (this.p2p.getRole() === 'host') {
        this.p2p.broadcastReturnLobby();
      } else {
        this.returnToMenu();
        this.openP2PDialog();
      }
      return;
    }
    void this.launchRaceForCurrentSelection();
  }

  private startNextChampionshipRound(): void {
    if (!this.championship || this.championship.completed) {
      this.returnToMenu();
      return;
    }
    this.selectedTrackId =
      this.championship.trackIds[this.championship.currentRound] ?? ALL_TRACKS[0].id;
    this.selectedCarId = this.championship.playerCarId;
    void this.launchRaceForCurrentSelection();
  }

  private async resolveTimeAttackGhost(sim: RaceSimulation): Promise<GhostReplayData | null> {
    if (this.gameMode !== 'time-attack' || this.ghostTarget === 'none') return null;
    const trackId = sim.config.track.id;

    if (
      this.ghostTarget === 'custom' &&
      this.importedGhost &&
      this.importedGhost.trackId === trackId
    ) {
      return this.importedGhost;
    }

    if (this.ghostTarget === 'pb') {
      const best = await this.leaderboard.fetchPersonalBest(trackId);
      if (best?.ghostCode) {
        try {
          return await decodeGhostCode(best.ghostCode);
        } catch {
          // Fall through to silver par ghost if stored code invalid
        }
      }
      return synthesizeParGhost(sim.spline, 'silver', sim.playerCar.spec.id);
    }

    if (
      this.ghostTarget === 'gold' ||
      this.ghostTarget === 'silver' ||
      this.ghostTarget === 'bronze'
    ) {
      return synthesizeParGhost(sim.spline, this.ghostTarget, sim.playerCar.spec.id);
    }

    return null;
  }

  private getEffectiveRefereeUrl(): string {
    return (this.injectedRefereeUrl ?? this.settings.refereeUrl).trim();
  }

  private async launchRaceForCurrentSelection(opts?: { dailyAnchor?: string }): Promise<void> {
    const myLaunchSeq = ++this.launchSeq;
    this.replayInspect = null;
    this.activeRefereeSession = null;
    this.activeRunAnchor = '';
    const track = this.resolveTrackById(this.selectedTrackId);
    const car = ALL_CARS.find((c) => c.id === this.selectedCarId) ?? PROGRESS_CARS[0];
    const isSplit = this.gameMode === 'split-screen';
    const isTA = this.gameMode === 'time-attack';
    const humanCount = isSplit ? (this.settings.splitLayout === '4p-quad' ? 4 : 2) : 1;

    const humanSpecs = isSplit
      ? Array.from({ length: humanCount }, (_, slot) => {
          const cid = this.splitCarIds[slot] ?? PROGRESS_CARS[slot % PROGRESS_CARS.length].id;
          return ALL_CARS.find((c) => c.id === cid) ?? PROGRESS_CARS[0];
        })
      : [car];

    const driverHandle = this.activeDriverHandle();
    const humanNames = isSplit
      ? Array.from({ length: humanCount }, (_, slot) => `P${slot + 1}`)
      : [driverHandle];

    const aiCount = isTA
      ? 0
      : isSplit
        ? this.splitAiCount
        : this.gameMode === 'championship'
          ? 23
          : this.settings.aiCount;
    const activeRaceCc: RaceCc = isTA
      ? CANONICAL_TIME_ATTACK_CC
      : sanitizeRaceCc(this.settings.raceCc);

    const nextSim = new RaceSimulation({
      track,
      playerSpec: humanSpecs[0],
      humanSpecs,
      humanNames,
      allSpecs: PROGRESS_CARS,
      aiCount,
      difficulty: this.settings.difficulty,
      raceCc: activeRaceCc,
      laps: this.settings.lapsOverride > 0 ? this.settings.lapsOverride : track.laps,
      manualTransmission: this.settings.manualTransmission,
      playerName: driverHandle,
      timeAttack: isTA,
    });

    // Resolve any Time Attack ghost + lazy sound/haptics engines BEFORE starting the Referee wall-clock timer
    const [resolvedGhost, sound, haptics] = await Promise.all([
      isTA ? this.resolveTimeAttackGhost(nextSim) : Promise.resolve(null),
      this.ensureSoundEngine(),
      this.ensureHaptics(),
    ]);
    if (myLaunchSeq !== this.launchSeq) return;

    // Bind cryptographic time/pacing anchor into ExecutionChainHasher H_0 right before 3..2..1..GO!
    let nextRefereeSession: RefereeSessionChallenge | null = null;
    let nextAnchor = '';
    if (isTA) {
      if (opts?.dailyAnchor) {
        nextAnchor = opts.dailyAnchor;
      } else {
        const refUrl = this.getEffectiveRefereeUrl();
        if (refUrl) {
          const challenge = await startRefereeSession(refUrl, {
            trackId: track.id,
            carId: car.id,
            did: this.auth.getSession()?.did,
            manualTransmission: this.settings.manualTransmission,
          });
          if (myLaunchSeq !== this.launchSeq) return;
          if (challenge) {
            nextRefereeSession = challenge;
            nextAnchor = challenge.anchor;
          }
        }
      }
    }

    this.sim = nextSim;
    this.activeRefereeSession = nextRefereeSession;
    this.activeRunAnchor = nextAnchor;
    this.playerCameraModes = [
      this.settings.cameraMode,
      this.settings.cameraMode,
      this.settings.cameraMode,
      this.settings.cameraMode,
    ];
    this.isNewBestLap = false;
    this.finishHandled = false;
    this.finishUnlocks = undefined;
    this.activeGhostDeltaMs = null;
    this.lapToast = null;
    this.paused = false;
    this.mode = 'race';
    this.menuLayer.classList.add('hidden');

    this.ghostRecorder = !isSplit ? new GhostRecorder(track.id, car.id, driverHandle) : null;
    this.inputProofRecorder = isTA
      ? new InputProofRecorder(
          track.id,
          car.id,
          driverHandle,
          this.settings.manualTransmission,
          this.activeRunAnchor,
        )
      : null;

    if (isTA && this.activeRefereeSession) {
      this.setLapToast('LIVE REFEREE PACING ACTIVE · COMPLETE UNPAUSED FOR LIVE ★', 'info', 4500);
    } else if (isTA && this.activeRunAnchor.startsWith('drand:')) {
      this.setLapToast(`DAILY CIRCUIT ANCHORED (${this.activeRunAnchor})`, 'info', 4500);
    }

    haptics.reset();
    this.input.markMenuTransition(260);
    this.hud.show();
    this.hud.resetForRace(this.sim, this.settings, { championship: this.championship });
    this.hud.setControlHints(this.input.getBindings(), this.input.getPrimaryGamepad());
    if (this.shouldShowTouchControls()) {
      await this.ensureTouchControls();
    }
    this.syncTouchControlsVisibility();
    this.renderer.loadRace(this.sim);

    this.activeGhost = resolvedGhost;
    if (this.activeGhost) {
      const ghostSpec = ALL_CARS.find((c) => c.id === this.activeGhost!.carId) ?? car;
      this.renderer.setGhostCar(this.activeGhost, ghostSpec.archetype);
    } else {
      this.renderer.setGhostCar(null);
    }

    sound.startRaceAudio(humanSpecs[0].engineTimbre, track.theme, this.settings);
    this.srStatus.textContent = `Starting ${this.gameMode} on ${track.name} in ${humanSpecs[0].name}.`;
  }

  private returnToMenu(): void {
    this.sound?.stopRaceAudio();
    this.haptics?.stopAll();
    this.mode = 'menu';
    this.paused = false;
    this.sim = null;
    this.activeGhost = null;
    this.activeGhostDeltaMs = null;
    this.ghostRecorder = null;
    this.inputProofRecorder = null;
    this.replayInspect = null;
    this.activeRefereeSession = null;
    this.activeRunAnchor = '';
    this.championship = null;
    this.hud.hide();
    this.touchControls?.setVisible(false);
    this.menuLayer.classList.remove('hidden');
    this.bestRecords = loadLocalBestRecords();
    this.refreshMenu();
  }

  private cycleCamera(slot = 0): void {
    const current = this.playerCameraModes[slot] ?? this.settings.cameraMode;
    const idx = CAMERA_CYCLE.indexOf(current);
    const next = CAMERA_CYCLE[(idx + 1) % CAMERA_CYCLE.length];
    this.playerCameraModes[slot] = next;
    if (slot === 0) {
      this.updateSettings({ cameraMode: next });
    }
  }

  private getActiveUiScope(): HTMLElement | null {
    if (this.controlsDialog.open) return this.controlsDialog;
    if (this.settingsDialog.open) return this.settingsDialog;
    if (this.trackPickerDialog.open) return this.trackPickerDialog;
    if (this.carPickerDialog.open) return this.carPickerDialog;
    if (this.ghostDialog.open) return this.ghostDialog;
    if (this.authDialog.open) return this.authDialog;
    if (this.p2pDialog.open) return this.p2pDialog;
    if (this.pauseDialog.open) return this.pauseDialog;
    if (this.mode === 'race' && this.sim?.phase === 'finished') {
      const fin = this.hudLayer.querySelector<HTMLElement>('.hud-finish-overlay:not(.hidden)');
      if (fin) return fin;
    }
    if (this.mode === 'race' && this.replayInspect) {
      const pc = this.hudLayer.querySelector<HTMLElement>('[data-proof-cam]:not(.hidden)');
      if (pc) return pc;
    }
    if (this.mode === 'menu') return this.menuLayer;
    return null;
  }

  private handleGamepadBack(): void {
    if (this.controlsDialog.open) {
      this.controlsDialog.close();
      return;
    }
    if (this.settingsDialog.open) {
      this.settingsDialog.close();
      return;
    }
    if (this.trackPickerDialog.open) {
      this.trackPickerDialog.close();
      return;
    }
    if (this.carPickerDialog.open) {
      this.carPickerDialog.close();
      return;
    }
    if (this.ghostDialog.open) {
      this.ghostDialog.close();
      return;
    }
    if (this.authDialog.open) {
      this.authDialog.close();
      return;
    }
    if (this.p2pDialog.open) {
      this.p2pDialog.close();
      return;
    }
    if (this.pauseDialog.open) {
      this.pauseDialog.close('resume');
      return;
    }
    if (this.mode === 'race' && (this.sim?.phase === 'finished' || this.replayInspect)) {
      this.returnToMenu();
    }
  }

  private openPause(): void {
    if (
      this.mode !== 'race' ||
      this.pauseDialog.open ||
      this.controlsDialog.open ||
      this.settingsDialog.open ||
      this.ghostDialog.open ||
      this.authDialog.open ||
      this.p2pDialog.open
    ) {
      return;
    }
    this.paused = true;
    this.haptics?.stopAll();
    this.syncTouchControlsVisibility();
    if (this.activeRefereeSession) {
      this.activeRefereeSession = null;
      this.setLapToast('PAUSED · LIVE REFEREE STAMP CLEARED (RESTART FOR LIVE ★)', 'info', 5500);
    }
    const pauseForgeBtn = this.pauseDialog.querySelector<HTMLElement>('[data-pause-forge]');
    if (pauseForgeBtn) {
      pauseForgeBtn.classList.toggle('hidden', !this.sim?.config.track.isCustom);
    }
    this.pauseDialog.showModal();
    this.gamepadNav.syncSnapshot();
  }

  private togglePause(viaEscape: boolean): boolean {
    if (this.mode !== 'race') return false;
    const now = performance.now();
    if (!viaEscape && now - this.lastPauseToggleMs < 220) {
      return true;
    }
    if (
      this.controlsDialog.open ||
      this.settingsDialog.open ||
      this.pauseDialog.open ||
      this.ghostDialog.open ||
      this.authDialog.open
    ) {
      if (!viaEscape) {
        this.lastPauseToggleMs = now;
        // Direct unpause via Options / Touchpad / P resumes cleanly even from sub-dialogs without flicker!
        this.paused = false;
        this.controlsReturnTo = 'none';
        if (this.controlsDialog.open) this.controlsDialog.close();
        if (this.settingsDialog.open) this.settingsDialog.close();
        if (this.ghostDialog.open) this.ghostDialog.close();
        if (this.authDialog.open) this.authDialog.close();
        if (this.pauseDialog.open) this.pauseDialog.close('resume');
        this.input.markMenuTransition();
        this.gamepadNav.syncSnapshot();
        this.syncTouchControlsVisibility();
        return true;
      }
      return false;
    }
    this.lastPauseToggleMs = now;
    this.openPause();
    return true;
  }

  private async openControls(
    tab: ControlsDialogTab = 'gamepad',
    returnTo: 'none' | 'pause' | 'settings' = 'none',
  ): Promise<void> {
    this.controlsReturnTo = returnTo;
    void this.ensureHaptics();
    const ctrl = await this.ensureControlsCtrl();
    ctrl.setData(this.input.getBindings(), this.settings, this.getDualSenseStatus());
    ctrl.open(tab);
    if (!this.controlsDialog.open) {
      this.controlsDialog.showModal();
    }
  }

  private async handleConnectDualSense(): Promise<void> {
    const haptics = await this.ensureHaptics();
    const cur = haptics.getDualSenseStatus();
    if (cur.connected) {
      haptics.testDualSenseTriggers(
        this.settings.triggerResistanceIntensity,
        this.settings.hapticsIntensity,
      );
      this.statusBanner = `PS5 ADAPTIVE TRIGGERS ACTIVE (${cur.transport === 'bluetooth' ? 'BT' : 'USB'}) · TEST PULSE SENT`;
      if (this.mode === 'menu') this.refreshMenu();
      return;
    }
    const next = await haptics.connectDualSense(
      this.settings.triggerResistanceIntensity,
      this.settings.hapticsIntensity,
    );
    if (next.connected) {
      this.statusBanner = `PS5 ADAPTIVE TRIGGERS & VCA HAPTICS ENABLED (${next.transport === 'bluetooth' ? 'BT' : 'USB'})`;
    } else if (next.lastError) {
      this.statusBanner = `PS5 TRIGGERS: ${next.lastError}`;
    }
    if (this.mode === 'menu') this.refreshMenu();
    if (this.settingsDialog.open) this.refreshSettingsDialog();
  }

  private refreshSettingsDialog(): void {
    renderSettingsForm(
      this.settingsBody,
      this.settings,
      this.vrSupported,
      (patch) => this.updateSettings(patch),
      {
        status: this.getDualSenseStatus(),
        onConnect: () =>
          void this.ensureHaptics().then((h) =>
            h.connectDualSense(
              this.settings.triggerResistanceIntensity,
              this.settings.hapticsIntensity,
            ),
          ),
        onTest: () =>
          void this.ensureHaptics().then((h) =>
            h.testDualSenseTriggers(
              this.settings.triggerResistanceIntensity,
              this.settings.hapticsIntensity,
            ),
          ),
        onOpenControls: () => {
          if (this.settingsDialog.open) this.settingsDialog.close('open-controls');
          void this.openControls('accessibility', 'settings');
        },
      },
    );
  }

  private openSettings(): void {
    void this.ensureHaptics();
    this.refreshSettingsDialog();
    if (!this.settingsDialog.open) {
      this.settingsDialog.showModal();
    }
  }

  private async openGhostDialog(): Promise<void> {
    if (this.mode === 'race' && !this.paused) {
      this.paused = true;
      this.haptics?.stopAll();
    }
    this.leaderboardTrackFilter = this.sim?.config.track.id ?? this.selectedTrackId;
    if (this.pendingLapSave) {
      // Wait briefly for any just-completed lap save/publish without ever stalling the dialog
      await Promise.race([
        this.pendingLapSave,
        new Promise<void>((resolve) => setTimeout(resolve, 1500)),
      ]);
    }
    await this.refreshGhostDialog();
    if (!this.ghostDialog.open) {
      this.ghostDialog.showModal();
    }
    // Kick off bounded client-side Relay + PDS sync in background (instant IndexedDB render first!)
    if (this.leaderboardScope !== 'local') {
      void this.leaderboard
        .syncGlobalBatch({ followingOnly: this.leaderboardScope === 'following' })
        .then(() => {
          if (this.ghostDialog.open) void this.refreshGhostDialog();
        });
    }
  }

  private async refreshGhostDialog(): Promise<void> {
    const trackId = this.leaderboardTrackFilter;
    const syncStatus = this.leaderboard.getSyncStatus();

    const [records, recordedLocalTrackIds] = await Promise.all([
      this.leaderboardScope === 'local'
        ? this.leaderboard.local.fetchTopRuns(trackId, 30)
        : this.leaderboard.fetchCachedTrackLeaderboard(trackId, {
            limit: 50,
            followingOnly: this.leaderboardScope === 'following',
          }),
      this.leaderboard.local.listRecordedTrackIds(),
    ]);

    const codeForTrack =
      this.latestGhostCode && trackId === (this.sim?.config.track.id ?? this.selectedTrackId)
        ? this.latestGhostCode
        : (records.find((r) => r.ghostCode)?.ghostCode ?? null);

    renderGhostLeaderboardDialog(
      this.ghostBody,
      {
        scope: this.leaderboardScope,
        cups: TRACK_CUPS,
        tracks: this.getAllAvailableTracks(),
        cars: ALL_CARS,
        activeTrackId: trackId,
        records,
        latestGhostCode: codeForTrack,
        syncStatus,
        atprotoSession: this.auth.getSession(),
        publishNotice: this.lastPublishNotice,
        recordedLocalTrackIds,
      },
      {
        onSelectScope: (scope) => {
          this.leaderboardScope = scope;
          void this.refreshGhostDialog();
          if (scope !== 'local') {
            void this.leaderboard
              .syncGlobalBatch({ followingOnly: scope === 'following' })
              .then(() => {
                if (this.ghostDialog.open) void this.refreshGhostDialog();
              });
          }
        },
        onSelectTrackFilter: (tid) => {
          this.leaderboardTrackFilter = tid;
          void this.refreshGhostDialog();
        },
        onSyncMore: (force) => {
          const loadMore = !force && this.leaderboard.getSyncStatus().hasMoreRepos;
          void this.leaderboard
            .syncGlobalBatch({
              loadMore,
              force,
              followingOnly: this.leaderboardScope === 'following',
            })
            .then(() => {
              if (this.ghostDialog.open) void this.refreshGhostDialog();
            });
          void this.refreshGhostDialog();
        },
        onImportGhostOrUri: async (rawInput) => {
          try {
            const trimmed = rawInput.trim();
            const hashTarget = extractGhostTargetFromHash(
              trimmed.includes('#') ? trimmed.slice(trimmed.indexOf('#')) : `#ghost=${trimmed}`,
            );
            const imported =
              hashTarget?.kind === 'aturi' || trimmed.startsWith('at://')
                ? await this.leaderboard.importAtUriGhost(
                    hashTarget?.kind === 'aturi' ? hashTarget.value : trimmed,
                  )
                : hashTarget?.kind === 'proof' || trimmed.startsWith('BSC2:')
                  ? await this.leaderboard.importInputProofCode(
                      hashTarget?.kind === 'proof' ? hashTarget.value : trimmed,
                    )
                  : await this.leaderboard.importGhostCode(trimmed);

            const { ghost, record } = imported;
            this.importedGhost = ghost;
            this.latestGhostCode = record.ghostCode ?? null;
            this.leaderboardTrackFilter = ghost.trackId;
            const matchedTrack = ALL_TRACKS.find((t) => t.id === ghost.trackId);
            if (matchedTrack) {
              this.selectedTrackId = matchedTrack.id;
              this.selectedCupId = matchedTrack.cupId;
            }
            this.gameMode = 'time-attack';
            this.ghostTarget = 'custom';
            await this.refreshGhostDialog();
            if (this.mode === 'menu') this.refreshMenu();
            return {
              ok: true,
              message: `Imported ${ghost.handle} (${formatLapTime(ghost.lapMs)}) on ${ghost.trackId}!`,
            };
          } catch (err) {
            return {
              ok: false,
              message: err instanceof Error ? err.message : 'Invalid ghost code or AT-URI',
            };
          }
        },
        onRaceLeaderboardGhost: (record: LapRecord) => {
          void this.startRaceAgainstRecord(record);
        },
        onWatchProofReplay: (record: LapRecord) => {
          void this.startWatchProofReplay(record);
        },
        onPublishLocalRun: async (record: LapRecord) => {
          try {
            const pub = await this.leaderboard.publishExistingLocalRun(record);
            this.leaderboardScope = 'global';
            await this.refreshGhostDialog();
            return {
              ok: true,
              message: `Published to your PDS (${pub.uri.slice(0, 38)}...) & indexed globally!`,
            };
          } catch (err) {
            return {
              ok: false,
              message: err instanceof Error ? err.message : 'Failed publishing to PDS',
            };
          }
        },
        onPostChallenge: async (record, shareUrl) => {
          try {
            const tr = ALL_TRACKS.find((t) => t.id === record.trackId);
            const car = ALL_CARS.find((c) => c.id === record.carId);
            const posted = await this.auth.postChallengeToBluesky({
              trackName: tr?.name ?? record.trackId,
              carName: car?.name ?? record.carId,
              lapTimeStr: formatLapTime(record.lapMs),
              shareUrl,
            });
            return { ok: true, message: 'Posted!', bskyUrl: posted.bskyUrl };
          } catch (err) {
            return {
              ok: false,
              message: err instanceof Error ? err.message : 'Failed posting challenge',
            };
          }
        },
        onOpenAuthDialog: () => {
          if (this.ghostDialog.open) this.ghostDialog.close();
          this.openAuthDialog();
        },
      },
    );
  }

  private async startRaceAgainstRecord(record: LapRecord): Promise<void> {
    try {
      let ghost: GhostReplayData;
      if (record.ghostCode) {
        ghost = await decodeGhostCode(record.ghostCode);
        ghost.handle = record.handle || ghost.handle;
        this.latestGhostCode = record.ghostCode;
      } else if (record.uri && record.uri.startsWith('at://')) {
        const res = await this.leaderboard.importAtUriGhost(record.uri);
        ghost = res.ghost;
        this.latestGhostCode = res.record.ghostCode ?? null;
      } else {
        return;
      }

      this.importedGhost = ghost;
      const matchedTrack = this.getAllAvailableTracks().find((t) => t.id === record.trackId);
      if (matchedTrack) {
        this.selectedTrackId = matchedTrack.id;
        this.selectedCupId = matchedTrack.cupId;
      }
      this.gameMode = 'time-attack';
      this.ghostTarget = 'custom';
      if (this.ghostDialog.open) this.ghostDialog.close();
      await this.launchRaceForCurrentSelection();
    } catch {
      // Ignore corrupt stored record
    }
  }

  private async startWatchProofReplay(record: LapRecord): Promise<void> {
    if (!record.inputProof) return;
    try {
      const proof = await decodeInputProof(record.inputProof);
      const track = this.getAllAvailableTracks().find((t) => t.id === proof.trackId);
      const spec = resolveCarSpecById(proof.carId);
      if (!track || !spec) return;

      if (this.ghostDialog.open) this.ghostDialog.close();
      this.sound?.stopRaceAudio();
      this.haptics?.stopAll();
      const sound = await this.ensureSoundEngine();

      this.selectedTrackId = track.id;
      this.selectedCupId = track.cupId;
      this.selectedCarId = spec.id;
      this.gameMode = 'time-attack';

      this.sim = new RaceSimulation({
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
      this.sim.phase = 'racing';
      this.sim.countdownSec = 0;
      this.sim.lastCountdownBeat = 0;

      this.replayInspect = {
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
      this.ghostRecorder = null;
      this.inputProofRecorder = null;
      this.activeGhost = null;
      this.activeGhostDeltaMs = null;
      this.activeRefereeSession = null;
      this.activeRunAnchor = '';
      this.championship = null;
      this.isNewBestLap = false;
      this.finishHandled = false;
      this.lapToast = null;
      this.paused = false;
      this.mode = 'race';
      this.menuLayer.classList.add('hidden');

      this.hud.show();
      this.hud.resetForRace(this.sim, this.settings, { championship: null });
      this.touchControls?.setVisible(false);
      this.renderer.loadRace(this.sim);
      this.renderer.setGhostCar(null);
      sound.startRaceAudio(spec.engineTimbre, track.theme, this.settings);
    } catch (err) {
      this.statusBanner = `Speedrun Proof Cam failed: ${err instanceof Error ? err.message : 'invalid BSC2 proof'}`;
      if (this.mode === 'menu') this.refreshMenu();
    }
  }

  private setLapToast(text: string, kind: 'info' | 'ok' | 'err', durationMs = 6500): void {
    this.lapToast = { text, kind, expiresMs: performance.now() + durationMs };
    this.lastPublishNotice = { text, kind };
    this.srStatus.textContent = text;
  }

  private handleCompletedGhostLap(
    completed: GhostReplayData,
    completedProof?: InputProofData | null,
  ): void {
    const lapTimeStr = formatLapTime(completed.lapMs);
    const session = this.auth.getSession();
    // ANTI-CHEAT: Only auto-publish solo Time Attack laps (0 AI / 0 drafting / 0 bump-drafting)
    // to the Global ATProto Time Attack Leaderboard! Pack-race laps still save locally.
    const isSoloTimeAttack = Boolean(this.sim?.config.timeAttack && this.sim?.config.aiCount === 0);
    const willAutoPublish = Boolean(session && this.settings.autoPublishLaps && isSoloTimeAttack);
    const shortHash = completedProof ? completedProof.proofHash.slice(7, 15) : '';
    this.setLapToast(
      willAutoPublish
        ? `LAP ${lapTimeStr}${shortHash ? ` · PROOF ${shortHash}…` : ''} · PUBLISHING TO @${session!.handle} PDS...`
        : `LAP ${lapTimeStr} · SAVING GHOST...`,
      'info',
      10000,
    );

    const task = (async () => {
      try {
        const code = await encodeGhostCode(completed);
        this.latestGhostCode = code;

        let inputProofCode: string | undefined;
        let proofHash: string | undefined;
        let anchor: string | undefined;
        let refereeStamp: string | undefined;
        let liveAttested = false;
        const refSession = this.activeRefereeSession;
        if (completedProof && isSoloTimeAttack) {
          try {
            inputProofCode = await encodeInputProof(completedProof);
            proofHash = completedProof.proofHash;
            anchor = completedProof.anchor;
            if (refSession) {
              const refRes = await submitRefereeVerification(refSession, inputProofCode);
              if (refRes.ok && refRes.stamp) {
                refereeStamp = refRes.stamp;
                liveAttested = true;
              }
            }
          } catch (proofErr) {
            console.warn(
              '[BlueSkyCircuit] BSC2 input proof exceeded size budget; falling back to BSC1:',
              proofErr,
            );
          }
        }

        const res = await this.leaderboard.submitRunDetailed(
          {
            handle: completed.handle,
            trackId: completed.trackId,
            carId: completed.carId,
            lapMs: completed.lapMs,
            sectorMs: completed.sectorMs,
            simVersion: completed.simVersion,
            ghostCode: code,
            inputProof: inputProofCode,
            proofHash,
            anchor,
            refereeStamp,
            replayVerified: Boolean(inputProofCode && proofHash),
            liveAttested,
            kinematicVerified: true,
          },
          { autoPublish: willAutoPublish },
        );

        if (res.publishedToPds) {
          const proofTag = liveAttested
            ? ' · LIVE ★ REFEREE ATTESTED'
            : proofHash
              ? ` · SIM PROOF ${proofHash.slice(7, 15)}… ✓`
              : '';
          this.setLapToast(
            `LAP ${lapTimeStr}${proofTag} · PUBLISHED TO @${res.record.handle} PDS!`,
            'ok',
            7500,
          );
          this.statusBanner = `LAP ${lapTimeStr}${proofTag} PUBLISHED TO YOUR BLUESKY PDS (${res.record.uri?.slice(0, 42) ?? 'OK'})`;
        } else if (res.publishError) {
          this.telemetry.report('pds_error', res.publishError);
          this.setLapToast(
            `LAP ${lapTimeStr} SAVED LOCALLY · PDS ERROR: ${res.publishError.slice(0, 110)}`,
            'err',
            12000,
          );
          this.statusBanner = `LAP ${lapTimeStr} SAVED LOCALLY · PDS PUBLISH FAILED: ${res.publishError.slice(0, 120)}`;
        } else {
          this.setLapToast(
            session
              ? `LAP ${lapTimeStr} · SAVED LOCALLY (AUTO-PUBLISH OFF)`
              : `LAP ${lapTimeStr} · SAVED LOCALLY (SIGN IN FOR GLOBAL PDS)`,
            'ok',
            6000,
          );
        }

        // Update PB ghost live in Time Attack when racing against PB
        if (this.gameMode === 'time-attack' && this.ghostTarget === 'pb') {
          if (!this.activeGhost || completed.lapMs < this.activeGhost.lapMs) {
            this.activeGhost = completed;
            const spec = ALL_CARS.find((c) => c.id === completed.carId) ?? PROGRESS_CARS[0];
            this.renderer.setGhostCar(completed, spec.archetype);
          }
        }

        // Evaluate medal unlocks immediately on Time Attack lap completions
        const prog = applyRaceProgression(this.saveData, {
          trackId: completed.trackId,
          finishPosition: 1,
          bestLapMs: completed.lapMs,
          tracks: ALL_TRACKS,
          cars: PROGRESS_CARS,
          isChampionship: false,
        });
        this.saveData = prog.next;
        persistSaveData(this.saveData);

        if (this.ghostDialog.open) {
          void this.refreshGhostDialog();
        }
        if (this.mode === 'menu') {
          this.refreshMenu();
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        console.error('[BlueSkyCircuit] Lap ghost encoding/storage failed:', err);
        this.setLapToast(`LAP ${lapTimeStr} SAVE ERROR: ${msg.slice(0, 110)}`, 'err', 12000);
        this.statusBanner = `LAP SAVE ERROR: ${msg.slice(0, 120)}`;
      }
    })();

    this.pendingLapSave = task;
    void task.finally(() => {
      if (this.pendingLapSave === task) {
        this.pendingLapSave = null;
      }
    });
  }

  private handleRaceFinish(sim: RaceSimulation): void {
    if (this.finishHandled) return;
    this.finishHandled = true;
    this.touchControls?.setVisible(false);
    const p = sim.playerCar;

    const prog = applyRaceProgression(this.saveData, {
      trackId: sim.config.track.id,
      finishPosition: p.position,
      bestLapMs: p.bestLapMs,
      tracks: ALL_TRACKS,
      cars: PROGRESS_CARS,
      isChampionship: this.gameMode === 'championship',
    });
    this.saveData = prog.next;

    let cupRank: number | undefined;
    let cupMedal: ParMedal | undefined;
    if (this.championship) {
      this.championship = recordChampionshipRound(
        this.championship,
        sim.getStandings().map((c) => ({
          id: c.id,
          name: c.name,
          isPlayer: c.isPlayer,
          carId: c.spec.id,
          position: c.position,
        })),
      );
      if (this.championship.completed) {
        const fin = finalizeChampionshipCup(this.saveData, this.championship);
        this.saveData = fin.next;
        cupRank = fin.finalRank;
        cupMedal = fin.cupMedal;
      }
    }

    persistSaveData(this.saveData);
    this.finishUnlocks = {
      tracks: prog.newlyUnlockedTracks,
      cars: prog.newlyUnlockedCars,
      medal: prog.earnedMedal,
      cupRank,
      cupMedal,
    };
  }

  private installDebugSnapshot(): void {
    window.__BSC_DEBUG__ = () => ({
      mode: this.mode,
      gameMode: this.gameMode,
      paused: this.paused,
      retroFilter: this.settings.retroFilter,
      cameraMode: this.playerCameraModes[0] ?? this.settings.cameraMode,
      playerCameraModes: [...this.playerCameraModes],
      phase: this.sim?.phase ?? null,
      speedKmh: this.sim ? Math.round(this.sim.playerCar.speed * 3.6) : 0,
      playerDrifting: Boolean(this.sim?.playerCar.isDrifting),
      humanCount: this.sim?.humanCars.length ?? 0,
      humanSpeedsKmh: this.sim ? this.sim.humanCars.map((c) => Math.round(c.speed * 3.6)) : [],
      lap: this.sim?.playerCar.lap ?? 0,
      position: this.sim?.playerCar.position ?? 0,
      s: this.sim ? Math.round(this.sim.playerCar.s) : 0,
      d: this.sim ? Number(this.sim.playerCar.d.toFixed(2)) : 0,
      totalCars: this.sim?.cars.length ?? 0,
      cupId: this.selectedCupId,
      trackId: this.selectedTrackId,
      carId: this.selectedCarId,
      raceCc:
        this.sim?.raceCc ??
        (this.gameMode === 'time-attack' ? CANONICAL_TIME_ATTACK_CC : this.settings.raceCc),
      trackCount: ALL_TRACKS.length,
      customTrackCount: this.trackHub.getAllCustomTracks().length,
      forgeOpen: this.trackForgeDialog.open,
      carCount: ALL_CARS.length,
      progressCarCount: PROGRESS_CARS.length,
      hapticsEnabled: this.settings.hapticsEnabled,
      dualsenseConnected: this.getDualSenseStatus().connected,
      dualsenseTransport: this.getDualSenseStatus().transport,
      atprotoSignedIn: this.auth.isSignedIn(),
      atprotoHandle: this.auth.getSession()?.handle ?? null,
      jetstreamConnected: this.leaderboard.getSyncStatus().jetstreamConnected,
      syncedRepos: this.leaderboard.getSyncStatus().syncedRepos,
      discoveredRepos: this.leaderboard.getSyncStatus().discoveredRepos,
      hasMoreRepos: this.leaderboard.getSyncStatus().hasMoreRepos,
      lastPublishNotice: this.lastPublishNotice?.text ?? null,
      p2pRole: this.p2p?.getRole() ?? 'idle',
      p2pConnectedPeers: this.p2p?.getSnapshot().connectedPeerCount ?? 0,
      p2pRttMs: this.p2p?.getSnapshot().averageRttMs ?? 0,
      p2pTelemetryRxCount: this.p2pTelemetryRxCount,
      p2pRemoteProgress: this.sim
        ? this.sim.cars
            .filter((c) => c.isRemoteHuman)
            .map((c) => Number(c.totalProgress.toFixed(1)))
        : [],
      activeGhostHandle: this.activeGhost?.handle ?? null,
      ghostDeltaMs: this.activeGhostDeltaMs,
      latestGhostCode: this.latestGhostCode,
      unlockedTracks: [...this.saveData.unlockedTrackIds],
      unlockedCars: [...this.saveData.unlockedCarIds],
      vrSupported: this.vrSupported,
      replayInspectActive: this.replayInspect !== null,
      replayInspectTick: this.replayInspect?.tickIdx ?? 0,
      dailyRound: this.dailyChallenge?.round ?? null,
    });
  }

  private stepReplayInspect(sim: RaceSimulation, dt: number): void {
    const ri = this.replayInspect;
    if (!ri || ri.finished) return;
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
      this.sound?.playLapChime(true);
    }
  }

  private syncOnlineP2PTelemetry(sim: RaceSimulation, dt: number): void {
    const p2p = this.p2p;
    if (!p2p || sim.phase === 'countdown') return;
    this.p2pTelemetryAccumSec += dt;
    if (this.p2pTelemetryAccumSec >= 0.05) {
      this.p2pTelemetryAccumSec %= 0.05;
      const p = sim.playerCar;
      p2p.sendLocalTelemetry({
        simTimeMs: sim.raceTimeSec * 1000,
        s: p.s,
        d: p.d,
        yOffset: p.yOffset,
        psi: p.psi,
        vLong: p.vLong,
        vLat: p.vLat,
        yawVel: p.yawVel,
        totalProgress: p.totalProgress,
        steer: p.steerVisual,
        rpm: p.rpm,
        gear: p.gear,
        isDrifting: p.isDrifting,
        boosting: p.boostTimer > 0,
        braking: p.braking,
        finished: p.finished,
        lap: p.lap,
        bodyRoll: p.bodyRoll,
      });
    }
    if (sim.playerCar.finished && !this.p2pFinishSent) {
      this.p2pFinishSent = true;
      p2p.sendFinishReport(
        sim.playerCar.finishTimeMs ?? Math.round(sim.raceTimeSec * 1000),
        sim.playerCar.bestLapMs,
      );
    }
  }

  private handleRaceStepEvents(sim: RaceSimulation, res: ReturnType<RaceSimulation['step']>): void {
    if (res.countdownTick !== null) {
      const isGo = res.countdownTick === 0;
      this.sound?.playCountdownBeep(isGo);
      this.haptics?.pulseEvent(
        0,
        isGo ? 0.55 : 0.22,
        isGo ? 0.45 : 0.16,
        isGo ? 180 : 65,
        this.settings,
      );
    }
    if (res.playerLapCompleted || res.playerFinished) {
      this.sound?.playLapChime(res.playerFinished);
      this.haptics?.pulseEvent(
        0,
        res.playerFinished ? 0.65 : 0.32,
        0.45,
        res.playerFinished ? 240 : 110,
        this.settings,
      );
      const p = sim.playerCar;
      if (p.bestLapMs !== null) {
        const saved = saveLocalLapRecord(
          sim.config.track.id,
          p.spec.id,
          p.bestLapMs,
          p.sectorTimesMs,
        );
        if (saved.isNewBest) {
          this.isNewBestLap = true;
          this.bestRecords = loadLocalBestRecords();
        }
      }
    }
    if (sim.phase === 'finished') {
      this.handleRaceFinish(sim);
    }
  }

  private stepLiveRace(sim: RaceSimulation, dt: number, nowMs: number): void {
    const humanCount = sim.humanCars.length;
    const driverInputs = this.input.pollAll(dt, humanCount, this.touchControls?.readState());
    const recorder = this.ghostRecorder;
    const proofRecorder = this.inputProofRecorder;
    const playerRef = sim.playerCar;

    const p2p = this.p2p;
    const isOnlineP2P = this.gameMode === 'online-p2p' && Boolean(p2p?.isActive());
    const res = sim.step(dt, driverInputs, {
      // Lock transmission setting during solo Time Attack so mid-session changes never break BSC2 proof chains
      manualTransmission: sim.config.timeAttack
        ? sim.config.manualTransmission
        : this.settings.manualTransmission,
      remoteInterpolator: isOnlineP2P ? this.remoteInterpolator : null,
      nowMs,
      onRemoteBump: isOnlineP2P && p2p ? (evt) => p2p.sendBumpImpulse(evt) : undefined,
      onFixedStep:
        recorder || proofRecorder
          ? (fdt) => {
              const completedProof =
                proofRecorder && sim.lastTimeAttackTick
                  ? proofRecorder.recordTick(sim.lastTimeAttackTick, playerRef)
                  : null;
              const completed = recorder ? recorder.recordStep(playerRef, fdt) : null;
              if (completed) {
                this.handleCompletedGhostLap(completed, completedProof);
              }
            }
          : undefined,
    });

    if (isOnlineP2P) {
      this.syncOnlineP2PTelemetry(sim, dt);
    }
    this.handleRaceStepEvents(sim, res);

    this.activeGhostDeltaMs =
      this.activeGhost && sim.playerCar.lap >= 1
        ? computeGhostDeltaMs(
            this.activeGhost,
            sim.playerCar.s,
            sim.playerCar.currentLapMs,
            sim.spline.totalLength,
          )
        : null;
  }

  private buildReplayInspectHudState(): ReplayInspectHudState | null {
    const ri = this.replayInspect;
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

  private updateRaceHud(sim: RaceSimulation, nowMs: number): void {
    const activeLapToast =
      this.lapToast && nowMs < this.lapToast.expiresMs
        ? { text: this.lapToast.text, kind: this.lapToast.kind }
        : null;
    const p2pSnap =
      this.gameMode === 'online-p2p' && this.p2p?.isActive() ? this.p2p.getSnapshot() : null;
    const p2pBadge = p2pSnap
      ? `ONLINE P2P · ${p2pSnap.connectedPeerCount + 1} RACERS · ${p2pSnap.config.noContact ? 'NO-CONTACT · ' : ''}${p2pSnap.averageRttMs || 1}ms RTT`
      : null;

    this.hud.update(sim, this.settings, {
      isNewBestLap: this.isNewBestLap,
      playerCameraModes: this.playerCameraModes,
      ghostLabel: this.activeGhost?.handle ?? null,
      ghostDeltaMs: this.activeGhostDeltaMs,
      hasRecordedGhost: this.latestGhostCode !== null,
      lapToast: activeLapToast,
      p2pBadge,
      replayInspect: this.buildReplayInspectHudState(),
      championship: this.championship,
      finishUnlocks: this.finishUnlocks,
    });
  }

  private tick(nowMs: number): void {
    const dt = Math.min(0.05, Math.max(0.001, (nowMs - this.lastFrameMs) * 0.001));
    this.lastFrameMs = nowMs;

    // Always poll full-controller UI spatial navigation & Pause/Unpause (Options / Touchpad / Circle)
    this.gamepadNav.poll(nowMs);

    if (this.mode === 'menu') {
      this.renderer.renderMenu(nowMs, this.settings);
      return;
    }

    const sim = this.sim;
    if (!sim) return;

    if (!this.paused) {
      if (this.replayInspect) {
        this.stepReplayInspect(sim, dt);
      } else {
        this.stepLiveRace(sim, dt, nowMs);
      }
    }

    this.sound?.updateVehicle(sim.playerCar, this.paused);
    this.haptics?.update(
      sim.humanCars,
      this.settings,
      nowMs,
      this.paused,
      sim.config.track.surface,
      sim.phase,
      sim.lastCountdownBeat,
    );
    this.renderer.renderRace(sim, this.paused ? 0 : dt, nowMs, this.settings, {
      playerCameraModes: this.playerCameraModes,
      activeGhost: this.activeGhost,
      ghostDeltaMs: this.activeGhostDeltaMs,
    });
    this.updateRaceHud(sim, nowMs);
  }

  private loop = (nowMs: number): void => {
    if (this.inXR) return;
    this.tick(nowMs);
    requestAnimationFrame(this.loop);
  };

  private xrLoop = (nowMs: number): void => {
    this.tick(nowMs);
  };
}

function bootstrapApp(): BlueSkyCircuitApp {
  return new BlueSkyCircuitApp();
}

bootstrapApp();
