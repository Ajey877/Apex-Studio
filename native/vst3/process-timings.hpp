#pragma once

// Measurement-only timing for one Instance::process() call.
//
// TWO CLOCKS, ON PURPOSE
// Wall time alone cannot answer the question this investigation needs. A 13 ms
// host-preparation span does not prove the helper executed 13 ms of host code: it
// is equally consistent with the thread being descheduled by the operating system
// for most of it. So every span is measured twice:
//
//   *Ms     wall elapsed time, steady_clock. Includes OS descheduling.
//   *CpuMs  helper-thread CPU time. Excludes time the thread was not running.
//
// The difference between the two is wall time not accounted for by this thread's
// own CPU usage, which is the signature of contention rather than of expensive
// code. That distinction is the whole point: it separates "the host is doing
// something slow" from "the host was not scheduled".
//
// `*CpuMs` covers ONLY this thread. A plug-in that runs its own worker threads
// would have their CPU accounted elsewhere, and these numbers must not be read as
// the plug-in's total CPU cost.
//
// WHY THE HOST/PLUGIN SPLIT EXISTS
// The coarse span that existed before this file covered the whole of
// Instance::process(), which is host work - base64/PCM decode, parameter queues,
// output-buffer clearing, ProcessContext preparation, input-buffer setup, then
// output validation and PCM extraction - around exactly one call to
// processor->process(data). Reporting that total as plug-in time blames the plug-in
// for the host's own cost. The call is therefore partitioned into three
// non-overlapping spans, whose sum equals the total by construction:
//   hostPrepare    entry          -> just before processor->process(data)
//   pluginCallback just before    -> just after it returns
//   hostCollect    just after     -> method exit
// They must never be added to the total.
//
// A THIRD MEASUREMENT, ADDED FOR THE COLD-START QUESTION: raw per-thread CPU
// CYCLES (Windows QueryThreadCycleTime). The GetThreadTimes CPU clock above
// advances in whole ~15.625 ms steps on the CI runners, which is coarser than
// the spans being attributed, so wall-minus-CpuMs cannot separate "the thread
// executed expensive host code" from "the thread was descheduled" inside a
// 13 ms preparation span. Cycle deltas have no such step. They are reported as
// RAW CYCLES under *Cycles names and are NEVER converted to milliseconds: this
// file has no frequency constant and inventing one would manufacture a duration
// nobody measured. A stage with high wall time and low cycle delta is evidence
// consistent with the thread being off-CPU; high wall with high cycles is
// evidence consistent with executed work. Either reading covers this thread
// only, exactly like *CpuMs.
//
// HOST PREPARATION IS ALSO SPLIT: hostPrepareMs is partitioned into seven
// consecutive substages (request validation/event preparation, actual base64
// audio decode + input-buffer allocation, pending-parameter queueing,
// parameter application, restart/latency contract checks, output clearing,
// and ProcessContext/input copying), each measured on all three clocks. The
// substages sum to hostPrepareMs by construction and must never be added to
// it; `prepareStageSumMs` carries that sum so evidence can check the partition
// against the aggregate directly. A substage that does not apply to a block
// (audio decode for an instrument or a zero-frame flush) is reported as not
// applicable (-1 via markStageNotApplicable), never as a measured zero, and
// is excluded from that sum.
//
// DETAILED MEASUREMENT IS OPT-IN: the third clock (cycles) and the substage
// marks cost extra clock reads on every block, so they run only when the
// caller explicitly enables them (TimingClocks::detailedEnabled, set by the
// host from the per-request `detailedTimings` opt-in). Ordinary processing
// measures only the coarse wall/CPU spans that predate this instrumentation
// and costs nothing extra; `detailedTimingsEnabled` in every report says
// which mode produced it, so evidence can prove a diagnostic session really
// enabled the detail and an ordinary session really did not.
//
// Both clocks are monotonic. Wall uses steady_clock; CPU uses the OS per-thread
// CPU clock. Epoch stamps live only in host.cpp, where a value is compared with
// another process.
//
// Nothing here participates in a scheduling decision or can alter audio behaviour;
// it only fills in a struct that is copied into the response. An unsupported CPU
// clock reports -1 ("not measured"), never 0, because 0 ms of CPU would falsely
// claim the work was free.

#include <chrono>
#include <cstdint>
#include <cstring>
#include <ctime>

#if defined(_WIN32)
#include <windows.h>
#endif

struct ProcessTimings {
  // Wall elapsed time.
  double instanceProcessMs = -1;  // the entire Instance::process() call
  double hostPrepareMs = -1;      // host work before the plug-in callback
  double pluginCallbackMs = -1;   // exactly processor->process(data)
  double hostCollectMs = -1;      // host work after the callback returns
  // Helper-thread CPU time for the same four spans. -1 means not measured.
  double instanceProcessCpuMs = -1;
  double hostPrepareCpuMs = -1;
  double pluginCallbackCpuMs = -1;
  double hostCollectCpuMs = -1;
  // False when the platform exposed no per-thread CPU clock, so a reader can tell
  // "unsupported" apart from "measured as zero".
  bool cpuTimingSupported = false;
  // True only when the per-thread CPU clock was observed to ADVANCE during this
  // block's Instance::process() span. A false value with a supported clock means
  // the span was shorter than one clock step, NOT that no CPU was used: the true
  // CPU time is somewhere in [0, one clock step). Readers must never report this
  // as zero CPU.
  bool cpuClockTickObserved = false;
  // Smallest positive advance of the per-thread CPU clock measured by this helper
  // during its startup calibration, in ms, or -1 when no tick was observed. It is
  // a measured observation of the clock's stepping behaviour, reported so a zero
  // *CpuMs reading can be interpreted as "below one observed step" rather than as
  // zero CPU. It is NOT the clock's exact resolution - nothing here measures that
  // - and it must not be reported as one.
  double cpuClockObservedStepMs = -1;
  // Raw per-thread CPU CYCLES for the same four spans (Windows
  // QueryThreadCycleTime). Counts, not durations: never converted to ms and
  // never added to any *Ms field. -1 means the cycle clock was unavailable or
  // a read failed mid-block; `cycleTimingSupported` says which.
  int64_t instanceProcessCycles = -1;
  int64_t hostPrepareCycles = -1;
  int64_t pluginCallbackCycles = -1;
  int64_t hostCollectCycles = -1;
  bool cycleTimingSupported = false;
  // Whether this block was measured with detailed instrumentation enabled
  // (substage marks + cycle reads). False is the ordinary-processing default:
  // cycle/stage fields then stay -1 (unmeasured), which is distinct from
  // "clock unavailable" (enabled true with cycleTimingSupported false).
  bool detailedTimingsEnabled = false;
  // Seven consecutive substages partitioning hostPrepareMs, each on all three
  // clocks. Wall *Ms, thread-CPU *CpuMs, raw *Cycles. -1 means not measured
  // (detailed instrumentation disabled, stage not reached/applicable, or that
  // clock unavailable). The substages sum to hostPrepareMs when every
  // applicable stage was marked; they are never additional time.
  double stageRequestPrepMs = -1;     // entry: request validation + event preparation
  double stageDecodeMs = -1;          // base64 decode + input buffer alloc ONLY
  double stagePendingParamsMs = -1;   // saved-parameter queue construction
  double stageApplyParamsMs = -1;     // parameter application/validation
  double stageContractChecksMs = -1;  // restart-flag + ProcessData contract checks
  double stageClearOutputsMs = -1;    // output-buffer clearing
  double stageContextCopyMs = -1;     // ProcessContext setup + input-buffer copy
  double stageRequestPrepCpuMs = -1;
  double stageDecodeCpuMs = -1;
  double stagePendingParamsCpuMs = -1;
  double stageApplyParamsCpuMs = -1;
  double stageContractChecksCpuMs = -1;
  double stageClearOutputsCpuMs = -1;
  double stageContextCopyCpuMs = -1;
  int64_t stageRequestPrepCycles = -1;
  int64_t stageDecodeCycles = -1;
  int64_t stagePendingParamsCycles = -1;
  int64_t stageApplyParamsCycles = -1;
  int64_t stageContractChecksCycles = -1;
  int64_t stageClearOutputsCycles = -1;
  int64_t stageContextCopyCycles = -1;
  // Sum of the measured substage wall times (only stages that were marked),
  // carried so evidence can compare the partition against hostPrepareMs
  // directly instead of re-adding fields. -1 when the callback was never
  // bracketed, matching the other sub-spans.
  double prepareStageSumMs = -1;
  // Measured cost of ONE cycle-clock read, in nanoseconds, from the one-time
  // startup microbenchmark (see measureCycleReadOverheadNs). Reported so the
  // instrumentation's own weight is visible next to the spans it instruments;
  // -1 when the cycle clock is unavailable. It is an estimate of read cost,
  // not a span, and is never added to any total.
  double cycleReadOverheadNs = -1;
  int frames = -1;                // block size actually processed
  bool flush = false;             // zero-frame flush, excluded from audio stats
};

inline double monotonicMs() {
  return std::chrono::duration<double, std::milli>(
    std::chrono::steady_clock::now().time_since_epoch()).count();
}

// CPU time consumed by the CURRENT thread only, in milliseconds, or -1 when the
// platform provides no such clock.
inline double threadCpuMs() {
#if defined(_WIN32)
  FILETIME creation{};
  FILETIME exitTime{};
  FILETIME kernel{};
  FILETIME user{};
  if (!::GetThreadTimes(::GetCurrentThread(), &creation, &exitTime, &kernel, &user)) return -1;
  const auto fileTimeToMs = [](const FILETIME& value) {
    ULARGE_INTEGER ticks{};
    ticks.LowPart = value.dwLowDateTime;
    ticks.HighPart = value.dwHighDateTime;
    // FILETIME is in 100 ns units.
    return static_cast<double>(ticks.QuadPart) / 10000.0;
  };
  // Kernel plus user: both are this thread's own CPU consumption.
  return fileTimeToMs(kernel) + fileTimeToMs(user);
#elif defined(CLOCK_THREAD_CPUTIME_ID)
  struct timespec spec{};
  if (::clock_gettime(CLOCK_THREAD_CPUTIME_ID, &spec) != 0) return -1;
  return static_cast<double>(spec.tv_sec) * 1000.0 + static_cast<double>(spec.tv_nsec) / 1000000.0;
#else
  return -1;
#endif
}

// Raw per-thread CPU cycle count of the CURRENT thread, or false when the
// platform offers no cycle counter. Windows: QueryThreadCycleTime, which needs
// a handle with THREAD_QUERY_INFORMATION - OpenThread on the current thread
// supplies one (the pseudo-handle is the fallback). The count is opaque: its
// unit is processor cycles consumed by this thread, NOT time, and callers must
// not convert it. Other platforms report unavailable rather than substituting
// a nanosecond clock under a "cycles" name.
inline bool threadCycleCount(uint64_t& out) {
#if defined(_WIN32)
  static HANDLE threadHandle = []() {
    HANDLE opened = ::OpenThread(THREAD_QUERY_INFORMATION, FALSE, ::GetCurrentThreadId());
    return opened != nullptr ? opened : ::GetCurrentThread();
  }();
  ULONG64 cycles = 0;
  if (!::QueryThreadCycleTime(threadHandle, &cycles)) return false;
  out = static_cast<uint64_t>(cycles);
  return true;
#else
  (void)out;
  return false;
#endif
}

// Busy-waits until the current thread's CPU clock is observed to advance, and
// returns that advance in ms - the smallest step this process has actually seen.
// Returns -1 when the platform has no such clock or no tick arrived within the
// budget. Called once per helper at startup, off the audio path: the result is a
// measured observation used to interpret later zero readings. It does not measure
// the clock's exact resolution, and callers must not claim it does.
inline double measureCpuClockStepMs(double wallBudgetMs = 250.0) {
  const double startCpu = threadCpuMs();
  if (startCpu < 0) return -1;  // no per-thread CPU clock on this platform
  const double startWall = monotonicMs();
  double previous = startCpu;
  volatile unsigned long long sink = 0;  // keep the thread genuinely on-CPU
  while (monotonicMs() - startWall < wallBudgetMs) {
    sink += 1;
    const double now = threadCpuMs();
    if (now > previous) {
      const double step = now - previous;
      (void)sink;
      return step;
    }
    previous = now;
  }
  (void)sink;
  return -1;  // the clock never advanced inside the budget: unknown, not zero
}

// The clock sources, injectable so the unsupported/failing paths can be
// exercised directly. Production callers use the defaults; nothing else changes.
struct TimingClocks {
  double (*wall)() = &monotonicMs;
  double (*cpu)() = &threadCpuMs;
  // Raw thread-cycle source: fills `out` and returns true, or returns false for
  // unavailable/failed. A failed read anywhere in a block invalidates that
  // block's cycle fields (they stay -1); wall and CPU-ms spans are unaffected.
  bool (*cycles)(uint64_t& out) = &threadCycleCount;
  // Explicit opt-in for the detailed measurements (substage marks and every
  // cycle-clock read). Default false: a recorder constructed without it
  // measures only the coarse wall/CPU spans and never touches the cycle
  // clock, so ordinary audio processing pays nothing for diagnostics it did
  // not ask for. The production caller (host.cpp) sets this from the
  // per-request `detailedTimings` field, which the client sends only for
  // explicitly enabled diagnostic sessions; tests set it directly.
  bool detailedEnabled = false;
  // Measured once by the helper at startup, off the audio path, and passed in.
  // The recorder must never measure it itself: doing so would put a busy-wait
  // inside Instance::process(), which is the very path under measurement.
  double cpuStepMs = -1;
  // Measured the same way (startup microbenchmark), passed in for the same
  // reason. See measureCycleReadOverheadNs.
  double cycleReadOverheadNs = -1;
};

// Measures the wall cost of one cycle-clock read by issuing `iterations` reads
// back to back between two wall stamps, off the audio path at helper startup.
// Returns nanoseconds per read, or -1 when the cycle clock is unavailable
// (the first read already fails). This is the instrumentation's own weight,
// reported next to the spans so a reader can see that the extra clock reads
// cost orders of magnitude less than the millisecond spans under study.
inline double measureCycleReadOverheadNs(int iterations = 1000, TimingClocks clocks = {}) {
  if (!clocks.cycles) return -1;
  uint64_t sink = 0;
  if (!clocks.cycles(sink)) return -1;  // unavailable: no overhead to report
  if (iterations <= 0) iterations = 1;
  const double startMs = clocks.wall();
  for (int i = 0; i < iterations; ++i) {
    if (!clocks.cycles(sink)) return -1;
  }
  const double endMs = clocks.wall();
  (void)sink;
  return (endMs - startMs) * 1000000.0 / static_cast<double>(iterations);
}

// The detailed-instrumentation opt-in as spelled in the helper's spawn
// environment: exactly "1" enables, anything else (including unset) is off.
// The client sets this variable explicitly ('1'/'0') at spawn from the same
// flag that governs its per-request detailedTimings field, so helper
// startup never depends on ambient environment inheritance.
inline bool detailedTimingsOptedIn(const char* envValue) {
  return envValue != nullptr && std::strcmp(envValue, "1") == 0;
}

// The startup cycle-read calibration, gated on the same opt-in. When
// detailed instrumentation is disabled this returns -1 WITHOUT issuing a
// single cycle-clock read: ordinary helper startup must not pay for - or be
// measured by - a diagnostic benchmark it never asked for, and -1 is the
// "not measured" sentinel downstream (reported as null in evidence). When
// enabled it is exactly measureCycleReadOverheadNs.
inline double measureCycleReadOverheadIfEnabled(bool detailedEnabled, int iterations = 1000,
                                                  TimingClocks clocks = {}) {
  if (!detailedEnabled) return -1;
  return measureCycleReadOverheadNs(iterations, clocks);
}

// The seven consecutive host-preparation substages, in the order Instance::
// process() executes them. markStage() is called at the END of each one; the
// stage spans entry->RequestPrep->Decode->PendingParams->...->ContextCopy, so
// together they partition hostPrepareMs with no gaps and no overlaps.
// RequestPrep and Decode are deliberately separate intervals: RequestPrep is
// request validation and (for instruments) MIDI event preparation, Decode is
// only the base64 audio decode + input-buffer allocation call. Conflating
// them once made the first interval wear the second one's name.
enum class PrepareStage {
  RequestPrep = 0,   // request validation and event preparation
  Decode,            // base64 input decode and buffer allocation ONLY
  PendingParams,     // saved-parameter queue construction
  ApplyParams,       // parameter application and validation
  ContractChecks,    // restart-flag and ProcessData contract checks
  ClearOutputs,      // output-buffer clearing
  ContextCopy,       // ProcessContext construction and input-buffer copying
  Count,
};

// Records the wall/CPU clocks for the three aggregate sub-spans always, and
// - only when TimingClocks::detailedEnabled - the cycle clock plus the seven
// preparation substages. Constructed at method entry; markStage() closes each
// preparation substage; markStageNotApplicable() closes one that does not
// apply to this block; the two markCallback* calls bracket the plug-in
// callback; finish() writes the result.
//
// A null `out` is supported, so callers that do not want timings pass nullptr.
class ProcessSpanRecorder {
 public:
  explicit ProcessSpanRecorder(ProcessTimings* out, TimingClocks clocks = {})
      : out_(out), wall_(clocks.wall), cpu_(clocks.cpu), cycles_(clocks.cycles),
        detailedEnabled_(clocks.detailedEnabled),
        cpuStepMs_(clocks.cpuStepMs), cycleReadOverheadNs_(clocks.cycleReadOverheadNs),
        startMs_(clocks.wall()), startCpuMs_(clocks.cpu()) {
    startCyclesOk_ = readCycles(startCycles_);
    lastMs_ = startMs_;
    lastCpuMs_ = startCpuMs_;
    lastCycles_ = startCycles_;
    lastCyclesOk_ = startCyclesOk_;
    if (startCpuMs_ < 0) cpuFailed_ = true;
  }

  // Closes one preparation substage at the current instant. The stage's spans
  // run from the previous mark (method entry for the first stage) to here, on
  // all three clocks, and the boundary readings are reused as the next stage's
  // start - one read per mark, so the substages partition hostPrepareMs
  // exactly rather than approximately.
  void markStage(PrepareStage stage) {
    // Detailed instrumentation off: not one extra clock read. The coarse
    // spans are still bracketed by the constructor/markCallback*/finish
    // wall+CPU reads, exactly as before this instrumentation existed.
    if (!detailedEnabled_) return;
    const int index = static_cast<int>(stage);
    if (index < 0 || index >= static_cast<int>(PrepareStage::Count)) return;
    const Boundary now = readBoundary();
    stageMs_[index] = now.ms - lastMs_;
    stageCpuMs_[index] = (lastCpuMs_ >= 0 && now.cpuMs >= 0) ? now.cpuMs - lastCpuMs_ : -1;
    stageCycles_[index] = (lastCyclesOk_ && now.cyclesOk)
        ? static_cast<int64_t>(now.cycles - lastCycles_) : -1;
    stageSeen_[index] = true;
    lastMs_ = now.ms;
    lastCpuMs_ = now.cpuMs;
    lastCycles_ = now.cycles;
    lastCyclesOk_ = now.cyclesOk;
    lastWasStage_ = true;
  }

  // Closes a substage that does not APPLY to this block (audio decode for an
  // instrument or a zero-frame flush, say). The boundary still advances - one
  // read, reused as the next stage's start, so the following stage is not
  // charged for this interval - but no duration is recorded: the stage's
  // fields stay -1 (not applicable), never an invented zero-cost measurement,
  // and prepareStageSumMs excludes it. No-op, like markStage, when detailed
  // instrumentation is disabled.
  void markStageNotApplicable(PrepareStage stage) {
    if (!detailedEnabled_) return;
    const int index = static_cast<int>(stage);
    if (index < 0 || index >= static_cast<int>(PrepareStage::Count)) return;
    const Boundary now = readBoundary();
    lastMs_ = now.ms;
    lastCpuMs_ = now.cpuMs;
    lastCycles_ = now.cycles;
    lastCyclesOk_ = now.cyclesOk;
    lastWasStage_ = true;
  }

  // Called immediately before processor->process(data). Everything the host did
  // beforehand is therefore excluded from the callback span. When the last
  // substage was just marked, its boundary readings ARE the preparation end:
  // re-reading the clocks would only insert an unmeasured gap between the
  // substages and their aggregate.
  void markCallbackStart() {
    if (lastWasStage_) {
      prepareEndMs_ = lastMs_;
      prepareEndCpuMs_ = lastCpuMs_;
      prepareEndCycles_ = lastCycles_;
      prepareEndCyclesOk_ = lastCyclesOk_;
    } else {
      prepareEndMs_ = wall_();
      prepareEndCpuMs_ = cpu_();
      prepareEndCyclesOk_ = readCycles(prepareEndCycles_);
      if (prepareEndCpuMs_ < 0) cpuFailed_ = true;
    }
    callbackStarted_ = true;
    lastWasStage_ = false;
  }

  // Called immediately after processor->process(data) returns, before any host
  // output validation runs.
  void markCallbackEnd() {
    callbackEndMs_ = wall_();
    callbackEndCpuMs_ = cpu_();
    callbackEndCyclesOk_ = readCycles(callbackEndCycles_);
    if (callbackEndCpuMs_ < 0) cpuFailed_ = true;
  }

  void finish(int frames, bool flush) {
    if (!out_) return;
    const double endMs = wall_();
    const double endCpuMs = cpu_();
    uint64_t endCycles = 0;
    const bool endCyclesOk = readCycles(endCycles);
    if (endCpuMs < 0) cpuFailed_ = true;
    // Any -1 CPU read (entry, a stage boundary, either callback mark, or here)
    // means the CPU clock could not answer for this block. Report that
    // honestly instead of writing zeros that would read as free work.
    const bool cpuOk = !cpuFailed_;
    // Likewise a single failed cycle read invalidates the block's cycle
    // fields: a partial cycle partition would invite exactly the kind of
    // summed-and-converted arithmetic this measurement exists to prevent.
    // With detailed instrumentation disabled no cycle read was attempted, so
    // cycles are unsupported-by-choice here; detailedTimingsEnabled (written
    // below, on every block) is what tells "off" from "clock failed".
    const bool cyclesOk = detailedEnabled_ && !cyclesFailed_;
    out_->cpuTimingSupported = cpuOk;
    out_->cycleTimingSupported = cyclesOk;
    out_->detailedTimingsEnabled = detailedEnabled_;
    out_->cycleReadOverheadNs = cycleReadOverheadNs_;
    // Without both marks the callback was never bracketed - an early throw, say -
    // and inventing spans would be worse than reporting none.
    if (callbackStarted_) {
      out_->hostPrepareMs = prepareEndMs_ - startMs_;
      out_->pluginCallbackMs = callbackEndMs_ - prepareEndMs_;
      out_->hostCollectMs = endMs - callbackEndMs_;
      if (cpuOk) {
        out_->hostPrepareCpuMs = prepareEndCpuMs_ - startCpuMs_;
        out_->pluginCallbackCpuMs = callbackEndCpuMs_ - prepareEndCpuMs_;
        out_->hostCollectCpuMs = endCpuMs - callbackEndCpuMs_;
      }
      if (cyclesOk) {
        out_->hostPrepareCycles = cycleDelta(startCycles_, prepareEndCycles_);
        out_->pluginCallbackCycles = cycleDelta(prepareEndCycles_, callbackEndCycles_);
        out_->hostCollectCycles = cycleDelta(callbackEndCycles_, endCycles);
      }
      // Substages: written only for stages the host actually marked, and only
      // when the aggregate they partition was bracketed. Their wall sum is
      // carried separately so evidence compares partition vs aggregate
      // directly (prepareStageSumMs == hostPrepareMs when every applicable
      // stage ran; not-applicable stages are excluded from both their fields
      // and the sum). With detailed instrumentation disabled no stage was
      // marked, so every stage field and the sum stay -1.
      double stageSumMs = 0;
      bool anyStage = false;
      for (int i = 0; i < static_cast<int>(PrepareStage::Count); ++i) {
        if (!stageSeen_[i]) continue;
        anyStage = true;
        stageSumMs += stageMs_[i];
        setStageWall(*out_, i, stageMs_[i]);
        if (cpuOk) setStageCpu(*out_, i, stageCpuMs_[i]);
        if (cyclesOk) setStageCycles(*out_, i, stageCycles_[i]);
      }
      if (anyStage) out_->prepareStageSumMs = stageSumMs;
    }
    out_->instanceProcessMs = endMs - startMs_;
    if (cpuOk) {
      const double cpuDelta = endCpuMs - startCpuMs_;
      out_->instanceProcessCpuMs = cpuDelta;
      // Distinguish the three cases a reader needs: no clock at all
      // (cpuTimingSupported false), a positive delta, and a supported clock that
      // never ticked during the span. Only the second is evidence of measured CPU.
      out_->cpuClockTickObserved = cpuDelta > 0;
      out_->cpuClockObservedStepMs = cpuStepMs_;
    }
    if (cyclesOk) out_->instanceProcessCycles = cycleDelta(startCycles_, endCycles);
    out_->frames = frames;
    // A zero-frame flush is not an audio block: folding it into per-block
    // statistics would drag the callback median towards zero and hide real cost.
    out_->flush = flush || frames == 0;
  }

 private:
  struct Boundary {
    double ms = -1;
    double cpuMs = -1;
    uint64_t cycles = 0;
    bool cyclesOk = false;
  };

  // One read of every enabled clock. Only called on the detailed path
  // (markStage/markStageNotApplicable check first); a -1 CPU read anywhere
  // marks the block's CPU fields unsupported, as before.
  Boundary readBoundary() {
    Boundary now;
    now.ms = wall_();
    now.cpuMs = cpu_();
    now.cyclesOk = readCycles(now.cycles);
    if (now.cpuMs < 0) cpuFailed_ = true;
    return now;
  }

  bool readCycles(uint64_t& out) {
    // Detailed instrumentation off: the cycle clock is never touched, so
    // ordinary processing pays no cycle-read cost at all. This is not a
    // failure - finish() reports cycles unsupported because detailed
    // measurement was off (detailedTimingsEnabled distinguishes the two).
    if (!detailedEnabled_) { out = 0; return false; }
    uint64_t value = 0;
    const bool ok = cycles_ != nullptr && cycles_(value);
    if (!ok) cyclesFailed_ = true;
    out = value;
    return ok;
  }

  static int64_t cycleDelta(uint64_t from, uint64_t to) {
    // Unsigned wraparound subtraction is well-defined; a block's delta is far
    // below 2^63 cycles, so the cast cannot overflow in practice.
    return static_cast<int64_t>(to - from);
  }

  static void setStageWall(ProcessTimings& t, int index, double value) {
    switch (index) {
      case 0: t.stageRequestPrepMs = value; break;
      case 1: t.stageDecodeMs = value; break;
      case 2: t.stagePendingParamsMs = value; break;
      case 3: t.stageApplyParamsMs = value; break;
      case 4: t.stageContractChecksMs = value; break;
      case 5: t.stageClearOutputsMs = value; break;
      default: t.stageContextCopyMs = value; break;
    }
  }

  static void setStageCpu(ProcessTimings& t, int index, double value) {
    switch (index) {
      case 0: t.stageRequestPrepCpuMs = value; break;
      case 1: t.stageDecodeCpuMs = value; break;
      case 2: t.stagePendingParamsCpuMs = value; break;
      case 3: t.stageApplyParamsCpuMs = value; break;
      case 4: t.stageContractChecksCpuMs = value; break;
      case 5: t.stageClearOutputsCpuMs = value; break;
      default: t.stageContextCopyCpuMs = value; break;
    }
  }

  static void setStageCycles(ProcessTimings& t, int index, int64_t value) {
    switch (index) {
      case 0: t.stageRequestPrepCycles = value; break;
      case 1: t.stageDecodeCycles = value; break;
      case 2: t.stagePendingParamsCycles = value; break;
      case 3: t.stageApplyParamsCycles = value; break;
      case 4: t.stageContractChecksCycles = value; break;
      case 5: t.stageClearOutputsCycles = value; break;
      default: t.stageContextCopyCycles = value; break;
    }
  }

  ProcessTimings* out_;
  double (*wall_)();
  double (*cpu_)();
  bool (*cycles_)(uint64_t& out);
  bool detailedEnabled_;
  double cpuStepMs_;
  double cycleReadOverheadNs_;
  double startMs_;
  double startCpuMs_;
  uint64_t startCycles_ = 0;
  bool startCyclesOk_ = false;
  // Most recent mark boundary (entry, or the last markStage).
  double lastMs_ = -1;
  double lastCpuMs_ = -1;
  uint64_t lastCycles_ = 0;
  bool lastCyclesOk_ = false;
  bool lastWasStage_ = false;
  double prepareEndMs_ = -1;
  double prepareEndCpuMs_ = -1;
  uint64_t prepareEndCycles_ = 0;
  bool prepareEndCyclesOk_ = false;
  double callbackEndMs_ = -1;
  double callbackEndCpuMs_ = -1;
  uint64_t callbackEndCycles_ = 0;
  bool callbackEndCyclesOk_ = false;
  bool callbackStarted_ = false;
  bool cpuFailed_ = false;
  bool cyclesFailed_ = false;
  double stageMs_[static_cast<int>(PrepareStage::Count)] = {};
  double stageCpuMs_[static_cast<int>(PrepareStage::Count)] = {};
  int64_t stageCycles_[static_cast<int>(PrepareStage::Count)] = {};
  bool stageSeen_[static_cast<int>(PrepareStage::Count)] = {};
};
