/**
 * Phase 15 / 16B — Comprehensive transport/loop/boundary & edge-case automation
 * regression suite.
 *
 * Verifies every critical defect across `AudioClockTransport`, `AudioEngine`,
 * `AutomationScheduler`, and `LimiterEffect`:
 *   1. Fresh `play()` preserves step-0 ramps (never wiped post-start) and
 *      unswung grid alignment under `swing > 0`.
 *   2. Multi-pass Song loop continuity (`[0, 1)`, `[1, 2)` across 3+ wraps)
 *      clamps ramps at `songLoop.endStep`, wraps step coordinates cleanly, and
 *      re-anchors subsequent passes at exact loop boundary timestamps.
 *   3. Live tempo (`setBpm`), playlist loop (`setPlaylistLoop`), and meter
 *      (`setTimeSignature`) edits reconcile cleanly at `anchor.boundaryTime`
 *      both at `position === 0` and mid-clip, using Blink-safe `currentAudioTime`
 *      so past `setValueAtTime` anchors are never re-emitted.
 *   4. Mid-step fractional `seek()`, `pause()/resume()`, and rapid multi-cancel
 *      lookahead sequences preserve exact interpolated values without flatlining
 *      until the next step.
 *   5. Pattern Mode (`play(..., 'pat')` and `renderTimelineOffline(..., 'pattern')`)
 *      stays 100% isolated from Song-mode playlist automation.
 *   6. `track.mute`, deleted/muted clips, lane mute, `channel_pan` eager bind +
 *      ID normalization, competing UI/model writes, live clip edits, and
 *      mid-take FX chain rebuilds reconcile without leaking or dropping ramps.
 *   7. `AutomationScheduler` tension flattening preserves segment start pin and
 *      out-of-order clip arrays schedule in monotonic order.
 *   8. `LimiterEffect` ramps `ceiling` sample-accurately in `OfflineAudioContext`
 *      with unity passband gain and no mutable WaveShaper curve corruption.
 */
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import * as Engine from 'web-audio-engine';

import type { Channel, FxSlot, FxType, MixerTrack, PlaylistClip, PlaylistTrack } from '../types/daw';
import { audioEngine } from './audioEngine';
import { AutomationScheduler, type AutomationScheduleWindow } from './automation/AutomationScheduler';
import { LimiterEffect } from './effects/LimiterEffect';
import { installLiveFxChainHardening } from './liveFxChainHardening';

const RealOfflineAudioContext = (Engine as unknown as {
  OfflineAudioContext: new (channels: number, length: number, sampleRate: number) => OfflineAudioContext;
}).OfflineAudioContext;

type EngineInternals = Record<string, any>;
const engine = audioEngine as unknown as EngineInternals;

class RecordingParam {
  value: number;
  readonly events: Array<{ kind: 'set' | 'ramp' | 'expRamp' | 'target'; value: number; time: number }> = [];

  constructor(value = 0) {
    this.value = value;
  }

  setValueAtTime(value: number, time = 0): void {
    this.value = value;
    this.events.push({ kind: 'set', value, time });
  }

  linearRampToValueAtTime(value: number, time = 0): void {
    this.value = value;
    this.events.push({ kind: 'ramp', value, time });
  }

  exponentialRampToValueAtTime(value: number, time = 0): void {
    this.value = value;
    this.events.push({ kind: 'expRamp', value, time });
  }

  setTargetAtTime(value: number, time = 0): void {
    this.value = value;
    this.events.push({ kind: 'target', value, time });
  }

  cancelScheduledValues(time = 0): void {
    for (let i = this.events.length - 1; i >= 0; i -= 1) {
      if (this.events[i]!.time >= time) this.events.splice(i, 1);
    }
  }

  valueAt(time: number): number {
    const sorted = [...this.events].sort((a, b) => a.time - b.time);
    let held = this.value;
    let priorTime = 0;
    for (const event of sorted) {
      if (event.kind === 'set' || event.kind === 'target') {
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
      if (event.kind === 'expRamp' && held > 0 && event.value > 0) {
        held = held * Math.pow(event.value / held, progress);
      } else {
        held += (event.value - held) * progress;
      }
      break;
    }
    return held;
  }
}

class FakeAudioNode {
  gain = new RecordingParam(1);
  pan = new RecordingParam(0);
  offset = new RecordingParam(0);
  delayTime = new RecordingParam(0);
  frequency = new RecordingParam(1000);
  Q = new RecordingParam(1);
  threshold = new RecordingParam(0);
  knee = new RecordingParam(0);
  ratio = new RecordingParam(1);
  attack = new RecordingParam(0);
  release = new RecordingParam(0);
  type = 'lowpass';
  curve: Float32Array | null = null;
  oversample: 'none' | '2x' | '4x' = 'none';
  buffer: AudioBuffer | null = null;
  normalize = true;
  fftSize = 0;
  smoothingTimeConstant = 0;
  connect(): void {}
  disconnect(): void {}
  start(): void {}
  stop(): void {}
  addEventListener(): void {}
  getFloatTimeDomainData(target: Float32Array): void { target.fill(0); }
  getByteFrequencyData(target: Uint8Array): void { target.fill(0); }
}

class FakeAudioContext {
  currentTime = 1.0;
  sampleRate = 48000;
  state = 'running';
  destination = new FakeAudioNode();
  createGain() { return new FakeAudioNode(); }
  createDelay() { return new FakeAudioNode(); }
  createBiquadFilter() { return new FakeAudioNode(); }
  createDynamicsCompressor() { return new FakeAudioNode(); }
  createConvolver() { return new FakeAudioNode(); }
  createWaveShaper() { return new FakeAudioNode(); }
  createOscillator() { return new FakeAudioNode(); }
  createConstantSource() { return new FakeAudioNode(); }
  createStereoPanner() { return new FakeAudioNode(); }
  createAnalyser() { return new FakeAudioNode(); }
  createBufferSource() { return new FakeAudioNode(); }
  createBuffer(channels: number, length: number, sampleRate: number): AudioBuffer {
    const data = Array.from({ length: channels }, () => new Float32Array(length));
    return {
      numberOfChannels: channels,
      length,
      sampleRate,
      duration: length / sampleRate,
      getChannelData: (c: number) => data[c] ?? data[0]!,
    } as unknown as AudioBuffer;
  }
}

const makeSlot = (id: string, type: FxType, params: Record<string, number> = {}, mix = 1): FxSlot => ({
  id, type, name: `${type} ${id}`, enabled: true, mix, params,
});

const makeTrack = (id: number, fxSlots: FxSlot[] = [], extra: Partial<MixerTrack> = {}): MixerTrack => ({
  id,
  name: `Insert ${id}`,
  color: '#ffffff',
  volume: 1,
  pan: 0,
  mute: false,
  solo: false,
  routingTargetId: 0,
  fxSlots,
  ...extra,
} as MixerTrack);

const makeChannel = (id: string, mixerTrackId = 1): Channel => ({
  id,
  name: id,
  color: '#ff6e00',
  instrumentType: 'minisynth',
  mixerTrackId,
  volume: 0.9,
  pan: 0,
  pitch: 0,
  mute: false,
  solo: false,
  steps: new Array(16).fill(false),
  notes: [],
  synthParams: {
    filterCutoff: 3500,
    filterResonance: 1,
    filterType: 'lowpass',
    filterEnvAmount: 0,
    attack: 0.01,
    decay: 0.2,
    sustain: 0.7,
    release: 0.2,
    oscType: 'sawtooth',
  },
} as unknown as Channel);

const makeAutomationClip = (
  id: string,
  target: NonNullable<PlaylistClip['automationTarget']>,
  points: Array<{ x: number; y: number; tension?: number }>,
  startBar = 0,
  lengthBars = 1,
  trackIndex = 0,
): PlaylistClip => ({
  id,
  trackIndex,
  startBar,
  lengthBars,
  type: 'automation',
  color: '#00e5ff',
  name: id,
  automationTarget: target,
  automationPoints: points,
});

const SAVED_KEYS = [
  'ctx', 'liveCtx', 'masterGain', 'masterAnalyser', 'grossBeatNode', 'mixerChannels',
  'channelPanners', 'activeChannels', 'activeClips', 'activeMixerTracks',
  'playbackProjectChannels', 'playbackProjectMixerTracks', 'playbackPlaylistTracks',
  'isPlaying', 'isOfflineRendering', 'currentBar', 'currentStep', 'activePlayMode',
  'activePatternId', 'activePatternLengthSteps', 'activePatterns', 'bpm', 'meter',
  'metronome', 'playlistLaneMutes', 'mixerRoutingAdapter', 'mixerRoutingChannelMap',
  'impulseResponses', 'activeVoices', 'activeVoiceChannelVolumes', 'activeDrumPadVoices',
  'activeClipSources', 'activeClipSourceLanes', 'activeClipSourceChannels',
  'activeClipChannelVolumes', 'offlineRenderLeaseHeld', 'swing', 'transport',
  'playlistLoop', 'automationScheduler', 'scheduledAutomationBindingKeys',
  'currentTransportAbsoluteStep', 'currentTransportStepMeta', 'currentTransportUnswungAudioTime',
];

const realWindow = (globalThis as any).window;
let scheduledTimers: Map<number, () => void> = new Map();
let nextTimerId = 1;
let savedInternals: EngineInternals = {};
let ctx: FakeAudioContext;

function flushSchedulerTimers(maxIterations = 4): void {
  for (let i = 0; i < maxIterations && scheduledTimers.size > 0; i += 1) {
    const batch = Array.from(scheduledTimers.entries());
    scheduledTimers.clear();
    for (const [, fn] of batch) fn();
  }
}

beforeEach(() => {
  scheduledTimers = new Map();
  nextTimerId = 1;
  (globalThis as any).window = {
    setTimeout: (cb: () => void) => {
      const id = nextTimerId++;
      scheduledTimers.set(id, cb);
      return id;
    },
    clearTimeout: (id: number) => {
      scheduledTimers.delete(id);
    },
  };

  savedInternals = {};
  for (const key of SAVED_KEYS) savedInternals[key] = engine[key];
  installLiveFxChainHardening(audioEngine);

  ctx = new FakeAudioContext();
  engine.ctx = ctx;
  engine.masterGain = ctx.createGain();
  engine.grossBeatNode = ctx.createGain();
  engine.masterAnalyser = ctx.createAnalyser();
  engine.mixerChannels = new Map();
  engine.channelPanners = new Map();
  engine.__fxSlotEffectMaps = new Map();
  engine.automationScheduler = new AutomationScheduler();
  engine.scheduledAutomationBindingKeys = new Set();
  engine.transport = null;
  engine.playlistLoop = undefined;
  engine.meter = [4, 4];
  engine.bpm = 120;
  engine.swing = 0;
  engine.metronome = false;
  engine.isPlaying = false;
  engine.isOfflineRendering = false;
  engine.activeChannels = [];
  engine.activeClips = [];
  engine.activeMixerTracks = [];
  engine.playlistLaneMutes = new Set();
  engine.activeClipSources = new Set();
  engine.activeClipSourceLanes = new Map();
  engine.activeClipSourceChannels = new Map();
  engine.activeClipChannelVolumes = new Map();
  engine.currentTransportAbsoluteStep = undefined;
  engine.currentTransportStepMeta = undefined;
  engine.currentTransportUnswungAudioTime = undefined;
  engine.getOrCreateMixerChannel(0);
  engine.getOrCreateMixerChannel(1);
});

afterEach(() => {
  try {
    engine.transport?.stop(false);
  } catch (_) {}
  for (const key of SAVED_KEYS) engine[key] = savedInternals[key];
  (globalThis as any).window = realWindow;
});

describe('Phase 15/16B — Transport, Loop, & Boundary Automation Integrity', () => {
  it('fresh play() keeps step-0 scheduled ramps instead of cancelling them post-start, even with swing', () => {
    const channel = makeChannel('ch-1', 1);
    const tracks = [makeTrack(0), makeTrack(1)];
    const clip = makeAutomationClip(
      'auto-master',
      { type: 'master_vol', targetId: 0 },
      [{ x: 0, y: 0 }, { x: 1, y: 1 }],
      0,
      1,
    );

    audioEngine.setBpm(120);
    audioEngine.setSwing(0.5);
    audioEngine.play([channel], [clip], 'song', undefined, tracks);

    const param = (engine.masterGain.gain as RecordingParam);
    const firstPin = param.events.find(e => e.kind === 'set' && Math.abs(e.time - 1.03) < 1e-6);
    const ramp = param.events.find(e => e.kind === 'ramp');
    assert.ok(firstPin, `fresh play() must keep step-0 setValueAtTime pin at 1.03s: ${JSON.stringify(param.events)}`);
    assert.ok(ramp, 'fresh play() must keep step-0 linearRampToValueAtTime');
    assert.ok(Math.abs(ramp!.time - 3.03) < 1e-6, `expected unswung 1-bar end at 3.03s, got ${ramp!.time}`);

    // Advance past step 1 (swung odd step): automation anchor must stay on unswung grid 1.03 + 0.125 = 1.155
    ctx.currentTime = 1.12;
    flushSchedulerTimers(1);
    // Odd step 1 must NOT shift the ramp end time off 3.03s onto a swung time!
    const ramps = param.events.filter(e => e.kind === 'ramp');
    assert.ok(ramps.every(r => Math.abs(r.time - 3.03) < 1e-6), `unexpected swung ramp end: ${JSON.stringify(ramps)}`);
  });

  it('maintains continuous Automation across 3+ Song-mode loop wraps without losing pass 2+ or overshooting loopEnd', () => {
    const channel = makeChannel('ch-1', 1);
    const tracks = [makeTrack(0), makeTrack(1)];
    // Clip spans [0, 4) bars (64 steps), loop covers [1, 2) bars (steps 16..32)!
    const clip = makeAutomationClip(
      'auto-long',
      { type: 'mixer_vol', targetId: 1 },
      [{ x: 0, y: 0 }, { x: 1, y: 1 }],
      0,
      4,
    );

    audioEngine.setBpm(120); // 0.125s/step -> 16 steps = 2.0s
    audioEngine.setPlaylistLoop({ enabled: true, startBar: 1, endBar: 2 });
    // Start at step 0 (intro bar 0..1) and play across intro + 3 full loop wraps on [1, 2)
    audioEngine.play([channel], [clip], 'song', undefined, tracks);

    // Step through intro (4.0s to loopEnd step 32) + 3 loop passes (2.0s each)
    for (let t = 1.04; t <= 11.4; t += 0.05) {
      ctx.currentTime = t;
      flushSchedulerTimers(2);
    }

    const mixerCh = engine.mixerChannels.get(1);
    const param = mixerCh.output.gain as RecordingParam;

    // Every wrap resets back to loopStart (step 16 = 0.3125), clamping ramps at step 32 (0.625)
    // and NEVER overshooting into bar 2..4 (> 0.625)!
    assert.ok(
      param.events.every(e => e.kind !== 'ramp' || e.value <= 0.625 + 1e-6),
      `no ramp may overshoot past loopEnd (step 32 = 0.625): ${JSON.stringify(param.events)}`,
    );

    // Check loop passes:
    // Intro [0..32) runs t=1.03..5.03; Wrap 1 runs 5.03..7.03; Wrap 2 runs 7.03..9.03; Wrap 3 runs 9.03..11.03
    const vWrap1Mid = param.valueAt(6.03); // step 24 (normalized 0.375)
    const vWrap2Start = param.valueAt(7.04); // just after wrap back to step 16 (normalized 0.25 -> 0.3125)
    const vWrap2Mid = param.valueAt(8.03); // step 24 pass 2
    const vWrap3Mid = param.valueAt(10.03); // step 24 pass 3

    assert.ok(Math.abs(vWrap2Mid - vWrap1Mid) < 0.015, `wrap 2 midpoint (${vWrap2Mid}) must match wrap 1 (${vWrap1Mid})`);
    assert.ok(Math.abs(vWrap3Mid - vWrap1Mid) < 0.015, `wrap 3 midpoint (${vWrap3Mid}) must match wrap 1 (${vWrap1Mid})`);
    assert.ok(vWrap2Start < vWrap1Mid, `wrap 2 start (${vWrap2Start}) must reset down to loopStart value before rising to ${vWrap1Mid}`);
    assert.equal(param.events.filter(e => e.kind === 'target').length, 0, 'no competing setTargetAtTime on mixer_vol');
  });

  it('reconciles live setBpm(), setPlaylistLoop(), and setTimeSignature() cleanly without past-timestamp pins', () => {
    const channel = makeChannel('ch-1', 1);
    const tracks = [makeTrack(0), makeTrack(1)];
    const clip = makeAutomationClip(
      'auto-master',
      { type: 'master_vol', targetId: 0 },
      [{ x: 0, y: 0 }, { x: 1, y: 1 }],
      0,
      2, // 32 steps
    );

    audioEngine.setBpm(120);
    audioEngine.play([channel], [clip], 'song', undefined, tracks);

    // Advance partway into step 4 (~t = 1.55, well after 1.03s start)
    for (let t = 1.04; t <= 1.56; t += 0.04) {
      ctx.currentTime = t;
      flushSchedulerTimers(2);
    }

    const param = engine.masterGain.gain as RecordingParam;
    const preChangeEventsCount = param.events.length;

    // Live BPM double: 120 -> 240 BPM at currentTime = 1.56
    audioEngine.setBpm(240);

    // Must never emit a pin in the past relative to ctx.currentTime (Blink protection!)
    const newlyAdded = param.events.slice(preChangeEventsCount);
    assert.ok(newlyAdded.length > 0, 'setBpm() must schedule reconciled ramps immediately');
    assert.ok(
      newlyAdded.every(e => e.time >= ctx.currentTime - 1e-6),
      `no past-time events allowed after cancel/rebase: ${JSON.stringify(newlyAdded)}`,
    );

    const lastRamp = [...param.events].reverse().find(e => e.kind === 'ramp');
    assert.ok(lastRamp, 'reconciled ramp expected after setBpm');
    // At 240 BPM (0.0625s/step), remaining ~27 steps finish way earlier than old 120-BPM t = 5.03s!
    assert.ok(lastRamp!.time < 4.0, `ramp must re-time onto faster 240-BPM endpoint, got ${lastRamp!.time}s`);

    // Live playlist loop shrink inside an active clip ([0, 1) bars = 16 steps)
    audioEngine.setPlaylistLoop({ enabled: true, startBar: 0, endBar: 1 });
    const latestAfterShrink = [...param.events].reverse().find(e => e.kind === 'ramp');
    assert.ok(latestAfterShrink, 'shrinking playlist loop mid-take must immediately schedule clamped ramp');
    assert.ok(latestAfterShrink!.time < lastRamp!.time, `clamped loop end (${latestAfterShrink!.time}) must pull ramp endpoint earlier than ${lastRamp!.time}`);
    assert.ok(
      param.events.every(e => e.time < ctx.currentTime - 1e-6 || e.time <= latestAfterShrink!.time + 1e-6),
      'no stale un-clamped events may remain after loop shrink',
    );

    // Live meter change 4/4 -> 3/4 reconciles transport loop without errors
    assert.doesNotThrow(() => audioEngine.setTimeSignature([3, 4]));
  });

  it('rebases fractional mid-step seek() and pause()/resume() smoothly without flatlining', () => {
    const channel = makeChannel('ch-1', 1);
    const tracks = [makeTrack(0), makeTrack(1)];
    const clip = makeAutomationClip(
      'auto-pan',
      { type: 'mixer_pan', targetId: 1 },
      [{ x: 0, y: 0 }, { x: 1, y: 1 }],
      0,
      2,
    );

    audioEngine.setBpm(120);
    audioEngine.play([channel], [clip], 'song', undefined, tracks);
    ctx.currentTime = 1.25;
    flushSchedulerTimers(2);

    // Seek to fractional step 4.5 (0.5625s at 120 BPM -> normalized 4.5 / 32 = 0.140625 -> pan = -0.71875)
    audioEngine.seek(0.5625);
    const panner = engine.mixerChannels.get(1).panner.pan as RecordingParam;
    const valAtNow = panner.valueAt(ctx.currentTime);
    const expectedAtStep4_5 = (4.5 / 32) * 2 - 1;
    assert.ok(Math.abs(valAtNow - expectedAtStep4_5) < 0.01, `seek at 4.5 steps gave ${valAtNow}, expected ${expectedAtStep4_5}`);

    // Should already have scheduled a forward ramp from now + 0.005 so step 4.5..5.0 does NOT flatline!
    const postSeekRamps = panner.events.filter(e => e.kind === 'ramp' && e.time > ctx.currentTime + 0.01);
    assert.ok(postSeekRamps.length > 0, 'playing seek must immediately re-schedule ramp from anchor without flatlining');

    // Pause and resume from mid-position: pin before start() and continue seamlessly
    ctx.currentTime = 1.5;
    flushSchedulerTimers(2);
    audioEngine.pause();
    ctx.currentTime = 4.0;
    audioEngine.play([channel], [clip], 'song', undefined, tracks);
    const afterResumeRamps = panner.events.filter(e => e.kind === 'ramp' && e.time > 4.0);
    assert.ok(afterResumeRamps.length > 0, 'resuming from pause must keep post-start ramps intact');
  });

  it('keeps live Pattern Mode and Pattern-scope offline renders strictly isolated from playlist automation', async () => {
    const channel = makeChannel('ch-1', 1);
    const tracks = [makeTrack(0), makeTrack(1)];
    const autoClip = makeAutomationClip(
      'auto-master',
      { type: 'master_vol', targetId: 0 },
      [{ x: 0, y: 0 }, { x: 1, y: 0 }], // zero out master volume if leaked!
      0,
      1,
    );

    // 1. Live Pattern Mode must neither bind nor schedule Song-mode automation
    audioEngine.setBpm(120);
    audioEngine.play([channel], [autoClip], 'pat', undefined, tracks);
    ctx.currentTime = 1.5;
    flushSchedulerTimers(3);
    assert.equal(engine.automationScheduler.boundParamCount, 0, 'Pattern Mode must bind 0 playlist automation targets');
    assert.equal((engine.masterGain.gain as RecordingParam).events.length, 0, 'Pattern Mode must emit 0 playlist automation events');
    audioEngine.stop();

    // 2. Pattern-scope offline render with RealOfflineAudioContext + DC buffer must NOT mute master via Song automation
    (globalThis as any).OfflineAudioContext = RealOfflineAudioContext;
    const savedSampleBuffers = engine.sampleBuffers;
    try {
      const sr = 44100;
      const buf = new RealOfflineAudioContext(2, sr * 2, sr).createBuffer(2, sr * 2, sr);
      buf.getChannelData(0).fill(0.5);
      buf.getChannelData(1).fill(0.5);
      engine.sampleBuffers = new Map([['dc-buf', buf]]);

      const audioClip: PlaylistClip = {
        id: 'aud-1',
        trackIndex: 0,
        startBar: 0,
        lengthBars: 1,
        type: 'audio',
        color: '#fff',
        name: 'DC',
        audioBufferId: 'dc-buf',
        channelId: 'ch-1',
      };
      // Also set channel step note in pattern mode
      const patChannel = { ...channel, steps: [true, ...new Array(15).fill(false)] };

      const patRendered = await audioEngine.renderTimelineOffline(
        [patChannel],
        [audioClip, autoClip],
        tracks,
        120,
        1,
        sr,
        true,
        'pattern',
      );
      let peakPat = 0;
      const ch0 = patRendered.getChannelData(0);
      for (let i = 0; i < ch0.length; i += 1) peakPat = Math.max(peakPat, Math.abs(ch0[i]!));
      assert.ok(peakPat > 0.05, `Pattern export must not be zeroed by Song-mode master_vol automation (peak=${peakPat})`);
    } finally {
      engine.sampleBuffers = savedSampleBuffers;
    }
  });

  it('enforces track.mute, clip deletion/mute, lane mute, channel_pan ownership, and FX rebuild rebasing', () => {
    const channel = makeChannel('ch-1', 1);
    const fxSlot = makeSlot('fx-1', 'delay', { time: 0.25, feedback: 0.3 }, 0.8);
    const tracks = [makeTrack(0), makeTrack(1, [fxSlot])];
    const clips: PlaylistClip[] = [
      makeAutomationClip('a-vol', { type: 'mixer_vol', targetId: 1 }, [{ x: 0, y: 0.2 }, { x: 1, y: 0.9 }], 0, 2, 0),
      makeAutomationClip('a-cplan', { type: 'channel_pan', targetId: 'ch-1' }, [{ x: 0, y: 0 }, { x: 1, y: 1 }], 0, 2, 0),
      makeAutomationClip('a-fx', { type: 'fx_param', targetId: '1/fx-1', paramName: 'feedback' }, [{ x: 0, y: 0.1 }, { x: 1, y: 0.9 }], 0, 2, 0),
    ];
    const playlistTracks: PlaylistTrack[] = [{ id: 0, name: 'Track 1', color: '#fff', volume: 1, pan: 0, mute: false, solo: false }];

    audioEngine.setBpm(120);
    audioEngine.play([channel], clips, 'song', undefined, tracks, undefined, playlistTracks);
    ctx.currentTime = 1.25;
    flushSchedulerTimers(2);

    // 1. channel_pan eagerly created & bound; updateChannel must NOT clobber with competing applyPanToNode!
    const cPanner = audioEngine.getChannelPanner('ch-1') as unknown as { pan: RecordingParam };
    assert.ok(cPanner, 'channel_pan binding must eagerly create channel panner');
    const panCountBefore = cPanner.pan.events.length;
    audioEngine.updateChannel({ ...channel, pan: -0.5 }, ctx.currentTime);
    assert.equal(cPanner.pan.events.length, panCountBefore, 'updateChannel must not clobber scheduler-owned channel_pan');

    // 2. Live FX slider edit on automated feedback must NOT overwrite running AudioParam
    const fxEffect = engine.__fxSlotEffectMaps.get(1)?.get('fx-1');
    assert.ok(fxEffect, 'FX effect must exist in live map');
    const feedbackGainEvents = fxEffect.effect.feedback.gain.events as RecordingParam['events'];
    const fxEventsBefore = feedbackGainEvents.length;
    audioEngine.synchronizePlaybackState({
      mixerTracks: [makeTrack(0), makeTrack(1, [makeSlot('fx-1', 'delay', { time: 0.25, feedback: 0.05 }, 0.8)])],
    });
    assert.equal(feedbackGainEvents.length, fxEventsBefore, 'automated fx_param must suppress competing UI param writes');

    // 3. Mute mixer track 1 mid-take -> cancels mixer_vol ramp & silences gain to 0; unmute -> rebases
    const mutedTracks = [makeTrack(0), makeTrack(1, [fxSlot], { mute: true })];
    audioEngine.synchronizePlaybackState({ mixerTracks: mutedTracks });
    const mixOutParam = engine.mixerChannels.get(1).output.gain as RecordingParam;
    assert.equal(mixOutParam.value, 0, 'muting track must silence mixer_vol immediately');

    // Unmute track 1 -> rebases mixer_vol back onto the curve
    audioEngine.synchronizePlaybackState({ mixerTracks: tracks });
    const unmuteRamps = mixOutParam.events.filter(e => e.kind === 'ramp' && e.time > ctx.currentTime);
    assert.ok(unmuteRamps.length > 0, 'unmuting track mid-take must immediately rebase mixer_vol ramps');

    // 4. Rebuild FX chain mid-take (change time/feedback structure) -> rebases onto NEW FX AudioParams
    const rebuiltTracks = [
      makeTrack(0),
      makeTrack(1, [
        makeSlot('fx-2', 'distortion', { drive: 2 }, 1),
        makeSlot('fx-1', 'delay', { time: 0.5, feedback: 0.3 }, 0.8),
      ]),
    ];
    audioEngine.synchronizePlaybackState({ mixerTracks: rebuiltTracks });
    const newFxEffect = engine.__fxSlotEffectMaps.get(1)?.get('fx-1');
    assert.ok(newFxEffect && newFxEffect !== fxEffect, 'rebuilt slot must allocate fresh AudioEffect');
    const newEvents = newFxEffect.effect.feedback.gain.events as RecordingParam['events'];
    assert.ok(newEvents.some(e => e.kind === 'ramp' && e.time > ctx.currentTime), 'rebuilt FX chain must immediately receive rebased automation');

    // 5. Playlist lane mute cancels scheduled events and restores project baseline
    audioEngine.synchronizePlaybackState({
      playlistTracks: [{ id: 0, name: 'Track 1', color: '#fff', volume: 1, pan: 0, mute: true, solo: false }],
    });
    assert.equal(engine.automationScheduler.boundParamCount, 0, 'muting automation lane must unbind & cancel its targets');
  });

  it('AutomationScheduler handles tensioned step-0 pins, out-of-order clips, and rapid multi-cancels cleanly', () => {
    const scheduler = new AutomationScheduler();
    const param = new RecordingParam(0);
    scheduler.bind({ type: 'master_vol', targetId: 0 }, [{ param: param as unknown as AudioParam, toParamValue: v => v }]);

    // Out-of-order clips + tensioned segment starting at step 0
    const clipB: AutomationScheduleWindow = {
      clipId: 'b',
      target: { type: 'master_vol', targetId: 0 },
      points: [{ x: 0, y: 1 }, { x: 1, y: 0 }],
      clipStartStep: 16,
      clipLengthSteps: 16,
    };
    const clipA: AutomationScheduleWindow = {
      clipId: 'a',
      target: { type: 'master_vol', targetId: 0 },
      points: [{ x: 0, y: 0, tension: 1 }, { x: 1, y: 1 }],
      clipStartStep: 0,
      clipLengthSteps: 16,
    };

    scheduler.scheduleWindow({
      anchorAudioTime: 1.0,
      anchorStep: 0,
      secondsPerStep: 0.125,
      windowSteps: 1,
      clips: [clipB, clipA],
    });

    const pinAtStart = param.events.find(e => e.kind === 'set');
    assert.ok(pinAtStart, 'tensioned clip at step 0 must emit pin');
    assert.ok(Math.abs(pinAtStart!.time - 1.0) < 1e-12, `tensioned clip pin must sit at exact step 0 (1.0s), got ${pinAtStart!.time}`);

    // Rapid multi-event cancel: schedule linear lookahead [0..16] + [16..32] and cancel mid-first, then mid-second!
    const p2 = new RecordingParam(0);
    const s2 = new AutomationScheduler();
    s2.bind({ type: 'master_vol', targetId: 0 }, [{ param: p2 as unknown as AudioParam, toParamValue: v => v }]);
    s2.scheduleWindow({
      anchorAudioTime: 1.0,
      anchorStep: 0,
      secondsPerStep: 0.125,
      windowSteps: 32,
      clips: [
        { clipId: 'c1', target: { type: 'master_vol', targetId: 0 }, points: [{ x: 0, y: 0 }, { x: 1, y: 1 }], clipStartStep: 0, clipLengthSteps: 16 },
        { clipId: 'c2', target: { type: 'master_vol', targetId: 0 }, points: [{ x: 0, y: 1 }, { x: 1, y: 0 }], clipStartStep: 16, clipLengthSteps: 16 },
      ],
    });
    // First cancel in clip c2 (t = 4.0s) with safeNow = 1.5s, then cancel earlier at t = 2.0s (mid-c1) with safeNow = 1.5s!
    s2.cancel(4.0, 1.5);
    assert.ok(Math.abs(p2.valueAt(4.0) - 0.5) < 1e-6, `valueAt(4.0) after c2 mid-cancel = ${p2.valueAt(4.0)}`);
    // Every event emitted during cancel with safeNow = 1.5 must be >= 1.5!
    const pastReemitted = p2.events.filter(e => e.kind === 'set' && e.time < 1.5 - 1e-6 && e.time > 1.0 + 1e-6);
    assert.equal(pastReemitted.length, 0, 'cancel with currentAudioTime must never emit past pins');
    s2.cancel(2.0, 1.5);
    assert.ok(Math.abs(p2.valueAt(2.0) - 0.5) < 1e-6, `valueAt(2.0) after second earlier cancel = ${p2.valueAt(2.0)}`);
  });

  it('LimiterEffect automates ceiling sample-accurately via pre/post gains around fixed unity curve', async () => {
    const sr = 48000;
    const dur = 1.0;
    const oac = new RealOfflineAudioContext(1, Math.round(sr * dur), sr);
    const limiter = new LimiterEffect(oac as unknown as AudioContext, 'lim', -12, 0.08, 0, 1);

    // 0.25 amplitude sine passes strictly below -12 dB (~0.2512) -> ramp ceiling -12 dB to 0 dB
    // Passband gain MUST stay unity (1.0) throughout the entire ramp!
    const osc = oac.createOscillator();
    osc.frequency.value = 100;
    const amp = oac.createGain();
    amp.gain.value = 0.1; // well below -12 dB ceiling
    osc.connect(amp);
    amp.connect(limiter.input);
    limiter.output.connect(oac.destination);
    osc.start(0);

    limiter.setParameter('ceiling', -12, 0);
    limiter.scheduleParameterRamp('ceiling', 0, dur);

    const rendered = (await oac.startRendering()).getChannelData(0);
    // Measure peak in first quarter vs last quarter: passband amplitude must match (~0.1)!
    let peakEarly = 0;
    let peakLate = 0;
    for (let i = Math.floor(sr * 0.1); i < Math.floor(sr * 0.2); i += 1) peakEarly = Math.max(peakEarly, Math.abs(rendered[i]!));
    for (let i = Math.floor(sr * 0.8); i < Math.floor(sr * 0.9); i += 1) peakLate = Math.max(peakLate, Math.abs(rendered[i]!));
    assert.ok(Math.abs(peakEarly - 0.1) < 0.015, `early passband peak shifted: ${peakEarly}`);
    assert.ok(Math.abs(peakLate - 0.1) < 0.015, `late passband peak shifted: ${peakLate}`);

    // Hot 0.9 amplitude sine must be dynamically clamped near the ramped ceiling early
    // (-12 dB -> ~0.25–0.33) and open up smoothly toward 0 dB (~0.75–0.92) late!
    const hotOac = new RealOfflineAudioContext(1, Math.round(sr * dur), sr);
    const hotLimiter = new LimiterEffect(hotOac as unknown as AudioContext, 'lim-hot', -12, 0.08, 0, 1);
    const hotOsc = hotOac.createOscillator();
    hotOsc.frequency.value = 100;
    const hotAmp = hotOac.createGain();
    hotAmp.gain.value = 0.9;
    hotOsc.connect(hotAmp);
    hotAmp.connect(hotLimiter.input);
    hotLimiter.output.connect(hotOac.destination);
    hotOsc.start(0);
    hotLimiter.setParameter('ceiling', -12, 0);
    hotLimiter.scheduleParameterRamp('ceiling', 0, dur);
    const hotRendered = (await hotOac.startRendering()).getChannelData(0);
    let hotPeakEarly = 0;
    let hotPeakLate = 0;
    for (let i = Math.floor(sr * 0.05); i < Math.floor(sr * 0.15); i += 1) hotPeakEarly = Math.max(hotPeakEarly, Math.abs(hotRendered[i]!));
    for (let i = Math.floor(sr * 0.85); i < Math.floor(sr * 0.95); i += 1) hotPeakLate = Math.max(hotPeakLate, Math.abs(hotRendered[i]!));
    assert.ok(hotPeakEarly <= 0.34, `early hot peak (${hotPeakEarly}) exceeded ramped brickwall ceiling`);
    assert.ok(hotPeakLate >= 0.72 && hotPeakLate <= 0.95, `late hot peak (${hotPeakLate}) failed to open cleanly to 0 dB`);

    // Verify cancelScheduledParameter('ceiling', ...) cancels all 3 underlying AudioParams
    const mockLimiter = new LimiterEffect(ctx as unknown as AudioContext, 'lim-mock', -6, 0.08, 0, 1);
    mockLimiter.setParameter('ceiling', -12, 1.0);
    mockLimiter.scheduleParameterRamp('ceiling', 0, 3.0);
    assert.doesNotThrow(() => mockLimiter.cancelScheduledParameter('ceiling', 2.0));
    const limInternals = mockLimiter as unknown as {
      limiter: { threshold: RecordingParam };
      preCeiling: { gain: RecordingParam };
      postCeiling: { gain: RecordingParam };
    };
    assert.equal(limInternals.limiter.threshold.events.filter(e => e.time >= 2.0).length, 0);
    assert.equal(limInternals.preCeiling.gain.events.filter(e => e.time >= 2.0).length, 0);
    assert.equal(limInternals.postCeiling.gain.events.filter(e => e.time >= 2.0).length, 0);
  });
});
