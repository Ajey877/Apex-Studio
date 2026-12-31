import type { InstrumentVoiceRenderer } from '../instrumentRegistry';
import {
  clampSampleRange,
  findSampleZone,
  getSamplePlaybackRate,
  isImplicitDefaultSingleZone,
} from '../sampleZones';
import { pitchBendToFrequencyFactor } from './legacyVoiceUtils';

export const renderSamplerVoice: InstrumentVoiceRenderer = ({
  channel,
  note,
  time,
  destination,
  audioContext,
  voiceId,
  onEnded,
  getSampleBuffer,
}) => {
  if (!getSampleBuffer) return;

  const matchedZone = findSampleZone(channel.sampleZones, note);
  const sample = channel.customSample;
  const isImplicitSingleZone = isImplicitDefaultSingleZone(channel, matchedZone);

  const zone = isImplicitSingleZone && sample?.id ? undefined : matchedZone;
  const fallbackSample = !zone || zone.sampleId === sample?.id ? sample : undefined;
  const sampleId = zone?.sampleId || sample?.id;
  const buffer = sampleId ? getSampleBuffer(sampleId) : undefined;

  // Returning no handle is the documented contract for "this sample could not
  // be resolved": the engine (Phase 1C, `audioEngine.ts`) then substitutes the
  // subtractive-synth voice for any channel carrying a `customSample.id` or
  // typed `sampler`. That is the fallback the UI promises in
  // `describeMissingAudioSample`, so do NOT return a silent handle here — that
  // would defeat the fallback and make the promise false.
  if (!buffer) return;

  const rootPitch =
    zone?.rootNote ??
    fallbackSample?.rootPitch ??
    (matchedZone?.sampleId === sample?.id ? matchedZone?.rootNote : undefined) ??
    60;
  const tuneSemitones = zone?.tuneSemitones ?? 0;
  const playbackRate = getSamplePlaybackRate(
    note.pitch,
    rootPitch,
    channel.pitch || 0,
    tuneSemitones,
  );
  const reverse = zone?.reverse ?? fallbackSample?.reverse ?? false;

  const source = audioContext.createBufferSource();
  source.buffer = buffer;
  // Signed base rate (pitch-bend S2): reversed zones bend around the negative
  // rate so playback direction is preserved at any bend value.
  const signedBasePlaybackRate = reverse ? -playbackRate : playbackRate;
  source.playbackRate.setValueAtTime(signedBasePlaybackRate, time);

  const gain = audioContext.createGain();
  const velocity = Math.max(0, Math.min(1, note.velocity ?? 0.8));
  gain.gain.setValueAtTime(velocity * channel.volume, time);

  const filter = audioContext.createBiquadFilter();
  filter.type = channel.synthParams?.filterType || 'lowpass';
  filter.frequency.setValueAtTime(channel.synthParams?.filterCutoff || 18000, time);
  filter.Q.value = channel.synthParams?.filterResonance || 1.0;

  source.connect(filter);
  filter.connect(gain);
  gain.connect(destination);

  const { start: trimStartPct, end: trimEndPct } = clampSampleRange(
    zone?.trimStart ?? fallbackSample?.trimStart ?? 0,
    zone?.trimEnd ?? fallbackSample?.trimEnd ?? 1,
  );
  const trimStart = trimStartPct * buffer.duration;
  const trimEnd = trimEndPct * buffer.duration;
  const duration = Math.max(0.001, trimEnd - trimStart);
  const loop = zone?.loop ?? channel.synthParams?.sampleLoop ?? false;
  const loopStartPct = Math.max(
    trimStartPct,
    Math.min(trimEndPct, zone?.loopStart ?? trimStartPct),
  );
  const loopEndPct = Math.max(
    loopStartPct,
    Math.min(trimEndPct, zone?.loopEnd ?? trimEndPct),
  );

  if (loop && loopEndPct > loopStartPct) {
    source.loop = true;
    source.loopStart = loopStartPct * buffer.duration;
    source.loopEnd = loopEndPct * buffer.duration;
  }

  source.onended = () => onEnded?.();

  const offset = reverse ? trimEnd : trimStart;
  source.start(time, offset, loop ? undefined : duration);

  return {
    stop: (stopTime?: number) => {
      const t = stopTime ?? audioContext.currentTime;
      gain.gain.cancelScheduledValues(t);
      gain.gain.setValueAtTime(Math.max(0.0001, gain.gain.value), t);
      gain.gain.exponentialRampToValueAtTime(0.0001, t + 0.05);
      try { source.stop(t + 0.06); } catch (_) {}
    },
    // Pitch-bend S2: sample voices pitch-shift via playback rate, exactly as
    // a hardware sampler responds to bend. The signed base keeps reversed
    // zones reversed; loop points/offsets are untouched.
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
