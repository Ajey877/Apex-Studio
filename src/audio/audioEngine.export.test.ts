import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import * as RealWebAudio from 'web-audio-engine';
import { audioEngine } from './audioEngine';
import type { Channel, PlaylistClip, MixerTrack } from '../types/daw';

// --- Web Audio Mock Classes ---

class MockAudioParam {
  value: number;
  events: Array<{ type: string; value: number; time: number; timeConstant?: number }> = [];

  constructor(defaultValue = 1) {
    this.value = defaultValue;
  }

  setValueAtTime(value: number, time: number): void {
    this.value = value;
    this.events.push({ type: 'setValueAtTime', value, time });
  }

  linearRampToValueAtTime(value: number, time: number): void {
    this.value = value;
    this.events.push({ type: 'linearRampToValueAtTime', value, time });
  }

  exponentialRampToValueAtTime(value: number, time: number): void {
    if (value <= 0) {
      throw new RangeError('The parameter can only be ramped to a value strictly greater than zero.');
    }
    this.value = value;
    this.events.push({ type: 'exponentialRampToValueAtTime', value, time });
  }

  setTargetAtTime(value: number, time: number, timeConstant: number): void {
    this.value = value;
    this.events.push({ type: 'setTargetAtTime', value, time, timeConstant });
  }
}

class MockAudioNode {
  readonly connections: unknown[] = [];
  connect(target: unknown): unknown {
    this.connections.push(target);
    return target;
  }
  disconnect(): void {
    this.connections.length = 0;
  }
  // Real AudioNode implements EventTarget; the transport controls clip
  // sources through 'ended' listeners.
  addEventListener(): void {}
}

class MockGainNode extends MockAudioNode {
  gain = new MockAudioParam(1);
}

class MockStereoPannerNode extends MockAudioNode {
  pan = new MockAudioParam(0);
}

class MockAnalyserNode extends MockAudioNode {
  fftSize = 512;
  smoothingTimeConstant = 0.8;
  getFloatTimeDomainData(target: Float32Array): void {
    target.fill(0);
  }
}

class MockBufferSourceNode extends MockAudioNode {
  buffer: any = null;
  playbackRate = new MockAudioParam(1);
  detune = new MockAudioParam(0);
  startCalls: Array<{ when: number; offset: number; duration: number }> = [];
  stopCalls: Array<{ when: number }> = [];

  start(when = 0, offset = 0, duration = 0): void {
    this.startCalls.push({ when, offset, duration });
  }

  stop(when = 0): void {
    this.stopCalls.push({ when });
  }
}

class MockOscillatorNode extends MockAudioNode {
  type: OscillatorType = 'sawtooth';
  frequency = new MockAudioParam(440);
  detune = new MockAudioParam(0);
  startCalls: number[] = [];
  stopCalls: number[] = [];

  start(when = 0): void {
    this.startCalls.push(when);
  }

  stop(when = 0): void {
    this.stopCalls.push(when);
  }
}

class MockBiquadFilterNode extends MockAudioNode {
  type = 'lowpass';
  frequency = new MockAudioParam(350);
  Q = new MockAudioParam(1);
  gain = new MockAudioParam(0);
}

class MockDelayNode extends MockAudioNode {
  delayTime = new MockAudioParam(0);
}

class MockConvolverNode extends MockAudioNode {
  buffer: any = null;
  normalize = true;
}

class MockWaveShaperNode extends MockAudioNode {
  curve: Float32Array | null = null;
  oversample = 'none';
}

class MockDynamicsCompressorNode extends MockAudioNode {
  threshold = new MockAudioParam(-24);
  knee = new MockAudioParam(30);
  ratio = new MockAudioParam(12);
  attack = new MockAudioParam(0.003);
  release = new MockAudioParam(0.25);
  reduction = 0;
}

class MockOfflineAudioContext {
  readonly destination = new MockAudioNode();
  readonly numberOfChannels: number;
  readonly length: number;
  readonly sampleRate: number;
  currentTime = 0;

  createdBufferSources: MockBufferSourceNode[] = [];
  createdOscillators: MockOscillatorNode[] = [];
  createdGains: MockGainNode[] = [];
  createdFilters: MockBiquadFilterNode[] = [];

  constructor(channels: number, length: number, sampleRate: number) {
    this.numberOfChannels = channels;
    this.length = length;
    this.sampleRate = sampleRate;
  }

  createGain(): MockGainNode {
    const node = new MockGainNode();
    this.createdGains.push(node);
    return node;
  }

  createStereoPanner(): MockStereoPannerNode {
    return new MockStereoPannerNode();
  }

  createAnalyser(): MockAnalyserNode {
    return new MockAnalyserNode();
  }

  createBufferSource(): MockBufferSourceNode {
    const node = new MockBufferSourceNode();
    this.createdBufferSources.push(node);
    return node;
  }

  createOscillator(): MockOscillatorNode {
    const node = new MockOscillatorNode();
    this.createdOscillators.push(node);
    return node;
  }

  createBiquadFilter(): MockBiquadFilterNode {
    const node = new MockBiquadFilterNode();
    this.createdFilters.push(node);
    return node;
  }

  createDelay(): MockDelayNode {
    return new MockDelayNode();
  }

  createConvolver(): MockConvolverNode {
    return new MockConvolverNode();
  }

  createWaveShaper(): MockWaveShaperNode {
    return new MockWaveShaperNode();
  }

  createDynamicsCompressor(): MockDynamicsCompressorNode {
    return new MockDynamicsCompressorNode();
  }

  createBuffer(channels: number, length: number, sampleRate: number): AudioBuffer {
    const data = Array.from({ length: channels }, () => new Float32Array(length));
    return {
      numberOfChannels: channels,
      length,
      sampleRate,
      duration: length / sampleRate,
      getChannelData: (ch: number) => data[ch] || new Float32Array(length),
      copyFromChannel: () => {},
      copyToChannel: () => {},
    } as unknown as AudioBuffer;
  }

  async startRendering(): Promise<AudioBuffer> {
    const bufferLength = Math.max(1, this.length);
    const data = Array.from({ length: this.numberOfChannels }, () => new Float32Array(bufferLength));
    // Provide non-silent test samples to verify PCM rendering
    data[0][0] = 0.5;
    if (this.numberOfChannels > 1) {
      data[1][0] = 0.5;
    }
    return {
      numberOfChannels: this.numberOfChannels,
      length: bufferLength,
      sampleRate: this.sampleRate,
      duration: bufferLength / this.sampleRate,
      getChannelData: (ch: number) => data[ch] || new Float32Array(bufferLength),
      copyFromChannel: () => {},
      copyToChannel: () => {},
    } as unknown as AudioBuffer;
  }
}

// Helper to create test AudioBuffer
function createTestBuffer(durationSeconds = 2, sampleRate = 44100): AudioBuffer {
  const length = Math.ceil(durationSeconds * sampleRate);
  const data = [new Float32Array(length), new Float32Array(length)];
  for (let i = 0; i < length; i++) {
    const sample = Math.sin((2 * Math.PI * 440 * i) / sampleRate);
    data[0][i] = sample;
    data[1][i] = sample;
  }
  return {
    numberOfChannels: 2,
    length,
    sampleRate,
    duration: durationSeconds,
    getChannelData: (ch: number) => data[ch] || new Float32Array(length),
    copyFromChannel: () => {},
    copyToChannel: () => {},
  } as unknown as AudioBuffer;
}

const defaultMixerTracks: MixerTrack[] = [
  {
    id: 0,
    name: 'Master',
    color: '#3b82f6',
    volume: 1,
    pan: 0,
    mute: false,
    solo: false,
    stereoWidth: 1,
    peakL: 0,
    peakR: 0,
    fxSlots: [],
  },
  {
    id: 1,
    name: 'Synth Track',
    color: '#10b981',
    volume: 0.9,
    pan: 0,
    mute: false,
    solo: false,
    stereoWidth: 1,
    peakL: 0,
    peakR: 0,
    fxSlots: [
      {
        id: 'fx-1',
        name: 'Parametric EQ',
        type: 'equalizer',
        enabled: true,
        mix: 1.0,
        params: { lowGain: 0, midGain: 2, highGain: 0 },
      },
    ],
  },
  {
    id: 2,
    name: 'Audio Lane 1',
    color: '#8b5cf6',
    volume: 0.8,
    pan: 0,
    mute: false,
    solo: false,
    stereoWidth: 1,
    peakL: 0,
    peakR: 0,
    fxSlots: [],
  },
];

const synthChannel: Channel = {
  id: 'ch-synth-1',
  name: 'Lead Synth',
  color: '#10b981',
  instrumentType: 'minisynth',
  mixerTrackId: 1,
  volume: 0.85,
  pan: 0,
  pitch: 0,
  mute: false,
  solo: false,
  steps: [true, false, false, false, true, false, false, false, true, false, false, false, true, false, false, false],
  notes: [
    { id: 'n1', pitch: 60, start: 0, duration: 2, velocity: 0.9 },
    { id: 'n2', pitch: 64, start: 4, duration: 2, velocity: 0.9 },
  ],
  synthParams: audioEngine.getDefaultSynthParams(),
};

describe('Phase 3A: Render Architecture & Audio Fidelity', () => {
  let prevOfflineCtx: any;

  beforeEach(() => {
    prevOfflineCtx = (globalThis as any).OfflineAudioContext;
    (globalThis as any).OfflineAudioContext = MockOfflineAudioContext;
  });

  afterEach(() => {
    (globalThis as any).OfflineAudioContext = prevOfflineCtx;
  });

  // --- Requirement 1: Stem export includes audio clips ---
  it('stem export includes both channel clips and unassociated audio clips', async () => {
    const testBuf = createTestBuffer(4);
    audioEngine.setSampleBuffer('test-audio-buf-1', testBuf);

    const clips: PlaylistClip[] = [
      {
        id: 'clip-pat-1',
        name: 'Synth Pattern',
        trackIndex: 0,
        startBar: 0,
        lengthBars: 2,
        type: 'pattern',
        channelId: synthChannel.id,
        color: '#10b981',
      },
      {
        id: 'clip-aud-1',
        name: 'Vocal Take',
        audioName: 'Vocal Take',
        trackIndex: 1, // maps to mixer track 2
        startBar: 0,
        lengthBars: 2,
        type: 'audio',
        audioBufferId: 'test-audio-buf-1',
        color: '#8b5cf6',
      },
    ];

    const result = await audioEngine.renderProjectStems(
      [synthChannel],
      clips,
      defaultMixerTracks,
      120,
      2,
      24
    );

    assert.ok(result.master instanceof Blob, 'Master mix blob must be generated');
    assert.ok(result.stems['ch-synth-1_Lead_Synth.wav'] instanceof Blob, 'Channel stem must be generated');
    assert.ok(result.stems['track_2_Vocal_Take.wav'] instanceof Blob, 'Audio clip stem must be generated');
    assert.equal(Object.keys(result.stems).length, 2, 'Exactly 2 stems must be produced');
  });

  // --- Requirement 2: Stem export uses actual instrument/DSP architecture ---
  it('stem export routes through real instrument synthesis and mixer insert FX', async () => {
    let capturedCtx: MockOfflineAudioContext | null = null;
    class InspectingOfflineContext extends MockOfflineAudioContext {
      constructor(c: number, l: number, s: number) {
        super(c, l, s);
        capturedCtx = this;
      }
    }
    (globalThis as any).OfflineAudioContext = InspectingOfflineContext;

    const clips: PlaylistClip[] = [
      {
        id: 'clip-pat-1',
        name: 'Synth Pattern',
        trackIndex: 0,
        startBar: 0,
        lengthBars: 1,
        type: 'pattern',
        channelId: synthChannel.id,
        color: '#10b981',
      },
    ];

    await audioEngine.renderTimelineOffline(
      [synthChannel],
      clips,
      defaultMixerTracks,
      120,
      1,
      undefined,
      true
    );

    assert.ok(capturedCtx !== null, 'Offline context must be created');
    // MiniSynth creates osc1 and osc2 per note (dual oscillators) + filter.
    const oscCount = capturedCtx.createdOscillators.length;
    assert.ok(oscCount >= 2, `Expected dual/multi-oscillator real synth voices, found ${oscCount}`);
    // Full mixer FX remains available as an explicit offline-render opt-in for validation/internal callers.
    assert.ok(capturedCtx.createdFilters.length > 0, 'Mixer insert FX (EQ) must be created when explicitly enabled');
  });

  it('browser offline render bypasses mixer FX by default', async () => {
    let capturedCtx: MockOfflineAudioContext | null = null;
    class InspectingOfflineContext extends MockOfflineAudioContext {
      constructor(c: number, l: number, s: number) {
        super(c, l, s);
        capturedCtx = this;
      }
    }
    (globalThis as any).OfflineAudioContext = InspectingOfflineContext;

    const drumChannel: Channel = {
      ...synthChannel,
      id: 'ch-render-safety',
      name: 'Render Safety Kick',
      instrumentType: 'drumpad',
      steps: [true, ...new Array(15).fill(false)],
      notes: [{ id: 'render-hit', pitch: 36, start: 0, duration: 1, velocity: 1 }],
    };

    await audioEngine.renderTimelineOffline(
      [drumChannel],
      [{
        id: 'render-safety-clip',
        name: 'Render Safety',
        trackIndex: 0,
        startBar: 0,
        lengthBars: 4,
        type: 'pattern',
        channelId: drumChannel.id,
        color: '#ff5722',
      }],
      defaultMixerTracks,
      120,
      4
    );

    assert.ok(capturedCtx !== null, 'Offline context must be created');
    assert.equal(
      capturedCtx.createdFilters.length,
      0,
      'Browser export should bypass mixer FX unless explicitly requested'
    );
  });

  // --- Requirement 3: Mixer volume automation affects offline output ---
  it('mixer volume automation modulates mixer track output gain during offline render', async () => {
    let capturedContexts: MockOfflineAudioContext[] = [];
    class TrackingOfflineContext extends MockOfflineAudioContext {
      constructor(c: number, l: number, s: number) {
        super(c, l, s);
        capturedContexts.push(this);
      }
    }
    (globalThis as any).OfflineAudioContext = TrackingOfflineContext;

    const automationClip: PlaylistClip = {
      id: 'clip-auto-1',
      name: 'Mixer Vol Fade',
      trackIndex: 2,
      startBar: 0,
      lengthBars: 2,
      type: 'automation',
      color: '#f59e0b',
      automationTarget: {
        type: 'mixer_vol',
        targetId: 1, // Target mixer track 1
      },
      automationPoints: [
        { x: 0, y: 1.0 },
        { x: 1, y: 0.1 },
      ],
    };

    const clips: PlaylistClip[] = [
      {
        id: 'clip-pat-1',
        name: 'Synth',
        trackIndex: 0,
        startBar: 0,
        lengthBars: 2,
        type: 'pattern',
        channelId: synthChannel.id,
        color: '#10b981',
      },
      automationClip,
    ];

    await audioEngine.renderTimelineOffline(
      [synthChannel],
      clips,
      defaultMixerTracks,
      120,
      2
    );

    assert.ok(capturedContexts.length > 0);
    const ctx = capturedContexts[0];

    // Phase 15: automation is no longer one `setTargetAtTime` per step. The lane
    // is compiled into AudioParam automation — `setValueAtTime` pins plus a
    // `linearRampToValueAtTime` line — so the parameter interpolates per sample
    // instead of stepping sixteen times per bar.
    const isAutomationEvent = (event: { type: string }) =>
      event.type === 'setValueAtTime' || event.type === 'linearRampToValueAtTime';
    // A mixer track output is the fader that receives the static `setTargetAtTime`
    // level write; instrument envelope gains only use set/ramp events, so this
    // distinguishes a mixer fader from a synth envelope.
    const isMixerFaderNode = (g: MockGainNode) =>
      g.gain.events.some(event => event.type === 'setTargetAtTime');
    const hasScheduledRamp = (g: MockGainNode) =>
      g.gain.events.some(event => event.type === 'linearRampToValueAtTime');
    const track1GainNode = ctx.createdGains.find(g => isMixerFaderNode(g) && hasScheduledRamp(g));
    assert.ok(
      track1GainNode,
      'Mixer track 1 output GainNode must receive sample-accurate automation events'
    );

    const events = track1GainNode.gain.events.filter(isAutomationEvent);
    // Two bars at 120 BPM = 4 s. The curve is one straight line, so the correct
    // schedule is a pin at the clip start plus a single ramp to the final value —
    // not 32 step-quantized values.
    assert.ok(events.length >= 2, `Expected a pin plus a ramp, got ${events.length}`);
    assert.ok(
      events.some(event => event.type === 'linearRampToValueAtTime'),
      'the lane must be scheduled as a ramp, not as a staircase'
    );
    assert.equal(
      events.filter(event => event.type === 'setTargetAtTime').length,
      0,
      'no step-quantized setTargetAtTime automation may remain for a scheduled target'
    );

    const firstAutomationVal = events[0].value;
    const lastAutomationVal = events[events.length - 1].value;
    assert.ok(
      lastAutomationVal < firstAutomationVal,
      `Expected gain to decrease from ${firstAutomationVal} to ${lastAutomationVal}`
    );
    // The ramp must reach the curve's endpoint, and it must be scheduled in the
    // offline context's own time base (the render starts before step 0).
    const ramp = events.find(event => event.type === 'linearRampToValueAtTime');
    assert.ok(ramp && Number.isFinite(ramp.time), 'the ramp carries an explicit offline audio time');

    // Verify unrelated tracks (Master, Track 2) were NOT modulated by Track 1 automation
    const otherTracksWithAutomation = ctx.createdGains.filter(g =>
      g !== track1GainNode && isMixerFaderNode(g) && hasScheduledRamp(g)
    );
    assert.equal(
      otherTracksWithAutomation.length,
      0,
      'Unrelated mixer tracks must maintain their static volume and not be modulated'
    );
  });

  it('offline render without mixer automation maintains static mixer track gain', async () => {
    let capturedContexts: MockOfflineAudioContext[] = [];
    class TrackingOfflineContext extends MockOfflineAudioContext {
      constructor(c: number, l: number, s: number) {
        super(c, l, s);
        capturedContexts.push(this);
      }
    }
    (globalThis as any).OfflineAudioContext = TrackingOfflineContext;

    const clips: PlaylistClip[] = [
      {
        id: 'clip-pat-1',
        name: 'Synth',
        trackIndex: 0,
        startBar: 0,
        lengthBars: 2,
        type: 'pattern',
        channelId: synthChannel.id,
        color: '#10b981',
      },
    ];

    await audioEngine.renderTimelineOffline(
      [synthChannel],
      clips,
      defaultMixerTracks,
      120,
      2
    );

    const ctx = capturedContexts[0];
    // Without automation clips, NO GainNode should have more than 1 setTargetAtTime event (initial setup)
    const autoModulatedGains = ctx.createdGains.filter(g =>
      g.gain.events.filter(e => e.type === 'setTargetAtTime').length > 1
    );
    assert.equal(
      autoModulatedGains.length,
      0,
      'No GainNode should receive runtime automation updates without automation clips'
    );
  });

  it('live automation does not mutate the original mixerTracks object when cloned', () => {
    const prevCtx = (audioEngine as any).ctx;
    (audioEngine as any).ctx = new MockOfflineAudioContext(2, 44100, 44100);
    try {
      const originalTracks: MixerTrack[] = [
        {
          id: 1,
          name: 'Synth Track',
          color: '#10b981',
          volume: 0.9,
          pan: 0,
          mute: false,
          solo: false,
          stereoWidth: 1,
          peakL: 0,
          peakR: 0,
          fxSlots: [],
        },
      ];
      const clonedTracks = structuredClone(originalTracks);
      audioEngine.applyAutomationValue({ type: 'mixer_vol', targetId: 1 }, 0.2, [], clonedTracks, 0);
      audioEngine.applyAutomationValue({ type: 'mixer_pan', targetId: 1 }, 0.75, [], clonedTracks, 0);

      assert.equal(clonedTracks[0].volume, 0.25);
      assert.equal(clonedTracks[0].pan, 0.5);
      assert.equal(originalTracks[0].volume, 0.9, 'Original mixerTracks volume must not be mutated by automation');
      assert.equal(originalTracks[0].pan, 0, 'Original mixerTracks pan must not be mutated by automation');
    } finally {
      (audioEngine as any).ctx = prevCtx;
    }
  });

  // --- Requirement 4: Audio clip offsetSteps changes source playback position ---
  it('audio clip offsetSteps changes AudioBufferSourceNode start offset', async () => {
    let capturedContexts: MockOfflineAudioContext[] = [];
    class TrackingOfflineContext extends MockOfflineAudioContext {
      constructor(c: number, l: number, s: number) {
        super(c, l, s);
        capturedContexts.push(this);
      }
    }
    (globalThis as any).OfflineAudioContext = TrackingOfflineContext;

    const testBuf = createTestBuffer(6);
    audioEngine.setSampleBuffer('offset-buf-1', testBuf);

    // At 120 BPM: 1 beat = 0.5s, 1 step (1/16th) = 0.125s
    // 8 steps = 1.0 second offset
    const clipWithOffset: PlaylistClip = {
      id: 'clip-offset-1',
      name: 'Offset Audio',
      trackIndex: 1,
      startBar: 0,
      lengthBars: 2,
      type: 'audio',
      audioBufferId: 'offset-buf-1',
      offsetSteps: 8,
      color: '#8b5cf6',
    };

    await audioEngine.renderTimelineOffline(
      [],
      [clipWithOffset],
      defaultMixerTracks,
      120,
      2
    );

    const ctx = capturedContexts[0];
    const sourceNode = ctx.createdBufferSources[0];
    assert.ok(sourceNode, 'Buffer source node must be created');
    assert.equal(sourceNode.startCalls.length, 1, 'start() must be called once');
    assert.equal(sourceNode.startCalls[0].offset, 1.0, 'Source offset must be 1.0 second for 8 steps at 120 BPM');
  });

  // --- Requirement 5: Short clip safety ---
  it('short clips and clips shorter than fade durations schedule monotonic safe ramps', async () => {
    let capturedContexts: MockOfflineAudioContext[] = [];
    class TrackingOfflineContext extends MockOfflineAudioContext {
      constructor(c: number, l: number, s: number) {
        super(c, l, s);
        capturedContexts.push(this);
      }
    }
    (globalThis as any).OfflineAudioContext = TrackingOfflineContext;

    const testBuf = createTestBuffer(2);
    audioEngine.setSampleBuffer('short-buf-1', testBuf);

    // At 120 BPM, 1 bar = 2.0s.
    // lengthBars = 0.01 bar = 20ms duration.
    // fadeInBars = 1 bar (2000ms), fadeOutBars = 1 bar (2000ms).
    // Sum of requested fades (4000ms) vastly exceeds 20ms!
    const shortClip: PlaylistClip = {
      id: 'clip-short-1',
      name: 'Super Short Clip',
      trackIndex: 1,
      startBar: 0,
      lengthBars: 0.01,
      type: 'audio',
      audioBufferId: 'short-buf-1',
      fadeInBars: 1,
      fadeOutBars: 1,
      color: '#8b5cf6',
    };

    await audioEngine.renderTimelineOffline(
      [],
      [shortClip],
      defaultMixerTracks,
      120,
      1
    );

    const ctx = capturedContexts[0];
    // Find the gain node created for the clip fade envelope
    const clipGain = ctx.createdGains[ctx.createdGains.length - 1];
    assert.ok(clipGain, 'Clip gain node must exist');

    // Verify all scheduled event timestamps are non-decreasing (monotonic)
    let lastTime = -1;
    for (const ev of clipGain.gain.events) {
      assert.ok(
        ev.time >= lastTime,
        `Event timestamp ${ev.time} must be >= previous timestamp ${lastTime}`
      );
      lastTime = ev.time;
      if (ev.type === 'exponentialRampToValueAtTime') {
        assert.ok(ev.value > 0, 'Exponential ramp value must be strictly positive');
      }
    }
  });

  // --- Requirement 6: Zero and negative duration clips do not crash ---
  it('zero and negative duration clips do not crash the renderer or schedule nodes', async () => {
    let capturedContexts: MockOfflineAudioContext[] = [];
    class TrackingOfflineContext extends MockOfflineAudioContext {
      constructor(c: number, l: number, s: number) {
        super(c, l, s);
        capturedContexts.push(this);
      }
    }
    (globalThis as any).OfflineAudioContext = TrackingOfflineContext;

    const testBuf = createTestBuffer(2);
    audioEngine.setSampleBuffer('zero-buf', testBuf);

    const invalidClips: PlaylistClip[] = [
      {
        id: 'clip-zero',
        name: 'Zero Clip',
        trackIndex: 1,
        startBar: 0,
        lengthBars: 0,
        type: 'audio',
        audioBufferId: 'zero-buf',
        color: '#8b5cf6',
      },
      {
        id: 'clip-neg',
        name: 'Neg Clip',
        trackIndex: 1,
        startBar: 0,
        lengthBars: -1,
        type: 'audio',
        audioBufferId: 'zero-buf',
        color: '#8b5cf6',
      },
      {
        id: 'clip-nan',
        name: 'NaN Clip',
        trackIndex: 1,
        startBar: 0,
        lengthBars: NaN,
        type: 'audio',
        audioBufferId: 'zero-buf',
        color: '#8b5cf6',
      },
    ];

    const buffer = await audioEngine.renderTimelineOffline(
      [],
      invalidClips,
      defaultMixerTracks,
      120,
      1
    );

    assert.ok(buffer, 'Renderer must complete successfully');
    const ctx = capturedContexts[0];
    assert.equal(
      ctx.createdBufferSources.length,
      0,
      'No buffer sources should be created for zero/negative length clips'
    );
  });

  // --- Requirement 7: Missing audio buffer throws clear error ---
  it('missing audio buffer throws an explicit descriptive error', async () => {
    const clipWithMissingBuffer: PlaylistClip = {
      id: 'clip-missing',
      name: 'Missing Take',
      trackIndex: 1,
      startBar: 0,
      lengthBars: 1,
      type: 'audio',
      audioBufferId: 'non-existent-buffer-id',
      color: '#8b5cf6',
    };

    await assert.rejects(
      async () => {
        await audioEngine.renderTimelineOffline(
          [],
          [clipWithMissingBuffer],
          defaultMixerTracks,
          120,
          1
        );
      },
      (err: Error) => {
        assert.match(err.message, /Missing audio buffer for clip "Missing Take"/);
        assert.match(err.message, /non-existent-buffer-id/);
        return true;
      }
    );
  });

  // --- Requirement 8: Existing timeline rendering remains functional ---
  it('full timeline master mix offline render succeeds and produces valid AudioBuffer', async () => {
    const testBuf = createTestBuffer(4);
    audioEngine.setSampleBuffer('timeline-buf', testBuf);

    const clips: PlaylistClip[] = [
      {
        id: 'clip-p',
        name: 'Pattern',
        trackIndex: 0,
        startBar: 0,
        lengthBars: 2,
        type: 'pattern',
        channelId: synthChannel.id,
        color: '#10b981',
      },
      {
        id: 'clip-a',
        name: 'Audio',
        trackIndex: 1,
        startBar: 0,
        lengthBars: 2,
        type: 'audio',
        audioBufferId: 'timeline-buf',
        color: '#8b5cf6',
      },
    ];

    const buffer = await audioEngine.renderTimelineOffline(
      [synthChannel],
      clips,
      defaultMixerTracks,
      120,
      2
    );

    assert.equal(buffer.sampleRate, 44100);
    assert.equal(buffer.numberOfChannels, 2);
    assert.ok(buffer.length > 0);
  });


  it('imported audio clip immediately renders to offline master mix without application restart', async () => {
    const importedBufferId = 'imported-asset-test';
    const testBuf = createTestBuffer(4);
    audioEngine.setSampleBuffer(importedBufferId, testBuf);

    const importedClip: PlaylistClip = {
      id: 'clip-imported-1',
      name: 'Imported Audio',
      trackIndex: 1,
      startBar: 0,
      lengthBars: 2,
      type: 'audio',
      audioBufferId: importedBufferId,
      audioUnavailable: false,
      color: '#8b5cf6',
    };

    const buffer = await audioEngine.renderTimelineOffline(
      [],
      [importedClip],
      defaultMixerTracks,
      120,
      2
    );

    assert.ok(buffer);
    assert.equal(buffer.sampleRate, 44100);
    assert.equal(buffer.numberOfChannels, 2);
    assert.ok(buffer.length > 0);
  });

  // ==================================================
  // ATTACK TEST SUITE
  // ==================================================
  describe('Attack Tests', () => {
    it('Attack: 1ms audio clip renders without exception', async () => {
      const testBuf = createTestBuffer(1);
      audioEngine.setSampleBuffer('1ms-buf', testBuf);
      // At 120 BPM (1 bar = 2s), 1ms is 0.0005 bars
      const clip: PlaylistClip = {
        id: 'clip-1ms',
        name: '1ms Clip',
        trackIndex: 0,
        startBar: 0,
        lengthBars: 0.0005,
        type: 'audio',
        audioBufferId: '1ms-buf',
        color: '#8b5cf6',
      };

      const buf = await audioEngine.renderTimelineOffline([], [clip], defaultMixerTracks, 120, 1);
      assert.ok(buf);
    });

    it('Attack: 10ms audio clip renders without exception', async () => {
      const testBuf = createTestBuffer(1);
      audioEngine.setSampleBuffer('10ms-buf', testBuf);
      // At 120 BPM, 10ms is 0.005 bars
      const clip: PlaylistClip = {
        id: 'clip-10ms',
        name: '10ms Clip',
        trackIndex: 0,
        startBar: 0,
        lengthBars: 0.005,
        type: 'audio',
        audioBufferId: '10ms-buf',
        color: '#8b5cf6',
      };

      const buf = await audioEngine.renderTimelineOffline([], [clip], defaultMixerTracks, 120, 1);
      assert.ok(buf);
    });

    it('Attack: 50ms audio clip renders without exception', async () => {
      const testBuf = createTestBuffer(1);
      audioEngine.setSampleBuffer('50ms-buf', testBuf);
      // At 120 BPM, 50ms is 0.025 bars
      const clip: PlaylistClip = {
        id: 'clip-50ms',
        name: '50ms Clip',
        trackIndex: 0,
        startBar: 0,
        lengthBars: 0.025,
        type: 'audio',
        audioBufferId: '50ms-buf',
        color: '#8b5cf6',
      };

      const buf = await audioEngine.renderTimelineOffline([], [clip], defaultMixerTracks, 120, 1);
      assert.ok(buf);
    });

    it('Attack: long audio clip (32 bars) renders safely', async () => {
      const testBuf = createTestBuffer(64);
      audioEngine.setSampleBuffer('long-buf', testBuf);
      const clip: PlaylistClip = {
        id: 'clip-long',
        name: 'Long Clip',
        trackIndex: 0,
        startBar: 0,
        lengthBars: 32,
        type: 'audio',
        audioBufferId: 'long-buf',
        color: '#8b5cf6',
      };

      const buf = await audioEngine.renderTimelineOffline([], [clip], defaultMixerTracks, 120, 32);
      assert.ok(buf);
    });

    it('Attack: multiple audio clips in one stem/track render without interference', async () => {
      const testBuf = createTestBuffer(4);
      audioEngine.setSampleBuffer('multi-buf', testBuf);
      const clips: PlaylistClip[] = [
        {
          id: 'clip-m1',
          name: 'Take 1',
          trackIndex: 1,
          startBar: 0,
          lengthBars: 2,
          type: 'audio',
          audioBufferId: 'multi-buf',
          color: '#8b5cf6',
        },
        {
          id: 'clip-m2',
          name: 'Take 2',
          trackIndex: 1,
          startBar: 2,
          lengthBars: 2,
          type: 'audio',
          audioBufferId: 'multi-buf',
          color: '#8b5cf6',
        },
      ];

      const { stems } = await audioEngine.renderProjectStems([], clips, defaultMixerTracks, 120, 4);
      assert.ok(stems['track_2_Take_1.wav'] instanceof Blob);
    });

    it('Attack: audio and instrument clips on same track channel render safely', async () => {
      const testBuf = createTestBuffer(2);
      audioEngine.setSampleBuffer('combo-buf', testBuf);
      const clips: PlaylistClip[] = [
        {
          id: 'clip-combo-pat',
          name: 'Pattern Clip',
          trackIndex: 0,
          startBar: 0,
          lengthBars: 2,
          type: 'pattern',
          channelId: synthChannel.id,
          color: '#10b981',
        },
        {
          id: 'clip-combo-aud',
          name: 'Audio Clip',
          trackIndex: 0,
          startBar: 2,
          lengthBars: 2,
          type: 'audio',
          channelId: synthChannel.id,
          audioBufferId: 'combo-buf',
          color: '#8b5cf6',
        },
      ];

      const { stems, master } = await audioEngine.renderProjectStems(
        [synthChannel],
        clips,
        defaultMixerTracks,
        120,
        4
      );

      assert.ok(master instanceof Blob);
      assert.ok(stems['ch-synth-1_Lead_Synth.wav'] instanceof Blob);
    });

    it('Attack: heavy FX chain on mixer track renders without errors', async () => {
      const heavyMixerTracks: MixerTrack[] = [
        defaultMixerTracks[0],
        {
          id: 1,
          name: 'Heavy FX Track',
          color: '#e11d48',
          volume: 0.9,
          pan: 0,
          mute: false,
          solo: false,
          stereoWidth: 1,
          peakL: 0,
          peakR: 0,
          fxSlots: [
            { id: 'fx-eq', name: 'EQ', type: 'equalizer', enabled: true, mix: 1, params: {} },
            { id: 'fx-comp', name: 'Compressor', type: 'compressor', enabled: true, mix: 1, params: {} },
            { id: 'fx-dist', name: 'Distortion', type: 'distortion', enabled: true, mix: 1, params: {} },
            { id: 'fx-delay', name: 'Delay', type: 'delay', enabled: true, mix: 1, params: {} },
            { id: 'fx-verb', name: 'Reverb', type: 'reverb', enabled: true, mix: 1, params: {} },
          ],
        },
      ];

      const clips: PlaylistClip[] = [
        {
          id: 'clip-heavy',
          name: 'Heavy Clip',
          trackIndex: 0,
          startBar: 0,
          lengthBars: 2,
          type: 'pattern',
          channelId: synthChannel.id,
          color: '#10b981',
        },
      ];

      const { stems } = await audioEngine.renderProjectStems(
        [synthChannel],
        clips,
        heavyMixerTracks,
        120,
        2
      );

      assert.ok(stems['ch-synth-1_Lead_Synth.wav'] instanceof Blob);
    });

    it('Attack: rapid repeated stem exports do not corrupt state or crash', async () => {
      const clips: PlaylistClip[] = [
        {
          id: 'clip-rep',
          name: 'Rep Clip',
          trackIndex: 0,
          startBar: 0,
          lengthBars: 1,
          type: 'pattern',
          channelId: synthChannel.id,
          color: '#10b981',
        },
      ];

      for (let i = 0; i < 5; i++) {
        const result = await audioEngine.renderProjectStems(
          [synthChannel],
          clips,
          defaultMixerTracks,
          120,
          1
        );
        assert.ok(result.master instanceof Blob);
      }
    });

    it('Attack: empty project with 0 channels and 0 clips exports safely', async () => {
      const result = await audioEngine.renderProjectStems([], [], defaultMixerTracks, 120, 2);
      assert.ok(result.master instanceof Blob);
      assert.equal(Object.keys(result.stems).length, 0);
    });

    it('Attack: project with many clips (50 clips) renders without resource exhaustion', async () => {
      const testBuf = createTestBuffer(1);
      audioEngine.setSampleBuffer('many-buf', testBuf);

      const manyClips: PlaylistClip[] = [];
      for (let i = 0; i < 25; i++) {
        manyClips.push({
          id: `clip-pat-${i}`,
          name: `Pat ${i}`,
          trackIndex: 0,
          startBar: i % 8,
          lengthBars: 1,
          type: 'pattern',
          channelId: synthChannel.id,
          color: '#10b981',
        });
        manyClips.push({
          id: `clip-aud-${i}`,
          name: `Aud ${i}`,
          trackIndex: 1,
          startBar: i % 8,
          lengthBars: 1,
          type: 'audio',
          audioBufferId: 'many-buf',
          color: '#8b5cf6',
        });
      }

      const result = await audioEngine.renderProjectStems(
        [synthChannel],
        manyClips,
        defaultMixerTracks,
        120,
        8
      );

      assert.ok(result.master instanceof Blob);
      assert.ok(result.stems['ch-synth-1_Lead_Synth.wav'] instanceof Blob);
      assert.ok(result.stems['track_2_Aud_0.wav'] instanceof Blob);
    });
    it('Phase 33: export after A -> B replacement resolves the incoming B asset', async () => {
      const outgoingId = 'phase33-export-a';
      const incomingId = 'phase33-export-b';
      audioEngine.setSampleBuffer(outgoingId, createTestBuffer(1));
      audioEngine.setProjectSampleBufferOwnership([outgoingId]);
      audioEngine.setSampleBuffer(incomingId, createTestBuffer(1));
      audioEngine.setProjectSampleBufferOwnership([incomingId]);

      assert.equal(audioEngine.getSampleBuffer(outgoingId), undefined);
      assert.ok(audioEngine.getSampleBuffer(incomingId));

      const clip: PlaylistClip = {
        id: 'phase33-export-clip',
        name: 'Project B Audio',
        audioName: 'Project B Audio',
        trackIndex: 1,
        startBar: 0,
        lengthBars: 1,
        type: 'audio',
        audioBufferId: incomingId,
        color: '#8b5cf6',
      };

      await audioEngine.renderTimelineOffline(
        [],
        [clip],
        defaultMixerTracks,
        120,
        1,
        undefined,
        true
      );

      audioEngine.setProjectSampleBufferOwnership([]);
    });

    it('Phase 14: muted, attenuated, panned, and solo-suppressed mixer tracks initialize at sample 0 without Bar-0 startup leak', async () => {
      const prevAudioCtx = (globalThis as any).AudioContext;
      const prevOfflineCtx = (globalThis as any).OfflineAudioContext;
      (globalThis as any).AudioContext = RealWebAudio.AudioContext;
      (globalThis as any).OfflineAudioContext = RealWebAudio.OfflineAudioContext;
      try {
        const seedCtx = new RealWebAudio.OfflineAudioContext(2, 4800, 48000);
        const pcm = seedCtx.createBuffer(2, 4800, 48000);
        for (let i = 0; i < 4800; i++) {
          pcm.getChannelData(0)[i] = 0.8;
          pcm.getChannelData(1)[i] = 0.8;
        }
        audioEngine.setSampleBuffer('phase14-bar0-pcm', pcm as unknown as AudioBuffer);

        const ch: Channel = {
          ...synthChannel,
          id: 'ch-phase14-bar0',
          name: 'Bar0 Source',
          instrumentType: 'sampler',
          sampleUrl: 'phase14-bar0-pcm',
          color: '#10b981',
          volume: 1,
          pan: 0,
          pitch: 0,
          mute: false,
          solo: false,
          steps: [],
          notes: [],
          mixerTrackId: 1,
        };
        const clip: PlaylistClip = {
          id: 'clip-phase14-bar0',
          name: 'Bar0 Clip',
          trackIndex: 0,
          startBar: 0,
          lengthBars: 1,
          type: 'audio',
          audioBufferId: 'phase14-bar0-pcm',
          channelId: ch.id,
          color: '#10b981',
        };
        const baseTracks: MixerTrack[] = [
          { id: 0, name: 'Master', volume: 1, pan: 0, mute: false, solo: false, color: '#fff', peakL: 0, peakR: 0, fxSlots: [] },
          { id: 1, name: 'Insert 1', volume: 1, pan: 0, mute: false, solo: false, color: '#10b981', peakL: 0, peakR: 0, fxSlots: [] },
          { id: 2, name: 'Insert 2', volume: 1, pan: 0, mute: false, solo: false, color: '#3b82f6', peakL: 0, peakR: 0, fxSlots: [] },
        ];
        const maxAbs = (buf: AudioBuffer, chIdx = 0): number => {
          const data = buf.getChannelData(chIdx);
          let peak = 0;
          for (let i = 0; i < data.length; i++) {
            const abs = Math.abs(data[i]);
            if (abs > peak) peak = abs;
          }
          return peak;
        };

        const mutedTracks = baseTracks.map(t => (t.id === 1 ? { ...t, mute: true } : t));
        const mutedMaster = await audioEngine.renderTimelineOffline(
          [ch], [clip], mutedTracks, 120, 1, 48000, false, 'song', undefined, undefined, undefined, 0, undefined, 'master'
        );
        const mutedPreMaster = await audioEngine.renderTimelineOffline(
          [ch], [clip], mutedTracks, 120, 1, 48000, false, 'song', undefined, undefined, undefined, 0, undefined, 'pre-master'
        );
        assert.equal(maxAbs(mutedMaster, 0), 0, 'Muted track at Bar 0 must produce 0 peak on master render');
        assert.equal(maxAbs(mutedPreMaster, 0), 0, 'Muted track at Bar 0 must produce 0 peak on pre-master render');

        const unitRender = await audioEngine.renderTimelineOffline(
          [ch], [clip], baseTracks, 120, 1, 48000, false, 'song', undefined, undefined, undefined, 0, undefined, 'pre-master'
        );
        const quarterTracks = baseTracks.map(t => (t.id === 1 ? { ...t, volume: 0.25 } : t));
        const quarterRender = await audioEngine.renderTimelineOffline(
          [ch], [clip], quarterTracks, 120, 1, 48000, false, 'song', undefined, undefined, undefined, 0, undefined, 'pre-master'
        );
        assert.ok(Math.abs(quarterRender.getChannelData(0)[0] / unitRender.getChannelData(0)[0] - 0.25) < 1e-6);
        assert.ok(Math.abs(maxAbs(quarterRender, 0) / maxAbs(unitRender, 0) - 0.25) < 1e-6);

        const soloOtherTracks = baseTracks.map(t => (t.id === 2 ? { ...t, solo: true } : t));
        const soloSuppressedRender = await audioEngine.renderTimelineOffline(
          [ch], [clip], soloOtherTracks, 120, 1, 48000, false, 'song', undefined, undefined, undefined, 0, undefined, 'pre-master'
        );
        assert.equal(maxAbs(soloSuppressedRender, 0), 0, 'Solo-suppressed track at Bar 0 must produce 0 peak');

        const panLeftTracks = baseTracks.map(t => (t.id === 1 ? { ...t, pan: -1 } : t));
        const panLeftRender = await audioEngine.renderTimelineOffline(
          [ch], [clip], panLeftTracks, 120, 1, 48000, false, 'song', undefined, undefined, undefined, 0, undefined, 'pre-master'
        );
        assert.equal(maxAbs(panLeftRender, 1), 0, 'Hard-left panned track at Bar 0 must not leak into right channel');
        assert.ok(maxAbs(panLeftRender, 0) > 0.5, 'Hard-left panned track at Bar 0 must render on left channel');
      } finally {
        (globalThis as any).AudioContext = prevAudioCtx;
        (globalThis as any).OfflineAudioContext = prevOfflineCtx;
      }
    });

    it('Phase 14: stem export with wet aux return registers DUMMY_SILENT_ID before routing sync and prevents dry Bar-0 leak', async () => {
      const prevAudioCtx = (globalThis as any).AudioContext;
      const prevOfflineCtx = (globalThis as any).OfflineAudioContext;
      (globalThis as any).AudioContext = RealWebAudio.AudioContext;
      (globalThis as any).OfflineAudioContext = RealWebAudio.OfflineAudioContext;
      const consoleErrors: unknown[][] = [];
      const origConsoleError = console.error;
      console.error = (...args: unknown[]) => {
        consoleErrors.push(args);
      };
      try {
        const seedCtx = new RealWebAudio.OfflineAudioContext(2, 4800, 48000);
        const pcm = seedCtx.createBuffer(2, 4800, 48000);
        for (let i = 0; i < 4800; i++) {
          pcm.getChannelData(0)[i] = 0.8;
          pcm.getChannelData(1)[i] = 0.8;
        }
        audioEngine.setSampleBuffer('phase14-stem-pcm', pcm as unknown as AudioBuffer);

        const ch: Channel = {
          ...synthChannel,
          id: 'ch-phase14-stem',
          name: 'Dry Stem Source',
          instrumentType: 'sampler',
          sampleUrl: 'phase14-stem-pcm',
          color: '#10b981',
          volume: 1,
          pan: 0,
          pitch: 0,
          mute: false,
          solo: false,
          steps: [],
          notes: [],
          mixerTrackId: 1,
        };
        const clip: PlaylistClip = {
          id: 'clip-phase14-stem',
          name: 'Stem Clip',
          trackIndex: 0,
          startBar: 0,
          lengthBars: 1,
          type: 'audio',
          audioBufferId: 'phase14-stem-pcm',
          channelId: ch.id,
          color: '#10b981',
        };
        // Source track 1 has an active aux send to Aux Return track 6, but Aux Return 6 is muted (volume: 0, mute: true).
        // The wet stem for Aux Return 6 routes track 1's dry path to DUMMY_SILENT_ID (9999); with Aux 6 muted,
        // the wet stem must be completely silent (0 dry leak from DUMMY_SILENT_ID at sample 0) and emit zero
        // rejected-route console errors.
        const tracksWithAux: MixerTrack[] = [
          { id: 0, name: 'Master', volume: 1, pan: 0, mute: false, solo: false, color: '#fff', peakL: 0, peakR: 0, fxSlots: [] },
          {
            id: 1,
            name: 'Source Insert',
            volume: 1,
            pan: 0,
            mute: false,
            solo: false,
            color: '#10b981',
            peakL: 0,
            peakR: 0,
            fxSlots: [],
            auxSends: [{ targetId: 6, amount: 0.5 }],
          },
          {
            id: 6,
            name: 'Aux 1',
            volume: 0,
            pan: 0,
            mute: false,
            solo: false,
            isAux: true,
            color: '#f59e0b',
            peakL: 0,
            peakR: 0,
            fxSlots: [],
          },
        ];

        const result = await audioEngine.renderProjectStems(
          [ch],
          [clip],
          tracksWithAux,
          120,
          1,
          16,
          'song',
          undefined,
          undefined,
          true
        );
        const rejectedRouteErrors = consoleErrors.filter(args =>
          String(args[0] ?? '').includes('Mixer routing update rejected')
        );
        assert.equal(rejectedRouteErrors.length, 0, `Expected 0 rejected route errors, got ${JSON.stringify(rejectedRouteErrors)}`);

        const wetStemBlob = result.stems['return_6_Aux_1.wav'];
        assert.ok(wetStemBlob instanceof Blob, `Expected wet aux stem blob to be exported, keys=${Object.keys(result.stems).join(',')}`);
        const wavBytes = new DataView(await wetStemBlob.arrayBuffer());
        let maxPcmSample = 0;
        for (let offset = 44; offset + 2 <= wavBytes.byteLength; offset += 2) {
          const sample = Math.abs(wavBytes.getInt16(offset, true));
          if (sample > maxPcmSample) maxPcmSample = sample;
        }
        assert.equal(maxPcmSample, 0, 'Wet aux stem must not leak dry signal through DUMMY_SILENT_ID at Bar 0');
      } finally {
        console.error = origConsoleError;
        (globalThis as any).AudioContext = prevAudioCtx;
        (globalThis as any).OfflineAudioContext = prevOfflineCtx;
      }
    });

    it('Phase 14 review: refreshMixerSolo seeds 0 at offline sample zero / new channel init, but preserves unity start and 5ms smooth transitions for initialized live solo/unsolo', async () => {
      const engineAny = audioEngine as any;
      const prevCtx = engineAny.ctx;
      const prevChannels = engineAny.mixerChannels;
      const prevMasterGain = engineAny.masterGain;
      const prevLastKnown = engineAny.lastKnownMixerTracks;
      const prevSoloTracks = engineAny.soloTracks;
      const prevIsOffline = engineAny.isOfflineRendering;
      const prevAudioCtx = (globalThis as any).AudioContext;
      const prevOfflineCtx = (globalThis as any).OfflineAudioContext;

      try {
        // 1. Offline sample-zero solo suppression starts at 0 without leakage
        (globalThis as any).AudioContext = RealWebAudio.AudioContext;
        (globalThis as any).OfflineAudioContext = RealWebAudio.OfflineAudioContext;
        const seedCtx = new RealWebAudio.OfflineAudioContext(2, 4800, 48000);
        const pcm = seedCtx.createBuffer(2, 4800, 48000);
        for (let i = 0; i < 4800; i++) {
          pcm.getChannelData(0)[i] = 0.8;
          pcm.getChannelData(1)[i] = 0.8;
        }
        audioEngine.setSampleBuffer('phase14-solo-review-pcm', pcm as unknown as AudioBuffer);
        const ch: Channel = {
          ...synthChannel,
          id: 'ch-phase14-solo-review',
          name: 'Solo Review Source',
          instrumentType: 'sampler',
          sampleUrl: 'phase14-solo-review-pcm',
          color: '#10b981',
          volume: 1,
          pan: 0,
          pitch: 0,
          mute: false,
          solo: false,
          steps: [],
          notes: [],
          mixerTrackId: 1,
        };
        const clip: PlaylistClip = {
          id: 'clip-phase14-solo-review',
          name: 'Solo Review Clip',
          trackIndex: 0,
          startBar: 0,
          lengthBars: 1,
          type: 'audio',
          audioBufferId: 'phase14-solo-review-pcm',
          channelId: ch.id,
          color: '#10b981',
        };
        const tracks: MixerTrack[] = [
          { id: 0, name: 'Master', volume: 1, pan: 0, mute: false, solo: false, color: '#fff', peakL: 0, peakR: 0, fxSlots: [] },
          { id: 1, name: 'Insert 1', volume: 1, pan: 0, mute: false, solo: false, color: '#10b981', peakL: 0, peakR: 0, fxSlots: [] },
          { id: 2, name: 'Insert 2', volume: 1, pan: 0, mute: false, solo: true, color: '#3b82f6', peakL: 0, peakR: 0, fxSlots: [] },
        ];
        const offlineSoloRender = await audioEngine.renderTimelineOffline(
          [ch], [clip], tracks, 120, 1, 48000, false, 'song', undefined, undefined, undefined, 0, undefined, 'pre-master'
        );
        assert.equal(offlineSoloRender.getChannelData(0)[0], 0, 'Offline sample-zero solo suppression must be 0 at sample 0');
        let offlinePeak = 0;
        for (let i = 0; i < offlineSoloRender.length; i++) {
          offlinePeak = Math.max(offlinePeak, Math.abs(offlineSoloRender.getChannelData(0)[i]));
        }
        assert.equal(offlinePeak, 0, 'Offline sample-zero solo suppression must not leak any audio');

        // 2. Live initialized channel first solo suppression starts gate at unity (1) and schedules 5ms transition to 0,
        //    and subsequent unsolo/solo transitions remain smooth; newly initialized channel while solo is active seeds 0 immediately.
        const mockCtx = new MockOfflineAudioContext(2, 48000, 48000) as any;
        const initialValuesByGate = new WeakMap<object, number>();
        const origCreateGain = mockCtx.createGain.bind(mockCtx);
        mockCtx.createGain = () => {
          const g = origCreateGain();
          const origSetTarget = g.gain.setTargetAtTime.bind(g.gain);
          g.gain.setTargetAtTime = (val: number, time: number, tc: number) => {
            if (!initialValuesByGate.has(g)) {
              initialValuesByGate.set(g, g.gain.value);
            }
            origSetTarget(val, time, tc);
          };
          return g;
        };

        engineAny.isOfflineRendering = false;
        engineAny.ctx = mockCtx;
        engineAny.masterGain = origCreateGain();
        engineAny.mixerChannels = new Map();
        engineAny.lastKnownMixerTracks = new Map();
        engineAny.soloTracks = new Map();

        mockCtx.currentTime = 0;
        const liveTrack0: MixerTrack = { ...tracks[0], solo: false };
        const liveTrack1: MixerTrack = { ...tracks[1], solo: false };
        const liveTrack2: MixerTrack = { ...tracks[2], solo: false };
        audioEngine.updateMixerTrack(liveTrack0);
        audioEngine.updateMixerTrack(liveTrack1);
        audioEngine.updateMixerTrack(liveTrack2);

        const ch1 = engineAny.mixerChannels.get(1);
        assert.equal(ch1.initialized, true);
        assert.equal(ch1.soloGate, undefined, 'No soloGate before any track is soloed');

        // First-time live solo suppression on already-initialized channel 1 at t = 0.25s
        mockCtx.currentTime = 0.25;
        audioEngine.updateMixerTrack({ ...liveTrack2, solo: true });
        assert.ok(ch1.soloGate, 'soloGate created when sibling track 2 is soloed');
        assert.equal(
          initialValuesByGate.get(ch1.soloGate),
          1,
          'First-time live solo suppression on an initialized channel must create gate at unity (1) before scheduling 5ms transition'
        );
        assert.deepEqual(
          ch1.soloGate.gain.events,
          [{ type: 'setTargetAtTime', value: 0, time: 0.25, timeConstant: 0.005 }],
          'First-time live solo suppression on an initialized channel must not call setValueAtTime(0)'
        );

        // Unsolo at t = 0.50s restores smoothly via 5ms setTargetAtTime(1, 0.5, 0.005)
        mockCtx.currentTime = 0.5;
        audioEngine.updateMixerTrack({ ...liveTrack2, solo: false });
        assert.deepEqual(
          ch1.soloGate.gain.events,
          [
            { type: 'setTargetAtTime', value: 0, time: 0.25, timeConstant: 0.005 },
            { type: 'setTargetAtTime', value: 1, time: 0.5, timeConstant: 0.005 },
          ],
          'Unsolo must transition smoothly to 1 with 5ms time constant without setValueAtTime'
        );

        // Re-solo at t = 0.75s transitions smoothly via 5ms setTargetAtTime(0, 0.75, 0.005)
        mockCtx.currentTime = 0.75;
        audioEngine.updateMixerTrack({ ...liveTrack2, solo: true });
        assert.deepEqual(
          ch1.soloGate.gain.events,
          [
            { type: 'setTargetAtTime', value: 0, time: 0.25, timeConstant: 0.005 },
            { type: 'setTargetAtTime', value: 1, time: 0.5, timeConstant: 0.005 },
            { type: 'setTargetAtTime', value: 0, time: 0.75, timeConstant: 0.005 },
          ],
          'Subsequent live solo must transition smoothly to 0 with 5ms time constant'
        );

        // Newly initialized channel 3 created while track 2 is already soloed must seed 0 immediately
        mockCtx.currentTime = 1.0;
        const liveTrack3: MixerTrack = { id: 3, name: 'Insert 3', volume: 1, pan: 0, mute: false, solo: false, color: '#f59e0b', peakL: 0, peakR: 0, fxSlots: [] };
        audioEngine.updateMixerTrack(liveTrack3);
        const ch3 = engineAny.mixerChannels.get(3);
        assert.ok(ch3.soloGate, 'Newly initialized channel while solo is active receives soloGate');
        assert.equal(
          initialValuesByGate.get(ch3.soloGate),
          0,
          'Newly initialized channel while solo is active must seed gate at 0 immediately'
        );
        assert.deepEqual(
          ch3.soloGate.gain.events,
          [
            { type: 'setValueAtTime', value: 0, time: 1.0 },
            { type: 'setTargetAtTime', value: 0, time: 1.0, timeConstant: 0.005 },
          ]
        );
      } finally {
        engineAny.ctx = prevCtx;
        engineAny.mixerChannels = prevChannels;
        engineAny.masterGain = prevMasterGain;
        engineAny.lastKnownMixerTracks = prevLastKnown;
        engineAny.soloTracks = prevSoloTracks;
        engineAny.isOfflineRendering = prevIsOffline;
        (globalThis as any).AudioContext = prevAudioCtx;
        (globalThis as any).OfflineAudioContext = prevOfflineCtx;
      }
    });

  });
});
