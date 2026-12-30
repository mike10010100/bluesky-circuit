import { renderTrackThumbnail } from '../render/trackThumbnails';
import type { P2PSeriesEntry } from '../net/protocol';
import { SURFACE_META } from '../sim/surface';
import type { CarSpec, TrackDefinition } from '../sim/types';
import { formatLapTime, ordinalSuffix } from './format';

const CARD_W = 1200;
const CARD_H = 630;

function roundRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
): void {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.lineTo(x + w - r, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + r);
  ctx.lineTo(x + w, y + h - r);
  ctx.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
  ctx.lineTo(x + r, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - r);
  ctx.lineTo(x, y + r);
  ctx.quadraticCurveTo(x, y, x + r, y);
  ctx.closePath();
}

async function loadImageFromDataUrl(dataUrl?: string): Promise<HTMLImageElement | null> {
  if (!dataUrl || typeof Image === 'undefined') return null;
  return new Promise((resolve) => {
    const img = new Image();
    const timer = window.setTimeout(() => resolve(null), 1500);
    img.addEventListener(
      'load',
      () => {
        window.clearTimeout(timer);
        resolve(img);
      },
      { once: true },
    );
    img.addEventListener(
      'error',
      () => {
        window.clearTimeout(timer);
        resolve(null);
      },
      { once: true },
    );
    img.src = dataUrl;
  });
}

async function canvasToJpegBytes(
  canvas: HTMLCanvasElement,
  quality = 0.88,
): Promise<Uint8Array | undefined> {
  if (typeof canvas.toBlob !== 'function') return undefined;
  return new Promise((resolve) => {
    canvas.toBlob(
      (blob) => {
        if (!blob) {
          resolve(undefined);
          return;
        }
        void blob
          .arrayBuffer()
          .then((buf) => resolve(new Uint8Array(buf)))
          .catch(() => resolve(undefined));
      },
      'image/jpeg',
      quality,
    );
  });
}

function drawCardBackdrop(ctx: CanvasRenderingContext2D, kicker: string, accentHex: string): void {
  const grad = ctx.createLinearGradient(0, 0, CARD_W, CARD_H);
  grad.addColorStop(0, '#07142e');
  grad.addColorStop(0.55, '#0b2254');
  grad.addColorStop(1, '#081833');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, CARD_W, CARD_H);

  // Subtle angled 90s arcade speed stripes
  ctx.save();
  ctx.fillStyle = 'rgba(0, 229, 255, 0.06)';
  for (let i = -2; i < 6; i++) {
    ctx.beginPath();
    const sx = i * 260;
    ctx.moveTo(sx, CARD_H);
    ctx.lineTo(sx + 120, CARD_H);
    ctx.lineTo(sx + 340, 0);
    ctx.lineTo(sx + 220, 0);
    ctx.closePath();
    ctx.fill();
  }
  ctx.restore();

  // Outer glowing border
  ctx.strokeStyle = accentHex;
  ctx.lineWidth = 6;
  roundRect(ctx, 18, 18, CARD_W - 36, CARD_H - 36, 22);
  ctx.stroke();

  // Top-left brand mark
  ctx.fillStyle = '#00e5ff';
  ctx.font = 'italic 900 26px system-ui, -apple-system, sans-serif';
  ctx.textAlign = 'left';
  ctx.textBaseline = 'top';
  ctx.fillText('BLUE SKY CIRCUIT', 54, 46);

  // Kicker pill
  ctx.font = '800 18px system-ui, -apple-system, sans-serif';
  const kw = ctx.measureText(kicker).width + 32;
  ctx.fillStyle = accentHex;
  roundRect(ctx, 54, 86, kw, 32, 16);
  ctx.fill();
  ctx.fillStyle = '#071126';
  ctx.textBaseline = 'middle';
  ctx.fillText(kicker, 70, 102);

  // Bottom-right domain badge
  ctx.font = '700 18px monospace';
  const domText = 'circuit.mike10010100.com';
  const dw = ctx.measureText(domText).width + 30;
  ctx.fillStyle = 'rgba(5, 13, 32, 0.82)';
  roundRect(ctx, CARD_W - 54 - dw, CARD_H - 76, dw, 34, 17);
  ctx.fill();
  ctx.strokeStyle = 'rgba(125, 211, 252, 0.45)';
  ctx.lineWidth = 2;
  ctx.stroke();
  ctx.fillStyle = '#bae6fd';
  ctx.textAlign = 'center';
  ctx.fillText(domText, CARD_W - 54 - dw * 0.5, CARD_H - 59);
}

function drawPreviewFrame(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  img: HTMLImageElement | null,
  fallbackLabel: string,
): void {
  ctx.save();
  roundRect(ctx, x, y, w, h, 18);
  ctx.fillStyle = 'rgba(4, 12, 30, 0.72)';
  ctx.fill();
  ctx.strokeStyle = 'rgba(125, 211, 252, 0.42)';
  ctx.lineWidth = 3;
  ctx.stroke();
  ctx.clip();
  if (img) {
    const scale = Math.max(w / Math.max(1, img.width), h / Math.max(1, img.height));
    const dw = img.width * scale;
    const dh = img.height * scale;
    ctx.drawImage(img, x + (w - dw) * 0.5, y + (h - dh) * 0.5, dw, dh);
  } else {
    ctx.fillStyle = 'rgba(148, 163, 184, 0.7)';
    ctx.font = '800 22px system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(fallbackLabel, x + w * 0.5, y + h * 0.5);
  }
  ctx.restore();
}

function truncateLabel(text: string, maxChars: number): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) return trimmed;
  const cut = trimmed.slice(0, maxChars - 1);
  const lastSpace = cut.lastIndexOf(' ');
  const base = lastSpace >= Math.floor(maxChars * 0.5) ? cut.slice(0, lastSpace) : cut;
  return `${base.trimEnd()}…`;
}

function collectStuntBadges(track: TrackDefinition): string[] {
  const badges: string[] = [];
  if (track.controlPoints.some((p) => (p.loopRadius ?? 0) > 0)) badges.push('360° LOOP');
  const sf = track.stuntFeatures;
  if (sf?.gaps?.length) badges.push('CHASM JUMP');
  if (sf?.drawbridges?.length) badges.push('DRAWBRIDGE');
  if (sf?.splitDividers?.length) badges.push('SPLIT ROUTE');
  if (sf?.tunnels?.length) badges.push('TUNNEL');
  if (sf?.boostPads?.length) badges.push('BOOST PADS');
  return badges.slice(0, 4);
}

/**
 * Render a 1200×630 Sega-arcade Ghost Challenge Receipt Card as JPEG bytes for Bluesky embeds.
 */
export async function renderGhostChallengeCard(params: {
  track: TrackDefinition;
  car?: CarSpec;
  handle: string;
  lapMs: number;
  sectorMs?: readonly number[];
  badgeText?: string;
  carThumbDataUrl?: string;
}): Promise<Uint8Array | undefined> {
  if (typeof document === 'undefined') return undefined;
  const canvas = document.createElement('canvas');
  canvas.width = CARD_W;
  canvas.height = CARD_H;
  const ctx = canvas.getContext('2d');
  if (!ctx) return undefined;

  drawCardBackdrop(ctx, params.badgeText || 'GHOST CHALLENGE', '#ffd43b');

  // Track & driver header
  ctx.textAlign = 'left';
  ctx.textBaseline = 'top';
  ctx.fillStyle = '#f8fafc';
  ctx.font = 'italic 900 44px system-ui, -apple-system, sans-serif';
  ctx.fillText(truncateLabel(params.track.name, 24).toUpperCase(), 54, 144);

  const handleLabel = params.handle.startsWith('@') ? params.handle : `@${params.handle}`;
  ctx.fillStyle = '#38bdf8';
  ctx.font = '800 26px system-ui, -apple-system, sans-serif';
  ctx.fillText(`${handleLabel}  ·  ${params.car?.name ?? 'ARCADE RACER'}`, 54, 200);

  // Giant lap time callout
  ctx.fillStyle = '#ffd43b';
  ctx.font = 'italic 900 116px system-ui, -apple-system, sans-serif';
  ctx.fillText(formatLapTime(params.lapMs), 52, 246);

  // Sector split pills
  const secs = params.sectorMs ?? [];
  if (secs.length >= 3) {
    for (let i = 0; i < 3; i++) {
      const x = 54 + i * 195;
      ctx.fillStyle = 'rgba(5, 16, 40, 0.85)';
      roundRect(ctx, x, 392, 180, 62, 12);
      ctx.fill();
      ctx.strokeStyle = 'rgba(56, 189, 248, 0.5)';
      ctx.lineWidth = 2;
      ctx.stroke();
      ctx.fillStyle = '#94a3b8';
      ctx.font = '800 15px monospace';
      ctx.fillText(`S${i + 1}`, x + 16, 403);
      ctx.fillStyle = '#e0f2fe';
      ctx.font = '900 24px monospace';
      ctx.fillText(formatLapTime(secs[i]), x + 16, 422);
    }
  }

  ctx.fillStyle = '#cbd5e1';
  ctx.font = '700 22px system-ui, -apple-system, sans-serif';
  ctx.fillText('PLAY IN BROWSER · RACE THIS 20 HZ GHOST', 54, 558);

  const [trackImg, carImg] = await Promise.all([
    loadImageFromDataUrl(renderTrackThumbnail(params.track)),
    loadImageFromDataUrl(params.carThumbDataUrl),
  ]);
  drawPreviewFrame(ctx, 730, 86, 416, 234, trackImg, params.track.name);
  drawPreviewFrame(ctx, 730, 344, 416, 186, carImg, params.car?.name ?? 'MACHINE');

  return canvasToJpegBytes(canvas, 0.88);
}

/**
 * Render a 1200×630 Live P2P Session Series Podium Receipt Card as JPEG bytes for Bluesky embeds.
 */
export async function renderP2PSeriesPodiumCard(params: {
  roomId: string;
  raceCount: number;
  lastTrack: TrackDefinition;
  standings: readonly P2PSeriesEntry[];
}): Promise<Uint8Array | undefined> {
  if (typeof document === 'undefined') return undefined;
  const canvas = document.createElement('canvas');
  canvas.width = CARD_W;
  canvas.height = CARD_H;
  const ctx = canvas.getContext('2d');
  if (!ctx) return undefined;

  drawCardBackdrop(ctx, `LIVE P2P SERIES · ROOM ${params.roomId}`, '#00f59b');

  ctx.textAlign = 'left';
  ctx.textBaseline = 'top';
  ctx.fillStyle = '#f8fafc';
  ctx.font = 'italic 900 44px system-ui, -apple-system, sans-serif';
  ctx.fillText('SERIES PODIUM STANDINGS', 54, 140);

  ctx.fillStyle = '#7dd3fc';
  ctx.font = '800 22px system-ui, -apple-system, sans-serif';
  ctx.fillText(
    `${params.raceCount} RACE${params.raceCount === 1 ? '' : 'S'}  ·  LAST: ${params.lastTrack.name.toUpperCase()}`,
    54,
    196,
  );

  const rankColors = ['#ffd43b', '#cbd5e1', '#fb923c', '#38bdf8', '#38bdf8', '#38bdf8'];
  const rows = params.standings.slice(0, 5);
  rows.forEach((entry, idx) => {
    const ry = 246 + idx * 62;
    ctx.fillStyle = idx === 0 ? 'rgba(255, 212, 59, 0.16)' : 'rgba(5, 16, 40, 0.78)';
    roundRect(ctx, 54, ry, 636, 52, 12);
    ctx.fill();
    ctx.strokeStyle = rankColors[idx] ?? '#38bdf8';
    ctx.lineWidth = idx < 3 ? 2.5 : 1.5;
    ctx.stroke();

    ctx.fillStyle = rankColors[idx] ?? '#38bdf8';
    ctx.font = 'italic 900 26px system-ui, sans-serif';
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'left';
    ctx.fillText(`${idx + 1}${ordinalSuffix(idx + 1)}`, 74, ry + 26);

    ctx.fillStyle = '#f8fafc';
    ctx.font = '800 23px system-ui, sans-serif';
    ctx.fillText(entry.handle.slice(0, 22), 146, ry + 26);

    ctx.textAlign = 'right';
    ctx.fillStyle = '#34d399';
    ctx.font = '900 22px monospace';
    ctx.fillText(`${entry.points} PTS · ${entry.wins}W`, 672, ry + 26);
  });

  const trackImg = await loadImageFromDataUrl(renderTrackThumbnail(params.lastTrack));
  drawPreviewFrame(ctx, 730, 140, 416, 260, trackImg, params.lastTrack.name);

  ctx.textAlign = 'left';
  ctx.textBaseline = 'top';
  ctx.fillStyle = '#cbd5e1';
  ctx.font = '700 22px system-ui, -apple-system, sans-serif';
  ctx.fillText('ZERO-SERVER WEBRTC · JOIN NEXT RACE', 54, 560);

  return canvasToJpegBytes(canvas, 0.88);
}

/**
 * Render a 1200×630 Track Forge Community Blueprint Receipt Card as JPEG bytes for Bluesky embeds.
 */
export async function renderTrackForgeCard(params: {
  track: TrackDefinition;
  authorHandle?: string;
}): Promise<Uint8Array | undefined> {
  if (typeof document === 'undefined') return undefined;
  const canvas = document.createElement('canvas');
  canvas.width = CARD_W;
  canvas.height = CARD_H;
  const ctx = canvas.getContext('2d');
  if (!ctx) return undefined;

  drawCardBackdrop(ctx, 'TRACK FORGE CIRCUIT', '#38bdf8');

  ctx.textAlign = 'left';
  ctx.textBaseline = 'top';
  ctx.fillStyle = '#f8fafc';
  ctx.font = 'italic 900 48px system-ui, -apple-system, sans-serif';
  ctx.fillText(truncateLabel(params.track.name, 22).toUpperCase(), 54, 144);

  const author = params.authorHandle
    ? `FORGED BY @${params.authorHandle.replace(/^@/, '')}`
    : 'COMMUNITY CIRCUIT';
  ctx.fillStyle = '#7dd3fc';
  ctx.font = '800 24px system-ui, -apple-system, sans-serif';
  ctx.fillText(author, 54, 206);

  ctx.fillStyle = '#e2e8f0';
  ctx.font = '600 22px system-ui, -apple-system, sans-serif';
  ctx.fillText(truncateLabel(params.track.tagline, 46), 54, 250);

  // Surface + Stunt chips
  const chips = [
    SURFACE_META[params.track.surface].shortLabel,
    ...collectStuntBadges(params.track),
  ];
  let cx = 54;
  let cy = 320;
  for (const label of chips) {
    ctx.font = '900 18px system-ui, sans-serif';
    const cw = ctx.measureText(label).width + 32;
    if (cx + cw > 680) {
      cx = 54;
      cy += 48;
    }
    ctx.fillStyle = 'rgba(0, 229, 255, 0.16)';
    roundRect(ctx, cx, cy, cw, 38, 19);
    ctx.fill();
    ctx.strokeStyle = '#38bdf8';
    ctx.lineWidth = 2;
    ctx.stroke();
    ctx.fillStyle = '#e0f2fe';
    ctx.textBaseline = 'middle';
    ctx.fillText(label, cx + 16, cy + 19);
    cx += cw + 12;
  }

  ctx.textBaseline = 'top';
  ctx.fillStyle = '#ffd43b';
  ctx.font = '900 24px monospace';
  ctx.fillText(`GOLD PAR: ${formatLapTime(params.track.parTimesMs.gold)}`, 54, 466);

  ctx.fillStyle = '#cbd5e1';
  ctx.font = '700 22px system-ui, -apple-system, sans-serif';
  ctx.fillText('CLICK TO RACE THIS CUSTOM TRACK IN-BROWSER', 54, 558);

  const trackImg = await loadImageFromDataUrl(renderTrackThumbnail(params.track));
  drawPreviewFrame(ctx, 710, 120, 436, 330, trackImg, params.track.name);

  return canvasToJpegBytes(canvas, 0.88);
}
