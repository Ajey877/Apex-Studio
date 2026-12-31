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
import type { InstrumentVoiceHandle, InstrumentVoiceRenderer } from './instrumentRegistry';
import { createDefaultProjectState } from '../state/projectState';
import type { Channel, Note } from '../types/daw';
import { renderSubtractiveSynthVoice } from './instruments/subtractiveSynth';
import { renderWavetableVoice } from './instruments/wavetableSynth';
import { renderFmSynthVoice } from './instruments/fmSynth';
import { renderIndependentPluckVoice } from './instruments/independentPluck';
import { renderSamplerVoice } from './instruments/sampler';
import { renderDrumPadVoice } from './instruments/drumPad';
import {
  renderAcid303Voice, renderReeseBassVoice, render808SubVoice, renderSupersawVoice,
  renderAmbientPadVoice, renderVoxChoirVoice, renderChiptuneVoice,
} from './instruments/legacySynth';
import {
  renderGrandPianoVoice, renderRhodesVoice, renderOrganVoice, renderPluckedGuitarVoice,
  renderStringsVoice, renderPizzicatoVoice, renderBrassVoice, renderMarimbaVoice,
} from './instruments/legacyAcoustic';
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

interface TimelineEvent {
  op: 'set' | 'linear' | 'exponential';
  value: number;
  time: number;
  seq: number;
}

/**
 * Timeline-faithful AudioParam double (S2 corrections): `.value` is the value
 * at the context's current time given the scheduled events — a FUTURE
 * setValueAtTime/ramp does not change `.value` until its time arrives.
 * (An immediate-assignment double would hide exactly the class of bug where
 * a bend base is re-discovered from `.value` after future events were
 * scheduled.) Intrinsic defaults mirror the real nodes (oscillator
 * frequency 440 Hz, gain 1, buffer-source playbackRate 1, biquad frequency
 * 350 Hz / Q 1 / gain 0). Direct `.value` assignment applies from now WITHOUT deleting
 * future events, per documented AudioParam behavior. The shared `log`
 * remains append-only so tests can assert the full call history, including
 * events a later cancel removed from the effective timeline.
 */
class RecParam {
  private readonly timeline: TimelineEvent[] = [];
  private seq = 0;
  private intrinsic: number;

  constructor(
    private readonly log: ParamEvent[],
    private readonly nodeId: number,
    private readonly name: string,
    private readonly now: () => number,
    initialValue = 0,
  ) {
    this.intrinsic = initialValue;
  }

  get value(): number {
    return this.valueAt(this.now());
  }

  set value(next: number) {
    // Documented AudioParam behavior (final S2 correction): assigning
    // `.value` applies from now and updates the intrinsic value, but does
    // NOT delete future automation events — a later scheduled event still
    // takes effect at its time. (Removing future events is what
    // `cancelScheduledValues` is for.) The new set event carries a higher
    // sequence than any event already at `now`, so it wins from now until
    // the next future event.
    const at = this.now();
    this.timeline.push({ op: 'set', value: next, time: at, seq: this.seq++ });
    this.intrinsic = next;
    this.log.push({ nodeId: this.nodeId, param: this.name, op: 'set', value: next, time: at });
  }

  private record(op: ParamEvent['op'], value: number, time: number) {
    if (op !== 'cancel') {
      this.timeline.push({ op: op as TimelineEvent['op'], value, time, seq: this.seq++ });
    }
    this.log.push({ nodeId: this.nodeId, param: this.name, op, value, time });
  }

  setValueAtTime(value: number, time = 0) { this.record('set', value, time); }
  linearRampToValueAtTime(value: number, time = 0) { this.record('linear', value, time); }
  exponentialRampToValueAtTime(value: number, time = 0) { this.record('exponential', value, time); }

  cancelScheduledValues(time = 0) {
    this.removeFrom(time);
    this.log.push({ nodeId: this.nodeId, param: this.name, op: 'cancel', value: 0, time });
  }

  private removeFrom(time: number) {
    for (let i = this.timeline.length - 1; i >= 0; i--) {
      if (this.timeline[i].time >= time) this.timeline.splice(i, 1);
    }
  }

  private valueAt(t: number): number {
    let current = this.intrinsic;
    let prev: TimelineEvent | null = null;
    const events = [...this.timeline].sort((a, b) => a.time - b.time || a.seq - b.seq);
    for (const ev of events) {
      if (ev.time > t) {
        if (prev && ev.op !== 'set' && ev.time > prev.time) {
          const p = (t - prev.time) / (ev.time - prev.time);
          current = ev.op === 'linear'
            ? prev.value + (ev.value - prev.value) * p
            : prev.value * Math.pow(ev.value / prev.value, p);
        }
        break;
      }
      current = ev.value;
      prev = ev;
    }
    return current;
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
  readonly Q: RecParam;
  type = '';
  onended: (() => void) | null = null;
  buffer: AudioBuffer | null = null;
  loop = false;
  loopStart = 0;
  loopEnd = 0;
  stopCalls = 0;
  startCalls = 0;
  constructor(
    log: ParamEvent[],
    now: () => number,
    initials: Partial<Record<'gain' | 'frequency' | 'detune' | 'playbackRate' | 'pan' | 'Q', number>> = {},
  ) {
    this.gain = new RecParam(log, this.id, 'gain', now, initials.gain ?? 0);
    this.frequency = new RecParam(log, this.id, 'frequency', now, initials.frequency ?? 0);
    this.detune = new RecParam(log, this.id, 'detune', now, initials.detune ?? 0);
    this.playbackRate = new RecParam(log, this.id, 'playbackRate', now, initials.playbackRate ?? 0);
    this.pan = new RecParam(log, this.id, 'pan', now, initials.pan ?? 0);
    this.Q = new RecParam(log, this.id, 'Q', now, initials.Q ?? 0);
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
  // Intrinsic defaults mirror the real AudioParams: GainNode.gain=1,
  // BiquadFilterNode frequency=350 / Q=1 / gain=0, OscillatorNode.frequency=440
  // (detune=0), AudioBufferSourceNode.playbackRate=1, StereoPannerNode.pan=0.
  createGain() { return new RecNode(this.log, () => this.currentTime, { gain: 1 }); }
  createBiquadFilter() { return new RecNode(this.log, () => this.currentTime, { frequency: 350, Q: 1, gain: 0 }); }
  createStereoPanner() { return new RecNode(this.log, () => this.currentTime, { pan: 0 }); }
  createOscillator() {
    const node = new RecNode(this.log, () => this.currentTime, { frequency: 440, detune: 0 });
    this.oscillators.push(node);
    return node;
  }
  createBufferSource() {
    const node = new RecNode(this.log, () => this.currentTime, { playbackRate: 1 });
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

  it('regression (S2 correction 1): future-scheduled C4 voice keeps 440 Hz before t=2, intended tuning at t=2, and bends around intended bases', () => {
    // Context currentTime=0, note scheduled at t=2, non-A4 pitch (C4). The
    // authoritative scenario is transport look-ahead: the renderer schedules
    // tuning at t=2 while the context clock is still 0, and an onset bend is
    // applied at t=2 during that same look-ahead. `.value` discovery breaks
    // here demonstrably: before t=2 every oscillator still reads its real
    // default, 440 Hz (A4) — so a `.value`-discovering implementation would
    // bend every partial around 440 Hz instead of around C4 × its partial
    // multiplier, producing plainly wrong frequencies.
    const f0 = 440 * Math.pow(2, (60 - 69) / 12); // C4 ≈ 261.63
    const renderPianoAt2 = (ctx: RecContext, voiceId: string): InstrumentVoiceHandle =>
      renderGrandPianoVoice({
        channel: makeChannel({ instrumentType: 'grand_piano' }),
        note: { ...makeNote(), pitch: 60 },
        time: 2,
        destination: {} as AudioNode,
        audioContext: ctx as unknown as BaseAudioContext, voiceId, bpm: 120,
      }) as InstrumentVoiceHandle;

    // Build A — no bend: 440 Hz before t=2, intended C4 partials at t=2.
    const ctxA = new RecContext();
    assert.equal(ctxA.currentTime, 0);
    renderPianoAt2(ctxA, 'v-future-piano-a');
    for (const osc of ctxA.oscillators) {
      assert.equal(osc.frequency.value, 440, 'before t=2 the oscillator still reads its 440 Hz default');
    }
    ctxA.currentTime = 2;
    const [a1, a2, a3] = ctxA.oscillators;
    approx(a1.frequency.value, f0, 'at t=2 the intended C4 fundamental takes effect');
    approx(a2.frequency.value, f0 * 2.002, 'at t=2 the 2nd partial takes effect');
    approx(a3.frequency.value, f0 * 3.006, 'at t=2 the 3rd partial takes effect');

    // Build B — onset bend applied during look-ahead (currentTime still 0),
    // exactly how the engine applies initialPitchBend at the voice time.
    const ctx = new RecContext();
    const handle = renderPianoAt2(ctx, 'v-future-piano-b');
    assert.equal(typeof handle.setPitchBend, 'function', 'bend surface exists despite future scheduling');
    for (const osc of ctx.oscillators) {
      assert.equal(osc.frequency.value, 440, 'still at the 440 Hz default during look-ahead');
    }

    handle.setPitchBend!(1, 2);
    const [osc1, osc2, osc3] = ctx.oscillators;
    // A `.value`-discovering implementation would have captured 440 Hz for
    // every oscillator above and bent around 440 (≈493.88 Hz at full bend
    // for all three) — each assertion below rejects that wrong result.
    approx(lastSet(ctx, osc1, 'frequency')!.value, f0 * UP2, 'fundamental bends around intended C4 f0');
    approx(lastSet(ctx, osc2, 'frequency')!.value, f0 * 2.002 * UP2, '2nd partial bends around f0*2.002');
    approx(lastSet(ctx, osc3, 'frequency')!.value, f0 * 3.006 * UP2, '3rd partial bends around f0*3.006');
    approx(
      lastSet(ctx, osc2, 'frequency')!.value / lastSet(ctx, osc1, 'frequency')!.value,
      2.002,
      'partial ratio preserved under bend',
    );
    approx(
      lastSet(ctx, osc3, 'frequency')!.value / lastSet(ctx, osc1, 'frequency')!.value,
      3.006,
      'partial ratio preserved under bend',
    );

    // At t=2 the bent tuning is what `.value` reports.
    ctx.currentTime = 2;
    approx(osc1.frequency.value, f0 * UP2, 'bent fundamental in effect at t=2');
    approx(osc2.frequency.value, f0 * 2.002 * UP2, 'bent 2nd partial in effect at t=2');
    approx(osc3.frequency.value, f0 * 3.006 * UP2, 'bent 3rd partial in effect at t=2');

    // Centre again: exact built tuning restored at the note time.
    handle.setPitchBend!(0, 2);
    approx(lastSet(ctx, osc1, 'frequency')!.value, f0, 'centre restores intended f0');
    approx(osc1.frequency.value, f0, 'centred fundamental in effect');
  });

  it('assigning .value applies now without erasing a scheduled future event', () => {
    const ctx = new RecContext();
    const osc = ctx.createOscillator();
    assert.equal(osc.frequency.value, 440, 'OscillatorNode.frequency defaults to 440 Hz');

    osc.frequency.setValueAtTime(880, 5);
    assert.equal(osc.frequency.value, 440, 'future event does not change .value early');

    osc.frequency.value = 220;
    assert.equal(osc.frequency.value, 220, 'assignment applies from now');

    ctx.currentTime = 5;
    assert.equal(osc.frequency.value, 880, 'the scheduled future event still fires — assignment did not erase it');

    // Both calls remain in the append-only history.
    const sets = ctx.log.filter(e => e.nodeId === osc.id && e.param === 'frequency' && e.op === 'set');
    assert.deepEqual(
      sets.map(e => [e.value, e.time]),
      [[880, 5], [220, 0]],
    );
  });

  it('BiquadFilterNode defaults are frequency 350 Hz, Q 1, gain 0 (GainNode.gain stays 1)', () => {
    const ctx = new RecContext();
    const filter = ctx.createBiquadFilter();
    assert.equal(filter.frequency.value, 350, 'BiquadFilterNode.frequency defaults to 350 Hz');
    assert.equal(filter.Q.value, 1, 'BiquadFilterNode.Q defaults to 1');
    assert.equal(filter.gain.value, 0, 'BiquadFilterNode.gain defaults to 0 dB');

    const gain = ctx.createGain();
    assert.equal(gain.gain.value, 1, 'GainNode.gain remains 1 (unchanged)');
  });

  it('regression (S2 correction 2): 808 onset bend composes with the whole pitch-punch envelope', () => {
    const ctx = new RecContext(); // currentTime = 0
    const f0 = 440 * Math.pow(2, (60 - 69) / 12);
    const handle = render808SubVoice({
      channel: makeChannel({ instrumentType: 'sub_808' }),
      note: { ...makeNote(), pitch: 60 },
      time: 2,
      destination: {} as AudioNode,
      audioContext: ctx as unknown as BaseAudioContext, voiceId: 'v-808', bpm: 120,
    }) as InstrumentVoiceHandle;
    assert.equal(typeof handle.setPitchBend, 'function');
    const [osc] = ctx.oscillators;
    const freqEvents = () => ctx.log.filter(e => e.nodeId === osc.id && e.param === 'frequency');
    const lastOf = (events: ParamEvent[]): ParamEvent => events[events.length - 1];

    // Onset bend exactly as the engine applies initialPitchBend (at note time):
    // the punch start AND the ramp endpoint must both be bent.
    handle.setPitchBend!(1, 2);
    const onsetSet = lastOf(freqEvents().filter(e => e.op === 'set' && e.time === 2));
    approx(onsetSet.value, f0 * 1.8 * UP2, 'bent punch start');
    const onsetRamp = lastOf(freqEvents().filter(e => e.op === 'exponential'));
    approx(onsetRamp.value, f0 * UP2, 'bent punch ENDPOINT (bend survives the ramp)');
    approx(onsetRamp.time, 2.035, 'endpoint time preserved');

    // Mid-ramp bend: value at the bend instant is the exponential midpoint,
    // scaled; the endpoint is still bent.
    handle.setPitchBend!(-1, 2.0175);
    const midSet = lastOf(freqEvents().filter(e => e.op === 'set' && e.time === 2.0175));
    approx(midSet.value, f0 * 1.8 * Math.pow(1 / 1.8, 0.5) * DOWN2, 'mid-ramp bent value');
    approx(lastOf(freqEvents().filter(e => e.op === 'exponential')).value, f0 * DOWN2, 'mid-ramp bend lands on bent endpoint');

    // After the envelope completes, bend is a plain retune to the bent base.
    handle.setPitchBend!(0.5, 3);
    approx(
      lastOf(freqEvents().filter(e => e.op === 'set' && e.time === 3)).value,
      f0 * Math.pow(2, 1 / 12),
      'post-envelope half bend',
    );
  });

  it('all pitched legacy renderers expose the bend surface; LFOs and noise buffers remain excluded', () => {
    const renderers: ReadonlyArray<readonly [string, InstrumentVoiceRenderer]> = [
      ['acid_303', renderAcid303Voice],
      ['reese_bass', renderReeseBassVoice],
      ['sub_808', render808SubVoice],
      ['supersaw_lead', renderSupersawVoice],
      ['ambient_pad', renderAmbientPadVoice],
      ['vox_choir', renderVoxChoirVoice],
      ['chiptune_8bit', renderChiptuneVoice],
      ['grand_piano', renderGrandPianoVoice],
      ['rhodes_epiano', renderRhodesVoice],
      ['hammond_organ', renderOrganVoice],
      ['nylon_guitar', renderPluckedGuitarVoice],
      ['strings_ensemble', renderStringsVoice],
      ['pizzicato_strings', renderPizzicatoVoice],
      ['cinematic_brass', renderBrassVoice],
      ['marimba_bell', renderMarimbaVoice],
    ];
    // Built LFO rates in the legacy renderers (assigned via `.value`): vox
    // vibrato 5.5, rhodes tremolo 4.8, organ rotary 6.2, strings vibrato 5.2.
    const LFO_RATES = [5.5, 4.8, 6.2, 5.2];

    for (const [name, render] of renderers) {
      const ctx = new RecContext(); // currentTime = 0; note scheduled at t=2
      const handle = render({
        channel: makeChannel({ instrumentType: name as Channel['instrumentType'] }),
        note: { ...makeNote(), pitch: 57 },
        time: 2,
        destination: {} as AudioNode,
        audioContext: ctx as unknown as BaseAudioContext, voiceId: `v-${name}`, bpm: 120,
      }) as InstrumentVoiceHandle;
      assert.equal(typeof handle.setPitchBend, 'function', `${name} exposes setPitchBend`);

      // Each pitched osc's intended base = its first built frequency set
      // (at note time 2). LFO oscs are identified by their built rate value.
      const builtBase = new Map<number, number>();
      for (const osc of ctx.oscillators) {
        const first = ctx.log.find(e => e.nodeId === osc.id && e.param === 'frequency' && e.op === 'set');
        if (first) builtBase.set(osc.id, first.value);
      }
      const lfoOscIds = new Set(
        ctx.oscillators
          .filter(osc => LFO_RATES.some(rate => Math.abs(osc.frequency.value - rate) < 1e-9))
          .map(osc => osc.id),
      );

      const logLengthBeforeBend = ctx.log.length;
      handle.setPitchBend!(1, 2);
      const bendEvents = ctx.log.slice(logLengthBeforeBend);

      for (const osc of ctx.oscillators) {
        const oscBendSets = bendEvents.filter(
          e => e.nodeId === osc.id && e.param === 'frequency' && e.op === 'set',
        );
        if (lfoOscIds.has(osc.id)) {
          assert.equal(oscBendSets.length, 0, `${name}: modulation LFO must not be bent`);
        } else {
          assert.equal(oscBendSets.length, 1, `${name}: pitched osc bent exactly once`);
          approx(
            oscBendSets[0].value,
            builtBase.get(osc.id)! * UP2,
            `${name}: osc bends around its intended built base`,
          );
          assert.equal(oscBendSets[0].time, 2, `${name}: bend scheduled at bend time`);
        }
      }
      for (const source of ctx.bufferSources) {
        const freqEvents = bendEvents.filter(e => e.nodeId === source.id && e.param === 'frequency');
        assert.equal(freqEvents.length, 0, `${name}: noise/buffer source must not be bent`);
      }
    }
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
