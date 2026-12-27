import type { CarMeshBatcher } from './geometry';
import type { CarMaterials } from './types';

export function sculptFormula(b: CarMeshBatcher, m: CarMaterials): void {
  // 1. Carbon ground-effect floor & multi-strake rear diffuser
  b.tapered(
    {
      zFront: -0.58,
      zBack: 1.72,
      yBottomFront: 0.14,
      yBottomBack: 0.14,
      wBottomFront: 1.56,
      wBottomBack: 1.18,
      yTopFront: 0.2,
      yTopBack: 0.2,
      wTopFront: 1.52,
      wTopBack: 1.1,
    },
    m.dark,
  );
  // Upward-swept rear diffuser tunnel + 3 vertical F1 diffuser strakes
  b.tapered(
    {
      zFront: 1.58,
      zBack: 2.04,
      yBottomFront: 0.14,
      yBottomBack: 0.26,
      wBottomFront: 1.02,
      wBottomBack: 0.94,
      yTopFront: 0.34,
      yTopBack: 0.38,
      wTopFront: 0.88,
      wTopBack: 0.82,
    },
    m.dark,
  );
  for (const sx of [-0.3, 0.0, 0.3]) {
    b.box(0.035, 0.2, 0.44, sx, 0.22, 1.82, m.dark, 0.14);
  }

  // 2. Razor-tapered pointed F1 nose cone + sculpted monocoque tub
  b.tapered(
    {
      zFront: -2.26,
      zBack: -0.52,
      yBottomFront: 0.21,
      yBottomBack: 0.2,
      wBottomFront: 0.2,
      wBottomBack: 0.68,
      yTopFront: 0.33,
      yTopBack: 0.66,
      wTopFront: 0.14,
      wTopBack: 0.54,
    },
    m.primary,
  );
  // Contrasting white nose livery stripe matching exact nose taper
  b.tapered(
    {
      zFront: -2.14,
      zBack: -0.56,
      yBottomFront: 0.32,
      yBottomBack: 0.64,
      wBottomFront: 0.1,
      wBottomBack: 0.3,
      yTopFront: 0.35,
      yTopBack: 0.68,
      wTopFront: 0.09,
      wTopBack: 0.28,
    },
    m.secondary,
  );
  // Central monocoque tub & rear engine cowling tapering to narrow gearbox
  b.tapered(
    {
      zFront: -0.52,
      zBack: 0.55,
      yBottomFront: 0.2,
      yBottomBack: 0.2,
      wBottomFront: 0.68,
      wBottomBack: 0.72,
      yTopFront: 0.66,
      yTopBack: 0.68,
      wTopFront: 0.56,
      wTopBack: 0.58,
    },
    m.primary,
  );
  b.tapered(
    {
      zFront: 0.55,
      zBack: 1.92,
      yBottomFront: 0.2,
      yBottomBack: 0.26,
      wBottomFront: 0.72,
      wBottomBack: 0.34,
      yTopFront: 0.68,
      yTopBack: 0.54,
      wTopFront: 0.56,
      wTopBack: 0.24,
    },
    m.primary,
  );

  // 3. Sculpted curved sidepods sweeping inward to Coke-bottle rear + recessed radiator scoops
  for (const s of [-1, 1] as const) {
    // Leading sidepod cheek
    b.tapered(
      {
        zFront: -0.46,
        zBack: 0.52,
        yBottomFront: 0.2,
        yBottomBack: 0.2,
        wBottomFront: 0.46,
        wBottomBack: 0.52,
        yTopFront: 0.58,
        yTopBack: 0.62,
        wTopFront: 0.38,
        wTopBack: 0.42,
        xBottomFront: s * 0.54,
        xBottomBack: s * 0.58,
        xTopFront: s * 0.5,
        xTopBack: s * 0.54,
      },
      m.primary,
    );
    // Coke-bottle tapered rear sidepod tail
    b.tapered(
      {
        zFront: 0.52,
        zBack: 1.54,
        yBottomFront: 0.2,
        yBottomBack: 0.22,
        wBottomFront: 0.52,
        wBottomBack: 0.22,
        yTopFront: 0.62,
        yTopBack: 0.44,
        wTopFront: 0.42,
        wTopBack: 0.16,
        xBottomFront: s * 0.58,
        xBottomBack: s * 0.34,
        xTopFront: s * 0.54,
        xTopBack: s * 0.3,
      },
      m.primary,
    );
    // Recessed dark radiator scoop mouth + accent aero bargeboard vane
    b.box(0.36, 0.26, 0.08, s * 0.53, 0.4, -0.48, m.dark);
    b.box(0.05, 0.1, 0.88, s * 0.78, 0.52, 0.08, m.accent, -0.06);
    // Sculpted side mirror on stalk
    b.box(0.18, 0.09, 0.11, s * 0.46, 0.74, -0.44, m.accent);
  }

  // 4. Overhead roll-hoop airbox + razor-thin shark-fin engine cover
  b.tapered(
    {
      zFront: 0.08,
      zBack: 0.96,
      yBottomFront: 0.66,
      yBottomBack: 0.6,
      wBottomFront: 0.46,
      wBottomBack: 0.28,
      yTopFront: 1.04,
      yTopBack: 0.84,
      wTopFront: 0.24,
      wTopBack: 0.1,
      zTopFront: 0.2,
    },
    m.primary,
  );
  b.box(0.22, 0.16, 0.08, 0, 0.94, 0.14, m.dark); // Airbox intake mouth
  // Crisp extruded shark-fin spine sweeping from airbox to rear wing
  b.profile(
    [
      [0.42, 0.64],
      [1.68, 0.52],
      [1.68, 0.86],
      [0.82, 0.96],
      [0.34, 1.02],
    ],
    0.055,
    m.secondary,
  );

  // 5. Open cockpit + detailed driver helmet & angled dark visor
  b.box(0.48, 0.1, 0.72, 0, 0.64, -0.14, m.dark);
  b.icosahedron(0.19, 0, 0.84, -0.14, m.accent);
  b.tapered(
    {
      zFront: -0.34,
      zBack: -0.16,
      yBottomFront: 0.8,
      yBottomBack: 0.82,
      wBottomFront: 0.2,
      wBottomBack: 0.3,
      yTopFront: 0.88,
      yTopBack: 0.91,
      wTopFront: 0.18,
      wTopBack: 0.28,
    },
    m.glass,
  );

  // 6. Exposed suspension wishbone struts to all 4 open wheels!
  for (const s of [-1, 1] as const) {
    // Front upper & lower wishbones (V-arms!)
    b.strut(s * 0.22, 0.44, -1.56, s * 0.86, 0.42, -1.42, 0.024, m.titanium, 4);
    b.strut(s * 0.26, 0.46, -1.16, s * 0.86, 0.42, -1.42, 0.024, m.titanium, 4);
    b.strut(s * 0.2, 0.24, -1.54, s * 0.86, 0.27, -1.42, 0.024, m.dark, 4);
    b.strut(s * 0.25, 0.24, -1.16, s * 0.86, 0.27, -1.42, 0.024, m.dark, 4);
    // Rear upper & lower wishbones
    b.strut(s * 0.24, 0.46, 1.18, s * 0.84, 0.46, 1.38, 0.026, m.titanium, 4);
    b.strut(s * 0.2, 0.44, 1.56, s * 0.84, 0.46, 1.38, 0.026, m.titanium, 4);
    b.strut(s * 0.24, 0.26, 1.2, s * 0.84, 0.3, 1.38, 0.026, m.dark, 4);
  }

  // 7. Swept multi-element front wing + sculpted trapezoidal endplates
  b.tapered(
    {
      zFront: -2.28,
      zBack: -1.86,
      yBottomFront: 0.16,
      yBottomBack: 0.2,
      wBottomFront: 1.92,
      wBottomBack: 2.04,
      yTopFront: 0.21,
      yTopBack: 0.26,
      wTopFront: 1.92,
      wTopBack: 2.04,
    },
    m.secondary,
  );
  // Secondary upper aero flaps flanking nose cone
  for (const s of [-1, 1] as const) {
    b.box(0.68, 0.05, 0.24, s * 0.62, 0.29, -1.88, m.primary, 0.18);
    b.box(0.06, 0.14, 0.26, s * 0.12, 0.26, -2.02, m.dark); // Nose pylons
    b.profile(
      [
        [-2.28, 0.15],
        [-1.78, 0.16],
        [-1.78, 0.44],
        [-2.14, 0.36],
        [-2.28, 0.24],
      ],
      0.06,
      m.accent,
      undefined,
      s * 1.0,
    );
  }

  // 8. Tall swept dual-element rear wing + sculpted side endplates
  b.box(1.74, 0.07, 0.38, 0, 1.08, 1.88, m.secondary, 0.22);
  b.box(1.74, 0.06, 0.24, 0, 0.88, 1.96, m.primary, 0.14);
  b.box(0.88, 0.05, 0.22, 0, 0.56, 1.88, m.dark, 0.08); // Lower beam wing
  for (const s of [-1, 1] as const) {
    b.profile(
      [
        [1.56, 0.44],
        [2.08, 0.44],
        [2.14, 1.18],
        [1.64, 1.16],
      ],
      0.06,
      m.primary,
      undefined,
      s * 0.88,
    );
    // Twin metallic exhaust outlets
    b.cylinder(0.055, 0.065, 0.26, 6, s * 0.22, 0.36, 1.92, m.titanium, Math.PI / 2);
  }

  // 9. Central F1 rain/brake LED light
  b.box(0.18, 0.16, 0.07, 0, 0.46, 2.05, m.brakeLight);

  // 10. Crisp racing number roundels (nose + sidepod flanks)
  b.decal(0.34, 0.34, 0, 0.54, -1.24, 'hood', m.decal, -0.19);
  b.decal(0.36, 0.36, 0.82, 0.41, 0.16, 'right', m.decal, 0, 0, 0.1);
  b.decal(0.36, 0.36, -0.82, 0.41, 0.16, 'left', m.decal, 0, 0, -0.1);
}

export function sculptPrototype(b: CarMeshBatcher, m: CarMaterials): void {
  // 1. Carbon venturi floor splitter & deep rear diffuser
  b.tapered(
    {
      zFront: -2.4,
      zBack: 2.38,
      yBottomFront: 0.14,
      yBottomBack: 0.14,
      wBottomFront: 1.96,
      wBottomBack: 2.02,
      yTopFront: 0.22,
      yTopBack: 0.24,
      wTopFront: 2.04,
      wTopBack: 2.08,
    },
    m.dark,
  );
  for (const sx of [-0.46, -0.16, 0.16, 0.46]) {
    b.box(0.04, 0.22, 0.56, sx, 0.25, 2.12, m.dark, 0.16);
  }

  // 2. Sculpted sunken aero nose & main Group-C tub
  b.tapered(
    {
      zFront: -2.34,
      zBack: -0.68,
      yBottomFront: 0.22,
      yBottomBack: 0.22,
      wBottomFront: 1.02,
      wBottomBack: 1.32,
      yTopFront: 0.34,
      yTopBack: 0.62,
      wTopFront: 0.82,
      wTopBack: 1.12,
    },
    m.secondary,
  );
  // Low wide sculpted mid-body waist
  b.tapered(
    {
      zFront: -0.68,
      zBack: 2.28,
      yBottomFront: 0.22,
      yBottomBack: 0.26,
      wBottomFront: 1.88,
      wBottomBack: 1.94,
      yTopFront: 0.62,
      yTopBack: 0.66,
      wTopFront: 1.76,
      wTopBack: 1.84,
    },
    m.primary,
  );

  // 3. Sculpted raised front wheel-arch pontoons & muscular rear fender haunches!
  for (const s of [-1, 1] as const) {
    // Arched front wheel pontoon via extruded profile
    b.profile(
      [
        [-2.32, 0.22],
        [-0.42, 0.22],
        [-0.42, 0.66],
        [-1.08, 0.76],
        [-1.68, 0.76],
        [-2.14, 0.54],
        [-2.32, 0.34],
      ],
      0.56,
      m.primary,
      (z, y) => (y > 0.62 ? 0.86 : 1.0) * (z < -1.95 ? 0.88 : 1.0),
      s * 0.76,
    );
    // Side intake scallop & accent livery blade along doors
    b.box(0.08, 0.2, 0.62, s * 0.96, 0.44, 0.42, m.dark);
    b.box(0.04, 0.11, 2.24, s * 0.96, 0.38, 0.12, m.accent);
    // Sculpted rear fender arch pontoon
    b.profile(
      [
        [0.45, 0.24],
        [2.32, 0.28],
        [2.32, 0.74],
        [1.56, 0.82],
        [0.92, 0.8],
        [0.45, 0.64],
      ],
      0.56,
      m.primary,
      (_z, y) => (y > 0.68 ? 0.84 : 1.0),
      s * 0.75,
    );
    // Recessed endurance headlight lenses in front pontoon tips
    b.tapered(
      {
        zFront: -2.3,
        zBack: -2.06,
        yBottomFront: 0.42,
        yBottomBack: 0.54,
        wBottomFront: 0.34,
        wBottomBack: 0.36,
        yTopFront: 0.48,
        yTopBack: 0.6,
        wTopFront: 0.3,
        wTopBack: 0.32,
        xOffset: s * 0.74,
      },
      m.headlight,
    );
  }

  // 4. Tapered teardrop endurance bubble canopy + roof intake
  b.tapered(
    {
      zFront: -0.92,
      zBack: 0.94,
      yBottomFront: 0.58,
      yBottomBack: 0.64,
      wBottomFront: 1.06,
      wBottomBack: 1.04,
      yTopFront: 1.02,
      yTopBack: 1.02,
      wTopFront: 0.78,
      wTopBack: 0.72,
      zTopFront: -0.24,
      zTopBack: 0.36,
    },
    m.glass,
  );
  b.tapered(
    {
      zFront: -0.26,
      zBack: 0.44,
      yBottomFront: 1.0,
      yBottomBack: 1.0,
      wBottomFront: 0.76,
      wBottomBack: 0.7,
      yTopFront: 1.08,
      yTopBack: 1.07,
      wTopFront: 0.64,
      wTopBack: 0.56,
    },
    m.secondary,
  );
  // Roof snorkel scoop
  b.tapered(
    {
      zFront: 0.08,
      zBack: 0.78,
      yBottomFront: 1.06,
      yBottomBack: 0.94,
      wBottomFront: 0.24,
      wBottomBack: 0.18,
      yTopFront: 1.18,
      yTopBack: 1.04,
      wTopFront: 0.18,
      wTopBack: 0.12,
    },
    m.primary,
  );
  b.box(0.16, 0.09, 0.06, 0, 1.12, 0.06, m.dark);

  // 5. Swept dorsal LMP shark fin & louvered rear engine deck
  b.profile(
    [
      [0.46, 0.7],
      [2.16, 0.66],
      [2.16, 1.04],
      [1.22, 1.12],
      [0.44, 1.08],
    ],
    0.07,
    m.accent,
  );
  // Louvered dark rear engine cover panel
  b.tapered(
    {
      zFront: 0.72,
      zBack: 2.2,
      yBottomFront: 0.66,
      yBottomBack: 0.64,
      wBottomFront: 1.02,
      wBottomBack: 0.94,
      yTopFront: 0.74,
      yTopBack: 0.68,
      wTopFront: 0.92,
      wTopBack: 0.86,
    },
    m.dark,
  );

  // 6. Wide endurance rear wing + sculpted endplates + dual central exhausts
  b.box(2.04, 0.08, 0.44, 0, 1.06, 2.22, m.secondary, 0.12);
  for (const s of [-1, 1] as const) {
    b.profile(
      [
        [1.82, 0.64],
        [2.38, 0.66],
        [2.44, 1.16],
        [1.94, 1.14],
      ],
      0.06,
      m.primary,
      undefined,
      s * 1.0,
    );
    b.box(0.05, 0.4, 0.24, s * 0.36, 0.86, 2.18, m.dark);
    b.cylinder(0.065, 0.072, 0.24, 6, s * 0.2, 0.34, 2.3, m.chrome, Math.PI / 2);
  }
  b.box(1.8, 0.12, 0.08, 0, 0.54, 2.38, m.brakeLight);

  // 7. Racing number roundels (sunken nose + both sidepod flanks)
  b.decal(0.42, 0.42, 0, 0.51, -1.42, 'hood', m.decal, -0.17);
  b.decal(0.4, 0.4, 0.97, 0.48, -0.1, 'right', m.decal, 0, 0, 0.12);
  b.decal(0.4, 0.4, -0.97, 0.48, -0.1, 'left', m.decal, 0, 0, -0.12);
}

export function sculptSupercar(b: CarMeshBatcher, m: CarMaterials): void {
  // 1. Carbon front splitter, aero side skirts & aggressive rear diffuser
  b.tapered(
    {
      zFront: -2.28,
      zBack: 2.22,
      yBottomFront: 0.15,
      yBottomBack: 0.16,
      wBottomFront: 1.96,
      wBottomBack: 2.02,
      yTopFront: 0.23,
      yTopBack: 0.26,
      wTopFront: 2.02,
      wTopBack: 2.06,
    },
    m.dark,
  );

  // 2. Razor-sharp Italian wedge side-profile extrusion with smooth 3D tumblehome taper!
  b.profile(
    [
      [-2.24, 0.23],
      [2.18, 0.25],
      [2.2, 0.78],
      [1.46, 0.84],
      [0.62, 0.78],
      [-0.86, 0.74],
      [-1.78, 0.54],
      [-2.22, 0.36],
    ],
    1.98,
    m.primary,
    (z, y) => {
      const topPinch = y > 0.52 ? 1.0 - (y - 0.52) * 0.28 : 1.0;
      const nosePinch = z < -1.55 ? 1.0 - (-1.55 - z) * 0.16 : 1.0;
      const rearHaunch = z > 0.55 && z < 1.85 ? 1.03 : 1.0;
      return topPinch * nosePinch * rearHaunch;
    },
  );

  // Center supercar racing stripe conforming to sloped hood
  b.tapered(
    {
      zFront: -2.14,
      zBack: -0.84,
      yBottomFront: 0.4,
      yBottomBack: 0.74,
      wBottomFront: 0.26,
      wBottomBack: 0.34,
      yTopFront: 0.42,
      yTopBack: 0.76,
      wTopFront: 0.26,
      wTopBack: 0.34,
    },
    m.accent,
  );

  // 3. Angled raked windshield, sculpted canopy & fastback glass engine deck
  b.tapered(
    {
      zFront: -0.96,
      zBack: 1.38,
      yBottomFront: 0.72,
      yBottomBack: 0.8,
      wBottomFront: 1.54,
      wBottomBack: 1.46,
      yTopFront: 1.12,
      yTopBack: 1.12,
      wTopFront: 1.18,
      wTopBack: 1.14,
      zTopFront: -0.22,
      zTopBack: 0.46,
    },
    m.glass,
  );
  // Contrasting sculpted roof panel + rear deck engine louvers
  b.tapered(
    {
      zFront: -0.24,
      zBack: 0.5,
      yBottomFront: 1.1,
      yBottomBack: 1.1,
      wBottomFront: 1.18,
      wBottomBack: 1.14,
      yTopFront: 1.17,
      yTopBack: 1.16,
      wTopFront: 1.08,
      wTopBack: 1.04,
    },
    m.secondary,
  );
  for (let i = 0; i < 3; i++) {
    const lz = 0.76 + i * 0.26;
    const ly = 1.04 - i * 0.08;
    b.box(1.1 - i * 0.04, 0.04, 0.14, 0, ly, lz, m.dark, -0.32);
  }

  // 4. Side air-intake gills carving into rear haunches + sculpted side mirrors
  for (const s of [-1, 1] as const) {
    b.tapered(
      {
        zFront: 0.16,
        zBack: 0.88,
        yBottomFront: 0.38,
        yBottomBack: 0.42,
        wBottomFront: 0.12,
        wBottomBack: 0.16,
        yTopFront: 0.62,
        yTopBack: 0.68,
        wTopFront: 0.1,
        wTopBack: 0.14,
        xOffset: s * 0.98,
      },
      m.dark,
    );
    // Horizontal gill strake blade
    b.box(0.14, 0.045, 0.66, s * 1.0, 0.52, 0.52, m.accent);
    b.box(0.18, 0.08, 0.11, s * 0.88, 0.84, -0.44, m.secondary);
  }

  // 5. Sculpted twin-pillar GT wing + endplates
  b.box(1.98, 0.07, 0.4, 0, 1.12, 1.98, m.secondary, 0.1);
  for (const s of [-1, 1] as const) {
    b.box(0.06, 0.34, 0.28, s * 0.56, 0.94, 1.94, m.dark, 0.14);
    b.profile(
      [
        [1.76, 1.0],
        [2.22, 1.02],
        [2.24, 1.24],
        [1.82, 1.2],
      ],
      0.05,
      m.accent,
      undefined,
      s * 0.99,
    );
  }

  // 6. Angular wedge headlights, recessed dark rear fascia, LED tail-light bar & quad exhausts
  for (const s of [-1, 1] as const) {
    b.tapered(
      {
        zFront: -2.18,
        zBack: -1.86,
        yBottomFront: 0.42,
        yBottomBack: 0.52,
        wBottomFront: 0.4,
        wBottomBack: 0.44,
        yTopFront: 0.47,
        yTopBack: 0.57,
        wTopFront: 0.36,
        wTopBack: 0.4,
        xOffset: s * 0.62,
      },
      m.headlight,
    );
  }
  b.box(1.86, 0.34, 0.08, 0, 0.56, 2.18, m.dark); // Rear recessed tail panel
  b.box(1.78, 0.1, 0.09, 0, 0.64, 2.21, m.brakeLight); // Sleek LED tail-light bar
  // Quad gleaming metallic exhaust pipes + diffuser fins
  for (const ex of [-0.34, -0.18, 0.18, 0.34]) {
    b.cylinder(0.052, 0.058, 0.22, 6, ex, 0.3, 2.18, m.chrome, Math.PI / 2);
  }
  for (const fx of [-0.62, 0.0, 0.62]) {
    b.box(0.04, 0.18, 0.34, fx, 0.26, 2.08, m.dark);
  }

  // 7. Racing number roundels (sloped hood + doors)
  b.decal(0.44, 0.44, 0, 0.65, -1.34, 'hood', m.decal, -0.23);
  b.decal(0.42, 0.42, 0.99, 0.52, -0.22, 'right', m.decal, 0, 0, 0.14);
  b.decal(0.42, 0.42, -0.99, 0.52, -0.22, 'left', m.decal, 0, 0, -0.14);
}

export function sculptHyperev(b: CarMeshBatcher, m: CarMaterials): void {
  const neonA = m.neonPrimary ?? m.primary;
  const neonB = m.neonAccent ?? m.accent;

  // 1. Razor-thin carbon ground-effect underfloor + futuristic multi-fin venturi diffuser
  b.tapered(
    {
      zFront: -2.32,
      zBack: 2.26,
      yBottomFront: 0.14,
      yBottomBack: 0.14,
      wBottomFront: 2.0,
      wBottomBack: 2.06,
      yTopFront: 0.21,
      yTopBack: 0.23,
      wTopFront: 2.06,
      wTopBack: 2.1,
    },
    m.dark,
  );
  for (const fx of [-0.62, -0.24, 0.24, 0.62]) {
    b.box(0.04, 0.24, 0.52, fx, 0.24, 2.02, m.dark, 0.18);
  }

  // 2. Sculpted grille-less wedge nose + central hyper-EV fuselage (leaving hollowed flank aero tunnels!)
  b.tapered(
    {
      zFront: -2.28,
      zBack: -0.78,
      yBottomFront: 0.21,
      yBottomBack: 0.21,
      wBottomFront: 1.64,
      wBottomBack: 1.94,
      yTopFront: 0.4,
      yTopBack: 0.72,
      wTopFront: 1.38,
      wTopBack: 1.72,
    },
    m.primary,
  );
  // Pinched central carbon monocoque spine creating real hollowed side venturi tunnels!
  b.tapered(
    {
      zFront: -0.78,
      zBack: 2.18,
      yBottomFront: 0.21,
      yBottomBack: 0.26,
      wBottomFront: 1.36,
      wBottomBack: 1.48,
      yTopFront: 0.72,
      yTopBack: 0.76,
      wTopFront: 1.3,
      wTopBack: 1.38,
    },
    m.secondary,
  );

  // 3. Sculpted outer aero tunnel pods + flying buttress arches bridging roof to rear fenders!
  for (const s of [-1, 1] as const) {
    // Swept rear fender haunch pod
    b.profile(
      [
        [0.42, 0.24],
        [2.22, 0.28],
        [2.24, 0.8],
        [1.46, 0.86],
        [0.86, 0.76],
        [0.42, 0.44],
      ],
      0.44,
      m.primary,
      (_z, y) => (y > 0.68 ? 0.86 : 1.0),
      s * 0.82,
    );
    // Flying aero buttress bridging canopy roof down onto the rear haunch (real open tunnel underneath!)
    b.tapered(
      {
        zFront: 0.16,
        zBack: 1.62,
        yBottomFront: 0.96,
        yBottomBack: 0.78,
        wBottomFront: 0.16,
        wBottomBack: 0.22,
        yTopFront: 1.08,
        yTopBack: 0.88,
        wTopFront: 0.12,
        wTopBack: 0.16,
        xBottomFront: s * 0.56,
        xBottomBack: s * 0.84,
        xTopFront: s * 0.54,
        xTopBack: s * 0.82,
      },
      m.primary,
    );
    // Glowing neon aero accent rails along lower skirts & flying buttresses (pops under Kawase bloom!)
    b.box(0.055, 0.055, 3.45, s * 1.02, 0.25, 0.02, neonA);
    b.strut(s * 0.55, 1.09, 0.2, s * 0.83, 0.89, 1.62, 0.026, neonB, 4);
  }

  // 4. Jet-fighter wrap-around tinted visor canopy
  b.tapered(
    {
      zFront: -1.04,
      zBack: 1.18,
      yBottomFront: 0.66,
      yBottomBack: 0.74,
      wBottomFront: 1.32,
      wBottomBack: 1.2,
      yTopFront: 1.1,
      yTopBack: 1.09,
      wTopFront: 1.0,
      wTopBack: 0.86,
      zTopFront: -0.24,
      zTopBack: 0.44,
    },
    m.glass,
  );
  b.tapered(
    {
      zFront: -0.24,
      zBack: 0.48,
      yBottomFront: 1.08,
      yBottomBack: 1.08,
      wBottomFront: 0.96,
      wBottomBack: 0.84,
      yTopFront: 1.14,
      yTopBack: 1.13,
      wTopFront: 0.84,
      wTopBack: 0.72,
    },
    m.secondary,
  );
  // Central glowing dorsal energy spine
  b.box(0.06, 0.05, 1.48, 0, 0.82, 1.38, neonA, -0.06);

  // 5. Aggressive twin-blade active rear wing + glowing magenta wing tips!
  for (const s of [-1, 1] as const) {
    b.box(0.88, 0.065, 0.4, s * 0.56, 1.06, 2.02, m.primary, 0.14, s * -0.05);
    b.box(0.88, 0.035, 0.06, s * 0.56, 1.1, 2.22, neonB);
    b.box(0.06, 0.3, 0.24, s * 0.48, 0.9, 1.98, m.dark, 0.16);
    b.box(0.05, 0.24, 0.44, s * 1.01, 1.08, 2.02, m.secondary);
  }

  // 6. Full-width razor LED front visor & futuristic glowing rear plasma tail bar
  b.box(1.76, 0.08, 0.09, 0, 0.46, -2.26, m.headlight);
  b.box(1.56, 0.04, 0.08, 0, 0.38, -2.28, neonA);
  b.box(1.9, 0.1, 0.09, 0, 0.62, 2.24, m.brakeLight);
  b.box(1.1, 0.05, 0.09, 0, 0.44, 2.24, neonB);

  // 7. Crisp futuristic number plates (sloped nose + rear fender flanks)
  b.decal(0.42, 0.42, 0, 0.6, -1.42, 'hood', m.decal, -0.21);
  b.decal(0.38, 0.38, 1.04, 0.54, 1.12, 'right', m.decal, 0, 0, 0.08);
  b.decal(0.38, 0.38, -1.04, 0.54, 1.12, 'left', m.decal, 0, 0, -0.08);
}

export function sculptCanam(b: CarMeshBatcher, m: CarMaterials): void {
  // 1. Low wide ground-effect splitter & flat undertray
  b.tapered(
    {
      zFront: -2.24,
      zBack: 2.18,
      yBottomFront: 0.15,
      yBottomBack: 0.16,
      wBottomFront: 2.06,
      wBottomBack: 2.14,
      yTopFront: 0.22,
      yTopBack: 0.24,
      wTopFront: 2.1,
      wTopBack: 2.16,
    },
    m.dark,
  );

  // 2. Ultra-wide open-cockpit wedge Can-Am spyder hull + raised wheel pontoons!
  b.tapered(
    {
      zFront: -2.2,
      zBack: 2.14,
      yBottomFront: 0.22,
      yBottomBack: 0.24,
      wBottomFront: 1.98,
      wBottomBack: 2.08,
      yTopFront: 0.4,
      yTopBack: 0.66,
      wTopFront: 1.84,
      wTopBack: 1.96,
    },
    m.primary,
  );
  // Sculpted raised front & rear wheel arch pontoons flanking the open cockpit
  for (const s of [-1, 1] as const) {
    b.profile(
      [
        [-2.18, 0.22],
        [-0.52, 0.22],
        [-0.52, 0.66],
        [-1.12, 0.74],
        [-1.68, 0.72],
        [-2.18, 0.42],
      ],
      0.56,
      m.primary,
      (_z, y) => (y > 0.6 ? 0.88 : 1.0),
      s * 0.78,
    );
    b.profile(
      [
        [0.48, 0.24],
        [2.14, 0.26],
        [2.16, 0.76],
        [1.46, 0.82],
        [0.86, 0.78],
        [0.48, 0.64],
      ],
      0.58,
      m.primary,
      (_z, y) => (y > 0.66 ? 0.86 : 1.0),
      s * 0.78,
    );
    // Bold racing stripe trim
    b.box(0.05, 0.12, 3.85, s * 1.06, 0.38, -0.02, m.secondary);
  }
  // Recessed central nose radiator exhaust vent
  b.box(0.76, 0.08, 0.56, 0, 0.52, -1.52, m.dark, 0.16);

  // 3. Open cockpit tub, low wrap-around windscreen, driver helmet & gleaming chrome rollbar hoop!
  b.box(1.16, 0.12, 1.06, 0, 0.6, -0.14, m.dark);
  b.tapered(
    {
      zFront: -0.74,
      zBack: -0.52,
      yBottomFront: 0.6,
      yBottomBack: 0.6,
      wBottomFront: 1.18,
      wBottomBack: 1.16,
      yTopFront: 0.76,
      yTopBack: 0.84,
      wTopFront: 1.04,
      wTopBack: 1.02,
      zTopFront: -0.56,
    },
    m.glass,
  );
  // Offset driver helmet + dark visor
  b.icosahedron(0.2, 0.22, 0.86, -0.14, m.secondary);
  b.box(0.24, 0.08, 0.1, 0.22, 0.88, -0.3, m.glass);
  // Sculpted tubular chrome rollbar hoop + rear diagonal brace behind helmet!
  b.strut(-0.08, 0.64, 0.34, -0.04, 1.1, 0.34, 0.036, m.chrome, 5);
  b.strut(0.52, 0.64, 0.34, 0.48, 1.1, 0.34, 0.036, m.chrome, 5);
  b.strut(-0.04, 1.1, 0.34, 0.48, 1.1, 0.34, 0.036, m.chrome, 5);
  b.strut(0.22, 1.08, 0.34, 0.22, 0.68, 0.88, 0.032, m.chrome, 5);

  // 4. EIGHT gleaming chrome velocity-stack V8 intake trumpets behind cockpit!
  b.box(0.76, 0.1, 1.1, 0, 0.66, 1.06, m.dark);
  for (const sx of [-0.21, 0.21]) {
    for (const sz of [0.64, 0.9, 1.16, 1.42]) {
      b.cylinder(0.068, 0.048, 0.3, 6, sx, 0.82, sz, m.chrome, 0, 0, sx * -0.25);
    }
  }

  // 5. Iconic huge twin-pillar high-mounted Can-Am skyscraper rear wing!
  b.box(2.16, 0.09, 0.54, 0, 1.52, 1.84, m.primary, 0.15);
  for (const s of [-1, 1] as const) {
    // Tall gleaming airfoil struts
    b.box(0.065, 0.94, 0.3, s * 0.62, 1.04, 1.8, m.chrome, 0.08);
    // Big sculpted Can-Am endplates
    b.profile(
      [
        [1.5, 1.34],
        [2.16, 1.38],
        [2.18, 1.72],
        [1.56, 1.68],
      ],
      0.06,
      m.secondary,
      undefined,
      s * 1.08,
    );
    // Low flush nose lamps + quad big-block exhausts
    b.box(0.32, 0.11, 0.08, s * 0.72, 0.44, -2.16, m.headlight);
    b.cylinder(0.058, 0.064, 0.26, 6, s * 0.38, 0.36, 2.12, m.chrome, Math.PI / 2);
    b.cylinder(0.058, 0.064, 0.26, 6, s * 0.24, 0.36, 2.12, m.chrome, Math.PI / 2);
  }
  b.box(1.86, 0.13, 0.09, 0, 0.52, 2.15, m.brakeLight);

  // 6. Vintage Can-Am racing number roundels (sloped nose + wide pontoons)
  b.decal(0.46, 0.46, 0, 0.49, -1.9, 'hood', m.decal, -0.18);
  b.decal(0.44, 0.44, 1.07, 0.5, 0.04, 'right', m.decal, 0, 0, 0.06);
  b.decal(0.44, 0.44, -1.07, 0.5, 0.04, 'left', m.decal, 0, 0, -0.06);
}

export function sculptClassicGp(b: CarMeshBatcher, m: CarMaterials): void {
  // 1. True multi-ring lofted 1967 vintage cigar-tube fuselage! (Zero boxes!)
  b.loft(
    [
      { z: -2.32, yCenter: 0.45, rx: 0.22, ry: 0.18 },
      { z: -1.86, yCenter: 0.46, rx: 0.35, ry: 0.25, flatBottom: 0.23 },
      { z: -0.95, yCenter: 0.5, rx: 0.44, ry: 0.28, flatBottom: 0.22 },
      { z: 0.25, yCenter: 0.54, rx: 0.47, ry: 0.31, flatBottom: 0.22 },
      { z: 1.42, yCenter: 0.54, rx: 0.38, ry: 0.27, flatBottom: 0.26 },
      { z: 2.18, yCenter: 0.52, rx: 0.22, ry: 0.19 },
    ],
    8,
    m.primary,
  );

  // Classic contrasting vintage nose-band stripe (open-ended sleeve conforming to cigar nose!)
  b.loft(
    [
      { z: -2.34, yCenter: 0.45, rx: 0.23, ry: 0.19 },
      { z: -2.02, yCenter: 0.46, rx: 0.33, ry: 0.24, flatBottom: 0.23 },
    ],
    8,
    m.secondary,
    0,
    false,
    false,
  );
  // Brass/chrome oval front radiator grille opening bezel + dark mesh core
  b.cylinder(0.21, 0.22, 0.07, 8, 0, 0.45, -2.34, m.chrome, Math.PI / 2, 0, 0, false);
  b.cylinder(0.16, 0.16, 0.08, 8, 0, 0.45, -2.35, m.dark, Math.PI / 2, 0, 0, false);

  // Longitudinal vintage racing stripe along upper spine
  b.tapered(
    {
      zFront: -2.04,
      zBack: -0.68,
      yBottomFront: 0.68,
      yBottomBack: 0.77,
      wBottomFront: 0.14,
      wBottomBack: 0.18,
      yTopFront: 0.7,
      yTopBack: 0.79,
      wTopFront: 0.14,
      wTopBack: 0.18,
    },
    m.secondary,
  );

  // 2. Open vintage cockpit, small curved Brooklands flyscreen, driver helmet & chrome roll hoop!
  b.box(0.54, 0.1, 0.84, 0, 0.78, -0.04, m.dark);
  // Curved tiny Brooklands clear/tinted flyscreen (3 angled facets!)
  b.box(0.34, 0.18, 0.04, 0, 0.87, -0.54, m.glass, -0.52);
  b.box(0.18, 0.16, 0.04, -0.22, 0.86, -0.46, m.glass, -0.45, 0.55);
  b.box(0.18, 0.16, 0.04, 0.22, 0.86, -0.46, m.glass, -0.45, -0.55);
  // Vintage open-face helmet + dark racing goggles
  b.icosahedron(0.2, 0, 0.96, -0.02, m.accent);
  b.box(0.24, 0.07, 0.09, 0, 0.98, -0.19, m.dark);
  // Gleaming tubular chrome roll hoop behind driver
  b.strut(-0.22, 0.76, 0.44, -0.18, 1.12, 0.44, 0.032, m.chrome, 5);
  b.strut(0.22, 0.76, 0.44, 0.18, 1.12, 0.44, 0.032, m.chrome, 5);
  b.strut(-0.18, 1.12, 0.44, 0.18, 1.12, 0.44, 0.032, m.chrome, 5);
  b.strut(0, 1.11, 0.44, 0, 0.78, 0.98, 0.028, m.chrome, 5);

  // 3. Exposed vintage chrome/steel suspension links to all 4 skinny spoked wheels!
  for (const s of [-1, 1] as const) {
    // Front wishbones & coilover strut
    b.strut(s * 0.28, 0.5, -1.52, s * 0.82, 0.48, -1.38, 0.022, m.chrome, 4);
    b.strut(s * 0.3, 0.5, -1.16, s * 0.82, 0.48, -1.38, 0.022, m.chrome, 4);
    b.strut(s * 0.26, 0.28, -1.48, s * 0.82, 0.3, -1.38, 0.022, m.titanium, 4);
    b.strut(s * 0.28, 0.28, -1.18, s * 0.82, 0.3, -1.38, 0.022, m.titanium, 4);
    // Rear suspension radius arms
    b.strut(s * 0.32, 0.52, 1.1, s * 0.84, 0.5, 1.3, 0.024, m.chrome, 4);
    b.strut(s * 0.28, 0.32, 1.08, s * 0.84, 0.34, 1.3, 0.024, m.titanium, 4);
    b.strut(s * 0.26, 0.46, 1.56, s * 0.84, 0.44, 1.3, 0.024, m.chrome, 4);
  }

  // 4. Exposed gleaming chrome exhaust manifolds sweeping down BOTH flanks into megaphone tips!
  for (const s of [-1, 1] as const) {
    // Main side collector pipe running along engine bay flank
    b.cylinder(0.052, 0.064, 1.62, 6, s * 0.46, 0.48, 1.24, m.chrome, Math.PI / 2);
    // Swept upper header branch pipes from V12/V8 engine into side collector
    b.strut(s * 0.32, 0.64, 0.54, s * 0.46, 0.5, 0.8, 0.032, m.chrome, 4);
    b.strut(s * 0.3, 0.64, 0.86, s * 0.46, 0.5, 1.12, 0.032, m.chrome, 4);
    b.strut(s * 0.28, 0.62, 1.18, s * 0.44, 0.49, 1.44, 0.032, m.chrome, 4);
    // Flared chrome megaphone tailpipe tip
    b.cylinder(0.068, 0.052, 0.28, 6, s * 0.44, 0.46, 2.04, m.chrome, Math.PI / 2);
  }

  // 5. Classic round central tail/brake lamp at rear cigar tip
  b.cylinder(0.085, 0.085, 0.08, 6, 0, 0.52, 2.2, m.brakeLight, Math.PI / 2, 0, 0, false);

  // 6. Iconic white vintage racing roundels on cigar nose & BOTH flanks!
  b.decal(0.36, 0.36, 0, 0.78, -1.12, 'hood', m.decal, -0.08);
  b.decal(0.38, 0.38, 0.48, 0.53, 0.02, 'right', m.decal);
  b.decal(0.38, 0.38, -0.48, 0.53, 0.02, 'left', m.decal);
}
