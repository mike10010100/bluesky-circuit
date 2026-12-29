import * as THREE from 'three';
import { TRACK_THEMES } from '../content/tracks';
import type { TrackSpline } from '../sim/spline';
import { trackHasStuntFeatures } from '../sim/stuntFeatures';
import type { TrackThemeId, TrackThemePalette } from '../sim/types';
import { createRoadShaderMaterial, createSkyDomeMaterial } from './shaders';
import type { StuntSceneController } from './stuntMesh';
import { buildFantasyScenery, buildNeoTokyoScenery } from './track/sceneryCyber';
import {
  buildAlpineScenery,
  buildCoastalScenery,
  buildEuropeScenery,
} from './track/sceneryDaylight';
import {
  buildAmericanaScenery,
  buildFrostScenery,
  buildOutbackScenery,
} from './track/sceneryFrontier';
import { buildRoadRibbonGeometry, buildTrackSurroundings } from './track/trackGeometry';
import {
  buildGrandstandsAndCrowds,
  buildPitRepairStrip,
  buildSignageAndBrakingBoards,
  buildSponsorArches,
  buildStartGantry,
} from './track/trackRaceProps';
import { buildGroundAndHorizon } from './track/trackTerrain';
import {
  createTrackRng,
  type AnimatedProp,
  type Disposable,
  type SceneryContext,
  type TerrainField,
} from './track/trackUtils';

export interface BuiltTrackScene {
  group: THREE.Group;
  skyMesh: THREE.Mesh;
  skyMaterial: THREE.ShaderMaterial;
  startLightMats: THREE.ShaderMaterial[];
  animatedProps: AnimatedProp[];
  stuntController?: StuntSceneController;
  dispose: () => void;
}

const SCENERY_BUILDERS: Record<TrackThemeId, (sctx: SceneryContext) => void> = {
  coastal: buildCoastalScenery,
  alpine: buildAlpineScenery,
  neotokyo: buildNeoTokyoScenery,
  europe: buildEuropeScenery,
  americana: buildAmericanaScenery,
  outback: buildOutbackScenery,
  frost: buildFrostScenery,
  fantasy: buildFantasyScenery,
};

function encodeRoadSurfaceConfig(spline: TrackSpline): {
  mode: 0 | 1 | 2 | 3;
  zone0: [number, number, number];
  zone1: [number, number, number];
} {
  const surfMode: 0 | 1 | 2 | 3 =
    spline.def.surface === 'gravel'
      ? 1
      : spline.def.surface === 'ice'
        ? 2
        : spline.def.surface === 'mixed'
          ? 3
          : 0;
  const encodeZone = (idx: number): [number, number, number] => {
    const z = spline.def.surfaceZones?.[idx];
    if (!z) return [-1, -1, 0];
    return [z.startFrac, z.endFrac, z.surface === 'gravel' ? 1 : z.surface === 'ice' ? 2 : 0];
  };
  return {
    mode: surfMode,
    zone0: encodeZone(0),
    zone1: encodeZone(1),
  };
}

function buildThemedScenery(
  group: THREE.Group,
  spline: TrackSpline,
  theme: TrackThemePalette,
  terrain: TerrainField,
  occupiedArchS: number[],
  disposables: Disposable[],
  animatedProps: AnimatedProp[],
): void {
  const sc: SceneryContext = {
    group,
    spline,
    theme,
    terrain,
    occupiedArchS,
    disposables,
    animatedProps,
    rng: createTrackRng(spline.def.seed * 7919),
    dummy: new THREE.Object3D(),
    colorTmp: new THREE.Color(),
    waterY: theme.waterY ?? -8,
  };
  SCENERY_BUILDERS[theme.id](sc);
}

/**
 * Build the complete 3D environment for a TrackSpline using merged ribbon meshes,
 * sculpted track-hugging terrain, animated water, race-day atmosphere, and
 * THREE.InstancedMesh scenery props while staying lean (~36-48 draw calls per track).
 */
export async function buildTrackScene(
  spline: TrackSpline,
  options?: { showPitStrip?: boolean },
): Promise<BuiltTrackScene> {
  const theme = TRACK_THEMES[spline.def.theme];
  const group = new THREE.Group();
  const disposables: Disposable[] = [];
  const animatedProps: AnimatedProp[] = [];

  // 1. Procedural Blue-Sky Dome
  const skyGeo = new THREE.SphereGeometry(2400, 28, 18);
  const skyMaterial = createSkyDomeMaterial(theme);
  const skyMesh = new THREE.Mesh(skyGeo, skyMaterial);
  group.add(skyMesh);
  disposables.push(skyGeo, skyMaterial);

  // 2. Road + Integrated Curbs Ribbon (with curvature-driven apex racing line + surface zones)
  const roadGeo = buildRoadRibbonGeometry(spline);
  const roadMat = createRoadShaderMaterial(
    theme,
    spline.totalLength,
    encodeRoadSurfaceConfig(spline),
  );
  const roadMesh = new THREE.Mesh(roadGeo, roadMat);
  roadMesh.renderOrder = -2;
  group.add(roadMesh);
  disposables.push(roadGeo, roadMat);

  // 3. Verge / Grass Shoulder + Upgraded Armco Steel Barriers + Night Neon Strips + Bridge Apron
  buildTrackSurroundings(group, spline, theme, disposables);

  // 4. Sculpted 72x72 Track-Hugging Terrain + Animated Shimmering Water + Layered Horizon + Viaduct Piers
  const terrain = buildGroundAndHorizon(group, spline, theme, disposables, animatedProps);

  // 5. Iconic Start/Finish Gantry with 5 Live Countdown Lights
  const occupiedArchS: number[] = [0];
  if (theme.id === 'americana') {
    occupiedArchS.push(spline.totalLength * 0.48);
  }
  const startLightMats = buildStartGantry(group, spline, theme, terrain, disposables);

  // 6. Race-Day Atmosphere: Start/Finish Grandstands + Animated Cheering Crowds
  buildGrandstandsAndCrowds(group, spline, theme, terrain, disposables, animatedProps);

  // 7. 150m/100m/50m Braking Distance Marker Boards + Upgraded Corner Chevrons
  buildSignageAndBrakingBoards(group, spline, theme, terrain, disposables);

  // 8. Overhead Trackside Sponsor / Theme Arches
  buildSponsorArches(group, spline, theme, terrain, occupiedArchS, disposables);

  // 9. Theme-Specific Instanced Architectural & Natural Scenery (All 8 Themes)
  buildThemedScenery(group, spline, theme, terrain, occupiedArchS, disposables, animatedProps);

  // 9b. Glowing Neon-Emerald Drive-Through Pit Repair Strip (only when Arcade Damage is enabled!)
  if (options?.showPitStrip) {
    buildPitRepairStrip(group, spline, theme, disposables, animatedProps);
  }

  // 10. Hyper Stunt Cup 3D Set-Pieces (lazy-loaded chunk only when track has stunt features!)
  let stuntController: StuntSceneController | undefined;
  if (trackHasStuntFeatures(spline.def)) {
    const { buildStuntTrackVisuals } = await import('./stuntMesh');
    stuntController = buildStuntTrackVisuals(group, spline, theme, disposables);
  }

  return {
    group,
    skyMesh,
    skyMaterial,
    startLightMats,
    animatedProps,
    stuntController,
    dispose: () => {
      for (const d of disposables) d.dispose();
    },
  };
}
