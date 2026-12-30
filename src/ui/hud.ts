import '../styles/racecraft.css';
import {
  formatGamepadBindingShort,
  formatKeyCode,
  resolvePromptFamily,
  type ControlBindings,
} from '../input/bindings';
import { computeSplitViewports } from '../render/splitScreen';
import type { P2PSeriesEntry } from '../net/protocol';
import { getPitStripBounds } from '../sim/damage';
import {
  computeProximityContacts,
  computeSectorSplitFeedback,
  computeUpcomingRacecraftCue,
  type ProximityRadarState,
  type RacecraftCallout,
} from '../sim/racecraft';
import {
  LAUNCH_OVERREV_MIN,
  LAUNCH_SWEET_MAX,
  LAUNCH_SWEET_MIN,
  RaceSimulation,
} from '../sim/raceState';
import { getActiveSurfaceAtS, RACE_CC_META } from '../sim/surface';
import type { ActiveSurfaceKind, CameraMode, GameSettings, ParMedal } from '../sim/types';
import type { ChampionshipSession } from '../storage/saveData';
import { escapeAttr, formatLapTime, ordinalSuffix } from './format';

export { formatLapTime, ordinalSuffix } from './format';

function escapeHtml(s: string): string {
  return escapeAttr(s);
}

const CAMERA_LABELS: Record<CameraMode, string> = {
  'chase-far': 'CHASE FAR',
  'chase-close': 'CHASE CLOSE',
  hood: 'HOOD CAM',
  cockpit: 'COCKPIT',
};

const PLAYER_COLORS = ['#ff4d5a', '#00d9ff', '#38e882', '#ffb703'];

export interface ReplayInspectHudState {
  handle: string;
  carName: string;
  claimedLapMs: number;
  tick: number;
  totalTicks: number;
  steer: number; // -1..1
  throttle: number; // 0..1
  brake: number; // 0..1
  drift: boolean;
  speedMult: 1 | 2;
  chainPreviewHex: string;
  anchor?: string;
  tasSuspect?: boolean;
  finished: boolean;
}

export interface P2PFinishHudState {
  role: 'host' | 'guest';
  roomId: string;
  hostHandle: string;
  connectedHumans: number;
  finishedHumans: number;
  totalHumans: number;
  localReady: boolean;
  nextTrackName: string;
  seriesRaceCount: number;
  seriesStandings: P2PSeriesEntry[];
  canPostSeriesToBluesky?: boolean;
  version: number;
}

export interface HudActions {
  onPause: () => void;
  onRestart: () => void;
  onMenu: () => void;
  onCycleCamera: (slot: number) => void;
  onNextChampionshipRound: () => void;
  onOpenGhostDialog: () => void;
  onP2PRematch?: () => void;
  onP2PNextTrack?: () => void;
  onP2PReturnLobby?: () => void;
  onP2PToggleReady?: () => void;
  onP2PLeaveRoom?: () => void;
  onP2PPostSeries?: () => Promise<{ ok: boolean; message: string; bskyUrl?: string }>;
  onToggleReplaySpeed?: () => void;
  onRestartReplayInspect?: () => void;
  onExitReplayInspect?: () => void;
}

export interface HudUpdateContext {
  isNewBestLap: boolean;
  playerCameraModes: CameraMode[];
  lookBackActive?: boolean;
  finalLapBannerActive?: boolean;
  referenceSectorMs?: number[] | null;
  personalBestSectorMs?: number[] | null;
  ghostLabel: string | null;
  ghostDeltaMs: number | null;
  hasRecordedGhost: boolean;
  lapToast?: { text: string; kind: 'info' | 'ok' | 'err' } | null;
  p2pBadge?: string | null;
  p2pFinish?: P2PFinishHudState | null;
  replayInspect?: ReplayInspectHudState | null;
  championship: ChampionshipSession | null;
  finishUnlocks?: {
    tracks: string[];
    cars: string[];
    medal: ParMedal;
    cupRank?: number;
    cupMedal?: ParMedal;
  };
}

interface SplitPaneRefs {
  posEl: HTMLElement;
  ordEl: HTMLElement;
  lapEl: HTMLElement;
  speedEl: HTMLElement;
  unitEl: HTMLElement;
  gearEl: HTMLElement;
  tachEl: HTMLElement;
  healthWrapEl: HTMLElement;
  healthEl: HTMLElement;
  camBtn: HTMLButtonElement;
  chipEl: HTMLElement;
  lastChip: string;
}

export class RaceHud {
  private root: HTMLElement;
  private actions: HudActions;

  private singleLayerEl!: HTMLElement;
  private splitLayerEl!: HTMLElement;
  private posEl!: HTMLElement;
  private posOrdEl!: HTMLElement;
  private totalCarsEl!: HTMLElement;
  private lapEl!: HTMLElement;
  private curTimeEl!: HTMLElement;
  private bestTimeEl!: HTMLElement;
  private ghostRowEl!: HTMLElement;
  private ghostLabelEl!: HTMLElement;
  private ghostDeltaEl!: HTMLElement;
  private speedEl!: HTMLElement;
  private unitEl!: HTMLElement;
  private gearEl!: HTMLElement;
  private tachBarEl!: HTMLElement;
  private tachSegEls: HTMLElement[] = [];
  private healthWrapEl!: HTMLElement;
  private healthLabelEl!: HTMLElement;
  private healthPctEl!: HTMLElement;
  private healthFillEl!: HTMLElement;
  private driftBarEl!: HTMLElement;
  private camBtnEl!: HTMLButtonElement;
  private ghostBtnEl!: HTMLButtonElement;
  private modeBadgeEl!: HTMLElement;
  private calloutEl!: HTMLElement;
  private sectorPopupEl!: HTMLElement;
  private rearviewBadgeEl!: HTMLElement;
  private lapToastEl!: HTMLElement;
  private centerBannerEl!: HTMLElement;
  private statusChipsEl!: HTMLElement;
  private finishOverlayEl!: HTMLElement;
  private hintsEl!: HTMLElement;
  private launchHintEl!: HTMLElement;
  private radarWrapEl!: HTMLElement;
  private radarCanvas!: HTMLCanvasElement;
  private radarCtx!: CanvasRenderingContext2D;
  private proxLeftEl!: HTMLElement;
  private proxRightEl!: HTMLElement;
  private proofCamEl!: HTMLElement;
  private proofCamMetaEl!: HTMLElement;
  private proofCamHashEl!: HTMLElement;
  private proofCamSteerFillEl!: HTMLElement;
  private proofCamGasFillEl!: HTMLElement;
  private proofCamBrkFillEl!: HTMLElement;
  private proofCamDriftEl!: HTMLElement;
  private proofCamProgEl!: HTMLElement;
  private proofCamSpeedBtn!: HTMLButtonElement;
  private minimapCanvas!: HTMLCanvasElement;
  private minimapCtx!: CanvasRenderingContext2D;
  private minimapStaticCanvas!: HTMLCanvasElement;
  private minimapStaticCtx!: CanvasRenderingContext2D;
  private minimapBounds = { minX: 0, maxX: 1, minZ: 0, maxZ: 1, scale: 1, ox: 0, oz: 0 };

  private splitPanes: SplitPaneRefs[] = [];
  private isSplitActive = false;

  private lastCountdownShown = '';
  private lastChipsHtml = '';
  private lastCalloutKey = '';
  private lastSectorCount = 0;
  private sectorPopupUntilMs = 0;
  private lastToastKey = '';
  private lastMinimapDrawMs = 0;
  private lastRadarDrawMs = 0;
  private lastLitTachSegs = -1;
  private lastRedlineShift = false;
  private lastLaunchMode = '';
  private lastFinishRenderKey = '';

  constructor(root: HTMLElement, actions: HudActions) {
    this.root = root;
    this.actions = actions;
    this.buildDom();
  }

  private buildDom(): void {
    this.root.innerHTML = `
      <div class="hud-single" data-hud-single>
        <div class="hud-top-left">
          <div class="hud-pos-card">
            <div class="hud-pos-main"><span data-pos>1</span><span class="hud-pos-ord" data-ord>ST</span></div>
            <div class="hud-pos-total">/ <span data-total>24</span></div>
          </div>
          <div class="hud-time-card">
            <div class="hud-lap-row">LAP <strong data-lap>1 / 3</strong></div>
            <div class="hud-timer-row"><span>TIME</span><strong data-cur-time>00:00.00</strong></div>
            <div class="hud-timer-row muted"><span>BEST</span><strong data-best-time>--:--.--</strong></div>
            <div class="hud-timer-row ghost-row hidden" data-ghost-row>
              <span data-ghost-label>GHOST</span>
              <strong data-ghost-delta>0.00s</strong>
            </div>
          </div>
        </div>

        <div class="hud-top-center">
          <div class="hud-mode-badge hidden" data-mode-badge></div>
          <div class="hud-rearview-badge hidden" data-rearview-badge>◄ REAR VIEW ►</div>
          <div class="hud-callout hidden" data-callout aria-hidden="true"></div>
          <div class="hud-sector-popup hidden" data-sector-popup role="status"></div>
          <div class="hud-lap-toast hidden" role="status" data-lap-toast></div>
          <div class="hud-status-chips" data-status-chips></div>
        </div>

        <div class="hud-top-right">
          <div class="hud-quick-btns">
            <button type="button" class="hud-chip-btn hidden" data-ghost-btn title="View Leaderboard & Share Ghost Code">GHOST CODE</button>
            <button type="button" class="hud-chip-btn" data-cam-btn title="Cycle Camera (C)">CAM: CHASE FAR</button>
            <button type="button" class="hud-chip-btn" data-pause-btn title="Pause (Esc / P)">PAUSE</button>
          </div>
          <canvas class="hud-minimap" width="148" height="148" aria-label="Track minimap"></canvas>
          <div class="hud-radar-wrap" data-radar-wrap data-active="0">
            <canvas class="hud-radar" width="76" height="76" aria-hidden="true"></canvas>
          </div>
        </div>

        <div class="hud-prox-edge left" data-prox-left aria-hidden="true"></div>
        <div class="hud-prox-edge right" data-prox-right aria-hidden="true"></div>

        <div class="hud-bottom-left" data-hints>
          <span><kbd>W</kbd>/<kbd>↑</kbd> GAS</span>
          <span><kbd>A</kbd><kbd>D</kbd>/<kbd>←</kbd><kbd>→</kbd> STEER</span>
          <span><kbd>SPACE</kbd> DRIFT</span>
          <span><kbd>C</kbd> CAM</span>
          <span><kbd>R</kbd> RESTART</span>
          <span><kbd>ESC</kbd> PAUSE</span>
        </div>

        <div class="proof-cam-panel hidden" data-proof-cam>
          <div class="proof-cam-head">
            <span class="proof-cam-title" data-pc-meta>PROOF CAM · 120 HZ</span>
            <span class="proof-cam-hash" data-pc-hash>SHA256:--------</span>
          </div>
          <div class="proof-cam-steer-row">
            <span>L</span>
            <div class="proof-cam-steer-track">
              <div class="proof-cam-steer-mid"></div>
              <div class="proof-cam-steer-thumb" data-pc-steer></div>
            </div>
            <span>R</span>
          </div>
          <div class="proof-cam-pedals">
            <div class="proof-cam-meter"><span>GAS</span><div class="proof-cam-bar"><i class="gas" data-pc-gas></i></div></div>
            <div class="proof-cam-meter"><span>BRK</span><div class="proof-cam-bar"><i class="brk" data-pc-brk></i></div></div>
            <span class="proof-cam-drift" data-pc-drift>DRIFT</span>
          </div>
          <div class="proof-cam-foot">
            <span class="proof-cam-prog" data-pc-prog>TICK 0 / 0</span>
            <div class="proof-cam-btns">
              <button type="button" class="hud-chip-btn" data-pc-speed>1X</button>
              <button type="button" class="hud-chip-btn" data-pc-restart>REPLAY</button>
              <button type="button" class="hud-chip-btn" data-pc-exit>EXIT</button>
            </div>
          </div>
        </div>

        <div class="hud-bottom-right">
          <div class="hud-launch-hint hidden" data-launch-hint>REV INTO GREEN FOR BOOST</div>
          <div class="hud-tach-wrap">
            <div class="hud-tach-leds" data-tach>
              ${Array.from({ length: 16 }, (_, idx) => {
                const band = idx >= 13 ? 'red' : idx >= 10 ? 'gold' : idx >= 5 ? 'cyan' : 'green';
                const launchZone = idx >= 10 && idx <= 13 ? ' data-launch-zone="1"' : '';
                return `<i class="hud-tach-seg" data-band="${band}"${launchZone}></i>`;
              }).join('')}
            </div>
          </div>
          <div class="hud-speed-row">
            <div class="hud-gear-badge" data-gear>1</div>
            <div class="hud-speed-block">
              <span class="hud-speed-num" data-speed>000</span>
              <span class="hud-speed-unit" data-unit>KM/H</span>
            </div>
          </div>
          <div class="hud-health-wrap hidden" data-health-wrap role="meter" aria-label="Chassis Integrity" aria-valuemin="0" aria-valuemax="100" aria-valuenow="100">
            <div class="hud-health-head">
              <span class="hud-health-label" data-health-label>CHASSIS</span>
              <span class="hud-health-pct" data-health-pct>100%</span>
            </div>
            <div class="hud-health-track">
              <div class="hud-health-fill" data-health-fill style="width:100%"></div>
            </div>
          </div>
          <div class="hud-drift-wrap">
            <div class="hud-drift-fill" data-drift></div>
          </div>
        </div>
      </div>

      <div class="hud-split-layer hidden" data-hud-split></div>

      <div class="hud-center-overlay">
        <div class="hud-center-banner hidden" data-center-banner></div>
      </div>

      <div class="hud-finish-overlay hidden" data-finish></div>
    `;

    this.singleLayerEl = this.root.querySelector('[data-hud-single]')!;
    this.splitLayerEl = this.root.querySelector('[data-hud-split]')!;
    this.posEl = this.root.querySelector('[data-pos]')!;
    this.posOrdEl = this.root.querySelector('[data-ord]')!;
    this.totalCarsEl = this.root.querySelector('[data-total]')!;
    this.lapEl = this.root.querySelector('[data-lap]')!;
    this.curTimeEl = this.root.querySelector('[data-cur-time]')!;
    this.bestTimeEl = this.root.querySelector('[data-best-time]')!;
    this.ghostRowEl = this.root.querySelector('[data-ghost-row]')!;
    this.ghostLabelEl = this.root.querySelector('[data-ghost-label]')!;
    this.ghostDeltaEl = this.root.querySelector('[data-ghost-delta]')!;
    this.speedEl = this.root.querySelector('[data-speed]')!;
    this.unitEl = this.root.querySelector('[data-unit]')!;
    this.gearEl = this.root.querySelector('[data-gear]')!;
    this.tachBarEl = this.root.querySelector('[data-tach]')!;
    this.tachSegEls = Array.from(this.tachBarEl.querySelectorAll<HTMLElement>('.hud-tach-seg'));
    this.healthWrapEl = this.root.querySelector('[data-health-wrap]')!;
    this.healthLabelEl = this.root.querySelector('[data-health-label]')!;
    this.healthPctEl = this.root.querySelector('[data-health-pct]')!;
    this.healthFillEl = this.root.querySelector('[data-health-fill]')!;
    this.driftBarEl = this.root.querySelector('[data-drift]')!;
    this.camBtnEl = this.root.querySelector('[data-cam-btn]')!;
    this.ghostBtnEl = this.root.querySelector('[data-ghost-btn]')!;
    this.modeBadgeEl = this.root.querySelector('[data-mode-badge]')!;
    this.calloutEl = this.root.querySelector('[data-callout]')!;
    this.sectorPopupEl = this.root.querySelector('[data-sector-popup]')!;
    this.rearviewBadgeEl = this.root.querySelector('[data-rearview-badge]')!;
    this.lapToastEl = this.root.querySelector('[data-lap-toast]')!;
    this.centerBannerEl = this.root.querySelector('[data-center-banner]')!;
    this.statusChipsEl = this.root.querySelector('[data-status-chips]')!;
    this.finishOverlayEl = this.root.querySelector('[data-finish]')!;
    this.hintsEl = this.root.querySelector('[data-hints]')!;
    this.launchHintEl = this.root.querySelector('[data-launch-hint]')!;
    this.radarWrapEl = this.root.querySelector('[data-radar-wrap]')!;
    this.radarCanvas = this.root.querySelector('.hud-radar')!;
    this.radarCtx = this.radarCanvas.getContext('2d')!;
    this.proxLeftEl = this.root.querySelector('[data-prox-left]')!;
    this.proxRightEl = this.root.querySelector('[data-prox-right]')!;
    this.proofCamEl = this.root.querySelector('[data-proof-cam]')!;
    this.proofCamMetaEl = this.root.querySelector('[data-pc-meta]')!;
    this.proofCamHashEl = this.root.querySelector('[data-pc-hash]')!;
    this.proofCamSteerFillEl = this.root.querySelector('[data-pc-steer]')!;
    this.proofCamGasFillEl = this.root.querySelector('[data-pc-gas]')!;
    this.proofCamBrkFillEl = this.root.querySelector('[data-pc-brk]')!;
    this.proofCamDriftEl = this.root.querySelector('[data-pc-drift]')!;
    this.proofCamProgEl = this.root.querySelector('[data-pc-prog]')!;
    this.proofCamSpeedBtn = this.root.querySelector('[data-pc-speed]')!;
    this.minimapCanvas = this.root.querySelector('.hud-minimap')!;
    this.minimapCtx = this.minimapCanvas.getContext('2d')!;
    this.minimapStaticCanvas = document.createElement('canvas');
    this.minimapStaticCanvas.width = this.minimapCanvas.width;
    this.minimapStaticCanvas.height = this.minimapCanvas.height;
    this.minimapStaticCtx = this.minimapStaticCanvas.getContext('2d')!;

    this.camBtnEl.addEventListener('click', () => this.actions.onCycleCamera(0));
    this.ghostBtnEl.addEventListener('click', () => this.actions.onOpenGhostDialog());
    this.root
      .querySelector('[data-pause-btn]')!
      .addEventListener('click', () => this.actions.onPause());
    this.proofCamSpeedBtn.addEventListener('click', () => this.actions.onToggleReplaySpeed?.());
    this.root
      .querySelector('[data-pc-restart]')!
      .addEventListener('click', () => this.actions.onRestartReplayInspect?.());
    this.root
      .querySelector('[data-pc-exit]')!
      .addEventListener('click', () => this.actions.onExitReplayInspect?.());
  }

  show(): void {
    this.root.classList.remove('hidden');
  }

  hide(): void {
    this.root.classList.add('hidden');
  }

  setControlHints(bindings: ControlBindings, activePad: Gamepad | null): void {
    if (activePad) {
      const fam = resolvePromptFamily(bindings.buttonPromptStyle, activePad.id);
      const fmt = (list: ControlBindings['gamepad']['throttle']) =>
        list.length > 0
          ? list
              .slice(0, 2)
              .map((b) => `<kbd>${escapeHtml(formatGamepadBindingShort(b, fam))}</kbd>`)
              .join('/')
          : '<kbd>—</kbd>';
      const gas = bindings.autoAccelerate ? '<kbd>AUTO</kbd>' : fmt(bindings.gamepad.throttle);
      const brk = fmt(bindings.gamepad.brake);
      const drf = fmt(bindings.gamepad.drift);
      const cam = fmt(bindings.gamepad.camera);
      const pau = fmt(bindings.gamepad.pause);
      this.hintsEl.innerHTML =
        `<span>${gas} GAS</span>` +
        `<span>${brk} BRAKE</span>` +
        `<span>${drf} DRIFT</span>` +
        `<span>${cam} CAM</span>` +
        `<span>${pau} PAUSE</span>`;
      return;
    }
    const fmtK = (list: string[]) =>
      list.length > 0
        ? list
            .slice(0, 2)
            .map((k) => `<kbd>${escapeHtml(formatKeyCode(k))}</kbd>`)
            .join('/')
        : '<kbd>—</kbd>';
    const gas = bindings.autoAccelerate ? '<kbd>AUTO</kbd>' : fmtK(bindings.keyboard.throttle);
    const left = bindings.keyboard.steerLeft[0]
      ? formatKeyCode(bindings.keyboard.steerLeft[0])
      : 'A';
    const right = bindings.keyboard.steerRight[0]
      ? formatKeyCode(bindings.keyboard.steerRight[0])
      : 'D';
    const drf = fmtK(bindings.keyboard.drift.slice(0, 1));
    const cam = fmtK(bindings.keyboard.camera.slice(0, 1));
    const rst = fmtK(bindings.keyboard.restart.slice(0, 1));
    const pau = fmtK(bindings.keyboard.pause.slice(0, 1));
    this.hintsEl.innerHTML =
      `<span>${gas} GAS</span>` +
      `<span><kbd>${escapeHtml(left)}</kbd><kbd>${escapeHtml(right)}</kbd> STEER</span>` +
      `<span>${drf} DRIFT</span>` +
      `<span>${cam} CAM</span>` +
      `<span>${rst} RESTART</span>` +
      `<span>${pau} PAUSE</span>`;
  }

  private updateSingleModeBadge(
    sim: RaceSimulation,
    ctx?: { championship?: ChampionshipSession | null },
  ): void {
    const ccMeta = RACE_CC_META[sim.raceCc];
    this.modeBadgeEl.dataset.cc = String(sim.raceCc);
    if (sim.config.timeAttack) {
      this.modeBadgeEl.textContent = `${ccMeta.shortLabel} · TIME ATTACK · HOT LAP`;
    } else if (ctx?.championship) {
      this.modeBadgeEl.textContent = `${ccMeta.shortLabel} · ROUND ${ctx.championship.currentRound + 1}/${ctx.championship.trackIds.length} · ${ctx.championship.cupName}`;
    } else {
      this.modeBadgeEl.textContent = ccMeta.label;
    }
    this.modeBadgeEl.classList.remove('hidden');
  }

  private computeMinimapBounds(sim: RaceSimulation): void {
    let minX = Infinity;
    let maxX = -Infinity;
    let minZ = Infinity;
    let maxZ = -Infinity;
    for (const s of sim.spline.samples) {
      if (s.pos.x < minX) minX = s.pos.x;
      if (s.pos.x > maxX) maxX = s.pos.x;
      if (s.pos.z < minZ) minZ = s.pos.z;
      if (s.pos.z > maxZ) maxZ = s.pos.z;
    }
    const pad = 16;
    const avail = this.minimapCanvas.width - pad * 2;
    const spanX = Math.max(1, maxX - minX);
    const spanZ = Math.max(1, maxZ - minZ);
    const scale = avail / Math.max(spanX, spanZ);
    const ox = pad + (avail - spanX * scale) * 0.5;
    const oz = pad + (avail - spanZ * scale) * 0.5;
    this.minimapBounds = { minX, maxX, minZ, maxZ, scale, ox, oz };
  }

  resetForRace(
    sim: RaceSimulation,
    settings: GameSettings,
    ctx?: { championship?: ChampionshipSession | null },
  ): void {
    this.lastFinishRenderKey = '';
    this.lastCountdownShown = '';
    this.lastChipsHtml = '';
    this.lastCalloutKey = '';
    this.lastSectorCount = 0;
    this.sectorPopupUntilMs = 0;
    this.lastToastKey = '';
    this.sectorPopupEl.classList.add('hidden');
    this.lastMinimapDrawMs = 0;
    this.lastRadarDrawMs = 0;
    this.lastLitTachSegs = -1;
    this.lastRedlineShift = false;
    this.lastLaunchMode = '';
    this.tachBarEl.dataset.redline = '0';
    this.tachBarEl.dataset.launch = '0';
    this.tachBarEl.dataset.launchSweet = '0';
    this.launchHintEl.classList.add('hidden');
    this.calloutEl.classList.add('hidden');
    this.rearviewBadgeEl.classList.add('hidden');
    this.radarWrapEl.dataset.active = '0';
    this.proxLeftEl.style.opacity = '0';
    this.proxRightEl.style.opacity = '0';
    this.gearEl.dataset.shift = '0';
    this.statusChipsEl.innerHTML = '';
    this.lapToastEl.classList.add('hidden');
    this.lapToastEl.textContent = '';
    this.finishOverlayEl.classList.add('hidden');
    this.finishOverlayEl.innerHTML = '';
    this.hintsEl.classList.remove('faded');
    this.hintsEl.classList.remove('hidden');
    this.proofCamEl.classList.add('hidden');
    this.totalCarsEl.textContent = String(sim.cars.length);
    const damageOn = Boolean(sim.config.damageEnabled && !sim.config.timeAttack);
    this.healthWrapEl.classList.toggle('hidden', !damageOn);
    this.healthWrapEl.dataset.state = 'ok';
    this.healthLabelEl.textContent = 'CHASSIS';
    this.healthPctEl.textContent = '100%';
    this.healthFillEl.style.width = '100%';

    const humanCount = sim.humanCars.length;
    this.isSplitActive = humanCount > 1;
    this.singleLayerEl.classList.toggle('hidden', this.isSplitActive);
    this.splitLayerEl.classList.toggle('hidden', !this.isSplitActive);

    if (this.isSplitActive) {
      this.buildSplitPanes(sim, settings);
    } else {
      this.splitLayerEl.innerHTML = '';
      this.splitPanes = [];
      this.updateSingleModeBadge(sim, ctx);
    }

    this.computeMinimapBounds(sim);
    this.renderStaticMinimapTrack(sim);
  }

  /**
   * Pre-render the surface-coded track ribbon & checkered start/finish bar onto an offscreen canvas
   * once per race so live minimap updates stay ultra-crisp and zero-overhead.
   */
  private renderStaticMinimapTrack(sim: RaceSimulation): void {
    const ctx = this.minimapStaticCtx;
    const w = this.minimapStaticCanvas.width;
    const h = this.minimapStaticCanvas.height;
    const { minX, minZ, scale, ox, oz } = this.minimapBounds;
    ctx.clearRect(0, 0, w, h);

    const samples = sim.spline.samples;
    if (samples.length < 3) return;
    const step = Math.max(1, Math.floor(samples.length / 180));
    const pts: Array<{ x: number; y: number; surface: ActiveSurfaceKind }> = [];
    for (let i = 0; i < samples.length; i += step) {
      const s = samples[i];
      pts.push({
        x: ox + (s.pos.x - minX) * scale,
        y: oz + (s.pos.z - minZ) * scale,
        surface: getActiveSurfaceAtS(sim.config.track, s.s, sim.spline.totalLength),
      });
    }

    const traceLoop = () => {
      ctx.beginPath();
      for (let i = 0; i < pts.length; i++) {
        if (i === 0) ctx.moveTo(pts[i].x, pts[i].y);
        else ctx.lineTo(pts[i].x, pts[i].y);
      }
      ctx.closePath();
    };

    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';

    // Sleek dark-navy arcade road casing + subtle cyan rim
    traceLoop();
    ctx.lineWidth = 8.4;
    ctx.strokeStyle = 'rgba(4, 10, 24, 0.88)';
    ctx.stroke();

    traceLoop();
    ctx.lineWidth = 6.0;
    ctx.strokeStyle = 'rgba(125, 211, 252, 0.34)';
    ctx.stroke();

    // Surface color-coded road segments (Asphalt crisp white-gray / Gravel terracotta / Snow-Ice cyan)
    const surfaceColors: Record<ActiveSurfaceKind, string> = {
      asphalt: '#e2edf7',
      gravel: '#e68440',
      ice: '#67e8f9',
    };
    ctx.lineWidth = 3.5;
    let segStart = 0;
    while (segStart < pts.length) {
      const kind = pts[segStart].surface;
      let segEnd = segStart + 1;
      while (segEnd < pts.length && pts[segEnd].surface === kind) {
        segEnd++;
      }
      ctx.beginPath();
      ctx.moveTo(pts[segStart].x, pts[segStart].y);
      for (let k = segStart + 1; k < segEnd; k++) {
        ctx.lineTo(pts[k].x, pts[k].y);
      }
      // Bridge cleanly to the next point (wrapping around to pts[0] at loop end) so transitions have zero gaps
      const nextPt = pts[segEnd % pts.length];
      ctx.lineTo(nextPt.x, nextPt.y);
      ctx.strokeStyle = surfaceColors[kind];
      ctx.stroke();
      segStart = segEnd;
    }

    if (sim.config.damageEnabled && !sim.config.timeAttack) {
      this.drawMinimapPitStrip(ctx, sim);
    }

    // Crisp perpendicular checkered Start/Finish tick at samples[0]
    const p0 = pts[0];
    const p1 = pts[Math.min(2, pts.length - 1)];
    const tx = p1.x - p0.x;
    const ty = p1.y - p0.y;
    const ang = Math.atan2(ty, tx);

    ctx.save();
    ctx.translate(p0.x, p0.y);
    ctx.rotate(ang);
    ctx.fillStyle = 'rgba(4, 10, 24, 0.94)';
    ctx.fillRect(-3.5, -6.5, 7.0, 13.0);
    const cellW = 2.5;
    const cellH = 2.75;
    for (let col = 0; col < 2; col++) {
      for (let row = 0; row < 4; row++) {
        ctx.fillStyle = (col + row) % 2 === 0 ? '#ffffff' : '#0f172a';
        ctx.fillRect(-2.5 + col * cellW, -5.5 + row * cellH, cellW, cellH);
      }
    }
    ctx.strokeStyle = 'rgba(255, 212, 59, 0.85)';
    ctx.lineWidth = 0.85;
    ctx.strokeRect(-2.8, -5.8, 5.6, 11.6);
    ctx.restore();
  }

  private drawMinimapPitStrip(ctx: CanvasRenderingContext2D, sim: RaceSimulation): void {
    const strip = getPitStripBounds(sim.spline);
    const { minX, minZ, scale, ox, oz } = this.minimapBounds;
    const steps = 14;
    ctx.save();
    ctx.beginPath();
    for (let i = 0; i <= steps; i++) {
      const s = strip.startS + ((strip.endS - strip.startS) * i) / steps;
      const pose = sim.spline.toWorldPose(s, strip.dCenter, 0, 0);
      const px = ox + (pose.pos.x - minX) * scale;
      const py = oz + (pose.pos.z - minZ) * scale;
      if (i === 0) ctx.moveTo(px, py);
      else ctx.lineTo(px, py);
    }
    ctx.lineCap = 'round';
    ctx.lineWidth = 5.4;
    ctx.strokeStyle = 'rgba(0, 255, 153, 0.36)';
    ctx.stroke();
    ctx.lineWidth = 2.6;
    ctx.strokeStyle = '#00ff99';
    ctx.stroke();
    ctx.restore();
  }

  private buildSplitPanes(sim: RaceSimulation, settings: GameSettings): void {
    const viewports = computeSplitViewports(sim.humanCars.length, settings.splitLayout, 1000, 1000);
    const keysHint = ['WASD', 'ARROWS', 'IJKL', 'NUMPAD'];
    this.splitLayerEl.innerHTML = `
      ${viewports
        .map(
          (vp) => `
        <div class="split-pane" data-split-slot="${vp.slot}" style="left:${vp.cssLeftPct}%;top:${vp.cssTopPct}%;width:${vp.cssWidthPct}%;height:${vp.cssHeightPct}%;">
          <div class="split-top-left">
            <span class="split-tag" style="background:${PLAYER_COLORS[vp.slot]}">P${vp.slot + 1}</span>
            <span class="split-pos"><strong data-sp-pos>1</strong><em data-sp-ord>ST</em>/${sim.cars.length}</span>
            <span class="split-lap" data-sp-lap>L1/${sim.config.laps}</span>
          </div>
          <div class="split-top-center" data-sp-chip></div>
          <div class="split-top-right">
            <span class="split-keys">${keysHint[vp.slot]}</span>
            <button type="button" class="hud-chip-btn split-cam-btn" data-sp-cam="${vp.slot}">CAM</button>
          </div>
          <div class="split-bottom-right">
            <div class="split-tach"><div data-sp-tach></div></div>
            <div class="split-health${sim.config.damageEnabled && !sim.config.timeAttack ? '' : ' hidden'}" data-sp-health-wrap><div data-sp-health style="width:100%"></div></div>
            <div class="split-speed-line">
              <span class="split-gear" data-sp-gear>1</span>
              <strong class="split-speed" data-sp-speed>000</strong>
              <span class="split-unit" data-sp-unit>KMH</span>
            </div>
          </div>
        </div>`,
        )
        .join('')}
      <button type="button" class="hud-chip-btn split-pause-btn" data-sp-pause>PAUSE (ESC)</button>
    `;

    this.splitPanes = viewports.map((vp) => {
      const el = this.splitLayerEl.querySelector(`[data-split-slot="${vp.slot}"]`)!;
      const camBtn = el.querySelector<HTMLButtonElement>('[data-sp-cam]')!;
      camBtn.addEventListener('click', () => this.actions.onCycleCamera(vp.slot));
      return {
        posEl: el.querySelector('[data-sp-pos]')!,
        ordEl: el.querySelector('[data-sp-ord]')!,
        lapEl: el.querySelector('[data-sp-lap]')!,
        speedEl: el.querySelector('[data-sp-speed]')!,
        unitEl: el.querySelector('[data-sp-unit]')!,
        gearEl: el.querySelector('[data-sp-gear]')!,
        tachEl: el.querySelector('[data-sp-tach]')!,
        healthWrapEl: el.querySelector('[data-sp-health-wrap]')!,
        healthEl: el.querySelector('[data-sp-health]')!,
        camBtn,
        chipEl: el.querySelector('[data-sp-chip]')!,
        lastChip: '',
      };
    });

    this.splitLayerEl
      .querySelector('[data-sp-pause]')!
      .addEventListener('click', () => this.actions.onPause());
  }

  update(sim: RaceSimulation, settings: GameSettings, ctx: HudUpdateContext): void {
    // Center countdown / GO banner (shared across 1P and Split-Screen)
    let bannerText = '';
    let bannerClass = '';
    if (sim.phase === 'countdown') {
      const n = Math.max(1, Math.min(3, Math.ceil(sim.countdownSec)));
      bannerText = String(n);
      bannerClass = 'banner-count';
    } else if (sim.raceTimeSec < 1.1) {
      bannerText = 'GO!';
      bannerClass = 'banner-go';
    } else if (ctx.finalLapBannerActive && sim.phase === 'racing') {
      bannerText = 'FINAL LAP!';
      bannerClass = 'banner-final-lap';
    }

    if (bannerText !== this.lastCountdownShown) {
      this.lastCountdownShown = bannerText;
      if (bannerText) {
        this.centerBannerEl.textContent = bannerText;
        this.centerBannerEl.className = `hud-center-banner ${bannerClass}`;
      } else {
        this.centerBannerEl.className = 'hud-center-banner hidden';
      }
    }

    if (this.isSplitActive) {
      this.updateSplitHud(sim, settings, ctx);
    } else {
      this.updateSingleHud(sim, settings, ctx);
    }

    // Finish summary card (Quick Race, Championship Round/Final, Split-Screen, live-updating Online P2P!)
    if (sim.phase === 'finished') {
      const pf = ctx.p2pFinish;
      const finishKey = pf
        ? `p2p:${pf.version}:${pf.finishedHumans}/${pf.totalHumans}:${pf.localReady ? 1 : 0}:${pf.seriesRaceCount}`
        : 'solo';
      if (finishKey !== this.lastFinishRenderKey) {
        this.lastFinishRenderKey = finishKey;
        this.renderFinishCard(sim, ctx);
      }
    }
  }

  private getSplitCarChip(
    car: RaceSimulation['humanCars'][number],
    damageEnabled: boolean,
  ): string {
    if (car.finished) return '<span class="chip chip-boost">FINISHED!</span>';
    if (car.wrongWay) return '<span class="chip chip-danger">WRONG WAY!</span>';
    if (damageEnabled && car.inPitRepair && car.health < 0.999) {
      return '<span class="chip chip-repair">PIT REPAIR!</span>';
    }
    if (damageEnabled && car.pitRepairFlash > 0.05) {
      return '<span class="chip chip-repair">REPAIRED 100%!</span>';
    }
    if (car.boostTimer > 0) return '<span class="chip chip-boost">BOOST!</span>';
    if (damageEnabled && car.health < 0.35) {
      return '<span class="chip chip-damage-warn">PIT REPAIR!</span>';
    }
    return '';
  }

  private updateSplitHud(sim: RaceSimulation, settings: GameSettings, ctx: HudUpdateContext): void {
    const speedFactor = settings.speedUnit === 'mph' ? 2.23694 : 3.6;
    const unitLabel = settings.speedUnit.toUpperCase();
    const damageOn = Boolean(sim.config.damageEnabled && !sim.config.timeAttack);
    for (let i = 0; i < this.splitPanes.length; i++) {
      const pane = this.splitPanes[i];
      const car = sim.humanCars[i];
      if (!car) continue;
      pane.posEl.textContent = String(car.position);
      pane.ordEl.textContent = ordinalSuffix(car.position);
      const dispLap = Math.min(sim.config.laps, Math.max(1, car.lap));
      pane.lapEl.textContent = `L${dispLap}/${sim.config.laps}`;
      const spd = Math.round(Math.abs(car.speed) * speedFactor);
      pane.speedEl.textContent = String(spd).padStart(3, '0');
      pane.unitEl.textContent = unitLabel;
      pane.gearEl.textContent = String(car.gear);
      const rpmPct = Math.max(0, Math.min(100, (car.rpm / car.spec.maxRpm) * 100));
      pane.tachEl.style.width = `${rpmPct.toFixed(0)}%`;
      if (damageOn) {
        const hpPct = Math.round(Math.max(0, Math.min(1, car.health)) * 100);
        pane.healthEl.style.width = `${hpPct}%`;
        pane.healthWrapEl.dataset.state = car.inPitRepair
          ? 'repair'
          : hpPct < 30
            ? 'crit'
            : hpPct < 55
              ? 'warn'
              : 'ok';
      }
      const mode = ctx.playerCameraModes[i] ?? settings.cameraMode;
      pane.camBtn.textContent = CAMERA_LABELS[mode].split(' ')[0];

      const chip = this.getSplitCarChip(car, damageOn);
      if (chip !== pane.lastChip) {
        pane.lastChip = chip;
        pane.chipEl.innerHTML = chip;
      }
    }
  }

  private updateGhostDeltaRow(
    ghostLabel: string | null,
    ghostDeltaMs: number | null,
    lap: number,
  ): void {
    if (!ghostLabel) {
      this.ghostRowEl.classList.add('hidden');
      return;
    }
    this.ghostRowEl.classList.remove('hidden');
    this.ghostLabelEl.textContent = `VS ${ghostLabel.slice(0, 10)}`;
    if (ghostDeltaMs === null || lap < 1) {
      this.ghostDeltaEl.textContent = '0.00s';
      this.ghostDeltaEl.className = '';
      return;
    }
    const ahead = ghostDeltaMs <= 0;
    this.ghostDeltaEl.textContent = `${ahead ? '-' : '+'}${(Math.abs(ghostDeltaMs) / 1000).toFixed(2)}s`;
    this.ghostDeltaEl.className = ahead ? 'delta-ahead' : 'delta-behind';
  }

  private updateSingleTimingAndGhost(sim: RaceSimulation, ctx: HudUpdateContext): void {
    const p = sim.playerCar;
    this.posEl.textContent = String(p.position);
    this.posOrdEl.textContent = ordinalSuffix(p.position);
    const displayLap = sim.config.timeAttack
      ? Math.max(1, p.lap)
      : Math.min(sim.config.laps, Math.max(1, p.lap));
    this.lapEl.textContent = sim.config.timeAttack
      ? `${displayLap} · TA`
      : `${displayLap} / ${sim.config.laps}`;
    this.curTimeEl.textContent = p.lap >= 1 ? formatLapTime(p.currentLapMs) : '00:00.00';
    this.bestTimeEl.textContent = formatLapTime(p.bestLapMs);

    this.updateGhostDeltaRow(ctx.ghostLabel, ctx.ghostDeltaMs, p.lap);
    this.ghostBtnEl.classList.toggle('hidden', !sim.config.timeAttack && !ctx.hasRecordedGhost);
  }

  private updateTachometerLeds(rpmRatio: number): void {
    const litSegs = Math.max(0, Math.min(16, Math.round(rpmRatio * 16)));
    if (litSegs !== this.lastLitTachSegs) {
      this.lastLitTachSegs = litSegs;
      for (let i = 0; i < this.tachSegEls.length; i++) {
        this.tachSegEls[i].classList.toggle('is-lit', i < litSegs);
      }
    }
    const redlineShift = rpmRatio > 0.92;
    if (redlineShift !== this.lastRedlineShift) {
      this.lastRedlineShift = redlineShift;
      this.tachBarEl.dataset.redline = redlineShift ? '1' : '0';
      this.gearEl.dataset.shift = redlineShift ? '1' : '0';
    }
    this.tachBarEl.dataset.zone = rpmRatio > 0.88 ? 'red' : rpmRatio > 0.72 ? 'gold' : 'cyan';
  }

  private updateSingleHealthBar(sim: RaceSimulation): void {
    if (!sim.config.damageEnabled || sim.config.timeAttack) return;
    const p = sim.playerCar;
    const pct = Math.round(Math.max(0, Math.min(1, p.health)) * 100);
    this.healthFillEl.style.width = `${pct}%`;
    this.healthPctEl.textContent = `${pct}%`;
    this.healthWrapEl.setAttribute('aria-valuenow', String(pct));
    if (p.inPitRepair && p.health < 0.999) {
      this.healthWrapEl.dataset.state = 'repair';
      this.healthLabelEl.textContent = '+ PIT REPAIR';
    } else if (p.pitRepairFlash > 0.05) {
      this.healthWrapEl.dataset.state = 'repaired';
      this.healthLabelEl.textContent = 'REPAIRED!';
    } else if (pct < 30) {
      this.healthWrapEl.dataset.state = 'crit';
      this.healthLabelEl.textContent = 'CHASSIS LOW';
    } else if (pct < 55) {
      this.healthWrapEl.dataset.state = 'warn';
      this.healthLabelEl.textContent = 'CHASSIS';
    } else {
      this.healthWrapEl.dataset.state = 'ok';
      this.healthLabelEl.textContent = 'CHASSIS';
    }
  }

  private updateSingleGauges(
    sim: RaceSimulation,
    settings: GameSettings,
    ctx: HudUpdateContext,
  ): void {
    const p = sim.playerCar;
    const speedVal = Math.round(Math.abs(p.speed) * (settings.speedUnit === 'mph' ? 2.23694 : 3.6));
    this.speedEl.textContent = String(speedVal).padStart(3, '0');
    this.unitEl.textContent = settings.speedUnit.toUpperCase();
    this.gearEl.textContent = String(p.gear);

    const rpmRatio = Math.max(0, Math.min(1, p.rpm / p.spec.maxRpm));
    this.updateTachometerLeds(rpmRatio);
    this.updateLaunchZoneHud(sim, rpmRatio);
    this.updateSingleHealthBar(sim);

    const driftPct =
      p.boostTimer > 0 ? 100 : p.isDrifting ? Math.min(100, (p.driftTime / 0.85) * 100) : 0;
    this.driftBarEl.style.width = `${driftPct.toFixed(1)}%`;
    this.driftBarEl.dataset.boost = p.boostTimer > 0 ? '1' : '0';

    const camMode = ctx.playerCameraModes[0] ?? settings.cameraMode;
    this.camBtnEl.textContent = `CAM: ${CAMERA_LABELS[camMode]}`;

    if (sim.raceTimeSec > 8 && !this.hintsEl.classList.contains('faded')) {
      this.hintsEl.classList.add('faded');
    }
  }

  private updateSingleOverlayModes(ctx: HudUpdateContext): void {
    const ri = ctx.replayInspect;
    if (!ri) {
      this.proofCamEl.classList.add('hidden');
      this.hintsEl.classList.remove('hidden');
      if (ctx.p2pBadge) {
        if (this.modeBadgeEl.textContent !== ctx.p2pBadge) {
          this.modeBadgeEl.textContent = ctx.p2pBadge;
        }
        this.modeBadgeEl.classList.remove('hidden');
      }
      return;
    }

    this.hintsEl.classList.add('hidden');
    this.proofCamEl.classList.remove('hidden');
    const statusTag = ri.finished ? '✓ PROOF VERIFIED' : 'LIVE 120 HZ PLAYBACK';
    this.proofCamMetaEl.textContent = `${ri.handle} · ${statusTag}${ri.tasSuspect ? ' · TAS?' : ''}`;
    this.proofCamHashEl.textContent = `SHA256:${ri.chainPreviewHex}`;
    // Note: steer +1 = LEFT, -1 = RIGHT -> map +1 to left (0%), -1 to right (100%)
    const steerPct = Math.max(0, Math.min(100, (0.5 - ri.steer * 0.5) * 100));
    this.proofCamSteerFillEl.style.left = `${steerPct.toFixed(1)}%`;
    this.proofCamGasFillEl.style.width = `${(ri.throttle * 100).toFixed(0)}%`;
    this.proofCamBrkFillEl.style.width = `${(ri.brake * 100).toFixed(0)}%`;
    this.proofCamDriftEl.dataset.on = ri.drift ? '1' : '0';
    this.proofCamProgEl.textContent = `TICK ${ri.tick} / ${ri.totalTicks} · TARGET ${formatLapTime(ri.claimedLapMs)}`;
    this.proofCamSpeedBtn.textContent = `${ri.speedMult}X`;
    const badge = ri.finished
      ? `SPEEDRUN PROOF VERIFIED · ${ri.handle} · ${formatLapTime(ri.claimedLapMs)}`
      : `SPEEDRUN PROOF CAM · ${ri.handle} · ${ri.carName}${ri.anchor ? ` · ${ri.anchor.slice(0, 18)}` : ''}`;
    if (this.modeBadgeEl.textContent !== badge) this.modeBadgeEl.textContent = badge;
    this.modeBadgeEl.classList.remove('hidden');
  }

  private updateSingleLapToast(ctx: HudUpdateContext): void {
    const toast = ctx.lapToast ?? null;
    const toastKey = toast ? `${toast.kind}:${toast.text}` : '';
    if (toastKey === this.lastToastKey) return;
    this.lastToastKey = toastKey;
    if (toast) {
      this.lapToastEl.textContent = toast.text;
      this.lapToastEl.dataset.kind = toast.kind;
      this.lapToastEl.classList.remove('hidden');
    } else {
      this.lapToastEl.classList.add('hidden');
    }
  }

  private pushDamageChips(
    chips: string[],
    p: RaceSimulation['playerCar'],
    damageEnabled: boolean,
  ): void {
    if (!damageEnabled) return;
    if (p.inPitRepair && p.health < 0.999) {
      chips.push('<span class="chip chip-repair">PIT REPAIRING…</span>');
    } else if (p.pitRepairFlash > 0.05) {
      chips.push('<span class="chip chip-repair">REPAIRED 100%! +BOOST</span>');
    } else if (p.health < 0.35) {
      chips.push('<span class="chip chip-damage-warn">CHASSIS LOW · HIT PIT STRIP!</span>');
    }
  }

  private updateSingleStatusChips(p: RaceSimulation['playerCar'], damageEnabled: boolean): void {
    const chips: string[] = [];
    if (p.wrongWay) chips.push('<span class="chip chip-danger">WRONG WAY!</span>');
    this.pushDamageChips(chips, p, damageEnabled);
    if (p.stuntCallout && p.stuntCalloutTimer > 0) {
      chips.push(`<span class="chip chip-stunt">⚡ ${p.stuntCallout}</span>`);
    } else if (p.padBoostTimer > 0) {
      chips.push('<span class="chip chip-stunt">⚡ HYPER BOOST!</span>');
    } else if (p.onLoop) {
      chips.push('<span class="chip chip-stunt">🌀 360° LOOP!</span>');
    }
    if (Math.abs(p.crosswindForce) > 5.0)
      chips.push('<span class="chip chip-ice">💨 CROSSWIND</span>');
    if (p.activeSurface === 'gravel')
      chips.push('<span class="chip chip-gravel">GRAVEL · DIRT</span>');
    else if (p.activeSurface === 'ice') chips.push('<span class="chip chip-ice">SNOW · ICE</span>');
    if (p.boostTimer > 0) chips.push('<span class="chip chip-boost">DRIFT BOOST!</span>');
    else if (p.isDrifting && p.driftTime > 0.35)
      chips.push('<span class="chip chip-drift">DRIFTING</span>');
    if (p.draftAmount > 0.35) chips.push('<span class="chip chip-draft">SLIPSTREAM</span>');
    const chipsHtml = chips.join('');
    if (chipsHtml !== this.lastChipsHtml) {
      this.lastChipsHtml = chipsHtml;
      this.statusChipsEl.innerHTML = chipsHtml;
    }
  }

  private updateLaunchZoneHud(sim: RaceSimulation, rpmRatio: number): void {
    const active = sim.phase === 'countdown' && !sim.config.timeAttack;
    if (!active) {
      if (this.lastLaunchMode !== 'off') {
        this.lastLaunchMode = 'off';
        this.tachBarEl.dataset.launch = '0';
        this.tachBarEl.dataset.launchSweet = '0';
        this.launchHintEl.classList.add('hidden');
      }
      return;
    }
    const sweet = rpmRatio >= LAUNCH_SWEET_MIN && rpmRatio <= LAUNCH_SWEET_MAX;
    const over = rpmRatio > LAUNCH_OVERREV_MIN;
    const mode = sweet ? 'sweet' : over ? 'over' : 'idle';
    if (mode === this.lastLaunchMode) return;
    this.lastLaunchMode = mode;
    this.tachBarEl.dataset.launch = '1';
    this.tachBarEl.dataset.launchSweet = sweet ? '1' : '0';
    this.launchHintEl.classList.remove('hidden');
    this.launchHintEl.dataset.state = mode;
    this.launchHintEl.textContent = sweet
      ? 'SWEET SPOT LOCKED!'
      : over
        ? 'OVER-REV! EASE GAS'
        : 'REV INTO GREEN FOR BOOST';
  }

  private renderCalloutElement(cue: RacecraftCallout | null): void {
    const key = cue ? `${cue.kind}:${cue.severity}:${cue.label}:${cue.distanceM}` : '';
    if (key === this.lastCalloutKey) return;
    this.lastCalloutKey = key;
    if (!cue) {
      this.calloutEl.classList.add('hidden');
      return;
    }
    this.calloutEl.dataset.severity = cue.severity;
    this.calloutEl.innerHTML = `<span class="hud-callout-arrows">${escapeHtml(cue.arrows)}</span><span>${escapeHtml(cue.label)}</span><span class="hud-callout-dist">${cue.distanceM}M</span>`;
    this.calloutEl.classList.remove('hidden');
  }

  private updateCornerCalloutHud(
    sim: RaceSimulation,
    settings: GameSettings,
    ctx: HudUpdateContext,
  ): void {
    const hide =
      !settings.cornerCallouts ||
      sim.phase !== 'racing' ||
      Boolean(ctx.replayInspect) ||
      Boolean(ctx.lookBackActive);
    if (hide) {
      this.renderCalloutElement(null);
      return;
    }
    const cue = computeUpcomingRacecraftCue(
      sim.spline,
      sim.playerCar,
      sim.raceTimeSec,
      Boolean(sim.config.damageEnabled && !sim.config.timeAttack),
    );
    this.renderCalloutElement(cue);
  }

  private drawProximityRadar(radar: ProximityRadarState): void {
    const ctx = this.radarCtx;
    const size = this.radarCanvas.width;
    const mid = size * 0.5;
    const maxR = 22;
    const scale = (mid - 6) / maxR;
    ctx.clearRect(0, 0, size, size);

    ctx.strokeStyle = 'rgba(148, 163, 184, 0.28)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.arc(mid, mid, 10 * scale, 0, Math.PI * 2);
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(mid, mid, 19 * scale, 0, Math.PI * 2);
    ctx.stroke();

    // Player chevron centered
    ctx.fillStyle = '#ffd43b';
    ctx.beginPath();
    ctx.moveTo(mid, mid - 5);
    ctx.lineTo(mid - 3.5, mid + 4);
    ctx.lineTo(mid + 3.5, mid + 4);
    ctx.closePath();
    ctx.fill();

    for (let i = 0; i < radar.blips.length; i++) {
      const b = radar.blips[i];
      const bx = mid + b.relRightM * scale;
      const by = mid - b.relForwardM * scale;
      ctx.fillStyle = b.isHuman
        ? '#00f5ff'
        : b.danger >= 0.65
          ? '#ff3b4e'
          : b.danger >= 0.3
            ? '#ffb020'
            : '#f8fafc';
      ctx.beginPath();
      ctx.arc(bx, by, b.isHuman ? 4.2 : 3.2, 0, Math.PI * 2);
      ctx.fill();
    }
  }

  private updateProximityRadarHud(
    sim: RaceSimulation,
    settings: GameSettings,
    ctx: HudUpdateContext,
    nowPerf: number,
  ): void {
    const show =
      settings.proximityRadar &&
      sim.cars.length > 1 &&
      sim.phase === 'racing' &&
      !ctx.replayInspect;
    if (!show) {
      this.radarWrapEl.dataset.active = '0';
      this.proxLeftEl.style.opacity = '0';
      this.proxRightEl.style.opacity = '0';
      return;
    }
    if (nowPerf - this.lastRadarDrawMs <= 38) return;
    this.lastRadarDrawMs = nowPerf;
    const radar = computeProximityContacts(sim.playerCar, sim.cars, sim.spline, 22);
    this.radarWrapEl.dataset.active = radar.active ? '1' : '0';
    this.proxLeftEl.style.opacity = radar.leftDanger > 0.08 ? radar.leftDanger.toFixed(2) : '0';
    this.proxRightEl.style.opacity = radar.rightDanger > 0.08 ? radar.rightDanger.toFixed(2) : '0';
    this.proxLeftEl.dataset.level = radar.leftDanger >= 0.65 ? 'crit' : 'warn';
    this.proxRightEl.dataset.level = radar.rightDanger >= 0.65 ? 'crit' : 'warn';
    if (radar.active) {
      this.drawProximityRadar(radar);
    }
  }

  private updateSectorSplitPopup(sim: RaceSimulation, ctx: HudUpdateContext): void {
    const count = sim.playerCar.sectorTimesMs.length;
    const nowPerf = performance.now();
    if (count < this.lastSectorCount) {
      this.lastSectorCount = count;
    } else if (count > this.lastSectorCount && sim.phase === 'racing') {
      const idx = count - 1;
      const fb = computeSectorSplitFeedback(
        idx,
        sim.playerCar.sectorTimesMs[idx],
        ctx.referenceSectorMs,
        ctx.personalBestSectorMs,
      );
      this.lastSectorCount = count;
      if (fb) {
        this.sectorPopupEl.textContent = fb.label;
        this.sectorPopupEl.dataset.status = fb.status;
        this.sectorPopupEl.classList.remove('hidden');
        this.sectorPopupUntilMs = nowPerf + 2400;
      }
    }
    if (this.sectorPopupUntilMs > 0 && nowPerf >= this.sectorPopupUntilMs) {
      this.sectorPopupUntilMs = 0;
      this.sectorPopupEl.classList.add('hidden');
    }
  }

  private updateSingleHud(
    sim: RaceSimulation,
    settings: GameSettings,
    ctx: HudUpdateContext,
  ): void {
    this.rearviewBadgeEl.classList.toggle('hidden', !ctx.lookBackActive);
    this.updateSingleTimingAndGhost(sim, ctx);
    this.updateSingleGauges(sim, settings, ctx);
    this.updateSingleOverlayModes(ctx);
    this.updateCornerCalloutHud(sim, settings, ctx);
    this.updateSectorSplitPopup(sim, ctx);
    this.updateSingleLapToast(ctx);
    this.updateSingleStatusChips(
      sim.playerCar,
      Boolean(sim.config.damageEnabled && !sim.config.timeAttack),
    );

    const nowPerf = performance.now();
    this.updateProximityRadarHud(sim, settings, ctx, nowPerf);
    if (nowPerf - this.lastMinimapDrawMs > 38) {
      this.lastMinimapDrawMs = nowPerf;
      this.drawMinimap(sim);
    }
  }

  private drawMinimap(sim: RaceSimulation): void {
    const ctx = this.minimapCtx;
    const { minX, minZ, scale, ox, oz } = this.minimapBounds;
    ctx.clearRect(0, 0, this.minimapCanvas.width, this.minimapCanvas.height);
    ctx.drawImage(this.minimapStaticCanvas, 0, 0);

    for (const car of sim.cars) {
      if (car.isPlayer) continue;
      const cx = ox + (car.worldPos.x - minX) * scale;
      const cy = oz + (car.worldPos.z - minZ) * scale;
      if (car.isRemoteHuman) {
        ctx.fillStyle = '#00f5ff';
        ctx.beginPath();
        ctx.arc(cx, cy, 4.0, 0, Math.PI * 2);
        ctx.fill();
        ctx.lineWidth = 1.4;
        ctx.strokeStyle = '#04122b';
        ctx.stroke();
      } else {
        ctx.fillStyle = 'rgba(255, 92, 118, 0.9)';
        ctx.beginPath();
        ctx.arc(cx, cy, 2.35, 0, Math.PI * 2);
        ctx.fill();
      }
    }

    const p = sim.playerCar;
    const px = ox + (p.worldPos.x - minX) * scale;
    const py = oz + (p.worldPos.z - minZ) * scale;
    const heading = Math.atan2(p.worldForward.z, p.worldForward.x);
    ctx.save();
    ctx.translate(px, py);
    ctx.rotate(heading);
    ctx.beginPath();
    ctx.moveTo(5.8, 0);
    ctx.lineTo(-4.0, -3.8);
    ctx.lineTo(-2.2, 0);
    ctx.lineTo(-4.0, 3.8);
    ctx.closePath();
    ctx.fillStyle = '#ffd43b';
    ctx.fill();
    ctx.lineWidth = 1.5;
    ctx.strokeStyle = '#071126';
    ctx.stroke();
    ctx.restore();
  }

  private renderFinishUnlockBanner(ctx: HudUpdateContext): string {
    if (!ctx.finishUnlocks) return '';
    const items: string[] = [];
    if (ctx.finishUnlocks.medal !== 'none') {
      items.push(
        `<span class="medal-badge medal-${ctx.finishUnlocks.medal}">${ctx.finishUnlocks.medal.toUpperCase()} LAP MEDAL</span>`,
      );
    }
    if (ctx.finishUnlocks.tracks.length > 0) {
      items.push('<span class="unlock-pill">UNLOCKED CIRCUIT!</span>');
    }
    if (ctx.finishUnlocks.cars.length > 0) {
      items.push('<span class="unlock-pill">UNLOCKED NEW CAR!</span>');
    }
    return items.length > 0 ? `<div class="finish-unlocks">${items.join(' ')}</div>` : '';
  }

  private renderFinishChampSection(
    champ: ChampionshipSession | null,
    ctx: HudUpdateContext,
  ): string {
    if (!champ) return '';
    const cupRows = champ.standings
      .slice(0, 5)
      .map(
        (st, idx) => `
        <tr class="${st.isPlayer ? 'is-player' : ''}">
          <td>${idx + 1}${ordinalSuffix(idx + 1)}</td>
          <td>${escapeHtml(st.name)}</td>
          <td><strong>${st.points} PTS</strong></td>
          <td>${st.wins}W</td>
        </tr>`,
      )
      .join('');
    const cupRank = ctx.finishUnlocks?.cupRank ?? 1;
    const cupTitle = champ.completed
      ? `CHAMPIONSHIP COMPLETE · ${cupRank}${ordinalSuffix(cupRank)} OVERALL`
      : `${escapeHtml(champ.cupName)} STANDINGS (AFTER ROUND ${champ.currentRound}/${champ.trackIds.length})`;
    return `
      <div class="finish-champ-box">
        <div class="finish-kicker">${cupTitle}</div>
        <table class="finish-table">
          <thead><tr><th>RK</th><th>DRIVER</th><th>POINTS</th><th>WINS</th></tr></thead>
          <tbody>${cupRows}</tbody>
        </table>
      </div>
    `;
  }

  private renderFinishP2PSeriesSection(pf: P2PFinishHudState | null | undefined): string {
    if (!pf || pf.seriesStandings.length === 0) return '';
    const rows = pf.seriesStandings
      .slice(0, 6)
      .map(
        (st, idx) => `
        <tr>
          <td>${idx + 1}${ordinalSuffix(idx + 1)}</td>
          <td>${escapeHtml(st.handle)}</td>
          <td><strong>${st.points} PTS</strong></td>
          <td>${st.wins}W / ${st.races}R</td>
        </tr>`,
      )
      .join('');
    return `
      <div class="finish-champ-box">
        <div class="finish-kicker">ROOM ${escapeHtml(pf.roomId)} · SESSION SERIES (${pf.seriesRaceCount} RACE${pf.seriesRaceCount === 1 ? '' : 'S'})</div>
        <table class="finish-table">
          <thead><tr><th>RK</th><th>RACER</th><th>POINTS</th><th>WINS</th></tr></thead>
          <tbody>${rows}</tbody>
        </table>
      </div>
    `;
  }

  private renderFinishActions(
    champ: ChampionshipSession | null,
    pf: P2PFinishHudState | null | undefined,
    hasRecordedGhost: boolean,
  ): string {
    if (pf) {
      const canChain = pf.connectedHumans >= 2;
      const shareSeriesBtn =
        pf.canPostSeriesToBluesky && this.actions.onP2PPostSeries
          ? `<button type="button" class="btn btn-bsky" data-p2p-post-series>POST SERIES CARD</button>`
          : '';
      if (pf.role === 'host') {
        return `
          <div class="finish-actions finish-actions-p2p">
            <button type="button" class="btn btn-primary" data-p2p-finish-next ${canChain ? '' : 'disabled'}>NEXT: ${escapeHtml(pf.nextTrackName)} →</button>
            <button type="button" class="btn" data-p2p-finish-rematch ${canChain ? '' : 'disabled'}>REMATCH</button>
            ${shareSeriesBtn}
            <button type="button" class="btn" data-p2p-finish-lobby>ROOM LOBBY</button>
            <button type="button" class="btn btn-danger" data-p2p-finish-leave>LEAVE ROOM</button>
          </div>
          ${shareSeriesBtn ? '<div class="p2p-series-share-status" role="status" data-p2p-series-status></div>' : ''}
        `;
      }
      return `
        <div class="finish-actions finish-actions-p2p">
          <button type="button" class="btn ${pf.localReady ? 'btn-primary' : ''}" data-p2p-finish-ready>${pf.localReady ? 'READY FOR NEXT ✓' : 'READY UP'}</button>
          ${shareSeriesBtn}
          <button type="button" class="btn" data-p2p-finish-lobby>ROOM LOBBY</button>
          <button type="button" class="btn btn-danger" data-p2p-finish-leave>LEAVE ROOM</button>
        </div>
        ${shareSeriesBtn ? '<div class="p2p-series-share-status" role="status" data-p2p-series-status></div>' : ''}
      `;
    }
    const primaryAction =
      champ && !champ.completed
        ? `<button type="button" class="btn btn-primary" data-finish-next>NEXT ROUND (${champ.currentRound + 1}/${champ.trackIds.length})</button>`
        : '<button type="button" class="btn btn-primary" data-finish-restart>RACE AGAIN</button>';
    const shareBtn = hasRecordedGhost
      ? '<button type="button" class="btn" data-finish-ghost>SHARE GHOST</button>'
      : '';
    return `
      <div class="finish-actions">
        ${shareBtn}
        ${primaryAction}
        <button type="button" class="btn" data-finish-menu>MAIN MENU</button>
      </div>
    `;
  }

  private renderFinishCard(sim: RaceSimulation, ctx: HudUpdateContext): void {
    const p = sim.playerCar;
    const champ = ctx.championship;
    const pf = ctx.p2pFinish;
    const rows = sim
      .getStandings()
      .slice(0, 6)
      .map((c) => {
        const statusBadge = c.isRemoteHuman
          ? c.finished
            ? ' <span class="pds-badge">P2P ✓</span>'
            : ' <span class="pill">RACING…</span>'
          : '';
        return `
        <tr class="${c.isPlayer ? 'is-player' : c.isRemoteHuman ? 'is-remote-peer' : ''}">
          <td>${c.position}${ordinalSuffix(c.position)}</td>
          <td>${escapeHtml(c.name)}${statusBadge}</td>
          <td>${escapeHtml(c.spec.name)}</td>
          <td>${formatLapTime(c.bestLapMs)}</td>
        </tr>`;
      })
      .join('');

    const unlockBanner = this.renderFinishUnlockBanner(ctx);
    const champSection = this.renderFinishChampSection(champ, ctx);
    const p2pSeriesSection = this.renderFinishP2PSeriesSection(pf);
    const p2pStatusHtml = pf
      ? `<div class="p2p-finish-status" role="status">
          <strong>LIVE ROOM ${escapeHtml(pf.roomId)} · ${pf.finishedHumans}/${pf.totalHumans} HUMAN RACERS FINISHED</strong>
          <span>${
            pf.role === 'host'
              ? 'Stay together: launch Next Track, Rematch, or open Room Lobby to pick any circuit!'
              : `Still connected! Waiting for @${escapeHtml(pf.hostHandle)} to launch the next race…`
          }</span>
        </div>`
      : '';
    const actionsHtml = this.renderFinishActions(champ, pf, ctx.hasRecordedGhost);

    this.finishOverlayEl.innerHTML = `
      <div class="finish-card">
        <div class="finish-kicker">CHECKERED FLAG · ${escapeHtml(sim.config.track.name)}</div>
        <h2 class="finish-place">${p.position}<span>${ordinalSuffix(p.position)}</span> PLACE</h2>
        ${p2pStatusHtml}
        ${unlockBanner}
        <div class="finish-stats">
          <div><span>TOTAL TIME</span><strong>${formatLapTime(p.finishTimeMs)}</strong></div>
          <div><span>BEST LAP</span><strong>${formatLapTime(p.bestLapMs)} ${ctx.isNewBestLap ? '<em class="pb-tag">NEW PB!</em>' : ''}</strong></div>
        </div>
        <div tabindex="0" role="region" aria-label="Race standings" class="table-wrapper compact-table">
          <table class="finish-table">
            <thead><tr><th>POS</th><th>DRIVER</th><th>CAR</th><th>BEST LAP</th></tr></thead>
            <tbody>${rows}</tbody>
          </table>
        </div>
        ${champSection}
        ${p2pSeriesSection}
        ${actionsHtml}
      </div>
    `;
    this.finishOverlayEl.classList.remove('hidden');
    this.bindFinishCardActions();
  }

  private bindFinishCardActions(): void {
    this.finishOverlayEl
      .querySelector('[data-finish-next]')
      ?.addEventListener('click', () => this.actions.onNextChampionshipRound());
    this.finishOverlayEl
      .querySelector('[data-finish-restart]')
      ?.addEventListener('click', () => this.actions.onRestart());
    this.finishOverlayEl
      .querySelector('[data-finish-ghost]')
      ?.addEventListener('click', () => this.actions.onOpenGhostDialog());
    this.finishOverlayEl
      .querySelector('[data-finish-menu]')
      ?.addEventListener('click', () => this.actions.onMenu());
    this.finishOverlayEl
      .querySelector('[data-p2p-finish-next]')
      ?.addEventListener('click', () => this.actions.onP2PNextTrack?.());
    this.finishOverlayEl
      .querySelector('[data-p2p-finish-rematch]')
      ?.addEventListener('click', () => this.actions.onP2PRematch?.());
    this.finishOverlayEl
      .querySelector('[data-p2p-finish-lobby]')
      ?.addEventListener('click', () => this.actions.onP2PReturnLobby?.());
    this.finishOverlayEl
      .querySelector('[data-p2p-finish-ready]')
      ?.addEventListener('click', () => this.actions.onP2PToggleReady?.());
    this.finishOverlayEl
      .querySelector('[data-p2p-finish-leave]')
      ?.addEventListener('click', () => this.actions.onP2PLeaveRoom?.());
    const postBtn = this.finishOverlayEl.querySelector<HTMLButtonElement>('[data-p2p-post-series]');
    postBtn?.addEventListener('click', async () => {
      const st = this.finishOverlayEl.querySelector<HTMLElement>('[data-p2p-series-status]');
      if (!this.actions.onP2PPostSeries) return;
      postBtn.disabled = true;
      if (st) st.textContent = 'Rendering 1200×630 podium receipt card…';
      const res = await this.actions.onP2PPostSeries();
      if (st) {
        st.dataset.state = res.ok ? 'ok' : 'err';
        if (res.ok && res.bskyUrl && res.bskyUrl.startsWith('https://bsky.app/')) {
          st.innerHTML = `Posted! <a href="${escapeAttr(res.bskyUrl)}" target="_blank" rel="noopener noreferrer">View on Bluesky →</a>`;
        } else {
          st.textContent = res.message;
        }
      }
      if (!res.ok) postBtn.disabled = false;
    });
  }
}
