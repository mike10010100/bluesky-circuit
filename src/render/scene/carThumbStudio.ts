import * as THREE from 'three';
import { TRACK_THEMES } from '../../content/tracks';
import type { CarClass, CarSpec, TrackThemePalette } from '../../sim/types';
import { buildCarRigVisualKey } from '../../storage/racerProfile';
import { buildCarVisualRig } from '../carMesh';
import { createArcadeFacetMaterial, createSkyDomeMaterial } from '../shaders';

const THUMB_W = 280;
const THUMB_H = 158;

const TIER_RING_HEX: Record<CarClass, string> = {
  D: '#34d399',
  C: '#38bdf8',
  B: '#c084fc',
  A: '#fb923c',
};

interface SavedPostUniforms {
  resX: number;
  resY: number;
  retro: number;
  speed: number;
  boost: number;
  diffuse: unknown;
  hasBloom: number;
  bloomStrength: number;
  bloomTex: unknown;
}

/**
 * Dispose all Mesh geometries and materials under an Object3D subtree
 * (preserves shared cached CanvasTextures since Material.dispose() never frees textures).
 */
export function disposeMeshSubtree(root: THREE.Object3D): void {
  root.traverse((obj) => {
    if (!(obj instanceof THREE.Mesh)) return;
    obj.geometry.dispose();
    if (Array.isArray(obj.material)) {
      for (const m of obj.material) m.dispose();
    } else {
      obj.material.dispose();
    }
  });
}

function savePostUniforms(postMaterial: THREE.ShaderMaterial): SavedPostUniforms {
  const u = postMaterial.uniforms;
  return {
    resX: u.uResolution.value.x as number,
    resY: u.uResolution.value.y as number,
    retro: u.uRetro.value as number,
    speed: u.uSpeedFactor.value as number,
    boost: u.uBoostFactor.value as number,
    diffuse: u.tDiffuse.value,
    hasBloom: u.uHasBloom.value as number,
    bloomStrength: u.uBloomStrength.value as number,
    bloomTex: u.tBloom.value,
  };
}

function restorePostUniforms(postMaterial: THREE.ShaderMaterial, saved: SavedPostUniforms): void {
  const u = postMaterial.uniforms;
  u.tDiffuse.value = saved.diffuse;
  u.tBloom.value = saved.bloomTex;
  u.uHasBloom.value = saved.hasBloom;
  u.uBloomStrength.value = saved.bloomStrength;
  u.uResolution.value.set(saved.resX, saved.resY);
  u.uRetro.value = saved.retro;
  u.uSpeedFactor.value = saved.speed;
  u.uBoostFactor.value = saved.boost;
}

function frameThumbnailCamera(exteriorGroup: THREE.Object3D, cam: THREE.PerspectiveCamera): void {
  const box = new THREE.Box3().setFromObject(exteriorGroup);
  const center = box.getCenter(new THREE.Vector3());
  const size = box.getSize(new THREE.Vector3());
  const yaw = 0.66; // front-right 3/4 hero angle
  const pitch = 0.26;
  const dir = new THREE.Vector3(
    Math.sin(yaw) * Math.cos(pitch),
    Math.sin(pitch),
    -Math.cos(yaw) * Math.cos(pitch),
  );
  const projHalfW = 0.5 * (size.x * Math.abs(Math.cos(yaw)) + size.z * Math.abs(Math.sin(yaw)));
  const projHalfH =
    0.5 *
    (size.y * Math.cos(pitch) +
      (size.x * Math.sin(yaw) + size.z * Math.cos(yaw)) * Math.sin(pitch) * 0.45);
  const vFov = THREE.MathUtils.degToRad(cam.fov);
  const hFov = 2 * Math.atan(Math.tan(vFov / 2) * cam.aspect);
  const dist =
    Math.max(projHalfH / Math.tan(vFov / 2), projHalfW / Math.tan(hFov / 2)) * 1.28 +
    Math.max(size.x, size.z) * 0.24;

  const lookAt = new THREE.Vector3(center.x, Math.max(0.46, center.y + 0.03), center.z + 0.04);
  cam.position.copy(lookAt).addScaledVector(dir, dist);
  cam.lookAt(lookAt);
}

/**
 * Lazy offscreen 3D showroom studio for Garage card thumbnails (reuses main WebGL context).
 */
export class CarThumbnailStudio {
  private cache = new Map<string, { key: string; url: string }>();
  private scene: THREE.Scene | null = null;
  private mount: THREE.Group | null = null;
  private ringMat: THREE.MeshBasicMaterial | null = null;
  private cam: THREE.PerspectiveCamera | null = null;
  private rawTarget: THREE.WebGLRenderTarget | null = null;
  private postTarget: THREE.WebGLRenderTarget | null = null;
  private pixelBuf: Uint8Array | null = null;
  private canvas: HTMLCanvasElement | null = null;
  private ctx: CanvasRenderingContext2D | null = null;
  private imgData: ImageData | null = null;
  private studioTheme: TrackThemePalette | null = null;

  getCached(carId: string, expectedSpec?: CarSpec): string | undefined {
    const entry = this.cache.get(carId);
    if (!entry) return undefined;
    if (expectedSpec && entry.key !== buildCarRigVisualKey(expectedSpec)) return undefined;
    return entry.url;
  }

  invalidate(carId?: string): void {
    if (carId) {
      this.cache.delete(carId);
    } else {
      this.cache.clear();
    }
  }

  clearCache(): void {
    this.cache.clear();
  }

  private ensureStudio(): boolean {
    if (this.scene) return true;
    const studioTheme: TrackThemePalette = {
      ...TRACK_THEMES.coastal,
      skyZenith: '#06112b',
      skyMid: '#0f2a5e',
      skyHorizon: '#2359ad',
      sunColor: '#fff7e6',
      sunDirection: { x: 0.68, y: 0.84, z: -0.54 },
      ambientSky: '#a8e4ff',
      ambientGround: '#1b3160',
      fogColor: '#0f2a5e',
      fogDensity: 0,
      isNight: false,
      hasAurora: false,
    };
    this.studioTheme = studioTheme;

    const scene = new THREE.Scene();
    const skyGeo = new THREE.SphereGeometry(80, 20, 12);
    scene.add(new THREE.Mesh(skyGeo, createSkyDomeMaterial(studioTheme)));

    const lowerPodium = new THREE.Mesh(
      new THREE.CylinderGeometry(3.75, 4.15, 0.22, 28),
      createArcadeFacetMaterial(studioTheme, {
        color: '#101c36',
        specStrength: 0.45,
        rimStrength: 0.3,
        metallic: 0.5,
        clearcoat: 0.55,
      }),
    );
    lowerPodium.position.y = -0.22;
    scene.add(lowerPodium);

    const podium = new THREE.Mesh(
      new THREE.CylinderGeometry(3.42, 3.64, 0.14, 28),
      createArcadeFacetMaterial(studioTheme, {
        color: '#192a4f',
        specStrength: 0.68,
        shininess: 64,
        rimStrength: 0.42,
        metallic: 0.65,
        clearcoat: 0.85,
      }),
    );
    podium.position.y = -0.07;
    scene.add(podium);

    const ringGeo = new THREE.TorusGeometry(3.52, 0.068, 8, 36);
    ringGeo.rotateX(Math.PI / 2);
    this.ringMat = new THREE.MeshBasicMaterial({ color: '#38bdf8' });
    const ring = new THREE.Mesh(ringGeo, this.ringMat);
    ring.position.y = 0.015;
    scene.add(ring);

    const innerChromeGeo = new THREE.TorusGeometry(2.72, 0.025, 6, 32);
    innerChromeGeo.rotateX(Math.PI / 2);
    const innerChrome = new THREE.Mesh(
      innerChromeGeo,
      createArcadeFacetMaterial(studioTheme, {
        color: '#dbeafe',
        metallic: 0.9,
        clearcoat: 0.9,
        specStrength: 0.9,
      }),
    );
    innerChrome.position.y = 0.008;
    scene.add(innerChrome);

    const floorGeo = new THREE.PlaneGeometry(140, 140);
    floorGeo.rotateX(-Math.PI / 2);
    const floor = new THREE.Mesh(
      floorGeo,
      createArcadeFacetMaterial(studioTheme, {
        color: '#08132a',
        specStrength: 0.25,
        rimStrength: 0.12,
        clearcoat: 0.35,
      }),
    );
    floor.position.y = -0.34;
    scene.add(floor);

    this.mount = new THREE.Group();
    scene.add(this.mount);
    this.scene = scene;

    this.cam = new THREE.PerspectiveCamera(32, THUMB_W / THUMB_H, 0.2, 120);
    this.rawTarget = new THREE.WebGLRenderTarget(THUMB_W * 2, THUMB_H * 2, {
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
      type: THREE.UnsignedByteType,
      samples: 0,
    });
    this.postTarget = new THREE.WebGLRenderTarget(THUMB_W, THUMB_H, {
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
      type: THREE.UnsignedByteType,
      samples: 0,
    });
    this.pixelBuf = new Uint8Array(THUMB_W * THUMB_H * 4);
    this.canvas = document.createElement('canvas');
    this.canvas.width = THUMB_W;
    this.canvas.height = THUMB_H;
    this.ctx = this.canvas.getContext('2d');
    this.imgData = this.ctx ? this.ctx.createImageData(THUMB_W, THUMB_H) : null;
    return true;
  }

  private flipPixelsToDataUrl(w: number, h: number): string {
    if (!this.pixelBuf || !this.imgData || !this.ctx || !this.canvas) return '';
    const dst = this.imgData.data;
    const rowBytes = w * 4;
    for (let y = 0; y < h; y++) {
      const srcOffset = (h - 1 - y) * rowBytes;
      const dstOffset = y * rowBytes;
      dst.set(this.pixelBuf.subarray(srcOffset, srcOffset + rowBytes), dstOffset);
    }
    this.ctx.putImageData(this.imgData, 0, 0);
    return this.canvas.toDataURL('image/png');
  }

  /**
   * Render & cache a supersampled 3D front-3/4 showroom thumbnail for any CarSpec
   * using the active WebGLRenderer and exact in-game flat-shaded shaders.
   */
  render(
    spec: CarSpec,
    renderer: THREE.WebGLRenderer,
    postScene: THREE.Scene,
    postCamera: THREE.Camera,
    postMaterial: THREE.ShaderMaterial,
  ): string {
    const visualKey = buildCarRigVisualKey(spec);
    const cached = this.cache.get(spec.id);
    if (cached && cached.key === visualKey) return cached.url;
    if (renderer.getContext().isContextLost()) return '';

    this.ensureStudio();
    if (
      !this.scene ||
      !this.mount ||
      !this.cam ||
      !this.rawTarget ||
      !this.postTarget ||
      !this.pixelBuf ||
      !this.canvas ||
      !this.studioTheme
    ) {
      return '';
    }

    if (this.ringMat) {
      this.ringMat.color.set(TIER_RING_HEX[spec.carClass]);
    }

    const rig = buildCarVisualRig(
      spec.archetype,
      spec.primaryColor,
      spec.secondaryColor,
      spec.accentColor,
      this.studioTheme,
      false,
      undefined,
      undefined,
      false,
      spec.number,
    );
    for (const fw of rig.frontWheels) {
      fw.rotation.y = 0.24;
    }
    this.mount.add(rig.root);
    rig.root.updateMatrixWorld(true);
    frameThumbnailCamera(rig.exteriorGroup, this.cam);

    const w = this.canvas.width;
    const h = this.canvas.height;
    const prevTarget = renderer.getRenderTarget();
    const saved = savePostUniforms(postMaterial);

    renderer.setScissorTest(false);
    renderer.setRenderTarget(this.rawTarget);
    renderer.clear(true, true, true);
    renderer.render(this.scene, this.cam);

    postMaterial.uniforms.tDiffuse.value = this.rawTarget.texture;
    postMaterial.uniforms.tBloom.value = null;
    postMaterial.uniforms.uHasBloom.value = 0.0;
    postMaterial.uniforms.uResolution.value.set(w, h);
    postMaterial.uniforms.uRetro.value = 0;
    postMaterial.uniforms.uSpeedFactor.value = 0;
    postMaterial.uniforms.uBoostFactor.value = 0;

    renderer.setRenderTarget(this.postTarget);
    renderer.clear(true, true, true);
    renderer.render(postScene, postCamera);
    renderer.readRenderTargetPixels(this.postTarget, 0, 0, w, h, this.pixelBuf);

    restorePostUniforms(postMaterial, saved);
    renderer.setRenderTarget(prevTarget);

    this.mount.remove(rig.root);
    disposeMeshSubtree(rig.root);

    const midAlpha = this.pixelBuf[(Math.floor(h / 2) * w + Math.floor(w / 2)) * 4 + 3];
    if (renderer.getContext().isContextLost() || this.pixelBuf[3] === 0 || midAlpha === 0) {
      return '';
    }

    const dataUrl = this.flipPixelsToDataUrl(w, h);
    this.cache.set(spec.id, { key: visualKey, url: dataUrl });
    return dataUrl;
  }
}
