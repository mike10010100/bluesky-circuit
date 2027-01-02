import http from 'node:http';
import { PROGRESS_CARS } from '../src/content/cars';
import { registerDynamicTrack, verifyAtprotoLapRecord } from '../src/sim/ghostVerifier';
import {
  encodeInputProof,
  InputProofRecorder,
  verifyInputProofDeterministic,
  type InputProofData,
} from '../src/sim/inputProof';
import { RaceSimulation } from '../src/sim/raceState';
import { FIXED_DT, type GhostReplayData } from '../src/sim/types';
import { AtprotoAuthManager, fetchAtUriCustomTrack } from '../src/storage/atprotoAuth';
import { ATPROTO_PROFILE_NSID } from '../src/storage/racerProfile';
import { fetchRacerProfileByDid, LIVERY_PRESETS } from '../src/storage/racerProfileSync';
import { CommunityTrackHub } from '../src/storage/atprotoTracks';
import {
  ATPROTO_TRACK_NSID,
  buildTrackShareUrl,
  decodeTrackCode,
  encodeTrackCode,
  extractTrackTargetFromHash,
  validateAndBuildCustomTrack,
} from '../src/storage/customTracks';
import { TRACK_FORGE_TEMPLATES } from '../src/storage/trackForgeTemplates';
import { encodeGhostCode, GhostRecorder } from '../src/storage/ghostCodec';

function assert(cond: boolean, msg: string): void {
  if (!cond) throw new Error(`ASSERTION FAILED: ${msg}`);
}

async function run(): Promise<void> {
  const t0 = Date.now();
  console.log('=== BLUE SKY CIRCUIT · TRACK FORGE & ATPROTO COMMUNITY TRACK VERIFICATION ===\n');

  // 1. Validate all 6 Starter Templates + full 24-car AI race on every template
  let totalFinished = 0;
  let totalRaced = 0;
  for (const tmpl of TRACK_FORGE_TEMPLATES) {
    const res = validateAndBuildCustomTrack({ ...tmpl.draft, authorHandle: 'forge.bsky.social' });
    assert(res.ok && Boolean(res.track), `Template ${tmpl.id} failed validation: ${res.issues.join('; ')}`);
    const tr = res.track!;
    assert(tr.id.startsWith('ct-'), `Expected ct-* ID, got ${tr.id}`);
    assert(tr.isCustom === true, `Expected isCustom=true on ${tr.id}`);

    const sim = new RaceSimulation({
      track: tr,
      playerSpec: PROGRESS_CARS[0],
      allSpecs: PROGRESS_CARS,
      aiCount: 23,
      difficulty: 'pro',
      raceCc: 200,
      laps: 2,
      manualTransmission: false,
      rngSeed: tr.seed,
    });
    for (let step = 0; step < 120 * 105; step++) {
      sim.step(FIXED_DT, { throttle: 0, brake: 0, steer: 0, drift: false }, { autopilotPlayer: true });
      if (sim.cars.every((c) => c.finished)) break;
    }
    const fin = sim.cars.filter((c) => c.finished).length;
    totalFinished += fin;
    totalRaced += sim.cars.length;
    assert(fin === 24, `Template ${tmpl.id}: only ${fin}/24 AI cars finished!`);
  }
  console.log(
    `[TEMPLATES] ALL ${TRACK_FORGE_TEMPLATES.length}/${TRACK_FORGE_TEMPLATES.length} Track Forge templates valid & raced cleanly (${totalFinished}/${totalRaced} AI finished)`,
  );

  // 2. BSCT1 Share Codec Round-Trip + CRC Tamper & Adversarial Payload Rejection
  const sampleValid = validateAndBuildCustomTrack({
    ...TRACK_FORGE_TEMPLATES[0].draft,
    name: 'LOOP DE FORCE',
    authorHandle: 'mike10010100.com',
  });
  assert(sampleValid.ok && Boolean(sampleValid.track), 'Sample track invalid');
  const forged = sampleValid.track!;
  const code = await encodeTrackCode(forged);
  assert(code.startsWith('BSCT1:'), `Expected BSCT1: prefix, got ${code.slice(0, 12)}`);
  const decoded = await decodeTrackCode(code);
  assert(decoded.id === forged.id, `Content-addressed ID mismatch: ${decoded.id} vs ${forged.id}`);
  assert(decoded.name === 'LOOP DE FORCE', `Name mismatch: ${decoded.name}`);
  assert(decoded.controlPoints.length === forged.controlPoints.length, 'Control point count mismatch');

  // Hash URL extraction for both BSCT1 and AT-URI
  const codeUrl = buildTrackShareUrl(code, 'https://circuit.mike10010100.com/');
  const codeHash = extractTrackTargetFromHash(new URL(codeUrl).hash);
  assert(codeHash?.kind === 'code' && codeHash.value === code, 'Failed parsing #track=BSCT1:... hash');
  const fakeAtUri = `at://did:plc:creator123/${ATPROTO_TRACK_NSID}/3n5forge001`;
  const uriUrl = buildTrackShareUrl(fakeAtUri, 'https://circuit.mike10010100.com/');
  const uriHash = extractTrackTargetFromHash(new URL(uriUrl).hash);
  assert(uriHash?.kind === 'aturi' && uriHash.value === fakeAtUri, 'Failed parsing #track=at://... hash');

  // Tampered CRC must fail
  const tampered = code.slice(0, -3) + (code.endsWith('AAA') ? 'BBB' : 'AAA');
  let tamperRejected = false;
  try {
    await decodeTrackCode(tampered);
  } catch {
    tamperRejected = true;
  }
  assert(tamperRejected, 'Tampered BSCT1 track code was not rejected!');

  // Adversarial malformed tracks must ALL be rejected
  const badDrafts = [
    { name: 'TOO FEW', controlPoints: [{ x: 0, y: 0, z: 0 }, { x: 100, y: 0, z: 0 }] },
    {
      name: 'NAN BOMB',
      controlPoints: TRACK_FORGE_TEMPLATES[0].draft.controlPoints.map((p, i) => (i === 2 ? { ...p, x: NaN } : p)),
    },
    {
      name: 'OUT OF BOUNDS',
      controlPoints: TRACK_FORGE_TEMPLATES[0].draft.controlPoints.map((p, i) => (i === 1 ? { ...p, x: 99_999 } : p)),
    },
    {
      name: 'PRETZEL SELF-OVERLAP',
      controlPoints: [
        { x: 0, y: 0, z: 120, width: 22, bank: 0 },
        { x: 0, y: 0, z: -120, width: 22, bank: 0 },
        { x: 180, y: 0, z: -120, width: 22, bank: 0 },
        { x: -180, y: 0, z: 120, width: 22, bank: 0 },
        { x: -180, y: 0, z: -120, width: 22, bank: 0 },
        { x: 180, y: 0, z: 120, width: 22, bank: 0 },
      ],
    },
    {
      name: 'TOO SHORT',
      controlPoints: [
        { x: 0, y: 0, z: 40 },
        { x: 40, y: 0, z: 40 },
        { x: 60, y: 0, z: 0 },
        { x: 40, y: 0, z: -40 },
        { x: 0, y: 0, z: -40 },
        { x: -20, y: 0, z: 0 },
      ],
    },
  ];
  for (const bad of badDrafts) {
    const r = validateAndBuildCustomTrack(bad);
    assert(!r.ok, `Malicious draft "${bad.name}" should have been rejected!`);
  }
  console.log(
    `[CODEC]     BSCT1 round-trip OK (${code.length} chars, id=${forged.id}) | CRC tamper & 5 adversarial drafts rejected`,
  );

  // 3. Full 120 Hz BSC2 Cryptographic Replay Proof + Kinematic Verifier on Forged Custom Track
  registerDynamicTrack(forged);
  const spec = PROGRESS_CARS[0];
  const taSim = new RaceSimulation({
    track: forged,
    playerSpec: spec,
    allSpecs: PROGRESS_CARS,
    aiCount: 0,
    difficulty: 'ace',
    laps: 99,
    manualTransmission: false,
    timeAttack: true,
    rngSeed: forged.seed,
  });
  const proofRec = new InputProofRecorder(forged.id, spec.id, 'forge-tester.bsky.social', false);
  const ghostRec = new GhostRecorder(forged.id, spec.id, 'forge-tester.bsky.social');
  let doneGhost: GhostReplayData | null = null;
  let doneProof: InputProofData | null = null;

  for (let step = 0; step < 120 * 75 && (!doneGhost || !doneProof); step++) {
    taSim.step(
      FIXED_DT,
      { throttle: 0, brake: 0, steer: 0, drift: false },
      {
        autopilotPlayer: true,
        onFixedStep: () => {
          if (taSim.phase !== 'racing') return;
          const p = taSim.playerCar;
          if (taSim.lastTimeAttackTick) {
            const mp = proofRec.recordTick(taSim.lastTimeAttackTick, p);
            if (mp && !doneProof) doneProof = mp;
          }
          const mg = ghostRec.recordStep(p, FIXED_DT);
          if (mg && !doneGhost) doneGhost = mg;
        },
      },
    );
  }
  if (!doneGhost || !doneProof) {
    throw new Error('Forged custom track failed to complete solo Time Attack lap!');
  }
  const gData = doneGhost as GhostReplayData;
  const pData = doneProof as InputProofData;
  const gCode = await encodeGhostCode(gData);
  const kinRes = await verifyAtprotoLapRecord({
    trackId: forged.id,
    carId: spec.id,
    lapMs: gData.lapMs,
    sectorMs: gData.sectorMs,
    simVersion: gData.simVersion,
    ghostCode: gCode,
  });
  assert(kinRes.ok, `Custom track kinematic verifier failed: ${kinRes.reason}`);
  const bsc2Code = await encodeInputProof(pData);
  const bsc2Res = await verifyInputProofDeterministic(bsc2Code, {
    trackId: forged.id,
    carId: spec.id,
    lapMs: pData.lapMs,
    simVersion: pData.simVersion,
    proofHash: pData.proofHash,
  });
  assert(
    Boolean(bsc2Res.ok && bsc2Res.exactStateMatch),
    `Custom track BSC2 proof failed: ok=${bsc2Res.ok} exact=${bsc2Res.exactStateMatch} reason=${bsc2Res.reason}`,
  );
  console.log(
    `[PROOF]     Custom Track 120 Hz BSC2 + Kinematic OK on ${forged.id}: lap=${(gData.lapMs / 1000).toFixed(2)}s exactStateMatch=true`,
  );

  // 4. Local Mock ATProto Sovereign PDS + Relay Community Discovery Round-Trip
  const storedRecords = new Map<string, { uri: string; cid: string; value: Record<string, unknown> }>();
  const creatorDid = 'did:plc:forgetester001';
  const rogueDid = 'did:plc:roguetrack002';

  // Seed rogue PDS with an invalid/malicious track record to ensure CommunityTrackHub strictly filters it!
  storedRecords.set(`${rogueDid}/bad001`, {
    uri: `at://${rogueDid}/${ATPROTO_TRACK_NSID}/bad001`,
    cid: 'bafyrogue001',
    value: {
      $type: ATPROTO_TRACK_NSID,
      name: 'MALICIOUS PRETZEL',
      controlPoints: [{ x: 0, y: 0, z: 0 }, { x: 1, y: 0, z: 1 }],
    },
  });

  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url ?? '/', 'http://127.0.0.1');
    const json = (status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json', 'access-control-allow-origin': '*' });
      res.end(JSON.stringify(body));
    };

    if (u.pathname === '/xrpc/com.atproto.identity.resolveHandle') {
      return json(200, { did: creatorDid });
    }
    if (u.pathname === '/xrpc/com.atproto.server.createSession' && req.method === 'POST') {
      return json(200, {
        did: creatorDid,
        handle: 'forger.bsky.social',
        accessJwt: 'mock-access-jwt',
        refreshJwt: 'mock-refresh-jwt',
      });
    }
    if (u.pathname === '/xrpc/com.atproto.repo.createRecord' && req.method === 'POST') {
      const chunks: Buffer[] = [];
      for await (const ch of req) chunks.push(ch as Buffer);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
        repo: string;
        collection: string;
        record: Record<string, unknown>;
      };
      const rkey = `3n5tr${Date.now().toString(36)}`;
      const uri = `at://${body.repo}/${body.collection}/${rkey}`;
      const cid = `bafytrack${rkey}`;
      storedRecords.set(`${body.repo}/${body.collection}/${rkey}`, { uri, cid, value: body.record });
      return json(200, { uri, cid });
    }
    if (u.pathname === '/xrpc/com.atproto.repo.putRecord' && req.method === 'POST') {
      const chunks: Buffer[] = [];
      for await (const ch of req) chunks.push(ch as Buffer);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
        repo: string;
        collection: string;
        rkey: string;
        record: Record<string, unknown>;
      };
      const uri = `at://${body.repo}/${body.collection}/${body.rkey}`;
      const cid = `bafyprof${Date.now().toString(36)}`;
      storedRecords.set(`${body.repo}/${body.collection}/${body.rkey}`, { uri, cid, value: body.record });
      return json(200, { uri, cid });
    }
    if (u.pathname === '/xrpc/com.atproto.sync.listReposByCollection') {
      return json(200, { repos: [{ did: creatorDid }, { did: rogueDid }] });
    }
    if (u.pathname === '/xrpc/com.atproto.repo.listRecords') {
      const repo = u.searchParams.get('repo') ?? '';
      const col = u.searchParams.get('collection') ?? '';
      const prefix = col ? `at://${repo}/${col}/` : `at://${repo}/`;
      const recs = Array.from(storedRecords.values()).filter((r) => r.uri.startsWith(prefix));
      return json(200, { records: recs });
    }
    if (u.pathname === '/xrpc/com.atproto.repo.getRecord') {
      const repo = u.searchParams.get('repo') ?? '';
      const col = u.searchParams.get('collection') ?? '';
      const rkey = u.searchParams.get('rkey') ?? '';
      const rec =
        storedRecords.get(`${repo}/${col}/${rkey}`) ?? storedRecords.get(`${repo}/${rkey}`);
      return rec ? json(200, rec) : json(404, { error: 'RecordNotFound' });
    }
    if (u.pathname.startsWith('/did:plc:')) {
      const did = u.pathname.slice(1);
      const addr = server.address() as { port: number };
      return json(200, {
        id: did,
        alsoKnownAs: [`at://${did === creatorDid ? 'forger.bsky.social' : 'rogue.bsky.social'}`],
        service: [{ id: '#atproto_pds', type: 'AtprotoPersonalDataServer', serviceEndpoint: `http://127.0.0.1:${addr.port}` }],
      });
    }
    if (u.pathname === '/xrpc/app.bsky.actor.getProfile') {
      return json(200, { did: creatorDid, handle: 'forger.bsky.social', displayName: 'Forge Creator' });
    }
    if (u.pathname === '/xrpc/app.bsky.graph.getFollows') {
      return json(200, { follows: [] });
    }
    return json(404, { error: 'NotFound' });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  const mockBase = `http://127.0.0.1:${port}`;

  try {
    const endpoints = {
      relayUrl: mockBase,
      plcDirectoryUrl: mockBase,
      publicAppViewUrl: mockBase,
      pdsOverrideUrl: mockBase,
    };
    const auth = new AtprotoAuthManager(endpoints);
    // Inject local mock app-password session pointing strictly to 127.0.0.1 mock PDS (zero live network calls!)
    (auth as unknown as { sessionInfo: unknown; appPassSession: unknown }).sessionInfo = {
      did: creatorDid,
      handle: 'forger.bsky.social',
      pdsUrl: mockBase,
      authMethod: 'app-password',
    };
    (auth as unknown as { appPassSession: unknown }).appPassSession = {
      did: creatorDid,
      handle: 'forger.bsky.social',
      pdsUrl: mockBase,
      accessJwt: 'mock-access-jwt',
      refreshJwt: 'mock-refresh-jwt',
    };

    const hub = new CommunityTrackHub(auth, endpoints);
    const pub = await hub.publishTrackToPds(forged);
    assert(pub.uri.startsWith(`at://${creatorDid}/${ATPROTO_TRACK_NSID}/`), `Unexpected PDS URI: ${pub.uri}`);

    // Direct AT-URI fetch + validation
    const fetched = await fetchAtUriCustomTrack(pub.uri, endpoints);
    assert(fetched.id === forged.id && fetched.name === forged.name, 'Fetched AT-URI track did not match published track');
    assert(fetched.authorDid === creatorDid, `Unexpected author DID: ${fetched.authorDid}`);

    // Relay community discovery from a fresh anonymous client hub (must discover valid track & drop rogue track!)
    const guestAuth = new AtprotoAuthManager(endpoints);
    const guestHub = new CommunityTrackHub(guestAuth, endpoints);
    const syncRes = await guestHub.syncCommunityTracks(10);
    assert(syncRes.communityCount === 1, `Expected exactly 1 valid community track (rogue filtered), got ${syncRes.communityCount}`);
    const discovered = guestHub.getAllCustomTracks().find((t) => t.id === forged.id);
    assert(Boolean(discovered && discovered.atUri === pub.uri), 'Guest Relay discovery did not find published track');

    console.log(
      `[ATPROTO]   Sovereign PDS Publish -> AT-URI Fetch -> Relay Community Discovery OK (${pub.uri}; rogue malicious track rejected!)`,
    );

    // 5. Sovereign ATProto Racer Profile & Custom Livery PDS round-trip (`com.mike10010100.blueskycircuit.profile/self`)
    const preset = LIVERY_PRESETS[2];
    const savedProfile = await auth.saveRacerProfile({
      version: 1,
      raceNumber: 94,
      tagline: 'Neo-Tokyo Works',
      favoriteCarId: 'vectra-f94',
      customLiveries: {
        'vectra-f94': {
          primary: preset.primary,
          secondary: preset.secondary,
          accent: preset.accent,
          raceNumber: 94,
        },
      },
      updatedAt: new Date().toISOString(),
    });
    assert(
      savedProfile.uri === `at://${creatorDid}/${ATPROTO_PROFILE_NSID}/self`,
      `Unexpected profile URI: ${savedProfile.uri}`,
    );
    const loadedProfile = await fetchRacerProfileByDid(creatorDid, endpoints);
    assert(loadedProfile !== null, 'Failed fetching racer profile back from PDS');
    assert(loadedProfile!.raceNumber === 94, `Expected raceNumber 94, got ${loadedProfile!.raceNumber}`);
    assert(loadedProfile!.tagline === 'Neo-Tokyo Works', `Unexpected tagline: ${loadedProfile!.tagline}`);
    assert(
      loadedProfile!.customLiveries['vectra-f94']?.primary === preset.primary,
      'Custom livery primary hex did not round-trip through PDS',
    );
    console.log(`[PROFILE]   Sovereign PDS Racer Profile & Livery Round-Trip OK (${savedProfile.uri})`);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  console.log(`\nALL TRACK FORGE VERIFICATION CHECKS PASSED in ${((Date.now() - t0) / 1000).toFixed(1)}s!`);
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
