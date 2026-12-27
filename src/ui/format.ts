import type { DualSenseStatus } from '../input/dualsenseTriggers';
import { sanitizeHttpsUrl } from '../sim/codecUtils';
import { CLASS_TIER_META, computeOffroadAffinity } from '../sim/surface';
import type { CarClass, CarSpec, TrackSurfaceKind } from '../sim/types';

export function formatLapTime(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms) || ms <= 0) return '--:--.--';
  const totalCs = Math.floor(ms / 10);
  const cs = totalCs % 100;
  const totalSec = Math.floor(totalCs / 100);
  const sec = totalSec % 60;
  const min = Math.floor(totalSec / 60);
  return `${String(min).padStart(2, '0')}:${String(sec).padStart(2, '0')}.${String(cs).padStart(2, '0')}`;
}

export function ordinalSuffix(n: number): string {
  const mod100 = n % 100;
  if (mod100 >= 11 && mod100 <= 13) return 'TH';
  const mod10 = n % 10;
  if (mod10 === 1) return 'ST';
  if (mod10 === 2) return 'ND';
  if (mod10 === 3) return 'RD';
  return 'TH';
}

export function clampPct(v: unknown): number {
  const n = Number(v);
  return Number.isFinite(n) ? Math.max(0, Math.min(100, Math.round(n))) : 0;
}

export function safeSurfaceSlug(surface: TrackSurfaceKind): 'asphalt' | 'gravel' | 'ice' | 'mixed' {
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

export function sanitizeDataImageUrl(raw: string | null | undefined): string | null {
  if (!raw) return null;
  return /^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/.test(raw) ? raw : null;
}

export function setPostedLinkStatus(el: HTMLElement, rawUrl: string): void {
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

export function escapeHtml(s: string): string {
  return s
    .replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

export function escapeAttr(s: string): string {
  return escapeHtml(s).replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

export function getDualSenseTransportShort(status?: DualSenseStatus): string {
  if (status?.transport === 'bluetooth') return 'BT';
  if (status?.transport === 'usb') return 'USB';
  return 'HID';
}

export function offroadRating(car: CarSpec): number {
  return Math.max(18, Math.min(100, Math.round(computeOffroadAffinity(car.offroadGrip) * 86 + 14)));
}

export function renderGroupedCarOptions(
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
