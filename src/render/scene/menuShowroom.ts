import * as THREE from 'three';
import { TRACK_THEMES } from '../../content/tracks';
import type { CarSpec, TrackDefinition, TrackThemePalette } from '../../sim/types';
import { buildCarRigVisualKey } from '../../storage/racerProfile';
import { buildCarVisualRig, type CarVisualRig } from '../carMesh';
import {
  createArcadeFacetMaterial,
  createBuildingWindowMaterial,
  createSkyDomeMaterial,
  createWaterShaderMaterial,
} from '../shaders';
import { disposeMeshSubtree } from './carThumbStudio';

interface MenuDioramaContext {
  theme: TrackThemePalette;
  g: THREE.Group;
  disp: Array<{ dispose: () => void }>;
  rng: () => number;
  backAz: number;
  addGeo: <T extends THREE.BufferGeometry>(geo: T) => T;
  addMat: <T extends THREE.Material>(mat: T) => T;
  placeArc: (angOffset: number, radius: number, y: number) => [number, number, number];
}

const SHOWROOM_ACCENTS: Record<TrackThemePalette['id'], [string, string]> = {
  coastal: ['#00e5ff', '#ffd43b'],
  alpine: ['#38bdf8', '#f8fafc'],
  neotokyo: ['#00f5ff', '#ff2a85'],
  europe: ['#ffd166', '#4cc9f0'],
  americana: ['#ffbe0b', '#ff595e'],
  outback: ['#ff9f1c', '#ffe66d'],
  frost: ['#72efdd', '#56cfe1'],
  fantasy: ['#00f5d4', '#ff007f'],
};

/**
 * Deterministic xorshift32 PRNG for showroom diorama backdrop placement (reproducible across reloads).
 */
function createShowroomRng(seed: number): () => number {
  let state = seed | 0 || 0x9e3779b9;
  return () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) / 0x100000000;
  };
}

/**
 * Generate a crisp circular checkered racing-trim texture for the showroom turntable deck.
 */
function createCheckeredTrimTexture(): THREE.CanvasTexture {
  const c = document.createElement('canvas');
  c.width = 128;
  c.height = 64;
  const ctx = c.getContext('2d');
  if (ctx) {
    ctx.fillStyle = '#0c1222';
    ctx.fillRect(0, 0, 128, 64);
    ctx.fillStyle = '#38bdf8';
    ctx.fillRect(0, 0, 128, 6);
    ctx.fillRect(0, 58, 128, 6);
    for (let row = 0; row < 2; row++) {
      for (let col = 0; col < 4; col++) {
        ctx.fillStyle = (row + col) % 2 === 0 ? '#f8fafc' : '#11182c';
        ctx.fillRect(col * 32, 8 + row * 24, 32, 24);
      }
    }
  }
  const tex = new THREE.CanvasTexture(c);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 4;
  return tex;
}

/**
 * Build a flat ring geometry with true polar UVs so radial racing checker stripes wrap seamlessly.
 */
function createPolarRingGeometry(
  innerRadius: number,
  outerRadius: number,
  thetaSegments: number,
  uRepeats: number,
): THREE.BufferGeometry {
  const geo = new THREE.RingGeometry(innerRadius, outerRadius, thetaSegments, 1);
  const uv = geo.getAttribute('uv') as THREE.BufferAttribute;
  const ringVerts = thetaSegments + 1;
  for (let i = 0; i < uv.count; i++) {
    const ringIdx = Math.floor(i / ringVerts);
    const segIdx = i % ringVerts;
    uv.setXY(i, (segIdx / thetaSegments) * uRepeats, ringIdx);
  }
  uv.needsUpdate = true;
  geo.rotateX(-Math.PI / 2);
  return geo;
}

/**
 * Sync shared lighting uniforms on any createArcadeFacetMaterial instance when theme switches.
 */
function syncFacetMaterialTheme(mat: THREE.ShaderMaterial, theme: TrackThemePalette): void {
  const u = mat.uniforms;
  if (!u.uSunDir) return;
  u.uSunDir.value.set(theme.sunDirection.x, theme.sunDirection.y, theme.sunDirection.z).normalize();
  u.uSunColor.value.set(theme.sunColor);
  u.uSkyColor.value.set(theme.ambientSky);
  u.uGroundColor.value.set(theme.ambientGround);
  u.uFogColor.value.set(theme.fogColor);
  u.uFogDensity.value = theme.fogDensity;
  u.uIsNight.value = theme.isNight ? 1.0 : 0.0;
}

function syncSkyThemeUniforms(skyMat: THREE.ShaderMaterial, theme: TrackThemePalette): void {
  const u = skyMat.uniforms;
  u.uZenith.value.set(theme.skyZenith);
  u.uMid.value.set(theme.skyMid);
  u.uHorizon.value.set(theme.skyHorizon);
  u.uSunColor.value.set(theme.sunColor);
  u.uSunDir.value.set(theme.sunDirection.x, theme.sunDirection.y, theme.sunDirection.z).normalize();
  u.uIsNight.value = theme.isNight ? 1.0 : 0.0;
  u.uAurora.value = theme.hasAurora ? 1.0 : 0.0;
  u.uAuroraColorA.value.set(theme.id === 'fantasy' ? '#ff007f' : '#00ffaa');
  u.uAuroraColorB.value.set(theme.id === 'fantasy' ? '#00f5d4' : '#38bdf8');
}

/**
 * Live 3D Arcade Showroom Diorama (Menu Scene) with theme-matched 360-degree scenic backdrops,
 * rotating hero turntable pedestal, perimeter spotlight bollards, and gentle camera breathing.
 */
export class MenuShowroomScene {
  private scene = new THREE.Scene();
  private camera = new THREE.PerspectiveCamera(46, 16 / 9, 0.2, 1200);
  private turntable = new THREE.Group();
  private carMount = new THREE.Group();
  private dioramaGroup = new THREE.Group();
  private dioramaDisposables: Array<{ dispose: () => void }> = [];
  private animatedUpdaters: Array<(t: number) => void> = [];
  private skyMat: THREE.ShaderMaterial | null = null;
  private waterMat: THREE.ShaderMaterial | null = null;
  private podiumFacetMats: THREE.ShaderMaterial[] = [];
  private neonRingMat: THREE.MeshBasicMaterial | null = null;
  private innerRingMat: THREE.MeshBasicMaterial | null = null;
  private lampMats: THREE.MeshBasicMaterial[] = [];
  private beamMats: THREE.MeshBasicMaterial[] = [];
  private carRig: CarVisualRig | null = null;
  private carSpecId = '';
  private themeId = '';
  private themeIsNight = false;
  private instanceDummy = new THREE.Object3D();

  constructor() {
    this.initPedestalAndSky();
  }

  get isNightTheme(): boolean {
    return this.themeIsNight;
  }

  resizeAspect(aspect: number): void {
    this.camera.aspect = aspect;
    this.camera.updateProjectionMatrix();
  }

  private initPedestalAndSky(): void {
    const theme = TRACK_THEMES.coastal;
    const skyGeo = new THREE.SphereGeometry(900, 24, 16);
    this.skyMat = createSkyDomeMaterial(theme);
    this.scene.add(new THREE.Mesh(skyGeo, this.skyMat));

    const baseSkirtMat = createArcadeFacetMaterial(theme, {
      color: '#131d33',
      specStrength: 0.52,
      shininess: 46,
      rimStrength: 0.34,
      metallic: 0.45,
      clearcoat: 0.5,
      fogScale: 0.25,
    });
    const collarMat = createArcadeFacetMaterial(theme, {
      color: '#1f2e4f',
      specStrength: 0.62,
      shininess: 56,
      rimStrength: 0.38,
      metallic: 0.55,
      clearcoat: 0.65,
      fogScale: 0.25,
    });
    const deckMat = createArcadeFacetMaterial(theme, {
      color: '#192642',
      specStrength: 0.78,
      shininess: 72,
      rimStrength: 0.44,
      metallic: 0.68,
      clearcoat: 0.85,
      fogScale: 0.2,
    });
    const checkerMat = createArcadeFacetMaterial(theme, {
      color: '#ffffff',
      map: createCheckeredTrimTexture(),
      specStrength: 0.58,
      shininess: 52,
      rimStrength: 0.26,
      clearcoat: 0.65,
      fogScale: 0.2,
    });
    const bollardBodyMat = createArcadeFacetMaterial(theme, {
      color: '#1b2640',
      specStrength: 0.6,
      shininess: 48,
      rimStrength: 0.35,
      metallic: 0.6,
      clearcoat: 0.45,
      fogScale: 0.25,
    });
    this.podiumFacetMats.push(baseSkirtMat, collarMat, deckMat, checkerMat, bollardBodyMat);

    const skirtMesh = new THREE.Mesh(
      new THREE.CylinderGeometry(5.18, 5.95, 0.44, 32),
      baseSkirtMat,
    );
    skirtMesh.position.y = -0.34;
    this.scene.add(skirtMesh);

    const collarMesh = new THREE.Mesh(new THREE.CylinderGeometry(4.82, 5.12, 0.16, 32), collarMat);
    collarMesh.position.y = -0.09;
    this.scene.add(collarMesh);

    const outerRingGeo = new THREE.TorusGeometry(4.88, 0.085, 8, 48);
    outerRingGeo.rotateX(Math.PI / 2);
    this.neonRingMat = new THREE.MeshBasicMaterial({ color: '#00e5ff' });
    const outerRing = new THREE.Mesh(outerRingGeo, this.neonRingMat);
    outerRing.position.y = 0.01;
    this.scene.add(outerRing);

    const innerRingGeo = new THREE.TorusGeometry(3.46, 0.036, 6, 44);
    innerRingGeo.rotateX(Math.PI / 2);
    this.innerRingMat = new THREE.MeshBasicMaterial({ color: '#ffd43b' });
    const innerRing = new THREE.Mesh(innerRingGeo, this.innerRingMat);
    innerRing.position.y = 0.016;
    this.scene.add(innerRing);

    this.addSpotlightBollards(bollardBodyMat);

    const deckMesh = new THREE.Mesh(new THREE.CylinderGeometry(4.56, 4.74, 0.14, 32), deckMat);
    deckMesh.position.y = -0.07;
    this.turntable.add(deckMesh);

    const checkerRing = new THREE.Mesh(createPolarRingGeometry(4.04, 4.54, 64, 16), checkerMat);
    checkerRing.position.y = 0.008;
    this.turntable.add(checkerRing);

    const centerPadRing = new THREE.Mesh(createPolarRingGeometry(2.85, 2.96, 48, 1), collarMat);
    centerPadRing.position.y = 0.006;
    this.turntable.add(centerPadRing);

    this.turntable.add(this.carMount);
    this.scene.add(this.turntable);
    this.scene.add(this.dioramaGroup);

    this.camera.position.set(5.9, 2.65, 7.5);
    this.camera.lookAt(0.22, 0.28, 0);
  }

  private addSpotlightBollards(bollardBodyMat: THREE.ShaderMaterial): void {
    const bollardAngles = [0.14, 1.72, 3.29, 4.86];
    const pylonGeo = new THREE.CylinderGeometry(0.14, 0.22, 0.56, 8);
    const lensGeo = new THREE.BoxGeometry(0.32, 0.14, 0.12);
    const beamGeo = new THREE.ConeGeometry(1.15, 3.8, 10, 1, true);
    beamGeo.translate(0, -1.9, 0);
    beamGeo.rotateX(-Math.PI / 2);

    for (let i = 0; i < bollardAngles.length; i++) {
      const a = bollardAngles[i];
      const bollard = new THREE.Group();
      bollard.position.set(Math.cos(a) * 5.42, -0.08, Math.sin(a) * 5.42);
      bollard.lookAt(0, 0.45, 0);

      const post = new THREE.Mesh(pylonGeo, bollardBodyMat);
      post.position.y = 0.22;
      bollard.add(post);

      const lampMat = new THREE.MeshBasicMaterial({ color: i % 2 === 0 ? '#9cf4ff' : '#ffe899' });
      this.lampMats.push(lampMat);
      const lens = new THREE.Mesh(lensGeo, lampMat);
      lens.position.set(0, 0.46, 0.14);
      bollard.add(lens);

      const beamMat = new THREE.MeshBasicMaterial({
        color: i % 2 === 0 ? '#38bdf8' : '#ffd43b',
        transparent: true,
        opacity: 0.09,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
        side: THREE.DoubleSide,
      });
      this.beamMats.push(beamMat);
      const beam = new THREE.Mesh(beamGeo, beamMat);
      beam.position.set(0, 0.46, 0.2);
      bollard.add(beam);

      this.scene.add(bollard);
    }
  }

  private clearDiorama(): void {
    while (this.dioramaGroup.children.length > 0) {
      this.dioramaGroup.remove(this.dioramaGroup.children[0]);
    }
    for (const d of this.dioramaDisposables) {
      d.dispose();
    }
    this.dioramaDisposables = [];
    this.animatedUpdaters = [];
    this.waterMat = null;
  }

  private buildDiorama(theme: TrackThemePalette): void {
    this.clearDiorama();
    const g = this.dioramaGroup;
    const disp = this.dioramaDisposables;
    const rng = createShowroomRng(
      theme.id.split('').reduce((acc, ch) => acc * 31 + ch.charCodeAt(0), 17),
    );
    const backAz = Math.atan2(-7.5, -5.9);

    const addGeo = <T extends THREE.BufferGeometry>(geo: T): T => {
      disp.push(geo);
      return geo;
    };
    const addMat = <T extends THREE.Material>(mat: T): T => {
      disp.push(mat);
      return mat;
    };
    const placeArc = (angOffset: number, radius: number, y: number): [number, number, number] => {
      const a = backAz + angOffset;
      return [Math.cos(a) * radius, y, Math.sin(a) * radius];
    };

    const [neonA, neonB] = SHOWROOM_ACCENTS[theme.id];
    if (this.neonRingMat) this.neonRingMat.color.set(neonA);
    if (this.innerRingMat) this.innerRingMat.color.set(neonB);
    for (let i = 0; i < this.lampMats.length; i++) {
      this.lampMats[i].color.set(i % 2 === 0 ? neonA : neonB);
    }
    for (let i = 0; i < this.beamMats.length; i++) {
      this.beamMats[i].color.set(i % 2 === 0 ? neonA : neonB);
      this.beamMats[i].opacity = theme.isNight ? 0.14 : 0.065;
    }

    const dctx: MenuDioramaContext = { theme, g, disp, rng, backAz, addGeo, addMat, placeArc };
    this.buildDioramaFloor(dctx, neonA);

    switch (theme.id) {
      case 'coastal':
        this.buildCoastalDiorama(dctx);
        break;
      case 'alpine':
        this.buildAlpineDiorama(dctx);
        break;
      case 'neotokyo':
        this.buildNeoTokyoDiorama(dctx);
        break;
      case 'europe':
        this.buildEuropeDiorama(dctx);
        break;
      case 'americana':
      case 'outback':
        this.buildDesertDiorama(dctx);
        break;
      case 'frost':
        this.buildFrostDiorama(dctx);
        break;
      default:
        this.buildFantasyDiorama(dctx);
        break;
    }
  }

  private buildDioramaFloor(dctx: MenuDioramaContext, neonA: string): void {
    const { theme, g, backAz, addGeo, addMat } = dctx;
    const usesWater =
      theme.id === 'coastal' ||
      theme.id === 'neotokyo' ||
      theme.id === 'frost' ||
      theme.id === 'fantasy';

    if (usesWater) {
      const waterGeo = addGeo(new THREE.PlaneGeometry(760, 760));
      waterGeo.rotateX(-Math.PI / 2);
      this.waterMat = addMat(createWaterShaderMaterial(theme));
      const waterMesh = new THREE.Mesh(waterGeo, this.waterMat);
      waterMesh.position.y = -0.62;
      g.add(waterMesh);

      const pierMat = addMat(
        createArcadeFacetMaterial(theme, {
          color: theme.isNight ? '#1b2340' : '#dce6f2',
          specStrength: 0.45,
          rimStrength: 0.25,
          clearcoat: theme.isNight ? 0.65 : 0.25,
        }),
      );
      const pier = new THREE.Mesh(addGeo(new THREE.CylinderGeometry(7.8, 8.6, 0.36, 12)), pierMat);
      pier.position.y = -0.56;
      g.add(pier);

      const causeway = new THREE.Mesh(addGeo(new THREE.BoxGeometry(6.8, 0.28, 30)), pierMat);
      causeway.position.set(Math.cos(backAz) * 18, -0.58, Math.sin(backAz) * 18);
      causeway.rotation.y = -backAz + Math.PI / 2;
      g.add(causeway);

      const stripMat = addMat(new THREE.MeshBasicMaterial({ color: neonA }));
      const stripGeo = addGeo(new THREE.BoxGeometry(0.16, 0.08, 28));
      for (const side of [-1, 1]) {
        const s = new THREE.Mesh(stripGeo, stripMat);
        const perpX = -Math.sin(backAz) * side * 3.25;
        const perpZ = Math.cos(backAz) * side * 3.25;
        s.position.set(Math.cos(backAz) * 18 + perpX, -0.43, Math.sin(backAz) * 18 + perpZ);
        s.rotation.y = -backAz + Math.PI / 2;
        g.add(s);
      }
      return;
    }

    const groundGeo = addGeo(new THREE.PlaneGeometry(760, 760));
    groundGeo.rotateX(-Math.PI / 2);
    const groundMat = addMat(
      createArcadeFacetMaterial(theme, {
        color: theme.groundColor,
        specStrength: 0.14,
        rimStrength: 0.12,
      }),
    );
    const groundMesh = new THREE.Mesh(groundGeo, groundMat);
    groundMesh.position.y = -0.58;
    g.add(groundMesh);

    const apronMat = addMat(
      createArcadeFacetMaterial(theme, {
        color: theme.asphaltColor,
        specStrength: 0.32,
        rimStrength: 0.18,
        clearcoat: 0.2,
      }),
    );
    const plaza = new THREE.Mesh(addGeo(new THREE.CylinderGeometry(8.6, 9.2, 0.16, 24)), apronMat);
    plaza.position.y = -0.52;
    g.add(plaza);

    const curbMat = addMat(
      createArcadeFacetMaterial(theme, {
        color: theme.curbPrimary,
        specStrength: 0.2,
        rimStrength: 0.15,
      }),
    );
    const curbGeo = addGeo(new THREE.TorusGeometry(8.72, 0.16, 6, 36));
    curbGeo.rotateX(Math.PI / 2);
    const curb = new THREE.Mesh(curbGeo, curbMat);
    curb.position.y = -0.46;
    g.add(curb);

    const runway = new THREE.Mesh(addGeo(new THREE.BoxGeometry(7.2, 0.12, 42)), apronMat);
    runway.position.set(Math.cos(backAz) * 24, -0.52, Math.sin(backAz) * 24);
    runway.rotation.y = -backAz + Math.PI / 2;
    g.add(runway);
  }

  private addInstancedVillas(
    dctx: MenuDioramaContext,
    spots: Array<[number, number, number, number, number, string]>,
    windowColorA: string,
    windowColorB: string,
    floorHeight: number,
    windowSpacing: number,
    roofHex: string,
    roofHeightScale: number,
    roofWidthScale: number,
    yBaseOffset: number,
    roofYOffset: number,
  ): void {
    const { theme, g, disp, backAz, addGeo, addMat, placeArc } = dctx;
    const villaMat = addMat(
      createBuildingWindowMaterial(theme, {
        style: 'villa',
        windowColorA,
        windowColorB,
        floorHeight,
        windowSpacing,
      }),
    );
    const roofMat = addMat(
      createArcadeFacetMaterial(theme, { color: roofHex, specStrength: 0.2, rimStrength: 0.18 }),
    );
    const villaGeo = addGeo(new THREE.BoxGeometry(1, 1, 1));
    const roofGeo = addGeo(new THREE.ConeGeometry(0.78, 0.35, 4));
    roofGeo.rotateY(Math.PI / 4);

    const villaInst = new THREE.InstancedMesh(villaGeo, villaMat, spots.length);
    const col = new THREE.Color();
    for (let i = 0; i < spots.length; i++) {
      const [off, r, bw, bh, bd, hex] = spots[i];
      const [x, , z] = placeArc(off, r, 0);
      this.instanceDummy.position.set(x, bh * 0.5 - yBaseOffset, z);
      this.instanceDummy.rotation.set(0, -backAz - off, 0);
      this.instanceDummy.scale.set(bw, bh, bd);
      this.instanceDummy.updateMatrix();
      villaInst.setMatrixAt(i, this.instanceDummy.matrix);
      villaInst.setColorAt(i, col.set(hex));
      const rf = new THREE.Mesh(roofGeo, roofMat);
      rf.position.set(x, bh - 0.5 + bh * roofYOffset, z);
      rf.scale.set(bw * roofWidthScale, bh * roofHeightScale, bd * roofWidthScale);
      rf.rotation.y = -backAz - off;
      g.add(rf);
    }
    villaInst.instanceMatrix.needsUpdate = true;
    if (villaInst.instanceColor) villaInst.instanceColor.needsUpdate = true;
    disp.push(villaInst);
    g.add(villaInst);
  }

  private buildCoastalDiorama(dctx: MenuDioramaContext): void {
    const { theme, g, rng, backAz, addGeo, addMat, placeArc } = dctx;
    const cliffMat = addMat(
      createArcadeFacetMaterial(theme, { color: '#d89b62', specStrength: 0.16, rimStrength: 0.14 }),
    );
    const grassCapMat = addMat(
      createArcadeFacetMaterial(theme, { color: '#39b556', specStrength: 0.12, rimStrength: 0.16 }),
    );
    const cliffGeo = addGeo(new THREE.ConeGeometry(18, 22, 6));
    const capGeo = addGeo(new THREE.ConeGeometry(13, 6, 6));
    for (const off of [-1.25, -0.82, -0.35, 0.38, 0.85, 1.32, 2.2, -2.3]) {
      const dist = 76 + rng() * 38;
      const scX = 0.85 + rng() * 1.1;
      const scY = 0.75 + rng() * 1.25;
      const [x, , z] = placeArc(off, dist, 0);
      const cliff = new THREE.Mesh(cliffGeo, cliffMat);
      cliff.position.set(x, scY * 9.5 - 2.0, z);
      cliff.scale.set(scX, scY, scX * 0.8);
      cliff.rotation.y = rng() * Math.PI;
      g.add(cliff);

      const cap = new THREE.Mesh(capGeo, grassCapMat);
      cap.position.set(x, scY * 18.2 - 1.5, z);
      cap.scale.set(scX * 0.9, scY * 0.55, scX * 0.75);
      g.add(cap);
    }

    this.addInstancedVillas(
      dctx,
      [
        [-0.58, 38, 9, 10, 7, '#f8efe0'],
        [-0.42, 46, 11, 14, 8, '#f5d9b0'],
        [0.48, 40, 10, 12, 7.5, '#f6ebe0'],
        [0.64, 48, 8.5, 9, 7, '#f2cfa0'],
        [-0.95, 52, 12, 11, 8, '#fae8cc'],
      ],
      '#ffd98a',
      '#74c6f7',
      3.1,
      2.6,
      '#d95d39',
      0.6,
      1.04,
      0.6,
      0.12,
    );

    const trunkMat = addMat(
      createArcadeFacetMaterial(theme, { color: '#9c6638', specStrength: 0.12, rimStrength: 0.14 }),
    );
    const frondMat = addMat(
      createArcadeFacetMaterial(theme, {
        color: '#22c55e',
        specStrength: 0.25,
        rimStrength: 0.3,
        side: THREE.DoubleSide,
      }),
    );
    const trunkGeo = addGeo(new THREE.CylinderGeometry(0.16, 0.3, 7.2, 6));
    const frondGeo = addGeo(new THREE.ConeGeometry(0.72, 3.9, 4));
    frondGeo.rotateX(Math.PI * 0.44);
    frondGeo.translate(0, 0, 1.75);
    const palmSpots: Array<[number, number, number]> = [
      [-0.36, 28, 0.86],
      [-0.58, 34, 0.82],
      [-0.82, 31, 0.9],
      [0.34, 29, 0.84],
      [0.56, 35, 0.88],
      [0.8, 32, 0.8],
      [-0.18, 38, 0.92],
      [0.2, 39, 0.85],
    ];
    for (const [off, r, sc] of palmSpots) {
      const [x, , z] = placeArc(off, r, -0.58);
      const palm = new THREE.Group();
      palm.position.set(x, -0.58, z);
      palm.scale.setScalar(sc);
      const trunk = new THREE.Mesh(trunkGeo, trunkMat);
      trunk.position.y = 3.5;
      trunk.rotation.z = (off < 0 ? -1 : 1) * 0.14;
      palm.add(trunk);

      const crown = new THREE.Group();
      crown.position.set((off < 0 ? 1 : -1) * 0.48, 7.0, 0);
      for (let f = 0; f < 6; f++) {
        const frond = new THREE.Mesh(frondGeo, frondMat);
        frond.rotation.y = (f / 6) * Math.PI * 2 + off;
        frond.rotation.x = 0.18 + (f % 2) * 0.12;
        crown.add(frond);
      }
      palm.add(crown);
      g.add(palm);
    }

    const sailMat = addMat(
      createArcadeFacetMaterial(theme, { color: '#ffffff', specStrength: 0.35, rimStrength: 0.3 }),
    );
    const hullMat = addMat(
      createArcadeFacetMaterial(theme, { color: '#ef4444', specStrength: 0.4, rimStrength: 0.2 }),
    );
    const boat = new THREE.Group();
    const hull = new THREE.Mesh(addGeo(new THREE.BoxGeometry(1.6, 0.65, 4.4)), hullMat);
    hull.position.y = 0.15;
    const sail = new THREE.Mesh(addGeo(new THREE.ConeGeometry(1.8, 5.2, 3)), sailMat);
    sail.position.set(0, 3.0, 0);
    boat.add(hull, sail);
    const [bx, , bz] = placeArc(0.06, 46, -0.55);
    boat.position.set(bx, -0.55, bz);
    boat.rotation.y = backAz + Math.PI * 0.5;
    g.add(boat);
    this.animatedUpdaters.push((t) => {
      boat.position.y = -0.55 + Math.sin(t * 1.4) * 0.14;
      boat.rotation.z = Math.sin(t * 1.1) * 0.05;
    });
  }

  private buildAlpineDiorama(dctx: MenuDioramaContext): void {
    const { theme, g, rng, addGeo, addMat, placeArc } = dctx;
    const rockMat = addMat(
      createArcadeFacetMaterial(theme, { color: '#5c6e85', specStrength: 0.16, rimStrength: 0.22 }),
    );
    const snowMat = addMat(
      createArcadeFacetMaterial(theme, { color: '#f2f9ff', specStrength: 0.45, rimStrength: 0.35 }),
    );
    const peakGeo = addGeo(new THREE.ConeGeometry(22, 46, 5));
    const snowGeo = addGeo(new THREE.ConeGeometry(10.5, 22, 5));
    const peakOffsets = [-1.4, -0.95, -0.45, 0.02, 0.48, 0.98, 1.45, 2.35, -2.35];
    for (let i = 0; i < peakOffsets.length; i++) {
      const off = peakOffsets[i];
      const dist = 68 + (i % 3) * 24;
      const scX = 0.9 + rng() * 0.85;
      const scY = 0.85 + rng() * 1.05;
      const [x, , z] = placeArc(off, dist, 0);
      const peak = new THREE.Mesh(peakGeo, rockMat);
      peak.position.set(x, scY * 21 - 2, z);
      peak.scale.set(scX, scY, scX);
      peak.rotation.y = i * 0.9;
      g.add(peak);

      const cap = new THREE.Mesh(snowGeo, snowMat);
      cap.position.set(x, scY * 33 - 1.5, z);
      cap.scale.set(scX * 1.02, scY * 1.02, scX * 1.02);
      cap.rotation.y = i * 0.9;
      g.add(cap);
    }

    const pineTrunkMat = addMat(
      createArcadeFacetMaterial(theme, { color: '#5a3b28', specStrength: 0.08, rimStrength: 0.1 }),
    );
    const pineMatA = addMat(
      createArcadeFacetMaterial(theme, { color: '#1b6e42', specStrength: 0.15, rimStrength: 0.2 }),
    );
    const pineMatB = addMat(
      createArcadeFacetMaterial(theme, { color: '#248c52', specStrength: 0.15, rimStrength: 0.22 }),
    );
    const pTrunkGeo = addGeo(new THREE.CylinderGeometry(0.2, 0.32, 2.6, 5));
    const tier1Geo = addGeo(new THREE.ConeGeometry(2.1, 4.2, 6));
    const tier2Geo = addGeo(new THREE.ConeGeometry(1.55, 3.6, 6));
    const tier3Geo = addGeo(new THREE.ConeGeometry(1.0, 2.8, 6));
    for (let i = 0; i < 18; i++) {
      const off = -1.25 + (i / 17) * 2.5;
      if (Math.abs(off) < 0.16) continue;
      const r = 17 + rng() * 20;
      const sc = 0.85 + rng() * 0.7;
      const [x, , z] = placeArc(off, r, -0.56);
      const tree = new THREE.Group();
      tree.position.set(x, -0.56, z);
      tree.scale.setScalar(sc);
      const tr = new THREE.Mesh(pTrunkGeo, pineTrunkMat);
      tr.position.y = 1.2;
      const fMat = i % 2 === 0 ? pineMatA : pineMatB;
      const t1 = new THREE.Mesh(tier1Geo, fMat);
      t1.position.y = 3.6;
      const t2 = new THREE.Mesh(tier2Geo, fMat);
      t2.position.y = 5.6;
      const t3 = new THREE.Mesh(tier3Geo, fMat);
      t3.position.y = 7.3;
      tree.add(tr, t1, t2, t3);
      g.add(tree);
    }
  }

  private buildNeoTokyoDiorama(dctx: MenuDioramaContext): void {
    const { theme, g, disp, rng, backAz, addGeo, addMat, placeArc } = dctx;
    const towerMat = addMat(
      createBuildingWindowMaterial(theme, {
        style: 'neon-tower',
        windowColorA: '#00f5ff',
        windowColorB: '#ff47a3',
        floorHeight: 4.2,
        windowSpacing: 3.1,
      }),
    );
    const towerGeo = addGeo(new THREE.BoxGeometry(1, 1, 1));
    const beaconMatA = addMat(new THREE.MeshBasicMaterial({ color: '#ff2a85' }));
    const beaconMatB = addMat(new THREE.MeshBasicMaterial({ color: '#00f5ff' }));
    const beaconGeo = addGeo(new THREE.BoxGeometry(1.2, 0.5, 1.2));

    const towerCount = 20;
    const towerInst = new THREE.InstancedMesh(towerGeo, towerMat, towerCount);
    const towerPalette = ['#181f3d', '#1d254a', '#151936', '#24224f'];
    const col = new THREE.Color();

    for (let i = 0; i < towerCount; i++) {
      const off = -1.45 + (i / (towerCount - 1)) * 2.9;
      const dist = 42 + (i % 3) * 18 + rng() * 14;
      const bw = 6.5 + rng() * 8.5;
      const bh = 22 + rng() * 44;
      const bd = 6.5 + rng() * 8.0;
      const [x, , z] = placeArc(off, dist, 0);
      this.instanceDummy.position.set(x, bh * 0.5 - 1.0, z);
      this.instanceDummy.rotation.set(0, -backAz - off, 0);
      this.instanceDummy.scale.set(bw, bh, bd);
      this.instanceDummy.updateMatrix();
      towerInst.setMatrixAt(i, this.instanceDummy.matrix);
      towerInst.setColorAt(i, col.set(towerPalette[i % towerPalette.length]));

      const roof = new THREE.Mesh(beaconGeo, i % 2 === 0 ? beaconMatA : beaconMatB);
      roof.position.set(x, bh - 0.7, z);
      roof.scale.set(bw * 0.72, 1.1, bd * 0.72);
      roof.rotation.y = -backAz - off;
      g.add(roof);
    }
    towerInst.instanceMatrix.needsUpdate = true;
    if (towerInst.instanceColor) towerInst.instanceColor.needsUpdate = true;
    disp.push(towerInst);
    g.add(towerInst);

    const gantryFrameMat = addMat(
      createArcadeFacetMaterial(theme, {
        color: '#1b2240',
        metallic: 0.7,
        clearcoat: 0.6,
        specStrength: 0.6,
        rimStrength: 0.4,
      }),
    );
    const gantry = new THREE.Group();
    const [gx, , gz] = placeArc(0, 14.5, -0.58);
    gantry.position.set(gx, -0.58, gz);
    gantry.rotation.y = -backAz + Math.PI / 2;

    const pillarGeo = addGeo(new THREE.BoxGeometry(0.9, 8.8, 0.9));
    const pL = new THREE.Mesh(pillarGeo, gantryFrameMat);
    pL.position.set(-6.4, 4.4, 0);
    const pR = new THREE.Mesh(pillarGeo, gantryFrameMat);
    pR.position.set(6.4, 4.4, 0);
    const topBeam = new THREE.Mesh(addGeo(new THREE.BoxGeometry(14.2, 1.1, 1.1)), gantryFrameMat);
    topBeam.position.set(0, 8.6, 0);
    const neonBarTop = new THREE.Mesh(addGeo(new THREE.BoxGeometry(13.6, 0.24, 1.24)), beaconMatB);
    neonBarTop.position.set(0, 8.95, 0);
    const neonBarBot = new THREE.Mesh(addGeo(new THREE.BoxGeometry(12.2, 0.22, 1.24)), beaconMatA);
    neonBarBot.position.set(0, 8.15, 0);
    const neonVertL = new THREE.Mesh(addGeo(new THREE.BoxGeometry(0.18, 7.6, 1.02)), beaconMatA);
    neonVertL.position.set(-6.4, 4.2, 0);
    const neonVertR = new THREE.Mesh(addGeo(new THREE.BoxGeometry(0.18, 7.6, 1.02)), beaconMatB);
    neonVertR.position.set(6.4, 4.2, 0);

    gantry.add(pL, pR, topBeam, neonBarTop, neonBarBot, neonVertL, neonVertR);
    g.add(gantry);
  }

  private buildEuropeDiorama(dctx: MenuDioramaContext): void {
    const { theme, g, rng, backAz, addGeo, addMat, placeArc } = dctx;
    const stoneMat = addMat(
      createArcadeFacetMaterial(theme, { color: '#dfd3bc', specStrength: 0.18, rimStrength: 0.2 }),
    );
    const cypressMat = addMat(
      createArcadeFacetMaterial(theme, { color: '#225934', specStrength: 0.14, rimStrength: 0.2 }),
    );

    const aqGroup = new THREE.Group();
    const [ax, , az] = placeArc(0, 26, -0.58);
    aqGroup.position.set(ax, -0.58, az);
    aqGroup.rotation.y = -backAz + Math.PI / 2;
    const aqColGeo = addGeo(new THREE.BoxGeometry(1.4, 9.2, 1.6));
    for (let i = -3; i <= 3; i++) {
      const colMesh = new THREE.Mesh(aqColGeo, stoneMat);
      colMesh.position.set(i * 4.8, 4.6, 0);
      aqGroup.add(colMesh);
    }
    const aqDeck = new THREE.Mesh(addGeo(new THREE.BoxGeometry(33, 1.5, 2.0)), stoneMat);
    aqDeck.position.set(0, 9.6, 0);
    aqGroup.add(aqDeck);
    g.add(aqGroup);

    this.addInstancedVillas(
      dctx,
      [
        [-0.55, 36, 9, 8.5, 7, '#f2d9b1'],
        [-0.85, 44, 11, 10, 8, '#e8be8c'],
        [0.52, 38, 10, 9, 7.5, '#f5e2c4'],
        [0.88, 46, 12, 11, 8, '#e5b887'],
      ],
      '#ffd27f',
      '#7ab8e8',
      3.0,
      2.5,
      '#b9482e',
      0.55,
      1.06,
      0.55,
      0.14,
    );

    const cypGeo = addGeo(new THREE.ConeGeometry(1.05, 8.4, 6));
    for (let i = 0; i < 16; i++) {
      const off = -1.2 + (i / 15) * 2.4;
      if (Math.abs(off) < 0.22) continue;
      const r = 17 + rng() * 18;
      const [x, , z] = placeArc(off, r, -0.58);
      const c = new THREE.Mesh(cypGeo, cypressMat);
      const sc = 0.8 + rng() * 0.55;
      c.position.set(x, 4.0 * sc - 0.58, z);
      c.scale.set(sc * 0.85, sc, sc * 0.85);
      g.add(c);
    }
  }

  private buildDesertDiorama(dctx: MenuDioramaContext): void {
    const { theme, g, rng, backAz, addGeo, addMat, placeArc } = dctx;
    const mesaMatA = addMat(
      createArcadeFacetMaterial(theme, {
        color: theme.id === 'outback' ? '#c85528' : '#b84f2b',
        specStrength: 0.14,
        rimStrength: 0.22,
      }),
    );
    const mesaMatB = addMat(
      createArcadeFacetMaterial(theme, {
        color: theme.id === 'outback' ? '#e3843b' : '#d67c42',
        specStrength: 0.16,
        rimStrength: 0.24,
      }),
    );
    const mesaGeo = addGeo(new THREE.CylinderGeometry(11, 18, 22, 7));
    const mesaTopGeo = addGeo(new THREE.CylinderGeometry(9.2, 11.4, 6, 7));

    const mesaSpots = [-1.35, -0.82, -0.34, 0.28, 0.78, 1.32, 2.25, -2.25];
    for (let i = 0; i < mesaSpots.length; i++) {
      const off = mesaSpots[i];
      const dist = 54 + (i % 3) * 22 + rng() * 14;
      const scX = 0.8 + rng() * 1.1;
      const scY = 0.75 + rng() * 1.05;
      const [x, , z] = placeArc(off, dist, 0);
      const base = new THREE.Mesh(mesaGeo, i % 2 === 0 ? mesaMatA : mesaMatB);
      base.position.set(x, scY * 10 - 1, z);
      base.scale.set(scX, scY, scX * 0.85);
      base.rotation.y = i * 1.1;
      g.add(base);

      const cap = new THREE.Mesh(mesaTopGeo, mesaMatB);
      cap.position.set(x, scY * 22 - 1, z);
      cap.scale.set(scX, scY * 0.75, scX * 0.85);
      cap.rotation.y = i * 1.1;
      g.add(cap);
    }

    if (theme.id === 'outback') {
      const turbMat = addMat(
        createArcadeFacetMaterial(theme, {
          color: '#f8fafc',
          specStrength: 0.45,
          rimStrength: 0.32,
        }),
      );
      const mastGeo = addGeo(new THREE.CylinderGeometry(0.22, 0.45, 19, 6));
      const bladeGeo = addGeo(new THREE.BoxGeometry(0.32, 5.8, 0.12));
      bladeGeo.translate(0, 2.9, 0);
      const turbAngles = [-0.52, -0.14, 0.24, 0.62];
      for (let i = 0; i < turbAngles.length; i++) {
        const [x, , z] = placeArc(turbAngles[i], 36 + (i % 2) * 10, -0.58);
        const mast = new THREE.Mesh(mastGeo, turbMat);
        mast.position.set(x, 9.0, z);
        g.add(mast);

        const hub = new THREE.Group();
        hub.position.set(x, 18.2, z);
        hub.rotation.y = -backAz + Math.PI / 2;
        for (let b = 0; b < 3; b++) {
          const bl = new THREE.Mesh(bladeGeo, turbMat);
          bl.rotation.z = (b / 3) * Math.PI * 2;
          hub.add(bl);
        }
        g.add(hub);
        const phase = i * 1.3;
        this.animatedUpdaters.push((t) => {
          hub.rotation.z = t * 1.45 + phase;
        });
      }
      return;
    }

    const steelMat = addMat(
      createArcadeFacetMaterial(theme, { color: '#d62828', specStrength: 0.45, rimStrength: 0.35 }),
    );
    const towerGrp = new THREE.Group();
    const [tx, , tz] = placeArc(0.0, 32, -0.58);
    towerGrp.position.set(tx, -0.58, tz);
    towerGrp.rotation.y = -backAz + Math.PI / 2;
    const legGeo = addGeo(new THREE.BoxGeometry(1.1, 18, 1.1));
    const l1 = new THREE.Mesh(legGeo, steelMat);
    l1.position.set(-7.5, 9, 0);
    const l2 = new THREE.Mesh(legGeo, steelMat);
    l2.position.set(7.5, 9, 0);
    const bar1 = new THREE.Mesh(addGeo(new THREE.BoxGeometry(16, 1.0, 1.0)), steelMat);
    bar1.position.set(0, 11.5, 0);
    const bar2 = new THREE.Mesh(addGeo(new THREE.BoxGeometry(16, 1.1, 1.0)), steelMat);
    bar2.position.set(0, 16.5, 0);
    towerGrp.add(l1, l2, bar1, bar2);
    g.add(towerGrp);
  }

  private buildFrostDiorama(dctx: MenuDioramaContext): void {
    const { theme, g, rng, backAz, addGeo, addMat, placeArc } = dctx;
    const iceMatA = addMat(
      createArcadeFacetMaterial(theme, {
        color: '#7ee8fa',
        emissive: '#08324a',
        specStrength: 0.92,
        shininess: 84,
        rimStrength: 0.65,
        clearcoat: 0.9,
      }),
    );
    const iceMatB = addMat(
      createArcadeFacetMaterial(theme, {
        color: '#b8f3ff',
        emissive: '#0d445c',
        specStrength: 0.85,
        shininess: 72,
        rimStrength: 0.55,
        clearcoat: 0.8,
      }),
    );
    const spireGeo = addGeo(new THREE.ConeGeometry(5.5, 28, 5));
    const spireSpots = [-1.35, -0.92, -0.52, -0.18, 0.22, 0.58, 0.98, 1.38, 2.2, -2.2];
    for (let i = 0; i < spireSpots.length; i++) {
      const off = spireSpots[i];
      const dist = 34 + (i % 3) * 16 + rng() * 14;
      const scX = 0.75 + rng() * 1.1;
      const scY = 0.7 + rng() * 1.15;
      const [x, , z] = placeArc(off, dist, 0);
      const spire = new THREE.Mesh(spireGeo, i % 2 === 0 ? iceMatA : iceMatB);
      spire.position.set(x, scY * 12.5 - 1.5, z);
      spire.scale.set(scX, scY, scX);
      spire.rotation.z = (rng() - 0.5) * 0.22;
      spire.rotation.y = i * 0.8;
      g.add(spire);
    }

    const archMat = addMat(new THREE.MeshBasicMaterial({ color: '#72efdd' }));
    const arch = new THREE.Mesh(
      addGeo(new THREE.TorusGeometry(8.8, 0.18, 8, 36, Math.PI)),
      archMat,
    );
    const [ax, , az] = placeArc(0, 15.5, -0.58);
    arch.position.set(ax, -0.58, az);
    arch.rotation.y = -backAz + Math.PI / 2;
    g.add(arch);
  }

  private buildFantasyDiorama(dctx: MenuDioramaContext): void {
    const { theme, g, disp, rng, backAz, addGeo, addMat, placeArc } = dctx;
    const towerMat = addMat(
      createBuildingWindowMaterial(theme, {
        style: 'neon-tower',
        windowColorA: '#00f5d4',
        windowColorB: '#ffea00',
        floorHeight: 4.5,
        windowSpacing: 3.0,
      }),
    );
    const towerGeo = addGeo(new THREE.BoxGeometry(1, 1, 1));
    const fantasyTowers: Array<[number, number, number, number]> = [];
    for (let i = 0; i < 14; i++) {
      const off = -1.4 + (i / 13) * 2.8;
      if (Math.abs(off) < 0.2) continue;
      fantasyTowers.push([off, 44 + (i % 3) * 18, 5.5 + rng() * 6.5, 22 + rng() * 38]);
    }
    const towerInst = new THREE.InstancedMesh(towerGeo, towerMat, fantasyTowers.length);
    const fantasyCols = ['#26144a', '#311a63', '#1d103d'];
    const col = new THREE.Color();
    for (let i = 0; i < fantasyTowers.length; i++) {
      const [off, dist, bw, bh] = fantasyTowers[i];
      const [x, , z] = placeArc(off, dist, 0);
      this.instanceDummy.position.set(x, bh * 0.5 - 1.2, z);
      this.instanceDummy.rotation.set(0, -backAz - off, 0);
      this.instanceDummy.scale.set(bw, bh, bw);
      this.instanceDummy.updateMatrix();
      towerInst.setMatrixAt(i, this.instanceDummy.matrix);
      towerInst.setColorAt(i, col.set(fantasyCols[i % fantasyCols.length]));
    }
    towerInst.instanceMatrix.needsUpdate = true;
    if (towerInst.instanceColor) towerInst.instanceColor.needsUpdate = true;
    disp.push(towerInst);
    g.add(towerInst);

    const ringMatA = addMat(new THREE.MeshBasicMaterial({ color: '#00f5d4' }));
    const ringMatB = addMat(new THREE.MeshBasicMaterial({ color: '#ff007f' }));
    const ringMatC = addMat(new THREE.MeshBasicMaterial({ color: '#ffea00' }));

    const [cx, , cz] = placeArc(0, 26, 7.2);
    const cyberHub = new THREE.Group();
    cyberHub.position.set(cx, 7.2, cz);
    cyberHub.rotation.y = -backAz + Math.PI / 2;

    const r1 = new THREE.Mesh(addGeo(new THREE.TorusGeometry(11.5, 0.24, 8, 48)), ringMatA);
    const r2 = new THREE.Mesh(addGeo(new THREE.TorusGeometry(8.6, 0.2, 8, 44)), ringMatB);
    const r3 = new THREE.Mesh(addGeo(new THREE.TorusGeometry(14.5, 0.16, 6, 52)), ringMatC);
    r2.rotation.x = 0.35;
    r3.rotation.y = 0.45;
    cyberHub.add(r1, r2, r3);
    g.add(cyberHub);

    this.animatedUpdaters.push((t) => {
      r1.rotation.z = t * 0.35;
      r2.rotation.y = -t * 0.55;
      r2.rotation.x = 0.35 + Math.sin(t * 0.7) * 0.22;
      r3.rotation.x = t * 0.22;
    });
  }

  /**
   * Update the 3D showcase car & backdrop theme behind the main menu.
   */
  setShowcase(spec: CarSpec, track: TrackDefinition): void {
    const theme = TRACK_THEMES[track.theme];
    const themeChanged = this.themeId !== track.theme;
    if (themeChanged && this.skyMat) {
      this.themeId = track.theme;
      this.themeIsNight = theme.isNight;
      syncSkyThemeUniforms(this.skyMat, theme);
      for (const pMat of this.podiumFacetMats) {
        syncFacetMaterialTheme(pMat, theme);
      }
      this.buildDiorama(theme);
    }

    const visualKey = buildCarRigVisualKey(spec);
    if (this.carSpecId === visualKey && !themeChanged && this.carRig) return;

    this.carSpecId = visualKey;
    while (this.carMount.children.length > 0) {
      const prev = this.carMount.children[0];
      this.carMount.remove(prev);
      disposeMeshSubtree(prev);
    }
    this.carRig = buildCarVisualRig(
      spec.archetype,
      spec.primaryColor,
      spec.secondaryColor,
      spec.accentColor,
      theme,
      false,
      undefined,
      undefined,
      false,
      spec.number,
    );
    this.carMount.add(this.carRig.root);
  }

  private updateShowroomCamera(
    t: number,
    logicalW: number,
    logicalH: number,
    reducedMotion: boolean,
  ): void {
    const aspect = logicalW / Math.max(1, logicalH);
    const portraitPull = aspect < 1.1 ? (1.1 - aspect) * 4.0 : 0;
    const baseAngle = 0.904; // atan2(7.5, 5.9) hero front-right 3/4 view
    const baseDist = 9.45 + portraitPull;
    const angle = reducedMotion ? baseAngle : baseAngle + Math.sin(t * 0.35) * 0.14;
    const elev = reducedMotion ? 2.62 : 2.62 + Math.sin(t * 0.27 + 0.6) * 0.16;
    const dist = reducedMotion ? baseDist : baseDist + Math.cos(t * 0.31) * 0.24;
    this.camera.position.set(Math.cos(angle) * dist, elev, Math.sin(angle) * dist);
    this.camera.lookAt(0.22, 0.24, 0);
  }

  renderToTarget(
    t: number,
    logicalW: number,
    logicalH: number,
    reducedMotion: boolean,
    renderer: THREE.WebGLRenderer,
    target: THREE.WebGLRenderTarget,
  ): void {
    if (this.skyMat) this.skyMat.uniforms.uTime.value = t;
    if (this.waterMat) this.waterMat.uniforms.uTime.value = t;
    for (let i = 0; i < this.animatedUpdaters.length; i++) {
      this.animatedUpdaters[i](t);
    }

    this.turntable.rotation.y = reducedMotion ? 0.5 : t * 0.48;
    if (this.carRig) {
      const spin = reducedMotion ? 0 : -t * 4.5;
      for (const w of this.carRig.allWheelMeshes) {
        w.rotation.x = spin;
      }
    }

    this.updateShowroomCamera(t, logicalW, logicalH, reducedMotion);

    renderer.setScissorTest(false);
    renderer.setViewport(0, 0, logicalW, logicalH);
    renderer.setRenderTarget(target);
    renderer.clear(true, true, true);
    renderer.render(this.scene, this.camera);
  }
}
