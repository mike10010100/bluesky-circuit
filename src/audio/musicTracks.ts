import type { TrackThemeId } from '../sim/types';

export const MUSIC_BASE_BPM = 148;
export const MUSIC_FINAL_LAP_BPM = 158;

export interface MusicSectionData {
  chords: readonly (readonly number[])[];
  bassRoots: readonly number[];
  lead: readonly number[];
}

export interface ThemeSongArrangement {
  sectionA: MusicSectionData; // Bars 0..7 (verse / main hook)
  sectionB: MusicSectionData; // Bars 8..15 (soaring chorus / bridge)
  fillArp: readonly number[]; // 4-note 16th-note turnaround on bar 7 & bar 15
  finalLapTranspose: number; // subtle lift on final lap (1.0 or +1 semitone 1.05946)
}

export interface MusicBarSnapshot {
  chord: readonly number[];
  bassRoot: number;
  leadStepNote: number;
  isChorus: boolean;
  isTurnaroundBeat: boolean;
  finalLapTranspose: number;
}

const ARRANGEMENTS: Record<TrackThemeId, ThemeSongArrangement> = {
  coastal: {
    sectionA: {
      chords: [
        [349.23, 440.0, 523.25, 659.25],
        [392.0, 493.88, 587.33, 659.25],
        [329.63, 392.0, 493.88, 587.33],
        [220.0, 329.63, 392.0, 523.25],
      ],
      bassRoots: [87.31, 98.0, 82.41, 110.0],
      lead: [
        659.25, 0, 783.99, 880, 0, 783.99, 659.25, 0, 587.33, 659.25, 783.99, 0, 880, 0, 1046.5, 0,
      ],
    },
    sectionB: {
      chords: [
        [293.66, 349.23, 440.0, 523.25],
        [392.0, 493.88, 587.33, 698.46],
        [349.23, 440.0, 523.25, 659.25],
        [261.63, 329.63, 392.0, 493.88],
      ],
      bassRoots: [73.42, 98.0, 87.31, 65.41],
      lead: [
        1046.5, 0, 987.77, 880, 0, 783.99, 880, 0, 1046.5, 0, 1174.66, 1046.5, 880, 783.99, 987.77,
        0,
      ],
    },
    fillArp: [523.25, 659.25, 783.99, 1046.5],
    finalLapTranspose: 1.05946,
  },
  alpine: {
    sectionA: {
      chords: [
        [293.66, 369.99, 440.0, 587.33],
        [246.94, 369.99, 440.0, 493.88],
        [392.0, 493.88, 587.33, 739.99],
        [440.0, 554.37, 659.25, 783.99],
      ],
      bassRoots: [73.42, 61.74, 98.0, 110.0],
      lead: [
        587.33, 0, 739.99, 880, 739.99, 0, 659.25, 587.33, 493.88, 0, 587.33, 739.99, 880, 0,
        987.77, 880,
      ],
    },
    sectionB: {
      chords: [
        [329.63, 392.0, 493.88, 659.25],
        [440.0, 554.37, 659.25, 783.99],
        [293.66, 369.99, 440.0, 587.33],
        [392.0, 493.88, 587.33, 739.99],
      ],
      bassRoots: [82.41, 110.0, 73.42, 98.0],
      lead: [
        987.77, 0, 1174.66, 1108.73, 0, 880, 987.77, 0, 1174.66, 0, 1318.5, 1174.66, 987.77, 880,
        1108.73, 0,
      ],
    },
    fillArp: [440.0, 587.33, 739.99, 880.0],
    finalLapTranspose: 1.05946,
  },
  neotokyo: {
    sectionA: {
      chords: [
        [329.63, 392.0, 493.88],
        [261.63, 329.63, 392.0],
        [293.66, 369.99, 440.0],
        [246.94, 293.66, 369.99],
      ],
      bassRoots: [82.41, 65.41, 73.42, 61.74],
      lead: [
        659.25, 659.25, 0, 783.99, 987.77, 0, 880, 783.99, 659.25, 0, 587.33, 659.25, 739.99, 0,
        987.77, 0,
      ],
    },
    sectionB: {
      chords: [
        [261.63, 329.63, 392.0, 493.88],
        [293.66, 369.99, 440.0, 587.33],
        [329.63, 392.0, 493.88, 659.25],
        [246.94, 311.13, 369.99, 493.88],
      ],
      bassRoots: [65.41, 73.42, 82.41, 61.74],
      lead: [
        987.77, 987.77, 0, 1174.66, 1318.5, 0, 1174.66, 987.77, 880, 987.77, 1174.66, 0, 1318.5, 0,
        1479.98, 0,
      ],
    },
    fillArp: [493.88, 659.25, 783.99, 1318.5],
    finalLapTranspose: 1.05946,
  },
  europe: {
    sectionA: {
      chords: [
        [261.63, 329.63, 392.0, 493.88],
        [220.0, 261.63, 329.63, 392.0],
        [293.66, 349.23, 440.0, 523.25],
        [392.0, 493.88, 587.33, 698.46],
      ],
      bassRoots: [65.41, 110.0, 73.42, 98.0],
      lead: [
        523.25, 0, 659.25, 783.99, 0, 880, 783.99, 659.25, 587.33, 0, 698.46, 880, 783.99, 0,
        987.77, 783.99,
      ],
    },
    sectionB: {
      chords: [
        [349.23, 440.0, 523.25, 659.25],
        [329.63, 392.0, 493.88, 587.33],
        [293.66, 349.23, 440.0, 523.25],
        [392.0, 493.88, 587.33, 698.46],
      ],
      bassRoots: [87.31, 82.41, 73.42, 98.0],
      lead: [
        880, 0, 1046.5, 987.77, 0, 783.99, 659.25, 0, 880, 0, 987.77, 1046.5, 1174.66, 0, 1046.5,
        987.77,
      ],
    },
    fillArp: [392.0, 523.25, 659.25, 987.77],
    finalLapTranspose: 1.05946,
  },
  americana: {
    sectionA: {
      chords: [
        [392.0, 493.88, 587.33],
        [349.23, 440.0, 523.25],
        [261.63, 329.63, 392.0],
        [293.66, 369.99, 440.0],
      ],
      bassRoots: [98.0, 87.31, 65.41, 73.42],
      lead: [
        783.99, 0, 783.99, 880, 698.46, 0, 659.25, 587.33, 523.25, 659.25, 783.99, 0, 880, 0,
        987.77, 0,
      ],
    },
    sectionB: {
      chords: [
        [261.63, 329.63, 392.0],
        [293.66, 369.99, 440.0],
        [329.63, 392.0, 493.88],
        [392.0, 493.88, 587.33],
      ],
      bassRoots: [65.41, 73.42, 82.41, 98.0],
      lead: [
        1046.5, 0, 1046.5, 987.77, 880, 0, 783.99, 880, 987.77, 0, 1174.66, 0, 1046.5, 987.77, 880,
        0,
      ],
    },
    fillArp: [587.33, 698.46, 783.99, 1174.66],
    finalLapTranspose: 1.05946,
  },
  outback: {
    sectionA: {
      chords: [
        [293.66, 349.23, 440.0],
        [233.08, 293.66, 349.23],
        [261.63, 329.63, 392.0],
        [220.0, 277.18, 329.63, 392.0],
      ],
      bassRoots: [73.42, 58.27, 65.41, 55.0],
      lead: [
        587.33, 659.25, 698.46, 0, 880, 0, 698.46, 659.25, 587.33, 0, 523.25, 587.33, 659.25, 0,
        880, 0,
      ],
    },
    sectionB: {
      chords: [
        [233.08, 293.66, 349.23],
        [261.63, 329.63, 392.0],
        [293.66, 349.23, 440.0],
        [220.0, 277.18, 329.63],
      ],
      bassRoots: [58.27, 65.41, 73.42, 55.0],
      lead: [
        932.33, 0, 880, 783.99, 0, 698.46, 880, 0, 1046.5, 0, 932.33, 880, 783.99, 659.25, 880, 0,
      ],
    },
    fillArp: [440.0, 523.25, 698.46, 880.0],
    finalLapTranspose: 1.05946,
  },
  frost: {
    sectionA: {
      chords: [
        [369.99, 440.0, 554.37],
        [293.66, 369.99, 440.0],
        [220.0, 277.18, 329.63, 440.0],
        [329.63, 415.3, 493.88],
      ],
      bassRoots: [92.5, 73.42, 110.0, 82.41],
      lead: [
        739.99, 0, 880, 1108.73, 0, 987.77, 880, 739.99, 659.25, 0, 739.99, 880, 987.77, 0, 1108.73,
        0,
      ],
    },
    sectionB: {
      chords: [
        [293.66, 369.99, 440.0, 554.37],
        [329.63, 415.3, 493.88, 659.25],
        [369.99, 440.0, 554.37, 659.25],
        [246.94, 293.66, 369.99, 493.88],
      ],
      bassRoots: [73.42, 82.41, 92.5, 61.74],
      lead: [
        1108.73, 0, 1318.5, 1108.73, 987.77, 0, 880, 987.77, 1108.73, 0, 1479.98, 1318.5, 1108.73,
        987.77, 1318.5, 0,
      ],
    },
    fillArp: [554.37, 659.25, 880.0, 1108.73],
    finalLapTranspose: 1.05946,
  },
  fantasy: {
    sectionA: {
      chords: [
        [246.94, 311.13, 369.99, 493.88],
        [207.65, 246.94, 311.13, 415.3],
        [329.63, 415.3, 493.88, 659.25],
        [369.99, 466.16, 554.37, 739.99],
      ],
      bassRoots: [61.74, 103.83, 82.41, 92.5],
      lead: [
        987.77, 0, 1108.73, 1244.51, 0, 1108.73, 987.77, 830.61, 659.25, 739.99, 830.61, 987.77,
        1108.73, 0, 1479.98, 0,
      ],
    },
    sectionB: {
      chords: [
        [329.63, 415.3, 493.88, 659.25],
        [369.99, 466.16, 554.37, 739.99],
        [246.94, 311.13, 369.99, 493.88],
        [207.65, 246.94, 311.13, 415.3],
      ],
      bassRoots: [82.41, 92.5, 61.74, 103.83],
      lead: [
        1479.98, 0, 1318.5, 1244.51, 0, 1108.73, 1244.51, 0, 1479.98, 0, 1661.22, 1479.98, 1244.51,
        1108.73, 1318.5, 0,
      ],
    },
    fillArp: [493.88, 659.25, 739.99, 1479.98],
    finalLapTranspose: 1.05946,
  },
};

export function getThemeSongArrangement(theme: TrackThemeId): ThemeSongArrangement {
  return ARRANGEMENTS[theme];
}

/**
 * Resolve exact 16-bar A/B/Chorus note data for a theme, bar index (0..15), and 16th-step index (0..15).
 */
export function getMusicBarData(
  theme: TrackThemeId,
  barIndex: number,
  stepInBar: number,
): MusicBarSnapshot {
  const arr = ARRANGEMENTS[theme];
  const bar16 = ((barIndex % 16) + 16) % 16;
  const step16 = ((stepInBar % 16) + 16) % 16;
  const isChorus = bar16 >= 8;
  const sec = isChorus ? arr.sectionB : arr.sectionA;
  const subBar = bar16 % 4;
  const isTurnaroundBar = bar16 === 7 || bar16 === 15;
  const isTurnaroundBeat = isTurnaroundBar && step16 >= 12;

  const leadStepNote = isTurnaroundBeat ? arr.fillArp[step16 - 12] : sec.lead[step16];

  return {
    chord: sec.chords[subBar],
    bassRoot: sec.bassRoots[subBar],
    leadStepNote,
    isChorus,
    isTurnaroundBeat,
    finalLapTranspose: arr.finalLapTranspose,
  };
}
