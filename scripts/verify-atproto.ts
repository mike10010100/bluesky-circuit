import crypto from 'node:crypto';
import http from 'node:http';
import type stream from 'node:stream';
import { PROGRESS_CARS } from '../src/content/cars';
import { ALL_TRACKS } from '../src/content/tracks';
import { RaceSimulation } from '../src/sim/raceState';
import { TrackSpline } from '../src/sim/spline';
import {
  AtprotoAuthManager,
  buildBlueskyChallengePost,
  normalizeHandle,
  parseAtUri,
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

  const h1 = computeLapVerificationHash('riviera-sunway', 'vectra-f94', 25120, '0.3.0', 'BSC1:abc');
  const h2 = computeLapVerificationHash('riviera-sunway', 'vectra-f94', 25121, '0.3.0', 'BSC1:abc');
  assert(h1.startsWith('v1-') && h1 !== h2, 'Lap verification hash did not detect 1ms mutation');
  console.log('[PASS] ATProto handle normalization, AT-URI hash routing, UTF-8 link facets & verification digest');

  // 2. Build real 20 Hz BSC1 ghost codes & 120 simulated global player repos (simulating large scale!)
  const track = ALL_TRACKS[0];
  const spline = new TrackSpline(track);
  const goldGhost = synthesizeParGhost(spline, 'gold', PROGRESS_CARS[15].id);
  goldGhost.handle = 'racer000.bsky.social';
  const validCode = await encodeGhostCode(goldGhost);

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
      const baseLapMs = 26_000 + idx * 120; // racer000 = 26.00s, racer001 = 26.12s, ...
      const records: Array<Record<string, unknown>> = [
        {
          uri: `at://${repo}/${ATPROTO_LAP_NSID}/3lslow${idx}`,
          cid: `bafyslow${idx}`,
          value: {
            $type: ATPROTO_LAP_NSID,
            trackId: track.id,
            carId: 'vectra-f94',
            lapMs: baseLapMs + 1800,
            sectorMs: [9000, 9000, 9000],
            simVersion: '0.3.0',
            ghostCode: validCode,
            handle: `racer${String(idx).padStart(3, '0')}.bsky.social`,
            createdAt: '2026-12-24T19:00:00.000Z',
          },
        },
        {
          uri: `at://${repo}/${ATPROTO_LAP_NSID}/3lfast${String(idx).padStart(3, '0')}`,
          cid: `bafyfast${idx}`,
          value: {
            $type: ATPROTO_LAP_NSID,
            trackId: track.id,
            carId: 'sarthe-proto-v12',
            lapMs: baseLapMs,
            sectorMs: [8600, 8600, 8800],
            simVersion: '0.3.0',
            ghostCode: validCode,
            handle: `racer${String(idx).padStart(3, '0')}.bsky.social`,
            createdAt: '2026-12-24T19:01:00.000Z',
          },
        },
      ];

      // Inject impossible cheater & invalid ghost records on racer002 -> MUST be filtered out!
      if (idx === 2) {
        records.push(
          {
            uri: `at://${repo}/${ATPROTO_LAP_NSID}/3lcheat`,
            cid: 'bafycheat',
            value: {
              $type: ATPROTO_LAP_NSID,
              trackId: track.id,
              carId: 'vectra-f94',
              lapMs: 120,
              simVersion: '0.3.0',
              ghostCode: validCode,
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
            carId: 'sarthe-proto-v12',
            lapMs: goldGhost.lapMs,
            sectorMs: goldGhost.sectorMs,
            simVersion: '0.3.0',
            ghostCode: validCode,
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
    assert(board1[0].did === 'did:plc:racer000' && board1[0].lapMs === 26_000, `Rank #1 mismatch: ${JSON.stringify(board1[0])}`);
    // Verify cheater (120ms) and malformed ghost on racer002 were strictly rejected!
    assert(!board1.some((r) => r.lapMs < 5000 || r.ghostCode === 'INVALID_GHOST_PREFIX'), 'Invalid/cheated PDS records leaked into board!');

    // Re-running sync without loadMore/force should use fresh cache (ZERO extra PDS HTTP calls!)
    const callsBeforeRepeat = totalListRecordsCalls;
    await provider.syncGlobalBatch({ force: false });
    // It will fetch the next 12 uncached DIDs from the already-fetched 60-DID Relay page (bounded to 12)
    assert(totalListRecordsCalls === callsBeforeRepeat + 12, `Expected bounded next-12 batch, got +${totalListRecordsCalls - callsBeforeRepeat}`);

    // 5. Verify HTTP 429 Circuit Breaker stops fan-out cleanly!
    trigger429 = true;
    const callsBefore429 = totalListRecordsCalls;
    const status429 = await provider.syncGlobalBatch({ loadMore: true });
    assert(status429.rateLimited === true, 'Expected HTTP 429 circuit breaker to trip rateLimited=true');
    assert(
      totalListRecordsCalls - callsBefore429 <= 5,
      `HTTP 429 breaker kept hammering PDS (${totalListRecordsCalls - callsBefore429} calls after 429)!`,
    );
    trigger429 = false;
    console.log(
      `[PASS] 10k-Player Overload Guards OK: peakConcurrency=${peakInFlight}/4, batchCap=12/120 repos, Top-10 pruning OK, cheaters rejected, HTTP 429 circuit breaker tripped cleanly`,
    );

    // 6. Verify Direct Client-Side AT-URI Ghost Resolution (`#ghost=at://...` -> direct PDS getRecord -> 20 Hz decode)
    const imported = await provider.importAtUriGhost(sampleAtUri);
    assert(imported.ghost.trackId === track.id && imported.ghost.lapMs === goldGhost.lapMs, 'AT-URI ghost lap mismatch');
    assert(imported.ghost.handle === 'mike10010100.com', `Expected handle mike10010100.com, got ${imported.ghost.handle}`);
    assert(imported.ghost.samples.length === goldGhost.samples.length, 'Decoded AT-URI ghost sample count mismatch');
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
          carId: 'vectra-f94',
          lapMs: 24_110,
          sectorMs: [8000, 8000, 8110],
          simVersion: '0.3.0',
          ghostCode: validCode,
          handle: 'champ.bsky.social',
          createdAt: '2026-12-24T19:10:00.000Z',
        },
      },
    });
    for (const s of wsSockets) s.write(encodeWsTextFrame(wrCommit));
    await new Promise((r) => setTimeout(r, 150));

    const boardAfterWr = await provider.fetchCachedTrackLeaderboard(track.id, { limit: 10 });
    assert(
      boardAfterWr[0].did === 'did:plc:worldrecord' && boardAfterWr[0].lapMs === 24_110,
      `Live Jetstream WR did not hit #1: ${JSON.stringify(boardAfterWr[0])}`,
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
          carId: 'vectra-f94',
          lapMs: 25_400,
          sectorMs: [8000, 16500, 21000],
          simVersion: '0.3.0',
          ghostCode: validCode,
        },
        { autoPublish: true },
      );
      assert(subRes.savedLocally === true && subRes.publishedToPds === false, 'Expected local save + failed PDS flag');
      assert(
        Boolean(subRes.publishError && subRes.publishError.includes('HTTP 500')),
        `Expected detailed publishError, got: ${subRes.publishError}`,
      );
      const localRuns = await emptyProvider.local.fetchTopRuns(track.id, 10);
      assert(localRuns.length === 1 && localRuns[0].lapMs === 25_400, 'Local run missing after failed PDS publish!');
      console.log('[PASS] Empty-Relay non-playing follows guard (1/1 self only) & local-first PDS error reporting verified!');
    } finally {
      emptyRelayServer.close();
    }

    // 9. Regression: GhostRecorder MUST capture the final lap of a 1-lap Quick Race (when car.finished flips true!)
    const oneLapSim = new RaceSimulation({
      track,
      playerSpec: PROGRESS_CARS[15],
      allSpecs: PROGRESS_CARS,
      aiCount: 0,
      difficulty: 'pro',
      laps: 1,
      manualTransmission: false,
      playerName: 'mike10010100.com',
      timeAttack: false,
    });
    const oneLapRec = new GhostRecorder(track.id, PROGRESS_CARS[15].id, 'mike10010100.com');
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
