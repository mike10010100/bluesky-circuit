import '../styles/sprintD.css';
import { TRACK_THEMES } from '../content/tracks/themes';
import { TrackSpline } from '../sim/spline';
import { isFracInRange } from '../sim/stuntFeatures';
import type {
  BoostPadFeature,
  ChasmGapFeature,
  DrawbridgeFeature,
  KickerRampFeature,
  SmashGateFeature,
  SplitDividerFeature,
  TrackControlPoint,
  TrackDefinition,
  TrackHazardFeature,
  TrackStuntFeatures,
  TrackSurfaceKind,
  TrackThemeId,
  TunnelFeature,
} from '../sim/types';
import {
  buildTrackShareUrl,
  encodeTrackCode,
  validateAndBuildCustomTrack,
  type CustomTrackDraft,
  type CustomTrackValidationResult,
} from '../storage/customTracks';
import { computeTrackChaosRating } from '../storage/trackChaos';
import { TRACK_FORGE_TEMPLATES } from '../storage/trackForgeTemplates';

export type ForgeToolId =
  | 'node'
  | 'boost'
  | 'ramp'
  | 'gap'
  | 'drawbridge'
  | 'split'
  | 'tunnel'
  | 'smash'
  | 'puddle'
  | 'crosswind'
  | 'sweeper';

type SelectedToyRef =
  | { kind: 'boost'; idx: number }
  | { kind: 'ramp'; idx: number }
  | { kind: 'gap'; idx: number }
  | { kind: 'drawbridge'; idx: number }
  | { kind: 'split'; idx: number }
  | { kind: 'tunnel'; idx: number }
  | { kind: 'smash'; idx: number }
  | { kind: 'hazard'; idx: number };

export interface TrackForgeCallbacks {
  isSignedIn: () => boolean;
  getAuthorHandle: () => string | undefined;
  getCurrentTrack: () => TrackDefinition;
  onTestDrive: (track: TrackDefinition) => void;
  onSaveLocal: (track: TrackDefinition) => void;
  onPublishToPds: (track: TrackDefinition) => Promise<{ uri: string; track: TrackDefinition }>;
  onPostToBluesky: (track: TrackDefinition, shareUrl: string) => Promise<{ bskyUrl: string }>;
  onRequireSignIn: () => void;
}

const TOOL_BUTTONS: Array<{ id: ForgeToolId; label: string; tip: string }> = [
  { id: 'node', label: '✋ NODES', tip: 'Drag control points or double-click track to insert' },
  { id: 'boost', label: '⚡ BOOST', tip: 'Click track to drop an animated turbo boost pad' },
  { id: 'ramp', label: '🟠 RAMP', tip: 'Click track to place a ski-jump kicker ramp' },
  {
    id: 'gap',
    label: '🕳️ CHASM',
    tip: 'Click track to open a jump chasm (auto-adds approach ramp!)',
  },
  {
    id: 'drawbridge',
    label: '🌉 BRIDGE',
    tip: 'Click track to place a timed hydraulic drawbridge',
  },
  {
    id: 'split',
    label: '🚧 SPLIT',
    tip: 'Click track to add a physical center split island (auto-widens!)',
  },
  {
    id: 'tunnel',
    label: '🚇 TUNNEL',
    tip: 'Click track to enclose a glass/neon/rock/crystal tunnel',
  },
  { id: 'smash', label: '💥 GATE', tip: 'Click track to drop a smashable shortcut barrier' },
  { id: 'puddle', label: '🌊 PUDDLE', tip: 'Click track to add a hydroplane puddle' },
  { id: 'crosswind', label: '💨 WIND', tip: 'Click track to add a bridge crosswind gust zone' },
  { id: 'sweeper', label: '🔴 LASER', tip: 'Click track to add a moving sweeping hazard' },
];

const THEME_OPTIONS: Array<{ id: TrackThemeId; label: string }> = [
  { id: 'coastal', label: 'COASTAL SUN' },
  { id: 'neotokyo', label: 'NEO-TOKYO NIGHT' },
  { id: 'outback', label: 'OUTBACK SUNSET' },
  { id: 'fantasy', label: 'SYNTHWAVE SKYWAY' },
  { id: 'frost', label: 'ARCTIC AURORA' },
  { id: 'americana', label: 'RED ROCK CANYON' },
  { id: 'alpine', label: 'ALPINE SUMMIT' },
  { id: 'europe', label: 'OLD EUROPE GP' },
];

function cloneDraft(d: CustomTrackDraft): CustomTrackDraft {
  return JSON.parse(JSON.stringify(d)) as CustomTrackDraft;
}

function draftFromTrack(t: TrackDefinition): CustomTrackDraft {
  return cloneDraft({
    name: t.isCustom ? t.name : `${t.name.slice(0, 26)} REMIX`,
    location: t.location,
    theme: t.theme,
    surface: t.surface,
    surfaceZones: t.surfaceZones,
    laps: t.laps,
    defaultWidth: t.defaultWidth,
    wallOffset: t.wallOffset,
    seed: t.seed,
    controlPoints: t.controlPoints.map((p) => ({ ...p })),
    stuntFeatures: t.stuntFeatures ? JSON.parse(JSON.stringify(t.stuntFeatures)) : {},
    authorHandle: t.authorHandle,
    authorDid: t.authorDid,
    atUri: t.atUri,
  });
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function safeNum(v: unknown, fallback = 0): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

/**
 * Interactive 2D/Blueprint Track Forge Studio:
 * - Drag control points, adjust elevation/width/banking, 1-click C2 360° vertical loop splicer
 * - Click-on-track Stunt Toy placement (boost pads, ramps, chasm leaps, drawbridges, split islands, tunnels, gates, hazards)
 * - Live real-time TrackSpline geometry validator + auto-par estimator
 * - Instant 3D Test Drive, Local Save, Zero-Login `#track=BSCT1:...` Share Link & Sovereign Bluesky PDS Publish!
 */
export class TrackForgeStudio {
  private readonly bodyEl: HTMLElement;
  private readonly callbacks: TrackForgeCallbacks;

  private draft: CustomTrackDraft = cloneDraft(TRACK_FORGE_TEMPLATES[0].draft);
  private activeTool: ForgeToolId = 'node';
  private selectedNodeIdx = 0;
  private selectedToy: SelectedToyRef | null = null;
  private lastValidation: CustomTrackValidationResult = { ok: false, issues: [] };
  private lastSpline: TrackSpline | null = null;
  private lastPublishedAtUri: string | null = null;
  private lastPublishedTrack: TrackDefinition | null = null;
  private statusMsg = '';
  private statusKind: 'info' | 'ok' | 'err' = 'info';
  private undoStack: CustomTrackDraft[] = [];
  private redoStack: CustomTrackDraft[] = [];
  private keydownBound = false;

  // Canvas view projection (world X/Z -> canvas px)
  private canvasEl: HTMLCanvasElement | null = null;
  private viewScale = 0.55;
  private viewOffX = 300;
  private viewOffY = 240;
  private draggingNodeIdx = -1;
  private activePointerId = -1;

  constructor(bodyEl: HTMLElement, callbacks: TrackForgeCallbacks) {
    this.bodyEl = bodyEl;
    this.callbacks = callbacks;
    this.recomputeSpline();
  }

  openWithTrack(track?: TrackDefinition | null): void {
    if (track) {
      this.draft = draftFromTrack(track);
      this.lastPublishedAtUri = track.atUri ?? null;
      this.lastPublishedTrack = track.atUri ? track : null;
    } else {
      this.draft = cloneDraft(TRACK_FORGE_TEMPLATES[0].draft);
      this.lastPublishedAtUri = null;
      this.lastPublishedTrack = null;
    }
    this.activeTool = 'node';
    this.selectedNodeIdx = 0;
    this.selectedToy = null;
    this.statusMsg = '';
    this.undoStack = [];
    this.redoStack = [];
    this.recomputeSpline();
    this.renderShell();
  }

  private pushUndoSnapshot(): void {
    this.undoStack.push(cloneDraft(this.draft));
    if (this.undoStack.length > 30) this.undoStack.shift();
    this.redoStack = [];
    this.updateHistoryButtons();
  }

  private updateHistoryButtons(): void {
    const undoBtn = this.bodyEl.querySelector<HTMLButtonElement>('[data-forge-undo]');
    const redoBtn = this.bodyEl.querySelector<HTMLButtonElement>('[data-forge-redo]');
    if (undoBtn) undoBtn.disabled = this.undoStack.length === 0;
    if (redoBtn) redoBtn.disabled = this.redoStack.length === 0;
  }

  private applyHistorySnapshot(
    from: CustomTrackDraft[],
    to: CustomTrackDraft[],
    label: string,
  ): void {
    const prev = from.pop();
    if (!prev) return;
    to.push(cloneDraft(this.draft));
    this.draft = prev;
    this.selectedNodeIdx = Math.min(
      this.selectedNodeIdx,
      Math.max(0, this.draft.controlPoints.length - 1),
    );
    this.selectedToy = null;
    this.lastPublishedAtUri = null;
    this.recomputeSpline();
    this.updateValidityPill();
    this.renderSidebar();
    this.renderToyChips();
    this.drawCanvas();
    this.updateHistoryButtons();
    this.setStatus(label, 'info');
  }

  getCurrentDraft(): CustomTrackDraft {
    return cloneDraft(this.draft);
  }

  private ensureStuntFeatures(): TrackStuntFeatures {
    if (!this.draft.stuntFeatures) this.draft.stuntFeatures = {};
    return this.draft.stuntFeatures;
  }

  private recomputeSpline(): void {
    const authorHandle = this.callbacks.getAuthorHandle();
    const res = validateAndBuildCustomTrack({
      ...this.draft,
      authorHandle: authorHandle ?? this.draft.authorHandle,
    });
    this.lastValidation = res;
    try {
      const previewTrack: TrackDefinition = res.track ?? {
        id: 'ct-preview',
        name: this.draft.name || 'DRAFT',
        cupId: 'custom-forge',
        cup: 'TRACK FORGE',
        location: this.draft.location || 'FORGE',
        tagline: '',
        theme: this.draft.theme,
        surface: this.draft.surface,
        surfaceZones: this.draft.surfaceZones,
        isStunt: true,
        isCustom: true,
        stuntFeatures: this.draft.stuntFeatures,
        laps: this.draft.laps,
        defaultWidth: this.draft.defaultWidth ?? 22,
        vergeWidth: 4,
        wallOffset: this.draft.wallOffset ?? 4.8,
        parTimesMs: { gold: 30000, silver: 33000, bronze: 37000 },
        seed: 9001,
        controlPoints: this.draft.controlPoints,
      };
      this.lastSpline = new TrackSpline(previewTrack, 3.0);
    } catch {
      this.lastSpline = null;
    }
  }

  private setStatus(msg: string, kind: 'info' | 'ok' | 'err' = 'info'): void {
    this.statusMsg = msg;
    this.statusKind = kind;
    const el = this.bodyEl.querySelector<HTMLElement>('[data-forge-status]');
    if (el) {
      el.textContent = msg;
      el.dataset.kind = kind;
      el.classList.toggle('hidden', !msg);
    }
  }

  private renderShell(): void {
    const templateOpts = TRACK_FORGE_TEMPLATES.map(
      (t) => `<option value="${t.id}">${escapeHtml(t.label)}</option>`,
    ).join('');

    const toolButtonsHtml = TOOL_BUTTONS.map(
      (tb) =>
        `<button type="button" class="forge-tool-btn ${this.activeTool === tb.id ? 'active' : ''}" data-forge-tool="${tb.id}" title="${escapeHtml(tb.tip)}">${tb.label}</button>`,
    ).join('');

    this.bodyEl.innerHTML = `
      <div class="forge-topbar">
        <div class="forge-template-row">
          <label class="forge-mini-label" for="forge-template-select">TEMPLATE</label>
          <select id="forge-template-select" class="arcade-select forge-select" data-forge-template>
            <option value="">Load starter template…</option>
            ${templateOpts}
          </select>
          <button type="button" class="btn btn-sm" data-forge-clone-current>CLONE ACTIVE TRACK</button>
          <span class="forge-history-btns">
            <button type="button" class="btn btn-sm" data-forge-undo title="Undo (Ctrl+Z)" disabled>↩ UNDO</button>
            <button type="button" class="btn btn-sm" data-forge-redo title="Redo (Ctrl+Y)" disabled>↪ REDO</button>
          </span>
        </div>
        <div class="forge-valid-pill" data-forge-valid-pill></div>
      </div>

      <div class="forge-workspace">
        <div class="forge-stage">
          <div class="forge-tool-strip" role="toolbar" aria-label="Track Forge Tools">
            ${toolButtonsHtml}
          </div>
          <div class="forge-canvas-wrap">
            <canvas class="forge-canvas" data-forge-canvas width="760" height="390" aria-label="Interactive 2D Track Spline and Stunt Blueprint Editor"></canvas>
            <div class="forge-canvas-hint" data-forge-canvas-hint></div>
          </div>
          <div class="forge-toy-chips" data-forge-toy-chips></div>
        </div>

        <aside class="forge-sidebar" data-forge-sidebar></aside>
      </div>

      <div class="forge-status ${this.statusMsg ? '' : 'hidden'}" data-forge-status data-kind="${this.statusKind}" role="status">${escapeHtml(this.statusMsg)}</div>

      <div class="forge-footer">
        <button type="button" class="btn btn-primary forge-drive-btn" data-forge-test-drive>🏁 TEST DRIVE (3D)</button>
        <button type="button" class="btn" data-forge-save>💾 SAVE TRACK</button>
        <button type="button" class="btn" data-forge-copy-link>🔗 COPY SHARE LINK</button>
        <button type="button" class="btn" data-forge-save-card>🖼️ SAVE CARD</button>
        <button type="button" class="btn btn-bsky" data-forge-publish>🦋 PUBLISH TO BLUESKY PDS</button>
        <button type="button" class="btn btn-bsky ${this.lastPublishedAtUri ? '' : 'hidden'}" data-forge-post-bsky>📢 POST ON BLUESKY</button>
      </div>
    `;

    this.canvasEl = this.bodyEl.querySelector<HTMLCanvasElement>('[data-forge-canvas]');
    this.bindStaticEvents();
    this.updateHistoryButtons();
    this.updateValidityPill();
    this.renderSidebar();
    this.renderToyChips();
    this.drawCanvas();
  }

  private bindStaticEvents(): void {
    const tmplSel = this.bodyEl.querySelector<HTMLSelectElement>('[data-forge-template]');
    tmplSel?.addEventListener('change', () => {
      const id = tmplSel.value;
      const found = TRACK_FORGE_TEMPLATES.find((t) => t.id === id);
      if (!found) return;
      this.pushUndoSnapshot();
      this.draft = cloneDraft(found.draft);
      this.selectedNodeIdx = 0;
      this.selectedToy = null;
      this.lastPublishedAtUri = null;
      this.lastPublishedTrack = null;
      tmplSel.value = '';
      this.recomputeSpline();
      this.updateValidityPill();
      this.renderSidebar();
      this.renderToyChips();
      this.drawCanvas();
      this.setStatus(`Loaded template: ${found.draft.name}`, 'info');
    });

    this.bodyEl.querySelector('[data-forge-clone-current]')?.addEventListener('click', () => {
      const cur = this.callbacks.getCurrentTrack();
      this.pushUndoSnapshot();
      this.draft = draftFromTrack(cur);
      this.selectedNodeIdx = 0;
      this.selectedToy = null;
      this.lastPublishedAtUri = null;
      this.lastPublishedTrack = null;
      this.recomputeSpline();
      this.updateValidityPill();
      this.renderSidebar();
      this.renderToyChips();
      this.drawCanvas();
      this.setStatus(
        `Cloned "${cur.name}" into Track Forge — drag nodes or drop stunt toys!`,
        'ok',
      );
    });

    this.bodyEl.querySelector('[data-forge-undo]')?.addEventListener('click', () => {
      this.applyHistorySnapshot(this.undoStack, this.redoStack, 'Undid last Track Forge change.');
    });
    this.bodyEl.querySelector('[data-forge-redo]')?.addEventListener('click', () => {
      this.applyHistorySnapshot(this.redoStack, this.undoStack, 'Redid Track Forge change.');
    });
    if (!this.keydownBound) {
      this.keydownBound = true;
      window.addEventListener('keydown', (e) => this.handleForgeKeydown(e));
    }

    this.bodyEl.querySelector('[data-forge-save-card]')?.addEventListener('click', async () => {
      this.recomputeSpline();
      if (!this.lastValidation.ok || !this.lastValidation.track) {
        this.setStatus(
          `Fix geometry first: ${this.lastValidation.issues[0] ?? 'Invalid track'}`,
          'err',
        );
        return;
      }
      this.setStatus('Rendering 1200×630 Track Blueprint Card…', 'info');
      try {
        const tr = this.lastValidation.track;
        const { renderTrackForgeCard } = await import('./shareCards');
        const bytes = await renderTrackForgeCard({
          track: tr,
          authorHandle: this.callbacks.getAuthorHandle(),
        });
        if (!bytes) throw new Error('Card export unavailable in this browser');
        const blob = new Blob([bytes.buffer as ArrayBuffer], { type: 'image/jpeg' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `${tr.id || 'custom-track'}-card.jpg`;
        document.body.appendChild(a);
        a.click();
        a.remove();
        window.setTimeout(() => URL.revokeObjectURL(url), 4000);
        this.setStatus(`Downloaded 1200×630 card for "${tr.name}"!`, 'ok');
      } catch (err) {
        this.setStatus(err instanceof Error ? err.message : 'Failed exporting track card', 'err');
      }
    });

    this.bodyEl.querySelectorAll<HTMLButtonElement>('[data-forge-tool]').forEach((btn) => {
      btn.addEventListener('click', () => {
        this.activeTool = btn.dataset.forgeTool as ForgeToolId;
        this.bodyEl.querySelectorAll<HTMLButtonElement>('[data-forge-tool]').forEach((b) => {
          b.classList.toggle('active', b.dataset.forgeTool === this.activeTool);
        });
        this.updateCanvasHint();
      });
    });

    this.bindCanvasPointerEvents();

    // Footer actions
    this.bodyEl.querySelector('[data-forge-test-drive]')?.addEventListener('click', () => {
      this.recomputeSpline();
      if (!this.lastValidation.ok || !this.lastValidation.track) {
        this.setStatus(
          `Fix geometry first: ${this.lastValidation.issues[0] ?? 'Invalid track'}`,
          'err',
        );
        return;
      }
      this.callbacks.onSaveLocal(this.lastValidation.track);
      this.callbacks.onTestDrive(this.lastValidation.track);
    });

    this.bodyEl.querySelector('[data-forge-save]')?.addEventListener('click', async () => {
      this.recomputeSpline();
      if (!this.lastValidation.ok || !this.lastValidation.track) {
        this.setStatus(
          `Fix geometry first: ${this.lastValidation.issues[0] ?? 'Invalid track'}`,
          'err',
        );
        return;
      }
      const tr = this.lastValidation.track;
      tr.shareCode = await encodeTrackCode(tr);
      this.callbacks.onSaveLocal(tr);
      this.setStatus(`Saved "${tr.name}" (${tr.id}) to My & Community Tracks!`, 'ok');
    });

    this.bodyEl.querySelector('[data-forge-copy-link]')?.addEventListener('click', async () => {
      this.recomputeSpline();
      if (!this.lastValidation.ok || !this.lastValidation.track) {
        this.setStatus(
          `Fix geometry first: ${this.lastValidation.issues[0] ?? 'Invalid track'}`,
          'err',
        );
        return;
      }
      try {
        const tr = this.lastValidation.track;
        const target = this.lastPublishedAtUri ?? (await encodeTrackCode(tr));
        const shareUrl = buildTrackShareUrl(target);
        if (navigator.clipboard?.writeText) {
          await navigator.clipboard.writeText(shareUrl);
          this.setStatus(
            `Copied playable share link (${shareUrl.length} chars) to clipboard!`,
            'ok',
          );
        } else {
          this.setStatus(`Share URL: ${shareUrl}`, 'ok');
        }
      } catch (err) {
        this.setStatus(err instanceof Error ? err.message : 'Failed encoding share link', 'err');
      }
    });

    this.bodyEl.querySelector('[data-forge-publish]')?.addEventListener('click', async () => {
      if (!this.callbacks.isSignedIn()) {
        this.setStatus('Sign in with Bluesky first to publish to your sovereign PDS!', 'err');
        this.callbacks.onRequireSignIn();
        return;
      }
      this.recomputeSpline();
      if (!this.lastValidation.ok || !this.lastValidation.track) {
        this.setStatus(
          `Fix geometry first: ${this.lastValidation.issues[0] ?? 'Invalid track'}`,
          'err',
        );
        return;
      }
      this.setStatus('Publishing custom track record to your Bluesky PDS…', 'info');
      try {
        const res = await this.callbacks.onPublishToPds(this.lastValidation.track);
        this.lastPublishedAtUri = res.uri;
        this.lastPublishedTrack = res.track;
        this.draft.atUri = res.uri;
        this.bodyEl.querySelector('[data-forge-post-bsky]')?.classList.remove('hidden');
        const shareUrl = buildTrackShareUrl(res.uri);
        if (navigator.clipboard?.writeText) {
          await navigator.clipboard.writeText(shareUrl).catch(() => {});
        }
        this.setStatus(
          `Published to your PDS (${res.uri.slice(0, 48)}…)! AT-URI link copied!`,
          'ok',
        );
      } catch (err) {
        this.setStatus(err instanceof Error ? err.message : 'PDS publish failed', 'err');
      }
    });

    this.bodyEl.querySelector('[data-forge-post-bsky]')?.addEventListener('click', async () => {
      if (!this.lastPublishedAtUri || !this.lastPublishedTrack) return;
      this.setStatus('Posting playable track card to Bluesky…', 'info');
      try {
        const shareUrl = buildTrackShareUrl(this.lastPublishedAtUri);
        const out = await this.callbacks.onPostToBluesky(this.lastPublishedTrack, shareUrl);
        this.setStatus(`Posted live to Bluesky! ${out.bskyUrl}`, 'ok');
      } catch (err) {
        this.setStatus(err instanceof Error ? err.message : 'Failed posting to Bluesky', 'err');
      }
    });

    this.updateCanvasHint();
  }

  private handleForgeKeydown(e: KeyboardEvent): void {
    if (!this.bodyEl.closest('dialog')?.open) return;
    if (!(e.ctrlKey || e.metaKey)) return;
    const tag = (e.target as HTMLElement | null)?.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
    const key = e.key.toLowerCase();
    if (key === 'z' && !e.shiftKey) {
      e.preventDefault();
      this.applyHistorySnapshot(this.undoStack, this.redoStack, 'Undid last Track Forge change.');
    } else if (key === 'y' || (key === 'z' && e.shiftKey)) {
      e.preventDefault();
      this.applyHistorySnapshot(this.redoStack, this.undoStack, 'Redid Track Forge change.');
    }
  }

  private updateCanvasHint(): void {
    const el = this.bodyEl.querySelector<HTMLElement>('[data-forge-canvas-hint]');
    if (!el) return;
    const found = TOOL_BUTTONS.find((t) => t.id === this.activeTool);
    el.textContent = found?.tip ?? '';
  }

  private updateValidityPill(): void {
    const pill = this.bodyEl.querySelector<HTMLElement>('[data-forge-valid-pill]');
    if (!pill) return;
    const v = this.lastValidation;
    if (v.ok && v.track) {
      const km = ((v.lengthMeters ?? 0) / 1000).toFixed(2);
      const elev = v.elevationGainMeters ?? 0;
      const goldSec = (v.track.parTimesMs.gold / 1000).toFixed(1);
      const chaos = computeTrackChaosRating(v.track);
      pill.dataset.valid = '1';
      pill.textContent = `✓ VALID · ${km} KM · ▲${elev}M · GOLD ${goldSec}S · ${chaos.label}`;
    } else {
      pill.dataset.valid = '0';
      pill.textContent = `⚠ ${v.issues[0] ?? 'Fix track geometry'}`;
    }
  }

  private worldToCanvas(wx: number, wz: number): { cx: number; cy: number } {
    return {
      cx: wx * this.viewScale + this.viewOffX,
      cy: wz * this.viewScale + this.viewOffY,
    };
  }

  private canvasToWorld(cx: number, cy: number): { wx: number; wz: number } {
    return {
      wx: (cx - this.viewOffX) / this.viewScale,
      wz: (cy - this.viewOffY) / this.viewScale,
    };
  }

  private findClosestSplineHit(
    cx: number,
    cy: number,
  ): { sFrac: number; dCenter: number; distPx: number } | null {
    const sp = this.lastSpline;
    if (!sp) return null;
    let bestDist = Infinity;
    let bestIdx = 0;
    for (let i = 0; i < sp.sampleCount; i++) {
      const s = sp.samples[i];
      const p = this.worldToCanvas(s.pos.x, s.pos.z);
      const d = Math.hypot(cx - p.cx, cy - p.cy);
      if (d < bestDist) {
        bestDist = d;
        bestIdx = i;
      }
    }
    const smp = sp.samples[bestIdx];
    const worldPt = this.canvasToWorld(cx, cy);
    const dx = worldPt.wx - smp.pos.x;
    const dz = worldPt.wz - smp.pos.z;
    const dMeters = clamp(
      dx * smp.flatRight.x + dz * smp.flatRight.z,
      -smp.halfWidth * 0.75,
      smp.halfWidth * 0.75,
    );
    return {
      sFrac: bestIdx / sp.sampleCount,
      dCenter: Math.round(dMeters * 2) / 2,
      distPx: bestDist,
    };
  }

  private bindCanvasPointerEvents(): void {
    const canvas = this.canvasEl;
    if (!canvas) return;

    const getCanvasPos = (ev: PointerEvent | MouseEvent) => {
      const rect = canvas.getBoundingClientRect();
      return {
        cx: ((ev.clientX - rect.left) / Math.max(1, rect.width)) * canvas.width,
        cy: ((ev.clientY - rect.top) / Math.max(1, rect.height)) * canvas.height,
      };
    };

    canvas.addEventListener('pointerdown', (ev) => {
      const { cx, cy } = getCanvasPos(ev);

      if (this.activeTool === 'node') {
        // 1. Check control points first
        let bestNode = -1;
        let bestDist = 20;
        for (let i = 0; i < this.draft.controlPoints.length; i++) {
          const cp = this.draft.controlPoints[i];
          const p = this.worldToCanvas(cp.x, cp.z);
          const dist = Math.hypot(cx - p.cx, cy - p.cy);
          if (dist < bestDist) {
            bestDist = dist;
            bestNode = i;
          }
        }
        if (bestNode >= 0) {
          this.pushUndoSnapshot();
          this.selectedNodeIdx = bestNode;
          this.selectedToy = null;
          this.draggingNodeIdx = bestNode;
          this.activePointerId = ev.pointerId;
          canvas.setPointerCapture(ev.pointerId);
          this.renderSidebar();
          this.drawCanvas();
          return;
        }

        // 2. Otherwise check if user clicked a stunt toy marker to select & edit it
        const hit = this.findClosestSplineHit(cx, cy);
        if (hit && hit.distPx < 24) {
          const pickedToy = this.pickToyAtFrac(hit.sFrac);
          if (pickedToy) {
            this.selectedToy = pickedToy;
            this.renderSidebar();
            this.renderToyChips();
            this.drawCanvas();
            return;
          }
        }
        return;
      }

      // Stunt Toy Placement Mode: click right onto the track ribbon!
      const hit = this.findClosestSplineHit(cx, cy);
      if (!hit || hit.distPx > 42) {
        this.setStatus('Click directly on the track ribbon to place that stunt toy!', 'info');
        return;
      }
      this.placeStuntToyAt(this.activeTool, hit.sFrac, hit.dCenter);
    });

    canvas.addEventListener('pointermove', (ev) => {
      if (this.draggingNodeIdx < 0 || ev.pointerId !== this.activePointerId) return;
      const { cx, cy } = getCanvasPos(ev);
      const { wx, wz } = this.canvasToWorld(cx, cy);
      const node = this.draft.controlPoints[this.draggingNodeIdx];
      if (!node) return;
      const oldX = node.x;
      const oldZ = node.z;
      node.x = Math.round(clamp(wx, -1400, 1400));
      node.z = Math.round(clamp(wz, -1400, 1400));

      // Keep helical 360° loop pair rigidly shifted together when dragging a loop entry node!
      if ((node.loopRadius ?? 0) > 0) {
        const nextNode =
          this.draft.controlPoints[(this.draggingNodeIdx + 1) % this.draft.controlPoints.length];
        if (nextNode) {
          nextNode.x = Math.round(nextNode.x + (node.x - oldX));
          nextNode.z = Math.round(nextNode.z + (node.z - oldZ));
        }
      }

      this.lastPublishedAtUri = null;
      this.recomputeSpline();
      this.updateValidityPill();
      this.drawCanvas();
    });

    const endDrag = (ev: PointerEvent) => {
      if (ev.pointerId !== this.activePointerId) return;
      if (this.draggingNodeIdx >= 0) {
        this.draggingNodeIdx = -1;
        this.activePointerId = -1;
        this.renderSidebar();
      }
    };
    canvas.addEventListener('pointerup', endDrag);
    canvas.addEventListener('pointercancel', endDrag);

    // Double-click track ribbon in Node mode to insert a new control point smoothly!
    canvas.addEventListener('dblclick', (ev) => {
      if (this.activeTool !== 'node' || this.draft.controlPoints.length >= 26) return;
      const { cx, cy } = getCanvasPos(ev);
      const hit = this.findClosestSplineHit(cx, cy);
      if (!hit || hit.distPx > 28) return;
      const { wx, wz } = this.canvasToWorld(cx, cy);
      const n = this.draft.controlPoints.length;
      // Insert after closest control point segment
      let bestSeg = 0;
      let bestScore = Infinity;
      for (let i = 0; i < n; i++) {
        const a = this.draft.controlPoints[i];
        const b = this.draft.controlPoints[(i + 1) % n];
        if ((a.loopRadius ?? 0) > 0) continue; // never bisect inside a 360° loop pair
        const mx = (a.x + b.x) * 0.5;
        const mz = (a.z + b.z) * 0.5;
        const d = Math.hypot(wx - mx, wz - mz);
        if (d < bestScore) {
          bestScore = d;
          bestSeg = i;
        }
      }
      const a = this.draft.controlPoints[bestSeg];
      const b = this.draft.controlPoints[(bestSeg + 1) % n];
      const inserted: TrackControlPoint = {
        x: Math.round(wx),
        y: Math.round((a.y + b.y) * 0.5 * 10) / 10,
        z: Math.round(wz),
        width: Math.round(((a.width ?? 22) + (b.width ?? 22)) * 0.5 * 10) / 10,
        bank: Math.round(((a.bank ?? 0) + (b.bank ?? 0)) * 0.5 * 10) / 10,
      };
      this.pushUndoSnapshot();
      this.draft.controlPoints.splice(bestSeg + 1, 0, inserted);
      this.selectedNodeIdx = bestSeg + 1;
      this.selectedToy = null;
      this.recomputeSpline();
      this.updateValidityPill();
      this.renderSidebar();
      this.drawCanvas();
      this.setStatus(`Inserted control point #${bestSeg + 2}`, 'ok');
    });
  }

  private pickToyAtFrac(frac: number): SelectedToyRef | null {
    const f = this.draft.stuntFeatures;
    if (!f) return null;
    if (f.boostPads) {
      const idx = f.boostPads.findIndex((p) => isFracInRange(frac, p.startFrac, p.endFrac));
      if (idx >= 0) return { kind: 'boost', idx };
    }
    if (f.ramps) {
      const idx = f.ramps.findIndex((r) => isFracInRange(frac, r.startFrac, r.endFrac));
      if (idx >= 0) return { kind: 'ramp', idx };
    }
    if (f.gaps) {
      const idx = f.gaps.findIndex((g) => isFracInRange(frac, g.startFrac, g.endFrac));
      if (idx >= 0) return { kind: 'gap', idx };
    }
    if (f.drawbridges) {
      const idx = f.drawbridges.findIndex((d) => isFracInRange(frac, d.startFrac, d.endFrac));
      if (idx >= 0) return { kind: 'drawbridge', idx };
    }
    if (f.splitDividers) {
      const idx = f.splitDividers.findIndex((s) => isFracInRange(frac, s.startFrac, s.endFrac));
      if (idx >= 0) return { kind: 'split', idx };
    }
    if (f.tunnels) {
      const idx = f.tunnels.findIndex((t) => isFracInRange(frac, t.startFrac, t.endFrac));
      if (idx >= 0) return { kind: 'tunnel', idx };
    }
    if (f.smashGates) {
      const idx = f.smashGates.findIndex((g) => Math.abs(frac - g.sFrac) < 0.02);
      if (idx >= 0) return { kind: 'smash', idx };
    }
    if (f.hazards) {
      const idx = f.hazards.findIndex((h) =>
        h.kind === 'sweeper'
          ? Math.abs(frac - h.sFrac) < 0.02
          : isFracInRange(frac, h.startFrac, h.endFrac),
      );
      if (idx >= 0) return { kind: 'hazard', idx };
    }
    return null;
  }

  private resolveDefaultSplitStyle(): SplitDividerFeature['style'] {
    if (this.draft.theme === 'neotokyo' || this.draft.theme === 'fantasy') return 'neon-island';
    if (this.draft.theme === 'outback' || this.draft.theme === 'americana') return 'canyon-rock';
    if (this.draft.theme === 'frost') return 'ice-ridge';
    return 'concrete';
  }

  private resolveDefaultTunnelStyle(): TunnelFeature['style'] {
    if (this.draft.theme === 'coastal') return 'underwater-glass';
    if (this.draft.theme === 'frost') return 'crystal-cavern';
    if (this.draft.theme === 'neotokyo' || this.draft.theme === 'fantasy') return 'neon-cyber';
    return 'alpine-bore';
  }

  private resolveDefaultSmashStyle(): SmashGateFeature['style'] {
    if (this.draft.theme === 'outback' || this.draft.theme === 'americana') return 'rally-crates';
    if (this.draft.theme === 'neotokyo' || this.draft.theme === 'frost') return 'neon-glass';
    return 'foam-chevron';
  }

  private placeBoostPad(f: TrackStuntFeatures, start: number, snapD: number): boolean {
    f.boostPads = f.boostPads ?? [];
    if (f.boostPads.length >= 10) {
      this.setStatus('Max 10 boost pads per track', 'err');
      return false;
    }
    const pad: BoostPadFeature = {
      startFrac: start,
      endFrac: clamp(start + 0.032, 0.04, 0.97),
      dCenter: snapD,
      halfWidth: 6.5,
      boostSpeed: 17.5,
      duration: 1.6,
    };
    f.boostPads.push(pad);
    this.selectedToy = { kind: 'boost', idx: f.boostPads.length - 1 };
    this.setStatus('Placed ⚡ Boost Pad!', 'ok');
    return true;
  }

  private placeKickerRamp(f: TrackStuntFeatures, start: number, snapD: number): boolean {
    f.ramps = f.ramps ?? [];
    if (f.ramps.length >= 8) {
      this.setStatus('Max 8 kicker ramps per track', 'err');
      return false;
    }
    const ramp: KickerRampFeature = {
      startFrac: start,
      endFrac: clamp(start + 0.03, 0.04, 0.97),
      dCenter: snapD,
      halfWidth: Math.abs(snapD) > 2 ? 5.0 : 9.5,
      height: 3.3,
      launchVy: 14.8,
      isShortcut: Math.abs(snapD) > 2,
    };
    f.ramps.push(ramp);
    this.selectedToy = { kind: 'ramp', idx: f.ramps.length - 1 };
    this.setStatus('Placed 🟠 Kicker Ramp!', 'ok');
    return true;
  }

  private placeChasmGap(f: TrackStuntFeatures, start: number): boolean {
    f.gaps = f.gaps ?? [];
    if (f.gaps.length >= 4) {
      this.setStatus('Max 4 chasm gaps per track', 'err');
      return false;
    }
    const gapStart = clamp(start, 0.08, 0.92);
    const gap: ChasmGapFeature = {
      startFrac: gapStart,
      endFrac: clamp(gapStart + 0.028, 0.1, 0.96),
      bypassSide: 'left',
      bypassWidth: 5.4,
      dropDepth: 2.8,
    };
    f.gaps.push(gap);
    // Smart Auto-Helper: drop a launch ramp right ahead of the chasm so it's immediately jumpable!
    f.ramps = f.ramps ?? [];
    const hasApproachRamp = f.ramps.some((r) => Math.abs(r.endFrac - gapStart) < 0.02);
    if (!hasApproachRamp && f.ramps.length < 8) {
      f.ramps.push({
        startFrac: clamp(gapStart - 0.03, 0.03, 0.9),
        endFrac: clamp(gapStart - 0.002, 0.05, 0.92),
        dCenter: 0,
        halfWidth: 10.0,
        height: 3.4,
        launchVy: 15.2,
      });
    }
    this.selectedToy = { kind: 'gap', idx: f.gaps.length - 1 };
    this.setStatus('Placed 🕳️ Chasm Gap (+ auto-paired Launch Ramp)!', 'ok');
    return true;
  }

  private placeDrawbridge(f: TrackStuntFeatures, start: number): boolean {
    f.drawbridges = f.drawbridges ?? [];
    if (f.drawbridges.length >= 4) {
      this.setStatus('Max 4 drawbridges per track', 'err');
      return false;
    }
    const db: DrawbridgeFeature = {
      startFrac: start,
      endFrac: clamp(start + 0.042, 0.06, 0.96),
      cycleSec: 12.0,
      phaseSec: 1.5,
      maxAngleDeg: 30,
      bypassSide: 'right',
      bypassWidth: 6.0,
    };
    f.drawbridges.push(db);
    this.selectedToy = { kind: 'drawbridge', idx: f.drawbridges.length - 1 };
    this.setStatus('Placed 🌉 Timed Hydraulic Drawbridge!', 'ok');
    return true;
  }

  private placeSplitDivider(f: TrackStuntFeatures, start: number): boolean {
    f.splitDividers = f.splitDividers ?? [];
    if (f.splitDividers.length >= 4) {
      this.setStatus('Max 4 split islands per track', 'err');
      return false;
    }
    const end = clamp(start + 0.12, 0.1, 0.96);
    const style = this.resolveDefaultSplitStyle();
    f.splitDividers.push({ startFrac: start, endFrac: end, dCenter: 0, halfWidth: 3.4, style });
    // Smart Auto-Widen nearby control points so both split branches have lush racing room!
    const n = this.draft.controlPoints.length;
    const centerNode = Math.round((start + end) * 0.5 * n) % n;
    for (const offset of [-1, 0, 1]) {
      const cp = this.draft.controlPoints[(centerNode + offset + n) % n];
      if (cp && (cp.width ?? 22) < 34) cp.width = 34;
    }
    this.selectedToy = { kind: 'split', idx: f.splitDividers.length - 1 };
    this.setStatus('Placed 🚧 Split Divider Island (auto-widened road to 34m)!', 'ok');
    return true;
  }

  private placeTunnel(f: TrackStuntFeatures, start: number): boolean {
    f.tunnels = f.tunnels ?? [];
    if (f.tunnels.length >= 4) {
      this.setStatus('Max 4 tunnels per track', 'err');
      return false;
    }
    const style = this.resolveDefaultTunnelStyle();
    f.tunnels.push({
      startFrac: start,
      endFrac: clamp(start + 0.11, 0.08, 0.96),
      style,
      height: 11.5,
    });
    this.selectedToy = { kind: 'tunnel', idx: f.tunnels.length - 1 };
    this.setStatus(`Placed 🚇 ${style} Tunnel (live WebAudio reverb enabled)!`, 'ok');
    return true;
  }

  private placeSmashGate(f: TrackStuntFeatures, start: number, snapD: number): boolean {
    f.smashGates = f.smashGates ?? [];
    if (f.smashGates.length >= 12) {
      this.setStatus('Max 12 smash gates per track', 'err');
      return false;
    }
    const style = this.resolveDefaultSmashStyle();
    f.smashGates.push({ sFrac: start, dCenter: snapD, halfWidth: 5.0, style, boostBonus: 0.6 });
    this.selectedToy = { kind: 'smash', idx: f.smashGates.length - 1 };
    this.setStatus('Placed 💥 Destructible Shortcut Gate!', 'ok');
    return true;
  }

  private placeHazard(
    f: TrackStuntFeatures,
    tool: 'puddle' | 'crosswind' | 'sweeper',
    start: number,
    snapD: number,
  ): boolean {
    f.hazards = f.hazards ?? [];
    if (f.hazards.length >= 12) {
      this.setStatus('Max 12 hazards per track', 'err');
      return false;
    }
    const hz: TrackHazardFeature =
      tool === 'puddle'
        ? {
            kind: 'puddle',
            startFrac: start,
            endFrac: clamp(start + 0.04, 0.05, 0.96),
            dCenter: snapD,
            halfWidth: 4.8,
          }
        : tool === 'crosswind'
          ? {
              kind: 'crosswind',
              startFrac: start,
              endFrac: clamp(start + 0.1, 0.08, 0.96),
              strength: 10,
              cycleSec: 5.0,
              phaseSec: 0.4,
            }
          : {
              kind: 'sweeper',
              sFrac: start,
              sweepHalfSpan: 6.5,
              barHalfWidth: 2.2,
              cycleSec: 4.5,
              phaseSec: 0.2,
              style: 'laser',
            };
    f.hazards.push(hz);
    this.selectedToy = { kind: 'hazard', idx: f.hazards.length - 1 };
    this.setStatus(`Placed ${tool.toUpperCase()} hazard!`, 'ok');
    return true;
  }

  private placeStuntToyAt(tool: ForgeToolId, sFrac: number, dCenter: number): void {
    this.pushUndoSnapshot();
    const f = this.ensureStuntFeatures();
    const start = clamp(Math.round(sFrac * 1000) / 1000, 0.03, 0.92);
    const snapD = Math.abs(dCenter) < 2.2 ? 0 : Math.round(dCenter * 2) / 2;
    this.lastPublishedAtUri = null;

    let placed = false;
    switch (tool) {
      case 'boost':
        placed = this.placeBoostPad(f, start, snapD);
        break;
      case 'ramp':
        placed = this.placeKickerRamp(f, start, snapD);
        break;
      case 'gap':
        placed = this.placeChasmGap(f, start);
        break;
      case 'drawbridge':
        placed = this.placeDrawbridge(f, start);
        break;
      case 'split':
        placed = this.placeSplitDivider(f, start);
        break;
      case 'tunnel':
        placed = this.placeTunnel(f, start);
        break;
      case 'smash':
        placed = this.placeSmashGate(f, start, snapD);
        break;
      case 'puddle':
      case 'crosswind':
      case 'sweeper':
        placed = this.placeHazard(f, tool, start, snapD);
        break;
      default:
        break;
    }
    if (!placed) return;

    this.recomputeSpline();
    this.updateValidityPill();
    this.renderSidebar();
    this.renderToyChips();
    this.drawCanvas();
  }

  private renderToyChips(): void {
    const el = this.bodyEl.querySelector<HTMLElement>('[data-forge-toy-chips]');
    if (!el) return;
    const f = this.draft.stuntFeatures;
    const chips: string[] = [];
    const addChip = (kind: SelectedToyRef['kind'], idx: number, label: string) => {
      const active =
        this.selectedToy?.kind === kind && this.selectedToy.idx === idx ? 'active' : '';
      chips.push(
        `<button type="button" class="forge-toy-chip ${active}" data-select-toy="${kind}:${idx}">${escapeHtml(label)}</button>`,
      );
    };
    f?.boostPads?.forEach((p, i) =>
      addChip('boost', i, `⚡ Boost ${Math.round(p.startFrac * 100)}%`),
    );
    f?.ramps?.forEach((r, i) => addChip('ramp', i, `🟠 Ramp ${Math.round(r.startFrac * 100)}%`));
    f?.gaps?.forEach((g, i) => addChip('gap', i, `🕳️ Chasm ${Math.round(g.startFrac * 100)}%`));
    f?.drawbridges?.forEach((d, i) =>
      addChip('drawbridge', i, `🌉 Bridge ${Math.round(d.startFrac * 100)}%`),
    );
    f?.splitDividers?.forEach((s, i) =>
      addChip('split', i, `🚧 Split ${Math.round(s.startFrac * 100)}%`),
    );
    f?.tunnels?.forEach((t, i) =>
      addChip('tunnel', i, `🚇 Tunnel ${Math.round(t.startFrac * 100)}%`),
    );
    f?.smashGates?.forEach((g, i) => addChip('smash', i, `💥 Gate ${Math.round(g.sFrac * 100)}%`));
    f?.hazards?.forEach((h, i) =>
      addChip(
        'hazard',
        i,
        h.kind === 'puddle'
          ? `🌊 Puddle ${Math.round(h.startFrac * 100)}%`
          : h.kind === 'crosswind'
            ? `💨 Wind ${Math.round(h.startFrac * 100)}%`
            : `🔴 Sweeper ${Math.round(h.sFrac * 100)}%`,
      ),
    );
    el.innerHTML =
      chips.length > 0
        ? chips.join('')
        : '<span class="forge-empty-hint">Pick a Stunt Toy above and click anywhere on the track to place it!</span>';

    el.querySelectorAll<HTMLButtonElement>('[data-select-toy]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const [kind, idxStr] = (btn.dataset.selectToy ?? '').split(':');
        this.selectedToy = { kind: kind as SelectedToyRef['kind'], idx: Number(idxStr) };
        this.renderSidebar();
        this.renderToyChips();
        this.drawCanvas();
      });
    });
  }

  private renderSidebar(): void {
    const sb = this.bodyEl.querySelector<HTMLElement>('[data-forge-sidebar]');
    if (!sb) return;

    const themeOpts = THEME_OPTIONS.map(
      (th) =>
        `<option value="${th.id}" ${this.draft.theme === th.id ? 'selected' : ''}>${th.label}</option>`,
    ).join('');

    const surfOpts: Array<{ id: TrackSurfaceKind; label: string }> = [
      { id: 'asphalt', label: 'ASPHALT' },
      { id: 'gravel', label: 'GRAVEL · DIRT' },
      { id: 'ice', label: 'SNOW · ICE' },
      { id: 'mixed', label: 'MIXED RALLY' },
    ];

    const detailHtml = this.selectedToy
      ? this.renderToyInspector(this.selectedToy)
      : this.renderNodeInspector();

    sb.innerHTML = `
      <section class="forge-card">
        <div class="forge-card-title">TRACK IDENTITY</div>
        <label class="forge-field">
          <span>NAME</span>
          <input type="text" class="arcade-input" maxlength="36" data-forge-name />
        </label>
        <div class="forge-row-2">
          <label class="forge-field">
            <span>BIOME THEME</span>
            <select class="arcade-select" data-forge-theme>${themeOpts}</select>
          </label>
          <label class="forge-field">
            <span>SURFACE</span>
            <select class="arcade-select" data-forge-surface>
              ${surfOpts.map((s) => `<option value="${s.id}" ${this.draft.surface === s.id ? 'selected' : ''}>${s.label}</option>`).join('')}
            </select>
          </label>
        </div>
        <div class="forge-row-2">
          <label class="forge-field">
            <span>LOCATION</span>
            <input type="text" class="arcade-input" maxlength="32" data-forge-location />
          </label>
          <label class="forge-field">
            <span>LAPS</span>
            <select class="arcade-select" data-forge-laps>
              ${[1, 2, 3, 4, 5].map((l) => `<option value="${l}" ${this.draft.laps === l ? 'selected' : ''}>${l} LAPS</option>`).join('')}
            </select>
          </label>
        </div>
      </section>

      <section class="forge-card">
        ${detailHtml}
      </section>
    `;

    // Assign user-editable text fields via DOM properties (never via innerHTML interpolation)
    const nameInput = sb.querySelector<HTMLInputElement>('[data-forge-name]');
    if (nameInput) {
      nameInput.value = this.draft.name;
      nameInput.addEventListener('input', (e) => {
        this.draft.name = (e.target as HTMLInputElement).value;
        this.recomputeSpline();
        this.updateValidityPill();
      });
    }
    const locInput = sb.querySelector<HTMLInputElement>('[data-forge-location]');
    if (locInput) {
      locInput.value = this.draft.location;
      locInput.addEventListener('input', (e) => {
        this.draft.location = (e.target as HTMLInputElement).value;
      });
    }
    sb.querySelector<HTMLSelectElement>('[data-forge-theme]')?.addEventListener('change', (e) => {
      this.draft.theme = (e.target as HTMLSelectElement).value as TrackThemeId;
      this.recomputeSpline();
      this.drawCanvas();
    });
    sb.querySelector<HTMLSelectElement>('[data-forge-surface]')?.addEventListener('change', (e) => {
      this.draft.surface = (e.target as HTMLSelectElement).value as TrackSurfaceKind;
      this.recomputeSpline();
      this.updateValidityPill();
      this.drawCanvas();
    });
    sb.querySelector<HTMLSelectElement>('[data-forge-laps]')?.addEventListener('change', (e) => {
      this.draft.laps = Number((e.target as HTMLSelectElement).value) || 3;
    });

    this.bindInspectorEvents(sb);
  }

  private renderNodeInspector(): string {
    const idx = clamp(this.selectedNodeIdx, 0, this.draft.controlPoints.length - 1);
    const cp = this.draft.controlPoints[idx];
    const hasLoop = (cp.loopRadius ?? 0) > 0;
    const canDelete = this.draft.controlPoints.length > 6 && !hasLoop;

    const yVal = Math.round(safeNum(cp.y, 0));
    const wVal = Math.round(safeNum(cp.width, 22));
    const bankVal = Math.round(safeNum(cp.bank, 0));
    const loopR = Math.round(safeNum(cp.loopRadius, 27));

    return `
      <div class="forge-card-title">NODE #${idx + 1} OF ${this.draft.controlPoints.length}</div>
      <label class="forge-slider-row">
        <span>ELEVATION Y <strong data-val-y>${yVal}m</strong></span>
        <input type="range" min="-6" max="90" step="1" value="${yVal}" data-node-y aria-valuetext="${yVal} meters" />
      </label>
      <label class="forge-slider-row">
        <span>ROAD WIDTH <strong data-val-w>${wVal}m</strong></span>
        <input type="range" min="17" max="36" step="1" value="${wVal}" data-node-w aria-valuetext="${wVal} meters" />
      </label>
      <label class="forge-slider-row">
        <span>BANKING <strong data-val-bank>${bankVal}°</strong></span>
        <input type="range" min="-76" max="76" step="2" value="${bankVal}" data-node-bank aria-valuetext="${bankVal} degrees" />
      </label>
      <div class="forge-loop-box">
        <label class="forge-check-row">
          <input type="checkbox" ${hasLoop ? 'checked' : ''} data-node-loop-toggle />
          <span>🌀 360° VERTICAL LOOP AFTER NODE #${idx + 1}</span>
        </label>
        ${
          hasLoop
            ? `<label class="forge-slider-row">
                <span>LOOP RADIUS <strong data-val-lr>${loopR}m</strong></span>
                <input type="range" min="22" max="34" step="1" value="${loopR}" data-node-loop-r />
              </label>`
            : ''
        }
      </div>
      <div class="forge-btn-row">
        <button type="button" class="btn btn-sm" data-node-insert>+ INSERT NODE</button>
        <button type="button" class="btn btn-sm btn-danger" data-node-delete ${canDelete ? '' : 'disabled'}>DELETE NODE</button>
      </div>
    `;
  }

  private buildBoostInspector(
    p: BoostPadFeature,
    idx: number,
  ): { title: string; controls: string } {
    const pos = Math.round(safeNum(p.startFrac, 0) * 100);
    const dVal = safeNum(p.dCenter, 0);
    const hwVal = safeNum(p.halfWidth, 5);
    return {
      title: `⚡ BOOST PAD #${idx + 1}`,
      controls: `
        <label class="forge-slider-row"><span>POSITION <strong>${pos}%</strong></span>
          <input type="range" min="3" max="94" step="1" value="${pos}" data-toy-pos /></label>
        <label class="forge-slider-row"><span>LANE OFFSET <strong>${dVal}m</strong></span>
          <input type="range" min="-11" max="11" step="0.5" value="${dVal}" data-toy-d /></label>
        <label class="forge-slider-row"><span>WIDTH <strong>${hwVal * 2}m</strong></span>
          <input type="range" min="3" max="10" step="0.5" value="${hwVal}" data-toy-hw /></label>
      `,
    };
  }

  private buildRampInspector(
    r: KickerRampFeature,
    idx: number,
  ): { title: string; controls: string } {
    const pos = Math.round(safeNum(r.startFrac, 0) * 100);
    const dVal = safeNum(r.dCenter, 0);
    const vyVal = safeNum(r.launchVy, 14);
    return {
      title: `🟠 KICKER RAMP #${idx + 1}`,
      controls: `
        <label class="forge-slider-row"><span>POSITION <strong>${pos}%</strong></span>
          <input type="range" min="3" max="94" step="1" value="${pos}" data-toy-pos /></label>
        <label class="forge-slider-row"><span>LANE OFFSET <strong>${dVal}m</strong></span>
          <input type="range" min="-10" max="10" step="0.5" value="${dVal}" data-toy-d /></label>
        <label class="forge-slider-row"><span>LAUNCH POWER <strong>${vyVal}</strong></span>
          <input type="range" min="9" max="17" step="0.5" value="${vyVal}" data-toy-vy /></label>
      `,
    };
  }

  private buildGapInspector(g: ChasmGapFeature, idx: number): { title: string; controls: string } {
    return {
      title: `🕳️ CHASM GAP #${idx + 1}`,
      controls: `
        <label class="forge-slider-row"><span>POSITION <strong>${Math.round(g.startFrac * 100)}%</strong></span>
          <input type="range" min="5" max="93" step="1" value="${Math.round(g.startFrac * 100)}" data-toy-pos /></label>
        <label class="forge-field"><span>SIDE BYPASS CATWALK</span>
          <select class="arcade-select" data-toy-bypass>
            <option value="left" ${g.bypassSide === 'left' ? 'selected' : ''}>LEFT BYPASS</option>
            <option value="right" ${g.bypassSide === 'right' ? 'selected' : ''}>RIGHT BYPASS</option>
            <option value="" ${!g.bypassSide ? 'selected' : ''}>NONE (MUST JUMP!)</option>
          </select>
        </label>
      `,
    };
  }

  private buildDrawbridgeInspector(
    db: DrawbridgeFeature,
    idx: number,
  ): { title: string; controls: string } {
    const pos = Math.round(safeNum(db.startFrac, 0) * 100);
    const cyc = safeNum(db.cycleSec, 12);
    return {
      title: `🌉 DRAWBRIDGE #${idx + 1}`,
      controls: `
        <label class="forge-slider-row"><span>POSITION <strong>${pos}%</strong></span>
          <input type="range" min="4" max="92" step="1" value="${pos}" data-toy-pos /></label>
        <label class="forge-slider-row"><span>CYCLE PERIOD <strong>${cyc}s</strong></span>
          <input type="range" min="7" max="18" step="0.5" value="${cyc}" data-toy-cycle /></label>
        <label class="forge-field"><span>SIDE BYPASS</span>
          <select class="arcade-select" data-toy-bypass>
            <option value="right" ${db.bypassSide === 'right' ? 'selected' : ''}>RIGHT BYPASS</option>
            <option value="left" ${db.bypassSide === 'left' ? 'selected' : ''}>LEFT BYPASS</option>
            <option value="" ${!db.bypassSide ? 'selected' : ''}>NONE</option>
          </select>
        </label>
      `,
    };
  }

  private buildSplitInspector(
    s: SplitDividerFeature,
    idx: number,
  ): { title: string; controls: string } {
    return {
      title: `🚧 SPLIT ISLAND #${idx + 1}`,
      controls: `
        <label class="forge-slider-row"><span>POSITION <strong>${Math.round(s.startFrac * 100)}%</strong></span>
          <input type="range" min="5" max="85" step="1" value="${Math.round(s.startFrac * 100)}" data-toy-pos /></label>
        <label class="forge-field"><span>STYLE</span>
          <select class="arcade-select" data-toy-style>
            <option value="concrete" ${s.style === 'concrete' ? 'selected' : ''}>CONCRETE</option>
            <option value="neon-island" ${s.style === 'neon-island' ? 'selected' : ''}>NEON MONOLITH</option>
            <option value="canyon-rock" ${s.style === 'canyon-rock' ? 'selected' : ''}>CANYON ROCK</option>
            <option value="ice-ridge" ${s.style === 'ice-ridge' ? 'selected' : ''}>ICE RIDGE</option>
          </select>
        </label>
      `,
    };
  }

  private buildTunnelInspector(t: TunnelFeature, idx: number): { title: string; controls: string } {
    return {
      title: `🚇 TUNNEL #${idx + 1}`,
      controls: `
        <label class="forge-slider-row"><span>POSITION <strong>${Math.round(t.startFrac * 100)}%</strong></span>
          <input type="range" min="3" max="85" step="1" value="${Math.round(t.startFrac * 100)}" data-toy-pos /></label>
        <label class="forge-field"><span>STYLE</span>
          <select class="arcade-select" data-toy-style>
            <option value="underwater-glass" ${t.style === 'underwater-glass' ? 'selected' : ''}>UNDERWATER GLASS</option>
            <option value="neon-cyber" ${t.style === 'neon-cyber' ? 'selected' : ''}>NEON CYBER STROBE</option>
            <option value="crystal-cavern" ${t.style === 'crystal-cavern' ? 'selected' : ''}>CRYSTAL ICE CAVERN</option>
            <option value="alpine-bore" ${t.style === 'alpine-bore' ? 'selected' : ''}>GRANITE ROCK BORE</option>
          </select>
        </label>
      `,
    };
  }

  private buildSmashInspector(
    g: SmashGateFeature,
    idx: number,
  ): { title: string; controls: string } {
    const pos = Math.round(safeNum(g.sFrac, 0) * 100);
    const dVal = safeNum(g.dCenter, 0);
    return {
      title: `💥 SMASH GATE #${idx + 1}`,
      controls: `
        <label class="forge-slider-row"><span>POSITION <strong>${pos}%</strong></span>
          <input type="range" min="3" max="96" step="1" value="${pos}" data-toy-pos /></label>
        <label class="forge-slider-row"><span>LANE OFFSET <strong>${dVal}m</strong></span>
          <input type="range" min="-11" max="11" step="0.5" value="${dVal}" data-toy-d /></label>
        <label class="forge-field"><span>STYLE</span>
          <select class="arcade-select" data-toy-style>
            <option value="foam-chevron" ${g.style === 'foam-chevron' ? 'selected' : ''}>FOAM CHEVRON</option>
            <option value="neon-glass" ${g.style === 'neon-glass' ? 'selected' : ''}>SHATTER GLASS</option>
            <option value="rally-crates" ${g.style === 'rally-crates' ? 'selected' : ''}>RALLY CRATES</option>
          </select>
        </label>
      `,
    };
  }

  private buildHazardInspector(h: TrackHazardFeature): { title: string; controls: string } {
    const title =
      h.kind === 'puddle'
        ? '🌊 HYDROPLANE PUDDLE'
        : h.kind === 'crosswind'
          ? '💨 CROSSWIND ZONE'
          : '🔴 MOVING SWEEPER';
    const posVal = Math.round((h.kind === 'sweeper' ? h.sFrac : h.startFrac) * 100);
    const styleField =
      h.kind === 'sweeper'
        ? `<label class="forge-field"><span>STYLE</span>
            <select class="arcade-select" data-toy-style>
              <option value="laser" ${h.style === 'laser' ? 'selected' : ''}>CRIMSON LASER</option>
              <option value="crane" ${h.style === 'crane' ? 'selected' : ''}>HARBOR CRANE</option>
              <option value="drone" ${h.style === 'drone' ? 'selected' : ''}>CYBER DRONE</option>
            </select>
          </label>`
        : '';
    return {
      title,
      controls: `
        <label class="forge-slider-row"><span>POSITION <strong>${posVal}%</strong></span>
          <input type="range" min="4" max="94" step="1" value="${posVal}" data-toy-pos /></label>
        ${styleField}
      `,
    };
  }

  private resolveToyInspectorSpec(
    ref: SelectedToyRef,
    f: TrackStuntFeatures,
  ): { title: string; controls: string } {
    switch (ref.kind) {
      case 'boost':
        return f.boostPads?.[ref.idx]
          ? this.buildBoostInspector(f.boostPads[ref.idx], ref.idx)
          : { title: 'STUNT TOY', controls: '' };
      case 'ramp':
        return f.ramps?.[ref.idx]
          ? this.buildRampInspector(f.ramps[ref.idx], ref.idx)
          : { title: 'STUNT TOY', controls: '' };
      case 'gap':
        return f.gaps?.[ref.idx]
          ? this.buildGapInspector(f.gaps[ref.idx], ref.idx)
          : { title: 'STUNT TOY', controls: '' };
      case 'drawbridge':
        return f.drawbridges?.[ref.idx]
          ? this.buildDrawbridgeInspector(f.drawbridges[ref.idx], ref.idx)
          : { title: 'STUNT TOY', controls: '' };
      case 'split':
        return f.splitDividers?.[ref.idx]
          ? this.buildSplitInspector(f.splitDividers[ref.idx], ref.idx)
          : { title: 'STUNT TOY', controls: '' };
      case 'tunnel':
        return f.tunnels?.[ref.idx]
          ? this.buildTunnelInspector(f.tunnels[ref.idx], ref.idx)
          : { title: 'STUNT TOY', controls: '' };
      case 'smash':
        return f.smashGates?.[ref.idx]
          ? this.buildSmashInspector(f.smashGates[ref.idx], ref.idx)
          : { title: 'STUNT TOY', controls: '' };
      case 'hazard':
        return f.hazards?.[ref.idx]
          ? this.buildHazardInspector(f.hazards[ref.idx])
          : { title: 'STUNT TOY', controls: '' };
      default:
        return { title: 'STUNT TOY', controls: '' };
    }
  }

  private renderToyInspector(ref: SelectedToyRef): string {
    const f = this.draft.stuntFeatures;
    if (!f) return '';
    const { title, controls } = this.resolveToyInspectorSpec(ref, f);
    return `
      <div class="forge-card-title">${title}</div>
      ${controls}
      <div class="forge-btn-row">
        <button type="button" class="btn btn-sm" data-toy-back-node>← EDIT NODES</button>
        <button type="button" class="btn btn-sm btn-danger" data-toy-delete>DELETE TOY</button>
      </div>
    `;
  }

  private bindInspectorEvents(sb: HTMLElement): void {
    const cp =
      this.draft.controlPoints[clamp(this.selectedNodeIdx, 0, this.draft.controlPoints.length - 1)];

    // Node sliders
    sb.querySelector<HTMLInputElement>('[data-node-y]')?.addEventListener('input', (e) => {
      const val = Number((e.target as HTMLInputElement).value);
      cp.y = val;
      if ((cp.loopRadius ?? 0) > 0) {
        const next =
          this.draft.controlPoints[(this.selectedNodeIdx + 1) % this.draft.controlPoints.length];
        if (next) next.y = val;
      }
      const lbl = sb.querySelector('[data-val-y]');
      if (lbl) lbl.textContent = `${val}m`;
      this.recomputeSpline();
      this.updateValidityPill();
      this.drawCanvas();
    });
    sb.querySelector<HTMLInputElement>('[data-node-w]')?.addEventListener('input', (e) => {
      const val = Number((e.target as HTMLInputElement).value);
      cp.width = val;
      const lbl = sb.querySelector('[data-val-w]');
      if (lbl) lbl.textContent = `${val}m`;
      this.recomputeSpline();
      this.updateValidityPill();
      this.drawCanvas();
    });
    sb.querySelector<HTMLInputElement>('[data-node-bank]')?.addEventListener('input', (e) => {
      const val = Number((e.target as HTMLInputElement).value);
      cp.bank = val;
      const lbl = sb.querySelector('[data-val-bank]');
      if (lbl) lbl.textContent = `${val}°`;
      this.recomputeSpline();
      this.updateValidityPill();
      this.drawCanvas();
    });
    sb.querySelector<HTMLInputElement>('[data-node-loop-toggle]')?.addEventListener(
      'change',
      (e) => {
        const on = (e.target as HTMLInputElement).checked;
        const pts = this.draft.controlPoints;
        const i = this.selectedNodeIdx;
        const n = pts.length;
        if (on) {
          const existingLoops = pts.filter((p) => (p.loopRadius ?? 0) > 0).length;
          if (existingLoops >= 2) {
            (e.target as HTMLInputElement).checked = false;
            this.setStatus('Max 2 vertical 360° loops per track!', 'err');
            return;
          }
          // Smart 1-click C2 helical loop insertion: compute incoming straight direction & insert parallel exit node +30m right!
          const prev = pts[(i - 1 + n) % n];
          const dx = cp.x - prev.x;
          const dz = cp.z - prev.z;
          const len = Math.hypot(dx, dz) || 1;
          const tx = dx / len;
          const tz = dz / len;
          // Flat right vector = cross((tx, 0, tz), (0, 1, 0)) = (-tz, 0, tx)
          const rx = -tz;
          const rz = tx;
          cp.loopRadius = 27;
          cp.bank = 0;
          cp.width = Math.min(22, cp.width ?? 21);
          const exitPt: TrackControlPoint = {
            x: Math.round(cp.x + rx * 30),
            y: cp.y,
            z: Math.round(cp.z + rz * 30),
            width: cp.width,
            bank: 0,
          };
          if (pts.length < 28) {
            pts.splice(i + 1, 0, exitPt);
          }
          this.setStatus('Spliced 🌀 360° Vertical Loop (+30m helical clearance)!', 'ok');
        } else {
          delete cp.loopRadius;
          this.setStatus('Removed 360° loop from node', 'info');
        }
        this.recomputeSpline();
        this.updateValidityPill();
        this.renderSidebar();
        this.drawCanvas();
      },
    );
    sb.querySelector<HTMLInputElement>('[data-node-loop-r]')?.addEventListener('input', (e) => {
      const val = Number((e.target as HTMLInputElement).value);
      cp.loopRadius = val;
      const lbl = sb.querySelector('[data-val-lr]');
      if (lbl) lbl.textContent = `${val}m`;
      this.recomputeSpline();
      this.updateValidityPill();
      this.drawCanvas();
    });
    sb.querySelector('[data-node-insert]')?.addEventListener('click', () => {
      const pts = this.draft.controlPoints;
      if (pts.length >= 28) {
        this.setStatus('Max 28 control points reached', 'err');
        return;
      }
      const i = this.selectedNodeIdx;
      const a = pts[i];
      const b = pts[(i + 1) % pts.length];
      pts.splice(i + 1, 0, {
        x: Math.round((a.x + b.x) * 0.5),
        y: Math.round((a.y + b.y) * 0.5 * 10) / 10,
        z: Math.round((a.z + b.z) * 0.5),
        width: a.width ?? 22,
        bank: 0,
      });
      this.selectedNodeIdx = i + 1;
      this.recomputeSpline();
      this.updateValidityPill();
      this.renderSidebar();
      this.drawCanvas();
    });
    sb.querySelector('[data-node-delete]')?.addEventListener('click', () => {
      if (this.draft.controlPoints.length <= 6) return;
      this.draft.controlPoints.splice(this.selectedNodeIdx, 1);
      this.selectedNodeIdx = Math.max(0, this.selectedNodeIdx - 1);
      this.recomputeSpline();
      this.updateValidityPill();
      this.renderSidebar();
      this.drawCanvas();
    });

    // Toy inspector controls
    const ref = this.selectedToy;
    const f = this.draft.stuntFeatures;
    if (ref && f) {
      const refreshToy = () => {
        this.lastPublishedAtUri = null;
        this.recomputeSpline();
        this.updateValidityPill();
        this.renderToyChips();
        this.drawCanvas();
      };
      sb.querySelector<HTMLInputElement>('[data-toy-pos]')?.addEventListener('input', (e) => {
        const nf = Number((e.target as HTMLInputElement).value) / 100;
        this.applyToyPositionChange(ref, f, nf);
        refreshToy();
      });
      sb.querySelector<HTMLInputElement>('[data-toy-d]')?.addEventListener('input', (e) => {
        const val = Number((e.target as HTMLInputElement).value);
        if (ref.kind === 'boost' && f.boostPads?.[ref.idx]) f.boostPads[ref.idx].dCenter = val;
        if (ref.kind === 'ramp' && f.ramps?.[ref.idx]) f.ramps[ref.idx].dCenter = val;
        if (ref.kind === 'smash' && f.smashGates?.[ref.idx]) f.smashGates[ref.idx].dCenter = val;
        refreshToy();
      });
      sb.querySelector<HTMLInputElement>('[data-toy-hw]')?.addEventListener('input', (e) => {
        const val = Number((e.target as HTMLInputElement).value);
        if (ref.kind === 'boost' && f.boostPads?.[ref.idx]) f.boostPads[ref.idx].halfWidth = val;
        refreshToy();
      });
      sb.querySelector<HTMLInputElement>('[data-toy-vy]')?.addEventListener('input', (e) => {
        const val = Number((e.target as HTMLInputElement).value);
        if (ref.kind === 'ramp' && f.ramps?.[ref.idx]) f.ramps[ref.idx].launchVy = val;
        refreshToy();
      });
      sb.querySelector<HTMLInputElement>('[data-toy-cycle]')?.addEventListener('input', (e) => {
        const val = Number((e.target as HTMLInputElement).value);
        if (ref.kind === 'drawbridge' && f.drawbridges?.[ref.idx])
          f.drawbridges[ref.idx].cycleSec = val;
        refreshToy();
      });
      sb.querySelector<HTMLSelectElement>('[data-toy-bypass]')?.addEventListener('change', (e) => {
        const val = (e.target as HTMLSelectElement).value;
        const side = val === 'left' || val === 'right' ? val : undefined;
        if (ref.kind === 'gap' && f.gaps?.[ref.idx]) f.gaps[ref.idx].bypassSide = side;
        if (ref.kind === 'drawbridge' && f.drawbridges?.[ref.idx])
          f.drawbridges[ref.idx].bypassSide = side;
        refreshToy();
      });
      sb.querySelector<HTMLSelectElement>('[data-toy-style]')?.addEventListener('change', (e) => {
        this.applyToyStyleChange(ref, f, (e.target as HTMLSelectElement).value);
        refreshToy();
      });
      sb.querySelector('[data-toy-back-node]')?.addEventListener('click', () => {
        this.selectedToy = null;
        this.renderSidebar();
        this.renderToyChips();
        this.drawCanvas();
      });
      sb.querySelector('[data-toy-delete]')?.addEventListener('click', () => {
        this.deleteToyByRef(ref, f);
        this.selectedToy = null;
        this.recomputeSpline();
        this.updateValidityPill();
        this.renderSidebar();
        this.renderToyChips();
        this.drawCanvas();
      });
    }
  }

  private shiftSpanStart(
    item: { startFrac: number; endFrac: number },
    nf: number,
    minSpan: number,
    maxEnd: number,
  ): void {
    const span = Math.max(minSpan, item.endFrac - item.startFrac);
    item.startFrac = nf;
    item.endFrac = clamp(nf + span, nf + minSpan, maxEnd);
  }

  private applyToyPositionChange(ref: SelectedToyRef, f: TrackStuntFeatures, nf: number): void {
    switch (ref.kind) {
      case 'boost':
        if (f.boostPads?.[ref.idx]) this.shiftSpanStart(f.boostPads[ref.idx], nf, 0.02, 0.99);
        break;
      case 'ramp':
        if (f.ramps?.[ref.idx]) this.shiftSpanStart(f.ramps[ref.idx], nf, 0.02, 0.99);
        break;
      case 'gap':
        if (f.gaps?.[ref.idx]) this.shiftSpanStart(f.gaps[ref.idx], nf, 0.02, 0.98);
        break;
      case 'drawbridge':
        if (f.drawbridges?.[ref.idx]) this.shiftSpanStart(f.drawbridges[ref.idx], nf, 0.03, 0.98);
        break;
      case 'split':
        if (f.splitDividers?.[ref.idx])
          this.shiftSpanStart(f.splitDividers[ref.idx], nf, 0.06, 0.98);
        break;
      case 'tunnel':
        if (f.tunnels?.[ref.idx]) this.shiftSpanStart(f.tunnels[ref.idx], nf, 0.06, 0.98);
        break;
      case 'smash':
        if (f.smashGates?.[ref.idx]) f.smashGates[ref.idx].sFrac = nf;
        break;
      case 'hazard': {
        const h = f.hazards?.[ref.idx];
        if (!h) break;
        if (h.kind === 'sweeper') h.sFrac = nf;
        else this.shiftSpanStart(h, nf, 0.03, 0.98);
        break;
      }
    }
  }

  private applyToyStyleChange(ref: SelectedToyRef, f: TrackStuntFeatures, val: string): void {
    if (ref.kind === 'split' && f.splitDividers?.[ref.idx]) {
      f.splitDividers[ref.idx].style = val as SplitDividerFeature['style'];
    } else if (ref.kind === 'tunnel' && f.tunnels?.[ref.idx]) {
      f.tunnels[ref.idx].style = val as TunnelFeature['style'];
    } else if (ref.kind === 'smash' && f.smashGates?.[ref.idx]) {
      f.smashGates[ref.idx].style = val as SmashGateFeature['style'];
    } else if (ref.kind === 'hazard' && f.hazards?.[ref.idx]?.kind === 'sweeper') {
      (f.hazards[ref.idx] as Extract<TrackHazardFeature, { kind: 'sweeper' }>).style = val as
        'laser' | 'crane' | 'drone';
    }
  }

  private deleteToyByRef(ref: SelectedToyRef, f: TrackStuntFeatures): void {
    this.pushUndoSnapshot();
    switch (ref.kind) {
      case 'boost':
        f.boostPads?.splice(ref.idx, 1);
        break;
      case 'ramp':
        f.ramps?.splice(ref.idx, 1);
        break;
      case 'gap':
        f.gaps?.splice(ref.idx, 1);
        break;
      case 'drawbridge':
        f.drawbridges?.splice(ref.idx, 1);
        break;
      case 'split':
        f.splitDividers?.splice(ref.idx, 1);
        break;
      case 'tunnel':
        f.tunnels?.splice(ref.idx, 1);
        break;
      case 'smash':
        f.smashGates?.splice(ref.idx, 1);
        break;
      case 'hazard':
        f.hazards?.splice(ref.idx, 1);
        break;
    }
  }

  private fitCanvasView(w: number, h: number): void {
    let minX = Infinity;
    let maxX = -Infinity;
    let minZ = Infinity;
    let maxZ = -Infinity;
    for (const p of this.draft.controlPoints) {
      if (p.x < minX) minX = p.x;
      if (p.x > maxX) maxX = p.x;
      if (p.z < minZ) minZ = p.z;
      if (p.z > maxZ) maxZ = p.z;
    }
    const pad = 110;
    const spanX = Math.max(260, maxX - minX + pad * 2);
    const spanZ = Math.max(260, maxZ - minZ + pad * 2);
    this.viewScale = Math.min((w - 64) / spanX, (h - 64) / spanZ);
    this.viewOffX = w * 0.5 - (minX + maxX) * 0.5 * this.viewScale;
    this.viewOffY = h * 0.5 - (minZ + maxZ) * 0.5 * this.viewScale;
  }

  private drawBlueprintGrid(ctx: CanvasRenderingContext2D, w: number, h: number): void {
    ctx.fillStyle = '#071225';
    ctx.fillRect(0, 0, w, h);

    ctx.strokeStyle = 'rgba(56, 189, 248, 0.11)';
    ctx.lineWidth = 1;
    const gridM = 100;
    const startWX = Math.floor(-this.viewOffX / this.viewScale / gridM) * gridM;
    const endWX = Math.ceil((w - this.viewOffX) / this.viewScale / gridM) * gridM;
    for (let wx = startWX; wx <= endWX; wx += gridM) {
      const cx = wx * this.viewScale + this.viewOffX;
      ctx.beginPath();
      ctx.moveTo(cx, 0);
      ctx.lineTo(cx, h);
      ctx.stroke();
    }
    const startWZ = Math.floor(-this.viewOffY / this.viewScale / gridM) * gridM;
    const endWZ = Math.ceil((h - this.viewOffY) / this.viewScale / gridM) * gridM;
    for (let wz = startWZ; wz <= endWZ; wz += gridM) {
      const cy = wz * this.viewScale + this.viewOffY;
      ctx.beginPath();
      ctx.moveTo(0, cy);
      ctx.lineTo(w, cy);
      ctx.stroke();
    }
  }

  private drawSplineSpan(
    ctx: CanvasRenderingContext2D,
    sp: TrackSpline,
    sF: number,
    eF: number,
    color: string,
    lw: number,
    dashed = false,
  ): void {
    const n = sp.sampleCount;
    ctx.save();
    ctx.strokeStyle = color;
    ctx.lineWidth = lw;
    if (dashed) ctx.setLineDash([6, 4]);
    ctx.beginPath();
    let started = false;
    for (let i = 0; i < n; i++) {
      if (!isFracInRange(i / n, sF, eF)) {
        started = false;
        continue;
      }
      const p = this.worldToCanvas(sp.samples[i].pos.x, sp.samples[i].pos.z);
      if (!started) {
        ctx.moveTo(p.cx, p.cy);
        started = true;
      } else {
        ctx.lineTo(p.cx, p.cy);
      }
    }
    ctx.stroke();
    ctx.restore();
  }

  private drawLoopHighlight(ctx: CanvasRenderingContext2D, sp: TrackSpline): void {
    ctx.save();
    ctx.strokeStyle = '#ff2a85';
    ctx.lineWidth = 7;
    ctx.beginPath();
    let inLoop = false;
    for (let i = 0; i < sp.sampleCount; i++) {
      if (sp.samples[i].isLoop) {
        const p = this.worldToCanvas(sp.samples[i].pos.x, sp.samples[i].pos.z);
        if (!inLoop) {
          ctx.moveTo(p.cx, p.cy);
          inLoop = true;
        } else {
          ctx.lineTo(p.cx, p.cy);
        }
      } else {
        inLoop = false;
      }
    }
    ctx.stroke();
    ctx.restore();
  }

  private drawStuntFeatureOverlays(ctx: CanvasRenderingContext2D, sp: TrackSpline): void {
    const sf = this.draft.stuntFeatures;
    if (!sf) return;
    sf.tunnels?.forEach((t) =>
      this.drawSplineSpan(ctx, sp, t.startFrac, t.endFrac, 'rgba(0, 245, 255, 0.45)', 16),
    );
    sf.splitDividers?.forEach((d) =>
      this.drawSplineSpan(ctx, sp, d.startFrac, d.endFrac, '#f97316', 4, true),
    );
    sf.boostPads?.forEach((b) =>
      this.drawSplineSpan(ctx, sp, b.startFrac, b.endFrac, '#00f5ff', 6),
    );
    sf.ramps?.forEach((r) => this.drawSplineSpan(ctx, sp, r.startFrac, r.endFrac, '#ff9f1c', 7));
    sf.gaps?.forEach((g) =>
      this.drawSplineSpan(ctx, sp, g.startFrac, g.endFrac, '#ff2442', 8, true),
    );
    sf.drawbridges?.forEach((d) =>
      this.drawSplineSpan(ctx, sp, d.startFrac, d.endFrac, '#ffea00', 8),
    );
    sf.hazards?.forEach((hz) => {
      if (hz.kind === 'puddle') {
        this.drawSplineSpan(ctx, sp, hz.startFrac, hz.endFrac, '#38bdf8', 6);
      } else if (hz.kind === 'crosswind') {
        this.drawSplineSpan(ctx, sp, hz.startFrac, hz.endFrac, '#bae6fd', 5, true);
      } else {
        const s = sp.sampleAtS(hz.sFrac * sp.totalLength);
        const p = this.worldToCanvas(s.pos.x, s.pos.z);
        ctx.fillStyle = '#ff0054';
        ctx.beginPath();
        ctx.arc(p.cx, p.cy, 7, 0, Math.PI * 2);
        ctx.fill();
      }
    });
    sf.smashGates?.forEach((g) => {
      const s = sp.sampleAtS(g.sFrac * sp.totalLength);
      const p = this.worldToCanvas(s.pos.x, s.pos.z);
      ctx.fillStyle = '#ff7b00';
      ctx.fillRect(p.cx - 6, p.cy - 6, 12, 12);
    });
  }

  private drawStartFinishMarker(ctx: CanvasRenderingContext2D, sp: TrackSpline): void {
    const s0 = sp.samples[0];
    const p0 = this.worldToCanvas(s0.pos.x, s0.pos.z);
    const ang = Math.atan2(s0.tangent.z, s0.tangent.x);
    ctx.save();
    ctx.translate(p0.cx, p0.cy);
    ctx.rotate(ang);
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(-3, -10, 6, 20);
    ctx.fillStyle = '#38bdf8';
    ctx.beginPath();
    ctx.moveTo(16, 0);
    ctx.lineTo(7, -6);
    ctx.lineTo(7, 6);
    ctx.closePath();
    ctx.fill();
    ctx.restore();
  }

  private drawSplineAndFeatures(ctx: CanvasRenderingContext2D, sp: TrackSpline): void {
    const theme = TRACK_THEMES[this.draft.theme];
    const n = sp.sampleCount;
    ctx.beginPath();
    for (let i = 0; i <= n; i++) {
      const s = sp.samples[i % n];
      const p = this.worldToCanvas(s.pos.x, s.pos.z);
      if (i === 0) ctx.moveTo(p.cx, p.cy);
      else ctx.lineTo(p.cx, p.cy);
    }
    ctx.lineWidth = Math.max(10, 22 * this.viewScale);
    ctx.lineJoin = 'round';
    ctx.strokeStyle = this.lastValidation.ok
      ? 'rgba(148, 163, 184, 0.25)'
      : 'rgba(255, 48, 80, 0.35)';
    ctx.stroke();

    ctx.lineWidth = Math.max(7, 16 * this.viewScale);
    ctx.strokeStyle =
      this.draft.surface === 'gravel'
        ? '#a85f2e'
        : this.draft.surface === 'ice'
          ? '#47b8df'
          : theme.isNight
            ? '#242e4d'
            : '#3c475f';
    ctx.stroke();

    this.drawLoopHighlight(ctx, sp);
    this.drawStuntFeatureOverlays(ctx, sp);
    this.drawStartFinishMarker(ctx, sp);
  }

  private drawControlPointHandles(ctx: CanvasRenderingContext2D): void {
    for (let i = 0; i < this.draft.controlPoints.length; i++) {
      const cp = this.draft.controlPoints[i];
      const p = this.worldToCanvas(cp.x, cp.z);
      const isSelected = !this.selectedToy && i === this.selectedNodeIdx;
      const isLoop = (cp.loopRadius ?? 0) > 0;
      ctx.beginPath();
      ctx.arc(p.cx, p.cy, isSelected ? 10.5 : 8, 0, Math.PI * 2);
      ctx.fillStyle = isLoop ? '#ff2a85' : isSelected ? '#ffea00' : '#0f172a';
      ctx.fill();
      ctx.lineWidth = isSelected ? 3 : 2;
      ctx.strokeStyle = isSelected ? '#00f5ff' : '#94a3b8';
      ctx.stroke();

      ctx.fillStyle = isSelected || isLoop ? '#061124' : '#e2e8f0';
      ctx.font = 'bold 10px ui-monospace, monospace';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(String(i + 1), p.cx, p.cy + 0.5);
    }
  }

  private drawCanvas(): void {
    const canvas = this.canvasEl;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const w = canvas.width;
    const h = canvas.height;
    // Fit view cleanly to control points (keep steady during active node drag so canvas never jumps under cursor!)
    if (this.draggingNodeIdx < 0) {
      this.fitCanvasView(w, h);
    }

    this.drawBlueprintGrid(ctx, w, h);
    if (this.lastSpline) {
      this.drawSplineAndFeatures(ctx, this.lastSpline);
    }
    this.drawControlPointHandles(ctx);
  }
}
