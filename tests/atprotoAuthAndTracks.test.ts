import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { getCanonicalTrack } from '../src/sim/ghostVerifier';
import { SIM_VERSION, type TrackDefinition } from '../src/sim/types';
import {
  ATPROTO_LOBBY_NSID,
  AtprotoAuthManager,
  buildBlueskyChallengePost,
  buildBlueskyIntentUrl,
  buildBlueskyRaceInvitePost,
  DEFAULT_PLC_DIRECTORY,
  DEFAULT_PUBLIC_APPVIEW,
  DEFAULT_RELAY_URL,
  DEFAULT_SLINGSHOT_URL,
  fetchAtUriCustomTrack,
  fetchAtUriLapRecord,
  fetchAtUriRecord,
  fetchPublicProfile,
  fetchUserFollowDids,
  isSafePdsUrl,
  listGlobalCollectionDids,
  listGlobalPlayerDids,
  listRepoCustomTracks,
  listRepoLapRecords,
  normalizeHandle,
  parseAtUri,
  resolveDidToPds,
  resolveHandleToDid,
  resolveMiniDoc,
  sanitizeBlueskyAvatarUrl,
  sanitizeHandleText,
  validateAtprotoLapValue,
} from '../src/storage/atprotoAuth';
import { CommunityTrackHub } from '../src/storage/atprotoTracks';
import {
  ATPROTO_TRACK_NSID,
  buildTrackShareUrl,
  encodeTrackCode,
  loadSavedCustomTracks,
  removeCustomTrack,
  validateAndBuildCustomTrack,
} from '../src/storage/customTracks';
import { TRACK_FORGE_TEMPLATES } from '../src/storage/trackForgeTemplates';
import { ATPROTO_LAP_NSID } from '../src/storage/leaderboard';

const APP_PASS_SESSION_KEY = 'bsc_atproto_pds_session_v1';
const VALID_PROOF_HASH = `sha256-${'a1b2c3d4'.repeat(8)}`;
const VALID_AVATAR = 'https://cdn.bsky.app/img/avatar/plain/did:plc:alice123/bafkreiabc@jpeg';

type FetchHandler = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

function createMemoryStorage(): Storage {
  const store = new Map<string, string>();
  return {
    get length(): number {
      return store.size;
    },
    clear(): void {
      store.clear();
    },
    getItem(key: string): string | null {
      return store.has(key) ? (store.get(key) ?? null) : null;
    },
    key(index: number): string | null {
      return Array.from(store.keys())[index] ?? null;
    },
    removeItem(key: string): void {
      store.delete(key);
    },
    setItem(key: string, value: string): void {
      store.set(key, value);
    },
  };
}

function urlOf(input: string | URL | Request): string {
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.href;
  return input.url;
}

function parseJsonBody(init?: RequestInit): Record<string, unknown> {
  if (typeof init?.body !== 'string') {
    throw new Error('Expected JSON string request body');
  }
  return JSON.parse(init.body) as Record<string, unknown>;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function stubFetch(handler: FetchHandler) {
  const fn = vi.fn<FetchHandler>(handler);
  vi.stubGlobal('fetch', fn);
  return fn;
}

function buildValidCustomTrack(
  name: string,
  offsetX = 0,
  extra?: Partial<TrackDefinition>,
): TrackDefinition {
  const baseDraft = TRACK_FORGE_TEMPLATES[5].draft;
  const controlPoints = baseDraft.controlPoints.map((pt) => ({
    x: pt.x + offsetX,
    y: pt.y,
    z: pt.z,
    width: pt.width,
    bank: pt.bank,
    ...(pt.loopRadius !== undefined ? { loopRadius: pt.loopRadius } : {}),
  }));
  const res = validateAndBuildCustomTrack({
    ...baseDraft,
    name,
    location: 'TEST LAB',
    tagline: `Forged ${name}`,
    controlPoints,
    createdAt: extra?.createdAt ?? '2026-12-25T12:00:00.000Z',
    authorDid: extra?.authorDid,
    authorHandle: extra?.authorHandle,
    atUri: extra?.atUri,
  });
  if (!res.ok || !res.track) {
    throw new Error(`Expected valid custom track fixture: ${res.issues.join(', ')}`);
  }
  return res.track;
}

function trackToRawRecord(
  tr: TrackDefinition,
  createdAt = tr.createdAt ?? '2026-12-25T12:00:00.000Z',
) {
  return {
    $type: ATPROTO_TRACK_NSID,
    version: 1,
    trackId: tr.id,
    name: tr.name,
    location: tr.location,
    tagline: tr.tagline,
    theme: tr.theme,
    surface: tr.surface,
    laps: tr.laps,
    defaultWidth: tr.defaultWidth,
    wallOffset: tr.wallOffset,
    seed: tr.seed,
    controlPoints: tr.controlPoints,
    stuntFeatures: tr.stuntFeatures,
    createdAt,
  };
}

function decodeFacetSlice(text: string, byteStart: number, byteEnd: number): string {
  const bytes = new TextEncoder().encode(text);
  return new TextDecoder().decode(bytes.subarray(byteStart, byteEnd));
}

function makeSignedInAuth(
  session: {
    did?: string;
    handle?: string;
    displayName?: string;
    avatar?: string;
    pdsUrl?: string;
    accessJwt?: string;
    refreshJwt?: string;
  } = {},
): Promise<AtprotoAuthManager> {
  const local = createMemoryStorage();
  const sess = createMemoryStorage();
  vi.stubGlobal('localStorage', local);
  vi.stubGlobal('sessionStorage', sess);
  local.setItem(
    APP_PASS_SESSION_KEY,
    JSON.stringify({
      did: session.did ?? 'did:plc:alice1234567890abcd',
      handle: session.handle ?? 'alice.bsky.social',
      displayName: session.displayName ?? 'Alice Racer',
      avatar: session.avatar ?? VALID_AVATAR,
      pdsUrl: session.pdsUrl ?? 'https://pds.alice.example',
      accessJwt: session.accessJwt ?? 'jwt-access-1',
      refreshJwt: session.refreshJwt ?? 'jwt-refresh-1',
    }),
  );
  const auth = new AtprotoAuthManager({ publicAppViewUrl: '' });
  return auth.init().then(() => auth);
}

let trackFixtureA: TrackDefinition;
let trackFixtureB: TrackDefinition;
let trackFixtureC: TrackDefinition;

beforeAll(() => {
  trackFixtureA = buildValidCustomTrack('OLDER RING', 0, {
    createdAt: '2026-12-20T00:00:00.000Z',
  });
  trackFixtureB = buildValidCustomTrack('NEWER RING', 40, {
    createdAt: '2026-12-25T00:00:00.000Z',
  });
  trackFixtureC = buildValidCustomTrack('SLINGSHOT BAY', 15, {
    createdAt: '2026-12-24T00:00:00.000Z',
  });
});

afterEach(() => {
  const ids = loadSavedCustomTracks().map((t) => t.id);
  for (const id of ids) {
    removeCustomTrack(id);
  }
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('atprotoAuth pure helpers & validation', () => {
  it('normalizeHandle normalizes @prefixes, single labels, custom domains, DIDs, and blanks', () => {
    expect(normalizeHandle('  @Alice  ')).toBe('alice.bsky.social');
    expect(normalizeHandle('@@@Bob')).toBe('bob.bsky.social');
    expect(normalizeHandle('@Mike10010100.COM')).toBe('mike10010100.com');
    expect(normalizeHandle('did:plc:AbC123XYZ')).toBe('did:plc:abc123xyz');
    expect(normalizeHandle('did:web:Example.ORG')).toBe('did:web:example.org');
    expect(normalizeHandle('   ')).toBe('');
    expect(normalizeHandle('@@@')).toBe('');
  });

  it('sanitizeHandleText and sanitizeBlueskyAvatarUrl neutralize control/bidi chars and untrusted URLs', () => {
    const dirty = `  \u202e\u0007alice\u2066.bsky.social\u001f  `;
    expect(sanitizeHandleText(dirty)).toBe('alice.bsky.social');
    expect(sanitizeHandleText('a'.repeat(100))).toHaveLength(64);

    expect(sanitizeBlueskyAvatarUrl(VALID_AVATAR)).toBe(VALID_AVATAR);
    expect(sanitizeBlueskyAvatarUrl('http://cdn.bsky.app/img/a.jpg')).toBeUndefined();
    expect(sanitizeBlueskyAvatarUrl('https://evil.example/tracker.png')).toBeUndefined();
    expect(sanitizeBlueskyAvatarUrl('javascript:alert(1)')).toBeUndefined();
    expect(sanitizeBlueskyAvatarUrl('not-a-url')).toBeUndefined();
    expect(sanitizeBlueskyAvatarUrl(null)).toBeUndefined();
    expect(sanitizeBlueskyAvatarUrl(undefined)).toBeUndefined();
  });

  it('parseAtUri parses valid AT-URIs and rejects malformed prefixes or segments', () => {
    expect(parseAtUri(`  at://did:plc:abc123/${ATPROTO_LAP_NSID}/3ltest99  `)).toEqual({
      did: 'did:plc:abc123',
      collection: ATPROTO_LAP_NSID,
      rkey: '3ltest99',
    });
    expect(parseAtUri(`at://did:web:racing.example/${ATPROTO_TRACK_NSID}/trk1`)).toEqual({
      did: 'did:web:racing.example',
      collection: ATPROTO_TRACK_NSID,
      rkey: 'trk1',
    });

    expect(() => parseAtUri('https://bsky.social/did:plc:abc/col/rkey')).toThrow(/at:\/\//);
    expect(() => parseAtUri('at://alice.bsky.social/col/rkey')).toThrow(/Malformed AT-URI/);
    expect(() => parseAtUri('at://did:plc:abc/col')).toThrow(/Malformed AT-URI/);
    expect(() => parseAtUri('at://did:plc:abc/col/rkey/extra')).toThrow(/Malformed AT-URI/);
    expect(() => parseAtUri('at://did:plc:abc//rkey')).toThrow(/Malformed AT-URI/);
    expect(() => parseAtUri('at://did:plc:abc/col/')).toThrow(/Malformed AT-URI/);
  });

  it('isSafePdsUrl enforces SSRF protections and supports allowLocalOverride', () => {
    const blockedPublic = [
      'http://bsky.social',
      'ftp://bsky.social',
      'javascript:alert(1)',
      'not a url',
      'https://localhost',
      'https://localhost:8443',
      'https://127.0.0.1',
      'https://127.42.0.1:443',
      'https://10.0.0.1',
      'https://10.255.255.254',
      'https://192.168.1.1',
      'https://192.168.0.50',
      'https://169.254.169.254',
      'https://0.0.0.0',
      'https://172.16.0.1',
      'https://172.24.10.2',
      'https://172.31.255.254',
      'https://[::1]',
      'https://[::1]:3000',
      'https://home.local',
      'https://pds.internal',
    ];
    for (const url of blockedPublic) {
      expect(isSafePdsUrl(url), `expected blocked: ${url}`).toBe(false);
    }

    const allowedPublic = [
      'https://bsky.social',
      'https://pds.mike10010100.com',
      'https://mushroom.us-east.host.bsky.network',
      'https://172.15.0.1',
      'https://172.32.0.1',
    ];
    for (const url of allowedPublic) {
      expect(isSafePdsUrl(url), `expected allowed: ${url}`).toBe(true);
    }

    expect(isSafePdsUrl('http://127.0.0.1:4000', true)).toBe(true);
    expect(isSafePdsUrl('http://localhost:3000', true)).toBe(true);
    expect(isSafePdsUrl('https://192.168.1.5:8443', true)).toBe(true);
    expect(isSafePdsUrl('ftp://127.0.0.1:21', true)).toBe(false);
    expect(isSafePdsUrl('file:///etc/passwd', true)).toBe(false);
  });

  it('validateAtprotoLapValue accepts minimal and full valid lap records and rejects invalid fields', () => {
    const minimal = validateAtprotoLapValue({
      trackId: 'riviera-sunway',
      carId: 'vectra-f94',
      lapMs: 25432.6,
      simVersion: SIM_VERSION,
    });
    expect(minimal).toEqual({
      trackId: 'riviera-sunway',
      carId: 'vectra-f94',
      lapMs: 25433,
      sectorMs: [],
      simVersion: SIM_VERSION,
      ghostCode: undefined,
      inputProof: undefined,
      proofHash: undefined,
      anchor: undefined,
      refereeStamp: undefined,
      replayBlob: undefined,
      verifiedHash: undefined,
      handleHint: undefined,
      createdAt: new Date(0).toISOString(),
    });

    const fullDrand = validateAtprotoLapValue({
      trackId: 'riviera-sunway',
      carId: 'vectra-f94',
      lapMs: 26000,
      sectorMs: [6400.2, 12900.7, 19500.1],
      simVersion: SIM_VERSION,
      ghostCode: 'BSC1:abcDEF_0123-xyz',
      inputProof: 'BSC2:ProofPayload_09-az',
      proofHash: VALID_PROOF_HASH,
      anchor: 'drand:991234:0123456789abcdef',
      refereeStamp: 'BSCS1:eyJ2IjoxfQ.c2ln',
      replayBlob: { $type: 'blob', size: 123 },
      verifiedHash: 'v1-abc123',
      handle: '  \u202ealice.bsky.social  ',
      createdAt: '2026-12-25T10:00:00.000Z',
    });
    expect(fullDrand).not.toBeNull();
    expect(fullDrand?.sectorMs).toEqual([6400, 12901, 19500]);
    expect(fullDrand?.handleHint).toBe('alice.bsky.social');
    expect(fullDrand?.anchor).toBe('drand:991234:0123456789abcdef');
    expect(fullDrand?.refereeStamp).toBe('BSCS1:eyJ2IjoxfQ.c2ln');
    expect(fullDrand?.replayBlob).toEqual({ $type: 'blob', size: 123 });

    const fullRefereeAnchor = validateAtprotoLapValue({
      trackId: 'riviera-sunway',
      carId: 'vectra-f94',
      lapMs: 26000,
      simVersion: '0.3.0',
      anchor: 'referee:abcdef0123456789abcdef01',
    });
    expect(fullRefereeAnchor?.anchor).toBe('referee:abcdef0123456789abcdef01');

    const base = {
      trackId: 'riviera-sunway',
      carId: 'vectra-f94',
      lapMs: 26000,
      sectorMs: [6400, 12900, 19500],
      simVersion: SIM_VERSION,
      ghostCode: 'BSC1:abc123',
    };

    expect(validateAtprotoLapValue(null)).toBeNull();
    expect(validateAtprotoLapValue('string')).toBeNull();
    expect(validateAtprotoLapValue({ ...base, trackId: 'nonexistent-track' })).toBeNull();
    expect(validateAtprotoLapValue({ ...base, trackId: 'bad/slug' })).toBeNull();
    expect(validateAtprotoLapValue({ ...base, carId: 'nonexistent-car' })).toBeNull();
    expect(validateAtprotoLapValue({ ...base, simVersion: '9.9.9' })).toBeNull();
    expect(validateAtprotoLapValue({ ...base, simVersion: '' })).toBeNull();
    expect(validateAtprotoLapValue({ ...base, lapMs: 4999 })).toBeNull();
    expect(validateAtprotoLapValue({ ...base, lapMs: 600_001 })).toBeNull();
    expect(validateAtprotoLapValue({ ...base, lapMs: Number.NaN })).toBeNull();
    expect(validateAtprotoLapValue({ ...base, lapMs: '26000' })).toBeNull();

    expect(validateAtprotoLapValue({ ...base, sectorMs: Array(11).fill(1000) })).toBeNull();
    expect(validateAtprotoLapValue({ ...base, sectorMs: [499, 10000, 18000] })).toBeNull();
    expect(validateAtprotoLapValue({ ...base, sectorMs: [6000, 12000, 300_001] })).toBeNull();
    expect(validateAtprotoLapValue({ ...base, sectorMs: [6000, '12000', 18000] })).toBeNull();
    expect(validateAtprotoLapValue({ ...base, sectorMs: [12000, 12000, 18000] })).toBeNull();
    expect(validateAtprotoLapValue({ ...base, sectorMs: [15000, 12000, 18000] })).toBeNull();
    expect(validateAtprotoLapValue({ ...base, sectorMs: [6000, 12000, 26000] })).toBeNull();

    expect(validateAtprotoLapValue({ ...base, ghostCode: 'BAD:abc' })).toBeNull();
    expect(validateAtprotoLapValue({ ...base, ghostCode: 'BSC1:' })).toBeNull();
    expect(validateAtprotoLapValue({ ...base, ghostCode: 'BSC1:abc!@#' })).toBeNull();
    expect(
      validateAtprotoLapValue({ ...base, ghostCode: `BSC1:${'a'.repeat(12_000)}` }),
    ).toBeNull();

    expect(validateAtprotoLapValue({ ...base, inputProof: 'BSC1:wrongprefix' })).toBeNull();
    expect(validateAtprotoLapValue({ ...base, inputProof: 12345 })).toBeNull();
    expect(
      validateAtprotoLapValue({ ...base, inputProof: `BSC2:${'a'.repeat(48_000)}` }),
    ).toBeNull();

    // Dangling proofHash without inputProof must be rejected!
    expect(validateAtprotoLapValue({ ...base, proofHash: VALID_PROOF_HASH })).toBeNull();
    expect(
      validateAtprotoLapValue({ ...base, inputProof: 'BSC2:okPayload', proofHash: 'sha256-short' }),
    ).toBeNull();
    expect(
      validateAtprotoLapValue({
        ...base,
        inputProof: 'BSC2:okPayload',
        proofHash: `sha256-${'A'.repeat(64)}`,
      }),
    ).toBeNull();
    expect(
      validateAtprotoLapValue({ ...base, inputProof: 'BSC2:okPayload', proofHash: 999 }),
    ).toBeNull();

    expect(
      validateAtprotoLapValue({ ...base, anchor: 'drand:notnum:0123456789abcdef' }),
    ).toBeNull();
    expect(validateAtprotoLapValue({ ...base, anchor: 'referee:tooshort' })).toBeNull();
    expect(validateAtprotoLapValue({ ...base, anchor: `referee:${'a'.repeat(100)}` })).toBeNull();

    expect(validateAtprotoLapValue({ ...base, refereeStamp: 'BAD1:payload.sig' })).toBeNull();
    expect(
      validateAtprotoLapValue({ ...base, refereeStamp: `BSCS1:${'x'.repeat(2050)}` }),
    ).toBeNull();
  });

  it('buildBlueskyChallengePost, buildBlueskyRaceInvitePost, and buildBlueskyIntentUrl compute exact UTF-8 byte offsets', () => {
    const shareUrl = 'https://circuit.mike10010100.com/#ghost=at%3A%2F%2Fdid%3Aplc%3Aabc%2Flap%2F1';
    const challenge = buildBlueskyChallengePost({
      trackName: 'AURORA FJORD 🏁🌊 ネオ東京',
      carName: 'SARTHE LMP-94 🏎️',
      lapTimeStr: '00:24.12',
      shareUrl,
    });
    expect(challenge.facets).toHaveLength(1);
    const cf = challenge.facets[0];
    expect(cf.features[0]).toEqual({ $type: 'app.bsky.richtext.facet#link', uri: shareUrl });
    expect(cf.index.byteStart).toBeGreaterThan(challenge.text.indexOf(shareUrl));
    expect(decodeFacetSlice(challenge.text, cf.index.byteStart, cf.index.byteEnd)).toBe(shareUrl);

    const inviteUrl =
      'https://circuit.mike10010100.com/#race=at%3A%2F%2Fdid%3Aplc%3Aabc%2Flobby%2F9';
    const invite = buildBlueskyRaceInvitePost({
      trackName: 'Côte d’Azur 🏁🔥',
      laps: 5,
      inviteUrl,
    });
    expect(invite.text).toContain('(5 laps)');
    const inf = invite.facets[0];
    expect(inf.features[0]).toEqual({ $type: 'app.bsky.richtext.facet#link', uri: inviteUrl });
    expect(inf.index.byteStart).toBeGreaterThan(invite.text.indexOf(inviteUrl));
    expect(decodeFacetSlice(invite.text, inf.index.byteStart, inf.index.byteEnd)).toBe(inviteUrl);

    const intentUrl = buildBlueskyIntentUrl('Beat 00:24.12 🏁\n#BlueSkyCircuit & friends');
    expect(intentUrl.startsWith('https://bsky.app/intent/compose?text=')).toBe(true);
    expect(new URL(intentUrl).searchParams.get('text')).toBe(
      'Beat 00:24.12 🏁\n#BlueSkyCircuit & friends',
    );
  });
});

describe('atprotoAuth identity, discovery, and record fetch helpers', () => {
  it('resolveHandleToDid handles DID passthrough, AppView resolution, and error branches', async () => {
    const fetchMock = stubFetch(async (input) => {
      const url = urlOf(input);
      if (url.includes('handle=alice.bsky.social')) {
        return jsonResponse({ did: 'did:plc:alice123' });
      }
      if (url.includes('handle=bad.bsky.social')) {
        return jsonResponse({ did: 'not-a-did' });
      }
      return jsonResponse({ error: 'NotFound' }, 404);
    });

    await expect(resolveHandleToDid('   ')).rejects.toThrow(/Enter a Bluesky handle/);
    expect(await resolveHandleToDid('did:plc:already123')).toBe('did:plc:already123');
    expect(fetchMock).not.toHaveBeenCalled();

    expect(await resolveHandleToDid('@Alice')).toBe('did:plc:alice123');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(urlOf(fetchMock.mock.calls[0][0])).toBe(
      `${DEFAULT_PUBLIC_APPVIEW}/xrpc/com.atproto.identity.resolveHandle?handle=alice.bsky.social`,
    );

    await expect(resolveHandleToDid('bad.bsky.social')).rejects.toThrow(/Invalid DID/);
    await expect(resolveHandleToDid('missing.bsky.social')).rejects.toThrow(/HTTP 404/);
  });

  it('resolveDidToPds resolves did:plc & did:web and rejects unsafe or unsupported endpoints', async () => {
    stubFetch(async (input) => {
      const url = urlOf(input);
      if (url === `${DEFAULT_PLC_DIRECTORY}/did%3Aplc%3Aalice`) {
        return jsonResponse({
          service: [
            {
              id: '#atproto_pds',
              type: 'AtprotoPersonalDataServer',
              serviceEndpoint: 'https://pds.alice.example///',
            },
          ],
        });
      }
      if (url === 'https://racer.example/.well-known/did.json') {
        return jsonResponse({
          service: [
            {
              id: '#custom',
              type: 'AtprotoPersonalDataServer',
              serviceEndpoint: 'https://sovereign.racer.example/',
            },
          ],
        });
      }
      if (url === `${DEFAULT_PLC_DIRECTORY}/did%3Aplc%3Assrf`) {
        return jsonResponse({
          service: [{ id: '#atproto_pds', serviceEndpoint: 'https://127.0.0.1:8443' }],
        });
      }
      if (url === `${DEFAULT_PLC_DIRECTORY}/did%3Aplc%3Anopds`) {
        return jsonResponse({ service: [] });
      }
      return jsonResponse({}, 500);
    });

    expect(await resolveDidToPds('did:plc:alice')).toBe('https://pds.alice.example');
    expect(await resolveDidToPds('did:web:racer.example')).toBe('https://sovereign.racer.example');

    await expect(resolveDidToPds('did:plc:ssrf')).rejects.toThrow(/No valid HTTPS/);
    await expect(resolveDidToPds('did:plc:nopds')).rejects.toThrow(/No valid HTTPS/);
    await expect(resolveDidToPds('did:plc:offline')).rejects.toThrow(/HTTP 500/);
    await expect(resolveDidToPds('did:web:..evil')).rejects.toThrow(/Unsupported did:web/);
    await expect(resolveDidToPds('did:web:bad/path')).rejects.toThrow(/Unsupported did:web/);
    await expect(resolveDidToPds('did:key:z6Mk123')).rejects.toThrow(/Unsupported DID method/);
  });

  it('resolveMiniDoc uses pdsOverride, Slingshot hit, and PLC+AppView fallback on Slingshot error or unsafe PDS', async () => {
    const fetchMock = stubFetch(async (input) => {
      const url = urlOf(input);
      if (url.startsWith(`${DEFAULT_SLINGSHOT_URL}/xrpc/com.bad-example.identity.resolveMiniDoc`)) {
        if (url.includes('identifier=did%3Aplc%3Ahit')) {
          return jsonResponse({
            did: 'did:plc:hit',
            handle: 'hit.bsky.social',
            pds: 'https://pds.hit.example/',
          });
        }
        if (url.includes('identifier=did%3Aplc%3Aunsafe')) {
          return jsonResponse({
            did: 'did:plc:unsafe',
            handle: 'evil.example',
            pds: 'http://127.0.0.1:4000',
          });
        }
        return jsonResponse({ error: 'slingshot down' }, 500);
      }
      if (url.includes('com.atproto.identity.resolveHandle?handle=fallback.bsky.social')) {
        return jsonResponse({ did: 'did:plc:fallback' });
      }
      if (url === `${DEFAULT_PLC_DIRECTORY}/did%3Aplc%3Afallback`) {
        return jsonResponse({
          service: [{ id: '#atproto_pds', serviceEndpoint: 'https://pds.fallback.example' }],
        });
      }
      if (url === `${DEFAULT_PLC_DIRECTORY}/did%3Aplc%3Aunsafe`) {
        return jsonResponse({
          service: [{ id: '#atproto_pds', serviceEndpoint: 'https://pds.safe.example' }],
        });
      }
      if (url.includes('app.bsky.actor.getProfile?actor=did%3Aplc%3Afallback')) {
        return jsonResponse({ did: 'did:plc:fallback', handle: 'fallback.bsky.social' });
      }
      if (url.includes('app.bsky.actor.getProfile?actor=did%3Aplc%3Aunsafe')) {
        return jsonResponse({ did: 'did:plc:unsafe', handle: 'safe.bsky.social' });
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    });

    const override = await resolveMiniDoc('did:plc:localdev1234567890abcdef', {
      pdsOverrideUrl: 'http://127.0.0.1:9999/',
    });
    expect(override.pdsUrl).toBe('http://127.0.0.1:9999');
    expect(fetchMock).not.toHaveBeenCalled();

    const hit = await resolveMiniDoc('did:plc:hit');
    expect(hit).toEqual({
      did: 'did:plc:hit',
      handle: 'hit.bsky.social',
      pdsUrl: 'https://pds.hit.example',
    });

    const fallback = await resolveMiniDoc('@fallback');
    expect(fallback).toEqual({
      did: 'did:plc:fallback',
      handle: 'fallback.bsky.social',
      pdsUrl: 'https://pds.fallback.example',
    });

    const recovered = await resolveMiniDoc('did:plc:unsafe');
    expect(recovered).toEqual({
      did: 'did:plc:unsafe',
      handle: 'safe.bsky.social',
      pdsUrl: 'https://pds.safe.example',
    });
  });

  it('fetchPublicProfile sanitizes avatar/text and returns null on failure or empty AppView', async () => {
    const fetchMock = stubFetch(async (input) => {
      const url = urlOf(input);
      if (url.includes('actor=alice.bsky.social')) {
        return jsonResponse({
          did: 'did:plc:alice',
          handle: '\u202ealice.bsky.social',
          displayName: 'Alice\u0007',
          avatar: VALID_AVATAR,
        });
      }
      if (url.includes('actor=badavatar.bsky.social')) {
        return jsonResponse({
          did: 'did:plc:bad',
          handle: 'badavatar.bsky.social',
          avatar: 'https://evil.example/pixel.png',
        });
      }
      if (url.includes('actor=incomplete')) {
        return jsonResponse({ did: 'did:plc:only' });
      }
      return jsonResponse({}, 404);
    });

    expect(await fetchPublicProfile('alice.bsky.social', '')).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();

    expect(await fetchPublicProfile('alice.bsky.social')).toEqual({
      did: 'did:plc:alice',
      handle: 'alice.bsky.social',
      displayName: 'Alice',
      avatar: VALID_AVATAR,
    });
    expect(await fetchPublicProfile('badavatar.bsky.social')).toEqual({
      did: 'did:plc:bad',
      handle: 'badavatar.bsky.social',
      displayName: undefined,
      avatar: undefined,
    });
    expect(await fetchPublicProfile('incomplete')).toBeNull();
    expect(await fetchPublicProfile('missing')).toBeNull();
  });

  it('fetchUserFollowDids paginates with cursor and stops cleanly on maxFollows or errors', async () => {
    stubFetch(async (input) => {
      const u = new URL(urlOf(input));
      const cursor = u.searchParams.get('cursor');
      if (!cursor) {
        return jsonResponse({
          follows: [{ did: 'did:plc:f1' }, { did: undefined }, { did: 'did:plc:f2' }],
          cursor: 'page-2',
        });
      }
      if (cursor === 'page-2') {
        return jsonResponse({
          follows: [{ did: 'did:plc:f3' }, { did: 'did:plc:f4' }],
          cursor: 'page-3',
        });
      }
      return jsonResponse({ error: 'boom' }, 500);
    });

    expect(await fetchUserFollowDids('did:plc:me', 10, '')).toEqual([]);
    expect(await fetchUserFollowDids('did:plc:me', 3)).toEqual([
      'did:plc:f1',
      'did:plc:f2',
      'did:plc:f3',
      'did:plc:f4',
    ]);
    expect(await fetchUserFollowDids('did:plc:me', 10)).toEqual([
      'did:plc:f1',
      'did:plc:f2',
      'did:plc:f3',
      'did:plc:f4',
    ]);
  });

  it('listGlobalCollectionDids & listGlobalPlayerDids clamp limit, filter DIDs, and throw on HTTP error', async () => {
    const fetchMock = stubFetch(async (input) => {
      const u = new URL(urlOf(input));
      if (u.searchParams.get('collection') === 'fail.collection') {
        return jsonResponse({}, 503);
      }
      return jsonResponse({
        repos: [
          { did: 'did:plc:one' },
          { did: 'invalid-not-did' },
          { did: 'did:web:two.example' },
          {},
        ],
        cursor: 'next-cur',
      });
    });

    const res = await listGlobalCollectionDids({
      collection: ATPROTO_TRACK_NSID,
      relayUrl: `${DEFAULT_RELAY_URL}/`,
      cursor: 'cur-1',
      limit: 9999,
    });
    expect(res).toEqual({
      dids: ['did:plc:one', 'did:web:two.example'],
      cursor: 'next-cur',
    });
    const reqUrl = new URL(urlOf(fetchMock.mock.calls[0][0]));
    expect(reqUrl.searchParams.get('limit')).toBe('500');
    expect(reqUrl.searchParams.get('cursor')).toBe('cur-1');

    const players = await listGlobalPlayerDids({ limit: 0 });
    expect(players.dids).toEqual(['did:plc:one', 'did:web:two.example']);
    const pUrl = new URL(urlOf(fetchMock.mock.calls[1][0]));
    expect(pUrl.searchParams.get('collection')).toBe(ATPROTO_LAP_NSID);
    expect(pUrl.searchParams.get('limit')).toBe('1');

    await expect(listGlobalCollectionDids({ collection: 'fail.collection' })).rejects.toThrow(
      /HTTP 503/,
    );
  });

  it('listRepoCustomTracks enforces SSRF, handles 429/500, and filters invalid tracks', async () => {
    const validRaw = trackToRawRecord(trackFixtureA);
    const fetchMock = stubFetch(async (input) => {
      const url = urlOf(input);
      if (url.includes('429.pds.example')) {
        return jsonResponse({ error: 'RateLimitExceeded' }, 429);
      }
      if (url.includes('500.pds.example')) {
        return jsonResponse({ error: 'Internal' }, 500);
      }
      return jsonResponse({
        records: [
          {
            uri: `at://did:plc:creator1234567890abc/${ATPROTO_TRACK_NSID}/3lvalid`,
            cid: 'bafyvalid',
            value: validRaw,
          },
          {
            uri: `at://did:plc:creator1234567890abc/${ATPROTO_TRACK_NSID}/3lrogue`,
            cid: 'bafyrogue',
            value: { name: 'TOO SHORT', controlPoints: [{ x: 0, y: 0, z: 0 }] },
          },
          { value: validRaw },
        ],
      });
    });

    const blocked = await listRepoCustomTracks(
      'did:plc:x',
      'http://127.0.0.1:4000',
      'x.bsky.social',
    );
    expect(blocked).toEqual({ tracks: [], rateLimited: false });
    expect(fetchMock).not.toHaveBeenCalled();

    const localOk = await listRepoCustomTracks(
      'did:plc:creator1234567890abc',
      'http://127.0.0.1:4000',
      'did:plc:creator1234567890abc',
      20,
      { allowLocalPds: true },
    );
    expect(localOk.rateLimited).toBe(false);
    expect(localOk.tracks).toHaveLength(1);
    expect(localOk.tracks[0].name).toBe('OLDER RING');
    expect(localOk.tracks[0].authorDid).toBe('did:plc:creator1234567890abc');
    expect(localOk.tracks[0].authorHandle).toBe('did:plc:creator123…');
    expect(localOk.tracks[0].atUri).toBe(
      `at://did:plc:creator1234567890abc/${ATPROTO_TRACK_NSID}/3lvalid`,
    );

    expect(
      await listRepoCustomTracks('did:plc:x', 'https://429.pds.example', 'x.bsky.social'),
    ).toEqual({ tracks: [], rateLimited: true });
    expect(
      await listRepoCustomTracks('did:plc:x', 'https://500.pds.example', 'x.bsky.social'),
    ).toEqual({ tracks: [], rateLimited: false });
  });

  it('listRepoLapRecords handles SSRF, 429/500, invalid record filtering, and handle impersonation protection', async () => {
    const fetchMock = stubFetch(async (input) => {
      const url = urlOf(input);
      if (url.includes('429.pds.example')) {
        return jsonResponse({}, 429);
      }
      if (url.includes('500.pds.example')) {
        return jsonResponse({}, 500);
      }
      return jsonResponse({
        records: [
          {
            uri: `at://did:plc:driver123456789012/${ATPROTO_LAP_NSID}/3lgood`,
            cid: 'bafygood',
            value: {
              trackId: 'riviera-sunway',
              carId: 'vectra-f94',
              lapMs: 25_000,
              sectorMs: [6000, 12000, 18500],
              simVersion: SIM_VERSION,
              ghostCode: 'BSC1:validPayload',
              handle: 'impersonated.bsky.social',
              createdAt: '2026-12-25T10:00:00.000Z',
            },
          },
          {
            uri: `at://did:plc:driver123456789012/${ATPROTO_LAP_NSID}/3lcheat`,
            cid: 'bafycheat',
            value: {
              trackId: 'riviera-sunway',
              carId: 'vectra-f94',
              lapMs: 1200,
              simVersion: SIM_VERSION,
            },
          },
          {
            value: {
              trackId: 'riviera-sunway',
              carId: 'vectra-f94',
              lapMs: 25000,
              simVersion: SIM_VERSION,
            },
          },
        ],
      });
    });

    expect(
      await listRepoLapRecords(
        'did:plc:driver123456789012',
        'https://192.168.1.5',
        'alice.bsky.social',
      ),
    ).toEqual({ records: [], rateLimited: false });
    expect(fetchMock).not.toHaveBeenCalled();

    const pub = await listRepoLapRecords(
      'did:plc:driver123456789012',
      'https://pds.example',
      'did:plc:driver123456789012',
    );
    expect(pub.rateLimited).toBe(false);
    expect(pub.records).toHaveLength(1);
    expect(pub.records[0].handle).toBe('did:plc:driver1234…');

    const local = await listRepoLapRecords(
      'did:plc:driver123456789012',
      'http://127.0.0.1:4100',
      'did:plc:driver123456789012',
      60,
      { allowLocalPds: true },
    );
    expect(local.records).toHaveLength(1);
    expect(local.records[0].handle).toBe('impersonated.bsky.social');

    expect(
      await listRepoLapRecords('did:plc:x', 'https://429.pds.example', 'x.bsky.social'),
    ).toEqual({ records: [], rateLimited: true });
    expect(
      await listRepoLapRecords('did:plc:x', 'https://500.pds.example', 'x.bsky.social'),
    ).toEqual({ records: [], rateLimited: false });
  });

  it('fetchAtUriRecord, fetchAtUriCustomTrack, and fetchAtUriLapRecord support Slingshot hits and Slingshot 500 fallback to direct sovereign PDS', async () => {
    let slingshotFails = false;
    const rawTrack = trackToRawRecord(trackFixtureC);

    stubFetch(async (input) => {
      const url = urlOf(input);
      if (url.startsWith(`${DEFAULT_SLINGSHOT_URL}/xrpc/com.atproto.repo.getRecord`)) {
        if (slingshotFails) return jsonResponse({ error: 'edge down' }, 500);
        if (url.includes(encodeURIComponent(ATPROTO_TRACK_NSID))) {
          return jsonResponse({
            uri: `at://did:plc:author1/${ATPROTO_TRACK_NSID}/t1`,
            cid: 'bafytrack1',
            value: rawTrack,
          });
        }
        if (url.includes(encodeURIComponent(ATPROTO_LAP_NSID))) {
          return jsonResponse({
            uri: `at://did:plc:author1/${ATPROTO_LAP_NSID}/l1`,
            cid: 'bafylap1',
            value: {
              trackId: 'riviera-sunway',
              carId: 'vectra-f94',
              lapMs: 24_800,
              sectorMs: [6100, 12300, 18500],
              simVersion: SIM_VERSION,
              ghostCode: 'BSC1:abc123',
              createdAt: '2026-12-25T11:00:00.000Z',
            },
          });
        }
        return jsonResponse({
          uri: `at://did:plc:author1/${ATPROTO_LOBBY_NSID}/lob1`,
          cid: 'bafylob1',
          value: { trackId: 'riviera-sunway', laps: 3 },
        });
      }

      if (url.startsWith(`${DEFAULT_SLINGSHOT_URL}/xrpc/com.bad-example.identity.resolveMiniDoc`)) {
        if (slingshotFails) return jsonResponse({}, 500);
        return jsonResponse({
          did: 'did:plc:author1',
          handle: 'author1.bsky.social',
          pds: 'https://pds.author1.example',
        });
      }

      if (url === `${DEFAULT_PLC_DIRECTORY}/did%3Aplc%3Aauthor1`) {
        return jsonResponse({
          service: [{ id: '#atproto_pds', serviceEndpoint: 'https://pds.author1.example' }],
        });
      }

      if (url.includes('app.bsky.actor.getProfile?actor=did%3Aplc%3Aauthor1')) {
        return jsonResponse({
          did: 'did:plc:author1',
          handle: 'author1.bsky.social',
          displayName: 'Author One',
          avatar: VALID_AVATAR,
        });
      }

      if (url.startsWith('https://pds.author1.example/xrpc/com.atproto.repo.getRecord')) {
        if (url.includes('rkey=missing')) {
          return jsonResponse({ error: 'RecordNotFound' }, 404);
        }
        if (url.includes('rkey=empty')) {
          return jsonResponse({
            uri: `at://did:plc:author1/${ATPROTO_LOBBY_NSID}/empty`,
            value: null,
          });
        }
        if (url.includes('rkey=badtrack')) {
          return jsonResponse({
            uri: `at://did:plc:author1/${ATPROTO_TRACK_NSID}/badtrack`,
            value: { name: 'BAD', controlPoints: [] },
          });
        }
        if (url.includes('rkey=badlap')) {
          return jsonResponse({
            uri: `at://did:plc:author1/${ATPROTO_LAP_NSID}/badlap`,
            value: {
              trackId: 'riviera-sunway',
              carId: 'vectra-f94',
              lapMs: 100,
              simVersion: SIM_VERSION,
            },
          });
        }
        if (url.includes(encodeURIComponent(ATPROTO_TRACK_NSID))) {
          return jsonResponse({
            uri: `at://did:plc:author1/${ATPROTO_TRACK_NSID}/t1`,
            cid: 'bafytrack-pds',
            value: rawTrack,
          });
        }
        if (url.includes(encodeURIComponent(ATPROTO_LAP_NSID))) {
          return jsonResponse({
            uri: `at://did:plc:author1/${ATPROTO_LAP_NSID}/l1`,
            cid: 'bafylap-pds',
            value: {
              trackId: 'riviera-sunway',
              carId: 'vectra-f94',
              lapMs: 24_800,
              sectorMs: [6100, 12300, 18500],
              simVersion: SIM_VERSION,
              ghostCode: 'BSC1:abc123',
              createdAt: '2026-12-25T11:00:00.000Z',
            },
          });
        }
        return jsonResponse({
          uri: `at://did:plc:author1/${ATPROTO_LOBBY_NSID}/lob1`,
          cid: 'bafylob-pds',
          value: { trackId: 'riviera-sunway', laps: 3, via: 'pds' },
        });
      }

      throw new Error(`Unexpected fetch URL: ${url}`);
    });

    const hitGeneric = await fetchAtUriRecord(`at://did:plc:author1/${ATPROTO_LOBBY_NSID}/lob1`);
    expect(hitGeneric.cid).toBe('bafylob1');
    expect(hitGeneric.value).toEqual({ trackId: 'riviera-sunway', laps: 3 });

    const hitTrack = await fetchAtUriCustomTrack(`at://did:plc:author1/${ATPROTO_TRACK_NSID}/t1`);
    expect(hitTrack.name).toBe('SLINGSHOT BAY');
    expect(hitTrack.authorHandle).toBe('author1.bsky.social');

    const hitLap = await fetchAtUriLapRecord(`at://did:plc:author1/${ATPROTO_LAP_NSID}/l1`);
    expect(hitLap.cid).toBe('bafylap1');
    expect(hitLap.handle).toBe('author1.bsky.social');
    expect(hitLap.displayName).toBe('Author One');
    expect(hitLap.avatar).toBe(VALID_AVATAR);

    slingshotFails = true;
    const pdsGeneric = await fetchAtUriRecord(`at://did:plc:author1/${ATPROTO_LOBBY_NSID}/lob1`);
    expect(pdsGeneric.cid).toBe('bafylob-pds');
    expect(pdsGeneric.value.via).toBe('pds');

    const pdsTrack = await fetchAtUriCustomTrack(`at://did:plc:author1/${ATPROTO_TRACK_NSID}/t1`);
    expect(pdsTrack.name).toBe('SLINGSHOT BAY');
    expect(pdsTrack.authorHandle).toBe('author1.bsky.social');

    const pdsLap = await fetchAtUriLapRecord(`at://did:plc:author1/${ATPROTO_LAP_NSID}/l1`);
    expect(pdsLap.cid).toBe('bafylap-pds');
    expect(pdsLap.lapMs).toBe(24_800);

    await expect(
      fetchAtUriCustomTrack(`at://did:plc:author1/${ATPROTO_LAP_NSID}/l1`),
    ).rejects.toThrow(/Expected collection/);
    await expect(
      fetchAtUriLapRecord(`at://did:plc:author1/${ATPROTO_TRACK_NSID}/t1`),
    ).rejects.toThrow(/Expected collection/);
    await expect(
      fetchAtUriRecord(`at://did:plc:author1/${ATPROTO_LOBBY_NSID}/missing`),
    ).rejects.toThrow(/HTTP 404/);
    await expect(
      fetchAtUriRecord(`at://did:plc:author1/${ATPROTO_LOBBY_NSID}/empty`),
    ).rejects.toThrow(/empty or invalid/);
    await expect(
      fetchAtUriCustomTrack(`at://did:plc:author1/${ATPROTO_TRACK_NSID}/badtrack`),
    ).rejects.toThrow(/Invalid ATProto track record/);
    await expect(
      fetchAtUriLapRecord(`at://did:plc:author1/${ATPROTO_LAP_NSID}/badlap`),
    ).rejects.toThrow(/schema validation/);

    // pdsOverrideUrl skips Slingshot entirely and hits override PDS directly
    const directRes = await fetchAtUriRecord(`at://did:plc:author1/${ATPROTO_LOBBY_NSID}/lob1`, {
      pdsOverrideUrl: 'https://pds.author1.example',
    });
    expect(directRes.cid).toBe('bafylob-pds');
  });
});

describe('AtprotoAuthManager', () => {
  it('isOAuthAvailable detects non-browser, HTTPS, loopback, localhost, and insecure origins', () => {
    const auth = new AtprotoAuthManager();
    expect(auth.isOAuthAvailable()).toMatchObject({ ok: false, mode: 'unsupported' });

    vi.stubGlobal('window', {
      isSecureContext: true,
      location: { protocol: 'https:', hostname: 'circuit.mike10010100.com' },
    });
    expect(auth.isOAuthAvailable()).toEqual({ ok: true, mode: 'https' });

    vi.stubGlobal('window', {
      isSecureContext: true,
      location: { protocol: 'http:', hostname: '127.0.0.1' },
    });
    expect(auth.isOAuthAvailable()).toEqual({ ok: true, mode: 'loopback' });

    vi.stubGlobal('window', {
      isSecureContext: true,
      location: { protocol: 'http:', hostname: 'localhost' },
    });
    expect(auth.isOAuthAvailable()).toMatchObject({ ok: false, mode: 'unsupported' });

    vi.stubGlobal('window', {
      isSecureContext: false,
      location: { protocol: 'http:', hostname: '192.168.1.55' },
    });
    expect(auth.isOAuthAvailable()).toMatchObject({ ok: false, mode: 'unsupported' });
  });

  it('restores stored app-password session from localStorage, refreshes profile, and ignores corrupt storage', async () => {
    const local = createMemoryStorage();
    const sess = createMemoryStorage();
    vi.stubGlobal('localStorage', local);
    vi.stubGlobal('sessionStorage', sess);

    stubFetch(async (input) => {
      const url = urlOf(input);
      if (url.includes('app.bsky.actor.getProfile')) {
        return jsonResponse({
          did: 'did:plc:alice123',
          handle: 'alice.custom.dev',
          displayName: 'Alice Updated',
          avatar: VALID_AVATAR,
        });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    local.setItem(APP_PASS_SESSION_KEY, '{not-json');
    const badAuth = new AtprotoAuthManager();
    expect(await badAuth.init()).toBeNull();
    expect(badAuth.isSignedIn()).toBe(false);

    local.setItem(
      APP_PASS_SESSION_KEY,
      JSON.stringify({
        did: 'did:plc:alice123',
        handle: 'alice.bsky.social',
        pdsUrl: 'https://pds.alice.example',
        accessJwt: 'acc-1',
        refreshJwt: 'ref-1',
      }),
    );
    const auth = new AtprotoAuthManager();
    const info = await auth.init();
    expect(info).toEqual({
      did: 'did:plc:alice123',
      handle: 'alice.bsky.social',
      displayName: undefined,
      avatar: undefined,
      pdsUrl: 'https://pds.alice.example',
      authMethod: 'app-password',
    });
    expect(auth.isSignedIn()).toBe(true);

    await vi.waitFor(() => {
      expect(auth.getSession()?.handle).toBe('alice.custom.dev');
    });
    expect(auth.getSession()?.displayName).toBe('Alice Updated');
    expect(auth.getSession()?.avatar).toBe(VALID_AVATAR);
  });

  it('signInWithAppPassword signs in against mocked PDS, honors remember flag, and signs out cleanly', async () => {
    const local = createMemoryStorage();
    const sess = createMemoryStorage();
    vi.stubGlobal('localStorage', local);
    vi.stubGlobal('sessionStorage', sess);

    stubFetch(async (input, init) => {
      const url = urlOf(input);
      if (url.includes('resolveHandle?handle=alice.bsky.social')) {
        return jsonResponse({ did: 'did:plc:alice123' });
      }
      if (url === `${DEFAULT_PLC_DIRECTORY}/did%3Aplc%3Aalice123`) {
        return jsonResponse({
          service: [{ id: '#atproto_pds', serviceEndpoint: 'https://pds.alice.example' }],
        });
      }
      if (url === 'https://pds.alice.example/xrpc/com.atproto.server.createSession') {
        const body = parseJsonBody(init);
        if (body.password === 'wrong-pass') {
          return new Response('Invalid identifier or password', { status: 401 });
        }
        return jsonResponse({
          did: 'did:plc:alice123',
          handle: 'alice.bsky.social',
          accessJwt: 'jwt-access-ok',
          refreshJwt: 'jwt-refresh-ok',
        });
      }
      if (url.includes('app.bsky.actor.getProfile?actor=did%3Aplc%3Aalice123')) {
        return jsonResponse({
          did: 'did:plc:alice123',
          handle: 'alice.bsky.social',
          displayName: 'Alice Driver',
          avatar: VALID_AVATAR,
        });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    const auth = new AtprotoAuthManager();
    await expect(auth.signInWithAppPassword('', 'pass')).rejects.toThrow(/handle/);
    await expect(auth.signInWithAppPassword('@alice', '  ')).rejects.toThrow(/App Password/);
    await expect(auth.signInWithAppPassword('@alice', 'wrong-pass')).rejects.toThrow(/HTTP 401/);

    const sessionRemember = await auth.signInWithAppPassword('@Alice', 'abcd-efgh-ijkl', true);
    expect(sessionRemember).toEqual({
      did: 'did:plc:alice123',
      handle: 'alice.bsky.social',
      displayName: 'Alice Driver',
      avatar: VALID_AVATAR,
      pdsUrl: 'https://pds.alice.example',
      authMethod: 'app-password',
    });
    expect(local.getItem(APP_PASS_SESSION_KEY)).not.toBeNull();
    expect(sess.getItem(APP_PASS_SESSION_KEY)).not.toBeNull();

    await auth.signInWithAppPassword('@Alice', 'abcd-efgh-ijkl', false);
    expect(local.getItem(APP_PASS_SESSION_KEY)).toBeNull();
    expect(sess.getItem(APP_PASS_SESSION_KEY)).not.toBeNull();

    await auth.signOut();
    expect(auth.isSignedIn()).toBe(false);
    expect(auth.getSession()).toBeNull();
    expect(local.getItem(APP_PASS_SESSION_KEY)).toBeNull();
    expect(sess.getItem(APP_PASS_SESSION_KEY)).toBeNull();
  });

  it('publishes lap records (with blob upload + token refresh), custom tracks, Bluesky posts, and custom records', async () => {
    const auth = await makeSignedInAuth();

    vi.stubGlobal('window', {
      isSecureContext: true,
      location: {
        href: 'https://circuit.mike10010100.com/',
        protocol: 'https:',
        hostname: 'circuit.mike10010100.com',
      },
    });

    const createdPayloads: Array<{ collection: string; record: Record<string, unknown> }> = [];
    const deletedPayloads: Array<Record<string, unknown>> = [];
    let refreshAuthHeader: string | null = null;
    let createCalls = 0;

    stubFetch(async (input, init) => {
      const url = urlOf(input);
      const headers = new Headers(init?.headers);

      if (url === 'https://circuit.mike10010100.com/og-banner.jpg') {
        return new Response(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]), { status: 200 });
      }
      if (url === 'https://pds.alice.example/xrpc/com.atproto.server.refreshSession') {
        refreshAuthHeader = headers.get('Authorization');
        return jsonResponse({ accessJwt: 'jwt-access-2', refreshJwt: 'jwt-refresh-2' });
      }
      if (url === 'https://pds.alice.example/xrpc/com.atproto.repo.uploadBlob') {
        return jsonResponse({ blob: { $type: 'blob', ref: { $link: 'bafyblob1' }, size: 4 } });
      }
      if (url === 'https://pds.alice.example/xrpc/com.atproto.repo.createRecord') {
        createCalls++;
        if (createCalls === 1 && headers.get('Authorization') === 'Bearer jwt-access-1') {
          return jsonResponse({ error: 'ExpiredToken' }, 400);
        }
        const body = parseJsonBody(init) as {
          repo: string;
          collection: string;
          record: Record<string, unknown>;
        };
        createdPayloads.push({ collection: body.collection, record: body.record });
        return jsonResponse({
          uri: `at://${body.repo}/${body.collection}/3lrkey${createCalls}`,
          cid: `bafycid${createCalls}`,
        });
      }
      if (url === 'https://pds.alice.example/xrpc/com.atproto.repo.deleteRecord') {
        deletedPayloads.push(parseJsonBody(init));
        return jsonResponse({});
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    const lapRes = await auth.publishLapRecord({
      trackId: 'riviera-sunway',
      carId: 'vectra-f94',
      lapMs: 24_123.4,
      sectorMs: [6000.2, 12100.8, 18200.1],
      simVersion: SIM_VERSION,
      ghostCode: 'BSC1:ghostData',
      inputProof: 'BSC2:proofData',
      proofHash: VALID_PROOF_HASH,
      anchor: 'drand:42:0123456789abcdef',
      refereeStamp: 'BSCS1:payload.sig',
      replayBytes: new Uint8Array([1, 2, 3, 4]),
    });
    expect(refreshAuthHeader).toBe('Bearer jwt-refresh-1');
    expect(lapRes.uri).toContain(`/${ATPROTO_LAP_NSID}/`);
    expect(lapRes.record.lapMs).toBe(24_123);
    expect(lapRes.record.sectorMs).toEqual([6000, 12101, 18200]);
    expect(lapRes.record.replayVerified).toBe(true);
    expect(lapRes.record.liveAttested).toBe(true);
    expect(lapRes.record.replayBlob).toEqual({
      $type: 'blob',
      ref: { $link: 'bafyblob1' },
      size: 4,
    });
    expect(lapRes.record.verifiedHash).toMatch(/^v1-/);

    const pubTrack = await auth.publishCustomTrack(trackFixtureA);
    expect(pubTrack.uri).toContain(`/${ATPROTO_TRACK_NSID}/`);
    expect(pubTrack.track.atUri).toBe(pubTrack.uri);
    expect(pubTrack.track.authorHandle).toBe('alice.bsky.social');
    expect(pubTrack.track.shareCode?.startsWith('BSCT1:')).toBe(true);

    const challengeRes = await auth.postChallengeToBluesky({
      trackName: 'AURORA FJORD 🏁',
      carName: 'VECTRA F94',
      lapTimeStr: '00:24.12',
      shareUrl: 'https://circuit.example/#ghost=BSC1:abc',
    });
    expect(challengeRes.bskyUrl).toMatch(
      /^https:\/\/bsky\.app\/profile\/alice\.bsky\.social\/post\/3lrkey/,
    );
    const chPayload = createdPayloads[createdPayloads.length - 1];
    expect(chPayload.collection).toBe('app.bsky.feed.post');
    const chEmbed = chPayload.record.embed as { $type: string; external: { thumb?: unknown } };
    expect(chEmbed.$type).toBe('app.bsky.embed.external');
    expect(chEmbed.external.thumb).toBeDefined();

    const inviteRes = await auth.postRaceInviteToBluesky({
      trackName: 'NEON BAY 🌊',
      laps: 3,
      inviteUrl: 'https://circuit.example/#race=at://did:plc:alice/lob/1',
    });
    expect(inviteRes.bskyUrl).toContain('https://bsky.app/profile/alice.bsky.social/post/');

    const trackPostRes = await auth.postCustomTrackToBluesky({
      trackName: 'SKY LOOP ネオ',
      tagline: 'Wild 360° stunt loop!',
      shareUrl: 'https://circuit.example/#track=BSCT1:xyz',
    });
    expect(trackPostRes.bskyUrl).toContain('https://bsky.app/profile/alice.bsky.social/post/');
    const tpRecord = createdPayloads[createdPayloads.length - 1].record;
    const tpFacets = tpRecord.facets as Array<{ index: { byteStart: number; byteEnd: number } }>;
    expect(
      decodeFacetSlice(
        String(tpRecord.text),
        tpFacets[0].index.byteStart,
        tpFacets[0].index.byteEnd,
      ),
    ).toBe('Play it in your browser');

    const ephem = await auth.createCustomRecord(ATPROTO_LOBBY_NSID, { trackId: 'riviera-sunway' });
    expect(ephem.rkey).toMatch(/^3lrkey/);
    await auth.deleteCustomRecord(ATPROTO_LOBBY_NSID, ephem.rkey);
    expect(deletedPayloads).toEqual([
      {
        repo: 'did:plc:alice1234567890abcd',
        collection: ATPROTO_LOBBY_NSID,
        rkey: ephem.rkey,
      },
    ]);

    await auth.signOut();
    await expect(
      auth.publishLapRecord({
        trackId: 'riviera-sunway',
        carId: 'vectra-f94',
        lapMs: 25000,
        sectorMs: [],
        simVersion: SIM_VERSION,
      }),
    ).rejects.toThrow(/Sign in/);
    await expect(auth.publishCustomTrack(trackFixtureA)).rejects.toThrow(/Sign in/);
    await expect(
      auth.postChallengeToBluesky({
        trackName: 'A',
        carName: 'B',
        lapTimeStr: '00:25.00',
        shareUrl: 'https://x.example',
      }),
    ).rejects.toThrow(/Sign in/);
    await expect(
      auth.postRaceInviteToBluesky({ trackName: 'A', laps: 3, inviteUrl: 'https://x.example' }),
    ).rejects.toThrow(/Sign in/);
    await expect(
      auth.postCustomTrackToBluesky({
        trackName: 'A',
        tagline: 'B',
        shareUrl: 'https://x.example',
      }),
    ).rejects.toThrow(/Sign in/);
    await expect(auth.createCustomRecord(ATPROTO_LOBBY_NSID, {})).rejects.toThrow(/Sign in/);
    await auth.deleteCustomRecord(ATPROTO_LOBBY_NSID, 'rkey-ignored');
    expect(deletedPayloads).toHaveLength(1);
  });

  it('surfaces PDS HTTP errors on publish/post/create, rejects invalid custom tracks, and swallows delete errors', async () => {
    const auth = await makeSignedInAuth();
    stubFetch(async (input) => {
      const url = urlOf(input);
      if (url.includes('refreshSession')) return jsonResponse({ error: 'InvalidToken' }, 401);
      if (url.includes('deleteRecord')) throw new Error('network reset');
      return new Response('server overloaded', { status: 500 });
    });

    await expect(
      auth.publishLapRecord({
        trackId: 'riviera-sunway',
        carId: 'vectra-f94',
        lapMs: 25000,
        sectorMs: [],
        simVersion: SIM_VERSION,
      }),
    ).rejects.toThrow(/HTTP 500/);

    await expect(auth.publishCustomTrack({ ...trackFixtureA, controlPoints: [] })).rejects.toThrow(
      /Track failed validation/,
    );

    await expect(
      auth.postChallengeToBluesky({
        trackName: 'A',
        carName: 'B',
        lapTimeStr: '00:25.00',
        shareUrl: 'https://x.example',
      }),
    ).rejects.toThrow(/HTTP 500/);

    await expect(auth.createCustomRecord(ATPROTO_LOBBY_NSID, {})).rejects.toThrow(/HTTP 500/);

    // Best-effort cleanup never throws even when network fails
    await expect(auth.deleteCustomRecord(ATPROTO_LOBBY_NSID, '3lrkey')).resolves.toBeUndefined();
  });
});

describe('CommunityTrackHub', () => {
  it('saves, deduplicates local + remote tracks by content-addressed ct-* ID, publishes to PDS, and deletes cleanly', async () => {
    const auth = await makeSignedInAuth({ did: 'did:plc:me123', handle: 'me.bsky.social' });
    const hub = new CommunityTrackHub(auth, {
      relayUrl: 'https://relay.test',
      slingshotUrl: 'https://slingshot.test',
      publicAppViewUrl: '',
    });

    hub.saveLocalTrack(trackFixtureA);
    hub.saveLocalTrack(trackFixtureB);
    expect(getCanonicalTrack(trackFixtureA.id)?.name).toBe('OLDER RING');

    const rawSameAsA = trackToRawRecord(trackFixtureA, '2026-12-20T00:00:00.000Z');
    stubFetch(async (input) => {
      const url = urlOf(input);
      if (url.includes('listReposByCollection')) {
        return jsonResponse({ repos: [{ did: 'did:plc:creatora' }] });
      }
      if (url.includes('resolveMiniDoc')) {
        const id = new URL(url).searchParams.get('identifier') ?? '';
        return jsonResponse({
          did: id,
          handle: id === 'did:plc:creatora' ? 'creatora.bsky.social' : 'me.bsky.social',
          pds: 'https://pds.creatora.example',
        });
      }
      if (url.includes('listRecords')) {
        const repo = new URL(url).searchParams.get('repo');
        if (repo === 'did:plc:creatora') {
          return jsonResponse({
            records: [
              {
                uri: `at://did:plc:creatora/${ATPROTO_TRACK_NSID}/3lsamea`,
                cid: 'bafysamea',
                value: rawSameAsA,
              },
            ],
          });
        }
        return jsonResponse({ records: [] });
      }
      if (url.includes('com.atproto.repo.createRecord')) {
        return jsonResponse({
          uri: `at://did:plc:me123/${ATPROTO_TRACK_NSID}/3lpubc`,
          cid: 'bafypubc',
        });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    await hub.syncCommunityTracks();
    const all = hub.getAllCustomTracks();
    expect(all).toHaveLength(2);
    expect(all[0].id).toBe(trackFixtureB.id);
    expect(all[1].id).toBe(trackFixtureA.id);
    expect(all[1].atUri).toBe(`at://did:plc:creatora/${ATPROTO_TRACK_NSID}/3lsamea`);
    expect(all[1].authorHandle).toBe('creatora.bsky.social');
    expect(all[1].authorDid).toBe('did:plc:creatora');

    // publishTrackToPds publishes & caches locally + in community map
    const pubRes = await hub.publishTrackToPds(trackFixtureC);
    expect(pubRes.uri).toBe(`at://did:plc:me123/${ATPROTO_TRACK_NSID}/3lpubc`);
    expect(hub.getStatus().communityCount).toBe(2);

    hub.deleteLocalTrack(trackFixtureA.id);
    // publishTrackToPds stamped trackFixtureC with current ISO time, so C sorts ahead of B (2026-12-25)
    expect(hub.getAllCustomTracks().map((t) => t.id)).toEqual([trackFixtureC.id, trackFixtureB.id]);
    expect(getCanonicalTrack(trackFixtureA.id)).toBeUndefined();
  });

  it('importTrackFromInput supports raw BSCT1 code, #track= share URL, at:// URI, and rejects invalid inputs', async () => {
    const auth = new AtprotoAuthManager({ publicAppViewUrl: '' });
    const hub = new CommunityTrackHub(auth, {
      slingshotUrl: 'https://slingshot.test',
      publicAppViewUrl: '',
    });

    const codeA = await encodeTrackCode(trackFixtureA);
    const hashUrlB = buildTrackShareUrl(
      await encodeTrackCode(trackFixtureB),
      'https://circuit.example/',
    );

    const rawRemote = trackToRawRecord(trackFixtureC);
    const atUri = `at://did:plc:remote1/${ATPROTO_TRACK_NSID}/3lremote`;
    stubFetch(async (input) => {
      const url = urlOf(input);
      if (url.includes('com.atproto.repo.getRecord')) {
        return jsonResponse({ uri: atUri, cid: 'bafyrem', value: rawRemote });
      }
      if (url.includes('resolveMiniDoc')) {
        return jsonResponse({
          did: 'did:plc:remote1',
          handle: 'remote1.bsky.social',
          pds: 'https://pds.remote1.example',
        });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    const imp1 = await hub.importTrackFromInput(codeA);
    expect(imp1.id).toBe(trackFixtureA.id);
    expect(imp1.shareCode).toBe(codeA);

    const imp2 = await hub.importTrackFromInput(hashUrlB);
    expect(imp2.id).toBe(trackFixtureB.id);

    const imp3 = await hub.importTrackFromInput(atUri);
    expect(imp3.name).toBe('SLINGSHOT BAY');
    expect(imp3.atUri).toBe(atUri);
    expect(imp3.authorHandle).toBe('remote1.bsky.social');
    expect(hub.getStatus().communityCount).toBe(1);

    await expect(hub.importTrackFromInput('')).rejects.toThrow(/BSCT1:/);
    await expect(hub.importTrackFromInput('not-a-valid-track')).rejects.toThrow(/BSCT1:/);
    await expect(
      hub.importTrackFromInput(`at://did:plc:x/${ATPROTO_LAP_NSID}/wrongcol`),
    ).rejects.toThrow(/BSCT1:/);
  });

  it('syncCommunityTracks prioritizes own DID + playing follows, caps concurrency <= 6, cools down 429 PDS origins, and rejects rogue tracks', async () => {
    const auth = await makeSignedInAuth({
      did: 'did:plc:self00',
      handle: 'self00.bsky.social',
      pdsUrl: 'https://honest.pds.example',
    });
    const hub = new CommunityTrackHub(auth, {
      relayUrl: 'https://relay.test',
      slingshotUrl: 'https://slingshot.test',
      publicAppViewUrl: 'https://appview.test',
    });

    const relayAuthors = [
      'did:plc:r01',
      'did:plc:r02',
      'did:plc:r03',
      'did:plc:r04',
      'did:plc:r05',
      'did:plc:r06',
      'did:plc:r07',
      'did:plc:r08',
      'did:plc:r09',
      'did:plc:r10',
      'did:plc:friend01',
      'did:plc:rogue01',
    ];

    const listOrder: string[] = [];
    let inFlight = 0;
    let peakInFlight = 0;
    let throttledOriginCalls = 0;

    const validSelfTrack = trackToRawRecord(trackFixtureA);
    const validFriendTrack = trackToRawRecord(trackFixtureB);

    stubFetch(async (input) => {
      const url = urlOf(input);
      if (url.includes('app.bsky.graph.getFollows')) {
        return jsonResponse({
          follows: [{ did: 'did:plc:noncreator' }, { did: 'did:plc:friend01' }],
        });
      }
      if (url.includes('com.atproto.sync.listReposByCollection')) {
        return jsonResponse({ repos: relayAuthors.map((did) => ({ did })) });
      }
      if (url.includes('resolveMiniDoc')) {
        const did = new URL(url).searchParams.get('identifier') ?? '';
        const isThrottled = /^did:plc:r0[1-8]$/.test(did);
        return jsonResponse({
          did,
          handle: `${did.slice(8)}.bsky.social`,
          pds: isThrottled ? 'https://throttled.pds.example' : 'https://honest.pds.example',
        });
      }
      if (url.includes('com.atproto.repo.listRecords')) {
        const u = new URL(url);
        const repo = u.searchParams.get('repo') ?? '';
        listOrder.push(repo);
        inFlight++;
        peakInFlight = Math.max(peakInFlight, inFlight);
        await new Promise((r) => setTimeout(r, 4));
        inFlight--;

        if (u.origin === 'https://throttled.pds.example') {
          throttledOriginCalls++;
          return jsonResponse({ error: 'RateLimitExceeded' }, 429);
        }
        if (repo === 'did:plc:self00') {
          return jsonResponse({
            records: [
              {
                uri: `at://${repo}/${ATPROTO_TRACK_NSID}/t-self`,
                cid: 'bafyself',
                value: validSelfTrack,
              },
            ],
          });
        }
        if (repo === 'did:plc:friend01') {
          return jsonResponse({
            records: [
              {
                uri: `at://${repo}/${ATPROTO_TRACK_NSID}/t-friend`,
                cid: 'bafyfriend',
                value: validFriendTrack,
              },
            ],
          });
        }
        if (repo === 'did:plc:rogue01') {
          return jsonResponse({
            records: [
              {
                uri: `at://${repo}/${ATPROTO_TRACK_NSID}/t-rogue`,
                cid: 'bafyrogue',
                value: {
                  name: 'MALICIOUS TINY LOOP',
                  controlPoints: [
                    { x: 0, y: 0, z: 0 },
                    { x: 1, y: 0, z: 1 },
                  ],
                },
              },
            ],
          });
        }
        return jsonResponse({ records: [] });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    const status = await hub.syncCommunityTracks(20);
    expect(status.syncing).toBe(false);
    expect(status.error).toBeNull();
    expect(status.lastSyncMs).not.toBeNull();
    expect(status.discoveredAuthors).toBe(13);
    expect(listOrder).not.toContain('did:plc:noncreator');
    expect(listOrder.slice(0, 2)).toEqual(['did:plc:self00', 'did:plc:friend01']);
    expect(peakInFlight).toBeGreaterThanOrEqual(2);
    expect(peakInFlight).toBeLessThanOrEqual(6);
    expect(throttledOriginCalls).toBeGreaterThan(0);
    expect(throttledOriginCalls).toBeLessThan(8);

    const names = hub.getAllCustomTracks().map((t) => t.name);
    expect(names).toContain('OLDER RING');
    expect(names).toContain('NEWER RING');
    expect(names).not.toContain('MALICIOUS TINY LOOP');

    const callsBeforeSecondSync = throttledOriginCalls;
    await hub.syncCommunityTracks(20);
    expect(throttledOriginCalls).toBe(callsBeforeSecondSync);
  });

  it('handles setEndpoints, concurrent sync re-entrancy guard, and Relay outages gracefully', async () => {
    const auth = await makeSignedInAuth({
      did: 'did:plc:selfonly',
      handle: 'selfonly.bsky.social',
      pdsUrl: 'https://pds.selfonly.example',
    });
    const hub = new CommunityTrackHub(auth, {
      relayUrl: 'https://relay-old.test',
      slingshotUrl: 'https://slingshot.test',
      publicAppViewUrl: '',
    });
    hub.setEndpoints({ relayUrl: 'https://relay-new.test' });

    const seenRelayUrls: string[] = [];
    stubFetch(async (input) => {
      const url = urlOf(input);
      if (url.includes('listReposByCollection')) {
        seenRelayUrls.push(url);
        await new Promise((r) => setTimeout(r, 15));
        return jsonResponse({ error: 'RelayDown' }, 503);
      }
      if (url.includes('resolveMiniDoc')) {
        return jsonResponse({
          did: 'did:plc:selfonly',
          handle: 'selfonly.bsky.social',
          pds: 'https://pds.selfonly.example',
        });
      }
      if (url.includes('listRecords')) {
        return jsonResponse({
          records: [
            {
              uri: `at://did:plc:selfonly/${ATPROTO_TRACK_NSID}/t-own`,
              cid: 'bafyown',
              value: trackToRawRecord(trackFixtureA),
            },
          ],
        });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    // Fire two sync calls concurrently — second must hit the syncing re-entrancy guard!
    const [s1, s2] = await Promise.all([hub.syncCommunityTracks(), hub.syncCommunityTracks()]);
    expect(s2.syncing).toBe(true);
    expect(s1.syncing).toBe(false);
    expect(seenRelayUrls).toHaveLength(1);
    expect(seenRelayUrls[0]).toContain('https://relay-new.test/');
    // Even with Relay down, signed-in user's own tracks still synced
    expect(hub.getStatus().communityCount).toBe(1);
  });
});
