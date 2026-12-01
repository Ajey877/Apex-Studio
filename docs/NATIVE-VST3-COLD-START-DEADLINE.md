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
itself. That leg is wall time the helper thread spent **descheduled** after the
request was written — scheduling, not work.

## 3. What is ruled out, and how

**The plug-in is not slow.** `helperPluginCallbackMs` is 0.0235 vs 0.0236 ms.
Four significant figures, identical across a block that fit and a block that did
not.

**The main thread is not the cause.** `eventLoopLagDuringBlockMs` is `null` on
both blocks. The sampler keeps only stalls > 1 ms and nothing was sampled inside
either block's window. The headline `mainEventLoopLagMaxMs` (68–77 ms) is a max
over the whole run and does not attribute to these blocks; no IPC leg appears in
the budget either.

**The budget is not miscalibrated.** 21.33 ms covers the 1024-frame block, and
the pipeline already carries 42.67 ms of fixed delay. The miss is a ~2 ms tail.

**Recovery is correct.** A latched entry is disposed, never reused; the next Play
prepares a fresh session (`nativeVst3DeadlineLatch.test.ts` #10, #11).

## 4. The design constraint this exposes

The test pins `dueOutputFrame − submittedOutputFrame === 1024`, i.e. exactly
**one block** of scheduling slack. With ~6.2 ms of IPC and a helper descheduled
for 8.2 ms in the same window, nothing is left. Any single scheduler hiccup
latches the insert permanently, because fail-closed is not recoverable in-session
**by design**.

That is a real property of the current latency contract, and it is why the
observed failure rate is nonzero rather than zero. It is also why the failure is
intermittent on one machine:

| run | gate (5 reps) | 60-run diagnostic | tightest margin |
| --- | --- | --- | --- |
| 46678708145 | PASS | 58/60 | 0.33 ms |
| 46691800299 | FAIL (arm-probe) | 57/60 (reps 14, 29, 36) | — |
| 46703144923 | PASS | 59/60 (rep 6) | 2.33 ms |

The last run is the clearest single case in the whole investigation, and it
passed the gate. In the one failing repetition:

```
runIndex 6   dueOutputFrame 4096   currentOutputFrame 4096   framesBeforeDue 0
worstTotalRoundTripMs 5   blockBudgetMs 21.33   worstMarginMs 16.33
```

**Every recorded round trip in that session fit the budget with 16 ms to spare,
and the guard still fired.** The miss is not in any measured leg — it is the
block that never came back in time to be measured at all. That is the signature
of a cold-start scheduling stall (helper startup round trip in the same runs:
39–49 ms), not of slow processing. `mainEventLoopLagDuringAudioMs` was 8.46 ms
and no lag sample fell inside the block window.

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

* The scheduling tail is not removed, only made explicable. The gate can still
  fail on a bad runner, and when it does the reason will now be stated.
* The earlier `deadlineMisses=1` with `missPhases=[]` is explained for the
  buffered case (the guard event was shed from the annotation by
  `ciAnnotation.mjs`'s `DEFAULT_SHED`, and the latch reason was unreachable).
  A guard issued by a worklet whose instance ceases to exist could still leave no
  event behind.
* The 60-run diagnostic is non-gating by policy and was not changed.
* `physicalHardware: NOT_VERIFIED` — no physical audio hardware was exercised.
