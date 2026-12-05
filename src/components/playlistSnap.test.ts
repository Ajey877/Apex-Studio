import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_PLAYLIST_SNAP_PRESET,
  PLAYLIST_SNAP_OPTIONS,
  PLAYLIST_SNAP_PRESETS,
  resolveAutomationSnapSteps,
  resolveGridPlacementBar,
  resolveMinClipLengthBars,
  resolveSnapGridBars,
  resolveSubBarGridFractions,
} from './playlistSnap';
import {
  DEFAULT_GRID_BARS,
  MIN_UNSNAPPED_CLIP_LENGTH_BARS,
  duplicatePlaylistClip,
  movePlaylistClip,
  resizePlaylistClipLeft,
  resizePlaylistClipRight,
  snapBarPosition,
  splitPlaylistClip,
} from './playlistClipOperations';
import { resolveAudioDropStartBar } from './audioDropPlacement';
import type { TimeSignature } from '../music/musicalTime';
import type { PlaylistClip } from '../types/daw';

const sampleClip: PlaylistClip = {
  id: 'clip-snap-1',
  trackIndex: 0,
  startBar: 4,
  lengthBars: 4,
  type: 'pattern',
  patternId: 'pat-1',
  color: '#ff6e00',
  name: 'Pattern 1',
  offsetSteps: 16,
};

test('snap presets expose all 7 options with Beat as default', () => {
  assert.equal(DEFAULT_PLAYLIST_SNAP_PRESET, 'beat');
  assert.deepEqual(PLAYLIST_SNAP_PRESETS, [
    'bar',
    'half_bar',
    'beat',
    'half_beat',
    'step',
    'triplet',
    'off',
  ]);
  assert.deepEqual(
    PLAYLIST_SNAP_OPTIONS.map((option) => option.label),
    ['Bar', 'Half Bar', 'Beat', 'Half Beat', 'Step', 'Triplet', 'Off']
  );
});

test('resolveSnapGridBars resolves meter-aware bar fractions across 4/4, 3/4, 6/8, and 7/8', () => {
  // 4/4: 4 quarter pulses, 16 steps/bar
  const fourFour: TimeSignature = [4, 4];
  assert.equal(resolveSnapGridBars('bar', fourFour), 1);
  assert.equal(resolveSnapGridBars('half_bar', fourFour), 0.5);
  assert.equal(resolveSnapGridBars('beat', fourFour), DEFAULT_GRID_BARS);
  assert.equal(resolveSnapGridBars('half_beat', fourFour), 0.125);
  assert.equal(resolveSnapGridBars('step', fourFour), 0.0625);
  assert.ok(Math.abs((resolveSnapGridBars('triplet', fourFour) ?? 0) - 1 / 12) < 1e-12);
  assert.equal(resolveSnapGridBars('off', fourFour), null);

  // 3/4: 3 quarter pulses, 12 steps/bar
  const threeFour: TimeSignature = [3, 4];
  assert.equal(resolveSnapGridBars('bar', threeFour), 1);
  assert.equal(resolveSnapGridBars('half_bar', threeFour), 0.5);
  assert.ok(Math.abs((resolveSnapGridBars('beat', threeFour) ?? 0) - 1 / 3) < 1e-12);
  assert.ok(Math.abs((resolveSnapGridBars('half_beat', threeFour) ?? 0) - 1 / 6) < 1e-12);
  assert.ok(Math.abs((resolveSnapGridBars('step', threeFour) ?? 0) - 1 / 12) < 1e-12);
  assert.ok(Math.abs((resolveSnapGridBars('triplet', threeFour) ?? 0) - 1 / 9) < 1e-12);
  assert.equal(resolveSnapGridBars('off', threeFour), null);

  // 6/8: 6 eighth pulses, 12 steps/bar
  const sixEight: TimeSignature = [6, 8];
  assert.ok(Math.abs((resolveSnapGridBars('beat', sixEight) ?? 0) - 1 / 6) < 1e-12);
  assert.ok(Math.abs((resolveSnapGridBars('half_beat', sixEight) ?? 0) - 1 / 12) < 1e-12);
  assert.ok(Math.abs((resolveSnapGridBars('step', sixEight) ?? 0) - 1 / 12) < 1e-12);
  assert.ok(Math.abs((resolveSnapGridBars('triplet', sixEight) ?? 0) - 1 / 18) < 1e-12);
  assert.equal(resolveSnapGridBars('off', sixEight), null);

  // 7/8: 7 eighth pulses, 14 steps/bar
  const sevenEight: TimeSignature = [7, 8];
  assert.ok(Math.abs((resolveSnapGridBars('beat', sevenEight) ?? 0) - 1 / 7) < 1e-12);
  assert.ok(Math.abs((resolveSnapGridBars('half_beat', sevenEight) ?? 0) - 1 / 14) < 1e-12);
  assert.ok(Math.abs((resolveSnapGridBars('step', sevenEight) ?? 0) - 1 / 14) < 1e-12);
  assert.ok(Math.abs((resolveSnapGridBars('triplet', sevenEight) ?? 0) - 1 / 21) < 1e-12);
});

test('resolveGridPlacementBar uses pointer position floored to snap cell or unsnapped when Off', () => {
  assert.equal(resolveGridPlacementBar(10.04, 0.25), 10);
  assert.equal(resolveGridPlacementBar(10.5, 0.25), 10.5);
  assert.equal(resolveGridPlacementBar(10.74, 0.25), 10.5);
  assert.equal(resolveGridPlacementBar(10.75, 0.25), 10.75);
  assert.equal(resolveGridPlacementBar(10.99, 1), 10);
  assert.equal(resolveGridPlacementBar(10.637, null), 10.637);
  assert.equal(resolveGridPlacementBar(-0.5, null), 0);
  assert.throws(() => resolveGridPlacementBar(Number.NaN, 0.25), /finite/i);
  assert.throws(() => resolveGridPlacementBar(1, 0), /greater than zero/i);
});

test('resolveSubBarGridFractions hides lines for Off and Bar and returns meter-aligned dividers otherwise', () => {
  assert.deepEqual(resolveSubBarGridFractions(null), []);
  assert.deepEqual(resolveSubBarGridFractions(1), []);
  assert.deepEqual(resolveSubBarGridFractions(0.5), [0.5]);
  assert.deepEqual(resolveSubBarGridFractions(0.25), [0.25, 0.5, 0.75]);
  assert.equal(resolveSubBarGridFractions(1 / 3).length, 2);
  assert.equal(resolveSubBarGridFractions(1 / 6).length, 5);
  assert.equal(resolveSubBarGridFractions(1 / 7).length, 6);
  assert.equal(resolveSubBarGridFractions(1 / 16).length, 15);
});

test('resolveMinClipLengthBars and resolveAutomationSnapSteps handle Off and invalid numeric grid sizes', () => {
  assert.equal(resolveMinClipLengthBars(null), MIN_UNSNAPPED_CLIP_LENGTH_BARS);
  assert.equal(resolveMinClipLengthBars(0.25), 0.25);
  assert.throws(() => resolveMinClipLengthBars(0), /greater than zero/i);
  assert.throws(() => resolveMinClipLengthBars(-0.25), /greater than zero/i);

  assert.equal(resolveAutomationSnapSteps(4, 0.25), 16);
  assert.equal(resolveAutomationSnapSteps(4, 1), 4);
  assert.equal(resolveAutomationSnapSteps(4, null), undefined);
});

test('clip operations and audio drops support unsnapped (null) and meter-aware grid sizes while rejecting invalid grids', () => {
  const bounds = { totalBars: 32, maxTracks: 4 };

  // Unsnapped (`null`) preserves fine fractional positions and prevents zero-length clips
  assert.equal(snapBarPosition(3.1734, null), 3.1734);
  const movedOff = movePlaylistClip(sampleClip, 5.137, 1, null, bounds);
  assert.equal(movedOff.startBar, 5.137);
  assert.equal(movedOff.trackIndex, 1);

  const shrunkRightOff = resizePlaylistClipRight(sampleClip, 4.0001, null, undefined, bounds);
  assert.equal(shrunkRightOff.lengthBars, MIN_UNSNAPPED_CLIP_LENGTH_BARS);

  const shrunkLeftOff = resizePlaylistClipLeft(sampleClip, 7.9999, null, undefined, bounds);
  assert.equal(shrunkLeftOff.lengthBars, MIN_UNSNAPPED_CLIP_LENGTH_BARS);

  const [splitLeftOff, splitRightOff] = splitPlaylistClip(sampleClip, 5.37, null, bounds);
  assert.equal(splitLeftOff.lengthBars, 1.37);
  assert.equal(splitRightOff.startBar, 5.37);
  assert.equal(splitRightOff.lengthBars, 2.63);

  const dupOff = duplicatePlaylistClip(sampleClip, 'dup-off', 9.42, 0, null, bounds);
  assert.equal(dupOff.startBar, 9.42);

  assert.equal(resolveAudioDropStartBar(12.345, 2, { totalBars: 32, gridBars: null }), 12.345);
  assert.equal(resolveAudioDropStartBar(31.5, 2, { totalBars: 32, gridBars: null }), 30);

  // 3/4 beat snap (`1/3` bar)
  const threeFour: TimeSignature = [3, 4];
  const threeFourBeat = resolveSnapGridBars('beat', threeFour);
  const movedThreeFour = movePlaylistClip(sampleClip, 4.35, 0, threeFourBeat, bounds);
  assert.ok(Math.abs(movedThreeFour.startBar - 4.333333) < 1e-6);

  // Invalid numeric grids still throw
  assert.throws(() => snapBarPosition(1, 0), /greater than zero/i);
  assert.throws(() => snapBarPosition(1, -0.5), /greater than zero/i);
  assert.throws(() => snapBarPosition(1, Number.NaN), /greater than zero/i);
  assert.throws(() => resolveAudioDropStartBar(1, 2, { totalBars: 32, gridBars: 0 }), /greater than zero/i);
});
