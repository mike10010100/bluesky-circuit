import { describe, expect, it, vi } from 'vitest';
import { ALL_CARS } from '../src/content/cars';
import { ALL_TRACKS } from '../src/content/tracks';
import {
  crc32,
  deflateRaw,
  fromBase64Url,
  inflateRawBounded,
  readJsonBounded,
  readStreamBounded,
  sanitizeBskyAvatarUrl,
  sanitizeHttpsUrl,
  toBase64Url,
  unpackInputPlanes,
} from '../src/sim/codecUtils';
import {
  DET_HALF_PI,
  DET_PI,
  DET_QUARTER_PI,
  DET_TWO_PI,
  detAtan,
  detAtan2,
  detCos,
  detHypot2,
  detHypot3,
  detPow,
  detSin,
} from '../src/sim/detMath';
import { dequantizeDriverInput, quantizeDriverInput } from '../src/sim/inputQuant';
import { bytesToHex, ExecutionChainHasher, sha256Bytes, sha256Hex } from '../src/sim/sha256';
import {
  applyRaceCcToSpec,
  BUILD_CATEGORY_META,
  CANONICAL_TIME_ATTACK_CC,
  CLASS_TIER_META,
  computeOffroadAffinity,
  getActiveSurfaceAtS,
  RACE_CC_LIST,
  RACE_CC_META,
  sanitizeRaceCc,
  SURFACE_META,
} from '../src/sim/surface';
import type { RaceCc, TrackDefinition } from '../src/sim/types';

function makeChunkedStream(chunks: Uint8Array[]): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(chunk);
      }
      controller.close();
    },
  });
}

describe('detMath (bit-exact IEEE-754 primitives)', () => {
  it('matches Math.sin and Math.cos across all 4 quadrants, zero, negative zero, and extreme angles', () => {
    expect(detSin(0)).toBe(0);
    expect(Math.abs(detSin(-0))).toBe(0);
    expect(detCos(0)).toBe(1);
    expect(detCos(-0)).toBe(1);

    // Non-finite guards
    expect(detSin(Number.NaN)).toBe(0);
    expect(detSin(Number.POSITIVE_INFINITY)).toBe(0);
    expect(detSin(Number.NEGATIVE_INFINITY)).toBe(0);
    expect(detCos(Number.NaN)).toBe(1);
    expect(detCos(Number.POSITIVE_INFINITY)).toBe(1);
    expect(detCos(Number.NEGATIVE_INFINITY)).toBe(1);

    // Exact quadrant boundaries (q = 0, 1, 2, 3) positive & negative
    const keyAngles = [
      -DET_TWO_PI,
      -3 * DET_HALF_PI,
      -DET_PI,
      -DET_HALF_PI,
      -DET_QUARTER_PI,
      0,
      DET_QUARTER_PI,
      DET_HALF_PI,
      DET_PI,
      3 * DET_HALF_PI,
      DET_TWO_PI,
      1000,
      -1000,
      1000.75,
      -1000.75,
    ];
    for (const a of keyAngles) {
      expect(Math.abs(detSin(a) - Math.sin(a))).toBeLessThan(1e-12);
      expect(Math.abs(detCos(a) - Math.cos(a))).toBeLessThan(1e-12);
    }

    // Dense sweep across [-50, 50] with strict < 1e-13 parity
    let maxSinErr = 0;
    let maxCosErr = 0;
    for (let i = -500; i <= 500; i++) {
      const x = i * 0.1013;
      maxSinErr = Math.max(maxSinErr, Math.abs(detSin(x) - Math.sin(x)));
      maxCosErr = Math.max(maxCosErr, Math.abs(detCos(x) - Math.cos(x)));
    }
    expect(maxSinErr).toBeLessThan(1e-13);
    expect(maxCosErr).toBeLessThan(1e-13);
  });

  it('computes detAtan accurately across all 3 magnitude regimes and non-finite inputs', () => {
    expect(detAtan(Number.POSITIVE_INFINITY)).toBe(DET_HALF_PI);
    expect(detAtan(Number.NEGATIVE_INFINITY)).toBe(-DET_HALF_PI);
    expect(detAtan(Number.NaN)).toBe(0);
    expect(detAtan(0)).toBe(0);

    // Cover |x| <= 0.4142, 0.4142 < |x| <= 2.4142, |x| > 2.4142 for both signs
    const probes = [
      -1000, -50, -2.5, -2.414213562373095, -1, -0.41421356237309503, -0.2, 0, 0.2,
      0.41421356237309503, 1, 2.414213562373095, 2.5, 50, 1000,
    ];
    for (const x of probes) {
      expect(Math.abs(detAtan(x) - Math.atan(x))).toBeLessThan(1e-13);
    }
  });

  it('computes detAtan2 across all 4 quadrants, axes, zero, and negative zero', () => {
    // Axes and origin
    expect(detAtan2(0, 0)).toBe(0);
    expect(detAtan2(-0, -0)).toBe(0);
    expect(detAtan2(5, 0)).toBe(DET_HALF_PI);
    expect(detAtan2(-5, 0)).toBe(-DET_HALF_PI);
    expect(detAtan2(0, 5)).toBe(0);
    expect(detAtan2(0, -5)).toBe(DET_PI);
    expect(detAtan2(-0, -5)).toBe(DET_PI);

    // All 4 quadrants (Q1, Q2, Q3, Q4)
    const pairs: Array<[number, number]> = [
      [1, 1],
      [3, 0.5],
      [1, -1],
      [0.2, -4],
      [-1, -1],
      [-4, -0.2],
      [-1, 1],
      [-0.2, 4],
      [1000, -1000],
      [-1000, -1000],
    ];
    for (const [y, x] of pairs) {
      expect(Math.abs(detAtan2(y, x) - Math.atan2(y, x))).toBeLessThan(1e-13);
    }
  });

  it('computes detHypot2 and detHypot3 at zero, small, and large scales', () => {
    expect(detHypot2(0, 0)).toBe(0);
    expect(detHypot2(3, 4)).toBe(5);
    expect(detHypot2(-3, -4)).toBe(5);
    expect(Math.abs(detHypot2(3e-7, 4e-7) - 5e-7)).toBeLessThan(1e-20);
    expect(Math.abs(detHypot2(3e6, 4e6) - 5e6)).toBeLessThan(1e-9);

    expect(detHypot3(0, 0, 0)).toBe(0);
    expect(detHypot3(2, 3, 6)).toBe(7);
    expect(detHypot3(-2, 3, -6)).toBe(7);
    expect(Math.abs(detHypot3(2e-6, 3e-6, 6e-6) - 7e-6)).toBeLessThan(1e-19);
    expect(Math.abs(detHypot3(2e5, 3e5, 6e5) - 7e5)).toBeLessThan(1e-8);
  });

  it('computes detPow across edge cases, fractional/negative exponents, and overflow/underflow', () => {
    // Special branch exits
    expect(detPow(0, 0)).toBe(1);
    expect(detPow(-5, 0)).toBe(1);
    expect(detPow(7.5, 0)).toBe(1);
    expect(detPow(0, 2.5)).toBe(0);
    expect(detPow(1, 99.5)).toBe(1);
    expect(detPow(-3, 2)).toBe(0);
    expect(detPow(-0.1, 0.5)).toBe(0);

    // Overflow & underflow guards in detExp
    expect(detPow(10, 400)).toBe(Number.POSITIVE_INFINITY);
    expect(detPow(10, -400)).toBe(0);

    // Parity with IEEE-754 Math.pow across scaling loops (m < 0.707 and m > 1.414) & positive/negative k
    const cases: Array<[number, number]> = [
      [0.05, 0.42],
      [0.25, 0.5],
      [0.5, -2],
      [0.75, 0.86],
      [1.2, 0.42],
      [2, 10],
      [2, -10],
      [3.7, 0.86],
      [10, 3.5],
      [10, -3.5],
      [100, 0.25],
      [0.001, -0.5],
    ];
    for (const [base, exp] of cases) {
      const actual = detPow(base, exp);
      const expected = Math.pow(base, exp);
      const relErr = Math.abs(actual - expected) / Math.max(1, Math.abs(expected));
      expect(relErr).toBeLessThan(1e-13);
    }
  });
});

describe('sha256 & ExecutionChainHasher', () => {
  it('matches NIST FIPS 180-4 test vectors for empty, short, 56-byte boundary, and multi-block inputs', () => {
    expect(sha256Hex('')).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
    expect(sha256Hex('abc')).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    );
    expect(sha256Hex('abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq')).toBe(
      '248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1',
    );
    expect(
      sha256Hex(
        'abcdefghbcdefghicdefghijdefghijkefghijklfghijklmghijklmnhijklmnoijklmnopjklmnopqklmnopqrlmnopqrsmnopqrstnopqrstu',
      ),
    ).toBe('cf5b16a778af8380036ce59e7b0492370b249b11e8f07a51afac45037afee9d1');

    // Uint8Array overload + bytesToHex zero-padding
    const rawDigest = sha256Bytes(new TextEncoder().encode('abc'));
    expect(rawDigest.byteLength).toBe(32);
    expect(sha256Hex(new TextEncoder().encode('abc'))).toBe(bytesToHex(rawDigest));
    expect(bytesToHex(new Uint8Array([0x00, 0x05, 0x0f, 0xa0, 0xff]))).toBe('00050fa0ff');
  });

  it('folds 6-tick blocks deterministically, handles partial tails non-destructively, and binds anchor + state', () => {
    const hA = new ExecutionChainHasher(
      '0.6.0',
      'azure-bay-sprint',
      'vectra-f94',
      false,
      '  referee:deadbeef  ',
    );
    const hB = new ExecutionChainHasher(
      '0.6.0',
      'azure-bay-sprint',
      'vectra-f94',
      false,
      'referee:deadbeef',
    );
    const hNoAnchor = new ExecutionChainHasher('0.6.0', 'azure-bay-sprint', 'vectra-f94', false);
    const hManual = new ExecutionChainHasher(
      '0.6.0',
      'azure-bay-sprint',
      'vectra-f94',
      true,
      'referee:deadbeef',
    );
    const hDiffState = new ExecutionChainHasher(
      '0.6.0',
      'azure-bay-sprint',
      'vectra-f94',
      false,
      'referee:deadbeef',
    );

    const initialPreview = hA.getLivePreviewHex();
    expect(initialPreview).toMatch(/^[0-9a-f]{8}$/);
    expect(initialPreview).toBe(hB.getLivePreviewHex());
    expect(initialPreview).not.toBe(hNoAnchor.getLivePreviewHex());
    expect(initialPreview).not.toBe(hManual.getLivePreviewHex());

    // Push 5 ticks: preview hasn't folded a full 6-tick block yet
    for (let i = 0; i < 5; i++) {
      hA.pushTick(i * 10, 255, 0, 1, 10 + i, 0.5, 45, 0.02, 1, 1);
      hB.pushTick(i * 10, 255, 0, 1, 10 + i, 0.5, 45, 0.02, 1, 1);
      hNoAnchor.pushTick(i * 10, 255, 0, 1, 10 + i, 0.5, 45, 0.02, 1, 1);
      hDiffState.pushTick(i * 10, 255, 0, 1, 99 + i, -2.5, 10, -0.4, 1, 1);
    }
    expect(hA.getLivePreviewHex()).toBe(initialPreview);

    // Push tick 6 -> folds block 0 and updates live preview
    hA.pushTick(50, 255, 0, 0, 20, 0.2, 50, 0.01, 1, 1);
    hB.pushTick(50, 255, 0, 0, 20, 0.2, 50, 0.01, 1, 1);
    hNoAnchor.pushTick(50, 255, 0, 0, 20, 0.2, 50, 0.01, 1, 1);
    hDiffState.pushTick(50, 255, 0, 0, 120, -2.0, 12, -0.3, 1, 1);
    expect(hA.getLivePreviewHex()).not.toBe(initialPreview);
    expect(hA.getLivePreviewHex()).toBe(hB.getLivePreviewHex());

    // Exact multiple-of-6 snapshot
    const snap6A = hA.snapshotLapCommitments({
      targetLap: 1,
      totalTicks: 6,
      lapMs: 25000,
      sectorMs: [8000, 16000, 21000],
      stateS: 20,
      stateD: 0.2,
      stateVLong: 50,
      statePsi: 0.01,
      lap: 1,
      checkpointMask: 1,
    });
    const snap6Diff = hDiffState.snapshotLapCommitments({
      targetLap: 1,
      totalTicks: 6,
      lapMs: 25000,
      sectorMs: [8000, 16000, 21000],
      stateS: 120,
      stateD: -2.0,
      stateVLong: 12,
      statePsi: -0.3,
      lap: 1,
      checkpointMask: 1,
    });
    expect(snap6A.proofHash).toMatch(/^sha256-[0-9a-f]{64}$/);
    expect(snap6A.stateHash).toMatch(/^sha256-[0-9a-f]{64}$/);
    // proofHash depends only on inputs + metadata, whereas stateHash commits to physics state
    expect(snap6A.proofHash).toBe(snap6Diff.proofHash);
    expect(snap6A.stateHash).not.toBe(snap6Diff.stateHash);

    // Push 2 more ticks (partial tail) and take a mid-stream snapshot on hA ONLY
    for (let i = 0; i < 2; i++) {
      hA.pushTick(-15, 200, 20, 2, 30 + i, -0.3, 55, -0.05, 1, 3);
      hB.pushTick(-15, 200, 20, 2, 30 + i, -0.3, 55, -0.05, 1, 3);
      hNoAnchor.pushTick(-15, 200, 20, 2, 30 + i, -0.3, 55, -0.05, 1, 3);
    }
    const midSnapA = hA.snapshotLapCommitments({
      targetLap: 1,
      totalTicks: 8,
      lapMs: 25100,
      sectorMs: [8000, 16000, 21000],
      stateS: 31,
      stateD: -0.3,
      stateVLong: 55,
      statePsi: -0.05,
      lap: 1,
      checkpointMask: 3,
    });
    const midSnapNoAnchor = hNoAnchor.snapshotLapCommitments({
      targetLap: 1,
      totalTicks: 8,
      lapMs: 25100,
      sectorMs: [8000, 16000, 21000],
      stateS: 31,
      stateD: -0.3,
      stateVLong: 55,
      statePsi: -0.05,
      lap: 1,
      checkpointMask: 3,
    });
    expect(midSnapA.proofHash).not.toBe(midSnapNoAnchor.proofHash);
    expect(midSnapA.stateHash).not.toBe(midSnapNoAnchor.stateHash);

    // Push 5 more ticks on both hA (which took a partial-tail snapshot) and hB (which did not)
    for (let i = 0; i < 5; i++) {
      hA.pushTick(25, 255, 0, 4, 40 + i, 0.1, 60, 0, 2, 0);
      hB.pushTick(25, 255, 0, 4, 40 + i, 0.1, 60, 0, 2, 0);
    }
    const finalParams = {
      targetLap: 2,
      totalTicks: 13,
      lapMs: 24500,
      sectorMs: [7800, 15500, 20100],
      stateS: 44,
      stateD: 0.1,
      stateVLong: 60,
      statePsi: 0,
      lap: 2,
      checkpointMask: 0,
    };
    expect(hA.snapshotLapCommitments(finalParams)).toEqual(hB.snapshotLapCommitments(finalParams));
  });
});

describe('codecUtils (CRC32, Base64URL, deflate, bounded streams, planes, URL sanitization)', () => {
  it('computes standard IEEE 802.3 CRC32 checksums', () => {
    expect(crc32(new Uint8Array(0))).toBe(0);
    expect(crc32(new TextEncoder().encode('123456789'))).toBe(0xcbf43926);
  });

  it('round-trips Base64URL across padding lengths, special chars, chunked buffers, and rejects invalid input', () => {
    // Empty, mod 3 = 1, 2, 0, and URL-unsafe standard b64 bytes (0xfb, 0xff, 0xfe -> '-' and '_')
    const samples = [
      new Uint8Array([0xfb]),
      new Uint8Array([0xfb, 0xff]),
      new Uint8Array([0xfb, 0xff, 0xfe]),
      new Uint8Array([0, 1, 2, 3, 252, 253, 254, 255]),
    ];
    for (const s of samples) {
      const encoded = toBase64Url(s);
      expect(encoded).not.toMatch(/[+/=]/);
      expect(fromBase64Url(encoded)).toEqual(s);
      // Whitespace inside Base64URL is stripped cleanly
      expect(fromBase64Url(`  ${encoded.slice(0, 1)}\n\t ${encoded.slice(1)}  `)).toEqual(s);
    }

    // Large >32KB payload exercises the 0x8000 chunk loop in toBase64Url
    const big = new Uint8Array(40_000);
    for (let i = 0; i < big.length; i++) big[i] = (i * 37) & 0xff;
    expect(fromBase64Url(toBase64Url(big))).toEqual(big);

    // Reject empty, whitespace-only, standard base64 chars, padding '=', and punctuation
    expect(() => fromBase64Url('', 'Token')).toThrow('Token contains invalid Base64URL characters');
    expect(() => fromBase64Url('   \n  ', 'Token')).toThrow(
      'Token contains invalid Base64URL characters',
    );
    expect(() => fromBase64Url('abc+def', 'Sig')).toThrow(
      'Sig contains invalid Base64URL characters',
    );
    expect(() => fromBase64Url('abc/def', 'Sig')).toThrow(
      'Sig contains invalid Base64URL characters',
    );
    expect(() => fromBase64Url('YWJj=', 'Sig')).toThrow(
      'Sig contains invalid Base64URL characters',
    );
    expect(() => fromBase64Url('abc!def')).toThrow('Payload contains invalid Base64URL characters');
  });

  it('round-trips deflateRaw/inflateRawBounded, respects onlyIfSmaller, blocks zip-bombs, and handles missing streams', async () => {
    const repetitive = new TextEncoder().encode('BLUE-SKY-CIRCUIT-120HZ-'.repeat(200));
    const comp = await deflateRaw(repetitive, true);
    expect(comp.compressed).toBe(true);
    expect(comp.bytes.byteLength).toBeLessThan(repetitive.byteLength);

    const inflated = await inflateRawBounded(comp.bytes, repetitive.byteLength + 16);
    expect(inflated).toEqual(repetitive);

    // Tiny incompressible data with onlyIfSmaller = true returns raw bytes uncompressed
    const tiny = new Uint8Array([1, 2, 3]);
    const tinyKeep = await deflateRaw(tiny, true);
    expect(tinyKeep.compressed).toBe(false);
    expect(tinyKeep.bytes).toEqual(tiny);

    const tinyForce = await deflateRaw(tiny, false);
    expect(tinyForce.compressed).toBe(true);
    expect(await inflateRawBounded(tinyForce.bytes, 64)).toEqual(tiny);

    // Zip-bomb: 64 KB of zeros compresses to <100 bytes, must reject when inflated with small cap
    const bomb = new Uint8Array(65_536);
    const bombCompressed = await deflateRaw(bomb);
    expect(bombCompressed.compressed).toBe(true);
    expect(bombCompressed.bytes.byteLength).toBeLessThan(200);
    await expect(
      inflateRawBounded(bombCompressed.bytes, 1024, 'ZIP_BOMB_REJECTED'),
    ).rejects.toThrow('ZIP_BOMB_REJECTED');

    // Corrupted compressed bytes fail cleanly
    await expect(
      inflateRawBounded(new Uint8Array([0xff, 0x00, 0xab, 0xcd]), 1024),
    ).rejects.toBeInstanceOf(Error);

    // Missing CompressionStream / DecompressionStream fallback branches
    vi.stubGlobal('CompressionStream', undefined);
    try {
      const fallback = await deflateRaw(repetitive);
      expect(fallback.compressed).toBe(false);
      expect(fallback.bytes).toEqual(repetitive);
    } finally {
      vi.unstubAllGlobals();
    }

    vi.stubGlobal('CompressionStream', function BrokenCompressionStream() {
      throw new Error('unsupported codec');
    });
    try {
      const fallbackErr = await deflateRaw(repetitive);
      expect(fallbackErr.compressed).toBe(false);
      expect(fallbackErr.bytes).toEqual(repetitive);
    } finally {
      vi.unstubAllGlobals();
    }

    vi.stubGlobal('DecompressionStream', undefined);
    try {
      await expect(inflateRawBounded(comp.bytes, 10000)).rejects.toThrow('DecompressionStream');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('reads streams and JSON with hard byte bounds (with and without body stream)', async () => {
    const c1 = new TextEncoder().encode('{"ok":');
    const c2 = new TextEncoder().encode('true,"n":42}');

    const raw = await readStreamBounded(makeChunkedStream([c1, c2]), c1.byteLength + c2.byteLength);
    expect(new TextDecoder().decode(raw)).toBe('{"ok":true,"n":42}');

    await expect(readStreamBounded(makeChunkedStream([c1, c2]), 5, 'TOO_BIG')).rejects.toThrow(
      'TOO_BIG',
    );

    // readJsonBounded with ReadableStream body
    const parsedStream = await readJsonBounded<{ ok: boolean; n: number }>(
      {
        body: makeChunkedStream([c1, c2]),
        json: async () => ({ ok: false, n: 0 }),
      },
      64,
    );
    expect(parsedStream).toEqual({ ok: true, n: 42 });

    await expect(
      readJsonBounded(
        {
          body: makeChunkedStream([c1, c2]),
          json: async () => ({}),
        },
        8,
        'CAP_HIT',
      ),
    ).rejects.toThrow('CAP_HIT');

    // readJsonBounded without body stream falls back to .json()
    const parsedNoStream = await readJsonBounded<{ direct: string }>(
      {
        body: null,
        json: async () => ({ direct: 'yes' }),
      },
      16,
    );
    expect(parsedNoStream).toEqual({ direct: 'yes' });
  });

  it('unpacks columnar delta input planes, enforces exact byte length, and clamps/wraps signed steer', () => {
    expect(() => unpackInputPlanes(new Uint8Array(7), 2)).toThrow('expected 8, got 7');

    // 4 ticks: test -128 clamp to -127, wrap across +127 -> negative, throttle/brake uint8 wrap, flags XOR & 0x07 mask
    const n = 4;
    const raw = new Uint8Array(n * 4);
    // Steer deltas: [0x80 (-128 -> clamped -127), +128 (wraps to 0), +120 (+120), +20 (wraps to -116)]
    raw[0] = 0x80;
    raw[1] = 0x80; // -128 + (-128) mod 256 = 0
    raw[2] = 120;
    raw[3] = 20;
    // Throttle deltas: [200, 55 (->255), 10 (->9), 247 (->0)]
    raw[n + 0] = 200;
    raw[n + 1] = 55;
    raw[n + 2] = 10;
    raw[n + 3] = 247;
    // Brake deltas: [0, 128, 127 (->255), 1 (->0)]
    raw[n * 2 + 0] = 0;
    raw[n * 2 + 1] = 128;
    raw[n * 2 + 2] = 127;
    raw[n * 2 + 3] = 1;
    // Flags XOR deltas (with upper bits set to verify & 0x07 masking)
    raw[n * 3 + 0] = 0xf5; // -> 5
    raw[n * 3 + 1] = 0x03; // 5 ^ 3 = 6
    raw[n * 3 + 2] = 0x06; // 6 ^ 6 = 0
    raw[n * 3 + 3] = 0xff; // 0 ^ 7 = 7

    const planes = unpackInputPlanes(raw, n);
    expect(Array.from(planes.steerQ)).toEqual([-127, 0, 120, -116]);
    expect(Array.from(planes.throttleQ)).toEqual([200, 255, 9, 0]);
    expect(Array.from(planes.brakeQ)).toEqual([0, 128, 255, 0]);
    expect(Array.from(planes.flags)).toEqual([5, 6, 0, 7]);
  });

  it('sanitizes HTTPS and Bluesky CDN avatar URLs strictly', () => {
    expect(sanitizeHttpsUrl('  https://example.com/path?a=1#frag  ')).toBe(
      'https://example.com/path?a=1#frag',
    );
    expect(sanitizeHttpsUrl('http://example.com/a')).toBeNull();
    expect(sanitizeHttpsUrl('javascript:alert(1)')).toBeNull();
    expect(sanitizeHttpsUrl('data:image/png;base64,AAAA')).toBeNull();
    expect(sanitizeHttpsUrl('vbscript:msgbox(1)')).toBeNull();
    expect(sanitizeHttpsUrl('not a url')).toBeNull();
    expect(sanitizeHttpsUrl('')).toBeNull();
    expect(sanitizeHttpsUrl('   ')).toBeNull();
    expect(sanitizeHttpsUrl(null)).toBeNull();
    expect(sanitizeHttpsUrl(42)).toBeNull();
    expect(sanitizeHttpsUrl(`https://example.com/${'a'.repeat(2040)}`)).toBeNull();

    const validAvatar = 'https://cdn.bsky.app/img/avatar/plain/did:plc:abc/bafkrei123@jpeg';
    expect(sanitizeBskyAvatarUrl(validAvatar)).toBe(validAvatar);
    expect(sanitizeBskyAvatarUrl('http://cdn.bsky.app/img/avatar/a.jpg')).toBeNull();
    expect(sanitizeBskyAvatarUrl('https://evil.cdn.bsky.app/img/avatar/a.jpg')).toBeNull();
    expect(sanitizeBskyAvatarUrl('https://cdn.bsky.app.evil.com/a.jpg')).toBeNull();
    expect(sanitizeBskyAvatarUrl('https://example.com/cdn.bsky.app/a.jpg')).toBeNull();
    expect(sanitizeBskyAvatarUrl('javascript:alert(1)')).toBeNull();
    expect(sanitizeBskyAvatarUrl(undefined)).toBeNull();
  });
});

describe('inputQuant & surface helpers', () => {
  it('quantizes and dequantizes DriverInput with clamping and flag bit fidelity', () => {
    const res1 = quantizeDriverInput({
      steer: 0.5,
      throttle: 0.75,
      brake: 0.25,
      drift: true,
      shiftUp: false,
      shiftDown: true,
    });
    expect(res1.tick).toEqual({ steerQ: 64, throttleQ: 191, brakeQ: 64, flags: 5 });
    expect(
      dequantizeDriverInput(
        res1.tick.steerQ,
        res1.tick.throttleQ,
        res1.tick.brakeQ,
        res1.tick.flags,
      ),
    ).toEqual(res1.quantized);

    // Out-of-bounds clamping and all 3 flag bits set (1 | 2 | 4 = 7)
    const resClamp = quantizeDriverInput({
      steer: -3.5,
      throttle: 2.2,
      brake: -0.8,
      drift: true,
      shiftUp: true,
      shiftDown: true,
    });
    expect(resClamp.tick).toEqual({ steerQ: -127, throttleQ: 255, brakeQ: 0, flags: 7 });
    expect(resClamp.quantized).toEqual({
      steer: -1,
      throttle: 1,
      brake: 0,
      drift: true,
      shiftUp: true,
      shiftDown: true,
    });

    // Upper steer clamp & zero flags
    const resZero = quantizeDriverInput({
      steer: 9.9,
      throttle: 0,
      brake: 4,
      drift: false,
    });
    expect(resZero.tick).toEqual({ steerQ: 127, throttleQ: 0, brakeQ: 255, flags: 0 });
    expect(dequantizeDriverInput(127, 0, 255, 0)).toEqual({
      steer: 1,
      throttle: 0,
      brake: 1,
      drift: false,
      shiftUp: false,
      shiftDown: false,
    });
  });

  it('sanitizes RaceCc, scales CarSpec deterministically across CC tiers, and computes offroad affinity', () => {
    expect(CANONICAL_TIME_ATTACK_CC).toBe(200);
    expect(RACE_CC_LIST).toEqual([100, 150, 200, 300]);
    for (const cc of RACE_CC_LIST) {
      expect(sanitizeRaceCc(cc)).toBe(cc);
      expect(RACE_CC_META[cc].cc).toBe(cc);
    }
    expect(sanitizeRaceCc(50)).toBe(200);
    expect(sanitizeRaceCc(250)).toBe(200);
    expect(sanitizeRaceCc('300')).toBe(200);
    expect(sanitizeRaceCc(null)).toBe(200);
    expect(sanitizeRaceCc(undefined)).toBe(200);

    const baseCar = ALL_CARS[0];
    const scaled100 = applyRaceCcToSpec(baseCar, 100);
    const scaled150 = applyRaceCcToSpec(baseCar, 150);
    const scaled200 = applyRaceCcToSpec(baseCar, 200);
    const scaled300 = applyRaceCcToSpec(baseCar, 300);
    const scaledInvalid = applyRaceCcToSpec(baseCar, 999 as unknown as RaceCc);

    expect(scaled100.topSpeed).toBeLessThan(scaled150.topSpeed);
    expect(scaled150.topSpeed).toBeLessThan(scaled200.topSpeed);
    expect(scaled200.topSpeed).toBeLessThan(scaled300.topSpeed);
    expect(scaledInvalid).toEqual(scaled200);
    expect(scaled300.id).toBe(baseCar.id);
    expect(scaled300.massKg).toBe(baseCar.massKg);

    // Offroad affinity bounds & interpolation
    expect(computeOffroadAffinity(0.3)).toBe(0);
    expect(computeOffroadAffinity(0.44)).toBe(0);
    expect(computeOffroadAffinity(0.715)).toBeCloseTo(0.5, 5);
    expect(computeOffroadAffinity(0.99)).toBe(1);
    expect(computeOffroadAffinity(1.25)).toBe(1);

    // Metadata tables completeness
    expect(Object.keys(BUILD_CATEGORY_META)).toEqual(['aero', 'drift', 'rally', 'agile']);
    expect(Object.keys(CLASS_TIER_META)).toEqual(['D', 'C', 'B', 'A']);
    expect(Object.keys(SURFACE_META)).toEqual(['asphalt', 'gravel', 'ice', 'mixed']);
  });

  it('resolves active track surface across single-surface, multi-zone mixed, fallback, and wrapped arc lengths', () => {
    const asphaltTrack = ALL_TRACKS.find((t) => t.surface === 'asphalt')!;
    const iceTrack = ALL_TRACKS.find((t) => t.surface === 'ice')!;
    expect(getActiveSurfaceAtS(asphaltTrack, 123, 2000)).toBe('asphalt');
    expect(getActiveSurfaceAtS(iceTrack, 456, 2000)).toBe('ice');

    const mixedTrack: TrackDefinition = {
      ...asphaltTrack,
      id: 'test-mixed',
      surface: 'mixed',
      surfaceZones: [
        { startFrac: 0.2, endFrac: 0.4, surface: 'gravel' },
        { startFrac: 0.7, endFrac: 0.9, surface: 'ice' },
      ],
    };

    expect(getActiveSurfaceAtS(mixedTrack, 100, 1000)).toBe('asphalt');
    expect(getActiveSurfaceAtS(mixedTrack, 250, 1000)).toBe('gravel');
    expect(getActiveSurfaceAtS(mixedTrack, 500, 1000)).toBe('asphalt');
    expect(getActiveSurfaceAtS(mixedTrack, 800, 1000)).toBe('ice');
    // Wrap-around: negative s (-200 -> 800 -> frac 0.8 = ice) and s > L (1300 -> 300 -> frac 0.3 = gravel)
    expect(getActiveSurfaceAtS(mixedTrack, -200, 1000)).toBe('ice');
    expect(getActiveSurfaceAtS(mixedTrack, 1300, 1000)).toBe('gravel');

    // Edge cases: empty zones or non-positive totalLength default to asphalt
    expect(getActiveSurfaceAtS({ ...mixedTrack, surfaceZones: [] }, 250, 1000)).toBe('asphalt');
    expect(getActiveSurfaceAtS({ ...mixedTrack, surfaceZones: undefined }, 250, 1000)).toBe(
      'asphalt',
    );
    expect(getActiveSurfaceAtS(mixedTrack, 250, 0)).toBe('asphalt');
  });
});
