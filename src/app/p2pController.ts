import type { LobbyVisibility } from '@mike10010100/skymatch';
import { ALL_CARS } from '../content/cars';
import { ALL_TRACKS } from '../content/tracks';
import type { P2PRaceSession, P2PSessionSnapshot } from '../net/p2pSession';
import type { P2PRaceStartPayload } from '../net/protocol';
import type { RemoteCarInterpolator } from '../net/remoteInterpolator';
import type { RaceSimulation } from '../sim/raceState';
import type { RaceCc, TrackDefinition } from '../sim/types';
import type { AtprotoAuthManager } from '../storage/atprotoAuth';
import type { ClientAtprotoOptions } from '../storage/atprotoLeaderboard';
import * as dialogs from '../ui/dialogs';
import type { AppRuntimeState } from './appState';
import { buildIdleP2PSnapshot } from './dialogHelpers';
import type { AppDomRefs } from './subsystems';

export interface P2PControllerHost {
  dom: AppDomRefs;
  state: AppRuntimeState;
  auth: AtprotoAuthManager;
  injectedEndpoints?: ClientAtprotoOptions & { drandBaseUrl?: string; refereeUrl?: string };
  getActiveDriverHandle: () => string;
  getAllAvailableTracks: () => TrackDefinition[];
  resolveTrackById: (id: string) => TrackDefinition;
  getSim: () => RaceSimulation | null;
  setLapToast: (text: string, kind: 'info' | 'ok' | 'err', durationMs?: number) => void;
  refreshMenu: () => void;
  openAuthDialog: () => Promise<void>;
  returnToMenu: () => void;
  onLaunchOnlineRace: (payload: P2PRaceStartPayload, localSlot: number) => Promise<void>;
}

function buildP2PLobbyRenderKey(
  snapshot: P2PSessionSnapshot,
  selectedCarId: string,
  authDid: string,
): string {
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
    snapshot.visibility,
    snapshot.region,
    snapshot.lobbyUri ?? '',
    snapshot.inviteUrl ?? '',
    snapshot.manualOfferCode ?? '',
    snapshot.manualAnswerCode ?? '',
    snapshot.signalingState,
    snapshot.iceWarning ?? '',
    `${c.trackId}:${c.laps}:${c.aiCount}:${c.difficulty}:${c.raceCc}:${c.noContact ? 1 : 0}:${c.damageEnabled ? 1 : 0}`,
    selectedCarId,
    authDid,
    peersKey,
  ].join('||');
}

function patchP2PRttCells(p2pBody: HTMLElement, snapshot: P2PSessionSnapshot): void {
  for (const p of snapshot.peers) {
    const cell = p2pBody.querySelector<HTMLElement>(`[data-peer-rtt="${p.slot}"]`);
    if (!cell) continue;
    const isMe = p.slot === snapshot.localSlot;
    cell.textContent = p.isHost && isMe ? 'LOCAL' : p.connected ? `${p.rttMs || 1} ms` : '...';
  }
}

export class P2PController {
  private host: P2PControllerHost;
  private p2p: P2PRaceSession | null = null;
  private p2pLoadPromise: Promise<P2PRaceSession> | null = null;
  private remoteInterpolator: RemoteCarInterpolator | null = null;

  private telemetryAccumSec = 0;
  private telemetryRxCount = 0;
  private lastLobbyRenderKey = '';
  private finishSent = false;
  private browserSubscribed = false;

  constructor(host: P2PControllerHost) {
    this.host = host;
    dialogs.installCopyCommandHandlers();
  }

  get session(): P2PRaceSession | null {
    return this.p2p;
  }

  get interpolator(): RemoteCarInterpolator | null {
    return this.remoteInterpolator;
  }

  isActive(): boolean {
    return Boolean(this.p2p?.isActive());
  }

  getSnapshot(): P2PSessionSnapshot {
    if (this.p2p) return this.p2p.getSnapshot();
    const { state } = this.host;
    return buildIdleP2PSnapshot({
      trackId: state.selectedTrackId,
      laps: state.p2pLaps,
      aiCount: state.p2pAiCount,
      difficulty: state.settings.difficulty,
      raceCc: state.settings.raceCc,
      noContact: state.p2pNoContact,
      damageEnabled: state.p2pDamageEnabled,
      visibility: state.p2pVisibility,
      region: state.p2pRegion,
    });
  }

  getDebugStats() {
    return {
      role: this.p2p?.getRole() ?? 'idle',
      connectedPeers: this.p2p?.getSnapshot().connectedPeerCount ?? 0,
      rttMs: this.p2p?.getSnapshot().averageRttMs ?? 0,
      telemetryRxCount: this.telemetryRxCount,
    };
  }

  getHudBadge(isOnlineP2PMode: boolean): string | null {
    if (!isOnlineP2PMode || !this.p2p?.isActive()) return null;
    const snap = this.p2p.getSnapshot();
    return `SKYMATCH P2P · ${snap.connectedPeerCount + 1} RACERS · ${snap.config.noContact ? 'NO-CONTACT · ' : ''}${snap.averageRttMs || 1}ms RTT`;
  }

  resetForRace(): void {
    this.remoteInterpolator?.reset();
    this.telemetryAccumSec = 0;
    this.telemetryRxCount = 0;
    this.finishSent = false;
  }

  updateConfigIfHost(patch: {
    trackId?: string;
    trackName?: string;
    trackUri?: string;
    trackShareCode?: string;
    aiCount?: number;
    laps?: number;
    noContact?: boolean;
    damageEnabled?: boolean;
    raceCc?: RaceCc;
    visibility?: LobbyVisibility;
    region?: string;
  }): void {
    if (this.p2p?.getRole() === 'host') {
      this.p2p.updateLobbyConfig(patch);
    }
  }

  updateLocalCarIfActive(carId: string): void {
    if (this.p2p?.isActive()) this.p2p.updateLocalCar(carId);
  }

  leaveIfActive(): void {
    if (this.p2p?.isActive()) void this.p2p.leave();
  }

  handleRestartInP2P(): void {
    if (this.p2p?.getRole() === 'host') {
      this.p2p.broadcastReturnLobby();
    } else {
      this.host.returnToMenu();
      this.openDialog();
    }
  }

  private buildHostRoomOptions() {
    const { state } = this.host;
    const tr = this.host.resolveTrackById(state.selectedTrackId);
    return {
      trackId: tr.id,
      trackName: tr.name,
      trackUri: tr.atUri,
      trackShareCode: tr.isCustom ? tr.shareCode : undefined,
      laps: state.p2pLaps,
      aiCount: state.p2pAiCount,
      difficulty: state.settings.difficulty,
      raceCc: state.settings.raceCc,
      noContact: state.p2pNoContact,
      damageEnabled: state.p2pDamageEnabled,
      visibility: state.p2pVisibility,
      region: state.p2pRegion,
      carId: state.selectedCarId,
      handleFallback: this.host.getActiveDriverHandle(),
    };
  }

  ensureSession(): Promise<P2PRaceSession> {
    if (this.p2p) return Promise.resolve(this.p2p);
    if (!this.p2pLoadPromise) {
      this.p2pLoadPromise = Promise.all([
        import('../net/p2pSession'),
        import('../net/remoteInterpolator'),
      ])
        .then(([{ P2PRaceSession }, { RemoteCarInterpolator }]) => {
          this.remoteInterpolator = new RemoteCarInterpolator('adaptive', 220);
          const session = new P2PRaceSession(
            this.host.auth,
            {
              onStateChange: () => {
                if (this.host.dom.p2pDialog.open) {
                  this.refreshDialog();
                } else if (this.host.state.mode === 'menu') {
                  this.host.refreshMenu();
                }
              },
              onRaceStart: (payload, localSlot) => {
                void this.host.onLaunchOnlineRace(payload, localSlot);
              },
              onTelemetry: (packet) => {
                this.telemetryRxCount++;
                this.remoteInterpolator?.pushPacket(packet, performance.now());
              },
              onBump: (evt) => {
                this.host
                  .getSim()
                  ?.applyRemoteBump(evt.fromSlot, evt.dVa, evt.dVr, evt.dYaw, evt.hitMag);
              },
              onFinishReport: (slot, finishTimeMs, bestLapMs) => {
                this.host.getSim()?.applyRemoteFinish(slot, finishTimeMs, bestLapMs);
              },
              onPeerDisconnected: (peer) => {
                this.remoteInterpolator?.removeSlot(peer.slot);
                const sim = this.host.getSim();
                if (sim && this.host.state.mode === 'race') {
                  sim.handOffRemotePeerToAi(peer.slot);
                  this.host.setLapToast(
                    `@${peer.handle} DISCONNECTED · AI TOOK OVER`,
                    'info',
                    5500,
                  );
                }
              },
              onReturnLobby: () => {
                if (this.host.state.mode === 'race') this.host.returnToMenu();
                this.openDialog();
              },
            },
            {
              endpoints: this.host.injectedEndpoints,
              iceServers: this.host.injectedEndpoints?.iceServers,
            },
          );
          if (!this.browserSubscribed) {
            this.browserSubscribed = true;
            session.lobbyBrowser.subscribe(() => {
              this.host.state.p2pPublicLobbies = session.getDiscoveredLobbies(
                this.host.state.p2pRegion,
              );
              if (this.host.state.mode === 'menu' && this.host.state.gameMode === 'online-p2p') {
                this.host.refreshMenu();
              }
            });
          }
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

  openDialog(): void {
    this.refreshDialog(true);
    if (!this.host.dom.p2pDialog.open) this.host.dom.p2pDialog.showModal();
  }

  refreshDialog(force = false): void {
    const { dom, state } = this.host;
    const snapshot = this.getSnapshot();
    const renderKey = buildP2PLobbyRenderKey(
      snapshot,
      state.selectedCarId,
      this.host.auth.getSession()?.did ?? '',
    );
    if (!force && renderKey === this.lastLobbyRenderKey) {
      patchP2PRttCells(dom.p2pBody, snapshot);
      return;
    }
    this.lastLobbyRenderKey = renderKey;
    const availableTracks = this.host.getAllAvailableTracks();
    dialogs.renderP2PLobbyDialog(
      dom.p2pBody,
      {
        snapshot,
        tracks: availableTracks.length > 0 ? availableTracks : ALL_TRACKS,
        cars: ALL_CARS,
        atprotoSession: this.host.auth.getSession(),
        localCarId: state.selectedCarId,
      },
      {
        onCreateManualSlot: async () => {
          const p2p = await this.ensureSession();
          await p2p.createManualInviteCode(this.buildHostRoomOptions());
        },
        onAcceptManualAnswer: async (code) => {
          try {
            const p2p = await this.ensureSession();
            await p2p.acceptManualAnswerCode(code);
            return {
              ok: true,
              message: 'Answer accepted — establishing direct WebRTC DataChannel!',
            };
          } catch (err) {
            return {
              ok: false,
              message: err instanceof Error ? err.message : 'Invalid SKMA1 answer code',
            };
          }
        },
        onPostInviteToBluesky: async (inviteUrl) => {
          try {
            const snap = this.getSnapshot();
            const tr = this.host.resolveTrackById(snap.config.trackId);
            const posted = await this.host.auth.postRaceInviteToBluesky({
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
          state.selectedCarId = carId;
          this.p2p?.updateLocalCar(carId);
        },
        onChangeNoContact: (noContact) => {
          state.p2pNoContact = noContact;
          this.p2p?.updateLobbyConfig({ noContact });
        },
        onChangeDamageEnabled: (damageEnabled) => {
          state.p2pDamageEnabled = damageEnabled;
          this.p2p?.updateLobbyConfig({ damageEnabled });
        },
        onToggleReady: () => {
          this.p2p?.toggleLocalReady();
        },
        onStartLiveRace: () => {
          try {
            this.p2p?.startLiveRace();
          } catch (err) {
            state.statusBanner = err instanceof Error ? err.message : 'Could not start P2P race';
            this.refreshDialog();
          }
        },
        onLeaveLobby: async () => {
          await this.p2p?.leave();
          if (dom.p2pDialog.open) dom.p2pDialog.close();
          if (state.mode === 'menu') this.host.refreshMenu();
        },
      },
    );
  }

  async scanPublicLobbies(): Promise<void> {
    const { state } = this.host;
    state.p2pScanning = true;
    state.p2pScanStatus = 'Scanning Bluesky Relay & Jetstream for live SkyMatch rooms...';
    if (state.mode === 'menu') this.host.refreshMenu();
    try {
      const p2p = await this.ensureSession();
      const lobbies = await p2p.scanPublicLobbies(state.p2pRegion);
      state.p2pPublicLobbies = lobbies;
      state.p2pScanStatus =
        lobbies.length > 0
          ? `${lobbies.length} live room${lobbies.length === 1 ? '' : 's'} discovered via SkyMatch`
          : 'No open public rooms right now — hit QUICK PLAY or HOST ROOM!';
    } catch (err) {
      state.p2pScanStatus =
        err instanceof Error ? `Scan failed: ${err.message}` : 'Could not scan public rooms';
    } finally {
      state.p2pScanning = false;
      if (state.mode === 'menu') this.host.refreshMenu();
    }
  }

  async runQuickPlay(): Promise<void> {
    const { dom, state } = this.host;
    if (!this.host.auth.isSignedIn()) {
      state.statusBanner =
        'Sign in with Bluesky for 1-click SkyMatch Quick Play (or use Direct Code!).';
      this.host.refreshMenu();
      await this.host.openAuthDialog();
      return;
    }
    try {
      const p2p = await this.ensureSession();
      state.p2pScanning = true;
      state.p2pScanStatus = 'SkyMatch Quick Play: searching open rooms (3s DID auto-merge)...';
      this.host.refreshMenu();
      this.openDialog();
      const res = await p2p.runQuickPlay(this.buildHostRoomOptions());
      state.p2pScanStatus =
        res.action === 'joined_existing'
          ? `Quick Play matched @${res.lobby?.record.hostHandle ?? 'host'}!`
          : res.action === 'merged_into_peer'
            ? `Auto-merged into @${res.lobby?.record.hostHandle ?? 'host'}'s room!`
            : 'Opened public Quick Play room — awaiting racers on Jetstream!';
    } catch (err) {
      state.statusBanner = err instanceof Error ? err.message : 'Quick Play failed';
      if (dom.p2pDialog.open) dom.p2pDialog.close();
    } finally {
      state.p2pScanning = false;
      if (state.mode === 'menu') this.host.refreshMenu();
    }
  }

  async joinPublicLobby(lobbyUri: string): Promise<void> {
    const res = await this.joinInput(lobbyUri);
    if (!res.ok) {
      this.host.state.statusBanner = res.message;
      if (this.host.state.mode === 'menu') this.host.refreshMenu();
    }
  }

  async hostAtproto(): Promise<void> {
    const { dom, state } = this.host;
    if (!this.host.auth.isSignedIn()) {
      state.statusBanner =
        'Sign in with Bluesky for 1-click SkyMatch ATProto lobbies (or use Direct Code!).';
      this.host.refreshMenu();
      await this.host.openAuthDialog();
      return;
    }
    try {
      const p2p = await this.ensureSession();
      this.openDialog();
      await p2p.hostAtprotoLobby(this.buildHostRoomOptions());
    } catch (err) {
      state.statusBanner = err instanceof Error ? err.message : 'Failed hosting SkyMatch P2P room';
      if (dom.p2pDialog.open) dom.p2pDialog.close();
      this.host.refreshMenu();
    }
  }

  async hostManual(): Promise<void> {
    const { dom, state } = this.host;
    try {
      const p2p = await this.ensureSession();
      this.openDialog();
      await p2p.createManualInviteCode(this.buildHostRoomOptions());
    } catch (err) {
      state.statusBanner =
        err instanceof Error ? err.message : 'Failed generating Direct Invite Code';
      if (dom.p2pDialog.open) dom.p2pDialog.close();
      this.host.refreshMenu();
    }
  }

  async joinInput(rawInput: string): Promise<{ ok: boolean; message: string }> {
    const { state } = this.host;
    try {
      const trimmed = rawInput.trim();
      const { extractRaceInviteFromHash } = await import('../net/protocol');
      const target = extractRaceInviteFromHash(
        trimmed.includes('#') ? trimmed.slice(trimmed.indexOf('#')) : `#match=${trimmed}`,
      );
      if (!target) {
        return { ok: false, message: 'Paste a #match=at://... invite link or SKM1:... code.' };
      }

      state.gameMode = 'online-p2p';
      if (target.kind === 'aturi') {
        if (!this.host.auth.isSignedIn()) {
          state.pendingRaceAtUri = target.value;
          await this.host.openAuthDialog();
          return {
            ok: false,
            message: 'Sign in with Bluesky to join a SkyMatch ATProto live lobby.',
          };
        }
        const p2p = await this.ensureSession();
        this.openDialog();
        await p2p.joinAtprotoLobby(target.value, {
          carId: state.selectedCarId,
          handleFallback: this.host.getActiveDriverHandle(),
        });
        return { ok: true, message: 'SkyMatch ATProto WebRTC handshake started!' };
      }

      const p2p = await this.ensureSession();
      this.openDialog();
      await p2p.joinManualOfferCode(target.value, {
        carId: state.selectedCarId,
        handleFallback: this.host.getActiveDriverHandle(),
      });
      return { ok: true, message: 'Answer code ready! Send SKMA1:... back to the host.' };
    } catch (err) {
      return { ok: false, message: err instanceof Error ? err.message : 'Failed joining P2P room' };
    }
  }

  syncLiveTelemetry(sim: RaceSimulation, dt: number): void {
    const p2p = this.p2p;
    if (!p2p || sim.phase === 'countdown') return;
    this.telemetryAccumSec += dt;
    if (this.telemetryAccumSec >= 0.05) {
      this.telemetryAccumSec %= 0.05;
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
    if (sim.playerCar.finished && !this.finishSent) {
      this.finishSent = true;
      p2p.sendFinishReport(
        sim.playerCar.finishTimeMs ?? Math.round(sim.raceTimeSec * 1000),
        sim.playerCar.bestLapMs,
      );
    }
  }
}
