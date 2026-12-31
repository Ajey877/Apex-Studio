import type { InstrumentVoiceRenderer } from '../instrumentRegistry';
import { renderLegacyDrumVoice } from './legacyDrum';
import { pitchBendToFrequencyFactor } from './legacyVoiceUtils';

export const renderDrumPadVoice: InstrumentVoiceRenderer = ({
  channel,
  note,
  time,
  destination,
  audioContext,
  bpm,
  onEnded,
  getSampleBuffer,
}) => {
  const pad = channel.drumPads?.find(
    candidate => candidate.note === note.pitch && candidate.sampleId,
  );
  if (!pad || !pad.sampleId) return renderLegacyDrumVoice({ channel, note, time, destination, audioContext, voiceId: 'legacy-drum', bpm, onEnded });
  // Phase 1C (D9): unlike the sampler route, a drum pad has NO substitute
  // voice — `audioEngine.ts` only falls back for `customSample?.id || sampler`,
  // which a drumpad channel never satisfies. Returning no handle here therefore
  // means the hit is dropped, so the engine reports it explicitly through its
  // diagnostic channel rather than leaving the channel silently dead.
  if (!getSampleBuffer) return;

  const buffer = getSampleBuffer(pad.sampleId);
  if (!buffer) return;

  const source = audioContext.createBufferSource();
  source.buffer = buffer;

  const playbackRate = Math.pow(
    2,
    Math.max(-24, Math.min(24, pad.tuneSemitones || 0)) / 12,
  );
  // Signed base rate (pitch-bend S2): reversed pads bend around the negative
  // rate so playback direction is preserved at any bend value.
  const signedBasePlaybackRate = pad.reverse ? -playbackRate : playbackRate;
  source.playbackRate.setValueAtTime(signedBasePlaybackRate, time);

  const gain = audioContext.createGain();
  const velocity = Math.max(0, Math.min(1, note.velocity ?? 0.8));
  gain.gain.setValueAtTime(
    velocity * Math.max(0, Math.min(1.25, pad.volume)) * channel.volume,
    time,
  );

  const panner = audioContext.createStereoPanner();
  panner.pan.setValueAtTime(
    Math.max(-1, Math.min(1, pad.pan)),
    time,
  );

  source.connect(gain);
  gain.connect(panner);
  panner.connect(destination);

  const startPct = Math.max(0, Math.min(1, pad.trimStart ?? 0));
  const endPct = Math.max(startPct, Math.min(1, pad.trimEnd ?? 1));
  const start = startPct * buffer.duration;
  const end = endPct * buffer.duration;
  const duration = Math.max(0.001, end - start);

  if (pad.loop && end > start) {
    source.loop = true;
    source.loopStart = start;
    source.loopEnd = end;
  }

  source.onended = () => onEnded?.();

  const offset = pad.reverse ? end : start;
  source.start(time, offset, pad.loop ? undefined : duration);

  // An offline render schedules a choke ahead of the audio it stops. Scheduled
  // before rendering starts (the in-memory export), `gain.gain.value` is still
  // the value this voice was built with; scheduled from a suspended context
  // (the streamed export) it would be whatever the render had reached at the
  // last window boundary. Both exports therefore hold the built value. Live
  // playback chokes at the current time and reads the parameter itself.
  const offlineBuiltGain =
    typeof (audioContext as Partial<OfflineAudioContext>).startRendering === 'function' ? gain.gain.value : null;

  return {
    stop: (stopTime?: number) => {
      const t = stopTime ?? audioContext.currentTime;
      gain.gain.cancelScheduledValues(t);
      gain.gain.setValueAtTime(Math.max(0.0001, offlineBuiltGain ?? gain.gain.value), t);
      gain.gain.exponentialRampToValueAtTime(0.0001, t + 0.02);
      try { source.stop(t + 0.025); } catch (_) {}
    },
    // Pitch-bend S2: sampled pads pitch-shift via playback rate around the
    // signed base (pad tune + reverse preserved). The synthesized legacy-drum
    // fallback above intentionally has no bend surface — its voices are
    // percussive envelopes/noise, not tuned pitch.
    setPitchBend: (value: number, bendTime?: number) => {
      const at = bendTime ?? audioContext.currentTime;
      try {
        source.playbackRate.setValueAtTime(
          signedBasePlaybackRate * pitchBendToFrequencyFactor(value),
          at,
        );
      } catch (_) {}
    },
  };
};
