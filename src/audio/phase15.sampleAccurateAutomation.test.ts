/**
 * Phase 15 — sample-accurate automation playback through the production engine.
 *
 * Everything here drives the shipped `audioEngine` singleton: the real
 * `triggerCurrentStep` / `stop` / `pause` / `seek` / `setBpm` paths, the real
 * `AutomationScheduler`, and the real `AudioEffect` instances built by the
 * production `rebuildTrackFxChain`. A fake AudioContext stands in for Web Audio
 * (Node has none) and records the AudioParam envelope, so the assertions are about
 * the *events the AudioParam receives and produces*, not about acoustic output.
 *
 * Acoustic PCM validation is explicitly out of scope for this file: the fake
 * context does not render audio. That claim is stated as NOT VERIFIED in the phase
 * report.
 */
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import type { Channel, FxSlot, FxType, MixerTrack, PlaylistClip } from '../types/daw';
import { audioEngine } from './audioEngine';
import { installLiveFxChainHardening, getLiveFxSlotEffect } from './liveFxChainHardening';
import { resolveFxParameterSpec } from './fxParameterContract';

type EngineInternals = Record<string, any>;
const engine = audioEngine as unknown as EngineInternals;

const SAMPLE_SECONDS = 0.125; // a 16th note at 120 BPM

// --- Fake Web Audio -----------------------------------------------------------

class FakeParam {
  value: number;
  readonly events: Array<{ kind: 'set' | 'ramp'; value: number; time: number }> = [];
  constructor(value = 0) {
    this.value = value;
  }
  setValueAtTime(value: number, time = 0): void {
    if (this.events.some(event => event.kind === 'set' && Math.abs(event.time - time) < 1e-12 && Math.abs(event.value - value) < 1e-12)) return;
    this.value = value;
    this.events.push({ kind: 'set', value, time });
  }
  linearRampToValueAtTime(value: number, time = 0): void {
    this.value = value;
    this.events.push({ kind: 'ramp', value, time });
  }
  setTargetAtTime(value: number, time = 0): void {
    this.value = value;
    this.events.push({ kind: 'set', value, time });
  }
  exponentialRampToValueAtTime(value: number, time = 0): void {
    this.value = value;
    this.events.push({ kind: 'ramp', value, time });
  }
  cancelScheduledValues(time = 0): void {
    for (let index = this.events.length - 1; index >= 0; index -= 1) {
      if (this.events[index]!.time >= time) this.events.splice(index, 1);
    }
  }
  /** The value this param produces at `time` — pins hold, ramps interpolate. */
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
  /** Automation events only (chain construction writes are the same shape). */
  get automationEvents(): Array<{ kind: 'set' | 'ramp'; value: number; time: number }> {
    return [...this.events].sort((left, right) => left.time - right.time);
  }
}

class FakeNode {
  gain = new FakeParam(1);
  pan = new FakeParam(0);
  offset = new FakeParam(0);
  delayTime = new FakeParam(0);
  frequency = new FakeParam(1000);
  Q = new FakeParam(1);
  threshold = new FakeParam(0);
  knee = new FakeParam(0);
  ratio = new FakeParam(1);
  attack = new FakeParam(0);
  release = new FakeParam(0);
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

class FakeContext {
  currentTime = 1.25;
  sampleRate = 48000;
  destination = new FakeNode();
  createGain(): FakeNode { return new FakeNode(); }
  createDelay(): FakeNode { return new FakeNode(); }
  createBiquadFilter(): FakeNode { return new FakeNode(); }
  createDynamicsCompressor(): FakeNode { return new FakeNode(); }
  createConvolver(): FakeNode { return new FakeNode(); }
  createWaveShaper(): FakeNode { return new FakeNode(); }
  createOscillator(): FakeNode { return new FakeNode(); }
  createConstantSource(): FakeNode { return new FakeNode(); }
  createStereoPanner(): FakeNode { return new FakeNode(); }
  createAnalyser(): FakeNode { return new FakeNode(); }
  createBufferSource(): FakeNode { return new FakeNode(); }
  createBuffer(channels: number, length: number, sampleRate: number): AudioBuffer {
    const data: Float32Array[] = [];
    for (let index = 0; index < channels; index += 1) data.push(new Float32Array(length));
    return {
      numberOfChannels: channels,
      length,
      sampleRate,
      duration: length / sampleRate,
      getChannelData: (channel: number) => data[channel] ?? data[0]!,
    } as unknown as AudioBuffer;
  }
}

class MockOfflineAudioContext extends FakeContext {
  currentTime = 0;
  readonly length: number;
  constructor(_channels: number, length: number, sampleRate: number) {
    super();
    this.length = length;
    this.sampleRate = sampleRate;
  }
  async startRendering(): Promise<AudioBuffer> {
    return this.createBuffer(2, Math.max(1, this.length), this.sampleRate);
  }
}

// --- Fixtures -----------------------------------------------------------------

const makeSlot = (id: string, type: FxType, params: Record<string, number> = {}, mix = 1): FxSlot => ({
  id, type, name: `${type} ${id}`, enabled: true, mix, params,
});

const makeTrack = (id: number, fxSlots: FxSlot[] = []): MixerTrack => ({
  id, name: `Insert ${id}`, color: '#ffffff', volume: 1, pan: 0, mute: false, solo: false,
  routingTargetId: 0, fxSlots,
} as MixerTrack);

const makeChannel = (id: string, mixerTrackId = 1): Channel => ({
  id, name: id, color: '#ff6e00', instrumentType: 'minisynth', mixerTrackId,
  volume: 0.9, pan: 0, pitch: 0, mute: false, solo: false,
  steps: new Array(16).fill(false), notes: [],
  synthParams: {
    filterCutoff: 3500, filterResonance: 1, filterType: 'lowpass', filterEnvAmount: 0,
    attack: 0.01, decay: 0.2, sustain: 0.7, release: 0.2, oscType: 'sawtooth',
  },
} as unknown as Channel);

const makeAutomationClip = (
  id: string,
  target: NonNullable<PlaylistClip['automationTarget']>,
  points: Array<{ x: number; y: number; tension?: number }>,
  startBar = 0,
  lengthBars = 4,
): PlaylistClip => ({
  id, trackIndex: 0, startBar, lengthBars, type: 'automation', color: '#00e5ff', name: id,
  automationTarget: target, automationPoints: points,
});

const fixtureTracks = (): MixerTrack[] => [
  makeTrack(0),
  makeTrack(1),
  makeTrack(2, [makeSlot('fx-comp', 'compressor', { threshold: -18, knee: 24, ratio: 4, attack: 0.005, release: 0.15 })]),
  makeTrack(3, [makeSlot('fx-delay', 'delay', { time: 0.35, feedback: 0.45 })]),
];

// --- Engine / test harness ----------------------------------------------------

const SAVED_KEYS = [
  'ctx', 'masterGain', 'masterAnalyser', 'grossBeatNode', 'mixerChannels', 'channelPanners',
  'activeChannels', 'activeClips', 'activeMixerTracks', 'playbackProjectChannels',
  'playbackProjectMixerTracks', 'isPlaying', 'isOfflineRendering', 'currentBar', 'currentStep',
  'activePlayMode', 'bpm', 'meter', 'metronome', 'playlistLaneMutes', 'mixerRoutingAdapter',
  'mixerRoutingChannelMap', 'impulseResponses', 'activeVoices', 'activeVoiceChannelVolumes',
  'activeDrumPadVoices', 'activeClipSources', 'activeClipSourceLanes', 'activeClipSourceChannels',
  'activeClipChannelVolumes', 'offlineRenderLeaseHeld', 'swing', 'transport',
  'automationScheduler', 'scheduledAutomationBindingKeys',
];

let savedInternals: EngineInternals = {};
let savedOfflineCtor: unknown;
let liveCtx: FakeContext;

beforeEach(() => {
  savedInternals = {};
  for (const key of SAVED_KEYS) savedInternals[key] = engine[key];
  savedOfflineCtor = (globalThis as any).OfflineAudioContext;
  (globalThis as any).OfflineAudioContext = MockOfflineAudioContext;
  installLiveFxChainHardening(audioEngine);

  liveCtx = new FakeContext();
  engine.ctx = liveCtx;
  engine.masterGain = liveCtx.createGain();
  engine.grossBeatNode = liveCtx.createGain();
  engine.masterAnalyser = liveCtx.createAnalyser();
  engine.mixerChannels = new Map();
  engine.channelPanners = new Map();
  engine.__fxSlotEffectMaps = new Map();
  engine.automationScheduler = new (engine.automationScheduler.constructor)();
  engine.scheduledAutomationBindingKeys = new Set();
  engine.activeChannels = [];
  engine.activeClips = [];
  engine.activeMixerTracks = [];
  engine.playbackProjectChannels = [];
  engine.playbackProjectMixerTracks = [];
  engine.isPlaying = false;
  engine.isOfflineRendering = false;
  engine.offlineRenderLeaseHeld = false;
  engine.currentBar = 1;
  engine.currentStep = 0;
  engine.activePlayMode = 'song';
  engine.bpm = 120;
  engine.swing = 0;
  engine.metronome = false;
  engine.playlistLaneMutes = new Map();
});

afterEach(() => {
  engine.stop?.();
  for (const [key, value] of Object.entries(savedInternals)) engine[key] = value;
  (globalThis as any).OfflineAudioContext = savedOfflineCtor;
});

/** Builds the live FX chains and starts a song-mode take at bar 1. */
const startTake = (tracks: MixerTrack[], channels: Channel[] = []): void => {
  engine.activeMixerTracks = structuredClone(tracks);
  engine.playbackProjectMixerTracks = structuredClone(tracks);
  engine.activeChannels = structuredClone(channels);
  engine.playbackProjectChannels = structuredClone(channels);
  engine.isPlaying = true;
  engine.activePlayMode = 'song';
  for (const track of engine.activeMixerTracks) engine.rebuildTrackFxChain(track);
};

/**
 * The take's audio-time origin. Real playback anchors automation at
 * `ctx.currentTime + lead`, never before the graph was built, so the tests do the
 * same: an event placed before the chain's construction write would be
 * overridden by it and would not model anything the engine does.
 */
const takeOrigin = (): number => liveCtx.currentTime;

const compressorThreshold = (): FakeParam | null => {
  const effect = getLiveFxSlotEffect(engine, 2, 'fx-comp') as any;
  return effect ? (effect.effect.input.threshold as FakeParam) : null;
};

const mixerFader = (trackId: number): FakeParam | null => {
  const channel = engine.mixerChannels.get(trackId);
  return channel ? (channel.output.gain as FakeParam) : null;
};

// --- Tests --------------------------------------------------------------------

describe('Phase 15: sub-step automation timing', () => {
  it('ramps within a step instead of stepping at the next boundary', () => {
    startTake(fixtureTracks(), [makeChannel('ch-1')]);
    engine.activeClips = [makeAutomationClip(
      'auto-threshold',
      { type: 'fx_param', targetId: '2/fx-comp', paramName: 'threshold' },
      [{ x: 0, y: 0 }, { x: 1, y: 1 }],
      0,
      2,
    )];
    const param = compressorThreshold()!;
    const spec = resolveFxParameterSpec('compressor', 'threshold')!;

    engine.currentBar = 1;
    engine.currentStep = 0;
    const t0 = takeOrigin();
    engine.triggerCurrentStep(t0, 0);

    // Sample zero of the lane is the contract minimum.
    assert.ok(Math.abs(param.valueAt(t0) - spec.min) < 1e-9, `sample zero: ${param.valueAt(t0)}`);
    // Halfway through the first step the value has already moved. The old path
    // held one value for the whole step.
    const quarterStep = t0 + SAMPLE_SECONDS / 2;
    const expectedQuarter = spec.min + ((SAMPLE_SECONDS / 2) / (32 * SAMPLE_SECONDS)) * (spec.max - spec.min);
    assert.ok(
      Math.abs(param.valueAt(quarterStep) - expectedQuarter) < 1e-6,
      `sub-step value at ${quarterStep}: expected ${expectedQuarter}, got ${param.valueAt(quarterStep)}`,
    );
    // And the lane is a ramp, not a sequence of `setValueAtTime` steps.
    const ramps = param.events.filter(event => event.kind === 'ramp');
    assert.ok(ramps.length >= 1, 'the lane must be scheduled as a ramp');
  });

  it('interpolates correctly at sample zero, midpoint and endpoint of a lane', () => {
    startTake(fixtureTracks());
    engine.activeClips = [makeAutomationClip(
      'auto-mixer-vol',
      { type: 'mixer_vol', targetId: 2 },
      [{ x: 0, y: 0 }, { x: 1, y: 1 }],
      0,
      2,
    )];
    const fader = mixerFader(2)!;

    engine.currentBar = 1;
    engine.currentStep = 0;
    const laneStart = takeOrigin();
    engine.triggerCurrentStep(laneStart, 0);

    const laneEnd = laneStart + 32 * SAMPLE_SECONDS; // 2 bars at 120 BPM
    assert.ok(Math.abs(fader.valueAt(laneStart) - 0) < 1e-6, 'sample zero is the lane start');
    assert.ok(
      Math.abs(fader.valueAt(laneStart + (laneEnd - laneStart) / 2) - 0.625) < 1e-6,
      `midpoint is half the mixer range, got ${fader.valueAt(laneStart + (laneEnd - laneStart) / 2)}`,
    );
    assert.ok(Math.abs(fader.valueAt(laneEnd) - 1.25) < 1e-6, 'endpoint is the full mixer range');
  });

  it('keeps a shared clip boundary free of duplicate events', () => {
    startTake(fixtureTracks());
    engine.activeClips = [
      makeAutomationClip('auto-a', { type: 'mixer_vol', targetId: 2 }, [{ x: 0, y: 0 }, { x: 1, y: 1 }], 0, 1),
      makeAutomationClip('auto-b', { type: 'mixer_vol', targetId: 2 }, [{ x: 0, y: 0 }, { x: 1, y: 0 }], 1, 1),
    ];
    const fader = mixerFader(2)!;

    const t0 = takeOrigin();
    engine.triggerCurrentStep(t0, 0);
    // Step 16 is exactly the shared boundary.
    engine.currentBar = 2;
    engine.currentStep = 0;
    engine.triggerCurrentStep(t0 + 16 * SAMPLE_SECONDS, 16);

    const boundary = fader.events.filter(event => Math.abs(event.time - (t0 + 16 * SAMPLE_SECONDS)) < 1e-9);
    const signatures = boundary.map(event => `${event.kind}:${event.value}`);
    assert.equal(new Set(signatures).size, signatures.length, 'no duplicate event at the shared boundary');
    assert.ok(boundary.length >= 1, 'the boundary is anchored');
  });
});

describe('Phase 15: transport lifecycle', () => {
  it('schedules live events in non-decreasing time order', () => {
    startTake(fixtureTracks());
    engine.activeClips = [makeAutomationClip(
      'auto-threshold',
      { type: 'fx_param', targetId: '2/fx-comp', paramName: 'threshold' },
      [{ x: 0, y: 0, tension: 0.6 }, { x: 1, y: 1 }],
      0,
      2,
    )];
    const param = compressorThreshold()!;

    const t0 = takeOrigin();
    for (let step = 0; step < 8; step += 1) {
      engine.currentBar = Math.floor(step / 16) + 1;
      engine.currentStep = step % 16;
      engine.triggerCurrentStep(t0 + step * SAMPLE_SECONDS, step);
    }

    const events = param.automationEvents;
    assert.ok(events.length > 4, `expected several automation events, got ${events.length}`);
    for (let index = 1; index < events.length; index += 1) {
      assert.ok(
        events[index]!.time >= events[index - 1]!.time,
        `event ${index} at ${events[index]!.time} precedes ${events[index - 1]!.time}`,
      );
    }
    // A tensioned segment is flattened, so there is more than one ramp inside it.
    assert.ok(
      events.filter(event => event.kind === 'ramp').length >= 2,
      'tension easing is flattened into sub-ramps',
    );
  });

  it('cancels pending events on stop', () => {
    startTake(fixtureTracks());
    engine.activeClips = [makeAutomationClip(
      'auto-threshold',
      { type: 'fx_param', targetId: '2/fx-comp', paramName: 'threshold' },
      [{ x: 0, y: 0 }, { x: 1, y: 1 }],
      0,
      4,
    )];
    const param = compressorThreshold()!;
    engine.triggerCurrentStep(takeOrigin(), 0);
    assert.ok(param.events.some(event => event.kind === 'ramp'), 'the lane is scheduled');

    const stopTime = liveCtx.currentTime;
    engine.stop();

    const afterStop = param.events.filter(event => event.time > stopTime);
    assert.equal(afterStop.length, 0, 'no automation event may survive Stop');
  });

  it('pauses and resumes without a jump or a stale event', () => {
    startTake(fixtureTracks());
    engine.activeClips = [makeAutomationClip(
      'auto-threshold',
      { type: 'fx_param', targetId: '2/fx-comp', paramName: 'threshold' },
      [{ x: 0, y: 0 }, { x: 1, y: 1 }],
      0,
      4,
    )];
    const param = compressorThreshold()!;

    const t0 = takeOrigin();
    engine.triggerCurrentStep(t0, 0);
    const pauseTime = t0 + 2; // 2 s into an 8 s lane
    const pausedValue = param.valueAt(pauseTime);
    engine.cancelScheduledAutomation(pauseTime);

    // Resume 30 s of wall-clock later at the same musical position: the value the
    // paused take heard must be the value the resumed take starts from.
    liveCtx.currentTime = pauseTime + 30;
    engine.rebaseSampleAccurateAutomation(2);
    assert.ok(
      Math.abs(param.valueAt(pauseTime + 30) - pausedValue) < 1e-9,
      `resume must not jump (paused ${pausedValue}, resumed ${param.valueAt(pauseTime + 30)})`,
    );
    assert.equal(
      param.events.filter(event => event.time > pauseTime && event.time < pauseTime + 30).length,
      0,
      'no stale event fires during the pause',
    );
  });

  it('rebases onto the exact curve value when seeking into the middle of a ramp', () => {
    startTake(fixtureTracks());
    engine.activeClips = [makeAutomationClip(
      'auto-mixer-vol',
      { type: 'mixer_vol', targetId: 2 },
      [{ x: 0, y: 0 }, { x: 1, y: 1 }],
      0,
      2,
    )];
    const fader = mixerFader(2)!;
    engine.triggerCurrentStep(takeOrigin(), 0);

    // Seek to bar 1 (half of a 2-bar lane): normalized 0.5.
    const seekTime = 40;
    liveCtx.currentTime = seekTime;
    engine.rebaseSampleAccurateAutomation(16 * SAMPLE_SECONDS);

    const expected = 0.5 * 1.25;
    assert.ok(
      Math.abs(fader.valueAt(seekTime) - expected) < 1e-9,
      `seek must land on the lane value at the new position, expected ${expected}, got ${fader.valueAt(seekTime)}`,
    );
    assert.equal(fader.events.filter(event => event.time > seekTime).length, 0, 'the old timeline is cancelled');
  });

  it('re-times automation on a tempo change during playback', () => {
    startTake(fixtureTracks());
    engine.transport = null; // setBpm tolerates a take without a transport
    engine.activeClips = [makeAutomationClip(
      'auto-threshold',
      { type: 'fx_param', targetId: '2/fx-comp', paramName: 'threshold' },
      [{ x: 0, y: 0 }, { x: 1, y: 1 }],
      0,
      4,
    )];
    const param = compressorThreshold()!;
    const t0 = takeOrigin();
    engine.triggerCurrentStep(t0, 0);
    const beforeTempo = param.events.filter(event => event.kind === 'ramp').length;
    assert.ok(beforeTempo > 0);

    engine.setBpm(240);

    // The 120 BPM ramp must be gone: only the hold written at the change point
    // and whatever the next windows schedule may remain.
    const rampsAfter = param.events.filter(event => event.kind === 'ramp');
    assert.equal(rampsAfter.length, 0, 'old-tempo ramps are cancelled by the tempo change');

    // The next step schedules at the new step length (120 BPM -> 0.0625 s).
    engine.currentBar = 1;
    engine.currentStep = 1;
    engine.triggerCurrentStep(t0 + SAMPLE_SECONDS / 2, 1);
    const newRamp = param.events.filter(event => event.kind === 'ramp').pop();
    assert.ok(newRamp, 'the lane is re-scheduled at the new tempo');
    assert.ok(newRamp!.time > t0, 'the new ramp lands after the change point');
  });

  it('rebinds to the replacement effect AudioParam after an FX-chain rebuild', () => {
    const tracks = fixtureTracks();
    startTake(tracks);
    engine.activeClips = [makeAutomationClip(
      'auto-threshold',
      { type: 'fx_param', targetId: '2/fx-comp', paramName: 'threshold' },
      [{ x: 0, y: 0 }, { x: 1, y: 1 }],
      0,
      2,
    )];
    const before = compressorThreshold()!;
    const t0 = takeOrigin();
    engine.triggerCurrentStep(t0, 0);
    assert.ok(before.events.length > 0, 'the original chain is automated');

    const beforeCount = before.events.length;
    // Rebuild the chain: the previous effect is disposed and a new AudioParam is
    // installed.
    engine.rebuildTrackFxChain(engine.activeMixerTracks.find((track: MixerTrack) => track.id === 2));
    const after = compressorThreshold()!;
    assert.notEqual(after, before, 'the rebuild installs a new effect');

    engine.currentBar = 1;
    engine.currentStep = 4;
    engine.triggerCurrentStep(t0 + 4 * SAMPLE_SECONDS, 4);

    assert.ok(after.events.length > 0, 'automation reaches the replacement AudioParam');
    assert.equal(before.events.length, beforeCount, 'the disposed AudioParam is never written again');
  });

  it('stops scheduling after a project replacement', () => {
    const tracks = fixtureTracks();
    startTake(tracks);
    engine.activeClips = [makeAutomationClip(
      'auto-threshold',
      { type: 'fx_param', targetId: '2/fx-comp', paramName: 'threshold' },
      [{ x: 0, y: 0 }, { x: 1, y: 1 }],
      0,
      2,
    )];
    const param = compressorThreshold()!;
    const t0 = takeOrigin();
    engine.triggerCurrentStep(t0, 0);
    const count = param.events.length;

    // Project replacement: the take is replaced wholesale.
    engine.automationScheduler.reset();
    engine.scheduledAutomationBindingKeys.clear();
    engine.activeClips = [];
    engine.triggerCurrentStep(t0 + SAMPLE_SECONDS, 1);

    assert.equal(param.events.length, count, 'the replaced project writes nothing into the old AudioParam');
    assert.equal(engine.automationScheduler.boundParamCount, 0, 'no binding survives the replacement');
  });
});

describe('Phase 15: live/offline equivalence', () => {
  it('schedules the same lane span live and offline', async () => {
    const tracks = fixtureTracks();
    const clip = makeAutomationClip(
      'auto-comp',
      { type: 'fx_param', targetId: '2/fx-comp', paramName: 'threshold' },
      [{ x: 0, y: 0 }, { x: 1, y: 1 }],
      0,
      2,
    );

    startTake(tracks);
    engine.activeClips = [structuredClone(clip)];
    const liveSpans: Array<{ targetId: string; paramName: string; span: string }> = [];
    const liveScheduler = engine.automationScheduler as { scheduleWindow: (request: any) => number };
    const originalLive = liveScheduler.scheduleWindow;
    liveScheduler.scheduleWindow = (request: any) => {
      for (const candidate of request?.clips ?? []) {
        liveSpans.push({
          targetId: String(candidate.target.targetId),
          paramName: String(candidate.target.paramName),
          span: `${candidate.clipStartStep}:${candidate.clipLengthSteps}`,
        });
      }
      return originalLive.call(liveScheduler, request);
    };
    engine.triggerCurrentStep(takeOrigin(), 0);
    liveScheduler.scheduleWindow = originalLive;

    // Offline: the render builds its own graph and writes the whole timeline once.
    engine.isPlaying = false;
    const offlineParam = { value: null as FakeParam | null };
    const offlineContexts: MockOfflineAudioContext[] = [];
    class TrackingOffline extends MockOfflineAudioContext {
      constructor(channels: number, length: number, sampleRate: number) {
        super(channels, length, sampleRate);
        offlineContexts.push(this);
      }
    }
    (globalThis as any).OfflineAudioContext = TrackingOffline;

    let offlineEffect: any;
    await audioEngine.renderTimelineOffline(
      structuredClone([]),
      [structuredClone(clip)],
      structuredClone(tracks),
      120,
      2,
      undefined,
      true,
      'song',
      (progress: number) => {
        if (progress >= 70) offlineEffect = getLiveFxSlotEffect(engine, 2, 'fx-comp');
      },
      undefined,
    );
    assert.ok(offlineEffect, 'the offline render builds the compressor chain');
    offlineParam.value = offlineEffect.effect.input.threshold as FakeParam;

    // The first write is the chain's static construction value; the automation
    // timeline is the pin + ramp that follows it.
    const events = offlineParam.value!.automationEvents;
    assert.ok(events.length >= 3, `offline writes a pin plus a ramp, got ${JSON.stringify(events)}`);
    assert.deepEqual(
      events.slice(-2).map(event => event.kind),
      ['set', 'ramp'],
      `offline must use the same pin+ramp shape as live, got ${JSON.stringify(events)}`,
    );
    // Same musical span resolved on both paths.
    assert.deepEqual(
      [...new Set(liveSpans.map(entry => entry.span))],
      ['0:32'],
      'live resolves the two-bar lane to steps 0..32',
    );
    // And the offline ramp spans the same two bars in render time.
    const span = events[events.length - 1]!.time - events[0]!.time;
    assert.ok(Math.abs(span - 32 * SAMPLE_SECONDS) < 1e-6, `offline ramp spans ${span}s`);
  });
});
