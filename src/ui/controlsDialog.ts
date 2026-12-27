import {
  applyGamepadPreset,
  applyKeyboardPreset,
  cloneBindings,
  createDefaultBindings,
  formatGamepadBinding,
  formatKeyCode,
  GAME_ACTIONS,
  GAMEPAD_PRESETS,
  gamepadBindingEquals,
  KEYBOARD_PRESETS,
  resolvePromptFamily,
  type ButtonPromptStyle,
  type ControlBindings,
  type GameAction,
  type GamepadBinding,
  type GamepadPresetId,
  type KeyboardPresetId,
} from '../input/bindings';
import type { DualSenseDemoCue, DualSenseStatus } from '../input/dualsenseTriggers';
import type { GameSettings } from '../sim/types';

export type ControlsDialogTab = 'gamepad' | 'keyboard' | 'accessibility';

export interface ControlsDialogCallbacks {
  onChangeBindings: (next: ControlBindings) => void;
  onUpdateSettings: (patch: Partial<GameSettings>) => void;
  onCaptureStateChange: (capturing: boolean) => void;
  onConnectDualSense: () => void;
  onPlayHapticDemo: (cue: DualSenseDemoCue) => void;
}

interface CaptureTarget {
  mode: 'gamepad' | 'keyboard';
  action: GameAction;
  slotIndex: number; // 0 = replace primary, -1 = append secondary
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function escapeAttr(s: string): string {
  return escapeHtml(s).replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

/**
 * Interactive, accessible Controls, Remapping & Haptics Feel Lab UI controller.
 * Works seamlessly via mouse, keyboard, AND controller (D-pad / Stick / L1-R1 / Cross / Circle).
 */
export class ControlsDialogController {
  private body: HTMLElement;
  private activeTab: ControlsDialogTab = 'gamepad';
  private bindings: ControlBindings;
  private settings: GameSettings;
  private dsStatus: DualSenseStatus;
  private callbacks: ControlsDialogCallbacks;
  private capturing: CaptureTarget | null = null;
  private captureStatus = '';
  private captureRaf = 0;
  private monitorRaf = 0;
  private keyListener: ((e: KeyboardEvent) => void) | null = null;
  private captureStartMs = 0;
  private initialHeldButtons = new Set<number>();
  private initialAxes: number[] = [];

  constructor(
    body: HTMLElement,
    bindings: ControlBindings,
    settings: GameSettings,
    dsStatus: DualSenseStatus,
    callbacks: ControlsDialogCallbacks,
  ) {
    this.body = body;
    this.bindings = cloneBindings(bindings);
    this.settings = { ...settings };
    this.dsStatus = dsStatus;
    this.callbacks = callbacks;
  }

  setData(bindings: ControlBindings, settings: GameSettings, dsStatus: DualSenseStatus): void {
    this.bindings = cloneBindings(bindings);
    this.settings = { ...settings };
    this.dsStatus = dsStatus;
    if (!this.capturing) {
      this.render();
    }
  }

  isCapturing(): boolean {
    return this.capturing !== null;
  }

  open(initialTab?: ControlsDialogTab): void {
    if (initialTab) this.activeTab = initialTab;
    this.stopCapture();
    this.render();
    this.startLiveMonitor();
  }

  close(): void {
    this.stopCapture();
    this.stopLiveMonitor();
  }

  private getActiveGamepad(): Gamepad | null {
    if (typeof navigator === 'undefined' || typeof navigator.getGamepads !== 'function')
      return null;
    return (
      Array.from(navigator.getGamepads()).find((g): g is Gamepad => g !== null && g.connected) ??
      null
    );
  }

  private stopLiveMonitor(): void {
    if (this.monitorRaf) {
      cancelAnimationFrame(this.monitorRaf);
      this.monitorRaf = 0;
    }
  }

  private formatLiveGamepadStatus(pad: Gamepad | null): string {
    if (!pad) {
      return 'No gamepad detected — press any button on your controller to wake it up.';
    }
    const fam = resolvePromptFamily(this.bindings.buttonPromptStyle, pad.id);
    const pressed: string[] = [];
    for (let i = 0; i < pad.buttons.length; i++) {
      const btn = pad.buttons[i];
      if (btn?.pressed || (btn?.value ?? 0) > 0.35) {
        pressed.push(formatGamepadBinding({ kind: 'button', index: i }, fam));
      }
    }
    const lx = (pad.axes[0] ?? 0).toFixed(2);
    const l2 = Math.round((pad.buttons[6]?.value ?? 0) * 100);
    const r2 = Math.round((pad.buttons[7]?.value ?? 0) * 100);
    const activeSuffix = pressed.length ? ` · ACTIVE: ${pressed.join(', ')}` : '';
    return `${pad.id.slice(0, 42)} · L-Stick X:${lx} · L2:${l2}% · R2:${r2}%${activeSuffix}`;
  }

  private startLiveMonitor(): void {
    this.stopLiveMonitor();
    const tick = () => {
      if (!this.body.isConnected) return;
      const statusEl = this.body.querySelector<HTMLElement>('[data-gp-live-status]');
      if (statusEl) {
        statusEl.textContent = this.formatLiveGamepadStatus(this.getActiveGamepad());
      }
      this.monitorRaf = requestAnimationFrame(tick);
    };
    this.monitorRaf = requestAnimationFrame(tick);
  }

  private stopCapture(): void {
    const wasCapturing = this.capturing !== null;
    this.capturing = null;
    this.captureStatus = '';
    if (this.captureRaf) {
      cancelAnimationFrame(this.captureRaf);
      this.captureRaf = 0;
    }
    if (this.keyListener) {
      window.removeEventListener('keydown', this.keyListener, true);
      this.keyListener = null;
    }
    if (wasCapturing) {
      this.callbacks.onCaptureStateChange(false);
    }
  }

  private releaseLiftedInitialButtons(gp: Gamepad): void {
    for (const heldIdx of Array.from(this.initialHeldButtons)) {
      const b = gp.buttons[heldIdx];
      if (!b || (!b.pressed && (b.value ?? 0) < 0.2)) {
        this.initialHeldButtons.delete(heldIdx);
      }
    }
  }

  private detectFreshGamepadBinding(gp: Gamepad): GamepadBinding | null {
    for (let i = 0; i < gp.buttons.length; i++) {
      if (this.initialHeldButtons.has(i)) continue;
      const b = gp.buttons[i];
      if (b && (b.pressed || (b.value ?? 0) > 0.55)) {
        return { kind: 'button', index: i };
      }
    }
    for (let a = 0; a < gp.axes.length; a++) {
      const val = gp.axes[a] ?? 0;
      const baseVal = this.initialAxes[a] ?? 0;
      if (Math.abs(baseVal) > 0.5 && Math.abs(val) > 0.4) continue;
      if (Math.abs(val) > 0.68) {
        return { kind: 'axis', index: a, dir: val > 0 ? 1 : -1 };
      }
    }
    return null;
  }

  private startCapture(target: CaptureTarget): void {
    this.stopCapture();
    this.capturing = target;
    this.captureStartMs = performance.now();
    this.callbacks.onCaptureStateChange(true);

    const actMeta = GAME_ACTIONS.find((a) => a.id === target.action);
    this.captureStatus =
      target.mode === 'gamepad'
        ? `LISTENING FOR "${actMeta?.label ?? target.action}" — Press ANY controller button, trigger, touchpad, or push a stick (ESC to cancel)...`
        : `LISTENING FOR "${actMeta?.label ?? target.action}" — Press ANY keyboard key (ESC to cancel)...`;
    this.render();

    if (target.mode === 'keyboard') {
      this.keyListener = (e: KeyboardEvent) => {
        e.preventDefault();
        e.stopPropagation();
        if (e.code === 'Escape' && target.action !== 'pause') {
          this.stopCapture();
          this.render();
          return;
        }
        this.commitKeyboardBinding(target.action, target.slotIndex, e.code);
        this.stopCapture();
        this.render();
      };
      window.addEventListener('keydown', this.keyListener, true);
      return;
    }

    // Gamepad capture: snapshot currently held buttons/axes so the Confirm button used to click REBIND isn't immediately captured!
    const pad = this.getActiveGamepad();
    this.initialHeldButtons.clear();
    this.initialAxes = [];
    if (pad) {
      for (let i = 0; i < pad.buttons.length; i++) {
        if (pad.buttons[i]?.pressed || (pad.buttons[i]?.value ?? 0) > 0.35) {
          this.initialHeldButtons.add(i);
        }
      }
      this.initialAxes = Array.from(pad.axes);
    }

    // Also allow Escape key to cancel gamepad capture
    this.keyListener = (e: KeyboardEvent) => {
      if (e.code === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        this.stopCapture();
        this.render();
      }
    };
    window.addEventListener('keydown', this.keyListener, true);

    const pollCapture = () => {
      if (!this.capturing) return;
      if (performance.now() - this.captureStartMs > 10000) {
        this.stopCapture();
        this.render();
        return;
      }
      const gp = this.getActiveGamepad();
      if (gp) {
        this.releaseLiftedInitialButtons(gp);
        const captured = this.detectFreshGamepadBinding(gp);
        if (captured) {
          this.commitGamepadBinding(target.action, target.slotIndex, captured);
          this.stopCapture();
          this.render();
          return;
        }
      }
      this.captureRaf = requestAnimationFrame(pollCapture);
    };
    this.captureRaf = requestAnimationFrame(pollCapture);
  }

  private commitKeyboardBinding(action: GameAction, slotIndex: number, code: string): void {
    const next = cloneBindings(this.bindings);
    const list = [...(next.keyboard[action] ?? [])];
    if (slotIndex === -1) {
      if (!list.includes(code)) list.push(code);
    } else {
      list[slotIndex] = code;
    }
    next.keyboard[action] = Array.from(new Set(list)).slice(0, 3);
    this.bindings = next;
    this.callbacks.onChangeBindings(next);
  }

  private commitGamepadBinding(
    action: GameAction,
    slotIndex: number,
    binding: GamepadBinding,
  ): void {
    const next = cloneBindings(this.bindings);
    const list = [...(next.gamepad[action] ?? [])];
    if (slotIndex === -1) {
      if (!list.some((b) => gamepadBindingEquals(b, binding))) list.push(binding);
    } else {
      list[slotIndex] = binding;
    }
    // Deduplicate
    const dedup: GamepadBinding[] = [];
    for (const item of list) {
      if (item && !dedup.some((d) => gamepadBindingEquals(d, item))) dedup.push(item);
    }
    next.gamepad[action] = dedup.slice(0, 3);
    this.bindings = next;
    this.callbacks.onChangeBindings(next);
  }

  private removeBinding(mode: 'gamepad' | 'keyboard', action: GameAction, idx: number): void {
    const next = cloneBindings(this.bindings);
    if (mode === 'keyboard') {
      const list = [...next.keyboard[action]];
      if (list.length <= 1) return; // keep at least 1 key for safety
      list.splice(idx, 1);
      next.keyboard[action] = list;
    } else {
      const list = [...next.gamepad[action]];
      if (list.length <= 1 && (action === 'pause' || action === 'throttle')) return;
      list.splice(idx, 1);
      next.gamepad[action] = list;
    }
    this.bindings = next;
    this.callbacks.onChangeBindings(next);
    this.render();
  }

  private renderGamepadTab(fam: ReturnType<typeof resolvePromptFamily>): string {
    const presetBtns = GAMEPAD_PRESETS.map(
      (p) => `
        <button type="button" class="ctrl-preset-btn" data-gp-preset="${p.id}" title="${escapeAttr(p.summary)}">
          <strong>${escapeHtml(p.label)}</strong>
          <span>${escapeHtml(p.summary)}</span>
        </button>`,
    ).join('');

    const rows = GAME_ACTIONS.map((act) => {
      const list = this.bindings.gamepad[act.id] ?? [];
      const isListening = this.capturing?.mode === 'gamepad' && this.capturing.action === act.id;
      const chips =
        list.length > 0
          ? list
              .map((b, i) => {
                const label = formatGamepadBinding(b, fam);
                const removeBtn =
                  list.length > 1
                    ? `<button type="button" class="bind-chip-x" data-rm-gp="${act.id}:${i}" aria-label="Remove ${escapeAttr(label)} from ${escapeAttr(act.label)}">×</button>`
                    : '';
                return `<span class="bind-chip"><span>${escapeHtml(label)}</span>${removeBtn}</span>`;
              })
              .join('')
          : '<span class="muted-small">UNBOUND</span>';
      const altBtn =
        list.length < 3
          ? `<button type="button" class="hud-chip-btn" data-rebind-gp="${act.id}:-1" title="Add alternate button or axis">+ ALT</button>`
          : '';
      return `
        <div class="ctrl-bind-row ${isListening ? 'is-listening' : ''}">
          <div class="ctrl-bind-info">
            <strong>${escapeHtml(act.label)}</strong>
            <span>${escapeHtml(act.desc)}</span>
          </div>
          <div class="ctrl-bind-chips">${chips}</div>
          <div class="ctrl-bind-actions">
            <button type="button" class="hud-chip-btn" data-rebind-gp="${act.id}:0">${isListening ? 'PRESS...' : 'REBIND'}</button>
            ${altBtn}
          </div>
        </div>`;
    }).join('');

    return `
      <div class="ctrl-live-monitor" role="status" data-gp-live-status>Scanning controllers...</div>
      <div class="ctrl-section-label">1-CLICK CONTROLLER &amp; ACCESSIBILITY PRESETS</div>
      <div class="ctrl-preset-grid">${presetBtns}</div>
      <div class="ctrl-section-head">
        <span class="ctrl-section-label">CUSTOM BUTTON &amp; AXIS MAPPING (${fam.toUpperCase()} GLYPHS)</span>
        <button type="button" class="hud-chip-btn" data-reset-gp>RESET CONTROLLER DEFAULTS</button>
      </div>
      <div class="ctrl-bind-list">${rows}</div>
      <div class="setting-hint">Menu Nav: D-Pad / L-Stick Move · Cross/A Select · Circle/B Back · L1/R1 Tabs · Options or Touchpad Pause/Resume anytime!</div>
    `;
  }

  private renderKeyboardTab(): string {
    const presetBtns = KEYBOARD_PRESETS.map(
      (p) => `
        <button type="button" class="ctrl-preset-btn" data-kb-preset="${p.id}">
          <strong>${escapeHtml(p.label)}</strong>
          <span>${escapeHtml(p.summary)}</span>
        </button>`,
    ).join('');

    const rows = GAME_ACTIONS.map((act) => {
      const list = this.bindings.keyboard[act.id] ?? [];
      const isListening = this.capturing?.mode === 'keyboard' && this.capturing.action === act.id;
      const chips = list
        .map((k, i) => {
          const label = formatKeyCode(k);
          const removeBtn =
            list.length > 1
              ? `<button type="button" class="bind-chip-x" data-rm-kb="${act.id}:${i}" aria-label="Remove ${escapeAttr(label)} from ${escapeAttr(act.label)}">×</button>`
              : '';
          return `<span class="bind-chip"><span>${escapeHtml(label)}</span>${removeBtn}</span>`;
        })
        .join('');
      const altBtn =
        list.length < 3
          ? `<button type="button" class="hud-chip-btn" data-rebind-kb="${act.id}:-1" title="Add alternate key">+ ALT</button>`
          : '';
      return `
        <div class="ctrl-bind-row ${isListening ? 'is-listening' : ''}">
          <div class="ctrl-bind-info">
            <strong>${escapeHtml(act.label)}</strong>
            <span>${escapeHtml(act.desc)}</span>
          </div>
          <div class="ctrl-bind-chips">${chips}</div>
          <div class="ctrl-bind-actions">
            <button type="button" class="hud-chip-btn" data-rebind-kb="${act.id}:0">${isListening ? 'KEY...' : 'REBIND'}</button>
            ${altBtn}
          </div>
        </div>`;
    }).join('');

    return `
      <div class="ctrl-section-label">KEYBOARD LAYOUT PRESETS (PLAYER 1)</div>
      <div class="ctrl-preset-grid">${presetBtns}</div>
      <div class="ctrl-section-head">
        <span class="ctrl-section-label">CUSTOM KEY BINDINGS</span>
        <button type="button" class="hud-chip-btn" data-reset-kb>RESET KEYBOARD DEFAULTS</button>
      </div>
      <div class="ctrl-bind-list">${rows}</div>
    `;
  }

  private renderAccessibilityTab(fam: ReturnType<typeof resolvePromptFamily>): string {
    const dzPct = Math.round(this.bindings.gamepadDeadzone * 100);
    const sensStr = `${this.bindings.steeringSensitivity.toFixed(2)}×`;
    const rumblePct = Math.round((this.settings.hapticsIntensity ?? 0.9) * 100);
    const trigPct = Math.round((this.settings.triggerResistanceIntensity ?? 0.55) * 100);
    const dsConnected = this.dsStatus.connected;
    const dsShort =
      this.dsStatus.transport === 'bluetooth'
        ? 'BT'
        : this.dsStatus.transport === 'usb'
          ? 'USB'
          : 'HID';
    const dsBadge = dsConnected
      ? `DUALSENSE ACTIVE · ${dsShort}`
      : this.dsStatus.webHidSupported
        ? 'WEBHID READY'
        : 'STANDARD GAMEPAD';
    const connectBtn = this.dsStatus.webHidSupported
      ? `<button type="button" class="btn btn-small ${dsConnected ? 'btn-dualsense active' : 'btn-primary'}" data-lab-connect-ds>
           ${dsConnected ? `RECONNECT DUALSENSE (${dsShort})` : 'ENABLE PS5 WEBHID HAPTICS & TRIGGERS'}
         </button>`
      : '';

    return `
      <div class="ctrl-section-label">DRIVING ACCESSIBILITY &amp; INPUT TUNING</div>
      <div class="ctrl-settings-grid">
        <div class="setting-row">
          <label for="acc-auto-accel">Auto-Accelerate (Hands-Free Gas · Brake overrides)</label>
          <input id="acc-auto-accel" type="checkbox" ${this.bindings.autoAccelerate ? 'checked' : ''} />
        </div>
        <div class="setting-row">
          <label for="acc-invert-steer">Invert Steering Axis</label>
          <input id="acc-invert-steer" type="checkbox" ${this.bindings.invertSteer ? 'checked' : ''} />
        </div>
        <div class="setting-row">
          <label for="acc-prompt-style">Controller Button Glyphs</label>
          <select id="acc-prompt-style">
            <option value="auto" ${this.bindings.buttonPromptStyle === 'auto' ? 'selected' : ''}>Auto-Detect (${fam.toUpperCase()})</option>
            <option value="playstation" ${this.bindings.buttonPromptStyle === 'playstation' ? 'selected' : ''}>PlayStation (✕ ○ □ △ · L1/R2 · Touchpad)</option>
            <option value="xbox" ${this.bindings.buttonPromptStyle === 'xbox' ? 'selected' : ''}>Xbox / Adaptive (A B X Y · LB/RT · Menu)</option>
            <option value="nintendo" ${this.bindings.buttonPromptStyle === 'nintendo' ? 'selected' : ''}>Nintendo Switch (B A Y X · L/ZR · +)</option>
            <option value="generic" ${this.bindings.buttonPromptStyle === 'generic' ? 'selected' : ''}>Generic / DirectInput (BTN 0..17)</option>
          </select>
        </div>
        <div class="setting-row">
          <label for="acc-deadzone">Analog Stick Deadzone (<span data-acc-dz>${dzPct}%</span>)</label>
          <input id="acc-deadzone" type="range" min="0.04" max="0.35" step="0.01" value="${this.bindings.gamepadDeadzone}" />
        </div>
        <div class="setting-row">
          <label for="acc-sens">Steering Sensitivity (<span data-acc-sens>${sensStr}</span>)</label>
          <input id="acc-sens" type="range" min="0.6" max="1.8" step="0.05" value="${this.bindings.steeringSensitivity}" />
        </div>
      </div>

      <div class="ctrl-section-head">
        <span class="ctrl-section-label">PS5 DUALSENSE &amp; HAPTICS FEEL LAB (120 HZ USB / 60 HZ BT + RGB RPM LIGHTBAR)</span>
        <span class="ds-pill ${dsConnected ? 'ds-pill-on' : ''}">${dsBadge}</span>
      </div>
      <div class="ctrl-settings-grid">
        <div class="setting-row">
          <label for="lab-haptics-on">Enable Controller Haptics &amp; Lightbar</label>
          <input id="lab-haptics-on" type="checkbox" ${this.settings.hapticsEnabled ? 'checked' : ''} />
        </div>
        <div class="setting-row">
          <label for="lab-rumble-str">Body VCA Rumble Strength (<span data-lab-rumble>${rumblePct}%</span>)</label>
          <input id="lab-rumble-str" type="range" min="0" max="1" step="0.05" value="${this.settings.hapticsIntensity}" />
        </div>
        <div class="setting-row">
          <label for="lab-trig-str">PS5 Adaptive Trigger Weight (<span data-lab-trig>${trigPct === 0 ? 'OFF' : `${trigPct}%`}</span>)</label>
          <input id="lab-trig-str" type="range" min="0" max="1" step="0.05" value="${this.settings.triggerResistanceIntensity ?? 0.55}" />
        </div>
      </div>
      <div class="ctrl-lab-actions">
        ${connectBtn}
        <button type="button" class="hud-chip-btn" data-haptic-demo="curbs">TEST L/R CURBS</button>
        <button type="button" class="hud-chip-btn" data-haptic-demo="gravel">TEST GRAVEL</button>
        <button type="button" class="hud-chip-btn" data-haptic-demo="shift">TEST 2-STAGE SHIFT</button>
        <button type="button" class="hud-chip-btn" data-haptic-demo="boost">TEST DRIFT BOOST</button>
        <button type="button" class="hud-chip-btn" data-haptic-demo="impact">TEST IMPACT</button>
        <button type="button" class="hud-chip-btn" data-haptic-demo="grip-drop">TEST TRIGGER GRIP DROP</button>
      </div>
      <div class="setting-hint">Hold R2 lightly while clicking "TEST TRIGGER GRIP DROP" to feel the 10-zone hydraulic pedal soften when tires break traction!</div>
    `;
  }

  render(): void {
    const pad = this.getActiveGamepad();
    const fam = resolvePromptFamily(this.bindings.buttonPromptStyle, pad?.id);

    const tabBar = `
      <div class="controls-tabs" role="tablist" aria-label="Control categories">
        <button type="button" role="tab" aria-selected="${this.activeTab === 'gamepad'}" class="filter-chip ${this.activeTab === 'gamepad' ? 'active' : ''}" data-ctrl-tab="gamepad">CONTROLLER / GAMEPAD</button>
        <button type="button" role="tab" aria-selected="${this.activeTab === 'keyboard'}" class="filter-chip ${this.activeTab === 'keyboard' ? 'active' : ''}" data-ctrl-tab="keyboard">KEYBOARD</button>
        <button type="button" role="tab" aria-selected="${this.activeTab === 'accessibility'}" class="filter-chip ${this.activeTab === 'accessibility' ? 'active' : ''}" data-ctrl-tab="accessibility">ACCESSIBILITY &amp; HAPTICS LAB</button>
      </div>
    `;

    const captureBanner = this.captureStatus
      ? `<div class="ctrl-capture-banner" role="alert">
           <span>${escapeHtml(this.captureStatus)}</span>
           <button type="button" class="hud-chip-btn" data-cancel-capture>CANCEL</button>
         </div>`
      : '';

    const contentHtml =
      this.activeTab === 'gamepad'
        ? this.renderGamepadTab(fam)
        : this.activeTab === 'keyboard'
          ? this.renderKeyboardTab()
          : this.renderAccessibilityTab(fam);

    this.body.innerHTML = `${tabBar}${captureBanner}${contentHtml}`;
    this.bindEvents();
  }

  private bindEvents(): void {
    this.body.querySelectorAll<HTMLButtonElement>('[data-ctrl-tab]').forEach((btn) => {
      btn.addEventListener('click', () => {
        this.stopCapture();
        this.activeTab = btn.dataset.ctrlTab as ControlsDialogTab;
        this.render();
      });
    });

    this.body.querySelector('[data-cancel-capture]')?.addEventListener('click', () => {
      this.stopCapture();
      this.render();
    });

    this.body.querySelectorAll<HTMLButtonElement>('[data-gp-preset]').forEach((btn) => {
      btn.addEventListener('click', () => {
        this.bindings = applyGamepadPreset(this.bindings, btn.dataset.gpPreset as GamepadPresetId);
        this.callbacks.onChangeBindings(this.bindings);
        this.render();
      });
    });

    this.body.querySelectorAll<HTMLButtonElement>('[data-kb-preset]').forEach((btn) => {
      btn.addEventListener('click', () => {
        this.bindings = applyKeyboardPreset(
          this.bindings,
          btn.dataset.kbPreset as KeyboardPresetId,
        );
        this.callbacks.onChangeBindings(this.bindings);
        this.render();
      });
    });

    this.body.querySelector('[data-reset-gp]')?.addEventListener('click', () => {
      const def = createDefaultBindings();
      this.bindings = { ...this.bindings, gamepad: def.gamepad };
      this.callbacks.onChangeBindings(this.bindings);
      this.render();
    });

    this.body.querySelector('[data-reset-kb]')?.addEventListener('click', () => {
      const def = createDefaultBindings();
      this.bindings = { ...this.bindings, keyboard: def.keyboard };
      this.callbacks.onChangeBindings(this.bindings);
      this.render();
    });

    this.body.querySelectorAll<HTMLButtonElement>('[data-rebind-gp]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const [action, slotStr] = btn.dataset.rebindGp!.split(':');
        this.startCapture({
          mode: 'gamepad',
          action: action as GameAction,
          slotIndex: Number(slotStr),
        });
      });
    });

    this.body.querySelectorAll<HTMLButtonElement>('[data-rebind-kb]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const [action, slotStr] = btn.dataset.rebindKb!.split(':');
        this.startCapture({
          mode: 'keyboard',
          action: action as GameAction,
          slotIndex: Number(slotStr),
        });
      });
    });

    this.body.querySelectorAll<HTMLButtonElement>('[data-rm-gp]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const [action, idxStr] = btn.dataset.rmGp!.split(':');
        this.removeBinding('gamepad', action as GameAction, Number(idxStr));
      });
    });

    this.body.querySelectorAll<HTMLButtonElement>('[data-rm-kb]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const [action, idxStr] = btn.dataset.rmKb!.split(':');
        this.removeBinding('keyboard', action as GameAction, Number(idxStr));
      });
    });

    // Accessibility & Haptics Lab bindings
    this.body
      .querySelector<HTMLInputElement>('#acc-auto-accel')
      ?.addEventListener('change', (e) => {
        this.bindings = {
          ...this.bindings,
          autoAccelerate: (e.target as HTMLInputElement).checked,
        };
        this.callbacks.onChangeBindings(this.bindings);
      });
    this.body
      .querySelector<HTMLInputElement>('#acc-invert-steer')
      ?.addEventListener('change', (e) => {
        this.bindings = { ...this.bindings, invertSteer: (e.target as HTMLInputElement).checked };
        this.callbacks.onChangeBindings(this.bindings);
      });
    this.body
      .querySelector<HTMLSelectElement>('#acc-prompt-style')
      ?.addEventListener('change', (e) => {
        this.bindings = {
          ...this.bindings,
          buttonPromptStyle: (e.target as HTMLSelectElement).value as ButtonPromptStyle,
        };
        this.callbacks.onChangeBindings(this.bindings);
      });
    const dzSpan = this.body.querySelector<HTMLElement>('[data-acc-dz]');
    this.body.querySelector<HTMLInputElement>('#acc-deadzone')?.addEventListener('input', (e) => {
      const val = Number((e.target as HTMLInputElement).value);
      if (dzSpan) dzSpan.textContent = `${Math.round(val * 100)}%`;
      this.bindings = { ...this.bindings, gamepadDeadzone: val };
      this.callbacks.onChangeBindings(this.bindings);
    });
    const sensSpan = this.body.querySelector<HTMLElement>('[data-acc-sens]');
    this.body.querySelector<HTMLInputElement>('#acc-sens')?.addEventListener('input', (e) => {
      const val = Number((e.target as HTMLInputElement).value);
      if (sensSpan) sensSpan.textContent = `${val.toFixed(2)}×`;
      this.bindings = { ...this.bindings, steeringSensitivity: val };
      this.callbacks.onChangeBindings(this.bindings);
    });

    this.body
      .querySelector<HTMLInputElement>('#lab-haptics-on')
      ?.addEventListener('change', (e) => {
        const val = (e.target as HTMLInputElement).checked;
        this.settings.hapticsEnabled = val;
        this.callbacks.onUpdateSettings({ hapticsEnabled: val });
      });
    const rumSpan = this.body.querySelector<HTMLElement>('[data-lab-rumble]');
    this.body.querySelector<HTMLInputElement>('#lab-rumble-str')?.addEventListener('input', (e) => {
      const val = Number((e.target as HTMLInputElement).value);
      this.settings.hapticsIntensity = val;
      if (rumSpan) rumSpan.textContent = `${Math.round(val * 100)}%`;
      this.callbacks.onUpdateSettings({ hapticsIntensity: val });
    });
    const trSpan = this.body.querySelector<HTMLElement>('[data-lab-trig]');
    this.body.querySelector<HTMLInputElement>('#lab-trig-str')?.addEventListener('input', (e) => {
      const val = Number((e.target as HTMLInputElement).value);
      this.settings.triggerResistanceIntensity = val;
      if (trSpan)
        trSpan.textContent = Math.round(val * 100) === 0 ? 'OFF' : `${Math.round(val * 100)}%`;
      this.callbacks.onUpdateSettings({ triggerResistanceIntensity: val });
    });

    this.body.querySelector('[data-lab-connect-ds]')?.addEventListener('click', () => {
      this.callbacks.onConnectDualSense();
    });

    this.body.querySelectorAll<HTMLButtonElement>('[data-haptic-demo]').forEach((btn) => {
      btn.addEventListener('click', () => {
        this.callbacks.onPlayHapticDemo(btn.dataset.hapticDemo as DualSenseDemoCue);
      });
    });
  }
}
