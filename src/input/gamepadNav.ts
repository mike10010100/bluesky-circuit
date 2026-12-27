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

const REPEAT_INITIAL_MS = 340;
const REPEAT_RATE_MS = 115;

function isPadButtonPressed(pad: Gamepad, index: number): boolean {
  const btn: GamepadButton | undefined = pad.buttons[index];
  return btn ? btn.pressed : false;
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

function measureDirectionalCandidate(
  cur: DOMRect,
  curCx: number,
  curCy: number,
  r: DOMRect,
  dir: NavDir,
  tol: number,
): { gap: number; overlaps: boolean; perp: number } | null {
  const cx = (r.left + r.right) * 0.5;
  const cy = (r.top + r.bottom) * 0.5;

  if (dir === 'right') {
    if (r.left < cur.right - tol) return null;
    return {
      gap: Math.max(0, r.left - cur.right),
      overlaps: r.bottom > cur.top + 2 && r.top < cur.bottom - 2,
      perp: Math.abs(cy - curCy),
    };
  }
  if (dir === 'left') {
    if (r.right > cur.left + tol) return null;
    return {
      gap: Math.max(0, cur.left - r.right),
      overlaps: r.bottom > cur.top + 2 && r.top < cur.bottom - 2,
      perp: Math.abs(cy - curCy),
    };
  }
  if (dir === 'down') {
    if (r.top < cur.bottom - tol) return null;
    return {
      gap: Math.max(0, r.top - cur.bottom),
      overlaps: r.right > cur.left + 2 && r.left < cur.right - 2,
      perp: Math.abs(cx - curCx),
    };
  }
  if (r.bottom > cur.top + tol) return null;
  return {
    gap: Math.max(0, cur.top - r.bottom),
    overlaps: r.right > cur.left + 2 && r.left < cur.right - 2,
    perp: Math.abs(cx - curCx),
  };
}

/**
 * Pure 2D spatial candidate selection following modern-web-guidance `spatial-navigation`:
 * - Edge-based directional filter (`near edge >= current far edge - tol`)
 * - Perpendicular-axis overlap candidates preferred first (smallest primary gap, tie-break by center alignment)
 * - Weighted `gap + 2.4 * perpDist` fallback when no overlapping candidate exists
 */
export function findSpatialCandidate(
  current: HTMLElement,
  candidates: readonly HTMLElement[],
  dir: NavDir,
): HTMLElement | null {
  const cur = current.getBoundingClientRect();
  const curCx = (cur.left + cur.right) * 0.5;
  const curCy = (cur.top + cur.bottom) * 0.5;
  const tol = 6;

  let bestAligned: { el: HTMLElement; gap: number; perp: number } | null = null;
  let bestFallback: { el: HTMLElement; score: number } | null = null;

  for (let i = 0; i < candidates.length; i++) {
    const el = candidates[i];
    if (el === current) continue;
    const metric = measureDirectionalCandidate(
      cur,
      curCx,
      curCy,
      el.getBoundingClientRect(),
      dir,
      tol,
    );
    if (!metric) continue;

    if (metric.overlaps) {
      if (
        !bestAligned ||
        metric.gap < bestAligned.gap - 4 ||
        (Math.abs(metric.gap - bestAligned.gap) <= 4 && metric.perp < bestAligned.perp)
      ) {
        bestAligned = { el, gap: metric.gap, perp: metric.perp };
      }
    } else {
      const score = metric.gap + 2.4 * metric.perp;
      if (!bestFallback || score < bestFallback.score) {
        bestFallback = { el, score };
      }
    }
  }

  return bestAligned?.el ?? bestFallback?.el ?? null;
}

/**
 * Full Controller-Only UI Navigator for all menus, native <dialog> modals, pickers, sliders,
 * dropdowns, checkboxes, and race Finish/Pause overlays.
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
  private heldDir: NavDir | null = null;
  private nextRepeatMs = 0;
  private lastPauseMs = -1000;
  private hintBarEl: HTMLElement | null = null;
  private lastHintText = '';
  private lastScope: HTMLElement | null = null;
  private onPointerMoveBound: () => void;

  constructor(callbacks: GamepadNavCallbacks) {
    this.callbacks = callbacks;
    this.onPointerMoveBound = () => {
      if (this.active) {
        this.setActive(false);
      }
    };
    window.addEventListener('pointermove', this.onPointerMoveBound, { passive: true });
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
    if (!suspended) {
      this.syncSnapshot();
    }
  }

  /** Sync current button snapshot so buttons held during a transition never double-fire. */
  syncSnapshot(): void {
    const pad = this.getPrimaryPad();
    if (!pad) {
      this.prevConfirm = false;
      this.prevBack = false;
      this.prevPause = false;
      this.prevL1 = false;
      this.prevR1 = false;
      this.heldDir = null;
      return;
    }
    const b = this.callbacks.getBindings();
    this.prevConfirm = isPadButtonPressed(pad, 0);
    this.prevBack = isPadButtonPressed(pad, 1);
    this.prevPause = isGamepadActionPressed(pad, b.gamepad.pause, b.gamepadDeadzone);
    this.prevL1 = isPadButtonPressed(pad, 4);
    this.prevR1 = isPadButtonPressed(pad, 5);
    this.heldDir = this.readDirection(pad);
    this.nextRepeatMs = performance.now() + REPEAT_INITIAL_MS;
  }

  private setActive(isActive: boolean): void {
    this.active = isActive;
    document.body.classList.toggle('gamepad-nav-active', isActive);
    if (!isActive) {
      this.hideHintBarTopLayer();
    }
  }

  private getPrimaryPad(): Gamepad | null {
    if (typeof navigator === 'undefined' || typeof navigator.getGamepads !== 'function')
      return null;
    const pads = Array.from(navigator.getGamepads());
    return pads.find((g): g is Gamepad => g !== null && g.connected) ?? null;
  }

  private readDirection(pad: Gamepad): NavDir | null {
    const up = isPadButtonPressed(pad, 12);
    const down = isPadButtonPressed(pad, 13);
    const left = isPadButtonPressed(pad, 14);
    const right = isPadButtonPressed(pad, 15);
    if (up && !down) return 'up';
    if (down && !up) return 'down';
    if (left && !right) return 'left';
    if (right && !left) return 'right';

    const ax = pad.axes[0] ?? 0;
    const ay = pad.axes[1] ?? 0;
    const thresh = 0.55;
    if (Math.abs(ax) > thresh || Math.abs(ay) > thresh) {
      if (Math.abs(ax) >= Math.abs(ay)) {
        return ax < 0 ? 'left' : 'right';
      }
      return ay < 0 ? 'up' : 'down';
    }
    return null;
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

    const focused = document.activeElement as HTMLElement | null;
    const isAdjustable =
      focused instanceof HTMLInputElement && focused.type === 'range'
        ? true
        : focused instanceof HTMLSelectElement;
    const hasTabs = Boolean(this.findTabGroup(scope));

    const parts = [
      `<kbd>D-PAD / STICK</kbd> MOVE`,
      isAdjustable ? `<kbd>◀ ▶</kbd> ADJUST` : `<kbd>${okLbl}</kbd> SELECT`,
      `<kbd>${backLbl}</kbd> BACK`,
    ];
    if (hasTabs) parts.push(`<kbd>${tabLbl}</kbd> TABS`);
    if (scope.id === 'pause-dialog') parts.push(`<kbd>${pauseLbl}</kbd> RESUME`);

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
    const tabs = this.findTabGroup(scope);
    if (!tabs) return;
    let curIdx = tabs.findIndex(
      (b) => b.classList.contains('active') || b.getAttribute('aria-selected') === 'true',
    );
    if (curIdx < 0) curIdx = 0;
    const nextIdx = (curIdx + delta + tabs.length) % tabs.length;
    tabs[nextIdx].click();
    tabs[nextIdx].focus({ preventScroll: true });
    this.callbacks.onFeedback?.('move');
  }

  private adjustFocusedControl(el: HTMLElement, delta: -1 | 1): boolean {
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
          this.callbacks.onFeedback?.('move');
          return true;
        }
      }
      return true;
    }
    return false;
  }

  private activateFocused(scope: HTMLElement): void {
    const el = this.ensureInitialFocus(scope);
    if (!el) return;

    if (el instanceof HTMLInputElement && el.type === 'checkbox') {
      el.checked = !el.checked;
      el.dispatchEvent(new Event('change', { bubbles: true }));
      this.callbacks.onFeedback?.('confirm');
      return;
    }
    if (el instanceof HTMLSelectElement) {
      this.adjustFocusedControl(el, 1);
      return;
    }
    if (el instanceof HTMLInputElement && el.type === 'range') {
      this.adjustFocusedControl(el, 1);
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
    const current = this.ensureInitialFocus(scope);
    if (!current) return;

    // Left / Right directly adjusts range sliders and cycles <select> dropdowns!
    if (
      (dir === 'left' || dir === 'right') &&
      this.adjustFocusedControl(current, dir === 'right' ? 1 : -1)
    ) {
      return;
    }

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

  /**
   * Call once per animation frame (`requestAnimationFrame`) from the main loop.
   * Handles ALL menus, Pause/Unpause (Options & Touchpad), dialogs, sliders, selects, and Finish cards!
   */
  poll(nowMs: number): void {
    if (this.suspended) return;

    const scope = this.callbacks.getActiveScope();
    const pad = this.getPrimaryPad();

    if (!scope || !pad) {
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

    // If active scope just changed (e.g. a modal dialog opened) and controller nav is active, snap focus & re-promote hint bar above backdrop!
    if (scope !== this.lastScope) {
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
    const dir = this.readDirection(pad);

    const anyPressed = Boolean(dir || curConfirm || curBack || curPause || curL1 || curR1);
    if (anyPressed && !this.active) {
      this.setActive(true);
      this.ensureInitialFocus(scope);
    }

    // 1. Pause / Unpause button (Options + PS5 Touchpad Click + custom bound pause button)
    if (curPause && !this.prevPause && nowMs - this.lastPauseMs > 220) {
      this.lastPauseMs = nowMs;
      this.callbacks.onFeedback?.('back');
      this.callbacks.onPauseToggle();
    } else if (curBack && !this.prevBack) {
      // 2. Circle / B -> Back / Close Dialog / Unpause
      this.callbacks.onFeedback?.('back');
      this.callbacks.onBack();
    } else if (curConfirm && !this.prevConfirm) {
      // 3. Cross / A -> Activate focused button / toggle checkbox / cycle select
      this.activateFocused(scope);
    } else if (curL1 && !this.prevL1) {
      // 4. L1 / LB -> Previous tab / cup / filter
      this.cycleTabs(scope, -1);
    } else if (curR1 && !this.prevR1) {
      // 5. R1 / RB -> Next tab / cup / filter
      this.cycleTabs(scope, 1);
    } else if (dir) {
      // 6. Directional D-Pad / Left-Stick spatial navigation with console-style auto-repeat
      if (dir !== this.heldDir) {
        this.heldDir = dir;
        this.nextRepeatMs = nowMs + REPEAT_INITIAL_MS;
        this.moveFocus(scope, dir);
      } else if (nowMs >= this.nextRepeatMs) {
        this.nextRepeatMs = nowMs + REPEAT_RATE_MS;
        this.moveFocus(scope, dir);
      }
    } else {
      this.heldDir = null;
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
    this.hintBarEl?.remove();
    document.body.classList.remove('gamepad-nav-active');
  }
}
