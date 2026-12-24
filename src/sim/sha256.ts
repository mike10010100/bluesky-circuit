/**
 * Synchronous, zero-dependency FIPS 180-4 SHA-256 implementation +
 * rolling cryptographic execution chain hasher (`ExecutionChainHasher`).
 *
 * Why synchronous pure TS instead of `crypto.subtle.digest`:
 * 1. Runs directly inside the 120 Hz fixed-step loop (~2 µs per 20 Hz block) with zero Promise/GC jitter.
 * 2. Works identically across HTTPS GitHub Pages, plain-HTTP LAN dev (where `crypto.subtle` is absent),
 *    dedicated Web Workers, and Node.js verification scripts.
 */

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

const SHA256_INIT = new Uint32Array([
  0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
  0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
]);

// Reusable working schedule buffer (safe because SHA-256 runs synchronously)
const W = new Uint32Array(64);
const TEXT_ENC = new TextEncoder();

export function sha256Bytes(input: Uint8Array): Uint8Array {
  const len = input.byteLength;
  // Message + 0x80 byte + 8-byte big-endian bit length, padded to multiple of 64 bytes
  const totalLen = ((len + 9 + 63) >> 6) << 6;
  const buf = new Uint8Array(totalLen);
  buf.set(input, 0);
  buf[len] = 0x80;

  const dv = new DataView(buf.buffer);
  const bitLenHi = Math.floor(len / 0x20000000);
  const bitLenLo = (len << 3) >>> 0;
  dv.setUint32(totalLen - 8, bitLenHi, false);
  dv.setUint32(totalLen - 4, bitLenLo, false);

  let h0 = SHA256_INIT[0];
  let h1 = SHA256_INIT[1];
  let h2 = SHA256_INIT[2];
  let h3 = SHA256_INIT[3];
  let h4 = SHA256_INIT[4];
  let h5 = SHA256_INIT[5];
  let h6 = SHA256_INIT[6];
  let h7 = SHA256_INIT[7];

  for (let off = 0; off < totalLen; off += 64) {
    for (let i = 0; i < 16; i++) {
      W[i] = dv.getUint32(off + i * 4, false);
    }
    for (let i = 16; i < 64; i++) {
      const w15 = W[i - 15];
      const s0 = ((w15 >>> 7) | (w15 << 25)) ^ ((w15 >>> 18) | (w15 << 14)) ^ (w15 >>> 3);
      const w2 = W[i - 2];
      const s1 = ((w2 >>> 17) | (w2 << 15)) ^ ((w2 >>> 19) | (w2 << 13)) ^ (w2 >>> 10);
      W[i] = (W[i - 16] + s0 + W[i - 7] + s1) >>> 0;
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;

    for (let i = 0; i < 64; i++) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[i] + W[i]) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  const out = new Uint8Array(32);
  const outDv = new DataView(out.buffer);
  outDv.setUint32(0, h0, false);
  outDv.setUint32(4, h1, false);
  outDv.setUint32(8, h2, false);
  outDv.setUint32(12, h3, false);
  outDv.setUint32(16, h4, false);
  outDv.setUint32(20, h5, false);
  outDv.setUint32(24, h6, false);
  outDv.setUint32(28, h7, false);
  return out;
}

export function bytesToHex(bytes: Uint8Array): string {
  let hex = '';
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i].toString(16).padStart(2, '0');
  }
  return hex;
}

export function sha256Hex(input: Uint8Array | string): string {
  const bytes = typeof input === 'string' ? TEXT_ENC.encode(input) : input;
  return bytesToHex(sha256Bytes(bytes));
}

/**
 * Rolling cryptographic hash chain that binds every quantized 120 Hz input tick
 * AND periodic canonical physics state checkpoints into tamper-evident SHA-256 commitments:
 *
 * - `inputChain`: Pure integer hash chain over `(simVersion, trackId, carId, manualTransmission,
 *    every 4-byte quantized tick input)`. 100% bit-exact across ALL browsers, CPUs, and OSes.
 * - `stateChain`: Execution trace hash chain folding `(inputChain, 20 Hz quantized car state)`.
 *    Bit-exact on matching IEEE-754 engines; proves every single 50 ms frame executed the real physics.
 */
export class ExecutionChainHasher {
  private inputChain: Uint8Array;
  private stateChain: Uint8Array;
  private blockIdx = 0;
  private blockFill = 0;
  private readonly pendingInputs = new Uint8Array(24); // 6 ticks x 4 bytes = 20 Hz block

  constructor(
    simVersion: string,
    trackId: string,
    carId: string,
    manualTransmission: boolean,
    anchor = '',
  ) {
    const cleanAnchor = anchor.trim();
    const seed = cleanAnchor
      ? `${simVersion}|${trackId}|${carId}|${manualTransmission ? 1 : 0}|A=${cleanAnchor}`
      : `${simVersion}|${trackId}|${carId}|${manualTransmission ? 1 : 0}`;
    this.inputChain = sha256Bytes(TEXT_ENC.encode(`BSC2-IN|${seed}`));
    this.stateChain = sha256Bytes(TEXT_ENC.encode(`BSC2-ST|${seed}`));
  }

  /**
   * Append one 120 Hz quantized input tick (`steerQ`, `throttleQ`, `brakeQ`, `flags`).
   * Automatically folds a cryptographic block every 6 ticks (20 Hz).
   */
  pushTick(
    steerQ: number,
    throttleQ: number,
    brakeQ: number,
    flags: number,
    stateS: number,
    stateD: number,
    stateVLong: number,
    statePsi: number,
    lap: number,
    checkpointMask: number,
  ): void {
    const off = this.blockFill * 4;
    this.pendingInputs[off] = steerQ & 0xff;
    this.pendingInputs[off + 1] = throttleQ & 0xff;
    this.pendingInputs[off + 2] = brakeQ & 0xff;
    this.pendingInputs[off + 3] = flags & 0xff;
    this.blockFill++;

    if (this.blockFill === 6) {
      this.foldBlock(6, stateS, stateD, stateVLong, statePsi, lap, checkpointMask);
      this.blockFill = 0;
    }
  }

  private foldBlock(
    tickCount: number,
    stateS: number,
    stateD: number,
    stateVLong: number,
    statePsi: number,
    lap: number,
    checkpointMask: number,
  ): void {
    const inLen = tickCount * 4;
    // 1. Fold pure-integer input block into `inputChain`: [32B prev | 4B blockIdx | inLen bytes]
    const inBuf = new Uint8Array(36 + inLen);
    inBuf.set(this.inputChain, 0);
    new DataView(inBuf.buffer).setUint32(32, this.blockIdx, false);
    inBuf.set(this.pendingInputs.subarray(0, inLen), 36);
    this.inputChain = sha256Bytes(inBuf);

    // 2. Fold quantized physics state into `stateChain`: [32B prev | 32B inputChain | 16B state]
    // Quantize to 0.1m / 0.1 m/s / 0.05 rad for compact canonical execution state trace
    const stBuf = new Uint8Array(80);
    stBuf.set(this.stateChain, 0);
    stBuf.set(this.inputChain, 32);
    const sdv = new DataView(stBuf.buffer);
    sdv.setInt32(64, Math.round(stateS * 10), false);
    sdv.setInt16(68, Math.round(stateD * 10), false);
    sdv.setInt16(70, Math.round(stateVLong * 10), false);
    sdv.setInt16(72, Math.round(statePsi * 20), false);
    sdv.setUint16(74, lap & 0xffff, false);
    sdv.setUint8(76, checkpointMask & 0xff);
    sdv.setUint8(77, tickCount & 0xff);
    sdv.setUint16(78, this.blockIdx & 0xffff, false);
    this.stateChain = sha256Bytes(stBuf);

    this.blockIdx++;
  }

  /**
   * Non-destructively snapshot the cryptographic proof commitments for a completed lap at the current tick
   * (allows continuing an ongoing multi-lap Time Attack session cleanly after recording Lap 1, Lap 2, etc.!).
   */
  snapshotLapCommitments(params: {
    targetLap: number;
    totalTicks: number;
    lapMs: number;
    sectorMs: number[];
    stateS: number;
    stateD: number;
    stateVLong: number;
    statePsi: number;
    lap: number;
    checkpointMask: number;
  }): { proofHash: string; stateHash: string } {
    let curIn = this.inputChain;
    let curSt = this.stateChain;

    // Fold any partial tail ticks (< 6 ticks) into local copies without mutating live chain state
    if (this.blockFill > 0) {
      const inLen = this.blockFill * 4;
      const inBuf = new Uint8Array(36 + inLen);
      inBuf.set(curIn, 0);
      new DataView(inBuf.buffer).setUint32(32, this.blockIdx, false);
      inBuf.set(this.pendingInputs.subarray(0, inLen), 36);
      curIn = sha256Bytes(inBuf);

      const stBuf = new Uint8Array(80);
      stBuf.set(curSt, 0);
      stBuf.set(curIn, 32);
      const sdv = new DataView(stBuf.buffer);
      sdv.setInt32(64, Math.round(params.stateS * 10), false);
      sdv.setInt16(68, Math.round(params.stateD * 10), false);
      sdv.setInt16(70, Math.round(params.stateVLong * 10), false);
      sdv.setInt16(72, Math.round(params.statePsi * 20), false);
      sdv.setUint16(74, params.lap & 0xffff, false);
      sdv.setUint8(76, params.checkpointMask & 0xff);
      sdv.setUint8(77, this.blockFill & 0xff);
      sdv.setUint16(78, this.blockIdx & 0xffff, false);
      curSt = sha256Bytes(stBuf);
    }

    const tailStr = `|L=${params.targetLap}|N=${params.totalTicks}|MS=${Math.round(params.lapMs)}|SEC=${params.sectorMs.map((s) => Math.round(s)).join(',')}`;
    const tailBytes = TEXT_ENC.encode(tailStr);

    // `proofHash`: 100% cross-browser bit-exact commitment over all quantized inputs + exact lap/sector timings
    const phBuf = new Uint8Array(32 + tailBytes.byteLength);
    phBuf.set(curIn, 0);
    phBuf.set(tailBytes, 32);
    const proofHash = `sha256-${bytesToHex(sha256Bytes(phBuf))}`;

    // `stateHash`: full execution trace commitment including every 20 Hz canonical physics state checkpoint
    const shBuf = new Uint8Array(64 + tailBytes.byteLength);
    shBuf.set(curSt, 0);
    shBuf.set(curIn, 32);
    shBuf.set(tailBytes, 64);
    const stateHash = `sha256-${bytesToHex(sha256Bytes(shBuf))}`;

    return { proofHash, stateHash };
  }

  /** Short 8-hex-char rolling preview of the live cryptographic input chain for HUD feedback. */
  getLivePreviewHex(): string {
    return bytesToHex(this.inputChain.subarray(0, 4));
  }
}
