/**
 * Phase 16B Stage 1 — ProjectMetadata.playlistLoop persistence, normalization,
 * mutation boundary validation, undo/redo history, consumer registry and
 * engine resynchronization.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createDefaultProjectState, normalizeProjectState } from './projectState';
import { serializeProjectState } from './projectPersistence';
import { createHistory } from './projectHistory';
import { PROJECT_STATE_AUDIO_FIELDS } from './projectStateAudioConsumers';
import {
  InvalidPlaylistLoopError,
  getMetaUpdateLabel,
  isContinuousMetaUpdate,
  setPlaylistLoopInProjectState,
  updateProjectMetadataInProjectState,
} from './projectMutations';
import {
  resynchronizeLiveEngineFromProjectState,
  type LiveEngineResynchronizationPort,
} from './liveEngineResynchronization';
import { resolvePlaylistLoop, resolveSongLoopStepRange } from '../music/playlistLoop';
import type { PlaylistClip, ProjectState } from '../types/daw';

const baseState = (): ProjectState => createDefaultProjectState();

const loopRange = (overrides: Record<string, unknown> = {}) => ({
  enabled: true,
  startBar: 1.5,
  endBar: 5.25,
  ...overrides,
});

const roundTrip = (state: ProjectState): ProjectState =>
  normalizeProjectState(JSON.parse(serializeProjectState(state)).state);

const clip = (overrides: Partial<PlaylistClip> = {}): PlaylistClip => ({
  id: 'clip-existing',
  trackIndex: 0,
  startBar: 0,
  lengthBars: 4,
  type: 'pattern',
  color: '#ff6e00',
  name: 'Existing block',
  ...overrides,
});

describe('Phase 16B Stage 1 — playlistLoop persistence & normalization', () => {
  it('saved 0-based float-bar loop round-trips through serialize and normalize', () => {
    const state = setPlaylistLoopInProjectState(baseState(), loopRange());
    assert.deepEqual(state.meta.playlistLoop, loopRange());
    assert.deepEqual(roundTrip(state).meta.playlistLoop, loopRange());
  });

  it('disabled loop still persists so turning loop off is remembered', () => {
    const state = setPlaylistLoopInProjectState(baseState(), loopRange({ enabled: false }));
    assert.equal(state.meta.playlistLoop?.enabled, false);
    assert.deepEqual(roundTrip(state).meta.playlistLoop, loopRange({ enabled: false }));
  });

  it('legacy documents without playlistLoop omit it and resolve to off cleanly', () => {
    const legacy = JSON.parse(JSON.stringify(baseState()));
    delete legacy.meta.playlistLoop;
    const restored = normalizeProjectState(legacy);
    assert.equal(restored.meta.playlistLoop, undefined);
    assert.equal(resolvePlaylistLoop(restored.meta).enabled, false);
    assert.equal(resolveSongLoopStepRange(restored.meta, restored.meta.timeSignature), null);
  });

  it('malformed stored playlistLoop resolves to off without throwing', () => {
    for (const bad of [
      'bars 1..4',
      null,
      { enabled: true },
      { enabled: true, startBar: -1, endBar: 2 },
      { enabled: true, startBar: 4, endBar: 4 },
      { enabled: true, startBar: 5, endBar: 2 },
      { enabled: 'yes', startBar: 0, endBar: 4 },
    ]) {
      const copy = JSON.parse(JSON.stringify(baseState()));
      copy.meta.playlistLoop = bad;
      const restored = normalizeProjectState(copy);
      assert.equal(restored.meta.playlistLoop, undefined, `malformed ${JSON.stringify(bad)} must drop cleanly`);
      assert.equal(resolvePlaylistLoop(restored.meta).enabled, false);
    }
  });

  it('never touches notes, clips, patterns or timeline length', () => {
    const before = baseState();
    before.channels[0].notes = [{ id: 'n1', pitch: 60, start: 3, duration: 2, velocity: 0.8 }];
    before.playlistClips = [clip()];
    const after = setPlaylistLoopInProjectState(before, loopRange());
    assert.deepEqual(after.channels, before.channels);
    assert.deepEqual(after.playlistClips, before.playlistClips);
    assert.deepEqual(after.patterns, before.patterns);
    assert.equal(after.totalBars, before.totalBars);
  });
});

describe('Phase 16B Stage 1 — mutation boundary, history & registry', () => {
  it('rejects negative startBar, endBar <= startBar, endBar > totalBars, sub-step ranges, and malformed objects', () => {
    const state = { ...baseState(), totalBars: 8 };
    for (const bad of [
      undefined,
      null,
      '0..4',
      { enabled: true, startBar: -0.25, endBar: 4 },
      { enabled: true, startBar: 4, endBar: 4 },
      { enabled: true, startBar: 6, endBar: 2 },
      { enabled: true, startBar: 2, endBar: 9 },
      { enabled: true, startBar: 1, endBar: 1.01 }, // < 1 transport step at 4/4 (0.16 steps -> rounds to 16..16)
    ]) {
      assert.throws(
        () => setPlaylistLoopInProjectState(state, bad),
        InvalidPlaylistLoopError,
        `must reject ${JSON.stringify(bad)}`,
      );
    }
    assert.throws(
      () => updateProjectMetadataInProjectState(state, { playlistLoop: { enabled: true, startBar: 3, endBar: 1 } }),
      RangeError,
    );
  });

  it('no-op update returns the same state reference; real edits undo and redo cleanly', () => {
    const s0 = baseState();
    assert.equal(setPlaylistLoopInProjectState(s0, { enabled: false, startBar: 0, endBar: 4 }), s0);

    const s1 = setPlaylistLoopInProjectState(s0, loopRange());
    assert.equal(setPlaylistLoopInProjectState(s1, loopRange()), s1);

    let history = createHistory(s0);
    history = history.commit(s1, getMetaUpdateLabel({ playlistLoop: s1.meta.playlistLoop }));
    assert.equal(history.canUndo, true);
    assert.deepEqual(history.present.meta.playlistLoop, loopRange());

    history = history.undo();
    assert.equal(history.present.meta.playlistLoop, undefined);
    history = history.redo();
    assert.deepEqual(history.present.meta.playlistLoop, loopRange());

    assert.equal(isContinuousMetaUpdate({ playlistLoop: loopRange() }), false);
    assert.equal(getMetaUpdateLabel({ playlistLoop: loopRange() }), 'Change playlist loop range');
    assert.equal(getMetaUpdateLabel({ playlistLoop: loopRange({ enabled: false }) }), 'Turn off playlist loop');
  });

  it('registers meta.playlistLoop as consumed in PROJECT_STATE_AUDIO_FIELDS and forwards in resync', () => {
    const entry = PROJECT_STATE_AUDIO_FIELDS['meta.playlistLoop'];
    assert.ok(entry, 'meta.playlistLoop must be registered');
    assert.equal(entry.classification, 'consumed');

    const seen: unknown[] = [];
    const port: LiveEngineResynchronizationPort = {
      setBpm: () => {},
      setTimeSignature: () => {},
      setPlaylistLoop: settings => { seen.push(settings); },
      setSwing: () => {},
      setMetronome: () => {},
      setGrossBeatState: () => {},
      setMasterVolume: () => {},
      isPlaybackActive: () => true,
      synchronizePlaybackState: () => {},
      updateMixerTrack: () => {},
      updateChannel: () => {},
      getChannelPanner: () => null,
    };

    const state = setPlaylistLoopInProjectState(baseState(), loopRange());
    resynchronizeLiveEngineFromProjectState(port, state, { metronome: false });
    assert.deepEqual(seen, [loopRange()]);
  });
});
