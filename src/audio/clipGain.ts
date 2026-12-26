/**
 * Phase 17 — non-destructive per-audio-clip gain.
 *
 * One pure contract shared by the persistence boundary (`normalizeProjectState`),
 * clip operations/validation, the Playlist inspector UI, and the audio engine's
 * per-instance clip-level gain stage (`scheduleClipSource` in `audioEngine.ts`),
 * so every layer clamps, rounds, and converts dB identically:
 *
 *   - range −60 dB … +12 dB, default 0 dB (unity), resolution 0.1 dB;
 *   - a missing or invalid/non-finite value means 0 dB — a legacy project with
 *     no `gainDb` on its clips behaves exactly as it did before Phase 17;
 *   - amplitude multiplier is the standard `10^(gainDb / 20)`.
 *
 * This module is deliberately dependency-free: `projectState.ts` is loaded very
 * early (via presets/tests) and must not gain a new import cycle through it.
 */

export const CLIP_GAIN_MIN_DB = -60;
export const CLIP_GAIN_MAX_DB = 12;
export const CLIP_GAIN_DEFAULT_DB = 0;
export const CLIP_GAIN_STEP_DB = 0.1;

/**
 * Resolves any persisted/edited value to the gain the engine will apply:
 * non-number or non-finite input is 0 dB, finite input is clamped to the
 * approved range and rounded to the 0.1 dB editing resolution. Negative zero
 * is normalized to positive zero so `0.0 dB` never renders as `-0.0 dB` and a
 * rounded −0.04 dB edit is exactly unity.
 */
export const normalizeClipGainDb = (value: unknown): number => {
  if (typeof value !== 'number' || !Number.isFinite(value)) return CLIP_GAIN_DEFAULT_DB;
  const clamped = Math.max(CLIP_GAIN_MIN_DB, Math.min(CLIP_GAIN_MAX_DB, value));
  const rounded = Math.round(clamped * 10) / 10;
  return rounded === 0 ? CLIP_GAIN_DEFAULT_DB : rounded;
};

/** Standard dB→amplitude conversion for a (defensively normalized) gain value. */
export const clipGainDbToLinear = (value: unknown): number =>
  Math.pow(10, normalizeClipGainDb(value) / 20);

/** Human-readable inspector readout, e.g. `-6.0 dB`, `0.0 dB`, `+6.0 dB`. */
export const formatClipGainDb = (value: unknown): string => {
  const db = normalizeClipGainDb(value);
  return `${db > 0 ? '+' : ''}${db.toFixed(1)} dB`;
};
