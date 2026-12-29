import * as THREE from 'three';
import type { TrackThemePalette } from '../sim/types';

/**
 * Modern Hyper-Crisp '94 Sega Arcade Faceted ShaderMaterial (Virtua Racing × Horizon Chase × OutRun 2):
 * - Analytical per-triangle flat normals via dFdx/dFdy
 * - Warm sunlit key + vibrant cobalt/indigo shadow hue-shifting (zero muddy gray)
 * - Dual-lobe specular + clearcoat candy-enamel glint + optional metallic tint
 * - Grounded vertical bounce darkening + Fresnel rim pop at 300+ km/h
 * - OutRun-style sun-scattered height-attenuated exponential aerial fog
 * - Optional crisp decal/livery map texture & seamless THREE.InstancedMesh + instanceColor support
 */
export function createArcadeFacetMaterial(
  theme: TrackThemePalette,
  opts?: {
    color?: string | number;
    emissive?: string | number;
    specStrength?: number;
    shininess?: number;
    rimStrength?: number;
    clearcoat?: number;
    metallic?: number;
    fogScale?: number;
    map?: THREE.Texture;
    alphaTest?: number;
    vertexColors?: boolean;
    side?: THREE.Side;
    transparent?: boolean;
    opacity?: number;
    depthWrite?: boolean;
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
    uSpecStrength: { value: opts?.specStrength ?? 0.28 },
    uShininess: { value: opts?.shininess ?? 30.0 },
    uRimStrength: { value: opts?.rimStrength ?? 0.24 },
    uClearcoat: { value: opts?.clearcoat ?? 0.0 },
    uMetallic: { value: opts?.metallic ?? 0.0 },
    uFogScale: { value: opts?.fogScale ?? 1.0 },
    uOpacity: { value: opts?.opacity ?? 1.0 },
    uIsNight: { value: theme.isNight ? 1.0 : 0.0 },
    uHasMap: { value: opts?.map ? 1.0 : 0.0 },
    uMap: { value: opts?.map ?? null },
    uAlphaTest: { value: opts?.alphaTest ?? 0.0 },
    uDamage: { value: 0.0 },
    uDamageHitFlash: { value: 0.0 },
    uRepairGlow: { value: 0.0 },
    uRepairPhase: { value: 0.0 },
  };

  return new THREE.ShaderMaterial({
    uniforms,
    vertexColors: opts?.vertexColors ?? false,
    side: opts?.side ?? THREE.FrontSide,
    transparent: opts?.transparent ?? false,
    depthWrite: opts?.depthWrite ?? !(opts?.transparent ?? false),
    vertexShader: /* glsl */ `
      uniform float uDamage;
      varying vec3 vWorldPos;
      varying vec3 vLocalPos;
      varying vec3 vColor;
      varying vec2 vUv;

      void main() {
        vUv = uv;
        vec3 baseColor = vec3(1.0);
        #ifdef USE_COLOR
          baseColor *= color.rgb;
        #endif
        #ifdef USE_INSTANCING_COLOR
          baseColor *= instanceColor.rgb;
        #endif
        vColor = baseColor;

        vec3 p = position;
        if (uDamage > 0.001 && p.y > 0.24) {
          float frontZone = smoothstep(-0.6, -1.75, p.z);
          float rearZone = smoothstep(0.7, 1.85, p.z);
          float sideZone = smoothstep(0.5, 0.96, abs(p.x));
          float zone = max(max(frontZone, rearZone), sideZone * 0.65);
          float h1 = sin(p.x * 5.7 + p.y * 8.3 + p.z * 4.9);
          float h2 = cos(p.x * 8.9 - p.z * 6.7 + p.y * 4.1);
          float sideSign = p.x >= 0.0 ? 1.0 : -1.0;
          // Clean Daytona-style 3D bodywork crumple: crushed nose, dented fenders, crooked rear wing
          p.z += (frontZone * 0.22 - rearZone * 0.14) * uDamage * (0.72 + 0.28 * h1);
          p.x += (-sideSign * sideZone * 0.11 + h2 * 0.055 * zone) * uDamage;
          p.y += (h1 * 0.075 * zone - frontZone * 0.065 * uDamage + smoothstep(0.65, 1.05, p.y) * rearZone * 0.15 * sideSign * uDamage);
        }
        vLocalPos = p;

        vec4 localPos = vec4(p, 1.0);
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
      uniform float uClearcoat;
      uniform float uMetallic;
      uniform float uFogScale;
      uniform float uOpacity;
      uniform float uIsNight;
      uniform float uHasMap;
      uniform sampler2D uMap;
      uniform float uAlphaTest;
      uniform float uDamage;
      uniform float uDamageHitFlash;
      uniform float uRepairGlow;
      uniform float uRepairPhase;

      varying vec3 vWorldPos;
      varying vec3 vLocalPos;
      varying vec3 vColor;
      varying vec2 vUv;

      float dmgHash3(vec3 q) {
        return fract(sin(dot(q, vec3(127.1, 311.7, 74.7))) * 43758.5453);
      }

      float dmgNoise3(vec3 q) {
        vec3 i = floor(q);
        vec3 f = fract(q);
        f = f * f * (3.0 - 2.0 * f);
        float n000 = dmgHash3(i);
        float n100 = dmgHash3(i + vec3(1.0, 0.0, 0.0));
        float n010 = dmgHash3(i + vec3(0.0, 1.0, 0.0));
        float n110 = dmgHash3(i + vec3(1.0, 1.0, 0.0));
        float n001 = dmgHash3(i + vec3(0.0, 0.0, 1.0));
        float n101 = dmgHash3(i + vec3(1.0, 0.0, 1.0));
        float n011 = dmgHash3(i + vec3(0.0, 1.0, 1.0));
        float n111 = dmgHash3(i + vec3(1.0, 1.0, 1.0));
        float nx00 = mix(n000, n100, f.x);
        float nx10 = mix(n010, n110, f.x);
        float nx01 = mix(n001, n101, f.x);
        float nx11 = mix(n011, n111, f.x);
        return mix(mix(nx00, nx10, f.y), mix(nx01, nx11, f.y), f.z);
      }

      void main() {
        vec3 N = normalize(cross(dFdx(vWorldPos), dFdy(vWorldPos)));
        if (!gl_FrontFacing) N = -N;
        vec3 V = normalize(cameraPosition - vWorldPos);
        vec3 L = normalize(uSunDir);

        vec4 texel = vec4(1.0);
        if (uHasMap > 0.5) {
          texel = texture2D(uMap, vUv);
          if (uAlphaTest > 0.0 && texel.a < uAlphaTest) discard;
        }
        vec3 albedo = uColor * vColor * texel.rgb;
        float outAlpha = uOpacity * texel.a;
        float dmgGlossScale = 1.0;
        vec3 dmgEmissive = vec3(0.0);

        if (uDamage > 0.001) {
          float frontMask = smoothstep(-0.35, -1.55, vLocalPos.z);
          float rearMask = smoothstep(0.55, 1.7, vLocalPos.z);
          float sideMask = smoothstep(0.55, 0.96, abs(vLocalPos.x));
          float impactZone = max(max(frontMask, rearMask * 0.9), sideMask * 0.72);
          // Organic 2-octave 3D value noise for paint chips, bare scraped metal & charred soot (zero striping!)
          float nCoarse = dmgNoise3(vLocalPos * 2.8 + vec3(1.7, 0.4, 3.1));
          float nFine = dmgNoise3(vLocalPos * vec3(9.5, 11.0, 3.8) + vec3(4.2, 2.1, 0.9));
          float scuffField = (nCoarse * 0.62 + nFine * 0.38) * (0.35 + 0.85 * impactZone);
          float bareMetal = smoothstep(0.76 - uDamage * 0.38, 0.88 - uDamage * 0.25, scuffField) * smoothstep(0.05, 0.35, uDamage);
          float scorchMask = smoothstep(0.72 - uDamage * 0.46, 0.94 - uDamage * 0.22, nCoarse * (0.35 + 0.9 * max(frontMask, rearMask * 0.85))) * uDamage;
          // Bare scraped steel patches + dark charred soot on impact zones + dull scuffed paint
          albedo = mix(albedo, vec3(0.54, 0.58, 0.64), bareMetal * 0.78);
          albedo = mix(albedo, vec3(0.06, 0.055, 0.065), scorchMask * 0.86);
          dmgGlossScale = 1.0 - uDamage * 0.8;
          if (uDamage > 0.62) {
            float hotMask = smoothstep(-0.65, -1.5, vLocalPos.z) * smoothstep(0.35, 0.76, vLocalPos.y) * smoothstep(0.62, 0.95, uDamage) * (0.4 + 0.6 * nFine);
            dmgEmissive += vec3(1.45, 0.34, 0.04) * hotMask * (0.6 + 0.4 * sin(uRepairPhase * 3.0));
          }
        }

        // Hyper-crisp Sega '94 shading: warm sunlit key + deep cobalt/violet shadow hue-shift
        float ndotl = dot(N, L);
        float sunWrap = smoothstep(-0.16, 0.68, ndotl);
        vec3 shadowTint = mix(vec3(0.32, 0.43, 0.74), vec3(0.15, 0.17, 0.42), uIsNight);
        vec3 litTint = uSunColor * mix(1.22, 0.96, uIsNight);
        vec3 directLight = mix(shadowTint, litTint, sunWrap);

        // Grounded hemisphere bounce + upward occlusion so underbodies & overhangs feel solid
        float hemi = N.y * 0.5 + 0.5;
        float upOcc = mix(0.68, 1.06, smoothstep(-0.4, 0.85, N.y));
        vec3 ambient = mix(uGroundColor, uSkyColor, hemi) * mix(0.40, 0.50, uIsNight) * upOcc;

        // Primary glossy specular + optional razor-sharp clearcoat enamel glint
        vec3 H = normalize(L + V);
        float ndoth = max(dot(N, H), 0.0);
        float litMask = smoothstep(-0.04, 0.24, ndotl);
        vec3 specTint = mix(uSunColor, mix(uSunColor, albedo * 1.4, 0.65), uMetallic);
        float spec = pow(ndoth, uShininess) * uSpecStrength * dmgGlossScale * litMask;
        float coat = pow(ndoth, 110.0) * uClearcoat * dmgGlossScale * 0.95 * litMask;

        // Crisp sky/horizon Fresnel reflection & rim pop
        float fresnel = pow(1.0 - max(dot(N, V), 0.0), 3.0);
        vec3 skyReflect = mix(uGroundColor * 0.7, uSkyColor * 1.25, smoothstep(-0.15, 0.55, reflect(-V, N).y));
        vec3 rim = skyReflect * fresnel * (uRimStrength + uClearcoat * dmgGlossScale * 0.28 + uMetallic * 0.32);

        if (uDamageHitFlash > 0.001) {
          dmgEmissive += mix(vec3(1.55, 0.2, 0.06), vec3(2.0, 1.0, 0.55), uDamageHitFlash) * uDamageHitFlash * (0.45 + 0.8 * fresnel);
        }
        if (uRepairGlow > 0.001) {
          float scanWave = pow(0.5 + 0.5 * sin(vLocalPos.z * 4.8 - uRepairPhase), 4.0);
          dmgEmissive += vec3(0.05, 1.85, 0.98) * uRepairGlow * (0.42 * fresnel + 0.88 * scanWave);
        }

        float diffScale = mix(0.78, 0.48, uMetallic);
        vec3 col = albedo * (directLight * diffScale + ambient) + specTint * spec + uSunColor * coat + rim + uEmissive + dmgEmissive;

        // OutRun-style sun-scattered height-attenuated aerial fog
        float dist = length(cameraPosition - vWorldPos);
        float heightAtten = exp(-max(0.0, vWorldPos.y) * 0.0042);
        float fogFactor = 1.0 - exp(-pow(dist * uFogDensity * uFogScale * (0.62 + 0.38 * heightAtten), 1.42));
        float sunScatter = pow(max(dot(-V, L), 0.0), 6.0) * (1.0 - uIsNight * 0.55);
        vec3 scatteredFog = mix(uFogColor, uSunColor * 0.95 + uFogColor * 0.25, sunScatter * 0.36);
        col = mix(col, scatteredFog, clamp(fogFactor, 0.0, 0.92));

        gl_FragColor = vec4(col, outAlpha);
      }
    `,
  });
}

/**
 * Procedural architectural window-grid shader for skyscrapers & coastal/European villas.
 * Renders crisp lit neon office grids (Neo-Tokyo / Fantasy) or shuttered/lit Mediterranean windows
 * across hundreds of instanced buildings in a single draw call!
 */
export function createBuildingWindowMaterial(
  theme: TrackThemePalette,
  opts?: {
    style?: 'neon-tower' | 'villa';
    windowColorA?: string;
    windowColorB?: string;
    floorHeight?: number;
    windowSpacing?: number;
  },
): THREE.ShaderMaterial {
  const sunDir = new THREE.Vector3(
    theme.sunDirection.x,
    theme.sunDirection.y,
    theme.sunDirection.z,
  ).normalize();
  const isNeon = (opts?.style ?? (theme.isNight ? 'neon-tower' : 'villa')) === 'neon-tower';

  return new THREE.ShaderMaterial({
    uniforms: {
      uSunDir: { value: sunDir },
      uSunColor: { value: new THREE.Color(theme.sunColor) },
      uSkyColor: { value: new THREE.Color(theme.ambientSky) },
      uGroundColor: { value: new THREE.Color(theme.ambientGround) },
      uFogColor: { value: new THREE.Color(theme.fogColor) },
      uFogDensity: { value: theme.fogDensity },
      uIsNight: { value: theme.isNight ? 1.0 : 0.0 },
      uIsNeon: { value: isNeon ? 1.0 : 0.0 },
      uWinColorA: {
        value: new THREE.Color(opts?.windowColorA ?? (isNeon ? '#00f5ff' : '#ffd584')),
      },
      uWinColorB: {
        value: new THREE.Color(opts?.windowColorB ?? (isNeon ? '#ff47a3' : '#7ac2f0')),
      },
      uFloorH: { value: opts?.floorHeight ?? (isNeon ? 4.4 : 3.2) },
      uWinStep: { value: opts?.windowSpacing ?? (isNeon ? 3.2 : 2.8) },
    },
    vertexShader: /* glsl */ `
      varying vec3 vWorldPos;
      varying vec3 vColor;
      varying vec3 vObjPos;

      void main() {
        vec3 baseColor = vec3(1.0);
        #ifdef USE_COLOR
          baseColor *= color.rgb;
        #endif
        #ifdef USE_INSTANCING_COLOR
          baseColor *= instanceColor.rgb;
        #endif
        vColor = baseColor;
        vObjPos = position;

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
      uniform float uIsNight;
      uniform float uIsNeon;
      uniform vec3 uWinColorA;
      uniform vec3 uWinColorB;
      uniform float uFloorH;
      uniform float uWinStep;

      varying vec3 vWorldPos;
      varying vec3 vColor;
      varying vec3 vObjPos;

      float hash21(vec2 p) {
        p = fract(p * vec2(127.1, 311.7));
        p += dot(p, p + 34.5);
        return fract(p.x * p.y);
      }

      void main() {
        vec3 N = normalize(cross(dFdx(vWorldPos), dFdy(vWorldPos)));
        if (!gl_FrontFacing) N = -N;
        vec3 V = normalize(cameraPosition - vWorldPos);
        vec3 L = normalize(uSunDir);

        // World-aligned wall UVs (skip roofs & ground caps)
        float isWall = 1.0 - smoothstep(0.55, 0.72, abs(N.y));
        float horizCoord = abs(N.x) > abs(N.z) ? vWorldPos.z : vWorldPos.x;
        vec2 cell = vec2(horizCoord / uWinStep, vWorldPos.y / uFloorH);
        vec2 cellId = floor(cell);
        vec2 cellUv = fract(cell);

        // Crisp beveled window cutout inside each wall cell
        float padX = mix(0.24, 0.16, uIsNeon);
        float padY = mix(0.22, 0.24, uIsNeon);
        float winX = step(padX, cellUv.x) * step(cellUv.x, 1.0 - padX);
        float winY = step(padY, cellUv.y) * step(cellUv.y, 1.0 - padY);
        // Keep base floor clean (no cut-off windows at bottom seam)
        float aboveBase = step(0.08, vObjPos.y + 0.5);
        float winMask = winX * winY * isWall * aboveBase;

        float rnd = hash21(cellId + floor(vWorldPos.xz * 0.04));
        float floorBand = hash21(vec2(cellId.y, floor(vWorldPos.x * 0.05) + floor(vWorldPos.z * 0.05)));

        // Faceted base lighting
        float ndotl = dot(N, L);
        float sunWrap = smoothstep(-0.16, 0.68, ndotl);
        vec3 shadowTint = mix(vec3(0.32, 0.43, 0.74), vec3(0.14, 0.16, 0.40), uIsNight);
        vec3 directLight = mix(shadowTint, uSunColor * mix(1.18, 0.92, uIsNight), sunWrap);
        vec3 ambient = mix(uGroundColor, uSkyColor, N.y * 0.5 + 0.5) * mix(0.38, 0.46, uIsNight);

        vec3 wallCol = vColor * (directLight * 0.76 + ambient);

        // Subtle horizontal floor cornice trim on skyscrapers & villas
        float ledge = smoothstep(0.90, 0.96, cellUv.y) * isWall;
        wallCol *= mix(1.0, 0.86, ledge * 0.65);

        vec3 col = wallCol;
        if (winMask > 0.5) {
          if (uIsNeon > 0.5) {
            // Neo-Tokyo & Fantasy: glowing lit office windows + dark reflective glass bays
            float lit = step(0.42, rnd * 0.65 + floorBand * 0.45);
            vec3 glassReflect = mix(vec3(0.07, 0.10, 0.22), uSkyColor * 0.55, pow(1.0 - max(dot(N, V), 0.0), 2.5));
            vec3 litCol = mix(uWinColorA, uWinColorB, step(0.62, hash21(cellId * 1.7 + 3.1)));
            // Occasional warm golden office floor mixed into neon cyan/magenta
            litCol = mix(litCol, vec3(1.0, 0.86, 0.52), step(0.76, rnd));
            col = mix(glassReflect, litCol * 1.38, lit);
          } else {
            // Coastal / Europe / Americana villas: cool sunlit blue glass + cozy golden lit interiors + trim
            float warmLit = step(0.68, rnd);
            vec3 paneDay = mix(vec3(0.16, 0.34, 0.56), uWinColorB, 0.45 + 0.35 * cellUv.y);
            vec3 paneWarm = uWinColorA * 1.15;
            col = mix(paneDay, paneWarm, warmLit * 0.55);
            // Tiny crisp sill highlight along bottom of window
            col = mix(col, vec3(0.95, 0.95, 0.92), step(cellUv.y, padY + 0.08) * 0.55);
          }
        }

        float dist = length(cameraPosition - vWorldPos);
        float heightAtten = exp(-max(0.0, vWorldPos.y) * 0.0042);
        float fogFactor = 1.0 - exp(-pow(dist * uFogDensity * (0.62 + 0.38 * heightAtten), 1.42));
        col = mix(col, uFogColor, clamp(fogFactor, 0.0, 0.92));

        gl_FragColor = vec4(col, 1.0);
      }
    `,
  });
}

/**
 * Animated OutRun 2 / Sega Blue-Sky shimmering ocean & bay water shader:
 * - Analytical moving low-poly wave ripples (zero extra mesh geometry)
 * - Turquoise shallow sheen to deep cobalt gradient + grazing sky Fresnel
 * - Sparkling sun-glint specular path dancing across wave crests
 */
export function createWaterShaderMaterial(theme: TrackThemePalette): THREE.ShaderMaterial {
  const sunDir = new THREE.Vector3(
    theme.sunDirection.x,
    theme.sunDirection.y,
    theme.sunDirection.z,
  ).normalize();

  return new THREE.ShaderMaterial({
    uniforms: {
      uTime: { value: 0 },
      uSunDir: { value: sunDir },
      uSunColor: { value: new THREE.Color(theme.sunColor) },
      uSkyColor: { value: new THREE.Color(theme.skyMid) },
      uHorizonColor: { value: new THREE.Color(theme.skyHorizon) },
      uWaterColor: { value: new THREE.Color(theme.waterColor ?? '#0096e6') },
      uFogColor: { value: new THREE.Color(theme.fogColor) },
      uFogDensity: { value: theme.fogDensity },
      uIsNight: { value: theme.isNight ? 1.0 : 0.0 },
    },
    vertexShader: /* glsl */ `
      varying vec3 vWorldPos;
      void main() {
        vec4 worldPos = modelMatrix * vec4(position, 1.0);
        vWorldPos = worldPos.xyz;
        gl_Position = projectionMatrix * viewMatrix * worldPos;
      }
    `,
    fragmentShader: /* glsl */ `
      uniform float uTime;
      uniform vec3 uSunDir;
      uniform vec3 uSunColor;
      uniform vec3 uSkyColor;
      uniform vec3 uHorizonColor;
      uniform vec3 uWaterColor;
      uniform vec3 uFogColor;
      uniform float uFogDensity;
      uniform float uIsNight;

      varying vec3 vWorldPos;

      float waveHeight(vec2 p, float t) {
        float w1 = sin(p.x * 0.075 + t * 1.45 + sin(p.y * 0.05) * 1.4);
        float w2 = sin(p.y * 0.095 - t * 1.15 + p.x * 0.035);
        float w3 = sin((p.x - p.y) * 0.16 + t * 2.1) * 0.45;
        return (w1 + w2 + w3) * 0.42;
      }

      void main() {
        vec2 p = vWorldPos.xz;
        float t = uTime;
        float eps = 1.6;
        float hC = waveHeight(p, t);
        float hX = waveHeight(p + vec2(eps, 0.0), t);
        float hZ = waveHeight(p + vec2(0.0, eps), t);

        // Crisp stylized low-poly wave facet normal
        vec3 N = normalize(vec3((hC - hX) * 0.22, 1.0, (hC - hZ) * 0.22));
        vec3 V = normalize(cameraPosition - vWorldPos);
        vec3 L = normalize(uSunDir);

        // Rich turquoise-to-deep-cobalt palette modulation across wave troughs & crests
        vec3 deepCol = uWaterColor * mix(0.68, 0.52, uIsNight);
        vec3 crestCol = mix(uWaterColor * 1.28 + vec3(0.0, 0.14, 0.18), uWaterColor * 1.45, uIsNight);
        vec3 baseCol = mix(deepCol, crestCol, smoothstep(-0.65, 0.85, hC));

        // Grazing Sega sky reflection
        float fresnel = pow(1.0 - max(dot(N, V), 0.0), 3.2);
        vec3 skyRefl = mix(uSkyColor, uHorizonColor, 0.55);
        vec3 col = mix(baseCol, skyRefl, clamp(fresnel * 0.68, 0.0, 0.72));

        // Dancing OutRun sun-glint sparkles on wave facets
        vec3 H = normalize(L + V);
        float specBroad = pow(max(dot(N, H), 0.0), 34.0) * 0.42;
        float specSparkle = pow(max(dot(N, H), 0.0), 190.0) * 1.55;
        col += uSunColor * (specBroad + specSparkle);

        // Subtle crisp whitecap shimmer on highest wave ridges (daytime coastal)
        float foam = smoothstep(0.76, 0.96, hC) * (1.0 - uIsNight * 0.75);
        col = mix(col, vec3(0.92, 0.98, 1.0), foam * 0.28);

        float dist = length(cameraPosition - vWorldPos);
        float fogFactor = 1.0 - exp(-pow(dist * uFogDensity * 0.82, 1.38));
        col = mix(col, uFogColor, clamp(fogFactor, 0.0, 0.92));

        gl_FragColor = vec4(col, 1.0);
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
 * High-detail procedural arcade road shader (Asphalt, Gravel, Snow-Ice, Mixed Rally):
 * - Smooth multi-octave value noise (zero chunky pixel-grid squares on Ice/Gravel!)
 * - Curvature-driven dark rubberized apex racing line (via optional `aCurvature` vertex attribute)
 * - Painted 2-wide racing start grid boxes behind the checkered line
 * - Wet-asphalt skyline reflection puddles on night/rain/frost tracks
 * - Beveled 3D sawtooth rumble curbs with crisp sun highlights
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
      uHorizonColor: { value: new THREE.Color(theme.skyHorizon) },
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
      attribute float aCurvature;

      varying vec2 vUv;
      varying vec3 vWorldPos;
      varying vec3 vNormalW;
      varying float vCurv;

      void main() {
        vUv = uv;
        vCurv = aCurvature;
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
      uniform vec3 uHorizonColor;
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
      varying float vCurv;

      float hash21(vec2 p) {
        p = fract(p * vec2(123.34, 456.21));
        p += dot(p, p + 45.32);
        return fract(p.x * p.y);
      }

      // Smooth bilinear value noise (eliminates chunky block pixels on road/ice/gravel!)
      float vnoise(vec2 p) {
        vec2 i = floor(p);
        vec2 f = fract(p);
        vec2 u = f * f * (3.0 - 2.0 * f);
        float a = hash21(i);
        float b = hash21(i + vec2(1.0, 0.0));
        float c = hash21(i + vec2(0.0, 1.0));
        float d = hash21(i + vec2(1.0, 1.0));
        return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
      }

      float fbm2(vec2 p) {
        return vnoise(p) * 0.65 + vnoise(p * 2.17 + vec2(7.3, 13.1)) * 0.35;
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

        // Smooth surface transition weights (Asphalt / Gravel / Snow-Ice / Mixed Rally)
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

        // Multi-scale smooth organic surface grain (crisp fine asphalt aggregate, natural dirt & frosted ice)
        float macroNoise = fbm2(vec2(u * 4.5, s * 0.16));
        float midNoise = fbm2(vec2(u * 14.0, s * 0.72));
        float fineGrain = (vnoise(vec2(u * 52.0, s * 3.8)) - 0.5) * 0.09;
        float longitudinalStreak = (vnoise(vec2(u * 26.0, s * 0.12)) - 0.5) * 0.08;

        // Curvature-shifted racing groove: hugs the inside apex of every turn!
        float apexShift = clamp(-vCurv * 18.0, -0.58, 0.58);
        float idealU = u - apexShift;
        float dualWheelTrack =
          exp(-pow((idealU - 0.18) * 5.2, 2.0)) +
          exp(-pow((idealU + 0.18) * 5.2, 2.0));
        float rubberBand = clamp(dualWheelTrack * (0.65 + clamp(abs(vCurv) * 28.0, 0.0, 0.65)), 0.0, 1.0);
        // Subtle twin straight-line tire grooves too
        float straightGroove = exp(-pow((absU - 0.34) * 5.0, 2.0)) * 0.55;
        float totalGroove = clamp(max(rubberBand, straightGroove), 0.0, 1.0);

        // 1. Crisp race tarmac with subtle longitudinal aggregate & dark rubberized apex line
        vec3 asphaltCol = uAsphaltColor * (0.96 + (macroNoise - 0.5) * 0.08 + fineGrain + longitudinalStreak * 0.5);
        asphaltCol *= (1.0 - totalGroove * 0.16);
        // Slightly lighter dusty tarmac shoulders near edges
        asphaltCol = mix(asphaltCol, asphaltCol * 1.12, smoothstep(0.76, 0.96, absU) * 0.45);

        // 2. Warm terracotta/ochre rally gravel with smooth packed tire ruts & sunlit pebbles
        vec3 gravelBase = mix(vec3(0.70, 0.44, 0.25), vec3(0.46, 0.27, 0.15), totalGroove * 0.72);
        gravelBase = mix(gravelBase, vec3(0.84, 0.60, 0.36), smoothstep(0.68, 0.98, absU) * 0.52);
        float pebbleSpeck = (vnoise(vec2(u * 42.0, s * 2.8)) - 0.5) * 0.16;
        vec3 gravelCol = gravelBase * (0.92 + macroNoise * 0.18 + pebbleSpeck + longitudinalStreak * 0.7);

        // 3. Silky Arctic snow & gleaming packed blue glacier ice tracks (zero pixel squares!)
        vec3 snowDrift = mix(vec3(0.84, 0.92, 0.99), vec3(0.94, 0.98, 1.0), smoothstep(0.55, 0.95, absU));
        vec3 packedIce = mix(vec3(0.42, 0.72, 0.92), vec3(0.58, 0.82, 0.96), midNoise);
        vec3 iceCol = mix(snowDrift, packedIce, clamp(totalGroove * 0.78 + (1.0 - macroNoise) * 0.22, 0.0, 1.0));
        // Subtle crystalline ice scratch glints along direction of travel
        float iceScratches = smoothstep(0.68, 0.92, vnoise(vec2(u * 38.0, s * 0.45))) * 0.08;
        iceCol += vec3(0.65, 0.92, 1.0) * iceScratches;

        vec3 roadCol = mix(asphaltCol, gravelCol, gravelW);
        roadCol = mix(roadCol, iceCol, iceW);

        // Anti-aliased solid edge stripes & dashed center divider (faded on pure gravel/ice)
        float edgeStripe = smoothstep(0.905 - fwU, 0.905 + fwU, absU) * (1.0 - smoothstep(0.968 - fwU, 0.968 + fwU, absU));
        float dashPhase = fract(s / 14.0);
        float fwS = max(fwidth(s / 14.0), 0.005);
        float dashMask = smoothstep(0.0, fwS, dashPhase) * (1.0 - smoothstep(0.44 - fwS, 0.44 + fwS, dashPhase));
        float centerLine = (1.0 - smoothstep(0.017 - fwU, 0.017 + fwU, absU)) * dashMask * 0.82;
        float lineVisibility = 1.0 - looseW * 0.80;

        // Painted checkered start/finish strip at s in [0, 5.5]
        float inStart = step(sWrap, 5.5) * step(absU, 0.98);
        // Painted staggered F1/arcade starting grid boxes behind s = 0 (last 65m before line)
        float distBehindLine = uTrackLength - sWrap;
        float gridPaint = 0.0;
        if (distBehindLine > 6.5 && distBehindLine < 68.0 && absU < 0.82 && looseW < 0.65) {
          float colSide = u < 0.0 ? -1.0 : 1.0;
          float laneCenterU = colSide * 0.34;
          float rowOffset = colSide > 0.0 ? 2.0 : 0.0;
          float cellS = mod(distBehindLine - 8.0 - rowOffset, 7.4);
          float inBoxU = abs(u - laneCenterU);
          // Crisp painted front bar + side brackets of each grid slot
          float frontBar = step(0.0, cellS) * step(cellS, 0.35) * step(inBoxU, 0.19);
          float sideBars = step(0.0, cellS) * step(cellS, 2.2) * step(0.155, inBoxU) * step(inBoxU, 0.195);
          gridPaint = clamp(frontBar + sideBars, 0.0, 1.0) * 0.72 * lineVisibility;
        }

        if (inStart > 0.5) {
          float cx = floor((u + 1.0) * 8.0);
          float cy = floor(sWrap * 0.9);
          float chk = mod(cx + cy, 2.0);
          roadCol = mix(vec3(0.07, 0.08, 0.11), vec3(0.98, 0.99, 1.0), chk);
        } else {
          float paintMask = clamp((edgeStripe + centerLine) * lineVisibility + gridPaint, 0.0, 1.0);
          roadCol = mix(roadCol, uLineColor, paintMask);
        }

        // Crisp 3D beveled sawtooth rumble curbs on |u| > 1.0
        float curbMask = smoothstep(1.0 - fwU, 1.0 + fwU, absU);
        float curbPhase = fract(s / 5.5);
        float curbStripe = step(0.5, curbPhase);
        vec3 curbCol = mix(uCurbA, uCurbB, curbStripe);
        // Subtle 3D ridge bevel along each painted curb block + inner/outer bevel shading
        float blockSeam = smoothstep(0.0, 0.05, curbPhase) * (1.0 - smoothstep(0.95, 1.0, curbPhase));
        float innerBevel = smoothstep(1.0, 1.05, absU) * (1.0 - smoothstep(1.05, 1.10, absU));
        float outerLip = smoothstep(1.13, 1.18, absU);
        curbCol *= (0.92 + 0.10 * blockSeam + 0.10 * innerBevel - outerLip * 0.28);

        vec3 baseCol = mix(roadCol, curbCol, curbMask);

        // Wet puddle sheen mask on wet asphalt (Neo-Tokyo / Frost / Fantasy)
        float puddleRaw = fbm2(vec2(u * 2.2, s * 0.065));
        float puddleMask = smoothstep(0.46, 0.66, puddleRaw) * smoothstep(0.35, 0.75, uWetness) * (1.0 - gravelW) * (1.0 - curbMask);

        // Stylized arcade road lighting
        float ndotl = max(dot(N, L), 0.0);
        vec3 shadowTone = mix(vec3(0.38, 0.48, 0.74), vec3(0.20, 0.24, 0.44), uIsNight);
        vec3 light = mix(shadowTone, uSunColor * 1.15, smoothstep(0.0, 0.72, ndotl));
        light = mix(light, light * 0.74, uIsNight * (1.0 - iceW * 0.35));

        vec3 H = normalize(L + V);
        float effWetness = clamp(mix(uWetness, 0.04, gravelW) + iceW * 0.58 + puddleMask * 0.42, 0.0, 1.0);
        float shininess = mix(24.0, 96.0, effWetness);
        float spec = pow(max(dot(N, H), 0.0), shininess) * mix(0.18, 1.15, effWetness) * (1.0 - curbMask * 0.5);

        // Grazing Fresnel sky/horizon mirror reflection on wet tarmac puddles & glacier ice
        float fresnel = pow(1.0 - max(dot(N, V), 0.0), 3.0);
        vec3 reflTint = mix(uSkyColor, uHorizonColor, 0.45 + 0.35 * uIsNight);
        vec3 wetReflect = reflTint * fresnel * (effWetness * 0.52 + puddleMask * 0.55) * (1.0 - curbMask * 0.65);

        // Glowing neon lane strips on Neo-Tokyo & Fantasy circuits (feeds multi-pass Kawase bloom!)
        vec3 nightGlow = uLineColor * (edgeStripe * 0.78 + centerLine * 0.48) * uIsNight * lineVisibility;

        vec3 col = baseCol * light + uSunColor * spec + wetReflect + nightGlow;

        // OutRun sun-scattered aerial fog
        float dist = length(cameraPosition - vWorldPos);
        float fogFactor = 1.0 - exp(-pow(dist * uFogDensity, 1.42));
        float sunScatter = pow(max(dot(-V, L), 0.0), 6.0) * (1.0 - uIsNight * 0.55);
        vec3 scatteredFog = mix(uFogColor, uSunColor * 0.95 + uFogColor * 0.25, sunScatter * 0.34);
        col = mix(col, scatteredFog, clamp(fogFactor, 0.0, 0.92));

        gl_FragColor = vec4(col, 1.0);
      }
    `,
  });
}

/**
 * Procedural Sega Blue Sky dome with glowing sun disc, halo, sun-rimmed cumulus cloud layers,
 * shimmering Aurora Borealis curtains, and crisp night starfields.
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

        // Bold 3-stop Sega blue-sky gradient with warm horizon sun-glow
        vec3 col = mix(uHorizon, uMid, smoothstep(0.0, 0.26, h));
        col = mix(col, uZenith, smoothstep(0.20, 0.84, h));

        vec3 sunD = normalize(uSunDir);
        float sunDot = max(dot(d, sunD), 0.0);
        float halo = pow(sunDot, 10.0) * 0.42 + pow(sunDot, 95.0) * 0.88;
        float disc = smoothstep(0.9970, 0.9985, sunDot);
        col += uSunColor * (halo + disc * 1.95);

        // Shimmering multi-curtain Aurora Borealis / Cyber Horizon ribbons (Frost & Fantasy cups)
        if (uAurora > 0.5 && d.y > 0.04) {
          float az = atan(d.z, d.x);
          float wave = sin(az * 3.0 + uTime * 0.28) * 0.45 + sin(az * 7.0 - uTime * 0.19) * 0.22;
          vec2 aurUv = vec2(az * 1.85 + uTime * 0.05, d.y * 2.4 + wave * 0.35);
          float ribbon = fbm(aurUv * vec2(1.6, 0.9));
          float rays = smoothstep(0.38, 0.78, sin(az * 26.0 + ribbon * 6.5 + uTime * 0.65) * 0.5 + 0.5);
          float bandMask = smoothstep(0.05, 0.22, d.y) * (1.0 - smoothstep(0.50, 0.84, d.y));
          float curtain = smoothstep(0.42, 0.70, ribbon) * bandMask * (0.55 + 0.45 * rays);
          vec3 aurCol = mix(uAuroraColorA, uAuroraColorB, smoothstep(0.14, 0.58, d.y));
          col += aurCol * curtain * 0.95;
        }

        // Two-layer crisp Sega sunlit arcade cumulus clouds with warm golden silver-lining
        if (d.y > 0.02) {
          vec2 cloudUv = d.xz / (d.y + 0.24) * 1.38 + vec2(uTime * 0.011, uTime * 0.004);
          float c1 = fbm(cloudUv);
          float c2 = fbm(cloudUv * 1.9 + vec2(-uTime * 0.006, 4.2));
          float c = c1 * 0.72 + c2 * 0.28;
          float cloudBand = smoothstep(0.50, 0.61, c) * smoothstep(0.02, 0.15, d.y) * (1.0 - smoothstep(0.62, 0.92, d.y));
          float cloudTop = smoothstep(0.54, 0.72, c);
          vec3 cloudLight = mix(mix(vec3(0.98, 0.99, 1.0), uSunColor, 0.24), vec3(0.36, 0.25, 0.58), uIsNight);
          vec3 cloudShadow = mix(mix(uMid * 0.82 + vec3(0.28), vec3(0.64, 0.82, 0.98), 0.5), vec3(0.14, 0.12, 0.30), uIsNight);
          vec3 cloudCol = mix(cloudShadow, cloudLight, cloudTop);
          // Warm backlit sun-rim along clouds near the sun
          cloudCol += uSunColor * pow(sunDot, 7.0) * (1.0 - cloudTop * 0.5) * 0.45 * (1.0 - uIsNight * 0.5);
          col = mix(col, cloudCol, cloudBand * mix(0.88, 0.42, uIsNight));
        }

        // Crisp starfield for night tracks
        if (uIsNight > 0.5 && d.y > 0.10) {
          vec2 starGrid = floor(d.xz / (d.y + 0.1) * 96.0);
          float star = step(0.993, hash(starGrid)) * smoothstep(0.10, 0.38, d.y);
          float twinkle = 0.75 + 0.25 * sin(uTime * 3.0 + hash(starGrid + 19.0) * 30.0);
          col += vec3(0.88, 0.94, 1.0) * star * twinkle * 1.05;
        }

        gl_FragColor = vec4(col, 1.0);
      }
    `,
  });
}

/**
 * Additive glowing ribbon shader for brake-light trails, boost flames, and night headlight cones.
 * uv.x in [0..1] fades along trail length; uv.y in [0..1] creates a bright hot core fading to soft edges.
 */
export function createTrailRibbonMaterial(opts?: {
  color?: string | number;
  opacity?: number;
  coreBoost?: number;
}): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    side: THREE.DoubleSide,
    uniforms: {
      uColor: { value: new THREE.Color(opts?.color ?? '#ff2e2e') },
      uOpacity: { value: opts?.opacity ?? 0.85 },
      uCoreBoost: { value: opts?.coreBoost ?? 1.45 },
    },
    vertexShader: /* glsl */ `
      varying vec2 vUv;
      varying float vAlpha;
      attribute float aAlpha;
      void main() {
        vUv = uv;
        vAlpha = aAlpha;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      uniform vec3 uColor;
      uniform float uOpacity;
      uniform float uCoreBoost;
      varying vec2 vUv;
      varying float vAlpha;
      void main() {
        float edge = 1.0 - abs(vUv.y * 2.0 - 1.0);
        float core = pow(clamp(edge, 0.0, 1.0), 1.6);
        float alpha = core * clamp(vAlpha, 0.0, 1.0) * uOpacity;
        if (alpha < 0.01) discard;
        vec3 col = mix(uColor, vec3(1.0, 0.97, 0.92), core * 0.45) * uCoreBoost;
        gl_FragColor = vec4(col * alpha, alpha);
      }
    `,
  });
}

/**
 * Crisp alpha-faded polygon-offset material for persistent drift tire skidmarks & dirt/snow tracks.
 */
export function createSkidmarkMaterial(): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    transparent: true,
    depthWrite: false,
    polygonOffset: true,
    polygonOffsetFactor: -2,
    polygonOffsetUnits: -2,
    side: THREE.DoubleSide,
    vertexShader: /* glsl */ `
      attribute vec4 aColorAlpha;
      varying vec4 vColAlpha;
      void main() {
        vColAlpha = aColorAlpha;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      varying vec4 vColAlpha;
      void main() {
        if (vColAlpha.a < 0.01) discard;
        gl_FragColor = vColAlpha;
      }
    `,
  });
}

/**
 * Multi-pass Kawase Bloom Pass 1: selective bright-emissive / highlight extraction
 * Preserves saturated brake lights, neon arches, boost flames & sun glints without washing out blue skies.
 */
export function createBloomExtractMaterial(): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    depthTest: false,
    depthWrite: false,
    uniforms: {
      tDiffuse: { value: null },
      uThreshold: { value: 0.84 },
      uSoftKnee: { value: 0.32 },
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
      uniform float uThreshold;
      uniform float uSoftKnee;
      varying vec2 vUv;

      void main() {
        vec3 col = texture2D(tDiffuse, vUv).rgb;
        // Favor saturated emissives (red tail lamps, cyan/magenta neon) as well as pure bright highlights
        float peak = max(col.r, max(col.g, col.b));
        float luma = dot(col, vec3(0.2126, 0.7152, 0.0722));
        float br = mix(luma, peak, 0.65);
        float knee = uThreshold * uSoftKnee + 0.0001;
        float soft = clamp(br - uThreshold + knee, 0.0, 2.0 * knee);
        soft = (soft * soft) / (4.0 * knee);
        float contrib = max(soft, br - uThreshold) / max(br, 0.0001);
        gl_FragColor = vec4(col * clamp(contrib, 0.0, 1.8), 1.0);
      }
    `,
  });
}

/**
 * Multi-pass Kawase Bloom Pass 2/3: ultra-fast 4-tap diagonal Kawase blur kernel.
 * 3 cascaded passes at quarter/eighth resolution produce silky glowing arcade halation at <0.25ms GPU cost.
 */
export function createKawaseBlurMaterial(): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    depthTest: false,
    depthWrite: false,
    uniforms: {
      tDiffuse: { value: null },
      uTexelSize: { value: new THREE.Vector2(1 / 320, 1 / 180) },
      uOffset: { value: 1.5 },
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
      uniform vec2 uTexelSize;
      uniform float uOffset;
      varying vec2 vUv;

      void main() {
        vec2 d = uTexelSize * uOffset;
        vec3 c = texture2D(tDiffuse, vUv + vec2(-d.x, -d.y)).rgb;
        c += texture2D(tDiffuse, vUv + vec2( d.x, -d.y)).rgb;
        c += texture2D(tDiffuse, vUv + vec2(-d.x,  d.y)).rgb;
        c += texture2D(tDiffuse, vUv + vec2( d.x,  d.y)).rgb;
        gl_FragColor = vec4(c * 0.25, 1.0);
      }
    `,
  });
}

/**
 * Full-screen composite post-processing shader:
 * - Default ("Sharp Arcade"): composites true multi-pass Kawase bloom (`tBloom`), subtle boost-edge
 *   chromatic punch, high-speed arcade radial speedlines, ACES filmic tone-mapping & Sega vibrance.
 * - Toggleable ("Retro '94 / CRT"): 320p pixel grid, 4x4 Bayer ordered dithering, CRT scanlines & phosphor vignette.
 */
export function createPostProcessMaterial(): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    depthTest: false,
    depthWrite: false,
    uniforms: {
      tDiffuse: { value: null },
      tBloom: { value: null },
      uHasBloom: { value: 0.0 },
      uBloomStrength: { value: 0.62 },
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
      uniform sampler2D tBloom;
      uniform float uHasBloom;
      uniform float uBloomStrength;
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

        vec2 centered = uv - 0.5;
        float r = length(centered);

        // Subtle crisp radial chromatic-aberration punch at periphery ONLY during active drift boost
        vec3 col;
        if (uBoostFactor > 0.05 && uRetro < 0.5 && uReducedMotion < 0.5) {
          vec2 caOff = centered * (0.0045 * uBoostFactor * smoothstep(0.18, 0.72, r));
          col.r = texture2D(tDiffuse, uv + caOff).r;
          col.g = texture2D(tDiffuse, uv).g;
          col.b = texture2D(tDiffuse, uv - caOff).b;
        } else {
          col = texture2D(tDiffuse, uv).rgb;
        }

        // Composite true multi-pass Kawase bloom (or fallback 4-tap highlight glow when uHasBloom == 0)
        if (uHasBloom > 0.5) {
          vec3 bloom = texture2D(tBloom, uv).rgb;
          col += bloom * (uBloomStrength + uBoostFactor * 0.28);
        } else {
          vec2 texel = 2.2 / max(uResolution, vec2(1.0));
          vec3 s1 = texture2D(tDiffuse, uv + vec2(texel.x, texel.y)).rgb;
          vec3 s2 = texture2D(tDiffuse, uv + vec2(-texel.x, texel.y)).rgb;
          vec3 s3 = texture2D(tDiffuse, uv + vec2(texel.x, -texel.y)).rgb;
          vec3 s4 = texture2D(tDiffuse, uv + vec2(-texel.x, -texel.y)).rgb;
          vec3 bloomSample = max(vec3(0.0), (s1 + s2 + s3 + s4) * 0.25 - vec3(0.82));
          col += bloomSample * (0.48 + uBoostFactor * 0.35);
        }

        // High-speed arcade radial speedlines near screen periphery
        if (uSpeedFactor > 0.05 && uReducedMotion < 0.5) {
          float angle = atan(centered.y, centered.x);
          float rays = sin(angle * 48.0 + sin(uTime * 3.6) * 0.45) * 0.5 + 0.5;
          float pulse = sin(r * 18.0 - uTime * 26.0) * 0.35 + 0.65;
          float streak = pow(rays, 11.0) * pulse * smoothstep(0.38, 0.74, r) * uSpeedFactor;
          col += vec3(0.88, 0.96, 1.0) * streak * (0.14 + uBoostFactor * 0.26);
        }

        // ACES filmic tone-mapping + hyper-crisp Sega arcade vibrance
        col = acesFilm(col * 1.07);
        float luma = dot(col, vec3(0.299, 0.587, 0.114));
        col = mix(vec3(luma), col, 1.14);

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
          float vig = 1.0 - smoothstep(0.56, 0.96, r) * 0.11;
          col *= vig;
        }

        gl_FragColor = vec4(clamp(col, 0.0, 1.0), 1.0);
      }
    `,
  });
}
