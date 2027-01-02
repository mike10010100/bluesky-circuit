import { ALL_CARS, PROGRESS_CARS } from '../content/cars';
import { ALL_TRACKS, getTracksForCup, TRACK_CUPS } from '../content/tracks';
import type { DualSenseStatus } from '../input/dualsenseTriggers';
import type { GamepadHapticsEngine } from '../input/haptics';
import type { ArcadeRenderer } from '../render/renderer';
import { getCachedTrackThumbnail } from '../render/trackThumbnails';
import { CANONICAL_TIME_ATTACK_CC, sanitizeRaceCc } from '../sim/surface';
import type {
  GameSettings,
  GhostReplayData,
  LapRecord,
  RaceCc,
  TrackDefinition,
} from '../sim/types';
import type { AtprotoAuthManager } from '../storage/atprotoAuth';
import type { AtprotoLeaderboardProvider } from '../storage/atprotoLeaderboard';
import type { CommunityTrackHub } from '../storage/atprotoTracks';
import { CUSTOM_TRACK_CUP_ID } from '../storage/customTracks';
import type { DailyChallengeInfo } from '../storage/drandDaily';
import { extractGhostTargetFromHash } from '../storage/ghostCodec';
import {
  applyLiveryToCarSpec,
  sanitizeCarLiveryOverride,
  sanitizeRaceNumber,
  sanitizeRacerTagline,
  type CarLiveryOverride,
  type RacerProfile,
} from '../storage/racerProfile';
import { fetchRacerProfileByDid, mergeRacerProfiles } from '../storage/racerProfileSync';
import type { ControlsDialogTab } from '../ui/controlsDialog';
import * as dialogs from '../ui/dialogs';
import { formatLapTime } from '../ui/format';
import type { AppRuntimeState } from './appState';
import { createGarageThumbnailScheduler, createTrackThumbnailScheduler } from './dialogHelpers';
import type { AppDomRefs } from './subsystems';

export interface ModalDialogsHost {
  dom: AppDomRefs;
  state: AppRuntimeState;
  renderer: ArcadeRenderer;
  auth: AtprotoAuthManager;
  leaderboard: AtprotoLeaderboardProvider;
  trackHub: CommunityTrackHub;
  updateSettings: (patch: Partial<GameSettings>) => void;
  updateRacerProfile: (next: RacerProfile, invalidatedCarId?: string) => void;
  getDualSenseStatus: () => DualSenseStatus;
  getPendingLapSave: () => Promise<void> | null;
  getCurrentSimTrackId: () => string | undefined;
  pauseForGhostDialog: () => void;
  getAllAvailableTracks: () => TrackDefinition[];
  resolveTrackById: (trackId: string) => TrackDefinition;
  getDailyChallenge: () => DailyChallengeInfo | null;
  refreshMenu: () => void;
  ensureHaptics: () => Promise<GamepadHapticsEngine>;
  openControls: (tab: ControlsDialogTab, returnTo: 'none' | 'pause' | 'settings') => Promise<void>;
  openTrackForge: (track?: TrackDefinition) => Promise<void>;
  onP2PTrackChanged: (trackId: string) => void;
  onP2PCarChanged: (carId: string) => void;
  onPendingRaceUriAfterAuth: () => void;
  onRaceLeaderboardGhost: (record: LapRecord) => void;
  onWatchProofReplay: (record: LapRecord) => void;
}

async function importGhostOrUriValue(
  leaderboard: AtprotoLeaderboardProvider,
  rawInput: string,
): Promise<{ ghost: GhostReplayData; record: LapRecord }> {
  const trimmed = rawInput.trim();
  const hashTarget = extractGhostTargetFromHash(
    trimmed.includes('#') ? trimmed.slice(trimmed.indexOf('#')) : `#ghost=${trimmed}`,
  );
  if (hashTarget?.kind === 'aturi' || trimmed.startsWith('at://')) {
    return leaderboard.importAtUriGhost(hashTarget?.kind === 'aturi' ? hashTarget.value : trimmed);
  }
  if (hashTarget?.kind === 'proof' || trimmed.startsWith('BSC2:')) {
    return leaderboard.importInputProofCode(
      hashTarget?.kind === 'proof' ? hashTarget.value : trimmed,
    );
  }
  return leaderboard.importGhostCode(trimmed);
}

export class ModalDialogsController {
  private host: ModalDialogsHost;
  private trackThumbs = createTrackThumbnailScheduler();
  private garageThumbs = createGarageThumbnailScheduler();
  private liveryBoothOpen = false;
  private liveryStatus: { text: string; kind: 'info' | 'ok' | 'err' } | null = null;

  constructor(host: ModalDialogsHost) {
    this.host = host;
    dialogs.installCopyCommandHandlers();
  }

  cancelTrackThumbQueue(): void {
    this.trackThumbs.cancel();
  }

  cancelGarageThumbQueue(): void {
    this.garageThumbs.cancel();
  }

  private handleSelectCupInPicker(cupId: string, rerender: () => void): void {
    const { state } = this.host;
    state.trackSurfaceFilter = 'ALL';
    state.selectedCupId = cupId;
    if (cupId === CUSTOM_TRACK_CUP_ID) {
      const firstCustom = this.host.trackHub.getAllCustomTracks()[0];
      if (firstCustom) {
        state.selectedTrackId = firstCustom.id;
        state.leaderboardTrackFilter = firstCustom.id;
      }
      if (!this.host.trackHub.getStatus().lastSyncMs) {
        void this.host.trackHub.syncCommunityTracks().then(() => {
          if (this.host.dom.trackPickerDialog.open) rerender();
        });
      }
    } else {
      const cTracks = getTracksForCup(cupId);
      const pick =
        state.gameMode === 'championship'
          ? (cTracks.find((t) => state.saveData.unlockedTrackIds.includes(t.id)) ?? cTracks[0])
          : cTracks[0];
      if (pick) {
        state.selectedTrackId = pick.id;
        state.leaderboardTrackFilter = pick.id;
        this.host.onP2PTrackChanged(pick.id);
      }
    }
    rerender();
    this.host.refreshMenu();
  }

  openTrackPicker(): void {
    const { dom, state } = this.host;
    const render = () => {
      const customTracks = this.host.trackHub.getAllCustomTracks();
      dialogs.renderTrackPickerDialog(
        dom.trackPickerBody,
        {
          activeMode: state.gameMode,
          cups: TRACK_CUPS,
          selectedCupId: state.selectedCupId,
          surfaceFilter: state.trackSurfaceFilter,
          tracks: ALL_TRACKS,
          customTracks,
          communityStatus: this.host.trackHub.getStatus(),
          selectedTrackId: state.selectedTrackId,
          saveData: state.saveData,
          bestRecords: state.bestRecords,
          getTrackThumbnail: (trackId) => getCachedTrackThumbnail(trackId),
        },
        {
          onSelectCup: (cupId) => this.handleSelectCupInPicker(cupId, render),
          onSelectSurfaceFilter: (filter) => {
            state.trackSurfaceFilter = filter;
            render();
          },
          onSelectTrack: (trackId) => {
            state.selectedTrackId = trackId;
            const tr = this.host.resolveTrackById(trackId);
            if (tr) state.selectedCupId = tr.cupId;
            state.leaderboardTrackFilter = trackId;
            this.host.onP2PTrackChanged(trackId);
            if (dom.trackPickerDialog.open) dom.trackPickerDialog.close();
            this.host.refreshMenu();
          },
          onPreviewTrack: (trackId) => {
            const previewTrack = this.host.resolveTrackById(trackId);
            const activeCar =
              ALL_CARS.find((c) => c.id === state.selectedCarId) ?? PROGRESS_CARS[0];
            if (previewTrack && state.mode === 'menu') {
              this.host.renderer.setMenuShowcase(activeCar, previewTrack);
            }
          },
          onOpenTrackForge: (track) => {
            void this.host.openTrackForge(track);
          },
          onDeleteCustomTrack: (trackId) => {
            this.host.trackHub.deleteLocalTrack(trackId);
            if (state.selectedTrackId === trackId) state.selectedTrackId = ALL_TRACKS[0].id;
            render();
            this.host.refreshMenu();
          },
          onImportCustomTrack: async (raw) => {
            try {
              const tr = await this.host.trackHub.importTrackFromInput(raw);
              state.selectedTrackId = tr.id;
              state.selectedCupId = CUSTOM_TRACK_CUP_ID;
              state.leaderboardTrackFilter = tr.id;
              render();
              this.host.refreshMenu();
              return { ok: true, message: `Imported "${tr.name}" (${tr.id}) — ready to race!` };
            } catch (err) {
              return { ok: false, message: err instanceof Error ? err.message : 'Import failed' };
            }
          },
          onSyncCommunityTracks: async () => {
            render();
            await this.host.trackHub.syncCommunityTracks();
            if (dom.trackPickerDialog.open) render();
          },
        },
      );
      this.trackThumbs.schedule(
        dom.trackPickerBody,
        dom.trackPickerDialog,
        this.host.getAllAvailableTracks(),
      );
    };
    if (!dom.trackPickerDialog.open) dom.trackPickerDialog.showModal();
    render();
  }

  openCarPicker(): void {
    const { dom, state } = this.host;
    const render = () => {
      const activeTrack = this.host.resolveTrackById(state.selectedTrackId);
      const activeRaceCc: RaceCc =
        state.gameMode === 'time-attack'
          ? CANONICAL_TIME_ATTACK_CC
          : sanitizeRaceCc(state.settings.raceCc);
      const paintedAll = ALL_CARS.map((c) => applyLiveryToCarSpec(c, state.racerProfile));
      const paintedProgress = PROGRESS_CARS.map((c) => applyLiveryToCarSpec(c, state.racerProfile));
      const paintedById = new Map(paintedAll.map((c) => [c.id, c]));
      dialogs.renderCarPickerDialog(
        dom.carPickerBody,
        {
          activeMode: state.gameMode,
          allCars: paintedAll,
          progressCars: paintedProgress,
          carClassFilter: state.carClassFilter,
          activeRaceCc,
          selectedCarId: state.selectedCarId,
          activeTrack,
          speedUnit: state.settings.speedUnit,
          saveData: state.saveData,
          racerProfile: state.racerProfile,
          atprotoSignedIn: this.host.auth.isSignedIn(),
          liveryBoothOpen: this.liveryBoothOpen,
          liveryStatus: this.liveryStatus,
          getCarThumbnail: (carId) =>
            this.host.renderer.getCachedCarThumbnail(carId, paintedById.get(carId)),
        },
        {
          onSelectCarClassFilter: (filter) => {
            state.carClassFilter = filter;
            render();
          },
          onPreviewCar: (carId) => {
            const spec = paintedById.get(carId);
            if (spec) this.host.renderer.setMenuShowcase(spec, activeTrack);
          },
          onSelectCar: (carId) => {
            state.selectedCarId = carId;
            this.host.onP2PCarChanged(carId);
            if (dom.carPickerDialog.open) dom.carPickerDialog.close();
            this.host.refreshMenu();
          },
          onToggleLiveryBooth: (open) => {
            this.liveryBoothOpen = open;
          },
          onUpdateCarLivery: (carId, livery: CarLiveryOverride) => {
            const clean = sanitizeCarLiveryOverride(livery);
            if (!clean) return;
            const next: RacerProfile = {
              ...state.racerProfile,
              favoriteCarId: carId,
              customLiveries: { ...state.racerProfile.customLiveries, [carId]: clean },
              updatedAt: new Date().toISOString(),
            };
            this.liveryStatus = { text: 'Paint updated · live in 3D Showroom & P2P!', kind: 'ok' };
            this.host.updateRacerProfile(next, carId);
            render();
          },
          onResetCarLivery: (carId) => {
            const rest = { ...state.racerProfile.customLiveries };
            delete rest[carId];
            const next: RacerProfile = {
              ...state.racerProfile,
              customLiveries: rest,
              updatedAt: new Date().toISOString(),
            };
            this.liveryStatus = { text: 'Restored factory paint.', kind: 'info' };
            this.host.updateRacerProfile(next, carId);
            render();
          },
          onUpdateProfileMeta: (patch) => {
            const nextNum =
              patch.raceNumber !== undefined
                ? sanitizeRaceNumber(patch.raceNumber, state.racerProfile.raceNumber)
                : state.racerProfile.raceNumber;
            const nextTag =
              patch.tagline !== undefined
                ? sanitizeRacerTagline(patch.tagline)
                : state.racerProfile.tagline;
            const nextLiveries = { ...state.racerProfile.customLiveries };
            const curCustom = nextLiveries[state.selectedCarId];
            if (curCustom && patch.raceNumber !== undefined) {
              nextLiveries[state.selectedCarId] = { ...curCustom, raceNumber: nextNum };
            }
            const next: RacerProfile = {
              ...state.racerProfile,
              raceNumber: nextNum,
              tagline: nextTag,
              customLiveries: nextLiveries,
              updatedAt: new Date().toISOString(),
            };
            this.liveryStatus = { text: `Profile updated (#${nextNum}).`, kind: 'ok' };
            this.host.updateRacerProfile(
              next,
              patch.raceNumber !== undefined ? undefined : state.selectedCarId,
            );
            render();
          },
          onSyncProfileToPds: async () => {
            if (!this.host.auth.isSignedIn()) {
              if (dom.carPickerDialog.open) dom.carPickerDialog.close();
              this.openAuth();
              return { ok: false, message: 'Sign in with Bluesky first to sync your PDS profile.' };
            }
            try {
              const out = await this.host.auth.saveRacerProfile(state.racerProfile);
              const msg = `Synced to PDS (${out.uri.slice(0, 42)}…)!`;
              this.liveryStatus = { text: msg, kind: 'ok' };
              return { ok: true, message: msg };
            } catch (err) {
              const msg = err instanceof Error ? err.message : 'PDS profile sync failed';
              this.liveryStatus = { text: msg, kind: 'err' };
              return { ok: false, message: msg };
            }
          },
        },
      );
      this.garageThumbs.schedule(dom.carPickerBody, dom.carPickerDialog, paintedAll, (spec) =>
        this.host.renderer.renderCarThumbnail(spec),
      );
    };
    if (!dom.carPickerDialog.open) dom.carPickerDialog.showModal();
    render();
  }

  openAuth(): void {
    const { dom, state } = this.host;
    const render = () => {
      dialogs.renderAuthDialog(
        dom.authBody,
        {
          session: this.host.auth.getSession(),
          oauthAvail: this.host.auth.isOAuthAvailable(),
          autoPublishLaps: state.settings.autoPublishLaps,
        },
        {
          onOAuthSignIn: async (handle) => {
            await this.host.auth.signInWithOAuth(handle);
          },
          onAppPassSignIn: async (handle, appPass, remember) => {
            const info = await this.host.auth.signInWithAppPassword(handle, appPass, remember);
            state.statusBanner = `SIGNED IN AS @${info.handle} · SOVEREIGN PDS CONNECTED`;
            void fetchRacerProfileByDid(info.did, { pdsOverrideUrl: info.pdsUrl })
              .then((remote) => {
                if (!remote) return;
                this.host.updateRacerProfile(mergeRacerProfiles(state.racerProfile, remote));
              })
              .catch(() => {});
            render();
            if (state.mode === 'menu') this.host.refreshMenu();
            if (dom.ghostDialog.open) void this.refreshGhost();
            this.host.onPendingRaceUriAfterAuth();
          },
          onSignOut: async () => {
            await this.host.auth.signOut();
            state.statusBanner = 'Signed out of Bluesky / ATProto';
            render();
            if (state.mode === 'menu') this.host.refreshMenu();
            if (dom.ghostDialog.open) void this.refreshGhost();
          },
          onToggleAutoPublish: (val) => {
            this.host.updateSettings({ autoPublishLaps: val });
          },
        },
      );
    };
    render();
    if (!dom.authDialog.open) dom.authDialog.showModal();
  }

  refreshSettings(): void {
    const { dom, state } = this.host;
    dialogs.renderSettingsForm(
      dom.settingsBody,
      state.settings,
      state.vrSupported,
      (patch) => this.host.updateSettings(patch),
      {
        status: this.host.getDualSenseStatus(),
        onConnect: () =>
          void this.host.ensureHaptics().then((h) => {
            const cur = this.host.state.settings;
            return h.connectDualSense(cur.triggerResistanceIntensity, cur.hapticsIntensity);
          }),
        onTest: () =>
          void this.host.ensureHaptics().then((h) => {
            const cur = this.host.state.settings;
            h.testDualSenseTriggers(cur.triggerResistanceIntensity, cur.hapticsIntensity);
          }),
        onOpenControls: () => {
          if (dom.settingsDialog.open) dom.settingsDialog.close('open-controls');
          void this.host.openControls('accessibility', 'settings');
        },
      },
    );
  }

  openSettings(): void {
    void this.host.ensureHaptics();
    this.refreshSettings();
    if (!this.host.dom.settingsDialog.open) this.host.dom.settingsDialog.showModal();
  }

  async openGhost(): Promise<void> {
    const { dom, state } = this.host;
    if (state.mode === 'race' && !state.paused) {
      this.host.pauseForGhostDialog();
    }
    state.leaderboardTrackFilter = this.host.getCurrentSimTrackId() ?? state.selectedTrackId;
    const pendingSave = this.host.getPendingLapSave();
    if (pendingSave) {
      await Promise.race([pendingSave, new Promise<void>((resolve) => setTimeout(resolve, 1500))]);
    }
    await this.refreshGhost();
    if (!dom.ghostDialog.open) dom.ghostDialog.showModal();
    if (state.leaderboardScope !== 'local') {
      void this.host.leaderboard
        .syncGlobalBatch({ followingOnly: state.leaderboardScope === 'following' })
        .then(async () => {
          if (this.host.auth.isSignedIn()) {
            const names = new Map(ALL_TRACKS.map((t) => [t.id, t.name]));
            state.rivalAlerts = await this.host.leaderboard
              .getRivalCrownAlerts(state.bestRecords, names)
              .catch(() => state.rivalAlerts);
            if (state.mode === 'menu') this.host.refreshMenu();
          }
          if (dom.ghostDialog.open) void this.refreshGhost();
        });
    }
  }

  private async handleImportGhostInDialog(
    rawInput: string,
  ): Promise<{ ok: boolean; message: string }> {
    const { state } = this.host;
    try {
      const { ghost, record } = await importGhostOrUriValue(this.host.leaderboard, rawInput);
      state.importedGhost = ghost;
      state.latestGhostCode = record.ghostCode ?? null;
      state.leaderboardTrackFilter = ghost.trackId;
      const matchedTrack = ALL_TRACKS.find((t) => t.id === ghost.trackId);
      if (matchedTrack) {
        state.selectedTrackId = matchedTrack.id;
        state.selectedCupId = matchedTrack.cupId;
      }
      state.gameMode = 'time-attack';
      state.ghostTarget = 'custom';
      await this.refreshGhost();
      if (state.mode === 'menu') this.host.refreshMenu();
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
  }

  async refreshGhost(): Promise<void> {
    const { dom, state } = this.host;
    const trackId = state.leaderboardTrackFilter;
    const scope = state.leaderboardScope;
    const syncStatus = this.host.leaderboard.getSyncStatus();

    const [records, recordedLocalTrackIds] = await Promise.all([
      scope === 'local'
        ? this.host.leaderboard.local.fetchTopRuns(trackId, 30)
        : scope === 'daily'
          ? this.host.leaderboard.fetchCachedTrackLeaderboard(trackId, {
              limit: 50,
              anchorPrefix: this.host.getDailyChallenge()?.anchor ?? 'drand:',
            })
          : this.host.leaderboard.fetchCachedTrackLeaderboard(trackId, {
              limit: 50,
              followingOnly: scope === 'following',
            }),
      this.host.leaderboard.local.listRecordedTrackIds(),
    ]);

    const activeRaceTrackId = this.host.getCurrentSimTrackId() ?? state.selectedTrackId;
    const codeForTrack =
      state.latestGhostCode && trackId === activeRaceTrackId
        ? state.latestGhostCode
        : (records.find((r) => r.ghostCode)?.ghostCode ?? null);

    dialogs.renderGhostLeaderboardDialog(
      dom.ghostBody,
      {
        scope,
        cups: TRACK_CUPS,
        tracks: this.host.getAllAvailableTracks(),
        cars: ALL_CARS,
        activeTrackId: trackId,
        records,
        latestGhostCode: codeForTrack,
        syncStatus,
        atprotoSession: this.host.auth.getSession(),
        publishNotice: state.lastPublishNotice,
        recordedLocalTrackIds,
        dailyChallenge: this.host.getDailyChallenge(),
      },
      {
        onSelectScope: (nextScope) => {
          state.leaderboardScope = nextScope;
          const dc = this.host.getDailyChallenge();
          if (nextScope === 'daily' && dc) {
            state.leaderboardTrackFilter = dc.track.id;
          }
          void this.refreshGhost();
          if (nextScope !== 'local') {
            void this.host.leaderboard
              .syncGlobalBatch({ followingOnly: nextScope === 'following' })
              .then(() => {
                if (dom.ghostDialog.open) void this.refreshGhost();
              });
          }
        },
        onSelectTrackFilter: (tid) => {
          state.leaderboardTrackFilter = tid;
          void this.refreshGhost();
        },
        onSyncMore: (force) => {
          const loadMore = !force && this.host.leaderboard.getSyncStatus().hasMoreRepos;
          void this.host.leaderboard
            .syncGlobalBatch({
              loadMore,
              force,
              followingOnly: state.leaderboardScope === 'following',
            })
            .then(() => {
              if (dom.ghostDialog.open) void this.refreshGhost();
            });
          void this.refreshGhost();
        },
        onImportGhostOrUri: (raw) => this.handleImportGhostInDialog(raw),
        onRaceLeaderboardGhost: (record) => this.host.onRaceLeaderboardGhost(record),
        onWatchProofReplay: (record) => this.host.onWatchProofReplay(record),
        onPublishLocalRun: async (record) => {
          try {
            const pub = await this.host.leaderboard.publishExistingLocalRun(record);
            state.leaderboardScope = 'global';
            await this.refreshGhost();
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
            const tr = this.host.resolveTrackById(record.trackId);
            const car = ALL_CARS.find((c) => c.id === record.carId);
            let cardImageBytes: Uint8Array | undefined;
            try {
              const { renderGhostChallengeCard } = await import('../ui/shareCards');
              const badgeText = record.liveAttested
                ? 'LIVE ★ REFEREE VERIFIED'
                : record.replayVerified
                  ? 'SIM ✓ 120 HZ PROOF'
                  : record.anchor?.startsWith('drand:')
                    ? 'DRAND DAILY CHALLENGE'
                    : 'GHOST CHALLENGE';
              cardImageBytes = await renderGhostChallengeCard({
                track: tr,
                car,
                handle: record.handle,
                lapMs: record.lapMs,
                sectorMs: record.sectorMs,
                badgeText,
                carThumbDataUrl: car ? this.host.renderer.renderCarThumbnail(car) : undefined,
              });
            } catch {
              // Non-fatal: falls back to static OG banner
            }
            const posted = await this.host.auth.postChallengeToBluesky({
              trackName: tr?.name ?? record.trackId,
              carName: car?.name ?? record.carId,
              lapTimeStr: formatLapTime(record.lapMs),
              shareUrl,
              cardImageBytes,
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
          if (dom.ghostDialog.open) dom.ghostDialog.close();
          this.openAuth();
        },
      },
    );
  }
}
