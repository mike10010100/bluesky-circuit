import { describe, expect, it, vi } from 'vitest';
import { resolveTimeAttackGhostPack } from '../src/app/ghostPack';
import { PROGRESS_CARS } from '../src/content/cars';
import { ALL_TRACKS } from '../src/content/tracks';
import { computeSectorSplitFeedback } from '../src/sim/racecraft';
import { RaceSimulation } from '../src/sim/raceState';
import { SIM_VERSION, type LapRecord } from '../src/sim/types';
import { AtprotoAuthManager } from '../src/storage/atprotoAuth';
import {
  AtprotoLeaderboardProvider,
  findRivalCrownAlerts,
} from '../src/storage/atprotoLeaderboard';
import { encodeGhostCode, synthesizeParGhost } from '../src/storage/ghostCodec';
import {
  createDefaultSaveData,
  deserializeSaveData,
  recordDailyCompletion,
  serializeSaveData,
} from '../src/storage/saveData';

function makeRecord(overrides: Partial<LapRecord> = {}): LapRecord {
  return {
    did: 'did:plc:racer1',
    handle: 'racer1.bsky.social',
    trackId: 'riviera-sunway',
    carId: 'vectra-f94',
    lapMs: 30_000,
    sectorMs: [7500, 15000, 22500],
    simVersion: SIM_VERSION,
    createdAt: '2026-12-30T10:00:00.000Z',
    ...overrides,
  };
}

describe('Live S1/S2/S3 sector split feedback', () => {
  it('classifies purple, green, red, neutral, and rejects out-of-range inputs', () => {
    expect(computeSectorSplitFeedback(-1, 5000, [6000], [6000])).toBeNull();
    expect(computeSectorSplitFeedback(3, 5000, [6000], [6000])).toBeNull();
    expect(computeSectorSplitFeedback(0, 0, [6000], [6000])).toBeNull();

    const neutral = computeSectorSplitFeedback(0, 7420, null, null);
    expect(neutral?.status).toBe('neutral');
    expect(neutral?.label).toBe('S1 7.42s');
    expect(neutral?.deltaMs).toBeNull();

    const purple = computeSectorSplitFeedback(1, 14820, [7500, 15000, 22500], [7600, 14900, 22600]);
    expect(purple?.status).toBe('purple');
    expect(purple?.label).toBe('S2 -0.18s');

    const green = computeSectorSplitFeedback(1, 14950, [7500, 15000, 22500], [7600, 14800, 22600]);
    expect(green?.status).toBe('green');
    expect(green?.label).toBe('S2 -0.05s');

    const red = computeSectorSplitFeedback(2, 22740, [7500, 15000, 22500], [7600, 14900, 22600]);
    expect(red?.status).toBe('red');
    expect(red?.label).toBe('S3 +0.24s');
  });
});

describe('Daily Circuit Challenge streak tracking', () => {
  it('starts, holds idempotently same-day, increments consecutively, resets on gap, and round-trips save JSON', () => {
    const base = createDefaultSaveData(ALL_TRACKS, PROGRESS_CARS);
    const day1 = recordDailyCompletion(base, '2026-12-28');
    expect(day1.dailyStreak).toBe(1);
    expect(day1.bestDailyStreak).toBe(1);
    expect(day1.lastDailyDateUtc).toBe('2026-12-28');

    const sameDay = recordDailyCompletion(day1, '2026-12-28');
    expect(sameDay).toBe(day1);

    const day2 = recordDailyCompletion(day1, '2026-12-29');
    expect(day2.dailyStreak).toBe(2);
    expect(day2.bestDailyStreak).toBe(2);

    const skipped = recordDailyCompletion(day2, '2027-01-02');
    expect(skipped.dailyStreak).toBe(1);
    expect(skipped.bestDailyStreak).toBe(2);

    const invalid = recordDailyCompletion(skipped, 'not-a-date');
    expect(invalid).toBe(skipped);

    const reloaded = deserializeSaveData(serializeSaveData(day2), ALL_TRACKS, PROGRESS_CARS);
    expect(reloaded.dailyStreak).toBe(2);
    expect(reloaded.bestDailyStreak).toBe(2);
    expect(reloaded.lastDailyDateUtc).toBe('2026-12-29');
  });
});

describe('Rival Crown Alerts & Daily anchor leaderboard filtering', () => {
  it('detects only faster followed rivals, picks fastest per track, sorts by smallest gap, and caps at 3', () => {
    const follows = new Set(['did:plc:me', 'did:plc:f1', 'did:plc:f2', 'did:plc:f3', 'did:plc:f4']);
    const trackNames = new Map([
      ['t1', 'Track 1'],
      ['t2', 'Track 2'],
      ['t3', 'Track 3'],
      ['t4', 'Track 4'],
    ]);
    const localPbs = {
      t1: makeRecord({ trackId: 't1', lapMs: 30_000 }),
      t2: makeRecord({ trackId: 't2', lapMs: 30_000 }),
      t3: makeRecord({ trackId: 't3', lapMs: 30_000 }),
      t4: makeRecord({ trackId: 't4', lapMs: 30_000 }),
    };
    const allCachedRecords = [
      // Self record (ignored as rival, updates myBest)
      makeRecord({ did: 'did:plc:me', trackId: 't1', lapMs: 29_500 }),
      // Unfollowed stranger (ignored)
      makeRecord({
        did: 'did:plc:stranger',
        handle: 'stranger.bsky.social',
        trackId: 't1',
        lapMs: 20_000,
      }),
      // Slower friend (ignored)
      makeRecord({ did: 'did:plc:f1', handle: 'slow.bsky.social', trackId: 't1', lapMs: 32_000 }),
      // Two friends beating me on t1 (keeps fastest)
      makeRecord({ did: 'did:plc:f2', handle: 'fast1.bsky.social', trackId: 't1', lapMs: 29_300 }),
      makeRecord({
        did: 'did:plc:f3',
        handle: 'faster1.bsky.social',
        trackId: 't1',
        lapMs: 29_100,
      }),
      // Friends beating me on t2, t3, t4
      makeRecord({ did: 'did:plc:f1', handle: 'f1.bsky.social', trackId: 't2', lapMs: 29_900 }),
      makeRecord({ did: 'did:plc:f2', handle: 'f2.bsky.social', trackId: 't3', lapMs: 29_600 }),
      makeRecord({ did: 'did:plc:f4', handle: 'f4.bsky.social', trackId: 't4', lapMs: 28_000 }),
    ];

    const alerts = findRivalCrownAlerts({
      myDid: 'did:plc:me',
      followDids: follows,
      localPbs,
      allCachedRecords,
      trackNames,
    });
    expect(alerts).toHaveLength(3);
    expect(alerts[0].trackId).toBe('t2');
    expect(alerts[0].gapMs).toBe(100);
    expect(alerts[1].trackId).toBe('t1');
    expect(alerts[1].rivalHandle).toBe('faster1.bsky.social');
    expect(alerts[1].gapMs).toBe(400); // 29500 - 29100
    expect(alerts[2].trackId).toBe('t3');
  });

  it('filters fetchCachedTrackLeaderboard by drand anchorPrefix and resolves up to 4-ghost Rival Packs', async () => {
    const auth = new AtprotoAuthManager();
    const provider = new AtprotoLeaderboardProvider(auth);
    const track = ALL_TRACKS[0];
    const sim = new RaceSimulation({
      track,
      playerSpec: PROGRESS_CARS[0],
      allSpecs: PROGRESS_CARS,
      aiCount: 0,
      difficulty: 'pro',
      raceCc: 200,
      laps: 1,
      manualTransmission: false,
      timeAttack: true,
    });

    const goldGhost = synthesizeParGhost(sim.spline, 'gold', PROGRESS_CARS[0].id);
    const silverGhost = synthesizeParGhost(sim.spline, 'silver', PROGRESS_CARS[0].id);
    const bronzeGhost = synthesizeParGhost(sim.spline, 'bronze', PROGRESS_CARS[0].id);
    const [goldCode, silverCode, bronzeCode] = await Promise.all([
      encodeGhostCode({ ...goldGhost, handle: 'leader.bsky.social' }),
      encodeGhostCode({ ...silverGhost, handle: 'rival.bsky.social' }),
      encodeGhostCode({ ...bronzeGhost, handle: 'pb' }),
    ]);

    const mem = (provider as unknown as { memRecords: Map<string, LapRecord> }).memRecords;
    mem.set(
      'at://did:plc:a/com.mike10010100.blueskycircuit.lap/1',
      makeRecord({
        id: 'at://did:plc:a/com.mike10010100.blueskycircuit.lap/1',
        uri: 'at://did:plc:a/com.mike10010100.blueskycircuit.lap/1',
        did: 'did:plc:a',
        handle: 'leader.bsky.social',
        trackId: track.id,
        lapMs: goldGhost.lapMs,
        ghostCode: goldCode,
        anchor: 'drand:9999:abcdef0123456789',
      }),
    );
    mem.set(
      'at://did:plc:b/com.mike10010100.blueskycircuit.lap/2',
      makeRecord({
        id: 'at://did:plc:b/com.mike10010100.blueskycircuit.lap/2',
        uri: 'at://did:plc:b/com.mike10010100.blueskycircuit.lap/2',
        did: 'did:plc:b',
        handle: 'rival.bsky.social',
        trackId: track.id,
        lapMs: silverGhost.lapMs,
        ghostCode: silverCode,
        anchor: 'referee:non-daily',
      }),
    );

    const dailyOnly = await provider.fetchCachedTrackLeaderboard(track.id, {
      anchorPrefix: 'drand:9999:',
    });
    expect(dailyOnly).toHaveLength(1);
    expect(dailyOnly[0].handle).toBe('leader.bsky.social');

    vi.spyOn(provider, 'fetchPersonalBest').mockResolvedValue(
      makeRecord({
        trackId: track.id,
        lapMs: bronzeGhost.lapMs,
        ghostCode: bronzeCode,
      }),
    );

    const packRes = await resolveTimeAttackGhostPack({
      gameMode: 'time-attack',
      ghostTarget: 'rival-pack',
      importedGhost: null,
      sim,
      leaderboard: provider,
      signedIn: false,
    });
    expect(packRes.pack.length).toBeGreaterThanOrEqual(3);
    expect(packRes.pack.length).toBeLessThanOrEqual(4);
    expect(packRes.pack[0].ghost.handle).toBe('YOU (PB)');
    expect(packRes.primaryGhost).not.toBeNull();
  });
});

describe('Dynamic Bluesky Receipt Card embed uploads', () => {
  it('uploads custom JPEG card bytes for challenge, track forge, and P2P series podium posts, with fallback', async () => {
    const auth = new AtprotoAuthManager();
    const internal = auth as unknown as {
      sessionInfo: { did: string; handle: string; pdsUrl: string; authMethod: string };
      uploadImageBlob: (
        bytes: Uint8Array,
        mime: string,
      ) => Promise<Record<string, unknown> | undefined>;
      createBlueskyFeedPost: (args: {
        embed?: Record<string, unknown>;
      }) => Promise<{ uri: string; cid: string; bskyUrl: string }>;
    };
    internal.sessionInfo = {
      did: 'did:plc:tester',
      handle: 'tester.bsky.social',
      pdsUrl: 'https://bsky.social',
      authMethod: 'app-password',
    };

    const fakeBlob = { $type: 'blob', mimeType: 'image/jpeg', size: 42 };
    const uploadSpy = vi.spyOn(internal, 'uploadImageBlob').mockResolvedValue(fakeBlob);
    const postSpy = vi.spyOn(internal, 'createBlueskyFeedPost').mockResolvedValue({
      uri: 'at://did:plc:tester/app.bsky.feed.post/abc',
      cid: 'cid1',
      bskyUrl: 'https://bsky.app/profile/tester.bsky.social/post/abc',
    });

    const cardBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]);
    await auth.postChallengeToBluesky({
      trackName: 'Riviera Sunway',
      carName: 'Vectra F-94',
      lapTimeStr: '00:28.11',
      shareUrl: 'https://circuit.mike10010100.com/#ghost=at://...',
      cardImageBytes: cardBytes,
    });
    expect(uploadSpy).toHaveBeenCalledWith(cardBytes, 'image/jpeg');
    expect(
      (postSpy.mock.calls[0][0].embed as { external: { thumb: unknown } }).external.thumb,
    ).toBe(fakeBlob);

    await auth.postSeriesPodiumToBluesky({
      roomId: 'ABC1',
      raceCount: 3,
      trackName: 'Riviera Sunway',
      standings: [
        { handle: '@alice', points: 28, wins: 2 },
        { handle: '@bob', points: 22, wins: 1 },
      ],
      shareUrl: 'https://circuit.mike10010100.com/',
      cardImageBytes: cardBytes,
    });
    expect(postSpy).toHaveBeenCalledTimes(2);
    expect(
      (postSpy.mock.calls[1][0].embed as { external: { thumb: unknown } }).external.thumb,
    ).toBe(fakeBlob);

    await auth.postCustomTrackToBluesky({
      trackName: 'Hyper Test',
      tagline: 'Wild 360 loop',
      shareUrl: 'https://circuit.mike10010100.com/#track=BSCT1:...',
      cardImageBytes: cardBytes,
    });
    expect(postSpy).toHaveBeenCalledTimes(3);
  });
});
