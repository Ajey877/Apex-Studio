/**
 * Phase 16B Stage 2 — Real-time Song-mode Playlist audio-clip loop seam planner
 * and AudioParam envelope state machine.
 *
 * Scope:
 *   - Supports ordinary Playlist audio clips, Phase 1M whole-take groups, and
 *     Phase 10A `compRegions` groups starting at or after `loopStart`.
 *   - Explicitly defers multi-region phrase-comped clips beginning before
 *     `loopStart` and retriggered mid-group (preserving `scheduleCompClipSegments()`
 *     behavior for a dedicated follow-up).
 *
 * Runtime safety invariants:
 *   1. `web-audio-engine@0.13.4` latches the first `AudioBufferSourceNode.stop()`
 *      and ignores later calls; retirement must mute `seamGainNode` and disconnect
 *      the instance graph rather than relying on a replacement `stop()`.
 *   2. `web-audio-engine@0.13.4` lacks `AudioParam.cancelAndHoldAtTime()` and
 *      evaluates a subsequent `setValueCurveAtTime()` at negative index (`NaN`)
 *      unless a `setValueAtTime(1.0, anchorTime)` bridges the preceding curve or
 *      linear recovery ramp to the next `setValueCurveAtTime()`.
 *   3. Every event scheduled after a curve or recovery ramp uses strict temporal
 *      separation (`>= curveEnd + 1e-5` / `<= nextCurveStart - 1e-5`) so Chromium
 *      Blink never throws `NotSupportedError` for overlapping `setValueCurveAtTime`.
 */
import { createEqualPowerFadeCurve } from './takeCompRegions';

export const DEFAULT_TRANSPORT_LOOKAHEAD_SECONDS = 0.1;
export const MAX_SONG_LOOP_SEAM_FADE_SECONDS = 0.010;
export const MIN_SONG_LOOP_SEAM_FADE_SECONDS = 0.0005;
export const SONG_LOOP_SEAM_RETIRE_MARGIN_SECONDS = 0.002;
export const SONG_LOOP_SEAM_RECOVERY_SECONDS = 0.005;
export const SONG_LOOP_SEAM_ANCHOR_EPSILON_SECONDS = 1e-5;
export const SONG_LOOP_SEAM_CURVE_SAMPLES = 33;

/**
 * Explicit take-comping boundary documented in Stage 2A/Stage 2:
 * mid-group phrase-comped wraps (`clip.startBar < loopStartBar`) keep their
 * existing `scheduleCompClipSegments()` behavior (`elapsedBars > 0` plays only
 * the spanning phrase) rather than altering Phase 10A seek/resume semantics.
 */
export const SONG_LOOP_DEFERRED_PHRASE_COMP_NOTE =
  'Multi-region compRegions clips starting before loopStart keep existing scheduleCompClipSegments(elapsedBars > 0) behavior; mid-group multi-phrase wrapping is deferred.';

export type SeamRampDescriptor =
  | { readonly kind: 'steady'; readonly value: number }
  | {
      readonly kind: 'cos-out';
      readonly startTime: number;
      readonly duration: number;
      readonly fromGain: number;
      readonly toGain: number;
    }
  | {
      readonly kind: 'sin-in';
      readonly startTime: number;
      readonly duration: number;
      readonly fromGain: number;
      readonly toGain: number;
    }
  | {
      readonly kind: 'linear';
      readonly startTime: number;
      readonly duration: number;
      readonly fromGain: number;
      readonly toGain: number;
    };

export const STEADY_UNITY_SEAM_RAMP: SeamRampDescriptor = Object.freeze({
  kind: 'steady',
  value: 1,
});

export interface SongLoopClipInstance {
  readonly instanceId: number;
  readonly source: AudioBufferSourceNode;
  readonly clipId: string;
  readonly trackIndex: number | null;
  readonly channelId: string | null;
  readonly startAudioTime: number;
  readonly naturalEndAudioTime: number;
  readonly effectivePlaybackRate: number;
  readonly clipGainNode: GainNode;
  readonly seamGainNode: GainNode | null;
  readonly clipTrimGainNode: GainNode | null;
  readonly originWrapId: number | null;
  readonly isCompSegment: boolean;
  claimedByWrapId: number | null;
  activeRamp: SeamRampDescriptor;
  retireAtAudioTime: number;
  retired: boolean;
}

export interface SongLoopSeamMetrics {
  readonly connectedInstances: number;
  readonly audibleInstances: number;
  readonly futureInstances: number;
  readonly retiringInstances: number;
  readonly pendingWrapCount: number;
  readonly scheduledTailSlotCount: number;
  readonly audibleSlotCount: number;
  readonly lookaheadWrapBound: number;
  readonly conservativeConnectedBound: number;
}

export function computeLookaheadPendingWrapBound(
  lookAheadSeconds: number,
  stepDurationSeconds: number,
  loopDurationSeconds: number,
): number {
  if (
    !Number.isFinite(lookAheadSeconds)
    || !Number.isFinite(stepDurationSeconds)
    || !Number.isFinite(loopDurationSeconds)
    || loopDurationSeconds <= 0
  ) {
    return 0;
  }
  return Math.max(1, Math.ceil((Math.max(0, lookAheadSeconds) + Math.max(0, stepDurationSeconds)) / loopDurationSeconds));
}

export function computeConservativeConnectedInstanceBound(
  pendingWrapBound: number,
  audibleClipCount: number,
): number {
  if (!Number.isFinite(pendingWrapBound) || !Number.isFinite(audibleClipCount)) return 0;
  if (audibleClipCount <= 0) return 0;
  return (2 + Math.max(0, pendingWrapBound)) * audibleClipCount;
}

export function computeLaneCrossfadeDuration(params: {
  loopDurationSeconds: number;
  outgoingRemainingSeconds: readonly number[];
  incomingEffectiveDurations: readonly number[];
}): number {
  const { loopDurationSeconds, outgoingRemainingSeconds, incomingEffectiveDurations } = params;
  if (!Number.isFinite(loopDurationSeconds) || loopDurationSeconds <= 0) return 0;
  if (outgoingRemainingSeconds.length === 0 || incomingEffectiveDurations.length === 0) return 0;

  let bound = Math.min(MAX_SONG_LOOP_SEAM_FADE_SECONDS, 0.25 * loopDurationSeconds);
  for (const rem of outgoingRemainingSeconds) {
    if (!Number.isFinite(rem) || rem <= 0) return 0;
    bound = Math.min(bound, rem);
  }
  for (const dur of incomingEffectiveDurations) {
    if (!Number.isFinite(dur) || dur <= 0) return 0;
    bound = Math.min(bound, 0.5 * dur);
  }
  return bound >= MIN_SONG_LOOP_SEAM_FADE_SECONDS ? bound : 0;
}

export function computeLaneSilentTargetFadeDuration(params: {
  loopDurationSeconds: number;
  outgoingPreBoundaryDurations: readonly number[];
}): number {
  const { loopDurationSeconds, outgoingPreBoundaryDurations } = params;
  if (!Number.isFinite(loopDurationSeconds) || loopDurationSeconds <= 0) return 0;
  if (outgoingPreBoundaryDurations.length === 0) return 0;

  let bound = Math.min(MAX_SONG_LOOP_SEAM_FADE_SECONDS, 0.25 * loopDurationSeconds);
  for (const dur of outgoingPreBoundaryDurations) {
    if (!Number.isFinite(dur) || dur <= 0) return 0;
    bound = Math.min(bound, dur);
  }
  return bound >= MIN_SONG_LOOP_SEAM_FADE_SECONDS ? bound : 0;
}

export function evaluateSeamGainAt(ramp: SeamRampDescriptor, time: number): number {
  if (ramp.kind === 'steady') return ramp.value;
  if (!Number.isFinite(time) || ramp.duration <= 0) {
    return time >= ramp.startTime + ramp.duration ? ramp.toGain : ramp.fromGain;
  }
  if (time <= ramp.startTime) return ramp.fromGain;
  if (time >= ramp.startTime + ramp.duration) return ramp.toGain;
  const u = (time - ramp.startTime) / ramp.duration;
  if (ramp.kind === 'cos-out') {
    return ramp.fromGain * Math.cos(u * Math.PI * 0.5);
  }
  if (ramp.kind === 'sin-in') {
    return ramp.fromGain + (ramp.toGain - ramp.fromGain) * Math.sin(u * Math.PI * 0.5);
  }
  return ramp.fromGain + (ramp.toGain - ramp.fromGain) * u;
}

function buildScaledCosCurve(fromGain: number): Float32Array<ArrayBuffer> {
  const curve = createEqualPowerFadeCurve('out', Math.max(0, fromGain), SONG_LOOP_SEAM_CURVE_SAMPLES);
  return curve as Float32Array<ArrayBuffer>;
}

function buildSinInCurve(): Float32Array<ArrayBuffer> {
  const curve = createEqualPowerFadeCurve('in', 1, SONG_LOOP_SEAM_CURVE_SAMPLES);
  return curve as Float32Array<ArrayBuffer>;
}

type AudioParamWithOptionalCancelHold = AudioParam & {
  cancelAndHoldAtTime?: (cancelTime: number) => AudioParam;
};

function cancelAudioParamFuture(param: AudioParam, time: number): void {
  if (typeof (param as Partial<AudioParam>).cancelScheduledValues === 'function') {
    param.cancelScheduledValues(time);
  }
}

function scheduleCurveOrLinear(
  param: AudioParam,
  curve: Float32Array<ArrayBuffer>,
  startTime: number,
  duration: number,
  fallbackEndGain: number,
): void {
  if (typeof (param as Partial<AudioParam>).setValueCurveAtTime === 'function') {
    param.setValueCurveAtTime(curve, startTime, duration);
  } else if (typeof (param as Partial<AudioParam>).linearRampToValueAtTime === 'function') {
    param.linearRampToValueAtTime(fallbackEndGain, startTime + duration);
  } else if (typeof (param as Partial<AudioParam>).setValueAtTime === 'function') {
    param.setValueAtTime(fallbackEndGain, startTime + duration);
  }
}

/**
 * Schedules the incoming `[startTime, startTime + duration]` equal-power
 * `sin` seam fade-in plus a trailing `1.0` anchor at `startTime + duration + 1e-5`
 * so any later `setValueCurveAtTime` fade-out on the same GainNode cannot hit
 * `web-audio-engine`'s negative curve-index `NaN` hazard or Chromium overlap rules.
 */
export function scheduleSeamFadeIn(
  param: AudioParam,
  startTime: number,
  duration: number,
): SeamRampDescriptor {
  if (!(duration >= MIN_SONG_LOOP_SEAM_FADE_SECONDS)) {
    if (typeof (param as Partial<AudioParam>).setValueAtTime === 'function') {
      param.setValueAtTime(1, startTime);
    } else {
      param.value = 1;
    }
    return STEADY_UNITY_SEAM_RAMP;
  }

  const preTime = startTime > 1e-4 ? startTime - 1e-4 : 0;
  if (typeof (param as Partial<AudioParam>).setValueAtTime === 'function') {
    param.setValueAtTime(0, preTime);
  } else {
    param.value = 0;
  }
  scheduleCurveOrLinear(param, buildSinInCurve(), startTime, duration, 1);
  if (typeof (param as Partial<AudioParam>).setValueAtTime === 'function') {
    param.setValueAtTime(1, startTime + duration + SONG_LOOP_SEAM_ANCHOR_EPSILON_SECONDS);
  }
  return {
    kind: 'sin-in',
    startTime,
    duration,
    fromGain: 0,
    toGain: 1,
  };
}

/**
 * Schedules an outgoing equal-power `cos` fade to `0` over
 * `[fadeStart, fadeStart + fadeDuration]`. Handles the edge case where an
 * earlier cancellation recovery ramp is still running at `fadeStart`.
 */
export function scheduleSeamFadeOut(
  param: AudioParam,
  currentRamp: SeamRampDescriptor,
  fadeStart: number,
  fadeDuration: number,
  now: number,
): SeamRampDescriptor {
  if (!(fadeDuration >= MIN_SONG_LOOP_SEAM_FADE_SECONDS)) {
    if (typeof (param as Partial<AudioParam>).setValueAtTime === 'function') {
      param.setValueAtTime(0, Math.max(now, fadeStart));
    } else {
      param.value = 0;
    }
    return { kind: 'steady', value: 0 };
  }

  // If a prior recovery ramp is still running or extends into `fadeStart`,
  // terminate the recovery strictly before `fadeStart` or start a scaled
  // cosine fade directly from the current gain at `now`.
  if (
    currentRamp.kind === 'linear'
    && fadeStart < currentRamp.startTime + currentRamp.duration + SONG_LOOP_SEAM_ANCHOR_EPSILON_SECONDS
  ) {
    const safeNow = Math.max(0, now);
    const gNow = Math.max(0, Math.min(1, evaluateSeamGainAt(currentRamp, safeNow)));
    const maybeHoldParam = param as AudioParamWithOptionalCancelHold;
    if (typeof maybeHoldParam.cancelAndHoldAtTime === 'function') {
      if (safeNow > currentRamp.startTime + 1e-9) {
        maybeHoldParam.cancelAndHoldAtTime(safeNow);
      } else {
        // `cancelSeamFadeToUnity` already inserted the hold anchor at `currentRamp.startTime`
        // (`=== safeNow`). Calling `cancelAndHoldAtTime(safeNow)` a second time at that exact
        // timestamp deletes events `>= safeNow` in Chromium Blink (including the hold anchor),
        // causing the new `linearRamp` to jump to `1.0`. Cancel only the prior ramp endpoint.
        const priorRecoveryEnd = currentRamp.startTime + currentRamp.duration;
        cancelAudioParamFuture(param, Math.max(safeNow + 1e-7, priorRecoveryEnd - 1e-7));
      }
    } else {
      cancelAudioParamFuture(param, currentRamp.startTime);
      if (typeof (param as Partial<AudioParam>).setValueAtTime === 'function') {
        param.setValueAtTime(gNow, safeNow);
      } else {
        param.value = gNow;
      }
    }

    if (fadeStart > safeNow + 2 * SONG_LOOP_SEAM_ANCHOR_EPSILON_SECONDS) {
      const bridgeEnd = fadeStart - SONG_LOOP_SEAM_ANCHOR_EPSILON_SECONDS;
      if (typeof (param as Partial<AudioParam>).linearRampToValueAtTime === 'function') {
        param.linearRampToValueAtTime(1, bridgeEnd);
      }
      if (typeof (param as Partial<AudioParam>).setValueAtTime === 'function') {
        param.setValueAtTime(1, bridgeEnd);
      }
      scheduleCurveOrLinear(param, buildScaledCosCurve(1), fadeStart, fadeDuration, 0);
      return {
        kind: 'cos-out',
        startTime: fadeStart,
        duration: fadeDuration,
        fromGain: 1,
        toGain: 0,
      };
    }

    const curveStart = safeNow + SONG_LOOP_SEAM_ANCHOR_EPSILON_SECONDS;
    scheduleCurveOrLinear(param, buildScaledCosCurve(gNow), curveStart, fadeDuration, 0);
    return {
      kind: 'cos-out',
      startTime: curveStart,
      duration: fadeDuration,
      fromGain: gNow,
      toGain: 0,
    };
  }

  const start = Math.max(now, fadeStart);
  const end = Math.max(start + MIN_SONG_LOOP_SEAM_FADE_SECONDS, fadeStart + fadeDuration);
  const effectiveDuration = end - start;
  const fromGain = currentRamp.kind === 'steady'
    ? currentRamp.value
    : Math.max(0, Math.min(1, evaluateSeamGainAt(currentRamp, start)));

  // If `currentRamp` was a finished `sin-in`, `scheduleSeamFadeIn` already
  // anchored `1.0` at `sinEnd + 1e-5`. Only inject a pre-fade `setValueAtTime`
  // if no prior event ended at `1.0` strictly before `start`.
  if (
    currentRamp.kind === 'sin-in'
    && start < currentRamp.startTime + currentRamp.duration + 2 * SONG_LOOP_SEAM_ANCHOR_EPSILON_SECONDS
  ) {
    const safeStart = Math.max(start, currentRamp.startTime + currentRamp.duration + 2 * SONG_LOOP_SEAM_ANCHOR_EPSILON_SECONDS);
    const safeDuration = Math.max(MIN_SONG_LOOP_SEAM_FADE_SECONDS, end - safeStart);
    scheduleCurveOrLinear(param, buildScaledCosCurve(1), safeStart, safeDuration, 0);
    return {
      kind: 'cos-out',
      startTime: safeStart,
      duration: safeDuration,
      fromGain: 1,
      toGain: 0,
    };
  }

  scheduleCurveOrLinear(param, buildScaledCosCurve(fromGain), start, effectiveDuration, 0);
  return {
    kind: 'cos-out',
    startTime: start,
    duration: effectiveDuration,
    fromGain,
    toGain: 0,
  };
}

/**
 * Cancels an outgoing seam fade safely across both Chromium Blink (`cancelAndHoldAtTime`)
 * and `web-audio-engine@0.13.4` (no `cancelAndHoldAtTime`).
 *
 * - If the fade has not begun yet (`now <= activeRamp.startTime`), cancels from
 *   `activeRamp.startTime` without disturbing any still-running earlier fade-in.
 * - If `now` is inside the active curve or recovery ramp, preserves the exact
 *   instantaneous gain at `now` and linearly ramps back to `1.0` over `5 ms`
 *   (or up to `nextFadeStart - 1e-5` if an immediate reschedule follows),
 *   anchoring `1.0` at `recEnd` so a subsequent `setValueCurveAtTime` cannot
 *   produce `NaN` in `web-audio-engine`.
 */
export function cancelSeamFadeToUnity(
  param: AudioParam,
  activeRamp: SeamRampDescriptor,
  now: number,
  nextFadeStart?: number,
): SeamRampDescriptor {
  if (activeRamp.kind === 'steady') {
    return activeRamp;
  }

  const safeNow = Math.max(0, now);
  const rampEnd = activeRamp.startTime + activeRamp.duration;

  if (safeNow <= activeRamp.startTime + 1e-9) {
    cancelAudioParamFuture(param, activeRamp.startTime);
    if (activeRamp.kind === 'cos-out') {
      // If no prior curve is active at `now`, explicitly reinforce unity at `activeRamp.startTime`?
      // An earlier `sin-in` already anchored `1.0` at `sinEnd + 1e-5`, and initial `seamGain`
      // anchored `1.0` at `startAudioTime`. Only if `safeNow >= activeRamp.startTime` do we anchor.
      return STEADY_UNITY_SEAM_RAMP;
    }
    return STEADY_UNITY_SEAM_RAMP;
  }

  if (safeNow >= rampEnd - 1e-9) {
    // Ramp has already completed by `now`. Ensure unity if it was a finished fade-out
    // only when cancelling a boundary that hasn't fired yet (unlikely, defensive).
    if (activeRamp.toGain >= 1 - 1e-6) {
      return STEADY_UNITY_SEAM_RAMP;
    }
  }

  const gNow = Math.max(0, Math.min(1, evaluateSeamGainAt(activeRamp, safeNow)));
  const targetRecoveryEnd = safeNow + SONG_LOOP_SEAM_RECOVERY_SECONDS;
  const clampedRecoveryEnd = typeof nextFadeStart === 'number' && Number.isFinite(nextFadeStart)
    ? Math.min(targetRecoveryEnd, nextFadeStart - SONG_LOOP_SEAM_ANCHOR_EPSILON_SECONDS)
    : targetRecoveryEnd;

  const maybeHoldParam = param as AudioParamWithOptionalCancelHold;
  if (typeof maybeHoldParam.cancelAndHoldAtTime === 'function') {
    maybeHoldParam.cancelAndHoldAtTime(safeNow);
    if (clampedRecoveryEnd > safeNow + SONG_LOOP_SEAM_ANCHOR_EPSILON_SECONDS) {
      if (typeof (param as Partial<AudioParam>).linearRampToValueAtTime === 'function') {
        param.linearRampToValueAtTime(1, clampedRecoveryEnd);
      }
      return {
        kind: 'linear',
        startTime: safeNow,
        duration: clampedRecoveryEnd - safeNow,
        fromGain: gNow,
        toGain: 1,
      };
    }
    return { kind: 'steady', value: gNow };
  }

  // `web-audio-engine@0.13.4` fallback: cancel using `activeRamp.startTime`
  // (strictly `< safeNow`), anchor the analytic gain at `safeNow`, ramp linearly
  // to unity, and bridge with an explicit `setValueAtTime(1, recEnd)` anchor.
  cancelAudioParamFuture(param, activeRamp.startTime);
  if (typeof (param as Partial<AudioParam>).setValueAtTime === 'function') {
    param.setValueAtTime(gNow, safeNow);
  } else {
    param.value = gNow;
  }

  if (clampedRecoveryEnd > safeNow + SONG_LOOP_SEAM_ANCHOR_EPSILON_SECONDS) {
    if (typeof (param as Partial<AudioParam>).linearRampToValueAtTime === 'function') {
      param.linearRampToValueAtTime(1, clampedRecoveryEnd);
    }
    if (typeof (param as Partial<AudioParam>).setValueAtTime === 'function') {
      param.setValueAtTime(1, clampedRecoveryEnd);
    }
    return {
      kind: 'linear',
      startTime: safeNow,
      duration: clampedRecoveryEnd - safeNow,
      fromGain: gNow,
      toGain: 1,
    };
  }

  return { kind: 'steady', value: gNow };
}
