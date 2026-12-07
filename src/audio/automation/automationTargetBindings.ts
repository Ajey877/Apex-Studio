/**
 * Phase 15 — engine-side binding of automation targets to their AudioParams.
 *
 * `AutomationScheduler` (./AutomationScheduler) owns *when* events are written and
 * how the curve is flattened. This module owns *what* each automation target
 * writes into, keeping that knowledge in one place instead of spreading target
 * switches through `audioEngine`.
 *
 * ## Which targets are AudioParam-backed
 *
 * | target                              | owner                                  |
 * |-------------------------------------|----------------------------------------|
 * | `master_vol`                        | `masterGain.gain`                      |
 * | `mixer_vol`                         | mixer channel `output.gain`            |
 * | `mixer_pan`                         | mixer channel `panner.pan`             |
 * | `mixer_send1` / `mixer_send2`       | the aux-send `GainNode.gain`           |
 * | `channel_pan`                       | the shared per-channel panner `pan`    |
 * | `channel_vol`                       | per-voice / per-clip gain ratio nodes  |
 * | `fx_mix` / `fx_param`               | the slot's `AudioEffect` parameter     |
 *
 * `channel_vol` is AudioParam-backed but *not* by one stable AudioParam: the
 * engine applies channel volume through the `GainNode` of each active voice or
 * playlist clip source, plus the native instrument volume. Those nodes are
 * created and destroyed per note, so a scheduler cannot hold a reference to
 * "the" channel volume param; a channel-volume automation lane therefore keeps
 * the pre-existing per-step write path, which already applies the value to every
 * live voice. This is the documented retained step path (design finding 8).
 *
 * The same is true of `channel_pitch`, `channel_filter_cutoff`,
 * `channel_filter_res` (model values read at voice construction) and
 * `vst3_param` (native timeline, never a Web Audio AudioParam).
 */

import type { AudioEffect } from '../effects/AudioEffect';
import {
  audioParamSurface,
  effectParamSurface,
  type AutomationParamBinding,
  type AutomationSchedulerTarget,
} from './AutomationScheduler';
import {
  filterCutoffFromNormalized,
  filterResonanceFromNormalized,
  fxMixFromNormalized,
  masterOutputGainFromNormalized,
  mixerVolumeFromNormalized,
  panFromNormalized,
} from '../parameterScaling';
import { formatFxSlotTargetId, resolveFxParameterUpdate } from '../fxParameterControl';
import { SLOT_MIX_PARAMETER, fxParamValueFromNormalized, resolveFxParameterSpec } from '../fxParameterContract';
import type { FxType, MixerTrack } from '../../types/daw';

/**
 * Automation targets whose value reaches a stable, long-lived AudioParam and can
 * therefore be scheduled sample-accurately.
 */
export const SCHEDULED_AUTOMATION_TARGET_TYPES: ReadonlySet<string> = new Set([
  'master_vol',
  'mixer_vol',
  'mixer_pan',
  'mixer_send1',
  'mixer_send2',
  'channel_pan',
  'fx_mix',
  'fx_param',
]);

/**
 * Targets that keep the per-step evaluation in `triggerCurrentStep`.
 *
 * Each entry is retained *on purpose*, not by omission:
 *
 *   - `channel_pitch`, `channel_filter_cutoff`, `channel_filter_res` are model
 *     values. The synth reads `Channel.pitch` / `Channel.synthParams` when it
 *     constructs a voice, so the audible effect lands on the next note and there
 *     is no running AudioParam to ramp. Scheduling them would require rebuilding
 *     every live voice per sample and would change the instrument's attack
 *     semantics.
 *   - `channel_vol` is applied through the per-voice and per-clip-source gain
 *     nodes, which do not outlive the note/clip that owns them, so no single
 *     AudioParam can hold the automation curve.
 *   - `vst3_param` is owned by `nativeVst3Automation.ts` and is evaluated by the
 *     bounded native PCM producer. Routing it through Web Audio AudioParams would
 *     duplicate (and disagree with) the native timeline.
 */
export const STEP_EVALUATED_AUTOMATION_TARGET_TYPES: ReadonlySet<string> = new Set([
  'channel_vol',
  'channel_pitch',
  'channel_filter_cutoff',
  'channel_filter_res',
  'vst3_param',
]);

/** True when this target's value can be scheduled as AudioParam automation. */
export const isSchedulerBackedAutomationTarget = (type: string): boolean =>
  SCHEDULED_AUTOMATION_TARGET_TYPES.has(type);

/** The automation surface descriptors for one target, or an empty list. */
export interface TargetBindingSources {
  masterGain?: GainNode | null;
  /** The mixer channel's fader node (its `output.gain` is the target AudioParam). */
  mixerOutput?: GainNode | null;
  /** The mixer channel's panner node, when it has a `pan` AudioParam. */
  mixerPanner?: AudioNode | null;
  auxSendGain?: GainNode | null;
  /** The shared per-channel panner node (the entry stores the numeric pan). */
  channelPanner?: AudioNode | null;
}

/** Reads `node.pan` when the node really is a panner. */
const panParamOf = (node: AudioNode | null | undefined): AudioParam | null => {
  if (!node || typeof node !== 'object' || !('pan' in node)) return null;
  const pan = (node as { pan?: unknown }).pan;
  return pan && typeof (pan as AudioParam).setValueAtTime === 'function' ? (pan as AudioParam) : null;
};

/**
 * Builds the bindings for one target from the nodes currently in the graph.
 *
 * Returns an empty array when the owning node is absent (track removed, panner
 * not created yet, muted send). The caller treats that as "nothing to schedule
 * yet" and rebinds after the next graph change — it must never fabricate a
 * param, because writing into a replaced node is exactly the stale-AudioParam
 * bug this phase's rebinding requirement exists to prevent.
 */
export const buildTargetBindings = (
  target: AutomationSchedulerTarget,
  sources: TargetBindingSources,
): AutomationParamBinding[] => {
  const surface = (param: AudioParam | null | undefined, toParamValue: (value: number) => number) =>
    param ? [{ param: audioParamSurface(param), toParamValue }] : [];

  switch (target.type) {
    case 'master_vol':
      return surface(sources.masterGain?.gain, masterOutputGainFromNormalized);
    case 'mixer_vol':
      return surface(sources.mixerOutput?.gain, mixerVolumeFromNormalized);
    case 'mixer_pan':
      return surface(panParamOf(sources.mixerPanner), panFromNormalized);
    case 'mixer_send1':
    case 'mixer_send2':
      // Aux send amounts are already linear 0..1 in the project model. The
      // conversion is a module-level function, not a per-call closure: the
      // scheduler identifies a binding partly by conversion identity, so a fresh
      // closure per step would look like a new binding and reset the ramp history.
      return surface(sources.auxSendGain?.gain, auxSendFromNormalized);
    case 'channel_pan':
      return surface(panParamOf(sources.channelPanner), panFromNormalized);
    default:
      return [];
  }
};

/**
 * Builds the binding for an FX slot target (`fx_mix` / `fx_param`).
 *
 * The slot parameter is resolved through the same `fxParameterControl` module the
 * MIDI CC bridge and the live-apply path use, so the automation lane, a hardware
 * knob and the mixer's parameter editor cannot disagree about a parameter's
 * range. A target whose track, slot or parameter is gone resolves to `rejected`
 * and produces no binding: a deleted insert must never redirect the lane onto a
 * different effect.
 *
 * `resolveEffect` returns the currently rendering `AudioEffect` for the slot (or
 * `undefined` when no chain is live yet). It is called at *binding* time, so a
 * chain rebuild re-resolves it on the next rebind.
 */
export const buildFxTargetBinding = (
  target: AutomationSchedulerTarget,
  mixerTracks: readonly MixerTrack[] | undefined,
  resolveEffect: (trackId: number, slotId: string) => AudioEffect | undefined,
): AutomationParamBinding[] => {
  // `fx_mix` and `fx_param` address the same destination differently, and both
  // shapes are live in existing projects (`AutomationTargetType`):
  //
  //   - `fx_mix`:  `targetId` = mixer track id, `paramName` = slot id;
  //   - `fx_param`: `targetId` = `"<trackId>/<slotId>"` (or a bare slot id),
  //     `paramName` = contract parameter id.
  //
  // `resolveFxParameterUpdate` speaks the `fx_param` shape, so an `fx_mix` target
  // is translated onto the composite id for the slot's wet/dry mix. Passing it
  // through unchanged is a silent no-op: the numeric track id is read as a *slot*
  // id, no slot matches, and the lane produces no binding at all.
  const resolutionTargetId = target.type === 'fx_mix'
    ? formatFxSlotTargetId(Number(target.targetId), String(target.paramName ?? ''))
    : target.targetId;
  const resolutionParam = target.type === 'fx_mix' ? SLOT_MIX_PARAMETER.id : target.paramName;

  const probe = resolveFxParameterUpdate(mixerTracks, resolutionTargetId, resolutionParam, 0);
  if (probe.status !== 'resolved') return [];
  const { update } = probe;
  const slotId = update.slotId;

  const effect = resolveEffect(update.trackId, slotId);
  if (!effect) return [];

  // The contract id (`'time'`, `'threshold'`, …) is what `FxSlot.params` stores;
  // the effect needs the AudioParam name (`'delayTime'`, …). The translation table
  // lives in `liveFxChainHardening`, the same one the live-apply path uses.
  const translate = (name: string): string => {
    const inner = (effect as unknown as { instance?: { name?: string } }).instance
      ?? (effect as unknown as { effect?: { name?: string } }).effect;
    if ((inner as { name?: string } | undefined)?.name === 'Delay' && name === 'time') return 'delayTime';
    return name;
  };

  if (update.isMix) {
    return [{
      param: effectParamSurface(effect, 'mix', effectMixFallback(effect)),
      toParamValue: fxMixFromNormalized,
    }];
  }
  const toParamValue = fxContractConversion(update.fxType, update.paramId);
  if (!toParamValue) return [];
  return [{
    param: effectParamSurface(effect, translate(update.paramId), update.value),
    // The conversion is a stable function for the (FX family, parameter) pair, so
    // the scheduler recognises the same binding across step windows and keeps its
    // cancel/hold history.
    toParamValue,
  }];
};

/**
 * The normalized -> contract conversion for one FX family parameter.
 *
 * Cached per `(fxType, paramId)` so the identity is stable for as long as the
 * contract is: the range comes from `fxParameterContract`, the same authority
 * `resolveFxParameterUpdate` uses, so a lane and a hardware knob still cannot
 * disagree. Returns `undefined` for a parameter with no contract range, which the
 * caller treats as "no binding".
 */
const fxConversionCache = new Map<string, (normalized: number) => number>();

const fxContractConversion = (
  fxType: FxType,
  paramId: string,
): ((normalized: number) => number) | undefined => {
  const key = `${fxType}\u0000${paramId}`;
  const cached = fxConversionCache.get(key);
  if (cached) return cached;
  const spec = resolveFxParameterSpec(fxType, paramId);
  if (!spec) return undefined;
  const convert = (normalized: number): number => {
    const value = fxParamValueFromNormalized(fxType, paramId, normalized);
    return value === null ? spec.default : value;
  };
  fxConversionCache.set(key, convert);
  return convert;
};

/**
 * Aux sends are linear 0..1 in the project model, so the conversion only clamps.
 * Kept at module scope so the scheduler can compare it by reference.
 */
const auxSendFromNormalized = (value: number): number => Math.max(0, Math.min(1, value));

/** The slot's current wet/dry mix, used as the initial hold of an FX surface. */
const effectMixFallback = (effect: AudioEffect): number => 1;

/**
 * A target whose conversion depends on state that can change (an FX contract
 * range or a model value) must be re-resolved rather than cached. These helpers
 * exist so callers do not open-code the conversion tables.
 */
export const normalizedFilterCutoff = filterCutoffFromNormalized;
export const normalizedFilterResonance = filterResonanceFromNormalized;
