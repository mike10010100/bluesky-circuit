import { AdaptiveJitterBuffer, type JitterTelemetry } from '@mike10010100/skymatch';
import type { TrackSpline } from '../sim/spline';
import type { CarState } from '../sim/types';
import type { TelemetryPacket } from './protocol';

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function wrapAngle(a: number): number {
  const twoPi = Math.PI * 2;
  return ((((a + Math.PI) % twoPi) + twoPi) % twoPi) - Math.PI;
}

function cubicHermite(p0: number, m0: number, p1: number, m1: number, t: number): number {
  const t2 = t * t;
  const t3 = t2 * t;
  const h00 = 2 * t3 - 3 * t2 + 1;
  const h10 = t3 - 2 * t2 + t;
  const h01 = -2 * t3 + 3 * t2;
  const h11 = t3 - t2;
  return h00 * p0 + h10 * m0 + h01 * p1 + h11 * m1;
}

interface BufferedSnapshot {
  packet: TelemetryPacket;
  receivedAtMs: number;
}

interface PeerStreamState {
  jitter: AdaptiveJitterBuffer;
  buffer: BufferedSnapshot[];
  lastPacketAtMs: number;
  smoothedOffsetMs: number;
  hasOffset: boolean;
  violationCount: number;
  hasPrevS: boolean;
  prevTrackedS: number;
}

interface SampledRemotePose {
  s: number;
  d: number;
  yOffset: number;
  psi: number;
  vLong: number;
  vLat: number;
  yawVel: number;
  steer: number;
  rpm: number;
  bodyRoll: number;
  refPacket: TelemetryPacket;
}

const REMOTE_CHECKPOINT_GATES: ReadonlyArray<readonly [number, number, number, number]> = [
  [0, 1, 0.25, 0.45],
  [1, 2, 0.5, 0.7],
  [3, 4, 0.75, 0.95],
];

function interpolateBufferedPose(
  buf: BufferedSnapshot[],
  targetSimMs: number,
  spline: TrackSpline,
): SampledRemotePose {
  // Find bracketing snapshots [p0, p1] containing targetSimMs
  let idx = buf.length - 2;
  while (idx > 0 && buf[idx].packet.simTimeMs > targetSimMs) {
    idx--;
  }
  const p0 = buf[idx].packet;
  const p1 = buf[idx + 1].packet;
  const spanMs = Math.max(1, p1.simTimeMs - p0.simTimeMs);
  const t = clamp((targetSimMs - p0.simTimeMs) / spanMs, 0, 1);
  const spanSec = spanMs * 0.001;

  const ds = spline.deltaS(p0.s, p1.s);
  const va0 = p0.vLong * Math.cos(p0.psi) + p0.vLat * Math.sin(p0.psi);
  const va1 = p1.vLong * Math.cos(p1.psi) + p1.vLat * Math.sin(p1.psi);
  const vr0 = -p0.vLong * Math.sin(p0.psi) + p0.vLat * Math.cos(p0.psi);
  const vr1 = -p1.vLong * Math.sin(p1.psi) + p1.vLat * Math.cos(p1.psi);

  // Velocity-matched Cubic Hermite interpolation along s and d
  const dPsi = wrapAngle(p1.psi - p0.psi);
  return {
    s: spline.wrapS(p0.s + cubicHermite(0, va0 * spanSec, ds, va1 * spanSec, t)),
    d: cubicHermite(p0.d, vr0 * spanSec, p1.d, vr1 * spanSec, t),
    yOffset: Math.max(0, p0.yOffset + (p1.yOffset - p0.yOffset) * t),
    psi: wrapAngle(p0.psi + cubicHermite(0, p0.yawVel * spanSec, dPsi, p1.yawVel * spanSec, t)),
    vLong: p0.vLong + (p1.vLong - p0.vLong) * t,
    vLat: p0.vLat + (p1.vLat - p0.vLat) * t,
    yawVel: p0.yawVel + (p1.yawVel - p0.yawVel) * t,
    steer: p0.steer + (p1.steer - p0.steer) * t,
    rpm: p0.rpm + (p1.rpm - p0.rpm) * t,
    bodyRoll: p0.bodyRoll + (p1.bodyRoll - p0.bodyRoll) * t,
    refPacket: t >= 0.5 ? p1 : p0,
  };
}

function extrapolateLatestPose(
  latest: TelemetryPacket,
  targetSimMs: number,
  maxExtrapMs: number,
  spline: TrackSpline,
): SampledRemotePose {
  // Bounded dead-reckoning prediction when awaiting the next 20 Hz frame
  const extrapSec = clamp((targetSimMs - latest.simTimeMs) * 0.001, 0, maxExtrapMs * 0.001);
  const damp = Math.exp(-extrapSec * 1.4);
  const va = (latest.vLong * Math.cos(latest.psi) + latest.vLat * Math.sin(latest.psi)) * damp;
  const vr = (-latest.vLong * Math.sin(latest.psi) + latest.vLat * Math.cos(latest.psi)) * damp;
  const smp = spline.sampleAtS(latest.s);
  const dsDt = va / Math.max(0.4, 1.0 + smp.curvature * latest.d);

  return {
    s: spline.wrapS(latest.s + dsDt * extrapSec),
    d: clamp(
      latest.d + vr * extrapSec,
      -(smp.halfWidth + spline.def.wallOffset),
      smp.halfWidth + spline.def.wallOffset,
    ),
    yOffset: latest.yOffset,
    psi: wrapAngle(latest.psi + latest.yawVel * extrapSec * damp),
    vLong: latest.vLong * damp,
    vLat: latest.vLat * damp,
    yawVel: latest.yawVel * damp,
    steer: latest.steer,
    rpm: latest.rpm,
    bodyRoll: latest.bodyRoll,
    refPacket: latest,
  };
}

function advanceRemoteCheckpointsAndLap(car: CarState, normPrev: number, normCurr: number): void {
  for (let i = 0; i < REMOTE_CHECKPOINT_GATES.length; i++) {
    const [reqMask, bit, lo, hi] = REMOTE_CHECKPOINT_GATES[i];
    if (
      (car.checkpointMask & reqMask) === reqMask &&
      (car.checkpointMask & bit) === 0 &&
      normPrev < lo &&
      normCurr >= lo &&
      normCurr < hi
    ) {
      car.checkpointMask |= bit;
    }
  }
  if (normPrev > 0.85 && normCurr < 0.15) {
    if (car.lap === 0) {
      car.lap = 1;
      car.checkpointMask = 0;
    } else if (car.checkpointMask === 7) {
      car.lap++;
      car.checkpointMask = 0;
    }
  }
}

function trackSanitizedRemoteStep(
  car: CarState,
  st: PeerStreamState,
  sanitizedS: number,
  maxAllowedSpeed: number,
  spline: TrackSpline,
  dt: number,
): void {
  if (!st.hasPrevS) {
    st.hasPrevS = true;
    st.prevTrackedS = sanitizedS;
    return;
  }

  const dsStep = spline.deltaS(st.prevTrackedS, sanitizedS);
  const maxPlausibleStep = maxAllowedSpeed * Math.max(dt, 0.05) * 1.8 + 14.0;
  if (Math.abs(dsStep) > maxPlausibleStep) {
    st.violationCount++;
    car.p2pSuspect = true;
  } else {
    // Track sequential checkpoints & laps locally from sanitized arc-length transitions
    const L = spline.totalLength;
    advanceRemoteCheckpointsAndLap(car, st.prevTrackedS / L, sanitizedS / L);
  }
  st.prevTrackedS = sanitizedS;
}

function computeVerifiedTotalProgress(
  car: CarState,
  sanitizedS: number,
  trackLength: number,
): number {
  const normS = sanitizedS / trackLength;
  const effLap =
    car.lap === 0
      ? normS > 0.5
        ? normS - 1
        : normS
      : car.checkpointMask === 0 && normS > 0.75
        ? car.lap - 1 + (normS - 1)
        : car.lap - 1 + normS;
  return effLap * trackLength;
}

/**
 * Silky 60–240 FPS remote vehicle interpolator + bounded dead-reckoning predictor
 * for 20 Hz unreliable WebRTC telemetry packets.
 *
 * Uses velocity-matched Cubic Hermite splines across wrap-safe track arc-length `s` and
 * heading `psi`, keeping remote racers buttery smooth with zero teleporting or substep jitter.
 */
export class RemoteCarInterpolator {
  private streams = new Map<number, PeerStreamState>();
  private readonly fixedPlayoutDelayMs: number | null;
  private readonly maxExtrapMs: number;

  /**
   * Pass `'adaptive'` (or omit) to use `@mike10010100/skymatch`'s RFC 3550 `AdaptiveJitterBuffer`
   * per peer (38 ms crisp on LAN -> up to 120 ms on lossy Wi-Fi), or pass a fixed millisecond delay
   * for deterministic playback/testing.
   */
  constructor(playoutDelayMs: number | 'adaptive' = 'adaptive', maxExtrapMs = 220) {
    this.fixedPlayoutDelayMs = playoutDelayMs === 'adaptive' ? null : playoutDelayMs;
    this.maxExtrapMs = maxExtrapMs;
  }

  reset(): void {
    this.streams.clear();
  }

  removeSlot(slot: number): void {
    this.streams.delete(slot);
  }

  getPeerJitterTelemetry(slot: number): JitterTelemetry | null {
    return this.streams.get(slot)?.jitter.getTelemetry() ?? null;
  }

  getRecommendedPlayoutDelayMs(slot?: number): number {
    if (this.fixedPlayoutDelayMs !== null) return this.fixedPlayoutDelayMs;
    if (slot !== undefined) {
      return this.streams.get(slot)?.jitter.getRecommendedInterpDelayMs() ?? 68;
    }
    let worst = 68;
    for (const st of this.streams.values()) {
      worst = Math.max(worst, st.jitter.getRecommendedInterpDelayMs());
    }
    return worst;
  }

  pushPacket(packet: TelemetryPacket, nowMs = performance.now()): void {
    let st = this.streams.get(packet.slot);
    if (!st) {
      const jitter = new AdaptiveJitterBuffer({
        snapshotIntervalMs: 50, // 20 Hz racing telemetry
        minInterpMs: 38,
        maxInterpMs: 120,
      });
      jitter.recordPacket(packet.seq, packet.simTimeMs, nowMs);
      st = {
        jitter,
        buffer: [],
        lastPacketAtMs: nowMs,
        smoothedOffsetMs: nowMs - packet.simTimeMs,
        hasOffset: true,
        violationCount: 0,
        hasPrevS: false,
        prevTrackedS: packet.s,
      };
      this.streams.set(packet.slot, st);
    } else {
      if (!st.jitter.recordPacket(packet.seq, packet.simTimeMs, nowMs)) {
        return; // Drop out-of-order / duplicate UDP-style packet via wrap-safe seq16
      }
      st.lastPacketAtMs = nowMs;
      const sampleOffset = nowMs - packet.simTimeMs;
      st.smoothedOffsetMs = st.hasOffset
        ? st.smoothedOffsetMs + (sampleOffset - st.smoothedOffsetMs) * 0.12
        : sampleOffset;
      st.hasOffset = true;
    }

    st.buffer.push({ packet, receivedAtMs: nowMs });
    if (st.buffer.length > 16) {
      st.buffer.splice(0, st.buffer.length - 16);
    }
  }

  hasFreshSignal(slot: number, nowMs = performance.now(), staleMs = 3500): boolean {
    const st = this.streams.get(slot);
    return Boolean(st && st.buffer.length > 0 && nowMs - st.lastPacketAtMs < staleMs);
  }

  /**
   * Apply the smoothly interpolated / dead-reckoned remote pose onto `car` for the current simulation tick.
   * Returns true if a remote telemetry state was applied, false if no signal has arrived yet.
   */
  applyToCar(car: CarState, spline: TrackSpline, dt: number, nowMs = performance.now()): boolean {
    const st =
      this.streams.get(car.playerSlot >= 0 ? car.playerSlot : -1) ?? this.findStreamByCar(car);
    if (!st || st.buffer.length === 0) return false;

    const buf = st.buffer;
    const latest = buf[buf.length - 1].packet;
    const effectiveDelayMs = this.fixedPlayoutDelayMs ?? st.jitter.getRecommendedInterpDelayMs();
    const targetSimMs = nowMs - st.smoothedOffsetMs - effectiveDelayMs;

    const pose =
      buf.length >= 2 && targetSimMs <= latest.simTimeMs
        ? interpolateBufferedPose(buf, targetSimMs, spline)
        : extrapolateLatestPose(latest, targetSimMs, this.maxExtrapMs, spline);

    // Kinematic anti-cheat & anti-griefing sanitizer for untrusted remote telemetry:
    // Clamp speeds/positions to the remote car's actual CarSpec & track barrier bounds,
    // and track laps/checkpoints/progress LOCALLY from sanitized (s, d) rather than trusting forged flags!
    const sanitizedS = spline.wrapS(pose.s);
    const smpAtS = spline.sampleAtS(sanitizedS);
    const wallLimit = smpAtS.halfWidth + spline.def.wallOffset;
    const maxAllowedSpeed = car.spec.topSpeed * 1.28;
    let { vLong, vLat } = pose;
    const rawSpeed = Math.hypot(vLong, vLat);
    if (rawSpeed > maxAllowedSpeed + 8) {
      st.violationCount++;
      const scale = maxAllowedSpeed / Math.max(1, rawSpeed);
      vLong *= scale;
      vLat *= scale;
    }

    const sanitizedD = clamp(pose.d, -wallLimit, wallLimit);
    const sanitizedY = clamp(pose.yOffset, 0, 1.65);

    trackSanitizedRemoteStep(car, st, sanitizedS, maxAllowedSpeed, spline, dt);
    if (st.violationCount >= 4) {
      car.p2pSuspect = true;
    }

    const refPacket = pose.refPacket;
    car.s = sanitizedS;
    car.d = sanitizedD;
    car.yOffset = sanitizedY;
    car.psi = pose.psi;
    car.vLong = vLong;
    car.vLat = vLat;
    car.yawVel = clamp(pose.yawVel, -11, 11);
    car.speed = Math.hypot(vLong, vLat);
    car.slipAngle = car.speed > 3.5 ? Math.atan2(vLat, vLong) : 0;
    car.steerVisual = pose.steer;
    car.rpm = clamp(pose.rpm, 0, car.spec.maxRpm * 1.1);
    car.gear = clamp(refPacket.gear, 1, car.spec.gears);
    car.isDrifting = refPacket.isDrifting;
    car.boostTimer = refPacket.boosting ? 0.25 : 0;
    car.braking = refPacket.braking;
    car.bodyRoll = clamp(pose.bodyRoll, -0.25, 0.25);
    car.wheelSpin += (vLong / 0.36) * dt;

    // Compute progress locally from verified lap + arc length (never trust forged totalProgress!)
    if (!car.finished) {
      car.totalProgress = computeVerifiedTotalProgress(car, sanitizedS, spline.totalLength);
    }

    const travelPsi = wrapAngle(car.psi - car.slipAngle * 0.82);
    const visualPose = spline.toWorldPose(car.s, car.d, car.yOffset, car.psi);
    const travelPose = spline.toWorldPose(car.s, car.d, car.yOffset, travelPsi);
    car.worldPos = visualPose.pos;
    car.worldForward = visualPose.forward;
    car.travelForward = travelPose.forward;
    car.worldRight = visualPose.right;
    car.worldUp = visualPose.up;
    return true;
  }

  private findStreamByCar(car: CarState): PeerStreamState | undefined {
    const m = car.remotePeerId?.match(/^slot-(\d+)$/);
    if (m) return this.streams.get(Number(m[1]));
    return undefined;
  }
}
