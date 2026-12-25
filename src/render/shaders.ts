import * as THREE from 'three';
import type { TrackThemePalette } from '../sim/types';

export interface FacetShaderUniforms {
  uSunDir: { value: THREE.Vector3 };
  uSunColor: { value: THREE.Color };
  uSkyColor: { value: THREE.Color };
  uGroundColor: { value: THREE.Color };
  uFogColor: { value: THREE.Color };
  uFogDensity: { value: number };
  uColor: { value: THREE.Color };
  uEmissive: { value: THREE.Color };
  uSpecStrength: { value: number };
  uShininess: { value: number };
  uRimStrength: { value: number };
  uIsNight: { value: number };
}

/**
 * Custom faceted 90s arcade ShaderMaterial:
 * - Analytical per-triangle flat normals via dFdx/dFdy
 * - Warm sunlit faces + cool cobalt/indigo shadow hue-shifting (zero muddy gray)
 * - Glossy sun-glint + Fresnel rim highlight so cars pop at 300 km/h
 * - Height-attenuated exponential aerial perspective fog
 * - Works seamlessly on both regular Meshes and THREE.InstancedMesh (with instanceColor)
 */
export function createArcadeFacetMaterial(
  theme: TrackThemePalette,
  opts?: {
    color?: string | number;
    emissive?: string | number;
    specStrength?: number;
    shininess?: number;
    rimStrength?: number;
    vertexColors?: boolean;
    side?: THREE.Side;
    transparent?: boolean;
    opacity?: number;
  },
): THREE.ShaderMaterial {
  const sunDir = new THREE.Vector3(
    theme.sunDirection.x,
    theme.sunDirection.y,
    theme.sunDirection.z,
  ).normalize();

  const uniforms = {
    uSunDir: { value: sunDir },
    uSunColor: { value: new THREE.Color(theme.sunColor) },
    uSkyColor: { value: new THREE.Color(theme.ambientSky) },
    uGroundColor: { value: new THREE.Color(theme.ambientGround) },
    uFogColor: { value: new THREE.Color(theme.fogColor) },
    uFogDensity: { value: theme.fogDensity },
    uColor: { value: new THREE.Color(opts?.color ?? '#ffffff') },
    uEmissive: { value: new THREE.Color(opts?.emissive ?? '#000000') },
    uSpecStrength: { value: opts?.specStrength ?? 0.25 },
    uShininess: { value: opts?.shininess ?? 28.0 },
    uRimStrength: { value: opts?.rimStrength ?? 0.22 },
    uOpacity: { value: opts?.opacity ?? 1.0 },
    uIsNight: { value: theme.isNight ? 1.0 : 0.0 },
  };

  return new THREE.ShaderMaterial({
    uniforms,
    vertexColors: opts?.vertexColors ?? false,
    side: opts?.side ?? THREE.FrontSide,
    transparent: opts?.transparent ?? false,
    vertexShader: /* glsl */ `
      varying vec3 vWorldPos;
      varying vec3 vColor;

      void main() {
        vec3 baseColor = vec3(1.0);
        #ifdef USE_COLOR
          baseColor *= color.rgb;
        #endif
        #ifdef USE_INSTANCING_COLOR
          baseColor *= instanceColor.rgb;
        #endif
        vColor = baseColor;

        vec4 localPos = vec4(position, 1.0);
        #ifdef USE_INSTANCING
          localPos = instanceMatrix * localPos;
        #endif
        vec4 worldPos = modelMatrix * localPos;
        vWorldPos = worldPos.xyz;
        gl_Position = projectionMatrix * viewMatrix * worldPos;
      }
    `,
    fragmentShader: /* glsl */ `
      uniform vec3 uSunDir;
      uniform vec3 uSunColor;
      uniform vec3 uSkyColor;
      uniform vec3 uGroundColor;
      uniform vec3 uFogColor;
      uniform float uFogDensity;
      uniform vec3 uColor;
      uniform vec3 uEmissive;
      uniform float uSpecStrength;
      uniform float uShininess;
      uniform float uRimStrength;
      uniform float uOpacity;
      uniform float uIsNight;

      varying vec3 vWorldPos;
      varying vec3 vColor;

      void main() {
        vec3 N = normalize(cross(dFdx(vWorldPos), dFdy(vWorldPos)));
        if (!gl_FrontFacing) N = -N;
        vec3 V = normalize(cameraPosition - vWorldPos);
        vec3 L = normalize(uSunDir);

        vec3 albedo = uColor * vColor;

        // Crisp Sega arcade stylized sun shading: warm lit face + cool cobalt shadowed side
        float ndotl = dot(N, L);
        float sunWrap = smoothstep(-0.18, 0.72, ndotl);
        vec3 shadowTint = mix(vec3(0.36, 0.45, 0.72), vec3(0.18, 0.20, 0.44), uIsNight);
        vec3 litTint = uSunColor * mix(1.16, 0.92, uIsNight);
        vec3 directLight = mix(shadowTint, litTint, sunWrap);

        // Hemisphere sky/ground bounce
        float hemi = N.y * 0.5 + 0.5;
        vec3 ambient = mix(uGroundColor, uSkyColor, hemi) * mix(0.42, 0.52, uIsNight);

        // Glossy sun-glint specular
        vec3 H = normalize(L + V);
        float spec = pow(max(dot(N, H), 0.0), uShininess) * uSpecStrength * smoothstep(0.0, 0.25, ndotl);

        // Fresnel rim highlight so cars & edges pop cleanly at speed
        float fresnel = pow(1.0 - max(dot(N, V), 0.0), 3.0);
        vec3 rim = uSkyColor * fresnel * uRimStrength;

        vec3 col = albedo * (directLight * 0.76 + ambient) + uSunColor * spec + rim + uEmissive;

        // Height-attenuated exponential atmospheric fog
        float dist = length(cameraPosition - vWorldPos);
        float heightAtten = exp(-max(0.0, vWorldPos.y) * 0.0045);
        float fogFactor = 1.0 - exp(-pow(dist * uFogDensity * (0.65 + 0.35 * heightAtten), 1.45));
        col = mix(col, uFogColor, clamp(fogFactor, 0.0, 0.94));

        gl_FragColor = vec4(col, uOpacity);
      }
    `,
  });
}

export interface RoadSurfaceShaderConfig {
  mode: 0 | 1 | 2 | 3; // 0=asphalt, 1=gravel, 2=ice, 3=mixed
  zone0: [number, number, number]; // [startFrac, endFrac, kind (1=gravel, 2=ice)]
  zone1: [number, number, number];
}

/**
 * Procedural anti-aliased asphalt, gravel, snow-ice & mixed-rally road shader with curbs & start grid.
 * uv.x in [-1.18, +1.18] where |uv.x| <= 1.0 is drivable road and > 1.0 is rumble curb.
 * uv.y is track arc length s in meters.
 */
export function createRoadShaderMaterial(
  theme: TrackThemePalette,
  trackLength: number,
  surfaceCfg?: RoadSurfaceShaderConfig,
): THREE.ShaderMaterial {
  const sunDir = new THREE.Vector3(
    theme.sunDirection.x,
    theme.sunDirection.y,
    theme.sunDirection.z,
  ).normalize();

  const cfg: RoadSurfaceShaderConfig = surfaceCfg ?? {
    mode: 0,
    zone0: [-1, -1, 0],
    zone1: [-1, -1, 0],
  };

  return new THREE.ShaderMaterial({
    uniforms: {
      uSunDir: { value: sunDir },
      uSunColor: { value: new THREE.Color(theme.sunColor) },
      uSkyColor: { value: new THREE.Color(theme.skyMid) },
      uFogColor: { value: new THREE.Color(theme.fogColor) },
      uFogDensity: { value: theme.fogDensity },
      uAsphaltColor: { value: new THREE.Color(theme.asphaltColor) },
      uLineColor: { value: new THREE.Color(theme.asphaltLineColor) },
      uCurbA: { value: new THREE.Color(theme.curbPrimary) },
      uCurbB: { value: new THREE.Color(theme.curbSecondary) },
      uWetness: { value: theme.wetness },
      uTrackLength: { value: trackLength },
      uIsNight: { value: theme.isNight ? 1.0 : 0.0 },
      uSurfaceMode: { value: cfg.mode },
      uZone0: { value: new THREE.Vector3(cfg.zone0[0], cfg.zone0[1], cfg.zone0[2]) },
      uZone1: { value: new THREE.Vector3(cfg.zone1[0], cfg.zone1[1], cfg.zone1[2]) },
    },
    vertexShader: /* glsl */ `
      varying vec2 vUv;
      varying vec3 vWorldPos;
      varying vec3 vNormalW;

      void main() {
        vUv = uv;
        vec4 worldPos = modelMatrix * vec4(position, 1.0);
        vWorldPos = worldPos.xyz;
        vNormalW = normalize(mat3(modelMatrix) * normal);
        gl_Position = projectionMatrix * viewMatrix * worldPos;
      }
    `,
    fragmentShader: /* glsl */ `
      uniform vec3 uSunDir;
      uniform vec3 uSunColor;
      uniform vec3 uSkyColor;
      uniform vec3 uFogColor;
      uniform float uFogDensity;
      uniform vec3 uAsphaltColor;
      uniform vec3 uLineColor;
      uniform vec3 uCurbA;
      uniform vec3 uCurbB;
      uniform float uWetness;
      uniform float uTrackLength;
      uniform float uIsNight;
      uniform float uSurfaceMode;
      uniform vec3 uZone0;
      uniform vec3 uZone1;

      varying vec2 vUv;
      varying vec3 vWorldPos;
      varying vec3 vNormalW;

      float hash21(vec2 p) {
        p = fract(p * vec2(123.34, 456.21));
        p += dot(p, p + 45.32);
        return fract(p.x * p.y);
      }

      float zoneBlend(float frac, float a, float b) {
        if (b <= a) return 0.0;
        float edge = 0.008;
        return smoothstep(a - edge, a + edge, frac) * (1.0 - smoothstep(b - edge, b + edge, frac));
      }

      void main() {
        float u = vUv.x;
        float s = vUv.y;
        float absU = abs(u);
        float fwU = max(fwidth(absU), 0.002);

        vec3 N = normalize(vNormalW);
        vec3 V = normalize(cameraPosition - vWorldPos);
        vec3 L = normalize(uSunDir);

        // Compute gravel / ice weights (smooth 15m transitions on Mixed Rally tracks!)
        float sWrap = mod(s, uTrackLength);
        float sFrac = sWrap / max(1.0, uTrackLength);
        float gravelW = uSurfaceMode > 0.5 && uSurfaceMode < 1.5 ? 1.0 : 0.0;
        float iceW = uSurfaceMode > 1.5 && uSurfaceMode < 2.5 ? 1.0 : 0.0;
        if (uSurfaceMode > 2.5) {
          float w0 = zoneBlend(sFrac, uZone0.x, uZone0.y);
          float w1 = zoneBlend(sFrac, uZone1.x, uZone1.y);
          if (uZone0.z > 0.5 && uZone0.z < 1.5) gravelW = max(gravelW, w0);
          if (uZone0.z > 1.5) iceW = max(iceW, w0);
          if (uZone1.z > 0.5 && uZone1.z < 1.5) gravelW = max(gravelW, w1);
          if (uZone1.z > 1.5) iceW = max(iceW, w1);
        }
        float looseW = clamp(gravelW + iceW, 0.0, 1.0);

        // High-frequency asphalt grain + coarse gravel pebble / snow grain
        vec2 grainCoord = floor(vec2(u * 36.0, s * 2.4));
        float grain = (hash21(grainCoord) - 0.5) * 0.065;
        vec2 coarseCoord = floor(vec2(u * 18.0, s * 1.15));
        float pebble = (hash21(coarseCoord) - 0.5) * 0.16;

        // Dual rubberized racing grooves (darker on asphalt, rutted packed tracks on gravel/snow!)
        float groove = exp(-pow((absU - 0.36) * 4.5, 2.0));
        vec3 asphaltCol = uAsphaltColor * (1.0 + grain - groove * 0.095);

        // Warm ochre/terracotta rally gravel with packed darker tire ruts & dusty chalk shoulders
        vec3 gravelBase = mix(vec3(0.68, 0.43, 0.25), vec3(0.50, 0.29, 0.16), groove * 0.65);
        gravelBase = mix(gravelBase, vec3(0.80, 0.56, 0.34), smoothstep(0.75, 1.0, absU) * 0.45);
        vec3 gravelCol = gravelBase * (1.0 + pebble + grain * 0.8);

        // Frosty Arctic snow & packed blue glacier ice tracks
        vec3 iceBase = mix(vec3(0.80, 0.90, 0.98), vec3(0.46, 0.72, 0.90), groove * 0.72);
        iceBase = mix(iceBase, vec3(0.92, 0.96, 1.0), smoothstep(0.72, 1.0, absU) * 0.55);
        vec3 iceCol = iceBase * (1.0 + grain * 1.1 + pebble * 0.35);

        vec3 roadCol = mix(asphaltCol, gravelCol, gravelW);
        roadCol = mix(roadCol, iceCol, iceW);

        // Anti-aliased solid edge stripes & dashed center divider (faded out on pure gravel/ice sectors)
        float edgeStripe = smoothstep(0.91 - fwU, 0.91 + fwU, absU) * (1.0 - smoothstep(0.975 - fwU, 0.975 + fwU, absU));
        float dashPhase = fract(s / 14.0);
        float fwS = max(fwidth(s / 14.0), 0.005);
        float dashMask = smoothstep(0.0, fwS, dashPhase) * (1.0 - smoothstep(0.45 - fwS, 0.45 + fwS, dashPhase));
        float centerLine = (1.0 - smoothstep(0.018 - fwU, 0.018 + fwU, absU)) * dashMask * 0.85;
        float lineVisibility = 1.0 - looseW * 0.82;

        // Painted checkered start/finish strip at s in [0, 5.5]
        float inStart = step(sWrap, 5.5) * step(absU, 0.98);
        if (inStart > 0.5) {
          float cx = floor((u + 1.0) * 8.0);
          float cy = floor(sWrap * 0.9);
          float chk = mod(cx + cy, 2.0);
          roadCol = mix(vec3(0.08, 0.09, 0.12), vec3(0.98, 0.99, 1.0), chk);
        } else {
          roadCol = mix(roadCol, uLineColor, clamp((edgeStripe + centerLine) * lineVisibility, 0.0, 1.0));
        }

        // Rumble curbs on |u| > 1.0
        float curbMask = smoothstep(1.0 - fwU, 1.0 + fwU, absU);
        float curbStripe = step(0.5, fract(s / 5.5));
        vec3 curbCol = mix(uCurbA, uCurbB, curbStripe);
        float outerLip = smoothstep(1.13, 1.18, absU);
        curbCol *= (1.0 - outerLip * 0.25);

        vec3 baseCol = mix(roadCol, curbCol, curbMask);

        // Lighting + surface-aware specular sheen (matte dusty gravel vs glassy glacier ice!)
        float ndotl = max(dot(N, L), 0.0);
        vec3 light = mix(vec3(0.44, 0.52, 0.72), uSunColor * 1.12, smoothstep(0.0, 0.75, ndotl));
        light = mix(light, light * 0.72, uIsNight * (1.0 - iceW * 0.35));

        vec3 H = normalize(L + V);
        float effWetness = clamp(mix(uWetness, 0.04, gravelW) + iceW * 0.55, 0.0, 1.0);
        float shininess = mix(24.0, 76.0, effWetness);
        float spec = pow(max(dot(N, H), 0.0), shininess) * mix(0.20, 0.95, effWetness) * (1.0 - curbMask * 0.5);

        // Grazing sky reflection on wet night asphalt & glacier ice
        float fresnel = pow(1.0 - max(dot(N, V), 0.0), 3.2);
        vec3 wetReflect = uSkyColor * fresnel * effWetness * 0.55 * (1.0 - curbMask * 0.6);

        // Subtle glowing lane strip boost on Neo-Tokyo night circuit
        vec3 nightGlow = uLineColor * (edgeStripe * 0.45 + centerLine * 0.28) * uIsNight * lineVisibility;

        vec3 col = baseCol * light + uSunColor * spec + wetReflect + nightGlow;

        float dist = length(cameraPosition - vWorldPos);
        float fogFactor = 1.0 - exp(-pow(dist * uFogDensity, 1.45));
        col = mix(col, uFogColor, clamp(fogFactor, 0.0, 0.94));

        gl_FragColor = vec4(col, 1.0);
      }
    `,
  });
}

/**
 * Procedural Sega Blue Sky dome with glowing sun disc, halo, and drifting stylized arcade cloud bands.
 */
export function createSkyDomeMaterial(theme: TrackThemePalette): THREE.ShaderMaterial {
  const sunDir = new THREE.Vector3(
    theme.sunDirection.x,
    theme.sunDirection.y,
    theme.sunDirection.z,
  ).normalize();

  const auroraColA = theme.id === 'fantasy' ? '#ff007f' : '#00ffaa';
  const auroraColB = theme.id === 'fantasy' ? '#00f5d4' : '#38bdf8';

  return new THREE.ShaderMaterial({
    side: THREE.BackSide,
    depthWrite: false,
    uniforms: {
      uZenith: { value: new THREE.Color(theme.skyZenith) },
      uMid: { value: new THREE.Color(theme.skyMid) },
      uHorizon: { value: new THREE.Color(theme.skyHorizon) },
      uSunColor: { value: new THREE.Color(theme.sunColor) },
      uSunDir: { value: sunDir },
      uTime: { value: 0 },
      uIsNight: { value: theme.isNight ? 1.0 : 0.0 },
      uAurora: { value: theme.hasAurora ? 1.0 : 0.0 },
      uAuroraColorA: { value: new THREE.Color(auroraColA) },
      uAuroraColorB: { value: new THREE.Color(auroraColB) },
    },
    vertexShader: /* glsl */ `
      varying vec3 vDir;
      void main() {
        vDir = normalize(position);
        vec4 worldPos = modelMatrix * vec4(position, 1.0);
        gl_Position = projectionMatrix * viewMatrix * worldPos;
      }
    `,
    fragmentShader: /* glsl */ `
      uniform vec3 uZenith;
      uniform vec3 uMid;
      uniform vec3 uHorizon;
      uniform vec3 uSunColor;
      uniform vec3 uSunDir;
      uniform float uTime;
      uniform float uIsNight;
      uniform float uAurora;
      uniform vec3 uAuroraColorA;
      uniform vec3 uAuroraColorB;

      varying vec3 vDir;

      float hash(vec2 p) {
        return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453);
      }

      float noise(vec2 p) {
        vec2 i = floor(p);
        vec2 f = fract(p);
        vec2 u = f * f * (3.0 - 2.0 * f);
        return mix(
          mix(hash(i + vec2(0.0, 0.0)), hash(i + vec2(1.0, 0.0)), u.x),
          mix(hash(i + vec2(0.0, 1.0)), hash(i + vec2(1.0, 1.0)), u.x),
          u.y
        );
      }

      float fbm(vec2 p) {
        float v = 0.0;
        float a = 0.5;
        for (int i = 0; i < 4; i++) {
          v += a * noise(p);
          p *= 2.05;
          a *= 0.5;
        }
        return v;
      }

      void main() {
        vec3 d = normalize(vDir);
        float h = clamp(d.y, 0.0, 1.0);

        // Bold 3-stop Sega blue-sky gradient
        vec3 col = mix(uHorizon, uMid, smoothstep(0.0, 0.28, h));
        col = mix(col, uZenith, smoothstep(0.22, 0.85, h));

        // Sun disc + crisp arcade halo
        float sunDot = max(dot(d, normalize(uSunDir)), 0.0);
        float halo = pow(sunDot, 12.0) * 0.45 + pow(sunDot, 120.0) * 0.8;
        float disc = smoothstep(0.9972, 0.9986, sunDot);
        col += uSunColor * (halo + disc * 1.6);

        // Shimmering Aurora Borealis / Cyber Horizon curtains (Frost & Fantasy cups)
        if (uAurora > 0.5 && d.y > 0.05) {
          float az = atan(d.z, d.x);
          float wave = sin(az * 3.0 + uTime * 0.28) * 0.45 + sin(az * 7.0 - uTime * 0.19) * 0.22;
          vec2 aurUv = vec2(az * 1.85 + uTime * 0.05, d.y * 2.4 + wave * 0.35);
          float ribbon = fbm(aurUv * vec2(1.6, 0.9));
          float rays = smoothstep(0.42, 0.78, sin(az * 24.0 + ribbon * 6.0 + uTime * 0.6) * 0.5 + 0.5);
          float bandMask = smoothstep(0.06, 0.24, d.y) * (1.0 - smoothstep(0.48, 0.82, d.y));
          float curtain = smoothstep(0.44, 0.72, ribbon) * bandMask * (0.55 + 0.45 * rays);
          vec3 aurCol = mix(uAuroraColorA, uAuroraColorB, smoothstep(0.16, 0.58, d.y));
          col += aurCol * curtain * 0.82;
        }

        // Stylized crisp-edged drifting arcade clouds in upper sky
        if (d.y > 0.03) {
          vec2 cloudUv = d.xz / (d.y + 0.22) * 1.45 + vec2(uTime * 0.012, uTime * 0.004);
          float c = fbm(cloudUv);
          float cloudBand = smoothstep(0.52, 0.64, c) * smoothstep(0.03, 0.16, d.y) * (1.0 - smoothstep(0.62, 0.92, d.y));
          // Crisp low-poly stepped cloud shading
          float cloudShade = smoothstep(0.55, 0.72, c);
          vec3 cloudLight = mix(vec3(0.95, 0.98, 1.0), vec3(0.32, 0.24, 0.55), uIsNight);
          vec3 cloudShadow = mix(vec3(0.68, 0.84, 0.98), vec3(0.14, 0.12, 0.30), uIsNight);
          vec3 cloudCol = mix(cloudShadow, cloudLight, cloudShade);
          col = mix(col, cloudCol, cloudBand * mix(0.86, 0.40, uIsNight));
        }

        // Crisp starfield for night tracks
        if (uIsNight > 0.5 && d.y > 0.12) {
          vec2 starGrid = floor(d.xz / (d.y + 0.1) * 90.0);
          float star = step(0.994, hash(starGrid)) * smoothstep(0.12, 0.4, d.y);
          col += vec3(0.85, 0.92, 1.0) * star * 0.9;
        }

        gl_FragColor = vec4(col, 1.0);
      }
    `,
  });
}

/**
 * Single-pass full-screen post-processing shader:
 * - Default ("Sharp Arcade"): ACES filmic tone-mapping, crisp arcade vibrance, subtle glow on bright emissives,
 *   and dynamic high-speed radial speedlines above ~200 km/h.
 * - Toggleable ("Retro '94 / CRT"): 480p-style crisp pixelation, 4x4 Bayer ordered dithering,
 *   and subtle horizontal CRT scanlines + phosphor vignette.
 */
export function createPostProcessMaterial(): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    depthTest: false,
    depthWrite: false,
    uniforms: {
      tDiffuse: { value: null },
      uResolution: { value: new THREE.Vector2(1280, 720) },
      uTime: { value: 0 },
      uSpeedFactor: { value: 0 },
      uBoostFactor: { value: 0 },
      uRetro: { value: 0 },
      uReducedMotion: { value: 0 },
    },
    vertexShader: /* glsl */ `
      varying vec2 vUv;
      void main() {
        vUv = uv;
        gl_Position = vec4(position.xy, 0.0, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      uniform sampler2D tDiffuse;
      uniform vec2 uResolution;
      uniform float uTime;
      uniform float uSpeedFactor;
      uniform float uBoostFactor;
      uniform float uRetro;
      uniform float uReducedMotion;

      varying vec2 vUv;

      vec3 acesFilm(vec3 x) {
        const float a = 2.51;
        const float b = 0.03;
        const float c = 2.43;
        const float d = 0.59;
        const float e = 0.14;
        return clamp((x * (a * x + b)) / (x * (c * x + d) + e), 0.0, 1.0);
      }

      float bayer4x4(vec2 pos) {
        int x = int(mod(pos.x, 4.0));
        int y = int(mod(pos.y, 4.0));
        int idx = y * 4 + x;
        float m[16];
        m[0]=0.0;  m[1]=8.0;  m[2]=2.0;  m[3]=10.0;
        m[4]=12.0; m[5]=4.0;  m[6]=14.0; m[7]=6.0;
        m[8]=3.0;  m[9]=11.0; m[10]=1.0; m[11]=9.0;
        m[12]=15.0;m[13]=7.0; m[14]=13.0;m[15]=5.0;
        for (int i = 0; i < 16; i++) {
          if (i == idx) return (m[i] + 0.5) / 16.0;
        }
        return 0.5;
      }

      void main() {
        vec2 uv = vUv;

        // Optional Retro '94 pixel grid quantization
        if (uRetro > 0.5) {
          float aspect = uResolution.x / max(1.0, uResolution.y);
          vec2 retroRes = vec2(floor(320.0 * aspect), 320.0);
          uv = (floor(uv * retroRes) + 0.5) / retroRes;
        }

        vec3 col = texture2D(tDiffuse, uv).rgb;

        // Cheap 4-tap selective highlight glow (brake lights, start LEDs, neon, sparks)
        vec2 texel = 2.2 / max(uResolution, vec2(1.0));
        vec3 s1 = texture2D(tDiffuse, uv + vec2(texel.x, texel.y)).rgb;
        vec3 s2 = texture2D(tDiffuse, uv + vec2(-texel.x, texel.y)).rgb;
        vec3 s3 = texture2D(tDiffuse, uv + vec2(texel.x, -texel.y)).rgb;
        vec3 s4 = texture2D(tDiffuse, uv + vec2(-texel.x, -texel.y)).rgb;
        vec3 bloomSample = max(vec3(0.0), (s1 + s2 + s3 + s4) * 0.25 - vec3(0.82));
        col += bloomSample * (0.48 + uBoostFactor * 0.35);

        // High-speed arcade radial speedlines near screen periphery (smooth continuous flow, zero strobe)
        vec2 centered = uv - 0.5;
        float r = length(centered);
        if (uSpeedFactor > 0.05 && uReducedMotion < 0.5) {
          float angle = atan(centered.y, centered.x);
          float rays = sin(angle * 42.0 + sin(uTime * 3.2) * 0.45) * 0.5 + 0.5;
          float pulse = sin(r * 16.0 - uTime * 22.0) * 0.35 + 0.65;
          float streak = pow(rays, 10.0) * pulse * smoothstep(0.40, 0.76, r) * uSpeedFactor;
          col += vec3(0.86, 0.95, 1.0) * streak * (0.13 + uBoostFactor * 0.24);
        }

        // ACES tone-mapping + slight arcade saturation lift
        col = acesFilm(col * 1.06);
        float luma = dot(col, vec3(0.299, 0.587, 0.114));
        col = mix(vec3(luma), col, 1.12);

        // Retro mode: 4x4 Bayer ordered color dithering + subtle CRT scanlines + vignette
        if (uRetro > 0.5) {
          float aspect = uResolution.x / max(1.0, uResolution.y);
          vec2 pixPos = uv * vec2(floor(320.0 * aspect), 320.0);
          float dither = (bayer4x4(pixPos) - 0.5) / 22.0;
          col = floor((col + dither) * 24.0 + 0.5) / 24.0;
          float scan = 0.91 + 0.09 * sin(gl_FragCoord.y * 2.4);
          col *= scan;
          float vig = 1.0 - smoothstep(0.42, 0.88, r) * 0.28;
          col *= vig;
        } else {
          // Very light cinema vignette in Sharp mode
          float vig = 1.0 - smoothstep(0.55, 0.95, r) * 0.11;
          col *= vig;
        }

        gl_FragColor = vec4(clamp(col, 0.0, 1.0), 1.0);
      }
    `,
  });
}
