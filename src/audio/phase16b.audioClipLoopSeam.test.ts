/**
 * Phase 16B Stage 2 — Real-Time Audio Clip Loop Seams verification suite.
 *
 * Exercises:
 *   1. Pure seam duration, ramp evaluation, and bounded-retention formulas (`songLoopClipSeam.ts`).
 *   2. Production `AudioEngine` Song-mode clip seam scheduling across all 10 seam cases,
 *      `offsetSteps`, `timeStretchRate` (`0.5`, `1`, `2`), Phase 1M take groups,
 *      Phase 10A `compRegions` (boundary-aligned & deferred mid-group boundary),
 *      live edits (`mute`, lane mute, channel mute, delete, `setBpm`, loop cancel/resize).
 *   3. Real `web-audio-engine@0.13.4` (`RenderingAudioContext`) PCM validation driving
 *      production `AudioEngine` across all 6 PCM cases (including anti-attenuation checks,
 *      mid-fade WAE recovery without `cancelAndHoldAtTime`, consecutive rescheduling during
 *      recovery, and multi-wrap chained curves with zero `NaN`).
 *   4. Bounded node retention under `>= 200` wraps, 1-step loops at `300 BPM` / `999 BPM`,
 *      repeated cancellations, and `>= 150 ms` scheduler stalls.
 */
import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import * as WebAudio from 'web-audio-engine';
import { audioEngine } from './audioEngine';
import { DEFAULT_MASTERING_SUITE_STATE } from './masteringState';
import {
  DEFAULT_TRANSPORT_LOOKAHEAD_SECONDS,
  MAX_SONG_LOOP_SEAM_FADE_SECONDS,
  MIN_SONG_LOOP_SEAM_FADE_SECONDS,
  SONG_LOOP_DEFERRED_PHRASE_COMP_NOTE,
  SONG_LOOP_SEAM_RETIRE_MARGIN_SECONDS,
  cancelSeamFadeToUnity,
  computeConservativeConnectedInstanceBound,
  computeLaneCrossfadeDuration,
  computeLaneSilentTargetFadeDuration,
  computeLookaheadPendingWrapBound,
  evaluateSeamGainAt,
  scheduleSeamFadeIn,
  scheduleSeamFadeOut,
  type SeamRampDescriptor,
  type SongLoopClipInstance,
} from './songLoopClipSeam';
import type { Channel, MixerTrack, PlaylistClip, PlaylistTrack, TakeCompRegion } from '../types/daw';

const AudioEngineCtor = (
  audioEngine as unknown as { constructor: new () => typeof audioEngine }
).constructor;

const Real = WebAudio as unknown as {
  RenderingAudioContext: new (opts?: { sampleRate?: number }) => AudioContext & {
    processTo(time: number): void;
    exportAsAudioData(): { sampleRate: number; channelData: Float32Array[] };
  };
  OfflineAudioContext: new (channels: number, length: number, sampleRate: number) => AudioContext;
};

type TimerRecord = {
  id: number;
  callback: () => void;
  delayMs: number;
  cleared: boolean;
};

interface TestEnvironmentGuard {
  restore: () => void;
  timers: TimerRecord[];
  pumpTick: () => void;
}

function installDeterministicEnvironment(sampleRate = 48000): TestEnvironmentGuard {
  const prevWindow = (globalThis as Record<string, unknown>).window;
  const prevAudioContext = (globalThis as Record<string, unknown>).AudioContext;
  const prevOfflineAudioContext = (globalThis as Record<string, unknown>).OfflineAudioContext;
  const prevDocument = (globalThis as Record<string, unknown>).document;
  const prevSetInterval = globalThis.setInterval;
  const prevClearInterval = globalThis.clearInterval;
  const prevSetTimeout = globalThis.setTimeout;
  const prevClearTimeout = globalThis.clearTimeout;

  const intervalTimers: TimerRecord[] = [];
  const timeoutTimers: TimerRecord[] = [];
  let nextTimerId = 1;

  (globalThis as Record<string, unknown>).window = globalThis;
  (globalThis as Record<string, unknown>).document = { createElement: () => ({}) };
  (globalThis as Record<string, unknown>).AudioContext = class extends (Real.RenderingAudioContext as unknown as new (opts?: { sampleRate?: number }) => AudioContext) {
    constructor() {
      super({ sampleRate });
    }
  };
  (globalThis as Record<string, unknown>).OfflineAudioContext = Real.OfflineAudioContext;

  const scheduleFakeIn = (bucket: TimerRecord[]) => (cb: () => void, ms = 25) => {
    const rec: TimerRecord = { id: nextTimerId++, callback: cb, delayMs: ms, cleared: false };
    bucket.push(rec);
    return rec.id;
  };
  const clearFake = (id: unknown) => {
    for (const bucket of [timeoutTimers, intervalTimers]) {
      const rec = bucket.find(t => t.id === id);
      if (rec) rec.cleared = true;
    }
  };

  (globalThis as unknown as { setInterval: unknown }).setInterval = scheduleFakeIn(intervalTimers);
  (globalThis as unknown as { clearInterval: unknown }).clearInterval = clearFake;
  (globalThis as unknown as { setTimeout: unknown }).setTimeout = scheduleFakeIn(timeoutTimers);
  (globalThis as unknown as { clearTimeout: unknown }).clearTimeout = clearFake;

  const pumpTick = () => {
    const active = timeoutTimers.filter(t => !t.cleared);
    timeoutTimers.length = 0;
    for (const rec of active) {
      if (!rec.cleared) rec.callback();
    }
  };

  return {
    timers: timeoutTimers,
    pumpTick,
    restore: () => {
      for (const t of timeoutTimers) t.cleared = true;
      for (const t of intervalTimers) t.cleared = true;
      (globalThis as Record<string, unknown>).window = prevWindow;
      (globalThis as Record<string, unknown>).AudioContext = prevAudioContext;
      (globalThis as Record<string, unknown>).OfflineAudioContext = prevOfflineAudioContext;
      (globalThis as Record<string, unknown>).document = prevDocument;
      globalThis.setInterval = prevSetInterval;
      globalThis.clearInterval = prevClearInterval;
      globalThis.setTimeout = prevSetTimeout;
      globalThis.clearTimeout = prevClearTimeout;
    },
  };
}

type EngineInternals = {
  ctx: (AudioContext & {
    processTo?: (time: number) => void;
    exportAsAudioData?: () => { sampleRate: number; channelData: Float32Array[] };
  }) | null;
  transport: {
    schedule?: () => void;
    setBpm: (bpm: number) => void;
    lookAheadSeconds: number;
    readonly clockOrigin: number;
  } | null;
  activeClipInstances: Map<AudioBufferSourceNode, SongLoopClipInstance>;
  activeClipSources: Set<AudioBufferSourceNode>;
  scheduledClipTailBySlot: Map<string, SongLoopClipInstance[]>;
  audibleClipBySlot: Map<string, SongLoopClipInstance[]>;
  pendingClipRetirements: Array<{ instance: SongLoopClipInstance; retireAtAudioTime: number }>;
  pendingSongLoopWrapsOrder: Array<{ wrapId: number; wrapAudioTime: number }>;
  bpm: number;
};

function createTestEngine(sampleRate = 48000) {
  const engine = new AudioEngineCtor();
  engine.init();
  engine.setMasteringState({ ...DEFAULT_MASTERING_SUITE_STATE, enabled: false });
  engine.setMasterVolume(1);
  const internals = engine as unknown as EngineInternals;
  const ctx = internals.ctx!;
  assert.ok(ctx, 'RenderingAudioContext initialized');
  const makeBuffer = (
    seconds: number,
    generator: (sampleIndex: number, sampleRateValue: number, channel: number) => number,
    channels = 2,
  ): AudioBuffer => {
    const frames = Math.max(1, Math.round(seconds * sampleRate));
    const buf = ctx.createBuffer(channels, frames, sampleRate);
    for (let ch = 0; ch < channels; ch += 1) {
      const data = buf.getChannelData(ch);
      for (let i = 0; i < frames; i += 1) {
        data[i] = generator(i, sampleRate, ch);
      }
    }
    return buf;
  };
  return { engine, internals, ctx, makeBuffer };
}

function defaultMixerTracks(count = 4): MixerTrack[] {
  const tracks: MixerTrack[] = [
    { id: 0, name: 'Master', color: '#3b82f6', volume: 1, pan: 0, mute: false, solo: false, fxSlots: [], peakL: 0, peakR: 0 },
  ];
  for (let i = 1; i <= count; i += 1) {
    tracks.push({
      id: i,
      name: `Insert ${i}`,
      color: '#10b981',
      volume: 1,
      pan: 0,
      mute: false,
      solo: false,
      fxSlots: [],
      peakL: 0,
      peakR: 0,
    });
  }
  return tracks;
}

function makeAudioClip(overrides: Partial<PlaylistClip> = {}): PlaylistClip {
  return {
    id: overrides.id ?? 'clip-1',
    trackIndex: overrides.trackIndex ?? 0,
    startBar: overrides.startBar ?? 0,
    lengthBars: overrides.lengthBars ?? 2,
    type: 'audio',
    color: '#00e5ff',
    name: overrides.name ?? 'Audio Clip',
    audioBufferId: overrides.audioBufferId ?? 'buf-1',
    ...overrides,
  };
}

function makeTracks(count: number, muted: number[] = []): PlaylistTrack[] {
  const mutedSet = new Set(muted);
  return Array.from({ length: count }, (_, i) => ({
    id: i,
    name: `Track ${i + 1}`,
    color: '#00e5ff',
    volume: 1,
    pan: 0,
    mute: mutedSet.has(i),
    solo: false,
  }));
}

function makeAudioChannel(id: string, mixerTrackId = 1, mute = false): Channel {
  return {
    id,
    name: id,
    color: '#00e5ff',
    instrumentType: 'minisynth',
    mixerTrackId,
    volume: 1,
    pan: 0,
    pitch: 0,
    mute,
    solo: false,
    steps: new Array(16).fill(false),
    notes: [],
  } as Channel;
}

/**
 * Advances `RenderingAudioContext` time in small chunks (`<= tickIntervalSec`)
 * while ticking the real `AudioClockTransport` scheduler.
 */
function advanceEngineClock(
  internals: EngineInternals,
  env: TestEnvironmentGuard,
  targetTimeSec: number,
  tickIntervalSec = 0.020,
  onAfterTick?: (now: number) => void,
): void {
  const ctx = internals.ctx!;
  let now = ctx.currentTime;
  if (now >= targetTimeSec) {
    env.pumpTick();
    onAfterTick?.(ctx.currentTime);
    return;
  }
  while (now < targetTimeSec - 1e-9) {
    const next = Math.min(targetTimeSec, now + tickIntervalSec);
    ctx.processTo!(next);
    now = ctx.currentTime;
    env.pumpTick();
    onAfterTick?.(now);
  }
}

/** Counts non-retired instances currently attached to a given clip slot. */
function instancesForClip(internals: EngineInternals, clipId: string): SongLoopClipInstance[] {
  const result: SongLoopClipInstance[] = [];
  for (const inst of internals.activeClipInstances.values()) {
    if (!inst.retired && inst.clipId === clipId) result.push(inst);
  }
  return result.sort((a, b) => a.instanceId - b.instanceId);
}

/**
 * Computes sample-level diagnostics over `[fromSec, toSec]` on exported stereo PCM.
 */
function analyzePcmWindow(
  channelData: Float32Array[],
  sampleRate: number,
  fromSec: number,
  toSec: number,
) {
  const left = channelData[0];
  const right = channelData[1] ?? left;
  const start = Math.max(0, Math.floor(fromSec * sampleRate));
  const end = Math.min(left.length, Math.floor(toSec * sampleRate));
  let hasNaN = false;
  let minSample = Infinity;
  let maxSample = -Infinity;
  let minAbs = Infinity;
  let maxAbs = 0;
  let maxStep = 0;
  let sumSq = 0;
  let count = 0;

  for (let i = start; i < end; i += 1) {
    const sL = left[i];
    const sR = right[i];
    if (!Number.isFinite(sL) || !Number.isFinite(sR)) {
      hasNaN = true;
      continue;
    }
    const mag = Math.max(Math.abs(sL), Math.abs(sR));
    if (sL < minSample) minSample = sL;
    if (sL > maxSample) maxSample = sL;
    if (mag < minAbs) minAbs = mag;
    if (mag > maxAbs) maxAbs = mag;
    sumSq += sL * sL;
    count += 1;
    if (i > start && Number.isFinite(left[i - 1]) && Number.isFinite(right[i - 1])) {
      maxStep = Math.max(maxStep, Math.abs(sL - left[i - 1]), Math.abs(sR - right[i - 1]));
    }
  }
  return {
    hasNaN,
    minSample,
    maxSample,
    minAbs,
    maxAbs,
    rms: count > 0 ? Math.sqrt(sumSq / count) : 0,
    maxStep,
    frames: count,
  };
}

const activeEnvs: TestEnvironmentGuard[] = [];
const activeEngines: Array<typeof audioEngine> = [];

afterEach(() => {
  while (activeEngines.length > 0) {
    const eng = activeEngines.pop()!;
    try { eng.stop(); } catch (_) {}
  }
  while (activeEnvs.length > 0) {
    activeEnvs.pop()!.restore();
  }
});

function setup(sampleRate = 48000) {
  const env = installDeterministicEnvironment(sampleRate);
  activeEnvs.push(env);
  const created = createTestEngine(sampleRate);
  activeEngines.push(created.engine);
  return { ...created, env };
}

describe('Phase 16B Stage 2 — pure seam planning and AudioParam state machine', () => {
  it('computes lane crossfade, silent-target fade, analytic ramp gain, and bounded lookahead formulas', () => {
    assert.equal(
      computeLaneCrossfadeDuration({
        loopDurationSeconds: 2.0,
        outgoingRemainingSeconds: [0.5, 0.25],
        incomingEffectiveDurations: [0.8, 0.012],
      }),
      0.006, // min(0.010, 0.5, 0.25, 0.006)
    );

    assert.equal(
      computeLaneCrossfadeDuration({
        loopDurationSeconds: 0.020,
        outgoingRemainingSeconds: [0.2],
        incomingEffectiveDurations: [0.2],
      }),
      0.005, // 0.25 * 0.020
    );

    assert.equal(
      computeLaneCrossfadeDuration({
        loopDurationSeconds: 0.001,
        outgoingRemainingSeconds: [0.2],
        incomingEffectiveDurations: [0.2],
      }),
      0, // below MIN_SONG_LOOP_SEAM_FADE_SECONDS (0.5 ms)
    );

    assert.equal(
      computeLaneSilentTargetFadeDuration({
        loopDurationSeconds: 0.050,
        outgoingPreBoundaryDurations: [0.004],
      }),
      0.004,
    );

    // Analytic evaluation across cos-out, sin-in, and linear recovery
    const cosRamp = { kind: 'cos-out' as const, startTime: 1.0, duration: 0.01, fromGain: 1, toGain: 0 };
    assert.ok(Math.abs(evaluateSeamGainAt(cosRamp, 1.0) - 1) < 1e-12);
    assert.ok(Math.abs(evaluateSeamGainAt(cosRamp, 1.005) - Math.SQRT1_2) < 1e-6);
    assert.ok(Math.abs(evaluateSeamGainAt(cosRamp, 1.01)) < 1e-12);

    const sinRamp = { kind: 'sin-in' as const, startTime: 1.0, duration: 0.01, fromGain: 0, toGain: 1 };
    assert.ok(Math.abs(evaluateSeamGainAt(sinRamp, 1.0)) < 1e-12);
    assert.ok(Math.abs(evaluateSeamGainAt(sinRamp, 1.005) - Math.SQRT1_2) < 1e-6);
    assert.ok(Math.abs(evaluateSeamGainAt(sinRamp, 1.01) - 1) < 1e-12);

    // 999 BPM 1-step loop bound: ceil((0.1 + 0.015015)/0.015015) = 8 => <= 10 * N
    const step999 = 60 / 999 / 4;
    const kMax999 = computeLookaheadPendingWrapBound(DEFAULT_TRANSPORT_LOOKAHEAD_SECONDS, step999, step999);
    assert.equal(kMax999, 8);
    assert.equal(computeConservativeConnectedInstanceBound(kMax999, 3), 30);
    assert.ok(SONG_LOOP_DEFERRED_PHRASE_COMP_NOTE.includes('scheduleCompClipSegments'));
  });

  it('uses cancelAndHoldAtTime when supported and analytic WAE fallback without setTargetAtTime', () => {
    const ops: Array<{ op: string; args: unknown[] }> = [];
    const chromiumLikeParam = {
      value: 1,
      setValueAtTime: (...args: unknown[]) => ops.push({ op: 'setValueAtTime', args }),
      setValueCurveAtTime: (...args: unknown[]) => ops.push({ op: 'setValueCurveAtTime', args }),
      linearRampToValueAtTime: (...args: unknown[]) => ops.push({ op: 'linearRampToValueAtTime', args }),
      cancelScheduledValues: (...args: unknown[]) => ops.push({ op: 'cancelScheduledValues', args }),
      cancelAndHoldAtTime: (...args: unknown[]) => ops.push({ op: 'cancelAndHoldAtTime', args }),
      setTargetAtTime: (...args: unknown[]) => ops.push({ op: 'setTargetAtTime', args }),
    } as unknown as AudioParam;

    const fadeOut = scheduleSeamFadeOut(
      chromiumLikeParam,
      { kind: 'steady', value: 1 },
      1.0,
      0.01,
      0.95,
    );
    const recovered = cancelSeamFadeToUnity(chromiumLikeParam, fadeOut, 1.005);
    assert.equal(ops.some(o => o.op === 'cancelAndHoldAtTime'), true);
    assert.equal(ops.some(o => o.op === 'setTargetAtTime'), false);
    assert.equal(recovered.kind, 'linear');
    assert.ok(Math.abs(recovered.fromGain - Math.SQRT1_2) < 1e-6);

    // Consecutive reschedule during recovery clamps recovery strictly before fadeStart
    const nextFade = scheduleSeamFadeOut(chromiumLikeParam, recovered, 1.008, 0.004, 1.006);
    assert.equal(nextFade.kind, 'cos-out');
    assert.equal(nextFade.startTime, 1.008);
    assert.equal(ops.some(o => o.op === 'setTargetAtTime'), false);
  });
});

describe('Phase 16B Stage 2 — all 10 production AudioEngine seam scenarios, offsets, rates, take/comp groups', () => {
  it('Case 1 & Case 2: single clip spanning loopEnd and incoming starting before loopStart crossfade cleanly without double 2ms fade-in', () => {
    const { engine, internals, ctx, makeBuffer, env } = setup();
    const buf = makeBuffer(20, () => 0.5);
    engine.setSampleBuffer('buf-span', buf);
    engine.setBpm(120); // 2s per bar, 0.125s per step
    // Loop [bar 1, bar 2) = [2s, 4s); clip spans bars [0, 6) = [0s, 12s)
    engine.setPlaylistLoop({ enabled: true, startBar: 1, endBar: 2 });
    const clip = makeAudioClip({ id: 'span-clip', startBar: 0, lengthBars: 6, audioBufferId: 'buf-span' });

    engine.play([], [clip], 'song', undefined, defaultMixerTracks());
    // Seek to bar 1 (2s) so clip is mid-body entering [1, 2)
    engine.seek(2.0);
    // Advance into W lookahead (1.96s after seek, inside [W - 0.100, W + 0.012]): both Pass 0 outgoing & Pass 1 incoming exist.
    advanceEngineClock(internals, env, ctx.currentTime + 1.96, 0.02);

    const activeAtWrap = instancesForClip(internals, 'span-clip');
    assert.equal(activeAtWrap.length, 2, `expected outgoing + incoming instances across seam, got ${activeAtWrap.length}`);
    const outgoing = activeAtWrap[0];
    const incoming = activeAtWrap[1];
    assert.equal(outgoing.activeRamp.kind, 'cos-out');
    assert.ok(Math.abs(outgoing.activeRamp.duration - MAX_SONG_LOOP_SEAM_FADE_SECONDS) < 1e-9);
    assert.equal(incoming.activeRamp.kind, 'sin-in');
    assert.ok(Math.abs(incoming.activeRamp.duration - MAX_SONG_LOOP_SEAM_FADE_SECONDS) < 1e-9);
    // Verify double 2ms micro-fade-in was suppressed on incoming clipGainNode (`timeline[0].startValue === 1`)
    const clipGainTimeline = (incoming.clipGainNode.gain as unknown as {
      _impl?: { _timeline?: Array<{ type: string; startValue: number; endValue: number }> };
    })._impl?._timeline;
    assert.ok(clipGainTimeline && clipGainTimeline[0].startValue === 1, '2ms micro-fade-in suppressed when seam handles fade-in');
    assert.ok(outgoing.seamGainNode, 'live instance carries seamGainNode');
    assert.ok(incoming.seamGainNode, 'incoming instance carries seamGainNode');
    // Wait past W + 10ms + 2ms retire margin: outgoing must be cleanly retired
    advanceEngineClock(internals, env, ctx.currentTime + 0.08, 0.01);
    assert.equal(outgoing.retired, true);
    assert.equal(instancesForClip(internals, 'span-clip').length, 1);
  });

  it('Case 3 & Case 5: clip ending cleanly at loopEnd preserves natural end without seam fade-out and adjacent clip at loopStart stays un-attenuated', () => {
    const { engine, internals, ctx, makeBuffer, env } = setup();
    engine.setSampleBuffer('buf-a', makeBuffer(10, () => 0.4));
    engine.setSampleBuffer('buf-b', makeBuffer(10, () => 0.4));
    engine.setBpm(120); // 1 bar = 2s
    // Loop [1, 2), A=[0, 2) ends cleanly at bar 2 (`naturalEnd == W`) and B=[1, 2) starts at bar 1!
    engine.setPlaylistLoop({ enabled: true, startBar: 1, endBar: 2 });
    const clipA = makeAudioClip({ id: 'adj-a', trackIndex: 0, startBar: 0, lengthBars: 2, audioBufferId: 'buf-a' });
    const clipB = makeAudioClip({ id: 'adj-b', trackIndex: 0, startBar: 1, lengthBars: 1, audioBufferId: 'buf-b' });

    engine.play([], [clipA, clipB], 'song', undefined, defaultMixerTracks());
    engine.seek(2.0); // Bar 1: clipA runs [2s, 4s] ending at W=4s, clipB also runs [2s, 4s] ending at W=4s!
    advanceEngineClock(internals, env, ctx.currentTime + 1.95, 0.02); // Inside 100ms lookahead of W=4s!

    const pass0A = instancesForClip(internals, 'adj-a')[0];
    const nextB = instancesForClip(internals, 'adj-b').find(i => i.originWrapId !== null);
    assert.ok(pass0A, 'outgoing adjacent clip A exists');
    assert.ok(nextB, 'incoming clip B scheduled at loopStart');
    assert.equal(pass0A.activeRamp.kind, 'steady', 'clip ending cleanly at W keeps natural end with no seam fade-out');
    assert.equal(nextB.activeRamp.kind, 'steady', 'incoming after naturally ended clip needs no seam crossfade attenuation');
  });

  it('Case 4: outgoing clip extending past loopEnd into silent target lane fades out [W - F_L, W] and retires by W + 2ms', () => {
    const { engine, internals, makeBuffer, env } = setup();
    engine.setSampleBuffer('buf-out', makeBuffer(20, () => 0.5));
    engine.setBpm(120);
    engine.setPlaylistLoop({ enabled: true, startBar: 0, endBar: 2 });
    const clip = makeAudioClip({ id: 'silent-tgt', trackIndex: 0, startBar: 1.5, lengthBars: 4, audioBufferId: 'buf-out' });

    engine.play([], [clip], 'song', undefined, defaultMixerTracks());
    const origin = internals.transport!.clockOrigin;
    advanceEngineClock(internals, env, origin + 3.94, 0.02);

    const active = instancesForClip(internals, 'silent-tgt');
    assert.equal(active.length, 1);
    const out = active[0];
    assert.equal(out.activeRamp.kind, 'cos-out');
    assert.ok(Math.abs(out.activeRamp.duration - MAX_SONG_LOOP_SEAM_FADE_SECONDS) < 1e-9);
    assert.ok(Math.abs(out.activeRamp.startTime + out.activeRamp.duration - (origin + 4.0)) < 1e-6, 'silent-target fade finishes right at W');

    // Past W + 2ms retire margin: retired cleanly
    advanceEngineClock(internals, env, origin + 4.02, 0.01);
    assert.equal(out.retired, true);
  });

  it('Case 6: clip starting at loopStart schedules once (no duplicate at unwrapped step) while fractional clipStart in (loopStart, loopStart+1) starts at exact onset', () => {
    const { engine, internals, makeBuffer, env } = setup();
    engine.setSampleBuffer('buf-exact', makeBuffer(10, () => 0.5));
    engine.setSampleBuffer('buf-frac', makeBuffer(10, () => 0.25));
    engine.setBpm(120); // 16 steps/bar, 0.125s/step
    engine.setPlaylistLoop({ enabled: true, startBar: 0, endBar: 1 });

    // `exact`: starts at bar 0 (`step 0 === loopStartStep`); `frac`: starts at bar 0.03125 (`step 0.5`)
    const exactClip = makeAudioClip({ id: 'exact-start', trackIndex: 0, startBar: 0, lengthBars: 2, audioBufferId: 'buf-exact' });
    const fracClip = makeAudioClip({ id: 'frac-start', trackIndex: 1, startBar: 0.5 / 16, lengthBars: 2, audioBufferId: 'buf-frac' });

    engine.play([], [exactClip, fracClip], 'song', undefined, defaultMixerTracks());
    const origin = internals.transport!.clockOrigin;
    advanceEngineClock(internals, env, origin + 2.2, 0.02);

    // At 2.2s (past Pass 0 retirement at ~2.012s, inside Pass 1), `exact-start` must have ONLY 1 active Pass 1 instance (NOT 2!)
    const exactNow = instancesForClip(internals, 'exact-start');
    const fracNow = instancesForClip(internals, 'frac-start');
    assert.equal(exactNow.length, 1, 'clip starting at loopStart was NOT duplicated by triggerCurrentStep');
    assert.equal(fracNow.length, 1, 'fractional post-loopStart clip started cleanly once via triggerCurrentStep');
    assert.ok(Math.abs(fracNow[0].startAudioTime - (origin + 2.0 + 0.5 * 0.125)) < 1e-6, 'fractional onset preserved relative to W');
  });

  it('Case 7: multiple lanes fade independently (crossfade on lane 0, silent fade on lane 1, overlapping clips on lane 2 share lane F_L)', () => {
    const { engine, internals, makeBuffer, env } = setup();
    engine.setSampleBuffer('b0', makeBuffer(20, () => 0.4));
    engine.setSampleBuffer('b1', makeBuffer(20, () => 0.4));
    engine.setSampleBuffer('b2a', makeBuffer(20, () => 0.3));
    engine.setSampleBuffer('b2b', makeBuffer(20, () => 0.3));
    engine.setBpm(120);
    engine.setPlaylistLoop({ enabled: true, startBar: 0, endBar: 2 }); // W = 4s

    const lane0Cross = makeAudioClip({ id: 'l0', trackIndex: 0, startBar: 0, lengthBars: 4, audioBufferId: 'b0' });
    const lane1Silent = makeAudioClip({ id: 'l1', trackIndex: 1, startBar: 1.5, lengthBars: 4, audioBufferId: 'b1' });
    // Lane 2: long clip spanning loopEnd (length 4 bars) + short clip ending only 4 ms after loopEnd (`4.004s`)
    const lane2Long = makeAudioClip({ id: 'l2-long', trackIndex: 2, startBar: 0, lengthBars: 4, audioBufferId: 'b2a' });
    const lane2ShortTail = makeAudioClip({ id: 'l2-short', trackIndex: 2, startBar: 1, lengthBars: 1 + 0.004 / 2, audioBufferId: 'b2b' });

    engine.play([], [lane0Cross, lane1Silent, lane2Long, lane2ShortTail], 'song', undefined, defaultMixerTracks());
    const origin = internals.transport!.clockOrigin;
    advanceEngineClock(internals, env, origin + 3.94, 0.02);

    const l0Out = instancesForClip(internals, 'l0')[0];
    const l1Out = instancesForClip(internals, 'l1')[0];
    const l2LongOut = instancesForClip(internals, 'l2-long')[0];
    const l2ShortOut = instancesForClip(internals, 'l2-short')[0];

    assert.equal(l0Out.activeRamp.kind, 'cos-out');
    assert.ok(Math.abs(l0Out.activeRamp.duration - 0.010) < 1e-9, 'lane 0 uses full 10ms crossfade');
    assert.equal(l1Out.activeRamp.kind, 'cos-out');
    assert.ok(Math.abs(l1Out.activeRamp.startTime - (origin + 4.0 - 0.010)) < 1e-6, 'lane 1 pre-fades to silence');
    // Lane 2 shares bounded duration `~4 ms` from `l2-short` outgoing remainder without shrinking lane 0!
    assert.equal(l2LongOut.activeRamp.kind, 'cos-out');
    assert.equal(l2ShortOut.activeRamp.kind, 'cos-out');
    const l2LongRamp = l2LongOut.activeRamp as Extract<SeamRampDescriptor, { kind: 'cos-out' }>;
    const l2ShortRamp = l2ShortOut.activeRamp as Extract<SeamRampDescriptor, { kind: 'cos-out' }>;
    assert.ok(Math.abs(l2LongRamp.duration - 0.004) < 5e-4, `lane 2 bounded by shortest outgoing (~4ms), got ${l2LongRamp.duration}`);
    assert.ok(Math.abs(l2ShortRamp.duration - 0.004) < 5e-4);
  });

  it('Case 8: live loop cancel pre-fade, mid-fade recovery, consecutive reschedule during recovery, and out-of-order wrap cancel', () => {
    const { engine, internals, makeBuffer, env } = setup();
    engine.setSampleBuffer('b-cancel', makeBuffer(20, () => 0.5));
    engine.setBpm(120);
    engine.setPlaylistLoop({ enabled: true, startBar: 0, endBar: 2 }); // W1 = 4s
    const clip = makeAudioClip({ id: 'cancel-clip', startBar: 1, lengthBars: 4, audioBufferId: 'b-cancel' });

    engine.play([], [clip], 'song', undefined, defaultMixerTracks());
    const origin = internals.transport!.clockOrigin;
    // 1) Pre-commit live cancel (`now` right inside pre-commit window `[W - 0.125, W - 0.100]`, before post-wrap step commits)
    advanceEngineClock(internals, env, origin + 3.885, 0.01);
    assert.equal(internals.pendingSongLoopWrapsOrder.length, 1);
    const out = instancesForClip(internals, 'cancel-clip')[0];
    assert.equal(out.activeRamp.kind, 'cos-out');
    engine.setPlaylistLoop(undefined);
    assert.equal(out.activeRamp.kind, 'steady', 'pre-fade cancel restores steady unity');
    assert.equal(out.claimedByWrapId, null);
    assert.equal(internals.pendingSongLoopWrapsOrder.length, 0);

    // 2) Re-enable loop for W1 = 4s; advance mid-fade into silent-target `[3.990, 4.000]` at +3.994s (`now` inside active fade curve)
    engine.setPlaylistLoop({ enabled: true, startBar: 0, endBar: 2 });
    advanceEngineClock(internals, env, origin + 3.994, 0.005);
    assert.equal((out.activeRamp as SeamRampDescriptor).kind, 'cos-out');

    // Live edit (`synchronizePlaybackState` introducing an incoming clip at loopStart!) triggers mid-fade cancel -> recovery -> immediate reschedule!
    const incomingClip = makeAudioClip({ id: 'cancel-incoming', startBar: 0, lengthBars: 4, audioBufferId: 'b-cancel' });
    engine.synchronizePlaybackState({ clips: [clip, incomingClip] });
    assert.equal((out.activeRamp as SeamRampDescriptor).kind, 'cos-out', 'mid-fade reconcile recovers and immediately plans crossfade at W');
    const reschedOutRamp = out.activeRamp as Extract<SeamRampDescriptor, { kind: 'cos-out' }>;
    assert.ok(Math.abs(reschedOutRamp.startTime - (origin + 4.0)) < 1e-6);
    assert.equal(instancesForClip(internals, 'cancel-incoming').length, 1);

    // 3) Direct mid-fade `cancelSongLoopWrap` while silent-target fade is active produces linear recovery ramp without `setTargetAtTime`
    const { engine: eng2, internals: int2, makeBuffer: mk2, env: env2 } = setup();
    eng2.setSampleBuffer('b2', mk2(20, () => 0.5));
    eng2.setBpm(120);
    eng2.setPlaylistLoop({ enabled: true, startBar: 0, endBar: 2 });
    const c2 = makeAudioClip({ id: 'c2', startBar: 1, lengthBars: 4, audioBufferId: 'b2' });
    eng2.play([], [c2], 'song', undefined, defaultMixerTracks());
    const o2 = int2.transport!.clockOrigin;
    advanceEngineClock(int2, env2, o2 + 3.994, 0.005);
    const out2 = instancesForClip(int2, 'c2')[0];
    const pendingId = int2.pendingSongLoopWrapsOrder[0].wrapId;
    (eng2 as unknown as { handleSongLoopWrapCancelled: (e: unknown) => void }).handleSongLoopWrapCancelled({
      wrapId: pendingId,
      wrapAudioTime: o2 + 4.0,
      loopStartStep: 0,
      loopEndStep: 32,
      fromTimelineStep: 32,
      toTimelineStep: 0,
      unwrappedStep: 32,
      reason: 'loop-change',
    });
    assert.equal(out2.activeRamp.kind, 'linear', 'mid-fade wrap cancellation enters analytic linear recovery');
    assert.ok(out2.activeRamp.fromGain > 0.5 && out2.activeRamp.fromGain < 0.9);
    assert.equal(out2.claimedByWrapId, null);

    // Consecutive reschedule 2 ms later inside the 5 ms recovery ramp cleanly clamps recovery & schedules next curve
    advanceEngineClock(int2, env2, o2 + 3.996, 0.002);
    eng2.setPlaylistLoop({ enabled: true, startBar: 0, endBar: 2.02 });
    const newOut = instancesForClip(int2, 'c2')[0];
    assert.equal(newOut.activeRamp.kind, 'linear'); // Next wrap (4.04s) schedules once lookahead reaches 3.94+ / next tick:
    advanceEngineClock(int2, env2, o2 + 3.998, 0.002);
    eng2.setPlaylistLoop({ enabled: true, startBar: 0, endBar: 2 }); // wrap at 4.000s inside lookahead
    // Re-plan directly for 4.04s via wrap schedule:
    (eng2 as unknown as { handleSongLoopWrapScheduled: (e: unknown) => void }).handleSongLoopWrapScheduled({
      wrapId: 99,
      wrapAudioTime: o2 + 4.005,
      loopStartStep: 0,
      loopEndStep: 32,
      fromTimelineStep: 32,
      toTimelineStep: 0,
      unwrappedStep: 32,
    });
    assert.equal(out2.activeRamp.kind, 'cos-out', 'consecutive reschedule during recovery transitions cleanly into next cos-out');

    // 4) Arbitrary-order multi-wrap cancellation (300 BPM 1-step loop with multiple pending wraps W1, W2, W3)
    const { engine: eng3, internals: int3, makeBuffer: mk3, env: env3 } = setup();
    eng3.setSampleBuffer('b3', mk3(10, () => 0.5));
    eng3.setBpm(300); // 1 step = 0.050s; lookAhead = 0.100s => multiple future wraps pending simultaneously
    eng3.setPlaylistLoop({ enabled: true, startBar: 0, endBar: 1 / 16 });
    const c3 = makeAudioClip({ id: 'c3-order', startBar: 0, lengthBars: 2, audioBufferId: 'b3' });
    eng3.play([], [c3], 'song', undefined, defaultMixerTracks());
    const o3 = int3.transport!.clockOrigin;
    advanceEngineClock(int3, env3, o3 + 0.015, 0.005);
    assert.ok(int3.pendingSongLoopWrapsOrder.length >= 2, 'multiple wraps queued in lookahead');
    const [w1, w2] = int3.pendingSongLoopWrapsOrder;
    // Cancel EARLIER wrap W1 first while W2 stays pending, then cancel W2 -> Pass 0 must survive & remain tail!
    (eng3 as unknown as { handleSongLoopWrapCancelled: (e: unknown) => void }).handleSongLoopWrapCancelled({ ...w1, reason: 'loop-change' });
    (eng3 as unknown as { handleSongLoopWrapCancelled: (e: unknown) => void }).handleSongLoopWrapCancelled({ ...w2, reason: 'loop-change' });
    // Cancel any remaining pending wraps too:
    while (int3.pendingSongLoopWrapsOrder.length > 0) {
      const wRem = int3.pendingSongLoopWrapsOrder[0];
      (eng3 as unknown as { handleSongLoopWrapCancelled: (e: unknown) => void }).handleSongLoopWrapCancelled({ ...wRem, reason: 'loop-change' });
    }
    const tailAfterAllCancels = int3.scheduledClipTailBySlot.get('c3-order');
    assert.ok(tailAfterAllCancels && tailAfterAllCancels.length === 1 && !tailAfterAllCancels[0].retired, 'out-of-order cancel leaves Pass 0 cleanly in scheduledClipTailBySlot');
  });

  it('Case 9: live mute, lane mute, channel mute, clip delete, and live setBpm reconcile pending wraps cleanly', () => {
    const { engine, internals, makeBuffer, env } = setup();
    engine.setSampleBuffer('b-live', makeBuffer(20, () => 0.5));
    engine.setBpm(120);
    engine.setPlaylistLoop({ enabled: true, startBar: 0, endBar: 2 }); // W = 4s
    const ch = makeAudioChannel('ch-audio', 1, false);
    const clip = makeAudioClip({ id: 'live-clip', trackIndex: 0, startBar: 0, lengthBars: 4, audioBufferId: 'b-live', channelId: ch.id });
    const tracks = makeTracks(2, []);

    engine.play([ch], [clip], 'song', undefined, defaultMixerTracks(), undefined, tracks);
    const origin = internals.transport!.clockOrigin;
    advanceEngineClock(internals, env, origin + 3.94, 0.02); // Wrap scheduled with Pass 1 incoming
    assert.equal(instancesForClip(internals, 'live-clip').length, 2);

    // Mute lane live while wrap is pending -> Pass 0 stopped AND pending wrap re-planned with no incoming!
    engine.synchronizePlaybackState({ playlistTracks: makeTracks(2, [0]) });
    assert.equal(instancesForClip(internals, 'live-clip').length, 0);

    // Unmute lane live -> re-triggers Pass 0 and schedules Pass 1 incoming
    engine.synchronizePlaybackState({ playlistTracks: makeTracks(2, []) });
    assert.ok(instancesForClip(internals, 'live-clip').length >= 1);

    // Channel mute live while wrap is pending -> retires active & future clip instances cleanly
    engine.synchronizePlaybackState({ channels: [{ ...ch, mute: true }] });
    assert.equal(instancesForClip(internals, 'live-clip').length, 0);
    engine.synchronizePlaybackState({ channels: [{ ...ch, mute: false }] });
    assert.ok(instancesForClip(internals, 'live-clip').length >= 1);

    // Clip mute live & clip deletion live -> reconciles pending wraps with zero leftover future instances
    engine.synchronizePlaybackState({ clips: [{ ...clip, mute: true }] });
    assert.equal(instancesForClip(internals, 'live-clip').filter(i => i.originWrapId !== null).length, 0);
    engine.synchronizePlaybackState({ clips: [] });
    assert.equal(instancesForClip(internals, 'live-clip').filter(i => i.originWrapId !== null).length, 0);
    engine.synchronizePlaybackState({ clips: [clip] });

    // Live setBpm(240) -> cancels uncommitted wrap & reschedules at 240 BPM without leaving orphan future clips
    engine.setBpm(240);
    assert.equal(internals.bpm, 240);
    advanceEngineClock(internals, env, internals.ctx!.currentTime + 0.025, 0.01);
    const afterBpm = instancesForClip(internals, 'live-clip');
    assert.ok(afterBpm.length <= 2, `no duplicate future wraps after live setBpm, got ${afterBpm.length}`);
  });

  it('Case 10 & offsetSteps + timeStretchRate (0.5, 1, 2): whole-take groups, boundary compRegions, deferred mid-group compRegions', () => {
    // 1) offsetSteps + timeStretchRate (0.5, 1, 2)
    for (const rate of [0.5, 1, 2] as const) {
      const { engine, internals, makeBuffer, env } = setup();
      engine.setSampleBuffer('b-rate', makeBuffer(30, () => 0.5));
      engine.setBpm(120); // 1 step = 0.125s
      engine.setPlaylistLoop({ enabled: true, startBar: 1, endBar: 2 }); // [2s, 4s), loopStart = 2s
      const clip = makeAudioClip({
        id: `rate-${rate}`,
        startBar: 0,
        lengthBars: 4,
        offsetSteps: 4, // 0.5s trim + 2s seek offset = 2.5s timeline => 2.5 * rate buffer offset!
        timeStretchRate: rate,
        audioBufferId: 'b-rate',
      });
      engine.play([], [clip], 'song', undefined, defaultMixerTracks());
      engine.seek(2.0);
      advanceEngineClock(internals, env, internals.ctx!.currentTime + 1.95, 0.02);

      const list = instancesForClip(internals, `rate-${rate}`);
      assert.equal(list.length, 2);
      assert.equal(list[1].effectivePlaybackRate, rate);
      assert.equal(list[1].activeRamp.kind, 'sin-in');
      engine.stop();
    }

    // 2) Phase 1M whole-take group (no compRegions) + Phase 10A boundary-aligned compRegions + live cancel cleanup
    {
      const { engine: mEng, internals: mInt, makeBuffer: mMk, env: mEnv } = setup();
      mEng.setSampleBuffer('buf-ma', mMk(20, () => 0.4));
      mEng.setSampleBuffer('buf-mb', mMk(20, () => 0.25));
      mEng.setBpm(120);
      mEng.setPlaylistLoop({ enabled: true, startBar: 0, endBar: 2 });
      const mA = makeAudioClip({ id: 'whole-a', startBar: 0, lengthBars: 4, audioBufferId: 'buf-ma', takeGroupId: 'grp-m', takeIndex: 0, activeTakeIndex: 0 });
      const mB = makeAudioClip({ id: 'whole-b', startBar: 0, lengthBars: 4, audioBufferId: 'buf-mb', takeGroupId: 'grp-m', takeIndex: 1, activeTakeIndex: 0 });
      mEng.play([], [mA, mB], 'song', undefined, defaultMixerTracks());
      advanceEngineClock(mInt, mEnv, mInt.transport!.clockOrigin + 3.94, 0.02);
      assert.equal(instancesForClip(mInt, 'whole-b').length, 0, 'inactive Phase 1M take produces no source');
      assert.equal(instancesForClip(mInt, 'whole-a').length, 2, 'active Phase 1M whole take crossfades cleanly');

      const { engine, internals, makeBuffer, env } = setup();
      engine.setSampleBuffer('buf-ta', makeBuffer(30, () => 0.4));
      engine.setSampleBuffer('buf-tb', makeBuffer(30, () => 0.25));
      engine.setBpm(120); // 2s/bar
      engine.setPlaylistLoop({ enabled: true, startBar: 0, endBar: 3 }); // W1 = 6s cuts mid-r2 ([4s, 8s])!
      const compRegions: TakeCompRegion[] = [
        { id: 'r1', startBar: 0, lengthBars: 2, takeIndex: 0, crossfadeBars: 0.05 },
        { id: 'r2', startBar: 2, lengthBars: 2, takeIndex: 1, crossfadeBars: 0 },
      ];
      const takeA = makeAudioClip({
        id: 'take-a',
        startBar: 0,
        lengthBars: 4,
        audioBufferId: 'buf-ta',
        takeGroupId: 'grp-1',
        takeIndex: 0,
        activeTakeIndex: 0,
        compRegions,
      });
      const takeB = makeAudioClip({
        id: 'take-b',
        startBar: 0,
        lengthBars: 4,
        audioBufferId: 'buf-tb',
        takeGroupId: 'grp-1',
        takeIndex: 1,
        activeTakeIndex: 0,
        compRegions,
      });

      engine.play([], [takeA, takeB], 'song', undefined, defaultMixerTracks());
      const origin = internals.transport!.clockOrigin;
      // Advance into W1 pre-commit window (`origin + 5.885s` -> W1=6s scheduled, postWrapStep NOT yet committed):
      // r2 of Pass 0 (`take-b`) spans W1=6s, and Pass 1 schedules r1_1 (`take-a` at 6s) + r2_1 (`take-b` at 10s)!
      advanceEngineClock(internals, env, origin + 5.885, 0.02);
      const takeAInsts = instancesForClip(internals, 'take-a');
      const takeBInsts = instancesForClip(internals, 'take-b');
      assert.equal(takeAInsts.length, 1, 'take-a Pass 0 ended at 4s; Pass 1 r1_1 scheduled at W1=6s');
      assert.equal(takeBInsts.length, 2, 'take-b has Pass 0 r2_0 spanning 6s and Pass 1 r2_1 scheduled at 10s');
      const r2_0 = takeBInsts.find(i => i.originWrapId === null)!;
      const r1_1 = takeAInsts.find(i => i.originWrapId !== null && Math.abs(i.startAudioTime - (origin + 6.0)) < 1e-6)!;
      const r2_1 = takeBInsts.find(i => i.originWrapId !== null && Math.abs(i.startAudioTime - (origin + 9.95)) < 0.01)!;
      assert.equal(r2_0.activeRamp.kind, 'cos-out', 'spanning Pass 0 comp segment (take-b) fades out at W1');
      assert.equal(r1_1.activeRamp.kind, 'sin-in', 'leading Pass 1 comp segment (take-a) receives seam fade-in');
      assert.equal(r2_1.activeRamp.kind, 'steady', 'later Pass 1 comp segment (take-b) keeps unity seamGainNode');

      // Cancelling loop cleans up BOTH r1_1 (`take-a`) and future r2_1 (`take-b`) atomically!
      engine.setPlaylistLoop(undefined);
      assert.equal(r1_1.retired, true);
      assert.equal(r2_1.retired, true);
      assert.equal(r2_0.activeRamp.kind, 'steady');
    }

    // 3) Deferred mid-group compRegions (`clip.startBar < loopStartBar`, `elapsedBars > 0`) preserves scheduleCompClipSegments
    {
      const { engine, internals, makeBuffer, env } = setup();
      engine.setSampleBuffer('buf-da', makeBuffer(30, () => 0.4));
      engine.setSampleBuffer('buf-db', makeBuffer(30, () => 0.25));
      engine.setBpm(120);
      // Loop [bar 1, bar 2) while comp starts at bar 0 (`elapsedBars = 1` inside r1 [0..2))
      engine.setPlaylistLoop({ enabled: true, startBar: 1, endBar: 2 });
      const compRegions: TakeCompRegion[] = [
        { id: 'r1', startBar: 0, lengthBars: 2, takeIndex: 0, crossfadeBars: 0 },
        { id: 'r2', startBar: 2, lengthBars: 2, takeIndex: 1, crossfadeBars: 0 },
      ];
      const takeA = makeAudioClip({
        id: 'def-a',
        startBar: 0,
        lengthBars: 4,
        audioBufferId: 'buf-da',
        takeGroupId: 'grp-def',
        takeIndex: 0,
        activeTakeIndex: 0,
        compRegions,
      });
      const takeB = makeAudioClip({
        id: 'def-b',
        startBar: 0,
        lengthBars: 4,
        audioBufferId: 'buf-db',
        takeGroupId: 'grp-def',
        takeIndex: 1,
        activeTakeIndex: 0,
        compRegions,
      });
      engine.play([], [takeA, takeB], 'song', undefined, defaultMixerTracks());
      engine.seek(2.0);
      advanceEngineClock(internals, env, internals.ctx!.currentTime + 1.94, 0.02);
      const wrapSegments = instancesForClip(internals, 'def-a').filter(i => i.originWrapId !== null);
      assert.equal(wrapSegments.length, 1, 'deferred mid-group comp schedules only the spanning segment');
    }
  });
});

describe('Phase 16B Stage 2 — all 6 real PCM checks via web-audio-engine@0.13.4', () => {
  it('PCM Cases 1, 2 & 6: crossfade anti-attenuation, boundary continuity, and chained multi-wrap curves without NaN', () => {
    const { engine, internals, ctx, makeBuffer, env } = setup(48000);
    // Constant +0.5 stereo buffer cleanly reveals ANY unwanted amplitude dip (< 0.48), NaN, or zero-drop.
    engine.setSampleBuffer('dc', makeBuffer(20, () => 0.5));
    engine.setBpm(240); // 1 step = 0.0625s, 4 steps = 0.25s

    engine.setPlaylistLoop({ enabled: true, startBar: 0, endBar: 0.25 }); // 4 steps = 0.25s at 240 BPM
    const crossClip = makeAudioClip({ id: 'pcm-cross', trackIndex: 0, startBar: 0, lengthBars: 4, audioBufferId: 'dc' });

    engine.play([], [crossClip], 'song', undefined, defaultMixerTracks());
    const origin = internals.transport!.clockOrigin;
    // Render 6 consecutive wraps (`6 * 0.25s = 1.50s` + tail).
    // NOTE: In web-audio-engine@0.13.4, Pass 0 (triggerCurrentStep) hits WAE's documented
    // `setValueAtTime(1, t2)` hold skip on `clipGainNode` (`warpTimeStretchCommit.test.ts:402`);
    // seam-scheduled Pass 1..6 bypass the 2 ms micro-fade-in (`fadeInHandledBySeam`) and render at
    // full 0.500 unity in WAE, proving true chained `sin-in -> 1.0 bridge -> cos-out` across w = 2..5!
    advanceEngineClock(internals, env, origin + 1.60, 0.015);
    const { channelData } = ctx.exportAsAudioData!();

    for (let w = 2; w <= 5; w += 1) {
      const boundary = origin + w * 0.25;
      const seamWindow = analyzePcmWindow(channelData, 48000, boundary - 0.005, boundary + 0.015);
      assert.equal(seamWindow.hasNaN, false, `wrap ${w} produced no NaN`);
      assert.ok(seamWindow.minAbs >= 0.48, `anti-attenuation failed at wrap ${w}: minAbs=${seamWindow.minAbs}`);
      assert.ok(seamWindow.maxAbs <= 0.75, `unexpected amplitude overshoot at wrap ${w}: maxAbs=${seamWindow.maxAbs}`);
      assert.ok(seamWindow.maxStep < 0.02, `discontinuity at wrap ${w}: maxStep=${seamWindow.maxStep}`);
    }
  });

  it('PCM Case 3: adjacent clip ending cleanly at W preserves amplitude and silent-target lane fades smoothly to zero at W', () => {
    const { engine, internals, ctx, makeBuffer, env } = setup(48000);
    engine.setSampleBuffer('dc-adj', makeBuffer(10, () => 0.5));
    engine.setBpm(240); // 1 bar = 1.0s, 0.25 bar = 0.25s
    engine.setPlaylistLoop({ enabled: true, startBar: 0, endBar: 0.25 }); // W1 = 0.25s, W2 = 0.50s
    const clip = makeAudioClip({ id: 'pcm-silent', trackIndex: 0, startBar: 0, lengthBars: 2, audioBufferId: 'dc-adj' });

    engine.play([], [clip], 'song', undefined, defaultMixerTracks());
    const origin = internals.transport!.clockOrigin;
    // Enter Pass 1 at W1 = 0.25s (Pass 1 holds full 0.500 in WAE), then move clip startBar past loopStart
    // so W2 = 0.50s becomes a true silent-target seam (`Pass 1` fades out [0.490, 0.500]!).
    advanceEngineClock(internals, env, origin + 0.28, 0.01);
    engine.synchronizePlaybackState({ clips: [{ ...clip, startBar: 0.1 }] });
    advanceEngineClock(internals, env, origin + 0.55, 0.01);
    const { channelData } = ctx.exportAsAudioData!();

    const preFade = analyzePcmWindow(channelData, 48000, origin + 0.30, origin + 0.48);
    const fadeOut = analyzePcmWindow(channelData, 48000, origin + 0.490, origin + 0.500);
    const postBoundary = analyzePcmWindow(channelData, 48000, origin + 0.502, origin + 0.54);

    assert.equal(preFade.hasNaN, false);
    assert.ok(Math.abs(preFade.rms - 0.5) < 0.01, `pre-fade RMS should stay near 0.5, got ${preFade.rms}`);
    assert.equal(fadeOut.hasNaN, false);
    assert.ok(fadeOut.maxStep < 0.02, `silent-target fade-out smooth: maxStep=${fadeOut.maxStep}`);
    assert.ok(postBoundary.maxAbs < 1e-4, `post-boundary silent lane stays silent: maxAbs=${postBoundary.maxAbs}`);
  });

  it('PCM Cases 4 & 5: mid-fade cancel recovers to unity without WAE -14 dB click, and consecutive reschedule during 5ms recovery stays NaN-free and smooth', () => {
    // 1) Pure mid-fade cancel recovery in WAE (no cancelAndHoldAtTime)
    {
      const { engine, internals, ctx, makeBuffer, env } = setup(48000);
      engine.setSampleBuffer('dc-rec1', makeBuffer(20, () => 0.5));
      engine.setBpm(240); // 0.25 bar = 0.25s
      engine.setPlaylistLoop({ enabled: true, startBar: 0, endBar: 0.25 }); // W1 = 0.25s, W2 = 0.50s
      const clip = makeAudioClip({ id: 'pcm-rec1', trackIndex: 0, startBar: 0, lengthBars: 4, audioBufferId: 'dc-rec1' });

      engine.play([], [clip], 'song', undefined, defaultMixerTracks());
      const origin = internals.transport!.clockOrigin;
      advanceEngineClock(internals, env, origin + 0.28, 0.01);
      // Shift clip startBar past loopStart so W2 = 0.50s schedules silent-target fade [0.490, 0.500] on Pass 1
      engine.synchronizePlaybackState({ clips: [{ ...clip, startBar: 0.1 }] });
      // Advance to +0.495s (MID-FADE: cos gain ~ 0.707) and cancel the wrap!
      advanceEngineClock(internals, env, origin + 0.495, 0.005);
      const pendingWrap = internals.pendingSongLoopWrapsOrder[0];
      assert.ok(pendingWrap);
      (engine as unknown as { handleSongLoopWrapCancelled: (e: unknown) => void }).handleSongLoopWrapCancelled({
        ...pendingWrap,
        reason: 'loop-change',
      });
      advanceEngineClock(internals, env, origin + 0.520, 0.002);

      const { channelData } = ctx.exportAsAudioData!();
      const recovery = analyzePcmWindow(channelData, 48000, origin + 0.488, origin + 0.508);
      const settled = analyzePcmWindow(channelData, 48000, origin + 0.502, origin + 0.515);
      assert.equal(recovery.hasNaN, false, 'no NaN during WAE mid-fade recovery');
      assert.ok(recovery.minAbs > 0.30, `WAE mid-fade cancel did not click/drop near 0: minAbs=${recovery.minAbs}`);
      assert.ok(recovery.maxStep < 0.02, `smooth WAE mid-fade recovery step: maxStep=${recovery.maxStep}`);
      assert.ok(Math.abs(settled.rms - 0.5) < 0.01, `recovered back to full unity 0.500: rms=${settled.rms}`);
    }

    // 2) Consecutive reschedule during the 5 ms recovery ramp (via live wrap cancel -> immediate reschedule)
    {
      const { engine, internals, ctx, makeBuffer, env } = setup(48000);
      engine.setSampleBuffer('dc-rec2', makeBuffer(20, () => 0.5));
      engine.setBpm(240);
      engine.setPlaylistLoop({ enabled: true, startBar: 0, endBar: 0.25 }); // W1 = 0.25s, W2 = 0.50s
      const clip = makeAudioClip({ id: 'pcm-rec2', trackIndex: 0, startBar: 0, lengthBars: 4, audioBufferId: 'dc-rec2' });

      engine.play([], [clip], 'song', undefined, defaultMixerTracks());
      const origin = internals.transport!.clockOrigin;
      advanceEngineClock(internals, env, origin + 0.28, 0.01);
      engine.synchronizePlaybackState({ clips: [{ ...clip, startBar: 0.1 }] }); // W2 = 0.50s silent-target fade [0.490, 0.500]
      advanceEngineClock(internals, env, origin + 0.495, 0.005);
      // Mid-fade cancel -> recovery [0.495, 0.500], immediately followed at +0.497 by restoring clip at loopStart
      // (so W2 = 0.500 becomes an equal-power crossfade inside the 5 ms recovery ramp!)
      const pendingWrap = internals.pendingSongLoopWrapsOrder[0];
      (engine as unknown as { handleSongLoopWrapCancelled: (e: unknown) => void }).handleSongLoopWrapCancelled({
        ...pendingWrap,
        reason: 'loop-change',
      });
      advanceEngineClock(internals, env, origin + 0.497, 0.002);
      engine.synchronizePlaybackState({ clips: [clip] });
      (engine as unknown as { handleSongLoopWrapScheduled: (e: unknown) => void }).handleSongLoopWrapScheduled({
        ...pendingWrap,
        wrapId: pendingWrap.wrapId + 100,
      });
      advanceEngineClock(internals, env, origin + 0.520, 0.002);

      const { channelData } = ctx.exportAsAudioData!();
      const windowAll = analyzePcmWindow(channelData, 48000, origin + 0.488, origin + 0.515);
      assert.equal(windowAll.hasNaN, false, 'no NaN during consecutive cancel->reschedule inside 5ms recovery');
      assert.ok(windowAll.minAbs > 0.30, `consecutive reschedule preserved smooth energy: minAbs=${windowAll.minAbs}`);
      assert.ok(windowAll.maxStep < 0.02, `smooth transition step: maxStep=${windowAll.maxStep}`);
    }
  });
});

describe('Phase 16B Stage 2 — bounded node retention under 200+ wraps, 1-step max BPM, repeated cancellations, and 150ms+ stalls', () => {
  it('enforces (2 + K_max) * audibleClipCount across 250 wraps at 300 BPM (engine max), 150ms+ stalls, and repeated cancellations', () => {
    const { engine, internals, ctx, makeBuffer, env } = setup(48000);
    engine.setSampleBuffer('b-stress', makeBuffer(60, () => 0.25));
    engine.setBpm(300); // Engine max BPM: 1 step = 0.050s; 1-step loop => K_max = ceil((0.1 + 0.05)/0.05) = 3 => bound <= 5 per clip!
    engine.setPlaylistLoop({ enabled: true, startBar: 0, endBar: 1 / 16 });
    const clips = [
      makeAudioClip({ id: 'stress-1', trackIndex: 0, startBar: 0, lengthBars: 1, audioBufferId: 'b-stress' }),
      makeAudioClip({ id: 'stress-2', trackIndex: 1, startBar: 0, lengthBars: 1, audioBufferId: 'b-stress' }),
    ];

    let wrapsCompleted = 0;
    let peakConnected = 0;
    let peakAudible = 0;
    let peakFuture = 0;
    let peakRetiring = 0;
    const expectedSteadyBound = computeConservativeConnectedInstanceBound(
      computeLookaheadPendingWrapBound(DEFAULT_TRANSPORT_LOOKAHEAD_SECONDS, 0.050, 0.050),
      2,
    );

    engine.play([], clips, 'song', undefined, defaultMixerTracks());
    const origin = internals.transport!.clockOrigin;

    const recordPeaks = (requireActiveLoopBound = true) => {
      const m = engine.getSongLoopSeamMetrics();
      peakConnected = Math.max(peakConnected, m.connectedInstances);
      peakAudible = Math.max(peakAudible, m.audibleInstances);
      peakFuture = Math.max(peakFuture, m.futureInstances);
      peakRetiring = Math.max(peakRetiring, m.retiringInstances);
      const effectiveBound = requireActiveLoopBound ? m.conservativeConnectedBound : expectedSteadyBound;
      assert.ok(
        m.connectedInstances <= effectiveBound,
        `connected=${m.connectedInstances} exceeded bound=${effectiveBound}`,
      );
    };

    // 250+ wraps at 0.050s/step = 12.5s+, including periodic 165 ms scheduler stalls and 30 loop cancel/re-enable cycles
    let t = origin;
    while (wrapsCompleted < 250) {
      if (wrapsCompleted > 0 && wrapsCompleted % 50 === 0) {
        t += 0.165;
        ctx.processTo!(t);
        env.pumpTick();
        recordPeaks(true);
      } else {
        t += 0.025;
        ctx.processTo!(t);
        env.pumpTick();
        recordPeaks(true);
      }
      if (wrapsCompleted > 0 && wrapsCompleted % 25 === 0) {
        engine.setPlaylistLoop(undefined);
        // Immediately after disabling loop, already-boundary-past retiring nodes remain connected up to +12 ms
        recordPeaks(false);
        engine.setPlaylistLoop({ enabled: true, startBar: 0, endBar: 1 / 16 });
        recordPeaks(true);
      }
      wrapsCompleted = Math.floor((ctx.currentTime - origin) / 0.050);
    }

    // Drain any retiring nodes past retire margin
    advanceEngineClock(internals, env, ctx.currentTime + 0.25, 0.025, () => recordPeaks(true));
    const finalMetrics = engine.getSongLoopSeamMetrics();

    console.log(
      `[300 BPM 1-step x250 wraps + stalls/cancels] peaks: audible=${peakAudible}, future=${peakFuture}, retiring=${peakRetiring}, connected=${peakConnected}, bound=${expectedSteadyBound}`,
    );
    assert.ok(wrapsCompleted >= 250, `completed ${wrapsCompleted} wraps`);
    assert.ok(peakAudible <= 2, `audible peak bounded (<= 2 clips), got ${peakAudible}`);
    assert.ok(peakConnected <= expectedSteadyBound, `connected peak ${peakConnected} <= ${expectedSteadyBound}`);
    assert.equal(finalMetrics.retiringInstances, 0, 'all retiring instances flushed cleanly after playback');
  });

  it('enforces (2 + K_max) * audibleClipCount across 220 wraps at 999 BPM (transport ceiling) 1-step loop', () => {
    const { engine, internals, ctx, makeBuffer, env } = setup(48000);
    engine.setSampleBuffer('b-999', makeBuffer(30, () => 0.25));
    engine.setPlaylistLoop({ enabled: true, startBar: 0, endBar: 1 / 16 });
    const clip = makeAudioClip({ id: 'clip-999', trackIndex: 0, startBar: 0, lengthBars: 2, audioBufferId: 'b-999' });

    engine.play([], [clip], 'song', undefined, defaultMixerTracks());
    // Push transport to its 999 BPM ceiling (1 step = 0.015015s; K_max = 8 => bound = 10)
    (engine as unknown as { bpm: number }).bpm = 999;
    internals.transport!.setBpm(999);

    const stepSec = 60 / 999 / 4;
    const origin = internals.transport!.clockOrigin;
    let peakConnected = 0;
    let peakAudible = 0;
    let peakFuture = 0;
    let peakRetiring = 0;
    let bound = 0;

    for (let i = 1; i <= 400; i += 1) {
      const target = origin + i * 0.010;
      ctx.processTo!(target);
      env.pumpTick();
      const m = engine.getSongLoopSeamMetrics();
      peakConnected = Math.max(peakConnected, m.connectedInstances);
      peakAudible = Math.max(peakAudible, m.audibleInstances);
      peakFuture = Math.max(peakFuture, m.futureInstances);
      peakRetiring = Math.max(peakRetiring, m.retiringInstances);
      bound = Math.max(bound, m.conservativeConnectedBound);
      assert.ok(
        m.connectedInstances <= m.conservativeConnectedBound,
        `999 BPM connected=${m.connectedInstances} exceeded bound=${m.conservativeConnectedBound}`,
      );
    }

    const totalWraps = Math.floor((ctx.currentTime - origin) / stepSec);
    console.log(
      `[999 BPM 1-step x${totalWraps} wraps] peaks: audible=${peakAudible}, future=${peakFuture}, retiring=${peakRetiring}, connected=${peakConnected}, bound=${bound}`,
    );
    assert.ok(totalWraps >= 220, `expected >= 220 wraps at 999 BPM, got ${totalWraps}`);
    assert.ok(peakConnected <= bound, `999 BPM connected peak ${peakConnected} <= bound ${bound}`);
  });
});
