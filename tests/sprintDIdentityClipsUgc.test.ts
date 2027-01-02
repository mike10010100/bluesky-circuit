import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  formatClipFilename,
  InstantClipRecorder,
  pickSupportedClipMimeType,
} from '../src/app/clipRecorder';
import { PROGRESS_CARS } from '../src/content/cars';
import { ALL_TRACKS } from '../src/content/tracks';
import { SIM_VERSION } from '../src/sim/types';
import {
  applyDirectLiveryToCarSpec,
  applyLiveryToCarSpec,
  ATPROTO_PROFILE_NSID,
  buildCarRigVisualKey,
  createDefaultRacerProfile,
  getEffectiveLiveryForCar,
  sanitizeCarLiveryOverride,
  sanitizeHexColor,
  sanitizeRaceNumber,
  sanitizeRacerProfile,
  sanitizeRacerTagline,
  toAtprotoProfileRecord,
  type RacerProfile,
} from '../src/storage/racerProfile';
import { LIVERY_PRESETS, mergeRacerProfiles } from '../src/storage/racerProfileSync';
import { computeTrackChaosRating } from '../src/storage/trackChaos';
import { TRACK_FORGE_TEMPLATES } from '../src/storage/trackForgeTemplates';

describe('Sprint D: Custom Liveries & Sovereign ATProto Racer Profile', () => {
  it('sanitizes hex colors, racing numbers, taglines, and car livery overrides strictly', () => {
    expect(sanitizeHexColor('#00A8FF', '#ffffff')).toBe('#00a8ff');
    expect(sanitizeHexColor('javascript:alert(1)', '#112233')).toBe('#112233');
    expect(sanitizeHexColor('#fff', '#112233')).toBe('#112233');

    expect(sanitizeRaceNumber(42)).toBe(42);
    expect(sanitizeRaceNumber(1234)).toBe(999);
    expect(sanitizeRaceNumber(-5)).toBe(0);
    expect(sanitizeRaceNumber('not-a-num', 88)).toBe(88);

    expect(sanitizeRacerTagline('  Drift\x00\x07  Kings  \n 94  ')).toBe('Drift Kings 94');
    expect(sanitizeRacerTagline('A'.repeat(100)).length).toBe(48);

    expect(sanitizeCarLiveryOverride({ p: '#ff0055', s: '#ffffff', a: '#00e5ff', n: 27 })).toEqual({
      primary: '#ff0055',
      secondary: '#ffffff',
      accent: '#00e5ff',
      raceNumber: 27,
    });
    expect(
      sanitizeCarLiveryOverride({ primary: 'bad', secondary: '#ffffff', accent: '#000000' }),
    ).toBeNull();
  });

  it('caps profile liveries, strips unsafe keys, and emits valid ATProto profile records', () => {
    const rawLiveries: Record<string, unknown> = {
      '../bad': { primary: '#111111', secondary: '#222222', accent: '#333333' },
      'vectra-f94': { primary: '#00a8ff', secondary: '#f8fafc', accent: '#ffd43b', raceNumber: 94 },
    };
    for (let i = 0; i < 30; i++) {
      rawLiveries[`car-${i}`] = { primary: '#112233', secondary: '#445566', accent: '#778899' };
    }
    const clean = sanitizeRacerProfile({
      raceNumber: 94,
      tagline: 'Blue Sky Works Team',
      favoriteCarId: 'vectra-f94',
      customLiveries: rawLiveries,
      updatedAt: '2027-01-02T14:00:00.000Z',
    });
    expect(clean.customLiveries['../bad']).toBeUndefined();
    expect(Object.keys(clean.customLiveries).length).toBe(24);
    expect(clean.customLiveries['vectra-f94']?.primary).toBe('#00a8ff');

    const record = toAtprotoProfileRecord(clean);
    expect(record.$type).toBe(ATPROTO_PROFILE_NSID);
    expect(record.version).toBe(1);
    expect(record.raceNumber).toBe(94);
    expect(record.tagline).toBe('Blue Sky Works Team');
  });

  it('applies custom liveries purely visually without altering car physics or SIM_VERSION', () => {
    expect(SIM_VERSION).toBe('0.6.0');
    const base = PROGRESS_CARS[0];
    const preset = LIVERY_PRESETS[1];
    const profile: RacerProfile = {
      ...createDefaultRacerProfile(),
      raceNumber: 77,
      updatedAt: '2027-01-02T14:00:00.000Z',
      customLiveries: {
        [base.id]: {
          primary: preset.primary,
          secondary: preset.secondary,
          accent: preset.accent,
          raceNumber: 77,
        },
      },
    };
    const painted = applyLiveryToCarSpec(base, profile);
    expect(painted.primaryColor).toBe(preset.primary);
    expect(painted.secondaryColor).toBe(preset.secondary);
    expect(painted.accentColor).toBe(preset.accent);
    expect(painted.number).toBe(77);
    expect(painted.topSpeed).toBe(base.topSpeed);
    expect(painted.accel).toBe(base.accel);
    expect(painted.grip).toBe(base.grip);
    expect(buildCarRigVisualKey(painted)).not.toBe(buildCarRigVisualKey(base));

    const direct = applyDirectLiveryToCarSpec(base, getEffectiveLiveryForCar(base, profile));
    expect(direct.primaryColor).toBe(preset.primary);
    expect(direct.number).toBe(77);
  });

  it('merges local and remote PDS profiles keeping newest timestamp and disjoint liveries', () => {
    const local: RacerProfile = {
      version: 1,
      raceNumber: 12,
      tagline: 'Old Local',
      customLiveries: {
        'corsa-stratos': { primary: '#111111', secondary: '#222222', accent: '#333333' },
      },
      updatedAt: '2027-01-01T10:00:00.000Z',
    };
    const remote: RacerProfile = {
      version: 1,
      raceNumber: 99,
      tagline: 'New PDS Team',
      customLiveries: {
        'vectra-f94': { primary: '#aa0000', secondary: '#ffffff', accent: '#ffcc00' },
      },
      updatedAt: '2027-01-02T10:00:00.000Z',
    };
    const merged = mergeRacerProfiles(local, remote);
    expect(merged.raceNumber).toBe(99);
    expect(merged.tagline).toBe('New PDS Team');
    expect(merged.customLiveries['vectra-f94']?.primary).toBe('#aa0000');
    expect(merged.customLiveries['corsa-stratos']?.primary).toBe('#111111');
  });
});

describe('Sprint D: 6-Second Instant Highlight Clip Recorder', () => {
  const origMediaRecorder = globalThis.MediaRecorder;
  const origWindow = (globalThis as { window?: unknown }).window;

  afterEach(() => {
    vi.restoreAllMocks();
    (globalThis as { MediaRecorder?: unknown }).MediaRecorder = origMediaRecorder;
    (globalThis as { window?: unknown }).window = origWindow;
  });

  it('negotiates preferred WebM/MP4 MIME types and generates clean filenames', () => {
    expect(pickSupportedClipMimeType((m) => m === 'video/webm;codecs=vp9')).toEqual({
      mimeType: 'video/webm;codecs=vp9',
      extension: 'webm',
    });
    expect(pickSupportedClipMimeType((m) => m === 'video/mp4')).toEqual({
      mimeType: 'video/mp4',
      extension: 'mp4',
    });
    expect(formatClipFilename('Neo-Tokyo 360° Skyway!', 'webm')).toBe(
      'bluesky-circuit-neo-tokyo-360-skyway-6s.webm',
    );
  });

  it('captures one-shot and rolling highlight clips cleanly via MediaRecorder', async () => {
    let trackStopped = false;
    const fakeStream = {
      active: true,
      getTracks: () => [
        {
          stop: () => {
            trackStopped = true;
          },
        },
      ],
    } as unknown as MediaStream;

    class MockMediaRecorder {
      static isTypeSupported = (m: string) => m === 'video/webm;codecs=vp8';
      state: 'inactive' | 'recording' = 'inactive';
      private listeners = new Map<string, Array<(ev: unknown) => void>>();
      addEventListener(type: string, cb: (ev: unknown) => void): void {
        const list = this.listeners.get(type) ?? [];
        list.push(cb);
        this.listeners.set(type, list);
      }
      start(): void {
        this.state = 'recording';
      }
      stop(): void {
        if (this.state === 'inactive') return;
        this.state = 'inactive';
        const dataEvt = { data: new Blob([new Uint8Array([1, 2, 3, 4])], { type: 'video/webm' }) };
        for (const fn of this.listeners.get('dataavailable') ?? []) fn(dataEvt);
        for (const fn of this.listeners.get('stop') ?? []) fn({});
      }
    }

    (globalThis as { MediaRecorder?: unknown }).MediaRecorder = MockMediaRecorder;
    (globalThis as { window?: unknown }).window = globalThis;

    const fakeCanvas = {
      captureStream: () => fakeStream,
    } as unknown as HTMLCanvasElement;

    const rec = new InstantClipRecorder();
    const clip = await rec.captureHighlight(fakeCanvas, 'Riviera Sunway', 25);
    expect(clip).not.toBeNull();
    expect(clip?.extension).toBe('webm');
    expect(clip?.blob.size).toBe(4);
    expect(clip?.filename).toBe('bluesky-circuit-riviera-sunway-6s.webm');
    expect(rec.getUiState().hasReadyClip).toBe(true);

    // Rolling buffer + finish finalization + clean shutdown
    expect(rec.startRollingBuffer(fakeCanvas, 'Aqua Loop')).toBe(true);
    expect(rec.getUiState().rolling).toBe(true);
    rec.finalizeRollingAtFinish();
    expect(rec.getUiState().rolling).toBe(false);
    expect(rec.getLatestClip()?.trackName).toBe('Aqua Loop');
    rec.stopAll();
    expect(trackStopped).toBe(true);
  });
});

describe('Sprint D: Track Forge Chaos Rating & UGC Metadata', () => {
  it('ranks classic clean tracks lower than Hyper Stunt 360-loop chaos tracks', () => {
    const cleanTrack = ALL_TRACKS.find((t) => t.id === 'riviera-sunway')!;
    const cleanRating = computeTrackChaosRating(cleanTrack);
    expect(['clean', 'technical']).toContain(cleanRating.tier);

    const loopTemplate = TRACK_FORGE_TEMPLATES.find((t) =>
      t.draft.controlPoints.some((cp) => (cp.loopRadius ?? 0) > 0),
    )!;
    const stuntRating = computeTrackChaosRating({
      controlPoints: loopTemplate.draft.controlPoints,
      stuntFeatures: {
        ...loopTemplate.draft.stuntFeatures,
        gaps: [{ startFrac: 0.4, endFrac: 0.43, bypassSide: 'left', bypassWidth: 5, dropDepth: 3 }],
        drawbridges: [
          {
            startFrac: 0.7,
            endFrac: 0.74,
            cycleSec: 12,
            phaseSec: 1,
            maxAngleDeg: 30,
            bypassSide: 'right',
            bypassWidth: 6,
          },
        ],
      },
      surface: 'ice',
    });
    expect(stuntRating.score).toBeGreaterThan(cleanRating.score + 40);
    expect(['wild', 'insane']).toContain(stuntRating.tier);
    expect(stuntRating.tags).toContain('360° LOOP');
    expect(stuntRating.tags).toContain('CHASM JUMP');
    expect(stuntRating.tags).toContain('DRAWBRIDGE');
  });
});
