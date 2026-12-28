import type { BrowserOAuthClient, OAuthSession } from '@atproto/oauth-client-browser';
import { readJsonBounded, stripTrailingSlashes } from '../sim/codecUtils';
import { ALLOWED_SIM_VERSIONS, getCanonicalCar, getCanonicalTrack } from '../sim/ghostVerifier';
import type { LapRecord, TrackDefinition } from '../sim/types';
import { ATPROTO_TRACK_NSID, encodeTrackCode, validateAndBuildCustomTrack } from './customTracks';
import { computeLapVerificationHash } from './ghostCodec';
import { ATPROTO_LAP_NSID } from './leaderboard';
import { isBenignBackgroundIdbError } from './telemetry';

export const DEFAULT_PUBLIC_APPVIEW = 'https://public.api.bsky.app';
export const DEFAULT_PLC_DIRECTORY = 'https://plc.directory';
export const DEFAULT_RELAY_URL = 'https://relay1.us-east.bsky.network';
export const DEFAULT_SLINGSHOT_URL = 'https://slingshot.microcosm.blue';
export const DEFAULT_JETSTREAM_URL = 'wss://jetstream2.us-east.bsky.network/subscribe';

export const ATPROTO_LOBBY_NSID = 'com.mike10010100.blueskycircuit.lobby';
export const ATPROTO_SIGNAL_NSID = 'com.mike10010100.blueskycircuit.signal';

const APP_PASS_SESSION_KEY = 'bsc_atproto_pds_session_v1';
const OAUTH_ACTIVE_KEY = 'bsc_atproto_oauth_active_v1';
const MIN_LAP_MS = 5_000;
const MAX_LAP_MS = 600_000;
const MAX_GHOST_CODE_LEN = 12_000;
const MAX_PDS_JSON_BYTES = 512 * 1024; // 512 KB streaming byte cap against hostile PDS JSON bombs

export function sanitizeHandleText(raw: string): string {
  return raw
    .replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, '')
    .trim()
    .slice(0, 64);
}

export function sanitizeBlueskyAvatarUrl(url?: string | null): string | undefined {
  if (!url || typeof url !== 'string') return undefined;
  try {
    const u = new URL(url);
    if (u.protocol === 'https:' && u.hostname === 'cdn.bsky.app') {
      return u.href;
    }
  } catch {
    // reject malformed URL
  }
  return undefined;
}

export function isSafePdsUrl(rawUrl: string, allowLocalOverride = false): boolean {
  try {
    const u = new URL(rawUrl);
    if (allowLocalOverride && (u.protocol === 'http:' || u.protocol === 'https:')) {
      return true;
    }
    if (u.protocol !== 'https:') return false;
    const h = u.hostname.toLowerCase();
    if (
      h === 'localhost' ||
      h === '::1' ||
      h === '[::1]' ||
      h.startsWith('127.') ||
      h.startsWith('10.') ||
      h.startsWith('192.168.') ||
      h.startsWith('169.254.') ||
      h.startsWith('0.') ||
      /^172\.(1[6-9]|2\d|3[01])\./.test(h) ||
      h.endsWith('.local') ||
      h.endsWith('.internal')
    ) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Stream JSON response with a strict byte ceiling so a hostile PDS cannot OOM the browser tab.
 */
async function readBoundedJson<T>(res: Response, maxBytes = MAX_PDS_JSON_BYTES): Promise<T> {
  return readJsonBounded<T>(res, maxBytes, `PDS response exceeded ${maxBytes} byte safety cap`);
}

async function fetchAtRecordWithSlingshotFallback(
  did: string,
  collection: string,
  rkey: string,
  endpoints?: AtprotoEndpoints,
  resolveHandleOnHit = false,
): Promise<{
  data: { uri?: string; cid?: string; value?: unknown };
  resolvedHandle: string;
}> {
  let data: { uri?: string; cid?: string; value?: unknown } | null = null;
  let resolvedHandle = did;

  const slingshot = endpoints?.pdsOverrideUrl
    ? ''
    : stripTrailingSlashes(endpoints?.slingshotUrl ?? DEFAULT_SLINGSHOT_URL);
  const query = `repo=${encodeURIComponent(did)}&collection=${encodeURIComponent(collection)}&rkey=${encodeURIComponent(rkey)}`;

  if (slingshot) {
    try {
      const sRes = await fetch(`${slingshot}/xrpc/com.atproto.repo.getRecord?${query}`, {
        signal: AbortSignal.timeout(4000),
      });
      if (sRes.ok) {
        data = await readBoundedJson<{ uri?: string; cid?: string; value?: unknown }>(sRes);
      }
    } catch {
      // fall through to direct sovereign PDS fetch
    }
  }

  if (!data) {
    const mini = await resolveMiniDoc(did, endpoints);
    resolvedHandle = mini.handle;
    const res = await fetch(`${mini.pdsUrl}/xrpc/com.atproto.repo.getRecord?${query}`, {
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) {
      throw new Error(`Failed to fetch AT-URI record from PDS (HTTP ${res.status})`);
    }
    data = await readBoundedJson<{ uri?: string; cid?: string; value?: unknown }>(res);
  } else if (resolveHandleOnHit) {
    try {
      const mini = await resolveMiniDoc(did, endpoints);
      resolvedHandle = mini.handle;
    } catch {
      // keep DID fallback
    }
  }

  return { data, resolvedHandle };
}

export interface AtprotoEndpoints {
  relayUrl?: string;
  slingshotUrl?: string;
  jetstreamUrl?: string;
  publicAppViewUrl?: string;
  plcDirectoryUrl?: string;
  pdsOverrideUrl?: string;
  iceServers?: RTCIceServer[];
}

export interface AtprotoSessionInfo {
  did: string;
  handle: string;
  displayName?: string;
  avatar?: string;
  pdsUrl: string;
  authMethod: 'oauth' | 'app-password';
}

interface StoredAppPassSession {
  did: string;
  handle: string;
  displayName?: string;
  avatar?: string;
  pdsUrl: string;
  accessJwt: string;
  refreshJwt: string;
}

export interface MiniDocInfo {
  did: string;
  handle: string;
  pdsUrl: string;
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

export interface BlueskyRichTextFacet {
  index: { byteStart: number; byteEnd: number };
  features: Array<{ $type: 'app.bsky.richtext.facet#link'; uri: string }>;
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
  // Enforce monotonic sector times strictly below lapMs when 3 sectors are present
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

  // Reject dangling proofHash without BSC2 inputProof (prevents unproven hash injection)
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
 * Normalize a user-typed Bluesky handle (e.g. `@mike` -> `mike.bsky.social`, `alice.com` -> `alice.com`).
 */
export function normalizeHandle(raw: string): string {
  const clean = raw.trim().replace(/^@+/, '').toLowerCase();
  if (!clean) return '';
  if (clean.startsWith('did:')) return clean;
  if (!clean.includes('.')) return `${clean}.bsky.social`;
  return clean;
}

export async function resolveHandleToDid(
  handleOrDid: string,
  appViewUrl = DEFAULT_PUBLIC_APPVIEW,
): Promise<string> {
  const clean = normalizeHandle(handleOrDid);
  if (!clean) throw new Error('Enter a Bluesky handle (e.g. alice.bsky.social)');
  if (clean.startsWith('did:')) return clean;

  const base = stripTrailingSlashes(appViewUrl);
  const url = `${base}/xrpc/com.atproto.identity.resolveHandle?handle=${encodeURIComponent(clean)}`;
  const res = await fetch(url, { signal: AbortSignal.timeout(5000) });
  if (!res.ok) {
    throw new Error(`Could not resolve Bluesky handle "${clean}" (HTTP ${res.status})`);
  }
  const data = (await res.json()) as { did?: string };
  if (!data.did || !data.did.startsWith('did:')) {
    throw new Error(`Invalid DID returned for "${clean}"`);
  }
  return data.did;
}

export async function resolveDidToPds(
  did: string,
  plcDirectoryUrl = DEFAULT_PLC_DIRECTORY,
): Promise<string> {
  let docUrl: string;
  if (did.startsWith('did:plc:')) {
    docUrl = `${stripTrailingSlashes(plcDirectoryUrl)}/${encodeURIComponent(did)}`;
  } else if (did.startsWith('did:web:')) {
    const domain = did.slice('did:web:'.length);
    if (!domain || !/^[a-z0-9.-]+$/i.test(domain) || domain.includes('..')) {
      throw new Error(`Unsupported did:web identifier: ${did}`);
    }
    docUrl = `https://${domain}/.well-known/did.json`;
  } else {
    throw new Error(`Unsupported DID method: ${did}`);
  }

  const res = await fetch(docUrl, { signal: AbortSignal.timeout(5000) });
  if (!res.ok) {
    throw new Error(`Failed to resolve DID document for ${did} (HTTP ${res.status})`);
  }
  const doc = await readBoundedJson<{
    service?: Array<{ id?: string; type?: string; serviceEndpoint?: string }>;
  }>(res, 128 * 1024);
  const pdsSvc = doc.service?.find(
    (s) => s.id === '#atproto_pds' || s.type === 'AtprotoPersonalDataServer',
  );
  if (!pdsSvc?.serviceEndpoint || !isSafePdsUrl(pdsSvc.serviceEndpoint)) {
    throw new Error(`No valid HTTPS AtprotoPersonalDataServer endpoint found for ${did}`);
  }
  return stripTrailingSlashes(pdsSvc.serviceEndpoint);
}

/**
 * Fast single-call identity + PDS resolution via Microcosm Slingshot (`resolveMiniDoc`),
 * automatically falling back to PLC directory + public AppView if Slingshot is unavailable.
 */
export async function resolveMiniDoc(
  didOrHandle: string,
  endpoints?: AtprotoEndpoints,
): Promise<MiniDocInfo> {
  const clean = normalizeHandle(didOrHandle);
  if (endpoints?.pdsOverrideUrl && clean.startsWith('did:')) {
    return {
      did: clean,
      handle: clean.slice(0, 22),
      pdsUrl: stripTrailingSlashes(endpoints.pdsOverrideUrl),
    };
  }

  const slingshot = stripTrailingSlashes(endpoints?.slingshotUrl ?? DEFAULT_SLINGSHOT_URL);
  if (slingshot) {
    try {
      const res = await fetch(
        `${slingshot}/xrpc/com.bad-example.identity.resolveMiniDoc?identifier=${encodeURIComponent(clean)}`,
        { signal: AbortSignal.timeout(4000) },
      );
      if (res.ok) {
        const doc = await readBoundedJson<{ did?: string; handle?: string; pds?: string }>(
          res,
          64 * 1024,
        );
        if (doc.did && doc.pds && isSafePdsUrl(doc.pds)) {
          return {
            did: doc.did,
            handle: sanitizeHandleText(doc.handle || doc.did),
            pdsUrl: stripTrailingSlashes(doc.pds),
          };
        }
      }
    } catch {
      // Fall through to standard PLC + AppView resolution
    }
  }

  const appView = endpoints?.publicAppViewUrl ?? DEFAULT_PUBLIC_APPVIEW;
  const plc = endpoints?.plcDirectoryUrl ?? DEFAULT_PLC_DIRECTORY;
  const did = clean.startsWith('did:') ? clean : await resolveHandleToDid(clean, appView);
  const [pdsUrl, profile] = await Promise.all([
    resolveDidToPds(did, plc),
    fetchPublicProfile(did, appView),
  ]);
  return {
    did,
    handle: profile?.handle ?? did,
    pdsUrl,
  };
}

export async function fetchPublicProfile(
  actor: string,
  appViewUrl = DEFAULT_PUBLIC_APPVIEW,
): Promise<{ did: string; handle: string; displayName?: string; avatar?: string } | null> {
  if (!appViewUrl) return null;
  try {
    const base = stripTrailingSlashes(appViewUrl);
    const url = `${base}/xrpc/app.bsky.actor.getProfile?actor=${encodeURIComponent(actor)}`;
    const res = await fetch(url, { signal: AbortSignal.timeout(4000) });
    if (!res.ok) return null;
    const p = (await res.json()) as {
      did?: string;
      handle?: string;
      displayName?: string;
      avatar?: string;
    };
    if (!p.did || !p.handle) return null;
    return {
      did: p.did,
      handle: sanitizeHandleText(p.handle),
      displayName: p.displayName ? sanitizeHandleText(p.displayName) : undefined,
      avatar: sanitizeBlueskyAvatarUrl(p.avatar),
    };
  } catch {
    return null;
  }
}

async function fetchGraphActorDids(
  xrpcMethod: 'app.bsky.graph.getFollows' | 'app.bsky.graph.getFollowers',
  listKey: 'follows' | 'followers',
  actor: string,
  maxItems: number,
  appViewUrl: string,
): Promise<string[]> {
  if (!appViewUrl) return [];
  const base = stripTrailingSlashes(appViewUrl);
  const dids: string[] = [];
  let cursor: string | undefined;

  while (dids.length < maxItems) {
    const pageSize = Math.min(100, maxItems - dids.length);
    const qs = new URLSearchParams({ actor, limit: String(pageSize) });
    if (cursor) qs.set('cursor', cursor);
    try {
      const res = await fetch(`${base}/xrpc/${xrpcMethod}?${qs.toString()}`, {
        signal: AbortSignal.timeout(5000),
      });
      if (!res.ok) break;
      const body = (await res.json()) as Record<string, unknown> & { cursor?: string };
      const items = Array.isArray(body[listKey]) ? (body[listKey] as Array<{ did?: string }>) : [];
      for (const f of items) {
        if (f.did) dids.push(f.did);
      }
      if (!body.cursor || items.length === 0) break;
      cursor = body.cursor;
    } catch {
      break;
    }
  }
  return dids;
}

/**
 * Fetch up to `maxFollows` DIDs that `actor` follows on Bluesky for the O(friends) FOLLOWING leaderboard
 * and SkyMatch follows-first Server Browser sorting.
 */
export async function fetchUserFollowDids(
  actor: string,
  maxFollows = 200,
  appViewUrl = DEFAULT_PUBLIC_APPVIEW,
): Promise<string[]> {
  return fetchGraphActorDids('app.bsky.graph.getFollows', 'follows', actor, maxFollows, appViewUrl);
}

/**
 * Fetch up to `maxFollowers` DIDs who follow `actor` on Bluesky for SkyMatch `followers` / `mutuals` lobby gates.
 */
export async function fetchUserFollowerDids(
  actor: string,
  maxFollowers = 400,
  appViewUrl = DEFAULT_PUBLIC_APPVIEW,
): Promise<string[]> {
  return fetchGraphActorDids(
    'app.bsky.graph.getFollowers',
    'followers',
    actor,
    maxFollowers,
    appViewUrl,
  );
}

/**
 * 100% client-side global repo discovery for any ATProto collection via Bluesky's public Relay
 * (`com.atproto.sync.listReposByCollection`, CORS: *).
 */
export async function listGlobalCollectionDids(params: {
  collection: string;
  relayUrl?: string;
  cursor?: string;
  limit?: number;
}): Promise<{ dids: string[]; cursor?: string }> {
  const base = stripTrailingSlashes(params.relayUrl || DEFAULT_RELAY_URL);
  const limit = Math.max(1, Math.min(500, params.limit ?? 200));
  const qs = new URLSearchParams({
    collection: params.collection,
    limit: String(limit),
  });
  if (params.cursor) qs.set('cursor', params.cursor);

  const res = await fetch(`${base}/xrpc/com.atproto.sync.listReposByCollection?${qs.toString()}`, {
    signal: AbortSignal.timeout(6000),
  });
  if (!res.ok) {
    throw new Error(`Relay listReposByCollection returned HTTP ${res.status}`);
  }
  const body = (await res.json()) as {
    repos?: Array<{ did?: string }>;
    cursor?: string;
  };
  const dids = (body.repos ?? [])
    .map((r) => r.did)
    .filter((d): d is string => typeof d === 'string' && d.startsWith('did:'));
  return { dids, cursor: body.cursor };
}

/**
 * 100% client-side global player discovery via Bluesky's public Relay (`com.atproto.sync.listReposByCollection`, CORS: *).
 * Returns a single bounded page of DIDs that hold at least one `com.mike10010100.blueskycircuit.lap` record.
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
    // Never trust unverified self-asserted `handleHint` on public ATProto (prevents handle impersonation);
    // only allow `handleHint` when local test `allowLocalPds` override is explicitly active.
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

export function parseAtUri(uri: string): { did: string; collection: string; rkey: string } {
  const trimmed = uri.trim();
  if (!trimmed.startsWith('at://')) {
    throw new Error('Expected AT-URI starting with at://');
  }
  const parts = trimmed.slice('at://'.length).split('/');
  if (parts.length !== 3 || !parts[0].startsWith('did:') || !parts[1] || !parts[2]) {
    throw new Error(`Malformed AT-URI: ${trimmed}`);
  }
  return { did: parts[0], collection: parts[1], rkey: parts[2] };
}

/**
 * 100% client-side AT-URI lap fetch: tries Microcosm Slingshot edge cache first (fast, CORS-friendly),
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

/**
 * Construct an ATProto Bluesky challenge post with exact UTF-8 byte-offset link facets
 * (`app.bsky.richtext.facet#link`) so clicking the post drops challengers straight into Time Attack!
 */
export function buildBlueskyChallengePost(params: {
  trackName: string;
  carName: string;
  lapTimeStr: string;
  shareUrl: string;
}): { text: string; facets: BlueskyRichTextFacet[] } {
  const prefix = `Just clocked ${params.lapTimeStr} on ${params.trackName} in the ${params.carName} on Blue Sky Circuit! Race my ghost:\n`;
  const linkLabel = params.shareUrl;
  const text = `${prefix}${linkLabel}`;

  const encoder = new TextEncoder();
  const byteStart = encoder.encode(prefix).byteLength;
  const byteEnd = byteStart + encoder.encode(linkLabel).byteLength;

  return {
    text,
    facets: [
      {
        index: { byteStart, byteEnd },
        features: [{ $type: 'app.bsky.richtext.facet#link', uri: params.shareUrl }],
      },
    ],
  };
}

export function buildBlueskyIntentUrl(text: string): string {
  return `https://bsky.app/intent/compose?text=${encodeURIComponent(text)}`;
}

/**
 * Construct a Bluesky Live P2P Race Invite post with exact UTF-8 link facets
 * so friends can click directly into the live WebRTC lobby!
 */
export function buildBlueskyRaceInvitePost(params: {
  trackName: string;
  laps: number;
  inviteUrl: string;
}): { text: string; facets: BlueskyRichTextFacet[] } {
  const prefix = `Hosting a live P2P race on ${params.trackName} (${params.laps} laps) in Blue Sky Circuit! Click to join my grid:\n`;
  const linkLabel = params.inviteUrl;
  const text = `${prefix}${linkLabel}`;

  const encoder = new TextEncoder();
  const byteStart = encoder.encode(prefix).byteLength;
  const byteEnd = byteStart + encoder.encode(linkLabel).byteLength;

  return {
    text,
    facets: [
      {
        index: { byteStart, byteEnd },
        features: [{ $type: 'app.bsky.richtext.facet#link', uri: params.inviteUrl }],
      },
    ],
  };
}

/**
 * Fetch any AT-URI record 100% client-side (Slingshot edge cache -> direct author PDS fallback).
 * Used for zero-server P2P WebRTC lobby discovery (`com.mike10010100.blueskycircuit.lobby`).
 */
export async function fetchAtUriRecord(
  atUri: string,
  endpoints?: AtprotoEndpoints,
): Promise<{
  uri: string;
  cid?: string;
  did: string;
  collection: string;
  rkey: string;
  value: Record<string, unknown>;
}> {
  const { did, collection, rkey } = parseAtUri(atUri);
  const { data } = await fetchAtRecordWithSlingshotFallback(did, collection, rkey, endpoints);

  if (!data.value || typeof data.value !== 'object') {
    throw new Error('PDS record payload is empty or invalid');
  }
  return {
    uri: data.uri ?? atUri,
    cid: data.cid,
    did,
    collection,
    rkey,
    value: data.value as Record<string, unknown>,
  };
}

/**
 * 100% Client-Side Sovereign ATProto Auth Manager (ZERO backend server required!):
 * - Primary: `@atproto/oauth-client-browser` (OAuth 2.1 + DPoP keys held exclusively in browser IndexedDB)
 *   for `https://` static hosts and `http://127.0.0.1` loopback.
 * - LAN / plain-HTTP dev fallback: direct browser -> user's resolved PDS `createSession` using a revocable
 *   Bluesky App Password (never leaves your browser / PDS).
 */
export class AtprotoAuthManager {
  private oauthClient: BrowserOAuthClient | null = null;
  private oauthSession: OAuthSession | null = null;
  private appPassSession: StoredAppPassSession | null = null;
  private sessionInfo: AtprotoSessionInfo | null = null;
  private publicAppViewUrl: string;

  constructor(opts?: { publicAppViewUrl?: string }) {
    this.publicAppViewUrl = opts?.publicAppViewUrl ?? DEFAULT_PUBLIC_APPVIEW;
  }

  getSession(): AtprotoSessionInfo | null {
    return this.sessionInfo;
  }

  isSignedIn(): boolean {
    return this.sessionInfo !== null;
  }

  isOAuthAvailable(): {
    ok: boolean;
    mode: 'https' | 'loopback' | 'unsupported';
    reason?: string;
  } {
    if (typeof window === 'undefined' || !window.location) {
      return { ok: false, mode: 'unsupported', reason: 'Non-browser environment' };
    }
    const hasSubtle = typeof crypto !== 'undefined' && Boolean(crypto.subtle);
    if (!hasSubtle || !window.isSecureContext) {
      return {
        ok: false,
        mode: 'unsupported',
        reason:
          'ATProto OAuth 2.1 requires HTTPS or http://127.0.0.1 loopback (WebCrypto CryptoSubtle). Use a Bluesky App Password below while playtesting over HTTP LAN/Tailscale.',
      };
    }
    const { protocol, hostname } = window.location;
    if (protocol === 'https:') {
      return { ok: true, mode: 'https' };
    }
    const isLoopback = hostname === '127.0.0.1' || hostname === '[::1]';
    if (protocol === 'http:' && isLoopback) {
      return { ok: true, mode: 'loopback' };
    }
    if (hostname === 'localhost') {
      return {
        ok: false,
        mode: 'unsupported',
        reason:
          'ATProto OAuth loopback requires http://127.0.0.1 (not localhost), or HTTPS. You can also use a Bluesky App Password below for LAN/local playtesting.',
      };
    }
    return {
      ok: false,
      mode: 'unsupported',
      reason:
        'ATProto OAuth 2.1 requires HTTPS or http://127.0.0.1 loopback. Use a Bluesky App Password below while playtesting over HTTP LAN/Tailscale.',
    };
  }

  private async ensureOAuthClient(): Promise<BrowserOAuthClient> {
    if (this.oauthClient) return this.oauthClient;
    const avail = this.isOAuthAvailable();
    if (!avail.ok) {
      throw new Error(avail.reason ?? 'OAuth unavailable on this origin');
    }

    // Dynamically import OAuth client ONLY in secure contexts with WebCrypto CryptoSubtle!
    const { BrowserOAuthClient } = await import('@atproto/oauth-client-browser');

    const origin = stripTrailingSlashes(window.location.origin);
    const redirectUri = `${origin}/`;

    if (avail.mode === 'loopback') {
      const scope = 'atproto transition:generic';
      const loopbackClientId =
        `http://localhost?redirect_uri=${encodeURIComponent(redirectUri)}` +
        `&scope=${encodeURIComponent(scope)}`;
      // Use official BrowserOAuthClient.load() so atprotoLoopbackClientMetadata sets spec-exact
      // loopback fields (application_type: 'native', dpop_bound_access_tokens: true) while keeping
      // the exact same client_id so existing loopback sessions restore cleanly.
      this.oauthClient = await BrowserOAuthClient.load({
        clientId: loopbackClientId,
        handleResolver: DEFAULT_PUBLIC_APPVIEW,
      });
      return this.oauthClient;
    }

    // Pure static HTTPS deployment (works on both root custom domains AND GitHub Pages subpaths like /bluesky-circuit/!)
    const metadataUrl = new URL('./oauth-client-metadata.json', window.location.href).href;
    this.oauthClient = await BrowserOAuthClient.load({
      clientId: metadataUrl,
      handleResolver: DEFAULT_PUBLIC_APPVIEW,
    });
    return this.oauthClient;
  }

  async init(): Promise<AtprotoSessionInfo | null> {
    // Only instantiate BrowserOAuthClient on startup if returning from an OAuth redirect or a prior
    // OAuth session exists — avoids spawning idle IndexedDB cleanup timers for anonymous iOS Safari visitors.
    const hasOAuthCallback =
      typeof window !== 'undefined' &&
      /[?&#](code|state|iss|error)=/.test(`${window.location.search}${window.location.hash}`);
    let hasPriorOAuth = false;
    try {
      hasPriorOAuth =
        localStorage.getItem(OAUTH_ACTIVE_KEY) === '1' ||
        Object.keys(localStorage).some((k) => k.includes('atproto/oauth-client-browser'));
    } catch {
      hasPriorOAuth = false;
    }

    if (this.isOAuthAvailable().ok && (hasOAuthCallback || hasPriorOAuth)) {
      try {
        const client = await this.ensureOAuthClient();
        const result = await client.init();
        if (result?.session) {
          this.oauthSession = result.session;
          try {
            localStorage.setItem(OAUTH_ACTIVE_KEY, '1');
          } catch {
            // ignore storage errors
          }
          const did = result.session.did;
          const [profile, pdsUrl] = await Promise.all([
            fetchPublicProfile(did),
            resolveDidToPds(did).catch(() => 'https://bsky.social'),
          ]);
          this.sessionInfo = {
            did,
            handle: profile?.handle ?? did,
            displayName: profile?.displayName,
            avatar: profile?.avatar,
            pdsUrl,
            authMethod: 'oauth',
          };
          return this.sessionInfo;
        } else {
          try {
            localStorage.removeItem(OAUTH_ACTIVE_KEY);
          } catch {
            // ignore storage errors
          }
        }
      } catch {
        // Non-fatal; allow fallback check below
      }
    }

    const saved = this.loadStoredAppPassSession();
    if (saved) {
      this.appPassSession = saved;
      this.sessionInfo = {
        did: saved.did,
        handle: saved.handle,
        displayName: saved.displayName,
        avatar: saved.avatar,
        pdsUrl: saved.pdsUrl,
        authMethod: 'app-password',
      };
      void fetchPublicProfile(saved.did, this.publicAppViewUrl).then((prof) => {
        if (prof && this.sessionInfo && this.sessionInfo.did === prof.did) {
          this.sessionInfo = {
            ...this.sessionInfo,
            handle: prof.handle,
            displayName: prof.displayName,
            avatar: prof.avatar,
          };
        }
      });
      return this.sessionInfo;
    }

    return null;
  }

  async signInWithOAuth(handleInput: string): Promise<void> {
    const normalized = normalizeHandle(handleInput);
    if (!normalized) throw new Error('Enter your Bluesky handle (e.g. alice.bsky.social)');
    try {
      localStorage.setItem(OAUTH_ACTIVE_KEY, '1');
    } catch {
      // ignore storage errors
    }
    const client = await this.ensureOAuthClient();
    await client.signIn(normalized, { prompt: 'login' });
  }

  async signInWithAppPassword(
    handleInput: string,
    appPassword: string,
    remember = true,
  ): Promise<AtprotoSessionInfo> {
    const cleanHandle = normalizeHandle(handleInput);
    const cleanPass = appPassword.trim();
    if (!cleanHandle) throw new Error('Enter your Bluesky handle');
    if (!cleanPass) throw new Error('Enter a Bluesky App Password (never use your main password)');

    const did = await resolveHandleToDid(cleanHandle);
    const pdsUrl = await resolveDidToPds(did);

    const res = await fetch(`${pdsUrl}/xrpc/com.atproto.server.createSession`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ identifier: did, password: cleanPass }),
    });

    if (!res.ok) {
      const errBody = await res.text().catch(() => '');
      throw new Error(
        `PDS sign-in failed (HTTP ${res.status})${errBody ? `: ${errBody.slice(0, 140)}` : ''}`,
      );
    }

    const body = (await res.json()) as {
      did: string;
      handle: string;
      accessJwt: string;
      refreshJwt: string;
    };
    const profile = await fetchPublicProfile(body.did);

    const stored: StoredAppPassSession = {
      did: body.did,
      handle: profile?.handle ?? body.handle,
      displayName: profile?.displayName,
      avatar: profile?.avatar,
      pdsUrl,
      accessJwt: body.accessJwt,
      refreshJwt: body.refreshJwt,
    };
    this.appPassSession = stored;
    this.oauthSession = null;
    this.saveStoredAppPassSession(stored, remember);

    this.sessionInfo = {
      did: stored.did,
      handle: stored.handle,
      displayName: stored.displayName,
      avatar: stored.avatar,
      pdsUrl: stored.pdsUrl,
      authMethod: 'app-password',
    };
    return this.sessionInfo;
  }

  async signOut(): Promise<void> {
    if (this.oauthSession) {
      try {
        await this.oauthSession.signOut();
      } catch {
        // Ignore network revoke issues
      }
      this.oauthSession = null;
    }
    this.appPassSession = null;
    this.sessionInfo = null;
    try {
      sessionStorage.removeItem(APP_PASS_SESSION_KEY);
      localStorage.removeItem(APP_PASS_SESSION_KEY);
      localStorage.removeItem(OAUTH_ACTIVE_KEY);
    } catch {
      // Ignore storage issues
    }
  }

  private loadStoredAppPassSession(): StoredAppPassSession | null {
    try {
      const raw =
        sessionStorage.getItem(APP_PASS_SESSION_KEY) ?? localStorage.getItem(APP_PASS_SESSION_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw) as Partial<StoredAppPassSession>;
      if (parsed.did && parsed.pdsUrl && parsed.accessJwt && parsed.refreshJwt) {
        return parsed as StoredAppPassSession;
      }
      return null;
    } catch {
      return null;
    }
  }

  private saveStoredAppPassSession(session: StoredAppPassSession, remember: boolean): void {
    try {
      const serialized = JSON.stringify(session);
      sessionStorage.setItem(APP_PASS_SESSION_KEY, serialized);
      if (remember) {
        localStorage.setItem(APP_PASS_SESSION_KEY, serialized);
      } else {
        localStorage.removeItem(APP_PASS_SESSION_KEY);
      }
    } catch {
      // Ignore quota errors
    }
  }

  private async pdsFetch(path: `/${string}`, init: RequestInit): Promise<Response> {
    if (this.oauthSession) {
      try {
        return await this.oauthSession.fetchHandler(path, init);
      } catch (err) {
        // Recover transparently if iOS Safari/WebKit closed IndexedDB while the tab was backgrounded
        if (isBenignBackgroundIdbError(err) && this.sessionInfo?.did) {
          this.oauthClient = null;
          const client = await this.ensureOAuthClient();
          const restored = await client.restore(this.sessionInfo.did);
          this.oauthSession = restored;
          return await restored.fetchHandler(path, init);
        }
        throw err;
      }
    }
    if (!this.appPassSession) {
      throw new Error('Sign in with Bluesky first');
    }

    const doFetch = (token: string) => {
      const headers = new Headers(init.headers);
      headers.set('Authorization', `Bearer ${token}`);
      return fetch(`${this.appPassSession!.pdsUrl}${path}`, { ...init, headers });
    };

    let res = await doFetch(this.appPassSession.accessJwt);
    if (res.status === 401 || res.status === 400) {
      const cloneText = await res
        .clone()
        .text()
        .catch(() => '');
      if (cloneText.includes('ExpiredToken') || res.status === 401) {
        const refreshed = await this.refreshAppPassToken();
        if (refreshed) {
          res = await doFetch(this.appPassSession.accessJwt);
        }
      }
    }
    return res;
  }

  private async refreshAppPassToken(): Promise<boolean> {
    if (!this.appPassSession) return false;
    try {
      const res = await fetch(
        `${this.appPassSession.pdsUrl}/xrpc/com.atproto.server.refreshSession`,
        {
          method: 'POST',
          headers: { Authorization: `Bearer ${this.appPassSession.refreshJwt}` },
        },
      );
      if (!res.ok) return false;
      const body = (await res.json()) as { accessJwt: string; refreshJwt: string; handle?: string };
      this.appPassSession = {
        ...this.appPassSession,
        handle: body.handle ?? this.appPassSession.handle,
        accessJwt: body.accessJwt,
        refreshJwt: body.refreshJwt,
      };
      this.saveStoredAppPassSession(
        this.appPassSession,
        localStorage.getItem(APP_PASS_SESSION_KEY) !== null,
      );
      return true;
    } catch {
      return false;
    }
  }

  async uploadReplayBlob(bytes: Uint8Array): Promise<Record<string, unknown> | undefined> {
    if (!this.sessionInfo) throw new Error('Not signed in');
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    const res = await this.pdsFetch('/xrpc/com.atproto.repo.uploadBlob', {
      method: 'POST',
      headers: { 'content-type': 'application/octet-stream' },
      body: copy.buffer,
    });
    if (!res.ok) return undefined;
    const data = (await res.json()) as { blob?: Record<string, unknown> };
    return data.blob;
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

    const res = await this.pdsFetch('/xrpc/com.atproto.repo.createRecord', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        repo: info.did,
        collection: ATPROTO_LAP_NSID,
        record: pdsRecord,
      }),
    });

    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(`PDS createRecord failed (HTTP ${res.status}): ${errText.slice(0, 160)}`);
    }

    const out = (await res.json()) as { uri: string; cid: string };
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

  async uploadImageBlob(
    bytes: Uint8Array,
    mimeType = 'image/jpeg',
  ): Promise<Record<string, unknown> | undefined> {
    if (!this.sessionInfo) return undefined;
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    const res = await this.pdsFetch('/xrpc/com.atproto.repo.uploadBlob', {
      method: 'POST',
      headers: { 'content-type': mimeType },
      body: copy.buffer,
    });
    if (!res.ok) return undefined;
    const data = (await res.json()) as { blob?: Record<string, unknown> };
    return data.blob;
  }

  private async buildExternalEmbedCard(params: {
    uri: string;
    title: string;
    description: string;
  }): Promise<Record<string, unknown>> {
    const external: Record<string, unknown> = {
      uri: params.uri,
      title: params.title,
      description: params.description,
    };
    try {
      const bannerUrl = new URL('./og-banner.jpg', window.location.href).href;
      const resp = await fetch(bannerUrl, { signal: AbortSignal.timeout(3500) });
      if (resp.ok) {
        const bytes = new Uint8Array(await resp.arrayBuffer());
        if (bytes.byteLength > 0 && bytes.byteLength < 950_000) {
          const thumb = await this.uploadImageBlob(bytes, 'image/jpeg');
          if (thumb) external.thumb = thumb;
        }
      }
    } catch {
      // Non-fatal: still attach rich title/description card even if banner fetch/upload skipped
    }
    return {
      $type: 'app.bsky.embed.external',
      external,
    };
  }

  private async createBlueskyFeedPost(params: {
    info: AtprotoSessionInfo;
    text: string;
    facets: BlueskyRichTextFacet[];
    embed: Record<string, unknown>;
    errorLabel: string;
  }): Promise<{ uri: string; cid: string; bskyUrl: string }> {
    const res = await this.pdsFetch('/xrpc/com.atproto.repo.createRecord', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        repo: params.info.did,
        collection: 'app.bsky.feed.post',
        record: {
          $type: 'app.bsky.feed.post',
          text: params.text,
          facets: params.facets,
          embed: params.embed,
          createdAt: new Date().toISOString(),
        },
      }),
    });

    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(`Failed ${params.errorLabel} (HTTP ${res.status}): ${errText.slice(0, 140)}`);
    }

    const out = (await res.json()) as { uri: string; cid: string };
    const { rkey } = parseAtUri(out.uri);
    return {
      uri: out.uri,
      cid: out.cid,
      bskyUrl: `https://bsky.app/profile/${encodeURIComponent(params.info.handle)}/post/${encodeURIComponent(rkey)}`,
    };
  }

  /**
   * Publish an async Bluesky Challenge Post (`app.bsky.feed.post`) directly to the user's PDS
   * with rich-text link facets AND an `app.bsky.embed.external` social preview card with og-banner!
   */
  async postChallengeToBluesky(params: {
    trackName: string;
    carName: string;
    lapTimeStr: string;
    shareUrl: string;
  }): Promise<{ uri: string; cid: string; bskyUrl: string }> {
    const info = this.sessionInfo;
    if (!info) throw new Error('Sign in with Bluesky first to post directly');

    const { text, facets } = buildBlueskyChallengePost(params);
    const embed = await this.buildExternalEmbedCard({
      uri: params.shareUrl,
      title: `BLUE SKY CIRCUIT · Beat ${params.lapTimeStr} on ${params.trackName}!`,
      description: `Race @${info.handle}'s 20 Hz ghost in the ${params.carName} — instant browser-based 90s arcade racing on ATProto.`,
    });
    return this.createBlueskyFeedPost({
      info,
      text,
      facets,
      embed,
      errorLabel: 'posting challenge to Bluesky',
    });
  }

  /**
   * Publish a live P2P race invite post (`app.bsky.feed.post`) directly to the user's PDS
   * with an interactive `app.bsky.embed.external` cover card!
   */
  async postRaceInviteToBluesky(params: {
    trackName: string;
    laps: number;
    inviteUrl: string;
  }): Promise<{ uri: string; cid: string; bskyUrl: string }> {
    const info = this.sessionInfo;
    if (!info) throw new Error('Sign in with Bluesky first to post a live race invite');

    const { text, facets } = buildBlueskyRaceInvitePost(params);
    const embed = await this.buildExternalEmbedCard({
      uri: params.inviteUrl,
      title: `LIVE P2P RACE · ${params.trackName} (${params.laps} Laps)`,
      description: `Click to join @${info.handle}'s live browser-to-browser WebRTC grid on Blue Sky Circuit — zero install, zero server!`,
    });
    return this.createBlueskyFeedPost({
      info,
      text,
      facets,
      embed,
      errorLabel: 'posting live race invite',
    });
  }

  /**
   * Publish a forged custom stunt track (`com.mike10010100.blueskycircuit.track`) directly
   * to the signed-in creator's sovereign Bluesky PDS!
   */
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

  /**
   * Post a playable custom track showcase (`app.bsky.feed.post`) to Bluesky with rich-text link facet + cover card!
   */
  async postCustomTrackToBluesky(params: {
    trackName: string;
    tagline: string;
    shareUrl: string;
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
    const embed = await this.buildExternalEmbedCard({
      uri: params.shareUrl,
      title: `TRACK FORGE · ${params.trackName} by @${info.handle}`,
      description: `${params.tagline} — Click to race this custom stunt track right in your browser on Blue Sky Circuit!`,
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
   * Create an ephemeral record on the signed-in user's sovereign PDS
   * (used for zero-server P2P WebRTC lobby & SDP signal exchange).
   */
  async createCustomRecord(
    collection: string,
    record: Record<string, unknown>,
  ): Promise<{ uri: string; cid: string; rkey: string }> {
    const info = this.sessionInfo;
    if (!info) throw new Error('Sign in with Bluesky to use zero-server ATProto signaling');

    const res = await this.pdsFetch('/xrpc/com.atproto.repo.createRecord', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        repo: info.did,
        collection,
        record: {
          $type: collection,
          ...record,
        },
      }),
    });

    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(
        `PDS createRecord (${collection}) failed (HTTP ${res.status}): ${errText.slice(0, 160)}`,
      );
    }
    const out = (await res.json()) as { uri: string; cid: string };
    const { rkey } = parseAtUri(out.uri);
    return { uri: out.uri, cid: out.cid, rkey };
  }

  /**
   * Upsert/update an existing record on the signed-in user's sovereign PDS
   * (used by SkyMatch for 30 s lobby heartbeats and live playerCount/status updates).
   */
  async putCustomRecord(
    collection: string,
    rkey: string,
    record: Record<string, unknown>,
  ): Promise<{ uri: string; cid: string; rkey: string }> {
    const info = this.sessionInfo;
    if (!info) throw new Error('Sign in with Bluesky to update ATProto lobby state');

    const res = await this.pdsFetch('/xrpc/com.atproto.repo.putRecord', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        repo: info.did,
        collection,
        rkey,
        record: {
          $type: collection,
          ...record,
        },
      }),
    });

    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(
        `PDS putRecord (${collection}) failed (HTTP ${res.status}): ${errText.slice(0, 160)}`,
      );
    }
    const out = (await res.json()) as { uri: string; cid: string };
    return { uri: out.uri, cid: out.cid, rkey };
  }

  /**
   * Fetch DIDs blocked by the signed-in user (best-effort; returns [] when signed out or unsupported)
   * so SkyMatch filters blocked accounts from both Server Browser discovery and hosted room access.
   */
  async fetchBlockedDids(maxBlocks = 400): Promise<string[]> {
    if (!this.sessionInfo) return [];
    const dids: string[] = [];
    let cursor: string | undefined;
    while (dids.length < maxBlocks) {
      const limit = Math.min(100, maxBlocks - dids.length);
      const qs = new URLSearchParams({ limit: String(limit) });
      if (cursor) qs.set('cursor', cursor);
      try {
        const res = await this.pdsFetch(`/xrpc/app.bsky.graph.getBlocks?${qs.toString()}`, {
          method: 'GET',
        });
        if (!res.ok) break;
        const body = (await res.json()) as {
          blocks?: Array<{ did?: string }>;
          cursor?: string;
        };
        const items = body.blocks ?? [];
        for (const b of items) {
          if (b.did) dids.push(b.did);
        }
        if (!body.cursor || items.length === 0) break;
        cursor = body.cursor;
      } catch {
        break;
      }
    }
    return dids;
  }

  /**
   * Delete a previously created ephemeral record (lobby or WebRTC SDP signal) from the user's PDS.
   */
  async deleteCustomRecord(collection: string, rkey: string): Promise<void> {
    const info = this.sessionInfo;
    if (!info || !rkey) return;
    try {
      await this.pdsFetch('/xrpc/com.atproto.repo.deleteRecord', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          repo: info.did,
          collection,
          rkey,
        }),
      });
    } catch {
      // Best-effort ephemeral cleanup
    }
  }
}
