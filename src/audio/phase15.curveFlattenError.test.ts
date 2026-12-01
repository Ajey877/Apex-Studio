/**
 * Phase 15 review correction — the error bound on long tensioned segments.
 *
 * ## The defect this file locks down
 *
 * `interpolateCurve` eases a segment with `curvedT = u^(1 + 2|tension|)`, which one
 * linear ramp cannot express, so `AutomationScheduler` flattens each tensioned
 * segment into equal linear sub-ramps. That subdivision used to be chosen purely
 * from a duration constant (`CURVE_FLATTEN_SECONDS = 0.005`) clamped to 512
 * divisions. The two do not compose: an 8 s segment hit the cap and received
 * ~15.6 ms sub-ramps, and an 8-bar segment at a slow tempo was far worse — while the
 * documentation still claimed a "≤ 5 ms" maximum. The claim was simply false, and
 * nothing tested it.
 *
 * ## What replaces it
 *
 * Subdivision is now the larger of two demands (`flattenDivisionCount`):
 *
 *   - a duration *target* (`CURVE_FLATTEN_SECONDS`), which keeps the common case
 *     dense enough that no audible stepping survives;
 *   - a value *error budget* (`MAX_FLATTEN_ERROR`), obtained by inverting a
 *     closed-form bound on the chord error of `u^p` (`maxFlattenErrorFor`).
 *
 * The consequence worth stating plainly: the sub-ramp *interval* is not constant.
 * It is `CURVE_FLATTEN_SECONDS` or better for any segment up to
 * `MAX_FLATTEN_DIVISIONS * CURVE_FLATTEN_SECONDS` (10.24 s) and grows beyond that
 * because the event count is capped. The *value* error stays inside the budget at
 * every length, because the error depends on the number of subdivisions, not on the
 * segment's duration. Both halves of that statement are asserted below.
 *
 * The measurements are taken against `interpolateCurve` — the shared authority for
 * live playback, offline render and editing — by evaluating the recorded AudioParam
 * envelope at a dense grid of instants. Nothing here compares event lists; live and
 * offline are compared by evaluated value.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  AutomationScheduler,
  CURVE_FLATTEN_SECONDS,
  MAX_FLATTEN_DIVISIONS,
  MAX_FLATTEN_ERROR,
  errorDrivenDivisions,
  flattenDivisionCount,
  maxFlattenErrorFor,
  maxFlattenIntervalSeconds,
  type AutomationParamBinding,
  type AutomationScheduleWindow,
} from './automation/AutomationScheduler';
import { interpolateCurve, type AutomationPointLike } from './automation/curve';

// --- Helpers -----------------------------------------------------------------

/** Records the envelope exactly as an `AudioParam` evaluates it. */
class RecordingParam {
  value = 0;
  readonly events: Array<{ kind: 'set' | 'ramp'; value: number; time: number }> = [];

  setValueAtTime(value: number, time: number): void {
    this.events.push({ kind: 'set', value, time });
  }
  linearRampToValueAtTime(value: number, time: number): void {
    this.events.push({ kind: 'ramp', value, time });
  }
  cancelScheduledValues(time: number): void {
    for (let index = this.events.length - 1; index >= 0; index -= 1) {
      if (this.events[index]!.time >= time) this.events.splice(index, 1);
    }
  }
  /** Value the param holds at `time`: pins hold, ramps interpolate. */
  valueAt(time: number): number {
    const sorted = [...this.events].sort((left, right) => left.time - right.time);
    let held = 0;
    let priorTime = 0;
    for (const event of sorted) {
      if (event.kind === 'set') {
        if (event.time > time + 1e-12) break;
        held = event.value;
        priorTime = event.time;
        continue;
      }
      if (event.time <= time + 1e-12) {
        held = event.value;
        priorTime = event.time;
        continue;
      }
      const span = event.time - priorTime;
      const progress = span > 0 ? Math.min(1, Math.max(0, (time - priorTime) / span)) : 1;
      held += (event.value - held) * progress;
      break;
    }
    return held;
  }
}

const asParam = (param: RecordingParam): AudioParam => param as unknown as AudioParam;

const binding = (param: RecordingParam): AutomationParamBinding => ({
  param: asParam(param),
  toParamValue: (normalized: number) => normalized,
});

const target = { type: 'master_vol' as const, targetId: 0 };

/** Four bars at 120 BPM in 4/4: 16 steps per bar, 0.125 s per step. */
const STEP_SECONDS = 0.125;
const STEPS_PER_BAR = 16;
const secondsPerBar = (bpm: number): number => 240 / bpm;
const stepsForBars = (bars: number): number => bars * STEPS_PER_BAR;

/** A tensioned lane from (0, 0) to (bars, 1), sampled at the audio resolution. */
const makeTensionedClip = (
  bars: number,
  tension: number,
  points: AutomationPointLike[] = [{ x: 0, y: 0, tension }, { x: 1, y: 1 }],
): AutomationScheduleWindow => ({
  clipId: `curve-${bars}-${tension}`,
  target,
  points,
  clipStartStep: 0,
  clipLengthSteps: stepsForBars(bars),
});

/**
 * Schedules `clip` over the whole timeline at `bpm` and returns the recorded param
 * plus the lane's span in seconds.
 */
const scheduleWholeLane = (
  clip: AutomationScheduleWindow,
  bpm: number,
): { param: RecordingParam; laneSeconds: number } => {
  const scheduler = new AutomationScheduler();
  const param = new RecordingParam();
  scheduler.bind(target, [binding(param)]);
  const secondsPerStep = secondsPerBar(bpm) / STEPS_PER_BAR;
  scheduler.scheduleOfflineTimeline(0, 0, secondsPerStep, clip.clipLengthSteps, [clip]);
  return { param, laneSeconds: clip.clipLengthSteps * secondsPerStep };
};

/** Max |scheduled - interpolateCurve| across the lane, as a fraction of its value span. */
const measuredError = (
  param: RecordingParam,
  clip: AutomationScheduleWindow,
  laneSeconds: number,
  samples = 4000,
): { maxError: number; atSeconds: number } => {
  const points = clip.points as AutomationPointLike[];
  let maxError = 0;
  let atSeconds = 0;
  for (let index = 0; index <= samples; index += 1) {
    const ratio = index / samples;
    const seconds = ratio * laneSeconds;
    const expected = interpolateCurve(points, ratio);
    const actual = param.valueAt(seconds);
    const error = Math.abs(actual - expected);
    if (error > maxError) {
      maxError = error;
      atSeconds = seconds;
    }
  }
  return { maxError, atSeconds };
};

/** The largest gap between consecutive scheduled instants inside the lane. */
const maxInterval = (param: RecordingParam): number => {
  const times = [...new Set(param.events.map(event => event.time))].sort((left, right) => left - right);
  let largest = 0;
  for (let index = 1; index < times.length; index += 1) {
    largest = Math.max(largest, times[index]! - times[index - 1]!);
  }
  return largest;
};

// --- The bound itself --------------------------------------------------------

describe('Phase 15 correction: the flatten error bound is real and tight', () => {
  it('never overestimates the error the scheduler actually produces', () => {
    // Sweep the whole supported tension range, both signs, and check the recorded
    // envelope against `maxFlattenErrorFor` — the number the scheduler targets.
    for (const sign of [1, -1]) {
      for (let step = 1; step <= 100; step += 1) {
        const tension = sign * (step / 100);
        const clip = makeTensionedClip(4, tension);
        const { param, laneSeconds } = scheduleWholeLane(clip, 120);
        const divisions = flattenDivisionCount(laneSeconds, tension);
        const bound = maxFlattenErrorFor(divisions, tension);
        const { maxError } = measuredError(param, clip, laneSeconds, 1500);
        // The bound is deliberately tight (it is the inversion of the same
        // sagitta/lead-in terms), so allow a relative rounding margin rather than
        // sitting exactly on the edge.
        assert.ok(
          maxError <= bound * 1.001 + 1e-12,
          `tension ${tension}: measured ${maxError} exceeds the bound ${bound}`,
        );
        assert.ok(
          maxError <= MAX_FLATTEN_ERROR,
          `tension ${tension}: measured ${maxError} exceeds the budget ${MAX_FLATTEN_ERROR}`,
        );
      }
    }
  });

  it('is derived from the tension, not from a guessed constant', () => {
    // Zero tension is exactly linear: one ramp is both sufficient and cheapest.
    assert.equal(errorDrivenDivisions(0), 1);
    // A stronger ease needs more subdivisions, and every non-zero tension needs
    // more than one.
    assert.ok(errorDrivenDivisions(1) > errorDrivenDivisions(0.5));
    assert.ok(errorDrivenDivisions(0.5) > 1);
    // Negative tension mirrors positive (same |exponent|).
    assert.equal(errorDrivenDivisions(-0.75), errorDrivenDivisions(0.75));
    // The inversion really lands on or above the budget: one subdivision fewer
    // must exceed it, which is what makes the count minimal rather than arbitrary.
    for (const tension of [0.05, 0.1, 0.25, 0.5, 0.75, 1]) {
      const needed = errorDrivenDivisions(tension);
      assert.ok(maxFlattenErrorFor(needed, tension) <= MAX_FLATTEN_ERROR, `tension ${tension} fits the budget`);
      if (needed > 1) {
        assert.ok(
          maxFlattenErrorFor(needed - 1, tension) > MAX_FLATTEN_ERROR,
          `tension ${tension}: ${needed} divisions is the minimum that fits`,
        );
      }
    }
  });

  it('guards the cap and the interval helper', () => {
    // The budget never asks for more than the cap, so the cap is purely an
    // event-count guard and never the reason a curve is inaccurate.
    for (const tension of [0.05, 0.5, 1]) {
      assert.ok(errorDrivenDivisions(tension) < MAX_FLATTEN_DIVISIONS);
    }
    // Degenerate input must not produce a nonsensical count.
    assert.equal(flattenDivisionCount(0, 1), 1);
    assert.equal(flattenDivisionCount(-5, 1), 1);
    assert.equal(flattenDivisionCount(Number.NaN, 1), 1);
    assert.equal(flattenDivisionCount(1, Number.NaN), Math.ceil(1 / CURVE_FLATTEN_SECONDS));
    // The cap binds on a very long segment.
    assert.equal(flattenDivisionCount(600, 1), MAX_FLATTEN_DIVISIONS);
    assert.equal(maxFlattenIntervalSeconds(600, MAX_FLATTEN_DIVISIONS), 600 / MAX_FLATTEN_DIVISIONS);
    assert.equal(maxFlattenIntervalSeconds(0, 0), 0);
  });
});

// --- 4-bar and 8-bar curves --------------------------------------------------

describe('Phase 15 correction: 4-bar and 8-bar tensioned curves', () => {
  for (const bars of [4, 8]) {
    for (const bpm of [120, 90, 60]) {
      it(`keeps a ${bars}-bar tensioned curve within the budget at ${bpm} BPM`, () => {
        const clip = makeTensionedClip(bars, 0.85);
        const { param, laneSeconds } = scheduleWholeLane(clip, bpm);
        const { maxError } = measuredError(param, clip, laneSeconds);
        assert.ok(
          maxError <= MAX_FLATTEN_ERROR,
          `${bars} bars @ ${bpm} BPM (${laneSeconds.toFixed(2)} s): error ${maxError} exceeds ${MAX_FLATTEN_ERROR}`,
        );

        // The curve is genuinely eased, i.e. this is not a straight line passing
        // the tolerance by accident: at the midpoint the eased value is far from
        // the chord, and the schedule must follow it.
        const midpointRatio = 0.5;
        const eased = interpolateCurve(clip.points as AutomationPointLike[], midpointRatio);
        assert.ok(Math.abs(eased - 0.5) > 0.05, `the fixture really is eased at the midpoint (${eased})`);
        assert.ok(
          Math.abs(param.valueAt(laneSeconds * midpointRatio) - eased) < MAX_FLATTEN_ERROR,
          'the schedule follows the easing, not the chord',
        );

        // Event count stays reasonable: one sub-ramp per division, plus anchors.
        const divisions = flattenDivisionCount(laneSeconds, 0.85);
        assert.ok(
          param.events.length <= divisions + 8,
          `${param.events.length} events for ${divisions} divisions`,
        );
      });
    }
  }
});

// --- Long segments across supported tempos -----------------------------------

describe('Phase 15 correction: sub-ramp interval across supported tempos', () => {
  // The engine clamps tempo to 20..300 BPM; the slow end is where long segments
  // appear, so it is what the interval claim must survive.
  const tempos = [20, 40, 60, 90, 120, 200, 300];

  it('holds the duration target for every segment it can, and states the growth otherwise', () => {
    for (const bars of [4, 8]) {
      for (const bpm of tempos) {
        const laneSeconds = bars * secondsPerBar(bpm);
        const divisions = flattenDivisionCount(laneSeconds, 1);
        const interval = maxFlattenIntervalSeconds(laneSeconds, divisions);

        if (laneSeconds <= MAX_FLATTEN_DIVISIONS * CURVE_FLATTEN_SECONDS) {
          assert.ok(
            interval <= CURVE_FLATTEN_SECONDS + 1e-12,
            `${bars} bars @ ${bpm} BPM: interval ${interval * 1000} ms must be within the 5 ms target`,
          );
        } else {
          // Capped: the interval is longer than the target *by design*, and the
          // value error is what still has to hold. Assert that, so the documented
          // "no 5 ms guarantee beyond 10.24 s" is a tested statement.
          assert.ok(interval > CURVE_FLATTEN_SECONDS, `${bars} bars @ ${bpm} BPM: expected a capped interval`);
          assert.equal(divisions, MAX_FLATTEN_DIVISIONS);
          assert.ok(
            maxFlattenErrorFor(divisions, 1) <= MAX_FLATTEN_ERROR,
            `${bars} bars @ ${bpm} BPM: the value budget must still hold when the cap binds`,
          );
        }
      }
    }
  });

  it('measures a real sub-ramp interval no larger than the documented value', () => {
    for (const bpm of tempos) {
      const clip = makeTensionedClip(8, 0.6);
      const { param, laneSeconds } = scheduleWholeLane(clip, bpm);
      const documentedInterval = maxFlattenIntervalSeconds(laneSeconds, flattenDivisionCount(laneSeconds, 0.6));
      const observed = maxInterval(param);
      // Equal-length divisions: the observed gap is the documented interval, up to
      // floating-point time arithmetic and the extra anchors at the lane's ends.
      assert.ok(
        observed <= documentedInterval + 1e-9,
        `8 bars @ ${bpm} BPM: observed ${observed * 1000} ms exceeds the documented ${documentedInterval * 1000} ms`,
      );
    }
  });

  it('keeps a long segment accurate at the slowest supported tempo', () => {
    // 20 BPM, 8 bars: a 96 s segment, the worst case the engine can produce. The
    // interval is well above 5 ms here, so only the value budget is claimable.
    const clip = makeTensionedClip(8, 1);
    const { param, laneSeconds } = scheduleWholeLane(clip, 20);
    assert.ok(laneSeconds >= 90, `expected a very long segment, got ${laneSeconds} s`);
    const { maxError } = measuredError(param, clip, laneSeconds);
    assert.ok(
      maxError <= MAX_FLATTEN_ERROR,
      `96 s segment: error ${maxError} exceeds ${MAX_FLATTEN_ERROR}`,
    );
    assert.ok(maxInterval(param) > CURVE_FLATTEN_SECONDS, 'the cap really does bind here');
  });
});

// --- Live step windows vs the offline timeline -------------------------------

describe('Phase 15 correction: live step windows match the offline timeline', () => {
  /**
   * Schedules a lane one step at a time, the way live playback does, and returns
   * the recorded envelope.
   */
  const scheduleLiveSteps = (clip: AutomationScheduleWindow, bpm: number): RecordingParam => {
    const scheduler = new AutomationScheduler();
    const param = new RecordingParam();
    scheduler.bind(target, [binding(param)]);
    const secondsPerStep = secondsPerBar(bpm) / STEPS_PER_BAR;
    for (let step = 0; step < clip.clipLengthSteps; step += 1) {
      scheduler.scheduleWindow({
        anchorAudioTime: step * secondsPerStep,
        anchorStep: step,
        secondsPerStep,
        windowSteps: 1,
        clips: [clip],
      });
    }
    return param;
  };

  for (const bpm of [120, 60]) {
    it(`produces the same curve live and offline for a long tensioned lane at ${bpm} BPM`, () => {
      const clip = makeTensionedClip(8, 0.85);
      const { param: offline, laneSeconds } = scheduleWholeLane(clip, bpm);
      const live = scheduleLiveSteps(clip, bpm);

      // Compared by evaluated value, never by event count: a live window is
      // allowed to emit a different number of events as long as the envelope it
      // produces is the same curve.
      const points = clip.points as AutomationPointLike[];
      let largest = 0;
      let atSeconds = 0;
      for (let index = 0; index <= 4000; index += 1) {
        const ratio = index / 4000;
        const seconds = ratio * laneSeconds;
        const difference = Math.abs(live.valueAt(seconds) - offline.valueAt(seconds));
        if (difference > largest) {
          largest = difference;
          atSeconds = seconds;
        }
        // And both must be on the shared curve, not merely equal to each other.
        assert.ok(
          Math.abs(live.valueAt(seconds) - interpolateCurve(points, ratio)) <= MAX_FLATTEN_ERROR,
          `live value at ${seconds}s deviates from the curve`,
        );
      }
      assert.ok(
        largest <= MAX_FLATTEN_ERROR,
        `live vs offline differ by ${largest} at ${atSeconds}s`,
      );
    });
  }

  it('does not accumulate error across step windows', () => {
    // A step-at-a-time schedule restarts at every window edge. If the sub-ramp
    // origin drifted, the error would grow towards the end of a long lane; this
    // asserts the late part of the lane is as accurate as the early part.
    const clip = makeTensionedClip(8, 0.9);
    const live = scheduleLiveSteps(clip, 120);
    const laneSeconds = clip.clipLengthSteps * STEP_SECONDS;
    const points = clip.points as AutomationPointLike[];

    const errorIn = (fromRatio: number, toRatio: number): number => {
      let worst = 0;
      for (let index = 0; index <= 800; index += 1) {
        const ratio = fromRatio + ((toRatio - fromRatio) * index) / 800;
        worst = Math.max(worst, Math.abs(live.valueAt(ratio * laneSeconds) - interpolateCurve(points, ratio)));
      }
      return worst;
    };

    const early = errorIn(0.05, 0.2);
    const late = errorIn(0.8, 0.95);
    assert.ok(late <= MAX_FLATTEN_ERROR, `late-lane error ${late} exceeds the budget`);
    assert.ok(
      late <= Math.max(early * 5, MAX_FLATTEN_ERROR),
      `error must not drift across windows (early ${early}, late ${late})`,
    );
  });
});
