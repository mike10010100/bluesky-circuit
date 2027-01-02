import { registerDynamicTrack } from '../sim/ghostVerifier';
import type { TrackDefinition } from '../sim/types';
import {
  AtprotoAuthManager,
  DEFAULT_RELAY_URL,
  fetchAtUriCustomTrack,
  fetchUserFollowDids,
  listGlobalCollectionDids,
  listRepoCustomTracks,
  resolveMiniDoc,
  type AtprotoEndpoints,
} from './atprotoAuth';
import {
  ATPROTO_TRACK_NSID,
  decodeTrackCode,
  extractTrackTargetFromInput,
  loadSavedCustomTracks,
  removeCustomTrack,
  upsertCustomTrack,
} from './customTracks';

export interface CommunityTrackSyncStatus {
  syncing: boolean;
  discoveredAuthors: number;
  communityCount: number;
  lastSyncMs: number | null;
  error: string | null;
}

/**
 * 100% Pure Client-Side Community Track Hub:
 * - Unifies locally forged/imported custom tracks + Bluesky PDS community tracks
 * - Discovers creators via Bluesky's public Relay (`com.atproto.sync.listReposByCollection`)
 * - Strictly validates every downloaded custom track geometry & stunt features before registering
 * - Bounded concurrency (max 6 PDS fetches) & per-origin 429 cooldown
 */
export class CommunityTrackHub {
  private readonly auth: AtprotoAuthManager;
  private endpoints: AtprotoEndpoints;
  private communityTracks = new Map<string, TrackDefinition>(); // keyed by track.id
  private pdsCooldowns = new Map<string, number>();
  private status: CommunityTrackSyncStatus = {
    syncing: false,
    discoveredAuthors: 0,
    communityCount: 0,
    lastSyncMs: null,
    error: null,
  };

  constructor(auth: AtprotoAuthManager, endpoints?: AtprotoEndpoints) {
    this.auth = auth;
    this.endpoints = {
      relayUrl: endpoints?.relayUrl ?? DEFAULT_RELAY_URL,
      ...endpoints,
    };
    // Ensure saved local custom tracks are registered into ghostVerifier immediately on boot
    loadSavedCustomTracks();
  }

  setEndpoints(endpoints: AtprotoEndpoints): void {
    this.endpoints = { ...this.endpoints, ...endpoints };
  }

  getStatus(): CommunityTrackSyncStatus {
    return { ...this.status, communityCount: this.communityTracks.size };
  }

  /**
   * Returns all available custom tracks (locally saved/forged + discovered community PDS tracks),
   * deduplicated cleanly by content-addressed `track.id` (preferring entries with AT-URI & author metadata).
   */
  getAllCustomTracks(): TrackDefinition[] {
    const merged = new Map<string, TrackDefinition>();
    for (const t of this.communityTracks.values()) {
      merged.set(t.id, t);
    }
    for (const local of loadSavedCustomTracks()) {
      const existing = merged.get(local.id);
      if (existing) {
        merged.set(local.id, {
          ...existing,
          ...local,
          atUri: local.atUri ?? existing.atUri,
          authorHandle: local.authorHandle ?? existing.authorHandle,
          authorDid: local.authorDid ?? existing.authorDid,
        });
      } else {
        merged.set(local.id, local);
      }
    }
    return Array.from(merged.values()).sort((a, b) =>
      (b.createdAt ?? '').localeCompare(a.createdAt ?? ''),
    );
  }

  saveLocalTrack(track: TrackDefinition): TrackDefinition[] {
    return upsertCustomTrack(track);
  }

  deleteLocalTrack(trackId: string): TrackDefinition[] {
    this.communityTracks.delete(trackId);
    return removeCustomTrack(trackId);
  }

  /**
   * Import any custom track from a `BSCT1:...` code, `at://...` AT-URI, or `#track=...` share URL.
   */
  async importTrackFromInput(rawInput: string): Promise<TrackDefinition> {
    const target = extractTrackTargetFromInput(rawInput);
    if (!target) {
      throw new Error('Paste a BSCT1:... track code, at://... URI, or #track=... share link');
    }
    const track =
      target.kind === 'code'
        ? await decodeTrackCode(target.value)
        : await fetchAtUriCustomTrack(target.value, this.endpoints);
    upsertCustomTrack(track);
    if (track.atUri) {
      this.communityTracks.set(track.id, track);
    }
    return track;
  }

  /**
   * Publish a validated custom track directly to the signed-in user's Bluesky PDS and cache locally.
   */
  async publishTrackToPds(
    track: TrackDefinition,
  ): Promise<{ uri: string; cid: string; track: TrackDefinition }> {
    const res = await this.auth.publishCustomTrack(track);
    upsertCustomTrack(res.track);
    this.communityTracks.set(res.track.id, res.track);
    return res;
  }

  private buildAuthorQueue(
    sessionDid: string | undefined,
    priorityDids: string[],
    relayDids: string[],
  ): string[] {
    const seen = new Set<string>();
    const queue: string[] = [];
    const relaySet = new Set(relayDids);
    const add = (did: string) => {
      if (seen.has(did)) return;
      seen.add(did);
      queue.push(did);
    };
    if (sessionDid) add(sessionDid);
    for (const d of priorityDids) {
      if (relaySet.has(d)) add(d);
    }
    for (const d of relayDids) add(d);
    return queue;
  }

  /**
   * Discover & sync community stunt tracks directly from sovereign Bluesky PDSes via Relay!
   */
  async syncCommunityTracks(maxAuthors = 24): Promise<CommunityTrackSyncStatus> {
    if (this.status.syncing) return this.getStatus();
    this.status.syncing = true;
    this.status.error = null;

    try {
      const priorityDids: string[] = [];
      const session = this.auth.getSession();
      if (session?.did) {
        priorityDids.push(session.did);
        const follows = await fetchUserFollowDids(
          session.did,
          80,
          this.endpoints.publicAppViewUrl,
        ).catch(() => []);
        priorityDids.push(...follows);
      }

      const relayPage = await listGlobalCollectionDids({
        collection: ATPROTO_TRACK_NSID,
        relayUrl: this.endpoints.relayUrl,
        limit: 120,
      }).catch(() => ({ dids: [] as string[] }));

      const queue = this.buildAuthorQueue(session?.did, priorityDids, relayPage.dids);

      this.status.discoveredAuthors = queue.length;
      const batch = queue.slice(0, maxAuthors);
      const now = Date.now();
      const concurrency = 6;
      let cursor = 0;

      const worker = async () => {
        while (cursor < batch.length) {
          const did = batch[cursor++];
          try {
            const mini = await resolveMiniDoc(did, this.endpoints);
            const origin = new URL(mini.pdsUrl).origin;
            if ((this.pdsCooldowns.get(origin) ?? 0) > now) continue;

            const { tracks, rateLimited } = await listRepoCustomTracks(
              did,
              mini.pdsUrl,
              mini.handle,
              15,
              { allowLocalPds: Boolean(this.endpoints.pdsOverrideUrl) },
            );
            if (rateLimited) {
              this.pdsCooldowns.set(origin, Date.now() + 5 * 60 * 1000);
              continue;
            }
            for (const tr of tracks) {
              registerDynamicTrack(tr);
              this.communityTracks.set(tr.id, tr);
            }
          } catch {
            // Skip unreachable PDS gracefully
          }
        }
      };

      await Promise.all(
        Array.from({ length: Math.min(concurrency, Math.max(1, batch.length)) }, worker),
      );
      this.status.lastSyncMs = Date.now();
    } catch (err) {
      this.status.error = err instanceof Error ? err.message : 'Community sync failed';
    } finally {
      this.status.syncing = false;
    }

    return this.getStatus();
  }
}
