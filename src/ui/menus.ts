import type { DiscoveredLobby, LobbyVisibility } from '@mike10010100/skymatch';
import type { DualSenseStatus } from '../input/dualsenseTriggers';
import type { P2PSessionSnapshot } from '../net/p2pSession';
import { getTrackPreviewStats, renderTrackThumbnail } from '../render/trackThumbnails';
import { sanitizeBskyAvatarUrl } from '../sim/codecUtils';
import {
  applyRaceCcToSpec,
  CANONICAL_TIME_ATTACK_CC,
  CLASS_TIER_META,
  computeOffroadAffinity,
  RACE_CC_LIST,
  RACE_CC_META,
  sanitizeRaceCc,
  SURFACE_META,
} from '../sim/surface';
import type {
  ArcadeRuleset,
  CameraMode,
  CarClass,
  CarSpec,
  Difficulty,
  GameMode,
  GameSettings,
  GhostReplayData,
  GhostTargetKind,
  LapRecord,
  P2PRuleset,
  RaceCc,
  SaveProgressData,
  SplitScreenLayout,
  TrackCupDefinition,
  TrackDefinition,
} from '../sim/types';
import type { AtprotoSessionInfo } from '../storage/atprotoAuth';
import type { RivalCrownAlert } from '../storage/atprotoLeaderboard';
import type { DailyChallengeInfo } from '../storage/drandDaily';
import {
  escapeAttr,
  escapeHtml,
  formatLapTime,
  getDualSenseTransportShort,
  offroadRating,
  renderGroupedCarOptions,
  safeSurfaceSlug,
  sanitizeDataImageUrl,
} from './format';

export type LeaderboardScope = 'global' | 'following' | 'daily' | 'local';

export interface MenuState {
  activeMode: GameMode;
  arcadeRuleset: ArcadeRuleset;
  cups: TrackCupDefinition[];
  selectedCupId: string;
  tracks: TrackDefinition[];
  allCars: CarSpec[];
  progressCars: CarSpec[];
  carClassFilter: CarClass | 'ALL';
  selectedTrackId: string;
  selectedCarId: string;
  splitCarIds: string[];
  splitAiCount: number;
  ghostTarget: GhostTargetKind;
  importedGhost: GhostReplayData | null;
  settings: GameSettings;
  saveData: SaveProgressData;
  bestRecords: Record<string, LapRecord>;
  vrSupported: boolean;
  dualsenseStatus?: DualSenseStatus;
  atprotoSession: AtprotoSessionInfo | null;
  jetstreamConnected: boolean;
  p2pSnapshot: P2PSessionSnapshot;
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
  dailyChallenge: DailyChallengeInfo | null;
  rivalAlerts?: RivalCrownAlert[];
  statusBanner: string | null;
}

export interface MenuCallbacks {
  onSelectMode: (mode: GameMode) => void;
  onSelectArcadeRuleset: (ruleset: ArcadeRuleset) => void;
  onStartDailyChallenge: () => void;
  onReclaimRivalCrown?: (record: LapRecord) => void;
  onOpenTrackPicker: () => void;
  onOpenCarPicker: () => void;
  onSelectSplitCar: (slot: number, carId: string) => void;
  onChangeSplitAi: (count: number) => void;
  onSelectGhostTarget: (target: GhostTargetKind) => void;
  onChangeP2PAi: (count: number) => void;
  onChangeP2PLaps: (laps: number) => void;
  onChangeP2PNoContact: (noContact: boolean) => void;
  onChangeP2PDamage: (damageEnabled: boolean) => void;
  onChangeP2PRuleset: (ruleset: P2PRuleset) => void;
  onChangeP2PVisibility: (visibility: LobbyVisibility) => void;
  onChangeP2PRegion: (region: string) => void;
  onQuickPlayP2P: () => void;
  onScanP2PLobbies: () => void;
  onJoinPublicLobby: (uri: string) => void;
  onHostP2PAtproto: () => void;
  onHostP2PManual: () => void;
  onJoinP2PInput: (raw: string) => Promise<{ ok: boolean; message: string }>;
  onOpenP2PDialog: () => void;
  onStartRace: () => void;
  onOpenSettings: () => void;
  onOpenControls: () => void;
  onOpenTrackForge?: () => void;
  onOpenGhostDialog: () => void;
  onOpenAuthDialog: () => void;
  onEnterVR: () => void;
  onConnectDualSense?: () => void;
  onUpdateSettings: (patch: Partial<GameSettings>) => void;
}

function renderSurfaceSynergy(track: TrackDefinition, car: CarSpec): string {
  const aff = computeOffroadAffinity(car.offroadGrip);
  if (track.surface === 'asphalt') {
    if (car.downforce >= 0.9) {
      return '<div class="synergy-tip synergy-good">✓ HIGH-DOWNFORCE BUILD EXCELS ON ASPHALT</div>';
    }
    return '';
  }
  const surfName = SURFACE_META[track.surface].shortLabel;
  if (aff >= 0.72) {
    return `<div class="synergy-tip synergy-good">✓ OFFROAD / RALLY CHASSIS EXCELS ON ${surfName}</div>`;
  }
  if (aff <= 0.25) {
    return `<div class="synergy-tip synergy-warn">⚠ LOW ${surfName} GRIP — TRY RALLYE DELTA 4X OR NOMAD RAID 4X4</div>`;
  }
  return `<div class="synergy-tip synergy-mid">• BALANCED BUILD FOR ${surfName} SURFACE</div>`;
}

function renderRaceCcSelect(selectedCc: RaceCc): string {
  const safe = sanitizeRaceCc(selectedCc);
  const options = RACE_CC_LIST.map((cc) => {
    const m = RACE_CC_META[cc];
    return `<option value="${cc}" ${cc === safe ? 'selected' : ''}>${m.label}</option>`;
  }).join('');
  return `
    <label for="menu-race-cc">
      <span>RACE CLASS</span>
      <select id="menu-race-cc" name="raceCc" data-race-cc>${options}</select>
    </label>
  `;
}

function renderDifficultySelect(difficulty: Difficulty): string {
  return `
    <label for="menu-difficulty">
      <span>DIFFICULTY</span>
      <select id="menu-difficulty" name="difficulty" data-diff>
        <option value="novice" ${difficulty === 'novice' ? 'selected' : ''}>NOVICE</option>
        <option value="pro" ${difficulty === 'pro' ? 'selected' : ''}>PRO</option>
        <option value="ace" ${difficulty === 'ace' ? 'selected' : ''}>ACE</option>
      </select>
    </label>
  `;
}

function renderDamageSelect(damageEnabled: boolean): string {
  return `
    <label for="menu-damage">
      <span>DAMAGE</span>
      <select id="menu-damage" name="damageEnabled" data-damage>
        <option value="on" ${damageEnabled ? 'selected' : ''}>PIT REPAIR</option>
        <option value="off" ${!damageEnabled ? 'selected' : ''}>OFF</option>
      </select>
    </label>
  `;
}

function renderQuickRaceConfig(settings: GameSettings, ruleset: ArcadeRuleset): string {
  return `
    <div class="quick-config">
      ${renderRaceCcSelect(settings.raceCc)}
      ${renderDifficultySelect(settings.difficulty)}
      <label for="menu-grid-size">
        <span>GRID SIZE</span>
        <select id="menu-grid-size" name="gridSize" data-grid>
          <option value="0" ${settings.aiCount === 0 ? 'selected' : ''}>SOLO (1)</option>
          <option value="11" ${settings.aiCount === 11 ? 'selected' : ''}>12 CARS</option>
          <option value="23" ${settings.aiCount === 23 ? 'selected' : ''}>24 CARS</option>
          <option value="29" ${settings.aiCount === 29 ? 'selected' : ''}>30 CARS</option>
        </select>
      </label>
      <label for="menu-arcade-ruleset" style="grid-column:span 2">
        <span>RULESET</span>
        <select id="menu-arcade-ruleset" name="arcadeRuleset" data-arcade-ruleset>
          <option value="standard" ${ruleset === 'standard' ? 'selected' : ''}>STANDARD RACE</option>
          <option value="elimination" ${ruleset === 'elimination' ? 'selected' : ''}>ELIMINATION KO (20S)</option>
          <option value="checkpoint-rush" ${ruleset === 'checkpoint-rush' ? 'selected' : ''}>CHECKPOINT RUSH</option>
          <option value="combo-attack" ${ruleset === 'combo-attack' ? 'selected' : ''}>STUNT COMBO ATTACK</option>
        </select>
      </label>
      ${renderDamageSelect(settings.damageEnabled)}
    </div>
  `;
}

function renderChampionshipConfig(
  activeCup: TrackCupDefinition,
  cupTracksCount: number,
  tracksCount: number,
  progressCarsCount: number,
  unlockedTracksCount: number,
  unlockedCarsCount: number,
  cupResult: SaveProgressData['cupResults'][string] | undefined,
  settings: GameSettings,
): string {
  const statusPill = cupResult
    ? `<span class="medal-badge medal-${cupResult.medal}">${cupResult.medal.toUpperCase()} · ${cupResult.bestPoints} PTS</span>`
    : `<span class="pill">${unlockedTracksCount}/${tracksCount} TRK · ${unlockedCarsCount}/${progressCarsCount} CARS</span>`;
  return `
    <div class="mode-compact-block">
      <div class="mode-info-top">
        <strong>${escapeHtml(activeCup.name)} · ${cupTracksCount} ROUNDS</strong>
        ${statusPill}
      </div>
      <div class="quick-config">
        ${renderRaceCcSelect(settings.raceCc)}
        ${renderDifficultySelect(settings.difficulty)}
        ${renderDamageSelect(settings.damageEnabled)}
      </div>
    </div>
  `;
}

function renderTimeAttackConfig(
  activeTrack: TrackDefinition,
  ghostTarget: GhostTargetKind,
  importedGhost: GhostReplayData | null,
  atprotoSession: AtprotoSessionInfo | null,
  settings: GameSettings,
): string {
  const hasTrackGhost = Boolean(importedGhost && importedGhost.trackId === activeTrack.id);
  const customLabel =
    hasTrackGhost && importedGhost
      ? `IMPORTED: ${importedGhost.handle} (${formatLapTime(importedGhost.lapMs)})`
      : 'IMPORTED GHOST (NONE)';
  return `
    <div class="mode-compact-block">
      <div class="mode-info-top">
        <strong>TIME ATTACK · HOT LAP</strong>
        <span class="pill">200CC STANDARD · GLOBAL PARITY</span>
      </div>
      <div class="quick-config two-col">
        <label for="menu-ghost-target">
          <span>RIVAL GHOST</span>
          <select id="menu-ghost-target" name="ghostTarget" data-ghost-target>
            <option value="rival-pack" ${ghostTarget === 'rival-pack' ? 'selected' : ''}>RIVAL PACK (UP TO 4)</option>
            <option value="gold" ${ghostTarget === 'gold' ? 'selected' : ''}>GOLD PAR (${formatLapTime(activeTrack.parTimesMs.gold)})</option>
            <option value="silver" ${ghostTarget === 'silver' ? 'selected' : ''}>SILVER PAR (${formatLapTime(activeTrack.parTimesMs.silver)})</option>
            <option value="bronze" ${ghostTarget === 'bronze' ? 'selected' : ''}>BRONZE PAR (${formatLapTime(activeTrack.parTimesMs.bronze)})</option>
            <option value="pb" ${ghostTarget === 'pb' ? 'selected' : ''}>PERSONAL BEST</option>
            <option value="custom" ${ghostTarget === 'custom' ? 'selected' : ''} ${!hasTrackGhost ? 'disabled' : ''}>${escapeHtml(customLabel)}</option>
            <option value="none" ${ghostTarget === 'none' ? 'selected' : ''}>SOLO (NO GHOST)</option>
          </select>
        </label>
        <label for="menu-player-tag">
          <span>RACER TAG</span>
          <input id="menu-player-tag" name="playerTag" type="text" maxlength="18" value="${escapeAttr(atprotoSession ? `@${atprotoSession.handle}` : settings.playerTag)}" data-player-tag placeholder="YOU" ${atprotoSession ? 'readonly' : ''} />
        </label>
      </div>
    </div>
  `;
}

function renderSplitScreenConfig(settings: GameSettings, splitAiCount: number): string {
  return `
    <div class="mode-compact-block">
      <div class="quick-config two-col">
        ${renderRaceCcSelect(settings.raceCc)}
        <label for="menu-split-layout">
          <span>SPLIT LAYOUT</span>
          <select id="menu-split-layout" name="splitLayout" data-split-layout>
            <option value="2p-horizontal" ${settings.splitLayout === '2p-horizontal' ? 'selected' : ''}>2P TOP / BOTTOM</option>
            <option value="2p-vertical" ${settings.splitLayout === '2p-vertical' ? 'selected' : ''}>2P LEFT / RIGHT</option>
            <option value="4p-quad" ${settings.splitLayout === '4p-quad' ? 'selected' : ''}>4P QUAD SPLIT</option>
          </select>
        </label>
        <label for="menu-split-ai">
          <span>AI PACK</span>
          <select id="menu-split-ai" name="splitAi" data-split-ai>
            <option value="0" ${splitAiCount === 0 ? 'selected' : ''}>HUMANS ONLY</option>
            <option value="10" ${splitAiCount === 10 ? 'selected' : ''}>+10 AI CARS</option>
            <option value="20" ${splitAiCount === 20 ? 'selected' : ''}>+20 AI CARS</option>
          </select>
        </label>
        ${renderDamageSelect(settings.damageEnabled)}
      </div>
      <div class="split-controls-hint">
        P1: <kbd>WASD</kbd>+Space · P2: <kbd>Arrows</kbd>+RShift · + Multi-Gamepad
      </div>
    </div>
  `;
}

function renderSkyMatchLobbyRow(lobby: DiscoveredLobby, tracks: TrackDefinition[]): string {
  const rec = lobby.record;
  const meta = rec.meta ?? {};
  const trackName =
    tracks.find((t) => t.id === rec.mapId)?.name ??
    (typeof meta.trackName === 'string' && meta.trackName ? meta.trackName : rec.mapId);
  const ccLabel = RACE_CC_META[sanitizeRaceCc(meta.raceCc)].shortLabel;
  const laps = typeof meta.laps === 'number' ? `${Math.round(meta.laps)}L` : '3L';
  const contactTag = meta.noContact ? 'GHOST' : 'CONTACT';
  const dmgTag = meta.damageEnabled === false ? 'NO-DMG' : 'PIT-DMG';
  const visTag = rec.visibility.toUpperCase();
  const isFull = rec.playerCount >= rec.maxPlayers;
  const followPill = lobby.isFollowedHost ? '<span class="p2p-followed-pill">FOLLOWING</span>' : '';
  return `
    <div class="p2p-browser-row">
      <div class="p2p-browser-info">
        <div class="p2p-browser-top">
          <strong>@${escapeHtml(rec.hostHandle)}</strong>
          ${followPill}
          <span class="p2p-vis-pill">${escapeHtml(visTag)}</span>
          <span class="p2p-vis-pill">${escapeHtml((rec.region ?? 'global').toUpperCase())}</span>
        </div>
        <div class="p2p-browser-meta">
          ${escapeHtml(trackName)} · ${ccLabel} · ${laps} · ${contactTag} · ${dmgTag} · ${rec.playerCount}/${rec.maxPlayers}
        </div>
      </div>
      <button type="button" class="btn btn-sm btn-primary" data-p2p-join-room="${escapeAttr(lobby.uri)}" ${isFull ? 'disabled' : ''}>
        ${isFull ? 'FULL' : 'JOIN'}
      </button>
    </div>
  `;
}

function renderSkyMatchBrowserSection(
  lobbies: DiscoveredLobby[],
  tracks: TrackDefinition[],
  scanning: boolean,
  scanStatus: string | null,
): string {
  const rowsHtml =
    lobbies.length > 0
      ? lobbies
          .slice(0, 8)
          .map((l) => renderSkyMatchLobbyRow(l, tracks))
          .join('')
      : `<div class="p2p-browser-empty">${escapeHtml(scanStatus ?? 'Press SCAN ROOMS to browse live SkyMatch ATProto lobbies.')}</div>`;
  return `
    <div class="p2p-browser-panel">
      <div class="p2p-browser-head">
        <span class="p2p-browser-title">SKYMATCH PUBLIC ROOMS (${lobbies.length})</span>
        <button type="button" class="btn btn-sm" data-skymatch-scan ${scanning ? 'disabled' : ''}>
          ${scanning ? 'SCANNING...' : 'SCAN ROOMS'}
        </button>
      </div>
      <div class="p2p-browser-list" role="region" aria-label="Live SkyMatch Public Rooms">
        ${rowsHtml}
      </div>
    </div>
  `;
}

function renderP2PModeConfig(state: MenuState): string {
  const {
    settings,
    p2pSnapshot,
    p2pLaps,
    p2pAiCount,
    p2pNoContact,
    p2pDamageEnabled,
    p2pVisibility,
    p2pRegion,
    p2pPublicLobbies,
    p2pScanning,
    p2pScanStatus,
    tracks,
  } = state;
  const p2pActionsHtml =
    p2pSnapshot.role !== 'idle'
      ? `<button type="button" class="btn btn-primary" data-open-p2p-lobby>OPEN LOBBY (${escapeHtml(p2pSnapshot.roomId)})</button>`
      : `
        <button type="button" class="btn btn-primary" data-p2p-quickplay ${p2pScanning ? 'disabled' : ''}>QUICK PLAY</button>
        <button type="button" class="btn btn-bsky" data-host-p2p-atproto>HOST ROOM</button>
        <button type="button" class="btn" data-host-p2p-manual>DIRECT CODE</button>
      `;
  return `
    <div class="mode-compact-block">
      <div class="quick-config">
        ${renderRaceCcSelect(settings.raceCc)}
        <label for="menu-p2p-laps">
          <span>LAPS</span>
          <select id="menu-p2p-laps" name="p2pLaps" data-p2p-laps>
            <option value="1" ${p2pLaps === 1 ? 'selected' : ''}>1 LAP</option>
            <option value="3" ${p2pLaps === 3 ? 'selected' : ''}>3 LAPS</option>
            <option value="5" ${p2pLaps === 5 ? 'selected' : ''}>5 LAPS</option>
            <option value="10" ${p2pLaps === 10 ? 'selected' : ''}>10 LAPS</option>
          </select>
        </label>
        <label for="menu-p2p-ai">
          <span>AI PACK</span>
          <select id="menu-p2p-ai" name="p2pAi" data-p2p-ai>
            <option value="0" ${p2pAiCount === 0 ? 'selected' : ''}>DUEL (0 AI)</option>
            <option value="8" ${p2pAiCount === 8 ? 'selected' : ''}>+8 AI</option>
            <option value="16" ${p2pAiCount === 16 ? 'selected' : ''}>+16 AI</option>
          </select>
        </label>
        <label for="menu-p2p-contact">
          <span>COLLISION</span>
          <select id="menu-p2p-contact" name="p2pContact" data-p2p-contact>
            <option value="contact" ${!p2pNoContact ? 'selected' : ''}>FULL CONTACT</option>
            <option value="ghost" ${p2pNoContact ? 'selected' : ''}>GHOST</option>
          </select>
        </label>
        <label for="menu-p2p-damage">
          <span>DAMAGE</span>
          <select id="menu-p2p-damage" name="p2pDamage" data-p2p-damage>
            <option value="on" ${p2pDamageEnabled ? 'selected' : ''}>PIT REPAIR (ON)</option>
            <option value="off" ${!p2pDamageEnabled ? 'selected' : ''}>OFF (ARCADE)</option>
          </select>
        </label>
        <label for="menu-p2p-ruleset">
          <span>RULESET</span>
          <select id="menu-p2p-ruleset" name="p2pRuleset" data-p2p-ruleset>
            <option value="standard" ${state.p2pRuleset === 'standard' ? 'selected' : ''}>STANDARD GP</option>
            <option value="elimination" ${state.p2pRuleset === 'elimination' ? 'selected' : ''}>ELIMINATION KO</option>
          </select>
        </label>
        <label for="menu-p2p-vis">
          <span>VISIBILITY</span>
          <select id="menu-p2p-vis" name="p2pVisibility" data-p2p-visibility>
            <option value="public" ${p2pVisibility === 'public' ? 'selected' : ''}>PUBLIC</option>
            <option value="followers" ${p2pVisibility === 'followers' ? 'selected' : ''}>FOLLOWERS</option>
            <option value="mutuals" ${p2pVisibility === 'mutuals' ? 'selected' : ''}>MUTUALS</option>
            <option value="unlisted" ${p2pVisibility === 'unlisted' ? 'selected' : ''}>UNLISTED</option>
          </select>
        </label>
        <label for="menu-p2p-region">
          <span>REGION</span>
          <select id="menu-p2p-region" name="p2pRegion" data-p2p-region>
            <option value="global" ${p2pRegion === 'global' ? 'selected' : ''}>ALL REGIONS</option>
            <option value="na-east" ${p2pRegion === 'na-east' ? 'selected' : ''}>NA EAST</option>
            <option value="na-west" ${p2pRegion === 'na-west' ? 'selected' : ''}>NA WEST</option>
            <option value="eu-west" ${p2pRegion === 'eu-west' ? 'selected' : ''}>EU WEST</option>
            <option value="ap-east" ${p2pRegion === 'ap-east' ? 'selected' : ''}>ASIA-PAC</option>
          </select>
        </label>
      </div>
      <div class="p2p-menu-actions">${p2pActionsHtml}</div>
      ${renderSkyMatchBrowserSection(p2pPublicLobbies, tracks, p2pScanning, p2pScanStatus)}
      <div class="import-row">
        <input id="menu-p2p-join" name="p2pJoin" type="text" aria-label="Paste live SkyMatch invite URL or direct offer code" placeholder="Paste #match=at://... or SKM1:... to join" data-p2p-join-input autocomplete="off" data-bwignore="true" />
        <button type="button" class="btn btn-primary" data-p2p-join-btn>JOIN</button>
      </div>
      <div class="import-feedback" role="status" data-p2p-join-status></div>
    </div>
  `;
}

function renderModeConfigHtml(
  state: MenuState,
  activeCup: TrackCupDefinition,
  cupTracksCount: number,
  activeTrack: TrackDefinition,
  unlockedTracksCount: number,
  unlockedCarsCount: number,
): string {
  switch (state.activeMode) {
    case 'quick-race':
      return renderQuickRaceConfig(state.settings, state.arcadeRuleset);
    case 'championship':
      return renderChampionshipConfig(
        activeCup,
        cupTracksCount,
        state.tracks.length,
        state.progressCars.length,
        unlockedTracksCount,
        unlockedCarsCount,
        state.saveData.cupResults[activeCup.id],
        state.settings,
      );
    case 'time-attack':
      return renderTimeAttackConfig(
        activeTrack,
        state.ghostTarget,
        state.importedGhost,
        state.atprotoSession,
        state.settings,
      );
    case 'split-screen':
      return renderSplitScreenConfig(state.settings, state.splitAiCount);
    case 'online-p2p':
      return renderP2PModeConfig(state);
    default:
      return '';
  }
}

function renderMachineHeroCard(params: {
  isSplit: boolean;
  isChamp: boolean;
  splitPlayerCount: number;
  splitCarIds: string[];
  allCars: CarSpec[];
  progressCars: CarSpec[];
  activeCar: CarSpec;
  unlockedCarsCount: number;
  activeCcShortLabel: string;
  topKmh: number;
  unitTag: string;
}): string {
  const {
    isSplit,
    isChamp,
    splitPlayerCount,
    splitCarIds,
    allCars,
    progressCars,
    activeCar,
    unlockedCarsCount,
    activeCcShortLabel,
    topKmh,
    unitTag,
  } = params;
  if (isSplit) {
    const pickers = Array.from({ length: splitPlayerCount }, (_, slot) => {
      const picked = splitCarIds[slot] ?? progressCars[slot % progressCars.length].id;
      return `<label for="menu-split-car-${slot}"><span>P${slot + 1} CAR</span><select id="menu-split-car-${slot}" name="splitCar${slot}" data-split-car="${slot}">${renderGroupedCarOptions(allCars, picked)}</select></label>`;
    }).join('');
    return `
      <section class="lobby-card lobby-hero-card">
        <div class="hero-card-head">
          <span class="hero-kicker">SPLIT-SCREEN GARAGE</span>
          <span class="pill">${splitPlayerCount} PLAYERS</span>
        </div>
        <div class="split-car-pickers">${pickers}</div>
      </section>
    `;
  }

  const tierMeta = CLASS_TIER_META[activeCar.carClass];
  const garageLabel = isChamp
    ? `${unlockedCarsCount}/${progressCars.length}`
    : `${allCars.length} FLAGSHIP`;
  return `
    <section class="lobby-card lobby-hero-card">
      <div class="hero-card-head">
        <span class="hero-kicker">SELECTED MACHINE</span>
        <span class="tier-pill tier-${activeCar.carClass.toLowerCase()}">${tierMeta.label}</span>
      </div>
      <div class="hero-title-row">
        <span class="car-swatch" style="background:${activeCar.primaryColor};border-color:${activeCar.accentColor}"></span>
        <div class="hero-title">${escapeHtml(activeCar.name)}</div>
      </div>
      <div class="hero-meta-row">
        ${activeCar.traitBadge ? `<span class="trait-pill">${escapeHtml(activeCar.traitBadge)}</span>` : ''}
        <span class="hero-sub">TOP ~${topKmh} ${unitTag} @ ${activeCcShortLabel}</span>
      </div>
      <div class="stat-bars compact-stats">
        <div role="meter" aria-label="Speed" aria-valuenow="${activeCar.ratings.speed}" aria-valuemin="0" aria-valuemax="100"><span>SPD</span><i style="width:${activeCar.ratings.speed}%"></i></div>
        <div role="meter" aria-label="Acceleration" aria-valuenow="${activeCar.ratings.accel}" aria-valuemin="0" aria-valuemax="100"><span>ACC</span><i style="width:${activeCar.ratings.accel}%"></i></div>
        <div role="meter" aria-label="Handling" aria-valuenow="${activeCar.ratings.handling}" aria-valuemin="0" aria-valuemax="100"><span>HND</span><i style="width:${activeCar.ratings.handling}%"></i></div>
        <div role="meter" aria-label="Drift" aria-valuenow="${activeCar.ratings.drift}" aria-valuemin="0" aria-valuemax="100"><span>DRF</span><i style="width:${activeCar.ratings.drift}%"></i></div>
        <div role="meter" aria-label="Offroad grip" aria-valuenow="${offroadRating(activeCar)}" aria-valuemin="0" aria-valuemax="100"><span>OFF</span><i class="bar-offroad" style="width:${offroadRating(activeCar)}%"></i></div>
      </div>
      <button type="button" class="btn hero-picker-btn" data-open-car-picker>
        OPEN GARAGE (${garageLabel})
      </button>
    </section>
  `;
}

function renderTrackHeroCard(params: {
  activeCup: TrackCupDefinition;
  activeTrack: TrackDefinition;
  activeCar: CarSpec;
  isSplit: boolean;
  isChamp: boolean;
  activeMedal: string;
  activePb: LapRecord | undefined;
  unlockedTracksCount: number;
  tracksCount: number;
}): string {
  const {
    activeCup,
    activeTrack,
    activeCar,
    isSplit,
    isChamp,
    activeMedal,
    activePb,
    unlockedTracksCount,
    tracksCount,
  } = params;
  const surfMeta = SURFACE_META[activeTrack.surface];
  const activeTrackThumb = sanitizeDataImageUrl(renderTrackThumbnail(activeTrack));
  const safeSurfSlug = safeSurfaceSlug(activeTrack.surface);
  const activeTrackStats = getTrackPreviewStats(activeTrack);
  const elevSuffix =
    activeTrackStats.elevationGainMeters >= 4 ? ` · ▲${activeTrackStats.elevationGainMeters}M` : '';
  const thumbHtml = activeTrackThumb
    ? `<div class="track-thumb-frame lobby-track-thumb-frame">
         <img class="track-thumb is-ready" src="${escapeAttr(activeTrackThumb)}" width="280" height="158" alt="${escapeAttr(activeTrack.name)} circuit map" />
         <span class="track-thumb-stats">${(activeTrackStats.lengthMeters / 1000).toFixed(2)} KM${elevSuffix}</span>
       </div>`
    : '';
  const medalSuffix = activeMedal !== 'none' ? ` · ${activeMedal.toUpperCase()}` : '';
  const trackCountLabel = isChamp
    ? `${unlockedTracksCount}/${tracksCount}`
    : `${tracksCount} TRACKS`;
  return `
    <section class="lobby-card lobby-hero-card">
      <div class="hero-card-head">
        <span class="hero-kicker">${escapeHtml(activeCup.name)}</span>
        <span class="surface-pill surface-${safeSurfSlug}">${escapeHtml(surfMeta.label)}</span>
      </div>
      ${thumbHtml}
      <div class="hero-title">${escapeHtml(activeTrack.name)}</div>
      <div class="hero-sub">${escapeHtml(activeTrack.location)} · ${activeTrack.laps} LAPS${medalSuffix}</div>
      <div class="pick-pb">PB: <strong>${activePb ? formatLapTime(activePb.lapMs) : '--:--.--'}</strong> · GOLD: <span>${formatLapTime(activeTrack.parTimesMs.gold)}</span></div>
      ${!isSplit ? renderSurfaceSynergy(activeTrack, activeCar) : ''}
      <button type="button" class="btn hero-picker-btn" data-open-track-picker>
        CHANGE CIRCUIT (${trackCountLabel})
      </button>
    </section>
  `;
}

function renderAuthButton(atprotoSession: AtprotoSessionInfo | null): string {
  if (!atprotoSession) {
    return '<button type="button" class="btn btn-bsky" data-open-auth>SIGN IN · BLUESKY</button>';
  }
  const sessionAvatar = sanitizeBskyAvatarUrl(atprotoSession.avatar);
  const avatarHtml = sessionAvatar
    ? `<img class="bsky-avatar" src="${escapeAttr(sessionAvatar)}" alt="" />`
    : '<span class="bsky-dot"></span>';
  return `<button type="button" class="btn btn-bsky-signed" data-open-auth title="Connected to ${escapeAttr(atprotoSession.pdsUrl)}">
      ${avatarHtml}
      <span>@${escapeHtml(atprotoSession.handle)}</span>
    </button>`;
}

function renderDualSenseButton(dualsenseStatus?: DualSenseStatus): string {
  if (
    !dualsenseStatus ||
    !dualsenseStatus.webHidSupported ||
    (!dualsenseStatus.connected && !dualsenseStatus.dualsenseGamepadDetected)
  ) {
    return '';
  }
  const dsTransportShort = getDualSenseTransportShort(dualsenseStatus);
  const title = dualsenseStatus.connected
    ? `PS5 DualSense adaptive triggers active (${dsTransportShort}) — click to pulse test`
    : 'Enable full PS5 DualSense adaptive trigger resistance (USB / Bluetooth WebHID)';
  const label = dualsenseStatus.connected ? `PS5 TRIGGERS · ${dsTransportShort}` : 'PS5 TRIGGERS';
  return `<button type="button" class="btn btn-dualsense ${dualsenseStatus.connected ? 'active' : ''}" data-connect-dualsense title="${title}">${label}</button>`;
}

function renderDailyChallengeChip(
  dailyChallenge: DailyChallengeInfo | null,
  dailyStreak = 0,
): string {
  if (!dailyChallenge) return '';
  const badge = dailyChallenge.anchored ? `DRAND #${dailyChallenge.round} ✓` : 'DAILY';
  const streakPill =
    dailyStreak > 0 ? `<span class="daily-streak-pill">🔥${dailyStreak}D</span>` : '';
  return `<button type="button" class="daily-chip-btn" data-start-daily title="Play today's drand-anchored Daily Circuit Challenge">
      <span class="daily-badge">${badge}</span>
      ${streakPill}
      <span class="daily-chip-text">${escapeHtml(dailyChallenge.track.name)} · ${escapeHtml(dailyChallenge.car.name)}</span>
      <span class="daily-chip-go">PLAY →</span>
    </button>`;
}

function renderRivalAlertStrip(rivalAlerts?: RivalCrownAlert[]): string {
  const top = rivalAlerts?.[0];
  if (!top) return '';
  const handle = top.rivalHandle.startsWith('@') ? top.rivalHandle : `@${top.rivalHandle}`;
  return `<button type="button" class="rival-alert-btn" data-reclaim-rival="0" title="Race ${escapeAttr(handle)}'s ghost to reclaim your crown">
      <span>👑 ${escapeHtml(handle)} took ${escapeHtml(top.trackName)} by -${(top.gapMs / 1000).toFixed(2)}s</span>
      <strong>RECLAIM →</strong>
    </button>`;
}

function buildStartButtonLabel(params: {
  activeMode: GameMode;
  arcadeRuleset: ArcadeRuleset;
  p2pSnapshot: P2PSessionSnapshot;
  atprotoSession: AtprotoSessionInfo | null;
  activeCup: TrackCupDefinition;
  cupTracksCount: number;
  activeTrack: TrackDefinition;
  activeCcMeta: (typeof RACE_CC_META)[RaceCc];
  surfShortLabel: string;
  splitPlayerCount: number;
}): string {
  const {
    activeMode,
    arcadeRuleset,
    p2pSnapshot,
    atprotoSession,
    activeCup,
    cupTracksCount,
    activeTrack,
    activeCcMeta,
    surfShortLabel,
    splitPlayerCount,
  } = params;
  const trackName = escapeHtml(activeTrack.name);
  if (activeMode === 'online-p2p') {
    if (p2pSnapshot.role !== 'idle') {
      return `OPEN LIVE LOBBY <span>ROOM ${escapeHtml(p2pSnapshot.roomId)} · ${p2pSnapshot.peers.length} DRIVERS · ${RACE_CC_META[p2pSnapshot.config.raceCc].shortLabel}</span>`;
    }
    const prefix = atprotoSession ? 'HOST LIVE RACE' : 'HOST P2P CODE';
    return `${prefix} <span>${trackName} · ${activeCcMeta.shortLabel}</span>`;
  }
  if (activeMode === 'championship') {
    return `START ${escapeHtml(activeCup.name)} <span>${cupTracksCount} ROUNDS · ${activeCcMeta.shortLabel}</span>`;
  }
  if (activeMode === 'time-attack') {
    return `START TIME ATTACK <span>${trackName} · 200CC · ${surfShortLabel}</span>`;
  }
  if (activeMode === 'split-screen') {
    return `START ${splitPlayerCount}P SPLIT-SCREEN <span>${trackName} · ${activeCcMeta.shortLabel}</span>`;
  }
  if (arcadeRuleset === 'elimination') {
    return `START KNOCKOUT <span>${trackName} · LAST SURVIVOR · ${activeCcMeta.shortLabel}</span>`;
  }
  if (arcadeRuleset === 'checkpoint-rush') {
    return `START CHECKPOINT RUSH <span>${trackName} · TIME EXTEND · ${activeCcMeta.shortLabel}</span>`;
  }
  if (arcadeRuleset === 'combo-attack') {
    return `START COMBO ATTACK <span>${trackName} · 90S STUNT SCORE · ${activeCcMeta.shortLabel}</span>`;
  }
  return `START RACE <span>${trackName} · ${activeCcMeta.label}</span>`;
}

function renderModeTabsNav(activeMode: GameMode, p2pActive: boolean): string {
  const tabs: Array<{ id: GameMode; label: string }> = [
    { id: 'quick-race', label: 'QUICK RACE' },
    { id: 'championship', label: 'CHAMPIONSHIP' },
    { id: 'time-attack', label: 'TIME ATTACK' },
    { id: 'split-screen', label: 'SPLIT-SCREEN' },
    { id: 'online-p2p', label: `ONLINE P2P ${p2pActive ? '●' : ''}` },
  ];
  return `
    <nav class="mode-tabs" aria-label="Game Modes">
      ${tabs
        .map(
          (tab) =>
            `<button type="button" class="mode-tab ${activeMode === tab.id ? 'active' : ''}" aria-pressed="${activeMode === tab.id ? 'true' : 'false'}" data-mode="${tab.id}">${tab.label}</button>`,
        )
        .join('')}
    </nav>
  `;
}

function bindP2PJoinControls(container: HTMLElement, callbacks: MenuCallbacks): void {
  const p2pJoinBtn = container.querySelector<HTMLButtonElement>('[data-p2p-join-btn]');
  const p2pJoinInput = container.querySelector<HTMLInputElement>('[data-p2p-join-input]');
  const p2pJoinStatus = container.querySelector<HTMLElement>('[data-p2p-join-status]');
  if (!p2pJoinBtn || !p2pJoinInput || !p2pJoinStatus) return;

  p2pJoinBtn.addEventListener('click', async () => {
    const val = p2pJoinInput.value.trim();
    if (!val) {
      p2pJoinStatus.textContent = 'Paste a #match=at://... invite URL or SKM1:... code first.';
      p2pJoinStatus.dataset.state = 'err';
      return;
    }
    p2pJoinBtn.disabled = true;
    p2pJoinStatus.textContent = 'Connecting P2P...';
    p2pJoinStatus.dataset.state = 'ok';
    const res = await callbacks.onJoinP2PInput(val);
    p2pJoinBtn.disabled = false;
    p2pJoinStatus.textContent = res.message;
    p2pJoinStatus.dataset.state = res.ok ? 'ok' : 'err';
    if (res.ok) p2pJoinInput.value = '';
  });
}

interface MenuRenderCache {
  headerHtml: string;
  navHtml: string;
  toastHtml: string;
  dockHtml: string;
}

const menuRenderCaches = new WeakMap<HTMLElement, MenuRenderCache>();

function bindHeaderActions(container: HTMLElement, callbacks: MenuCallbacks): void {
  container
    .querySelector('[data-open-settings]')
    ?.addEventListener('click', () => callbacks.onOpenSettings());
  container
    .querySelector('[data-open-controls]')
    ?.addEventListener('click', () => callbacks.onOpenControls());
  container
    .querySelector('[data-open-auth]')
    ?.addEventListener('click', () => callbacks.onOpenAuthDialog());
  container
    .querySelector('[data-open-p2p-lobby-header]')
    ?.addEventListener('click', () => callbacks.onOpenP2PDialog());
  container
    .querySelector('[data-connect-dualsense]')
    ?.addEventListener('click', () => callbacks.onConnectDualSense?.());
  container
    .querySelector('[data-open-forge]')
    ?.addEventListener('click', () => callbacks.onOpenTrackForge?.());
  container.querySelectorAll('[data-open-ghost]').forEach((el) => {
    el.addEventListener('click', () => callbacks.onOpenGhostDialog());
  });
  container
    .querySelector('[data-enter-vr]')
    ?.addEventListener('click', () => callbacks.onEnterVR());
}

function bindNavRow(container: HTMLElement, callbacks: MenuCallbacks): void {
  container.querySelectorAll<HTMLButtonElement>('[data-mode]').forEach((btn) => {
    btn.addEventListener('click', () => callbacks.onSelectMode(btn.dataset.mode as GameMode));
  });
  container
    .querySelector('[data-start-daily]')
    ?.addEventListener('click', () => callbacks.onStartDailyChallenge());
}

function bindDockEvents(
  container: HTMLElement,
  atprotoSession: AtprotoSessionInfo | null,
  callbacks: MenuCallbacks,
): void {
  container
    .querySelector('[data-open-track-picker]')
    ?.addEventListener('click', () => callbacks.onOpenTrackPicker());
  container
    .querySelector('[data-open-car-picker]')
    ?.addEventListener('click', () => callbacks.onOpenCarPicker());
  container
    .querySelector('[data-start-race]')
    ?.addEventListener('click', () => callbacks.onStartRace());
  container.querySelector<HTMLSelectElement>('[data-race-cc]')?.addEventListener('change', (e) => {
    callbacks.onUpdateSettings({
      raceCc: sanitizeRaceCc(Number((e.target as HTMLSelectElement).value)),
    });
  });
  container
    .querySelector<HTMLSelectElement>('[data-arcade-ruleset]')
    ?.addEventListener('change', (e) => {
      callbacks.onSelectArcadeRuleset((e.target as HTMLSelectElement).value as ArcadeRuleset);
    });
  container.querySelector<HTMLSelectElement>('[data-diff]')?.addEventListener('change', (e) => {
    callbacks.onUpdateSettings({ difficulty: (e.target as HTMLSelectElement).value as Difficulty });
  });
  container.querySelector<HTMLSelectElement>('[data-grid]')?.addEventListener('change', (e) => {
    callbacks.onUpdateSettings({ aiCount: Number((e.target as HTMLSelectElement).value) });
  });
  container.querySelector<HTMLSelectElement>('[data-damage]')?.addEventListener('change', (e) => {
    callbacks.onUpdateSettings({
      damageEnabled: (e.target as HTMLSelectElement).value === 'on',
    });
  });
  container.querySelector<HTMLSelectElement>('[data-cam]')?.addEventListener('change', (e) => {
    callbacks.onUpdateSettings({ cameraMode: (e.target as HTMLSelectElement).value as CameraMode });
  });
  container
    .querySelector<HTMLInputElement>('[data-player-tag]')
    ?.addEventListener('change', (e) => {
      if (atprotoSession) return;
      const val = (e.target as HTMLInputElement).value.trim().toUpperCase() || 'YOU';
      callbacks.onUpdateSettings({ playerTag: val.slice(0, 12) });
    });
  container
    .querySelector<HTMLSelectElement>('[data-ghost-target]')
    ?.addEventListener('change', (e) => {
      callbacks.onSelectGhostTarget((e.target as HTMLSelectElement).value as GhostTargetKind);
    });
  container
    .querySelector<HTMLSelectElement>('[data-split-layout]')
    ?.addEventListener('change', (e) => {
      callbacks.onUpdateSettings({
        splitLayout: (e.target as HTMLSelectElement).value as SplitScreenLayout,
      });
    });
  container.querySelector<HTMLSelectElement>('[data-split-ai]')?.addEventListener('change', (e) => {
    callbacks.onChangeSplitAi(Number((e.target as HTMLSelectElement).value));
  });
  container.querySelectorAll<HTMLSelectElement>('[data-split-car]').forEach((sel) => {
    sel.addEventListener('change', (e) => {
      callbacks.onSelectSplitCar(
        Number(sel.dataset.splitCar),
        (e.target as HTMLSelectElement).value,
      );
    });
  });
  bindP2PDockControls(container, callbacks);
}

function bindP2PDockControls(container: HTMLElement, callbacks: MenuCallbacks): void {
  container.querySelector<HTMLSelectElement>('[data-p2p-ai]')?.addEventListener('change', (e) => {
    callbacks.onChangeP2PAi(Number((e.target as HTMLSelectElement).value));
  });
  container.querySelector<HTMLSelectElement>('[data-p2p-laps]')?.addEventListener('change', (e) => {
    callbacks.onChangeP2PLaps(Number((e.target as HTMLSelectElement).value));
  });
  container
    .querySelector<HTMLSelectElement>('[data-p2p-contact]')
    ?.addEventListener('change', (e) => {
      callbacks.onChangeP2PNoContact((e.target as HTMLSelectElement).value === 'ghost');
    });
  container
    .querySelector<HTMLSelectElement>('[data-p2p-damage]')
    ?.addEventListener('change', (e) => {
      callbacks.onChangeP2PDamage((e.target as HTMLSelectElement).value === 'on');
    });
  container
    .querySelector<HTMLSelectElement>('[data-p2p-ruleset]')
    ?.addEventListener('change', (e) => {
      callbacks.onChangeP2PRuleset((e.target as HTMLSelectElement).value as P2PRuleset);
    });
  container
    .querySelector<HTMLSelectElement>('[data-p2p-visibility]')
    ?.addEventListener('change', (e) => {
      callbacks.onChangeP2PVisibility((e.target as HTMLSelectElement).value as LobbyVisibility);
    });
  container
    .querySelector<HTMLSelectElement>('[data-p2p-region]')
    ?.addEventListener('change', (e) => {
      callbacks.onChangeP2PRegion((e.target as HTMLSelectElement).value);
    });
  container
    .querySelector('[data-p2p-quickplay]')
    ?.addEventListener('click', () => callbacks.onQuickPlayP2P());
  container
    .querySelector('[data-skymatch-scan]')
    ?.addEventListener('click', () => callbacks.onScanP2PLobbies());
  container.querySelectorAll<HTMLButtonElement>('[data-p2p-join-room]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const uri = btn.dataset.p2pJoinRoom;
      if (uri) callbacks.onJoinPublicLobby(uri);
    });
  });
  container
    .querySelector('[data-host-p2p-atproto]')
    ?.addEventListener('click', () => callbacks.onHostP2PAtproto());
  container
    .querySelector('[data-host-p2p-manual]')
    ?.addEventListener('click', () => callbacks.onHostP2PManual());
  container
    .querySelector('[data-open-p2p-lobby]')
    ?.addEventListener('click', () => callbacks.onOpenP2PDialog());
  bindP2PJoinControls(container, callbacks);
}

export function renderMainMenu(
  container: HTMLElement,
  state: MenuState,
  callbacks: MenuCallbacks,
): void {
  const {
    activeMode,
    cups,
    selectedCupId,
    tracks,
    allCars,
    progressCars,
    selectedTrackId,
    selectedCarId,
    splitCarIds,
    settings,
    saveData,
    bestRecords,
    vrSupported,
    dualsenseStatus,
    atprotoSession,
    jetstreamConnected,
    p2pSnapshot,
    dailyChallenge,
    statusBanner,
  } = state;

  const activeCup = cups.find((c) => c.id === selectedCupId) ?? cups[0];
  const cupTracks = tracks.filter((t) => t.cupId === activeCup.id);
  const activeTrack = tracks.find((t) => t.id === selectedTrackId) ?? cupTracks[0] ?? tracks[0];
  const activeCar = allCars.find((c) => c.id === selectedCarId) ?? progressCars[0] ?? allCars[0];
  const isChamp = activeMode === 'championship';
  const isTA = activeMode === 'time-attack';
  const isSplit = activeMode === 'split-screen';

  const surfMeta = SURFACE_META[activeTrack.surface];
  const activeCc: RaceCc = isTA ? CANONICAL_TIME_ATTACK_CC : sanitizeRaceCc(settings.raceCc);
  const activeCcMeta = RACE_CC_META[activeCc];
  const scaledActiveCar = applyRaceCcToSpec(activeCar, activeCc);
  const topKmh = Math.round(
    scaledActiveCar.topSpeed * (settings.speedUnit === 'mph' ? 2.23694 : 3.6),
  );
  const unitTag = settings.speedUnit === 'mph' ? 'MPH' : 'KM/H';
  const unlockedTracksCount = saveData.unlockedTrackIds.length;
  const unlockedCarsCount = saveData.unlockedCarIds.filter((id) =>
    progressCars.some((c) => c.id === id),
  ).length;
  const splitPlayerCount = settings.splitLayout === '4p-quad' ? 4 : 2;

  const modeConfigHtml = renderModeConfigHtml(
    state,
    activeCup,
    cupTracks.length,
    activeTrack,
    unlockedTracksCount,
    unlockedCarsCount,
  );
  const trackHeroHtml = renderTrackHeroCard({
    activeCup,
    activeTrack,
    activeCar,
    isSplit,
    isChamp,
    activeMedal: saveData.trackMedals[activeTrack.id] ?? 'none',
    activePb: bestRecords[activeTrack.id],
    unlockedTracksCount,
    tracksCount: tracks.length,
  });
  const machineHeroHtml = renderMachineHeroCard({
    isSplit,
    isChamp,
    splitPlayerCount,
    splitCarIds,
    allCars,
    progressCars,
    activeCar,
    unlockedCarsCount,
    activeCcShortLabel: activeCcMeta.shortLabel,
    topKmh,
    unitTag,
  });
  const startBtnLabel = buildStartButtonLabel({
    activeMode,
    arcadeRuleset: state.arcadeRuleset,
    p2pSnapshot,
    atprotoSession,
    activeCup,
    cupTracksCount: cupTracks.length,
    activeTrack,
    activeCcMeta,
    surfShortLabel: surfMeta.shortLabel,
    splitPlayerCount,
  });

  const kickerText = `BLUE SKY CIRCUIT ${jetstreamConnected ? '· JETSTREAM LIVE' : '· ATPROTO'}`;
  const liveRoomHeaderBtn =
    p2pSnapshot.role !== 'idle'
      ? `<button type="button" class="btn p2p-live-header-btn" data-open-p2p-lobby-header>● ROOM ${escapeHtml(p2pSnapshot.roomId)} (${p2pSnapshot.connectedPeerCount + 1})</button>`
      : '';
  const headerHtml = `
    ${liveRoomHeaderBtn}
    ${renderAuthButton(atprotoSession)}
    ${renderDualSenseButton(dualsenseStatus)}
    ${vrSupported ? '<button type="button" class="btn btn-primary" data-enter-vr>VR</button>' : ''}
    <button type="button" class="btn btn-forge-header" data-open-forge title="Build & share custom 3D stunt tracks on Bluesky PDS">🛠️ FORGE</button>
    <button type="button" class="btn btn-ghost" data-open-ghost>LEADERBOARD</button>
    <button type="button" class="btn btn-ghost btn-controls-header" data-open-controls>CONTROLS</button>
    <button type="button" class="btn btn-ghost" data-open-settings>SETTINGS</button>
  `;
  const navHtml = `
    ${renderModeTabsNav(activeMode, p2pSnapshot.role !== 'idle')}
    ${renderDailyChallengeChip(dailyChallenge, saveData.dailyStreak ?? 0)}
  `;
  const rivalHtml = renderRivalAlertStrip(state.rivalAlerts);
  const toastHtml = [
    rivalHtml,
    statusBanner ? `<div class="menu-toast" role="status">${escapeHtml(statusBanner)}</div>` : '',
  ]
    .filter(Boolean)
    .join('');
  const dockHtml = `
    ${trackHeroHtml}
    ${machineHeroHtml}
    <section class="lobby-card lobby-launch-card">
      ${modeConfigHtml}
      <button type="button" class="btn btn-start" data-start-race>${startBtnLabel}</button>
    </section>
  `;

  // Preserve the persistent .lobby-shell & <h1 class="logo-title"> across async Jetstream/drand/OAuth
  // refreshes so LCP stays anchored to the first frame and keyboard/gamepad focus is never disrupted.
  let shell = container.querySelector<HTMLElement>('.lobby-shell');
  let cache = menuRenderCaches.get(container);
  if (!shell || !cache) {
    container.innerHTML = `
      <div class="menu-shell lobby-shell">
        <div class="lobby-top-group">
          <header class="menu-header">
            <div class="logo-block">
              <div class="logo-kicker" data-lobby-kicker></div>
              <h1 class="logo-title">BLUE SKY <span>CIRCUIT</span></h1>
            </div>
            <div class="header-actions" data-lobby-header-actions></div>
          </header>
          <div class="lobby-nav-row" data-lobby-nav-row></div>
          <div data-lobby-toast-slot></div>
        </div>
        <div class="lobby-dock" data-lobby-dock></div>
      </div>
    `;
    shell = container.querySelector<HTMLElement>('.lobby-shell')!;
    cache = { headerHtml: '', navHtml: '', toastHtml: '', dockHtml: '' };
    menuRenderCaches.set(container, cache);
  }

  const kickerEl = shell.querySelector<HTMLElement>('[data-lobby-kicker]');
  if (kickerEl && kickerEl.textContent !== kickerText) {
    kickerEl.textContent = kickerText;
  }

  if (cache.headerHtml !== headerHtml) {
    const el = shell.querySelector<HTMLElement>('[data-lobby-header-actions]');
    if (el) {
      el.innerHTML = headerHtml;
      bindHeaderActions(el, callbacks);
    }
    cache.headerHtml = headerHtml;
  }
  if (cache.navHtml !== navHtml) {
    const el = shell.querySelector<HTMLElement>('[data-lobby-nav-row]');
    if (el) {
      el.innerHTML = navHtml;
      bindNavRow(el, callbacks);
    }
    cache.navHtml = navHtml;
  }
  if (cache.toastHtml !== toastHtml) {
    const el = shell.querySelector<HTMLElement>('[data-lobby-toast-slot]');
    if (el) {
      el.innerHTML = toastHtml;
      el.querySelector('[data-reclaim-rival]')?.addEventListener('click', () => {
        const rec = state.rivalAlerts?.[0]?.record;
        if (rec) callbacks.onReclaimRivalCrown?.(rec);
      });
    }
    cache.toastHtml = toastHtml;
  }
  if (cache.dockHtml !== dockHtml) {
    const el = shell.querySelector<HTMLElement>('[data-lobby-dock]');
    if (el) {
      el.innerHTML = dockHtml;
      bindDockEvents(el, atprotoSession, callbacks);
    }
    cache.dockHtml = dockHtml;
  }
}
