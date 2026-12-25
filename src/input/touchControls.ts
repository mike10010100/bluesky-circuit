export interface TouchDriverState {
  steer: number;    // -1 (right) .. +1 (left)
  throttle: number; // 0..1
  brake: number;    // 0..1
  drift: boolean;
  active: boolean;
}

export function isCoarsePointerDevice(): boolean {
  if (typeof window === 'undefined') return false;
  return (
    window.matchMedia?.('(pointer: coarse)').matches === true ||
    (typeof navigator !== 'undefined' && navigator.maxTouchPoints > 0)
  );
}

/**
 * Multi-touch arcade driving controls using Pointer Events (`setPointerCapture`) so:
 * - Left thumb slides seamlessly across the analog steering strip (-1..+1) without losing grip
 * - Right thumb can simultaneously hold GAS + DRIFT or tap BRAKE
 * - Optional AUTO-GAS toggle makes casual 1-thumb mobile play effortless
 * - Respects `env(safe-area-inset-*)` and WCAG >=44px touch target sizing
 */
export class TouchControlsOverlay {
  private readonly root: HTMLElement;
  private steerPadEl!: HTMLElement;
  private steerKnobEl!: HTMLElement;
  private gasBtnEl!: HTMLElement;
  private driftBtnEl!: HTMLElement;
  private brakeBtnEl!: HTMLElement;
  private autoGasBtnEl!: HTMLButtonElement;

  private steerPointerId: number | null = null;
  private steerVal = 0;
  private gasPointers = new Set<number>();
  private driftPointers = new Set<number>();
  private brakePointers = new Set<number>();
  private autoGas = false;
  private visible = false;

  constructor(hostContainer: HTMLElement) {
    this.root = document.createElement('div');
    this.root.className = 'touch-controls hidden';
    this.root.setAttribute('aria-label', 'Touch driving controls');
    this.root.innerHTML = `
      <div class="touch-left-zone">
        <div class="touch-steer-pad" data-touch-steer role="slider" aria-label="Steering pad" aria-valuemin="-100" aria-valuemax="100" aria-valuenow="0">
          <span class="touch-steer-arrow left" aria-hidden="true">◄</span>
          <div class="touch-steer-knob" data-touch-knob></div>
          <span class="touch-steer-arrow right" aria-hidden="true">►</span>
        </div>
      </div>

      <div class="touch-right-zone">
        <div class="touch-right-top">
          <button type="button" class="touch-mini-toggle" data-touch-autogas aria-pressed="false">AUTO-GAS: OFF</button>
        </div>
        <div class="touch-pedals">
          <button type="button" class="touch-btn touch-brake" data-touch-brake aria-label="Brake or Reverse">BRK</button>
          <button type="button" class="touch-btn touch-drift" data-touch-drift aria-label="Power Drift">DRIFT</button>
          <button type="button" class="touch-btn touch-gas" data-touch-gas aria-label="Accelerate">GAS</button>
        </div>
      </div>
    `;
    hostContainer.appendChild(this.root);

    this.steerPadEl = this.root.querySelector('[data-touch-steer]')!;
    this.steerKnobEl = this.root.querySelector('[data-touch-knob]')!;
    this.gasBtnEl = this.root.querySelector('[data-touch-gas]')!;
    this.driftBtnEl = this.root.querySelector('[data-touch-drift]')!;
    this.brakeBtnEl = this.root.querySelector('[data-touch-brake]')!;
    this.autoGasBtnEl = this.root.querySelector('[data-touch-autogas]')!;

    this.bindEvents();
  }

  private bindEvents(): void {
    // Prevent Android Firefox / iOS Safari long-press context menu while holding GAS/DRIFT/steering
    this.root.addEventListener('contextmenu', (e) => e.preventDefault());

    const updateSteerFromClientX = (clientX: number) => {
      const rect = this.steerPadEl.getBoundingClientRect();
      if (rect.width <= 1) return;
      const norm = ((clientX - rect.left) / rect.width) * 2 - 1; // -1 left .. +1 right
      const clamped = Math.max(-1, Math.min(1, norm));
      // Engine convention: +1 = left, -1 = right
      this.steerVal = Math.abs(clamped) < 0.08 ? 0 : -Math.sign(clamped) * Math.pow(Math.abs(clamped), 1.15);
      const knobW = this.steerKnobEl.offsetWidth || 50;
      const maxTravel = Math.max(22, (rect.width - knobW) * 0.5 - 8);
      this.steerKnobEl.style.transform = `translateX(${(clamped * maxTravel).toFixed(1)}px)`;
      this.steerPadEl.setAttribute('aria-valuenow', String(Math.round(-this.steerVal * 100)));
    };

    const releaseSteer = () => {
      this.steerPointerId = null;
      this.steerVal = 0;
      this.steerKnobEl.style.transform = 'translateX(0px)';
      this.steerPadEl.classList.remove('active');
      this.steerPadEl.setAttribute('aria-valuenow', '0');
    };

    this.steerPadEl.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      this.steerPointerId = e.pointerId;
      this.steerPadEl.setPointerCapture?.(e.pointerId);
      this.steerPadEl.classList.add('active');
      updateSteerFromClientX(e.clientX);
    });
    this.steerPadEl.addEventListener('pointermove', (e) => {
      if (e.pointerId !== this.steerPointerId) return;
      e.preventDefault();
      updateSteerFromClientX(e.clientX);
    });
    this.steerPadEl.addEventListener('pointerup', (e) => {
      if (e.pointerId === this.steerPointerId) releaseSteer();
    });
    this.steerPadEl.addEventListener('pointercancel', (e) => {
      if (e.pointerId === this.steerPointerId) releaseSteer();
    });
    this.steerPadEl.addEventListener('lostpointercapture', (e) => {
      if (e.pointerId === this.steerPointerId) releaseSteer();
    });

    const bindHoldBtn = (el: HTMLElement, set: Set<number>) => {
      el.addEventListener('pointerdown', (e) => {
        e.preventDefault();
        set.add(e.pointerId);
        el.setPointerCapture?.(e.pointerId);
        el.classList.add('active');
      });
      const release = (e: PointerEvent) => {
        set.delete(e.pointerId);
        if (set.size === 0) el.classList.remove('active');
      };
      el.addEventListener('pointerup', release);
      el.addEventListener('pointercancel', release);
      el.addEventListener('lostpointercapture', release);
    };

    bindHoldBtn(this.gasBtnEl, this.gasPointers);
    bindHoldBtn(this.driftBtnEl, this.driftPointers);
    bindHoldBtn(this.brakeBtnEl, this.brakePointers);

    this.autoGasBtnEl.addEventListener('click', (e) => {
      e.preventDefault();
      this.autoGas = !this.autoGas;
      this.autoGasBtnEl.textContent = `AUTO-GAS: ${this.autoGas ? 'ON' : 'OFF'}`;
      this.autoGasBtnEl.setAttribute('aria-pressed', String(this.autoGas));
      this.autoGasBtnEl.classList.toggle('active', this.autoGas);
    });
  }

  setVisible(show: boolean): void {
    this.visible = show;
    this.root.classList.toggle('hidden', !show);
    if (!show) this.resetInputs();
  }

  resetInputs(): void {
    this.steerPointerId = null;
    this.steerVal = 0;
    this.gasPointers.clear();
    this.driftPointers.clear();
    this.brakePointers.clear();
    this.steerKnobEl.style.transform = 'translateX(0px)';
    this.steerPadEl.classList.remove('active');
    this.gasBtnEl.classList.remove('active');
    this.driftBtnEl.classList.remove('active');
    this.brakeBtnEl.classList.remove('active');
  }

  readState(): TouchDriverState {
    if (!this.visible) {
      return { steer: 0, throttle: 0, brake: 0, drift: false, active: false };
    }
    const braking = this.brakePointers.size > 0;
    const throttle = this.gasPointers.size > 0 ? 1 : this.autoGas && !braking ? 1 : 0;
    const brake = braking ? 1 : 0;
    const drift = this.driftPointers.size > 0;
    const active =
      this.steerPointerId !== null ||
      this.gasPointers.size > 0 ||
      this.driftPointers.size > 0 ||
      this.brakePointers.size > 0 ||
      this.autoGas;
    return {
      steer: this.steerVal,
      throttle,
      brake,
      drift,
      active,
    };
  }
}
