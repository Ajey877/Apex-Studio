# Phase 15 — Sample-Accurate Automation Playback

Status: implemented on `arena/d3b70107-apex-studio`, based on `078e97a` (Phase 14 merge, PR #310).
This document is the Stage 1 design record plus the as-built architecture.

## 1. What was wrong before this phase

Automation playback was evaluated **once per sixteenth note** inside
`triggerCurrentStep`:

```
interpolateAutomationCurve(points, relX)      // one normalized value per step
  -> applyAutomationValue(...)                // writes the model
  -> gain.setTargetAtTime(value, now, 0.02)   // 20 ms smoothing, per step
```

Three consequences:

1. The curve was quantized to the step grid: a 4-bar filter sweep was a staircase
   of sixteenth notes, not a ramp.
2. The 20 ms smoothing constant was chosen independently of tempo and clip length,
   so the shape of the "ramp" depended on the step rate.
3. Sub-step detail — `interpolateCurve`'s tension easing between two points — was
   sampled and then collapsed onto one value per step.

`AutomationCurve` (`src/audio/parameterAutomation.ts`) and
`AutomationController` (`src/audio/automation/AutomationController.ts`) already
contained correct `cancelScheduledValues` / `setValueAtTime` /
`linearRampToValueAtTime` scheduling, but **neither was in the production playback
path**. They also schedule against a caller-supplied time and have no notion of
transport lifecycle (pause/seek/loop/tempo/FX rebuild), which is why they could not
simply be wired in.

## 2. Design findings (Stage 1)

### Finding 1 — Musical position → AudioContext time

Automation points are normalized `x ∈ [0, 1]` along a clip. A clip covers
`[startBar, startBar + lengthBars)` on the bar grid, so:

```
clipStartStep  = startBar * stepsPerBar
clipLengthSteps = lengthBars * stepsPerBar        (stepsBar from the project meter)
step_of(x)     = clipStartStep + x * clipLengthSteps
```

Bar length in seconds comes from the meter (`secondsPerBarAt`), and one step is
`secondsPerBar / stepsPerBar`. Since `secondsPerStep` is constant within a tempo,
`audioTime(step) = anchorAudioTime + (step - anchorStep) * secondsPerStep`. That is
the whole mapping; no per-sample clock is needed, because the AudioParam performs
the interpolation per sample once the anchors are placed.

### Finding 2 — Start lead and clock origin

`AudioClockTransport` has `START_LEAD_SECONDS = 0.03`, a 100 ms look-ahead and a
25 ms timer, and it re-anchors `clockOrigin` on start/seek/tempo change. None of
that needs to enter the automation math. The transport already resolves an
absolute audio time for every step and hands it to `onStep`; that value is the
**anchor** the scheduler uses. `START_LEAD_SECONDS` therefore only decides *how
far ahead* the browser is told about an event, never *when* the value changes.

### Finding 3 — Scheduling ahead of playback

The transport calls `onStep` ≈100 ms before the step is audible. Each call
schedules the automation points that fall in a one-step window forward from that
anchor. For a **linear** curve segment the ramp target is the next curve anchor
(possibly several steps ahead), so one `linearRampToValueAtTime` covers the whole
segment and correctness does not depend on every window being scheduled. For a
**tensioned** segment the target is the window edge, and the eased span is
flattened into equal linear sub-ramps inside the window; the next window continues
from there.

### Finding 3a — How finely a tensioned segment is flattened

`interpolateCurve` eases a segment with `curvedT = u^(1 + 2|tension|)`, so the
subdivision has to come from two different demands
(`AutomationScheduler.flattenDivisionCount`), and the larger wins:

| Demand | Value | Why |
| --- | --- | --- |
| Duration **target** | `CURVE_FLATTEN_SECONDS = 0.005` | keeps the common case dense enough that no audible stepping survives |
| Value **error budget** | `MAX_FLATTEN_ERROR = 0.001` of the segment's value span | makes the *shape* accurate regardless of length, tempo or tension |
| Event-count **cap** | `MAX_FLATTEN_DIVISIONS = 2048` | stops a pathological segment emitting unbounded events |

The error term is not a guessed constant. For a power law, the chord over a
sub-interval of relative width `h` is above the curve by at most
`sup(u^p − u) · h^p` near the segment's start (the first interval holds the whole
lead-in) and by the usual sagitta `p(p−1)h²/8` away from it. `maxFlattenErrorFor`
evaluates both, and `errorDrivenDivisions` inverts them for `h`, so the count is
the **smallest** one that satisfies the budget — 34 subdivisions at the worst
tension, one for a zero-tension segment (which is exactly linear).

**The honest statement about the interval.** The sub-ramp interval is *not* a
fixed 5 ms:

* for any segment up to `MAX_FLATTEN_DIVISIONS × CURVE_FLATTEN_SECONDS` (**10.24 s**)
  the duration target is fully met, so the interval is ≤ 5 ms;
* beyond 10.24 s the cap binds and the interval grows — a 96 s segment (8 bars at
  20 BPM) gets **46.875 ms** sub-ramps. The 5 ms claim does not apply there.

What *does* hold at every length is the **value** bound: the error depends on the
number of subdivisions, not on the segment's duration, so a capped long segment is
still within `MAX_FLATTEN_ERROR` of the shared curve. Measured sub-ramp intervals:

| Segment (4/4) | 20 BPM | 60 BPM | 120 BPM | 300 BPM |
| --- | --- | --- | --- | --- |
| 4 bars | 23.438 ms (capped) | 7.813 ms (capped) | 5.000 ms | 5.000 ms |
| 8 bars | 46.875 ms (capped) | 15.625 ms (capped) | 7.813 ms (capped) | 5.000 ms |

Both halves of that statement — the interval is within the target when it can be,
and the value error stays inside the budget when the cap binds — are asserted in
`phase15.curveFlattenError.test.ts`.

### Finding 4 — Cancelling and rebasing

`AutomationScheduler` keeps one entry per (target, AudioParam) recording the last
event it wrote (`lastTime`, `lastValue`, `rampStartTime`, `rampStartValue`).

* `cancel(t)` → `cancelScheduledValues(t)` **plus** a hold:
  * if a ramp crosses `t`, its elapsed part is re-asserted
    (`setValueAtTime(startValue, startTime)` then
    `linearRampToValueAtTime(valueAt(t), t)`) because `cancelScheduledValues`
    removes the crossing ramp *as a whole* and would otherwise flatten the
    already-heard part;
  * otherwise a `setValueAtTime(valueAt(t), t)` pins the current value.
  * The hold value comes from replaying the scheduler's own event history, not
    from `AudioParam.value` (which reports the last *scheduled* value, not the
    value the timeline has reached). `cancelAndHoldAtTime` is not available in
    every supported implementation, so the hold is emulated.
* `rebase(t, clips, positionStep)` → `cancel(t)`, then write the exact curve value
  at the new musical position, then let the next window schedule forward.

### Finding 5 — Pause, resume, stop, seek, loop, tempo

| Event | Behaviour |
| --- | --- |
| Stop | `cancelScheduledAutomation()` before the graph is torn down; nothing queued for an unreachable step can fire. |
| Pause | Cancel + hold at the pause instant; the musical position is preserved. |
| Resume | `rebaseAutomationAtPosition(position)` re-anchors at the exact paused position — not at the next step boundary — so no jump. |
| Seek | Cancel the old timeline, move the transport, then rebase at the exact musical position (a seek into the middle of a ramp lands on that ramp's value). |
| Loop boundary | Nothing special: every window derives values from the *musical* step, and an event identical to the previous one (same instant, same value) is suppressed, so a wrapped pass neither duplicates nor gaps. |
| Tempo change | Cancel the old-tempo timeline and rebase on the current position; subsequent windows use the new `secondsPerStep`. |

### Finding 6 — FX-chain rebuilds

`rebuildTrackFxChain` disconnects the chain, deletes `__fxSlotEffectMaps`,
disposes the previous effects (unless rendering offline) and installs new ones.
Any automation holding the old `AudioParam` would write into a disposed effect.

`bindSampleAccurateAutomationTargets()` is called at the end of
`rebuildTrackFxChain` and (re)binds every scheduler-backed target to the
AudioParams in the graph *now*. `AutomationScheduler.bind` replaces the param
reference for a key, and drops entries for targets that no longer exist
(`retainTargets`), so the old AudioParams are never written again. A target with
no live AudioParam is left **unbound**, never bound to a stale one.

### Finding 6a — Binding identity, and why rebinding is not enough on its own

The same function runs on **every song step**, not only after a rebuild. So a
binding has to be *recognisable* as the same binding, or the scheduler would treat
each step as a graph replacement and reset the entry's scheduling history
(`lastTime`, `lastValue`, `rampStartTime`, `rampStartValue`). Losing that history
breaks cancellation and hold, because the scheduler no longer knows which event is
in flight or where on the curve the cancel instant sits.

`AutomationScheduler.bind` therefore compares two identities per binding — the
`AudioParam` surface and the normalized→value conversion — and takes a fast path,
keeping the history untouched, when both are unchanged. Everything else
(`fx_mix`, `fx_param`, `mixer_send1`, `mixer_send2`) used to fail that comparison on
every step:

| Target | What used to break identity | Correction |
| --- | --- | --- |
| `fx_param` / `fx_mix` | a fresh `effectParamSurface` object per call | one surface cached per `(effect, paramName)` in a `WeakMap` |
| `fx_param` (conversion) | a fresh `resolveFxParameterUpdate` closure per call | one conversion per `(fxType, paramId)`, built from `fxParameterContract` |
| `mixer_send1` / `mixer_send2` | a fresh inline clamp closure per call | a single module-level `auxSendFromNormalized` |

The FX surface cache is keyed by the **effect instance**, which is what preserves
lifecycle correctness: a rebuilt chain hands back a different `AudioEffect`, so it
gets a different surface, the identity comparison fails, and `bind` correctly
rebinds. Stability across ordinary steps and rebinding after a real replacement are
therefore the same mechanism, not competing ones — no lifecycle rebinding is
disabled to achieve it.

`fx_mix` needs one extra note: it addresses a slot as `targetId` = mixer track id
and `paramName` = slot id, while `fx_param` uses the composite
`"<trackId>/<slotId>"` with `paramName` = contract id. `buildFxTargetBinding`
translates `fx_mix` onto the composite id for the slot's `mix` parameter before
resolving it. Passing the legacy shape through unchanged resolves to *nothing*
(the numeric track id is read as a slot id), which silently left every `fx_mix`
lane unscheduled.

### Finding 7 — Offline rendering

`renderTimelineOffline` builds its own `OfflineAudioContext` graph. After the
graph and every FX chain exist — and before `startRendering()` — the engine calls
`scheduleOfflineAutomationTimeline(totalSteps, secondsPerStep, preroll)`:

* `automationScheduler.reset()` (a render starts from a clean timeline),
* bind against the offline graph,
* write the **whole** timeline in one `scheduleWindow` call, anchored at the
  mastering preroll and step 0.

Live and offline share `AutomationScheduler.scheduleWindow`, so an export
reproduces the same curve, the same sub-step anchors and the same easing as the
monitored take; only the scheduling window differs (one step at a time live, the
whole arrangement up front offline). The live per-step call is skipped while
`isOfflineRendering` so nothing is double-written.

### Finding 8 — Non-AudioParam targets and VST3 (retained behaviour)

Only targets whose value reaches a **long-lived** AudioParam are scheduled:

| Target | Owner | Scheduled? |
| --- | --- | --- |
| `master_vol` | `masterGain.gain` | Yes |
| `mixer_vol` / `mixer_pan` | mixer channel `output.gain` / `panner.pan` | Yes |
| `mixer_send1` / `mixer_send2` | aux-send `GainNode.gain` | Yes |
| `channel_pan` | shared per-channel panner `pan` | Yes |
| `fx_mix` / `fx_param` | the slot's `AudioEffect` parameter | Yes |
| `channel_vol` | per-voice and per-clip-source gain nodes | **No — retained** |
| `channel_pitch` | `Channel.pitch`, read at voice construction | **No — retained** |
| `channel_filter_cutoff` | `Channel.synthParams.filterCutoff`, read at voice construction | **No — retained** |
| `channel_filter_res` | `Channel.synthParams.filterResonance`, read at voice construction | **No — retained** |
| `vst3_param` | `nativeVst3Automation.ts` native timeline | **No — retained** |

Why each retained target cannot be scheduled:

* `channel_vol` is applied through the gain node of each active voice or playlist
  clip source, plus the native instrument volume. Those nodes are created and
  destroyed per note/clip, so no single AudioParam can hold a curve.
* `channel_pitch`, `channel_filter_cutoff`, `channel_filter_res` are model values
  read when the *next* voice is constructed. Scheduling them per sample would
  require rebuilding live voices continuously and would change the instrument's
  attack semantics.
* `vst3_param` is owned by the bounded native PCM producer and must never be
  routed through Web Audio AudioParams, or the native timeline and the Web Audio
  graph would disagree.

These targets therefore keep the pre-existing per-step evaluation in
`triggerCurrentStep` and `rebaseAutomationAtPosition`, verbatim. No step
evaluation was removed for a target that cannot safely use AudioParam scheduling.

## 3. As-built architecture

```
src/audio/automation/AutomationScheduler.ts        (new) the scheduler
src/audio/automation/automationTargetBindings.ts   (new) target -> AudioParam table
src/audio/audioEngine.ts                           (modified) lifecycle wiring
src/audio/effects/*.ts                             (modified) ramp + cancel surface
src/audio/liveFxChainHardening.ts                  (modified) composite forwarding
```

### `AutomationScheduler`

* `bind(target, bindings)` / `unbind(target)` / `retainTargets(keys)` / `reset()`
* `scheduleWindow({ anchorAudioTime, anchorStep, secondsPerStep, windowSteps, clips })`
* `scheduleOfflineTimeline(anchorAudioTime, anchorStep, secondsPerStep, totalSteps, clips)`
* `cancel(time)` / `rebase(time, clips, positionStep)` / `hasBinding(target)`

A binding is either a real `AudioParam` (structurally) or an
`AutomationParamSurface` adapter. FX slot parameters use `effectParamSurface`,
which routes through the effect's own `setParameter` / `scheduleParameterRamp` /
`cancelScheduledParameter`, so an effect's per-parameter range validation and any
parameter it derives (`mix` → dry and wet gains, `ceiling` → threshold + shaping
curve, `drive` → linear pre-gain) stay owned by that effect.

### `AudioEffect` contract extension

`setParameter(name, value, time)` remains the live-update surface. Two methods were
added, both implemented by every effect (`BiquadFilterEffect`, `ChorusEffect`,
`DelayEffect`, `DynamicsCompressorEffect`, `GainEffect`, `LimiterEffect`,
`PhaserEffect`, `ReverbEffect`, `SaturationEffect`, `WetDryEffect`, and the
`CompositeEffect` used by the EQ / tape / reverb composites):

* `scheduleParameterRamp(name, value, time)` — `linearRampToValueAtTime` instead of
  `setValueAtTime`, with the identical validation.
* `cancelScheduledParameter(name, time)` — `cancelScheduledValues` for that param
  (or param set), so a stopped/seeking take cannot leave a queued FX ramp.

Each implementation shares one private `applyParameter(..., mode)` so validation
exists once per effect and the two paths cannot diverge.

### Engine wiring

| Call site | Purpose |
| --- | --- |
| `triggerCurrentStep` song branch | binds targets, then schedules the one-step window at the step's resolved audio time |
| `stop()` | `cancelScheduledAutomation()` before teardown |
| `pause()` | cancel + hold at the pause instant |
| `seek()` | cancel, move transport, then `rebaseAutomationAtPosition` (which also rebases the AudioParam timeline) |
| `startPlayback` resume | `rebaseAutomationAtPosition(position)` |
| `setBpm` while playing | cancel + rebase on the current position |
| `rebuildTrackFxChain` | rebind to the replacement AudioParams |
| context replacement / project replacement | `automationScheduler.reset()` |
| `renderTimelineOffline` | `scheduleOfflineAutomationTimeline(...)` before `startRendering()` |

### Model writes are preserved

`applyAutomationValue` is still called on every step for every target, because it
also maintains the take's model state (`Channel.pan` / `.volume`,
`MixerTrack.volume` / `.pan`, `FxSlot.mix` / `.params`), which the rest of the
engine reads. It no longer writes the AudioParam for a target the scheduler owns —
the helper `schedulerOwnsAutomationParams` decides — so no competing
`setTargetAtTime` smoothing runs on top of the scheduled ramps.

### Recording, editing, persistence, undo/redo

Untouched. Those systems produce and consume `automationPoints` /
`automationTarget` on the clip; this phase only changed how an existing lane is
turned into audio. The Phase 12 recorded-pass parity suite proves a recorded pass
still evaluates to the recorded curve, live and offline, before and after a
save/reopen.

## 4. Tests

| File | Purpose |
| --- | --- |
| `src/audio/automation/AutomationScheduler.test.ts` | 17 unit tests: duration, sub-step timing, anchor origin, duplicate suppression, loop boundary, seek rebase, stop hold, pause/resume, tempo change, FX rebind, project reset, unbind, out-of-window clips, throwing param |
| `src/audio/phase15.sampleAccurateAutomation.test.ts` | 11 integration tests through the production engine: sub-step ramp, sample-zero/midpoint/endpoint, boundary duplicates, event ordering, stop, pause/resume, seek, tempo change, FX rebuild, project replacement, live/offline equivalence |
| `src/audio/phase15.audioParamPcm.test.ts` | 5 **real PCM** tests via a real `OfflineAudioContext` (web-audio-engine): sub-step ramp, three-point interpolation, seek rebase, stop hold, tensioned easing |
| `src/audio/phase15.automationBindingIdentity.test.ts` | 8 tests for the binding-identity correction, driven through the production engine (`triggerCurrentStep` → `bindSampleAccurateAutomationTargets` → `buildFxTargetBinding` / `buildTargetBindings`) for `fx_mix`, `fx_param`, `mixer_send1`, `mixer_send2`: repeated binds add no events, a ramp spans several steps, a sub-step cancel holds the exact interpolated value, no stale event survives, no duplicate/conflicting events, seek+resume preserves the curve, and a rebuilt chain still rebinds |
| `src/audio/phase15.curveFlattenError.test.ts` | 15 tests for the flatten error bound: the bound never underestimates the measured error across the whole tension range, the division count is minimal for the budget, 4-bar and 8-bar curves at several tempos, the measured sub-ramp interval against the documented value, a 96 s segment, and live step-windows vs the offline timeline compared by evaluated value |

Updated to the new contract (assertions strengthened, not weakened):

* `audioEngine.export.test.ts` — the offline mixer-volume lane is now asserted as a
  pin + ramp with no `setTargetAtTime` left on a scheduled target.
* `phase81.fxParameterAutomation.test.ts` — evaluates the scheduled envelope at
  each step instant instead of reading the last scheduled value; the live/offline
  parity test now compares the scheduler's resolved lane span.
* `phase81.offlineExportFxAutomation.test.ts` — the render is asserted as a
  pin + ramp on the render's own time base with a sample-accurate interior value.
* `phase81.recordedAutomationParity.test.ts` — the recorded performance is compared
  against the sampled automation envelope at every transport step.
