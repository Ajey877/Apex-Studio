export interface AudioEffect {
  readonly id: string;
  readonly name: string;
  readonly input: AudioNode;
  readonly output: AudioNode;

  /** Set a named parameter at an exact Web Audio time. */
  setParameter(name: string, value: number, time: number): void;

  /**
   * Phase 15: schedule a linear ramp to `value` ending at `time`.
   * Same validation as `setParameter`; uses `linearRampToValueAtTime`
   * so automation sweeps are sample-accurate instead of step-quantized.
   * The ramp starts from the parameter's value at the previous event
   * (or its current value), matching `AutomationCurve.schedule` semantics.
   */
  scheduleParameterRamp(name: string, value: number, time: number): void;

  /**
   * Phase 15: drop every event this effect has scheduled at or after `time`
   * for `name`, without touching earlier history. Used by the automation
   * scheduler when a take is stopped, paused, seeked or re-anchored, so a ramp
   * queued against a previous timeline position can never fire.
   */
  cancelScheduledParameter(name: string, time: number): void;

  /** Release all nodes owned by the effect. */
  dispose(): void;
}

export function assertFiniteEffectParameter(name: string, value: number): void {
  if (!Number.isFinite(value)) {
    throw new Error(`Effect parameter ${name} must be finite.`);
  }
}
