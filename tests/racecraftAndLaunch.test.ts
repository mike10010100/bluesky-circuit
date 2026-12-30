import { describe, expect, it } from 'vitest';
import {
  getMusicBarData,
  getThemeSongArrangement,
  MUSIC_BASE_BPM,
  MUSIC_FINAL_LAP_BPM,
} from '../src/audio/musicTracks';
import { computePackVoiceTargets } from '../src/audio/packAudio';
import { PROGRESS_CARS } from '../src/content/cars';
import { ALL_TRACKS } from '../src/content/tracks';
import { getPitStripBounds } from '../src/sim/damage';
import { computeProximityContacts, computeUpcomingRacecraftCue } from '../src/sim/racecraft';
import {
  evaluateCountdownLaunch,
  LAUNCH_GOOD_MIN,
  LAUNCH_OVERREV_MIN,
  LAUNCH_SWEET_MAX,
  LAUNCH_SWEET_MIN,
  RaceSimulation,
} from '../src/sim/raceState';
import type { TrackThemeId } from '../src/sim/types';

function createSim(opts?: {
  trackId?: string;
  aiCount?: number;
  laps?: number;
  timeAttack?: boolean;
  damageEnabled?: boolean;
}) {
  const track =
    ALL_TRACKS.find((t) => t.id === (opts?.trackId ?? 'riviera-sunway')) ?? ALL_TRACKS[0];
  return new RaceSimulation({
    track,
    playerSpec: PROGRESS_CARS[0],
    allSpecs: PROGRESS_CARS,
    aiCount: opts?.aiCount ?? 6,
    difficulty: 'pro',
    raceCc: 200,
    laps: opts?.laps ?? 2,
    manualTransmission: false,
    rngSeed: 12345,
    timeAttack: opts?.timeAttack ?? false,
    damageEnabled: opts?.damageEnabled ?? true,
  });
}

describe('Countdown Perfect Launch & Final Lap detection', () => {
  it('grades RPM ratios across all 4 launch buckets and exact boundary thresholds', () => {
    expect(evaluateCountdownLaunch(0.2)).toBe('none');
    expect(evaluateCountdownLaunch(LAUNCH_GOOD_MIN - 0.01)).toBe('none');
    expect(evaluateCountdownLaunch(LAUNCH_GOOD_MIN)).toBe('good');
    expect(evaluateCountdownLaunch(LAUNCH_SWEET_MIN - 0.01)).toBe('good');
    expect(evaluateCountdownLaunch(LAUNCH_SWEET_MIN)).toBe('perfect');
    expect(evaluateCountdownLaunch(LAUNCH_SWEET_MAX)).toBe('perfect');
    expect(evaluateCountdownLaunch(LAUNCH_SWEET_MAX + 0.01)).toBe('good');
    expect(evaluateCountdownLaunch(LAUNCH_OVERREV_MIN)).toBe('good');
    expect(evaluateCountdownLaunch(LAUNCH_OVERREV_MIN + 0.01)).toBe('wheelspin');
    expect(evaluateCountdownLaunch(0.99)).toBe('wheelspin');
  });

  it('awards PERFECT START boost in Quick Race, wheelspin on over-rev, and stays inert in Time Attack', () => {
    // 1. Sweet spot throttle (~0.72) -> perfect launch
    const perfectSim = createSim({ aiCount: 3, timeAttack: false });
    let grade: string | null = null;
    for (let i = 0; i < 450 && perfectSim.phase === 'countdown'; i++) {
      const res = perfectSim.step(1 / 120, { throttle: 0.72, brake: 0, steer: 0, drift: false });
      if (res.countdownTick === 0) grade = res.playerLaunchGrade;
    }
    expect(grade).toBe('perfect');
    expect(perfectSim.playerCar.launchGrade).toBe('perfect');
    expect(perfectSim.playerCar.vLong).toBeGreaterThanOrEqual(10);
    expect(perfectSim.playerCar.boostTimer).toBeGreaterThan(0.5);
    expect(perfectSim.playerCar.stuntCallout).toBe('PERFECT START!');
    // Non-stunt tracks must also expire the launch callout banner cleanly
    for (let i = 0; i < 240; i++) {
      perfectSim.step(1 / 120, { throttle: 1, brake: 0, steer: 0, drift: false });
    }
    expect(perfectSim.playerCar.stuntCallout).toBe('');
    expect(perfectSim.playerCar.stuntCalloutTimer).toBe(0);

    // 2. Good start (~0.56) -> mild launch burst
    const goodSim = createSim({ aiCount: 1, timeAttack: false });
    goodSim.countdownSec = 0.005;
    goodSim.playerCar.rpm = goodSim.playerCar.spec.maxRpm * 0.56;
    const goodRes = goodSim.step(1 / 120, { throttle: 0.56, brake: 0, steer: 0, drift: false });
    expect(goodRes.playerLaunchGrade).toBe('good');
    expect(goodSim.playerCar.stuntCallout).toBe('GOOD START!');

    // 3. Full mash over-rev -> wheelspin
    const spinSim = createSim({ aiCount: 1, timeAttack: false });
    for (let i = 0; i < 450 && spinSim.phase === 'countdown'; i++) {
      spinSim.step(1 / 120, { throttle: 1.0, brake: 0, steer: 0, drift: false });
    }
    expect(spinSim.playerCar.launchGrade).toBe('wheelspin');
    expect(spinSim.playerCar.stuntCallout).toBe('WHEELSPIN!');

    // 4. Time Attack MUST ignore launch bonuses for bit-exact SIM_VERSION 0.6.0 proofs
    const taSim = createSim({ aiCount: 0, timeAttack: true });
    let taGrade: string | null = null;
    for (let i = 0; i < 450 && taSim.phase === 'countdown'; i++) {
      const res = taSim.step(1 / 120, { throttle: 0.72, brake: 0, steer: 0, drift: false });
      if (res.countdownTick === 0) taGrade = res.playerLaunchGrade;
    }
    expect(taGrade).toBeNull();
    expect(taSim.playerCar.launchGrade).toBe('none');
    expect(taSim.playerCar.boostTimer).toBe(0);
    expect(taSim.playerCar.vLong).toBeLessThan(1.0);
  });

  it('triggers finalLapTriggered strictly on entering the last lap of a multi-lap non-TA race', () => {
    const sim = createSim({ aiCount: 0, laps: 2, timeAttack: false });
    sim.countdownSec = 0;
    sim.step(1 / 120, { throttle: 0, brake: 0, steer: 0, drift: false });

    const p = sim.playerCar;
    p.lap = 1;
    p.checkpointMask = 7;
    p.s = sim.spline.totalLength - 0.5;
    p.vLong = 60;
    p.speed = 60;

    let finalLapFired = false;
    for (let i = 0; i < 30; i++) {
      const res = sim.step(1 / 120, { throttle: 1, brake: 0, steer: 0, drift: false });
      if (res.finalLapTriggered) finalLapFired = true;
    }
    expect(finalLapFired).toBe(true);
    expect(p.lap).toBe(2);

    // 1-lap race never fires finalLapTriggered
    const oneLap = createSim({ aiCount: 0, laps: 1, timeAttack: false });
    oneLap.countdownSec = 0;
    oneLap.step(1 / 120, { throttle: 0, brake: 0, steer: 0, drift: false });
    oneLap.playerCar.lap = 1;
    oneLap.playerCar.checkpointMask = 7;
    oneLap.playerCar.s = oneLap.spline.totalLength - 0.5;
    oneLap.playerCar.vLong = 60;
    let oneLapFired = false;
    for (let i = 0; i < 30; i++) {
      const res = oneLap.step(1 / 120, { throttle: 1, brake: 0, steer: 0, drift: false });
      if (res.finalLapTriggered) oneLapFired = true;
    }
    expect(oneLapFired).toBe(false);
  });
});

describe('Racecraft foresight callouts & blind-spot proximity radar', () => {
  it('suppresses callouts when slow, wrongWay, finished, or inside a loop', () => {
    const sim = createSim({ aiCount: 0 });
    const p = sim.playerCar;
    p.speed = 8;
    expect(computeUpcomingRacecraftCue(sim.spline, p, 5, true)).toBeNull();
    p.speed = 60;
    p.wrongWay = true;
    expect(computeUpcomingRacecraftCue(sim.spline, p, 5, true)).toBeNull();
    p.wrongWay = false;
    p.finished = true;
    expect(computeUpcomingRacecraftCue(sim.spline, p, 5, true)).toBeNull();
    p.finished = false;
    p.onLoop = true;
    expect(computeUpcomingRacecraftCue(sim.spline, p, 5, true)).toBeNull();
  });

  it('detects left/right corners and lets damaged Pit Repair cues override corners', () => {
    const sim = createSim({ aiCount: 0 });
    const p = sim.playerCar;
    p.speed = 65;

    // Scan track for a sharp corner or hairpin
    const seenSeverities = new Set<string>();
    const seenKinds = new Set<string>();
    for (let s = 0; s < sim.spline.totalLength; s += 20) {
      p.s = s;
      p.health = 1.0;
      const cue = computeUpcomingRacecraftCue(sim.spline, p, 5, true);
      if (cue) {
        seenSeverities.add(cue.severity);
        seenKinds.add(cue.kind);
      }
    }
    expect(seenKinds.has('turn-left') || seenKinds.has('turn-right')).toBe(true);
    expect(seenSeverities.size).toBeGreaterThanOrEqual(1);

    // Damage car approaching pit repair strip -> PIT STRIP cue wins
    const pit = getPitStripBounds(sim.spline);
    p.s = sim.spline.wrapS(pit.startS - 90);
    p.health = 0.35;
    const pitCue = computeUpcomingRacecraftCue(sim.spline, p, 5, true);
    expect(pitCue?.kind).toBe('pit');
    expect(pitCue?.severity).toBe('pit');
    expect(pitCue?.label).toContain('PIT STRIP');
  });

  it('emits stunt hazard callouts across stunt tracks (loops, gaps, drawbridges, splits)', () => {
    const stuntTracks = ALL_TRACKS.filter((t) => t.isStunt);
    expect(stuntTracks.length).toBeGreaterThan(0);
    const seenStuntKinds = new Set<string>();

    for (const tr of stuntTracks) {
      const sim = createSim({ trackId: tr.id, aiCount: 0 });
      const p = sim.playerCar;
      p.speed = 70;
      p.health = 1.0;
      for (let t = 0; t <= 12; t += 3) {
        for (let s = 0; s < sim.spline.totalLength; s += 25) {
          p.s = s;
          const cue = computeUpcomingRacecraftCue(sim.spline, p, t, false);
          if (cue && cue.severity === 'hazard') seenStuntKinds.add(cue.kind);
        }
      }
    }
    expect(seenStuntKinds.size).toBeGreaterThanOrEqual(2);
  });

  it('computes left/right PIT pocket danger, rear closing threats, human flags, and 8-blip cap', () => {
    const sim = createSim({ aiCount: 12 });
    const p = sim.playerCar;
    p.s = 200;
    p.d = 0;
    p.vLong = 55;

    // Move everyone far away first
    for (const c of sim.cars) {
      if (!c.isPlayer) c.s = sim.spline.wrapS(200 + 400);
    }
    const clean = computeProximityContacts(p, sim.cars, sim.spline);
    expect(clean.active).toBe(false);
    expect(clean.blips).toHaveLength(0);

    // Place 1 car left side-by-side, 1 right rear-quarter human, 1 closing behind, and 7 more within range
    const others = sim.cars.filter((c) => !c.isPlayer);
    others[0].s = 201;
    others[0].d = -2.8;
    others[1].s = 197;
    others[1].d = 2.6;
    others[1].isRemoteHuman = true;
    others[2].s = 192;
    others[2].d = 0.5;
    others[2].vLong = 70;
    for (let i = 3; i < 10; i++) {
      others[i].s = 200 + (i - 2) * 2;
      others[i].d = -4;
    }

    const active = computeProximityContacts(p, sim.cars, sim.spline);
    expect(active.active).toBe(true);
    expect(active.blips.length).toBe(8);
    expect(active.leftDanger).toBeGreaterThan(0.5);
    expect(active.rightDanger).toBeGreaterThan(0.5);
    expect(active.rearDanger).toBeGreaterThan(0.4);
    expect(active.blips.some((b) => b.isHuman)).toBe(true);
  });
});

describe('Spatial Pack Audio Doppler & 16-bar Adaptive Music Tracks', () => {
  it('pans left/right correctly, shifts Doppler pitch on approach vs recede, and caps at 3 voices', () => {
    const sim = createSim({ aiCount: 5 });
    const p = sim.playerCar;
    p.worldPos = { x: 0, y: 0, z: 0 };
    p.worldRight = { x: 1, y: 0, z: 0 };
    p.travelForward = { x: 0, y: 0, z: -1 };
    p.speed = 60;

    const others = sim.cars.filter((c) => !c.isPlayer);
    others[0].worldPos = { x: 10, y: 0, z: -5 }; // right side
    others[0].travelForward = { x: 0, y: 0, z: 1 }; // approaching head-on -> higher Doppler
    others[0].speed = 70;
    others[0].rpm = others[0].spec.maxRpm * 0.7;

    others[1].worldPos = { x: -12, y: 0, z: 8 }; // left side, moving away -> lower Doppler
    others[1].travelForward = { x: 0, y: 0, z: 1 };
    others[1].speed = 70;
    others[1].rpm = others[1].spec.maxRpm * 0.7;
    others[1].spec = { ...others[0].spec };

    others[2].worldPos = { x: 0, y: 0, z: -30 };
    others[2].isRemoteHuman = true;
    others[3].worldPos = { x: 0, y: 0, z: -26 };
    others[4].worldPos = { x: 0, y: 0, z: -200 }; // beyond 55m cutoff

    const racing = computePackVoiceTargets(p, sim.cars, sim.spline, 'racing', 0, 3);
    expect(racing).toHaveLength(3);
    expect(racing[0].pan).toBeGreaterThan(0.5);
    expect(racing[1].pan).toBeLessThan(-0.5);
    expect(racing[0].freq).toBeGreaterThan(racing[1].freq);
    expect(racing.every((v) => v.active && v.gain > 0)).toBe(true);

    // Countdown grid rumble mode
    const grid = computePackVoiceTargets(p, sim.cars, sim.spline, 'countdown', 2.4, 3);
    expect(grid.length).toBe(3);
    expect(grid[0].cutoff).toBe(620);

    // Solo car returns empty array
    expect(computePackVoiceTargets(p, [p], sim.spline, 'racing', 0, 3)).toEqual([]);
  });

  it('provides complete 16-bar A/B/Chorus/Turnaround arrangements for all 8 track themes', () => {
    expect(MUSIC_FINAL_LAP_BPM).toBeGreaterThan(MUSIC_BASE_BPM);
    const themes: TrackThemeId[] = [
      'coastal',
      'alpine',
      'neotokyo',
      'europe',
      'americana',
      'outback',
      'frost',
      'fantasy',
    ];
    for (const theme of themes) {
      const arr = getThemeSongArrangement(theme);
      expect(arr.sectionA.chords).toHaveLength(4);
      expect(arr.sectionB.chords).toHaveLength(4);
      expect(arr.fillArp).toHaveLength(4);
      expect(arr.finalLapTranspose).toBeGreaterThan(1.0);

      const verse = getMusicBarData(theme, 0, 0);
      expect(verse.isChorus).toBe(false);
      expect(verse.isTurnaroundBeat).toBe(false);

      const chorus = getMusicBarData(theme, 8, 0);
      expect(chorus.isChorus).toBe(true);
      expect(chorus.leadStepNote).toBeGreaterThan(0);

      const fill = getMusicBarData(theme, 7, 15);
      expect(fill.isTurnaroundBeat).toBe(true);
      expect(fill.leadStepNote).toBe(arr.fillArp[3]);
    }
  });
});
