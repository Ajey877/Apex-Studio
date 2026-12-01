import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  AutomationScheduler,
  CURVE_FLATTEN_SECONDS,
  flattenDivisionCount,
  maxFlattenIntervalSeconds,
  type AutomationScheduleWindow,
} from './AutomationScheduler';

/**
 * Records AudioParam automation the way a real AudioParam evaluates it: a list of
 * timed events plus a `valueAt(time)` evaluator, so tests can assert the audio-time
 * *envelope* rather than just the shape of the calls.
 */
class RecordingParam {
  value = 0;
  events: Array<{ kind: 'set' | 'ramp'; value: number; time: number }> = [];

  setValueAtTime(value: number, time: number): void {
    this.events.push({ kind: 'set', value, time });
  }

  linearRampToValueAtTime(value: number, time: number): void {
    this.events.push({ kind: 'ramp', value, time });
  }

  cancelScheduledValues(time: number): void {
    this.events = this.events.filter(event => event.time < time);
  }

  /**
   * The value this param actually holds at `time`, evaluated the way a real
   * AudioParam does: `set` pins a value, `ramp` interpolates linearly from the
   * previous event's value and instant.
   */
  valueAt(time: number): number {
    const sorted = [...this.events].sort((a, b) => a.time - b.time);
    let held = 0;
    let priorTime = 0;
    for (const event of sorted) {
      if (event.kind === 'set') {
        if (event.time > time + 1e-12) break;
        held = event.value;
        priorTime = event.time;
        continue;
      }
      // A ramp interpolates towards its end value, reaching it at its own time.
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

const constantBinding = (param: RecordingParam) => ({
  param: asParam(param),
  toParamValue: (normalized: number) => normalized,
});

/** 4/4, 120 BPM: 4 steps per beat, so 1 bar = 16 steps, 1 step = 0.125 s. */
const SECONDS_PER_STEP = 0.125;

function makeClip(overrides: Partial<AutomationScheduleWindow> = {}): AutomationScheduleWindow {
  return {
    clipId: 'clip-1',
    target: { type: 'master_vol', targetId: 0 },
    points: [
      { x: 0, y: 0 },
      { x: 1, y: 1 },
    ],
    clipStartStep: 0,
    clipLengthSteps: 16,
    ...overrides,
  };
}

describe('Phase 15 — AutomationScheduler', () => {
  it('emits a linear ramp across a whole clip instead of one event per step', () => {
    const scheduler = new AutomationScheduler();
    const param = new RecordingParam();
    scheduler.bind({ type: 'master_vol', targetId: 0 }, [constantBinding(param)]);

    scheduler.scheduleWindow({
      anchorAudioTime: 2,
      anchorStep: 0,
      secondsPerStep: SECONDS_PER_STEP,
      windowSteps: 16,
      clips: [makeClip()],
    });

    // One pin at the start plus one ramp that reaches the clip's final value.
    assert.equal(param.events.length, 2, `expected 2 events, got ${JSON.stringify(param.events)}`);
    assert.equal(param.events[0]!.kind, 'set');
    assert.equal(param.events[0]!.time, 2);
    assert.equal(param.events[0]!.value, 0);
    assert.equal(param.events[1]!.kind, 'ramp');
    assert.equal(param.events[1]!.value, 1);
    // 16 steps * 0.125 s = 2 s after the anchor.
    assert.ok(Math.abs(param.events[1]!.time - 4) < 1e-12);
  });

  it('interpolates at sample zero, midpoint and endpoint of a clip', () => {
    const scheduler = new AutomationScheduler();
    const param = new RecordingParam();
    scheduler.bind({ type: 'master_vol', targetId: 0 }, [constantBinding(param)]);
    const clip = makeClip();
    scheduler.scheduleWindow({
      anchorAudioTime: 0,
      anchorStep: 0,
      secondsPerStep: SECONDS_PER_STEP,
      windowSteps: 16,
      clips: [clip],
    });

    assert.ok(Math.abs(param.valueAt(0) - 0) < 1e-12, 'sample zero holds the first point');
    assert.ok(Math.abs(param.valueAt(1) - 0.5) < 1e-12, 'midpoint is the linear midpoint');
    assert.ok(Math.abs(param.valueAt(2) - 1) < 1e-12, 'endpoint reaches the last point');
  });

  it('uses the transport anchor as the audio-time origin', () => {
    const scheduler = new AutomationScheduler();
    const param = new RecordingParam();
    scheduler.bind({ type: 'master_vol', targetId: 0 }, [constantBinding(param)]);
    // The transport schedules step 8 at t=5.03 (start lead) - automation must be
    // relative to that origin, not to context time zero.
    scheduler.scheduleWindow({
      anchorAudioTime: 5.03,
      anchorStep: 8,
      secondsPerStep: SECONDS_PER_STEP,
      windowSteps: 1,
      clips: [makeClip()],
    });

    assert.ok(param.events.length >= 1);
    // Step 8 of 16 is halfway through the clip: value 0.5 at the anchor.
    assert.ok(Math.abs(param.events[0]!.time - 5.03) < 1e-12);
    assert.ok(Math.abs(param.events[0]!.value - 0.5) < 1e-12);
  });

  it('preserves sub-step timing inside a single step window', () => {
    const scheduler = new AutomationScheduler();
    const param = new RecordingParam();
    scheduler.bind({ type: 'master_vol', targetId: 0 }, [constantBinding(param)]);
    scheduler.scheduleWindow({
      anchorAudioTime: 1,
      anchorStep: 0,
      secondsPerStep: SECONDS_PER_STEP,
      windowSteps: 1,
      clips: [makeClip()],
    });

    // A one-step window must still leave the parameter on a ramp, so it moves
    // *within* the step rather than stepping at its boundary. A linear segment is
    // exact as a single ramp, so the target is the clip's end, not the window edge.
    const ramp = param.events.find(event => event.kind === 'ramp');
    assert.ok(ramp, 'a sub-step window still produces a ramp');
    assert.ok(Math.abs(ramp!.time - (1 + 16 * SECONDS_PER_STEP)) < 1e-12);
    assert.ok(Math.abs(ramp!.value - 1) < 1e-12);
    const halfway = 1 + SECONDS_PER_STEP / 2;
    assert.ok(
      Math.abs(param.valueAt(halfway) - (1 / 32)) < 1e-9,
      `value moves inside the step, got ${param.valueAt(halfway)}`,
    );
    // And it is still a *straight* line: the value one step in matches the curve.
    assert.ok(Math.abs(param.valueAt(1 + SECONDS_PER_STEP) - (1 / 16)) < 1e-9);
  });

  it('flattens a tensioned segment so easing is not collapsed onto a straight line', () => {
    const scheduler = new AutomationScheduler();
    const param = new RecordingParam();
    scheduler.bind({ type: 'master_vol', targetId: 0 }, [constantBinding(param)]);
    scheduler.scheduleWindow({
      anchorAudioTime: 0,
      anchorStep: 0,
      secondsPerStep: SECONDS_PER_STEP,
      windowSteps: 16,
      clips: [makeClip({
        points: [
          { x: 0, y: 0, tension: 1 },
          { x: 1, y: 1 },
        ],
      })],
    });

    const ramps = param.events.filter(event => event.kind === 'ramp');
    const expectedDivisions = flattenDivisionCount(16 * SECONDS_PER_STEP, 1);
    // The division count is a *derived* quantity (duration target and value-error
    // budget), so assert against the scheduler's own source of truth rather than a
    // re-implementation of the formula, and then pin the interval it implies.
    assert.ok(
      maxFlattenIntervalSeconds(16 * SECONDS_PER_STEP, expectedDivisions) <= CURVE_FLATTEN_SECONDS + 1e-12,
      'a 2 s segment is still inside the duration target',
    );
    // One pin plus one sub-ramp per flattened division (the final sub-ramp is the
    // clip endpoint, so it is the same instant and value as the anchor).
    assert.ok(ramps.length >= expectedDivisions - 1, `expected >= ${expectedDivisions - 1} sub-ramps, got ${ramps.length}`);
    // pow(0.5, 1 + 2*1) = 0.125 at the midpoint of the eased segment.
    const midpoint = 1;
    assert.ok(Math.abs(param.valueAt(midpoint) - 0.125) < 0.02, `eased midpoint was ${param.valueAt(midpoint)}`);
  });

  it('does not duplicate events when the same window is scheduled twice', () => {
    const scheduler = new AutomationScheduler();
    const param = new RecordingParam();
    scheduler.bind({ type: 'master_vol', targetId: 0 }, [constantBinding(param)]);
    const request = {
      anchorAudioTime: 0,
      anchorStep: 0,
      secondsPerStep: SECONDS_PER_STEP,
      windowSteps: 4,
      clips: [makeClip()],
    };
    scheduler.scheduleWindow(request);
    const firstCount = param.events.length;
    scheduler.scheduleWindow(request);
    assert.equal(param.events.length, firstCount, 're-scheduling an identical window adds no events');
  });

  it('keeps a shared clip boundary free of duplicate events', () => {
    const scheduler = new AutomationScheduler();
    const param = new RecordingParam();
    const target = { type: 'master_vol', targetId: 0 };
    scheduler.bind(target, [constantBinding(param)]);
    scheduler.scheduleWindow({
      anchorAudioTime: 0,
      anchorStep: 0,
      secondsPerStep: SECONDS_PER_STEP,
      windowSteps: 16,
      clips: [
        makeClip({ clipId: 'a', points: [{ x: 0, y: 1 }, { x: 1, y: 1 }] }),
        makeClip({ clipId: 'b', clipStartStep: 16, points: [{ x: 0, y: 0 }, { x: 1, y: 0 }] }),
      ],
    });

    const atBoundary = param.events.filter(event => Math.abs(event.time - 2) < 1e-9);
    // Clip A's endpoint (value 1) and clip B's start pin (value 0) both land on
    // the boundary; both are required, but neither may be emitted twice.
    assert.ok(atBoundary.length <= 2, `expected at most 2 boundary events, got ${atBoundary.length}`);
    const signatures = atBoundary.map(event => `${event.kind}:${event.value}:${event.time}`);
    assert.equal(new Set(signatures).size, signatures.length, 'no duplicate boundary events');
  });

  it('rebases onto the exact curve value when seeking into the middle of a ramp', () => {
    const scheduler = new AutomationScheduler();
    const param = new RecordingParam();
    const clip = makeClip();
    scheduler.bind({ type: 'master_vol', targetId: 0 }, [constantBinding(param)]);
    scheduler.scheduleWindow({
      anchorAudioTime: 0,
      anchorStep: 0,
      secondsPerStep: SECONDS_PER_STEP,
      windowSteps: 16,
      clips: [clip],
    });

    // Seek to step 12 (75% through the clip) at audio time 10.
    scheduler.rebase(10, [clip], 12);
    assert.ok(Math.abs(param.valueAt(10) - 0.75) < 1e-9, `rebased value was ${param.valueAt(10)}`);
    // No event from the old timeline may fire after the seek.
    assert.equal(param.events.filter(event => event.time > 10).length, 0);
  });

  it('cancels pending future events on stop and holds the current value', () => {
    const scheduler = new AutomationScheduler();
    const param = new RecordingParam();
    scheduler.bind({ type: 'master_vol', targetId: 0 }, [constantBinding(param)]);
    scheduler.scheduleWindow({
      anchorAudioTime: 0,
      anchorStep: 0,
      secondsPerStep: SECONDS_PER_STEP,
      windowSteps: 16,
      clips: [makeClip()],
    });

    scheduler.cancel(2);
    assert.equal(param.events.filter(event => event.time > 2).length, 0, 'future events are gone');
    // A cancelled ramp must not snap back to its start value.
    const hold = param.events.filter(event => event.kind === 'set' && Math.abs(event.time - 2) < 1e-9);
    assert.equal(hold.length, 1, 'the hold re-asserts a value at the cancel point');
    assert.ok(Math.abs(hold[0]!.value - 1) < 1e-12, 'the held value is the ramp endpoint, not its origin');
  });

  it('resumes without a jump after pause', () => {
    const scheduler = new AutomationScheduler();
    const param = new RecordingParam();
    const clip = makeClip();
    scheduler.bind({ type: 'master_vol', targetId: 0 }, [constantBinding(param)]);
    scheduler.scheduleWindow({
      anchorAudioTime: 0,
      anchorStep: 0,
      secondsPerStep: SECONDS_PER_STEP,
      windowSteps: 16,
      clips: [clip],
    });
    const beforePause = param.valueAt(1);

    scheduler.cancel(1);
    // Resume at the same musical position, 30 s of wall-clock later.
    scheduler.rebase(31, [clip], 8);
    assert.ok(Math.abs(param.valueAt(31) - beforePause) < 1e-9, 'no jump across pause/resume');
  });

  it('schedules a loop boundary window without gaps or duplicates', () => {
    const scheduler = new AutomationScheduler();
    const param = new RecordingParam();
    const clip = makeClip({ clipLengthSteps: 16 });
    scheduler.bind({ type: 'master_vol', targetId: 0 }, [constantBinding(param)]);

    // Pattern loop: steps 0..15 then back to 0 at the loop point.
    scheduler.scheduleWindow({
      anchorAudioTime: 0,
      anchorStep: 0,
      secondsPerStep: SECONDS_PER_STEP,
      windowSteps: 16,
      clips: [clip],
    });
    const firstPassEvents = param.events.length;
    scheduler.scheduleWindow({
      anchorAudioTime: 2,
      anchorStep: 0,
      secondsPerStep: SECONDS_PER_STEP,
      windowSteps: 16,
      clips: [clip],
    });

    const loopPointEvents = param.events.filter(event => Math.abs(event.time - 2) < 1e-9);
    assert.ok(loopPointEvents.length >= 1, 'the loop point is re-anchored');
    assert.ok(param.events.length > firstPassEvents, 'the wrapped pass schedules its own timeline');
    const signatures = param.events.map(event => `${event.kind}:${event.value}:${event.time}`);
    assert.equal(new Set(signatures).size, signatures.length, 'no duplicate events across the loop');
  });

  it('re-anchors to a new tempo without keeping old-tempo ramps', () => {
    const scheduler = new AutomationScheduler();
    const param = new RecordingParam();
    const clip = makeClip();
    scheduler.bind({ type: 'master_vol', targetId: 0 }, [constantBinding(param)]);
    scheduler.scheduleWindow({
      anchorAudioTime: 0,
      anchorStep: 0,
      secondsPerStep: SECONDS_PER_STEP,
      windowSteps: 16,
      clips: [clip],
    });

    // Tempo doubles at step 8 (audio time 1): cancel what the old tempo queued
    // and re-schedule the rest at the new step length.
    scheduler.cancel(1);
    scheduler.scheduleWindow({
      anchorAudioTime: 1,
      anchorStep: 8,
      secondsPerStep: SECONDS_PER_STEP / 2,
      windowSteps: 8,
      clips: [clip],
    });

    const future = param.events.filter(event => event.time > 1);
    assert.ok(future.length > 0, 'the post-change window is scheduled');
    // The clip ends 8 steps after the change at the new step length: 1 + 8*0.0625.
    const last = future[future.length - 1]!;
    assert.ok(Math.abs(last.time - 1.5) < 1e-9, `last event at ${last.time}`);
    assert.equal(param.events.filter(event => event.time > 1.5 + 1e-9).length, 0, 'no old-tempo events survive');
  });

  it('rebinds to a replacement AudioParam after an FX-chain rebuild', () => {
    const scheduler = new AutomationScheduler();
    const target = { type: 'fx_mix', targetId: 3, paramName: 'slot-1' };
    const before = new RecordingParam();
    scheduler.bind(target, [constantBinding(before)]);
    scheduler.scheduleWindow({
      anchorAudioTime: 0,
      anchorStep: 0,
      secondsPerStep: SECONDS_PER_STEP,
      windowSteps: 4,
      clips: [makeClip({ target })],
    });
    assert.ok(before.events.length > 0);

    // The chain is rebuilt: the old AudioParam is gone.
    const after = new RecordingParam();
    scheduler.bind(target, [constantBinding(after)]);
    scheduler.scheduleWindow({
      anchorAudioTime: 0.5,
      anchorStep: 4,
      secondsPerStep: SECONDS_PER_STEP,
      windowSteps: 4,
      clips: [makeClip({ target })],
    });

    assert.ok(after.events.length > 0, 'the new AudioParam is scheduled');
    const beforeCount = before.events.length;
    scheduler.scheduleWindow({
      anchorAudioTime: 1,
      anchorStep: 8,
      secondsPerStep: SECONDS_PER_STEP,
      windowSteps: 4,
      clips: [makeClip({ target })],
    });
    assert.equal(before.events.length, beforeCount, 'the replaced AudioParam is never written again');
    assert.ok(after.events.length > 0);
  });

  it('forgets every binding on project replacement', () => {
    const scheduler = new AutomationScheduler();
    const param = new RecordingParam();
    const target = { type: 'master_vol', targetId: 0 };
    scheduler.bind(target, [constantBinding(param)]);
    assert.equal(scheduler.boundParamCount, 1);

    scheduler.reset();
    assert.equal(scheduler.boundParamCount, 0);
    const written = scheduler.scheduleWindow({
      anchorAudioTime: 0,
      anchorStep: 0,
      secondsPerStep: SECONDS_PER_STEP,
      windowSteps: 4,
      clips: [makeClip()],
    });
    assert.equal(written, 0, 'nothing is scheduled after a reset');
    assert.equal(param.events.length, 0, 'the old project AudioParam is untouched');
  });

  it('unbinds a removed target without touching other targets', () => {
    const scheduler = new AutomationScheduler();
    const master = new RecordingParam();
    const fx = new RecordingParam();
    scheduler.bind({ type: 'master_vol', targetId: 0 }, [constantBinding(master)]);
    scheduler.bind({ type: 'fx_mix', targetId: 3, paramName: 'slot-1' }, [constantBinding(fx)]);

    scheduler.unbind({ type: 'fx_mix', targetId: 3, paramName: 'slot-1' });
    const written = scheduler.scheduleWindow({
      anchorAudioTime: 0,
      anchorStep: 0,
      secondsPerStep: SECONDS_PER_STEP,
      windowSteps: 4,
      clips: [makeClip({
        target: { type: 'fx_mix', targetId: 3, paramName: 'slot-1' },
      })],
    });
    assert.equal(written, 0);
    assert.equal(fx.events.length, 0);
    assert.equal(master.events.length, 0);
  });

  it('ignores clips outside the scheduled window', () => {
    const scheduler = new AutomationScheduler();
    const param = new RecordingParam();
    scheduler.bind({ type: 'master_vol', targetId: 0 }, [constantBinding(param)]);
    const written = scheduler.scheduleWindow({
      anchorAudioTime: 0,
      anchorStep: 32,
      secondsPerStep: SECONDS_PER_STEP,
      windowSteps: 4,
      clips: [makeClip()],
    });
    assert.equal(written, 0);
    assert.equal(param.events.length, 0);
  });

  it('survives a param that throws on scheduling (closed context)', () => {
    const scheduler = new AutomationScheduler();
    const broken = {
      value: 1,
      setValueAtTime() { throw new Error('context closed'); },
      linearRampToValueAtTime() { throw new Error('context closed'); },
      cancelScheduledValues() { throw new Error('context closed'); },
    } as unknown as AudioParam;
    scheduler.bind({ type: 'master_vol', targetId: 0 }, [{ param: broken, toParamValue: v => v }]);

    assert.doesNotThrow(() => {
      scheduler.scheduleWindow({
        anchorAudioTime: 0,
        anchorStep: 0,
        secondsPerStep: SECONDS_PER_STEP,
        windowSteps: 4,
        clips: [makeClip()],
      });
      scheduler.cancel(1);
      scheduler.rebase(1, [makeClip()], 4);
    });
  });
});
