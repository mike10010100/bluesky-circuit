import type { CarMeshBatcher } from './geometry';
import type { CarMaterials } from './types';

export function sculptTuner(b: CarMeshBatcher, m: CarMaterials): void {
  // 1. Deep front JDM drift splitter, canards & lower aero skirts
  b.tapered(
    {
      zFront: -2.24,
      zBack: 2.16,
      yBottomFront: 0.16,
      yBottomBack: 0.17,
      wBottomFront: 2.02,
      wBottomBack: 2.02,
      yTopFront: 0.24,
      yTopBack: 0.25,
      wTopFront: 2.06,
      wTopBack: 2.04,
    },
    m.dark,
  );

  // 2. Sculpted JDM widebody coupe silhouette (tapered hood + sleek beltline + ducked rear deck)
  b.profile(
    [
      [-2.16, 0.24],
      [2.14, 0.25],
      [2.16, 0.8],
      [1.56, 0.84],
      [-0.86, 0.8],
      [-1.82, 0.66],
      [-2.18, 0.48],
    ],
    1.94,
    m.primary,
    (z, y) => {
      const topTaper = y > 0.56 ? 1.0 - (y - 0.56) * 0.26 : 1.0;
      const frontTaper = z < -1.65 ? 1.0 - (-1.65 - z) * 0.14 : 1.0;
      return topTaper * frontTaper;
    },
  );

  // 3. Flared widebody overfenders (front & rear sculpted blisters!) + hot accent skirt stripe
  for (const s of [-1, 1] as const) {
    // Front widebody blister flare
    b.tapered(
      {
        zFront: -1.82,
        zBack: -0.78,
        yBottomFront: 0.26,
        yBottomBack: 0.26,
        wBottomFront: 0.18,
        wBottomBack: 0.2,
        yTopFront: 0.68,
        yTopBack: 0.74,
        wTopFront: 0.12,
        wTopBack: 0.14,
        xOffset: s * 0.99,
      },
      m.primary,
    );
    // Rear widebody overfender flare
    b.tapered(
      {
        zFront: 0.74,
        zBack: 1.84,
        yBottomFront: 0.26,
        yBottomBack: 0.28,
        wBottomFront: 0.22,
        wBottomBack: 0.2,
        yTopFront: 0.76,
        yTopBack: 0.76,
        wTopFront: 0.14,
        wTopBack: 0.12,
        xOffset: s * 1.0,
      },
      m.primary,
    );
    // Front bumper drift canards & neon/accent rocker trim
    b.box(0.14, 0.04, 0.24, s * 0.98, 0.34, -2.02, m.accent, 0.2);
    b.box(0.05, 0.09, 3.65, s * 0.98, 0.34, -0.02, m.accent);
  }

  // 4. Recessed front intercooler mouth + gleaming metallic core + bright front tow hook!
  b.box(1.12, 0.28, 0.14, 0, 0.38, -2.14, m.dark);
  b.box(0.92, 0.2, 0.1, 0, 0.38, -2.12, m.chrome);
  // Subtle horizontal intercooler core fins
  b.box(0.88, 0.025, 0.12, 0, 0.42, -2.13, m.dark);
  b.box(0.88, 0.025, 0.12, 0, 0.34, -2.13, m.dark);
  // Bright JDM front tow hook ring offset to right side
  b.box(0.11, 0.04, 0.14, 0.62, 0.28, -2.24, m.accent);
  // Carbon hood extraction vent
  b.tapered(
    {
      zFront: -1.56,
      zBack: -1.04,
      yBottomFront: 0.7,
      yBottomBack: 0.78,
      wBottomFront: 0.56,
      wBottomBack: 0.64,
      yTopFront: 0.74,
      yTopBack: 0.82,
      wTopFront: 0.52,
      wTopBack: 0.6,
    },
    m.dark,
  );

  // 5. Sloped windshield & fastback rear glass coupe greenhouse
  b.tapered(
    {
      zFront: -0.92,
      zBack: 1.38,
      yBottomFront: 0.78,
      yBottomBack: 0.82,
      wBottomFront: 1.56,
      wBottomBack: 1.5,
      yTopFront: 1.24,
      yTopBack: 1.24,
      wTopFront: 1.24,
      wTopBack: 1.18,
      zTopFront: -0.24,
      zTopBack: 0.54,
    },
    m.glass,
  );
  b.tapered(
    {
      zFront: -0.26,
      zBack: 0.56,
      yBottomFront: 1.22,
      yBottomBack: 1.22,
      wBottomFront: 1.24,
      wBottomBack: 1.18,
      yTopFront: 1.3,
      yTopBack: 1.29,
      wTopFront: 1.14,
      wTopBack: 1.08,
    },
    m.secondary,
  );

  // 6. Tall carbon GT drift wing + swan-neck uprights & hot endplates
  b.box(1.94, 0.07, 0.36, 0, 1.24, 1.92, m.dark, 0.09);
  for (const s of [-1, 1] as const) {
    b.box(0.06, 0.44, 0.24, s * 0.66, 1.02, 1.9, m.dark, 0.12);
    b.profile(
      [
        [1.7, 1.12],
        [2.16, 1.14],
        [2.18, 1.38],
        [1.76, 1.34],
      ],
      0.05,
      m.accent,
      undefined,
      s * 0.97,
    );
  }

  // 7. Dual angled titanium exhaust cannons + aggressive rear diffuser
  b.box(1.56, 0.18, 0.24, 0, 0.26, 2.08, m.dark);
  for (const s of [-1, 1] as const) {
    b.cylinder(
      0.075,
      0.082,
      0.34,
      6,
      s * 0.54,
      0.3,
      2.12,
      m.titanium,
      Math.PI / 2 - 0.16,
      s * 0.14,
    );
  }

  // 8. Sharp angular JDM headlights & recessed twin tail lamps
  for (const s of [-1, 1] as const) {
    b.box(0.46, 0.14, 0.09, s * 0.64, 0.62, -2.14, m.headlight, 0, s * -0.14);
    b.box(0.58, 0.18, 0.09, s * 0.58, 0.66, 2.15, m.brakeLight);
  }

  // 9. Crisp JDM drift number plates (hood + both doors)
  b.decal(0.44, 0.44, 0, 0.77, -1.26, 'hood', m.decal, -0.14);
  b.decal(0.44, 0.44, 0.99, 0.56, 0.06, 'right', m.decal, 0, 0, 0.1);
  b.decal(0.44, 0.44, -0.99, 0.56, 0.06, 'left', m.decal, 0, 0, -0.1);
}

export function sculptMuscle(b: CarMeshBatcher, m: CarMaterials): void {
  // 1. Aggressive lower chin spoiler & dark under-sill rocker
  b.tapered(
    {
      zFront: -2.3,
      zBack: 2.26,
      yBottomFront: 0.18,
      yBottomBack: 0.2,
      wBottomFront: 1.94,
      wBottomBack: 1.98,
      yTopFront: 0.28,
      yTopBack: 0.3,
      wTopFront: 1.98,
      wTopBack: 2.0,
    },
    m.dark,
  );

  // 2. Sculpted classic fastback pony body with muscular rear haunch kick-up!
  b.profile(
    [
      [-2.28, 0.28],
      [2.24, 0.3],
      [2.26, 0.84],
      [1.36, 0.92],
      [0.42, 0.84],
      [-0.86, 0.84],
      [-2.2, 0.74],
      [-2.28, 0.46],
    ],
    1.98,
    m.primary,
    (z, y) => {
      const tumble = y > 0.62 ? 1.0 - (y - 0.62) * 0.22 : 1.0;
      const cokeBottle = z > -0.35 && z < 0.65 ? 0.96 : 1.02;
      return tumble * cokeBottle;
    },
  );

  // Bold twin white full-length racing stripes (hood + trunk!)
  for (const sx of [-0.24, 0.24]) {
    b.tapered(
      {
        zFront: -2.18,
        zBack: -0.84,
        yBottomFront: 0.74,
        yBottomBack: 0.84,
        wBottomFront: 0.24,
        wBottomBack: 0.24,
        yTopFront: 0.76,
        yTopBack: 0.86,
        wTopFront: 0.24,
        wTopBack: 0.24,
        xOffset: sx,
      },
      m.secondary,
    );
    b.box(0.24, 0.03, 0.86, sx, 0.88, 1.8, m.secondary, -0.08);
  }

  // 3. Exposed gleaming chrome V8 supercharger blower + crimson triple butterfly scoop!
  b.tapered(
    {
      zFront: -1.48,
      zBack: -0.86,
      yBottomFront: 0.78,
      yBottomBack: 0.82,
      wBottomFront: 0.5,
      wBottomBack: 0.54,
      yTopFront: 1.02,
      yTopBack: 1.02,
      wTopFront: 0.46,
      wTopBack: 0.48,
    },
    m.chrome,
  );
  // Chrome bug-catcher intake hat
  b.tapered(
    {
      zFront: -1.62,
      zBack: -0.96,
      yBottomFront: 1.02,
      yBottomBack: 1.02,
      wBottomFront: 0.52,
      wBottomBack: 0.42,
      yTopFront: 1.18,
      yTopBack: 1.14,
      wTopFront: 0.48,
      wTopBack: 0.36,
    },
    m.chrome,
  );
  // Recessed dark intake throat + 3 glowing crimson butterfly valves!
  b.box(0.46, 0.13, 0.06, 0, 1.1, -1.62, m.dark);
  for (const bx of [-0.14, 0.0, 0.14]) {
    b.box(0.1, 0.1, 0.07, bx, 1.1, -1.64, m.accent);
  }

  // 4. Sculpted sloped fastback greenhouse + iconic stepped rear window louvers!
  b.tapered(
    {
      zFront: -0.86,
      zBack: 1.66,
      yBottomFront: 0.82,
      yBottomBack: 0.88,
      wBottomFront: 1.56,
      wBottomBack: 1.52,
      yTopFront: 1.28,
      yTopBack: 1.28,
      wTopFront: 1.28,
      wTopBack: 1.22,
      zTopFront: -0.22,
      zTopBack: 0.56,
    },
    m.glass,
  );
  b.tapered(
    {
      zFront: -0.24,
      zBack: 0.58,
      yBottomFront: 1.26,
      yBottomBack: 1.26,
      wBottomFront: 1.28,
      wBottomBack: 1.22,
      yTopFront: 1.33,
      yTopBack: 1.32,
      wTopFront: 1.2,
      wTopBack: 1.14,
    },
    m.primary,
  );
  for (const sx of [-0.24, 0.24]) {
    b.box(0.24, 0.03, 0.82, sx, 1.335, 0.16, m.secondary);
  }
  // 4 crisp stepped dark fastback rear window louvers!
  for (let i = 0; i < 4; i++) {
    const lz = 0.74 + i * 0.24;
    const ly = 1.22 - i * 0.095;
    b.box(1.18 + i * 0.04, 0.045, 0.16, 0, ly, lz, m.dark, -0.34);
  }

  // 5. Recessed dark front grille with quad glowing headlights
  b.box(1.78, 0.28, 0.1, 0, 0.58, -2.26, m.dark);
  for (const hx of [-0.72, -0.46, 0.46, 0.72]) {
    b.box(0.18, 0.18, 0.09, hx, 0.58, -2.29, m.headlight);
  }
  // Chrome front & rear muscle bumper blades
  b.box(1.94, 0.09, 0.12, 0, 0.36, -2.3, m.chrome);
  b.box(1.94, 0.09, 0.12, 0, 0.38, 2.28, m.chrome);

  // 6. Sculpted rear ducktail lip, tri-bar muscle tail lamps & dual chrome exhausts!
  b.tapered(
    {
      zFront: 2.04,
      zBack: 2.3,
      yBottomFront: 0.84,
      yBottomBack: 0.84,
      wBottomFront: 1.88,
      wBottomBack: 1.86,
      yTopFront: 0.88,
      yTopBack: 1.0,
      wTopFront: 1.86,
      wTopBack: 1.82,
    },
    m.dark,
  );
  b.box(1.8, 0.24, 0.08, 0, 0.62, 2.24, m.dark);
  for (const tx of [-0.72, -0.54, -0.36, 0.36, 0.54, 0.72]) {
    b.box(0.11, 0.18, 0.09, tx, 0.62, 2.27, m.brakeLight);
  }
  for (const s of [-1, 1] as const) {
    b.cylinder(0.068, 0.072, 0.3, 6, s * 0.52, 0.28, 2.22, m.chrome, Math.PI / 2);
  }

  // 7. Classic racing number roundels on doors
  b.decal(0.46, 0.46, 1.0, 0.58, 0.12, 'right', m.decal, 0, 0, 0.06);
  b.decal(0.46, 0.46, -1.0, 0.58, 0.12, 'left', m.decal, 0, 0, -0.06);
}

export function sculptStockcar(b: CarMeshBatcher, m: CarMaterials): void {
  // 1. Low-drag NASCAR front valence air dam & secondary lower livery skirt
  b.tapered(
    {
      zFront: -2.28,
      zBack: 2.24,
      yBottomFront: 0.15,
      yBottomBack: 0.18,
      wBottomFront: 1.96,
      wBottomBack: 1.98,
      yTopFront: 0.34,
      yTopBack: 0.36,
      wTopFront: 1.98,
      wTopBack: 2.0,
    },
    m.secondary,
  );

  // 2. Smooth sculpted superspeedway stock-car wedge body (Daytona USA Hornet vibes!)
  b.profile(
    [
      [-2.26, 0.3],
      [2.24, 0.32],
      [2.24, 0.84],
      [1.3, 0.86],
      [-0.86, 0.84],
      [-1.92, 0.66],
      [-2.26, 0.44],
    ],
    1.98,
    m.primary,
    (z, y) => {
      const topPinch = y > 0.58 ? 1.0 - (y - 0.58) * 0.24 : 1.0;
      const noseRound = z < -1.7 ? 1.0 - (-1.7 - z) * 0.18 : 1.0;
      return topPinch * noseRound;
    },
  );

  // Bold NASCAR side racing stripe & dark nose grille air-duct decal
  for (const s of [-1, 1] as const) {
    b.box(0.05, 0.14, 3.82, s * 0.99, 0.44, 0.0, m.accent);
    // Side NASCAR boom-tube exhaust ports emerging under both rocker panels!
    b.cylinder(0.055, 0.055, 0.28, 6, s * 0.96, 0.22, 0.36, m.titanium, 0, s * 0.45, Math.PI / 2);
  }
  b.box(1.1, 0.13, 0.08, 0, 0.28, -2.26, m.dark);

  // 3. Heavily raked aero stock-car greenhouse + bold roof + driver window net!
  b.tapered(
    {
      zFront: -0.96,
      zBack: 1.56,
      yBottomFront: 0.82,
      yBottomBack: 0.84,
      wBottomFront: 1.6,
      wBottomBack: 1.56,
      yTopFront: 1.28,
      yTopBack: 1.28,
      wTopFront: 1.32,
      wTopBack: 1.28,
      zTopFront: -0.2,
      zTopBack: 0.64,
    },
    m.glass,
  );
  b.tapered(
    {
      zFront: -0.22,
      zBack: 0.66,
      yBottomFront: 1.26,
      yBottomBack: 1.26,
      wBottomFront: 1.32,
      wBottomBack: 1.28,
      yTopFront: 1.34,
      yTopBack: 1.33,
      wTopFront: 1.24,
      wTopBack: 1.2,
    },
    m.secondary,
  );
  // Driver-side safety window net mesh bars (-X window!)
  for (let i = 0; i < 3; i++) {
    const wy = 0.94 + i * 0.11;
    const wx = -0.75 + i * 0.04;
    b.box(0.03, 0.025, 0.66, wx, wy, 0.06, m.dark);
  }
  for (const wz of [-0.12, 0.1, 0.3]) {
    b.strut(-0.76, 0.88, wz, -0.66, 1.24, wz, 0.015, m.dark, 4);
  }

  // 4. Steep contoured NASCAR superspeedway ducktail spoiler blade + brace struts!
  b.box(1.88, 0.3, 0.07, 0, 0.96, 2.2, m.secondary, -0.44);
  for (const sx of [-0.66, 0.0, 0.66]) {
    b.box(0.04, 0.22, 0.22, sx, 0.9, 2.1, m.dark);
  }

  // 5. Flush racing headlight & tail-light graphic clusters
  for (const s of [-1, 1] as const) {
    b.tapered(
      {
        zFront: -2.2,
        zBack: -1.96,
        yBottomFront: 0.44,
        yBottomBack: 0.56,
        wBottomFront: 0.42,
        wBottomBack: 0.44,
        yTopFront: 0.5,
        yTopBack: 0.6,
        wTopFront: 0.38,
        wTopBack: 0.4,
        xOffset: s * 0.62,
      },
      m.headlight,
    );
    b.box(0.58, 0.16, 0.08, s * 0.58, 0.64, 2.24, m.brakeLight);
  }

  // 6. Bold Daytona-style NASCAR racing numbers on HOOD, ROOF, AND BOTH DOORS!
  b.decal(0.66, 0.66, 0, 0.77, -1.42, 'hood', m.decal, -0.17);
  b.decal(0.62, 0.62, 0, 1.355, 0.22, 'roof', m.decal);
  b.decal(0.54, 0.54, 1.01, 0.6, 0.06, 'right', m.decal, 0, 0, 0.08);
  b.decal(0.54, 0.54, -1.01, 0.6, 0.06, 'left', m.decal, 0, 0, -0.08);
}

export function sculptRally(b: CarMeshBatcher, m: CarMaterials): void {
  // 1. Protective front rally skid lip & lower rockers
  b.tapered(
    {
      zFront: -2.02,
      zBack: 1.98,
      yBottomFront: 0.2,
      yBottomBack: 0.22,
      wBottomFront: 1.88,
      wBottomBack: 1.9,
      yTopFront: 0.32,
      yTopBack: 0.32,
      wTopFront: 1.92,
      wTopBack: 1.94,
    },
    m.dark,
  );

  // 2. Compact iconic Group-B hatchback wedge silhouette (Lancia Delta Integrale vibes!)
  b.profile(
    [
      [-1.98, 0.3],
      [1.96, 0.3],
      [1.98, 0.86],
      [-0.78, 0.86],
      [-1.78, 0.74],
      [-2.0, 0.56],
    ],
    1.9,
    m.primary,
    (_z, y) => (y > 0.62 ? 1.0 - (y - 0.62) * 0.22 : 1.0),
  );

  // 3. Blistered Group-B box-flare widebody wheel arches + rally livery stripes + bright mudflaps!
  for (const s of [-1, 1] as const) {
    // Blistered front box flare
    b.tapered(
      {
        zFront: -1.68,
        zBack: -0.74,
        yBottomFront: 0.3,
        yBottomBack: 0.3,
        wBottomFront: 0.22,
        wBottomBack: 0.24,
        yTopFront: 0.72,
        yTopBack: 0.78,
        wTopFront: 0.14,
        wTopBack: 0.16,
        xOffset: s * 0.99,
      },
      m.primary,
    );
    // Blistered rear box flare with dark brake-cooling duct
    b.tapered(
      {
        zFront: 0.68,
        zBack: 1.66,
        yBottomFront: 0.3,
        yBottomBack: 0.32,
        wBottomFront: 0.24,
        wBottomBack: 0.22,
        yTopFront: 0.8,
        yTopBack: 0.8,
        wTopFront: 0.16,
        wTopBack: 0.14,
        xOffset: s * 1.0,
      },
      m.primary,
    );
    b.box(0.16, 0.16, 0.08, s * 1.0, 0.48, 0.68, m.dark);
    // Iconic Martini-style bold side rally livery stripes
    b.box(0.05, 0.13, 3.68, s * 0.96, 0.58, -0.02, m.secondary);
    b.box(0.05, 0.07, 3.68, s * 0.97, 0.47, -0.02, m.accent);
    // Bright flexible rally mudflaps behind all 4 wheel wells!
    b.box(0.36, 0.24, 0.045, s * 0.92, 0.24, -0.76, m.accent, 0.12);
    b.box(0.38, 0.26, 0.045, s * 0.94, 0.24, 1.68, m.accent, 0.14);
  }

  // 4. Angled hatchback windshield & crisp sloped C-pillar greenhouse + roof intake scoop
  b.tapered(
    {
      zFront: -0.82,
      zBack: 1.84,
      yBottomFront: 0.84,
      yBottomBack: 0.86,
      wBottomFront: 1.56,
      wBottomBack: 1.54,
      yTopFront: 1.38,
      yTopBack: 1.38,
      wTopFront: 1.34,
      wTopBack: 1.32,
      zTopFront: -0.22,
      zTopBack: 1.34,
    },
    m.glass,
  );
  b.tapered(
    {
      zFront: -0.24,
      zBack: 1.36,
      yBottomFront: 1.36,
      yBottomBack: 1.36,
      wBottomFront: 1.34,
      wBottomBack: 1.32,
      yTopFront: 1.44,
      yTopBack: 1.43,
      wTopFront: 1.28,
      wTopBack: 1.26,
    },
    m.primary,
  );
  // Roof rally ventilation scoop
  b.tapered(
    {
      zFront: -0.1,
      zBack: 0.44,
      yBottomFront: 1.43,
      yBottomBack: 1.43,
      wBottomFront: 0.36,
      wBottomBack: 0.28,
      yTopFront: 1.56,
      yTopBack: 1.49,
      wTopFront: 0.32,
      wTopBack: 0.22,
    },
    m.secondary,
  );
  b.box(0.28, 0.08, 0.06, 0, 1.49, -0.12, m.dark);

  // 5. Quad glowing rally fog-light pod mounted on nose + recessed bumper grille & headlights
  b.tapered(
    {
      zFront: -2.14,
      zBack: -1.82,
      yBottomFront: 0.62,
      yBottomBack: 0.72,
      wBottomFront: 1.18,
      wBottomBack: 1.1,
      yTopFront: 0.82,
      yTopBack: 0.84,
      wTopFront: 1.12,
      wTopBack: 1.0,
    },
    m.dark,
  );
  for (const fx of [-0.42, -0.14, 0.14, 0.42]) {
    b.cylinder(0.11, 0.11, 0.08, 6, fx, 0.72, -2.14, m.headlight, Math.PI / 2, 0, 0, false);
  }
  for (const s of [-1, 1] as const) {
    b.box(0.32, 0.14, 0.08, s * 0.7, 0.62, -1.99, m.headlight);
  }

  // 6. Angled upper WRC bi-plane rear wing + twin rally exhausts + classic tail lamps
  b.box(1.56, 0.08, 0.38, 0, 1.5, 1.62, m.accent, 0.24);
  b.box(1.52, 0.06, 0.24, 0, 1.32, 1.72, m.secondary, 0.16);
  for (const s of [-1, 1] as const) {
    b.profile(
      [
        [1.36, 1.24],
        [1.86, 1.24],
        [1.9, 1.6],
        [1.42, 1.56],
      ],
      0.06,
      m.secondary,
      undefined,
      s * 0.78,
    );
    b.cylinder(0.062, 0.068, 0.26, 6, s * 0.44, 0.29, 1.94, m.chrome, Math.PI / 2);
    b.box(0.48, 0.22, 0.08, s * 0.64, 0.7, 1.97, m.brakeLight);
  }

  // 7. Crisp WRC rally number plates (hood + both doors)
  b.decal(0.48, 0.48, 0, 0.83, -1.26, 'hood', m.decal, -0.12);
  b.decal(0.46, 0.46, 0.98, 0.64, 0.08, 'right', m.decal, 0, 0, 0.08);
  b.decal(0.46, 0.46, -0.98, 0.64, 0.08, 'left', m.decal, 0, 0, -0.08);
}

export function sculptRaidtruck(b: CarMeshBatcher, m: CarMaterials): void {
  // 1. High-clearance desert chassis rails + visible long-travel coilover suspension struts!
  b.tapered(
    {
      zFront: -2.06,
      zBack: 2.08,
      yBottomFront: 0.48,
      yBottomBack: 0.5,
      wBottomFront: 1.28,
      wBottomBack: 1.32,
      yTopFront: 0.72,
      yTopBack: 0.74,
      wTopFront: 1.56,
      wTopBack: 1.62,
    },
    m.dark,
  );
  // Long-travel Baja coilover springs & suspension arms (bright accent shock towers!)
  for (const s of [-1, 1] as const) {
    b.strut(s * 0.58, 0.92, -1.36, s * 0.88, 0.5, -1.36, 0.042, m.accent, 5);
    b.strut(s * 0.56, 0.56, -1.36, s * 0.88, 0.46, -1.36, 0.036, m.titanium, 4);
    b.strut(s * 0.6, 0.96, 1.32, s * 0.9, 0.51, 1.32, 0.044, m.accent, 5);
    b.strut(s * 0.58, 0.56, 1.32, s * 0.9, 0.47, 1.32, 0.036, m.titanium, 4);
  }

  // 2. Angled heavy-duty metallic front skid plate + tubular bullbar bumper!
  b.tapered(
    {
      zFront: -2.28,
      zBack: -1.78,
      yBottomFront: 0.72,
      yBottomBack: 0.42,
      wBottomFront: 1.54,
      wBottomBack: 1.28,
      yTopFront: 0.8,
      yTopBack: 0.5,
      wTopFront: 1.56,
      wTopBack: 1.3,
    },
    m.chrome,
  );
  // Tubular steel bullbar frame
  b.strut(-0.76, 0.8, -2.24, 0.76, 0.8, -2.24, 0.042, m.dark, 5);
  b.strut(-0.62, 1.06, -2.26, 0.62, 1.06, -2.26, 0.038, m.dark, 5);
  b.strut(-0.76, 0.8, -2.24, -0.62, 1.06, -2.26, 0.038, m.dark, 5);
  b.strut(0.76, 0.8, -2.24, 0.62, 1.06, -2.26, 0.038, m.dark, 5);

  // 3. Sculpted Dakar trophy truck front body & flared desert fenders + side bed panels
  b.tapered(
    {
      zFront: -2.14,
      zBack: 0.52,
      yBottomFront: 0.76,
      yBottomBack: 0.7,
      wBottomFront: 1.88,
      wBottomBack: 1.98,
      yTopFront: 1.12,
      yTopBack: 1.26,
      wTopFront: 1.72,
      wTopBack: 1.82,
    },
    m.primary,
  );
  // Sculpted open-bed trophy truck rear flanks leaving bed open for spare tire & rollcage!
  for (const s of [-1, 1] as const) {
    b.profile(
      [
        [0.44, 0.72],
        [2.16, 0.78],
        [2.18, 1.22],
        [1.36, 1.3],
        [0.44, 1.26],
      ],
      0.34,
      m.primary,
      undefined,
      s * 0.84,
    );
    // Desert racing graphic accent stripe
    b.box(0.06, 0.14, 3.85, s * 1.01, 0.96, 0.02, m.accent);
  }

  // 4. Swept trophy truck cab + roof LED floodlight bar!
  b.tapered(
    {
      zFront: -0.96,
      zBack: 0.56,
      yBottomFront: 1.22,
      yBottomBack: 1.24,
      wBottomFront: 1.66,
      wBottomBack: 1.68,
      yTopFront: 1.76,
      yTopBack: 1.78,
      wTopFront: 1.44,
      wTopBack: 1.46,
      zTopFront: -0.44,
      zTopBack: 0.46,
    },
    m.glass,
  );
  b.tapered(
    {
      zFront: -0.48,
      zBack: 0.48,
      yBottomFront: 1.75,
      yBottomBack: 1.76,
      wBottomFront: 1.44,
      wBottomBack: 1.46,
      yTopFront: 1.84,
      yTopBack: 1.84,
      wTopFront: 1.38,
      wTopBack: 1.4,
    },
    m.secondary,
  );
  // Roof LED lightbar housing + glowing LED strip
  b.box(1.32, 0.11, 0.14, 0, 1.9, -0.48, m.dark);
  b.box(1.22, 0.08, 0.08, 0, 1.9, -0.54, m.headlight);

  // 5. Exposed tubular rear roll-cage + spare off-road tire mounted cleanly in rear bed!
  for (const s of [-1, 1] as const) {
    b.strut(s * 0.64, 1.76, 0.44, s * 0.72, 1.24, 2.04, 0.042, m.chrome, 5);
    b.strut(s * 0.64, 1.26, 0.54, s * 0.72, 1.48, 1.24, 0.036, m.chrome, 5);
  }
  b.strut(-0.68, 1.5, 1.24, 0.68, 1.5, 1.24, 0.038, m.chrome, 5);
  b.strut(-0.72, 1.24, 2.04, 0.72, 1.24, 2.04, 0.038, m.chrome, 5);
  // Cleanly angled spare tire + metallic hub nestled inside the rear roll-cage bed!
  b.cylinder(0.46, 0.46, 0.36, 10, 0, 1.14, 1.36, m.tire, -0.52, 0, 0, false);
  b.cylinder(0.24, 0.24, 0.39, 6, 0, 1.14, 1.36, m.chrome, -0.52, 0, 0, false);

  // 6. Headlights, vertical off-road brake lamps & high-mount dual exhausts
  for (const s of [-1, 1] as const) {
    b.box(0.42, 0.2, 0.08, s * 0.66, 0.98, -2.14, m.headlight);
    b.box(0.26, 0.34, 0.09, s * 0.84, 1.0, 2.18, m.brakeLight);
    b.cylinder(0.07, 0.076, 0.34, 6, s * 0.48, 0.54, 2.08, m.chrome, Math.PI / 2);
  }

  // 7. Bold Dakar Raid number plates (hood + both doors)
  b.decal(0.54, 0.54, 0, 1.2, -1.48, 'hood', m.decal, -0.1);
  b.decal(0.48, 0.48, 1.0, 1.02, -0.12, 'right', m.decal, 0, 0, 0.06);
  b.decal(0.48, 0.48, -1.0, 1.02, -0.12, 'left', m.decal, 0, 0, -0.06);
}

export function sculptKei(b: CarMeshBatcher, m: CarMaterials): void {
  // 1. Sporty mini chin splitter & dark lower diffuser skirt
  b.tapered(
    {
      zFront: -1.66,
      zBack: 1.62,
      yBottomFront: 0.15,
      yBottomBack: 0.16,
      wBottomFront: 1.56,
      wBottomBack: 1.58,
      yTopFront: 0.24,
      yTopBack: 0.25,
      wTopFront: 1.6,
      wTopBack: 1.6,
    },
    m.dark,
  );

  // 2. Charming ultra-crisp cute-aggressive pocket-GT wedge body!
  b.profile(
    [
      [-1.62, 0.24],
      [1.6, 0.25],
      [1.6, 0.78],
      [-0.64, 0.78],
      [-1.38, 0.64],
      [-1.62, 0.44],
    ],
    1.54,
    m.primary,
    (z, y) => {
      const topPinch = y > 0.52 ? 1.0 - (y - 0.52) * 0.24 : 1.0;
      const noseCute = z < -1.25 ? 1.0 - (-1.25 - z) * 0.16 : 1.0;
      return topPinch * noseCute;
    },
  );

  // 3. Flared mini overfenders + vibrant racing rocker accent band
  for (const s of [-1, 1] as const) {
    b.tapered(
      {
        zFront: -1.42,
        zBack: -0.66,
        yBottomFront: 0.24,
        yBottomBack: 0.24,
        wBottomFront: 0.18,
        wBottomBack: 0.18,
        yTopFront: 0.6,
        yTopBack: 0.64,
        wTopFront: 0.11,
        wTopBack: 0.12,
        xOffset: s * 0.8,
      },
      m.primary,
    );
    b.tapered(
      {
        zFront: 0.62,
        zBack: 1.4,
        yBottomFront: 0.25,
        yBottomBack: 0.26,
        wBottomFront: 0.2,
        wBottomBack: 0.18,
        yTopFront: 0.66,
        yTopBack: 0.66,
        wTopFront: 0.12,
        wTopBack: 0.11,
        xOffset: s * 0.81,
      },
      m.primary,
    );
    b.box(0.05, 0.1, 2.95, s * 0.79, 0.34, 0.0, m.accent);
  }
  // Cheeky front mini intercooler smile grille
  b.box(0.84, 0.18, 0.09, 0, 0.34, -1.61, m.dark);
  b.box(0.68, 0.11, 0.07, 0, 0.34, -1.6, m.chrome);

  // 4. Angled windshield & sporty angled rear hatch greenhouse
  b.tapered(
    {
      zFront: -0.68,
      zBack: 1.48,
      yBottomFront: 0.76,
      yBottomBack: 0.78,
      wBottomFront: 1.36,
      wBottomBack: 1.32,
      yTopFront: 1.28,
      yTopBack: 1.28,
      wTopFront: 1.14,
      wTopBack: 1.12,
      zTopFront: -0.16,
      zTopBack: 0.96,
    },
    m.glass,
  );
  b.tapered(
    {
      zFront: -0.18,
      zBack: 0.98,
      yBottomFront: 1.26,
      yBottomBack: 1.26,
      wBottomFront: 1.14,
      wBottomBack: 1.12,
      yTopFront: 1.34,
      yTopBack: 1.33,
      wTopFront: 1.08,
      wTopBack: 1.06,
    },
    m.secondary,
  );

  // 5. Oversized time-attack pocket-GT track wing + center-exit exhaust cannon!
  b.box(1.62, 0.07, 0.34, 0, 1.32, 1.54, m.secondary, 0.14);
  for (const s of [-1, 1] as const) {
    b.box(0.055, 0.56, 0.2, s * 0.48, 1.04, 1.48, m.dark, 0.1);
    b.profile(
      [
        [1.34, 1.2],
        [1.76, 1.22],
        [1.78, 1.46],
        [1.4, 1.42],
      ],
      0.05,
      m.accent,
      undefined,
      s * 0.81,
    );
  }
  // Iconic single oversized center-exit metallic exhaust pipe!
  b.cylinder(0.082, 0.088, 0.28, 6, 0, 0.28, 1.58, m.chrome, Math.PI / 2 - 0.1);

  // 6. Cute-aggressive oversized headlights & chunky bright tail lamps
  for (const s of [-1, 1] as const) {
    b.box(0.34, 0.22, 0.09, s * 0.5, 0.56, -1.58, m.headlight, -0.14);
    b.box(0.42, 0.22, 0.09, s * 0.48, 0.6, 1.6, m.brakeLight);
  }

  // 7. Bold charming circular number roundels (hood + doors)
  b.decal(0.42, 0.42, 0, 0.74, -1.04, 'hood', m.decal, -0.19);
  b.decal(0.42, 0.42, 0.8, 0.54, 0.06, 'right', m.decal, 0, 0, 0.08);
  b.decal(0.42, 0.42, -0.8, 0.54, 0.06, 'left', m.decal, 0, 0, -0.08);
}
