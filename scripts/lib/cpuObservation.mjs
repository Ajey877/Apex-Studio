/**
 * Honest classification of helper-thread CPU time readings.
 *
 * The problem this exists to prevent: Windows reported `helper*CpuMs` as 0 for
 * sub-millisecond spans, and a zero reads as "this work cost no CPU". It did not
 * mean that. `GetThreadTimes` advances in whole clock steps, so a span shorter
 * than one step measures 0 while still having consumed CPU.
 *
 * Three states are kept strictly separate, because they license different claims:
 *
 *   clockUnavailable - the platform exposed no per-thread CPU clock at all.
 *                      Nothing is known about CPU time.
 *   noClockTick      - a clock existed but never advanced during the block. The
 *                      CPU time is below one observed step. This is UNKNOWN, not
 *                      zero, and must never be reported as zero CPU.
 *   positiveCpuDelta - the clock advanced and a real CPU delta was measured. Only
 *                      this state is evidence of CPU time.
 *
 * Two further limits are recorded alongside the counts rather than left to the
 * reader: these are the helper thread's own CPU time (a plug-in running its own
 * worker threads would account that CPU elsewhere), and nothing here may drive an
 * audio scheduling or production processing decision.
 *
 * `smallestObservedCpuClockStepMs` is the smallest advance actually measured at
 * helper startup. It is an observation of how the clock steps, NOT the clock's
 * exact resolution - nothing measures that - and must not be reported as one.
 */
export const CPU_OBSERVATION_INTERPRETATION =
  'A zero helper*CpuMs with a supported clock means the per-thread CPU clock did '
  + 'not advance during that block, so the CPU time is below one observed step. It '
  + 'does NOT mean no CPU was used, and the helper-versus-scheduling question '
  + 'stays unanswered. smallestObservedCpuClockStepMs is the smallest advance '
  + 'measured at helper startup, not the clock exact resolution.';

export const CPU_OBSERVATION_USAGE_LIMIT =
  'Helper-thread CPU only. Must not inform any audio scheduling or production '
  + 'processing decision.';

/** Classifies one block's CPU reading into exactly one of the three states. */
export function cpuReadingState(block) {
  const b = block ?? {};
  if (b.helperCpuTimingSupported === false) return 'clockUnavailable';
  // Not a number, or the recorder's own "not measured" sentinel: either way there
  // is no reading to interpret, and inventing one would be worse than saying so.
  if (typeof b.helperInstanceProcessCpuMs !== 'number' || b.helperInstanceProcessCpuMs < 0) {
    return 'cpuFieldNull';
  }
  if (b.helperInstanceProcessCpuMs > 0) return 'positiveCpuDelta';
  // A supported clock that reported exactly zero: the clock did not advance during
  // the span. Unknown CPU time, below one observed step - never "no CPU used".
  return 'noClockTick';
}

/**
 * The seven preparation substages partitioning `helperHostPrepareMs`, in
 * execution order, with the decompose-record field each one travels under.
 * Shared by the compact annotation formatter and the per-sequence maxima so
 * the two can never disagree about which field is which stage. requestPrep
 * (validation/event preparation) is first and distinct from decode (only
 * the base64 decode + allocation); a stage that does not apply to a block
 * (decode for instruments/flushes) travels as null/-1 and never wins a max.
 */
export const PREPARE_STAGE_FIELDS = [
  { key: 'requestPrep', ms: 'helperStageRequestPrepMs', cpuMs: 'helperStageRequestPrepCpuMs', cycles: 'helperStageRequestPrepCycles' },
  { key: 'decode', ms: 'helperStageDecodeMs', cpuMs: 'helperStageDecodeCpuMs', cycles: 'helperStageDecodeCycles' },
  { key: 'pendingParams', ms: 'helperStagePendingParamsMs', cpuMs: 'helperStagePendingParamsCpuMs', cycles: 'helperStagePendingParamsCycles' },
  { key: 'applyParams', ms: 'helperStageApplyParamsMs', cpuMs: 'helperStageApplyParamsCpuMs', cycles: 'helperStageApplyParamsCycles' },
  { key: 'contractChecks', ms: 'helperStageContractChecksMs', cpuMs: 'helperStageContractChecksCpuMs', cycles: 'helperStageContractChecksCycles' },
  { key: 'clearOutputs', ms: 'helperStageClearOutputsMs', cpuMs: 'helperStageClearOutputsCpuMs', cycles: 'helperStageClearOutputsCycles' },
  { key: 'contextCopy', ms: 'helperStageContextCopyMs', cpuMs: 'helperStageContextCopyCpuMs', cycles: 'helperStageContextCopyCycles' },
];

export const CYCLE_OBSERVATION_INTERPRETATION =
  'Raw QueryThreadCycleTime deltas for the helper thread only, reported as '
  + 'counts and never converted to milliseconds. High wall time with low cycle '
  + 'consumption is consistent with the thread being off-CPU (descheduled); '
  + 'high wall time with high cycle consumption is consistent with executed '
  + 'host work. Compare against the same block\'s wall spans; cycles alone '
  + 'say nothing about elapsed time.';

export const CYCLE_OBSERVATION_USAGE_LIMIT =
  'Diagnostic classification only. Must not by itself select a scheduling or '
  + 'processing change; pair with the substage wall/CPU-ms decomposition.';

/**
 * Classifies one block's raw cycle reading. Mirrors cpuReadingState's honesty
 * rules. Checked first: detailed instrumentation disabled for the block
 * (helperDetailedTimingsEnabled === false, the ordinary-processing default)
 * is its own state - the cycle clock was never consulted, so the block must
 * not be counted as clock-unavailable. Older helpers that never report the
 * flag keep the previous classification.
 */
export function cycleReadingState(block) {
  const b = block ?? {};
  if (b.helperDetailedTimingsEnabled === false) return 'detailedTimingsDisabled';
  if (b.helperCycleSupported === false) return 'cycleClockUnavailable';
  if (typeof b.helperInstanceProcessCycles !== 'number' || b.helperInstanceProcessCycles < 0) {
    return 'cycleFieldNull';
  }
  if (b.helperInstanceProcessCycles > 0) return 'positiveCycles';
  return 'zeroCycles';
}

/**
 * Summarises every block's raw cycle reading for one aggregate evidence record.
 * `cycleReadOverheadNs` is the startup microbenchmark value the helper
 * reported (one cycle-clock read, in ns): the instrumentation's own weight,
 * carried so the extra reads can be judged against the spans they measure.
 */
export function summarizeCycleObservations(blocks, options = {}) {
  const rows = Array.isArray(blocks) ? blocks.filter(Boolean) : [];
  const counts = {
    cycleClockUnavailable: 0, cycleFieldNull: 0, zeroCycles: 0, positiveCycles: 0,
    detailedTimingsDisabled: 0,
  };
  // Per-session proof of the opt-in: how many blocks actually ran with
  // detailed instrumentation enabled, disabled, or an older helper that
  // never reported the flag. A nightly diagnostic must show enabled ==
  // blocksExamined; an ordinary/five-run session must show disabled == all.
  let detailedTimingsEnabledBlocks = 0;
  let detailedTimingsDisabledBlocks = 0;
  let detailedTimingsUnknownBlocks = 0;
  let maxInstanceCycles = null;
  let maxHostPrepareCycles = null;
  let cycleReadOverheadNs = null;
  for (const block of rows) {
    counts[cycleReadingState(block)] += 1;
    if (block.helperDetailedTimingsEnabled === true) detailedTimingsEnabledBlocks += 1;
    else if (block.helperDetailedTimingsEnabled === false) detailedTimingsDisabledBlocks += 1;
    else detailedTimingsUnknownBlocks += 1;
    const inst = block.helperInstanceProcessCycles;
    if (typeof inst === 'number' && inst >= 0 && (maxInstanceCycles === null || inst > maxInstanceCycles)) {
      maxInstanceCycles = inst;
    }
    const prep = block.helperHostPrepareCycles;
    if (typeof prep === 'number' && prep >= 0 && (maxHostPrepareCycles === null || prep > maxHostPrepareCycles)) {
      maxHostPrepareCycles = prep;
    }
    if (cycleReadOverheadNs === null
      && typeof block.helperCycleReadOverheadNs === 'number' && block.helperCycleReadOverheadNs >= 0) {
      cycleReadOverheadNs = block.helperCycleReadOverheadNs;
    }
  }
  return {
    runsCounted: typeof options.runsCounted === 'number' ? options.runsCounted : null,
    blocksExamined: rows.length,
    detailedTimingsEnabledBlocks,
    detailedTimingsDisabledBlocks,
    detailedTimingsUnknownBlocks,
    ...counts,
    maxInstanceCycles,
    maxHostPrepareCycles,
    cycleReadOverheadNs,
    interpretation: CYCLE_OBSERVATION_INTERPRETATION,
    usageLimit: CYCLE_OBSERVATION_USAGE_LIMIT,
  };
}

/**
 * Per-sequence maxima of the seven preparation substages over every cold block
 * examined, restricted to the cold window (sequences 0..3 by default, the
 * window the miss classification uses). This is the distribution the
 * cold-start question is actually about: whether a substage's wall time
 * spikes at a particular early sequence, and whether its raw cycle count
 * spikes with it. Unmeasured values (null/-1) never win a maximum; a stage
 * nobody measured reports null, not zero.
 */
export function summarizeColdStageMaxima(blocks, options = {}) {
  const maxSequence = typeof options.maxSequence === 'number' ? options.maxSequence : 3;
  const rows = (Array.isArray(blocks) ? blocks : []).filter(block =>
    block && typeof block.sequence === 'number'
    && block.sequence >= 0 && block.sequence <= maxSequence);
  const bySequence = new Map();
  for (const block of rows) {
    let entry = bySequence.get(block.sequence);
    if (!entry) {
      entry = { seq: block.sequence };
      for (const stage of PREPARE_STAGE_FIELDS) {
        entry[`${stage.key}Ms`] = null;
        entry[`${stage.key}CpuMs`] = null;
        entry[`${stage.key}Cycles`] = null;
      }
      bySequence.set(block.sequence, entry);
    }
    for (const stage of PREPARE_STAGE_FIELDS) {
      for (const [suffix, field] of [['Ms', stage.ms], ['CpuMs', stage.cpuMs], ['Cycles', stage.cycles]]) {
        const value = block[field];
        const key = `${stage.key}${suffix}`;
        if (typeof value === 'number' && value >= 0 && (entry[key] === null || value > entry[key])) {
          entry[key] = value;
        }
      }
    }
  }
  return [...bySequence.values()].sort((a, b) => a.seq - b.seq);
}

/**
 * Summarises every block's CPU reading for one aggregate evidence record.
 * `blocks` are the cold-start block records; `options.runsCounted` is reported
 * back so the reader can see how much of the session this covers.
 */
export function summarizeCpuObservations(blocks, options = {}) {
  const rows = Array.isArray(blocks) ? blocks.filter(Boolean) : [];
  const counts = {
    clockUnavailable: 0, cpuFieldNull: 0, noClockTick: 0, positiveCpuDelta: 0,
  };
  let smallestStep = null;
  for (const block of rows) {
    counts[cpuReadingState(block)] += 1;
    const step = block.helperCpuClockObservedStepMs;
    if (typeof step === 'number' && step > 0 && (smallestStep === null || step < smallestStep)) {
      smallestStep = step;
    }
  }
  return {
    runsCounted: typeof options.runsCounted === 'number' ? options.runsCounted : null,
    blocksExamined: rows.length,
    ...counts,
    smallestObservedCpuClockStepMs: smallestStep,
    interpretation: CPU_OBSERVATION_INTERPRETATION,
    usageLimit: CPU_OBSERVATION_USAGE_LIMIT,
  };
}

/**
 * The repetitions that failed, taken from the compact verdict string rather than
 * from the verbose row list.
 *
 * The row list is halved to fit GitHub's annotation size cap. A failure list
 * computed from half of it reported one failing repetition for a diagnostic run
 * that had eight, because seven of them sat past the cut. The verdict string is a
 * string, so it is never halved, and its index order matches `rows`.
 */
export function failingRepetitionIndices(verdicts, rows) {
  const text = String(verdicts ?? '');
  const list = Array.isArray(rows) ? rows : [];
  const out = [];
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] !== 'F') continue;
    const row = list[i];
    // Fall back to the 1-based position when the row was dropped, so a failure is
    // still attributed to a repetition rather than disappearing.
    out.push(row && typeof row.r === 'number' ? row.r : i + 1);
  }
  return out;
}
