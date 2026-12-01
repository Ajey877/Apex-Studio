/**
 * Phase 15 review correction — stable automation binding identity.
 *
 * ## The defect this file locks down
 *
 * `triggerCurrentStep` rebinds every scheduler-backed automation target on every
 * song step (see `bindSampleAccurateAutomationTargets`). The scheduler keys its
 * scheduling history by `(target, param index)` and used to treat a binding as
 * "new" whenever the `AudioParam` identity *or* the normalized->value conversion
 * identity changed. The builders in `automationTargetBindings` used to produce a
 * fresh `effectParamSurface` object per call (FX) and a fresh inline closure per
 * call (aux sends), so `fx_mix`, `fx_param`, `mixer_send1` and `mixer_send2`
 * looked like a replaced graph on *every single step*. `AutomationScheduler.bind`
 * then discarded the entry's event history, which broke:
 *
 *   - cancellation, because the scheduler no longer knew which event was in flight;
 *   - hold, because the interpolated value at the cancel instant was lost;
 *   - duplicate suppression, because the "last event written" record was gone.
 *
 * The correction caches those identities (one surface per `(effect, paramName)`,
 * one conversion per `(fxType, paramId)`, module-level aux-send conversion) so an
 * ordinary step callback is idempotent, while a *real* graph replacement still
 * rebinds: a rebuilt chain hands back a different `AudioEffect`, hence a different
 * surface, hence a fresh entry.
 *
 * ## Why these tests drive the engine instead of the scheduler
 *
 * A test that constructs `AutomationParamBinding`s by hand would create the same
 * object twice and prove nothing about binding identity — that is exactly the bug
 * class being fixed. Everything below therefore goes through the production path:
 * the real `audioEngine` singleton, the real `triggerCurrentStep` /
 * `cancelScheduledAutomation` / `rebaseSampleAccurateAutomation` entry points,
 * `bindSampleAccurateAutomationTargets` -> `buildFxTargetBinding` /
 * `buildTargetBindings`, and the real `AudioEffect` instances produced by
 * `rebuildTrackFxChain`. Only the Web Audio context is faked (Node has none), and
 * the fake records the AudioParam envelope the way an `AudioParam` evaluates it.
 */
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import type { Channel, FxSlot, FxType, MixerTrack, PlaylistClip } from '../types/daw';
import { audioEngine } from './audioEngine';
import { installLiveFxChainHardening, getLiveFxSlotEffect } from './liveFxChainHardening';
import type { AutomationParamBinding } from './automation/AutomationScheduler';
import { buildFxTargetBinding, buildTargetBindings } from './automation/automationTargetBindings';
import { resolveFxParameterSpec } from './fxParameterContract';

type EngineInternals = Record<string, any>;
const engine = audioEngine as unknown as EngineInternals;

/** A 16th note at 120 BPM — one song step. */
const STEP_SECONDS = 0.125;
/** Bars 1..8 at 120 BPM. */
const LANE_BARS = 4;
const LANE_STEPS = LANE_BARS * 16;
const LANE_SECONDS = LANE_STEPS * STEP_SECONDS;

// --- Fake Web Audio -----------------------------------------------------------

type RecordedEvent = { kind: 'set' | 'ramp'; value: number; time: number };

class FakeParam {
  value: number;
  readonly events: RecordedEvent[] = [];
  constructor(value = 0) {
    this.value = value;
  }
  setValueAtTime(value: number, time = 0): void {
    if (this.events.some(e => e.kind === 'set' && Math.abs(e.time - time) < 1e-12 && Math.abs(e.value - value) < 1e-12)) return;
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
  /** The value an `AudioParam` produces at `time`: pins hold, ramps interpolate. */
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
  get sorted(): RecordedEvent[] {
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

// --- Fixtures ----------------------------------------------------------------

const makeSlot = (id: string, type: FxType, params: Record<string, number> = {}, mix = 1): FxSlot => ({
  id, type, name: `${type} ${id}`, enabled: true, mix, params,
});

const AUDIO_TRACK = 2;
const DELAY_TRACK = 3;
const AUX_TARGET = 7;
const AUX_TARGET_2 = 8;

/**
 * Track 2 carries a compressor (the `fx_param` / `fx_mix` owner) and two distinct
 * aux sends — `auxSends[0]` drives `mixer_send1`, `auxSends[1]` drives
 * `mixer_send2` (see `AutomationTargetType` in `types/daw`) — each with its own
 * resolution bus, so both send lanes have a real `GainNode` of their own.
 */
const fixtureTracks = (): MixerTrack[] => [
  makeTrack(0),
  makeTrack(1),
  {
    ...makeTrack(AUDIO_TRACK, [makeSlot('fx-comp', 'compressor', { threshold: -18, knee: 24, ratio: 4, attack: 0.005, release: 0.15 })]),
    auxSends: [{ targetId: AUX_TARGET, amount: 0.25 }, { targetId: AUX_TARGET_2, amount: 0.5 }],
  },
  makeTrack(DELAY_TRACK, [makeSlot('fx-delay', 'delay', { time: 0.35, feedback: 0.45 })]),
  makeTrack(AUX_TARGET),
  makeTrack(AUX_TARGET_2),
];

function makeTrack(id: number, fxSlots: FxSlot[] = []): MixerTrack {
  return {
    id, name: `Insert ${id}`, color: '#ffffff', volume: 1, pan: 0, mute: false, solo: false,
    routingTargetId: 0, fxSlots,
  } as MixerTrack;
}

const makeChannel = (id: string, mixerTrackId = AUDIO_TRACK): Channel => ({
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
  lengthBars = LANE_BARS,
): PlaylistClip => ({
  id, trackIndex: 0, startBar: 0, lengthBars, type: 'automation', color: '#00e5ff', name: id,
  automationTarget: target, automationPoints: points,
});

// --- Harness -----------------------------------------------------------------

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
let liveCtx: FakeContext;

beforeEach(() => {
  savedInternals = {};
  for (const key of SAVED_KEYS) savedInternals[key] = engine[key];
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
});

/**
 * Builds the live graph the way a take does: channels, aux sends, FX chains, then
 * a song-mode take. Returns the take's audio-time origin.
 */
const startTake = (tracks: MixerTrack[] = fixtureTracks(), channels: Channel[] = [makeChannel('ch-1')]): number => {
  engine.activeMixerTracks = structuredClone(tracks);
  engine.playbackProjectMixerTracks = structuredClone(tracks);
  engine.activeChannels = structuredClone(channels);
  engine.playbackProjectChannels = structuredClone(channels);
  engine.isPlaying = true;
  engine.activePlayMode = 'song';

  // Real channel construction, so fx / aux-send owners are the production nodes.
  for (const track of engine.activeMixerTracks) engine.getOrCreateMixerChannel(track.id);
  for (const track of engine.activeMixerTracks) engine.syncAuxSendsForTrack(track, engine.activeMixerTracks);
  for (const track of engine.activeMixerTracks) engine.rebuildTrackFxChain(track);
  return liveCtx.currentTime;
};

/**
 * Drives real song steps: the production look-ahead callback, one step at a time.
 *
 * `originTime` is the audio time of `firstStep`, so a resume at a later musical
 * position starts from the time the transport actually resumed at rather than
 * from the song origin.
 */
const driveSteps = (originTime: number, firstStep: number, count: number): void => {
  for (let index = 0; index < count; index += 1) {
    const step = firstStep + index;
    const time = originTime + index * STEP_SECONDS;
    engine.currentBar = Math.floor(step / 16) + 1;
    engine.currentStep = step % 16;
    engine.triggerCurrentStep(time, step);
  }
};

/** The live effect `rebuildTrackFxChain` produced for one slot. */
const liveEffect = (trackId: number, slotId: string): any =>
  getLiveFxSlotEffect(engine, trackId, slotId) as any;

/** The compressor's threshold AudioParam (the `fx_param` owner). */
const compressorThreshold = (): FakeParam => liveEffect(AUDIO_TRACK, 'fx-comp').effect.input.threshold as FakeParam;

/**
 * The wet gain that `fx_mix` drives on the compressor slot.
 *
 * `fx_mix` resolves to `effectParamSurface(effect, 'mix')`, and the live effect for
 * a compressor slot is a `WetDryEffect`, whose `setParameter('mix', v)` writes
 * `wet.gain = v` and `dry.gain = 1 - v`. Those gains are private, so the test reads
 * the `wet` GainNode the constructor created: the wrapper builds `input`, `output`,
 * `dry`, `wet` in that order, each through `ctx.createGain()`.
 */
const compressorMix = (): FakeParam => {
  const wrapper = liveEffect(AUDIO_TRACK, 'fx-comp');
  assert.ok(wrapper?.effect, 'the compressor slot is wrapped in a WetDryEffect');
  const wet = (wrapper as unknown as { wet?: { gain?: FakeParam } }).wet;
  assert.ok(wet?.gain instanceof FakeParam, 'the WetDryEffect exposes its wet GainNode');
  return wet!.gain!;
};

/** The aux-send GainNode on the source channel for one send index (0 -> send1). */
const auxSendGain = (sendIndex = 0): FakeParam => {
  const channel = engine.mixerChannels.get(AUDIO_TRACK);
  const targetId = sendIndex === 0 ? AUX_TARGET : AUX_TARGET_2;
  const gain = channel?.auxSendGains?.get(targetId);
  assert.ok(gain, `the aux send GainNode for target ${targetId} must exist in the live graph`);
  return gain.gain as FakeParam;
};

/** The normalized value the lane's curve has at a musical step position. */
const laneValueAtStep = (step: number, laneSteps = LANE_STEPS): number => {
  const progress = Math.min(1, Math.max(0, step / laneSteps));
  return progress;
};

const automationEventCount = (param: FakeParam): number => param.events.length;

// --- Issue 1: fx_param ------------------------------------------------------

describe('Phase 15 correction: stable binding identity for fx_param', () => {
  it('keeps one scheduling history across repeated step binds and does not duplicate events', () => {
    const origin = startTake();
    engine.activeClips = [makeAutomationClip(
      'auto-threshold',
      { type: 'fx_param', targetId: `${AUDIO_TRACK}/fx-comp`, paramName: 'threshold' },
      [{ x: 0, y: 0 }, { x: 1, y: 1 }],
    )];
    const param = compressorThreshold();

    // Eight ordinary step callbacks. Each one rebinds the target through
    // `buildFxTargetBinding`; the cached surface must make that a no-op.
    driveSteps(origin, 0, 8);
    const afterEight = automationEventCount(param);
    assert.ok(afterEight > 0, 'the lane is scheduled');

    // Re-driving the *same* steps must add nothing: the history survived, so the
    // idempotence check inside the scheduler can still see the last event.
    driveSteps(origin, 0, 8);
    assert.equal(
      automationEventCount(param),
      afterEight,
      're-binding and re-scheduling the same windows adds no duplicate events',
    );

    // The lane is a ramp, i.e. it follows the curve instead of stepping.
    assert.ok(
      param.sorted.some(event => event.kind === 'ramp'),
      'the lane is scheduled as a ramp',
    );

    // No two *automation* events share an instant with conflicting values. The
    // chain's construction write lands on the take origin as well, and it is not
    // part of the lane's schedule, so the check starts after it.
    const byTime = new Map<string, Set<number>>();
    for (const event of param.sorted.filter(entry => entry.time > origin + 1e-9)) {
      const key = event.time.toFixed(9);
      const values = byTime.get(key) ?? new Set<number>();
      values.add(event.value);
      byTime.set(key, values);
    }
    for (const [time, values] of byTime) {
      assert.equal(values.size, 1, `conflicting events at ${time}`);
    }
  });

  it('cancels mid-ramp at a sub-step position and holds the exact interpolated value', () => {
    const origin = startTake();
    engine.activeClips = [makeAutomationClip(
      'auto-threshold',
      { type: 'fx_param', targetId: `${AUDIO_TRACK}/fx-comp`, paramName: 'threshold' },
      [{ x: 0, y: 0 }, { x: 1, y: 1 }],
    )];
    const param = compressorThreshold();
    const spec = resolveFxParameterSpec('compressor', 'threshold')!;
    const range = spec.max - spec.min;

    // Let several step windows schedule the lane, so the cursor is well inside a
    // long ramp, then stop *inside* a step.
    driveSteps(origin, 0, 3);
    const cancelTime = origin + 2.5 * STEP_SECONDS;
    const expectedHold = spec.min + laneValueAtStep(2.5) * range;
    // The value the param is actually producing at the cancel instant.
    const curveAtCancel = param.valueAt(cancelTime);
    assert.ok(
      Math.abs(curveAtCancel - expectedHold) < 1e-6,
      `scheduled curve at the cancel instant: expected ${expectedHold}, got ${curveAtCancel}`,
    );

    engine.cancelScheduledAutomation(cancelTime);

    // 1. The held value equals the interpolated value at that exact time.
    assert.ok(
      Math.abs(param.valueAt(cancelTime) - expectedHold) < 1e-6,
      `held value at ${cancelTime}: expected ${expectedHold}, got ${param.valueAt(cancelTime)}`,
    );
    // 2. It stays held (no snap back to the ramp origin, no continuation).
    assert.ok(
      Math.abs(param.valueAt(cancelTime + 5) - expectedHold) < 1e-6,
      `value must stay held after the cancel, got ${param.valueAt(cancelTime + 5)}`,
    );
    // 3. No stale event survives the cancellation.
    assert.equal(
      param.events.filter(event => event.time > cancelTime + 1e-9).length,
      0,
      'no stale event survives the cancel',
    );
  });

  it('preserves the curve across a seek and resume', () => {
    const origin = startTake();
    engine.activeClips = [makeAutomationClip(
      'auto-threshold',
      { type: 'fx_param', targetId: `${AUDIO_TRACK}/fx-comp`, paramName: 'threshold' },
      [{ x: 0, y: 0 }, { x: 1, y: 1 }],
    )];
    const param = compressorThreshold();
    const spec = resolveFxParameterSpec('compressor', 'threshold')!;
    const range = spec.max - spec.min;

    driveSteps(origin, 0, 2);
    const pausedAt = origin + 2 * STEP_SECONDS;
    const pausedValue = param.valueAt(pausedAt);
    engine.cancelScheduledAutomation(pausedAt);

    // Resume 30 s of wall clock later at the same musical position. The rebase
    // position is in seconds: two steps in.
    liveCtx.currentTime = pausedAt + 30;
    engine.rebaseSampleAccurateAutomation(2 * STEP_SECONDS);
    assert.ok(
      Math.abs(param.valueAt(pausedAt + 30) - pausedValue) < 1e-9,
      `resume must not jump (paused ${pausedValue}, resumed ${param.valueAt(pausedAt + 30)})`,
    );

    // Seek to the middle of the lane and continue: the curve must be preserved,
    // not restarted from the lane's beginning. `rebaseSampleAccurateAutomation`
    // takes a position in *seconds*.
    const seekStep = 32;
    const seekTime = pausedAt + 40;
    liveCtx.currentTime = seekTime;
    engine.rebaseSampleAccurateAutomation(seekStep * STEP_SECONDS);
    const expectedSeek = spec.min + laneValueAtStep(seekStep) * range;
    assert.ok(
      Math.abs(param.valueAt(seekTime) - expectedSeek) < 1e-6,
      `seek lands on the curve: expected ${expectedSeek}, got ${param.valueAt(seekTime)}`,
    );

    // Resume forward from the seek point: subsequent steps extend the same curve.
    driveSteps(seekTime, seekStep, 4);
    const laterStep = seekStep + 4;
    const expectedLater = spec.min + laneValueAtStep(laterStep) * range;
    assert.ok(
      Math.abs(param.valueAt(seekTime + 4 * STEP_SECONDS) - expectedLater) < 1e-5,
      `post-seek continuation follows the curve: expected ${expectedLater}, got ${param.valueAt(seekTime + 4 * STEP_SECONDS)}`,
    );
    // The cancelled pre-seek timeline must not resurrect: between the resume hold
    // and the seek nothing may be scheduled. (Beyond the resumed window the
    // scheduler deliberately extends to the next curve anchor, so a later event is
    // correct, not stale.)
    const resumeTime = pausedAt + 30;
    assert.equal(
      param.events.filter(event => event.time > resumeTime + 1e-9 && event.time < seekTime - 1e-9).length,
      0,
      'no stale event survives the pause->seek gap',
    );
  });
});

// --- Issue 1: fx_mix --------------------------------------------------------

describe('Phase 15 correction: stable binding identity for fx_mix', () => {
  it('keeps its history across repeated binds and holds a sub-step cancel', () => {
    const origin = startTake();
    engine.activeClips = [makeAutomationClip(
      'auto-mix',
      { type: 'fx_mix', targetId: AUDIO_TRACK, paramName: 'fx-comp' },
      [{ x: 0, y: 0 }, { x: 1, y: 1 }],
    )];
    const param = compressorMix();
    assert.ok(param instanceof FakeParam, 'the fx mix surface must resolve to a live AudioParam');

    driveSteps(origin, 0, 6);
    const count = automationEventCount(param);
    assert.ok(count > 0, 'the mix lane is scheduled');

    driveSteps(origin, 0, 6);
    assert.equal(automationEventCount(param), count, 'repeated binds add no duplicate events');

    // Cancel inside a step and hold the interpolated wet/dry value.
    const cancelTime = origin + 5.5 * STEP_SECONDS;
    const expected = laneValueAtStep(5.5); // fxMixFromNormalized clamps to 0..1
    engine.cancelScheduledAutomation(cancelTime);
    assert.ok(
      Math.abs(param.valueAt(cancelTime) - expected) < 1e-6,
      `fx_mix hold: expected ${expected}, got ${param.valueAt(cancelTime)}`,
    );
    assert.ok(
      Math.abs(param.valueAt(cancelTime + 3) - expected) < 1e-6,
      'fx_mix stays held after the cancel',
    );
    assert.equal(
      param.events.filter(event => event.time > cancelTime + 1e-9).length,
      0,
      'no stale fx_mix event survives the cancel',
    );
  });

  it('still rebinds when the FX chain is rebuilt', () => {
    const origin = startTake();
    engine.activeClips = [makeAutomationClip(
      'auto-mix',
      { type: 'fx_mix', targetId: AUDIO_TRACK, paramName: 'fx-comp' },
      [{ x: 0, y: 0 }, { x: 1, y: 1 }],
    )];
    const before = compressorMix();
    driveSteps(origin, 0, 2);
    assert.ok(before.events.length > 0, 'the original effect is scheduled');

    // Replace the chain: the old effect and its AudioParams are gone.
    const track = engine.activeMixerTracks.find((entry: MixerTrack) => entry.id === AUDIO_TRACK);
    engine.rebuildTrackFxChain(track);
    const after = compressorMix();
    assert.notEqual(after, before, 'a rebuilt chain provides a new AudioParam');

    const beforeCount = before.events.length;
    driveSteps(origin + 2 * STEP_SECONDS, 2, 2);
    assert.ok(after.events.length > 0, 'the replacement chain is scheduled');
    assert.equal(before.events.length, beforeCount, 'the replaced AudioParam is never written again');
  });
});

// --- Issue 1: aux sends -----------------------------------------------------

describe('Phase 15 correction: stable binding identity for aux sends', () => {
  const runAuxSendCase = (type: 'mixer_send1' | 'mixer_send2', sendIndex: 0 | 1): void => {
    const origin = startTake();
    engine.activeClips = [makeAutomationClip(
      `auto-${type}`,
      { type, targetId: AUDIO_TRACK },
      [{ x: 0, y: 0 }, { x: 1, y: 1 }],
    )];
    const param = auxSendGain(sendIndex);

    driveSteps(origin, 0, 6);
    const count = automationEventCount(param);
    assert.ok(count > 0, 'the aux-send lane is scheduled');

    // Repeated binds must not restart the ramp history.
    driveSteps(origin, 0, 6);
    assert.equal(automationEventCount(param), count, 'repeated binds add no duplicate aux-send events');

    // Both send lanes must not fight over one send GainNode in a way that produces
    // two different values at the same instant.
    const byTime = new Map<string, Set<number>>();
    for (const event of param.sorted.filter(entry => entry.time > origin + 1e-9)) {
      const key = event.time.toFixed(9);
      const values = byTime.get(key) ?? new Set<number>();
      values.add(event.value);
      byTime.set(key, values);
    }
    for (const [time, values] of byTime) assert.equal(values.size, 1, `conflicting aux-send events at ${time}`);

    // Sub-step cancel holds the interpolated send amount (linear 0..1).
    const cancelTime = origin + 5.5 * STEP_SECONDS;
    const expected = laneValueAtStep(5.5);
    engine.cancelScheduledAutomation(cancelTime);
    assert.ok(
      Math.abs(param.valueAt(cancelTime) - expected) < 1e-6,
      `${type} hold: expected ${expected}, got ${param.valueAt(cancelTime)}`,
    );
    assert.equal(
      param.events.filter(event => event.time > cancelTime + 1e-9).length,
      0,
      'no stale aux-send event survives the cancel',
    );

    // Seek and resume preserve the curve.
    const seekStep = 32;
    const seekTime = cancelTime + 20;
    liveCtx.currentTime = seekTime;
    engine.rebaseSampleAccurateAutomation(seekStep * STEP_SECONDS);
    assert.ok(
      Math.abs(param.valueAt(seekTime) - laneValueAtStep(seekStep)) < 1e-6,
      `${type} seek lands on the curve, got ${param.valueAt(seekTime)}`,
    );
    driveSteps(seekTime, seekStep, 4);
    assert.ok(
      Math.abs(param.valueAt(seekTime + 4 * STEP_SECONDS) - laneValueAtStep(seekStep + 4)) < 1e-5,
      `${type} resumes along the curve`,
    );
  };

  it('keeps one history for mixer_send1 across step binds and cancellations', () => runAuxSendCase('mixer_send1', 0));
  it('keeps one history for mixer_send2 across step binds and cancellations', () => runAuxSendCase('mixer_send2', 1));
});

// --- Issue 1: the identity contract itself ----------------------------------

describe('Phase 15 correction: binding identity is stable per target and distinct across targets', () => {
  it('returns the same param and conversion for repeated builds of every scheduled target', () => {
    startTake();

    // The exact arguments `bindSampleAccurateAutomationTargets` passes: the same
    // live graph, the same production builders. Nothing here is a mock binding.
    const mixerChannel = engine.mixerChannels.get(AUDIO_TRACK);
    const activeTracks: MixerTrack[] = engine.activeMixerTracks;
    // Exactly how the engine derives the send owner: the send index's own
    // `targetId`, then that destination's GainNode on the source channel.
    const sendSources = (sendIndex: number) => {
      const sendTargetId = activeTracks.find(entry => entry.id === AUDIO_TRACK)?.auxSends?.[sendIndex]?.targetId;
      return {
        masterGain: engine.masterGain,
        mixerOutput: mixerChannel.output,
        mixerPanner: mixerChannel.panner,
        auxSendGain: sendTargetId === undefined ? undefined : mixerChannel.auxSendGains.get(sendTargetId),
        channelPanner: undefined,
      };
    };

    const builds: Array<[string, () => AutomationParamBinding[]]> = [
      ['fx_param', () => buildFxTargetBinding(
        { type: 'fx_param', targetId: `${AUDIO_TRACK}/fx-comp`, paramName: 'threshold' },
        activeTracks,
        (trackId, slotId) => engine.resolveLiveFxSlotEffect(trackId, slotId),
      )],
      ['fx_mix', () => buildFxTargetBinding(
        { type: 'fx_mix', targetId: AUDIO_TRACK, paramName: 'fx-comp' },
        activeTracks,
        (trackId, slotId) => engine.resolveLiveFxSlotEffect(trackId, slotId),
      )],
      ['mixer_send1', () => buildTargetBindings({ type: 'mixer_send1', targetId: AUDIO_TRACK }, sendSources(0))],
      ['mixer_send2', () => buildTargetBindings({ type: 'mixer_send2', targetId: AUDIO_TRACK }, sendSources(1))],
    ];

    const paramIndex = new Map<object, number>();
    const conversionIndex = new Map<(value: number) => number, number>();
    const tagOf = (bindings: AutomationParamBinding[]): string => bindings.map(binding => {
      let paramTag = paramIndex.get(binding.param as unknown as object);
      if (paramTag === undefined) { paramTag = paramIndex.size; paramIndex.set(binding.param as unknown as object, paramTag); }
      let conversionTag = conversionIndex.get(binding.toParamValue);
      if (conversionTag === undefined) {
        conversionTag = conversionIndex.size;
        conversionIndex.set(binding.toParamValue, conversionTag);
      }
      return `${paramTag}|${conversionTag}`;
    }).join(',');

    for (const [name, build] of builds) {
      const first = tagOf(build());
      assert.ok(first.length > 0, `${name} resolves to a binding`);
      assert.equal(tagOf(build()), first, `${name}: rebuild keeps the same surface and conversion identity`);
      assert.equal(tagOf(build()), first, `${name}: identity is stable across many rebuilds`);
    }

    // Distinct targets must not collapse onto one identity, or the scheduler would
    // confuse their histories.
    const tags = builds.map(([, build]) => tagOf(build()));
    assert.equal(new Set(tags).size, tags.length, 'each target has its own binding identity');
  });
});
