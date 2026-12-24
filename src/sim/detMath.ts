/**
 * Bit-exact cross-browser IEEE-754 deterministic math primitives.
 *
 * IEEE 754-2008 mandates exact 0.5 ULP rounding for `+`, `-`, `*`, `/`, and `Math.sqrt`
 * across every JavaScript engine (V8, SpiderMonkey, JavaScriptCore) and CPU (x86-64, ARM64).
 * By contrast, native `Math.sin`, `Math.cos`, `Math.atan`, `Math.atan2`, `Math.pow`, and
 * `Math.hypot` can differ by 1 ULP across libm implementations.
 *
 * Using these pure IEEE-754 polynomial approximations inside `TrackSpline` and `stepCarPhysics`
 * guarantees 100% bit-identical simulation trajectories, `0 ms` lap agreement, and bit-exact
 * SHA-256 `stateHash` verification across Chrome, Firefox, Safari, iOS, Android, and Node.js.
 */

export const DET_PI = 3.141592653589793;
export const DET_HALF_PI = 1.5707963267948966;
export const DET_QUARTER_PI = 0.7853981633974483;
export const DET_TWO_PI = 6.283185307179586;
const INV_HALF_PI = 0.6366197723675814; // 2 / PI
const TAN_PI_OVER_8 = 0.41421356237309503; // sqrt(2) - 1
const LN2 = 0.6931471805599453;
const INV_LN2 = 1.4426950408889634;

// Pure IEEE-754 sin polynomial on [-PI/4, PI/4] (15th-order Taylor -> |err| < 1e-16)
function sinPoly(x: number): number {
  const x2 = x * x;
  return (
    x *
    (1 +
      x2 *
        (-1 / 6 +
          x2 *
            (1 / 120 +
              x2 *
                (-1 / 5040 +
                  x2 *
                    (1 / 362880 +
                      x2 *
                        (-1 / 39916800 +
                          x2 * (1 / 6227020800 - x2 / 1307674368000)))))))
  );
}

// Pure IEEE-754 cos polynomial on [-PI/4, PI/4] (16th-order Taylor -> |err| < 1e-16)
function cosPoly(x: number): number {
  const x2 = x * x;
  return (
    1 +
    x2 *
      (-0.5 +
        x2 *
          (1 / 24 +
            x2 *
              (-1 / 720 +
                x2 *
                  (1 / 40320 +
                    x2 *
                      (-1 / 3628800 +
                        x2 *
                          (1 / 479001600 +
                            x2 * (-1 / 87178291200 + x2 / 20922789888000)))))))
  );
}

export function detSin(x: number): number {
  if (!Number.isFinite(x)) return 0;
  const k = Math.round(x * INV_HALF_PI);
  const r = x - k * DET_HALF_PI;
  const q = ((k % 4) + 4) % 4;
  if (q === 0) return sinPoly(r);
  if (q === 1) return cosPoly(r);
  if (q === 2) return -sinPoly(r);
  return -cosPoly(r);
}

export function detCos(x: number): number {
  if (!Number.isFinite(x)) return 1;
  const k = Math.round(x * INV_HALF_PI);
  const r = x - k * DET_HALF_PI;
  const q = ((k % 4) + 4) % 4;
  if (q === 0) return cosPoly(r);
  if (q === 1) return -sinPoly(r);
  if (q === 2) return -cosPoly(r);
  return sinPoly(r);
}

// Pure IEEE-754 atan on [0, tan(PI/8) ~= 0.4142] (odd series up to x^31 -> |err| < 1e-14)
function atanSmall(z: number): number {
  const z2 = z * z;
  return (
    z *
    (1 +
      z2 *
        (-1 / 3 +
          z2 *
            (1 / 5 +
              z2 *
                (-1 / 7 +
                  z2 *
                    (1 / 9 +
                      z2 *
                        (-1 / 11 +
                          z2 *
                            (1 / 13 +
                              z2 *
                                (-1 / 15 +
                                  z2 *
                                    (1 / 17 +
                                      z2 *
                                        (-1 / 19 +
                                          z2 *
                                            (1 / 21 +
                                              z2 *
                                                (-1 / 23 +
                                                  z2 *
                                                    (1 / 25 +
                                                      z2 *
                                                        (-1 / 27 +
                                                          z2 * (1 / 29 - z2 / 31)))))))))))))))
  );
}

export function detAtan(x: number): number {
  if (!Number.isFinite(x)) return x > 0 ? DET_HALF_PI : x < 0 ? -DET_HALF_PI : 0;
  const sign = x < 0 ? -1 : 1;
  const ax = x < 0 ? -x : x;
  let res: number;
  if (ax <= TAN_PI_OVER_8) {
    res = atanSmall(ax);
  } else if (ax <= 2.414213562373095) {
    // Shift around PI/4: atan(x) = PI/4 + atan((x - 1) / (x + 1))
    res = DET_QUARTER_PI + atanSmall((ax - 1) / (ax + 1));
  } else {
    // Complementary identity: atan(x) = PI/2 - atan(1 / x)
    res = DET_HALF_PI - atanSmall(1 / ax);
  }
  return sign * res;
}

export function detAtan2(y: number, x: number): number {
  if (x > 0) return detAtan(y / x);
  if (x < 0) return y >= 0 ? detAtan(y / x) + DET_PI : detAtan(y / x) - DET_PI;
  if (y > 0) return DET_HALF_PI;
  if (y < 0) return -DET_HALF_PI;
  return 0;
}

export function detHypot2(x: number, y: number): number {
  return Math.sqrt(x * x + y * y);
}

export function detHypot3(x: number, y: number, z: number): number {
  return Math.sqrt(x * x + y * y + z * z);
}

function detLn(x: number): number {
  if (!(x > 0)) return 0;
  // Scale x into [0.70710678, 1.41421356] by exact powers of 2
  let k = 0;
  let m = x;
  while (m > 1.4142135623730951) {
    m *= 0.5;
    k++;
  }
  while (m < 0.7071067811865476) {
    m *= 2.0;
    k--;
  }
  // ln(m) = 2 * (u + u^3/3 + u^5/5 + ... + u^17/17) where u = (m-1)/(m+1), |u| <= 0.1716
  const u = (m - 1) / (m + 1);
  const u2 = u * u;
  const poly =
    2 *
    u *
    (1 +
      u2 *
        (1 / 3 +
          u2 *
            (1 / 5 +
              u2 *
                (1 / 7 +
                  u2 *
                    (1 / 9 +
                      u2 * (1 / 11 + u2 * (1 / 13 + u2 * (1 / 15 + u2 / 17))))))));
  return k * LN2 + poly;
}

function detExp(x: number): number {
  if (x > 700) return Infinity;
  if (x < -700) return 0;
  const k = Math.round(x * INV_LN2);
  const r = x - k * LN2; // |r| <= LN2/2 ~= 0.3466
  // 12th-order Taylor on |r| <= 0.347 -> |err| < 1e-15
  const e =
    1 +
    r *
      (1 +
        r *
          (0.5 +
            r *
              (1 / 6 +
                r *
                  (1 / 24 +
                    r *
                      (1 / 120 +
                        r *
                          (1 / 720 +
                            r *
                              (1 / 5040 +
                                r *
                                  (1 / 40320 +
                                    r *
                                      (1 / 362880 +
                                        r *
                                          (1 / 3628800 +
                                            r * (1 / 39916800 + r / 479001600)))))))))));
  // Exact power-of-2 scaling via pure IEEE-754 multiplication
  let scale = 1;
  let n = k < 0 ? -k : k;
  let base = k < 0 ? 0.5 : 2.0;
  while (n > 0) {
    if ((n & 1) !== 0) scale *= base;
    base *= base;
    n >>= 1;
  }
  return e * scale;
}

export function detPow(base: number, exponent: number): number {
  if (exponent === 0) return 1;
  if (base === 0) return 0;
  if (base === 1) return 1;
  if (base < 0) return 0;
  return detExp(exponent * detLn(base));
}
