import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { PlaylistArranger } from './PlaylistArranger';
import { DEFAULT_PROJECT } from '../audio/presets';

function renderArranger(timeSignature?: [number, number]) {
  return renderToStaticMarkup(
    React.createElement(PlaylistArranger, {
      tracks: [DEFAULT_PROJECT.playlistTracks[0]],
      clips: [],
      patterns: DEFAULT_PROJECT.patterns,
      selectedPatternId: DEFAULT_PROJECT.patterns[0]?.id,
      channels: DEFAULT_PROJECT.channels,
      onUpdateTracks: () => {},
      onUpdateClips: () => {},
      onAddTrack: () => {},
      onUpdateTotalBars: () => {},
      currentBar: 1,
      isPlaying: false,
      totalBars: 4,
      bpm: 120,
      timeSignature,
    })
  );
}

describe('PlaylistArranger snap selector & sub-bar grid UI (Phase 16A)', () => {
  it('renders the compact snap picker defaulted to Beat with all 7 options', () => {
    const markup = renderArranger();
    assert.match(markup, /id="playlist-snap-picker"/);
    assert.match(markup, /aria-label="Playlist snap grid"/);
    for (const label of ['Bar', 'Half Bar', 'Beat', 'Half Beat', 'Step', 'Triplet', 'Off']) {
      assert.ok(markup.includes(`>${label}<`), `expected snap option ${label}`);
    }
    assert.match(markup, /<option value="beat" selected="">Beat<\/option>/);
  });

  it('renders meter-matched sub-bar grid lines under the default Beat preset', () => {
    // 4 bars x 3 interior beat dividers per bar = 12 sub-grid lines in 4/4
    const markup44 = renderArranger([4, 4]);
    const count44 = (markup44.match(/data-playlist-subgrid-line/g) ?? []).length;
    assert.equal(count44, 12);

    // 4 bars x 2 interior beat dividers per bar = 8 sub-grid lines in 3/4
    const markup34 = renderArranger([3, 4]);
    const count34 = (markup34.match(/data-playlist-subgrid-line/g) ?? []).length;
    assert.equal(count34, 8);

    // 4 bars x 5 interior beat dividers per bar = 20 sub-grid lines in 6/8
    const markup68 = renderArranger([6, 8]);
    const count68 = (markup68.match(/data-playlist-subgrid-line/g) ?? []).length;
    assert.equal(count68, 20);
  });
});
