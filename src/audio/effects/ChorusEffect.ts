import { assertFiniteEffectParameter, type AudioEffect } from './AudioEffect';

/**
 * Production chorus effect using a modulated delay line.
 * The modulation depth and base delay are bounded so delayTime never becomes negative.
 */
export class ChorusEffect implements AudioEffect {
  readonly name = 'Chorus';
  readonly input: GainNode;
  readonly output: GainNode;

  private readonly dry: GainNode;
  private readonly wet: GainNode;
  private readonly delay: DelayNode;
  private readonly lfo: OscillatorNode;
  private readonly depth: GainNode;
  private readonly lfoOffset: ConstantSourceNode | null;
  private currentDepthSeconds: number;
  private currentDelaySeconds: number;
  private disposed = false;

  constructor(
    private readonly context: AudioContext,
    readonly id = 'chorus',
    rateHz = 1.2,
    depthSeconds = 0.003,
    delaySeconds = 0.02,
    mix = 0.25,
  ) {
    this.validateModulationPair(depthSeconds, delaySeconds);
    this.currentDepthSeconds = depthSeconds;
    this.currentDelaySeconds = delaySeconds;

    this.input = context.createGain();
    this.output = context.createGain();
    this.dry = context.createGain();
    this.wet = context.createGain();
    this.delay = context.createDelay(0.1);
    this.lfo = context.createOscillator();
    this.depth = context.createGain();
    const maybeCreateConstantSource = (context as unknown as { createConstantSource?: () => ConstantSourceNode })
      .createConstantSource;
    this.lfoOffset =
      typeof maybeCreateConstantSource === 'function'
        ? maybeCreateConstantSource.call(context)
        : null;

    this.input.connect(this.dry);
    this.dry.connect(this.output);
    this.input.connect(this.delay);
    this.delay.connect(this.wet);
    this.wet.connect(this.output);

    this.lfo.connect(this.depth);
    this.depth.connect(this.delay.delayTime);
    if (this.lfoOffset) {
      this.lfoOffset.connect(this.delay.delayTime);
    }

    this.lfo.start();
    if (this.lfoOffset) {
      this.lfoOffset.start();
    }

    this.setParameter('rate', rateHz, context.currentTime);
    this.setParameter('depth', depthSeconds, context.currentTime);
    this.setParameter('delay', delaySeconds, context.currentTime);
    this.setParameter('mix', mix, context.currentTime);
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
      case 'rate': this.lfo.frequency.cancelScheduledValues(time); return;
      case 'depth': this.depth.gain.cancelScheduledValues(time); return;
      case 'delay':
        if (this.lfoOffset) this.lfoOffset.offset.cancelScheduledValues(time);
        else this.delay.delayTime.cancelScheduledValues(time);
        return;
      case 'mix':
        this.dry.gain.cancelScheduledValues(time);
        this.wet.gain.cancelScheduledValues(time);
        return;
      default: throw new Error(`Unknown Chorus effect parameter: ${name}`);
    }
  }

  private applyParameter(name: string, value: number, time: number, mode: 'set' | 'ramp'): void {
    this.assertAlive();
    assertFiniteEffectParameter(name, value);
    if (!Number.isFinite(time)) throw new Error('Effect parameter time must be finite.');

    switch (name) {
      case 'rate':
        if (value < 0.05 || value > 20) {
          throw new RangeError('Chorus rate must be between 0.05 and 20 Hz.');
        }
        if (mode === 'ramp') this.lfo.frequency.linearRampToValueAtTime(value, time);
        else this.lfo.frequency.setValueAtTime(value, time);
        return;
      case 'depth':
        if (value < 0 || value > 0.02) {
          throw new RangeError('Chorus depth must be between 0 and 0.02 seconds.');
        }
        if (value > this.currentDelaySeconds) {
          throw new RangeError('Chorus depth cannot exceed the base delay.');
        }
        this.currentDepthSeconds = value;
        if (mode === 'ramp') this.depth.gain.linearRampToValueAtTime(value, time);
        else this.depth.gain.setValueAtTime(value, time);
        return;
      case 'delay':
        if (value < 0.005 || value > 0.08) {
          throw new RangeError('Chorus delay must be between 0.005 and 0.08 seconds.');
        }
        if (value < this.currentDepthSeconds) {
          throw new RangeError('Chorus delay cannot be smaller than the modulation depth.');
        }
        this.currentDelaySeconds = value;
        if (this.lfoOffset) {
          if (mode === 'ramp') this.lfoOffset.offset.linearRampToValueAtTime(value, time);
          else this.lfoOffset.offset.setValueAtTime(value, time);
        } else {
          if (mode === 'ramp') this.delay.delayTime.linearRampToValueAtTime(value, time);
          else this.delay.delayTime.setValueAtTime(value, time);
        }
        return;
      case 'mix':
        if (value < 0 || value > 1) {
          throw new RangeError('Chorus mix must be between 0 and 1.');
        }
        if (mode === 'ramp') {
          this.dry.gain.linearRampToValueAtTime(1 - value, time);
          this.wet.gain.linearRampToValueAtTime(value, time);
        } else {
          this.dry.gain.setValueAtTime(1 - value, time);
          this.wet.gain.setValueAtTime(value, time);
        }
        return;
      default:
        throw new Error(`Unknown Chorus effect parameter: ${name}`);
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.input.disconnect();
    this.dry.disconnect();
    this.wet.disconnect();
    this.delay.disconnect();
    this.depth.disconnect();
    this.lfo.disconnect();
    if (this.lfoOffset) {
      this.lfoOffset.disconnect();
    }
    this.output.disconnect();
    this.lfo.stop();
    if (this.lfoOffset) {
      this.lfoOffset.stop();
    }
  }

  private validateModulationPair(depthSeconds: number, delaySeconds: number): void {
    assertFiniteEffectParameter('depth', depthSeconds);
    assertFiniteEffectParameter('delay', delaySeconds);
    if (depthSeconds < 0 || depthSeconds > 0.02) {
      throw new RangeError('Chorus depth must be between 0 and 0.02 seconds.');
    }
    if (delaySeconds < 0.005 || delaySeconds > 0.08) {
      throw new RangeError('Chorus delay must be between 0.005 and 0.08 seconds.');
    }
    if (depthSeconds > delaySeconds) {
      throw new RangeError('Chorus depth cannot exceed the base delay.');
    }
  }

  private assertAlive(): void {
    if (this.disposed) throw new Error('Chorus effect has been disposed.');
  }
}
