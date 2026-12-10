/**
 * Phase 16B Stage 1 — Production transport tests (real `AudioClockTransport`
 * and Stage 1 `AudioEngine` transport/playlistLoop foundation).
 *
 * Covers:
 *   - Piecewise `ClockSegment[]` behavior across tempo changes & loop wraps
 *   - Separated coordinates (`timelineSteps`, `unwrappedSteps`,
 *     `elapsedAudioSeconds`, `timelineSeconds`) + `positionSeconds` alias
 *   - BPM changes `120 -> 240 -> 60` without backwards `elapsedAudioSeconds` or `unwrappedSteps`
 *   - BPM changes while lookahead events are already committed
 *   - Queued loop wrap combined with a BPM change
 *   - Multiple loop wraps with strictly increasing scheduled audio times
 *   - Zero skipped or duplicated `onStep` indices
 *   - Starting before, inside, and at/beyond `loopEnd` (`[loopStart, loopEnd)`)
 *   - Stopped seek, playing seek, pause/resume, stop/reset, and live loop updates
 *   - `AudioEngine.setPlaylistLoop`, `getTransportMusicalPosition`, `positionSeconds` compat
 */
import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  AudioClockTransport,
  START_LEAD_SECONDS,
  type SongLoopWrapCancelledEvent,
  type SongLoopWrapEvent,
} from './transport';
import { audioEngine } from './audioEngine';
import { resolveSongLoopStepRange } from '../music/playlistLoop';

class FakeAudioContext {
  private _currentTime = 0;
  state = 'running';

  get currentTime(): number {
    return this._currentTime;
  }

  set currentTime(value: number) {
    this._currentTime = value;
  }

  createGain() {
    return {
      gain: {
        value: 1,
        setValueAtTime: () => {},
        setTargetAtTime: () => {},
        linearRampToValueAtTime: () => {},
        exponentialRampToValueAtTime: () => {},
        cancelScheduledValues: () => {},
      },
      connect: () => {},
      disconnect: () => {},
    };
  }
  createStereoPanner() {
    return {
      pan: {
        value: 0,
        setValueAtTime: () => {},
        setTargetAtTime: () => {},
        linearRampToValueAtTime: () => {},
        exponentialRampToValueAtTime: () => {},
        cancelScheduledValues: () => {},
      },
      connect: () => {},
      disconnect: () => {},
    };
  }
  createAnalyser() {
    return { fftSize: 256, smoothingTimeConstant: 0.7, connect: () => {}, disconnect: () => {} };
  }
}

type TimerCallback = () => void;

const realWindow = (globalThis as any).window;
let timers: TimerCallback[] = [];

beforeEach(() => {
  timers = [];
  (globalThis as any).window = {
    setTimeout: (callback: TimerCallback) => {
      timers.push(callback);
      return timers.length;
    },
    clearTimeout: () => undefined,
  };
});

afterEach(() => {
  (globalThis as any).window = realWindow;
});

interface StepRecord {
  step: number;
  bar: number;
  audioTime: number;
  absoluteStep: number;
  timelineStepFromBarAndStep: number;
}

type WrapLifecycleRecord =
  | (SongLoopWrapEvent & { kind: 'scheduled' | 'boundary'; deliveryClockTime: number })
  | (SongLoopWrapCancelledEvent & { kind: 'cancelled'; deliveryClockTime: number });

function createHarness(options: {
  bpm?: number;
  mode?: 'pat' | 'song';
  lookAheadSeconds?: number;
  scheduleIntervalMs?: number;
  songLoop?: { startStep: number; endStep: number } | null;
  songEndSteps?: number;
  meter?: readonly [number, number];
} = {}) {
  const ctx = new FakeAudioContext();
  const transport = new AudioClockTransport(ctx as unknown as AudioContext, {
    lookAheadSeconds: options.lookAheadSeconds ?? 0.1,
    scheduleIntervalMs: options.scheduleIntervalMs ?? 25,
  });
  const events: StepRecord[] = [];
  const wrapEvents: WrapLifecycleRecord[] = [];
  let songEndCount = 0;

  transport.setCallbacks({
    onStep: (step, bar, audioTime, absoluteStep = 0) => {
      const stepsPerBar = options.meter
        ? (options.meter[0] * (4 / options.meter[1]) * 4)
        : 16;
      events.push({
        step,
        bar,
        audioTime,
        absoluteStep,
        timelineStepFromBarAndStep: (bar - 1) * stepsPerBar + step,
      });
    },
    onSongEnd: () => {
      songEndCount += 1;
    },
    onSongLoopWrapScheduled: (event) => {
      wrapEvents.push({ ...event, kind: 'scheduled', deliveryClockTime: ctx.currentTime });
    },
    onSongLoopBoundary: (event) => {
      wrapEvents.push({ ...event, kind: 'boundary', deliveryClockTime: ctx.currentTime });
    },
    onSongLoopWrapCancelled: (event) => {
      wrapEvents.push({ ...event, kind: 'cancelled', deliveryClockTime: ctx.currentTime });
    },
  });

  if (options.bpm !== undefined) transport.setBpm(options.bpm);
  if (options.meter !== undefined) transport.setTimeSignature(options.meter);
  if (options.mode !== undefined) transport.setMode(options.mode);
  if (options.songLoop !== undefined) transport.setSongLoop(options.songLoop);
  if (options.songEndSteps !== undefined) transport.setSongEndSteps(options.songEndSteps);

  const pumpUntil = (targetTime: number, dt = 0.01) => {
    while (ctx.currentTime < targetTime - 1e-12) {
      ctx.currentTime = Math.min(targetTime, Number((ctx.currentTime + dt).toFixed(12)));
      const pending = timers.splice(0);
      for (const cb of pending) cb();
    }
  };

  const pumpOnceAt = (time: number) => {
    ctx.currentTime = time;
    const pending = timers.splice(0);
    for (const cb of pending) cb();
  };

  return { ctx, transport, events, wrapEvents, getSongEnds: () => songEndCount, pumpUntil, pumpOnceAt };
}

function assertClose(actual: number, expected: number, eps = 1e-9, msg?: string) {
  assert.ok(Math.abs(actual - expected) <= eps, msg ?? `expected ${actual} within ${eps} of ${expected}`);
}

describe('Phase 16B Stage 1 — AudioClockTransport tempo changes & monotonic coordinates', () => {
  it('BPM changes 120 -> 240 -> 60 keep elapsedAudioSeconds and unwrappedSteps strictly non-decreasing', () => {
    const h = createHarness({ bpm: 120, mode: 'song', lookAheadSeconds: 0.1 });
    const samples: Array<{ t: number; elapsed: number; unwrapped: number; timeline: number; timelineSec: number; posSec: number }> = [];

    const recordSample = () => {
      const st = h.transport.getState();
      samples.push({
        t: h.ctx.currentTime,
        elapsed: st.elapsedAudioSeconds,
        unwrapped: st.unwrappedSteps,
        timeline: st.timelineSteps,
        timelineSec: st.timelineSeconds,
        posSec: st.positionSeconds,
      });
    };

    h.transport.start();
    recordSample();

    const stepAndSampleUntil = (targetTime: number) => {
      while (h.ctx.currentTime < targetTime - 1e-12) {
        h.pumpOnceAt(Math.min(targetTime, Number((h.ctx.currentTime + 0.01).toFixed(12))));
        recordSample();
      }
    };

    // Segment 1: 120 BPM for ~0.50 s after start lead
    stepAndSampleUntil(START_LEAD_SECONDS + 0.50);
    const before240 = { ...h.transport.getState() };
    h.transport.setBpm(240);
    recordSample();

    // Segment 2: 240 BPM for ~0.50 s
    stepAndSampleUntil(START_LEAD_SECONDS + 1.00);
    const before60 = { ...h.transport.getState() };
    h.transport.setBpm(60);
    recordSample();

    // Segment 3: 60 BPM for ~0.50 s
    stepAndSampleUntil(START_LEAD_SECONDS + 1.50);

    // Check monotonicity at every single sampled timestamp (0.01 s resolution)
    for (let i = 1; i < samples.length; i += 1) {
      assert.ok(
        samples[i].elapsed >= samples[i - 1].elapsed - 1e-12,
        `elapsedAudioSeconds moved backwards at sample ${i}: ${samples[i - 1].elapsed} -> ${samples[i].elapsed}`,
      );
      assert.ok(
        samples[i].unwrapped >= samples[i - 1].unwrapped - 1e-12,
        `unwrappedSteps moved backwards at sample ${i}: ${samples[i - 1].unwrapped} -> ${samples[i].unwrapped}`,
      );
      assertClose(
        samples[i].posSec,
        samples[i].timelineSec,
        1e-12,
        'positionSeconds must stay an exact tempo-grid alias for timelineSeconds',
      );
    }

    // Verify exact piecewise segment accumulation & obsolete past-segment compaction
    const final = h.transport.getState();
    assertClose(final.elapsedAudioSeconds, 1.50, 1e-9, 'total active audio seconds equals wall elapsed minus start lead');
    assertClose(before240.unwrappedSteps, 4.0, 1e-9);
    assertClose(before60.unwrappedSteps, 12.0, 1e-9);
    // At t = 1.03, step 12 @ 1.0925 was already committed in the 0.1s lookahead window,
    // so 60 BPM begins at boundary 1.0925: 4 + 9 + (1.53 - 1.0925)/0.25 = 14.75 steps.
    assertClose(final.unwrappedSteps, 14.75, 1e-9, 'exact piecewise step accumulation across 120 -> 240 -> 60 BPM');
    assert.ok(final.unwrappedSteps > before60.unwrappedSteps && before60.unwrappedSteps > before240.unwrappedSteps);
    // Past tempo segments are compacted once currentTime and nextEventTime advance past them:
    assert.equal(h.transport.getClockSegments().length, 1, 'obsolete historical segments compacted cleanly');
    assert.equal(h.transport.getClockSegments()[0].bpm, 60);

    for (let i = 1; i < h.events.length; i += 1) {
      assert.ok(h.events[i].audioTime > h.events[i - 1].audioTime, 'scheduled audioTimes strictly increase');
      assert.equal(h.events[i].absoluteStep, h.events[i - 1].absoluteStep + 1, 'zero skipped or duplicated steps');
    }
  });

  it('BPM changes while multiple lookahead events are already committed preserve committed times and seamlessly adapt subsequent steps', () => {
    const h = createHarness({ bpm: 120, mode: 'song', lookAheadSeconds: 0.30, scheduleIntervalMs: 25 });
    h.transport.start();
    // At t = 0 with lookAhead = 0.30 and lead = 0.03:
    // step 0 @ 0.03, step 1 @ 0.155, step 2 @ 0.280 are ALREADY committed!
    assert.deepEqual(
      h.events.map(e => ({ abs: e.absoluteStep, t: Number(e.audioTime.toFixed(6)) })),
      [
        { abs: 0, t: 0.03 },
        { abs: 1, t: 0.155 },
        { abs: 2, t: 0.28 },
      ],
    );

    // Speed up to 240 BPM (0.0625 s/step) BEFORE committed step 1 or step 2 executes:
    h.ctx.currentTime = 0.05;
    h.transport.setBpm(240);

    // Back-to-back change before committed boundary 0.280 executes (down to 60 BPM = 0.25 s/step):
    h.ctx.currentTime = 0.08;
    h.transport.setBpm(60);

    // Already committed steps 0..2 MUST keep their original audio times!
    // Step 3 (first uncommitted step) MUST sit one 60-BPM step (0.25s) after committed step 2 (0.280 -> 0.530).
    // Sample forward cleanly across both boundary timestamps without rewinding AudioContext time:
    h.pumpUntil(0.280);
    const atBoundary = { ...h.transport.getState() };
    assertClose(atBoundary.timelineSteps, 2.0, 1e-9);
    assertClose(atBoundary.unwrappedSteps, 2.0, 1e-9);
    assertClose(atBoundary.elapsedAudioSeconds, 0.250, 1e-9);

    h.pumpUntil(0.530);
    const atStep3 = { ...h.transport.getState() };
    assertClose(atStep3.timelineSteps, 3.0, 1e-9);
    assertClose(atStep3.unwrappedSteps, 3.0, 1e-9);
    assertClose(atStep3.elapsedAudioSeconds, 0.500, 1e-9);

    h.pumpUntil(0.55);
    assert.deepEqual(
      h.events.slice(0, 4).map(e => e.absoluteStep),
      [0, 1, 2, 3],
    );
    assertClose(h.events[0].audioTime, 0.03);
    assertClose(h.events[1].audioTime, 0.155);
    assertClose(h.events[2].audioTime, 0.280);
    assertClose(h.events[3].audioTime, 0.530);
  });

  it('handles queued loop wrap already committed in lookahead combined with a BPM change', () => {
    // 4-step Song loop [0, 4) at 120 BPM with 0.15s lookAhead:
    const h = createHarness({
      bpm: 120,
      mode: 'song',
      lookAheadSeconds: 0.15,
      songLoop: { startStep: 0, endStep: 4 },
    });

    h.transport.start();
    // Advance clock to 0.40s -> horizon = 0.55s:
    // Commits step 1 (0.155), step 2 (0.280), step 3 (0.405), AND queued wrap step 0 / unwrapped 4 (0.530)!
    h.pumpOnceAt(0.40);
    assert.equal(h.events.length, 5);
    assert.deepEqual(
      h.events.map(e => ({ timeline: e.timelineStepFromBarAndStep, abs: e.absoluteStep })),
      [
        { timeline: 0, abs: 0 },
        { timeline: 1, abs: 1 },
        { timeline: 2, abs: 2 },
        { timeline: 3, abs: 3 },
        { timeline: 0, abs: 4 },
      ],
    );
    assertClose(h.events[4].audioTime, 0.530);

    // BEFORE the queued wrap event at 0.530 fires on the audio thread, change BPM to 240 (0.0625 s/step)!
    h.ctx.currentTime = 0.42;
    h.transport.setBpm(240);

    // State at 0.42 must remain inside step 3 (< 4) and never jump backwards:
    const preWrapState = h.transport.getState();
    assert.ok(preWrapState.timelineSteps >= 3 && preWrapState.timelineSteps < 4);
    assertClose(preWrapState.elapsedAudioSeconds, 0.39);
    assertClose(preWrapState.unwrappedSteps, 3.12);

    // Pump forward monotonically past wrap boundary 0.530 and step 2 at 240 BPM (0.655):
    h.pumpUntil(0.530);
    const sAt530 = { ...h.transport.getState() };
    assertClose(sAt530.timelineSteps, 0);
    assertClose(sAt530.unwrappedSteps, 4);
    assertClose(sAt530.elapsedAudioSeconds, 0.50);

    h.pumpUntil(0.75);

    // Step after queued wrap (0.530) MUST fire at 0.530 + 0.0625 = 0.5925, then 0.655, 0.7175!
    assertClose(h.events[4].audioTime, 0.530, 1e-9, 'committed wrap event keeps exact time');
    assertClose(h.events[5].audioTime, 0.5925, 1e-9, 'post-wrap step 1 runs at new 240 BPM');
    assertClose(h.events[6].audioTime, 0.655, 1e-9, 'post-wrap step 2 runs at new 240 BPM');
    assertClose(h.events[7].audioTime, 0.7175, 1e-9, 'post-wrap step 3 runs at new 240 BPM');
    assert.deepEqual(
      h.events.slice(4, 8).map(e => ({ timeline: e.timelineStepFromBarAndStep, abs: e.absoluteStep })),
      [
        { timeline: 0, abs: 4 },
        { timeline: 1, abs: 5 },
        { timeline: 2, abs: 6 },
        { timeline: 3, abs: 7 },
      ],
    );
  });
});

describe('Phase 16B Stage 1 — Song loop [loopStart, loopEnd) traversal & boundary semantics', () => {
  it('multiple loop wraps produce strictly increasing audio times and zero skipped or duplicated onStep indices', () => {
    const h = createHarness({
      bpm: 120,
      mode: 'song',
      lookAheadSeconds: 0.1,
      songLoop: { startStep: 16, endStep: 20 },
    });

    // Seek to bar 2 (step 16 = loopStart) and play across 4 full loop wraps:
    h.transport.seek(16 * 0.125);
    h.transport.start();
    h.pumpUntil(START_LEAD_SECONDS + 2.5);

    assert.ok(h.events.length >= 20, `expected >= 20 steps across 5 passes, got ${h.events.length}`);

    for (let i = 0; i < 20; i += 1) {
      const expectedTimeline = 16 + (i % 4);
      const expectedUnwrapped = 16 + i;
      assert.equal(h.events[i].timelineStepFromBarAndStep, expectedTimeline, `timeline step at index ${i}`);
      assert.equal(h.events[i].absoluteStep, expectedUnwrapped, `unwrapped step at index ${i}`);
      assertClose(h.events[i].audioTime, START_LEAD_SECONDS + i * 0.125, 1e-9, `audio time at index ${i}`);
      if (i > 0) {
        assert.ok(h.events[i].audioTime > h.events[i - 1].audioTime, 'strictly increasing audioTime across wraps');
      }
    }

    const st = h.transport.getState();
    assert.ok(st.timelineSteps >= 16 && st.timelineSteps < 20, 'timelineSteps always stays inside [loopStart, loopEnd)');
    assertClose(st.elapsedAudioSeconds, 2.5, 1e-9);
    assertClose(st.unwrappedSteps, 16 + 2.5 / 0.125, 1e-9);
  });

  it('starting BEFORE loopStart plays lead-in once then cycles [loopStart, loopEnd)', () => {
    const h = createHarness({
      bpm: 120,
      mode: 'song',
      lookAheadSeconds: 0.05,
      songLoop: { startStep: 4, endStep: 8 },
      songEndSteps: 12,
    });

    h.transport.start();
    h.pumpUntil(START_LEAD_SECONDS + 1.9);

    const expectedTimeline = [0, 1, 2, 3, 4, 5, 6, 7, 4, 5, 6, 7, 4, 5, 6, 7];
    assert.deepEqual(
      h.events.slice(0, expectedTimeline.length).map(e => e.timelineStepFromBarAndStep),
      expectedTimeline,
    );
    assert.deepEqual(
      h.events.slice(0, expectedTimeline.length).map(e => e.absoluteStep),
      Array.from({ length: expectedTimeline.length }, (_, i) => i),
    );
    // Active Song loop cycles past songEndSteps=12 without halting:
    assert.equal(h.getSongEnds(), 0);
    assert.equal(h.transport.getState().playing, true);
  });

  it('starting INSIDE [loopStart, loopEnd) plays remainder of pass then wraps cleanly to loopStart', () => {
    const h = createHarness({
      bpm: 120,
      mode: 'song',
      lookAheadSeconds: 0.05,
      songLoop: { startStep: 4, endStep: 8 },
    });

    h.transport.seek(6 * 0.125); // step 6 inside [4, 8)
    h.transport.start();
    h.pumpUntil(START_LEAD_SECONDS + 1.2);

    const expectedTimeline = [6, 7, 4, 5, 6, 7, 4, 5, 6, 7];
    assert.deepEqual(
      h.events.slice(0, expectedTimeline.length).map(e => e.timelineStepFromBarAndStep),
      expectedTimeline,
    );
    assert.deepEqual(
      h.events.slice(0, expectedTimeline.length).map(e => e.absoluteStep),
      Array.from({ length: expectedTimeline.length }, (_, i) => 6 + i),
    );
  });

  it('manual stopped seek may park anywhere including at or beyond loopEnd, and pressing Play while stopped at or beyond loopEnd jumps to loopStart', () => {
    // Case A: stopped at exact loopEnd (step 8 for [4, 8))
    const atEnd = createHarness({
      bpm: 120,
      mode: 'song',
      lookAheadSeconds: 0.05,
      songLoop: { startStep: 4, endStep: 8 },
      songEndSteps: 12,
    });
    atEnd.transport.seek(8 * 0.125);
    assert.equal(atEnd.transport.getState().playing, false);
    assertClose(atEnd.transport.getState().timelineSteps, 8);
    assertClose(atEnd.transport.getState().positionSeconds, 8 * 0.125);
    assertClose(atEnd.transport.getState().elapsedAudioSeconds, 0);

    atEnd.transport.start();
    atEnd.pumpUntil(START_LEAD_SECONDS + 1.0);

    assert.deepEqual(
      atEnd.events.slice(0, 8).map(e => e.timelineStepFromBarAndStep),
      [4, 5, 6, 7, 4, 5, 6, 7],
    );
    assert.equal(atEnd.getSongEnds(), 0);
    assert.equal(atEnd.transport.getState().playing, true);

    // Case B: stopped well beyond loopEnd (step 12 for [4, 8))
    const beyond = createHarness({
      bpm: 120,
      mode: 'song',
      lookAheadSeconds: 0.05,
      songLoop: { startStep: 4, endStep: 8 },
    });
    beyond.transport.seek(12 * 0.125);
    assert.equal(beyond.transport.getState().playing, false);
    assertClose(beyond.transport.getState().timelineSteps, 12);
    assertClose(beyond.transport.getState().timelineSeconds, 12 * 0.125);
    assertClose(beyond.transport.getState().elapsedAudioSeconds, 0);

    beyond.transport.start();
    beyond.pumpUntil(START_LEAD_SECONDS + 0.7);

    assert.deepEqual(
      beyond.events.slice(0, 6).map(e => e.timelineStepFromBarAndStep),
      [4, 5, 6, 7, 4, 5],
    );
    assert.deepEqual(
      beyond.events.slice(0, 6).map(e => e.absoluteStep),
      [4, 5, 6, 7, 8, 9],
    );
  });

  it('seeking to or beyond loopEnd while already playing jumps immediately to loopStart while keeping unwrappedSteps & elapsedAudioSeconds monotonic', () => {
    const h = createHarness({
      bpm: 120,
      mode: 'song',
      lookAheadSeconds: 0.1,
      songLoop: { startStep: 4, endStep: 8 },
      songEndSteps: 12,
    });

    h.transport.start();
    h.pumpUntil(START_LEAD_SECONDS + 0.50); // intro steps 0..3 plus step 4
    const preSeek = { ...h.transport.getState() };
    const countBefore = h.events.length;
    const seekTime = h.ctx.currentTime;

    // Case 1: seek exactly to loopEnd (step 8) while playing -> jumps immediately to loopStart (step 4)
    h.transport.seek(8 * 0.125);
    const afterExactEndSeek = { ...h.transport.getState() };
    assertClose(afterExactEndSeek.timelineSteps, 4);
    assertClose(afterExactEndSeek.timelineSeconds, 4 * 0.125);
    assertClose(afterExactEndSeek.positionSeconds, 4 * 0.125);
    assert.ok(afterExactEndSeek.elapsedAudioSeconds >= preSeek.elapsedAudioSeconds - 1e-12);
    assert.ok(afterExactEndSeek.unwrappedSteps >= preSeek.unwrappedSteps - 1e-12);

    h.pumpUntil(seekTime + 0.005 + 0.55);
    const afterEvents = h.events.slice(countBefore);
    assert.deepEqual(
      afterEvents.slice(0, 5).map(e => e.timelineStepFromBarAndStep),
      [4, 5, 6, 7, 4],
    );

    // Case 2: seek well beyond loopEnd (step 15) while playing -> jumps immediately to loopStart (step 4)
    const countBeforeBeyond = h.events.length;
    const preBeyond = { ...h.transport.getState() };
    const seekBeyondTime = h.ctx.currentTime;
    h.transport.seek(15 * 0.125);
    const afterBeyondSeek = { ...h.transport.getState() };
    assertClose(afterBeyondSeek.timelineSteps, 4);
    assertClose(afterBeyondSeek.timelineSeconds, 4 * 0.125);
    assert.ok(afterBeyondSeek.elapsedAudioSeconds >= preBeyond.elapsedAudioSeconds - 1e-12);
    assert.ok(afterBeyondSeek.unwrappedSteps >= preBeyond.unwrappedSteps - 1e-12);

    h.pumpUntil(seekBeyondTime + 0.005 + 0.55);
    assert.deepEqual(
      h.events.slice(countBeforeBeyond, countBeforeBeyond + 5).map(e => e.timelineStepFromBarAndStep),
      [4, 5, 6, 7, 4],
    );
    assert.equal(h.getSongEnds(), 0);
  });

  it('Pattern mode ignores Song loop on start, stopped seek, and playing seek, preserving patternLoopSteps wrapping', () => {
    const h = createHarness({
      bpm: 120,
      mode: 'pat',
      lookAheadSeconds: 0.05,
      songLoop: { startStep: 4, endStep: 8 },
    });
    h.transport.setPatternLoopSteps(16);
    // Stopped seek beyond song loopEnd (step 10) stays at step 10 in Pattern mode:
    h.transport.seek(10 * 0.125);
    h.transport.start();
    h.pumpUntil(START_LEAD_SECONDS + 0.8);

    assert.deepEqual(
      h.events.slice(0, 6).map(e => e.step),
      [10, 11, 12, 13, 14, 15],
    );

    // Playing seek to step 12 (>= song loopEnd) stays at step 12 in Pattern mode:
    const countBefore = h.events.length;
    const tSeek = h.ctx.currentTime;
    h.transport.seek(12 * 0.125);
    assertClose(h.transport.getState().timelineSteps, 12);
    h.pumpUntil(tSeek + 0.005 + 0.3);
    assert.deepEqual(
      h.events.slice(countBefore, countBefore + 3).map(e => e.step),
      [12, 13, 14],
    );
  });
});

describe('Phase 16B Stage 1 — pause/resume, stopped/playing seek, stop/reset, and live loop toggling', () => {
  it('pause freezes all coordinates across idle clock time; resume continues monotonically', () => {
    const h = createHarness({
      bpm: 120,
      mode: 'song',
      lookAheadSeconds: 0.1,
      songLoop: { startStep: 0, endStep: 4 },
    });

    h.transport.start();
    // Wrap once and advance to elapsed = 0.75s = 6 steps; wrapped timeline = step 2:
    h.pumpUntil(START_LEAD_SECONDS + 0.75);
    h.transport.pause();

    const paused = { ...h.transport.getState() };
    assert.equal(paused.playing, false);
    assertClose(paused.timelineSteps, 2.0, 1e-9);
    assertClose(paused.unwrappedSteps, 6.0, 1e-9);
    assertClose(paused.elapsedAudioSeconds, 0.75, 1e-9);
    assertClose(paused.timelineSeconds, 0.25, 1e-9);
    assertClose(paused.positionSeconds, 0.25, 1e-9);

    // Advance AudioContext clock by 10 seconds while paused:
    h.ctx.currentTime += 10.0;
    const stillPaused = h.transport.getState();
    assertClose(stillPaused.elapsedAudioSeconds, 0.75, 1e-12);
    assertClose(stillPaused.unwrappedSteps, 6.0, 1e-12);
    assertClose(stillPaused.timelineSteps, 2.0, 1e-12);

    // Resume: elapsedAudioSeconds & unwrappedSteps MUST NOT dip backwards during start lead!
    h.transport.start();
    const immediatelyAfterResume = { ...h.transport.getState() };
    assert.ok(immediatelyAfterResume.elapsedAudioSeconds >= paused.elapsedAudioSeconds - 1e-12);
    assert.ok(immediatelyAfterResume.unwrappedSteps >= paused.unwrappedSteps - 1e-12);

    h.pumpUntil(h.ctx.currentTime + START_LEAD_SECONDS + 0.25);
    const afterResume = h.transport.getState();
    assertClose(afterResume.elapsedAudioSeconds, 1.00, 1e-9);
    assertClose(afterResume.unwrappedSteps, 8.0, 1e-9);
    assertClose(afterResume.timelineSteps, 0.0, 1e-9); // wrapped [0, 4) again
  });

  it('playing seek jumps timelineSteps without rewinding elapsedAudioSeconds or unwrappedSteps; stopped seek & stop/reset work cleanly', () => {
    const h = createHarness({
      bpm: 120,
      mode: 'song',
      lookAheadSeconds: 0.1,
      songLoop: { startStep: 4, endStep: 8 },
    });

    // 1. Stopped seek moves start cursor while leaving elapsedAudioSeconds === 0
    h.transport.seek(0.75); // step 6
    const stoppedSeek = h.transport.getState();
    assert.equal(stoppedSeek.playing, false);
    assertClose(stoppedSeek.timelineSteps, 6);
    assertClose(stoppedSeek.unwrappedSteps, 6);
    assertClose(stoppedSeek.elapsedAudioSeconds, 0);
    assertClose(stoppedSeek.timelineSeconds, 0.75);
    assertClose(stoppedSeek.positionSeconds, 0.75);

    // 2. Start and play past a wrap (6, 7, 4, 5):
    h.transport.start();
    h.pumpUntil(START_LEAD_SECONDS + 0.50);
    const preSeek = { ...h.transport.getState() };
    assertClose(preSeek.elapsedAudioSeconds, 0.50, 1e-9);
    assertClose(preSeek.unwrappedSteps, 10.0, 1e-9);
    assertClose(preSeek.timelineSteps, 6.0, 1e-9);

    // 3. Playing seek BACKWARDS to step 2 (before loopStart=4) at t = preSeek time:
    const seekTime = h.ctx.currentTime;
    const eventsBeforeSeek = h.events.length;
    h.transport.seek(2 * 0.125);
    const rightAfterSeek = { ...h.transport.getState() };
    assertClose(rightAfterSeek.timelineSteps, 2.0, 1e-9);
    assertClose(rightAfterSeek.timelineSeconds, 0.25, 1e-9);
    assertClose(rightAfterSeek.positionSeconds, 0.25, 1e-9);
    assert.ok(rightAfterSeek.elapsedAudioSeconds >= preSeek.elapsedAudioSeconds - 1e-12);
    assert.ok(rightAfterSeek.unwrappedSteps >= preSeek.unwrappedSteps - 1e-12);

    // Pump forward from seekTime: post-seek events start at timeline=2, then re-enter loop [4, 8):
    h.pumpUntil(seekTime + 0.005 + 0.50);
    const postSeekEvents = h.events.slice(eventsBeforeSeek);
    assert.deepEqual(
      postSeekEvents.slice(0, 5).map(e => e.timelineStepFromBarAndStep),
      [2, 3, 4, 5, 6],
    );
    // Ensure monotonic absoluteStep across seek (no duplicate absoluteStep):
    for (let i = 1; i < h.events.length; i += 1) {
      assert.ok(h.events[i].absoluteStep > h.events[i - 1].absoluteStep, 'absoluteStep monotonic across playing seek');
    }

    // 4. Stop/reset clears all active playback counters while preserving loop/tempo configuration:
    h.transport.stop();
    const stopped = h.transport.getState();
    assert.equal(stopped.playing, false);
    assert.equal(stopped.timelineSteps, 0);
    assert.equal(stopped.unwrappedSteps, 0);
    assert.equal(stopped.elapsedAudioSeconds, 0);
    assert.equal(stopped.timelineSeconds, 0);
    assert.equal(stopped.positionSeconds, 0);
    assert.equal(stopped.step, 0);
    assert.equal(stopped.bar, 1);
    assert.deepEqual(h.transport.getSongLoop(), { startStep: 4, endStep: 8 });
  });

  it('live setSongLoop changes wrap boundary cleanly without breaking monotonicity', () => {
    const h = createHarness({
      bpm: 120,
      mode: 'song',
      lookAheadSeconds: 0.05,
      songLoop: { startStep: 0, endStep: 8 },
    });

    h.transport.start();
    h.pumpUntil(START_LEAD_SECONDS + 0.25); // step 2 scheduled, next is step 3

    // Shrink loop end from 8 to 4 while playing at step 2:
    h.transport.setSongLoop({ startStep: 0, endStep: 4 });
    h.pumpUntil(START_LEAD_SECONDS + 0.75);

    // Should wrap cleanly at 4 -> 0 instead of running to 8:
    assert.deepEqual(
      h.events.slice(0, 7).map(e => e.timelineStepFromBarAndStep),
      [0, 1, 2, 3, 0, 1, 2],
    );

    // Disable loop live while at step 2 -> continues linearly past 4:
    h.transport.setSongLoop(null);
    h.pumpUntil(START_LEAD_SECONDS + 1.25);
    assert.deepEqual(
      h.events.slice(4, 11).map(e => e.timelineStepFromBarAndStep),
      [0, 1, 2, 3, 4, 5, 6],
    );
  });
});

describe('Phase 16B Stage 1 — AudioEngine.setPlaylistLoop & positionSeconds compatibility', () => {
  it('AudioEngine forwards bar-anchored playlistLoop quantized to active meter steps', () => {
    const eng = audioEngine as unknown as Record<string, any>;
    const saved = {
      ctx: eng.ctx,
      transport: eng.transport,
      meter: eng.meter,
      bpm: eng.bpm,
      playlistLoop: eng.playlistLoop,
    };
    try {
      const ctx = new FakeAudioContext();
      eng.ctx = ctx;
      eng.bpm = 120;
      eng.meter = [4, 4];
      eng.transport = new AudioClockTransport(ctx as unknown as AudioContext);

      audioEngine.setPlaylistLoop({ enabled: true, startBar: 1.5, endBar: 3.25 });
      assert.deepEqual((eng.transport as AudioClockTransport).getSongLoop(), { startStep: 24, endStep: 52 });

      // Meter change remaps bar-anchored loop steps automatically (3/4 = 12 steps/bar):
      audioEngine.setTimeSignature([3, 4]);
      assert.deepEqual((eng.transport as AudioClockTransport).getSongLoop(), { startStep: 18, endStep: 39 });

      // Disabling clears transport loop cleanly:
      audioEngine.setPlaylistLoop({ enabled: false, startBar: 1.5, endBar: 3.25 });
      assert.equal((eng.transport as AudioClockTransport).getSongLoop(), null);

      // Verify getTransportMusicalPosition preserves positionSeconds === timelineSeconds + step coords:
      const tr = eng.transport as AudioClockTransport;
      tr.setBpm(120);
      tr.seek(1.5); // 12 steps
      const pos = audioEngine.getTransportMusicalPosition();
      assertClose(pos.positionSeconds, 1.5);
      assertClose(pos.timelineSeconds, 1.5);
      assertClose(pos.timelineSteps, 12);
      assertClose(pos.positionSteps, 12);
      assertClose(pos.elapsedAudioSeconds, 0);

      // Compatibility clockOrigin getter matches legacy start-lead / tempo-grid origin:
      tr.seek(0);
      tr.start();
      assertClose((tr as unknown as { clockOrigin: number }).clockOrigin, ctx.currentTime + START_LEAD_SECONDS);
      tr.stop();
      assertClose((tr as unknown as { clockOrigin: number }).clockOrigin, 0);

      // Pure resolver quantization check across meters:
      assert.deepEqual(resolveSongLoopStepRange({ enabled: true, startBar: 0.25, endBar: 1 }, [4, 4]), { startStep: 4, endStep: 16 });
      assert.deepEqual(resolveSongLoopStepRange({ enabled: true, startBar: 0.5, endBar: 1.5 }, [7, 8]), { startStep: 7, endStep: 21 });
    } finally {
      eng.ctx = saved.ctx;
      eng.transport = saved.transport;
      eng.meter = saved.meter;
      eng.bpm = saved.bpm;
      eng.playlistLoop = saved.playlistLoop;
    }
  });

  it('AudioEngine stopped seek parks beyond loopEnd while playing seek jumps to loopStart for clips & automation', () => {
    const eng = audioEngine as unknown as Record<string, any>;
    const saved = {
      ctx: eng.ctx,
      transport: eng.transport,
      meter: eng.meter,
      bpm: eng.bpm,
      playlistLoop: eng.playlistLoop,
      isPlaying: eng.isPlaying,
      activePlayMode: eng.activePlayMode,
      activeClips: eng.activeClips,
      retriggerAudioClipsAtPosition: eng.retriggerAudioClipsAtPosition,
      rebaseAutomationAtPosition: eng.rebaseAutomationAtPosition,
      stopActivePlaybackAudio: eng.stopActivePlaybackAudio,
    };
    try {
      const ctx = new FakeAudioContext();
      eng.ctx = ctx;
      eng.bpm = 120;
      eng.meter = [4, 4];
      eng.activePlayMode = 'song';
      eng.activeClips = [{ id: 'c1', trackIndex: 0, startBar: 0, lengthBars: 4, type: 'pattern', color: '#fff', name: 'A' }];
      const tr = new AudioClockTransport(ctx as unknown as AudioContext);
      tr.setBpm(120);
      tr.setMode('song');
      eng.transport = tr;
      audioEngine.setPlaylistLoop({ enabled: true, startBar: 1, endBar: 2 }); // [16, 32) steps = [2s, 4s)

      // 1. Stopped seek beyond loopEnd (bar 3 = 48 steps = 6.0s): parks cleanly
      eng.isPlaying = false;
      audioEngine.seek(6.0);
      assertClose(tr.getState().timelineSteps, 48);
      assertClose(tr.getState().timelineSeconds, 6.0);
      assert.equal(tr.getState().playing, false);

      // 2. Playing seek at or beyond loopEnd jumps transport AND clip/automation rebase to loopStart (2.0s)
      const retriggered: number[] = [];
      const rebased: number[] = [];
      eng.stopActivePlaybackAudio = () => {};
      eng.retriggerAudioClipsAtPosition = (pos: number) => retriggered.push(pos);
      eng.rebaseAutomationAtPosition = (pos: number) => rebased.push(pos);

      tr.start(); // from stopped 48 (>= 32) jumps immediately to loopStart = 16 steps (2.0s)
      assertClose(tr.getState().unwrappedSteps, 16);
      eng.isPlaying = true;
      audioEngine.seek(6.0); // beyond loopEnd while playing
      assertClose(tr.getState().timelineSteps, 16);
      assertClose(tr.getState().timelineSeconds, 2.0);
      assert.deepEqual(retriggered, [2.0]);
      assert.deepEqual(rebased, [2.0]);
    } finally {
      eng.stopActivePlaybackAudio = saved.stopActivePlaybackAudio;
      eng.retriggerAudioClipsAtPosition = saved.retriggerAudioClipsAtPosition;
      eng.rebaseAutomationAtPosition = saved.rebaseAutomationAtPosition;
      eng.activeClips = saved.activeClips;
      eng.activePlayMode = saved.activePlayMode;
      eng.isPlaying = saved.isPlaying;
      eng.ctx = saved.ctx;
      eng.transport = saved.transport;
      eng.meter = saved.meter;
      eng.bpm = saved.bpm;
      eng.playlistLoop = saved.playlistLoop;
    }
  });
});

describe('Phase 16B Stage 1 — Song loop wrap lifecycle events', () => {
  it('distinguishes lookahead scheduling from actual AudioContext boundary and emits each wrap at most once with exact wrapAudioTime', () => {
    const h = createHarness({
      bpm: 120,
      mode: 'song',
      lookAheadSeconds: 0.1,
      scheduleIntervalMs: 25,
      songLoop: { startStep: 0, endStep: 4 },
    });

    const expectedStep3Time = START_LEAD_SECONDS + 3 * 0.125; // 0.405 s
    const expectedWrap1Time = START_LEAD_SECONDS + 4 * 0.125; // 0.530 s
    const expectedWrap2Time = START_LEAD_SECONDS + 8 * 0.125; // 1.030 s

    h.transport.start();
    // Pump just before step 3 enters lookahead (horizon = 0.390 < 0.405)
    h.pumpUntil(expectedStep3Time - 0.115);
    assert.equal(h.wrapEvents.length, 0, 'no wrap scheduled before boundary segment commits in lookahead');

    // Pump past step 3 entering lookahead (horizon = 0.410 >= 0.405) without reaching wrap1 (0.530 s)
    h.pumpOnceAt(expectedStep3Time - 0.095);
    const scheduled1 = h.wrapEvents.filter((e) => e.kind === 'scheduled');
    const boundariesBefore1 = h.wrapEvents.filter((e) => e.kind === 'boundary');
    assert.equal(scheduled1.length, 1, 'wrap 1 scheduled once in lookahead');
    assert.equal(boundariesBefore1.length, 0, 'boundary callback must NOT fire before AudioContext reaches wrapAudioTime');
    assert.equal(scheduled1[0].wrapId, 1);
    assertClose(scheduled1[0].wrapAudioTime, expectedWrap1Time, 1e-12);
    assert.equal(scheduled1[0].fromTimelineStep, 4);
    assert.equal(scheduled1[0].toTimelineStep, 0);
    assert.equal(scheduled1[0].unwrappedStep, 4);
    assert.equal(scheduled1[0].loopStartStep, 0);
    assert.equal(scheduled1[0].loopEndStep, 4);
    assert.ok(scheduled1[0].deliveryClockTime < scheduled1[0].wrapAudioTime, 'scheduled delivery occurs ahead of wrapAudioTime');

    // Repeated ticks/reads while still before 0.530 s must not duplicate scheduled or boundary
    h.pumpOnceAt(expectedWrap1Time - 0.02);
    h.transport.getState();
    assert.equal(h.wrapEvents.filter((e) => e.kind === 'scheduled').length, 1);
    assert.equal(h.wrapEvents.filter((e) => e.kind === 'boundary').length, 0);

    // Cross slightly past wrapAudioTime (0.537 s) -> boundary delivers exact wrapAudioTime (0.530 s), not deliveryClockTime (0.537 s)
    h.pumpOnceAt(expectedWrap1Time + 0.007);
    h.transport.getState(); // repeated read after boundary must not duplicate boundary event
    const boundariesAfter1 = h.wrapEvents.filter((e) => e.kind === 'boundary');
    assert.equal(boundariesAfter1.length, 1, 'boundary fires exactly once');
    assert.equal(boundariesAfter1[0].wrapId, scheduled1[0].wrapId);
    assertClose(boundariesAfter1[0].wrapAudioTime, expectedWrap1Time, 1e-12);
    assert.ok(boundariesAfter1[0].deliveryClockTime > boundariesAfter1[0].wrapAudioTime);

    // Pump across wrap 2 as well and verify distinct monotonic wrapId and zero duplicate emissions
    h.pumpUntil(expectedWrap2Time + 0.02);
    const allScheduled = h.wrapEvents.filter((e) => e.kind === 'scheduled');
    const allBoundaries = h.wrapEvents.filter((e) => e.kind === 'boundary');
    const allCancelled = h.wrapEvents.filter((e) => e.kind === 'cancelled');
    assert.equal(allCancelled.length, 0);
    assert.deepEqual(allScheduled.map((e) => e.wrapId), [1, 2]);
    assert.deepEqual(allBoundaries.map((e) => e.wrapId), [1, 2]);
    assertClose(allScheduled[1].wrapAudioTime, expectedWrap2Time, 1e-12);
    assertClose(allBoundaries[1].wrapAudioTime, expectedWrap2Time, 1e-12);
  });

  it('cancels pending wrap on seek() before boundary and never subsequently emits onSongLoopBoundary for cancelled wrapId', () => {
    const h = createHarness({
      bpm: 120,
      mode: 'song',
      lookAheadSeconds: 0.1,
      scheduleIntervalMs: 25,
      songLoop: { startStep: 0, endStep: 4 },
    });

    const wrap1Time = START_LEAD_SECONDS + 4 * 0.125; // 0.530 s
    h.transport.start();
    h.pumpOnceAt(wrap1Time - 0.05); // step 0 (post-wrap) + wrap 1 committed in lookahead
    const scheduledBeforeSeek = h.wrapEvents.filter((e) => e.kind === 'scheduled');
    assert.equal(scheduledBeforeSeek.length, 1);
    const cancelledId = scheduledBeforeSeek[0].wrapId;

    // Seek to step 1 at t = 0.490 s (before wrap1Time 0.530 s)
    h.ctx.currentTime = wrap1Time - 0.04;
    h.transport.seek(0.125); // 1 step @ 120 BPM

    const cancelled = h.wrapEvents.filter((e) => e.kind === 'cancelled');
    assert.equal(cancelled.length, 1);
    assert.equal(cancelled[0].wrapId, cancelledId);
    assert.equal(cancelled[0].reason, 'seek');
    assertClose(cancelled[0].wrapAudioTime, wrap1Time, 1e-12);

    // Advance well past the old wrap1Time (0.530 s) and through the post-seek wrap
    h.pumpUntil(wrap1Time + 0.50);
    const boundaries = h.wrapEvents.filter((e) => e.kind === 'boundary');
    assert.ok(boundaries.length >= 1, 'post-seek wrap reaches boundary cleanly');
    assert.ok(
      boundaries.every((b) => b.wrapId !== cancelledId),
      'cancelled wrapId must NEVER emit onSongLoopBoundary',
    );
    assert.ok(boundaries[0].wrapId > cancelledId);
  });

  it('cancels pending wrap on stop() / pause before boundary without ever firing boundary, while flushing already-reached boundaries', () => {
    const h = createHarness({
      bpm: 120,
      mode: 'song',
      lookAheadSeconds: 0.1,
      scheduleIntervalMs: 25,
      songLoop: { startStep: 0, endStep: 4 },
    });

    const wrap1Time = START_LEAD_SECONDS + 4 * 0.125; // 0.530 s
    h.transport.start();
    h.pumpOnceAt(wrap1Time - 0.05);
    const scheduled1 = h.wrapEvents.filter((e) => e.kind === 'scheduled');
    assert.equal(scheduled1.length, 1);

    // Pause before boundary -> cancels with 'stop'
    h.ctx.currentTime = wrap1Time - 0.02;
    h.transport.stop(false);
    const cancelledOnPause = h.wrapEvents.filter((e) => e.kind === 'cancelled');
    assert.equal(cancelledOnPause.length, 1);
    assert.equal(cancelledOnPause[0].wrapId, scheduled1[0].wrapId);
    assert.equal(cancelledOnPause[0].reason, 'stop');

    // Advance AudioContext clock across old wrap1Time while paused, then resume -> old wrap must never emit boundary
    h.ctx.currentTime = wrap1Time + 0.25;
    assert.equal(h.wrapEvents.filter((e) => e.kind === 'boundary').length, 0);
    h.transport.start();
    const postResumeBoundaryTarget = h.ctx.currentTime + 0.50;
    h.pumpUntil(postResumeBoundaryTarget);

    const boundaries = h.wrapEvents.filter((e) => e.kind === 'boundary');
    assert.ok(boundaries.length >= 1);
    assert.ok(boundaries.every((b) => b.wrapId !== scheduled1[0].wrapId));

    // Stop AFTER a later wrap boundary has already been reached -> boundary fires before stop, NOT cancelled
    const scheduledLater = h.wrapEvents.filter((e) => e.kind === 'scheduled');
    const latestScheduled = scheduledLater[scheduledLater.length - 1];
    if (h.ctx.currentTime < latestScheduled.wrapAudioTime) {
      h.ctx.currentTime = latestScheduled.wrapAudioTime;
    }
    h.transport.stop(true);
    const boundariesAtStop = h.wrapEvents.filter((e) => e.kind === 'boundary' && e.wrapId === latestScheduled.wrapId);
    const cancelledAtStop = h.wrapEvents.filter((e) => e.kind === 'cancelled' && e.wrapId === latestScheduled.wrapId);
    assert.equal(boundariesAtStop.length, 1, 'already-reached wrap emits boundary rather than cancellation');
    assert.equal(cancelledAtStop.length, 0);
  });

  it('cancels/reschedules uncommitted wrap on live setSongLoop() expansion, replacement, and setMode("pat")', () => {
    // 1. Expansion before post-wrap step commits -> cancels pending wrap cleanly without wrapping
    {
      const h = createHarness({
        bpm: 120,
        mode: 'song',
        lookAheadSeconds: 0.05,
        scheduleIntervalMs: 25,
        songLoop: { startStep: 0, endStep: 4 },
      });

      const lead = Math.min(START_LEAD_SECONDS, 0.05 * 0.5); // 0.025 s
      const oldWrapTime = lead + 4 * 0.125; // 0.525 s
      h.transport.start();
      // At t = 0.400, step 3 (0.400) is committed, wrap 1 (4 -> 0 @ 0.525) is scheduled in lookahead/segment,
      // while post-wrap step at 0.525 has NOT yet committed to onStep (horizon = 0.450 < 0.525).
      h.pumpUntil(0.400);
      const scheduledBefore = h.wrapEvents.filter((e) => e.kind === 'scheduled');
      assert.equal(scheduledBefore.length, 1);
      const wrap1Id = scheduledBefore[0].wrapId;

      h.transport.setSongLoop({ startStep: 0, endStep: 8 });
      const cancelled = h.wrapEvents.filter((e) => e.kind === 'cancelled');
      assert.equal(cancelled.length, 1);
      assert.equal(cancelled[0].wrapId, wrap1Id);
      assert.equal(cancelled[0].reason, 'loop-change');

      // Pump past oldWrapTime (0.525) through the expanded wrap at step 8 (1.025)
      h.pumpUntil(lead + 8 * 0.125 + 0.02);
      assert.ok(
        h.events.some((e) => e.step === 4 && e.bar === 1 && Math.abs(e.audioTime - oldWrapTime) <= 1e-12),
        'expanded loop plays step 4 linearly at old wrap time without wrapping',
      );
      const boundaries = h.wrapEvents.filter((e) => e.kind === 'boundary');
      assert.ok(boundaries.every((b) => b.wrapId !== wrap1Id), 'invalidated wrap never emits boundary');
      assert.equal(boundaries.length, 1);
      assert.equal(boundaries[0].fromTimelineStep, 8);
      assert.equal(boundaries[0].toTimelineStep, 0);
    }

    // 2. Replacement of loopStart before post-wrap step commits -> cancels old wrap and schedules replacement wrap
    {
      const h = createHarness({
        bpm: 120,
        mode: 'song',
        lookAheadSeconds: 0.05,
        scheduleIntervalMs: 25,
        songLoop: { startStep: 0, endStep: 4 },
      });

      const lead = Math.min(START_LEAD_SECONDS, 0.05 * 0.5); // 0.025 s
      const wrapTime = lead + 4 * 0.125; // 0.525 s
      h.transport.start();
      h.pumpUntil(0.400);
      const firstId = h.wrapEvents.find((e) => e.kind === 'scheduled')?.wrapId;
      assert.equal(firstId, 1);

      // Update startStep 0 -> 2 while endStep remains 4: cancels wrap 1 and schedules wrap 2 (4 -> 2 @ 0.525)
      h.transport.setSongLoop({ startStep: 2, endStep: 4 });
      const cancelled = h.wrapEvents.filter((e) => e.kind === 'cancelled');
      const scheduled = h.wrapEvents.filter((e) => e.kind === 'scheduled');
      assert.equal(cancelled.length, 1);
      assert.equal(cancelled[0].wrapId, 1);
      assert.equal(cancelled[0].reason, 'loop-change');
      assert.equal(scheduled.length, 2);
      assert.equal(scheduled[1].wrapId, 2);
      assert.equal(scheduled[1].toTimelineStep, 2);
      assertClose(scheduled[1].wrapAudioTime, wrapTime, 1e-12);

      h.pumpUntil(wrapTime + 0.02);
      const boundaries = h.wrapEvents.filter((e) => e.kind === 'boundary');
      assert.deepEqual(boundaries.map((b) => b.wrapId), [2]);
      assert.ok(
        h.events.some((e) => e.step === 2 && e.bar === 1 && Math.abs(e.audioTime - wrapTime) <= 1e-12),
        'onStep plays new loopStart 2 at exact wrap time',
      );
    }

    // 3. Mode switch song -> pat before post-wrap step commits cancels with 'mode-change'
    {
      const h = createHarness({
        bpm: 120,
        mode: 'song',
        lookAheadSeconds: 0.05,
        scheduleIntervalMs: 25,
        songLoop: { startStep: 0, endStep: 4 },
      });

      h.transport.start();
      h.pumpUntil(0.400);
      assert.equal(h.wrapEvents.filter((e) => e.kind === 'scheduled').length, 1);

      h.transport.setMode('pat');
      const cancelled = h.wrapEvents.filter((e) => e.kind === 'cancelled');
      assert.equal(cancelled.length, 1);
      assert.equal(cancelled[0].reason, 'mode-change');

      h.pumpUntil(0.65);
      assert.equal(h.wrapEvents.filter((e) => e.kind === 'boundary').length, 0);
      assert.ok(h.events.some((e) => e.step === 4 && e.bar === 1), 'continues linearly in Pattern mode');
    }
  });

  it('reconciles pending uncommitted wrap timestamp on live setBpm() via tempo-change cancel + reschedule', () => {
    const h = createHarness({
      bpm: 120,
      mode: 'song',
      lookAheadSeconds: 0.05,
      scheduleIntervalMs: 25,
      songLoop: { startStep: 0, endStep: 4 },
    });

    const lead = Math.min(START_LEAD_SECONDS, 0.05 * 0.5); // 0.025 s
    const oldWrapTime = lead + 4 * 0.125; // 0.525 s
    const newWrapTime = lead + 3 * 0.125 + 0.0625; // 0.4625 s

    h.transport.start();
    // At t = 0.400, step 3 (0.400) is committed; old wrap @ 0.525 is pending & uncommitted (0.450 < 0.525)
    h.pumpUntil(0.400);
    const oldScheduled = h.wrapEvents.filter((e) => e.kind === 'scheduled');
    assert.equal(oldScheduled.length, 1);
    assertClose(oldScheduled[0].wrapAudioTime, oldWrapTime, 1e-12);

    // Double BPM to 240 -> segment after 0.400 uses 0.0625s/step -> new wrap moves earlier to 0.4625 s!
    h.transport.setBpm(240);
    const cancelled = h.wrapEvents.filter((e) => e.kind === 'cancelled');
    const scheduled = h.wrapEvents.filter((e) => e.kind === 'scheduled');
    assert.equal(cancelled.length, 1);
    assert.equal(cancelled[0].wrapId, oldScheduled[0].wrapId);
    assert.equal(cancelled[0].reason, 'tempo-change');
    assert.equal(scheduled.length, 2);
    assertClose(scheduled[1].wrapAudioTime, newWrapTime, 1e-12);

    h.pumpUntil(0.48);
    const boundaries = h.wrapEvents.filter((e) => e.kind === 'boundary');
    assert.equal(boundaries.length, 1);
    assert.equal(boundaries[0].wrapId, scheduled[1].wrapId);
    assertClose(boundaries[0].wrapAudioTime, newWrapTime, 1e-12);
  });
});

describe('Phase 16B Stage 1 — ClockSegment compaction stress test', () => {
  it('keeps ClockSegment history bounded across 300+ repeated 1-step wraps while preserving strict timestamps, unwrapped steps, elapsed seconds, and live BPM transitions', () => {
    const h = createHarness({
      bpm: 120,
      mode: 'song',
      lookAheadSeconds: 0.1,
      scheduleIntervalMs: 25,
      songLoop: { startStep: 0, endStep: 1 },
    });

    h.transport.start();
    let maxSegmentsAt120 = h.transport.getClockSegments().length;
    let prevElapsed = -Infinity;
    let prevUnwrapped = -Infinity;

    // Phase 1: 150 one-step wraps at 120 BPM (0.125s/step)
    const phase1End = START_LEAD_SECONDS + 150 * 0.125;
    while (h.ctx.currentTime < phase1End - 1e-12) {
      h.pumpOnceAt(Math.min(phase1End, Number((h.ctx.currentTime + 0.015).toFixed(12))));
      const st = h.transport.getState();
      assert.ok(st.elapsedAudioSeconds >= prevElapsed - 1e-12, 'elapsedAudioSeconds must remain monotonic');
      assert.ok(st.unwrappedSteps >= prevUnwrapped - 1e-12, 'unwrappedSteps must remain monotonic');
      prevElapsed = st.elapsedAudioSeconds;
      prevUnwrapped = st.unwrappedSteps;
      maxSegmentsAt120 = Math.max(maxSegmentsAt120, h.transport.getClockSegments().length);
    }

    assert.ok(maxSegmentsAt120 <= 3, `expected bounded segment count <= 3 at 120 BPM, got ${maxSegmentsAt120}`);
    assert.ok(h.events.length >= 150);

    // Phase 2: Mid-stream BPM jump to 240 BPM (0.0625s/step) for 100 wraps (tests lookahead + BPM change after compaction)
    const eventsBefore240 = h.events.length;
    h.transport.setBpm(240);
    const phase2Duration = 100 * 0.0625;
    const phase2End = Number((h.ctx.currentTime + phase2Duration).toFixed(12));
    let maxSegmentsAt240 = h.transport.getClockSegments().length;
    while (h.ctx.currentTime < phase2End - 1e-12) {
      h.pumpOnceAt(Math.min(phase2End, Number((h.ctx.currentTime + 0.01).toFixed(12))));
      const st = h.transport.getState();
      assert.ok(st.elapsedAudioSeconds >= prevElapsed - 1e-12);
      assert.ok(st.unwrappedSteps >= prevUnwrapped - 1e-12);
      prevElapsed = st.elapsedAudioSeconds;
      prevUnwrapped = st.unwrappedSteps;
      maxSegmentsAt240 = Math.max(maxSegmentsAt240, h.transport.getClockSegments().length);
    }

    assert.ok(maxSegmentsAt240 <= 4, `expected bounded segment count <= 4 at 240 BPM, got ${maxSegmentsAt240}`);
    assert.ok(h.events.length > eventsBefore240 + 95);

    // Phase 3: High-tempo 480 BPM (0.03125s/step) for another 100+ wraps, then slow back down to 90 BPM
    h.transport.setBpm(480);
    const phase3End = Number((h.ctx.currentTime + 3.2).toFixed(12));
    let maxSegmentsAt480 = h.transport.getClockSegments().length;
    while (h.ctx.currentTime < phase3End - 1e-12) {
      h.pumpOnceAt(Math.min(phase3End, Number((h.ctx.currentTime + 0.012).toFixed(12))));
      const st = h.transport.getState();
      assert.ok(st.elapsedAudioSeconds >= prevElapsed - 1e-12);
      assert.ok(st.unwrappedSteps >= prevUnwrapped - 1e-12);
      prevElapsed = st.elapsedAudioSeconds;
      prevUnwrapped = st.unwrappedSteps;
      maxSegmentsAt480 = Math.max(maxSegmentsAt480, h.transport.getClockSegments().length);
    }
    assert.ok(maxSegmentsAt480 <= 6, `expected bounded segment count <= 6 at 480 BPM, got ${maxSegmentsAt480}`);

    h.transport.setBpm(90);
    const phase4Start = h.ctx.currentTime;
    h.pumpUntil(phase4Start + 1.0, 0.02);

    // Flush remaining committed boundary events by pumping slightly further, verify final segment tail
    const totalWrapsScheduled = h.wrapEvents.filter((e) => e.kind === 'scheduled').length;
    assert.ok(totalWrapsScheduled >= 340, `expected > 340 loop wraps across stress run, got ${totalWrapsScheduled}`);
    assert.ok(
      h.transport.getClockSegments().length <= 4,
      `segment history stayed strictly bounded (${h.transport.getClockSegments().length}) after ${totalWrapsScheduled} wraps`,
    );

    // Verify zero skipped/duplicated unwrapped steps, exact step 0 timeline containment, and strictly increasing audioTimes
    assert.equal(h.events[0].absoluteStep, 0);
    for (let i = 0; i < h.events.length; i += 1) {
      assert.equal(h.events[i].step, 0);
      assert.equal(h.events[i].bar, 1);
      assert.equal(h.events[i].absoluteStep, i, `step index ${i} must stay continuous across compaction & BPM transitions`);
      if (i > 0) {
        assert.ok(
          h.events[i].audioTime > h.events[i - 1].audioTime,
          `audioTime strictly increasing at event ${i}: ${h.events[i - 1].audioTime} -> ${h.events[i].audioTime}`,
        );
      }
    }

    // Verify exact wrap lifecycle parity (ignoring only wraps still sitting in future lookahead or replaced on BPM boundary)
    const boundaries = h.wrapEvents.filter((e) => e.kind === 'boundary');
    const cancelled = h.wrapEvents.filter((e) => e.kind === 'cancelled');
    assert.ok(boundaries.length >= 340);
    assert.ok(cancelled.every((c) => c.reason === 'tempo-change'));
    const boundaryIds = new Set(boundaries.map((b) => b.wrapId));
    for (const c of cancelled) {
      assert.ok(!boundaryIds.has(c.wrapId), `cancelled wrapId ${c.wrapId} must never emit boundary`);
    }
    for (let i = 1; i < boundaries.length; i += 1) {
      assert.ok(boundaries[i].wrapId > boundaries[i - 1].wrapId);
      assert.ok(boundaries[i].wrapAudioTime > boundaries[i - 1].wrapAudioTime);
    }

    const finalState = h.transport.getState();
    assertClose(finalState.elapsedAudioSeconds, h.ctx.currentTime - START_LEAD_SECONDS, 1e-9);
    assert.ok(
      finalState.timelineSteps >= 0 && finalState.timelineSteps < 1,
      `timelineSteps must stay inside [0, 1), got ${finalState.timelineSteps}`,
    );
    assert.ok(finalState.unwrappedSteps >= 350, `expected unwrappedSteps >= 350, got ${finalState.unwrappedSteps}`);
    assertClose(finalState.timelineSeconds, finalState.timelineSteps * (60 / 90 / 4), 1e-9);
  });
});
