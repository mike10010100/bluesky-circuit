import type { LobbyVisibility } from '@mike10010100/skymatch';
import { ALL_CARS } from '../content/cars';
import { ALL_TRACKS } from '../content/tracks';
import type { P2PRaceSession, P2PSessionSnapshot } from '../net/p2pSession';
import {
  computeNextP2PSeriesStandings,
  P2P_TRACK_VOTE_DURATION_MS,
  rollP2PTrackVoteOptions,
  tallyP2PTrackVotes,
  type P2PRaceStartPayload,
  type P2PReactionId,
  type P2PSeriesEntry,
  type P2PTrackVoteState,
} from '../net/protocol';
import type { RemoteCarInterpolator } from '../net/remoteInterpolator';
import type { RaceSimulation } from '../sim/raceState';
import { sanitizeRaceCc } from '../sim/surface';
import type { P2PRuleset, RaceCc, TrackDefinition } from '../sim/types';
import type { AtprotoAuthManager } from '../storage/atprotoAuth';
import type { ClientAtprotoOptions } from '../storage/atprotoLeaderboard';
import { getEffectiveLiveryForCar, type CarLiveryOverride } from '../storage/racerProfile';
import * as dialogs from '../ui/dialogs';
import type { P2PFinishHudState } from '../ui/hud';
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
  updateSettings: (patch: { raceCc?: RaceCc }) => void;
  openAuthDialog: () => Promise<void>;
  returnToMenu: () => void;
  onLaunchOnlineRace: (payload: P2PRaceStartPayload, localSlot: number) => Promise<void>;
}

function buildP2PLobbyRenderKey(
  snapshot: P2PSessionSnapshot,
  selectedCarId: string,
  authDid: string,
  seriesRaceCount: number,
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
    `${c.trackId}:${c.laps}:${c.aiCount}:${c.difficulty}:${c.raceCc}:${c.noContact ? 1 : 0}:${c.damageEnabled ? 1 : 0}:${c.ruleset ?? 'standard'}`,
    selectedCarId,
    authDid,
    String(seriesRaceCount),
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

export interface P2PReactionToast {
  id: number;
  slot: number;
  handle: string;
  reaction: P2PReactionId;
  expiresAtMs: number;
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
  private seriesStandings: P2PSeriesEntry[] = [];
  private seriesRaceCount = 0;
  private raceRecordedInSeries = false;
  private finishVersion = 0;
  private trackVote: P2PTrackVoteState | null = null;
  private trackVoteRoundSeq = 0;
  private trackVoteTimer: number | null = null;
  private reactionSeq = 0;
  private recentReactions: P2PReactionToast[] = [];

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
      ruleset: state.p2pRuleset,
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
    const ruleTag = snap.config.ruleset === 'elimination' ? 'KNOCKOUT · ' : '';
    return `SKYMATCH P2P · ${ruleTag}${snap.connectedPeerCount + 1} RACERS · ${snap.config.noContact ? 'NO-CONTACT · ' : ''}${snap.averageRttMs || 1}ms RTT`;
  }

  getActiveReactions(nowMs: number): P2PReactionToast[] {
    if (this.recentReactions.length === 0) return [];
    this.recentReactions = this.recentReactions.filter((r) => nowMs < r.expiresAtMs);
    return this.recentReactions;
  }

  sendReaction(reaction: P2PReactionId): boolean {
    if (!this.p2p?.isActive()) return false;
    return this.p2p.sendReaction(reaction);
  }

  broadcastEliminationIfHost(carId: string, elimOrder: number, nextElimInSec: number): void {
    if (this.p2p?.getRole() !== 'host') return;
    this.p2p.broadcastElimination(carId, elimOrder, nextElimInSec);
  }

  cancelTrackVote(): void {
    if (this.trackVoteTimer !== null) {
      window.clearTimeout(this.trackVoteTimer);
      this.trackVoteTimer = null;
    }
    if (this.trackVote !== null) {
      this.trackVote = null;
      this.finishVersion++;
    }
  }

  private startTrackVoteIfHost(): void {
    if (!this.p2p || this.p2p.getRole() !== 'host') return;
    const snap = this.p2p.getSnapshot();
    if (snap.connectedPeerCount < 1) return;
    this.cancelTrackVote();
    const available = this.host.getAllAvailableTracks();
    const pool = available.length > 0 ? available : ALL_TRACKS;
    const seed = Date.now() + this.seriesRaceCount * 101 + this.trackVoteRoundSeq * 37;
    const options = rollP2PTrackVoteOptions(pool, snap.config.trackId, seed);
    if (options.length === 0) return;

    const roundId = ++this.trackVoteRoundSeq;
    const endsAtMs = performance.now() + P2P_TRACK_VOTE_DURATION_MS;
    this.trackVote = { roundId, options, votesBySlot: {}, endsAtMs };
    this.finishVersion++;
    this.p2p.broadcastTrackVoteStart(roundId, options, P2P_TRACK_VOTE_DURATION_MS);

    this.trackVoteTimer = window.setTimeout(() => {
      this.trackVoteTimer = null;
      this.finalizeTrackVoteAndLaunch(roundId);
    }, P2P_TRACK_VOTE_DURATION_MS);
  }

  private finalizeTrackVoteAndLaunch(roundId: number): void {
    if (!this.p2p || this.p2p.getRole() !== 'host') return;
    if (!this.trackVote || this.trackVote.roundId !== roundId) return;
    const snap = this.p2p.getSnapshot();
    if (snap.connectedPeerCount < 1 || this.host.state.mode !== 'race') {
      this.cancelTrackVote();
      return;
    }
    const { winnerIndex } = tallyP2PTrackVotes(this.trackVote.options, this.trackVote.votesBySlot);
    const chosen = this.trackVote.options[winnerIndex];
    this.cancelTrackVote();
    if (!chosen) return;
    const track = this.host.resolveTrackById(chosen.trackId);
    this.applyHostTrackSelection(track);
    try {
      this.p2p.startLiveRace();
    } catch (err) {
      this.host.setLapToast(
        err instanceof Error ? err.message : 'Could not launch voted circuit',
        'err',
        4500,
      );
    }
  }

  castTrackVote(optionIndex: number): void {
    if (!this.p2p?.isActive() || !this.trackVote) return;
    const idx = Math.max(0, Math.min(this.trackVote.options.length - 1, Math.floor(optionIndex)));
    const snap = this.p2p.getSnapshot();
    if (snap.role === 'host') {
      this.applyHostVote(snap.localSlot, this.trackVote.roundId, idx);
    } else {
      this.trackVote.votesBySlot[snap.localSlot] = idx;
      this.finishVersion++;
      this.p2p.sendTrackVoteCast(this.trackVote.roundId, idx);
    }
  }

  private applyHostVote(slot: number, roundId: number, optionIndex: number): void {
    if (!this.p2p || this.p2p.getRole() !== 'host') return;
    if (!this.trackVote || this.trackVote.roundId !== roundId) return;
    if (optionIndex < 0 || optionIndex >= this.trackVote.options.length) return;
    this.trackVote.votesBySlot[slot] = optionIndex;
    this.finishVersion++;
    const remainingMs = Math.max(0, this.trackVote.endsAtMs - performance.now());
    this.p2p.broadcastTrackVoteState(roundId, { ...this.trackVote.votesBySlot }, remainingMs);
  }

  resetForRace(): void {
    this.cancelTrackVote();
    this.remoteInterpolator?.reset();
    this.telemetryAccumSec = 0;
    this.telemetryRxCount = 0;
    this.finishSent = false;
    this.raceRecordedInSeries = false;
    this.finishVersion++;
  }

  private resetSeries(): void {
    this.cancelTrackVote();
    this.seriesStandings = [];
    this.seriesRaceCount = 0;
    this.raceRecordedInSeries = false;
    this.recentReactions = [];
    this.finishVersion++;
  }

  private pickRotatedTrack(mode: 'next' | 'random'): TrackDefinition {
    const tracks = this.host.getAllAvailableTracks();
    const pool = tracks.length > 0 ? tracks : ALL_TRACKS;
    const currentId = this.p2p?.getSnapshot().config.trackId ?? this.host.state.selectedTrackId;
    const idx = pool.findIndex((t) => t.id === currentId);
    if (mode === 'random' && pool.length > 1) {
      let pick = Math.floor(Math.random() * pool.length);
      if (pick === idx) pick = (pick + 1) % pool.length;
      return pool[pick];
    }
    return pool[(idx + 1) % pool.length];
  }

  private applyHostTrackSelection(track: TrackDefinition): void {
    const { state } = this.host;
    state.selectedTrackId = track.id;
    state.selectedCupId = track.cupId;
    state.leaderboardTrackFilter = track.id;
    this.updateConfigIfHost({
      trackId: track.id,
      trackName: track.name,
      trackUri: track.atUri,
      trackShareCode: track.isCustom ? track.shareCode : undefined,
    });
  }

  recordRaceFinishInSeries(sim: RaceSimulation, force = false): void {
    if (!this.p2p?.isActive()) return;
    const humans = sim.cars.filter((c) => c.isPlayer || c.isRemoteHuman);
    const allFinished = humans.length > 0 && humans.every((c) => c.finished);
    this.finishVersion++;

    if (!force && !allFinished) return;
    if (this.raceRecordedInSeries) return;

    this.raceRecordedInSeries = true;
    const snap = this.p2p.getSnapshot();
    if (snap.role === 'host') {
      const peerBySlot = new Map(snap.peers.map((p) => [p.slot, p]));
      const results = humans.map((car) => {
        const slot = car.isPlayer
          ? snap.localSlot
          : Number(car.remotePeerId?.replace('slot-', '') ?? -1);
        const peer = peerBySlot.get(slot);
        const key = peer?.did ?? `handle:${car.name.toLowerCase()}`;
        return { key, handle: peer?.handle ?? car.name, position: car.position };
      });
      this.seriesStandings = computeNextP2PSeriesStandings(this.seriesStandings, results);
      this.seriesRaceCount++;
      this.p2p.broadcastSeriesUpdate(this.seriesStandings, this.seriesRaceCount);
      // Re-open room on SkyMatch between races so new friends can join seamlessly!
      this.p2p.setLobbyWaiting();
      this.startTrackVoteIfHost();
    }
  }

  getFinishHudState(sim: RaceSimulation, isOnlineP2PMode: boolean): P2PFinishHudState | null {
    if (!isOnlineP2PMode || !this.p2p?.isActive()) return null;
    const snap = this.p2p.getSnapshot();
    const humans = sim.cars.filter((c) => c.isPlayer || c.isRemoteHuman);
    const finishedHumans = humans.filter((c) => c.finished).length;
    const localPeer = snap.peers.find((p) => p.slot === snap.localSlot);
    const hostPeer = snap.peers.find((p) => p.isHost);
    const nextTrack = this.pickRotatedTrack('next');
    const vote = this.trackVote;
    const voteSecLeft = vote
      ? Math.max(0, Math.ceil((vote.endsAtMs - performance.now()) / 1000))
      : 0;
    const voteTally = vote ? tallyP2PTrackVotes(vote.options, vote.votesBySlot) : null;
    return {
      role: snap.role === 'host' ? 'host' : 'guest',
      roomId: snap.roomId,
      hostHandle: hostPeer?.handle ?? 'HOST',
      connectedHumans: snap.connectedPeerCount + 1,
      finishedHumans,
      totalHumans: humans.length,
      localReady: localPeer?.ready ?? true,
      nextTrackName: nextTrack.name,
      seriesRaceCount: this.seriesRaceCount,
      seriesStandings: this.seriesStandings,
      canPostSeriesToBluesky: this.host.auth.isSignedIn() && this.seriesStandings.length > 0,
      canSpectateLive: finishedHumans < humans.length,
      trackVote:
        vote && voteTally
          ? {
              roundId: vote.roundId,
              options: vote.options,
              counts: voteTally.counts,
              localVoteIndex: vote.votesBySlot[snap.localSlot] ?? -1,
              secondsLeft: voteSecLeft,
            }
          : null,
      version: this.finishVersion * 32 + voteSecLeft,
    };
  }

  async postSeriesToBluesky(
    sim: RaceSimulation | null,
  ): Promise<{ ok: boolean; message: string; bskyUrl?: string }> {
    if (!this.p2p?.isActive() || this.seriesStandings.length === 0) {
      return { ok: false, message: 'Finish a P2P race first to post series standings.' };
    }
    if (!this.host.auth.isSignedIn()) {
      return { ok: false, message: 'Sign in with Bluesky first to post series standings.' };
    }
    const snap = this.p2p.getSnapshot();
    const lastTrack = sim?.config.track ?? this.host.resolveTrackById(snap.config.trackId);
    const shareUrl = `${window.location.origin}${window.location.pathname}`;
    let cardImageBytes: Uint8Array | undefined;
    try {
      const { renderP2PSeriesPodiumCard } = await import('../ui/shareCards');
      cardImageBytes = await renderP2PSeriesPodiumCard({
        roomId: snap.roomId,
        raceCount: this.seriesRaceCount,
        lastTrack,
        standings: this.seriesStandings,
      });
    } catch {
      // Non-fatal: falls back to default OG banner
    }
    try {
      const posted = await this.host.auth.postSeriesPodiumToBluesky({
        roomId: snap.roomId,
        raceCount: this.seriesRaceCount,
        trackName: lastTrack.name,
        standings: this.seriesStandings,
        shareUrl,
        cardImageBytes,
      });
      return { ok: true, message: 'Posted!', bskyUrl: posted.bskyUrl };
    } catch (err) {
      return {
        ok: false,
        message: err instanceof Error ? err.message : 'Failed posting series podium',
      };
    }
  }

  startRematchSameTrack(): void {
    if (this.p2p?.getRole() !== 'host') return;
    this.cancelTrackVote();
    const sim = this.host.getSim();
    if (sim) this.recordRaceFinishInSeries(sim, true);
    this.cancelTrackVote();
    try {
      this.p2p.startLiveRace();
    } catch (err) {
      this.host.setLapToast(
        err instanceof Error ? err.message : 'Could not start rematch',
        'err',
        4500,
      );
    }
  }

  startNextTrackRace(): void {
    if (this.p2p?.getRole() !== 'host') return;
    this.cancelTrackVote();
    const sim = this.host.getSim();
    if (sim) this.recordRaceFinishInSeries(sim, true);
    this.cancelTrackVote();
    const nextTrack = this.pickRotatedTrack('next');
    this.applyHostTrackSelection(nextTrack);
    try {
      this.p2p.startLiveRace();
    } catch (err) {
      this.host.setLapToast(
        err instanceof Error ? err.message : 'Could not start next track',
        'err',
        4500,
      );
    }
  }

  toggleReadyFromFinish(): void {
    if (!this.p2p?.isActive()) return;
    this.p2p.toggleLocalReady();
    this.finishVersion++;
  }

  async leaveRoomToMenu(): Promise<void> {
    this.resetSeries();
    await this.p2p?.leave();
    if (this.host.dom.p2pDialog.open) this.host.dom.p2pDialog.close();
    this.host.returnToMenu();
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
    ruleset?: P2PRuleset;
    raceCc?: RaceCc;
    visibility?: LobbyVisibility;
    region?: string;
  }): void {
    if (this.p2p?.getRole() === 'host') {
      this.p2p.updateLobbyConfig(patch);
    }
  }

  private resolveLocalLivery(carId: string): CarLiveryOverride | undefined {
    const base = ALL_CARS.find((c) => c.id === carId) ?? ALL_CARS[0];
    return base ? getEffectiveLiveryForCar(base, this.host.state.racerProfile) : undefined;
  }

  updateLocalCarIfActive(carId: string): void {
    if (this.p2p?.isActive()) {
      this.p2p.updateLocalCar(carId, this.resolveLocalLivery(carId));
    }
  }

  leaveIfActive(): void {
    this.resetSeries();
    if (this.p2p?.isActive()) void this.p2p.leave();
  }

  handleRestartInP2P(): void {
    this.cancelTrackVote();
    if (this.p2p?.getRole() === 'host') {
      const sim = this.host.getSim();
      if (sim && sim.phase === 'finished') this.recordRaceFinishInSeries(sim, true);
      this.cancelTrackVote();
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
      ruleset: state.p2pRuleset,
      visibility: state.p2pVisibility,
      region: state.p2pRegion,
      carId: state.selectedCarId,
      livery: this.resolveLocalLivery(state.selectedCarId),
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
                this.finishVersion++;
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
                const sim = this.host.getSim();
                if (!sim) return;
                sim.applyRemoteFinish(slot, finishTimeMs, bestLapMs);
                this.recordRaceFinishInSeries(sim, false);
              },
              onPeerDisconnected: (peer) => {
                this.remoteInterpolator?.removeSlot(peer.slot);
                const sim = this.host.getSim();
                if (sim && this.host.state.mode === 'race') {
                  sim.handOffRemotePeerToAi(peer.slot);
                  this.recordRaceFinishInSeries(sim, false);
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
              onSeriesUpdate: (standings, raceCount) => {
                this.seriesStandings = standings;
                this.seriesRaceCount = raceCount;
                this.finishVersion++;
                if (this.host.dom.p2pDialog.open) this.refreshDialog(true);
              },
              onReaction: (evt) => {
                const now = performance.now();
                this.recentReactions = [
                  ...this.recentReactions.filter((r) => now < r.expiresAtMs),
                  {
                    id: ++this.reactionSeq,
                    slot: evt.slot,
                    handle: evt.handle,
                    reaction: evt.reaction,
                    expiresAtMs: now + 3200,
                  },
                ].slice(-4);
              },
              onVoteStart: (evt) => {
                this.trackVote = {
                  roundId: evt.roundId,
                  options: evt.options,
                  votesBySlot: {},
                  endsAtMs: performance.now() + evt.durationMs,
                };
                this.finishVersion++;
              },
              onVoteCast: (slot, roundId, optionIndex) => {
                this.applyHostVote(slot, roundId, optionIndex);
              },
              onVoteState: (evt) => {
                if (!this.trackVote || this.trackVote.roundId !== evt.roundId) return;
                this.trackVote.votesBySlot = evt.votesBySlot;
                this.trackVote.endsAtMs = performance.now() + evt.remainingMs;
                this.finishVersion++;
              },
              onElimSync: (evt) => {
                const sim = this.host.getSim();
                if (!sim) return;
                const elimCar = sim.applyRemoteElimination(
                  evt.carId,
                  evt.elimOrder,
                  evt.nextElimInSec,
                );
                if (elimCar) {
                  this.host.setLapToast(`💥 ${elimCar.name} KNOCKED OUT!`, 'info', 2800);
                }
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
      this.seriesRaceCount,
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
        seriesStandings: this.seriesStandings,
        seriesRaceCount: this.seriesRaceCount,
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
          this.p2p?.updateLocalCar(carId, this.resolveLocalLivery(carId));
        },
        onChangeTrack: (trackId) => {
          const tr = this.host.resolveTrackById(trackId);
          this.applyHostTrackSelection(tr);
        },
        onPickNextTrack: () => {
          this.applyHostTrackSelection(this.pickRotatedTrack('next'));
        },
        onPickRandomTrack: () => {
          this.applyHostTrackSelection(this.pickRotatedTrack('random'));
        },
        onChangeRaceCc: (raceCc) => {
          const safeCc = sanitizeRaceCc(raceCc);
          this.host.updateSettings({ raceCc: safeCc });
          this.p2p?.updateLobbyConfig({ raceCc: safeCc });
        },
        onChangeLaps: (laps) => {
          state.p2pLaps = laps;
          this.p2p?.updateLobbyConfig({ laps });
        },
        onChangeAiCount: (aiCount) => {
          state.p2pAiCount = aiCount;
          this.p2p?.updateLobbyConfig({ aiCount });
        },
        onChangeNoContact: (noContact) => {
          state.p2pNoContact = noContact;
          this.p2p?.updateLobbyConfig({ noContact });
        },
        onChangeDamageEnabled: (damageEnabled) => {
          state.p2pDamageEnabled = damageEnabled;
          this.p2p?.updateLobbyConfig({ damageEnabled });
        },
        onChangeRuleset: (ruleset: P2PRuleset) => {
          state.p2pRuleset = ruleset;
          this.p2p?.updateLobbyConfig({ ruleset });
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
          this.resetSeries();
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
          livery: this.resolveLocalLivery(state.selectedCarId),
          handleFallback: this.host.getActiveDriverHandle(),
        });
        return { ok: true, message: 'SkyMatch ATProto WebRTC handshake started!' };
      }

      const p2p = await this.ensureSession();
      this.openDialog();
      await p2p.joinManualOfferCode(target.value, {
        carId: state.selectedCarId,
        livery: this.resolveLocalLivery(state.selectedCarId),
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
