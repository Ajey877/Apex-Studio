/**
 * Phase 17 — the clip-gain inspector control, rendered markup assertions.
 *
 * The control itself (`ClipGainControl`) is asserted directly: range, step,
 * accessible labelling, dB readout, unity indication, and the reset affordance
 * are all production JSX, so every assertion here is against real render
 * output. The audio-only visibility rule lives in the inspector block of
 * `PlaylistArranger.tsx` (`selectedClip.type === 'audio'` gating the
 * `ClipGainControl` next to Fade In/Out); that wiring is pinned by a source
 * assertion below, matching the repo's existing static-inspector test style,
 * because selection state cannot be driven in static markup.
 *
 * Keyboard behaviour is the native range-input contract (focus + arrows move
 * by `step`); the component reads `Number(event.target.value)` into the
 * single `normalizeClipGainDb` contract on change, which the persistence
 * suite proves clamps/rounds. The pointer/keyboard history-grouping
 * lifecycle is proven with real mouse/keyboard events in
 * `browser-tests/phase17ClipGainInteraction.spec.ts`; the source pins below
 * only guard the wiring shape.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { ClipGainControl } from './PlaylistArranger';

const renderControl = (gainDb?: number) =>
  renderToStaticMarkup(
    React.createElement(ClipGainControl, {
      gainDb,
      onSetGainDb: () => {},
      onInteractionStart: () => {},
      onInteractionEnd: () => {},
    }),
  );

describe('Phase 17: clip gain inspector control', () => {
  it('renders a labelled −60…+12 dB range, 0.1 dB step, at unity by default', () => {
    const markup = renderControl(undefined);
    assert.match(markup, /data-clip-gain-control/);
    assert.match(markup, /for="selected-clip-gain">Gain:/);
    assert.match(markup, /id="selected-clip-gain"/);
    assert.match(markup, /type="range"/);
    assert.match(markup, /min="-60"/);
    assert.match(markup, /max="12"/);
    assert.match(markup, /step="0\.1"/);
    assert.match(markup, /aria-label="Clip gain in decibels"/);
    assert.match(markup, /<strong[^>]*>0\.0 dB<\/strong>/);
    assert.match(markup, /\(unity\)/, '0.0 dB must be explicitly indicated as unity');
  });

  it('shows signed dB readouts and offers reset away from unity', () => {
    const minus6 = renderControl(-6);
    assert.match(minus6, /-6\.0 dB/);
    assert.match(minus6, /aria-label="Reset clip gain to unity \(0\.0 dB\)"/);
    assert.doesNotMatch(minus6, /\(unity\)<\/span>/, 'non-unity must not claim unity');

    const plus6 = renderControl(6);
    assert.match(plus6, /\+6\.0 dB/);

    const rounded = renderControl(1.26);
    assert.match(rounded, /\+1\.3 dB/, 'display rounds to the 0.1 dB editing resolution');
  });

  it('the inspector renders the gain control only for audio clips, beside Fade In/Out', () => {
    const source = readFileSync(new URL('./PlaylistArranger.tsx', import.meta.url), 'utf8');
    const inspectorStart = source.indexOf('selectedClip.type');
    assert.ok(inspectorStart > 0, 'inspector block must exist');

    const gainControl = source.indexOf('<ClipGainControl');
    assert.ok(gainControl > inspectorStart, 'gain control must be inside the selected-clip inspector');
    // The fade steppers precede it in the same panel; the control is their
    // adjacent sibling (Fade In/Out are the inspector's own lines above).
    const fadeOut = source.indexOf("handleAdjustClipFade(selectedClip.id, 'out'");
    assert.ok(fadeOut > 0 && fadeOut < gainControl, 'gain control must sit beside Fade Out');
    // Audio-only gating: the JSX between the fade steppers and the control
    // must not widen into pattern/automation clips, and the control only
    // appears once in the file (the inspector), next to its definition.
    assert.equal(source.match(/<ClipGainControl/g)?.length, 1);
    assert.match(source, /selectedClip\.type === 'audio'/, 'inspector must gate the control to audio clips');
  });

  it('the slider writes through the normalized single contract (keyboard-safe)', () => {
    // Source-level pin: the onChange path converts the raw input value with
    // Number(...) and the inspector routes it through setPlaylistClipGainDb,
    // which normalizes via clipGain.ts — so keyboard steps always land on
    // the same clamp/round rule as persistence, never a raw input value.
    // Pointer/keyboard interaction lifecycle behaviour itself is proven by
    // real DOM events in browser-tests/phase17ClipGainInteraction.spec.ts.
    const source = readFileSync(new URL('./PlaylistArranger.tsx', import.meta.url), 'utf8');
    assert.match(source, /onSetGainDb\(Number\(event\.target\.value\)\)/);
    assert.match(source, /setPlaylistClipGainDb\(clips, selectedClip\.id, gainDb\)/);
    assert.match(source, /onPlaylistInteractionStart\?\.\('move'\)/, 'drags coalesce into one history entry');
    assert.match(source, /onPlaylistInteractionEnd\?\.\(\)/);
    assert.match(source, /CLIP_GAIN_ADJUSTMENT_KEYS/, 'arrow-key presses open the keyboard history interaction');
    assert.match(source, /onPointerCancel=/, 'interrupted pointer interactions must end the interaction');
  });
});
