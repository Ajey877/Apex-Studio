/**
 * Pitch-bend S2 — voice surface + origin.
 *
 * Covers the bend surface every internal renderer exposes (`setPitchBend`)
 * and the engine's explicit origin tagging (`VoiceOrigin`) with pattern-only
 * dispatch (`applyVoicePitchBend`). The guarantees pinned here:
 *
 * - bend retunes a sounding voice through `setValueAtTime` on its existing
 *   pitch parameter — no source is stopped, restarted or created;
 * - per-oscillator ratios (octaves, unison detune bases, FM carrier:modulator,
 *   pluck overtone) are preserved because each oscillator bends around its
 *   own start frequency;
 * - modulation oscillators (LFOs/vibrato) and synthesized noise are never
 *   bent;
 * - only voices tagged `'pattern'` are reached by a channel bend dispatch —
 *   preview, live-input, arp, fallback and untagged voices on the same
 *   channel are untouched, and classification never consults `midiChannel`.
 */
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { audioEngine } from './audioEngine';
import type { InstrumentVoiceHandle } from './instrumentRegistry';
import { createDefaultProjectState } from '../state/projectState';
import type { Channel, Note } from '../types/daw';
import { renderSubtractiveSynthVoice } from './instruments/subtractiveSynth';
import { renderWavetableVoice } from './instruments/wavetableSynth';
import { renderFmSynthVoice } from './instruments/fmSynth';
import { renderIndependentPluckVoice } from './instruments/independentPluck';
import { renderSamplerVoice } from './instruments/sampler';
import { renderDrumPadVoice } from './instruments/drumPad';
import { renderAcid303Voice, renderVoxChoirVoice } from './instruments/legacySynth';
import { renderGrandPianoVoice } from './instruments/legacyAcoustic';
import { renderLegacyDrumVoice } from './instruments/legacyDrum';
import { DEFAULT_WAVETABLE_PARAMETERS } from './wavetableTables';
import {
  clampPitchBendValue,
  pitchBendToFrequencyFactor,
} from './instruments/legacyVoiceUtils';

// ---------------------------------------------------------------------------
// Recording WebAudio doubles (modeled on audioEngine.voiceLifecycle.test.ts)
// ---------------------------------------------------------------------------

interface ParamEvent {
  nodeId: number;
  param: string;
  op: 'set' | 'linear' | 'exponential' | 'cancel';
  value: number;
  time: number;
}

class RecParam {
  value = 0;
  constructor(
    private readonly log: ParamEvent[],
    private readonly nodeId: number,
    private readonly name: string,
  ) {}
  private record(op: ParamEvent['op'], value: number, time: number) {
    this.value = value;
    this.log.push({ nodeId: this.nodeId, param: this.name, op, value, time });
  }
  setValueAtTime(value: number, time = 0) { this.record('set', value, time); }
  linearRampToValueAtTime(value: number, time = 0) { this.record('linear', value, time); }
  exponentialRampToValueAtTime(value: number, time = 0) { this.record('exponential', value, time); }
  cancelScheduledValues(time = 0) {
    this.log.push({ nodeId: this.nodeId, param: this.name, op: 'cancel', value: 0, time });
  }
}

let nextNodeId = 1;

class RecNode {
  readonly id = nextNodeId++;
  readonly gain: RecParam;
  readonly frequency: RecParam;
  readonly detune: RecParam;
  readonly playbackRate: RecParam;
  readonly pan: RecParam;
  readonly Q = { value: 0 };
  type = '';
  onended: (() => void) | null = null;
  buffer: AudioBuffer | null = null;
  loop = false;
  loopStart = 0;
  loopEnd = 0;
  stopCalls = 0;
  startCalls = 0;
  constructor(log: ParamEvent[]) {
    this.gain = new RecParam(log, this.id, 'gain');
    this.frequency = new RecParam(log, this.id, 'frequency');
    this.detune = new RecParam(log, this.id, 'detune');
    this.playbackRate = new RecParam(log, this.id, 'playbackRate');
    this.pan = new RecParam(log, this.id, 'pan');
  }
  connect() {}
  start() { this.startCalls += 1; }
  stop() { this.stopCalls += 1; }
}

class RecContext {
  currentTime = 0;
  state = 'running';
  sampleRate = 44100;
  readonly log: ParamEvent[] = [];
  readonly oscillators: RecNode[] = [];
  readonly bufferSources: RecNode[] = [];
  createGain() { return new RecNode(this.log); }
  createBiquadFilter() { return new RecNode(this.log); }
  createStereoPanner() { return new RecNode(this.log); }
  createOscillator() {
    const node = new RecNode(this.log);
    this.oscillators.push(node);
    return node;
  }
  createBufferSource() {
    const node = new RecNode(this.log);
    this.bufferSources.push(node);
    return node;
  }
  createBuffer(_channels: number, length: number, sampleRate: number) {
    return {
      duration: length / sampleRate,
      getChannelData: () => new Float32Array(length),
    } as unknown as AudioBuffer;
  }
}

const setsAt = (ctx: RecContext, node: RecNode, param: string, time: number): ParamEvent[] =>
  ctx.log.filter(e => e.nodeId === node.id && e.param === param && e.op === 'set' && e.time === time);

const lastSet = (ctx: RecContext, node: RecNode, param: string): ParamEvent | undefined => {
  const events = ctx.log.filter(e => e.nodeId === node.id && e.param === param && e.op === 'set');
  return events[events.length - 1];
};

const approx = (actual: number, expected: number, label: string) => {
  assert.ok(
    Math.abs(actual - expected) <= Math.max(1e-9, Math.abs(expected) * 1e-9),
    `${label}: expected ${expected}, got ${actual}`,
  );
};

const makeChannel = (patch: Partial<Channel> = {}): Channel => {
  const channel = structuredClone(createDefaultProjectState().channels[0]);
  channel.pitch = 0;
  channel.volume = 0.8;
  channel.customSample = undefined;
  channel.sampleZones = undefined;
  Object.assign(channel, patch);
  return channel;
};

const makeNote = (pitch = 69): Note => ({
  id: `note-${pitch}`,
  pitch,
  start: 0,
  duration: 2,
  velocity: 0.8,
});

const BASE_69 = 440; // A4
const UP2 = Math.pow(2, 2 / 12); // full bend factor (+1)
const DOWN2 = Math.pow(2, -2 / 12); // full bend factor (−1)

describe('pitch-bend S2 helpers', () => {
  it('clamps normalized bend and centres non-finite input', () => {
    assert.equal(clampPitchBendValue(0), 0);
    assert.equal(clampPitchBendValue(0.5), 0.5);
    assert.equal(clampPitchBendValue(1), 1);
    assert.equal(clampPitchBendValue(-1), -1);
    assert.equal(clampPitchBendValue(2), 1);
    assert.equal(clampPitchBendValue(-2.5), -1);
    assert.equal(clampPitchBendValue(Number.NaN), 0);
    assert.equal(clampPitchBendValue(Number.POSITIVE_INFINITY), 0);
  });

  it('maps bend to the ±2 semitone frequency factor', () => {
    approx(pitchBendToFrequencyFactor(0), 1, 'centre');
    approx(pitchBendToFrequencyFactor(1), UP2, 'full up');
    approx(pitchBendToFrequencyFactor(-1), DOWN2, 'full down');
    approx(pitchBendToFrequencyFactor(0.5), Math.pow(2, 1 / 12), 'half up');
    approx(pitchBendToFrequencyFactor(4), UP2, 'out-of-range clamps');
  });
});

describe('pitch-bend S2 renderer surfaces', () => {
  it('subtractive: bends osc1/osc2/unison around their own bases, leaves detune and LFO alone', () => {
    const ctx = new RecContext();
    const channel = makeChannel({
      instrumentType: 'minisynth',
      synthParams: {
        ...createDefaultProjectState().channels[0].synthParams,
        osc1Octave: 0,
        osc2Octave: 1,
        unisonVoices: 2,
        lfoRate: 4,
        lfoDepth: 0.2,
        lfoTarget: 'pitch',
      },
    });
    const handle = renderSubtractiveSynthVoice({
      channel, note: makeNote(), time: 0, destination: {} as AudioNode,
      audioContext: ctx as unknown as BaseAudioContext, voiceId: 'v-sub', bpm: 120,
    }) as InstrumentVoiceHandle;
    assert.equal(typeof handle.setPitchBend, 'function');

    // Creation order in the renderer: osc1, osc2, unison osc(s), then the LFO.
    const [osc1, osc2, uOsc, lfo] = ctx.oscillators;
    assert.equal(ctx.oscillators.length, 4, 'osc1 + osc2 + unison osc + LFO');
    const oscCountBefore = ctx.oscillators.length;
    const stopCallsBefore = ctx.oscillators.map(o => o.stopCalls);

    handle.setPitchBend!(1, 10);
    approx(lastSet(ctx, osc1, 'frequency')!.value, BASE_69 * UP2, 'osc1 full up');
    assert.equal(lastSet(ctx, osc1, 'frequency')!.time, 10);
    approx(lastSet(ctx, osc2, 'frequency')!.value, BASE_69 * 2 * UP2, 'osc2 keeps its octave under bend');
    approx(lastSet(ctx, uOsc, 'frequency')!.value, BASE_69 * UP2, 'unison osc bends with osc1 base');
    // Detune automation (unison spread / pitch LFO) is untouched by bend.
    for (const osc of [osc1, osc2, uOsc]) {
      assert.equal(setsAt(ctx, osc, 'detune', 10).length, 0, 'no detune events at bend time');
    }
    // The LFO oscillator is modulation, not pitch: its frequency is never bent.
    assert.equal(setsAt(ctx, lfo, 'frequency', 10).length, 0, 'LFO frequency untouched');
    // Bend schedules setValueAtTime only — nothing stopped, restarted or created.
    assert.equal(ctx.oscillators.length, oscCountBefore);
    assert.deepEqual(ctx.oscillators.map(o => o.stopCalls), stopCallsBefore);
    assert.deepEqual(ctx.oscillators.map(o => o.startCalls), [1, 1, 1, 1]);

    // Returning through centre restores the exact built tuning.
    handle.setPitchBend!(0, 11);
    approx(lastSet(ctx, osc1, 'frequency')!.value, BASE_69, 'centre restores base');
    handle.setPitchBend!(-1, 12);
    approx(lastSet(ctx, osc1, 'frequency')!.value, BASE_69 * DOWN2, 'full down');
  });

  it('wavetable: bends the whole unison stack, leaves unison detune alone', () => {
    const ctx = new RecContext();
    const channel = makeChannel({
      instrumentType: 'wavetable',
      wavetable: { ...DEFAULT_WAVETABLE_PARAMETERS, unisonVoices: 3 },
    });
    const handle = renderWavetableVoice({
      channel, note: makeNote(), time: 0, destination: {} as AudioNode,
      audioContext: ctx as unknown as BaseAudioContext, voiceId: 'v-wt', bpm: 120,
    }) as InstrumentVoiceHandle;
    assert.equal(typeof handle.setPitchBend, 'function');
    assert.equal(ctx.oscillators.length, 3);

    handle.setPitchBend!(-1, 7);
    for (const osc of ctx.oscillators) {
      approx(lastSet(ctx, osc, 'frequency')!.value, BASE_69 * DOWN2, 'every unison osc bends');
      assert.equal(lastSet(ctx, osc, 'frequency')!.time, 7);
      assert.equal(setsAt(ctx, osc, 'detune', 7).length, 0, 'unison detune untouched');
    }
  });

  it('FM: carrier and modulator share one factor so the timbre ratio survives bend', () => {
    const ctx = new RecContext();
    const base = createDefaultProjectState().channels[0].synthParams;
    const channel = makeChannel({
      instrumentType: 'fmsynth',
      synthParams: { ...base, fmModulatorMultiplier: 3, fmModulationIndex: 100 },
    });
    const handle = renderFmSynthVoice({
      channel, note: makeNote(), time: 0, destination: {} as AudioNode,
      audioContext: ctx as unknown as BaseAudioContext, voiceId: 'v-fm', bpm: 120,
    }) as InstrumentVoiceHandle;
    assert.equal(typeof handle.setPitchBend, 'function');
    const [carrier, modulator] = ctx.oscillators;

    handle.setPitchBend!(0.5, 9);
    const factor = Math.pow(2, 1 / 12);
    approx(lastSet(ctx, carrier, 'frequency')!.value, BASE_69 * factor, 'carrier half up');
    approx(lastSet(ctx, modulator, 'frequency')!.value, BASE_69 * 3 * factor, 'modulator half up');
    approx(
      lastSet(ctx, modulator, 'frequency')!.value / lastSet(ctx, carrier, 'frequency')!.value,
      3,
      'carrier:modulator ratio preserved',
    );
  });

  it('independent pluck: body and overtone keep their 2.01 ratio under bend', () => {
    const ctx = new RecContext();
    const channel = makeChannel({ instrumentType: 'independent_pluck' });
    const handle = renderIndependentPluckVoice({
      channel, note: makeNote(), time: 0, destination: {} as AudioNode,
      audioContext: ctx as unknown as BaseAudioContext, voiceId: 'v-pluck', bpm: 120,
      channelPanApplied: true,
    }) as InstrumentVoiceHandle;
    assert.equal(typeof handle.setPitchBend, 'function');
    const [body, overtone] = ctx.oscillators;

    handle.setPitchBend!(1, 6);
    approx(lastSet(ctx, body, 'frequency')!.value, BASE_69 * UP2, 'body full up');
    approx(lastSet(ctx, overtone, 'frequency')!.value, BASE_69 * 2.01 * UP2, 'overtone full up');
  });

  it('sampler: bends playback rate around the signed base (forward and reversed)', () => {
    const zone = {
      id: 'z1', sampleId: 's1', lowNote: 0, highNote: 127, rootNote: 69,
      lowVelocity: 0, highVelocity: 127, tuneSemitones: 0,
    };
    const buffer = { duration: 2 } as AudioBuffer;
    const getSampleBuffer = () => buffer;

    const forwardCtx = new RecContext();
    const forward = makeChannel({
      instrumentType: 'sampler',
      customSample: {
        id: 's1', name: 'S', duration: 2, sampleRate: 44100, channels: 1,
        waveformPeaks: [], rootPitch: 69, trimStart: 0, trimEnd: 1, reverse: false,
      },
      sampleZones: [zone],
    });
    const fHandle = renderSamplerVoice({
      channel: forward, note: makeNote(), time: 0, destination: {} as AudioNode,
      audioContext: forwardCtx as unknown as BaseAudioContext, voiceId: 'v-smp',
      bpm: 120, getSampleBuffer,
    }) as InstrumentVoiceHandle;
    assert.equal(typeof fHandle.setPitchBend, 'function');
    const [fSource] = forwardCtx.bufferSources;
    approx(lastSet(forwardCtx, fSource, 'playbackRate')!.value, 1, 'built rate at root pitch');
    fHandle.setPitchBend!(1, 8);
    approx(lastSet(forwardCtx, fSource, 'playbackRate')!.value, UP2, 'bent rate full up');
    assert.equal(lastSet(forwardCtx, fSource, 'playbackRate')!.time, 8);

    const reversedCtx = new RecContext();
    const reversed = makeChannel({
      instrumentType: 'sampler',
      customSample: {
        id: 's1', name: 'S', duration: 2, sampleRate: 44100, channels: 1,
        waveformPeaks: [], rootPitch: 69, trimStart: 0, trimEnd: 1, reverse: true,
      },
      sampleZones: [zone],
    });
    const rHandle = renderSamplerVoice({
      channel: reversed, note: makeNote(), time: 0, destination: {} as AudioNode,
      audioContext: reversedCtx as unknown as BaseAudioContext, voiceId: 'v-smp-r',
      bpm: 120, getSampleBuffer,
    }) as InstrumentVoiceHandle;
    const [rSource] = reversedCtx.bufferSources;
    approx(lastSet(reversedCtx, rSource, 'playbackRate')!.value, -1, 'reversed built rate is negative');
    rHandle.setPitchBend!(-1, 8);
    approx(lastSet(reversedCtx, rSource, 'playbackRate')!.value, -DOWN2, 'reversed bend keeps direction');
  });

  it('drum pad: sampled pads bend around the signed tuned rate; the synthesized legacy drum has no surface', () => {
    const ctx = new RecContext();
    const channel = makeChannel({
      instrumentType: 'drumpad',
      drumPads: [{
        id: 'pad-36', note: 36, name: 'Kick', sampleId: 'kick', volume: 1, pan: 0,
        tuneSemitones: 12,
      }],
    });
    const handle = renderDrumPadVoice({
      channel, note: { ...makeNote(), pitch: 36 }, time: 0, destination: {} as AudioNode,
      audioContext: ctx as unknown as BaseAudioContext, voiceId: 'v-pad', bpm: 120,
      getSampleBuffer: () => ({ duration: 1 } as AudioBuffer),
    }) as InstrumentVoiceHandle;
    assert.equal(typeof handle.setPitchBend, 'function');
    const [source] = ctx.bufferSources;
    approx(lastSet(ctx, source, 'playbackRate')!.value, 2, 'pad tuned +12st built rate');
    handle.setPitchBend!(-1, 4);
    approx(lastSet(ctx, source, 'playbackRate')!.value, 2 * DOWN2, 'pad bent around tuned base');

    const drumCtx = new RecContext();
    const legacy = renderLegacyDrumVoice({
      channel: makeChannel({ instrumentType: 'drumpad' }),
      note: { ...makeNote(), pitch: 36 }, time: 0, destination: {} as AudioNode,
      audioContext: drumCtx as unknown as BaseAudioContext, voiceId: 'v-drum', bpm: 120,
    }) as InstrumentVoiceHandle;
    assert.equal(legacy.setPitchBend, undefined, 'percussive/noise legacy drum exposes no bend surface');
  });

  it('legacy voices: pitched oscillators bend around their partial bases; LFOs and noise buffers do not', () => {
    // Acid 303: single saw at f0.
    const acidCtx = new RecContext();
    const acid = renderAcid303Voice({
      channel: makeChannel({ instrumentType: 'acid_303' }), note: makeNote(), time: 0,
      destination: {} as AudioNode,
      audioContext: acidCtx as unknown as BaseAudioContext, voiceId: 'v-acid', bpm: 120,
    }) as InstrumentVoiceHandle;
    assert.equal(typeof acid.setPitchBend, 'function');
    acid.setPitchBend!(1, 5);
    approx(lastSet(acidCtx, acidCtx.oscillators[0], 'frequency')!.value, BASE_69 * UP2, 'acid osc full up');

    // Vox choir: voice osc bends; the vibrato LFO is excluded.
    const voxCtx = new RecContext();
    const vox = renderVoxChoirVoice({
      channel: makeChannel({ instrumentType: 'vox_choir' }), note: makeNote(), time: 0,
      destination: {} as AudioNode,
      audioContext: voxCtx as unknown as BaseAudioContext, voiceId: 'v-vox', bpm: 120,
    }) as InstrumentVoiceHandle;
    assert.equal(typeof vox.setPitchBend, 'function');
    const [voiceOsc, vibOsc] = voxCtx.oscillators;
    vox.setPitchBend!(1, 5);
    approx(lastSet(voxCtx, voiceOsc, 'frequency')!.value, BASE_69 * UP2, 'choir osc full up');
    assert.equal(setsAt(voxCtx, vibOsc, 'frequency', 5).length, 0, 'vibrato LFO untouched');

    // Grand piano: three partials keep ratios; the hammer-noise buffer source is untouched.
    const pianoCtx = new RecContext();
    const piano = renderGrandPianoVoice({
      channel: makeChannel({ instrumentType: 'grand_piano' }), note: makeNote(), time: 0,
      destination: {} as AudioNode,
      audioContext: pianoCtx as unknown as BaseAudioContext, voiceId: 'v-piano', bpm: 120,
    }) as InstrumentVoiceHandle;
    assert.equal(typeof piano.setPitchBend, 'function');
    assert.equal(pianoCtx.oscillators.length, 3);
    piano.setPitchBend!(-1, 5);
    approx(lastSet(pianoCtx, pianoCtx.oscillators[0], 'frequency')!.value, BASE_69 * DOWN2, 'piano fundamental');
    approx(lastSet(pianoCtx, pianoCtx.oscillators[1], 'frequency')!.value, BASE_69 * 2.002 * DOWN2, 'piano 2nd partial ratio kept');
    approx(lastSet(pianoCtx, pianoCtx.oscillators[2], 'frequency')!.value, BASE_69 * 3.006 * DOWN2, 'piano 3rd partial ratio kept');
    const [hammer] = pianoCtx.bufferSources;
    assert.equal(
      pianoCtx.log.filter(e => e.nodeId === hammer.id && e.param === 'frequency' && e.op === 'set').length,
      0,
      'hammer noise buffer is never bent',
    );
  });
});

// ---------------------------------------------------------------------------
// Engine origin tagging + dispatch
// ---------------------------------------------------------------------------

type EngineInternals = Record<string, any>;
const engine = audioEngine as unknown as EngineInternals;

const SAVED_KEYS = [
  'ctx', 'activeVoices', 'activeVoiceOrigins', 'activeDrumPadVoices', 'isPlaying',
  'getOrCreateMixerChannel', 'triggerSidechainDucking', 'sampleBuffers', 'channelPanners',
];
const saved: Record<string, unknown> = {};

beforeEach(() => {
  for (const key of SAVED_KEYS) saved[key] = engine[key];
  engine.ctx = new RecContext();
  engine.activeVoices = new Map();
  engine.activeVoiceOrigins = new Map();
  engine.activeDrumPadVoices = new Map();
  engine.isPlaying = false;
  engine.getOrCreateMixerChannel = () => ({ input: {} as AudioNode });
  engine.triggerSidechainDucking = () => undefined;
  engine.sampleBuffers = new Map();
  engine.channelPanners = new Map();
});

afterEach(() => {
  for (const key of SAVED_KEYS) engine[key] = saved[key];
});

const engineCtx = (): RecContext => engine.ctx as RecContext;

describe('pitch-bend S2 engine origin + dispatch', () => {
  it('tags pattern voices, applies the onset bend once, and bends mid-note without restart', () => {
    const ctx = engineCtx();
    const channel = makeChannel({ id: 'ch-pattern', instrumentType: 'minisynth' });
    audioEngine.playNote(channel, makeNote(), 2, 120, undefined, 'pattern', 1);

    assert.equal(engine.activeVoices.size, 1);
    const [voiceId] = [...engine.activeVoices.keys()];
    assert.equal(engine.activeVoiceOrigins.get(voiceId), 'pattern');
    const [osc1, osc2] = ctx.oscillators;
    approx(lastSet(ctx, osc1, 'frequency')!.value, BASE_69 * UP2, 'onset bend applied at voice time');
    assert.equal(lastSet(ctx, osc1, 'frequency')!.time, 2);
    approx(lastSet(ctx, osc2, 'frequency')!.value, BASE_69 * UP2, 'osc2 onset bend');

    const oscCount = ctx.oscillators.length;
    // The renderer schedules each osc's own end-of-gate stop() at build time;
    // a bend must not ADD stops/starts beyond that built schedule.
    const stopsBefore = ctx.oscillators.map(o => o.stopCalls);
    const startsBefore = ctx.oscillators.map(o => o.startCalls);
    const applied = audioEngine.applyVoicePitchBend('ch-pattern', -1, 5);
    assert.equal(applied, 1, 'exactly the pattern voice bends');
    approx(lastSet(ctx, osc1, 'frequency')!.value, BASE_69 * DOWN2, 'mid-note bend to full down');
    assert.equal(lastSet(ctx, osc1, 'frequency')!.time, 5);
    assert.equal(ctx.oscillators.length, oscCount, 'bend creates no new oscillators');
    assert.deepEqual(ctx.oscillators.map(o => o.stopCalls), stopsBefore, 'bend stops nothing');
    assert.deepEqual(ctx.oscillators.map(o => o.startCalls), startsBefore, 'bend restarts nothing');
  });

  it('never bends preview, live-input, untagged, arp or other-channel voices — even with midiChannel present', () => {
    const ctx = engineCtx();
    const channel = makeChannel({ id: 'ch-mixed', instrumentType: 'minisynth' });
    const other = makeChannel({ id: 'ch-other', instrumentType: 'minisynth' });

    audioEngine.playNote(channel, makeNote(), 0, 120, undefined, 'pattern');
    const patternOsc = ctx.oscillators[0];
    const afterPattern = ctx.oscillators.length;

    audioEngine.playNote(channel, makeNote(), 0, 120, undefined, 'preview');
    const previewOsc = ctx.oscillators[afterPattern];
    const afterPreview = ctx.oscillators.length;

    // Live-input voice carries a midiChannel; classification must ignore it.
    audioEngine.playNote(channel, makeNote(), 0, 120, 7, 'live-input');
    const liveOsc = ctx.oscillators[afterPreview];
    const afterLive = ctx.oscillators.length;

    // Untagged legacy caller: bend-immune by construction.
    audioEngine.playNote(channel, makeNote(), 0, 120);
    const untaggedOsc = ctx.oscillators[afterLive];

    audioEngine.playNote(other, makeNote(), 0, 120, undefined, 'pattern');
    const otherOsc = ctx.oscillators[ctx.oscillators.length - 2];

    const levelsBefore = new Map([
      [previewOsc, lastSet(ctx, previewOsc, 'frequency')!.value],
      [liveOsc, lastSet(ctx, liveOsc, 'frequency')!.value],
      [untaggedOsc, lastSet(ctx, untaggedOsc, 'frequency')!.value],
      [otherOsc, lastSet(ctx, otherOsc, 'frequency')!.value],
    ]);

    const applied = audioEngine.applyVoicePitchBend('ch-mixed', 1, 9);
    assert.equal(applied, 1, 'only the pattern voice on the channel bends');
    approx(lastSet(ctx, patternOsc, 'frequency')!.value, BASE_69 * UP2, 'pattern voice bent');
    for (const [osc, before] of levelsBefore) {
      approx(lastSet(ctx, osc, 'frequency')!.value, before, 'non-pattern voice tuning unchanged');
      assert.equal(setsAt(ctx, osc, 'frequency', 9).length, 0, 'no bend event scheduled on immune voice');
    }

    // Arp voices are their own origin and stay immune to channel dispatch.
    ctx.oscillators.length = 0;
    ctx.log.length = 0;
    const arpChannel = makeChannel({
      id: 'ch-arp',
      instrumentType: 'minisynth',
      arp: { enabled: true, mode: 'up', rate: '1/16', octaves: 1, gate: 0.5, swing: 0, strumMs: 0 },
    });
    audioEngine.playNote(arpChannel, makeNote(), 0, 120, undefined, 'pattern', 1);
    const arpVoiceIds = [...engine.activeVoices.keys()].filter(id => id.startsWith('ch-arp-'));
    assert.ok(arpVoiceIds.length > 1, 'arp spawned voices');
    for (const voiceId of arpVoiceIds) {
      assert.equal(engine.activeVoiceOrigins.get(voiceId), 'arp', 'arp voices never inherit the trigger origin');
    }
    assert.equal(audioEngine.applyVoicePitchBend('ch-arp', 1, 9), 0, 'arp voices are not pattern-bent');
  });

  it('tags the sampler fallback voice as fallback: onset bend applies, mid-note dispatch does not reach it', () => {
    const ctx = engineCtx();
    const channel = makeChannel({
      id: 'ch-fallback',
      instrumentType: 'sampler',
      customSample: {
        id: 'missing-sample', name: 'Missing', duration: 1, sampleRate: 44100, channels: 1,
        waveformPeaks: [], rootPitch: 69, trimStart: 0, trimEnd: 1, reverse: false,
      },
    });
    // No buffer registered for 'missing-sample' → sampler renderer abstains,
    // engine substitutes the subtractive voice.
    audioEngine.playNote(channel, makeNote(), 3, 120, undefined, 'pattern', 1);

    assert.equal(engine.activeVoices.size, 1);
    const [voiceId] = [...engine.activeVoices.keys()];
    assert.equal(engine.activeVoiceOrigins.get(voiceId), 'fallback');
    const [osc1] = ctx.oscillators;
    approx(lastSet(ctx, osc1, 'frequency')!.value, BASE_69 * UP2, 'fallback substitutes the pattern onset tuning');

    assert.equal(audioEngine.applyVoicePitchBend('ch-fallback', -1, 8), 0, 'fallback immune to lane dispatch');
    assert.equal(setsAt(ctx, osc1, 'frequency', 8).length, 0);
  });

  it('clamps dispatch values, defaults the bend time to the context clock, and skips voices without a surface', () => {
    const ctx = engineCtx();
    ctx.currentTime = 7.25;
    const channel = makeChannel({ id: 'ch-clamp', instrumentType: 'minisynth' });
    audioEngine.playNote(channel, makeNote(), 0, 120, undefined, 'pattern');

    // A bendless handle (e.g. a synthesized-noise voice) under a pattern tag:
    // skipped silently, not counted, never throws.
    engine.activeVoices.set('ch-clamp-69-bendless', { stop: () => undefined });
    engine.activeVoiceOrigins.set('ch-clamp-69-bendless', 'pattern');

    const applied = audioEngine.applyVoicePitchBend('ch-clamp', 9);
    assert.equal(applied, 1, 'only the surface-bearing voice counts');
    const [osc1] = ctx.oscillators;
    approx(lastSet(ctx, osc1, 'frequency')!.value, BASE_69 * UP2, 'value 9 clamps to full bend');
    assert.equal(lastSet(ctx, osc1, 'frequency')!.time, 7.25, 'default time is ctx.currentTime');
  });

  it('removes the origin registration with the voice (stopNote and natural end)', () => {
    const ctx = engineCtx();
    const channel = makeChannel({ id: 'ch-clean', instrumentType: 'minisynth' });
    audioEngine.playNote(channel, makeNote(), 0, 120, undefined, 'pattern');
    const [voiceId] = [...engine.activeVoices.keys()];
    assert.equal(engine.activeVoiceOrigins.has(voiceId), true);

    audioEngine.stopNote(voiceId);
    assert.equal(engine.activeVoices.has(voiceId), false);
    assert.equal(engine.activeVoiceOrigins.has(voiceId), false, 'origin removed with the voice');

    // Natural completion path: the first oscillator's onended removes both.
    audioEngine.playNote(channel, makeNote(), 0, 120, undefined, 'pattern');
    const [voiceId2] = [...engine.activeVoices.keys()];
    const firstOsc = ctx.oscillators[ctx.oscillators.length - 2];
    firstOsc.onended?.();
    assert.equal(engine.activeVoices.has(voiceId2), false);
    assert.equal(engine.activeVoiceOrigins.has(voiceId2), false, 'origin removed on natural end');
  });
});
