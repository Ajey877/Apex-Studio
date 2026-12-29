# Native VST3 cold-start deadline miss — evidence and disposition

Status: **diagnosed; no production deadline change made.** A diagnostics gap was
found and fixed, and it was found by running the gate, not by reasoning about it.

Scope: the packaged native-VST3 + live-input coexistence gate
(`scripts/packaged-native-monitoring-acceptance.mjs`, `arm-probe` stage) and the
runtime it exercises (`src/audio/nativeVst3EffectRuntime.ts`). Unrelated audio
systems were not touched.

## 1. The failure as reported

```
Packaged native VST3 coexistence failed at stage 'arm-probe'
Warmup timed out: waitedMs=60415 of 60000 prepared=false processedBlocks=2
priorBlocks=2 deadlineMisses=1 nativeFailures=0 blockBudgetMs=21.33
```

`processedBlocks` and `priorBlocks` are equal and unchanged for the whole 60 s.
The insert is not slow: it is **latched**. The 60 s wait is the consequence, not
the fault.

## 2. Where the budget actually went

Measured decomposition of the two blocks before the latch:

| leg (ms) | block 0 | block 1 | Δ |
| --- | --- | --- | --- |
| `helperPipeAndScheduleMs` | 2.528 | **10.772** | **+8.244** |
| `helperHostPrepareMs` | 1.158 | 5.199 | +4.041 |
| `helperInstanceProcessMs` | 1.263 | 5.370 | +4.107 |
| **`helperPluginCallbackMs`** | **0.0235** | **0.0236** | **+0.0001** |
| `nativeServiceCallMs` | 3.822 | 17.314 | +13.492 |
| accepted round trip | 10.0 (margin 11.33) | rejected `after-failure` | — |

Block 0: 10.0 ms round trip for a 3.822 ms service, so renderer↔main IPC is
**~6.18 ms**. Block 1: 17.314 ms of service, so its projected round trip was
**23.49 ms against a 21.33 ms budget — 2.16 ms over.**

The single 8.24 ms `helperPipeAndScheduleMs` leg exceeds that 2.16 ms deficit by
itself.

**What that leg measures, precisely.** `helperPipeAndScheduleMs` is the
wall-clock interval from *request write* to *helper request read*. It includes
both the pipe transfer of the request and the helper thread's scheduling/wakeup
delay before it reads that request. **The current instrumentation cannot separate
those contributions**, so the 8.244 ms is a measured *combined* interval — it is
not a measurement of descheduling, and it cannot show how much of the interval
was thread wakeup versus pipe transfer versus anything else.

What it does establish is narrower and still useful: the residual sits in the
helper-side pipe-and-scheduling path rather than in plug-in work, because
`helperPluginCallbackMs` is unchanged across the two blocks (below) while this
leg grows by 8.244 ms.

### Measured, interpreted, unresolved

Stated in one place so the three categories are not blurred:

| category | content |
| --- | --- |
| **Measured** | `helperPipeAndScheduleMs` 2.528 → 10.772 ms; `helperPluginCallbackMs` 0.0235 vs 0.0236 ms; `nativeServiceCallMs` 3.822 → 17.314 ms; `helperHostPrepareMs` / `helperInstanceProcessMs` each +~4 ms; queue-wait / serialise / decode ≤ 0.15 ms; `eventLoopLagDuringBlockMs` `null` on both blocks; guard at `dueOutputFrame 4096`, `framesBeforeDue 0` |
| **Interpreted** | the residual lives in the helper-side pipe-and-scheduling path rather than in plug-in work, because the plug-in callback is unchanged while that leg grows by 8.244 ms |
| **Unresolved** | how that 8.244 ms splits between pipe transfer and helper scheduling/wakeup delay; whether any main-process stall below the 1 ms sampling threshold contributed; whether a lost guard event ever occurs (see §8) |

## 3. What the measurements rule out, and what they only fail to support

**The plug-in is not slow.** `helperPluginCallbackMs` is 0.0235 vs 0.0236 ms.
Four significant figures, identical across a block that fit and a block that did
not.

**No qualifying main-thread lag was recorded in these blocks — but that is not
proof of no stall.** `eventLoopLagDuringBlockMs` is `null` on both blocks. The
sampler retains only stalls **above 1 ms**, so a `null` means *no qualifying lag
sample was recorded during the measured interval*. It does **not** prove that no
main-process stall occurred: a stall shorter than the 1 ms threshold, or one that
fell between samples, would also leave the field `null`. Treating this field as
exoneration would overstate what the instrument records.

What can be said is narrower. The headline `mainEventLoopLagMaxMs` (68–77 ms) is
a run-wide maximum and does not attribute to these blocks, and no IPC leg appears
in the budget at all. So main-thread stall is **not supported as the cause by any
measurement here**, and the residual is accounted for inside the helper-side
pipe-and-scheduling leg — but it is not positively excluded by the lag field.

**The budget is not miscalibrated.** 21.33 ms covers the 1024-frame block, and
the pipeline already carries 42.67 ms of fixed delay. The miss is a ~2 ms tail.

**Recovery is correct.** A latched entry is disposed, never reused; the next Play
prepares a fresh session (`nativeVst3DeadlineLatch.test.ts` #10, #11).

## 4. The design constraint this exposes

The test pins `dueOutputFrame − submittedOutputFrame === 1024`, i.e. exactly
**one block** (21.33 ms) of scheduling slack. In the failing block, ~6.2 ms of
renderer↔main IPC plus a measured **8.244 ms** helper-side pipe-and-scheduling
interval occupy that same window, leaving nothing. Once that happens the insert
latches permanently, because fail-closed is not recoverable in-session **by
design**.

**How much of the 8.244 ms is attributable to helper scheduling/wakeup delay,
versus pipe transfer, is unresolved.** Helper scheduling/wakeup delay is a
plausible contributor and is consistent with a cold packaged app whose helper
thread may not be warm — but the instrumentation cannot isolate it, and this
document does not claim it has. The honest summary is: a *measured combined*
interval overran a *fixed* budget, and the split within that interval is not
known.

That is a real property of the current latency contract, and it is why the
observed failure rate is nonzero rather than zero. It is also why the failure is
intermittent on one machine:

| run | commit | gate (5 reps) | 60-run diagnostic | tightest margin |
| --- | --- | --- | --- | --- |
| 46678708145 | `5a8f2bd` | PASS | 58/60 | 0.33 ms |
| 46691800299 | `86f583c` | FAIL (arm-probe) | 57/60 (reps 14, 29, 36) | — |
| 46703144923 | `4dfe4f5` | PASS | 59/60 (rep 6) | 2.33 ms |
| 46714054630 | `e6fa9ae` | PASS | **53/60** (reps 4, 15, 19, 20, 33, 49, 53) | 2.33 ms |

The last row is the current PR head. Its gating 5-repetition acceptance passed, and
its **non-gating** 60-run diagnostic did not: 53 of 60 cold repetitions passed. That
step reports `success` because it is `continue-on-error`, which is precisely why the
figure is recorded here rather than inferred from the step's colour. The per-run
failure rate has varied between roughly 2% and 12% across these runs (`58/60`,
`57/60`, `59/60`, `53/60`); they are separate runner instances, so a trend between
them would not be sound.

The clearest single case in the whole investigation is repetition 6 of run
`46703144923` — a run whose gate passed. In that one failing repetition:

```
runIndex 6   dueOutputFrame 4096   currentOutputFrame 4096   framesBeforeDue 0
worstTotalRoundTripMs 5   blockBudgetMs 21.33   worstMarginMs 16.33
```

**Every recorded round trip in that session fit the budget with 16 ms to spare,
and the guard still fired.** The miss is not attributable to any *measured* leg:
the block did not come back in time to be measured at all. The best-supported
reading is a cold-start scheduling/wakeup stall (helper startup round trips in
these runs were 39–49 ms), not slow processing — but this is inference from an
absence, not a directly observed stall, and `mainEventLoopLagDuringAudioMs` of
8.46 ms with no qualifying sample inside the block window does not settle it.

## 5. What was fixed: the reason was unreachable

The first correction added `failureReasons` to the coexistence measurement. Run
46691800299 then showed the field **empty** on a failing repetition while
`deadlineMisses=1`:

```
deadlineMisses=1 nativeDiagnostics=[{message: "... missed its real-time
processing deadline ..."}] failureReasons=[]
```

The field was plumbed correctly; its **source** was empty. The runtime handled
the worklet's `{type:'failure', reason}` message — fault, report, dispose — but
only `type:'profile'` messages were ever written to the timing buffer. So the
reason reached the UI diagnostic feed and `onFatal`, and never reached
`getNativeVst3MixerEffectSmokeTiming()` — the exact buffer the acceptance reads.
The evidence could prove a guard fired while being structurally unable to say
why.

Run 46691800299, after the fix, on the failing repetition:

```
deadlineMisses=1
failureReasons=["Native effect missed its real-time processing deadline;
playback stopped rather than replaying stale PCM."]
```

The reason is now stated directly instead of inferred from a count.

## 6. Files changed

| File | Change |
| --- | --- |
| `src/audio/nativeVst3EffectRuntime.ts` | record `{event:'failure', reason}` into the timing buffer before failing; same string the failure path uses |
| `src/audio/liveInputAcceptance.ts` | expose `failureReasons` (the latch text, capped at 4) beside `deadlineMisses` |
| `scripts/lib/coldStartEvidence.mjs` | carry `failureReasons` in `coldStartFrom`, the single extractor all three capture points use |
| `scripts/packaged-native-monitoring-acceptance.mjs` | report `failureReasons` in `run.warmup` and in the warmup failure text |
| `src/audio/nativeVst3DeadlineLatch.test.ts` | test 11 |
| `tests/nativeAcceptanceDiagnostics.test.mjs` | 2 regressions |

Unchanged on purpose: the fail-closed worklet logic, the one-block deadline
budget, the warmup precondition and the assertion. No retry, sleep, skip, stale
PCM or dry substitution.

## 7. Why no deadline change

Widening `VST3_FX_PIPELINE_FRAMES` to 3 blocks would add one block of slack and
very likely stop these misses. It is **not** done here because it increases
monitoring latency for every native insert in exchange for hiding a 2 ms
scheduling tail, and the task forbids increasing the deadline budget blindly.
That is a product latency decision for a separate, deliberate change with its
own latency-compensation evidence — not a silent side effect of a reliability
fix.

## 8. Remaining limitations

* **The recurring real-time deadline risk is NOT eliminated.** This change makes a
  failure more explainable; it does not make the pipeline more resilient. The
  one-block budget and the fail-closed latch are untouched, so the same miss still
  occurs — 7 of 60 cold repetitions on the current head. The gate can still fail on
  a slow runner; when it does, the reason is now stated instead of inferred, which
  is the entire scope of this change.
* The earlier `deadlineMisses=1` with `missPhases=[]` is explained for the
  buffered case (the guard event was shed from the annotation by
  `ciAnnotation.mjs`'s `DEFAULT_SHED`, and the latch reason was unreachable).
  A guard issued by a worklet whose instance ceases to exist could still leave no
  event behind.
* The 60-run diagnostic is non-gating by policy and was not changed.
* `physicalHardware: NOT_VERIFIED` — no physical audio hardware was exercised. All
  of this is Chromium fake-device and packaged-application evidence; no claim is made
  about real hardware behaviour or reliability.

## 9. Input-path interval decomposition (2026-12-29 follow-up)

Scheduled run `52489030964` (59/60 passed; repetition 35, sequence 1)
missed with `helperPipeAndScheduleMs` at 12.404 ms of a 14.549 ms helper
round trip, while helper-internal work stayed near its steady range. That
leg historically merged several intervals this section now separates —
measurement only, detailed diagnostic sessions only (spawn-env opt-in;
null on ordinary processing and the five-run gate):

| interval | field | clock domain | boundary definition |
| --- | --- | --- | --- |
| parent write call | `parentWriteCallMs` | parent `performance.now()` | pre-write stamp → `stdin.write()` synchronous return. The raw boolean return is recorded verbatim (`writeCanContinue`): `true` = internal buffer below the high-water mark after admitting the chunk (caller may continue writing), `false` = backpressure (caller should wait for `drain`). Neither value proves physical delivery, flushing, or whether the chunk remains buffered, and neither is used as a timestamp. |
| pre-write → first character consumed | `helperWriteToFirstCharMs` | cross-process epoch (parent `timeOrigin + performance.now()` vs helper `system_clock`) | pre-write stamp → helper loop's first successful `std::cin.get()` of a payload character. **Consumption by the helper loop, not physical pipe arrival**: stdio may have buffered the byte earlier. Subject to same-machine epoch-clock limits (steps/skew); invalid ordering stays null, never clamped. |
| line assembly | `helperLineAssemblyMs` | helper `steady_clock` (monotonic) | first consumed payload character → complete line read (existing line-complete monotonic stamp). |
| write callback → first character | `helperCallbackToFirstCharMs` | cross-process epoch, approximate | Node's writable callback fires **asynchronously** at dispatch, so this is a diagnostic observation and possible lower bound — never an exact pipe-flush time and never a partition component. Recorded only when callback dispatch preceded first-character consumption (`writeCallbackBeforeFirstChar=true`); measured dispatch after consumption gives `false` and a null interval. When the callback had not dispatched at all by response handling, `writeCallbackDispatchedAtMs`, the ordering bool and the interval are all null — meaning *not observed*, never an inferred ordering; the audio request never waits for the callback, and a late dispatch does not alter the settled record. |

`helperWriteToFirstCharMs + helperLineAssemblyMs` should approximately
account for the unchanged `helperPipeAndScheduleMs` (pre-write stamp →
complete-line epoch stamp), subject to the epoch limitations above.
`helperDecodeMs` remains what it always was — JSON parse + command
routing on the helper monotonic clock — not audio decoding.

Still **not** separated: OS pipe-copy time versus helper scheduling/wakeup
time inside the pre-first-character interval. No in-process timestamp can
split those; do not read the new legs as doing so. Buffered-stream
semantics apply throughout: Node `write()` may queue, and the helper's
`std::cin` may return bytes from its stdio buffer earlier than the loop
consumes them — which is precisely why the boundary is named consumption.
