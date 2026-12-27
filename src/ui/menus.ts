import { sanitizeBskyAvatarUrl, sanitizeHttpsUrl } from '../sim/codecUtils';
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
import type { DualSenseStatus } from '../input/dualsenseTriggers';
import {
  getCachedTrackThumbnail,
  getTrackPreviewStats,
  renderTrackThumbnail,
} from '../render/trackThumbnails';
import type {
  AspectPreset,
  CameraMode,
  CarClass,
  CarSpec,
  Difficulty,
  GameMode,
  GameSettings,
  GhostReplayData,
  GhostTargetKind,
  LapRecord,
  RaceCc,
  SaveProgressData,
  SplitScreenLayout,
  TrackCupDefinition,
  TrackDefinition,
  TrackSurfaceKind,
} from '../sim/types';
import {
  buildBlueskyChallengePost,
  buildBlueskyIntentUrl,
  buildBlueskyRaceInvitePost,
  type AtprotoSessionInfo,
} from '../storage/atprotoAuth';
import type { CommunityTrackSyncStatus } from '../storage/atprotoTracks';
import { CUSTOM_TRACK_CUP_ID } from '../storage/customTracks';
import type { AtprotoSyncStatus } from '../storage/atprotoLeaderboard';
import type { DailyChallengeInfo } from '../storage/drandDaily';
import type { P2PSessionSnapshot } from '../net/p2pSession';
import { buildAtUriGhostShareUrl, buildGhostShareUrl } from '../storage/ghostCodec';
import { formatLapTime } from './hud';

export interface MenuState {
  activeMode: GameMode;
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
  dailyChallenge: DailyChallengeInfo | null;
  statusBanner: string | null;
}

export interface MenuCallbacks {
  onSelectMode: (mode: GameMode) => void;
  onStartDailyChallenge: () => void;
  onOpenTrackPicker: () => void;
  onOpenCarPicker: () => void;
  onSelectSplitCar: (slot: number, carId: string) => void;
  onChangeSplitAi: (count: number) => void;
  onSelectGhostTarget: (target: GhostTargetKind) => void;
  onChangeP2PAi: (count: number) => void;
  onChangeP2PLaps: (laps: number) => void;
  onChangeP2PNoContact: (noContact: boolean) => void;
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

function clampPct(v: unknown): number {
  const n = Number(v);
  return Number.isFinite(n) ? Math.max(0, Math.min(100, Math.round(n))) : 0;
}

const CUP_SHORT_NAMES: Record<string, string> = {
  'coastal-cup': 'COASTAL',
  'alpine-cup': 'ALPINE',
  'neotokyo-cup': 'NEO-TOKYO',
  'europe-cup': 'EUROPE',
  'americana-cup': 'AMERICANA',
  'outback-cup': 'OUTBACK',
  'frost-cup': 'FROST',
  'fantasy-cup': 'FANTASY',
  'stunt-cup': '⚡ HYPER STUNT CUP · 360° LOOPS · JUMPS · DRAWBRIDGES',
  [CUSTOM_TRACK_CUP_ID]: '🛠️ TRACK FORGE & BLUESKY COMMUNITY',
};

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
    <label>
      <span>RACE CLASS</span>
      <select data-race-cc>${options}</select>
    </label>
  `;
}

function offroadRating(car: CarSpec): number {
  return Math.max(18, Math.min(100, Math.round(computeOffroadAffinity(car.offroadGrip) * 86 + 14)));
}

function renderGroupedCarOptions(
  allCars: CarSpec[],
  selectedId: string,
  order: readonly CarClass[] = ['A', 'B', 'C', 'D'],
): string {
  return order
    .map((cls) => {
      const group = allCars.filter((c) => c.carClass === cls);
      return `<optgroup label="${CLASS_TIER_META[cls].label}">${group
        .map(
          (c) =>
            `<option value="${escapeAttr(c.id)}" ${c.id === selectedId ? 'selected' : ''}>${escapeHtml(c.name)}</option>`,
        )
        .join('')}</optgroup>`;
    })
    .join('');
}

function renderDifficultySelect(difficulty: Difficulty): string {
  return `
    <label>
      <span>DIFFICULTY</span>
      <select data-diff>
        <option value="novice" ${difficulty === 'novice' ? 'selected' : ''}>NOVICE</option>
        <option value="pro" ${difficulty === 'pro' ? 'selected' : ''}>PRO</option>
        <option value="ace" ${difficulty === 'ace' ? 'selected' : ''}>ACE</option>
      </select>
    </label>
  `;
}

function renderQuickRaceConfig(settings: GameSettings): string {
  return `
    <div class="quick-config">
      ${renderRaceCcSelect(settings.raceCc)}
      ${renderDifficultySelect(settings.difficulty)}
      <label>
        <span>GRID SIZE</span>
        <select data-grid>
          <option value="0" ${settings.aiCount === 0 ? 'selected' : ''}>SOLO (1)</option>
          <option value="11" ${settings.aiCount === 11 ? 'selected' : ''}>12 CARS</option>
          <option value="23" ${settings.aiCount === 23 ? 'selected' : ''}>24 CARS</option>
          <option value="29" ${settings.aiCount === 29 ? 'selected' : ''}>30 CARS</option>
        </select>
      </label>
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
      <div class="quick-config two-col">
        ${renderRaceCcSelect(settings.raceCc)}
        ${renderDifficultySelect(settings.difficulty)}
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
        <label>
          <span>RIVAL GHOST</span>
          <select data-ghost-target>
            <option value="gold" ${ghostTarget === 'gold' ? 'selected' : ''}>GOLD PAR (${formatLapTime(activeTrack.parTimesMs.gold)})</option>
            <option value="silver" ${ghostTarget === 'silver' ? 'selected' : ''}>SILVER PAR (${formatLapTime(activeTrack.parTimesMs.silver)})</option>
            <option value="bronze" ${ghostTarget === 'bronze' ? 'selected' : ''}>BRONZE PAR (${formatLapTime(activeTrack.parTimesMs.bronze)})</option>
            <option value="pb" ${ghostTarget === 'pb' ? 'selected' : ''}>PERSONAL BEST</option>
            <option value="custom" ${ghostTarget === 'custom' ? 'selected' : ''} ${!hasTrackGhost ? 'disabled' : ''}>${escapeHtml(customLabel)}</option>
            <option value="none" ${ghostTarget === 'none' ? 'selected' : ''}>SOLO (NO GHOST)</option>
          </select>
        </label>
        <label>
          <span>RACER TAG</span>
          <input type="text" maxlength="18" value="${escapeAttr(atprotoSession ? `@${atprotoSession.handle}` : settings.playerTag)}" data-player-tag placeholder="YOU" ${atprotoSession ? 'readonly' : ''} />
        </label>
      </div>
    </div>
  `;
}

function renderSplitScreenConfig(settings: GameSettings, splitAiCount: number): string {
  return `
    <div class="mode-compact-block">
      <div class="quick-config">
        ${renderRaceCcSelect(settings.raceCc)}
        <label>
          <span>SPLIT LAYOUT</span>
          <select data-split-layout>
            <option value="2p-horizontal" ${settings.splitLayout === '2p-horizontal' ? 'selected' : ''}>2P TOP / BOTTOM</option>
            <option value="2p-vertical" ${settings.splitLayout === '2p-vertical' ? 'selected' : ''}>2P LEFT / RIGHT</option>
            <option value="4p-quad" ${settings.splitLayout === '4p-quad' ? 'selected' : ''}>4P QUAD SPLIT</option>
          </select>
        </label>
        <label>
          <span>AI PACK</span>
          <select data-split-ai>
            <option value="0" ${splitAiCount === 0 ? 'selected' : ''}>HUMANS ONLY</option>
            <option value="10" ${splitAiCount === 10 ? 'selected' : ''}>+10 AI CARS</option>
            <option value="20" ${splitAiCount === 20 ? 'selected' : ''}>+20 AI CARS</option>
          </select>
        </label>
      </div>
      <div class="split-controls-hint">
        P1: <kbd>WASD</kbd>+Space · P2: <kbd>Arrows</kbd>+RShift · + Multi-Gamepad
      </div>
    </div>
  `;
}

function renderP2PModeConfig(
  settings: GameSettings,
  p2pSnapshot: P2PSessionSnapshot,
  p2pLaps: number,
  p2pAiCount: number,
  p2pNoContact: boolean,
): string {
  const p2pActionsHtml =
    p2pSnapshot.role !== 'idle'
      ? `<button type="button" class="btn btn-primary" data-open-p2p-lobby>OPEN LOBBY (${escapeHtml(p2pSnapshot.roomId)})</button>`
      : `
        <button type="button" class="btn btn-bsky" data-host-p2p-atproto>HOST ATPROTO</button>
        <button type="button" class="btn" data-host-p2p-manual>DIRECT CODE</button>
      `;
  return `
    <div class="mode-compact-block">
      <div class="quick-config two-col">
        ${renderRaceCcSelect(settings.raceCc)}
        <label>
          <span>LAPS</span>
          <select data-p2p-laps>
            <option value="1" ${p2pLaps === 1 ? 'selected' : ''}>1 LAP</option>
            <option value="3" ${p2pLaps === 3 ? 'selected' : ''}>3 LAPS</option>
            <option value="5" ${p2pLaps === 5 ? 'selected' : ''}>5 LAPS</option>
            <option value="10" ${p2pLaps === 10 ? 'selected' : ''}>10 LAPS</option>
          </select>
        </label>
        <label>
          <span>AI PACK</span>
          <select data-p2p-ai>
            <option value="0" ${p2pAiCount === 0 ? 'selected' : ''}>DUEL (0 AI)</option>
            <option value="8" ${p2pAiCount === 8 ? 'selected' : ''}>+8 AI</option>
            <option value="16" ${p2pAiCount === 16 ? 'selected' : ''}>+16 AI</option>
          </select>
        </label>
        <label>
          <span>COLLISION</span>
          <select data-p2p-contact>
            <option value="contact" ${!p2pNoContact ? 'selected' : ''}>FULL CONTACT</option>
            <option value="ghost" ${p2pNoContact ? 'selected' : ''}>GHOST</option>
          </select>
        </label>
      </div>
      <div class="p2p-menu-actions">${p2pActionsHtml}</div>
      <div class="import-row">
        <input type="text" placeholder="Paste #race=at://... or BSCR1:... to join" data-p2p-join-input autocomplete="off" data-bwignore="true" />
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
      return renderQuickRaceConfig(state.settings);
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
      return renderP2PModeConfig(
        state.settings,
        state.p2pSnapshot,
        state.p2pLaps,
        state.p2pAiCount,
        state.p2pNoContact,
      );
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
      return `<label><span>P${slot + 1} CAR</span><select data-split-car="${slot}">${renderGroupedCarOptions(allCars, picked)}</select></label>`;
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
        <div><span>SPD</span><i style="width:${activeCar.ratings.speed}%"></i></div>
        <div><span>ACC</span><i style="width:${activeCar.ratings.accel}%"></i></div>
        <div><span>HND</span><i style="width:${activeCar.ratings.handling}%"></i></div>
        <div><span>DRF</span><i style="width:${activeCar.ratings.drift}%"></i></div>
        <div><span>OFF</span><i class="bar-offroad" style="width:${offroadRating(activeCar)}%"></i></div>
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

function getDualSenseTransportShort(status?: DualSenseStatus): string {
  if (status?.transport === 'bluetooth') return 'BT';
  if (status?.transport === 'usb') return 'USB';
  return 'HID';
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

function renderDailyChallengeChip(dailyChallenge: DailyChallengeInfo | null): string {
  if (!dailyChallenge) return '';
  const badge = dailyChallenge.anchored ? `DRAND #${dailyChallenge.round} ✓` : 'DAILY';
  return `<button type="button" class="daily-chip-btn" data-start-daily title="Play today's drand-anchored Daily Circuit Challenge">
      <span class="daily-badge">${badge}</span>
      <span class="daily-chip-text">${escapeHtml(dailyChallenge.track.name)} · ${escapeHtml(dailyChallenge.car.name)}</span>
      <span class="daily-chip-go">PLAY →</span>
    </button>`;
}

function buildStartButtonLabel(params: {
  activeMode: GameMode;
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
  return `START RACE <span>${trackName} · ${activeCcMeta.label}</span>`;
}

function bindP2PJoinControls(container: HTMLElement, callbacks: MenuCallbacks): void {
  const p2pJoinBtn = container.querySelector<HTMLButtonElement>('[data-p2p-join-btn]');
  const p2pJoinInput = container.querySelector<HTMLInputElement>('[data-p2p-join-input]');
  const p2pJoinStatus = container.querySelector<HTMLElement>('[data-p2p-join-status]');
  if (!p2pJoinBtn || !p2pJoinInput || !p2pJoinStatus) return;

  p2pJoinBtn.addEventListener('click', async () => {
    const val = p2pJoinInput.value.trim();
    if (!val) {
      p2pJoinStatus.textContent = 'Paste a #race=at://... invite URL or BSCR1:... code first.';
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

function bindMainMenuEvents(
  container: HTMLElement,
  atprotoSession: AtprotoSessionInfo | null,
  callbacks: MenuCallbacks,
): void {
  container.querySelectorAll<HTMLButtonElement>('[data-mode]').forEach((btn) => {
    btn.addEventListener('click', () => callbacks.onSelectMode(btn.dataset.mode as GameMode));
  });
  container
    .querySelector('[data-open-track-picker]')
    ?.addEventListener('click', () => callbacks.onOpenTrackPicker());
  container
    .querySelector('[data-open-car-picker]')
    ?.addEventListener('click', () => callbacks.onOpenCarPicker());
  container
    .querySelector('[data-start-race]')!
    .addEventListener('click', () => callbacks.onStartRace());
  container
    .querySelector('[data-start-daily]')
    ?.addEventListener('click', () => callbacks.onStartDailyChallenge());
  container
    .querySelector('[data-open-settings]')!
    .addEventListener('click', () => callbacks.onOpenSettings());
  container
    .querySelector('[data-open-controls]')
    ?.addEventListener('click', () => callbacks.onOpenControls());
  container
    .querySelector('[data-open-auth]')
    ?.addEventListener('click', () => callbacks.onOpenAuthDialog());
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
  container.querySelector<HTMLSelectElement>('[data-race-cc]')?.addEventListener('change', (e) => {
    callbacks.onUpdateSettings({
      raceCc: sanitizeRaceCc(Number((e.target as HTMLSelectElement).value)),
    });
  });
  container.querySelector<HTMLSelectElement>('[data-diff]')?.addEventListener('change', (e) => {
    callbacks.onUpdateSettings({ difficulty: (e.target as HTMLSelectElement).value as Difficulty });
  });
  container.querySelector<HTMLSelectElement>('[data-grid]')?.addEventListener('change', (e) => {
    callbacks.onUpdateSettings({ aiCount: Number((e.target as HTMLSelectElement).value) });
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
  const isP2P = activeMode === 'online-p2p';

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
    p2pSnapshot,
    atprotoSession,
    activeCup,
    cupTracksCount: cupTracks.length,
    activeTrack,
    activeCcMeta,
    surfShortLabel: surfMeta.shortLabel,
    splitPlayerCount,
  });

  container.innerHTML = `
    <div class="menu-shell lobby-shell">
      <div class="lobby-top-group">
        <header class="menu-header">
          <div class="logo-block">
            <div class="logo-kicker">BLUE SKY CIRCUIT ${jetstreamConnected ? '· JETSTREAM LIVE' : '· ATPROTO'}</div>
            <h1 class="logo-title">BLUE SKY <span>CIRCUIT</span></h1>
          </div>
          <div class="header-actions">
            ${renderAuthButton(atprotoSession)}
            ${renderDualSenseButton(dualsenseStatus)}
            ${vrSupported ? '<button type="button" class="btn btn-primary" data-enter-vr>VR</button>' : ''}
            <button type="button" class="btn btn-forge-header" data-open-forge title="Build & share custom 3D stunt tracks on Bluesky PDS">🛠️ FORGE</button>
            <button type="button" class="btn btn-ghost" data-open-ghost>LEADERBOARD</button>
            <button type="button" class="btn btn-ghost btn-controls-header" data-open-controls>CONTROLS</button>
            <button type="button" class="btn btn-ghost" data-open-settings>SETTINGS</button>
          </div>
        </header>

        <div class="lobby-nav-row">
          <nav class="mode-tabs" aria-label="Game Modes">
            <button type="button" class="mode-tab ${activeMode === 'quick-race' ? 'active' : ''}" data-mode="quick-race">QUICK RACE</button>
            <button type="button" class="mode-tab ${isChamp ? 'active' : ''}" data-mode="championship">CHAMPIONSHIP</button>
            <button type="button" class="mode-tab ${isTA ? 'active' : ''}" data-mode="time-attack">TIME ATTACK</button>
            <button type="button" class="mode-tab ${isSplit ? 'active' : ''}" data-mode="split-screen">SPLIT-SCREEN</button>
            <button type="button" class="mode-tab ${isP2P ? 'active' : ''}" data-mode="online-p2p">ONLINE P2P ${p2pSnapshot.role !== 'idle' ? '●' : ''}</button>
          </nav>

          ${renderDailyChallengeChip(dailyChallenge)}
        </div>

        ${statusBanner ? `<div class="menu-toast" role="status">${escapeHtml(statusBanner)}</div>` : ''}
      </div>

      <div class="lobby-dock">
        ${trackHeroHtml}
        ${machineHeroHtml}
        <section class="lobby-card lobby-launch-card">
          ${modeConfigHtml}
          <button type="button" class="btn btn-start" data-start-race>${startBtnLabel}</button>
        </section>
      </div>
    </div>
  `;

  bindMainMenuEvents(container, atprotoSession, callbacks);
}

function renderTrackPickerCard(
  t: TrackDefinition,
  ctx: {
    isChamp: boolean;
    selectedTrackId: string;
    saveData: SaveProgressData;
    bestRecords: Record<string, LapRecord>;
    getTrackThumbnail?: (trackId: string) => string | undefined;
  },
): string {
  const pb = ctx.bestRecords[t.id];
  const medal = ctx.saveData.trackMedals[t.id] ?? 'none';
  const unlocked =
    !ctx.isChamp ||
    ctx.saveData.unlockedTrackIds.includes(t.id) ||
    Boolean(t.isStunt) ||
    Boolean(t.isCustom);
  const selected = t.id === ctx.selectedTrackId ? 'selected' : '';
  const surf = SURFACE_META[t.surface];
  const stuntPill = t.isCustom
    ? `<span class="stunt-pill forge-pill">${t.atUri ? '🦋 PDS' : '🛠️ FORGE'}</span>`
    : t.isStunt
      ? '<span class="stunt-pill">⚡ STUNT</span>'
      : '';
  const medalTag =
    medal !== 'none'
      ? `<span class="medal-badge medal-${medal}">${medal.toUpperCase()}</span>`
      : '';
  const lockTag = !unlocked ? '<span class="lock-tag">LOCKED IN CUP</span>' : '';
  const cachedThumb = sanitizeDataImageUrl(
    ctx.getTrackThumbnail?.(t.id) ?? getCachedTrackThumbnail(t.id),
  );
  const safeSurfSlug = safeSurfaceSlug(t.surface);
  const stats = getTrackPreviewStats(t);
  const elevText = stats.elevationGainMeters >= 4 ? ` · ▲${stats.elevationGainMeters}M` : '';
  const statsLabel = `${(stats.lengthMeters / 1000).toFixed(2)} KM${elevText}`;
  const authorLine = t.authorHandle ? ` · @${escapeHtml(t.authorHandle)}` : '';
  const customActions = t.isCustom
    ? `<div class="custom-track-actions">
        <button type="button" class="btn btn-sm" data-edit-custom-track="${t.id}">🛠️ EDIT / REMIX</button>
        <button type="button" class="btn btn-sm btn-danger" data-delete-custom-track="${t.id}">DELETE</button>
      </div>`
    : '';
  const cardClasses = [
    'pick-card',
    'track-card',
    t.isStunt ? 'is-stunt-track' : '',
    t.isCustom ? 'is-custom-track' : '',
    selected,
    !unlocked ? 'is-locked' : '',
  ]
    .filter(Boolean)
    .join(' ');
  return `
    <div class="track-card-wrap">
      <button type="button" class="${cardClasses}" data-track-id="${escapeAttr(t.id)}" ${!unlocked ? 'disabled' : ''}>
        <div class="track-thumb-frame">
          <img class="track-thumb${cachedThumb ? ' is-ready' : ''}" data-track-thumb="${escapeAttr(t.id)}" width="280" height="158" alt="" decoding="async"${cachedThumb ? ` src="${escapeAttr(cachedThumb)}"` : ''} />
          <span class="surface-pill track-thumb-surface surface-${safeSurfSlug}">${escapeHtml(surf.label)}</span>
          ${stuntPill}
          <span class="track-thumb-meta">${medalTag} ${lockTag || `${t.laps} LAPS`}</span>
          <span class="track-thumb-stats">${statsLabel}</span>
        </div>
        <div class="pick-title">${escapeHtml(t.name)}</div>
        <div class="pick-sub">${escapeHtml(t.location)}${authorLine} · ${escapeHtml(t.tagline)}</div>
        <div class="pick-pb">PB: <strong>${pb ? formatLapTime(pb.lapMs) : '--:--.--'}</strong> · GOLD: <span>${formatLapTime(t.parTimesMs.gold)}</span></div>
      </button>
      ${customActions}
    </div>
  `;
}

export function renderTrackPickerDialog(
  body: HTMLElement,
  params: {
    activeMode: GameMode;
    cups: TrackCupDefinition[];
    selectedCupId: string;
    surfaceFilter: TrackSurfaceKind | 'ALL';
    tracks: TrackDefinition[];
    customTracks?: TrackDefinition[];
    communityStatus?: CommunityTrackSyncStatus;
    selectedTrackId: string;
    saveData: SaveProgressData;
    bestRecords: Record<string, LapRecord>;
    getTrackThumbnail?: (trackId: string) => string | undefined;
  },
  callbacks: {
    onSelectCup: (cupId: string) => void;
    onSelectSurfaceFilter: (filter: TrackSurfaceKind | 'ALL') => void;
    onSelectTrack: (trackId: string) => void;
    onPreviewTrack?: (trackId: string) => void;
    onOpenTrackForge?: (track?: TrackDefinition) => void;
    onDeleteCustomTrack?: (trackId: string) => void;
    onImportCustomTrack?: (raw: string) => Promise<{ ok: boolean; message: string }>;
    onSyncCommunityTracks?: () => Promise<void>;
  },
): void {
  const {
    activeMode,
    cups,
    selectedCupId,
    surfaceFilter,
    tracks,
    customTracks = [],
    communityStatus,
    selectedTrackId,
    saveData,
    bestRecords,
    getTrackThumbnail,
  } = params;
  const isChamp = activeMode === 'championship';
  const isCustomCup = surfaceFilter === 'ALL' && selectedCupId === CUSTOM_TRACK_CUP_ID;
  const activeCup = cups.find((c) => c.id === selectedCupId) ?? cups[0];

  const cupButtons = [
    ...cups.map((cup) => {
      const cTracks = tracks.filter((t) => t.cupId === cup.id);
      const unlockedInCup = cTracks.filter((t) => saveData.unlockedTrackIds.includes(t.id)).length;
      const cupUnlocked = !isChamp || unlockedInCup > 0 || Boolean(cup.isStunt);
      const cupRes = saveData.cupResults[cup.id];
      const selected = surfaceFilter === 'ALL' && cup.id === selectedCupId ? 'selected' : '';
      const shortName = CUP_SHORT_NAMES[cup.id] ?? cup.name;
      const medalDot =
        cupRes && cupRes.medal !== 'none'
          ? `<span class="cup-medal-dot medal-${cupRes.medal}" title="${cupRes.medal.toUpperCase()} CUP"></span>`
          : '';
      const countText =
        isChamp && !cup.isStunt ? `${unlockedInCup}/${cTracks.length}` : `${cTracks.length} TRK`;
      return `
        <button type="button" class="cup-pill cup-${cup.isStunt ? 'stunt' : cup.theme} ${selected} ${!cupUnlocked ? 'is-locked' : ''}" data-cup-id="${cup.id}" ${!cupUnlocked ? 'disabled' : ''}>
          <span class="cup-pill-name">${shortName}${medalDot}</span>
          <span class="cup-pill-meta">${cupUnlocked ? countText : 'LOCKED'}</span>
        </button>
      `;
    }),
    `<button type="button" class="cup-pill cup-forge ${isCustomCup ? 'selected' : ''}" data-cup-id="${CUSTOM_TRACK_CUP_ID}">
      <span class="cup-pill-name">${CUP_SHORT_NAMES[CUSTOM_TRACK_CUP_ID]}</span>
      <span class="cup-pill-meta">${customTracks.length} TRK</span>
    </button>`,
  ].join('');

  const surfaceFilters: Array<{ id: TrackSurfaceKind | 'ALL'; label: string }> = [
    { id: 'ALL', label: 'BY CUP' },
    { id: 'asphalt', label: 'ASPHALT' },
    { id: 'gravel', label: 'GRAVEL · DIRT' },
    { id: 'ice', label: 'SNOW · ICE' },
    { id: 'mixed', label: 'MIXED RALLY' },
  ];

  const allPool = [...tracks, ...customTracks];
  const visibleTracks = isCustomCup
    ? customTracks
    : surfaceFilter === 'ALL'
      ? tracks.filter((t) => t.cupId === activeCup.id)
      : allPool.filter((t) => t.surface === surfaceFilter);

  const trackCards =
    visibleTracks.length === 0 && isCustomCup
      ? `<div class="forge-empty-state">
          <p><strong>No custom tracks yet!</strong> Sculpt your own 360° loops, drawbridges, and chasm leaps in Track Forge, paste a <code>BSCT1:</code> / <code>at://</code> track link above, or sync Bluesky community tracks.</p>
          <button type="button" class="btn btn-primary" data-picker-open-forge>🛠️ LAUNCH TRACK FORGE</button>
        </div>`
      : visibleTracks
          .map((t) =>
            renderTrackPickerCard(t, {
              isChamp,
              selectedTrackId,
              saveData,
              bestRecords,
              getTrackThumbnail,
            }),
          )
          .join('');

  const communityBarHtml = isCustomCup
    ? `<div class="forge-community-bar">
        <div class="forge-community-top">
          <button type="button" class="btn btn-primary btn-sm" data-picker-open-forge>+ FORGE NEW TRACK</button>
          <button type="button" class="btn btn-bsky btn-sm" data-sync-community-tracks ${communityStatus?.syncing ? 'disabled' : ''}>
            ${communityStatus?.syncing ? 'SYNCING BLUESKY…' : '🦋 SYNC COMMUNITY PDS'}
          </button>
          <span class="forge-sync-meta">${
            communityStatus?.lastSyncMs
              ? `${communityStatus.communityCount} PDS tracks · ${communityStatus.discoveredAuthors} creators`
              : '100% client-side ATProto Relay discovery'
          }</span>
        </div>
        <div class="forge-import-row">
          <input type="text" class="arcade-input" placeholder="Paste BSCT1:... code, at://... URI, or #track=... link" data-import-track-input />
          <button type="button" class="btn btn-sm" data-import-track-btn>IMPORT</button>
        </div>
        <div class="forge-import-status" data-import-track-status></div>
      </div>`
    : '';

  body.innerHTML = `
    <div class="picker-toolbar">
      <div class="class-pills">
        ${surfaceFilters
          .map(
            (sf) =>
              `<button type="button" class="filter-chip ${surfaceFilter === sf.id ? 'active' : ''}" data-surface-filter="${sf.id}">${sf.label}</button>`,
          )
          .join('')}
      </div>
      <span class="roster-count">${visibleTracks.length} CIRCUITS</span>
    </div>
    <div class="cup-strip" role="tablist" aria-label="Regional & Community Cups">${cupButtons}</div>
    ${communityBarHtml}
    <div class="picker-grid track-picker-grid">${trackCards}</div>
  `;

  body.querySelectorAll<HTMLButtonElement>('[data-surface-filter]').forEach((btn) => {
    btn.addEventListener('click', () =>
      callbacks.onSelectSurfaceFilter(btn.dataset.surfaceFilter as TrackSurfaceKind | 'ALL'),
    );
  });
  body.querySelectorAll<HTMLButtonElement>('[data-cup-id]').forEach((btn) => {
    btn.addEventListener('click', () => callbacks.onSelectCup(btn.dataset.cupId!));
  });
  body.querySelectorAll<HTMLButtonElement>('[data-track-id]').forEach((btn) => {
    const id = btn.dataset.trackId!;
    btn.addEventListener('click', () => callbacks.onSelectTrack(id));
    if (callbacks.onPreviewTrack) {
      btn.addEventListener('mouseenter', () => callbacks.onPreviewTrack?.(id));
      btn.addEventListener('focus', () => callbacks.onPreviewTrack?.(id));
    }
  });
  body.querySelectorAll<HTMLButtonElement>('[data-picker-open-forge]').forEach((btn) => {
    btn.addEventListener('click', () => callbacks.onOpenTrackForge?.());
  });
  body.querySelectorAll<HTMLButtonElement>('[data-edit-custom-track]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const id = btn.dataset.editCustomTrack!;
      const tr = customTracks.find((t) => t.id === id);
      if (tr) callbacks.onOpenTrackForge?.(tr);
    });
  });
  body.querySelectorAll<HTMLButtonElement>('[data-delete-custom-track]').forEach((btn) => {
    btn.addEventListener('click', () =>
      callbacks.onDeleteCustomTrack?.(btn.dataset.deleteCustomTrack!),
    );
  });
  body.querySelector('[data-sync-community-tracks]')?.addEventListener('click', () => {
    void callbacks.onSyncCommunityTracks?.();
  });
  const impBtn = body.querySelector<HTMLButtonElement>('[data-import-track-btn]');
  const impInp = body.querySelector<HTMLInputElement>('[data-import-track-input]');
  const impSt = body.querySelector<HTMLElement>('[data-import-track-status]');
  if (impBtn && impInp && impSt && callbacks.onImportCustomTrack) {
    impBtn.addEventListener('click', async () => {
      const raw = impInp.value.trim();
      if (!raw) {
        impSt.textContent = 'Paste a BSCT1:... code, at://... URI, or #track=... link first.';
        impSt.dataset.state = 'err';
        return;
      }
      impBtn.disabled = true;
      impSt.textContent = 'Importing & validating track geometry…';
      impSt.dataset.state = 'ok';
      const res = await callbacks.onImportCustomTrack!(raw);
      impBtn.disabled = false;
      impSt.textContent = res.message;
      impSt.dataset.state = res.ok ? 'ok' : 'err';
      if (res.ok) impInp.value = '';
    });
  }
}

export function renderCarPickerDialog(
  body: HTMLElement,
  params: {
    activeMode: GameMode;
    allCars: CarSpec[];
    progressCars: CarSpec[];
    carClassFilter: CarClass | 'ALL';
    activeRaceCc: RaceCc;
    selectedCarId: string;
    activeTrack: TrackDefinition;
    speedUnit: 'kmh' | 'mph';
    saveData: SaveProgressData;
    getCarThumbnail?: (carId: string) => string | undefined;
  },
  callbacks: {
    onSelectCarClassFilter: (filter: CarClass | 'ALL') => void;
    onSelectCar: (carId: string) => void;
    onPreviewCar?: (carId: string) => void;
  },
): void {
  const {
    activeMode,
    allCars,
    progressCars,
    carClassFilter,
    activeRaceCc,
    selectedCarId,
    activeTrack,
    speedUnit,
    saveData,
    getCarThumbnail,
  } = params;
  const isChamp = activeMode === 'championship';
  const baseRoster = progressCars;
  const styleOrder: Record<CarClass, number> = { A: 0, C: 1, B: 2, D: 3 };
  const visibleCars = (
    carClassFilter === 'ALL'
      ? [...baseRoster]
      : baseRoster.filter((c) => c.carClass === carClassFilter)
  ).sort((a, b) => styleOrder[a.carClass] - styleOrder[b.carClass]);

  const surf = SURFACE_META[activeTrack.surface];
  const ccMeta = RACE_CC_META[sanitizeRaceCc(activeRaceCc)];
  const unitTag = speedUnit === 'mph' ? 'MPH' : 'KM/H';

  const carCards = visibleCars
    .map((c) => {
      const unlocked = !isChamp || saveData.unlockedCarIds.includes(c.id);
      const selected = c.id === selectedCarId ? 'selected' : '';
      const tier = CLASS_TIER_META[c.carClass];
      const scaled = applyRaceCcToSpec(c, activeRaceCc);
      const topSpd = Math.round(scaled.topSpeed * (speedUnit === 'mph' ? 2.23694 : 3.6));
      const cachedThumb = sanitizeDataImageUrl(getCarThumbnail?.(c.id));
      return `
        <button type="button" class="pick-card car-card ${selected} ${!unlocked ? 'is-locked' : ''}" data-car-id="${escapeAttr(c.id)}" ${!unlocked ? 'disabled' : ''}>
          <div class="car-thumb-frame">
            <img class="car-thumb${cachedThumb ? ' is-ready' : ''}" data-car-thumb="${escapeAttr(c.id)}" width="280" height="158" alt="" decoding="async"${cachedThumb ? ` src="${escapeAttr(cachedThumb)}"` : ''} />
            <span class="car-swatch car-thumb-swatch" style="background:${escapeAttr(c.primaryColor)};border-color:${escapeAttr(c.accentColor)}"></span>
            <span class="tier-pill car-thumb-tier tier-${escapeAttr(c.carClass.toLowerCase())}">${!unlocked ? 'TOP-3 UNLOCK' : escapeHtml(tier.label)}</span>
          </div>
          <div class="pick-title">${escapeHtml(c.name)}</div>
          <div class="pick-sub">
            ${c.traitBadge ? `<span class="trait-pill">${escapeHtml(c.traitBadge)}</span> ` : ''}~${topSpd} ${unitTag} @ ${escapeHtml(ccMeta.shortLabel)}
          </div>
          <div class="stat-bars">
            <div><span>SPD</span><i style="width:${clampPct(c.ratings.speed)}%"></i></div>
            <div><span>ACC</span><i style="width:${clampPct(c.ratings.accel)}%"></i></div>
            <div><span>HND</span><i style="width:${clampPct(c.ratings.handling)}%"></i></div>
            <div><span>DRF</span><i style="width:${clampPct(c.ratings.drift)}%"></i></div>
            <div><span>OFF</span><i class="bar-offroad" style="width:${clampPct(offroadRating(c))}%"></i></div>
          </div>
        </button>
      `;
    })
    .join('');

  const activeSurfaceSlug = safeSurfaceSlug(activeTrack.surface);
  body.innerHTML = `
    <div class="picker-surface-note">
      <span class="surface-pill surface-${activeSurfaceSlug}">${escapeHtml(surf.label)}</span>
      <span data-picker-track-note></span>
    </div>
    <div class="picker-toolbar">
      <div class="class-pills">
        ${(['ALL', 'A', 'C', 'B', 'D'] as const)
          .map((cls) => {
            const label = cls === 'ALL' ? `ALL ${allCars.length}` : CLASS_TIER_META[cls].label;
            return `<button type="button" class="filter-chip ${carClassFilter === cls ? 'active' : ''}" data-class-filter="${cls}">${label}</button>`;
          })
          .join('')}
      </div>
      ${
        isChamp
          ? `<span class="roster-count">${saveData.unlockedCarIds.filter((id) => progressCars.some((c) => c.id === id)).length}/${progressCars.length} UNLOCKED · ${ccMeta.shortLabel}</span>`
          : `<span class="roster-count">${allCars.length} FLAGSHIP · BALANCED @ ${ccMeta.shortLabel}</span>`
      }
    </div>
    <div class="picker-grid car-picker-grid">${carCards}</div>
  `;
  const noteEl = body.querySelector<HTMLElement>('[data-picker-track-note]');
  if (noteEl) {
    noteEl.textContent = `${activeTrack.name} — ${surf.tip}`;
  }

  body.querySelectorAll<HTMLButtonElement>('[data-class-filter]').forEach((btn) => {
    btn.addEventListener('click', () =>
      callbacks.onSelectCarClassFilter(btn.dataset.classFilter as CarClass | 'ALL'),
    );
  });
  body.querySelectorAll<HTMLButtonElement>('[data-car-id]').forEach((btn) => {
    const carId = btn.dataset.carId!;
    btn.addEventListener('click', () => callbacks.onSelectCar(carId));
    if (!btn.disabled && callbacks.onPreviewCar) {
      btn.addEventListener('pointerenter', () => callbacks.onPreviewCar?.(carId));
      btn.addEventListener('focus', () => callbacks.onPreviewCar?.(carId));
    }
  });
}

export function renderP2PLobbyDialog(
  body: HTMLElement,
  params: {
    snapshot: P2PSessionSnapshot;
    tracks: TrackDefinition[];
    cars: CarSpec[];
    atprotoSession: AtprotoSessionInfo | null;
    localCarId: string;
  },
  callbacks: {
    onCreateManualSlot: () => Promise<void>;
    onAcceptManualAnswer: (code: string) => Promise<{ ok: boolean; message: string }>;
    onPostInviteToBluesky: (
      inviteUrl: string,
    ) => Promise<{ ok: boolean; message: string; bskyUrl?: string }>;
    onChangeLocalCar: (carId: string) => void;
    onChangeNoContact: (noContact: boolean) => void;
    onToggleReady: () => void;
    onStartLiveRace: () => void;
    onLeaveLobby: () => Promise<void>;
  },
): void {
  const { snapshot, tracks, cars, atprotoSession, localCarId } = params;
  const track = tracks.find((t) => t.id === snapshot.config.trackId) ?? tracks[0];
  const carName = (id: string) => cars.find((c) => c.id === id)?.name ?? id;
  const isHost = snapshot.role === 'host';
  const isGuest = snapshot.role === 'guest';
  const connectedOthers = snapshot.connectedPeerCount;

  const carOptions = (['A', 'C', 'B', 'D'] as const)
    .map((cls) => {
      const grp = cars.filter((c) => c.carClass === cls);
      return `<optgroup label="${CLASS_TIER_META[cls].label}">${grp
        .map(
          (c) =>
            `<option value="${escapeAttr(c.id)}" ${c.id === localCarId ? 'selected' : ''}>${escapeHtml(c.name)}</option>`,
        )
        .join('')}</optgroup>`;
    })
    .join('');

  const peerRows = snapshot.peers
    .map((p) => {
      const isMe = p.slot === snapshot.localSlot;
      const handleLabel = p.did && !p.handle.startsWith('@') ? `@${p.handle}` : p.handle;
      const peerAvatar = sanitizeBskyAvatarUrl(p.avatar);
      return `
        <tr class="${isMe ? 'is-player' : ''}">
          <th>P${p.slot + 1}</th>
          <td>
            <span class="lb-driver">
              ${peerAvatar ? `<img class="lb-avatar" src="${escapeAttr(peerAvatar)}" alt="" />` : ''}
              <span>${escapeHtml(handleLabel)}</span>
              ${p.isHost ? '<span class="pds-badge">HOST</span>' : ''}
              ${isMe ? '<span class="pill">YOU</span>' : ''}
            </span>
          </td>
          <td>${escapeHtml(carName(p.carId))}</td>
          <td class="mono" data-peer-rtt="${p.slot}">${p.isHost && isMe ? 'LOCAL' : p.connected ? `${p.rttMs || 1} ms` : '...'}</td>
          <td><span class="pill ${p.connected && p.ready ? 'pill-live' : ''}">${p.connected ? (p.ready ? 'READY' : 'WAIT') : 'LINKING'}</span></td>
        </tr>`;
    })
    .join('');

  const hostAtprotoBox =
    isHost && snapshot.lobbyUri && snapshot.inviteUrl
      ? `
        <div class="ghost-section">
          <div class="ghost-label">1-CLICK ATPROTO LIVE INVITE LINK (ZERO SERVER · JETSTREAM)</div>
          <div class="copy-row">
            <input id="p2p-atproto-url" type="text" readonly value="${escapeAttr(snapshot.inviteUrl)}" aria-label="Live race invite link" />
            <span class="copy">
              <button type="button" class="btn copy-button" command="--copy" commandfor="p2p-atproto-url">COPY LINK</button>
              <span class="tip" role="status"></span>
            </span>
          </div>
          <div class="challenge-row">
            <button type="button" class="btn btn-bsky" data-p2p-post-invite>
              ${atprotoSession ? 'POST LIVE INVITE TO BLUESKY' : 'COMPOSE INVITE ON BLUESKY'}
            </button>
            <span class="import-feedback" role="status" data-p2p-post-status></span>
          </div>
        </div>
      `
      : '';

  const hostManualBox = isHost
    ? `
      <div class="ghost-section">
        <div class="ghost-toolbar">
          <span class="ghost-label">DIRECT INVITE CODE (WORKS WITHOUT BLUESKY LOGIN)</span>
          <button type="button" class="hud-chip-btn" data-p2p-gen-offer>
            ${snapshot.manualOfferCode ? 'REGENERATE OFFER' : '+ GENERATE BSCR1 CODE'}
          </button>
        </div>
        ${
          snapshot.manualOfferCode
            ? `
          <div class="copy-row">
            <input id="p2p-offer-code" type="text" readonly value="${escapeAttr(snapshot.manualOfferCode)}" aria-label="Host WebRTC Offer Code" />
            <span class="copy">
              <button type="button" class="btn copy-button" command="--copy" commandfor="p2p-offer-code">COPY OFFER</button>
              <span class="tip" role="status"></span>
            </span>
          </div>
          <div class="import-row">
            <input type="text" placeholder="Paste friend's BSCA1:... Answer code here" data-p2p-answer-input autocomplete="off" data-bwignore="true" />
            <button type="button" class="btn btn-primary" data-p2p-accept-answer>CONNECT</button>
          </div>
          <div class="import-feedback" role="status" data-p2p-answer-status></div>
        `
            : ''
        }
      </div>
    `
    : '';

  const guestManualAnswerBox =
    isGuest && snapshot.manualAnswerCode && connectedOthers === 0
      ? `
        <div class="ghost-section">
          <div class="ghost-label">SEND THIS ANSWER CODE BACK TO THE HOST TO OPEN WEBRTC</div>
          <div class="copy-row">
            <input id="p2p-guest-answer" type="text" readonly value="${escapeAttr(snapshot.manualAnswerCode)}" aria-label="Guest WebRTC Answer Code" />
            <span class="copy">
              <button type="button" class="btn copy-button" command="--copy" commandfor="p2p-guest-answer">COPY ANSWER</button>
              <span class="tip" role="status"></span>
            </span>
          </div>
        </div>
      `
      : '';

  body.innerHTML = `
    <div class="p2p-room-head">
      <div>
        <strong>ROOM ${escapeHtml(snapshot.roomId || '---')}</strong>
        <span class="pill">${isHost ? 'HOST' : isGuest ? 'GUEST' : 'IDLE'}</span>
        <span class="pill ${connectedOthers > 0 ? 'pill-live' : ''}">${connectedOthers > 0 ? `P2P CONNECTED · ${snapshot.averageRttMs || 1}ms RTT` : 'AWAITING PEERS'}</span>
      </div>
      <div class="p2p-room-meta">
        <span>${escapeHtml(track.name)} · ${RACE_CC_META[sanitizeRaceCc(snapshot.config.raceCc)].shortLabel} · ${snapshot.config.laps} LAPS · ${snapshot.config.aiCount > 0 ? `+${snapshot.config.aiCount} AI` : 'HUMANS ONLY'} · ${snapshot.config.noContact ? 'GHOST (NO CONTACT)' : 'FULL CONTACT'}</span>
        ${
          isHost
            ? `<button type="button" class="hud-chip-btn" data-p2p-toggle-contact>
                ${snapshot.config.noContact ? 'MODE: GHOST (NO CONTACT)' : 'MODE: FULL CONTACT'}
              </button>`
            : ''
        }
      </div>
    </div>

    <div class="lb-publish-notice" data-kind="${snapshot.iceWarning ? 'err' : connectedOthers > 0 ? 'ok' : 'info'}" role="status">
      ${escapeHtml(snapshot.iceWarning ?? snapshot.signalingState)}
    </div>

    ${hostAtprotoBox}
    ${hostManualBox}
    ${guestManualAnswerBox}

    <div class="ghost-section">
      <div class="ghost-toolbar">
        <span class="ghost-label">LIVE GRID ROSTER (${snapshot.peers.length}/${snapshot.config.maxPlayers})</span>
        <label class="p2p-car-inline">
          <span>MY CAR</span>
          <select data-p2p-my-car>${carOptions}</select>
        </label>
      </div>
      <div tabindex="0" role="region" aria-label="P2P Lobby Drivers" class="table-wrapper compact-table">
        <table class="lb-table">
          <thead>
            <tr><th>SLOT</th><th>DRIVER</th><th>MACHINE</th><th>PING</th><th>STATUS</th></tr>
          </thead>
          <tbody>${peerRows}</tbody>
        </table>
      </div>
    </div>

    <div class="p2p-footer-actions">
      ${
        isHost
          ? `<button type="button" class="btn btn-primary" data-p2p-start-race ${connectedOthers === 0 ? 'disabled' : ''}>
              ${connectedOthers > 0 ? `START LIVE RACE (${connectedOthers + 1} DRIVERS)` : 'WAITING FOR AN OPPONENT TO CONNECT...'}
            </button>`
          : `<button type="button" class="btn btn-primary" data-p2p-toggle-ready>TOGGLE READY</button>`
      }
      <button type="button" class="btn btn-danger" data-p2p-leave>LEAVE LOBBY</button>
    </div>
  `;

  body.querySelector<HTMLSelectElement>('[data-p2p-my-car]')?.addEventListener('change', (e) => {
    callbacks.onChangeLocalCar((e.target as HTMLSelectElement).value);
  });
  body
    .querySelector<HTMLButtonElement>('[data-p2p-toggle-contact]')
    ?.addEventListener('click', () => {
      callbacks.onChangeNoContact(!snapshot.config.noContact);
    });

  body.querySelector<HTMLButtonElement>('[data-p2p-gen-offer]')?.addEventListener('click', () => {
    void callbacks.onCreateManualSlot();
  });

  const ansBtn = body.querySelector<HTMLButtonElement>('[data-p2p-accept-answer]');
  const ansInput = body.querySelector<HTMLInputElement>('[data-p2p-answer-input]');
  const ansStatus = body.querySelector<HTMLElement>('[data-p2p-answer-status]');
  if (ansBtn && ansInput && ansStatus) {
    ansBtn.addEventListener('click', async () => {
      const code = ansInput.value.trim();
      if (!code) {
        ansStatus.textContent = 'Paste your friend’s BSCA1:... Answer code first.';
        ansStatus.dataset.state = 'err';
        return;
      }
      ansBtn.disabled = true;
      ansStatus.textContent = 'Completing WebRTC handshake...';
      ansStatus.dataset.state = 'ok';
      const res = await callbacks.onAcceptManualAnswer(code);
      ansBtn.disabled = false;
      ansStatus.textContent = res.message;
      ansStatus.dataset.state = res.ok ? 'ok' : 'err';
      if (res.ok) ansInput.value = '';
    });
  }

  body
    .querySelector<HTMLButtonElement>('[data-p2p-post-invite]')
    ?.addEventListener('click', async () => {
      const postStatus = body.querySelector<HTMLElement>('[data-p2p-post-status]')!;
      if (!snapshot.inviteUrl) return;
      if (!atprotoSession) {
        const { text } = buildBlueskyRaceInvitePost({
          trackName: track.name,
          laps: snapshot.config.laps,
          inviteUrl: snapshot.inviteUrl,
        });
        window.open(buildBlueskyIntentUrl(text), '_blank', 'noopener,noreferrer');
        postStatus.textContent = 'Opened Bluesky post composer!';
        postStatus.dataset.state = 'ok';
        return;
      }
      postStatus.textContent = 'Posting live race invite to Bluesky...';
      postStatus.dataset.state = 'ok';
      const res = await callbacks.onPostInviteToBluesky(snapshot.inviteUrl);
      if (res.ok && res.bskyUrl) {
        setPostedLinkStatus(postStatus, res.bskyUrl);
      } else {
        postStatus.textContent = res.message;
        postStatus.dataset.state = res.ok ? 'ok' : 'err';
      }
    });

  body
    .querySelector('[data-p2p-start-race]')
    ?.addEventListener('click', () => callbacks.onStartLiveRace());
  body
    .querySelector('[data-p2p-toggle-ready]')
    ?.addEventListener('click', () => callbacks.onToggleReady());
  body
    .querySelector('[data-p2p-leave]')
    ?.addEventListener('click', () => void callbacks.onLeaveLobby());
}

export function renderAuthDialog(
  body: HTMLElement,
  params: {
    session: AtprotoSessionInfo | null;
    oauthAvail: { ok: boolean; mode: 'https' | 'loopback' | 'unsupported'; reason?: string };
    autoPublishLaps: boolean;
  },
  callbacks: {
    onOAuthSignIn: (handle: string) => Promise<void>;
    onAppPassSignIn: (handle: string, appPassword: string, remember: boolean) => Promise<void>;
    onSignOut: () => Promise<void>;
    onToggleAutoPublish: (val: boolean) => void;
  },
): void {
  const { session, oauthAvail, autoPublishLaps } = params;

  if (session) {
    const safeAvatar = sanitizeBskyAvatarUrl(session.avatar);
    body.innerHTML = `
      <div class="auth-profile-card">
        ${safeAvatar ? `<img class="auth-avatar-lg" src="${escapeAttr(safeAvatar)}" alt="" />` : '<div class="auth-avatar-fallback">@</div>'}
        <div class="auth-profile-meta">
          <div class="auth-display">${escapeHtml(session.displayName || session.handle)}</div>
          <div class="auth-handle">@${escapeHtml(session.handle)}</div>
          <div class="auth-pds">PDS: <code>${escapeHtml(session.pdsUrl)}</code> · <span class="pill">${session.authMethod === 'oauth' ? 'OAUTH 2.1 DPOP' : 'DIRECT PDS'}</span></div>
        </div>
      </div>

      <div class="setting-row">
        <label for="auth-auto-pub">Auto-Publish Time Attack PBs to PDS &amp; Global Board</label>
        <input id="auth-auto-pub" type="checkbox" ${autoPublishLaps ? 'checked' : ''} />
      </div>

      <p class="auth-note">
        100% client-side with zero backend server! Your lap records &amp; 20 Hz ghosts live directly inside your own
        ATProto PDS repository (<code>com.mike10010100.blueskycircuit.lap</code>), discovered directly via Bluesky's public Relay &amp; Jetstream.
      </p>

      <button type="button" class="btn btn-danger" data-auth-signout>SIGN OUT</button>
    `;

    body.querySelector<HTMLInputElement>('#auth-auto-pub')!.addEventListener('change', (e) => {
      callbacks.onToggleAutoPublish((e.target as HTMLInputElement).checked);
    });
    body.querySelector<HTMLButtonElement>('[data-auth-signout]')!.addEventListener('click', () => {
      void callbacks.onSignOut();
    });
    return;
  }

  body.innerHTML = `
    <p class="auth-note">
      100% client-side — zero game server required! Sign in with your Bluesky / ATProto handle to store lap times &amp; 20 Hz ghosts
      in your own PDS, race the global &amp; following leaderboards, and post playable Bluesky ghost challenges.
    </p>

    <div class="auth-section">
      <label class="ghost-label" for="auth-handle">BLUESKY HANDLE OR CUSTOM DOMAIN</label>
      <input id="auth-handle" type="text" placeholder="alice.bsky.social or mike10010100.com" autocomplete="off" spellcheck="false" autocapitalize="none" data-bwignore="true" data-1p-ignore="true" data-lpignore="true" data-auth-handle />
      <button type="button" class="btn btn-bsky" data-auth-oauth ${!oauthAvail.ok ? 'disabled' : ''}>
        SIGN IN WITH BLUESKY (OAUTH 2.1 + DPOP)
      </button>
      ${
        !oauthAvail.ok
          ? `<div class="auth-hint">${escapeHtml(oauthAvail.reason ?? '')}</div>`
          : `<div class="auth-hint">Zero-custody OAuth 2.1 (${oauthAvail.mode === 'loopback' ? '127.0.0.1 loopback' : 'HTTPS'}) — DPoP keys stay in your browser.</div>`
      }
    </div>

    <details class="auth-fallback" data-auth-fallback ${!oauthAvail.ok ? 'open' : ''}>
      <summary>Direct PDS Sign-In (App Password — LAN / Custom PDS)</summary>
      <div class="auth-fallback-body" data-auth-fallback-body></div>
    </details>

    <div class="import-feedback" role="status" data-auth-status></div>
  `;

  const handleInput = body.querySelector<HTMLInputElement>('[data-auth-handle]')!;
  const statusEl = body.querySelector<HTMLElement>('[data-auth-status]')!;
  const fallbackDetails = body.querySelector<HTMLDetailsElement>('[data-auth-fallback]')!;
  const fallbackBody = body.querySelector<HTMLElement>('[data-auth-fallback-body]')!;

  const mountFallbackFields = () => {
    if (fallbackBody.childElementCount > 0) return;
    fallbackBody.innerHTML = `
      <p class="auth-hint">
        Connects straight from your browser to your resolved PDS (zero server custody). Create a revocable App Password at
        <a href="https://bsky.app/settings/app-passwords" target="_blank" rel="noopener noreferrer">bsky.app/settings/app-passwords</a>.
      </p>
      <input type="password" placeholder="xxxx-xxxx-xxxx-xxxx (App Password)" autocomplete="off" data-bwignore="true" data-1p-ignore="true" data-lpignore="true" data-auth-apppass />
      <label class="auth-remember">
        <input type="checkbox" checked data-auth-remember />
        <span>Remember PDS session on this browser</span>
      </label>
      <button type="button" class="btn btn-primary" data-auth-apppass-btn>SIGN IN DIRECT TO MY PDS</button>
    `;
    fallbackBody
      .querySelector<HTMLButtonElement>('[data-auth-apppass-btn]')
      ?.addEventListener('click', async () => {
        const h = handleInput.value.trim();
        const pass = fallbackBody
          .querySelector<HTMLInputElement>('[data-auth-apppass]')!
          .value.trim();
        const remember =
          fallbackBody.querySelector<HTMLInputElement>('[data-auth-remember]')!.checked;
        if (!h || !pass) {
          statusEl.textContent = 'Enter both your Bluesky handle and an App Password.';
          statusEl.dataset.state = 'err';
          return;
        }
        statusEl.textContent = 'Resolving your PDS & signing in...';
        statusEl.dataset.state = 'ok';
        try {
          await callbacks.onAppPassSignIn(h, pass, remember);
        } catch (err) {
          statusEl.textContent = err instanceof Error ? err.message : 'PDS sign-in failed';
          statusEl.dataset.state = 'err';
        }
      });
  };

  if (fallbackDetails.open) mountFallbackFields();
  fallbackDetails.addEventListener('toggle', () => {
    if (fallbackDetails.open) {
      mountFallbackFields();
    } else {
      fallbackBody.innerHTML = '';
    }
  });

  body
    .querySelector<HTMLButtonElement>('[data-auth-oauth]')
    ?.addEventListener('click', async () => {
      const h = handleInput.value.trim();
      if (!h) {
        statusEl.textContent = 'Enter your Bluesky handle first.';
        statusEl.dataset.state = 'err';
        return;
      }
      statusEl.textContent = 'Redirecting to your ATProto authorization server...';
      statusEl.dataset.state = 'ok';
      try {
        await callbacks.onOAuthSignIn(h);
      } catch (err) {
        statusEl.textContent = err instanceof Error ? err.message : 'OAuth sign-in failed';
        statusEl.dataset.state = 'err';
      }
    });
}

function getDualSenseSettingsBadge(dsStatus: DualSenseStatus, dsShort: string): string {
  if (!dsStatus.webHidSupported) return 'CHROME / EDGE DESKTOP REQUIRED';
  if (dsStatus.connected) return `ACTIVE · ${dsShort}`;
  if (dsStatus.dualsenseGamepadDetected) return 'DUALSENSE DETECTED';
  return 'USB / BLUETOOTH WEBHID';
}

function renderDualSenseSettingsSection(
  settings: GameSettings,
  dualsense?: {
    status: DualSenseStatus;
    onConnect: () => void;
    onTest: () => void;
    onOpenControls?: () => void;
  },
): string {
  const dsStatus = dualsense?.status;
  if (!dsStatus) return '';
  const triggerPct = Math.round((settings.triggerResistanceIntensity ?? 0.55) * 100);
  const dsShort = getDualSenseTransportShort(dsStatus);
  const dsBadgeText = getDualSenseSettingsBadge(dsStatus, dsShort);
  const triggerLabel = triggerPct === 0 ? 'OFF' : `${triggerPct}%`;
  const testBtn = dsStatus.connected
    ? '<button type="button" id="btn-test-dualsense" class="btn btn-small">TEST FEEL</button>'
    : '';
  const controlsBtn = dualsense.onOpenControls
    ? '<button type="button" id="btn-open-controls-from-settings" class="btn btn-small">REMAP &amp; HAPTICS LAB</button>'
    : '';
  const errHtml = dsStatus.lastError
    ? `<div class="setting-hint setting-hint-err" role="status">${escapeHtml(dsStatus.lastError)}</div>`
    : '';

  return `<div class="setting-row setting-row-stack">
      <div class="setting-row-head">
        <label>PS5 Adaptive Triggers &amp; VCA Haptics</label>
        <span class="ds-pill ${dsStatus.connected ? 'ds-pill-on' : ''}">${escapeHtml(dsBadgeText)}</span>
      </div>
      <div class="setting-row">
        <label for="set-trigger-str">Trigger Resistance Strength (<span data-trigger-pct>${triggerLabel}</span>)</label>
        <input id="set-trigger-str" type="range" min="0" max="1" step="0.05" value="${settings.triggerResistanceIntensity ?? 0.55}" />
      </div>
      <div class="setting-sub-actions">
        <button type="button" id="btn-connect-dualsense" class="btn btn-small ${dsStatus.connected ? 'btn-dualsense active' : 'btn-primary'}" ${dsStatus.webHidSupported ? '' : 'disabled'}>
          ${dsStatus.connected ? `RECONNECT (${dsShort})` : 'ENABLE PS5 ADAPTIVE TRIGGERS'}
        </button>
        ${testBtn}
        ${controlsBtn}
      </div>
      ${errHtml}
      <div class="setting-hint">Gamepad: Stick/D-Pad Steer · R2 Gas · L2/□ Brake · L1/✕/○ Drift · △ Cam · Options / Touchpad Pause</div>
    </div>`;
}

function bindSettingsFormEvents(
  body: HTMLElement,
  onChange: (patch: Partial<GameSettings>) => void,
  dualsense?: {
    status: DualSenseStatus;
    onConnect: () => void;
    onTest: () => void;
    onOpenControls?: () => void;
  },
): void {
  body.querySelector<HTMLInputElement>('#set-tag')!.addEventListener('change', (e) => {
    const val = (e.target as HTMLInputElement).value.trim().toUpperCase() || 'YOU';
    onChange({ playerTag: val.slice(0, 12) });
  });
  body.querySelector<HTMLInputElement>('#set-retro')!.addEventListener('change', (e) => {
    onChange({ retroFilter: (e.target as HTMLInputElement).checked });
  });
  body.querySelector<HTMLSelectElement>('#set-aspect')!.addEventListener('change', (e) => {
    onChange({ aspectPreset: (e.target as HTMLSelectElement).value as AspectPreset });
  });
  body.querySelector<HTMLSelectElement>('#set-cam')!.addEventListener('change', (e) => {
    onChange({ cameraMode: (e.target as HTMLSelectElement).value as CameraMode });
  });
  body.querySelector<HTMLInputElement>('#set-manual')!.addEventListener('change', (e) => {
    onChange({ manualTransmission: (e.target as HTMLInputElement).checked });
  });
  body.querySelector<HTMLSelectElement>('#set-unit')!.addEventListener('change', (e) => {
    onChange({ speedUnit: (e.target as HTMLSelectElement).value as 'kmh' | 'mph' });
  });
  body.querySelector<HTMLInputElement>('#set-shake')!.addEventListener('change', (e) => {
    onChange({ cameraShake: (e.target as HTMLInputElement).checked });
  });
  body.querySelector<HTMLInputElement>('#set-haptics')!.addEventListener('change', (e) => {
    onChange({ hapticsEnabled: (e.target as HTMLInputElement).checked });
  });
  const pctSpan = body.querySelector<HTMLElement>('[data-haptics-pct]')!;
  body.querySelector<HTMLInputElement>('#set-haptics-str')!.addEventListener('input', (e) => {
    const val = Number((e.target as HTMLInputElement).value);
    pctSpan.textContent = `${Math.round(val * 100)}%`;
    onChange({ hapticsIntensity: val });
  });
  const trigPctSpan = body.querySelector<HTMLElement>('[data-trigger-pct]');
  body.querySelector<HTMLInputElement>('#set-trigger-str')?.addEventListener('input', (e) => {
    const val = Number((e.target as HTMLInputElement).value);
    if (trigPctSpan) {
      const pct = Math.round(val * 100);
      trigPctSpan.textContent = pct === 0 ? 'OFF' : `${pct}%`;
    }
    onChange({ triggerResistanceIntensity: val });
  });
  body.querySelector<HTMLButtonElement>('#btn-connect-dualsense')?.addEventListener('click', () => {
    dualsense?.onConnect();
  });
  body.querySelector<HTMLButtonElement>('#btn-test-dualsense')?.addEventListener('click', () => {
    dualsense?.onTest();
  });
  body
    .querySelector<HTMLButtonElement>('#btn-open-controls-from-settings')
    ?.addEventListener('click', () => {
      dualsense?.onOpenControls?.();
    });
  body.querySelector<HTMLSelectElement>('#set-touch')!.addEventListener('change', (e) => {
    onChange({ touchControls: (e.target as HTMLSelectElement).value as 'auto' | 'on' | 'off' });
  });
  body.querySelector<HTMLInputElement>('#set-autopub')!.addEventListener('change', (e) => {
    onChange({ autoPublishLaps: (e.target as HTMLInputElement).checked });
  });
  body.querySelector<HTMLInputElement>('#set-relay')!.addEventListener('change', (e) => {
    onChange({
      atprotoRelayUrl:
        (e.target as HTMLInputElement).value.trim() || 'https://relay1.us-east.bsky.network',
    });
  });
  body.querySelector<HTMLInputElement>('#set-referee')!.addEventListener('change', (e) => {
    onChange({ refereeUrl: (e.target as HTMLInputElement).value.trim() });
  });
  body.querySelector<HTMLInputElement>('#set-vr-lock')!.addEventListener('change', (e) => {
    onChange({ vrHorizonLock: (e.target as HTMLInputElement).checked });
  });
  body.querySelector<HTMLInputElement>('#set-sfx')!.addEventListener('input', (e) => {
    onChange({ sfxVolume: Number((e.target as HTMLInputElement).value) });
  });
  body.querySelector<HTMLInputElement>('#set-music')!.addEventListener('input', (e) => {
    onChange({ musicVolume: Number((e.target as HTMLInputElement).value) });
  });
  body.querySelector<HTMLInputElement>('#set-mute')!.addEventListener('change', (e) => {
    onChange({ muted: (e.target as HTMLInputElement).checked });
  });
}

export function renderSettingsForm(
  body: HTMLElement,
  settings: GameSettings,
  vrSupported: boolean,
  onChange: (patch: Partial<GameSettings>) => void,
  dualsense?: {
    status: DualSenseStatus;
    onConnect: () => void;
    onTest: () => void;
    onOpenControls?: () => void;
  },
): void {
  const hapticPct = Math.round((settings.hapticsIntensity ?? 0.9) * 100);
  body.innerHTML = `
    <div class="setting-row">
      <label for="set-tag">Racer Tag (Offline / Local)</label>
      <input id="set-tag" type="text" maxlength="12" value="${escapeAttr(settings.playerTag)}" />
    </div>
    <div class="setting-row">
      <label for="set-retro">Retro '94 / CRT Filter</label>
      <input id="set-retro" type="checkbox" ${settings.retroFilter ? 'checked' : ''} />
    </div>
    <div class="setting-row">
      <label for="set-aspect">Aspect Ratio Frame</label>
      <select id="set-aspect">
        <option value="auto" ${settings.aspectPreset === 'auto' ? 'selected' : ''}>Full Window (Auto)</option>
        <option value="4:3" ${settings.aspectPreset === '4:3' ? 'selected' : ''}>4:3 Arcade Cabinet</option>
        <option value="16:9" ${settings.aspectPreset === '16:9' ? 'selected' : ''}>16:9 Widescreen</option>
        <option value="21:9" ${settings.aspectPreset === '21:9' ? 'selected' : ''}>21:9 Ultrawide</option>
        <option value="32:9" ${settings.aspectPreset === '32:9' ? 'selected' : ''}>32:9 Super-Ultrawide</option>
      </select>
    </div>
    <div class="setting-row">
      <label for="set-cam">Default Camera</label>
      <select id="set-cam">
        <option value="chase-far" ${settings.cameraMode === 'chase-far' ? 'selected' : ''}>Chase Far</option>
        <option value="chase-close" ${settings.cameraMode === 'chase-close' ? 'selected' : ''}>Chase Close</option>
        <option value="hood" ${settings.cameraMode === 'hood' ? 'selected' : ''}>Hood / Bumper</option>
        <option value="cockpit" ${settings.cameraMode === 'cockpit' ? 'selected' : ''}>Cockpit</option>
      </select>
    </div>
    <div class="setting-row">
      <label for="set-manual">Manual Gears (Q / E or L1 / R1)</label>
      <input id="set-manual" type="checkbox" ${settings.manualTransmission ? 'checked' : ''} />
    </div>
    <div class="setting-row">
      <label for="set-unit">Speed Units</label>
      <select id="set-unit">
        <option value="kmh" ${settings.speedUnit === 'kmh' ? 'selected' : ''}>KM/H</option>
        <option value="mph" ${settings.speedUnit === 'mph' ? 'selected' : ''}>MPH</option>
      </select>
    </div>
    <div class="setting-row">
      <label for="set-shake">Camera Shake</label>
      <input id="set-shake" type="checkbox" ${settings.cameraShake ? 'checked' : ''} />
    </div>
    <div class="setting-row">
      <label for="set-haptics">Controller Haptics (DualSense / Gamepad)</label>
      <input id="set-haptics" type="checkbox" ${settings.hapticsEnabled ? 'checked' : ''} />
    </div>
    <div class="setting-row">
      <label for="set-haptics-str">Controller Rumble Strength (<span data-haptics-pct>${hapticPct}%</span>)</label>
      <input id="set-haptics-str" type="range" min="0" max="1" step="0.05" value="${settings.hapticsIntensity}" />
    </div>
    ${renderDualSenseSettingsSection(settings, dualsense)}
    <div class="setting-row">
      <label for="set-touch">On-Screen Touch Controls (Mobile / Tablet)</label>
      <select id="set-touch">
        <option value="auto" ${settings.touchControls === 'auto' ? 'selected' : ''}>Auto (Touch Devices)</option>
        <option value="on" ${settings.touchControls === 'on' ? 'selected' : ''}>Always On</option>
        <option value="off" ${settings.touchControls === 'off' ? 'selected' : ''}>Off</option>
      </select>
    </div>
    <div class="setting-row">
      <label for="set-autopub">Auto-Publish Time Attack PBs to PDS</label>
      <input id="set-autopub" type="checkbox" ${settings.autoPublishLaps ? 'checked' : ''} />
    </div>
    <div class="setting-row">
      <label for="set-relay">ATProto Relay URL (Global Discovery)</label>
      <input id="set-relay" type="text" placeholder="https://relay1.us-east.bsky.network" value="${escapeAttr(settings.atprotoRelayUrl)}" />
    </div>
    <div class="setting-row">
      <label for="set-referee">ATProto Referee Worker URL (Live Pacing · clear to disable)</label>
      <input id="set-referee" type="text" placeholder="https://circuit-ref.mike10010100.com" value="${escapeAttr(settings.refereeUrl)}" />
    </div>
    <div class="setting-row">
      <label for="set-vr-lock">VR Cockpit Horizon Lock (${vrSupported ? 'WebXR Ready' : 'No Headset Detected'})</label>
      <input id="set-vr-lock" type="checkbox" ${settings.vrHorizonLock ? 'checked' : ''} />
    </div>
    <div class="setting-row">
      <label for="set-sfx">SFX Volume</label>
      <input id="set-sfx" type="range" min="0" max="1" step="0.05" value="${settings.sfxVolume}" />
    </div>
    <div class="setting-row">
      <label for="set-music">Music Volume</label>
      <input id="set-music" type="range" min="0" max="1" step="0.05" value="${settings.musicVolume}" />
    </div>
    <div class="setting-row">
      <label for="set-mute">Mute All Audio</label>
      <input id="set-mute" type="checkbox" ${settings.muted ? 'checked' : ''} />
    </div>
  `;

  bindSettingsFormEvents(body, onChange, dualsense);
}

export type LeaderboardScope = 'global' | 'following' | 'local';

export interface GhostDialogCallbacks {
  onSelectScope: (scope: LeaderboardScope) => void;
  onSelectTrackFilter: (trackId: string) => void;
  onSyncMore: (force: boolean) => void;
  onImportGhostOrUri: (rawInput: string) => Promise<{ ok: boolean; message: string }>;
  onRaceLeaderboardGhost: (record: LapRecord) => void;
  onWatchProofReplay: (record: LapRecord) => void;
  onPublishLocalRun: (record: LapRecord) => Promise<{ ok: boolean; message: string }>;
  onPostChallenge: (
    record: LapRecord,
    shareUrl: string,
  ) => Promise<{ ok: boolean; message: string; bskyUrl?: string }>;
  onOpenAuthDialog: () => void;
}

function buildLeaderboardStatusPill(
  scope: LeaderboardScope,
  syncStatus: AtprotoSyncStatus,
): string {
  if (scope === 'local') {
    return '<span class="pill">LOCAL INDEXEDDB · ATPROTO SCHEMA</span>';
  }
  const repoCountLabel =
    syncStatus.discoveredRepos > 0
      ? `${syncStatus.syncedRepos}/${syncStatus.discoveredRepos} REPOS`
      : `${syncStatus.syncedRepos} CACHED`;
  if (syncStatus.syncing) return '<span class="pill">SYNCING ATPROTO PDS...</span>';
  if (syncStatus.rateLimited) {
    return `<span class="pill pill-offline">PDS RATE-LIMITED · CACHED (${repoCountLabel})</span>`;
  }
  if (syncStatus.jetstreamConnected) {
    return `<span class="pill pill-live">ATPROTO LIVE · JETSTREAM · ${repoCountLabel}</span>`;
  }
  return `<span class="pill">CLIENT-SIDE ATPROTO · ${repoCountLabel}</span>`;
}

function buildLeaderboardEmptyMessage(
  scope: LeaderboardScope,
  activeTrackName: string,
  atprotoSession: AtprotoSessionInfo | null,
  syncStatus: AtprotoSyncStatus,
): string {
  const safeName = escapeHtml(activeTrackName);
  if (scope === 'following') {
    return !atprotoSession
      ? 'Sign in with Bluesky above to see laps from drivers you follow (scales O(friends) even at 100k+ global players!).'
      : `None of your Bluesky follows have posted a lap on ${safeName} yet. Post a challenge below to invite them!`;
  }
  if (scope === 'global') {
    return syncStatus.syncing
      ? `Discovering ATProto laps on ${safeName} directly from Bluesky's public Relay...`
      : `No global ATProto laps discovered yet on ${safeName}. Sign in with Bluesky and set the first world record!`;
  }
  return `No local runs recorded yet on ${safeName}. Complete a Time Attack lap or import a BSC1:... / at://... ghost below!`;
}

function renderVerificationBadge(r: LapRecord, isAtproto: boolean): string {
  const shortProof = r.proofHash ? r.proofHash.slice(7, 15) : '';
  const proofSuffix = shortProof ? ` (${shortProof}…)` : '';
  if (r.liveAttested) {
    return `<span class="live-attested-badge" title="Bit-exact 120 Hz re-simulation + Ed25519 real-time wall-clock pacing attested by Referee${proofSuffix}">LIVE ★</span>`;
  }
  if (r.replayVerified) {
    return `<span class="sim-verified-badge" title="Cryptographically re-simulated from 120 Hz BSC2 input proof${proofSuffix}">SIM ✓</span>`;
  }
  if (isAtproto) {
    return `<span class="pds-badge" title="Kinematically verified sovereign ATProto PDS record (legacy BSC1)">${r.kinematicVerified ? 'PDS ✓' : 'PDS'}</span>`;
  }
  return '';
}

function renderLeaderboardRow(
  r: LapRecord,
  i: number,
  ctx: {
    scope: LeaderboardScope;
    atprotoSession: AtprotoSessionInfo | null;
    carName: (id: string) => string;
  },
): string {
  const isAtproto = Boolean(r.uri?.startsWith('at://'));
  const canPublish =
    ctx.scope === 'local' && !isAtproto && Boolean(ctx.atprotoSession) && Boolean(r.ghostCode);
  const safeAvatar = sanitizeBskyAvatarUrl(r.avatar) ?? '';
  const avatarHtml = safeAvatar
    ? `<img class="lb-avatar" src="${escapeAttr(safeAvatar)}" alt="" />`
    : '';
  const handleDisplay =
    isAtproto && !r.handle.startsWith('@') ? `@${escapeHtml(r.handle)}` : escapeHtml(r.handle);
  const dailyTag = r.anchor?.startsWith('drand:')
    ? `<span class="daily-pill" title="Time-anchored to League of Entropy ${escapeAttr(r.anchor)}">DAILY</span>`
    : '';
  const tasTag = r.tasSuspect
    ? `<span class="tas-badge" title="Robotic/sub-human 120 Hz input signature: ${escapeAttr((r.tasFlags ?? []).join(', '))}">TAS?</span>`
    : '';
  const cloneTag = r.isCloneSuspect
    ? '<span class="pill pill-offline" title="Trajectory matches an earlier published ghost">CLONE?</span>'
    : '';
  const actionsHtml = [
    r.ghostCode || isAtproto
      ? `<button type="button" class="hud-chip-btn" data-race-lb-idx="${i}">RACE GHOST</button>`
      : '<span class="muted-small">NO GHOST</span>',
    r.inputProof
      ? `<button type="button" class="hud-chip-btn btn-watch-mini" data-watch-lb-idx="${i}" title="Watch real-time 120 Hz Speedrun Proof Cam with live input overlay">WATCH</button>`
      : '',
    canPublish
      ? `<button type="button" class="hud-chip-btn btn-pub-mini" data-publish-lb-idx="${i}">PUBLISH</button>`
      : '',
  ].join(' ');
  return `
    <tr>
      <th>#${i + 1}</th>
      <td>
        <span class="lb-driver">
          ${avatarHtml}
          <span>${handleDisplay}</span>
          ${renderVerificationBadge(r, isAtproto)}
          ${dailyTag}
          ${tasTag}
          ${cloneTag}
        </span>
      </td>
      <td>${escapeHtml(ctx.carName(r.carId))}</td>
      <td class="mono">${formatLapTime(r.lapMs)}</td>
      <td>${actionsHtml}</td>
    </tr>`;
}

function renderShareChallengeSection(
  activeTrackName: string,
  shareUrl: string,
  shareCode: string,
  atprotoSession: AtprotoSessionInfo | null,
): string {
  if (!shareUrl) return '';
  const codeRow = shareCode
    ? `<div class="copy-row">
         <input id="ghost-code-out" type="text" readonly value="${escapeAttr(shareCode)}" aria-label="Shareable ghost code" />
         <span class="copy">
           <button type="button" class="btn copy-button" command="--copy" commandfor="ghost-code-out">COPY CODE</button>
           <span class="tip" role="status"></span>
         </span>
       </div>`
    : '';
  const postLabel = atprotoSession
    ? 'POST CHALLENGE DIRECT TO BLUESKY'
    : 'COMPOSE CHALLENGE ON BLUESKY';
  return `
    <div class="ghost-section">
      <div class="ghost-label">SHARE &amp; CHALLENGE ON BLUESKY (${escapeHtml(activeTrackName)})</div>
      <div class="copy-row">
        <input id="ghost-url-out" type="text" readonly value="${escapeAttr(shareUrl)}" aria-label="Shareable ghost link" />
        <span class="copy">
          <button type="button" class="btn copy-button" command="--copy" commandfor="ghost-url-out">COPY LINK</button>
          <span class="tip" role="status"></span>
        </span>
      </div>
      ${codeRow}
      <div class="challenge-row">
        <button type="button" class="btn btn-bsky" data-post-challenge>${postLabel}</button>
        <span class="import-feedback" role="status" data-challenge-status></span>
      </div>
    </div>
  `;
}

/**
 * Render the native <dialog> 100% Client-Side Global (ATProto), Following & Local Leaderboard panel.
 */
export function renderGhostLeaderboardDialog(
  body: HTMLElement,
  params: {
    scope: LeaderboardScope;
    cups: TrackCupDefinition[];
    tracks: TrackDefinition[];
    cars: CarSpec[];
    activeTrackId: string;
    records: LapRecord[];
    latestGhostCode: string | null;
    syncStatus: AtprotoSyncStatus;
    atprotoSession: AtprotoSessionInfo | null;
    publishNotice?: { text: string; kind: 'info' | 'ok' | 'err' } | null;
    recordedLocalTrackIds?: string[];
  },
  callbacks: GhostDialogCallbacks,
): void {
  const {
    scope,
    cups,
    tracks,
    cars,
    activeTrackId,
    records,
    latestGhostCode,
    syncStatus,
    atprotoSession,
    publishNotice,
    recordedLocalTrackIds = [],
  } = params;
  const activeTrack = tracks.find((t) => t.id === activeTrackId) ?? tracks[0];
  const carName = (id: string) => cars.find((c) => c.id === id)?.name ?? id;
  const recordedSet = new Set(recordedLocalTrackIds);

  const myShareRecord =
    records.find((r) => atprotoSession && r.did === atprotoSession.did && (r.uri || r.ghostCode)) ??
    records.find((r) => r.ghostCode);
  const shareCode = latestGhostCode ?? myShareRecord?.ghostCode ?? '';
  const shareAtUri = myShareRecord?.uri?.startsWith('at://') ? myShareRecord.uri : '';
  const shareUrl = shareAtUri
    ? buildAtUriGhostShareUrl(shareAtUri)
    : shareCode
      ? buildGhostShareUrl(shareCode)
      : '';

  const trackSelectGroups = cups
    .map((cup) => {
      const cTracks = tracks.filter((t) => t.cupId === cup.id);
      if (cTracks.length === 0) return '';
      return `<optgroup label="${escapeAttr(cup.name)}">${cTracks
        .map(
          (t) =>
            `<option value="${t.id}" ${t.id === activeTrack.id ? 'selected' : ''}>${recordedSet.has(t.id) ? '★ ' : ''}${escapeHtml(t.name)}</option>`,
        )
        .join('')}</optgroup>`;
    })
    .join('');

  const statusPill = buildLeaderboardStatusPill(scope, syncStatus);
  const syncActionBtn =
    scope !== 'local'
      ? `<button type="button" class="hud-chip-btn" data-sync-more ${syncStatus.syncing ? 'disabled' : ''}>${
          syncStatus.hasMoreRepos ? 'LOAD MORE' : 'SYNC'
        }</button>`
      : '';

  const emptyMsg = buildLeaderboardEmptyMessage(
    scope,
    activeTrack.name,
    atprotoSession,
    syncStatus,
  );
  const otherLocalTracks = recordedLocalTrackIds
    .filter((tid) => tid !== activeTrack.id)
    .map((tid) => tracks.find((t) => t.id === tid))
    .filter((t): t is TrackDefinition => Boolean(t));
  const otherTracksHint =
    records.length === 0 && otherLocalTracks.length > 0
      ? `<div class="lb-other-tracks">Saved runs on other circuits: ${otherLocalTracks
          .slice(0, 5)
          .map(
            (t) =>
              `<button type="button" class="hud-chip-btn" data-jump-track="${escapeAttr(t.id)}">${escapeHtml(t.name)}</button>`,
          )
          .join(' ')}</div>`
      : '';

  const publishNoticeHtml = publishNotice
    ? `<div class="lb-publish-notice" data-kind="${escapeAttr(publishNotice.kind)}" role="status">${escapeHtml(publishNotice.text)}</div>`
    : '';

  const tableRows =
    records.length === 0
      ? `<tr><td colspan="5" class="lb-empty">${emptyMsg}${otherTracksHint}</td></tr>`
      : records
          .map((r, i) => renderLeaderboardRow(r, i, { scope, atprotoSession, carName }))
          .join('');

  body.innerHTML = `
    <div class="lb-scope-tabs" role="tablist" aria-label="Leaderboard source">
      <button type="button" class="filter-chip ${scope === 'global' ? 'active' : ''}" data-lb-scope="global">GLOBAL (ATPROTO)</button>
      <button type="button" class="filter-chip ${scope === 'following' ? 'active' : ''}" data-lb-scope="following">FOLLOWING</button>
      <button type="button" class="filter-chip ${scope === 'local' ? 'active' : ''}" data-lb-scope="local">LOCAL (DEVICE)</button>
      ${
        !atprotoSession
          ? '<button type="button" class="hud-chip-btn lb-signin-nudge" data-lb-open-auth>SIGN IN WITH BLUESKY</button>'
          : `<span class="lb-signed-tag">@${escapeHtml(atprotoSession.handle)}</span>`
      }
    </div>

    <div class="ghost-section">
      ${publishNoticeHtml}
      <div class="ghost-toolbar">
        <label for="lb-track-select" class="sr-only">Filter circuit</label>
        <select id="lb-track-select" data-lb-track>
          ${trackSelectGroups}
        </select>
        <div class="ghost-toolbar-right">
          ${statusPill}
          ${syncActionBtn}
        </div>
      </div>

      <div tabindex="0" role="region" aria-label="${escapeAttr(activeTrack.name)} leaderboard" class="table-wrapper">
        <table class="lb-table">
          <thead>
            <tr><th>RK</th><th>RACER</th><th>CAR</th><th>BEST LAP</th><th>ACTION</th></tr>
          </thead>
          <tbody>${tableRows}</tbody>
        </table>
      </div>
    </div>

    ${renderShareChallengeSection(activeTrack.name, shareUrl, shareCode, atprotoSession)}

    <div class="ghost-section">
      <label class="ghost-label" for="ghost-import-input">IMPORT GHOST / PROOF CODE (BSC1:... / BSC2:...), AT-URI (at://...) OR #GHOST=... LINK</label>
      <div class="import-row">
        <input id="ghost-import-input" type="text" placeholder="Paste BSC1:... / BSC2:... code, at://did/... URI, or share URL" data-ghost-import-input />
        <button type="button" class="btn btn-primary" data-ghost-import-btn>IMPORT</button>
      </div>
      <div class="import-feedback" role="status" data-ghost-import-status></div>
    </div>
  `;

  body.querySelectorAll<HTMLButtonElement>('[data-lb-scope]').forEach((btn) => {
    btn.addEventListener('click', () =>
      callbacks.onSelectScope(btn.dataset.lbScope as LeaderboardScope),
    );
  });

  body.querySelector<HTMLButtonElement>('[data-sync-more]')?.addEventListener('click', () => {
    callbacks.onSyncMore(!syncStatus.hasMoreRepos);
  });

  body.querySelector('[data-lb-open-auth]')?.addEventListener('click', () => {
    callbacks.onOpenAuthDialog();
  });

  body.querySelector<HTMLSelectElement>('[data-lb-track]')!.addEventListener('change', (e) => {
    callbacks.onSelectTrackFilter((e.target as HTMLSelectElement).value);
  });

  body.querySelectorAll<HTMLButtonElement>('[data-jump-track]').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (btn.dataset.jumpTrack) callbacks.onSelectTrackFilter(btn.dataset.jumpTrack);
    });
  });

  body.querySelectorAll<HTMLButtonElement>('[data-race-lb-idx]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const rec = records[Number(btn.dataset.raceLbIdx)];
      if (rec) callbacks.onRaceLeaderboardGhost(rec);
    });
  });

  body.querySelectorAll<HTMLButtonElement>('[data-watch-lb-idx]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const rec = records[Number(btn.dataset.watchLbIdx)];
      if (rec) callbacks.onWatchProofReplay(rec);
    });
  });

  const statusEl = body.querySelector<HTMLElement>('[data-ghost-import-status]')!;
  body.querySelectorAll<HTMLButtonElement>('[data-publish-lb-idx]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const rec = records[Number(btn.dataset.publishLbIdx)];
      if (!rec) return;
      btn.disabled = true;
      btn.textContent = 'PUBLISHING...';
      const res = await callbacks.onPublishLocalRun(rec);
      const liveStatus = body.querySelector<HTMLElement>('[data-ghost-import-status]');
      if (liveStatus) {
        liveStatus.textContent = res.message;
        liveStatus.dataset.state = res.ok ? 'ok' : 'err';
      }
    });
  });

  body
    .querySelector<HTMLButtonElement>('[data-post-challenge]')
    ?.addEventListener('click', async () => {
      const chStatus = body.querySelector<HTMLElement>('[data-challenge-status]')!;
      if (!myShareRecord || !shareUrl) return;
      if (!atprotoSession) {
        const { text } = buildBlueskyChallengePost({
          trackName: activeTrack.name,
          carName: carName(myShareRecord.carId),
          lapTimeStr: formatLapTime(myShareRecord.lapMs),
          shareUrl,
        });
        window.open(buildBlueskyIntentUrl(text), '_blank', 'noopener,noreferrer');
        chStatus.textContent = 'Opened Bluesky post composer!';
        chStatus.dataset.state = 'ok';
        return;
      }
      chStatus.textContent = 'Posting challenge to your Bluesky PDS...';
      chStatus.dataset.state = 'ok';
      const res = await callbacks.onPostChallenge(myShareRecord, shareUrl);
      if (res.ok && res.bskyUrl) {
        setPostedLinkStatus(chStatus, res.bskyUrl);
      } else {
        chStatus.textContent = res.message;
        chStatus.dataset.state = res.ok ? 'ok' : 'err';
      }
    });

  const inputEl = body.querySelector<HTMLInputElement>('[data-ghost-import-input]')!;
  body
    .querySelector<HTMLButtonElement>('[data-ghost-import-btn]')!
    .addEventListener('click', async () => {
      const raw = inputEl.value.trim();
      if (!raw) {
        statusEl.textContent = 'Paste a BSC1:... / BSC2:... code or at://... URI first.';
        statusEl.dataset.state = 'err';
        return;
      }
      statusEl.textContent = raw.startsWith('BSC2:')
        ? 'Re-simulating 120 Hz input proof in Web Worker...'
        : 'Verifying...';
      statusEl.dataset.state = 'ok';
      const res = await callbacks.onImportGhostOrUri(raw);
      const liveStatus = body.querySelector<HTMLElement>('[data-ghost-import-status]');
      if (liveStatus) {
        liveStatus.textContent = res.message;
        liveStatus.dataset.state = res.ok ? 'ok' : 'err';
      }
      const liveInput = body.querySelector<HTMLInputElement>('[data-ghost-import-input]');
      if (res.ok && liveInput) liveInput.value = '';
    });
}

// ---- Modern-Web-Guidance Copy Button wiring (Invoker Commands + click fallback + HTTP legacy fallback) ----
let copyHandlerInstalled = false;
const copyTimers = new WeakMap<Element, number>();
let lastCopyAnnounce = '';

function legacyCopyText(text: string): boolean {
  const prevFocus = document.activeElement as HTMLElement | null;
  const field = document.createElement('textarea');
  field.value = text;
  field.setAttribute('readonly', '');
  field.style.cssText = 'position:fixed;inset-block-start:0;opacity:0';
  document.body.append(field);
  field.select();
  try {
    return document.execCommand('copy');
  } finally {
    field.remove();
    prevFocus?.focus({ preventScroll: true });
  }
}

function reportCopy(button: Element, ok: boolean): void {
  const tip = button.nextElementSibling as HTMLElement | null;
  const prevTimer = copyTimers.get(button);
  if (prevTimer) window.clearTimeout(prevTimer);
  button.removeAttribute('data-copied');
  button.removeAttribute('data-failed');
  let message = ok ? 'Copied' : 'Copy failed';
  if (message === lastCopyAnnounce) message += '\u00A0';
  lastCopyAnnounce = message;
  if (tip) tip.textContent = '';
  button.setAttribute(ok ? 'data-copied' : 'data-failed', '');
  requestAnimationFrame(() => {
    if (tip) tip.textContent = message;
  });
  copyTimers.set(
    button,
    window.setTimeout(() => {
      button.removeAttribute('data-copied');
      button.removeAttribute('data-failed');
      if (tip) tip.textContent = '';
    }, 2000),
  );
}

async function performCopy(button: Element, target: Element): Promise<void> {
  const text =
    target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement
      ? target.value
      : (target.textContent ?? '').trim();
  if (!text) return;
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(text);
    } else if (!legacyCopyText(text)) {
      throw new Error('Copy failed');
    }
    reportCopy(button, true);
  } catch {
    const ok = legacyCopyText(text);
    reportCopy(button, ok);
  }
}

export function installCopyCommandHandlers(): void {
  if (copyHandlerInstalled) return;
  copyHandlerInstalled = true;

  if ('CommandEvent' in window) {
    document.addEventListener(
      'command',
      (event: Event) => {
        const ce = event as Event & { command?: string; source?: Element | null };
        if (ce.command === '--copy' && ce.source && event.target instanceof Element) {
          void performCopy(ce.source, event.target);
        }
      },
      true,
    );
  } else {
    document.addEventListener('click', (event) => {
      if (event.defaultPrevented) return;
      const targetEl = event.target as Element | null;
      const button = targetEl?.closest('button[command="--copy"]');
      if (!button) return;
      const targetId = button.getAttribute('commandfor');
      const target = targetId ? document.getElementById(targetId) : null;
      if (target) void performCopy(button, target);
    });
  }
}

function safeSurfaceSlug(surface: TrackSurfaceKind): 'asphalt' | 'gravel' | 'ice' | 'mixed' {
  switch (surface) {
    case 'gravel':
      return 'gravel';
    case 'ice':
      return 'ice';
    case 'mixed':
      return 'mixed';
    default:
      return 'asphalt';
  }
}

function sanitizeDataImageUrl(raw: string | null | undefined): string | null {
  if (!raw) return null;
  return /^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/.test(raw) ? raw : null;
}

function setPostedLinkStatus(el: HTMLElement, rawUrl: string): void {
  const safeUrl = sanitizeHttpsUrl(rawUrl);
  el.textContent = 'Posted! ';
  if (safeUrl) {
    const a = document.createElement('a');
    a.href = safeUrl;
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
    a.textContent = 'View on Bluesky';
    el.append(a);
  }
  el.dataset.state = 'ok';
}

function escapeHtml(s: string): string {
  return s
    .replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function escapeAttr(s: string): string {
  return escapeHtml(s).replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}
