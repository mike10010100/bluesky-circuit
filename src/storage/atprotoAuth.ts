import {
  fetchAtRecordWithSlingshotFallback,
  fetchPublicProfile,
  listGlobalCollectionDids,
  SkyGameAtprotoClient,
  type AtprotoEndpoints,
  type AtprotoSessionInfo,
} from '@mike10010100/skygame-atproto/client';
import {
  buildBlueskyLinkPost,
  DEFAULT_PUBLIC_APPVIEW,
  isSafePdsUrl,
  parseAtUri,
  readJsonBounded,
  sanitizeHandleText,
  stripTrailingSlashes,
  type BlueskyRichTextFacet,
} from '@mike10010100/skygame-atproto/primitives';
import { ALLOWED_SIM_VERSIONS, getCanonicalCar, getCanonicalTrack } from '../sim/ghostVerifier';
import type { LapRecord, TrackDefinition } from '../sim/types';
import { ATPROTO_TRACK_NSID, encodeTrackCode, validateAndBuildCustomTrack } from './customTracks';
import { computeLapVerificationHash } from './ghostCodec';
import { ATPROTO_LAP_NSID } from './leaderboard';
import {
  ATPROTO_PROFILE_NSID,
  ATPROTO_PROFILE_RKEY,
  toAtprotoProfileRecord,
  type DriverProfile,
} from './racerProfile';

export {
  fetchAtUriRecord,
  fetchPublicProfile,
  fetchUserFollowDids,
  fetchUserFollowerDids,
  listGlobalCollectionDids,
  resolveDidToPds,
  resolveHandleToDid,
  resolveMiniDoc,
  type AtprotoEndpoints,
  type AtprotoSessionInfo,
  type MiniDocInfo,
} from '@mike10010100/skygame-atproto/client';
export {
  buildBlueskyIntentUrl,
  DEFAULT_JETSTREAM_URL,
  DEFAULT_PLC_DIRECTORY,
  DEFAULT_PUBLIC_APPVIEW,
  DEFAULT_RELAY_URL,
  DEFAULT_SLINGSHOT_URL,
  isSafePdsUrl,
  normalizeHandle,
  parseAtUri,
  sanitizeBlueskyAvatarUrl,
  sanitizeHandleText,
  type BlueskyRichTextFacet,
} from '@mike10010100/skygame-atproto/primitives';

export const ATPROTO_LOBBY_NSID = 'com.mike10010100.blueskycircuit.lobby';
export const ATPROTO_SIGNAL_NSID = 'com.mike10010100.blueskycircuit.signal';

const APP_PASS_SESSION_KEY = 'bsc_atproto_pds_session_v1';
const OAUTH_ACTIVE_KEY = 'bsc_atproto_oauth_active_v1';
const MIN_LAP_MS = 5_000;
const MAX_LAP_MS = 600_000;
const MAX_GHOST_CODE_LEN = 12_000;
const MAX_PDS_JSON_BYTES = 512 * 1024;

async function readBoundedJson<T>(res: Response, maxBytes = MAX_PDS_JSON_BYTES): Promise<T> {
  return readJsonBounded<T>(res, maxBytes, `PDS response exceeded ${maxBytes} byte safety cap`);
}

export interface ValidatedLapPayload {
  trackId: string;
  carId: string;
  lapMs: number;
  sectorMs: number[];
  simVersion: string;
  ghostCode?: string;
  inputProof?: string;
  proofHash?: string;
  anchor?: string;
  refereeStamp?: string;
  replayBlob?: Record<string, unknown>;
  verifiedHash?: string;
  handleHint?: string;
  createdAt: string;
}

function isSlug(s: string): boolean {
  return /^[A-Za-z0-9._-]{1,64}$/.test(s);
}

function validateLapSectorTimes(raw: unknown, lapMs: number): number[] | null {
  const sectorMs: number[] = [];
  if (Array.isArray(raw)) {
    if (raw.length > 10) return null;
    for (const item of raw) {
      if (typeof item !== 'number' || !Number.isFinite(item) || item < 500 || item > 300_000) {
        return null;
      }
      sectorMs.push(Math.round(item));
    }
  }
  if (sectorMs.length === 3) {
    if (!(sectorMs[0] < sectorMs[1] && sectorMs[1] < sectorMs[2] && sectorMs[2] < lapMs)) {
      return null;
    }
  }
  return sectorMs;
}

function validateBscPrefixedPayload(
  raw: unknown,
  prefix: string,
  maxLen: number,
  rejectNonString: boolean,
): { ok: true; value?: string } | { ok: false } {
  if (typeof raw === 'string' && raw.length > 0) {
    if (raw.length > maxLen || !raw.startsWith(prefix)) return { ok: false };
    const payload = raw.slice(prefix.length);
    if (!payload || !/^[A-Za-z0-9_-]+$/.test(payload)) return { ok: false };
    return { ok: true, value: raw };
  }
  if (rejectNonString && raw !== undefined && raw !== null && raw !== '') {
    return { ok: false };
  }
  return { ok: true };
}

function validateProofHashField(raw: unknown): { ok: true; value?: string } | { ok: false } {
  if (typeof raw === 'string' && raw.length > 0) {
    if (!/^sha256-[0-9a-f]{64}$/.test(raw)) return { ok: false };
    return { ok: true, value: raw };
  }
  if (raw !== undefined && raw !== null && raw !== '') {
    return { ok: false };
  }
  return { ok: true };
}

function validateAnchorAndStamp(
  rawAnchor: unknown,
  rawStamp: unknown,
): { anchor?: string; refereeStamp?: string } | null {
  let anchor: string | undefined;
  if (typeof rawAnchor === 'string' && rawAnchor.length > 0) {
    if (
      rawAnchor.length > 96 ||
      !/^(drand:\d+:[0-9a-f]{16}|referee:[0-9a-f]{16,48})$/.test(rawAnchor)
    ) {
      return null;
    }
    anchor = rawAnchor;
  }

  let refereeStamp: string | undefined;
  if (typeof rawStamp === 'string' && rawStamp.length > 0) {
    if (rawStamp.length > 2048 || !rawStamp.startsWith('BSCS1:')) return null;
    refereeStamp = rawStamp;
  }

  return { anchor, refereeStamp };
}

/**
 * Strict client-side schema & anti-cheat validator for `com.mike10010100.blueskycircuit.lap` records
 * coming from public PDSes or live Jetstream commits.
 */
export function validateAtprotoLapValue(raw: unknown): ValidatedLapPayload | null {
  if (!raw || typeof raw !== 'object') return null;
  const v = raw as Record<string, unknown>;

  const trackId = typeof v.trackId === 'string' ? v.trackId.trim() : '';
  const carId = typeof v.carId === 'string' ? v.carId.trim() : '';
  const simVersion = typeof v.simVersion === 'string' ? v.simVersion.trim() : '';
  const lapMs = typeof v.lapMs === 'number' && Number.isFinite(v.lapMs) ? Math.round(v.lapMs) : -1;

  if (!isSlug(trackId) || !isSlug(carId) || !simVersion || simVersion.length > 32) return null;
  if (!getCanonicalTrack(trackId) || !getCanonicalCar(carId)) return null;
  if (!ALLOWED_SIM_VERSIONS.has(simVersion)) return null;
  if (lapMs < MIN_LAP_MS || lapMs > MAX_LAP_MS) return null;

  const sectorMs = validateLapSectorTimes(v.sectorMs, lapMs);
  if (!sectorMs) return null;

  const ghostCheck = validateBscPrefixedPayload(v.ghostCode, 'BSC1:', MAX_GHOST_CODE_LEN, false);
  if (!ghostCheck.ok) return null;

  const proofCheck = validateBscPrefixedPayload(v.inputProof, 'BSC2:', 48_000, true);
  if (!proofCheck.ok) return null;

  const hashCheck = validateProofHashField(v.proofHash);
  if (!hashCheck.ok) return null;

  if (hashCheck.value && !proofCheck.value) return null;

  const attest = validateAnchorAndStamp(v.anchor, v.refereeStamp);
  if (!attest) return null;

  const replayBlob =
    v.replayBlob && typeof v.replayBlob === 'object'
      ? (v.replayBlob as Record<string, unknown>)
      : undefined;
  const verifiedHash =
    typeof v.verifiedHash === 'string' && v.verifiedHash.length <= 64 ? v.verifiedHash : undefined;
  const handleHint =
    typeof v.handle === 'string' && v.handle.trim().length > 0 && v.handle.length <= 64
      ? sanitizeHandleText(v.handle)
      : undefined;
  const createdAt =
    typeof v.createdAt === 'string' && v.createdAt.length > 0 && v.createdAt.length <= 64
      ? v.createdAt
      : new Date(0).toISOString();

  return {
    trackId,
    carId,
    lapMs,
    sectorMs,
    simVersion,
    ghostCode: ghostCheck.value,
    inputProof: proofCheck.value,
    proofHash: hashCheck.value,
    anchor: attest.anchor,
    refereeStamp: attest.refereeStamp,
    replayBlob,
    verifiedHash,
    handleHint,
    createdAt,
  };
}

/**
 * 100% client-side global player discovery via Bluesky's public Relay (`com.atproto.sync.listReposByCollection`, CORS: *).
 */
export async function listGlobalPlayerDids(params?: {
  relayUrl?: string;
  cursor?: string;
  limit?: number;
}): Promise<{ dids: string[]; cursor?: string }> {
  return listGlobalCollectionDids({
    collection: ATPROTO_LAP_NSID,
    relayUrl: params?.relayUrl,
    cursor: params?.cursor,
    limit: params?.limit,
  });
}

/**
 * Fetch & strictly validate custom stunt tracks (`com.mike10010100.blueskycircuit.track`)
 * published on a creator's sovereign Bluesky PDS.
 */
export async function listRepoCustomTracks(
  did: string,
  pdsUrl: string,
  handle: string,
  limit = 20,
  opts?: { allowLocalPds?: boolean },
): Promise<{ tracks: TrackDefinition[]; rateLimited: boolean }> {
  if (!isSafePdsUrl(pdsUrl, Boolean(opts?.allowLocalPds))) {
    return { tracks: [], rateLimited: false };
  }
  const base = stripTrailingSlashes(pdsUrl);
  const qs = new URLSearchParams({
    repo: did,
    collection: ATPROTO_TRACK_NSID,
    limit: String(Math.max(1, Math.min(50, limit))),
  });
  const res = await fetch(`${base}/xrpc/com.atproto.repo.listRecords?${qs.toString()}`, {
    signal: AbortSignal.timeout(4500),
  });
  if (res.status === 429) {
    return { tracks: [], rateLimited: true };
  }
  if (!res.ok) {
    return { tracks: [], rateLimited: false };
  }
  const body = await readBoundedJson<{
    records?: Array<{ uri?: string; cid?: string; value?: unknown }>;
  }>(res);

  const safeHandle = sanitizeHandleText(handle);
  const displayHandle = safeHandle.startsWith('did:') ? `${did.slice(0, 18)}…` : safeHandle;
  const out: TrackDefinition[] = [];

  for (const item of body.records ?? []) {
    if (!item.uri || !item.value || typeof item.value !== 'object') continue;
    const rawVal = item.value as Record<string, unknown>;
    const validated = validateAndBuildCustomTrack({
      ...rawVal,
      authorDid: did,
      authorHandle: displayHandle,
      atUri: item.uri,
    });
    if (validated.ok && validated.track) {
      out.push(validated.track);
    }
  }
  return { tracks: out, rateLimited: false };
}

/**
 * 100% client-side AT-URI custom track fetch: tries Slingshot fast edge cache first,
 * then resolves the author's DID document -> sovereign PDS `getRecord`, and validates geometry!
 */
export async function fetchAtUriCustomTrack(
  atUri: string,
  endpoints?: AtprotoEndpoints,
): Promise<TrackDefinition> {
  const { did, collection, rkey } = parseAtUri(atUri);
  if (collection !== ATPROTO_TRACK_NSID) {
    throw new Error(`Expected collection ${ATPROTO_TRACK_NSID}, got ${collection}`);
  }

  const { data, resolvedHandle } = await fetchAtRecordWithSlingshotFallback(
    did,
    collection,
    rkey,
    endpoints,
    true,
  );

  if (!data?.value || typeof data.value !== 'object') {
    throw new Error('Track record payload was empty or invalid');
  }
  const safeHandle = sanitizeHandleText(resolvedHandle);
  const displayHandle = safeHandle.startsWith('did:') ? `${did.slice(0, 18)}…` : safeHandle;
  const res = validateAndBuildCustomTrack({
    ...(data.value as Record<string, unknown>),
    authorDid: did,
    authorHandle: displayHandle,
    atUri: data.uri ?? atUri,
  });
  if (!res.ok || !res.track) {
    throw new Error(`Invalid ATProto track record: ${res.issues[0] ?? res.reason}`);
  }
  return res.track;
}

function buildLapRecordFromValidated(params: {
  id: string;
  uri?: string;
  cid?: string;
  did: string;
  handle: string;
  displayName?: string;
  avatar?: string;
  valid: ValidatedLapPayload;
}): LapRecord {
  const { valid } = params;
  return {
    id: params.id,
    $type: ATPROTO_LAP_NSID,
    uri: params.uri,
    cid: params.cid,
    did: params.did,
    handle: params.handle,
    displayName: params.displayName,
    avatar: params.avatar,
    trackId: valid.trackId,
    carId: valid.carId,
    lapMs: valid.lapMs,
    sectorMs: valid.sectorMs,
    simVersion: valid.simVersion,
    ghostCode: valid.ghostCode,
    inputProof: valid.inputProof,
    proofHash: valid.proofHash,
    anchor: valid.anchor,
    refereeStamp: valid.refereeStamp,
    replayBlob: valid.replayBlob,
    verifiedHash: valid.verifiedHash,
    createdAt: valid.createdAt,
  };
}

/**
 * Fetch & strictly validate a player's `com.mike10010100.blueskycircuit.lap` records straight from their sovereign PDS.
 */
export async function listRepoLapRecords(
  did: string,
  pdsUrl: string,
  handle: string,
  limit = 60,
  opts?: { allowLocalPds?: boolean },
): Promise<{ records: LapRecord[]; rateLimited: boolean }> {
  if (!isSafePdsUrl(pdsUrl, Boolean(opts?.allowLocalPds))) {
    return { records: [], rateLimited: false };
  }
  const base = stripTrailingSlashes(pdsUrl);
  const qs = new URLSearchParams({
    repo: did,
    collection: ATPROTO_LAP_NSID,
    limit: String(Math.max(1, Math.min(100, limit))),
  });
  const res = await fetch(`${base}/xrpc/com.atproto.repo.listRecords?${qs.toString()}`, {
    signal: AbortSignal.timeout(4500),
  });
  if (res.status === 429) {
    return { records: [], rateLimited: true };
  }
  if (!res.ok) {
    return { records: [], rateLimited: false };
  }
  const body = await readBoundedJson<{
    records?: Array<{ uri?: string; cid?: string; value?: unknown }>;
  }>(res);

  const safeResolvedHandle = sanitizeHandleText(handle);
  const out: LapRecord[] = [];
  for (const item of body.records ?? []) {
    if (!item.uri) continue;
    const valid = validateAtprotoLapValue(item.value);
    if (!valid) continue;
    const displayHandle =
      opts?.allowLocalPds && valid.handleHint && safeResolvedHandle.startsWith('did:')
        ? valid.handleHint
        : safeResolvedHandle.startsWith('did:')
          ? `${did.slice(0, 18)}…`
          : safeResolvedHandle;
    out.push(
      buildLapRecordFromValidated({
        id: item.uri,
        uri: item.uri,
        cid: item.cid,
        did,
        handle: displayHandle,
        valid,
      }),
    );
  }
  return { records: out, rateLimited: false };
}

/**
 * 100% client-side AT-URI lap fetch: tries Microcosm Slingshot edge cache first,
 * then falls back directly to resolving the author's DID document -> sovereign PDS `getRecord`.
 */
export async function fetchAtUriLapRecord(
  atUri: string,
  endpoints?: AtprotoEndpoints,
): Promise<LapRecord> {
  const { did, collection, rkey } = parseAtUri(atUri);
  if (collection !== ATPROTO_LAP_NSID) {
    throw new Error(`Expected collection ${ATPROTO_LAP_NSID}, got ${collection}`);
  }

  const { data, resolvedHandle } = await fetchAtRecordWithSlingshotFallback(
    did,
    collection,
    rkey,
    endpoints,
  );

  const valid = validateAtprotoLapValue(data.value);
  if (!valid) {
    throw new Error('PDS record failed com.mike10010100.blueskycircuit.lap schema validation');
  }

  const profile = await fetchPublicProfile(
    did,
    endpoints?.publicAppViewUrl ?? DEFAULT_PUBLIC_APPVIEW,
  );
  const finalHandle =
    profile?.handle ??
    (endpoints?.pdsOverrideUrl && valid.handleHint
      ? valid.handleHint
      : sanitizeHandleText(resolvedHandle));

  return buildLapRecordFromValidated({
    id: data.uri ?? atUri,
    uri: data.uri ?? atUri,
    cid: data.cid,
    did,
    handle: finalHandle,
    displayName: profile?.displayName,
    avatar: profile?.avatar,
    valid,
  });
}

export function buildBlueskyChallengePost(params: {
  trackName: string;
  carName: string;
  lapTimeStr: string;
  shareUrl: string;
}): { text: string; facets: BlueskyRichTextFacet[] } {
  return buildBlueskyLinkPost(
    `Just clocked ${params.lapTimeStr} on ${params.trackName} in the ${params.carName} on Blue Sky Circuit! Race my ghost:\n`,
    params.shareUrl,
  );
}

export function buildBlueskyRaceInvitePost(params: {
  trackName: string;
  laps: number;
  inviteUrl: string;
}): { text: string; facets: BlueskyRichTextFacet[] } {
  return buildBlueskyLinkPost(
    `Hosting a live P2P race on ${params.trackName} (${params.laps} laps) in Blue Sky Circuit! Click to join my grid:\n`,
    params.inviteUrl,
  );
}

/**
 * Blue Sky Circuit sovereign ATProto auth & record manager built on `@mike10010100/skygame-atproto/client`.
 */
export class AtprotoAuthManager extends SkyGameAtprotoClient {
  constructor(opts?: { publicAppViewUrl?: string }) {
    super({
      publicAppViewUrl: opts?.publicAppViewUrl,
      appPassSessionStorageKey: APP_PASS_SESSION_KEY,
      oauthActiveStorageKey: OAUTH_ACTIVE_KEY,
    });
  }

  async uploadReplayBlob(bytes: Uint8Array): Promise<Record<string, unknown> | undefined> {
    if (!this.sessionInfo) throw new Error('Not signed in');
    return this.uploadBlob(bytes, 'application/octet-stream');
  }

  /**
   * Publish a sovereign `com.mike10010100.blueskycircuit.lap` record directly to the signed-in user's PDS.
   */
  async publishLapRecord(params: {
    trackId: string;
    carId: string;
    lapMs: number;
    sectorMs: number[];
    simVersion: string;
    ghostCode?: string;
    inputProof?: string;
    proofHash?: string;
    anchor?: string;
    refereeStamp?: string;
    replayBytes?: Uint8Array;
  }): Promise<{ uri: string; cid: string; record: LapRecord }> {
    const info = this.sessionInfo;
    if (!info) throw new Error('Sign in with Bluesky to publish global lap records');

    const lapMsInt = Math.round(params.lapMs);
    const createdAt = new Date().toISOString();
    const verifiedHash = computeLapVerificationHash(
      params.trackId,
      params.carId,
      lapMsInt,
      params.simVersion,
      params.ghostCode ?? '',
    );

    let replayBlob: Record<string, unknown> | undefined;
    if (params.replayBytes && params.replayBytes.byteLength > 0) {
      replayBlob = await this.uploadReplayBlob(params.replayBytes).catch(() => undefined);
    }

    const pdsRecord: Record<string, unknown> = {
      $type: ATPROTO_LAP_NSID,
      trackId: params.trackId,
      carId: params.carId,
      lapMs: lapMsInt,
      sectorMs: params.sectorMs.map((n) => Math.round(n)),
      simVersion: params.simVersion,
      handle: info.handle,
      verifiedHash,
      createdAt,
    };
    if (params.ghostCode) pdsRecord.ghostCode = params.ghostCode;
    if (params.inputProof) pdsRecord.inputProof = params.inputProof;
    if (params.proofHash) pdsRecord.proofHash = params.proofHash;
    if (params.anchor) pdsRecord.anchor = params.anchor;
    if (params.refereeStamp) pdsRecord.refereeStamp = params.refereeStamp;
    if (replayBlob) pdsRecord.replayBlob = replayBlob;

    const out = await this.createCustomRecord(ATPROTO_LAP_NSID, pdsRecord);
    const record: LapRecord = {
      id: out.uri,
      $type: ATPROTO_LAP_NSID,
      uri: out.uri,
      cid: out.cid,
      did: info.did,
      handle: info.handle,
      displayName: info.displayName,
      avatar: info.avatar,
      trackId: params.trackId,
      carId: params.carId,
      lapMs: lapMsInt,
      sectorMs: params.sectorMs.map((n) => Math.round(n)),
      simVersion: params.simVersion,
      ghostCode: params.ghostCode,
      inputProof: params.inputProof,
      proofHash: params.proofHash,
      anchor: params.anchor,
      refereeStamp: params.refereeStamp,
      replayBlob,
      verifiedHash,
      replayVerified: Boolean(params.inputProof && params.proofHash),
      liveAttested: Boolean(params.refereeStamp && params.inputProof),
      kinematicVerified: true,
      createdAt,
    };
    return { uri: out.uri, cid: out.cid, record };
  }

  private async buildDynamicEmbedCard(params: {
    uri: string;
    title: string;
    description: string;
    cardImageBytes?: Uint8Array;
  }): Promise<Record<string, unknown>> {
    if (
      params.cardImageBytes &&
      params.cardImageBytes.byteLength > 0 &&
      params.cardImageBytes.byteLength < 950_000
    ) {
      try {
        const thumb = await this.uploadImageBlob(params.cardImageBytes, 'image/jpeg');
        if (thumb) {
          return {
            $type: 'app.bsky.embed.external',
            external: {
              uri: params.uri,
              title: params.title,
              description: params.description,
              thumb,
            },
          };
        }
      } catch {
        // Fall through to default OG banner embed card
      }
    }
    return this.buildExternalEmbedCard({
      uri: params.uri,
      title: params.title,
      description: params.description,
    });
  }

  async postChallengeToBluesky(params: {
    trackName: string;
    carName: string;
    lapTimeStr: string;
    shareUrl: string;
    cardImageBytes?: Uint8Array;
  }): Promise<{ uri: string; cid: string; bskyUrl: string }> {
    const info: AtprotoSessionInfo | null = this.sessionInfo;
    if (!info) throw new Error('Sign in with Bluesky first to post directly');

    const { text, facets } = buildBlueskyChallengePost(params);
    const embed = await this.buildDynamicEmbedCard({
      uri: params.shareUrl,
      title: `BLUE SKY CIRCUIT · Beat ${params.lapTimeStr} on ${params.trackName}!`,
      description: `Race @${info.handle}'s 20 Hz ghost in the ${params.carName} — instant browser-based 90s arcade racing on ATProto.`,
      cardImageBytes: params.cardImageBytes,
    });
    return this.createBlueskyFeedPost({
      info,
      text,
      facets,
      embed,
      errorLabel: 'posting challenge to Bluesky',
    });
  }

  async postRaceInviteToBluesky(params: {
    trackName: string;
    laps: number;
    inviteUrl: string;
    cardImageBytes?: Uint8Array;
  }): Promise<{ uri: string; cid: string; bskyUrl: string }> {
    const info = this.sessionInfo;
    if (!info) throw new Error('Sign in with Bluesky first to post a live race invite');

    const { text, facets } = buildBlueskyRaceInvitePost(params);
    const embed = await this.buildDynamicEmbedCard({
      uri: params.inviteUrl,
      title: `LIVE P2P RACE · ${params.trackName} (${params.laps} Laps)`,
      description: `Click to join @${info.handle}'s live browser-to-browser WebRTC grid on Blue Sky Circuit — zero install, zero server!`,
      cardImageBytes: params.cardImageBytes,
    });
    return this.createBlueskyFeedPost({
      info,
      text,
      facets,
      embed,
      errorLabel: 'posting live race invite',
    });
  }

  async postSeriesPodiumToBluesky(params: {
    roomId: string;
    raceCount: number;
    trackName: string;
    standings: ReadonlyArray<{ handle: string; points: number; wins: number }>;
    shareUrl: string;
    cardImageBytes?: Uint8Array;
  }): Promise<{ uri: string; cid: string; bskyUrl: string }> {
    const info = this.sessionInfo;
    if (!info) throw new Error('Sign in with Bluesky first to post series results');

    const podiumLines = params.standings
      .slice(0, 3)
      .map((s, idx) => `${idx + 1}. ${s.handle} (${s.points} pts, ${s.wins}W)`)
      .join(' · ');
    const { text, facets } = buildBlueskyLinkPost(
      `🏁 Room ${params.roomId} P2P Series (${params.raceCount} races) finished on ${params.trackName}!\n${podiumLines}\nRace us live:\n`,
      params.shareUrl,
    );
    const embed = await this.buildDynamicEmbedCard({
      uri: params.shareUrl,
      title: `P2P SERIES PODIUM · Room ${params.roomId} (${params.raceCount} Races)`,
      description: `${podiumLines} — Zero-server WebRTC arcade racing on Blue Sky Circuit!`,
      cardImageBytes: params.cardImageBytes,
    });
    return this.createBlueskyFeedPost({
      info,
      text,
      facets,
      embed,
      errorLabel: 'posting P2P series podium to Bluesky',
    });
  }

  async publishCustomTrack(
    track: TrackDefinition,
  ): Promise<{ uri: string; cid: string; track: TrackDefinition }> {
    const info = this.sessionInfo;
    if (!info) throw new Error('Sign in with Bluesky to publish custom tracks to your PDS');

    const check = validateAndBuildCustomTrack({
      ...track,
      authorDid: info.did,
      authorHandle: info.handle,
    });
    if (!check.ok || !check.track) {
      throw new Error(`Track failed validation: ${check.issues[0] ?? check.reason}`);
    }
    const clean = check.track;
    const shareCode = await encodeTrackCode(clean);
    const createdAt = new Date().toISOString();

    const pdsRecord: Record<string, unknown> = {
      $type: ATPROTO_TRACK_NSID,
      version: 1,
      trackId: clean.id,
      name: clean.name,
      location: clean.location,
      tagline: clean.tagline,
      theme: clean.theme,
      surface: clean.surface,
      ...(clean.surfaceZones?.length ? { surfaceZones: clean.surfaceZones } : {}),
      laps: clean.laps,
      defaultWidth: clean.defaultWidth,
      wallOffset: clean.wallOffset,
      seed: clean.seed,
      controlPoints: clean.controlPoints,
      ...(clean.stuntFeatures ? { stuntFeatures: clean.stuntFeatures } : {}),
      shareCode,
      createdAt,
    };

    const out = await this.createCustomRecord(ATPROTO_TRACK_NSID, pdsRecord);
    const published: TrackDefinition = {
      ...clean,
      authorDid: info.did,
      authorHandle: info.handle,
      atUri: out.uri,
      shareCode,
      createdAt,
    };
    return { uri: out.uri, cid: out.cid, track: published };
  }

  async postCustomTrackToBluesky(params: {
    trackName: string;
    tagline: string;
    shareUrl: string;
    cardImageBytes?: Uint8Array;
  }): Promise<{ uri: string; cid: string; bskyUrl: string }> {
    const info = this.sessionInfo;
    if (!info) throw new Error('Sign in with Bluesky first to share your track');

    const linkLabel = 'Play it in your browser';
    const prefix = `🛠️ Just forged "${params.trackName}" in Blue Sky Circuit!\n\n${params.tagline}\n\n🏁 `;
    const suffix = ' — try to beat my lap time on the PDS leaderboard! #BlueSkyCircuit #ATProto';
    const text = `${prefix}${linkLabel}${suffix}`;
    const enc = new TextEncoder();
    const byteStart = enc.encode(prefix).byteLength;
    const byteEnd = byteStart + enc.encode(linkLabel).byteLength;
    const facets: BlueskyRichTextFacet[] = [
      {
        index: { byteStart, byteEnd },
        features: [{ $type: 'app.bsky.richtext.facet#link', uri: params.shareUrl }],
      },
    ];
    const embed = await this.buildDynamicEmbedCard({
      uri: params.shareUrl,
      title: `TRACK FORGE · ${params.trackName} by @${info.handle}`,
      description: `${params.tagline} — Click to race this custom stunt track right in your browser on Blue Sky Circuit!`,
      cardImageBytes: params.cardImageBytes,
    });

    return this.createBlueskyFeedPost({
      info,
      text,
      facets,
      embed,
      errorLabel: 'posting custom track to Bluesky',
    });
  }

  /**
   * Persist the signed-in driver's sovereign `com.mike10010100.blueskycircuit.profile` (rkey: `self`)
   * with custom car liveries, racing number, and team motto directly to their PDS.
   */
  async saveDriverProfile(profile: DriverProfile): Promise<{ uri: string; cid: string }> {
    if (!this.sessionInfo) {
      throw new Error('Sign in with Bluesky first to sync your racer profile to PDS');
    }
    const record = toAtprotoProfileRecord(profile);
    const out = await this.putCustomRecord(ATPROTO_PROFILE_NSID, ATPROTO_PROFILE_RKEY, record);
    return { uri: out.uri, cid: out.cid };
  }
}
