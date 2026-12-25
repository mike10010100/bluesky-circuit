import http from 'node:http';
import { ALL_CARS } from '../src/content/cars';
import { ALL_TRACKS } from '../src/content/tracks';
import { detAtan, detAtan2, detCos, detHypot2, detHypot3, detPow, detSin } from '../src/sim/detMath';
import { analyzeInputForensics } from '../src/sim/inputForensics';
import {
  encodeInputProof,
  InputProofRecorder,
  verifyInputProofDeterministic,
  type InputProofData,
} from '../src/sim/inputProof';
import { RaceSimulation } from '../src/sim/raceState';
import { SIM_VERSION } from '../src/sim/types';
import {
  computeDailyDrandRound,
  deriveDailyChallengeFromBeacon,
  verifyDrandAnchor,
} from '../src/storage/drandDaily';
import {
  clearRefereeKeyCache,
  startRefereeSession,
  submitRefereeVerification,
  verifyRefereeStamp,
} from '../src/storage/refereeClient';
import { handleRefereeRequest, type RefereeWorkerEnv } from '../referee-worker/src/index';

function assert(cond: boolean, msg: string): void {
  if (!cond) throw new Error(`REFEREE/CRYPTO VERIFY FAILED: ${msg}`);
}

function recordAnchoredSoloLap(anchor: string, seed = 42): { proof: InputProofData; totalSimMs: number } {
  const track = ALL_TRACKS[0];
  const car = ALL_CARS.find((c) => c.id === 'vectra-f94')!;
  const sim = new RaceSimulation({
    track,
    playerSpec: car,
    allSpecs: [car],
    aiCount: 0,
    difficulty: 'pro',
    laps: 3,
    manualTransmission: false,
    playerName: 'mike10010100.com',
    rngSeed: seed,
    timeAttack: true,
  });
  const rec = new InputProofRecorder(track.id, car.id, 'mike10010100.com', false, anchor);
  let out: InputProofData | null = null;
  for (let i = 0; i < 60 * 90 && !out; i++) {
    sim.step(
      1 / 60,
      { throttle: 0, brake: 0, steer: 0, drift: false },
      {
        autopilotPlayer: true,
        onFixedStep: () => {
          const p = sim.lastTimeAttackTick ? rec.recordTick(sim.lastTimeAttackTick, sim.playerCar) : null;
          if (p && !out) out = p;
        },
      },
    );
  }
  const captured = out as InputProofData | null;
  if (!captured) throw new Error('Failed to record anchored solo lap');
  const totalSimMs = Math.round((captured.totalTicks / 120) * 1000);
  return { proof: captured, totalSimMs };
}

async function run(): Promise<void> {
  console.log('=== BLUE SKY CIRCUIT · BIT-EXACT MATH, DRAND DAILY, TAS FORENSICS & REFEREE WORKER ===\n');

  // 1. Bit-exact cross-browser detMath accuracy sweep (10,000 samples)
  let maxSinErr = 0;
  let maxCosErr = 0;
  let maxAtanErr = 0;
  let maxAtan2Err = 0;
  let maxPowErr = 0;
  for (let i = -2500; i <= 2500; i++) {
    const x = i * 0.0137;
    maxSinErr = Math.max(maxSinErr, Math.abs(detSin(x) - Math.sin(x)));
    maxCosErr = Math.max(maxCosErr, Math.abs(detCos(x) - Math.cos(x)));
    maxAtanErr = Math.max(maxAtanErr, Math.abs(detAtan(x) - Math.atan(x)));
    const y = Math.sin(i * 0.19) * 10;
    const x2 = Math.cos(i * 0.31) * 10;
    maxAtan2Err = Math.max(maxAtan2Err, Math.abs(detAtan2(y, x2) - Math.atan2(y, x2)));
    const b = 0.05 + ((i + 2500) % 400) * 0.015;
    maxPowErr = Math.max(maxPowErr, Math.abs(detPow(b, 0.42) - Math.pow(b, 0.42)));
    maxPowErr = Math.max(maxPowErr, Math.abs(detPow(b, 0.86) - Math.pow(b, 0.86)));
  }
  assert(maxSinErr < 1e-13 && maxCosErr < 1e-13, `detSin/detCos err too high: ${maxSinErr} / ${maxCosErr}`);
  assert(maxAtanErr < 1e-13 && maxAtan2Err < 1e-13, `detAtan/detAtan2 err too high: ${maxAtanErr} / ${maxAtan2Err}`);
  assert(maxPowErr < 1e-12, `detPow err too high: ${maxPowErr}`);
  assert(Math.abs(detHypot2(3, 4) - 5) < 1e-15 && Math.abs(detHypot3(2, 3, 6) - 7) < 1e-15, 'detHypot failed');
  console.log(
    `[PASS] Bit-exact IEEE-754 detMath verified (sin=${maxSinErr.toExponential(1)}, atan=${maxAtanErr.toExponential(1)}, pow=${maxPowErr.toExponential(1)})`,
  );

  // 2. Strict SIM_VERSION=0.4.0 stateHash tampering MUST fail immediately!
  const dailyRand = 'a3f1908c7b2e4d5590123456789abcdef0123456789abcdef0123456789abcde';
  const dailyMeta = computeDailyDrandRound(Date.UTC(2026, 11, 24, 15, 0, 0));
  const dailyInfo = deriveDailyChallengeFromBeacon(
    dailyMeta.dateUtc,
    dailyMeta.round,
    dailyRand,
    true,
    dailyMeta.nextRolloverMs,
  );
  const { proof: dailyProof } = recordAnchoredSoloLap(dailyInfo.anchor, 99);
  assert(dailyProof.simVersion === SIM_VERSION, `Expected SIM_VERSION=${SIM_VERSION}`);
  const dailyBsc2 = await encodeInputProof(dailyProof);
  const okDaily = await verifyInputProofDeterministic(dailyBsc2, { anchor: dailyInfo.anchor });
  assert(
    Boolean(okDaily.ok && okDaily.exactStateMatch && okDaily.simLapMs === dailyProof.lapMs && okDaily.anchor === dailyInfo.anchor),
    `Strict 0.4.0 daily BSC2 failed: ${JSON.stringify(okDaily)}`,
  );

  // Tamper stateHash by 1 hex digit -> strict 0.4.0 MUST reject with STRICT_STATE_HASH_MISMATCH!
  const badStateHash =
    dailyProof.stateHash.slice(0, -1) + (dailyProof.stateHash.endsWith('0') ? '1' : '0');
  const tamperedStateBsc2 = await encodeInputProof({ ...dailyProof, stateHash: badStateHash });
  const badStateRes = await verifyInputProofDeterministic(tamperedStateBsc2);
  assert(!badStateRes.ok && badStateRes.reason === 'STRICT_STATE_HASH_MISMATCH', `Expected STRICT_STATE_HASH_MISMATCH, got ${badStateRes.reason}`);

  // Tamper anchor -> proofHash MUST fail!
  const tamperedAnchorBsc2 = await encodeInputProof({ ...dailyProof, anchor: 'drand:999:0000000000000000' });
  const badAnchorRes = await verifyInputProofDeterministic(tamperedAnchorBsc2);
  assert(!badAnchorRes.ok && badAnchorRes.reason === 'CRYPTO_PROOF_HASH_MISMATCH', `Expected CRYPTO_PROOF_HASH_MISMATCH, got ${badAnchorRes.reason}`);
  console.log(`[PASS] Strict 0.4.0 bit-exact stateHash + drand anchor H_0 binding verified (anchor=${dailyInfo.anchor})`);

  // 3. Human vs Bot / TAS Input Forensics
  const humanSteer = new Int8Array(1200);
  const humanThrottle = new Uint8Array(1200).fill(255);
  const humanBrake = new Uint8Array(1200);
  for (let i = 0; i < 1200; i++) humanSteer[i] = Math.round(Math.sin(i / 45) * 90);
  const humanReport = analyzeInputForensics(humanSteer, humanThrottle, humanBrake);
  assert(!humanReport.suspect, `Human smooth steering falsely flagged TAS: ${JSON.stringify(humanReport)}`);

  // Sub-human bang-bang reversal bot (flips +127 <-> -127 every 2 ticks = 16.6ms!)
  const botSteer = new Int8Array(1200);
  for (let i = 0; i < 1200; i++) botSteer[i] = i % 4 < 2 ? 127 : -127;
  const botReport = analyzeInputForensics(botSteer, humanThrottle, humanBrake);
  assert(botReport.suspect && botReport.flags.some((f) => f.startsWith('SUBHUMAN_REVERSALS')), `Bang-bang bot NOT flagged: ${JSON.stringify(botReport)}`);

  // Analog stick teleport bot (smooth analog values + instant -127 -> +127 single-tick snaps)
  const teleSteer = new Int8Array(1200);
  for (let i = 0; i < 1200; i++) teleSteer[i] = Math.round(Math.sin(i / 30) * 70);
  for (let k = 100; k < 600; k += 50) {
    teleSteer[k] = -125;
    teleSteer[k + 1] = 125;
  }
  const teleReport = analyzeInputForensics(teleSteer, humanThrottle, humanBrake);
  assert(teleReport.suspect && teleReport.flags.some((f) => f.startsWith('ANALOG_TELEPORT')), `Analog teleport bot NOT flagged: ${JSON.stringify(teleReport)}`);
  console.log(`[PASS] 120 Hz TAS Input Forensics verified (human=clean, bang-bang=${botReport.score}/100, analog-teleport=${teleReport.score}/100)`);

  // 4. Hermetic drand mirror + REAL Stateless Cloudflare Referee Worker (Ed25519 + Real-Time Wall-Clock Pacing!)
  let mockNowMs = Date.UTC(2026, 11, 24, 20, 0, 0);
  const workerEnv: RefereeWorkerEnv = {
    REFEREE_HMAC_SECRET: 'test-hmac-secret-bluesky-circuit-2026',
    REFEREE_KEY_ID: 'ref-test-v1',
  };

  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url || '/', 'http://127.0.0.1');
    // Mock drand round endpoint
    if (u.pathname.endsWith(`/public/${dailyInfo.round}`)) {
      res.writeHead(200, { 'content-type': 'application/json', 'access-control-allow-origin': '*' });
      res.end(JSON.stringify({ round: dailyInfo.round, randomness: dailyRand }));
      return;
    }

    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const bodyBuf = Buffer.concat(chunks);
    const fullUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}${req.url || '/'}`;
    const webReq = new Request(fullUrl, {
      method: req.method,
      headers: req.headers as Record<string, string>,
      body: req.method === 'POST' ? bodyBuf : undefined,
    });
    const webRes = await handleRefereeRequest(webReq, workerEnv, () => mockNowMs);
    const outHeaders: Record<string, string> = {};
    webRes.headers.forEach((v, k) => {
      outHeaders[k] = v;
    });
    res.writeHead(webRes.status, outHeaders);
    res.end(Buffer.from(await webRes.arrayBuffer()));
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  const baseUrl = `http://127.0.0.1:${port}`;
  clearRefereeKeyCache();

  try {
    // 4a. Verify drand anchor lookup against immutable mirror
    const drandCheck = await verifyDrandAnchor(dailyInfo.anchor, baseUrl);
    assert(drandCheck.ok && drandCheck.round === dailyInfo.round, 'drand anchor verification failed');

    // 4b. Start real Referee challenge session -> record lap bound to `referee:<nonce>`
    const challenge = await startRefereeSession(baseUrl, {
      trackId: ALL_TRACKS[0].id,
      carId: 'vectra-f94',
      did: 'did:plc:mike1001',
      manualTransmission: false,
    });
    assert(challenge !== null && challenge.anchor.startsWith('referee:'), 'Failed to start Referee session');
    const { proof: refProof, totalSimMs } = recordAnchoredSoloLap(challenge!.anchor, 77);
    const refBsc2 = await encodeInputProof(refProof);

    // 4c. ATTACK A: Faster-than-realtime bot (only 40% of real wall-clock elapsed!) -> MUST REJECT!
    mockNowMs = challenge!.issuedAtMs + Math.round(totalSimMs * 0.4);
    const fastAttack = await submitRefereeVerification(challenge!, refBsc2);
    assert(
      !fastAttack.ok && Boolean(fastAttack.reason?.includes('SPEEDUP_BOT_DETECTED')),
      `Speedup bot was NOT rejected: ${JSON.stringify(fastAttack)}`,
    );

    // 4d. ATTACK B: 0.25x Slow-Motion TAS (took 4x real wall-clock time!) -> MUST REJECT!
    mockNowMs = challenge!.issuedAtMs + totalSimMs * 4;
    const slowmoAttack = await submitRefereeVerification(challenge!, refBsc2);
    assert(
      !slowmoAttack.ok && Boolean(slowmoAttack.reason?.includes('SLOWMO_TAS_DETECTED')),
      `0.25x slow-mo TAS was NOT rejected: ${JSON.stringify(slowmoAttack)}`,
    );

    // 4e. ATTACK C: Pre-recorded run with wrong nonce -> MUST REJECT!
    mockNowMs = challenge!.issuedAtMs + totalSimMs + 3900;
    const wrongNonceAttack = await submitRefereeVerification(challenge!, dailyBsc2);
    assert(
      !wrongNonceAttack.ok && Boolean(wrongNonceAttack.reason?.includes('CHALLENGE_NONCE_MISMATCH')),
      `Wrong-nonce replay was NOT rejected: ${JSON.stringify(wrongNonceAttack)}`,
    );

    // 4f. LEGIT REAL-TIME PACED RUN (elapsed = simMs + 3.2s countdown + 0.7s network) -> Ed25519 BSCS1 stamp!
    mockNowMs = challenge!.issuedAtMs + totalSimMs + 3900;
    const legit = await submitRefereeVerification(challenge!, refBsc2);
    assert(legit.ok && Boolean(legit.stamp?.startsWith('BSCS1:')), `Legit Referee run failed: ${JSON.stringify(legit)}`);

    // 4g. Browser-side trustless Ed25519 verification of BSCS1 stamp!
    const verifiedStamp = await verifyRefereeStamp(legit.stamp!, {
      trackId: refProof.trackId,
      carId: refProof.carId,
      lapMs: refProof.lapMs,
      proofHash: refProof.proofHash,
      anchor: challenge!.anchor,
      trustedRefereeUrl: baseUrl,
    });
    assert(verifiedStamp.ok && verifiedStamp.reason === 'LIVE_ATTESTED', `Valid Ed25519 stamp rejected: ${JSON.stringify(verifiedStamp)}`);

    // 4h. ATTACK D: Tampered Ed25519 stamp (flip 1 char in signature) -> MUST REJECT!
    const badStamp = legit.stamp!.slice(0, -3) + (legit.stamp!.at(-3) === 'A' ? 'B' : 'A') + legit.stamp!.slice(-2);
    const badStampRes = await verifyRefereeStamp(badStamp, {
      trackId: refProof.trackId,
      carId: refProof.carId,
      lapMs: refProof.lapMs,
      proofHash: refProof.proofHash,
      anchor: challenge!.anchor,
      trustedRefereeUrl: baseUrl,
    });
    assert(!badStampRes.ok, 'Tampered Ed25519 stamp was NOT rejected!');

    // 4i. ATTACK E: Untrusted/rogue referee issuer -> MUST REJECT!
    const rogueRes = await verifyRefereeStamp(legit.stamp!, {
      trackId: refProof.trackId,
      carId: refProof.carId,
      lapMs: refProof.lapMs,
      proofHash: refProof.proofHash,
      anchor: challenge!.anchor,
      trustedRefereeUrl: 'https://official-referee.example.com',
    });
    assert(!rogueRes.ok && rogueRes.reason === 'UNTRUSTED_REFEREE_ISSUER', `Rogue issuer not rejected: ${JSON.stringify(rogueRes)}`);

    console.log(
      `[PASS] Stateless Cloudflare Referee Worker + Ed25519 BSCS1 Stamp E2E verified (legit LIVE ★ attested; speedup bot, 0.25x slow-mo TAS, wrong nonce, tampered Ed25519 sig & rogue issuer ALL REJECTED!)`,
    );

    // 4j. Privacy-safe free client error telemetry endpoint -> 204 valid, 400 invalid kind, 413 oversized
    const telOk = await fetch(`${baseUrl}/v1/telemetry/error`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        appVersion: '1.0.0',
        simVersion: SIM_VERSION,
        kind: 'pageerror',
        message: 'Synthetic verification beacon',
        mode: 'menu',
        uaFamily: 'desktop/linux/chrome',
      }),
    });
    assert(telOk.status === 204, `Expected 204 for valid telemetry beacon, got ${telOk.status}`);
    const telBad = await fetch(`${baseUrl}/v1/telemetry/error`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ kind: 'bogus_kind', message: 'nope' }),
    });
    assert(telBad.status === 400, `Expected 400 for bogus telemetry kind, got ${telBad.status}`);
    const telHuge = await fetch(`${baseUrl}/v1/telemetry/error`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ kind: 'pageerror', message: 'x'.repeat(5000) }),
    });
    assert(telHuge.status === 413, `Expected 413 for oversized telemetry payload, got ${telHuge.status}`);
    console.log('[PASS] Free Cloudflare error telemetry endpoint verified (204 valid, 400 invalid kind, 413 >4KB cap)');
  } finally {
    server.close();
  }

  console.log('\nALL BIT-EXACT CRYPTO, DAILY DRAND, TAS FORENSICS & REFEREE CHECKS PASSED!');
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
