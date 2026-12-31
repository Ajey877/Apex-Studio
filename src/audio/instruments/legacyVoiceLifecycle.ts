import type { InstrumentVoiceHandle } from '../instrumentRegistry';
import { pitchBendToFrequencyFactor } from './legacyVoiceUtils';

/**
 * One pitched oscillator of a legacy voice and the exact base frequency it
 * was tuned to at build time (pitch-bend S2 corrections).
 *
 * The base is captured EXPLICITLY by the renderer at oscillator creation —
 * the same expression it schedules into `frequency.setValueAtTime(...)`,
 * harmonic/partial multiplier included. It is never re-discovered from
 * `AudioParam.value` afterwards: with a voice scheduled in the future
 * (note time > context currentTime), or after a ramp has been scheduled,
 * `.value` no longer reliably reports the oscillator's intended tuning.
 * Modulation LFOs and buffer/noise sources are simply never registered.
 */
export interface LegacyBendTarget {
  source: OscillatorNode;
  baseFrequency: number;
}

export const createLegacyVoiceHandle = (
  sources: AudioScheduledSourceNode[],
  onEnded?: () => void,
  bendTargets?: readonly LegacyBendTarget[],
): InstrumentVoiceHandle => {
  let stopped = false;
  let completed = false;
  let remaining = sources.length;

  const complete = () => {
    if (completed) return;
    completed = true;
    onEnded?.();
  };

  if (remaining === 0) {
    complete();
  } else {
    for (const source of sources) {
      source.onended = () => {
        if (remaining > 0) remaining -= 1;
        if (remaining === 0) complete();
      };
    }
  }

  const handle: InstrumentVoiceHandle = {
    stop: (time?: number) => {
      if (stopped) return;
      stopped = true;
      for (const source of sources) {
        try {
          source.stop(time);
        } catch {
          // A source that has already stopped is safe to ignore.
        }
      }
    },
  };

  if (bendTargets && bendTargets.length > 0) {
    handle.setPitchBend = (value: number, time?: number) => {
      const factor = pitchBendToFrequencyFactor(value);
      for (const target of bendTargets) {
        try {
          // `setValueAtTime` from the bend time onward; no earlier event is
          // touched and no source is stopped or restarted. (The one legacy
          // voice whose oscillator carries its own pitch envelope — the
          // 808 punch — overrides this with an envelope-aware surface.)
          target.source.frequency.setValueAtTime(
            target.baseFrequency * factor,
            time ?? 0,
          );
        } catch {
          // A parameter that rejects scheduling must not fail the dispatch
          // of the remaining voices.
        }
      }
    };
  }

  return handle;
};
