import type { P2PSessionSnapshot, P2PVisibility } from '../net/p2pSession';
import { renderTrackThumbnail } from '../render/trackThumbnails';
import type {
  AspectPreset,
  CarSpec,
  Difficulty,
  P2PRuleset,
  RaceCc,
  TrackDefinition,
} from '../sim/types';

export function buildIdleP2PSnapshot(params: {
  trackId: string;
  laps: number;
  aiCount: number;
  difficulty: Difficulty;
  raceCc: RaceCc;
  noContact: boolean;
  damageEnabled?: boolean;
  ruleset?: P2PRuleset;
  visibility?: P2PVisibility;
  region?: string;
}): P2PSessionSnapshot {
  return {
    role: 'idle',
    roomId: '',
    config: {
      roomId: '',
      trackId: params.trackId,
      laps: params.laps,
      aiCount: params.aiCount,
      difficulty: params.difficulty,
      raceCc: params.raceCc,
      maxPlayers: 8,
      noContact: params.noContact,
      damageEnabled: params.damageEnabled ?? true,
      ruleset: params.ruleset ?? 'standard',
    },
    visibility: params.visibility ?? 'public',
    region: params.region ?? 'global',
    localSlot: 0,
    peers: [],
    lobbyUri: null,
    inviteUrl: null,
    manualOfferCode: null,
    manualAnswerCode: null,
    signalingState: 'Ready to host, browse, or quick-play a live race',
    iceWarning: null,
    connectedPeerCount: 0,
    averageRttMs: 0,
  };
}

const lightDismissBoundDialogs = new WeakSet<HTMLDialogElement>();

function isPointerOutsideDialog(e: PointerEvent, dlg: HTMLDialogElement): boolean {
  const r = dlg.getBoundingClientRect();
  return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
}

export function bindDialogLightDismiss(dlg: HTMLDialogElement): void {
  if (lightDismissBoundDialogs.has(dlg)) return;
  lightDismissBoundDialogs.add(dlg);
  let downOut = false;
  dlg.addEventListener('pointerdown', (e) => {
    downOut = isPointerOutsideDialog(e, dlg);
  });
  dlg.addEventListener('pointerup', (e) => {
    if (downOut && isPointerOutsideDialog(e, dlg) && dlg.open) dlg.close();
    downOut = false;
  });
}

export function isCoarsePointerDevice(): boolean {
  if (typeof window === 'undefined') return false;
  return (
    (typeof window.matchMedia === 'function' && window.matchMedia('(pointer: coarse)').matches) ||
    (typeof navigator !== 'undefined' && navigator.maxTouchPoints > 0)
  );
}

export function isDualSenseGamepadConnected(): boolean {
  if (typeof navigator === 'undefined' || typeof navigator.getGamepads !== 'function') return false;
  return Array.from(navigator.getGamepads()).some(
    (g) =>
      g !== null &&
      g.connected &&
      /dualsense|054c.*0ce6|054c.*0df2|ps5|wireless controller/i.test(g.id),
  );
}

export function applyViewportAspect(
  viewportFrame: HTMLElement,
  aspectPreset: AspectPreset,
): { width: number; height: number } {
  const winW = window.innerWidth;
  const winH = window.innerHeight;
  let targetW = winW;
  let targetH = winH;

  if (aspectPreset !== 'auto') {
    const [rw, rh] = aspectPreset.split(':').map(Number);
    const desiredRatio = rw / rh;
    const winRatio = winW / Math.max(1, winH);
    if (winRatio > desiredRatio) {
      targetH = winH;
      targetW = Math.floor(winH * desiredRatio);
    } else {
      targetW = winW;
      targetH = Math.floor(winW / desiredRatio);
    }
    viewportFrame.classList.add('constrained');
  } else {
    viewportFrame.classList.remove('constrained');
  }

  viewportFrame.style.width = `${targetW}px`;
  viewportFrame.style.height = `${targetH}px`;
  return { width: targetW, height: targetH };
}

export function showWebglContextLostBanner(): void {
  if (document.getElementById('webgl-lost-banner')) return;
  const banner = document.createElement('div');
  banner.id = 'webgl-lost-banner';
  banner.className = 'webgl-lost-banner';
  banner.setAttribute('role', 'status');
  banner.setAttribute('aria-live', 'polite');
  banner.innerHTML = `
    <span>3D graphics context paused by browser — restoring automatically…</span>
    <button type="button" class="btn btn-sm" data-reload-webgl-ctx>RELOAD</button>
  `;
  banner.querySelector('[data-reload-webgl-ctx]')?.addEventListener('click', () => {
    window.location.reload();
  });
  document.body.appendChild(banner);
}

export function hideWebglContextLostBanner(): void {
  document.getElementById('webgl-lost-banner')?.remove();
}

export function renderWebglFallback(menuLayer: HTMLElement, reason: string): void {
  menuLayer.classList.remove('hidden');
  menuLayer.innerHTML = `
    <div class="webgl-fallback-overlay" role="alert">
      <div class="webgl-fallback-card">
        <div class="logo-kicker">BLUE SKY CIRCUIT</div>
        <h1>WEBGL REQUIRED</h1>
        <p>Your browser couldn't start a 3D WebGL graphics context. Blue Sky Circuit needs WebGL / hardware acceleration enabled to render tracks and cars.</p>
        <p>In Chrome or Firefox, make sure <strong>Use graphics acceleration when available</strong> is enabled in browser settings, then reload.</p>
        <code data-webgl-reason></code>
        <button type="button" class="btn btn-primary" data-reload-webgl>RELOAD GAME</button>
      </div>
    </div>
  `;
  const codeEl = menuLayer.querySelector('[data-webgl-reason]');
  if (codeEl) codeEl.textContent = reason;
  menuLayer.querySelector('[data-reload-webgl]')?.addEventListener('click', () => {
    window.location.reload();
  });
}

function renderTrackThumbElement(
  img: HTMLImageElement,
  trackMap: Map<string, TrackDefinition>,
): boolean {
  if (!img.isConnected) return false;
  const trackId = img.dataset.trackThumb;
  const tr = trackId ? trackMap.get(trackId) : undefined;
  if (!tr) return false;
  const url = renderTrackThumbnail(tr);
  if (!url) return false;
  img.src = url;
  img.classList.add('is-ready');
  return true;
}

export interface TrackThumbnailScheduler {
  schedule(container: HTMLElement, dialog: HTMLDialogElement, tracks: TrackDefinition[]): void;
  cancel(): void;
}

export function createTrackThumbnailScheduler(): TrackThumbnailScheduler {
  let rafId = 0;

  const cancel = () => {
    if (rafId) {
      cancelAnimationFrame(rafId);
      rafId = 0;
    }
  };

  const schedule = (
    container: HTMLElement,
    dialog: HTMLDialogElement,
    tracks: TrackDefinition[],
  ) => {
    cancel();
    const pending = Array.from(
      container.querySelectorAll<HTMLImageElement>('img[data-track-thumb]:not(.is-ready)'),
    );
    if (pending.length === 0) return;

    const trackMap = new Map(tracks.map((t) => [t.id, t]));
    const renderBatch = () => {
      rafId = 0;
      if (!dialog.open) return;
      let renderedThisFrame = 0;
      while (pending.length > 0 && renderedThisFrame < 6) {
        if (renderTrackThumbElement(pending.shift()!, trackMap)) {
          renderedThisFrame++;
        }
      }
      if (pending.length > 0) {
        rafId = requestAnimationFrame(renderBatch);
      }
    };
    rafId = requestAnimationFrame(renderBatch);
  };

  return { schedule, cancel };
}

function tryRenderGarageThumb(
  pending: HTMLImageElement[],
  specMap: Map<string, CarSpec>,
  renderCarThumbnail: (spec: CarSpec) => string | null,
): 'rendered' | 'skipped' | 'stalled' {
  const img = pending[0];
  if (!img.isConnected) {
    pending.shift();
    return 'skipped';
  }
  const carId = img.dataset.carThumb;
  const spec = carId ? specMap.get(carId) : undefined;
  if (!spec) {
    pending.shift();
    return 'skipped';
  }
  const url = renderCarThumbnail(spec);
  if (!url) return 'stalled';
  pending.shift();
  img.src = url;
  img.classList.add('is-ready');
  return 'rendered';
}

export interface GarageThumbnailScheduler {
  schedule(
    container: HTMLElement,
    dialog: HTMLDialogElement,
    allCars: CarSpec[],
    renderCarThumbnail: (spec: CarSpec) => string | null,
  ): void;
  cancel(): void;
}

function runGarageThumbBatch(
  pending: HTMLImageElement[],
  specMap: Map<string, CarSpec>,
  renderCarThumbnail: (spec: CarSpec) => string | null,
): boolean {
  let renderedThisFrame = 0;
  while (pending.length > 0 && renderedThisFrame < 4) {
    const outcome = tryRenderGarageThumb(pending, specMap, renderCarThumbnail);
    if (outcome === 'stalled') return true;
    if (outcome === 'rendered') renderedThisFrame++;
  }
  return false;
}

export function createGarageThumbnailScheduler(): GarageThumbnailScheduler {
  let rafId = 0;

  const cancel = () => {
    if (rafId) {
      cancelAnimationFrame(rafId);
      rafId = 0;
    }
  };

  const schedule = (
    container: HTMLElement,
    dialog: HTMLDialogElement,
    allCars: CarSpec[],
    renderCarThumbnail: (spec: CarSpec) => string | null,
  ) => {
    cancel();
    const pending = Array.from(
      container.querySelectorAll<HTMLImageElement>('img[data-car-thumb]:not(.is-ready)'),
    );
    if (pending.length === 0) return;

    const specMap = new Map(allCars.map((c) => [c.id, c]));
    let retries = 0;
    const renderBatch = () => {
      rafId = 0;
      if (!dialog.open) return;
      const stalled = runGarageThumbBatch(pending, specMap, renderCarThumbnail);
      if (pending.length > 0 && (!stalled || ++retries < 180)) {
        rafId = requestAnimationFrame(renderBatch);
      }
    };
    rafId = requestAnimationFrame(renderBatch);
  };

  return { schedule, cancel };
}
