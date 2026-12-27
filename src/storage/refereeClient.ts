/**
 * Client for the optional stateless ATProto Referee Worker (real-time wall-clock pacing attestation).
 *
 * When a user configures a Referee Worker URL (e.g. a free-tier Cloudflare Worker), solo Time Attack
 * sessions request a signed challenge nonce right before `3..2..1..GO!`, bind `referee:<nonce>` into
 * `ExecutionChainHasher` H_0, and submit the finished `BSC2:` proof for real-time wall-clock pacing
 * verification. The Referee returns an Ed25519-signed `BSCS1:` stamp that gets stored right inside
 * the player's own sovereign PDS lap record and verified trustlessly by any browser!
 */

import { stripTrailingSlashes } from '../sim/codecUtils';

export const REFEREE_STAMP_PREFIX = 'BSCS1:';

export interface RefereeSessionChallenge {
  refereeUrl: string;
  token: string;
  nonce: string;
  anchor: string; // "referee:<nonce>"
  issuedAtMs: number;
  expiresAtMs: number;
}

export interface RefereeStampPayload {
  v: 1;
  iss: string;
  kid: string;
  did: string;
  trackId: string;
  carId: string;
  lapMs: number;
  proofHash: string;
  anchor: string;
  simMs: number;
  elapsedMs: number;
  verifiedAt: string;
  tasSuspect: boolean;
}

interface RefereePubKeyDoc {
  iss: string;
  kid: string;
  alg: 'Ed25519';
  jwk: JsonWebKey;
}

const pubKeyCache = new Map<string, Promise<CryptoKey | null>>();

function fromBase64Url(str: string): Uint8Array {
  const cleaned = str.replace(/\s+/g, '');
  if (!/^[A-Za-z0-9_-]+$/.test(cleaned)) {
    throw new Error('Invalid Base64URL string');
  }
  const pad = (4 - (cleaned.length % 4)) % 4;
  const b64 = cleaned.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat(pad);
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function isValidRefereeUrl(url: string): boolean {
  const trimmed = url.trim();
  if (!trimmed) return false;
  try {
    const u = new URL(trimmed);
    if (u.protocol === 'https:') return true;
    if (u.protocol === 'http:' && (u.hostname === '127.0.0.1' || u.hostname === 'localhost')) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

export function parseRefereeStamp(stamp: string): {
  payload: RefereeStampPayload;
  payloadBytes: Uint8Array;
  sigBytes: Uint8Array;
} | null {
  const trimmed = stamp.trim();
  if (!trimmed.startsWith(REFEREE_STAMP_PREFIX) || trimmed.length > 2048) return null;
  const rest = trimmed.slice(REFEREE_STAMP_PREFIX.length);
  const dotIdx = rest.indexOf('.');
  if (dotIdx <= 0 || rest.indexOf('.', dotIdx + 1) !== -1) return null;

  try {
    const payloadB64 = rest.slice(0, dotIdx);
    const sigB64 = rest.slice(dotIdx + 1);
    const payloadBytes = new TextEncoder().encode(payloadB64);
    const jsonBytes = fromBase64Url(payloadB64);
    const sigBytes = fromBase64Url(sigB64);
    if (sigBytes.byteLength !== 64) return null;

    const payload = JSON.parse(new TextDecoder().decode(jsonBytes)) as RefereeStampPayload;
    if (
      payload.v !== 1 ||
      typeof payload.iss !== 'string' ||
      !isValidRefereeUrl(payload.iss) ||
      typeof payload.kid !== 'string' ||
      typeof payload.trackId !== 'string' ||
      typeof payload.carId !== 'string' ||
      typeof payload.lapMs !== 'number' ||
      typeof payload.proofHash !== 'string' ||
      typeof payload.anchor !== 'string'
    ) {
      return null;
    }
    return { payload, payloadBytes, sigBytes };
  } catch {
    return null;
  }
}

async function loadRefereePublicKey(
  issOrigin: string,
  expectedKid: string,
): Promise<CryptoKey | null> {
  if (typeof crypto === 'undefined' || !crypto.subtle) return null;
  const cleanOrigin = stripTrailingSlashes(issOrigin);
  const cacheKey = `${cleanOrigin}|${expectedKid}`;
  let pending = pubKeyCache.get(cacheKey);
  if (!pending) {
    pending = (async () => {
      try {
        const res = await fetch(`${cleanOrigin}/.well-known/referee-pubkey.json`, {
          signal: AbortSignal.timeout(4000),
        });
        if (!res.ok) return null;
        const doc = (await res.json()) as RefereePubKeyDoc;
        if (!doc.jwk || doc.alg !== 'Ed25519' || doc.kid !== expectedKid) return null;
        return await crypto.subtle.importKey('jwk', doc.jwk, { name: 'Ed25519' }, false, [
          'verify',
        ]);
      } catch {
        return null;
      }
    })();
    pubKeyCache.set(cacheKey, pending);
  }
  const key = await pending;
  if (!key) pubKeyCache.delete(cacheKey);
  return key;
}

export function clearRefereeKeyCache(): void {
  pubKeyCache.clear();
}

/**
 * Verify an Ed25519-signed `BSCS1:` real-time pacing stamp directly in the browser against
 * the Referee Worker's public key + confirm binding to `(trackId, carId, lapMs, proofHash, anchor)`.
 */
export async function verifyRefereeStamp(
  stamp: string,
  expected: {
    trackId: string;
    carId: string;
    lapMs: number;
    proofHash?: string;
    anchor?: string;
    trustedRefereeUrl?: string;
  },
): Promise<{ ok: boolean; reason: string; payload?: RefereeStampPayload }> {
  const parsed = parseRefereeStamp(stamp);
  if (!parsed) return { ok: false, reason: 'MALFORMED_STAMP' };
  const { payload, payloadBytes, sigBytes } = parsed;

  if (expected.trustedRefereeUrl) {
    const trustedOrigin = new URL(expected.trustedRefereeUrl).origin;
    const stampOrigin = new URL(payload.iss).origin;
    if (stampOrigin !== trustedOrigin) {
      return { ok: false, reason: 'UNTRUSTED_REFEREE_ISSUER' };
    }
  }

  if (
    payload.trackId !== expected.trackId ||
    payload.carId !== expected.carId ||
    payload.lapMs !== Math.round(expected.lapMs) ||
    (expected.proofHash && payload.proofHash !== expected.proofHash) ||
    (expected.anchor && payload.anchor !== expected.anchor)
  ) {
    return { ok: false, reason: 'STAMP_BINDING_MISMATCH' };
  }

  const pubKey = await loadRefereePublicKey(payload.iss, payload.kid);
  if (!pubKey) return { ok: false, reason: 'REFEREE_PUBKEY_UNAVAILABLE' };

  try {
    const sigCopy = new Uint8Array(sigBytes.byteLength);
    sigCopy.set(sigBytes);
    const dataCopy = new Uint8Array(payloadBytes.byteLength);
    dataCopy.set(payloadBytes);
    const valid = await crypto.subtle.verify('Ed25519', pubKey, sigCopy, dataCopy);
    if (!valid) return { ok: false, reason: 'INVALID_ED25519_SIGNATURE' };
    return { ok: true, reason: 'LIVE_ATTESTED', payload };
  } catch {
    return { ok: false, reason: 'ED25519_VERIFY_UNSUPPORTED' };
  }
}

export async function startRefereeSession(
  refereeUrl: string,
  params: { trackId: string; carId: string; did?: string; manualTransmission: boolean },
): Promise<RefereeSessionChallenge | null> {
  if (!isValidRefereeUrl(refereeUrl)) return null;
  const base = stripTrailingSlashes(refereeUrl);
  try {
    const res = await fetch(`${base}/v1/session/start`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(params),
      signal: AbortSignal.timeout(4000),
    });
    if (!res.ok) return null;
    const body = (await res.json()) as {
      token?: string;
      nonce?: string;
      anchor?: string;
      issuedAtMs?: number;
      expiresAtMs?: number;
    };
    if (!body.token || !body.nonce || !body.anchor || !body.issuedAtMs || !body.expiresAtMs) {
      return null;
    }
    return {
      refereeUrl: base,
      token: body.token,
      nonce: body.nonce,
      anchor: body.anchor,
      issuedAtMs: body.issuedAtMs,
      expiresAtMs: body.expiresAtMs,
    };
  } catch {
    return null;
  }
}

export async function submitRefereeVerification(
  session: RefereeSessionChallenge,
  inputProof: string,
): Promise<{ ok: boolean; stamp?: string; reason?: string; elapsedMs?: number }> {
  try {
    const res = await fetch(`${session.refereeUrl}/v1/session/verify`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        token: session.token,
        inputProof,
      }),
      signal: AbortSignal.timeout(10000),
    });
    const body = (await res.json()) as {
      ok?: boolean;
      stamp?: string;
      reason?: string;
      elapsedMs?: number;
    };
    if (!res.ok || !body.ok || !body.stamp) {
      return { ok: false, reason: body.reason ?? `HTTP_${res.status}` };
    }
    return { ok: true, stamp: body.stamp, elapsedMs: body.elapsedMs };
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : 'REFEREE_UNREACHABLE' };
  }
}
