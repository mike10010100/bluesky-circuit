import * as THREE from 'three';
import type { CameraMode, SplitScreenLayout } from '../sim/types';

export interface SplitViewport {
  slot: number;
  /** WebGL bottom-left pixel coordinates */
  x: number;
  y: number;
  w: number;
  h: number;
  /** CSS percentage coordinates for matching HUD pane overlay */
  cssLeftPct: number;
  cssTopPct: number;
  cssWidthPct: number;
  cssHeightPct: number;
}

export interface PlayerCameraRigState {
  camera: THREE.PerspectiveCamera;
  camSmoothFwd: THREE.Vector3;
  camSmoothUp: THREE.Vector3;
  camSmoothBackDist: number;
  camSmoothLatShift: number;
  camInitialized: boolean;
}

export function createPlayerCameraState(): PlayerCameraRigState {
  return {
    camera: new THREE.PerspectiveCamera(62, 16 / 9, 0.2, 3200),
    camSmoothFwd: new THREE.Vector3(0, 0, -1),
    camSmoothUp: new THREE.Vector3(0, 1, 0),
    camSmoothBackDist: 8.4,
    camSmoothLatShift: 0,
    camInitialized: false,
  };
}

/**
 * Compute exact WebGL scissor/viewport rectangles AND matching CSS overlay percentages
 * for 1P full-screen, 2P horizontal/vertical split-screen, or 4P quad split-screen.
 */
export function computeSplitViewports(
  humanCount: number,
  layout: SplitScreenLayout,
  pixelWidth: number,
  pixelHeight: number,
): SplitViewport[] {
  const W = Math.max(1, Math.floor(pixelWidth));
  const H = Math.max(1, Math.floor(pixelHeight));

  if (humanCount <= 1) {
    return [
      {
        slot: 0,
        x: 0,
        y: 0,
        w: W,
        h: H,
        cssLeftPct: 0,
        cssTopPct: 0,
        cssWidthPct: 100,
        cssHeightPct: 100,
      },
    ];
  }

  if (humanCount === 2 && layout === '2p-vertical') {
    const halfW = Math.floor(W / 2);
    return [
      {
        slot: 0,
        x: 0,
        y: 0,
        w: halfW,
        h: H,
        cssLeftPct: 0,
        cssTopPct: 0,
        cssWidthPct: 50,
        cssHeightPct: 100,
      },
      {
        slot: 1,
        x: halfW,
        y: 0,
        w: W - halfW,
        h: H,
        cssLeftPct: 50,
        cssTopPct: 0,
        cssWidthPct: 50,
        cssHeightPct: 100,
      },
    ];
  }

  if (humanCount === 2) {
    // 2P Horizontal: P1 top half (WebGL y = halfH..H), P2 bottom half (WebGL y = 0..halfH)
    const halfH = Math.floor(H / 2);
    return [
      {
        slot: 0,
        x: 0,
        y: halfH,
        w: W,
        h: H - halfH,
        cssLeftPct: 0,
        cssTopPct: 0,
        cssWidthPct: 100,
        cssHeightPct: 50,
      },
      {
        slot: 1,
        x: 0,
        y: 0,
        w: W,
        h: halfH,
        cssLeftPct: 0,
        cssTopPct: 50,
        cssWidthPct: 100,
        cssHeightPct: 50,
      },
    ];
  }

  // 3P or 4P Quad split-screen (2x2 grid: P1 top-left, P2 top-right, P3 bottom-left, P4 bottom-right)
  const halfW = Math.floor(W / 2);
  const halfH = Math.floor(H / 2);
  const allQuad: SplitViewport[] = [
    {
      slot: 0,
      x: 0,
      y: halfH,
      w: halfW,
      h: H - halfH,
      cssLeftPct: 0,
      cssTopPct: 0,
      cssWidthPct: 50,
      cssHeightPct: 50,
    },
    {
      slot: 1,
      x: halfW,
      y: halfH,
      w: W - halfW,
      h: H - halfH,
      cssLeftPct: 50,
      cssTopPct: 0,
      cssWidthPct: 50,
      cssHeightPct: 50,
    },
    {
      slot: 2,
      x: 0,
      y: 0,
      w: halfW,
      h: halfH,
      cssLeftPct: 0,
      cssTopPct: 50,
      cssWidthPct: 50,
      cssHeightPct: 50,
    },
    {
      slot: 3,
      x: halfW,
      y: 0,
      w: W - halfW,
      h: halfH,
      cssLeftPct: 50,
      cssTopPct: 50,
      cssWidthPct: 50,
      cssHeightPct: 50,
    },
  ];
  return allQuad.slice(0, Math.min(4, humanCount));
}

export function getPlayerCameraMode(
  modes: CameraMode[],
  slot: number,
  fallback: CameraMode,
): CameraMode {
  return modes[slot] ?? fallback;
}
