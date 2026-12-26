import { ALL_CARS, PROGRESS_CARS } from '../src/content/cars';
import { ALL_TRACKS, getTracksForCup, TRACK_CUPS, TRACK_THEMES } from '../src/content/tracks';
import { verifyAtprotoLapRecord } from '../src/sim/ghostVerifier';
import {
  encodeInputProof,
  InputProofRecorder,
  verifyInputProofDeterministic,
  type InputProofData,
} from '../src/sim/inputProof';
import { encodeGhostCode, GhostRecorder } from '../src/storage/ghostCodec';
import type { GhostReplayData } from '../src/sim/types';
import { computeCarHaptics, createHapticSlotMemory } from '../src/input/haptics';
import {
  buildDualSenseTriggerReport,
  computeDualSenseCrc32,
  computeDualSenseTriggerEffects,
  detectDualSenseTransport,
  DS5_FLAG0_COMPATIBLE_VIBRATION,
  DS5_FLAG0_HAPTICS_SELECT,
  DS5_FLAG0_TRIGGERS_ONLY,
  DS5_FLAG2_COMPATIBLE_VIBRATION2,
  DUALSENSE_BT_CRC_SEED,
  DUALSENSE_BT_OUTPUT_PAYLOAD_SIZE,
  DUALSENSE_BT_OUTPUT_REPORT_ID,
  DUALSENSE_BT_OUTPUT_TAG,
  DUALSENSE_USB_OUTPUT_PAYLOAD_SIZE,
  DUALSENSE_USB_OUTPUT_REPORT_ID,
  encodeTriggerOff,
  encodeTriggerSlopeFeedback,
  encodeTriggerVibration,
  encodeTriggerWeapon,
  mapDualSenseVcaMotor,
  TRIGGER_MODE_FEEDBACK,
  TRIGGER_MODE_OFF,
  TRIGGER_MODE_VIBRATION,
  TRIGGER_MODE_WEAPON,
} from '../src/input/dualsenseTriggers';
import { RaceSimulation } from '../src/sim/raceState';
import { TrackSpline } from '../src/sim/spline';
import { applyRaceCcToSpec, RACE_CC_LIST } from '../src/sim/surface';
import { FIXED_DT, type CarClass, type ChassisArchetype } from '../src/sim/types';
import {
  applyRaceProgression,
  createChampionshipSession,
  createDefaultSaveData,
  finalizeChampionshipCup,
  recordChampionshipRound,
} from '../src/storage/saveData';

function assert(cond: boolean, msg: string): void {
  if (!cond) {
    throw new Error(`ASSERTION FAILED: ${msg}`);
  }
}

async function run(): Promise<void> {
  const t0 = Date.now();
  console.log('=== BLUE SKY CIRCUIT · FULL FLEET VERIFICATION (54 TRACKS × 12 FLAGSHIPS × STUNT ENGINE × HAPTICS) ===\n');

  // 1. Catalog integrity invariants
  assert(TRACK_CUPS.length === 9, `Expected 9 cups (8 regional + Hyper Stunt), got ${TRACK_CUPS.length}`);
  assert(ALL_TRACKS.length === 54, `Expected 54 tracks (48 classic + 6 Hyper Stunt), got ${ALL_TRACKS.length}`);
  assert(PROGRESS_CARS.length === 12, `Expected 12 curated flagship machines, got ${PROGRESS_CARS.length}`);
  assert(ALL_CARS.length === 12, `Expected 12 total curated cars, got ${ALL_CARS.length}`);

  const trackIds = new Set<string>();
  const trackNames = new Set<string>();
  for (const cup of TRACK_CUPS) {
    assert(Boolean(TRACK_THEMES[cup.theme]), `Cup ${cup.id} references missing theme ${cup.theme}`);
    const cupTracks = getTracksForCup(cup.id);
    assert(cupTracks.length === 6, `Cup ${cup.id} expected 6 tracks, got ${cupTracks.length}`);
  }
  for (const tr of ALL_TRACKS) {
    assert(!trackIds.has(tr.id), `Duplicate track id: ${tr.id}`);
    assert(!trackNames.has(tr.name), `Duplicate track name: ${tr.name}`);
    assert(Boolean(TRACK_THEMES[tr.theme]), `Track ${tr.id} references unknown theme ${tr.theme}`);
    trackIds.add(tr.id);
    trackNames.add(tr.name);
  }

  const carIds = new Set<string>();
  const carNames = new Set<string>();
  const archetypes = new Set<ChassisArchetype>();
  const classCounts: Record<CarClass, number> = { D: 0, C: 0, B: 0, A: 0 };
  for (const pc of PROGRESS_CARS) {
    archetypes.add(pc.archetype);
    classCounts[pc.carClass]++;
    assert(pc.isProgressChassis === true, `Progress car ${pc.id} missing isProgressChassis=true`);
  }
  assert(archetypes.size === 12, `Expected 12 unique chassis archetypes, got ${archetypes.size}`);
  assert(
    classCounts.D === 3 && classCounts.C === 3 && classCounts.B === 3 && classCounts.A === 3,
    `Expected 3 flagship cars per style D/C/B/A, got ${JSON.stringify(classCounts)}`,
  );
  for (const car of ALL_CARS) {
    assert(!carIds.has(car.id), `Duplicate car id: ${car.id}`);
    assert(!carNames.has(car.name), `Duplicate car name: ${car.name}`);
    carIds.add(car.id);
    carNames.add(car.name);
  }
  console.log(
    `[CATALOG] OK: ${TRACK_CUPS.length} cups × 6 = ${ALL_TRACKS.length} unique tracks | ` +
      `${PROGRESS_CARS.length} unique chassis archetypes -> ${ALL_CARS.length} unique car specs\n`,
  );

  // 2. Validate spline geometry across ALL 48 tracks
  const geomFailures: string[] = [];
  let minLen = Infinity;
  let maxLen = 0;
  let peakCurv = 0;
  let peakSlope = 0;
  for (const tr of ALL_TRACKS) {
    const spline = new TrackSpline(tr);
    const geom = spline.validateGeometry(10.0);
    minLen = Math.min(minLen, spline.totalLength);
    maxLen = Math.max(maxLen, spline.totalLength);
    peakCurv = Math.max(peakCurv, geom.maxCurvature);
    peakSlope = Math.max(peakSlope, geom.maxSlope);
    if (!geom.valid) {
      geomFailures.push(`${tr.id}: ${geom.issues.join('; ')}`);
    }
    if (spline.totalLength < 1100 || spline.totalLength > 6500) {
      geomFailures.push(`${tr.id}: length ${spline.totalLength.toFixed(1)}m out of bounds`);
    }
  }
  if (geomFailures.length > 0) {
    throw new Error(`Geometry validation failed on ${geomFailures.length} tracks:\n  - ${geomFailures.join('\n  - ')}`);
  }
  console.log(
    `[GEOM]    ALL ${ALL_TRACKS.length}/${ALL_TRACKS.length} tracks valid! length=[${minLen.toFixed(0)}m..${maxLen.toFixed(0)}m], ` +
      `maxCurv=${peakCurv.toFixed(4)}, maxSlope=${(peakSlope * 100).toFixed(1)}%\n`,
  );

  // 3. Full 24-car 2-lap AI races across ALL 48 wild tracks (verifies zero stuck cars, zero escapes, zero NaNs, & par calibration)
  const raceFailures: string[] = [];
  const parWarnings: string[] = [];
  let totalCarsFinished = 0;
  let totalCarsRaced = 0;
  let worstWobble = 0;

  for (let tIdx = 0; tIdx < ALL_TRACKS.length; tIdx++) {
    const track = ALL_TRACKS[tIdx];
    const spec = PROGRESS_CARS[tIdx % PROGRESS_CARS.length];
    const sim = new RaceSimulation({
      track,
      playerSpec: spec,
      allSpecs: PROGRESS_CARS,
      aiCount: 23,
      difficulty: 'pro',
      raceCc: 200,
      laps: 2,
      manualTransmission: false,
      rngSeed: 2000 + tIdx,
    });

    const prevSteerSign = sim.cars.map(() => 0);
    let totalSignFlips = 0;
    let sampledCarSeconds = 0;

    const maxSimSeconds = 210;
    const totalTicks = Math.ceil(maxSimSeconds / FIXED_DT);
    for (let tick = 0; tick < totalTicks; tick++) {
      sim.step(
        FIXED_DT,
        { throttle: 0, brake: 0, steer: 0, drift: false },
        { autopilotPlayer: true },
      );

      if (sim.phase === 'racing' && tick % 12 === 0 && sim.raceTimeSec > 4.0) {
        for (let i = 0; i < sim.cars.length; i++) {
          const c = sim.cars[i];
          if (c.finished) continue;
          const sgn = Math.abs(c.aiLastSteer) > 0.12 ? Math.sign(c.aiLastSteer) : 0;
          if (sgn !== 0 && prevSteerSign[i] !== 0 && sgn !== prevSteerSign[i]) {
            totalSignFlips++;
          }
          if (sgn !== 0) prevSteerSign[i] = sgn;
          sampledCarSeconds += 0.1;
        }
      }

      if (tick % 120 === 0) {
        for (const c of sim.cars) {
          if (
            !Number.isFinite(c.s) ||
            !Number.isFinite(c.d) ||
            !Number.isFinite(c.speed) ||
            !Number.isFinite(c.worldPos.x)
          ) {
            raceFailures.push(`${track.id}: NaN on ${c.id} at t=${sim.raceTimeSec.toFixed(1)}s`);
            break;
          }
          const maxWall = sim.spline.sampleAtS(c.s).halfWidth + track.wallOffset + 1.5;
          if (Math.abs(c.d) > maxWall) {
            raceFailures.push(`${track.id}: ${c.id} escaped wall |d|=${Math.abs(c.d).toFixed(2)} > ${maxWall.toFixed(2)}`);
            break;
          }
        }
      }

      if (sim.cars.every((c) => c.finished)) break;
    }

    const finished = sim.cars.filter((c) => c.finished).length;
    totalCarsFinished += finished;
    totalCarsRaced += sim.cars.length;
    const winner = sim.getStandings()[0];
    const bestMs = winner.bestLapMs ?? 0;
    const flipsPerSec = totalSignFlips / Math.max(1, sampledCarSeconds);
    worstWobble = Math.max(worstWobble, flipsPerSec);

    if (finished < sim.cars.length) {
      const stuck = sim.cars
        .filter((c) => !c.finished)
        .map((c) => `${c.id}@s=${c.s.toFixed(0)},v=${c.speed.toFixed(1)},psi=${(c.psi * 57.3).toFixed(0)}deg`)
        .slice(0, 4);
      raceFailures.push(`${track.id}: only ${finished}/${sim.cars.length} finished (stuck: ${stuck.join(', ')})`);
    }
    if (flipsPerSec >= 0.85) {
      raceFailures.push(`${track.id}: wobble too high (${flipsPerSec.toFixed(2)} flips/s)`);
    }

    // Check Gold Par sanity (actual Class A Pro winner lap should sit near parTimesMs.gold within [-28%, +35%])
    const ratio = bestMs / track.parTimesMs.gold;
    if (ratio < 0.72 || ratio > 1.35) {
      parWarnings.push(
        `${track.id}: AI best ${(bestMs / 1000).toFixed(2)}s vs Gold Par ${(track.parTimesMs.gold / 1000).toFixed(2)}s (ratio=${ratio.toFixed(2)})`,
      );
    }

    if ((tIdx + 1) % 6 === 0) {
      const cupName = TRACK_CUPS[Math.floor(tIdx / 6)].name;
      console.log(
        `[CUP ${(tIdx + 1) / 6}/${TRACK_CUPS.length}] ${cupName}: 6/6 tracks completed | last=${track.name} (${finished}/24, best=${(bestMs / 1000).toFixed(2)}s, gold=${(track.parTimesMs.gold / 1000).toFixed(2)}s, wobble=${flipsPerSec.toFixed(2)})`,
      );
    }
  }

  if (parWarnings.length > 0) {
    console.log(`\n[PAR AUDIT] ${parWarnings.length} tracks with par deviation outside [0.72..1.35]:`);
    for (const w of parWarnings) console.log(`  ! ${w}`);
  }
  if (raceFailures.length > 0) {
    throw new Error(`48-track fleet race verification had ${raceFailures.length} failures:\n  - ${raceFailures.join('\n  - ')}`);
  }
  console.log(
    `\n[FLEET]   ALL ${ALL_TRACKS.length}/${ALL_TRACKS.length} TRACKS PASSED! ${totalCarsFinished}/${totalCarsRaced} AI cars finished | worstWobble=${worstWobble.toFixed(2)} flips/s\n`,
  );

  // 4. Verify ALL 12 Flagship Chassis physics contracts, balanced parity (no car gets smoked!), Race CC 100..300 scaling, & crest jump airtime
  let minBaseTop = Infinity;
  let maxBaseTop = 0;
  for (const spec of PROGRESS_CARS) {
    minBaseTop = Math.min(minBaseTop, spec.topSpeed);
    maxBaseTop = Math.max(maxBaseTop, spec.topSpeed);
    const sim = new RaceSimulation({
      track: ALL_TRACKS[0],
      playerSpec: spec,
      allSpecs: PROGRESS_CARS,
      aiCount: 0,
      difficulty: 'pro',
      raceCc: 200,
      laps: 3,
      manualTransmission: false,
    });
    sim.phase = 'racing';
    sim.countdownSec = 0;

    // 4.0s straight acceleration
    for (let i = 0; i < Math.ceil(4.0 / FIXED_DT); i++) {
      sim.step(FIXED_DT, { throttle: 1, brake: 0, steer: 0, drift: false });
    }
    const speed4s = sim.playerCar.speed;
    assert(speed4s > 55, `${spec.id} (${spec.archetype}) failed to accelerate at 200CC (${speed4s.toFixed(1)} m/s)`);

    // 2D lateral momentum & drift + exit boost check on Riviera Turn 1 (s=290)
    sim.playerCar.s = 290;
    sim.playerCar.d = -5.5;
    sim.playerCar.psi = 0;
    sim.playerCar.vLong = Math.min(68, sim.playerCar.spec.topSpeed * 0.85);
    sim.playerCar.vLat = 0;
    sim.playerCar.speed = sim.playerCar.vLong;
    sim.playerCar.yawVel = 0;
    let peakVLat = 0;
    let sawDrift = false;
    for (let i = 0; i < Math.ceil(0.8 / FIXED_DT); i++) {
      sim.step(FIXED_DT, { throttle: 1, brake: 0, steer: -0.7, drift: true });
      peakVLat = Math.max(peakVLat, Math.abs(sim.playerCar.vLat));
      if (sim.playerCar.isDrifting) sawDrift = true;
    }
    for (let i = 0; i < Math.ceil(0.3 / FIXED_DT); i++) {
      sim.step(FIXED_DT, { throttle: 1, brake: 0, steer: 0.25, drift: false });
      if (sim.playerCar.boostTimer > 0.2) break;
    }
    assert(sawDrift, `${spec.id} (${spec.archetype}) failed to drift`);
    assert(peakVLat > 1.8, `${spec.id} (${spec.archetype}) lacked 2D lateral slip (${peakVLat.toFixed(2)})`);
    assert(sim.playerCar.boostTimer > 0.2, `${spec.id} (${spec.archetype}) failed to trigger drift exit boost`);
  }

  assert(
    maxBaseTop / minBaseTop <= 1.08,
    `Balanced flagship garage violated: max=${maxBaseTop} vs min=${minBaseTop} (ratio ${(maxBaseTop / minBaseTop).toFixed(3)})`,
  );

  // Verify Race CC scaling monotonically across 100CC -> 150CC -> 200CC -> 300CC on the SAME machine
  const kaze = PROGRESS_CARS.find((c) => c.id === 'kaze-kei')!;
  const ccTops = RACE_CC_LIST.map((cc) => applyRaceCcToSpec(kaze, cc).topSpeed);
  assert(
    ccTops[0] < ccTops[1] && ccTops[1] < ccTops[2] && ccTops[2] < ccTops[3] && ccTops[3] > ccTops[0] * 1.5,
    `Race CC speed progression invalid: ${ccTops.join(' -> ')}`,
  );

  // Verify wild crest jump airtime on Edelweiss Crest Rollercoaster at 200CC!
  const coasterTrack = ALL_TRACKS.find((t) => t.id === 'edelweiss-crest')!;
  const airSim = new RaceSimulation({
    track: coasterTrack,
    playerSpec: PROGRESS_CARS[0],
    allSpecs: PROGRESS_CARS,
    aiCount: 0,
    difficulty: 'ace',
    raceCc: 200,
    laps: 1,
    manualTransmission: false,
    rngSeed: 42,
  });
  airSim.phase = 'racing';
  let peakAirY = 0;
  for (let i = 0; i < 60 * 120 && airSim.playerCar.lap < 2; i++) {
    airSim.step(FIXED_DT, { throttle: 1, brake: 0, steer: 0, drift: false }, { autopilotPlayer: true });
    if (airSim.playerCar.yOffset > peakAirY) peakAirY = airSim.playerCar.yOffset;
  }
  assert(peakAirY >= 0.35, `Expected real crest jump airtime on Edelweiss Crest (>= 0.35m), got ${peakAirY.toFixed(2)}m`);

  console.log(
    `[CHASSIS] ALL 12/12 balanced flagship builds passed! Base band=[${(minBaseTop * 3.6).toFixed(0)}..${(maxBaseTop * 3.6).toFixed(0)}] km/h | ` +
      `Race CC (${kaze.name}): ${ccTops.map((v, i) => `${RACE_CC_LIST[i]}CC=${(v * 3.6).toFixed(0)}`).join(', ')} km/h | Crest air=${peakAirY.toFixed(2)}m`,
  );

  // 5. PS5 DualSense Haptics Engine behavioral contract verification
  {
    const sim = new RaceSimulation({
      track: ALL_TRACKS[0],
      playerSpec: PROGRESS_CARS[0],
      allSpecs: PROGRESS_CARS,
      aiCount: 0,
      difficulty: 'pro',
      laps: 3,
      manualTransmission: false,
    });
    const car = sim.playerCar;
    const hSettings = { hapticsEnabled: true, hapticsIntensity: 1.0 };
    const mem = createHapticSlotMemory();

    // 5a. Smooth flat straight tarmac cruise -> completely quiet (zero mush!)
    car.speed = 60;
    car.gear = 4;
    mem.lastGear = 4;
    car.onCurb = false;
    car.offTrack = false;
    car.tireSlip = 0.08;
    car.isDrifting = false;
    car.boostTimer = 0;
    car.braking = false;
    car.draftAmount = 0;
    car.spinFactor = 0;
    car.wallScraping = 0;
    car.collisionImpulse = 0;
    car.normalLoad = 1.0;
    car.yOffset = 0;
    const quiet = computeCarHaptics(car, mem, hSettings, 1000, false);
    assert(
      quiet.strong === 0 && quiet.weak === 0 && quiet.leftTrigger === 0 && quiet.rightTrigger === 0,
      `Smooth straight tarmac should have 0 haptics, got ${JSON.stringify(quiet)}`,
    );

    // 5b. Speed-phased sawtooth curb pulse (ridge at s=1.375m -> strong > 0.35; trough at s=4.125m -> 0)
    car.onCurb = true;
    car.s = 1.375;
    const curbPeak = computeCarHaptics(car, mem, hSettings, 1050, false);
    car.s = 4.125;
    const curbTrough = computeCarHaptics(car, mem, hSettings, 1080, false);
    assert(
      curbPeak.strong > 0.35 && curbTrough.strong === 0,
      `Curb phase pulse failed: peak=${curbPeak.strong.toFixed(2)}, trough=${curbTrough.strong.toFixed(2)}`,
    );
    car.onCurb = false;

    // 5c. Progressive tire-slip scrub warning ramps monotonically on right motor
    car.tireSlip = 0.45;
    const slipLow = computeCarHaptics(car, mem, hSettings, 1120, false);
    car.tireSlip = 0.88;
    const slipHigh = computeCarHaptics(car, mem, hSettings, 1160, false);
    assert(
      slipLow.weak > 0.05 && slipHigh.weak > slipLow.weak + 0.15,
      `Tire slip haptics did not ramp cleanly: low=${slipLow.weak.toFixed(2)}, high=${slipHigh.weak.toFixed(2)}`,
    );
    car.tireSlip = 0.05;

    // 5d. Discrete gear-shift kick triggers highPriority punch
    car.gear = 5;
    const shiftFrame = computeCarHaptics(car, mem, hSettings, 1200, false);
    assert(
      shiftFrame.highPriority && shiftFrame.strong > 0.3,
      `Upshift kick missing: ${JSON.stringify(shiftFrame)}`,
    );

    // 5e. Jump touchdown compression thump
    car.yOffset = 0.85;
    computeCarHaptics(car, mem, hSettings, 1300, false);
    car.yOffset = 0.0;
    const landFrame = computeCarHaptics(car, mem, hSettings, 1340, false);
    assert(
      landFrame.highPriority && landFrame.strong > 0.45,
      `Jump landing thump missing: ${JSON.stringify(landFrame)}`,
    );

    // 5f. Hard braking ABS leftTrigger + Boost rightTrigger + PIT/Collision punch
    car.braking = true;
    car.longG = -1.6;
    const brakeFrame = computeCarHaptics(car, mem, hSettings, 1500, false);
    assert(brakeFrame.leftTrigger > 0.2, `Expected ABS leftTrigger output, got ${brakeFrame.leftTrigger}`);
    car.braking = false;
    car.longG = 0;

    car.boostTimer = 0.8;
    const boostFrame = computeCarHaptics(car, mem, hSettings, 1550, false);
    assert(boostFrame.rightTrigger > 0.4, `Expected boost rightTrigger output, got ${boostFrame.rightTrigger}`);
    car.boostTimer = 0;

    car.collisionImpulse = 0.9;
    const hitFrame = computeCarHaptics(car, mem, hSettings, 1600, false);
    assert(hitFrame.highPriority && hitFrame.strong > 0.85, `Expected heavy collision punch, got ${JSON.stringify(hitFrame)}`);

    // 5g. Pause & Disabled strict zero-out contract
    const pausedFrame = computeCarHaptics(car, mem, hSettings, 1620, true);
    const disabledFrame = computeCarHaptics(car, mem, { hapticsEnabled: false, hapticsIntensity: 1.0 }, 1640, false);
    assert(
      pausedFrame.strong === 0 && pausedFrame.weak === 0 && disabledFrame.strong === 0 && disabledFrame.weak === 0,
      'Haptics failed to zero out when paused or disabled!',
    );

    console.log(
      `[HAPTICS] DualSense contract OK: quiet=0, curbPeak=${curbPeak.strong.toFixed(2)}/0, ` +
        `slip=${slipLow.weak.toFixed(2)}->${slipHigh.weak.toFixed(2)}, shift=${shiftFrame.strong.toFixed(2)}, ` +
        `landing=${landFrame.strong.toFixed(2)}, ABS-L2=${brakeFrame.leftTrigger.toFixed(2)}, Boost-R2=${boostFrame.rightTrigger.toFixed(2)}, hit=${hitFrame.strong.toFixed(2)}`,
    );

    // 5h. PS5 DualSense WebHID Adaptive Triggers + Enhanced V2 VCA Body Rumble (USB 0x02 + BT 0x31 + CRC32)
    const offBlk = encodeTriggerOff();
    assert(offBlk.length === 11 && offBlk[0] === TRIGGER_MODE_OFF, 'Trigger Off must be 11 bytes starting with 0x05');

    const slopeBlk = encodeTriggerSlopeFeedback(1, 8, 1, 8);
    assert(slopeBlk[0] === TRIGGER_MODE_FEEDBACK, 'SlopeFeedback must use mode 0x21');
    assert(slopeBlk[1] === 0xfe && slopeBlk[2] === 0x03, `Expected activeZones 0x03FE (zones 1..9), got 0x${((slopeBlk[2] << 8) | slopeBlk[1]).toString(16)}`);

    const vibBlk = encodeTriggerVibration(2, 5, 28);
    assert(vibBlk[0] === TRIGGER_MODE_VIBRATION && vibBlk[9] === 28, `Vibration must put frequency 28 Hz at byte +9, got mode=0x${vibBlk[0].toString(16)} freq=${vibBlk[9]}`);

    const weapBlk = encodeTriggerWeapon(3, 6, 6);
    assert(weapBlk[0] === TRIGGER_MODE_WEAPON && weapBlk[1] === ((1 << 3) | (1 << 6)) && weapBlk[3] === 5, 'Weapon detent encoding mismatch');

    // USB 0x02 unified packet with V2 Enhanced VCA Rumble (Linux hid-playstation.c / SDL3 verified offsets!)
    const usbV2Pkt = buildDualSenseTriggerReport('usb', slopeBlk, slopeBlk, 3, { left: 210, right: 145, useV2: true });
    assert(usbV2Pkt.reportId === DUALSENSE_USB_OUTPUT_REPORT_ID, 'USB reportId must be 0x02');
    assert(usbV2Pkt.data.length === DUALSENSE_USB_OUTPUT_PAYLOAD_SIZE, `USB payload must be 47 bytes, got ${usbV2Pkt.data.length}`);
    assert(
      usbV2Pkt.data[0] === (DS5_FLAG0_TRIGGERS_ONLY | DS5_FLAG0_HAPTICS_SELECT),
      `USB V2 valid_flag0 must be 0x0E, got 0x${usbV2Pkt.data[0].toString(16)}`,
    );
    assert(usbV2Pkt.data[2] === 145 && usbV2Pkt.data[3] === 210, 'USB V2 right/left VCA motor byte mismatch');
    assert(usbV2Pkt.data[38] === DS5_FLAG2_COMPATIBLE_VIBRATION2, `USB V2 valid_flag2[38] must be 0x04, got 0x${usbV2Pkt.data[38].toString(16)}`);
    assert(usbV2Pkt.data[10] === TRIGGER_MODE_FEEDBACK && usbV2Pkt.data[21] === TRIGGER_MODE_FEEDBACK, 'USB R2/L2 offsets mismatch');

    // Legacy fw (< 0x0221) fallback uses valid_flag0 |= 0x01 and valid_flag2[38] = 0x00
    const usbLegacy = buildDualSenseTriggerReport('usb', slopeBlk, slopeBlk, 1, { left: 200, right: 100, useV2: false });
    assert(
      usbLegacy.data[0] === (DS5_FLAG0_TRIGGERS_ONLY | DS5_FLAG0_HAPTICS_SELECT | DS5_FLAG0_COMPATIBLE_VIBRATION) &&
      usbLegacy.data[38] === 0 &&
      usbLegacy.data[2] === 50 &&
      usbLegacy.data[3] === 100,
      'Legacy fw rumble fallback mismatch',
    );

    // Bluetooth 0x31 unified V2 packet: 77B payload, seq in high nibble, tag 0x10, common@2, valid_flag2@40, trailing LE CRC32
    const btPkt = buildDualSenseTriggerReport('bluetooth', slopeBlk, slopeBlk, 7, { left: 190, right: 120, useV2: true });
    assert(btPkt.reportId === DUALSENSE_BT_OUTPUT_REPORT_ID, 'BT reportId must be 0x31');
    assert(btPkt.data.length === DUALSENSE_BT_OUTPUT_PAYLOAD_SIZE, `BT payload must be 77 bytes, got ${btPkt.data.length}`);
    assert(btPkt.data[0] === 0x70 && btPkt.data[1] === DUALSENSE_BT_OUTPUT_TAG, 'BT seq/tag header mismatch');
    assert(btPkt.data[2] === (DS5_FLAG0_TRIGGERS_ONLY | DS5_FLAG0_HAPTICS_SELECT), 'BT V2 valid_flag0 must be 0x0E');
    assert(btPkt.data[4] === 120 && btPkt.data[5] === 190, 'BT V2 right/left VCA motor byte mismatch');
    assert(btPkt.data[40] === DS5_FLAG2_COMPATIBLE_VIBRATION2, 'BT V2 valid_flag2[40] must be 0x04');
    const expectedCrc = computeDualSenseCrc32([DUALSENSE_BT_CRC_SEED, DUALSENSE_BT_OUTPUT_REPORT_ID], btPkt.data.subarray(0, 73));
    const storedCrc = (btPkt.data[73] | (btPkt.data[74] << 8) | (btPkt.data[75] << 16) | (btPkt.data[76] << 24)) >>> 0;
    assert(storedCrc === expectedCrc, `BT CRC32 mismatch: stored=0x${storedCrc.toString(16)} expected=0x${expectedCrc.toString(16)}`);
    assert(mapDualSenseVcaMotor(0) === 0 && mapDualSenseVcaMotor(0.2) > 40 && mapDualSenseVcaMotor(1) === 255, 'VCA gamma curve mismatch');

    // Transport auto-detection check
    assert(
      detectDualSenseTransport({ collections: [{ usagePage: 1, usage: 5, outputReports: [{ reportId: 0x31 }] }] }) === 'bluetooth',
      'Failed to detect Bluetooth transport via reportId 0x31',
    );
    assert(
      detectDualSenseTransport({ collections: [{ usagePage: 1, usage: 5, inputReports: [{ reportId: 1, items: [{ reportSize: 8, reportCount: 63 }] }] }] }) === 'usb',
      'Failed to detect USB transport via 504-bit input report heuristic',
    );

    // Physics-to-trigger contract: independent strength slider, ZERO trigger buzzing (0x26), and traction-drop loosening!
    car.collisionImpulse = 0;
    car.braking = false;
    car.longG = 0;
    car.tireSlip = 0.08;
    car.isDrifting = false;
    car.slipAngle = 0;
    car.offTrack = false;
    car.spinFactor = 0;
    car.boostTimer = 0;
    car.activeSurface = 'asphalt';
    car.speed = 70;
    car.rpm = car.spec.maxRpm * 0.85;

    const fullStrSettings = { hapticsEnabled: true, hapticsIntensity: 1.0, triggerResistanceIntensity: 1.0 };
    const medStrSettings = { hapticsEnabled: true, hapticsIntensity: 1.0, triggerResistanceIntensity: 0.55 };
    const zeroTrigSettings = { hapticsEnabled: true, hapticsIntensity: 1.0, triggerResistanceIntensity: 0.0 };

    const fullGripAsphalt = computeDualSenseTriggerEffects(car, fullStrSettings, false, { surface: 'asphalt', phase: 'racing' });
    const medGripAsphalt = computeDualSenseTriggerEffects(car, medStrSettings, false, { surface: 'asphalt', phase: 'racing' });
    const offTrig = computeDualSenseTriggerEffects(car, zeroTrigSettings, false, { surface: 'asphalt', phase: 'racing' });
    assert(fullGripAsphalt.r2[0] === TRIGGER_MODE_FEEDBACK && fullGripAsphalt.l2[0] === TRIGGER_MODE_FEEDBACK, 'Expected smooth 0x21 SlopeFeedback on grip');
    assert(medGripAsphalt.r2EndForce < fullGripAsphalt.r2EndForce, `Trigger slider must scale force down: med=${medGripAsphalt.r2EndForce} full=${fullGripAsphalt.r2EndForce}`);
    assert(offTrig.r2[0] === TRIGGER_MODE_OFF && offTrig.l2[0] === TRIGGER_MODE_OFF, 'triggerResistanceIntensity=0 must turn triggers Off (0x05)');

    // Traction loss (drift + slip) MUST soften R2 (lower r2EndForce) WITHOUT switching to 0x26 trigger buzz!
    car.isDrifting = true;
    car.slipAngle = 0.42;
    car.tireSlip = 0.78;
    const driftTrig = computeDualSenseTriggerEffects(car, fullStrSettings, false, { surface: 'asphalt', phase: 'racing' });
    const driftBody = computeCarHaptics(car, mem, fullStrSettings, 1700, false);
    assert(driftTrig.r2[0] !== TRIGGER_MODE_VIBRATION && driftTrig.l2[0] !== TRIGGER_MODE_VIBRATION, 'Triggers must NEVER buzz (0x26) on traction loss!');
    assert(driftTrig.r2EndForce < fullGripAsphalt.r2EndForce, `R2 must LOSE resistance during drift/slip: drift=${driftTrig.r2EndForce} grip=${fullGripAsphalt.r2EndForce}`);
    assert(driftBody.weak >= 0.5 && driftBody.strong >= 0.3, `Body VCA rumble must carry strong drift texture: ${JSON.stringify(driftBody)}`);

    // On-track Gravel & Ice MUST produce distinct body rumble & softer triggers without 0x26 trigger buzz
    car.isDrifting = false;
    car.slipAngle = 0;
    car.tireSlip = 0.1;
    car.activeSurface = 'gravel';
    const gravelBody = computeCarHaptics(car, mem, fullStrSettings, 1740, false);
    const iceTrig = computeDualSenseTriggerEffects(car, fullStrSettings, false, { surface: 'ice', phase: 'racing' });
    assert(gravelBody.weak >= 0.25 && gravelBody.strong >= 0.15, `On-track gravel must produce body texture, got ${JSON.stringify(gravelBody)}`);
    assert(iceTrig.r2EndForce < fullGripAsphalt.r2EndForce && iceTrig.l2EndForce < fullGripAsphalt.l2EndForce, 'Ice must soften R2 & L2 hydraulic resistance');

    const pausedTrig = computeDualSenseTriggerEffects(car, fullStrSettings, true, { surface: 'asphalt', phase: 'racing' });
    const finishedTrig = computeDualSenseTriggerEffects(car, fullStrSettings, false, { surface: 'asphalt', phase: 'finished' });
    assert(
      pausedTrig.r2[0] === TRIGGER_MODE_OFF && pausedTrig.l2[0] === TRIGGER_MODE_OFF &&
      finishedTrig.r2[0] === TRIGGER_MODE_OFF && finishedTrig.l2[0] === TRIGGER_MODE_OFF,
      'Adaptive triggers must release cleanly to Off (0x05) when paused or finished',
    );
    console.log(
      `[DUALSENSE] Unified V2 VCA + Smooth Triggers OK: gripR2=${fullGripAsphalt.r2EndForce}->med=${medGripAsphalt.r2EndForce}->drift=${driftTrig.r2EndForce}->ice=${iceTrig.r2EndForce}, ` +
        `gravelBody=${gravelBody.weak.toFixed(2)}/${gravelBody.strong.toFixed(2)}, driftBody=${driftBody.weak.toFixed(2)}/${driftBody.strong.toFixed(2)}, BT CRC32=0x${storedCrc.toString(16)}`,
    );
  }

  // 6. 8-Cup × 6-Round & 12-Flagship Championship progression verification
  {
    let save = createDefaultSaveData(ALL_TRACKS, PROGRESS_CARS);
    assert(save.unlockedTrackIds.length === 1, `Expected 1 starter track, got ${save.unlockedTrackIds.length}`);
    assert(save.unlockedCarIds.length === 4, `Expected 4 multi-style starter chassis, got ${save.unlockedCarIds.length}`);

    const cup1Tracks = getTracksForCup(TRACK_CUPS[0].id);
    let session = createChampionshipSession(TRACK_CUPS[0].id, TRACK_CUPS[0].name, cup1Tracks, PROGRESS_CARS[0].id, 'MIKE');
    for (let r = 0; r < 6; r++) {
      const prog = applyRaceProgression(save, {
        trackId: cup1Tracks[r].id,
        finishPosition: 1,
        bestLapMs: cup1Tracks[r].parTimesMs.gold - 100,
        tracks: ALL_TRACKS,
        cars: PROGRESS_CARS,
        isChampionship: true,
      });
      save = prog.next;
      session = recordChampionshipRound(session, [
        { id: 'player', name: 'MIKE', isPlayer: true, carId: PROGRESS_CARS[0].id, position: 1 },
        { id: 'ai-1', name: 'R. TAKAHASHI', isPlayer: false, carId: PROGRESS_CARS[1].id, position: 2 },
      ]);
    }
    assert(session.completed, '6-round Cup 1 should be completed');
    const fin = finalizeChampionshipCup(save, session);
    assert(fin.finalRank === 1 && fin.cupMedal === 'gold', 'Expected Gold 1st place in 6-round Cup 1');
    // Winning all 6 rounds of Cup 1 MUST unlock Round 1 of Cup 2 (ALL_TRACKS[6]) + 6 additional Flagship chassis!
    assert(
      fin.next.unlockedTrackIds.includes(ALL_TRACKS[6].id),
      'Completing Cup 1 failed to unlock Cup 2 opening circuit!',
    );
    assert(
      fin.next.unlockedCarIds.length === 10,
      `Expected 4 starter + 6 unlocked = 10 chassis after Cup 1, got ${fin.next.unlockedCarIds.length}`,
    );
    console.log(`[CHAMP54] 9-Cup × 6-Round progression OK: Cup 1 GOLD (60 pts) unlocked Cup 2 + 10/12 flagship chassis`);
  }

  // 7. Hyper Stunt Cup 120 Hz BSC2 Cryptographic Replay Proof + Kinematic Verifier Check
  {
    const stuntTrack = ALL_TRACKS.find((t) => t.id === 'stunt-mega-gauntlet')!;
    const spec = PROGRESS_CARS[0];
    const sim = new RaceSimulation({
      track: stuntTrack,
      playerSpec: spec,
      allSpecs: PROGRESS_CARS,
      aiCount: 0,
      difficulty: 'ace',
      laps: 99,
      manualTransmission: false,
      timeAttack: true,
      rngSeed: 906,
    });
    const proofRec = new InputProofRecorder(stuntTrack.id, spec.id, 'stunt-test.bsky.social', false);
    const ghostRec = new GhostRecorder(stuntTrack.id, spec.id, 'stunt-test.bsky.social');
    let completedGhost: GhostReplayData | null = null;
    let completedProof: InputProofData | null = null;
    let maxAir = 0;
    let sawLoop = false;
    let sawPad = false;
    let sawTunnel = false;

    for (let step = 0; step < 120 * 75 && (!completedGhost || !completedProof); step++) {
      sim.step(
        FIXED_DT,
        { throttle: 0, brake: 0, steer: 0, drift: false },
        {
          autopilotPlayer: true,
          onFixedStep: () => {
            if (sim.phase !== 'racing') return;
            const p = sim.playerCar;
            if (sim.lastTimeAttackTick) {
              const maybeProof = proofRec.recordTick(sim.lastTimeAttackTick, p);
              if (maybeProof && !completedProof) completedProof = maybeProof;
            }
            const maybeGhost = ghostRec.recordStep(p, FIXED_DT);
            if (maybeGhost && !completedGhost) completedGhost = maybeGhost;
            if (p.yOffset > maxAir) maxAir = p.yOffset;
            if (p.onLoop) sawLoop = true;
            if (p.padBoostTimer > 0) sawPad = true;
            if (p.inTunnel > 0.5) sawTunnel = true;
          },
        },
      );
    }
    if (!completedGhost || !completedProof) {
      throw new Error('Stunt track solo lap did not emit ghost & BSC2 proof');
    }
    const ghostData = completedGhost as GhostReplayData;
    const proofData = completedProof as InputProofData;
    assert(ghostData.lapMs > 15_000, `Unexpected stunt lapMs=${ghostData.lapMs}`);
    assert(sawLoop && sawPad && sawTunnel && maxAir > 6.0, `Expected loop+pad+tunnel+air on stunt-mega-gauntlet (loop=${sawLoop}, pad=${sawPad}, tun=${sawTunnel}, air=${maxAir.toFixed(1)}m)`);

    const ghostCode = await encodeGhostCode(ghostData);
    const kinRes = await verifyAtprotoLapRecord({
      trackId: stuntTrack.id,
      carId: spec.id,
      lapMs: ghostData.lapMs,
      sectorMs: ghostData.sectorMs,
      simVersion: ghostData.simVersion,
      ghostCode,
    });
    assert(kinRes.ok, `Stunt track kinematic verifier rejected valid run: ${kinRes.reason}`);

    const bsc2Code = await encodeInputProof(proofData);
    const replayRes = await verifyInputProofDeterministic(bsc2Code, {
      trackId: stuntTrack.id,
      carId: spec.id,
      lapMs: proofData.lapMs,
      simVersion: proofData.simVersion,
      proofHash: proofData.proofHash,
    });
    assert(
      Boolean(replayRes.ok && replayRes.exactStateMatch),
      `Stunt track 120 Hz BSC2 proof failed: ok=${replayRes.ok} exact=${replayRes.exactStateMatch} reason=${replayRes.reason}`,
    );
    console.log(
      `[STUNT]   Hyper Stunt Cup 120 Hz BSC2 Proof + Kinematic OK on ${stuntTrack.id}: ` +
        `lap=${(ghostData.lapMs / 1000).toFixed(2)}s maxAir=${maxAir.toFixed(1)}m exactStateMatch=true`,
    );
  }

  console.log(`\nALL FLEET & HYPER STUNT CHECKS PASSED in ${((Date.now() - t0) / 1000).toFixed(1)}s!`);
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
