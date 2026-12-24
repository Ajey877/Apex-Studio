import { assertFiniteEffectParameter, type AudioEffect } from './AudioEffect';

/**
 * Production safety limiter with a final hard ceiling stage.
 * Ceiling is expressed in dBFS; drive and mix remain automatable.
 * The final clipper is deliberately after the dry/wet sum so the dry path
 * can never bypass the configured output ceiling.
 */
export class LimiterEffect implements AudioEffect {
  readonly name = 'Limiter';
  readonly input: GainNode;
  readonly output: GainNode;
  private readonly drive: GainNode;
  private readonly limiter: DynamicsCompressorNode;
  private readonly dry: GainNode;
  private readonly wet: GainNode;
  private readonly preCeiling: GainNode;
  private readonly finalCeiling: WaveShaperNode;
  private readonly postCeiling: GainNode;
  private disposed = false;

  constructor(
    private readonly context: AudioContext,
    readonly id = 'limiter',
    ceilingDb = -0.3,
    releaseSeconds = 0.08,
    driveDb = 0,
    mix = 1,
  ) {
    this.validate('ceiling', ceilingDb); this.validate('release', releaseSeconds); this.validate('drive', driveDb); this.validate('mix', mix);
    this.input = context.createGain(); this.output = context.createGain(); this.drive = context.createGain();
    this.limiter = context.createDynamicsCompressor(); this.dry = context.createGain(); this.wet = context.createGain();
    this.preCeiling = context.createGain();
    this.finalCeiling = context.createWaveShaper();
    this.postCeiling = context.createGain();
    this.installUnityCeilingCurve();
    this.limiter.threshold.value = ceilingDb; this.limiter.knee.value = 0; this.limiter.ratio.value = 20; this.limiter.attack.value = 0.001; this.limiter.release.value = releaseSeconds;
    this.input.connect(this.dry); this.dry.connect(this.preCeiling); this.input.connect(this.drive); this.drive.connect(this.limiter); this.limiter.connect(this.wet); this.wet.connect(this.preCeiling);
    this.preCeiling.connect(this.finalCeiling); this.finalCeiling.connect(this.postCeiling); this.postCeiling.connect(this.output);
    this.setParameter('ceiling', ceilingDb, context.currentTime); this.setParameter('release', releaseSeconds, context.currentTime); this.setParameter('drive', driveDb, context.currentTime); this.setParameter('mix', mix, context.currentTime);
  }

  setParameter(name: string, value: number, time: number): void {
    this.applyParameter(name, value, time, 'set');
  }

  scheduleParameterRamp(name: string, value: number, time: number): void {
    this.applyParameter(name, value, time, 'ramp');
  }

  cancelScheduledParameter(name: string, time: number): void {
    this.assertAlive();
    if (!Number.isFinite(time)) throw new Error('Effect parameter time must be finite.');
    switch (name) {
      case 'ceiling':
        this.limiter.threshold.cancelScheduledValues(time);
        this.preCeiling.gain.cancelScheduledValues(time);
        this.postCeiling.gain.cancelScheduledValues(time);
        return;
      case 'release': this.limiter.release.cancelScheduledValues(time); return;
      case 'drive': this.drive.gain.cancelScheduledValues(time); return;
      case 'mix':
        this.dry.gain.cancelScheduledValues(time);
        this.wet.gain.cancelScheduledValues(time);
        return;
      default: throw new Error(`Unknown Limiter effect parameter: ${name}`);
    }
  }

  private applyParameter(name: string, value: number, time: number, mode: 'set' | 'ramp'): void {
    this.assertAlive(); assertFiniteEffectParameter(name, value); if (!Number.isFinite(time)) throw new Error('Effect parameter time must be finite.'); this.validate(name, value);
    switch (name) {
      case 'ceiling': {
        const ceilingLinear = Math.pow(10, value / 20);
        const inverseLinear = 1 / ceilingLinear;
        if (mode === 'ramp') {
          this.limiter.threshold.linearRampToValueAtTime(value, time);
          if (typeof this.preCeiling.gain.exponentialRampToValueAtTime === 'function') {
            this.preCeiling.gain.exponentialRampToValueAtTime(inverseLinear, time);
            this.postCeiling.gain.exponentialRampToValueAtTime(ceilingLinear, time);
          } else {
            this.preCeiling.gain.linearRampToValueAtTime(inverseLinear, time);
            this.postCeiling.gain.linearRampToValueAtTime(ceilingLinear, time);
          }
        } else {
          this.limiter.threshold.setValueAtTime(value, time);
          this.preCeiling.gain.setValueAtTime(inverseLinear, time);
          this.postCeiling.gain.setValueAtTime(ceilingLinear, time);
        }
        return;
      }
      case 'release': {
        if (mode === 'ramp') this.limiter.release.linearRampToValueAtTime(value, time);
        else this.limiter.release.setValueAtTime(value, time);
        return;
      }
      case 'drive': {
        if (mode === 'ramp') this.drive.gain.linearRampToValueAtTime(Math.pow(10, value / 20), time);
        else this.drive.gain.setValueAtTime(Math.pow(10, value / 20), time);
        return;
      }
      case 'mix': {
        if (mode === 'ramp') {
          this.dry.gain.linearRampToValueAtTime(1 - value, time);
          this.wet.gain.linearRampToValueAtTime(value, time);
        } else {
          this.dry.gain.setValueAtTime(1 - value, time);
          this.wet.gain.setValueAtTime(value, time);
        }
        return;
      }
      default: throw new Error(`Unknown Limiter effect parameter: ${name}`);
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.input.disconnect();
    this.drive.disconnect();
    this.limiter.disconnect();
    this.dry.disconnect();
    this.wet.disconnect();
    this.preCeiling.disconnect();
    this.finalCeiling.disconnect();
    this.postCeiling.disconnect();
    this.output.disconnect();
  }

  private installUnityCeilingCurve(): void {
    // Web Audio WaveShaperNode maps input domain [-1, 1] linearly across the
    // curve array and clamps |x| >= 1 to the endpoints. An identity curve on
    // [-1, 1] paired with preCeiling (1 / c(t)) and postCeiling (c(t)) keeps
    // passband gain strictly 1.000000 while dynamically hard-limiting at ±c(t).
    const n = 4097;
    const curve = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      curve[i] = (i / (n - 1)) * 2 - 1;
    }
    this.finalCeiling.curve = curve;
    this.finalCeiling.oversample = '4x';
  }

  private validate(name: string, value: number): void {
    switch (name) {
      case 'ceiling': if (value < -12 || value > 0) throw new RangeError('Limiter ceiling must be between -12 and 0 dB.'); break;
      case 'release': if (value < 0.01 || value > 1) throw new RangeError('Limiter release must be between 0.01 and 1 seconds.'); break;
      case 'drive': if (value < -12 || value > 24) throw new RangeError('Limiter drive must be between -12 and 24 dB.'); break;
      case 'mix': if (value < 0 || value > 1) throw new RangeError('Limiter mix must be between 0 and 1.'); break;
    }
  }
  private assertAlive(): void { if (this.disposed) throw new Error('Limiter effect has been disposed.'); }
}
