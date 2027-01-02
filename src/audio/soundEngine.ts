import type { RaceSimulation } from '../sim/raceState';
import type { CarState, EngineTimbre, GameSettings, LaunchGrade, TrackThemeId } from '../sim/types';
import { getMusicBarData, MUSIC_BASE_BPM, MUSIC_FINAL_LAP_BPM } from './musicTracks';
import { computePackVoiceTargets, SpatialPackAudioPool } from './packAudio';

/**
 * Rich procedural Web Audio motorsport synthesizer & 90s Sega-style arcade synth-fusion soundtrack.
 *
 * Engine architecture:
 *   Sub-octave cylinder pulse + Dual detuned harmonic oscillators
 *   -> Soft-clipping overdrive WaveShaper (authentic motorsport rasp/growl)
 *   -> Dual parallel exhaust formant filters (deep pipe resonance + upper snarl)
 *   + Throttle-coupled filtered intake roar + clean gear-cut pops + redline limiter flutter.
 */
export class ArcadeSoundEngine {
  private ctx: AudioContext | null = null;
  private masterGain: GainNode | null = null;
  private sfxGain: GainNode | null = null;
  private musicGain: GainNode | null = null;
  private musicFilter: BiquadFilterNode | null = null;
  private musicTunnelSend: GainNode | null = null;
  private packPool: SpatialPackAudioPool | null = null;
  private isMuted = false;

  // Multi-layer motorsport engine nodes
  private subOsc: OscillatorNode | null = null;
  private oscA: OscillatorNode | null = null;
  private oscB: OscillatorNode | null = null;
  private turboOsc: OscillatorNode | null = null;
  private exhaustBodyFilter: BiquadFilterNode | null = null;
  private exhaustSnarlFilter: BiquadFilterNode | null = null;
  private engineGain: GainNode | null = null;
  private turboGain: GainNode | null = null;
  private intakeGain: GainNode | null = null;
  private intakeFilter: BiquadFilterNode | null = null;

  private screechGain: GainNode | null = null;
  private screechFilter: BiquadFilterNode | null = null;
  private windGain: GainNode | null = null;
  private scrapeGain: GainNode | null = null;
  private tunnelWetGain: GainNode | null = null;
  private noiseBuffer: AudioBuffer | null = null;

  private running = false;
  private musicTimer: number | null = null;
  private musicStep = 0;
  private nextNoteTime = 0;
  private musicFinalLap = false;
  private activeTheme: TrackThemeId = 'coastal';
  private activeTimbre: EngineTimbre = 'v10';
  private lastGear = 1;
  private shiftCutUntil = 0;
  private lastBoostActive = false;
  private lastCurbTick = 0;
  private lastCollisionTick = 0;
  private lastPadTick = 0;
  private lastRampTick = 0;
  private lastSmashTick = 0;
  private lastPuddleTick = 0;
  private lastRepairTick = 0;
  private lastRepairChimeTick = 0;

  unlock(): void {
    if (!this.ctx) {
      const AudioCtx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      if (!AudioCtx) return;
      this.ctx = new AudioCtx();

      this.masterGain = this.ctx.createGain();
      this.masterGain.gain.value = 0.85;
      this.masterGain.connect(this.ctx.destination);

      this.sfxGain = this.ctx.createGain();
      this.sfxGain.gain.value = 0.72;
      this.sfxGain.connect(this.masterGain);

      this.musicGain = this.ctx.createGain();
      this.musicGain.gain.value = 0.35;
      this.musicFilter = this.ctx.createBiquadFilter();
      this.musicFilter.type = 'lowpass';
      this.musicFilter.frequency.value = 18000;
      this.musicFilter.Q.value = 0.7;
      this.musicGain.connect(this.musicFilter).connect(this.masterGain);

      this.setupNoiseAndVehicleNodes();
    }
    if (this.ctx.state === 'suspended') {
      void this.ctx.resume();
    }
  }

  private createOverdriveCurve(amount = 24): Float32Array<ArrayBuffer> {
    const samples = 512;
    const curve = new Float32Array(new ArrayBuffer(samples * 4));
    for (let i = 0; i < samples; i++) {
      const x = (i * 2) / samples - 1;
      curve[i] = ((3 + amount) * x * 20 * (Math.PI / 180)) / (Math.PI + amount * Math.abs(x));
    }
    return curve;
  }

  private setupNoiseAndVehicleNodes(): void {
    if (!this.ctx || !this.sfxGain) return;

    // Shared 2-second white-noise buffer for intake air, tires, wind, sparks, snare & hi-hats
    const bufLen = this.ctx.sampleRate * 2;
    const noiseBuf = this.ctx.createBuffer(1, bufLen, this.ctx.sampleRate);
    const data = noiseBuf.getChannelData(0);
    for (let i = 0; i < bufLen; i++) {
      data[i] = Math.random() * 2 - 1;
    }
    this.noiseBuffer = noiseBuf;

    // Engine oscillator bank -> soft overdrive -> dual parallel exhaust formant filters -> master engine gain
    const preMix = this.ctx.createGain();
    preMix.gain.value = 0.65;

    const shaper = this.ctx.createWaveShaper();
    shaper.curve = this.createOverdriveCurve(18);
    shaper.oversample = '2x';

    this.exhaustBodyFilter = this.ctx.createBiquadFilter();
    this.exhaustBodyFilter.type = 'lowpass';
    this.exhaustBodyFilter.frequency.value = 420;
    this.exhaustBodyFilter.Q.value = 2.4;

    this.exhaustSnarlFilter = this.ctx.createBiquadFilter();
    this.exhaustSnarlFilter.type = 'bandpass';
    this.exhaustSnarlFilter.frequency.value = 1100;
    this.exhaustSnarlFilter.Q.value = 1.9;

    const snarlGain = this.ctx.createGain();
    snarlGain.gain.value = 0.55;

    this.engineGain = this.ctx.createGain();
    this.engineGain.gain.value = 0;

    this.subOsc = this.ctx.createOscillator();
    this.subOsc.type = 'triangle';
    this.subOsc.frequency.value = 45;
    const subGain = this.ctx.createGain();
    subGain.gain.value = 0.85;

    this.oscA = this.ctx.createOscillator();
    this.oscA.type = 'sawtooth';
    this.oscA.frequency.value = 90;

    this.oscB = this.ctx.createOscillator();
    this.oscB.type = 'sawtooth';
    this.oscB.frequency.value = 135;
    const oscBGain = this.ctx.createGain();
    oscBGain.gain.value = 0.45;

    this.subOsc.connect(subGain).connect(preMix);
    this.oscA.connect(preMix);
    this.oscB.connect(oscBGain).connect(preMix);

    preMix.connect(shaper);
    shaper.connect(this.exhaustBodyFilter).connect(this.engineGain);
    shaper.connect(this.exhaustSnarlFilter).connect(snarlGain).connect(this.engineGain);
    this.engineGain.connect(this.sfxGain);

    // Live WebAudio Tunnel Acoustic Reverb Bus (twin metallic slapback comb delays + tunnel cavern resonance!)
    const tunnelDelayA = this.ctx.createDelay(0.25);
    tunnelDelayA.delayTime.value = 0.039;
    const tunnelDelayB = this.ctx.createDelay(0.25);
    tunnelDelayB.delayTime.value = 0.071;
    const tunnelFeedback = this.ctx.createGain();
    tunnelFeedback.gain.value = 0.42;
    const tunnelFilter = this.ctx.createBiquadFilter();
    tunnelFilter.type = 'bandpass';
    tunnelFilter.frequency.value = 620;
    tunnelFilter.Q.value = 1.15;
    this.tunnelWetGain = this.ctx.createGain();
    this.tunnelWetGain.gain.value = 0;
    this.engineGain.connect(tunnelDelayA);
    this.engineGain.connect(tunnelDelayB);
    tunnelDelayA.connect(tunnelFilter);
    tunnelDelayB.connect(tunnelFilter);
    tunnelFilter.connect(tunnelFeedback).connect(tunnelDelayA);
    tunnelFilter.connect(this.tunnelWetGain).connect(this.sfxGain);

    this.musicTunnelSend = this.ctx.createGain();
    this.musicTunnelSend.gain.value = 0;
    this.musicGain?.connect(this.musicTunnelSend).connect(tunnelDelayA);

    this.packPool = new SpatialPackAudioPool(this.ctx, this.sfxGain, 3);

    // Turbo spool whine
    this.turboOsc = this.ctx.createOscillator();
    this.turboOsc.type = 'sine';
    this.turboOsc.frequency.value = 1200;
    this.turboGain = this.ctx.createGain();
    this.turboGain.gain.value = 0;
    this.turboOsc.connect(this.turboGain).connect(this.sfxGain);

    const mkNoiseChain = (
      filterType: BiquadFilterType,
      freq: number,
      q: number,
    ): { gain: GainNode; filter: BiquadFilterNode } => {
      const src = this.ctx!.createBufferSource();
      src.buffer = noiseBuf;
      src.loop = true;
      const filter = this.ctx!.createBiquadFilter();
      filter.type = filterType;
      filter.frequency.value = freq;
      filter.Q.value = q;
      const gain = this.ctx!.createGain();
      gain.gain.value = 0;
      src.connect(filter).connect(gain).connect(this.sfxGain!);
      src.start();
      return { gain, filter };
    };

    const intake = mkNoiseChain('bandpass', 650, 1.4);
    this.intakeGain = intake.gain;
    this.intakeFilter = intake.filter;

    const screech = mkNoiseChain('bandpass', 1550, 6.0);
    this.screechGain = screech.gain;
    this.screechFilter = screech.filter;

    const wind = mkNoiseChain('lowpass', 580, 1.1);
    this.windGain = wind.gain;

    const scrape = mkNoiseChain('bandpass', 2600, 2.4);
    this.scrapeGain = scrape.gain;

    this.subOsc.start();
    this.oscA.start();
    this.oscB.start();
    this.turboOsc.start();
  }

  applySettings(settings: GameSettings): void {
    this.isMuted = settings.muted;
    if (!this.ctx || !this.masterGain || !this.sfxGain || !this.musicGain) return;
    const now = this.ctx.currentTime;
    this.masterGain.gain.setTargetAtTime(settings.muted ? 0 : 0.88, now, 0.03);
    this.sfxGain.gain.setTargetAtTime(settings.sfxVolume, now, 0.03);
    this.musicGain.gain.setTargetAtTime(settings.musicVolume * 0.48, now, 0.03);
  }

  startRaceAudio(timbre: EngineTimbre, theme: TrackThemeId, settings: GameSettings): void {
    this.unlock();
    this.activeTimbre = timbre;
    this.activeTheme = theme;
    this.running = true;
    this.musicFinalLap = false;
    this.lastGear = 1;
    this.shiftCutUntil = 0;
    this.lastBoostActive = false;
    this.packPool?.resetTracker();
    this.applySettings(settings);
    this.startMusicLoop();
  }

  stopRaceAudio(): void {
    this.running = false;
    this.musicFinalLap = false;
    this.stopMusicLoop();
    if (!this.ctx) return;
    const now = this.ctx.currentTime;
    this.engineGain?.gain.setTargetAtTime(0, now, 0.05);
    this.turboGain?.gain.setTargetAtTime(0, now, 0.05);
    this.intakeGain?.gain.setTargetAtTime(0, now, 0.05);
    this.screechGain?.gain.setTargetAtTime(0, now, 0.05);
    this.windGain?.gain.setTargetAtTime(0, now, 0.05);
    this.scrapeGain?.gain.setTargetAtTime(0, now, 0.05);
    this.packPool?.silence(now);
  }

  updateVehicle(car: CarState, isPaused: boolean, packCtx?: { sim: RaceSimulation }): void {
    if (!this.ctx || !this.running) return;
    const now = this.ctx.currentTime;

    if (isPaused) {
      this.engineGain?.gain.setTargetAtTime(0, now, 0.04);
      this.tunnelWetGain?.gain.setTargetAtTime(0, now, 0.04);
      this.musicTunnelSend?.gain.setTargetAtTime(0, now, 0.04);
      this.turboGain?.gain.setTargetAtTime(0, now, 0.04);
      this.intakeGain?.gain.setTargetAtTime(0, now, 0.04);
      this.screechGain?.gain.setTargetAtTime(0, now, 0.04);
      this.windGain?.gain.setTargetAtTime(0, now, 0.04);
      this.scrapeGain?.gain.setTargetAtTime(0, now, 0.04);
      this.packPool?.silence(now);
      return;
    }

    const rpmNorm = Math.max(
      0,
      Math.min(1.04, (car.rpm - 1800) / Math.max(1000, car.spec.maxRpm - 1800)),
    );
    const load = car.throttleVisual;

    // Distinct per-archetype cylinder firing character
    let baseFreq = 72 + rpmNorm * 190;
    let harmMult = 1.5;
    let subMult = 0.5;
    let turboLevel = 0;

    if (this.activeTimbre === 'v10') {
      // High-revving 90s F1 V10 scream (rich 5th + octave harmonics)
      baseFreq = 108 + rpmNorm * 285;
      harmMult = 1.498;
      subMult = 0.5;
    } else if (this.activeTimbre === 'v8') {
      // Deep throaty mid-engine V8 roar
      baseFreq = 58 + rpmNorm * 155;
      harmMult = 1.335;
      subMult = 0.5;
    } else if (this.activeTimbre === 'turbo6') {
      // Silky JDM straight-6 + audible turbo spool
      baseFreq = 76 + rpmNorm * 195;
      harmMult = 1.502;
      subMult = 0.5;
      turboLevel = 0.036 * rpmNorm * (0.35 + 0.65 * load);
    } else {
      // Aggressive Group-B boxer rally bark + turbo
      baseFreq = 62 + rpmNorm * 165;
      harmMult = 1.255;
      subMult = 0.495;
      turboLevel = 0.032 * rpmNorm * (0.35 + 0.65 * load);
    }

    // Subtle crisp rev-limiter pulse right at redline
    const revLimiterCut = rpmNorm > 0.99 && Math.floor(now * 28) % 2 === 0 ? 0.58 : 1.0;

    // Brief crisp ignition cut + exhaust pop on upshifts
    if (car.gear > this.lastGear && car.speed > 18) {
      this.shiftCutUntil = now + 0.055;
      this.playShiftPop(this.activeTimbre === 'turbo6' || this.activeTimbre === 'rally4');
    } else if (car.gear < this.lastGear && car.speed > 20) {
      this.playDownshiftBlip();
    }
    this.lastGear = car.gear;

    const shiftDuck = now < this.shiftCutUntil ? 0.25 : 1.0;

    // Directly lock pitch with ultra-short 12ms smoothing so steady speed = rock-steady pitch!
    this.subOsc?.frequency.setTargetAtTime(baseFreq * subMult, now, 0.012);
    this.oscA?.frequency.setTargetAtTime(baseFreq, now, 0.012);
    this.oscB?.frequency.setTargetAtTime(baseFreq * harmMult, now, 0.012);

    // Exhaust formant brightness opens up dramatically under full throttle
    const bodyCutoff = 280 + rpmNorm * 950 + load * 480;
    const snarlFreq = 750 + rpmNorm * 1650 + load * 350;
    this.exhaustBodyFilter?.frequency.setTargetAtTime(bodyCutoff, now, 0.02);
    this.exhaustSnarlFilter?.frequency.setTargetAtTime(snarlFreq, now, 0.02);

    const engineVol = (0.11 + rpmNorm * 0.08 + load * 0.075) * shiftDuck * revLimiterCut;
    this.engineGain?.gain.setTargetAtTime(engineVol, now, 0.018);

    // Live tunnel acoustic reverb swells dramatically inside Underwater Glass, Neon & Rock tunnels!
    const tunnelAmt = car.inTunnel ?? 0;
    this.tunnelWetGain?.gain.setTargetAtTime(tunnelAmt * 0.68, now, 0.05);
    this.musicFilter?.frequency.setTargetAtTime(18000 - tunnelAmt * 16100, now, 0.08);
    this.musicTunnelSend?.gain.setTargetAtTime(tunnelAmt * 0.22, now, 0.08);

    // Update spatialized 3-voice rival pack Doppler engines + Final Lap adaptive tempo flag
    if (packCtx && this.packPool) {
      const sim = packCtx.sim;
      this.musicFinalLap =
        !sim.config.timeAttack &&
        sim.config.laps > 1 &&
        car.lap >= sim.config.laps &&
        sim.phase === 'racing';
      const targets = computePackVoiceTargets(
        car,
        sim.cars,
        sim.spline,
        sim.phase,
        sim.countdownSec,
        3,
      );
      this.packPool.update(targets, now, this.isMuted);
      if (sim.phase === 'racing') {
        const whoosh = this.packPool.detectOvertakeWhoosh(
          car,
          sim.cars,
          sim.spline,
          sim.raceTimeSec,
        );
        if (whoosh) this.playOvertakeWhoosh(whoosh.pan);
      }
    } else {
      this.musicFinalLap = false;
      this.packPool?.silence(now);
    }

    // Throttle-coupled intake/exhaust air roar (gives physical breath & weight to the engine)
    this.intakeFilter?.frequency.setTargetAtTime(360 + rpmNorm * 1200, now, 0.03);
    this.intakeGain?.gain.setTargetAtTime((0.02 + rpmNorm * 0.065) * (0.3 + 0.7 * load), now, 0.03);

    this.turboOsc?.frequency.setTargetAtTime(1100 + rpmNorm * 2700, now, 0.03);
    this.turboGain?.gain.setTargetAtTime(turboLevel * shiftDuck, now, 0.03);

    // Drift exit boost chime
    const boosting = car.boostTimer > 0;
    if (boosting && !this.lastBoostActive) {
      this.playBoostBurst();
    }
    this.lastBoostActive = boosting;

    // Tire scrub & drift screech driven by REAL physical tire slip (audible front understeer howl + drift squeal!)
    const slipIntensity = car.speed > 18 ? Math.max(0, car.tireSlip - 0.36) / 0.64 : 0;
    const driftBoost = car.isDrifting ? Math.abs(car.slipAngle) * 0.35 : 0;
    const screechLevel = Math.min(0.22, slipIntensity * 0.16 + driftBoost);
    const screechFreq = car.isDrifting
      ? 1350 + Math.abs(car.slipAngle) * 1050
      : 920 + slipIntensity * 580; // lower rubber scrub howl when pushing front tires into understeer
    this.screechGain?.gain.setTargetAtTime(screechLevel, now, 0.03);
    this.screechFilter?.frequency.setTargetAtTime(screechFreq, now, 0.04);

    // Slipstream + high-speed wind rush
    const windLevel = Math.max(0, (car.speed - 52) / 40) * 0.075 + car.draftAmount * 0.16;
    this.windGain?.gain.setTargetAtTime(windLevel, now, 0.05);

    // Wall scrape sparks sound
    const scrapeLevel = car.wallScraping > 0.2 ? car.wallScraping * 0.2 : 0;
    this.scrapeGain?.gain.setTargetAtTime(scrapeLevel, now, 0.025);

    // Tactile curb, collision, stunt, and pit repair one-shot triggers
    this.updateVehicleEventSfx(car, now);
  }

  private updateVehicleEventSfx(car: CarState, now: number): void {
    if (car.onCurb && car.speed > 16 && now - this.lastCurbTick > 0.05) {
      this.lastCurbTick = now;
      this.playCurbThump();
    }
    if (car.collisionImpulse > 0.32 && now - this.lastCollisionTick > 0.16) {
      this.lastCollisionTick = now;
      this.playCollisionThud(car.collisionImpulse);
    }
    if (car.padImpulse > 0.72 && now - this.lastPadTick > 0.25) {
      this.lastPadTick = now;
      this.playBoostPadChime();
    }
    if (car.rampImpulse > 0.72 && now - this.lastRampTick > 0.35) {
      this.lastRampTick = now;
      this.playRampLaunchWhoosh();
    }
    if (car.smashImpulse > 0.72 && now - this.lastSmashTick > 0.18) {
      this.lastSmashTick = now;
      this.playSmashGateCrash();
    }
    if (car.puddleImpulse > 0.72 && now - this.lastPuddleTick > 0.25) {
      this.lastPuddleTick = now;
      this.playHydroplaneSplash();
    }
    if (car.inPitRepair && car.health < 0.999 && now - this.lastRepairTick > 0.11) {
      this.lastRepairTick = now;
      this.playPitRepairPulse(car.health);
    }
    if (car.pitRepairFlash > 0.82 && now - this.lastRepairChimeTick > 0.5) {
      this.lastRepairChimeTick = now;
      this.playPitRepairComplete();
    }
  }

  playCountdownBeep(isGo: boolean): void {
    if (!this.ctx || !this.sfxGain) return;
    const now = this.ctx.currentTime;
    const osc = this.ctx.createOscillator();
    const gain = this.ctx.createGain();
    osc.type = 'triangle';
    osc.frequency.setValueAtTime(isGo ? 880 : 440, now);
    if (isGo) osc.frequency.setValueAtTime(1318.5, now + 0.08);
    gain.gain.setValueAtTime(0.24, now);
    gain.gain.exponentialRampToValueAtTime(0.001, now + (isGo ? 0.48 : 0.22));
    osc.connect(gain).connect(this.sfxGain);
    osc.start(now);
    osc.stop(now + (isGo ? 0.5 : 0.24));
  }

  playLapChime(isFinish: boolean): void {
    if (!this.ctx || !this.sfxGain) return;
    const notes = isFinish ? [523.25, 659.25, 783.99, 1046.5] : [659.25, 880, 1046.5];
    const now = this.ctx.currentTime;
    notes.forEach((freq, idx) => {
      const osc = this.ctx!.createOscillator();
      const g = this.ctx!.createGain();
      osc.type = 'triangle';
      const t0 = now + idx * 0.08;
      osc.frequency.setValueAtTime(freq, t0);
      g.gain.setValueAtTime(0.22, t0);
      g.gain.exponentialRampToValueAtTime(0.001, t0 + 0.28);
      osc.connect(g).connect(this.sfxGain!);
      osc.start(t0);
      osc.stop(t0 + 0.3);
    });
  }

  playPerfectStartStinger(grade: LaunchGrade): void {
    if (!this.ctx || !this.sfxGain || grade === 'none') return;
    const now = this.ctx.currentTime;
    if (grade === 'wheelspin') {
      const osc = this.ctx.createOscillator();
      const g = this.ctx.createGain();
      osc.type = 'sawtooth';
      osc.frequency.setValueAtTime(760, now);
      osc.frequency.exponentialRampToValueAtTime(280, now + 0.22);
      g.gain.setValueAtTime(0.14, now);
      g.gain.exponentialRampToValueAtTime(0.001, now + 0.24);
      osc.connect(g).connect(this.sfxGain);
      osc.start(now);
      osc.stop(now + 0.25);
      return;
    }
    const notes =
      grade === 'perfect' ? [440, 554.37, 659.25, 880, 1318.5] : [523.25, 659.25, 783.99];
    const step = grade === 'perfect' ? 0.045 : 0.065;
    notes.forEach((freq, idx) => {
      const osc = this.ctx!.createOscillator();
      const g = this.ctx!.createGain();
      osc.type = grade === 'perfect' ? 'sawtooth' : 'triangle';
      const filt = this.ctx!.createBiquadFilter();
      filt.type = 'lowpass';
      filt.frequency.value = grade === 'perfect' ? 3200 : 2200;
      const t0 = now + idx * step;
      osc.frequency.setValueAtTime(freq, t0);
      g.gain.setValueAtTime(grade === 'perfect' ? 0.16 : 0.14, t0);
      g.gain.exponentialRampToValueAtTime(0.001, t0 + 0.28);
      osc.connect(filt).connect(g).connect(this.sfxGain!);
      osc.start(t0);
      osc.stop(t0 + 0.3);
    });
  }

  playFinalLapStinger(): void {
    if (!this.ctx || !this.sfxGain) return;
    const now = this.ctx.currentTime;
    const fanfare = [587.33, 739.99, 880, 1174.66];
    fanfare.forEach((freq, idx) => {
      const osc = this.ctx!.createOscillator();
      const g = this.ctx!.createGain();
      osc.type = 'sawtooth';
      const filt = this.ctx!.createBiquadFilter();
      filt.type = 'lowpass';
      filt.frequency.setValueAtTime(3400, now);
      const t0 = now + idx * 0.075;
      const dur = idx === fanfare.length - 1 ? 0.42 : 0.18;
      osc.frequency.setValueAtTime(freq, t0);
      g.gain.setValueAtTime(0.18, t0);
      g.gain.exponentialRampToValueAtTime(0.001, t0 + dur);
      osc.connect(filt).connect(g).connect(this.sfxGain!);
      osc.start(t0);
      osc.stop(t0 + dur + 0.02);
    });
  }

  playNewRecordStinger(): void {
    if (!this.ctx || !this.sfxGain) return;
    const now = this.ctx.currentTime;
    [523.25, 659.25, 783.99, 1046.5, 1318.5].forEach((freq, idx) => {
      const osc = this.ctx!.createOscillator();
      const g = this.ctx!.createGain();
      osc.type = 'triangle';
      const t0 = now + idx * 0.06;
      osc.frequency.setValueAtTime(freq, t0);
      g.gain.setValueAtTime(0.18, t0);
      g.gain.exponentialRampToValueAtTime(0.001, t0 + 0.34);
      osc.connect(g).connect(this.sfxGain!);
      osc.start(t0);
      osc.stop(t0 + 0.36);
    });
  }

  playOvertakeWhoosh(pan: number): void {
    if (!this.ctx || !this.sfxGain || !this.noiseBuffer) return;
    const now = this.ctx.currentTime;
    const src = this.ctx.createBufferSource();
    src.buffer = this.noiseBuffer;
    const filt = this.ctx.createBiquadFilter();
    filt.type = 'bandpass';
    filt.frequency.setValueAtTime(380, now);
    filt.frequency.exponentialRampToValueAtTime(1600, now + 0.08);
    filt.frequency.exponentialRampToValueAtTime(420, now + 0.22);
    filt.Q.value = 1.8;
    const g = this.ctx.createGain();
    g.gain.setValueAtTime(0.001, now);
    g.gain.linearRampToValueAtTime(0.14, now + 0.06);
    g.gain.exponentialRampToValueAtTime(0.001, now + 0.23);
    const panner = this.ctx.createStereoPanner();
    panner.pan.value = Math.max(-0.95, Math.min(0.95, pan));
    src.connect(filt).connect(g).connect(panner).connect(this.sfxGain);
    src.start(now);
    src.stop(now + 0.25);
  }

  private playPitRepairPulse(health: number): void {
    if (!this.ctx || !this.sfxGain) return;
    const now = this.ctx.currentTime;
    const osc = this.ctx.createOscillator();
    const g = this.ctx.createGain();
    osc.type = 'sine';
    const f = 520 + Math.max(0, Math.min(1, health)) * 540;
    osc.frequency.setValueAtTime(f, now);
    osc.frequency.exponentialRampToValueAtTime(f * 1.12, now + 0.08);
    g.gain.setValueAtTime(0.11, now);
    g.gain.exponentialRampToValueAtTime(0.001, now + 0.09);
    osc.connect(g).connect(this.sfxGain);
    osc.start(now);
    osc.stop(now + 0.095);
  }

  private playPitRepairComplete(): void {
    if (!this.ctx || !this.sfxGain) return;
    const now = this.ctx.currentTime;
    [783.99, 1046.5, 1567.98].forEach((freq, idx) => {
      const osc = this.ctx!.createOscillator();
      const g = this.ctx!.createGain();
      osc.type = 'triangle';
      const t0 = now + idx * 0.06;
      osc.frequency.setValueAtTime(freq, t0);
      g.gain.setValueAtTime(0.18, t0);
      g.gain.exponentialRampToValueAtTime(0.001, t0 + 0.24);
      osc.connect(g).connect(this.sfxGain!);
      osc.start(t0);
      osc.stop(t0 + 0.26);
    });
  }

  /** Bright OutRun / Daytona arcade arpeggio when extending checkpoint time or banking a big combo. */
  playTimeExtendStinger(): void {
    if (!this.ctx || !this.sfxGain || !this.running) return;
    const now = this.ctx.currentTime;
    const notes = [587.33, 739.99, 880, 1174.66];
    notes.forEach((freq, idx) => {
      const osc = this.ctx!.createOscillator();
      const g = this.ctx!.createGain();
      osc.type = 'sawtooth';
      const t0 = now + idx * 0.055;
      osc.frequency.setValueAtTime(freq, t0);
      g.gain.setValueAtTime(0.14, t0);
      g.gain.exponentialRampToValueAtTime(0.001, t0 + 0.22);
      osc.connect(g).connect(this.sfxGain!);
      osc.start(t0);
      osc.stop(t0 + 0.24);
    });
  }

  /** Dramatic downward arcade horn + low thump for Elimination Knockouts or broken combos. */
  playKnockoutStinger(): void {
    if (!this.ctx || !this.sfxGain || !this.running) return;
    const now = this.ctx.currentTime;
    const notes = [311.13, 233.08, 155.56];
    notes.forEach((freq, idx) => {
      const osc = this.ctx!.createOscillator();
      const g = this.ctx!.createGain();
      osc.type = 'sawtooth';
      const t0 = now + idx * 0.085;
      osc.frequency.setValueAtTime(freq, t0);
      g.gain.setValueAtTime(0.18, t0);
      g.gain.exponentialRampToValueAtTime(0.001, t0 + 0.28);
      osc.connect(g).connect(this.sfxGain!);
      osc.start(t0);
      osc.stop(t0 + 0.3);
    });
  }

  private playShiftPop(withTurboFlutter: boolean): void {
    if (!this.ctx || !this.sfxGain) return;
    const now = this.ctx.currentTime;
    // Exhaust crackle pop
    const osc = this.ctx.createOscillator();
    const g = this.ctx.createGain();
    osc.type = 'sawtooth';
    osc.frequency.setValueAtTime(165, now);
    osc.frequency.exponentialRampToValueAtTime(48, now + 0.075);
    g.gain.setValueAtTime(0.16, now);
    g.gain.exponentialRampToValueAtTime(0.001, now + 0.085);
    osc.connect(g).connect(this.sfxGain);
    osc.start(now);
    osc.stop(now + 0.09);

    // Optional turbo blow-off flutter ("stututu") on JDM & Rally cars!
    if (withTurboFlutter && this.noiseBuffer) {
      const src = this.ctx.createBufferSource();
      src.buffer = this.noiseBuffer;
      const filt = this.ctx.createBiquadFilter();
      filt.type = 'bandpass';
      filt.frequency.setValueAtTime(2400, now);
      filt.frequency.exponentialRampToValueAtTime(1100, now + 0.14);
      filt.Q.value = 5.0;
      const ng = this.ctx.createGain();
      ng.gain.setValueAtTime(0.11, now);
      ng.gain.exponentialRampToValueAtTime(0.001, now + 0.15);
      src.connect(filt).connect(ng).connect(this.sfxGain);
      src.start(now);
      src.stop(now + 0.16);
    }
  }

  private playDownshiftBlip(): void {
    if (!this.ctx || !this.sfxGain) return;
    const now = this.ctx.currentTime;
    const osc = this.ctx.createOscillator();
    const g = this.ctx.createGain();
    osc.type = 'triangle';
    osc.frequency.setValueAtTime(125, now);
    osc.frequency.exponentialRampToValueAtTime(220, now + 0.06);
    g.gain.setValueAtTime(0.11, now);
    g.gain.exponentialRampToValueAtTime(0.001, now + 0.09);
    osc.connect(g).connect(this.sfxGain);
    osc.start(now);
    osc.stop(now + 0.1);
  }

  private playBoostBurst(): void {
    if (!this.ctx || !this.sfxGain) return;
    const now = this.ctx.currentTime;
    const osc = this.ctx.createOscillator();
    const g = this.ctx.createGain();
    osc.type = 'sawtooth';
    osc.frequency.setValueAtTime(260, now);
    osc.frequency.exponentialRampToValueAtTime(820, now + 0.24);
    const f = this.ctx.createBiquadFilter();
    f.type = 'lowpass';
    f.frequency.setValueAtTime(2400, now);
    g.gain.setValueAtTime(0.14, now);
    g.gain.exponentialRampToValueAtTime(0.001, now + 0.34);
    osc.connect(f).connect(g).connect(this.sfxGain);
    osc.start(now);
    osc.stop(now + 0.36);
  }

  private playCurbThump(): void {
    if (!this.ctx || !this.sfxGain) return;
    const now = this.ctx.currentTime;
    const osc = this.ctx.createOscillator();
    const g = this.ctx.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(98, now);
    osc.frequency.exponentialRampToValueAtTime(42, now + 0.045);
    g.gain.setValueAtTime(0.16, now);
    g.gain.exponentialRampToValueAtTime(0.001, now + 0.05);
    osc.connect(g).connect(this.sfxGain);
    osc.start(now);
    osc.stop(now + 0.055);
  }

  private playCollisionThud(intensity: number): void {
    if (!this.ctx || !this.sfxGain) return;
    const now = this.ctx.currentTime;
    const amp = Math.min(0.32, 0.14 + intensity * 0.18);
    // Low body thud
    const osc = this.ctx.createOscillator();
    const g = this.ctx.createGain();
    osc.type = 'triangle';
    osc.frequency.setValueAtTime(140, now);
    osc.frequency.exponentialRampToValueAtTime(38, now + 0.11);
    g.gain.setValueAtTime(amp, now);
    g.gain.exponentialRampToValueAtTime(0.001, now + 0.13);
    osc.connect(g).connect(this.sfxGain);
    osc.start(now);
    osc.stop(now + 0.14);

    // Metallic crunch burst
    if (this.noiseBuffer) {
      const src = this.ctx.createBufferSource();
      src.buffer = this.noiseBuffer;
      const filt = this.ctx.createBiquadFilter();
      filt.type = 'bandpass';
      filt.frequency.setValueAtTime(950, now);
      filt.Q.value = 1.6;
      const ng = this.ctx.createGain();
      ng.gain.setValueAtTime(amp * 0.65, now);
      ng.gain.exponentialRampToValueAtTime(0.001, now + 0.1);
      src.connect(filt).connect(ng).connect(this.sfxGain);
      src.start(now);
      src.stop(now + 0.11);
    }
  }

  private playBoostPadChime(): void {
    if (!this.ctx || !this.sfxGain) return;
    const now = this.ctx.currentTime;
    // Soaring F-Zero hyper-chevron synth sweep!
    const osc1 = this.ctx.createOscillator();
    const osc2 = this.ctx.createOscillator();
    const g = this.ctx.createGain();
    osc1.type = 'sawtooth';
    osc2.type = 'triangle';
    osc1.frequency.setValueAtTime(340, now);
    osc1.frequency.exponentialRampToValueAtTime(1180, now + 0.28);
    osc2.frequency.setValueAtTime(510, now);
    osc2.frequency.exponentialRampToValueAtTime(1760, now + 0.28);
    const filt = this.ctx.createBiquadFilter();
    filt.type = 'lowpass';
    filt.frequency.setValueAtTime(2800, now);
    g.gain.setValueAtTime(0.18, now);
    g.gain.exponentialRampToValueAtTime(0.001, now + 0.34);
    osc1.connect(filt);
    osc2.connect(filt);
    filt.connect(g).connect(this.sfxGain);
    osc1.start(now);
    osc2.start(now);
    osc1.stop(now + 0.36);
    osc2.stop(now + 0.36);
  }

  private playRampLaunchWhoosh(): void {
    if (!this.ctx || !this.sfxGain || !this.noiseBuffer) return;
    const now = this.ctx.currentTime;
    const src = this.ctx.createBufferSource();
    src.buffer = this.noiseBuffer;
    const filt = this.ctx.createBiquadFilter();
    filt.type = 'bandpass';
    filt.frequency.setValueAtTime(420, now);
    filt.frequency.exponentialRampToValueAtTime(2200, now + 0.26);
    filt.Q.value = 2.4;
    const g = this.ctx.createGain();
    g.gain.setValueAtTime(0.16, now);
    g.gain.exponentialRampToValueAtTime(0.001, now + 0.32);
    src.connect(filt).connect(g).connect(this.sfxGain);
    src.start(now);
    src.stop(now + 0.34);
  }

  private playSmashGateCrash(): void {
    if (!this.ctx || !this.sfxGain || !this.noiseBuffer) return;
    const now = this.ctx.currentTime;
    // Punchy low impact + bright shatter scatter!
    const osc = this.ctx.createOscillator();
    const og = this.ctx.createGain();
    osc.type = 'square';
    osc.frequency.setValueAtTime(220, now);
    osc.frequency.exponentialRampToValueAtTime(52, now + 0.14);
    og.gain.setValueAtTime(0.17, now);
    og.gain.exponentialRampToValueAtTime(0.001, now + 0.16);
    osc.connect(og).connect(this.sfxGain);
    osc.start(now);
    osc.stop(now + 0.17);

    const src = this.ctx.createBufferSource();
    src.buffer = this.noiseBuffer;
    const filt = this.ctx.createBiquadFilter();
    filt.type = 'highpass';
    filt.frequency.setValueAtTime(1600, now);
    const ng = this.ctx.createGain();
    ng.gain.setValueAtTime(0.22, now);
    ng.gain.exponentialRampToValueAtTime(0.001, now + 0.24);
    src.connect(filt).connect(ng).connect(this.sfxGain);
    src.start(now);
    src.stop(now + 0.25);
  }

  private playHydroplaneSplash(): void {
    if (!this.ctx || !this.sfxGain || !this.noiseBuffer) return;
    const now = this.ctx.currentTime;
    const src = this.ctx.createBufferSource();
    src.buffer = this.noiseBuffer;
    const filt = this.ctx.createBiquadFilter();
    filt.type = 'bandpass';
    filt.frequency.setValueAtTime(750, now);
    filt.frequency.exponentialRampToValueAtTime(1850, now + 0.16);
    filt.Q.value = 1.2;
    const g = this.ctx.createGain();
    g.gain.setValueAtTime(0.2, now);
    g.gain.exponentialRampToValueAtTime(0.001, now + 0.22);
    src.connect(filt).connect(g).connect(this.sfxGain);
    src.start(now);
    src.stop(now + 0.24);
  }

  private playDrumSnare(now: number): void {
    if (!this.ctx || !this.musicGain || !this.noiseBuffer) return;
    const src = this.ctx.createBufferSource();
    src.buffer = this.noiseBuffer;
    const filt = this.ctx.createBiquadFilter();
    filt.type = 'highpass';
    filt.frequency.setValueAtTime(1100, now);
    const g = this.ctx.createGain();
    g.gain.setValueAtTime(0.16, now);
    g.gain.exponentialRampToValueAtTime(0.001, now + 0.13);
    src.connect(filt).connect(g).connect(this.musicGain);
    src.start(now);
    src.stop(now + 0.14);

    // Snare body snap
    const osc = this.ctx.createOscillator();
    const og = this.ctx.createGain();
    osc.type = 'triangle';
    osc.frequency.setValueAtTime(210, now);
    osc.frequency.exponentialRampToValueAtTime(110, now + 0.06);
    og.gain.setValueAtTime(0.12, now);
    og.gain.exponentialRampToValueAtTime(0.001, now + 0.07);
    osc.connect(og).connect(this.musicGain);
    osc.start(now);
    osc.stop(now + 0.08);
  }

  private playHiHat(now: number, open: boolean): void {
    if (!this.ctx || !this.musicGain || !this.noiseBuffer) return;
    const src = this.ctx.createBufferSource();
    src.buffer = this.noiseBuffer;
    const filt = this.ctx.createBiquadFilter();
    filt.type = 'highpass';
    filt.frequency.setValueAtTime(6800, now);
    const g = this.ctx.createGain();
    const dur = open ? 0.11 : 0.035;
    g.gain.setValueAtTime(open ? 0.075 : 0.045, now);
    g.gain.exponentialRampToValueAtTime(0.001, now + dur);
    src.connect(filt).connect(g).connect(this.musicGain);
    src.start(now);
    src.stop(now + dur + 0.01);
  }

  private playBrassStab(now: number, freqs: number[], dur: number): void {
    if (!this.ctx || !this.musicGain) return;
    const filt = this.ctx.createBiquadFilter();
    filt.type = 'lowpass';
    filt.frequency.setValueAtTime(2600, now);
    filt.frequency.exponentialRampToValueAtTime(900, now + dur);
    const g = this.ctx.createGain();
    g.gain.setValueAtTime(0.001, now);
    g.gain.linearRampToValueAtTime(0.055, now + 0.015);
    g.gain.exponentialRampToValueAtTime(0.001, now + dur);
    filt.connect(g).connect(this.musicGain);

    for (const f of freqs) {
      const osc = this.ctx.createOscillator();
      osc.type = 'sawtooth';
      osc.frequency.setValueAtTime(f, now);
      osc.connect(filt);
      osc.start(now);
      osc.stop(now + dur + 0.02);
    }
  }

  private scheduleMusicStep(now: number, stepIdx: number): void {
    if (!this.ctx || !this.musicGain) return;
    const stepInBar = stepIdx % 16;
    const bar = Math.floor(stepIdx / 16) % 16;
    const barData = getMusicBarData(this.activeTheme, bar, stepInBar);
    const transpose = this.musicFinalLap ? barData.finalLapTranspose : 1.0;
    const bassPattern = [1, 0, 1, 2, 0, 1, 2, 1, 1, 0, 2, 1, 0, 1, 1.5, 2];

    // 1. Punchy arcade drum kit: Kick, Snare, Crisp 16th Hi-hats (double-time energy on Chorus/Final Lap!)
    if (stepInBar % 4 === 0 || stepInBar === 14) {
      const kOsc = this.ctx.createOscillator();
      const kGain = this.ctx.createGain();
      kOsc.type = 'sine';
      kOsc.frequency.setValueAtTime(145, now);
      kOsc.frequency.exponentialRampToValueAtTime(42, now + 0.085);
      kGain.gain.setValueAtTime(stepInBar === 14 ? 0.18 : 0.28, now);
      kGain.gain.exponentialRampToValueAtTime(0.001, now + 0.1);
      kOsc.connect(kGain).connect(this.musicGain);
      kOsc.start(now);
      kOsc.stop(now + 0.11);
    }
    if (stepInBar === 4 || stepInBar === 12 || (barData.isTurnaroundBeat && stepInBar % 2 === 0)) {
      this.playDrumSnare(now);
    }
    if (this.musicFinalLap || barData.isChorus || stepInBar % 2 === 0 || stepInBar === 15) {
      this.playHiHat(now, stepInBar === 2 || stepInBar === 10);
    }

    // 2. Syncopated octave FM slap-bassline
    const bMult = bassPattern[stepInBar];
    if (bMult > 0) {
      const bOsc = this.ctx.createOscillator();
      const bFilt = this.ctx.createBiquadFilter();
      const bGain = this.ctx.createGain();
      bOsc.type = 'sawtooth';
      bOsc.frequency.setValueAtTime(barData.bassRoot * bMult * transpose, now);
      bFilt.type = 'lowpass';
      bFilt.frequency.setValueAtTime(barData.isChorus ? 1680 : 1400, now);
      bFilt.frequency.exponentialRampToValueAtTime(260, now + 0.09);
      bGain.gain.setValueAtTime(0.18, now);
      bGain.gain.exponentialRampToValueAtTime(0.001, now + 0.095);
      bOsc.connect(bFilt).connect(bGain).connect(this.musicGain);
      bOsc.start(now);
      bOsc.stop(now + 0.1);
    }

    // 3. Bright 90s polyphonic synth-brass chord stabs (adds octave shimmer on Final Lap!)
    if (stepInBar === 0 || stepInBar === 6 || stepInBar === 10) {
      const freqs = barData.chord.map((f) => f * transpose);
      if (this.musicFinalLap) freqs.push(freqs[0] * 2);
      this.playBrassStab(now, freqs, stepInBar === 0 ? 0.28 : 0.16);
    }

    // 4. Detuned dual-osc arcade lead melody (with bar-7 / bar-15 turnaround arpeggios)
    const leadFreq = barData.leadStepNote * transpose;
    if (leadFreq > 0) {
      const lFilt = this.ctx.createBiquadFilter();
      lFilt.type = 'lowpass';
      lFilt.frequency.setValueAtTime(barData.isChorus || this.musicFinalLap ? 3900 : 3200, now);
      const lGain = this.ctx.createGain();
      lGain.gain.setValueAtTime(0.001, now);
      lGain.gain.linearRampToValueAtTime(barData.isChorus ? 0.085 : 0.075, now + 0.012);
      lGain.gain.exponentialRampToValueAtTime(0.001, now + 0.19);
      lFilt.connect(lGain).connect(this.musicGain);

      for (const detune of [-5, 5]) {
        const osc = this.ctx.createOscillator();
        osc.type = 'sawtooth';
        osc.frequency.setValueAtTime(leadFreq, now);
        osc.detune.setValueAtTime(detune, now);
        osc.connect(lFilt);
        osc.start(now);
        osc.stop(now + 0.21);
      }
    }
  }

  private startMusicLoop(): void {
    this.stopMusicLoop();
    this.musicStep = 0;
    this.nextNoteTime = this.ctx ? this.ctx.currentTime + 0.04 : 0;

    // Sample-accurate Web Audio lookahead scheduler (zero setInterval tempo jitter!)
    this.musicTimer = window.setInterval(() => {
      if (!this.ctx || !this.musicGain || !this.running || this.ctx.state !== 'running') return;
      const bpm = this.musicFinalLap ? MUSIC_FINAL_LAP_BPM : MUSIC_BASE_BPM;
      const stepSec = 60 / bpm / 4;
      if (this.nextNoteTime < this.ctx.currentTime - 0.15) {
        this.nextNoteTime = this.ctx.currentTime + 0.02;
      }
      while (this.nextNoteTime < this.ctx.currentTime + 0.12) {
        this.scheduleMusicStep(this.nextNoteTime, this.musicStep);
        this.musicStep++;
        this.nextNoteTime += stepSec;
      }
    }, 35);
  }

  private stopMusicLoop(): void {
    if (this.musicTimer !== null) {
      window.clearInterval(this.musicTimer);
      this.musicTimer = null;
    }
  }
}
