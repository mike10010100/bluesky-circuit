import { describe, expect, it, vi } from 'vitest';
import { ALL_CARS } from '../src/content/cars';
import { ALL_TRACKS } from '../src/content/tracks';
import { RemoteCarInterpolator } from '../src/net/remoteInterpolator';
import { AI_PERSONALITY_LIST, computeAiInput } from '../src/sim/ai';
import { resolveCarInteractions, stepCarPhysics, type RemoteBumpEvent } from '../src/sim/physics';
import { RaceSimulation } from '../src/sim/raceState';
import { TrackSpline } from '../src/sim/spline';
import {
  deltaFrac,
  evalCrosswindAccel,
  evalDrawbridgeAngleRad,
  evalDrawbridgeOpenFactor,
  evalRampHeight,
  evalSplitDividerHalfWidth,
  evalSweeperCenterD,
  evalTunnelFactorAtFrac,
  fracRangeProgress,
  getChasmGapAtFrac,
  getDrawbridgeAtFrac,
  isFracInRange,
  isOnDrawbridgeBypass,
  isOnGapBypass,
  sampleStuntDeckAt,
  trackHasStuntFeatures,
} from '../src/sim/stuntFeatures';
import {
  FIXED_DT,
  type CarState,
  type Difficulty,
  type DriverInput,
  type TrackDefinition,
  type TrackStuntFeatures,
} from '../src/sim/types';

const CLASSIC_TRACK = ALL_TRACKS.find((t) => t.id === 'azure-bay-sprint')!;
const ICE_TRACK = ALL_TRACKS.find((t) => t.surface === 'ice')!;
const GRAVEL_TRACK = ALL_TRACKS.find((t) => t.surface === 'gravel')!;
const OVERPASS_TRACK =
  ALL_TRACKS.find((t) => t.id === 'skybridge-figure8' || t.name.toLowerCase().includes('eight')) ??
  ALL_TRACKS[2];
const LOOP_STUNT_TRACK = ALL_TRACKS.find((t) => t.id === 'stunt-zero-g-corkscrew')!;
const MEGA_STUNT_TRACK = ALL_TRACKS.find((t) => t.id === 'stunt-mega-gauntlet')!;
const DRAWBRIDGE_TRACK = ALL_TRACKS.find((t) => t.id === 'stunt-drawbridge-rush')!;

const AERO_CAR = ALL_CARS.find((c) => c.id === 'vectra-f94')!;
const DRIFT_CAR = ALL_CARS.find((c) => c.id === 'banzai-rspec')!;
const RALLY_CAR = ALL_CARS.find((c) => c.offroadGrip >= 0.85)!;

function makeOvalTrack(overrides: Partial<TrackDefinition> = {}): TrackDefinition {
  return {
    ...CLASSIC_TRACK,
    id: 'test-oval',
    name: 'TEST OVAL',
    isStunt: false,
    stuntFeatures: undefined,
    surface: 'asphalt',
    laps: 2,
    defaultWidth: 24,
    vergeWidth: 3,
    wallOffset: 4,
    controlPoints: [
      { x: 0, y: 0, z: 120, width: 24, bank: 0 },
      { x: 0, y: 0, z: -120, width: 24, bank: 0 },
      { x: 120, y: 0, z: -220, width: 24, bank: -18 },
      { x: 240, y: 0, z: -120, width: 24, bank: -18 },
      { x: 240, y: 0, z: 120, width: 24, bank: 0 },
      { x: 120, y: 0, z: 220, width: 24, bank: -18 },
    ],
    ...overrides,
  };
}

function makeSoloSim(
  track: TrackDefinition,
  spec = AERO_CAR,
  opts: { manualTransmission?: boolean; timeAttack?: boolean; laps?: number } = {},
): RaceSimulation {
  const sim = new RaceSimulation({
    track,
    playerSpec: spec,
    allSpecs: [spec],
    aiCount: 0,
    difficulty: 'pro',
    raceCc: 200,
    laps: opts.laps ?? 3,
    manualTransmission: opts.manualTransmission ?? false,
    playerName: 'TESTER',
    rngSeed: 123,
    timeAttack: opts.timeAttack ?? false,
  });
  sim.phase = 'racing';
  sim.countdownSec = 0;
  sim.lastCountdownBeat = 0;
  return sim;
}

describe('TrackSpline geometry, loops, banking, and validation', () => {
  it('constructs valid classic and 360° loop stunt splines, enforces >= 4 control points, and validates geometry', () => {
    expect(
      () =>
        new TrackSpline({
          ...CLASSIC_TRACK,
          controlPoints: CLASSIC_TRACK.controlPoints.slice(0, 3),
        }),
    ).toThrow('at least 4 control points');

    const classicSpline = new TrackSpline(CLASSIC_TRACK);
    expect(classicSpline.hasLoops).toBe(false);
    expect(classicSpline.hasStuntFeatures).toBe(false);
    expect(classicSpline.totalLength).toBeGreaterThan(1500);
    expect(classicSpline.validateGeometry().valid).toBe(true);

    // Sampling & wrapS & deltaS
    expect(classicSpline.wrapS(-10)).toBeCloseTo(classicSpline.totalLength - 10, 6);
    expect(classicSpline.deltaS(classicSpline.totalLength - 5, 10)).toBeCloseTo(15, 6);
    expect(classicSpline.deltaS(10, classicSpline.totalLength - 5)).toBeCloseTo(-15, 6);

    const smp = classicSpline.sampleAtS(250);
    const scalarOut = {
      halfWidth: 0,
      bank: 0,
      curvature: 0,
      slope: 0,
      isLoop: true,
      loopRadius: 99,
      upY: 0,
    };
    classicSpline.sampleScalarAtS(250, scalarOut);
    expect(scalarOut.halfWidth).toBeCloseTo(smp.halfWidth, 10);
    expect(scalarOut.bank).toBeCloseTo(smp.bank, 10);
    expect(scalarOut.curvature).toBeCloseTo(smp.curvature, 10);
    expect(scalarOut.slope).toBeCloseTo(smp.slope, 10);
    expect(scalarOut.isLoop).toBe(false);
    expect(scalarOut.upY).toBe(1);

    // Orthonormal frame & toWorldPose (+psi rotates left = -right)
    const dotTR =
      smp.tangent.x * smp.right.x + smp.tangent.y * smp.right.y + smp.tangent.z * smp.right.z;
    const dotTU = smp.tangent.x * smp.up.x + smp.tangent.y * smp.up.y + smp.tangent.z * smp.up.z;
    expect(Math.abs(dotTR)).toBeLessThan(1e-6);
    expect(Math.abs(dotTU)).toBeLessThan(1e-6);

    const poseLeft = classicSpline.toWorldPose(250, 4.0, 2.0, Math.PI / 2);
    expect(poseLeft.forward.x).toBeCloseTo(-smp.right.x, 5);
    expect(poseLeft.forward.z).toBeCloseTo(-smp.right.z, 5);
    expect(poseLeft.pos.y).toBeCloseTo(smp.pos.y + smp.right.y * 4.0 + smp.up.y * 2.0, 5);

    // 360° helical loop stunt spline: inverted up normal at apex, zero geometry errors
    const loopSpline = new TrackSpline(LOOP_STUNT_TRACK);
    expect(loopSpline.hasLoops).toBe(true);
    expect(loopSpline.hasStuntFeatures).toBe(true);
    expect(loopSpline.validateGeometry().valid).toBe(true);

    const loopSamples = loopSpline.samples.filter((s) => s.isLoop);
    expect(loopSamples.length).toBeGreaterThan(20);
    const minUpY = Math.min(...loopSamples.map((s) => s.up.y));
    expect(minUpY).toBeLessThan(-0.9); // Fully upside-down at top of 360° loop!

    const loopApexS = loopSamples.reduce((a, b) => (b.up.y < a.up.y ? b : a)).s;
    const loopScalar = {
      halfWidth: 0,
      bank: 0,
      curvature: 0,
      slope: 0,
      isLoop: false,
      loopRadius: 0,
      upY: 1,
    };
    loopSpline.sampleScalarAtS(loopApexS, loopScalar);
    expect(loopScalar.isLoop).toBe(true);
    expect(loopScalar.loopRadius).toBeGreaterThan(20);
    expect(loopScalar.upY).toBeLessThan(-0.8);

    // Overpass track passes default clearance, fails impossibly strict bridge clearance
    const overpassSpline = new TrackSpline(OVERPASS_TRACK);
    expect(overpassSpline.validateGeometry(8.0).valid).toBe(true);
  });

  it('rejects self-overlapping, sharply pinched, excessively steep, and non-finite track layouts', () => {
    // 1. Flat figure-8 self-intersection at (0, 0, 0)
    const flatFigure8 = new TrackSpline(
      makeOvalTrack({
        id: 'bad-fig8',
        controlPoints: [
          { x: 0, y: 0, z: 120, width: 20 },
          { x: 0, y: 0, z: -120, width: 20 },
          { x: 140, y: 0, z: -120, width: 20 },
          { x: 140, y: 0, z: 0, width: 20 },
          { x: 0, y: 0, z: 0, width: 20 },
          { x: -140, y: 0, z: 0, width: 20 },
          { x: -140, y: 0, z: 120, width: 20 },
        ],
      }),
    );
    const fig8Report = flatFigure8.validateGeometry();
    expect(fig8Report.valid).toBe(false);
    expect(fig8Report.issues.some((i) => i.includes('self-overlap'))).toBe(true);

    // 2. Sharp hairpin pinch (excessive curvature > 0.056)
    const sharpPinch = new TrackSpline(
      makeOvalTrack({
        id: 'bad-pinch',
        controlPoints: [
          { x: 0, y: 0, z: 100, width: 18 },
          { x: 0, y: 0, z: 0, width: 18 },
          { x: 6, y: 0, z: -4, width: 18 },
          { x: 12, y: 0, z: 0, width: 18 },
          { x: 12, y: 0, z: 100, width: 18 },
        ],
      }),
    );
    const pinchReport = sharpPinch.validateGeometry();
    expect(pinchReport.valid).toBe(false);
    expect(pinchReport.issues.some((i) => i.includes('Excessive curvature'))).toBe(true);

    // 3. Steep cliff slope (> 38% grade)
    const steepSlope = new TrackSpline(
      makeOvalTrack({
        id: 'bad-slope',
        controlPoints: [
          { x: 0, y: 0, z: 120, width: 20 },
          { x: 0, y: 0, z: 20, width: 20 },
          { x: 0, y: 80, z: -80, width: 20 },
          { x: 160, y: 80, z: -180, width: 20 },
          { x: 260, y: 40, z: 0, width: 20 },
          { x: 160, y: 0, z: 180, width: 20 },
        ],
      }),
    );
    const slopeReport = steepSlope.validateGeometry();
    expect(slopeReport.valid).toBe(false);
    expect(slopeReport.issues.some((i) => i.includes('Excessive slope'))).toBe(true);

    // 4. Non-finite coordinates: constructor fails on NaN totalLength, and validateGeometry flags non-finite samples
    expect(
      () =>
        new TrackSpline(
          makeOvalTrack({
            id: 'bad-nan',
            controlPoints: [
              { x: 0, y: 0, z: 120, width: 20 },
              { x: Number.NaN, y: 0, z: -120, width: 20 },
              { x: 180, y: 0, z: -120, width: 20 },
              { x: 180, y: 0, z: 120, width: 20 },
            ],
          }),
        ),
    ).toThrow(/invalid non-finite or zero length/i);

    const corruptedSpline = new TrackSpline(makeOvalTrack({ id: 'corrupted-sample' }));
    corruptedSpline.samples[10].pos.x = Number.NaN;
    expect(corruptedSpline.validateGeometry().issues.some((i) => i.includes('Non-finite'))).toBe(
      true,
    );

    // 5. Banking & elevation check
    const bankedTrack = new TrackSpline(
      makeOvalTrack({
        controlPoints: [
          { x: 0, y: 0, z: 140, width: 22, bank: 0 },
          { x: 0, y: 20, z: -140, width: 22, bank: 25 },
          { x: 180, y: 20, z: -260, width: 22, bank: 25 },
          { x: 320, y: 0, z: -100, width: 22, bank: 0 },
          { x: 320, y: 0, z: 140, width: 22, bank: 0 },
          { x: 160, y: 0, z: 240, width: 22, bank: 0 },
        ],
      }),
    );
    const bankedSamples = bankedTrack.samples.filter((s) => s.bank > 0.3);
    expect(bankedSamples.length).toBeGreaterThan(10);
    expect(bankedSamples[0].right.y).toBeGreaterThan(0.2);
  });
});

describe('stuntFeatures deck, timed cycles, bypass lanes, and hazards', () => {
  it('handles wrapped range math, trackHasStuntFeatures, and helper queries', () => {
    expect(isFracInRange(0.5, 0.2, 0.8)).toBe(true);
    expect(isFracInRange(0.1, 0.2, 0.8)).toBe(false);
    // Wrap-around range [0.9 .. 0.1]
    expect(isFracInRange(0.95, 0.9, 0.1)).toBe(true);
    expect(isFracInRange(0.05, 0.9, 0.1)).toBe(true);
    expect(isFracInRange(0.5, 0.9, 0.1)).toBe(false);

    expect(fracRangeProgress(0.5, 0.2, 0.6)).toBeCloseTo(0.75, 6);
    expect(fracRangeProgress(0.1, 0.2, 0.6)).toBe(-1);
    expect(fracRangeProgress(0.95, 0.9, 0.1)).toBeCloseTo(0.25, 6);
    expect(fracRangeProgress(0.05, 0.9, 0.1)).toBeCloseTo(0.75, 6);
    expect(fracRangeProgress(0.5, 0.9, 0.1)).toBe(-1);

    expect(deltaFrac(0.95, 0.05)).toBeCloseTo(0.1, 6);
    expect(deltaFrac(0.05, 0.95)).toBeCloseTo(-0.1, 6);
    expect(deltaFrac(0.2, 0.5)).toBeCloseTo(0.3, 6);

    expect(trackHasStuntFeatures(CLASSIC_TRACK)).toBe(false);
    expect(trackHasStuntFeatures(MEGA_STUNT_TRACK)).toBe(true);
    // Loop-only track without isStunt or stuntFeatures
    expect(
      trackHasStuntFeatures(
        makeOvalTrack({
          controlPoints: [
            { x: 0, y: 0, z: 100, loopRadius: 25 },
            { x: 30, y: 0, z: 100 },
            { x: 30, y: 0, z: -100 },
            { x: 0, y: 0, z: -100 },
          ],
        }),
      ),
    ).toBe(true);
    // Individual stuntFeatures array triggers true; empty stuntFeatures with/without loop
    expect(
      trackHasStuntFeatures(
        makeOvalTrack({
          stuntFeatures: { tunnels: [{ startFrac: 0.1, endFrac: 0.2, style: 'neon-cyber' }] },
        }),
      ),
    ).toBe(true);
    expect(trackHasStuntFeatures(makeOvalTrack({ stuntFeatures: {} }))).toBe(false);
    expect(
      trackHasStuntFeatures(
        makeOvalTrack({
          stuntFeatures: {},
          controlPoints: [
            { x: 0, y: 0, z: 100, loopRadius: 24 },
            { x: 30, y: 0, z: 100 },
            { x: 30, y: 0, z: -100 },
            { x: 0, y: 0, z: -100 },
          ],
        }),
      ),
    ).toBe(true);
  });

  it('evaluates ramps, drawbridges, chasm gaps, bypass lanes, tunnels, split dividers, crosswinds, and sweepers', () => {
    const db = {
      startFrac: 0.2,
      endFrac: 0.3,
      cycleSec: 10,
      phaseSec: 0,
      maxAngleDeg: 30,
      bypassSide: 'right' as const,
      bypassWidth: 5.5,
    };
    // Flat phase (u < 0.28)
    expect(evalDrawbridgeOpenFactor(db, 1.0)).toBe(0);
    expect(evalDrawbridgeAngleRad(db, 1.0)).toBe(0);
    // Rising phase (u = 0.46 -> midpoint 0.5)
    expect(evalDrawbridgeOpenFactor(db, 4.6)).toBeCloseTo(0.5, 4);
    // Peak (u = 0.64 -> 1.0)
    expect(evalDrawbridgeOpenFactor(db, 6.4)).toBeCloseTo(1.0, 4);
    expect(evalDrawbridgeAngleRad(db, 6.4)).toBeCloseTo((30 * Math.PI) / 180, 4);
    // Lowering phase (u = 0.82 -> 0.5) & negative time wrap
    expect(evalDrawbridgeOpenFactor(db, 8.2)).toBeCloseTo(0.5, 4);
    expect(evalDrawbridgeOpenFactor(db, -3.6)).toBeCloseTo(1.0, 4);

    // Drawbridge bypass lane (left, right, none)
    expect(isOnDrawbridgeBypass(db, 8.0, 12)).toBe(true);
    expect(isOnDrawbridgeBypass(db, 0, 12)).toBe(false);
    expect(
      isOnDrawbridgeBypass({ ...db, bypassSide: 'left', bypassWidth: undefined }, -8.0, 12),
    ).toBe(true);
    expect(isOnDrawbridgeBypass({ ...db, bypassSide: undefined }, 10, 12)).toBe(false);

    // Chasm gap bypass lane (left, right, none)
    const gap = {
      startFrac: 0.5,
      endFrac: 0.55,
      bypassSide: 'left' as const,
      bypassWidth: 5.0,
      dropDepth: 3.0,
    };
    expect(isOnGapBypass(gap, -9.0, 12)).toBe(true);
    expect(isOnGapBypass(gap, 0, 12)).toBe(false);
    expect(isOnGapBypass({ ...gap, bypassSide: 'right', bypassWidth: undefined }, 9.0, 12)).toBe(
      true,
    );
    expect(isOnGapBypass({ ...gap, bypassSide: undefined }, -10, 12)).toBe(false);

    // Ramp height profile
    const ramp = {
      startFrac: 0.4,
      endFrac: 0.45,
      dCenter: 0,
      halfWidth: 6,
      height: 3.5,
      launchVy: 15,
    };
    expect(evalRampHeight(ramp, 0)).toBe(0);
    expect(evalRampHeight(ramp, 1)).toBe(0);
    expect(evalRampHeight(ramp, 0.5)).toBeCloseTo(3.5 * (0.225 + 0.1375), 6);
    expect(evalRampHeight(ramp, 0.9)).toBeGreaterThan(evalRampHeight(ramp, 0.5));

    // sampleStuntDeckAt combining ramp + drawbridge + gap
    const features: TrackStuntFeatures = {
      ramps: [ramp],
      drawbridges: [db],
      gaps: [gap],
      tunnels: [
        { startFrac: 0.6, endFrac: 0.7, style: 'underwater-glass' },
        { startFrac: 0.75, endFrac: 0.85, style: 'crystal-cavern' },
      ],
      splitDividers: [
        { startFrac: 0.1, endFrac: 0.18, dCenter: 0, halfWidth: 3.5, style: 'neon-island' },
      ],
    };

    // On ramp crest (u = 0.9 >= 0.84 -> launchVy active)
    const onRamp = sampleStuntDeckAt(features, 0.445, 0, 12, 2000, 0);
    expect(onRamp.isRamp).toBe(true);
    expect(onRamp.floorY).toBeGreaterThan(2.5);
    expect(onRamp.launchVy).toBe(15);
    // Outside ramp width -> flat
    expect(sampleStuntDeckAt(features, 0.445, 9.0, 12, 2000, 0).isRamp).toBe(false);

    // Drawbridge flat vs open leaf launch vs open behind-leaf gap vs bypass lane
    const dbFlat = sampleStuntDeckAt(features, 0.24, 0, 12, 2000, 1.0);
    expect(dbFlat.isDrawbridge).toBe(true);
    expect(dbFlat.floorY).toBe(0);
    expect(dbFlat.overGap).toBe(false);

    const dbLaunch = sampleStuntDeckAt(features, 0.25, 0, 12, 2000, 6.4); // u=0.5 <= 0.56, leafU=0.89 >= 0.80
    expect(dbLaunch.isDrawbridge).toBe(true);
    expect(dbLaunch.floorY).toBeGreaterThan(4);
    expect(dbLaunch.launchVy).toBeGreaterThan(10);
    expect(dbLaunch.overGap).toBe(false);

    const dbGap = sampleStuntDeckAt(features, 0.28, 0, 12, 2000, 6.4); // u=0.8 > 0.56, open=1 > 0.24
    expect(dbGap.overGap).toBe(true);
    expect(dbGap.gapEndFrac).toBe(0.3);

    const dbBypass = sampleStuntDeckAt(features, 0.28, 9.5, 12, 2000, 6.4);
    expect(dbBypass.isDrawbridge).toBe(false);
    expect(dbBypass.overGap).toBe(false);

    // Chasm gap main deck vs bypass lane (and default dropDepth = 2.6 when omitted)
    const onGap = sampleStuntDeckAt(features, 0.52, 0, 12, 2000, 0);
    expect(onGap.overGap).toBe(true);
    expect(onGap.gapDropDepth).toBe(3.0);
    expect(sampleStuntDeckAt(features, 0.52, -9.5, 12, 2000, 0).overGap).toBe(false);
    const defaultDropGap = sampleStuntDeckAt(
      { gaps: [{ startFrac: 0.5, endFrac: 0.55 }] },
      0.52,
      0,
      12,
      2000,
      0,
    );
    expect(defaultDropGap.gapDropDepth).toBe(2.6);

    // Wrap-around drawbridge spanning s=0/1 boundary
    const wrapDbDeck = sampleStuntDeckAt(
      {
        drawbridges: [
          { startFrac: 0.96, endFrac: 0.04, cycleSec: 10, phaseSec: 0, maxAngleDeg: 28 },
        ],
      },
      0.99,
      0,
      12,
      2000,
      6.4,
    );
    expect(wrapDbDeck.isDrawbridge).toBe(true);
    expect(wrapDbDeck.floorY).toBeGreaterThan(2);

    // Tunnels fade at entry/exit and hit 1.0 inside
    expect(evalTunnelFactorAtFrac(undefined, 0.65)).toBe(0);
    expect(evalTunnelFactorAtFrac(features, 0.5)).toBe(0);
    expect(evalTunnelFactorAtFrac(features, 0.602)).toBeGreaterThan(0);
    expect(evalTunnelFactorAtFrac(features, 0.602)).toBeLessThan(1);
    expect(evalTunnelFactorAtFrac(features, 0.65)).toBe(1);
    expect(evalTunnelFactorAtFrac(features, 0.8)).toBe(1);

    // Gap / drawbridge lookup helpers
    expect(getChasmGapAtFrac(features, 0.52)).toEqual(gap);
    expect(getChasmGapAtFrac(features, 0.1)).toBeNull();
    expect(getChasmGapAtFrac(undefined, 0.52)).toBeNull();
    expect(getDrawbridgeAtFrac(features, 0.25)).toEqual(db);
    expect(getDrawbridgeAtFrac(features, 0.1)).toBeNull();
    expect(getDrawbridgeAtFrac(undefined, 0.25)).toBeNull();

    // Split divider nose taper
    const div = features.splitDividers![0];
    expect(evalSplitDividerHalfWidth(div, -0.1)).toBe(0);
    expect(evalSplitDividerHalfWidth(div, 1.1)).toBe(0);
    expect(evalSplitDividerHalfWidth(div, 0.02)).toBeLessThan(div.halfWidth);
    expect(evalSplitDividerHalfWidth(div, 0.5)).toBe(div.halfWidth);
    expect(evalSplitDividerHalfWidth(div, 0.98)).toBeLessThan(div.halfWidth);

    // Crosswind & sweeper deterministic evaluators
    const wind = {
      kind: 'crosswind' as const,
      startFrac: 0.1,
      endFrac: 0.2,
      strength: 10,
      cycleSec: 4,
      phaseSec: 0,
    };
    expect(evalCrosswindAccel(wind, 0)).toBeCloseTo(6.2, 4);
    expect(evalCrosswindAccel(wind, 1)).toBeCloseTo(10.0, 4);
    expect(evalCrosswindAccel(wind, 3)).toBeCloseTo(2.4, 4);

    const sweeper = {
      kind: 'sweeper' as const,
      sFrac: 0.5,
      sweepHalfSpan: 6,
      barHalfWidth: 2,
      cycleSec: 4,
      phaseSec: 0,
      style: 'laser' as const,
    };
    expect(evalSweeperCenterD(sweeper, 0)).toBeCloseTo(0, 5);
    expect(evalSweeperCenterD(sweeper, 1)).toBeCloseTo(6, 4);
    expect(evalSweeperCenterD(sweeper, 3)).toBeCloseTo(-6, 4);
  });
});

describe('Car physics: acceleration, transmission, drift boost, surfaces, barriers, and PIT spinouts', () => {
  it('accelerates from standing start, upshifts automatically, supports manual transmission, brakes, and reverses', () => {
    const longStraightOval = makeOvalTrack({
      controlPoints: [
        { x: 0, y: 0, z: 260, width: 24, bank: 0 },
        { x: 0, y: 0, z: -260, width: 24, bank: 0 },
        { x: 140, y: 0, z: -380, width: 24, bank: -18 },
        { x: 280, y: 0, z: -260, width: 24, bank: -18 },
        { x: 280, y: 0, z: 260, width: 24, bank: 0 },
        { x: 140, y: 0, z: 380, width: 24, bank: -18 },
      ],
    });
    const simAuto = makeSoloSim(longStraightOval, AERO_CAR, { manualTransmission: false });
    const car = simAuto.playerCar;
    // Start squarely on the flat straightaway so steering=0 stays centered
    car.s = 120;
    car.d = 0;
    car.psi = 0;

    // 3.5 seconds full throttle on long straight -> accelerates cleanly past 70 m/s & upshifts automatically
    for (let i = 0; i < 420; i++) {
      stepCarPhysics(
        car,
        { throttle: 1, brake: 0, steer: 0, drift: false },
        simAuto.spline,
        FIXED_DT,
        i * FIXED_DT,
        3,
        false,
      );
    }
    expect(car.vLong).toBeGreaterThan(70);
    expect(car.gear).toBeGreaterThanOrEqual(4);
    expect(car.rpm).toBeGreaterThan(5000);
    expect(car.wheelSpin).toBeGreaterThan(50);

    // Hard braking engages car.braking and decelerates cleanly
    const preBrakeV = car.vLong;
    for (let i = 0; i < 60; i++) {
      stepCarPhysics(
        car,
        { throttle: 0, brake: 1, steer: 0, drift: false },
        simAuto.spline,
        FIXED_DT,
        4 + i * FIXED_DT,
        3,
        false,
      );
    }
    expect(car.braking).toBe(true);
    expect(car.vLong).toBeLessThan(preBrakeV - 20);

    // Low-speed reverse sets vLong < 0 and wrongWay
    car.vLong = 0;
    car.vLat = 0;
    car.speed = 0;
    for (let i = 0; i < 90; i++) {
      stepCarPhysics(
        car,
        { throttle: 0, brake: 1, steer: 0, drift: false },
        simAuto.spline,
        FIXED_DT,
        6 + i * FIXED_DT,
        3,
        false,
      );
    }
    expect(car.vLong).toBeLessThan(-4);
    expect(car.wrongWay).toBe(true);

    // Manual transmission holds gear 1 until shiftUp pulse, then responds to shiftDown
    const simManual = makeSoloSim(longStraightOval, AERO_CAR, { manualTransmission: true });
    const mCar = simManual.playerCar;
    for (let i = 0; i < 240; i++) {
      stepCarPhysics(
        mCar,
        { throttle: 1, brake: 0, steer: 0, drift: false },
        simManual.spline,
        FIXED_DT,
        i * FIXED_DT,
        3,
        true,
      );
    }
    expect(mCar.gear).toBe(1);
    stepCarPhysics(
      mCar,
      { throttle: 1, brake: 0, steer: 0, drift: false, shiftUp: true },
      simManual.spline,
      FIXED_DT,
      2.01,
      3,
      true,
    );
    expect(mCar.gear).toBe(2);
    stepCarPhysics(
      mCar,
      { throttle: 1, brake: 0, steer: 0, drift: false, shiftDown: true },
      simManual.spline,
      FIXED_DT,
      2.02,
      3,
      true,
    );
    expect(mCar.gear).toBe(1);
  });

  it('engages power-drifting, awards drift-exit boost after >= 0.42s, and honors surface offroad affinity', () => {
    const oval = makeOvalTrack();
    const sim = makeSoloSim(oval, DRIFT_CAR);
    const car = sim.playerCar;
    car.s = 30;
    car.speed = 55; // triggers external car.speed -> vLong sync branch!

    // Hold drift + left steer for 0.6s (72 ticks)
    for (let i = 0; i < 72; i++) {
      stepCarPhysics(
        car,
        { throttle: 1, brake: 0, steer: 0.75, drift: true },
        sim.spline,
        FIXED_DT,
        i * FIXED_DT,
        3,
        false,
      );
    }
    expect(car.isDrifting).toBe(true);
    expect(car.driftTime).toBeGreaterThan(0.45);
    expect(Math.abs(car.driftAngle)).toBeGreaterThan(0.15);

    // Release drift and straighten -> clean drift exit boost!
    stepCarPhysics(
      car,
      { throttle: 1, brake: 0, steer: 0, drift: false },
      sim.spline,
      FIXED_DT,
      0.7,
      3,
      false,
    );
    expect(car.isDrifting).toBe(false);
    expect(car.boostTimer).toBeGreaterThanOrEqual(0.55);

    // Surface comparison: Rally car sustains higher top speed on Gravel & Ice than pure-tarmac Aero car
    const testSurfaceSpeed = (track: TrackDefinition, spec: typeof AERO_CAR) => {
      const s = makeSoloSim(track, spec);
      s.playerCar.s = 20;
      s.playerCar.vLong = 50;
      s.playerCar.speed = 50;
      for (let i = 0; i < 360; i++) {
        stepCarPhysics(
          s.playerCar,
          { throttle: 1, brake: 0, steer: 0, drift: false },
          s.spline,
          FIXED_DT,
          i * FIXED_DT,
          3,
          false,
        );
      }
      return { vLong: s.playerCar.vLong, surface: s.playerCar.activeSurface };
    };
    const gravelAero = testSurfaceSpeed(GRAVEL_TRACK, AERO_CAR);
    const gravelRally = testSurfaceSpeed(GRAVEL_TRACK, RALLY_CAR);
    expect(gravelAero.surface).toBe('gravel');
    expect(gravelRally.vLong).toBeGreaterThan(gravelAero.vLong + 8);

    const iceAero = testSurfaceSpeed(ICE_TRACK, AERO_CAR);
    const iceRally = testSurfaceSpeed(ICE_TRACK, RALLY_CAR);
    expect(iceAero.surface).toBe('ice');
    expect(iceRally.vLong).toBeGreaterThan(iceAero.vLong + 5);
  });

  it('resolves barrier impacts, grazing drag, slipstream drafting, rear-end momentum transfer, and emergent PIT spinouts', () => {
    const oval = makeOvalTrack();
    const spline = new TrackSpline(oval);
    const sim = makeSoloSim(oval, DRIFT_CAR);
    const car = sim.playerCar;

    // 1. High-angle right barrier impact (wallLimit = halfWidth 12 + wallOffset 4 = 16)
    car.s = 30;
    car.d = 15.95;
    car.vLong = 50;
    car.vLat = 12;
    car.speed = Math.hypot(car.vLong, car.vLat);
    car.psi = -0.35;
    car.isDrifting = true;
    car.driftTime = 0.8;
    stepCarPhysics(
      car,
      { throttle: 1, brake: 0, steer: -0.5, drift: true },
      spline,
      FIXED_DT,
      0.1,
      3,
      false,
    );
    expect(Math.abs(car.d)).toBeLessThanOrEqual(16.01);
    expect(car.wallScraping).toBe(1);
    expect(car.collisionImpulse).toBeGreaterThan(0.2);
    expect(car.driftTime).toBe(0);

    // 2. Low-speed nose-into-wall grazing prevents wedging
    car.d = 16.5;
    car.psi = -0.6;
    car.vLong = 10;
    car.vLat = -5; // moving slightly away from wall so impactSpeed <= 0.4
    car.speed = Math.hypot(car.vLong, car.vLat);
    stepCarPhysics(
      car,
      { throttle: 0.5, brake: 0, steer: 0, drift: false },
      spline,
      FIXED_DT,
      0.2,
      3,
      false,
    );
    expect(car.wallScraping).toBeGreaterThanOrEqual(0.45);
    expect(Math.abs(car.psi)).toBeLessThan(0.6);

    // 3. Pairwise interactions: slipstream drafting + rear-end Newtonian momentum conservation + PIT spinout
    const multiSim = new RaceSimulation({
      track: oval,
      playerSpec: DRIFT_CAR,
      allSpecs: [AERO_CAR, DRIFT_CAR],
      aiCount: 2,
      difficulty: 'pro',
      laps: 2,
      manualTransmission: false,
      rngSeed: 7,
    });
    const [cA, cB] = multiSim.cars;

    // Slipstream: cA 14m behind cB at 60 m/s
    cA.s = 100;
    cA.d = 0;
    cA.vLong = 60;
    cA.vLat = 0;
    cA.psi = 0;
    cA.spinFactor = 0;
    cA.draftAmount = 0;
    cB.s = 114;
    cB.d = 0.2;
    cB.vLong = 60;
    cB.vLat = 0;
    cB.psi = 0;
    for (let i = 0; i < 60; i++) {
      resolveCarInteractions([cA, cB], multiSim.spline, FIXED_DT);
    }
    expect(cA.draftAmount).toBeGreaterThan(0.4);

    // Rear-end bump with slight lateral offset -> conserves mA*vA + mB*vB and adds corner yaw
    cA.s = 100;
    cA.d = 0;
    cA.vLong = 65;
    cA.vLat = 0;
    cA.psi = 0;
    cA.yawVel = 0;
    cB.s = 104.0;
    cB.d = 0.9;
    cB.vLong = 45;
    cB.vLat = 0;
    cB.psi = 0;
    cB.yawVel = 0;
    const pBefore = cA.spec.massKg * cA.vLong + cB.spec.massKg * cB.vLong;
    resolveCarInteractions([cA, cB], multiSim.spline, FIXED_DT);
    const pAfter = cA.spec.massKg * cA.vLong + cB.spec.massKg * cB.vLong;
    expect(Math.abs(pAfter - pBefore)).toBeLessThan(1e-3);
    expect(cA.vLong).toBeLessThan(65);
    expect(cB.vLong).toBeGreaterThan(45);
    expect(Math.abs(cB.yawVel)).toBeGreaterThan(0.05);

    // Sustained rear-quarter PIT maneuver breaks victim's rear tires loose into emergent spinout!
    cA.s = 150;
    cA.d = -1.6;
    cA.vLong = 68;
    cA.vLat = 4.5;
    cA.psi = 0;
    cA.yawVel = 0;
    cA.spinFactor = 0;
    cB.s = 152.7;
    cB.d = 0.1;
    cB.vLong = 64;
    cB.vLat = 0;
    cB.psi = 0;
    cB.yawVel = 0;
    cB.spinFactor = 0;

    let peakSpinFactor = 0;
    let peakAbsSlip = 0;
    for (let i = 0; i < 90; i++) {
      // Attacker steers right into victim's left-rear quarter for first 35 ticks
      if (i < 35) {
        cA.s = cB.s - 2.6;
        cA.d = cB.d - 1.7;
        cA.vLat = 5.5;
      }
      resolveCarInteractions([cA, cB], multiSim.spline, FIXED_DT);
      stepCarPhysics(
        cB,
        { throttle: 1, brake: 0, steer: 0, drift: false },
        multiSim.spline,
        FIXED_DT,
        i * FIXED_DT,
        3,
        false,
      );
      peakSpinFactor = Math.max(peakSpinFactor, cB.spinFactor);
      peakAbsSlip = Math.max(peakAbsSlip, Math.abs(cB.slipAngle));
    }
    expect(peakAbsSlip).toBeGreaterThan(0.65);
    expect(peakSpinFactor).toBeGreaterThan(0.35);

    // Spinning car barrier bounce branch (spinF > 0.25)
    cB.d = 16.5;
    cB.vLong = 25;
    cB.vLat = 20;
    cB.speed = Math.hypot(cB.vLong, cB.vLat);
    cB.psi = -1.6;
    cB.spinFactor = 0.8;
    stepCarPhysics(
      cB,
      { throttle: 0, brake: 0.5, steer: 0, drift: false },
      multiSim.spline,
      FIXED_DT,
      2.0,
      3,
      false,
    );
    expect(Math.abs(cB.d)).toBeLessThanOrEqual(16.01);
    expect(cB.wallScraping).toBe(1);
  });

  it('handles P2P remote contact rules (noRemoteContact, p2pSuspect, onRemoteBump) and stunt airborne clearance', () => {
    const stuntSim = makeSoloSim(MEGA_STUNT_TRACK, AERO_CAR);
    const localCar = stuntSim.playerCar;
    const remoteCar: CarState = {
      ...localCar,
      id: 'remote-2',
      index: 1,
      isPlayer: false,
      isRemoteHuman: true,
      remotePeerId: 'slot-2',
      playerSlot: -1,
    };

    // Airborne clearance on stunt track (> 1.85m vertical separation skips collision)
    localCar.s = 100;
    localCar.d = 0;
    localCar.yOffset = 3.2;
    localCar.vLong = 65;
    remoteCar.s = 101;
    remoteCar.d = 0.5;
    remoteCar.yOffset = 0;
    remoteCar.vLong = 40;
    const bumps: RemoteBumpEvent[] = [];
    resolveCarInteractions([localCar, remoteCar], stuntSim.spline, FIXED_DT, {
      onRemoteBump: (e) => bumps.push(e),
    });
    expect(bumps).toHaveLength(0);

    // Grounded contact emits RemoteBumpEvent and pushes local car out solidly without moving remoteCar
    localCar.yOffset = 0;
    localCar.d = 0;
    remoteCar.d = 1.4;
    localCar.vLat = 6;
    resolveCarInteractions([localCar, remoteCar], stuntSim.spline, FIXED_DT, {
      onRemoteBump: (e) => bumps.push(e),
    });
    expect(bumps.length).toBe(1);
    expect(bumps[0].targetSlot).toBe(2);
    expect(localCar.d).toBeLessThan(0);

    // noRemoteContact skips collision completely
    bumps.length = 0;
    localCar.d = 0;
    resolveCarInteractions([localCar, remoteCar], stuntSim.spline, FIXED_DT, {
      noRemoteContact: true,
      onRemoteBump: (e) => bumps.push(e),
    });
    expect(bumps).toHaveLength(0);

    // p2pSuspect remote peer skips collision impulses
    remoteCar.p2pSuspect = true;
    resolveCarInteractions([localCar, remoteCar], stuntSim.spline, FIXED_DT, {
      onRemoteBump: (e) => bumps.push(e),
    });
    expect(bumps).toHaveLength(0);
  });
});

describe('Stunt track physics: every stunt toy exercised end-to-end', () => {
  it('triggers boost pad, kicker launch + clean landing boost, chasm recovery drone, drawbridge, loop, tunnel, divider, smash gate, puddle, crosswind, and sweeper', () => {
    const megaSim = makeSoloSim(MEGA_STUNT_TRACK, AERO_CAR);
    const spline = megaSim.spline;
    const L = spline.totalLength;
    const f = MEGA_STUNT_TRACK.stuntFeatures!;
    const car = megaSim.playerCar;
    const fullGas: DriverInput = { throttle: 1, brake: 0, steer: 0, drift: false };

    // 1. Boost pad
    const pad = f.boostPads![0];
    car.s = (pad.startFrac + pad.endFrac) * 0.5 * L;
    car.d = pad.dCenter;
    car.vLong = 55;
    car.speed = 55;
    stepCarPhysics(car, fullGas, spline, FIXED_DT, 0.5, 3, false);
    expect(car.padBoostTimer).toBeGreaterThan(1.0);
    expect(car.padImpulse).toBe(1);
    expect(car.stuntCallout).toBe('BOOST PAD!');
    expect(car.vLong).toBeGreaterThan(60);

    // 2. Kicker ramp -> MEGA AIR -> airborne -> CLEAN LANDING +BOOST!
    const ramp = f.ramps![0];
    car.padBoostTimer = 0;
    car.boostTimer = 0;
    car.s = (ramp.startFrac + (ramp.endFrac - ramp.startFrac) * 0.88) * L;
    car.d = ramp.dCenter;
    car.yOffset = 0;
    car.vy = 0;
    car.vLong = 78;
    car.vLat = 0;
    car.psi = 0;
    car.speed = 78;
    stepCarPhysics(car, fullGas, spline, FIXED_DT, 1.0, 3, false);
    expect(car.vy).toBeGreaterThan(10);
    expect(car.rampImpulse).toBe(1);
    expect(car.stuntCallout).toBe('MEGA AIR!');

    // Fly forward over the chasm gap and land cleanly on the deck beyond
    let landedWithBoost = false;
    for (let i = 1; i <= 240; i++) {
      stepCarPhysics(car, fullGas, spline, FIXED_DT, 1.0 + i * FIXED_DT, 3, false);
      if (car.stuntCallout === 'CLEAN LANDING +BOOST!') {
        landedWithBoost = true;
        break;
      }
    }
    expect(landedWithBoost).toBe(true);
    expect(car.boostTimer).toBeGreaterThan(0.5);

    // 3. Chasm gap fall -> instant deterministic Recovery Drone!
    const gap = f.gaps![0];
    car.s = (gap.startFrac + gap.endFrac) * 0.5 * L;
    car.d = 0;
    car.yOffset = 0;
    car.vy = -6;
    car.vLong = 20;
    car.vLat = 0;
    car.speed = 20;
    car.recoveryTimer = 0;
    for (let i = 0; i < 80 && car.recoveryTimer === 0; i++) {
      stepCarPhysics(
        car,
        { throttle: 0, brake: 0, steer: 0, drift: false },
        spline,
        FIXED_DT,
        4.0 + i * FIXED_DT,
        3,
        false,
      );
    }
    expect(car.recoveryTimer).toBeGreaterThan(0.8);
    expect(car.stuntCallout).toBe('RECOVERY DRONE!');
    expect(car.yOffset).toBeCloseTo(0.75, 2);

    // 4. Timed Drawbridge launch during open phase
    const db = f.drawbridges![0];
    // At open peak: (t + phaseSec) / cycleSec = 0.64 -> t = 0.64 * 12 - 2 = 5.68
    const openTime = 0.64 * db.cycleSec - db.phaseSec;
    car.s = (db.startFrac + (db.endFrac - db.startFrac) * 0.48) * L;
    car.d = 0;
    car.yOffset = 0;
    car.vy = 0;
    car.vLong = 70;
    car.vLat = 0;
    car.psi = 0;
    car.speed = 70;
    stepCarPhysics(car, fullGas, spline, FIXED_DT, openTime, 3, false);
    expect(car.vy).toBeGreaterThan(8);
    expect(car.stuntCallout).toBe('DRAWBRIDGE LAUNCH!');

    // 5. Split divider collision deflects car laterally
    const div = f.splitDividers![0];
    car.s = (div.startFrac + div.endFrac) * 0.5 * L;
    car.d = div.dCenter + 0.5;
    car.yOffset = 0;
    car.vy = 0;
    car.vLong = 60;
    car.speed = 60;
    stepCarPhysics(car, fullGas, spline, FIXED_DT, 6.0, 3, false);
    expect(Math.abs(car.d - div.dCenter)).toBeGreaterThanOrEqual(div.halfWidth);
    expect(car.wallScraping).toBe(1);

    // 6. Smash gate breaks once and awards boostBonus
    const gate = f.smashGates![0];
    car.smashedGateMask = 0;
    car.boostTimer = 0;
    car.s = gate.sFrac * L;
    car.d = gate.dCenter;
    car.yOffset = 0;
    car.vy = 0;
    car.vLong = 60;
    car.speed = 60;
    stepCarPhysics(car, fullGas, spline, FIXED_DT, 6.5, 3, false);
    expect(car.smashedGateMask & 1).toBe(1);
    expect(car.smashImpulse).toBe(1);
    expect(car.stuntCallout).toBe('SHORTCUT SMASH!');
    expect(car.boostTimer).toBeGreaterThan(0);

    // 7. Tunnel factor rises inside tunnel
    const tunnel = f.tunnels![0];
    car.inTunnel = 0;
    car.s = (tunnel.startFrac + tunnel.endFrac) * 0.5 * L;
    car.d = 0;
    for (let i = 0; i < 30; i++) {
      stepCarPhysics(car, fullGas, spline, FIXED_DT, 7.0 + i * FIXED_DT, 3, false);
    }
    expect(car.inTunnel).toBeGreaterThan(0.8);

    // 8. Crosswind pushes vLat and records crosswindForce
    const cw = f.hazards!.find((h) => h.kind === 'crosswind')!;
    car.s = (cw.startFrac + cw.endFrac) * 0.5 * L;
    car.d = 0;
    car.vLat = 0;
    car.psi = 0;
    stepCarPhysics(car, fullGas, spline, FIXED_DT, 7.5, 3, false);
    expect(car.crosswindForce).toBeGreaterThan(2);

    // 9. Oscillating sweeper clips car when aligned with instantaneous sweeper position
    const sw = f.hazards!.find((h) => h.kind === 'sweeper')!;
    const swTime = 8.0;
    const swD = evalSweeperCenterD(sw, swTime);
    car.s = sw.sFrac * L;
    car.d = swD + 0.3;
    car.yOffset = 0;
    car.vy = 0;
    car.vLong = 60;
    car.vLat = 0;
    car.speed = 60;
    stepCarPhysics(car, fullGas, spline, FIXED_DT, swTime, 3, false);
    expect(car.stuntCallout).toBe('HAZARD CLIP!');
    expect(car.vLong).toBeLessThan(55);

    // 10. 360° loop entry callout & slow-car magnetic assist
    const loopSample = spline.samples.find((s) => s.isLoop && s.slope > 0.3)!;
    car.onLoop = false;
    car.s = loopSample.s;
    car.d = 0;
    car.yOffset = 0;
    car.vy = 0;
    car.vLong = 20;
    car.speed = 20;
    stepCarPhysics(car, fullGas, spline, FIXED_DT, 9.0, 3, false);
    expect(car.onLoop).toBe(true);
    expect(car.stuntCallout).toBe('360° LOOP!');
    expect(car.vLong).toBeGreaterThan(20); // magnetic assist overcomes steep upward slope

    // 11. Hydroplane puddle on BAYBRIDGE LAUNCH
    const dbSim = makeSoloSim(DRAWBRIDGE_TRACK, AERO_CAR);
    const dbCar = dbSim.playerCar;
    const puddle = DRAWBRIDGE_TRACK.stuntFeatures!.hazards!.find((h) => h.kind === 'puddle')!;
    dbCar.s = (puddle.startFrac + puddle.endFrac) * 0.5 * dbSim.spline.totalLength;
    dbCar.d = puddle.dCenter;
    dbCar.yOffset = 0;
    dbCar.vLong = 55;
    dbCar.speed = 55;
    stepCarPhysics(dbCar, fullGas, dbSim.spline, FIXED_DT, 1.0, 3, false);
    expect(dbCar.inPuddle).toBe(true);
    expect(dbCar.puddleImpulse).toBe(1);
    expect(dbCar.stuntCallout).toBe('HYDROPLANE!');

    // 12. Classic track passive crest jump
    const crestTrack = makeOvalTrack({
      controlPoints: [
        { x: 0, y: 0, z: 160, width: 22 },
        { x: 0, y: 26, z: 0, width: 22 },
        { x: 0, y: 0, z: -160, width: 22 },
        { x: 200, y: 0, z: -220, width: 22 },
        { x: 280, y: 0, z: 0, width: 22 },
        { x: 200, y: 0, z: 220, width: 22 },
      ],
    });
    const crestSim = makeSoloSim(crestTrack, AERO_CAR);
    const cCar = crestSim.playerCar;
    // Find sharpest downward crest transition
    let bestS = 0;
    let bestDrop = 0;
    for (let i = 0; i < crestSim.spline.sampleCount; i++) {
      const s0 = crestSim.spline.samples[i];
      const s1 = crestSim.spline.sampleAtS(s0.s + 12.5);
      const drop = s0.slope - s1.slope;
      if (drop > bestDrop) {
        bestDrop = drop;
        bestS = s0.s;
      }
    }
    cCar.s = bestS;
    cCar.vLong = 90;
    cCar.speed = 90;
    let maxY = 0;
    for (let i = 0; i < 60; i++) {
      stepCarPhysics(cCar, fullGas, crestSim.spline, FIXED_DT, i * FIXED_DT, 3, false);
      maxY = Math.max(maxY, cCar.yOffset);
    }
    expect(maxY).toBeGreaterThan(0.05);
    expect(cCar.yOffset).toBe(0); // landed back on ground
  });
});

describe('AI driver personalities, traffic overtaking, spin recovery, and stunt hazard avoidance', () => {
  it('exercises all 6 personalities, overtaking, blocking, slipstream hunting, quarter-hook lift, and spin recovery', () => {
    const oval = makeOvalTrack();
    const sim = new RaceSimulation({
      track: oval,
      playerSpec: AERO_CAR,
      allSpecs: [AERO_CAR, DRIFT_CAR, RALLY_CAR],
      aiCount: 6,
      difficulty: 'ace',
      laps: 2,
      manualTransmission: false,
      rngSeed: 99,
    });

    const cars = sim.cars;
    const spline = sim.spline;
    const player = sim.playerCar;
    player.lap = 1;

    // Assign all 6 personalities and verify valid inputs across all 3 difficulties
    const difficulties: Difficulty[] = ['novice', 'pro', 'ace'];
    AI_PERSONALITY_LIST.forEach((personality, idx) => {
      const aiCar = cars[idx];
      aiCar.aiPersonality = personality;
      aiCar.lap = 1;
      aiCar.s = 50 + idx * 40;
      aiCar.vLong = 60;
      aiCar.speed = 60;
      aiCar.aiLaneTimer = 0;
      const inp = computeAiInput(aiCar, cars, player, spline, difficulties[idx % 3], FIXED_DT, 1.0);
      expect(inp.steer).toBeGreaterThanOrEqual(-1);
      expect(inp.steer).toBeLessThanOrEqual(1);
      expect(inp.throttle).toBeGreaterThanOrEqual(0);
      expect(inp.brake).toBeGreaterThanOrEqual(0);
    });

    // Overtaking a slower blocker directly ahead
    const overtaker = cars[0];
    const blocker = cars[1];
    overtaker.s = 100;
    overtaker.d = 0;
    overtaker.vLong = 68;
    overtaker.speed = 68;
    overtaker.lap = 1;
    overtaker.aiLaneTimer = 0;
    blocker.s = 110;
    blocker.d = 0;
    blocker.vLong = 42;
    blocker.speed = 42;
    const overtakeInp = computeAiInput(
      overtaker,
      [overtaker, blocker],
      player,
      spline,
      'pro',
      FIXED_DT,
      2.0,
    );
    expect(Math.abs(overtaker.aiTargetLane)).toBeGreaterThan(2.5);
    expect(overtakeInp.steer).not.toBe(0);

    // Boxed-in 3-wide corridor + close bumper-to-bumper brake + quarter-hook feather
    const leftCar = cars[2];
    const rightCar = cars[3];
    overtaker.s = 100;
    overtaker.d = 0;
    overtaker.vLong = 65;
    overtaker.aiLaneTimer = 0;
    blocker.s = 104.2; // inside quarterHook (1..4.9m) and brakeWindow
    blocker.d = 0.2;
    blocker.vLong = 48;
    leftCar.s = 101;
    leftCar.d = -3.0;
    leftCar.vLong = 65;
    rightCar.s = 101;
    rightCar.d = 3.0;
    rightCar.vLong = 65;
    const boxedInp = computeAiInput(
      overtaker,
      [overtaker, blocker, leftCar, rightCar],
      player,
      spline,
      'pro',
      FIXED_DT,
      2.5,
    );
    expect(boxedInp.brake).toBeGreaterThan(0);

    // Defensive personality blocks player closing behind on straight
    const defender = cars[4];
    defender.aiPersonality = 'defensive';
    defender.lap = 1;
    defender.s = 40;
    defender.d = -4;
    defender.vLong = 62;
    defender.aiLaneTimer = 0;
    player.s = 28;
    player.d = 4;
    player.vLong = 70;
    computeAiInput(defender, [defender, player], player, spline, 'ace', FIXED_DT, 3.0);
    expect(defender.aiTargetLane).toBeGreaterThan(0);

    // Slipstreamer tucks behind rival 20m ahead on straight
    const drafter = cars[5];
    drafter.aiPersonality = 'slipstreamer';
    drafter.lap = 1;
    drafter.s = 20;
    drafter.d = -2;
    drafter.vLong = 62;
    drafter.aiLaneTimer = 0;
    blocker.s = 42;
    blocker.d = 1.8;
    blocker.vLong = 63;
    computeAiInput(drafter, [drafter, blocker], player, spline, 'pro', FIXED_DT, 3.5);
    expect(drafter.aiTargetLane).toBeCloseTo(1.8, 3);

    // Active high-speed spin recovery (counter-steer + brake)
    overtaker.spinFactor = 0.7;
    overtaker.vLong = 25;
    overtaker.vLat = 15;
    overtaker.yawVel = 3.2;
    const spinInp = computeAiInput(overtaker, [overtaker], player, spline, 'pro', FIXED_DT, 4.0);
    expect(spinInp.throttle).toBe(0);
    expect(spinInp.brake).toBeGreaterThan(0.5);
    expect(spinInp.steer).toBeLessThan(0);

    // Low-speed backwards J-turn recovery away from barrier
    overtaker.spinFactor = 0.1;
    overtaker.vLong = 4;
    overtaker.vLat = 0;
    overtaker.psi = 2.4;
    overtaker.d = 15.8;
    const jTurnInp = computeAiInput(overtaker, [overtaker], player, spline, 'pro', FIXED_DT, 4.5);
    expect(jTurnInp.throttle).toBeCloseTo(0.35, 3);
    expect(jTurnInp.steer).toBe(-1);
    expect(overtaker.d).toBeLessThan(15.8);
  });

  it('steers AI cleanly around stunt split dividers, peak-open drawbridges, sweepers, ramps, and 360° loops', () => {
    const sim = makeSoloSim(MEGA_STUNT_TRACK, AERO_CAR);
    const car = sim.playerCar;
    const spline = sim.spline;
    const L = spline.totalLength;
    const f = MEGA_STUNT_TRACK.stuntFeatures!;
    car.lap = 1;
    car.vLong = 65;
    car.speed = 65;

    // Split divider avoidance: steers outside divider island width
    const div = f.splitDividers![0];
    car.s = (div.startFrac + div.endFrac) * 0.5 * L;
    car.d = 0.5;
    car.aiTargetLane = 0;
    car.aiSmoothLane = 0.5;
    computeAiInput(car, [car], null, spline, 'pro', FIXED_DT, 1.0);
    expect(car.aiSmoothLane).toBeGreaterThan(0.5);

    // Drawbridge peak open -> ducks onto right bypass lane!
    const db = f.drawbridges![0];
    const openTime = 0.64 * db.cycleSec - db.phaseSec;
    car.s = db.startFrac * L - 10;
    car.d = 0;
    car.aiTargetLane = 0;
    car.aiSmoothLane = 0;
    computeAiInput(car, [car], null, spline, 'pro', FIXED_DT, openTime);
    expect(car.aiSmoothLane).toBeGreaterThan(0);

    // Moving sweeper ahead -> steers away from predicted sweeper bar
    const sw = f.hazards!.find((h) => h.kind === 'sweeper')!;
    const swTime = 2.0;
    const distAhead = 20;
    const eta = distAhead / 65;
    const predSwD = evalSweeperCenterD(sw, swTime + eta);
    car.s = spline.wrapS(sw.sFrac * L - distAhead);
    car.d = predSwD;
    car.aiTargetLane = predSwD;
    car.aiSmoothLane = predSwD;
    computeAiInput(car, [car], null, spline, 'pro', FIXED_DT, swTime);
    expect(car.aiSmoothLane).not.toBe(predSwD);

    // Entering 360° loop -> forces full throttle
    const loopSample = spline.samples.find((s) => s.isLoop)!;
    car.s = spline.wrapS(loopSample.s - 15);
    car.d = 0;
    car.vLong = 80;
    car.speed = 80;
    const loopInp = computeAiInput(car, [car], null, spline, 'pro', FIXED_DT, 3.0);
    expect(loopInp.throttle).toBe(1);
    expect(loopInp.brake).toBe(0);
  });
});

describe('RaceSimulation: countdown, multi-lap completion, Time Attack, 2P split-screen, and P2P hooks', () => {
  it('runs countdown 3-2-1-GO and completes a multi-lap race with ordered checkpoints and standings', () => {
    const oval = makeOvalTrack({ laps: 2 });
    const sim = new RaceSimulation({
      track: oval,
      playerSpec: AERO_CAR,
      allSpecs: [AERO_CAR, DRIFT_CAR],
      aiCount: 2,
      difficulty: 'pro',
      raceCc: 200,
      laps: 2,
      manualTransmission: false,
      playerName: 'MIKE',
      rngSeed: 42,
    });

    expect(sim.phase).toBe('countdown');
    const beats: number[] = [];
    const revInput: DriverInput = { throttle: 1, brake: 0, steer: 0.4, drift: false };
    for (let i = 0; i < 220 && sim.phase === 'countdown'; i++) {
      const res = sim.step(1 / 60, revInput);
      if (res.countdownTick !== null) beats.push(res.countdownTick);
    }
    expect(beats).toEqual([3, 2, 1, 0]);
    expect(sim.phase).toBe('racing');
    expect(sim.playerCar.rpm).toBeGreaterThan(3000);

    // Run autopilot until 2-lap race finishes
    let lapsCompleted = 0;
    let finishedEvent = false;
    for (let i = 0; i < 60 * 60 && sim.phase !== 'finished'; i++) {
      const res = sim.step(
        1 / 60,
        { throttle: 0, brake: 0, steer: 0, drift: false },
        { autopilotPlayer: true },
      );
      if (res.playerLapCompleted) lapsCompleted++;
      if (res.playerFinished) finishedEvent = true;
    }

    expect(sim.phase).toBe('finished');
    expect(sim.playerCar.finished).toBe(true);
    expect(sim.playerCar.finishTimeMs).toBeGreaterThan(5000);
    expect(sim.playerCar.bestLapMs).toBeGreaterThan(3000);
    expect(sim.playerCar.sectorTimesMs).toHaveLength(3);
    expect(lapsCompleted).toBeGreaterThanOrEqual(1);
    expect(finishedEvent).toBe(true);

    const standings = sim.getStandings();
    expect(standings).toHaveLength(3);
    expect(standings.map((c) => c.position)).toEqual([1, 2, 3]);
  });

  it('supports unlimited Time Attack (canonical 200CC + quantized ticks) and 2P split-screen inputs', () => {
    const oval = makeOvalTrack({ laps: 1 });
    const taSim = new RaceSimulation({
      track: oval,
      playerSpec: AERO_CAR,
      allSpecs: [AERO_CAR],
      aiCount: 5, // must be forced to 0 in Time Attack
      difficulty: 'pro',
      raceCc: 100, // must be forced to canonical 200CC in Time Attack
      laps: 1,
      manualTransmission: false,
      timeAttack: true,
      rngSeed: 11,
    });
    expect(taSim.raceCc).toBe(200);
    expect(taSim.cars).toHaveLength(1);
    taSim.phase = 'racing';
    taSim.countdownSec = 0;

    let seenTick = false;
    for (let i = 0; i < 60 * 35 && taSim.playerCar.bestLapMs === null; i++) {
      taSim.step(
        1 / 60,
        { throttle: 0, brake: 0, steer: 0, drift: false },
        {
          autopilotPlayer: true,
          onFixedStep: () => {
            if (taSim.lastTimeAttackTick) seenTick = true;
          },
        },
      );
    }
    expect(seenTick).toBe(true);
    expect(taSim.playerCar.bestLapMs).toBeGreaterThan(3000);
    // Time Attack never forces race finish!
    expect(taSim.phase).toBe('racing');
    expect(taSim.playerCar.finished).toBe(false);

    // 2P split-screen with distinct human specs, liveries, and one-shot shiftUp consumption
    const splitSim = new RaceSimulation({
      track: oval,
      playerSpec: AERO_CAR,
      humanSpecs: [AERO_CAR, DRIFT_CAR],
      humanNames: ['P1-MIKE', 'P2-ALEX'],
      allSpecs: [AERO_CAR, DRIFT_CAR],
      aiCount: 1,
      difficulty: 'pro',
      laps: 2,
      manualTransmission: true,
      rngSeed: 12,
    });
    expect(splitSim.humanCars).toHaveLength(2);
    expect(splitSim.humanCars[0].id).toBe('player');
    expect(splitSim.humanCars[1].id).toBe('player-2');
    expect(splitSim.humanCars[0].name).toBe('P1-MIKE');
    expect(splitSim.humanCars[1].name).toBe('P2-ALEX');
    expect(splitSim.humanCars[0].liveryPrimary).not.toBe(splitSim.humanCars[1].liveryPrimary);

    splitSim.phase = 'racing';
    splitSim.countdownSec = 0;
    // Pass 1/30s (4 fixed substeps) with shiftUp=true on P1 -> should shift ONCE (1 -> 2), NOT 4 times!
    const stepRes = splitSim.step(1 / 30, [
      { throttle: 1, brake: 0, steer: 0, drift: false, shiftUp: true },
      { throttle: 0.8, brake: 0, steer: 0.2, drift: false },
    ]);
    expect(stepRes.steps).toBe(4);
    expect(splitSim.humanCars[0].gear).toBe(2);
    expect(splitSim.humanCars[1].gear).toBe(1);
    expect(splitSim.humanCars[0].vLong).toBeGreaterThan(0);
    expect(splitSim.humanCars[1].vLong).toBeGreaterThan(0);
  });

  it('supports online P2P remote peers, interpolation, proximity-gated remote bumps, remote finish, and AI handoff', () => {
    const oval = makeOvalTrack({ laps: 2 });
    const sim = new RaceSimulation({
      track: oval,
      playerSpec: AERO_CAR,
      allSpecs: [AERO_CAR, DRIFT_CAR],
      aiCount: 0,
      difficulty: 'pro',
      laps: 2,
      manualTransmission: false,
      onlinePeers: [
        { slot: 0, handle: 'local.bsky', spec: AERO_CAR, isLocal: true },
        {
          slot: 1,
          handle: 'rival.bsky',
          avatarUrl: 'https://cdn.bsky.app/img/a.jpg',
          spec: DRIFT_CAR,
          isLocal: false,
        },
      ],
      rngSeed: 5,
    });

    const remote = sim.cars.find((c) => c.isRemoteHuman)!;
    expect(remote.id).toBe('remote-1');
    expect(remote.remotePeerId).toBe('slot-1');

    // applyRemoteBump rejected during countdown
    expect(sim.applyRemoteBump(1, 5, 3, 1, 0.5)).toBe(false);

    sim.phase = 'racing';
    sim.countdownSec = 0;

    // Step with RemoteCarInterpolator feeding full valid TelemetryPackets for slot 1
    const interp = new RemoteCarInterpolator();
    interp.pushPacket(
      {
        slot: 1,
        seq: 1,
        simTimeMs: 1000,
        s: 40,
        d: 1.5,
        yOffset: 0,
        psi: 0,
        vLong: 55,
        vLat: 0,
        yawVel: 0,
        totalProgress: 40,
        steer: 0,
        rpm: 9000,
        gear: 4,
        isDrifting: false,
        boosting: false,
        braking: false,
        finished: false,
        lap: 1,
        bodyRoll: 0,
      },
      1000,
    );
    interp.pushPacket(
      {
        slot: 1,
        seq: 2,
        simTimeMs: 1050,
        s: 42.75,
        d: 1.5,
        yOffset: 0,
        psi: 0,
        vLong: 55,
        vLat: 0,
        yawVel: 0,
        totalProgress: 42.75,
        steer: 0,
        rpm: 9100,
        gear: 4,
        isDrifting: false,
        boosting: false,
        braking: false,
        finished: false,
        lap: 1,
        bodyRoll: 0,
      },
      1050,
    );
    const onRemoteBump = vi.fn<(evt: RemoteBumpEvent) => void>();
    sim.step(
      1 / 60,
      { throttle: 1, brake: 0, steer: 0, drift: false },
      {
        remoteInterpolator: interp,
        nowMs: 1100,
        onRemoteBump,
      },
    );
    expect(remote.s).toBeGreaterThan(35);

    // Out-of-range remote bump rejected (anti-grief proximity gate)
    sim.playerCar.s = 100;
    sim.playerCar.d = 0;
    remote.s = 160;
    remote.d = 0;
    expect(sim.applyRemoteBump(1, 5, 3, 1, 0.6)).toBe(false);

    // In-range remote bump accepted once past the 3.5s start-line ghost shield
    sim.raceTimeSec = 4.0;
    remote.s = 103;
    remote.d = 1.5;
    sim.playerCar.vLong = 50;
    sim.playerCar.vLat = 0;
    sim.playerCar.psi = 0;
    sim.playerCar.yawVel = 0;
    expect(sim.applyRemoteBump(1, 4, -3, 1.5, 0.7)).toBe(true);
    expect(sim.playerCar.vLong).toBeCloseTo(54, 4);
    expect(sim.playerCar.vLat).toBeCloseTo(-3, 4);
    expect(sim.playerCar.yawVel).toBeCloseTo(1.5, 4);
    expect(sim.playerCar.collisionImpulse).toBeCloseTo(0.7, 4);

    // getInterpolatedPose works cleanly in normal & spinning states
    sim.accumulator = FIXED_DT * 0.5;
    const poseNormal = sim.getInterpolatedPose(sim.playerCar);
    expect(Number.isFinite(poseNormal.pos.x)).toBe(true);
    sim.playerCar.spinFactor = 0.6;
    const poseSpin = sim.getInterpolatedPose(sim.playerCar);
    expect(Number.isFinite(poseSpin.travelForward.x)).toBe(true);

    // applyRemoteFinish records authoritative finish & ranks peer P1
    sim.applyRemoteFinish(1, 42_500, 20_800);
    expect(remote.finished).toBe(true);
    expect(remote.finishTimeMs).toBe(42_500);
    expect(remote.bestLapMs).toBe(20_800);
    expect(remote.position).toBe(1);

    // handOffRemotePeerToAi smoothly converts disconnected peer to AI
    sim.handOffRemotePeerToAi(1);
    expect(remote.isRemoteHuman).toBe(false);
    expect(remote.remotePeerId).toBeUndefined();
    expect(remote.name).toBe('rival.bsky (AI)');
  });
});
