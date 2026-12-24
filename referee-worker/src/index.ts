/**
 * Blue Sky Circuit · Stateless ATProto Referee Worker (Cloudflare Workers compatible).
 *
 * Defeats slow-motion TAS and faster-than-realtime bot runs with ZERO database and ZERO custody:
 *  1. `POST /v1/session/start` issues a stateless HMAC-SHA256 challenge token `{ nonce, issuedAtMs, trackId, carId }`.
 *  2. Player binds `anchor = "referee:<nonce>"` into `ExecutionChainHasher` H_0 and races in real time.
 *  3. `POST /v1/session/verify` verifies the HMAC token, re-simulates the player's `BSC2:` 120 Hz input log
 *     using the EXACT shared `verifyInputProofDeterministic` physics engine, checks real wall-clock pacing
 *     (`elapsedMs` vs `simDurationMs + countdown`), and returns an Ed25519-signed `BSCS1:` attestation stamp!
 *  4. `GET /.well-known/referee-pubkey.json` publishes the Ed25519 public key so any browser verifies stamps trustlessly.
 */

import { decodeInputProof, verifyInputProofDeterministic } from '../../src/sim/inputProof';
import type { RefereeStampPayload } from '../../src/storage/refereeClient';

export interface RefereeWorkerEnv {
  /** Secret string for stateless HMAC-SHA256 challenge tokens (`wrangler secret put REFEREE_HMAC_SECRET`). */
  REFEREE_HMAC_SECRET?: string;
  /** Optional Ed25519 private key JWK JSON (`wrangler secret put REFEREE_ED25519_PRIVATE_JWK`). */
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

const CORS_HEADERS: Record<string, string> = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET,POST,OPTIONS',
  'access-control-allow-headers': 'content-type',
  'cache-control': 'no-store',
};

const COUNTDOWN_MS = 3200;
const MIN_PACING_SLACK_MS = 1000; // allows ~1s network jitter before flagging SPEEDUP_BOT
const MAX_PACING_SLACK_MS = 14_000; // allows normal start/network latency while busting 0.5x/0.25x slow-mo TAS!

let ephemeralKeyPairPromise: Promise<{ privateKey: CryptoKey; publicJwk: JsonWebKey }> | null = null;
let ephemeralHmacSecret: string | null = null;

function toBase64Url(bytes: Uint8Array): string {
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function fromBase64Url(str: string): Uint8Array {
  const pad = (4 - (str.length % 4)) % 4;
  const b64 = str.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat(pad);
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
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
    const privateKey = await crypto.subtle.importKey(
      'jwk',
      privJwk,
      { name: 'Ed25519' },
      false,
      ['sign'],
    );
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

async function signChallengeToken(
  payload: ChallengeTokenPayload,
  env: RefereeWorkerEnv,
): Promise<string> {
  const payloadB64 = toBase64Url(new TextEncoder().encode(JSON.stringify(payload)));
  const key = await getHmacKey(env);
  const sig = new Uint8Array(
    await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(payloadB64)),
  );
  return `${payloadB64}.${toBase64Url(sig)}`;
}

async function verifyChallengeToken(
  token: string,
  env: RefereeWorkerEnv,
): Promise<ChallengeTokenPayload | null> {
  const dot = token.indexOf('.');
  if (dot <= 0 || token.indexOf('.', dot + 1) !== -1) return null;
  const payloadB64 = token.slice(0, dot);
  const sigB64 = token.slice(dot + 1);
  try {
    const key = await getHmacKey(env);
    const sig = fromBase64Url(sigB64);
    const sigCopy = new Uint8Array(sig.byteLength);
    sigCopy.set(sig);
    const ok = await crypto.subtle.verify(
      'HMAC',
      key,
      sigCopy,
      new TextEncoder().encode(payloadB64),
    );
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
    return jsonRes(
      {
        iss: issuer,
        kid,
        alg: 'Ed25519',
        jwk: publicJwk,
      },
      200,
      { 'cache-control': 'public, max-age=3600' },
    );
  }

  if (request.method === 'GET' && url.pathname === '/health') {
    return jsonRes({ ok: true, service: 'bluesky-circuit-referee', kid, iss: issuer });
  }

  if (request.method === 'POST' && url.pathname === '/v1/session/start') {
    let body: { trackId?: string; carId?: string; did?: string; manualTransmission?: boolean };
    try {
      body = (await request.json()) as typeof body;
    } catch {
      return jsonRes({ ok: false, reason: 'INVALID_JSON' }, 400);
    }
    const trackId = typeof body.trackId === 'string' ? body.trackId.trim() : '';
    const carId = typeof body.carId === 'string' ? body.carId.trim() : '';
    if (!trackId || !carId || trackId.length > 64 || carId.length > 64) {
      return jsonRes({ ok: false, reason: 'MISSING_TRACK_OR_CAR' }, 400);
    }

    const nonceBytes = new Uint8Array(12);
    crypto.getRandomValues(nonceBytes);
    const nonce = Array.from(nonceBytes, (b) => b.toString(16).padStart(2, '0')).join('');
    const issuedAtMs = nowFn();
    const expiresAtMs = issuedAtMs + 360_000; // 6-minute window matching MAX_PROOF_TICKS (5 min + grace)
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
    let body: { token?: string; inputProof?: string };
    try {
      body = (await request.json()) as typeof body;
    } catch {
      return jsonRes({ ok: false, reason: 'INVALID_JSON' }, 400);
    }
    if (typeof body.token !== 'string' || typeof body.inputProof !== 'string') {
      return jsonRes({ ok: false, reason: 'MISSING_TOKEN_OR_PROOF' }, 400);
    }

    const challenge = await verifyChallengeToken(body.token, env);
    if (!challenge) {
      return jsonRes({ ok: false, reason: 'INVALID_CHALLENGE_TOKEN' }, 403);
    }

    const nowMs = nowFn();
    if (nowMs > challenge.expiresAtMs) {
      return jsonRes({ ok: false, reason: 'CHALLENGE_EXPIRED' }, 403);
    }

    let decoded;
    try {
      decoded = await decodeInputProof(body.inputProof);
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

    // 2. BIT-EXACT 120 Hz DETERMINISTIC PHYSICS RE-SIMULATION + SHA-256 CHAIN PROOF
    const simRes = await verifyInputProofDeterministic(body.inputProof, {
      trackId: challenge.trackId,
      carId: challenge.carId,
      anchor: expectedAnchor,
    });
    if (!simRes.ok || !simRes.proofHash) {
      return jsonRes({ ok: false, reason: simRes.reason }, 403);
    }

    // 3. Sign publicly verifiable Ed25519 Attestation Stamp (`BSCS1:...`)
    const stampPayload: RefereeStampPayload = {
      v: 1,
      iss: issuer,
      kid,
      did: challenge.did,
      trackId: decoded.trackId,
      carId: decoded.carId,
      lapMs: decoded.lapMs,
      proofHash: simRes.proofHash,
      anchor: expectedAnchor,
      simMs,
      elapsedMs,
      verifiedAt: new Date(nowMs).toISOString(),
      tasSuspect: Boolean(simRes.forensics?.suspect),
    };

    const payloadB64 = toBase64Url(new TextEncoder().encode(JSON.stringify(stampPayload)));
    const { privateKey } = await getEd25519Keys(env);
    const sigBytes = new Uint8Array(
      await crypto.subtle.sign('Ed25519', privateKey, new TextEncoder().encode(payloadB64)),
    );
    const stamp = `BSCS1:${payloadB64}.${toBase64Url(sigBytes)}`;

    return jsonRes({
      ok: true,
      stamp,
      payload: stampPayload,
      elapsedMs,
      simMs,
      simDurationMs: simRes.durationMs,
    });
  }

  return jsonRes({ ok: false, reason: 'NOT_FOUND' }, 404);
}

export default {
  async fetch(request: Request, env: RefereeWorkerEnv): Promise<Response> {
    return handleRefereeRequest(request, env);
  },
};
