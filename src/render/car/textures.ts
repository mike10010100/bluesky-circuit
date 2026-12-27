import * as THREE from 'three';
import type { NumberPlateStyle } from './types';

// Cached Procedural Textures (NEVER disposed by Material.dispose()!)
let sharedShadowTexture: THREE.CanvasTexture | null = null;
let sharedHeadlightBeamTexture: THREE.CanvasTexture | null = null;
const numberPlateTextureCache = new Map<string, THREE.CanvasTexture>();

export function getContactShadowTexture(): THREE.CanvasTexture {
  if (sharedShadowTexture) return sharedShadowTexture;
  const c = document.createElement('canvas');
  c.width = 128;
  c.height = 128;
  const ctx = c.getContext('2d');
  if (ctx) {
    const grad = ctx.createRadialGradient(64, 64, 16, 64, 64, 61);
    grad.addColorStop(0.0, 'rgba(4, 7, 18, 0.84)');
    grad.addColorStop(0.55, 'rgba(6, 10, 24, 0.52)');
    grad.addColorStop(0.84, 'rgba(8, 14, 30, 0.16)');
    grad.addColorStop(1.0, 'rgba(8, 14, 30, 0.0)');
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, 128, 128);
  }
  sharedShadowTexture = new THREE.CanvasTexture(c);
  return sharedShadowTexture;
}

export function getHeadlightBeamTexture(): THREE.CanvasTexture {
  if (sharedHeadlightBeamTexture) return sharedHeadlightBeamTexture;
  const c = document.createElement('canvas');
  c.width = 4;
  c.height = 64;
  const ctx = c.getContext('2d');
  if (ctx) {
    // Top of canvas (v = 1) = cone apex at headlight lens; bottom (v = 0) = far open mouth
    const grad = ctx.createLinearGradient(0, 0, 0, 64);
    grad.addColorStop(0.0, 'rgba(255, 255, 255, 0.95)');
    grad.addColorStop(0.28, 'rgba(255, 255, 255, 0.45)');
    grad.addColorStop(0.7, 'rgba(255, 255, 255, 0.12)');
    grad.addColorStop(1.0, 'rgba(255, 255, 255, 0.0)');
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, 4, 64);
  }
  sharedHeadlightBeamTexture = new THREE.CanvasTexture(c);
  return sharedHeadlightBeamTexture;
}

export function getNumberPlateTexture(
  raceNumber: number,
  style: NumberPlateStyle,
): THREE.CanvasTexture {
  const cleanNum = Math.max(0, Math.min(999, Math.floor(raceNumber)));
  const label = String(cleanNum);
  const key = `${style}:${label}`;
  const cached = numberPlateTextureCache.get(key);
  if (cached) return cached;

  const c = document.createElement('canvas');
  c.width = 64;
  c.height = 64;
  const ctx = c.getContext('2d');
  if (ctx) {
    ctx.clearRect(0, 0, 64, 64);
    if (style === 'roundel') {
      ctx.beginPath();
      ctx.arc(32, 32, 29, 0, Math.PI * 2);
      ctx.fillStyle = '#f8f8f2';
      ctx.fill();
      ctx.lineWidth = 3.5;
      ctx.strokeStyle = '#121622';
      ctx.stroke();
    } else {
      const rx = 5;
      const ry = 8;
      const rw = 54;
      const rh = 48;
      ctx.fillStyle = '#f8f9fc';
      ctx.fillRect(rx, ry, rw, rh);
      ctx.fillStyle = '#141a29';
      ctx.fillRect(rx, ry, rw, 9);
      ctx.lineWidth = 3;
      ctx.strokeStyle = '#121622';
      ctx.strokeRect(rx, ry, rw, rh);
    }

    ctx.fillStyle = '#0e1320';
    const fontSize = label.length >= 3 ? 23 : label.length === 2 ? 30 : 36;
    ctx.font = `italic 900 ${fontSize}px "Arial Black", Impact, sans-serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    const textY = style === 'roundel' ? 34 : 37;
    ctx.fillText(label, 31, textY);
  }

  const tex = new THREE.CanvasTexture(c);
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.generateMipmaps = true;
  numberPlateTextureCache.set(key, tex);
  return tex;
}
