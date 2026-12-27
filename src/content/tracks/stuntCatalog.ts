import type {
  TrackControlPoint,
  TrackDefinition,
  TrackStuntFeatures,
  TrackSurfaceKind,
  TrackSurfaceZone,
  TrackThemeId,
} from '../../sim/types';

interface StuntTrackSpec {
  id: string;
  name: string;
  theme: TrackThemeId;
  surface: TrackSurfaceKind;
  surfaceZones?: TrackSurfaceZone[];
  location: string;
  tagline: string;
  laps: number;
  defaultWidth: number;
  vergeWidth: number;
  wallOffset: number;
  parGoldSec: number;
  seed: number;
  controlPoints: TrackControlPoint[];
  stuntFeatures: TrackStuntFeatures;
}

/**
 * 6 completely unhinged HYPER STUNT CUP circuits kept cleanly separate from the 48 classic tracks:
 *   1. AQUA LOOPWAY       — Underwater glass aquarium tube + 360° vertical sky-loop + split harbor island
 *   2. BAYBRIDGE LAUNCH   — Twin timed hydraulic drawbridges + neon strobe tunnel + smashable glass + puddles
 *   3. DIABLO CHASM       — Twin boost-fed desert chasm leaps + canyon rock split rally cut + crosswinds
 *   4. VALKYRIE HALF-PIPE — 76° wall-ride bowls + 360° orbital hyper-loop + laser sweepers + sky gap
 *   5. GLACIER VAULT      — Crystal ice-cavern tunnel + shortcut kicker ramps + ice-ridge split + fjord chasm
 *   6. BLUE SKY XTREME    — Ultimate stunt finale combining drawbridge, split, crosswind, chasm, tunnel & 360° loop!
 *
 * Every layout keeps Start/Finish along heading -Z near (0,0,0), C2-smooth helical 360° loops with >= 8m
 * lateral separation between entry/exit lanes, and zero non-adjacent track overlaps.
 */
const STUNT_TRACK_SPECS: StuntTrackSpec[] = [
  // ==================== 1. AQUA LOOPWAY (Coastal · Underwater Glass Tube + 360° Sky-Loop) ====================
  {
    id: 'stunt-aqua-tube',
    name: 'AQUA LOOPWAY',
    theme: 'coastal',
    surface: 'asphalt',
    location: 'CORAL AQUADOME',
    tagline:
      'Transparent underwater glass tube blasting straight into a 360° sky-loop & split harbor island',
    laps: 3,
    defaultWidth: 22,
    vergeWidth: 4.0,
    wallOffset: 4.8,
    parGoldSec: 30.5,
    seed: 901,
    controlPoints: [
      { x: 0, y: 0, z: 130, width: 22, bank: 0 },
      { x: 0, y: -2, z: -40, width: 22, bank: 0 },
      // Underwater acrylic aquarium tube straight (-40 -> -260)
      { x: 0, y: -3.5, z: -230, width: 21, bank: 0 },
      // Climb out of ocean tube onto flat loop launch deck
      { x: 0, y: 2, z: -380, width: 20, bank: 0, loopRadius: 27 },
      // Helical 360° loop exits shifted +30m along +X (zero entry/exit overlap!)
      { x: 30, y: 2, z: -380, width: 20, bank: 0 },
      { x: 30, y: 4, z: -510, width: 21, bank: 0 },
      // High-banked turquoise ocean turnaround bowl
      { x: 165, y: 18, z: -610, width: 22, bank: -34 },
      { x: 345, y: 24, z: -535, width: 22, bank: -36 },
      { x: 405, y: 14, z: -340, width: 24, bank: -22 },
      // Wide 34m Split-Route Harbor Island straight!
      { x: 405, y: 8, z: -120, width: 34, bank: 0 },
      { x: 405, y: 8, z: 120, width: 34, bank: 0 },
      // Coastal shortcut jump & sweeping boardwalk return
      { x: 350, y: 16, z: 295, width: 23, bank: -28 },
      { x: 175, y: 10, z: 375, width: 22, bank: -28 },
      { x: 30, y: 2, z: 275, width: 22, bank: -12 },
    ],
    stuntFeatures: {
      tunnels: [{ startFrac: 0.04, endFrac: 0.135, style: 'underwater-glass', height: 11.5 }],
      boostPads: [
        {
          startFrac: 0.142,
          endFrac: 0.168,
          dCenter: 0,
          halfWidth: 6.5,
          boostSpeed: 17.5,
          duration: 1.8,
        },
        {
          startFrac: 0.615,
          endFrac: 0.642,
          dCenter: 9.5,
          halfWidth: 4.8,
          boostSpeed: 16.5,
          duration: 1.5,
        },
        {
          startFrac: 0.675,
          endFrac: 0.702,
          dCenter: 9.5,
          halfWidth: 4.8,
          boostSpeed: 16.5,
          duration: 1.5,
        },
        {
          startFrac: 0.875,
          endFrac: 0.902,
          dCenter: -4.0,
          halfWidth: 5.5,
          boostSpeed: 15.5,
          duration: 1.35,
        },
      ],
      splitDividers: [
        { startFrac: 0.595, endFrac: 0.725, dCenter: 0, halfWidth: 3.4, style: 'concrete' },
      ],
      smashGates: [
        { sFrac: 0.608, dCenter: 9.5, halfWidth: 5.2, style: 'foam-chevron', boostBonus: 0.65 },
        { sFrac: 0.775, dCenter: -5.5, halfWidth: 4.5, style: 'foam-chevron', boostBonus: 0.55 },
      ],
      ramps: [
        {
          startFrac: 0.742,
          endFrac: 0.768,
          dCenter: 5.0,
          halfWidth: 5.0,
          height: 3.0,
          launchVy: 13.5,
          isShortcut: true,
        },
        {
          startFrac: 0.91,
          endFrac: 0.935,
          dCenter: 0,
          halfWidth: 8.0,
          height: 2.6,
          launchVy: 12.0,
        },
      ],
    },
  },

  // ==================== 2. BAYBRIDGE LAUNCH (Neo-Tokyo · Twin Drawbridges + Neon Tunnel + Smash Glass) ====================
  {
    id: 'stunt-drawbridge-rush',
    name: 'BAYBRIDGE LAUNCH',
    theme: 'neotokyo',
    surface: 'asphalt',
    location: 'CYBER HARBOR',
    tagline:
      'Two timed hydraulic drawbridges, pulsing neon tunnel, hydroplane puddles & smashable glass lanes',
    laps: 3,
    defaultWidth: 23,
    vergeWidth: 2.6,
    wallOffset: 4.2,
    parGoldSec: 27.5,
    seed: 902,
    controlPoints: [
      { x: 0, y: 4, z: 140, width: 23, bank: 0 },
      { x: 0, y: 6, z: -60, width: 24, bank: 0 },
      // Drawbridge #1 straight span (-60 -> -340)
      { x: 0, y: 8, z: -310, width: 24, bank: 0 },
      // Sweeping midnight harbor expressway curve into neon tunnel
      { x: 115, y: 14, z: -475, width: 22, bank: -26 },
      { x: 305, y: 18, z: -460, width: 22, bank: -28 },
      // Neon Cyber Strobe Tunnel straight!
      { x: 430, y: 12, z: -310, width: 22, bank: -14 },
      { x: 455, y: 8, z: -100, width: 24, bank: 0 },
      // Wide Neon Split Island with smashable glass shortcut lane
      { x: 455, y: 8, z: 110, width: 34, bank: 0 },
      { x: 425, y: 10, z: 315, width: 32, bank: -18 },
      // Drawbridge #2 + laser sweeper return!
      { x: 240, y: 10, z: 400, width: 24, bank: -14 },
      { x: 70, y: 6, z: 340, width: 24, bank: -16 },
    ],
    stuntFeatures: {
      drawbridges: [
        {
          startFrac: 0.085,
          endFrac: 0.125,
          cycleSec: 11.5,
          phaseSec: 1.5,
          maxAngleDeg: 28,
          bypassSide: 'right',
          bypassWidth: 6.2,
        },
        {
          startFrac: 0.785,
          endFrac: 0.825,
          cycleSec: 13.0,
          phaseSec: 5.5,
          maxAngleDeg: 30,
          bypassSide: 'left',
          bypassWidth: 6.2,
        },
      ],
      boostPads: [
        {
          startFrac: 0.055,
          endFrac: 0.082,
          dCenter: -2.0,
          halfWidth: 6.0,
          boostSpeed: 16.5,
          duration: 1.5,
        },
        {
          startFrac: 0.42,
          endFrac: 0.45,
          dCenter: 0,
          halfWidth: 6.5,
          boostSpeed: 16.5,
          duration: 1.4,
        },
        {
          startFrac: 0.62,
          endFrac: 0.652,
          dCenter: -9.5,
          halfWidth: 4.8,
          boostSpeed: 17.5,
          duration: 1.6,
        },
        {
          startFrac: 0.752,
          endFrac: 0.78,
          dCenter: 2.0,
          halfWidth: 6.0,
          boostSpeed: 16.5,
          duration: 1.5,
        },
      ],
      tunnels: [{ startFrac: 0.365, endFrac: 0.485, style: 'neon-cyber', height: 11.0 }],
      splitDividers: [
        { startFrac: 0.6, endFrac: 0.705, dCenter: 0, halfWidth: 3.4, style: 'neon-island' },
      ],
      smashGates: [
        { sFrac: 0.612, dCenter: -9.5, halfWidth: 5.2, style: 'neon-glass', boostBonus: 0.7 },
        { sFrac: 0.682, dCenter: -9.5, halfWidth: 5.2, style: 'neon-glass', boostBonus: 0.5 },
      ],
      hazards: [
        { kind: 'puddle', startFrac: 0.235, endFrac: 0.275, dCenter: -4.5, halfWidth: 4.8 },
        { kind: 'puddle', startFrac: 0.72, endFrac: 0.748, dCenter: 4.2, halfWidth: 4.8 },
        {
          kind: 'sweeper',
          sFrac: 0.905,
          sweepHalfSpan: 6.5,
          barHalfWidth: 2.2,
          cycleSec: 4.6,
          phaseSec: 0.4,
          style: 'laser',
        },
      ],
    },
  },

  // ==================== 3. DIABLO CHASM (Outback · Twin Chasm Jumps + Rally Split Cut + Crosswinds) ====================
  {
    id: 'stunt-canyon-chasm',
    name: 'DIABLO CHASM',
    theme: 'outback',
    surface: 'mixed',
    surfaceZones: [
      { startFrac: 0.42, endFrac: 0.63, surface: 'gravel' },
      { startFrac: 0.8, endFrac: 0.92, surface: 'gravel' },
    ],
    location: 'RED GORGE MESA',
    tagline:
      'Twin boost-fed desert chasm leaps, smashable Rally crate cut & roaring mesa crosswind bridge',
    laps: 3,
    defaultWidth: 23,
    vergeWidth: 4.6,
    wallOffset: 5.2,
    parGoldSec: 29.0,
    seed: 903,
    controlPoints: [
      { x: 0, y: 12, z: 145, width: 23, bank: 0 },
      { x: 0, y: 16, z: -70, width: 23, bank: 0 },
      // Chasm Leap #1 straight mesa launch
      { x: 0, y: 20, z: -330, width: 23, bank: 0 },
      // Big 32° red-rock banked canyon sweeper
      { x: 140, y: 26, z: -480, width: 23, bank: -30 },
      { x: 350, y: 34, z: -440, width: 23, bank: -32 },
      // Wide 34m Canyon-Rock Split Island (Gravel Rally Cut!)
      { x: 465, y: 24, z: -240, width: 34, bank: 0 },
      { x: 470, y: 18, z: 20, width: 34, bank: 0 },
      // High Wind-Gorge Bridge with Crosswinds
      { x: 410, y: 32, z: 240, width: 22, bank: -18 },
      { x: 245, y: 34, z: 385, width: 23, bank: -14 },
      // Chasm Leap #2 plunging toward the desert finish straight!
      { x: 75, y: 22, z: 330, width: 23, bank: -22 },
    ],
    stuntFeatures: {
      boostPads: [
        {
          startFrac: 0.055,
          endFrac: 0.085,
          dCenter: 0,
          halfWidth: 8.5,
          boostSpeed: 18.0,
          duration: 1.7,
        },
        {
          startFrac: 0.495,
          endFrac: 0.53,
          dCenter: 9.5,
          halfWidth: 4.8,
          boostSpeed: 17.0,
          duration: 1.6,
        },
        {
          startFrac: 0.765,
          endFrac: 0.795,
          dCenter: 0,
          halfWidth: 8.5,
          boostSpeed: 18.0,
          duration: 1.7,
        },
      ],
      ramps: [
        {
          startFrac: 0.086,
          endFrac: 0.116,
          dCenter: 0,
          halfWidth: 10.5,
          height: 3.4,
          launchVy: 15.2,
        },
        {
          startFrac: 0.58,
          endFrac: 0.608,
          dCenter: 9.5,
          halfWidth: 4.8,
          height: 2.8,
          launchVy: 12.8,
          isShortcut: true,
        },
        {
          startFrac: 0.796,
          endFrac: 0.824,
          dCenter: 0,
          halfWidth: 10.5,
          height: 3.5,
          launchVy: 15.5,
        },
      ],
      gaps: [
        { startFrac: 0.118, endFrac: 0.145, bypassSide: 'left', bypassWidth: 5.4, dropDepth: 2.8 },
        { startFrac: 0.826, endFrac: 0.854, bypassSide: 'right', bypassWidth: 5.4, dropDepth: 2.8 },
      ],
      splitDividers: [
        { startFrac: 0.47, endFrac: 0.635, dCenter: 0, halfWidth: 3.6, style: 'canyon-rock' },
      ],
      smashGates: [
        { sFrac: 0.484, dCenter: 9.5, halfWidth: 5.2, style: 'rally-crates', boostBonus: 0.6 },
        { sFrac: 0.305, dCenter: -4.0, halfWidth: 4.5, style: 'rally-crates', boostBonus: 0.45 },
      ],
      hazards: [
        {
          kind: 'crosswind',
          startFrac: 0.655,
          endFrac: 0.755,
          strength: 10.5,
          cycleSec: 5.2,
          phaseSec: 0.6,
        },
      ],
    },
  },

  // ==================== 4. VALKYRIE HALF-PIPE (Fantasy · 76° Wall-Rides + 360° Orbital Loop + Lasers) ====================
  {
    id: 'stunt-zero-g-corkscrew',
    name: 'VALKYRIE HALF-PIPE',
    theme: 'fantasy',
    surface: 'asphalt',
    location: 'ORBITAL ARENA',
    tagline:
      'Pure F-Zero madness — 76° wall-ride half-pipes, 360° hyper-loop, sky chasm & laser gates!',
    laps: 3,
    defaultWidth: 23,
    vergeWidth: 3.0,
    wallOffset: 4.2,
    parGoldSec: 25.2,
    seed: 904,
    controlPoints: [
      { x: 0, y: 14, z: 145, width: 23, bank: 0 },
      { x: 0, y: 14, z: -110, width: 23, bank: 0 },
      // 76° WALL-RIDE HALF-PIPE BOWL #1 (extreme right-wall gravity ride!)
      { x: 115, y: 22, z: -315, width: 24, bank: -58 },
      { x: 295, y: 30, z: -345, width: 24, bank: -76 },
      { x: 430, y: 20, z: -210, width: 23, bank: -46 },
      // Straight entry into Colossal 360° Orbital Hyper-Loop (heading +Z)
      { x: 455, y: 16, z: -30, width: 21, bank: 0, loopRadius: 29 },
      // Loop exits shifted -32m along -X (right of +Z heading is -X!)
      { x: 423, y: 16, z: -30, width: 21, bank: 0 },
      { x: 423, y: 16, z: 145, width: 22, bank: 0 },
      // Opposite 72° WALL-RIDE HALF-PIPE BOWL #2!
      { x: 345, y: 28, z: 335, width: 24, bank: -62 },
      { x: 170, y: 30, z: 405, width: 24, bank: -72 },
      { x: 25, y: 16, z: 305, width: 23, bank: -28 },
    ],
    stuntFeatures: {
      boostPads: [
        {
          startFrac: 0.04,
          endFrac: 0.072,
          dCenter: 0,
          halfWidth: 7.0,
          boostSpeed: 18.0,
          duration: 1.65,
        },
        {
          startFrac: 0.165,
          endFrac: 0.195,
          dCenter: 4.5,
          halfWidth: 5.5,
          boostSpeed: 18.0,
          duration: 1.6,
        },
        {
          startFrac: 0.365,
          endFrac: 0.398,
          dCenter: 0,
          halfWidth: 7.0,
          boostSpeed: 18.5,
          duration: 1.9,
        },
        {
          startFrac: 0.72,
          endFrac: 0.75,
          dCenter: -4.0,
          halfWidth: 5.5,
          boostSpeed: 18.0,
          duration: 1.65,
        },
        {
          startFrac: 0.865,
          endFrac: 0.892,
          dCenter: 0,
          halfWidth: 8.5,
          boostSpeed: 18.0,
          duration: 1.7,
        },
      ],
      tunnels: [{ startFrac: 0.56, endFrac: 0.655, style: 'neon-cyber', height: 12.0 }],
      ramps: [
        {
          startFrac: 0.893,
          endFrac: 0.92,
          dCenter: 0,
          halfWidth: 10.5,
          height: 3.4,
          launchVy: 15.2,
        },
      ],
      gaps: [
        { startFrac: 0.922, endFrac: 0.95, bypassSide: 'right', bypassWidth: 5.2, dropDepth: 2.8 },
      ],
      hazards: [
        {
          kind: 'sweeper',
          sFrac: 0.68,
          sweepHalfSpan: 7.0,
          barHalfWidth: 2.2,
          cycleSec: 4.4,
          phaseSec: 0.0,
          style: 'laser',
        },
        {
          kind: 'sweeper',
          sFrac: 0.835,
          sweepHalfSpan: 6.5,
          barHalfWidth: 2.2,
          cycleSec: 4.8,
          phaseSec: 2.1,
          style: 'drone',
        },
      ],
    },
  },

  // ==================== 5. GLACIER VAULT (Frost · Crystal Ice Cavern + Shortcut Kickers + Ice Split + Fjord Chasm) ====================
  {
    id: 'stunt-glacier-vault',
    name: 'GLACIER VAULT',
    theme: 'frost',
    surface: 'mixed',
    surfaceZones: [
      { startFrac: 0.1, endFrac: 0.38, surface: 'ice' },
      { startFrac: 0.52, endFrac: 0.78, surface: 'ice' },
    ],
    location: 'AURORA CAVERN',
    tagline:
      'Iridescent ice-cavern tunnel, shortcut vault ramps, split ice-ridge island & frozen fjord leap',
    laps: 3,
    defaultWidth: 23,
    vergeWidth: 4.2,
    wallOffset: 4.8,
    parGoldSec: 26.5,
    seed: 905,
    controlPoints: [
      { x: 0, y: 6, z: 145, width: 23, bank: 0 },
      { x: 0, y: 8, z: -115, width: 22, bank: 0 },
      // Crystal Ice-Cavern Tunnel through glacier mountain
      { x: 85, y: 20, z: -310, width: 22, bank: -22 },
      { x: 265, y: 30, z: -390, width: 22, bank: -28 },
      // Glacier ridge shortcut kicker & descent
      { x: 445, y: 22, z: -275, width: 23, bank: -26 },
      // Wide 34m Ice-Ridge Split Route!
      { x: 475, y: 12, z: -60, width: 34, bank: 0 },
      { x: 455, y: 12, z: 165, width: 34, bank: 0 },
      // Polar Crosswind Suspension Bridge -> Fjord Chasm Jump!
      { x: 345, y: 24, z: 340, width: 23, bank: -24 },
      { x: 160, y: 26, z: 395, width: 23, bank: -18 },
      { x: 25, y: 10, z: 295, width: 23, bank: -14 },
    ],
    stuntFeatures: {
      tunnels: [{ startFrac: 0.115, endFrac: 0.245, style: 'crystal-cavern', height: 12.0 }],
      boostPads: [
        {
          startFrac: 0.255,
          endFrac: 0.285,
          dCenter: -4.5,
          halfWidth: 5.5,
          boostSpeed: 16.5,
          duration: 1.5,
        },
        {
          startFrac: 0.545,
          endFrac: 0.58,
          dCenter: -9.5,
          halfWidth: 4.8,
          boostSpeed: 17.5,
          duration: 1.65,
        },
        {
          startFrac: 0.775,
          endFrac: 0.805,
          dCenter: 0,
          halfWidth: 8.5,
          boostSpeed: 18.0,
          duration: 1.7,
        },
      ],
      ramps: [
        {
          startFrac: 0.34,
          endFrac: 0.37,
          dCenter: -5.5,
          halfWidth: 5.0,
          height: 3.1,
          launchVy: 13.8,
          isShortcut: true,
        },
        {
          startFrac: 0.806,
          endFrac: 0.834,
          dCenter: 0,
          halfWidth: 10.5,
          height: 3.4,
          launchVy: 15.2,
        },
      ],
      gaps: [
        { startFrac: 0.836, endFrac: 0.864, bypassSide: 'left', bypassWidth: 5.4, dropDepth: 2.8 },
      ],
      splitDividers: [
        { startFrac: 0.505, endFrac: 0.655, dCenter: 0, halfWidth: 3.5, style: 'ice-ridge' },
      ],
      smashGates: [
        { sFrac: 0.525, dCenter: -9.5, halfWidth: 5.2, style: 'neon-glass', boostBonus: 0.65 },
      ],
      hazards: [
        { kind: 'puddle', startFrac: 0.42, endFrac: 0.455, dCenter: 3.5, halfWidth: 5.0 },
        {
          kind: 'crosswind',
          startFrac: 0.69,
          endFrac: 0.77,
          strength: 9.5,
          cycleSec: 5.0,
          phaseSec: 1.2,
        },
      ],
    },
  },

  // ==================== 6. BLUE SKY XTREME (Americana · EVERY STUNT TOY IN ONE ULTIMATE FINALE!) ====================
  {
    id: 'stunt-mega-gauntlet',
    name: 'BLUE SKY XTREME',
    theme: 'americana',
    surface: 'mixed',
    surfaceZones: [{ startFrac: 0.33, endFrac: 0.48, surface: 'gravel' }],
    location: 'GRAND CANYON STUNT PARK',
    tagline:
      'The ultimate stunt finale — drawbridge, split rally cut, chasm leap, rock tunnel, 68° bowl & 360° loop!',
    laps: 3,
    defaultWidth: 23,
    vergeWidth: 4.4,
    wallOffset: 5.0,
    parGoldSec: 34.5,
    seed: 906,
    controlPoints: [
      { x: 0, y: 8, z: 165, width: 23, bank: 0 },
      { x: 0, y: 10, z: -50, width: 24, bank: 0 },
      // Opening Timed Drawbridge launch straight!
      { x: 0, y: 12, z: -310, width: 24, bank: 0 },
      // Wide Canyon Curve -> 34m Split Rally Cut Island
      { x: 145, y: 22, z: -480, width: 23, bank: -30 },
      { x: 355, y: 26, z: -460, width: 24, bank: -30 },
      { x: 485, y: 18, z: -280, width: 34, bank: 0 },
      { x: 500, y: 16, z: -40, width: 34, bank: 0 },
      // High Canyon Crosswind Viaduct + Boost Chasm Leap!
      { x: 465, y: 28, z: 220, width: 23, bank: -14 },
      // Rock-Bore Tunnel + 68° Banked Canyon Stadium Bowl!
      { x: 365, y: 24, z: 455, width: 24, bank: -52 },
      { x: 145, y: 20, z: 545, width: 24, bank: -68 },
      // Clean straight lead-in along -Z into Colossal Final 360° Vertical Loop roaring onto Start/Finish!
      { x: -32, y: 8, z: 470, width: 21, bank: 0 },
      { x: -32, y: 8, z: 335, width: 21, bank: 0, loopRadius: 28 },
      // Loop exits shifted +32m along +X (right of -Z heading!) straight onto x=0 start straight!
      { x: 0, y: 8, z: 335, width: 21, bank: 0 },
    ],
    stuntFeatures: {
      drawbridges: [
        {
          startFrac: 0.062,
          endFrac: 0.098,
          cycleSec: 12.0,
          phaseSec: 2.0,
          maxAngleDeg: 30,
          bypassSide: 'right',
          bypassWidth: 6.0,
        },
      ],
      boostPads: [
        {
          startFrac: 0.036,
          endFrac: 0.06,
          dCenter: -2.0,
          halfWidth: 6.2,
          boostSpeed: 17.0,
          duration: 1.55,
        },
        {
          startFrac: 0.375,
          endFrac: 0.405,
          dCenter: 9.5,
          halfWidth: 4.8,
          boostSpeed: 17.5,
          duration: 1.6,
        },
        {
          startFrac: 0.5,
          endFrac: 0.526,
          dCenter: 0,
          halfWidth: 8.5,
          boostSpeed: 18.0,
          duration: 1.75,
        },
        {
          startFrac: 0.805,
          endFrac: 0.832,
          dCenter: 0,
          halfWidth: 7.0,
          boostSpeed: 18.5,
          duration: 1.95,
        },
      ],
      splitDividers: [
        { startFrac: 0.355, endFrac: 0.475, dCenter: 0, halfWidth: 3.6, style: 'canyon-rock' },
      ],
      smashGates: [
        { sFrac: 0.368, dCenter: 9.5, halfWidth: 5.2, style: 'rally-crates', boostBonus: 0.65 },
        { sFrac: 0.452, dCenter: 9.5, halfWidth: 5.2, style: 'foam-chevron', boostBonus: 0.55 },
      ],
      ramps: [
        {
          startFrac: 0.527,
          endFrac: 0.552,
          dCenter: 0,
          halfWidth: 10.5,
          height: 3.5,
          launchVy: 15.2,
        },
      ],
      gaps: [
        { startFrac: 0.554, endFrac: 0.578, bypassSide: 'left', bypassWidth: 5.4, dropDepth: 2.8 },
      ],
      tunnels: [{ startFrac: 0.61, endFrac: 0.69, style: 'alpine-bore', height: 12.0 }],
      hazards: [
        {
          kind: 'crosswind',
          startFrac: 0.48,
          endFrac: 0.515,
          strength: 10.0,
          cycleSec: 4.8,
          phaseSec: 0.3,
        },
        {
          kind: 'sweeper',
          sFrac: 0.22,
          sweepHalfSpan: 6.5,
          barHalfWidth: 2.2,
          cycleSec: 4.6,
          phaseSec: 0.9,
          style: 'crane',
        },
      ],
    },
  },
];

export const STUNT_TRACKS: TrackDefinition[] = STUNT_TRACK_SPECS.map((spec) => {
  const goldMs = Math.round(spec.parGoldSec * 1000);
  const track: TrackDefinition = {
    id: spec.id,
    name: spec.name,
    cupId: 'stunt-cup',
    cup: 'HYPER STUNT CUP',
    location: spec.location,
    tagline: spec.tagline,
    theme: spec.theme,
    surface: spec.surface,
    isStunt: true,
    stuntFeatures: spec.stuntFeatures,
    laps: spec.laps,
    defaultWidth: spec.defaultWidth,
    vergeWidth: spec.vergeWidth,
    wallOffset: spec.wallOffset,
    parTimesMs: {
      gold: goldMs,
      silver: Math.round(goldMs * 1.1),
      bronze: Math.round(goldMs * 1.24),
    },
    seed: spec.seed,
    controlPoints: spec.controlPoints,
  };
  if (spec.surfaceZones) track.surfaceZones = spec.surfaceZones;
  return track;
});
