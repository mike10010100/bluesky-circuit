import type { DiscoveredLobby, LobbyVisibility } from '@mike10010100/skymatch';
import { PROGRESS_CARS } from '../content/cars';
import { ALL_TRACKS, TRACK_CUPS } from '../content/tracks';
import type {
  ArcadeRuleset,
  CarClass,
  GameMode,
  GameSettings,
  GhostReplayData,
  GhostTargetKind,
  LapRecord,
  P2PRuleset,
  SaveProgressData,
  TrackDefinition,
  TrackSurfaceKind,
} from '../sim/types';
import type { RivalCrownAlert } from '../storage/atprotoLeaderboard';
import { loadLocalDriverProfile, type DriverProfile } from '../storage/racerProfile';
import { loadSaveData } from '../storage/saveData';
import { loadLocalBestRecords, loadSettings } from '../storage/settings';
import type { LeaderboardScope } from '../ui/menus';

type AppMode = 'menu' | 'race';

export interface AppRuntimeState {
  mode: AppMode;
  gameMode: GameMode;
  arcadeRuleset: ArcadeRuleset;
  paused: boolean;
  selectedCupId: string;
  trackSurfaceFilter: TrackSurfaceKind | 'ALL';
  selectedTrackId: string;
  selectedCarId: string;
  carClassFilter: CarClass | 'ALL';
  leaderboardScope: LeaderboardScope;
  leaderboardTrackFilter: string;
  splitCarIds: string[];
  splitAiCount: number;
  p2pAiCount: number;
  p2pLaps: number;
  p2pNoContact: boolean;
  p2pDamageEnabled: boolean;
  p2pRuleset: P2PRuleset;
  p2pVisibility: LobbyVisibility;
  p2pRegion: string;
  p2pPublicLobbies: DiscoveredLobby[];
  p2pScanning: boolean;
  p2pScanStatus: string | null;
  pendingRaceAtUri: string | null;
  ghostTarget: GhostTargetKind;
  importedGhost: GhostReplayData | null;
  latestGhostCode: string | null;
  statusBanner: string | null;
  lastPublishNotice: { text: string; kind: 'info' | 'ok' | 'err' } | null;
  settings: GameSettings;
  racerProfile: DriverProfile;
  saveData: SaveProgressData;
  bestRecords: Record<string, LapRecord>;
  rivalAlerts: RivalCrownAlert[];
  forgePlaytestTrack: TrackDefinition | null;
  vrSupported: boolean;
}

export function createInitialAppState(): AppRuntimeState {
  const settings = loadSettings();
  return {
    mode: 'menu',
    gameMode: 'quick-race',
    arcadeRuleset: 'standard',
    paused: false,
    selectedCupId: TRACK_CUPS[0].id,
    trackSurfaceFilter: 'ALL',
    selectedTrackId: ALL_TRACKS[0].id,
    selectedCarId: PROGRESS_CARS.find((c) => c.id === 'vectra-f94')?.id ?? PROGRESS_CARS[0].id,
    carClassFilter: 'ALL',
    leaderboardScope: 'global',
    leaderboardTrackFilter: ALL_TRACKS[0].id,
    splitCarIds: ['vectra-f94', 'corsa-stratos', 'banzai-rspec', 'rallye-delta'],
    splitAiCount: 10,
    p2pAiCount: 8,
    p2pLaps: 3,
    p2pNoContact: false,
    p2pDamageEnabled: settings.damageEnabled,
    p2pRuleset: 'standard',
    p2pVisibility: 'public',
    p2pRegion: 'global',
    p2pPublicLobbies: [],
    p2pScanning: false,
    p2pScanStatus: null,
    pendingRaceAtUri: null,
    ghostTarget: 'gold',
    importedGhost: null,
    latestGhostCode: null,
    statusBanner: null,
    lastPublishNotice: null,
    settings,
    racerProfile: loadLocalDriverProfile(),
    saveData: loadSaveData(ALL_TRACKS, PROGRESS_CARS),
    bestRecords: loadLocalBestRecords(),
    rivalAlerts: [],
    forgePlaytestTrack: null,
    vrSupported: false,
  };
}
