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

export interface TransportCallbacks {
  onStep?: (step: number, bar: number, audioTime: number, absoluteStep?: number) => void;
  onStateChange?: (state: Readonly<TransportState>) => void;
  /** Fired once when Song Mode reaches the end of the arrangement. */
  onSongEnd?: () => void;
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
      this.state.mode = mode;
      const now = this.context.currentTime;
      const boundaryTime = Math.max(
        now,
        this.lastCommittedEventTime,
        this.firstStepPending ? this.nextEventTime : -Infinity,
      );
      const atBoundary = this.evaluateClockAt(boundaryTime);
      this.replaceSegmentsFromBoundary(boundaryTime, {
        audioStartSeconds: boundaryTime,
        bpm: this.state.bpm,
        stepDurationSeconds: this.stepDurationSeconds,
        timelineStartStep: atBoundary.timelineSteps,
        unwrappedStartStep: atBoundary.unwrappedSteps,
        elapsedStartSeconds: atBoundary.elapsedAudioSeconds,
        songLoop: this.resolveActiveSongLoop(),
      });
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
      this.songLoop = next;
      const now = this.context.currentTime;
      const boundaryTime = Math.max(
        now,
        this.lastCommittedEventTime,
        this.firstStepPending ? this.nextEventTime : -Infinity,
      );
      const atBoundary = this.evaluateClockAt(boundaryTime);
      this.replaceSegmentsFromBoundary(boundaryTime, {
        audioStartSeconds: boundaryTime,
        bpm: this.state.bpm,
        stepDurationSeconds: this.stepDurationSeconds,
        timelineStartStep: atBoundary.timelineSteps,
        unwrappedStartStep: atBoundary.unwrappedSteps,
        elapsedStartSeconds: atBoundary.elapsedAudioSeconds,
        songLoop: this.resolveActiveSongLoop(),
      });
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
    this.state.playing = false;
    if (this.timerId !== null) {
      window.clearTimeout(this.timerId);
      this.timerId = null;
    }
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
      const beforeSeek = this.evaluateClockAt(now);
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
    const horizon = this.context.currentTime + this.lookAheadSeconds;

    while (this.nextEventTime <= horizon) {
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
      }

      const timelineStep = this.nextTimelineStep;
      const unwrappedStep = this.nextUnwrappedStep;
      const stepSegment = this.segmentGoverningBoundary(eventTime);
      const stepLoopActive = this.state.mode === 'song' && (stepSegment?.songLoop ?? null) !== null;

      if (!stepLoopActive && this.songEndSteps !== null && timelineStep >= this.songEndSteps) {
        this.finishAtSongEnd();
        return;
      }

      this.callbacks.onStep?.(
        timelineStep % this.stepLoopLength,
        Math.floor(timelineStep / this.stepsPerBar) + 1,
        eventTime,
        unwrappedStep,
      );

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
      } else {
        this.nextTimelineStep = advancedTimelineStep;
        this.nextUnwrappedStep = nextUnwrappedStep;
        this.nextEventTime = upcomingEventTime;
      }
    }

    this.updatePositionFromClock();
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

    this.state.playing = false;
    if (this.timerId !== null) {
      window.clearTimeout(this.timerId);
      this.timerId = null;
    }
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
    if (this.preStartTimelineLagActive && this.segments[0] && this.context.currentTime >= this.segments[0].audioStartSeconds) {
      this.preStartTimelineLagActive = false;
    }
    const evaluated = this.evaluateClockAt(this.context.currentTime);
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
