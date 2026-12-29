import { afterEach, describe, expect, it, vi } from 'vitest';
import { ALL_CARS } from '../src/content/cars';
import { ALL_TRACKS } from '../src/content/tracks';
import {
  buildAtUriRaceInviteUrl,
  buildCodeRaceInviteUrl,
  computeNextP2PSeriesStandings,
  decodeManualSignalCode,
  decodeTelemetryPacket,
  encodeManualSignalCode,
  encodeTelemetryPacket,
  extractRaceInviteFromHash,
  isNewerSeq16,
  P2P_ANSWER_PREFIX,
  P2P_OFFER_PREFIX,
  SKYMATCH_ANSWER_PREFIX,
  SKYMATCH_OFFER_PREFIX,
  TELEMETRY_BYTES,
  TELEMETRY_MAGIC,
  type ManualSignalEnvelope,
  type TelemetryPacket,
} from '../src/net/protocol';
import { RemoteCarInterpolator } from '../src/net/remoteInterpolator';
import { createSkyMatchRecordAdapter, toSkyMatchEndpoints } from '../src/net/skymatchAdapter';
import { crc32, deflateRaw, toBase64Url } from '../src/sim/codecUtils';
import { RaceSimulation } from '../src/sim/raceState';
import { TrackSpline } from '../src/sim/spline';
import type { CarState } from '../src/sim/types';
import { AtprotoAuthManager } from '../src/storage/atprotoAuth';

const SAMPLE_SDP = [
  'v=0',
  'o=- 4928173645123456789 2 IN IP4 127.0.0.1',
  's=-',
  't=0 0',
  'a=group:BUNDLE 0',
  'a=extmap-allow-mixed',
  'a=msid-semantic: WMS',
  'm=application 9 UDP/DTLS/SCTP webrtc-datachannel',
  'c=IN IP4 0.0.0.0',
  'a=ice-ufrag:AbCd',
  'a=ice-pwd:0123456789abcdef0123456789abcdef',
  'a=ice-options:trickle',
  'a=fingerprint:sha-256 AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99',
  'a=setup:actpass',
  'a=mid:0',
  'a=sctp-port:5000',
  'a=max-message-size:262144',
  'a=candidate:1 1 udp 2122260223 192.168.1.42 54321 typ host generation 0',
  'a=candidate:2 1 udp 1686052607 203.0.113.10 54321 typ srflx raddr 192.168.1.42 rport 54321 generation 0',
  '',
].join('\r\n');

function makeTelemetryPacket(overrides: Partial<TelemetryPacket> = {}): TelemetryPacket {
  return {
    slot: 1,
    seq: 1,
    simTimeMs: 1000,
    s: 120.5,
    d: 2.25,
    yOffset: 0.4,
    psi: -0.18,
    vLong: 64.5,
    vLat: -3.2,
    yawVel: 0.75,
    totalProgress: 120.5,
    steer: -0.35,
    rpm: 8400,
    gear: 5,
    isDrifting: false,
    boosting: false,
    braking: false,
    finished: false,
    lap: 1,
    bodyRoll: 0.12,
    ...overrides,
  };
}

function buildManualCodeBytes(prefix: string, compressedFlag: number, payload: Uint8Array): string {
  const full = new Uint8Array(1 + payload.byteLength + 4);
  full[0] = compressedFlag;
  full.set(payload, 1);
  const view = new DataView(full.buffer);
  view.setUint32(1 + payload.byteLength, crc32(full.subarray(0, 1 + payload.byteLength)), true);
  return `${prefix}${toBase64Url(full)}`;
}

const TEST_TRACK = ALL_TRACKS[0];
const TEST_SPLINE = new TrackSpline(TEST_TRACK);

function createRemoteCar(slot = 1): CarState {
  const sim = new RaceSimulation({
    track: TEST_TRACK,
    playerSpec: ALL_CARS[0],
    allSpecs: ALL_CARS,
    aiCount: 0,
    difficulty: 'pro',
    laps: 3,
    manualTransmission: false,
    rngSeed: 123,
    onlinePeers: [
      { slot: 0, handle: 'host', spec: ALL_CARS[0], isLocal: true },
      { slot, handle: 'guest', spec: ALL_CARS[1], isLocal: false },
    ],
  });
  const remote = sim.cars.find((c) => c.isRemoteHuman);
  if (!remote) throw new Error('Expected remote human car in test RaceSimulation');
  return remote;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('src/net/protocol — Telemetry binary codec', () => {
  it('round-trips 48-byte packets across positive/negative kinematics, slots, laps, and all 16 flag combos', () => {
    for (let mask = 0; mask < 16; mask++) {
      const pkt = makeTelemetryPacket({
        slot: mask % 8,
        seq: (65528 + mask * 3) & 0xffff,
        simTimeMs: mask === 0 ? 0 : 12345.75 + mask * 50,
        s: mask % 2 === 0 ? -12.5 : 1420.25 + mask,
        d: mask % 2 === 0 ? -14.75 : 18.25,
        yOffset: mask % 3 === 0 ? 0 : 1.75 + mask * 0.2,
        psi: mask % 2 === 0 ? -Math.PI + 0.1 : Math.PI - 0.1,
        vLong: mask % 4 === 0 ? -15.5 : 88.25,
        vLat: mask % 2 === 0 ? -24.5 : 22.5,
        yawVel: mask % 2 === 0 ? -6.25 : 5.75,
        totalProgress: -40.5 + mask * 300,
        steer: (mask - 8) / 8,
        rpm: 1500 + mask * 1100,
        gear: (mask % 8) + 1,
        isDrifting: (mask & 1) !== 0,
        boosting: (mask & 2) !== 0,
        braking: (mask & 4) !== 0,
        finished: (mask & 8) !== 0,
        lap: mask * 15,
        bodyRoll: ((mask % 9) - 4) * 0.1,
      });

      const encoded = encodeTelemetryPacket(pkt);
      expect(encoded.byteLength).toBe(TELEMETRY_BYTES);
      expect(new Uint8Array(encoded)[0]).toBe(TELEMETRY_MAGIC);

      const decoded = decodeTelemetryPacket(encoded);
      expect(decoded).not.toBeNull();
      expect(decoded!.slot).toBe(pkt.slot);
      expect(decoded!.seq).toBe(pkt.seq);
      expect(decoded!.simTimeMs).toBeCloseTo(pkt.simTimeMs, 2);
      expect(decoded!.s).toBeCloseTo(pkt.s, 2);
      expect(decoded!.d).toBeCloseTo(pkt.d, 2);
      expect(decoded!.yOffset).toBeCloseTo(pkt.yOffset, 3);
      expect(decoded!.psi).toBeCloseTo(pkt.psi, 4);
      expect(decoded!.vLong).toBeCloseTo(pkt.vLong, 3);
      expect(decoded!.vLat).toBeCloseTo(pkt.vLat, 3);
      expect(decoded!.yawVel).toBeCloseTo(pkt.yawVel, 3);
      expect(decoded!.totalProgress).toBeCloseTo(pkt.totalProgress, 2);
      expect(decoded!.steer).toBeCloseTo(pkt.steer, 3);
      expect(decoded!.rpm).toBe(Math.round(pkt.rpm));
      expect(decoded!.gear).toBe(pkt.gear);
      expect(decoded!.isDrifting).toBe(pkt.isDrifting);
      expect(decoded!.boosting).toBe(pkt.boosting);
      expect(decoded!.braking).toBe(pkt.braking);
      expect(decoded!.finished).toBe(pkt.finished);
      expect(decoded!.lap).toBe(pkt.lap);
      expect(decoded!.bodyRoll).toBeCloseTo(pkt.bodyRoll, 3);
    }
  });

  it('decodes from a Uint8Array view with a non-zero byteOffset', () => {
    const pkt = makeTelemetryPacket({ slot: 3, seq: 4242, s: 777.5, lap: 2, boosting: true });
    const encoded = new Uint8Array(encodeTelemetryPacket(pkt));
    const padded = new Uint8Array(TELEMETRY_BYTES + 16);
    padded.fill(0xee);
    padded.set(encoded, 7);
    const slice = padded.subarray(7, 7 + TELEMETRY_BYTES);

    const decoded = decodeTelemetryPacket(slice);
    expect(decoded).not.toBeNull();
    expect(decoded!.slot).toBe(3);
    expect(decoded!.seq).toBe(4242);
    expect(decoded!.s).toBeCloseTo(777.5, 3);
    expect(decoded!.lap).toBe(2);
    expect(decoded!.boosting).toBe(true);
  });

  it('clamps out-of-range numeric fields on encode and decode', () => {
    const high = decodeTelemetryPacket(
      encodeTelemetryPacket(
        makeTelemetryPacket({
          d: 250,
          yOffset: 99,
          vLong: 500,
          vLat: 190,
          yawVel: 80,
          steer: 4.5,
          rpm: 90000,
          gear: 99,
          lap: 999,
          bodyRoll: 3.5,
        }),
      ),
    );
    expect(high).not.toBeNull();
    expect(high!.d).toBe(40);
    expect(high!.yOffset).toBe(30);
    expect(high!.vLong).toBe(140);
    expect(high!.vLat).toBe(60);
    expect(high!.yawVel).toBe(15);
    expect(high!.steer).toBe(1);
    expect(high!.rpm).toBe(25000);
    expect(high!.gear).toBe(15);
    expect(high!.lap).toBe(255);
    expect(high!.bodyRoll).toBe(0.5);

    const low = decodeTelemetryPacket(
      encodeTelemetryPacket(
        makeTelemetryPacket({
          d: -250,
          yOffset: -12,
          vLong: -200,
          vLat: -190,
          yawVel: -80,
          steer: -4.5,
          rpm: -500,
          gear: -3,
          lap: -5,
          bodyRoll: -3.5,
        }),
      ),
    );
    expect(low).not.toBeNull();
    expect(low!.d).toBe(-40);
    expect(low!.yOffset).toBe(0);
    expect(low!.vLong).toBe(-40);
    expect(low!.vLat).toBe(-60);
    expect(low!.yawVel).toBe(-15);
    expect(low!.steer).toBe(-1);
    expect(low!.rpm).toBe(0);
    expect(low!.gear).toBe(1);
    expect(low!.lap).toBe(0);
    expect(low!.bodyRoll).toBe(-0.5);

    // Even a raw wire packet with 0 in the gear nibble decodes safely as gear 1
    const raw = new Uint8Array(encodeTelemetryPacket(makeTelemetryPacket({ gear: 3 })));
    const dv = new DataView(raw.buffer);
    dv.setUint16(44, dv.getUint16(44, true) & ~0x0f, true);
    expect(decodeTelemetryPacket(raw)!.gear).toBe(1);
  });

  it('rejects wrong byte length, wrong magic byte, invalid slot > 7, and NaN/Infinity in every float field', () => {
    for (const badLen of [0, 1, 12, TELEMETRY_BYTES - 1, TELEMETRY_BYTES + 1, 96]) {
      expect(decodeTelemetryPacket(new ArrayBuffer(badLen))).toBeNull();
      expect(decodeTelemetryPacket(new Uint8Array(badLen))).toBeNull();
    }

    const wrongMagic = new Uint8Array(encodeTelemetryPacket(makeTelemetryPacket()));
    wrongMagic[0] = 0x00;
    expect(decodeTelemetryPacket(wrongMagic)).toBeNull();
    wrongMagic[0] = 0xb4;
    expect(decodeTelemetryPacket(wrongMagic)).toBeNull();

    for (const badSlot of [8, 9, 127, 255]) {
      const buf = encodeTelemetryPacket(makeTelemetryPacket({ slot: badSlot }));
      expect(decodeTelemetryPacket(buf)).toBeNull();
    }

    const floatFields: Array<keyof TelemetryPacket> = [
      'simTimeMs',
      's',
      'd',
      'yOffset',
      'psi',
      'vLong',
      'vLat',
      'yawVel',
      'totalProgress',
    ];
    for (const field of floatFields) {
      for (const badVal of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
        const buf = encodeTelemetryPacket(makeTelemetryPacket({ [field]: badVal }));
        expect(decodeTelemetryPacket(buf)).toBeNull();
      }
    }
  });
});

describe('src/net/protocol — isNewerSeq16', () => {
  it('handles normal increments, 16-bit wraparound, duplicates, old packets, and half-window boundary', () => {
    expect(isNewerSeq16(1, 0)).toBe(true);
    expect(isNewerSeq16(100, 99)).toBe(true);
    expect(isNewerSeq16(65535, 65534)).toBe(true);

    // 65535 -> 0 wraparound
    expect(isNewerSeq16(0, 65535)).toBe(true);
    expect(isNewerSeq16(12, 65530)).toBe(true);
    expect(isNewerSeq16(65535, 0)).toBe(false);
    expect(isNewerSeq16(65530, 12)).toBe(false);

    // Duplicates & out-of-order old packets
    expect(isNewerSeq16(0, 0)).toBe(false);
    expect(isNewerSeq16(12345, 12345)).toBe(false);
    expect(isNewerSeq16(65535, 65535)).toBe(false);
    expect(isNewerSeq16(99, 100)).toBe(false);
    expect(isNewerSeq16(0, 1)).toBe(false);

    // Exact half-window boundary (0x8000 = 32768)
    expect(isNewerSeq16(32767, 0)).toBe(true);
    expect(isNewerSeq16(32768, 0)).toBe(false);
    expect(isNewerSeq16(32769, 0)).toBe(false);
    expect(isNewerSeq16(0, 32768)).toBe(false);
    expect(isNewerSeq16(0, 32769)).toBe(true);
  });
});

describe('src/net/protocol — Manual signal codes (BSCR1: / BSCA1:) & hash routing', () => {
  it('round-trips compressed BSCR1 offer & BSCA1 answer codes with SDP compaction', async () => {
    const offer: ManualSignalEnvelope = {
      v: 1,
      kind: 'offer',
      roomId: 'ROOM-ALPHA-1',
      handle: 'mike10010100.com',
      carId: 'vectra-f94',
      did: 'did:plc:mike10010100',
      avatar: 'https://cdn.bsky.app/img/avatar/plain/did:plc:mike10010100/bafkreitest@jpeg',
      trackId: 'riviera-sunway',
      laps: 3,
      aiCount: 4,
      difficulty: 'ace',
      raceCc: 300,
      noContact: true,
      sdp: SAMPLE_SDP,
    };

    const offerCode = await encodeManualSignalCode(offer);
    expect(offerCode.startsWith(P2P_OFFER_PREFIX)).toBe(true);
    // Raw JSON would be ~1000+ chars; deflate-raw should compact it materially
    expect(offerCode.length).toBeLessThan(JSON.stringify(offer).length);

    const decodedOffer = await decodeManualSignalCode(offerCode);
    expect(decodedOffer).toEqual(offer);

    const answer: ManualSignalEnvelope = {
      v: 1,
      kind: 'answer',
      roomId: 'ROOM-ALPHA-1',
      handle: 'alice.bsky.social',
      carId: 'apex-gt1',
      noContact: false,
      sdp: SAMPLE_SDP,
    };
    const answerCode = await encodeManualSignalCode(answer);
    expect(answerCode.startsWith(P2P_ANSWER_PREFIX)).toBe(true);

    // Also accepts full URLs and #race= fragments with surrounding whitespace
    const decodedFromUrl = await decodeManualSignalCode(
      `  https://circuit.example/#race=${answerCode}  `,
    );
    expect(decodedFromUrl.kind).toBe('answer');
    expect(decodedFromUrl.roomId).toBe('ROOM-ALPHA-1');
    expect(decodedFromUrl.handle).toBe('alice.bsky.social');
    expect(decodedFromUrl.carId).toBe('apex-gt1');
    expect(decodedFromUrl.noContact).toBe(false);
    expect(decodedFromUrl.raceCc).toBeUndefined();
    expect(decodedFromUrl.sdp).toBe(SAMPLE_SDP);
  });

  it('sanitizes untrusted envelope fields and supports uncompressed flag=0 payloads', async () => {
    const rawEnvelope = {
      v: 1,
      kind: 'offer',
      roomId: 'R'.repeat(60),
      handle: '   ',
      carId: '',
      avatar: 'https://evil.tracker.example/pixel.png',
      raceCc: 999,
      noContact: 1,
      sdp: 'v=0\r\ns=-\r\n',
    };
    const uncompressedCode = buildManualCodeBytes(
      P2P_OFFER_PREFIX,
      0,
      new TextEncoder().encode(JSON.stringify(rawEnvelope)),
    );

    const decoded = await decodeManualSignalCode(uncompressedCode);
    expect(decoded.roomId).toHaveLength(32);
    expect(decoded.handle).toBe('RACER');
    expect(decoded.carId).toBe('vectra-f94');
    expect(decoded.avatar).toBeUndefined();
    expect(decoded.raceCc).toBe(200);
    expect(decoded.noContact).toBe(true);

    // Also test encoding fallback when CompressionStream is absent
    vi.stubGlobal('CompressionStream', undefined);
    const fallbackCode = await encodeManualSignalCode({
      v: 1,
      kind: 'offer',
      roomId: 'NO-CS',
      handle: 'driver\u202e\u0001name',
      carId: 'vectra-f94',
      avatar: 'javascript:alert(1)',
      sdp: 'v=0\r\ns=-\r\n',
    });
    const decodedFallback = await decodeManualSignalCode(fallbackCode);
    expect(decodedFallback.roomId).toBe('NO-CS');
    expect(decodedFallback.handle).toBe('drivername');
    expect(decodedFallback.avatar).toBeUndefined();
  });

  it('rejects oversized, wrong-prefix, corrupt Base64URL, truncated, CRC-tampered, malformed JSON, bad schema, prefix-mismatched, and zip-bomb codes', async () => {
    await expect(
      decodeManualSignalCode(`${P2P_OFFER_PREFIX}${'A'.repeat(24_001)}`),
    ).rejects.toThrow(/maximum allowed length/i);
    await expect(decodeManualSignalCode('BSCX1:abcdef123456')).rejects.toThrow(
      /Expected invite code/i,
    );
    await expect(decodeManualSignalCode(`${P2P_OFFER_PREFIX}invalid!!!chars`)).rejects.toThrow(
      /Base64URL/i,
    );
    await expect(decodeManualSignalCode(`${P2P_OFFER_PREFIX}AAAA`)).rejects.toThrow(/too short/i);

    const validOffer = await encodeManualSignalCode({
      v: 1,
      kind: 'offer',
      roomId: 'TAMPER1',
      handle: 'host',
      carId: 'vectra-f94',
      sdp: 'v=0\r\ns=-\r\n',
    });
    const idx = validOffer.length - 4;
    const flippedChar = validOffer[idx] === 'A' ? 'B' : 'A';
    const tampered = `${validOffer.slice(0, idx)}${flippedChar}${validOffer.slice(idx + 1)}`;
    await expect(decodeManualSignalCode(tampered)).rejects.toThrow(/checksum failed/i);

    // Valid CRC32 over malformed JSON
    const badJsonCode = buildManualCodeBytes(
      P2P_OFFER_PREFIX,
      0,
      new TextEncoder().encode('{not-valid-json'),
    );
    await expect(decodeManualSignalCode(badJsonCode)).rejects.toThrow(/JSON is malformed/i);

    // Valid CRC32 over schema violations
    const invalidSchemas = [
      { v: 2, kind: 'offer', roomId: 'A', sdp: 'v=0\r\n' },
      { v: 1, kind: 'ice', roomId: 'A', sdp: 'v=0\r\n' },
      { v: 1, kind: 'offer', roomId: 123, sdp: 'v=0\r\n' },
      { v: 1, kind: 'offer', roomId: 'A', sdp: 'not-an-sdp-body' },
    ];
    for (const bad of invalidSchemas) {
      const code = buildManualCodeBytes(
        P2P_OFFER_PREFIX,
        0,
        new TextEncoder().encode(JSON.stringify(bad)),
      );
      await expect(decodeManualSignalCode(code)).rejects.toThrow(/schema validation/i);
    }

    // Prefix vs kind mismatch (BSCR1 wrapping answer, BSCA1 wrapping offer)
    const offerPrefixWithAnswer = buildManualCodeBytes(
      P2P_OFFER_PREFIX,
      0,
      new TextEncoder().encode(
        JSON.stringify({ v: 1, kind: 'answer', roomId: 'A', sdp: 'v=0\r\n' }),
      ),
    );
    await expect(decodeManualSignalCode(offerPrefixWithAnswer)).rejects.toThrow(
      /prefix does not match/i,
    );

    const answerPrefixWithOffer = buildManualCodeBytes(
      P2P_ANSWER_PREFIX,
      0,
      new TextEncoder().encode(
        JSON.stringify({ v: 1, kind: 'offer', roomId: 'A', sdp: 'v=0\r\n' }),
      ),
    );
    await expect(decodeManualSignalCode(answerPrefixWithOffer)).rejects.toThrow(
      /prefix does not match/i,
    );

    // Zip-bomb protection: >64 KiB inflated payload inside a tiny valid-CRC32 deflated code
    const hugeJson = new TextEncoder().encode(
      JSON.stringify({ v: 1, kind: 'offer', roomId: 'BOMB', sdp: `v=0\r\n${'a'.repeat(70_000)}` }),
    );
    const { bytes: bombBytes, compressed } = await deflateRaw(hugeJson);
    expect(compressed).toBe(true);
    const bombCode = buildManualCodeBytes(P2P_OFFER_PREFIX, 1, bombBytes);
    expect(bombCode.length).toBeLessThan(24_000);
    await expect(decodeManualSignalCode(bombCode)).rejects.toThrow(/maximum allowed size/i);
  });

  it('builds and parses #race= invite URLs for AT-URIs, BSCR1/BSCA1 codes, and rejects unrelated hashes', () => {
    const atUri = 'at://did:plc:mike1001/com.mike10010100.blueskycircuit.lobby/3lroom99';
    const atUrl = buildAtUriRaceInviteUrl(atUri, 'https://circuit.bsky.test/play#old-hash');
    expect(atUrl).toBe(`https://circuit.bsky.test/play#race=${atUri}`);
    expect(extractRaceInviteFromHash(new URL(atUrl).hash)).toEqual({ kind: 'aturi', value: atUri });

    const codeUrl = buildCodeRaceInviteUrl(
      'BSCR1:abcDEF_123-xyz',
      'https://circuit.bsky.test/#ignored',
    );
    expect(codeUrl).toBe('https://circuit.bsky.test/#race=BSCR1:abcDEF_123-xyz');
    expect(extractRaceInviteFromHash(new URL(codeUrl).hash)).toEqual({
      kind: 'code',
      value: 'BSCR1:abcDEF_123-xyz',
    });

    // Default baseHref fallback when window is undefined vs defined
    expect(buildAtUriRaceInviteUrl(atUri)).toBe(`http://127.0.0.1:5173/#race=${atUri}`);
    expect(buildCodeRaceInviteUrl('BSCA1:xyz_09')).toBe('http://127.0.0.1:5173/#race=BSCA1:xyz_09');
    vi.stubGlobal('window', { location: { href: 'https://live.example/race#menu' } });
    expect(buildAtUriRaceInviteUrl(atUri)).toBe(`https://live.example/race#race=${atUri}`);
    expect(buildCodeRaceInviteUrl('BSCA1:xyz_09')).toBe(
      'https://live.example/race#race=BSCA1:xyz_09',
    );

    // Hash extraction edge cases
    expect(extractRaceInviteFromHash('#foo=1&race=BSCA1:hello_world-9')).toEqual({
      kind: 'code',
      value: 'BSCA1:hello_world-9',
    });
    expect(extractRaceInviteFromHash('race=BSCR1:bareCode123')).toEqual({
      kind: 'code',
      value: 'BSCR1:bareCode123',
    });
    expect(extractRaceInviteFromHash(`#race=${encodeURIComponent(atUri)}`)).toEqual({
      kind: 'aturi',
      value: atUri,
    });
    // Malformed percent encoding in raw at:// falls back to raw string; in encoded at%3A%2F%2F returns null
    expect(extractRaceInviteFromHash('#race=at://did:plc:abc/%E0%A4%A')).toEqual({
      kind: 'aturi',
      value: 'at://did:plc:abc/%E0%A4%A',
    });
    expect(extractRaceInviteFromHash('#race=at%3A%2F%2Fdid%3Aplc%3Aabc%2F%ZZ')).toBeNull();

    // Empty / invalid / unrelated hashes
    expect(extractRaceInviteFromHash('')).toBeNull();
    expect(extractRaceInviteFromHash('#')).toBeNull();
    expect(extractRaceInviteFromHash('#settings')).toBeNull();
    expect(extractRaceInviteFromHash('#race=https://evil.example/payload')).toBeNull();
    expect(extractRaceInviteFromHash('#race=UNKNOWN:1234')).toBeNull();
  });
});

describe('src/net/remoteInterpolator — RemoteCarInterpolator', () => {
  it('interpolates smoothly with wrap-safe Cubic Hermite across s=0 and psi=+/-PI without backward jumps', () => {
    const interp = new RemoteCarInterpolator(60, 220);
    const car = createRemoteCar(1);
    const L = TEST_SPLINE.totalLength;
    const speed = 72; // m/s

    // Push 20 packets (>16 ring buffer cap) crossing the s=0 start/finish line
    for (let k = 0; k < 20; k++) {
      const simMs = 1000 + k * 50;
      const s = TEST_SPLINE.wrapS(L - 35 + k * speed * 0.05);
      interp.pushPacket(
        makeTelemetryPacket({
          slot: 1,
          seq: (65532 + k) & 0xffff, // wraps 65535 -> 0 mid-stream!
          simTimeMs: simMs,
          s,
          d: Math.sin(k * 0.2) * 3.0,
          yOffset: k % 4 === 0 ? 0.5 : 0.1,
          psi: 0.04 * Math.cos(k * 0.2),
          vLong: speed,
          vLat: 1.5,
          yawVel: 0.05,
          steer: 0.25,
          rpm: 7500,
          gear: k >= 10 ? 5 : 4,
          isDrifting: k >= 10,
          boosting: k >= 12,
          braking: k < 4,
          lap: 1,
          bodyRoll: 0.08,
        }),
        simMs + 6,
      );
    }

    // Out-of-order and duplicate seq16 packets MUST be dropped
    interp.pushPacket(
      makeTelemetryPacket({
        slot: 1,
        seq: 10, // older than latest seq=15
        simTimeMs: 2500,
        s: 500,
        d: 9,
      }),
      2010,
    );
    interp.pushPacket(
      makeTelemetryPacket({
        slot: 1,
        seq: 15, // exact duplicate of latest seq
        simTimeMs: 2600,
        s: 600,
        d: -9,
      }),
      2020,
    );

    // Sample at 120 Hz across the s=0 wrap window (simTime ~1450..1750ms)
    let prevS: number | null = null;
    let sawWrap = false;
    const stepDeltas: number[] = [];
    for (let f = 0; f < 45; f++) {
      const nowMs = 1520 + f * (1000 / 120);
      const ok = interp.applyToCar(car, TEST_SPLINE, 1 / 120, nowMs);
      expect(ok).toBe(true);
      if (prevS !== null) {
        stepDeltas.push(TEST_SPLINE.deltaS(prevS, car.s));
        if (prevS > L - 15 && car.s < 15) sawWrap = true;
      }
      prevS = car.s;
    }
    expect(stepDeltas).toHaveLength(44);
    expect(Math.min(...stepDeltas)).toBeGreaterThan(0.15);
    expect(Math.max(...stepDeltas)).toBeLessThan(1.3);
    expect(sawWrap).toBe(true);
    expect(car.p2pSuspect).not.toBe(true);
    expect(car.worldPos).toBeDefined();
    expect(car.worldForward).toBeDefined();
    expect(car.travelForward).toBeDefined();

    // Sampling earlier than the oldest buffered packet clamps t to 0 cleanly
    expect(interp.applyToCar(car, TEST_SPLINE, 1 / 60, 900)).toBe(true);
    expect(Number.isFinite(car.s)).toBe(true);

    // Also verify wrap-safe heading interpolation across the +PI / -PI seam during a slow spin
    const spinInterp = new RemoteCarInterpolator(50, 200);
    const spinCar = createRemoteCar(2);
    spinInterp.pushPacket(
      makeTelemetryPacket({
        slot: 2,
        seq: 1,
        simTimeMs: 1000,
        s: 100,
        psi: Math.PI - 0.1,
        vLong: 0,
        yawVel: 2,
      }),
      1000,
    );
    spinInterp.pushPacket(
      makeTelemetryPacket({
        slot: 2,
        seq: 2,
        simTimeMs: 1100,
        s: 100,
        psi: -Math.PI + 0.1,
        vLong: 0,
        yawVel: 2,
      }),
      1100,
    );
    expect(spinInterp.applyToCar(spinCar, TEST_SPLINE, 1 / 60, 1100)).toBe(true);
    expect(Math.abs(spinCar.psi)).toBeGreaterThan(Math.PI - 0.2);
  });

  it('supports dead-reckoning bounded extrapolation and remotePeerId slot fallback', () => {
    const interp = new RemoteCarInterpolator(60, 200);
    const car = createRemoteCar(2);
    // Simulate remote car where playerSlot === -1 and stream is looked up via remotePeerId
    car.playerSlot = -1;
    car.remotePeerId = 'slot-2';

    expect(interp.applyToCar(car, TEST_SPLINE, 1 / 60, 1000)).toBe(false);

    interp.pushPacket(
      makeTelemetryPacket({
        slot: 2,
        seq: 1,
        simTimeMs: 1000,
        s: 80,
        d: 0,
        psi: 0,
        vLong: 50,
        vLat: 0,
        yawVel: 0.4,
        boosting: true,
      }),
      1000,
    );

    // At nowMs=1160 -> targetSimMs=1100 (+100ms extrap)
    expect(interp.applyToCar(car, TEST_SPLINE, 1 / 60, 1160)).toBe(true);
    const sAt100ms = car.s;
    expect(TEST_SPLINE.deltaS(80, sAt100ms)).toBeGreaterThan(3.0);
    expect(car.boostTimer).toBe(0.25);
    expect(car.speed).toBeLessThan(50); // velocity damped exponentially

    // At nowMs=5000 (+3940ms past latest): MUST stay bounded by maxExtrapMs (200ms)!
    expect(interp.applyToCar(car, TEST_SPLINE, 1 / 60, 5000)).toBe(true);
    const sAtMax = car.s;
    expect(TEST_SPLINE.deltaS(80, sAtMax)).toBeLessThan(12.0);

    // Unrecognized remotePeerId returns false
    car.remotePeerId = 'unknown-peer';
    expect(interp.applyToCar(car, TEST_SPLINE, 1 / 60, 1200)).toBe(false);
  });

  it('neutralizes speedhack, flying y, OOB d, forged laps/progress/finished, and flags teleporting peers', () => {
    const interp = new RemoteCarInterpolator(50, 200);
    const car = createRemoteCar(1);

    // Initial legitimate packet
    interp.pushPacket(
      makeTelemetryPacket({
        slot: 1,
        seq: 1,
        simTimeMs: 1000,
        s: 50,
        d: 0,
        yOffset: 0,
        vLong: 45,
        vLat: 0,
        lap: 1,
      }),
      1005,
    );
    expect(interp.applyToCar(car, TEST_SPLINE, 1 / 60, 1060)).toBe(true);
    expect(car.p2pSuspect).not.toBe(true);

    // Malicious packet: 200 m/s speedhack, flying y=25, OOB d=90, +450m teleport, forged lap=255/finished=true
    interp.pushPacket(
      makeTelemetryPacket({
        slot: 1,
        seq: 2,
        simTimeMs: 1050,
        s: TEST_SPLINE.wrapS(500),
        d: 90,
        yOffset: 25,
        vLong: 200,
        vLat: 40,
        yawVel: 35,
        totalProgress: 9_999_999,
        rpm: 99_000,
        gear: 14,
        finished: true,
        lap: 255,
        bodyRoll: 2.0,
      }),
      1055,
    );
    expect(interp.applyToCar(car, TEST_SPLINE, 1 / 60, 1110)).toBe(true);

    const smp = TEST_SPLINE.sampleAtS(car.s);
    const wallLimit = smp.halfWidth + TEST_SPLINE.def.wallOffset;
    expect(car.speed).toBeLessThanOrEqual(car.spec.topSpeed * 1.28 + 0.5);
    expect(Math.abs(car.d)).toBeLessThanOrEqual(wallLimit + 1e-4);
    expect(car.yOffset).toBeLessThanOrEqual(1.65 + 1e-6);
    expect(Math.abs(car.yawVel)).toBeLessThanOrEqual(11);
    expect(Math.abs(car.bodyRoll)).toBeLessThanOrEqual(0.25);
    expect(car.rpm).toBeLessThanOrEqual(car.spec.maxRpm * 1.1 + 1e-3);
    expect(car.gear).toBeLessThanOrEqual(car.spec.gears);
    expect(car.finished).toBe(false);
    expect(car.lap).toBeLessThanOrEqual(1);
    expect(car.totalProgress).toBeLessThan(10_000);
    expect(car.p2pSuspect).toBe(true);
  });

  it('flags p2pSuspect after 4 sustained speed violations even without teleporting', () => {
    const interp = new RemoteCarInterpolator(50, 200);
    const car = createRemoteCar(1);
    const excessSpeed = car.spec.topSpeed * 1.28 + 20;

    for (let i = 1; i <= 4; i++) {
      const tMs = 1000 + i * 50;
      interp.pushPacket(
        makeTelemetryPacket({
          slot: 1,
          seq: i,
          simTimeMs: tMs,
          s: 100 + i * 3, // modest distance step (no teleport!)
          vLong: excessSpeed,
          vLat: 0,
        }),
        tMs,
      );
      interp.applyToCar(car, TEST_SPLINE, 1 / 60, tMs + 60);
    }

    expect(car.p2pSuspect).toBe(true);
    expect(car.speed).toBeLessThanOrEqual(car.spec.topSpeed * 1.28 + 0.5);
  });

  it('tracks sequential checkpoints, lap increments, grid/reverse totalProgress, and finished lock locally', () => {
    const interp = new RemoteCarInterpolator(0, 200);
    const car = createRemoteCar(1);
    const L = TEST_SPLINE.totalLength;
    car.lap = 0;
    car.checkpointMask = 0;
    car.finished = false;

    let seq = 1;
    let tMs = 1000;
    const driveToFrac = (frac: number, speed = 2.0) => {
      const s = TEST_SPLINE.wrapS(frac * L);
      interp.pushPacket(
        makeTelemetryPacket({
          slot: 1,
          seq: seq++,
          simTimeMs: tMs,
          s,
          vLong: speed,
          vLat: 0,
          lap: 99, // forged lap ignored!
          totalProgress: 999_999,
        }),
        tMs,
      );
      interp.applyToCar(car, TEST_SPLINE, 1 / 60, tMs);
      tMs += 50;
    };

    // Start on grid slightly behind start line (lap 0, normS > 0.5 -> negative totalProgress)
    const stepM = 12; // safely below maxPlausibleStep (~23m)
    const driveMeters = (sMeters: number, speed = 2.0) =>
      driveToFrac(TEST_SPLINE.wrapS(sMeters) / L, speed);

    driveMeters(L - 10);
    expect(car.lap).toBe(0);
    expect(car.totalProgress).toBeLessThan(0);
    expect(car.slipAngle).toBe(0); // speed <= 3.5 -> slipAngle 0

    // Walk across start/finish line into lap 1
    driveMeters(L - 2);
    driveMeters(4);
    expect(car.lap).toBe(1);
    expect(car.checkpointMask).toBe(0);
    expect(car.totalProgress).toBeGreaterThanOrEqual(0);

    // Reverse back behind start line right after lap 1 start (checkpointMask===0 && normS > 0.75)
    driveMeters(L - 4);
    expect(car.lap).toBe(1);
    expect(car.totalProgress).toBeLessThan(0);

    // Cross forward again without checkpoints -> MUST NOT increment lap!
    driveMeters(4);
    expect(car.lap).toBe(1);

    // Drive smoothly around entire track in plausible steps to trigger all 3 checkpoints & complete lap 1
    for (let s = 4 + stepM; s <= L + stepM; s += stepM) {
      driveMeters(s, 50);
    }
    expect(car.lap).toBe(2);
    expect(car.checkpointMask).toBe(0);
    expect(car.totalProgress).toBeGreaterThanOrEqual(L);

    // Once car.finished is locally set true, totalProgress is frozen
    car.finished = true;
    const lockedProgress = car.totalProgress;
    driveMeters(20, 50);
    expect(car.totalProgress).toBe(lockedProgress);
  });

  it('tracks stale peers via hasFreshSignal and cleans up via removeSlot and reset', () => {
    const interp = new RemoteCarInterpolator();
    const car1 = createRemoteCar(1);
    const car2 = createRemoteCar(2);

    expect(interp.hasFreshSignal(1, 1000)).toBe(false);

    interp.pushPacket(makeTelemetryPacket({ slot: 1, seq: 1, simTimeMs: 1000 }), 1000);
    interp.pushPacket(makeTelemetryPacket({ slot: 2, seq: 1, simTimeMs: 1000 }), 1000);

    expect(interp.hasFreshSignal(1, 4499, 3500)).toBe(true);
    expect(interp.hasFreshSignal(1, 4500, 3500)).toBe(false);
    expect(interp.hasFreshSignal(2, 2000, 3500)).toBe(true);

    // removeSlot drops only slot 1
    interp.removeSlot(1);
    expect(interp.hasFreshSignal(1, 1500)).toBe(false);
    expect(interp.applyToCar(car1, TEST_SPLINE, 1 / 60, 1500)).toBe(false);
    expect(interp.hasFreshSignal(2, 1500)).toBe(true);
    expect(interp.applyToCar(car2, TEST_SPLINE, 1 / 60, 1500)).toBe(true);

    // reset drops all remaining slots
    interp.reset();
    expect(interp.hasFreshSignal(2, 1500)).toBe(false);
    expect(interp.applyToCar(car2, TEST_SPLINE, 1 / 60, 1500)).toBe(false);
  });

  it('tracks SkyMatch AdaptiveJitterBuffer telemetry & adapts playout delay cleanly', () => {
    const interp = new RemoteCarInterpolator('adaptive', 220);
    expect(interp.getPeerJitterTelemetry(1)).toBeNull();
    expect(interp.getRecommendedPlayoutDelayMs(1)).toBe(68);

    interp.pushPacket(makeTelemetryPacket({ slot: 1, seq: 1, simTimeMs: 1000 }), 1020);
    interp.pushPacket(makeTelemetryPacket({ slot: 1, seq: 2, simTimeMs: 1050 }), 1071);
    interp.pushPacket(makeTelemetryPacket({ slot: 1, seq: 4, simTimeMs: 1150 }), 1210); // drop seq 3 + jitter spike

    const tel = interp.getPeerJitterTelemetry(1);
    expect(tel).not.toBeNull();
    expect(tel!.packetLoss).toBeGreaterThan(0);
    expect(interp.getRecommendedPlayoutDelayMs(1)).toBeGreaterThanOrEqual(38);
    expect(interp.getRecommendedPlayoutDelayMs(1)).toBeLessThanOrEqual(120);
    expect(interp.getRecommendedPlayoutDelayMs()).toBeGreaterThanOrEqual(68);
  });
});

describe('SkyMatch protocol routing & adapter integration', () => {
  it('supports #match= and SKM1:/SKMA1: invite hashes alongside legacy #race= and BSCR1:', () => {
    const smUri = 'at://did:plc:mike1001/com.mike10010100.skymatch.lobby/3lroom77';
    expect(extractRaceInviteFromHash(`#match=${encodeURIComponent(smUri)}`)).toEqual({
      kind: 'aturi',
      value: smUri,
    });
    expect(extractRaceInviteFromHash(`#match=${smUri}`)).toEqual({
      kind: 'aturi',
      value: smUri,
    });
    expect(extractRaceInviteFromHash(`#match=${SKYMATCH_OFFER_PREFIX}abcDEF-123_9`)).toEqual({
      kind: 'code',
      value: `${SKYMATCH_OFFER_PREFIX}abcDEF-123_9`,
    });
    expect(extractRaceInviteFromHash(`#race=${SKYMATCH_ANSWER_PREFIX}xyz_09`)).toEqual({
      kind: 'code',
      value: `${SKYMATCH_ANSWER_PREFIX}xyz_09`,
    });
    expect(buildCodeRaceInviteUrl(`${SKYMATCH_OFFER_PREFIX}abc`, 'https://x.test/')).toBe(
      `https://x.test/#match=${SKYMATCH_OFFER_PREFIX}abc`,
    );
  });

  it('maps local pdsOverrideUrl to allowLocalPds and bridges AtprotoAuthManager into AtprotoRecordAdapter', async () => {
    const localEp = toSkyMatchEndpoints({ pdsOverrideUrl: 'http://127.0.0.1:4444' });
    expect(localEp.allowLocalPds).toBe(true);
    expect(localEp.pdsOverrideUrl).toBe('http://127.0.0.1:4444');

    const prodEp = toSkyMatchEndpoints({ relayUrl: 'https://relay1.us-east.bsky.network' });
    expect(prodEp.allowLocalPds).toBe(false);

    const auth = new AtprotoAuthManager();
    const adapter = createSkyMatchRecordAdapter(auth, { publicAppViewUrl: '' });
    expect(adapter.getIdentity()).toBeNull();
    expect((await adapter.getFollowDids!()).size).toBe(0);
    expect((await adapter.getFollowerDids!()).size).toBe(0);
    expect((await adapter.getBlockedDids!()).size).toBe(0);
  });

  it('accumulates multi-race P2P session series points, wins, and tie-breakers cleanly', () => {
    const r1 = computeNextP2PSeriesStandings(
      [],
      [
        { key: 'did:plc:alice', handle: 'alice.bsky.social', position: 1 },
        { key: 'did:plc:mike', handle: 'mike10010100.com', position: 2 },
        { key: 'did:plc:carol', handle: 'carol.bsky.social', position: 12 }, // 9th+ -> 1 pt
      ],
    );
    expect(r1).toEqual([
      {
        key: 'did:plc:alice',
        handle: 'alice.bsky.social',
        points: 10,
        wins: 1,
        races: 1,
        lastPos: 1,
      },
      { key: 'did:plc:mike', handle: 'mike10010100.com', points: 8, wins: 0, races: 1, lastPos: 2 },
      {
        key: 'did:plc:carol',
        handle: 'carol.bsky.social',
        points: 1,
        wins: 0,
        races: 1,
        lastPos: 12,
      },
    ]);

    // Race #2: Mike wins (10+8=18 pts, 1W), Alice 2nd (10+8=18 pts, 1W -> alpha tie-break keeps Alice #1)
    const r2 = computeNextP2PSeriesStandings(r1, [
      { key: 'did:plc:mike', handle: 'mike10010100.com', position: 1 },
      { key: 'did:plc:alice', handle: 'alice.bsky.social', position: 2 },
      { key: 'did:plc:dave', handle: 'dave.bsky.social', position: 3 },
    ]);
    // Input array must not be mutated
    expect(r1[0].points).toBe(10);
    expect(r2.map((x) => [x.handle, x.points, x.wins, x.races, x.lastPos])).toEqual([
      ['alice.bsky.social', 18, 1, 2, 2],
      ['mike10010100.com', 18, 1, 2, 1],
      ['dave.bsky.social', 6, 0, 1, 3],
      ['carol.bsky.social', 1, 0, 1, 12],
    ]);
  });
});
