import {
  isGamepadActionPressed,
  resolvePromptFamily,
  type ControlBindings,
  type ResolvedPromptFamily,
} from './bindings';

export type NavDir = 'up' | 'down' | 'left' | 'right';

export interface GamepadNavCallbacks {
  /** Return the active UI root container (topmost modal dialog, finish card, proof cam, or menu), or null when racing live. */
  getActiveScope: () => HTMLElement | null;
  getBindings: () => ControlBindings;
  onBack: () => void;
  onPauseToggle: () => void;
  onQuickStart?: () => void;
  onFeedback?: (kind: 'move' | 'confirm' | 'back') => void;
}

const FOCUSABLE_SELECTOR = [
  'button:not(:disabled)',
  'a[href]',
  'input:not(:disabled):not([type="hidden"])',
  'select:not(:disabled)',
  'textarea:not(:disabled)',
  'summary',
  '[tabindex]:not([tabindex="-1"])',
].join(', ');

const HORIZONTAL_BAR_CLASSES = [
  'menu-header',
  'lobby-nav-row',
  'mode-tabs',
  'controls-tabs',
  'cup-tabs',
  'class-pills',
  'lb-scope-tabs',
  'p2p-footer-actions',
  'pause-actions',
  'finish-actions',
  'dialog-header',
] as const;

const CARD_ZONE_CLASSES = [
  'lobby-card',
  'ctrl-settings-grid',
  'ctrl-bind-list',
  'ctrl-lab-actions',
  'settings-body',
  'picker-grid',
  'p2p-browser-panel',
  'ghost-section',
  'p2p-room-head',
  'forge-panel',
] as const;

const NAV_ZONE_SELECTOR = [
  ...HORIZONTAL_BAR_CLASSES.map((c) => `.${c}`),
  ...CARD_ZONE_CLASSES.map((c) => `.${c}`),
].join(', ');

const REPEAT_INITIAL_MS = 360;
const REPEAT_RATE_MS = 140;
const STICK_ENGAGE = 0.62;
const STICK_RELEASE = 0.28;
const STICK_SNAPBACK_LOCKOUT_MS = 190;
const POINTER_EXIT_PX = 28;

function isPadButtonPressed(pad: Gamepad, index: number): boolean {
  const btn: GamepadButton | undefined = pad.buttons[index];
  return btn ? btn.pressed || btn.value > 0.5 : false;
}

function isOppositeDir(a: NavDir, b: NavDir): boolean {
  return (
    (a === 'left' && b === 'right') ||
    (a === 'right' && b === 'left') ||
    (a === 'up' && b === 'down') ||
    (a === 'down' && b === 'up')
  );
}

function isEditableControl(el: HTMLElement | null): el is HTMLSelectElement | HTMLInputElement {
  if (!el) return false;
  if (el instanceof HTMLSelectElement) return true;
  return el instanceof HTMLInputElement && el.type === 'range';
}

function isElementVisible(el: HTMLElement): boolean {
  if (el.closest('.hidden') || el.hasAttribute('hidden')) return false;
  if (typeof el.checkVisibility === 'function') {
    if (!el.checkVisibility({ checkOpacity: false, checkVisibilityCSS: true })) return false;
  }
  const r = el.getBoundingClientRect();
  return r.width > 1 && r.height > 1;
}

function getFocusableCandidates(scope: HTMLElement): HTMLElement[] {
  const nodes = Array.from(scope.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR));
  return nodes.filter((el) => {
    if (!isElementVisible(el)) return false;
    // Skip table scroll wrappers from stealing focus when actual buttons/rows exist inside
    if (el.classList.contains('table-wrapper') && el.querySelector('button, a')) return false;
    return true;
  });
}

function getNavZone(el: HTMLElement): HTMLElement | null {
  return typeof el.closest === 'function' ? el.closest<HTMLElement>(NAV_ZONE_SELECTOR) : null;
}

function isHorizontalBarZone(zone: HTMLElement | null): boolean {
  if (!zone) return false;
  return HORIZONTAL_BAR_CLASSES.some((c) => zone.classList.contains(c));
}

function isCardZone(zone: HTMLElement | null): boolean {
  if (!zone) return false;
  return CARD_ZONE_CLASSES.some((c) => zone.classList.contains(c));
}

function findVerticalCandidate(
  current: HTMLElement,
  cur: DOMRect,
  curCx: number,
  curZone: HTMLElement | null,
  candidates: readonly HTMLElement[],
  dir: 'up' | 'down',
  tol: number,
): HTMLElement | null {
  // Ergonomic entry: pressing DOWN from the top menu header lands cleanly on the active mode tab
  if (dir === 'down' && curZone?.classList.contains('menu-header')) {
    const activeTab = candidates.find(
      (c) => c.classList.contains('active') && Boolean(c.closest('.mode-tabs')),
    );
    if (activeTab) return activeTab;
  }

  const directional: Array<{
    el: HTMLElement;
    gap: number;
    overlaps: boolean;
    perp: number;
    sameZone: boolean;
  }> = [];

  for (let i = 0; i < candidates.length; i++) {
    const el = candidates[i];
    if (el === current) continue;
    const r = el.getBoundingClientRect();
    const gap = dir === 'down' ? r.top - cur.bottom : cur.top - r.bottom;
    if (gap < -tol) continue;
    const cx = (r.left + r.right) * 0.5;
    directional.push({
      el,
      gap: Math.max(0, gap),
      overlaps: r.right > cur.left + 2 && r.left < cur.right - 2,
      perp: Math.abs(cx - curCx),
      sameZone: Boolean(curZone && getNavZone(el) === curZone),
    });
  }

  if (directional.length === 0) return null;

  // Inside the same card/panel: ALWAYS advance strictly row-by-row (never skipping sliders or narrow rows!)
  const sameCard = directional.filter((d) => d.sameZone);
  if (sameCard.length > 0) {
    let minGap = Number.POSITIVE_INFINITY;
    for (const item of sameCard) {
      if (item.gap < minGap) minGap = item.gap;
    }
    const nextRow = sameCard.filter((item) => item.gap <= minGap + 18);
    nextRow.sort((a, b) => a.perp - b.perp || a.gap - b.gap);
    return nextRow[0]?.el ?? null;
  }

  // Moving across zones (tabs -> cards, card -> footer, dialog header -> body)
  const aligned = directional.filter((d) => d.overlaps);
  if (aligned.length > 0) {
    aligned.sort((a, b) => a.gap - b.gap || a.perp - b.perp);
    return aligned[0]?.el ?? null;
  }
  directional.sort((a, b) => a.gap + a.perp * 1.4 - (b.gap + b.perp * 1.4));
  return directional[0]?.el ?? null;
}

function findHorizontalCandidate(
  current: HTMLElement,
  cur: DOMRect,
  curCy: number,
  curZone: HTMLElement | null,
  candidates: readonly HTMLElement[],
  dir: 'left' | 'right',
  tol: number,
): HTMLElement | null {
  const inHorizontalBar = isHorizontalBarZone(curZone);
  const sameRowSameZone: Array<{ el: HTMLElement; gap: number; perp: number }> = [];
  const otherZoneSameBand: Array<{ el: HTMLElement; gap: number; perp: number }> = [];

  for (let i = 0; i < candidates.length; i++) {
    const el = candidates[i];
    if (el === current) continue;
    const r = el.getBoundingClientRect();
    const gap = dir === 'right' ? r.left - cur.right : cur.left - r.right;
    if (gap < -tol) continue;

    const cy = (r.top + r.bottom) * 0.5;
    const perp = Math.abs(cy - curCy);
    const vOverlap = r.bottom > cur.top + 2 && r.top < cur.bottom - 2;
    const zone = getNavZone(el);
    const sameZone = Boolean(curZone && zone === curZone);

    if ((sameZone && (vOverlap || perp <= 20)) || (!curZone && !zone && vOverlap)) {
      sameRowSameZone.push({ el, gap: Math.max(0, gap), perp });
    } else if (!sameZone && !inHorizontalBar && (isCardZone(zone) || (!curZone && !zone))) {
      // Allow clean cross-column card hopping ONLY to another card/panel (never flying into tab/footer bars)
      otherZoneSameBand.push({ el, gap: Math.max(0, gap), perp });
    }
  }

  if (sameRowSameZone.length > 0) {
    sameRowSameZone.sort((a, b) =>
      Math.abs(a.gap - b.gap) <= 4 ? a.perp - b.perp : a.gap - b.gap,
    );
    return sameRowSameZone[0]?.el ?? null;
  }

  if (otherZoneSameBand.length > 0) {
    otherZoneSameBand.sort((a, b) => a.perp * 2.4 + a.gap - (b.perp * 2.4 + b.gap));
    return otherZoneSameBand[0]?.el ?? null;
  }

  return null;
}

/**
 * Predictable, console-grade Card-Aware & Row-Aware Spatial Navigator.
 * - Up/Down inside a card ALWAYS steps row-by-row without skipping narrow controls or sliders.
 * - Left/Right moves cleanly across the current row, hopping across adjacent columns only at row edges.
 * - Header / Tab Bar / Footer stay strictly horizontal on Left/Right (never flying diagonally into cards).
 */
export function findSpatialCandidate(
  current: HTMLElement,
  candidates: readonly HTMLElement[],
  dir: NavDir,
): HTMLElement | null {
  const cur = current.getBoundingClientRect();
  const curCx = (cur.left + cur.right) * 0.5;
  const curCy = (cur.top + cur.bottom) * 0.5;
  const curZone = getNavZone(current);
  const tol = 6;

  if (dir === 'up' || dir === 'down') {
    return findVerticalCandidate(current, cur, curCx, curZone, candidates, dir, tol);
  }
  return findHorizontalCandidate(current, cur, curCy, curZone, candidates, dir, tol);
}

function escapeCssAttrValue(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

function buildElementLookupSelector(el: HTMLElement): string | null {
  const focusId = el.getAttribute('data-focus-id');
  if (focusId) return `[data-focus-id="${escapeCssAttrValue(focusId)}"]`;
  if (el.id) return `#${el.id.replace(/([^\w-])/g, '\\$1')}`;
  for (const attr of [
    'data-ctrl-tab',
    'data-cup',
    'data-car-class',
    'data-lb-scope',
    'data-mode',
  ]) {
    const val = el.getAttribute(attr);
    if (val) return `[${attr}="${escapeCssAttrValue(val)}"]`;
  }
  return null;
}

/**
 * Console-Grade Controller-Only UI Navigator for all menus, native <dialog> modals, pickers,
 * sliders, dropdowns, checkboxes, and race Finish/Pause overlays.
 * - Navigation mode: D-Pad / Stick strictly moves the amber/gold focus ring (never mutates dropdowns/sliders accidentally).
 * - Edit mode: Press Confirm (✕ / A) on any `<select>` or `<input type="range">` to lock into cyan Edit Mode,
 *   adjust cleanly with ◀ ▶ (or ▲ ▼ on `<select>`), then Confirm (✕) to keep or Back (○) to revert without closing the menu.
 * - Stick snap-back suppression: Schmitt trigger hysteresis (0.62 / 0.28) + 190 ms opposite-axis rebound guard.
 */
export class GamepadUiNavigator {
  private callbacks: GamepadNavCallbacks;
  private suspended = false;
  private active = false;
  private prevConfirm = false;
  private prevBack = false;
  private prevPause = false;
  private prevL1 = false;
  private prevR1 = false;

  // Separate D-Pad vs Analog Stick direction state with hysteresis & snap-back lockout
  private heldDir: NavDir | null = null;
  private heldSource: 'dpad' | 'stick' | null = null;
  private stickLatchedDir: NavDir | null = null;
  private lastStickDir: NavDir | null = null;
  private stickReleasedAtMs = -10_000;
  private nextRepeatMs = 0;
  private lastPauseMs = -1000;

  // Explicit Edit-Lock mode for <select> and <input type="range">
  private editingSelector: string | null = null;
  private editingEl: HTMLSelectElement | HTMLInputElement | null = null;
  private editingOriginalValue = '';

  // Pointer jitter guard (only hide controller ring on real intentional mouse movement > 28px)
  private lastPointerX: number | null = null;
  private lastPointerY: number | null = null;

  private hintBarEl: HTMLElement | null = null;
  private lastHintText = '';
  private lastScope: HTMLElement | null = null;
  private onPointerMoveBound: (e: PointerEvent) => void;
  private onPointerDownBound: () => void;

  constructor(callbacks: GamepadNavCallbacks) {
    this.callbacks = callbacks;
    this.onPointerMoveBound = (e: PointerEvent) => {
      if (!this.active || this.lastPointerX === null || this.lastPointerY === null) {
        this.lastPointerX = e.clientX;
        this.lastPointerY = e.clientY;
        return;
      }
      const dist = Math.hypot(e.clientX - this.lastPointerX, e.clientY - this.lastPointerY);
      if (dist > POINTER_EXIT_PX) {
        this.lastPointerX = e.clientX;
        this.lastPointerY = e.clientY;
        this.exitEditMode(false);
        this.setActive(false);
      }
    };
    this.onPointerDownBound = () => {
      if (this.active) {
        this.exitEditMode(false);
        this.setActive(false);
      }
    };
    window.addEventListener('pointermove', this.onPointerMoveBound, { passive: true });
    window.addEventListener('pointerdown', this.onPointerDownBound, { passive: true });
    this.ensureHintBar();
  }

  private ensureHintBar(): void {
    if (typeof document === 'undefined') return;
    let bar = document.getElementById('gamepad-hint-bar');
    if (!bar) {
      bar = document.createElement('div');
      bar.id = 'gamepad-hint-bar';
      bar.className = 'gamepad-hint-bar hidden';
      bar.setAttribute('aria-hidden', 'true');
      // Use top-layer manual popover when supported so hint bar stays crisp above modal <dialog>::backdrop!
      if ('popover' in HTMLElement.prototype) {
        bar.setAttribute('popover', 'manual');
      }
      document.body.appendChild(bar);
    }
    this.hintBarEl = bar;
  }

  private showHintBarTopLayer(): void {
    const bar = this.hintBarEl;
    if (!bar) return;
    bar.classList.remove('hidden');
    if (typeof (bar as HTMLElement & { showPopover?: () => void }).showPopover === 'function') {
      try {
        if (!bar.matches(':popover-open')) {
          (bar as HTMLElement & { showPopover: () => void }).showPopover();
        }
      } catch {
        // Ignore if browser rejects top-layer promotion
      }
    }
  }

  private hideHintBarTopLayer(): void {
    const bar = this.hintBarEl;
    if (!bar) return;
    bar.classList.add('hidden');
    if (typeof (bar as HTMLElement & { hidePopover?: () => void }).hidePopover === 'function') {
      try {
        if (bar.matches(':popover-open')) {
          (bar as HTMLElement & { hidePopover: () => void }).hidePopover();
        }
      } catch {
        // Ignore
      }
    }
  }

  private promoteHintBarAboveDialog(): void {
    const bar = this.hintBarEl;
    if (!bar || !this.active) return;
    if (
      typeof (bar as HTMLElement & { showPopover?: () => void; hidePopover?: () => void })
        .showPopover === 'function'
    ) {
      try {
        if (bar.matches(':popover-open')) {
          (bar as HTMLElement & { hidePopover: () => void }).hidePopover();
        }
        (bar as HTMLElement & { showPopover: () => void }).showPopover();
      } catch {
        // Ignore
      }
    }
  }

  setSuspended(suspended: boolean): void {
    this.suspended = suspended;
    if (suspended) {
      this.exitEditMode(false);
    } else {
      this.syncSnapshot();
    }
  }

  isEditingControl(): boolean {
    return this.editingEl !== null || this.editingSelector !== null;
  }

  /** Sync current button snapshot so buttons held during a transition never double-fire. */
  syncSnapshot(): void {
    this.exitEditMode(false);
    const pad = this.getPrimaryPad();
    if (!pad) {
      this.prevConfirm = false;
      this.prevBack = false;
      this.prevPause = false;
      this.prevL1 = false;
      this.prevR1 = false;
      this.heldDir = null;
      this.heldSource = null;
      this.stickLatchedDir = null;
      return;
    }
    const b = this.callbacks.getBindings();
    this.prevConfirm = isPadButtonPressed(pad, 0);
    this.prevBack = isPadButtonPressed(pad, 1);
    this.prevPause = isGamepadActionPressed(pad, b.gamepad.pause, b.gamepadDeadzone);
    this.prevL1 = isPadButtonPressed(pad, 4);
    this.prevR1 = isPadButtonPressed(pad, 5);
    const read = this.readDirection(pad, performance.now());
    this.heldDir = read.dir;
    this.heldSource = read.source;
    this.nextRepeatMs = performance.now() + REPEAT_INITIAL_MS;
  }

  private setActive(isActive: boolean): void {
    this.active = isActive;
    document.body.classList.toggle('gamepad-nav-active', isActive);
    if (!isActive) {
      document.body.classList.remove('gamepad-editing-control');
      this.hideHintBarTopLayer();
    }
  }

  private getPrimaryPad(): Gamepad | null {
    if (typeof navigator === 'undefined' || typeof navigator.getGamepads !== 'function')
      return null;
    const pads = Array.from(navigator.getGamepads());
    return pads.find((g): g is Gamepad => g !== null && g.connected) ?? null;
  }

  private readDpadDirection(pad: Gamepad): NavDir | null {
    const up = isPadButtonPressed(pad, 12);
    const down = isPadButtonPressed(pad, 13);
    const left = isPadButtonPressed(pad, 14);
    const right = isPadButtonPressed(pad, 15);
    if (up && !down) return 'up';
    if (down && !up) return 'down';
    if (left && !right) return 'left';
    if (right && !left) return 'right';

    // Non-standard Linux/HID D-Pad hat axes fallback (axes[6]/axes[7])
    if (pad.mapping !== 'standard' && pad.axes.length >= 8) {
      const hx = pad.axes[6] ?? 0;
      const hy = pad.axes[7] ?? 0;
      if (Math.abs(hx) > 0.5) return hx < 0 ? 'left' : 'right';
      if (Math.abs(hy) > 0.5) return hy < 0 ? 'up' : 'down';
    }
    return null;
  }

  private readStickDirection(pad: Gamepad, nowMs: number): NavDir | null {
    const ax = pad.axes[0] ?? 0;
    const ay = pad.axes[1] ?? 0;
    const mag = Math.hypot(ax, ay);
    const dirFromAxes = (): NavDir =>
      Math.abs(ax) >= Math.abs(ay) ? (ax < 0 ? 'left' : 'right') : ay < 0 ? 'up' : 'down';

    if (this.stickLatchedDir) {
      if (mag < STICK_RELEASE) {
        this.lastStickDir = this.stickLatchedDir;
        this.stickReleasedAtMs = nowMs;
        this.stickLatchedDir = null;
        return null;
      }
      if (mag >= STICK_ENGAGE) {
        this.stickLatchedDir = dirFromAxes();
      }
      return this.stickLatchedDir;
    }

    if (mag < STICK_ENGAGE) return null;

    const candidate = dirFromAxes();
    // Suppress mechanical spring snap-back crossing center to opposite axis within 190 ms!
    if (
      this.lastStickDir &&
      isOppositeDir(candidate, this.lastStickDir) &&
      nowMs - this.stickReleasedAtMs < STICK_SNAPBACK_LOCKOUT_MS
    ) {
      return null;
    }
    this.stickLatchedDir = candidate;
    return candidate;
  }

  private readDirection(
    pad: Gamepad,
    nowMs: number,
  ): { dir: NavDir | null; source: 'dpad' | 'stick' | null } {
    const dpad = this.readDpadDirection(pad);
    if (dpad) return { dir: dpad, source: 'dpad' };
    const stick = this.readStickDirection(pad, nowMs);
    return stick ? { dir: stick, source: 'stick' } : { dir: null, source: null };
  }

  private resolveEditingElement(scope: HTMLElement): HTMLSelectElement | HTMLInputElement | null {
    if (this.editingEl?.isConnected && scope.contains(this.editingEl)) {
      return this.editingEl;
    }
    if (this.editingSelector) {
      const found = scope.querySelector<HTMLElement>(this.editingSelector);
      if (isEditableControl(found)) {
        this.editingEl = found;
        found.classList.add('gp-editing');
        return found;
      }
    }
    if (this.editingEl || this.editingSelector) {
      this.exitEditMode(false);
    }
    return null;
  }

  private enterEditMode(el: HTMLSelectElement | HTMLInputElement): void {
    this.exitEditMode(false);
    this.editingEl = el;
    this.editingSelector = buildElementLookupSelector(el);
    this.editingOriginalValue = el.value;
    el.classList.add('gp-editing');
    document.body.classList.add('gamepad-editing-control');
    this.callbacks.onFeedback?.('confirm');
  }

  private exitEditMode(revert: boolean, scope?: HTMLElement): void {
    const el =
      scope && !this.editingEl?.isConnected ? this.resolveEditingElement(scope) : this.editingEl;
    if (el) {
      if (revert && el.isConnected && el.value !== this.editingOriginalValue) {
        el.value = this.editingOriginalValue;
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
      }
      el.classList.remove('gp-editing');
    }
    // Clear any stale .gp-editing class if DOM re-rendered during revert
    if (scope && this.editingSelector) {
      scope.querySelector<HTMLElement>(this.editingSelector)?.classList.remove('gp-editing');
    }
    this.editingEl = null;
    this.editingSelector = null;
    this.editingOriginalValue = '';
    document.body.classList.remove('gamepad-editing-control');
  }

  private updateHintBar(scope: HTMLElement | null, pad: Gamepad | null): void {
    if (!this.hintBarEl) return;
    if (!scope || !pad || !this.active) {
      this.hideHintBarTopLayer();
      return;
    }
    const b = this.callbacks.getBindings();
    const fam: ResolvedPromptFamily = resolvePromptFamily(b.buttonPromptStyle, pad.id);
    const okLbl = fam === 'playstation' ? '✕' : fam === 'nintendo' ? 'B' : 'A';
    const backLbl = fam === 'playstation' ? '○' : fam === 'nintendo' ? 'A' : 'B';
    const tabLbl = fam === 'playstation' ? 'L1 / R1' : fam === 'nintendo' ? 'L / R' : 'LB / RB';
    const pauseLbl =
      fam === 'playstation' ? 'OPTIONS / TOUCHPAD' : fam === 'nintendo' ? '+' : 'MENU';

    const editing = this.resolveEditingElement(scope);
    const focused = document.activeElement as HTMLElement | null;

    let parts: string[];
    if (editing) {
      parts = [
        '<kbd>◀ ▶</kbd> ADJUST VALUE',
        `<kbd>${okLbl}</kbd> DONE`,
        `<kbd>${backLbl}</kbd> CANCEL`,
      ];
    } else {
      const actionLbl = isEditableControl(focused) ? 'EDIT VALUE' : 'SELECT';
      parts = [
        '<kbd>D-PAD / STICK</kbd> MOVE',
        `<kbd>${okLbl}</kbd> ${actionLbl}`,
        `<kbd>${backLbl}</kbd> BACK`,
      ];
      if (this.findTabGroup(scope)) parts.push(`<kbd>${tabLbl}</kbd> TABS`);
      if (scope.id === 'pause-dialog') parts.push(`<kbd>${pauseLbl}</kbd> RESUME`);
    }

    const html = parts.join('<span class="ghb-sep">·</span>');
    if (html !== this.lastHintText) {
      this.lastHintText = html;
      this.hintBarEl.innerHTML = html;
    }
    this.showHintBarTopLayer();
  }

  private ensureInitialFocus(scope: HTMLElement): HTMLElement | null {
    const active = document.activeElement as HTMLElement | null;
    if (active && scope.contains(active) && isElementVisible(active)) {
      return active;
    }
    const preferred =
      scope.querySelector<HTMLElement>('[autofocus]:not(:disabled)') ??
      scope.querySelector<HTMLElement>('.is-selected:not(:disabled)') ??
      scope.querySelector<HTMLElement>('.btn-primary:not(:disabled)') ??
      getFocusableCandidates(scope)[0] ??
      null;
    if (preferred && isElementVisible(preferred)) {
      preferred.focus({ preventScroll: true });
      preferred.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      return preferred;
    }
    return null;
  }

  private findTabGroup(scope: HTMLElement): HTMLButtonElement[] | null {
    const selectors = [
      '.controls-tabs button:not(:disabled)',
      '.cup-tabs button:not(:disabled)',
      '.class-pills button:not(:disabled)',
      '.lb-scope-tabs button[data-lb-scope]:not(:disabled)',
      '.mode-tabs button:not(:disabled)',
    ];
    for (const sel of selectors) {
      const list = Array.from(scope.querySelectorAll<HTMLButtonElement>(sel)).filter(
        isElementVisible,
      );
      if (list.length >= 2) return list;
    }
    return null;
  }

  private cycleTabs(scope: HTMLElement, delta: -1 | 1): void {
    this.exitEditMode(false, scope);
    const tabs = this.findTabGroup(scope);
    if (!tabs) return;
    let curIdx = tabs.findIndex(
      (b) => b.classList.contains('active') || b.getAttribute('aria-selected') === 'true',
    );
    if (curIdx < 0) curIdx = 0;
    const next = tabs[(curIdx + delta + tabs.length) % tabs.length];
    const lookupSel = buildElementLookupSelector(next);
    next.click();
    // Re-query inside the freshly rendered DOM so we never focus a detached button!
    if (lookupSel) {
      const fresh = scope.querySelector<HTMLElement>(lookupSel);
      fresh?.focus({ preventScroll: true });
    } else if (next.isConnected) {
      next.focus({ preventScroll: true });
    }
    this.callbacks.onFeedback?.('move');
  }

  private adjustEditableControl(
    scope: HTMLElement,
    el: HTMLSelectElement | HTMLInputElement,
    delta: -1 | 1,
  ): boolean {
    if (el instanceof HTMLInputElement && el.type === 'range') {
      const min = el.min !== '' ? Number(el.min) : 0;
      const max = el.max !== '' ? Number(el.max) : 100;
      const step = el.step && el.step !== 'any' ? Number(el.step) : (max - min) / 20;
      const cur = Number(el.value);
      const next = Math.max(min, Math.min(max, Number((cur + delta * step).toFixed(4))));
      if (next !== cur) {
        el.value = String(next);
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
        this.reattachEditingFocus(scope);
        this.callbacks.onFeedback?.('move');
      }
      return true;
    }
    if (el instanceof HTMLSelectElement) {
      const opts = Array.from(el.options);
      if (opts.length <= 1) return true;
      let idx = el.selectedIndex;
      for (let tries = 0; tries < opts.length; tries++) {
        idx = (idx + delta + opts.length) % opts.length;
        if (!opts[idx].disabled) {
          el.selectedIndex = idx;
          el.dispatchEvent(new Event('change', { bubbles: true }));
          this.reattachEditingFocus(scope);
          this.callbacks.onFeedback?.('move');
          return true;
        }
      }
      return true;
    }
    return false;
  }

  private reattachEditingFocus(scope: HTMLElement): void {
    const fresh = this.resolveEditingElement(scope);
    if (fresh) {
      fresh.classList.add('gp-editing');
      if (document.activeElement !== fresh) {
        fresh.focus({ preventScroll: true });
      }
    }
  }

  private activateFocused(scope: HTMLElement): void {
    const editing = this.resolveEditingElement(scope);
    if (editing) {
      const sel = this.editingSelector;
      this.exitEditMode(false, scope);
      const target = editing.isConnected
        ? editing
        : sel
          ? scope.querySelector<HTMLElement>(sel)
          : null;
      target?.focus({ preventScroll: true });
      this.callbacks.onFeedback?.('confirm');
      return;
    }

    const el = this.ensureInitialFocus(scope);
    if (!el) return;

    if (el instanceof HTMLInputElement && el.type === 'checkbox') {
      el.checked = !el.checked;
      el.dispatchEvent(new Event('change', { bubbles: true }));
      this.callbacks.onFeedback?.('confirm');
      return;
    }
    if (isEditableControl(el)) {
      this.enterEditMode(el);
      return;
    }
    if (el instanceof HTMLInputElement && (el.type === 'text' || el.type === 'password')) {
      el.focus();
      el.select();
      this.callbacks.onFeedback?.('confirm');
      return;
    }
    this.callbacks.onFeedback?.('confirm');
    el.click();
  }

  private moveFocus(scope: HTMLElement, dir: NavDir): void {
    const editing = this.resolveEditingElement(scope);
    if (editing) {
      if (dir === 'left' || dir === 'right') {
        this.adjustEditableControl(scope, editing, dir === 'right' ? 1 : -1);
      } else if (editing instanceof HTMLSelectElement) {
        this.adjustEditableControl(scope, editing, dir === 'down' ? 1 : -1);
      }
      return;
    }

    const current = this.ensureInitialFocus(scope);
    if (!current) return;

    const candidates = getFocusableCandidates(scope);
    const next = findSpatialCandidate(current, candidates, dir);
    if (next) {
      next.focus({ preventScroll: true });
      next.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      this.callbacks.onFeedback?.('move');
      return;
    }

    // Boundary fallback: smoothly scroll an inner scrollable panel if any exists (e.g. long dialog body)
    const scroller =
      current.closest<HTMLElement>(
        '.picker-body, .settings-body, .controls-body, .ghost-body, .p2p-body',
      ) ?? scope;
    if (dir === 'down' || dir === 'up') {
      scroller.scrollBy({ top: dir === 'down' ? 140 : -140, behavior: 'smooth' });
    }
  }

  private handleBackPressed(scope: HTMLElement): void {
    const editing = this.resolveEditingElement(scope);
    if (editing) {
      const sel = this.editingSelector;
      // Back (○ / B) cancels Edit Mode cleanly & reverts value WITHOUT closing the menu!
      this.exitEditMode(true, scope);
      const target = editing.isConnected
        ? editing
        : sel
          ? scope.querySelector<HTMLElement>(sel)
          : null;
      target?.focus({ preventScroll: true });
      this.callbacks.onFeedback?.('back');
      return;
    }
    this.callbacks.onFeedback?.('back');
    this.callbacks.onBack();
  }

  /**
   * Call once per animation frame (`requestAnimationFrame`) from the main loop.
   * Handles ALL menus, Pause/Unpause (Options & Touchpad), dialogs, sliders, selects, and Finish cards!
   */
  poll(nowMs: number): void {
    if (this.suspended) return;

    const scope = this.callbacks.getActiveScope();
    const pad = this.getPrimaryPad();

    if (!scope || !pad) {
      this.exitEditMode(false);
      this.hideHintBarTopLayer();
      this.lastScope = scope;
      if (pad) {
        // Keep button edge trackers synced while racing so transitioning into Pause/Finish never double-triggers
        const b = this.callbacks.getBindings();
        this.prevConfirm = isPadButtonPressed(pad, 0);
        this.prevBack = isPadButtonPressed(pad, 1);
        this.prevPause = isGamepadActionPressed(pad, b.gamepad.pause, b.gamepadDeadzone);
        this.prevL1 = isPadButtonPressed(pad, 4);
        this.prevR1 = isPadButtonPressed(pad, 5);
      }
      return;
    }

    // If active scope just changed (e.g. a modal dialog opened), clear Edit Mode & snap focus
    if (scope !== this.lastScope) {
      this.exitEditMode(false);
      this.lastScope = scope;
      if (this.active) {
        this.ensureInitialFocus(scope);
        this.promoteHintBarAboveDialog();
      }
    }

    const b = this.callbacks.getBindings();
    const curConfirm = isPadButtonPressed(pad, 0);
    const curBack = isPadButtonPressed(pad, 1);
    const curPause = isGamepadActionPressed(pad, b.gamepad.pause, b.gamepadDeadzone);
    const curL1 = isPadButtonPressed(pad, 4);
    const curR1 = isPadButtonPressed(pad, 5);
    const { dir, source } = this.readDirection(pad, nowMs);

    const anyPressed = Boolean(dir || curConfirm || curBack || curPause || curL1 || curR1);
    if (anyPressed && !this.active) {
      this.setActive(true);
      this.ensureInitialFocus(scope);
      this.promoteHintBarAboveDialog();
    }

    if (!dir) {
      this.heldDir = null;
      this.heldSource = null;
    }

    if (curPause && !this.prevPause && nowMs - this.lastPauseMs > 220) {
      this.lastPauseMs = nowMs;
      this.exitEditMode(false, scope);
      this.callbacks.onFeedback?.('back');
      this.callbacks.onPauseToggle();
    } else if (curBack && !this.prevBack) {
      this.handleBackPressed(scope);
    } else if (curConfirm && !this.prevConfirm) {
      this.activateFocused(scope);
    } else if (curL1 && !this.prevL1) {
      this.cycleTabs(scope, -1);
    } else if (curR1 && !this.prevR1) {
      this.cycleTabs(scope, 1);
    } else if (dir) {
      if (dir !== this.heldDir || source !== this.heldSource) {
        this.heldDir = dir;
        this.heldSource = source;
        this.nextRepeatMs = nowMs + REPEAT_INITIAL_MS;
        this.moveFocus(scope, dir);
      } else if (nowMs >= this.nextRepeatMs) {
        this.nextRepeatMs = nowMs + REPEAT_RATE_MS;
        this.moveFocus(scope, dir);
      }
    }

    this.prevConfirm = curConfirm;
    this.prevBack = curBack;
    this.prevPause = curPause;
    this.prevL1 = curL1;
    this.prevR1 = curR1;

    this.updateHintBar(scope, pad);
  }

  destroy(): void {
    window.removeEventListener('pointermove', this.onPointerMoveBound);
    window.removeEventListener('pointerdown', this.onPointerDownBound);
    this.exitEditMode(false);
    this.hintBarEl?.remove();
    document.body.classList.remove('gamepad-nav-active', 'gamepad-editing-control');
  }
}
