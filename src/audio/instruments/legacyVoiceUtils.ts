export const midiToFrequency = (midi: number): number => 440 * Math.pow(2, (midi - 69) / 12);

export const createNoiseBuffer = (audioContext: BaseAudioContext, durationSeconds: number): AudioBuffer => {
  const bufferSize = audioContext.sampleRate * durationSeconds;
  const buffer = audioContext.createBuffer(1, bufferSize, audioContext.sampleRate);
  const output = buffer.getChannelData(0);
  for (let i = 0; i < bufferSize; i++) output[i] = Math.random() * 2 - 1;
  return buffer;
};

/**
 * Pitch-bend v1 range assumption (pitch-bend S2): a normalized bend of ±1 is
 * ±2 semitones. Apex assumes ±2 semitones; hardware sensitivity may differ —
 * incoming hardware bend is never rescaled to a different range here, and
 * outgoing pattern/hardware bend uses this single assumption.
 */
export const PITCH_BEND_RANGE_SEMITONES = 2;

/** Clamp a normalized bend to −1..1; non-finite input is centred (never NaN into an AudioParam). */
export const clampPitchBendValue = (value: number): number =>
  Number.isFinite(value) ? Math.max(-1, Math.min(1, value)) : 0;

/** Frequency multiplier for a normalized bend: centre → 1, ±1 → ×2^(±2/12). */
export const pitchBendToFrequencyFactor = (value: number): number =>
  Math.pow(2, (clampPitchBendValue(value) * PITCH_BEND_RANGE_SEMITONES) / 12);
