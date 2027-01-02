import type { ArcadeSoundEngine } from '../audio/soundEngine';
import type { DualSenseStatus } from '../input/dualsenseTriggers';
import type { GamepadHapticsEngine } from '../input/haptics';
import type { InputManager } from '../input/inputManager';
import type { TouchControlsOverlay } from '../input/touchControls';
import type { P2PReactionId } from '../net/protocol';
import type { GameSettings, TrackDefinition } from '../sim/types';
import type { AtprotoAuthManager } from '../storage/atprotoAuth';
import type { CommunityTrackHub } from '../storage/atprotoTracks';
import { CUSTOM_TRACK_CUP_ID } from '../storage/customTracks';
import type { ControlsDialogController } from '../ui/controlsDialog';
import type { RaceHud } from '../ui/hud';
import type { TrackForgeStudio } from '../ui/trackForge';
import type { AppRuntimeState } from './appState';
import type { InstantClipRecorder } from './clipRecorder';
import { isDualSenseGamepadConnected } from './dialogHelpers';

export interface AppDomRefs {
  viewportFrame: HTMLElement;
  canvas: HTMLCanvasElement;
  menuLayer: HTMLElement;
  hudLayer: HTMLElement;
  srStatus: HTMLElement;
  pauseDialog: HTMLDialogElement;
  controlsDialog: HTMLDialogElement;
  controlsBody: HTMLElement;
  settingsDialog: HTMLDialogElement;
  settingsBody: HTMLElement;
  ghostDialog: HTMLDialogElement;
  ghostBody: HTMLElement;
  authDialog: HTMLDialogElement;
  authBody: HTMLElement;
  p2pDialog: HTMLDialogElement;
  p2pBody: HTMLElement;
  trackPickerDialog: HTMLDialogElement;
  trackPickerBody: HTMLElement;
  carPickerDialog: HTMLDialogElement;
  carPickerBody: HTMLElement;
  trackForgeDialog: HTMLDialogElement;
  trackForgeBody: HTMLElement;
}

export function queryAppDomRefs(): AppDomRefs {
  return {
    viewportFrame: document.getElementById('viewport-frame')!,
    canvas: document.getElementById('game-canvas') as HTMLCanvasElement,
    menuLayer: document.getElementById('menu-layer')!,
    hudLayer: document.getElementById('hud-layer')!,
    srStatus: document.getElementById('sr-status')!,
    pauseDialog: document.getElementById('pause-dialog') as HTMLDialogElement,
    controlsDialog: document.getElementById('controls-dialog') as HTMLDialogElement,
    controlsBody: document.getElementById('controls-body')!,
    settingsDialog: document.getElementById('settings-dialog') as HTMLDialogElement,
    settingsBody: document.getElementById('settings-body')!,
    ghostDialog: document.getElementById('ghost-dialog') as HTMLDialogElement,
    ghostBody: document.getElementById('ghost-body')!,
    authDialog: document.getElementById('auth-dialog') as HTMLDialogElement,
    authBody: document.getElementById('auth-body')!,
    p2pDialog: document.getElementById('p2p-dialog') as HTMLDialogElement,
    p2pBody: document.getElementById('p2p-body')!,
    trackPickerDialog: document.getElementById('track-picker-dialog') as HTMLDialogElement,
    trackPickerBody: document.getElementById('track-picker-body')!,
    carPickerDialog: document.getElementById('car-picker-dialog') as HTMLDialogElement,
    carPickerBody: document.getElementById('car-picker-body')!,
    trackForgeDialog: document.getElementById('track-forge-dialog') as HTMLDialogElement,
    trackForgeBody: document.getElementById('track-forge-body')!,
  };
}

export interface LazySubsystemsHost {
  dom: AppDomRefs;
  state: AppRuntimeState;
  auth: AtprotoAuthManager;
  trackHub: CommunityTrackHub;
  getInput: () => InputManager;
  updateSettings: (patch: Partial<GameSettings>) => void;
  setSelectedTrackAndCup: (trackId: string, cupId: string) => void;
  resolveTrackById: (trackId: string) => TrackDefinition;
  refreshMenu: () => void;
  refreshSettingsDialog: () => void;
  openAuthDialog: () => Promise<void>;
  openGhostDialog: () => Promise<void>;
  openPause: () => void;
  togglePause: (viaEscape: boolean) => boolean;
  restartCurrentRace: () => void;
  returnToMenu: () => void;
  cycleCamera: (slot: number) => void;
  startNextChampionshipRound: () => void;
  launchRaceForCurrentSelection: () => Promise<void>;
  onToggleReplaySpeed: () => void;
  onRestartReplayInspect: () => void;
  onP2PRematch: () => void;
  onP2PNextTrack: () => void;
  onP2PReturnLobby: () => void;
  onP2PToggleReady: () => void;
  onP2PLeaveRoom: () => void;
  onP2PPostSeries: () => Promise<{ ok: boolean; message: string; bskyUrl?: string }>;
  onP2PCastTrackVote: (optionIndex: number) => void;
  onP2PSendReaction: (reaction: P2PReactionId) => void;
  onSpectateCycle: (delta: number) => void;
  onSpectateToggleTv: () => void;
  onSpectateToggleActive: (active: boolean) => void;
  onCaptureClip: () => void;
  onOpenReadyClip: () => void;
  onEditInForge: () => void;
  onGamepadNavSuspended: (suspended: boolean) => void;
}

export class LazySubsystems {
  private host: LazySubsystemsHost;
  hud: RaceHud | null = null;
  sound: ArcadeSoundEngine | null = null;
  haptics: GamepadHapticsEngine | null = null;
  touchControls: TouchControlsOverlay | null = null;
  trackForge: TrackForgeStudio | null = null;
  controlsCtrl: ControlsDialogController | null = null;
  clipRecorder: InstantClipRecorder | null = null;

  private hudLoadPromise: Promise<RaceHud> | null = null;
  private soundLoadPromise: Promise<ArcadeSoundEngine> | null = null;
  private hapticsLoadPromise: Promise<GamepadHapticsEngine> | null = null;
  private touchControlsLoadPromise: Promise<TouchControlsOverlay> | null = null;
  private trackForgeLoadPromise: Promise<TrackForgeStudio> | null = null;
  private controlsLoadPromise: Promise<ControlsDialogController> | null = null;
  private clipLoadPromise: Promise<InstantClipRecorder> | null = null;

  constructor(host: LazySubsystemsHost) {
    this.host = host;
  }

  maybeWarmHapticsOnBoot(): void {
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

  getDualSenseStatus(): DualSenseStatus {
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

  async handleConnectDualSense(): Promise<void> {
    const haptics = await this.ensureHaptics();
    const cur = haptics.getDualSenseStatus();
    const { settings } = this.host.state;
    if (cur.connected) {
      haptics.testDualSenseTriggers(settings.triggerResistanceIntensity, settings.hapticsIntensity);
      this.host.state.statusBanner = `PS5 ADAPTIVE TRIGGERS ACTIVE (${cur.transport === 'bluetooth' ? 'BT' : 'USB'}) · TEST PULSE SENT`;
      if (this.host.state.mode === 'menu') this.host.refreshMenu();
      return;
    }
    const next = await haptics.connectDualSense(
      settings.triggerResistanceIntensity,
      settings.hapticsIntensity,
    );
    if (next.connected) {
      this.host.state.statusBanner = `PS5 ADAPTIVE TRIGGERS & VCA HAPTICS ENABLED (${next.transport === 'bluetooth' ? 'BT' : 'USB'})`;
    } else if (next.lastError) {
      this.host.state.statusBanner = `PS5 TRIGGERS: ${next.lastError}`;
    }
    if (this.host.state.mode === 'menu') this.host.refreshMenu();
    if (this.host.dom.settingsDialog.open) this.host.refreshSettingsDialog();
  }

  ensureHud(): Promise<RaceHud> {
    if (this.hud) return Promise.resolve(this.hud);
    if (!this.hudLoadPromise) {
      this.hudLoadPromise = import('../ui/hud')
        .then(({ RaceHud }) => {
          const hud = new RaceHud(this.host.dom.hudLayer, {
            onPause: () => this.host.openPause(),
            onRestart: () => this.host.restartCurrentRace(),
            onMenu: () => this.host.returnToMenu(),
            onCycleCamera: (slot) => this.host.cycleCamera(slot),
            onNextChampionshipRound: () => this.host.startNextChampionshipRound(),
            onOpenGhostDialog: () => void this.host.openGhostDialog(),
            onP2PRematch: () => this.host.onP2PRematch(),
            onP2PNextTrack: () => this.host.onP2PNextTrack(),
            onP2PReturnLobby: () => this.host.onP2PReturnLobby(),
            onP2PToggleReady: () => this.host.onP2PToggleReady(),
            onP2PLeaveRoom: () => this.host.onP2PLeaveRoom(),
            onP2PPostSeries: () => this.host.onP2PPostSeries(),
            onP2PCastTrackVote: (idx) => this.host.onP2PCastTrackVote(idx),
            onP2PSendReaction: (rx) => this.host.onP2PSendReaction(rx),
            onSpectateCycle: (d) => this.host.onSpectateCycle(d),
            onSpectateToggleTv: () => this.host.onSpectateToggleTv(),
            onSpectateToggleActive: (active) => this.host.onSpectateToggleActive(active),
            onToggleReplaySpeed: () => this.host.onToggleReplaySpeed(),
            onRestartReplayInspect: () => this.host.onRestartReplayInspect(),
            onExitReplayInspect: () => this.host.returnToMenu(),
            onCaptureClip: () => this.host.onCaptureClip(),
            onOpenReadyClip: () => this.host.onOpenReadyClip(),
            onEditInForge: () => this.host.onEditInForge(),
          });
          this.hud = hud;
          return hud;
        })
        .catch((err) => {
          this.hudLoadPromise = null;
          throw err;
        });
    }
    return this.hudLoadPromise;
  }

  ensureSoundEngine(): Promise<ArcadeSoundEngine> {
    if (this.sound) return Promise.resolve(this.sound);
    if (!this.soundLoadPromise) {
      this.soundLoadPromise = import('../audio/soundEngine')
        .then(({ ArcadeSoundEngine }) => {
          const eng = new ArcadeSoundEngine();
          eng.applySettings(this.host.state.settings);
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

  private handleTouchpadClick(): void {
    if (this.controlsCtrl?.isCapturing()) return;
    if (this.host.state.mode === 'race') {
      this.host.togglePause(false);
    } else if (this.host.dom.controlsDialog.open) {
      this.host.dom.controlsDialog.close();
    } else if (this.host.dom.settingsDialog.open) {
      this.host.dom.settingsDialog.close();
    }
  }

  ensureHaptics(): Promise<GamepadHapticsEngine> {
    if (this.haptics) return Promise.resolve(this.haptics);
    if (!this.hapticsLoadPromise) {
      this.hapticsLoadPromise = import('../input/haptics')
        .then(({ GamepadHapticsEngine }) => {
          const engine = new GamepadHapticsEngine();
          this.haptics = engine;
          engine.init();
          engine.dualsense.onTouchpadClick(() => this.handleTouchpadClick());
          engine.onDualSenseStatusChange(() => {
            if (this.host.state.mode === 'menu') this.host.refreshMenu();
            if (this.host.dom.settingsDialog.open) this.host.refreshSettingsDialog();
            if (this.host.dom.controlsDialog.open && this.controlsCtrl) {
              this.controlsCtrl.setData(
                this.host.getInput().getBindings(),
                this.host.state.settings,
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

  ensureTouchControls(): Promise<TouchControlsOverlay> {
    if (this.touchControls) return Promise.resolve(this.touchControls);
    if (!this.touchControlsLoadPromise) {
      this.touchControlsLoadPromise = import('../input/touchControls')
        .then(({ TouchControlsOverlay }) => {
          const overlay = new TouchControlsOverlay(this.host.dom.hudLayer);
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

  ensureClipRecorder(): Promise<InstantClipRecorder> {
    if (this.clipRecorder) return Promise.resolve(this.clipRecorder);
    if (!this.clipLoadPromise) {
      this.clipLoadPromise = import('./clipRecorder')
        .then(({ InstantClipRecorder }) => {
          const rec = new InstantClipRecorder();
          this.clipRecorder = rec;
          return rec;
        })
        .catch((err) => {
          this.clipLoadPromise = null;
          throw err;
        });
    }
    return this.clipLoadPromise;
  }

  ensureTrackForge(): Promise<TrackForgeStudio> {
    if (this.trackForge) return Promise.resolve(this.trackForge);
    if (!this.trackForgeLoadPromise) {
      this.trackForgeLoadPromise = import('../ui/trackForge')
        .then(({ TrackForgeStudio }) => {
          const studio = new TrackForgeStudio(this.host.dom.trackForgeBody, {
            isSignedIn: () => this.host.auth.isSignedIn(),
            getAuthorHandle: () => this.host.auth.getSession()?.handle,
            getCurrentTrack: () => this.host.resolveTrackById(this.host.state.selectedTrackId),
            onTestDrive: (track) => {
              this.host.state.forgePlaytestTrack = track;
              this.host.setSelectedTrackAndCup(track.id, CUSTOM_TRACK_CUP_ID);
              if (this.host.dom.trackForgeDialog.open) this.host.dom.trackForgeDialog.close();
              if (this.host.state.gameMode === 'championship') {
                this.host.state.gameMode = 'quick-race';
              }
              this.host.state.paused = false;
              void this.host.launchRaceForCurrentSelection();
            },
            onSaveLocal: (track) => {
              this.host.trackHub.saveLocalTrack(track);
              this.host.setSelectedTrackAndCup(track.id, CUSTOM_TRACK_CUP_ID);
              if (this.host.state.mode === 'menu') this.host.refreshMenu();
            },
            onPublishToPds: async (track) => {
              const res = await this.host.trackHub.publishTrackToPds(track);
              this.host.setSelectedTrackAndCup(res.track.id, CUSTOM_TRACK_CUP_ID);
              if (this.host.state.mode === 'menu') this.host.refreshMenu();
              return { uri: res.uri, track: res.track };
            },
            onPostToBluesky: async (track, shareUrl) => {
              let cardImageBytes: Uint8Array | undefined;
              try {
                const { renderTrackForgeCard } = await import('../ui/shareCards');
                cardImageBytes = await renderTrackForgeCard({
                  track,
                  authorHandle: this.host.auth.getSession()?.handle,
                });
              } catch {
                // Non-fatal: falls back to default OG banner
              }
              const res = await this.host.auth.postCustomTrackToBluesky({
                trackName: track.name,
                tagline: track.tagline,
                shareUrl,
                cardImageBytes,
              });
              return { bskyUrl: res.bskyUrl };
            },
            onRequireSignIn: () => {
              void this.host.openAuthDialog();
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

  ensureControlsCtrl(): Promise<ControlsDialogController> {
    if (this.controlsCtrl) return Promise.resolve(this.controlsCtrl);
    if (!this.controlsLoadPromise) {
      this.controlsLoadPromise = import('../ui/controlsDialog')
        .then(({ ControlsDialogController }) => {
          const ctrl = new ControlsDialogController(
            this.host.dom.controlsBody,
            this.host.getInput().getBindings(),
            this.host.state.settings,
            this.getDualSenseStatus(),
            {
              onChangeBindings: (next) => {
                this.host.getInput().setBindings(next);
                this.hud?.setControlHints(next, this.host.getInput().getPrimaryGamepad());
              },
              onUpdateSettings: (patch) => this.host.updateSettings(patch),
              onCaptureStateChange: (capturing) => {
                this.host.getInput().setSuspendedForRemap(capturing);
                this.host.onGamepadNavSuspended(capturing);
              },
              onConnectDualSense: () => void this.handleConnectDualSense(),
              onPlayHapticDemo: (cue) => {
                void this.ensureHaptics().then((h) => h.playDemoCue(cue, this.host.state.settings));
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
}
