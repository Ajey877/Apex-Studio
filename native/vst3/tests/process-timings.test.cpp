// Unit test for the host/plug-in timing split, run against the SAME header the
// helper ships (native/vst3/process-timings.hpp), not against a copy of it.
//
// What this can and cannot prove. It proves the recorder attributes injected delay
// to the right span, that the three spans partition the total, and that an
// unbracketed or unrequested measurement reports nothing rather than inventing
// zeros. It cannot prove that host.cpp places the two mark* calls around the real
// processor->process(data) - only a run of the built helper against a real plug-in
// can show that, which is what the packaged acceptance annotations report.
//
// Build and run: see the `test:native-timings-cpp` script. Exits non-zero on the
// first failed check.

#include "../process-timings.hpp"

#include <cmath>
#include <cstdio>
#include <thread>

namespace {

int failures = 0;

void check(bool condition, const char* what) {
  if (condition) {
    std::printf("  ok   %s\n", what);
  } else {
    std::printf("  FAIL %s\n", what);
    ++failures;
  }
}

void sleepMs(double ms) {
  std::this_thread::sleep_for(std::chrono::microseconds(static_cast<long long>(ms * 1000)));
}

// Stands in for Instance::process(): the same three phases in the same order, with
// the recorder used exactly as host.cpp uses it.
ProcessTimings runPhases(double prepareMs, double callbackMs, double collectMs,
                         int frames, bool flush, ProcessTimings* out) {
  ProcessSpanRecorder span(out);
  sleepMs(prepareMs);
  span.markCallbackStart();
  sleepMs(callbackMs);
  span.markCallbackEnd();
  sleepMs(collectMs);
  span.finish(frames, flush);
  return out ? *out : ProcessTimings{};
}

// Stepped clock used to make the span arithmetic exact rather than timing-dependent.
struct Stepper {
  static double value;
  static double next() { return (value += 1.0); }
};
double Stepper::value = 0;

// Manually driven clocks for the substage/cycle tests: the test sets the exact
// wall/cpu/cycle values between recorder marks, so every span is arithmetic,
// not scheduling luck. `cyclesFailAfterCalls` scripts a mid-block failure:
// reads succeed up to that call count and fail after it.
struct ManualClocks {
  static double wall;
  static double cpu;
  static uint64_t cycles;
  static bool cyclesAvailable;
  static int cyclesFailAfterCalls;
  static int cyclesCalls;
  static double wallNow() { return wall; }
  static double cpuNow() { return cpu; }
  static bool cyclesNow(uint64_t& out) {
    ++cyclesCalls;
    if (!cyclesAvailable || cyclesCalls > cyclesFailAfterCalls) return false;
    out = cycles;
    return true;
  }
  static void reset(double wallValue, double cpuValue, uint64_t cyclesValue) {
    wall = wallValue;
    cpu = cpuValue;
    cycles = cyclesValue;
    cyclesAvailable = true;
    cyclesFailAfterCalls = 1000000;
    cyclesCalls = 0;
  }
  static TimingClocks timingClocks() {
    TimingClocks clocks{};
    clocks.wall = &ManualClocks::wallNow;
    clocks.cpu = &ManualClocks::cpuNow;
    clocks.cycles = &ManualClocks::cyclesNow;
    // The substage/cycle cases opt in explicitly, as a diagnostic session
    // does; the disabled-by-default case clears this again.
    clocks.detailedEnabled = true;
    return clocks;
  }
};
double ManualClocks::wall = 0;
double ManualClocks::cpu = 0;
uint64_t ManualClocks::cycles = 0;
bool ManualClocks::cyclesAvailable = true;
int ManualClocks::cyclesFailAfterCalls = 1000000;
int ManualClocks::cyclesCalls = 0;

// Cycle reads that cost a fixed 2 microseconds of wall time each, for the
// overhead microbenchmark measurement.
struct CycleCostClocks {
  static double wall;
  static double wallNow() { return wall; }
  static bool cyclesNow(uint64_t& out) {
    wall += 0.002;  // 2 microseconds, in ms
    out = static_cast<uint64_t>(wall * 1000);
    return true;
  }
};
double CycleCostClocks::wall = 0;

}  // namespace

int main() {
  // A generous tolerance: these are wall-clock sleeps on a shared CI runner, and
  // the point is attribution, not precision.
  const double tol = 4.0;

  std::printf("process-timings: host/plug-in span attribution\n");

  {
    // 1. Delay inside the plug-in callback must land in pluginCallbackMs.
    ProcessTimings t{};
    runPhases(1.0, 40.0, 1.0, 1024, false, &t);
    std::printf("  instance=%.2f prepare=%.2f callback=%.2f collect=%.2f\n",
                t.instanceProcessMs, t.hostPrepareMs, t.pluginCallbackMs, t.hostCollectMs);
    check(t.pluginCallbackMs > 35.0, "a 40 ms plug-in callback is reported in helperPluginCallbackMs");
    check(t.hostPrepareMs < 1.0 + tol, "that delay does not leak into host preparation");
    check(t.hostCollectMs < 1.0 + tol, "that delay does not leak into host collection");
    check(t.frames == 1024, "the processed frame count is reported");
    check(!t.flush, "an ordinary audio block is not flagged as a flush");
  }

  {
    // 2. Delay in host-side preparation must land in hostPrepareMs, NOT the callback.
    ProcessTimings t{};
    runPhases(40.0, 1.0, 1.0, 1024, false, &t);
    std::printf("  instance=%.2f prepare=%.2f callback=%.2f collect=%.2f\n",
                t.instanceProcessMs, t.hostPrepareMs, t.pluginCallbackMs, t.hostCollectMs);
    check(t.hostPrepareMs > 35.0, "a 40 ms host preparation is reported in helperHostPrepareMs");
    check(t.pluginCallbackMs < 1.0 + tol,
          "host preparation is NOT attributed to the plug-in callback");
  }

  {
    // 3. Delay in host-side output collection must land in hostCollectMs.
    ProcessTimings t{};
    runPhases(1.0, 1.0, 40.0, 1024, false, &t);
    std::printf("  instance=%.2f prepare=%.2f callback=%.2f collect=%.2f\n",
                t.instanceProcessMs, t.hostPrepareMs, t.pluginCallbackMs, t.hostCollectMs);
    check(t.hostCollectMs > 35.0, "a 40 ms host collection is reported in helperHostCollectMs");
    check(t.pluginCallbackMs < 1.0 + tol,
          "host output collection is NOT attributed to the plug-in callback");
  }

  {
    // 4. The three spans must partition the total, within timing tolerance.
    ProcessTimings t{};
    runPhases(6.0, 20.0, 6.0, 512, false, &t);
    const double sum = t.hostPrepareMs + t.pluginCallbackMs + t.hostCollectMs;
    std::printf("  sum=%.3f instance=%.3f\n", sum, t.instanceProcessMs);
    check(std::fabs(sum - t.instanceProcessMs) <= tol,
          "prepare + callback + collect equals the instance total");
    check(t.instanceProcessMs > 30.0, "the instance total covers all three phases");
  }

  {
    // 5. No timings requested: nothing is written, and the caller's struct keeps
    //    its "not measured" sentinels rather than acquiring fabricated zeros.
    ProcessTimings untouched{};
    runPhases(1.0, 5.0, 1.0, 1024, false, nullptr);
    check(untouched.instanceProcessMs == -1 && untouched.hostPrepareMs == -1 &&
              untouched.pluginCallbackMs == -1 && untouched.hostCollectMs == -1,
          "a null timings pointer leaves every span unmeasured (-1)");
    check(untouched.frames == -1 && !untouched.flush, "and leaves frames/flush unset");
  }

  {
    // 6. The callback never ran (early throw before mark*): report the total but
    //    leave the sub-spans unmeasured instead of inventing a split.
    ProcessTimings t{};
    {
      ProcessSpanRecorder span(&t);
      sleepMs(3.0);
      span.finish(1024, false);
    }
    check(t.instanceProcessMs > 2.0, "the instance total is still reported");
    check(t.hostPrepareMs == -1 && t.pluginCallbackMs == -1 && t.hostCollectMs == -1,
          "an unbracketed callback leaves the sub-spans unmeasured");
  }

  {
    // 7. The zero-frame flush is flagged so it can be excluded from audio stats.
    ProcessTimings t{};
    runPhases(1.0, 1.0, 1.0, 0, false, &t);
    check(t.flush, "a zero-frame block is flagged as a flush even without the flag");
    ProcessTimings f{};
    runPhases(1.0, 1.0, 1.0, 1024, true, &f);
    check(f.flush, "an explicit flush is flagged");
  }

  {
    // 7+8. Wall and helper-thread CPU time are reported separately, and a sleep
    // inflates the wall span without becoming CPU time. This is the distinction the
    // whole phase turns on: a 13 ms host-preparation span has to be attributable to
    // either executing code or being descheduled, and wall time alone cannot say.
    ProcessTimings slept{};
    runPhases(30.0, 1.0, 1.0, 1024, false, &slept);
    check(slept.cpuTimingSupported, "the platform per-thread CPU clock is reported as supported");
    check(slept.hostPrepareMs > 25.0, "a 30 ms sleep shows up in host preparation wall time");
    check(slept.hostPrepareCpuMs >= 0.0, "host preparation CPU time is measured, not absent");
    check(slept.hostPrepareCpuMs < 15.0,
          "a sleep does NOT become equivalent helper-thread CPU time");
    check(slept.instanceProcessCpuMs >= 0.0 && slept.instanceProcessCpuMs < slept.instanceProcessMs,
          "instance CPU time is strictly below instance wall time when the thread slept");
    std::printf("  slept: wall prepare=%.2f cpu prepare=%.2f | wall total=%.2f cpu total=%.2f\n",
                slept.hostPrepareMs, slept.hostPrepareCpuMs,
                slept.instanceProcessMs, slept.instanceProcessCpuMs);

    // The converse: real work must appear as CPU time, or the CPU numbers would be
    // useless for telling contention from expensive code.
    ProcessTimings worked{};
    {
      ProcessSpanRecorder span(&worked);
      volatile double sink = 0;
      for (int i = 0; i < 4000000; ++i) sink += i * 0.5;
      span.markCallbackStart();
      for (int i = 0; i < 200000; ++i) sink += i * 0.25;
      span.markCallbackEnd();
      span.finish(1024, false);
    }
    check(worked.hostPrepareCpuMs > 1.0,
          "genuine host work is visible as helper-thread CPU time");
    check(worked.hostPrepareCpuMs <= worked.hostPrepareMs + tol,
          "CPU time cannot exceed the wall time that contains it");
    std::printf("  worked: wall prepare=%.2f cpu prepare=%.2f\n",
                worked.hostPrepareMs, worked.hostPrepareCpuMs);
  }

  {
    // 9. An unsupported CPU clock reports "not measured", never zero. Zero would
    // claim the work was free; -1 says the platform could not answer.
    ProcessTimings t{};
    const auto noCpu = []() { return -1.0; };
    TimingClocks clocks{};
    clocks.cpu = +noCpu;
    {
      ProcessSpanRecorder span(&t, clocks);
      sleepMs(3.0);
      span.markCallbackStart();
      sleepMs(2.0);
      span.markCallbackEnd();
      sleepMs(1.0);
      span.finish(1024, false);
    }
    check(!t.cpuTimingSupported, "an unavailable CPU clock is reported as unsupported");
    check(t.instanceProcessCpuMs == -1 && t.hostPrepareCpuMs == -1 &&
              t.pluginCallbackCpuMs == -1 && t.hostCollectCpuMs == -1,
          "unsupported CPU time stays -1 (null), not 0");
    check(t.instanceProcessMs > 5.0 && t.pluginCallbackMs > 1.0,
          "wall spans are still measured when the CPU clock is unavailable");
    check(!t.cpuClockTickObserved,
          "case 1 (no clock at all): no CPU tick can be claimed");
  }

  {
    // 9b. Case 3: the CPU clock IS available but never advanced during the span.
    // This is what Windows reports for the sub-millisecond spans here. The record
    // must say "the clock did not tick", never "zero CPU was used".
    ProcessTimings t{};
    const auto frozenCpu = []() { return 1000.0; };  // supported, but never moves
    TimingClocks clocks{};
    clocks.cpu = +frozenCpu;
    clocks.cpuStepMs = 15.625;  // a calibrated step, as the helper would supply
    {
      ProcessSpanRecorder span(&t, clocks);
      sleepMs(3.0);
      span.markCallbackStart();
      sleepMs(2.0);
      span.markCallbackEnd();
      sleepMs(1.0);
      span.finish(1024, false);
    }
    check(t.cpuTimingSupported, "a frozen-but-present CPU clock is still supported");
    check(t.instanceProcessCpuMs == 0.0, "the measured delta really is zero");
    check(!t.cpuClockTickObserved,
          "case 3 (supported clock, no tick): the reader is told the clock did not advance");
    check(t.instanceProcessMs > 5.0,
          "the wall span is still reported alongside the uninformative CPU reading");
    check(t.cpuClockObservedStepMs == 15.625,
          "the calibrated step is carried through so a zero can be read as below-resolution");
  }

  {
    // 9c. Case 2: a positive CPU delta was actually measured. Only this case is
    // evidence of CPU time, and only this case may set the tick flag.
    ProcessTimings t{};
    Stepper::value = 0;
    TimingClocks clocks{};
    clocks.wall = &Stepper::next;
    clocks.cpu = &Stepper::next;
    clocks.cpuStepMs = 1.0;
    {
      ProcessSpanRecorder span(&t, clocks);
      span.markCallbackStart();
      span.markCallbackEnd();
      span.finish(1024, false);
    }
    check(t.cpuTimingSupported && t.instanceProcessCpuMs > 0,
          "case 2: a positive CPU delta is recorded");
    check(t.cpuClockTickObserved,
          "case 2 (positive delta): the tick flag is set");
  }

  {
    // 9d. The observed step is measured, not assumed. On a real host this returns
    // either a positive advance it actually saw, or -1 meaning no tick arrived
    // within the budget. Neither answer may be reported as an exact resolution.
    const double step = measureCpuClockStepMs(500.0);
    check(step == -1 || step > 0,
          "the observed CPU clock step is positive or explicitly unknown, never zero");
    std::printf("process-timings: observed CPU clock step = %.6f ms%s\n", step,
                step < 0 ? " (no tick observed within the budget: unknown)" : "");
  }

  {
    // A synthetic CPU clock proves the CPU spans partition the CPU total exactly as
    // the wall spans do, independent of whatever the host clock happens to report.
    ProcessTimings t{};
    // Stepped clock: each read advances a fixed amount, so the arithmetic is exact
    // instead of depending on how the host happens to schedule this process.
    Stepper::value = 0;
    TimingClocks clocks{};
    clocks.wall = &Stepper::next;
    clocks.cpu = &Stepper::next;
    {
      ProcessSpanRecorder span(&t, clocks);
      span.markCallbackStart();
      span.markCallbackEnd();
      span.finish(1024, false);
    }
    check(t.cpuTimingSupported, "a working CPU clock is reported as supported");
    const double wallSum = t.hostPrepareMs + t.pluginCallbackMs + t.hostCollectMs;
    const double cpuSum = t.hostPrepareCpuMs + t.pluginCallbackCpuMs + t.hostCollectCpuMs;
    check(std::fabs(wallSum - t.instanceProcessMs) < 1e-9, "wall sub-spans partition the wall total");
    check(std::fabs(cpuSum - t.instanceProcessCpuMs) < 1e-9, "CPU sub-spans partition the CPU total");
    check(t.hostPrepareCpuMs > 0 && t.pluginCallbackCpuMs > 0 && t.hostCollectCpuMs > 0,
          "each span receives its own non-zero CPU measurement");
  }

  {
    // 10. The seven preparation substages partition hostPrepareMs exactly, on
    // wall, thread-CPU and raw-cycle clocks alike, and the aggregate cycle
    // spans carry the same partition. RequestPrep (validation/event prep)
    // and Decode (the decode call alone) are attributed independently.
    // Cycles are asserted as counts (never converted), and the startup
    // overhead figure is propagated verbatim.
    ManualClocks::reset(100.0, 1000.0, 1000000);
    TimingClocks clocks = ManualClocks::timingClocks();
    clocks.cycleReadOverheadNs = 1234.5;
    ProcessTimings t{};
    {
      ProcessSpanRecorder span(&t, clocks);
      ManualClocks::wall = 103; ManualClocks::cpu = 1003; ManualClocks::cycles += 3000;
      span.markStage(PrepareStage::RequestPrep);
      ManualClocks::wall = 104; ManualClocks::cpu = 1004; ManualClocks::cycles += 500;
      span.markStage(PrepareStage::Decode);
      ManualClocks::wall = 105; ManualClocks::cpu = 1009; ManualClocks::cycles += 2500;
      span.markStage(PrepareStage::PendingParams);
      ManualClocks::wall = 108; ManualClocks::cpu = 1010; ManualClocks::cycles += 100;
      span.markStage(PrepareStage::ApplyParams);
      ManualClocks::wall = 112; ManualClocks::cpu = 1014; ManualClocks::cycles += 4000;
      span.markStage(PrepareStage::ContractChecks);
      ManualClocks::wall = 120; ManualClocks::cpu = 1020; ManualClocks::cycles += 2000;
      span.markStage(PrepareStage::ClearOutputs);
      ManualClocks::wall = 125; ManualClocks::cpu = 1025; ManualClocks::cycles += 3000;
      span.markStage(PrepareStage::ContextCopy);
      span.markCallbackStart();
      ManualClocks::wall = 126; ManualClocks::cpu = 1026; ManualClocks::cycles += 1000;
      span.markCallbackEnd();
      ManualClocks::wall = 130; ManualClocks::cpu = 1030; ManualClocks::cycles += 2000;
      span.finish(1024, false);
    }
    check(t.hostPrepareMs == 25.0, "substage case: hostPrepareMs is the aggregate span");
    check(t.prepareStageSumMs == 25.0,
          "prepareStageSumMs equals hostPrepareMs when all seven substages ran");
    check(t.stageRequestPrepMs == 3.0 && t.stageDecodeMs == 1.0 &&
              t.stagePendingParamsMs == 1.0 && t.stageApplyParamsMs == 3.0 &&
              t.stageContractChecksMs == 4.0 && t.stageClearOutputsMs == 8.0 &&
              t.stageContextCopyMs == 5.0,
          "each substage wall time lands in its own field (requestPrep and decode separate)");
    check(t.stageRequestPrepCpuMs == 3.0 && t.stageDecodeCpuMs == 1.0 &&
              t.stagePendingParamsCpuMs == 5.0 && t.stageContextCopyCpuMs == 5.0,
          "substage CPU-ms values are recorded per stage");
    check(t.stageRequestPrepCycles == 3000 && t.stageDecodeCycles == 500 &&
              t.stagePendingParamsCycles == 2500 && t.stageApplyParamsCycles == 100 &&
              t.stageContractChecksCycles == 4000 && t.stageClearOutputsCycles == 2000 &&
              t.stageContextCopyCycles == 3000,
          "substage cycle deltas are recorded as raw counts");
    check(t.hostPrepareCycles == 15100 && t.pluginCallbackCycles == 1000 &&
              t.hostCollectCycles == 2000 && t.instanceProcessCycles == 18100,
          "aggregate cycle spans partition the instance cycle total");
    check(t.cycleTimingSupported && t.detailedTimingsEnabled,
          "a working cycle clock with detailed opt-in is reported as enabled+supported");
    check(t.cycleReadOverheadNs == 1234.5,
          "the startup cycle-read overhead is carried through verbatim");
    check(t.pluginCallbackMs == 1.0 && t.instanceProcessMs == 30.0,
          "substages do not leak into the callback or the total");
  }

  {
    // 11. Wall and cycles stay distinct: a stage whose wall clock runs 12 ms
    // while the thread consumed almost no cycles (Case A shape: off-CPU) and
    // a stage with 1 ms wall but millions of cycles (Case B shape: executed
    // work) must both be reported faithfully, with no conversion between them.
    ManualClocks::reset(0.0, 0.0, 0);
    TimingClocks clocks = ManualClocks::timingClocks();
    ProcessTimings t{};
    {
      ProcessSpanRecorder span(&t, clocks);
      ManualClocks::wall = 1; ManualClocks::cycles = 10;
      span.markStage(PrepareStage::RequestPrep);
      ManualClocks::wall = 13; ManualClocks::cycles += 10;
      span.markStage(PrepareStage::Decode);
      ManualClocks::wall = 14; ManualClocks::cycles += 6000000;
      span.markStage(PrepareStage::PendingParams);
      span.markStage(PrepareStage::ApplyParams);
      span.markStage(PrepareStage::ContractChecks);
      span.markStage(PrepareStage::ClearOutputs);
      span.markStage(PrepareStage::ContextCopy);
      span.markCallbackStart();
      span.markCallbackEnd();
      span.finish(1024, false);
    }
    check(t.stageRequestPrepMs == 1.0 && t.stageRequestPrepCycles == 10,
          "request preparation is attributed separately from decoding");
    check(t.stageDecodeMs == 12.0 && t.stageDecodeCycles == 10 && t.stageDecodeCpuMs == 0.0,
          "Case A shape: high wall, negligible cycles, kept separate");
    check(t.stagePendingParamsMs == 1.0 && t.stagePendingParamsCycles == 6000000,
          "Case B shape: low wall, heavy cycles, kept separate");
  }

  {
    // 12. An unavailable cycle clock reports unsupported with every cycle
    // field left at the -1 sentinel; wall/cpu substages are unaffected and
    // still partition their aggregate.
    ManualClocks::reset(0.0, 0.0, 0);
    ManualClocks::cyclesAvailable = false;
    TimingClocks clocks = ManualClocks::timingClocks();
    ProcessTimings t{};
    {
      ProcessSpanRecorder span(&t, clocks);
      ManualClocks::wall = 4; ManualClocks::cpu = 2;
      span.markStage(PrepareStage::RequestPrep);
      ManualClocks::wall = 9; ManualClocks::cpu = 5;
      span.markStage(PrepareStage::Decode);
      span.markStage(PrepareStage::PendingParams);
      span.markStage(PrepareStage::ApplyParams);
      span.markStage(PrepareStage::ContractChecks);
      span.markStage(PrepareStage::ClearOutputs);
      span.markStage(PrepareStage::ContextCopy);
      span.markCallbackStart();
      ManualClocks::wall = 10; ManualClocks::cpu = 6;
      span.markCallbackEnd();
      ManualClocks::wall = 11; ManualClocks::cpu = 7;
      span.finish(1024, false);
    }
    check(!t.cycleTimingSupported, "an unavailable cycle clock is reported as unsupported");
    check(t.instanceProcessCycles == -1 && t.hostPrepareCycles == -1 &&
              t.pluginCallbackCycles == -1 && t.hostCollectCycles == -1 &&
              t.stageRequestPrepCycles == -1 && t.stageDecodeCycles == -1 &&
              t.stagePendingParamsCycles == -1,
          "unsupported cycle fields stay -1 (not measured), never zero");
    check(t.stageRequestPrepMs == 4.0 && t.stageDecodeMs == 5.0 &&
              t.hostPrepareMs == 9.0 && t.prepareStageSumMs == 9.0,
          "wall substages still partition hostPrepareMs without a cycle clock");
    check(t.cpuTimingSupported && t.stageRequestPrepCpuMs == 2.0 && t.stageDecodeCpuMs == 3.0,
          "CPU-ms substages are unaffected by the missing cycle clock");
  }

  {
    // 13. A cycle read failing MID-BLOCK (after two good reads) invalidates
    // the block's cycle fields entirely - no partial partition - while the
    // wall and CPU-ms evidence survives intact.
    ManualClocks::reset(0.0, 0.0, 0);
    ManualClocks::cyclesFailAfterCalls = 2;  // entry + RequestPrep reads succeed
    TimingClocks clocks = ManualClocks::timingClocks();
    ProcessTimings t{};
    {
      ProcessSpanRecorder span(&t, clocks);
      ManualClocks::wall = 3; ManualClocks::cpu = 1; ManualClocks::cycles = 300;
      span.markStage(PrepareStage::RequestPrep);
      ManualClocks::wall = 6; ManualClocks::cpu = 2; ManualClocks::cycles = 900;
      span.markStage(PrepareStage::Decode);
      span.markStage(PrepareStage::PendingParams);
      span.markStage(PrepareStage::ApplyParams);
      span.markStage(PrepareStage::ContractChecks);
      span.markStage(PrepareStage::ClearOutputs);
      span.markStage(PrepareStage::ContextCopy);
      span.markCallbackStart();
      ManualClocks::wall = 7; ManualClocks::cpu = 3;
      span.markCallbackEnd();
      ManualClocks::wall = 8; ManualClocks::cpu = 4;
      span.finish(1024, false);
    }
    check(!t.cycleTimingSupported, "a mid-block cycle-read failure marks cycles unsupported");
    check(t.stageRequestPrepCycles == -1 && t.stageDecodeCycles == -1 &&
              t.instanceProcessCycles == -1 && t.hostPrepareCycles == -1,
          "no partial cycle partition is reported after a failed read");
    check(t.stageRequestPrepMs == 3.0 && t.stageDecodeMs == 3.0 &&
              t.prepareStageSumMs == 6.0 && t.hostPrepareMs == 6.0,
          "wall evidence survives a cycle-clock failure");
  }

  {
    // 14. Substages marked but the callback never bracketed: like the
    // aggregates, the substage fields stay unmeasured instead of reporting a
    // partition of a span that was never closed.
    ManualClocks::reset(0.0, 0.0, 0);
    TimingClocks clocks = ManualClocks::timingClocks();
    ProcessTimings t{};
    {
      ProcessSpanRecorder span(&t, clocks);
      ManualClocks::wall = 5; ManualClocks::cpu = 2; ManualClocks::cycles = 700;
      span.markStage(PrepareStage::RequestPrep);
      span.finish(1024, false);
    }
    check(t.instanceProcessMs == 5.0, "the instance total is still reported");
    check(t.hostPrepareMs == -1 && t.stageRequestPrepMs == -1 && t.stageDecodeMs == -1 &&
              t.prepareStageSumMs == -1,
          "unbracketed substages stay unmeasured (-1)");
  }

  {
    // 15. The cycle-read overhead microbenchmark measures what a read costs
    // and reports unavailable as -1, never as a fabricated zero.
    CycleCostClocks::wall = 0;
    TimingClocks costClocks{};
    costClocks.wall = &CycleCostClocks::wallNow;
    costClocks.cycles = &CycleCostClocks::cyclesNow;
    const double overheadNs = measureCycleReadOverheadNs(1000, costClocks);
    check(overheadNs > 1500.0 && overheadNs < 2500.0,
          "overhead measurement: 1000 reads at 2 us each report ~2000 ns/read");
    ManualClocks::reset(0.0, 0.0, 0);
    ManualClocks::cyclesAvailable = false;
    const double unavailableNs = measureCycleReadOverheadNs(100, ManualClocks::timingClocks());
    check(unavailableNs == -1, "an unavailable cycle clock measures overhead as -1, not zero");
    std::printf("process-timings: cycle read overhead = %.1f ns%s\n", overheadNs,
                overheadNs < 0 ? " (unavailable)" : "");
  }

  {
    // 16. Detailed instrumentation DISABLED (the ordinary-processing
    // default): the host still calls every mark, but the recorder must not
    // read the cycle clock at all, must leave every substage/cycle field at
    // -1 with detailedTimingsEnabled false, and must keep the coarse
    // wall/CPU spans partitioning exactly as they did before this
    // instrumentation existed.
    ManualClocks::reset(0.0, 0.0, 0);
    TimingClocks clocks = ManualClocks::timingClocks();
    clocks.detailedEnabled = false;
    ProcessTimings t{};
    {
      ProcessSpanRecorder span(&t, clocks);
      ManualClocks::wall = 2; ManualClocks::cpu = 1; ManualClocks::cycles += 100;
      span.markStage(PrepareStage::RequestPrep);
      ManualClocks::wall = 3; ManualClocks::cpu = 2; ManualClocks::cycles += 100;
      span.markStage(PrepareStage::Decode);
      span.markStage(PrepareStage::PendingParams);
      span.markStage(PrepareStage::ApplyParams);
      span.markStage(PrepareStage::ContractChecks);
      span.markStage(PrepareStage::ClearOutputs);
      ManualClocks::wall = 8; ManualClocks::cpu = 6; ManualClocks::cycles += 100;
      span.markStage(PrepareStage::ContextCopy);
      span.markCallbackStart();
      ManualClocks::wall = 9; ManualClocks::cpu = 7; ManualClocks::cycles += 100;
      span.markCallbackEnd();
      ManualClocks::wall = 12; ManualClocks::cpu = 10; ManualClocks::cycles += 100;
      span.finish(1024, false);
    }
    check(!t.detailedTimingsEnabled, "disabled detailed instrumentation is reported as disabled");
    check(ManualClocks::cyclesCalls == 0,
          "disabled detailed instrumentation never reads the cycle clock");
    check(t.stageRequestPrepMs == -1 && t.stageDecodeMs == -1 && t.stageContextCopyMs == -1 &&
              t.prepareStageSumMs == -1,
          "disabled substages stay unmeasured (-1), never zero");
    check(t.instanceProcessCycles == -1 && t.hostPrepareCycles == -1 && !t.cycleTimingSupported,
          "disabled cycle spans stay unmeasured and unsupported-by-choice");
    check(t.hostPrepareMs == 8.0 && t.pluginCallbackMs == 1.0 && t.hostCollectMs == 3.0 &&
              t.instanceProcessMs == 12.0,
          "coarse wall spans still partition with detailed instrumentation off");
    check(t.cpuTimingSupported && t.hostPrepareCpuMs == 6.0 && t.instanceProcessCpuMs == 10.0,
          "coarse CPU-ms spans are still measured with detailed instrumentation off");
  }

  {
    // 17. A stage that does not apply (audio decode for an instrument) is
    // closed as not-applicable: its fields stay -1 on every clock (never an
    // invented zero), the NEXT stage partitions from the not-applicable
    // boundary rather than being charged for that interval, and the stage
    // sum excludes the not-applicable interval by exactly its length.
    ManualClocks::reset(0.0, 0.0, 0);
    TimingClocks clocks = ManualClocks::timingClocks();
    ProcessTimings t{};
    {
      ProcessSpanRecorder span(&t, clocks);
      ManualClocks::wall = 2; ManualClocks::cpu = 2; ManualClocks::cycles += 100;
      span.markStage(PrepareStage::RequestPrep);
      ManualClocks::wall = 5; ManualClocks::cpu = 5; ManualClocks::cycles += 900;
      span.markStageNotApplicable(PrepareStage::Decode);
      ManualClocks::wall = 6; ManualClocks::cpu = 6; ManualClocks::cycles += 50;
      span.markStage(PrepareStage::PendingParams);
      span.markStage(PrepareStage::ApplyParams);
      span.markStage(PrepareStage::ContractChecks);
      span.markStage(PrepareStage::ClearOutputs);
      ManualClocks::wall = 9; ManualClocks::cpu = 9; ManualClocks::cycles += 200;
      span.markStage(PrepareStage::ContextCopy);
      span.markCallbackStart();
      ManualClocks::wall = 10; ManualClocks::cpu = 10; ManualClocks::cycles += 10;
      span.markCallbackEnd();
      ManualClocks::wall = 11; ManualClocks::cpu = 11; ManualClocks::cycles += 10;
      span.finish(1024, true);
    }
    check(t.detailedTimingsEnabled && t.cycleTimingSupported,
          "not-applicable case ran with detailed instrumentation enabled");
    check(t.stageRequestPrepMs == 2.0 && t.stageRequestPrepCycles == 100,
          "request preparation is measured before the not-applicable interval");
    check(t.stageDecodeMs == -1 && t.stageDecodeCpuMs == -1 && t.stageDecodeCycles == -1,
          "not-applicable decode stays -1 on every clock, never an invented zero");
    check(t.stagePendingParamsMs == 1.0 && t.stagePendingParamsCycles == 50,
          "the next stage partitions from the not-applicable boundary, not from request prep");
    check(t.hostPrepareMs == 9.0 && t.prepareStageSumMs == 6.0,
          "stage sum excludes exactly the not-applicable interval (9 - 3 = 6)");
  }

  {
    // 18. The STARTUP cycle calibration is gated on the same opt-in as the
    // per-block measurements: disabled (ordinary helper startup) it must
    // issue zero cycle-clock reads and report -1 (not measured); enabled
    // (diagnostic helper startup) it measures exactly as before. Case 16
    // proves the disabled per-block path; cases 10/15 prove the enabled
    // per-block and overhead paths. This case covers the startup benchmark
    // itself, which used to run 1,001 reads on every helper start.
    ManualClocks::reset(0.0, 0.0, 0);
    TimingClocks clocks = ManualClocks::timingClocks();
    const double disabledNs = measureCycleReadOverheadIfEnabled(false, 100, clocks);
    check(disabledNs == -1 && ManualClocks::cyclesCalls == 0,
          "disabled startup calibration performs no cycle-clock reads and reports -1");
    check(detailedTimingsOptedIn("1") && !detailedTimingsOptedIn("0") &&
              !detailedTimingsOptedIn("") && !detailedTimingsOptedIn("true") &&
              !detailedTimingsOptedIn(nullptr),
          "only the exact spawn-env value '1' opts into detailed timings");
    CycleCostClocks::wall = 0;
    TimingClocks costClocks{};
    costClocks.wall = &CycleCostClocks::wallNow;
    costClocks.cycles = &CycleCostClocks::cyclesNow;
    const double enabledNs = measureCycleReadOverheadIfEnabled(true, 1000, costClocks);
    check(enabledNs > 1500.0 && enabledNs < 2500.0,
          "enabled startup calibration still measures the cycle-read cost");
  }

  if (failures == 0) {
    std::printf("process-timings: all checks passed\n");
    return 0;
  }
  std::printf("process-timings: %d check(s) FAILED\n", failures);
  return 1;
}
