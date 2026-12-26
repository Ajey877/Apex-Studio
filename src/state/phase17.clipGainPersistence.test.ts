/**
 * Phase 17 — per-audio-clip gain: persistence, operations, and history.
 *
 * Covers the document side of the feature end to end through the real
 * production boundary: `normalizeProjectState` (save/load), JSON round-trips,
 * `playlistClipOperations` (set/duplicate/split/validate), and the project
 * history stack (undo/redo). The audible proof is in
 * `src/audio/phase17.clipGain.test.ts`.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { PlaylistClip, ProjectState } from '../types/daw';
import { createDefaultProjectState, normalizeProjectState } from './projectState';
import { createHistory } from './projectHistory';
import {
  duplicatePlaylistClip,
  setPlaylistClipGainDb,
  splitPlaylistClip,
  validatePlaylistClip,
} from '../components/playlistClipOperations';
import { clipGainDbToLinear, normalizeClipGainDb } from '../audio/clipGain';

const audioClip = (overrides: Partial<PlaylistClip> = {}): PlaylistClip => ({
  id: 'clip-a',
  trackIndex: 0,
  startBar: 0,
  lengthBars: 4,
  type: 'audio',
  audioBufferId: 'buf-a',
  color: '#00e5ff',
  name: 'Audio',
  ...overrides,
});

const stateWithClips = (clips: PlaylistClip[]): ProjectState => ({
  ...createDefaultProjectState(),
  playlistClips: clips,
});

const roundTrip = (state: ProjectState): ProjectState =>
  normalizeProjectState(JSON.parse(JSON.stringify(state)) as unknown);

describe('Phase 17: clip gain persistence', () => {
  it('a legacy clip without gainDb stays absent and resolves to unity', () => {
    const normalized = roundTrip(stateWithClips([audioClip()]));
    const clip = normalized.playlistClips[0];
    assert.equal('gainDb' in clip, false, 'legacy shape must not invent the field');
    assert.equal(normalizeClipGainDb(clip.gainDb), 0);
    assert.equal(clipGainDbToLinear(clip.gainDb), 1);
  });

  it('0 dB, −6 dB and +6 dB survive serialization and normalization', () => {
    for (const gainDb of [0, -6, 6, -60, 12, 3.4]) {
      const reopened = roundTrip(stateWithClips([audioClip({ gainDb })]));
      assert.equal(reopened.playlistClips[0].gainDb, gainDb, `gainDb ${gainDb}`);
    }
  });

  it('invalid, non-finite and out-of-range values normalize safely at the boundary', () => {
    const cases: Array<[unknown, number]> = [
      [Number.NaN, 0],
      [Number.POSITIVE_INFINITY, 0],
      [Number.NEGATIVE_INFINITY, 0],
      ['loud', 0],
      [null, 0],
      [99, 12],
      [-99, -60],
      [1.26, 1.3],
      [-0.04, 0],
    ];
    for (const [raw, expected] of cases) {
      const poisoned = stateWithClips([audioClip({ gainDb: raw as number })]);
      const normalized = normalizeProjectState(poisoned);
      assert.equal(normalized.playlistClips[0].gainDb, expected, `raw: ${String(raw)}`);
    }
  });

  it('pattern and automation clips never carry gainDb into normalized state', () => {
    const pattern = audioClip({ id: 'clip-p', type: 'pattern', audioBufferId: undefined, gainDb: -6 });
    const automation = audioClip({ id: 'clip-auto', type: 'automation', audioBufferId: undefined, gainDb: 6 });
    const normalized = normalizeProjectState(stateWithClips([pattern, automation]));
    for (const clip of normalized.playlistClips) {
      assert.equal('gainDb' in clip, false, `${clip.type} clip must not retain gainDb`);
    }
  });

  it('the underlying clip fields are otherwise untouched by normalization', () => {
    const clip = audioClip({ gainDb: -6, fadeInBars: 0.25, pitchShiftSemitones: 2 });
    const reopened = roundTrip(stateWithClips([clip]));
    const out = reopened.playlistClips[0];
    assert.equal(out.gainDb, -6);
    assert.equal(out.fadeInBars, 0.25);
    assert.equal(out.pitchShiftSemitones, 2);
    assert.equal(out.audioBufferId, 'buf-a');
  });
});

describe('Phase 17: clip gain operations', () => {
  it('sets only the addressed audio clip, clamped and rounded', () => {
    const sibling = audioClip({ id: 'clip-b', name: 'Sibling' });
    const clips = [audioClip({ gainDb: -6 }), sibling];
    const updated = setPlaylistClipGainDb(clips, 'clip-a', 99);
    assert.equal(updated[0].gainDb, 12);
    assert.equal(updated[1], sibling, 'sibling clip object must be untouched');
    assert.equal(updated[1].gainDb, undefined);

    const rounded = setPlaylistClipGainDb(clips, 'clip-a', 1.26);
    assert.equal(rounded[0].gainDb, 1.3);
  });

  it('is a no-op (same array) when the normalized value is unchanged', () => {
    const clips = [audioClip({ gainDb: -6 })];
    assert.equal(setPlaylistClipGainDb(clips, 'clip-a', -6), clips);
    const legacy = [audioClip()];
    assert.equal(setPlaylistClipGainDb(legacy, 'clip-a', Number.NaN), legacy);
  });

  it('rejects pattern clips and unknown ids', () => {
    const clips = [audioClip({ id: 'clip-p', type: 'pattern', audioBufferId: undefined })];
    assert.throws(() => setPlaylistClipGainDb(clips, 'clip-p', -6), /Only audio clips/);
    assert.throws(() => setPlaylistClipGainDb(clips, 'missing', -6), /Clip not found/);
  });

  it('duplicate and split preserve the gain on every resulting clip', () => {
    const source = audioClip({ gainDb: -6.5 });
    const duplicate = duplicatePlaylistClip(source, 'clip-copy', 4);
    assert.equal(duplicate.gainDb, -6.5);

    const [left, right] = splitPlaylistClip(source, 2);
    assert.equal(left.gainDb, -6.5);
    assert.equal(right.gainDb, -6.5);
  });

  it('validation rejects out-of-range audio gains and ignores the field elsewhere', () => {
    assert.equal(validatePlaylistClip(audioClip({ gainDb: -60 })).valid, true);
    assert.equal(validatePlaylistClip(audioClip({ gainDb: 12 })).valid, true);
    assert.equal(validatePlaylistClip(audioClip({ gainDb: 12.1 })).valid, false);
    assert.equal(validatePlaylistClip(audioClip({ gainDb: -60.1 })).valid, false);
    assert.equal(validatePlaylistClip(audioClip({ gainDb: Number.NaN })).valid, false);
    // Pattern clips never read the field (and persistence strips it), so the
    // operations validator scopes the check to audio clips like the engine.
    const pattern = audioClip({ type: 'pattern', audioBufferId: undefined, gainDb: 99 });
    assert.equal(validatePlaylistClip(pattern).valid, true);
  });
});

describe('Phase 17: clip gain undo/redo', () => {
  it('undo and redo restore the exact previous gain through project history', () => {
    const initial = stateWithClips([audioClip({ gainDb: -6 })]);
    let history = createHistory(initial);
    assert.equal(history.present.playlistClips[0].gainDb, -6);

    const edited = {
      ...history.present,
      playlistClips: setPlaylistClipGainDb(history.present.playlistClips, 'clip-a', 3),
    };
    history = history.commit(edited, 'Clip gain change');
    assert.equal(history.present.playlistClips[0].gainDb, 3);
    assert.equal(history.past.length, 1);

    history = history.undo();
    assert.equal(history.present.playlistClips[0].gainDb, -6);

    history = history.redo();
    assert.equal(history.present.playlistClips[0].gainDb, 3);
  });

  it('a no-op gain edit records no history entry', () => {
    const initial = stateWithClips([audioClip({ gainDb: -6 })]);
    const history = createHistory(initial);
    const same = {
      ...history.present,
      playlistClips: setPlaylistClipGainDb(history.present.playlistClips, 'clip-a', -6),
    };
    const after = history.commit(same, 'Clip gain change');
    assert.equal(after, history, 'semantically-equal commit must be a no-op');
    assert.equal(after.canUndo, false);
  });

  it('history snapshots sanitize through normalizeProjectState and keep the gain', () => {
    const initial = stateWithClips([audioClip({ gainDb: 99 })]);
    const history = createHistory(initial);
    assert.equal(history.present.playlistClips[0].gainDb, 12, 'snapshot clamps like the persistence boundary');
  });
});
