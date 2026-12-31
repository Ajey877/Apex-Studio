import type { InstrumentVoiceHandle } from '../instrumentRegistry';
import { pitchBendToFrequencyFactor } from './legacyVoiceUtils';

export interface LegacyVoiceBendOptions {
  /**
   * The voice's fundamental frequency (Hz) the pitch oscillators were tuned
   * from. Each oscillator's own start frequency becomes its bend base, so
   * detuned/unison/harmonic partials keep their ratios under bend.
   */
  baseFrequency: number;
  /**
   * Sources that must never be bent even though they carry a `frequency`
   * parameter — vibrato/rotary/tremolo LFOs live in `sources` for lifecycle
   * reasons but are modulation, not pitch.
   */
  exclude?: readonly AudioScheduledSourceNode[];
}

export const createLegacyVoiceHandle = (
  sources: AudioScheduledSourceNode[],
  onEnded?: () => void,
  bend?: LegacyVoiceBendOptions,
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

  if (bend && Number.isFinite(bend.baseFrequency) && bend.baseFrequency > 0) {
    // Bend targets are the pitched oscillators only. Buffer sources (noise)
    // have no `frequency` parameter and are excluded by the duck-type check;
    // LFOs are excluded explicitly by the renderer.
    const excluded = new Set<AudioScheduledSourceNode>(bend.exclude ?? []);
    const targets: { param: AudioParam; baseFrequency: number }[] = [];
    for (const source of sources) {
      if (excluded.has(source)) continue;
      const param = (source as OscillatorNode).frequency;
      if (!param || typeof param.setValueAtTime !== 'function') continue;
      const base = param.value;
      if (!Number.isFinite(base) || base <= 0) continue;
      targets.push({ param, baseFrequency: base });
    }
    if (targets.length > 0) {
      handle.setPitchBend = (value: number, time?: number) => {
        const factor = pitchBendToFrequencyFactor(value);
        for (const target of targets) {
          try {
            // `setValueAtTime` from the bend time onward; no earlier event is
            // touched and no source is stopped or restarted. A bend scheduled
            // before a one-shot pitch envelope (e.g. the 808 punch) simply
            // becomes that envelope's new starting point.
            target.param.setValueAtTime(target.baseFrequency * factor, time ?? 0);
          } catch {
            // A parameter that rejects scheduling (e.g. already stopped in a
            // mock/hostile context) must not fail the dispatch of other voices.
          }
        }
      };
    }
  }

  return handle;
};
