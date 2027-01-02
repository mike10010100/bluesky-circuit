import { describe, expect, it } from 'vitest';
import { PROGRESS_CARS } from '../src/content/cars';
import { ALL_TRACKS } from '../src/content/tracks';
import {
  decodeManualSignalCode,
  encodeManualSignalCode,
  isValidP2PReaction,
  P2P_REACTIONS,
  rollP2PTrackVoteOptions,
  tallyP2PTrackVotes,
} from '../src/net/protocol';
import {
  applyCarElimination,
  COMBO_DECAY_SEC,
  computeCheckpointExtendSec,
  computeCheckpointRushStartSec,
  createArcadeModeState,
  findLowestActiveCar,
  getComboLiveScore,
  shouldSuppressRemoteContact,
  START_GHOST_SHIELD_SEC,
  stepArcadeRulesetTick,
} from '../src/sim/arcadeModes';
import { RaceSimulation } from '../src/sim/raceState';
import { FIXED_DT, SIM_VERSION, type TrackDefinition } from '../src/sim/types';

const riviera = ALL_TRACKS[0];
const carA = PROGRESS_CARS[0];
const carB = PROGRESS_CARS[1];

describe('Sprint C: Start-Line Ghost Shield, Quick Reactions & 3-Card Track Voting', () => {
  it('suppresses P2P contact during the 3.5s start-line ghost shield without affecting offline races', () => {
    expect(shouldSuppressRemoteContact(true, false, 0.0)).toBe(true);
    expect(shouldSuppressRemoteContact(true, false, START_GHOST_SHIELD_SEC - 0.05)).toBe(true);
    expect(shouldSuppressRemoteContact(true, false, START_GHOST_SHIELD_SEC)).toBe(false);
    expect(shouldSuppressRemoteContact(true, true, 12.0)).toBe(true);
    expect(shouldSuppressRemoteContact(false, false, 0.2)).toBe(false);

    const sim = new RaceSimulation({
      track: riviera,
      playerSpec: carA,
      allSpecs: [carA, carB],
      aiCount: 0,
      difficulty: 'pro',
      laps: 3,
      manualTransmission: false,
      rngSeed: 7,
      onlinePeers: [
        { slot: 0, handle: 'alice.bsky.social', spec: carA, isLocal: true },
        { slot: 1, handle: 'bob.bsky.social', spec: carB, isLocal: false },
      ],
      noRemoteContact: false,
      damageEnabled: true,
    });
    sim.phase = 'racing';
    sim.countdownSec = 0;
    sim.raceTimeSec = 1.0;
    sim.cars[1].s = sim.playerCar.s + 2.0;
    sim.cars[1].d = sim.playerCar.d + 1.0;

    expect(sim.startGhostShieldRemainingSec).toBeCloseTo(2.5, 2);
    expect(sim.applyRemoteBump(1, 5, 3, 1, 0.5)).toBe(false);

    sim.raceTimeSec = 4.0;
    expect(sim.startGhostShieldRemainingSec).toBe(0);
    expect(sim.applyRemoteBump(1, 5, 3, 1, 0.5)).toBe(true);
  });

  it('validates P2P quick reactions and round-trips elimination ruleset in manual signal codes', async () => {
    expect(P2P_REACTIONS).toHaveLength(4);
    for (const r of P2P_REACTIONS) {
      expect(isValidP2PReaction(r.id)).toBe(true);
    }
    expect(isValidP2PReaction('spam')).toBe(false);
    expect(isValidP2PReaction(null)).toBe(false);

    const code = await encodeManualSignalCode({
      v: 1,
      kind: 'offer',
      roomId: 'BSC-KO1',
      handle: 'alice.bsky.social',
      carId: carA.id,
      trackId: riviera.id,
      laps: 3,
      aiCount: 4,
      difficulty: 'pro',
      raceCc: 200,
      noContact: false,
      damageEnabled: true,
      ruleset: 'elimination',
      sdp: 'v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\n',
    });
    const decoded = await decodeManualSignalCode(code);
    expect(decoded.ruleset).toBe('elimination');
  });

  it('rolls 3 distinct P2P track vote cards (Classic + Stunt + Custom/Wildcard) and tallies ties cleanly', () => {
    const customTrack: TrackDefinition = {
      ...riviera,
      id: 'ct-custom123',
      name: 'CUSTOM SKYLOOP',
      cupId: 'custom-tracks',
      isCustom: true,
    };
    const pool = [...ALL_TRACKS, customTrack];
    const cards = rollP2PTrackVoteOptions(pool, riviera.id, 42);
    expect(cards).toHaveLength(3);
    expect(new Set(cards.map((c) => c.trackId)).size).toBe(3);
    expect(cards.every((c) => c.trackId !== riviera.id)).toBe(true);
    expect(cards[0].tag).toBe('CLASSIC');
    expect(cards[1].tag).toBe('STUNT');
    expect(cards[2].tag).toBe('CUSTOM');

    const noCustomCards = rollP2PTrackVoteOptions(ALL_TRACKS, riviera.id, 99);
    expect(noCustomCards).toHaveLength(3);
    expect(noCustomCards[2].tag).toBe('WILDCARD');
    expect(rollP2PTrackVoteOptions([], riviera.id, 1)).toEqual([]);
    expect(rollP2PTrackVoteOptions([riviera, ALL_TRACKS[1]], riviera.id, 1)).toHaveLength(2);

    const tally = tallyP2PTrackVotes(cards, { 0: 1, 1: 2, 2: 1, 3: 99 });
    expect(tally.counts).toEqual([0, 2, 1]);
    expect(tally.winnerIndex).toBe(1);
    expect(tally.totalVotes).toBe(3);

    const tied = tallyP2PTrackVotes(cards, { 0: 0, 1: 2 });
    expect(tied.winnerIndex).toBe(0);
  });
});

describe('Sprint C: Elimination Knockout, OutRun Checkpoint Rush & Stunt Combo Attack', () => {
  it('runs Elimination Knockout to a lone survivor and syncs guest knockouts authoritatively', () => {
    const sim = new RaceSimulation({
      track: riviera,
      playerSpec: carA,
      allSpecs: [carA, carB],
      aiCount: 2,
      difficulty: 'pro',
      laps: 3,
      manualTransmission: false,
      rngSeed: 12,
      ruleset: 'elimination',
    });
    sim.phase = 'racing';
    sim.countdownSec = 0;

    // Put cars in distinct progress order: car0 ahead, car1 mid, car2 last
    sim.cars[0].totalProgress = 500;
    sim.cars[1].totalProgress = 300;
    sim.cars[2].totalProgress = 100;
    expect(findLowestActiveCar(sim.cars)?.index).toBe(2);

    // Advance timer to first elimination
    sim.arcadeMode.nextElimInSec = FIXED_DT * 0.5;
    const step1 = sim.step(
      FIXED_DT,
      { throttle: 1, brake: 0, steer: 0, drift: false },
      { autopilotPlayer: true },
    );
    expect(step1.eliminatedCar).not.toBeNull();
    expect(sim.arcadeMode.survivorsLeft).toBe(2);
    expect(sim.phase).toBe('racing');
    const firstOut = step1.eliminatedCar!;
    expect(firstOut.eliminated).toBe(true);
    expect(firstOut.position).toBe(3);

    // Advance to final elimination -> race finishes with 1 survivor!
    sim.arcadeMode.nextElimInSec = FIXED_DT * 0.5;
    const step2 = sim.step(
      FIXED_DT,
      { throttle: 1, brake: 0, steer: 0, drift: false },
      { autopilotPlayer: true },
    );
    expect(step2.eliminatedCar).not.toBeNull();
    expect(sim.arcadeMode.survivorsLeft).toBe(1);
    expect(sim.phase).toBe('finished');
    const standings = sim.getStandings();
    expect(standings[0].eliminated).toBe(false);
    expect(standings[1].eliminatedOrder).toBe(2);
    expect(standings[2].eliminatedOrder).toBe(1);

    // Online guest waits for authoritative host elim_sync
    const guestSim = new RaceSimulation({
      track: riviera,
      playerSpec: carA,
      allSpecs: [carA, carB],
      aiCount: 0,
      difficulty: 'pro',
      laps: 3,
      manualTransmission: false,
      rngSeed: 12,
      ruleset: 'elimination',
      onlineRole: 'guest',
      onlinePeers: [
        { slot: 0, handle: 'host.bsky.social', spec: carB, isLocal: false },
        { slot: 1, handle: 'guest.bsky.social', spec: carA, isLocal: true },
      ],
    });
    guestSim.phase = 'racing';
    guestSim.countdownSec = 0;
    guestSim.arcadeMode.nextElimInSec = FIXED_DT * 0.5;
    const guestStep = guestSim.step(FIXED_DT, { throttle: 1, brake: 0, steer: 0, drift: false });
    expect(guestStep.eliminatedCar).toBeNull();
    const applied = guestSim.applyRemoteElimination(guestSim.cars[0].id, 1, 20);
    expect(applied?.eliminated).toBe(true);
    expect(guestSim.phase).toBe('finished');
    expect(guestSim.applyRemoteElimination('nonexistent', 2, 20)).toBeNull();

    // Idempotent elimination check
    const idemp = applyCarElimination(
      guestSim.cars[0],
      guestSim.arcadeMode,
      guestSim.cars,
      guestSim.raceTimeSec,
    );
    expect(idemp.raceEnded).toBe(true);
  });

  it('extends time at checkpoints and coasts to TIME OVER finish in OutRun Checkpoint Rush', () => {
    const startSec = computeCheckpointRushStartSec(riviera);
    expect(startSec).toBeGreaterThanOrEqual(28);
    expect(startSec).toBeLessThanOrEqual(48);
    const ext0 = computeCheckpointExtendSec(riviera, 0);
    const ext8 = computeCheckpointExtendSec(riviera, 8);
    expect(ext0).toBeGreaterThanOrEqual(ext8);

    const sim = new RaceSimulation({
      track: riviera,
      playerSpec: carA,
      allSpecs: [carA],
      aiCount: 0,
      difficulty: 'pro',
      laps: 3,
      manualTransmission: false,
      rngSeed: 5,
      ruleset: 'checkpoint-rush',
    });
    sim.phase = 'racing';
    sim.countdownSec = 0;
    sim.playerCar.lap = 1;
    sim.arcadeMode.rushTimeLeftSec = 10;

    // Crossing sector 1 grants time extend
    sim.playerCar.checkpointMask = 1;
    const extEv = stepArcadeRulesetTick(
      sim.arcadeMode,
      sim.cars,
      sim.playerCar,
      riviera,
      12,
      0.05,
      false,
    );
    expect(extEv.checkpointExtendSec).toBeGreaterThan(6);
    expect(sim.arcadeMode.rushCheckpointsCleared).toBe(1);
    expect(sim.arcadeMode.rushTimeLeftSec).toBeGreaterThan(15);

    // Crossing lap line also extends
    sim.playerCar.lap = 2;
    sim.playerCar.checkpointMask = 0;
    const lapEv = stepArcadeRulesetTick(
      sim.arcadeMode,
      sim.cars,
      sim.playerCar,
      riviera,
      25,
      0.05,
      false,
    );
    expect(lapEv.checkpointExtendSec).toBeGreaterThan(6);
    expect(sim.arcadeMode.rushCheckpointsCleared).toBe(2);

    // Clock hitting 0 enters coast-down and finishes cleanly
    sim.arcadeMode.rushTimeLeftSec = 0.01;
    sim.playerCar.vLong = 20;
    sim.playerCar.speed = 20;
    const toEv = stepArcadeRulesetTick(
      sim.arcadeMode,
      sim.cars,
      sim.playerCar,
      riviera,
      40,
      0.05,
      false,
    );
    expect(sim.arcadeMode.rushTimeOver).toBe(true);
    expect(toEv.raceEnded).toBe(false);

    let finished = false;
    for (let i = 0; i < 40 && !finished; i++) {
      const cEv = stepArcadeRulesetTick(
        sim.arcadeMode,
        sim.cars,
        sim.playerCar,
        riviera,
        40 + i * 0.1,
        0.1,
        false,
      );
      if (cEv.raceEnded) finished = true;
    }
    expect(finished).toBe(true);
    expect(sim.playerCar.finished).toBe(true);
  });

  it('chains drifts, jumps, loops, gates, and overtakes in Stunt Combo Attack and breaks on wall hit', () => {
    const sim = new RaceSimulation({
      track: riviera,
      playerSpec: carA,
      allSpecs: [carA],
      aiCount: 2,
      difficulty: 'pro',
      laps: 3,
      manualTransmission: false,
      rngSeed: 9,
      ruleset: 'combo-attack',
    });
    const am = createArcadeModeState('combo-attack', riviera, sim.cars.length);
    const p = sim.playerCar;
    p.speed = 55;
    p.isDrifting = true;
    p.driftAngle = 0.45;
    p.yOffset = 1.4;
    p.airTime = 0.8;
    p.onLoop = true;
    p.padBoostTimer = 1.0;
    p.smashedGateMask = 1;
    p.position = 1;

    stepArcadeRulesetTick(am, sim.cars, p, riviera, 5, 0.5, false);
    // Land from jump & exit loop
    p.yOffset = 0;
    p.onLoop = false;
    stepArcadeRulesetTick(am, sim.cars, p, riviera, 5.5, 0.25, false);
    expect(am.comboChainScore).toBeGreaterThan(1500);
    expect(am.comboMultiplier).toBeGreaterThan(1);
    expect(getComboLiveScore(am)).toBeGreaterThan(am.comboChainScore);

    // Let combo decay cleanly -> banks score!
    p.isDrifting = false;
    const bankEv = stepArcadeRulesetTick(am, sim.cars, p, riviera, 9, COMBO_DECAY_SEC + 0.1, false);
    expect(bankEv.comboBankedDelta).toBeGreaterThan(0);
    expect(am.comboBankedScore).toBe(bankEv.comboBankedDelta);
    expect(am.comboChainScore).toBe(0);

    // Build a new chain then smash wall -> breaks unbanked chain!
    p.isDrifting = true;
    stepArcadeRulesetTick(am, sim.cars, p, riviera, 10, 0.5, false);
    expect(am.comboChainScore).toBeGreaterThan(0);
    p.wallScraping = 0.8;
    const breakEv = stepArcadeRulesetTick(am, sim.cars, p, riviera, 10.2, 0.1, false);
    expect(breakEv.comboBroken).toBe(true);
    expect(am.comboChainScore).toBe(0);
    expect(am.comboMultiplier).toBe(1);

    // Expire remaining clock -> banks final chain and finishes race
    p.wallScraping = 0;
    p.isDrifting = true;
    stepArcadeRulesetTick(am, sim.cars, p, riviera, 89.5, 0.2, false);
    am.comboTimeLeftSec = 0.05;
    const endEv = stepArcadeRulesetTick(am, sim.cars, p, riviera, 90, 0.1, false);
    expect(endEv.raceEnded).toBe(true);
    expect(p.finished).toBe(true);
  });

  it('keeps Time Attack strictly on SIM_VERSION 0.6.0 standard ruleset', () => {
    expect(SIM_VERSION).toBe('0.6.0');
    const taSim = new RaceSimulation({
      track: riviera,
      playerSpec: carA,
      allSpecs: [carA],
      aiCount: 5,
      difficulty: 'pro',
      laps: 3,
      manualTransmission: false,
      timeAttack: true,
      ruleset: 'elimination',
    });
    expect(taSim.arcadeMode.ruleset).toBe('standard');
    expect(taSim.cars).toHaveLength(1);
    const noop = stepArcadeRulesetTick(
      taSim.arcadeMode,
      taSim.cars,
      taSim.playerCar,
      riviera,
      1,
      FIXED_DT,
      false,
    );
    expect(noop.raceEnded).toBe(false);
  });
});
