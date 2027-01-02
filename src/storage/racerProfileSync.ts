import { resolveMiniDoc, type AtprotoEndpoints } from '@mike10010100/skygame-atproto/client';
import {
  isSafePdsUrl,
  readJsonBounded,
  stripTrailingSlashes,
} from '@mike10010100/skygame-atproto/primitives';
import { ATPROTO_PROFILE_NSID, sanitizeDriverProfile, type DriverProfile } from './racerProfile';

export interface LiveryPreset {
  id: string;
  label: string;
  primary: string;
  secondary: string;
  accent: string;
}

export const LIVERY_PRESETS: readonly LiveryPreset[] = [
  {
    id: 'skyline-cyan',
    label: 'SKYLINE',
    primary: '#00a8ff',
    secondary: '#f8fafc',
    accent: '#ffd43b',
  },
  {
    id: 'outrun-sunset',
    label: 'OUTRUN',
    primary: '#ff2e63',
    secondary: '#1d1438',
    accent: '#ffbe0b',
  },
  {
    id: 'neotokyo-cyber',
    label: 'CYBER',
    primary: '#111827',
    secondary: '#00f5ff',
    accent: '#ff2a85',
  },
  {
    id: 'monaco-gold',
    label: 'MONACO',
    primary: '#121826',
    secondary: '#f8fafc',
    accent: '#f59e0b',
  },
  {
    id: 'emerald-rally',
    label: 'RALLY',
    primary: '#059669',
    secondary: '#f0fdf4',
    accent: '#facc15',
  },
  {
    id: 'scuderia-crimson',
    label: 'CRIMSON',
    primary: '#dc2626',
    secondary: '#ffffff',
    accent: '#fbbf24',
  },
  {
    id: 'sakura-turbo',
    label: 'SAKURA',
    primary: '#f472b6',
    secondary: '#fff1f2',
    accent: '#38bdf8',
  },
  {
    id: 'midnight-carbon',
    label: 'CARBON',
    primary: '#1e293b',
    secondary: '#475569',
    accent: '#34d399',
  },
];

export function mergeDriverProfiles(local: DriverProfile, remote: DriverProfile): DriverProfile {
  const localTs = local.updatedAt ? Date.parse(local.updatedAt) : 0;
  const remoteTs = remote.updatedAt ? Date.parse(remote.updatedAt) : 0;
  const remoteWins = remoteTs >= localTs && remoteTs > 0;
  const primary = remoteWins ? remote : local;
  const secondary = remoteWins ? local : remote;
  return {
    version: 1,
    carNumber: primary.carNumber,
    tagline: primary.tagline || secondary.tagline,
    ...(primary.favoriteCarId || secondary.favoriteCarId
      ? { favoriteCarId: primary.favoriteCarId ?? secondary.favoriteCarId }
      : {}),
    customLiveries: {
      ...secondary.customLiveries,
      ...primary.customLiveries,
    },
    updatedAt: primary.updatedAt || secondary.updatedAt || new Date().toISOString(),
  };
}

/**
 * Fetch a driver's sovereign `com.mike10010100.blueskycircuit.profile` via `listRecords?limit=1`
 * (returns HTTP 200 `{ records: [] }` with zero 404 console noise when no profile exists yet).
 */
export async function fetchDriverProfileByDid(
  did: string,
  endpoints?: AtprotoEndpoints,
): Promise<DriverProfile | null> {
  if (!did.startsWith('did:')) return null;
  try {
    const pdsUrl = endpoints?.pdsOverrideUrl
      ? stripTrailingSlashes(endpoints.pdsOverrideUrl)
      : stripTrailingSlashes((await resolveMiniDoc(did, endpoints)).pdsUrl);
    if (!isSafePdsUrl(pdsUrl, Boolean(endpoints?.pdsOverrideUrl))) return null;
    const qs = new URLSearchParams({
      repo: did,
      collection: ATPROTO_PROFILE_NSID,
      limit: '1',
    });
    const res = await fetch(`${pdsUrl}/xrpc/com.atproto.repo.listRecords?${qs.toString()}`, {
      signal: AbortSignal.timeout(4500),
    });
    if (!res.ok) return null;
    const body = await readJsonBounded<{ records?: Array<{ value?: unknown }> }>(
      res,
      128 * 1024,
      'PDS profile response exceeded safety cap',
    );
    const val = body.records?.[0]?.value;
    return val && typeof val === 'object' ? sanitizeDriverProfile(val) : null;
  } catch {
    return null;
  }
}
