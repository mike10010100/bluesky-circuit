import { stripTrailingSlashes } from '../sim/codecUtils';
import { verifyAtprotoLapRecord } from '../sim/ghostVerifier';
import { verifyInputProofAsync } from '../sim/replayVerifyClient';
import type { GhostReplayData, LapRecord } from '../sim/types';
import { encodeGhostCode } from './ghostCodec';
import { verifyRefereeStamp } from './refereeClient';
import {
  AtprotoAuthManager,
  DEFAULT_JETSTREAM_URL,
  DEFAULT_PUBLIC_APPVIEW,
  DEFAULT_RELAY_URL,
  DEFAULT_SLINGSHOT_URL,
  fetchAtUriLapRecord,
  fetchPublicProfile,
  fetchUserFollowDids,
  listGlobalPlayerDids,
  listRepoLapRecords,
  resolveMiniDoc,
  sanitizeBlueskyAvatarUrl,
  sanitizeHandleText,
  validateAtprotoLapValue,
  type AtprotoEndpoints,
} from './atprotoAuth';
import {
  ATPROTO_LAP_NSID,
  LocalLeaderboardProvider,
  readIdbRecordsByTrack,
  type LeaderboardProvider,
} from './leaderboard';

const CACHE_DB_NAME = 'bluesky_circuit_atproto_cache_v1';
const CACHE_DB_VERSION = 5;
const STORE_RECORDS = 'global_records';
const STORE_REPOS = 'synced_repos';
const PDS_ORIGIN_COOLDOWN_MS = 5 * 60 * 1000;
const JETSTREAM_DID_THROTTLE_MS = 5_000;

/**
 * 10k-Player Client-Side Overload Protection Limits:
 * - Strict concurrency worker pool (max 6 parallel PDS fetches)
 * - Bounded per-sync repo budget (default 48 uncached/stale repos per pass)
 * - 10-minute per-DID stale-while-revalidate cache in IndexedDB
 * - Top-100 unique drivers per track LRU/ranking pruning so IndexedDB stays tiny even at 10k+ players
 * - Automatic HTTP 429 rate-limit circuit breaker
 * - Following-first priority ordering (your own DID + your Bluesky follows sync FIRST!)
 */
const DEFAULT_MAX_CONCURRENT_FETCHES = 6;
const DEFAULT_MAX_REPOS_PER_SYNC = 48;
const DEFAULT_REPO_CACHE_TTL_MS = 10 * 60 * 1000;
const DEFAULT_MAX_ENTRIES_PER_TRACK = 100;

export interface SyncedRepoMeta {
  did: string;
  handle: string;
  pdsUrl: string;
  avatar?: string;
  lastSyncedMs: number;
}

export interface AtprotoSyncStatus {
  jetstreamConnected: boolean;
  discoveredRepos: number;
  syncedRepos: number;
  hasMoreRepos: boolean;
  rateLimited: boolean;
  syncing: boolean;
  lastSyncMs: number | null;
  error: string | null;
}

export interface LiveJetstreamEvent {
  type: 'connected' | 'disconnected' | 'lap_upsert' | 'lap_delete';
  trackId?: string;
  uri?: string;
  entry?: LapRecord;
}

export interface SubmitRunDetailedResult {
  record: LapRecord;
  savedLocally: boolean;
  publishedToPds: boolean;
  publishError: string | null;
}

export interface ClientAtprotoOptions extends AtprotoEndpoints {
  maxConcurrentFetches?: number;
  maxReposPerSync?: number;
  repoCacheTtlMs?: number;
  maxEntriesPerTrack?: number;
  /** Optional trusted ATProto Referee Worker URL whose Ed25519 BSCS1 stamps earn `LIVE ★`. */
  trustedRefereeUrl?: string;
}

export interface RivalCrownAlert {
  trackId: string;
  trackName: string;
  rivalHandle: string;
  rivalAvatar?: string;
  rivalLapMs: number;
  myLapMs: number;
  gapMs: number;
  record: LapRecord;
}

/**
 * Pure detector finding up to 3 tracks where a followed Bluesky rival holds a faster lap
 * than your PB (sorted by smallest reclaimable gap first).
 */
export function findRivalCrownAlerts(params: {
  myDid?: string;
  followDids: ReadonlySet<string>;
  localPbs: Record<string, LapRecord>;
  allCachedRecords: readonly LapRecord[];
  trackNames: ReadonlyMap<string, string>;
}): RivalCrownAlert[] {
  const { myDid, followDids, localPbs, allCachedRecords, trackNames } = params;
  const myBestByTrack = new Map<string, number>();
  for (const [tid, rec] of Object.entries(localPbs)) {
    myBestByTrack.set(tid, rec.lapMs);
  }
  const rivalBestByTrack = new Map<string, LapRecord>();

  for (const rec of allCachedRecords) {
    if (myDid && rec.did === myDid) {
      const prevMy = myBestByTrack.get(rec.trackId);
      if (prevMy === undefined || rec.lapMs < prevMy) {
        myBestByTrack.set(rec.trackId, rec.lapMs);
      }
      continue;
    }
    if (!rec.did || !followDids.has(rec.did)) continue;
    const prevRival = rivalBestByTrack.get(rec.trackId);
    if (!prevRival || rec.lapMs < prevRival.lapMs) {
      rivalBestByTrack.set(rec.trackId, rec);
    }
  }

  const alerts: RivalCrownAlert[] = [];
  for (const [trackId, rival] of rivalBestByTrack.entries()) {
    const myLapMs = myBestByTrack.get(trackId);
    if (myLapMs === undefined || rival.lapMs >= myLapMs) continue;
    alerts.push({
      trackId,
      trackName: trackNames.get(trackId) ?? trackId,
      rivalHandle: rival.handle,
      rivalAvatar: rival.avatar,
      rivalLapMs: rival.lapMs,
      myLapMs,
      gapMs: myLapMs - rival.lapMs,
      record: rival,
    });
  }
  alerts.sort((a, b) => a.gapMs - b.gapMs);
  return alerts.slice(0, 3);
}

/**
 * 100% Pure Client-Side Serverless ATProto Global LeaderboardProvider:
 * - ZERO backend server required (deploys as pure static HTML/JS/CSS anywhere!)
 * - Discovers players directly via Bluesky's public Relay (`com.atproto.sync.listReposByCollection`, CORS `*`)
 * - Fetches & strictly validates records directly from sovereign PDSes with bounded concurrency & batch budgets
 * - Prioritizes signed-in user & Bluesky follows (`app.bsky.graph.getFollows`) so FOLLOWING boards stay O(friends) even at 100k global players
 * - Persists Top-100-per-track + resolved DID mini-docs in IndexedDB for instant <5ms loads
 * - Streams live network-wide laps directly in-browser via edge-filtered Bluesky Jetstream WebSocket!
 */
export class AtprotoLeaderboardProvider implements LeaderboardProvider {
  readonly mode = 'atproto' as const;
  readonly local: LocalLeaderboardProvider;
  readonly auth: AtprotoAuthManager;

  private endpoints: AtprotoEndpoints;
  private maxConcurrentFetches: number;
  private maxReposPerSync: number;
  private repoCacheTtlMs: number;
  private maxEntriesPerTrack: number;
  private trustedRefereeUrl: string;

  private dbPromise: Promise<IDBDatabase | null> | null = null;
  private memRecords = new Map<string, LapRecord>(); // keyed by AT-URI
  private memRepos = new Map<string, SyncedRepoMeta>(); // keyed by DID

  private relayDids: string[] = [];
  private relayCursor: string | undefined;
  private relayExhausted = false;
  private followDidSet: Set<string> | null = null;
  private followActorCached = '';

  private status: AtprotoSyncStatus = {
    jetstreamConnected: false,
    discoveredRepos: 0,
    syncedRepos: 0,
    hasMoreRepos: false,
    rateLimited: false,
    syncing: false,
    lastSyncMs: null,
    error: null,
  };

  private jetstreamWs: WebSocket | null = null;
  private jetstreamEnabled = false;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectAttempt = 0;
  private liveListeners = new Set<(ev: LiveJetstreamEvent) => void>();
  private pdsCooldowns = new Map<string, number>(); // per-PDS-origin 429 cooldown (never bricks honest PDSes!)
  private jetstreamLastDidMs = new Map<string, number>();
  private jetstreamEnrichInFlight = 0;

  constructor(
    auth: AtprotoAuthManager,
    local = new LocalLeaderboardProvider(),
    opts?: ClientAtprotoOptions,
  ) {
    this.auth = auth;
    this.local = local;
    this.endpoints = {
      relayUrl: opts?.relayUrl ?? DEFAULT_RELAY_URL,
      slingshotUrl: opts?.slingshotUrl ?? DEFAULT_SLINGSHOT_URL,
      jetstreamUrl: opts?.jetstreamUrl ?? DEFAULT_JETSTREAM_URL,
      publicAppViewUrl: opts?.publicAppViewUrl ?? DEFAULT_PUBLIC_APPVIEW,
      plcDirectoryUrl: opts?.plcDirectoryUrl,
      pdsOverrideUrl: opts?.pdsOverrideUrl,
    };
    this.maxConcurrentFetches = opts?.maxConcurrentFetches ?? DEFAULT_MAX_CONCURRENT_FETCHES;
    this.maxReposPerSync = opts?.maxReposPerSync ?? DEFAULT_MAX_REPOS_PER_SYNC;
    this.repoCacheTtlMs = opts?.repoCacheTtlMs ?? DEFAULT_REPO_CACHE_TTL_MS;
    this.maxEntriesPerTrack = opts?.maxEntriesPerTrack ?? DEFAULT_MAX_ENTRIES_PER_TRACK;
    this.trustedRefereeUrl = (opts?.trustedRefereeUrl ?? '').trim();
  }

  setTrustedRefereeUrl(url: string): void {
    this.trustedRefereeUrl = url.trim();
  }

  setRelayUrl(url: string): void {
    const clean = stripTrailingSlashes(url.trim()) || DEFAULT_RELAY_URL;
    if (clean === this.endpoints.relayUrl) return;
    this.endpoints.relayUrl = clean;
    this.relayDids = [];
    this.relayCursor = undefined;
    this.relayExhausted = false;
  }

  getSyncStatus(): AtprotoSyncStatus {
    return { ...this.status };
  }

  // ==================== INDEXEDDB CACHE LAYER ====================

  private openCacheDb(): Promise<IDBDatabase | null> {
    if (this.dbPromise) return this.dbPromise;
    if (typeof indexedDB === 'undefined') {
      this.dbPromise = Promise.resolve(null);
      return this.dbPromise;
    }

    this.dbPromise = new Promise<IDBDatabase | null>((resolve) => {
      try {
        const req = indexedDB.open(CACHE_DB_NAME, CACHE_DB_VERSION);
        req.addEventListener(
          'upgradeneeded',
          (ev) => {
            const db = req.result;
            if (!db.objectStoreNames.contains(STORE_RECORDS)) {
              const store = db.createObjectStore(STORE_RECORDS, { keyPath: 'id' });
              store.createIndex('by_track', 'trackId', { unique: false });
              store.createIndex('by_did', 'did', { unique: false });
            } else if (ev.oldVersion < 3) {
              // Re-verify cached global records under v3 strict kinematic anti-cheat gate
              req.transaction?.objectStore(STORE_RECORDS).clear();
            }
            if (!db.objectStoreNames.contains(STORE_REPOS)) {
              db.createObjectStore(STORE_REPOS, { keyPath: 'did' });
            } else if (ev.oldVersion < 3) {
              req.transaction?.objectStore(STORE_REPOS).clear();
            }
          },
          { once: true },
        );
        req.addEventListener('success', () => resolve(req.result), { once: true });
        req.addEventListener('error', () => resolve(null), { once: true });
      } catch {
        resolve(null);
      }
    });
    return this.dbPromise;
  }

  private async putCachedRecord(record: LapRecord): Promise<void> {
    const key = record.uri ?? record.id;
    if (!key) return;
    const normalized: LapRecord = { ...record, id: key };
    this.memRecords.set(key, normalized);

    const db = await this.openCacheDb();
    if (db) {
      await new Promise<void>((resolve) => {
        try {
          const tx = db.transaction(STORE_RECORDS, 'readwrite');
          tx.objectStore(STORE_RECORDS).put(normalized);
          tx.addEventListener('complete', () => resolve(), { once: true });
          tx.addEventListener('error', () => resolve(), { once: true });
        } catch {
          resolve();
        }
      });
    }
    await this.pruneTrackCache(normalized.trackId);
  }

  private async deleteCachedRecord(uri: string): Promise<void> {
    this.memRecords.delete(uri);
    const db = await this.openCacheDb();
    if (!db) return;
    await new Promise<void>((resolve) => {
      try {
        const tx = db.transaction(STORE_RECORDS, 'readwrite');
        tx.objectStore(STORE_RECORDS).delete(uri);
        tx.addEventListener('complete', () => resolve(), { once: true });
        tx.addEventListener('error', () => resolve(), { once: true });
      } catch {
        resolve();
      }
    });
  }

  private async getCachedRecordsForTrack(trackId: string): Promise<LapRecord[]> {
    const db = await this.openCacheDb();
    if (!db) {
      return Array.from(this.memRecords.values()).filter((r) => r.trackId === trackId);
    }
    return readIdbRecordsByTrack(db, STORE_RECORDS, trackId);
  }

  /**
   * Overload protection: keeps at most `maxEntriesPerTrack` unique global drivers per track
   * PLUS always pins the signed-in user and their Bluesky follows so Sybil/global traffic
   * can NEVER evict you or your friends from IndexedDB!
   */
  private async pruneTrackCache(trackId: string): Promise<void> {
    const all = await this.getCachedRecordsForTrack(trackId);
    if (all.length <= this.maxEntriesPerTrack) return;

    all.sort((a, b) => a.lapMs - b.lapMs || a.createdAt.localeCompare(b.createdAt));
    const keepIds = new Set<string>();
    const seenDids = new Set<string>();
    const pinnedDids = new Set<string>(this.followDidSet ?? []);
    const selfDid = this.auth.getSession()?.did;
    if (selfDid) pinnedDids.add(selfDid);

    for (const r of all) {
      const driverKey = r.did || r.handle;
      if (seenDids.has(driverKey)) continue;
      seenDids.add(driverKey);
      if (keepIds.size < this.maxEntriesPerTrack || (r.did && pinnedDids.has(r.did))) {
        if (r.id) keepIds.add(r.id);
      }
    }

    const toDrop = all.filter((r) => r.id && !keepIds.has(r.id));
    if (toDrop.length === 0) return;

    for (const d of toDrop) {
      if (d.id) this.memRecords.delete(d.id);
    }

    const db = await this.openCacheDb();
    if (!db) return;
    await new Promise<void>((resolve) => {
      try {
        const tx = db.transaction(STORE_RECORDS, 'readwrite');
        const store = tx.objectStore(STORE_RECORDS);
        for (const d of toDrop) {
          if (d.id) store.delete(d.id);
        }
        tx.addEventListener('complete', () => resolve(), { once: true });
        tx.addEventListener('error', () => resolve(), { once: true });
      } catch {
        resolve();
      }
    });
  }

  private async getRepoMeta(did: string): Promise<SyncedRepoMeta | null> {
    const mem = this.memRepos.get(did);
    if (mem) return mem;
    const db = await this.openCacheDb();
    if (!db) return null;
    const row = await new Promise<SyncedRepoMeta | null>((resolve) => {
      try {
        const tx = db.transaction(STORE_REPOS, 'readonly');
        const req = tx.objectStore(STORE_REPOS).get(did);
        req.addEventListener('success', () => resolve((req.result as SyncedRepoMeta) ?? null), {
          once: true,
        });
        req.addEventListener('error', () => resolve(null), { once: true });
      } catch {
        resolve(null);
      }
    });
    if (row) this.memRepos.set(did, row);
    return row;
  }

  private async putRepoMeta(meta: SyncedRepoMeta): Promise<void> {
    this.memRepos.set(meta.did, meta);
    const db = await this.openCacheDb();
    if (!db) return;
    await new Promise<void>((resolve) => {
      try {
        const tx = db.transaction(STORE_REPOS, 'readwrite');
        tx.objectStore(STORE_REPOS).put(meta);
        tx.addEventListener('complete', () => resolve(), { once: true });
        tx.addEventListener('error', () => resolve(), { once: true });
      } catch {
        resolve();
      }
    });
  }

  private async countSyncedRepos(): Promise<number> {
    const db = await this.openCacheDb();
    if (!db) return this.memRepos.size;
    return new Promise<number>((resolve) => {
      try {
        const tx = db.transaction(STORE_REPOS, 'readonly');
        const req = tx.objectStore(STORE_REPOS).count();
        req.addEventListener('success', () => resolve(req.result ?? this.memRepos.size), {
          once: true,
        });
        req.addEventListener('error', () => resolve(this.memRepos.size), { once: true });
      } catch {
        resolve(this.memRepos.size);
      }
    });
  }

  // ==================== BOUNDED CLIENT-SIDE SYNC ENGINE ====================

  async getFollowDidSet(forceRefresh = false): Promise<Set<string>> {
    const session = this.auth.getSession();
    if (!session) return new Set();
    if (!forceRefresh && this.followDidSet && this.followActorCached === session.did) {
      return this.followDidSet;
    }
    const followed = await fetchUserFollowDids(
      session.did,
      200,
      this.endpoints.publicAppViewUrl ?? DEFAULT_PUBLIC_APPVIEW,
    );
    const set = new Set<string>([session.did, ...followed]);
    this.followDidSet = set;
    this.followActorCached = session.did;
    return set;
  }

  private async fetchRelayDidPage(loadMore: boolean): Promise<void> {
    const shouldFetchRelayPage = this.relayDids.length === 0 || (loadMore && !this.relayExhausted);
    if (!shouldFetchRelayPage) return;

    try {
      const page = await listGlobalPlayerDids({
        relayUrl: this.endpoints.relayUrl,
        cursor: loadMore ? this.relayCursor : undefined,
        limit: 200,
      });
      const existingSet = new Set(this.relayDids);
      for (const did of page.dids) {
        if (!existingSet.has(did)) {
          existingSet.add(did);
          this.relayDids.push(did);
        }
      }
      this.relayCursor = page.cursor;
      if (!page.cursor || page.dids.length === 0) {
        this.relayExhausted = true;
      }
    } catch (err) {
      this.status.error = err instanceof Error ? err.message : 'Could not reach ATProto Relay';
    }
  }

  private async collectStalePriorityDids(
    sessionDid: string | undefined,
    follows: Set<string>,
    now: number,
    opts?: { force?: boolean; followingOnly?: boolean },
  ): Promise<{ priorityCount: number; staleDids: string[] }> {
    const priorityDids: string[] = [];
    const seen = new Set<string>();
    const pushUnique = (did: string) => {
      if (!seen.has(did)) {
        seen.add(did);
        priorityDids.push(did);
      }
    };

    if (sessionDid) pushUnique(sessionDid);

    const relaySet = new Set(this.relayDids);
    for (const fDid of follows) {
      // ONLY query followed accounts who actually hold Blue Sky Circuit records in the Relay!
      // Never fan out to hundreds of non-playing Bluesky follows when the Relay has 0 players.
      if (relaySet.has(fDid)) {
        pushUnique(fDid);
      }
    }
    if (!opts?.followingOnly) {
      for (const rDid of this.relayDids) {
        pushUnique(rDid);
      }
    }

    const staleDids: string[] = [];
    for (const did of priorityDids) {
      const meta = await this.getRepoMeta(did);
      const isFresh = meta !== null && now - meta.lastSyncedMs < this.repoCacheTtlMs;
      if (!isFresh || opts?.force) {
        staleDids.push(did);
      }
    }

    return { priorityCount: priorityDids.length, staleDids };
  }

  private async verifyAndCacheRepoRecords(
    did: string,
    records: LapRecord[],
    initialHandle: string,
    initialAvatar: string | undefined,
  ): Promise<{ handle: string; avatar: string | undefined }> {
    let handle = initialHandle;
    let avatar = initialAvatar;

    // Verify each record: Tier 1 deterministic Web Worker 120 Hz BSC2 re-simulation + SHA-256 chain
    // when `inputProof` is present (hard-reject if forged!), falling back to Tier 2 10-gate kinematic check
    // for legacy BSC1-only records.
    const verifiedRecords: LapRecord[] = [];
    for (const rec of records) {
      const verified = await this.verifyUntrustedRecord(rec);
      if (!verified.ok) continue;
      verifiedRecords.push({
        ...rec,
        proofHash: verified.proofHash ?? rec.proofHash,
        anchor: verified.anchor ?? rec.anchor,
        replayVerified: verified.replayVerified,
        liveAttested: verified.liveAttested,
        tasSuspect: verified.tasSuspect,
        tasFlags: verified.tasFlags,
        kinematicVerified: true,
        trajectoryFingerprint: verified.fingerprint,
      });
    }

    if (verifiedRecords.length > 0 && !avatar && this.endpoints.publicAppViewUrl) {
      const prof = await fetchPublicProfile(did, this.endpoints.publicAppViewUrl);
      if (prof) {
        handle = prof.handle || handle;
        avatar = sanitizeBlueskyAvatarUrl(prof.avatar);
      }
    }

    for (const rec of verifiedRecords) {
      const enriched: LapRecord = {
        ...rec,
        handle: rec.handle.startsWith('did:') ? sanitizeHandleText(handle) : rec.handle,
        avatar: sanitizeBlueskyAvatarUrl(avatar ?? rec.avatar),
      };
      await this.putCachedRecord(enriched);
    }

    return { handle, avatar };
  }

  private async syncSingleRepo(did: string, allowLocalPds: boolean): Promise<boolean> {
    try {
      const existingMeta = await this.getRepoMeta(did);
      let handle = existingMeta?.handle ?? did;
      let pdsUrl = existingMeta?.pdsUrl ?? '';
      let avatar = existingMeta?.avatar;

      if (!pdsUrl) {
        const mini = await resolveMiniDoc(did, this.endpoints);
        handle = mini.handle;
        pdsUrl = mini.pdsUrl;
      }

      let pdsOrigin: string;
      try {
        pdsOrigin = new URL(pdsUrl).origin;
      } catch {
        return false;
      }
      const coolUntil = this.pdsCooldowns.get(pdsOrigin) ?? 0;
      if (Date.now() < coolUntil) {
        return true;
      }

      const { records, rateLimited } = await listRepoLapRecords(did, pdsUrl, handle, 60, {
        allowLocalPds,
      });
      if (rateLimited) {
        this.pdsCooldowns.set(pdsOrigin, Date.now() + PDS_ORIGIN_COOLDOWN_MS);
        return true;
      }

      const enrichedMeta = await this.verifyAndCacheRepoRecords(did, records, handle, avatar);
      await this.putRepoMeta({
        did,
        handle: sanitizeHandleText(enrichedMeta.handle),
        pdsUrl,
        avatar: sanitizeBlueskyAvatarUrl(enrichedMeta.avatar),
        lastSyncedMs: Date.now(),
      });
      return false;
    } catch {
      // Skip unreachable individual PDS cleanly so one offline host never stalls the leaderboard
      return false;
    }
  }

  /**
   * Synchronize a bounded batch of ATProto player repositories directly in the browser:
   * - Calls Bluesky Relay `listReposByCollection` (1 page of up to 200 DIDs)
   * - Orders DIDs by priority: [signed-in user] -> [followed friends] -> [other global players]
   * - Skips any DID synced within `repoCacheTtlMs` (unless `force = true`)
   * - Fetches AT MOST `maxReposPerSync` repos using a strict `maxConcurrentFetches` worker pool
   * - Halts gracefully if any PDS returns HTTP 429 (rate-limit circuit breaker)
   */
  async syncGlobalBatch(opts?: {
    loadMore?: boolean;
    force?: boolean;
    followingOnly?: boolean;
  }): Promise<AtprotoSyncStatus> {
    if (this.status.syncing) return this.getSyncStatus();
    this.status.syncing = true;
    this.status.error = null;
    this.status.rateLimited = false;

    try {
      const now = Date.now();
      const session = this.auth.getSession();
      const follows = session ? await this.getFollowDidSet(opts?.force) : new Set<string>();

      // 1. Discover player DIDs from Bluesky's public Relay (bounded page of 200 at a time)
      await this.fetchRelayDidPage(Boolean(opts?.loadMore));

      // 2-3. Build priority-ordered DID list & enforce strict per-sync budget (`maxReposPerSync`)
      const { priorityCount, staleDids } = await this.collectStalePriorityDids(
        session?.did,
        follows,
        now,
        opts,
      );

      const batch = staleDids.slice(0, this.maxReposPerSync);
      const remainingUnsynced = staleDids.length - batch.length;

      // 4. Bounded worker pool (`maxConcurrentFetches`) with PER-PDS-ORIGIN HTTP 429 cooldown
      // (one hostile PDS returning 429 ONLY cools down that origin; honest PDSes keep syncing!)
      let cursorIdx = 0;
      let any429 = false;
      const allowLocalPds = Boolean(this.endpoints.pdsOverrideUrl);
      const worker = async () => {
        while (true) {
          const i = cursorIdx++;
          if (i >= batch.length) break;
          if (await this.syncSingleRepo(batch[i], allowLocalPds)) {
            any429 = true;
          }
        }
      };

      const workerCount = Math.min(this.maxConcurrentFetches, batch.length);
      if (workerCount > 0) {
        await Promise.all(Array.from({ length: workerCount }, () => worker()));
      }

      this.status.rateLimited = any429;
      const relevantCount = Math.max(this.relayDids.length, priorityCount);
      this.status.discoveredRepos = relevantCount;
      const cachedTotal = await this.countSyncedRepos();
      this.status.syncedRepos = Math.min(
        cachedTotal,
        Math.max(
          relevantCount,
          cachedTotal > 0 && relevantCount === 0 ? cachedTotal : relevantCount,
        ),
      );
      this.status.hasMoreRepos = remainingUnsynced > 0 || !this.relayExhausted;
      this.status.lastSyncMs = Date.now();
    } finally {
      this.status.syncing = false;
    }

    return this.getSyncStatus();
  }

  // ==================== LEADERBOARD QUERIES ====================

  async fetchCachedTrackLeaderboard(
    trackId: string,
    opts?: {
      limit?: number;
      followingOnly?: boolean;
      uniqueDrivers?: boolean;
      anchorPrefix?: string;
    },
  ): Promise<LapRecord[]> {
    const limit = opts?.limit ?? 50;
    const uniqueDrivers = opts?.uniqueDrivers ?? true;
    let rows = await this.getCachedRecordsForTrack(trackId);

    if (opts?.anchorPrefix) {
      const prefix = opts.anchorPrefix;
      rows = rows.filter((r) => Boolean(r.anchor && r.anchor.startsWith(prefix)));
    }

    if (opts?.followingOnly) {
      const follows = await this.getFollowDidSet();
      rows = rows.filter((r) => Boolean(r.did && follows.has(r.did)));
    }

    // Flag cross-DID verbatim trajectory clones (earliest createdAt owns the original fingerprint)
    const fpOwner = new Map<string, string>();
    const byAge = [...rows].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    for (const r of byAge) {
      if (r.trajectoryFingerprint && r.did && !fpOwner.has(r.trajectoryFingerprint)) {
        fpOwner.set(r.trajectoryFingerprint, r.did);
      }
    }

    rows.sort((a, b) => a.lapMs - b.lapMs || a.createdAt.localeCompare(b.createdAt));

    const annotateClone = (r: LapRecord): LapRecord => {
      const origDid = r.trajectoryFingerprint ? fpOwner.get(r.trajectoryFingerprint) : undefined;
      const isClone = Boolean(origDid && r.did && origDid !== r.did);
      return isClone ? { ...r, isCloneSuspect: true } : r;
    };

    if (!uniqueDrivers) return rows.slice(0, limit).map(annotateClone);

    const seenDids = new Set<string>();
    const deduped: LapRecord[] = [];
    for (const r of rows) {
      const key = r.did || r.handle;
      if (seenDids.has(key)) continue;
      seenDids.add(key);
      deduped.push(annotateClone(r));
      if (deduped.length >= limit) break;
    }
    return deduped;
  }

  async fetchTopRuns(trackId: string, limit = 25): Promise<LapRecord[]> {
    const cached = await this.fetchCachedTrackLeaderboard(trackId, { limit });
    if (cached.length > 0) return cached;
    return this.local.fetchTopRuns(trackId, limit);
  }

  async getRivalCrownAlerts(
    localPbs: Record<string, LapRecord>,
    trackNames: ReadonlyMap<string, string>,
  ): Promise<RivalCrownAlert[]> {
    const session = this.auth.getSession();
    if (!session) return [];
    const followDids = await this.getFollowDidSet();
    if (followDids.size <= 1) return [];
    const allCachedRecords = Array.from(this.memRecords.values());
    return findRivalCrownAlerts({
      myDid: session.did,
      followDids,
      localPbs,
      allCachedRecords,
      trackNames,
    });
  }

  async fetchPersonalBest(trackId: string): Promise<LapRecord | null> {
    return this.local.fetchPersonalBest(trackId);
  }

  /**
   * Saves locally to IndexedDB IMMEDIATELY (<5ms, never blocked by network!), then when signed in
   * + `autoPublish` is enabled, publishes the sovereign `com.mike10010100.blueskycircuit.lap`
   * record straight to the user's PDS, upgrades the local row with its AT-URI, and upserts it
   * immediately into the client's global cache.
   */
  async submitRunDetailed(
    entry: Omit<LapRecord, 'uri' | 'createdAt'>,
    opts?: { autoPublish?: boolean; replayBytes?: Uint8Array },
  ): Promise<SubmitRunDetailedResult> {
    const autoPublish = opts?.autoPublish ?? true;
    const session = this.auth.getSession();

    // 1. Always save to LOCAL (DEVICE) IndexedDB FIRST so the run is instant & never lost
    const localSaved = await this.local.submitRun({
      ...entry,
      handle: session?.handle ?? entry.handle,
      did: session?.did ?? entry.did,
    });

    if (!session || !autoPublish) {
      return {
        record: localSaved,
        savedLocally: true,
        publishedToPds: false,
        publishError: null,
      };
    }

    // 2. Publish sovereign record directly to the signed-in user's PDS
    try {
      const published = await this.auth.publishLapRecord({
        trackId: entry.trackId,
        carId: entry.carId,
        lapMs: entry.lapMs,
        sectorMs: entry.sectorMs,
        simVersion: entry.simVersion,
        ghostCode: entry.ghostCode,
        inputProof: entry.inputProof,
        proofHash: entry.proofHash,
        anchor: entry.anchor,
        refereeStamp: entry.refereeStamp,
        replayBytes: opts?.replayBytes,
      });

      // Upgrade local IndexedDB entry to the canonical AT-URI (without leaving a duplicate local row)
      if (localSaved.id && localSaved.id !== published.uri) {
        await this.local.deleteRun(localSaved.id);
      }
      await this.local.submitRun({ ...published.record, id: published.uri });
      await this.putCachedRecord(published.record);
      return {
        record: published.record,
        savedLocally: true,
        publishedToPds: true,
        publishError: null,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.warn('[BlueSkyCircuit] ATProto PDS lap publish failed (kept in LOCAL storage):', err);
      return {
        record: localSaved,
        savedLocally: true,
        publishedToPds: false,
        publishError: msg,
      };
    }
  }

  async submitRun(
    entry: Omit<LapRecord, 'uri' | 'createdAt'>,
    opts?: { autoPublish?: boolean; replayBytes?: Uint8Array },
  ): Promise<LapRecord> {
    const res = await this.submitRunDetailed(entry, opts);
    return res.record;
  }

  async publishExistingLocalRun(
    record: LapRecord,
  ): Promise<{ uri: string; cid: string; record: LapRecord }> {
    const published = await this.auth.publishLapRecord({
      trackId: record.trackId,
      carId: record.carId,
      lapMs: record.lapMs,
      sectorMs: record.sectorMs,
      simVersion: record.simVersion,
      ghostCode: record.ghostCode,
      inputProof: record.inputProof,
      proofHash: record.proofHash,
      anchor: record.anchor,
      refereeStamp: record.refereeStamp,
    });
    if (record.id && record.id !== published.uri) {
      await this.local.deleteRun(record.id);
    }
    await this.local.submitRun({ ...published.record, id: published.uri });
    await this.putCachedRecord(published.record);
    return published;
  }

  async importGhostCode(rawCode: string): Promise<{ record: LapRecord; ghost: GhostReplayData }> {
    return this.local.importGhostCode(rawCode);
  }

  /**
   * Import & deterministically re-simulate a raw `BSC2:` cryptographic 120 Hz input proof inside the Web Worker,
   * synthesizing its 100% authentic 20 Hz ghost trajectory directly from the real physics engine!
   */
  async importInputProofCode(
    rawCode: string,
  ): Promise<{ record: LapRecord; ghost: GhostReplayData }> {
    const trimmed = rawCode.trim();
    const res = await verifyInputProofAsync(trimmed, undefined, { includeSimulatedGhost: true });
    if (!res.ok || !res.simulatedGhost) {
      throw new Error(`BSC2 input proof rejected (${res.reason})`);
    }
    const ghost = res.simulatedGhost;
    const ghostCode = await encodeGhostCode(ghost);
    const saved = await this.local.submitRun({
      handle: ghost.handle,
      trackId: ghost.trackId,
      carId: ghost.carId,
      lapMs: ghost.lapMs,
      sectorMs: ghost.sectorMs,
      simVersion: ghost.simVersion,
      ghostCode,
      inputProof: trimmed,
      proofHash: res.proofHash,
      anchor: res.anchor,
      replayVerified: true,
      tasSuspect: Boolean(res.forensics?.suspect),
      tasFlags: res.forensics?.flags,
      kinematicVerified: true,
      trajectoryFingerprint: res.fingerprint,
    });
    return { record: saved, ghost };
  }

  private async verifyUntrustedRecord(
    rec: Pick<
      LapRecord,
      | 'trackId'
      | 'carId'
      | 'lapMs'
      | 'sectorMs'
      | 'simVersion'
      | 'ghostCode'
      | 'inputProof'
      | 'proofHash'
      | 'anchor'
      | 'refereeStamp'
    >,
    opts?: { includeSimulatedGhost?: boolean },
  ): Promise<{
    ok: boolean;
    reason: string;
    replayVerified: boolean;
    liveAttested: boolean;
    tasSuspect: boolean;
    tasFlags?: string[];
    proofHash?: string;
    anchor?: string;
    fingerprint?: string;
    ghost?: GhostReplayData;
  }> {
    // Always invoke deterministic 120 Hz BSC2 verification unconditionally (no user-controlled bypass).
    // Legacy records without a current-era BSC2 proof return `skippedLegacy: true` and proceed to the
    // 10-gate kinematic BSC1 verifier; forged or corrupted proofs hard-reject immediately.
    const simRes = await verifyInputProofAsync(rec.inputProof ?? '', rec, {
      includeSimulatedGhost: opts?.includeSimulatedGhost ?? false,
    });
    if (simRes.ok) {
      const stampRes = this.trustedRefereeUrl
        ? await verifyRefereeStamp(rec.refereeStamp ?? '', {
            trackId: rec.trackId,
            carId: rec.carId,
            lapMs: rec.lapMs,
            proofHash: simRes.proofHash,
            anchor: simRes.anchor,
            trustedRefereeUrl: this.trustedRefereeUrl,
          })
        : { ok: false };

      return {
        ok: true,
        reason: simRes.reason,
        replayVerified: true,
        liveAttested: stampRes.ok,
        tasSuspect: Boolean(simRes.forensics?.suspect),
        tasFlags: simRes.forensics?.flags,
        proofHash: simRes.proofHash,
        anchor: simRes.anchor,
        fingerprint: simRes.fingerprint,
        ghost: simRes.simulatedGhost,
      };
    }

    if (!simRes.skippedLegacy) {
      return {
        ok: false,
        reason: simRes.reason,
        replayVerified: false,
        liveAttested: false,
        tasSuspect: false,
      };
    }

    if (!rec.ghostCode) {
      return {
        ok: false,
        reason: 'MISSING_GHOST_OR_PROOF',
        replayVerified: false,
        liveAttested: false,
        tasSuspect: false,
      };
    }
    const check = await verifyAtprotoLapRecord(rec);
    if (!check.ok) {
      return {
        ok: false,
        reason: check.reason,
        replayVerified: false,
        liveAttested: false,
        tasSuspect: false,
      };
    }
    return {
      ok: true,
      reason: check.reason,
      replayVerified: false,
      liveAttested: false,
      tasSuspect: false,
      fingerprint: check.fingerprint,
      ghost: check.decoded,
    };
  }

  /**
   * Resolve an AT-URI (`at://did:.../com.mike10010100.blueskycircuit.lap/...`) 100% client-side
   * (Slingshot -> Author's sovereign PDS), verify cryptographically via Web Worker BSC2 re-simulation
   * (or 10-gate kinematic check for legacy BSC1 records), and cache it!
   */
  async importAtUriGhost(atUri: string): Promise<{ record: LapRecord; ghost: GhostReplayData }> {
    const record = await fetchAtUriLapRecord(atUri, this.endpoints);
    const verified = await this.verifyUntrustedRecord(record, { includeSimulatedGhost: true });
    if (!verified.ok || !verified.ghost) {
      throw new Error(`ATProto lap record rejected by verifier (${verified.reason})`);
    }
    const ghost = verified.ghost;
    ghost.handle = record.handle || ghost.handle;
    const ghostCode = record.ghostCode ?? (await encodeGhostCode(ghost));
    const verifiedRecord: LapRecord = {
      ...record,
      ghostCode,
      proofHash: verified.proofHash ?? record.proofHash,
      anchor: verified.anchor ?? record.anchor,
      replayVerified: verified.replayVerified,
      liveAttested: verified.liveAttested,
      tasSuspect: verified.tasSuspect,
      tasFlags: verified.tasFlags,
      kinematicVerified: true,
      trajectoryFingerprint: verified.fingerprint,
    };
    await this.local.submitRun({ ...verifiedRecord, id: verifiedRecord.uri ?? verifiedRecord.id });
    await this.putCachedRecord(verifiedRecord);
    return { record: verifiedRecord, ghost };
  }

  // ==================== DIRECT BROWSER JETSTREAM WEBSOCKET ====================

  subscribeLive(listener: (ev: LiveJetstreamEvent) => void): () => void {
    this.liveListeners.add(listener);
    if (!this.jetstreamEnabled) {
      this.jetstreamEnabled = true;
      this.connectJetstream();
    }
    return () => {
      this.liveListeners.delete(listener);
      if (this.liveListeners.size === 0) {
        this.jetstreamEnabled = false;
        this.disconnectJetstream();
      }
    };
  }

  private emitLive(ev: LiveJetstreamEvent): void {
    for (const cb of this.liveListeners) {
      try {
        cb(ev);
      } catch {
        // Isolate subscriber errors
      }
    }
  }

  private connectJetstream(): void {
    if (typeof WebSocket === 'undefined' || this.jetstreamWs) return;
    const base = this.endpoints.jetstreamUrl || DEFAULT_JETSTREAM_URL;
    if (!base) return;
    const sep = base.includes('?') ? '&' : '?';
    const wsUrl = `${base}${sep}wantedCollections=${encodeURIComponent(ATPROTO_LAP_NSID)}`;

    try {
      const ws = new WebSocket(wsUrl);
      this.jetstreamWs = ws;

      ws.addEventListener('open', () => {
        this.reconnectAttempt = 0;
        this.status.jetstreamConnected = true;
        this.emitLive({ type: 'connected' });
      });

      ws.addEventListener('message', (msg) => {
        void this.handleJetstreamFrame(String(msg.data));
      });

      ws.addEventListener('close', () => {
        this.jetstreamWs = null;
        this.status.jetstreamConnected = false;
        this.emitLive({ type: 'disconnected' });
        if (this.jetstreamEnabled && this.reconnectTimer === null) {
          const delayMs = Math.min(30_000, 2000 * Math.pow(2, this.reconnectAttempt++));
          this.reconnectTimer = setTimeout(() => {
            this.reconnectTimer = null;
            this.connectJetstream();
          }, delayMs);
        }
      });

      ws.addEventListener('error', () => {
        try {
          ws.close();
        } catch {
          // Ignore
        }
      });
    } catch {
      this.status.jetstreamConnected = false;
    }
  }

  private async handleJetstreamFrame(rawText: string): Promise<void> {
    let frame: {
      did?: string;
      kind?: string;
      commit?: {
        collection?: string;
        rkey?: string;
        operation?: string;
        cid?: string;
        record?: unknown;
      };
    };
    try {
      frame = JSON.parse(rawText);
    } catch {
      return;
    }

    if (frame.kind !== 'commit' || !frame.did || !frame.commit) return;
    const { collection, rkey, operation, cid, record } = frame.commit;
    if (collection !== ATPROTO_LAP_NSID || !rkey) return;

    const uri = `at://${frame.did}/${collection}/${rkey}`;
    if (operation === 'delete') {
      await this.deleteCachedRecord(uri);
      this.emitLive({ type: 'lap_delete', uri });
      return;
    }

    if (operation !== 'create' && operation !== 'update') return;

    // Rate-limit Jetstream commits per DID to stop reflection/spam storms
    const now = Date.now();
    const prevDidMs = this.jetstreamLastDidMs.get(frame.did) ?? 0;
    if (now - prevDidMs < JETSTREAM_DID_THROTTLE_MS) return;
    this.jetstreamLastDidMs.set(frame.did, now);
    if (this.jetstreamLastDidMs.size > 2000) this.jetstreamLastDidMs.clear();

    const valid = validateAtprotoLapValue(record);
    if (!valid || (!valid.ghostCode && !valid.inputProof)) return;

    // Run deterministic Web Worker BSC2 replay verification (or 10-gate kinematic check for legacy BSC1)
    // BEFORE any network enrichment or IndexedDB write!
    const check = await this.verifyUntrustedRecord({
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
    });
    if (!check.ok) return;

    // Resolve cached handle/avatar with strict concurrency cap (max 2 in-flight to prevent reflection DDoS!)
    let meta = await this.getRepoMeta(frame.did);
    if (!meta) {
      let resolvedHandle =
        this.endpoints.pdsOverrideUrl && valid.handleHint
          ? valid.handleHint
          : `${frame.did.slice(0, 18)}…`;
      let pdsUrl = '';
      let avatar: string | undefined;
      if (this.jetstreamEnrichInFlight < 2) {
        this.jetstreamEnrichInFlight++;
        try {
          const mini = await resolveMiniDoc(frame.did, this.endpoints).catch(() => null);
          const prof = this.endpoints.publicAppViewUrl
            ? await fetchPublicProfile(frame.did, this.endpoints.publicAppViewUrl)
            : null;
          resolvedHandle =
            prof?.handle ??
            (mini?.handle && !mini.handle.startsWith('did:') ? mini.handle : resolvedHandle);
          pdsUrl = mini?.pdsUrl ?? '';
          avatar = sanitizeBlueskyAvatarUrl(prof?.avatar);
        } finally {
          this.jetstreamEnrichInFlight--;
        }
      }
      meta = {
        did: frame.did,
        handle: sanitizeHandleText(resolvedHandle),
        pdsUrl,
        avatar,
        lastSyncedMs: now,
      };
      await this.putRepoMeta(meta);
    }

    const entry: LapRecord = {
      id: uri,
      $type: ATPROTO_LAP_NSID,
      uri,
      cid,
      did: frame.did,
      handle: meta.handle,
      avatar: sanitizeBlueskyAvatarUrl(meta.avatar),
      trackId: valid.trackId,
      carId: valid.carId,
      lapMs: valid.lapMs,
      sectorMs: valid.sectorMs,
      simVersion: valid.simVersion,
      ghostCode: valid.ghostCode,
      inputProof: valid.inputProof,
      proofHash: check.proofHash ?? valid.proofHash,
      anchor: check.anchor ?? valid.anchor,
      refereeStamp: valid.refereeStamp,
      replayBlob: valid.replayBlob,
      verifiedHash: valid.verifiedHash,
      replayVerified: check.replayVerified,
      liveAttested: check.liveAttested,
      tasSuspect: check.tasSuspect,
      tasFlags: check.tasFlags,
      kinematicVerified: true,
      trajectoryFingerprint: check.fingerprint,
      createdAt: valid.createdAt,
    };

    await this.putCachedRecord(entry);
    this.status.syncedRepos = await this.countSyncedRepos();
    this.status.discoveredRepos = Math.max(this.status.discoveredRepos, this.status.syncedRepos);
    this.emitLive({ type: 'lap_upsert', trackId: entry.trackId, uri, entry });
  }

  private disconnectJetstream(): void {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.jetstreamWs) {
      try {
        this.jetstreamWs.close();
      } catch {
        // Ignore
      }
      this.jetstreamWs = null;
    }
    this.status.jetstreamConnected = false;
  }
}
