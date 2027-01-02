import '@mike10010100/skygame-input/nav.css';
import './styles/main.css';

import { createInitialAppState, type AppRuntimeState } from './app/appState';
import { checkAppUrlHash, initAtprotoAndJetstream, type DeepLinkContext } from './app/deepLinks';
import {
  applyViewportAspect,
  bindDialogLightDismiss,
  buildIdleP2PSnapshot,
  hideWebglContextLostBanner,
  isCoarsePointerDevice,
  renderWebglFallback,
  showWebglContextLostBanner,
} from './app/dialogHelpers';
import type { GhostPackEntry } from './app/ghostPack';
import type { ModalDialogsController } from './app/modalControllers';
import type { P2PController } from './app/p2pController';
import type { ReplayInspectState } from './app/proofSession';
import {
  buildAppDebugSnapshot,
  buildRaceLaunchSetup,
  computeRaceFinishProgression,
  resolveGhostForRecord,
  type AppDebugSnapshot,
  type FinishUnlocksState,
} from './app/raceHelpers';
import { LazySubsystems, queryAppDomRefs, type AppDomRefs } from './app/subsystems';
import { ALL_CARS, PROGRESS_CARS, resolveCarSpecById } from './content/cars';
import { ALL_TRACKS, getTracksForCup, TRACK_CUPS } from './content/tracks';
import { GamepadUiNavigator } from './input/gamepadNav';
import { InputManager } from './input/inputManager';
import type { P2PRaceStartPayload, P2PReactionId } from './net/protocol';
import type { ArcadeRenderer } from './render/renderer';
import type { InputProofData, InputProofRecorder } from './sim/inputProof';
import { RaceSimulation } from './sim/raceState';
import { sanitizeRaceCc } from './sim/surface';
import type {
  CameraMode,
  GameSettings,
  GhostReplayData,
  LapRecord,
  TrackDefinition,
} from './sim/types';
import { AtprotoAuthManager } from './storage/atprotoAuth';
import {
  applyDirectLiveryToCarSpec,
  applyLiveryToCarSpec,
  saveLocalDriverProfile,
  type DriverProfile,
} from './storage/racerProfile';
import {
  AtprotoLeaderboardProvider,
  type ClientAtprotoOptions,
} from './storage/atprotoLeaderboard';
import { CommunityTrackHub } from './storage/atprotoTracks';
import type { DailyChallengeInfo } from './storage/drandDaily';
import { computeGhostDeltaMs, GhostRecorder } from './storage/ghostCodec';
import type { RefereeSessionChallenge } from './storage/refereeClient';
import {
  applyRaceProgression,
  createChampionshipSession,
  persistSaveData,
  recordDailyCompletion,
  type ChampionshipSession,
} from './storage/saveData';
import { loadLocalBestRecords, saveLocalLapRecord, saveSettings } from './storage/settings';
import { ClientErrorTelemetry } from './storage/telemetry';
import type { ControlsDialogTab } from './ui/controlsDialog';
import { formatLapTime } from './ui/format';
import { renderMainMenu } from './ui/menus';

const CAMERA_CYCLE: CameraMode[] = ['chase-far', 'chase-close', 'hood', 'cockpit'];

declare global {
  interface Window {
    __BSC_ATPROTO_ENDPOINTS__?: ClientAtprotoOptions & {
      drandBaseUrl?: string;
      refereeUrl?: string;
    };
    __BSC_DEBUG__?: () => AppDebugSnapshot;
  }
}

class BlueSkyCircuitApp {
  private dom: AppDomRefs = queryAppDomRefs();
  private state: AppRuntimeState = createInitialAppState();
  private renderer: ArcadeRenderer | null = null;
  private rendererLoadPromise: Promise<ArcadeRenderer | null> | null = null;
  private webglFailed = false;
  private input!: InputManager;
  private gamepadNav!: GamepadUiNavigator;
  private trackHub!: CommunityTrackHub;
  private subsystems!: LazySubsystems;
  private modals: ModalDialogsController | null = null;
  private modalsLoadPromise: Promise<ModalDialogsController> | null = null;
  private p2pCtrl: P2PController | null = null;
  private p2pCtrlLoadPromise: Promise<P2PController> | null = null;

  private controlsReturnTo: 'none' | 'pause' | 'settings' = 'none';
  private lastPauseToggleMs = -1000;

  private auth: AtprotoAuthManager;
  private telemetry: ClientErrorTelemetry;
  private leaderboard: AtprotoLeaderboardProvider;
  private injectedEndpoints?: ClientAtprotoOptions & { drandBaseUrl?: string; refereeUrl?: string };

  private raceReady = false;
  private activeGhost: GhostReplayData | null = null;
  private activeGhostPack: GhostPackEntry[] = [];
  private activeGhostDeltaMs: number | null = null;
  private ghostRecorder: GhostRecorder | null = null;
  private inputProofRecorder: InputProofRecorder | null = null;
  private dailyChallenge: DailyChallengeInfo | null = null;
  private activeRunAnchor = '';
  private activeRefereeSession: RefereeSessionChallenge | null = null;
  private injectedRefereeUrl: string | undefined = undefined;
  private injectedDrandBaseUrl?: string;
  private launchSeq = 0;
  private replayInspect: ReplayInspectState | null = null;

  private playerCameraModes: CameraMode[] = [
    this.state.settings.cameraMode,
    this.state.settings.cameraMode,
    this.state.settings.cameraMode,
    this.state.settings.cameraMode,
  ];
  private playerLookBack: boolean[] = [false, false, false, false];
  private spectateActive = false;
  private spectateCarIndex: number | null = null;
  private spectateTvDirector = true;
  private finalLapBannerUntilMs = 0;
  private championship: ChampionshipSession | null = null;
  private finishUnlocks?: FinishUnlocksState;
  private finishHandled = false;
  private sim: RaceSimulation | null = null;
  private isNewBestLap = false;
  private inXR = false;
  private lapToast: { text: string; kind: 'info' | 'ok' | 'err'; expiresMs: number } | null = null;
  private pendingLapSave: Promise<void> | null = null;
  private lastFrameMs = performance.now();

  constructor() {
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
      mode: this.state.mode,
      gameMode: this.state.gameMode,
      trackId: this.state.selectedTrackId,
      carId: this.state.selectedCarId,
    }));
    this.telemetry.installGlobalListeners(this.dom.canvas);

    this.leaderboard = new AtprotoLeaderboardProvider(this.auth, undefined, {
      relayUrl: injectedEndpoints?.relayUrl ?? this.state.settings.atprotoRelayUrl,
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
      relayUrl: injectedEndpoints?.relayUrl ?? this.state.settings.atprotoRelayUrl,
      slingshotUrl: injectedEndpoints?.slingshotUrl,
      publicAppViewUrl: injectedEndpoints?.publicAppViewUrl,
      plcDirectoryUrl: injectedEndpoints?.plcDirectoryUrl,
      pdsOverrideUrl: injectedEndpoints?.pdsOverrideUrl,
    });

    this.initSubsystems();
    this.initInputAndEvents();
    this.setupDialogs();
    this.applyAspectPreset();
    this.subsystems.maybeWarmHapticsOnBoot();

    // Load today's League of Entropy `drand` time-anchored Daily Circuit Challenge (zero server!)
    void import('./storage/drandDaily')
      .then(({ loadTodayDailyChallenge }) =>
        loadTodayDailyChallenge({ drandBaseUrl: this.injectedDrandBaseUrl }),
      )
      .then((daily) => {
        this.dailyChallenge = daily;
        if (this.state.mode === 'menu') this.refreshMenu();
      });

    // Initialize zero-custody ATProto auth & connect browser-direct Jetstream
    void initAtprotoAndJetstream(this.buildDeepLinkContext());

    // Paint the interactive arcade lobby immediately (fast FCP/LCP!), then boot the 3D WebGL
    // showroom on the next frame so Three.js download & shader compilation never block first paint!
    this.refreshMenu();
    this.installDebugSnapshot();
    void checkAppUrlHash(this.buildDeepLinkContext());
    requestAnimationFrame(this.loop);
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        void this.ensureRenderer();
      });
    });
  }

  private ensureRenderer(): Promise<ArcadeRenderer | null> {
    if (this.renderer) return Promise.resolve(this.renderer);
    if (this.webglFailed) return Promise.resolve(null);
    if (!this.rendererLoadPromise) {
      this.rendererLoadPromise = import('./render/renderer')
        .then(({ ArcadeRenderer }) => {
          const r = new ArcadeRenderer(this.dom.canvas, {
            onSessionStart: () => {
              this.inXR = true;
              r.renderer.setAnimationLoop(this.xrLoop);
            },
            onSessionEnd: () => {
              this.inXR = false;
              r.renderer.setAnimationLoop(null);
              this.lastFrameMs = performance.now();
              requestAnimationFrame(this.loop);
            },
            onContextLost: () => this.handleWebglContextLost(),
            onContextRestored: () => this.handleWebglContextRestored(),
          });
          this.renderer = r;
          this.applyAspectPreset();
          this.restoreMenuShowcaseIfMenu();
          void r.webxr.checkSupport().then((supported) => {
            this.state.vrSupported = supported;
            if (this.state.mode === 'menu') this.refreshMenu();
          });
          return r;
        })
        .catch((err) => {
          this.webglFailed = true;
          const msg = err instanceof Error ? err.message : String(err);
          this.telemetry.report('webgl_context_lost', `init: ${msg}`);
          this.renderWebglFallback(msg);
          return null;
        });
    }
    return this.rendererLoadPromise;
  }

  private setSelectedTrackAndCup(trackId: string, cupId: string): void {
    this.state.selectedTrackId = trackId;
    this.state.selectedCupId = cupId;
    this.state.leaderboardTrackFilter = trackId;
  }

  private buildDeepLinkContext(): DeepLinkContext {
    return {
      state: this.state,
      auth: this.auth,
      leaderboard: this.leaderboard,
      trackHub: this.trackHub,
      ghostDialog: this.dom.ghostDialog,
      setSelectedTrackAndCup: (trackId, cupId) => this.setSelectedTrackAndCup(trackId, cupId),
      joinP2PInput: async (raw) => (await this.ensureP2P()).joinInput(raw),
      exitRaceQuietlyToMenu: () => this.exitRaceQuietlyToMenu(),
      refreshMenu: () => this.refreshMenu(),
      refreshGhostDialog: async () => {
        if (this.modals) await this.modals.refreshGhost();
      },
    };
  }

  private initSubsystems(): void {
    this.subsystems = new LazySubsystems({
      dom: this.dom,
      state: this.state,
      auth: this.auth,
      trackHub: this.trackHub,
      getInput: () => this.input,
      updateSettings: (patch) => this.updateSettings(patch),
      setSelectedTrackAndCup: (trackId, cupId) => this.setSelectedTrackAndCup(trackId, cupId),
      resolveTrackById: (id) => this.resolveTrackById(id),
      refreshMenu: () => this.refreshMenu(),
      refreshSettingsDialog: () => this.modals?.refreshSettings(),
      openAuthDialog: () => this.openAuthDialog(),
      openGhostDialog: () => this.openGhostDialog(),
      openPause: () => this.openPause(),
      togglePause: (viaEscape) => this.togglePause(viaEscape),
      restartCurrentRace: () => this.restartCurrentRace(),
      returnToMenu: () => this.returnToMenu(),
      cycleCamera: (slot) => this.cycleCamera(slot),
      startNextChampionshipRound: () => this.startNextChampionshipRound(),
      launchRaceForCurrentSelection: () => this.launchRaceForCurrentSelection(),
      onToggleReplaySpeed: () => {
        if (this.replayInspect) {
          this.replayInspect.speedMult = this.replayInspect.speedMult === 1 ? 2 : 1;
        }
      },
      onRestartReplayInspect: () => {
        if (this.replayInspect) void this.startWatchProofReplay(this.replayInspect.record);
      },
      onP2PRematch: () => this.p2pCtrl?.startRematchSameTrack(),
      onP2PNextTrack: () => this.p2pCtrl?.startNextTrackRace(),
      onP2PReturnLobby: () => this.p2pCtrl?.handleRestartInP2P(),
      onP2PToggleReady: () => this.p2pCtrl?.toggleReadyFromFinish(),
      onP2PLeaveRoom: () => void this.p2pCtrl?.leaveRoomToMenu(),
      onP2PPostSeries: () =>
        this.p2pCtrl?.postSeriesToBluesky(this.sim) ??
        Promise.resolve({ ok: false, message: 'No active P2P session.' }),
      onP2PCastTrackVote: (idx) => this.p2pCtrl?.castTrackVote(idx),
      onP2PSendReaction: (rx) => {
        this.p2pCtrl?.sendReaction(rx);
      },
      onSpectateCycle: (delta) => this.cycleSpectateTarget(delta),
      onSpectateToggleTv: () => {
        this.spectateTvDirector = !this.spectateTvDirector;
      },
      onSpectateToggleActive: (active) => this.setSpectateActive(active),
      onCaptureClip: () => void this.handleCaptureHighlightClip(),
      onOpenReadyClip: () => void this.handleOpenReadyClip(),
      onEditInForge: () => this.handleReturnToTrackForge(),
      onGamepadNavSuspended: (suspended) => this.gamepadNav.setSuspended(suspended),
    });
  }

  private ensureModals(): Promise<ModalDialogsController> {
    if (this.modals) return Promise.resolve(this.modals);
    if (!this.modalsLoadPromise) {
      this.modalsLoadPromise = Promise.all([
        import('./app/modalControllers'),
        this.ensureRenderer(),
      ])
        .then(([{ ModalDialogsController }, renderer]) => {
          if (!renderer) {
            throw new Error('WebGL renderer unavailable');
          }
          const ctrl = new ModalDialogsController({
            dom: this.dom,
            state: this.state,
            renderer,
            auth: this.auth,
            leaderboard: this.leaderboard,
            trackHub: this.trackHub,
            updateSettings: (patch) => this.updateSettings(patch),
            updateRacerProfile: (next, carId) => this.updateRacerProfile(next, carId),
            getDualSenseStatus: () => this.subsystems.getDualSenseStatus(),
            getPendingLapSave: () => this.pendingLapSave,
            getCurrentSimTrackId: () => this.sim?.config.track.id,
            pauseForGhostDialog: () => {
              this.state.paused = true;
              this.subsystems.haptics?.stopAll();
            },
            getAllAvailableTracks: () => this.getAllAvailableTracks(),
            resolveTrackById: (id) => this.resolveTrackById(id),
            getDailyChallenge: () => this.dailyChallenge,
            refreshMenu: () => this.refreshMenu(),
            ensureHaptics: () => this.subsystems.ensureHaptics(),
            openControls: (tab, ret) => this.openControls(tab, ret),
            openTrackForge: (track) => this.openTrackForge(track),
            onP2PTrackChanged: (trackId) => {
              const tr = this.resolveTrackById(trackId);
              this.p2pCtrl?.updateConfigIfHost({
                trackId: tr.id,
                trackName: tr.name,
                trackUri: tr.atUri,
                trackShareCode: tr.isCustom ? tr.shareCode : undefined,
              });
            },
            onP2PCarChanged: (carId) => this.p2pCtrl?.updateLocalCarIfActive(carId),
            onPendingRaceUriAfterAuth: () => {
              if (!this.state.pendingRaceAtUri) return;
              const uri = this.state.pendingRaceAtUri;
              this.state.pendingRaceAtUri = null;
              if (this.dom.authDialog.open) this.dom.authDialog.close();
              void this.ensureP2P().then((p) => p.joinInput(uri));
            },
            onRaceLeaderboardGhost: (record) => void this.startRaceAgainstRecord(record),
            onWatchProofReplay: (record) => void this.startWatchProofReplay(record),
          });
          this.modals = ctrl;
          return ctrl;
        })
        .catch((err) => {
          this.modalsLoadPromise = null;
          throw err;
        });
    }
    return this.modalsLoadPromise;
  }

  private ensureP2P(): Promise<P2PController> {
    if (this.p2pCtrl) return Promise.resolve(this.p2pCtrl);
    if (!this.p2pCtrlLoadPromise) {
      this.p2pCtrlLoadPromise = import('./app/p2pController')
        .then(({ P2PController }) => {
          const ctrl = new P2PController({
            dom: this.dom,
            state: this.state,
            auth: this.auth,
            injectedEndpoints: this.injectedEndpoints,
            getActiveDriverHandle: () => this.activeDriverHandle(),
            getAllAvailableTracks: () => this.getAllAvailableTracks(),
            resolveTrackById: (id) => this.resolveTrackById(id),
            getSim: () => this.sim,
            setLapToast: (text, kind, durationMs) => this.setLapToast(text, kind, durationMs),
            refreshMenu: () => this.refreshMenu(),
            updateSettings: (patch) => this.updateSettings(patch),
            openAuthDialog: () => this.openAuthDialog(),
            returnToMenu: () => this.returnToMenu(),
            onLaunchOnlineRace: (payload, localSlot) =>
              this.launchOnlineP2PRace(payload, localSlot),
          });
          this.p2pCtrl = ctrl;
          return ctrl;
        })
        .catch((err) => {
          this.p2pCtrlLoadPromise = null;
          throw err;
        });
    }
    return this.p2pCtrlLoadPromise;
  }

  private async openTrackPickerDialog(): Promise<void> {
    (await this.ensureModals()).openTrackPicker();
  }

  private async openCarPickerDialog(): Promise<void> {
    (await this.ensureModals()).openCarPicker();
  }

  private async openAuthDialog(): Promise<void> {
    (await this.ensureModals()).openAuth();
  }

  private async openSettingsDialog(): Promise<void> {
    (await this.ensureModals()).openSettings();
  }

  private async openGhostDialog(): Promise<void> {
    await (await this.ensureModals()).openGhost();
  }

  private initInputAndEvents(): void {
    this.input = new InputManager({
      onCycleCamera: (slot) => this.cycleCamera(slot),
      onTogglePause: (viaEscape) => this.togglePause(viaEscape),
      onRestart: () => {
        if (this.state.mode === 'race' && !this.state.paused) this.restartCurrentRace();
      },
    });
    this.gamepadNav = new GamepadUiNavigator({
      getActiveScope: () => this.getActiveUiScope(),
      getBindings: () => this.input.getBindings(),
      onBack: () => this.handleGamepadBack(),
      onPauseToggle: () => this.handleGamepadPauseToggle(),
      onFeedback: (kind) => this.subsystems.haptics?.pulseUiTick(kind, this.state.settings),
    });

    window.addEventListener('resize', () => this.applyAspectPreset());
    window.addEventListener('keydown', (e) => this.handleRaceShortcutKey(e));
    window.addEventListener('hashchange', () => void checkAppUrlHash(this.buildDeepLinkContext()));
    window.addEventListener('beforeunload', () => {
      this.subsystems.haptics?.stopAll();
      this.p2pCtrl?.leaveIfActive();
    });
    const onGamepadChange = (connected: boolean) => {
      if (connected) void this.subsystems.ensureHaptics();
      if (this.state.mode === 'menu') this.refreshMenu();
      if (this.dom.settingsDialog.open) this.modals?.refreshSettings();
      if (this.state.mode === 'race') {
        this.subsystems.hud?.setControlHints(
          this.input.getBindings(),
          this.input.getPrimaryGamepad(),
        );
      }
    };
    window.addEventListener('gamepadconnected', () => onGamepadChange(true));
    window.addEventListener('gamepaddisconnected', () => onGamepadChange(false));
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) return;
      this.subsystems.haptics?.stopAll();
      // Do not auto-pause live online P2P races on tab focus loss so remote peers stay synced
      if (
        this.state.mode === 'race' &&
        !this.state.paused &&
        this.state.gameMode !== 'online-p2p' &&
        this.sim?.phase !== 'finished'
      ) {
        this.openPause();
      }
    });
  }

  private getOrderedModalDialogs(): HTMLDialogElement[] {
    return [
      this.dom.controlsDialog,
      this.dom.settingsDialog,
      this.dom.trackPickerDialog,
      this.dom.carPickerDialog,
      this.dom.ghostDialog,
      this.dom.authDialog,
      this.dom.p2pDialog,
    ];
  }

  private handleGamepadPauseToggle(): void {
    if (this.state.mode === 'race') {
      this.togglePause(false);
      return;
    }
    const openDialog = this.getOrderedModalDialogs().find((d) => d.open);
    if (openDialog) {
      openDialog.close();
    } else {
      void this.openSettingsDialog();
    }
  }

  private resolvePlayerCarSpec(carId: string) {
    const base = ALL_CARS.find((c) => c.id === carId) ?? PROGRESS_CARS[0];
    return applyLiveryToCarSpec(base, this.state.racerProfile);
  }

  private updateRacerProfile(next: DriverProfile, invalidatedCarId?: string): void {
    this.state.racerProfile = next;
    saveLocalDriverProfile(next);
    this.renderer?.invalidateCarThumbnail(invalidatedCarId);
    this.p2pCtrl?.updateLocalCarIfActive(this.state.selectedCarId);
    if (this.state.mode === 'menu') this.refreshMenu();
  }

  private restoreMenuShowcaseIfMenu(): void {
    if (this.state.mode !== 'menu' || !this.renderer) return;
    const track = this.resolveTrackById(this.state.selectedTrackId);
    this.renderer.setMenuShowcase(this.resolvePlayerCarSpec(this.state.selectedCarId), track);
  }

  private setupDialogs(): void {
    // Fallback click-outside dismissal for browsers without native closedby="any"
    if (typeof HTMLDialogElement !== 'undefined' && !('closedBy' in HTMLDialogElement.prototype)) {
      bindDialogLightDismiss(this.dom.settingsDialog);
      bindDialogLightDismiss(this.dom.controlsDialog);
      bindDialogLightDismiss(this.dom.ghostDialog);
      bindDialogLightDismiss(this.dom.authDialog);
    }

    this.dom.trackPickerDialog.addEventListener('close', () => {
      this.modals?.cancelTrackThumbQueue();
      this.restoreMenuShowcaseIfMenu();
    });
    this.dom.carPickerDialog.addEventListener('close', () => {
      this.modals?.cancelGarageThumbQueue();
      this.restoreMenuShowcaseIfMenu();
    });
    this.dom.trackForgeDialog.addEventListener('close', () => {
      this.dom.trackForgeDialog.returnValue = '';
      if (this.state.mode === 'menu') {
        this.refreshMenu();
      } else if (this.state.mode === 'race' && this.state.paused) {
        this.dom.pauseDialog.showModal();
      }
    });

    this.dom.pauseDialog.addEventListener('close', () => {
      const choice = this.dom.pauseDialog.returnValue;
      this.dom.pauseDialog.returnValue = '';
      if (choice === 'restart') {
        this.state.paused = false;
        this.input.markMenuTransition();
        this.restartCurrentRace();
      } else if (choice === 'forge') {
        this.handleReturnToTrackForge();
      } else if (choice === 'controls') {
        void this.openControls('gamepad', 'pause');
      } else if (choice === 'settings') {
        void this.openSettingsDialog();
      } else if (choice === 'menu') {
        this.state.paused = false;
        this.returnToMenu();
      } else {
        this.state.paused = false;
        this.input.markMenuTransition();
        this.syncTouchControlsVisibility();
      }
    });

    this.dom.controlsDialog.addEventListener('close', () => {
      this.dom.controlsDialog.returnValue = '';
      this.subsystems.controlsCtrl?.close();
      const ret = this.controlsReturnTo;
      this.controlsReturnTo = 'none';
      if (ret === 'settings') {
        void this.openSettingsDialog();
      } else if (ret === 'pause' && this.state.mode === 'race' && this.state.paused) {
        this.dom.pauseDialog.showModal();
      }
    });

    this.dom.settingsDialog.addEventListener('close', () => {
      const choice = this.dom.settingsDialog.returnValue;
      this.dom.settingsDialog.returnValue = '';
      if (choice === 'open-controls') return;
      if (this.state.mode === 'race' && this.state.paused && !this.dom.controlsDialog.open) {
        this.dom.pauseDialog.showModal();
      }
    });

    this.dom.ghostDialog.addEventListener('close', () => {
      this.dom.ghostDialog.returnValue = '';
      if (this.state.mode === 'race' && this.state.paused && !this.dom.pauseDialog.open) {
        this.state.paused = false;
        this.syncTouchControlsVisibility();
      }
    });

    this.dom.authDialog.addEventListener('close', () => {
      this.dom.authDialog.returnValue = '';
      if (this.state.mode === 'menu') this.refreshMenu();
    });

    this.dom.p2pDialog.addEventListener('close', () => {
      this.dom.p2pDialog.returnValue = '';
      if (this.state.mode === 'menu') this.refreshMenu();
    });
  }

  private exitRaceQuietlyToMenu(): void {
    if (this.state.mode !== 'race') return;
    this.launchSeq++;
    this.subsystems.sound?.stopRaceAudio();
    this.subsystems.haptics?.stopAll();
    this.state.mode = 'menu';
    this.raceReady = false;
    this.state.paused = false;
    this.sim = null;
    this.subsystems.hud?.hide();
    this.dom.menuLayer.classList.remove('hidden');
  }

  private applyAspectPreset(): void {
    const { width, height } = applyViewportAspect(
      this.dom.viewportFrame,
      this.state.settings.aspectPreset,
    );
    this.renderer?.resize(width, height);
  }

  private applyHapticsSettingPatch(patch: Partial<GameSettings>): void {
    if ('hapticsEnabled' in patch && !this.state.settings.hapticsEnabled) {
      this.subsystems.haptics?.stopAll();
    } else if (
      'triggerResistanceIntensity' in patch &&
      (this.state.settings.triggerResistanceIntensity ?? 0.55) <= 0.01
    ) {
      void this.subsystems.haptics?.dualsense.releaseTriggers();
    }
  }

  private updateSettings(patch: Partial<GameSettings>): void {
    this.state.settings = { ...this.state.settings, ...patch };
    saveSettings(this.state.settings);
    this.subsystems.sound?.applySettings(this.state.settings);
    this.applyHapticsSettingPatch(patch);
    if ('atprotoRelayUrl' in patch) {
      this.leaderboard.setRelayUrl(this.state.settings.atprotoRelayUrl);
    }
    if ('refereeUrl' in patch) {
      const eff = this.getEffectiveRefereeUrl();
      this.leaderboard.setTrustedRefereeUrl(eff);
      this.telemetry.setEndpoint(eff);
    }
    if ('cameraMode' in patch && patch.cameraMode) {
      this.playerCameraModes[0] = patch.cameraMode;
    }
    if ('aspectPreset' in patch) this.applyAspectPreset();
    if ('touchControls' in patch) this.syncTouchControlsVisibility();
    if ('raceCc' in patch) this.p2pCtrl?.updateConfigIfHost({ raceCc: this.state.settings.raceCc });
    if ('damageEnabled' in patch) {
      this.state.p2pDamageEnabled = this.state.settings.damageEnabled;
      this.p2pCtrl?.updateConfigIfHost({ damageEnabled: this.state.settings.damageEnabled });
    }
    if (this.state.mode === 'menu') this.refreshMenu();
  }

  private handleWebglContextLost(): void {
    if (this.state.mode === 'race' && !this.state.paused && this.sim?.phase !== 'finished') {
      this.state.paused = true;
      this.subsystems.sound?.stopRaceAudio();
      this.subsystems.haptics?.stopAll();
    }
    this.showWebglContextLostBanner();
  }

  private async restoreRaceAfterContextLoss(sim: RaceSimulation): Promise<void> {
    const renderer = await this.ensureRenderer();
    if (!renderer) return;
    this.raceReady = false;
    await renderer.loadRace(sim);
    if (this.sim === sim && this.state.mode === 'race') {
      this.raceReady = true;
      this.lastFrameMs = performance.now();
    }
  }

  private handleWebglContextRestored(): void {
    this.hideWebglContextLostBanner();
    this.lastFrameMs = performance.now();
    if (this.state.mode === 'menu') {
      this.restoreMenuShowcaseIfMenu();
    } else if (this.sim) {
      void this.restoreRaceAfterContextLoss(this.sim);
    }
  }

  private showWebglContextLostBanner(): void {
    showWebglContextLostBanner();
  }

  private hideWebglContextLostBanner(): void {
    hideWebglContextLostBanner();
  }

  private renderWebglFallback(reason: string): void {
    renderWebglFallback(this.dom.menuLayer, reason);
  }

  private willNeedTouchControls(sim: RaceSimulation | null, isReplayInspect: boolean): boolean {
    if (this.inXR || this.finishHandled || isReplayInspect || this.spectateActive) return false;
    if (sim && (sim.humanCars.length > 1 || sim.phase === 'finished')) return false;
    if (this.state.settings.touchControls === 'on') return true;
    if (this.state.settings.touchControls === 'off') return false;
    return isCoarsePointerDevice();
  }

  private shouldShowTouchControls(): boolean {
    if (this.state.mode !== 'race') return false;
    return this.willNeedTouchControls(this.sim, this.replayInspect !== null);
  }

  private syncTouchControlsVisibility(): void {
    const visible = this.shouldShowTouchControls() && !this.state.paused;
    if (!visible) {
      this.subsystems.touchControls?.setVisible(false);
      return;
    }
    if (this.subsystems.touchControls) {
      this.subsystems.touchControls.setVisible(true);
    } else {
      void this.subsystems.ensureTouchControls().then((overlay) => {
        overlay.setVisible(this.shouldShowTouchControls() && !this.state.paused);
      });
    }
  }

  private ensureValidChampSelection(): void {
    if (this.state.gameMode !== 'championship') return;
    if (!this.state.saveData.unlockedTrackIds.includes(this.state.selectedTrackId)) {
      this.state.selectedTrackId = this.state.saveData.unlockedTrackIds[0] ?? ALL_TRACKS[0].id;
    }
    const selTrack = ALL_TRACKS.find((t) => t.id === this.state.selectedTrackId);
    if (selTrack) this.state.selectedCupId = selTrack.cupId;
    if (!this.state.saveData.unlockedCarIds.includes(this.state.selectedCarId)) {
      this.state.selectedCarId = this.state.saveData.unlockedCarIds[0] ?? PROGRESS_CARS[0].id;
    }
  }

  private activeDriverHandle(): string {
    return this.auth.getSession()?.handle || this.state.settings.playerTag || 'YOU';
  }

  private getAllAvailableTracks(): TrackDefinition[] {
    return [...ALL_TRACKS, ...this.trackHub.getAllCustomTracks()];
  }

  private resolveTrackById(trackId: string): TrackDefinition {
    return (
      ALL_TRACKS.find((t) => t.id === trackId) ??
      this.trackHub.getAllCustomTracks().find((t) => t.id === trackId) ??
      ALL_TRACKS[0]
    );
  }

  private async openTrackForge(track?: TrackDefinition): Promise<void> {
    if (this.dom.trackPickerDialog.open) this.dom.trackPickerDialog.close();
    const studio = await this.subsystems.ensureTrackForge();
    studio.openWithTrack(track ?? null);
    if (!this.dom.trackForgeDialog.open) this.dom.trackForgeDialog.showModal();
  }

  private refreshMenu(): void {
    this.ensureValidChampSelection();
    const { state } = this;
    const allTracks = this.getAllAvailableTracks();
    const track = this.resolveTrackById(state.selectedTrackId);
    const car = this.resolvePlayerCarSpec(state.selectedCarId);
    this.renderer?.setMenuShowcase(car, track);
    const p2pSnapshot =
      this.p2pCtrl?.getSnapshot() ??
      buildIdleP2PSnapshot({
        trackId: state.selectedTrackId,
        laps: state.p2pLaps,
        aiCount: state.p2pAiCount,
        difficulty: state.settings.difficulty,
        raceCc: state.settings.raceCc,
        noContact: state.p2pNoContact,
        damageEnabled: state.p2pDamageEnabled,
        ruleset: state.p2pRuleset,
        visibility: state.p2pVisibility,
        region: state.p2pRegion,
      });

    renderMainMenu(
      this.dom.menuLayer,
      {
        activeMode: state.gameMode,
        arcadeRuleset: state.arcadeRuleset,
        cups: TRACK_CUPS,
        selectedCupId: state.selectedCupId,
        tracks: allTracks,
        allCars: ALL_CARS.map((c) => applyLiveryToCarSpec(c, state.racerProfile)),
        progressCars: PROGRESS_CARS.map((c) => applyLiveryToCarSpec(c, state.racerProfile)),
        carClassFilter: state.carClassFilter,
        selectedTrackId: state.selectedTrackId,
        selectedCarId: state.selectedCarId,
        splitCarIds: state.splitCarIds,
        splitAiCount: state.splitAiCount,
        ghostTarget: state.ghostTarget,
        importedGhost: state.importedGhost,
        settings: state.settings,
        saveData: state.saveData,
        bestRecords: state.bestRecords,
        vrSupported: state.vrSupported,
        dualsenseStatus: this.subsystems.getDualSenseStatus(),
        atprotoSession: this.auth.getSession(),
        jetstreamConnected: this.leaderboard.getSyncStatus().jetstreamConnected,
        p2pSnapshot,
        p2pAiCount: state.p2pAiCount,
        p2pLaps: state.p2pLaps,
        p2pNoContact: state.p2pNoContact,
        p2pDamageEnabled: state.p2pDamageEnabled,
        p2pRuleset: state.p2pRuleset,
        p2pVisibility: state.p2pVisibility,
        p2pRegion: state.p2pRegion,
        p2pPublicLobbies: state.p2pPublicLobbies,
        p2pScanning: state.p2pScanning,
        p2pScanStatus: state.p2pScanStatus,
        dailyChallenge: this.dailyChallenge,
        rivalAlerts: state.rivalAlerts,
        statusBanner: state.statusBanner,
      },
      {
        onSelectMode: (mode) => {
          state.gameMode = mode;
          state.statusBanner = null;
          this.refreshMenu();
        },
        onSelectArcadeRuleset: (ruleset) => {
          state.arcadeRuleset = ruleset;
          this.refreshMenu();
        },
        onStartDailyChallenge: () => {
          if (!this.dailyChallenge) return;
          state.gameMode = 'time-attack';
          state.ghostTarget = 'rival-pack';
          this.setSelectedTrackAndCup(
            this.dailyChallenge.track.id,
            this.dailyChallenge.track.cupId,
          );
          state.selectedCarId = this.dailyChallenge.car.id;
          void this.launchRaceForCurrentSelection({ dailyAnchor: this.dailyChallenge.anchor });
        },
        onReclaimRivalCrown: (record) => {
          void this.startRaceAgainstRecord(record);
        },
        onOpenTrackPicker: () => void this.openTrackPickerDialog(),
        onOpenCarPicker: () => void this.openCarPickerDialog(),
        onOpenTrackForge: () => {
          const cur = this.resolveTrackById(state.selectedTrackId);
          void this.openTrackForge(cur.isCustom ? cur : undefined);
        },
        onSelectSplitCar: (slot, carId) => {
          state.splitCarIds[slot] = carId;
          if (slot === 0) state.selectedCarId = carId;
          this.refreshMenu();
        },
        onChangeSplitAi: (count) => {
          state.splitAiCount = count;
          this.refreshMenu();
        },
        onSelectGhostTarget: (target) => {
          state.ghostTarget = target;
          this.refreshMenu();
        },
        onChangeP2PAi: (count) => {
          state.p2pAiCount = count;
          this.p2pCtrl?.updateConfigIfHost({ aiCount: count });
          this.refreshMenu();
        },
        onChangeP2PLaps: (laps) => {
          state.p2pLaps = laps;
          this.p2pCtrl?.updateConfigIfHost({ laps });
          this.refreshMenu();
        },
        onChangeP2PNoContact: (noContact) => {
          state.p2pNoContact = noContact;
          this.p2pCtrl?.updateConfigIfHost({ noContact });
          this.refreshMenu();
        },
        onChangeP2PDamage: (damageEnabled) => {
          state.p2pDamageEnabled = damageEnabled;
          this.p2pCtrl?.updateConfigIfHost({ damageEnabled });
          this.refreshMenu();
        },
        onChangeP2PRuleset: (ruleset) => {
          state.p2pRuleset = ruleset;
          this.p2pCtrl?.updateConfigIfHost({ ruleset });
          this.refreshMenu();
        },
        onChangeP2PVisibility: (visibility) => {
          state.p2pVisibility = visibility;
          this.p2pCtrl?.updateConfigIfHost({ visibility });
          this.refreshMenu();
        },
        onChangeP2PRegion: (region) => {
          state.p2pRegion = region;
          this.p2pCtrl?.updateConfigIfHost({ region });
          if (this.p2pCtrl?.session) {
            state.p2pPublicLobbies = this.p2pCtrl.session.getDiscoveredLobbies(region);
          }
          this.refreshMenu();
        },
        onQuickPlayP2P: () => void this.ensureP2P().then((p) => p.runQuickPlay()),
        onScanP2PLobbies: () => void this.ensureP2P().then((p) => p.scanPublicLobbies()),
        onJoinPublicLobby: (uri) => void this.ensureP2P().then((p) => p.joinPublicLobby(uri)),
        onHostP2PAtproto: () => void this.ensureP2P().then((p) => p.hostAtproto()),
        onHostP2PManual: () => void this.ensureP2P().then((p) => p.hostManual()),
        onJoinP2PInput: async (raw) => (await this.ensureP2P()).joinInput(raw),
        onOpenP2PDialog: () => void this.ensureP2P().then((p) => p.openDialog()),
        onStartRace: () => void this.startSelectedMode(),
        onOpenSettings: () => void this.openSettingsDialog(),
        onOpenControls: () => void this.openControls('gamepad', 'none'),
        onOpenGhostDialog: () => void this.openGhostDialog(),
        onOpenAuthDialog: () => void this.openAuthDialog(),
        onEnterVR: () => void this.handleEnterVR(),
        onConnectDualSense: () => void this.subsystems.handleConnectDualSense(),
        onUpdateSettings: (patch) => this.updateSettings(patch),
      },
    );
  }

  private async handleEnterVR(): Promise<void> {
    if (this.state.mode === 'menu') await this.startSelectedMode();
    const renderer = await this.ensureRenderer();
    if (!renderer) return;
    await renderer.webxr.enterVR();
  }

  private async startSelectedMode(): Promise<void> {
    this.state.statusBanner = null;
    if (this.state.gameMode === 'online-p2p') {
      const p2p = await this.ensureP2P();
      if (p2p.isActive()) {
        p2p.openDialog();
      } else if (this.auth.isSignedIn()) {
        await p2p.hostAtproto();
      } else {
        await p2p.hostManual();
      }
      return;
    }
    if (this.state.gameMode === 'championship') {
      this.ensureValidChampSelection();
      const cup = TRACK_CUPS.find((c) => c.id === this.state.selectedCupId) ?? TRACK_CUPS[0];
      this.championship = createChampionshipSession(
        cup.id,
        cup.name,
        getTracksForCup(cup.id),
        this.state.selectedCarId,
        this.activeDriverHandle(),
      );
      this.state.selectedTrackId = this.championship.trackIds[0];
    } else {
      this.championship = null;
    }
    await this.launchRaceForCurrentSelection();
  }

  private handleReturnToTrackForge(): void {
    const activeTr = this.sim?.config.track;
    const targetTrack = activeTr?.isCustom
      ? activeTr
      : (this.state.forgePlaytestTrack ?? undefined);
    const keepCurrentDraft = Boolean(
      this.state.forgePlaytestTrack &&
      targetTrack &&
      this.state.forgePlaytestTrack.id === targetTrack.id &&
      this.subsystems.trackForge,
    );
    this.returnToMenu();
    if (keepCurrentDraft && this.subsystems.trackForge) {
      if (!this.dom.trackForgeDialog.open) this.dom.trackForgeDialog.showModal();
      return;
    }
    void this.openTrackForge(targetTrack);
  }

  private maybeArmRollingClipBuffer(trackName: string): void {
    if (!this.state.settings.instantClipBuffer || isCoarsePointerDevice()) return;
    void this.subsystems.ensureClipRecorder().then((rec) => {
      if (this.state.mode === 'race') {
        rec.startRollingBuffer(this.dom.canvas, trackName);
      }
    });
  }

  private async handleCaptureHighlightClip(): Promise<void> {
    if (this.state.mode !== 'race' || !this.sim) return;
    const [{ runRaceHighlightClipFlow }, recorder] = await Promise.all([
      import('./app/clipRecorder'),
      this.subsystems.ensureClipRecorder(),
    ]);
    await runRaceHighlightClipFlow({
      recorder,
      canvas: this.dom.canvas,
      trackName: this.sim.config.track.name,
      canAutoPause:
        !this.state.paused && this.sim.phase === 'racing' && this.state.gameMode !== 'online-p2p',
      onToast: (text, kind, ms) => this.setLapToast(text, kind, ms),
      onAutoPause: () => {
        this.state.paused = true;
      },
      onAutoResume: () => {
        if (this.state.mode === 'race' && !this.dom.pauseDialog.open) {
          this.state.paused = false;
          this.lastFrameMs = performance.now();
        }
      },
    });
  }

  private async handleOpenReadyClip(): Promise<void> {
    const rec = this.subsystems.clipRecorder;
    const clip = rec?.getLatestClip();
    if (!clip) {
      await this.handleCaptureHighlightClip();
      return;
    }
    const mod = await import('./app/clipRecorder');
    mod.showClipPreviewModal(clip);
  }

  private buildOnlinePeersList(payload: P2PRaceStartPayload, localSlot: number) {
    return payload.peers.map((p) => {
      const baseSpec = resolveCarSpecById(p.carId) ?? PROGRESS_CARS[0];
      const isLocal = p.slot === localSlot;
      const spec = p.livery
        ? applyDirectLiveryToCarSpec(baseSpec, p.livery)
        : isLocal
          ? applyLiveryToCarSpec(baseSpec, this.state.racerProfile)
          : baseSpec;
      return { slot: p.slot, handle: p.handle, avatarUrl: p.avatar, spec, isLocal };
    });
  }

  private async launchOnlineP2PRace(
    payload: P2PRaceStartPayload,
    localSlot: number,
  ): Promise<void> {
    const myLaunchSeq = ++this.launchSeq;
    const [renderer, sound, haptics, hud] = await Promise.all([
      this.ensureRenderer(),
      this.subsystems.ensureSoundEngine(),
      this.subsystems.ensureHaptics(),
      this.subsystems.ensureHud(),
    ]);
    if (!renderer || myLaunchSeq !== this.launchSeq) return;

    let track =
      ALL_TRACKS.find((t) => t.id === payload.trackId) ??
      this.trackHub.getAllCustomTracks().find((t) => t.id === payload.trackId);
    if (!track && (payload.trackUri || payload.trackShareCode)) {
      try {
        track = await this.trackHub.importTrackFromInput(
          payload.trackUri ?? payload.trackShareCode ?? '',
        );
      } catch {
        // Fall back to default canonical circuit if custom track unavailable
      }
    }
    track = track ?? ALL_TRACKS[0];
    this.state.selectedTrackId = track.id;
    this.state.selectedCupId = track.cupId;
    this.state.gameMode = 'online-p2p';

    const onlinePeers = this.buildOnlinePeersList(payload, localSlot);
    const localPeer = onlinePeers.find((p) => p.isLocal) ?? onlinePeers[0];

    this.p2pCtrl?.resetForRace();
    const onlineRole = this.p2pCtrl?.session?.getRole() === 'host' ? 'host' : 'guest';
    const nextSim = new RaceSimulation({
      track,
      playerSpec: localPeer.spec,
      allSpecs: PROGRESS_CARS,
      aiCount: payload.aiCount,
      difficulty: payload.difficulty,
      raceCc: sanitizeRaceCc(payload.raceCc),
      laps: payload.laps,
      manualTransmission: this.state.settings.manualTransmission,
      playerName: localPeer.handle,
      rngSeed: payload.rngSeed,
      onlinePeers,
      noRemoteContact: payload.noContact,
      damageEnabled: payload.damageEnabled,
      ruleset: payload.ruleset ?? 'standard',
      onlineRole,
      timeAttack: false,
    });
    // Sync countdown length with host RTT compensation
    nextSim.countdownSec = Math.max(1.8, 2.8 + payload.countdownDelayMs * 0.001);

    this.raceReady = false;
    this.finishHandled = false;
    await Promise.all([
      renderer.loadRace(nextSim),
      this.willNeedTouchControls(nextSim, false)
        ? this.subsystems.ensureTouchControls()
        : Promise.resolve(),
    ]);
    if (myLaunchSeq !== this.launchSeq) return;

    this.sim = nextSim;
    this.playerCameraModes.fill(this.state.settings.cameraMode);
    this.playerLookBack.fill(false);
    this.spectateActive = false;
    this.spectateCarIndex = null;
    this.spectateTvDirector = true;
    this.finalLapBannerUntilMs = 0;
    this.isNewBestLap = false;
    this.finishUnlocks = undefined;
    this.activeGhost = null;
    this.activeGhostPack = [];
    this.activeGhostDeltaMs = null;
    this.lapToast = null;
    this.state.paused = false;
    this.state.mode = 'race';
    this.raceReady = true;
    if (this.dom.p2pDialog.open) this.dom.p2pDialog.close();
    this.dom.menuLayer.classList.add('hidden');

    this.ghostRecorder = new GhostRecorder(track.id, localPeer.spec.id, localPeer.handle);
    haptics.reset();
    hud.show();
    hud.resetForRace(this.sim, this.state.settings, { championship: null });
    this.syncTouchControlsVisibility();
    renderer.setGhostCar(null);
    sound.startRaceAudio(localPeer.spec.engineTimbre, track.theme, this.state.settings);
    this.maybeArmRollingClipBuffer(track.name);
    this.lastFrameMs = performance.now();
    this.dom.srStatus.textContent = `Starting live P2P race on ${track.name} with ${onlinePeers.length} drivers.`;
  }

  private restartCurrentRace(): void {
    if (this.state.gameMode === 'online-p2p' && this.p2pCtrl?.isActive()) {
      this.p2pCtrl.handleRestartInP2P();
      return;
    }
    void this.launchRaceForCurrentSelection();
  }

  private startNextChampionshipRound(): void {
    if (!this.championship || this.championship.completed) {
      this.returnToMenu();
      return;
    }
    this.state.selectedTrackId =
      this.championship.trackIds[this.championship.currentRound] ?? ALL_TRACKS[0].id;
    this.state.selectedCarId = this.championship.playerCarId;
    void this.launchRaceForCurrentSelection();
  }

  private getEffectiveRefereeUrl(): string {
    return (this.injectedRefereeUrl ?? this.state.settings.refereeUrl).trim();
  }

  private async launchRaceForCurrentSelection(opts?: { dailyAnchor?: string }): Promise<void> {
    const myLaunchSeq = ++this.launchSeq;
    const { state } = this;
    this.replayInspect = null;
    this.activeRefereeSession = null;
    this.activeRunAnchor = '';
    const track = this.resolveTrackById(state.selectedTrackId);
    const car = this.resolvePlayerCarSpec(state.selectedCarId);
    const setup = buildRaceLaunchSetup({
      gameMode: state.gameMode,
      arcadeRuleset: state.arcadeRuleset,
      track,
      car,
      splitCarIds: state.splitCarIds,
      splitAiCount: state.splitAiCount,
      driverHandle: this.activeDriverHandle(),
      settings: state.settings,
    });

    // Resolve any Time Attack ghost (single or multi-ghost Rival Pack) + lazy engines BEFORE Referee timer
    const [ghostResult, sound, haptics, hud] = await Promise.all([
      setup.isTA
        ? import('./app/ghostPack').then(({ resolveTimeAttackGhostPack }) =>
            resolveTimeAttackGhostPack({
              gameMode: state.gameMode,
              ghostTarget: state.ghostTarget,
              importedGhost: state.importedGhost,
              sim: setup.sim,
              leaderboard: this.leaderboard,
              signedIn: this.auth.isSignedIn(),
            }),
          )
        : Promise.resolve({ primaryGhost: null, pack: [] as GhostPackEntry[] }),
      this.subsystems.ensureSoundEngine(),
      this.subsystems.ensureHaptics(),
      this.subsystems.ensureHud(),
    ]);
    if (myLaunchSeq !== this.launchSeq) return;

    // Bind cryptographic time/pacing anchor into ExecutionChainHasher H_0 right before 3..2..1..GO!
    const proofMod = setup.isTA ? await import('./app/proofSession') : null;
    const anchorInfo = proofMod
      ? await proofMod.resolveTimeAttackAnchor({
          isTA: setup.isTA,
          dailyAnchor: opts?.dailyAnchor,
          refereeUrl: this.getEffectiveRefereeUrl(),
          trackId: track.id,
          carId: car.id,
          did: this.auth.getSession()?.did,
          manualTransmission: state.settings.manualTransmission,
        })
      : { refereeSession: null, anchor: '' };
    if (myLaunchSeq !== this.launchSeq) return;

    const renderer = await this.ensureRenderer();
    if (!renderer || myLaunchSeq !== this.launchSeq) return;

    this.raceReady = false;
    this.finishHandled = false;
    await Promise.all([
      renderer.loadRace(setup.sim),
      this.willNeedTouchControls(setup.sim, false)
        ? this.subsystems.ensureTouchControls()
        : Promise.resolve(),
    ]);
    if (myLaunchSeq !== this.launchSeq) return;

    this.sim = setup.sim;
    this.activeRefereeSession = anchorInfo.refereeSession;
    this.activeRunAnchor = anchorInfo.anchor;
    this.playerCameraModes.fill(state.settings.cameraMode);
    this.playerLookBack.fill(false);
    this.spectateActive = false;
    this.spectateCarIndex = null;
    this.spectateTvDirector = true;
    this.finalLapBannerUntilMs = 0;
    this.isNewBestLap = false;
    this.finishUnlocks = undefined;
    this.activeGhostDeltaMs = null;
    this.lapToast = null;
    state.paused = false;
    state.mode = 'race';
    this.raceReady = true;
    this.dom.menuLayer.classList.add('hidden');

    this.ghostRecorder = !setup.isSplit
      ? new GhostRecorder(track.id, car.id, setup.driverHandle)
      : null;
    this.inputProofRecorder =
      setup.isTA && proofMod
        ? proofMod.createTimeAttackProofRecorder({
            trackId: track.id,
            carId: car.id,
            driverHandle: setup.driverHandle,
            manualTransmission: state.settings.manualTransmission,
            anchor: this.activeRunAnchor,
          })
        : null;

    if (setup.isTA && this.activeRefereeSession) {
      this.setLapToast('LIVE REFEREE PACING ACTIVE · COMPLETE UNPAUSED FOR LIVE ★', 'info', 4500);
    } else if (setup.isTA && this.activeRunAnchor.startsWith('drand:')) {
      this.setLapToast(`DAILY CIRCUIT ANCHORED (${this.activeRunAnchor})`, 'info', 4500);
    }

    haptics.reset();
    this.input.markMenuTransition(260);
    hud.show();
    hud.resetForRace(this.sim, state.settings, { championship: this.championship });
    hud.setControlHints(this.input.getBindings(), this.input.getPrimaryGamepad());
    this.syncTouchControlsVisibility();

    this.activeGhost = ghostResult.primaryGhost;
    this.activeGhostPack = ghostResult.pack;
    renderer.setGhostCars(this.activeGhostPack);

    sound.startRaceAudio(setup.humanSpecs[0].engineTimbre, track.theme, state.settings);
    this.maybeArmRollingClipBuffer(track.name);
    this.lastFrameMs = performance.now();
    this.dom.srStatus.textContent = `Starting ${state.gameMode} on ${track.name} in ${setup.humanSpecs[0].name}.`;
  }

  private returnToMenu(): void {
    this.launchSeq++;
    this.subsystems.clipRecorder?.stopAll();
    this.subsystems.sound?.stopRaceAudio();
    this.subsystems.haptics?.stopAll();
    this.state.mode = 'menu';
    this.raceReady = false;
    this.state.paused = false;
    this.sim = null;
    this.activeGhost = null;
    this.activeGhostPack = [];
    this.activeGhostDeltaMs = null;
    this.ghostRecorder = null;
    this.inputProofRecorder = null;
    this.replayInspect = null;
    this.spectateActive = false;
    this.spectateCarIndex = null;
    this.activeRefereeSession = null;
    this.activeRunAnchor = '';
    this.championship = null;
    this.subsystems.hud?.hide();
    this.subsystems.touchControls?.setVisible(false);
    this.dom.menuLayer.classList.remove('hidden');
    this.state.bestRecords = loadLocalBestRecords();
    this.refreshMenu();
  }

  private cycleCamera(slot = 0): void {
    if (slot === 0 && this.spectateActive) {
      this.spectateTvDirector = !this.spectateTvDirector;
      return;
    }
    const current = this.playerCameraModes[slot] ?? this.state.settings.cameraMode;
    const next = CAMERA_CYCLE[(CAMERA_CYCLE.indexOf(current) + 1) % CAMERA_CYCLE.length];
    this.playerCameraModes[slot] = next;
    if (slot === 0) this.updateSettings({ cameraMode: next });
  }

  private getSpectatableCars(sim: RaceSimulation): RaceSimulation['cars'] {
    const activeHumans = sim.cars.filter((c) => c.isRemoteHuman && !c.finished && !c.eliminated);
    if (activeHumans.length > 0) return activeHumans.sort((a, b) => a.position - b.position);
    const activeOthers = sim.cars.filter((c) => !c.isPlayer && !c.eliminated && !c.finished);
    if (activeOthers.length > 0) return activeOthers.sort((a, b) => a.position - b.position);
    return sim.cars.filter((c) => !c.isPlayer).sort((a, b) => a.position - b.position);
  }

  private setSpectateActive(active: boolean): void {
    if (!active || !this.sim) {
      this.spectateActive = false;
      this.spectateCarIndex = null;
      this.syncTouchControlsVisibility();
      return;
    }
    const candidates = this.getSpectatableCars(this.sim);
    if (candidates.length === 0) {
      this.spectateActive = false;
      this.spectateCarIndex = null;
      this.syncTouchControlsVisibility();
      return;
    }
    this.spectateActive = true;
    if (
      this.spectateCarIndex === null ||
      !candidates.some((c) => c.index === this.spectateCarIndex)
    ) {
      this.spectateCarIndex = candidates[0].index;
    }
    this.syncTouchControlsVisibility();
  }

  private cycleSpectateTarget(delta: number): void {
    if (!this.sim || !this.spectateActive) return;
    const candidates = this.getSpectatableCars(this.sim);
    if (candidates.length === 0) return;
    const curIdx = candidates.findIndex((c) => c.index === this.spectateCarIndex);
    const nextIdx = ((curIdx < 0 ? 0 : curIdx) + delta + candidates.length) % candidates.length;
    this.spectateCarIndex = candidates[nextIdx].index;
  }

  private handleP2PReactionShortcut(code: string): void {
    if (this.state.gameMode !== 'online-p2p' || !this.p2pCtrl?.isActive()) return;
    const rxMap: Record<string, P2PReactionId> = {
      Digit1: 'gg',
      Digit2: 'nice-pass',
      Digit3: 'my-bad',
      Digit4: 'rematch',
    };
    const rx = rxMap[code];
    if (rx) this.p2pCtrl.sendReaction(rx);
  }

  private handleRaceShortcutKey(e: KeyboardEvent): void {
    if (this.state.mode !== 'race' || this.state.paused) return;
    const tag = (e.target as HTMLElement | null)?.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
    if (this.getOrderedModalDialogs().some((d) => d.open) || this.dom.pauseDialog.open) return;

    if (e.code === 'F9') {
      e.preventDefault();
      void this.handleCaptureHighlightClip();
      return;
    }

    if (this.spectateActive && (e.code === 'KeyQ' || e.code === 'KeyE')) {
      this.cycleSpectateTarget(e.code === 'KeyQ' ? -1 : 1);
      return;
    }
    this.handleP2PReactionShortcut(e.code);
  }

  private getActiveUiScope(): HTMLElement | null {
    const openDialog = [...this.getOrderedModalDialogs(), this.dom.pauseDialog].find((d) => d.open);
    if (openDialog) return openDialog;
    if (this.state.mode === 'race' && this.sim?.phase === 'finished') {
      const fin = this.dom.hudLayer.querySelector<HTMLElement>('.hud-finish-overlay:not(.hidden)');
      if (fin) return fin;
    }
    if (this.state.mode === 'race' && this.replayInspect) {
      const pc = this.dom.hudLayer.querySelector<HTMLElement>('[data-proof-cam]:not(.hidden)');
      if (pc) return pc;
    }
    return this.state.mode === 'menu' ? this.dom.menuLayer : null;
  }

  private handleGamepadBack(): void {
    const openModal = this.getOrderedModalDialogs().find((d) => d.open);
    if (openModal) {
      openModal.close();
      return;
    }
    if (this.dom.pauseDialog.open) {
      this.dom.pauseDialog.close('resume');
      return;
    }
    if (this.state.mode === 'race' && (this.sim?.phase === 'finished' || this.replayInspect)) {
      if (this.state.gameMode === 'online-p2p' && this.p2pCtrl?.isActive()) {
        this.p2pCtrl.handleRestartInP2P();
        return;
      }
      this.returnToMenu();
    }
  }

  private openPause(): void {
    const anyBlockingOpen = [
      this.dom.pauseDialog,
      this.dom.controlsDialog,
      this.dom.settingsDialog,
      this.dom.ghostDialog,
      this.dom.authDialog,
      this.dom.p2pDialog,
    ].some((d) => d.open);
    if (this.state.mode !== 'race' || anyBlockingOpen) return;

    this.state.paused = true;
    this.subsystems.haptics?.stopAll();
    this.syncTouchControlsVisibility();
    if (this.activeRefereeSession) {
      this.activeRefereeSession = null;
      this.setLapToast('PAUSED · LIVE REFEREE STAMP CLEARED (RESTART FOR LIVE ★)', 'info', 5500);
    }
    const pauseForgeBtn = this.dom.pauseDialog.querySelector<HTMLElement>('[data-pause-forge]');
    if (pauseForgeBtn) {
      pauseForgeBtn.classList.toggle('hidden', !this.sim?.config.track.isCustom);
    }
    const isP2PActive = this.state.gameMode === 'online-p2p' && Boolean(this.p2pCtrl?.isActive());
    const pauseRestartBtn =
      this.dom.pauseDialog.querySelector<HTMLButtonElement>('button[value="restart"]');
    if (pauseRestartBtn) {
      pauseRestartBtn.textContent = isP2PActive ? 'RETURN TO ROOM LOBBY' : 'RESTART RACE';
    }
    const pauseMenuBtn =
      this.dom.pauseDialog.querySelector<HTMLButtonElement>('button[value="menu"]');
    if (pauseMenuBtn) {
      pauseMenuBtn.textContent = isP2PActive ? 'EXIT RACE (STAY IN ROOM)' : 'EXIT TO MENU';
    }
    this.dom.pauseDialog.showModal();
    this.gamepadNav.syncSnapshot();
  }

  private closeAllPauseDialogs(): void {
    this.state.paused = false;
    this.controlsReturnTo = 'none';
    for (const dlg of [
      this.dom.controlsDialog,
      this.dom.settingsDialog,
      this.dom.ghostDialog,
      this.dom.authDialog,
    ]) {
      if (dlg.open) dlg.close();
    }
    if (this.dom.pauseDialog.open) this.dom.pauseDialog.close('resume');
    this.input.markMenuTransition();
    this.gamepadNav.syncSnapshot();
    this.syncTouchControlsVisibility();
  }

  private togglePause(viaEscape: boolean): boolean {
    if (this.state.mode !== 'race') return false;
    const now = performance.now();
    if (!viaEscape && now - this.lastPauseToggleMs < 220) return true;

    const anyPauseRelatedOpen = [
      this.dom.controlsDialog,
      this.dom.settingsDialog,
      this.dom.pauseDialog,
      this.dom.ghostDialog,
      this.dom.authDialog,
    ].some((d) => d.open);

    if (anyPauseRelatedOpen) {
      if (viaEscape) return false;
      this.lastPauseToggleMs = now;
      // Direct unpause via Options / Touchpad / P resumes cleanly even from sub-dialogs without flicker!
      this.closeAllPauseDialogs();
      return true;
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
    void this.subsystems.ensureHaptics();
    const ctrl = await this.subsystems.ensureControlsCtrl();
    ctrl.setData(
      this.input.getBindings(),
      this.state.settings,
      this.subsystems.getDualSenseStatus(),
    );
    ctrl.open(tab);
    if (!this.dom.controlsDialog.open) this.dom.controlsDialog.showModal();
  }

  private async startRaceAgainstRecord(record: LapRecord): Promise<void> {
    try {
      const resolved = await resolveGhostForRecord(record, this.leaderboard);
      if (!resolved) return;
      this.state.importedGhost = resolved.ghost;
      this.state.latestGhostCode = resolved.ghostCode;
      const matchedTrack = this.getAllAvailableTracks().find((t) => t.id === record.trackId);
      if (matchedTrack) {
        this.state.selectedTrackId = matchedTrack.id;
        this.state.selectedCupId = matchedTrack.cupId;
      }
      this.state.gameMode = 'time-attack';
      this.state.ghostTarget = 'custom';
      if (this.dom.ghostDialog.open) this.dom.ghostDialog.close();
      await this.launchRaceForCurrentSelection();
    } catch {
      // Ignore corrupt stored record
    }
  }

  private async startWatchProofReplay(record: LapRecord): Promise<void> {
    const myLaunchSeq = ++this.launchSeq;
    try {
      const { prepareProofReplaySession } = await import('./app/proofSession');
      const prepared = await prepareProofReplaySession(record, this.getAllAvailableTracks());
      if (!prepared) return;

      if (this.dom.ghostDialog.open) this.dom.ghostDialog.close();
      this.subsystems.sound?.stopRaceAudio();
      this.subsystems.haptics?.stopAll();
      const [renderer, sound, hud] = await Promise.all([
        this.ensureRenderer(),
        this.subsystems.ensureSoundEngine(),
        this.subsystems.ensureHud(),
      ]);
      if (!renderer || myLaunchSeq !== this.launchSeq) return;

      this.state.selectedTrackId = prepared.track.id;
      this.state.selectedCupId = prepared.track.cupId;
      this.state.selectedCarId = prepared.spec.id;
      this.state.gameMode = 'time-attack';

      this.raceReady = false;
      await renderer.loadRace(prepared.sim);
      if (myLaunchSeq !== this.launchSeq) return;

      this.sim = prepared.sim;
      this.replayInspect = prepared.replayInspect;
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
      this.playerLookBack.fill(false);
      this.finalLapBannerUntilMs = 0;
      this.state.paused = false;
      this.state.mode = 'race';
      this.raceReady = true;
      this.dom.menuLayer.classList.add('hidden');

      hud.show();
      hud.resetForRace(this.sim, this.state.settings, { championship: null });
      this.subsystems.touchControls?.setVisible(false);
      renderer.setGhostCar(null);
      sound.startRaceAudio(prepared.spec.engineTimbre, prepared.track.theme, this.state.settings);
      this.lastFrameMs = performance.now();
    } catch (err) {
      this.state.statusBanner = `Speedrun Proof Cam failed: ${err instanceof Error ? err.message : 'invalid BSC2 proof'}`;
      if (this.state.mode === 'menu') this.refreshMenu();
    }
  }

  private setLapToast(text: string, kind: 'info' | 'ok' | 'err', durationMs = 6500): void {
    this.lapToast = { text, kind, expiresMs: performance.now() + durationMs };
    this.state.lastPublishNotice = { text, kind };
    this.dom.srStatus.textContent = text;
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
    const willAutoPublish = Boolean(
      session && this.state.settings.autoPublishLaps && isSoloTimeAttack,
    );
    const shortHash = completedProof ? completedProof.proofHash.slice(7, 15) : '';
    this.setLapToast(
      willAutoPublish
        ? `LAP ${lapTimeStr}${shortHash ? ` · PROOF ${shortHash}…` : ''} · PUBLISHING TO @${session!.handle} PDS...`
        : `LAP ${lapTimeStr} · SAVING GHOST...`,
      'info',
      10000,
    );

    const task = import('./app/proofSession').then(({ processCompletedGhostLap }) =>
      processCompletedGhostLap({
        completed,
        completedProof,
        isSoloTimeAttack,
        willAutoPublish,
        session,
        refSession: this.activeRefereeSession,
        leaderboard: this.leaderboard,
        telemetry: this.telemetry,
        onEncodedGhostCode: (code) => {
          this.state.latestGhostCode = code;
        },
        onToast: (text, kind, durationMs) => this.setLapToast(text, kind, durationMs),
        onStatusBanner: (banner) => {
          this.state.statusBanner = banner;
        },
        onMaybeUpdatePbGhost: (lapGhost) => {
          if (this.state.gameMode !== 'time-attack') return;
          const spec = ALL_CARS.find((c) => c.id === lapGhost.carId) ?? PROGRESS_CARS[0];
          if (this.state.ghostTarget === 'pb') {
            if (!this.activeGhost || lapGhost.lapMs < this.activeGhost.lapMs) {
              this.activeGhost = lapGhost;
              this.activeGhostPack = [
                { ghost: lapGhost, archetype: spec.archetype, accentHex: '#34d399' },
              ];
              this.renderer?.setGhostCars(this.activeGhostPack);
            }
          } else if (this.state.ghostTarget === 'rival-pack') {
            const existingIdx = this.activeGhostPack.findIndex(
              (e) => e.ghost.handle === 'YOU (PB)',
            );
            const pbNamed = { ...lapGhost, handle: 'YOU (PB)' };
            if (
              existingIdx >= 0 &&
              lapGhost.lapMs >= this.activeGhostPack[existingIdx].ghost.lapMs
            ) {
              return;
            }
            const entry: GhostPackEntry = {
              ghost: pbNamed,
              archetype: spec.archetype,
              accentHex: '#34d399',
            };
            if (existingIdx >= 0) this.activeGhostPack[existingIdx] = entry;
            else this.activeGhostPack = [entry, ...this.activeGhostPack].slice(0, 4);
            this.renderer?.setGhostCars(this.activeGhostPack);
          }
        },
        onApplyLapProgression: (trackId, lapMs) => {
          const prog = applyRaceProgression(this.state.saveData, {
            trackId,
            finishPosition: 1,
            bestLapMs: lapMs,
            tracks: ALL_TRACKS,
            cars: PROGRESS_CARS,
            isChampionship: false,
          });
          let nextSave = prog.next;
          if (this.activeRunAnchor.startsWith('drand:') && this.dailyChallenge) {
            nextSave = recordDailyCompletion(nextSave, this.dailyChallenge.dateUtc);
          }
          this.state.saveData = nextSave;
          persistSaveData(this.state.saveData);
        },
        onAfterSaveRefresh: () => {
          if (this.dom.ghostDialog.open) void this.modals?.refreshGhost();
          if (this.state.mode === 'menu') this.refreshMenu();
        },
      }),
    );

    this.pendingLapSave = task;
    void task.finally(() => {
      if (this.pendingLapSave === task) this.pendingLapSave = null;
    });
  }

  private handleRaceFinish(sim: RaceSimulation): void {
    if (this.finishHandled) return;
    this.finishHandled = true;
    this.subsystems.clipRecorder?.finalizeRollingAtFinish();
    this.subsystems.touchControls?.setVisible(false);
    const result = computeRaceFinishProgression({
      sim,
      saveData: this.state.saveData,
      gameMode: this.state.gameMode,
      championship: this.championship,
    });
    this.state.saveData = result.saveData;
    this.championship = result.championship;
    this.finishUnlocks = result.finishUnlocks;
    if (this.state.gameMode === 'online-p2p') {
      this.p2pCtrl?.recordRaceFinishInSeries(sim, false);
    }
  }

  private installDebugSnapshot(): void {
    window.__BSC_DEBUG__ = () =>
      buildAppDebugSnapshot({
        mode: this.state.mode,
        gameMode: this.state.gameMode,
        paused: this.state.paused,
        settings: this.state.settings,
        playerCameraModes: this.playerCameraModes,
        sim: this.sim,
        selectedCupId: this.state.selectedCupId,
        selectedTrackId: this.state.selectedTrackId,
        selectedCarId: this.state.selectedCarId,
        customTrackCount: this.trackHub.getAllCustomTracks().length,
        forgeOpen: this.dom.trackForgeDialog.open,
        dualsenseStatus: this.subsystems.getDualSenseStatus(),
        atprotoSignedIn: this.auth.isSignedIn(),
        atprotoHandle: this.auth.getSession()?.handle ?? null,
        syncStatus: this.leaderboard.getSyncStatus(),
        lastPublishNotice: this.state.lastPublishNotice?.text ?? null,
        p2pStats: this.p2pCtrl?.getDebugStats() ?? {
          role: 'idle',
          connectedPeers: 0,
          rttMs: 0,
          telemetryRxCount: 0,
        },
        activeGhostHandle: this.activeGhost?.handle ?? null,
        ghostDeltaMs: this.activeGhostDeltaMs,
        latestGhostCode: this.state.latestGhostCode,
        saveData: this.state.saveData,
        vrSupported: this.state.vrSupported,
        replayInspect: this.replayInspect,
        dailyChallenge: this.dailyChallenge,
      });
  }

  private recordPlayerBestLapIfSet(sim: RaceSimulation): void {
    const p = sim.playerCar;
    if (p.bestLapMs === null) return;
    const saved = saveLocalLapRecord(sim.config.track.id, p.spec.id, p.bestLapMs, p.sectorTimesMs);
    if (saved.isNewBest) {
      this.isNewBestLap = true;
      this.state.bestRecords = loadLocalBestRecords();
      if (sim.config.timeAttack) {
        this.subsystems.sound?.playNewRecordStinger();
      }
    }
  }

  private handleArcadeStepEvents(
    sim: RaceSimulation,
    res: ReturnType<RaceSimulation['step']>,
  ): void {
    if (res.eliminatedCar) {
      const elim = res.eliminatedCar;
      this.subsystems.sound?.playKnockoutStinger();
      this.setLapToast(
        `💥 ${elim.name} KNOCKED OUT! (${sim.arcadeMode.survivorsLeft} LEFT)`,
        'info',
        3000,
      );
      if (this.state.gameMode === 'online-p2p') {
        this.p2pCtrl?.broadcastEliminationIfHost(
          elim.id,
          elim.eliminatedOrder,
          sim.arcadeMode.nextElimInSec,
        );
      }
      if (elim.isPlayer && sim.arcadeMode.survivorsLeft > 1) {
        this.setSpectateActive(true);
      }
    }
    if (res.checkpointExtendSec > 0 || res.comboBankedDelta >= 400) {
      this.subsystems.sound?.playTimeExtendStinger();
    }
    if (res.comboBroken) {
      this.subsystems.sound?.playKnockoutStinger();
    }
  }

  private handleRaceStepEvents(sim: RaceSimulation, res: ReturnType<RaceSimulation['step']>): void {
    if (res.countdownTick !== null) {
      const isGo = res.countdownTick === 0;
      this.subsystems.sound?.playCountdownBeep(isGo);
      this.subsystems.haptics?.pulseEvent(
        0,
        isGo ? 0.55 : 0.22,
        isGo ? 0.45 : 0.16,
        isGo ? 180 : 65,
        this.state.settings,
      );
      if (isGo && res.playerLaunchGrade && res.playerLaunchGrade !== 'none') {
        this.subsystems.sound?.playPerfectStartStinger(res.playerLaunchGrade);
        if (res.playerLaunchGrade === 'perfect' || res.playerLaunchGrade === 'good') {
          this.subsystems.haptics?.pulseEvent(
            0,
            res.playerLaunchGrade === 'perfect' ? 0.78 : 0.48,
            0.65,
            220,
            this.state.settings,
          );
        }
      }
    }
    if (res.finalLapTriggered) {
      this.finalLapBannerUntilMs = performance.now() + 2100;
      this.subsystems.sound?.playFinalLapStinger();
      this.subsystems.haptics?.pulseEvent(0, 0.55, 0.5, 220, this.state.settings);
    }
    if (res.playerLapCompleted || res.playerFinished) {
      this.subsystems.sound?.playLapChime(res.playerFinished);
      this.subsystems.haptics?.pulseEvent(
        0,
        res.playerFinished ? 0.65 : 0.32,
        0.45,
        res.playerFinished ? 240 : 110,
        this.state.settings,
      );
      this.recordPlayerBestLapIfSet(sim);
    }
    this.handleArcadeStepEvents(sim, res);
    if (sim.phase === 'finished') {
      if (this.spectateActive) {
        const humans = sim.cars.filter((c) => c.isPlayer || c.isRemoteHuman);
        const allHumansDone = humans.every((c) => c.finished);
        if (allHumansDone || sim.arcadeMode.ruleset === 'elimination') {
          this.setSpectateActive(false);
        }
      }
      this.handleRaceFinish(sim);
    }
  }

  private stepLiveRace(sim: RaceSimulation, dt: number, nowMs: number): void {
    const driverInputs = this.input.pollAll(
      dt,
      sim.humanCars.length,
      this.subsystems.touchControls?.readState(),
    );
    for (let i = 0; i < this.playerLookBack.length; i++) {
      this.playerLookBack[i] = Boolean(driverInputs[i]?.lookBack);
    }
    const recorder = this.ghostRecorder;
    const proofRecorder = this.inputProofRecorder;
    const playerRef = sim.playerCar;

    const p2p = this.p2pCtrl?.session ?? null;
    const isOnlineP2P = this.state.gameMode === 'online-p2p' && Boolean(p2p?.isActive());
    const res = sim.step(dt, driverInputs, {
      // Lock transmission setting during solo Time Attack so mid-session changes never break BSC2 proof chains
      manualTransmission: sim.config.timeAttack
        ? sim.config.manualTransmission
        : this.state.settings.manualTransmission,
      remoteInterpolator: isOnlineP2P ? (this.p2pCtrl?.interpolator ?? null) : null,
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
              if (completed) this.handleCompletedGhostLap(completed, completedProof);
            }
          : undefined,
    });

    if (isOnlineP2P) this.p2pCtrl?.syncLiveTelemetry(sim, dt);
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

  private updateRaceHud(sim: RaceSimulation, nowMs: number): void {
    if (!this.subsystems.hud) return;
    const activeLapToast =
      this.lapToast && nowMs < this.lapToast.expiresMs
        ? { text: this.lapToast.text, kind: this.lapToast.kind }
        : null;

    const spectateCar =
      this.spectateActive && this.spectateCarIndex !== null
        ? (sim.cars[this.spectateCarIndex] ?? null)
        : null;
    if (this.spectateActive && (!spectateCar || spectateCar.eliminated)) {
      const nextList = this.getSpectatableCars(sim);
      this.spectateCarIndex = nextList[0]?.index ?? null;
      if (this.spectateCarIndex === null) this.spectateActive = false;
    }
    const activeSpecCar =
      this.spectateActive && this.spectateCarIndex !== null
        ? (sim.cars[this.spectateCarIndex] ?? null)
        : null;
    const isOnlineP2P = this.state.gameMode === 'online-p2p';

    this.subsystems.hud.update(sim, this.state.settings, {
      isNewBestLap: this.isNewBestLap,
      playerCameraModes: this.playerCameraModes,
      lookBackActive: !this.replayInspect && !this.spectateActive && this.playerLookBack[0],
      finalLapBannerActive: nowMs < this.finalLapBannerUntilMs,
      referenceSectorMs: this.activeGhost?.sectorMs ?? null,
      personalBestSectorMs: this.state.bestRecords[sim.config.track.id]?.sectorMs ?? null,
      ghostLabel: this.activeGhost?.handle ?? null,
      ghostDeltaMs: this.activeGhostDeltaMs,
      hasRecordedGhost: this.state.latestGhostCode !== null,
      lapToast: activeLapToast,
      p2pBadge: this.p2pCtrl?.getHudBadge(isOnlineP2P) ?? null,
      p2pFinish: this.p2pCtrl?.getFinishHudState(sim, isOnlineP2P) ?? null,
      p2pReactions: isOnlineP2P ? (this.p2pCtrl?.getActiveReactions(nowMs) ?? []) : [],
      spectator: activeSpecCar
        ? {
            active: true,
            targetName: activeSpecCar.name,
            targetPos: activeSpecCar.position,
            targetSpeedKmh: Math.round(
              Math.abs(activeSpecCar.speed) *
                (this.state.settings.speedUnit === 'mph' ? 2.23694 : 3.6),
            ),
            tvDirector: this.spectateTvDirector,
            canOpenFinish: sim.phase === 'finished' || sim.playerCar.eliminated,
          }
        : null,
      replayInspect: this.replayInspect ? this.replayInspect.toHudState() : null,
      clip: this.subsystems.clipRecorder
        ? this.subsystems.clipRecorder.getUiState()
        : {
            supported: typeof MediaRecorder !== 'undefined',
            recording: false,
            rolling: false,
            remainingSec: 0,
            hasReadyClip: false,
          },
      canReturnToForge: Boolean(sim.config.track.isCustom),
      championship: this.championship,
      finishUnlocks: this.finishUnlocks,
    });
  }

  private tick(nowMs: number): void {
    const dt = Math.min(0.05, Math.max(0.001, (nowMs - this.lastFrameMs) * 0.001));
    this.lastFrameMs = nowMs;

    // Always poll full-controller UI spatial navigation & Pause/Unpause (Options / Touchpad / Circle)
    this.gamepadNav.poll(nowMs);

    if (this.state.mode === 'menu') {
      this.renderer?.renderMenu(nowMs, this.state.settings);
      return;
    }

    const sim = this.sim;
    if (!sim || !this.raceReady || !this.renderer) return;

    if (!this.state.paused) {
      if (this.replayInspect) {
        if (this.replayInspect.stepTick(sim, dt)) {
          this.subsystems.sound?.playLapChime(true);
        }
      } else {
        this.stepLiveRace(sim, dt, nowMs);
      }
    }

    this.subsystems.sound?.updateVehicle(sim.playerCar, this.state.paused, { sim });
    this.subsystems.haptics?.update(
      sim.humanCars,
      this.state.settings,
      nowMs,
      this.state.paused,
      sim.config.track.surface,
      sim.phase,
      sim.lastCountdownBeat,
    );
    this.renderer.renderRace(sim, this.state.paused ? 0 : dt, nowMs, this.state.settings, {
      playerCameraModes: this.playerCameraModes,
      playerLookBack: this.replayInspect || this.spectateActive ? undefined : this.playerLookBack,
      activeGhost: this.activeGhost,
      ghostDeltaMs: this.activeGhostDeltaMs,
      spectateCarIndex: this.spectateActive ? this.spectateCarIndex : null,
      spectateTvDirector: this.spectateTvDirector,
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

function registerOfflineServiceWorker(): void {
  if (typeof window === 'undefined' || !('serviceWorker' in navigator)) return;
  const { protocol, hostname } = window.location;
  if (protocol !== 'https:' || hostname === 'localhost' || hostname === '127.0.0.1') return;
  window.addEventListener(
    'load',
    () => {
      void navigator.serviceWorker.register('./sw.js', { scope: './' }).catch(() => {});
    },
    { once: true },
  );
}

function bootstrapApp(): BlueSkyCircuitApp {
  registerOfflineServiceWorker();
  return new BlueSkyCircuitApp();
}

bootstrapApp();
