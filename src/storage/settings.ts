import { stripTrailingSlashes } from '../sim/codecUtils';
import { SIM_VERSION, type GameSettings, type LapRecord } from '../sim/types';

const SETTINGS_KEY = 'bsc_settings_v1';
const RECORDS_KEY = 'bsc_records_v1';
const REFEREE_DEFAULT_MIGRATED_KEY = 'bsc_referee_default_v1';
const LEGACY_WORKERS_DEV_REFEREE_URL =
  'https://bluesky-circuit-referee.saas-economics-simulator.workers.dev';

export const DEFAULT_REFEREE_URL = 'https://circuit-ref.mike10010100.com';

export const DEFAULT_SETTINGS: GameSettings = {
  cameraMode: 'chase-far',
  retroFilter: false, // Sharp flat-shaded polygons by default + toggleable retro CRT
  aspectPreset: 'auto',
  manualTransmission: false,
  difficulty: 'pro',
  raceCc: 200, // 100 | 150 | 200 | 300 race-wide speed class (every car competes equally!)
  damageEnabled: true, // Nose-biased arcade damage + glowing Pit Repair Strip (toggleable anytime; OFF in Time Attack)
  aiCount: 23, // 24-car full grid including player
  lapsOverride: 0,
  sfxVolume: 0.72,
  musicVolume: 0.45,
  muted: false,
  cameraShake: true,
  cornerCallouts: true,
  proximityRadar: true,
  speedUnit: 'kmh',
  playerTag: 'YOU',
  splitLayout: '2p-horizontal',
  vrHorizonLock: true,
  hapticsEnabled: true,
  hapticsIntensity: 0.9,
  triggerResistanceIntensity: 0.55,
  touchControls: 'auto',
  atprotoRelayUrl: 'https://relay1.us-east.bsky.network',
  refereeUrl: DEFAULT_REFEREE_URL,
  autoPublishLaps: true,
  instantClipBuffer: false,
};

export function loadSettings(): GameSettings {
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    if (!raw) return { ...DEFAULT_SETTINGS };
    const parsed = JSON.parse(raw) as Partial<GameSettings>;
    const merged: GameSettings = { ...DEFAULT_SETTINGS, ...parsed };
    // Auto-upgrade pre-deployment empty refereeUrl or the legacy *.workers.dev default to circuit-ref.mike10010100.com
    const normalizedRef = stripTrailingSlashes(merged.refereeUrl);
    if (
      normalizedRef === LEGACY_WORKERS_DEV_REFEREE_URL ||
      (normalizedRef === '' && !localStorage.getItem(REFEREE_DEFAULT_MIGRATED_KEY))
    ) {
      merged.refereeUrl = DEFAULT_REFEREE_URL;
      localStorage.setItem(REFEREE_DEFAULT_MIGRATED_KEY, '1');
      localStorage.setItem(SETTINGS_KEY, JSON.stringify(merged));
    }
    return merged;
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

export function saveSettings(settings: GameSettings): void {
  try {
    localStorage.setItem(REFEREE_DEFAULT_MIGRATED_KEY, '1');
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
  } catch {
    // Ignore private-mode storage errors
  }
}

export function loadLocalBestRecords(): Record<string, LapRecord> {
  try {
    const raw = localStorage.getItem(RECORDS_KEY);
    if (!raw) return {};
    return JSON.parse(raw) as Record<string, LapRecord>;
  } catch {
    return {};
  }
}

export function saveLocalLapRecord(
  trackId: string,
  carId: string,
  lapMs: number,
  sectorMs: number[],
): { isNewBest: boolean; record: LapRecord } {
  const all = loadLocalBestRecords();
  const prev = all[trackId];
  const record: LapRecord = {
    $type: 'com.mike10010100.blueskycircuit.lap',
    handle: 'LOCAL',
    trackId,
    carId,
    lapMs,
    sectorMs,
    simVersion: SIM_VERSION,
    createdAt: new Date().toISOString(),
  };

  if (!prev || lapMs < prev.lapMs) {
    all[trackId] = record;
    try {
      localStorage.setItem(RECORDS_KEY, JSON.stringify(all));
    } catch {
      // Ignore storage quota errors
    }
    return { isNewBest: true, record };
  }
  return { isNewBest: false, record: prev };
}
