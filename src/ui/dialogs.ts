import '../styles/sprintD.css';
import type { DualSenseStatus } from '../input/dualsenseTriggers';
import type { P2PSessionSnapshot } from '../net/p2pSession';
import type { P2PSeriesEntry } from '../net/protocol';
import { getCachedTrackThumbnail, getTrackPreviewStats } from '../render/trackThumbnails';
import { sanitizeBskyAvatarUrl } from '../sim/codecUtils';
import {
  applyRaceCcToSpec,
  CLASS_TIER_META,
  RACE_CC_LIST,
  RACE_CC_META,
  sanitizeRaceCc,
  SURFACE_META,
} from '../sim/surface';
import type {
  AspectPreset,
  CameraMode,
  CarClass,
  CarSpec,
  GameMode,
  GameSettings,
  LapRecord,
  RaceCc,
  SaveProgressData,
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
import type { AtprotoSyncStatus } from '../storage/atprotoLeaderboard';
import type { CommunityTrackSyncStatus } from '../storage/atprotoTracks';
import type { DailyChallengeInfo } from '../storage/drandDaily';
import { buildTrackShareUrl, CUSTOM_TRACK_CUP_ID, encodeTrackCode } from '../storage/customTracks';
import { buildAtUriGhostShareUrl, buildGhostShareUrl } from '../storage/ghostCodec';
import {
  getEffectiveLiveryForCar,
  type CarLiveryOverride,
  type RacerProfile,
} from '../storage/racerProfile';
import { LIVERY_PRESETS } from '../storage/racerProfileSync';
import { computeTrackChaosRating } from '../storage/trackChaos';
import {
  clampPct,
  escapeAttr,
  escapeHtml,
  formatLapTime,
  getDualSenseTransportShort,
  offroadRating,
  renderGroupedCarOptions,
  safeSurfaceSlug,
  sanitizeDataImageUrl,
  setPostedLinkStatus,
} from './format';
import type { LeaderboardScope } from './menus';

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

const SURFACE_FILTERS: ReadonlyArray<{ id: TrackSurfaceKind | 'ALL'; label: string }> = [
  { id: 'ALL', label: 'BY CUP' },
  { id: 'asphalt', label: 'ASPHALT' },
  { id: 'gravel', label: 'GRAVEL · DIRT' },
  { id: 'ice', label: 'SNOW · ICE' },
  { id: 'mixed', label: 'MIXED RALLY' },
];

function buildTrackCardBadges(
  t: TrackDefinition,
  medal: string,
  unlocked: boolean,
): {
  stuntPill: string;
  metaHtml: string;
} {
  let stuntPill = '';
  if (t.isCustom) {
    stuntPill = `<span class="stunt-pill forge-pill">${t.atUri ? '🦋 PDS' : '🛠️ FORGE'}</span>`;
  } else if (t.isStunt) {
    stuntPill = '<span class="stunt-pill">⚡ STUNT</span>';
  }
  const medalTag =
    medal !== 'none'
      ? `<span class="medal-badge medal-${medal}">${medal.toUpperCase()}</span>`
      : '';
  const tailTag = unlocked ? `${t.laps} LAPS` : '<span class="lock-tag">LOCKED IN CUP</span>';
  return { stuntPill, metaHtml: `${medalTag} ${tailTag}` };
}

function renderCustomTrackCardExtras(t: TrackDefinition): {
  chaosHtml: string;
  customActions: string;
  searchKey: string;
} {
  const chaos = t.isCustom ? computeTrackChaosRating(t) : null;
  const chaosHtml = chaos
    ? `<div class="community-card-badges">
        <span class="forge-chaos-badge" data-tier="${chaos.tier}">${chaos.label}</span>
        ${chaos.tags
          .slice(0, 2)
          .map((tag) => `<span class="pill">${escapeHtml(tag)}</span>`)
          .join('')}
      </div>`
    : '';
  const customActions = t.isCustom
    ? `<div class="custom-track-actions">
        <button type="button" class="btn btn-sm" data-copy-custom-track="${escapeAttr(t.id)}">🔗 LINK</button>
        <button type="button" class="btn btn-sm" data-edit-custom-track="${escapeAttr(t.id)}">🛠️ EDIT / REMIX</button>
        <button type="button" class="btn btn-sm btn-danger" data-delete-custom-track="${escapeAttr(t.id)}">DELETE</button>
      </div>`
    : '';
  const searchKey = escapeAttr(
    `${t.name} ${t.authorHandle ?? ''} ${t.location} ${t.surface} ${t.theme} ${chaos?.label ?? ''}`.toLowerCase(),
  );
  return { chaosHtml, customActions, searchKey };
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
  const surf = SURFACE_META[t.surface];
  const { stuntPill, metaHtml } = buildTrackCardBadges(t, medal, unlocked);
  const cachedThumb = sanitizeDataImageUrl(
    ctx.getTrackThumbnail?.(t.id) ?? getCachedTrackThumbnail(t.id),
  );
  const safeSurfSlug = safeSurfaceSlug(t.surface);
  const stats = getTrackPreviewStats(t);
  const elevText = stats.elevationGainMeters >= 4 ? ` · ▲${stats.elevationGainMeters}M` : '';
  const statsLabel = `${(stats.lengthMeters / 1000).toFixed(2)} KM${elevText}`;
  const authorLine = t.authorHandle ? ` · @${escapeHtml(t.authorHandle)}` : '';
  const { chaosHtml, customActions, searchKey } = renderCustomTrackCardExtras(t);
  const cardClasses = [
    'pick-card',
    'track-card',
    t.isStunt ? 'is-stunt-track' : '',
    t.isCustom ? 'is-custom-track' : '',
    t.id === ctx.selectedTrackId ? 'selected' : '',
    !unlocked ? 'is-locked' : '',
  ]
    .filter(Boolean)
    .join(' ');
  return `
    <div class="track-card-wrap" data-track-search-key="${searchKey}">
      <button type="button" class="${cardClasses}" data-track-id="${escapeAttr(t.id)}" ${!unlocked ? 'disabled' : ''}>
        <div class="track-thumb-frame">
          <img class="track-thumb${cachedThumb ? ' is-ready' : ''}" data-track-thumb="${escapeAttr(t.id)}" width="280" height="158" alt="" decoding="async"${cachedThumb ? ` src="${escapeAttr(cachedThumb)}"` : ''} />
          <span class="surface-pill track-thumb-surface surface-${safeSurfSlug}">${escapeHtml(surf.label)}</span>
          ${stuntPill}
          <span class="track-thumb-meta">${metaHtml}</span>
          <span class="track-thumb-stats">${statsLabel}</span>
        </div>
        <div class="pick-title">${escapeHtml(t.name)}</div>
        <div class="pick-sub">${escapeHtml(t.location)}${authorLine} · ${escapeHtml(t.tagline)}</div>
        ${chaosHtml}
        <div class="pick-pb">PB: <strong>${pb ? formatLapTime(pb.lapMs) : '--:--.--'}</strong> · GOLD: <span>${formatLapTime(t.parTimesMs.gold)}</span></div>
      </button>
      ${customActions}
    </div>
  `;
}

function renderCupButton(
  cup: TrackCupDefinition,
  ctx: {
    tracks: TrackDefinition[];
    saveData: SaveProgressData;
    isChamp: boolean;
    selectedCupId: string;
    surfaceFilter: TrackSurfaceKind | 'ALL';
  },
): string {
  const cTracks = ctx.tracks.filter((t) => t.cupId === cup.id);
  const unlockedInCup = cTracks.filter((t) => ctx.saveData.unlockedTrackIds.includes(t.id)).length;
  const cupUnlocked = !ctx.isChamp || unlockedInCup > 0 || Boolean(cup.isStunt);
  const cupRes = ctx.saveData.cupResults[cup.id];
  const selected = ctx.surfaceFilter === 'ALL' && cup.id === ctx.selectedCupId ? 'selected' : '';
  const shortName = CUP_SHORT_NAMES[cup.id] ?? cup.name;
  const medalDot =
    cupRes && cupRes.medal !== 'none'
      ? `<span class="cup-medal-dot medal-${cupRes.medal}" title="${cupRes.medal.toUpperCase()} CUP"></span>`
      : '';
  const countText =
    ctx.isChamp && !cup.isStunt ? `${unlockedInCup}/${cTracks.length}` : `${cTracks.length} TRK`;
  return `
    <button type="button" class="cup-pill cup-${cup.isStunt ? 'stunt' : cup.theme} ${selected} ${!cupUnlocked ? 'is-locked' : ''}" data-cup-id="${cup.id}" ${!cupUnlocked ? 'disabled' : ''}>
      <span class="cup-pill-name">${shortName}${medalDot}</span>
      <span class="cup-pill-meta">${cupUnlocked ? countText : 'LOCKED'}</span>
    </button>
  `;
}

function renderForgeCommunityBar(
  isCustomCup: boolean,
  communityStatus?: CommunityTrackSyncStatus,
): string {
  if (!isCustomCup) return '';
  const syncLabel = communityStatus?.syncing ? 'SYNCING BLUESKY…' : '🦋 SYNC COMMUNITY PDS';
  const syncMeta = communityStatus?.lastSyncMs
    ? `${communityStatus.communityCount} PDS tracks · ${communityStatus.discoveredAuthors} creators`
    : '100% client-side ATProto Relay discovery';
  return `<div class="forge-community-bar">
      <div class="forge-community-top">
        <button type="button" class="btn btn-primary btn-sm" data-picker-open-forge>+ FORGE NEW TRACK</button>
        <button type="button" class="btn btn-bsky btn-sm" data-sync-community-tracks ${communityStatus?.syncing ? 'disabled' : ''}>
          ${syncLabel}
        </button>
        <span class="forge-sync-meta">${syncMeta}</span>
      </div>
      <div class="forge-import-row">
        <input id="forge-import-track" name="importTrack" type="text" class="arcade-input" aria-label="Import custom track code, AT-URI, or share link" placeholder="Paste BSCT1:... code, at://... URI, or #track=... link" data-import-track-input />
        <button type="button" class="btn btn-sm" data-import-track-btn>IMPORT</button>
      </div>
      <div class="community-search-row">
        <input id="community-track-search" type="search" class="community-search-input" aria-label="Filter community tracks" placeholder="Filter by track name, @author, theme, or chaos tier…" data-community-search />
      </div>
      <div class="forge-import-status" data-import-track-status></div>
    </div>`;
}

interface TrackPickerCallbacks {
  onSelectCup: (cupId: string) => void;
  onSelectSurfaceFilter: (filter: TrackSurfaceKind | 'ALL') => void;
  onSelectTrack: (trackId: string) => void;
  onPreviewTrack?: (trackId: string) => void;
  onOpenTrackForge?: (track?: TrackDefinition) => void;
  onDeleteCustomTrack?: (trackId: string) => void;
  onImportCustomTrack?: (raw: string) => Promise<{ ok: boolean; message: string }>;
  onSyncCommunityTracks?: () => Promise<void>;
}

function bindTrackPickerEvents(
  body: HTMLElement,
  customTracks: TrackDefinition[],
  callbacks: TrackPickerCallbacks,
): void {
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
  body.querySelectorAll<HTMLButtonElement>('[data-copy-custom-track]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const tr = customTracks.find((t) => t.id === btn.dataset.copyCustomTrack);
      if (!tr) return;
      try {
        const target = tr.atUri ?? tr.shareCode ?? (await encodeTrackCode(tr));
        const url = buildTrackShareUrl(target);
        if (navigator.clipboard?.writeText) await navigator.clipboard.writeText(url);
        btn.textContent = 'COPIED ✓';
        window.setTimeout(() => {
          btn.textContent = '🔗 LINK';
        }, 1600);
      } catch {
        btn.textContent = 'ERR';
      }
    });
  });
  const searchInp = body.querySelector<HTMLInputElement>('[data-community-search]');
  searchInp?.addEventListener('input', () => {
    const q = searchInp.value.trim().toLowerCase();
    body
      .querySelectorAll<HTMLElement>('.track-card-wrap[data-track-search-key]')
      .forEach((wrap) => {
        const hay = wrap.dataset.trackSearchKey ?? '';
        wrap.classList.toggle('hidden', q.length > 0 && !hay.includes(q));
      });
  });
  body.querySelectorAll<HTMLButtonElement>('[data-edit-custom-track]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const tr = customTracks.find((t) => t.id === btn.dataset.editCustomTrack);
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
  if (!impBtn || !impInp || !impSt || !callbacks.onImportCustomTrack) return;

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
  callbacks: TrackPickerCallbacks,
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
    ...cups.map((cup) =>
      renderCupButton(cup, { tracks, saveData, isChamp, selectedCupId, surfaceFilter }),
    ),
    `<button type="button" class="cup-pill cup-forge ${isCustomCup ? 'selected' : ''}" data-cup-id="${CUSTOM_TRACK_CUP_ID}">
      <span class="cup-pill-name">${CUP_SHORT_NAMES[CUSTOM_TRACK_CUP_ID]}</span>
      <span class="cup-pill-meta">${customTracks.length} TRK</span>
    </button>`,
  ].join('');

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

  body.innerHTML = `
    <div class="picker-toolbar">
      <div class="class-pills">
        ${SURFACE_FILTERS.map(
          (sf) =>
            `<button type="button" class="filter-chip ${surfaceFilter === sf.id ? 'active' : ''}" data-surface-filter="${sf.id}">${sf.label}</button>`,
        ).join('')}
      </div>
      <span class="roster-count">${visibleTracks.length} CIRCUITS</span>
    </div>
    <div class="cup-strip" role="tablist" aria-label="Regional & Community Cups">${cupButtons}</div>
    ${renderForgeCommunityBar(isCustomCup, communityStatus)}
    <div class="picker-grid track-picker-grid">${trackCards}</div>
  `;

  bindTrackPickerEvents(body, customTracks, callbacks);
}

function renderCarPickerCard(
  c: CarSpec,
  ctx: {
    isChamp: boolean;
    selectedCarId: string;
    activeRaceCc: RaceCc;
    ccShortLabel: string;
    speedUnit: 'kmh' | 'mph';
    unitTag: string;
    saveData: SaveProgressData;
    getCarThumbnail?: (carId: string) => string | undefined;
  },
): string {
  const unlocked = !ctx.isChamp || ctx.saveData.unlockedCarIds.includes(c.id);
  const selected = c.id === ctx.selectedCarId ? 'selected' : '';
  const tier = CLASS_TIER_META[c.carClass];
  const scaled = applyRaceCcToSpec(c, ctx.activeRaceCc);
  const topSpd = Math.round(scaled.topSpeed * (ctx.speedUnit === 'mph' ? 2.23694 : 3.6));
  const cachedThumb = sanitizeDataImageUrl(ctx.getCarThumbnail?.(c.id));
  return `
    <button type="button" class="pick-card car-card ${selected} ${!unlocked ? 'is-locked' : ''}" data-car-id="${escapeAttr(c.id)}" ${!unlocked ? 'disabled' : ''}>
      <div class="car-thumb-frame">
        <img class="car-thumb${cachedThumb ? ' is-ready' : ''}" data-car-thumb="${escapeAttr(c.id)}" width="280" height="158" alt="" decoding="async"${cachedThumb ? ` src="${escapeAttr(cachedThumb)}"` : ''} />
        <span class="car-swatch car-thumb-swatch" style="background:${escapeAttr(c.primaryColor)};border-color:${escapeAttr(c.accentColor)}"></span>
        <span class="tier-pill car-thumb-tier tier-${escapeAttr(c.carClass.toLowerCase())}">${!unlocked ? 'TOP-3 UNLOCK' : escapeHtml(tier.label)}</span>
      </div>
      <div class="pick-title">${escapeHtml(c.name)}</div>
      <div class="pick-sub">
        ${c.traitBadge ? `<span class="trait-pill">${escapeHtml(c.traitBadge)}</span> ` : ''}~${topSpd} ${ctx.unitTag} @ ${escapeHtml(ctx.ccShortLabel)}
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
}

function renderGarageLiveryBooth(params: {
  selectedCar: CarSpec;
  racerProfile?: RacerProfile;
  atprotoSignedIn?: boolean;
  liveryBoothOpen?: boolean;
  liveryStatus?: { text: string; kind: 'info' | 'ok' | 'err' } | null;
}): string {
  const { selectedCar, racerProfile, atprotoSignedIn, liveryBoothOpen, liveryStatus } = params;
  if (!racerProfile) return '';
  const eff = getEffectiveLiveryForCar(selectedCar, racerProfile);
  const raceNum = eff.raceNumber ?? racerProfile.raceNumber;
  const hasCustom = Boolean(racerProfile.customLiveries[selectedCar.id]);
  const presetsHtml = LIVERY_PRESETS.map(
    (p) => `
      <button type="button" class="livery-preset-btn" data-livery-preset="${p.id}" title="Apply ${escapeAttr(p.label)} livery to ${escapeAttr(selectedCar.name)}">
        <span class="livery-swatches-mini">
          <i style="background:${p.primary}"></i>
          <i style="background:${p.secondary}"></i>
          <i style="background:${p.accent}"></i>
        </span>
        ${escapeHtml(p.label)}
      </button>`,
  ).join('');
  return `
    <details class="livery-studio" data-livery-studio ${liveryBoothOpen ? 'open' : ''}>
      <summary class="livery-studio-summary">
        <span class="livery-summary-left">
          <span>🎨 PAINT BOOTH &amp; PROFILE · ${escapeHtml(selectedCar.name)} #${raceNum}</span>
          <span class="livery-swatches-mini">
            <i style="background:${eff.primary}"></i>
            <i style="background:${eff.secondary}"></i>
            <i style="background:${eff.accent}"></i>
          </span>
          ${hasCustom ? '<span class="pill pill-live">CUSTOM</span>' : ''}
        </span>
        <span class="pill">${liveryBoothOpen ? 'HIDE ▲' : 'CUSTOMIZE ▼'}</span>
      </summary>
      <div class="livery-studio-body">
        <div class="livery-row">
          <label class="livery-color-field">PRIMARY <input type="color" value="${escapeAttr(eff.primary)}" data-livery-primary aria-label="Primary paint color" /></label>
          <label class="livery-color-field">TRIM <input type="color" value="${escapeAttr(eff.secondary)}" data-livery-secondary aria-label="Secondary trim color" /></label>
          <label class="livery-color-field">ACCENT <input type="color" value="${escapeAttr(eff.accent)}" data-livery-accent aria-label="Accent color" /></label>
          <label class="livery-color-field">NO. # <input type="number" class="livery-num-input" min="0" max="999" value="${raceNum}" data-livery-number aria-label="Racing number" /></label>
          <input type="text" class="livery-tagline-input" maxlength="48" placeholder="Team name or racing motto (synced to PDS)…" value="${escapeAttr(racerProfile.tagline)}" data-livery-tagline aria-label="Racer motto or team tagline" />
        </div>
        <div class="livery-presets">${presetsHtml}</div>
        <div class="livery-actions-row">
          <div class="livery-row">
            <button type="button" class="btn btn-sm" data-livery-reset ${hasCustom ? '' : 'disabled'}>RESET FACTORY PAINT</button>
            <button type="button" class="btn btn-sm btn-bsky" data-livery-sync-pds>
              ${atprotoSignedIn ? '🦋 SYNC PROFILE TO PDS' : '🦋 SIGN IN TO SYNC PDS'}
            </button>
          </div>
          <span class="livery-status" data-livery-status data-kind="${liveryStatus?.kind ?? 'info'}">${escapeHtml(liveryStatus?.text ?? 'Saved locally · shows in 3D Showroom, Races & Online P2P')}</span>
        </div>
      </div>
    </details>
  `;
}

function bindGarageLiveryBooth(
  body: HTMLElement,
  selectedCar: CarSpec,
  racerProfile: RacerProfile | undefined,
  callbacks: {
    onToggleLiveryBooth?: (open: boolean) => void;
    onUpdateCarLivery?: (carId: string, livery: CarLiveryOverride) => void;
    onResetCarLivery?: (carId: string) => void;
    onUpdateProfileMeta?: (patch: { raceNumber?: number; tagline?: string }) => void;
    onSyncProfileToPds?: () => Promise<{ ok: boolean; message: string }>;
  },
): void {
  const details = body.querySelector<HTMLDetailsElement>('[data-livery-studio]');
  if (!details || !racerProfile) return;
  details.addEventListener('toggle', () => callbacks.onToggleLiveryBooth?.(details.open));

  const readColors = (): CarLiveryOverride => ({
    primary:
      body.querySelector<HTMLInputElement>('[data-livery-primary]')?.value ??
      selectedCar.primaryColor,
    secondary:
      body.querySelector<HTMLInputElement>('[data-livery-secondary]')?.value ??
      selectedCar.secondaryColor,
    accent:
      body.querySelector<HTMLInputElement>('[data-livery-accent]')?.value ??
      selectedCar.accentColor,
    raceNumber: Number(
      body.querySelector<HTMLInputElement>('[data-livery-number]')?.value ??
        racerProfile.raceNumber,
    ),
  });
  for (const sel of ['[data-livery-primary]', '[data-livery-secondary]', '[data-livery-accent]']) {
    body.querySelector<HTMLInputElement>(sel)?.addEventListener('change', () => {
      callbacks.onUpdateCarLivery?.(selectedCar.id, readColors());
    });
  }
  body.querySelector<HTMLInputElement>('[data-livery-number]')?.addEventListener('change', (e) => {
    const num = Number((e.target as HTMLInputElement).value);
    callbacks.onUpdateProfileMeta?.({ raceNumber: num });
  });
  body.querySelector<HTMLInputElement>('[data-livery-tagline]')?.addEventListener('change', (e) => {
    callbacks.onUpdateProfileMeta?.({ tagline: (e.target as HTMLInputElement).value });
  });
  body.querySelectorAll<HTMLButtonElement>('[data-livery-preset]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const preset = LIVERY_PRESETS.find((p) => p.id === btn.dataset.liveryPreset);
      if (!preset) return;
      callbacks.onUpdateCarLivery?.(selectedCar.id, {
        primary: preset.primary,
        secondary: preset.secondary,
        accent: preset.accent,
        raceNumber: racerProfile.raceNumber,
      });
    });
  });
  body.querySelector('[data-livery-reset]')?.addEventListener('click', () => {
    callbacks.onResetCarLivery?.(selectedCar.id);
  });
  const syncBtn = body.querySelector<HTMLButtonElement>('[data-livery-sync-pds]');
  const statusEl = body.querySelector<HTMLElement>('[data-livery-status]');
  syncBtn?.addEventListener('click', async () => {
    if (!callbacks.onSyncProfileToPds) return;
    syncBtn.disabled = true;
    if (statusEl) {
      statusEl.dataset.kind = 'info';
      statusEl.textContent = 'Syncing racer profile & liveries to Bluesky PDS…';
    }
    const res = await callbacks.onSyncProfileToPds();
    syncBtn.disabled = false;
    if (statusEl) {
      statusEl.dataset.kind = res.ok ? 'ok' : 'err';
      statusEl.textContent = res.message;
    }
  });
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
    racerProfile?: RacerProfile;
    atprotoSignedIn?: boolean;
    liveryBoothOpen?: boolean;
    liveryStatus?: { text: string; kind: 'info' | 'ok' | 'err' } | null;
    getCarThumbnail?: (carId: string) => string | undefined;
  },
  callbacks: {
    onSelectCarClassFilter: (filter: CarClass | 'ALL') => void;
    onSelectCar: (carId: string) => void;
    onPreviewCar?: (carId: string) => void;
    onToggleLiveryBooth?: (open: boolean) => void;
    onUpdateCarLivery?: (carId: string, livery: CarLiveryOverride) => void;
    onResetCarLivery?: (carId: string) => void;
    onUpdateProfileMeta?: (patch: { raceNumber?: number; tagline?: string }) => void;
    onSyncProfileToPds?: () => Promise<{ ok: boolean; message: string }>;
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
    racerProfile,
    atprotoSignedIn,
    liveryBoothOpen,
    liveryStatus,
    getCarThumbnail,
  } = params;
  const isChamp = activeMode === 'championship';
  const styleOrder: Record<CarClass, number> = { A: 0, C: 1, B: 2, D: 3 };
  const visibleCars = (
    carClassFilter === 'ALL'
      ? [...progressCars]
      : progressCars.filter((c) => c.carClass === carClassFilter)
  ).sort((a, b) => styleOrder[a.carClass] - styleOrder[b.carClass]);

  const surf = SURFACE_META[activeTrack.surface];
  const ccMeta = RACE_CC_META[sanitizeRaceCc(activeRaceCc)];
  const unitTag = speedUnit === 'mph' ? 'MPH' : 'KM/H';
  const carCards = visibleCars
    .map((c) =>
      renderCarPickerCard(c, {
        isChamp,
        selectedCarId,
        activeRaceCc,
        ccShortLabel: ccMeta.shortLabel,
        speedUnit,
        unitTag,
        saveData,
        getCarThumbnail,
      }),
    )
    .join('');

  const unlockedCount = saveData.unlockedCarIds.filter((id) =>
    progressCars.some((c) => c.id === id),
  ).length;
  const rosterCountHtml = isChamp
    ? `<span class="roster-count">${unlockedCount}/${progressCars.length} UNLOCKED · ${ccMeta.shortLabel}</span>`
    : `<span class="roster-count">${allCars.length} FLAGSHIP · BALANCED @ ${ccMeta.shortLabel}</span>`;
  const activeSurfaceSlug = safeSurfaceSlug(activeTrack.surface);
  const selectedCarSpec = allCars.find((c) => c.id === selectedCarId) ?? allCars[0];
  const liveryBoothHtml = selectedCarSpec
    ? renderGarageLiveryBooth({
        selectedCar: selectedCarSpec,
        racerProfile,
        atprotoSignedIn,
        liveryBoothOpen,
        liveryStatus,
      })
    : '';

  body.innerHTML = `
    <div class="picker-surface-note">
      <span class="surface-pill surface-${activeSurfaceSlug}">${escapeHtml(surf.label)}</span>
      <span data-picker-track-note></span>
    </div>
    ${liveryBoothHtml}
    <div class="picker-toolbar">
      <div class="class-pills">
        ${(['ALL', 'A', 'C', 'B', 'D'] as const)
          .map((cls) => {
            const label = cls === 'ALL' ? `ALL ${allCars.length}` : CLASS_TIER_META[cls].label;
            return `<button type="button" class="filter-chip ${carClassFilter === cls ? 'active' : ''}" data-class-filter="${cls}">${label}</button>`;
          })
          .join('')}
      </div>
      ${rosterCountHtml}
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
  if (selectedCarSpec) {
    bindGarageLiveryBooth(body, selectedCarSpec, racerProfile, callbacks);
  }
}

function renderP2PPeerRow(
  p: P2PSessionSnapshot['peers'][number],
  localSlot: number,
  carName: (id: string) => string,
): string {
  const isMe = p.slot === localSlot;
  const handleLabel = p.did && !p.handle.startsWith('@') ? `@${p.handle}` : p.handle;
  const peerAvatar = sanitizeBskyAvatarUrl(p.avatar);
  const avatarHtml = peerAvatar
    ? `<img class="lb-avatar" src="${escapeAttr(peerAvatar)}" alt="" />`
    : '';
  const rttText = p.isHost && isMe ? 'LOCAL' : p.connected ? `${p.rttMs || 1} ms` : '...';
  const statusText = p.connected ? (p.ready ? 'READY' : 'WAIT') : 'LINKING';
  return `
    <tr class="${isMe ? 'is-player' : ''}">
      <th>P${p.slot + 1}</th>
      <td>
        <span class="lb-driver">
          ${avatarHtml}
          <span>${escapeHtml(handleLabel)}</span>
          ${p.isHost ? '<span class="pds-badge">HOST</span>' : ''}
          ${isMe ? '<span class="pill">YOU</span>' : ''}
        </span>
      </td>
      <td>${escapeHtml(carName(p.carId))}</td>
      <td class="mono" data-peer-rtt="${p.slot}">${rttText}</td>
      <td><span class="pill ${p.connected && p.ready ? 'pill-live' : ''}">${statusText}</span></td>
    </tr>`;
}

function renderP2PHostAtprotoBox(
  snapshot: P2PSessionSnapshot,
  atprotoSession: AtprotoSessionInfo | null,
): string {
  if (snapshot.role !== 'host' || !snapshot.lobbyUri || !snapshot.inviteUrl) return '';
  return `
    <div class="ghost-section">
      <div class="ghost-label">1-CLICK SKYMATCH LIVE INVITE LINK (ZERO SERVER · ATPROTO JETSTREAM)</div>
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
  `;
}

function renderP2PHostManualBox(snapshot: P2PSessionSnapshot): string {
  if (snapshot.role !== 'host') return '';
  const offerFields = snapshot.manualOfferCode
    ? `
      <div class="copy-row">
        <input id="p2p-offer-code" type="text" readonly value="${escapeAttr(snapshot.manualOfferCode)}" aria-label="Host WebRTC Offer Code" />
        <span class="copy">
          <button type="button" class="btn copy-button" command="--copy" commandfor="p2p-offer-code">COPY OFFER</button>
          <span class="tip" role="status"></span>
        </span>
      </div>
      <div class="import-row">
        <input id="p2p-answer-input" name="p2pAnswer" type="text" aria-label="Guest WebRTC Answer Code" placeholder="Paste friend's SKMA1:... Answer code here" data-p2p-answer-input autocomplete="off" data-bwignore="true" />
        <button type="button" class="btn btn-primary" data-p2p-accept-answer>CONNECT</button>
      </div>
      <div class="import-feedback" role="status" data-p2p-answer-status></div>
    `
    : '';
  return `
    <div class="ghost-section">
      <div class="ghost-toolbar">
        <span class="ghost-label">DIRECT INVITE CODE (SKM1 / SKMA1 · WORKS WITHOUT BLUESKY LOGIN)</span>
        <button type="button" class="hud-chip-btn" data-p2p-gen-offer>
          ${snapshot.manualOfferCode ? 'REGENERATE OFFER' : '+ GENERATE SKM1 CODE'}
        </button>
      </div>
      ${offerFields}
    </div>
  `;
}

function renderP2PGuestAnswerBox(snapshot: P2PSessionSnapshot): string {
  if (snapshot.role !== 'guest' || !snapshot.manualAnswerCode || snapshot.connectedPeerCount > 0) {
    return '';
  }
  return `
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
  `;
}

interface P2PLobbyCallbacks {
  onCreateManualSlot: () => Promise<void>;
  onAcceptManualAnswer: (code: string) => Promise<{ ok: boolean; message: string }>;
  onPostInviteToBluesky: (
    inviteUrl: string,
  ) => Promise<{ ok: boolean; message: string; bskyUrl?: string }>;
  onChangeLocalCar: (carId: string) => void;
  onChangeTrack?: (trackId: string) => void;
  onPickNextTrack?: () => void;
  onPickRandomTrack?: () => void;
  onChangeRaceCc?: (raceCc: RaceCc) => void;
  onChangeLaps?: (laps: number) => void;
  onChangeAiCount?: (aiCount: number) => void;
  onChangeNoContact: (noContact: boolean) => void;
  onChangeDamageEnabled?: (damageEnabled: boolean) => void;
  onChangeRuleset?: (ruleset: 'standard' | 'elimination') => void;
  onToggleReady: () => void;
  onStartLiveRace: () => void;
  onLeaveLobby: () => Promise<void>;
}

function renderP2PHostRoomControls(
  snapshot: P2PSessionSnapshot,
  tracks: TrackDefinition[],
): string {
  if (snapshot.role !== 'host') return '';
  const trackOpts = tracks
    .map(
      (t) =>
        `<option value="${escapeAttr(t.id)}" ${t.id === snapshot.config.trackId ? 'selected' : ''}>${escapeHtml(t.name)}${t.isStunt ? ' ⚡' : t.isCustom ? ' 🛠️' : ''}</option>`,
    )
    .join('');
  const ccOpts = RACE_CC_LIST.map(
    (cc) =>
      `<option value="${cc}" ${cc === sanitizeRaceCc(snapshot.config.raceCc) ? 'selected' : ''}>${RACE_CC_META[cc].shortLabel}</option>`,
  ).join('');
  const lapOpts = [1, 3, 5, 10]
    .map(
      (n) =>
        `<option value="${n}" ${snapshot.config.laps === n ? 'selected' : ''}>${n} LAP${n === 1 ? '' : 'S'}</option>`,
    )
    .join('');
  const aiOpts = [
    [0, '0 AI (DUEL)'],
    [8, '+8 AI'],
    [16, '+16 AI'],
  ]
    .map(
      ([n, label]) =>
        `<option value="${n}" ${snapshot.config.aiCount === n ? 'selected' : ''}>${label}</option>`,
    )
    .join('');
  return `
    <div class="p2p-host-controls">
      <div class="p2p-host-track-row">
        <label class="p2p-ctrl-field p2p-ctrl-track" for="p2p-room-track">
          <span>CIRCUIT</span>
          <select id="p2p-room-track" data-p2p-room-track>${trackOpts}</select>
        </label>
        <button type="button" class="hud-chip-btn" data-p2p-next-track title="Cycle to next circuit">NEXT →</button>
        <button type="button" class="hud-chip-btn" data-p2p-random-track title="Pick random circuit">RANDOM</button>
      </div>
      <div class="p2p-host-opts-row">
        <label class="p2p-ctrl-field" for="p2p-room-cc">
          <span>CLASS</span>
          <select id="p2p-room-cc" data-p2p-room-cc>${ccOpts}</select>
        </label>
        <label class="p2p-ctrl-field" for="p2p-room-laps">
          <span>LAPS</span>
          <select id="p2p-room-laps" data-p2p-room-laps>${lapOpts}</select>
        </label>
        <label class="p2p-ctrl-field" for="p2p-room-ai">
          <span>AI PACK</span>
          <select id="p2p-room-ai" data-p2p-room-ai>${aiOpts}</select>
        </label>
      </div>
    </div>
  `;
}

function renderP2PLobbySeriesSection(
  seriesStandings: P2PSeriesEntry[] | undefined,
  seriesRaceCount: number | undefined,
): string {
  if (!seriesStandings || seriesStandings.length === 0 || !seriesRaceCount) return '';
  const rows = seriesStandings
    .slice(0, 8)
    .map(
      (s, i) => `
      <tr>
        <th>#${i + 1}</th>
        <td>${escapeHtml(s.handle)}</td>
        <td class="mono"><strong>${s.points} PTS</strong></td>
        <td class="mono">${s.wins}W</td>
      </tr>`,
    )
    .join('');
  return `
    <div class="ghost-section">
      <div class="ghost-label">SESSION SERIES STANDINGS (${seriesRaceCount} RACE${seriesRaceCount === 1 ? '' : 'S'} COMPLETED)</div>
      <div tabindex="0" role="region" aria-label="Session Series Standings" class="table-wrapper compact-table">
        <table class="lb-table">
          <thead><tr><th>RK</th><th>RACER</th><th>POINTS</th><th>WINS</th></tr></thead>
          <tbody>${rows}</tbody>
        </table>
      </div>
    </div>
  `;
}

function bindP2PLobbyEvents(
  body: HTMLElement,
  snapshot: P2PSessionSnapshot,
  trackName: string,
  atprotoSession: AtprotoSessionInfo | null,
  callbacks: P2PLobbyCallbacks,
): void {
  body.querySelector<HTMLSelectElement>('[data-p2p-my-car]')?.addEventListener('change', (e) => {
    callbacks.onChangeLocalCar((e.target as HTMLSelectElement).value);
  });
  body
    .querySelector<HTMLSelectElement>('[data-p2p-room-track]')
    ?.addEventListener('change', (e) => {
      callbacks.onChangeTrack?.((e.target as HTMLSelectElement).value);
    });
  body.querySelector<HTMLButtonElement>('[data-p2p-next-track]')?.addEventListener('click', () => {
    callbacks.onPickNextTrack?.();
  });
  body
    .querySelector<HTMLButtonElement>('[data-p2p-random-track]')
    ?.addEventListener('click', () => {
      callbacks.onPickRandomTrack?.();
    });
  body.querySelector<HTMLSelectElement>('[data-p2p-room-cc]')?.addEventListener('change', (e) => {
    callbacks.onChangeRaceCc?.(sanitizeRaceCc(Number((e.target as HTMLSelectElement).value)));
  });
  body.querySelector<HTMLSelectElement>('[data-p2p-room-laps]')?.addEventListener('change', (e) => {
    callbacks.onChangeLaps?.(Number((e.target as HTMLSelectElement).value));
  });
  body.querySelector<HTMLSelectElement>('[data-p2p-room-ai]')?.addEventListener('change', (e) => {
    callbacks.onChangeAiCount?.(Number((e.target as HTMLSelectElement).value));
  });
  body
    .querySelector<HTMLButtonElement>('[data-p2p-toggle-contact]')
    ?.addEventListener('click', () => {
      callbacks.onChangeNoContact(!snapshot.config.noContact);
    });
  body
    .querySelector<HTMLButtonElement>('[data-p2p-toggle-damage]')
    ?.addEventListener('click', () => {
      callbacks.onChangeDamageEnabled?.(!snapshot.config.damageEnabled);
    });
  body
    .querySelector<HTMLButtonElement>('[data-p2p-toggle-ruleset]')
    ?.addEventListener('click', () => {
      const next = snapshot.config.ruleset === 'elimination' ? 'standard' : 'elimination';
      callbacks.onChangeRuleset?.(next);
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
        ansStatus.textContent = 'Paste your friend’s SKMA1:... Answer code first.';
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
          trackName,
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

export function renderP2PLobbyDialog(
  body: HTMLElement,
  params: {
    snapshot: P2PSessionSnapshot;
    tracks: TrackDefinition[];
    cars: CarSpec[];
    atprotoSession: AtprotoSessionInfo | null;
    localCarId: string;
    seriesStandings?: P2PSeriesEntry[];
    seriesRaceCount?: number;
  },
  callbacks: P2PLobbyCallbacks,
): void {
  const { snapshot, tracks, cars, atprotoSession, localCarId, seriesStandings, seriesRaceCount } =
    params;
  const track = tracks.find((t) => t.id === snapshot.config.trackId) ?? tracks[0];
  const carName = (id: string) => cars.find((c) => c.id === id)?.name ?? id;
  const isHost = snapshot.role === 'host';
  const roleLabel = isHost ? 'HOST' : snapshot.role === 'guest' ? 'GUEST' : 'IDLE';
  const connectedOthers = snapshot.connectedPeerCount;
  const carOptions = renderGroupedCarOptions(cars, localCarId, ['A', 'C', 'B', 'D']);
  const peerRows = snapshot.peers
    .map((p) => renderP2PPeerRow(p, snapshot.localSlot, carName))
    .join('');

  const statusKind = snapshot.iceWarning ? 'err' : connectedOthers > 0 ? 'ok' : 'info';
  const aiMeta = snapshot.config.aiCount > 0 ? `+${snapshot.config.aiCount} AI` : 'HUMANS ONLY';
  const contactMeta = snapshot.config.noContact ? 'GHOST (NO CONTACT)' : 'FULL CONTACT';
  const damageMeta = snapshot.config.damageEnabled ? 'PIT DAMAGE ON' : 'DAMAGE OFF';
  const rulesetMeta = snapshot.config.ruleset === 'elimination' ? 'ELIMINATION KO' : 'STANDARD GP';
  const primaryFooterBtn = isHost
    ? `<button type="button" class="btn btn-primary" data-p2p-start-race ${connectedOthers === 0 ? 'disabled' : ''}>
        ${connectedOthers > 0 ? `START LIVE RACE (${connectedOthers + 1} DRIVERS)` : 'WAITING FOR AN OPPONENT TO CONNECT...'}
      </button>`
    : '<button type="button" class="btn btn-primary" data-p2p-toggle-ready>TOGGLE READY</button>';

  body.innerHTML = `
    <div class="p2p-room-head">
      <div>
        <strong>ROOM ${escapeHtml(snapshot.roomId || '---')}</strong>
        <span class="pill">${roleLabel}</span>
        <span class="pill">${escapeHtml(snapshot.visibility.toUpperCase())}</span>
        <span class="pill">${escapeHtml(snapshot.region.toUpperCase())}</span>
        <span class="pill ${connectedOthers > 0 ? 'pill-live' : ''}">${connectedOthers > 0 ? `SKYMATCH LIVE · ${snapshot.averageRttMs || 1}ms RTT` : 'AWAITING PEERS'}</span>
      </div>
      <div class="p2p-room-meta">
        <span>${escapeHtml(track.name)} · ${RACE_CC_META[sanitizeRaceCc(snapshot.config.raceCc)].shortLabel} · ${snapshot.config.laps} LAPS · ${aiMeta} · ${rulesetMeta} · ${contactMeta} · ${damageMeta}</span>
        ${
          isHost
            ? `<button type="button" class="hud-chip-btn" data-p2p-toggle-ruleset>
                ${rulesetMeta}
              </button>
              <button type="button" class="hud-chip-btn" data-p2p-toggle-contact>
                MODE: ${contactMeta}
              </button>
              <button type="button" class="hud-chip-btn" data-p2p-toggle-damage>
                ${damageMeta}
              </button>`
            : ''
        }
      </div>
    </div>

    <div class="lb-publish-notice" data-kind="${statusKind}" role="status">
      ${escapeHtml(snapshot.iceWarning ?? snapshot.signalingState)}
    </div>

    ${renderP2PHostRoomControls(snapshot, tracks)}
    ${renderP2PLobbySeriesSection(seriesStandings, seriesRaceCount)}
    ${renderP2PHostAtprotoBox(snapshot, atprotoSession)}
    ${renderP2PHostManualBox(snapshot)}
    ${renderP2PGuestAnswerBox(snapshot)}

    <div class="ghost-section">
      <div class="ghost-toolbar">
        <span class="ghost-label">LIVE GRID ROSTER (${snapshot.peers.length}/${snapshot.config.maxPlayers})</span>
        <label class="p2p-car-inline" for="p2p-my-car">
          <span>MY CAR</span>
          <select id="p2p-my-car" name="p2pMyCar" data-p2p-my-car>${carOptions}</select>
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
      ${primaryFooterBtn}
      <button type="button" class="btn btn-danger" data-p2p-leave>LEAVE LOBBY</button>
    </div>
  `;

  bindP2PLobbyEvents(body, snapshot, track.name, atprotoSession, callbacks);
}

function mountAppPasswordFields(
  fallbackBody: HTMLElement,
  handleInput: HTMLInputElement,
  statusEl: HTMLElement,
  onAppPassSignIn: (handle: string, appPassword: string, remember: boolean) => Promise<void>,
): void {
  if (fallbackBody.childElementCount > 0) return;
  fallbackBody.innerHTML = `
    <p class="auth-hint">
      Connects straight from your browser to your resolved PDS (zero server custody). Create a revocable App Password at
      <a href="https://bsky.app/settings/app-passwords" target="_blank" rel="noopener noreferrer">bsky.app/settings/app-passwords</a>.
    </p>
    <input id="auth-apppass" name="appPassword" type="password" aria-label="Bluesky App Password" placeholder="xxxx-xxxx-xxxx-xxxx (App Password)" autocomplete="off" data-bwignore="true" data-1p-ignore="true" data-lpignore="true" data-auth-apppass />
    <label class="auth-remember" for="auth-remember">
      <input id="auth-remember" name="rememberPds" type="checkbox" checked data-auth-remember />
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
        await onAppPassSignIn(h, pass, remember);
      } catch (err) {
        statusEl.textContent = err instanceof Error ? err.message : 'PDS sign-in failed';
        statusEl.dataset.state = 'err';
      }
    });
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

  const oauthHint = !oauthAvail.ok
    ? escapeHtml(oauthAvail.reason ?? '')
    : `Zero-custody OAuth 2.1 (${oauthAvail.mode === 'loopback' ? '127.0.0.1 loopback' : 'HTTPS'}) — DPoP keys stay in your browser.`;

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
      <div class="auth-hint">${oauthHint}</div>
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

  if (fallbackDetails.open) {
    mountAppPasswordFields(fallbackBody, handleInput, statusEl, callbacks.onAppPassSignIn);
  }
  fallbackDetails.addEventListener('toggle', () => {
    if (fallbackDetails.open) {
      mountAppPasswordFields(fallbackBody, handleInput, statusEl, callbacks.onAppPassSignIn);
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

interface DualSenseSettingsOption {
  status: DualSenseStatus;
  onConnect: () => void;
  onTest: () => void;
  onOpenControls?: () => void;
}

function renderDualSenseSettingsSection(
  settings: GameSettings,
  dualsense?: DualSenseSettingsOption,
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

function renderSettingSelectRow(
  id: string,
  label: string,
  currentValue: string,
  options: ReadonlyArray<readonly [string, string]>,
): string {
  const optsHtml = options
    .map(
      ([val, text]) =>
        `<option value="${val}" ${currentValue === val ? 'selected' : ''}>${text}</option>`,
    )
    .join('');
  return `
    <div class="setting-row">
      <label for="${id}">${label}</label>
      <select id="${id}">${optsHtml}</select>
    </div>
  `;
}

function renderSettingCheckboxRow(id: string, label: string, checked: boolean): string {
  return `
    <div class="setting-row">
      <label for="${id}">${label}</label>
      <input id="${id}" type="checkbox" ${checked ? 'checked' : ''} />
    </div>
  `;
}

function bindSettingsFormEvents(
  body: HTMLElement,
  onChange: (patch: Partial<GameSettings>) => void,
  dualsense?: DualSenseSettingsOption,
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
  body.querySelector<HTMLInputElement>('#set-damage')!.addEventListener('change', (e) => {
    onChange({ damageEnabled: (e.target as HTMLInputElement).checked });
  });
  body.querySelector<HTMLSelectElement>('#set-unit')!.addEventListener('change', (e) => {
    onChange({ speedUnit: (e.target as HTMLSelectElement).value as 'kmh' | 'mph' });
  });
  body.querySelector<HTMLInputElement>('#set-shake')!.addEventListener('change', (e) => {
    onChange({ cameraShake: (e.target as HTMLInputElement).checked });
  });
  body.querySelector<HTMLInputElement>('#set-corner-callouts')!.addEventListener('change', (e) => {
    onChange({ cornerCallouts: (e.target as HTMLInputElement).checked });
  });
  body.querySelector<HTMLInputElement>('#set-prox-radar')!.addEventListener('change', (e) => {
    onChange({ proximityRadar: (e.target as HTMLInputElement).checked });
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
  body.querySelector<HTMLInputElement>('#set-clip-buf')?.addEventListener('change', (e) => {
    onChange({ instantClipBuffer: (e.target as HTMLInputElement).checked });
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
  dualsense?: DualSenseSettingsOption,
): void {
  const hapticPct = Math.round((settings.hapticsIntensity ?? 0.9) * 100);
  body.innerHTML = `
    <div class="setting-row">
      <label for="set-tag">Racer Tag (Offline / Local)</label>
      <input id="set-tag" type="text" maxlength="12" value="${escapeAttr(settings.playerTag)}" />
    </div>
    ${renderSettingCheckboxRow('set-retro', "Retro '94 / CRT Filter", settings.retroFilter)}
    ${renderSettingSelectRow('set-aspect', 'Aspect Ratio Frame', settings.aspectPreset, [
      ['auto', 'Full Window (Auto)'],
      ['4:3', '4:3 Arcade Cabinet'],
      ['16:9', '16:9 Widescreen'],
      ['21:9', '21:9 Ultrawide'],
      ['32:9', '32:9 Super-Ultrawide'],
    ])}
    ${renderSettingSelectRow('set-cam', 'Default Camera', settings.cameraMode, [
      ['chase-far', 'Chase Far'],
      ['chase-close', 'Chase Close'],
      ['hood', 'Hood / Bumper'],
      ['cockpit', 'Cockpit'],
    ])}
    ${renderSettingCheckboxRow('set-manual', 'Manual Gears (Q / E or L1 / R1)', settings.manualTransmission)}
    ${renderSettingCheckboxRow('set-damage', 'Arcade Damage & Pit Repair Strip', settings.damageEnabled)}
    ${renderSettingSelectRow('set-unit', 'Speed Units', settings.speedUnit, [
      ['kmh', 'KM/H'],
      ['mph', 'MPH'],
    ])}
    ${renderSettingCheckboxRow('set-shake', 'Camera Shake', settings.cameraShake)}
    ${renderSettingCheckboxRow('set-corner-callouts', 'Corner & Hazard Callouts (Sega Rally HUD)', settings.cornerCallouts)}
    ${renderSettingCheckboxRow('set-prox-radar', 'Blind-Spot Proximity Radar', settings.proximityRadar)}
    ${renderSettingCheckboxRow('set-haptics', 'Controller Haptics (DualSense / Gamepad)', settings.hapticsEnabled)}
    <div class="setting-row">
      <label for="set-haptics-str">Controller Rumble Strength (<span data-haptics-pct>${hapticPct}%</span>)</label>
      <input id="set-haptics-str" type="range" min="0" max="1" step="0.05" value="${settings.hapticsIntensity}" />
    </div>
    ${renderDualSenseSettingsSection(settings, dualsense)}
    ${renderSettingSelectRow(
      'set-touch',
      'On-Screen Touch Controls (Mobile / Tablet)',
      settings.touchControls,
      [
        ['auto', 'Auto (Touch Devices)'],
        ['on', 'Always On'],
        ['off', 'Off'],
      ],
    )}
    ${renderSettingCheckboxRow('set-autopub', 'Auto-Publish Time Attack PBs to PDS', settings.autoPublishLaps)}
    ${renderSettingCheckboxRow(
      'set-clip-buf',
      'Rolling 6s Instant Replay Clip Buffer (Desktop WebM)',
      Boolean(settings.instantClipBuffer),
    )}
    <div class="setting-row">
      <label for="set-relay">ATProto Relay URL (Global Discovery)</label>
      <input id="set-relay" type="text" placeholder="https://relay1.us-east.bsky.network" value="${escapeAttr(settings.atprotoRelayUrl)}" />
    </div>
    <div class="setting-row">
      <label for="set-referee">ATProto Referee Worker URL (Live Pacing · clear to disable)</label>
      <input id="set-referee" type="text" placeholder="https://circuit-ref.mike10010100.com" value="${escapeAttr(settings.refereeUrl)}" />
    </div>
    ${renderSettingCheckboxRow(
      'set-vr-lock',
      `VR Cockpit Horizon Lock (${vrSupported ? 'WebXR Ready' : 'No Headset Detected'})`,
      settings.vrHorizonLock,
    )}
    <div class="setting-row">
      <label for="set-sfx">SFX Volume</label>
      <input id="set-sfx" type="range" min="0" max="1" step="0.05" value="${settings.sfxVolume}" />
    </div>
    <div class="setting-row">
      <label for="set-music">Music Volume</label>
      <input id="set-music" type="range" min="0" max="1" step="0.05" value="${settings.musicVolume}" />
    </div>
    ${renderSettingCheckboxRow('set-mute', 'Mute All Audio', settings.muted)}
  `;

  bindSettingsFormEvents(body, onChange, dualsense);
}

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
  dailyChallenge?: DailyChallengeInfo | null,
): string {
  if (scope === 'local') {
    return '<span class="pill">LOCAL INDEXEDDB · ATPROTO SCHEMA</span>';
  }
  if (scope === 'daily' && dailyChallenge) {
    return `<span class="pill pill-live">DRAND #${dailyChallenge.round} · ${escapeHtml(dailyChallenge.dateUtc)}</span>`;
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
  if (scope === 'daily') {
    return `No drand-anchored Daily Circuit laps discovered yet on ${safeName}. Click the DAILY button on the menu to set today's benchmark!`;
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

function buildOtherTracksHint(
  recordsLength: number,
  recordedLocalTrackIds: string[],
  activeTrackId: string,
  tracks: TrackDefinition[],
): string {
  if (recordsLength > 0) return '';
  const otherLocalTracks = recordedLocalTrackIds
    .filter((tid) => tid !== activeTrackId)
    .map((tid) => tracks.find((t) => t.id === tid))
    .filter((t): t is TrackDefinition => Boolean(t));
  if (otherLocalTracks.length === 0) return '';
  const btns = otherLocalTracks
    .slice(0, 5)
    .map(
      (t) =>
        `<button type="button" class="hud-chip-btn" data-jump-track="${escapeAttr(t.id)}">${escapeHtml(t.name)}</button>`,
    )
    .join(' ');
  return `<div class="lb-other-tracks">Saved runs on other circuits: ${btns}</div>`;
}

function bindGhostLeaderboardEvents(
  body: HTMLElement,
  ctx: {
    records: LapRecord[];
    syncStatus: AtprotoSyncStatus;
    atprotoSession: AtprotoSessionInfo | null;
    activeTrackName: string;
    carName: (id: string) => string;
    myShareRecord: LapRecord | undefined;
    shareUrl: string;
  },
  callbacks: GhostDialogCallbacks,
): void {
  body.querySelectorAll<HTMLButtonElement>('[data-lb-scope]').forEach((btn) => {
    btn.addEventListener('click', () =>
      callbacks.onSelectScope(btn.dataset.lbScope as LeaderboardScope),
    );
  });
  body.querySelector<HTMLButtonElement>('[data-sync-more]')?.addEventListener('click', () => {
    callbacks.onSyncMore(!ctx.syncStatus.hasMoreRepos);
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
      const rec = ctx.records[Number(btn.dataset.raceLbIdx)];
      if (rec) callbacks.onRaceLeaderboardGhost(rec);
    });
  });
  body.querySelectorAll<HTMLButtonElement>('[data-watch-lb-idx]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const rec = ctx.records[Number(btn.dataset.watchLbIdx)];
      if (rec) callbacks.onWatchProofReplay(rec);
    });
  });
  body.querySelectorAll<HTMLButtonElement>('[data-publish-lb-idx]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const rec = ctx.records[Number(btn.dataset.publishLbIdx)];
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
      if (!ctx.myShareRecord || !ctx.shareUrl) return;
      if (!ctx.atprotoSession) {
        const { text } = buildBlueskyChallengePost({
          trackName: ctx.activeTrackName,
          carName: ctx.carName(ctx.myShareRecord.carId),
          lapTimeStr: formatLapTime(ctx.myShareRecord.lapMs),
          shareUrl: ctx.shareUrl,
        });
        window.open(buildBlueskyIntentUrl(text), '_blank', 'noopener,noreferrer');
        chStatus.textContent = 'Opened Bluesky post composer!';
        chStatus.dataset.state = 'ok';
        return;
      }
      chStatus.textContent = 'Posting challenge to your Bluesky PDS...';
      chStatus.dataset.state = 'ok';
      const res = await callbacks.onPostChallenge(ctx.myShareRecord, ctx.shareUrl);
      if (res.ok && res.bskyUrl) {
        setPostedLinkStatus(chStatus, res.bskyUrl);
      } else {
        chStatus.textContent = res.message;
        chStatus.dataset.state = res.ok ? 'ok' : 'err';
      }
    });

  const statusEl = body.querySelector<HTMLElement>('[data-ghost-import-status]')!;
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
    dailyChallenge?: DailyChallengeInfo | null;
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
    dailyChallenge,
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

  const statusPill = buildLeaderboardStatusPill(scope, syncStatus, dailyChallenge);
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
  const otherTracksHint = buildOtherTracksHint(
    records.length,
    recordedLocalTrackIds,
    activeTrack.id,
    tracks,
  );
  const publishNoticeHtml = publishNotice
    ? `<div class="lb-publish-notice" data-kind="${escapeAttr(publishNotice.kind)}" role="status">${escapeHtml(publishNotice.text)}</div>`
    : '';
  const tableRows =
    records.length === 0
      ? `<tr><td colspan="5" class="lb-empty">${emptyMsg}${otherTracksHint}</td></tr>`
      : records
          .map((r, i) => renderLeaderboardRow(r, i, { scope, atprotoSession, carName }))
          .join('');
  const authNudge = !atprotoSession
    ? '<button type="button" class="hud-chip-btn lb-signin-nudge" data-lb-open-auth>SIGN IN WITH BLUESKY</button>'
    : `<span class="lb-signed-tag">@${escapeHtml(atprotoSession.handle)}</span>`;

  body.innerHTML = `
    <div class="lb-scope-tabs" role="tablist" aria-label="Leaderboard source">
      <button type="button" class="filter-chip ${scope === 'global' ? 'active' : ''}" data-lb-scope="global">GLOBAL (ATPROTO)</button>
      <button type="button" class="filter-chip ${scope === 'following' ? 'active' : ''}" data-lb-scope="following">FOLLOWING</button>
      <button type="button" class="filter-chip ${scope === 'daily' ? 'active' : ''}" data-lb-scope="daily">TODAY'S DAILY</button>
      <button type="button" class="filter-chip ${scope === 'local' ? 'active' : ''}" data-lb-scope="local">LOCAL (DEVICE)</button>
      ${authNudge}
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

  bindGhostLeaderboardEvents(
    body,
    {
      records,
      syncStatus,
      atprotoSession,
      activeTrackName: activeTrack.name,
      carName,
      myShareRecord,
      shareUrl,
    },
    callbacks,
  );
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
