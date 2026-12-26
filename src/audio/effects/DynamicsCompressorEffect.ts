import { assertFiniteEffectParameter, type AudioEffect } from './AudioEffect';

/** Production-safe wrapper around a Web Audio DynamicsCompressorNode. */
export class DynamicsCompressorEffect implements AudioEffect {
  readonly name = 'Dynamics Compressor';
  readonly input: DynamicsCompressorNode;
  readonly output: DynamicsCompressorNode;

  constructor(
    private readonly context: AudioContext,
    readonly id = 'compressor',
    threshold = -24,
    knee = 30,
    ratio = 12,
    attack = 0.003,
    release = 0.25,
  ) {
    this.input = context.createDynamicsCompressor();
    this.output = this.input;
    this.setParameter('threshold', threshold, context.currentTime);
    this.setParameter('knee', knee, context.currentTime);
    this.setParameter('ratio', ratio, context.currentTime);
    this.setParameter('attack', attack, context.currentTime);
    this.setParameter('release', release, context.currentTime);
  }

  setParameter(name: string, value: number, time: number): void {
    this.applyParameter(name, value, time, 'set');
  }

  scheduleParameterRamp(name: string, value: number, time: number): void {
    this.applyParameter(name, value, time, 'ramp');
  }

  cancelScheduledParameter(name: string, time: number): void {
    if (!Number.isFinite(time)) throw new Error('Effect parameter time must be finite.');
    switch (name) {
      case 'threshold': this.input.threshold.cancelScheduledValues(time); return;
      case 'knee': this.input.knee.cancelScheduledValues(time); return;
      case 'ratio': this.input.ratio.cancelScheduledValues(time); return;
      case 'attack': this.input.attack.cancelScheduledValues(time); return;
      case 'release': this.input.release.cancelScheduledValues(time); return;
      default: throw new Error(`Unknown Dynamics Compressor effect parameter: ${name}`);
    }
  }

  private applyParameter(name: string, value: number, time: number, mode: 'set' | 'ramp'): void {
    assertFiniteEffectParameter(name, value);
    if (!Number.isFinite(time)) {
      throw new Error('Effect parameter time must be finite.');
    }

    switch (name) {
      case 'threshold':
        if (value < -100 || value > 0) {
          throw new RangeError('Compressor threshold must be between -100 and 0 dB.');
        }
        if (mode === 'ramp') this.input.threshold.linearRampToValueAtTime(value, time);
        else this.input.threshold.setValueAtTime(value, time);
        return;
      case 'knee':
        if (value < 0 || value > 40) {
          throw new RangeError('Compressor knee must be between 0 and 40 dB.');
        }
        if (mode === 'ramp') this.input.knee.linearRampToValueAtTime(value, time);
        else this.input.knee.setValueAtTime(value, time);
        return;
      case 'ratio':
        if (value < 1 || value > 20) {
          throw new RangeError('Compressor ratio must be between 1 and 20.');
        }
        if (mode === 'ramp') this.input.ratio.linearRampToValueAtTime(value, time);
        else this.input.ratio.setValueAtTime(value, time);
        return;
      case 'attack':
        if (value < 0 || value > 1) {
          throw new RangeError('Compressor attack must be between 0 and 1 seconds.');
        }
        if (mode === 'ramp') this.input.attack.linearRampToValueAtTime(value, time);
        else this.input.attack.setValueAtTime(value, time);
        return;
      case 'release':
        if (value < 0 || value > 1) {
          throw new RangeError('Compressor release must be between 0 and 1 seconds.');
        }
        if (mode === 'ramp') this.input.release.linearRampToValueAtTime(value, time);
        else this.input.release.setValueAtTime(value, time);
        return;
      default:
        throw new Error(`Unknown Dynamics Compressor effect parameter: ${name}`);
    }
  }

  get reduction(): number {
    return this.input.reduction;
  }

  dispose(): void {
    this.input.disconnect();
  }
}
