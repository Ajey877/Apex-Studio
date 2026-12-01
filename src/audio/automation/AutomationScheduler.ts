/**
 * Phase 15 — sample-accurate AudioParam automation scheduling.
 *
 * ## What this replaces
 *
 * Before this module, playback automation was evaluated once per sixteenth note:
 * `triggerCurrentStep` interpolated each active automation clip at the current
 * musical position and pushed the single result into the graph with
 * `setTargetAtTime(value, now, 0.02)`. Three consequences:
 *
 *   1. the curve was quantized to the step grid, so a 4-bar filter sweep was a
 *      staircase of sixteenth notes instead of a ramp;
 *   2. the 20 ms smoothing constant was independent of tempo and clip length, so
 *      the perceived shape depended on the step rate;
 *   3. sub-step detail (`interpolateCurve`'s tension easing) was sampled and then
 *      collapsed onto one value per step.
 *
 * This module instead compiles an automation clip into real AudioParam events —
 * `setValueAtTime` to pin an anchor, `linearRampToValueAtTime` to connect anchors
 * — scheduled against the transport's own audio-time origin. The AudioParam then
 * interpolates per audio sample, which is what makes playback sample-accurate in
 * live playback and in `OfflineAudioContext` renders alike.
 *
 * ## Timing model (design findings 1–3)
 *
 * Musical position is measured in *steps* (sixteenth notes). A clip covers
 * `[startBar, startBar + lengthBars)` on the bar grid:
 *
 *     clipStartStep = startBar * stepsPerBar
 *     clipLengthSteps = lengthBars * stepsPerBar
 *
 * and a normalized curve x ∈ [0, 1] maps to step `clipStartStep + x * length`.
 *
 * Bar length in seconds comes from the project meter (`secondsPerBarAt`), and a
 * step is exactly `secondsPerBar / stepsPerBar`. The caller anchors the step it
 * is scheduling to an absolute AudioContext time, and every other point is
 * `anchorAudioTime + (step - anchorStep) * secondsPerStep`. The module therefore
 * never needs to know about `START_LEAD_SECONDS`, the look-ahead window or
 * `clockOrigin`: the engine hands it the audio time the transport already
 * resolved, and all sub-step offsets are relative to that anchor. A ramp lands
 * on exactly the sample the musical position implies.
 *
 * Scheduling ahead stays the transport's job: it calls `onStep` roughly 100 ms
 * before the step is audible and this module turns that call into events for the
 * whole step window (plus the next anchor when a curve spans the boundary).
 * Because those events are future-dated AudioParam automation, the look-ahead
 * only decides how far in advance the browser is told — never when the value
 * actually changes.
 *
 * ## Curve shape
 *
 * `interpolateCurve` supports tension easing (`pow(segT, 1 + 2t)`), which a
 * single linear ramp cannot express. Each curve segment is therefore flattened
 * into `flattenDivisionCount(segmentSeconds, tension)` linear sub-ramps, chosen as
 * the larger of a duration target (`CURVE_FLATTEN_SECONDS`) and whatever the value
 * error budget (`MAX_FLATTEN_ERROR`) demands for that tension. The sub-ramp
 * interval is therefore *not* a fixed 5 ms: it is 5 ms or shorter for any segment
 * up to `MAX_FLATTEN_DIVISIONS * CURVE_FLATTEN_SECONDS` (10.24 s), and grows
 * beyond that only because `MAX_FLATTEN_DIVISIONS` caps the event count. A flat segment (equal endpoints, tension 0) is one ramp's worth of
 * work and is not subdivided.
 *
 * ## Lifecycle (design findings 4–5)
 *
 * The engine keeps one `AutomationScheduler` per playback generation and binds
 * one entry per (target, AudioParam). A binding records the last event it wrote,
 * so:
 *
 *   - `cancel(time)` calls `cancelScheduledValues(time)` on every bound param and
 *     re-asserts the value in effect at `time`. Without the re-assertion a
 *     cancelled linear ramp snaps back to the ramp's *start* value, which is the
 *     audible jump this phase exists to remove (`cancelAndHoldAtTime` is not
 *     available in every supported implementation, so the hold is emulated);
 *   - `rebase(...)` cancels, writes the exact value the curve has at the new
 *     musical position, then leaves the forward window to be scheduled from
 *     there — the seek/stop/resume primitive;
 *   - `unbind(...)`/`reset()` forget bindings, which is what a project
 *     replacement, an FX-chain rebuild or a closed context does. Rebinding is
 *     `bind()` with the new `AudioParam`, and because the old objects are dropped
 *     the scheduler can never write into a replaced effect (finding 6).
 *
 * Loop boundaries need no special case: every window derives its values from the
 * *musical* step, so a clip that wraps at the loop point produces the correct
 * value on the other side, and duplicate events at a shared instant are
 * suppressed.
 *
 * Tempo changes change `secondsPerStep` for windows scheduled after the change.
 * The engine cancels the previously scheduled future events first, so no
 * ramp scheduled under the old tempo survives into the new one.
 *
 * ## What is deliberately NOT here (design finding 8)
 *
 * `channel_pitch`, `channel_filter_cutoff` and `channel_filter_res` are model
 * values: they are read when the *next* voice is constructed and are never
 * written to a running AudioParam. `vst3_param` is owned by the native
 * instrument timeline (`nativeVst3Automation.ts`) and must not be routed through
 * Web Audio. Those targets keep the existing per-step evaluation in
 * `triggerCurrentStep`; this module owns only targets that are genuinely
 * AudioParam-backed.
 */

import { interpolateCurve, type AutomationPointLike } from './curve';

/**
 * Duration budget for one linear sub-ramp inside a tensioned curve segment.
 *
 * This is a *target*, not a guarantee. It is what keeps the common case light: a
 * two-second segment at 120 BPM gets 400 sub-ramps, so the live schedule is dense
 * enough that no audible stepping survives. When the value-error budget needs more
 * than this target asks for, the value-error budget wins; when
 * `MAX_FLATTEN_DIVISIONS` is reached the interval grows instead. Use
 * `flattenDivisionCount`/`maxFlattenIntervalSeconds` for the interval a given
 * segment actually receives — never assume 5 ms.
 */
export const CURVE_FLATTEN_SECONDS = 0.005;

/**
 * Value-error budget for the flattened approximation, as a fraction of the
 * segment's own value span.
 *
 * `interpolateCurve` eases a segment with `curvedT = u^p` where `u` is the
 * normalized position in the segment and `p = 1 + 2|tension|` (mirrored for
 * negative tension, which has the same error). Flattening replaces that curve with
 * a chord over each of `n` equal sub-intervals of relative width `h = 1/n`. For a
 * convex power law the chord lies above the curve, so the error at position `u`
 * inside an interval equals `u^p`'s own departure from its chord on that interval.
 * Two bounds apply, and whichever is larger is the one `flattenDivisionCount`
 * respects:
 *
 *   - near the start, `sup(u^p - u) = g(p)` with `g(p) = u* - u*^p`, `u* = p^(-1/(p-1))`,
 *     scaled by `h^p` because the first interval holds the curve's whole lead-in;
 *   - away from the start the curve is smooth, so the chord error is the usual
 *     second-derivative sagitta `p(p-1)h²/8`.
 *
 * Both terms are *prospective*: `flattenDivisionCount` inverts them for `h`, so the
 * resulting subdivision count is the smallest one that satisfies the budget rather
 * than a guess that happens to be large. Verified against `interpolateCurve` over a
 * dense (tension × division) grid — see `phase15.curveFlattenError.test.ts`.
 */
export const MAX_FLATTEN_ERROR = 0.001;

/**
 * Upper bound on sub-ramps per tensioned segment.
 *
 * The error budget only needs 34 subdivisions for the worst supported tension, so
 * this cap never binds for error reasons — it exists so a pathological segment
 * cannot emit an unbounded number of events. It binds only when the duration
 * target alone asks for more (a segment longer than
 * `MAX_FLATTEN_DIVISIONS * CURVE_FLATTEN_SECONDS`, i.e. > 10.24 s), and only then
 * does the sub-ramp interval exceed `CURVE_FLATTEN_SECONDS`.
 */
export const MAX_FLATTEN_DIVISIONS = 2048;

/** Longest sub-ramp interval a segment can be given once the cap applies. */
export const maxFlattenIntervalSeconds = (segmentSeconds: number, divisions: number): number =>
  divisions > 0 ? segmentSeconds / divisions : segmentSeconds;

/**
 * Worst-case departure of `u^p` from its chord over the first sub-interval, scaled
 * to an interval of relative width `h`: `sup(u^p - u) * h^p`.
 */
const leadingChordError = (p: number, h: number): number => {
  if (!(p > 1) || h <= 0) return 0;
  const peak = Math.pow(p, -1 / (p - 1));
  const bulge = peak - Math.pow(peak, p);
  return bulge * Math.pow(h, p);
};

/** Second-derivative sagitta of `u^p` over an interval of relative width `h`. */
const smoothChordError = (p: number, h: number): number => (p * (p - 1) * h * h) / 8;

/**
 * Worst-case absolute error of the flattened segment, as a fraction of its value
 * span, for a given sub-ramp count. The single source of truth for the bound that
 * `flattenDivisionCount` targets and that the tests assert against.
 */
export const maxFlattenErrorFor = (divisions: number, tension: number): number => {
  const n = Math.max(1, Math.floor(Number.isFinite(divisions) ? divisions : 1));
  const h = 1 / n;
  const p = 1 + 2 * Math.min(1, Math.abs(Number.isFinite(tension) ? tension : 0));
  return Math.max(leadingChordError(p, h), smoothChordError(p, h));
};

/**
 * How many equal linear sub-ramps one tensioned segment is split into.
 *
 * Two constraints are respected and the larger wins:
 *
 *   - `ceil(segmentSeconds / CURVE_FLATTEN_SECONDS)` — the duration target;
 *   - the smallest `n` whose `maxFlattenErrorFor(n, tension)` fits
 *     `MAX_FLATTEN_ERROR` — the value-error budget, derived by inverting both chord
 *     bounds above (so it holds for any segment length, tempo or tension).
 *
 * The result is clamped to `[1, MAX_FLATTEN_DIVISIONS]`. A zero-tension segment is
 * exactly linear, so the error budget asks for one ramp and only the duration
 * target can subdivide it.
 */
export const flattenDivisionCount = (segmentSeconds: number, tension: number): number => {
  if (!Number.isFinite(segmentSeconds) || segmentSeconds <= 0) return 1;
  const durationDriven = Math.ceil(segmentSeconds / CURVE_FLATTEN_SECONDS);
  return Math.min(MAX_FLATTEN_DIVISIONS, Math.max(1, durationDriven, errorDrivenDivisions(tension)));
};

/** Smallest sub-ramp count that keeps a tensioned segment inside `MAX_FLATTEN_ERROR`. */
export const errorDrivenDivisions = (tension: number): number => {
  const p = 1 + 2 * Math.min(1, Math.abs(Number.isFinite(tension) ? tension : 0));
  if (!(p > 1)) return 1;
  // Invert leadingChordError(p, h) <= MAX_FLATTEN_ERROR and smoothChordError(p, h)
  // <= MAX_FLATTEN_ERROR for h; the tighter (smaller) h wins.
  const peak = Math.pow(p, -1 / (p - 1));
  const bulge = peak - Math.pow(peak, p);
  const hLeading = bulge > 0 ? Math.pow(MAX_FLATTEN_ERROR / bulge, 1 / p) : Infinity;
  const sagitta = (p * (p - 1)) / 8;
  const hSmooth = sagitta > 0 ? Math.sqrt(MAX_FLATTEN_ERROR / sagitta) : Infinity;
  const h = Math.min(hLeading, hSmooth);
  if (!(h > 0) || !Number.isFinite(h)) return 1;
  return Math.max(1, Math.ceil(1 / h));
};

/** Two event values closer than this are the same value (no duplicate event). */
const VALUE_EPSILON = 1e-12;

/** A target address, matching `AutomationTarget` in the project model. */
export interface AutomationSchedulerTarget {
  type: string;
  targetId: string | number;
  paramName?: string;
}

/**
 * The automation surface of one controllable value.
 *
 * A real `AudioParam` satisfies this structurally, which is the common case
 * (master gain, mixer fader, panner, aux send). FX slot parameters are not a
 * bare `AudioParam` — they live behind the `AudioEffect` contract — so they are
 * adapted with `effectParamSurface`, which keeps this module from pretending an
 * effect is an AudioParam and keeps native VST3 parameters out of the Web Audio
 * graph entirely.
 *
 * Every method is optional so a minimal or mocked surface degrades to direct
 * assignment instead of throwing.
 */
export interface AutomationParamSurface {
  readonly value: number;
  setValueAtTime?(value: number, time: number): void;
  linearRampToValueAtTime?(value: number, time: number): void;
  cancelScheduledValues?(time: number): void;
}

/**
 * One controllable value of an automation target, plus the conversion from the
 * lane's normalized 0..1 value into that parameter's own unit.
 *
 * `toParamValue` mirrors `parameterScaling.ts` (channel/master/mixer levels) or
 * the FX contract (slot parameters) and must be pure: the scheduler calls it once
 * per emitted point.
 */
export interface AutomationParamBinding {
  param: AutomationParamSurface;
  toParamValue(normalized: number): number;
}

/**
 * One surface object per (effect instance, parameter name).
 *
 * Binding identity is a correctness property, not an optimisation: the scheduler
 * recognises "the same parameter" by reference, and a builder that returned a fresh
 * wrapper on every step would look like a graph replacement on every step and throw
 * away the scheduling history needed to cancel a running ramp correctly. The key is
 * the live effect instance, so a rebuilt FX chain yields a new surface (and the
 * disposed effect is released with the chain).
 */
const effectSurfaceCache = new WeakMap<object, Map<string, AutomationParamSurface>>();

/**
 * Adapts an `AudioEffect` parameter (the FX slot surface) to an automation
 * surface.
 *
 * The effect's own `scheduleParameterRamp` / `cancelScheduledParameter` are the
 * single source of truth for how its AudioParams are written — including the
 * per-effect range validation — so nothing here duplicates an effect's DSP
 * contract. `value` is remembered locally because an effect does not expose a
 * live parameter read-back; it is only used as the initial hold.
 */
export const effectParamSurface = (
  effect: {
    scheduleParameterRamp(name: string, value: number, time: number): void;
    cancelScheduledParameter(name: string, time: number): void;
    setParameter(name: string, value: number, time: number): void;
  },
  paramName: string,
  initialValue = 0,
): AutomationParamSurface => {
  const cached = effectSurfaceCache.get(effect)?.get(paramName);
  if (cached) return cached;
  let held = initialValue;
  const surface: AutomationParamSurface = {
    get value() { return held; },
    setValueAtTime(value: number, time: number) {
      held = value;
      effect.setParameter(paramName, value, time);
    },
    linearRampToValueAtTime(value: number, time: number) {
      held = value;
      effect.scheduleParameterRamp(paramName, value, time);
    },
    cancelScheduledValues(time: number) {
      effect.cancelScheduledParameter(paramName, time);
    },
  };
  let byParam = effectSurfaceCache.get(effect);
  if (!byParam) {
    byParam = new Map();
    effectSurfaceCache.set(effect, byParam);
  }
  byParam.set(paramName, surface);
  return surface;
};


/** A clip resolved into the numbers the scheduler needs. */
export interface AutomationScheduleWindow {
  clipId: string;
  target: AutomationSchedulerTarget;
  points: readonly AutomationPointLike[];
  /** First step of the clip on the global step grid. */
  clipStartStep: number;
  /** Length of the clip in steps (already includes the meter's bar length). */
  clipLengthSteps: number;
}

/** Where a schedule request starts from and how far forward it should cover. */
export interface AutomationWindowRequest {
  /** AudioContext time of the step being scheduled (the anchor). */
  anchorAudioTime: number;
  /** Absolute musical step matching `anchorAudioTime`. */
  anchorStep: number;
  /** Seconds per sixteenth note under the current tempo. */
  secondsPerStep: number;
  /** How many steps forward to cover, starting at `anchorStep`. */
  windowSteps: number;
  /** Already-resolved clips for this take. */
  clips: readonly AutomationScheduleWindow[];
}

/** One event this scheduler intends to write into an AudioParam. */
interface EmissionPoint {
  step: number;
  time: number;
  value: number;
}

type BoundParamState = {
  binding: AutomationParamBinding;
  /**
   * Whether this entry's `binding` is the *same live object* that was previously
   * bound for this key. When it is, an adopted event is genuinely present on the
   * parameter. When it is not (a builder produced a fresh wrapper around the same
   * underlying effect), the adopted history is bookkeeping only and must never be
   * used as the origin of a real `linearRampToValueAtTime`: that ramp would start
   * from a value the parameter never had, because no pin precedes it.
   */
  /** Audio time of the last event written by this scheduler. */
  lastTime: number;
  /** Value the parameter holds from `lastTime` until the next event. */
  originValue: number;
  /** Value in effect at `lastTime` (the ramp endpoint after a ramp). */
  lastValue: number;
  /**
   * The normalized curve value that produced `lastValue`. Kept so a rebind can
   * verify that the *new* conversion would reproduce the exact same event before
   * adopting this entry's scheduling history.
   */
  /** True once the parameter's value can be evaluated at any instant. */
  written: boolean;
} & (
  | {
      /** The last event was a pin: the value is constant from `lastTime` on. */
      lastKind: 'set';
    }
  | {
      /** The last event was a ramp from `(rampStartTime, rampStartValue)` to `(lastTime, lastValue)`. */
      lastKind: 'ramp';
      rampStartTime: number;
      rampStartValue: number;
      /** Normalized curve value at `rampStartTime`, so the curve can be re-evaluated. */
    }
);

const TARGET_SEPARATOR = '\u0000';

/** Convenience: a plain AudioParam automation surface. */
export const audioParamSurface = (param: AudioParam): AutomationParamSurface => param as unknown as AutomationParamSurface;

const targetPrefix = (target: AutomationSchedulerTarget): string =>
  `${target.type}${TARGET_SEPARATOR}${String(target.targetId)}${TARGET_SEPARATOR}${target.paramName ?? ''}${TARGET_SEPARATOR}`;

const bindingKey = (target: AutomationSchedulerTarget, index: number): string =>
  `${targetPrefix(target)}${index}`;

/** Maps a global musical step onto audio time relative to the caller's anchor. */
const audioTimeForStep = (
  step: number,
  request: Pick<AutomationWindowRequest, 'anchorAudioTime' | 'anchorStep' | 'secondsPerStep'>,
): number => request.anchorAudioTime + (step - request.anchorStep) * request.secondsPerStep;

/**
 * Normalized curve value at an absolute global step, or `null` outside the clip.
 *
 * The span is half-open (`[start, start + length)`): a clip ending where the next
 * begins cannot emit a duplicate at the shared boundary, because the next clip
 * owns that instant. `step === start + length` is clamped onto the curve's final
 * value by the caller when it needs the boundary endpoint.
 */
const valueAtStep = (clip: AutomationScheduleWindow, step: number): number | null => {
  if (!Number.isFinite(step) || clip.clipLengthSteps <= 0) return null;
  const end = clip.clipStartStep + clip.clipLengthSteps;
  if (step < clip.clipStartStep || step >= end) return null;
  return interpolateCurve(clip.points as AutomationPointLike[], normalizedX(clip, step));
};

const normalizedX = (clip: AutomationScheduleWindow, step: number): number =>
  Math.max(0, Math.min(1, (step - clip.clipStartStep) / clip.clipLengthSteps));

/** Value in effect at `time`, replaying this scheduler's own event history. */
const valueInEffectAt = (entry: BoundParamState, time: number): number => {
  if (!entry.written) return entry.binding.param.value;
  if (time >= entry.lastTime) {
    if (entry.lastKind === 'set') return entry.lastValue;
    const span = entry.lastTime - entry.rampStartTime;
    if (span <= 0) return entry.lastValue;
    const progress = Math.min(1, Math.max(0, (time - entry.rampStartTime) / span));
    return entry.rampStartValue + (entry.lastValue - entry.rampStartValue) * progress;
  }
  // An instant inside the last ramp (the event has been scheduled but its end time
  // is still in the future): evaluate the ramp, because that is what the parameter
  // is actually doing right now. Returning its endpoint would make a Stop or Pause
  // hold the future value and audibly jump.
  if (entry.lastKind === 'ramp') {
    const span = entry.lastTime - entry.rampStartTime;
    if (span > 0) {
      const progress = Math.min(1, Math.max(0, (time - entry.rampStartTime) / span));
      return entry.rampStartValue + (entry.lastValue - entry.rampStartValue) * progress;
    }
    return entry.lastValue;
  }
  // Before the first event there is nothing to hold but the pinned value.
  return entry.lastValue;
};

export class AutomationScheduler {
  private readonly state = new Map<string, BoundParamState>();
  /** Increments on every reset so an in-flight window cannot write into a new take. */
  private generation = 0;

  /** Number of bound AudioParams (0 means nothing can be scheduled yet). */
  get boundParamCount(): number {
    return this.state.size;
  }

  get currentGeneration(): number {
    return this.generation;
  }

  /**
   * Schedules an entire offline timeline in one call.
   *
   * An `OfflineAudioContext` has no wall-clock "now", so there is nothing to
   * cancel and no look-ahead window to respect: every event can be written before
   * `startRendering()`. Using the same `scheduleWindow` walk keeps an export
   * sample-identical to what live playback would produce for the same clip, which
   * is the live/offline equivalence this phase requires.
   */
  scheduleOfflineTimeline(
    anchorAudioTime: number,
    anchorStep: number,
    secondsPerStep: number,
    totalSteps: number,
    clips: readonly AutomationScheduleWindow[],
  ): number {
    if (!Number.isFinite(totalSteps) || totalSteps <= 0) return 0;
    return this.scheduleWindow({
      anchorAudioTime,
      anchorStep,
      secondsPerStep,
      windowSteps: totalSteps,
      clips,
    });
  }

  /**
   * Registers the AudioParams a target controls.
   *
   * Called by the engine after it builds a channel panner, a mixer channel output
   * or an FX slot. Re-registering the same key with a different `AudioParam`
   * replaces the reference — the FX-rebuild rebinding path: the old nodes are
   * gone, so the stale param must never be written again.
   */
  bind(target: AutomationSchedulerTarget, bindings: readonly AutomationParamBinding[]): void {
    bindings.forEach((binding, index) => {
      if (!binding || !binding.param) return;
      const key = bindingKey(target, index);
      const existing = this.state.get(key);
      if (existing && existing.binding.param === binding.param && existing.binding.toParamValue === binding.toParamValue) {
        // The same live surface and the same conversion: keep the scheduling
        // history untouched. This is the normal path for a target whose owner and
        // conversion are stable across step windows.
        existing.binding = binding;
        return;
      }
      // A different surface or a different conversion. That is a real graph
      // replacement: an FX-chain rebuild, a re-created mixer channel, a new audio
      // context. The old nodes are gone, so the history must go with them — it
      // describes events on a param that no longer exists, and re-adopting it would
      // make the first event of the new graph a ramp from a value the new graph
      // never held (which also breaks a forward re-cue to a later time).
      //
      // Stability across ordinary step callbacks is the *builder's* job, not this
      // method's: `automationTargetBindings` caches FX surfaces, conversions and aux
      // wrappers, so a step that resolves the same target produces the same
      // `param`/`toParamValue` identities and takes the fast path above. Rebinding
      // here therefore only ever happens when the graph really changed.
      this.state.set(key, {
        binding,
        lastTime: Number.NEGATIVE_INFINITY,
        lastValue: binding.param.value,
        originValue: binding.param.value,
        written: false,
        lastKind: 'set',
      } as BoundParamState);
    });
    // A slot rebuilt with fewer params must not keep writing the removed ones.
    const prefix = targetPrefix(target);
    for (const key of Array.from(this.state.keys())) {
      if (!key.startsWith(prefix)) continue;
      const index = Number(key.slice(prefix.length));
      if (!Number.isFinite(index) || !Number.isInteger(index) || index >= bindings.length) this.state.delete(key);
    }
  }

  /** True when at least one AudioParam is bound for this target. */
  hasBinding(target: AutomationSchedulerTarget): boolean {
    const prefix = targetPrefix(target);
    for (const key of this.state.keys()) if (key.startsWith(prefix)) return true;
    return false;
  }

  /** Forgets every AudioParam owned by a target (slot removed, channel deleted). */
  unbind(target: AutomationSchedulerTarget): void {
    const prefix = targetPrefix(target);
    for (const key of Array.from(this.state.keys())) {
      if (key.startsWith(prefix)) this.state.delete(key);
    }
  }

  /**
   * Drops every binding whose target is not in `keepTargetKeys`, where a key is
   * the `type:targetId:paramName` string the engine builds.
   *
   * Called after binding the current take's targets: a lane that was deleted, a
   * slot that was removed or a clip that was muted must stop holding an
   * AudioParam, otherwise a later window could still write into a parameter that
   * no longer belongs to the take (and, across a graph rebuild, into nodes the
   * engine has already replaced).
   */
  retainTargets(keepTargetKeys: ReadonlySet<string>): void {
    for (const key of Array.from(this.state.keys())) {
      const [type, targetId, paramName] = key.split(TARGET_SEPARATOR);
      const targetKey = `${type}:${targetId ?? ''}:${paramName ?? ''}`;
      if (!keepTargetKeys.has(targetKey)) this.state.delete(key);
    }
  }

  /** Forgets every binding — a new project, a closed context, a finished export. */
  reset(): void {
    this.state.clear();
    this.generation += 1;
  }

  /**
   * Cancels every event at or after `time` and holds the value in effect there.
   *
   * `cancelAndHoldAtTime` is not provided by every implementation this project
   * targets (`web-audio-engine` in the harness omits it), so the hold is
   * emulated: cancel the future, then pin the value the parameter actually had at
   * `time`. Without that pin a cancelled linear ramp snaps back to the ramp's
   * *start* value — the audible jump this phase exists to remove.
   */
  cancel(time: number): void {
    if (!Number.isFinite(time)) return;
    for (const entry of this.state.values()) this.cancelEntry(entry, time);
  }

  /**
   * Cancels, writes the exact value each clip has at `positionStep`, and leaves
   * the forward window to be scheduled from there.
   *
   * This is the seek/stop/resume primitive: afterwards the parameter sits on the
   * curve at the new musical position with no event from the old timeline
   * pending.
   */
  rebase(
    time: number,
    clips: readonly AutomationScheduleWindow[],
    positionStep: number,
  ): void {
    this.cancel(time);
    for (const clip of clips) {
      const normalized = valueAtStep(clip, positionStep);
      if (normalized === null) continue;
      const prefix = targetPrefix(clip.target);
      for (const [key, entry] of this.state) {
        if (!key.startsWith(prefix)) continue;
        this.writePin(entry, entry.binding.toParamValue(normalized), time);
      }
    }
  }

  /**
   * Schedules every curve point that falls inside the requested window.
   *
   * Per clip the scheduler emits, in step order:
   *   - a pin at the window start when the clip is already running there, so the
   *     following ramp has a defined origin even if the previous anchor is behind
   *     us (and so a window scheduled in the middle of a segment reproduces it);
   *   - a pin at every curve anchor inside the window;
   *   - a linear ramp into the next anchor, or into the window edge when the
   *     segment crosses it, so a segment spanning several steps is one continuous
   *     sample-accurate line rather than a staircase;
   *   - flattened sub-ramps for a tensioned segment, because `interpolateCurve`
   *     eases non-linearly and one straight ramp would misreport its shape.
   *
   * Re-scheduling an overlapping window is idempotent: an event identical to the
   * previous one is skipped and a ramp is never emitted backwards in time, which
   * is what keeps loop boundaries free of duplicate events.
   *
   * Returns the number of curve points scheduled (diagnostics/tests).
   */
  scheduleWindow(request: AutomationWindowRequest): number {
    if (!Number.isFinite(request.anchorAudioTime) ||
        !Number.isFinite(request.anchorStep) ||
        !Number.isFinite(request.secondsPerStep) ||
        request.secondsPerStep <= 0 ||
        !Number.isFinite(request.windowSteps) ||
        request.windowSteps <= 0 ||
        this.state.size === 0) {
      return 0;
    }

    const windowStartStep = request.anchorStep;
    const windowEndStep = request.anchorStep + request.windowSteps;
    const windowEndTime = audioTimeForStep(windowEndStep, request);
    const scheduledGeneration = this.generation;
    let scheduled = 0;

    for (const clip of request.clips) {
      if (scheduledGeneration !== this.generation) break;
      if (!clip.points || clip.points.length < 2) continue;
      if (!Number.isFinite(clip.clipStartStep) || !Number.isFinite(clip.clipLengthSteps) || clip.clipLengthSteps <= 0) continue;

      const clipEndStep = clip.clipStartStep + clip.clipLengthSteps;
      // A window that starts exactly on the clip's end still carries that final
      // instant: a step landing on the last step of a lane must read the lane's
      // endpoint, which is what the pre-Phase-15 per-step evaluator did.
      if (clipEndStep < windowStartStep) continue;
      if (clip.clipStartStep >= windowEndStep) continue;

      const prefix = targetPrefix(clip.target);
      const entries: BoundParamState[] = [];
      for (const [key, entry] of this.state) {
        if (key.startsWith(prefix)) entries.push(entry);
      }
      if (entries.length === 0) continue;

      const points = collectEmissionPoints(clip, request, windowStartStep, windowEndStep, windowEndTime);
      if (points.length === 0) continue;

      for (const entry of entries) {
        // The first point pins the value so the ramp that follows has a defined
        // origin; every later point connects to the previous one.
        points.forEach((point, index) => {
          const value = entry.binding.toParamValue(point.value);
          if (index === 0) this.writePin(entry, value, point.time);
          else this.writeRamp(entry, value, point.time);
        });
      }
      scheduled += points.length;
    }

    return scheduled;
  }

  // -------------------------------------------------------------------
  // Event writers
  // -------------------------------------------------------------------

  /** Pins a value with `setValueAtTime`. An identical repeat is skipped. */
  private writePin(entry: BoundParamState, value: number, time: number): void {
    if (!Number.isFinite(value) || !Number.isFinite(time)) return;
    // An identical repeat — whether the previous event was a pin or a ramp that
    // ended on this instant — is not written again. This is what makes a loop
    // boundary and an overlapping window free of duplicate events.
    if (entry.written &&
        Math.abs(entry.lastTime - time) <= VALUE_EPSILON &&
        Math.abs(entry.lastValue - value) <= VALUE_EPSILON) {
      return;
    }
    if (entry.written && time < entry.lastTime) return;
    try {
      if (typeof entry.binding.param.setValueAtTime === 'function') {
        entry.binding.param.setValueAtTime(value, time);
      } else {
        (entry.binding.param as { value: number }).value = value;
      }
    } catch (_) {
      // A closed context or a mocked param: automation must never take playback
      // down. The value is already in project state.
    }
    entry.lastTime = time;
    entry.lastValue = value;
    entry.originValue = value;
    entry.written = true;
    entry.lastKind = 'set';
  }

  /** Connects two anchors with `linearRampToValueAtTime`. */
  private writeRamp(entry: BoundParamState, value: number, time: number): void {
    if (!Number.isFinite(value) || !Number.isFinite(time)) return;
    // Re-scheduling an overlapping window must not duplicate an event.
    if (entry.written &&
        Math.abs(entry.lastTime - time) <= VALUE_EPSILON &&
        Math.abs(entry.lastValue - value) <= VALUE_EPSILON) {
      return;
    }
    // A ramp must end strictly after the previous event. At or before the last
    // instant the honest answer is a pin.
    if (!entry.written || time <= entry.lastTime) {
      this.writePin(entry, value, entry.written ? entry.lastTime : time);
      return;
    }
    const originTime = entry.lastTime;
    const originValue = entry.lastValue;
    try {
      if (typeof entry.binding.param.linearRampToValueAtTime === 'function') {
        entry.binding.param.linearRampToValueAtTime(value, time);
      } else {
        (entry.binding.param as { value: number }).value = value;
      }
    } catch (_) {
      // See `writePin`.
    }
    const next: BoundParamState = {
      ...entry,
      lastTime: time,
      lastValue: value,
      originValue,
      written: true,
      lastKind: 'ramp',
      rampStartTime: originTime,
      rampStartValue: originValue,
    };
    Object.assign(entry, next);
  }

  /**
   * Cancels future events and holds the value in effect at `time`.
   *
   * The hold is computed from this scheduler's own event history rather than read
   * back from `AudioParam.value`, because that property reports the value the
   * param had when its automation was last scheduled, not the value the timeline
   * has reached.
   */
  private cancelEntry(entry: BoundParamState, time: number): void {
    const holdValue = valueInEffectAt(entry, time);
    // The history that must survive the cancel: a ramp crossing the cancel point
    // is removed as a whole by `cancelScheduledValues`, which would also erase its
    // already-elapsed part and leave the parameter flat before `time`. Remember the
    // segment so it can be re-asserted after the cancel.
    const interruptedRamp = entry.written &&
      entry.lastKind === 'ramp' &&
      entry.rampStartTime < time &&
      entry.lastTime > time
      ? { startTime: entry.rampStartTime, startValue: entry.rampStartValue }
      : null;
    try {
      if (typeof entry.binding.param.cancelScheduledValues === 'function') {
        entry.binding.param.cancelScheduledValues(time);
      }
    } catch (_) {
      // Ignore a param that no longer belongs to a live context.
    }
    if (interruptedRamp) {
      // Restore the elapsed part of the ramp, then hold its interpolated value at
      // `time`. The AudioParam timeline before `time` is therefore unchanged and
      // the handle stops there instead of snapping back.
      try {
        if (typeof entry.binding.param.setValueAtTime === 'function') {
          entry.binding.param.setValueAtTime(interruptedRamp.startValue, interruptedRamp.startTime);
        }
        if (typeof entry.binding.param.linearRampToValueAtTime === 'function') {
          entry.binding.param.linearRampToValueAtTime(holdValue, time);
        }
      } catch (_) {}
    } else {
      try {
        if (typeof entry.binding.param.setValueAtTime === 'function') {
          entry.binding.param.setValueAtTime(holdValue, time);
        }
      } catch (_) {}
    }
    entry.lastTime = time;
    entry.lastValue = holdValue;
    entry.originValue = holdValue;
    entry.written = true;
    entry.lastKind = 'set';
  }
}

/**
 * Builds the ordered event list for one clip inside one window.
 *
 * Exactly one point is emitted per distinct audio instant, which is what makes a
 * window idempotent and a loop boundary free of duplicates: a pin at the window
 * start, each curve anchor inside the window, a ramp target at the window edge
 * when the segment crosses it, and the clip's endpoint when it lands inside.
 * Tension-eased segments are additionally flattened so the AudioParam reproduces
 * the easing rather than the straight line between the anchors.
 */
const collectEmissionPoints = (
  clip: AutomationScheduleWindow,
  request: AutomationWindowRequest,
  windowStartStep: number,
  windowEndStep: number,
  windowEndTime: number,
): EmissionPoint[] => {
  const clipEndStep = clip.clipStartStep + clip.clipLengthSteps;
  const emitStart = Math.max(windowStartStep, clip.clipStartStep);
  const points: EmissionPoint[] = [];

  const pushPoint = (step: number, value: number, time: number): void => {
    if (!Number.isFinite(step) || !Number.isFinite(value) || !Number.isFinite(time)) return;
    const previous = points[points.length - 1];
    if (previous && Math.abs(previous.time - time) <= VALUE_EPSILON) {
      // One instant, one event: the later value wins (this is the clip's own
      // endpoint or a ramp target arriving at the same sample).
      previous.value = value;
      previous.step = step;
      return;
    }
    points.push({ step, time, value });
  };

  // A window that begins on the clip's end instant: the lane's final value is the
  // value at that step, and nothing follows it.
  if (emitStart >= clipEndStep) {
    pushPoint(clipEndStep, interpolateCurve(clip.points as AutomationPointLike[], 1), Math.max(request.anchorAudioTime, audioTimeForStep(clipEndStep, request)));
    return points;
  }

  // Window start: a pin, because the ramp after it needs a defined origin.
  const startNormalized = valueAtStep(clip, emitStart);
  if (startNormalized !== null) pushPoint(emitStart, startNormalized, Math.max(request.anchorAudioTime, audioTimeForStep(emitStart, request)));

  // Curve anchors strictly inside the window.
  const anchors: number[] = [];
  for (const point of clip.points) {
    const x = Number(point.x);
    if (!Number.isFinite(x)) continue;
    const step = clip.clipStartStep + Math.max(0, Math.min(1, x)) * clip.clipLengthSteps;
    if (step > emitStart && step <= windowEndStep && step < clipEndStep) anchors.push(step);
  }
  anchors.sort((a, b) => a - b);

  for (const step of anchors) {
    const normalized = valueAtStep(clip, step);
    if (normalized === null) continue;
    pushPoint(step, normalized, audioTimeForStep(step, request));
  }

  // Where the ramp after the window's last point goes.
  //
  // A linear segment is exact as ONE `linearRampToValueAtTime`, so the target is
  // the next curve anchor (or the clip end), not the window edge. That keeps the
  // curve correct even if a step window is never scheduled, and it costs a single
  // event instead of one per window.
  //
  // A tensioned segment cannot be expressed by one straight ramp, so the target
  // stays at the window edge and `flattenTensionedSegments` replaces the eased
  // span with sub-ramps; the following window continues from the edge value.
  // The next anchor beyond this window, from the *whole* curve (not only the
  // anchors that fell inside the window), falling back to the clip's end.
  const curveAnchorSteps = clip.points
    .map(point => Number(point.x))
    .filter(x => Number.isFinite(x))
    .map(x => clip.clipStartStep + Math.max(0, Math.min(1, x)) * clip.clipLengthSteps)
    .sort((a, b) => a - b);
  const nextAnchorBeyondWindow = curveAnchorSteps.find(step => step > windowEndStep + 1e-9)
    ?? (clipEndStep > windowEndStep ? clipEndStep : undefined);

  const tensionAtEdge = tensionCoveringStep(clip, Math.min(windowEndStep, clipEndStep - 1e-9));
  // A linear segment is exact as one ramp, so it reaches the next anchor even if
  // that anchor is several steps past this window. A tensioned segment is
  // flattened inside the window instead, so it stops at the window edge and the
  // following window continues from there.
  const reach = tensionAtEdge === 0
    ? (nextAnchorBeyondWindow ?? windowEndStep)
    : windowEndStep;

  if (reach >= clipEndStep) {
    pushPoint(clipEndStep, interpolateCurve(clip.points as AutomationPointLike[], 1), audioTimeForStep(clipEndStep, request));
  } else if (reach > emitStart) {
    const reachNormalized = valueAtStep(clip, reach);
    if (reachNormalized !== null) {
      pushPoint(reach, reachNormalized, audioTimeForStep(reach, request));
    }
  }
  void windowEndTime;

  // Tension flattening: replace a straight ramp across an eased segment with
  // sub-ramps that follow the easing.
  return flattenTensionedSegments(clip, request, points, windowStartStep, windowEndStep);
};

/**
 * The tension of the curve segment covering `step`: 0 when the segment is linear
 * (or the step sits outside the clip), so callers can decide whether one straight
 * ramp is exact.
 */
const tensionCoveringStep = (clip: AutomationScheduleWindow, step: number): number => {
  const sorted = [...clip.points]
    .filter(point => Number.isFinite(Number(point.x)) && Number.isFinite(Number(point.y)))
    .sort((a, b) => Number(a.x) - Number(b.x));
  const x = normalizedX(clip, step);
  for (let index = 0; index < sorted.length - 1; index += 1) {
    const from = sorted[index]!;
    const to = sorted[index + 1]!;
    const fromX = Number(from.x);
    const toX = Number(to.x);
    if (!Number.isFinite(fromX) || !Number.isFinite(toX) || toX <= fromX) continue;
    if (x >= fromX && x < toX) return Number(from.tension ?? 0) || 0;
  }
  return 0;
};

/**
 * Rewrites the part of `points` that spans a tensioned curve segment into
 * flattened sub-ramps.
 *
 * Only segments that actually carry easing are subdivided; a linear segment is
 * already exact as one `linearRampToValueAtTime`. The result keeps every non-
 * tensioned point untouched and stays in strictly increasing time order.
 */
const flattenTensionedSegments = (
  clip: AutomationScheduleWindow,
  request: AutomationWindowRequest,
  points: EmissionPoint[],
  windowStartStep: number,
  windowEndStep: number,
): EmissionPoint[] => {
  const sorted = [...clip.points]
    .filter(point => Number.isFinite(Number(point.x)) && Number.isFinite(Number(point.y)))
    .sort((a, b) => Number(a.x) - Number(b.x));

  const output: EmissionPoint[] = [];
  let pointIndex = 0;
  for (let index = 0; index < sorted.length - 1; index += 1) {
    const from = sorted[index]!;
    const to = sorted[index + 1]!;
    const tension = Number(from.tension ?? 0);
    const fromStep = clip.clipStartStep + Math.max(0, Math.min(1, Number(from.x))) * clip.clipLengthSteps;
    const toStep = clip.clipStartStep + Math.max(0, Math.min(1, Number(to.x))) * clip.clipLengthSteps;

    // Copy every existing point that falls before this segment unchanged.
    while (pointIndex < points.length && points[pointIndex]!.step < fromStep - 1e-9) {
      output.push(points[pointIndex]!);
      pointIndex += 1;
    }
    if (!Number.isFinite(tension) || tension === 0 || toStep <= fromStep || toStep <= windowStartStep || fromStep > windowEndStep) {
      continue;
    }

    const segmentSeconds = (toStep - fromStep) * request.secondsPerStep;
    if (!Number.isFinite(segmentSeconds) || segmentSeconds <= 0) continue;
    const divisions = flattenDivisionCount(segmentSeconds, tension);
    if (divisions <= 1) continue;

    // Consume the points this segment spans; they are re-emitted from the easing.
    while (pointIndex < points.length && points[pointIndex]!.step <= toStep + 1e-9) pointIndex += 1;

    for (let division = 1; division <= divisions; division += 1) {
      const step = fromStep + ((toStep - fromStep) * division) / divisions;
      if (step < windowStartStep - 1e-9 || step > windowEndStep + 1e-9) continue;
      if (step <= fromStep) continue;
      const value = interpolateCurve([from, to], (step - fromStep) / (toStep - fromStep));
      if (!Number.isFinite(value)) continue;
      output.push({ step, time: audioTimeForStep(step, request), value });
    }
  }
  // Anything after the last flattened segment keeps its original point.
  while (pointIndex < points.length) {
    output.push(points[pointIndex]!);
    pointIndex += 1;
  }

  // One event per instant, and never backwards in time.
  output.sort((a, b) => a.step - b.step);
  const deduped: EmissionPoint[] = [];
  for (const point of output) {
    const previous = deduped[deduped.length - 1];
    if (previous && Math.abs(previous.time - point.time) <= VALUE_EPSILON) {
      previous.value = point.value;
      continue;
    }
    deduped.push(point);
  }
  return deduped;
};
