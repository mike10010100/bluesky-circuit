import { TRACK_THEMES } from '../content/tracks/themes';
import { TrackSpline } from '../sim/spline';
import { isFracInRange } from '../sim/stuntFeatures';
import { getActiveSurfaceAtS } from '../sim/surface';
import type { ActiveSurfaceKind, TrackDefinition, TrackThemePalette } from '../sim/types';

export interface TrackPreviewStats {
  lengthMeters: number;
  elevationGainMeters: number;
  maxCurvature: number;
}

const THUMB_W = 560; // 2x Retina for 280x158 (16:9) card preview frame
const THUMB_H = 316;

const thumbCache = new Map<string, string>();
const statsCache = new Map<string, TrackPreviewStats>();

interface ProjectedSample {
  sx: number;
  sy: number;
  shadowY: number;
  depth: number;
  elevationNorm: number;
  yRel: number;
  curvature: number;
  surface: ActiveSurfaceKind;
  tx: number; // unit screen tangent x
  ty: number; // unit screen tangent y
  nx: number; // unit screen normal x
  ny: number; // unit screen normal y
}

function mixHex(hexA: string, hexB: string, t: number): string {
  const parse = (h: string): [number, number, number] => {
    const clean = h.replace('#', '');
    const n = parseInt(clean.length === 3 ? clean.replace(/(.)/g, '$1$1') : clean, 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  };
  const [r1, g1, b1] = parse(hexA);
  const [r2, g2, b2] = parse(hexB);
  const k = Math.max(0, Math.min(1, t));
  const r = Math.round(r1 + (r2 - r1) * k);
  const g = Math.round(g1 + (g2 - g1) * k);
  const b = Math.round(b1 + (b2 - b1) * k);
  return `rgb(${r}, ${g}, ${b})`;
}

function drawThemeBackdrop(
  ctx: CanvasRenderingContext2D,
  theme: TrackThemePalette,
  trackSeed: number,
  w: number,
  h: number,
): void {
  const horizonY = Math.round(h * 0.34);

  // 1. Sky gradient (top -> horizon)
  const skyGrad = ctx.createLinearGradient(0, 0, 0, horizonY + 18);
  skyGrad.addColorStop(0, theme.skyZenith);
  skyGrad.addColorStop(0.58, theme.skyMid);
  skyGrad.addColorStop(1, theme.skyHorizon);
  ctx.fillStyle = skyGrad;
  ctx.fillRect(0, 0, w, horizonY + 18);

  // 2. Stars / Aurora Borealis / Sun disc depending on theme
  if (theme.isNight) {
    ctx.fillStyle = 'rgba(255, 255, 255, 0.55)';
    for (let i = 0; i < 28; i++) {
      const hash = Math.sin((i + 1) * 127.1 + trackSeed * 19.3) * 43758.5453;
      const fx = hash - Math.floor(hash);
      const hash2 = Math.sin((i + 1) * 269.5 + trackSeed * 7.7) * 43758.5453;
      const fy = hash2 - Math.floor(hash2);
      const sz = i % 5 === 0 ? 2.1 : 1.3;
      ctx.fillRect(fx * w, fy * (horizonY * 0.85), sz, sz);
    }
  } else {
    const sunX = w * (0.5 + theme.sunDirection.x * 0.38);
    const sunY = horizonY * (0.82 - theme.sunDirection.y * 0.52);
    const sunGlow = ctx.createRadialGradient(sunX, sunY, 4, sunX, sunY, 72);
    sunGlow.addColorStop(0, theme.sunColor);
    sunGlow.addColorStop(0.32, `${theme.sunColor}88`);
    sunGlow.addColorStop(1, 'rgba(255, 255, 255, 0)');
    ctx.fillStyle = sunGlow;
    ctx.beginPath();
    ctx.arc(sunX, sunY, 72, 0, Math.PI * 2);
    ctx.fill();
  }

  if (theme.hasAurora) {
    const colA = theme.id === 'fantasy' ? 'rgba(255, 0, 127, 0.34)' : 'rgba(0, 255, 170, 0.34)';
    const colB = theme.id === 'fantasy' ? 'rgba(0, 245, 212, 0.28)' : 'rgba(56, 189, 248, 0.26)';
    for (let band = 0; band < 2; band++) {
      ctx.save();
      ctx.beginPath();
      const baseY = horizonY * (0.34 + band * 0.22);
      ctx.moveTo(0, baseY);
      for (let x = 0; x <= w; x += 28) {
        const wave = Math.sin(x * 0.015 + trackSeed * 0.7 + band * 2.1) * 14;
        ctx.lineTo(x, baseY + wave);
      }
      ctx.lineTo(w, baseY + 34);
      ctx.lineTo(0, baseY + 34);
      ctx.closePath();
      const aGrad = ctx.createLinearGradient(0, baseY - 12, 0, baseY + 34);
      aGrad.addColorStop(0, 'rgba(0,0,0,0)');
      aGrad.addColorStop(0.45, band === 0 ? colA : colB);
      aGrad.addColorStop(1, 'rgba(0,0,0,0)');
      ctx.fillStyle = aGrad;
      ctx.fill();
      ctx.restore();
    }
  }

  // 3. Low-poly distant horizon ridge / skyline silhouette
  ctx.beginPath();
  ctx.moveTo(0, horizonY + 6);
  const steps = theme.id === 'neotokyo' ? 24 : 16;
  for (let i = 0; i <= steps; i++) {
    const x = (i / steps) * w;
    const hHash = Math.abs(Math.sin(i * 1.9 + trackSeed * 0.61) * Math.cos(i * 0.73 + trackSeed * 0.29));
    const ridgeH =
      theme.id === 'alpine' || theme.id === 'frost'
        ? 12 + hHash * 32
        : theme.id === 'neotokyo'
          ? 8 + Math.round(hHash * 4) * 7
          : theme.id === 'outback' || theme.id === 'americana'
            ? 8 + hHash * 20
            : 6 + hHash * 16;
    if (theme.id === 'neotokyo' && i > 0) {
      const prevX = ((i - 1) / steps) * w;
      ctx.lineTo(prevX, horizonY - ridgeH);
      ctx.lineTo(x, horizonY - ridgeH);
    } else {
      ctx.lineTo(x, horizonY - ridgeH);
    }
  }
  ctx.lineTo(w, horizonY + 12);
  ctx.closePath();
  ctx.fillStyle = theme.isNight
    ? mixHex(theme.skyMid, '#050918', 0.48)
    : mixHex(theme.groundAccent, theme.skyHorizon, 0.38);
  ctx.fill();

  // 4. Lower diorama terrain / water stage gradient
  const baseGround = theme.waterColor ?? theme.groundColor;
  const groundDark = mixHex(baseGround, '#061124', theme.isNight ? 0.55 : 0.44);
  const groundMid = mixHex(theme.groundColor, '#09152b', theme.isNight ? 0.45 : 0.36);
  const floorGrad = ctx.createLinearGradient(0, horizonY - 2, 0, h);
  floorGrad.addColorStop(0, mixHex(theme.skyHorizon, baseGround, 0.55));
  floorGrad.addColorStop(0.16, groundMid);
  floorGrad.addColorStop(1, groundDark);
  ctx.fillStyle = floorGrad;
  ctx.fillRect(0, horizonY, w, h - horizonY);

  // Subtle terrain contour / retro perspective grid lines so 3D track elevation stands out
  ctx.save();
  ctx.strokeStyle = theme.isNight ? 'rgba(56, 189, 248, 0.14)' : 'rgba(255, 255, 255, 0.09)';
  ctx.lineWidth = 1;
  for (let row = 1; row <= 5; row++) {
    const t = row / 5;
    const y = horizonY + Math.pow(t, 1.45) * (h - horizonY);
    ctx.beginPath();
    ctx.moveTo(0, y);
    ctx.lineTo(w, y);
    ctx.stroke();
  }
  for (let col = -4; col <= 4; col++) {
    const topX = w * 0.5 + col * (w * 0.09);
    const botX = w * 0.5 + col * (w * 0.24);
    ctx.beginPath();
    ctx.moveTo(topX, horizonY);
    ctx.lineTo(botX, h);
    ctx.stroke();
  }
  ctx.restore();

  // Vignette darkening around bottom/edges for high text/pill readability
  const vig = ctx.createLinearGradient(0, 0, 0, h);
  vig.addColorStop(0, 'rgba(3, 9, 22, 0.34)');
  vig.addColorStop(0.24, 'rgba(3, 9, 22, 0.02)');
  vig.addColorStop(0.75, 'rgba(3, 9, 22, 0.12)');
  vig.addColorStop(1, 'rgba(3, 9, 22, 0.68)');
  ctx.fillStyle = vig;
  ctx.fillRect(0, 0, w, h);
}

function surfaceColors(
  surface: ActiveSurfaceKind,
  theme: TrackThemePalette,
): { road: string; border: string; stripe: string } {
  if (surface === 'gravel') {
    return {
      road: '#b96c34',
      border: '#6b3716',
      stripe: '#f7d6a8',
    };
  }
  if (surface === 'ice') {
    return {
      road: '#7cdbf5',
      border: '#1d6b8f',
      stripe: '#ffffff',
    };
  }
  return {
    road: mixHex(theme.asphaltColor, '#1f2636', theme.isNight ? 0.18 : 0.22),
    border: theme.isNight ? '#0a0f1f' : '#1b2335',
    stripe: theme.asphaltLineColor,
  };
}

/**
 * Compute & cache circuit telemetry stats (length, elevation gain, max curvature) from TrackSpline.
 */
export function getTrackPreviewStats(track: TrackDefinition): TrackPreviewStats {
  const existing = statsCache.get(track.id);
  if (existing) return existing;
  const spline = new TrackSpline(track);
  let minY = Infinity;
  let maxY = -Infinity;
  let maxCurv = 0;
  const count = 180;
  for (let i = 0; i < count; i++) {
    const sample = spline.sampleAtS((i / count) * spline.totalLength);
    if (sample.pos.y < minY) minY = sample.pos.y;
    if (sample.pos.y > maxY) maxY = sample.pos.y;
    const c = Math.abs(sample.curvature);
    if (c > maxCurv) maxCurv = c;
  }
  const stats: TrackPreviewStats = {
    lengthMeters: Math.round(spline.totalLength),
    elevationGainMeters: Math.max(0, Math.round(maxY - minY)),
    maxCurvature: maxCurv,
  };
  statsCache.set(track.id, stats);
  return stats;
}

export function getCachedTrackThumbnail(trackId: string): string | undefined {
  return thumbCache.get(trackId);
}

/**
 * Render a supersampled 2x Retina 3D-tilted diorama preview of any circuit:
 * - Theme-accurate sky, horizon ridge, aurora/sun & terrain/water stage
 * - Depth-sorted (painter's order) 3D track ribbon with elevation drop shadows & overpass pillars
 * - Surface-zone road shading (Asphalt / Gravel / Ice + live transitions on Mixed Rally stages)
 * - Apex corner curbs, checkered start/finish gate + direction arrow & bottom elevation sparkline
 */
export function renderTrackThumbnail(track: TrackDefinition): string {
  const cached = thumbCache.get(track.id);
  if (cached) return cached;
  if (typeof document === 'undefined') return '';

  const canvas = document.createElement('canvas');
  canvas.width = THUMB_W;
  canvas.height = THUMB_H;
  const ctx = canvas.getContext('2d');
  if (!ctx) return '';

  const theme = TRACK_THEMES[track.theme];
  drawThemeBackdrop(ctx, theme, track.seed, THUMB_W, THUMB_H);

  // Sample spline around the closed loop
  const spline = new TrackSpline(track);
  const N = 220;
  const rawPts: Array<{
    x: number;
    y: number;
    z: number;
    curvature: number;
    surface: ActiveSurfaceKind;
  }> = [];

  let minX = Infinity;
  let maxX = -Infinity;
  let minZ = Infinity;
  let maxZ = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  let maxCurv = 0;

  for (let i = 0; i < N; i++) {
    const s = (i / N) * spline.totalLength;
    const sample = spline.sampleAtS(s);
    const surface = getActiveSurfaceAtS(track, s, spline.totalLength);
    const { x, y, z } = sample.pos;
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (z < minZ) minZ = z;
    if (z > maxZ) maxZ = z;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
    const c = Math.abs(sample.curvature);
    if (c > maxCurv) maxCurv = c;
    rawPts.push({ x, y, z, curvature: sample.curvature, surface });
  }

  statsCache.set(track.id, {
    lengthMeters: Math.round(spline.totalLength),
    elevationGainMeters: Math.max(0, Math.round(maxY - minY)),
    maxCurvature: maxCurv,
  });

  // Auto-orient horizontally so the track's longest horizontal span fills the 16:9 card cleanly
  const cx = (minX + maxX) * 0.5;
  const cz = (minZ + maxZ) * 0.5;
  const spanX = Math.max(1, maxX - minX);
  const spanZ = Math.max(1, maxZ - minZ);
  const swapAxes = spanZ > spanX * 1.12;
  // Slight isometric yaw (14 deg) gives natural 3D depth even on perfectly axis-aligned ovals
  const yaw = swapAxes ? Math.PI * 0.5 + 0.22 : 0.22;
  const cosY = Math.cos(yaw);
  const sinY = Math.sin(yaw);
  const pitchTilt = 0.62; // foreshorten Z for crisp aerial isometric perspective
  const elevSpan = Math.max(1, maxY - minY);

  // Rotate into camera-aligned horizontal plane and find projected bounds
  const rotated = rawPts.map((p) => {
    const dx = p.x - cx;
    const dz = p.z - cz;
    const rx = dx * cosY - dz * sinY;
    const rz = dx * sinY + dz * cosY;
    return { rx, rz, yRel: p.y - minY, curvature: p.curvature, surface: p.surface };
  });

  let pMinX = Infinity;
  let pMaxX = -Infinity;
  let pMinY = Infinity;
  let pMaxY = -Infinity;
  const elevLiftPerMeter = elevSpan > 2 ? Math.min(2.2, 46 / elevSpan) : 0;

  for (const r of rotated) {
    const syBase = r.rz * pitchTilt;
    const syTop = syBase - r.yRel * elevLiftPerMeter;
    if (r.rx < pMinX) pMinX = r.rx;
    if (r.rx > pMaxX) pMaxX = r.rx;
    if (syTop < pMinY) pMinY = syTop;
    if (syBase > pMaxY) pMaxY = syBase;
  }

  // Fit inside safe preview stage (leaving breathing room for top overlay pills & bottom elevation sparkline)
  const padLeft = 42;
  const padRight = 42;
  const padTop = 78;
  const padBottom = 46;
  const availW = THUMB_W - padLeft - padRight;
  const availH = THUMB_H - padTop - padBottom;
  const scale = Math.min(availW / Math.max(1, pMaxX - pMinX), availH / Math.max(1, pMaxY - pMinY));
  const offsetX = padLeft + (availW - (pMaxX - pMinX) * scale) * 0.5 - pMinX * scale;
  const offsetY = padTop + (availH - (pMaxY - pMinY) * scale) * 0.5 - pMinY * scale;

  const projected: ProjectedSample[] = rotated.map((r) => {
    const sx = r.rx * scale + offsetX;
    const shadowY = r.rz * pitchTilt * scale + offsetY;
    const liftPx = r.yRel * elevLiftPerMeter * scale * 0.85 + (r.yRel > 0.5 ? Math.min(26, (r.yRel / elevSpan) * 26) : 0);
    const sy = shadowY - liftPx;
    return {
      sx,
      sy,
      shadowY,
      // Painter's depth: farther back (smaller rz) draws first, higher elevation draws over lower crossings
      depth: r.rz * 0.55 + r.yRel * 4.5,
      elevationNorm: elevSpan > 1 ? r.yRel / elevSpan : 0,
      yRel: r.yRel,
      curvature: r.curvature,
      surface: r.surface,
      tx: 1,
      ty: 0,
      nx: 0,
      ny: 1,
    };
  });

  for (let i = 0; i < N; i++) {
    const prev = projected[(i - 1 + N) % N];
    const next = projected[(i + 1) % N];
    const dx = next.sx - prev.sx;
    const dy = next.sy - prev.sy;
    const len = Math.hypot(dx, dy) || 1;
    projected[i].tx = dx / len;
    projected[i].ty = dy / len;
    projected[i].nx = -dy / len;
    projected[i].ny = dx / len;
  }

  // Pass 1: Soft ground drop shadow under the entire circuit loop
  ctx.save();
  ctx.beginPath();
  for (let i = 0; i < N; i++) {
    const p = projected[i];
    if (i === 0) ctx.moveTo(p.sx, p.shadowY + 6);
    else ctx.lineTo(p.sx, p.shadowY + 6);
  }
  ctx.closePath();
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';
  ctx.strokeStyle = 'rgba(2, 6, 18, 0.44)';
  ctx.lineWidth = 24;
  ctx.stroke();
  ctx.restore();

  // Pass 2: Subtle viaduct pillars beneath elevated bridge decks (highlights Figure-8 & mountain passes!)
  if (elevSpan > 4) {
    ctx.save();
    ctx.strokeStyle = theme.isNight ? 'rgba(125, 211, 252, 0.34)' : 'rgba(226, 232, 240, 0.42)';
    ctx.lineWidth = 2.5;
    for (let i = 0; i < N; i += 6) {
      const p = projected[i];
      const drop = p.shadowY - p.sy;
      if (drop > 9) {
        ctx.beginPath();
        ctx.moveTo(p.sx, p.sy + 5);
        ctx.lineTo(p.sx, p.shadowY + 3);
        ctx.stroke();
      }
    }
    ctx.restore();
  }

  // Pass 3: Depth-sorted seamless 3D trapezoid ribbon quads (back-to-front + low-to-high so overpasses cleanly cross over!)
  const segIndices = Array.from({ length: N }, (_, i) => i).sort((a, b) => {
    const da = (projected[a].depth + projected[(a + 1) % N].depth) * 0.5;
    const db = (projected[b].depth + projected[(b + 1) % N].depth) * 0.5;
    return da - db;
  });

  const halfRoadW = 9.0;
  const deckDrop = 5.0;
  for (const idx of segIndices) {
    const a = projected[idx];
    const b = projected[(idx + 1) % N];
    const colors = surfaceColors(a.surface, theme);

    // Slight overlap along tangent (0.75px) prevents hairline anti-aliasing seams between adjacent quads
    const ax = a.sx - a.tx * 0.75;
    const ay = a.sy - a.ty * 0.75;
    const bx = b.sx + b.tx * 0.75;
    const by = b.sy + b.ty * 0.75;

    const aLx = ax + a.nx * halfRoadW;
    const aLy = ay + a.ny * halfRoadW;
    const aRx = ax - a.nx * halfRoadW;
    const aRy = ay - a.ny * halfRoadW;
    const bLx = bx + b.nx * halfRoadW;
    const bLy = by + b.ny * halfRoadW;
    const bRx = bx - b.nx * halfRoadW;
    const bRy = by - b.ny * halfRoadW;

    ctx.save();

    // 3D embankment / bridge deck thickness underside (clean shaded slab below the deck)
    ctx.beginPath();
    ctx.moveTo(aLx, aLy);
    ctx.lineTo(bLx, bLy);
    ctx.lineTo(bLx, bLy + deckDrop);
    ctx.lineTo(bRx, bRy + deckDrop);
    ctx.lineTo(aRx, aRy + deckDrop);
    ctx.lineTo(aRx, aRy);
    ctx.closePath();
    ctx.fillStyle = colors.border;
    ctx.fill();

    // Seamless active surface deck quad (Asphalt / Gravel / Ice) — zero ribbed rings!
    ctx.beginPath();
    ctx.moveTo(aLx, aLy);
    ctx.lineTo(bLx, bLy);
    ctx.lineTo(bRx, bRy);
    ctx.lineTo(aRx, aRy);
    ctx.closePath();
    ctx.fillStyle = colors.road;
    ctx.fill();

    // Crisp outer side-edge rails along ONLY left & right edges (never across the tarmac)
    ctx.strokeStyle = colors.border;
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    ctx.moveTo(aLx, aLy);
    ctx.lineTo(bLx, bLy);
    ctx.moveTo(aRx, aRy);
    ctx.lineTo(bRx, bRy);
    ctx.stroke();

    // Subtle sunlit top-edge shoulder highlight on asphalt/ice for crisp 3D read
    ctx.strokeStyle =
      a.surface === 'ice'
        ? 'rgba(255, 255, 255, 0.45)'
        : a.surface === 'gravel'
          ? 'rgba(254, 215, 170, 0.35)'
          : 'rgba(226, 232, 240, 0.28)';
    ctx.lineWidth = 1.1;
    ctx.beginPath();
    ctx.moveTo(ax + a.nx * (halfRoadW - 1.2), ay + a.ny * (halfRoadW - 1.2));
    ctx.lineTo(bx + b.nx * (halfRoadW - 1.2), by + b.ny * (halfRoadW - 1.2));
    ctx.stroke();

    // Apex corner curbs on tight bends
    const curv = Math.abs(a.curvature);
    if (curv > 0.011) {
      const curbSide = a.curvature > 0 ? 1 : -1;
      const oxA = a.nx * curbSide * (halfRoadW + 0.4);
      const oyA = a.ny * curbSide * (halfRoadW + 0.4);
      const oxB = b.nx * curbSide * (halfRoadW + 0.4);
      const oyB = b.ny * curbSide * (halfRoadW + 0.4);
      ctx.beginPath();
      ctx.moveTo(ax + oxA, ay + oyA);
      ctx.lineTo(bx + oxB, by + oyB);
      ctx.strokeStyle = idx % 2 === 0 ? theme.curbPrimary : theme.curbSecondary;
      ctx.lineWidth = 3.2;
      ctx.stroke();
    }

    // Crisp dashed racing centerline (every other segment)
    if (idx % 2 === 0) {
      ctx.beginPath();
      ctx.moveTo(a.sx, a.sy);
      ctx.lineTo(b.sx, b.sy);
      ctx.strokeStyle = a.surface === 'asphalt' ? `${colors.stripe}cc` : `${colors.stripe}88`;
      ctx.lineWidth = 1.7;
      ctx.stroke();
    }
    ctx.restore();
  }

  // Pass 3b: Hyper Stunt Cup visual markers (360° loops, cyan boost pads, orange ramps/gaps, tunnels & splits!)
  if (spline.hasStuntFeatures) {
    const sf = track.stuntFeatures;
    ctx.save();
    for (let i = 0; i < N; i++) {
      const frac = i / N;
      const a = projected[i];
      const b = projected[(i + 1) % N];
      const smp = spline.sampleAtS(frac * spline.totalLength);
      if (smp.isLoop) {
        ctx.strokeStyle = '#ff2a85';
        ctx.lineWidth = 4.2;
        ctx.beginPath();
        ctx.moveTo(a.sx, a.sy);
        ctx.lineTo(b.sx, b.sy);
        ctx.stroke();
      }
      if (sf?.tunnels?.some((t) => isFracInRange(frac, t.startFrac, t.endFrac))) {
        ctx.strokeStyle = 'rgba(0, 245, 255, 0.55)';
        ctx.lineWidth = 14;
        ctx.beginPath();
        ctx.moveTo(a.sx, a.sy);
        ctx.lineTo(b.sx, b.sy);
        ctx.stroke();
      }
      if (sf?.boostPads?.some((p) => isFracInRange(frac, p.startFrac, p.endFrac))) {
        ctx.strokeStyle = '#00f5ff';
        ctx.lineWidth = 5.5;
        ctx.beginPath();
        ctx.moveTo(a.sx, a.sy);
        ctx.lineTo(b.sx, b.sy);
        ctx.stroke();
      }
      if (sf?.ramps?.some((r) => isFracInRange(frac, r.startFrac, r.endFrac))) {
        ctx.strokeStyle = '#ff9f1c';
        ctx.lineWidth = 6.0;
        ctx.beginPath();
        ctx.moveTo(a.sx, a.sy);
        ctx.lineTo(b.sx, b.sy);
        ctx.stroke();
      }
      if (sf?.drawbridges?.some((db) => isFracInRange(frac, db.startFrac, db.endFrac))) {
        ctx.strokeStyle = '#ffea00';
        ctx.lineWidth = 6.5;
        ctx.beginPath();
        ctx.moveTo(a.sx, a.sy);
        ctx.lineTo(b.sx, b.sy);
        ctx.stroke();
      }
      if (sf?.splitDividers?.some((d) => isFracInRange(frac, d.startFrac, d.endFrac))) {
        ctx.strokeStyle = '#f97316';
        ctx.lineWidth = 2.6;
        ctx.beginPath();
        ctx.moveTo(a.sx, a.sy);
        ctx.lineTo(b.sx, b.sy);
        ctx.stroke();
      }
    }
    ctx.restore();
  }

  // Pass 4: Checkered Start/Finish line + glowing forward direction chevron at s = 0
  const start = projected[0];
  ctx.save();
  ctx.translate(start.sx, start.sy);
  ctx.rotate(Math.atan2(start.ty, start.tx));
  // Checkered 2x4 start bar
  const sq = 4.2;
  for (let row = 0; row < 2; row++) {
    for (let col = -2; col < 2; col++) {
      ctx.fillStyle = (row + col + 4) % 2 === 0 ? '#ffffff' : '#0f172a';
      ctx.fillRect(-sq + row * sq, col * sq, sq, sq);
    }
  }
  // Forward direction chevron right ahead of the line
  ctx.beginPath();
  ctx.moveTo(15, 0);
  ctx.lineTo(8, -6);
  ctx.lineTo(10.5, 0);
  ctx.lineTo(8, 6);
  ctx.closePath();
  ctx.fillStyle = '#38bdf8';
  ctx.strokeStyle = '#031226';
  ctx.lineWidth = 1.6;
  ctx.stroke();
  ctx.fill();
  ctx.restore();

  // Pass 5: Subtle bottom elevation profile sparkline along the footer
  const sparkX = 16;
  const sparkW = THUMB_W - 32;
  const sparkBaseY = THUMB_H - 12;
  const sparkH = 18;
  ctx.save();
  ctx.beginPath();
  ctx.moveTo(sparkX, sparkBaseY);
  for (let i = 0; i < N; i++) {
    const px = sparkX + (i / (N - 1)) * sparkW;
    const py = sparkBaseY - 2 - projected[i].elevationNorm * (sparkH - 4);
    ctx.lineTo(px, py);
  }
  ctx.lineTo(sparkX + sparkW, sparkBaseY);
  ctx.closePath();
  const sparkGrad = ctx.createLinearGradient(0, sparkBaseY - sparkH, 0, sparkBaseY);
  sparkGrad.addColorStop(0, 'rgba(56, 189, 248, 0.32)');
  sparkGrad.addColorStop(1, 'rgba(56, 189, 248, 0.03)');
  ctx.fillStyle = sparkGrad;
  ctx.fill();

  ctx.beginPath();
  for (let i = 0; i < N; i++) {
    const px = sparkX + (i / (N - 1)) * sparkW;
    const py = sparkBaseY - 2 - projected[i].elevationNorm * (sparkH - 4);
    if (i === 0) ctx.moveTo(px, py);
    else ctx.lineTo(px, py);
  }
  ctx.strokeStyle = 'rgba(125, 211, 252, 0.72)';
  ctx.lineWidth = 1.6;
  ctx.stroke();
  ctx.restore();

  const dataUrl = canvas.toDataURL('image/png');
  thumbCache.set(track.id, dataUrl);
  return dataUrl;
}
