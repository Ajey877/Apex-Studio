/**
 * Pitch-bend S3 — Pattern/Song bend scheduling.
 *
 * S1 gave every pattern-channel a normalized step-hold lane
 * (`pitchBendValueAt`); S2 gave pattern voices a bend surface and explicit
 * `VoiceOrigin` tagging. S3 is the controller that evaluates those lanes
 * during transport dispatch. Guarantees pinned here:
 *
 * - Pattern Mode applies the selected pattern's lane value at the current
 *   step: sounding pattern voices retune at step boundaries, fractional lane
 *   events inside a step are scheduled at their exact audio times, and every
 *   triggered note starts at the lane value of its own (possibly fractional)
 *   onset;
 * - Song Mode resolves ONE controlling clip per DAW channel through the
 *   shared pure `resolvePitchBendController` — greatest `startBar` wins, ties
 *   to the later input-array index — while subordinate clips still trigger
 *   their notes, each starting at the controlling lane's onset value;
 * - controller changes, fallback when a controller ends, muting (clip, lane,
 *   take, channel) exclusion, mid-song entry/seek evaluation and loop-wrap
 *   step-zero evaluation all follow from evaluating the lane at the transport
 *   position on every dispatched step;
 * - only `'pattern'` voices are ever bent by the controller (S2's
 *   `applyVoicePitchBend` isolation, exercised here with mixed-origin fakes);
 * - the offline renderer shares `triggerCurrentStep`, so an export evaluates
 *   the same controller and the same values as the live take.
 */
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { audioEngine } from './audioEngine';
import { createDefaultProjectState } from '../state/projectState';
import {
  pitchBendClipPatternStep,
  pitchBendEventsInStepWindow,
  pitchBendLaneChangesInWindow,
  resolvePitchBendController,
  type PitchBendControllerCandidate,
} from '../state/patternContent';
import type { Channel, MixerTrack, Note, Pattern, PitchBendLaneEvent, PlaylistClip, PlaylistTrack } from '../types/daw';

const STEP_SECONDS = 0.125; // one 16th at 120 BPM

// ---------------------------------------------------------------------------
// Pure resolver + helpers
// ---------------------------------------------------------------------------

describe('pitch-bend S3 pure controller resolution', () => {
  const lane = (step: number, value: number): PitchBendLaneEvent[] => [{ step, value }];
  const candidate = (over: Partial<PitchBendControllerCandidate>): PitchBendControllerCandidate => ({
    startBar: 0, index: 0, active: true, lane: lane(0, 0.5), patternStep: 0, ...over,
  });

  it('greatest startBar wins regardless of input order; ties go to the later index', () => {
    const early = candidate({ startBar: 1, index: 0, lane: lane(0, 0.1) });
    const late = candidate({ startBar: 3, index: 1, lane: lane(0, 0.9) });
    const mid = candidate({ startBar: 2, index: 2, lane: lane(0, 0.5) });
    assert.equal(resolvePitchBendController([early, late, mid])?.index, 1);
    assert.equal(resolvePitchBendController([mid, early, late])?.value, 0.9);

    const tieFirst = candidate({ startBar: 2, index: 0, lane: lane(0, -0.25) });
    const tieLater = candidate({ startBar: 2, index: 5, lane: lane(0, 0.75) });
    const resolved = resolvePitchBendController([tieFirst, tieLater]);
    assert.equal(resolved?.index, 5, 'later input-array index wins the tie');
    assert.equal(resolved?.value, 0.75);
  });

  it('inactive candidates never control; no active candidate resolves to null', () => {
    const inactive = candidate({ startBar: 9, index: 0, active: false, lane: lane(0, 1) });
    const active = candidate({ startBar: 0, index: 1, lane: lane(0, -0.5) });
    assert.equal(resolvePitchBendController([inactive, active])?.index, 1);
    assert.equal(resolvePitchBendController([inactive]), null);
    assert.equal(resolvePitchBendController([]), null);
    assert.equal(resolvePitchBendController(undefined), null);
  });

  it('value is step-hold at the candidate pattern step, fractional positions included', () => {
    const fractional = candidate({ lane: [{ step: 0, value: 0.25 }, { step: 2.5, value: -0.75 }], patternStep: 2.4 });
    assert.equal(resolvePitchBendController([fractional])?.value, 0.25, 'before the fractional event the old value holds');
    const at = candidate({ lane: [{ step: 0, value: 0.25 }, { step: 2.5, value: -0.75 }], patternStep: 2.5 });
    assert.equal(resolvePitchBendController([at])?.value, -0.75, 'at the fractional event the new value applies');
    // Centre before the first event and when the winning lane is empty/absent.
    assert.equal(resolvePitchBendController([candidate({ lane: lane(4, 1), patternStep: 1 })])?.value, 0);
    assert.equal(resolvePitchBendController([candidate({ lane: [], patternStep: 3 })])?.value, 0);
    assert.equal(resolvePitchBendController([candidate({ lane: undefined, patternStep: 3 })])?.value, 0);
  });

  it('pitchBendClipPatternStep folds under the clip loop policy, offset included', () => {
    assert.equal(pitchBendClipPatternStep(16, 16, 0, 16), 0, 'clip start is pattern step zero');
    assert.equal(pitchBendClipPatternStep(20, 16, 0, 16), 4);
    assert.equal(pitchBendClipPatternStep(36, 16, 0, 16), 4, 'second loop pass folds identically');
    assert.equal(pitchBendClipPatternStep(16, 16, 2, 16), 2, 'offset trim shifts the pattern position');
    assert.equal(pitchBendClipPatternStep(15, 16, 2, 16), 1, 'pre-start with offset wraps into the loop');
    assert.equal(pitchBendClipPatternStep(16.5, 16, 0, 16), 0.5, 'fractional positions keep their fraction');
    assert.equal(pitchBendClipPatternStep(16, 16, 0, 0), 0, 'no playable loop folds to step zero');
    assert.equal(pitchBendClipPatternStep(Number.NaN, 16, 0, 16), 0);
  });

  it('pitchBendEventsInStepWindow is half-open: (from, from + window]', () => {
    const events: PitchBendLaneEvent[] = [
      { step: 1, value: 0.1 }, { step: 1.5, value: 0.2 }, { step: 2, value: 0.3 }, { step: 2.5, value: 0.4 },
    ];
    assert.deepEqual(pitchBendEventsInStepWindow(events, 1).map(e => e.value), [0.2, 0.3]);
    assert.deepEqual(pitchBendEventsInStepWindow(events, 0).map(e => e.value), [0.1]);
    assert.deepEqual(pitchBendEventsInStepWindow(events, 2).map(e => e.value), [0.4]);
    assert.deepEqual(pitchBendEventsInStepWindow(undefined, 0), []);
    assert.deepEqual(pitchBendEventsInStepWindow(events, Number.NaN), []);
  });

  it('pitchBendLaneChangesInWindow recurses the lane and loop wraps over absolute song steps', () => {
    const lane = [{ step: 0, value: 0.25 }, { step: 4, value: -0.5 }];
    // loop 16, offset 0.5: the wrap (pattern step 0) lands at global 15.5,
    // the step-4 event repeats at 19.5.
    assert.deepEqual(pitchBendLaneChangesInWindow(lane, 16, 0, 0.5, 15, 16), [
      { globalStep: 15.5, value: 0.25 },
    ]);
    assert.deepEqual(pitchBendLaneChangesInWindow(lane, 16, 0, 0.5, 19, 20), [
      { globalStep: 19.5, value: -0.5 },
    ]);
    assert.deepEqual(pitchBendLaneChangesInWindow(lane, 16, 0, 0.5, 3, 4), [
      { globalStep: 3.5, value: -0.5 },
    ]);
    assert.deepEqual(pitchBendLaneChangesInWindow(lane, 16, 0, 0.5, 16, 17), []);
    // invalid loop -> no enumerated changes (boundary folding still applies)
    assert.deepEqual(pitchBendLaneChangesInWindow(lane, 0, 0, 0.5, 15, 16), []);
    // invalid event values filtered; out-of-loop steps never fire
    const dirty = [
      { step: 2, value: Number.NaN },
      { step: 2.5, value: 0.75 },
      { step: 20, value: 0.9 },
    ];
    assert.deepEqual(pitchBendLaneChangesInWindow(dirty, 16, 0, 0, 2, 3), [
      { globalStep: 2.5, value: 0.75 },
    ]);
    // a step-0 event coincides with the wrap inside the window — one change
    assert.deepEqual(pitchBendLaneChangesInWindow([{ step: 0, value: 0.5 }], 16, 0, 0.5, 15, 16), [
      { globalStep: 15.5, value: 0.5 },
    ]);
    // boundary positions belong to the caller's segment evaluation, never duplicated here
    assert.deepEqual(pitchBendLaneChangesInWindow([{ step: 0, value: 0.5 }], 16, 0, 0, 16, 17), []);
  });
});

// ---------------------------------------------------------------------------
// Engine scheduling (live transport dispatch + offline render)
// ---------------------------------------------------------------------------

type EngineInternals = Record<string, any>;
const engine = audioEngine as unknown as EngineInternals;
const REAL_APPLY_BEND = (audioEngine as unknown as EngineInternals).applyVoicePitchBend;

const fakeTransport = {
  setBpm: () => undefined,
  setMode: () => undefined,
  setPatternLoopSteps: () => undefined,
  setTimeSignature: () => undefined,
  setSongEndSteps: () => undefined,
  setCallbacks: () => undefined,
  start: () => undefined,
  stop: () => undefined,
  pause: () => undefined,
  seek: () => undefined,
  getState: () => ({
    bpm: 120, beatsPerBar: 4, stepsPerBeat: 4, mode: 'pat' as const,
    playing: false, positionSeconds: 0, step: 0, bar: 1,
  }),
};

class FakeNode {
  gain = { value: 1, setValueAtTime: () => undefined, setTargetAtTime: () => undefined, cancelScheduledValues: () => undefined };
  connect(): void {}
  disconnect(): void {}
}

class FakeOfflineAudioContext {
  readonly destination = new FakeNode();
  readonly sampleRate: number;
  constructor(_channels: number, _length: number, sampleRate: number) { this.sampleRate = sampleRate; }
  createGain(): FakeNode { return new FakeNode(); }
  createAnalyser(): FakeNode & { fftSize: number; smoothingTimeConstant: number } {
    return Object.assign(new FakeNode(), { fftSize: 0, smoothingTimeConstant: 0 });
  }
  async startRendering(): Promise<AudioBuffer> { return { sampleRate: this.sampleRate } as AudioBuffer; }
}

interface PlayCall {
  channelId: string; pitch: number; noteStart: number; time: number;
  origin: unknown; initialBend: unknown;
}
interface BendCall { channelId: string; value: number; time: number }

const SAVED_KEYS = [
  'ctx', 'transport', 'activeVoices', 'activeVoiceOrigins', 'pitchBendLastAppliedByChannel',
  'isPlaying', 'bpm', 'metronome', 'currentStep', 'currentBar', 'activeChannels', 'activeClips',
  'activeMixerTracks', 'playbackProjectChannels', 'playbackProjectMixerTracks', 'activePlayMode',
  'activePatternId', 'activePatternLengthSteps', 'activePatterns', 'playbackGeneration',
  'playNote', 'applyVoicePitchBend', 'playlistLaneMutes', 'inaudibleTakeClipIds',
];
const saved: Record<string, unknown> = {};
let playCalls: PlayCall[] = [];
let bendCalls: BendCall[] = [];
const realWindow = (globalThis as any).window;
const realOfflineAudioContext = (globalThis as any).OfflineAudioContext;

beforeEach(() => {
  playCalls = [];
  bendCalls = [];
  for (const key of SAVED_KEYS) saved[key] = engine[key];
  engine.ctx = { state: 'running', currentTime: 0 };
  engine.transport = fakeTransport;
  engine.activeVoices = new Map();
  engine.activeVoiceOrigins = new Map();
  engine.pitchBendLastAppliedByChannel = new Map();
  engine.isPlaying = false;
  engine.bpm = 120;
  engine.metronome = false;
  engine.playNote = (
    channel: Channel, note: Note, time?: number, _bpm?: number, _midi?: number,
    origin?: unknown, initialPitchBend?: unknown,
  ) => {
    playCalls.push({
      channelId: channel.id, pitch: note.pitch, noteStart: note.start,
      time: time ?? -1, origin, initialBend: initialPitchBend,
    });
  };
  engine.applyVoicePitchBend = (channelId: string, value: number, time?: number) => {
    bendCalls.push({ channelId, value, time: time ?? -1 });
    return 0;
  };
});

afterEach(() => {
  for (const key of SAVED_KEYS) engine[key] = saved[key];
  engine.applyVoicePitchBend = REAL_APPLY_BEND;
  (globalThis as any).window = realWindow;
  (globalThis as any).OfflineAudioContext = realOfflineAudioContext;
});

const makeChannel = (over: Partial<Channel>): Channel => {
  const base = createDefaultProjectState().channels[0];
  return {
    ...structuredClone(base),
    id: 'ch-1',
    instrumentType: 'minisynth',
    steps: new Array(16).fill(false),
    notes: [],
    mute: false,
    solo: false,
    ...over,
  };
};

const patternClip = (over: Partial<PlaylistClip>): PlaylistClip => ({
  id: 'clip', trackIndex: 0, startBar: 0, lengthBars: 1, type: 'pattern',
  channelId: 'ch-1', color: '#ff6e00', name: 'clip', ...over,
});

const storedPattern = (id: string, notes: Note[], lane: PitchBendLaneEvent[]): Pattern => ({
  id, name: id, color: '#00bcd4', lengthSteps: 16,
  channelContent: [{
    channelId: 'ch-1', steps: new Array(16).fill(false), notes, pitchBendEvents: lane,
  }],
});

const startTake = (opts: {
  channels: Channel[]; clips?: PlaylistClip[]; mode: 'pat' | 'song';
  patterns?: Pattern[]; playlistTracks?: PlaylistTrack[];
}) => {
  engine.play(
    structuredClone(opts.channels),
    structuredClone(opts.clips ?? []),
    opts.mode,
    'pat-1',
    [],
    16,
    opts.playlistTracks,
    opts.patterns,
  );
  playCalls = [];
  bendCalls = [];
};

/** Dispatch one transport step through the production `triggerCurrentStep`. */
const drive = (bar: number, step: number) => {
  engine.currentBar = bar;
  engine.currentStep = step;
  const globalStep = (bar - 1) * 16 + step;
  engine.triggerCurrentStep(globalStep * STEP_SECONDS);
};

/** Dispatch one step at an explicit audio time (loop wraps, re-dispatch). */
const driveAt = (bar: number, step: number, time: number) => {
  engine.currentBar = bar;
  engine.currentStep = step;
  engine.triggerCurrentStep(time);
};

const bendSummary = () => bendCalls.map(b => `${b.channelId}:${b.value}@${b.time}`);

describe('pitch-bend S3 Pattern Mode scheduling', () => {
  it('applies step-hold values, schedules fractional events in-window, and starts notes at their onset bend', () => {
    const lane: PitchBendLaneEvent[] = [
      { step: 0, value: 0.5 }, { step: 2, value: -0.5 }, { step: 2.5, value: 1 }, { step: 4, value: 0 },
    ];
    const channel = makeChannel({
      pitchBendEvents: lane,
      steps: new Array(16).fill(true),
      notes: [{ id: 'frac', pitch: 70, start: 2.75, duration: 1, velocity: 0.9 }],
    });
    startTake({ channels: [channel], mode: 'pat' });

    for (let step = 0; step <= 4; step++) drive(1, step);

    // Boundary retunes only on change (0.5 holds steps 0-1, 1 holds step 3);
    // the fractional event at 2.5 is scheduled mid-step at its exact time.
    assert.deepEqual(bendSummary(), [
      'ch-1:0.5@0',
      'ch-1:-0.5@0.25',
      `ch-1:1@${2 * STEP_SECONDS + 0.5 * STEP_SECONDS}`,
      'ch-1:0@0.5',
    ]);
    const cellBends = playCalls.filter(c => c.pitch === 60).map(c => c.initialBend);
    assert.deepEqual(cellBends, [0.5, 0.5, -0.5, 1, 0], 'step cells start at the lane value of their step');
    const frac = playCalls.find(c => c.pitch === 70);
    assert.equal(frac?.noteStart, 2.75);
    assert.equal(frac?.initialBend, 1, 'fractional onset starts at the post-event lane value');
    assert.ok(playCalls.every(c => c.origin === 'pattern'), 'every dispatched voice is pattern-origin');
  });

  it('a channel with no lane dispatches centre and never schedules a bend', () => {
    const channel = makeChannel({ steps: new Array(16).fill(true) });
    startTake({ channels: [channel], mode: 'pat' });
    drive(1, 0);
    drive(1, 1);
    // One centre application on the first step (the delta gate then holds); a
    // fresh voice defaults to centre, so no initial bend is passed at all.
    assert.deepEqual(bendSummary(), ['ch-1:0@0']);
    assert.ok(playCalls.every(c => c.initialBend === undefined));
  });

  it('loop wrap evaluates step zero, and a transport boundary clears the cache for mid-song entry', () => {
    const lane: PitchBendLaneEvent[] = [{ step: 0, value: 0.5 }, { step: 2, value: -0.5 }, { step: 2.5, value: 1 }];
    const channel = makeChannel({ pitchBendEvents: lane });
    startTake({ channels: [channel], mode: 'pat' });

    drive(1, 3);
    assert.deepEqual(bendSummary(), [`ch-1:1@${3 * STEP_SECONDS}`], 'entering mid-pattern evaluates that step, not step zero');

    // Wrap: step 0 of the next pass sounds one pattern length (16 steps) later.
    driveAt(1, 0, 16 * STEP_SECONDS);
    assert.deepEqual(bendSummary().at(-1), `ch-1:0.5@${16 * STEP_SECONDS}`, 'loop wrap evaluates the controller value at step zero');

    driveAt(1, 2, 18 * STEP_SECONDS);
    assert.deepEqual(bendSummary().slice(-2), [
      `ch-1:-0.5@${18 * STEP_SECONDS}`,
      `ch-1:1@${18 * STEP_SECONDS + 0.5 * STEP_SECONDS}`,
    ]);

    // Every seek/start/stop funnels through stopActivePlaybackAudio, which
    // clears the last-applied cache: re-dispatching the same value afterwards
    // must schedule it again rather than trusting the pre-boundary state.
    (engine as unknown as { stopActivePlaybackAudio: (keepNative?: boolean) => void })
      .stopActivePlaybackAudio(true);
    assert.equal(engine.pitchBendLastAppliedByChannel.size, 0);
    driveAt(1, 2, 18 * STEP_SECONDS);
    assert.deepEqual(bendSummary().slice(-2), [
      `ch-1:-0.5@${18 * STEP_SECONDS}`,
      `ch-1:1@${18 * STEP_SECONDS + 0.5 * STEP_SECONDS}`,
    ], 'after a boundary the same step re-evaluates and re-applies');
  });

  it('only pattern-origin voices are bent — preview/live/arp/fallback/untagged and other channels are untouched', () => {
    const lane: PitchBendLaneEvent[] = [{ step: 0, value: 0.9 }];
    const channel = makeChannel({ pitchBendEvents: lane });
    const other = makeChannel({ id: 'ch-2' });
    startTake({ channels: [channel, other], mode: 'pat' });
    engine.applyVoicePitchBend = REAL_APPLY_BEND;

    const hits: Record<string, Array<[number, number]>> = {};
    const voice = (key: string) => ({
      setPitchBend: (value: number, time?: number) => {
        (hits[key] ??= []).push([value, time ?? -1]);
      },
    });
    const seed = (voiceId: string, origin?: string) => {
      engine.activeVoices.set(voiceId, voice(voiceId));
      if (origin) engine.activeVoiceOrigins.set(voiceId, origin);
    };
    seed('ch-1-60-pattern', 'pattern');
    seed('ch-1-61-preview', 'preview');
    seed('ch-1-62-live', 'live-input');
    seed('ch-1-63-arp', 'arp');
    seed('ch-1-64-fallback', 'fallback');
    seed('ch-1-65-untagged');
    seed('ch-2-60-pattern', 'pattern');

    drive(1, 0);

    assert.deepEqual(hits['ch-1-60-pattern'], [[0.9, 0]], 'the pattern voice is retuned at the step time');
    for (const key of ['ch-1-61-preview', 'ch-1-62-live', 'ch-1-63-arp', 'ch-1-64-fallback', 'ch-1-65-untagged']) {
      assert.equal(hits[key], undefined, `${key} must not be bent by the pattern controller`);
    }
    assert.deepEqual(
      hits['ch-2-60-pattern'], [[0, 0]],
      'the other channel\'s pattern voice receives only its own channel\'s centre value, never ch-1\'s 0.9',
    );
  });
});

describe('pitch-bend S3 Song Mode scheduling', () => {
  const note = (id: string, pitch: number, start = 0): Note => ({ id, pitch, start, duration: 1, velocity: 0.9 });

  it('greatest startBar controls, subordinate clips still trigger, fallback follows clip ends, then centre', () => {
    const laneA: PitchBendLaneEvent[] = [{ step: 0, value: 0.8 }];
    const laneB: PitchBendLaneEvent[] = [{ step: 0, value: -0.8 }, { step: 8, value: 0.4 }];
    const laneC: PitchBendLaneEvent[] = [{ step: 0, value: 0.2 }];
    const channel = makeChannel({ pitchBendEvents: laneA, notes: [note('a', 60)] });
    const patterns: Pattern[] = [
      { id: 'pat-1', name: 'A', color: '#f00', lengthSteps: 16 },
      storedPattern('pat-2', [note('b', 72)], laneB),
      storedPattern('pat-3', [note('c', 65)], laneC),
    ];
    // Input order: long subordinate C, then A (bars 0-2), then B (bars 1-3).
    const clips: PlaylistClip[] = [
      patternClip({ id: 'clip-c', startBar: 0, lengthBars: 4, patternId: 'pat-3' }),
      patternClip({ id: 'clip-a', startBar: 0, lengthBars: 2, patternId: 'pat-1' }),
      patternClip({ id: 'clip-b', startBar: 1, lengthBars: 2, patternId: 'pat-2' }),
    ];
    startTake({ channels: [channel], clips, mode: 'song', patterns });

    drive(1, 0);
    assert.deepEqual(
      playCalls.map(c => [c.pitch, c.initialBend]),
      [[65, 0.8], [60, 0.8]],
      'bar 1: A controls (later index on the startBar tie); subordinate C still triggers at the controlling value',
    );

    drive(2, 0);
    assert.deepEqual(
      playCalls.slice(-3).map(c => [c.pitch, c.initialBend]),
      [[65, -0.8], [60, -0.8], [72, -0.8]],
      'bar 2: B (greatest startBar) controls every clip\'s notes on the channel',
    );

    drive(2, 8);
    assert.equal(bendSummary().at(-1), `ch-1:0.4@${24 * STEP_SECONDS}`, 'B lane event at pattern step 8 applies mid-clip');

    drive(3, 0);
    assert.deepEqual(
      playCalls.slice(-2).map(c => [c.pitch, c.initialBend]),
      [[65, -0.8], [72, -0.8]],
      'bar 3: A has ended (its notes stop) and B, folded to pattern step 0, still controls',
    );

    drive(4, 0);
    assert.deepEqual(
      playCalls.slice(-1).map(c => [c.pitch, c.initialBend]),
      [[65, 0.2]],
      'bar 4: B ended, control falls back to the next eligible controller C',
    );

    drive(5, 0);
    assert.deepEqual(bendSummary(), [
      'ch-1:0.8@0',
      'ch-1:-0.8@2',
      `ch-1:0.4@${24 * STEP_SECONDS}`,
      'ch-1:-0.8@4',
      'ch-1:0.2@6',
      'ch-1:0@8',
    ], 'when the last controller ends the channel returns to centre exactly once');
  });

  it('ties on startBar go to the later input-array index, including fractional onsets', () => {
    const laneA: PitchBendLaneEvent[] = [{ step: 0, value: 0.25 }];
    const laneB: PitchBendLaneEvent[] = [{ step: 0, value: -0.25 }, { step: 0.5, value: 0.75 }];
    const channel = makeChannel({ pitchBendEvents: laneA, notes: [note('a', 60)] });
    const patterns: Pattern[] = [
      { id: 'pat-1', name: 'A', color: '#f00', lengthSteps: 16 },
      storedPattern('pat-2', [note('b', 73, 0.5)], laneB),
    ];
    const clips: PlaylistClip[] = [
      patternClip({ id: 'clip-a', startBar: 0, lengthBars: 1, patternId: 'pat-1' }),
      patternClip({ id: 'clip-b', startBar: 0, lengthBars: 1, patternId: 'pat-2' }),
    ];
    startTake({ channels: [channel], clips, mode: 'song', patterns });

    drive(1, 0);
    assert.deepEqual(bendSummary(), [
      'ch-1:-0.25@0',
      `ch-1:0.75@${0.5 * STEP_SECONDS}`,
    ], 'later-index clip controls from step 0; its fractional event is scheduled mid-step');
    assert.deepEqual(
      playCalls.map(c => [c.pitch, c.initialBend]),
      [[60, -0.25], [73, 0.75]],
      'A starts at the boundary controlling value; B fractional onset starts at the post-event value',
    );
  });

  it('full-pattern clips participate in controller resolution like regular clips', () => {
    const laneA: PitchBendLaneEvent[] = [{ step: 0, value: 0.8 }];
    const laneB: PitchBendLaneEvent[] = [{ step: 0, value: -0.8 }];
    const channel = makeChannel({ pitchBendEvents: laneA, notes: [note('a', 60, 4)] });
    const patterns: Pattern[] = [
      { id: 'pat-1', name: 'A', color: '#f00', lengthSteps: 16 },
      storedPattern('pat-2', [note('b', 72, 4)], laneB),
    ];
    const clips: PlaylistClip[] = [
      patternClip({ id: 'clip-a', startBar: 0, lengthBars: 1, patternId: 'pat-1' }),
      patternClip({ id: 'clip-full', startBar: 0, lengthBars: 1, patternId: 'pat-2', patternScope: 'all', channelId: undefined }),
    ];
    startTake({ channels: [channel], clips, mode: 'song', patterns });

    drive(1, 4);
    assert.deepEqual(
      playCalls.map(c => [c.pitch, c.initialBend]),
      [[60, -0.8], [72, -0.8]],
      'the later full-pattern clip controls; both clips\' notes start at its value',
    );
    assert.deepEqual(bendSummary(), [`ch-1:-0.8@${4 * STEP_SECONDS}`]);
  });

  it('muted clips, muted lanes and inactive takes are ineligible controllers; a muted channel is never bent', () => {
    const laneA: PitchBendLaneEvent[] = [{ step: 0, value: 0.8 }];
    const laneB: PitchBendLaneEvent[] = [{ step: 0, value: -0.8 }];
    const build = (clipBOver: Partial<PlaylistClip>, tracks?: PlaylistTrack[]) => {
      const channel = makeChannel({ pitchBendEvents: laneA, notes: [note('a', 60)] });
      const patterns: Pattern[] = [
        { id: 'pat-1', name: 'A', color: '#f00', lengthSteps: 16 },
        storedPattern('pat-2', [note('b', 72)], laneB),
      ];
      const clips: PlaylistClip[] = [
        patternClip({ id: 'clip-a', startBar: 0, lengthBars: 1, patternId: 'pat-1' }),
        patternClip({ id: 'clip-b', startBar: 0, lengthBars: 1, patternId: 'pat-2', trackIndex: 1, ...clipBOver }),
      ];
      startTake({ channels: [channel], clips, mode: 'song', patterns, playlistTracks: tracks });
    };

    build({ mute: true });
    drive(1, 0);
    assert.deepEqual(bendSummary(), ['ch-1:0.8@0'], 'muted later clip cannot control');
    assert.deepEqual(playCalls.map(c => c.pitch), [60], 'muted clip notes do not trigger');

    const laneTrack = (index: number, mute: boolean): PlaylistTrack => ({
      id: index, name: `lane-${index}`, color: '#000', volume: 1, pan: 0, mute, solo: false,
    });
    build({}, [laneTrack(0, false), laneTrack(1, true)]);
    drive(1, 0);
    assert.deepEqual(bendSummary(), ['ch-1:0.8@0'], 'lane-muted later clip cannot control');
    assert.deepEqual(playCalls.map(c => c.pitch), [60], 'lane-muted clip notes do not trigger');

    build({});
    // `isClipTakeInactive` only consults the inaudible set for clips that
    // belong to a take group; mirror that engine state for clip-b.
    engine.activeClips.find((c: PlaylistClip) => c.id === 'clip-b').takeGroupId = 'take-1';
    engine.inaudibleTakeClipIds = new Set(['clip-b']);
    drive(1, 0);
    assert.deepEqual(bendSummary(), ['ch-1:0.8@0'], 'inactive-take clip cannot control the lane');

    const mutedChannel = makeChannel({ pitchBendEvents: laneA, notes: [note('a', 60)], mute: true });
    const patterns: Pattern[] = [{ id: 'pat-1', name: 'A', color: '#f00', lengthSteps: 16 }];
    startTake({
      channels: [mutedChannel],
      clips: [patternClip({ id: 'clip-a', startBar: 0, lengthBars: 1, patternId: 'pat-1' })],
      mode: 'song',
      patterns,
    });
    drive(1, 0);
    assert.deepEqual(bendSummary(), [], 'a channel that is not audible in the take is never bend-dispatched');
    assert.deepEqual(playCalls, []);
  });

  it('entering the song mid-clip evaluates the controller at that position (seek)', () => {
    const laneA: PitchBendLaneEvent[] = [{ step: 0, value: 0.8 }];
    const laneB: PitchBendLaneEvent[] = [{ step: 0, value: -0.8 }, { step: 8, value: 0.4 }];
    const channel = makeChannel({ pitchBendEvents: laneA, notes: [note('a', 60)] });
    const patterns: Pattern[] = [
      { id: 'pat-1', name: 'A', color: '#f00', lengthSteps: 16 },
      storedPattern('pat-2', [note('b', 72)], laneB),
    ];
    const clips: PlaylistClip[] = [
      patternClip({ id: 'clip-a', startBar: 0, lengthBars: 3, patternId: 'pat-1' }),
      patternClip({ id: 'clip-b', startBar: 1, lengthBars: 2, patternId: 'pat-2' }),
    ];
    startTake({ channels: [channel], clips, mode: 'song', patterns });

    // First dispatched step is bar 2 step 8 (global 24): B already controls
    // and its lane has already moved at pattern step 8.
    drive(2, 8);
    assert.deepEqual(bendSummary(), [`ch-1:0.4@${24 * STEP_SECONDS}`]);
  });

  it('a full-pattern clip starting fractionally mid-step controls only from its actual start (7/8)', () => {
    const prevMeter = engine.meter;
    engine.meter = [7, 8]; // 14 steps per bar: a 0.25-bar start is step 3.5
    try {
      const laneA: PitchBendLaneEvent[] = [{ step: 0, value: 0.8 }];
      const laneB: PitchBendLaneEvent[] = [{ step: 0, value: -0.8 }];
      const channel = makeChannel({
        pitchBendEvents: laneA,
        notes: [
          { id: 'sustained', pitch: 60, start: 0, duration: 8, velocity: 0.9 },
          note('b', 62, 3),
        ],
      });
      const patterns: Pattern[] = [
        { id: 'pat-1', name: 'A', color: '#f00', lengthSteps: 16 },
        storedPattern('pat-2', [note('f', 72)], laneB),
      ];
      const clips: PlaylistClip[] = [
        patternClip({ id: 'clip-a', startBar: 0, lengthBars: 2, patternId: 'pat-1' }),
        patternClip({
          id: 'clip-full', startBar: 0.25, lengthBars: 1, patternId: 'pat-2',
          patternScope: 'all', channelId: undefined,
        }),
      ];
      startTake({ channels: [channel], clips, mode: 'song', patterns });

      driveAt(1, 0, 0);
      driveAt(1, 1, STEP_SECONDS);
      driveAt(1, 2, 2 * STEP_SECONDS);
      driveAt(1, 3, 3 * STEP_SECONDS);
      assert.deepEqual(bendSummary(), [
        'ch-1:0.8@0',
        `ch-1:-0.8@${3.5 * STEP_SECONDS}`,
      ], 'the previous controller holds until the fractional start; the new controller lands at step 3.5, not at the step boundary');
      assert.deepEqual(
        playCalls.map(c => [c.pitch, c.initialBend]),
        [[60, 0.8], [62, 0.8], [72, -0.8]],
        'the sustained voice keeps the old value until 3.5; the full-pattern note at its actual start takes the new one',
      );
    } finally {
      engine.meter = prevMeter;
    }
  });

  it('a controller ending fractionally inside a step falls back at its actual end', () => {
    const laneA: PitchBendLaneEvent[] = [{ step: 0, value: 0.8 }];
    const laneB: PitchBendLaneEvent[] = [{ step: 0, value: -0.8 }, { step: 13, value: 0.4 }];
    const channel = makeChannel({ pitchBendEvents: laneA, notes: [note('late', 64, 12.75)] });
    const patterns: Pattern[] = [
      { id: 'pat-1', name: 'A', color: '#f00', lengthSteps: 16 },
      storedPattern('pat-2', [note('b', 72, 12)], laneB),
    ];
    const clips: PlaylistClip[] = [
      patternClip({ id: 'clip-a', startBar: 0, lengthBars: 2, patternId: 'pat-1' }),
      // 0.78125 bars == 12.5 steps in 4/4: B ends mid-step, not at a boundary.
      patternClip({ id: 'clip-b', startBar: 0, lengthBars: 0.78125, patternId: 'pat-2' }),
    ];
    startTake({ channels: [channel], clips, mode: 'song', patterns });

    drive(1, 0);
    drive(1, 12);
    drive(1, 13);
    assert.deepEqual(bendSummary(), [
      'ch-1:-0.8@0',
      `ch-1:0.8@${12.5 * STEP_SECONDS}`,
    ], 'fallback to the next eligible controller happens at the actual fractional end; B\u2019s step-13 lane event never fires');
    assert.deepEqual(
      playCalls.filter(c => c.pitch === 72).map(c => [c.pitch, c.initialBend]),
      [[72, -0.8]],
      'B still triggers before its end at its own value, and never after',
    );
    assert.deepEqual(
      playCalls.filter(c => c.pitch === 64).map(c => [c.pitch, c.initialBend]),
      [[64, 0.8]],
      'a fractional onset after the end starts at the fallback controller value',
    );
  });

  it('a fractional source-loop offset wraps the lane mid-step at the exact wrap time', () => {
    const lane: PitchBendLaneEvent[] = [{ step: 0, value: 0.25 }, { step: 4, value: -0.5 }];
    const patterns: Pattern[] = [
      { id: 'pat-1', name: 'A', color: '#f00', lengthSteps: 16 },
      storedPattern('pat-2', [note('w', 60, 0.5)], lane),
    ];
    const channel = makeChannel({ notes: [] });
    const clips: PlaylistClip[] = [
      patternClip({ id: 'clip-w', startBar: 0, lengthBars: 2, patternId: 'pat-2', offsetSteps: 0.5 }),
    ];
    startTake({ channels: [channel], clips, mode: 'song', patterns });

    drive(1, 0);
    drive(1, 3);
    drive(1, 15);
    drive(1, 19);
    assert.deepEqual(bendSummary(), [
      'ch-1:0.25@0',
      `ch-1:-0.5@${3.5 * STEP_SECONDS}`,
      `ch-1:0.25@${15.5 * STEP_SECONDS}`,
      `ch-1:-0.5@${19.5 * STEP_SECONDS}`,
    ], 'lane events and the loop wrap land half a step after their pattern positions, exactly once each');
    assert.deepEqual(
      playCalls.map(c => [c.pitch, c.initialBend]),
      [[60, 0.25]],
      'the offset note sounds once, at the held value for its pattern position',
    );
  });
});

describe('pitch-bend S3 offline render shares the live controller evaluation', () => {
  it('a song render starts notes at the same controlling values as the live take', async () => {
    const laneA: PitchBendLaneEvent[] = [{ step: 0, value: 0.8 }];
    const laneB: PitchBendLaneEvent[] = [{ step: 0, value: -0.8 }];
    const channel = makeChannel({ pitchBendEvents: laneA, notes: [noteAt(60)] });
    const patterns: Pattern[] = [
      { id: 'pat-1', name: 'A', color: '#f00', lengthSteps: 16 },
      storedPattern('pat-2', [noteAt(72)], laneB),
    ];
    const clips: PlaylistClip[] = [
      patternClip({ id: 'clip-a', startBar: 0, lengthBars: 1, patternId: 'pat-1' }),
      patternClip({ id: 'clip-b', startBar: 1, lengthBars: 1, patternId: 'pat-2' }),
    ];
    const masterTrack = {
      id: 0, name: 'Master', color: '#fff', volume: 1, pan: 0, mute: false, solo: false,
      stereoWidth: 1, peakL: 0, peakR: 0, fxSlots: [],
    } as unknown as MixerTrack;

    (globalThis as any).OfflineAudioContext = FakeOfflineAudioContext;
    engine.ctx = null;
    engine.updateMixerTrack = () => undefined;
    await engine.renderTimelineOffline(
      [channel], clips, [masterTrack], 120, 2, 44100, false, 'song',
      undefined, undefined, undefined, undefined, patterns,
    );

    assert.deepEqual(
      playCalls.map(c => [c.pitch, c.initialBend]),
      [[60, 0.8], [72, -0.8]],
      'offline notes start at the controlling lane values, bar by bar',
    );
    assert.deepEqual(
      bendCalls.map(b => b.value),
      [0.8, -0.8],
      'offline sounding voices are retuned by the same controller sequence',
    );
  });

  it('offline render applies a fractional full-pattern start at the same step (7/8)', async () => {
    const prevMeter = engine.meter;
    engine.meter = [7, 8]; // 14 steps per bar: a 0.25-bar start is step 3.5
    try {
      const laneA: PitchBendLaneEvent[] = [{ step: 0, value: 0.8 }];
      const laneB: PitchBendLaneEvent[] = [{ step: 0, value: -0.8 }];
      const channel = makeChannel({
        pitchBendEvents: laneA,
        notes: [
          { id: 'sustained', pitch: 60, start: 0, duration: 8, velocity: 0.9 },
          { id: 'b', pitch: 62, start: 3, duration: 1, velocity: 0.9 },
        ],
      });
      const patterns: Pattern[] = [
        { id: 'pat-1', name: 'A', color: '#f00', lengthSteps: 16 },
        storedPattern('pat-2', [{ id: 'f', pitch: 72, start: 0, duration: 1, velocity: 0.9 }], laneB),
      ];
      const clips: PlaylistClip[] = [
        patternClip({ id: 'clip-a', startBar: 0, lengthBars: 2, patternId: 'pat-1' }),
        patternClip({
          id: 'clip-full', startBar: 0.25, lengthBars: 1, patternId: 'pat-2',
          patternScope: 'all', channelId: undefined,
        }),
      ];
      const masterTrack = {
        id: 0, name: 'Master', color: '#fff', volume: 1, pan: 0, mute: false, solo: false,
        stereoWidth: 1, peakL: 0, peakR: 0, fxSlots: [],
      } as unknown as MixerTrack;

      (globalThis as any).OfflineAudioContext = FakeOfflineAudioContext;
      engine.ctx = null;
      engine.updateMixerTrack = () => undefined;
      await engine.renderTimelineOffline(
        [channel], clips, [masterTrack], 120, 2, 44100, false, 'song',
        undefined, undefined, undefined, undefined, patterns,
      );

      assert.deepEqual(
        playCalls.map(c => [c.pitch, c.initialBend]),
        [[60, 0.8], [62, 0.8], [72, -0.8]],
        'offline notes take the same onset bends as the live take, fractional start included',
      );
      assert.deepEqual(
        bendCalls.map(b => b.value),
        [0.8, -0.8, 0.8, 0],
        'offline voices switch at the fractional start, fall back at the full-pattern clip\u2019s actual end (17.5), and centre past the song end (the render\u2019s 4 s minimum pads beyond bar 2 in 7/8)',
      );
      assert.equal(
        bendCalls[1].time - bendCalls[0].time, 3.5 * STEP_SECONDS,
        'the offline controller switch lands at step 3.5 exactly, as live (both times share the render lead-in offset)',
      );
      const fullNote = playCalls.find(c => c.pitch === 72);
      const step3Note = playCalls.find(c => c.pitch === 62);
      assert.ok(fullNote && step3Note, 'both parity notes rendered');
      assert.equal(
        fullNote.time - step3Note.time, 0.5 * STEP_SECONDS,
        'the full-pattern note sounds half a step after the step-3 note, as live',
      );
    } finally {
      engine.meter = prevMeter;
    }
  });

  it('offline render schedules fractional-offset loop wraps identically to the live take', async () => {
    const lane: PitchBendLaneEvent[] = [{ step: 0, value: 0.25 }, { step: 4, value: -0.5 }];
    const channel = makeChannel({ notes: [] });
    const patterns: Pattern[] = [
      { id: 'pat-1', name: 'A', color: '#f00', lengthSteps: 16 },
      storedPattern('pat-2', [{ id: 'w', pitch: 60, start: 0.5, duration: 1, velocity: 0.9 }], lane),
    ];
    const clips: PlaylistClip[] = [
      patternClip({ id: 'clip-w', startBar: 0, lengthBars: 2, patternId: 'pat-2', offsetSteps: 0.5 }),
    ];
    const masterTrack = {
      id: 0, name: 'Master', color: '#fff', volume: 1, pan: 0, mute: false, solo: false,
      stereoWidth: 1, peakL: 0, peakR: 0, fxSlots: [],
    } as unknown as MixerTrack;

    (globalThis as any).OfflineAudioContext = FakeOfflineAudioContext;
    engine.ctx = null;
    engine.updateMixerTrack = () => undefined;
    await engine.renderTimelineOffline(
      [channel], clips, [masterTrack], 120, 2, 44100, false, 'song',
      undefined, undefined, undefined, undefined, patterns,
    );

    assert.deepEqual(
      playCalls.map(c => [c.pitch, c.initialBend]),
      [[60, 0.25], [60, 0.25]],
      'both offset-note passes start at the held value for their pattern position',
    );
    assert.deepEqual(
      bendCalls.map(b => b.value),
      [0.25, -0.5, 0.25, -0.5, 0.25],
      'offline voices receive the same mid-step lane-event and wrap sequence as live (final wrap at step 31.5, clip still sounding)',
    );
  });

  function noteAt(pitch: number): Note {
    return { id: `n-${pitch}`, pitch, start: 0, duration: 1, velocity: 0.9 };
  }
});
