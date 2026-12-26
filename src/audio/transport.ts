import {
  beatsPerBar,
  beatsToSeconds,
  stepsPerBar,
  LEGACY_TIME_SIGNATURE,
  resolveProjectTimeSignature,
  SIXTEENTH_STEPS_PER_BEAT,
  type TimeSignature,
} from '../music/musicalTime';

export type TransportMode = 'pat' | 'song';

/** Half-open Song-mode loop interval `[startStep, endStep)` in integer sixteenth steps. */
export interface SongLoopRange {
  readonly startStep: number;
  readonly endStep: number;
}

export interface TransportStepMetadata {
  /** Timeline step index (integer floor step wrapped at songLoop if active; never unwrapped). */
  readonly timelineStep: number;
  /** Exact timeline step at `audioTime` (fractional on first post-seek/post-start fractional step). */
  readonly anchorTimelineStep: number;
  /** Duration of this step window in timeline steps (`firstStepRemainingFraction` on fractional first step, else `1`). */
  readonly windowSteps: number;
  /** Seconds per 16th-note step in effect for this committed step. */
  readonly stepDurationSeconds: number;
  /** Active Song-mode loop range governing this step, or null. */
  readonly songLoop: SongLoopRange | null;
}

export interface AutomationScheduleAnchor {
  /** Earliest safe audio time >= currentTime at/after any already-committed event boundary. */
  readonly boundaryTime: number;
  /** Exact timeline step corresponding to `boundaryTime`. */
  readonly timelineStep: number;
  /** Remaining steps in the anchor's immediate step window. */
  readonly windowSteps: number;
  /** Current step duration in seconds under the active tempo. */
  readonly stepDurationSeconds: number;
  /** Active Song-mode loop range governing `[boundaryTime, ...)`, or null. */
  readonly songLoop: SongLoopRange | null;
  /** Scheduled audio time of the next uncommitted step (`nextEventTime`). */
  readonly nextStepTime: number;
  /** True while the transport is playing. */
  readonly playing: boolean;
}

/**
 * Piecewise tempo / loop-wrap segment anchored at an `AudioContext` timestamp.
 *
 * Each segment models linear musical progression at a constant BPM from
 * `audioStartSeconds` until the next segment's `audioStartSeconds` (either a
 * committed loop wrap boundary or a tempo/loop-setting change). Evaluating
 * `AudioContext.currentTime` across `segments` keeps:
 *   - `timelineSteps` wrapped/positioned accurately on the arrangement timeline,
 *   - `unwrappedSteps` monotonically non-decreasing across tempo changes & wraps,
 *   - `elapsedAudioSeconds` monotonically non-decreasing during active playback.
 */
export interface ClockSegment {
  readonly audioStartSeconds: number;
  readonly bpm: number;
  readonly stepDurationSeconds: number;
  readonly timelineStartStep: number;
  readonly unwrappedStartStep: number;
  readonly elapsedStartSeconds: number;
  readonly songLoop: SongLoopRange | null;
}

export interface TransportState {
  bpm: number;
  beatsPerBar: number;
  stepsPerBeat: number;
  mode: TransportMode;
  playing: boolean;
  /**
   * Documented tempo-grid compatibility alias for `timelineSeconds`
   * (`timelineSteps * stepDurationSeconds(bpm)`). Existing callers convert
   * this field with the current BPM (clips, automation, MIDI recording, seek)
   * and expect it to rescale when BPM changes so musical position stays intact.
   * For monotonic active audio playback duration, read `elapsedAudioSeconds`.
   */
  positionSeconds: number;
  /** Continuous musical position on the song/pattern timeline in sixteenth steps. */
  timelineSteps: number;
  /** Monotonically non-decreasing musical steps across wraps, tempo changes and resumes. */
  unwrappedSteps: number;
  /** Monotonically non-decreasing active audio playback seconds (paused time excluded). */
  elapsedAudioSeconds: number;
  /** Continuous `timelineSteps` mapped onto the current BPM's seconds grid. */
  timelineSeconds: number;
  step: number;
  bar: number;
}

export type SongLoopWrapCancelReason =
  | 'seek'
  | 'stop'
  | 'loop-change'
  | 'mode-change'
  | 'tempo-change';

/**
 * Lifecycle payload describing a single scheduled Song-mode loop boundary
 * transition (`[loopStartStep, loopEndStep)` wrap from `loopEndStep` back to
 * `loopStartStep`).
 *
 * `wrapId` is stable across `onSongLoopWrapScheduled` and its terminal event
 * (`onSongLoopBoundary` OR `onSongLoopWrapCancelled`). `wrapAudioTime` is
 * always the exact AudioContext timestamp of the loop boundary, distinct from
 * the JS timer/callback invocation time.
 */
export interface SongLoopWrapEvent {
  readonly wrapId: number;
  readonly wrapAudioTime: number;
  readonly loopStartStep: number;
  readonly loopEndStep: number;
  readonly fromTimelineStep: number;
  readonly toTimelineStep: number;
  readonly unwrappedStep: number;
}

export interface SongLoopWrapCancelledEvent extends SongLoopWrapEvent {
  readonly reason: SongLoopWrapCancelReason;
}

export interface TransportCallbacks {
  onStep?: (
    step: number,
    bar: number,
    audioTime: number,
    absoluteStep?: number,
    stepMeta?: TransportStepMetadata,
  ) => void;
  onStateChange?: (state: Readonly<TransportState>) => void;
  /** Fired once when Song Mode reaches the end of the arrangement. */
  onSongEnd?: () => void;
  /** Emitted when a Song-mode loop wrap boundary is scheduled within lookahead. */
  onSongLoopWrapScheduled?: (event: Readonly<SongLoopWrapEvent>) => void;
  /** Emitted once `AudioContext.currentTime` reaches or crosses `wrapAudioTime`. */
  onSongLoopBoundary?: (event: Readonly<SongLoopWrapEvent>) => void;
  /** Emitted if a pending scheduled wrap is invalidated or replaced before boundary commitment. */
  onSongLoopWrapCancelled?: (event: Readonly<SongLoopWrapCancelledEvent>) => void;
}

/**
 * Scheduling lead applied when the transport starts, so the first step of a take
 * reaches the audio thread with the same safety margin every later step already
 * gets. Without it `start()` scheduled step 0 at `ctx.currentTime` itself — zero
 * look-ahead — and the audio thread had already passed that instant by the time
 * the step's nodes were created, so the first step of every take sounded late
 * (Stage A measured 0.11 ms – 8.48 ms of lateness in the production play path,
 * while every step scheduled inside the look-ahead window was exact).
 *
 * 0.03 s matches `DEFAULT_LEAD_SECONDS` in `countInScheduler.ts`, which solves
 * the identical problem ("so the first click never lands in the past") for
 * count-in clicks.
 */
export const START_LEAD_SECONDS = 0.03;

const STEP_EPSILON = 1e-9;
const TIME_EPSILON = 1e-12;

function normalizeSongLoopRange(range?: SongLoopRange | null): SongLoopRange | null {
  if (!range || typeof range !== 'object') return null;
  const startRaw = Number(range.startStep);
  const endRaw = Number(range.endStep);
  if (!Number.isFinite(startRaw) || !Number.isFinite(endRaw)) return null;
  const startStep = Math.round(startRaw);
  const endStep = Math.round(endRaw);
  if (!Number.isSafeInteger(startStep) || !Number.isSafeInteger(endStep)) return null;
  if (startStep < 0 || endStep <= startStep) return null;
  return Object.freeze({ startStep, endStep });
}

function isSameSongLoopRange(left: SongLoopRange | null, right: SongLoopRange | null): boolean {
  if (left === right) return true;
  if (!left || !right) return false;
  return left.startStep === right.startStep && left.endStep === right.endStep;
}

/** Audio-clock transport: musical position follows AudioContext time. */
export class AudioClockTransport {
  private readonly context: AudioContext;
  private readonly lookAheadSeconds: number;
  private readonly scheduleIntervalMs: number;
  /** Start lead, clamped so it can never fall outside the look-ahead window. */
  private readonly startLeadSeconds: number;
  private timerId: number | null = null;
  private nextEventTime = 0;
  /** Timeline step index (integer) assigned to `nextEventTime`. */
  private nextTimelineStep = 0;
  /** Monotonic unwrapped step index (integer) assigned to `nextEventTime`. */
  private nextUnwrappedStep = 0;
  /** Audio time of the latest committed `onStep` event in the current segment chain. */
  private lastCommittedEventTime = 0;
  /** Highest `absoluteStep` passed to `onStep` in the current playback take. */
  private lastCommittedUnwrappedStep = 0;
  private hasCommittedInSession = false;
  /** True once `start()` ran and until `stop(true)` clears the take session. */
  private inTakeSession = false;
  /** Anchor timestamp and step offset within the active scheduling grid. */
  private segmentEventAnchorTime = 0;
  private segmentStepOffset = 0;
  private firstStepPending = false;
  private firstStepRemainingFraction = 1;
  private preStartTimelineLagActive = false;
  private segments: ClockSegment[] = [];
  private nextWrapId = 1;
  private pendingSongLoopWraps: Array<{
    event: SongLoopWrapEvent;
    postWrapStepCommitted: boolean;
  }> = [];
  private lifecycleEpoch = 0;

  private state: TransportState = {
    bpm: 120,
    beatsPerBar: beatsPerBar(LEGACY_TIME_SIGNATURE),
    stepsPerBeat: SIXTEENTH_STEPS_PER_BEAT,
    mode: 'pat',
    playing: false,
    positionSeconds: 0,
    timelineSteps: 0,
    unwrappedSteps: 0,
    elapsedAudioSeconds: 0,
    timelineSeconds: 0,
    step: 0,
    bar: 1,
  };
  private callbacks: TransportCallbacks = {};
  private patternLoopSteps: number | null = null;
  /** First absolute step index at which Song Mode stops; null loops forever. */
  private songEndSteps: number | null = null;
  /** Active Song-mode loop interval `[startStep, endStep)` when configured. */
  private songLoop: SongLoopRange | null = null;
  /**
   * Phase 1F/1I — the resolved project meter. It determines the bar grid the
   * step counter is mapped onto (bar numbers and quarter-note beat count); the
   * step duration itself stays a sixteenth note at the transport tempo.
   * Defaults to the legacy 4/4 grid so an unconfigured transport keeps its old behavior.
   */
  private meter: TimeSignature = LEGACY_TIME_SIGNATURE;

  constructor(context: AudioContext, options: { lookAheadSeconds?: number; scheduleIntervalMs?: number } = {}) {
    this.context = context;
    this.lookAheadSeconds = Math.max(0.025, options.lookAheadSeconds ?? 0.1);
    this.scheduleIntervalMs = Math.max(10, options.scheduleIntervalMs ?? 25);
    // `start()` schedules synchronously, so a lead at or beyond the look-ahead
    // horizon would defer step 0 to the next timer tick instead of emitting it
    // immediately. Keeping the lead strictly inside the window preserves that
    // existing contract for any configured look-ahead, including the 25 ms floor.
    this.startLeadSeconds = Math.min(START_LEAD_SECONDS, this.lookAheadSeconds * 0.5);
  }

  setCallbacks(callbacks: TransportCallbacks): void { this.callbacks = callbacks; }

  /** Read-only snapshot of the current piecewise `ClockSegment[]` chain. */
  getClockSegments(): readonly ClockSegment[] {
    return this.segments.slice();
  }

  /**
   * Compatibility audio-clock origin of the current tempo-grid timeline
   * (`seg.audioStartSeconds - seg.timelineStartStep * seg.stepDurationSeconds`),
   * used by browser capture parity alignment (`realtimeExportParity.spec.ts`).
   */
  get clockOrigin(): number {
    const seg = this.state.playing
      ? this.segmentGoverningBoundary(this.context.currentTime)
      : null;
    if (!seg) return 0;
    return seg.audioStartSeconds - seg.timelineStartStep * seg.stepDurationSeconds;
  }

  /**
   * Phase 1J + Phase 16B Stage 1:
   * Preserves musical timeline position (`timelineSteps`) across BPM changes
   * while recording a new piecewise `ClockSegment` so `unwrappedSteps` and
   * `elapsedAudioSeconds` never jump backwards. Events already committed inside
   * the look-ahead window keep their scheduled times and old-tempo segment
   * boundary; the new tempo takes over at `boundaryTime = max(now,
   * lastCommittedEventTime)` without skipping or duplicating steps.
   */
  setBpm(bpm: number): void {
    if (!Number.isFinite(bpm) || bpm <= 0) return;
    this.updatePositionFromClock();
    const previousStepSeconds = this.stepDurationSeconds;
    const previousNextEventTime = this.nextEventTime;
    const nextBpm = Math.min(999, Math.max(20, bpm));
    this.state.bpm = nextBpm;
    const nextStepSeconds = this.stepDurationSeconds;

    if (this.state.playing) {
      const epoch = this.lifecycleEpoch;
      const now = this.context.currentTime;
      const hasCommittedFutureEvent = this.lastCommittedEventTime > now + TIME_EPSILON;
      const firstStepNotDispatched = this.firstStepPending && previousNextEventTime > now + TIME_EPSILON;
      const boundaryTime = hasCommittedFutureEvent
        ? this.lastCommittedEventTime
        : firstStepNotDispatched
          ? previousNextEventTime
          : now;
      const atBoundary = this.evaluateClockAt(boundaryTime);
      this.replaceSegmentsFromBoundary(boundaryTime, {
        audioStartSeconds: boundaryTime,
        bpm: this.state.bpm,
        stepDurationSeconds: nextStepSeconds,
        timelineStartStep: atBoundary.timelineSteps,
        unwrappedStartStep: atBoundary.unwrappedSteps,
        elapsedStartSeconds: atBoundary.elapsedAudioSeconds,
        songLoop: this.resolveActiveSongLoop(),
      });

      if (firstStepNotDispatched) {
        // Keep the pending pre-dispatch step at `previousNextEventTime`;
        // the new tempo drives all intervals following that first step.
        this.nextEventTime = previousNextEventTime;
      } else if (hasCommittedFutureEvent) {
        this.firstStepPending = false;
        this.nextEventTime = boundaryTime + nextStepSeconds;
        this.segmentEventAnchorTime = this.nextEventTime;
        this.segmentStepOffset = 0;
      } else if (now < previousNextEventTime - TIME_EPSILON) {
        this.firstStepPending = false;
        const remainingSteps = (previousNextEventTime - now) / previousStepSeconds;
        this.nextEventTime = now + remainingSteps * nextStepSeconds;
        this.segmentEventAnchorTime = this.nextEventTime;
        this.segmentStepOffset = 0;
      } else {
        this.firstStepPending = false;
        this.nextEventTime = Math.max(this.lastCommittedEventTime + nextStepSeconds, now + 1e-6);
        this.segmentEventAnchorTime = this.nextEventTime;
        this.segmentStepOffset = 0;
      }

      this.reconcileUncommittedWrapsForTempoChange(epoch, nextStepSeconds);
      if (!this.state.playing || this.lifecycleEpoch !== epoch) return;

      this.updatePositionFromClock();
    } else {
      this.applyTimelinePositionFields(this.state.timelineSteps);
    }
    this.emitState();
  }

  /**
   * Phase 1F/1I — publish the resolved project meter. The bar grid remaps the
   * current absolute step position (12 steps in 3/4, 14 in 7/8), so the
   * reported bar/beat stay truthful through the change; unsupported values
   * resolve to the legacy 4/4 grid.
   */
  setTimeSignature(meter: TimeSignature): void {
    const resolved = resolveProjectTimeSignature({ timeSignature: meter });
    if (resolved[0] === this.meter[0] && resolved[1] === this.meter[1]) return;
    this.updatePositionFromClock();
    this.meter = resolved;
    this.state.beatsPerBar = beatsPerBar(resolved);
    this.updateMusicalPositionFromSteps(this.state.timelineSteps);
    this.emitState();
  }

  setMode(mode: TransportMode): void {
    if (this.state.mode === mode) {
      this.emitState();
      return;
    }
    if (this.state.playing) {
      this.updatePositionFromClock();
      const epoch = this.lifecycleEpoch;
      this.state.mode = mode;
      const now = this.context.currentTime;
      const boundaryTime = Math.max(
        now,
        this.lastCommittedEventTime,
        this.firstStepPending ? this.nextEventTime : -Infinity,
      );
      this.reconcileLoopChangeBoundary('mode-change', epoch, boundaryTime);
      if (!this.state.playing || this.lifecycleEpoch !== epoch) return;
      this.updatePositionFromClock();
    } else {
      this.state.mode = mode;
      this.updateMusicalPositionFromSteps(this.state.timelineSteps);
    }
    this.emitState();
  }

  /**
   * Configures or clears the Song-mode `[startStep, endStep)` cycle/loop range.
   * Only applies in `'song'` mode: starts before `startStep` play the intro
   * once before entering `[startStep, endStep)`, starts or playing seeks at/beyond
   * `endStep` jump to `startStep`, while stopped seeks may park anywhere.
   */
  setSongLoop(range?: SongLoopRange | null): void {
    const next = normalizeSongLoopRange(range);
    if (isSameSongLoopRange(this.songLoop, next)) return;

    if (this.state.playing) {
      this.updatePositionFromClock();
      const epoch = this.lifecycleEpoch;
      this.songLoop = next;
      const now = this.context.currentTime;
      const boundaryTime = Math.max(
        now,
        this.lastCommittedEventTime,
        this.firstStepPending ? this.nextEventTime : -Infinity,
      );
      this.reconcileLoopChangeBoundary('loop-change', epoch, boundaryTime);
      if (!this.state.playing || this.lifecycleEpoch !== epoch) return;
      this.updatePositionFromClock();
    } else {
      this.songLoop = next;
      this.updateMusicalPositionFromSteps(this.state.timelineSteps);
    }
    this.emitState();
  }

  getSongLoop(): SongLoopRange | null {
    return this.songLoop;
  }

  /**
   * Returns the authoritative timeline coordinate and safe cancellation
   * boundary >= `currentTime` for sample-accurate AudioParam reconciliation
   * across live tempo, mode, loop, and resume edits.
   */
  getAutomationScheduleAnchor(): AutomationScheduleAnchor {
    const now = this.context.currentTime;
    if (!this.state.playing) {
      return {
        boundaryTime: now,
        timelineStep: this.state.timelineSteps,
        windowSteps: 1,
        stepDurationSeconds: this.stepDurationSeconds,
        songLoop: this.resolveActiveSongLoop(),
        nextStepTime: now,
        playing: false,
      };
    }
    const boundaryTime = Math.max(
      now,
      this.lastCommittedEventTime,
      this.firstStepPending ? this.nextEventTime : -Infinity,
    );
    const seg = this.segmentGoverningBoundary(boundaryTime);
    const stepDurationSeconds = seg?.stepDurationSeconds ?? this.stepDurationSeconds;
    const atBoundary = this.evaluateClockAt(boundaryTime);
    const rawWindowSteps = this.firstStepPending && Math.abs(boundaryTime - this.nextEventTime) <= TIME_EPSILON
      ? this.firstStepRemainingFraction
      : this.nextEventTime > boundaryTime + TIME_EPSILON
        ? (this.nextEventTime - boundaryTime) / stepDurationSeconds
        : 1;
    const windowSteps = Number.isFinite(rawWindowSteps) && rawWindowSteps > STEP_EPSILON ? rawWindowSteps : 1;
    return {
      boundaryTime,
      timelineStep: atBoundary.timelineSteps,
      windowSteps,
      stepDurationSeconds,
      songLoop: this.state.mode === 'song' ? (seg?.songLoop ?? null) : null,
      nextStepTime: this.nextEventTime,
      playing: true,
    };
  }

  /**
   * Song Mode owns its real end: the absolute step index at which no more
   * musical content is scheduled. `null` (the Pattern Mode default) keeps the
   * grid looping forever. Changing the value while playing takes effect at the
   * next scheduling tick, so a live edit that shortens the arrangement stops
   * the transport at the new end.
   */
  setSongEndSteps(steps?: number): void {
    this.songEndSteps = typeof steps === 'number' && Number.isFinite(steps) && steps > 0
      ? Math.max(1, Math.floor(steps))
      : null;
  }

  /**
   * Pattern Mode loops over the length of the pattern being played instead of a
   * fixed bar. Clearing it falls back to the bar grid. Song Mode always uses the
   * bar grid because playlist scheduling is bar-relative.
   */
  setPatternLoopSteps(steps?: number): void {
    const next = typeof steps === 'number' && Number.isFinite(steps) && steps > 0
      ? Math.max(1, Math.floor(steps))
      : null;
    if (next === this.patternLoopSteps) return;
    // The wrap length only changes how the continuous step counter is reported,
    // so musical position and scheduling stay intact.
    this.updatePositionFromClock();
    this.patternLoopSteps = next;
    this.updateMusicalPositionFromSteps(this.state.timelineSteps);
    this.emitState();
  }

  getState(): Readonly<TransportState> {
    this.updatePositionFromClock();
    return this.state;
  }

  start(): void {
    if (this.state.playing) return;
    this.lifecycleEpoch += 1;
    const now = this.context.currentTime;
    const stepDurationSeconds = this.stepDurationSeconds;
    const firstStepAudioTime = now + this.startLeadSeconds;

    let startTimelineSteps = this.state.timelineSteps;
    let startUnwrappedSteps = this.state.unwrappedSteps;
    const activeLoop = this.resolveActiveSongLoop();
    if (activeLoop !== null && startTimelineSteps >= activeLoop.endStep - STEP_EPSILON) {
      startTimelineSteps = activeLoop.startStep;
      if (!this.inTakeSession) {
        startUnwrappedSteps = startTimelineSteps;
      }
      this.state.timelineSteps = startTimelineSteps;
      this.state.unwrappedSteps = startUnwrappedSteps;
      this.applyTimelinePositionFields(startTimelineSteps);
    }

    const startElapsedSeconds = this.state.elapsedAudioSeconds;
    const startFloorStep = Math.floor(startTimelineSteps + STEP_EPSILON);
    const fracSteps = Math.max(0, startTimelineSteps - startFloorStep);

    this.inTakeSession = true;
    this.pendingSongLoopWraps = [];
    this.segments = [{
      audioStartSeconds: firstStepAudioTime,
      bpm: this.state.bpm,
      stepDurationSeconds,
      timelineStartStep: startTimelineSteps,
      unwrappedStartStep: startUnwrappedSteps,
      elapsedStartSeconds: startElapsedSeconds,
      songLoop: activeLoop,
    }];

    this.nextTimelineStep = startFloorStep;
    this.nextUnwrappedStep = Math.floor(startUnwrappedSteps + STEP_EPSILON);
    this.nextEventTime = firstStepAudioTime;
    this.lastCommittedEventTime = firstStepAudioTime - stepDurationSeconds;
    this.firstStepPending = true;
    this.firstStepRemainingFraction = fracSteps > STEP_EPSILON ? 1 - fracSteps : 1;
    this.preStartTimelineLagActive = true;
    this.segmentEventAnchorTime = firstStepAudioTime;
    this.segmentStepOffset = 0;

    this.state.playing = true;
    this.schedule();
    if (!this.state.playing) return;
    this.emitState();
  }

  /**
   * Pauses playback at the current clock position. Unlike `stop()`, all clock
   * coordinates (`timelineSteps`, `unwrappedSteps`, `elapsedAudioSeconds`,
   * `timelineSeconds`/`positionSeconds`, `bar`, `step`) freeze at their
   * current values so a subsequent `start()` resumes monotonically from here.
   */
  pause(): void { this.stop(false); }

  stop(resetPosition = true): void {
    this.updatePositionFromClock();
    this.lifecycleEpoch += 1;
    this.state.playing = false;
    if (this.timerId !== null) {
      window.clearTimeout(this.timerId);
      this.timerId = null;
    }
    this.cancelAllPendingSongLoopWraps('stop');
    this.segments = [];
    this.firstStepPending = false;
    this.preStartTimelineLagActive = false;
    if (resetPosition) {
      this.inTakeSession = false;
      this.hasCommittedInSession = false;
      this.lastCommittedUnwrappedStep = 0;
      this.lastCommittedEventTime = 0;
      this.nextTimelineStep = 0;
      this.nextUnwrappedStep = 0;
      this.state.timelineSteps = 0;
      this.state.unwrappedSteps = 0;
      this.state.elapsedAudioSeconds = 0;
      this.state.timelineSeconds = 0;
      this.state.positionSeconds = 0;
      this.state.step = 0;
      this.state.bar = 1;
    }
    this.emitState();
  }

  /**
   * Moves the timeline playhead to `positionSeconds` (expressed on the current
   * tempo grid). While playing (or paused inside an active take session),
   * `unwrappedSteps` and `elapsedAudioSeconds` stay monotonically non-decreasing;
   * when stopped cleanly before a take starts (or after `stop()`), both
   * `timelineSteps` and `unwrappedSteps` move to the seek start cursor while
   * `elapsedAudioSeconds` remains 0.
   */
  seek(positionSeconds: number): void {
    const nextSeconds = Math.max(0, Number.isFinite(positionSeconds) ? positionSeconds : 0);
    const stepDurationSeconds = this.stepDurationSeconds;
    const rawTargetTimelineSteps = nextSeconds / stepDurationSeconds;

    if (this.state.playing) {
      const now = this.context.currentTime;
      this.flushReachedSongLoopBoundaries(now);
      if (!this.state.playing) return;

      const epoch = ++this.lifecycleEpoch;
      const beforeSeek = this.evaluateClockAt(now);
      this.cancelAllPendingSongLoopWraps('seek');
      if (!this.state.playing || this.lifecycleEpoch !== epoch) return;

      const firstPostSeekTime = now + 0.005;
      const preservedUnwrapped = beforeSeek.unwrappedSteps;
      const preservedElapsed = beforeSeek.elapsedAudioSeconds;
      const activeLoop = this.resolveActiveSongLoop();
      const wrappedToLoopStart = activeLoop !== null
        && rawTargetTimelineSteps >= activeLoop.endStep - STEP_EPSILON;
      const targetTimelineSteps = wrappedToLoopStart
        ? activeLoop.startStep
        : rawTargetTimelineSteps;
      const targetSeconds = wrappedToLoopStart
        ? targetTimelineSteps * stepDurationSeconds
        : nextSeconds;
      const targetFloorStep = Math.floor(targetTimelineSteps + STEP_EPSILON);
      const fracSteps = Math.max(0, targetTimelineSteps - targetFloorStep);

      this.segments = [{
        audioStartSeconds: firstPostSeekTime,
        bpm: this.state.bpm,
        stepDurationSeconds,
        timelineStartStep: targetTimelineSteps,
        unwrappedStartStep: preservedUnwrapped,
        elapsedStartSeconds: preservedElapsed,
        songLoop: activeLoop,
      }];

      this.nextTimelineStep = targetFloorStep;
      this.nextUnwrappedStep = this.hasCommittedInSession
        ? Math.max(this.lastCommittedUnwrappedStep + 1, Math.floor(preservedUnwrapped + STEP_EPSILON) + 1)
        : Math.floor(preservedUnwrapped + STEP_EPSILON);
      this.nextEventTime = firstPostSeekTime;
      this.lastCommittedEventTime = firstPostSeekTime - stepDurationSeconds;
      this.firstStepPending = true;
      this.firstStepRemainingFraction = fracSteps > STEP_EPSILON ? 1 - fracSteps : 1;
      this.preStartTimelineLagActive = false;
      this.segmentEventAnchorTime = firstPostSeekTime;
      this.segmentStepOffset = 0;

      this.state.timelineSteps = targetTimelineSteps;
      this.state.unwrappedSteps = preservedUnwrapped;
      this.state.elapsedAudioSeconds = preservedElapsed;
      this.applyTimelinePositionFields(targetTimelineSteps, targetSeconds);
    } else {
      this.state.timelineSteps = rawTargetTimelineSteps;
      if (!this.inTakeSession) {
        this.state.unwrappedSteps = rawTargetTimelineSteps;
        this.state.elapsedAudioSeconds = 0;
      }
      this.applyTimelinePositionFields(rawTargetTimelineSteps, nextSeconds);
    }
    this.emitState();
  }

  dispose(): void { this.stop(false); this.callbacks = {}; }

  private get stepDurationSeconds(): number { return beatsToSeconds(1, this.state.bpm) / this.state.stepsPerBeat; }
  private get stepsPerBar(): number { return stepsPerBar(this.meter); }
  /** Number of steps the reported musical position wraps at. */
  private get stepLoopLength(): number {
    return this.state.mode === 'pat' && this.patternLoopSteps !== null
      ? this.patternLoopSteps
      : this.stepsPerBar;
  }

  private resolveActiveSongLoop(): SongLoopRange | null {
    return this.state.mode === 'song' ? this.songLoop : null;
  }

  private replaceSegmentsFromBoundary(boundaryTime: number, replacement: ClockSegment): void {
    this.segments = this.segments.filter(seg => seg.audioStartSeconds < boundaryTime - TIME_EPSILON);
    this.segments.push(replacement);
    this.compactSegments(this.context.currentTime);
  }

  /**
   * Bounds `ClockSegment[]` history while retaining:
   *   1. The single latest segment needed to evaluate `min(currentTime, nextEventTime)`
   *      (or segment `0` while pre-start lead lag is active).
   *   2. Any future segments still needed for already committed lookahead events.
   */
  private compactSegments(referenceTime: number): void {
    if (this.segments.length <= 1 || this.preStartTimelineLagActive) return;
    const retentionTime = Math.min(referenceTime, this.nextEventTime);
    let keepIndex = 0;
    for (let i = 0; i < this.segments.length; i += 1) {
      if (this.segments[i].audioStartSeconds <= retentionTime + TIME_EPSILON) {
        keepIndex = i;
      } else {
        break;
      }
    }
    if (keepIndex > 0) {
      this.segments = this.segments.slice(keepIndex);
    }
  }

  private segmentGoverningBoundary(audioTime: number): ClockSegment | null {
    let selected: ClockSegment | null = null;
    for (const seg of this.segments) {
      if (seg.audioStartSeconds <= audioTime + TIME_EPSILON) {
        selected = seg;
      } else {
        break;
      }
    }
    return selected ?? (this.segments[0] ?? null);
  }

  private scheduleSongLoopWrap(params: {
    wrapAudioTime: number;
    loop: SongLoopRange;
    fromTimelineStep: number;
    toTimelineStep: number;
    unwrappedStep: number;
  }): SongLoopWrapEvent {
    const event: SongLoopWrapEvent = Object.freeze({
      wrapId: this.nextWrapId++,
      wrapAudioTime: params.wrapAudioTime,
      loopStartStep: params.loop.startStep,
      loopEndStep: params.loop.endStep,
      fromTimelineStep: params.fromTimelineStep,
      toTimelineStep: params.toTimelineStep,
      unwrappedStep: params.unwrappedStep,
    });
    this.pendingSongLoopWraps.push({ event, postWrapStepCommitted: false });
    this.callbacks.onSongLoopWrapScheduled?.(event);
    return event;
  }

  private markPostWrapStepCommitted(eventTime: number, unwrappedStep: number): void {
    for (const entry of this.pendingSongLoopWraps) {
      if (
        !entry.postWrapStepCommitted
        && entry.event.unwrappedStep === unwrappedStep
        && entry.event.wrapAudioTime <= eventTime + TIME_EPSILON
      ) {
        entry.postWrapStepCommitted = true;
      }
    }
  }

  private flushReachedSongLoopBoundaries(audioTime: number): void {
    const epoch = this.lifecycleEpoch;
    while (
      this.state.playing
      && this.lifecycleEpoch === epoch
      && this.pendingSongLoopWraps.length > 0
      && this.pendingSongLoopWraps[0].event.wrapAudioTime <= audioTime + TIME_EPSILON
    ) {
      const reached = this.pendingSongLoopWraps.shift()!;
      this.callbacks.onSongLoopBoundary?.(reached.event);
    }
  }

  private cancelAllPendingSongLoopWraps(reason: SongLoopWrapCancelReason): void {
    if (this.pendingSongLoopWraps.length === 0) return;
    const cancelled = this.pendingSongLoopWraps.splice(0);
    for (const entry of cancelled) {
      this.callbacks.onSongLoopWrapCancelled?.(Object.freeze({ ...entry.event, reason }));
    }
  }

  private popUncommittedPendingSongLoopWrap(): SongLoopWrapEvent | null {
    const tail = this.pendingSongLoopWraps[this.pendingSongLoopWraps.length - 1];
    if (!tail || tail.postWrapStepCommitted) return null;
    if (tail.event.wrapAudioTime <= this.lastCommittedEventTime + TIME_EPSILON) return null;
    this.pendingSongLoopWraps.pop();
    return tail.event;
  }

  private reconcileLoopChangeBoundary(
    reason: 'loop-change' | 'mode-change',
    epoch: number,
    boundaryTime: number,
  ): void {
    const nextActiveLoop = this.resolveActiveSongLoop();
    const uncommitted = this.popUncommittedPendingSongLoopWrap();
    if (uncommitted) {
      this.callbacks.onSongLoopWrapCancelled?.(Object.freeze({ ...uncommitted, reason }));
      if (!this.state.playing || this.lifecycleEpoch !== epoch) return;

      const atBoundary = this.evaluateClockAt(boundaryTime);
      this.replaceSegmentsFromBoundary(boundaryTime, {
        audioStartSeconds: boundaryTime,
        bpm: this.state.bpm,
        stepDurationSeconds: this.stepDurationSeconds,
        timelineStartStep: atBoundary.timelineSteps,
        unwrappedStartStep: atBoundary.unwrappedSteps,
        elapsedStartSeconds: atBoundary.elapsedAudioSeconds,
        songLoop: nextActiveLoop,
      });

      if (nextActiveLoop !== null && uncommitted.fromTimelineStep >= nextActiveLoop.endStep) {
        const wrapAudioTime = uncommitted.wrapAudioTime;
        const atWrap = this.evaluateClockAt(wrapAudioTime);
        this.nextTimelineStep = nextActiveLoop.startStep;
        this.replaceSegmentsFromBoundary(wrapAudioTime, {
          audioStartSeconds: wrapAudioTime,
          bpm: this.state.bpm,
          stepDurationSeconds: this.stepDurationSeconds,
          timelineStartStep: nextActiveLoop.startStep,
          unwrappedStartStep: uncommitted.unwrappedStep,
          elapsedStartSeconds: atWrap.elapsedAudioSeconds,
          songLoop: nextActiveLoop,
        });
        this.scheduleSongLoopWrap({
          wrapAudioTime,
          loop: nextActiveLoop,
          fromTimelineStep: uncommitted.fromTimelineStep,
          toTimelineStep: nextActiveLoop.startStep,
          unwrappedStep: uncommitted.unwrappedStep,
        });
      } else {
        this.nextTimelineStep = uncommitted.fromTimelineStep;
      }
      return;
    }

    const atBoundary = this.evaluateClockAt(boundaryTime);
    this.replaceSegmentsFromBoundary(boundaryTime, {
      audioStartSeconds: boundaryTime,
      bpm: this.state.bpm,
      stepDurationSeconds: this.stepDurationSeconds,
      timelineStartStep: atBoundary.timelineSteps,
      unwrappedStartStep: atBoundary.unwrappedSteps,
      elapsedStartSeconds: atBoundary.elapsedAudioSeconds,
      songLoop: nextActiveLoop,
    });
  }

  private reconcileUncommittedWrapsForTempoChange(epoch: number, nextStepSeconds: number): void {
    const tail = this.pendingSongLoopWraps[this.pendingSongLoopWraps.length - 1];
    if (!tail || tail.postWrapStepCommitted) return;
    if (tail.event.wrapAudioTime <= this.lastCommittedEventTime + TIME_EPSILON) return;

    const updatedWrapTime = this.nextEventTime;
    if (Math.abs(updatedWrapTime - tail.event.wrapAudioTime) <= TIME_EPSILON) return;

    const cancelled = this.pendingSongLoopWraps.pop()!.event;
    this.callbacks.onSongLoopWrapCancelled?.(Object.freeze({ ...cancelled, reason: 'tempo-change' }));
    if (!this.state.playing || this.lifecycleEpoch !== epoch) return;

    const activeLoop = this.resolveActiveSongLoop();
    const wrapLoop: SongLoopRange = activeLoop ?? Object.freeze({
      startStep: cancelled.loopStartStep,
      endStep: cancelled.loopEndStep,
    });
    const atWrap = this.evaluateClockAt(updatedWrapTime);
    this.replaceSegmentsFromBoundary(updatedWrapTime, {
      audioStartSeconds: updatedWrapTime,
      bpm: this.state.bpm,
      stepDurationSeconds: nextStepSeconds,
      timelineStartStep: cancelled.toTimelineStep,
      unwrappedStartStep: cancelled.unwrappedStep,
      elapsedStartSeconds: atWrap.elapsedAudioSeconds,
      songLoop: activeLoop,
    });
    this.scheduleSongLoopWrap({
      wrapAudioTime: updatedWrapTime,
      loop: wrapLoop,
      fromTimelineStep: cancelled.fromTimelineStep,
      toTimelineStep: cancelled.toTimelineStep,
      unwrappedStep: cancelled.unwrappedStep,
    });
  }

  private evaluateClockAt(audioTime: number): {
    timelineSteps: number;
    unwrappedSteps: number;
    elapsedAudioSeconds: number;
  } {
    const seg = this.segmentGoverningBoundary(audioTime);
    if (!seg) {
      return {
        timelineSteps: this.state.timelineSteps,
        unwrappedSteps: this.state.unwrappedSteps,
        elapsedAudioSeconds: this.state.elapsedAudioSeconds,
      };
    }

    const dt = Math.max(0, audioTime - seg.audioStartSeconds);
    const deltaSteps = dt / seg.stepDurationSeconds;
    const elapsedAudioSeconds = seg.elapsedStartSeconds + dt;
    const unwrappedSteps = seg.unwrappedStartStep + deltaSteps;
    const timelineDt = this.preStartTimelineLagActive && seg === this.segments[0]
      ? audioTime - seg.audioStartSeconds
      : dt;
    const rawTimeline = Math.max(0, seg.timelineStartStep + timelineDt / seg.stepDurationSeconds);

    let timelineSteps = rawTimeline;
    const loop = seg.songLoop;
    if (loop !== null && seg.timelineStartStep < loop.endStep - STEP_EPSILON) {
      if (rawTimeline >= loop.endStep - STEP_EPSILON) {
        const loopLength = loop.endStep - loop.startStep;
        const offset = (rawTimeline - loop.startStep) % loopLength;
        const normalized = offset < 0 ? offset + loopLength : offset;
        timelineSteps = normalized >= loopLength - STEP_EPSILON
          ? loop.startStep
          : loop.startStep + normalized;
      }
    }

    return { timelineSteps, unwrappedSteps, elapsedAudioSeconds };
  }

  private schedule = (): void => {
    if (!this.state.playing) return;
    const epoch = this.lifecycleEpoch;
    const horizon = this.context.currentTime + this.lookAheadSeconds;

    while (this.nextEventTime <= horizon) {
      this.flushReachedSongLoopBoundaries(this.context.currentTime);
      if (!this.state.playing || this.lifecycleEpoch !== epoch) return;

      const eventTime = this.nextEventTime;
      const preEmitSegment = this.segmentGoverningBoundary(eventTime);
      const preEmitLoop = preEmitSegment?.songLoop ?? null;

      // Handle live `setSongLoop` shrinking while a previously uncommitted
      // step index already sits at/beyond the newly active `loopEnd`.
      if (
        this.state.mode === 'song'
        && preEmitLoop !== null
        && this.nextTimelineStep >= preEmitLoop.endStep
      ) {
        const fromTimelineStep = this.nextTimelineStep;
        const wrappedStep = preEmitLoop.startStep;
        this.nextTimelineStep = wrappedStep;
        const atBoundary = this.evaluateClockAt(eventTime);
        this.replaceSegmentsFromBoundary(eventTime, {
          audioStartSeconds: eventTime,
          bpm: this.state.bpm,
          stepDurationSeconds: this.stepDurationSeconds,
          timelineStartStep: wrappedStep,
          unwrappedStartStep: this.nextUnwrappedStep,
          elapsedStartSeconds: atBoundary.elapsedAudioSeconds,
          songLoop: preEmitLoop,
        });
        this.firstStepPending = false;
        this.segmentEventAnchorTime = eventTime;
        this.segmentStepOffset = 0;
        this.scheduleSongLoopWrap({
          wrapAudioTime: eventTime,
          loop: preEmitLoop,
          fromTimelineStep,
          toTimelineStep: wrappedStep,
          unwrappedStep: this.nextUnwrappedStep,
        });
        if (!this.state.playing || this.lifecycleEpoch !== epoch) return;
      }

      const timelineStep = this.nextTimelineStep;
      const unwrappedStep = this.nextUnwrappedStep;
      const stepSegment = this.segmentGoverningBoundary(eventTime);
      const stepLoopActive = this.state.mode === 'song' && (stepSegment?.songLoop ?? null) !== null;
      const stepDurationSeconds = stepSegment?.stepDurationSeconds ?? this.stepDurationSeconds;

      if (!stepLoopActive && this.songEndSteps !== null && timelineStep >= this.songEndSteps) {
        this.finishAtSongEnd();
        return;
      }

      const stepWindowSteps = this.firstStepPending && this.firstStepRemainingFraction < 1 - STEP_EPSILON
        ? this.firstStepRemainingFraction
        : 1;
      const anchorTimelineStep = this.firstStepPending && this.firstStepRemainingFraction < 1 - STEP_EPSILON
        ? timelineStep + (1 - this.firstStepRemainingFraction)
        : timelineStep;
      const stepMeta: TransportStepMetadata = {
        timelineStep,
        anchorTimelineStep,
        windowSteps: stepWindowSteps,
        stepDurationSeconds,
        songLoop: stepLoopActive ? (stepSegment?.songLoop ?? null) : null,
      };

      this.markPostWrapStepCommitted(eventTime, unwrappedStep);
      this.callbacks.onStep?.(
        timelineStep % this.stepLoopLength,
        Math.floor(timelineStep / this.stepsPerBar) + 1,
        eventTime,
        unwrappedStep,
        stepMeta,
      );
      if (!this.state.playing || this.lifecycleEpoch !== epoch) return;

      this.lastCommittedEventTime = eventTime;
      this.lastCommittedUnwrappedStep = unwrappedStep;
      this.hasCommittedInSession = true;

      const currentStepSeconds = this.stepDurationSeconds;
      let upcomingEventTime: number;
      if (this.firstStepPending) {
        this.firstStepPending = false;
        this.segmentEventAnchorTime = eventTime + this.firstStepRemainingFraction * currentStepSeconds;
        this.segmentStepOffset = 0;
        upcomingEventTime = this.segmentEventAnchorTime;
      } else {
        this.segmentStepOffset += 1;
        upcomingEventTime = eventTime + currentStepSeconds;
      }

      const advancedTimelineStep = timelineStep + 1;
      const nextUnwrappedStep = unwrappedStep + 1;

      const activeLoop = stepLoopActive ? (stepSegment?.songLoop ?? null) : null;
      if (activeLoop !== null && timelineStep < activeLoop.endStep && advancedTimelineStep >= activeLoop.endStep) {
        const wrappedStart = activeLoop.startStep;
        const atWrap = this.evaluateClockAt(upcomingEventTime);
        this.nextTimelineStep = wrappedStart;
        this.nextUnwrappedStep = nextUnwrappedStep;
        this.nextEventTime = upcomingEventTime;
        this.replaceSegmentsFromBoundary(upcomingEventTime, {
          audioStartSeconds: upcomingEventTime,
          bpm: this.state.bpm,
          stepDurationSeconds: currentStepSeconds,
          timelineStartStep: wrappedStart,
          unwrappedStartStep: nextUnwrappedStep,
          elapsedStartSeconds: atWrap.elapsedAudioSeconds,
          songLoop: activeLoop,
        });
        this.segmentEventAnchorTime = upcomingEventTime;
        this.segmentStepOffset = 0;
        this.scheduleSongLoopWrap({
          wrapAudioTime: upcomingEventTime,
          loop: activeLoop,
          fromTimelineStep: advancedTimelineStep,
          toTimelineStep: wrappedStart,
          unwrappedStep: nextUnwrappedStep,
        });
        if (!this.state.playing || this.lifecycleEpoch !== epoch) return;
      } else {
        this.nextTimelineStep = advancedTimelineStep;
        this.nextUnwrappedStep = nextUnwrappedStep;
        this.nextEventTime = upcomingEventTime;
      }
    }

    this.updatePositionFromClock();
    if (!this.state.playing || this.lifecycleEpoch !== epoch) return;
    this.emitState();
    this.timerId = window.setTimeout(this.schedule, this.scheduleIntervalMs);
  };

  /**
   * Song Mode reached its real end: halt exactly on the end position instead
   * of wrapping. The last audible step is `songEndSteps - 1`; the reported
   * position is the first silent position after the arrangement.
   */
  private finishAtSongEnd(): void {
    const endBoundaryTime = this.nextEventTime;
    const atEnd = this.evaluateClockAt(endBoundaryTime);
    const endSteps = this.songEndSteps!;
    const endPositionSeconds = endSteps * this.stepDurationSeconds;

    this.lifecycleEpoch += 1;
    this.state.playing = false;
    if (this.timerId !== null) {
      window.clearTimeout(this.timerId);
      this.timerId = null;
    }
    this.cancelAllPendingSongLoopWraps('stop');
    this.segments = [];
    this.firstStepPending = false;
    this.preStartTimelineLagActive = false;
    this.state.timelineSteps = endSteps;
    this.state.unwrappedSteps = Math.max(this.state.unwrappedSteps, atEnd.unwrappedSteps, this.nextUnwrappedStep);
    this.state.elapsedAudioSeconds = Math.max(this.state.elapsedAudioSeconds, atEnd.elapsedAudioSeconds);
    this.applyTimelinePositionFields(endSteps, endPositionSeconds);
    this.callbacks.onSongEnd?.();
    this.emitState();
  }

  private updatePositionFromClock(): void {
    if (!this.state.playing) return;
    const now = this.context.currentTime;
    if (this.preStartTimelineLagActive && this.segments[0] && now >= this.segments[0].audioStartSeconds) {
      this.preStartTimelineLagActive = false;
    }
    this.flushReachedSongLoopBoundaries(now);
    if (!this.state.playing) return;
    this.compactSegments(now);
    const evaluated = this.evaluateClockAt(now);
    this.state.timelineSteps = evaluated.timelineSteps;
    this.state.unwrappedSteps = Math.max(this.state.unwrappedSteps, evaluated.unwrappedSteps);
    this.state.elapsedAudioSeconds = Math.max(this.state.elapsedAudioSeconds, evaluated.elapsedAudioSeconds);
    this.applyTimelinePositionFields(evaluated.timelineSteps);
  }

  private applyTimelinePositionFields(timelineSteps: number, explicitTimelineSeconds?: number): void {
    const seconds = explicitTimelineSeconds ?? timelineSteps * this.stepDurationSeconds;
    this.state.timelineSeconds = seconds;
    this.state.positionSeconds = seconds;
    this.updateMusicalPositionFromSteps(timelineSteps);
  }

  private updateMusicalPositionFromSteps(timelineSteps: number): void {
    const absoluteStep = Math.floor(Math.max(0, timelineSteps) + STEP_EPSILON);
    this.state.step = absoluteStep % this.stepLoopLength;
    this.state.bar = Math.floor(absoluteStep / this.stepsPerBar) + 1;
  }

  private emitState(): void { this.callbacks.onStateChange?.(this.state); }
}
