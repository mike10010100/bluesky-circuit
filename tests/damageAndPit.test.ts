import { describe, expect, it } from 'vitest';
import { ALL_CARS, PROGRESS_CARS } from '../src/content/cars';
import { ALL_TRACKS } from '../src/content/tracks';
import { computeAiInput } from '../src/sim/ai';
import {
  applyCarCollisionDamage,
  applyRemoteBumpDamage,
  applyWallImpactDamage,
  getAiPitLaneOverride,
  getCarArmorFactor,
  getDamagePerformanceScales,
  getPitStripBounds,
  isPointInPitStrip,
  stepCarPitRepair,
} from '../src/sim/damage';
import { resolveCarInteractions, stepCarPhysics } from '../src/sim/physics';
import { RaceSimulation } from '../src/sim/raceState';
import { TrackSpline } from '../src/sim/spline';
import { FIXED_DT, type CarState, type TrackDefinition } from '../src/sim/types';

function makeSim(
  track: TrackDefinition,
  opts?: { damageEnabled?: boolean; timeAttack?: boolean; aiCount?: number },
) {
  return new RaceSimulation({
    track,
    playerSpec: ALL_CARS[0],
    allSpecs: PROGRESS_CARS,
    aiCount: opts?.aiCount ?? 3,
    difficulty: 'pro',
    raceCc: 200,
    laps: 3,
    manualTransmission: false,
    playerName: 'TEST',
    rngSeed: 77,
    timeAttack: opts?.timeAttack ?? false,
    damageEnabled: opts?.damageEnabled ?? true,
  });
}

describe('Arcade Chassis Damage & Glowing Pit Repair Strip', () => {
  it('places deterministic Pit Repair Strip cleanly on all 54 tracks (including stunt tracks)', () => {
    for (const track of ALL_TRACKS) {
      const spline = new TrackSpline(track);
      const bounds = getPitStripBounds(spline);
      // Cached identity check
      expect(getPitStripBounds(spline)).toBe(bounds);
      expect(bounds.endS - bounds.startS).toBeGreaterThanOrEqual(40);
      expect(bounds.dMin).toBeGreaterThanOrEqual(3.8); // wide lane, cleanly outside +/-3.4m grid boxes
      expect(bounds.dMax - bounds.dMin).toBeGreaterThanOrEqual(4.8);
      expect(isPointInPitStrip((bounds.startS + bounds.endS) * 0.5, bounds.dCenter, bounds)).toBe(
        true,
      );
      // Tire-overlap forgiveness on inside edge & shoulder tolerance on outside edge
      expect(
        isPointInPitStrip((bounds.startS + bounds.endS) * 0.5, bounds.dMin - 0.85, bounds),
      ).toBe(true);
      expect(
        isPointInPitStrip((bounds.startS + bounds.endS) * 0.5, bounds.dMax + 0.9, bounds),
      ).toBe(true);
      expect(isPointInPitStrip(bounds.startS - 1, bounds.dCenter, bounds)).toBe(false);
      expect(isPointInPitStrip((bounds.startS + bounds.endS) * 0.5, 0, bounds)).toBe(false);
    }
  });

  it('gives heavier muscle/rally chassis better armor than light open-wheel formula cars', () => {
    const formula = ALL_CARS.find((c) => c.archetype === 'formula')!;
    const rally = ALL_CARS.find((c) => c.buildCategory === 'rally')!;
    const muscle = ALL_CARS.find((c) => c.archetype === 'muscle' || c.archetype === 'raidtruck')!;
    expect(getCarArmorFactor(formula)).toBeGreaterThan(getCarArmorFactor(rally));
    expect(getCarArmorFactor(formula)).toBeGreaterThan(getCarArmorFactor(muscle));
  });

  it('applies zero performance penalty above 60% health and caps limp penalty at -14% speed / -8% grip', () => {
    expect(getDamagePerformanceScales(1.0, true)).toEqual({ topSpeedScale: 1, gripScale: 1 });
    expect(getDamagePerformanceScales(0.6, true)).toEqual({ topSpeedScale: 1, gripScale: 1 });
    expect(getDamagePerformanceScales(0.1, false)).toEqual({ topSpeedScale: 1, gripScale: 1 });

    const mid = getDamagePerformanceScales(0.3, true);
    expect(mid.topSpeedScale).toBeCloseTo(0.93, 4);
    expect(mid.gripScale).toBeCloseTo(0.96, 4);

    const floor = getDamagePerformanceScales(0, true);
    expect(floor.topSpeedScale).toBeCloseTo(0.86, 4);
    expect(floor.gripScale).toBeCloseTo(0.92, 4);
  });

  it('taxes the rear-end rammer (1.55x) far more than the victim (0.45x) and ignores light taps', () => {
    const sim = makeSim(ALL_TRACKS[0], { damageEnabled: true, aiCount: 2 });
    const [a, b] = sim.cars;
    a.spec = ALL_CARS[0];
    b.spec = ALL_CARS[0];

    // Disabled mode -> zero damage
    applyCarCollisionDamage(a, b, 20, true, true, false);
    expect(a.health).toBe(1);
    expect(b.health).toBe(1);

    // Light tap < 6.5 m/s -> zero damage
    applyCarCollisionDamage(a, b, 5.5, true, true, true);
    expect(a.health).toBe(1);
    expect(b.health).toBe(1);

    // Hard rear-end slam where A is aggressor
    applyCarCollisionDamage(a, b, 18, true, true, true);
    const lossA = 1 - a.health;
    const lossB = 1 - b.health;
    expect(lossA).toBeGreaterThan(0.15);
    expect(lossB).toBeGreaterThan(0.04);
    expect(lossA / lossB).toBeCloseTo(1.55 / 0.45, 2);

    // Cooldown prevents stacking on immediate next frame
    const prevA = a.health;
    applyCarCollisionDamage(a, b, 22, true, true, true);
    expect(a.health).toBe(prevA);

    // Side slam when B is aggressor
    a.damageCooldown = 0;
    b.damageCooldown = 0;
    a.health = 1;
    b.health = 1;
    applyCarCollisionDamage(a, b, 14, false, false, true);
    expect(1 - b.health).toBeGreaterThan(1 - a.health);
  });

  it('applies hard barrier slam damage only above 12 m/s and supports victim-protected P2P bumps', () => {
    const sim = makeSim(ALL_TRACKS[0], { damageEnabled: true, aiCount: 1 });
    const car = sim.playerCar;

    applyWallImpactDamage(car, 9.5, true);
    expect(car.health).toBe(1);

    applyWallImpactDamage(car, 22, false);
    expect(car.health).toBe(1);

    applyWallImpactDamage(car, 22, true);
    expect(car.health).toBeLessThan(0.95);

    car.damageCooldown = 0;
    const hBefore = car.health;
    applyRemoteBumpDamage(car, 3, 1, 0.2, true); // below hitMag/speed thresholds -> no damage
    expect(car.health).toBe(hBefore);

    applyRemoteBumpDamage(car, 14, 4, 0.85, true);
    expect(car.health).toBeLessThan(hBefore);

    // Remote cars never accumulate local damage
    const remoteCar: CarState = { ...car, isRemoteHuman: true, health: 1, damageCooldown: 0 };
    applyWallImpactDamage(remoteCar, 30, true);
    expect(remoteCar.health).toBe(1);
  });

  it('heals inside the Pit Repair Strip, caps lane speed smoothly, and grants 100% exit boost', () => {
    const sim = makeSim(ALL_TRACKS[0], { damageEnabled: true, aiCount: 0 });
    const car = sim.playerCar;
    const strip = getPitStripBounds(sim.spline);
    car.lap = 1;
    car.s = strip.startS + 10;
    car.d = strip.dCenter;
    car.yOffset = 0;
    car.offTrack = false;
    car.health = 0.55;
    car.damageCooldown = 0.2;

    const perf = stepCarPitRepair(car, sim.spline, 0.1, true);
    expect(car.inPitRepair).toBe(true);
    expect(car.health).toBeGreaterThan(0.63);
    expect(car.damageCooldown).toBeCloseTo(0.1, 4);
    expect(perf.topSpeedScale).toBeCloseTo(0.86, 2); // forgiving 0.86 high-speed arcade pit cap

    // Grazing the right shoulder / offTrack inside the Pit Strip MUST still heal uninterrupted
    car.offTrack = true;
    car.d = strip.dMax + 0.6;
    const hBeforeShoulder = car.health;
    stepCarPitRepair(car, sim.spline, 0.1, true);
    expect(car.inPitRepair).toBe(true);
    expect(car.health).toBeGreaterThan(hBeforeShoulder);
    car.offTrack = false;
    car.d = strip.dCenter;

    // Finish healing to 100% -> triggers pitRepairFlash + exit boost!
    car.health = 0.96;
    car.boostTimer = 0;
    stepCarPitRepair(car, sim.spline, 0.1, true);
    expect(car.health).toBe(1);
    expect(car.pitRepairFlash).toBe(1);
    expect(car.boostTimer).toBeGreaterThanOrEqual(0.45);

    // Leaving pit strip decays pitRepairFlash cleanly
    car.d = 0;
    stepCarPitRepair(car, sim.spline, 0.2, true);
    expect(car.inPitRepair).toBe(false);
    expect(car.pitRepairFlash).toBeLessThan(1);

    // Disabled damage resets pit flags and returns unit scales
    car.inPitRepair = true;
    car.pitRepairFlash = 0.5;
    const offPerf = stepCarPitRepair(car, sim.spline, 0.1, false);
    expect(offPerf).toEqual({ topSpeedScale: 1, gripScale: 1 });
    expect(car.inPitRepair).toBe(false);
    expect(car.pitRepairFlash).toBe(0);
  });

  it('guides heavily damaged AI cars into the Pit Repair Strip and integrates cleanly with physics & interactions', () => {
    const sim = makeSim(ALL_TRACKS[0], { damageEnabled: true, aiCount: 2 });
    const [player, rival] = sim.cars;
    const strip = getPitStripBounds(sim.spline);

    // Healthy AI ignores pit strip
    rival.lap = 1;
    rival.health = 0.9;
    rival.s = sim.spline.wrapS(strip.startS - 40);
    expect(getAiPitLaneOverride(rival, sim.spline, true)).toBeNull();
    expect(getAiPitLaneOverride(rival, sim.spline, false)).toBeNull();

    // Damaged AI approaching pit strip targets strip.dCenter
    rival.health = 0.3;
    expect(getAiPitLaneOverride(rival, sim.spline, true)).toBe(strip.dCenter);
    const aiInput = computeAiInput(rival, sim.cars, player, sim.spline, 'pro', FIXED_DT, 10, true);
    expect(Number.isFinite(aiInput.steer)).toBe(true);

    // Damaged AI already inside strip stays centered in strip
    rival.s = strip.startS + 15;
    expect(getAiPitLaneOverride(rival, sim.spline, true)).toBe(strip.dCenter);

    // Full end-to-end physics collision inflicts real nose-biased damage when damageEnabled=true
    player.lap = 1;
    player.health = 1;
    player.damageCooldown = 0;
    rival.health = 1;
    rival.damageCooldown = 0;
    player.s = 200;
    player.d = 0;
    player.vLong = 75;
    player.vLat = 0;
    player.psi = 0;
    rival.s = 203.2;
    rival.d = 0;
    rival.vLong = 40;
    rival.vLat = 0;
    rival.psi = 0;
    resolveCarInteractions([player, rival], sim.spline, FIXED_DT, { damageEnabled: true });
    expect(player.health).toBeLessThan(rival.health);

    // Hard wall impact through stepCarPhysics damages chassis when damageEnabled=true
    const wCar = sim.playerCar;
    wCar.health = 1;
    wCar.damageCooldown = 0;
    const smp = sim.spline.sampleAtS(300);
    wCar.s = 300;
    wCar.d = smp.halfWidth + sim.spline.def.wallOffset + 0.5;
    wCar.psi = -0.6;
    wCar.vLong = 55;
    wCar.vLat = 0;
    wCar.speed = 55;
    stepCarPhysics(
      wCar,
      { throttle: 1, brake: 0, steer: 0, drift: false },
      sim.spline,
      FIXED_DT,
      5,
      3,
      false,
      false,
      true,
    );
    expect(wCar.health).toBeLessThan(1);
  });

  it('keeps Time Attack strictly damage-free and bit-exact regardless of damageEnabled flag', () => {
    const simOff = makeSim(ALL_TRACKS[0], { timeAttack: true, damageEnabled: false, aiCount: 0 });
    const simAttemptOn = makeSim(ALL_TRACKS[0], {
      timeAttack: true,
      damageEnabled: true,
      aiCount: 0,
    });
    const inp = { throttle: 1, brake: 0, steer: 0.15, drift: false };
    for (let i = 0; i < 420; i++) {
      simOff.step(FIXED_DT, inp);
      simAttemptOn.step(FIXED_DT, inp);
    }
    expect(simAttemptOn.playerCar.s).toBe(simOff.playerCar.s);
    expect(simAttemptOn.playerCar.d).toBe(simOff.playerCar.d);
    expect(simAttemptOn.playerCar.speed).toBe(simOff.playerCar.speed);
    expect(simAttemptOn.playerCar.health).toBe(1);
    expect(simAttemptOn.playerCar.inPitRepair).toBe(false);
  });

  it('handles tracks with split dividers and stunt gaps cleanly when searching pit strip candidates', () => {
    const stuntTracks = ALL_TRACKS.filter((t) => t.isStunt);
    expect(stuntTracks.length).toBeGreaterThan(0);
    for (const tr of stuntTracks) {
      const spline = new TrackSpline(tr);
      const strip = getPitStripBounds(spline);
      // Verify midpoint is not on a vertical loop
      expect(Boolean(spline.sampleAtS((strip.startS + strip.endS) * 0.5).isLoop)).toBe(false);
    }
  });
});
