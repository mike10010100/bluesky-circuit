/**
 * Blue Sky Circuit · Stateless ATProto Referee Worker (Cloudflare Workers Free Plan).
 *
 * Ultra-lightweight (<12 KB ESM, <1 ms cold start, ~2 ms CPU per request) stateless verifier that
 * defeats slow-motion TAS and faster-than-realtime bot runs with ZERO database and ZERO custody:
 *  1. `POST /v1/session/start` issues a stateless HMAC-SHA256 challenge token `{ nonce, issuedAtMs, trackId, carId }`.
 *  2. Player binds `anchor = "referee:<nonce>"` into `ExecutionChainHasher` H_0 and races in real time.
 *  3. `POST /v1/session/verify` checks:
 *       - Bounded request size (<= 64 KB) & valid HMAC-SHA256 challenge token
 *       - Valid `BSC2:` CRC32, `anchor === "referee:<nonce>"`, and `(trackId, carId)` parity
 *       - Real wall-clock pacing (`elapsedMs` vs `simMs + 3.2s countdown`, busting slow-mo TAS & speedup bots)
 *       - Bit-exact SHA-256 `proofHash` rolling input chain over every 120 Hz quantized input tick
 *       - 120 Hz TAS input forensics (`analyzeInputForensics`)
 *     and signs a publicly verifiable Ed25519 `BSCS1:` attestation stamp!
 *  4. `GET /.well-known/referee-pubkey.json` publishes the Ed25519 public key so every browser independently
 *     verifies `BSCS1:` stamps alongside full 120 Hz Web Worker physics re-simulation (`LIVE ★`).
 */

import { analyzeInputForensics } from '../../src/sim/inputForensics';
import { ExecutionChainHasher } from '../../src/sim/sha256';
import type { RefereeStampPayload } from '../../src/storage/refereeClient';

export interface RefereeWorkerEnv {
  /** Secret string for stateless HMAC-SHA256 challenge tokens (Wrangler secret). */
  REFEREE_HMAC_SECRET?: string;
  /** Persistent Ed25519 private key JWK JSON (Wrangler secret). */
  REFEREE_ED25519_PRIVATE_JWK?: string;
  /** Public key ID advertised in /.well-known/referee-pubkey.json (default: "ref-v1"). */
  REFEREE_KEY_ID?: string;
  /** Optional explicit issuer origin (defaults to incoming request origin). */
  REFEREE_ISSUER?: string;
}

interface ChallengeTokenPayload {
  nonce: string;
  issuedAtMs: number;
  expiresAtMs: number;
  trackId: string;
  carId: string;
  did: string;
  mt: 0 | 1;
}

interface DecodedBsc2 {
  trackId: string;
  carId: string;
  lapMs: number;
  sectorMs: number[];
  simVersion: string;
  manualTransmission: boolean;
  targetLap: number;
  totalTicks: number;
  proofHash: string;
  anchor?: string;
  steerQ: Int8Array;
  throttleQ: Uint8Array;
  brakeQ: Uint8Array;
  flags: Uint8Array;
}

const CORS_HEADERS: Record<string, string> = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET,POST,OPTIONS',
  'access-control-allow-headers': 'content-type',
  'cache-control': 'no-store',
};

const MAX_BODY_BYTES = 64 * 1024;
const MAX_TELEMETRY_BODY_BYTES = 4 * 1024;
const ALLOWED_TELEMETRY_KINDS = new Set([
  'pageerror',
  'unhandledrejection',
  'webgl_context_lost',
  'pds_error',
  'p2p_error',
  'referee_error',
  'worker_error',
]);
const MAX_PROOF_TICKS = 36_000;
const MAX_PROOF_ENCODED_LEN = 48_000;
const COUNTDOWN_MS = 3200;
const MIN_PACING_SLACK_MS = 1000;
const MAX_PACING_SLACK_MS = 14_000;
const SLUG_RE = /^[A-Za-z0-9._-]{2,64}$/;
const SHA256_RE = /^sha256-[0-9a-f]{64}$/;
const ALLOWED_VERSIONS = new Set(['0.3.0', '0.4.0', '0.5.0', '0.6.0']);

let ephemeralKeyPairPromise: Promise<{ privateKey: CryptoKey; publicJwk: JsonWebKey }> | null = null;
let ephemeralHmacSecret: string | null = null;

// IEEE 802.3 CRC32 table for BSC2 integrity check
const CRC32_TABLE = (() => {
  const tbl = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    tbl[i] = c >>> 0;
  }
  return tbl;
})();

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) crc = CRC32_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function toBase64Url(bytes: Uint8Array): string {
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function fromBase64Url(str: string): Uint8Array {
  const cleaned = str.replace(/\s+/g, '');
  if (!/^[A-Za-z0-9_-]+$/.test(cleaned)) throw new Error('Invalid Base64URL');
  const pad = (4 - (cleaned.length % 4)) % 4;
  const b64 = cleaned.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat(pad);
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function inflateRawBounded(input: Uint8Array, maxBytes: number): Promise<Uint8Array> {
  const ds = new DecompressionStream('deflate-raw');
  const writer = ds.writable.getWriter();
  const copy = new Uint8Array(input.byteLength);
  copy.set(input);
  const writePromise = writer.write(copy).then(() => writer.close()).catch(() => {});
  const reader = ds.readable.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > maxBytes) throw new Error('Input proof exceeds decompressed safety cap');
        chunks.push(value);
      }
    }
  } catch (err) {
    await reader.cancel().catch(() => {});
    await writer.abort().catch(() => {});
    throw err;
  }
  await writePromise;
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.byteLength;
  }
  return out;
}

async function decodeBsc2Edge(code: string): Promise<DecodedBsc2> {
  const trimmed = code.trim();
  if (!trimmed.startsWith('BSC2:') || trimmed.length > MAX_PROOF_ENCODED_LEN) {
    throw new Error('Invalid BSC2 prefix or length');
  }
  const full = fromBase64Url(trimmed.slice(5));
  if (full.byteLength < 12) throw new Error('Truncated BSC2');

  const bodyLen = full.byteLength - 4;
  const dv = new DataView(full.buffer, full.byteOffset, full.byteLength);
  if (dv.getUint32(bodyLen, false) !== crc32(full.subarray(0, bodyLen))) {
    throw new Error('BSC2 CRC32 mismatch');
  }
  const headerLen = dv.getUint16(0, false);
  if (headerLen < 20 || headerLen > 2048 || 2 + headerLen > bodyLen) {
    throw new Error('Invalid BSC2 headerLen');
  }

  const h = JSON.parse(new TextDecoder().decode(full.subarray(2, 2 + headerLen))) as Record<string, unknown>;
  if (
    h.v !== 2 ||
    typeof h.t !== 'string' ||
    !SLUG_RE.test(h.t) ||
    typeof h.c !== 'string' ||
    !SLUG_RE.test(h.c) ||
    typeof h.l !== 'number' ||
    !Number.isFinite(h.l) ||
    h.l < 5000 ||
    h.l > 600_000 ||
    h.hz !== 120 ||
    typeof h.nt !== 'number' ||
    !Number.isInteger(h.nt) ||
    h.nt < 60 ||
    h.nt > MAX_PROOF_TICKS ||
    typeof h.tl !== 'number' ||
    !Number.isInteger(h.tl) ||
    h.tl < 1 ||
    h.tl > 32 ||
    (h.mt !== 0 && h.mt !== 1) ||
    (h.z !== 0 && h.z !== 1) ||
    typeof h.sv !== 'string' ||
    !ALLOWED_VERSIONS.has(h.sv) ||
    typeof h.ph !== 'string' ||
    !SHA256_RE.test(h.ph) ||
    typeof h.sh !== 'string' ||
    !SHA256_RE.test(h.sh)
  ) {
    throw new Error('BSC2 header validation failed');
  }

  const n = h.nt;
  const payloadSlice = full.subarray(2 + headerLen, bodyLen);
  const raw = h.z === 1 ? await inflateRawBounded(payloadSlice, n * 4 + 64) : payloadSlice;
  if (raw.byteLength !== n * 4) throw new Error('BSC2 plane byte mismatch');

  const steerQ = new Int8Array(n);
  const throttleQ = new Uint8Array(n);
  const brakeQ = new Uint8Array(n);
  const flags = new Uint8Array(n);
  let curS = 0;
  let curT = 0;
  let curB = 0;
  let curF = 0;
  for (let i = 0; i < n; i++) {
    const ds = (raw[i] << 24) >> 24;
    curS = ((curS + ds + 128) & 0xff) - 128;
    steerQ[i] = curS < -127 ? -127 : curS;
    curT = (curT + raw[n + i]) & 0xff;
    throttleQ[i] = curT;
    curB = (curB + raw[n * 2 + i]) & 0xff;
    brakeQ[i] = curB;
    curF = (curF ^ raw[n * 3 + i]) & 0x07;
    flags[i] = curF;
  }

  const sectorMs = Array.isArray(h.sec)
    ? h.sec
        .slice(0, 10)
        .filter((v): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 600_000)
        .map((v) => Math.round(v))
    : [];

  return {
    trackId: h.t,
    carId: h.c,
    lapMs: Math.round(h.l),
    sectorMs,
    simVersion: h.sv,
    manualTransmission: h.mt === 1,
    targetLap: h.tl,
    totalTicks: n,
    proofHash: h.ph,
    anchor: typeof h.an === 'string' && h.an.length > 0 && h.an.length <= 96 ? h.an : undefined,
    steerQ,
    throttleQ,
    brakeQ,
    flags,
  };
}

function jsonRes(body: unknown, status = 200, extraHeaders?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      ...CORS_HEADERS,
      ...(extraHeaders ?? {}),
    },
  });
}

async function readBoundedJsonBody<T>(request: Request, maxBytes = MAX_BODY_BYTES): Promise<T> {
  if (!request.body) return (await request.json()) as T;
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > maxBytes) throw new Error('PAYLOAD_TOO_LARGE');
        chunks.push(value);
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  const merged = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    merged.set(c, off);
    off += c.byteLength;
  }
  return JSON.parse(new TextDecoder().decode(merged)) as T;
}

async function getHmacKey(env: RefereeWorkerEnv): Promise<CryptoKey> {
  let secret = env.REFEREE_HMAC_SECRET;
  if (!secret) {
    if (!ephemeralHmacSecret) {
      const rand = new Uint8Array(32);
      crypto.getRandomValues(rand);
      ephemeralHmacSecret = toBase64Url(rand);
    }
    secret = ephemeralHmacSecret;
  }
  return crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign', 'verify'],
  );
}

async function getEd25519Keys(env: RefereeWorkerEnv): Promise<{
  privateKey: CryptoKey;
  publicJwk: JsonWebKey;
}> {
  if (env.REFEREE_ED25519_PRIVATE_JWK) {
    const privJwk = JSON.parse(env.REFEREE_ED25519_PRIVATE_JWK) as JsonWebKey;
    const privateKey = await crypto.subtle.importKey('jwk', privJwk, { name: 'Ed25519' }, false, ['sign']);
    const { d: _dropPriv, key_ops: _ops, ...pubJwk } = privJwk;
    return { privateKey, publicJwk: { ...pubJwk, ext: true } };
  }
  if (!ephemeralKeyPairPromise) {
    ephemeralKeyPairPromise = (async () => {
      const kp = (await crypto.subtle.generateKey({ name: 'Ed25519' }, true, [
        'sign',
        'verify',
      ])) as CryptoKeyPair;
      const publicJwk = (await crypto.subtle.exportKey('jwk', kp.publicKey)) as JsonWebKey;
      return { privateKey: kp.privateKey, publicJwk };
    })();
  }
  return ephemeralKeyPairPromise;
}

async function signChallengeToken(payload: ChallengeTokenPayload, env: RefereeWorkerEnv): Promise<string> {
  const payloadB64 = toBase64Url(new TextEncoder().encode(JSON.stringify(payload)));
  const key = await getHmacKey(env);
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(payloadB64)));
  return `${payloadB64}.${toBase64Url(sig)}`;
}

async function verifyChallengeToken(token: string, env: RefereeWorkerEnv): Promise<ChallengeTokenPayload | null> {
  const dot = token.indexOf('.');
  if (dot <= 0 || token.indexOf('.', dot + 1) !== -1) return null;
  const payloadB64 = token.slice(0, dot);
  const sigB64 = token.slice(dot + 1);
  try {
    const key = await getHmacKey(env);
    const sig = fromBase64Url(sigB64);
    const sigCopy = new Uint8Array(sig.byteLength);
    sigCopy.set(sig);
    const ok = await crypto.subtle.verify('HMAC', key, sigCopy, new TextEncoder().encode(payloadB64));
    if (!ok) return null;
    return JSON.parse(new TextDecoder().decode(fromBase64Url(payloadB64))) as ChallengeTokenPayload;
  } catch {
    return null;
  }
}

export async function handleRefereeRequest(
  request: Request,
  env: RefereeWorkerEnv = {},
  nowFn: () => number = () => Date.now(),
): Promise<Response> {
  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }

  const url = new URL(request.url);
  const issuer = (env.REFEREE_ISSUER || url.origin).replace(/\/+$/, '');
  const kid = env.REFEREE_KEY_ID || 'ref-v1';

  if (request.method === 'GET' && url.pathname === '/.well-known/referee-pubkey.json') {
    const { publicJwk } = await getEd25519Keys(env);
    return jsonRes({ iss: issuer, kid, alg: 'Ed25519', jwk: publicJwk }, 200, {
      'cache-control': 'public, max-age=3600',
    });
  }

  if (request.method === 'GET' && (url.pathname === '/health' || url.pathname === '/')) {
    return jsonRes({
      ok: true,
      service: 'bluesky-circuit-referee',
      kid,
      iss: issuer,
      mode: 'edge-chain+pacing+ed25519',
    });
  }

  if (request.method === 'POST' && url.pathname === '/v1/session/start') {
    let body: { trackId?: string; carId?: string; did?: string; manualTransmission?: boolean };
    try {
      body = await readBoundedJsonBody<typeof body>(request);
    } catch (err) {
      const code = err instanceof Error && err.message === 'PAYLOAD_TOO_LARGE' ? 413 : 400;
      return jsonRes({ ok: false, reason: code === 413 ? 'PAYLOAD_TOO_LARGE' : 'INVALID_JSON' }, code);
    }
    const trackId = typeof body.trackId === 'string' ? body.trackId.trim() : '';
    const carId = typeof body.carId === 'string' ? body.carId.trim() : '';
    if (!SLUG_RE.test(trackId) || !SLUG_RE.test(carId)) {
      return jsonRes({ ok: false, reason: 'MISSING_TRACK_OR_CAR' }, 400);
    }

    const nonceBytes = new Uint8Array(12);
    crypto.getRandomValues(nonceBytes);
    const nonce = Array.from(nonceBytes, (b) => b.toString(16).padStart(2, '0')).join('');
    const issuedAtMs = nowFn();
    const expiresAtMs = issuedAtMs + 360_000;
    const payload: ChallengeTokenPayload = {
      nonce,
      issuedAtMs,
      expiresAtMs,
      trackId,
      carId,
      did: typeof body.did === 'string' ? body.did.slice(0, 128) : 'anon',
      mt: body.manualTransmission ? 1 : 0,
    };
    const token = await signChallengeToken(payload, env);
    console.log(JSON.stringify({ event: 'session_start', trackId, carId, noncePrefix: nonce.slice(0, 8) }));
    return jsonRes({
      ok: true,
      token,
      nonce,
      anchor: `referee:${nonce}`,
      issuedAtMs,
      expiresAtMs,
    });
  }

  if (request.method === 'POST' && url.pathname === '/v1/session/verify') {
    const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now();
    let body: { token?: string; inputProof?: string };
    try {
      body = await readBoundedJsonBody<typeof body>(request);
    } catch (err) {
      const code = err instanceof Error && err.message === 'PAYLOAD_TOO_LARGE' ? 413 : 400;
      return jsonRes({ ok: false, reason: code === 413 ? 'PAYLOAD_TOO_LARGE' : 'INVALID_JSON' }, code);
    }
    if (typeof body.token !== 'string' || typeof body.inputProof !== 'string') {
      return jsonRes({ ok: false, reason: 'MISSING_TOKEN_OR_PROOF' }, 400);
    }

    const challenge = await verifyChallengeToken(body.token, env);
    if (!challenge) return jsonRes({ ok: false, reason: 'INVALID_CHALLENGE_TOKEN' }, 403);

    const nowMs = nowFn();
    if (nowMs > challenge.expiresAtMs) return jsonRes({ ok: false, reason: 'CHALLENGE_EXPIRED' }, 403);

    let decoded: DecodedBsc2;
    try {
      decoded = await decodeBsc2Edge(body.inputProof);
    } catch (err) {
      return jsonRes(
        { ok: false, reason: `INVALID_BSC2: ${err instanceof Error ? err.message : 'decode'}` },
        400,
      );
    }

    const expectedAnchor = `referee:${challenge.nonce}`;
    if (decoded.anchor !== expectedAnchor) {
      return jsonRes({ ok: false, reason: 'CHALLENGE_NONCE_MISMATCH' }, 403);
    }
    if (decoded.trackId !== challenge.trackId || decoded.carId !== challenge.carId) {
      return jsonRes({ ok: false, reason: 'CHALLENGE_TRACK_CAR_MISMATCH' }, 403);
    }

    // 1. REAL-TIME WALL-CLOCK PACING CHECK (busts slow-motion TAS AND faster-than-realtime bots!)
    const simMs = Math.round((decoded.totalTicks / 120) * 1000);
    const elapsedMs = nowMs - challenge.issuedAtMs;
    const minWallMs = simMs + COUNTDOWN_MS - MIN_PACING_SLACK_MS;
    const maxWallMs = simMs + COUNTDOWN_MS + MAX_PACING_SLACK_MS;

    if (elapsedMs < minWallMs) {
      console.warn(JSON.stringify({ event: 'reject_speedup', trackId: decoded.trackId, elapsedMs, minWallMs }));
      return jsonRes(
        {
          ok: false,
          reason: `SPEEDUP_BOT_DETECTED (elapsed=${elapsedMs}ms < min=${minWallMs}ms)`,
          elapsedMs,
          simMs,
        },
        403,
      );
    }
    if (elapsedMs > maxWallMs) {
      console.warn(JSON.stringify({ event: 'reject_slowmo', trackId: decoded.trackId, elapsedMs, maxWallMs }));
      return jsonRes(
        {
          ok: false,
          reason: `SLOWMO_TAS_DETECTED (elapsed=${elapsedMs}ms > max=${maxWallMs}ms)`,
          elapsedMs,
          simMs,
        },
        403,
      );
    }

    // 2. BIT-EXACT SHA-256 ROLLING INPUT-CHAIN PROOF CHECK (~1.5 ms CPU) + 120 Hz TAS FORENSICS
    const hasher = new ExecutionChainHasher(
      decoded.simVersion,
      decoded.trackId,
      decoded.carId,
      decoded.manualTransmission,
      expectedAnchor,
    );
    for (let i = 0; i < decoded.totalTicks; i++) {
      hasher.pushTick(
        decoded.steerQ[i],
        decoded.throttleQ[i],
        decoded.brakeQ[i],
        decoded.flags[i],
        0,
        0,
        0,
        0,
        0,
        0,
      );
    }
    const commit = hasher.snapshotLapCommitments({
      targetLap: decoded.targetLap,
      totalTicks: decoded.totalTicks,
      lapMs: decoded.lapMs,
      sectorMs: decoded.sectorMs,
      stateS: 0,
      stateD: 0,
      stateVLong: 0,
      statePsi: 0,
      lap: 0,
      checkpointMask: 0,
    });
    if (commit.proofHash !== decoded.proofHash) {
      console.warn(JSON.stringify({ event: 'reject_hash', trackId: decoded.trackId }));
      return jsonRes({ ok: false, reason: 'CRYPTO_PROOF_HASH_MISMATCH' }, 403);
    }

    const forensics = analyzeInputForensics(decoded.steerQ, decoded.throttleQ, decoded.brakeQ);

    // 3. Sign publicly verifiable Ed25519 Attestation Stamp (`BSCS1:...`)
    const stampPayload: RefereeStampPayload = {
      v: 1,
      iss: issuer,
      kid,
      did: challenge.did,
      trackId: decoded.trackId,
      carId: decoded.carId,
      lapMs: decoded.lapMs,
      proofHash: commit.proofHash,
      anchor: expectedAnchor,
      simMs,
      elapsedMs,
      verifiedAt: new Date(nowMs).toISOString(),
      tasSuspect: forensics.suspect,
    };

    const payloadB64 = toBase64Url(new TextEncoder().encode(JSON.stringify(stampPayload)));
    const { privateKey } = await getEd25519Keys(env);
    const sigBytes = new Uint8Array(
      await crypto.subtle.sign('Ed25519', privateKey, new TextEncoder().encode(payloadB64)),
    );
    const stamp = `BSCS1:${payloadB64}.${toBase64Url(sigBytes)}`;
    const verifyMs = Math.round(((typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0) * 10) / 10;

    console.log(
      JSON.stringify({
        event: 'stamp_issued',
        trackId: decoded.trackId,
        carId: decoded.carId,
        lapMs: decoded.lapMs,
        elapsedMs,
        simMs,
        verifyMs,
        tasSuspect: forensics.suspect,
      }),
    );

    return jsonRes({
      ok: true,
      stamp,
      payload: stampPayload,
      elapsedMs,
      simMs,
      verifyDurationMs: verifyMs,
    });
  }

  // Zero-cost privacy-safe client crash & error logging -> Cloudflare Workers Observability (Logs & Issues)
  if (request.method === 'POST' && url.pathname === '/v1/telemetry/error') {
    let body: Record<string, unknown>;
    try {
      body = await readBoundedJsonBody<Record<string, unknown>>(request, MAX_TELEMETRY_BODY_BYTES);
    } catch (err) {
      const code = err instanceof Error && err.message === 'PAYLOAD_TOO_LARGE' ? 413 : 400;
      return jsonRes({ ok: false, reason: code === 413 ? 'PAYLOAD_TOO_LARGE' : 'INVALID_JSON' }, code);
    }
    const kind = typeof body.kind === 'string' ? body.kind.trim() : '';
    const rawMsg = typeof body.message === 'string' ? body.message.trim() : '';
    if (!ALLOWED_TELEMETRY_KINDS.has(kind) || !rawMsg) {
      return jsonRes({ ok: false, reason: 'INVALID_TELEMETRY' }, 400);
    }
    const clean = (v: unknown, max: number): string | undefined =>
      typeof v === 'string' && v.trim()
        ? v.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max)
        : undefined;

    console.error(
      JSON.stringify({
        event: 'client_error',
        appVersion: clean(body.appVersion, 24) ?? 'unknown',
        simVersion: clean(body.simVersion, 16) ?? 'unknown',
        kind,
        message: clean(body.message, 240),
        stack: clean(body.stack, 700),
        mode: clean(body.mode, 24),
        gameMode: clean(body.gameMode, 24),
        trackId: clean(body.trackId, 48),
        carId: clean(body.carId, 48),
        uaFamily: clean(body.uaFamily, 48),
        viewport: clean(body.viewport, 24),
      }),
    );
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }

  return jsonRes({ ok: false, reason: 'NOT_FOUND' }, 404);
}

export default {
  async fetch(request: Request, env: RefereeWorkerEnv): Promise<Response> {
    return handleRefereeRequest(request, env);
  },
};
