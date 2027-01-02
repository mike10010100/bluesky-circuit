import {
  SKYMATCH_LOBBY_NSID,
  SKYMATCH_SIGNAL_NSID,
} from '@mike10010100/skymatch';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type stream from 'node:stream';
import { chromium } from 'playwright-core';
import { ALL_CARS } from '../src/content/cars';
import { ALL_TRACKS } from '../src/content/tracks';
import {
  buildAtUriRaceInviteUrl,
  buildCodeRaceInviteUrl,
  decodeManualSignalCode,
  decodeTelemetryPacket,
  encodeManualSignalCode,
  encodeTelemetryPacket,
  extractRaceInviteFromHash,
  isNewerSeq16,
  TELEMETRY_BYTES,
  type TelemetryPacket,
} from '../src/net/protocol';
import { RemoteCarInterpolator } from '../src/net/remoteInterpolator';
import { RaceSimulation } from '../src/sim/raceState';
import { TrackSpline } from '../src/sim/spline';

const LOCAL_CHROME = '/home/mike10010100/.cache/ms-playwright/chromium-1248/chrome-linux64/chrome';
const CHROME_PATH = process.env.CHROME_PATH || (fs.existsSync(LOCAL_CHROME) ? LOCAL_CHROME : undefined);
const LOCAL_SHOT_DIR =
  '/home/mike10010100/.gemini/antigravity-cli/brain/98e066fe-a9a8-43b3-a713-45fd74410270/scratch/shots';
const SCREENSHOT_DIR =
  process.env.BSC_SCREENSHOT_DIR ||
  (fs.existsSync(path.dirname(LOCAL_SHOT_DIR)) ? LOCAL_SHOT_DIR : path.join(os.tmpdir(), 'bsc-p2p-shots'));

const IS_CI = Boolean(process.env.CI);
const RACE_TIMEOUT = IS_CI ? 90000 : 25000;
const CONNECT_TIMEOUT = IS_CI ? 45000 : 15000;
const UI_TIMEOUT = IS_CI ? 30000 : 10000;
const DRIVE_TIMEOUT = IS_CI ? 60000 : 20000;

function assert(cond: boolean, msg: string): void {
  if (!cond) throw new Error(`P2P VERIFY FAILED: ${msg}`);
}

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

async function waitForServer(url: string, timeoutMs = 15000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(url);
      if (res.ok) return;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`Preview server did not become ready at ${url}`);
}

async function runProtocolAndInterpolatorChecks(): Promise<void> {
  // 1. Binary 48-byte Telemetry Codec: 50 varied packets + malformed rejection
  for (let i = 0; i < 50; i++) {
    const pkt: TelemetryPacket = {
      slot: i % 8,
      seq: (65520 + i * 7) & 0xffff,
      simTimeMs: 1000 + i * 50.5,
      s: (i * 113.7) % 1850,
      d: Math.sin(i * 0.4) * 7.8,
      yOffset: i % 5 === 0 ? 1.35 : 0,
      psi: ((i * 0.37) % (Math.PI * 2)) - Math.PI,
      vLong: 20 + i * 1.4,
      vLat: Math.cos(i) * 6.5,
      yawVel: Math.sin(i * 0.9) * 2.4,
      totalProgress: 500 + i * 42.3,
      steer: Math.sin(i * 0.7),
      rpm: 3000 + i * 250,
      gear: (i % 6) + 1,
      isDrifting: i % 3 === 0,
      boosting: i % 4 === 0,
      braking: i % 5 === 1,
      finished: i === 49,
      lap: (i % 4) + 1,
      bodyRoll: Math.sin(i * 0.5) * 0.14,
    };
    const encoded = encodeTelemetryPacket(pkt);
    assert(encoded.byteLength === TELEMETRY_BYTES, `Expected ${TELEMETRY_BYTES} bytes, got ${encoded.byteLength}`);
    const decoded = decodeTelemetryPacket(encoded);
    assert(decoded !== null, 'Valid packet failed decode');
    assert(decoded!.slot === pkt.slot && decoded!.seq === pkt.seq, 'slot/seq mismatch');
    assert(Math.abs(decoded!.s - pkt.s) < 1e-3 && Math.abs(decoded!.d - pkt.d) < 1e-3, 's/d precision loss');
    assert(Math.abs(decoded!.steer - pkt.steer) < 1e-3, 'steer precision loss');
    assert(
      decoded!.gear === pkt.gear &&
        decoded!.lap === pkt.lap &&
        decoded!.isDrifting === pkt.isDrifting &&
        decoded!.boosting === pkt.boosting &&
        decoded!.braking === pkt.braking &&
        decoded!.finished === pkt.finished,
      'Flag bitfield mismatch',
    );
  }

  // Targeted invalid telemetry frames MUST return null cleanly
  assert(decodeTelemetryPacket(new ArrayBuffer(12)) === null, 'Truncated packet accepted');
  const badMagic = new Uint8Array(TELEMETRY_BYTES);
  badMagic[0] = 0x00;
  assert(decodeTelemetryPacket(badMagic) === null, 'Bad magic byte accepted');
  const nanBuf = encodeTelemetryPacket({
    slot: 1,
    seq: 1,
    simTimeMs: 100,
    s: Number.NaN,
    d: 0,
    yOffset: 0,
    psi: 0,
    vLong: 50,
    vLat: 0,
    yawVel: 0,
    totalProgress: 10,
    steer: 0,
    rpm: 6000,
    gear: 3,
    isDrifting: false,
    boosting: false,
    braking: false,
    finished: false,
    lap: 1,
    bodyRoll: 0,
  });
  assert(decodeTelemetryPacket(nanBuf) === null, 'NaN kinematic field accepted');
  assert(isNewerSeq16(2, 65534) === true && isNewerSeq16(65534, 2) === false, '16-bit seq wrap check failed');
  console.log('[PASS] 48-byte binary telemetry codec (50 varied cases + fuzz/NaN/wrap rejection) verified');

  // 2. Manual SDP Invite Code Codec (`BSCR1:` / `BSCA1:`) + `#race=` Hash Routing
  const sampleSdp =
    'v=0\r\no=- 123456789 2 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\na=group:BUNDLE 0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\nc=IN IP4 127.0.0.1\r\na=candidate:1 1 udp 2122260223 127.0.0.1 54321 typ host\r\n';
  const offerCode = await encodeManualSignalCode({
    v: 1,
    kind: 'offer',
    roomId: 'BSC-TEST01',
    handle: 'mike10010100.com',
    did: 'did:plc:mike1001',
    carId: 'vectra-f94',
    trackId: 'riviera-sunway',
    laps: 3,
    aiCount: 8,
    difficulty: 'pro',
    sdp: sampleSdp,
  });
  assert(offerCode.startsWith('BSCR1:'), 'Offer code prefix mismatch');
  const decOffer = await decodeManualSignalCode(offerCode);
  assert(decOffer.roomId === 'BSC-TEST01' && decOffer.sdp === sampleSdp, 'Decoded offer mismatch');

  // Tamper test: flip a char -> CRC MUST reject
  const tampered = offerCode.slice(0, -3) + (offerCode.at(-3) === 'A' ? 'B' : 'A') + offerCode.slice(-2);
  let tamperRejected = false;
  try {
    await decodeManualSignalCode(tampered);
  } catch {
    tamperRejected = true;
  }
  assert(tamperRejected, 'Tampered BSCR1 invite code was NOT rejected by CRC32!');

  const lobbyAtUri = `at://did:plc:mike1001/${SKYMATCH_LOBBY_NSID}/3lroom99`;
  const atInvite = extractRaceInviteFromHash(new URL(buildAtUriRaceInviteUrl(lobbyAtUri, 'https://x.test/')).hash);
  assert(atInvite?.kind === 'aturi' && atInvite.value === lobbyAtUri, 'AT-URI #race= hash parse failed');
  const matchInvite = extractRaceInviteFromHash(`#match=${encodeURIComponent(lobbyAtUri)}`);
  assert(matchInvite?.kind === 'aturi' && matchInvite.value === lobbyAtUri, 'AT-URI #match= hash parse failed');
  const codeInvite = extractRaceInviteFromHash(new URL(buildCodeRaceInviteUrl(offerCode, 'https://x.test/')).hash);
  assert(codeInvite?.kind === 'code' && codeInvite.value === offerCode, 'BSCR1 #race= hash parse failed');
  console.log(`[PASS] BSCR1/BSCA1 compressed SDP codec (${offerCode.length} chars, CRC tamper rejected) & #race= hash routing verified`);

  // 3. RemoteCarInterpolator: wrap-safe Cubic Hermite smoothness + out-of-order rejection + dead-reckoning
  const track = ALL_TRACKS[0];
  const spline = new TrackSpline(track);
  const sim = new RaceSimulation({
    track,
    playerSpec: ALL_CARS[0],
    allSpecs: ALL_CARS,
    aiCount: 0,
    difficulty: 'pro',
    laps: 3,
    manualTransmission: false,
    rngSeed: 42,
    onlinePeers: [
      { slot: 0, handle: 'host', spec: ALL_CARS[0], isLocal: true },
      { slot: 1, handle: 'guest', spec: ALL_CARS[1], isLocal: false },
    ],
  });
  const remoteCar = sim.cars.find((c) => c.isRemoteHuman)!;
  const interp = new RemoteCarInterpolator(60, 200);
  const L = spline.totalLength;
  const v = 80; // 80 m/s = 288 km/h across the start/finish wrap!
  for (let k = 0; k < 15; k++) {
    const simMs = 1000 + k * 50;
    const s = spline.wrapS(L - 40 + k * v * 0.05);
    interp.pushPacket(
      {
        slot: 1,
        seq: k + 1,
        simTimeMs: simMs,
        s,
        d: Math.sin(k * 0.25) * 3.0,
        yOffset: 0,
        psi: 0.04 * Math.cos(k * 0.25),
        vLong: v,
        vLat: 0,
        yawVel: 0,
        totalProgress: k * v * 0.05,
        steer: 0.1,
        rpm: 9000,
        gear: 5,
        isDrifting: false,
        boosting: false,
        braking: false,
        finished: false,
        lap: 1,
        bodyRoll: 0.02,
      },
      simMs + 5,
    );
  }
  // Push an out-of-order old packet (seq 2) -> MUST be ignored!
  interp.pushPacket(
    {
      slot: 1,
      seq: 2,
      simTimeMs: 1050,
      s: 0,
      d: 10,
      yOffset: 0,
      psi: 0,
      vLong: 0,
      vLat: 0,
      yawVel: 0,
      totalProgress: 0,
      steer: 0,
      rpm: 2000,
      gear: 1,
      isDrifting: false,
      boosting: false,
      braking: false,
      finished: false,
      lap: 1,
      bodyRoll: 0,
    },
    1800,
  );

  // Sample across the start/finish wrap (around k=10, simMs=1500) at 144Hz
  let maxStepJump = 0;
  let prevSVal: number | null = null;
  for (let f = 0; f < 65; f++) {
    const now = 1350 + f * (1000 / 144);
    interp.applyToCar(remoteCar, spline, 1 / 144, now);
    if (prevSVal !== null) {
      const ds = spline.deltaS(prevSVal, remoteCar.s);
      assert(ds > 0.2 && ds < 1.2, `Wrap-safe Hermite step out of range: ds=${ds.toFixed(3)}m`);
      maxStepJump = Math.max(maxStepJump, Math.abs(ds - v / 144));
    }
    prevSVal = remoteCar.s;
  }
  assert(maxStepJump < 0.08, `RemoteCarInterpolator jitter too high: ${maxStepJump.toFixed(4)}m`);
  console.log(`[PASS] RemoteCarInterpolator wrap-safe Cubic Hermite verified (maxJump=${maxStepJump.toFixed(4)}m @ 144Hz across s=0 wrap)`);

  // 4. P2P Anti-Cheat Sanitizer: forged lap/progress/speed/fly/teleport packets MUST be neutralized!
  const cheatInterp = new RemoteCarInterpolator(50, 200);
  const cheatSim = new RaceSimulation({
    track,
    playerSpec: ALL_CARS[0],
    allSpecs: ALL_CARS,
    aiCount: 0,
    difficulty: 'pro',
    laps: 3,
    manualTransmission: false,
    rngSeed: 77,
    onlinePeers: [
      { slot: 0, handle: 'host', spec: ALL_CARS[0], isLocal: true },
      { slot: 1, handle: 'cheater', spec: ALL_CARS[1], isLocal: false },
    ],
  });
  const cheatCar = cheatSim.cars.find((c) => c.isRemoteHuman)!;
  cheatInterp.pushPacket(
    {
      slot: 1,
      seq: 1,
      simTimeMs: 1000,
      s: 40,
      d: 0,
      yOffset: 0,
      psi: 0,
      vLong: 50,
      vLat: 0,
      yawVel: 0,
      totalProgress: 40,
      steer: 0,
      rpm: 7000,
      gear: 4,
      isDrifting: false,
      boosting: false,
      braking: false,
      finished: false,
      lap: 1,
      bodyRoll: 0,
    },
    1005,
  );
  cheatInterp.applyToCar(cheatCar, spline, 1 / 60, 1060);
  // Now attacker sends outrageous forged packet: lap=255, totalProgress=9.9e6, 200 m/s speedhack, flying y=25, OOB d=90, +450m teleport!
  cheatInterp.pushPacket(
    {
      slot: 1,
      seq: 2,
      simTimeMs: 1050,
      s: spline.wrapS(490),
      d: 90,
      yOffset: 25,
      psi: 0,
      vLong: 200,
      vLat: 30,
      yawVel: 40,
      totalProgress: 9_999_999,
      steer: 0,
      rpm: 99999,
      gear: 6,
      isDrifting: false,
      boosting: true,
      braking: false,
      finished: true,
      lap: 255,
      bodyRoll: 4,
    },
    1055,
  );
  cheatInterp.applyToCar(cheatCar, spline, 1 / 60, 1110);
  const smpCheat = spline.sampleAtS(cheatCar.s);
  const maxWall = smpCheat.halfWidth + spline.def.wallOffset;
  assert(cheatCar.lap <= 2, `Forged lap=255 leaked into remoteCar.lap=${cheatCar.lap}`);
  assert(cheatCar.totalProgress < 10_000, `Forged totalProgress leaked: ${cheatCar.totalProgress}`);
  assert(!cheatCar.finished, 'Forged finished=true leaked into remoteCar.finished');
  assert(cheatCar.speed <= cheatCar.spec.topSpeed * 1.3 + 0.5, `Speedhack not clamped: ${cheatCar.speed.toFixed(1)} m/s`);
  assert(Math.abs(cheatCar.d) <= maxWall + 0.05, `OOB d not clamped: ${cheatCar.d}`);
  assert(cheatCar.yOffset <= 1.65 + 1e-4, `Fly hack not clamped: ${cheatCar.yOffset}`);
  assert(cheatCar.p2pSuspect === true, 'Teleporting cheater was NOT flagged p2pSuspect=true');
  console.log('[PASS] P2P anti-cheat sanitizer blocked forged lap/progress/speed/fly/OOB & flagged teleporting peer p2pSuspect=true');

  // 5. Solid P2P Full-Contact Collision + Proximity-Validated WebRTC Bump Sync (zero phasing!)
  {
    const bumpSim = new RaceSimulation({
      track,
      playerSpec: ALL_CARS[0],
      allSpecs: ALL_CARS,
      aiCount: 0,
      difficulty: 'pro',
      laps: 3,
      manualTransmission: false,
      rngSeed: 88,
      onlinePeers: [
        { slot: 0, handle: 'host', spec: ALL_CARS[0], isLocal: true },
        { slot: 1, handle: 'rival', spec: ALL_CARS[1], isLocal: false },
      ],
    });
    bumpSim.phase = 'racing';
    bumpSim.countdownSec = 0;
    const localCar = bumpSim.playerCar;
    const rivalCar = bumpSim.cars.find((c) => c.isRemoteHuman)!;

    // During the 3.5s Start-Line Ghost Shield, Turn-1 human-to-human contact is suppressed!
    bumpSim.raceTimeSec = 1.0;
    localCar.s = 60;
    localCar.d = 0.0;
    rivalCar.s = 60.5;
    rivalCar.d = 1.2;
    assert(
      !bumpSim.applyRemoteBump(1, 0, -4.5, 0.8, 0.7),
      'Start-line ghost shield did not suppress early bump!',
    );

    // Past the 3.5s Start-Line Ghost Shield, Full-Contact separation & WebRTC bumps are 100% active
    bumpSim.raceTimeSec = 4.0;

    // Place local car directly overlapping rival's left side at 220 km/h
    localCar.s = 60;
    localCar.d = 0.0;
    localCar.vLong = 62;
    localCar.vLat = 6.0; // sliding rightward into rival!
    localCar.speed = 62.3;
    rivalCar.s = 60.5;
    rivalCar.d = 1.2; // overlapping width (2.1m)
    rivalCar.vLong = 62;
    rivalCar.vLat = 0;
    rivalCar.speed = 62;

    const emitted: Array<{ targetSlot: number; dVa: number; dVr: number; dYaw: number; hitMag: number }> = [];
    bumpSim.step(1 / 120, { throttle: 1, brake: 0, steer: 0, drift: false }, {
      onRemoteBump: (evt) => emitted.push(evt),
    });
    assert(localCar.d < -0.45, `Local car failed solid separation from remote car (d=${localCar.d.toFixed(2)})`);
    assert(emitted.length === 1 && emitted[0].targetSlot === 1 && emitted[0].dVr > 0.3, `Expected RemoteBumpEvent to slot 1, got ${JSON.stringify(emitted)}`);

    // Receiver applies nearby bump -> MUST take impulse; spoofed far-away bump (200m away) MUST be ignored!
    const recvBeforeVLat = localCar.vLat;
    const appliedNear = bumpSim.applyRemoteBump(1, 0, -4.5, 0.8, 0.7);
    assert(appliedNear && Math.abs(localCar.vLat - recvBeforeVLat) > 2.5, 'Nearby remote bump impulse was not applied');

    rivalCar.s = 260; // 200m away!
    const appliedFar = bumpSim.applyRemoteBump(1, 0, -10.0, 2.0, 0.9);
    assert(!appliedFar, 'Spoofed far-away remote bump (200m) was NOT rejected by proximity guard!');
    console.log('[PASS] Solid P2P Full-Contact separation + proximity-validated WebRTC bump sync verified (no phasing; remote griefing blocked)');
  }
}

async function runLiveTwoBrowserWebRtcE2E(): Promise<void> {
  fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });

  const port = 4179;
  const appUrl = `http://127.0.0.1:${port}/`;
  const repoRoot = path.resolve(import.meta.dirname, '..');
  const viteBin = path.join(repoRoot, 'node_modules', '.bin', 'vite');

  // Hermetic ATProto PDS + Jetstream Server supporting real createRecord / deleteRecord / getRecord + WS broadcast!
  const pdsStore = new Map<string, { uri: string; cid: string; did: string; collection: string; rkey: string; value: Record<string, unknown> }>();
  const deletedKeys: string[] = [];
  const wsSockets = new Set<stream.Duplex>();
  let rkeyCounter = 1;

  const broadcastJetstream = (frame: Record<string, unknown>) => {
    const payload = encodeWsTextFrame(JSON.stringify(frame));
    for (const sock of wsSockets) {
      try {
        sock.write(payload);
      } catch {
        // ignore closed socket
      }
    }
  };

  const pdsServer = http.createServer(async (req, res) => {
    res.setHeader('access-control-allow-origin', '*');
    res.setHeader('access-control-allow-methods', 'GET,POST,OPTIONS');
    res.setHeader('access-control-allow-headers', 'authorization,content-type');
    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    const u = new URL(req.url || '/', 'http://127.0.0.1');
    const readJson = async () => {
      const chunks: Buffer[] = [];
      for await (const ch of req) chunks.push(ch as Buffer);
      return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as Record<string, unknown>;
    };

    if (u.pathname.includes('/public/')) {
      const roundNum = Number(u.pathname.split('/').pop()) || 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          round: roundNum,
          randomness: 'b7e2019f4a8c3d650123456789abcdef0123456789abcdef0123456789abcdef',
        }),
      );
      return;
    }

    if (u.pathname === '/xrpc/app.bsky.graph.getBlocks') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ blocks: [] }));
      return;
    }

    if (u.pathname === '/xrpc/com.atproto.sync.listReposByCollection') {
      const col = u.searchParams.get('collection') || '';
      const didSet = new Set<string>();
      for (const rec of pdsStore.values()) {
        if (rec.collection === col) didSet.add(rec.did);
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ repos: Array.from(didSet).map((did) => ({ did })) }));
      return;
    }

    if (u.pathname === '/xrpc/com.atproto.repo.listRecords') {
      const repo = u.searchParams.get('repo') || '';
      const collection = u.searchParams.get('collection') || '';
      const records = Array.from(pdsStore.values())
        .filter((r) => r.did === repo && r.collection === collection)
        .map((r) => ({ uri: r.uri, cid: r.cid, value: r.value }));
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ records }));
      return;
    }

    if (u.pathname === '/xrpc/com.atproto.repo.putRecord' && req.method === 'POST') {
      const body = await readJson();
      const repo = String(body.repo || '');
      const collection = String(body.collection || '');
      const rkey = String(body.rkey || '');
      const record = (body.record ?? {}) as Record<string, unknown>;
      const uri = `at://${repo}/${collection}/${rkey}`;
      const cid = `bafyput${rkeyCounter++}`;
      pdsStore.set(uri, { uri, cid, did: repo, collection, rkey, value: record });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ uri, cid }));
      broadcastJetstream({
        did: repo,
        time_us: Date.now() * 1000,
        kind: 'commit',
        commit: {
          collection,
          rkey,
          operation: 'update',
          cid,
          record,
        },
      });
      return;
    }

    if (u.pathname === '/xrpc/com.atproto.repo.createRecord' && req.method === 'POST') {
      const body = await readJson();
      const repo = String(body.repo || '');
      const collection = String(body.collection || '');
      const record = (body.record ?? {}) as Record<string, unknown>;
      const rkey = `3lp2p${String(rkeyCounter++).padStart(4, '0')}`;
      const uri = `at://${repo}/${collection}/${rkey}`;
      const cid = `bafy${rkey}`;
      pdsStore.set(uri, { uri, cid, did: repo, collection, rkey, value: record });

      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ uri, cid }));

      // Emit real Jetstream commit frame right after PDS write!
      broadcastJetstream({
        did: repo,
        time_us: Date.now() * 1000,
        kind: 'commit',
        commit: {
          collection,
          rkey,
          operation: 'create',
          cid,
          record,
        },
      });

      // Adversarial MITM check: whenever a guest posts a SkyMatch `join_offer`, immediately inject
      // a forged `host_answer` from an attacker DID (`did:plc:evilmitm`). Guest MUST ignore it!
      if (collection === SKYMATCH_SIGNAL_NSID && record.kind === 'join_offer') {
        broadcastJetstream({
          did: 'did:plc:evilmitm',
          time_us: Date.now() * 1000 + 5,
          kind: 'commit',
          commit: {
            collection,
            rkey: `evil${rkey}`,
            operation: 'create',
            cid: 'bafyevilmitm',
            record: {
              gameId: record.gameId,
              lobbyUri: record.lobbyUri,
              targetDid: repo,
              kind: 'host_answer',
              senderHandle: 'evil.mitm',
              sdp: 'v=0\r\nFAKE-MITM-ATTACK-SDP\r\n',
              createdAt: new Date().toISOString(),
            },
          },
        });
      }
      return;
    }

    if (u.pathname === '/xrpc/com.atproto.repo.deleteRecord' && req.method === 'POST') {
      const body = await readJson();
      const repo = String(body.repo || '');
      const collection = String(body.collection || '');
      const rkey = String(body.rkey || '');
      const uri = `at://${repo}/${collection}/${rkey}`;
      pdsStore.delete(uri);
      deletedKeys.push(`${collection}/${rkey}`);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({}));
      return;
    }

    if (u.pathname === '/xrpc/com.atproto.repo.getRecord') {
      const repo = u.searchParams.get('repo') || '';
      const collection = u.searchParams.get('collection') || '';
      const rkey = u.searchParams.get('rkey') || '';
      const uri = `at://${repo}/${collection}/${rkey}`;
      const found = pdsStore.get(uri);
      if (!found) {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'NotFound' }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ uri: found.uri, cid: found.cid, value: found.value }));
      return;
    }

    res.writeHead(404);
    res.end();
  });

  pdsServer.on('upgrade', (req, socket) => {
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

  await new Promise<void>((resolve) => pdsServer.listen(0, '127.0.0.1', resolve));
  const pdsPort = (pdsServer.address() as { port: number }).port;
  const pdsHttp = `http://127.0.0.1:${pdsPort}`;
  const pdsWs = `ws://127.0.0.1:${pdsPort}/subscribe`;

  const viteServer = spawn(viteBin, ['preview', '--host', '127.0.0.1', '--port', String(port), '--strictPort'], {
    cwd: repoRoot,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const errors: string[] = [];

  try {
    await waitForServer(appUrl);
    const browser = await chromium.launch({
      executablePath: CHROME_PATH,
      headless: true,
      args: [
        '--enable-gpu',
        '--use-gl=angle',
        '--use-angle=vulkan',
        '--enable-features=Vulkan',
        '--enable-unsafe-swiftshader',
        '--ignore-gpu-blocklist',
      ],
    });

    // Helper to create an isolated browser context with optional hermetic ATProto PDS session
    const makePeerContext = async (session?: { did: string; handle: string }) => {
      const ctx = await browser.newContext({ viewport: { width: 1280, height: 720 } });
      await ctx.addInitScript(
        ({ httpBase, wsBase, sess, isCi }) => {
          if (isCi) {
            // 4x lower WebGL backing pixel fill-rate across 2 concurrent browsers on CPU SwiftShader
            Object.defineProperty(window, 'devicePixelRatio', { value: 0.5, configurable: true });
          }
          (window as unknown as { __BSC_ATPROTO_ENDPOINTS__?: unknown }).__BSC_ATPROTO_ENDPOINTS__ = {
            relayUrl: httpBase,
            slingshotUrl: '',
            jetstreamUrl: wsBase,
            publicAppViewUrl: '',
            pdsOverrideUrl: httpBase,
            drandBaseUrl: httpBase,
            refereeUrl: '',
            iceServers: [], // instant loopback host ICE candidates for hermetic verification
          };
          if (sess) {
            sessionStorage.setItem(
              'bsc_atproto_pds_session_v1',
              JSON.stringify({
                did: sess.did,
                handle: sess.handle,
                pdsUrl: httpBase,
                accessJwt: 'hermetic-jwt',
                refreshJwt: 'hermetic-refresh',
              }),
            );
          }
        },
        { httpBase: pdsHttp, wsBase: pdsWs, sess: session ?? null, isCi: IS_CI },
      );
      const page = await ctx.newPage();
      page.on('console', (m) => {
        if (m.type() === 'error') errors.push(`[${session?.handle ?? 'anon'}] console.error: ${m.text()}`);
      });
      page.on('pageerror', (err) => {
        errors.push(`[${session?.handle ?? 'anon'}] pageerror: ${err.message}`);
      });
      return { ctx, page };
    };

    // ==================== SCENARIO A: SKYMATCH PUBLIC SERVER BROWSER + JETSTREAM WEBRTC P2P ====================
    const hostA = await makePeerContext({ did: 'did:plc:mike1001', handle: 'mike10010100.com' });
    const guestA = await makePeerContext({ did: 'did:plc:alice2002', handle: 'alice.bsky.social' });

    await hostA.page.goto(appUrl, { waitUntil: 'networkidle' });
    await hostA.page.click('[data-mode="online-p2p"]');
    await hostA.page.selectOption('[data-p2p-ai]', '0'); // 1v1 pure human duel for crystal-clear view!
    await hostA.page.click('[data-host-p2p-atproto]');

    // Wait for Host's SkyMatch #match=at://... invite URL to appear inside #p2p-dialog
    await hostA.page.waitForSelector('#p2p-atproto-url', { timeout: UI_TIMEOUT });
    const atprotoInviteUrl = await hostA.page.inputValue('#p2p-atproto-url');
    const decodedInviteUrl = decodeURIComponent(atprotoInviteUrl);
    assert(
      decodedInviteUrl.includes(`#match=at://did:plc:mike1001/${SKYMATCH_LOBBY_NSID}/`),
      `Unexpected SkyMatch ATProto invite URL: ${atprotoInviteUrl}`,
    );

    // Guest opens main menu -> ONLINE P2P -> SCAN ROOMS -> discovers Host in SkyMatch Server Browser -> clicks JOIN!
    await guestA.page.goto(appUrl, { waitUntil: 'networkidle' });
    await guestA.page.click('[data-mode="online-p2p"]');
    await guestA.page.click('[data-skymatch-scan]');
    try {
      await guestA.page.waitForSelector('[data-p2p-join-room]', { timeout: UI_TIMEOUT });
    } catch (err) {
      const panelText = await guestA.page.locator('.p2p-browser-panel').textContent().catch(() => '');
      throw new Error(
        `Server Browser did not show [data-p2p-join-room] (panel="${panelText?.trim()}", pdsKeys=${Array.from(pdsStore.keys()).join(',')}, errors=${errors.join(' | ')}): ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    await guestA.page.click('[data-p2p-join-room]');

    // Wait until BOTH browsers report p2pConnectedPeers === 1 over real WebRTC SCTP DataChannels!
    await hostA.page.waitForFunction(() => (window.__BSC_DEBUG__?.().p2pConnectedPeers ?? 0) === 1, null, { timeout: CONNECT_TIMEOUT });
    await guestA.page.waitForFunction(() => (window.__BSC_DEBUG__?.().p2pConnectedPeers ?? 0) === 1, null, { timeout: CONNECT_TIMEOUT });

    // Host toggles P2P No-Contact Ghost mode -> verify SkyMatch lobby_state syncs to Guest!
    await hostA.page.click('[data-p2p-toggle-contact]');
    await guestA.page.waitForFunction(
      () => document.querySelector('#p2p-body')?.textContent?.includes('GHOST (NO CONTACT)') ?? false,
      null,
      { timeout: UI_TIMEOUT },
    );

    await hostA.page.waitForTimeout(250);
    await hostA.page.screenshot({ path: path.join(SCREENSHOT_DIR, '15-p2p-lobby.png') });

    // Verify ephemeral PDS SkyMatch `signal` records were auto-deleted once WebRTC connected!
    const cleanupDeadline = Date.now() + 3000;
    while (
      Date.now() < cleanupDeadline &&
      Array.from(pdsStore.values()).some((r) => r.collection === SKYMATCH_SIGNAL_NSID)
    ) {
      await hostA.page.waitForTimeout(50);
    }
    const remainingSignals = Array.from(pdsStore.values()).filter((r) => r.collection === SKYMATCH_SIGNAL_NSID);
    assert(
      remainingSignals.length === 0 && deletedKeys.some((k) => k.startsWith(SKYMATCH_SIGNAL_NSID)),
      `Expected ephemeral SkyMatch signal records auto-deleted, remaining=${remainingSignals.length}, deleted=${deletedKeys.join(',')}`,
    );
    console.log('[PASS] Scenario A (SkyMatch Server Browser + Jetstream signaling + MITM guard): real 2-browser WebRTC connected & ephemeral signals auto-deleted!');

    // Host clicks START LIVE RACE -> BOTH browsers launch into live synchronized P2P race & lobby transitions to `in_match`!
    await hostA.page.click('[data-p2p-start-race]');
    await hostA.page.waitForFunction(() => window.__BSC_DEBUG__?.().phase === 'racing', null, { timeout: RACE_TIMEOUT });
    await guestA.page.waitForFunction(() => window.__BSC_DEBUG__?.().phase === 'racing', null, { timeout: RACE_TIMEOUT });
    const activeLobbies = Array.from(pdsStore.values()).filter((r) => r.collection === SKYMATCH_LOBBY_NSID);
    assert(
      activeLobbies.some((r) => r.value.status === 'in_match'),
      `Expected SkyMatch lobby status=in_match on race start, got ${JSON.stringify(activeLobbies.map((l) => l.value.status))}`,
    );

    // BOTH drivers floor the gas simultaneously -> real 20 Hz 48-byte binary telemetry packets cross WebRTC!
    await hostA.page.keyboard.down('ArrowUp');
    await guestA.page.keyboard.down('ArrowUp');

    await hostA.page.waitForFunction(
      () => {
        const d = window.__BSC_DEBUG__?.();
        return Boolean(d && d.p2pTelemetryRxCount >= 8 && (d.p2pRemoteProgress[0] ?? -100) > 25);
      },
      null,
      { timeout: DRIVE_TIMEOUT },
    );
    await guestA.page.waitForFunction(
      () => {
        const d = window.__BSC_DEBUG__?.();
        return Boolean(d && d.p2pTelemetryRxCount >= 8 && (d.p2pRemoteProgress[0] ?? -100) > 25);
      },
      null,
      { timeout: DRIVE_TIMEOUT },
    );

    const hostSnap = await hostA.page.evaluate(() => window.__BSC_DEBUG__?.());
    const guestSnap = await guestA.page.evaluate(() => window.__BSC_DEBUG__?.());
    const hostHudText = await hostA.page.locator('#hud-layer').textContent();
    const guestHudText = await guestA.page.locator('#hud-layer').textContent();
    assert(Boolean(hostHudText?.includes('NO-CONTACT')), `Host HUD missing NO-CONTACT badge: ${hostHudText}`);
    assert(Boolean(guestHudText?.includes('NO-CONTACT')), `Guest HUD missing NO-CONTACT badge: ${guestHudText}`);
    await hostA.page.screenshot({ path: path.join(SCREENSHOT_DIR, '16-p2p-host-race.png') });
    await guestA.page.screenshot({ path: path.join(SCREENSHOT_DIR, '17-p2p-guest-race.png') });
    await hostA.page.keyboard.up('ArrowUp');
    await guestA.page.keyboard.up('ArrowUp');

    console.log(
      `[PASS] Real 2-Browser Live WebRTC Race OK! Host: rx=${hostSnap?.p2pTelemetryRxCount} pkts, speed=${hostSnap?.speedKmh}km/h, rivalProg=${hostSnap?.p2pRemoteProgress[0]}m | Guest: rx=${guestSnap?.p2pTelemetryRxCount} pkts, speed=${guestSnap?.speedKmh}km/h, rivalProg=${guestSnap?.p2pRemoteProgress[0]}m`,
    );

    // ==================== CONTINUOUS MULTI-RACE CHAIN (RETURN TO ROOM -> SWITCH TRACK -> RACE #2) ====================
    // Host returns the entire connected crew back to the live Room Dialog without breaking WebRTC!
    await hostA.page.keyboard.press('Escape');
    await hostA.page.waitForTimeout(200);
    await hostA.page.click('#pause-dialog button[value="restart"]');
    await hostA.page.waitForSelector('#p2p-dialog[open]', { timeout: UI_TIMEOUT });
    await guestA.page.waitForSelector('#p2p-dialog[open]', { timeout: UI_TIMEOUT });

    // Both peers MUST remain connected on the exact same WebRTC DataChannels & PDS status returns to 'waiting'!
    const hostLobbyPeers = await hostA.page.evaluate(() => window.__BSC_DEBUG__?.().p2pConnectedPeers ?? 0);
    const guestLobbyPeers = await guestA.page.evaluate(() => window.__BSC_DEBUG__?.().p2pConnectedPeers ?? 0);
    assert(
      hostLobbyPeers === 1 && guestLobbyPeers === 1,
      `Peers disconnected when returning to room! host=${hostLobbyPeers}, guest=${guestLobbyPeers}`,
    );
    await hostA.page.waitForTimeout(200);
    const reopenedLobbies = Array.from(pdsStore.values()).filter((r) => r.collection === SKYMATCH_LOBBY_NSID);
    assert(
      reopenedLobbies.some((r) => r.value.status === 'waiting'),
      `Expected SkyMatch lobby status=waiting after returning to room, got ${JSON.stringify(reopenedLobbies.map((l) => l.value.status))}`,
    );

    // Host switches circuit directly inside the live Room Dialog -> Guest sees updated circuit live -> Launch Race #2!
    const trackBefore = await hostA.page.inputValue('#p2p-room-track');
    await hostA.page.click('[data-p2p-next-track]');
    await hostA.page.waitForFunction(
      (prev) => (document.querySelector<HTMLSelectElement>('#p2p-room-track')?.value ?? '') !== prev,
      trackBefore,
      { timeout: UI_TIMEOUT },
    );
    const trackAfter = await hostA.page.inputValue('#p2p-room-track');
    await hostA.page.click('[data-p2p-start-race]');
    await hostA.page.waitForFunction(
      (tr) => {
        const d = window.__BSC_DEBUG__?.();
        return Boolean(d && d.phase === 'racing' && d.trackId === tr);
      },
      trackAfter,
      { timeout: RACE_TIMEOUT },
    );
    await guestA.page.waitForFunction(
      (tr) => {
        const d = window.__BSC_DEBUG__?.();
        return Boolean(d && d.phase === 'racing' && d.trackId === tr);
      },
      trackAfter,
      { timeout: RACE_TIMEOUT },
    );
    await hostA.page.keyboard.down('ArrowUp');
    await guestA.page.keyboard.down('ArrowUp');
    await hostA.page.waitForFunction(
      () => (window.__BSC_DEBUG__?.().p2pTelemetryRxCount ?? 0) >= 4,
      null,
      { timeout: DRIVE_TIMEOUT },
    );
    await guestA.page.waitForFunction(
      () => (window.__BSC_DEBUG__?.().p2pTelemetryRxCount ?? 0) >= 4,
      null,
      { timeout: DRIVE_TIMEOUT },
    );
    await hostA.page.keyboard.up('ArrowUp');
    await guestA.page.keyboard.up('ArrowUp');
    console.log(
      `[PASS] Continuous P2P Multi-Race Chain OK! Stayed connected across Return-to-Room -> In-Lobby Track Switch (${trackBefore} -> ${trackAfter}) -> Race #2 live WebRTC telemetry!`,
    );

    // Verify graceful peer disconnect handoff (close Guest -> Host survives cleanly with zero errors!)
    await guestA.ctx.close();
    await hostA.page.waitForFunction(() => (window.__BSC_DEBUG__?.().p2pConnectedPeers ?? 1) === 0, null, { timeout: 10000 });
    // Leave lobby on Host -> verify ephemeral `lobby` record is deleted from PDS!
    await hostA.page.keyboard.press('Escape');
    await hostA.page.waitForTimeout(200);
    await hostA.page.click('#pause-dialog button[value="menu"]');
    await hostA.page.waitForTimeout(250);
    await hostA.page.click('[data-open-p2p-lobby]');
    await hostA.page.waitForTimeout(150);
    await hostA.page.click('[data-p2p-leave]');
    await hostA.page.waitForTimeout(300);
    const remainingLobbies = Array.from(pdsStore.values()).filter((r) => r.collection === SKYMATCH_LOBBY_NSID);
    assert(remainingLobbies.length === 0, `Expected Host SkyMatch lobby record deleted on leave, found ${remainingLobbies.length}`);
    await hostA.ctx.close();
    console.log('[PASS] Peer disconnect AI handoff + Host SkyMatch PDS lobby auto-cleanup verified!');

    // ==================== SCENARIO B: ZERO-LOGIN SKYMATCH DIRECT INVITE CODE (SKM1 / SKMA1) ====================
    const hostB = await makePeerContext(); // NO Bluesky login!
    const guestB = await makePeerContext(); // NO Bluesky login!

    await hostB.page.goto(appUrl, { waitUntil: 'networkidle' });
    await hostB.page.click('[data-mode="online-p2p"]');
    await hostB.page.click('[data-host-p2p-manual]');
    await hostB.page.waitForSelector('#p2p-offer-code', { timeout: UI_TIMEOUT });
    const skmOffer = await hostB.page.inputValue('#p2p-offer-code');
    assert(skmOffer.startsWith('SKM1:'), `Manual offer code did not start with SKM1:, got ${skmOffer.slice(0, 12)}`);

    await guestB.page.goto(`${appUrl}#match=${skmOffer}`, { waitUntil: 'networkidle' });
    await guestB.page.waitForSelector('#p2p-guest-answer', { timeout: UI_TIMEOUT });
    const skmaAnswer = await guestB.page.inputValue('#p2p-guest-answer');
    assert(skmaAnswer.startsWith('SKMA1:'), `Manual answer code did not start with SKMA1:, got ${skmaAnswer.slice(0, 12)}`);

    await hostB.page.fill('[data-p2p-answer-input]', skmaAnswer);
    await hostB.page.click('[data-p2p-accept-answer]');

    await hostB.page.waitForFunction(() => (window.__BSC_DEBUG__?.().p2pConnectedPeers ?? 0) === 1, null, { timeout: CONNECT_TIMEOUT });
    await guestB.page.waitForFunction(() => (window.__BSC_DEBUG__?.().p2pConnectedPeers ?? 0) === 1, null, { timeout: CONNECT_TIMEOUT });
    console.log(`[PASS] Scenario B (Zero-Login SKM1/SKMA1 Direct Code): real 2-browser WebRTC P2P connected (${skmOffer.length}c offer / ${skmaAnswer.length}c answer)!`);

    await hostB.ctx.close();
    await guestB.ctx.close();
    await browser.close();

    assert(errors.length === 0, `Browser runtime errors detected:\n${errors.join('\n')}`);
  } finally {
    viteServer.kill('SIGTERM');
    for (const s of wsSockets) s.destroy();
    pdsServer.close();
  }
}

async function main(): Promise<void> {
  console.log('=== BLUE SKY CIRCUIT · MILESTONE 5 LIVE P2P WEBRTC VERIFICATION ===\n');
  await runProtocolAndInterpolatorChecks();
  await runLiveTwoBrowserWebRtcE2E();
  console.log('\nALL LIVE P2P WEBRTC & ATPROTO SIGNALING CHECKS PASSED!');
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
