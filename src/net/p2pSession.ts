import { getCanonicalCar, getCanonicalTrack, getMinTheoreticalLapMs } from '../sim/ghostVerifier';
import { sanitizeRaceCc } from '../sim/surface';
import type { Difficulty, RaceCc } from '../sim/types';
import {
  ATPROTO_LOBBY_NSID,
  ATPROTO_SIGNAL_NSID,
  AtprotoAuthManager,
  DEFAULT_JETSTREAM_URL,
  fetchAtUriRecord,
  sanitizeBlueskyAvatarUrl,
  sanitizeHandleText,
  type AtprotoEndpoints,
} from '../storage/atprotoAuth';
import {
  buildAtUriRaceInviteUrl,
  buildCodeRaceInviteUrl,
  decodeManualSignalCode,
  decodeTelemetryPacket,
  encodeManualSignalCode,
  encodeTelemetryPacket,
  type ManualSignalEnvelope,
  type P2PControlMessage,
  type P2PLobbyConfig,
  type P2PPeerSummary,
  type P2PRaceStartPayload,
  type TelemetryPacket,
} from './protocol';

export type P2PRole = 'idle' | 'host' | 'guest';

export interface P2PSessionSnapshot {
  role: P2PRole;
  roomId: string;
  config: P2PLobbyConfig;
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
}

interface PeerLink {
  peerId: string;
  slot: number;
  did?: string;
  avatar?: string;
  handle: string;
  carId: string;
  ready: boolean;
  isHost: boolean;
  pc: RTCPeerConnection;
  controlDc: RTCDataChannel | null;
  telemetryDc: RTCDataChannel | null;
  connected: boolean;
  rttMs: number;
  pendingSignalRkey?: string;
  pendingTimeout?: ReturnType<typeof setTimeout>;
  lastPingSentT0?: number;
}

const DEFAULT_ICE_SERVERS: RTCIceServer[] = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' },
  { urls: 'stun:stun.cloudflare.com:3478' },
];

function makeRoomId(): string {
  return `BSC-${Math.random().toString(36).slice(2, 6).toUpperCase()}${Math.random().toString(36).slice(2, 4).toUpperCase()}`;
}

function makePeerId(): string {
  return `peer-${Math.random().toString(36).slice(2, 10)}`;
}

function sanitizeLobbyPeerSummary(raw: unknown): P2PPeerSummary | null {
  if (!raw || typeof raw !== 'object') return null;
  const p = raw as Record<string, unknown>;
  const rawHandle = typeof p.handle === 'string' && p.handle ? p.handle : 'RACER';
  const rawCarId = typeof p.carId === 'string' ? p.carId : '';
  return {
    peerId: typeof p.peerId === 'string' ? p.peerId.slice(0, 64) : '',
    slot: Math.max(0, Math.min(7, Math.floor(Number(p.slot) || 0))),
    handle: sanitizeHandleText(rawHandle).slice(0, 48),
    did: typeof p.did === 'string' ? p.did.slice(0, 128) : undefined,
    avatar: sanitizeBlueskyAvatarUrl(typeof p.avatar === 'string' ? p.avatar : undefined),
    carId: getCanonicalCar(rawCarId) ? rawCarId : 'vectra-f94',
    ready: Boolean(p.ready),
    rttMs: typeof p.rttMs === 'number' && Number.isFinite(p.rttMs) ? p.rttMs : 0,
    isHost: Boolean(p.isHost),
    connected: Boolean(p.connected),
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
    isHost: Boolean(peer.isHost),
  };
}

/**
 * Wait until WebRTC ICE gathering completes (trickle-free full SDP) with a bounded deadline
 * so offline / strict-NAT environments never stall indefinitely.
 */
async function waitForIceGathering(pc: RTCPeerConnection, timeoutMs = 2800): Promise<void> {
  if (pc.iceGatheringState === 'complete') return;
  await new Promise<void>((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      pc.removeEventListener('icegatheringstatechange', onChange);
      resolve();
    };
    const onChange = () => {
      if (pc.iceGatheringState === 'complete') finish();
    };
    const timer = setTimeout(finish, timeoutMs);
    pc.addEventListener('icegatheringstatechange', onChange);
  });
}

/**
 * 100% Pure Client-Side Live P2P WebRTC Multiplayer Session (ZERO custom game server!):
 * - Signaling Path A (ATProto Sovereign PDS + Jetstream): Host advertises ephemeral `lobby` record + `#race=at://...`
 *   link; Guests write ephemeral `signal` SDP offer -> Host replies via Jetstream in ~150ms -> direct WebRTC DataChannel!
 * - Signaling Path B (Direct Invite Codes `BSCR1:`/`BSCA1:`): Zero Bluesky account required! Works over any chat/DM
 *   or between two local tabs.
 * - Star mesh supporting 2–8 simultaneous human drivers with 20 Hz unreliable binary telemetry (`ArrayBuffer`)
 *   + reliable control channel (RTT clock sync, locked grid countdown, finish sync).
 */
export class P2PRaceSession {
  private readonly auth: AtprotoAuthManager;
  private readonly endpoints: AtprotoEndpoints;
  private readonly iceServers: RTCIceServer[];
  private readonly callbacks: P2PSessionCallbacks;

  private role: P2PRole = 'idle';
  private localPeerId = makePeerId();
  private localSlot = 0;
  private localHandle = 'YOU';
  private localDid: string | undefined;
  private localAvatar: string | undefined;
  private localCarId = 'vectra-f94';
  private localReady = true;

  private config: P2PLobbyConfig = {
    roomId: '',
    trackId: 'riviera-sunway',
    laps: 3,
    aiCount: 10,
    difficulty: 'pro',
    raceCc: 200,
    maxPlayers: 8,
    noContact: false,
  };

  private lobbyUri: string | null = null;
  private lobbyRkey: string | null = null;
  private inviteUrl: string | null = null;
  private manualOfferCode: string | null = null;
  private manualAnswerCode: string | null = null;
  private signalingState = 'Ready to host or join a live P2P race';
  private iceWarning: string | null = null;

  private links = new Map<string, PeerLink>(); // keyed by peerId
  private pendingManualLink: PeerLink | null = null;
  private guestRemotePeers: P2PPeerSummary[] = [];
  private signalWs: WebSocket | null = null;
  private ownedSignalRkeys: string[] = [];
  private processedSignalUris = new Set<string>();
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private lastLobbyBroadcastMs = 0;
  private nextSlotCounter = 1;
  private telemetrySeq = 0;
  private lastBumpSentByTarget = new Map<number, number>();
  private lastBumpRecvBySender = new Map<number, number>();

  constructor(
    auth: AtprotoAuthManager,
    callbacks: P2PSessionCallbacks,
    opts?: { endpoints?: AtprotoEndpoints; iceServers?: RTCIceServer[] },
  ) {
    this.auth = auth;
    this.callbacks = callbacks;
    this.endpoints = opts?.endpoints ?? {};
    this.iceServers = opts?.iceServers ?? DEFAULT_ICE_SERVERS;
  }

  getRole(): P2PRole {
    return this.role;
  }

  getLocalSlot(): number {
    return this.localSlot;
  }

  isActive(): boolean {
    return this.role !== 'idle';
  }

  getSnapshot(): P2PSessionSnapshot {
    const peers = this.buildPeerList();
    const remoteConnected = peers.filter((p) => p.slot !== this.localSlot && p.connected);
    const myEntry = peers.find((p) => p.slot === this.localSlot);
    const avgRtt =
      this.role === 'guest' && myEntry && myEntry.rttMs > 0
        ? myEntry.rttMs
        : remoteConnected.length > 0
          ? Math.round(
              remoteConnected.reduce((acc, p) => acc + p.rttMs, 0) / remoteConnected.length,
            )
          : 0;
    return {
      role: this.role,
      roomId: this.config.roomId,
      config: { ...this.config },
      localSlot: this.localSlot,
      peers,
      lobbyUri: this.lobbyUri,
      inviteUrl: this.inviteUrl,
      manualOfferCode: this.manualOfferCode,
      manualAnswerCode: this.manualAnswerCode,
      signalingState: this.signalingState,
      iceWarning: this.iceWarning,
      connectedPeerCount: remoteConnected.length,
      averageRttMs: avgRtt,
    };
  }

  private emitState(): void {
    this.callbacks.onStateChange(this.getSnapshot());
  }

  private refreshIdentity(handleFallback: string, carId: string): void {
    const sess = this.auth.getSession();
    this.localHandle = sanitizeHandleText(sess?.handle ?? (handleFallback || 'YOU'));
    this.localDid = sess?.did;
    this.localAvatar = sanitizeBlueskyAvatarUrl(sess?.avatar);
    this.localCarId = getCanonicalCar(carId) ? carId : 'vectra-f94';
  }

  private buildPeerList(): P2PPeerSummary[] {
    if (this.role === 'guest' && this.guestRemotePeers.length > 0) {
      return this.guestRemotePeers.map((p) => ({ ...p }));
    }
    const list: P2PPeerSummary[] = [
      {
        peerId: this.localPeerId,
        slot: this.localSlot,
        handle: this.localHandle,
        did: this.localDid,
        avatar: this.localAvatar,
        carId: this.localCarId,
        ready: this.localReady,
        rttMs: 0,
        isHost: this.role === 'host',
        connected: true,
      },
    ];
    for (const link of this.links.values()) {
      list.push({
        peerId: link.peerId,
        slot: link.slot,
        handle: link.handle,
        did: link.did,
        avatar: link.avatar,
        carId: link.carId,
        ready: link.ready,
        rttMs: link.rttMs,
        isHost: link.isHost,
        connected: link.connected,
      });
    }
    list.sort((a, b) => a.slot - b.slot);
    return list;
  }

  // ==================== HOSTING ====================

  private initHostConfig(params: {
    trackId: string;
    laps: number;
    aiCount: number;
    difficulty: Difficulty;
    raceCc?: RaceCc;
    noContact?: boolean;
  }): void {
    this.role = 'host';
    this.localSlot = 0;
    this.localReady = true;
    this.nextSlotCounter = 1;
    this.config = {
      roomId: makeRoomId(),
      trackId: params.trackId,
      laps: params.laps,
      aiCount: params.aiCount,
      difficulty: params.difficulty,
      raceCc: sanitizeRaceCc(params.raceCc),
      maxPlayers: 8,
      noContact: Boolean(params.noContact),
    };
  }

  /**
   * Host a live P2P race using zero-server ATProto PDS + Jetstream signaling!
   * Creates an ephemeral `com.mike10010100.blueskycircuit.lobby` record on the Host's PDS
   * and opens a Jetstream WebSocket listening for guests' SDP join offers.
   */
  async hostAtprotoLobby(params: {
    trackId: string;
    laps: number;
    aiCount: number;
    difficulty: Difficulty;
    raceCc?: RaceCc;
    noContact?: boolean;
    carId: string;
    handleFallback: string;
  }): Promise<P2PSessionSnapshot> {
    await this.leave();
    this.refreshIdentity(params.handleFallback, params.carId);
    const session = this.auth.getSession();
    if (!session) {
      throw new Error(
        'Sign in with Bluesky to host a zero-server ATProto Live Link (or use Direct Invite Code below)',
      );
    }

    this.initHostConfig(params);
    this.signalingState = 'Publishing live lobby to your Bluesky PDS...';
    this.emitState();

    const nowIso = new Date().toISOString();
    const expiresIso = new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString();
    const created = await this.auth.createCustomRecord(ATPROTO_LOBBY_NSID, {
      roomId: this.config.roomId,
      hostHandle: session.handle,
      trackId: this.config.trackId,
      hostCarId: this.localCarId,
      laps: this.config.laps,
      aiCount: this.config.aiCount,
      difficulty: this.config.difficulty,
      raceCc: this.config.raceCc,
      noContact: this.config.noContact,
      maxPlayers: this.config.maxPlayers,
      createdAt: nowIso,
      expiresAt: expiresIso,
    });

    this.lobbyUri = created.uri;
    this.lobbyRkey = created.rkey;
    this.inviteUrl = buildAtUriRaceInviteUrl(created.uri);
    this.signalingState =
      'Live on ATProto Jetstream! Share invite link — guests connect automatically.';
    await this.openSignalingJetstream();
    this.startPingLoop();
    this.emitState();
    return this.getSnapshot();
  }

  /**
   * Host a live P2P race (or generate an additional guest slot) using a compact `BSCR1:...` Direct Invite Code.
   * Requires ZERO server and ZERO Bluesky login!
   */
  async createManualInviteCode(params: {
    trackId: string;
    laps: number;
    aiCount: number;
    difficulty: Difficulty;
    raceCc?: RaceCc;
    noContact?: boolean;
    carId: string;
    handleFallback: string;
  }): Promise<string> {
    if (this.role !== 'host') {
      await this.leave();
      this.refreshIdentity(params.handleFallback, params.carId);
      this.initHostConfig(params);
      this.startPingLoop();
    }

    // Close any unaccepted prior manual invite offer
    if (this.pendingManualLink && !this.pendingManualLink.connected) {
      try {
        this.pendingManualLink.pc.close();
      } catch {
        // ignore
      }
      this.pendingManualLink = null;
    }

    this.signalingState = 'Gathering WebRTC ICE candidates for direct invite code...';
    this.emitState();

    const slot = this.nextSlotCounter++;
    const peerId = makePeerId();
    const pc = this.createPeerConnection(peerId);
    const controlDc = pc.createDataChannel('control', { ordered: true });
    const telemetryDc = pc.createDataChannel('telemetry', { ordered: false, maxRetransmits: 0 });

    const link: PeerLink = {
      peerId,
      slot,
      handle: `GUEST ${slot}`,
      carId: 'corsa-stratos',
      ready: false,
      isHost: false,
      pc,
      controlDc,
      telemetryDc,
      connected: false,
      rttMs: 0,
    };
    this.wireDataChannels(link, controlDc, telemetryDc);
    this.pendingManualLink = link;

    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    await waitForIceGathering(pc);

    const sdp = pc.localDescription?.sdp ?? offer.sdp ?? '';
    const code = await encodeManualSignalCode({
      v: 1,
      kind: 'offer',
      roomId: this.config.roomId,
      handle: this.localHandle,
      did: this.localDid,
      avatar: this.localAvatar,
      carId: this.localCarId,
      trackId: this.config.trackId,
      laps: this.config.laps,
      aiCount: this.config.aiCount,
      difficulty: this.config.difficulty,
      raceCc: this.config.raceCc,
      noContact: this.config.noContact,
      sdp,
    });

    this.manualOfferCode = code;
    if (!this.lobbyUri) {
      this.inviteUrl = buildCodeRaceInviteUrl(code);
    }
    this.signalingState =
      'Direct Offer ready! Send code to friend, then paste their BSCA1:... Answer.';
    this.emitState();
    return code;
  }

  /**
   * Host accepts a Guest's `BSCA1:...` Answer code to complete the direct WebRTC P2P link.
   */
  async acceptManualAnswerCode(rawAnswerCode: string): Promise<void> {
    if (this.role !== 'host' || !this.pendingManualLink) {
      throw new Error('Create a Direct Invite Code first before pasting a guest answer');
    }
    const env = await decodeManualSignalCode(rawAnswerCode);
    if (env.kind !== 'answer') {
      throw new Error('Expected a guest Answer code starting with BSCA1:');
    }
    if (env.roomId !== this.config.roomId) {
      throw new Error(`Answer room mismatch (expected ${this.config.roomId}, got ${env.roomId})`);
    }
    const link = this.pendingManualLink;
    link.handle = sanitizeHandleText(env.handle).slice(0, 48);
    link.did = env.did;
    link.avatar = sanitizeBlueskyAvatarUrl(env.avatar);
    link.carId = getCanonicalCar(env.carId) ? env.carId : 'corsa-stratos';
    this.links.set(link.peerId, link);
    this.pendingManualLink = null;
    this.manualOfferCode = null;
    this.signalingState = `Connecting direct WebRTC channel to ${env.handle}...`;
    this.emitState();

    await link.pc.setRemoteDescription({ type: 'answer', sdp: env.sdp });
  }

  // ==================== JOINING ====================

  /**
   * Join a Host's live ATProto lobby (`at://hostDid/com.mike10010100.blueskycircuit.lobby/rkey`)
   * using 100% zero-server PDS + Jetstream SDP signaling!
   */
  async joinAtprotoLobby(
    lobbyUri: string,
    params: { carId: string; handleFallback: string },
  ): Promise<P2PSessionSnapshot> {
    await this.leave();
    this.refreshIdentity(params.handleFallback, params.carId);
    const session = this.auth.getSession();
    if (!session) {
      throw new Error('Sign in with Bluesky to join an ATProto at:// live race link');
    }

    this.role = 'guest';
    this.localSlot = 1;
    this.localReady = true;
    this.lobbyUri = lobbyUri;
    this.signalingState = 'Fetching live lobby metadata from Host PDS...';
    this.emitState();

    const fetched = await fetchAtUriRecord(lobbyUri, this.endpoints);
    if (fetched.collection !== ATPROTO_LOBBY_NSID) {
      throw new Error(`Expected ${ATPROTO_LOBBY_NSID} URI, got ${fetched.collection}`);
    }
    const val = fetched.value;
    if (typeof val.expiresAt === 'string') {
      const expMs = Date.parse(val.expiresAt);
      if (Number.isFinite(expMs) && expMs < Date.now()) {
        throw new Error('This live P2P race lobby has expired');
      }
    }
    const hostDid = fetched.did;
    const hostHandle = sanitizeHandleText(
      typeof val.hostHandle === 'string' ? val.hostHandle : hostDid,
    );
    const rawTrackId = typeof val.trackId === 'string' ? val.trackId : 'riviera-sunway';
    this.config = {
      roomId: typeof val.roomId === 'string' ? val.roomId.slice(0, 32) : 'LIVE',
      trackId: getCanonicalTrack(rawTrackId) ? rawTrackId : 'riviera-sunway',
      laps:
        typeof val.laps === 'number' && val.laps >= 1 && val.laps <= 20 ? Math.round(val.laps) : 3,
      aiCount:
        typeof val.aiCount === 'number' && val.aiCount >= 0 && val.aiCount <= 22
          ? Math.round(val.aiCount)
          : 10,
      difficulty: val.difficulty === 'novice' || val.difficulty === 'ace' ? val.difficulty : 'pro',
      raceCc: sanitizeRaceCc(val.raceCc),
      maxPlayers:
        typeof val.maxPlayers === 'number'
          ? Math.max(2, Math.min(8, Math.round(val.maxPlayers)))
          : 8,
      noContact: Boolean(val.noContact),
    };

    // Prepare WebRTC PeerConnection + channels BEFORE publishing offer
    const hostPeerId = `host-${hostDid}`;
    const pc = this.createPeerConnection(hostPeerId);
    const controlDc = pc.createDataChannel('control', { ordered: true });
    const telemetryDc = pc.createDataChannel('telemetry', { ordered: false, maxRetransmits: 0 });
    const hostLink: PeerLink = {
      peerId: hostPeerId,
      slot: 0,
      did: hostDid,
      handle: hostHandle,
      carId: typeof val.hostCarId === 'string' ? val.hostCarId : 'vectra-f94',
      ready: true,
      isHost: true,
      pc,
      controlDc,
      telemetryDc,
      connected: false,
      rttMs: 0,
    };
    this.wireDataChannels(hostLink, controlDc, telemetryDc);
    this.links.set(hostPeerId, hostLink);

    // Open and await Jetstream listener BEFORE publishing offer so we never miss a fast Host answer!
    await this.openSignalingJetstream();

    this.signalingState = `Gathering ICE candidates to connect to @${hostHandle}...`;
    this.emitState();
    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    await waitForIceGathering(pc);

    const sdp = pc.localDescription?.sdp ?? offer.sdp ?? '';
    this.signalingState = `Sending WebRTC offer via your Bluesky PDS -> @${hostHandle}...`;
    this.emitState();

    const sig = await this.auth.createCustomRecord(ATPROTO_SIGNAL_NSID, {
      lobbyUri,
      targetDid: hostDid,
      kind: 'join_offer',
      senderHandle: session.handle,
      carId: this.localCarId,
      sdp,
      createdAt: new Date().toISOString(),
    });
    this.trackOrDeleteSignalRkey(hostLink, sig.rkey);

    this.signalingState = `Waiting for @${hostHandle} WebRTC answer over Jetstream...`;
    this.emitState();
    return this.getSnapshot();
  }

  /**
   * Join a Host's Direct Invite Code (`BSCR1:...`) — works with ZERO server and ZERO login!
   * Returns a compact `BSCA1:...` Answer code for the Guest to send back to the Host.
   */
  async joinManualOfferCode(
    rawOfferCode: string,
    params: { carId: string; handleFallback: string },
  ): Promise<string> {
    await this.leave();
    this.refreshIdentity(params.handleFallback, params.carId);

    const env: ManualSignalEnvelope = await decodeManualSignalCode(rawOfferCode);
    if (env.kind !== 'offer') {
      throw new Error('Expected a host Offer code starting with BSCR1:');
    }

    this.role = 'guest';
    this.localSlot = 1;
    this.localReady = true;
    this.config = {
      roomId: env.roomId,
      trackId: env.trackId ?? 'riviera-sunway',
      laps: env.laps ?? 3,
      aiCount: env.aiCount ?? 10,
      difficulty: env.difficulty ?? 'pro',
      raceCc: sanitizeRaceCc(env.raceCc),
      maxPlayers: 8,
      noContact: Boolean(env.noContact),
    };

    const hostPeerId = `host-${env.roomId}`;
    const pc = this.createPeerConnection(hostPeerId);
    const hostLink: PeerLink = {
      peerId: hostPeerId,
      slot: 0,
      did: env.did,
      avatar: env.avatar,
      handle: env.handle,
      carId: env.carId,
      ready: true,
      isHost: true,
      pc,
      controlDc: null,
      telemetryDc: null,
      connected: false,
      rttMs: 0,
    };
    pc.addEventListener('datachannel', (ev) => {
      const ch = ev.channel;
      if (ch.label === 'control') {
        hostLink.controlDc = ch;
        this.bindControlChannel(hostLink, ch);
      } else if (ch.label === 'telemetry') {
        hostLink.telemetryDc = ch;
        this.bindTelemetryChannel(hostLink, ch);
      }
    });
    this.links.set(hostPeerId, hostLink);

    this.signalingState = `Building WebRTC Answer for ${env.handle}...`;
    this.emitState();

    await pc.setRemoteDescription({ type: 'offer', sdp: env.sdp });
    const answer = await pc.createAnswer();
    await pc.setLocalDescription(answer);
    await waitForIceGathering(pc);

    const answerCode = await encodeManualSignalCode({
      v: 1,
      kind: 'answer',
      roomId: env.roomId,
      handle: this.localHandle,
      did: this.localDid,
      avatar: this.localAvatar,
      carId: this.localCarId,
      sdp: pc.localDescription?.sdp ?? answer.sdp ?? '',
    });

    this.manualAnswerCode = answerCode;
    this.signalingState = `Send this BSCA1:... Answer code back to ${env.handle} to connect!`;
    this.emitState();
    return answerCode;
  }

  // ==================== LOBBY CONTROLS & LIVE RACE SYNC ====================

  updateLobbyConfig(
    patch: Partial<
      Pick<P2PLobbyConfig, 'trackId' | 'laps' | 'aiCount' | 'difficulty' | 'raceCc' | 'noContact'>
    >,
  ): void {
    if (this.role !== 'host') return;
    this.config = {
      ...this.config,
      ...patch,
      raceCc: patch.raceCc !== undefined ? sanitizeRaceCc(patch.raceCc) : this.config.raceCc,
    };
    this.broadcastLobbyState();
    this.emitState();
  }

  updateLocalCar(carId: string): void {
    this.localCarId = carId;
    if (this.role === 'host') {
      this.broadcastLobbyState();
    } else if (this.role === 'guest') {
      this.sendControlToHost({
        type: 'peer_update',
        carId: this.localCarId,
        ready: this.localReady,
        handle: this.localHandle,
      });
    }
    this.emitState();
  }

  toggleLocalReady(): void {
    this.localReady = !this.localReady;
    if (this.role === 'host') {
      this.broadcastLobbyState();
    } else if (this.role === 'guest') {
      this.sendControlToHost({
        type: 'peer_update',
        carId: this.localCarId,
        ready: this.localReady,
        handle: this.localHandle,
      });
    }
    this.emitState();
  }

  /**
   * Host launches the synchronized live P2P race for all connected drivers!
   */
  startLiveRace(): P2PRaceStartPayload {
    if (this.role !== 'host') {
      throw new Error('Only the room host can start the live race');
    }
    const connectedPeers = this.buildPeerList().filter((p) => p.connected);
    const rngSeed = Math.floor(Math.random() * 0x7fffffff) + 1;
    const basePayload: P2PRaceStartPayload = {
      roomId: this.config.roomId,
      trackId: this.config.trackId,
      laps: this.config.laps,
      aiCount: this.config.aiCount,
      difficulty: this.config.difficulty,
      raceCc: this.config.raceCc,
      noContact: this.config.noContact,
      rngSeed,
      countdownDelayMs: 600,
      peers: connectedPeers.map((p) => ({
        peerId: p.peerId,
        slot: p.slot,
        handle: p.handle,
        did: p.did,
        avatar: p.avatar,
        carId: p.carId,
        isHost: p.isHost,
      })),
    };

    // Compensate each peer's start delay by half their measured RTT so countdowns stay locked!
    for (const link of this.links.values()) {
      if (!link.connected) continue;
      const halfRtt = Math.min(250, Math.round(link.rttMs * 0.5));
      this.sendControl(link, {
        type: 'start_race',
        payload: {
          ...basePayload,
          countdownDelayMs: Math.max(100, basePayload.countdownDelayMs - halfRtt),
        },
      });
    }

    this.callbacks.onRaceStart(basePayload, this.localSlot);
    return basePayload;
  }

  broadcastReturnLobby(): void {
    if (this.role !== 'host') return;
    for (const link of this.links.values()) {
      this.sendControl(link, { type: 'return_lobby' });
    }
    this.callbacks.onReturnLobby();
  }

  /**
   * Send local car's 48-byte binary telemetry frame over the unreliable WebRTC DataChannel (20 Hz).
   */
  sendLocalTelemetry(packet: Omit<TelemetryPacket, 'slot' | 'seq'>): void {
    if (this.role === 'idle') return;
    this.telemetrySeq = (this.telemetrySeq + 1) & 0xffff;
    const buf = encodeTelemetryPacket({
      ...packet,
      slot: this.localSlot,
      seq: this.telemetrySeq,
    });
    for (const link of this.links.values()) {
      if (link.telemetryDc && link.telemetryDc.readyState === 'open') {
        try {
          link.telemetryDc.send(buf);
        } catch {
          // Drop frame cleanly if SCTP send buffer saturated
        }
      }
    }
  }

  sendFinishReport(finishTimeMs: number, bestLapMs: number | null): void {
    const msg: P2PControlMessage = {
      type: 'finish_report',
      slot: this.localSlot,
      finishTimeMs,
      bestLapMs,
    };
    for (const link of this.links.values()) {
      this.sendControl(link, msg);
    }
  }

  /**
   * Relay a physical contact impulse to a remote peer over WebRTC DataChannel (throttled per target).
   */
  sendBumpImpulse(evt: {
    targetSlot: number;
    dVa: number;
    dVr: number;
    dYaw: number;
    hitMag: number;
  }): void {
    if (this.role === 'idle' || this.config.noContact) return;
    if (evt.targetSlot === this.localSlot) return;
    const now = performance.now();
    const prev = this.lastBumpSentByTarget.get(evt.targetSlot) ?? 0;
    if (now - prev < 65) return;
    this.lastBumpSentByTarget.set(evt.targetSlot, now);

    const msg: P2PControlMessage = {
      type: 'bump',
      fromSlot: this.localSlot,
      targetSlot: evt.targetSlot,
      dVa: Math.round(Math.max(-16, Math.min(16, evt.dVa)) * 100) / 100,
      dVr: Math.round(Math.max(-12, Math.min(12, evt.dVr)) * 100) / 100,
      dYaw: Math.round(Math.max(-4.5, Math.min(4.5, evt.dYaw)) * 100) / 100,
      hitMag: Math.round(Math.max(0.15, Math.min(0.95, evt.hitMag)) * 100) / 100,
    };
    if (this.role === 'host') {
      for (const link of this.links.values()) {
        if (link.slot === evt.targetSlot) {
          this.sendControl(link, msg);
          break;
        }
      }
    } else {
      this.sendControlToHost(msg);
    }
  }

  async leave(): Promise<void> {
    if (this.pingTimer !== null) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    if (this.signalWs) {
      try {
        this.signalWs.close();
      } catch {
        // ignore
      }
      this.signalWs = null;
    }
    if (this.pendingManualLink) {
      try {
        this.pendingManualLink.pc.close();
      } catch {
        // ignore
      }
      this.pendingManualLink = null;
    }
    for (const link of this.links.values()) {
      if (link.pendingTimeout !== undefined) clearTimeout(link.pendingTimeout);
      try {
        link.controlDc?.close();
        link.telemetryDc?.close();
        link.pc.close();
      } catch {
        // ignore
      }
    }
    this.links.clear();
    this.guestRemotePeers = [];
    this.processedSignalUris.clear();

    // Clean up ephemeral PDS lobby & SDP signal records asynchronously
    const rkeysToDelete = [...this.ownedSignalRkeys];
    this.ownedSignalRkeys = [];
    const lobbyKey = this.lobbyRkey;
    this.lobbyRkey = null;

    this.role = 'idle';
    this.lobbyUri = null;
    this.inviteUrl = null;
    this.manualOfferCode = null;
    this.manualAnswerCode = null;
    this.iceWarning = null;
    this.signalingState = 'Ready to host or join a live P2P race';
    this.emitState();

    if (lobbyKey) {
      void this.auth.deleteCustomRecord(ATPROTO_LOBBY_NSID, lobbyKey);
    }
    for (const rk of rkeysToDelete) {
      void this.auth.deleteCustomRecord(ATPROTO_SIGNAL_NSID, rk);
    }
  }

  // ==================== WEBRTC & DATACHANNEL INTERNALS ====================

  private createPeerConnection(peerId: string): RTCPeerConnection {
    const pc = new RTCPeerConnection({ iceServers: this.iceServers });
    pc.addEventListener('iceconnectionstatechange', () => {
      const state = pc.iceConnectionState;
      const link = this.links.get(peerId);
      if (state === 'failed') {
        this.iceWarning =
          'WebRTC ICE connection failed (strict corporate/symmetric NAT may block direct P2P without a relay).';
        this.emitState();
      } else if (state === 'disconnected' || state === 'closed') {
        if (link && link.connected) {
          link.connected = false;
          const summary: P2PPeerSummary = {
            peerId: link.peerId,
            slot: link.slot,
            handle: link.handle,
            did: link.did,
            carId: link.carId,
            ready: false,
            rttMs: link.rttMs,
            isHost: link.isHost,
            connected: false,
          };
          this.links.delete(peerId);
          this.callbacks.onPeerDisconnected(summary);
          if (this.role === 'host') this.broadcastLobbyState();
          this.emitState();
        }
      }
    });
    return pc;
  }

  private wireDataChannels(
    link: PeerLink,
    controlDc: RTCDataChannel,
    telemetryDc: RTCDataChannel,
  ): void {
    this.bindControlChannel(link, controlDc);
    this.bindTelemetryChannel(link, telemetryDc);
  }

  private bindControlChannel(link: PeerLink, ch: RTCDataChannel): void {
    ch.addEventListener('open', () => {
      if (link.pendingTimeout !== undefined) {
        clearTimeout(link.pendingTimeout);
        link.pendingTimeout = undefined;
      }
      link.connected = true;
      this.iceWarning = null;
      this.signalingState =
        this.role === 'host'
          ? `Connected! ${this.getSnapshot().connectedPeerCount + 1} drivers in live room ${this.config.roomId}.`
          : `Connected live to @${link.handle}! Waiting for host to start race.`;

      // Delete temporary PDS SDP signal record as soon as WebRTC DataChannel opens!
      if (link.pendingSignalRkey) {
        const rk = link.pendingSignalRkey;
        link.pendingSignalRkey = undefined;
        this.ownedSignalRkeys = this.ownedSignalRkeys.filter((k) => k !== rk);
        void this.auth.deleteCustomRecord(ATPROTO_SIGNAL_NSID, rk);
      }

      if (this.role === 'guest') {
        this.sendControl(link, {
          type: 'hello',
          peerId: this.localPeerId,
          handle: this.localHandle,
          did: this.localDid,
          avatar: this.localAvatar,
          carId: this.localCarId,
        });
      } else {
        this.broadcastLobbyState();
      }
      this.emitState();
    });

    ch.addEventListener('message', (ev) => {
      if (typeof ev.data !== 'string') return;
      let raw: unknown;
      try {
        raw = JSON.parse(ev.data);
      } catch {
        return;
      }
      this.handleControlMessage(link, raw);
    });

    ch.addEventListener('close', () => {
      if (!link.connected) return;
      link.connected = false;
      const summary: P2PPeerSummary = {
        peerId: link.peerId,
        slot: link.slot,
        handle: link.handle,
        did: link.did,
        carId: link.carId,
        ready: false,
        rttMs: link.rttMs,
        isHost: link.isHost,
        connected: false,
      };
      this.links.delete(link.peerId);
      this.callbacks.onPeerDisconnected(summary);
      if (this.role === 'host') this.broadcastLobbyState();
      this.emitState();
    });
  }

  private bindTelemetryChannel(link: PeerLink, ch: RTCDataChannel): void {
    ch.binaryType = 'arraybuffer';
    ch.addEventListener('message', (ev) => {
      if (!(ev.data instanceof ArrayBuffer)) return;
      const decoded = decodeTelemetryPacket(ev.data);
      if (!decoded) return;

      // CRITICAL ANTI-CHEAT: Bind every incoming telemetry packet strictly to its authenticated sender slot!
      // Prevents any guest from spoofing the Host's or another rival's car slot.
      if (this.role === 'host' && decoded.slot !== link.slot) {
        return;
      }
      if (this.role === 'guest' && decoded.slot === this.localSlot) {
        return;
      }
      this.callbacks.onTelemetry(decoded);

      // Host relays verified guest telemetry to all OTHER guests in star topology
      if (this.role === 'host') {
        for (const other of this.links.values()) {
          if (other.peerId === link.peerId) continue;
          if (other.telemetryDc && other.telemetryDc.readyState === 'open') {
            try {
              other.telemetryDc.send(ev.data);
            } catch {
              // ignore transient backpressure
            }
          }
        }
      }
    });
  }

  private handleHelloMessage(link: PeerLink, msg: Record<string, unknown>): void {
    if (typeof msg.handle === 'string') {
      link.handle = sanitizeHandleText(msg.handle).slice(0, 48) || link.handle;
    }
    if (typeof msg.did === 'string' && msg.did.startsWith('did:')) {
      link.did = msg.did.slice(0, 128);
    }
    if (typeof msg.avatar === 'string') {
      link.avatar = sanitizeBlueskyAvatarUrl(msg.avatar) ?? link.avatar;
    }
    if (typeof msg.carId === 'string' && getCanonicalCar(msg.carId)) {
      link.carId = msg.carId;
    }
    link.ready = true;
    this.broadcastLobbyState(true);
    this.emitState();
  }

  private handlePeerUpdateMessage(link: PeerLink, msg: Record<string, unknown>): void {
    if (typeof msg.carId === 'string' && getCanonicalCar(msg.carId)) {
      link.carId = msg.carId;
    }
    link.ready = Boolean(msg.ready);
    if (typeof msg.handle === 'string') {
      link.handle = sanitizeHandleText(msg.handle).slice(0, 48) || link.handle;
    }
    this.broadcastLobbyState(true);
    this.emitState();
  }

  private handleLobbyStateMessage(link: PeerLink, msg: Record<string, unknown>): void {
    if (
      !link.isHost ||
      !msg.config ||
      typeof msg.config !== 'object' ||
      !Array.isArray(msg.peers)
    ) {
      return;
    }
    const cfg = msg.config as Record<string, unknown>;
    const safeTrackId =
      typeof cfg.trackId === 'string' && getCanonicalTrack(cfg.trackId)
        ? cfg.trackId
        : this.config.trackId;
    this.config = {
      ...this.config,
      trackId: safeTrackId,
      laps: Math.max(1, Math.min(20, Math.round(Number(cfg.laps) || 3))),
      aiCount: Math.max(0, Math.min(22, Math.round(Number(cfg.aiCount) || 0))),
      difficulty: cfg.difficulty === 'novice' || cfg.difficulty === 'ace' ? cfg.difficulty : 'pro',
      raceCc: sanitizeRaceCc(cfg.raceCc),
      noContact: Boolean(cfg.noContact),
    };
    if (typeof msg.yourSlot === 'number' && msg.yourSlot >= 0 && msg.yourSlot <= 7) {
      this.localSlot = Math.floor(msg.yourSlot);
    }
    const sanitizedPeers: P2PPeerSummary[] = [];
    for (const rawPeer of msg.peers.slice(0, 8)) {
      const peer = sanitizeLobbyPeerSummary(rawPeer);
      if (peer) sanitizedPeers.push(peer);
    }
    this.guestRemotePeers = sanitizedPeers;
    this.emitState();
  }

  private handlePingMessage(link: PeerLink, msg: Record<string, unknown>): void {
    if (typeof msg.t0 !== 'number' || !Number.isFinite(msg.t0)) return;
    this.sendControl(link, {
      type: 'pong',
      t0: msg.t0,
      peerNow: performance.now(),
    });
  }

  private handlePongMessage(link: PeerLink, msg: Record<string, unknown>): void {
    // Only accept pong matching our actual outstanding ping nonce (prevents pong flood amplification)
    if (typeof msg.t0 !== 'number' || link.lastPingSentT0 !== msg.t0) return;
    link.lastPingSentT0 = undefined;
    const rtt = Math.max(1, Math.min(5000, Math.round(performance.now() - msg.t0)));
    link.rttMs = link.rttMs > 0 ? Math.round(link.rttMs * 0.65 + rtt * 0.35) : rtt;
    if (this.role === 'host') {
      this.broadcastLobbyState(false);
    }
    this.emitState();
  }

  private handleStartRaceMessage(link: PeerLink, msg: Record<string, unknown>): void {
    if (!link.isHost || !msg.payload || typeof msg.payload !== 'object') return;
    const p = msg.payload as Record<string, unknown>;
    if (!Array.isArray(p.peers)) return;
    const sanitizedPayload: P2PRaceStartPayload = {
      roomId: (typeof p.roomId === 'string' && p.roomId ? p.roomId : this.config.roomId).slice(
        0,
        32,
      ),
      trackId:
        typeof p.trackId === 'string' && getCanonicalTrack(p.trackId)
          ? p.trackId
          : this.config.trackId,
      laps: Math.max(1, Math.min(20, Math.round(Number(p.laps) || 3))),
      aiCount: Math.max(0, Math.min(22, Math.round(Number(p.aiCount) || 0))),
      difficulty: p.difficulty === 'novice' || p.difficulty === 'ace' ? p.difficulty : 'pro',
      raceCc: sanitizeRaceCc(p.raceCc),
      noContact: Boolean(p.noContact),
      rngSeed:
        typeof p.rngSeed === 'number' && Number.isFinite(p.rngSeed) ? Math.floor(p.rngSeed) : 1,
      countdownDelayMs: Math.max(
        100,
        Math.min(5000, Math.round(Number(p.countdownDelayMs) || 600)),
      ),
      peers: p.peers.slice(0, 8).map(sanitizeStartRacePeer),
    };
    this.callbacks.onRaceStart(sanitizedPayload, this.localSlot);
  }

  private handleFinishReportMessage(link: PeerLink, msg: Record<string, unknown>): void {
    // CRITICAL ANTI-CHEAT: Ignore self-claimed slot on Host; bind strictly to authenticated `link.slot`
    // and reject physically impossible instant-win finish times!
    const authoritativeSlot = this.role === 'host' ? link.slot : msg.slot;
    if (typeof authoritativeSlot !== 'number' || authoritativeSlot < 0 || authoritativeSlot > 7)
      return;
    if (typeof msg.finishTimeMs !== 'number' || !Number.isFinite(msg.finishTimeMs)) return;
    const minLapMs = getMinTheoreticalLapMs(this.config.trackId, link.carId, this.config.raceCc);
    const minRaceMs = minLapMs * this.config.laps * 0.85;
    if (msg.finishTimeMs < minRaceMs || msg.finishTimeMs > 3_600_000) return;
    const bestLapMs =
      typeof msg.bestLapMs === 'number' &&
      Number.isFinite(msg.bestLapMs) &&
      msg.bestLapMs >= minLapMs * 0.85
        ? Math.round(msg.bestLapMs)
        : null;

    this.callbacks.onFinishReport(authoritativeSlot, Math.round(msg.finishTimeMs), bestLapMs);
    if (this.role === 'host') {
      const verifiedMsg: P2PControlMessage = {
        type: 'finish_report',
        slot: authoritativeSlot,
        finishTimeMs: Math.round(msg.finishTimeMs),
        bestLapMs,
      };
      for (const other of this.links.values()) {
        if (other.peerId !== link.peerId) this.sendControl(other, verifiedMsg);
      }
    }
  }

  private handleBumpMessage(link: PeerLink, msg: Record<string, unknown>): void {
    if (this.config.noContact) return;
    const rawFromSlot = this.role === 'host' ? link.slot : msg.fromSlot;
    if (typeof rawFromSlot !== 'number') return;
    const fromSlot = rawFromSlot;
    const targetSlot = Math.floor(Number(msg.targetSlot));
    if (
      !Number.isFinite(fromSlot) ||
      fromSlot < 0 ||
      fromSlot > 7 ||
      !Number.isFinite(targetSlot) ||
      targetSlot < 0 ||
      targetSlot > 7 ||
      fromSlot === targetSlot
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
    const prevRecv = this.lastBumpRecvBySender.get(fromSlot) ?? 0;
    if (now - prevRecv < 50) return;
    this.lastBumpRecvBySender.set(fromSlot, now);

    const cleanMsg: P2PControlMessage = {
      type: 'bump',
      fromSlot,
      targetSlot,
      dVa: Math.max(-16, Math.min(16, dVa)),
      dVr: Math.max(-12, Math.min(12, dVr)),
      dYaw: Math.max(-4.5, Math.min(4.5, dYaw)),
      hitMag: Math.max(0.15, Math.min(0.95, hitMag)),
    };

    if (targetSlot === this.localSlot) {
      this.callbacks.onBump?.({
        fromSlot: cleanMsg.fromSlot,
        dVa: cleanMsg.dVa,
        dVr: cleanMsg.dVr,
        dYaw: cleanMsg.dYaw,
        hitMag: cleanMsg.hitMag,
      });
    } else if (this.role === 'host') {
      for (const other of this.links.values()) {
        if (other.slot === targetSlot) {
          this.sendControl(other, cleanMsg);
          break;
        }
      }
    }
  }

  private handleControlMessage(link: PeerLink, raw: unknown): void {
    if (!raw || typeof raw !== 'object') return;
    const msg = raw as Record<string, unknown>;
    if (typeof msg.type !== 'string') return;

    switch (msg.type) {
      case 'hello':
        if (this.role === 'host') this.handleHelloMessage(link, msg);
        return;
      case 'peer_update':
        if (this.role === 'host') this.handlePeerUpdateMessage(link, msg);
        return;
      case 'lobby_state':
        if (this.role === 'guest') this.handleLobbyStateMessage(link, msg);
        return;
      case 'ping':
        this.handlePingMessage(link, msg);
        return;
      case 'pong':
        this.handlePongMessage(link, msg);
        return;
      case 'start_race':
        if (this.role === 'guest') this.handleStartRaceMessage(link, msg);
        return;
      case 'finish_report':
        this.handleFinishReportMessage(link, msg);
        return;
      case 'bump':
        this.handleBumpMessage(link, msg);
        return;
      case 'return_lobby':
        if (this.role === 'guest' && link.isHost) this.callbacks.onReturnLobby();
        return;
    }
  }

  private sendControl(link: PeerLink, msg: P2PControlMessage): void {
    if (!link.controlDc || link.controlDc.readyState !== 'open') return;
    try {
      link.controlDc.send(JSON.stringify(msg));
    } catch {
      // Ignore closed channel race
    }
  }

  private sendControlToHost(msg: P2PControlMessage): void {
    for (const link of this.links.values()) {
      if (link.isHost) this.sendControl(link, msg);
    }
  }

  private broadcastLobbyState(immediate = true): void {
    if (this.role !== 'host') return;
    const now = Date.now();
    if (!immediate && now - this.lastLobbyBroadcastMs < 1000) return;
    this.lastLobbyBroadcastMs = now;
    const peers = this.buildPeerList();
    for (const link of this.links.values()) {
      this.sendControl(link, {
        type: 'lobby_state',
        config: this.config,
        peers,
        yourSlot: link.slot,
      });
    }
  }

  private trackOrDeleteSignalRkey(link: PeerLink, rkey: string): void {
    if (link.connected) {
      // Fast low-latency WebRTC DataChannel already opened before createCustomRecord returned
      void this.auth.deleteCustomRecord(ATPROTO_SIGNAL_NSID, rkey);
      return;
    }
    this.ownedSignalRkeys.push(rkey);
    link.pendingSignalRkey = rkey;
  }

  private startPingLoop(): void {
    if (this.pingTimer !== null) clearInterval(this.pingTimer);
    this.pingTimer = setInterval(() => {
      const now = performance.now();
      for (const link of this.links.values()) {
        if (link.connected) {
          link.lastPingSentT0 = now;
          this.sendControl(link, { type: 'ping', t0: now, hostNow: now });
        }
      }
    }, 1500);
  }

  // ==================== ZERO-SERVER ATPROTO JETSTREAM SIGNALING ====================

  private openSignalingJetstream(): Promise<void> {
    if (typeof WebSocket === 'undefined') return Promise.resolve();
    if (this.signalWs) {
      try {
        this.signalWs.close();
      } catch {
        // ignore
      }
      this.signalWs = null;
    }
    const base = this.endpoints.jetstreamUrl || DEFAULT_JETSTREAM_URL;
    if (!base) return Promise.resolve();
    const sep = base.includes('?') ? '&' : '?';
    const wsUrl = `${base}${sep}wantedCollections=${encodeURIComponent(ATPROTO_SIGNAL_NSID)}`;

    const ws = new WebSocket(wsUrl);
    this.signalWs = ws;
    ws.addEventListener('message', (ev) => {
      void this.handleSignalingJetstreamFrame(String(ev.data));
    });
    return new Promise<void>((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(done, 2500);
      ws.addEventListener('open', done, { once: true });
      ws.addEventListener('error', done, { once: true });
      ws.addEventListener('close', done, { once: true });
    });
  }

  private parseSignalingJetstreamFrame(rawText: string): {
    did: string;
    kind: string;
    sdp: string;
    senderHandle: string;
    carId: string;
  } | null {
    let frame: {
      did?: string;
      kind?: string;
      commit?: {
        collection?: string;
        rkey?: string;
        operation?: string;
        record?: Record<string, unknown>;
      };
    };
    try {
      frame = JSON.parse(rawText);
    } catch {
      return null;
    }

    if (frame.kind !== 'commit' || !frame.did || !frame.commit) return null;
    const { collection, rkey, operation, record } = frame.commit;
    if (collection !== ATPROTO_SIGNAL_NSID || operation !== 'create' || !rkey || !record) {
      return null;
    }

    const signalUri = `at://${frame.did}/${collection}/${rkey}`;
    if (this.processedSignalUris.has(signalUri)) return null;

    const recLobbyUri = typeof record.lobbyUri === 'string' ? record.lobbyUri : '';
    const targetDid = typeof record.targetDid === 'string' ? record.targetDid : '';
    const kind = typeof record.kind === 'string' ? record.kind : '';
    const sdp = typeof record.sdp === 'string' ? record.sdp : '';
    if (!this.lobbyUri || recLobbyUri !== this.lobbyUri || !sdp.includes('v=0')) return null;
    if (!this.localDid || targetDid !== this.localDid) return null;

    this.processedSignalUris.add(signalUri);
    return {
      did: frame.did,
      kind,
      sdp,
      senderHandle: typeof record.senderHandle === 'string' ? record.senderHandle : frame.did,
      carId: typeof record.carId === 'string' ? record.carId : 'corsa-stratos',
    };
  }

  private schedulePendingLinkTimeout(link: PeerLink): void {
    // Automatically reclaim slot if peer fails to complete WebRTC ICE within 15s
    link.pendingTimeout = setTimeout(() => {
      if (!link.connected && this.links.get(link.peerId) === link) {
        this.links.delete(link.peerId);
        try {
          link.pc.close();
        } catch {
          // ignore
        }
        if (link.pendingSignalRkey) {
          void this.auth.deleteCustomRecord(ATPROTO_SIGNAL_NSID, link.pendingSignalRkey);
        }
        this.emitState();
      }
    }, 15_000);
  }

  private async handleIncomingJoinOffer(
    guestDid: string,
    senderHandle: string,
    carId: string,
    sdp: string,
  ): Promise<void> {
    if (this.links.size + 1 >= this.config.maxPlayers) return;
    const pendingCount = Array.from(this.links.values()).filter((l) => !l.connected).length;
    if (pendingCount >= 3) return; // Prevent Jetstream slot-exhaustion DoS!

    const peerId = `guest-${guestDid}`;
    if (this.links.has(peerId)) return;

    const slot = this.nextSlotCounter++;
    const pc = this.createPeerConnection(peerId);
    const link: PeerLink = {
      peerId,
      slot,
      did: guestDid,
      handle: sanitizeHandleText(senderHandle).slice(0, 48),
      carId: getCanonicalCar(carId) ? carId : 'corsa-stratos',
      ready: true,
      isHost: false,
      pc,
      controlDc: null,
      telemetryDc: null,
      connected: false,
      rttMs: 0,
    };
    this.schedulePendingLinkTimeout(link);

    pc.addEventListener('datachannel', (ev) => {
      const ch = ev.channel;
      if (ch.label === 'control') {
        link.controlDc = ch;
        this.bindControlChannel(link, ch);
      } else if (ch.label === 'telemetry') {
        link.telemetryDc = ch;
        this.bindTelemetryChannel(link, ch);
      }
    });
    this.links.set(peerId, link);
    this.signalingState = `Received ATProto join offer from @${link.handle} — establishing WebRTC...`;
    this.emitState();

    try {
      await pc.setRemoteDescription({ type: 'offer', sdp });
      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
      await waitForIceGathering(pc);

      const ansSdp = pc.localDescription?.sdp ?? answer.sdp ?? '';
      const ansRec = await this.auth.createCustomRecord(ATPROTO_SIGNAL_NSID, {
        lobbyUri: this.lobbyUri,
        targetDid: guestDid,
        kind: 'host_answer',
        senderHandle: this.localHandle,
        carId: this.localCarId,
        sdp: ansSdp,
        createdAt: new Date().toISOString(),
      });
      this.trackOrDeleteSignalRkey(link, ansRec.rkey);
    } catch (err) {
      console.warn('[BlueSkyCircuit P2P] Failed answering guest offer:', err);
      if (link.pendingTimeout !== undefined) clearTimeout(link.pendingTimeout);
      this.links.delete(peerId);
      try {
        pc.close();
      } catch {
        // ignore
      }
    }
  }

  private async handleIncomingHostAnswer(senderDid: string, sdp: string): Promise<void> {
    const hostLink = Array.from(this.links.values()).find((l) => l.isHost);
    if (!hostLink || hostLink.pc.signalingState !== 'have-local-offer') return;
    if (!hostLink.did || senderDid !== hostLink.did) return;
    this.signalingState = `Received @${hostLink.handle} WebRTC answer — completing P2P handshake...`;
    this.emitState();
    try {
      await hostLink.pc.setRemoteDescription({ type: 'answer', sdp });
    } catch (err) {
      console.warn('[BlueSkyCircuit P2P] Failed setting remote answer:', err);
    }
  }

  private async handleSignalingJetstreamFrame(rawText: string): Promise<void> {
    const parsed = this.parseSignalingJetstreamFrame(rawText);
    if (!parsed) return;

    // Host receives Guest's join_offer -> cap pending slots + add 15s zombie eviction timeout!
    if (this.role === 'host' && parsed.kind === 'join_offer') {
      await this.handleIncomingJoinOffer(parsed.did, parsed.senderHandle, parsed.carId, parsed.sdp);
      return;
    }

    // Guest receives Host's host_answer -> CRITICAL: authenticate `parsed.did === hostLink.did`
    // so third-party Jetstream observers CANNOT hijack the WebRTC handshake!
    if (this.role === 'guest' && parsed.kind === 'host_answer') {
      await this.handleIncomingHostAnswer(parsed.did, parsed.sdp);
    }
  }
}
