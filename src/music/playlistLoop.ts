/**
 * Phase 16B Stage 1 — Playlist Song-mode loop policy (pure musical arithmetic).
 *
 * `ProjectMetadata.playlistLoop` uses the same 0-based float-bar timeline
 * coordinates as `PlaylistClip.startBar` / `PlaylistClip.lengthBars` (`0` =
 * start of bar 1). Runtime execution in `AudioClockTransport` quantizes the
 * enabled loop range to integer sixteenth-note transport steps using `[start,
 * end)` half-open interval semantics under the active meter (`stepsPerBar`).
 *
 * Pure policy module: zero timers, zero audio nodes, zero UI imports.
 */
import {
  LEGACY_TIME_SIGNATURE,
  resolveProjectTimeSignature,
  stepsPerBar,
  type TimeSignature,
} from './musicalTime';

/** Persisted Song-mode cycle/loop window (`ProjectMetadata.playlistLoop`). */
export interface PlaylistLoopSettings {
  readonly enabled: boolean;
  /** 0-based start bar on the playlist timeline (`>= 0`, finite). */
  readonly startBar: number;
  /** 0-based exclusive end bar on the playlist timeline (`> startBar`, finite). */
  readonly endBar: number;
}

/** Integer transport-step half-open loop interval `[startStep, endStep)`. */
export interface SongLoopStepRange {
  readonly startStep: number;
  readonly endStep: number;
}

export const DEFAULT_PLAYLIST_LOOP_LENGTH_BARS = 4;

export const DEFAULT_PLAYLIST_LOOP: PlaylistLoopSettings = Object.freeze({
  enabled: false,
  startBar: 0,
  endBar: DEFAULT_PLAYLIST_LOOP_LENGTH_BARS,
});

export function isPlaylistLoopSettings(value: unknown): value is PlaylistLoopSettings {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  return typeof candidate.enabled === 'boolean'
    && typeof candidate.startBar === 'number'
    && Number.isFinite(candidate.startBar)
    && candidate.startBar >= 0
    && typeof candidate.endBar === 'number'
    && Number.isFinite(candidate.endBar)
    && candidate.endBar > candidate.startBar;
}

export function isSamePlaylistLoop(
  left: PlaylistLoopSettings | undefined,
  right: PlaylistLoopSettings | undefined,
): boolean {
  if (left === right) return true;
  if (!left || !right) return false;
  return left.enabled === right.enabled
    && left.startBar === right.startBar
    && left.endBar === right.endBar;
}

/**
 * Resolves `ProjectMetadata.playlistLoop`. Missing or malformed values resolve
 * cleanly to the disabled default without mutating legacy documents.
 */
export function resolvePlaylistLoop(
  meta: { playlistLoop?: unknown } | null | undefined,
): PlaylistLoopSettings {
  const candidate = meta && typeof meta === 'object' ? meta.playlistLoop : undefined;
  return isPlaylistLoopSettings(candidate)
    ? Object.freeze({
        enabled: candidate.enabled,
        startBar: candidate.startBar,
        endBar: candidate.endBar,
      })
    : DEFAULT_PLAYLIST_LOOP;
}

/**
 * Persistence-boundary sanitizer for `ProjectMetadata.playlistLoop`.
 * - Missing (`undefined`) stays `undefined` so pre-16B projects stay untouched.
 * - Malformed stored data is dropped cleanly (`undefined`, loop off) rather
 *   than throwing on load.
 * - Valid ranges exceeding `totalBars` are clamped inside `[0, totalBars]`
 *   when timeline capacity shrinks; if clamping collapses `endBar <= startBar`,
 *   the setting is dropped (`undefined`).
 */
export function normalizePlaylistLoopForPersistence(
  candidate: unknown,
  totalBars?: number,
): PlaylistLoopSettings | undefined {
  if (candidate === undefined || !isPlaylistLoopSettings(candidate)) return undefined;

  let startBar = candidate.startBar;
  let endBar = candidate.endBar;
  if (typeof totalBars === 'number' && Number.isFinite(totalBars) && totalBars > 0) {
    if (startBar >= totalBars) return undefined;
    endBar = Math.min(endBar, totalBars);
    if (endBar <= startBar) return undefined;
  }

  return {
    enabled: candidate.enabled,
    startBar,
    endBar,
  };
}

export interface PlaylistLoopValidationContext {
  readonly meter?: TimeSignature;
  readonly totalBars?: number;
}

export interface PlaylistLoopValidationResult {
  readonly valid: boolean;
  readonly issues: readonly string[];
  readonly stepRange: SongLoopStepRange | null;
}

/**
 * Quantizes an enabled `PlaylistLoopSettings` (0-based float bars) into
 * integer transport steps `[startStep, endStep)` under the active meter.
 * Returns `null` when disabled, missing, invalid, or shorter than 1 step.
 */
export function resolveSongLoopStepRange(
  settings: { playlistLoop?: unknown } | PlaylistLoopSettings | null | undefined,
  meter: TimeSignature = LEGACY_TIME_SIGNATURE,
): SongLoopStepRange | null {
  const loop = settings && typeof settings === 'object' && 'playlistLoop' in settings
    ? resolvePlaylistLoop(settings as { playlistLoop?: unknown })
    : isPlaylistLoopSettings(settings)
      ? settings
      : DEFAULT_PLAYLIST_LOOP;

  if (!loop.enabled) return null;

  const resolvedMeter = resolveProjectTimeSignature({ timeSignature: meter });
  const barSteps = stepsPerBar(resolvedMeter);
  const startStep = Math.max(0, Math.round(loop.startBar * barSteps));
  const endStep = Math.round(loop.endBar * barSteps);
  if (!Number.isSafeInteger(startStep) || !Number.isSafeInteger(endStep) || endStep <= startStep) {
    return null;
  }
  return Object.freeze({ startStep, endStep });
}

export function validatePlaylistLoop(
  settings: unknown,
  context: PlaylistLoopValidationContext = {},
): PlaylistLoopValidationResult {
  const issues: string[] = [];
  if (!isPlaylistLoopSettings(settings)) {
    issues.push('Playlist loop requires a boolean enabled flag and 0-based finite bars with endBar > startBar.');
    return { valid: false, issues, stepRange: null };
  }

  if (typeof context.totalBars === 'number' && Number.isFinite(context.totalBars) && context.totalBars > 0) {
    if (settings.endBar > context.totalBars) {
      issues.push(`Playlist loop end bar (${settings.endBar}) exceeds timeline length (${context.totalBars} bars).`);
    }
  }

  const resolvedMeter = resolveProjectTimeSignature({ timeSignature: context.meter });
  const barSteps = stepsPerBar(resolvedMeter);
  const startStep = Math.max(0, Math.round(settings.startBar * barSteps));
  const endStep = Math.round(settings.endBar * barSteps);
  if (endStep <= startStep) {
    issues.push('Playlist loop must span at least one transport step after quantization.');
  }

  if (issues.length > 0) {
    return { valid: false, issues, stepRange: null };
  }

  return {
    valid: true,
    issues: [],
    stepRange: settings.enabled ? Object.freeze({ startStep, endStep }) : null,
  };
}
