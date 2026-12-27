import crypto from 'node:crypto';
import http from 'node:http';
import type stream from 'node:stream';
import { ALL_CARS, PROGRESS_CARS } from '../src/content/cars';
import { ALL_TRACKS } from '../src/content/tracks';
import { verifyAtprotoLapRecord } from '../src/sim/ghostVerifier';
import {
  encodeInputProof,
  InputProofRecorder,
  verifyInputProofDeterministic,
  type InputProofData,
} from '../src/sim/inputProof';
import { RaceSimulation } from '../src/sim/raceState';
import { sha256Hex } from '../src/sim/sha256';
import { TrackSpline } from '../src/sim/spline';
import { SIM_VERSION, type CarSpec, type GhostReplayData, type TrackDefinition } from '../src/sim/types';
import {
  AtprotoAuthManager,
  buildBlueskyChallengePost,
  normalizeHandle,
  parseAtUri,
  validateAtprotoLapValue,
} from '../src/storage/atprotoAuth';
import { AtprotoLeaderboardProvider } from '../src/storage/atprotoLeaderboard';
import {
  buildAtUriGhostShareUrl,
  computeLapVerificationHash,
  encodeGhostCode,
  extractGhostTargetFromHash,
  GhostRecorder,
  synthesizeParGhost,
} from '../src/storage/ghostCodec';
import { ATPROTO_LAP_NSID } from '../src/storage/leaderboard';

function recordSimulatedSoloLap(
  track: TrackDefinition,
  car: CarSpec,
  handle: string,
  difficulty: 'novice' | 'pro' | 'ace' = 'pro',
  rngSeed = 101,
  targetLapCount = 1,
): { ghost: GhostReplayData; proof: InputProofData } {
  const sim = new RaceSimulation({
    track,
    playerSpec: car,
    allSpecs: [car],
    aiCount: 0,
    difficulty,
    laps: Math.max(3, targetLapCount + 1),
    manualTransmission: false,
    playerName: handle,
    rngSeed,
    timeAttack: true,
  });
  const rec = new GhostRecorder(track.id, car.id, handle);
  const proofRec = new InputProofRecorder(track.id, car.id, handle, false);
  let completedGhost: GhostReplayData | null = null;
  let completedProof: InputProofData | null = null;
  let completedCount = 0;
  for (let i = 0; i < 60 * 180 && !completedGhost; i++) {
    sim.step(
      1 / 60,
      { throttle: 0, brake: 0, steer: 0, drift: false },
      {
        autopilotPlayer: true,
        onFixedStep: (dt) => {
          const p = sim.lastTimeAttackTick
            ? proofRec.recordTick(sim.lastTimeAttackTick, sim.playerCar)
            : null;
          const c = rec.recordStep(sim.playerCar, dt);
          if (c) {
            completedCount++;
            if (completedCount >= targetLapCount && !completedGhost) {
              completedGhost = c;
              completedProof = p;
            }
          }
        },
      },
    );
  }
  if (!completedGhost || !completedProof) throw new Error(`Simulated solo lap failed on ${track.id}`);
  return { ghost: completedGhost, proof: completedProof };
}

function assert(cond: boolean, msg: string): void {
  if (!cond) throw new Error(`ATPROTO VERIFY FAILED: ${msg}`);
}

/**
 * Minimal RFC 6455 WebSocket text frame encoder so we can run a real hermetic Jetstream server
 * using zero external dependencies.
 */
function encodeWsTextFrame(text: string): Buffer {
  const payload = Buffer.from(text, 'utf8');
  if (payload.length < 126) {
    return Buffer.concat([Buffer.from([0x81, payload.length]), payload]);
  }
  if (payload.length < 65536) {
    const hdr = Buffer.alloc(4);
    hdr[0] = 0x81;
    hdr[1] = 126;
    hdr.writeUInt16BE(payload.length, 2);
    return Buffer.concat([hdr, payload]);
  }
  const hdr = Buffer.alloc(10);
  hdr[0] = 0x81;
  hdr[1] = 127;
  hdr.writeBigUInt64BE(BigInt(payload.length), 2);
  return Buffer.concat([hdr, payload]);
}

async function run(): Promise<void> {
  console.log('=== BLUE SKY CIRCUIT · 100% CLIENT-SIDE ATPROTO & 10K-OVERLOAD VERIFICATION ===\n');

  // 1. Pure ATProto helpers
  assert(normalizeHandle('@Alice') === 'alice.bsky.social', 'Single-label handle normalization failed');
  assert(normalizeHandle('@mike10010100.com') === 'mike10010100.com', 'Custom domain handle normalization failed');
  const parsed = parseAtUri(`at://did:plc:abc123/${ATPROTO_LAP_NSID}/3ltest99`);
  assert(parsed.did === 'did:plc:abc123' && parsed.rkey === '3ltest99', 'parseAtUri mismatch');

  const sampleAtUri = `at://did:plc:racer000/${ATPROTO_LAP_NSID}/3lfast000`;
  const shareAtUrl = buildAtUriGhostShareUrl(sampleAtUri, 'https://circuit.example/');
  const extractedAt = extractGhostTargetFromHash(new URL(shareAtUrl).hash);
  assert(extractedAt?.kind === 'aturi' && extractedAt.value === sampleAtUri, 'extractGhostTargetFromHash(at://) failed');

  const facetPost = buildBlueskyChallengePost({
    trackName: 'AURORA FJORD 🏁',
    carName: 'SARTHE LMP-94',
    lapTimeStr: '00:24.12',
    shareUrl: shareAtUrl,
  });
  const encodedPostBytes = new TextEncoder().encode(facetPost.text);
  const f0 = facetPost.facets[0];
  const slicedLink = new TextDecoder().decode(encodedPostBytes.subarray(f0.index.byteStart, f0.index.byteEnd));
  assert(slicedLink === shareAtUrl, `UTF-8 facet slice mismatch: expected ${shareAtUrl}, got ${slicedLink}`);

  const h1 = computeLapVerificationHash('riviera-sunway', 'vectra-f94', 25120, SIM_VERSION, 'BSC1:abc');
  const h2 = computeLapVerificationHash('riviera-sunway', 'vectra-f94', 25121, SIM_VERSION, 'BSC1:abc');
  assert(h1.startsWith('v1-') && h1 !== h2, 'Lap verification hash did not detect 1ms mutation');
  console.log('[PASS] ATProto handle normalization, AT-URI hash routing, UTF-8 link facets & verification digest');

  // 2. Verify FIPS 180-4 SHA-256 implementation bit-for-bit against Node crypto + build REAL BSC1 + BSC2 proofs!
  for (const vec of ['', 'abc', 'abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq', 'x'.repeat(1025)]) {
    const expectedHex = crypto.createHash('sha256').update(vec).digest('hex');
    assert(sha256Hex(vec) === expectedHex, `SHA-256 mismatch on vector len=${vec.length}`);
  }
  const randBytes = crypto.randomBytes(777);
  assert(
    sha256Hex(new Uint8Array(randBytes)) === crypto.createHash('sha256').update(randBytes).digest('hex'),
    'SHA-256 binary mismatch',
  );

  const track = ALL_TRACKS[0];
  const spline = new TrackSpline(track);
  const vectra = ALL_CARS.find((c) => c.id === 'vectra-f94')!;
  const sarthe = ALL_CARS.find((c) => c.id === 'sarthe-proto-v12')!;
  const corsa = ALL_CARS.find((c) => c.id === 'corsa-stratos')!;

  const wrRun = recordSimulatedSoloLap(track, vectra, 'champ.bsky.social', 'ace', 77, 2);
  const wrGhost = wrRun.ghost;
  const wrProof = wrRun.proof;
  const wrCode = await encodeGhostCode(wrGhost);
  const wrBsc2 = await encodeInputProof(wrProof);

  const fastRun = recordSimulatedSoloLap(track, sarthe, 'racer000.bsky.social', 'pro', 101, 1);
  const fastGhost = fastRun.ghost;
  const fastProof = fastRun.proof;
  const fastCode = await encodeGhostCode(fastGhost);
  const fastBsc2 = await encodeInputProof(fastProof);

  const midRun = recordSimulatedSoloLap(track, corsa, 'racer001.bsky.social', 'novice', 202, 1);
  const midGhost = midRun.ghost;
  const midCode = await encodeGhostCode(midGhost);
  assert(
    wrGhost.lapMs < fastGhost.lapMs && fastGhost.lapMs < midGhost.lapMs,
    `Expected wr(${wrGhost.lapMs}) < fast(${fastGhost.lapMs}) < mid(${midGhost.lapMs})`,
  );

  // Verify BSC2 deterministic 120 Hz re-simulation + cryptographic SHA-256 execution chain (both Lap 1 standing & Lap 2 flying!)
  const detLap1 = await verifyInputProofDeterministic(fastBsc2, {
    trackId: track.id,
    carId: sarthe.id,
    lapMs: fastGhost.lapMs,
    sectorMs: fastGhost.sectorMs,
    simVersion: SIM_VERSION,
    ghostCode: fastCode,
    proofHash: fastProof.proofHash,
  });
  assert(
    Boolean(detLap1.ok && detLap1.exactStateMatch && detLap1.simLapMs === fastGhost.lapMs),
    `Lap 1 BSC2 deterministic verification failed: ${JSON.stringify(detLap1)}`,
  );
  const detLap2 = await verifyInputProofDeterministic(wrBsc2, {
    trackId: track.id,
    carId: vectra.id,
    lapMs: wrGhost.lapMs,
    sectorMs: wrGhost.sectorMs,
    simVersion: SIM_VERSION,
    ghostCode: wrCode,
    proofHash: wrProof.proofHash,
  });
  assert(
    Boolean(detLap2.ok && detLap2.exactStateMatch && detLap2.simLapMs === wrGhost.lapMs),
    `Lap 2 flying BSC2 deterministic verification failed: ${JSON.stringify(detLap2)}`,
  );

  // Adversarial BSC2 attacks — EVERY ONE MUST BE REJECTED!
  // Attack 1: Random unproven garbage in PDS inputProof/proofHash
  assert(!(await verifyInputProofDeterministic('BSC2:not_real_random_garbage')).ok, 'Random BSC2 garbage accepted!');
  assert(
    validateAtprotoLapValue({
      trackId: track.id,
      carId: vectra.id,
      lapMs: wrGhost.lapMs,
      sectorMs: wrGhost.sectorMs,
      simVersion: SIM_VERSION,
      ghostCode: wrCode,
      proofHash: wrProof.proofHash, // dangling proofHash without inputProof!
      createdAt: new Date().toISOString(),
    }) === null,
    'Dangling proofHash without inputProof was NOT rejected by schema validator!',
  );
  // Attack 2: 1-character bit flip in BSC2 payload -> CRC32 reject
  const flippedBsc2 =
    wrBsc2.slice(0, -4) + (wrBsc2.at(-4) === 'A' ? 'B' : 'A') + wrBsc2.slice(-3);
  assert(!(await verifyInputProofDeterministic(flippedBsc2)).ok, 'CRC-tampered BSC2 was NOT rejected!');
  // Attack 3: Forged faster lapMs (-100ms) inside BSC2 header
  const forgedFasterBsc2 = await encodeInputProof({ ...wrProof, lapMs: wrProof.lapMs - 100 });
  assert(!(await verifyInputProofDeterministic(forgedFasterBsc2)).ok, 'Forged faster lapMs BSC2 was NOT rejected!');
  // Attack 4: Forged Class A inputs claimed as Class D `kaze-kei`
  const forgedKeiBsc2 = await encodeInputProof({ ...wrProof, carId: 'kaze-kei' });
  assert(!(await verifyInputProofDeterministic(forgedKeiBsc2)).ok, 'Class A -> Class D carId BSC2 spoof was NOT rejected!');
  // Attack 5: Legitimate BSC2 paired with a visually spoofed BSC1 ghostCode
  const spoofedVisualCode = await encodeGhostCode({
    ...wrGhost,
    samples: wrGhost.samples.map((s, idx) => (idx === 50 ? { ...s, d: s.d + 4.0 } : s)),
  });
  assert(
    !(
      await verifyInputProofDeterministic(wrBsc2, {
        trackId: track.id,
        carId: vectra.id,
        lapMs: wrGhost.lapMs,
        simVersion: SIM_VERSION,
        ghostCode: spoofedVisualCode,
        proofHash: wrProof.proofHash,
      })
    ).ok,
    'Spoofed BSC1 ghostCode paired with real BSC2 was NOT rejected!',
  );
  console.log(
    `[PASS] Cryptographic SHA-256 chain & BSC2 120 Hz Deterministic Re-Simulation OK (Lap1=${fastBsc2.length}c/${detLap1.durationMs}ms, Lap2=${wrBsc2.length}c/${detLap2.durationMs}ms, exact 0ms & bit-exact stateHash; 6 forged attacks rejected!)`,
  );

  const parGhost = synthesizeParGhost(spline, 'gold', vectra.id);
  const parCode = await encodeGhostCode(parGhost);

  // Verify ALL 6 adversarial cheat attacks are strictly rejected by verifyAtprotoLapRecord!
  const vReal = await verifyAtprotoLapRecord({
    trackId: track.id,
    carId: vectra.id,
    lapMs: wrGhost.lapMs,
    sectorMs: wrGhost.sectorMs,
    simVersion: SIM_VERSION,
    ghostCode: wrCode,
  });
  assert(vReal.ok && Boolean(vReal.fingerprint), `Real physics lap failed verifier: ${vReal.reason}`);
  assert(
    !(await verifyAtprotoLapRecord({ trackId: track.id, carId: vectra.id, lapMs: 5000, sectorMs: [], simVersion: '0.3.0', ghostCode: undefined })).ok,
    'Ghostless 5000ms attack was NOT rejected!',
  );
  assert(
    !(await verifyAtprotoLapRecord({ trackId: track.id, carId: vectra.id, lapMs: wrGhost.lapMs - 500, sectorMs: wrGhost.sectorMs, simVersion: '0.3.0', ghostCode: wrCode })).ok,
    'PDS <-> BSC1 lapMs header mismatch was NOT rejected!',
  );
  const spoofedKeiCode = await encodeGhostCode({ ...wrGhost, carId: 'kaze-kei' });
  assert(
    !(await verifyAtprotoLapRecord({ trackId: track.id, carId: 'kaze-kei', lapMs: wrGhost.lapMs, sectorMs: wrGhost.sectorMs, simVersion: '0.3.0', ghostCode: spoofedKeiCode })).ok,
    'Class A -> Class D carId spoof was NOT rejected!',
  );
  const flyingCode = await encodeGhostCode({
    ...wrGhost,
    samples: wrGhost.samples.map((s, idx) => (idx === 40 ? { ...s, yOffset: 5.5 } : s)),
  });
  assert(
    !(await verifyAtprotoLapRecord({ trackId: track.id, carId: vectra.id, lapMs: wrGhost.lapMs, sectorMs: wrGhost.sectorMs, simVersion: '0.3.0', ghostCode: flyingCode })).ok,
    'Flying yOffset=5.5m ghost was NOT rejected!',
  );
  assert(
    !(await verifyAtprotoLapRecord({ trackId: track.id, carId: vectra.id, lapMs: parGhost.lapMs, sectorMs: parGhost.sectorMs, simVersion: '0.3.0', ghostCode: parCode })).ok,
    'Stolen synthesizeParGhost submission was NOT rejected!',
  );
  console.log('[PASS] 10-Gate Client-Side Kinematic Anti-Cheat Verifier OK (real lap verified; 5 forged cheat attacks rejected!)');

  const TOTAL_REPOS = 120;
  const allDids = Array.from({ length: TOTAL_REPOS }, (_, i) => `did:plc:racer${String(i).padStart(3, '0')}`);

  let inFlight = 0;
  let peakInFlight = 0;
  let totalListRecordsCalls = 0;
  let trigger429 = false;
  const wsSockets = new Set<stream.Duplex>();

  // 3. Spin up real HTTP Relay + Sovereign PDS + WebSocket Jetstream server (zero external dependencies)
  const server = http.createServer(async (req, res) => {
    res.setHeader('access-control-allow-origin', '*');
    const u = new URL(req.url || '/', 'http://127.0.0.1');

    // Relay discovery endpoint: com.atproto.sync.listReposByCollection (paginated by 60)
    if (u.pathname === '/xrpc/com.atproto.sync.listReposByCollection') {
      const startIdx = Number(u.searchParams.get('cursor') || '0');
      const pageSize = Math.min(60, Number(u.searchParams.get('limit') || '60'));
      const slice = allDids.slice(startIdx, startIdx + pageSize);
      const nextCursor = startIdx + pageSize < allDids.length ? String(startIdx + pageSize) : undefined;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          repos: slice.map((did) => ({ did })),
          cursor: nextCursor,
        }),
      );
      return;
    }

    // PDS listRecords endpoint (with slight 15ms latency to realistically stress concurrency worker pool!)
    if (u.pathname === '/xrpc/com.atproto.repo.listRecords') {
      totalListRecordsCalls++;
      inFlight++;
      peakInFlight = Math.max(peakInFlight, inFlight);
      await new Promise((r) => setTimeout(r, 15));
      inFlight--;

      if (trigger429) {
        res.writeHead(429, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'RateLimitExceeded' }));
        return;
      }

      const repo = u.searchParams.get('repo') || '';
      const idx = Number(repo.replace('did:plc:racer', ''));
      const useFast = idx === 0;
      const g = useFast ? fastGhost : midGhost;
      const code = useFast ? fastCode : midCode;
      const carId = useFast ? sarthe.id : corsa.id;
      const records: Array<Record<string, unknown>> = [
        {
          uri: `at://${repo}/${ATPROTO_LAP_NSID}/3lfast${String(idx).padStart(3, '0')}`,
          cid: `bafyfast${idx}`,
          value: {
            $type: ATPROTO_LAP_NSID,
            trackId: track.id,
            carId,
            lapMs: g.lapMs,
            sectorMs: g.sectorMs,
            simVersion: SIM_VERSION,
            ghostCode: code,
            handle: `racer${String(idx).padStart(3, '0')}.bsky.social`,
            createdAt: `2026-12-24T19:${String(Math.floor(idx / 60)).padStart(2, '0')}:${String(idx % 60).padStart(2, '0')}.000Z`,
          },
        },
      ];

      // Inject impossible cheater, ghostless 5000ms, & invalid ghost records on racer002 -> MUST be filtered out!
      if (idx === 2) {
        records.push(
          {
            uri: `at://${repo}/${ATPROTO_LAP_NSID}/3lcheat`,
            cid: 'bafycheat',
            value: {
              $type: ATPROTO_LAP_NSID,
              trackId: track.id,
              carId: 'vectra-f94',
              lapMs: 5001,
              simVersion: '0.3.0',
              createdAt: '2026-12-24T19:02:00.000Z',
            },
          },
          {
            uri: `at://${repo}/${ATPROTO_LAP_NSID}/3lbadghost`,
            cid: 'bafybad',
            value: {
              $type: ATPROTO_LAP_NSID,
              trackId: track.id,
              carId: 'vectra-f94',
              lapMs: 25000,
              simVersion: '0.3.0',
              ghostCode: 'INVALID_GHOST_PREFIX',
              createdAt: '2026-12-24T19:02:30.000Z',
            },
          },
        );
      }

      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ records }));
      return;
    }

    // PDS getRecord endpoint for direct `#ghost=at://...` resolution
    if (u.pathname === '/xrpc/com.atproto.repo.getRecord') {
      const repo = u.searchParams.get('repo') || '';
      const collection = u.searchParams.get('collection') || '';
      const rkey = u.searchParams.get('rkey') || '';
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          uri: `at://${repo}/${collection}/${rkey}`,
          cid: 'bafydirectget001',
          value: {
            $type: ATPROTO_LAP_NSID,
            trackId: track.id,
            carId: sarthe.id,
            lapMs: fastGhost.lapMs,
            sectorMs: fastGhost.sectorMs,
            simVersion: SIM_VERSION,
            ghostCode: fastCode,
            handle: 'mike10010100.com',
            createdAt: '2026-12-24T19:05:00.000Z',
          },
        }),
      );
      return;
    }

    res.writeHead(404);
    res.end();
  });

  // Real RFC 6455 WebSocket upgrade for direct Jetstream testing!
  server.on('upgrade', (req, socket) => {
    const key = req.headers['sec-websocket-key'];
    if (!key) {
      socket.destroy();
      return;
    }
    const accept = crypto
      .createHash('sha1')
      .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest('base64');
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
        'Upgrade: websocket\r\n' +
        'Connection: Upgrade\r\n' +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    wsSockets.add(socket);
    socket.on('close', () => wsSockets.delete(socket));
    socket.on('error', () => wsSockets.delete(socket));
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  const baseHttp = `http://127.0.0.1:${port}`;
  const baseWs = `ws://127.0.0.1:${port}/subscribe`;

  try {
    const auth = new AtprotoAuthManager();
    const provider = new AtprotoLeaderboardProvider(auth, undefined, {
      relayUrl: baseHttp,
      slingshotUrl: '',
      jetstreamUrl: baseWs,
      publicAppViewUrl: '',
      pdsOverrideUrl: baseHttp,
      maxConcurrentFetches: 4,
      maxReposPerSync: 12,
      maxEntriesPerTrack: 10,
      repoCacheTtlMs: 60_000,
    });

    // 4. Test 10k-Player Overload Protection:
    //    Relay has 120 repos -> Pass 1 MUST fetch ONLY 12 repos at <= 4 concurrent sockets, and prune Top-10!
    const status1 = await provider.syncGlobalBatch();
    assert(peakInFlight <= 4, `Concurrency cap violated! peakInFlight=${peakInFlight} > 4`);
    assert(totalListRecordsCalls === 12, `Batch budget violated! fetched ${totalListRecordsCalls} repos instead of 12`);
    assert(status1.syncedRepos === 12 && status1.hasMoreRepos === true, `Expected 12 synced + hasMoreRepos=true, got ${JSON.stringify(status1)}`);

    const board1 = await provider.fetchCachedTrackLeaderboard(track.id, { limit: 50 });
    assert(board1.length === 10, `Top-K pruning failed: expected 10 entries, got ${board1.length}`);
    assert(board1[0].did === 'did:plc:racer000' && board1[0].lapMs === fastGhost.lapMs, `Rank #1 mismatch: ${JSON.stringify(board1[0])}`);
    assert(board1[0].kinematicVerified === true, 'Expected verified rank #1');
    // racer001 is original owner of midGhost; racer002..009 reused identical trajectory -> MUST be flagged as CLONE?
    assert(board1[1].isCloneSuspect !== true && board1[2].isCloneSuspect === true, 'Cross-DID trajectory clone detection failed!');
    // Verify ghostless 5001ms cheater and malformed ghost on racer002 were strictly rejected!
    assert(!board1.some((r) => r.lapMs < 10_000 || r.ghostCode === 'INVALID_GHOST_PREFIX'), 'Invalid/cheated PDS records leaked into board!');

    // Re-running sync without loadMore/force should use fresh cache (ZERO extra PDS HTTP calls!)
    const callsBeforeRepeat = totalListRecordsCalls;
    await provider.syncGlobalBatch({ force: false });
    // It will fetch the next 12 uncached DIDs from the already-fetched 60-DID Relay page (bounded to 12)
    assert(totalListRecordsCalls === callsBeforeRepeat + 12, `Expected bounded next-12 batch, got +${totalListRecordsCalls - callsBeforeRepeat}`);

    // 5. Verify Per-PDS-Origin HTTP 429 Cooldown stops hammering the offending origin!
    trigger429 = true;
    const callsBefore429 = totalListRecordsCalls;
    const status429 = await provider.syncGlobalBatch({ loadMore: true });
    assert(status429.rateLimited === true, 'Expected HTTP 429 cooldown to report rateLimited=true');
    assert(
      totalListRecordsCalls - callsBefore429 <= 5,
      `HTTP 429 cooldown kept hammering PDS (${totalListRecordsCalls - callsBefore429} calls after 429)!`,
    );
    trigger429 = false;
    console.log(
      `[PASS] 10k-Player Overload & Clone Guards OK: peakConcurrency=${peakInFlight}/4, batchCap=12/120 repos, Top-10 pruning OK, cheaters rejected, clones flagged, per-origin 429 cooldown tripped cleanly`,
    );

    // 6. Verify Direct Client-Side AT-URI Ghost Resolution (`#ghost=at://...` -> direct PDS getRecord -> 20 Hz decode)
    const imported = await provider.importAtUriGhost(sampleAtUri);
    assert(imported.ghost.trackId === track.id && imported.ghost.lapMs === fastGhost.lapMs, 'AT-URI ghost lap mismatch');
    assert(imported.ghost.handle === 'mike10010100.com', `Expected handle mike10010100.com, got ${imported.ghost.handle}`);
    assert(imported.ghost.samples.length === fastGhost.samples.length, 'Decoded AT-URI ghost sample count mismatch');
    console.log('[PASS] Direct client-side #ghost=at://... PDS fetch & 20 Hz ghost decode OK');

    // 7. Verify Direct Browser-to-Jetstream WebSocket (live World Record upsert + soft-delete!)
    const events: string[] = [];
    const unsub = provider.subscribeLive((ev) => events.push(`${ev.type}:${ev.uri ?? ''}`));
    await new Promise<void>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('Jetstream WS connect timeout')), 4000);
      const check = setInterval(() => {
        if (wsSockets.size > 0 && provider.getSyncStatus().jetstreamConnected) {
          clearTimeout(t);
          clearInterval(check);
          resolve();
        }
      }, 25);
    });

    const liveUri = `at://did:plc:worldrecord/${ATPROTO_LAP_NSID}/3lwr001`;
    const wrCommit = JSON.stringify({
      did: 'did:plc:worldrecord',
      time_us: Date.now() * 1000,
      kind: 'commit',
      commit: {
        collection: ATPROTO_LAP_NSID,
        rkey: '3lwr001',
        operation: 'create',
        cid: 'bafywr001',
        record: {
          $type: ATPROTO_LAP_NSID,
          trackId: track.id,
          carId: vectra.id,
          lapMs: wrGhost.lapMs,
          sectorMs: wrGhost.sectorMs,
          simVersion: SIM_VERSION,
          ghostCode: wrCode,
          inputProof: wrBsc2,
          proofHash: wrProof.proofHash,
          handle: 'champ.bsky.social',
          createdAt: '2026-12-24T19:10:00.000Z',
        },
      },
    });
    for (const s of wsSockets) s.write(encodeWsTextFrame(wrCommit));
    const wrDeadline = Date.now() + 2500;
    while (Date.now() < wrDeadline && !events.some((e) => e.includes('3lwr001'))) {
      await new Promise((r) => setTimeout(r, 30));
    }

    const boardAfterWr = await provider.fetchCachedTrackLeaderboard(track.id, { limit: 10 });
    assert(
      boardAfterWr[0].did === 'did:plc:worldrecord' &&
        boardAfterWr[0].lapMs === wrGhost.lapMs &&
        boardAfterWr[0].replayVerified === true,
      `Live Jetstream BSC2 WR did not hit #1 as replayVerified: ${JSON.stringify(boardAfterWr[0])}`,
    );

    // Emit Jetstream delete -> MUST remove the record from the leaderboard!
    const delCommit = JSON.stringify({
      did: 'did:plc:worldrecord',
      time_us: Date.now() * 1000 + 10,
      kind: 'commit',
      commit: {
        collection: ATPROTO_LAP_NSID,
        rkey: '3lwr001',
        operation: 'delete',
      },
    });
    for (const s of wsSockets) s.write(encodeWsTextFrame(delCommit));
    await new Promise((r) => setTimeout(r, 150));

    const boardAfterDel = await provider.fetchCachedTrackLeaderboard(track.id, { limit: 10 });
    assert(
      !boardAfterDel.some((r) => r.uri === liveUri),
      'Live Jetstream delete did not remove deleted record from cache!',
    );
    unsub();
    console.log('[PASS] Direct Jetstream WebSocket live WR upsert (#1 24.11s) + live delete verified!');

    // 8. Regression: Empty Relay + 200 follows MUST NOT fan out to 200 non-playing follows!
    let emptyRelayListCalls = 0;
    const emptyRelayServer = http.createServer((req, res) => {
      res.setHeader('access-control-allow-origin', '*');
      const u = new URL(req.url || '/', 'http://127.0.0.1');
      if (u.pathname === '/xrpc/com.atproto.sync.listReposByCollection') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ repos: [] }));
        return;
      }
      if (u.pathname === '/xrpc/app.bsky.graph.getFollows') {
        const follows = Array.from({ length: 100 }, (_, i) => ({
          did: `did:plc:nonplayer${String(i).padStart(3, '0')}`,
        }));
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ follows }));
        return;
      }
      if (u.pathname === '/xrpc/com.atproto.repo.listRecords') {
        emptyRelayListCalls++;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ records: [] }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => emptyRelayServer.listen(0, '127.0.0.1', resolve));
    const emptyPort = (emptyRelayServer.address() as { port: number }).port;
    const emptyBase = `http://127.0.0.1:${emptyPort}`;
    try {
      const signedAuth = new AtprotoAuthManager();
      // Inject a mock signed-in session + failing PDS publish to verify BOTH follows-cap & local-first error handling
      (signedAuth as unknown as { sessionInfo: unknown }).sessionInfo = {
        did: 'did:plc:selfdriver',
        handle: 'mike10010100.com',
        pdsUrl: emptyBase,
        authMethod: 'oauth',
      };
      (signedAuth as unknown as { publishLapRecord: () => Promise<never> }).publishLapRecord = async () => {
        throw new Error('PDS createRecord failed (HTTP 500): simulated outage');
      };

      const emptyProvider = new AtprotoLeaderboardProvider(signedAuth, undefined, {
        relayUrl: emptyBase,
        slingshotUrl: '',
        jetstreamUrl: '',
        publicAppViewUrl: emptyBase,
        pdsOverrideUrl: emptyBase,
      });

      const emptyStatus = await emptyProvider.syncGlobalBatch();
      assert(
        emptyRelayListCalls === 1,
        `Empty Relay with 100 follows over-synced ${emptyRelayListCalls} PDSes (expected ONLY 1 = self)!`,
      );
      assert(
        emptyStatus.discoveredRepos === 1 && emptyStatus.syncedRepos === 1,
        `Expected 1/1 self repo on empty Relay, got ${emptyStatus.syncedRepos}/${emptyStatus.discoveredRepos}`,
      );

      // Local-first submitRunDetailed MUST persist locally even when PDS throws HTTP 500 and return publishError!
      const subRes = await emptyProvider.submitRunDetailed(
        {
          handle: 'mike10010100.com',
          trackId: track.id,
          carId: vectra.id,
          lapMs: wrGhost.lapMs,
          sectorMs: wrGhost.sectorMs,
          simVersion: '0.3.0',
          ghostCode: wrCode,
        },
        { autoPublish: true },
      );
      assert(subRes.savedLocally === true && subRes.publishedToPds === false, 'Expected local save + failed PDS flag');
      assert(
        Boolean(subRes.publishError && subRes.publishError.includes('HTTP 500')),
        `Expected detailed publishError, got: ${subRes.publishError}`,
      );
      const localRuns = await emptyProvider.local.fetchTopRuns(track.id, 10);
      assert(localRuns.length === 1 && localRuns[0].lapMs === wrGhost.lapMs, 'Local run missing after failed PDS publish!');
      console.log('[PASS] Empty-Relay non-playing follows guard (1/1 self only) & local-first PDS error reporting verified!');
    } finally {
      emptyRelayServer.close();
    }

    // 9. Regression: GhostRecorder MUST capture the final lap of a 1-lap Quick Race (when car.finished flips true!)
    const oneLapSim = new RaceSimulation({
      track,
      playerSpec: PROGRESS_CARS[0],
      allSpecs: PROGRESS_CARS,
      aiCount: 0,
      difficulty: 'pro',
      laps: 1,
      manualTransmission: false,
      playerName: 'mike10010100.com',
      timeAttack: false,
    });
    const oneLapRec = new GhostRecorder(track.id, PROGRESS_CARS[0].id, 'mike10010100.com');
    let finalLapGhost: ReturnType<GhostRecorder['recordStep']> = null;
    for (let i = 0; i < 60 * 90 && !finalLapGhost; i++) {
      oneLapSim.step(
        1 / 60,
        { throttle: 0, brake: 0, steer: 0, drift: false },
        {
          autopilotPlayer: true,
          onFixedStep: (dt) => {
            const c = oneLapRec.recordStep(oneLapSim.playerCar, dt);
            if (c && !finalLapGhost) finalLapGhost = c;
          },
        },
      );
    }
    assert(oneLapSim.playerCar.finished === true && finalLapGhost !== null, 'GhostRecorder failed to capture final lap of 1-lap race!');
    console.log('[PASS] Final-lap GhostRecorder capture (1-lap Quick Race checkered flag) verified!');

    console.log('\nALL 100% CLIENT-SIDE ATPROTO & OVERLOAD CHECKS PASSED!');
  } finally {
    for (const s of wsSockets) s.destroy();
    server.close();
  }
}

run()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
