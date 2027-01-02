import {
  type DiscoveredLobby,
  LobbyBrowser,
  type LobbyRecord,
  type LobbyVisibility,
  type MatchmakingFilter,
  type PeerSummary,
  QuickPlayMatcher,
  type QuickPlayResult,
  type SessionRole,
  type SessionSnapshot,
  SKYMATCH_PROTOCOL_VERSION,
  SkyMatchSession,
} from '@mike10010100/skymatch';
import { getCanonicalCar, getCanonicalTrack, getMinTheoreticalLapMs } from '../sim/ghostVerifier';
import { sanitizeRaceCc } from '../sim/surface';
import type { Difficulty, P2PRuleset, RaceCc, TrackSurfaceKind } from '../sim/types';
import {
  type AtprotoAuthManager,
  type AtprotoEndpoints,
  sanitizeBlueskyAvatarUrl,
  sanitizeHandleText,
} from '../storage/atprotoAuth';
import { sanitizeCarLiveryOverride, type CarLiveryOverride } from '../storage/racerProfile';
import {
  buildCodeRaceInviteUrl,
  decodeTelemetryPacket,
  encodeTelemetryPacket,
  isValidP2PReaction,
  type P2PLobbyConfig,
  type P2PPeerSummary,
  type P2PRaceStartPayload,
  type P2PReactionId,
  type P2PSeriesEntry,
  type P2PTrackVoteOption,
  type TelemetryPacket,
} from './protocol';
import { createSkyMatchRecordAdapter, toSkyMatchEndpoints } from './skymatchAdapter';

export const BSC_SKYMATCH_GAME_ID = 'bluesky-circuit';
export const BSC_SKYMATCH_MODE = 'race';

export type P2PRole = SessionRole;
export type P2PVisibility = LobbyVisibility;

export interface P2PSessionSnapshot {
  role: P2PRole;
  roomId: string;
  config: P2PLobbyConfig;
  visibility: P2PVisibility;
  region: string;
  localSlot: number;
  peers: P2PPeerSummary[];
  lobbyUri: string | null;
  inviteUrl: string | null;
  manualOfferCode: string | null;
  manualAnswerCode: string | null;
  signalingState: string;
  iceWarning: string | null;
  connectedPeerCount: number;
  averageRttMs: number;
}

export interface P2PSessionCallbacks {
  onStateChange: (snapshot: P2PSessionSnapshot) => void;
  onRaceStart: (payload: P2PRaceStartPayload, localSlot: number) => void;
  onTelemetry: (packet: TelemetryPacket) => void;
  onBump?: (evt: {
    fromSlot: number;
    dVa: number;
    dVr: number;
    dYaw: number;
    hitMag: number;
  }) => void;
  onFinishReport: (slot: number, finishTimeMs: number, bestLapMs: number | null) => void;
  onPeerDisconnected: (peer: P2PPeerSummary) => void;
  onReturnLobby: () => void;
  onSeriesUpdate?: (standings: P2PSeriesEntry[], raceCount: number) => void;
  onReaction?: (evt: { slot: number; handle: string; reaction: P2PReactionId }) => void;
  onVoteStart?: (evt: {
    roundId: number;
    options: P2PTrackVoteOption[];
    durationMs: number;
  }) => void;
  onVoteCast?: (slot: number, roundId: number, optionIndex: number) => void;
  onVoteState?: (evt: {
    roundId: number;
    votesBySlot: Record<number, number>;
    remainingMs: number;
  }) => void;
  onElimSync?: (evt: { carId: string; elimOrder: number; nextElimInSec: number }) => void;
}

export interface HostRaceRoomOptions {
  trackId: string;
  trackName?: string;
  trackUri?: string;
  trackShareCode?: string;
  laps: number;
  aiCount: number;
  difficulty: Difficulty;
  raceCc?: RaceCc;
  noContact?: boolean;
  damageEnabled?: boolean;
  ruleset?: P2PRuleset;
  visibility?: P2PVisibility;
  region?: string;
  title?: string;
  quickPlay?: boolean;
  carId: string;
  livery?: CarLiveryOverride;
  handleFallback: string;
}

type CircuitAppMessage =
  | {
      type: 'start_race';
      payload: P2PRaceStartPayload;
    }
  | {
      type: 'finish_report';
      slot: number;
      finishTimeMs: number;
      bestLapMs: number | null;
    }
  | {
      type: 'bump';
      fromSlot: number;
      targetSlot: number;
      dVa: number;
      dVr: number;
      dYaw: number;
      hitMag: number;
    }
  | {
      type: 'return_lobby';
    }
  | {
      type: 'series_sync';
      raceCount: number;
      standings: P2PSeriesEntry[];
    }
  | {
      type: 'reaction';
      fromSlot: number;
      reaction: P2PReactionId;
    }
  | {
      type: 'vote_start';
      roundId: number;
      options: P2PTrackVoteOption[];
      durationMs: number;
    }
  | {
      type: 'vote_cast';
      slot: number;
      roundId: number;
      optionIndex: number;
    }
  | {
      type: 'vote_state';
      roundId: number;
      votesBySlot: Record<number, number>;
      remainingMs: number;
    }
  | {
      type: 'elim_sync';
      carId: string;
      elimOrder: number;
      nextElimInSec: number;
    };

const VALID_TRACK_SLUG_RE = /^[a-zA-Z0-9._-]{1,64}$/;

function sanitizeTrackSlug(raw: string): string {
  return VALID_TRACK_SLUG_RE.test(raw) ? raw : 'riviera-sunway';
}

function extractCarIdFromMeta(meta: Record<string, unknown> | undefined): string {
  const raw = typeof meta?.carId === 'string' ? meta.carId : '';
  return getCanonicalCar(raw) ? raw : 'vectra-f94';
}

function toCircuitPeerSummary(p: PeerSummary): P2PPeerSummary {
  return {
    peerId: p.peerId,
    slot: Math.max(0, Math.min(7, Math.floor(p.slot))),
    handle: sanitizeHandleText(p.handle).slice(0, 48) || 'RACER',
    did: p.did,
    avatar: sanitizeBlueskyAvatarUrl(p.avatar),
    carId: extractCarIdFromMeta(p.meta),
    livery: sanitizeCarLiveryOverride(p.meta?.livery) ?? undefined,
    ready: p.ready,
    rttMs: p.rttMs,
    jitterMs: p.jitterMs,
    packetLoss: p.packetLoss,
    isHost: p.isHost,
    connected: p.connected,
  };
}

function sanitizeStartRacePeer(raw: unknown): P2PRaceStartPayload['peers'][number] {
  const peer = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const rawHandle = typeof peer.handle === 'string' && peer.handle ? peer.handle : 'RACER';
  const rawCarId = typeof peer.carId === 'string' ? peer.carId : '';
  return {
    peerId: (typeof peer.peerId === 'string' ? peer.peerId : '').slice(0, 64),
    slot: Math.max(0, Math.min(7, Math.floor(Number(peer.slot) || 0))),
    handle: sanitizeHandleText(rawHandle).slice(0, 48),
    did: typeof peer.did === 'string' ? peer.did.slice(0, 128) : undefined,
    avatar: sanitizeBlueskyAvatarUrl(typeof peer.avatar === 'string' ? peer.avatar : undefined),
    carId: getCanonicalCar(rawCarId) ? rawCarId : 'vectra-f94',
    livery: sanitizeCarLiveryOverride(peer.livery) ?? undefined,
    isHost: Boolean(peer.isHost),
  };
}

function clampIntOrDefault(raw: unknown, min: number, max: number, fallback: number): number {
  const n = Number(raw);
  return Number.isFinite(n) && n >= min && n <= max ? Math.round(n) : fallback;
}

function sanitizeTrackIdOrFallback(raw: unknown, fallback: string): string {
  if (typeof raw !== 'string') return fallback;
  return getCanonicalTrack(raw) || VALID_TRACK_SLUG_RE.test(raw) ? raw : fallback;
}

function sanitizeSeriesEntry(raw: unknown): P2PSeriesEntry | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.key !== 'string' || typeof r.handle !== 'string') return null;
  return {
    key: r.key.slice(0, 128),
    handle: sanitizeHandleText(r.handle).slice(0, 48) || 'RACER',
    points: Math.max(0, Math.min(100_000, Math.floor(Number(r.points) || 0))),
    wins: Math.max(0, Math.min(10_000, Math.floor(Number(r.wins) || 0))),
    races: Math.max(0, Math.min(10_000, Math.floor(Number(r.races) || 0))),
    ...(typeof r.lastPos === 'number' && Number.isFinite(r.lastPos)
      ? { lastPos: Math.max(1, Math.min(32, Math.floor(r.lastPos))) }
      : {}),
  };
}

function sanitizeP2PRuleset(raw: unknown): P2PRuleset {
  return raw === 'elimination' ? 'elimination' : 'standard';
}

function sanitizeVoteOption(raw: unknown): P2PTrackVoteOption | null {
  if (!raw || typeof raw !== 'object') return null;
  const o = raw as Record<string, unknown>;
  const trackId = typeof o.trackId === 'string' ? o.trackId : '';
  if (!trackId || (!getCanonicalTrack(trackId) && !VALID_TRACK_SLUG_RE.test(trackId))) return null;
  const tag =
    o.tag === 'CLASSIC' || o.tag === 'STUNT' || o.tag === 'CUSTOM' || o.tag === 'WILDCARD'
      ? o.tag
      : 'WILDCARD';
  const surface: TrackSurfaceKind =
    o.surface === 'gravel' || o.surface === 'ice' || o.surface === 'mixed' ? o.surface : 'asphalt';
  const rawName = typeof o.trackName === 'string' && o.trackName ? o.trackName : trackId;
  return {
    trackId,
    trackName: sanitizeHandleText(rawName).slice(0, 48) || trackId,
    tag,
    surface,
  };
}

function sanitizeVotesBySlot(raw: unknown): Record<number, number> {
  const out: Record<number, number> = {};
  if (!raw || typeof raw !== 'object') return out;
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const slot = Math.floor(Number(k));
    const idx = Math.floor(Number(v));
    if (Number.isFinite(slot) && slot >= 0 && slot <= 7 && idx >= 0 && idx <= 2) {
      out[slot] = idx;
    }
  }
  return out;
}

function parseLobbyConfig(lobby: LobbyRecord | null, fallback: P2PLobbyConfig): P2PLobbyConfig {
  if (!lobby) return { ...fallback };
  const meta = lobby.meta ?? {};
  const diffRaw = meta.difficulty;
  return {
    roomId: lobby.roomId || fallback.roomId,
    trackId: sanitizeTrackIdOrFallback(lobby.mapId, fallback.trackId),
    trackUri: lobby.mapUri ?? (typeof meta.trackUri === 'string' ? meta.trackUri : undefined),
    trackShareCode:
      typeof meta.trackShareCode === 'string' && meta.trackShareCode.length <= 12_000
        ? meta.trackShareCode
        : undefined,
    laps: clampIntOrDefault(meta.laps, 1, 20, 3),
    aiCount: clampIntOrDefault(lobby.botCount ?? meta.aiCount, 0, 22, 8),
    difficulty: diffRaw === 'novice' || diffRaw === 'ace' ? diffRaw : 'pro',
    raceCc: sanitizeRaceCc(meta.raceCc),
    maxPlayers: Math.max(2, Math.min(8, lobby.maxPlayers || 8)),
    noContact: Boolean(meta.noContact),
    damageEnabled: meta.damageEnabled !== false,
    ruleset: sanitizeP2PRuleset(meta.ruleset),
  };
}

function buildLobbyMeta(
  config: P2PLobbyConfig,
  carId: string,
  trackName?: string,
  livery?: CarLiveryOverride,
): Record<string, unknown> {
  return {
    carId,
    ...(livery ? { livery } : {}),
    laps: config.laps,
    aiCount: config.aiCount,
    difficulty: config.difficulty,
    raceCc: config.raceCc,
    noContact: config.noContact,
    damageEnabled: config.damageEnabled,
    ruleset: config.ruleset ?? 'standard',
    ...(trackName ? { trackName: sanitizeHandleText(trackName).slice(0, 64) } : {}),
    ...(config.trackUri ? { trackUri: config.trackUri } : {}),
    ...(config.trackShareCode && config.trackShareCode.length <= 12_000
      ? { trackShareCode: config.trackShareCode }
      : {}),
  };
}

/**
 * 100% Pure Client-Side Live P2P WebRTC Multiplayer Session powered by `@mike10010100/skymatch`:
 * - Unified ATProto Matchmaking (`com.mike10010100.skymatch.lobby` & `.signal`): Public Server
 *   Browser, Leaderless Quick Play (3s deterministic DID auto-merge), Follows-first ranking,
 *   Bluesky blocklist + `followers`/`mutuals` social gates, and 30s heartbeats.
 * - Zero-Login Direct Invite Codes (`SKM1:` / `SKMA1:`): Works without any Bluesky account.
 * - Star mesh (2–8 human drivers) with 20 Hz 48-byte binary Frenet telemetry, slot-bound anti-cheat,
 *   proximity-validated physical bump/PIT sync, and RTT-compensated locked start countdowns.
 */
export class P2PRaceSession {
  readonly skyMatch: SkyMatchSession;
  readonly lobbyBrowser: LobbyBrowser;
  readonly quickPlay: QuickPlayMatcher;

  private readonly adapter;
  private readonly callbacks: P2PSessionCallbacks;

  private localCarId = 'vectra-f94';
  private localLivery?: CarLiveryOverride;
  private localReady = true;
  private visibility: P2PVisibility = 'public';
  private region = 'global';
  private trackName: string | undefined;

  private config: P2PLobbyConfig = {
    roomId: '',
    trackId: 'riviera-sunway',
    laps: 3,
    aiCount: 8,
    difficulty: 'pro',
    raceCc: 200,
    maxPlayers: 8,
    noContact: false,
    damageEnabled: true,
    ruleset: 'standard',
  };

  private lastSkyMatchSnap: SessionSnapshot;
  private telemetrySeq = 0;
  private lastBumpSentByTarget = new Map<number, number>();
  private lastBumpRecvBySender = new Map<number, number>();
  private lastReactionSentMs = 0;
  private lastReactionRecvBySender = new Map<number, number>();
  private pagehideHandler: (() => void) | null = null;

  constructor(
    auth: AtprotoAuthManager,
    callbacks: P2PSessionCallbacks,
    opts?: { endpoints?: AtprotoEndpoints; iceServers?: RTCIceServer[] },
  ) {
    this.callbacks = callbacks;
    this.adapter = createSkyMatchRecordAdapter(auth, opts?.endpoints);
    const smEndpoints = toSkyMatchEndpoints(opts?.endpoints, opts?.iceServers);

    this.lobbyBrowser = new LobbyBrowser({ endpoints: smEndpoints });
    this.quickPlay = new QuickPlayMatcher(this.lobbyBrowser, 3000);

    this.skyMatch = new SkyMatchSession({
      gameId: BSC_SKYMATCH_GAME_ID,
      protocolVersion: SKYMATCH_PROTOCOL_VERSION,
      adapter: this.adapter,
      endpoints: smEndpoints,
      callbacks: {
        onStateChange: (snap) => {
          this.lastSkyMatchSnap = snap;
          if (snap.role === 'guest' && snap.lobby) {
            this.config = parseLobbyConfig(snap.lobby, this.config);
            this.visibility = snap.lobby.visibility;
            this.region = snap.lobby.region ?? 'global';
          }
          this.callbacks.onStateChange(this.getSnapshot());
        },
        onControlMessage: (fromSlot, payload, peer) => {
          this.handleAppControlMessage(fromSlot, payload, peer);
        },
        onRealtimeBinary: (fromSlot, buffer) => {
          this.handleRealtimeBinary(fromSlot, buffer);
        },
        onPeerDisconnected: (peer) => {
          this.callbacks.onPeerDisconnected(toCircuitPeerSummary(peer));
        },
      },
    });

    this.lastSkyMatchSnap = this.skyMatch.getSnapshot();

    if (typeof window !== 'undefined') {
      this.pagehideHandler = () => {
        if (this.skyMatch.getRole() !== 'idle') {
          void this.skyMatch.leave();
        }
      };
      window.addEventListener('pagehide', this.pagehideHandler);
    }
  }

  getRole(): P2PRole {
    return this.skyMatch.getRole();
  }

  getLocalSlot(): number {
    return this.skyMatch.getLocalSlot();
  }

  isActive(): boolean {
    return this.skyMatch.getRole() !== 'idle';
  }

  getSnapshot(): P2PSessionSnapshot {
    const snap = this.lastSkyMatchSnap;
    const cfg =
      snap.role === 'host'
        ? { ...this.config, roomId: snap.roomId || this.config.roomId }
        : parseLobbyConfig(snap.lobby, { ...this.config, roomId: snap.roomId });
    const inviteUrl =
      snap.inviteUrl ??
      (snap.manualOfferCode ? buildCodeRaceInviteUrl(snap.manualOfferCode) : null);
    return {
      role: snap.role,
      roomId: snap.roomId || cfg.roomId,
      config: cfg,
      visibility: snap.lobby?.visibility ?? this.visibility,
      region: snap.lobby?.region ?? this.region,
      localSlot: snap.localSlot,
      peers: snap.peers.map(toCircuitPeerSummary),
      lobbyUri: snap.lobbyUri,
      inviteUrl,
      manualOfferCode: snap.manualOfferCode,
      manualAnswerCode: snap.manualAnswerCode,
      signalingState:
        snap.role === 'idle'
          ? 'Ready to host, browse, or quick-play a live race'
          : snap.signalingState,
      iceWarning: snap.iceWarning,
      connectedPeerCount: snap.connectedPeerCount,
      averageRttMs: snap.averageRttMs,
    };
  }

  // ==================== PUBLIC SERVER BROWSER & QUICK PLAY ====================

  async syncSocialSets(): Promise<void> {
    const [follows, blocks] = await Promise.all([
      this.adapter.getFollowDids?.().catch(() => new Set<string>()) ??
        Promise.resolve(new Set<string>()),
      this.adapter.getBlockedDids?.().catch(() => new Set<string>()) ??
        Promise.resolve(new Set<string>()),
    ]);
    this.lobbyBrowser.setSocialSets(follows, blocks);
  }

  getBrowserFilter(region?: string, onlyOpenSlots = false): MatchmakingFilter {
    return {
      gameId: BSC_SKYMATCH_GAME_ID,
      protocolVersion: SKYMATCH_PROTOCOL_VERSION,
      region: region && region !== 'global' ? region : 'all',
      onlyOpenSlots,
      allowInProgress: false,
    };
  }

  getDiscoveredLobbies(region?: string): DiscoveredLobby[] {
    return this.lobbyBrowser.getLobbies(this.getBrowserFilter(region, false));
  }

  async scanPublicLobbies(region?: string): Promise<DiscoveredLobby[]> {
    await this.syncSocialSets();
    this.lobbyBrowser.startLiveStream();
    return this.lobbyBrowser.refresh(this.getBrowserFilter(region, false));
  }

  async runQuickPlay(params: HostRaceRoomOptions): Promise<QuickPlayResult> {
    const id = this.adapter.getIdentity();
    if (!id) {
      throw new Error('Sign in with Bluesky for 1-click Quick Play (or use Direct Code)');
    }
    await this.syncSocialSets();
    this.lobbyBrowser.startLiveStream();
    const filter = this.getBrowserFilter(params.region, true);

    return this.quickPlay.findOrHost({
      localDid: id.did,
      filter,
      hasConnectedPeers: () => this.skyMatch.getSnapshot().connectedPeerCount > 0,
      onJoin: async (lobby) => {
        await this.joinAtprotoLobby(lobby.uri, {
          carId: params.carId,
          livery: params.livery,
          handleFallback: params.handleFallback,
        });
      },
      onHost: async () => {
        await this.hostAtprotoLobby({
          ...params,
          visibility: 'public',
          quickPlay: true,
        });
      },
      onAbortHost: async () => {
        await this.leave();
      },
    });
  }

  // ==================== HOSTING & JOINING ====================

  private applyHostOptions(params: HostRaceRoomOptions): void {
    this.localCarId = getCanonicalCar(params.carId) ? params.carId : 'vectra-f94';
    this.localLivery = sanitizeCarLiveryOverride(params.livery) ?? undefined;
    this.localReady = true;
    this.visibility = params.visibility ?? 'public';
    this.region = params.region ?? 'global';
    this.trackName = params.trackName;
    this.config = {
      roomId: '',
      trackId: sanitizeTrackSlug(params.trackId),
      trackUri: params.trackUri,
      trackShareCode: params.trackShareCode,
      laps: Math.max(1, Math.min(20, Math.round(params.laps))),
      aiCount: Math.max(0, Math.min(22, Math.round(params.aiCount))),
      difficulty: params.difficulty,
      raceCc: sanitizeRaceCc(params.raceCc),
      maxPlayers: 8,
      noContact: Boolean(params.noContact),
      damageEnabled: params.damageEnabled !== false,
      ruleset: sanitizeP2PRuleset(params.ruleset),
    };
  }

  async hostAtprotoLobby(params: HostRaceRoomOptions): Promise<P2PSessionSnapshot> {
    this.applyHostOptions(params);
    const meta = buildLobbyMeta(this.config, this.localCarId, this.trackName, this.localLivery);
    const snap = await this.skyMatch.hostAtprotoLobby(
      {
        title: params.title,
        visibility: this.visibility,
        region: this.region,
        mode: BSC_SKYMATCH_MODE,
        mapId: this.config.trackId,
        mapUri: this.config.trackUri,
        maxPlayers: this.config.maxPlayers,
        botCount: this.config.aiCount,
        joinInProgress: false,
        quickPlay: params.quickPlay,
        meta,
        inviteHashParam: 'match',
        inviteBaseUrl:
          typeof window !== 'undefined'
            ? `${window.location.origin}${window.location.pathname}`
            : 'https://circuit.mike10010100.com/',
      },
      params.handleFallback,
    );
    this.config.roomId = snap.roomId;
    return this.getSnapshot();
  }

  async createManualInviteCode(params: HostRaceRoomOptions): Promise<string> {
    if (this.skyMatch.getRole() !== 'host') {
      this.applyHostOptions({ ...params, visibility: 'unlisted' });
    }
    const meta = buildLobbyMeta(this.config, this.localCarId, this.trackName, this.localLivery);
    const code = await this.skyMatch.createManualOfferCode({
      mode: BSC_SKYMATCH_MODE,
      mapId: this.config.trackId,
      maxPlayers: this.config.maxPlayers,
      handleFallback: params.handleFallback,
      meta,
    });
    this.config.roomId = this.skyMatch.getSnapshot().roomId;
    return code;
  }

  async acceptManualAnswerCode(rawAnswerCode: string): Promise<void> {
    await this.skyMatch.acceptManualAnswerCode(rawAnswerCode);
  }

  async joinAtprotoLobby(
    lobbyUri: string,
    params: { carId: string; livery?: CarLiveryOverride; handleFallback: string },
  ): Promise<P2PSessionSnapshot> {
    this.localCarId = getCanonicalCar(params.carId) ? params.carId : 'vectra-f94';
    this.localLivery = sanitizeCarLiveryOverride(params.livery) ?? undefined;
    this.localReady = true;
    await this.skyMatch.joinAtprotoLobby(lobbyUri, {
      handleFallback: params.handleFallback,
      meta: { carId: this.localCarId, ...(this.localLivery ? { livery: this.localLivery } : {}) },
    });
    return this.getSnapshot();
  }

  async joinManualOfferCode(
    rawOfferCode: string,
    params: { carId: string; livery?: CarLiveryOverride; handleFallback: string },
  ): Promise<string> {
    this.localCarId = getCanonicalCar(params.carId) ? params.carId : 'vectra-f94';
    this.localLivery = sanitizeCarLiveryOverride(params.livery) ?? undefined;
    this.localReady = true;
    return this.skyMatch.joinManualOfferCode(rawOfferCode, {
      handleFallback: params.handleFallback,
      meta: { carId: this.localCarId, ...(this.localLivery ? { livery: this.localLivery } : {}) },
    });
  }

  // ==================== LOBBY CONTROLS & LIVE RACE SYNC ====================

  updateLobbyConfig(
    patch: Partial<
      Pick<
        P2PLobbyConfig,
        | 'trackId'
        | 'trackUri'
        | 'trackShareCode'
        | 'laps'
        | 'aiCount'
        | 'difficulty'
        | 'raceCc'
        | 'noContact'
        | 'damageEnabled'
        | 'ruleset'
      > & { trackName?: string; visibility?: P2PVisibility; region?: string }
    >,
  ): void {
    if (this.skyMatch.getRole() !== 'host') return;
    if (patch.trackName !== undefined) this.trackName = patch.trackName;
    if (patch.visibility !== undefined) this.visibility = patch.visibility;
    if (patch.region !== undefined) this.region = patch.region;
    this.config = {
      ...this.config,
      ...(patch.trackId !== undefined ? { trackId: sanitizeTrackSlug(patch.trackId) } : {}),
      ...(patch.trackUri !== undefined ? { trackUri: patch.trackUri } : {}),
      ...(patch.trackShareCode !== undefined ? { trackShareCode: patch.trackShareCode } : {}),
      ...(patch.laps !== undefined
        ? { laps: Math.max(1, Math.min(20, Math.round(patch.laps))) }
        : {}),
      ...(patch.aiCount !== undefined
        ? { aiCount: Math.max(0, Math.min(22, Math.round(patch.aiCount))) }
        : {}),
      ...(patch.difficulty !== undefined ? { difficulty: patch.difficulty } : {}),
      ...(patch.raceCc !== undefined ? { raceCc: sanitizeRaceCc(patch.raceCc) } : {}),
      ...(patch.noContact !== undefined ? { noContact: patch.noContact } : {}),
      ...(patch.damageEnabled !== undefined ? { damageEnabled: patch.damageEnabled } : {}),
      ...(patch.ruleset !== undefined ? { ruleset: sanitizeP2PRuleset(patch.ruleset) } : {}),
    };
    const meta = buildLobbyMeta(this.config, this.localCarId, this.trackName, this.localLivery);
    void this.skyMatch.updateLobbyStatus({
      mapId: this.config.trackId,
      mapUri: this.config.trackUri,
      botCount: this.config.aiCount,
      visibility: this.visibility,
      region: this.region,
      meta,
    });
  }

  updateLocalCar(carId: string, livery?: CarLiveryOverride): void {
    this.localCarId = getCanonicalCar(carId) ? carId : 'vectra-f94';
    if (livery !== undefined) {
      this.localLivery = sanitizeCarLiveryOverride(livery) ?? undefined;
    }
    this.skyMatch.updateLocalMeta({
      carId: this.localCarId,
      ...(this.localLivery ? { livery: this.localLivery } : {}),
    });
  }

  toggleLocalReady(): void {
    this.localReady = !this.localReady;
    this.skyMatch.setLocalReady(this.localReady);
  }

  startLiveRace(): P2PRaceStartPayload {
    if (this.skyMatch.getRole() !== 'host') {
      throw new Error('Only the room host can start the live race');
    }
    const snap = this.getSnapshot();
    const connectedPeers = snap.peers.filter((p) => p.connected);
    const rngSeed = Math.floor(Math.random() * 0x7fffffff) + 1;
    const basePayload: P2PRaceStartPayload = {
      roomId: snap.roomId,
      trackId: this.config.trackId,
      trackUri: this.config.trackUri,
      trackShareCode: this.config.trackShareCode,
      laps: this.config.laps,
      aiCount: this.config.aiCount,
      difficulty: this.config.difficulty,
      raceCc: this.config.raceCc,
      noContact: this.config.noContact,
      damageEnabled: this.config.damageEnabled,
      ruleset: this.config.ruleset ?? 'standard',
      rngSeed,
      countdownDelayMs: 600,
      peers: connectedPeers.map((p) => ({
        peerId: p.peerId,
        slot: p.slot,
        handle: p.handle,
        did: p.did,
        avatar: p.avatar,
        carId: p.carId,
        ...(p.livery ? { livery: p.livery } : {}),
        isHost: p.isHost,
      })),
    };

    // Reset per-race bump rate-limiters so Race #2..#N start completely fresh on the same WebRTC mesh!
    this.lastBumpSentByTarget.clear();
    this.lastBumpRecvBySender.clear();

    // Mark SkyMatch lobby `in_match` so Quick Play & Server Browser don't drop joiners into a locked grid
    void this.skyMatch.updateLobbyStatus({ status: 'in_match' });

    // Compensate each peer's start delay by half their measured RTT so countdowns stay locked!
    for (const peer of connectedPeers) {
      if (peer.slot === snap.localSlot) continue;
      const halfRtt = Math.min(250, Math.round(peer.rttMs * 0.5));
      this.skyMatch.sendAppControl(
        {
          type: 'start_race',
          payload: {
            ...basePayload,
            countdownDelayMs: Math.max(100, basePayload.countdownDelayMs - halfRtt),
          },
        } satisfies CircuitAppMessage,
        peer.slot,
      );
    }

    this.callbacks.onRaceStart(basePayload, snap.localSlot);
    return basePayload;
  }

  setLobbyWaiting(): void {
    if (this.skyMatch.getRole() !== 'host') return;
    void this.skyMatch.updateLobbyStatus({ status: 'waiting' });
  }

  broadcastSeriesUpdate(standings: P2PSeriesEntry[], raceCount: number): void {
    if (this.skyMatch.getRole() !== 'host') return;
    this.skyMatch.sendAppControl({
      type: 'series_sync',
      raceCount: Math.max(0, Math.floor(raceCount)),
      standings: standings.slice(0, 16),
    } satisfies CircuitAppMessage);
  }

  broadcastReturnLobby(): void {
    if (this.skyMatch.getRole() !== 'host') return;
    void this.skyMatch.updateLobbyStatus({ status: 'waiting' });
    this.skyMatch.sendAppControl({ type: 'return_lobby' } satisfies CircuitAppMessage);
    this.callbacks.onReturnLobby();
  }

  sendReaction(reaction: P2PReactionId): boolean {
    const role = this.skyMatch.getRole();
    if (role === 'idle' || !isValidP2PReaction(reaction)) return false;
    const now = performance.now();
    if (now - this.lastReactionSentMs < 1000) return false;
    this.lastReactionSentMs = now;
    const snap = this.getSnapshot();
    const localSlot = snap.localSlot;
    const localHandle = snap.peers.find((p) => p.slot === localSlot)?.handle ?? 'YOU';
    const msg: CircuitAppMessage = { type: 'reaction', fromSlot: localSlot, reaction };
    if (role === 'host') {
      this.skyMatch.sendAppControl(msg);
    } else {
      this.skyMatch.sendAppControl(msg, 0);
    }
    this.callbacks.onReaction?.({ slot: localSlot, handle: localHandle, reaction });
    return true;
  }

  broadcastTrackVoteStart(
    roundId: number,
    options: P2PTrackVoteOption[],
    durationMs: number,
  ): void {
    if (this.skyMatch.getRole() !== 'host') return;
    this.skyMatch.sendAppControl({
      type: 'vote_start',
      roundId: Math.floor(roundId),
      options: options.slice(0, 3),
      durationMs: Math.max(3000, Math.min(30_000, Math.round(durationMs))),
    } satisfies CircuitAppMessage);
  }

  sendTrackVoteCast(roundId: number, optionIndex: number): void {
    const role = this.skyMatch.getRole();
    if (role === 'idle') return;
    const cleanIdx = Math.max(0, Math.min(2, Math.floor(optionIndex)));
    const localSlot = this.skyMatch.getLocalSlot();
    if (role === 'guest') {
      this.skyMatch.sendAppControl(
        {
          type: 'vote_cast',
          slot: localSlot,
          roundId: Math.floor(roundId),
          optionIndex: cleanIdx,
        } satisfies CircuitAppMessage,
        0,
      );
    }
  }

  broadcastTrackVoteState(
    roundId: number,
    votesBySlot: Record<number, number>,
    remainingMs: number,
  ): void {
    if (this.skyMatch.getRole() !== 'host') return;
    this.skyMatch.sendAppControl({
      type: 'vote_state',
      roundId: Math.floor(roundId),
      votesBySlot,
      remainingMs: Math.max(0, Math.round(remainingMs)),
    } satisfies CircuitAppMessage);
  }

  broadcastElimination(carId: string, elimOrder: number, nextElimInSec: number): void {
    if (this.skyMatch.getRole() !== 'host') return;
    this.skyMatch.sendAppControl({
      type: 'elim_sync',
      carId: carId.slice(0, 48),
      elimOrder: Math.max(1, Math.min(32, Math.floor(elimOrder))),
      nextElimInSec: Math.max(0, Math.round(nextElimInSec * 10) / 10),
    } satisfies CircuitAppMessage);
  }

  sendLocalTelemetry(packet: Omit<TelemetryPacket, 'slot' | 'seq'>): void {
    if (this.skyMatch.getRole() === 'idle') return;
    this.telemetrySeq = (this.telemetrySeq + 1) & 0xffff;
    const buf = encodeTelemetryPacket({
      ...packet,
      slot: this.skyMatch.getLocalSlot(),
      seq: this.telemetrySeq,
    });
    this.skyMatch.sendRealtimeBinary(buf);
  }

  sendFinishReport(finishTimeMs: number, bestLapMs: number | null): void {
    const msg: CircuitAppMessage = {
      type: 'finish_report',
      slot: this.skyMatch.getLocalSlot(),
      finishTimeMs,
      bestLapMs,
    };
    this.skyMatch.sendAppControl(msg);
  }

  sendBumpImpulse(evt: {
    targetSlot: number;
    dVa: number;
    dVr: number;
    dYaw: number;
    hitMag: number;
  }): void {
    const role = this.skyMatch.getRole();
    const localSlot = this.skyMatch.getLocalSlot();
    if (role === 'idle' || this.config.noContact || evt.targetSlot === localSlot) return;

    const now = performance.now();
    const prev = this.lastBumpSentByTarget.get(evt.targetSlot) ?? 0;
    if (now - prev < 65) return;
    this.lastBumpSentByTarget.set(evt.targetSlot, now);

    const msg: CircuitAppMessage = {
      type: 'bump',
      fromSlot: localSlot,
      targetSlot: evt.targetSlot,
      dVa: Math.round(Math.max(-16, Math.min(16, evt.dVa)) * 100) / 100,
      dVr: Math.round(Math.max(-12, Math.min(12, evt.dVr)) * 100) / 100,
      dYaw: Math.round(Math.max(-4.5, Math.min(4.5, evt.dYaw)) * 100) / 100,
      hitMag: Math.round(Math.max(0.15, Math.min(0.95, evt.hitMag)) * 100) / 100,
    };
    if (role === 'host') {
      this.skyMatch.sendAppControl(msg, evt.targetSlot);
    } else {
      this.skyMatch.sendAppControl(msg, 0);
    }
  }

  async leave(): Promise<void> {
    this.lastBumpSentByTarget.clear();
    this.lastBumpRecvBySender.clear();
    this.lastReactionRecvBySender.clear();
    await this.skyMatch.leave();
  }

  // ==================== INCOMING DATA PLANE & ANTI-CHEAT ====================

  private handleRealtimeBinary(fromSlot: number, buffer: ArrayBuffer): void {
    const decoded = decodeTelemetryPacket(buffer);
    if (!decoded) return;

    const role = this.skyMatch.getRole();
    const localSlot = this.skyMatch.getLocalSlot();

    // CRITICAL ANTI-CHEAT: Bind every incoming telemetry packet strictly to its authenticated sender slot!
    if (role === 'host' && decoded.slot !== fromSlot) return;
    if (role === 'guest' && decoded.slot === localSlot) return;

    this.callbacks.onTelemetry(decoded);

    // Host star-relays verified guest telemetry to all OTHER connected guests
    if (role === 'host') {
      this.skyMatch.broadcastRealtimeBinaryExcept(buffer, fromSlot);
    }
  }

  private handleAppControlMessage(fromSlot: number, raw: unknown, peer: PeerSummary): void {
    if (!raw || typeof raw !== 'object') return;
    const msg = raw as Record<string, unknown>;
    if (typeof msg.type !== 'string') return;
    const role = this.skyMatch.getRole();

    switch (msg.type) {
      case 'start_race':
        if (role === 'guest' && peer.isHost) this.handleStartRaceMessage(msg);
        return;
      case 'finish_report':
        this.handleFinishReportMessage(fromSlot, peer, msg);
        return;
      case 'bump':
        this.handleBumpMessage(fromSlot, msg);
        return;
      case 'return_lobby':
        if (role === 'guest' && peer.isHost) this.callbacks.onReturnLobby();
        return;
      case 'series_sync':
        if (role === 'guest' && peer.isHost) this.handleSeriesSyncMessage(msg);
        return;
      case 'reaction':
        this.handleReactionMessage(fromSlot, msg);
        return;
      case 'vote_start':
        if (role === 'guest' && peer.isHost) this.handleVoteStartMessage(msg);
        return;
      case 'vote_cast':
        if (role === 'host') this.handleVoteCastMessage(fromSlot, msg);
        return;
      case 'vote_state':
        if (role === 'guest' && peer.isHost) this.handleVoteStateMessage(msg);
        return;
      case 'elim_sync':
        if (role === 'guest' && peer.isHost) this.handleElimSyncMessage(msg);
        return;
    }
  }

  private handleReactionMessage(fromSlot: number, msg: Record<string, unknown>): void {
    if (!isValidP2PReaction(msg.reaction)) return;
    const role = this.skyMatch.getRole();
    const senderSlot = role === 'host' ? fromSlot : Math.floor(Number(msg.fromSlot));
    if (!Number.isFinite(senderSlot) || senderSlot < 0 || senderSlot > 7) return;
    if (senderSlot === this.skyMatch.getLocalSlot()) return;

    const now = performance.now();
    if (now - (this.lastReactionRecvBySender.get(senderSlot) ?? 0) < 900) return;
    this.lastReactionRecvBySender.set(senderSlot, now);

    const peer = this.getSnapshot().peers.find((p) => p.slot === senderSlot);
    this.callbacks.onReaction?.({
      slot: senderSlot,
      handle: peer?.handle ?? `P${senderSlot + 1}`,
      reaction: msg.reaction,
    });
    if (role === 'host') {
      this.skyMatch.broadcastAppControlExcept(
        {
          type: 'reaction',
          fromSlot: senderSlot,
          reaction: msg.reaction,
        } satisfies CircuitAppMessage,
        fromSlot,
      );
    }
  }

  private handleVoteStartMessage(msg: Record<string, unknown>): void {
    if (!Array.isArray(msg.options)) return;
    const options: P2PTrackVoteOption[] = [];
    for (const raw of msg.options.slice(0, 3)) {
      const clean = sanitizeVoteOption(raw);
      if (clean) options.push(clean);
    }
    if (options.length === 0) return;
    const roundId = Math.max(1, Math.floor(Number(msg.roundId) || 1));
    const durationMs = Math.max(
      3000,
      Math.min(30_000, Math.round(Number(msg.durationMs) || 12_000)),
    );
    this.callbacks.onVoteStart?.({ roundId, options, durationMs });
  }

  private handleVoteCastMessage(fromSlot: number, msg: Record<string, unknown>): void {
    const roundId = Math.floor(Number(msg.roundId));
    const optionIndex = Math.floor(Number(msg.optionIndex));
    if (!Number.isFinite(roundId) || !Number.isFinite(optionIndex)) return;
    if (optionIndex < 0 || optionIndex > 2) return;
    this.callbacks.onVoteCast?.(fromSlot, roundId, optionIndex);
  }

  private handleVoteStateMessage(msg: Record<string, unknown>): void {
    const roundId = Math.max(1, Math.floor(Number(msg.roundId) || 1));
    const remainingMs = Math.max(0, Math.min(30_000, Math.round(Number(msg.remainingMs) || 0)));
    this.callbacks.onVoteState?.({
      roundId,
      votesBySlot: sanitizeVotesBySlot(msg.votesBySlot),
      remainingMs,
    });
  }

  private handleElimSyncMessage(msg: Record<string, unknown>): void {
    if (typeof msg.carId !== 'string' || !msg.carId) return;
    const elimOrder = Math.max(1, Math.min(32, Math.floor(Number(msg.elimOrder) || 1)));
    const nextElimInSec = Math.max(0, Math.min(60, Number(msg.nextElimInSec) || 0));
    this.callbacks.onElimSync?.({
      carId: msg.carId.slice(0, 48),
      elimOrder,
      nextElimInSec,
    });
  }

  private handleSeriesSyncMessage(msg: Record<string, unknown>): void {
    if (!Array.isArray(msg.standings)) return;
    const raceCount = Math.max(0, Math.min(999, Math.floor(Number(msg.raceCount) || 0)));
    const standings: P2PSeriesEntry[] = [];
    for (const raw of msg.standings.slice(0, 16)) {
      const entry = sanitizeSeriesEntry(raw);
      if (entry) standings.push(entry);
    }
    this.callbacks.onSeriesUpdate?.(standings, raceCount);
  }

  private handleStartRaceMessage(msg: Record<string, unknown>): void {
    if (!msg.payload || typeof msg.payload !== 'object') return;
    const p = msg.payload as Record<string, unknown>;
    if (!Array.isArray(p.peers)) return;
    const rawTrackId = typeof p.trackId === 'string' ? p.trackId : this.config.trackId;
    const sanitizedPayload: P2PRaceStartPayload = {
      roomId: (typeof p.roomId === 'string' && p.roomId ? p.roomId : this.config.roomId).slice(
        0,
        32,
      ),
      trackId:
        getCanonicalTrack(rawTrackId) || VALID_TRACK_SLUG_RE.test(rawTrackId)
          ? rawTrackId
          : this.config.trackId,
      trackUri: typeof p.trackUri === 'string' ? p.trackUri.slice(0, 256) : this.config.trackUri,
      trackShareCode:
        typeof p.trackShareCode === 'string' && p.trackShareCode.length <= 12_000
          ? p.trackShareCode
          : this.config.trackShareCode,
      laps: Math.max(1, Math.min(20, Math.round(Number(p.laps) || 3))),
      aiCount: Math.max(0, Math.min(22, Math.round(Number(p.aiCount) || 0))),
      difficulty: p.difficulty === 'novice' || p.difficulty === 'ace' ? p.difficulty : 'pro',
      raceCc: sanitizeRaceCc(p.raceCc),
      noContact: Boolean(p.noContact),
      damageEnabled: p.damageEnabled !== false,
      ruleset: sanitizeP2PRuleset(p.ruleset),
      rngSeed:
        typeof p.rngSeed === 'number' && Number.isFinite(p.rngSeed) ? Math.floor(p.rngSeed) : 1,
      countdownDelayMs: Math.max(
        100,
        Math.min(5000, Math.round(Number(p.countdownDelayMs) || 600)),
      ),
      peers: p.peers.slice(0, 8).map(sanitizeStartRacePeer),
    };
    // Sync guest local room config immediately so multi-race chains on new tracks validate finish times cleanly
    this.config = {
      ...this.config,
      roomId: sanitizedPayload.roomId,
      trackId: sanitizedPayload.trackId,
      trackUri: sanitizedPayload.trackUri,
      trackShareCode: sanitizedPayload.trackShareCode,
      laps: sanitizedPayload.laps,
      aiCount: sanitizedPayload.aiCount,
      difficulty: sanitizedPayload.difficulty,
      raceCc: sanitizedPayload.raceCc,
      noContact: sanitizedPayload.noContact,
      damageEnabled: sanitizedPayload.damageEnabled,
      ruleset: sanitizedPayload.ruleset,
    };
    this.lastBumpSentByTarget.clear();
    this.lastBumpRecvBySender.clear();
    this.callbacks.onRaceStart(sanitizedPayload, this.skyMatch.getLocalSlot());
  }

  private handleFinishReportMessage(
    fromSlot: number,
    peer: PeerSummary,
    msg: Record<string, unknown>,
  ): void {
    const role = this.skyMatch.getRole();
    const authoritativeSlot = role === 'host' ? fromSlot : msg.slot;
    if (typeof authoritativeSlot !== 'number' || authoritativeSlot < 0 || authoritativeSlot > 7) {
      return;
    }
    if (typeof msg.finishTimeMs !== 'number' || !Number.isFinite(msg.finishTimeMs)) return;

    const peerCarId = extractCarIdFromMeta(peer.meta);
    const minLapMs = getMinTheoreticalLapMs(this.config.trackId, peerCarId, this.config.raceCc);
    const minRaceMs =
      this.config.ruleset === 'elimination' ? 5_000 : minLapMs * this.config.laps * 0.85;
    if (msg.finishTimeMs < minRaceMs || msg.finishTimeMs > 3_600_000) return;

    const bestLapMs =
      typeof msg.bestLapMs === 'number' &&
      Number.isFinite(msg.bestLapMs) &&
      msg.bestLapMs >= minLapMs * 0.85
        ? Math.round(msg.bestLapMs)
        : null;

    const finishTimeMs = Math.round(msg.finishTimeMs);
    this.callbacks.onFinishReport(authoritativeSlot, finishTimeMs, bestLapMs);

    if (role === 'host') {
      const verifiedMsg: CircuitAppMessage = {
        type: 'finish_report',
        slot: authoritativeSlot,
        finishTimeMs,
        bestLapMs,
      };
      this.skyMatch.broadcastAppControlExcept(verifiedMsg, fromSlot);
    }
  }

  private handleBumpMessage(fromSlot: number, msg: Record<string, unknown>): void {
    if (this.config.noContact) return;
    const role = this.skyMatch.getRole();
    const localSlot = this.skyMatch.getLocalSlot();
    const rawFromSlot = role === 'host' ? fromSlot : msg.fromSlot;
    if (typeof rawFromSlot !== 'number') return;

    const targetSlot = Math.floor(Number(msg.targetSlot));
    if (
      !Number.isFinite(rawFromSlot) ||
      rawFromSlot < 0 ||
      rawFromSlot > 7 ||
      !Number.isFinite(targetSlot) ||
      targetSlot < 0 ||
      targetSlot > 7 ||
      rawFromSlot === targetSlot
    ) {
      return;
    }

    const dVa = Number(msg.dVa);
    const dVr = Number(msg.dVr);
    const dYaw = Number(msg.dYaw);
    const hitMag = Number(msg.hitMag);
    if (
      !Number.isFinite(dVa) ||
      !Number.isFinite(dVr) ||
      !Number.isFinite(dYaw) ||
      !Number.isFinite(hitMag)
    ) {
      return;
    }

    const now = performance.now();
    const prevRecv = this.lastBumpRecvBySender.get(rawFromSlot) ?? 0;
    if (now - prevRecv < 50) return;
    this.lastBumpRecvBySender.set(rawFromSlot, now);

    const cleanMsg: CircuitAppMessage = {
      type: 'bump',
      fromSlot: rawFromSlot,
      targetSlot,
      dVa: Math.max(-16, Math.min(16, dVa)),
      dVr: Math.max(-12, Math.min(12, dVr)),
      dYaw: Math.max(-4.5, Math.min(4.5, dYaw)),
      hitMag: Math.max(0.15, Math.min(0.95, hitMag)),
    };

    if (targetSlot === localSlot) {
      this.callbacks.onBump?.({
        fromSlot: cleanMsg.fromSlot,
        dVa: cleanMsg.dVa,
        dVr: cleanMsg.dVr,
        dYaw: cleanMsg.dYaw,
        hitMag: cleanMsg.hitMag,
      });
    } else if (role === 'host') {
      this.skyMatch.sendAppControl(cleanMsg, targetSlot);
    }
  }
}
