import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { ALL_CARS } from '../src/content/cars';
import { ALL_TRACKS } from '../src/content/tracks';
import { toBase64Url } from '../src/sim/codecUtils';
import { encodeInputProof, InputProofRecorder, type InputProofData } from '../src/sim/inputProof';
import { RaceSimulation } from '../src/sim/raceState';
import { TrackSpline } from '../src/sim/spline';
import {
  SIM_VERSION,
  type CarSpec,
  type GhostReplayData,
  type TrackDefinition,
} from '../src/sim/types';
import { AtprotoAuthManager } from '../src/storage/atprotoAuth';
import {
  AtprotoLeaderboardProvider,
  type LiveJetstreamEvent,
} from '../src/storage/atprotoLeaderboard';
import { encodeGhostCode, GhostRecorder, synthesizeParGhost } from '../src/storage/ghostCodec';
import { ATPROTO_LAP_NSID, LocalLeaderboardProvider } from '../src/storage/leaderboard';
import { clearRefereeKeyCache, REFEREE_STAMP_PREFIX } from '../src/storage/refereeClient';

const VALID_AVATAR = 'https://cdn.bsky.app/img/avatar/plain/did:plc:racer/bafkreiabc@jpeg';

type FetchHandler = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

interface RecordedFixture {
  ghost: GhostReplayData;
  proof: InputProofData;
  ghostCode: string;
  inputProof: string;
}

function recordSoloLap(
  track: TrackDefinition,
  car: CarSpec,
  handle: string,
  difficulty: 'novice' | 'pro' | 'ace',
  rngSeed: number,
  anchor?: string,
): { ghost: GhostReplayData; proof: InputProofData } {
  const sim = new RaceSimulation({
    track,
    playerSpec: car,
    allSpecs: [car],
    aiCount: 0,
    difficulty,
    laps: 2,
    manualTransmission: false,
    playerName: handle,
    rngSeed,
    timeAttack: true,
  });
  const ghostRec = new GhostRecorder(track.id, car.id, handle);
  const proofRec = new InputProofRecorder(track.id, car.id, handle, false, anchor);
  let ghost: GhostReplayData | null = null;
  let proof: InputProofData | null = null;

  for (let i = 0; i < 60 * 120; i++) {
    sim.step(
      1 / 60,
      { throttle: 0, brake: 0, steer: 0, drift: false },
      {
        autopilotPlayer: true,
        onFixedStep: (dt) => {
          const p = sim.lastTimeAttackTick
            ? proofRec.recordTick(sim.lastTimeAttackTick, sim.playerCar)
            : null;
          const g = ghostRec.recordStep(sim.playerCar, dt);
          if (g && !ghost) {
            ghost = g;
            proof = p;
          }
        },
      },
    );
    if (ghost) break;
  }
  if (!ghost || !proof) {
    throw new Error(`Failed to record deterministic solo lap fixture on ${track.id}`);
  }
  return { ghost, proof };
}

function urlOf(input: string | URL | Request): string {
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.href;
  return input.url;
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

function createSignedInAuthMock(
  did: string,
  handle: string,
  publishImpl?: AtprotoAuthManager['publishLapRecord'],
): AtprotoAuthManager {
  const auth = new AtprotoAuthManager({ publicAppViewUrl: '' });
  vi.spyOn(auth, 'getSession').mockReturnValue({
    did,
    handle,
    pdsUrl: 'https://pds.self.example',
    authMethod: 'app-password',
  });
  vi.spyOn(auth, 'isSignedIn').mockReturnValue(true);
  if (publishImpl) {
    vi.spyOn(auth, 'publishLapRecord').mockImplementation(publishImpl);
  }
  return auth;
}

function makeFakeIdbRequest<T>(getResult: () => T) {
  const listeners = new Map<string, Array<() => void>>();
  const req = {
    get result() {
      return getResult();
    },
    addEventListener(type: string, cb: () => void) {
      const arr = listeners.get(type) ?? [];
      arr.push(cb);
      listeners.set(type, arr);
    },
  };
  queueMicrotask(() => {
    for (const cb of listeners.get('upgradeneeded') ?? []) cb();
    for (const cb of listeners.get('success') ?? []) cb();
  });
  return req;
}

class MockWebSocket {
  static instances: MockWebSocket[] = [];
  readonly url: string;
  closed = false;
  private listeners = new Map<string, Set<(ev: { data?: string }) => void>>();

  constructor(url: string) {
    this.url = url;
    MockWebSocket.instances.push(this);
  }

  addEventListener(type: string, cb: (ev: { data?: string }) => void): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(cb);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.dispatch('close', {});
  }

  dispatch(type: string, ev: { data?: string }): void {
    for (const cb of this.listeners.get(type) ?? []) {
      cb(ev);
    }
  }
}

let track: TrackDefinition;
let vectra: CarSpec;
let corsa: CarSpec;
let fastFix: RecordedFixture;
let slowFix: RecordedFixture;
let flyingGhostCode: string;
let parGhostCode: string;
let parGhostLapMs: number;
let parGhostSectors: number[];
let spoofedKeiGhostCode: string;

beforeAll(async () => {
  track = ALL_TRACKS[0];
  vectra = ALL_CARS.find((c) => c.id === 'vectra-f94')!;
  corsa = ALL_CARS.find((c) => c.id === 'corsa-stratos')!;

  const anchor = 'referee:0123456789abcdef01234567';
  const rawFast = recordSoloLap(track, vectra, 'fast.bsky.social', 'ace', 77, anchor);
  fastFix = {
    ...rawFast,
    ghostCode: await encodeGhostCode(rawFast.ghost),
    inputProof: await encodeInputProof(rawFast.proof),
  };

  const rawSlow = recordSoloLap(track, corsa, 'slow.bsky.social', 'novice', 202);
  slowFix = {
    ...rawSlow,
    ghostCode: await encodeGhostCode(rawSlow.ghost),
    inputProof: await encodeInputProof(rawSlow.proof),
  };

  flyingGhostCode = await encodeGhostCode({
    ...fastFix.ghost,
    samples: fastFix.ghost.samples.map((s, idx) => (idx === 35 ? { ...s, yOffset: 5.5 } : s)),
  });
  spoofedKeiGhostCode = await encodeGhostCode({ ...fastFix.ghost, carId: 'kaze-kei' });

  const parGhost = synthesizeParGhost(new TrackSpline(track), 'gold', vectra.id);
  parGhostCode = await encodeGhostCode(parGhost);
  parGhostLapMs = parGhost.lapMs;
  parGhostSectors = parGhost.sectorMs;
});

afterEach(() => {
  MockWebSocket.instances = [];
  clearRefereeKeyCache();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('LocalLeaderboardProvider (memory fallback)', () => {
  it('submits runs, sorts by lapMs & createdAt, slices limit, sanitizes handles, lists tracks, and deletes runs', async () => {
    const lb = new LocalLeaderboardProvider();
    expect(lb.mode).toBe('local');
    expect(await lb.fetchTopRuns(track.id)).toEqual([]);
    expect(await lb.fetchPersonalBest(track.id)).toBeNull();
    expect(await lb.listRecordedTrackIds()).toEqual([]);

    const rSlow = await lb.submitRun({
      handle: 'slow-racer-with-a-very-long-handle-over-24-chars',
      trackId: track.id,
      carId: corsa.id,
      lapMs: 32_000,
      sectorMs: [8000, 16000, 24000],
      simVersion: SIM_VERSION,
    });
    expect(rSlow.id).toMatch(/^local-/);
    expect(rSlow.$type).toBe(ATPROTO_LAP_NSID);
    expect(rSlow.handle).toHaveLength(24);

    await new Promise((r) => setTimeout(r, 3));
    const rFastFirst = await lb.submitRun({
      id: 'run-tie-1',
      handle: '',
      trackId: track.id,
      carId: vectra.id,
      lapMs: 25_000,
      sectorMs: [6000, 12000, 18500],
      simVersion: SIM_VERSION,
    });
    expect(rFastFirst.handle).toBe('YOU');

    await new Promise((r) => setTimeout(r, 3));
    const rFastSecond = await lb.submitRun({
      id: 'run-tie-2',
      handle: 'second',
      trackId: track.id,
      carId: vectra.id,
      lapMs: 25_000,
      sectorMs: [6000, 12000, 18500],
      simVersion: SIM_VERSION,
    });

    const otherTrackId = ALL_TRACKS[1].id;
    const rOther = await lb.submitRun({
      id: 'run-other',
      handle: 'other',
      trackId: otherTrackId,
      carId: vectra.id,
      lapMs: 29_000,
      sectorMs: [],
      simVersion: SIM_VERSION,
    });

    const top2 = await lb.fetchTopRuns(track.id, 2);
    expect(top2.map((r) => r.id)).toEqual(['run-tie-1', 'run-tie-2']);
    expect(top2[0].createdAt <= top2[1].createdAt).toBe(true);

    const pb = await lb.fetchPersonalBest(track.id);
    expect(pb?.id).toBe('run-tie-1');

    const trackIds = await lb.listRecordedTrackIds();
    expect(trackIds.sort()).toEqual([otherTrackId, track.id].sort());

    await lb.deleteRun('does-not-exist');
    await lb.deleteRun(rFastFirst.id!);
    expect((await lb.fetchPersonalBest(track.id))?.id).toBe(rFastSecond.id);

    await lb.deleteRun(rOther.id!);
    expect(await lb.listRecordedTrackIds()).toEqual([track.id]);
  });

  it('stores and deduplicates BSC1 ghost codes via importGhostCode and submitRun, and rejects corrupt codes', async () => {
    const lb = new LocalLeaderboardProvider();

    const imported = await lb.importGhostCode(
      `Race my ghost: https://circuit.example/#ghost=${fastFix.ghostCode} !`,
    );
    expect(imported.ghost.trackId).toBe(track.id);
    expect(imported.ghost.lapMs).toBe(fastFix.ghost.lapMs);
    expect(imported.record.ghostCode).toBe(fastFix.ghostCode);

    const dup = await lb.importGhostCode(fastFix.ghostCode);
    expect(dup.record.id).toBe(imported.record.id);
    expect(await lb.fetchTopRuns(track.id, 10)).toHaveLength(1);

    await expect(lb.importGhostCode('BSC1:corrupted_invalid_payload')).rejects.toThrow(
      /checksum|invalid|truncated|corrupt/i,
    );
  });

  it('falls back cleanly to memory storage when indexedDB.open throws', async () => {
    vi.stubGlobal('indexedDB', {
      open: () => {
        throw new Error('Private browsing blocked IDB');
      },
    });
    const lb = new LocalLeaderboardProvider();
    const saved = await lb.submitRun({
      handle: 'private',
      trackId: track.id,
      carId: vectra.id,
      lapMs: 28_000,
      sectorMs: [],
      simVersion: SIM_VERSION,
    });
    expect((await lb.fetchPersonalBest(track.id))?.id).toBe(saved.id);
  });

  it('persists, queries, lists tracks, and deletes runs through IndexedDB when available', async () => {
    const records = new Map<string, Record<string, unknown>>();

    const fakeStore = {
      createIndex: vi.fn<() => void>(),
      put: (row: Record<string, unknown>) => {
        records.set(String(row.id), row);
      },
      delete: (id: string) => {
        records.delete(id);
      },
      getAll: () => makeFakeIdbRequest(() => Array.from(records.values())),
      index: () => ({
        getAll: (key: { value: string }) =>
          makeFakeIdbRequest(() =>
            Array.from(records.values()).filter((r) => r.trackId === key.value),
          ),
      }),
    };

    const fakeDb = {
      objectStoreNames: { contains: () => false },
      createObjectStore: () => fakeStore,
      transaction: () => {
        const listeners = new Map<string, Array<() => void>>();
        queueMicrotask(() => {
          for (const cb of listeners.get('complete') ?? []) cb();
        });
        return {
          objectStore: () => fakeStore,
          addEventListener(type: string, cb: () => void) {
            const arr = listeners.get(type) ?? [];
            arr.push(cb);
            listeners.set(type, arr);
          },
        };
      },
    };

    vi.stubGlobal('IDBKeyRange', { only: (value: string) => ({ value }) });
    vi.stubGlobal('indexedDB', { open: () => makeFakeIdbRequest(() => fakeDb) });

    const lb = new LocalLeaderboardProvider();
    const r1 = await lb.submitRun({
      id: 'idb-1',
      handle: 'idb-driver',
      trackId: track.id,
      carId: vectra.id,
      lapMs: 26_500,
      sectorMs: [6500, 13000, 19500],
      simVersion: SIM_VERSION,
    });
    expect(await lb.listRecordedTrackIds()).toEqual([track.id]);
    expect((await lb.fetchTopRuns(track.id, 5)).map((r) => r.id)).toEqual(['idb-1']);

    await lb.deleteRun(r1.id!);
    expect(await lb.fetchTopRuns(track.id, 5)).toEqual([]);
  });
});

describe('AtprotoLeaderboardProvider', () => {
  it('supports local fallback, global & following scopes, uniqueDrivers toggle, and setRelayUrl reset', async () => {
    const auth = createSignedInAuthMock('did:plc:me', 'me.bsky.social');
    const local = new LocalLeaderboardProvider();
    await local.submitRun({
      id: 'local-only-1',
      handle: 'me.bsky.social',
      trackId: track.id,
      carId: corsa.id,
      lapMs: slowFix.ghost.lapMs,
      sectorMs: slowFix.ghost.sectorMs,
      simVersion: SIM_VERSION,
      ghostCode: slowFix.ghostCode,
    });

    const provider = new AtprotoLeaderboardProvider(auth, local, {
      relayUrl: 'https://relay-a.test',
      slingshotUrl: 'https://slingshot.test',
      publicAppViewUrl: 'https://appview.test',
    });

    expect(provider.getSyncStatus()).toEqual({
      jetstreamConnected: false,
      discoveredRepos: 0,
      syncedRepos: 0,
      hasMoreRepos: false,
      rateLimited: false,
      syncing: false,
      lastSyncMs: null,
      error: null,
    });

    const fallbackRuns = await provider.fetchTopRuns(track.id, 10);
    expect(fallbackRuns).toHaveLength(1);
    expect(fallbackRuns[0].id).toBe('local-only-1');
    expect((await provider.fetchPersonalBest(track.id))?.id).toBe('local-only-1');

    const fetchMock = stubFetch(async (input) => {
      const url = urlOf(input);
      if (url.includes('app.bsky.graph.getFollows')) {
        return jsonResponse({ follows: [{ did: 'did:plc:friend' }, { did: 'did:plc:nonplayer' }] });
      }
      if (url.includes('listReposByCollection')) {
        return jsonResponse({
          repos: [{ did: 'did:plc:friend' }, { did: 'did:plc:stranger' }],
        });
      }
      if (url.includes('resolveMiniDoc')) {
        const did = new URL(url).searchParams.get('identifier') ?? '';
        return jsonResponse({
          did,
          handle: `${did.slice(8)}.bsky.social`,
          pds: 'https://pds.shared.example',
        });
      }
      if (url.includes('app.bsky.actor.getProfile')) {
        const actor = new URL(url).searchParams.get('actor') ?? '';
        return jsonResponse({
          did: actor,
          handle: `${actor.slice(8)}.bsky.social`,
          avatar: VALID_AVATAR,
        });
      }
      if (url.includes('listRecords')) {
        const repo = new URL(url).searchParams.get('repo');
        if (repo === 'did:plc:stranger') {
          return jsonResponse({
            records: [
              {
                uri: `at://${repo}/${ATPROTO_LAP_NSID}/r-fast`,
                cid: 'bafy1',
                value: {
                  trackId: track.id,
                  carId: vectra.id,
                  lapMs: fastFix.ghost.lapMs,
                  sectorMs: fastFix.ghost.sectorMs,
                  simVersion: SIM_VERSION,
                  ghostCode: fastFix.ghostCode,
                  inputProof: fastFix.inputProof,
                  proofHash: fastFix.proof.proofHash,
                  anchor: fastFix.proof.anchor,
                  createdAt: '2026-12-25T10:00:00.000Z',
                },
              },
              {
                uri: `at://${repo}/${ATPROTO_LAP_NSID}/r-slow`,
                cid: 'bafy2',
                value: {
                  trackId: track.id,
                  carId: corsa.id,
                  lapMs: slowFix.ghost.lapMs,
                  sectorMs: slowFix.ghost.sectorMs,
                  simVersion: SIM_VERSION,
                  ghostCode: slowFix.ghostCode,
                  createdAt: '2026-12-25T10:01:00.000Z',
                },
              },
            ],
          });
        }
        if (repo === 'did:plc:friend') {
          return jsonResponse({
            records: [
              {
                uri: `at://${repo}/${ATPROTO_LAP_NSID}/r-friend`,
                cid: 'bafy3',
                value: {
                  trackId: track.id,
                  carId: corsa.id,
                  lapMs: slowFix.ghost.lapMs,
                  sectorMs: slowFix.ghost.sectorMs,
                  simVersion: SIM_VERSION,
                  ghostCode: slowFix.ghostCode,
                  createdAt: '2026-12-25T10:05:00.000Z',
                },
              },
            ],
          });
        }
        return jsonResponse({ records: [] });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    const status = await provider.syncGlobalBatch();
    expect(status.error).toBeNull();
    expect(status.discoveredRepos).toBe(3);
    expect(status.syncedRepos).toBe(3);

    const globalUnique = await provider.fetchTopRuns(track.id, 10);
    expect(globalUnique).toHaveLength(2);
    expect(globalUnique[0].did).toBe('did:plc:stranger');
    expect(globalUnique[0].replayVerified).toBe(true);
    expect(globalUnique[0].avatar).toBe(VALID_AVATAR);
    expect(globalUnique[1].did).toBe('did:plc:friend');
    expect(globalUnique[1].isCloneSuspect).toBe(true);

    const globalAll = await provider.fetchCachedTrackLeaderboard(track.id, {
      uniqueDrivers: false,
    });
    expect(globalAll).toHaveLength(3);

    const followingBoard = await provider.fetchCachedTrackLeaderboard(track.id, {
      followingOnly: true,
    });
    expect(followingBoard).toHaveLength(1);
    expect(followingBoard[0].did).toBe('did:plc:friend');

    provider.setRelayUrl('https://relay-a.test/');
    provider.setRelayUrl('https://relay-b.test');
    const relayBStatus = await provider.syncGlobalBatch({ force: true });
    expect(relayBStatus.lastSyncMs).not.toBeNull();
    expect(
      fetchMock.mock.calls.some(([req]) => urlOf(req).startsWith('https://relay-b.test/')),
    ).toBe(true);
  });

  it('enforces bounded concurrency, batch cap, Top-K pruning (pinning friends), per-origin 429 cooldown, and kinematic anti-cheat rejection', async () => {
    const auth = createSignedInAuthMock('did:plc:friend09', 'friend09.bsky.social');
    const provider = new AtprotoLeaderboardProvider(auth, undefined, {
      relayUrl: 'https://relay.test',
      slingshotUrl: 'https://slingshot.test',
      publicAppViewUrl: '',
      maxConcurrentFetches: 3,
      maxReposPerSync: 8,
      maxEntriesPerTrack: 4,
      repoCacheTtlMs: 60_000,
    });

    const relayDids = Array.from(
      { length: 14 },
      (_, i) => `did:plc:r${String(i).padStart(2, '0')}`,
    );
    let inFlight = 0;
    let peakInFlight = 0;
    let throttledCalls = 0;
    let honestCalls = 0;

    stubFetch(async (input) => {
      const url = urlOf(input);
      if (url.includes('listReposByCollection')) {
        return jsonResponse({ repos: relayDids.map((did) => ({ did })), cursor: 'page-2' });
      }
      if (url.includes('resolveMiniDoc')) {
        const did = new URL(url).searchParams.get('identifier') ?? '';
        const throttled = /^did:plc:r0[4-7]$/.test(did);
        return jsonResponse({
          did,
          handle: `${did.slice(8)}.bsky.social`,
          pds: throttled ? 'https://throttled.pds.example' : 'https://honest.pds.example',
        });
      }
      if (url.includes('listRecords')) {
        const u = new URL(url);
        const repo = u.searchParams.get('repo') ?? '';
        inFlight++;
        peakInFlight = Math.max(peakInFlight, inFlight);
        await new Promise((r) => setTimeout(r, 4));
        inFlight--;

        if (u.origin === 'https://throttled.pds.example') {
          throttledCalls++;
          return jsonResponse({ error: 'RateLimitExceeded' }, 429);
        }
        honestCalls++;

        if (repo === 'did:plc:r00') {
          return jsonResponse({
            records: [
              {
                uri: `at://${repo}/${ATPROTO_LAP_NSID}/valid-fast`,
                cid: 'bafyfast',
                value: {
                  trackId: track.id,
                  carId: vectra.id,
                  lapMs: fastFix.ghost.lapMs,
                  sectorMs: fastFix.ghost.sectorMs,
                  simVersion: SIM_VERSION,
                  ghostCode: fastFix.ghostCode,
                  createdAt: '2026-12-25T09:00:00.000Z',
                },
              },
              {
                uri: `at://${repo}/${ATPROTO_LAP_NSID}/cheat-noghost`,
                cid: 'bafyc1',
                value: {
                  trackId: track.id,
                  carId: vectra.id,
                  lapMs: 5001,
                  simVersion: SIM_VERSION,
                  createdAt: '2026-12-25T09:00:01.000Z',
                },
              },
              {
                uri: `at://${repo}/${ATPROTO_LAP_NSID}/cheat-fly`,
                cid: 'bafyc2',
                value: {
                  trackId: track.id,
                  carId: vectra.id,
                  lapMs: fastFix.ghost.lapMs,
                  sectorMs: fastFix.ghost.sectorMs,
                  simVersion: SIM_VERSION,
                  ghostCode: flyingGhostCode,
                  createdAt: '2026-12-25T09:00:02.000Z',
                },
              },
              {
                uri: `at://${repo}/${ATPROTO_LAP_NSID}/cheat-kei`,
                cid: 'bafyc3',
                value: {
                  trackId: track.id,
                  carId: 'kaze-kei',
                  lapMs: fastFix.ghost.lapMs,
                  sectorMs: fastFix.ghost.sectorMs,
                  simVersion: SIM_VERSION,
                  ghostCode: spoofedKeiGhostCode,
                  createdAt: '2026-12-25T09:00:03.000Z',
                },
              },
              {
                uri: `at://${repo}/${ATPROTO_LAP_NSID}/cheat-par`,
                cid: 'bafyc4',
                value: {
                  trackId: track.id,
                  carId: vectra.id,
                  lapMs: parGhostLapMs,
                  sectorMs: parGhostSectors,
                  simVersion: SIM_VERSION,
                  ghostCode: parGhostCode,
                  createdAt: '2026-12-25T09:00:04.000Z',
                },
              },
              {
                uri: `at://${repo}/${ATPROTO_LAP_NSID}/cheat-bsc2`,
                cid: 'bafyc5',
                value: {
                  trackId: track.id,
                  carId: vectra.id,
                  lapMs: fastFix.ghost.lapMs,
                  sectorMs: fastFix.ghost.sectorMs,
                  simVersion: SIM_VERSION,
                  ghostCode: fastFix.ghostCode,
                  inputProof: 'BSC2:forgedInvalidPayload',
                  createdAt: '2026-12-25T09:00:05.000Z',
                },
              },
            ],
          });
        }

        return jsonResponse({
          records: [
            {
              uri: `at://${repo}/${ATPROTO_LAP_NSID}/slow-run`,
              cid: `bafy-${repo}`,
              value: {
                trackId: track.id,
                carId: corsa.id,
                lapMs: slowFix.ghost.lapMs,
                sectorMs: slowFix.ghost.sectorMs,
                simVersion: SIM_VERSION,
                ghostCode: slowFix.ghostCode,
                createdAt:
                  repo === 'did:plc:friend09'
                    ? '2026-12-25T11:59:00.000Z'
                    : `2026-12-25T10:00:${repo.slice(-2)}.000Z`,
              },
            },
          ],
        });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    const status = await provider.syncGlobalBatch();
    expect(peakInFlight).toBeGreaterThanOrEqual(2);
    expect(peakInFlight).toBeLessThanOrEqual(3);
    expect(status.rateLimited).toBe(true);
    expect(status.hasMoreRepos).toBe(true);
    expect(throttledCalls).toBeGreaterThan(0);
    expect(throttledCalls).toBeLessThan(4);
    expect(honestCalls).toBe(5);

    const board = await provider.fetchCachedTrackLeaderboard(track.id, { limit: 20 });
    expect(board.some((r) => r.did === 'did:plc:friend09')).toBe(true);
    expect(board[0].did).toBe('did:plc:r00');
    expect(board[0].uri).toBe(`at://did:plc:r00/${ATPROTO_LAP_NSID}/valid-fast`);
    expect(board.some((r) => r.uri?.includes('cheat-'))).toBe(false);

    const slowEntries = board.filter((r) => r.lapMs === slowFix.ghost.lapMs);
    expect(slowEntries[0].isCloneSuspect).toBeUndefined();
    expect(slowEntries.slice(1).every((r) => r.isCloneSuspect === true)).toBe(true);
  });

  it('verifies Ed25519 BSCS1 referee stamps to grant liveAttested on BSC2 laps', async () => {
    const kp = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']);
    const pubJwk = await crypto.subtle.exportKey('jwk', kp.publicKey);
    const refereeOrigin = 'https://referee.test';

    const payloadObj = {
      v: 1,
      iss: refereeOrigin,
      kid: 'ref-key-1',
      did: 'did:plc:attested',
      trackId: track.id,
      carId: vectra.id,
      lapMs: fastFix.ghost.lapMs,
      proofHash: fastFix.proof.proofHash,
      anchor: fastFix.proof.anchor!,
      simMs: fastFix.ghost.lapMs,
      elapsedMs: fastFix.ghost.lapMs + 30,
      verifiedAt: '2026-12-25T12:00:00.000Z',
      tasSuspect: false,
    };
    const payloadB64 = toBase64Url(new TextEncoder().encode(JSON.stringify(payloadObj)));
    const sigBuf = await crypto.subtle.sign(
      'Ed25519',
      kp.privateKey,
      new TextEncoder().encode(payloadB64),
    );
    const stamp = `${REFEREE_STAMP_PREFIX}${payloadB64}.${toBase64Url(new Uint8Array(sigBuf))}`;

    stubFetch(async (input) => {
      const url = urlOf(input);
      if (url === `${refereeOrigin}/.well-known/referee-pubkey.json`) {
        return jsonResponse({ iss: refereeOrigin, kid: 'ref-key-1', alg: 'Ed25519', jwk: pubJwk });
      }
      if (url.includes('com.atproto.repo.getRecord')) {
        return jsonResponse({
          uri: `at://did:plc:attested/${ATPROTO_LAP_NSID}/3llive`,
          cid: 'bafylive',
          value: {
            trackId: track.id,
            carId: vectra.id,
            lapMs: fastFix.ghost.lapMs,
            sectorMs: fastFix.ghost.sectorMs,
            simVersion: SIM_VERSION,
            inputProof: fastFix.inputProof,
            proofHash: fastFix.proof.proofHash,
            anchor: fastFix.proof.anchor,
            refereeStamp: stamp,
            createdAt: '2026-12-25T12:00:00.000Z',
          },
        });
      }
      if (url.includes('app.bsky.actor.getProfile')) {
        return jsonResponse({ did: 'did:plc:attested', handle: 'attested.bsky.social' });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    const auth = new AtprotoAuthManager({ publicAppViewUrl: '' });
    const provider = new AtprotoLeaderboardProvider(auth, undefined, {
      slingshotUrl: 'https://slingshot.test',
      publicAppViewUrl: 'https://appview.test',
    });
    provider.setTrustedRefereeUrl(refereeOrigin);

    const imported = await provider.importAtUriGhost(
      `at://did:plc:attested/${ATPROTO_LAP_NSID}/3llive`,
    );
    expect(imported.record.replayVerified).toBe(true);
    expect(imported.record.liveAttested).toBe(true);
    expect(imported.record.ghostCode?.startsWith('BSC1:')).toBe(true);
    expect(imported.ghost.handle).toBe('attested.bsky.social');
  });

  it('submitRunDetailed preserves local-first durability on PDS HTTP 500, upgrades local ID on success, and supports publishExistingLocalRun', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    let shouldFailPds = true;

    const auth = createSignedInAuthMock(
      'did:plc:driver1',
      'driver1.bsky.social',
      async (params) => {
        if (shouldFailPds) {
          throw new Error('PDS createRecord failed (HTTP 500): simulated outage');
        }
        const uri = `at://did:plc:driver1/${ATPROTO_LAP_NSID}/3lpub99`;
        return {
          uri,
          cid: 'bafypub99',
          record: {
            id: uri,
            $type: ATPROTO_LAP_NSID,
            uri,
            cid: 'bafypub99',
            did: 'did:plc:driver1',
            handle: 'driver1.bsky.social',
            trackId: params.trackId,
            carId: params.carId,
            lapMs: params.lapMs,
            sectorMs: params.sectorMs,
            simVersion: params.simVersion,
            ghostCode: params.ghostCode,
            createdAt: '2026-12-25T13:00:00.000Z',
          },
        };
      },
    );

    const provider = new AtprotoLeaderboardProvider(auth);

    const failed = await provider.submitRunDetailed(
      {
        handle: 'driver1.bsky.social',
        trackId: track.id,
        carId: vectra.id,
        lapMs: fastFix.ghost.lapMs,
        sectorMs: fastFix.ghost.sectorMs,
        simVersion: SIM_VERSION,
        ghostCode: fastFix.ghostCode,
      },
      { autoPublish: true },
    );
    expect(failed.savedLocally).toBe(true);
    expect(failed.publishedToPds).toBe(false);
    expect(failed.publishError).toContain('HTTP 500');
    expect(warnSpy).toHaveBeenCalledTimes(1);
    const localAfterFail = await provider.local.fetchTopRuns(track.id, 10);
    expect(localAfterFail).toHaveLength(1);
    expect(localAfterFail[0].id).toBe(failed.record.id);

    shouldFailPds = false;
    const upgraded = await provider.publishExistingLocalRun(failed.record);
    expect(upgraded.uri).toBe(`at://did:plc:driver1/${ATPROTO_LAP_NSID}/3lpub99`);
    const localAfterUpgrade = await provider.local.fetchTopRuns(track.id, 10);
    expect(localAfterUpgrade).toHaveLength(1);
    expect(localAfterUpgrade[0].id).toBe(upgraded.uri);
    expect((await provider.fetchCachedTrackLeaderboard(track.id))[0].uri).toBe(upgraded.uri);

    const localOnly = await provider.submitRunDetailed(
      {
        handle: 'driver1.bsky.social',
        trackId: track.id,
        carId: corsa.id,
        lapMs: slowFix.ghost.lapMs,
        sectorMs: slowFix.ghost.sectorMs,
        simVersion: SIM_VERSION,
        ghostCode: slowFix.ghostCode,
      },
      { autoPublish: false },
    );
    expect(localOnly.savedLocally).toBe(true);
    expect(localOnly.publishedToPds).toBe(false);
    expect(localOnly.publishError).toBeNull();

    const pubRecord = await provider.submitRun({
      handle: 'driver1.bsky.social',
      trackId: ALL_TRACKS[1].id,
      carId: vectra.id,
      lapMs: 29_500,
      sectorMs: [7000, 14000, 21000],
      simVersion: SIM_VERSION,
    });
    expect(pubRecord.uri).toBe(`at://did:plc:driver1/${ATPROTO_LAP_NSID}/3lpub99`);
  });

  it('imports BSC1 ghost codes, BSC2 input proofs, and rejects invalid AT-URI ghosts or forged proofs', async () => {
    const auth = new AtprotoAuthManager({ publicAppViewUrl: '' });
    const provider = new AtprotoLeaderboardProvider(auth, undefined, {
      slingshotUrl: 'https://slingshot.test',
      publicAppViewUrl: '',
    });

    const gRes = await provider.importGhostCode(slowFix.ghostCode);
    expect(gRes.ghost.lapMs).toBe(slowFix.ghost.lapMs);

    const pRes = await provider.importInputProofCode(fastFix.inputProof);
    expect(pRes.record.replayVerified).toBe(true);
    expect(pRes.record.kinematicVerified).toBe(true);
    expect(pRes.record.proofHash).toBe(fastFix.proof.proofHash);
    expect(pRes.ghost.lapMs).toBe(fastFix.ghost.lapMs);

    await expect(provider.importInputProofCode('BSC2:not_a_real_proof')).rejects.toThrow(
      /BSC2 input proof rejected/,
    );

    stubFetch(async () =>
      jsonResponse({
        uri: `at://did:plc:cheater/${ATPROTO_LAP_NSID}/3lfly`,
        cid: 'bafyfly',
        value: {
          trackId: track.id,
          carId: vectra.id,
          lapMs: fastFix.ghost.lapMs,
          sectorMs: fastFix.ghost.sectorMs,
          simVersion: SIM_VERSION,
          ghostCode: flyingGhostCode,
          createdAt: '2026-12-25T12:00:00.000Z',
        },
      }),
    );
    await expect(
      provider.importAtUriGhost(`at://did:plc:cheater/${ATPROTO_LAP_NSID}/3lfly`),
    ).rejects.toThrow(/INVALID_ALTITUDE/);
  });

  it('streams live Jetstream commits (upsert, throttle, cheat drop, delete) and cleans up WebSocket on unsubscribe', async () => {
    vi.stubGlobal('WebSocket', MockWebSocket);
    stubFetch(async (input) => {
      const url = urlOf(input);
      if (url.includes('resolveMiniDoc')) {
        return jsonResponse({
          did: 'did:plc:livewr',
          handle: 'livewr.bsky.social',
          pds: 'https://pds.livewr.example',
        });
      }
      if (url.includes('app.bsky.actor.getProfile')) {
        return jsonResponse({
          did: 'did:plc:livewr',
          handle: 'livewr.bsky.social',
          avatar: VALID_AVATAR,
        });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    const auth = new AtprotoAuthManager({ publicAppViewUrl: '' });
    const provider = new AtprotoLeaderboardProvider(auth, undefined, {
      jetstreamUrl: 'wss://jetstream.test/subscribe',
      slingshotUrl: 'https://slingshot.test',
      publicAppViewUrl: 'https://appview.test',
    });

    const events: LiveJetstreamEvent[] = [];
    const unsubscribe = provider.subscribeLive((ev) => events.push(ev));

    expect(MockWebSocket.instances).toHaveLength(1);
    const ws = MockWebSocket.instances[0];
    expect(ws.url).toBe(
      `wss://jetstream.test/subscribe?wantedCollections=${encodeURIComponent(ATPROTO_LAP_NSID)}`,
    );

    ws.dispatch('open', {});
    expect(provider.getSyncStatus().jetstreamConnected).toBe(true);
    expect(events[0]).toEqual({ type: 'connected' });

    // 1. Malformed JSON & unrelated collection ignored safely
    ws.dispatch('message', { data: '{bad-json' });
    ws.dispatch('message', {
      data: JSON.stringify({
        did: 'did:plc:other',
        kind: 'commit',
        commit: { collection: 'app.bsky.feed.post', rkey: '1', operation: 'create', record: {} },
      }),
    });

    // 2. Invalid flying cheat commit silently dropped
    ws.dispatch('message', {
      data: JSON.stringify({
        did: 'did:plc:livecheat',
        kind: 'commit',
        commit: {
          collection: ATPROTO_LAP_NSID,
          rkey: '3lcheat',
          operation: 'create',
          cid: 'bafyc',
          record: {
            trackId: track.id,
            carId: vectra.id,
            lapMs: fastFix.ghost.lapMs,
            sectorMs: fastFix.ghost.sectorMs,
            simVersion: SIM_VERSION,
            ghostCode: flyingGhostCode,
            createdAt: '2026-12-25T14:00:00.000Z',
          },
        },
      }),
    });

    // 3. Valid BSC2 WR commit -> verified, enriched, cached, and emitted!
    const liveUri = `at://did:plc:livewr/${ATPROTO_LAP_NSID}/3lwr1`;
    ws.dispatch('message', {
      data: JSON.stringify({
        did: 'did:plc:livewr',
        kind: 'commit',
        commit: {
          collection: ATPROTO_LAP_NSID,
          rkey: '3lwr1',
          operation: 'create',
          cid: 'bafywr1',
          record: {
            trackId: track.id,
            carId: vectra.id,
            lapMs: fastFix.ghost.lapMs,
            sectorMs: fastFix.ghost.sectorMs,
            simVersion: SIM_VERSION,
            ghostCode: fastFix.ghostCode,
            inputProof: fastFix.inputProof,
            proofHash: fastFix.proof.proofHash,
            anchor: fastFix.proof.anchor,
            createdAt: '2026-12-25T14:01:00.000Z',
          },
        },
      }),
    });

    // 4. Immediate second commit from same DID is throttled (<5s)!
    ws.dispatch('message', {
      data: JSON.stringify({
        did: 'did:plc:livewr',
        kind: 'commit',
        commit: {
          collection: ATPROTO_LAP_NSID,
          rkey: '3lwr2',
          operation: 'create',
          cid: 'bafywr2',
          record: {
            trackId: track.id,
            carId: corsa.id,
            lapMs: slowFix.ghost.lapMs,
            sectorMs: slowFix.ghost.sectorMs,
            simVersion: SIM_VERSION,
            ghostCode: slowFix.ghostCode,
            createdAt: '2026-12-25T14:01:01.000Z',
          },
        },
      }),
    });

    await vi.waitFor(() => {
      expect(events.filter((e) => e.type === 'lap_upsert')).toHaveLength(1);
    });

    const upsert = events.find((e) => e.type === 'lap_upsert');
    expect(upsert?.uri).toBe(liveUri);
    expect(upsert?.entry?.handle).toBe('livewr.bsky.social');
    expect(upsert?.entry?.replayVerified).toBe(true);
    expect((await provider.fetchCachedTrackLeaderboard(track.id)).map((r) => r.uri)).toEqual([
      liveUri,
    ]);

    // 5. Delete commit removes entry and emits lap_delete
    ws.dispatch('message', {
      data: JSON.stringify({
        did: 'did:plc:livewr',
        kind: 'commit',
        commit: {
          collection: ATPROTO_LAP_NSID,
          rkey: '3lwr1',
          operation: 'delete',
        },
      }),
    });
    await vi.waitFor(() => {
      expect(events.some((e) => e.type === 'lap_delete' && e.uri === liveUri)).toBe(true);
    });
    expect(await provider.fetchCachedTrackLeaderboard(track.id)).toEqual([]);

    // 6. Socket error triggers close & schedules reconnect; unsubscribe cancels timer cleanly
    ws.dispatch('error', {});
    expect(ws.closed).toBe(true);
    expect(events.some((e) => e.type === 'disconnected')).toBe(true);
    expect(provider.getSyncStatus().jetstreamConnected).toBe(false);

    unsubscribe();
    expect(provider.getSyncStatus().jetstreamConnected).toBe(false);
  });

  it('guards empty Relay with many follows, handles loadMore pagination, signed-out following scope, and Relay errors', async () => {
    // 1. Signed-out followingOnly returns empty set/board without fetching follows
    const signedOutAuth = new AtprotoAuthManager({ publicAppViewUrl: '' });
    const signedOutProvider = new AtprotoLeaderboardProvider(signedOutAuth, undefined, {
      relayUrl: 'https://relay-down.test',
      publicAppViewUrl: '',
    });
    expect((await signedOutProvider.getFollowDidSet()).size).toBe(0);
    expect(
      await signedOutProvider.fetchCachedTrackLeaderboard(track.id, { followingOnly: true }),
    ).toEqual([]);

    stubFetch(async () => jsonResponse({ error: 'RelayDown' }, 503));
    const errStatus = await signedOutProvider.syncGlobalBatch();
    expect(errStatus.syncing).toBe(false);
    expect(errStatus.error).toContain('HTTP 503');

    // 2. Signed-in with 50 follows + empty Relay -> MUST fetch ONLY self (1 PDS call, never 50!)
    const signedInAuth = createSignedInAuthMock('did:plc:selfonly', 'selfonly.bsky.social');
    let listCalls = 0;
    let relayPageIdx = 0;
    stubFetch(async (input) => {
      const url = urlOf(input);
      if (url.includes('app.bsky.graph.getFollows')) {
        return jsonResponse({
          follows: Array.from({ length: 50 }, (_, i) => ({ did: `did:plc:nf${i}` })),
        });
      }
      if (url.includes('listReposByCollection')) {
        relayPageIdx++;
        if (relayPageIdx === 1) return jsonResponse({ repos: [] });
        return jsonResponse({ repos: [{ did: 'did:plc:page2' }] });
      }
      if (url.includes('resolveMiniDoc')) {
        const did = new URL(url).searchParams.get('identifier') ?? '';
        return jsonResponse({
          did,
          handle: `${did.slice(8)}.bsky.social`,
          pds: 'https://pds.ok.example',
        });
      }
      if (url.includes('listRecords')) {
        listCalls++;
        return jsonResponse({ records: [] });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    const p2 = new AtprotoLeaderboardProvider(signedInAuth, undefined, {
      relayUrl: 'https://relay-empty.test',
      slingshotUrl: 'https://slingshot.test',
      publicAppViewUrl: 'https://appview.test',
    });
    const emptyStatus = await p2.syncGlobalBatch({ followingOnly: true });
    expect(listCalls).toBe(1);
    expect(emptyStatus.discoveredRepos).toBe(1);
    expect(emptyStatus.syncedRepos).toBe(1);
    expect(emptyStatus.hasMoreRepos).toBe(false);
  });
});
