/**
 * Shared zero-dependency binary, compression, Base64URL, CRC32, bounded JSON stream,
 * and URL sanitization utilities used across browser modules and the Cloudflare Referee Worker.
 */

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

/** Standard IEEE 802.3 CRC32 checksum. */
export function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    crc = CRC32_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/** Encode bytes into URL-safe unpadded Base64URL. */
export function toBase64Url(bytes: Uint8Array): string {
  let bin = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

/** Decode unpadded/padded Base64URL strictly rejecting invalid characters. */
export function fromBase64Url(str: string, label = 'Payload'): Uint8Array {
  const cleaned = str.replace(/\s+/g, '');
  if (!cleaned || !/^[A-Za-z0-9_-]+$/.test(cleaned)) {
    throw new Error(`${label} contains invalid Base64URL characters`);
  }
  const padLen = (4 - (cleaned.length % 4)) % 4;
  const b64 = cleaned.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat(padLen);
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    out[i] = bin.charCodeAt(i);
  }
  return out;
}

/** Read a ReadableStream<Uint8Array> with an optional strict byte cap to prevent OOM/zip-bombs. */
export async function readStreamBounded(
  stream: ReadableStream<Uint8Array>,
  maxBytes?: number,
  capError = 'Stream exceeded maximum allowed size',
): Promise<Uint8Array> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      // oxlint-disable-next-line no-await-in-loop
      const { value, done } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (maxBytes !== undefined && total > maxBytes) {
          throw new Error(capError);
        }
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
  return merged;
}

/** Compress bytes with raw deflate (`CompressionStream('deflate-raw')`), falling back cleanly if unavailable. */
export async function deflateRaw(
  input: Uint8Array,
  onlyIfSmaller = false,
): Promise<{ bytes: Uint8Array; compressed: boolean }> {
  if (typeof CompressionStream === 'undefined') {
    return { bytes: input, compressed: false };
  }
  try {
    const cs = new CompressionStream('deflate-raw');
    const writer = cs.writable.getWriter();
    const copy = new Uint8Array(input.byteLength);
    copy.set(input);
    const writePromise = writer.write(copy).then(() => writer.close());
    const out = await readStreamBounded(cs.readable);
    await writePromise;
    if (onlyIfSmaller && out.byteLength >= input.byteLength) {
      return { bytes: input, compressed: false };
    }
    return { bytes: out, compressed: true };
  } catch {
    return { bytes: input, compressed: false };
  }
}

/** Inflate raw deflate bytes with a mandatory decompressed byte ceiling (zip-bomb protection). */
export async function inflateRawBounded(
  input: Uint8Array,
  maxBytes: number,
  capError = 'Decompressed payload exceeds safety cap',
): Promise<Uint8Array> {
  if (typeof DecompressionStream === 'undefined') {
    throw new Error('Environment lacks DecompressionStream support');
  }
  const ds = new DecompressionStream('deflate-raw');
  const writer = ds.writable.getWriter();
  const copy = new Uint8Array(input.byteLength);
  copy.set(input);
  const writePromise = writer
    .write(copy)
    .then(() => writer.close())
    .catch(() => {});
  try {
    const out = await readStreamBounded(ds.readable, maxBytes, capError);
    await writePromise;
    return out;
  } catch (err) {
    await writer.abort().catch(() => {});
    throw err;
  }
}

/** Stream a Fetch Request/Response JSON body with a hard byte ceiling. */
export async function readJsonBounded<T>(
  message: { body: ReadableStream<Uint8Array> | null; json(): Promise<unknown> },
  maxBytes: number,
  capError = `JSON payload exceeded ${maxBytes} byte safety cap`,
): Promise<T> {
  if (!message.body) {
    return (await message.json()) as T;
  }
  const merged = await readStreamBounded(message.body, maxBytes, capError);
  return JSON.parse(new TextDecoder().decode(merged)) as T;
}

/**
 * Unpack 4 columnar delta-encoded BSC2 input proof planes (`steerQ`, `throttleQ`, `brakeQ`, `flags`).
 * Shared between browser verifier and Cloudflare Referee Worker so decoding can never drift.
 */
export function unpackInputPlanes(
  raw: Uint8Array,
  n: number,
): {
  steerQ: Int8Array;
  throttleQ: Uint8Array;
  brakeQ: Uint8Array;
  flags: Uint8Array;
} {
  if (raw.byteLength !== n * 4) {
    throw new Error(`Input proof payload byte mismatch: expected ${n * 4}, got ${raw.byteLength}`);
  }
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

  return { steerQ, throttleQ, brakeQ, flags };
}

/**
 * Strictly allow only `https://` URLs for external images/links (blocks `javascript:`, `data:`, `vbscript:`).
 */
export function sanitizeHttpsUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 2048) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:') return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

/**
 * Validate and round an untrusted sector-time array (max 10 sectors, each 0..600_000 ms).
 */
export function sanitizeSectorMs(raw: unknown): number[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .slice(0, 10)
    .filter(
      (v): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 600_000,
    )
    .map((v) => Math.round(v));
}

/**
 * Strip trailing forward slashes in linear O(n) time without polynomial regex backtracking.
 */
export function stripTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 47) end--;
  return end === value.length ? value : value.slice(0, end);
}

/**
 * Strictly allow only Bluesky CDN HTTPS avatar URLs (`https://cdn.bsky.app/...`),
 * blocking tracking pixels or arbitrary host URLs from untrusted P2P/PDS peers.
 */
export function sanitizeBskyAvatarUrl(raw: unknown): string | null {
  const safe = sanitizeHttpsUrl(raw);
  if (!safe) return null;
  try {
    const parsed = new URL(safe);
    return parsed.hostname === 'cdn.bsky.app' ? parsed.toString() : null;
  } catch {
    return null;
  }
}
