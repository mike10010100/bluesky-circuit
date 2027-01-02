import { describe, expect, it } from 'vitest';
import { ALL_CARS } from '../src/content/cars/catalog';
import { ALL_TRACKS } from '../src/content/tracks';
import { STUNT_TRACKS } from '../src/content/tracks/stuntCatalog';
import { detectGamepadFamily } from '../src/input/bindings';
import { isDualSenseGamepadId } from '../src/input/dualsenseTriggers';
import { decodeManualSignalCode, encodeManualSignalCode } from '../src/net/protocol';
import { sanitizeSectorMs, stripTrailingSlashes } from '../src/sim/codecUtils';
import {
  encodeInputProof,
  InputProofRecorder,
  verifyInputProofDeterministic,
  type InputProofData,
} from '../src/sim/inputProof';
import { verifyInputProofAsync } from '../src/sim/replayVerifyClient';
import { RaceSimulation } from '../src/sim/raceState';
import { CANONICAL_TIME_ATTACK_CC } from '../src/sim/surface';
import type { GhostReplayData } from '../src/sim/types';
import { validateAndBuildCustomTrack } from '../src/storage/customTracks';
import { TRACK_FORGE_TEMPLATES } from '../src/storage/trackForgeTemplates';
import { encodeGhostCode, GhostRecorder } from '../src/storage/ghostCodec';
import { isBenignBackgroundIdbError } from '../src/storage/telemetry';

describe('Regression suite for bugs uncovered during quality audit', () => {
  it('accepts legitimate high-altitude Hyper Stunt Cup jumps (>10.2m) in verifyInputProofDeterministic with ghostCode', async () => {
    const corkscrew = STUNT_TRACKS.find((t) => t.id === 'stunt-zero-g-corkscrew')!;
    const spec = ALL_CARS[0];
    const sim = new RaceSimulation({
      track: corkscrew,
      playerSpec: spec,
      allSpecs: [spec],
      aiCount: 0,
      difficulty: 'pro',
      raceCc: CANONICAL_TIME_ATTACK_CC,
      laps: 2,
      manualTransmission: false,
      playerName: 'STUNT_TEST',
      timeAttack: true,
    });
    const ghostRec = new GhostRecorder(corkscrew.id, spec.id, 'STUNT_TEST');
    const proofRec = new InputProofRecorder(corkscrew.id, spec.id, 'STUNT_TEST', false);

    let maxY = 0;
    let completedGhost: GhostReplayData | null = null;
    let completedProof: InputProofData | null = null;

    for (let i = 0; i < 60 * 80; i++) {
      sim.step(
        1 / 60,
        { throttle: 0, brake: 0, steer: 0, drift: false },
        {
          autopilotPlayer: true,
          onFixedStep: (dt) => {
            if (sim.playerCar.yOffset > maxY) maxY = sim.playerCar.yOffset;
            const g = ghostRec.recordStep(sim.playerCar, dt);
            const p = sim.lastTimeAttackTick
              ? proofRec.recordTick(sim.lastTimeAttackTick, sim.playerCar)
              : null;
            if (p && !completedProof) {
              completedProof = p;
              completedGhost = g;
            }
          },
        },
      );
      if (completedProof) break;
    }

    expect(maxY).toBeGreaterThan(10.2);
    expect(completedGhost).not.toBeNull();
    expect(completedProof).not.toBeNull();

    const ghostCode = await encodeGhostCode(completedGhost!);
    const proofCode = await encodeInputProof(completedProof!);
    const res = await verifyInputProofDeterministic(proofCode, {
      trackId: corkscrew.id,
      carId: spec.id,
      lapMs: completedProof!.lapMs,
      ghostCode,
    });

    expect(res.ok).toBe(true);
    expect(res.exactStateMatch).toBe(true);
  });

  it('resets GhostRecorder cleanly when lap advances with <10 samples instead of emitting a bogus mid-lap ghost', () => {
    const sim = new RaceSimulation({
      track: ALL_TRACKS[0],
      playerSpec: ALL_CARS[0],
      allSpecs: [ALL_CARS[0]],
      aiCount: 0,
      difficulty: 'pro',
      laps: 3,
      manualTransmission: false,
      playerName: 'TEST',
      timeAttack: true,
    });
    const rec = new GhostRecorder(ALL_TRACKS[0].id, ALL_CARS[0].id, 'TEST');
    const car = sim.playerCar;
    car.lap = 1;
    car.lastLapMs = 25_000;
    for (let i = 0; i < 3; i++) {
      expect(rec.recordStep(car, 0.05)).toBeNull();
    }
    car.lap = 2;
    expect(rec.recordStep(car, 0.05)).toBeNull();
    for (let i = 0; i < 20; i++) {
      expect(rec.recordStep(car, 0.05)).toBeNull();
    }
  });

  it('classifies Xbox Wireless Controllers as xbox and NOT PlayStation or DualSense', () => {
    const xboxId = 'Xbox Wireless Controller (STANDARD GAMEPAD Vendor: 045e Product: 02fd)';
    expect(detectGamepadFamily(xboxId)).toBe('xbox');
    expect(isDualSenseGamepadId(xboxId)).toBe(false);
    expect(isDualSenseGamepadId('Xbox Wireless Controller')).toBe(false);
    expect(detectGamepadFamily('DualSense Wireless Controller (054c-0ce6)')).toBe('playstation');
    expect(isDualSenseGamepadId('DualSense Wireless Controller (054c-0ce6)')).toBe(true);
    expect(detectGamepadFamily('Nintendo Switch Pro Controller (057e)')).toBe('nintendo');
    expect(isDualSenseGamepadId('Nintendo Wireless Controller (057e)')).toBe(false);
  });

  it('falls back to RACER when a manual P2P invite handle contains only control/BiDi characters', async () => {
    const code = await encodeManualSignalCode({
      v: 1,
      kind: 'offer',
      roomId: 'ROOM42',
      handle: '  \u0007\u202e\u2066  ',
      carId: 'vectra-f94',
      sdp: 'v=0\r\no=- 1 2 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\n',
    });
    const decoded = await decodeManualSignalCode(code);
    expect(decoded.handle).toBe('RACER');
  });

  it('preserves explicit 0 values, rejects NaN fracs, sets isStunt accurately, trims AT-URIs, and rejects >6000m tracks fast', () => {
    const oval = TRACK_FORGE_TEMPLATES[5].draft;

    const plainRes = validateAndBuildCustomTrack({
      ...oval,
      stuntFeatures: {},
      atUri: '  at://did:plc:abc123/com.mike10010100.blueskycircuit.track/3abc  ',
    });
    expect(plainRes.ok).toBe(true);
    expect(plainRes.track?.isStunt).toBe(false);
    expect(plainRes.track?.atUri).toBe(
      'at://did:plc:abc123/com.mike10010100.blueskycircuit.track/3abc',
    );

    const stuntRes = validateAndBuildCustomTrack({
      ...oval,
      surface: 'mixed',
      surfaceZones: [
        { startFrac: Number.NaN, endFrac: 0.5, surface: 'gravel' },
        { startFrac: 0.2, endFrac: 0.6, surface: 'ice' },
      ],
      stuntFeatures: {
        drawbridges: [
          { startFrac: 0.2, endFrac: 0.24, cycleSec: 12, phaseSec: 0, maxAngleDeg: 28 },
        ],
        smashGates: [{ sFrac: 0.5, dCenter: 0, halfWidth: 5, style: 'neon-holo', boostBonus: 0 }],
        hazards: [
          { kind: 'puddle', startFrac: Number.NaN, endFrac: 0.4, dCenter: 0, halfWidth: 4 },
          { kind: 'crosswind', startFrac: 0.4, endFrac: Number.NaN, strength: 8, cycleSec: 5 },
          { kind: 'sweeper', sFrac: Number.NaN, sweepHalfSpan: 5, barHalfWidth: 2, cycleSec: 4 },
        ],
      },
    });
    expect(stuntRes.ok).toBe(true);
    expect(stuntRes.track?.isStunt).toBe(true);
    expect(stuntRes.track?.stuntFeatures?.drawbridges?.[0].phaseSec).toBe(0);
    expect(stuntRes.track?.stuntFeatures?.smashGates?.[0].boostBonus).toBe(0);
    expect(stuntRes.track?.stuntFeatures?.hazards).toBeUndefined();
    expect(stuntRes.track?.surfaceZones).toHaveLength(1);

    const giantPts = oval.controlPoints.map((p) => ({ ...p, x: p.x * 4, z: p.z * 4 }));
    const t0 = performance.now();
    const giantRes = validateAndBuildCustomTrack({ ...oval, controlPoints: giantPts });
    const elapsedMs = performance.now() - t0;
    expect(giantRes.ok).toBe(false);
    expect(giantRes.issues.some((s) => s.includes('too long'))).toBe(true);
    expect(elapsedMs).toBeLessThan(1500);
  });

  it('stripTrailingSlashes operates in linear O(n) time without ReDoS backtracking', () => {
    expect(stripTrailingSlashes('https://example.com///')).toBe('https://example.com');
    expect(stripTrailingSlashes('https://example.com')).toBe('https://example.com');
    expect(stripTrailingSlashes('////')).toBe('');
    expect(stripTrailingSlashes('')).toBe('');
    const hostile = 'https://a.com/' + '/'.repeat(100_000);
    const t0 = performance.now();
    expect(stripTrailingSlashes(hostile)).toBe('https://a.com');
    expect(performance.now() - t0).toBeLessThan(500);
  });

  it('sanitizeSectorMs bounds length, rounds valid entries, and strips NaN/out-of-range values', () => {
    expect(sanitizeSectorMs(null)).toEqual([]);
    expect(sanitizeSectorMs('not-an-array')).toEqual([]);
    expect(
      sanitizeSectorMs([
        10123.6,
        -5,
        Number.NaN,
        Number.POSITIVE_INFINITY,
        700_000,
        '200',
        12000.2,
      ]),
    ).toEqual([10124, 12000]);
    expect(sanitizeSectorMs(Array.from({ length: 15 }, (_, i) => i * 1000))).toHaveLength(10);
  });

  it('isBenignBackgroundIdbError catches iOS WebKit background IndexedDB closures without hiding real bugs', () => {
    const iosCleanupErr = new Error('Database closed');
    iosCleanupErr.stack =
      'db@https://circuit.mike10010100.com/assets/atproto-C0uc3Yd0.js:1:191308\ntransaction@...\ncleanup@...';
    expect(isBenignBackgroundIdbError(iosCleanupErr)).toBe(true);

    const domClosing = {
      name: 'InvalidStateError',
      message: 'The database connection is closing.',
    };
    expect(isBenignBackgroundIdbError(domClosing)).toBe(true);
    expect(isBenignBackgroundIdbError('Database closed')).toBe(true);

    const realErr = new TypeError('Cannot read properties of undefined');
    expect(isBenignBackgroundIdbError(realErr)).toBe(false);

    const unrelatedDbErr = new Error('Database closed');
    unrelatedDbErr.stack = 'at CustomAppModule (https://circuit.mike10010100.com/app.js:10:2)';
    expect(isBenignBackgroundIdbError(unrelatedDbErr)).toBe(false);
  });

  it('verifyInputProofAsync rejects forged BSC2 proofs even if simVersion is downgraded, while allowing empty legacy proofs', async () => {
    const emptyRes = await verifyInputProofAsync('', { simVersion: '0.5.0' });
    expect(emptyRes.ok).toBe(false);
    expect(emptyRes.skippedLegacy).toBe(true);
    expect(emptyRes.reason).toBe('NO_INPUT_PROOF');

    // Forged proof with downgraded simVersion MUST hard-reject (skippedLegacy falsy) — never fall back to BSC1!
    const forgedDowngrade = await verifyInputProofAsync('BSC2:forged_garbage_payload', {
      simVersion: '0.5.0',
    });
    expect(forgedDowngrade.ok).toBe(false);
    expect(forgedDowngrade.skippedLegacy).toBeFalsy();
  });
});
