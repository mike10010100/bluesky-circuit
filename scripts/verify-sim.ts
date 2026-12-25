import { ALL_CARS, MILESTONE_1_CARS } from '../src/content/cars';
import { ALL_TRACKS, MILESTONE_1_TRACKS } from '../src/content/tracks';
import { RaceSimulation } from '../src/sim/raceState';
import { TrackSpline } from '../src/sim/spline';
import { FIXED_DT, type GhostReplayData } from '../src/sim/types';
import {
  buildGhostShareUrl,
  computeGhostDeltaMs,
  decodeGhostCode,
  encodeGhostCode,
  extractGhostCodeFromHash,
  GhostRecorder,
  sampleGhostAtTime,
  synthesizeParGhost,
} from '../src/storage/ghostCodec';
import { ATPROTO_LAP_NSID, LocalLeaderboardProvider } from '../src/storage/leaderboard';
import {
  applyRaceProgression,
  createChampionshipSession,
  createDefaultSaveData,
  deserializeSaveData,
  finalizeChampionshipCup,
  recordChampionshipRound,
  serializeSaveData,
} from '../src/storage/saveData';

function assert(cond: boolean, msg: string): void {
  if (!cond) {
    throw new Error(`ASSERTION FAILED: ${msg}`);
  }
}

async function run(): Promise<void> {
  console.log('=== BLUE SKY CIRCUIT · HEADLESS SIMULATION VERIFICATION ===\n');

  // 1. Track geometry validation
  for (const track of MILESTONE_1_TRACKS) {
    const spline = new TrackSpline(track);
    const geom = spline.validateGeometry(10.0);
    console.log(
      `[TRACK] ${track.name} (${track.id}): length=${spline.totalLength.toFixed(1)}m, ` +
        `samples=${spline.sampleCount}, maxCurv=${geom.maxCurvature.toFixed(4)}, ` +
        `maxSlope=${(geom.maxSlope * 100).toFixed(1)}%, valid=${geom.valid}`,
    );
    if (!geom.valid) {
      throw new Error(`Track ${track.id} geometry issues:\n  - ${geom.issues.join('\n  - ')}`);
    }
    assert(spline.totalLength > 1500 && spline.totalLength < 6500, `Track ${track.id} length out of bounds`);
  }

  // 2. Full 24-car 3-lap AI race verification across ALL 3 tracks
  for (let tIdx = 0; tIdx < MILESTONE_1_TRACKS.length; tIdx++) {
    const track = MILESTONE_1_TRACKS[tIdx];
    const spec = MILESTONE_1_CARS[tIdx % MILESTONE_1_CARS.length];
    const sim = new RaceSimulation({
      track,
      playerSpec: spec,
      allSpecs: MILESTONE_1_CARS,
      aiCount: 23,
      difficulty: 'pro',
      laps: 3,
      manualTransmission: false,
      rngSeed: 1000 + tIdx,
    });

    // Verify AI personality diversity
    const personalitiesSeen = new Set(sim.cars.filter((c) => !c.isPlayer).map((c) => c.aiPersonality));
    assert(personalitiesSeen.size >= 4, `Expected varied AI personalities, got only ${personalitiesSeen.size}`);

    // Track AI wobble metric (significant steering sign reversals per car-second)
    const prevSteerSign = sim.cars.map(() => 0);
    let totalSignFlips = 0;
    let sampledCarSeconds = 0;

    const maxSimSeconds = 260;
    const totalTicks = Math.ceil(maxSimSeconds / FIXED_DT);
    for (let tick = 0; tick < totalTicks; tick++) {
      sim.step(
        FIXED_DT,
        { throttle: 0, brake: 0, steer: 0, drift: false },
        { autopilotPlayer: true },
      );

      // Sample AI steering reversals at 10 Hz during active racing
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

      if (tick % 60 === 0) {
        for (const c of sim.cars) {
          assert(
            Number.isFinite(c.s) &&
              Number.isFinite(c.d) &&
              Number.isFinite(c.speed) &&
              Number.isFinite(c.worldPos.x) &&
              Number.isFinite(c.worldPos.y) &&
              Number.isFinite(c.worldPos.z),
            `NaN/Inf detected on ${track.id} car ${c.id} at t=${sim.raceTimeSec.toFixed(1)}s`,
          );
          const maxWall = sim.spline.sampleAtS(c.s).halfWidth + track.wallOffset + 1.5;
          assert(
            Math.abs(c.d) <= maxWall,
            `Car ${c.id} escaped wall limit on ${track.id}: |d|=${Math.abs(c.d).toFixed(2)} > ${maxWall.toFixed(2)}`,
          );
        }
      }

      if (sim.cars.every((c) => c.finished)) break;
    }

    const finishedCount = sim.cars.filter((c) => c.finished).length;
    const winner = sim.getStandings()[0];
    const flipsPerCarSec = totalSignFlips / Math.max(1, sampledCarSeconds);
    console.log(
      `[RACE]  ${track.name}: ${finishedCount}/${sim.cars.length} finished in <=${sim.raceTimeSec.toFixed(1)}s | ` +
        `winner=${winner.name} [${winner.aiPersonality}] (${((winner.bestLapMs ?? 0) / 1000).toFixed(2)}s) | ` +
        `aiWobble=${flipsPerCarSec.toFixed(2)} flips/s | personalities=${personalitiesSeen.size}`,
    );
    assert(finishedCount === sim.cars.length, `Only ${finishedCount}/${sim.cars.length} cars finished on ${track.id}`);
    assert(flipsPerCarSec < 0.75, `Excessive AI steering wobble on ${track.id}: ${flipsPerCarSec.toFixed(2)} flips/s`);
    assert((winner.bestLapMs ?? 0) > 15000 && (winner.bestLapMs ?? 0) < 95000, `Implausible best lap on ${track.id}`);
  }

  // 3. Direct physics contract checks: acceleration, drift boost, and wall deflection across all 4 cars
  for (const carSpec of MILESTONE_1_CARS) {
    const sim = new RaceSimulation({
      track: MILESTONE_1_TRACKS[0],
      playerSpec: carSpec,
      allSpecs: MILESTONE_1_CARS,
      aiCount: 0,
      difficulty: 'pro',
      laps: 3,
      manualTransmission: false,
    });

    // Clear countdown
    for (let i = 0; i < Math.ceil(3.5 / FIXED_DT); i++) {
      sim.step(FIXED_DT, { throttle: 1, brake: 0, steer: 0, drift: false });
    }
    assert(sim.phase === 'racing', 'Phase should transition to racing after countdown');

    // Accelerate straight for 3.5 seconds, then verify top-speed RPM does not sag over another 2s of flat throttle
    for (let i = 0; i < Math.ceil(3.5 / FIXED_DT); i++) {
      sim.step(FIXED_DT, { throttle: 1, brake: 0, steer: 0, drift: false });
    }
    const speedAfterAccel = sim.playerCar.speed;
    assert(speedAfterAccel > 45, `${carSpec.id} failed to accelerate properly (got ${speedAfterAccel.toFixed(1)} m/s)`);

    // Steady flat-ground top speed & RPM stability check (regress-tests the engine pitch drop bug!)
    sim.playerCar.s = 30;
    sim.playerCar.d = 0;
    sim.playerCar.psi = 0;
    sim.playerCar.vLong = carSpec.topSpeed;
    sim.playerCar.vLat = 0;
    sim.playerCar.speed = carSpec.topSpeed;
    sim.playerCar.gear = carSpec.gears;
    for (let i = 0; i < Math.ceil(0.3 / FIXED_DT); i++) {
      sim.step(FIXED_DT, { throttle: 1, brake: 0, steer: 0, drift: false });
    }
    const rpmBefore = sim.playerCar.rpm;
    const speedBefore = sim.playerCar.speed;
    for (let i = 0; i < Math.ceil(1.2 / FIXED_DT); i++) {
      sim.step(FIXED_DT, { throttle: 1, brake: 0, steer: 0, drift: false });
    }
    const rpmDrop = rpmBefore - sim.playerCar.rpm;
    assert(
      rpmDrop < 150 && sim.playerCar.speed >= speedBefore - 0.5,
      `${carSpec.id} RPM/speed sagged on flat straight: rpm ${rpmBefore.toFixed(0)}->${sim.playerCar.rpm.toFixed(0)}, speed ${speedBefore.toFixed(1)}->${sim.playerCar.speed.toFixed(1)}`,
    );

    // Weight transfer contract: hard braking shifts load forward & pitches nose down; hard throttle shifts load rearward
    sim.playerCar.s = 20;
    sim.playerCar.d = 0;
    sim.playerCar.psi = 0;
    sim.playerCar.vLong = 65;
    sim.playerCar.vLat = 0;
    sim.playerCar.speed = 65;
    for (let i = 0; i < Math.ceil(0.25 / FIXED_DT); i++) {
      sim.step(FIXED_DT, { throttle: 0, brake: 1, steer: 0, drift: false });
    }
    const brakeFrontBias = sim.playerCar.frontLoadBias;
    const brakePitch = sim.playerCar.bodyPitch;
    assert(
      brakeFrontBias > carSpec.frontBias + 0.04 && brakePitch > 0.015,
      `${carSpec.id} failed braking weight transfer (frontBias=${brakeFrontBias.toFixed(3)} vs static ${carSpec.frontBias}, pitch=${brakePitch.toFixed(3)})`,
    );

    // 2D Lateral momentum & real slip-angle contract: sharp high-speed turn-in builds measurable vLat, slipAngle & bodyRoll
    sim.playerCar.s = 20;
    sim.playerCar.d = 0;
    sim.playerCar.psi = 0;
    sim.playerCar.vLong = 64;
    sim.playerCar.vLat = 0;
    sim.playerCar.speed = 64;
    sim.playerCar.yawVel = 0;
    let peakVLat = 0;
    let peakRoll = 0;
    for (let i = 0; i < Math.ceil(0.35 / FIXED_DT); i++) {
      sim.step(FIXED_DT, { throttle: 1, brake: 0, steer: 1, drift: false });
      peakVLat = Math.max(peakVLat, Math.abs(sim.playerCar.vLat));
      peakRoll = Math.max(peakRoll, Math.abs(sim.playerCar.bodyRoll));
    }
    assert(
      peakVLat > 2.2 && peakRoll > 0.025,
      `${carSpec.id} lacked real lateral momentum or suspension roll (peakVLat=${peakVLat.toFixed(2)}, peakRoll=${peakRoll.toFixed(3)})`,
    );

    // Zero auto-steer invariant: hands-off at Riviera's sharpest right-hand apex must drift car straight OUTWARD!
    let sharpestS = 350;
    let maxRightK = 0;
    for (const smp of sim.spline.samples) {
      if (smp.curvature < maxRightK) {
        maxRightK = smp.curvature;
        sharpestS = smp.s;
      }
    }
    sim.playerCar.s = sharpestS;
    sim.playerCar.d = 0;
    sim.playerCar.psi = 0;
    sim.playerCar.yawVel = 0;
    sim.playerCar.vLong = 65;
    sim.playerCar.vLat = 0;
    sim.playerCar.speed = 65;
    let peakOutwardPsi = 0;
    for (let i = 0; i < Math.ceil(0.65 / FIXED_DT); i++) {
      sim.step(FIXED_DT, { throttle: 1, brake: 0, steer: 0, drift: false });
      peakOutwardPsi = Math.max(peakOutwardPsi, sim.playerCar.psi);
    }
    assert(
      sim.playerCar.d < -4.5 && peakOutwardPsi > 0.25,
      `${carSpec.id} appears to auto-steer on curves (expected outward drift d<-4.5, peakPsi>0.25; got d=${sim.playerCar.d.toFixed(2)}, peakPsi=${peakOutwardPsi.toFixed(2)})`,
    );

    // Enter Riviera Turn 1 (banked right-hand sweeper at s=290m) and execute a 0.75s right power-drift -> verify exit boost
    sim.playerCar.s = 290;
    sim.playerCar.d = -5.5;
    sim.playerCar.psi = 0;
    sim.playerCar.vLong = 64;
    sim.playerCar.vLat = 0;
    sim.playerCar.speed = 64;
    sim.playerCar.yawVel = 0;
    let sawDrift = false;
    let peakDriftSlip = 0;
    for (let i = 0; i < Math.ceil(0.75 / FIXED_DT); i++) {
      sim.step(FIXED_DT, { throttle: 1, brake: 0, steer: -0.65, drift: true });
      if (sim.playerCar.isDrifting) sawDrift = true;
      peakDriftSlip = Math.max(peakDriftSlip, Math.abs(sim.playerCar.slipAngle));
    }
    const wasDrifting = sawDrift && sim.playerCar.isDrifting;
    // Exit drift by straightening out briefly
    for (let i = 0; i < Math.ceil(0.25 / FIXED_DT); i++) {
      sim.step(FIXED_DT, { throttle: 1, brake: 0, steer: 0.25, drift: false });
      if (sim.playerCar.boostTimer > 0.2) break;
    }
    const gotBoost = sim.playerCar.boostTimer > 0.2;

    // Deliberately slam right wall for 2s -> verify no wall escape and speed stays sane
    for (let i = 0; i < Math.ceil(2.0 / FIXED_DT); i++) {
      sim.step(FIXED_DT, { throttle: 1, brake: 0, steer: -1, drift: false });
    }
    const maxWall = sim.spline.sampleAtS(sim.playerCar.s).halfWidth + MILESTONE_1_TRACKS[0].wallOffset + 0.5;
    assert(Math.abs(sim.playerCar.d) <= maxWall, `${carSpec.id} escaped barrier during wall-slam test`);
    assert(Number.isFinite(sim.playerCar.speed), `${carSpec.id} NaN speed after wall slam`);

    console.log(
      `[CAR]   ${carSpec.name}: 3.5s=${(speedAfterAccel * 3.6).toFixed(0)}km/h | ` +
        `peakVLat=${peakVLat.toFixed(1)}m/s | driftSlip=${(peakDriftSlip * 57.3).toFixed(0)}deg | ` +
        `exitBoost=${gotBoost} | wall=OK`,
    );
    assert(wasDrifting, `${carSpec.id} failed to enter drift state`);
    assert(peakDriftSlip > 0.14, `${carSpec.id} drift lacked real slip angle (got ${(peakDriftSlip * 57.3).toFixed(1)}deg)`);
    assert(gotBoost, `${carSpec.id} failed to earn drift exit boost`);
  }

  // 3b. Race-CC decoupling, balanced garage parity & Mixed/Offroad Surface contract:
  //     (a) All flagship cars are speed-balanced (Kaze Micro-GT competes with Vectra F-94 at the same Race CC!)
  //     (b) Race CC (300CC vs 100CC) creates a dramatic speed jump on the SAME car
  //     (c) On Gravel (Outback), Rallye Delta 4X beats Vectra F-94 in speed & cornering grip!
  //     (d) On Mixed Rally (Matterhorn Pass), car.activeSurface transitions cleanly across asphalt/ice/gravel!
  {
    const vectraSpec = ALL_CARS.find((c) => c.id === 'vectra-f94')!;
    const kazeSpec = ALL_CARS.find((c) => c.id === 'kaze-kei')!;
    const rallySpec = ALL_CARS.find((c) => c.id === 'rallye-delta')!;
    const gravelTrack = ALL_TRACKS.find((t) => t.id === 'uluru-sunset-run')!;
    const mixedTrack = ALL_TRACKS.find((t) => t.id === 'matterhorn-pass')!;

    assert(
      Math.abs(vectraSpec.topSpeed - kazeSpec.topSpeed) / vectraSpec.topSpeed < 0.08,
      `Expected balanced garage (no car smoked at same CC), got ${vectraSpec.topSpeed} vs ${kazeSpec.topSpeed}`,
    );

    const runTopSpeedOnTrack = (
      track: (typeof ALL_TRACKS)[number],
      spec: (typeof ALL_CARS)[number],
      raceCc: 100 | 150 | 200 | 300 = 200,
    ) => {
      const sim = new RaceSimulation({
        track,
        playerSpec: spec,
        allSpecs: [spec],
        aiCount: 0,
        difficulty: 'pro',
        raceCc,
        laps: 3,
        manualTransmission: false,
        rngSeed: 7,
      });
      sim.phase = 'racing';
      sim.countdownSec = 0;
      let peakVLong = 0;
      for (let i = 0; i < Math.ceil(6.0 / FIXED_DT); i++) {
        sim.step(FIXED_DT, { throttle: 1, brake: 0, steer: 0, drift: false });
        if (sim.playerCar.vLong > peakVLong) peakVLong = sim.playerCar.vLong;
      }
      return peakVLong;
    };

    const kaze100V = runTopSpeedOnTrack(ALL_TRACKS[0], kazeSpec, 100);
    const kaze300V = runTopSpeedOnTrack(ALL_TRACKS[0], kazeSpec, 300);
    assert(
      kaze300V > kaze100V * 1.45,
      `Expected Race CC 300CC (${kaze300V.toFixed(1)}m/s) >> 100CC (${kaze100V.toFixed(1)}m/s) on Kaze Micro-GT!`,
    );

    const rallyGravelV = runTopSpeedOnTrack(gravelTrack, rallySpec, 200);
    const vectraGravelV = runTopSpeedOnTrack(gravelTrack, vectraSpec, 200);
    assert(
      rallyGravelV > vectraGravelV + 2.5,
      `Expected Rallye Delta 4X (${rallyGravelV.toFixed(1)}m/s) to beat Vectra F-94 (${vectraGravelV.toFixed(1)}m/s) on Gravel!`,
    );

    // Check Mixed Rally transitions across asphalt, ice & gravel
    const mSim = new RaceSimulation({
      track: mixedTrack,
      playerSpec: rallySpec,
      allSpecs: [rallySpec],
      aiCount: 0,
      difficulty: 'pro',
      raceCc: 200,
      laps: 2,
      manualTransmission: false,
      rngSeed: 11,
    });
    const seenSurfaces = new Set<string>();
    for (let i = 0; i < Math.ceil(45 / FIXED_DT); i++) {
      mSim.step(FIXED_DT, { throttle: 0, brake: 0, steer: 0, drift: false }, { autopilotPlayer: true });
      seenSurfaces.add(mSim.playerCar.activeSurface);
      if (seenSurfaces.size === 3) break;
    }
    assert(
      seenSurfaces.has('asphalt') && seenSurfaces.has('ice') && seenSurfaces.has('gravel'),
      `Mixed track Matterhorn Pass missing surfaces: ${[...seenSurfaces].join(',')}`,
    );
    console.log(
      `[SURF]  Gravel rally speed: Rallye Delta 4X=${(rallyGravelV * 3.6).toFixed(0)}km/h > Vectra F-94=${(vectraGravelV * 3.6).toFixed(0)}km/h | ` +
        `Race CC (Kaze 300CC/100CC)=${(kaze300V * 3.6).toFixed(0)}/${(kaze100V * 3.6).toFixed(0)}km/h | Mixed surfaces=${[...seenSurfaces].join('+')}`,
    );
  }

  const measureHighSpeedLatG = (specIdx: number): number => {
    const sim = new RaceSimulation({
      track: MILESTONE_1_TRACKS[0],
      playerSpec: MILESTONE_1_CARS[specIdx],
      allSpecs: MILESTONE_1_CARS,
      aiCount: 0,
      difficulty: 'pro',
      laps: 3,
      manualTransmission: false,
      rngSeed: 7,
    });
    sim.phase = 'racing';
    sim.countdownSec = 0;
    sim.playerCar.s = 40;
    sim.playerCar.d = 0;
    sim.playerCar.vLong = 76;
    sim.playerCar.speed = 76;
    let peakG = 0;
    for (let i = 0; i < Math.ceil(0.45 / FIXED_DT); i++) {
      sim.step(FIXED_DT, { throttle: 1, brake: 0, steer: 1, drift: false });
      peakG = Math.max(peakG, Math.abs(sim.playerCar.latG));
    }
    return peakG;
  };
  const vectraG = measureHighSpeedLatG(0);
  const banzaiG = measureHighSpeedLatG(2);
  console.log(`[AERO]  High-speed cornering G: Vectra F-94=${vectraG.toFixed(2)}G vs Banzai R-Spec=${banzaiG.toFixed(2)}G`);
  assert(
    vectraG > banzaiG * 1.25,
    `Expected Vectra downforce G (${vectraG.toFixed(2)}G) to significantly exceed Banzai (${banzaiG.toFixed(2)}G)`,
  );

  // 3c. Real physics PIT maneuver contract (zero canned triggers!):
  //     (a) Brief rear-quarter graze -> rival twitches but SAVES it (not overly sensitive!)
  //     (b) Sustained committed PIT push through rival's rear quarter -> breaks rear traction organically past 90°+!
  {
    const runPitScenario = (pushSec: number) => {
      const sim = new RaceSimulation({
        track: MILESTONE_1_TRACKS[0],
        playerSpec: MILESTONE_1_CARS[1], // Corsa Stratos (1280kg)
        allSpecs: MILESTONE_1_CARS,
        aiCount: 1,
        difficulty: 'pro',
        laps: 3,
        manualTransmission: false,
        rngSeed: 99,
      });
      sim.phase = 'racing';
      sim.countdownSec = 0;
      const p = sim.playerCar;
      const rival = sim.cars.find((c) => !c.isPlayer)!;
      // Place player alongside rival's left-rear quarter at ~240 km/h
      p.s = 30;
      p.d = -0.25;
      p.vLong = 67;
      p.speed = 67;
      p.psi = 0;
      rival.s = 32.5;
      rival.d = 1.6;
      rival.vLong = 66;
      rival.speed = 66;
      rival.psi = 0;

      let peakPsiDeg = 0;
      let peakSpinFactor = 0;
      let peakYaw = 0;
      let dir = 0;
      const pushTicks = Math.ceil(pushSec / FIXED_DT);
      for (let i = 0; i < Math.ceil(3.2 / FIXED_DT); i++) {
        const steerCmd = i < pushTicks ? -1.0 : 0.0;
        sim.step(FIXED_DT, { throttle: 1, brake: 0, steer: steerCmd, drift: false });
        const absPsiDeg = Math.abs(rival.psi) * 57.3;
        if (absPsiDeg > peakPsiDeg) peakPsiDeg = absPsiDeg;
        if (rival.spinFactor > peakSpinFactor) peakSpinFactor = rival.spinFactor;
        if (Math.abs(rival.yawVel) > peakYaw) {
          peakYaw = Math.abs(rival.yawVel);
          dir = Math.sign(rival.yawVel);
        }
      }
      const maxWall = sim.spline.sampleAtS(rival.s).halfWidth + MILESTONE_1_TRACKS[0].wallOffset + 0.5;
      return {
        peakPsiDeg,
        peakSpinFactor,
        peakYaw,
        dir,
        endPsiDeg: Math.abs(rival.psi) * 57.3,
        withinWall: Math.abs(rival.d) <= maxWall,
      };
    };

    const lightGraze = runPitScenario(0.06);
    const committedPit = runPitScenario(0.38);

    console.log(
      `[PIT]   Light 60ms graze: peakPsi=${lightGraze.peakPsiDeg.toFixed(0)}deg spinF=${lightGraze.peakSpinFactor.toFixed(2)} (saved!) | ` +
        `Committed 380ms PIT: peakPsi=${committedPit.peakPsiDeg.toFixed(0)}deg spinF=${committedPit.peakSpinFactor.toFixed(2)} ` +
        `dir=${committedPit.dir > 0 ? 'CCW/LEFT' : 'CW/RIGHT'} endPsi=${committedPit.endPsiDeg.toFixed(0)}deg`,
    );
    assert(
      lightGraze.peakPsiDeg < 45 && lightGraze.peakSpinFactor < 0.35,
      `Light 60ms graze was too sensitive (peakPsi=${lightGraze.peakPsiDeg.toFixed(0)}deg, spinF=${lightGraze.peakSpinFactor.toFixed(2)})`,
    );
    assert(
      committedPit.peakPsiDeg > 95 && committedPit.peakSpinFactor > 0.8,
      `Committed PIT failed to break rival's traction into real spin (peakPsi=${committedPit.peakPsiDeg.toFixed(0)}deg, spinF=${committedPit.peakSpinFactor.toFixed(2)})`,
    );
    assert(committedPit.dir > 0, `Expected CCW (+1) spin when pushing rival's left-rear quarter rightward, got ${committedPit.dir}`);
    assert(committedPit.withinWall, 'Spun rival escaped wall limit');
  }

  // 3d. Newtonian collision mass, momentum conservation, downforce planting & rotational inertia (Iz) contract:
  {
    const raidSpec = ALL_CARS.find((c) => c.id === 'dakar-raid-x')!; // 1760 kg, downforce 0.16
    const keiSpec = ALL_CARS.find((c) => c.id === 'kaze-kei')!; // 680 kg, downforce 0.22
    const vectraSpec = ALL_CARS.find((c) => c.id === 'vectra-f94')!; // 620 kg, downforce 1.25

    // (a) Rear-end momentum conservation & mass asymmetry (1760 kg Raid Truck bumps 680 kg Kei)
    const rearSim = new RaceSimulation({
      track: MILESTONE_1_TRACKS[0],
      playerSpec: raidSpec,
      allSpecs: [keiSpec],
      aiCount: 1,
      difficulty: 'pro',
      laps: 3,
      manualTransmission: false,
      rngSeed: 51,
    });
    rearSim.phase = 'racing';
    rearSim.countdownSec = 0;
    const truck = rearSim.playerCar;
    const kei = rearSim.cars.find((c) => !c.isPlayer)!;
    truck.s = 30.0;
    truck.d = 0;
    truck.psi = 0;
    truck.vLong = 52.0;
    truck.vLat = 0;
    truck.speed = 52.0;
    kei.s = 34.1; // overlapping longitudinally (carLength=4.45m)
    kei.d = 0;
    kei.psi = 0;
    kei.vLong = 36.0;
    kei.vLat = 0;
    kei.speed = 36.0;

    // Directly test single collision resolution tick
    const { resolveCarInteractions } = await import('../src/sim/physics');
    const vTruckBefore = truck.vLong;
    const vKeiBefore = kei.vLong;
    resolveCarInteractions(rearSim.cars, rearSim.spline, FIXED_DT);
    const dVTruck = truck.vLong - vTruckBefore;
    const dVKei = kei.vLong - vKeiBefore;
    const momentumErr = Math.abs(raidSpec.massKg * dVTruck + keiSpec.massKg * dVKei);
    const massRatio = Math.abs(dVKei / Math.min(-0.001, dVTruck));
    assert(
      momentumErr < 0.05,
      `Rear-end collision violated linear momentum conservation: err=${momentumErr.toFixed(4)} kg*m/s`,
    );
    assert(
      massRatio > 2.3 && massRatio < 2.9,
      `Expected ~2.59x velocity-delta asymmetry (1760kg vs 680kg), got ${massRatio.toFixed(2)}x`,
    );

    // (b) High-speed aerodynamic downforce planting on side contact:
    //     Identical lateral hit on Vectra F-94 (downforce 1.25) at 300 km/h vs 70 km/h!
    const runSideImpact = (forwardSpeed: number) => {
      const sim = new RaceSimulation({
        track: MILESTONE_1_TRACKS[0],
        playerSpec: vectraSpec,
        allSpecs: [raidSpec],
        aiCount: 1,
        difficulty: 'pro',
        laps: 3,
        manualTransmission: false,
        rngSeed: 52,
      });
      sim.phase = 'racing';
      const victim = sim.playerCar;
      const hitter = sim.cars.find((c) => !c.isPlayer)!;
      hitter.s = 30.0;
      hitter.d = -1.75; // overlaps victim laterally (carWidth=2.1m) on rear-left quarter (ds=1.8m)
      hitter.psi = 0;
      hitter.vLong = forwardSpeed;
      hitter.vLat = 5.5;
      victim.s = 31.8;
      victim.d = 0.0;
      victim.psi = 0;
      victim.vLong = forwardSpeed;
      victim.vLat = 0;
      victim.yawVel = 0;
      resolveCarInteractions(sim.cars, sim.spline, FIXED_DT);
      return { dVLat: Math.abs(victim.vLat), dYaw: Math.abs(victim.yawVel) };
    };
    const lowSpeedHit = runSideImpact(20.0); // 72 km/h (minimal downforce)
    const highSpeedHit = runSideImpact(86.0); // 310 km/h (heavy aero downforce)
    assert(
      highSpeedHit.dVLat < lowSpeedHit.dVLat * 0.82 && highSpeedHit.dYaw < lowSpeedHit.dYaw * 0.80,
      `High-speed downforce failed to plant Vectra F-94 on contact: lowSpd=(${lowSpeedHit.dVLat.toFixed(2)}, ${lowSpeedHit.dYaw.toFixed(2)}) vs highSpd=(${highSpeedHit.dVLat.toFixed(2)}, ${highSpeedHit.dYaw.toFixed(2)})`,
    );
    console.log(
      `[COLL]  Momentum err=${momentumErr.toFixed(4)} kg·m/s | 1760kg vs 680kg delta ratio=${massRatio.toFixed(2)}x | ` +
        `Vectra aero planting (72->310km/h): dVLat ${lowSpeedHit.dVLat.toFixed(2)}->${highSpeedHit.dVLat.toFixed(2)} m/s, dYaw ${lowSpeedHit.dYaw.toFixed(2)}->${highSpeedHit.dYaw.toFixed(2)} rad/s`,
    );
  }

  // 4. Zero-jitter render interpolation regression test at jittery 60 Hz & 144 Hz refresh rates
  for (const hz of [60, 144]) {
    const sim = new RaceSimulation({
      track: MILESTONE_1_TRACKS[0],
      playerSpec: MILESTONE_1_CARS[0],
      allSpecs: MILESTONE_1_CARS,
      aiCount: 0,
      difficulty: 'pro',
      laps: 3,
      manualTransmission: false,
      rngSeed: 42,
    });
    for (let i = 0; i < 400; i++) sim.step(1 / 60, { throttle: 1, brake: 0, steer: 0, drift: false });
    sim.playerCar.s = 20;
    sim.playerCar.d = 0;
    sim.playerCar.psi = 0;
    sim.playerCar.speed = MILESTONE_1_CARS[0].topSpeed;
    sim.step(1 / 60, { throttle: 1, brake: 0, steer: 0, drift: false });

    let prevInterpS = sim.getInterpolatedPose(sim.playerCar).s;
    let maxRatioErr = 0;
    for (let f = 0; f < 45; f++) {
      const dt = 1 / hz + Math.sin(f * 1.7) * 0.0006;
      sim.step(dt, { throttle: 1, brake: 0, steer: 0, drift: false });
      const curInterpS = sim.getInterpolatedPose(sim.playerCar).s;
      const ds = sim.spline.deltaS(prevInterpS, curInterpS);
      const expected = sim.playerCar.speed * dt;
      const err = Math.abs(ds / expected - 1.0);
      if (err > maxRatioErr) maxRatioErr = err;
      prevInterpS = curInterpS;
    }
    console.log(`[SMOOTH] ${hz}Hz interpolated frame-step max error: ${(maxRatioErr * 100).toFixed(2)}%`);
    assert(maxRatioErr < 0.03, `${hz}Hz render interpolation jitter too high: ${(maxRatioErr * 100).toFixed(2)}%`);
  }

  // 5. Milestone 2: 20 Hz Ghost Codec round-trip, deflate-raw compression, CRC32 tamper rejection & Par Ghosts
  {
    const sim = new RaceSimulation({
      track: MILESTONE_1_TRACKS[0],
      playerSpec: MILESTONE_1_CARS[0],
      allSpecs: MILESTONE_1_CARS,
      aiCount: 0,
      difficulty: 'pro',
      laps: 2,
      manualTransmission: false,
      timeAttack: true,
      rngSeed: 123,
    });
    const recorder = new GhostRecorder(MILESTONE_1_TRACKS[0].id, MILESTONE_1_CARS[0].id, 'TESTDRIVER');
    let recordedGhost: GhostReplayData | null = null;
    for (let t = 0; t < Math.ceil(65 / FIXED_DT); t++) {
      sim.step(
        FIXED_DT,
        { throttle: 0, brake: 0, steer: 0, drift: false },
        {
          autopilotPlayer: true,
          onFixedStep: (fdt) => {
            const done = recorder.recordStep(sim.playerCar, fdt);
            if (done && !recordedGhost) recordedGhost = done;
          },
        },
      );
      if (recordedGhost) break;
    }
    assert(recordedGhost !== null, 'GhostRecorder failed to capture a completed lap');
    const ghost = recordedGhost!;
    const code = await encodeGhostCode(ghost);
    assert(code.startsWith('BSC1:'), `Ghost code missing BSC1: prefix`);
    assert(code.length < 4000, `Compressed ghost code unexpectedly large (${code.length} chars)`);

    // Share URL extraction + decode round-trip fidelity
    const shareUrl = buildGhostShareUrl(code, 'https://blueskycircuit.example/');
    const extracted = extractGhostCodeFromHash(new URL(shareUrl).hash);
    assert(extracted === code, 'extractGhostCodeFromHash failed to round-trip code from share URL');

    const decoded = await decodeGhostCode(shareUrl);
    assert(decoded.trackId === ghost.trackId && decoded.carId === ghost.carId, 'Decoded ghost track/car mismatch');
    assert(decoded.lapMs === ghost.lapMs && decoded.handle === 'TESTDRIVER', 'Decoded ghost lapMs/handle mismatch');
    assert(decoded.samples.length === ghost.samples.length, 'Decoded ghost sample count mismatch');
    let maxSErr = 0;
    let maxDErr = 0;
    for (let i = 0; i < ghost.samples.length; i++) {
      maxSErr = Math.max(maxSErr, Math.abs(decoded.samples[i].s - ghost.samples[i].s));
      maxDErr = Math.max(maxDErr, Math.abs(decoded.samples[i].d - ghost.samples[i].d));
    }
    assert(maxSErr < 0.12 && maxDErr < 0.02, `Quantization error out of spec: maxS=${maxSErr}, maxD=${maxDErr}`);

    // Tampered checksum & invalid code MUST be rejected cleanly
    const midIdx = Math.floor(code.length / 2);
    const flippedChar = code[midIdx] === 'A' ? 'B' : 'A';
    const tampered = code.slice(0, midIdx) + flippedChar + code.slice(midIdx + 1);
    let rejectedTamper = false;
    try {
      await decodeGhostCode(tampered);
    } catch {
      rejectedTamper = true;
    }
    assert(rejectedTamper, 'Tampered ghost code bypassed CRC32 validation!');

    let rejectedGarbage = false;
    try {
      await decodeGhostCode('NOT_A_GHOST_CODE');
    } catch {
      rejectedGarbage = true;
    }
    assert(rejectedGarbage, 'Malformed ghost code was not rejected');

    // Par Ghost synthesis & live split delta sign verification
    const goldGhost = synthesizeParGhost(sim.spline, 'gold', MILESTONE_1_CARS[0].id);
    const bronzeGhost = synthesizeParGhost(sim.spline, 'bronze', MILESTONE_1_CARS[0].id);
    assert(goldGhost.lapMs < bronzeGhost.lapMs, 'Gold Par Ghost must be faster than Bronze');
    const poseAtWrap = sampleGhostAtTime(goldGhost, sim.spline, goldGhost.lapMs + 350);
    assert(Number.isFinite(poseAtWrap.pos.x) && Number.isFinite(poseAtWrap.pos.z), 'Par ghost wrap pose non-finite');
    const aheadDelta = computeGhostDeltaMs(goldGhost, sim.spline.totalLength * 0.5, goldGhost.lapMs * 0.4, sim.spline.totalLength);
    const behindDelta = computeGhostDeltaMs(goldGhost, sim.spline.totalLength * 0.5, goldGhost.lapMs * 0.65, sim.spline.totalLength);
    assert(aheadDelta !== null && aheadDelta < 0 && behindDelta !== null && behindDelta > 0, 'Ghost split delta sign wrong');

    // LocalLeaderboardProvider ordering, deduplication & ATProto schema check
    const lb = new LocalLeaderboardProvider();
    await lb.submitRun({ handle: 'SLOW', trackId: ghost.trackId, carId: ghost.carId, lapMs: 31000, sectorMs: [], simVersion: ghost.simVersion });
    const imp1 = await lb.importGhostCode(code);
    const imp2 = await lb.importGhostCode(code);
    assert(imp1.record.id === imp2.record.id, 'Duplicate ghost code import failed to deduplicate');
    assert(imp1.record.$type === ATPROTO_LAP_NSID, 'Leaderboard record missing ATProto $type');
    const board = await lb.fetchTopRuns(ghost.trackId, 10);
    assert(board.length === 2 && board[0].lapMs <= board[1].lapMs, 'Leaderboard failed to sort fastest-first');

    console.log(
      `[GHOST] 20Hz codec OK: ${ghost.samples.length} frames -> ${code.length} chars BSC1 | ` +
        `maxSErr=${maxSErr.toFixed(3)}m | CRC tamper rejected | Par ghosts & IndexedDB/LB OK`,
    );
  }

  // 6. Milestone 2: Championship progression & unlock invariants + save serialization round-trip
  {
    const baseSave = createDefaultSaveData(MILESTONE_1_TRACKS, MILESTONE_1_CARS);
    assert(baseSave.unlockedTrackIds.length === 1, 'Expected only track 1 unlocked initially in Championship');

    // Finishing 8th should NOT unlock next track or car
    const noUnlock = applyRaceProgression(baseSave, {
      trackId: MILESTONE_1_TRACKS[0].id,
      finishPosition: 8,
      bestLapMs: 36000,
      tracks: MILESTONE_1_TRACKS,
      cars: MILESTONE_1_CARS,
      isChampionship: true,
    });
    assert(noUnlock.newlyUnlockedTracks.length === 0 && noUnlock.newlyUnlockedCars.length === 0, '8th place wrongly unlocked items');

    // Finishing 2nd in Round 1 MUST unlock Circuit 2 and next locked car
    const podium = applyRaceProgression(noUnlock.next, {
      trackId: MILESTONE_1_TRACKS[0].id,
      finishPosition: 2,
      bestLapMs: 28000,
      tracks: MILESTONE_1_TRACKS,
      cars: MILESTONE_1_CARS,
      isChampionship: true,
    });
    assert(podium.newlyUnlockedTracks.includes(MILESTONE_1_TRACKS[1].id), 'Top-3 failed to unlock Circuit 2');
    assert(podium.newlyUnlockedCars.length === 1, 'Top-3 failed to unlock next locked chassis');

    // Full 3-round Championship Cup standings & serialization round-trip
    let cup = createChampionshipSession('world-showcase', 'WORLD SHOWCASE CUP', MILESTONE_1_TRACKS, MILESTONE_1_CARS[0].id, 'MIKE');
    for (let r = 0; r < 3; r++) {
      cup = recordChampionshipRound(cup, [
        { id: 'player', name: 'MIKE', isPlayer: true, carId: MILESTONE_1_CARS[0].id, position: r === 1 ? 2 : 1 },
        { id: 'ai-1', name: 'K. SATO', isPlayer: false, carId: MILESTONE_1_CARS[1].id, position: r === 1 ? 1 : 2 },
      ]);
    }
    assert(cup.completed, 'Cup should be marked completed after 3 rounds');
    const fin = finalizeChampionshipCup(podium.next, cup);
    assert(fin.finalRank === 1 && fin.cupMedal === 'gold', `Expected 1st/gold cup finish, got rank=${fin.finalRank} medal=${fin.cupMedal}`);
    const roundTripped = deserializeSaveData(serializeSaveData(fin.next), MILESTONE_1_TRACKS, MILESTONE_1_CARS);
    assert(
      roundTripped.cupResults['world-showcase']?.bestPoints === 26 &&
        roundTripped.unlockedTrackIds.includes(MILESTONE_1_TRACKS[1].id),
      'SaveData serialize/deserialize round-trip lost progress',
    );
    console.log(`[CHAMP] Progression & 3-round Cup OK: 26 pts (GOLD), unlocks & persistence round-trip verified`);
  }

  // 7. Milestone 2: Multi-Human 4P Split-Screen independent input verification
  {
    const sim = new RaceSimulation({
      track: MILESTONE_1_TRACKS[0],
      playerSpec: MILESTONE_1_CARS[0],
      humanSpecs: MILESTONE_1_CARS,
      humanNames: ['P1', 'P2', 'P3', 'P4'],
      allSpecs: MILESTONE_1_CARS,
      aiCount: 8,
      difficulty: 'pro',
      laps: 3,
      manualTransmission: false,
      rngSeed: 55,
    });
    sim.phase = 'racing';
    sim.countdownSec = 0;
    assert(sim.humanCars.length === 4 && sim.cars.length === 12, 'Expected 4 humans + 8 AI = 12 cars');

    const [p1, p2, p3, p4] = sim.humanCars;
    const p1StartD = p1.d;
    const p4StartD = p4.d;

    for (let i = 0; i < Math.ceil(1.6 / FIXED_DT); i++) {
      sim.step(FIXED_DT, [
        { throttle: 1, brake: 0, steer: 0, drift: false },   // P1 full gas straight
        { throttle: 0.4, brake: 0, steer: 0, drift: false }, // P2 light gas
        { throttle: 0, brake: 1, steer: 0, drift: false },   // P3 stationary/brake
        { throttle: 1, brake: 0, steer: -0.7, drift: false },// P4 full gas steering right (+d)
      ]);
    }
    const p1DeltaD = p1.d - p1StartD;
    const p4DeltaD = p4.d - p4StartD;
    assert(
      p1.speed > p2.speed + 8 && p2.speed > p3.speed + 5 && p4DeltaD > p1DeltaD + 3.0,
      `4P split-screen inputs failed independence: speeds=[${sim.humanCars.map((c) => c.speed.toFixed(1)).join(', ')}], dDelta=[${p1DeltaD.toFixed(1)}, ${p4DeltaD.toFixed(1)}]`,
    );
    console.log(
      `[SPLIT] 4P + 8 AI independent control OK: P1=${(p1.speed * 3.6).toFixed(0)}km/h, ` +
        `P2=${(p2.speed * 3.6).toFixed(0)}km/h, P3=${(p3.speed * 3.6).toFixed(0)}km/h, P4 dShift=+${p4DeltaD.toFixed(1)}m`,
    );
  }

  console.log('\nALL HEADLESS SIMULATION CHECKS PASSED!');
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
