import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ALL_TRACKS } from '../src/content/tracks';
import { crc32, deflateRaw, toBase64Url } from '../src/sim/codecUtils';
import type { TrackControlPoint, TrackDefinition } from '../src/sim/types';
import {
  ATPROTO_TRACK_NSID,
  buildTrackShareUrl,
  computeCustomTrackId,
  CUSTOM_TRACK_CUP_ID,
  decodeTrackCode,
  encodeTrackCode,
  extractTrackTargetFromHash,
  extractTrackTargetFromInput,
  TRACK_CODE_PREFIX,
  validateAndBuildCustomTrack,
  type CustomTrackDraft,
} from '../src/storage/customTracks';
import { TRACK_FORGE_TEMPLATES } from '../src/storage/trackForgeTemplates';

function createStorageMock(opts?: {
  throwOnGet?: boolean;
  throwOnSet?: boolean;
}): Storage & { store: Map<string, string> } {
  const store = new Map<string, string>();
  return {
    store,
    get length() {
      return store.size;
    },
    clear() {
      store.clear();
    },
    getItem(key: string) {
      if (opts?.throwOnGet) throw new Error('localStorage read failed');
      return store.has(key) ? (store.get(key) ?? null) : null;
    },
    key(index: number) {
      return Array.from(store.keys())[index] ?? null;
    },
    removeItem(key: string) {
      store.delete(key);
    },
    setItem(key: string, value: string) {
      if (opts?.throwOnSet) throw new Error('localStorage quota exceeded');
      store.set(key, value);
    },
  };
}

function makeRawTrackCode(payloadBytes: Uint8Array, compressed: boolean): string {
  const body = new Uint8Array(1 + payloadBytes.byteLength + 4);
  body[0] = compressed ? 1 : 0;
  body.set(payloadBytes, 1);
  const checksum = crc32(body.subarray(0, 1 + payloadBytes.byteLength));
  new DataView(body.buffer).setUint32(1 + payloadBytes.byteLength, checksum, true);
  return `${TRACK_CODE_PREFIX}${toBase64Url(body)}`;
}

function cloneTrackAsDraft(t: TrackDefinition): CustomTrackDraft {
  return {
    name: t.isCustom ? t.name : `${t.name.slice(0, 26)} REMIX`,
    location: t.location,
    tagline: t.tagline,
    theme: t.theme,
    surface: t.surface,
    surfaceZones: t.surfaceZones ? t.surfaceZones.map((z) => ({ ...z })) : undefined,
    laps: t.laps,
    defaultWidth: t.defaultWidth,
    wallOffset: t.wallOffset,
    seed: t.seed,
    controlPoints: t.controlPoints.map((p) => ({ ...p })),
    stuntFeatures: t.stuntFeatures
      ? (JSON.parse(JSON.stringify(t.stuntFeatures)) as TrackDefinition['stuntFeatures'])
      : {},
    authorHandle: t.authorHandle,
    authorDid: t.authorDid,
    atUri: t.atUri,
  };
}

function baseOvalPoints(): TrackControlPoint[] {
  return TRACK_FORGE_TEMPLATES[5].draft.controlPoints.map((p) => ({ ...p }));
}

function buildValidOvalDraft(overrides?: Partial<CustomTrackDraft>): CustomTrackDraft {
  return {
    name: 'TEST OVAL',
    location: 'TEST ARENA',
    theme: 'coastal',
    surface: 'asphalt',
    laps: 3,
    controlPoints: baseOvalPoints(),
    stuntFeatures: {},
    ...overrides,
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('Track Forge templates & BSCT1 codec round-trip', () => {
  it('validates all 6 TRACK_FORGE_TEMPLATES and round-trips with identical deterministic ct-* IDs', async () => {
    expect(TRACK_FORGE_TEMPLATES).toHaveLength(6);

    for (const tmpl of TRACK_FORGE_TEMPLATES) {
      const res = validateAndBuildCustomTrack({
        ...tmpl.draft,
        authorHandle: 'creator.bsky.social',
      });
      expect(res.ok, `${tmpl.id}: ${res.issues.join('; ')}`).toBe(true);
      expect(res.issues).toEqual([]);
      expect(res.track).toBeDefined();

      const track = res.track!;
      expect(track.id).toMatch(/^ct-[0-9a-f]{8}$/);
      expect(track.cupId).toBe(CUSTOM_TRACK_CUP_ID);
      expect(track.cup).toBe('TRACK FORGE');
      expect(track.isCustom).toBe(true);
      expect(res.lengthMeters).toBeGreaterThanOrEqual(900);
      expect(res.lengthMeters).toBeLessThanOrEqual(6000);
      expect(res.elevationGainMeters).toBeGreaterThanOrEqual(0);
      expect(track.parTimesMs.gold).toBeGreaterThanOrEqual(14_000);
      expect(track.parTimesMs.silver).toBeGreaterThan(track.parTimesMs.gold);
      expect(track.parTimesMs.bronze).toBeGreaterThan(track.parTimesMs.silver);

      const code = await encodeTrackCode(track);
      expect(code.startsWith(TRACK_CODE_PREFIX)).toBe(true);

      const decoded = await decodeTrackCode(code);
      expect(decoded.id).toBe(track.id);
      expect(decoded.name).toBe(track.name);
      expect(decoded.location).toBe(track.location);
      expect(decoded.theme).toBe(track.theme);
      expect(decoded.surface).toBe(track.surface);
      expect(decoded.laps).toBe(track.laps);
      expect(decoded.controlPoints).toEqual(track.controlPoints);
      expect(decoded.stuntFeatures).toEqual(track.stuntFeatures);
      expect(decoded.surfaceZones).toEqual(track.surfaceZones);
      expect(decoded.authorHandle).toBe('creator.bsky.social');
      expect(decoded.shareCode).toBe(code);
    }
  });

  it('clones built-in and custom tracks cleanly and computes deterministic content-addressed IDs', async () => {
    const builtInClassic = ALL_TRACKS[0];
    const builtInStunt = ALL_TRACKS.find((t) =>
      Boolean(t.stuntFeatures && Object.keys(t.stuntFeatures).length > 0),
    );
    expect(builtInStunt).toBeDefined();

    for (const source of [builtInClassic, builtInStunt!]) {
      const cloned = cloneTrackAsDraft(source);
      const res = validateAndBuildCustomTrack(cloned);
      expect(res.ok, `clone of ${source.id}: ${res.issues.join('; ')}`).toBe(true);
      const custom = res.track!;
      expect(custom.id).toMatch(/^ct-[0-9a-f]{8}$/);
      expect(custom.isCustom).toBe(true);
      expect(custom.name).toContain('REMIX');

      // Re-cloning the custom track preserves its custom name and deterministic ID
      const reCloned = validateAndBuildCustomTrack(cloneTrackAsDraft(custom));
      expect(reCloned.ok).toBe(true);
      expect(reCloned.track!.id).toBe(custom.id);
      expect(reCloned.track!.name).toBe(custom.name);

      const code = await encodeTrackCode(custom);
      const decoded = await decodeTrackCode(code);
      expect(decoded.id).toBe(custom.id);
    }

    const pts = baseOvalPoints();
    const idAsphalt = computeCustomTrackId(pts, 'asphalt', undefined);
    const idGravel = computeCustomTrackId(pts, 'gravel', undefined);
    expect(idAsphalt).toMatch(/^ct-[0-9a-f]{8}$/);
    expect(idAsphalt).not.toBe(idGravel);
  });

  it('round-trips uncompressed BSCT1 payloads when CompressionStream is unavailable', async () => {
    const built = validateAndBuildCustomTrack(buildValidOvalDraft({ name: 'RAW WIRE' }));
    expect(built.ok).toBe(true);
    const track = built.track!;

    vi.stubGlobal('CompressionStream', undefined);
    const uncompressedCode = await encodeTrackCode(track);
    expect(uncompressedCode.startsWith(TRACK_CODE_PREFIX)).toBe(true);

    const decoded = await decodeTrackCode(uncompressedCode);
    expect(decoded.id).toBe(track.id);
    expect(decoded.name).toBe('RAW WIRE');
  });
});

describe('Metadata sanitization, text cleaning, surface zones & par calibration', () => {
  it('cleans control chars, bidi overrides, angle brackets, and non-string objects in cleanText', () => {
    const res = validateAndBuildCustomTrack({
      ...buildValidOvalDraft(),
      name: ' \u0000\u001f<script>\u202eApex\u2066Run\u007f>  ',
      location: 12345 as unknown as string,
      tagline: {} as unknown as string,
      authorHandle: '  <pilot\u0007.bsky.social>  ',
      authorDid: '  did:plc:abc123._:%-99  ',
      atUri: `at://did:plc:abc123/${ATPROTO_TRACK_NSID}/3k123  `,
      createdAt: '2026-12-27T12:00:00.000Z',
    });
    expect(res.ok).toBe(true);
    const tr = res.track!;
    expect(tr.name).toBe('SCRIPTAPEXRUN');
    expect(tr.location).toBe('12345');
    expect(tr.tagline).toBe('Custom forged circuit by @pilot.bsky.social');
    expect(tr.authorHandle).toBe('pilot.bsky.social');
    expect(tr.authorDid).toBe('did:plc:abc123._:%-99');
    expect(tr.atUri).toBe(`at://did:plc:abc123/${ATPROTO_TRACK_NSID}/3k123`);
    expect(tr.createdAt).toBe('2026-12-27T12:00:00.000Z');
  });

  it('falls back to defaults for invalid metadata, themes, surfaces, seeds, and invalid DIDs/URIs', () => {
    const res = validateAndBuildCustomTrack({
      name: { nested: true },
      location: null,
      tagline: '\u0000<>',
      theme: 'mars-unknown',
      surface: 'lava-unknown',
      laps: 99,
      defaultWidth: 5,
      wallOffset: 99,
      seed: 0,
      authorHandle: '',
      authorDid: 'not-a-did',
      atUri: 'https://evil.example.com/track',
      createdAt: 'not-a-date',
      controlPoints: baseOvalPoints(),
    });
    expect(res.ok).toBe(true);
    const tr = res.track!;
    expect(tr.name).toBe('CUSTOM CIRCUIT');
    expect(tr.location).toBe('TRACK FORGE');
    expect(tr.tagline).toBe('Custom forged circuit');
    expect(tr.theme).toBe('fantasy');
    expect(tr.surface).toBe('asphalt');
    expect(tr.laps).toBe(5);
    expect(tr.defaultWidth).toBe(17);
    expect(tr.wallOffset).toBe(6.5);
    expect(tr.vergeWidth).toBe(4.2);
    expect(tr.seed).toBe(9001);
    expect(tr.authorHandle).toBeUndefined();
    expect(tr.authorDid).toBeUndefined();
    expect(tr.atUri).toBeUndefined();
    expect(Number.isNaN(Date.parse(tr.createdAt!))).toBe(false);

    // Oversized atUri (>= 240 chars) is rejected, and neotokyo uses narrower vergeWidth (2.6)
    const longUri = `at://did:plc:abc/${ATPROTO_TRACK_NSID}/${'x'.repeat(230)}`;
    const neo = validateAndBuildCustomTrack(
      buildValidOvalDraft({
        theme: 'neotokyo',
        laps: -3,
        defaultWidth: 80,
        wallOffset: 1,
        seed: -1_234_567,
        atUri: longUri,
      }),
    );
    expect(neo.ok).toBe(true);
    expect(neo.track!.vergeWidth).toBe(2.6);
    expect(neo.track!.laps).toBe(1);
    expect(neo.track!.defaultWidth).toBe(30);
    expect(neo.track!.wallOffset).toBe(3.2);
    expect(neo.track!.seed).toBe(234_567);
    expect(neo.track!.atUri).toBeUndefined();
  });

  it('generates rich auto taglines for every stunt feature combination and calibrates par times by surface & boosts', () => {
    const loopPts = TRACK_FORGE_TEMPLATES[0].draft.controlPoints.map((p) => ({ ...p }));
    const stuntRes = validateAndBuildCustomTrack({
      name: 'ALL FEATURES',
      location: 'STUNT PARK',
      theme: 'coastal',
      surface: 'asphalt',
      laps: 3,
      authorHandle: 'ace.bsky.social',
      controlPoints: loopPts,
      stuntFeatures: {
        drawbridges: [
          { startFrac: 0.1, endFrac: 0.15, cycleSec: 12, phaseSec: 1, maxAngleDeg: 28 },
        ],
        gaps: [{ startFrac: 0.2, endFrac: 0.23 }],
        tunnels: [{ startFrac: 0.3, endFrac: 0.38, style: 'alpine-bore' }],
        splitDividers: [
          { startFrac: 0.45, endFrac: 0.52, dCenter: 0, halfWidth: 3, style: 'concrete' },
        ],
        boostPads: [
          { startFrac: 0.05, endFrac: 0.08, dCenter: 0, halfWidth: 6 },
          { startFrac: 0.6, endFrac: 0.64, dCenter: 0, halfWidth: 6 },
        ],
      },
    });
    expect(stuntRes.ok).toBe(true);
    expect(stuntRes.track!.tagline).toBe(
      'Forged 360° Loop · Drawbridge · Chasm Leap · Tunnel · Split Route · 2× Boost by @ace.bsky.social',
    );

    const asphalt = validateAndBuildCustomTrack(buildValidOvalDraft({ surface: 'asphalt' }));
    const gravel = validateAndBuildCustomTrack(buildValidOvalDraft({ surface: 'gravel' }));
    const ice = validateAndBuildCustomTrack(buildValidOvalDraft({ surface: 'ice' }));
    expect(asphalt.ok && gravel.ok && ice.ok).toBe(true);
    expect(ice.track!.parTimesMs.gold).toBeGreaterThanOrEqual(gravel.track!.parTimesMs.gold);
    expect(gravel.track!.parTimesMs.gold).toBeGreaterThanOrEqual(asphalt.track!.parTimesMs.gold);
  });

  it('sanitizes surfaceZones for mixed vs non-mixed surfaces and frost vs non-frost defaults', () => {
    const nonMixed = validateAndBuildCustomTrack(
      buildValidOvalDraft({
        surface: 'asphalt',
        surfaceZones: [{ startFrac: 0.2, endFrac: 0.5, surface: 'gravel' }],
      }),
    );
    expect(nonMixed.ok).toBe(true);
    expect(nonMixed.track!.surfaceZones).toBeUndefined();

    const mixedFrostDefault = validateAndBuildCustomTrack(
      buildValidOvalDraft({ theme: 'frost', surface: 'mixed', surfaceZones: undefined }),
    );
    expect(mixedFrostDefault.ok).toBe(true);
    expect(mixedFrostDefault.track!.surfaceZones).toEqual([
      { startFrac: 0.35, endFrac: 0.65, surface: 'ice' },
    ]);

    const mixedCoastalDefault = validateAndBuildCustomTrack(
      buildValidOvalDraft({ theme: 'coastal', surface: 'mixed', surfaceZones: undefined }),
    );
    expect(mixedCoastalDefault.ok).toBe(true);
    expect(mixedCoastalDefault.track!.surfaceZones).toEqual([
      { startFrac: 0.35, endFrac: 0.65, surface: 'gravel' },
    ]);

    const mixedCustom = validateAndBuildCustomTrack({
      ...buildValidOvalDraft({ surface: 'mixed' }),
      surfaceZones: [
        { startFrac: -0.5, endFrac: 1.8, surface: 'ice' },
        { startFrac: 0.4, endFrac: 0.7, surface: 'mud-unknown' },
        { startFrac: 0.7, endFrac: 0.9, surface: 'gravel' }, // 3rd item dropped (cap 2)
      ],
    });
    expect(mixedCustom.ok).toBe(true);
    expect(mixedCustom.track!.surfaceZones).toEqual([
      { startFrac: 0, endFrac: 1, surface: 'ice' },
      { startFrac: 0.4, endFrac: 0.7, surface: 'asphalt' },
    ]);

    const mixedAllInvalid = validateAndBuildCustomTrack({
      ...buildValidOvalDraft({ surface: 'mixed' }),
      surfaceZones: [null, 'bad', { startFrac: '0.2', endFrac: 0.5 }],
    });
    expect(mixedAllInvalid.ok).toBe(true);
    expect(mixedAllInvalid.track!.surfaceZones).toBeUndefined();
  });
});

describe('Stunt feature sanitizers (all 8 categories: valid, clamped, invalid, and capped)', () => {
  it('handles non-object stuntFeatures and non-array feature collections cleanly', () => {
    const nullFeatures = validateAndBuildCustomTrack({
      ...buildValidOvalDraft(),
      stuntFeatures: null,
    });
    expect(nullFeatures.ok).toBe(true);
    expect(nullFeatures.track!.stuntFeatures).toEqual({});

    const nonArrayFeatures = validateAndBuildCustomTrack({
      ...buildValidOvalDraft(),
      stuntFeatures: {
        boostPads: 'nope',
        ramps: 42,
        gaps: {},
        splitDividers: true,
        tunnels: null,
        drawbridges: 'x',
        smashGates: 0,
        hazards: false,
      },
    });
    expect(nonArrayFeatures.ok).toBe(true);
    expect(nonArrayFeatures.track!.stuntFeatures).toEqual({});
  });

  it('sanitizes boostPads, ramps, gaps, splitDividers, tunnels, drawbridges, smashGates, and hazards', () => {
    const res = validateAndBuildCustomTrack({
      ...buildValidOvalDraft(),
      stuntFeatures: {
        boostPads: [
          null,
          { startFrac: NaN, endFrac: 0.2 },
          { startFrac: '0.1', endFrac: 0.2 },
          { startFrac: -5, endFrac: 5, dCenter: 99, halfWidth: 0.5, boostSpeed: 99, duration: 99 },
          {
            startFrac: 0.2,
            endFrac: 0.25,
            dCenter: -99,
            halfWidth: NaN,
            boostSpeed: 1,
            duration: 0.1,
          },
          ...Array.from({ length: 12 }, (_, i) => ({
            startFrac: 0.1 + i * 0.05,
            endFrac: 0.12 + i * 0.05,
            dCenter: 0,
            halfWidth: 5,
          })),
        ],
        ramps: [
          { startFrac: Infinity, endFrac: 0.3 },
          {
            startFrac: 0,
            endFrac: 2,
            dCenter: 50,
            halfWidth: 1,
            height: 100,
            launchVy: 1,
            isShortcut: true,
          },
          { startFrac: 0.3, endFrac: 0.35, dCenter: -50, halfWidth: 50, height: 0.2, launchVy: 99 },
          ...Array.from({ length: 10 }, (_, i) => ({
            startFrac: 0.1 + i * 0.05,
            endFrac: 0.12 + i * 0.05,
          })),
        ],
        gaps: [
          { startFrac: 0.1, endFrac: NaN },
          { startFrac: 0, endFrac: 2, bypassSide: 'left', bypassWidth: 99, dropDepth: 99 },
          { startFrac: 0.4, endFrac: 0.45, bypassSide: 'right', bypassWidth: 1, dropDepth: 0.5 },
          { startFrac: 0.6, endFrac: 0.65, bypassSide: 'center', bypassWidth: 6, dropDepth: NaN },
          { startFrac: 0.7, endFrac: 0.75 },
          { startFrac: 0.8, endFrac: 0.85 },
        ],
        splitDividers: [
          'invalid',
          { startFrac: 0, endFrac: 2, dCenter: 99, halfWidth: 99, style: 'ice-ridge' },
          { startFrac: 0.3, endFrac: 0.4, dCenter: -99, halfWidth: 0.1, style: 'unknown-style' },
          { startFrac: 0.5, endFrac: 0.6, style: 'canyon-rock' },
          { startFrac: 0.7, endFrac: 0.8, style: 'neon-island' },
        ],
        tunnels: [
          { startFrac: 0.1, endFrac: 'bad' },
          { startFrac: 0, endFrac: 2, style: 'crystal-cavern', height: 99 },
          { startFrac: 0.4, endFrac: 0.5, style: 'bad-style', height: 1 },
          { startFrac: 0.6, endFrac: 0.7, style: 'underwater-glass' },
          { startFrac: 0.8, endFrac: 0.9, style: 'alpine-bore' },
        ],
        drawbridges: [
          { startFrac: NaN, endFrac: 0.2 },
          {
            startFrac: 0,
            endFrac: 2,
            cycleSec: 99,
            phaseSec: 99,
            maxAngleDeg: 99,
            bypassSide: 'left',
            bypassWidth: 99,
          },
          {
            startFrac: 0.3,
            endFrac: 0.4,
            cycleSec: 1,
            phaseSec: -5,
            maxAngleDeg: 5,
            bypassSide: 'nope',
          },
          { startFrac: 0.5, endFrac: 0.6, bypassSide: 'right', bypassWidth: 1 },
          { startFrac: 0.7, endFrac: 0.8 },
        ],
        smashGates: [
          null,
          { sFrac: NaN },
          { sFrac: '0.2' },
          { sFrac: -1, dCenter: 99, halfWidth: 99, style: 'rally-crates', boostBonus: 5 },
          { sFrac: 2, dCenter: -99, halfWidth: 0.1, style: 'invalid-style', boostBonus: -3 },
          ...Array.from({ length: 15 }, (_, i) => ({
            sFrac: 0.05 + i * 0.05,
            style: 'neon-glass',
          })),
        ],
        hazards: [
          null,
          { kind: 'meteor', startFrac: 0.2, endFrac: 0.3 },
          { kind: 'puddle', startFrac: 'bad', endFrac: 0.3 },
          { kind: 'puddle', startFrac: -1, endFrac: 2, dCenter: 99, halfWidth: 99 },
          { kind: 'puddle', startFrac: 0.2, endFrac: 0.25, dCenter: -99, halfWidth: 0.5 },
          {
            kind: 'crosswind',
            startFrac: -1,
            endFrac: 2,
            strength: 99,
            cycleSec: 99,
            phaseSec: 99,
          },
          {
            kind: 'crosswind',
            startFrac: 0.4,
            endFrac: 0.5,
            strength: -99,
            cycleSec: 0.5,
            phaseSec: -5,
          },
          { kind: 'sweeper', sFrac: 'bad' },
          {
            kind: 'sweeper',
            sFrac: -1,
            sweepHalfSpan: 99,
            barHalfWidth: 99,
            cycleSec: 99,
            phaseSec: 99,
            style: 'crane',
          },
          {
            kind: 'sweeper',
            sFrac: 2,
            sweepHalfSpan: 0.5,
            barHalfWidth: 0.1,
            cycleSec: 0.5,
            phaseSec: -2,
            style: 'drone',
          },
          { kind: 'sweeper', sFrac: 0.5, style: 'bogus' },
          ...Array.from({ length: 10 }, (_, i) => ({
            kind: 'sweeper',
            sFrac: 0.1 + i * 0.05,
            style: 'laser',
          })),
        ],
      },
    });

    expect(res.ok).toBe(true);
    const sf = res.track!.stuntFeatures!;

    // Boost pads: slice(0, 10) runs BEFORE invalid-item filtering, so 3 invalid in first 10 -> 7 valid
    expect(sf.boostPads).toHaveLength(7);
    expect(sf.boostPads![0]).toEqual({
      startFrac: 0.01,
      endFrac: 0.99,
      dCenter: 14,
      halfWidth: 2.5,
      boostSpeed: 22,
      duration: 2.5,
    });
    expect(sf.boostPads![1]).toEqual({
      startFrac: 0.2,
      endFrac: 0.25,
      dCenter: -14,
      halfWidth: 5.5,
      boostSpeed: 10,
      duration: 0.6,
    });

    // Ramps: slice(0, 8), 1 invalid -> 7 valid
    expect(sf.ramps).toHaveLength(7);
    expect(sf.ramps![0]).toEqual({
      startFrac: 0.01,
      endFrac: 0.99,
      dCenter: 12,
      halfWidth: 3,
      height: 5.2,
      launchVy: 8,
      isShortcut: true,
    });
    expect(sf.ramps![1]).toEqual({
      startFrac: 0.3,
      endFrac: 0.35,
      dCenter: -12,
      halfWidth: 12,
      height: 1.5,
      launchVy: 18,
    });

    // Gaps: slice(0, 4), 1 invalid -> 3 valid
    expect(sf.gaps).toHaveLength(3);
    expect(sf.gaps![0]).toEqual({
      startFrac: 0.02,
      endFrac: 0.98,
      bypassSide: 'left',
      bypassWidth: 8,
      dropDepth: 5,
    });
    expect(sf.gaps![1]).toEqual({
      startFrac: 0.4,
      endFrac: 0.45,
      bypassSide: 'right',
      bypassWidth: 4.2,
      dropDepth: 2,
    });
    expect(sf.gaps![2]).toEqual({
      startFrac: 0.6,
      endFrac: 0.65,
      dropDepth: 2.8,
    });

    // Split dividers: slice(0, 4), 1 invalid -> 3 valid
    expect(sf.splitDividers).toHaveLength(3);
    expect(sf.splitDividers![0]).toEqual({
      startFrac: 0.03,
      endFrac: 0.98,
      dCenter: 6,
      halfWidth: 5,
      style: 'ice-ridge',
    });
    expect(sf.splitDividers![1].style).toBe('concrete');
    expect(sf.splitDividers![1].dCenter).toBe(-6);
    expect(sf.splitDividers![1].halfWidth).toBe(1.8);

    // Tunnels: slice(0, 4), 1 invalid -> 3 valid
    expect(sf.tunnels).toHaveLength(3);
    expect(sf.tunnels![0]).toEqual({
      startFrac: 0.02,
      endFrac: 0.98,
      style: 'crystal-cavern',
      height: 16,
    });
    expect(sf.tunnels![1]).toEqual({
      startFrac: 0.4,
      endFrac: 0.5,
      style: 'neon-cyber',
      height: 9,
    });

    // Drawbridges: slice(0, 4), 1 invalid -> 3 valid
    expect(sf.drawbridges).toHaveLength(3);
    expect(sf.drawbridges![0]).toEqual({
      startFrac: 0.02,
      endFrac: 0.98,
      cycleSec: 22,
      phaseSec: 22,
      maxAngleDeg: 36,
      bypassSide: 'left',
      bypassWidth: 8,
    });
    expect(sf.drawbridges![1]).toEqual({
      startFrac: 0.3,
      endFrac: 0.4,
      cycleSec: 6,
      phaseSec: 0,
      maxAngleDeg: 16,
    });
    expect(sf.drawbridges![2].bypassSide).toBe('right');
    expect(sf.drawbridges![2].bypassWidth).toBe(4.5);

    // Smash gates: slice(0, 12), 3 invalid -> 9 valid
    expect(sf.smashGates).toHaveLength(9);
    expect(sf.smashGates![0]).toEqual({
      sFrac: 0.02,
      dCenter: 14,
      halfWidth: 10,
      style: 'rally-crates',
      boostBonus: 1,
    });
    expect(sf.smashGates![1]).toEqual({
      sFrac: 0.98,
      dCenter: -14,
      halfWidth: 2.5,
      style: 'foam-chevron',
      boostBonus: 0,
    });

    // Hazards: slice(0, 12), 4 invalid -> 8 valid
    expect(sf.hazards).toHaveLength(8);
    expect(sf.hazards![0]).toEqual({
      kind: 'puddle',
      startFrac: 0.02,
      endFrac: 0.98,
      dCenter: 12,
      halfWidth: 9,
    });
    expect(sf.hazards![1]).toEqual({
      kind: 'puddle',
      startFrac: 0.2,
      endFrac: 0.25,
      dCenter: -12,
      halfWidth: 2.5,
    });
    expect(sf.hazards![2]).toEqual({
      kind: 'crosswind',
      startFrac: 0.02,
      endFrac: 0.98,
      strength: 14,
      cycleSec: 14,
      phaseSec: 14,
    });
    expect(sf.hazards![3]).toEqual({
      kind: 'crosswind',
      startFrac: 0.4,
      endFrac: 0.5,
      strength: -14,
      cycleSec: 2.5,
      phaseSec: 0,
    });
    expect(sf.hazards![4]).toEqual({
      kind: 'sweeper',
      sFrac: 0.03,
      sweepHalfSpan: 12,
      barHalfWidth: 4,
      cycleSec: 10,
      phaseSec: 10,
      style: 'crane',
    });
    expect(sf.hazards![5]).toEqual({
      kind: 'sweeper',
      sFrac: 0.97,
      sweepHalfSpan: 2.5,
      barHalfWidth: 1.2,
      cycleSec: 2.4,
      phaseSec: 0,
      style: 'drone',
    });
    expect(sf.hazards![6]).toMatchObject({
      kind: 'sweeper',
      sFrac: 0.5,
      style: 'laser',
    });
  });

  it('omits feature arrays when every item in each array is invalid', () => {
    const res = validateAndBuildCustomTrack({
      ...buildValidOvalDraft(),
      stuntFeatures: {
        boostPads: [null],
        ramps: [{ startFrac: NaN, endFrac: 0.2 }],
        gaps: [{}],
        splitDividers: [42],
        tunnels: [{ startFrac: 0.1, endFrac: Infinity }],
        drawbridges: [undefined],
        smashGates: [{ sFrac: Infinity }],
        hazards: [{ kind: 'unknown' }],
      },
    });
    expect(res.ok).toBe(true);
    expect(res.track!.stuntFeatures).toEqual({});
  });
});

describe('Adversarial draft & BSCT1 wire codec rejections', () => {
  it('rejects non-object drafts, bad control point counts, non-finite/out-of-bounds coords, and >2 loops', () => {
    expect(validateAndBuildCustomTrack(null)).toMatchObject({
      ok: false,
      reason: 'INVALID_OBJECT',
    });
    expect(validateAndBuildCustomTrack('nope')).toMatchObject({
      ok: false,
      reason: 'INVALID_OBJECT',
    });
    expect(validateAndBuildCustomTrack(123)).toMatchObject({ ok: false, reason: 'INVALID_OBJECT' });

    // Too few (<6) & too many (>28) & non-array
    expect(validateAndBuildCustomTrack({ controlPoints: 'not-array' })).toMatchObject({
      ok: false,
      reason: 'INVALID_CONTROL_POINTS',
    });
    expect(
      validateAndBuildCustomTrack({ controlPoints: baseOvalPoints().slice(0, 5) }),
    ).toMatchObject({
      ok: false,
      reason: 'INVALID_CONTROL_POINTS',
    });
    const tooMany = Array.from({ length: 29 }, (_, i) => ({ x: i * 50, y: 0, z: 0 }));
    expect(validateAndBuildCustomTrack({ controlPoints: tooMany })).toMatchObject({
      ok: false,
      reason: 'INVALID_CONTROL_POINTS',
    });

    // Non-object element & non-finite x/y/z
    const ptsWithNull = baseOvalPoints() as unknown[];
    ptsWithNull[2] = null;
    expect(validateAndBuildCustomTrack({ controlPoints: ptsWithNull })).toMatchObject({
      ok: false,
      reason: 'INVALID_CONTROL_POINTS',
    });

    for (const badCoord of [
      { x: NaN, y: 0, z: 0 },
      { x: 0, y: Infinity, z: 0 },
      { x: 0, y: 0, z: -Infinity },
      { x: 1801, y: 0, z: 0 },
      { x: 0, y: 0, z: -1801 },
      { x: 0, y: -16, z: 0 },
      { x: 0, y: 221, z: 0 },
    ]) {
      const pts = baseOvalPoints();
      pts[1] = badCoord;
      expect(validateAndBuildCustomTrack({ controlPoints: pts })).toMatchObject({
        ok: false,
        reason: 'INVALID_CONTROL_POINTS',
      });
    }

    // >2 loops rejected
    const threeLoops = baseOvalPoints();
    threeLoops[1].loopRadius = 26;
    threeLoops[3].loopRadius = 26;
    threeLoops[5].loopRadius = 26;
    expect(validateAndBuildCustomTrack({ controlPoints: threeLoops })).toMatchObject({
      ok: false,
      reason: 'INVALID_CONTROL_POINTS',
    });

    // Control point width, bank & loopRadius clamping on valid track
    const clampedPts = TRACK_FORGE_TEMPLATES[0].draft.controlPoints.map((p, idx) =>
      idx === 0
        ? { ...p, width: 99, bank: -120 }
        : idx === 1
          ? { ...p, width: 5, bank: 120, loopRadius: -5 }
          : idx === 2
            ? { ...p, loopRadius: 99 }
            : { x: p.x, y: p.y, z: p.z },
    );
    const clampedRes = validateAndBuildCustomTrack(
      buildValidOvalDraft({ controlPoints: clampedPts }),
    );
    expect(clampedRes.ok).toBe(true);
    expect(clampedRes.track!.controlPoints[0].width).toBe(38);
    expect(clampedRes.track!.controlPoints[0].bank).toBe(-78);
    expect(clampedRes.track!.controlPoints[1].width).toBe(16);
    expect(clampedRes.track!.controlPoints[1].bank).toBe(78);
    expect(clampedRes.track!.controlPoints[1].loopRadius).toBeUndefined();
    expect(clampedRes.track!.controlPoints[2].loopRadius).toBe(36);
    expect(clampedRes.track!.controlPoints[3].width).toBe(22);
    expect(clampedRes.track!.controlPoints[3].bank).toBe(0);
  });

  it('rejects too-short, too-long, and self-intersecting splines with GEOMETRY_INVALID', () => {
    const tooShort = validateAndBuildCustomTrack({
      controlPoints: [
        { x: 0, y: 0, z: 40 },
        { x: 40, y: 0, z: 40 },
        { x: 60, y: 0, z: 0 },
        { x: 40, y: 0, z: -40 },
        { x: 0, y: 0, z: -40 },
        { x: -20, y: 0, z: 0 },
      ],
    });
    expect(tooShort.ok).toBe(false);
    expect(tooShort.reason).toBe('GEOMETRY_INVALID');
    expect(tooShort.issues.some((s) => s.includes('too short'))).toBe(true);

    const tooLong = validateAndBuildCustomTrack({
      controlPoints: [
        { x: -1100, y: 0, z: 330 },
        { x: -1100, y: 0, z: -330 },
        { x: -770, y: 0, z: -660 },
        { x: 770, y: 0, z: -660 },
        { x: 1100, y: 0, z: -330 },
        { x: 1100, y: 0, z: 330 },
        { x: 770, y: 0, z: 660 },
        { x: -770, y: 0, z: 660 },
      ],
    });
    expect(tooLong.ok).toBe(false);
    expect(tooLong.reason).toBe('GEOMETRY_INVALID');
    expect(tooLong.issues.some((s) => s.includes('too long'))).toBe(true);

    const selfIntersecting = validateAndBuildCustomTrack({
      controlPoints: [
        { x: 0, y: 0, z: 120, width: 22, bank: 0 },
        { x: 0, y: 0, z: -120, width: 22, bank: 0 },
        { x: 180, y: 0, z: -120, width: 22, bank: 0 },
        { x: -180, y: 0, z: 120, width: 22, bank: 0 },
        { x: -180, y: 0, z: -120, width: 22, bank: 0 },
        { x: 180, y: 0, z: 120, width: 22, bank: 0 },
      ],
    });
    expect(selfIntersecting.ok).toBe(false);
    expect(selfIntersecting.reason).toBe('GEOMETRY_INVALID');
    expect(selfIntersecting.issues.some((s) => s.includes('self-overlap'))).toBe(true);
  });

  it('rejects bad prefix, oversized code, bad Base64URL, truncation, CRC tamper, zip-bomb, bad version, bad JSON, and invalid forged payload', async () => {
    const built = validateAndBuildCustomTrack(buildValidOvalDraft());
    const validCode = await encodeTrackCode(built.track!);

    await expect(decodeTrackCode('BSC1:abcdef')).rejects.toThrow(/must start with/i);
    await expect(decodeTrackCode(`${TRACK_CODE_PREFIX}${'A'.repeat(12_001)}`)).rejects.toThrow(
      /maximum safety length/i,
    );
    await expect(decodeTrackCode(`${TRACK_CODE_PREFIX}bad+chars/===!`)).rejects.toThrow(
      /invalid Base64URL/i,
    );
    await expect(
      decodeTrackCode(`${TRACK_CODE_PREFIX}${toBase64Url(new Uint8Array(6))}`),
    ).rejects.toThrow(/truncated/i);

    // CRC tamper
    const tampered = validCode.slice(0, -3) + (validCode.endsWith('AAA') ? 'BBB' : 'AAA');
    await expect(decodeTrackCode(tampered)).rejects.toThrow(/checksum mismatch/i);

    // Unsupported version (valid CRC32)
    const badVerCode = makeRawTrackCode(new TextEncoder().encode(JSON.stringify({ v: 2 })), false);
    await expect(decodeTrackCode(badVerCode)).rejects.toThrow(/Unsupported track code version/i);

    // Malformed JSON (valid CRC32)
    const badJsonCode = makeRawTrackCode(new TextEncoder().encode('{broken-json'), false);
    await expect(decodeTrackCode(badJsonCode)).rejects.toThrow(/JSON|Unexpected|Expected/i);

    // Non-object JSON (`null` -> TypeError on parsed.v)
    const nullJsonCode = makeRawTrackCode(new TextEncoder().encode('null'), false);
    await expect(decodeTrackCode(nullJsonCode)).rejects.toThrow(/Cannot read|null/i);

    // Valid version 1 envelope with invalid control points
    const invalidPayloadCode = makeRawTrackCode(
      new TextEncoder().encode(JSON.stringify({ v: 1, n: 'BAD', cp: [{ x: 0, y: 0, z: 0 }] })),
      false,
    );
    await expect(decodeTrackCode(invalidPayloadCode)).rejects.toThrow(/Invalid forged track/i);

    // Compressed zip-bomb (> 24_000 bytes decompressed)
    const bombBytes = new Uint8Array(30_000).fill(65);
    const { bytes: zippedBomb, compressed } = await deflateRaw(bombBytes);
    expect(compressed).toBe(true);
    const bombCode = makeRawTrackCode(zippedBomb, true);
    expect(bombCode.length).toBeLessThan(12_000);
    await expect(decodeTrackCode(bombCode)).rejects.toThrow(/safety cap/i);
  });
});

describe('Track hash/URL extraction and share URL builder', () => {
  const sampleAtUri = `at://did:plc:creator123/${ATPROTO_TRACK_NSID}/3n5forge001`;
  const sampleCode = `${TRACK_CODE_PREFIX}abcDEF_123-xyz`;

  it('extracts BSCT1 codes and AT-URIs from hashes, URLs, query-style fragments, and bare inputs', () => {
    expect(extractTrackTargetFromHash(`#track=${sampleCode}`)).toEqual({
      kind: 'code',
      value: sampleCode,
    });
    expect(
      extractTrackTargetFromHash(`#foo=1&track=${encodeURIComponent(sampleCode)}&bar=2`),
    ).toEqual({
      kind: 'code',
      value: sampleCode,
    });
    expect(extractTrackTargetFromHash(`#track=${sampleAtUri}`)).toEqual({
      kind: 'aturi',
      value: sampleAtUri,
    });
    expect(extractTrackTargetFromHash(`#track=${encodeURIComponent(sampleAtUri)}`)).toEqual({
      kind: 'aturi',
      value: sampleAtUri,
    });

    // Bare inputs work in extractTrackTargetFromInput, while extractTrackTargetFromHash requires track=
    expect(extractTrackTargetFromInput(sampleCode)).toEqual({ kind: 'code', value: sampleCode });
    expect(extractTrackTargetFromInput(sampleAtUri)).toEqual({ kind: 'aturi', value: sampleAtUri });
    expect(extractTrackTargetFromInput(`https://circuit.example/#track=${sampleCode}`)).toEqual({
      kind: 'code',
      value: sampleCode,
    });
    expect(extractTrackTargetFromHash(sampleCode)).toBeNull();

    // Malformed / irrelevant / wrong NSID inputs
    expect(extractTrackTargetFromInput('')).toBeNull();
    expect(extractTrackTargetFromInput('   ')).toBeNull();
    expect(extractTrackTargetFromHash('')).toBeNull();
    expect(extractTrackTargetFromHash('#ghost=BSC1:abc')).toBeNull();
    expect(extractTrackTargetFromHash('#track=at://did:plc:abc/app.bsky.feed.post/123')).toBeNull();
    expect(extractTrackTargetFromHash('#track=%E0%A4%A')).toBeNull();
    expect(extractTrackTargetFromHash('#track=not-a-valid-target')).toBeNull();
  });

  it('builds share URLs stripping existing fragments and respecting originHref / window fallback', () => {
    const withOrigin = buildTrackShareUrl(sampleCode, 'https://race.example/play#old=1');
    expect(withOrigin).toBe(`https://race.example/play#track=${encodeURIComponent(sampleCode)}`);

    const noWindow = buildTrackShareUrl(sampleAtUri);
    expect(noWindow).toBe(
      `https://circuit.mike10010100.com/#track=${encodeURIComponent(sampleAtUri)}`,
    );

    vi.stubGlobal('window', { location: { href: 'https://custom-host.example/app#prev' } });
    expect(buildTrackShareUrl(sampleCode)).toBe(
      `https://custom-host.example/app#track=${encodeURIComponent(sampleCode)}`,
    );
  });
});

describe('Local custom track persistence (loadSavedCustomTracks, upsertCustomTrack, removeCustomTrack)', () => {
  beforeEach(() => {
    vi.resetModules();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('persists, updates by id and atUri, reloads with shareCode, filters invalid entries, and deletes cleanly', async () => {
    const storage = createStorageMock();
    vi.stubGlobal('localStorage', storage);

    const [mod1, gv1] = await Promise.all([
      import('../src/storage/customTracks'),
      import('../src/sim/ghostVerifier'),
    ]);
    expect(mod1.loadSavedCustomTracks()).toEqual([]);

    const builtA = mod1.validateAndBuildCustomTrack(
      buildValidOvalDraft({
        name: 'LOCAL ONE',
        atUri: `at://did:plc:u1/${ATPROTO_TRACK_NSID}/rkey1`,
      }),
    );
    const trackA = builtA.track!;
    trackA.shareCode = await mod1.encodeTrackCode(trackA);

    const afterInsert = mod1.upsertCustomTrack(trackA);
    expect(afterInsert).toHaveLength(1);
    expect(afterInsert[0].id).toBe(trackA.id);
    expect(gv1.getCanonicalTrack(trackA.id)?.name).toBe('LOCAL ONE');

    // Update existing track matched by id
    const updatedA: TrackDefinition = { ...trackA, name: 'LOCAL ONE V2' };
    const afterUpdateById = mod1.upsertCustomTrack(updatedA);
    expect(afterUpdateById).toHaveLength(1);
    expect(afterUpdateById[0].name).toBe('LOCAL ONE V2');

    // Update matched by atUri even if geometry (id) changed
    const builtA2 = mod1.validateAndBuildCustomTrack({
      ...TRACK_FORGE_TEMPLATES[1].draft,
      name: 'LOCAL ONE REFORGED',
      atUri: trackA.atUri,
    });
    const trackA2 = builtA2.track!;
    const afterUpdateByUri = mod1.upsertCustomTrack(trackA2);
    expect(afterUpdateByUri).toHaveLength(1);
    expect(afterUpdateByUri[0].id).toBe(trackA2.id);

    // Inject an invalid item alongside valid stored track and reload from fresh module cache
    const rawArr = JSON.parse(storage.getItem('bsc_custom_tracks_v1')!) as unknown[];
    rawArr.push({ name: 'CORRUPT', controlPoints: [] });
    storage.setItem('bsc_custom_tracks_v1', JSON.stringify(rawArr));

    vi.resetModules();
    const [mod2, gv2] = await Promise.all([
      import('../src/storage/customTracks'),
      import('../src/sim/ghostVerifier'),
    ]);
    const reloaded = mod2.loadSavedCustomTracks();
    expect(reloaded).toHaveLength(1);
    expect(reloaded[0].id).toBe(trackA2.id);
    expect(reloaded[0].shareCode).toBe(trackA.shareCode);
    // Second call returns cached array reference
    expect(mod2.loadSavedCustomTracks()).toBe(reloaded);

    // Remove track and verify dynamic track unregistration
    const afterRemove = mod2.removeCustomTrack(trackA2.id);
    expect(afterRemove).toEqual([]);
    expect(gv2.getCanonicalTrack(trackA2.id)).toBeUndefined();
  });

  it('recovers from corrupt JSON and storage read/write exceptions without throwing', async () => {
    const corruptStorage = createStorageMock();
    corruptStorage.setItem('bsc_custom_tracks_v1', '{not valid json');
    vi.stubGlobal('localStorage', corruptStorage);

    const modCorrupt = await import('../src/storage/customTracks');
    expect(modCorrupt.loadSavedCustomTracks()).toEqual([]);

    vi.resetModules();
    const throwingStorage = createStorageMock({ throwOnGet: true, throwOnSet: true });
    vi.stubGlobal('localStorage', throwingStorage);

    const modThrow = await import('../src/storage/customTracks');
    expect(modThrow.loadSavedCustomTracks()).toEqual([]);
    const built = modThrow.validateAndBuildCustomTrack(buildValidOvalDraft({ name: 'QUOTA SAFE' }));
    expect(() => modThrow.upsertCustomTrack(built.track!)).not.toThrow();
    expect(() => modThrow.removeCustomTrack(built.track!.id)).not.toThrow();
  });
});
