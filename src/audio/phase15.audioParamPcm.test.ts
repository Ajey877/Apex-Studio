/**
 * Phase 15 — real PCM validation of the scheduled automation envelope.
 *
 * The other Phase 15 suites use a recording fake AudioParam, which proves *what*
 * is scheduled but not that a real Web Audio implementation turns those events
 * into the intended per-sample envelope. This file closes that gap with
 * `web-audio-engine`'s real `OfflineAudioContext`, the same polyfill the project's
 * Node offline-render harness uses: a constant DC source drives a gain node whose
 * `gain` AudioParam is a genuine implementation, so the rendered samples ARE the
 * automation curve.
 *
 * Scope, stated honestly: this renders through the Web Audio graph the scheduler
 * writes into. It does not run the whole `audioEngine` against a real context
 * (that path is covered by `phase15.sampleAccurateAutomation.test.ts` and the
 * engine's own offline tests). Browser-Chromium PCM and physical hardware are NOT
 * verified here.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import * as Engine from 'web-audio-engine';

import {
  AutomationScheduler,
  type AutomationParamSurface,
  type AutomationScheduleWindow,
} from './automation/AutomationScheduler';

const OfflineAudioContext = (Engine as unknown as { OfflineAudioContext: new (channels: number, length: number, sampleRate: number) => any }).OfflineAudioContext;

const SAMPLE_RATE = 48000;
/** A 16th note at 120 BPM. */
const STEP_SECONDS = 0.125;

/** One DC-driven gain node whose `gain` param the scheduler automates. */
const buildRenderedParam = (seconds: number) => {
  const ctx = new OfflineAudioContext(1, Math.round(seconds * SAMPLE_RATE), SAMPLE_RATE);
  const buffer = ctx.createBuffer(1, ctx.length, SAMPLE_RATE);
  const data = buffer.getChannelData(0);
  // Unity DC, so the rendered sample equals the gain value at that sample.
  for (let index = 0; index < data.length; index += 1) data[index] = 1;

  const source = ctx.createBufferSource();
  source.buffer = buffer;
  const gain = ctx.createGain();
  source.connect(gain);
  gain.connect(ctx.destination);
  source.start(0);
  return { ctx, gain, param: gain.gain as AudioParam };
};

const sampleAt = (rendered: Float32Array, time: number): number =>
  rendered[Math.min(rendered.length - 1, Math.max(0, Math.round(time * SAMPLE_RATE)))]!;

const linearClip = (points: AutomationScheduleWindow['points'], lengthBars = 2): AutomationScheduleWindow => ({
  clipId: 'lane',
  target: { type: 'master_vol', targetId: 0 },
  points,
  clipStartStep: 0,
  clipLengthSteps: 16 * lengthBars,
});

describe('Phase 15: real PCM automation envelope', () => {
  it('renders a sub-step linear ramp: the value moves inside one sixteenth note', async () => {
    const { ctx, param } = buildRenderedParam(1);
    const scheduler = new AutomationScheduler();
    scheduler.bind({ type: 'master_vol', targetId: 0 }, [
      { param: param as unknown as AutomationParamSurface, toParamValue: value => value },
    ]);
    scheduler.scheduleWindow({
      anchorAudioTime: 0,
      anchorStep: 0,
      secondsPerStep: STEP_SECONDS,
      windowSteps: 1,
      clips: [linearClip([{ x: 0, y: 0 }, { x: 1, y: 1 }])],
    });

    const rendered = (await ctx.startRendering()).getChannelData(0);

    // A linear lane is one exact ramp across the whole clip, so the rendered
    // sample at any instant is the lane's own linear value there — including
    // *inside* the very first sixteenth note.
    const laneSeconds = 32 * STEP_SECONDS;
    assert.ok(Math.abs(sampleAt(rendered, 0) - 0) < 0.01, `sample zero: ${sampleAt(rendered, 0)}`);
    assert.ok(
      Math.abs(sampleAt(rendered, STEP_SECONDS / 2) - (STEP_SECONDS / 2) / laneSeconds) < 0.005,
      `half a step in: ${sampleAt(rendered, STEP_SECONDS / 2)}`,
    );
    assert.ok(
      Math.abs(sampleAt(rendered, STEP_SECONDS) - STEP_SECONDS / laneSeconds) < 0.005,
      `one step in: ${sampleAt(rendered, STEP_SECONDS)}`,
    );
    // Strictly monotonic across the step: a step-quantized holder would be flat
    // between the two step boundaries.
    let previous = -1;
    for (let time = 0; time <= STEP_SECONDS; time += STEP_SECONDS / 32) {
      const value = sampleAt(rendered, time);
      assert.ok(value > previous, `the ramp must rise inside the step (${time}s: ${value})`);
      previous = value;
    }
  });

  it('renders the correct value at sample zero, midpoint and endpoint of a lane', async () => {
    const { ctx, param } = buildRenderedParam(5);
    const scheduler = new AutomationScheduler();
    scheduler.bind({ type: 'master_vol', targetId: 0 }, [
      { param: param as unknown as AutomationParamSurface, toParamValue: value => value },
    ]);
    const laneSeconds = 32 * STEP_SECONDS; // 2 bars at 120 BPM
    scheduler.scheduleWindow({
      anchorAudioTime: 0,
      anchorStep: 0,
      secondsPerStep: STEP_SECONDS,
      windowSteps: 32,
      clips: [linearClip([{ x: 0, y: 0.2 }, { x: 1, y: 0.8 }])],
    });

    const rendered = (await ctx.startRendering()).getChannelData(0);
    assert.ok(Math.abs(sampleAt(rendered, 0) - 0.2) < 0.005, `start: ${sampleAt(rendered, 0)}`);
    assert.ok(
      Math.abs(sampleAt(rendered, laneSeconds / 2) - 0.5) < 0.005,
      `midpoint: ${sampleAt(rendered, laneSeconds / 2)}`,
    );
    assert.ok(Math.abs(sampleAt(rendered, laneSeconds) - 0.8) < 0.005, `end: ${sampleAt(rendered, laneSeconds)}`);
    // And it is linear between them, not curved.
    const quarter = sampleAt(rendered, laneSeconds / 4);
    assert.ok(Math.abs(quarter - 0.35) < 0.01, `quarter point: ${quarter}`);
  });

  it('renders a seek rebase: the value jumps to the curve at the new position and continues', async () => {
    const { ctx, param } = buildRenderedParam(3);
    const scheduler = new AutomationScheduler();
    scheduler.bind({ type: 'master_vol', targetId: 0 }, [
      { param: param as unknown as AutomationParamSurface, toParamValue: value => value },
    ]);
    const clip = linearClip([{ x: 0, y: 0 }, { x: 1, y: 1 }]);
    scheduler.scheduleWindow({
      anchorAudioTime: 0,
      anchorStep: 0,
      secondsPerStep: STEP_SECONDS,
      windowSteps: 32,
      clips: [clip],
    });
    // Seek to the lane's midpoint at audio time 1 s, then continue forward.
    scheduler.rebase(1, [clip], 16);
    scheduler.scheduleWindow({
      anchorAudioTime: 1,
      anchorStep: 16,
      secondsPerStep: STEP_SECONDS,
      windowSteps: 16,
      clips: [clip],
    });

    const rendered = (await ctx.startRendering()).getChannelData(0);
    // A 2-bar lane is 4 s long, so 1 s in the curve sits at 0.25. The elapsed part
    // of the ramp must survive the cancel, and the rebase then jumps the parameter
    // to the curve at the seek position (step 16 of 32 = 0.5).
    assert.ok(Math.abs(sampleAt(rendered, 0.999) - 0.2497) < 0.01, `just before the seek: ${sampleAt(rendered, 0.999)}`);
    assert.ok(Math.abs(sampleAt(rendered, 1) - 0.5) < 0.01, `at the seek: ${sampleAt(rendered, 1)}`);
    assert.ok(sampleAt(rendered, 1.2) > 0.5, 'the lane keeps moving forward after the seek');
    // The 16-step window scheduled from the seek reaches the lane's end 2 s later,
    // so from 1 s to 3 s the parameter travels the remaining half of the curve.
    assert.ok(
      Math.abs(sampleAt(rendered, 2) - 0.75) < 0.02,
      `halfway through the post-seek window: ${sampleAt(rendered, 2)}`,
    );
    assert.ok(
      Math.abs(sampleAt(rendered, 3) - 1) < 0.01,
      `the post-seek window reaches the lane endpoint: ${sampleAt(rendered, 3)}`,
    );
  });

  it('renders a stop hold: the value freezes instead of jumping back', async () => {
    const { ctx, param } = buildRenderedParam(2);
    const scheduler = new AutomationScheduler();
    scheduler.bind({ type: 'master_vol', targetId: 0 }, [
      { param: param as unknown as AutomationParamSurface, toParamValue: value => value },
    ]);
    scheduler.scheduleWindow({
      anchorAudioTime: 0,
      anchorStep: 0,
      secondsPerStep: STEP_SECONDS,
      windowSteps: 32,
      clips: [linearClip([{ x: 0, y: 0 }, { x: 1, y: 1 }])],
    });
    // Stop 0.5 s in: the parameter must hold the value it had reached.
    scheduler.cancel(0.5);

    const rendered = (await ctx.startRendering()).getChannelData(0);
    // The lane is 4 s long, so stopping 0.5 s in holds the curve's value there.
    const atStop = sampleAt(rendered, 0.5);
    assert.ok(Math.abs(atStop - 0.125) < 0.02, `value at stop: ${atStop}`);
    assert.ok(Math.abs(sampleAt(rendered, 1.9) - atStop) < 0.001, 'held flat for the rest of the render');
  });

  it('renders a tensioned segment as a curve, not the straight chord', async () => {
    const { ctx, param } = buildRenderedParam(3);
    const scheduler = new AutomationScheduler();
    scheduler.bind({ type: 'master_vol', targetId: 0 }, [
      { param: param as unknown as AutomationParamSurface, toParamValue: value => value },
    ]);
    scheduler.scheduleWindow({
      anchorAudioTime: 0,
      anchorStep: 0,
      secondsPerStep: STEP_SECONDS,
      windowSteps: 32,
      clips: [linearClip([{ x: 0, y: 0, tension: 1 }, { x: 1, y: 1 }])],
    });

    const rendered = (await ctx.startRendering()).getChannelData(0);
    // 2 s is halfway through the 4 s lane.
    const midpoint = sampleAt(rendered, 2);
    // pow(0.5, 1 + 2*1) = 0.125: the curve sits far below the straight chord's 0.5.
    assert.ok(midpoint < 0.25, `eased midpoint must sit below the straight line, got ${midpoint}`);
    assert.ok(Math.abs(midpoint - 0.125) < 0.03, `eased midpoint near 0.125, got ${midpoint}`);
  });
});
