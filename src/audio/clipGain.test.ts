/**
 * Phase 17 — the pure per-clip gain contract (`clipGain.ts`).
 *
 * This is the single clamp/round/convert rule every layer shares (persistence
 * normalization, clip operations, inspector UI, engine gain stage). The
 * engine-level PCM proof that these values produce the right audio lives in
 * `phase17.clipGain.test.ts`; this file pins the arithmetic itself.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  CLIP_GAIN_MAX_DB,
  CLIP_GAIN_MIN_DB,
  clipGainDbToLinear,
  formatClipGainDb,
  normalizeClipGainDb,
} from './clipGain';

describe('Phase 17: clip gain contract', () => {
  it('approved range is −60…+12 dB with 0 dB unity', () => {
    assert.equal(CLIP_GAIN_MIN_DB, -60);
    assert.equal(CLIP_GAIN_MAX_DB, 12);
    assert.equal(normalizeClipGainDb(undefined), 0);
    assert.equal(normalizeClipGainDb(0), 0);
  });

  it('missing/invalid values resolve safely to 0 dB (legacy projects stay unity)', () => {
    for (const value of [undefined, null, NaN, Infinity, -Infinity, '6', {}, [], true]) {
      assert.equal(normalizeClipGainDb(value), 0, `value: ${String(value)}`);
      assert.equal(clipGainDbToLinear(value), 1, `linear for: ${String(value)}`);
    }
  });

  it('clamps finite values to the approved range', () => {
    assert.equal(normalizeClipGainDb(99), 12);
    assert.equal(normalizeClipGainDb(12.04), 12);
    assert.equal(normalizeClipGainDb(-99), -60);
    assert.equal(normalizeClipGainDb(-60.04), -60);
    assert.equal(normalizeClipGainDb(12), 12);
    assert.equal(normalizeClipGainDb(-60), -60);
  });

  it('rounds to the 0.1 dB editing resolution and never yields −0', () => {
    assert.equal(normalizeClipGainDb(1.26), 1.3);
    assert.equal(normalizeClipGainDb(-6.24), -6.2);
    assert.equal(normalizeClipGainDb(-6.26), -6.3);
    assert.equal(normalizeClipGainDb(0.04), 0);
    assert.equal(normalizeClipGainDb(-0.04), 0);
    assert.ok(Object.is(normalizeClipGainDb(-0.04), 0), 'negative zero must not survive');
    assert.equal(normalizeClipGainDb(-0), 0);
  });

  it('converts with the standard 10^(dB/20) multiplier', () => {
    assert.ok(Math.abs(clipGainDbToLinear(0) - 1) < 1e-12);
    assert.ok(Math.abs(clipGainDbToLinear(-6) - 0.5011872336272722) < 1e-12);
    assert.ok(Math.abs(clipGainDbToLinear(6) - 1.9952623149688795) < 1e-12);
    assert.ok(Math.abs(clipGainDbToLinear(-60) - 0.001) < 1e-12);
    assert.ok(Math.abs(clipGainDbToLinear(12) - 3.9810717055349722) < 1e-12);
    // Out-of-range input converts at the clamped value, not the raw value.
    assert.ok(Math.abs(clipGainDbToLinear(99) - clipGainDbToLinear(12)) < 1e-12);
  });

  it('formats the inspector readout with sign, one decimal, and the dB unit', () => {
    assert.equal(formatClipGainDb(0), '0.0 dB');
    assert.equal(formatClipGainDb(-6), '-6.0 dB');
    assert.equal(formatClipGainDb(6), '+6.0 dB');
    assert.equal(formatClipGainDb(0.26), '+0.3 dB');
    assert.equal(formatClipGainDb(undefined), '0.0 dB');
    assert.equal(formatClipGainDb(99), '+12.0 dB');
  });
});
