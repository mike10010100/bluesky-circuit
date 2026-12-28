import type {
  AtprotoRecordAdapter,
  SkyMatchEndpoints,
  SkyMatchIdentity,
} from '@mike10010100/skymatch';
import {
  type AtprotoAuthManager,
  type AtprotoEndpoints,
  DEFAULT_PUBLIC_APPVIEW,
  fetchUserFollowDids,
  fetchUserFollowerDids,
} from '../storage/atprotoAuth';

const SOCIAL_CACHE_TTL_MS = 90_000;

interface CachedDidSet {
  did: string;
  fetchedAtMs: number;
  set: Set<string>;
}

/**
 * Convert Blue Sky Circuit's ATProto endpoint config into `@mike10010100/skymatch` endpoints.
 * Automatically enables `allowLocalPds` when a local `pdsOverrideUrl` is injected for E2E tests.
 */
export function toSkyMatchEndpoints(
  endpoints?: AtprotoEndpoints,
  iceServers?: RTCIceServer[],
): SkyMatchEndpoints {
  const allowLocalPds = Boolean(
    endpoints?.pdsOverrideUrl &&
    /^https?:\/\/(?:127\.0\.0\.1|localhost)/i.test(endpoints.pdsOverrideUrl),
  );
  return {
    relayUrl: endpoints?.relayUrl,
    slingshotUrl: endpoints?.slingshotUrl,
    jetstreamUrl: endpoints?.jetstreamUrl,
    publicAppViewUrl: endpoints?.publicAppViewUrl,
    plcDirectoryUrl: endpoints?.plcDirectoryUrl,
    pdsOverrideUrl: endpoints?.pdsOverrideUrl,
    allowLocalPds,
    iceServers,
  };
}

/**
 * Bridge Blue Sky Circuit's zero-custody `AtprotoAuthManager` directly into `@mike10010100/skymatch`'s
 * `AtprotoRecordAdapter` with TTL-cached follow, follower, and blocklist sets for Server Browser
 * ranking and host-side social visibility enforcement (`public` | `followers` | `mutuals` | `unlisted`).
 */
export function createSkyMatchRecordAdapter(
  auth: AtprotoAuthManager,
  endpoints?: AtprotoEndpoints,
): AtprotoRecordAdapter {
  let followCache: CachedDidSet | null = null;
  let followerCache: CachedDidSet | null = null;
  let blockCache: CachedDidSet | null = null;

  const appViewUrl = endpoints?.publicAppViewUrl ?? DEFAULT_PUBLIC_APPVIEW;

  const loadCachedSet = async (
    current: CachedDidSet | null,
    did: string,
    loader: () => Promise<string[]>,
  ): Promise<CachedDidSet> => {
    const now = Date.now();
    if (current && current.did === did && now - current.fetchedAtMs < SOCIAL_CACHE_TTL_MS) {
      return current;
    }
    const items = await loader().catch(() => []);
    return { did, fetchedAtMs: now, set: new Set(items) };
  };

  return {
    getIdentity(): SkyMatchIdentity | null {
      const sess = auth.getSession();
      if (!sess) return null;
      return {
        did: sess.did,
        handle: sess.handle,
        displayName: sess.displayName,
        avatar: sess.avatar,
        pdsUrl: sess.pdsUrl,
      };
    },

    createRecord(collection: string, record: Record<string, unknown>) {
      return auth.createCustomRecord(collection, record);
    },

    putRecord(collection: string, rkey: string, record: Record<string, unknown>) {
      return auth.putCustomRecord(collection, rkey, record);
    },

    deleteRecord(collection: string, rkey: string) {
      return auth.deleteCustomRecord(collection, rkey);
    },

    async getFollowDids(): Promise<Set<string>> {
      const sess = auth.getSession();
      if (!sess || !appViewUrl) return new Set();
      followCache = await loadCachedSet(followCache, sess.did, () =>
        fetchUserFollowDids(sess.did, 400, appViewUrl),
      );
      return followCache.set;
    },

    async getFollowerDids(): Promise<Set<string>> {
      const sess = auth.getSession();
      if (!sess || !appViewUrl) return new Set();
      followerCache = await loadCachedSet(followerCache, sess.did, () =>
        fetchUserFollowerDids(sess.did, 600, appViewUrl),
      );
      return followerCache.set;
    },

    async getBlockedDids(): Promise<Set<string>> {
      const sess = auth.getSession();
      if (!sess) return new Set();
      blockCache = await loadCachedSet(blockCache, sess.did, () => auth.fetchBlockedDids(400));
      return blockCache.set;
    },
  };
}
