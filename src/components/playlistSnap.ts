import { resolveProjectTimeSignature, type TimeSignature } from '../music/musicalTime';
import { resolveMeterPulseLayout } from '../music/meterPulse';
import { DEFAULT_GRID_BARS, MIN_UNSNAPPED_CLIP_LENGTH_BARS } from './playlistClipOperations';

export const PLAYLIST_SNAP_PRESETS = [
  'bar',
  'half_bar',
  'beat',
  'half_beat',
  'step',
  'triplet',
  'off',
] as const;

export type PlaylistSnapPreset = (typeof PLAYLIST_SNAP_PRESETS)[number];

export const DEFAULT_PLAYLIST_SNAP_PRESET: PlaylistSnapPreset = 'beat';

export interface PlaylistSnapOption {
  readonly id: PlaylistSnapPreset;
  readonly label: string;
}

export const PLAYLIST_SNAP_OPTIONS: readonly PlaylistSnapOption[] = Object.freeze([
  { id: 'bar', label: 'Bar' },
  { id: 'half_bar', label: 'Half Bar' },
  { id: 'beat', label: 'Beat' },
  { id: 'half_beat', label: 'Half Beat' },
  { id: 'step', label: 'Step' },
  { id: 'triplet', label: 'Triplet' },
  { id: 'off', label: 'Off' },
]);

/**
 * Resolves a Playlist snap preset to a bar fraction for the active project meter,
 * or `null` when snapping is Off.
 *
 * Uses `resolveMeterPulseLayout` so `beat` and `triplet` follow the project's
 * actual musical pulse grid (4 quarter pulses in 4/4, 3 quarter pulses in 3/4,
 * 6 eighth pulses in 6/8, 7 eighth pulses in 7/8) and `step` is always one
 * sixteenth-note step (`1 / stepsPerBar`).
 */
export function resolveSnapGridBars(
  preset: PlaylistSnapPreset,
  meter?: TimeSignature
): number | null {
  if (preset === 'off') return null;
  if (preset === 'bar') return 1;
  if (preset === 'half_bar') return 0.5;

  const resolvedMeter = resolveProjectTimeSignature({ timeSignature: meter });
  const layout = resolveMeterPulseLayout(resolvedMeter);
  const pulsesPerBar = layout.pulses.length;

  switch (preset) {
    case 'beat':
      return 1 / pulsesPerBar;
    case 'half_beat':
      return 1 / (pulsesPerBar * 2);
    case 'step':
      return 1 / layout.stepsPerBar;
    case 'triplet':
      return 1 / (pulsesPerBar * 3);
    default:
      return DEFAULT_GRID_BARS;
  }
}

export function resolveMinClipLengthBars(gridBars: number | null): number {
  if (gridBars === null) return MIN_UNSNAPPED_CLIP_LENGTH_BARS;
  if (!Number.isFinite(gridBars) || gridBars <= 0) {
    throw new Error('Grid size must be greater than zero');
  }
  return Math.max(MIN_UNSNAPPED_CLIP_LENGTH_BARS, gridBars);
}

/**
 * Resolves a pointer click's raw fractional bar position into a clip placement
 * startBar: floors to the snap subdivision containing the pointer, or keeps
 * the raw clamped bar when snapping is Off (`gridBars === null`).
 */
export function resolveGridPlacementBar(
  rawBar: number,
  gridBars: number | null
): number {
  if (!Number.isFinite(rawBar)) {
    throw new Error('Timeline position must be finite');
  }
  const nonNegative = Math.max(0, rawBar);
  if (gridBars === null) {
    return Number(nonNegative.toFixed(6));
  }
  if (!Number.isFinite(gridBars) || gridBars <= 0) {
    throw new Error('Grid size must be greater than zero');
  }
  const cellIndex = Math.floor(nonNegative / gridBars + 1e-6);
  return Math.max(0, Number((cellIndex * gridBars).toFixed(6)));
}

/**
 * Interior sub-bar divider positions in `[0, 1)` for rendering grid lines
 * inside each bar cell. Returns empty when snapping is Off (`null`) or `>= 1` bar.
 */
export function resolveSubBarGridFractions(gridBars: number | null): readonly number[] {
  if (gridBars === null || !Number.isFinite(gridBars) || gridBars <= 0 || gridBars >= 1) {
    return [];
  }
  const divisions = Math.round(1 / gridBars);
  if (divisions <= 1) return [];
  const fractions: number[] = [];
  for (let i = 1; i < divisions; i++) {
    fractions.push(i / divisions);
  }
  return fractions;
}

export function resolveAutomationSnapSteps(
  clipLengthBars: number,
  gridBars: number | null
): number | undefined {
  if (
    gridBars === null ||
    !Number.isFinite(gridBars) ||
    gridBars <= 0 ||
    !Number.isFinite(clipLengthBars) ||
    clipLengthBars <= 0
  ) {
    return undefined;
  }
  return Math.max(1, Math.round(clipLengthBars / gridBars));
}
