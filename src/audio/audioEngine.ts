import { mixerSoloAudibleIds } from './mixerSolo';
import { LiveInputMonitor } from './liveInputMonitor';
import { interpolateCurve } from './automation/curve';
import { AutomationScheduler, type AutomationScheduleWindow } from './automation/AutomationScheduler';
import {
  buildFxTargetBinding,
  buildTargetBindings,
  isSchedulerBackedAutomationTarget,
} from './automation/automationTargetBindings';
import { beatsPerBar, stepsPerBar, stepsToBeats, beatsToSeconds, secondsToBeats, SIXTEENTH_STEPS_PER_BEAT, LEGACY_TIME_SIGNATURE, resolveProjectTimeSignature, type TimeSignature } from '../music/musicalTime';
import { DEFAULT_SEVEN_EIGHT_GROUPING, isSevenEightGrouping, resolveMeterPulseLayout, resolveMetronomeClickLevel, type MeterPulseLayout, type SevenEightGrouping } from '../music/meterPulse';
import { captureBarNumbers, planCountInCapturePosition, resolveCountInBars, type CountInBars } from '../music/countIn';
import { CountInCancelledError, CountInScheduler, type CountInClickHandle, type CountInResult } from './countInScheduler';
import { DEFAULT_PUNCH_RECORDING, planPunchCapture, resolvePunchRecording, type PunchCapturePlan, type PunchRecordingSettings } from '../music/punchRecording';
import { normalizePlaylistLoopForPersistence, resolveSongLoopStepRange, type PlaylistLoopSettings, type SongLoopStepRange } from '../music/playlistLoop';
import { PunchCancelledError, PunchCaptureWindow, type PunchWindowResult } from './punchCaptureWindow';
import { scheduleMetronomeClick } from './metronomeClick';
import { arpStepSeconds, resolveArpNoteDurationSteps, resolveArpRateSteps } from './noteGate';
import {
  DEFAULT_TRANSPORT_LOOKAHEAD_SECONDS,
  MIN_SONG_LOOP_SEAM_FADE_SECONDS,
  SONG_LOOP_SEAM_RETIRE_MARGIN_SECONDS,
  STEADY_UNITY_SEAM_RAMP,
  cancelSeamFadeToUnity,
  computeConservativeConnectedInstanceBound,
  computeLaneCrossfadeDuration,
  computeLaneSilentTargetFadeDuration,
  computeLookaheadPendingWrapBound,
  scheduleSeamFadeIn,
  scheduleSeamFadeOut,
  type SongLoopClipInstance,
  type SongLoopSeamMetrics,
} from './songLoopClipSeam';
import { clipGainDbToLinear, normalizeClipGainDb } from './clipGain';
import { resolveInaudibleTakeClipIds } from './takeLaneManager';
import {
  createEqualPowerFadeCurve,
  resolveBlockingCompIssues,
  resolveTakeCompPlan,
  UNBOUNDED_COMP_MATERIAL,
  type TakeCompMaterial,
  type TakeCompSegment,
} from './takeCompRegions';

import { 
  Channel, 
  Note, 
  MixerTrack, 
  FxSlot, 
  PlaylistClip, 
  PlaylistTrack,
  Pattern,
  SynthParameters,
  AudioRecording,
  GrossBeatState,
  MasteringSuiteState,
  SidechainSettings,
  ChannelFreeze,
  ProjectMetadata
} from '../types/daw';
import {
  AudioClockTransport,
  TransportState,
  type SongLoopWrapCancelledEvent,
  type SongLoopWrapEvent,
  type TransportStepMetadata,
} from './transport';
import { findPatternForClip, isFullPatternPlaylistClip, resolvePlaylistClipChannels, resolveClipChannelContent, withPatternChannelContent, pitchBendValueAt, pitchBendEventsInStepWindow, pitchBendClipPatternStep, pitchBendLaneChangesInWindow, resolvePitchBendController, type PitchBendControllerCandidate, type ResolvedPitchBendController } from '../state/patternContent';
import {
  CHANNEL_FREEZE_MAX_SECONDS,
  CHANNEL_FREEZE_TAIL_SECONDS,
  CHANNEL_FREEZE_VERSION,
  isChannelFreezeSampleExact,
  analyzeChannelFreezeRender,
  collectChannelFreezeRenderClips,
  computeChannelFreezeFingerprint,
  getChannelFreezeBlocker,
  resolveActiveChannelFreezes,
  resolveChannelFreezeContentEndBars,
  type ChannelFreezeSource,
} from '../state/trackFreeze';
import {
  GROSS_BEAT_OPEN_GAIN,
  grossBeatAlternatingSteps,
  resolveGrossBeatGateGain,
} from './grossBeatGate';
import { LoudnessMeter } from './loudnessMeasurement';
import { TruePeakMeter } from './truePeak';
import { StereoFieldMeter, computeMidSideVectors } from './stereoMeasurement';
import { createMeasurementWindowPlanner, MeasurementWindowPlanner } from './masterMeasurementStream';
import { DEFAULT_MASTERING_SUITE_STATE, normalizeMasteringSuiteState } from './masteringState';
import { MasteringProcessor, type MasteringLimiterStatus } from './masteringProcessor';
import { resolveLimiterLatencySamples } from './masteringLimiter';
import type { AudioLatencyMetrics, MasterMeasurementSnapshot } from '../types/daw';
import { ChorusEffect } from './effects/ChorusEffect';
import { WetDryEffect } from './effects/WetDryEffect';
import { assertValidVst3EffectLatencySamples, assertVst3Effect, getVst3Bridge, type Vst3Effect, type Vst3Instrument, type Vst3ParameterChange } from './nativeVst3Types';
import { NativeVst3Runtime, NativeVst3OfflineRender, reportVst3, reconcileVst3Diagnostics } from './nativeVst3Runtime';
import { NativeVst3EffectRuntime, reportVst3MixerEffect, VST3_FX_PIPELINE_FRAMES } from './nativeVst3EffectRuntime';
import { computeMixerLatencyCompensation, MAX_MIXER_COMPENSATION_SECONDS, type MixerLatencyEdge } from './mixerLatencyCompensation';
import {
  ensureStreamTapModule,
  interleavedToAudioBuffer,
  isStreamedExportCancelled,
  OfflineStreamTap,
  planNativeEffectLevels,
  sliceInterleavedWindow,
  STREAM_CHUNK_FRAMES,
  STREAM_LOOKAHEAD_MARGIN_FRAMES,
  STREAM_TIMELINE_LOOKAHEAD_FRAMES,
  STREAM_WINDOW_FRAMES,
  StreamedContentWriter,
  StreamedPcmSources,
  StreamedVst3EffectSession,
  throwIfStreamedExportCancelled,
  type StreamedExportResult,
  type StreamedExportScratch,
  type StreamedExportTarget,
  type StreamedPcmSourceCounts,
  type StreamedSchedulingStats,
} from './streamedOfflineExport';
import { createInstrumentRegistry, InstrumentRegistry, InstrumentVoiceHandle, VoiceOrigin } from './instrumentRegistry';
import { clampPitchBendValue } from './instruments/legacyVoiceUtils';
import { MixerRoutingAdapter } from './mixerRoutingAdapter';
import { buildDryStemMixerTracks, buildWetStemMixerTracks, getDirectAuxSendSourceIds, getUpstreamMixerTrackIds } from './auxStemRouting';
import { renderIndependentPluckVoice } from './instruments/independentPluck';
import { renderSubtractiveSynthVoice } from './instruments/subtractiveSynth';
import { renderWavetableVoice } from './instruments/wavetableSynth';
import { renderFmSynthVoice } from './instruments/fmSynth';
import { renderSamplerVoice } from './instruments/sampler';
import { renderDrumPadVoice } from './instruments/drumPad';
import { renderGrandPianoVoice, renderRhodesVoice, renderOrganVoice, renderPluckedGuitarVoice, renderStringsVoice, renderPizzicatoVoice, renderBrassVoice, renderMarimbaVoice } from './instruments/legacyAcoustic';
import { renderAcid303Voice, renderReeseBassVoice, render808SubVoice, renderSupersawVoice, renderAmbientPadVoice, renderVoxChoirVoice, renderChiptuneVoice } from './instruments/legacySynth';
import {
  MidiOutputScheduler,
  shouldSuppressInternalChannelAudio,
  shouldTransmitExternalMidi,
  type MidiAccessStateSnapshot,
  type MidiAccessStatus,
  type MidiCleanupReason,
  type MidiOutputPortLike,
  type MidiOutputUsability,
} from './midiOutputScheduler';
import {
  channelVolumeFromNormalized,
  clampProjectSwing,
  filterCutoffFromNormalized,
  filterResonanceFromNormalized,
  fxMixFromNormalized,
  masterOutputGainFromNormalized,
  mixerVolumeFromNormalized,
  panFromNormalized,
  pitchFromNormalized,
  swingOffsetSecondsForStep,
  arpStrumSecondsForVoice
} from './parameterScaling';
import { isRackChannelAudible } from './midiMappingRuntime';
import { derivePlaylistLaneMutes, isClipLaneMuted } from './playlistLaneMutes';
import { isFxParamLiveUpdatableByName } from './fxLiveSync';
import { createEffect, translateSlotParamToFxName } from './liveFxChainHardening';
import type { AudioEffect } from './effects/AudioEffect';
import {
  formatFxSlotTargetId,
  fxTargetIdBelongsToTrack,
  resolveFxParameterUpdate,
  resolveFxSlot,
} from './fxParameterControl';
import { resolveFxParameterSpec } from './fxParameterContract';
import { fullPatternEventsInWindow } from './fullPatternSchedule';
import {
  audioDeviceManager,
  hasActiveRecordingSession,
  type AudioDeviceManagerSnapshot,
} from './audioDeviceManager';
import {
  type AudioLatencyPreference,
  type AudioPreferences,
  type RequestedSampleRate,
  SYSTEM_DEFAULT_DEVICE_ID,
  normalizeAudioLatencyPreference,
  normalizeRequestedSampleRate,
} from '../state/audioPreferences';

export interface AudioEngineDiagnostics {
  initialized: boolean;
  contextState: AudioContextState | 'uninitialized';
  unexpectedlyClosed: boolean;
  requestedSampleRate: RequestedSampleRate;
  actualSampleRate: number | null;
  sampleRateMatched: boolean;
  sampleRateMismatchNotice: string | null;
  latencyHint: AudioLatencyPreference;
  latencyMetrics: AudioLatencyMetrics | null;
  activeOutputDeviceId: string;
  reconfigureBlockedReason: string | null;
  isReconfiguring: boolean;
  lastReconfigureError: string | null;
}

export interface AudioContextReconfigureResult {
  ok: boolean;
  requestedSampleRate: RequestedSampleRate;
  actualSampleRate: number;
  sampleRateMatched: boolean;
  sampleRateMismatchNotice: string | null;
  latencyHint: AudioLatencyPreference;
  contextState: AudioContextState;
}
import { audioBufferToWav } from './wavEncoder';
import {
  SIDECHAIN_DETECTOR_PROCESSOR,
  SIDECHAIN_DETECTOR_SOURCE,
} from './sidechainDetectorWorklet';
import {
  SIDECHAIN_MODE_LEVEL_DETECTED,
  amountToMaxReductionDb,
  hasSidechainFeedbackCycle,
  normalizeSidechainSettings,
  resolveSidechainMode,
} from './sidechainCompression';

// Phase 1F: the legacy 4/4 grid (LEGACY_TIME_SIGNATURE) remains the DEFAULT
// for the pure resolvers below — missing/unsupported project meters must keep
// the historic behaviour. Runtime paths that know the project meter pass it
// explicitly, and the engine instance uses its resolved `this.meter` bar size.
// There is deliberately no fixed STEPS_PER_BAR runtime constant any more.

/** True when the meter is the legacy 4/4 grid. */
const isLegacyMeter = (meter: TimeSignature): boolean => meter[0] === 4 && meter[1] === 4;

// A freshly-created OfflineAudioContext otherwise schedules its first source at
// frame zero. Real-time playback gives the master graph an initialization lead
// before the transport's first note; the live capture experiment measured a
// mastering-only first-event transient that disappeared after 100 ms of silence.
// This lead-in lets the offline mastering graph settle and is trimmed from the
// returned AudioBuffer so project timing and export duration remain unchanged.
const OFFLINE_MASTERING_PREROLL_SECONDS = 0.1;

// Phase 6C (issue #56): a Song-master export renders this much extra timeline
// past the song end so the release/reverb/delay remainder of the final musical
// events can decay naturally instead of being hard-truncated at the song
// boundary (the FL Studio "leave remainder" behavior). The rendered tail is
// trimmed back to the actual decay point (see resolveOfflineTailFrameCount),
// so exports grow only by the tail the user can hear. Bounded by design:
// feedback networks that would ring longer than this are still cut, but only
// after 4 s of decay instead of at the exact song boundary.
const OFFLINE_RENDER_TAIL_SECONDS = 4;
// −80 dBFS. The instrument release envelopes ramp to 1e-4 and digital silence
// is exactly 0, so the scan finds the true end of the audible remainder.
const OFFLINE_TAIL_SILENCE_THRESHOLD = 1e-4;
// Kept past the last audible sample so the cut never lands mid-decay.
const OFFLINE_TAIL_TRIM_MARGIN_FRAMES = 512;

/**
 * Frame count for the returned Song-master export: the song window plus the
 * rendered tail trimmed back to where the audio decayed to silence. Never
 * shorter than the song window (the export always covers the full project
 * timeline) and never longer than song window + rendered tail cap. Pure
 * function of the rendered PCM so repeated exports stay byte-identical.
 */
const resolveOfflineTailFrameCount = (
  renderedBuffer: AudioBuffer,
  /**
   * First frame of project content in the rendered buffer. Before Phase 9B this
   * was exactly the mastering preroll; it is now the preroll **plus the real
   * limiter latency**, so the scan measures the exported timeline rather than
   * the delay the limiter added to it.
   */
  contentStartFrame: number,
  songFrameCount: number,
  tailFrameCount: number,
): number => {
  const contentEndFrame = contentStartFrame + songFrameCount + tailFrameCount;
  let lastAudibleFrame = -1;
  for (let channelIndex = 0; channelIndex < renderedBuffer.numberOfChannels; channelIndex += 1) {
    const data = renderedBuffer.getChannelData(channelIndex);
    for (let frame = contentEndFrame - 1; frame >= contentStartFrame; frame -= 1) {
      if (Math.abs(data[frame]) > OFFLINE_TAIL_SILENCE_THRESHOLD) {
        if (frame > lastAudibleFrame) lastAudibleFrame = frame;
        break;
      }
    }
  }
  if (lastAudibleFrame < 0) return songFrameCount;
  const audibleContentFrames = lastAudibleFrame - contentStartFrame + 1;
  return Math.min(
    songFrameCount + tailFrameCount,
    Math.max(songFrameCount, audibleContentFrames + OFFLINE_TAIL_TRIM_MARGIN_FRAMES),
  );
};

export { isRackChannelAudible };

export type MidiEventPayload = {
  type: 'noteOn' | 'noteOff' | 'cc' | 'pitchBend' | 'deviceState';
  note?: number;
  velocity?: number;
  cc?: number;
  value?: number;
  midiChannel?: number;
  /** For `deviceState` events: the Web MIDI port state (`connected`/`disconnected`). */
  deviceState?: string;
  deviceId?: string;
};

export interface InternalMidiMessageEvent {
  data: Uint8Array | number[];
}

/**
 * The arrangement endpoint reported to the Song-end callback: the transport's
 * continuous position at the moment Song Mode halts on its real end, in both
 * seconds and sixteenth steps, so the project owner can close time-based
 * captures (e.g. a MIDI take) exactly on the end instead of sampling a
 * playhead that a later restart may already have moved.
 */
export interface SongEndPosition {
  positionSeconds: number;
  positionSteps: number;
}

interface PendingSongLoopWrapPlan {
  readonly event: SongLoopWrapEvent;
  readonly incomingInstances: SongLoopClipInstance[];
  readonly outgoingRetirements: Array<{
    readonly instance: SongLoopClipInstance;
    readonly retireAtAudioTime: number;
  }>;
  readonly previousTailSlots: Map<string, SongLoopClipInstance[] | undefined>;
}

interface ClipSeamScheduleContext {
  readonly originWrapId: number | null;
  readonly slotKey?: string;
  readonly seamFadeInSec?: number;
  readonly fadeInHandledBySeam?: boolean;
  readonly isCompSegment?: boolean;
  readonly collector?: SongLoopClipInstance[];
}

interface WindowWithWebKitAudio extends Window {
  OfflineAudioContext?: typeof OfflineAudioContext;
  webkitAudioContext?: typeof AudioContext;
  webkitOfflineAudioContext?: typeof OfflineAudioContext;
}

interface ChainedAudioNode extends AudioNode {
  _chainEnd?: AudioNode;
}

function setChainEnd<T extends AudioNode>(node: T, chainEnd: AudioNode): T {
  (node as ChainedAudioNode)._chainEnd = chainEnd;
  return node;
}

function getChainEnd(node: AudioNode): AudioNode {
  return (node as ChainedAudioNode)._chainEnd ?? node;
}

export type OfflineRenderScope = 'song' | 'pattern';
export type OfflineRenderProgress = (progress: number, status: string) => void;

/** Phase 10H: one frozen channel's audio in the graph for the current take / render. */
interface FreezeSourceEntry {
  /** `null` when the take started past the end of the render. */
  source: AudioBufferSourceNode | null;
  /** Live mute / solo gate; connected to the input of the channel's mixer track. */
  gain: GainNode;
  mixerTrackId: number;
  audioBufferId: string;
}

/** Phase 10H: result of `AudioEngine.renderChannelFreeze`; nothing is published yet. */
export interface ChannelFreezeRender {
  buffer: AudioBuffer;
  /** The record to attach once `buffer` is durable, minus its asset id. */
  freeze: Omit<ChannelFreeze, 'audioBufferId'>;
  peak: number;
}

interface NativeVst3OfflineEffectPass {
  overrides: Map<string, AudioBuffer>;
  captureKey?: string;
  captureChannelStart: number;
  preserveAlignment: boolean;
  expectedFrameCount?: number;
  startTimeSeconds?: number;
  /** Phase 10G: this pass exchanges its PCM in bounded windows (see `OfflineStreamPass`). */
  stream?: OfflineStreamPass;
}

/**
 * Phase 10G — one streamed pass of the production offline renderer.
 *
 * The pass is the ordinary single-`OfflineAudioContext` render with the
 * ordinary up-front scheduler. Its render target is a throw-away mono buffer;
 * the audio that matters crosses the context boundary in bounded windows:
 * already-processed VST3 effect PCM (`overrides`) is scheduled one window
 * ahead, the signal in front of the effects of this pass (`captures`) and the
 * finished master (`master`) are read through AudioWorklet taps.
 */
interface OfflineStreamCapture {
  trackId: number;
  slotId: string;
  name: string;
  effect: Vst3Effect;
  scratch: StreamedExportScratch;
  tap?: OfflineStreamTap;
  upstream?: AudioNode;
}
interface OfflineStreamOverride {
  trackId: number;
  scratch: StreamedExportScratch;
  bus?: GainNode;
  /** A later override on the same track replaced this one's whole downstream path. */
  superseded?: boolean;
}
interface OfflineStreamPass {
  signal?: AbortSignal;
  captures: Map<string, OfflineStreamCapture>;
  overrides: Map<string, OfflineStreamOverride>;
  /** Present only in the pass that renders the finished master. */
  master?: { write: (interleaved: Float32Array) => Promise<void> };
  masterTap?: OfflineStreamTap;
  /** Length of this pass's offline context; set when the context is created. */
  totalFrames: number;
  onWindow?: (renderedFrames: number, totalFrames: number) => void;
  /** Filled by the pass. */
  windows: number;
  contentFrames?: number;
  nativeInstruments: number;
  scheduling?: StreamedSchedulingStats;
  /** PCM sources this pass started and released (VST3 instrument blocks and processed-effect windows). */
  pcmSources?: StreamedPcmSourceCounts;
}

/**
 * The timeline of a streamed pass. `scheduleBefore` runs the production step
 * scheduler for every step that starts before `horizonSeconds` (context time)
 * and has not been scheduled yet.
 */
interface OfflineStreamTimeline {
  totalSteps: number;
  scheduleBefore(horizonSeconds: number): void;
  /** Steps scheduled so far. */
  scheduledSteps(): number;
  /** Scheduled steps that start at or after `positionSeconds` (context time). */
  pendingSteps(positionSeconds: number): number;
}

/** The arguments of a streamed production export (`renderTimelineOfflineStreamed`). */
export interface StreamedTimelineRequest {
  channels: Channel[];
  clips: PlaylistClip[];
  mixerTracks: MixerTrack[];
  bpm: number;
  totalBars: number;
  sampleRate?: number;
  includeMixerFx?: boolean;
  renderScope?: OfflineRenderScope;
  onProgress?: OfflineRenderProgress;
  patternLengthSteps?: number;
  playlistTracks?: PlaylistTrack[];
  minimumDurationSeconds?: number;
  patterns?: Pattern[];
  outputStage?: 'master' | 'pre-master';
}
const mixerFxRuntimeKey = (trackId: number, slotId: string) => `${trackId}:${slotId}`;

/**
 * Project-owned data that the live scheduler is allowed to receive while a
 * playback take is running. The engine deliberately does not accept the
 * complete React state object: these are the only collections consumed by
 * real-time playback and each is cloned at the synchronization boundary.
 */
export interface PlaybackStateUpdate {
  channels?: Channel[];
  clips?: PlaylistClip[];
  mixerTracks?: MixerTrack[];
  /**
   * Playlist lane rows whose `mute` flag belongs to the live take. A muted lane
   * silences the pattern and audio clips placed on it without touching the
   * mixer insert they route to, so lanes sharing an insert stay independent.
   */
  playlistTracks?: PlaylistTrack[];
  /**
   * Declared `Pattern.lengthSteps` of the pattern Pattern Mode is playing. It is
   * project state like the collections above, so a 16 <-> 32 length change made
   * while the transport runs moves the loop boundary of the active take instead
   * of waiting for a restart. Song Mode ignores it (bar-grid scheduling).
   */
  patternLengthSteps?: number;
  /**
   * Independent patterns: the project's patterns, whose stored
   * `channelContent` Song Mode pattern clips play (the selected pattern's
   * content is the live channel content above). A selection change arrives as
   * one update carrying both `channels` and `patterns`, so the arrangement
   * never hears a half-swapped state.
   */
  patterns?: Pattern[];
}

export interface MixerChannel {
  /** Direct producer input; all instruments, clips, and source panners connect here. */
  input: GainNode;
  /** Summing point for the compensated direct path and routed child tracks. */
  mixInput: GainNode;
  /** Per-channel compensation on direct producers before the local FX chain. */
  directCompensation?: DelayNode;
  /** Target used by the MixerRoutingAdapter for routed child buses. */
  routingInput: AudioNode;
  output: GainNode;
  duckingGain: GainNode;
  soloGate?: GainNode;
  initialized?: boolean;
  panner: StereoPannerNode | GainNode;
  analyser: AnalyserNode;
  fxNodes: AudioNode[];
  sidechain?: SidechainSettings;
  /**
   * Phase 64 — the post-fader metering tap, declared so `MixerRoutingAdapter`
   * can re-attach it after a routing rebuild clears the output's edges.
   * `analyser` is the tap; it is never part of the audible signal path.
   */
  meterTap?: AudioNode;
  /**
   * Phase 88 — per-source post-fader aux send gains. Each entry is
   * `output -> GainNode(amount) -> target.input`. Stored on the source
   * channel so `disconnectOutputs` / `syncAuxSends` can recreate the edge
   * after a bus rebuild without leaking. The map key is the target track id.
   */
  auxSendGains?: Map<number, GainNode>;
  /** Per-send delay nodes align post-fader aux paths at their destination bus. */
  auxSendDelays?: Map<number, DelayNode>;
  /**
   * Phase 9A — leaf taps that must survive a routing rebuild, in addition to
   * `meterTap`. `MixerRoutingAdapter` clears every edge out of `output` when it
   * re-routes a bus, so the level-detected sidechain detector (which listens to
   * the source track's post-fader output) is registered here and re-attached
   * exactly like the metering analyser. Taps are leaves: reconnecting them never
   * changes the audible routing.
   */
  taps?: AudioNode[];
  /** Phase 9A — the attached level detector, absent in note-triggered mode. */
  sidechainDetector?: SidechainDetectorHandle;
}

/**
 * Phase 9A — live handle for one destination channel's level detector.
 *
 * `node` is an `AudioWorkletNode` fed from the source channel's post-fader
 * output. Its single mono output is the computed ducking gain, wired through a
 * unity `control` gain into `duckingGain.gain`. The intrinsic value of that
 * AudioParam is 0 while a detector is attached, so the destination is
 * attenuated by exactly the detected envelope.
 */
export interface SidechainDetectorHandle {
  node: AudioWorkletNode;
  /** Unity control gain between the worklet output and the ducking AudioParam. */
  control: GainNode;
  sourceTrackId: number;
  connectedParam: AudioParam;
  /** The AudioNode whose output feeds the detector, so teardown can drop the edge. */
  sourceOutput: AudioNode;
}

export interface SidechainDetectorSnapshot {
  trackId: number;
  sourceTrackId: number;
  /** Last measured gain reduction in dB, reported by the audio thread. */
  reductionDb: number;
}

export interface ChannelPannerEntry {
  panner: StereoPannerNode | GainNode;
  mixerTrackId: number;
  destination: AudioNode;
  pan: number;
}

const isPlaybackRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * Playback automation mutates the isolated active channel/mixer objects. To
 * merge a project edit without erasing those transient values, compare the
 * incoming project value with the last project value received by playback:
 * unchanged project fields keep their active value, while changed fields are
 * copied in. This keeps project edits authoritative without ever sharing a
 * project object with the renderer.
 */
const playbackValuesEqual = (left: unknown, right: unknown): boolean => {
  if (Object.is(left, right)) return true;
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false;
    return left.every((value, index) => playbackValuesEqual(value, right[index]));
  }
  if (isPlaybackRecord(left) || isPlaybackRecord(right)) {
    if (!isPlaybackRecord(left) || !isPlaybackRecord(right)) return false;
    const leftKeys = Object.keys(left);
    const rightKeys = Object.keys(right);
    if (leftKeys.length !== rightKeys.length) return false;
    return leftKeys.every(key => Object.prototype.hasOwnProperty.call(right, key) && playbackValuesEqual(left[key], right[key]));
  }
  return false;
};

/**
 * Phase 10B + Phase 80: a per-track edit where the only fields that changed
 * are a subset of `slot.mix` and `slot.params` values for previously-known,
 * enabled slots. Used during a live take to skip the full FX chain rebuild
 * and route the new values directly to the live AudioEffect's AudioParams.
 *
 * A `params` change is live-routable ONLY when the change is finite numeric
 * and the AudioEffect's setParameter contract accepts the name; the
 * live-bridge registry silently refuses anything else. Any structural
 * change (new slot, removed slot, enabled/disabled change, type change,
 * name change) returns `false` so the safe fall-back (a full rebuild via
 * `updateMixerTrack`) handles it instead.
 */
interface TrackLiveFxDiff {
  onlyLiveUpdatableChanged: boolean;
  mixChanges: Array<{ slotId: string; mix: number }>;
  /**
   * Each entry is a single AudioParam that the live AudioEffect accepts
   * for the named slot — i.e. the value was finite and the AudioParam
   * name maps to a real contract entry. The live-bridge path consumes
   * these; values that the bridge refuses are dropped (the project
   * state is still authoritative for the next chain rebuild).
   */
  paramChanges: Array<{ slotId: string; paramName: string; value: number }>;
}

function trackLiveUpdatableChanged(previous: MixerTrack, next: MixerTrack): TrackLiveFxDiff {
  const mixChanges: Array<{ slotId: string; mix: number }> = [];
  const paramChanges: Array<{ slotId: string; paramName: string; value: number }> = [];
  if (previous.id !== next.id) return { onlyLiveUpdatableChanged: false, mixChanges, paramChanges };
  if (previous.fxSlots.length !== next.fxSlots.length) return { onlyLiveUpdatableChanged: false, mixChanges, paramChanges };
  const previousById = new Map(previous.fxSlots.map(slot => [slot.id, slot]));
  for (const nextSlot of next.fxSlots) {
    const prevSlot = previousById.get(nextSlot.id);
    if (!prevSlot) return { onlyLiveUpdatableChanged: false, mixChanges, paramChanges };
    if (prevSlot.type !== nextSlot.type) return { onlyLiveUpdatableChanged: false, mixChanges, paramChanges };
    if (prevSlot.enabled !== nextSlot.enabled) return { onlyLiveUpdatableChanged: false, mixChanges, paramChanges };
    // Detect changed params (numeric only — string/boolean params are
    // not in the live contract).
    const prevParams = (prevSlot.params ?? {}) as Record<string, unknown>;
    const nextParams = (nextSlot.params ?? {}) as Record<string, unknown>;
    const allKeys = new Set<string>([...Object.keys(prevParams), ...Object.keys(nextParams)]);
    for (const key of allKeys) {
      const prevValue = prevParams[key];
      const nextValue = nextParams[key];
      if (playbackValuesEqual(prevValue, nextValue)) continue;
      // Phase 80: only the AudioParam-updatable families accept live
      // param edits. The contract registry (FX_PARAMETER_FAMILIES) is
      // the source of truth; we import it dynamically to avoid the
      // module-load cycle between fxParameterContract and audioEngine.
      const liveUpdatable = isFxParamLiveUpdatableByName(nextSlot.type, key);
      if (!liveUpdatable) return { onlyLiveUpdatableChanged: false, mixChanges, paramChanges };
      if (typeof nextValue !== 'number' || !Number.isFinite(nextValue)) continue;
      paramChanges.push({ slotId: nextSlot.id, paramName: key, value: nextValue });
    }
    if (prevSlot.mix !== nextSlot.mix) {
      mixChanges.push({ slotId: nextSlot.id, mix: nextSlot.mix });
    }
  }
  const topLevelKeys: ReadonlyArray<keyof MixerTrack> = ['name', 'color', 'volume', 'pan', 'mute', 'solo', 'peakL', 'peakR', 'sidechain', 'routingTargetId', 'sends', 'auxSends', 'isAux'];
  const optionalKeys = ['height', 'armedForRecord'];
  for (const key of optionalKeys) {
    if (!playbackValuesEqual((previous as any)[key], (next as any)[key])) {
      return { onlyLiveUpdatableChanged: false, mixChanges, paramChanges };
    }
  }
  for (const key of topLevelKeys) {
    if (!playbackValuesEqual((previous as any)[key], (next as any)[key])) {
      return { onlyLiveUpdatableChanged: false, mixChanges, paramChanges };
    }
  }
  return {
    onlyLiveUpdatableChanged: mixChanges.length > 0 || paramChanges.length > 0,
    mixChanges,
    paramChanges,
  };
}

const mergePlaybackProjectEdits = (
  activeValue: unknown,
  previousProjectValue: unknown,
  nextProjectValue: unknown
): unknown => {
  if (playbackValuesEqual(nextProjectValue, previousProjectValue)) return activeValue;

  if (isPlaybackRecord(activeValue) && isPlaybackRecord(previousProjectValue) && isPlaybackRecord(nextProjectValue)) {
    const merged = structuredClone(activeValue) as Record<string, unknown>;
    const keys = new Set([...Object.keys(previousProjectValue), ...Object.keys(nextProjectValue)]);

    for (const key of keys) {
      const hadPreviousValue = Object.prototype.hasOwnProperty.call(previousProjectValue, key);
      const hasNextValue = Object.prototype.hasOwnProperty.call(nextProjectValue, key);
      if (!hasNextValue) {
        if (hadPreviousValue) delete merged[key];
        continue;
      }
      if (!hadPreviousValue) {
        merged[key] = structuredClone(nextProjectValue[key]);
        continue;
      }
      if (playbackValuesEqual(nextProjectValue[key], previousProjectValue[key])) continue;

      merged[key] = mergePlaybackProjectEdits(
        activeValue[key],
        previousProjectValue[key],
        nextProjectValue[key]
      );
    }
    return merged;
  }

  return structuredClone(nextProjectValue);
};

/**
 * Deterministic PRNG used by the offline reverb-impulse generator.
 *
 * `Math.random()` is non-seeded, so an offline convolution reverb would produce
 * a different tail on every export and the regression suite could not detect a
 * DSP regression from a sample mismatch. A small linear congruential generator
 * is sufficient for an impulse response: only amplitude distribution matters,
 * and any reproducible noise source with reasonable autocorrelation works.
 */
function createSeededRandom(seed: number): () => number {
  // Park-Miller LCG constants: a well-known deterministic 31-bit PRNG.
  const a = 16807;
  const m = 2147483647;
  let state = Math.abs(Math.floor(seed)) % m;
  if (state === 0) state = 1;
  return () => {
    state = (a * state) % m;
    return (state - 1) / (m - 1);
  };
}

/**
 * The musical extent of a channel's content: the furthest **onset** position
 * (not end position), rounded up to whole bars of the supplied meter.
 *
 * NOTE TAILS MUST NOT CHANGE MUSICAL LOOP/PATTERN EXTENT.  A note starting at
 * 15.75 with duration 1 (ending at 16.75) does not push a 16-step content
 * extent to 32.  The note's gate/tail still sounds at its onset and plays for
 * its legitimate duration, but the loop boundary remains determined by onset
 * positions and the step array alone.
 *
 * `patternLengthSteps` overrides content when supplied (Pattern mode uses the
 * declared pattern length; Song mode / bounce leave it undefined).
 *
 * Phase 1F/1I: `meter` sets the bar size the extent rounds up to — 16 steps
 * for the default legacy 4/4, 12 for 3/4 or mechanical 6/8, and 14 for 7/8.
 * A DECLARED pattern length in a non-legacy meter is kept as an absolute step
 * quantity (never re-rounded onto the new bar grid), because `Pattern.lengthSteps`
 * must not be silently reinterpreted when the meter changes.
 */
export function resolvePlayableContentLengthSteps(
  channel?: Channel,
  patternLengthSteps?: number,
  meter: TimeSignature = LEGACY_TIME_SIGNATURE
): number {
  const barSteps = stepsPerBar(meter);
  const declared = typeof patternLengthSteps === 'number' && Number.isFinite(patternLengthSteps) && patternLengthSteps > 0;
  if (!channel) {
    if (!declared) return barSteps;
    // Legacy 4/4 keeps its historic whole-bar rounding; other supported meters
    // treat the declared length as absolute steps.
    return isLegacyMeter(meter)
      ? Math.max(1, Math.ceil(patternLengthSteps / barSteps)) * barSteps
      : Math.max(1, Math.ceil(patternLengthSteps));
  }

  if (declared && !isLegacyMeter(meter)) {
    // The declared pattern length is authoritative and absolute; channel data
    // beyond it is ignored exactly the way legacy Pattern mode ignores it.
    return Math.max(1, Math.ceil(patternLengthSteps));
  }

  let maxStep = 0;

  if (declared) {
    maxStep = Math.max(maxStep, patternLengthSteps);
  }

  if (Array.isArray(channel.steps) && channel.steps.length > 0) {
    maxStep = Math.max(maxStep, channel.steps.length);
  }

  // Onset positions only — note tails must not expand the loop extent.
  if (Array.isArray(channel.notes) && channel.notes.length > 0) {
    for (const note of channel.notes) {
      if (typeof note.start === 'number' && Number.isFinite(note.start) && note.start >= 0) {
        maxStep = Math.max(maxStep, note.start);
      }
    }
  }

  const bars = Math.max(1, Math.ceil(maxStep / barSteps));
  return bars * barSteps;
}

/**
 * Pattern Mode loops over the declared length of the pattern that is playing.
 *
 * `Pattern.lengthSteps` is authoritative when supplied: channel data may be
 * longer because reducing a pattern length intentionally preserves hidden steps
 * and piano-roll notes, but those events are ignored until the declared length
 * is extended again. This gives an exact 0..15 -> 0 or 0..31 -> 0 boundary and
 * prevents a padded `Channel.steps` array from silently overriding the pattern.
 *
 * The content-derived branch is the compatibility fallback for legacy/internal
 * callers that do not have a Pattern model. Content extent uses **onset**
 * positions only — note tails must not expand the loop (Phase 1E invariant).
 *
 * Song Mode clip repetition and bounce both use `resolvePlayableContentLengthSteps`
 * directly, which applies the same onset-only rule.
 */
export function resolvePatternLoopLengthSteps(
  channels: Channel[],
  patternLengthSteps?: number,
  meter: TimeSignature = LEGACY_TIME_SIGNATURE
): number {
  if (typeof patternLengthSteps === 'number' && Number.isFinite(patternLengthSteps) && patternLengthSteps > 0) {
    return resolvePlayableContentLengthSteps(undefined, patternLengthSteps, meter);
  }

  let loopLengthSteps = resolvePlayableContentLengthSteps(undefined, undefined, meter);
  for (const channel of channels) {
    loopLengthSteps = Math.max(loopLengthSteps, resolvePlayableContentLengthSteps(channel, undefined, meter));
  }
  return loopLengthSteps;
}

/** Shared clip loop policy for Song scheduling and MIDI. Legacy loops remain content-derived. */
export function resolvePlaylistClipLoopLengthSteps(
  patterns: readonly Pattern[] | undefined,
  clip: PlaylistClip,
  channel: Channel,
  meter: TimeSignature = LEGACY_TIME_SIGNATURE
): number {
  if (isFullPatternPlaylistClip(clip)) {
    return resolvePatternLoopLengthSteps([], findPatternForClip(patterns, clip)?.lengthSteps, meter);
  }
  return resolvePlayableContentLengthSteps(
    withPatternChannelContent(channel, resolveClipChannelContent(patterns, clip, channel)), undefined, meter
  );
}

/**
 * Fractional `Note.start` onsets are real project data: Piano Roll chord
 * stamping writes a per-note strum offset in fractional steps, "Strum Chords"
 * writes `step + idx * 0.04`, and MIDI import quantises to quarter steps. The
 * scheduler fires one event per step boundary, so an onset belongs to the
 * boundary at or before it and its fractional remainder is a displacement from
 * that boundary — `4.25` sounds a quarter of a step after the step-4 boundary.
 *
 * Returns the displacement in steps for an onset that belongs to `currentStep`,
 * or `null` when the onset does not belong to this step at all (it is earlier,
 * later, or unusable). Integer onsets therefore resolve to a displacement of
 * exactly `0`, which keeps their historic timing byte-identical, and an onset
 * can only ever belong to one step, so it cannot be triggered twice.
 */
export function noteOnsetOffsetSteps(start: unknown, currentStep: number): number | null {
  if (typeof start !== 'number' || !Number.isFinite(start) || start < 0) return null;
  const offsetSteps = start - currentStep;
  return offsetSteps >= 0 && offsetSteps < 1 ? offsetSteps : null;
}

/**
 * Phase 1K — what a finished count-in promises the recorder.
 *
 * `captureTime` is the exact audio-clock frame where the prepared PCM capture begins;
 * `captureBar`/`clipStartBar` are the musical position that moment corresponds
 * to, so the take can be placed on the playlist at the exact bar recording
 * began on. Cancelling the count-in rejects with `CountInCancelledError` and
 * no capture must happen at all — that is what keeps count-in clicks (and any
 * pre-roll) out of the recorded take.
 */
export interface RecordingCountInResult extends CountInResult {
  readonly bars: CountInBars;
  /** 1-based transport bar where capture begins. */
  readonly captureBar: number;
  /** 0-based playlist `startBar` the recorded clip must be placed at. */
  readonly clipStartBar: number;
}

export { CountInCancelledError, PunchCancelledError };

/**
 * Phase 1L — one armed punch take.
 *
 * The engine runs the SAME count-in scheduler Phase 1K introduced, but plans it
 * backwards from the punch-in: the pre-roll occupies the bars immediately
 * before punch-in, so the count-in's capture moment IS the punch-in and no
 * pre-roll audio can enter the take. `phase` distinguishes the two halves of
 * the take because their cancellation rules differ — a stop or a seek kills
 * either, while the arrangement running out only kills a take that has not
 * started capturing yet (an armed window already ends at the project end).
 */
export interface PunchRecordingSession {
  /** The musical window that was armed, including the project-end rule. */
  readonly plan: PunchCapturePlan;
  /** Audio-clock moment capture began (the punch-in moment). */
  readonly captureTime: number;
  /**
   * Resolves exactly when capture must stop (punch-out) and rejects with
   * `PunchCancelledError` when the take is aborted. The caller owns the
   * recorder: it starts `RecordingEngine` after the session resolves and stops
   * it when `punchOut` resolves.
   */
  readonly punchOut: Promise<PunchWindowResult>;
}

class AudioEngine {
  private nativeInstruments = new NativeVst3Runtime();
  /**
   * Read-only so acceptance tooling can verify that enabling input monitoring
   * preserved already-prepared native sessions instead of tearing them down.
   */
  public readonly nativeMixerEffects = new NativeVst3EffectRuntime(() => {
    this.stop();
  });
  private nativeOffline: NativeVst3OfflineRender | null = null;
  /**
   * Phase 10H — Track Freeze. Channels whose frozen render replaces their
   * instrument in the current Song take or Song render, keyed by channel id.
   * Resolved by `refreshChannelFreezes` from the same project data the take
   * plays; empty in Pattern mode. One map decides both halves of the swap: a
   * channel in it gets a frozen-audio source and no sequenced voices, a channel
   * outside it gets voices and no source.
   */
  private activeChannelFreezes: Map<string, ChannelFreeze> = new Map();
  /**
   * Lead-in the next `renderTimelineOffline` call must use when the mastering
   * stage does not already add one. Set only by `renderChannelFreeze`, read and
   * cleared synchronously at the top of that call.
   */
  private pendingOfflineLeadInSeconds = 0;
  /**
   * VST3 channels whose plug-in is being loaded mid-take because the channel
   * stopped playing its frozen audio. Their sequenced notes wait for the load.
   */
  private nativeResumingChannelIds: Set<string> = new Set();
  /** Channels the most recent offline render played from frozen audio (diagnostics / tests). */
  private lastOfflineFrozenChannelIds: string[] = [];
  private freezeSources: Map<string, FreezeSourceEntry> = new Map();
  /** > 0 only while `triggerCurrentStep` is dispatching sequenced notes. */
  private sequencerDispatchDepth = 0;
  private nativeVst3OfflineEffectPass: NativeVst3OfflineEffectPass | null = null;
  private nativeVst3OfflineTapMerger: ChannelMergerNode | null = null;
  private nativeFxOfflineBatchHeld = false;
  private nativePlayGeneration = 0;
  private nativePreparing = false;

  /** Preparation is an explicit async stage; built-in voice scheduling stays synchronous. */
  public async prepareVst3Channel(channel: Channel): Promise<void> {
    if (this.shouldBlockLiveMutation()) throw new Error('Wait for the current offline render before loading a VST3 instrument.');
    this.init();
    const context = this.getContext();
    const destination = this.getOrCreateChannelPanner(channel) ?? this.getOrCreateMixerChannel(channel.mixerTrackId).input;
    await this.nativeInstruments.prepare(channel, context, destination);
  }
  public async editVst3Parameters(channel: Channel, changes: Vst3ParameterChange[], isCurrent: () => boolean, publish: (instrument: Vst3Instrument) => void) {
    if (this.shouldBlockLiveMutation() || this.nativePreparing) throw new Error('Wait for offline rendering/native playback preparation before editing native parameters.');
    this.init();
    const destination = this.getOrCreateChannelPanner(channel) ?? this.getOrCreateMixerChannel(channel.mixerTrackId).input;
    return this.nativeInstruments.edit(channel, changes, this.getContext(), destination, isCurrent, publish);
  }
  public reconcileNativeInstruments(channels: Channel[]) {
    const internalChannels = channels.filter(ch => !shouldSuppressInternalChannelAudio(ch));
    reconcileVst3Diagnostics(internalChannels);
    if (this.shouldBlockLiveMutation()) return;
    if (this.nativePreparing) {
      void this.releaseNativeInstruments();
      this.transport?.stop(false);
      return;
    }
    if (this.nativeInstruments?.reconcile(internalChannels)) this.nativePlayGeneration++;
  }
  public discardPreparedVst3Channel(channel: Channel) { this.nativeInstruments.closeIfMatches(channel); }
  public releaseNativeInstruments(): Promise<void> {
    this.nativePreparing = false;
    this.nativePlayGeneration++;
    const stopPromise = Promise.all([this.nativeInstruments?.stop() ?? Promise.resolve(), this.nativeMixerEffects.stop()]).then(() => undefined);
    this.resetMixerLatencyCompensation();
    return stopPromise;
  }

  private resetMixerLatencyCompensation(): void {
    if (this.isOfflineRendering || !this.ctx || (this.ctx as AudioContext).state === 'closed' || !this.mixerChannels.has(0)) return;
    try {
      for (const [, channel] of this.mixerChannels) {
        this.syncDirectMixerCompensation(channel, 0);
        if (channel.auxSendDelays?.size) {
          for (const targetId of [...channel.auxSendDelays.keys()]) {
            const target = this.mixerChannels.get(targetId);
            if (target) this.syncAuxSendCompensation(channel, target, targetId, 0);
            else {
              try { channel.auxSendDelays.get(targetId)?.disconnect(); } catch (_) {}
              channel.auxSendDelays.delete(targetId);
            }
          }
        }
      }
      if (this.mixerRoutingAdapter && this.mixerRoutingChannelMap === this.mixerChannels) {
        const currentRoutes = this.mixerRoutingAdapter.getRoutes()
          .filter(route => route.trackId !== 0 && this.mixerChannels.has(route.trackId) && this.mixerChannels.has(route.targetId));
        this.mixerRoutingAdapter.syncRoutes(currentRoutes, new Map());
        this.restoreAuxSendConnections();
      }
    } catch {
      // Best-effort teardown when releasing native sessions on a closing/mocked graph.
    }
  }
  public async flushNativeLiveForTest() { await this.nativeInstruments.flushLive(); }

  public isOfflineRendering = false;
  private offlineRenderLeaseHeld = false;
  private renderingPreMaster = false;
  private offlineRenderCompleteCallback: (() => void) | null = null;
  private offlineRenderOperationDepth = 0;
  private liveSampleBuffersDuringOfflineRender: Map<string, AudioBuffer> | null = null;
  private liveProjectSampleBufferIdsDuringOfflineRender: Set<string> | null = null;
  private liveSessionSampleBufferIdsDuringOfflineRender: Set<string> | null = null;
  private liveCtx: AudioContext | null = null;
  private ctx: AudioContext | null = null;
  private transport: AudioClockTransport | null = null;
  private playbackGeneration = 0;
  private masterGain: GainNode | null = null;
  private masteringProcessor: MasteringProcessor | null = null;
  private masteringState: MasteringSuiteState = structuredClone(DEFAULT_MASTERING_SUITE_STATE);
  private masterAnalyser: AnalyserNode | null = null;
  private grossBeatNode: GainNode | null = null;
  /**
   * Phase 45 master metering tap. The splitter below is fed from the master
   * *output* node — `masteringProcessor.output` when the mastering stage exists,
   * otherwise `grossBeatNode` — so the independent L/R measurement is taken
   * after every stage of the master chain, which is what
   * `getMasterLoudnessMetrics` promises its callers.
   *
   * `masterAnalyser` above stays exactly where it was (it down-mixes to mono,
   * which is fine for the spectrum the mixer already reads); the splitter below
   * is what makes an independent L/R measurement possible. The L/R analysers are
   * leaves, mirroring the working per-channel analyser, so nothing about the
   * audible graph changes.
   */
  private masterSplitter: ChannelSplitterNode | null = null;
  private masterAnalyserL: AnalyserNode | null = null;
  private masterAnalyserR: AnalyserNode | null = null;
  /**
   * The node the measurement splitter is currently hanging off — the master
   * output (`masteringProcessor.output`, or `grossBeatNode` when no mastering
   * stage exists).
   *
   * A splitter's own `disconnect()` clears only what the splitter *feeds*; it
   * cannot remove the edge that feeds the splitter. Disposal therefore has to
   * disconnect this node from the splitter explicitly, otherwise every rebuild
   * leaves the master output feeding a discarded splitter.
   */
  private masterMeasurementSource: AudioNode | null = null;
  private loudnessMeter: LoudnessMeter | null = null;
  private truePeakMeter: TruePeakMeter | null = null;
  private stereoFieldMeter: StereoFieldMeter | null = null;
  private measurementPlanner: MeasurementWindowPlanner = createMeasurementWindowPlanner();
  private measurementPumping = false;
  private measurementTimerId: ReturnType<typeof setInterval> | null = null;
  private measurementScratch: { left: Float32Array; right: Float32Array } | null = null;
  private mixerChannels: Map<number, MixerChannel> = new Map();
  /**
   * Phase 9A — one worklet-module load per AudioContext. Live playback and each
   * offline render own their own context, so the module is loaded per context
   * and the promise is cached here; a failed load is cached as `false` (the
   * engine then runs with no detector rather than pretending to duck).
   */
  private sidechainWorkletLoads = new WeakMap<BaseAudioContext, Promise<boolean>>();
  /** Phase 9A — last measured gain reduction per destination track, in dB. */
  private sidechainReductionDb = new Map<number, number>();
  /** Phase 9A — UI meter subscribers for genuinely measured detector output. */
  private sidechainReductionListeners = new Set<(snapshot: SidechainDetectorSnapshot) => void>();
  /** Guards one-time warnings when a detector cannot be created. */
  private sidechainDetectorWarningIssued = false;
  private channelPanners: Map<string, ChannelPannerEntry> = new Map();
  private mixerRoutingAdapter: MixerRoutingAdapter | null = null;
  private mixerRoutingChannelMap: Map<number, MixerChannel> | null = null;

  /**
   * Phase 81: per-track slot-effect maps, populated by `rebuildTrackFxChain`.
   * Keys are track IDs, values are Maps of slot.id → AudioEffect (the WetDry
   * wrapper or inner effect).
   *
   * This map is the single owner of the FX-chain lifecycle, not a cache that
   * something else may also own: `rebuildTrackFxChain` and
   * `removeMixerChannel` are its only writers, and the native live
   * parameter/mix update paths read it before anything else. The legacy
   * `installLiveFxChainHardening` detects it and installs its parameter-delivery
   * registry *without* replacing either lifecycle method — the registry then
   * reads through to this map, so a caller that installs the patch reaches the
   * same AudioParams without moving the lifecycle out of this class.
   */
  private __fxSlotEffectMaps: Map<number, Map<string, AudioEffect>> = new Map();

  private grossBeatState: GrossBeatState = {
    enabled: false,
    mix: 1.0,
    // Phase 57: the only Gross Beat behaviour the engine implements is a
    // 16-step amplitude gate on the master bus. There is no time, pitch or
    // tape state to carry.
    gateSteps: grossBeatAlternatingSteps(),
  };

  private activeVoices: Map<string, InstrumentVoiceHandle> = new Map();
  /**
   * Explicit origin per active voice (pitch-bend S2), keyed by the same
   * `voiceId` as `activeVoices`. This is the ONLY classification the bend
   * dispatch consults: a pattern bend lane reaches voices tagged `'pattern'`
   * and nothing else, regardless of `midiChannel`. Entries are removed
   * everywhere `activeVoices` entries are removed.
   */
  private activeVoiceOrigins: Map<string, VoiceOrigin> = new Map();
  /**
   * Pitch-bend S3: last bend value scheduled per channel by the Pattern/Song
   * controller, so a step whose value is unchanged schedules no redundant
   * retune. Cleared at every transport boundary (`stopActivePlaybackAudio`:
   * start/stop/pause/seek/song-end) and around offline renders, so entering
   * or seeking into the middle of a song always evaluates the lane from the
   * transport position instead of trusting a pre-seek value.
   */
  private pitchBendLastAppliedByChannel: Map<string, number> = new Map();
  /** Per-voice post-envelope channel volume trim so live `Channel.volume` and `channel_vol` automation modulate sustaining voices without double-scaling. */
  private activeVoiceChannelVolumes: Map<string, { channelId: string; baseVolume: number; gainNode: GainNode }> = new Map();
  /** Renderer handles currently participating in drum-pad choke groups. */
  private activeDrumPadVoices: Map<number, Map<string, InstrumentVoiceHandle>> = new Map();
  /** Buffer sources of the active take's playlist audio; cancelled by stop/pause/seek. */
  private activeClipSources: Set<AudioBufferSourceNode> = new Set();
  /** Playlist lane row each active clip source was started from, so a live lane mute can cancel exactly that lane's audio. */
  private activeClipSourceLanes: Map<AudioBufferSourceNode, number> = new Map();
  /** Channel Rack channel ID each channel-affiliated active clip source was started from. */
  private activeClipSourceChannels: Map<AudioBufferSourceNode, string> = new Map();
  /** Per-clip post-fade channel volume trim for channel-affiliated audio clips. */
  private activeClipChannelVolumes: Map<AudioBufferSourceNode, { channelId: string; baseVolume: number; gainNode: GainNode }> = new Map();
  /** Phase 16B Stage 2: explicit per-instance lifecycle & seam registry. */
  private nextClipInstanceId = 1;
  private activeClipInstances: Map<AudioBufferSourceNode, SongLoopClipInstance> = new Map();
  /** Latest scheduled future/active pass per clip slot (`clip.id`); never rolled backward on `onSongLoopBoundary`. */
  private scheduledClipTailBySlot: Map<string, SongLoopClipInstance[]> = new Map();
  /** Currently audible pass per clip slot (`clip.id`), updated on initial start/retrigger and `onSongLoopBoundary`. */
  private audibleClipBySlot: Map<string, SongLoopClipInstance[]> = new Map();
  /** Chronological queue of pending Song-mode loop wraps (`wrapAudioTime > now` until boundary flush). */
  private pendingSongLoopWrapsOrder: SongLoopWrapEvent[] = [];
  /** Per-wrap clip plans keyed by `wrapId`. */
  private pendingSongLoopWrapPlans: Map<number, PendingSongLoopWrapPlan> = new Map();
  /** Outgoing wrap instances waiting to cross `retireAtAudioTime` before disconnection. */
  private pendingClipRetirements: Array<{ instance: SongLoopClipInstance; retireAtAudioTime: number }> = [];
  /** Clip IDs already scheduled at `W` by `onSongLoopWrapScheduled` so `triggerCurrentStep` does not duplicate at `loopStart`. */
  private wrapScheduledStartsByUnwrappedStep: Map<number, { wrapId: number; clipIds: Set<string> }> = new Map();
  /** Playlist lane rows muted for the active take; enforced before clips reach their mixer insert. */
  private playlistLaneMutes: Set<number> = new Set();
  /** Phase 1M — clip IDs of take-group members that are not the active take. Refreshed when clips change. */
  private inaudibleTakeClipIds: Set<string> | null = null;
  private sampleBuffers: Map<string, AudioBuffer> = new Map();
  /** Project-owned ids are replaced atomically at the project replacement boundary. */
  private projectOwnedSampleBufferIds: Set<string> = new Set();
  /** Buffers deliberately resident outside the active project (imports, previews, internal aliases). */
  private sessionSampleBufferIds: Set<string> = new Set();
  private impulseResponses: Map<string, AudioBuffer> = new Map();
  private readonly instrumentRegistry: InstrumentRegistry;

  // Recording
  private mediaStream: MediaStream | null = null;
  private mediaRecorder: MediaRecorder | null = null;
  private recordedChunks: Blob[] = [];
  private recordingAnalyser: AnalyserNode | null = null;

  // MIDI
  private midiAccess: MIDIAccess | null = null;
  private midiAccessStatus: MidiAccessStatus = 'uninitialized';
  private midiAccessError: string | null = null;
  private midiListeners: ((e: MidiEventPayload) => void)[] = [];
  /** Input IDs already reported disconnected; cleared when that port reconnects. */
  private readonly disconnectedMidiInputIds = new Set<string>();
  private readonly midiOutputScheduler: MidiOutputScheduler;
  private midiShutdownListenersInstalled = false;

  constructor() {
    // All built-in voices now enter through one registry boundary. The voice
    // implementations remain unchanged; this phase separates dispatch from
    // audio generation so a future external instrument can implement the same
    // contract without another growing instrumentType switch.
    this.instrumentRegistry = createInstrumentRegistry({
      vst3: (context) => this.nativeOffline ? this.nativeOffline.render(context) : this.nativeInstruments.render(context),
      drumpad: renderDrumPadVoice,
      fmsynth: renderFmSynthVoice,
      fm_bell: renderFmSynthVoice,
      grand_piano: renderGrandPianoVoice,
      rhodes_epiano: renderRhodesVoice,
      hammond_organ: renderOrganVoice,
      nylon_guitar: renderPluckedGuitarVoice,
      harpsichord: renderPluckedGuitarVoice,
      strings_ensemble: renderStringsVoice,
      pizzicato_strings: renderPizzicatoVoice,
      cinematic_brass: renderBrassVoice,
      acid_303: renderAcid303Voice,
      reese_bass: renderReeseBassVoice,
      slap_bass: renderReeseBassVoice,
      sub_808: render808SubVoice,
      supersaw_lead: renderSupersawVoice,
      ambient_pad: renderAmbientPadVoice,
      vox_choir: renderVoxChoirVoice,
      marimba_bell: renderMarimbaVoice,
      chiptune_8bit: renderChiptuneVoice,
      independent_pluck: renderIndependentPluckVoice,
      minisynth: renderSubtractiveSynthVoice,
      wavetable: renderWavetableVoice,
      sampler: renderSamplerVoice,
    }, renderSubtractiveSynthVoice, ['vst3']);
    this.midiOutputScheduler = new MidiOutputScheduler({
      getOutputs: () => (this.midiAccess?.outputs as unknown as Map<string, MidiOutputPortLike>) ?? null,
      getOutputTimestamp: () =>
        this.ctx && typeof (this.ctx as AudioContext).getOutputTimestamp === 'function'
          ? (this.ctx as AudioContext).getOutputTimestamp()
          : null,
    });
    this.installMidiShutdownListeners();
  }

  private installMidiShutdownListeners(): void {
    if (this.midiShutdownListenersInstalled) return;
    if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return;
    this.midiShutdownListenersInstalled = true;
    const handleShutdown = () => {
      this.shutdownMidiOutputs();
    };
    window.addEventListener('pagehide', handleShutdown);
    window.addEventListener('beforeunload', handleShutdown);
  }

  /** True while a timeline render owns the shared engine's mutable audio state. */
  public isOfflineRenderLeaseHeld(): boolean {
    return this.offlineRenderLeaseHeld;
  }

  /**
   * Registers the callback invoked once an offline timeline render has released
   * the render lease — on success and on failure, after the live graph and a
   * previously running take have been restored.
   *
   * The lease deliberately discards every live mutation issued while the offline
   * graph owns the engine (Phase 50/51): a live write must never reach the frozen
   * take. The other half of that contract is the owner's: whatever the user
   * changed in the project document while the export ran has to be re-published
   * to the live engine when the lease ends, otherwise playback keeps the
   * pre-render tempo/swing/mixer while the UI shows the new values. The engine
   * cannot re-publish project state itself, so it reports the release and the
   * project document's owner answers with the authoritative state.
   */
  public setOfflineRenderCompleteCallback(callback: (() => void) | null): void {
    this.offlineRenderCompleteCallback = callback;
  }

  private notifyOfflineRenderComplete(): void {
    const callback = this.offlineRenderCompleteCallback;
    if (!callback) return;
    try {
      callback();
    } catch (error) {
      // A failed re-publication must not turn a finished export into a failure.
      console.error('[Apex Studio] Offline render completion handler failed', error);
    }
  }

  /** Renderer-owned graph work is allowed; live callers remain fenced out. */
  private shouldBlockLiveMutation(): boolean {
    return this.offlineRenderLeaseHeld && this.offlineRenderOperationDepth === 0;
  }

  private withOfflineRenderOperation<T>(operation: () => T): T {
    this.offlineRenderOperationDepth += 1;
    try {
      return operation();
    } finally {
      this.offlineRenderOperationDepth -= 1;
    }
  }

  /** Set for the duration of a streamed offline pass; see `offlineBuiltParamValue`. */
  private offlineBuiltParamValues: WeakMap<AudioParam, number> | null = null;
  private isReconfiguringContext = false;
  private contextUnexpectedlyClosed = false;
  private lastReconfigureError: string | null = null;
  private lastSampleRateMismatchNotice: string | null = null;
  private detachContextStateListener: (() => void) | null = null;
  private detachRecordingStreamMonitor: (() => void) | null = null;
  private externalActiveOperationCheck: (() => string | null) | null = null;
  private audioContextReconfiguredCallback: (() => void) | null = null;
  private audioEngineStateListeners = new Set<() => void>();
  private lastKnownMixerTracks: Map<number, MixerTrack> = new Map();
  private lastKnownChannelsById: Map<string, Channel> = new Map();
  private masterVolumeValue = 1.0;
  private detachDeviceManagerBridge: (() => void) | null = null;

  public readonly liveInputMonitor = new LiveInputMonitor();

  /** Only existing insert producer inputs are eligible; master/returns are never monitor destinations. */
  /**
   * Deterministic key of everything `updateMixerTrack` would build from, or null
   * when the track cannot be compared. Used to tell a genuinely unchanged Mixer
   * track from one whose graph state is absent or stale.
   */
  private mixerTrackGraphKey(track: MixerTrack): string | null {
    const serialize = (value: unknown): unknown => {
      if (Array.isArray(value)) return value.map(serialize);
      if (ArrayBuffer.isView(value)) {
        return [value.constructor.name, Array.from(value as unknown as ArrayLike<number>)];
      }
      if (value instanceof ArrayBuffer) return ['ArrayBuffer', value.byteLength];
      if (value && typeof value === 'object') {
        const source = value as Record<string, unknown>;
        return Object.keys(source).sort().reduce<Record<string, unknown>>((accumulator, key) => {
          accumulator[key] = serialize(source[key]);
          return accumulator;
        }, {});
      }
      return typeof value === 'number' && !Number.isFinite(value) ? String(value) : value;
    };
    try {
      return JSON.stringify(serialize(track));
    } catch {
      return null;
    }
  }

  /**
   * True when this track's live Mixer graph already matches `track`, so enabling
   * input monitoring can leave the running chain alone: its built-in FX
   * instances and live state, effect tails, routing and latency compensation all
   * stay as they are. Anything genuinely absent or stale returns false - no
   * channel yet, a changed setting, an incomparable track, or an enabled native
   * insert that is not actually prepared (a withheld track is stale even when
   * its settings match).
   */
  private isMixerGraphCurrent(track: MixerTrack, context: BaseAudioContext): boolean {
    if (!this.mixerChannels.has(track.id)) return false;
    const known = this.lastKnownMixerTracks.get(track.id);
    if (!known) return false;
    const knownKey = this.mixerTrackGraphKey(known);
    const currentKey = this.mixerTrackGraphKey(track);
    if (knownKey === null || currentKey === null || knownKey !== currentKey) return false;
    return track.fxSlots.every(slot => slot.type !== 'vst3' || !slot.enabled ||
      this.nativeMixerEffects.isPrepared(track.id, slot.id, context, slot.vst3Effect));
  }

  public async startLiveInputMonitoring(trackId: number, tracks: readonly MixerTrack[] = [...this.lastKnownMixerTracks.values()]): Promise<void> {
    if (this.shouldBlockLiveMutation() || this.isOfflineRendering || this.isReconfiguringContext) {
      return Promise.reject(new Error('Wait for audio rendering/reconfiguration before enabling monitoring.'));
    }
    const track = tracks.find(candidate => candidate.id === trackId);
    if (!track || trackId === 0 || track.isAux) {
      return Promise.reject(new Error('Select an existing Mixer insert (not Master or an aux return).'));
    }
    if (['active', 'starting'].includes(this.liveInputMonitor.getSnapshot().status)) {
      throw new Error('Disable the existing input monitor before assigning another insert.');
    }
    this.init();
    const context = this.ctx as AudioContext;
    const snapshot = structuredClone([...tracks]);
    return this.liveInputMonitor.start(context, this.getOrCreateMixerChannel(trackId).input, trackId, async isCurrent => {
      // Preserve a Mixer graph that is already live. Enabling monitoring while
      // the transport is playing must not stop prepared native VST3 sessions or
      // rebuild built-in FX chains: that would drop plugin state and effect
      // tails mid-song. `ensureTracksPrepared` prepares only what is genuinely
      // absent or stale, so an unprepared or failed native insert still throws
      // and is never silently bypassed with a dry path.
      if (snapshot.some(track => track.fxSlots.some(slot => slot.enabled && slot.type === 'vst3'))) {
        await this.nativeMixerEffects.ensureTracksPrepared(snapshot, context);
      }
      if (!isCurrent()) return;
      // Only build graph state that is absent or stale. Tracks that already
      // match keep their transport position, live FX state, routing and latency
      // compensation exactly as they are.
      const staleTracks = snapshot.filter(track => !this.isMixerGraphCurrent(track, context));
      for (const mixerTrack of staleTracks) this.updateMixerTrack(mixerTrack);
      if (staleTracks.length > 0) this.syncMixerRouting(snapshot);
    });
  }

  public startDeviceMonitoring(): Promise<AudioDeviceManagerSnapshot> {
    if (!this.detachDeviceManagerBridge) {
      this.detachDeviceManagerBridge = audioDeviceManager.subscribe(() => {
        this.emitAudioEngineState();
      });
    }
    return audioDeviceManager.initializePassiveMonitoring();
  }

  public stopDeviceMonitoring(): void {
    this.liveInputMonitor.stop();
    this.detachDeviceManagerBridge?.();
    this.detachDeviceManagerBridge = null;
    audioDeviceManager.disposeMonitoring();
  }

  public setExternalActiveOperationCheck(check: (() => string | null) | null): void {
    this.externalActiveOperationCheck = check;
  }

  public setAudioContextReconfiguredCallback(callback: (() => void) | null): void {
    this.audioContextReconfiguredCallback = callback;
  }

  public subscribeAudioEngineState(listener: () => void): () => void {
    this.audioEngineStateListeners.add(listener);
    return () => {
      this.audioEngineStateListeners.delete(listener);
    };
  }

  private emitAudioEngineState(): void {
    for (const listener of this.audioEngineStateListeners) {
      try {
        listener();
      } catch (error) {
        console.error('[Apex Studio] Audio engine state listener failed', error);
      }
    }
  }

  public isAudioRecordingActive(): boolean {
    const legacyActive =
      this.mediaRecorder !== null && this.mediaRecorder.state !== 'inactive';
    return legacyActive || hasActiveRecordingSession();
  }

  public getAudioReconfigureBlockReason(): string | null {
    if (this.isReconfiguringContext) {
      return 'Audio engine reconfiguration is already in progress.';
    }
    if (this.isOfflineRendering || this.offlineRenderLeaseHeld) {
      return 'Offline audio export/rendering is running. Wait for rendering to finish before reconfiguring the audio engine.';
    }
    if (this.nativePreparing) {
      return 'Native VST3 preparation is in progress. Wait for plugin initialization to finish before reconfiguring the audio engine.';
    }
    if (this.isPlaybackActive()) {
      return 'Stop transport playback before changing sample rate or latency preferences.';
    }
    if (this.isCountInRunning()) {
      return 'Cancel active recording count-in before reconfiguring the audio engine.';
    }
    if (this.isPunchTakeActive()) {
      return 'Cancel armed or active punch recording before reconfiguring the audio engine.';
    }
    if (this.isAudioRecordingActive()) {
      return 'Stop active microphone audio recording before reconfiguring the audio engine.';
    }
    const externalReason = this.externalActiveOperationCheck?.() ?? null;
    if (externalReason) {
      return externalReason;
    }
    return null;
  }

  public canReconfigureAudioContext(): boolean {
    return this.getAudioReconfigureBlockReason() === null;
  }

  private buildAudioContextOptions(overridePrefs?: Partial<AudioPreferences>): AudioContextOptions {
    const prefs = {
      ...audioDeviceManager.getPreferences(),
      ...overridePrefs,
    };
    const latencyHint = normalizeAudioLatencyPreference(prefs.latencyHint);
    const requestedSampleRate = normalizeRequestedSampleRate(prefs.sampleRate);
    const options: AudioContextOptions = { latencyHint };
    if (requestedSampleRate !== 'default') {
      options.sampleRate = requestedSampleRate;
    } else if (
      (globalThis as typeof globalThis & { desktopApp?: { smokeTest?: boolean } }).desktopApp?.smokeTest === true
    ) {
      // The explicit packaged smoke launch pins the realtime measurement to the
      // requested 48 kHz reference; ordinary sessions continue using the device default.
      options.sampleRate = 48000;
    }
    return options;
  }

  private constructRawAudioContext(overridePrefs?: Partial<AudioPreferences>): AudioContext {
    const hostWindow = (typeof window !== 'undefined' ? window : globalThis) as unknown as typeof globalThis & WindowWithWebKitAudio;
    const AudioContextClass = hostWindow.AudioContext || hostWindow.webkitAudioContext;
    if (!AudioContextClass) {
      throw new Error('Web Audio API (AudioContext) is not supported in this runtime.');
    }
    const options = this.buildAudioContextOptions(overridePrefs);
    return new AudioContextClass(options);
  }

  private attachLiveContextLifecycle(
    ctx: AudioContext,
    requestedRate?: RequestedSampleRate,
    options: { skipAutoOutputRouting?: boolean } = {},
  ): void {
    this.detachContextStateListener?.();
    this.detachContextStateListener = null;
    this.contextUnexpectedlyClosed = false;

    const effectiveRequested =
      requestedRate ?? audioDeviceManager.getPreferences().sampleRate;
    if (effectiveRequested !== 'default' && ctx.sampleRate !== effectiveRequested) {
      this.lastSampleRateMismatchNotice = `Requested ${effectiveRequested.toLocaleString()} Hz, but the audio hardware/runtime opened at ${ctx.sampleRate.toLocaleString()} Hz.`;
    } else {
      this.lastSampleRateMismatchNotice = null;
    }

    const onStateChange = () => {
      if (this.ctx !== ctx) return;
      if (ctx.state === 'closed' && !this.isReconfiguringContext) {
        this.contextUnexpectedlyClosed = true;
      }
      this.emitAudioEngineState();
    };

    if (typeof ctx.addEventListener === 'function') {
      ctx.addEventListener('statechange', onStateChange);
      this.detachContextStateListener = () => {
        try {
          ctx.removeEventListener('statechange', onStateChange);
        } catch {
          // Best-effort cleanup.
        }
      };
    } else if ('onstatechange' in ctx) {
      ctx.onstatechange = onStateChange;
      this.detachContextStateListener = () => {
        if (ctx.onstatechange === onStateChange) {
          ctx.onstatechange = null;
        }
      };
    }

    // Always bind the newly attached or replaced live context first, even when a
    // non-default output device is configured.
    audioDeviceManager.bindAudioContext(ctx);

    if (!options.skipAutoOutputRouting) {
      const preferredOutputId = audioDeviceManager.getPreferredOutputDeviceId();
      if (preferredOutputId !== SYSTEM_DEFAULT_DEVICE_ID) {
        void audioDeviceManager
          .applyOutputDeviceToContext(ctx, preferredOutputId, { persist: true })
          .finally(() => this.emitAudioEngineState());
      }
    }
  }

  private createAudioContext(): AudioContext {
    const prefs = audioDeviceManager.getPreferences();
    const created = this.constructRawAudioContext(prefs);
    this.attachLiveContextLifecycle(created, prefs.sampleRate);
    return created;
  }

  private buildLiveGraphOnCurrentContext(options: { awaitWorklets?: boolean } = {}): Promise<void> | void {
    if (!this.ctx) return;
    const ctx = this.ctx;

    // Master bus with the master amplitude gate
    this.masterGain = ctx.createGain();
    this.masterGain.gain.value = this.masterVolumeValue;
    this.grossBeatNode = ctx.createGain();
    this.masterAnalyser = ctx.createAnalyser();
    this.masterAnalyser.fftSize = 512;
    this.masterAnalyser.smoothingTimeConstant = 0.8;

    this.masteringProcessor?.dispose();
    // Lightweight test/fallback contexts may not implement the full Web Audio DSP API.
    // Keep those contexts usable with a transparent master path; real browser AudioContext
    // supports these nodes and receives the complete mastering processor.
    const supportsMasteringDsp =
      typeof (ctx as any).createChannelSplitter === 'function' &&
      typeof (ctx as any).createChannelMerger === 'function' &&
      typeof (ctx as any).createDynamicsCompressor === 'function' &&
      typeof (ctx as any).createWaveShaper === 'function';
    this.masteringProcessor = supportsMasteringDsp && this.ctx
      ? new MasteringProcessor(this.ctx, this.masteringState)
      : null;
    this.masterGain.connect(this.grossBeatNode);
    if (this.masteringProcessor) {
      this.grossBeatNode.connect(this.masteringProcessor.input);
      this.masteringProcessor.output.connect(this.masterAnalyser);
    } else {
      this.grossBeatNode.connect(this.masterAnalyser);
    }
    this.masterAnalyser.connect(ctx.destination);
    this.createMasterMeasurementTap(ctx);

    const limiterPromise = this.masteringProcessor
      ? this.prepareMasteringLimiter(this.masteringProcessor)
      : Promise.resolve();

    // Build default reverb impulse response at this context's sample rate
    this.buildReverbImpulse(2.5, 2.0);

    // Initialize default mixer tracks (0 to 8)
    for (let i = 0; i <= 8; i++) {
      this.getOrCreateMixerChannel(i);
    }
    this.mixerRoutingAdapter = new MixerRoutingAdapter(this.mixerChannels);
    this.mixerRoutingChannelMap = this.mixerChannels;

    this.transport = new AudioClockTransport(ctx);
    this.transport.setBpm(this.bpm);
    this.transport.setTimeSignature(this.meter);
    this.syncTransportSongLoop();

    if (options.awaitWorklets) {
      return limiterPromise;
    }
    void limiterPromise;
  }

  private disconnectMixerChannelNodes(channel: MixerChannel): void {
    try { channel.input.disconnect(); } catch (_) {}
    try { channel.directCompensation?.disconnect(); } catch (_) {}
    try { channel.mixInput.disconnect(); } catch (_) {}
    for (const fx of channel.fxNodes) {
      try { fx.disconnect(); } catch (_) {}
    }
    try { channel.panner.disconnect(); } catch (_) {}
    try { channel.duckingGain.disconnect(); } catch (_) {}
    try { channel.soloGate?.disconnect(); } catch (_) {}
    try { channel.output.disconnect(); } catch (_) {}
    try { channel.analyser.disconnect(); } catch (_) {}
    if (channel.auxSendGains) {
      for (const gain of channel.auxSendGains.values()) {
        try { gain.disconnect(); } catch (_) {}
      }
      channel.auxSendGains.clear();
    }
    if (channel.auxSendDelays) {
      for (const delay of channel.auxSendDelays.values()) {
        try { delay.disconnect(); } catch (_) {}
      }
      channel.auxSendDelays.clear();
    }
  }

  public init() {
    if (this.shouldBlockLiveMutation() || this.isOfflineRendering) return;
    const isOffline = this.ctx && (typeof (this.ctx as any).startRendering === 'function' || (typeof OfflineAudioContext !== 'undefined' && this.ctx instanceof OfflineAudioContext));
    if (this.ctx && this.ctx.state !== 'closed') {
      if (!isOffline && this.ctx.state === 'suspended') {
        void this.ctx.resume().catch(() => {});
      }
      return;
    }

    // FX-map lifecycle safety: reaching this line with a context already on the
    // engine means that context is `closed`. Every mixer channel, panner, FX
    // effect and registry entry still describes nodes of that dead context;
    // `getOrCreateMixerChannel` would hand them out again and a live FX update
    // would be written into nodes that can no longer render — and reported as a
    // success. Discard them before the new context takes over.
    if (this.ctx) this.invalidateContextBoundAudioState();

    this.ctx = this.createAudioContext();
    this.buildLiveGraphOnCurrentContext({ awaitWorklets: false });

    // Init Web MIDI
    this.initMidi();

    // Phase 9A: a project restored with a level-detected sidechain must get its
    // detector on this fresh context. The load is asynchronous (AudioWorklet),
    // and the request is a no-op when no level-detected route exists.
    this.requestSidechainDetectorSync();
    this.emitAudioEngineState();
  }

  /**
   * Safely reconfigures the live `AudioContext` (sample rate and/or latencyHint)
   * while stopped. Refuses to run when playback, recording, count-in, punch-in,
   * offline rendering, or native VST3 preparation is active.
   *
   * Constructs the replacement `AudioContext` BEFORE tearing down the active
   * graph so constructor rejection (e.g. an unsupported sample rate) leaves the
   * current audio session 100% intact. Preserves project assets (`sampleBuffers`),
   * mixer tracks, routing/aux sends, mastering processor, sidechain detectors,
   * channel panners, transport position, and native VST3 plugin state.
   */
  public async reconfigureAudioContext(patch: {
    sampleRate?: RequestedSampleRate;
    latencyHint?: AudioLatencyPreference;
  }): Promise<AudioContextReconfigureResult> {
    const blockReason = this.getAudioReconfigureBlockReason();
    if (blockReason !== null) {
      this.lastReconfigureError = blockReason;
      this.emitAudioEngineState();
      throw new Error(blockReason);
    }

    const previousPrefs = audioDeviceManager.getPreferences();
    const targetPrefs: AudioPreferences = {
      ...previousPrefs,
      ...(patch.sampleRate !== undefined
        ? { sampleRate: normalizeRequestedSampleRate(patch.sampleRate) }
        : {}),
      ...(patch.latencyHint !== undefined
        ? { latencyHint: normalizeAudioLatencyPreference(patch.latencyHint) }
        : {}),
    };

    this.liveInputMonitor.stop('Audio reconfigured. Monitoring is OFF.');
    this.isReconfiguringContext = true;
    this.emitAudioEngineState();

    let nextCtx: AudioContext | null = null;
    try {
      // 1. Construct replacement context BEFORE disposing the running graph.
      try {
        nextCtx = this.constructRawAudioContext(targetPrefs);
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        const rateLabel =
          targetPrefs.sampleRate === 'default'
            ? 'System Default'
            : `${targetPrefs.sampleRate.toLocaleString()} Hz`;
        const message = `Audio runtime rejected the requested configuration (${rateLabel}, ${targetPrefs.latencyHint} latency): ${detail}. Previous audio session remains active.`;
        this.lastReconfigureError = message;
        throw new Error(message);
      }

      // 2. Snapshot live graph metadata before tearing down old context-bound nodes.
      const oldCtx = this.ctx;
      const preservedTransportState = this.transport ? { ...this.transport.getState() } : null;
      const preservedMixerTracks = [...this.lastKnownMixerTracks.values()].map(track =>
        structuredClone(track),
      );
      const hadPannerIds = new Set(this.channelPanners.keys());
      const preservedChannels = [...this.lastKnownChannelsById.values()]
        .filter(ch => hadPannerIds.has(ch.id) || ch.pan !== 0)
        .map(ch => structuredClone(ch));

      // 3. Cleanly tear down all resources bound to the old AudioContext.
      this.detachContextStateListener?.();
      this.detachContextStateListener = null;
      this.stopMasterMeasurementPump();
      this.disposeMasterMeasurementTap();
      this.stopActivePlaybackAudio();
      this.countInScheduler?.cancel();
      this.countInScheduler = null;
      this.punchWindow?.cancel();
      this.punchWindow = null;

      await this.releaseNativeInstruments();
      this.detachAllSidechainDetectors();
      for (const [, slotEffects] of this.__fxSlotEffectMaps) {
        this.disposeFxSlotEffects(slotEffects.values());
      }
      this.__fxSlotEffectMaps = new Map();
      // Phase 15: every bound AudioParam belongs to the context being closed, so
      // the automation timeline is discarded with it.
      this.automationScheduler.reset();
      this.scheduledAutomationBindingKeys.clear();
      for (const [, mixerChannel] of this.mixerChannels) {
        this.disconnectMixerChannelNodes(mixerChannel);
      }
      this.mixerChannels = new Map();
      for (const [, entry] of this.channelPanners) {
        try { entry.panner.disconnect(); } catch (_) {}
      }
      this.channelPanners = new Map();
      this.mixerRoutingAdapter = null;
      this.mixerRoutingChannelMap = null;
      this.masteringProcessor?.dispose();
      this.masteringProcessor = null;
      try { this.masterGain?.disconnect(); } catch (_) {}
      try { this.grossBeatNode?.disconnect(); } catch (_) {}
      try { this.masterAnalyser?.disconnect(); } catch (_) {}
      this.masterGain = null;
      this.grossBeatNode = null;
      this.masterAnalyser = null;
      this.impulseResponses.clear();
      if (this.transport) {
        this.transport.stop(false);
        this.transport = null;
      }

      if (oldCtx && oldCtx.state !== 'closed' && typeof oldCtx.close === 'function') {
        await oldCtx.close().catch(() => {});
      }

      // 4. Commit preferences, install replacement context, and rebuild complete live graph.
      try {
        audioDeviceManager.updateEnginePreferences({
          sampleRate: targetPrefs.sampleRate,
          latencyHint: targetPrefs.latencyHint,
        });

        this.ctx = nextCtx;
        await this.buildLiveGraphOnCurrentContext({ awaitWorklets: true });

        if (preservedTransportState && this.transport) {
          this.transport.setMode(preservedTransportState.mode);
          this.syncTransportSongLoop();
          if (preservedTransportState.positionSeconds > 0) {
            this.transport.seek(preservedTransportState.positionSeconds);
          }
        }

        this.attachLiveContextLifecycle(nextCtx, targetPrefs.sampleRate, {
          skipAutoOutputRouting: true,
        });
        if (targetPrefs.outputDeviceId !== SYSTEM_DEFAULT_DEVICE_ID) {
          await audioDeviceManager.applyOutputDeviceToContext(
            nextCtx,
            targetPrefs.outputDeviceId,
            { persist: true },
          );
        }

        // Restore cached mixer tracks, custom bus/aux routing, and channel panners.
        for (const track of preservedMixerTracks) {
          this.getOrCreateMixerChannel(track.id);
        }
        const masterTrack = preservedMixerTracks.find(track => track.id === 0);
        if (masterTrack) this.updateMixerTrack(masterTrack);
        for (const track of preservedMixerTracks) {
          if (track.id !== 0) this.updateMixerTrack(track);
        }
        if (preservedMixerTracks.length > 0) {
          this.syncMixerRouting(preservedMixerTracks);
        }
        for (const channel of preservedChannels) {
          this.updateChannel(channel);
        }
        this.setGrossBeatState(this.grossBeatState);

        // Allow App.tsx to re-publish authoritative ProjectState onto the new live graph.
        if (this.audioContextReconfiguredCallback) {
          try {
            this.audioContextReconfiguredCallback();
          } catch (callbackError) {
            console.error('[Apex Studio] AudioContext reconfiguration callback failed', callbackError);
          }
        }

        await this.attachSidechainDetectors();
        this.initMidi();

        if (nextCtx.state === 'suspended' && typeof nextCtx.resume === 'function') {
          await nextCtx.resume().catch(() => {});
        }
      } catch (rebuildError) {
        // Emergency recovery: close partially wired context and restore a clean default context.
        try {
          if (nextCtx && nextCtx.state !== 'closed' && typeof nextCtx.close === 'function') {
            await nextCtx.close().catch(() => {});
          }
        } catch {
          // Best-effort close.
        }
        audioDeviceManager.updateEnginePreferences({
          sampleRate: previousPrefs.sampleRate,
          latencyHint: previousPrefs.latencyHint,
        });
        this.ctx = null;
        try {
          this.init();
          this.audioContextReconfiguredCallback?.();
        } catch {
          // Keep recoverable state for explicit user retry if AudioContext is temporarily unavailable.
        }
        const detail = rebuildError instanceof Error ? rebuildError.message : String(rebuildError);
        const recoveryMessage = `Audio engine reconfiguration failed during graph rebuild (${detail}). Restored fallback audio context.`;
        this.lastReconfigureError = recoveryMessage;
        throw new Error(recoveryMessage);
      }

      this.lastReconfigureError = null;
      this.contextUnexpectedlyClosed = false;
      const sampleRateMatched =
        targetPrefs.sampleRate === 'default' || nextCtx.sampleRate === targetPrefs.sampleRate;

      return {
        ok: true,
        requestedSampleRate: targetPrefs.sampleRate,
        actualSampleRate: nextCtx.sampleRate,
        sampleRateMatched,
        sampleRateMismatchNotice: this.lastSampleRateMismatchNotice,
        latencyHint: targetPrefs.latencyHint,
        contextState: nextCtx.state,
      };
    } finally {
      this.isReconfiguringContext = false;
      this.emitAudioEngineState();
    }
  }

  public async ensureAudioEngineInitialized(): Promise<AudioEngineDiagnostics> {
    if (!this.shouldBlockLiveMutation() && !this.isOfflineRendering) {
      if (!this.ctx || this.ctx.state === 'closed') {
        this.init();
        if (this.audioContextReconfiguredCallback) {
          try {
            this.audioContextReconfiguredCallback();
          } catch (error) {
            console.error('[Apex Studio] Audio initialization sync callback failed', error);
          }
        }
      }
      if (this.ctx && this.ctx.state === 'suspended' && typeof this.ctx.resume === 'function') {
        await this.ctx.resume().catch(() => {});
      }
      this.emitAudioEngineState();
    }
    return this.getAudioEngineDiagnostics();
  }

  public async resumeAudioContext(): Promise<AudioEngineDiagnostics> {
    if (this.shouldBlockLiveMutation() || this.isOfflineRendering) {
      return this.getAudioEngineDiagnostics();
    }
    const current = this.liveCtx ?? this.ctx;
    if (!current || current.state === 'closed') {
      const prefs = audioDeviceManager.getPreferences();
      await this.reconfigureAudioContext({
        sampleRate: prefs.sampleRate,
        latencyHint: prefs.latencyHint,
      });
      return this.getAudioEngineDiagnostics();
    }
    if (current.state === 'suspended' && typeof current.resume === 'function') {
      await current.resume();
      this.emitAudioEngineState();
    }
    return this.getAudioEngineDiagnostics();
  }

  public getAudioEngineDiagnostics(): AudioEngineDiagnostics {
    const prefs = audioDeviceManager.getPreferences();
    const liveContext = this.liveCtx ?? (this.isOfflineRendering ? null : this.ctx);
    const actualSampleRate = liveContext ? liveContext.sampleRate : null;
    const contextState: AudioContextState | 'uninitialized' = liveContext
      ? liveContext.state
      : 'uninitialized';
    const sampleRateMatched =
      actualSampleRate === null ||
      prefs.sampleRate === 'default' ||
      actualSampleRate === prefs.sampleRate;

    return {
      initialized: liveContext !== null,
      contextState,
      unexpectedlyClosed: this.contextUnexpectedlyClosed,
      requestedSampleRate: prefs.sampleRate,
      actualSampleRate,
      sampleRateMatched,
      sampleRateMismatchNotice: this.lastSampleRateMismatchNotice,
      latencyHint: prefs.latencyHint,
      latencyMetrics: this.getLatencyMetrics(),
      activeOutputDeviceId: audioDeviceManager.getActiveOutputDeviceId(liveContext),
      reconfigureBlockedReason: this.getAudioReconfigureBlockReason(),
      isReconfiguring: this.isReconfiguringContext,
      lastReconfigureError: this.lastReconfigureError,
    };
  }

  public clearAudioEngineError(): void {
    this.lastReconfigureError = null;
    this.emitAudioEngineState();
  }

  public getContext(): AudioContext {
    if (this.shouldBlockLiveMutation()) {
      if (this.liveCtx) return this.liveCtx;
      throw new Error('A live audio context is unavailable while an offline render is isolated.');
    }
    if (this.isOfflineRendering && this.ctx) {
      return this.ctx;
    }
    if (!this.ctx) {
      this.ctx = this.createAudioContext();
    }
    const isOffline = typeof (this.ctx as any).startRendering === 'function' || (typeof OfflineAudioContext !== 'undefined' && this.ctx instanceof OfflineAudioContext);
    if (!isOffline && this.ctx.state === 'suspended') {
      void this.ctx.resume().catch(() => {});
    }
    return this.ctx;
  }

  private getLiveSampleBufferStore(): Map<string, AudioBuffer> {
    return this.shouldBlockLiveMutation() && this.liveSampleBuffersDuringOfflineRender
      ? this.liveSampleBuffersDuringOfflineRender
      : this.sampleBuffers;
  }

  private getLiveProjectSampleBufferIds(): Set<string> {
    return this.shouldBlockLiveMutation() && this.liveProjectSampleBufferIdsDuringOfflineRender
      ? this.liveProjectSampleBufferIdsDuringOfflineRender
      : this.projectOwnedSampleBufferIds;
  }

  private getLiveSessionSampleBufferIds(): Set<string> {
    return this.shouldBlockLiveMutation() && this.liveSessionSampleBufferIdsDuringOfflineRender
      ? this.liveSessionSampleBufferIdsDuringOfflineRender
      : this.sessionSampleBufferIds;
  }

  public getSampleBuffer(id: string): AudioBuffer | undefined {
    return this.getLiveSampleBufferStore().get(id);
  }

  private setSessionSampleBuffer(id: string, buffer: AudioBuffer): void {
    this.getLiveSampleBufferStore().set(id, buffer);
    this.getLiveSessionSampleBufferIds().add(id);
  }

  public setSampleBuffer(id: string, buffer: AudioBuffer): void {
    this.getLiveSampleBufferStore().set(id, buffer);
    if (!this.getLiveProjectSampleBufferIds().has(id)) this.getLiveSessionSampleBufferIds().add(id);
  }

  /** Register bytes already durable in project storage without invoking the new-asset persistence wrapper. */
  public publishHydratedSampleBuffer(id: string, buffer: AudioBuffer): void {
    this.setSessionSampleBuffer(id, buffer);
  }

  /** Discard only a newly allocated, never-published editor asset. Shared/project assets are protected. */
  public discardUnpublishedSampleBuffer(id: string, expected: AudioBuffer): void {
    const buffers = this.getLiveSampleBufferStore();
    if (buffers.get(id) !== expected || this.getLiveProjectSampleBufferIds().has(id)) return;
    buffers.delete(id); this.getLiveSessionSampleBufferIds().delete(id);
  }

  /**
   * Establishes the active project's ownership boundary without clearing
   * legitimate session-only buffers. Outgoing project-owned buffers are
   * released unless they were explicitly retained as session assets.
   */
  public setProjectSampleBufferOwnership(ids: Iterable<string>): void {
    const sampleBuffers = this.getLiveSampleBufferStore();
    const projectOwnedIds = this.getLiveProjectSampleBufferIds();
    const sessionIds = this.getLiveSessionSampleBufferIds();
    const nextProjectIds = new Set<string>();
    for (const id of ids) if (id) nextProjectIds.add(id);

    for (const id of projectOwnedIds) {
      if (nextProjectIds.has(id)) continue;
      if (!sessionIds.has(id)) sampleBuffers.delete(id);
    }

    for (const id of projectOwnedIds) {
      if (!nextProjectIds.has(id)) projectOwnedIds.delete(id);
    }

    for (const id of nextProjectIds) {
      projectOwnedIds.add(id);
      sessionIds.delete(id);
    }
  }

  /** Project-owned buffers currently resident in the engine. */
  public getProjectOwnedSampleBufferIds(): string[] {
    const sampleBuffers = this.getLiveSampleBufferStore();
    return [...this.getLiveProjectSampleBufferIds()].filter(id => sampleBuffers.has(id));
  }

  /** Session-only/internal buffers currently resident in the engine. */
  public getSessionSampleBufferIds(): string[] {
    const sampleBuffers = this.getLiveSampleBufferStore();
    return [...this.getLiveSessionSampleBufferIds()].filter(id => sampleBuffers.has(id));
  }

  /**
   * Assets eligible to keep during persistence reconciliation. This is the
   * ownership-aware replacement for treating every resident engine buffer as
   * a project reference.
   */
  public getPersistableSampleBufferIds(): string[] {
    return [...new Set([
      ...this.getProjectOwnedSampleBufferIds(),
      ...this.getSessionSampleBufferIds()
    ])];
  }

  /** Ids of every audio asset currently registered in memory. */
  public getSampleBufferIds(): string[] {
    return [...this.getLiveSampleBufferStore().keys()];
  }

  /** The seeded impulse prepared for the current offline render, if one exists. */
  public getOfflineReverbImpulseResponse(): AudioBuffer | undefined {
    if (!this.isOfflineRendering) return undefined;
    return this.impulseResponses.get('default');
  }

  private buildReverbImpulse(duration: number, decay: number, options?: { seed?: number }) {
    if (!this.ctx) return;
    const rate = this.ctx.sampleRate;
    const length = rate * duration;
    const impulse = this.ctx.createBuffer(2, length, rate);
    const left = impulse.getChannelData(0);
    const right = impulse.getChannelData(1);

    // Offline renders must produce a byte-identical WAV for the same project
    // (regression coverage depends on that — see `src/audio/exportParity.test.ts`).
    // Math.random() would change the convolution tail between exports, so the
    // renderer is the only offline caller and supplies an explicit seed. The
    // live engine keeps its existing seeded RNG behaviour.
    const seed = options?.seed;
    const rng = typeof seed === 'number' ? createSeededRandom(seed) : Math.random;

    for (let i = 0; i < length; i++) {
      const n = i / length;
      const factor = Math.pow(1 - n, decay);
      left[i] = (rng() * 2 - 1) * factor;
      right[i] = (rng() * 2 - 1) * factor;
    }
    this.impulseResponses.set('default', impulse);
  }

  /**
   * A clip is lane-muted when its playlist row is muted. Lane mute is enforced
   * at the trigger boundary — before the clip reaches its routed mixer insert —
   * so muting one lane can never silence another lane or a channel that shares
   * the same insert.
   *
   * `laneMutes` is the project-derived mute set; passing an empty set makes
   * the check branch-free so callers in the hot path don't pay for the
   * row-lookup when the project has no muted lanes.
   */
  private isClipPlaylistLaneMuted(clip: PlaylistClip, laneMutes: Set<number>): boolean {
    if (laneMutes.size === 0) return false;
    if (!Number.isFinite(clip.trackIndex)) return false;
    return laneMutes.has(Math.floor(clip.trackIndex));
  }

  /**
   * Phase 1M — true when a clip is part of a take group but is not the active
   * take. Inactive takes are silent during playback and export, so the
   * musician hears only the selected comp. Clips without a `takeGroupId` are
   * never inaudible by this rule.
   */
  private isClipTakeInactive(clip: PlaylistClip): boolean {
    if (!clip.takeGroupId) return false;
    if (!this.inaudibleTakeClipIds) return false;
    return this.inaudibleTakeClipIds.has(clip.id);
  }

  /** Phase 1M — refreshes the set of inaudible take-clip IDs from the current active clips. */
  private refreshInaudibleTakeClipIds(): void {
    this.inaudibleTakeClipIds = resolveInaudibleTakeClipIds(this.activeClips);
  }

  public getOrCreateMixerChannel(trackId: number) {
    if (this.shouldBlockLiveMutation()) {
      throw new Error('Live mixer channels cannot be created during an offline render.');
    }
    if (!this.ctx) this.init();
    const ctx = this.ctx!;

    if (this.mixerChannels.has(trackId)) {
      return this.mixerChannels.get(trackId)!;
    }

    const input = ctx.createGain();
    const mixInput = ctx.createGain();
    const output = ctx.createGain();
    const duckingGain = ctx.createGain();
    const panner: StereoPannerNode | GainNode = ctx.createStereoPanner ? ctx.createStereoPanner() : ctx.createGain();
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 256;
    analyser.smoothingTimeConstant = 0.7;

    // Direct producers pass through a per-track delay before joining routed
    // child buses. This lets the graph align every input to a summing bus before
    // the track's own FX chain is applied.
    input.connect(mixInput);

    // Connect the FX-chain tail -> panner -> duckingGain -> output -> analyser
    mixInput.connect(panner);
    panner.connect(duckingGain);
    duckingGain.connect(output);
    output.connect(analyser);

    if (trackId === 0) {
      // Master channel routes to masterGain
      output.connect(this.masterGain!);
    } else {
      // Insert tracks route to master channel input (track 0)
      const masterChannel = this.getOrCreateMixerChannel(0);
      output.connect(masterChannel.routingInput);
    }

    const channelObj: MixerChannel = {
      input,
      mixInput,
      routingInput: mixInput,
      output,
      duckingGain,
      panner,
      analyser,
      fxNodes: [] as AudioNode[],
      meterTap: analyser,
      auxSendGains: new Map<number, GainNode>(),
    };

    this.mixerChannels.set(trackId, channelObj);
    return channelObj;
  }

  public hasMixerChannel(trackId: number): boolean {
    return this.mixerChannels.has(trackId);
  }

  /** Capturable live branch after its edge-level latency compensation. */
  public getMixerRoutingOutputNode(trackId: number): AudioNode | undefined {
    return this.mixerRoutingAdapter?.getRouteOutputNode(trackId) ?? this.mixerChannels.get(trackId)?.output;
  }

  public removeMixerChannel(trackId: number): void {
    if (this.shouldBlockLiveMutation()) return;
    if (trackId === 0) return; // Master track must never be disconnected or removed

    if (this.liveInputMonitor.getSnapshot().trackId === trackId) this.liveInputMonitor.stop('Monitor insert removed.');
    const channel = this.mixerChannels.get(trackId);
    if (!channel) return;

    try { channel.input.disconnect(); } catch (_) {}
    try { channel.mixInput.disconnect(); } catch (_) {}
    try { channel.directCompensation?.disconnect(); } catch (_) {}

    channel.fxNodes.forEach(node => {
      try {
        node.disconnect();
      } catch (_) {}
    });
    channel.fxNodes = [];

    try {
      channel.panner.disconnect();
    } catch (_) {}

    try {
      channel.soloGate?.disconnect();
      channel.duckingGain.disconnect();
    } catch (_) {}

    try {
      channel.output.disconnect();
    } catch (_) {}

    try {
      channel.analyser.disconnect();
    } catch (_) {}

    // Phase 88: disconnect aux send gains owned by this source
    if (channel.auxSendGains) {
      for (const gain of channel.auxSendGains.values()) { try { gain.disconnect(); } catch (_) {} }
      channel.auxSendGains.clear();
    }
    if (channel.auxSendDelays) {
      for (const delay of channel.auxSendDelays.values()) { try { delay.disconnect(); } catch (_) {} }
      channel.auxSendDelays.clear();
    }

    // Phase 88: remove incoming aux sends from other tracks that targeted the deleted track
    for (const [, otherChannel] of this.mixerChannels) {
      if (!otherChannel.auxSendGains?.has(trackId)) continue;
      const gain = otherChannel.auxSendGains.get(trackId)!;
      try { otherChannel.output.disconnect(gain as unknown as AudioNode); } catch (_) {}
      try { gain.disconnect(); } catch (_) {}
      try { otherChannel.auxSendDelays?.get(trackId)?.disconnect(); } catch (_) {}
      otherChannel.auxSendDelays?.delete(trackId);
      otherChannel.auxSendGains.delete(trackId);
    }

    if (this.channelPanners) {
      for (const [channelId, entry] of [...this.channelPanners.entries()]) {
        if (entry.mixerTrackId === trackId) {
          this.removeChannelPanner(channelId);
        }
      }
    }

    // FX-map lifecycle safety: the FX-map entries for this track name effects
    // this channel owns. `disconnect()` on the channel's nodes only detaches
    // them — a chorus/tape modulator oscillator that the factory already
    // `start()`ed keeps running until the effect itself is disposed, and a
    // surviving registry entry would keep advertising that dead chain to the
    // live parameter/mix setters. Invalidate first (so a concurrent lookup
    // cannot resolve it), then release the effects best-effort.
    const ownedEffects = this.__fxSlotEffectMaps.get(trackId);
    this.__fxSlotEffectMaps.delete(trackId);
    this.disposeFxSlotEffects(ownedEffects?.values());

    // Phase 9A: the channel's detector listens to another track's output and
    // drives this channel's gain; drop it before the nodes go away. Any other
    // channel that used this track as its source must also detach.
    this.detachSidechainDetector(trackId, channel);
    this.mixerChannels.delete(trackId);
    if (!this.isOfflineRendering) {
      this.lastKnownMixerTracks.delete(trackId);
      this.refreshMixerSolo();
    }
    for (const [otherId, otherChannel] of this.mixerChannels) {
      if (otherChannel.sidechainDetector && otherChannel.sidechainDetector.sourceTrackId === trackId) {
        this.detachSidechainDetector(otherId, otherChannel);
      }
    }
    this.requestSidechainDetectorSync();
  }

  private clampChannelPan(pan: unknown): number {
    const numeric = typeof pan === 'number' && Number.isFinite(pan) ? pan : 0;
    return Math.max(-1, Math.min(1, numeric));
  }

  private applyPanToNode(panner: StereoPannerNode | GainNode, pan: number, time: number): void {
    if (!panner || typeof panner !== 'object' || !('pan' in panner) || !panner.pan) return;
    const clamped = this.clampChannelPan(pan);
    if (typeof panner.pan.setValueAtTime === 'function') {
      panner.pan.setValueAtTime(clamped, time);
    } else {
      panner.pan.value = clamped;
    }
  }

  private applyGainToNode(gainNode: GainNode, gainValue: number, time: number): void {
    if (!gainNode || typeof gainNode !== 'object' || !('gain' in gainNode) || !gainNode.gain) return;
    const clamped = Math.max(0, Number.isFinite(gainValue) ? gainValue : 1);
    if (typeof gainNode.gain.setValueAtTime === 'function') {
      gainNode.gain.setValueAtTime(clamped, time);
    } else {
      gainNode.gain.value = clamped;
    }
  }

  private isChannelAudibleInTake(
    channel: Pick<Channel, 'mute' | 'solo'>,
    channels: readonly Pick<Channel, 'mute' | 'solo'>[] = this.activeChannels,
  ): boolean {
    return isRackChannelAudible(channel, channels);
  }

  private isAudioClipChannelAudible(clip: PlaylistClip): boolean {
    if (!clip.channelId) return true;
    const channel = this.activeChannels.find(candidate => candidate.id === clip.channelId);
    if (!channel) return true;
    return this.isChannelAudibleInTake(channel);
  }

  private cleanupVoiceChannelVolume(voiceId: string): void {
    const entry = this.activeVoiceChannelVolumes?.get(voiceId);
    if (!entry) return;
    this.activeVoiceChannelVolumes.delete(voiceId);
    try {
      entry.gainNode.disconnect();
    } catch (_) {}
  }

  private cleanupClipChannelVolume(source: AudioBufferSourceNode): void {
    this.activeClipSourceChannels?.delete(source);
    const entry = this.activeClipChannelVolumes?.get(source);
    if (!entry) return;
    this.activeClipChannelVolumes.delete(source);
    try {
      entry.gainNode.disconnect();
    } catch (_) {}
  }

  private updateChannelVolumeForActiveAudio(channelId: string, volume: number, time?: number): void {
    if (!this.ctx) return;
    const effectiveTime = typeof time === 'number' && Number.isFinite(time)
      ? time
      : (this.ctx.currentTime ?? 0);
    const clampedVol = Math.max(0, Number.isFinite(volume) ? volume : 0);
    if (this.nativeOffline) this.nativeOffline.volume(channelId, clampedVol, effectiveTime);
    else this.nativeInstruments?.volume(channelId, clampedVol, effectiveTime);

    if (this.activeVoiceChannelVolumes) {
      for (const entry of this.activeVoiceChannelVolumes.values()) {
        if (entry.channelId !== channelId) continue;
        const ratio = entry.baseVolume > 1e-4 ? clampedVol / entry.baseVolume : clampedVol;
        this.applyGainToNode(entry.gainNode, ratio, effectiveTime);
      }
    }

    if (this.activeClipChannelVolumes) {
      for (const entry of this.activeClipChannelVolumes.values()) {
        if (entry.channelId !== channelId) continue;
        const ratio = entry.baseVolume > 1e-4 ? clampedVol / entry.baseVolume : clampedVol;
        this.applyGainToNode(entry.gainNode, ratio, effectiveTime);
      }
    }
  }

  /**
   * Returns (creating if needed) the shared per-channel stereo panner that sits
   * between all voices/clips of `channel` and its target `mixerChannel.input`.
   *
   * Keeping one panner per `Channel.id` rather than mutating `MixerTrack.pan`
   * preserves independent Channel vs. Mixer Track panning, allows multiple
   * channels to share a mixer insert with distinct channel pans, and lets live
   * `Channel.pan` edits, `channel_pan` automation, and MIDI CC mappings update
   * an in-flight channel AudioParam without restarting playback.
   */
  public getOrCreateChannelPanner(
    channel: Pick<Channel, 'id' | 'pan' | 'mixerTrackId'>,
    time?: number,
  ): (StereoPannerNode | GainNode) | null {
    if (this.shouldBlockLiveMutation() || !this.ctx) return null;
    if (typeof this.ctx.createStereoPanner !== 'function') return null;

    const mixerChannel = this.getOrCreateMixerChannel(channel.mixerTrackId);
    if (!mixerChannel?.input) return null;

    if (!this.channelPanners) {
      this.channelPanners = new Map();
    }

    const effectiveTime = typeof time === 'number' && Number.isFinite(time)
      ? time
      : (this.ctx.currentTime ?? 0);
    const clampedPan = this.clampChannelPan(channel.pan);
    let entry = this.channelPanners.get(channel.id);

    if (!entry) {
      const panner = this.ctx.createStereoPanner();
      if (typeof (panner as unknown as { connect?: unknown }).connect === 'function') {
        panner.connect(mixerChannel.input);
      }
      entry = {
        panner,
        mixerTrackId: channel.mixerTrackId,
        destination: mixerChannel.input,
        pan: clampedPan,
      };
      this.channelPanners.set(channel.id, entry);
      this.applyPanToNode(panner, clampedPan, effectiveTime);
      return panner;
    }

    if (entry.mixerTrackId !== channel.mixerTrackId || entry.destination !== mixerChannel.input) {
      try {
        entry.panner.disconnect();
      } catch (_) {}
      if (typeof (entry.panner as unknown as { connect?: unknown }).connect === 'function') {
        entry.panner.connect(mixerChannel.input);
      }
      entry.mixerTrackId = channel.mixerTrackId;
      entry.destination = mixerChannel.input;
    }

    if (entry.pan !== clampedPan) {
      entry.pan = clampedPan;
      if (!this.schedulerOwnsAutomationParams({ type: 'channel_pan', targetId: channel.id })) {
        this.applyPanToNode(entry.panner, clampedPan, effectiveTime);
      }
    }

    return entry.panner;
  }

  public getChannelPanner(channelId: string): (StereoPannerNode | GainNode) | undefined {
    return this.channelPanners?.get(channelId)?.panner;
  }

  public updateChannel(
    channel: Pick<Channel, 'id' | 'pan' | 'mixerTrackId'> & Partial<Pick<Channel, 'volume'>>,
    atTime?: number,
  ): void {
    if (this.shouldBlockLiveMutation()) return;
    if (!this.isOfflineRendering) {
      this.lastKnownChannelsById.set(channel.id, {
        ...(this.lastKnownChannelsById.get(channel.id) ?? ({} as Channel)),
        ...channel,
      } as Channel);
    }
    if (!this.ctx) return;
    const now = typeof atTime === 'number' && Number.isFinite(atTime)
      ? atTime
      : (this.ctx.currentTime ?? 0);
    if (typeof channel.volume === 'number' && Number.isFinite(channel.volume)) {
      this.updateChannelVolumeForActiveAudio(channel.id, channel.volume, now);
    }
    if (typeof this.ctx.createStereoPanner !== 'function') return;
    const panner = this.getOrCreateChannelPanner(channel, now);
    if (!panner) return;
    const clampedPan = this.clampChannelPan(channel.pan);
    const entry = this.channelPanners?.get(channel.id);
    if (entry) {
      entry.pan = clampedPan;
    }
    if (!this.schedulerOwnsAutomationParams({ type: 'channel_pan', targetId: channel.id })) {
      this.applyPanToNode(panner, clampedPan, now);
    }
  }

  public removeChannelPanner(channelId: string): void {
    if (this.shouldBlockLiveMutation() || !this.channelPanners) return;
    if (!this.isOfflineRendering) {
      this.lastKnownChannelsById.delete(channelId);
    }
    const entry = this.channelPanners.get(channelId);
    if (!entry) return;
    try {
      entry.panner.disconnect();
    } catch (_) {}
    this.channelPanners.delete(channelId);
  }

  private syncChannelPanners(channels: Channel[], time: number): void {
    if (!this.channelPanners) {
      this.channelPanners = new Map();
      return;
    }
    const nextIds = new Set(channels.map(channel => channel.id));
    for (const channelId of [...this.channelPanners.keys()]) {
      if (!nextIds.has(channelId)) {
        this.removeChannelPanner(channelId);
      }
    }
    for (const channel of channels) {
      if (this.channelPanners.has(channel.id)) {
        this.updateChannel(channel, time);
      }
    }
  }

  private refreshMixerSolo(): void {
    const tracks = this.isOfflineRendering ? this.activeMixerTracks : [...this.lastKnownMixerTracks.values()];
    const audible = mixerSoloAudibleIds(tracks);
    const now = this.ctx?.currentTime ?? 0;
    for (const [id, channel] of this.mixerChannels) {
      const allowed = !audible || audible.has(id);
      const targetGain = allowed ? 1 : 0;
      const immediateSoloInit = !channel.initialized || (this.isOfflineRendering && now === 0);
      const createdGate = !allowed && !channel.soloGate;
      // Keep the historical non-solo topology byte-for-byte unchanged. A gate is
      // needed only when a solo first suppresses this channel; automation still
      // owns the independent output fader, so it cannot reopen a soloed-out path.
      if (createdGate) {
        const gate = this.ctx!.createGain();
        gate.gain.value = immediateSoloInit ? targetGain : 1;
        try {
          gate.connect(channel.output);
          try { channel.duckingGain.disconnect(channel.output); } catch { /* fallback below */ }
          try { channel.duckingGain.disconnect(); } catch { /* best effort */ }
          channel.duckingGain.connect(gate);
          channel.soloGate = gate;
        } catch (error) {
          gate.disconnect();
          try { channel.duckingGain.disconnect(); } catch { /* best effort */ }
          channel.duckingGain.connect(channel.output);
          throw error;
        }
      }
      if (channel.soloGate) {
        if (immediateSoloInit) {
          channel.soloGate.gain.value = targetGain;
          channel.soloGate.gain.setValueAtTime?.(targetGain, now);
        }
        channel.soloGate.gain.setTargetAtTime(targetGain, now, 0.005);
      }
    }
  }

  public updateMixerTrack(track: MixerTrack, options?: { syncRouting?: boolean }) {
    if (this.shouldBlockLiveMutation()) return;
    if (!this.isOfflineRendering) {
      this.lastKnownMixerTracks.set(track.id, structuredClone(track));
    }
    const channel = this.getOrCreateMixerChannel(track.id);
    if (!this.ctx) return;

    // Phase 9A: clamp/complete the settings before they reach any AudioParam.
    // A pre-9A project has no `mode`, so it resolves to note-trigger and keeps
    // its historic audio response.
    channel.sidechain = normalizeSidechainSettings(track.sidechain);

    const now = this.ctx.currentTime;
    const immediateInit = !channel.initialized || (this.isOfflineRendering && now === 0);
    const targetVol = track.mute ? 0 : track.volume;
    if (track.mute) {
      this.cancelAndUnbindAutomationTarget({ type: 'mixer_vol', targetId: track.id }, now);
      channel.output.gain.cancelScheduledValues?.(now);
      if (immediateInit) {
        channel.output.gain.value = 0;
        channel.output.gain.setValueAtTime?.(0, now);
      }
      channel.output.gain.setTargetAtTime(0, now, 0.02);
    } else if (!this.schedulerOwnsAutomationParams({ type: 'mixer_vol', targetId: track.id })) {
      if (immediateInit) {
        channel.output.gain.value = targetVol;
        channel.output.gain.setValueAtTime?.(targetVol, now);
      }
      channel.output.gain.setTargetAtTime(targetVol, now, 0.02);
    }

    if ('pan' in channel.panner && channel.panner.pan &&
        !this.schedulerOwnsAutomationParams({ type: 'mixer_pan', targetId: track.id })) {
      if (immediateInit) {
        channel.panner.pan.value = track.pan;
        channel.panner.pan.setValueAtTime?.(track.pan, now);
      }
      channel.panner.pan.setTargetAtTime(track.pan, now, 0.02);
    }

    // Update FX chain if any
    this.rebuildTrackFxChain(track);
    if (options?.syncRouting !== false) {
      this.applyMixerTrackRouting(track);
    }
    this.refreshMixerSolo();
    channel.initialized = true;
    // Phase 9A: attach/refresh/detach the level detector for this change. The
    // offline render awaits `attachSidechainDetectors()` explicitly instead.
    this.requestSidechainDetectorSync();
  }

  private ensureMixerRoutingAdapter(): MixerRoutingAdapter {
    if (!this.mixerChannels.has(0)) this.getOrCreateMixerChannel(0);
    if (!this.mixerRoutingAdapter || this.mixerRoutingChannelMap !== this.mixerChannels) {
      this.mixerRoutingAdapter = new MixerRoutingAdapter(this.mixerChannels);
      this.mixerRoutingChannelMap = this.mixerChannels;
    }
    return this.mixerRoutingAdapter;
  }

  private setMixerDelayFrames(node: DelayNode | undefined, frames: number): void {
    if (!node) {
      if (frames > 0) throw new Error('This AudioContext cannot apply required Mixer latency compensation.');
      return;
    }
    if (!this.ctx) return;
    const seconds = Math.max(0, frames) / this.ctx.sampleRate;
    if (!Number.isFinite(seconds) || seconds > MAX_MIXER_COMPENSATION_SECONDS) {
      throw new Error(`Mixer latency compensation (${frames} frames / ${seconds.toFixed(3)} s) exceeds the maximum ${MAX_MIXER_COMPENSATION_SECONDS} s DelayNode budget.`);
    }
    if (Math.abs(node.delayTime.value - seconds) < 1e-12) return;
    const now = this.ctx.currentTime;
    try {
      node.delayTime.cancelScheduledValues(now);
      node.delayTime.setValueAtTime(seconds, now);
    } catch {
      node.delayTime.value = seconds;
    }
  }

  private syncDirectMixerCompensation(channel: MixerChannel, frames: number): void {
    const existing = channel.directCompensation;
    if (frames <= 0) {
      if (!existing) return;
      try { channel.input.disconnect(); } catch (_) {}
      try { existing.disconnect(); } catch (_) {}
      channel.directCompensation = undefined;
      channel.input.connect(channel.mixInput);
      return;
    }
    if (!this.ctx) return;
    const seconds = frames / this.ctx.sampleRate;
    if (!Number.isFinite(seconds) || seconds > MAX_MIXER_COMPENSATION_SECONDS) {
      throw new Error(`Mixer direct-input latency compensation (${frames} frames / ${seconds.toFixed(3)} s) exceeds the maximum ${MAX_MIXER_COMPENSATION_SECONDS} s DelayNode budget.`);
    }
    let delay = existing;
    if (!delay) {
      if (typeof this.ctx.createDelay !== 'function') throw new Error('This AudioContext cannot apply required Mixer latency compensation.');
      delay = this.ctx.createDelay(MAX_MIXER_COMPENSATION_SECONDS);
      if (!delay.delayTime) throw new Error('This AudioContext returned an invalid Mixer compensation delay node.');
      try { channel.input.disconnect(); } catch (_) {}
      channel.input.connect(delay);
      delay.connect(channel.mixInput);
      channel.directCompensation = delay;
    }
    this.setMixerDelayFrames(delay, frames);
  }

  private syncAuxSendCompensation(source: MixerChannel, target: MixerChannel, targetId: number, frames: number): void {
    const gain = source.auxSendGains?.get(targetId);
    if (!gain) return;
    const existing = source.auxSendDelays?.get(targetId);
    if (frames <= 0) {
      if (!existing) return;
      try { gain.disconnect(existing); } catch (_) {}
      try { existing.disconnect(); } catch (_) {}
      source.auxSendDelays?.delete(targetId);
      gain.connect(target.routingInput);
      return;
    }
    if (!this.ctx) return;
    const seconds = frames / this.ctx.sampleRate;
    if (!Number.isFinite(seconds) || seconds > MAX_MIXER_COMPENSATION_SECONDS) {
      throw new Error(`Mixer aux-send latency compensation (${frames} frames / ${seconds.toFixed(3)} s) exceeds the maximum ${MAX_MIXER_COMPENSATION_SECONDS} s DelayNode budget.`);
    }
    let delay = existing;
    if (!delay) {
      if (typeof this.ctx.createDelay !== 'function') throw new Error('This AudioContext cannot apply required aux-send latency compensation.');
      delay = this.ctx.createDelay(MAX_MIXER_COMPENSATION_SECONDS);
      if (!delay.delayTime) throw new Error('This AudioContext returned an invalid aux-send compensation delay node.');
      try { gain.disconnect(target.routingInput); } catch (_) {}
      gain.connect(delay);
      delay.connect(target.routingInput);
      this.ensureAuxSendDelaysMap(source).set(targetId, delay);
    }
    this.setMixerDelayFrames(delay, frames);
  }

  /**
   * Computes live latency compensation through the actual mixer DAG. Each
   * prepared VST3 insert contributes the fixed live AudioWorklet bridge latency
   * (`VST3_FX_PIPELINE_FRAMES` = 2048 frames) plus that plugin's validated
   * `IAudioProcessor::getLatencySamples()`. Each direct source and routed/aux
   * child is delayed at the channel's summing input to the slowest incoming
   * path, before that channel's own native inserts. Offline rendering uses a
   * zero live-bridge budget and compensates plugin latency in `processOfflineVst3Effect`.
   */
  private applyMixerLatencyCompensation(tracks: readonly MixerTrack[], routes: readonly { trackId: number; targetId: number }[]) {
    const channelIds = [...this.mixerChannels.keys()];
    const trackById = new Map(tracks.map(track => [track.id, track]));
    const knownIds = new Set([...channelIds, ...tracks.map(track => track.id), ...routes.flatMap(route => [route.trackId, route.targetId])]);
    const edges: MixerLatencyEdge[] = routes.map(route => ({
      id: `route:${route.trackId}`, sourceTrackId: route.trackId, targetTrackId: route.targetId,
    }));
    const auxSendsAreAcyclic = this.validateAuxSendsNoCycle([...tracks]) === null;
    if (auxSendsAreAcyclic) {
      for (const track of tracks) for (const send of (track.auxSends ?? []).slice(0, 2)) {
        if (track.id === 0 || send.targetId === 0 || !Number.isInteger(send.targetId) || send.targetId === track.id ||
            !knownIds.has(track.id) || !knownIds.has(send.targetId)) continue;
        edges.push({ id: `aux:${track.id}:${send.targetId}`, sourceTrackId: track.id, targetTrackId: send.targetId });
      }
    }
    const context = this.ctx;
    const compensation = computeMixerLatencyCompensation(knownIds, edges, trackId => {
      if (this.isOfflineRendering || !context) return 0;
      const track = trackById.get(trackId);
      if (!track) return 0;
      return track.fxSlots.reduce((frames, slot) => {
        if (slot.type !== 'vst3') return frames;
        const liveFrames = this.nativeMixerEffects.liveLatencyFramesFor(trackId, slot.id, context, slot.vst3Effect);
        return frames + (liveFrames ?? 0);
      }, 0);
    });

    for (const [trackId, channel] of this.mixerChannels) {
      this.syncDirectMixerCompensation(channel, compensation.directInputDelayFrames.get(trackId) ?? 0);
    }
    for (const track of tracks) {
      const source = this.mixerChannels.get(track.id);
      if (!source) continue;
      for (const send of (track.auxSends ?? []).slice(0, 2)) {
        const target = this.mixerChannels.get(send.targetId);
        if (!target) continue;
        this.syncAuxSendCompensation(source, target, send.targetId,
          compensation.routeDelayFrames.get(`aux:${track.id}:${send.targetId}`) ?? 0);
      }
    }
    return new Map(routes.map(route => [route.trackId,
      compensation.routeDelayFrames.get(`route:${route.trackId}`) ?? 0]));
  }

  private applyMixerTrackRouting(track: MixerTrack): void {
    if (track.id === 0) return;
    const adapter = this.ensureMixerRoutingAdapter();
    const knownTracks = new Map((this.activeMixerTracks.length ? this.activeMixerTracks : this.playbackProjectMixerTracks)
      .map(item => [item.id, item]));
    knownTracks.set(track.id, track);
    const targetId = track.routingTargetId ?? 0;
    if (targetId !== 0 && !this.mixerChannels.has(targetId) && knownTracks.has(targetId)) {
      this.getOrCreateMixerChannel(targetId);
    }
    const existingRoutes = new Map(
      adapter
        .getRoutes()
        .filter(route => route.trackId !== 0 && this.mixerChannels.has(route.trackId))
        .map(route => [route.trackId, route.targetId]),
    );
    for (const trackId of this.mixerChannels.keys()) {
      if (trackId !== 0 && !existingRoutes.has(trackId)) existingRoutes.set(trackId, 0);
    }
    existingRoutes.set(track.id, targetId);
    const routes = [...existingRoutes.entries()].map(([routeTrackId, routeTargetId]) => ({
      trackId: routeTrackId,
      targetId: routeTargetId,
    }));
    const routeDelayFrames = this.applyMixerLatencyCompensation([...knownTracks.values()], routes);
    const result = adapter.syncRoutes(routes, routeDelayFrames);
    if (!result.valid) {
      console.error('[AudioEngine] Mixer routing update rejected', {
        trackId: track.id,
        targetId: track.routingTargetId ?? 0,
        reason: result.reason,
      });
    } else {
      // Phase 88: bus rebuild cleared aux taps; restore them and sync this track's sends
      this.restoreAuxSendConnections();
      this.syncAuxSendsForTrackInternal(track, undefined, false);
      this.applyMixerLatencyCompensation([...knownTracks.values()], routes);
    }
  }

  private syncMixerRouting(tracks: MixerTrack[]): void {
    // Some state-only synchronization paths (and their test doubles) can run
    // without a constructed audio master. Routing is an audio-graph concern;
    // defer it until the production mixer graph exists.
    if (!this.mixerChannels.has(0)) return;
    const adapter = this.ensureMixerRoutingAdapter();
    const routes = tracks
      .filter(track => track.id !== 0)
      .map(track => ({ trackId: track.id, targetId: track.routingTargetId ?? 0 }));
    const routeDelayFrames = this.applyMixerLatencyCompensation(tracks, routes);
    const result = adapter.syncRoutes(routes, routeDelayFrames);
    if (!result.valid) throw new Error(result.reason ?? 'Invalid mixer routing.');
    // Phase 88: bus rebuild cleared output edges including aux taps; restore them
    this.restoreAuxSendConnections();
    // Phase 88: sync all aux sends after bus topology is stable
    this.syncAllAuxSends(tracks);
    // Newly created send delay nodes now receive their computed arrival budget.
    this.applyMixerLatencyCompensation(tracks, routes);
    // Phase 9A: routing changes can add/remove a feedback cycle and can clear
    // the detector's tap edge, so re-evaluate every detector.
    this.requestSidechainDetectorSync();
  }

  // Phase 88: aux send graph — post-fader GainNode per send
  private clampAuxSendAmount(amount: unknown): number {
    const n = typeof amount === 'number' && Number.isFinite(amount) ? amount : 0;
    return Math.max(0, Math.min(1, n));
  }

  private ensureAuxSendGainsMap(channel: MixerChannel): Map<number, GainNode> {
    if (!channel.auxSendGains) channel.auxSendGains = new Map<number, GainNode>();
    return channel.auxSendGains;
  }

  private ensureAuxSendDelaysMap(channel: MixerChannel): Map<number, DelayNode> {
    if (!channel.auxSendDelays) channel.auxSendDelays = new Map<number, DelayNode>();
    return channel.auxSendDelays;
  }

  /**
   * Validates that adding aux edges `newAux` to the combined bus+aux graph
   * does not introduce a cycle. Returns null if valid, or a reason string.
   */
  private validateAuxSendsNoCycle(
    tracks: MixerTrack[],
    newAuxForSource?: { sourceId: number; auxSends: Array<{ targetId: number; amount: number }> }
  ): string | null {
    // Build adjacency from routingTargetId + auxSends (including proposed change)
    const adj = new Map<number, Set<number>>();
    for (const t of tracks) {
      if (t.id === 0) continue;
      const target = t.routingTargetId ?? 0;
      if (target !== 0) {
        if (!adj.has(t.id)) adj.set(t.id, new Set());
        adj.get(t.id)!.add(target);
      }
      let sends = (t.auxSends ?? []).slice(0, 2);
      if (newAuxForSource && t.id === newAuxForSource.sourceId) {
        sends = newAuxForSource.auxSends.slice(0, 2);
      }
      for (const s of sends) {
        if (s.targetId === 0 || s.targetId === t.id) continue;
        if (!adj.has(t.id)) adj.set(t.id, new Set());
        adj.get(t.id)!.add(s.targetId);
      }
    }
    // DFS cycle detection
    const visited = new Set<number>();
    const stack = new Set<number>();
    const dfs = (node: number): boolean => {
      if (stack.has(node)) return true;
      if (visited.has(node)) return false;
      visited.add(node);
      stack.add(node);
      const neighbors = adj.get(node);
      if (neighbors) {
        for (const n of neighbors) {
          if (n === 0) continue;
          if (dfs(n)) return true;
        }
      }
      stack.delete(node);
      return false;
    };
    for (const id of adj.keys()) {
      if (dfs(id)) return 'Aux send would create a routing cycle.';
    }
    return null;
  }

  public syncAuxSendsForTrack(track: MixerTrack, allTracks?: MixerTrack[]): void {
    this.syncAuxSendsForTrackInternal(track, allTracks, true);
  }

  private syncAuxSendsForTrackInternal(track: MixerTrack, allTracks?: MixerTrack[], recomputeCompensation = true): void {
    if (this.shouldBlockLiveMutation() || !this.ctx) return;
    // Master cannot send
    if (track.id === 0) {
      const ch = this.mixerChannels.get(track.id);
      if (ch?.auxSendGains) {
        for (const g of ch.auxSendGains.values()) { try { g.disconnect(); } catch (_) {} }
        ch.auxSendGains.clear();
      }
      if (ch?.auxSendDelays) {
        for (const delay of ch.auxSendDelays.values()) { try { delay.disconnect(); } catch (_) {} }
        ch.auxSendDelays.clear();
      }
      return;
    }
    // Validate no cycle if allTracks provided
    if (allTracks) {
      const cycleReason = this.validateAuxSendsNoCycle(allTracks, { sourceId: track.id, auxSends: track.auxSends ?? [] });
      if (cycleReason) {
        console.error('[AudioEngine] Aux send update rejected', { trackId: track.id, reason: cycleReason });
        return;
      }
    }
    const channel = this.mixerChannels.get(track.id);
    if (!channel) return;
    const map = this.ensureAuxSendGainsMap(channel);
    const desired = (track.auxSends ?? []).slice(0, 2);
    const desiredIds = new Set(desired.map(s => s.targetId));
    let topologyChanged = false;
    // Remove stale
    for (const [targetId, gain] of [...map.entries()]) {
      if (!desiredIds.has(targetId)) {
        try { channel.output.disconnect(gain as unknown as AudioNode); } catch (_) {}
        try { gain.disconnect(); } catch (_) {}
        try { channel.auxSendDelays?.get(targetId)?.disconnect(); } catch (_) {}
        channel.auxSendDelays?.delete(targetId);
        map.delete(targetId);
        topologyChanged = true;
      }
    }
    // Add / update
    for (const send of desired) {
      const clamped = this.clampAuxSendAmount(send.amount);
      if (clamped <= 1e-6) {
        // Keep gain but set to 0; still connected so automation can drive it later
      }
      if (!Number.isInteger(send.targetId) || send.targetId === track.id || send.targetId === 0) continue;
      const targetChannel = this.mixerChannels.get(send.targetId);
      if (!targetChannel) {
        // Target not yet created as audio channel; ensure it exists so the send has a destination
        try { this.getOrCreateMixerChannel(send.targetId); } catch (_) {}
        const tc2 = this.mixerChannels.get(send.targetId);
        if (!tc2) continue;
        // continue to connect to tc2
      }
      const targetCh = this.mixerChannels.get(send.targetId)!;
      let gain = map.get(send.targetId);
      if (!gain) {
        gain = this.ctx.createGain();
        gain.gain.value = clamped;
        map.set(send.targetId, gain);
        try { gain.connect(targetCh.routingInput); } catch (_) {}
        topologyChanged = true;
      } else {
        // Update amount without rebuilding the route's compensation node.
        const now = this.ctx.currentTime;
        if (typeof gain.gain.setTargetAtTime === 'function') gain.gain.setTargetAtTime(clamped, now, 0.02);
        else gain.gain.value = clamped;
      }
      try { channel.output.connect(gain); } catch (_) {}
    }
    if (recomputeCompensation && topologyChanged && this.mixerChannels.has(0)) {
      const adapter = this.ensureMixerRoutingAdapter();
      const baseTracks = allTracks ?? (this.activeMixerTracks.length ? this.activeMixerTracks : this.playbackProjectMixerTracks);
      const knownTracks = new Map(baseTracks.map(item => [item.id, item]));
      knownTracks.set(track.id, track);
      const existingRoutes = new Map(
        adapter.getRoutes()
          .filter(route => route.trackId !== 0 && this.mixerChannels.has(route.trackId))
          .map(route => [route.trackId, route.targetId]),
      );
      for (const trackId of this.mixerChannels.keys()) {
        if (trackId !== 0 && !existingRoutes.has(trackId)) {
          existingRoutes.set(trackId, knownTracks.get(trackId)?.routingTargetId ?? 0);
        }
      }
      const routes = [...existingRoutes.entries()].map(([trackId, targetId]) => ({ trackId, targetId }));
      const tracksList = [...knownTracks.values()];
      const routeDelayFrames = this.applyMixerLatencyCompensation(tracksList, routes);
      const result = adapter.syncRoutes(routes, routeDelayFrames);
      if (result.valid) {
        this.restoreAuxSendConnections();
        this.applyMixerLatencyCompensation(tracksList, routes);
      }
    }
  }

  private syncAllAuxSends(tracks: MixerTrack[]): void {
    if (!this.mixerChannels.has(0)) return;
    // First validate global cycle — if any cycle, log and skip offending tracks?
    // We already validate per-track in syncAuxSendsForTrack, but do a full check first.
    const cycle = this.validateAuxSendsNoCycle(tracks);
    if (cycle) {
      console.error('[AudioEngine] Aux send sync rejected due to cycle', { reason: cycle });
      return;
    }
    for (const track of tracks) {
      if (track.id === 0) continue;
      this.syncAuxSendsForTrackInternal(track, undefined, false);
    }
    // Ensure any aux gains whose target track was removed are pruned
    const validIds = new Set(tracks.map(t => t.id));
    for (const [, ch] of this.mixerChannels) {
      if (!ch.auxSendGains) continue;
      for (const [tid, gain] of [...ch.auxSendGains.entries()]) {
        if (!validIds.has(tid)) {
          try { gain.disconnect(); } catch (_) {}
          try { ch.auxSendDelays?.get(tid)?.disconnect(); } catch (_) {}
          ch.auxSendDelays?.delete(tid);
          ch.auxSendGains.delete(tid);
        }
      }
    }
    this.restoreAuxSendConnections();
  }

  private restoreAuxSendConnections(): void {
    if (!this.ctx) return;
    for (const [, channel] of this.mixerChannels) {
      if (!channel.auxSendGains || channel.auxSendGains.size === 0) continue;
      for (const gain of channel.auxSendGains.values()) {
        try { channel.output.connect(gain); } catch (_) {}
        // gain -> target.input is already connected; but ensure it stays
        // No-op if already connected; Web Audio allows duplicate connect.
      }
      // Meter tap was restored by MixerRoutingAdapter.restoreMeterTaps; ensure aux gains don't interfere
    }
  }

  public rebuildTrackFxChain(track: MixerTrack) {
    if (this.shouldBlockLiveMutation() || !this.ctx) return;
    const ctx = this.ctx;
    const channel = this.getOrCreateMixerChannel(track.id);

    // FX-map lifecycle safety: capture the effects this track's previous chain
    // owned *before* the teardown, because that is the only reference to them
    // once the registry entry is cleared. `disconnect()` alone would leave a
    // started modulator running forever, so a retired chain is disposed.
    // An offline render must be excluded from that rule: while a render is
    // running, the chains being (re)built belong to the render, and the entries
    // a live take owns are never the render's to release.
    const previousEffects = this.__fxSlotEffectMaps.get(track.id);
    const mayReleasePrevious = !this.isOfflineRendering;
    // The node list of that chain, in wiring order, so a replacement that fails
    // can be rolled back to it instead of leaving it disconnected but owned.
    const previousFxNodes = channel.fxNodes.slice();
    const hasNativeInsert = track.fxSlots.some(slot => slot.type === 'vst3' &&
      (slot.enabled || this.nativeMixerEffects.isPrepared(track.id, slot.id, ctx, slot.vst3Effect)));

    // A native insert must never disappear into a successful dry rebuild. Mixer
    // graphs can be synchronized before async helper preparation; in that state
    // fail closed (silence this track) and let Play's preparation rebuild it.
    const missingNative = this.nativeVst3OfflineEffectPass ? undefined : track.fxSlots.find(slot => slot.enabled && slot.type === 'vst3' &&
      (!slot.vst3Effect || !this.nativeMixerEffects.nodeFor(track.id, slot.id, ctx, slot.vst3Effect)));
    if (missingNative) {
      try { channel.mixInput.disconnect(); } catch (_) {}
      for (const node of previousFxNodes) { try { node.disconnect(); } catch (_) {} }
      channel.fxNodes = [];
      this.disposeFxSlotEffects(previousEffects?.values());
      this.__fxSlotEffectMaps.delete(track.id);
      reportVst3MixerEffect(track.id, missingNative.id,
        'Native effect is not prepared for this mixer graph. Track audio was withheld instead of bypassing the saved insert. Start Play again after relinking/preparation.');
      return;
    }

    // Disconnect existing FX (best-effort: one node refusing to let go must not
    // abort the rebuild of the rest of the chain).
    try { channel.mixInput.disconnect(); } catch (_) {}
    channel.fxNodes.forEach(node => {
      try {
        node.disconnect();
      } catch (_) {}
    });
    channel.fxNodes = [];

    // Clear this track's slot-effect entries up front. A build that fails
    // halfway must not leave the registry naming effects that never became a
    // chain — the live setters report success on anything the registry holds.
    this.__fxSlotEffectMaps.delete(track.id);

    let currentSource: AudioNode = channel.mixInput;

    // Build the chain and populate the slot-effect maps.
    // We call createEffect directly so we have access to the full effect object
    // for the live parameter/mix update registry.
    const slotEffectsMap = new Map<string, AudioEffect>();
    const createdEffects: AudioEffect[] = [];
    const streamPass = this.nativeVst3OfflineEffectPass?.stream;
    if (streamPass) {
      // A rebuild replaces this track's chain, so the taps and override buses
      // of the chain it retires must not be fed or read by the pass.
      for (const capture of streamPass.captures.values()) {
        if (capture.trackId !== track.id) continue;
        capture.tap?.dispose();
        capture.tap = undefined;
        capture.upstream = undefined;
      }
      for (const override of streamPass.overrides.values()) {
        if (override.trackId !== track.id) continue;
        try { override.bus?.disconnect(); } catch (_) {}
        override.bus = undefined;
        override.superseded = false;
      }
    }
    try {
      track.fxSlots.forEach(slot => {
        if (!slot.enabled && slot.type !== 'vst3') return;
        if (slot.type === 'vst3') {
          const offlinePass = this.nativeVst3OfflineEffectPass;
          if (offlinePass?.stream) {
            // Phase 10G streamed pass: the same tap point and the same
            // replace-everything-upstream override as the full-buffer pass
            // below, exchanged in bounded windows instead of whole-song buffers.
            const stream = offlinePass.stream;
            const key = mixerFxRuntimeKey(track.id, slot.id);
            const capture = stream.captures.get(key);
            if (capture) {
              // `discrete` is the up-mix rule of the channel splitter the
              // full-buffer capture pass puts at this point.
              const tap = new OfflineStreamTap(ctx, stream.totalFrames, 'discrete', `before ${slot.name}`);
              currentSource.connect(tap.node);
              tap.node.connect(ctx.destination);
              capture.tap = tap;
              capture.upstream = currentSource;
            }
            const streamed = stream.overrides.get(key);
            if (streamed) {
              for (const other of stream.overrides.values()) {
                if (other !== streamed && other.trackId === track.id && other.bus) other.superseded = true;
              }
              const bus = ctx.createGain();
              streamed.bus = bus;
              currentSource = bus;
              channel.fxNodes.push(bus);
            }
            return;
          }
          if (offlinePass) {
            const key = mixerFxRuntimeKey(track.id, slot.id);
            if (offlinePass.captureKey === key) {
              const tap = this.nativeVst3OfflineTapMerger;
              if (!tap) throw new Error(`Native Mixer effect ${slot.name} capture tap is unavailable.`);
              const splitter = ctx.createChannelSplitter(2);
              currentSource.connect(splitter);
              splitter.connect(tap, 0, offlinePass.captureChannelStart);
              splitter.connect(tap, 1, offlinePass.captureChannelStart + 1);
            }
            const override = offlinePass.overrides.get(key);
            if (override) {
              if (override.length !== offlinePass.expectedFrameCount || override.sampleRate !== ctx.sampleRate) {
                throw new Error(`Native Mixer effect ${slot.name} PCM override mismatch: ${override.length} frames @ ${override.sampleRate} Hz, expected ${offlinePass.expectedFrameCount ?? 'unknown'} @ ${ctx.sampleRate} Hz.`);
              }
              const source = ctx.createBufferSource();
              source.buffer = override;
              currentSource = source;
              channel.fxNodes.push(source);
              source.start(offlinePass.startTimeSeconds ?? 0);
            }
            // During the capture pass, this slot is tapped above and bypassed
            // only inside the offline graph. Its real native output is rendered
            // in the authorized helper and injected by the next production pass.
            return;
          }
          const nativeNode = this.nativeMixerEffects.nodeFor(track.id, slot.id, ctx, slot.vst3Effect);
          if (!nativeNode) {
            if (!slot.enabled) return; // A disabled, unprepared slot has no live pipeline to compensate.
            throw new Error(`VST3 Mixer effect ${slot.name} is not prepared; no dry substitute was installed.`);
          }
          // Keep a previously prepared node in-chain when the user bypasses it:
          // the worklet emits its exact dry block at the same fixed due frame.
          this.nativeMixerEffects.setBypassed(track.id, slot.id, !slot.enabled);
          currentSource.connect(nativeNode);
          currentSource = nativeNode;
          channel.fxNodes.push(nativeNode);
          return;
        }

        // Offline renders must reuse the seeded impulse prepared by
        // renderTimelineOffline so repeated exports are byte-identical.
        // getOfflineReverbImpulseResponse() returns undefined outside an
        // offline render, so the live path keeps its per-chain impulse.
        const effect = createEffect(ctx, slot, this.getOfflineReverbImpulseResponse());
        if (!effect) return;

        // The factory returns composite effects with distinct input/output nodes.
        // Register that boundary so getChainEnd routes the processed signal
        // (including the WetDryEffect output) to the next slot or channel panner.
        setChainEnd(effect.input, effect.output);

        // Track the effect keyed by slot.id for live updates.
        // The WetDry wrapper (or inner effect) is what setParameter operates on.
        slotEffectsMap.set(slot.id, effect);
        createdEffects.push(effect);

        const fxNode = effect.input;
        if (fxNode) {
          currentSource.connect(fxNode);
          const chainEnd = getChainEnd(fxNode);
          currentSource = chainEnd;
          channel.fxNodes.push(fxNode);
          if (chainEnd !== fxNode) channel.fxNodes.push(chainEnd);
        }
      });
    } catch (error) {
      // The factory rejects a slot it cannot build (a persisted `mix` outside
      // [0, 1] is the reachable case), which leaves the slots before it
      // constructed and connected. Release exactly what this build created,
      // plus the chain it retired, and re-bypass the channel so a half-built
      // chain can neither keep modulating nor mute the track. The error is
      // rethrown: the caller must not be told a chain exists when it does not.
      this.disposeFxSlotEffects(createdEffects);
      if (mayReleasePrevious) this.disposeFxSlotEffects(previousEffects?.values());
      try {
        channel.mixInput.disconnect();
      } catch (_) {}
      channel.fxNodes = [];
      if (!hasNativeInsert) {
        try { channel.mixInput.connect(channel.panner); } catch (_) {}
      } else {
        const failedSlot = track.fxSlots.find(slot => slot.type === 'vst3');
        if (failedSlot) reportVst3MixerEffect(track.id, failedSlot.id,
          `Native Mixer effect chain could not be wired: ${error instanceof Error ? error.message : String(error)}. Track audio was withheld.`);
      }
      throw error;
    }

    // FX-map lifecycle safety (review follow-up): the chain is not a
    // replacement until its tail is wired into the channel. That last connect is
    // the one call here that can fail on a node the engine no longer owns (a
    // real context answers `InvalidAccessError`/`InvalidStateError` when the
    // target belongs to another or a closed context), so the retired chain must
    // still be intact when it does: disposing before this line would leave the
    // track with neither the old chain nor the new one.
    try {
      currentSource.connect(channel.panner);
    } catch (error) {
      // The replacement cannot complete, so it never becomes the running chain:
      // release exactly what this build created — its modulators included — and
      // take its half-wired nodes off the channel.
      this.disposeFxSlotEffects(createdEffects);
      try { channel.mixInput.disconnect(); } catch (_) {}
      channel.fxNodes = [];
      // Then put the retired chain back, rather than leaving it disconnected but
      // registered: an entry nobody touches again is a started oscillator
      // running indefinitely with no owner that could ever release it. Restoring
      // is preferred over disposing here because this failure is environmental
      // (a node the context will not accept), not a corrupt slot — the chain the
      // user was hearing is still perfectly usable.
      const restored = !hasNativeInsert && previousFxNodes.length > 0
        && this.restoreFxChainNodes(channel, previousFxNodes);
      if (restored) {
        if (previousEffects && previousEffects.size > 0) {
          this.__fxSlotEffectMaps.set(track.id, previousEffects);
        }
      } else {
        // Restoration is impossible (nothing to re-wire, or the same broken edge
        // rejected it too), so the outcome is deterministic: keep the direct
        // bypass so the track is not muted, and dispose the effects that can no
        // longer reach the mix instead of leaving them owned-but-unusable.
        this.__fxSlotEffectMaps.delete(track.id);
        if (mayReleasePrevious) this.disposeFxSlotEffects(previousEffects?.values());
        if (!hasNativeInsert) {
          try {
            channel.mixInput.connect(channel.panner);
          } catch (_) {
            // Swallowed on purpose: the original connection failure below is the
            // caller's signal, and a channel that cannot wire its own bypass has
            // already reported that by failing the rebuild.
          }
        } else {
          const failedSlot = track.fxSlots.find(slot => slot.type === 'vst3');
          if (failedSlot) reportVst3MixerEffect(track.id, failedSlot.id,
            `Native Mixer effect chain could not be restored: ${error instanceof Error ? error.message : String(error)}. Track audio was withheld.`);
        }
      }
      throw error;
    }

    // The replacement is fully connected and installed; only now may the
    // retired chain be released.
    if (mayReleasePrevious) this.disposeFxSlotEffects(previousEffects?.values());

    // Store the map for this track in the native registry.
    if (slotEffectsMap.size > 0) this.__fxSlotEffectMaps.set(track.id, slotEffectsMap);
    // Phase 15: the chain that is now rendering owns new AudioParams. Rebinding
    // here points the automation scheduler at the replacement effects — `bind`
    // drops the disposed chain's AudioParams, so no scheduled ramp can ever be
    // written into an effect the user can no longer hear.
    this.bindSampleAccurateAutomationTargets();
    if (
      this.isPlaying
      && !this.isOfflineRendering
      && this.activePlayMode === 'song'
      && this.transport?.getState().playing
      && this.activeMixerTracks.some(activeTrack => activeTrack === track)
    ) {
      this.rebaseAutomationAtPosition(this.transport.getState().positionSeconds);
    }
  }

  /**
   * FX-map lifecycle safety: release effects the native registry owned.
   *
   * Best-effort by design: disposal is the only call that stops the modulator
   * oscillators `ChorusEffect` and the tape composite start, so one effect
   * refusing to die (a node that is already gone, a context that closed under
   * it) must never strand the other effects of the same chain. Each effect
   * guards its own teardown, so an error here cannot leave that effect
   * half-disposed in a way the next attempt would corrupt.
   */
  private disposeFxSlotEffects(effects: Iterable<AudioEffect> | undefined): void {
    if (!effects) return;
    for (const effect of effects) {
      try {
        effect.dispose();
      } catch (_) {
        // Intentionally swallowed — see above. The remaining effects are still
        // disposed, and the caller has already detached the channel wiring.
      }
    }
  }

  /**
   * FX-map lifecycle safety: re-wire a channel with the node list of the chain it
   * just retired, so a replacement that failed to connect does not strand that
   * chain disconnected-but-owned (or its modulators running with nobody left to
   * release them).
   *
   * `fxNodes` is written by `rebuildTrackFxChain` as `[…, effect.input, chainEnd?]`
   * in signal order, with the same list `getChainEnd` resolved while building, so
   * replaying it reproduces the graph exactly: the previous source (the channel
   * pre-FX summing input to begin with) connects to each entry, and an entry that is only
   * recorded because it is the tail of the effect before it is used as a source,
   * never as a target.
   *
   * Best-effort by contract: any rejection during the re-wire leaves the channel
   * fully detached and reports `false`, which makes the caller's fallback
   * (bypass + release) the only remaining state. A channel that ends up restored
   * is reported `true` only once its tail reaches the panner again.
   */
  private restoreFxChainNodes(channel: MixerChannel, nodes: AudioNode[]): boolean {
    let source: AudioNode = channel.mixInput;
    try {
      for (let index = 0; index < nodes.length; index += 1) {
        const node = nodes[index]!;
        source.connect(node);
        const chainEnd = getChainEnd(node);
        source = chainEnd;
        // Skip an entry that is the tail of the effect just wired: it is a
        // source, not a second target.
        if (chainEnd !== node && nodes[index + 1] === chainEnd) index += 1;
      }
      source.connect(channel.panner);
      channel.fxNodes = nodes;
      return true;
    } catch (_) {
      // Never leave a part-restored chain behind: it would be audible, unwired
      // and unregistered at the same time.
      channel.fxNodes = [];
      try { channel.mixInput.disconnect(); } catch (_) {}
      return false;
    }
  }

  /**
   * FX-map lifecycle safety: is a registry entry still naming the chain the
   * engine renders with?
   *
   * - `'track'` — nothing on this track's chain can be reached any more: its
   *   mixer channel is gone (a removal that did not come through
   *   `removeMixerChannel`), or the effect's nodes belong to a different
   *   `BaseAudioContext` than the engine is currently using (a closed context
   *   replaced by `init()`, or a finished offline render). Every slot entry of
   *   that track is obsolete.
   * - `'slot'` — the chain is live but this slot's node is no longer wired in
   *   (bypassed or replaced), so only that entry goes.
   * - `null` — the entry is current and may be written to.
   *
   * `AudioNode.context` is undefined on the lightweight contexts the engine
   * tests install, so the context rule only applies when both sides expose one
   * (a real `BaseAudioContext` always does).
   */
  private fxSlotEntryStaleness(trackId: number, effect: AudioEffect): 'track' | 'slot' | null {
    const channel = this.mixerChannels.get(trackId);
    if (!channel) return 'track';
    const effectContext = (effect.input as { context?: BaseAudioContext } | undefined)?.context;
    if (effectContext && this.ctx && effectContext !== (this.ctx as unknown as BaseAudioContext)) return 'track';
    if (!channel.fxNodes.includes(effect.input)) return 'slot';
    return null;
  }

  /**
   * FX-map lifecycle safety: drop the entries of a track whose chain can no
   * longer be written to, so a caller is told to rebuild instead of being told
   * an obsolete effect took the value.
   *
   * Review follow-up: the effects are released *before* their references go.
   * An entry that has just been classified stale can never be reached again,
   * and `disconnect()` is not enough — only `dispose()` stops the modulator
   * oscillators that `ChorusEffect` and the tape composite start during
   * construction, so invalidating without disposal traded a wrong "applied"
   * answer for a permanently running oscillator.
   *
   * Disposal is scoped to exactly what is invalidated: the remaining slots of
   * the same track (still wired into the running chain) and every other track
   * are left alone — during an offline render the live take lives in its own
   * registry, so it is never reachable from here — and one throwing
   * `dispose()` cannot strand its siblings (`disposeFxSlotEffects`).
   */
  private invalidateFxSlotEntries(trackId: number, slotId?: string): void {
    if (slotId === undefined) {
      const obsoleteEffects = this.__fxSlotEffectMaps.get(trackId);
      this.__fxSlotEffectMaps.delete(trackId);
      this.disposeFxSlotEffects(obsoleteEffects?.values());
      return;
    }
    const slotEffects = this.__fxSlotEffectMaps.get(trackId);
    if (!slotEffects) return;
    const obsoleteEffect = slotEffects.get(slotId);
    slotEffects.delete(slotId);
    if (obsoleteEffect) this.disposeFxSlotEffects([obsoleteEffect]);
    if (slotEffects.size === 0) this.__fxSlotEffectMaps.delete(trackId);
  }

  /**
   * FX-map lifecycle safety: discard every node and effect bound to a context
   * the engine has left behind. Called by `init()` when it is about to replace
   * a closed context; on a first boot (no previous context) it is never reached.
   */
  private invalidateContextBoundAudioState(): void {
    void this.releaseNativeInstruments();
    for (const [, slotEffects] of this.__fxSlotEffectMaps) {
      this.disposeFxSlotEffects(slotEffects.values());
    }
    this.__fxSlotEffectMaps = new Map();
    this.mixerChannels = new Map();
    this.channelPanners = new Map();
    // The routing adapter holds a reference to the discarded channel map, so it
    // is rebuilt lazily against the new context (`ensureMixerRoutingAdapter`).
    this.mixerRoutingAdapter = null;
    this.mixerRoutingChannelMap = null;
  }

  /**
   * Legacy single-switch FX factory. Phase 10C-B deliberately kept it in sync
   * with `liveFxChainHardening.createEffect` for chorus, and
   * `phase10cB.test.ts` still exercises that defensive contract on the
   * unwrapped path, so the factory is retained.
   *
   * Phase 58 removed the dead mixer `gross_beat` insert from `FxType`. Its
   * unity-gain branch had no defensive contract and is gone; slots persisted
   * by pre-Phase-58 projects now fall through to `default` and are dropped.
   * Phase 57's master-bus `grossBeat` amplitude gate is a separate subsystem
   * (see `grossBeatGate.ts`) and is unaffected.
   */
  private createFxNode(slot: FxSlot): AudioNode | null {
    if (!this.ctx) return null;
    const ctx = this.ctx;
    // Use the authoritative FX-chain factory from liveFxChainHardening.
    // This eliminates the duplicated implementation and ensures live playback,
    // offline rendering, and tests all share the same FX graph with consistent
    // wet/dry handling, reverb tail, and live parameter support.
    // Same offline-impulse plumbing as rebuildTrackFxChain: the getter only
    // yields the seeded impulse while an offline render is running.
    const effect = createEffect(ctx, slot, this.getOfflineReverbImpulseResponse());
    if (!effect) return null;
    // CompositeEffect.input is the AudioNode that rebuildTrackFxChain expects.
    // The effect already owns its output chain via setChainEnd inside createEffect,
    // so we return the input node and let the caller wire it through getChainEnd.
    return effect.input;
  }

  // Instrument sound triggers
  public playNote(
    channel: Channel,
    note: Note,
    startTime?: number,
    bpm?: number,
    midiChannel?: number,
    /**
     * Explicit voice origin (pitch-bend S2). Threaded, never inferred from
     * `midiChannel`: transport dispatch passes `'pattern'`, the live MIDI
     * bridge passes `'live-input'`, UI one-shots pass `'preview'`. Omit only
     * from legacy callers — the voice is then bend-immune.
     */
    origin?: VoiceOrigin,
    /**
     * Normalized bend (−1..1) already in effect at this note's onset
     * (pattern lane value). Applied once via the voice handle at `time`.
     * Only the pattern controller (S3) supplies this; live/preview callers
     * leave it undefined (centred).
     */
    initialPitchBend?: number,
  ) {
    if (this.shouldBlockLiveMutation()) return;
    if (!this.ctx) this.init();
    const ctx = this.ctx!;
    const time = startTime ?? ctx.currentTime;
    const resolvedBpm = typeof bpm === 'number' && Number.isFinite(bpm) && bpm > 0 ? bpm : this.getRenderBpm();

    // Check if arpeggiator is enabled on this channel
    if (channel.arp && channel.arp.enabled) {
      // Arp voices are tagged 'arp' inside playSingleVoice calls below and do
      // not inherit the trigger note's origin or initial bend: the
      // arpeggiator owns its spawned voices.
      this.playArpSequence(channel, note, time, resolvedBpm);
      return;
    }

    this.playSingleVoice(channel, note, time, midiChannel, resolvedBpm, origin, initialPitchBend);
  }

  /**
   * The authoritative tempo for instrument rendering, in BPM.
   *
   * Phase 1B: renderers receive this so they can convert `Note.duration`
   * (sixteenth-note steps) into a gate in seconds. It is the engine's live
   * tempo, which `App` keeps in sync with `ProjectState.meta.bpm` and which
   * `renderTimelineOffline` sets to the export's own tempo before scheduling —
   * so a renderer never guesses, and an export gate always equals the gate the
   * user monitored.
   */
  private getRenderBpm(): number {
    return Number.isFinite(this.bpm) && this.bpm > 0 ? this.bpm : 120;
  }

  public playSingleVoice(
    channel: Channel,
    note: Note,
    time: number,
    midiChannel?: number,
    bpmOverride?: number,
    /** Explicit voice origin (pitch-bend S2); see `playNote`. */
    origin?: VoiceOrigin,
    /** Normalized onset bend applied once via the voice handle (S2). */
    initialPitchBend?: number,
  ) {
    if (this.shouldBlockLiveMutation() || !this.ctx) return;
    if (channel.mute) return;
    if (
      this.isPlaying &&
      this.activeChannels.some(candidate => candidate.id === channel.id) &&
      !this.isChannelAudibleInTake(channel)
    ) {
      return;
    }

    if (!this.isOfflineRendering && shouldTransmitExternalMidi(channel)) {
      const midiBpm =
        typeof bpmOverride === 'number' && Number.isFinite(bpmOverride) && bpmOverride > 0
          ? bpmOverride
          : this.getRenderBpm();
      this.midiOutputScheduler.scheduleChannelNote({
        channel,
        note,
        onsetAudioTimeSeconds: time,
        bpm: midiBpm,
        contextCurrentTimeSeconds: this.ctx.currentTime,
        liveInputMidiChannel: midiChannel,
      });
    }

    if (shouldSuppressInternalChannelAudio(channel)) {
      return;
    }

    if (this.sequencerDispatchDepth > 0 && this.activeChannelFreezes.has(channel.id)) {
      // Phase 10H: this sequenced voice is already inside the channel's frozen
      // render, so sounding it would double the channel. The note still sends
      // the note-triggered sidechain pulse it always sent, so tracks ducked by
      // this channel keep pumping. Notes played by hand (keyboard, MIDI input,
      // previews) are not sequenced and still reach the instrument.
      this.triggerSidechainDucking(channel.mixerTrackId, time);
      return;
    }
    if (this.sequencerDispatchDepth > 0 && this.nativeResumingChannelIds.has(channel.id)) {
      // Phase 10H: the channel just left its freeze mid-take and its plug-in is
      // still loading. A live VST3 session must be ready before the transport
      // hands it a note (it fails with "not prepared before the transport
      // deadline" otherwise), so sequenced notes are held back until it is.
      this.triggerSidechainDucking(channel.mixerTrackId, time);
      return;
    }

    const mixerChannel = this.getOrCreateMixerChannel(channel.mixerTrackId);
    const voiceId = midiChannel === undefined
      ? `${channel.id}-${note.pitch}-${Math.random()}`
      : `${channel.id}-${note.pitch}-midi-${midiChannel}-${Math.random()}`;

    // Trigger Dynamic Sidechain Ducking on receiving tracks
    this.triggerSidechainDucking(channel.mixerTrackId, time);

    if (this.instrumentRegistry.scope?.(channel.instrumentType) === 'channel') {
      // Shared polyphonic output: never route the entire native instrument
      // through the first note's disposable trim/pan nodes.
      try {
        const destination = this.getOrCreateChannelPanner(channel, time) ?? mixerChannel.input;
        const handle = this.instrumentRegistry.get(channel.instrumentType)({
          channel, note, time, destination, audioContext: this.ctx, voiceId,
          bpm: this.getRenderBpm(), channelPanApplied: true, midiChannel,
          voiceOrigin: origin,
          initialPitchBend,
          onEnded: () => {
            this.activeVoices.delete(voiceId);
            this.activeVoiceOrigins.delete(voiceId);
          },
        });
        if (handle) {
          // Pitch-bend S2: register the explicit origin, then apply any
          // onset bend once through the handle (no-op for handles without a
          // bend surface, e.g. the native VST3 scope until S7).
          if (origin) this.activeVoiceOrigins.set(voiceId, origin);
          if (initialPitchBend !== undefined) {
            try { handle.setPitchBend?.(initialPitchBend, time); } catch (_) {}
          }
          this.activeVoices.set(voiceId, handle);
        }
      } catch (error) {
        reportVst3(channel.id, error instanceof Error ? error.message : String(error));
        if (this.nativeOffline) throw error; // export must not succeed with missing native audio
      }
      return;
    }


    let voiceHandle: InstrumentVoiceHandle | void;
    // Pitch-bend S2: origin actually registered for this voice. Starts as the
    // caller's origin; the sampler fallback below re-tags it 'fallback'.
    let registeredVoiceOrigin: VoiceOrigin | undefined = origin;
    let notePanner: StereoPannerNode | null = null;
    let voiceTrimGain: GainNode | null = null;
    const cleanupNotePanner = () => {
      if (notePanner) {
        try {
          notePanner.disconnect();
        } catch (_) {}
        notePanner = null;
      }
      if (voiceTrimGain) {
        try {
          voiceTrimGain.disconnect();
        } catch (_) {}
        voiceTrimGain = null;
      }
      this.activeVoiceChannelVolumes?.delete(voiceId);
    };
    const onEnded = () => {
      cleanupNotePanner();
      if (voiceHandle && this.activeVoices.get(voiceId) === voiceHandle) {
        this.activeVoices.delete(voiceId);
        this.activeVoiceOrigins.delete(voiceId);
      }
      this.removeDrumPadChokeVoice(voiceId, voiceHandle);
    };

    const pad = channel.instrumentType === 'drumpad'
      ? channel.drumPads?.find(candidate => candidate.note === note.pitch)
      : undefined;
    const chokeGroup = pad?.chokeGroup || 0;
    const sampledDrumPadBuffer = pad?.sampleId
      ? this.sampleBuffers.get(pad.sampleId)
      : undefined;
    const canChokeDrumPad =
      channel.instrumentType === 'drumpad' &&
      Boolean(pad?.sampleId) &&
      Boolean(sampledDrumPadBuffer) &&
      chokeGroup > 0;

    const usesCustomSamplerOverride =
      channel.instrumentType !== 'drumpad' && Boolean(channel.customSample && channel.customSample.id);
    const renderer = channel.instrumentType === 'drumpad'
      ? this.instrumentRegistry.get('drumpad')
      : usesCustomSamplerOverride
        ? this.instrumentRegistry.get('sampler')
        : this.instrumentRegistry.get(channel.instrumentType);

    const hasNotePan = typeof note.pan === 'number' && Number.isFinite(note.pan);
    let voiceDestination: AudioNode = mixerChannel.input;
    let channelPanApplied = false;

    if (hasNotePan) {
      // Note-level pan overrides Channel.pan for this specific voice without
      // mutating the shared channel panner used by other notes on the channel.
      const rendererOwnsNotePanner =
        channel.instrumentType === 'independent_pluck' && !usesCustomSamplerOverride;
      if (rendererOwnsNotePanner) {
        voiceDestination = mixerChannel.input;
        channelPanApplied = false;
      } else if (typeof this.ctx.createStereoPanner === 'function' && mixerChannel?.input) {
        notePanner = this.ctx.createStereoPanner();
        this.applyPanToNode(notePanner, note.pan!, time);
        if (typeof (notePanner as unknown as { connect?: unknown }).connect === 'function') {
          notePanner.connect(mixerChannel.input);
        }
        voiceDestination = notePanner;
        channelPanApplied = true;
      }
    } else {
      const channelPanner = this.getOrCreateChannelPanner(channel, time);
      if (channelPanner) {
        voiceDestination = channelPanner;
        channelPanApplied = true;
      }
    }

    const rawVol = typeof channel.volume === 'number' && Number.isFinite(channel.volume)
      ? Math.max(0, channel.volume)
      : 0.8;
    const baseVolume = rawVol > 1e-4 ? rawVol : 1;
    const rendererChannel = rawVol > 1e-4 ? channel : { ...channel, volume: 1 };
    let rendererDestination: AudioNode = voiceDestination;

    if (typeof this.ctx.createGain === 'function' && voiceDestination) {
      voiceTrimGain = this.ctx.createGain();
      if (rawVol <= 1e-4) {
        this.applyGainToNode(voiceTrimGain, 0, time);
      }
      if (typeof (voiceTrimGain as unknown as { connect?: unknown }).connect === 'function') {
        voiceTrimGain.connect(voiceDestination);
      }
      rendererDestination = voiceTrimGain;
    }

    let rendererFailed = false;
    try {
      voiceHandle = renderer({
        channel: rendererChannel,
        note,
        time,
        destination: rendererDestination,
        audioContext: this.ctx!,
        voiceId,
        bpm: this.getRenderBpm(),
        channelPanApplied,
        voiceOrigin: origin,
        initialPitchBend,
        onEnded,
        getSampleBuffer: (id) => this.sampleBuffers.get(id),
      });
    } catch (error) {
      rendererFailed = true;
      console.error('[AudioEngine] Instrument renderer failed', {
        instrumentType: channel.instrumentType,
        voiceId,
        error,
      });
    }

    if (rendererFailed) {
      cleanupNotePanner();
      return;
    }

    if (!voiceHandle && (channel.customSample?.id || channel.instrumentType === 'sampler')) {
      // Preserve the pre-22C sampler behavior: an unavailable custom sample,
      // and a sampler channel without a sample, both fall back to subtractive synthesis.
      try {
        voiceHandle = renderSubtractiveSynthVoice({
          channel: rendererChannel,
          note,
          time,
          destination: rendererDestination,
          audioContext: this.ctx!,
          voiceId,
          bpm: this.getRenderBpm(),
          channelPanApplied,
          // Pitch-bend S2: the substitute voice is tagged 'fallback', never
          // the origin of the note it stands in for, so a pattern lane's
          // mid-note dispatch never reaches it. The engine still applies any
          // supplied onset bend below — the substitute stands in for the
          // pattern voice, so it plays the intended onset tuning.
          // Registration below uses the same tag.
          voiceOrigin: 'fallback',
          initialPitchBend,
          onEnded,
        });
        registeredVoiceOrigin = 'fallback';
      } catch (error) {
        cleanupNotePanner();
        console.error('[AudioEngine] Sampler fallback renderer failed', {
          instrumentType: channel.instrumentType,
          voiceId,
          error,
        });
        return;
      }
    }

    if (
      voiceHandle &&
      (typeof voiceHandle !== 'object' || typeof voiceHandle.stop !== 'function')
    ) {
      cleanupNotePanner();
      console.error('[AudioEngine] Instrument renderer returned an invalid voice handle', {
        instrumentType: channel.instrumentType,
        voiceId,
      });
      return;
    }

    if (!voiceHandle) {
      // Phase 1C (D9): the drum-pad sample route is the only sampler-family
      // path with no substitute voice. A pad whose referenced asset could not
      // be restored therefore used to become completely silent with no
      // diagnostic anywhere in the stack — `renderDrumPadVoice` bare-returns,
      // and the fallback branch above only fires for `customSample?.id ||
      // sampler`, which a drum-pad channel never satisfies. Report it through
      // the engine's existing diagnostic channel so the dropped voice is at
      // least observable. This deliberately does NOT invent a substitute
      // voice: a drum pad is not a synth lead, and playing one would be a new
      // sound-design decision, not a bug fix.
      if (channel.instrumentType === 'drumpad' && pad?.sampleId && !sampledDrumPadBuffer) {
        console.error('[AudioEngine] Drum pad sample unavailable', {
          instrumentType: channel.instrumentType,
          voiceId,
          sampleId: pad.sampleId,
          pitch: note.pitch,
        });
      }
      cleanupNotePanner();
      return;
    }

    if (canChokeDrumPad) {
      this.stopDrumPadChokeGroup(chokeGroup, time);
    }

    if (voiceTrimGain) {
      if (!this.activeVoiceChannelVolumes) {
        this.activeVoiceChannelVolumes = new Map();
      }
      this.activeVoiceChannelVolumes.set(voiceId, {
        channelId: channel.id,
        baseVolume,
        gainNode: voiceTrimGain,
      });
    }

    // Pitch-bend S2: register the explicit origin and apply any onset bend
    // exactly once through the handle. Voices without a bend surface simply
    // ignore the bend (feature-checked here, never assumed).
    if (registeredVoiceOrigin) this.activeVoiceOrigins.set(voiceId, registeredVoiceOrigin);
    if (initialPitchBend !== undefined) {
      try { voiceHandle.setPitchBend?.(initialPitchBend, time); } catch (_) {}
    }
    this.activeVoices.set(voiceId, voiceHandle);
    if (canChokeDrumPad && chokeGroup > 0) {
      const voices = this.activeDrumPadVoices.get(chokeGroup) || new Map<string, InstrumentVoiceHandle>();
      voices.set(voiceId, voiceHandle);
      this.activeDrumPadVoices.set(chokeGroup, voices);
    }
  }

  private stopDrumPadChokeGroup(group: number, time: number) {
    const voices = this.activeDrumPadVoices.get(group);
    if (!voices) return;

    for (const [voiceId, handle] of voices) {
      try {
        handle.stop(time);
      } catch (_) {}
      this.cleanupVoiceChannelVolume(voiceId);
      if (this.activeVoices.get(voiceId) === handle) {
        this.activeVoices.delete(voiceId);
        this.activeVoiceOrigins.delete(voiceId);
      }
    }
    this.activeDrumPadVoices.delete(group);
  }

  private removeDrumPadChokeVoice(
    voiceId: string,
    handle: InstrumentVoiceHandle | void,
  ) {
    if (!handle) return;

    for (const [group, voices] of this.activeDrumPadVoices) {
      if (voices.get(voiceId) !== handle) continue;
      voices.delete(voiceId);
      if (voices.size === 0) {
        this.activeDrumPadVoices.delete(group);
      }
      break;
    }
  }
  // Real-Time Arpeggiator & Euclidean Rhythm Engine
  public generateEuclideanPattern(steps: number = 16, hits: number = 5, rotate: number = 0): boolean[] {
    const pattern = new Array(steps).fill(false);
    if (hits <= 0) return pattern;
    if (hits >= steps) return new Array(steps).fill(true);
    let bucket = 0;
    for (let i = 0; i < steps; i++) {
      bucket += hits;
      if (bucket >= steps) {
        bucket -= steps;
        pattern[i] = true;
      }
    }
    if (rotate > 0) {
      const rot = rotate % steps;
      return [...pattern.slice(steps - rot), ...pattern.slice(0, steps - rot)];
    }
    return pattern;
  }

  /**
   * Schedules the channel's arpeggiator voices for one incoming note.
   *
   * Phase 68 F1: the modal's "Strum Micro-Delay" (`ArpSettings.strumMs`, a
   * declared 0–50 ms) is applied here as a per-voice micro-delay on top of the
   * rate grid — voice 0 never moves, so a zero delay is byte-identical to the
   * historic schedule, and every later voice rolls behind it. Live playback and
   * the offline renderer both reach this method through `playNote`, so the take
   * and the bounce keep sharing one arpeggiator.
   */
  public playArpSequence(channel: Channel, rootNote: Note, startTime: number, bpm: number) {
    if (this.shouldBlockLiveMutation()) return;
    const arp = channel.arp;
    if (!arp) return;

    // Phase 1B: one canonical step table now feeds BOTH the onset spacing and
    // the note duration. `arpStepSeconds` is arithmetically identical to the
    // previous rate divisions, so Phase 70's onsets are unchanged; but the
    // duration is now expressed in STEPS instead of seconds, which is what
    // `Note.duration` means everywhere else in the product.
    const rateSteps = resolveArpRateSteps(arp.rate);
    const stepDuration = arpStepSeconds(arp.rate, bpm);
    const arpNoteDurationSteps = resolveArpNoteDurationSteps(rateSteps, arp.gate);

    const octaves = arp.octaves || 1;
    const basePitch = rootNote.pitch;
    const pitches: number[] = [];

    // Form arpeggiation chord tones
    for (let oct = 0; oct < octaves; oct++) {
      pitches.push(basePitch + oct * 12);
      pitches.push(basePitch + 3 + oct * 12);
      pitches.push(basePitch + 7 + oct * 12);
      pitches.push(basePitch + 10 + oct * 12);
    }

    let sequence: number[] = [];
    if (arp.mode === 'up') sequence = [...pitches];
    else if (arp.mode === 'down') sequence = [...pitches].reverse();
    else if (arp.mode === 'updown') sequence = [...pitches, ...pitches.slice(1, -1).reverse()];
    else if (arp.mode === 'random') sequence = [...pitches].sort(() => Math.random() - 0.5);
    else if (arp.mode === 'chord_strum') sequence = [...pitches];
    else if (arp.mode === 'euclidean') {
      const euc = this.generateEuclideanPattern(arp.euclideanSteps || 16, arp.euclideanHits || 5, arp.euclideanRotate || 0);
      let pIdx = 0;
      euc.forEach((hit, idx) => {
        if (hit) {
          // The Strum Micro-Delay rolls every voice of the sequence: voice 0
          // stays on the grid and each later voice follows by `arp.strumMs`.
          const voiceIndex = pIdx;
          const t = startTime + (idx * stepDuration) + arpStrumSecondsForVoice(arp.strumMs, voiceIndex);
          const p = pitches[pIdx % pitches.length];
          pIdx++;
          this.playSingleVoice(channel, {
            ...rootNote,
            pitch: p,
            duration: arpNoteDurationSteps
          }, t, undefined, bpm, 'arp');
        }
      });
      return;
    }

    const totalSteps = Math.min(16, sequence.length * 2);
    for (let i = 0; i < totalSteps; i++) {
      const pitch = sequence[i % sequence.length];
      const t = startTime + (i * stepDuration) + arpStrumSecondsForVoice(arp.strumMs, i);
      this.playSingleVoice(channel, {
        ...rootNote,
        pitch,
        duration: arpNoteDurationSteps
      }, t, undefined, bpm, 'arp');
    }
  }

  // ---------------------------------------------------------------------------
  // Phase 9A — level-detected sidechain (AudioWorklet detector)
  // ---------------------------------------------------------------------------

  /**
   * Subscribes to measured detector output. The callback receives the gain
   * reduction the audio thread actually applied — this is what the routing
   * modal's meter displays, so the meter can never show a value that is not
   * being applied.
   */
  public onSidechainReduction(listener: (snapshot: SidechainDetectorSnapshot) => void): () => void {
    this.sidechainReductionListeners.add(listener);
    return () => {
      this.sidechainReductionListeners.delete(listener);
    };
  }

  /** Last measured gain reduction (dB) for a destination track. */
  public getSidechainReductionDb(trackId: number): number {
    return this.sidechainReductionDb.get(trackId) ?? 0;
  }

  /** Introspection for tests/UI: is a real detector attached to this track? */
  public hasSidechainDetector(trackId: number): boolean {
    return !!this.mixerChannels.get(trackId)?.sidechainDetector;
  }

  private publishSidechainReduction(trackId: number, sourceTrackId: number, reductionDb: number): void {
    this.sidechainReductionDb.set(trackId, reductionDb);
    if (this.sidechainReductionListeners.size === 0) return;
    const snapshot: SidechainDetectorSnapshot = { trackId, sourceTrackId, reductionDb };
    for (const listener of [...this.sidechainReductionListeners]) {
      try {
        listener(snapshot);
      } catch {
        // A broken meter subscriber must never take the audio graph down.
      }
    }
  }

  /**
   * Loads the detector processor into `ctx` once. A missing/blocked
   * `audioWorklet` (or a Node test double) resolves `false`, which the caller
   * treats as "no detector": the destination keeps unity gain rather than
   * silently ducking with a fake envelope.
   */
  private ensureSidechainWorkletModule(ctx: BaseAudioContext): Promise<boolean> {
    const cached = this.sidechainWorkletLoads.get(ctx);
    if (cached) return cached;

    const worklet = (ctx as unknown as {
      audioWorklet?: { addModule?: (url: string) => Promise<void> };
    }).audioWorklet;
    const canLoad =
      !!worklet &&
      typeof worklet.addModule === 'function' &&
      typeof Blob !== 'undefined' &&
      typeof URL !== 'undefined' &&
      typeof URL.createObjectURL === 'function';

    if (!canLoad) {
      const unsupported = Promise.resolve(false);
      this.sidechainWorkletLoads.set(ctx, unsupported);
      return unsupported;
    }

    const load = (async () => {
      let moduleUrl: string | null = null;
      try {
        moduleUrl = URL.createObjectURL(new Blob([SIDECHAIN_DETECTOR_SOURCE], { type: 'application/javascript' }));
        await worklet!.addModule!(moduleUrl);
        return true;
      } catch (error) {
        if (!this.sidechainDetectorWarningIssued) {
          this.sidechainDetectorWarningIssued = true;
          console.warn(
            '[Apex Studio] Level-detected sidechain detector could not be loaded; ducking is bypassed and the destination keeps unity gain.',
            error,
          );
        }
        return false;
      } finally {
        if (moduleUrl) {
          try {
            URL.revokeObjectURL(moduleUrl);
          } catch {
            // Revocation is best effort; the module is already loaded.
          }
        }
      }
    })();
    this.sidechainWorkletLoads.set(ctx, load);
    return load;
  }

  /**
   * Attaches/updates/detaches detectors for the current context.
   *
   * Must be awaited by the offline renderer before `startRendering()`, because
   * an `OfflineAudioContext` renders the graph it has at start time and
   * `addModule` is asynchronous. Live callers use `requestSidechainDetectorSync`
   * (fire-and-forget) and therefore start with unity gain for a few frames.
   */
  public async attachSidechainDetectors(): Promise<void> {
    const ctx = this.ctx;
    if (!ctx) return;
    // Nothing to do for a project that only uses (or has no) note-triggered
    // sidechains: do not pay the AudioWorklet module load on every export.
    const wantsDetector = [...this.mixerChannels.values()].some(
      channel => !!channel.sidechainDetector || (
        !!channel.sidechain && channel.sidechain.enabled && resolveSidechainMode(channel.sidechain) === SIDECHAIN_MODE_LEVEL_DETECTED
      ),
    );
    if (!wantsDetector) {
      this.detachAllSidechainDetectors();
      return;
    }
    const ready = await this.ensureSidechainWorkletModule(ctx as unknown as BaseAudioContext);
    // The context changed while loading (render finished, live context swapped):
    // those channels belong to a different graph and must not be touched.
    if (this.ctx !== ctx) return;
    const apply = () => {
      if (!ready) {
        this.detachAllSidechainDetectors();
        return;
      }
      this.syncSidechainDetectors();
    };
    if (this.shouldBlockLiveMutation()) this.withOfflineRenderOperation(apply);
    else apply();
  }

  /** Fire-and-forget variant for live mixer mutations. */
  private requestSidechainDetectorSync(): void {
    if (!this.ctx || this.isOfflineRendering) return;
    const channels = [...this.mixerChannels.values()];
    const wantsLevel = channels.some(
      channel => !!channel.sidechain && channel.sidechain.enabled && resolveSidechainMode(channel.sidechain) === SIDECHAIN_MODE_LEVEL_DETECTED,
    );
    const hasDetector = channels.some(channel => !!channel.sidechainDetector);
    if (!wantsLevel) {
      // Switching back to note-trigger must detach synchronously, so a stale
      // detector cannot keep driving the gain (and cannot keep the AudioParam's
      // intrinsic value at 0, which would mute the channel forever).
      if (hasDetector) {
        const detach = () => this.syncSidechainDetectors();
        if (this.shouldBlockLiveMutation()) this.withOfflineRenderOperation(detach);
        else detach();
      }
      return;
    }
    void this.attachSidechainDetectors().catch(() => {});
  }

  /**
   * Resolves which track's post-fader output a destination's detector should
   * listen to, or `null` when the route must not exist. Refusals are
   * deliberate: a self-route, a missing source, a disabled route, note-trigger
   * mode, or a route that would close a feedback loop through the destination
   * all leave the destination at unity gain.
   */
  private resolveSidechainDetectorSource(trackId: number, settings: SidechainSettings | undefined): number | null {
    if (!settings || !settings.enabled) return null;
    if (resolveSidechainMode(settings) !== SIDECHAIN_MODE_LEVEL_DETECTED) return null;
    const sourceTrackId = settings.sourceTrackId;
    if (!Number.isInteger(sourceTrackId) || sourceTrackId === trackId) return null;
    if (!this.mixerChannels.has(sourceTrackId)) return null;
    const edges: Array<{ trackId: number; targetId: number }> = (this.mixerRoutingAdapter?.getRoutes() ?? [])
      .map(route => ({ trackId: route.trackId, targetId: route.targetId }));
    // Post-fader aux sends are audio edges too: they can carry the destination's
    // signal back into the source just like a mixer route.
    for (const [auxSourceId, channel] of this.mixerChannels) {
      for (const auxTargetId of channel.auxSendGains?.keys() ?? []) {
        edges.push({ trackId: auxSourceId, targetId: auxTargetId });
      }
    }
    if (hasSidechainFeedbackCycle(edges, sourceTrackId, trackId)) return null;
    return sourceTrackId;
  }

  private applySidechainDetectorParameters(
    handle: SidechainDetectorHandle,
    settings: SidechainSettings,
    time: number,
  ): void {
    const setParam = (name: string, value: number) => {
      const param = handle.node.parameters?.get?.(name);
      if (!param) return;
      try {
        param.setValueAtTime(value, time);
      } catch {
        param.value = value;
      }
    };
    setParam('thresholdDb', settings.thresholdDb ?? -18);
    setParam('ratio', settings.ratio ?? 4);
    setParam('maxReductionDb', amountToMaxReductionDb(settings.amount));
    setParam('attackMs', settings.attackMs ?? 5);
    setParam('releaseMs', settings.releaseMs ?? 140);
  }

  private createSidechainDetector(
    trackId: number,
    channel: MixerChannel,
    sourceTrackId: number,
    settings: SidechainSettings,
    time: number,
  ): void {
    const ctx = this.ctx;
    const sourceChannel = this.mixerChannels.get(sourceTrackId);
    if (!ctx || !sourceChannel || typeof AudioWorkletNode === 'undefined') return;
    try {
      const node = new AudioWorkletNode(ctx as unknown as BaseAudioContext, SIDECHAIN_DETECTOR_PROCESSOR, {
        numberOfInputs: 1,
        numberOfOutputs: 1,
        outputChannelCount: [1],
      });
      const control = ctx.createGain();
      control.gain.value = 1;
      const duckParam = channel.duckingGain.gain;
      // The detector now owns the gain: its control signal is summed into the
      // AudioParam, so the intrinsic value must be 0 for the output to be the
      // detected gain itself rather than 1 + gain.
      duckParam.cancelScheduledValues(time);
      duckParam.setValueAtTime(0, time);

      sourceChannel.output.connect(node);
      node.connect(control);
      control.connect(duckParam);

      const handle: SidechainDetectorHandle = {
        node,
        control,
        sourceTrackId,
        connectedParam: duckParam,
        sourceOutput: sourceChannel.output,
      };
      node.port.onmessage = (event: MessageEvent) => {
        // Ignore messages from a detector that has already been replaced.
        if (channel.sidechainDetector !== handle) return;
        const payload = event.data as { reductionDb?: unknown } | null;
        const reductionDb = typeof payload?.reductionDb === 'number' && Number.isFinite(payload.reductionDb)
          ? Math.max(0, Math.min(48, payload.reductionDb))
          : 0;
        this.publishSidechainReduction(trackId, sourceTrackId, reductionDb);
      };

      channel.taps = [...(channel.taps ?? []), node];
      channel.sidechainDetector = handle;
      this.applySidechainDetectorParameters(handle, settings, time);
    } catch (error) {
      // Fail safe: no detector, no ducking, and never leave the destination
      // gain latched at 0.
      if (!this.sidechainDetectorWarningIssued) {
        this.sidechainDetectorWarningIssued = true;
        console.warn('[Apex Studio] Level-detected sidechain detector could not be created; the destination keeps unity gain.', error);
      }
      try {
        channel.duckingGain.gain.cancelScheduledValues(time);
        channel.duckingGain.gain.setValueAtTime(1, time);
      } catch {
        // Nothing else to restore.
      }
    }
  }

  /** Tears one detector down and restores the channel's unity attenuation. */
  private detachSidechainDetector(trackId: number, channel: MixerChannel, time?: number): void {
    const handle = channel.sidechainDetector;
    if (!handle) return;
    channel.sidechainDetector = undefined;
    if (channel.taps) channel.taps = channel.taps.filter(tap => tap !== handle.node);
    try {
      handle.node.port.onmessage = null;
    } catch {
      // A closed port cannot be reassigned; teardown continues.
    }
    try {
      handle.sourceOutput.disconnect(handle.node);
    } catch {
      // The edge may already be gone after a routing rebuild.
    }
    try {
      handle.node.disconnect();
    } catch {
      // Already disconnected.
    }
    try {
      handle.control.disconnect();
    } catch {
      // Already disconnected.
    }
    try {
      handle.node.port.close();
    } catch {
      // Port already closed / unavailable in this environment.
    }
    try {
      const now = time ?? this.ctx?.currentTime ?? 0;
      handle.connectedParam.cancelScheduledValues(now);
      handle.connectedParam.setValueAtTime(1, now);
    } catch {
      // A finished offline context rejects automation; it is being discarded.
    }
    this.publishSidechainReduction(trackId, handle.sourceTrackId, 0);
  }

  private detachAllSidechainDetectors(channels: Map<number, MixerChannel> = this.mixerChannels): void {
    for (const [trackId, channel] of channels) {
      if (channel.sidechainDetector) this.detachSidechainDetector(trackId, channel);
    }
  }

  private syncSidechainDetectors(): void {
    const ctx = this.ctx;
    if (!ctx) return;
    const time = ctx.currentTime;
    for (const [trackId, channel] of this.mixerChannels) {
      if (!channel.duckingGain) continue;
      const settings = channel.sidechain;
      const desiredSource = this.resolveSidechainDetectorSource(trackId, settings);
      if (channel.sidechainDetector && (desiredSource === null || channel.sidechainDetector.sourceTrackId !== desiredSource)) {
        this.detachSidechainDetector(trackId, channel, time);
      }
      if (desiredSource === null || !settings) continue;
      if (!channel.sidechainDetector) {
        this.createSidechainDetector(trackId, channel, desiredSource, settings, time);
      } else if (channel.sidechainDetector.sourceTrackId !== desiredSource) {
        // Cannot happen after the detach above, but keeps the invariant explicit.
        this.detachSidechainDetector(trackId, channel, time);
        this.createSidechainDetector(trackId, channel, desiredSource, settings, time);
      } else {
        this.applySidechainDetectorParameters(channel.sidechainDetector, settings, time);
      }
    }
  }

  // Dynamic Sidechain Ducking Processor (Kick to Bass / Lead ducking).
  //
  // Phase 9A: this is the LEGACY note-triggered envelope. It is skipped
  // entirely for level-detected destinations, whose gain is owned by the
  // detector's control signal (scheduling ramps on that AudioParam would fight
  // the detector and break the measured envelope).
  /**
   * The value a scheduling call reads from `param`.
   *
   * An in-memory offline render schedules the whole song before rendering
   * starts, so such a read returns the value the node was built with. A
   * streamed render schedules while the context is suspended part-way through,
   * where the same read would return whatever the render had reached at the
   * last window boundary. During a streamed render this returns the built
   * value, so both exports schedule the same automation. Live playback and the
   * in-memory render read the parameter itself.
   */
  private offlineBuiltParamValue(param: AudioParam): number {
    const built = this.offlineBuiltParamValues;
    if (!built) return param.value;
    let value = built.get(param);
    if (value === undefined) {
      value = param.value;
      built.set(param, value);
    }
    return value;
  }

  public triggerSidechainDucking(sourceTrackId: number, time: number) {
    if (this.shouldBlockLiveMutation() || !this.ctx) return;

    this.mixerChannels.forEach((targetChannel, targetId) => {
      if (targetId === sourceTrackId) return;
      if (targetChannel.sidechain && targetChannel.sidechain.enabled && targetChannel.sidechain.sourceTrackId === sourceTrackId) {
        if (resolveSidechainMode(targetChannel.sidechain) === SIDECHAIN_MODE_LEVEL_DETECTED) return;
        const duckAmount = targetChannel.sidechain.amount ?? 0.75;
        const attackSec = (targetChannel.sidechain.attackMs ?? 5) / 1000;
        const releaseSec = (targetChannel.sidechain.releaseMs ?? 140) / 1000;
        const minGain = Math.max(0.02, 1.0 - duckAmount);

        const duckParam = targetChannel.duckingGain.gain;
        duckParam.cancelScheduledValues(time);
        duckParam.setValueAtTime(this.offlineBuiltParamValue(duckParam), time);
        duckParam.linearRampToValueAtTime(minGain, time + attackSec);
        duckParam.exponentialRampToValueAtTime(1.0, time + attackSec + releaseSec);
      }
    });
  }

  /**
   * Phase 57: MASTER BRAKE.
   *
   * A master-gain fade to silence and back. It is NOT tape-speed deceleration,
   * a turntable slowdown or a pitch-changing tape stop - the engine has no
   * playback-rate or pitch processing to decelerate.
   */
  public triggerMasterBrake(durationMs: number = 600) {
    if (this.shouldBlockLiveMutation() || !this.ctx) return;
    const ctx = this.ctx;
    const now = ctx.currentTime;
    const durSec = durationMs / 1000;

    if (this.grossBeatNode) {
      this.grossBeatNode.gain.cancelScheduledValues(now);
      this.grossBeatNode.gain.setValueAtTime(GROSS_BEAT_OPEN_GAIN, now);
      // Master gain fade to silence, then straight back to unity.
      this.grossBeatNode.gain.exponentialRampToValueAtTime(0.0001, now + durSec);
      this.grossBeatNode.gain.setValueAtTime(GROSS_BEAT_OPEN_GAIN, now + durSec + 0.05);
    }
  }

  public setGrossBeatState(state: Partial<GrossBeatState>) {
    if (this.shouldBlockLiveMutation()) return;
    this.grossBeatState = { ...this.grossBeatState, ...state };
    if (!this.ctx || !this.grossBeatNode) return;
    const now = this.ctx.currentTime;
    if (!this.grossBeatState.enabled) {
      this.grossBeatNode.gain.cancelScheduledValues(now);
      this.grossBeatNode.gain.setTargetAtTime(GROSS_BEAT_OPEN_GAIN, now, 0.01);
    }
  }

  public getGrossBeatState(): GrossBeatState {
    return { ...this.grossBeatState };
  }

  // Music Theory Chord Voicing & Strum Engine
  public applyChordVoicing(pitches: number[], voicing: string): number[] {
    if (pitches.length <= 1) return pitches;
    const sorted = [...pitches].sort((a, b) => a - b);
    if (voicing === 'root') return sorted;
    if (voicing === 'inversion1') {
      const first = sorted.shift()!;
      return [...sorted, first + 12];
    }
    if (voicing === 'inversion2') {
      if (sorted.length >= 2) {
        const first = sorted.shift()!;
        const second = sorted.shift()!;
        return [...sorted, first + 12, second + 12];
      }
      return sorted;
    }
    if (voicing === 'drop2') {
      if (sorted.length >= 4) {
        const secondFromTop = sorted[sorted.length - 2];
        const rest = sorted.filter((_, i) => i !== sorted.length - 2);
        return [secondFromTop - 12, ...rest].sort((a, b) => a - b);
      }
      return sorted;
    }
    if (voicing === 'open_spread') {
      return sorted.map((p, idx) => (idx % 2 === 1 ? p + 12 : p));
    }
    return sorted;
  }

  // Bass Note Auto-Extractor: Extracts root notes from chord progressions
  public extractBassNotesFromChords(notes: Note[]): Note[] {
    if (!notes || notes.length === 0) return [];
    // Group notes by step
    const stepMap = new Map<number, Note[]>();
    notes.forEach(note => {
      const step = Math.round(note.start);
      if (!stepMap.has(step)) stepMap.set(step, []);
      stepMap.get(step)!.push(note);
    });

    const bassNotes: Note[] = [];
    stepMap.forEach((stepNotes, step) => {
      // Find lowest pitch
      const lowest = stepNotes.reduce((min, n) => (n.pitch < min.pitch ? n : min), stepNotes[0]);
      // Transpose down into bass range C1-C3 (24 - 48)
      let bassPitch = lowest.pitch;
      while (bassPitch > 48) bassPitch -= 12;
      while (bassPitch < 24) bassPitch += 12;

      bassNotes.push({
        id: `bass-${Date.now()}-${step}-${Math.random().toString(36).substr(2, 4)}`,
        pitch: bassPitch,
        start: lowest.start,
        duration: lowest.duration || 2,
        velocity: 0.95
      });
    });

    return bassNotes.sort((a, b) => a.start - b.start);
  }

  // Decode without publishing the result into the live sample-buffer store.
  // ZIP imports use this as a pre-commit validation step so an undecodable
  // archive cannot become the active project before its audio is usable.
  public async decodeAudioFile(file: File | Blob): Promise<{ buffer: AudioBuffer; peaks: number[]; duration: number }> {
    const ctx = this.getContext();
    const arrayBuffer = await file.arrayBuffer();
    const audioBuffer = await ctx.decodeAudioData(arrayBuffer);

    const rawData = audioBuffer.getChannelData(0);
    const numPeaks = 64;
    const blockSize = Math.floor(rawData.length / numPeaks);
    const peaks: number[] = [];
    for (let i = 0; i < numPeaks; i++) {
      let max = 0;
      for (let j = 0; j < blockSize; j++) {
        const val = Math.abs(rawData[i * blockSize + j] || 0);
        if (val > max) max = val;
      }
      peaks.push(Math.min(1.0, max));
    }
    return { buffer: audioBuffer, peaks, duration: audioBuffer.duration };
  }

  // Audio File Loader
  public async loadAudioFile(file: File | Blob, id: string): Promise<{ buffer: AudioBuffer; peaks: number[]; duration: number }> {
    const decoded = await this.decodeAudioFile(file);
    this.setSessionSampleBuffer(id, decoded.buffer);
    return decoded;
  }

  // Automation Evaluator
  public interpolateAutomationCurve(points: { x: number; y: number; tension?: number }[], relX: number): number {
    return interpolateCurve(points, relX);
  }

  public applyAutomationValue(
    target: { type: string; targetId: string | number; paramName?: string },
    value: number, // 0 to 1
    channels: Channel[],
    mixerTracks: MixerTrack[],
    atTime?: number
  ) {
    if (this.shouldBlockLiveMutation() || !this.ctx) return;
    const now = atTime ?? this.ctx.currentTime;
    if (this.renderingPreMaster && (target.type === 'master_vol' ||
      (!target.type.startsWith('channel_') && String(target.targetId).split('/')[0] === '0'))) return;

    // Phase 15: model writes below always run; the AudioParam write is skipped
    // while the sample-accurate scheduler owns this lane's parameter.
    const schedulerOwnsParams = this.schedulerOwnsAutomationParams(target);

    if (target.type === 'master_vol') {
      if (this.masterGain && !schedulerOwnsParams) {
        this.masterGain.gain.setTargetAtTime(masterOutputGainFromNormalized(value), now, 0.02);
      }
    } else if (target.type === 'channel_vol') {
      const targetVol = channelVolumeFromNormalized(value);
      const ch = channels.find(c => String(c.id) === String(target.targetId));
      if (ch) {
        ch.volume = targetVol;
      }
      this.updateChannelVolumeForActiveAudio(String(target.targetId), targetVol, now);
    } else if (target.type === 'channel_pan') {
      const ch = channels.find(c => String(c.id) === String(target.targetId));
      const targetPan = panFromNormalized(value);
      if (ch) {
        ch.pan = targetPan;
        if (!schedulerOwnsParams) this.updateChannel(ch, now);
      } else {
        const panner = this.getChannelPanner(String(target.targetId));
        if (panner) {
          const entry = this.channelPanners?.get(String(target.targetId));
          if (entry) entry.pan = this.clampChannelPan(targetPan);
          if (!schedulerOwnsParams) this.applyPanToNode(panner, targetPan, now);
        }
      }
    } else if (target.type === 'channel_filter_cutoff') {
      const ch = channels.find(c => String(c.id) === String(target.targetId));
      if (ch && ch.synthParams) {
        ch.synthParams.filterCutoff = filterCutoffFromNormalized(value);
      }
    } else if (target.type === 'mixer_vol') {
      const trk = mixerTracks.find(t => t.id === Number(target.targetId));
      if (trk) {
        trk.volume = mixerVolumeFromNormalized(value);
      }
      const mixerChannel = this.mixerChannels.get(Number(target.targetId));
      if (mixerChannel && !schedulerOwnsParams) {
        const targetVol = (trk && trk.mute) ? 0 : mixerVolumeFromNormalized(value);
        mixerChannel.output.gain.setTargetAtTime(targetVol, now, 0.02);
      }
    } else if (target.type === 'mixer_pan') {
      const trk = mixerTracks.find(t => t.id === Number(target.targetId));
      const targetPan = panFromNormalized(value);
      if (trk) {
        trk.pan = targetPan;
      }
      const mixerChannel = this.mixerChannels.get(Number(target.targetId));
      if (mixerChannel && !schedulerOwnsParams && 'pan' in mixerChannel.panner && mixerChannel.panner.pan) {
        mixerChannel.panner.pan.setTargetAtTime(targetPan, now, 0.02);
      }
    } else if (target.type === 'channel_filter_res') {
      const ch = channels.find(c => String(c.id) === String(target.targetId));
      if (ch && ch.synthParams) {
        // Map the automation's normalized 0-1 value onto the model's 0-20 resonance
        // range. New voices constructed at note-trigger read this value, so the
        // next note already hears the automated Q.
        ch.synthParams.filterResonance = filterResonanceFromNormalized(value);
      }
    } else if (target.type === 'channel_pitch') {
      const ch = channels.find(c => String(c.id) === String(target.targetId));
      if (ch) {
        // Map normalized 0-1 onto the FL Studio-style ±12 semitone offset so the
        // middle of the curve is no transposition. Every note trigger reads
        // `channel.pitch`, so writing it here takes effect on the next note.
        ch.pitch = pitchFromNormalized(value);
      }
    } else if (target.type === 'fx_mix') {
      const trackId = Number(target.targetId);
      const trk = mixerTracks.find(t => t.id === trackId);
      if (trk) {
        const slotId = target.paramName;
        if (slotId) {
          const slot = trk.fxSlots.find(s => s.id === slotId);
          if (slot) {
            // Offline renders consume slot.mix at chain construction time. Update
            // the slot's mix so the next export rebuild (or next offline take)
            // observes the automated value. The running chain's WetDry wrapper
            // takes the same value through the engine's own slot-effect map
            // (Fix 5), so the user hears the change without a chain rebuild.
            slot.mix = fxMixFromNormalized(value);
            if (!schedulerOwnsParams) this.applyLiveFxSlotParamToRunningChain(trackId, slotId, 'mix', slot.mix, now);
          }
        }
      }
    } else if (target.type === 'fx_param') {
      // Phase 81: real automation for every parameter the FX contract owns.
      //
      // The resolution, the range conversion and the "is this parameter real?"
      // test all come from `fxParameterControl`, the same module the MIDI CC
      // bridge uses, so a lane and a hardware knob can never disagree about a
      // parameter's range. A target whose track, slot or parameter is gone
      // resolves to `rejected` and changes nothing — a deleted insert must
      // never redirect the lane onto a different effect.
      const resolution = resolveFxParameterUpdate(mixerTracks, target.targetId, target.paramName, value);
      if (resolution.status !== 'resolved') return;
      const { update } = resolution;
      const trk = mixerTracks.find(t => t.id === update.trackId);
      const slot = trk?.fxSlots.find(s => s.id === update.slotId);
      if (!trk || !slot) return;
      if (update.isMix) {
        // Same destination as the legacy `fx_mix` target: `FxSlot.mix`, owned
        // by the WetDry wrapper. Writing it here keeps the offline rebuild and
        // the live AudioParam on one value.
        slot.mix = update.value;
        if (!schedulerOwnsParams) this.applyLiveFxSlotParamToRunningChain(update.trackId, update.slotId, 'mix', update.value, now);
        return;
      }
      // The contract id (`'time'`, `'threshold'`, …) is what `FxSlot.params`
      // stores; the single live-apply path owns the slot-param -> AudioParam
      // rename (delay `time` -> `delayTime`, EQ bands -> `frequency`/`gain`/`q`).
      // Resolving the AudioParam name here instead would fork that table.
      slot.params = { ...slot.params, [update.paramId]: update.value };
      if (!schedulerOwnsParams) this.applyLiveFxSlotParamToRunningChain(update.trackId, update.slotId, update.paramId, update.value, now);
    } else if (target.type === 'mixer_send1' || target.type === 'mixer_send2') {
      const trackId = Number(target.targetId);
      const idx = target.type === 'mixer_send1' ? 0 : 1;
      const trk = mixerTracks.find(t => t.id === trackId);
      if (!trk || !trk.auxSends || !trk.auxSends[idx]) return;
      const clamped = Math.max(0, Math.min(1, value));
      trk.auxSends[idx].amount = clamped;
      const ch = this.mixerChannels.get(trackId);
      const gain = ch?.auxSendGains?.get(trk.auxSends[idx].targetId);
      if (gain && !schedulerOwnsParams) {
        if (typeof gain.gain.setTargetAtTime === 'function') {
          gain.gain.setTargetAtTime(clamped, now, 0.02);
        } else {
          gain.gain.value = clamped;
        }
      }
    }
  }

  /**
   * Phase 81: the live FX chain registry installed by
   * `installLiveFxChainHardening`, or `undefined` when no chain has been built
   * (playback never started, slot disabled, or the hardening is not installed).
   *
   * Callers must treat `undefined` as "the value is in the isolated take's
   * project state; the next chain rebuild or offline render will pick it up",
   * never as an error — that is the Phase 80 "state is the source of truth"
   * contract.
   */
  private getLiveFxChainRegistry(): {
    applyLiveMix(trackId: number, slotId: string, mix: number, currentTime: number): boolean;
    applyLiveParameter(trackId: number, slotId: string, paramName: string, value: number, currentTime: number): boolean;
  } | undefined {
    return (this as unknown as {
      __liveFxChainRegistry?: {
        applyLiveMix(trackId: number, slotId: string, mix: number, currentTime: number): boolean;
        applyLiveParameter(trackId: number, slotId: string, paramName: string, value: number, currentTime: number): boolean;
      };
    }).__liveFxChainRegistry;
  }

  /**
   * Audio Integrity Fix 5: apply one slot parameter (or the slot's wet/dry
   * `mix`) to the chain that is currently rendering, without rebuilding it.
   *
   * The engine's own `__fxSlotEffectMaps` — populated by the production
   * `rebuildTrackFxChain` from the unified `createEffect` factory — is the
   * authority. PR #230 removed the `installLiveFxChainHardening` bootstrap from
   * `src/main.tsx`, so the legacy `__liveFxChainRegistry` no longer exists in
   * the shipped app; a caller that read only that registry silently turned every
   * automated FX value into a project-state-only write (the UI slider, the
   * automation lane and the export agreed, the running take did not). The
   * registry stays as a fallback for a caller that still installs the patch —
   * the Phase 80/81 suites do — so both configurations reach the same
   * AudioParams.
   *
   * The slot-param name is translated with the shared table in
   * `liveFxChainHardening`, so a contract id (`'time'`, `'lowFreq'`, …) lands on
   * the AudioParam the AudioEffect actually accepts (`'delayTime'`, …) instead
   * of throwing and losing the update.
   *
   * Returns `true` only when the running chain took the value; `false` means the
   * caller must fall back to a rebuild (no live chain, bypassed slot, unknown
   * slot id, a value the effect rejected, or an entry the engine has outlived —
   * FX-map lifecycle safety invalidates a registry entry whose channel is gone or
   * whose nodes belong to another `BaseAudioContext`, rather than reporting a
   * write into an obsolete effect as applied).
   */
  private applyLiveFxSlotParamToRunningChain(
    trackId: number,
    slotId: string,
    paramName: string,
    value: number,
    now: number,
  ): boolean {
    if (!Number.isFinite(value)) return false;
    if (typeof paramName !== 'string' || !paramName.trim()) return false;

    const slotEffects = this.__fxSlotEffectMaps.get(trackId);
    const effect = slotEffects?.get(slotId);
    if (effect) {
      // FX-map lifecycle safety: the map is only authoritative while it names
      // the chain that is actually rendering. An entry whose channel is gone or
      // whose nodes belong to another context (a closed one, or a finished
      // offline render) must never answer "applied" — that reply is what tells
      // the caller to skip the rebuild, and the insert would silently stop
      // following the lane for the rest of the take.
      const staleness = this.fxSlotEntryStaleness(trackId, effect);
      if (staleness === 'track') {
        this.invalidateFxSlotEntries(trackId);
      } else if (staleness === 'slot') {
        this.invalidateFxSlotEntries(trackId, slotId);
      } else {
        try {
          effect.setParameter(translateSlotParamToFxName(effect, paramName), value, now);
          return true;
        } catch (_) {
          // An unknown name or an out-of-range value is rejected by the effect;
          // fall through to the legacy registry (present only when the Phase 80
          // patch is installed) before reporting the miss to the caller.
        }
      }
    }

    const registry = this.getLiveFxChainRegistry();
    if (!registry) return false;
    return paramName === 'mix'
      ? registry.applyLiveMix(trackId, slotId, value, now)
      : registry.applyLiveParameter(trackId, slotId, paramName, value, now);
  }

  /**
   * Phase 10B: Apply a slot.mix change to the live WetDry wrapper without
   * tearing down the active chain. Returns true when the patch supplied an
   * updated live WetDry, false when the caller must rebuild the chain (e.g.
   * stopped playback with no live instance) — the project state is updated
   * either way so the next chain rebuild picks up the value.
   */
  public setFxSlotMix(trackId: number, slotId: string, mix: number): boolean {
    if (this.shouldBlockLiveMutation()) return false;
    const bounded = Math.max(0, Math.min(1, Number(mix)));
    if (!Number.isFinite(bounded)) return false;
    const track = this.activeMixerTracks.find(t => t.id === trackId);
    if (track) {
      const slot = track.fxSlots.find(s => s.id === slotId);
      if (slot) slot.mix = bounded;
    }
    const now = this.ctx?.currentTime ?? 0;
    // Fix 5: the engine's own slot-effect map is the authority; the legacy
    // bootstrap registry is only a fallback for a caller that installed it.
    return this.applyLiveFxSlotParamToRunningChain(trackId, slotId, 'mix', bounded, now);
  }

  /**
   * Phase 80: Apply a single named FX parameter to the live AudioEffect
   * backing the slot on the given track, without rebuilding the chain.
   *
   * Returns true when the live chain accepted the new value (so the user
   * hears the change immediately). Returns false when:
   *   - the engine is offline-rendering or otherwise fenced,
   *   - the value is non-finite,
   *   - no live WetDry/effect exists for that slot (e.g. playback stopped
   *     and the chain hasn't been built yet),
   *   - the inner effect rejected the parameter (unknown name or
   *     out-of-range value — `BiquadFilterEffect.setParameter` throws
   *     `RangeError` for an out-of-range frequency, etc.).
   *
   * In all "false" cases the project state has already been updated (the
   * caller is expected to mutate ProjectState first), so the next chain
   * rebuild — or the next offline export — picks the value up. This is the
   * "state is the source of truth" property Phase 80 requires.
   */
  public setFxSlotParameter(
    trackId: number,
    slotId: string,
    paramName: string,
    value: number,
  ): boolean {
    if (this.shouldBlockLiveMutation()) return false;
    if (!Number.isFinite(value)) return false;
    if (typeof paramName !== 'string' || !paramName.trim()) return false;
    const track = this.activeMixerTracks.find(t => t.id === trackId);
    if (track) {
      const slot = track.fxSlots.find(s => s.id === slotId);
      if (slot) {
        slot.params = { ...slot.params, [paramName]: value };
      }
    }
    const now = this.ctx?.currentTime ?? 0;
    // Fix 5: same single live-apply path as setFxSlotMix — the native
    // slot-effect map first, then the legacy bootstrap registry. The shared
    // translate table inside the helper is what makes the contract's `time`
    // reach the DelayEffect's `delayTime` AudioParam.
    return this.applyLiveFxSlotParamToRunningChain(trackId, slotId, paramName, value, now);
  }

  public stopNote(voiceId: string) {
    if (this.shouldBlockLiveMutation()) return;
    if (this.activeVoices.has(voiceId)) {
      const voice = this.activeVoices.get(voiceId);
      voice?.stop();
      this.cleanupVoiceChannelVolume(voiceId);
      this.activeVoices.delete(voiceId);
      this.activeVoiceOrigins.delete(voiceId);
      this.removeDrumPadChokeVoice(voiceId, voice);
    }
  }

  /**
   * Pitch-bend S2 voice surface: retune every sounding PATTERN voice on a
   * channel without restarting any of them.
   *
   * Only voices explicitly tagged with origin `'pattern'` are bent — live,
   * preview, arp and fallback voices on the same channel are never touched,
   * and classification comes from `activeVoiceOrigins`, never from
   * `midiChannel` (pattern and preview voices both have it undefined).
   * Voices whose renderer exposes no `setPitchBend` (synthesized noise, the
   * native VST3 scope until S7) are skipped silently. `value` is clamped to
   * −1..1; `time` defaults to the context's current time.
   *
   * Returns the number of voices actually bent. This method does not gate on
   * offline rendering: the Pattern/Song controller (S3) schedules bends at
   * explicit audio times in both live and offline renders through it.
   */
  public applyVoicePitchBend(channelId: string, value: number, time?: number): number {
    const bend = clampPitchBendValue(value);
    const at = time ?? this.ctx?.currentTime ?? 0;
    const prefix = `${channelId}-`;
    let applied = 0;
    for (const [voiceId, voice] of this.activeVoices.entries()) {
      if (!voiceId.startsWith(prefix)) continue;
      if (this.activeVoiceOrigins.get(voiceId) !== 'pattern') continue;
      if (typeof voice.setPitchBend !== 'function') continue;
      try {
        voice.setPitchBend(bend, at);
        applied += 1;
      } catch (_) {
        // One misbehaving voice must not stop the bend reaching the others.
      }
    }
    return applied;
  }

  /**
   * Pitch-bend S3: schedule a bend change on a channel's pattern voices at an
   * explicit audio time, unless that exact value is already the last one
   * scheduled for the channel in this take. The cache is only an optimisation
   * against redundant retunes — the value itself always comes from the pure
   * lane/controller evaluation at the transport position, and the cache is
   * cleared at every transport boundary (see `pitchBendLastAppliedByChannel`).
   * Voice-origin isolation is inherited from `applyVoicePitchBend`: only
   * voices tagged `'pattern'` are ever reached from here.
   */
  private applyPitchBendIfChanged(channelId: string, value: number, time: number): void {
    const bend = clampPitchBendValue(value);
    if (this.pitchBendLastAppliedByChannel.get(channelId) === bend) return;
    this.pitchBendLastAppliedByChannel.set(channelId, bend);
    this.applyVoicePitchBend(channelId, bend, time);
  }

  /**
   * Pitch-bend S3: every clip that may control `channel`'s bend lane at SOME
   * position — pattern type, not clip-muted, not on a muted playlist lane,
   * not an inactive take, and playing this channel — with its loop policy
   * resolved. Position coverage is the caller's check. Channel audibility
   * itself is also the caller's check (it gates note dispatch too).
   */
  private eligibleSongBendClips(channel: Channel, stepsBar: number) {
    const eligible: Array<{
      clip: PlaylistClip;
      index: number;
      clipStartStep: number;
      clipEndStep: number;
      loopLength: number;
      offsetSteps: number;
      lane: ResolvedPitchBendController['lane'];
    }> = [];
    this.activeClips.forEach((clip, index) => {
      if (clip.type !== 'pattern' || clip.mute || this.isPlaylistLaneMuted(clip)
        || this.isClipTakeInactive(clip)) return;
      if (!Number.isFinite(clip.startBar) || !Number.isFinite(clip.lengthBars)) return;
      const clipStartStep = clip.startBar * stepsBar;
      const clipEndStep = clipStartStep + clip.lengthBars * stepsBar;
      if (!Number.isFinite(clipStartStep) || !Number.isFinite(clipEndStep) || clipEndStep <= clipStartStep) return;
      if (!resolvePlaylistClipChannels(this.activePatterns, clip, this.activeChannels).some(c => c.id === channel.id)) return;
      eligible.push({
        clip,
        index,
        clipStartStep,
        clipEndStep,
        loopLength: resolvePlaylistClipLoopLengthSteps(this.activePatterns, clip, channel, this.meter),
        offsetSteps: clip.offsetSteps || 0,
        lane: resolveClipChannelContent(this.activePatterns, clip, channel).pitchBendEvents,
      });
    });
    return eligible;
  }

  /**
   * Pitch-bend S3: the Song-Mode bend controller for one channel at an
   * absolute song step, resolved by the shared pure `resolvePitchBendController`
   * (greatest `startBar` wins, ties to the later input-array index). A clip
   * controls only from its ACTUAL start (`globalStep >= clipStartStep`) until
   * its actual end — for full-pattern clips this deliberately differs from
   * the note-dispatch entry rule, which admits events overlapping the step
   * window: evaluating a not-yet-started clip at the earlier boundary would
   * read its loop tail through the fold and apply it before the clip begins.
   */
  private songPitchBendControllerAt(
    channel: Channel,
    globalStep: number,
    stepsBar: number,
  ): (ResolvedPitchBendController & {
    clipStartStep: number;
    clipEndStep: number;
    loopLength: number;
    offsetSteps: number;
  }) | null {
    const candidates: PitchBendControllerCandidate[] = [];
    const detailsByIndex = new Map<number, {
      clipStartStep: number;
      clipEndStep: number;
      loopLength: number;
      offsetSteps: number;
    }>();
    for (const eligible of this.eligibleSongBendClips(channel, stepsBar)) {
      if (globalStep < eligible.clipStartStep || globalStep >= eligible.clipEndStep) continue;
      candidates.push({
        startBar: eligible.clip.startBar,
        index: eligible.index,
        active: true,
        lane: eligible.lane,
        patternStep: pitchBendClipPatternStep(globalStep, eligible.clipStartStep, eligible.offsetSteps, eligible.loopLength),
      });
      detailsByIndex.set(eligible.index, {
        clipStartStep: eligible.clipStartStep,
        clipEndStep: eligible.clipEndStep,
        loopLength: eligible.loopLength,
        offsetSteps: eligible.offsetSteps,
      });
    }
    const winner = resolvePitchBendController(candidates);
    if (!winner) return null;
    const details = detailsByIndex.get(winner.index);
    return details ? { ...winner, ...details } : null;
  }

  /**
   * Pitch-bend S3 correction: schedule one channel's bend for the dispatched
   * step window `[globalStep, globalStep + 1)`, honouring clip boundaries
   * that fall fractionally INSIDE the window. The window is segmented at
   * every eligible clip's actual start/end; each segment boundary evaluates
   * its controller (a starting clip at its actual start, offset included; an
   * ending clip falls back at its actual end), and inside a segment the
   * controller lane's events and source-loop wraps are scheduled at their
   * exact fractional times via `pitchBendLaneChangesInWindow`. Returns the
   * controller in effect at the window start, for note-onset evaluation.
   */
  private scheduleSongPitchBendForStep(
    channel: Channel,
    now: number,
    secondsPerStep: number,
    stepsBar: number,
    globalStep: number,
  ): (ResolvedPitchBendController & {
    clipStartStep: number;
    clipEndStep: number;
    loopLength: number;
    offsetSteps: number;
  }) | null {
    const EPS = 1e-9;
    const windowEnd = globalStep + 1;
    const boundaries = [globalStep, windowEnd];
    for (const eligible of this.eligibleSongBendClips(channel, stepsBar)) {
      for (const pos of [eligible.clipStartStep, eligible.clipEndStep]) {
        if (pos > globalStep + EPS && pos < windowEnd - EPS) boundaries.push(pos);
      }
    }
    boundaries.sort((a, b) => a - b);
    const segments = boundaries.filter((pos, i) => i === 0 || pos - boundaries[i - 1] > EPS);

    let boundaryController: ReturnType<AudioEngine['songPitchBendControllerAt']> = null;
    for (let i = 0; i < segments.length - 1; i++) {
      const segmentStart = segments[i];
      const segmentEnd = segments[i + 1];
      const controller = this.songPitchBendControllerAt(channel, segmentStart, stepsBar);
      if (i === 0) boundaryController = controller;
      this.applyPitchBendIfChanged(
        channel.id, controller?.value ?? 0, now + (segmentStart - globalStep) * secondsPerStep);
      if (!controller) continue;
      for (const change of pitchBendLaneChangesInWindow(
        controller.lane, controller.loopLength, controller.clipStartStep,
        controller.offsetSteps, segmentStart, segmentEnd)) {
        this.applyPitchBendIfChanged(
          channel.id, change.value, now + (change.globalStep - globalStep) * secondsPerStep);
      }
    }
    return boundaryController;
  }

  public stopChannelNote(channelId: string, pitch: number, midiChannel?: number): number {
    if (this.shouldBlockLiveMutation()) return 0;
    if (!Number.isFinite(pitch)) return 0;
    const normalizedPitch = Math.round(pitch);
    const prefix = midiChannel === undefined
      ? `${channelId}-${normalizedPitch}-`
      : `${channelId}-${normalizedPitch}-midi-${midiChannel}-`;
    let stopped = 0;
    for (const voiceId of Array.from(this.activeVoices.keys())) {
      if (voiceId.startsWith(prefix)) {
        this.stopNote(voiceId);
        stopped += 1;
      }
    }
    if (!this.isOfflineRendering) {
      stopped += this.midiOutputScheduler.stopLiveChannelNote(channelId, normalizedPitch, midiChannel);
    }
    return stopped;
  }

  private stopChannelInternalVoices(channelId: string): void {
    this.nativeInstruments?.close(channelId);
    const prefix = `${channelId}-`;
    for (const [voiceId, voice] of this.activeVoices.entries()) {
      if (voiceId.startsWith(prefix)) {
        try {
          voice.stop();
        } catch (_) {}
        this.cleanupVoiceChannelVolume(voiceId);
        this.activeVoices.delete(voiceId);
        this.activeVoiceOrigins.delete(voiceId);
        this.removeDrumPadChokeVoice(voiceId, voice);
      }
    }
  }

  // ---------------------------------------------------------------------
  // Phase 10H — Track Freeze / Unfreeze
  // ---------------------------------------------------------------------

  /** Channel ids currently playing their frozen render instead of their instrument. */
  public getActiveFrozenChannelIds(): string[] {
    return [...this.activeChannelFreezes.keys()];
  }

  /** Channel ids the most recent offline render played from frozen audio instead of the instrument. */
  public getLastOfflineRenderFrozenChannelIds(): string[] {
    return [...this.lastOfflineFrozenChannelIds];
  }

  /** Channel ids that have a frozen-audio source node in the graph right now. */
  public getFreezeSourceChannelIds(): string[] {
    return [...this.freezeSources.entries()].filter(([, entry]) => entry.source !== null).map(([id]) => id);
  }

  private refreshChannelFreezesIfPlaying(): void {
    if (this.isPlaying && !this.isOfflineRendering && !this.offlineRenderLeaseHeld) this.refreshChannelFreezes();
  }

  /**
   * Re-resolves which channels play frozen audio for the take / render that is
   * set up on the engine right now, and hands over cleanly in both directions.
   *
   * Reads the project-level channel snapshot (`playbackProjectChannels`), not
   * `activeChannels`: the latter carries automation-written volume and pan, and
   * a fingerprint taken from it would call every automated channel stale.
   */
  private refreshChannelFreezes(
    playlistTracks: readonly PlaylistTrack[] | undefined = this.playbackPlaylistTracks,
    accepts?: (freeze: ChannelFreeze) => boolean,
  ): void {
    const source: ChannelFreezeSource = {
      clips: this.activeClips,
      patterns: this.activePatterns,
      playlistTracks,
      bpm: this.bpm,
      swing: this.swing,
      meter: this.meter,
    };
    const next = this.activePlayMode === 'song'
      ? resolveActiveChannelFreezes(this.playbackProjectChannels, source, id => this.sampleBuffers.has(id), accepts)
      : new Map<string, ChannelFreeze>();
    const now = this.ctx?.currentTime ?? 0;

    // Frozen audio -> instrument: stop the render; the next sequenced note
    // reaches the instrument again.
    for (const [channelId, entry] of [...this.freezeSources]) {
      const freeze = next.get(channelId);
      if (!freeze || freeze.audioBufferId !== entry.audioBufferId) this.stopFreezeSource(channelId, now);
    }
    // A native instrument that was released while its channel was frozen is
    // loaded again as soon as the channel goes back to it, instead of on its
    // first note.
    if (!this.isOfflineRendering && this.isPlaying) {
      const hasSolo = this.playbackProjectChannels.some(channel => channel.solo);
      for (const channelId of this.activeChannelFreezes.keys()) {
        if (next.has(channelId)) continue;
        const channel = this.playbackProjectChannels.find(candidate => candidate.id === channelId);
        if (!channel || channel.instrumentType !== 'vst3' || shouldSuppressInternalChannelAudio(channel)) continue;
        if (channel.mute || (hasSolo && !channel.solo)) continue;
        this.nativeResumingChannelIds.add(channelId);
        void this.prepareVst3Channel(channel).catch(error => {
          reportVst3(channel.id, error instanceof Error ? error.message : String(error));
        }).finally(() => { this.nativeResumingChannelIds.delete(channelId); });
      }
    }
    for (const channelId of next.keys()) this.nativeResumingChannelIds.delete(channelId);
    // Instrument -> frozen audio: silence voices that are still sounding so the
    // tail of a live note cannot overlap the same note inside the render.
    if (!this.isOfflineRendering) {
      for (const channelId of next.keys()) {
        if (!this.activeChannelFreezes.has(channelId)) this.stopChannelInternalVoices(channelId);
      }
    }
    this.activeChannelFreezes = next;
    this.syncFreezeSources(now);

    if (!this.isOfflineRendering && next.size > 0) {
      // Release native instrument instances the take no longer needs.
      this.nativeInstruments?.reconcile(this.playbackProjectChannels.filter(channel =>
        !shouldSuppressInternalChannelAudio(channel) && !next.has(channel.id)));
    }
  }

  /**
   * Starts the frozen render of every active frozen channel that has no source
   * yet, aligned to the step being scheduled. Called from the Song branch of
   * `triggerCurrentStep`, so a fresh start, a resume, a seek, a mid-take
   * Freeze and an offline render all start it the same way.
   */
  private startDueFreezeSources(stepTime: number, globalStep: number, secondsPerStep: number): void {
    if (this.activeChannelFreezes.size === 0 || !this.ctx) return;
    const ctx = this.ctx;
    const swingOffset = this.currentStep % 2 === 1 ? swingOffsetSecondsForStep(this.swing, secondsPerStep) : 0;
    // The render's own time zero is the unswung start of step 0.
    const stepStart = stepTime - swingOffset;
    for (const [channelId, freeze] of this.activeChannelFreezes) {
      if (this.freezeSources.has(channelId)) continue;
      const channel = this.activeChannels.find(candidate => candidate.id === channelId);
      const buffer = this.sampleBuffers.get(freeze.audioBufferId);
      if (!channel || !buffer) continue;
      const destination = this.getOrCreateMixerChannel(channel.mixerTrackId)?.input;
      if (!destination) continue;
      let when = stepStart;
      let offset = globalStep * secondsPerStep;
      if (!this.isOfflineRendering && when < ctx.currentTime) {
        offset += ctx.currentTime - when;
        when = ctx.currentTime;
      }
      const gain = ctx.createGain();
      gain.gain.value = isRackChannelAudible(channel, this.activeChannels) ? 1 : 0;
      gain.connect(destination);
      const entry: FreezeSourceEntry = {
        source: null, gain, mixerTrackId: channel.mixerTrackId, audioBufferId: freeze.audioBufferId,
      };
      if (offset < buffer.duration) {
        const source = ctx.createBufferSource();
        source.buffer = buffer;
        source.connect(gain);
        source.start(Math.max(0, when), Math.max(0, offset));
        entry.source = source;
      }
      // An entry is recorded even past the end of the render, so the channel is
      // not probed again on every later step of this take.
      this.freezeSources.set(channelId, entry);
    }
  }

  /** Applies live mute / solo and mixer routing to the frozen-audio sources. */
  private syncFreezeSources(now: number): void {
    for (const [channelId, entry] of this.freezeSources) {
      const channel = this.activeChannels.find(candidate => candidate.id === channelId);
      if (!channel) continue;
      const target = isRackChannelAudible(channel, this.activeChannels) ? 1 : 0;
      try {
        entry.gain.gain.cancelScheduledValues(now);
        entry.gain.gain.setTargetAtTime(target, now, 0.004);
      } catch (_) {
        entry.gain.gain.value = target;
      }
      if (channel.mixerTrackId !== entry.mixerTrackId) {
        const destination = this.getOrCreateMixerChannel(channel.mixerTrackId)?.input;
        if (destination) {
          try { entry.gain.disconnect(); } catch (_) {}
          entry.gain.connect(destination);
          entry.mixerTrackId = channel.mixerTrackId;
        }
      }
    }
  }

  private stopFreezeSource(channelId: string, now: number): void {
    const entry = this.freezeSources.get(channelId);
    if (!entry) return;
    this.freezeSources.delete(channelId);
    const { source, gain } = entry;
    try {
      gain.gain.cancelScheduledValues(now);
      gain.gain.setTargetAtTime(0, now, 0.003);
    } catch (_) {}
    const release = () => { try { gain.disconnect(); } catch (_) {} };
    if (!source) { release(); return; }
    try {
      source.onended = release;
      source.stop(now + 0.03);
    } catch (_) {
      release();
    }
  }

  private stopAllFreezeSources(): void {
    for (const entry of this.freezeSources.values()) {
      try { entry.source?.stop(); } catch (_) { /* already inactive */ }
      try { entry.source?.disconnect(); } catch (_) {}
      try { entry.gain.disconnect(); } catch (_) {}
    }
    this.freezeSources.clear();
    this.nativeResumingChannelIds.clear();
  }

  /**
   * Renders one channel's freeze: its own contribution to the input of its
   * mixer track over the Song timeline, plus a decay tail.
   *
   * The render is the shared offline timeline renderer with nothing but this
   * channel in it and a neutral mixer (unity, centred, no inserts, no master
   * stage), so the result is the channel stage alone — instrument, channel
   * volume and pan, and the automation that targets the channel. The channel is
   * rendered unmuted and unsoloed: mute and solo stay live after a freeze.
   *
   * Nothing is published here. The caller owns the buffer id, persistence and
   * the project-state change.
   */
  public async renderChannelFreeze(
    channel: Channel,
    clips: PlaylistClip[],
    patterns: Pattern[] | undefined,
    playlistTracks: PlaylistTrack[] | undefined,
    bpm: number,
    onProgress?: OfflineRenderProgress,
  ): Promise<ChannelFreezeRender> {
    const source: ChannelFreezeSource = { clips, patterns, playlistTracks, bpm, swing: this.swing, meter: this.meter };
    const blocker = getChannelFreezeBlocker(channel, source);
    if (blocker) throw new Error(blocker);
    if (!this.ctx) this.init();

    const { freeze: _existingFreeze, ...unfrozen } = channel;
    // Routed to a private neutral insert so nothing of the project mixer is baked.
    const renderChannel: Channel = { ...(unfrozen as Channel), mute: false, solo: false, mixerTrackId: 1 };
    const neutralTrack = (id: number): MixerTrack => ({
      id, name: id === 0 ? 'Master' : 'Freeze', color: '#ffffff', volume: 1, pan: 0, mute: false, solo: false,
      fxSlots: [], peakL: 0, peakR: 0,
    });
    const renderClips = collectChannelFreezeRenderClips(channel, clips, patterns);
    const contentEndBars = resolveChannelFreezeContentEndBars(channel, source);
    const safeBpm = Math.max(20, Math.min(300, Number(bpm) || 120));
    const contentSeconds = contentEndBars * beatsPerBar(this.meter) * beatsToSeconds(1, safeBpm);
    const sampleRate = this.liveCtx?.sampleRate ?? this.ctx?.sampleRate ?? 44100;
    const renderSeconds = contentSeconds + CHANNEL_FREEZE_TAIL_SECONDS;
    const formatLength = (seconds: number) => `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, '0')}`;
    // A freeze is one in-memory render. Bound it explicitly instead of letting
    // a very long timeline exhaust memory half-way through.
    const maxSeconds = channel.instrumentType === 'vst3'
      // The native in-memory render holds two PCM copies per channel inside a 128 MiB bound.
      ? Math.min(CHANNEL_FREEZE_MAX_SECONDS, Math.floor((128 * 1024 * 1024) / (16 * sampleRate)) - 1)
      : CHANNEL_FREEZE_MAX_SECONDS;
    if (renderSeconds > maxSeconds) {
      throw new Error(`This channel's Song timeline is ${formatLength(renderSeconds)} long including its ${CHANNEL_FREEZE_TAIL_SECONDS} s tail; ${
        channel.instrumentType === 'vst3' ? 'a VST3 channel' : 'a channel'} can be frozen up to ${formatLength(maxSeconds)} at ${sampleRate} Hz. The channel was left unchanged.`);
    }

    // The freeze is rendered behind the same lead-in a mastered export uses, so
    // its notes fall on the same render-quantum phase as that export's and the
    // frozen audio is sample-identical to the instrument there (see
    // `isChannelFreezeSampleExact`). The lead-in is trimmed from the result.
    this.pendingOfflineLeadInSeconds = OFFLINE_MASTERING_PREROLL_SECONDS;
    let rendered: AudioBuffer;
    try {
      rendered = await this.renderTimelineOffline(
        [renderChannel], renderClips, [neutralTrack(0), neutralTrack(1)], safeBpm, Math.max(1, Math.ceil(contentEndBars)),
        sampleRate, false, 'song', onProgress, undefined, playlistTracks,
        contentSeconds + CHANNEL_FREEZE_TAIL_SECONDS, patterns, 'pre-master',
      );
    } finally {
      this.pendingOfflineLeadInSeconds = 0;
    }

    const channelData = Array.from({ length: rendered.numberOfChannels }, (_, index) => rendered.getChannelData(index));
    const analysis = analyzeChannelFreezeRender(channelData, rendered.sampleRate);
    if (!(analysis.peak > 0)) {
      throw new Error('The freeze render is silent, so there is nothing to freeze. The channel was left unchanged.');
    }
    const context = this.liveCtx ?? this.ctx;
    if (!context) throw new Error('Audio engine is not initialised.');
    const buffer = context.createBuffer(rendered.numberOfChannels, analysis.trimmedFrameCount, rendered.sampleRate);
    for (let index = 0; index < rendered.numberOfChannels; index += 1) {
      buffer.getChannelData(index).set(channelData[index].subarray(0, analysis.trimmedFrameCount));
    }
    return {
      buffer,
      freeze: {
        version: CHANNEL_FREEZE_VERSION,
        sourceFingerprint: computeChannelFreezeFingerprint(channel, source),
        frozenAt: Date.now(),
        sampleRate: buffer.sampleRate,
        frameCount: buffer.length,
        leadInFrames: Math.ceil(rendered.sampleRate * OFFLINE_MASTERING_PREROLL_SECONDS),
        contentSeconds,
        tailSeconds: Math.max(0, rendered.length / rendered.sampleRate - contentSeconds),
        tailDecayed: analysis.tailDecayed,
      },
      peak: analysis.peak,
    };
  }

  public stopChannelVoices(channelId: string): void {
    if (this.shouldBlockLiveMutation()) return;
    if (!this.isOfflineRendering) {
      this.midiOutputScheduler.cleanupChannel(channelId);
    }
    this.stopChannelInternalVoices(channelId);
  }



  // 2. 3-Osc Subtractive MiniSynth
  // --- Acoustic & Orchestral Instrument Synthesis Engines ---

































  public midiToFreq(midiNote: number): number {
    return 440 * Math.pow(2, (midiNote - 69) / 12);
  }

  public getDefaultSynthParams(): SynthParameters {
    return getDefaultSynthParamsValue();
  }

  // Metering & Visualizers
  public getMasterFrequencyData(array: Uint8Array) {
    if (this.isOfflineRendering) {
      array.fill(0);
      return;
    }
    if (this.masterAnalyser) {
      this.masterAnalyser.getByteFrequencyData(array);
    }
  }

  public getMasterWaveformData(array: Uint8Array) {
    if (this.isOfflineRendering) {
      array.fill(128);
      return;
    }
    if (this.masterAnalyser) {
      this.masterAnalyser.getByteTimeDomainData(array);
    }
  }

  public getMixerTrackPeak(trackId: number): number {
    if (this.isOfflineRendering) return 0;
    const channel = this.mixerChannels.get(trackId);
    if (!channel || !this.ctx) return 0;
    const array = new Uint8Array(128);
    channel.analyser.getByteTimeDomainData(array);
    let max = 0;
    for (let i = 0; i < array.length; i++) {
      const val = Math.abs(array[i] - 128) / 128;
      if (val > max) max = val;
    }
    return max;
  }

  // Real-time Audio Recorder (Microphone/Line-In)
  public async startAudioRecording(): Promise<MediaStream> {
    if (this.shouldBlockLiveMutation()) {
      throw new Error('Recording cannot start while an offline render is running.');
    }
    if (!navigator.mediaDevices?.getUserMedia) {
      throw new Error('Microphone capture is not supported in this environment.');
    }
    if (!this.ctx) await this.init();
    this.recordedChunks = [];

    const requestedDeviceId = audioDeviceManager.getPreferredInputDeviceId();
    const constraints = audioDeviceManager.buildRecordingConstraints(requestedDeviceId);

    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia(constraints);
    } catch (error) {
      throw audioDeviceManager.translateAndRecordCaptureFailure(error, requestedDeviceId);
    }

    this.detachRecordingStreamMonitor?.();
    this.mediaStream = stream;
    this.detachRecordingStreamMonitor = audioDeviceManager.monitorActiveCaptureStream(stream, () => {
      try {
        if (this.mediaRecorder && this.mediaRecorder.state !== 'inactive') {
          this.mediaRecorder.stop();
        }
      } catch (_) {}
      this.detachRecordingStreamMonitor?.();
      this.detachRecordingStreamMonitor = null;
      if (this.mediaStream) {
        this.mediaStream.getTracks().forEach(t => {
          try { t.stop(); } catch (_) {}
        });
        this.mediaStream = null;
      }
      this.mediaRecorder = null;
      this.emitAudioEngineState();
    });

    const source = this.ctx!.createMediaStreamSource(stream);
    this.recordingAnalyser = this.ctx!.createAnalyser();
    this.recordingAnalyser.fftSize = 256;
    source.connect(this.recordingAnalyser);

    this.mediaRecorder = new MediaRecorder(stream);
    this.mediaRecorder.ondataavailable = (e) => {
      if (e.data.size > 0) {
        this.recordedChunks.push(e.data);
      }
    };
    this.mediaRecorder.start();
    audioDeviceManager.notifyInputCaptureSucceeded(stream);
    this.emitAudioEngineState();

    return stream;
  }

  public getRecordingPeak(): number {
    if (!this.recordingAnalyser) return 0;
    const array = new Uint8Array(128);
    this.recordingAnalyser.getByteTimeDomainData(array);
    let max = 0;
    for (let i = 0; i < array.length; i++) {
      const val = Math.abs(array[i] - 128) / 128;
      if (val > max) max = val;
    }
    return max;
  }

  public async stopAudioRecording(): Promise<AudioRecording> {
    return new Promise((resolve) => {
      if (!this.mediaRecorder) {
        this.detachRecordingStreamMonitor?.();
        this.detachRecordingStreamMonitor = null;
        resolve({
          id: `rec-${Date.now()}`,
          name: 'Take 1',
          timestamp: Date.now(),
          durationSeconds: 1,
          waveform: [0.2, 0.5, 0.8, 0.4, 0.1],
        });
        return;
      }

      const activeRecorder = this.mediaRecorder;
      activeRecorder.onstop = async () => {
        const blob = new Blob(this.recordedChunks, { type: 'audio/webm' });
        const url = URL.createObjectURL(blob);

        this.detachRecordingStreamMonitor?.();
        this.detachRecordingStreamMonitor = null;

        // Stop stream tracks
        if (this.mediaStream) {
          this.mediaStream.getTracks().forEach(t => t.stop());
          this.mediaStream = null;
        }
        this.mediaRecorder = null;
        this.emitAudioEngineState();

        // Generate waveform preview
        const waveform = [0.1, 0.3, 0.6, 0.9, 0.7, 0.4, 0.8, 0.5, 0.2, 0.6, 0.3];

        const rec: AudioRecording = {
          id: `rec-${Date.now()}`,
          name: `Vocal Take ${new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })}`,
          timestamp: Date.now(),
          durationSeconds: 4,
          audioBlob: blob,
          audioUrl: url,
          waveform,
        };

        resolve(rec);
      };

      activeRecorder.stop();
    });
  }

  // Web MIDI API Integration
  public async initMidi() {
    if (typeof navigator === 'undefined') {
      this.midiAccessStatus = 'uninitialized';
      this.midiAccessError = null;
      return;
    }
    if (typeof navigator.requestMIDIAccess !== 'function') {
      this.midiAccess = null;
      this.midiAccessStatus = 'unsupported';
      this.midiAccessError = 'Web MIDI API is not supported in this browser.';
      this.midiOutputScheduler.notifyStateListeners();
      return;
    }

    try {
      this.midiAccess = await navigator.requestMIDIAccess({ sysex: false });
      this.midiAccessStatus = 'ready';
      this.midiAccessError = null;
      this.disconnectedMidiInputIds.clear();
      this.midiOutputScheduler.resetDeviceErrors();

      const attachInputs = () => {
        if (!this.midiAccess) return;
        for (const input of this.midiAccess.inputs.values()) {
          input.onmidimessage = this.handleMidiMessage.bind(this);
        }
      };

      attachInputs();
      this.midiAccess.onstatechange = event => {
        // Keep the existing reattachment behavior for every port transition;
        // only a MIDI *input* disconnect should end an armed MIDI take or
        // release the notes its live monitor is holding.
        attachInputs();
        const port = event.port;
        if (!port) {
          this.midiOutputScheduler.notifyStateListeners();
          return;
        }
        if (port.type === 'output') {
          if (port.state === 'disconnected') {
            this.midiOutputScheduler.handlePortDisconnected(port.id);
          } else if (port.state === 'connected') {
            void this.midiOutputScheduler.handlePortReconnected(port.id);
          } else {
            this.midiOutputScheduler.notifyStateListeners();
          }
          return;
        }
        if (port.type !== 'input') return;
        if (port.state === 'connected') {
          this.disconnectedMidiInputIds.delete(port.id);
          this.midiOutputScheduler.notifyStateListeners();
          return;
        }
        if (port.state !== 'disconnected' || this.disconnectedMidiInputIds.has(port.id)) return;

        // Web MIDI may deliver a repeated state notification for the same
        // disconnect. Emit once, then allow a later real disconnect after a
        // reconnect (which clears the ID above).
        this.disconnectedMidiInputIds.add(port.id);
        this.midiListeners.forEach(listener => listener({
          type: 'deviceState',
          deviceState: 'disconnected',
          deviceId: port.id,
        }));
        this.midiOutputScheduler.notifyStateListeners();
      };

      await this.midiOutputScheduler.openConnectedOutputPorts();
      this.midiOutputScheduler.notifyStateListeners();
    } catch (err) {
      const errName = (err as { name?: string } | null)?.name ?? '';
      const errMessage = err instanceof Error ? err.message : 'Web MIDI access denied or unavailable.';
      this.midiAccess = null;
      this.midiAccessStatus =
        errName === 'SecurityError' || errName === 'NotAllowedError' ? 'denied' : 'error';
      this.midiAccessError = errMessage;
      this.midiOutputScheduler.notifyStateListeners();
      console.log('Web MIDI access not available or user denied permission');
    }
  }

  public getMidiAccessState(): MidiAccessStateSnapshot {
    if (
      this.midiAccessStatus === 'uninitialized' &&
      typeof window !== 'undefined' &&
      typeof navigator !== 'undefined' &&
      typeof navigator.requestMIDIAccess !== 'function'
    ) {
      return {
        status: 'unsupported',
        errorMessage: 'Web MIDI API is not supported in this browser.',
      };
    }
    return {
      status: this.midiAccess ? 'ready' : this.midiAccessStatus,
      errorMessage: this.midiAccess ? null : this.midiAccessError,
    };
  }

  public getConnectedMidiDevices(): import('../types/daw').MidiDeviceInfo[] {
    const devices: import('../types/daw').MidiDeviceInfo[] = [];
    if (this.midiAccess) {
      for (const input of this.midiAccess.inputs.values()) {
        const inputState = input.state || 'connected';
        devices.push({
          id: input.id || `midi-in-${devices.length}`,
          name: input.name || 'Generic MIDI Controller',
          manufacturer: input.manufacturer || 'Hardware Device',
          state: inputState,
          connection: (input as { connection?: string }).connection,
          type: 'input',
          usable: inputState === 'connected',
          statusReason: inputState === 'connected' ? undefined : 'Hardware device disconnected',
        });
      }
      for (const output of this.midiAccess.outputs.values()) {
        devices.push(
          this.midiOutputScheduler.describePortInfo(
            output as unknown as MidiOutputPortLike,
            devices.length,
          ),
        );
      }
    }
    return devices;
  }

  public getMidiOutputPortUsability(outputDeviceId: string | null | undefined): MidiOutputUsability {
    return this.midiOutputScheduler.getPortUsability(outputDeviceId);
  }

  public ensureMidiOutputPortOpen(outputDeviceId: string): Promise<boolean> {
    return this.midiOutputScheduler.ensureOutputPortOpen(outputDeviceId);
  }

  public subscribeMidiDeviceChanges(listener: () => void): () => void {
    return this.midiOutputScheduler.subscribeStateChange(listener);
  }

  public sendChannelMidiControlChange(
    channel: Channel,
    cc: number,
    valueByte: number,
    startTime?: number,
  ): boolean {
    if (this.shouldBlockLiveMutation() || this.isOfflineRendering) return false;
    const contextNow = this.ctx?.currentTime ?? 0;
    const audioTime = startTime ?? contextNow;
    return this.midiOutputScheduler.sendChannelControlChange(
      channel,
      cc,
      valueByte,
      audioTime,
      contextNow,
    );
  }

  public reconcileChannelMidiOutputs(
    previousChannels: readonly Channel[],
    nextChannels: readonly Channel[],
  ): void {
    if (this.shouldBlockLiveMutation() || this.isOfflineRendering) return;
    this.midiOutputScheduler.reconcileChannels(previousChannels, nextChannels, isRackChannelAudible);
  }

  public panicExternalMidi(channels?: readonly Channel[]): void {
    if (this.isOfflineRendering) return;
    this.midiOutputScheduler.cleanupAll('panic', channels ?? this.activeChannels);
  }

  public shutdownMidiOutputs(): void {
    if (this.isOfflineRendering) return;
    this.midiOutputScheduler.cleanupAll('shutdown', this.activeChannels);
  }

  public getActiveExternalMidiNoteCount(channelId?: string): number {
    return this.midiOutputScheduler.getActiveNoteCount(channelId);
  }

  /**
   * The recording clock: the AudioContext transport's continuous position,
   * converted to sixteenth steps through the engine's current (project)
   * tempo. MIDI recording samples this at message arrival — never from a
   * React render or a UI handler — so captured timing follows the same
   * clock that schedules playback.
   */
  public getTransportMusicalPosition(): {
    bpm: number;
    playing: boolean;
    positionSeconds: number;
    positionSteps: number;
    timelineSteps: number;
    unwrappedSteps: number;
    elapsedAudioSeconds: number;
    timelineSeconds: number;
    step: number;
    bar: number;
  } {
    const bpm = Number.isFinite(this.bpm) && this.bpm > 0 ? this.bpm : 120;
    const state = this.transport?.getState();
    const positionSeconds = state ? Math.max(0, state.positionSeconds) : 0;
    const timelineSteps = state && typeof state.timelineSteps === 'number'
      ? Math.max(0, state.timelineSteps)
      : secondsToBeats(positionSeconds, bpm) * SIXTEENTH_STEPS_PER_BEAT;
    const timelineSeconds = state && typeof state.timelineSeconds === 'number'
      ? Math.max(0, state.timelineSeconds)
      : positionSeconds;
    const unwrappedSteps = state && typeof state.unwrappedSteps === 'number'
      ? Math.max(0, state.unwrappedSteps)
      : timelineSteps;
    const elapsedAudioSeconds = state && typeof state.elapsedAudioSeconds === 'number'
      ? Math.max(0, state.elapsedAudioSeconds)
      : 0;
    return {
      bpm,
      playing: state?.playing ?? false,
      positionSeconds,
      positionSteps: timelineSteps,
      timelineSteps,
      unwrappedSteps,
      elapsedAudioSeconds,
      timelineSeconds,
      step: state?.step ?? 0,
      bar: state?.bar ?? 1,
    };
  }

  public addMidiListener(listener: (e: MidiEventPayload) => void) {
    this.midiListeners.push(listener);
  }

  public removeMidiListener(listener: (e: MidiEventPayload) => void) {
    this.midiListeners = this.midiListeners.filter(l => l !== listener);
  }

  private handleMidiMessage(event: InternalMidiMessageEvent | MIDIMessageEvent) {
    const [status, data1, data2] = event.data;
    const command = status >> 4;
    const midiChannel = (status & 0xf) + 1;

    if (command === 9 && data2 > 0) {
      // Note On
      this.midiListeners.forEach(l => l({ type: 'noteOn', note: data1, velocity: data2 / 127, midiChannel }));
    } else if (command === 8 || (command === 9 && data2 === 0)) {
      // Note Off
      this.midiListeners.forEach(l => l({ type: 'noteOff', note: data1, midiChannel }));
    } else if (command === 11) {
      // Control Change (CC)
      this.midiListeners.forEach(l => l({ type: 'cc', cc: data1, value: data2 / 127, midiChannel }));
    } else if (command === 14) {
      // Pitch Bend
      const bendVal = ((data2 << 7) + data1 - 8192) / 8192;
      this.midiListeners.forEach(l => l({ type: 'pitchBend', value: bendVal, midiChannel }));
    }
  }

  /**
   * Offline timeline render used by export.
   *
   * `patternLengthSteps` is the declared `Pattern.lengthSteps` of the pattern a
   * Pattern Loop export renders. It is additive and optional: Song exports and
   * every existing caller keep their behaviour, and a Pattern export without it
   * resolves the loop from channel content exactly as before. When supplied it is
   * handed to the same `resolvePatternLoopLengthSteps()` Pattern Mode plays with,
   * so a pattern that declares 32 steps exports a 32-step loop even when steps
   * 16-31 hold no notes. Loop length is never re-derived here.
   */
  private createNativeFxPcmBuffer(channels: number, frames: number, sampleRate: number): AudioBuffer {
    if (frames < 1 || !Number.isInteger(frames) || channels !== 2) throw new Error('Invalid native VST3 PCM buffer dimensions.');
    try { if (this.ctx?.createBuffer) return this.ctx.createBuffer(channels, frames, sampleRate); } catch (_) {}
    const AudioBufferConstructor = (globalThis as unknown as { AudioBuffer?: new (options: AudioBufferOptions) => AudioBuffer }).AudioBuffer;
    if (AudioBufferConstructor) return new AudioBufferConstructor({ numberOfChannels: channels, length: frames, sampleRate });
    const OfflineContextClass =
      (typeof window !== 'undefined' && (window as unknown as WindowWithWebKitAudio).OfflineAudioContext) ||
      (typeof window !== 'undefined' && (window as unknown as WindowWithWebKitAudio).webkitOfflineAudioContext) ||
      (globalThis as unknown as { OfflineAudioContext?: typeof OfflineAudioContext }).OfflineAudioContext;
    if (!OfflineContextClass) throw new Error('No AudioBuffer constructor is available for native VST3 PCM.');
    return new OfflineContextClass(channels, frames, sampleRate).createBuffer(channels, frames, sampleRate);
  }

  private orderMixerTracksUpstreamFirst(tracks: readonly MixerTrack[]): MixerTrack[] {
    const trackById = new Map<number, MixerTrack>();
    for (const track of tracks) trackById.set(track.id, track);
    const upstreamByTarget = new Map<number, number[]>();
    const addEdge = (sourceId: number, targetId: number) => {
      if (sourceId === targetId || !trackById.has(sourceId) || !trackById.has(targetId)) return;
      const list = upstreamByTarget.get(targetId) ?? [];
      if (!list.includes(sourceId)) list.push(sourceId);
      upstreamByTarget.set(targetId, list);
    };
    for (const track of tracks) {
      if (track.id === 0) continue;
      addEdge(track.id, track.routingTargetId ?? 0);
    }
    if (this.validateAuxSendsNoCycle([...tracks]) === null) {
      for (const track of tracks) {
        if (track.id === 0) continue;
        for (const send of (track.auxSends ?? []).slice(0, 2)) {
          if (!Number.isInteger(send.targetId) || send.targetId === 0 || send.targetId === track.id) continue;
          addEdge(track.id, send.targetId);
        }
      }
    }
    const ordered: MixerTrack[] = [];
    const visited = new Set<number>();
    const visiting = new Set<number>();
    const visit = (trackId: number) => {
      if (visited.has(trackId)) return;
      if (visiting.has(trackId)) throw new Error('Offline VST3 export requires an acyclic Mixer routing graph.');
      const track = trackById.get(trackId);
      if (!track) return;
      visiting.add(trackId);
      for (const sourceId of upstreamByTarget.get(trackId) ?? []) visit(sourceId);
      visiting.delete(trackId);
      visited.add(trackId);
      ordered.push(track);
    };
    for (const track of tracks) {
      if (track.id !== 0) visit(track.id);
    }
    if (trackById.has(0)) visit(0);
    return ordered;
  }

  private async renderTimelineOfflineWithNativeEffects(request: {
    channels: Channel[]; clips: PlaylistClip[]; mixerTracks: MixerTrack[]; bpm: number; totalBars: number;
    sampleRate?: number; includeMixerFx: boolean; renderScope: OfflineRenderScope;
    onProgress?: OfflineRenderProgress; patternLengthSteps?: number; playlistTracks?: PlaylistTrack[];
    minimumDurationSeconds?: number; patterns?: Pattern[]; outputStage: 'master' | 'pre-master';
  }): Promise<AudioBuffer> {
    if (this.nativeFxOfflineBatchHeld || this.offlineRenderLeaseHeld) {
      throw new Error('Another production offline render is already running.');
    }
    const orderedTracks = this.orderMixerTracksUpstreamFirst(request.mixerTracks);
    const slots = orderedTracks.flatMap(track => track.fxSlots
      .filter(slot => slot.type === 'vst3' && slot.enabled)
      .map(slot => ({ trackId: track.id, slot })));
    if (slots.length > 8) throw new Error('Offline VST3 export supports at most 8 enabled Mixer-effect inserts per render.');
    if (request.outputStage === 'pre-master' && slots.some(item => item.trackId === 0)) {
      throw new Error('Pre-master exports intentionally omit master-track processing and cannot include a VST3 master insert. Choose a master export or disable that insert; no substitute was rendered.');
    }
    const estimatedRate = request.sampleRate ?? this.ctx?.sampleRate ?? 44100;
    const estimatedBpm = Math.max(20, Math.min(300, Number(request.bpm) || 120));
    const estimatedSeconds = Math.max(request.minimumDurationSeconds ?? 4,
      Math.max(1, request.totalBars) * beatsPerBar(this.meter) * 60 / estimatedBpm) +
      (request.renderScope === 'song' && request.outputStage === 'master' && request.minimumDurationSeconds === undefined ? OFFLINE_RENDER_TAIL_SECONDS : 0);
    const estimatedFrames = Math.ceil(estimatedRate * estimatedSeconds);
    // Peak working set: retained two-channel overrides, one four-channel capture
    // graph, and one two-channel helper input/output pair. Reject before creating
    // any full-song AudioBuffers rather than risking renderer memory exhaustion.
    const estimatedWorkingBytes = estimatedFrames * Float32Array.BYTES_PER_ELEMENT * (slots.length * 2 + 8);
    if (!Number.isFinite(estimatedWorkingBytes) || estimatedWorkingBytes > 128 * 1024 * 1024) {
      throw new Error('Native VST3 offline PCM preparation exceeds the 128 MiB safety bound. Reduce the render duration or number of native effects.');
    }
    const bridge = getVst3Bridge();
    if (!bridge) throw new Error('Native VST3 Mixer-effect export requires the authorized desktop bridge. Export stopped; no dry substitute was written.');

    const overrides = new Map<string, AudioBuffer>();
    const transport = this.transport;
    const transportWasPlaying = transport?.getState().playing ?? false;
    this.nativeFxOfflineBatchHeld = true;
    if (transportWasPlaying) transport!.stop(false);
    try {
      for (let index = 0; index < slots.length; index += 1) {
        const { trackId, slot } = slots[index]!;
        if (!slot.vst3Effect) throw new Error(`VST3 Mixer effect ${slot.name} has no saved identity/state. Export stopped; the project data is retained.`);
        assertVst3Effect(slot.vst3Effect);
        const key = mixerFxRuntimeKey(trackId, slot.id);
        request.onProgress?.(30, `Capturing signal before ${slot.name} (${index + 1}/${slots.length})…`);
        const captured = await this.renderTimelineOffline(
          request.channels, request.clips, request.mixerTracks, request.bpm, request.totalBars,
          request.sampleRate, request.includeMixerFx, request.renderScope, request.onProgress,
          request.patternLengthSteps, request.playlistTracks, request.minimumDurationSeconds,
          request.patterns, request.outputStage,
          { overrides, captureKey: key, captureChannelStart: 2, preserveAlignment: true },
        );
        if (captured.numberOfChannels < 4) throw new Error(`Native Mixer effect ${slot.name} produced no affected-track capture. Export stopped.`);
        const retainedBytes = captured.length * Float32Array.BYTES_PER_ELEMENT * (slots.length * 2 + 8);
        if (retainedBytes > 128 * 1024 * 1024) {
          throw new Error('Native VST3 offline PCM preparation exceeds the 128 MiB safety bound. Reduce the render duration or number of native effects.');
        }
        const input = this.createNativeFxPcmBuffer(2, captured.length, captured.sampleRate);
        input.getChannelData(0).set(captured.getChannelData(2));
        input.getChannelData(1).set(captured.getChannelData(3));
        const output = await this.processOfflineVst3Effect(slot.vst3Effect, input, request.bpm, trackId, slot.id);
        overrides.set(key, output);
      }
      request.onProgress?.(72, 'Re-rendering the production timeline with ordered native Mixer effects…');
      return await this.renderTimelineOffline(
        request.channels, request.clips, request.mixerTracks, request.bpm, request.totalBars,
        request.sampleRate, request.includeMixerFx, request.renderScope, request.onProgress,
        request.patternLengthSteps, request.playlistTracks, request.minimumDurationSeconds,
        request.patterns, request.outputStage,
        { overrides, captureChannelStart: 2, preserveAlignment: false },
      );
    } finally {
      this.nativeFxOfflineBatchHeld = false;
      if (transportWasPlaying && transport === this.transport) transport?.start();
    }
  }

  private async processOfflineVst3Effect(effect: Vst3Effect, input: AudioBuffer, bpm: number, trackId: number, slotId: string): Promise<AudioBuffer> {
    const bridge = getVst3Bridge();
    if (!bridge) throw new Error('VST3 effect bridge closed during offline processing. Export stopped; no dry substitute was written.');
    assertVst3Effect(effect);
    let opened: Awaited<ReturnType<typeof bridge.open>>;
    try {
      opened = await bridge.open(effect, input.sampleRate, 'offline', 'effect');
    } catch (error) {
      reportVst3MixerEffect(trackId, slotId, `Offline VST3 effect restoration/open failed: ${error instanceof Error ? error.message : String(error)}. Project identity/state was retained; relink the plugin and retry.`);
      throw error;
    }
    let latencySamples: number;
    try {
      latencySamples = assertValidVst3EffectLatencySamples(opened.latencySamples, input.sampleRate);
    } catch (error) {
      await bridge.close(opened.id).catch(() => {});
      const message = error instanceof Error ? error.message : String(error);
      reportVst3MixerEffect(trackId, slotId, message);
      throw error;
    }
    const output = this.createNativeFxPcmBuffer(2, input.length, input.sampleRate);
    const leftIn = input.getChannelData(0), rightIn = input.getChannelData(1);
    const leftOut = output.getChannelData(0), rightOut = output.getChannelData(1);
    try {
      const safeBpm = Math.max(20, Math.min(300, Number(bpm) || 120));
      const blockSize = 4096;
      const totalStreamFrames = input.length + latencySamples;
      for (let streamOffset = 0; streamOffset < totalStreamFrames; streamOffset += blockSize) {
        const frames = Math.min(blockSize, totalStreamFrames - streamOffset);
        const planar = new Float32Array(frames * 2);
        if (streamOffset < input.length) {
          const inputFrames = Math.min(frames, input.length - streamOffset);
          planar.set(leftIn.subarray(streamOffset, streamOffset + inputFrames), 0);
          planar.set(rightIn.subarray(streamOffset, streamOffset + inputFrames), frames);
        }
        const processed = await bridge.processAudio(opened.id, frames, planar, safeBpm);
        if (!(processed instanceof Float32Array) || processed.length !== frames * 2 || processed.some(sample => !Number.isFinite(sample))) {
          throw new Error(`VST3 effect ${effect.name} returned malformed/non-finite PCM at frame ${streamOffset}. Export stopped.`);
        }
        const keepStart = Math.max(streamOffset, latencySamples);
        const keepEnd = Math.min(streamOffset + frames, latencySamples + input.length);
        if (keepEnd > keepStart) {
          const srcOffset = keepStart - streamOffset;
          const count = keepEnd - keepStart;
          const dstOffset = keepStart - latencySamples;
          leftOut.set(processed.subarray(srcOffset, srcOffset + count), dstOffset);
          rightOut.set(processed.subarray(frames + srcOffset, frames + srcOffset + count), dstOffset);
        }
      }
    } catch (error) {
      reportVst3MixerEffect(trackId, slotId, `Offline VST3 processing failed; export was stopped rather than substituting dry audio: ${error instanceof Error ? error.message : String(error)}`);
      throw error;
    } finally {
      await bridge.close(opened.id);
    }
    return output;
  }

  public async renderTimelineOffline(
    channels: Channel[],
    clips: PlaylistClip[],
    mixerTracks: MixerTrack[],
    bpm: number,
    totalBars: number,
    sampleRate?: number,
    includeMixerFx = false,
    renderScope: OfflineRenderScope = 'song',
    onProgress?: OfflineRenderProgress,
    patternLengthSteps?: number,
    playlistTracks?: PlaylistTrack[],
    /**
     * Duration floor for the render window. Callers that pin an explicit value
     * (bounce-in-place, parity measurement) get exactly that window; Song-master
     * exports that leave it undefined additionally render a bounded decay tail
     * past the song end (Phase 6C, see OFFLINE_RENDER_TAIL_SECONDS).
     */
    minimumDurationSeconds?: number,
    patterns?: Pattern[],
    outputStage: 'master' | 'pre-master' = 'master',
    nativeEffectPass?: NativeVst3OfflineEffectPass,
  ): Promise<AudioBuffer> {
    const requestedLeadInSeconds = this.pendingOfflineLeadInSeconds;
    this.pendingOfflineLeadInSeconds = 0;
    const nativeFxSlots = includeMixerFx ? mixerTracks.flatMap(track => track.fxSlots
      .filter(slot => slot.type === 'vst3' && slot.enabled)
      .map(slot => ({ trackId: track.id, slot }))) : [];
    if (nativeFxSlots.length > 0 && !nativeEffectPass) {
      return this.renderTimelineOfflineWithNativeEffects({
        channels, clips, mixerTracks, bpm, totalBars, sampleRate, includeMixerFx, renderScope,
        onProgress, patternLengthSteps, playlistTracks, minimumDurationSeconds, patterns, outputStage,
      });
    }
    if (this.nativeFxOfflineBatchHeld && !nativeEffectPass) {
      throw new Error('A native VST3 production export is already processing ordered Mixer-effect blocks.');
    }
    if (this.offlineRenderLeaseHeld) {
      throw new Error('An offline timeline render is already running.');
    }
    this.liveInputMonitor.stop('Offline rendering started. Monitoring is OFF.');
    this.offlineRenderLeaseHeld = true;
    this.emitAudioEngineState();
    let transportToResume: AudioClockTransport | null = null;
    try {
      onProgress?.(15, `Preparing ${renderScope === 'pattern' ? 'pattern loop' : 'song'} export...`);

      // Phase 10A: a muted playlist lane must behave like a muted clip during
      // export — a missing audio buffer on a silenced lane should never fail the
      // export, and that lane's clips are dropped from the rendered WAV exactly
      // the way the live scheduler drops them at the trigger boundary.
      const offlineLaneMutes = this.derivePlaylistLaneMutes(playlistTracks);

      // Validate audio buffers for all audible audio clips.
      // Phase 8B (P1-4): an unresolvable or unavailable audio asset (placeholder
      // stem, missing buffer, or hydration-flagged `audioUnavailable`) must fail
      // the export up front instead of rendering a misleading silent WAV.
      // Phase 10A: lane-muted clips are silently dropped, so their missing
      // buffers must not fail the export — only audible clips are validated.
      // Phase 1M: inactive takes are silently dropped like muted-lane clips.
      // Phase 10A: a comp phrase whose take audio could not be restored blocks the
      // export exactly like an absent audible clip does — a WAV with a silent
      // hole where the comp names a phrase would be a misleading result.
      const blockingCompIssues = resolveBlockingCompIssues(clips);
      if (blockingCompIssues.length > 0) {
        throw new Error(blockingCompIssues.map(issue => issue.message).join(' '));
      }
      const offlineInaudibleTakes = resolveInaudibleTakeClipIds(clips);
      for (const clip of clips) {
        if (clip.type === 'audio' && !clip.mute && !this.isClipPlaylistLaneMuted(clip, offlineLaneMutes) && !offlineInaudibleTakes.has(clip.id)) {
          if (!clip.audioBufferId) {
            throw new Error(
              `Audio clip "${clip.name || clip.audioName || clip.id}" is missing an audioBufferId.`
            );
          }
          if (clip.audioUnavailable) {
            throw new Error(
              `Audio clip "${clip.name || clip.audioName || clip.id}" (buffer ID: ${clip.audioBufferId}) references an unavailable audio asset; its persisted audio could not be restored.`
            );
          }
          const buffer = this.sampleBuffers.get(clip.audioBufferId);
          if (!buffer) {
            throw new Error(
              `Missing audio buffer for clip "${clip.name || clip.audioName || clip.id}" (buffer ID: ${clip.audioBufferId}). The audio asset is not loaded in memory.`
            );
          }
        }
      }

      const previous = {
        renderingPreMaster: this.renderingPreMaster,
        ctx: this.ctx,
        liveCtx: this.liveCtx,
        transport: this.transport,
        transportWasPlaying: this.transport?.getState().playing ?? false,
        activeChannelFreezes: this.activeChannelFreezes,
        masterGain: this.masterGain,
        masteringProcessor: this.masteringProcessor,
        masterAnalyser: this.masterAnalyser,
        grossBeatNode: this.grossBeatNode,
        mixerChannels: this.mixerChannels,
        channelPanners: this.channelPanners,
        impulseResponses: this.impulseResponses,
        activeVoices: this.activeVoices,
        activeVoiceChannelVolumes: this.activeVoiceChannelVolumes,
        activeDrumPadVoices: this.activeDrumPadVoices,
        activeClipSources: this.activeClipSources,
        activeClipSourceLanes: this.activeClipSourceLanes,
        activeClipSourceChannels: this.activeClipSourceChannels,
        activeClipChannelVolumes: this.activeClipChannelVolumes,
        activeClipInstances: this.activeClipInstances,
        scheduledClipTailBySlot: this.scheduledClipTailBySlot,
        audibleClipBySlot: this.audibleClipBySlot,
        pendingSongLoopWrapsOrder: this.pendingSongLoopWrapsOrder,
        pendingSongLoopWrapPlans: this.pendingSongLoopWrapPlans,
        pendingClipRetirements: this.pendingClipRetirements,
        wrapScheduledStartsByUnwrappedStep: this.wrapScheduledStartsByUnwrappedStep,
        isPlaying: this.isPlaying,
        activeChannels: this.activeChannels,
        activeClips: this.activeClips,
        activeMixerTracks: this.activeMixerTracks,
        mixerRoutingAdapter: this.mixerRoutingAdapter,
        mixerRoutingChannelMap: this.mixerRoutingChannelMap,
        playbackProjectChannels: this.playbackProjectChannels,
        playbackProjectMixerTracks: this.playbackProjectMixerTracks,
        activePlayMode: this.activePlayMode,
        activePatternId: this.activePatternId,
        activePatternLengthSteps: this.activePatternLengthSteps,
        activePatterns: this.activePatterns,
        currentStep: this.currentStep,
        currentBar: this.currentBar,
        currentTransportAbsoluteStep: this.currentTransportAbsoluteStep,
        currentTransportStepMeta: this.currentTransportStepMeta,
        currentTransportUnswungAudioTime: this.currentTransportUnswungAudioTime,
        bpm: this.bpm,
        metronome: this.metronome,
        playlistLaneMutes: this.playlistLaneMutes,
        sampleBuffers: this.sampleBuffers,
        projectOwnedSampleBufferIds: this.projectOwnedSampleBufferIds,
        sessionSampleBufferIds: this.sessionSampleBufferIds,
        liveSampleBuffersDuringOfflineRender: this.liveSampleBuffersDuringOfflineRender,
        liveProjectSampleBufferIdsDuringOfflineRender: this.liveProjectSampleBufferIdsDuringOfflineRender,
        liveSessionSampleBufferIdsDuringOfflineRender: this.liveSessionSampleBufferIdsDuringOfflineRender,
        // Fix 5 + FX-map lifecycle safety: the per-track slot-effect registry
        // names the *live* chain, and the render now builds its chains against
        // its own registry (see the isolation below), so the live map is
        // captured and handed back untouched. Before that isolation existed
        // this had to be a shallow copy: the render's rebuilds wrote their own
        // effects into the live map, which would later name AudioParams of a
        // finished render and report every live FX update as applied.
        __fxSlotEffectMaps: this.__fxSlotEffectMaps,
        nativeVst3OfflineEffectPass: this.nativeVst3OfflineEffectPass,
        nativeVst3OfflineTapMerger: this.nativeVst3OfflineTapMerger,
      };
      if (previous.transport && previous.transportWasPlaying) {
        transportToResume = previous.transport;
        previous.transport.stop(false);
      }
      // Phase 10H: a live frozen-audio source is one long buffer; left running
      // it would keep playing while the transport is parked for this render.
      // It is restarted from the right position when the take resumes.
      this.stopAllFreezeSources();
      this.freezeSources = new Map();
      this.activeChannelFreezes = new Map();
      const safeBpm = Math.max(20, Math.min(300, Number(bpm) || 120));
      const secondsPerStep = beatsToSeconds(stepsToBeats(1), safeBpm);
      const requestedMinimumDuration = Number.isFinite(minimumDurationSeconds) && minimumDurationSeconds >= 0
        ? minimumDurationSeconds
        : 4;
      // Phase 1F: the render window uses the resolved project meter, so a 3/4
      // export renders 12-step (1.5 s @ 120 BPM) bars exactly like live playback.
      const totalDurationSeconds = Math.max(
        requestedMinimumDuration,
        Math.max(1, totalBars) * beatsPerBar(this.meter) * beatsToSeconds(1, safeBpm),
      );
      const renderSampleRate = sampleRate ?? previous.ctx?.sampleRate ?? 44100;
      const outputFrameCount = Math.ceil(renderSampleRate * totalDurationSeconds);
      const OfflineContextClass =
        (typeof window !== 'undefined' && (window as unknown as WindowWithWebKitAudio).OfflineAudioContext) ||
        (typeof window !== 'undefined' && (window as unknown as WindowWithWebKitAudio).webkitOfflineAudioContext) ||
        (globalThis as unknown as { OfflineAudioContext?: typeof OfflineAudioContext }).OfflineAudioContext;
      if (!OfflineContextClass) {
        throw new Error('OfflineAudioContext is unavailable in this environment.');
      }
      const offlineContextPrototype = (OfflineContextClass as any).prototype;
      const offlineSupportsMasteringDsp = [
        'createChannelSplitter', 'createChannelMerger', 'createDynamicsCompressor', 'createWaveShaper',
      ].every(method => typeof offlineContextPrototype?.[method] === 'function');
      const offlineMasteringStageActive = outputStage === 'master' && this.masteringState.enabled && offlineSupportsMasteringDsp;
      const masteringPrerollSeconds = offlineMasteringStageActive ? OFFLINE_MASTERING_PREROLL_SECONDS : requestedLeadInSeconds;
      const prerollFrameCount = Math.ceil(renderSampleRate * masteringPrerollSeconds);
      // Phase 9B: the lookahead limiter delays the master by its lookahead, so
      // the render reserves that many frames past the song window (flushing the
      // delay line's tail) and trims them from the front after rendering. The
      // reservation is computed from the configured mode; the *actual* installed
      // latency is re-read after the worklet loads, so a fallback render trims
      // only what it really delayed.
      const reservedLimiterFrames = offlineMasteringStageActive
        ? resolveLimiterLatencySamples(this.masteringState, renderSampleRate)
        : 0;
      // Phase 6C: the Song-master export tail (see OFFLINE_RENDER_TAIL_SECONDS).
      // Gated off for Pattern-scope renders (loop material must stay exactly
      // bar-aligned), pre-master renders (bounce crops its own PCM window) and
      // any caller that pinned an explicit duration floor. Trimming rebuilds
      // the render output, so — exactly like the mastering preroll above — the
      // tail requires a full Web Audio context; lightweight contexts that
      // intentionally omit parts of the API (see the documented degradation
      // contract in liveFxMapLifecycle.test.ts) keep the historic
      // exact-window behaviour.
      const offlineSupportsTailTrim =
        offlineSupportsMasteringDsp &&
        typeof offlineContextPrototype?.createBuffer === 'function';
      const tailExtensionSeconds =
        renderScope === 'song' && outputStage === 'master' && minimumDurationSeconds === undefined && offlineSupportsTailTrim
          ? OFFLINE_RENDER_TAIL_SECONDS
          : 0;
      const tailFrameCount = Math.ceil(renderSampleRate * tailExtensionSeconds);
      const captureNativeTrack = Boolean(nativeEffectPass?.captureKey);
      if (nativeEffectPass) {
        nativeEffectPass.expectedFrameCount = outputFrameCount + tailFrameCount;
        nativeEffectPass.startTimeSeconds = masteringPrerollSeconds;
      }
      const streamPass = nativeEffectPass?.stream;
      // Phase 10G: a streamed pass reads its audio through taps, so the render
      // target it never reads is the smallest one the API allows (mono).
      const offlineCtx = new OfflineContextClass(
        streamPass ? 1 : captureNativeTrack ? 4 : 2,
        outputFrameCount + prerollFrameCount + reservedLimiterFrames + tailFrameCount,
        renderSampleRate,
      );
      if (streamPass) streamPass.totalFrames = offlineCtx.length;
      this.nativeVst3OfflineEffectPass = nativeEffectPass ?? null;
      this.nativeVst3OfflineTapMerger = captureNativeTrack ? offlineCtx.createChannelMerger(4) : null;
      if (this.nativeVst3OfflineTapMerger) this.nativeVst3OfflineTapMerger.connect(offlineCtx.destination);
      this.nativeOffline = new NativeVst3OfflineRender(offlineCtx, offlineCtx.length, undefined, Boolean(streamPass));
      this.isOfflineRendering = true;
      this.liveCtx = previous.ctx;
      try {
        // The taps of a streamed pass are part of the graph the mixer builds
        // below, so their processor must be registered first.
        if (streamPass) await ensureStreamTapModule(offlineCtx as unknown as BaseAudioContext);
        this.withOfflineRenderOperation(() => {
          this.renderingPreMaster = outputStage === 'pre-master';
          this.ctx = offlineCtx as unknown as AudioContext;
          this.transport = null;
          this.masterGain = offlineCtx.createGain();
          this.grossBeatNode = offlineCtx.createGain();
          this.masterAnalyser = offlineCtx.createAnalyser();
          this.masterAnalyser.fftSize = 512;
          this.masterAnalyser.smoothingTimeConstant = 0.8;
          const offlineSupportsMasteringDsp =
            typeof (offlineCtx as any).createChannelSplitter === 'function' &&
            typeof (offlineCtx as any).createChannelMerger === 'function' &&
            typeof (offlineCtx as any).createDynamicsCompressor === 'function' &&
            typeof (offlineCtx as any).createWaveShaper === 'function';
          this.masteringProcessor = offlineSupportsMasteringDsp && outputStage !== 'pre-master'
            ? new MasteringProcessor(offlineCtx as unknown as AudioContext, this.masteringState)
            : null;
          this.masterGain.connect(this.grossBeatNode);
          if (this.masteringProcessor) {
            this.grossBeatNode.connect(this.masteringProcessor.input);
            this.masteringProcessor.output.connect(this.masterAnalyser);
          } else {
            this.grossBeatNode.connect(this.masterAnalyser);
          }
          if (captureNativeTrack) {
            const mainSplitter = offlineCtx.createChannelSplitter(2);
            const mainMerger = offlineCtx.createChannelMerger(4);
            this.masterAnalyser.connect(mainSplitter);
            mainSplitter.connect(mainMerger, 0, 0);
            mainSplitter.connect(mainMerger, 1, 1);
            mainMerger.connect(offlineCtx.destination);
          } else if (streamPass?.master) {
            // `speakers` is the up-mix rule of the stereo destination this tap
            // stands in for, so a mono master reaches the file as L = R.
            const masterTap = new OfflineStreamTap(offlineCtx as unknown as BaseAudioContext, offlineCtx.length, 'speakers', 'master');
            this.masterAnalyser.connect(masterTap.node);
            masterTap.node.connect(offlineCtx.destination);
            streamPass.masterTap = masterTap;
          } else {
            this.masterAnalyser.connect(offlineCtx.destination);
          }
          this.mixerChannels = new Map();
          this.channelPanners = new Map();
          this.mixerRoutingAdapter = null;
          this.mixerRoutingChannelMap = null;
          this.impulseResponses = new Map();
          // FX-map lifecycle safety: the render owns its own slot-effect
          // registry, for the same reason it owns its own mixer channels.
          // `rebuildTrackFxChain` registers whatever it builds, so without this
          // the offline chains would be written into the *live* map — and a
          // rebuild that releases the chain it retires would then dispose the
          // live take's effects. The captured live map is handed back in the
          // `finally` below, for a successful and a failed render alike.
          this.__fxSlotEffectMaps = new Map();
          this.activeVoices = new Map();
          this.activeVoiceChannelVolumes = new Map();
          this.activeDrumPadVoices = new Map();
          this.activeClipSources = new Set();
          this.activeClipSourceLanes = new Map();
          this.activeClipSourceChannels = new Map();
          this.activeClipChannelVolumes = new Map();
          this.activeClipInstances = new Map();
          this.scheduledClipTailBySlot = new Map();
          this.audibleClipBySlot = new Map();
          this.pendingSongLoopWrapsOrder = [];
          this.pendingSongLoopWrapPlans = new Map();
          this.pendingClipRetirements = [];
          this.wrapScheduledStartsByUnwrappedStep = new Map();
          // Pitch-bend S3: an offline render is its own take; its first step
          // must evaluate the lane from step 0, not inherit a live value.
          this.pitchBendLastAppliedByChannel.clear();
          this.activeChannels = structuredClone(channels);
          this.activeClips = structuredClone(clips);
          // Song exports resolve pattern clips through the same stored pattern
          // content the live scheduler uses.
          this.activePatterns = structuredClone(patterns ?? []);
          this.refreshInaudibleTakeClipIds();
          this.currentTransportAbsoluteStep = undefined;
          this.currentTransportStepMeta = undefined;
          this.currentTransportUnswungAudioTime = undefined;
          this.playbackProjectChannels = structuredClone(channels);
          this.playbackProjectMixerTracks = [];
          this.activePlayMode = renderScope === 'pattern' ? 'pat' : 'song';
          this.sampleBuffers = new Map(previous.sampleBuffers);
          this.projectOwnedSampleBufferIds = new Set(previous.projectOwnedSampleBufferIds);
          this.sessionSampleBufferIds = new Set(previous.sessionSampleBufferIds);
          this.liveSampleBuffersDuringOfflineRender = previous.sampleBuffers;
          this.liveProjectSampleBufferIdsDuringOfflineRender = previous.projectOwnedSampleBufferIds;
          this.liveSessionSampleBufferIdsDuringOfflineRender = previous.sessionSampleBufferIds;
        });
        onProgress?.(40, `Offline graph ready (${renderScope === 'pattern' ? 'pattern' : 'song'} mode).`);
        this.activePatternId = undefined;
        // An offline Pattern render is its own take: it must not inherit (or leave
        // behind) the declared length of a live playback take.
        this.activePatternLengthSteps = renderScope === 'pattern' ? patternLengthSteps : undefined;
        this.isPlaying = true;
        this.currentStep = 0;
        this.currentBar = 1;
        this.bpm = safeBpm;
        this.metronome = false;

        // `includeMixerFx` decides whether the offline graph carries the mixer
        // inserts the user monitored, and with them any FX automation lane.
        //
        // Every production export states its intent explicitly, so nothing here
        // relies on the parameter default: the Export modal forwards the Phase 52
        // product default (`DEFAULT_INCLUDE_MIXER_FX === true`) to both the master
        // WAV render and `renderProjectStems`, and Bounce-In-Place passes `true`.
        // A normal export therefore renders the full FX graph.
        //
        // `false` is two things at once, both deliberate: the dry bounce a user
        // can still choose on purpose, and the engine-boundary default. Live mixer
        // FX (especially convolution and feedback delay) can make
        // OfflineAudioContext rendering disproportionately expensive, so an
        // internal caller that omits the argument gets the bounded graph rather
        // than an accidental full one. See
        // src/audio/phase81.offlineExportFxAutomation.test.ts.
        const tracks = mixerTracks.map(track => outputStage === 'pre-master' && track.id === 0
          ? { ...track, volume: 1, pan: 0, mute: false, solo: false, fxSlots: [] } : track).sort((a, b) => a.id - b.id);
        const renderTracks = includeMixerFx
          ? tracks
          : tracks.map(track => ({ ...track, fxSlots: [] }));
        this.activeMixerTracks = structuredClone(renderTracks);
        this.playbackProjectMixerTracks = structuredClone(renderTracks);
        // Phase 10A: share the project's lane-mute derivation with the offline
        // scheduler so the trigger boundary drops muted-lane clips the same way
        // the live `play()` boundary does. Without this, the offline renderer
        // would still call `playAudioClipWithFades` on muted-lane audio clips.
        this.playlistLaneMutes = offlineLaneMutes;
        // Phase 10H: a Song render selects frozen audio by exactly the rule
        // live playback uses, from the data this render was handed, and only
        // where the frozen audio is sample-identical to the instrument: at the
        // freeze's sample rate and render-quantum phase. Every other render
        // (another export rate, mastering switched off, a pre-master bounce, a
        // subset of the channel's clips) plays the original instrument, so
        // freezing a channel never changes a rendered file.
        this.refreshChannelFreezes(playlistTracks, freeze => isChannelFreezeSampleExact(
          freeze, { sampleRate: renderSampleRate, leadInFrames: prerollFrameCount }));
        this.lastOfflineFrozenChannelIds = [...this.activeChannelFreezes.keys()];
        this.withOfflineRenderOperation(() => {
          if (includeMixerFx) {
            // Phase 10A: a seeded impulse is required so offline exports are
            // byte-deterministic across runs. Only this offline branch seeds it —
            // the live engine builds its convolution impulse elsewhere and keeps
            // its existing non-deterministic tail.
            this.buildReverbImpulse(2.5, 2.0, { seed: 0x10a4eb });
          }
          const masterTrack = renderTracks.find(track => track.id === 0);
          if (masterTrack) this.updateMixerTrack(masterTrack, { syncRouting: false }); else this.getOrCreateMixerChannel(0);
          for (const track of renderTracks) if (track.id !== 0) this.updateMixerTrack(track, { syncRouting: false });
          this.syncMixerRouting(renderTracks);
        });
        // Phase 9B: the limiter must be in the graph before `startRendering()`,
        // and its real latency drives the export alignment below.
        if (offlineMasteringStageActive) await this.prepareMasteringLimiter(this.masteringProcessor);
        const limiterLatencyFrames = this.masteringProcessor
          ? Math.min(reservedLimiterFrames, this.masteringProcessor.getLimiterLatencySamples())
          : 0;
        // Phase 9A: load/attach the detector module in this render's own
        // context BEFORE any step is scheduled, so a level-detected sidechain
        // is part of the graph `startRendering()` captures. Without this the
        // export would silently render without ducking.
        await this.attachSidechainDetectors();
        const totalSteps = Math.ceil(totalDurationSeconds / secondsPerStep);
        // A Pattern Loop export must wrap at the same boundary as Pattern Mode
        // playback, otherwise steps beyond the first bar render silence. Song
        // exports keep the one-bar grid the playlist is scheduled on. The declared
        // pattern length is passed to the same resolver playback uses, so a
        // declared 32-step pattern exports 32 steps even with an empty second bar.
        const patternLoopSteps = renderScope === 'pattern'
          ? resolvePatternLoopLengthSteps(this.activeChannels, patternLengthSteps, this.meter)
          : this.currentStepsPerBar;
        const scheduleStartProgress = 40;
        const scheduleEndProgress = 65;
        // Schedule the offline timeline in small cooperative batches so the browser
        // can service rendering/UI work instead of appearing unresponsive on longer exports.
        const offlineStepsPerBar = this.currentStepsPerBar;
        // A streamed pass schedules its steps from the window driver instead
        // (see `streamTimeline` below), so this loop is not entered for it.
        for (let globalStep = streamPass ? totalSteps : 0; globalStep < totalSteps; globalStep += 1) {
          this.currentStep = globalStep % patternLoopSteps;
          this.currentBar = Math.floor(globalStep / offlineStepsPerBar) + 1;
          // Same groove conversion the live scheduler uses, so an offline export
          // swings exactly as much as the take the user monitored.
          const swingOffsetSeconds = this.currentStep % 2 === 1
            ? swingOffsetSecondsForStep(this.swing, secondsPerStep)
            : 0;
          const audioTime = globalStep * secondsPerStep + swingOffsetSeconds;
          if (audioTime >= totalDurationSeconds) break;
          this.withOfflineRenderOperation(() => this.triggerCurrentStep(audioTime + masteringPrerollSeconds));
          if ((globalStep + 1) % 4 === 0 || globalStep === totalSteps - 1) {
            const scheduleProgress = scheduleStartProgress + Math.round(((globalStep + 1) / totalSteps) * (scheduleEndProgress - scheduleStartProgress));
            onProgress?.(scheduleProgress, `Scheduling ${renderScope === 'pattern' ? 'pattern' : 'song'} audio (${globalStep + 1}/${totalSteps} steps)...`);
          }

          if ((globalStep + 1) % 16 === 0 && globalStep + 1 < totalSteps) {
            await new Promise<void>(resolve => setTimeout(resolve, 0));
          }
        }
        onProgress?.(70, `Rendering offline audio (${totalDurationSeconds.toFixed(2)}s)...`);
        this.nativeOffline!.timeline(renderScope === 'song' ? this.activeClips.filter(c => !this.isPlaylistLaneMuted(c)) : [], this.secondsPerBarAt(safeBpm), masteringPrerollSeconds);
        // Phase 15: the same curve semantics as live playback, written as one
        // AudioParam timeline into the offline context. Scheduling happens after
        // the graph (and therefore every FX chain) exists and before
        // `startRendering()`, so the render hears exactly what a live take would.
        // Pattern-scope renders are strictly isolated from Song-mode playlist
        // automation clips, matching live Pattern Mode.
        if (renderScope === 'song') {
          this.scheduleOfflineAutomationTimeline(totalSteps, secondsPerStep, masteringPrerollSeconds);
        }
        if (streamPass) {
          // Phase 10G: the same steps, in the same order and with the same
          // times as the loop above, but each one is scheduled only when the
          // render is one bounded lookahead away from it. The horizon is
          // compared with the unswung step time: it never decreases from one
          // step to the next and is never later than anything the step starts.
          let nextStreamStep = 0;
          let streamStepsExhausted = false;
          const streamTimeline: OfflineStreamTimeline = {
            totalSteps,
            scheduleBefore: (horizonSeconds: number) => {
              while (!streamStepsExhausted && nextStreamStep < totalSteps) {
                const globalStep = nextStreamStep;
                if (globalStep * secondsPerStep + masteringPrerollSeconds >= horizonSeconds) return;
                this.currentStep = globalStep % patternLoopSteps;
                this.currentBar = Math.floor(globalStep / offlineStepsPerBar) + 1;
                const swingOffsetSeconds = this.currentStep % 2 === 1
                  ? swingOffsetSecondsForStep(this.swing, secondsPerStep)
                  : 0;
                const audioTime = globalStep * secondsPerStep + swingOffsetSeconds;
                if (audioTime >= totalDurationSeconds) { streamStepsExhausted = true; return; }
                this.withOfflineRenderOperation(() => this.triggerCurrentStep(audioTime + masteringPrerollSeconds));
                nextStreamStep = globalStep + 1;
              }
            },
            scheduledSteps: () => nextStreamStep,
            pendingSteps: (positionSeconds: number) => {
              const started = Math.ceil(Math.max(0, positionSeconds - masteringPrerollSeconds) / secondsPerStep - 1e-9);
              return Math.max(0, nextStreamStep - Math.min(nextStreamStep, started));
            },
          };
          // Up-front scheduling reads an AudioParam before the render starts and
          // therefore sees the value the node was built with. See
          // `offlineBuiltParamValue`.
          const builtParamValues = new WeakMap<AudioParam, number>();
          for (const mixerChannel of this.mixerChannels.values()) {
            const param = mixerChannel.duckingGain?.gain;
            if (param) builtParamValues.set(param, param.value);
          }
          this.offlineBuiltParamValues = builtParamValues;
          try {
            return await this.runStreamedOfflinePass(offlineCtx as unknown as OfflineAudioContext, streamPass, {
              bpm: safeBpm,
              prerollFrameCount,
              prerollSeconds: masteringPrerollSeconds,
              songFrameCount: outputFrameCount,
              tailFrameCount,
              limiterLatencyFrames: nativeEffectPass?.preserveAlignment ? 0 : limiterLatencyFrames,
              timeline: streamTimeline,
            });
          } finally {
            this.offlineBuiltParamValues = null;
          }
        }
        await this.nativeOffline!.flush(safeBpm);
        const renderedBuffer = await offlineCtx.startRendering();
        let outputBuffer = renderedBuffer;
        // Rendered content past the mastering preroll AND the limiter's
        // lookahead: the song window plus, for Song-master exports, the bounded
        // tail region (Phase 6C). Trimming by the measured latency is what keeps
        // an export aligned with the project timeline — the delay buffer must not
        // shift the rendered song later.
        const contentStartFrame = prerollFrameCount + (nativeEffectPass?.preserveAlignment ? 0 : limiterLatencyFrames);
        const renderedContentFrameCount = outputFrameCount + tailFrameCount;
        const finalContentFrameCount = tailFrameCount > 0 && !nativeEffectPass?.preserveAlignment
          ? resolveOfflineTailFrameCount(renderedBuffer, contentStartFrame, outputFrameCount, tailFrameCount)
          : renderedContentFrameCount;
        const availableFrames = Math.max(0, renderedBuffer.length - contentStartFrame);
        const copyFrameCount = Math.min(finalContentFrameCount, availableFrames);
        if (contentStartFrame > 0 || finalContentFrameCount !== renderedContentFrameCount) {
          // Remove the processor warm-up, the limiter's delay and any silent
          // remainder of the tail region so consumers receive samples for the
          // exact project timeline plus its natural decay, with no leading
          // silence and no latency offset.
          outputBuffer = offlineCtx.createBuffer(captureNativeTrack ? 4 : 2, finalContentFrameCount, renderSampleRate);
          for (let channelIndex = 0; channelIndex < outputBuffer.numberOfChannels; channelIndex += 1) {
            const source = renderedBuffer.getChannelData(channelIndex);
            outputBuffer.copyToChannel(source.subarray(contentStartFrame, contentStartFrame + copyFrameCount), channelIndex);
          }
          if (copyFrameCount < finalContentFrameCount) {
            // The render ran out of frames (a fallback with less latency than
            // reserved). Pad with silence rather than misreporting the duration.
            for (let channelIndex = 0; channelIndex < outputBuffer.numberOfChannels; channelIndex += 1) {
              const target = outputBuffer.getChannelData(channelIndex);
              target.fill(0, copyFrameCount);
            }
          }
        }
        onProgress?.(85, 'Offline render complete. Encoding WAV...');
        return outputBuffer;
      } finally {
        if (streamPass) {
          streamPass.masterTap?.dispose();
          streamPass.masterTap = undefined;
          for (const capture of streamPass.captures.values()) { capture.tap?.dispose(); capture.tap = undefined; capture.upstream = undefined; }
          for (const override of streamPass.overrides.values()) { try { override.bus?.disconnect(); } catch (_) {} override.bus = undefined; }
        }
        this.nativeOffline?.dispose();
        this.nativeOffline = null;
        this.isOfflineRendering = false;
        this.renderingPreMaster = previous.renderingPreMaster;
        this.liveCtx = previous.liveCtx;
        this.ctx = previous.ctx;
        this.transport = previous.transport;
        if (this.masteringProcessor && this.masteringProcessor !== previous.masteringProcessor) this.masteringProcessor.dispose();
        // Phase 9A: the render's detector handles name worklet nodes in the
        // finished offline context. Close their ports and drop the taps before
        // the channel map is replaced, so a repeated export cannot accumulate
        // detectors. The live channels are then re-synced to the live graph.
        this.detachAllSidechainDetectors(this.mixerChannels);
        this.masteringProcessor = previous.masteringProcessor;
        this.masteringProcessor?.setState(this.masteringState);
        this.masterGain = previous.masterGain;
        this.masterAnalyser = previous.masterAnalyser;
        this.grossBeatNode = previous.grossBeatNode;
        this.mixerChannels = previous.mixerChannels;
        this.channelPanners = previous.channelPanners;
        // Phase 15: the render's AudioParams belong to the offline context. The
        // live bindings are rebuilt against the restored graph on the next take,
        // so the finished render's timeline must not be written into again.
        this.automationScheduler.reset();
        this.scheduledAutomationBindingKeys.clear();
        this.mixerRoutingAdapter = previous.mixerRoutingAdapter;
        this.mixerRoutingChannelMap = previous.mixerRoutingChannelMap;
        this.impulseResponses = previous.impulseResponses;
        this.activeVoices = previous.activeVoices;
        this.activeVoiceChannelVolumes = previous.activeVoiceChannelVolumes;
        this.activeDrumPadVoices = previous.activeDrumPadVoices;
        this.activeClipSources = previous.activeClipSources;
        this.activeClipSourceLanes = previous.activeClipSourceLanes;
        this.activeClipSourceChannels = previous.activeClipSourceChannels;
        this.activeClipChannelVolumes = previous.activeClipChannelVolumes;
        this.activeClipInstances = previous.activeClipInstances;
        this.scheduledClipTailBySlot = previous.scheduledClipTailBySlot;
        this.audibleClipBySlot = previous.audibleClipBySlot;
        this.pendingSongLoopWrapsOrder = previous.pendingSongLoopWrapsOrder;
        this.pendingSongLoopWrapPlans = previous.pendingSongLoopWrapPlans;
        this.pendingClipRetirements = previous.pendingClipRetirements;
        this.wrapScheduledStartsByUnwrappedStep = previous.wrapScheduledStartsByUnwrappedStep;
        // Pitch-bend S3: values scheduled by the render must not leak into the
        // restored live take's next evaluation.
        this.pitchBendLastAppliedByChannel.clear();
        this.isPlaying = previous.isPlaying;
        this.activeChannels = previous.activeChannels;
        this.activeClips = previous.activeClips;
        this.refreshInaudibleTakeClipIds();
        this.activeMixerTracks = previous.activeMixerTracks;
        this.playbackProjectChannels = previous.playbackProjectChannels;
        this.playbackProjectMixerTracks = previous.playbackProjectMixerTracks;
        this.activePlayMode = previous.activePlayMode;
        this.activePatternId = previous.activePatternId;
        this.activePatternLengthSteps = previous.activePatternLengthSteps;
        this.activePatterns = previous.activePatterns;
        this.freezeSources = new Map();
        this.activeChannelFreezes = previous.activeChannelFreezes;
        this.currentStep = previous.currentStep;
        this.currentBar = previous.currentBar;
        this.currentTransportAbsoluteStep = previous.currentTransportAbsoluteStep;
        this.currentTransportStepMeta = previous.currentTransportStepMeta;
        this.currentTransportUnswungAudioTime = previous.currentTransportUnswungAudioTime;
        this.bpm = previous.bpm;
        this.metronome = previous.metronome;
        this.playlistLaneMutes = previous.playlistLaneMutes;
        this.sampleBuffers = previous.sampleBuffers;
        this.projectOwnedSampleBufferIds = previous.projectOwnedSampleBufferIds;
        this.sessionSampleBufferIds = previous.sessionSampleBufferIds;
        this.liveSampleBuffersDuringOfflineRender = previous.liveSampleBuffersDuringOfflineRender;
        this.liveProjectSampleBufferIdsDuringOfflineRender = previous.liveProjectSampleBufferIdsDuringOfflineRender;
        this.liveSessionSampleBufferIdsDuringOfflineRender = previous.liveSessionSampleBufferIdsDuringOfflineRender;
        // Fix 5: hand the slot-effect registry back to the live chain, so a live
        // parameter/mix update after an export reaches the take the user hears.
        this.__fxSlotEffectMaps = previous.__fxSlotEffectMaps;
        try { this.nativeVst3OfflineTapMerger?.disconnect(); } catch (_) {}
        this.nativeVst3OfflineEffectPass = previous.nativeVst3OfflineEffectPass;
        this.nativeVst3OfflineTapMerger = previous.nativeVst3OfflineTapMerger;
        // Phase 9A: the live channels were detached from this render's graph the
        // whole time; re-attach their detectors against the restored context.
        this.requestSidechainDetectorSync();
      }
    } finally {
      this.offlineRenderLeaseHeld = false;
      this.emitAudioEngineState();
      try {
        if (transportToResume) transportToResume.start();
      } finally {
        // The live engine is back and a resumed take is running again: this is
        // the moment the project document re-publishes itself, so a change made
        // during the render cannot be left behind on the offline side.
        this.notifyOfflineRenderComplete();
      }
    }
  }

  /**
   * Phase 10G — drives one streamed pass after the production scheduler has
   * queued the timeline.
   *
   * The context is suspended every `STREAM_WINDOW_FRAMES`. At each suspension
   * the pass (1) takes what the taps delivered for the window just rendered and
   * hands it to the VST3 effects of this pass / the master writer, and (2)
   * schedules VST3 instrument PCM and already-processed effect PCM for the next
   * window plus a small margin. Every native session stays open for the whole
   * pass. PCM held in the renderer is therefore bounded by one window per
   * stream, independent of the song length.
   */
  private async runStreamedOfflinePass(
    ctx: OfflineAudioContext,
    stream: OfflineStreamPass,
    layout: {
      bpm: number;
      prerollFrameCount: number;
      prerollSeconds: number;
      songFrameCount: number;
      tailFrameCount: number;
      limiterLatencyFrames: number;
      timeline: OfflineStreamTimeline;
    },
  ): Promise<AudioBuffer> {
    const native = this.nativeOffline;
    if (!native) throw new Error('Streamed export lost its native instrument collector.');
    const rate = ctx.sampleRate;
    const total = ctx.length;
    const signal = stream.signal;
    const contentFrames = layout.songFrameCount + layout.tailFrameCount;
    // Same windows as the full-buffer path: an effect's input is the content
    // window starting at the mastering preroll, the exported master additionally
    // skips the limiter's lookahead.
    const captureStartFrame = layout.prerollFrameCount;
    const masterStartFrame = layout.prerollFrameCount + layout.limiterLatencyFrames;
    const captures = [...stream.captures.values()];
    const overrides = [...stream.overrides.values()].filter(override => override.bus && !override.superseded);
    for (const capture of captures) {
      if (!capture.tap) throw new Error(`Native Mixer effect ${capture.name} produced no affected-track capture. Export stopped.`);
    }
    for (const override of stream.overrides.values()) {
      if (override.scratch.frames !== contentFrames) {
        throw new Error(`Native Mixer effect PCM override mismatch: ${override.scratch.frames} frames, expected ${contentFrames} @ ${rate} Hz.`);
      }
    }
    if (stream.master && !stream.masterTap) throw new Error('Streamed export master tap is unavailable.');
    const masterTap = stream.master ? stream.masterTap! : null;
    const writer = stream.master ? new StreamedContentWriter(stream.master.write, layout.songFrameCount, layout.tailFrameCount) : null;
    const bridge = getVst3Bridge();
    if (captures.length && !bridge) throw new Error('VST3 effect bridge closed during offline processing. Export stopped; no dry substitute was written.');
    const sessions = new Map<OfflineStreamCapture, StreamedVst3EffectSession>();
    const failEffect = (capture: OfflineStreamCapture, prefix: string, error: unknown): never => {
      if (!isStreamedExportCancelled(error)) {
        reportVst3MixerEffect(capture.trackId, capture.slotId, `${prefix}: ${error instanceof Error ? error.message : String(error)}`);
      }
      throw error;
    };
    const settleAll = async (tasks: Array<Promise<void>>): Promise<void> => {
      const results = await Promise.allSettled(tasks);
      const failed = results.find((result): result is PromiseRejectedResult => result.status === 'rejected');
      if (failed) throw failed.reason;
    };
    // The override PCM starts where the full-buffer override source starts.
    const overrideBase = layout.prerollSeconds * rate;
    const overrideBaseIsFrameAligned = Math.abs(overrideBase - Math.round(overrideBase)) < 1e-6;
    const overrideStartTime = (contentFrame: number) => overrideBaseIsFrameAligned
      ? (Math.round(overrideBase) + contentFrame) / rate
      : layout.prerollSeconds + contentFrame / rate;
    const overrideStartFrame = Math.ceil(overrideBase - 1e-6);
    let overrideCursor = 0;
    let rendering: Promise<AudioBuffer> | null = null;
    let completed = false;
    const timeline = layout.timeline;
    const scheduling: StreamedSchedulingStats = {
      timelineSteps: timeline.totalSteps, scheduledSteps: 0, peakPendingSteps: 0,
      peakLiveAudioSources: 0, peakRetainedVst3Events: 0, leadInDiscardedFrames: 0,
    };
    stream.scheduling = scheduling;
    // Processed-effect PCM read back from scratch, one source per window and
    // effect. Each is released when it has played; see `StreamedPcmSources`.
    const overrideSources = new StreamedPcmSources();
    // Taken after each feed, which is when the most is scheduled ahead.
    const sampleScheduling = () => {
      const retention = native.retention;
      scheduling.scheduledSteps = timeline.scheduledSteps();
      scheduling.peakPendingSteps = Math.max(scheduling.peakPendingSteps, timeline.pendingSteps(ctx.currentTime));
      scheduling.peakLiveAudioSources = Math.max(scheduling.peakLiveAudioSources,
        this.activeVoices.size + this.activeClipSources.size + retention.liveSources + overrideSources.liveCount);
      scheduling.peakRetainedVst3Events = Math.max(scheduling.peakRetainedVst3Events, retention.retainedEvents);
      scheduling.leadInDiscardedFrames = retention.leadInDiscardedFrames;
      stream.nativeInstruments = native.channelCount;
    };

    const feed = async (untilFrame: number): Promise<void> => {
      throwIfStreamedExportCancelled(signal);
      // The timeline first: the native blocks produced below read the events of
      // every step up to the end of their last block.
      timeline.scheduleBefore(untilFrame >= total ? Number.POSITIVE_INFINITY : (untilFrame + STREAM_TIMELINE_LOOKAHEAD_FRAMES) / rate);
      await native.produceUntil(untilFrame, layout.bpm);
      const untilContent = Math.min(contentFrames, Math.max(0, untilFrame - overrideStartFrame));
      if (untilContent > overrideCursor && overrides.length) {
        const from = overrideCursor;
        const count = untilContent - from;
        await settleAll(overrides.map(async override => {
          const pcm = await override.scratch.read(from, count);
          if (!(pcm instanceof Float32Array) || pcm.length !== count * 2) {
            throw new Error(`Native Mixer effect PCM could not be read back (${pcm instanceof Float32Array ? pcm.length / 2 : 'no'} of ${count} frames). Export stopped.`);
          }
          const source = ctx.createBufferSource();
          source.buffer = interleavedToAudioBuffer(ctx, pcm);
          overrideSources.play(source, override.bus!, overrideStartTime(from));
        }));
      }
      overrideCursor = Math.max(overrideCursor, untilContent);
      sampleScheduling();
      throwIfStreamedExportCancelled(signal);
    };

    const drain = async (untilFrame: number): Promise<void> => {
      const target = untilFrame >= total ? total : Math.floor(untilFrame / STREAM_CHUNK_FRAMES) * STREAM_CHUNK_FRAMES;
      await settleAll([
        ...captures.map(capture => capture.tap!.waitForFrames(target, signal)),
        ...(masterTap ? [masterTap.waitForFrames(target, signal)] : []),
      ]);
      await settleAll(captures.map(async capture => {
        const tap = capture.tap!;
        const start = tap.takenFrames;
        const input = sliceInterleavedWindow(tap.take(target), start, captureStartFrame, contentFrames);
        if (!input.length) return;
        try {
          const output = await sessions.get(capture)!.push(input);
          if (output.length) await capture.scratch.append(output);
        } catch (error) {
          failEffect(capture, 'Offline VST3 processing failed; export was stopped rather than substituting dry audio', error);
        }
      }));
      if (masterTap && writer) {
        const start = masterTap.takenFrames;
        const content = sliceInterleavedWindow(masterTap.take(target), start, masterStartFrame, contentFrames);
        if (content.length) await writer.push(content);
      }
      throwIfStreamedExportCancelled(signal);
    };

    try {
      throwIfStreamedExportCancelled(signal);
      await native.openStreamed();
      for (const capture of captures) {
        try {
          sessions.set(capture, await StreamedVst3EffectSession.open(bridge!, capture.effect, rate, layout.bpm));
        } catch (error) {
          failEffect(capture, 'Offline VST3 effect restoration/open failed; export was stopped rather than substituting dry audio', error);
        }
      }
      let nextSuspendFrame = STREAM_WINDOW_FRAMES;
      const canSuspendAt = (frame: number) => frame + 128 < total && typeof ctx.suspend === 'function' && typeof ctx.resume === 'function';
      await feed(canSuspendAt(nextSuspendFrame) ? nextSuspendFrame + STREAM_LOOKAHEAD_MARGIN_FRAMES : total);
      // Half a frame past the boundary: an implementation that floors the
      // suspend time to its render quantum and one that rounds both land on it.
      let suspension: Promise<void> | null = canSuspendAt(nextSuspendFrame) ? ctx.suspend((nextSuspendFrame + 0.5) / rate) : null;
      rendering = ctx.startRendering();
      rendering.catch(() => {});
      const finishedEarly = rendering.then(() => {
        throw new Error('The offline render finished before a scheduled streaming window. Export stopped; nothing was written.');
      });
      finishedEarly.catch(() => {});
      while (suspension) {
        await Promise.race([suspension, finishedEarly]);
        stream.windows += 1;
        const renderedFrames = Math.round(ctx.currentTime * rate);
        await drain(renderedFrames);
        stream.onWindow?.(renderedFrames, total);
        nextSuspendFrame = renderedFrames + STREAM_WINDOW_FRAMES;
        const more = canSuspendAt(nextSuspendFrame);
        await feed(more ? nextSuspendFrame + STREAM_LOOKAHEAD_MARGIN_FRAMES : total);
        suspension = more ? ctx.suspend((nextSuspendFrame + 0.5) / rate) : null;
        await ctx.resume();
      }
      const rendered = await rendering;
      stream.windows += 1;
      await drain(total);
      await settleAll(captures.map(async capture => {
        try {
          const rest = await sessions.get(capture)!.finish();
          if (rest.length) await capture.scratch.append(rest);
        } catch (error) {
          failEffect(capture, 'Offline VST3 processing failed; export was stopped rather than substituting dry audio', error);
        }
        if (capture.scratch.frames !== contentFrames) {
          throw new Error(`Native Mixer effect ${capture.name} returned ${capture.scratch.frames} of ${contentFrames} frames. Export stopped.`);
        }
      }));
      if (writer) stream.contentFrames = await writer.finish();
      sampleScheduling();
      stream.onWindow?.(total, total);
      completed = true;
      return rendered;
    } finally {
      await Promise.allSettled([...sessions.values()].map(session => session.close()));
      // The pass is over: the context has rendered every frame, or the export
      // has stopped. Sources whose `ended` event has not arrived are released
      // now, so no PCM block stays connected or referenced after the pass.
      await native.closeStreamed().catch(() => {});
      overrideSources.releaseAll();
      const nativeSources = native.retention.sourceCounts;
      const effectSources = overrideSources.counts;
      stream.pcmSources = { started: nativeSources.started + effectSources.started, released: nativeSources.released + effectSources.released };
      if (!completed && rendering) this.abandonStreamedOfflineContext(ctx, stream);
    }
  }

  /**
   * A streamed pass that stops early leaves its context suspended. A suspended
   * offline context is never collected, so it is resumed and left to finish —
   * with every edge the engine owns cut first, so what remains to render is
   * silence rather than the rest of the song.
   */
  private abandonStreamedOfflineContext(ctx: OfflineAudioContext, stream: OfflineStreamPass): void {
    const sever = (node: unknown) => {
      if (node && typeof (node as { disconnect?: unknown }).disconnect === 'function') {
        try { (node as AudioNode).disconnect(); } catch (_) {}
      }
    };
    try {
      for (const capture of stream.captures.values()) { sever(capture.upstream); capture.tap?.dispose(); }
      stream.masterTap?.dispose();
      for (const override of stream.overrides.values()) sever(override.bus);
      sever(this.masteringProcessor?.output);
      sever(this.grossBeatNode);
      sever(this.masterGain);
      sever(this.masterAnalyser);
      for (const panner of this.channelPanners.values()) sever(panner);
      for (const channel of this.mixerChannels.values()) {
        for (const value of Object.values(channel as unknown as Record<string, unknown>)) {
          if (value instanceof Map) for (const nested of value.values()) sever(nested);
          else if (Array.isArray(value)) for (const nested of value) sever(nested);
          else sever(value);
        }
      }
    } catch (_) {
      // Best effort: the context is still resumed below.
    }
    try {
      if ((ctx as unknown as { state?: string }).state === 'suspended') void ctx.resume().catch(() => {});
    } catch (_) {
      // A context that cannot resume has nothing left to release here.
    }
  }

  /**
   * Phase 10G — streamed production export.
   *
   * Renders the same timeline, mixer, VST3 processing and mastering as
   * `renderTimelineOffline`, but never holds a song-length PCM buffer: VST3
   * instrument and effect audio is exchanged with the helper in bounded
   * windows, processed effect audio lives in `target` scratch storage, and the
   * finished master is written to `target` as it is rendered.
   *
   * VST3 Mixer effects keep the production multi-pass structure (capture the
   * signal in front of an effect, process it in the helper, re-render with the
   * result in place), with one difference: every effect whose input does not
   * depend on another unprocessed effect is captured in the same pass, so the
   * pass count is the deepest serial effect chain plus one.
   *
   * Callers that need an `AudioBuffer` (bounce, stems, parity measurement) keep
   * using `renderTimelineOffline`.
   */
  public async renderTimelineOfflineStreamed(
    request: StreamedTimelineRequest,
    target: StreamedExportTarget,
    options: { signal?: AbortSignal } = {},
  ): Promise<StreamedExportResult> {
    if (this.nativeFxOfflineBatchHeld || this.offlineRenderLeaseHeld) {
      throw new Error('Another production offline render is already running.');
    }
    const signal = options.signal;
    throwIfStreamedExportCancelled(signal);
    const includeMixerFx = request.includeMixerFx ?? false;
    const renderScope = request.renderScope ?? 'song';
    const outputStage = request.outputStage ?? 'master';
    const orderedTracks = includeMixerFx ? this.orderMixerTracksUpstreamFirst(request.mixerTracks) : [];
    const enabledNativeSlots = (track: MixerTrack) => track.fxSlots.filter(slot => slot.type === 'vst3' && slot.enabled);
    const slotByKey = new Map<string, { trackId: number; slot: FxSlot }>();
    for (const track of orderedTracks) {
      for (const slot of enabledNativeSlots(track)) slotByKey.set(mixerFxRuntimeKey(track.id, slot.id), { trackId: track.id, slot });
    }
    if (slotByKey.size > 8) throw new Error('Offline VST3 export supports at most 8 enabled Mixer-effect inserts per render.');
    if (outputStage === 'pre-master' && [...slotByKey.values()].some(item => item.trackId === 0)) {
      throw new Error('Pre-master exports intentionally omit master-track processing and cannot include a VST3 master insert. Choose a master export or disable that insert; no substitute was rendered.');
    }
    if (slotByKey.size > 0 && !getVst3Bridge()) {
      throw new Error('Native VST3 Mixer-effect export requires the authorized desktop bridge. Export stopped; no dry substitute was written.');
    }
    for (const { slot } of slotByKey.values()) {
      if (!slot.vst3Effect) throw new Error(`VST3 Mixer effect ${slot.name} has no saved identity/state. Export stopped; the project data is retained.`);
      assertVst3Effect(slot.vst3Effect);
    }
    // The audio edges `orderMixerTracksUpstreamFirst` orders by.
    const edges: Array<{ sourceTrackId: number; targetTrackId: number }> = [];
    for (const track of orderedTracks) {
      if (track.id !== 0) edges.push({ sourceTrackId: track.id, targetTrackId: track.routingTargetId ?? 0 });
    }
    if (orderedTracks.length && this.validateAuxSendsNoCycle([...request.mixerTracks]) === null) {
      for (const track of orderedTracks) {
        if (track.id === 0) continue;
        for (const send of (track.auxSends ?? []).slice(0, 2)) {
          if (!Number.isInteger(send.targetId) || send.targetId === 0 || send.targetId === track.id) continue;
          edges.push({ sourceTrackId: track.id, targetTrackId: send.targetId });
        }
      }
    }
    // A level-detected sidechain couples two tracks without an audio edge
    // between them. Keep the historic one-effect-per-pass order there, so the
    // detector hears exactly what it hears in the full-buffer export.
    const sequential = orderedTracks.some(track => !!track.sidechain && track.sidechain.enabled &&
      resolveSidechainMode(track.sidechain) === SIDECHAIN_MODE_LEVEL_DETECTED);
    const plan = planNativeEffectLevels(
      orderedTracks.map(track => ({ id: track.id, slotIds: enabledNativeSlots(track).map(slot => slot.id) })),
      edges,
      sequential,
    );
    const levelCount = plan.reduce((deepest, item) => Math.max(deepest, item.level), 0);
    const passCount = levelCount + 1;
    const formatClock = (seconds: number) => {
      const whole = Math.max(0, Math.floor(seconds));
      return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, '0')}`;
    };
    const scratches = new Map<string, { trackId: number; scratch: StreamedExportScratch }>();
    const releaseScratch = async (key: string) => {
      const entry = scratches.get(key);
      if (!entry) return;
      scratches.delete(key);
      await entry.scratch.release().catch(() => {});
    };
    const transport = this.transport;
    const transportWasPlaying = transport?.getState().playing ?? false;
    let windows = 0;
    let nativeInstruments = 0;
    const scheduling: StreamedSchedulingStats = {
      timelineSteps: 0, scheduledSteps: 0, peakPendingSteps: 0,
      peakLiveAudioSources: 0, peakRetainedVst3Events: 0, leadInDiscardedFrames: 0,
    };
    const pcmSources: StreamedPcmSourceCounts = { started: 0, released: 0 };
    this.nativeFxOfflineBatchHeld = true;
    if (transportWasPlaying) transport!.stop(false);
    try {
      // The helper serves 16 sessions in total. Live instrument and Mixer-effect
      // sessions are released first (exactly as Stop releases them) so that a
      // project with 8 instruments and 8 effects has the whole budget for its
      // export; Play prepares them again.
      await this.releaseNativeInstruments();
      const runPass = async (passIndex: number, pass: NativeVst3OfflineEffectPass, label: string): Promise<void> => {
        const stream = pass.stream!;
        const base = 12 + (83 * passIndex) / passCount;
        const span = 83 / passCount;
        const prefix = passCount > 1 ? `Pass ${passIndex + 1}/${passCount} — ` : '';
        stream.onWindow = (renderedFrames, totalFrames) => {
          const rate = request.sampleRate ?? this.liveCtx?.sampleRate ?? this.ctx?.sampleRate ?? 44100;
          const fraction = totalFrames > 0 ? Math.min(1, renderedFrames / totalFrames) : 1;
          request.onProgress?.(Math.round(base + span * (0.25 + 0.75 * fraction)),
            `${prefix}${label} ${formatClock(renderedFrames / rate)} of ${formatClock(totalFrames / rate)}…`);
        };
        await this.renderTimelineOffline(
          request.channels, request.clips, request.mixerTracks, request.bpm, request.totalBars,
          request.sampleRate, includeMixerFx, renderScope,
          (progress, status) => {
            if (progress >= 85) return;
            request.onProgress?.(Math.round(base + span * 0.25 * Math.max(0, Math.min(1, (progress - 15) / 55))), `${prefix}${status}`);
          },
          request.patternLengthSteps, request.playlistTracks, request.minimumDurationSeconds,
          request.patterns, outputStage, pass,
        );
        windows += stream.windows;
        nativeInstruments = Math.max(nativeInstruments, stream.nativeInstruments);
        if (stream.scheduling) {
          for (const key of Object.keys(scheduling) as Array<keyof StreamedSchedulingStats>) {
            scheduling[key] = Math.max(scheduling[key], stream.scheduling[key]);
          }
        }
        if (stream.pcmSources) {
          pcmSources.started += stream.pcmSources.started;
          pcmSources.released += stream.pcmSources.released;
        }
      };
      const overridesForPass = () => new Map<string, OfflineStreamOverride>(
        [...scratches].map(([key, entry]) => [key, { trackId: entry.trackId, scratch: entry.scratch }]));

      for (let level = 1; level <= levelCount; level += 1) {
        throwIfStreamedExportCancelled(signal);
        const captures = new Map<string, OfflineStreamCapture>();
        try {
          for (const item of plan) {
            if (item.level !== level) continue;
            const key = mixerFxRuntimeKey(item.trackId, item.slotId);
            const { slot } = slotByKey.get(key)!;
            captures.set(key, {
              trackId: item.trackId, slotId: item.slotId, name: slot.name, effect: slot.vst3Effect!,
              scratch: await target.createScratch(`vst3-effect-${item.trackId}-${item.slotId}`),
            });
          }
          const names = [...captures.values()].map(capture => capture.name);
          await runPass(level - 1, {
            overrides: new Map(), captureChannelStart: 2, preserveAlignment: true,
            stream: { signal, captures, overrides: overridesForPass(), totalFrames: 0, windows: 0, nativeInstruments: 0 },
          }, `processing ${names.length === 1 ? names[0] : `${names.length} native effects`}`);
        } catch (error) {
          await Promise.allSettled([...captures.values()].map(capture => capture.scratch.release()));
          throw error;
        }
        for (const [key, capture] of captures) scratches.set(key, { trackId: capture.trackId, scratch: capture.scratch });
        // Within one track only the deepest processed insert is ever heard
        // again: it replaces everything in front of it in every later pass.
        for (const track of orderedTracks) {
          const processed = enabledNativeSlots(track).map(slot => mixerFxRuntimeKey(track.id, slot.id)).filter(key => scratches.has(key));
          for (const key of processed.slice(0, -1)) await releaseScratch(key);
        }
      }

      throwIfStreamedExportCancelled(signal);
      const finalStream: OfflineStreamPass = {
        signal, captures: new Map(), overrides: overridesForPass(), master: { write: pcm => target.write(pcm) },
        totalFrames: 0, windows: 0, nativeInstruments: 0,
      };
      await runPass(levelCount, { overrides: new Map(), captureChannelStart: 2, preserveAlignment: false, stream: finalStream },
        levelCount > 0 ? 'rendering the master' : 'rendering');
      if (finalStream.contentFrames === undefined) throw new Error('Streamed export finished without a master frame count.');
      const sampleRate = request.sampleRate ?? this.ctx?.sampleRate ?? 44100;
      request.onProgress?.(96, 'Offline render complete. Finalizing WAV...');
      return {
        frames: finalStream.contentFrames,
        sampleRate,
        passes: passCount,
        windows,
        nativeInstruments,
        nativeEffects: slotByKey.size,
        scheduling,
        pcmSources,
      };
    } catch (error) {
      if (error instanceof Error && /VST3 session limit/i.test(error.message)) {
        throw new Error('The VST3 host has no free session for this export: it serves 16 at a time, including an open plugin editor. Close the plugin editor window and export again. Export stopped; no file was written.', { cause: error });
      }
      throw error;
    } finally {
      await Promise.allSettled([...scratches.keys()].map(key => releaseScratch(key)));
      this.nativeFxOfflineBatchHeld = false;
      // Playback stays stopped: the live native sessions were released for the
      // export and Play prepares them again through the normal path.
    }
  }

  // High-Grade Offline Audio Renderer (WAV, MP3, MIDI, Stems)
  public async renderProjectToWav(
    channels: Channel[],
    clips: PlaylistClip[],
    bpm: number,
    totalBars: number,
    bitDepth: 16 | 24 | 32 = 24,
    mixerTracks?: MixerTrack[],
    includeMixerFx: boolean = false,
    playlistTracks?: PlaylistTrack[],
    patterns?: Pattern[]
  ): Promise<Blob> {
    const renderedBuffer = await this.renderTimelineOffline(
      channels,
      clips,
      mixerTracks ?? [],
      bpm,
      totalBars,
      undefined,
      includeMixerFx,
      'song',
      undefined,
      undefined,
      playlistTracks,
      undefined,
      patterns
    );
    return this.audioBufferToWav(renderedBuffer, bitDepth);
  }

  // Multi-Track Offline Stem Exporter: Renders individual isolated tracks with real DSP & FX
  public async renderProjectStems(
    channels: Channel[],
    clips: PlaylistClip[],
    mixerTracksOrBpm: MixerTrack[] | number,
    bpmOrTotalBars?: number,
    totalBarsOrBitDepth?: number | (16 | 24 | 32),
    bitDepthParam?: 16 | 24 | 32,
    renderScope: OfflineRenderScope = 'song',
    patternLengthSteps?: number,
    playlistTracks?: PlaylistTrack[],
    includeMixerFx: boolean = false,
    patterns?: Pattern[]
  ): Promise<{ stems: Record<string, Blob>; master: Blob }> {
    let mixerTracks: MixerTrack[] = [];
    let bpm = 120;
    let totalBars = 4;
    let bitDepth: 16 | 24 | 32 = 24;

    if (Array.isArray(mixerTracksOrBpm)) {
      mixerTracks = mixerTracksOrBpm;
      bpm = Number(bpmOrTotalBars) || 120;
      totalBars = Number(totalBarsOrBitDepth) || 4;
      bitDepth = bitDepthParam ?? 24;
    } else {
      bpm = Number(mixerTracksOrBpm) || 120;
      totalBars = Number(bpmOrTotalBars) || 4;
      bitDepth = (totalBarsOrBitDepth as (16 | 24 | 32)) ?? 24;
      mixerTracks = [];
    }

    // Phase 10A: stems must honour playlist lane mutes exactly like the master
    // mix and the live scheduler — a muted lane is dropped before the stem
    // pipeline runs its per-clip filters, so a missing audio buffer on a
    // silenced lane never aborts the export.
    const stemLaneMutes = this.derivePlaylistLaneMutes(playlistTracks);

    // 1. Render Full Master Mix using verified offline timeline renderer
    const masterBuffer = await this.renderTimelineOffline(
      channels,
      clips,
      mixerTracks,
      bpm,
      totalBars,
      undefined,
      includeMixerFx,
      renderScope,
      undefined,
      patternLengthSteps,
      playlistTracks,
      undefined,
      patterns
    );
    const master = this.audioBufferToWav(masterBuffer, bitDepth);

    const stems: Record<string, Blob> = {};

    // 2. Render each channel stem
    for (const channel of channels) {
      const channelAudible = isRackChannelAudible(channel, channels);
      const effectiveChannel: Channel = channelAudible ? channel : { ...channel, mute: true };
      const channelClips = clips.filter(clip => {
        if (clip.mute) return false;
        if (this.isClipPlaylistLaneMuted(clip, stemLaneMutes)) return false;
        if (this.isClipTakeInactive(clip)) return false;
        if (clip.type === 'pattern') {
          return resolvePlaylistClipChannels(patterns, clip, channels).some(c => c.id === channel.id);
        }
        if (clip.type === 'audio') {
          return clip.channelId === channel.id;
        }
        if (clip.type === 'automation') {
          const target = clip.automationTarget;
          if (!target) return false;
          return (
            String(target.targetId) === String(channel.id) ||
            this.automationClipTargetsMixerTrack(clip, channel.mixerTrackId)
          );
        }
        return false;
      });

      // Phase 88: a channel can feed a bus that owns the aux send. Strip sends
      // from the entire render snapshot so no downstream bus can leak wet audio
      // into a nominally dry channel stem.
      const dryMixerTracks = buildDryStemMixerTracks(mixerTracks);
      const stemBuffer = await this.renderTimelineOffline(
        [effectiveChannel],
        channelClips,
        dryMixerTracks,
        bpm,
        totalBars,
        undefined,
        includeMixerFx,
        renderScope,
        undefined,
        patternLengthSteps,
        playlistTracks,
        undefined,
        patterns
      );

      const cleanName = (channel.name || `Channel_${channel.id}`).replace(/[^a-zA-Z0-9_-]/g, '_');
      stems[`${channel.id}_${cleanName}.wav`] = this.audioBufferToWav(stemBuffer, bitDepth);
    }

    // Phase 88: render wet stems for each aux return (isAux or targeted by any auxSend)
    {
      const auxiliaryTrackIds = new Set<number>();
      for (const t of mixerTracks) {
        if ((t as unknown as { isAux?: unknown }).isAux === true) auxiliaryTrackIds.add(t.id);
        for (const s of t.auxSends ?? []) auxiliaryTrackIds.add(s.targetId);
      }
      const auxReturns = mixerTracks.filter(t => auxiliaryTrackIds.has(t.id));
      const DUMMY_SILENT_ID = 9999;
      const dummyExists = mixerTracks.some(t => t.id === DUMMY_SILENT_ID);
      for (const ret of auxReturns) {
        // Keep direct senders distinct (their outputs are diverted to silence),
        // but include every upstream track routed into those senders when selecting
        // channels for the wet render (e.g. instrument -> subgroup -> reverb).
        const sourceMixerIds = getDirectAuxSendSourceIds(mixerTracks, ret.id);
        if (sourceMixerIds.size === 0) continue;
        const wetSourceMixerIds = getUpstreamMixerTrackIds(mixerTracks, sourceMixerIds);
        const sourceChannelIds = new Set(channels.filter(c => wetSourceMixerIds.has(c.mixerTrackId)).map(c => c.id));
        if (sourceChannelIds.size === 0) continue;
        const wetChannels = channels.filter(c => sourceChannelIds.has(c.id)).map(c => {
          const audible = isRackChannelAudible(c, channels);
          return audible ? c : { ...c, mute: true } as typeof c;
        });
        const wetClips = clips.filter(clip => {
          if (clip.mute) return false;
          if (this.isClipPlaylistLaneMuted(clip, stemLaneMutes)) return false;
          if (this.isClipTakeInactive(clip)) return false;
          if (clip.type === 'pattern') {
            return resolvePlaylistClipChannels(patterns, clip, channels).some(c => sourceChannelIds.has(c.id));
          }
          if (clip.type === 'audio') {
            return !!clip.channelId && sourceChannelIds.has(clip.channelId);
          }
          if (clip.type === 'automation' && clip.automationTarget) {
            const tgt = clip.automationTarget as unknown as { targetId: unknown };
            // include automation that targets source tracks or the return itself
            const tid = Number(tgt.targetId);
            if (wetSourceMixerIds.has(tid) || tid === ret.id) return true;
            if (sourceChannelIds.has(String(tgt.targetId))) return true;
            // also fx_param composite
            if (typeof tgt.targetId === 'string' && (tgt.targetId as string).includes('/')) {
              const part = Number((tgt.targetId as string).split('/')[0]);
              if (wetSourceMixerIds.has(part) || part === ret.id) return true;
            }
            return false;
          }
          return false;
        });
        if (wetChannels.length === 0 && wetClips.length === 0) continue;
        // Build wet mixer graph: source direct goes to dummy silent, aux -> return -> master
        // Isolate this return: remove sends to every other return, including
        // sends owned by upstream buses, while preserving this return's path.
        const wetMixerTracks: typeof mixerTracks = buildWetStemMixerTracks(
          mixerTracks,
          sourceMixerIds,
          ret.id,
          DUMMY_SILENT_ID
        );
        if (!dummyExists && !wetMixerTracks.some(t => t.id === DUMMY_SILENT_ID)) {
          wetMixerTracks.push({
            id: DUMMY_SILENT_ID,
            name: 'Silent Dummy',
            color: '#000000',
            volume: 0,
            pan: 0,
            mute: false,
            solo: false,
            peakL: 0,
            peakR: 0,
            fxSlots: [],
            routingTargetId: 0,
          } as unknown as typeof mixerTracks[0]);
        }
        try {
          const wetBuffer = await this.renderTimelineOffline(
            wetChannels,
            wetClips,
            wetMixerTracks,
            bpm,
            totalBars,
            undefined,
            includeMixerFx,
            renderScope,
            undefined,
            patternLengthSteps,
            playlistTracks,
            undefined,
            patterns
          );
          const cleanRetName = (ret.name || `Return_${ret.id}`).replace(/[^a-zA-Z0-9_-]/g, '_');
          stems[`return_${ret.id}_${cleanRetName}.wav`] = this.audioBufferToWav(wetBuffer, bitDepth);
        } catch (e) {
          console.warn('[AudioEngine] Wet return stem render failed', { returnId: ret.id, error: String(e) });
        }
      }
    }

    // 3. Render unassociated audio clips (recordings / samples not assigned to a channel)
    // Group them by playlist trackIndex
    const channelIds = new Set(channels.map(c => c.id));
    const unassociatedAudioClips = clips.filter(
      clip =>
        clip.type === 'audio' &&
        !clip.mute &&
        !this.isClipPlaylistLaneMuted(clip, stemLaneMutes) &&
        !this.isClipTakeInactive(clip) &&
        (!clip.channelId || !channelIds.has(clip.channelId))
    );

    const clipsByTrack = new Map<number, PlaylistClip[]>();
    for (const clip of unassociatedAudioClips) {
      const trackIdx = Number.isFinite(clip.trackIndex) ? Math.floor(clip.trackIndex) : 0;
      const list = clipsByTrack.get(trackIdx) || [];
      list.push(clip);
      clipsByTrack.set(trackIdx, list);
    }

    for (const [trackIdx, trackClips] of clipsByTrack.entries()) {
      const mixerTrackId = Math.max(1, trackIdx + 1);
      const trackAutomationClips = clips.filter(clip => {
        if (clip.mute || clip.type !== 'automation' || !clip.automationTarget) return false;
        if (this.isClipPlaylistLaneMuted(clip, stemLaneMutes)) return false;
        if (this.isClipTakeInactive(clip)) return false;
        return this.automationClipTargetsMixerTrack(clip, mixerTrackId);
      });

      const stemBuffer = await this.renderTimelineOffline(
        [],
        [...trackClips, ...trackAutomationClips],
        mixerTracks,
        bpm,
        totalBars,
        undefined,
        includeMixerFx,
        renderScope,
        undefined,
        patternLengthSteps,
        playlistTracks,
        undefined,
        patterns
      );

      const trackNum = trackIdx + 1;
      const trackClipNames = trackClips.map(c => c.name || c.audioName).filter(Boolean);
      const firstClipName = trackClipNames[0] || `Audio_Track_${trackNum}`;
      const cleanName = firstClipName.replace(/[^a-zA-Z0-9_-]/g, '_');
      stems[`track_${trackNum}_${cleanName}.wav`] = this.audioBufferToWav(stemBuffer, bitDepth);
    }

    return { stems, master };
  }

  // AudioBuffer to Lossless WAV encoder with IEEE Float or PCM Header
  private audioBufferToWav(buffer: AudioBuffer, bitDepth: 16 | 24 | 32): Blob {
    return audioBufferToWav(buffer, bitDepth);
  }

  // --- Transport & Sequencer Loop ---
  private bpm: number = 128;
  /**
   * Phase 1F — the resolved project meter. It owns the runtime BAR SIZE:
   * steps per bar, seconds per bar, bar boundaries for transport/scheduler,
   * playlist clip scheduling, offline render, bounce and fades. It never
   * rewrites absolute step quantities (`Pattern.lengthSteps`, `offsetSteps`).
   * Defaults to the legacy 4/4 grid; App publishes the project value with
   * `setTimeSignature`, and unsupported/missing metadata resolves to [4,4].
   * Content EXTENT stays owned by the Phase 1E resolver, which receives this
   * meter only as its bar-rounding unit.
   */
  private meter: TimeSignature = LEGACY_TIME_SIGNATURE;
  /**
   * Project swing as the project document stores it: a 0..0.5 fraction where
   * 0.5 is the Channel Rack's "100 %". It is never converted to a 0..100 scale —
   * `swingOffsetSecondsForStep` owns the conversion so the live scheduler and
   * the offline renderer cannot disagree about the unit.
   */
  private swing: number = 0;
  private metronome: boolean = false;
  /** Phase 1J: 7/8 accent grouping and the cached pulse layout it produces. */
  private sevenEightGrouping: SevenEightGrouping = DEFAULT_SEVEN_EIGHT_GROUPING;
  private metronomePulseLayout: MeterPulseLayout | null = null;
  /** Phase 1J: clicks scheduled ahead of the audio clock, cancelled on stop/seek/pause. */
  private activeMetronomeClicks: Set<OscillatorNode> = new Set();
  /**
   * Phase 1K — recording count-in.
   *
   * `countInBars` is the persisted project setting (0 = Off, 1, 2). The
   * scheduler owns its click oscillators in its own handle list (NOT in
   * `activeMetronomeClicks`): count-in clicks are an explicit recording
   * affordance and must keep sounding even when the metronome toggle is off,
   * while stop/pause/seek cancel them through `cancelRecordingCountIn()`.
   */
  private countInBars: CountInBars = 0;
  private countInScheduler: CountInScheduler | null = null;
  /** Rejects a count-in that is waiting for a suspended AudioContext to resume. */
  private pendingCountInStart: { reject: (error: Error) => void } | null = null;
  /**
   * Phase 1L — punch-in / punch-out recording.
   *
   * `punchRecording` is the persisted project setting (`meta.punchRecording`,
   * bar/beat anchored). The capture window owns only the punch-out stop moment;
   * capture itself stays in the one `RecordingEngine` path and the pre-roll
   * stays in the one `CountInScheduler`.
   */
  private punchRecording: PunchRecordingSettings = DEFAULT_PUNCH_RECORDING;
  private punchWindow: PunchCaptureWindow | null = null;
  private activePunchTake: { plan: PunchCapturePlan; phase: 'pre-roll' | 'capture' } | null = null;
  /** Invalidates an async context-resume step if the pending punch is cancelled. */
  private punchStartToken = 0;
  private pendingPunchStart: { reject: (error: Error) => void } | null = null;
  private isPlaying: boolean = false;
  private timerId: ReturnType<typeof setTimeout> | null = null;
  private currentStep: number = 0;
  private currentBar: number = 1;
  private stepCallback: ((step: number, bar: number) => void) | null = null;
  private transportStateCallback: ((state: Readonly<TransportState>) => void) | null = null;
  private songEndCallback: ((position: SongEndPosition) => void) | null = null;
  private activeChannels: Channel[] = [];
  private activeClips: PlaylistClip[] = [];
  private activeMixerTracks: MixerTrack[] = [];
  /**
   * Phase 15 — sample-accurate automation. Owns the AudioParam event timeline for
   * every scheduler-backed automation target of the current take (see
   * `automation/AutomationScheduler.ts` for the full architecture). A new take, a
   * project replacement or a full graph teardown resets it, so no event from a
   * previous timeline can survive into the next one.
   */
  private automationScheduler = new AutomationScheduler();
  /** Automation target keys already bound for the current graph + clip set. */
  private scheduledAutomationBindingKeys = new Set<string>();
  /** Last project-owned values supplied to the active playback take. */
  private playbackProjectChannels: Channel[] = [];
  private playbackProjectMixerTracks: MixerTrack[] = [];
  private activePlayMode: 'pat' | 'song' = 'pat';
  private activePatternId?: string;
  /** Declared `Pattern.lengthSteps` of the pattern the active take is looping. */
  private activePatternLengthSteps?: number;
  /**
   * Patterns of the active take (an isolated clone). Song Mode resolves each
   * pattern clip's content through them; empty for callers without a pattern
   * model, in which case every pattern clip plays its channel's live content.
   */
  private activePatterns: Pattern[] = [];
  private playbackPlaylistTracks: PlaylistTrack[] = [];

  public setBpm(bpm: number) {
    if (this.shouldBlockLiveMutation()) return;
    const previousBpm = this.bpm;
    this.bpm = Math.max(20, Math.min(300, bpm));
    if (this.transport) {
      this.transport.setBpm(this.bpm);
    }
    // Phase 10H: a frozen render is tied to the tempo it was rendered at.
    if (previousBpm !== this.bpm) this.refreshChannelFreezesIfPlaying();
    if (this.isPlaying && !this.isOfflineRendering && previousBpm !== this.bpm) {
      this.midiOutputScheduler.handleTempoChange(previousBpm, this.bpm);
      // Phase 15: automation events were queued against the old step duration.
      // Cancel them and re-anchor on the current transport boundary so a live
      // tempo change re-times the remaining curve instead of leaving ramps at
      // wall-clock instants the new tempo no longer maps to.
      if (this.transport) {
        this.reconcileAutomationAtTransportBoundary();
      } else {
        const positionSeconds = 0;
        this.cancelScheduledAutomation();
        if (positionSeconds > 0) this.rebaseSampleAccurateAutomation(positionSeconds);
      }
    }
    // Phase 1K: a tempo change re-times the remaining count-in clicks in
    // place — the musical capture position is unchanged, only its wall-clock
    // moment moves. Stale scheduled clicks are stopped inside the scheduler.
    this.countInScheduler?.retime(this.bpm);
    // Phase 1L: the same rule for an armed punch take — the punched length is
    // musical, so the remaining beats are re-measured at the new tempo instead
    // of the take being cut short (or over-run) by the change.
    this.punchWindow?.retime(this.bpm);
  }

  /**
   * Phase 1F/1I — publish the project's time signature to the runtime.
   *
   * The value goes through the single meter resolution authority, so missing
   * or unsupported metadata keeps the legacy 4/4 grid and a supported meter
   * (3/4, mechanical 6/8, or 7/8) becomes the truthful bar size for playback,
   * scheduling, offline render and bounce. The running transport remaps its
   * bar grid in place; the next take also receives the meter in `play()`.
   */
  public setTimeSignature(meter: TimeSignature | readonly [number, number] | undefined) {
    if (this.shouldBlockLiveMutation()) return;
    const resolved = resolveProjectTimeSignature({ timeSignature: meter });
    if (resolved[0] === this.meter[0] && resolved[1] === this.meter[1]) return;
    this.meter = resolved;
    if (this.transport) {
      this.transport.setTimeSignature(resolved);
    }
    this.syncTransportSongLoop();
    // Phase 1L: punch positions are bar-anchored, so a meter change moves the
    // moment the user chose. A punch take planned under the old meter would
    // capture the wrong bars, so it is aborted (and the UI says so) rather than
    // silently re-targeted. This runs before the count-in restart below, which
    // then finds nothing to restart.
    this.cancelPunchRecording();
    // Phase 1K: "N bars" of count-in no longer describes the same musical
    // length after a meter change, so the count-in restarts under the new
    // bar grid from the change point (its waiting promise survives).
    this.countInScheduler?.restart(this.getMetronomePulseLayout());
    // Phase 10H: a frozen render is tied to the bar grid it was rendered on.
    this.refreshChannelFreezesIfPlaying();
  }

  /** The meter the runtime currently plays with (always a resolved value). */
  public getTimeSignature(): TimeSignature {
    return this.meter;
  }

  /** Runtime bar size in sixteenth-note steps under the resolved meter. */
  private get currentStepsPerBar(): number {
    return stepsPerBar(this.meter);
  }

  /** Runtime bar duration in seconds under the resolved meter at `bpm`. */
  private secondsPerBarAt(bpm: number): number {
    return beatsToSeconds(beatsPerBar(this.meter), bpm);
  }

  /**
   * Phase 16B Stage 1 — Song-mode playlist cycle/loop range stored in 0-based
   * float bars (`ProjectMetadata.playlistLoop`), quantized onto integer
   * transport steps under the active meter (`[startStep, endStep)`).
   */
  private playlistLoop: PlaylistLoopSettings | undefined = undefined;

  public setPlaylistLoop(settings: ProjectMetadata['playlistLoop'] | undefined): void {
    if (this.shouldBlockLiveMutation()) return;
    this.playlistLoop = normalizePlaylistLoopForPersistence(settings);
    this.syncTransportSongLoop();
  }

  public getPlaylistLoop(): PlaylistLoopSettings | undefined {
    return this.playlistLoop;
  }

  private resolveSongLoopStepRange(): SongLoopStepRange | null {
    return resolveSongLoopStepRange(this.playlistLoop, this.meter);
  }

  private syncTransportSongLoop(): void {
    const previousRange = this.transport?.getSongLoop?.() ?? null;
    const nextRange = this.resolveSongLoopStepRange();
    this.transport?.setSongLoop?.(nextRange);
    const rangeChanged =
      previousRange?.startStep !== nextRange?.startStep ||
      previousRange?.endStep !== nextRange?.endStep;
    if (this.isPlaying && !this.isOfflineRendering && this.activePlayMode === 'song' && rangeChanged) {
      this.reconcileAutomationAtTransportBoundary();
    }
  }

  /**
   * Accepts `ProjectMetadata.swing` (the 0..0.5 project fraction) unchanged.
   *
   * The transport does not need to be rebuilt: both scheduler offsets read this
   * value every step, so a swing edit is audible on the next step.
   */
  public setSwing(swing: number) {
    if (this.shouldBlockLiveMutation()) return;
    const previousSwing = this.swing;
    this.swing = clampProjectSwing(swing);
    if (previousSwing !== this.swing) this.refreshChannelFreezesIfPlaying();
  }

  public setMetronome(enabled: boolean) {
    if (this.shouldBlockLiveMutation()) return;
    this.metronome = enabled;
    // Turning the click off must also silence clicks already scheduled inside
    // the transport look-ahead window.
    if (!enabled) this.cancelScheduledMetronomeClicks();
  }

  /**
   * Phase 1J — the 7/8 accent grouping (`ProjectMetadata.sevenEightGrouping`).
   * Unknown values resolve to the 2+2+3 default. Takes effect from the next
   * scheduled step; the grouping is ignored in 4/4, 3/4 and 6/8.
   */
  public setSevenEightGrouping(grouping: SevenEightGrouping | string | undefined) {
    if (this.shouldBlockLiveMutation()) return;
    const resolved = isSevenEightGrouping(grouping) ? grouping : DEFAULT_SEVEN_EIGHT_GROUPING;
    if (resolved === this.sevenEightGrouping) return;
    this.sevenEightGrouping = resolved;
    this.metronomePulseLayout = null;
    // Phase 1K: the accent grouping is part of the count-in's click pattern.
    // Same meter → pending clicks keep their times and only their accents
    // update (the capture offset never moves with an accent grouping).
    this.countInScheduler?.regroup(this.getMetronomePulseLayout());
  }

  public getSevenEightGrouping(): SevenEightGrouping {
    return this.sevenEightGrouping;
  }

  /** Phase 1J — the pulse layout the metronome clicks for the resolved meter. */
  public getMetronomePulseLayout(): MeterPulseLayout {
    const cached = this.metronomePulseLayout;
    if (cached && cached.meter[0] === this.meter[0] && cached.meter[1] === this.meter[1]) return cached;
    const layout = resolveMeterPulseLayout(this.meter, this.sevenEightGrouping);
    this.metronomePulseLayout = layout;
    return layout;
  }

  /** Stops (or pre-empts) every click that has been scheduled but not finished. */
  private cancelScheduledMetronomeClicks(): void {
    if (this.activeMetronomeClicks.size === 0) return;
    const now = this.ctx?.currentTime ?? 0;
    for (const osc of Array.from(this.activeMetronomeClicks)) {
      // stop(now) before the scheduled start means the click never sounds.
      try { osc.stop(now); } catch (_) { /* already stopped */ }
      try { osc.disconnect(); } catch (_) { /* already disconnected */ }
    }
    this.activeMetronomeClicks.clear();
  }

  // --- Phase 1K: recording count-in / pre-roll -----------------------------

  /**
   * Phase 1K — the recording count-in length in bars: 0 (Off), 1 or 2.
   * Unknown values resolve to Off (see `resolveCountInBars`).
   */
  public setCountInBars(bars: CountInBars | number | undefined): void {
    if (this.shouldBlockLiveMutation()) return;
    this.countInBars = resolveCountInBars({ countInBars: bars });
  }

  public getCountInBars(): CountInBars {
    return this.countInBars;
  }

  /** True while a count-in is counting down to its capture moment. */
  public isCountInRunning(): boolean {
    return this.pendingCountInStart !== null || (this.countInScheduler?.isRunning ?? false);
  }

  /**
   * Phase 1K — runs the recording count-in and resolves exactly when capture
   * must begin.
   *
   * The count-in clicks `bars` full bars of the ACTIVE meter's pulse layout
   * (project tempo, time signature and 7/8 accent grouping) starting from the
   * next bar line of the transport grid. The resolved `captureBar` /
   * `clipStartBar` describe the musical position capture begins on, so the
   * recorded take can be placed at exactly that bar.
   *
   * With `bars = 0` (or the project setting Off) this resolves at the current
   * position and schedules no clicks — the pre-Phase-1K immediate start.
   *
   * Lifecycle guarantees:
   *   - a second call while a count-in is running THROWS instead of scheduling
   *     a duplicate click set;
   *   - `stop()`, `pause()`, `seek()` and `cancelRecordingCountIn()` reject the
   *     waiting promise with `CountInCancelledError` and silence every pending
   *     click (no stale timers, no late clicks, no capture offset);
   *   - a tempo change re-times the remaining clicks in place; a meter or
   *     grouping change restarts the count-in under the new layout. Either
   *     way the promise still resolves one full count-in after the audible
   *     clicks, so `captureBar` is correct when capture begins.
   *   - count-in clicks are pure audio events: no note, step or pattern data
   *     is written. The caller prepares its PCM capture first, then uses the
   *     resolved audio-clock boundary so count-in clicks stay out of the take.
   */
  public beginRecordingCountIn(bars?: CountInBars | number): Promise<RecordingCountInResult> {
    if (this.shouldBlockLiveMutation()) {
      return Promise.reject(new Error('Recording is unavailable while an offline render is running'));
    }
    const resolvedBars = resolveCountInBars({ countInBars: bars ?? this.countInBars });
    if (!this.ctx) this.init();
    const ctx = this.ctx;
    if (!ctx) return Promise.reject(new Error('Audio context unavailable for the recording count-in'));
    if (this.countInScheduler?.isRunning || this.pendingCountInStart) {
      throw new Error('A recording count-in is already running');
    }

    const schedule = (): Promise<RecordingCountInResult> => {
      if (ctx.state !== 'running') {
        throw new Error('The audio context is not running; the recording count-in cannot establish a capture boundary.');
      }
      const plan = planCountInCapturePosition(this.transportPositionBeats(), this.meter, resolvedBars);
      const scheduler = this.ensureCountInScheduler();
      // Throws synchronously when a count-in already runs — a double-pressed
      // Record button must never schedule a second click set.
      const started = scheduler.start({
        bars: resolvedBars,
        layout: this.getMetronomePulseLayout(),
        bpm: this.bpm,
        startBeat: plan.startBeat,
      });
      return started.then(result => {
        // Bar numbers are derived at resolve time so a restart (meter change)
        // during the count-in reports the capture position that actually
        // happened, not the one planned before the change.
        const barsInfo = captureBarNumbers(result.captureBeat, result.schedule.layout.meter);
        return {
          ...result,
          bars: resolvedBars,
          captureBar: barsInfo.captureBar,
          clipStartBar: barsInfo.clipStartBar,
        };
      });
    };

    if (ctx.state === 'running') return schedule();
    // Resume is awaited: a count-in timer driven by currentTime must never be
    // armed against a suspended audio clock and then mistaken for a real boundary.
    // Keep a cancellable reservation during this async step so Stop/Seek/Close
    // cannot let a late resume start a count-in after the user already cancelled.
    let rejectCancellation!: (error: Error) => void;
    const cancelled = new Promise<never>((_resolve, reject) => { rejectCancellation = reject; });
    const pending = { reject: rejectCancellation };
    this.pendingCountInStart = pending;
    let resuming: Promise<void>;
    try {
      resuming = ctx.resume();
    } catch (error) {
      if (this.pendingCountInStart === pending) this.pendingCountInStart = null;
      throw error;
    }
    return Promise.race([resuming, cancelled]).then(() => {
      if (this.pendingCountInStart !== pending) throw new CountInCancelledError();
      this.pendingCountInStart = null;
      return schedule();
    }, error => {
      if (this.pendingCountInStart === pending) this.pendingCountInStart = null;
      throw error;
    });
  }

  /**
   * Phase 1K — aborts an active count-in: pending clicks are silenced and the
   * waiting recorder promise rejects with `CountInCancelledError` (no take).
   */
  public cancelRecordingCountIn(): void {
    const pending = this.pendingCountInStart;
    if (pending) {
      this.pendingCountInStart = null;
      pending.reject(new CountInCancelledError());
    }
    this.countInScheduler?.cancel();
  }

  private ensureCountInScheduler(): CountInScheduler {
    if (this.countInScheduler) return this.countInScheduler;
    const scheduleTimer = (fn: () => void, delayMs: number): unknown =>
      typeof window !== 'undefined' ? window.setTimeout(fn, delayMs) : setTimeout(fn, delayMs);
    const clearTimer = (handle: unknown): void => {
      if (typeof window !== 'undefined') window.clearTimeout(handle as number);
      else clearTimeout(handle as ReturnType<typeof setTimeout>);
    };
    this.countInScheduler = new CountInScheduler({
      now: () => this.ctx?.currentTime ?? 0,
      scheduleClick: (time, level) => {
        const context = this.ctx;
        if (!context) throw new Error('Audio context unavailable for the count-in click');
        return scheduleMetronomeClick(context, this.masterGain || context.destination, time, level);
      },
      setTimer: scheduleTimer,
      clearTimer,
    });
    return this.countInScheduler;
  }

  // --- Phase 1L: punch-in / punch-out recording ----------------------------

  /**
   * Phase 1L — the persisted punch setting, published like the count-in.
   * Missing or malformed values resolve to the disabled default, so a project
   * saved before Phase 1L keeps recording ordinary takes.
   */
  public setPunchRecording(settings: unknown): void {
    if (this.shouldBlockLiveMutation()) return;
    this.punchRecording = resolvePunchRecording({ punchRecording: settings });
  }

  public getPunchRecording(): PunchRecordingSettings {
    return this.punchRecording;
  }

  public isPunchRecordingEnabled(): boolean {
    return this.punchRecording.enabled;
  }

  /** True while a punch take is counting in or capturing. */
  public isPunchTakeActive(): boolean {
    return this.activePunchTake !== null;
  }

  /** The punch window currently being captured, or null. */
  public getActivePunchPlan(): PunchCapturePlan | null {
    return this.activePunchTake?.plan ?? null;
  }

  /**
   * Phase 1L — plans a punch take without arming anything.
   *
   * The same pure policy the UI validates with (`src/music/punchRecording.ts`),
   * read against the engine's live tempo, meter and 7/8 grouping so the plan
   * the recorder arms is the plan the transport and the count-in will execute.
   * Throws `RangeError` for an invalid window instead of planning a take of the
   * wrong music.
   */
  public planPunchTake(options: { settings?: unknown; countInBars?: unknown; totalBars?: number } = {}): PunchCapturePlan {
    const settings = resolvePunchRecording({ punchRecording: options.settings ?? this.punchRecording });
    return planPunchCapture({
      settings,
      meter: this.meter,
      grouping: this.sevenEightGrouping,
      totalBars: Number.isFinite(options.totalBars) && (options.totalBars as number) > 0
        ? (options.totalBars as number)
        : 0,
      countInBars: options.countInBars ?? this.countInBars,
      bpm: this.bpm,
    });
  }

  /**
   * Phase 1L — arms one punch take: pre-roll first, capture second, punch-out
   * scheduled.
   *
   * The pre-roll is the existing Phase 1K count-in, planned BACKWARDS from the
   * punch-in (`startBeat = punchIn - countInBeats`), so the scheduler's capture
   * moment is exactly the punch-in. `RecordingEngine.start()` must only run
   * after the returned promise resolves — that is what keeps count-in clicks and
   * any other pre-roll audio out of the take. `punchOut` then resolves at the
   * punch-out moment, where the caller stops capture.
   *
   * Lifecycle guarantees:
   *   - a stale take is cancelled before a new one is armed, and a second
   *     `beginRecordingCountIn` while one runs still throws, so a double-pressed
   *     Record can never arm two recorders or two stop moments;
   *   - the playhead is moved to the pre-roll start, so the transport position
   *     and the take's musical position agree (this runs BEFORE anything is
   *     armed, because `seek()` cancels count-ins and punch takes);
   *   - `stop()`, `pause()`, `seek()` and `cancelPunchRecording()` abort both
   *     phases: pending count-in clicks are silenced, the stop moment is
   *     cleared and the waiting promise rejects (no take, no partial offset);
   *   - a tempo change re-times the remaining pre-roll and the remaining punch
   *     window in place, preserving both musical lengths;
   *   - a meter change aborts the take: `meta.punchRecording` is bar-anchored,
   *     so bar 9 beat 1 now means a different moment, and the capture position
   *     the user chose no longer exists. Cancelling is the only honest answer;
   *   - the arrangement running out aborts a take that has not started
   *     capturing; an armed capture window already ends at the project end.
   */
  public beginPunchRecording(options: { settings?: unknown; countInBars?: unknown; totalBars?: number } = {}): Promise<PunchRecordingSession> {
    if (this.shouldBlockLiveMutation()) {
      return Promise.reject(new Error('Recording is unavailable while an offline render is running'));
    }
    const settings = resolvePunchRecording({ punchRecording: options.settings ?? this.punchRecording });
    if (!settings.enabled) {
      return Promise.reject(new Error('Punch recording is off: enable it before starting a punch take'));
    }
    let plan: PunchCapturePlan;
    try {
      plan = planPunchCapture({
        settings,
        meter: this.meter,
        grouping: this.sevenEightGrouping,
        totalBars: Number.isFinite(options.totalBars) && (options.totalBars as number) > 0
          ? (options.totalBars as number)
          : 0,
        countInBars: options.countInBars ?? this.countInBars,
        bpm: this.bpm,
      });
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new Error('Invalid punch recording range'));
    }
    if (!this.ctx) this.init();
    const ctx = this.ctx;
    if (!ctx) return Promise.reject(new Error('Audio context unavailable for punch recording'));

    // Drop any stale take (and its count-in / stop moment) before reserving this
    // start. The reservation makes cancellation during an awaited context resume
    // observable even though no count-in timer exists yet.
    this.cancelPunchRecording();
    const take: { plan: PunchCapturePlan; phase: 'pre-roll' | 'capture' } = { plan, phase: 'pre-roll' };
    const startToken = ++this.punchStartToken;
    this.activePunchTake = take;

    const arm = (): Promise<PunchRecordingSession> => {
      if (this.punchStartToken !== startToken || this.activePunchTake !== take) throw new PunchCancelledError();
      if (ctx.state !== 'running') throw new Error('The audio context is not running; the punch capture boundary cannot be trusted.');
      // Park the playhead at the pre-roll start so the transport and the take
      // agree on position. Clear the reservation around seek because seek()'s
      // normal lifecycle cleanup would otherwise cancel the take being armed.
      if (plan.countInStartBeat > 1e-9 && this.transport) {
        this.activePunchTake = null;
        this.seek(beatsToSeconds(plan.countInStartBeat, this.bpm));
        if (this.punchStartToken !== startToken) throw new PunchCancelledError();
        this.activePunchTake = take;
      }

      const scheduler = this.ensureCountInScheduler();
      let started: Promise<CountInResult>;
      try {
        started = scheduler.start({
          bars: plan.countInBars,
          layout: this.getMetronomePulseLayout(),
          bpm: this.bpm,
          startBeat: plan.countInStartBeat,
        });
      } catch (error) {
        if (this.activePunchTake === take) this.activePunchTake = null;
        throw error;
      }
      // A count-in that never reaches capture (stop/seek/cancel) leaves no armed
      // take behind. This handler only clears bookkeeping; the caller's await on
      // the returned promise still sees the rejection.
      void started.catch(() => {
        if (this.activePunchTake === take) this.activePunchTake = null;
      });

      return started.then(result => {
        if (this.punchStartToken !== startToken || this.activePunchTake !== take) throw new PunchCancelledError();
        take.phase = 'capture';
        const punchOut = this.ensurePunchWindow().arm({
          captureTime: result.captureTime,
          durationBeats: plan.captureDurationBeats,
          bpm: this.bpm,
        });
        // A take that reached its punch-out — or was cancelled — is finished, so
        // the engine must stop reporting it as armed. `isPunchTakeActive()` is
        // what the transport lifecycle checks, and a stale "armed" flag would
        // make a later stop/seek cancel a take that no longer exists.
        void punchOut.then(
          () => { if (this.activePunchTake === take) this.activePunchTake = null; },
          () => { if (this.activePunchTake === take) this.activePunchTake = null; },
        );
        return { plan, captureTime: result.captureTime, punchOut };
      });
    };

    if (ctx.state === 'running') {
      try { return arm(); } catch (error) {
        if (this.activePunchTake === take) this.activePunchTake = null;
        return Promise.reject(error);
      }
    }
    let rejectCancellation!: (error: Error) => void;
    const cancelled = new Promise<never>((_resolve, reject) => { rejectCancellation = reject; });
    const pending = { reject: rejectCancellation };
    this.pendingPunchStart = pending;
    let resuming: Promise<void>;
    try {
      resuming = ctx.resume();
    } catch (error) {
      if (this.pendingPunchStart === pending) this.pendingPunchStart = null;
      if (this.activePunchTake === take) this.activePunchTake = null;
      return Promise.reject(error);
    }
    return Promise.race([resuming, cancelled]).then(() => {
      if (this.pendingPunchStart !== pending || this.punchStartToken !== startToken || this.activePunchTake !== take) {
        throw new PunchCancelledError();
      }
      this.pendingPunchStart = null;
      return arm();
    }).catch(error => {
      if (this.pendingPunchStart === pending) this.pendingPunchStart = null;
      if (this.activePunchTake === take) this.activePunchTake = null;
      throw error;
    });
  }

  /**
   * Phase 1L — aborts an armed punch take: pending pre-roll clicks are
   * silenced, the punch-out moment is cleared and every waiting promise
   * rejects. Idempotent, and a no-op for an ordinary (non-punch) count-in.
   */
  public cancelPunchRecording(): void {
    if (!this.activePunchTake && !this.pendingPunchStart) return;
    this.activePunchTake = null;
    this.punchStartToken++;
    const pending = this.pendingPunchStart;
    if (pending) {
      this.pendingPunchStart = null;
      pending.reject(new PunchCancelledError());
    }
    this.countInScheduler?.cancel();
    this.punchWindow?.cancel();
  }

  /**
   * The arrangement ran out before punch-in. Only a take that has not started
   * capturing is cancelled: an armed capture window already ends at the project
   * end, so cancelling it would discard a complete take.
   */
  private cancelPunchPreRoll(): void {
    if (this.activePunchTake?.phase !== 'pre-roll') return;
    this.cancelPunchRecording();
  }

  private ensurePunchWindow(): PunchCaptureWindow {
    if (this.punchWindow) return this.punchWindow;
    const scheduleTimer = (fn: () => void, delayMs: number): unknown =>
      typeof window !== 'undefined' ? window.setTimeout(fn, delayMs) : setTimeout(fn, delayMs);
    const clearTimer = (handle: unknown): void => {
      if (typeof window !== 'undefined') window.clearTimeout(handle as number);
      else clearTimeout(handle as ReturnType<typeof setTimeout>);
    };
    this.punchWindow = new PunchCaptureWindow({
      now: () => this.ctx?.currentTime ?? 0,
      setTimer: scheduleTimer,
      clearTimer,
    });
    return this.punchWindow;
  }

  /** Musical position of the transport in quarter beats (0 when never played). */
  private transportPositionBeats(): number {
    const state = this.transport?.getState();
    if (!state) return 0;
    return (state.positionSeconds * this.bpm) / 60;
  }

  /**
   * Phase 9B — installs the lookahead limiter for `processor`.
   *
   * The module load is asynchronous and touches no node; the graph splice happens
   * afterwards inside `withOfflineRenderOperation`, because an offline render
   * fences every live mutation until it is wrapped. If the processor was
   * replaced while the module loaded (a new context, or the render finished) the
   * result is dropped: a worklet node belongs to exactly one context.
   */
  private async prepareMasteringLimiter(processor: MasteringProcessor | null): Promise<void> {
    if (!processor) return;
    let ready = false;
    try {
      ready = await processor.loadLimiterModule();
    } catch {
      ready = false;
    }
    if (this.masteringProcessor !== processor) return;
    this.withOfflineRenderOperation(() => processor.installLimiter(ready));
  }

  /**
   * Measured limiter state for the mastering UI.
   *
   * `measured: false` until the audio thread has actually reported a gain, so
   * the panel can say "not measured" instead of printing a plausible 0 dB.
   */
  public getMasteringLimiterStatus(): MasteringLimiterStatus {
    const processor = this.masteringProcessor;
    if (!processor) {
      return {
        available: false,
        active: false,
        lookaheadMs: 0,
        latencySamples: 0,
        reductionDb: null,
        peakReductionDb: null,
        measured: false,
        oversample: 4,
        ceilingDb: this.masteringState.maximizerCeiling,
        fallbackReason: 'worklet-unavailable',
      };
    }
    return processor.getLimiterStatus();
  }

  /** Phase 89: keep the live and offline master processors synchronized with project state. */
  public setMasteringState(state: MasteringSuiteState): void {
    this.masteringState = normalizeMasteringSuiteState(state);
    if (!this.isOfflineRendering) this.masteringProcessor?.setState(this.masteringState);
  }

  /**
   * Phase 79: apply `ProjectMetadata.masterVolume` to the master bus gain.
   * This was previously a persisted-but-inert value (documented as such in
   * midiMappingRuntime). Wiring it here is a one-line setTargetAtTime — no
   * new DSP, just the same master-gain automation already uses — so it
   * satisfies "wire if trivial".
   */
  public setMasterVolume(linearGain: number) {
    if (this.shouldBlockLiveMutation()) return;
    const clamped = Math.max(0, Math.min(1.5, linearGain));
    if (!this.isOfflineRendering) {
      this.masterVolumeValue = clamped;
    }
    if (!this.ctx || !this.masterGain) return;
    this.masterGain.gain.setTargetAtTime(clamped, this.ctx.currentTime, 0.02);
  }

  public setStepCallback(cb: (step: number, bar: number) => void) {
    this.stepCallback = cb;
  }

  public setTransportStateCallback(cb: ((state: Readonly<TransportState>) => void) | null) {
    this.transportStateCallback = cb;
  }

  /**
   * Registers the natural Song-end notification. It fires synchronously from
   * `handleSongEnd` *before* any Song-end teardown (voice stops, playing
   * flip, transport-state emission), carrying the arrangement endpoint the
   * transport halted on. The engine owns no project state, so it only
   * reports the boundary; the callback's owner (App) decides what to close
   * out at that position — e.g. finalizing a MIDI take so a note held
   * through the end stops at the endpoint instead of spanning the halt (and
   * a later restart-from-top) with a backward-jumping clock. Pattern Mode
   * loops forever and never fires it; manual stop/pause/seek are App-driven
   * and do not fire it either.
   */
  public setSongEndCallback(cb: ((position: SongEndPosition) => void) | null) {
    this.songEndCallback = cb;
  }

  private notifySongEnd(position: SongEndPosition): void {
    const callback = this.songEndCallback;
    if (!callback) return;
    try {
      callback(position);
    } catch (error) {
      // A failing boundary handler must not abort the Song-end teardown.
      console.error('[Apex Studio] Song-end handler failed', error);
    }
  }

  /**
   * Creates an isolated copy of the project data a playback take runs on.
   * The scheduler mutates channel volume/pan/filter values while evaluating
   * automation, so playback must operate on clones: live automation must
   * never write through to ProjectState (history entries and saved projects
   * would otherwise capture transient playback values).
   */
  public createPlaybackSnapshot(
    channels: Channel[],
    clips: PlaylistClip[],
    mixerTracks: MixerTrack[]
  ): { channels: Channel[]; clips: PlaylistClip[]; mixerTracks: MixerTrack[] } {
    return {
      channels: structuredClone(channels),
      clips: structuredClone(clips),
      mixerTracks: structuredClone(mixerTracks)
    };
  }

  /**
   * Phase 81: true when an automation clip's target addresses `trackId`.
   *
   * Numeric-target forms (`mixer_vol`, `mixer_pan`, and the legacy `fx_mix`,
   * whose `targetId` is the mixer track id) compare directly, exactly as before
   * this phase. The Phase 81 `fx_param` form carries a composite
   * `"<trackId>/<slotId>"` id, so it is resolved through `fxParameterControl`
   * — without that, an offline stem render would silently drop the FX
   * automation that drives the insert it is rendering and diverge from the
   * live take.
   */
  private automationClipTargetsMixerTrack(clip: PlaylistClip, trackId: number): boolean {
    if (clip.type !== 'automation' || !clip.automationTarget) return false;
    const target = clip.automationTarget;
    if (target.type === 'fx_param') return fxTargetIdBelongsToTrack(target.targetId, trackId);
    return String(target.targetId) === String(trackId);
  }

  private getAutomationTargetKey(clip: PlaylistClip): string | null {
    if (clip.type !== 'automation' || !clip.automationTarget) return null;
    const target = clip.automationTarget;
    return `${target.type}:${String(target.targetId)}:${target.paramName ?? ''}:${target.type === 'vst3_param' ? JSON.stringify(target.native) : ''}`;
  }

  private isAutomationClipActiveAtCurrentPosition(clip: PlaylistClip): boolean {
    if (clip.type !== 'automation' || clip.mute || this.isPlaylistLaneMuted(clip) || !clip.automationTarget) return false;
    if (!Number.isFinite(clip.startBar) || !Number.isFinite(clip.lengthBars) || clip.lengthBars <= 0) return false;
    const currentBarPosition = Math.max(0, this.currentBar - 1) + (this.currentStep / this.currentStepsPerBar);
    return currentBarPosition >= clip.startBar && currentBarPosition <= clip.startBar + clip.lengthBars;
  }

  /**
   * Removing or moving the last active automation clip for a target must not
   * leave its previous transient value latched in the isolated take. Restore
   * that target from the latest project baseline; a still-active replacement
   * clip remains authoritative and will be evaluated on the next scheduler
   * callback.
   */
  /**
   * Phase 17 — live clip-gain edits. Compares the previous and next clip
   * schedules by id and, for every audio clip whose normalized gain changed,
   * ramps the dedicated clip-level gain stage of every already-scheduled
   * instance of that clip (including lookahead-scheduled and loop-wrap
   * instances, and every comp segment, which shares the clip's slot key).
   * Sources are never restarted and no other param (fade envelope, seam ramp,
   * channel trim) is touched. Undo/redo reaches this through the same
   * `synchronizePlaybackState` clips block, so a restored gain ramps too.
   */
  private rampChangedClipGains(previousClips: PlaylistClip[], nextClips: PlaylistClip[]): void {
    if (this.isOfflineRendering || !this.ctx || this.activeClipInstances.size === 0) return;
    const now = typeof this.ctx.currentTime === 'number' && Number.isFinite(this.ctx.currentTime)
      ? this.ctx.currentTime
      : 0;
    const previousById = new Map(previousClips.map(clip => [clip.id, clip]));
    for (const nextClip of nextClips) {
      if (nextClip.type !== 'audio' || !nextClip.id) continue;
      const previousDb = normalizeClipGainDb(previousById.get(nextClip.id)?.gainDb);
      if (previousById.get(nextClip.id)?.type !== 'audio' && previousById.has(nextClip.id)) continue;
      const nextDb = normalizeClipGainDb(nextClip.gainDb);
      if (previousDb === nextDb) continue;
      const linear = clipGainDbToLinear(nextDb);
      for (const instance of this.activeClipInstances.values()) {
        if (instance.retired || instance.clipId !== nextClip.id || !instance.clipLevelGainNode) continue;
        this.rampClipLevelGain(instance, linear, now);
      }
    }
  }

  /**
   * Ramps one instance's clip-level gain stage to `linear` without a click:
   * an instance that has not started yet (lookahead/wrap scheduling) has its
   * initial value retimed in place; a sounding instance glides with
   * `setTargetAtTime` (15 ms time constant), falling back to a stepped write
   * on contexts without it. The stage param carries only writes from
   * `scheduleClipSource` and this helper, so cancelling from `now` can never
   * disturb the fade envelope or seam ramp on their own params.
   */
  private rampClipLevelGain(instance: SongLoopClipInstance, linear: number, now: number): void {
    const node = instance.clipLevelGainNode;
    const param = node?.gain as (AudioParam & Partial<Record<'cancelScheduledValues' | 'setTargetAtTime', unknown>>) | undefined;
    if (!node || !param) return;
    if (instance.startAudioTime > now + 1e-6) {
      if (typeof param.cancelScheduledValues === 'function') {
        (param.cancelScheduledValues as (time: number) => void).call(param, instance.startAudioTime);
      }
      this.applyGainToNode(node, linear, instance.startAudioTime);
      return;
    }
    if (typeof param.setTargetAtTime === 'function') {
      if (typeof param.cancelScheduledValues === 'function') {
        (param.cancelScheduledValues as (time: number) => void).call(param, now);
      }
      (param.setTargetAtTime as (value: number, time: number, timeConstant: number) => void)
        .call(param, linear, now, 0.015);
    } else {
      this.applyGainToNode(node, linear, now);
    }
  }

  private resetAutomationTargetsForClipChanges(previousClips: PlaylistClip[], nextClips: PlaylistClip[]): boolean {
    const now = this.ctx?.currentTime ?? 0;
    const nextActiveTargets = new Set(
      nextClips
        .filter(clip => this.isAutomationClipActiveAtCurrentPosition(clip))
        .map(clip => this.getAutomationTargetKey(clip))
        .filter((key): key is string => Boolean(key))
    );
    const previousById = new Map(previousClips.map(clip => [clip.id, clip]));
    let activeAutomationChanged = false;

    for (const previousClip of previousClips) {
      const previousTargetKey = this.getAutomationTargetKey(previousClip);
      if (!previousTargetKey) continue;

      const nextVersion = nextClips.find(clip => clip.id === previousClip.id);
      const structuralChange = !nextVersion ||
        previousClip.mute !== nextVersion.mute ||
        previousClip.startBar !== nextVersion.startBar ||
        previousClip.lengthBars !== nextVersion.lengthBars ||
        !playbackValuesEqual(previousClip.automationTarget, nextVersion.automationTarget);
      if (structuralChange && !nextActiveTargets.has(previousTargetKey)) {
        this.cancelAndUnbindAutomationTarget(previousClip.automationTarget!, now);
        this.resetActiveAutomationTarget(previousClip.automationTarget!);
      } else if (structuralChange || !playbackValuesEqual(previousClip.automationPoints, nextVersion?.automationPoints)) {
        if (nextActiveTargets.has(previousTargetKey)) {
          activeAutomationChanged = true;
        }
      }
    }

    if (!activeAutomationChanged) {
      for (const nextClip of nextClips) {
        const targetKey = this.getAutomationTargetKey(nextClip);
        if (!targetKey || !nextActiveTargets.has(targetKey)) continue;
        const previousVersion = previousById.get(nextClip.id);
        if (!previousVersion || !playbackValuesEqual(previousVersion, nextClip)) {
          activeAutomationChanged = true;
          break;
        }
      }
    }
    return activeAutomationChanged;
  }

  private resetAutomationTargetsForLaneMuteChange(newlyMutedLanes: ReadonlySet<number>): void {
    if (newlyMutedLanes.size === 0) return;
    const now = this.ctx?.currentTime ?? 0;
    const remainingActiveTargets = new Set(
      this.activeClips
        .filter(clip => this.isAutomationClipActiveAtCurrentPosition(clip))
        .map(clip => this.getAutomationTargetKey(clip))
        .filter((key): key is string => Boolean(key)),
    );

    for (const clip of this.activeClips) {
      if (clip.type !== 'automation' || clip.mute || !clip.automationTarget) continue;
      if (!Number.isFinite(clip.trackIndex) || !newlyMutedLanes.has(Math.floor(clip.trackIndex))) continue;
      const targetKey = this.getAutomationTargetKey(clip);
      if (targetKey && !remainingActiveTargets.has(targetKey)) {
        this.cancelAndUnbindAutomationTarget(clip.automationTarget, now);
        this.resetActiveAutomationTarget(clip.automationTarget);
      }
    }
  }

  private resetActiveAutomationTarget(target: NonNullable<PlaylistClip['automationTarget']>): void {
    const now = this.ctx?.currentTime ?? 0;
    if (target.type === 'channel_vol' || target.type === 'channel_pan' || target.type === 'channel_filter_cutoff' || target.type === 'channel_filter_res' || target.type === 'channel_pitch') {
      const activeChannel = this.activeChannels.find(channel => String(channel.id) === String(target.targetId));
      const projectChannel = this.playbackProjectChannels.find(channel => String(channel.id) === String(target.targetId));
      if (!activeChannel || !projectChannel) return;

      if (target.type === 'channel_vol') {
        activeChannel.volume = projectChannel.volume;
        this.updateChannelVolumeForActiveAudio(activeChannel.id, activeChannel.volume, now);
      }
      if (target.type === 'channel_pan') {
        activeChannel.pan = projectChannel.pan;
        this.updateChannel(activeChannel, now);
      }
      if (target.type === 'channel_filter_cutoff' && activeChannel.synthParams && projectChannel.synthParams) {
        activeChannel.synthParams.filterCutoff = projectChannel.synthParams.filterCutoff;
      }
      if (target.type === 'channel_filter_res' && activeChannel.synthParams && projectChannel.synthParams) {
        activeChannel.synthParams.filterResonance = projectChannel.synthParams.filterResonance;
      }
      if (target.type === 'channel_pitch') {
        activeChannel.pitch = projectChannel.pitch;
      }
      return;
    }

    if (target.type === 'mixer_vol' || target.type === 'mixer_pan') {
      const trackId = Number(target.targetId);
      const activeTrack = this.activeMixerTracks.find(track => track.id === trackId);
      const projectTrack = this.playbackProjectMixerTracks.find(track => track.id === trackId);
      if (!activeTrack || !projectTrack) return;

      if (target.type === 'mixer_vol') activeTrack.volume = projectTrack.volume;
      if (target.type === 'mixer_pan') activeTrack.pan = projectTrack.pan;
      this.updateMixerTrack(activeTrack);
      return;
    }

    if (target.type === 'fx_mix') {
      // Reset to the project's declared slot.mix and re-apply on the live chain
      // so a removed/finished automation clip does not leave the wet/dry value
      // latched at the last automation value.
      const trackId = Number(target.targetId);
      const slotId = target.paramName;
      if (!slotId) return;
      const activeTrack = this.activeMixerTracks.find(track => track.id === trackId);
      const projectTrack = this.playbackProjectMixerTracks.find(track => track.id === trackId);
      if (!activeTrack || !projectTrack) return;
      const activeSlot = activeTrack.fxSlots.find(slot => slot.id === slotId);
      const projectSlot = projectTrack.fxSlots.find(slot => slot.id === slotId);
      if (!activeSlot || !projectSlot) return;
      activeSlot.mix = projectSlot.mix;
      this.applyLiveFxSlotParamToRunningChain(trackId, slotId, 'mix', projectSlot.mix, now);
      return;
    }

    if (target.type === 'fx_param') {
      // Phase 81: mirror the `fx_mix` reset for the whole contract. When the
      // last active automation clip for an FX parameter is removed, muted or
      // finished, the take must fall back to the project's declared value
      // instead of leaving the last automated value latched in the running
      // AudioParam. A target whose track/slot/param no longer exists resolves
      // to nothing and is left alone — there is no live parameter to reset.
      const lookup = resolveFxSlot(this.activeMixerTracks, target.targetId);
      if (lookup.status !== 'resolved') return;
      const paramId = typeof target.paramName === 'string' ? target.paramName.trim() : '';
      if (!paramId) return;
      const projectLookup = resolveFxSlot(this.playbackProjectMixerTracks, target.targetId);
      if (projectLookup.status !== 'resolved') return;
      const activeSlot = lookup.slot;
      const projectSlot = projectLookup.slot;
      // The project document is the baseline being restored, so the contract
      // lookup uses the project slot's family. A live slot whose type no longer
      // matches simply rejects the value at the AudioEffect and stays untouched.
      const spec = resolveFxParameterSpec(projectSlot.type, paramId);
      if (!spec) return;
      if (spec.id === 'mix') {
        activeSlot.mix = projectSlot.mix;
        this.applyLiveFxSlotParamToRunningChain(lookup.track.id, activeSlot.id, 'mix', activeSlot.mix, now);
        return;
      }
      const stored = projectSlot.params?.[paramId];
      const restored = typeof stored === 'number' && Number.isFinite(stored) ? stored : spec.default;
      activeSlot.params = { ...activeSlot.params, [paramId]: restored };
      this.applyLiveFxSlotParamToRunningChain(lookup.track.id, activeSlot.id, paramId, restored, now);
      return;
    }

    if (target.type === 'mixer_send1' || target.type === 'mixer_send2') {
      const trackId = Number(target.targetId);
      const idx = target.type === 'mixer_send1' ? 0 : 1;
      const activeTrack = this.activeMixerTracks.find(track => track.id === trackId);
      const projectTrack = this.playbackProjectMixerTracks.find(track => track.id === trackId);
      if (!activeTrack || !projectTrack || !activeTrack.auxSends || !projectTrack.auxSends || !activeTrack.auxSends[idx] || !projectTrack.auxSends[idx]) return;
      activeTrack.auxSends[idx].amount = projectTrack.auxSends[idx].amount;
      const ch = this.mixerChannels.get(trackId);
      const gain = ch?.auxSendGains?.get(activeTrack.auxSends[idx].targetId);
      if (gain) {
        const restored = projectTrack.auxSends[idx].amount;
        if (typeof gain.gain.setTargetAtTime === 'function') gain.gain.setTargetAtTime(restored, now, 0.02);
        else gain.gain.value = restored;
      }
      return;
    }

    if (target.type === 'master_vol' && this.masterGain) {
      this.masterGain.gain.setTargetAtTime(1, now, 0.02);
    }
  }

  /**
   * Applies an edit to the isolated playback take without replacing the
   * project object used by React/history/persistence. Playlist clips are
   * replaced as a cloned schedule, while channel and mixer collections merge
   * only fields that changed in project state so an in-flight automation value
   * remains active until the next automation event.
   */
  private nativeMixerLatencyTopology(tracks: readonly MixerTrack[]): string {
    return JSON.stringify([...tracks].map(track => ({
      id: track.id, target: track.routingTargetId ?? 0,
      aux: (track.auxSends ?? []).slice(0, 2).map(send => send.targetId).sort((left, right) => left - right),
      nativeSlots: track.fxSlots.filter(slot => slot.type === 'vst3').map(slot => ({
        id: slot.id, effect: slot.vst3Effect,
      })),
    })).sort((left, right) => left.id - right.id));
  }

  public synchronizePlaybackState(update: PlaybackStateUpdate): void {
    if (this.shouldBlockLiveMutation() || !this.isPlaying) return;

    // Adopt the declared pattern length before merging channel edits so a length
    // change that arrives together with content is resolved against the new value.
    const patternLengthChanged = typeof update.patternLengthSteps === 'number'
      && update.patternLengthSteps !== this.activePatternLengthSteps;
    if (patternLengthChanged) {
      this.activePatternLengthSteps = update.patternLengthSteps;
    }

    // Stored pattern content is replaced as a clone, like the clip schedule, in
    // the same call as any channel edit (a pattern selection swap moves content
    // between the two), so the next scheduled step sees one consistent state.
    if (update.patterns) {
      this.activePatterns = structuredClone(update.patterns);
    }

    if (update.channels) {
      this.nativeInstruments?.reconcile(update.channels.filter(ch => !shouldSuppressInternalChannelAudio(ch)));
      const now = this.ctx?.currentTime ?? 0;
      const previousChannels = this.activeChannels;
      const previouslyAudibleIds = new Set(
        previousChannels
          .filter(channel => isRackChannelAudible(channel, previousChannels))
          .map(channel => channel.id),
      );
      const previousProjectById = new Map(this.playbackProjectChannels.map(channel => [channel.id, channel]));
      const activeById = new Map(this.activeChannels.map(channel => [channel.id, channel]));
      const nextChannelIds = new Set(update.channels.map(channel => channel.id));

      for (const prevChannel of previousChannels) {
        if (!nextChannelIds.has(prevChannel.id)) {
          this.stopChannelVoices(prevChannel.id);
          this.stopActiveClipSourcesForChannel(prevChannel.id);
        }
      }

      this.activeChannels = update.channels.map(channel => {
        const previousProject = previousProjectById.get(channel.id);
        const active = activeById.get(channel.id);
        const nextChannel = (!previousProject || !active)
          ? structuredClone(channel)
          : (mergePlaybackProjectEdits(active, previousProject, channel) as Channel);
        const panOrRoutingChanged = !previousProject
          || previousProject.pan !== channel.pan
          || previousProject.mixerTrackId !== channel.mixerTrackId;
        const volumeChanged = !previousProject || previousProject.volume !== channel.volume;
        if (panOrRoutingChanged || volumeChanged || this.channelPanners?.has(nextChannel.id)) {
          this.updateChannel(nextChannel, now);
        }
        return nextChannel;
      });
      this.syncChannelPanners(this.activeChannels, now);
      this.playbackProjectChannels = structuredClone(update.channels);

      if (!this.isOfflineRendering) {
        this.midiOutputScheduler.reconcileChannels(previousChannels, this.activeChannels, isRackChannelAudible);
      }

      const positionSeconds = this.transport?.getState().positionSeconds ?? 0;
      for (const nextChannel of this.activeChannels) {
        const prevChannel = activeById.get(nextChannel.id);
        if (
          prevChannel &&
          !shouldSuppressInternalChannelAudio(prevChannel) &&
          shouldSuppressInternalChannelAudio(nextChannel)
        ) {
          this.stopChannelInternalVoices(nextChannel.id);
        }
        const wasAudible = previouslyAudibleIds.has(nextChannel.id);
        const isNowAudible = isRackChannelAudible(nextChannel, this.activeChannels);
        if (wasAudible && !isNowAudible) {
          this.stopChannelVoices(nextChannel.id);
          this.stopActiveClipSourcesForChannel(nextChannel.id);
        } else if (!wasAudible && isNowAudible && this.activePlayMode === 'song') {
          this.retriggerAudioClipsForChannelAtPosition(positionSeconds, nextChannel.id);
        }
      }
    }

    // Re-resolve once after either source changed. With a declared length the
    // Pattern owns the boundary; without one, legacy content-derived takes still
    // follow channel edits. Song Mode stays on its bar-relative playlist grid.
    if ((update.channels || patternLengthChanged) && this.activePlayMode === 'pat') {
      this.transport?.setPatternLoopSteps(
        resolvePatternLoopLengthSteps(this.activeChannels, this.activePatternLengthSteps, this.meter)
      );
    }

    if (update.clips) {
      // The scheduler never mutates clips; replacing this clone makes move,
      // resize, split and delete edits visible to the next scheduled step.
      const activeAutomationChanged = this.resetAutomationTargetsForClipChanges(this.activeClips, update.clips);
      // Phase 17: ramp already-scheduled instances whose clip gain changed, so
      // an inspector edit (or an undo/redo restore, which republishes clips
      // through this same block) is heard immediately without restarting any
      // source. Runs against the pre-edit schedule before it is replaced.
      this.rampChangedClipGains(this.activeClips, update.clips);
      this.activeClips = structuredClone(update.clips);
      this.refreshInaudibleTakeClipIds();
      if (this.activePlayMode === 'song') {
        // A clip edit moves the arrangement's real end; the running take must
        // stop at the new end instead of a stale one.
        this.transport?.setSongEndSteps(this.resolveSongEndSteps());
        if (activeAutomationChanged) {
          const positionSeconds = this.transport?.getState().positionSeconds ?? 0;
          this.rebaseAutomationAtPosition(positionSeconds);
        }
      }
    }

    if (update.mixerTracks) {
      const nativeEffectNeedsRestart = this.isPlaying && update.mixerTracks.some(track => track.fxSlots.some(slot =>
        slot.enabled && slot.type === 'vst3' && !this.nativeMixerEffects.isPrepared(track.id, slot.id, this.ctx!, slot.vst3Effect)));
      const nativeLatencyTopologyChanged = this.isPlaying &&
        this.nativeMixerLatencyTopology(this.activeMixerTracks) !== this.nativeMixerLatencyTopology(update.mixerTracks);
      if (nativeEffectNeedsRestart || nativeLatencyTopologyChanged) {
        // A new/replaced/removed native chain can change the per-bus compensation
        // graph. Stop before mutating a running DelayNode/FX route so buffered
        // samples from the old latency topology cannot leak into the new one.
        // Play prepares the new chain and recomputes compensation before audio
        // starts; a simple enabled/bypassed toggle keeps the prepared pipeline.
        this.stop();
      }
      const previousProjectById = new Map(this.playbackProjectMixerTracks.map(track => [track.id, track]));
      const activeById = new Map(this.activeMixerTracks.map(track => [track.id, track]));
      let needsAutomationReconcile = false;
      const nextTracks = update.mixerTracks.map(track => {
        const previousProject = previousProjectById.get(track.id);
        const active = activeById.get(track.id);
        const projectChanged = !previousProject || !playbackValuesEqual(track, previousProject);
        const nextTrack = !previousProject || !active
          ? structuredClone(track)
          : mergePlaybackProjectEdits(active, previousProject, track) as MixerTrack;

        if (projectChanged) {
          if (previousProject?.mute && !track.mute) {
            needsAutomationReconcile = true;
          }
          // Phase 10B + Phase 80: when an in-flight track edit only touched
          // slot.mix and/or in-contract slot.params on already-built FX
          // slots, route the new values directly to the live AudioParams
          // and skip the full chain rebuild. The active track is updated
          // so a future render/export sees the new values and
          // `applyAutomationValue` for fx_mix reads the same source.
          const diff = previousProject
            ? trackLiveUpdatableChanged(previousProject, track)
            : { onlyLiveUpdatableChanged: false, mixChanges: [], paramChanges: [] };
          if (diff.onlyLiveUpdatableChanged) {
            const now = this.ctx?.currentTime ?? 0;
            for (const change of diff.mixChanges) {
              const slot = nextTrack.fxSlots.find(s => s.id === change.slotId);
              if (slot) slot.mix = change.mix;
              if (
                this.schedulerOwnsAutomationParams({ type: 'fx_mix', targetId: nextTrack.id, paramName: change.slotId }) ||
                this.schedulerOwnsAutomationParams({
                  type: 'fx_param',
                  targetId: formatFxSlotTargetId(nextTrack.id, change.slotId),
                  paramName: 'mix',
                }) ||
                this.schedulerOwnsAutomationParams({ type: 'fx_param', targetId: change.slotId, paramName: 'mix' })
              ) {
                continue;
              }
              const updated = this.applyLiveFxSlotParamToRunningChain(nextTrack.id, change.slotId, 'mix', change.mix, now);
              if (!updated && !this.isOfflineRendering) {
                this.updateMixerTrack(nextTrack);
                needsAutomationReconcile = true;
                break;
              }
            }
            for (const change of diff.paramChanges) {
              const slot = nextTrack.fxSlots.find(s => s.id === change.slotId);
              if (slot) {
                slot.params = { ...slot.params, [change.paramName]: change.value };
              }
              if (
                this.schedulerOwnsAutomationParams({
                  type: 'fx_param',
                  targetId: formatFxSlotTargetId(nextTrack.id, change.slotId),
                  paramName: change.paramName,
                }) ||
                this.schedulerOwnsAutomationParams({
                  type: 'fx_param',
                  targetId: change.slotId,
                  paramName: change.paramName,
                })
              ) {
                continue;
              }
              const updated = this.applyLiveFxSlotParamToRunningChain(nextTrack.id, change.slotId, change.paramName, change.value, now);
              if (!updated && !this.isOfflineRendering) {
                // Live chain rejected the value (out-of-range, unknown
                // name) — the project state has already been updated so
                // the next chain rebuild / next offline export will
                // pick it up. We don't force a rebuild here because a
                // bad value should not destroy the running chain.
                continue;
              }
            }
          } else {
            this.updateMixerTrack(nextTrack);
            needsAutomationReconcile = true;
          }
        }
        return nextTrack;
      });
      const nextTrackIds = new Set(update.mixerTracks.map(track => track.id));
      for (const trackId of this.activeMixerTracks.map(track => track.id)) {
        if (!nextTrackIds.has(trackId)) this.removeMixerChannel(trackId);
      }
      this.activeMixerTracks = nextTracks;
      this.playbackProjectMixerTracks = structuredClone(update.mixerTracks);
      void this.nativeMixerEffects.reconcileTracks(nextTracks);
      this.syncMixerRouting(nextTracks);
      if (needsAutomationReconcile && this.activePlayMode === 'song' && !this.isOfflineRendering) {
        this.rebaseAutomationAtPosition(this.transport?.getState().positionSeconds ?? 0);
      }
    }

    if (update.playlistTracks) {
      this.playbackPlaylistTracks = structuredClone(update.playlistTracks);
      const previousMutes = this.playlistLaneMutes;
      const nextMutes = this.derivePlaylistLaneMutes(update.playlistTracks);
      const newlyMutedLanes = new Set<number>();
      // A lane muted mid-take goes silent at once: its in-flight clip audio is
      // cancelled and the scheduler stops triggering its pattern clips. The
      // routed mixer insert is left untouched so lanes and channels sharing it
      // keep sounding.
      for (const lane of nextMutes) {
        if (!previousMutes.has(lane)) {
          newlyMutedLanes.add(lane);
          this.stopActiveClipSourcesForLane(lane);
        }
      }
      this.playlistLaneMutes = nextMutes;
      this.resetAutomationTargetsForLaneMuteChange(newlyMutedLanes);
      // Unmuting mid-take must not wait for a future start-bar trigger: the
      // lane's clip spanning the playhead restarts from the correct offset,
      // exactly like a seek landing inside it.
      if (this.activePlayMode === 'song') {
        const positionSeconds = this.transport?.getState().positionSeconds ?? 0;
        let anyLaneUnmuted = false;
        for (const lane of previousMutes) {
          if (nextMutes.has(lane)) continue;
          anyLaneUnmuted = true;
          this.retriggerAudioClipsAtPosition(positionSeconds, lane);
        }
        if (anyLaneUnmuted) {
          this.rebaseAutomationAtPosition(positionSeconds);
        }
      }
    }

    if (
      this.isPlaying
      && this.activePlayMode === 'song'
      && (update.channels || update.clips || update.playlistTracks)
    ) {
      this.reconcilePendingSongLoopWrapsForLiveStateEdit();
    }

    // Phase 10H: any of these can change what a frozen channel's source is
    // (stale / valid again), whether it is audible, or where it is routed.
    if (this.isPlaying && (update.channels || update.clips || update.patterns || update.playlistTracks)) {
      this.refreshChannelFreezes();
    }
  }

  /** True only while the live transport owns an active playback take. */
  public isPlaybackActive(): boolean {
    return this.isPlaying;
  }

  public play(
    channels: Channel[], clips: PlaylistClip[], mode: 'pat' | 'song', patternId?: string,
    mixerTracks?: MixerTrack[], patternLengthSteps?: number, playlistTracks?: PlaylistTrack[], patterns?: Pattern[],
  ): void | Promise<void> {
    if (this.shouldBlockLiveMutation()) return;
    const hasSolo = channels.some(channel => channel.solo);
    // Phase 10H: a channel that will play its frozen render in this Song take
    // needs no native instrument instance, so none is opened for it.
    const frozenChannels = mode === 'song'
      ? resolveActiveChannelFreezes(channels, {
          clips, patterns, playlistTracks, bpm: this.bpm, swing: this.swing, meter: this.meter,
        }, id => this.sampleBuffers.has(id))
      : new Map<string, ChannelFreeze>();
    const nativeChannels = channels.filter(channel => channel.instrumentType === 'vst3' && !shouldSuppressInternalChannelAudio(channel) && !channel.mute && (!hasSolo || channel.solo) && !frozenChannels.has(channel.id));
    const nativeEffectTracks = (mixerTracks ?? []).filter(track => track.fxSlots.some(slot => slot.type === 'vst3' && slot.enabled));
    if (nativeChannels.length === 0 && nativeEffectTracks.length === 0) {
      return this.startPlayback(channels, clips, mode, patternId, mixerTracks, patternLengthSteps, playlistTracks, patterns);
    }
    // Do not reset the transport position: preparation replaces a take, not a
    // user Stop action. Keep built-in Play/Pause/seek semantics intact.
    this.stopActivePlaybackAudio();
    this.init(); // Replacing a closed context must precede this take's generation.
    this.isPlaying = false;
    this.transport?.stop(false);
    const generation = ++this.nativePlayGeneration;
    this.nativePreparing = true;
    this.emitAudioEngineState();
    const snapshot = structuredClone(channels);
    const mixerSnapshot = structuredClone(mixerTracks ?? []);
    return Promise.all([
      ...snapshot.filter(channel => nativeChannels.some(native => native.id === channel.id))
        .map(channel => this.prepareVst3Channel(channel).catch(error => {
          if (generation === this.nativePlayGeneration) reportVst3(channel.id, error instanceof Error ? error.message : String(error));
          throw error;
        })),
      this.nativeMixerEffects.prepareTracks(mixerSnapshot, this.getContext()).catch(error => {
        const failing = nativeEffectTracks[0];
        const slot = failing?.fxSlots.find(candidate => candidate.type === 'vst3');
        if (failing && slot && generation === this.nativePlayGeneration) {
          reportVst3MixerEffect(failing.id, slot.id, error instanceof Error ? error.message : String(error));
        }
        throw error;
      }),
    ]).then(() => {
      if (generation !== this.nativePlayGeneration) return;
      this.nativePreparing = false;
      this.emitAudioEngineState();
      this.startPlayback(snapshot, clips, mode, patternId, mixerSnapshot, patternLengthSteps, playlistTracks, patterns, true);
    }).catch(error => {
      if (generation !== this.nativePlayGeneration) return;
      this.nativePreparing = false;
      this.emitAudioEngineState();
      for (const channel of nativeChannels) reportVst3(channel.id, error instanceof Error ? error.message : String(error));
      void this.nativeInstruments.stop();
      void this.nativeMixerEffects.stop();
      this.isPlaying = false;
      this.transport?.stop(false);
    });
  }

  private startPlayback(
    channels: Channel[],
    clips: PlaylistClip[],
    mode: 'pat' | 'song',
    patternId?: string,
    mixerTracks?: MixerTrack[],
    patternLengthSteps?: number,
    playlistTracks?: PlaylistTrack[],
    patterns?: Pattern[],
    preserveNative = false,
  ) {
    if (this.shouldBlockLiveMutation()) return;
    if (!this.ctx) this.init();
    if (this.ctx && this.ctx.state === 'suspended') {
      void this.ctx.resume();
    }

    // A new take tears down the previous take's audio without resetting the
    // transport position: Stop already resets it to bar one, Pause keeps it,
    // so Play resumes from wherever the playhead currently is.
    this.playbackGeneration++;
    this.stopActivePlaybackAudio(preserveNative);
    if (this.timerId) {
      clearTimeout(this.timerId);
      this.timerId = null;
    }
    const currentGeneration = this.playbackGeneration;

    const playbackSnapshot = this.createPlaybackSnapshot(channels, clips, mixerTracks ?? []);
    // A new take is a new measurement session: starting from a stale
    // integrated value would publish a loudness number for audio that was
    // never part of this take.
    this.resetMasterMeasurement();
    this.startMasterMeasurementPump();
    this.isPlaying = true;
    this.activeChannels = playbackSnapshot.channels;
    this.activeClips = playbackSnapshot.clips;
    this.refreshInaudibleTakeClipIds();
    this.activeMixerTracks = playbackSnapshot.mixerTracks;
    this.playbackPlaylistTracks = structuredClone(playlistTracks ?? []);
    this.playlistLaneMutes = this.derivePlaylistLaneMutes(playlistTracks);
    this.playbackProjectChannels = structuredClone(playbackSnapshot.channels);
    this.playbackProjectMixerTracks = structuredClone(playbackSnapshot.mixerTracks);
    this.activePlayMode = mode;
    this.activePatternId = patternId;
    this.activePatternLengthSteps = patternLengthSteps;
    this.activePatterns = structuredClone(patterns ?? []);
    this.refreshChannelFreezes();

    // Apply the current project mixer graph at transport start. Subsequent
    // mixer edits use synchronizePlaybackState and update only the changed
    // active track while the transport remains running.
    if (this.activeMixerTracks.length > 0 && this.mixerChannels) {
      const nextTrackIds = new Set(this.activeMixerTracks.map(track => track.id));
      for (const trackId of [...this.mixerChannels.keys()]) {
        if (trackId !== 0 && !nextTrackIds.has(trackId)) {
          this.removeMixerChannel(trackId);
        }
      }
    }
    for (const track of this.activeMixerTracks) this.updateMixerTrack(track);
    this.syncMixerRouting(this.activeMixerTracks);
    this.syncChannelPanners(this.activeChannels, this.ctx?.currentTime ?? 0);

    if (!this.transport && this.ctx) {
      this.transport = new AudioClockTransport(this.ctx);
    }
    if (!this.transport) return;

    this.transport.setBpm(this.bpm);
    // Phase 1F: the take plays under the resolved project meter. This remaps
    // the transport bar grid (bar numbers, beat count, song-end position).
    this.transport.setTimeSignature(this.meter);
    this.transport.setMode(mode);
    // Pattern Mode loops over the pattern length (16/32/64 steps); Song Mode
    // keeps the one-bar grid that playlist scheduling is built on.
    const resolvedPatternLoopSteps = mode === 'pat'
      ? resolvePatternLoopLengthSteps(this.activeChannels, patternLengthSteps, this.meter)
      : undefined;
    this.transport.setPatternLoopSteps(resolvedPatternLoopSteps);
    this.midiOutputScheduler.beginTransportTake(
      currentGeneration,
      mode,
      resolvedPatternLoopSteps ?? null,
    );
    // Song Mode owns its real end from the active clip schedule; Pattern Mode
    // loops its declared length forever (Phase 9D). When an active Song loop
    // is configured, transport loop boundaries govern cycle wraps instead of
    // wrapping the playhead to 0 on play-start.
    const songLoopRange = mode === 'song' ? this.resolveSongLoopStepRange() : null;
    this.transport.setSongLoop?.(songLoopRange);
    const songEndSteps = mode === 'song' ? this.resolveSongEndSteps() : null;
    this.transport.setSongEndSteps(songEndSteps ?? undefined);
    // Starting at or beyond the arrangement's real end restarts from the top
    // when no active Song loop captures playback.
    if (songEndSteps !== null && songLoopRange === null) {
      const stepDurationSeconds = beatsToSeconds(stepsToBeats(1), this.bpm);
      if (this.transport.getState().positionSeconds >= songEndSteps * stepDurationSeconds - 1e-9) {
        this.transport.seek(0);
      }
    }
    if (this.transport.getState().playing) {
      // Replacing a running take must restart the scheduler loop cleanly.
      this.transport.stop(false);
    }
    this.transport.setCallbacks({
      onStep: (step, bar, audioTime, absoluteStep, stepMeta) => {
        if (this.offlineRenderLeaseHeld || !this.isPlaying || this.playbackGeneration !== currentGeneration) return;

        this.flushPendingClipRetirements(this.ctx?.currentTime ?? 0);
        this.currentStep = step;
        this.currentBar = bar;
        this.currentTransportAbsoluteStep = absoluteStep;
        this.currentTransportStepMeta = stepMeta;
        this.currentTransportUnswungAudioTime = audioTime;

        const secondsPerBeat = beatsToSeconds(1, this.bpm);
        const secondsPerStep = secondsPerBeat / SIXTEENTH_STEPS_PER_BEAT;
        const swingOffsetSeconds = step % 2 === 1
          ? swingOffsetSecondsForStep(this.swing, secondsPerStep)
          : 0;

        try {
          this.triggerCurrentStep(audioTime + swingOffsetSeconds);
        } finally {
          this.currentTransportAbsoluteStep = undefined;
          this.currentTransportStepMeta = undefined;
          this.currentTransportUnswungAudioTime = undefined;
        }

        if (this.stepCallback) {
          this.stepCallback(step, bar);
        }
      },
      onStateChange: (state) => {
        if (this.offlineRenderLeaseHeld || !this.isPlaying || this.playbackGeneration !== currentGeneration) return;
        this.flushPendingClipRetirements(this.ctx?.currentTime ?? 0);
        this.transportStateCallback?.(state);
      },
      onSongEnd: () => {
        if (this.offlineRenderLeaseHeld || this.playbackGeneration !== currentGeneration) return;
        this.handleSongEnd();
      },
      onSongLoopWrapScheduled: (event) => {
        if (this.offlineRenderLeaseHeld || !this.isPlaying || this.playbackGeneration !== currentGeneration) return;
        this.handleSongLoopWrapScheduled(event);
      },
      onSongLoopBoundary: (event) => {
        if (this.offlineRenderLeaseHeld || !this.isPlaying || this.playbackGeneration !== currentGeneration) return;
        this.handleSongLoopBoundary(event);
      },
      onSongLoopWrapCancelled: (event) => {
        if (this.offlineRenderLeaseHeld || this.playbackGeneration !== currentGeneration) return;
        this.handleSongLoopWrapCancelled(event);
      },
    });

    // Clear any leftover automation events from an earlier stopped/paused take
    // BEFORE transport.start() synchronously commits step 0's timeline, so a
    // fresh start never wipes its own step-0 ramps.
    this.currentTransportAbsoluteStep = undefined;
    this.currentTransportStepMeta = undefined;
    this.currentTransportUnswungAudioTime = undefined;
    this.cancelScheduledAutomation();

    const preStartPositionSeconds = this.transport.getState().positionSeconds;
    const stepDurationSeconds = beatsToSeconds(stepsToBeats(1), this.bpm);
    const effectiveResumePositionSeconds =
      songLoopRange !== null && preStartPositionSeconds >= songLoopRange.endStep * stepDurationSeconds - 1e-9
        ? songLoopRange.startStep * stepDurationSeconds
        : preStartPositionSeconds;
    if (effectiveResumePositionSeconds > 0) {
      // Pin the exact mid-arrangement automation value at now before
      // transport.start() schedules the resumed steps ahead.
      this.rebaseAutomationAtPosition(effectiveResumePositionSeconds);
    }

    this.transport.start();
    this.emitAudioEngineState();

    // Resuming a take at a mid-arrangement position must restore the audio the
    // previous take silenced: playlist clips spanning the position restart
    // from their correct offset.
    const resumedPositionSeconds = this.transport.getState().positionSeconds;
    if (resumedPositionSeconds > 0) {
      this.syncEnginePositionFromTransport();
      this.retriggerAudioClipsAtPosition(resumedPositionSeconds);
    }
  }

 public stop() {
  this.liveInputMonitor.stop('Transport stopped. Monitoring is OFF.');
  if (this.shouldBlockLiveMutation()) return;
  // Phase 1K/1L: a stop aborts any count-in and any armed punch take.
  this.cancelRecordingCountIn();
  this.cancelPunchRecording();
  this.isPlaying = false;
  this.playbackGeneration++;
  this.stopMasterMeasurementPump();
  this.resetMasterMeasurement();
  this.currentTransportAbsoluteStep = undefined;
  this.currentTransportStepMeta = undefined;
  this.currentTransportUnswungAudioTime = undefined;

  if (this.timerId) {
    clearTimeout(this.timerId);
    this.timerId = null;
  }

  // Phase 15: drop every automation event queued for the take about to end and
  // hold the value in effect now. Without this a ramp scheduled for a step that
  // will never be reached would still fire after Stop.
  this.cancelScheduledAutomation();

  if (this.transport) {
    this.transport.stop();
  }

  this.stopActivePlaybackAudio();

  this.currentStep = 0;
  this.currentBar = 1;
  this.emitAudioEngineState();
}

  /**
   * Pauses the live take at its current position: everything the transport
   * scheduled ahead — note voices and playlist clip sources — stops
   * immediately, while the transport keeps the exact position so Play resumes
   * from here. Transport actions never touch project data.
   */
  public pause(): void {
    if (this.shouldBlockLiveMutation()) return;
    // Phase 1K: pausing freezes the musical position the count-in is counting
    // toward, so the count-in aborts exactly like a stop (pending clicks
    // silenced, waiting recorder cancelled).
    this.cancelRecordingCountIn();
    // Phase 1L: a paused transport has no punch-in or punch-out to reach.
    this.cancelPunchRecording();
    if (!this.isPlaying || !this.transport) return;
    this.playbackGeneration++;
    this.currentTransportAbsoluteStep = undefined;
    this.currentTransportStepMeta = undefined;
    this.currentTransportUnswungAudioTime = undefined;
    // Phase 15: a pause keeps the musical position, so the queued automation is
    // cancelled and the value in effect at the pause instant is held. Play then
    // rebases from that exact position instead of jumping to a step boundary.
    this.cancelScheduledAutomation();
    this.stopActivePlaybackAudio(false, 'pause');
    this.transport.pause();
    this.isPlaying = false;
    // The last measurement stays readable, but the pump stops so the numbers
    // cannot drift into a state that no longer corresponds to any audio.
    this.stopMasterMeasurementPump();
    this.syncEnginePositionFromTransport();
    const state = this.transport.getState();
    this.transportStateCallback?.(state);
    this.emitAudioEngineState();
  }

  /**
   * Moves the playhead to `positionSeconds` in every transport state
   * (stopped, paused, playing). While playing, audio scheduled for the old
   * position is cancelled, playlist audio clips spanning the new position
   * restart from their correct offset, and automation is re-based so no
   * pre-seek value stays latched until the next step boundary.
   */
  public seek(positionSeconds: number): void {
    if (this.shouldBlockLiveMutation()) return;
    // Phase 1K/1L: a seek aborts an in-flight count-in or armed punch take.
    this.cancelRecordingCountIn();
    this.cancelPunchRecording();
    const transport = this.transport;
    if (!transport || !this.ctx) return;
    this.currentTransportAbsoluteStep = undefined;
    this.currentTransportStepMeta = undefined;
    this.currentTransportUnswungAudioTime = undefined;
    const boundedPosition = this.boundSeekPosition(positionSeconds);
    // A seek starts a new measurement session, including async native seeks.
    this.resetMasterMeasurement();
    if (this.isPlaying && (this.activeChannels.some(c => c.instrumentType === 'vst3' && !shouldSuppressInternalChannelAudio(c)) ||
        this.playbackProjectMixerTracks.some(track => track.fxSlots.some(slot => slot.type === 'vst3')))) {
      // Native seek is an asynchronous re-prepare, just like Play. Never race a
      // newly opened helper against the ordinary 5 ms seek deadline, or retain
      // queued PCM/parameter events from the old timeline position.
      this.stopActivePlaybackAudio(false, 'seek');
      this.isPlaying = false; transport.stop(false);
      // Phase 15: the native re-prepare restarts the take, so the old automation
      // timeline must not survive into it.
      this.cancelScheduledAutomation();
      transport.seek(boundedPosition);
      this.syncEnginePositionFromTransport();
      void this.play(this.playbackProjectChannels, this.activeClips, this.activePlayMode, this.activePatternId,
        this.playbackProjectMixerTracks, this.activePatternLengthSteps, this.playbackPlaylistTracks, this.activePatterns);
      return;
    }

    if (this.isPlaying) {
      this.stopActivePlaybackAudio(false, 'seek');
    } else if (!this.isOfflineRendering) {
      this.midiOutputScheduler.cleanupAll('seek', this.activeChannels);
    }
    // Phase 15: cancel the events queued for the old position before the
    // transport moves, so nothing from the pre-seek timeline can fire.
    this.cancelScheduledAutomation();
    transport.seek(boundedPosition);
    this.syncEnginePositionFromTransport();

    if (this.isPlaying) {
      const effectiveSeekPosition = transport.getState().timelineSeconds;
      this.retriggerAudioClipsAtPosition(effectiveSeekPosition);
      // Rebases both the step-evaluated model targets and the sample-accurate
      // AudioParam timeline at the exact musical position.
      this.rebaseAutomationAtPosition(effectiveSeekPosition);
    }
    const state = transport.getState();
    this.transportStateCallback?.(state);
  }

  /** Stops every playlist clip source and note voice of the active take. */
  private stopActivePlaybackAudio(preserveNative = false, midiCleanupReason: MidiCleanupReason = 'stop'): void {
    if (!preserveNative) this.releaseNativeInstruments();
    if (!this.isOfflineRendering) {
      this.midiOutputScheduler.cleanupAll(midiCleanupReason, this.activeChannels);
    }
    const now = this.ctx?.currentTime ?? 0;
    for (const source of Array.from(this.activeClipSources)) {
      this.retireClipSourceInstance(source, now);
    }
    this.activeClipSourceLanes.clear();
    this.activeClipSourceChannels?.clear();
    this.activeClipChannelVolumes?.clear();
    this.resetSongLoopClipSeamState();
    this.stopAllFreezeSources();

    const voiceStopNow = this.ctx?.currentTime;
    for (const [voiceId, voice] of this.activeVoices.entries()) {
      try {
        voice.stop(voiceStopNow);
      } catch (_) {
        // Continue stopping remaining voices even if one has already stopped.
      }
      this.cleanupVoiceChannelVolume(voiceId);
    }
    this.activeVoices.clear();
    this.activeVoiceOrigins.clear();
    // Pitch-bend S3: a stopped/seeked take must re-evaluate its lane from the
    // new transport position, never from a value scheduled before the boundary.
    this.pitchBendLastAppliedByChannel.clear();
    this.activeVoiceChannelVolumes?.clear();
    this.activeDrumPadVoices.clear();
    // Phase 1J: clicks the transport scheduled inside its look-ahead window
    // belong to the interrupted position; without this a stop/seek/pause let
    // up to ~100 ms of stale clicks sound (and a seek doubled them).
    this.cancelScheduledMetronomeClicks();
  }

  /** Keeps the engine's step/bar mirror aligned with the authoritative transport position. */
  private syncEnginePositionFromTransport(): void {
    const state = this.transport?.getState();
    if (!state) return;
    this.currentStep = state.step;
    this.currentBar = state.bar;
  }

  /**
   * Playlist lane rows muted in project state. Rows are array indices — the
   * same coordinate space as `PlaylistClip.trackIndex`. Clips whose row is
   * missing from the collection are never muted.
   */
  private derivePlaylistLaneMutes(tracks?: PlaylistTrack[]): Set<number> {
    return derivePlaylistLaneMutes(tracks);
  }

  /**
   * A clip is lane-muted when its playlist row is muted. Lane mute is enforced
   * at the trigger boundary — before the clip reaches its routed mixer insert —
   * so muting one lane can never silence another lane or a channel that shares
   * the same insert.
   */
  private isPlaylistLaneMuted(clip: PlaylistClip): boolean {
    return isClipLaneMuted(clip, this.playlistLaneMutes);
  }

  /** Silences one lane immediately: cancels that lane's in-flight clip audio only. */
  private stopActiveClipSourcesForLane(laneIndex: number): void {
    const now = this.ctx?.currentTime ?? 0;
    for (const source of Array.from(this.activeClipSources)) {
      if (this.activeClipSourceLanes.get(source) !== laneIndex) continue;
      this.retireClipSourceInstance(source, now);
    }
  }

  /** Silences one channel's in-flight playlist audio clips immediately. */
  private stopActiveClipSourcesForChannel(channelId: string): void {
    const now = this.ctx?.currentTime ?? 0;
    for (const source of Array.from(this.activeClipSources)) {
      if (this.activeClipSourceChannels?.get(source) !== channelId) continue;
      this.retireClipSourceInstance(source, now);
    }
  }

  /** Total steps the Song Mode arrangement occupies, or null when it has none. */
  private resolveSongEndSteps(): number | null {
    let endSteps = 0;
    const stepsBar = this.currentStepsPerBar;
    for (const clip of this.activeClips) {
      if (!Number.isFinite(clip.startBar) || !Number.isFinite(clip.lengthBars) || clip.lengthBars <= 0) continue;
      endSteps = Math.max(endSteps, (clip.startBar + clip.lengthBars) * stepsBar);
    }
    return endSteps > 0 ? endSteps : null;
  }

  /** Song Mode seeks never land past the arrangement's real end (or active Song loop end). */
  private boundSeekPosition(positionSeconds: number): number {
    const next = Math.max(0, Number.isFinite(positionSeconds) ? positionSeconds : 0);
    if (this.activePlayMode !== 'song') return next;
    const endSteps = this.resolveSongEndSteps();
    if (endSteps === null) return next;
    const songLoop = this.resolveSongLoopStepRange();
    const maxSteps = Math.max(endSteps, songLoop?.endStep ?? 0);
    const stepDurationSeconds = beatsToSeconds(stepsToBeats(1), this.bpm);
    return Math.min(next, maxSteps * stepDurationSeconds);
  }

  /**
   * Starts every unmuted audio clip whose body spans `positionSeconds` so a
   * seek (or resume) into a clip restarts it from the correct offset instead
   * of waiting for — or missing — its start-bar trigger. A clip that begins
   * exactly at the position is left to the scheduler's start-bar trigger so
   * it can never sound twice.
   *
   * With `laneIndex` the sweep is limited to clips on that playlist row; it is
   * used when a lane is unmuted mid-take so only that lane's spanning clip
   * restarts. Without it (seek/resume), still-muted lanes are skipped.
   */
  private retriggerAudioClipsAtPosition(positionSeconds: number, laneIndex?: number): void {
    const ctx = this.ctx;
    if (!ctx || positionSeconds <= 0) return;
    const stepDurationSeconds = beatsToSeconds(stepsToBeats(1), this.bpm);
    const now = ctx.currentTime;
    for (const clip of this.activeClips) {
      if (clip.type !== 'audio' || clip.mute) continue;
      if (this.isClipTakeInactive(clip)) continue;
      if (!this.isAudioClipChannelAudible(clip)) continue;
      if (laneIndex === undefined) {
        if (this.isPlaylistLaneMuted(clip)) continue;
      } else {
        if (!Number.isFinite(clip.trackIndex) || Math.floor(clip.trackIndex) !== laneIndex) continue;
      }
      if (!Number.isFinite(clip.startBar) || !Number.isFinite(clip.lengthBars) || clip.lengthBars <= 0) continue;
      const startSeconds = clip.startBar * this.currentStepsPerBar * stepDurationSeconds;
      const endSeconds = startSeconds + clip.lengthBars * this.currentStepsPerBar * stepDurationSeconds;
      if (positionSeconds <= startSeconds || positionSeconds >= endSeconds) continue;
      this.playAudioClipWithFades(clip, now, positionSeconds - startSeconds);
    }
  }

  private retriggerAudioClipsForChannelAtPosition(positionSeconds: number, channelId: string): void {
    const ctx = this.ctx;
    if (!ctx || positionSeconds <= 0) return;
    const stepDurationSeconds = beatsToSeconds(stepsToBeats(1), this.bpm);
    const now = ctx.currentTime;
    for (const clip of this.activeClips) {
      if (clip.type !== 'audio' || clip.mute || clip.channelId !== channelId) continue;
      if (this.isClipTakeInactive(clip)) continue;
      if (this.isPlaylistLaneMuted(clip) || !this.isAudioClipChannelAudible(clip)) continue;
      if (!Number.isFinite(clip.startBar) || !Number.isFinite(clip.lengthBars) || clip.lengthBars <= 0) continue;
      const startSeconds = clip.startBar * this.currentStepsPerBar * stepDurationSeconds;
      const endSeconds = startSeconds + clip.lengthBars * this.currentStepsPerBar * stepDurationSeconds;
      if (positionSeconds <= startSeconds || positionSeconds >= endSeconds) continue;
      this.playAudioClipWithFades(clip, now, positionSeconds - startSeconds);
    }
  }

  // ---------------------------------------------------------------------
  // Phase 15 — sample-accurate automation scheduling
  // ---------------------------------------------------------------------

  /**
   * True when this automation target's value is written into a long-lived
   * AudioParam and can therefore be scheduled ahead of the playhead.
   *
   * The retained non-AudioParam targets (`channel_vol`, `channel_pitch`,
   * `channel_filter_cutoff`, `channel_filter_res`, `vst3_param`) keep the per-step
   * evaluation they had before this phase; `automationTargetBindings.ts`
   * documents why each one cannot be scheduled.
   */
  public isSampleAccurateAutomationTarget(target: { type: string } | undefined): boolean {
    return !!target && isSchedulerBackedAutomationTarget(target.type);
  }

  /** Returns true when a mixer track is explicitly muted and owns no active volume ramps. */
  private isTrackMutedForAutomation(trackId: number): boolean {
    if (!Number.isFinite(trackId)) return false;
    return Boolean(this.activeMixerTracks.find(track => track.id === trackId)?.mute);
  }

  /**
   * Cancels future scheduled events and removes the scheduler binding for a
   * single automation target (e.g. muted track, deleted/muted clip, muted lane)
   * before its baseline AudioParam value is restored.
   */
  private cancelAndUnbindAutomationTarget(
    target: { type: string; targetId: string | number; paramName?: string },
    time?: number,
  ): void {
    if (!isSchedulerBackedAutomationTarget(target.type)) return;
    const now = this.ctx?.currentTime ?? 0;
    const at = typeof time === 'number' && Number.isFinite(time) ? time : now;
    this.automationScheduler.cancelTarget(target, at, now);
    this.automationScheduler.unbind(target);
    const key = `${target.type}:${String(target.targetId)}:${target.paramName ?? ''}`;
    this.scheduledAutomationBindingKeys.delete(key);
  }

  /** The clips the automation scheduler needs: active, unmuted, scheduler-backed. */
  private collectScheduledAutomationWindows(): AutomationScheduleWindow[] {
    if (this.activePlayMode !== 'song') return [];
    const stepsBar = this.currentStepsPerBar;
    if (!Number.isFinite(stepsBar) || stepsBar <= 0) return [];
    const windows: AutomationScheduleWindow[] = [];
    for (const clip of this.activeClips) {
      if (clip.type !== 'automation' || clip.mute || this.isPlaylistLaneMuted(clip)) continue;
      const target = clip.automationTarget;
      if (!target || !isSchedulerBackedAutomationTarget(target.type)) continue;
      if (target.type === 'mixer_vol' && this.isTrackMutedForAutomation(Number(target.targetId))) continue;
      if (!clip.automationPoints || clip.automationPoints.length < 2) continue;
      if (!Number.isFinite(clip.startBar) || !Number.isFinite(clip.lengthBars) || clip.lengthBars <= 0) continue;
      windows.push({
        clipId: clip.id,
        target: { type: target.type, targetId: target.targetId, paramName: target.paramName },
        points: clip.automationPoints,
        clipStartStep: clip.startBar * stepsBar,
        clipLengthSteps: clip.lengthBars * stepsBar,
      });
    }
    return windows;
  }

  /** The live FX effect currently rendering a slot, if any. */
  private resolveLiveFxSlotEffect(trackId: number, slotId: string): AudioEffect | undefined {
    return this.__fxSlotEffectMaps.get(trackId)?.get(slotId);
  }

  /**
   * (Re)binds every scheduler-backed automation target of the current take to the
   * AudioParams that are in the graph right now.
   *
   * Called when a take starts and whenever the graph is rebuilt (an FX chain
   * rebuild, a mixer channel replacement, a project replacement). A target with no
   * live AudioParam is left unbound, never bound to a stale one: after
   * `rebuildTrackFxChain` disposes the old effects and installs new ones, the next
   * `bind` call points the scheduler at the new AudioParams and forgets the old
   * (`bind` replaces the entry's param).
   */
  private bindSampleAccurateAutomationTargets(): void {
    if (!this.ctx) return;
    const now = this.ctx.currentTime ?? 0;
    if (this.activePlayMode !== 'song') {
      const emptyKeys = new Set<string>();
      this.automationScheduler.retainTargets(emptyKeys, now, now);
      this.scheduledAutomationBindingKeys = emptyKeys;
      return;
    }
    const bindingKeys = new Set<string>();
    for (const clip of this.activeClips) {
      if (clip.type !== 'automation' || clip.mute || this.isPlaylistLaneMuted(clip)) continue;
      const target = clip.automationTarget;
      if (!target || !isSchedulerBackedAutomationTarget(target.type)) continue;
      if (target.type === 'mixer_vol' && this.isTrackMutedForAutomation(Number(target.targetId))) continue;
      const schedulerTarget = { type: target.type, targetId: target.targetId, paramName: target.paramName };
      const key = `${schedulerTarget.type}:${String(schedulerTarget.targetId)}:${schedulerTarget.paramName ?? ''}`;
      if (bindingKeys.has(key)) continue;
      bindingKeys.add(key);

      let bindings;
      if (target.type === 'fx_mix' || target.type === 'fx_param') {
        bindings = buildFxTargetBinding(
          schedulerTarget,
          this.activeMixerTracks,
          (trackId, slotId) => this.resolveLiveFxSlotEffect(trackId, slotId),
        );
      } else {
        const trackId = Number(target.targetId);
        const mixerChannel = Number.isFinite(trackId) ? this.mixerChannels.get(trackId) : undefined;
        const sendIndex = target.type === 'mixer_send1' ? 0 : target.type === 'mixer_send2' ? 1 : -1;
        const sendTargetId = sendIndex >= 0
          ? this.activeMixerTracks.find(track => track.id === trackId)?.auxSends?.[sendIndex]?.targetId
          : undefined;
        let channelPanner: (StereoPannerNode | GainNode) | undefined;
        if (target.type === 'channel_pan') {
          const targetChannel = this.activeChannels.find(channel => String(channel.id) === String(target.targetId));
          channelPanner =
            this.getChannelPanner(String(target.targetId))
            ?? (targetChannel ? (this.getOrCreateChannelPanner(targetChannel, now) ?? undefined) : undefined);
        }
        bindings = buildTargetBindings(schedulerTarget, {
          masterGain: this.masterGain,
          mixerOutput: mixerChannel?.output,
          mixerPanner: mixerChannel?.panner,
          auxSendGain: sendTargetId === undefined ? undefined : mixerChannel?.auxSendGains?.get(sendTargetId),
          channelPanner,
        });
      }
      this.automationScheduler.bind(schedulerTarget, bindings);
    }
    // A lane that was deleted, muted or retargeted since the last step must stop
    // owning an AudioParam — otherwise a later window could still write into a
    // parameter that is no longer part of this take.
    this.automationScheduler.retainTargets(bindingKeys, now, now);
    this.scheduledAutomationBindingKeys = bindingKeys;
  }

  /**
   * Schedules the automation that applies to the step window starting at
   * `anchorStep`, anchored to the audio time the transport resolved for it.
   *
   * This is the live/offline-shared entry point: the live `onStep` callback and the
   * offline step loop both call `triggerCurrentStep`, which calls this with the
   * exact `audioTime` of the step. Because the anchor is that resolved audio time,
   * `START_LEAD_SECONDS`, the look-ahead window and `clockOrigin` never enter the
   * automation math — they only decide how far ahead the browser is told.
   */
  private scheduleSampleAccurateAutomationForStep(
    anchorAudioTime: number,
    anchorStep: number,
    windowSteps: number,
    stepDurationSecondsOverride?: number,
    maxEndStep?: number,
  ): void {
    if (!this.ctx || this.activePlayMode !== 'song') return;
    const secondsPerStep = stepDurationSecondsOverride ?? beatsToSeconds(stepsToBeats(1), this.bpm);
    if (!Number.isFinite(secondsPerStep) || secondsPerStep <= 0) return;
    this.bindSampleAccurateAutomationTargets();
    const clips = this.collectScheduledAutomationWindows();
    if (clips.length === 0) return;
    this.automationScheduler.scheduleWindow({
      anchorAudioTime,
      anchorStep,
      secondsPerStep,
      windowSteps,
      clips,
      maxEndStep,
    });
  }

  /**
   * Writes the whole offline automation timeline before `startRendering()`.
   *
   * Live and offline share `AutomationScheduler.scheduleWindow`, so an export
   * reproduces the same curve, the same sub-step anchors and the same easing as
   * the take the user monitored — only the scheduling window differs (one step at
   * a time while playing, the whole arrangement up front while rendering).
   *
   * The offline context starts at time 0 and the render's first sample is
   * `masteringPrerollSeconds` before the song's step 0, so the anchor is the
   * preroll time and step 0.
   */
  private scheduleOfflineAutomationTimeline(
    totalSteps: number,
    secondsPerStep: number,
    prerollSeconds: number,
  ): void {
    if (!this.ctx || this.activePlayMode !== 'song') return;
    if (!Number.isFinite(secondsPerStep) || secondsPerStep <= 0) return;
    if (!Number.isFinite(totalSteps) || totalSteps <= 0) return;
    // A render starts from a clean timeline: bindings from the previous render or
    // from live playback must not leak into this context.
    this.automationScheduler.reset();
    this.bindSampleAccurateAutomationTargets();
    const clips = this.collectScheduledAutomationWindows();
    if (clips.length === 0) return;
    this.automationScheduler.scheduleOfflineTimeline(
      Math.max(0, Number.isFinite(prerollSeconds) ? prerollSeconds : 0),
      0,
      secondsPerStep,
      totalSteps,
      clips,
    );
  }

  /**
   * Re-anchors and reschedules all active Song-mode automation cleanly from the
   * transport's authoritative boundary (`boundaryTime >= currentTime`) after a
   * live tempo change, time-signature change, loop range edit, seek, or live
   * clip/FX/mute edit.
   */
  private reconcileAutomationAtTransportBoundary(): void {
    if (
      !this.ctx
      || !this.transport
      || typeof this.transport.getAutomationScheduleAnchor !== 'function'
      || this.isOfflineRendering
      || this.activePlayMode !== 'song'
    ) {
      return;
    }
    const anchor = this.transport.getAutomationScheduleAnchor();
    if (!anchor.playing) return;
    const now = this.ctx.currentTime ?? 0;
    const stepsBar = this.currentStepsPerBar;
    const barPosition = stepsBar > 0 ? anchor.timelineStep / stepsBar : 0;

    this.bindSampleAccurateAutomationTargets();
    for (const clip of this.activeClips) {
      if (clip.type !== 'automation' || clip.mute || this.isPlaylistLaneMuted(clip) || !clip.automationTarget) continue;
      if (!clip.automationPoints || clip.automationPoints.length < 2) continue;
      if (!Number.isFinite(clip.startBar) || !Number.isFinite(clip.lengthBars) || clip.lengthBars <= 0) continue;
      if (barPosition < clip.startBar || barPosition > clip.startBar + clip.lengthBars) continue;
      const relX = (barPosition - clip.startBar) / clip.lengthBars;
      const value = this.interpolateAutomationCurve(clip.automationPoints, relX);
      this.applyAutomationValue(clip.automationTarget, value, this.activeChannels, this.activeMixerTracks, anchor.boundaryTime);
    }

    const clips = this.collectScheduledAutomationWindows();
    this.automationScheduler.rebase(anchor.boundaryTime, clips, anchor.timelineStep, now);
    this.scheduleSampleAccurateAutomationForStep(
      anchor.boundaryTime,
      anchor.timelineStep,
      anchor.windowSteps,
      anchor.stepDurationSeconds,
      anchor.songLoop?.endStep,
    );
  }

  /**
   * True when the sample-accurate scheduler owns this target's AudioParam writes.
   *
   * `applyAutomationValue` is still called for these targets on every step because
   * it also maintains the *model* state the rest of the engine reads (`Channel.pan`
   * / `Channel.volume`, `MixerTrack.volume` / `.pan`, `FxSlot.mix` and
   * `.params`). What it must not do any more is write the AudioParam itself — the
   * scheduled timeline owns that, and a competing `setTargetAtTime` from the step
   * path is exactly the step-quantized smoothing Phase 15 removes.
   */
  private schedulerOwnsAutomationParams(target: { type: string; targetId: string | number; paramName?: string }): boolean {
    if (!isSchedulerBackedAutomationTarget(target.type)) return false;
    return this.automationScheduler.hasBinding({
      type: target.type,
      targetId: target.targetId,
      paramName: target.paramName,
    });
  }

  /**
   * Cancels every scheduled automation event at or after `time` and holds the
   * value in effect there.
   *
   * Used by stop, pause, seek and tempo changes so a ramp queued against the old
   * timeline can never fire. The hold keeps the parameter from snapping back to the
   * ramp's origin.
   */
  private cancelScheduledAutomation(time?: number): void {
    const now = this.ctx?.currentTime ?? 0;
    const at = typeof time === 'number' && Number.isFinite(time) ? time : now;
    this.automationScheduler.cancel(at, now);
    this.scheduledAutomationBindingKeys.clear();
  }

  /**
   * Re-anchors automation to a new musical position: cancels the old timeline,
   * writes the exact curve value at `positionSeconds`, and lets the next step
   * window schedule forward from there.
   *
   * A seek into the middle of a ramp therefore lands on the ramp's value for that
   * sample instead of the clip's start anchor or a stale pre-seek value.
   */
  private rebaseSampleAccurateAutomation(positionSeconds: number, atTime?: number): void {
    const ctx = this.ctx;
    if (!ctx || this.activePlayMode !== 'song') return;
    const secondsPerBar = this.secondsPerBarAt(this.bpm);
    const stepsBar = this.currentStepsPerBar;
    if (!Number.isFinite(secondsPerBar) || secondsPerBar <= 0 || !Number.isFinite(stepsBar) || stepsBar <= 0) return;
    const positionStep = (positionSeconds / secondsPerBar) * stepsBar;
    const now = ctx.currentTime;
    const cancelTime = typeof atTime === 'number' && Number.isFinite(atTime) ? atTime : now;
    this.bindSampleAccurateAutomationTargets();
    this.automationScheduler.rebase(cancelTime, this.collectScheduledAutomationWindows(), positionStep, now);
  }

  /**
   * Writes the automation values at `positionSeconds` into the isolated take
   * so a seek does not leave the pre-seek value latched until the next
   * scheduled step re-evaluates the active clips.
   */
  private rebaseAutomationAtPosition(positionSeconds: number): void {
    const ctx = this.ctx;
    if (!ctx || this.activePlayMode !== 'song') return;
    const secondsPerBar = this.secondsPerBarAt(this.bpm);
    const barPosition = positionSeconds / secondsPerBar;
    const now = ctx.currentTime;
    this.bindSampleAccurateAutomationTargets();
    for (const clip of this.activeClips) {
      if (clip.type !== 'automation' || clip.mute || this.isPlaylistLaneMuted(clip) || !clip.automationTarget) continue;
      if (!clip.automationPoints || clip.automationPoints.length < 2) continue;
      if (!Number.isFinite(clip.startBar) || !Number.isFinite(clip.lengthBars) || clip.lengthBars <= 0) continue;
      if (barPosition < clip.startBar || barPosition > clip.startBar + clip.lengthBars) continue;
      // Every target is evaluated at the new position so the take's model state
      // follows the playhead. `applyAutomationValue` defers the AudioParam write to
      // the scheduler whenever the lane is bound, so a scheduler-backed lane is not
      // written here twice (see `schedulerOwnsAutomationParams`).
      const relX = (barPosition - clip.startBar) / clip.lengthBars;
      const value = this.interpolateAutomationCurve(clip.automationPoints, relX);
      this.applyAutomationValue(clip.automationTarget, value, this.activeChannels, this.activeMixerTracks, now);
    }
    // Re-anchor the AudioParam timeline at the exact musical position, so a seek
    // into the middle of a ramp lands on that ramp's value.
    this.rebaseSampleAccurateAutomation(positionSeconds);
    if (this.isPlaying && !this.isOfflineRendering && this.transport?.getState().playing) {
      this.reconcileAutomationAtTransportBoundary();
    }
  }

  /** Song Mode reached its real end: halt the take exactly on the end position. */
  private handleSongEnd(): void {
    // The transport has already halted on the arrangement endpoint, so the
    // musical position sampled now IS the end. Report it before any teardown
    // below: the project owner closes position-timed captures (a MIDI take
    // holding a note through the end) at exactly this position, which no
    // later state update could recover once playback restarts from the top.
    const { positionSeconds, positionSteps } = this.getTransportMusicalPosition();
    this.notifySongEnd({ positionSeconds, positionSteps });
    // Phase 1K: the arrangement ended — any count-in would capture past the
    // song's end at a stale offset.
    this.cancelRecordingCountIn();
    // Phase 1L: only a take still counting in is abandoned here. A take already
    // capturing has a punch-out that is the project end by definition, so it
    // completes normally instead of throwing away a finished take.
    this.cancelPunchPreRoll();
    this.playbackGeneration++;
    this.currentTransportAbsoluteStep = undefined;
    this.currentTransportStepMeta = undefined;
    this.currentTransportUnswungAudioTime = undefined;
    this.cancelScheduledAutomation();
    this.stopActivePlaybackAudio();
    this.isPlaying = false;
    this.stopMasterMeasurementPump();
    const state = this.transport?.getState();
    if (state) {
      this.currentStep = state.step;
      this.currentBar = state.bar;
      this.transportStateCallback?.(state);
    }
  }

  private currentTransportAbsoluteStep: number | undefined = undefined;
  private currentTransportStepMeta: TransportStepMetadata | undefined = undefined;
  private currentTransportUnswungAudioTime: number | undefined = undefined;

  private triggerCurrentStep(
    audioTime?: number,
    transportAbsoluteStep?: number,
    unswungStepAudioTime?: number,
    grooveOffsetSecondsArg?: number,
  ) {
    if (!this.ctx) return;
    const now = audioTime ?? this.ctx.currentTime;
    // `now` is the already (possibly swung) step boundary the transport reported
    // for this step. A fractional `Note.start` keeps its sub-step remainder as a
    // displacement from that boundary; integer onsets resolve to 0 and keep their
    // exact historic timing. Live playback and the offline renderer share this
    // method, so an export cannot place a note anywhere the take did not.
    const safeBpm = Number.isFinite(this.bpm) && this.bpm > 0 ? this.bpm : 120;
    const secondsPerStep = beatsToSeconds(stepsToBeats(1), safeBpm);

    // Native automation is evaluated by the bounded PCM producer, not by
    // project mutation or asynchronous editor writes on each sequencer step.
    if (!this.isOfflineRendering && this.activeChannels.some(c => c.instrumentType === 'vst3' && !shouldSuppressInternalChannelAudio(c))) {
      const timelineStep = (this.currentBar - 1) * this.currentStepsPerBar + this.currentStep;
      const unswung = now - (this.currentStep % 2 === 1 ? swingOffsetSecondsForStep(this.swing, secondsPerStep) : 0);
      if (!this.nativeInstruments.timeline(this.activePlayMode === 'song' ? this.activeClips.filter(c => !this.isPlaylistLaneMuted(c)) : [],
        this.secondsPerBarAt(safeBpm), unswung, timelineStep * secondsPerStep)) return;
    }

    const useLiveMidiStepFrame = !this.isOfflineRendering && this.isPlaying;
    if (useLiveMidiStepFrame) {
      const resolvedGrooveOffsetSeconds =
        grooveOffsetSecondsArg ??
        (this.currentStep % 2 === 1 ? swingOffsetSecondsForStep(this.swing, secondsPerStep) : 0);
      const resolvedUnswungAudioTime = unswungStepAudioTime ?? (now - resolvedGrooveOffsetSeconds);
      const resolvedAbsoluteStep =
        transportAbsoluteStep ??
        this.currentTransportAbsoluteStep ??
        ((Math.max(1, this.currentBar) - 1) * this.currentStepsPerBar + (this.currentStep % this.currentStepsPerBar));
      const resolvedPatternLoopSteps =
        this.activePlayMode === 'pat'
          ? resolvePatternLoopLengthSteps(this.activeChannels, this.activePatternLengthSteps, this.meter)
          : null;
      this.midiOutputScheduler.beginTransportStep({
        takeGeneration: this.playbackGeneration,
        absoluteStep: resolvedAbsoluteStep,
        step: this.currentStep,
        stepAudioTimeSeconds: now,
        unswungStepAudioTimeSeconds: resolvedUnswungAudioTime,
        grooveOffsetSeconds: resolvedGrooveOffsetSeconds,
        bpm: safeBpm,
        mode: this.activePlayMode,
        patternLoopSteps: resolvedPatternLoopSteps,
        contextCurrentTimeSeconds: this.ctx.currentTime,
      });
    }

    this.sequencerDispatchDepth += 1;
    try {
      // Phase 1J: the click grid comes from the resolved project meter and the
      // authoritative transport step — quarter pulses in 4/4 and 3/4, eighth
      // pulses in 6/8 (3+3) and 7/8 (configurable grouping) — instead of a
      // hardcoded `step % 4` that ignored the meter. The step is folded onto the
      // bar grid so long patterns accent every bar line.
      if (this.metronome) {
        const level = resolveMetronomeClickLevel(this.getMetronomePulseLayout(), this.currentStep);
        if (level !== null) {
          const osc = scheduleMetronomeClick(this.ctx, this.masterGain || this.ctx.destination, now, level);
          this.activeMetronomeClicks.add(osc);
          const release = () => { this.activeMetronomeClicks.delete(osc); };
          if (typeof (osc as { addEventListener?: unknown }).addEventListener === 'function') {
            osc.addEventListener('ended', release);
          } else {
            (osc as unknown as { onended?: (() => void) | null }).onended = release;
          }
        }
      }

      // Phase 57: 16-step amplitude gate on the master bus. The gain comes from
      // the shared resolver so the live transport and the offline/export
      // renderer (which both call this method) stay behaviourally identical.
      if (this.grossBeatState.enabled && this.grossBeatNode && !this.renderingPreMaster) {
        const targetGain = resolveGrossBeatGateGain(this.grossBeatState, this.currentStep);
        this.grossBeatNode.gain.cancelScheduledValues(now);
        this.grossBeatNode.gain.setTargetAtTime(targetGain, now, 0.012);
      }

      if (this.activePlayMode === 'pat') {
        // Trigger all channel active steps
        this.activeChannels.forEach(channel => {
          if (!this.isChannelAudibleInTake(channel)) return;

          // Pitch-bend S3 (Pattern Mode): the selected pattern's lane for this
          // channel, evaluated at the current pattern step. Sounding pattern
          // voices are retuned at the step boundary when the value changed,
          // and lane events landing fractionally inside this step are
          // scheduled at their exact audio times; notes triggered below start
          // at the lane value of their own (possibly fractional) onset. The
          // evaluation is purely a function of `currentStep`, so a loop wrap
          // reads step zero and a seek into the middle reads that step.
          const lane = channel.pitchBendEvents;
          const stepBend = pitchBendValueAt(lane, this.currentStep);
          this.applyPitchBendIfChanged(channel.id, stepBend, now);
          for (const event of pitchBendEventsInStepWindow(lane, this.currentStep)) {
            this.applyPitchBendIfChanged(
              channel.id, event.value, now + (event.step - this.currentStep) * secondsPerStep);
          }
          const bendAtStep = (step: number): number | undefined =>
            lane && lane.length > 0 ? pitchBendValueAt(lane, step) : undefined;

          // 1. Step sequencer trigger
          if (channel.steps && channel.steps[this.currentStep]) {
            const defaultPitch = channel.instrumentType === 'drumpad' ? 36 : 60;
            this.playNote(channel, {
              id: `seq-${channel.id}-${this.currentStep}`,
              pitch: defaultPitch,
              start: this.currentStep,
              duration: 1,
              velocity: 0.9
            }, now, safeBpm, undefined, 'pattern', bendAtStep(this.currentStep));
          }

          // 2. Piano roll notes starting on this step
          if (channel.notes) {
            channel.notes.forEach(note => {
              const offsetSteps = noteOnsetOffsetSteps(note.start, this.currentStep);
              if (offsetSteps !== null) {
                this.playNote(channel, note, now + offsetSteps * secondsPerStep, safeBpm, undefined, 'pattern', bendAtStep(this.currentStep + offsetSteps));
              }
            });
          }
        });
      } else {
        // Song mode: trigger clips in current bar
        const barIdx = this.currentBar - 1;
        const stepsBar = this.currentStepsPerBar;
        const currentGlobalStep = (barIdx * stepsBar) + this.currentStep;

        // Phase 10H: frozen channels play their render from this timeline
        // position; the pattern-clip loop below skips their voices.
        this.startDueFreezeSources(now, currentGlobalStep, secondsPerStep);

        // 1. Evaluate automation clips at current bar & step
        //
        // Phase 15: targets whose value lives in a long-lived AudioParam are
        // scheduled ahead as real AudioParam automation (`setValueAtTime` +
        // `linearRampToValueAtTime`) by the block below, so they are NOT written
        // here any more — that per-step write is exactly the staircase this phase
        // removes.
        //
        // The remaining targets keep this evaluation on purpose:
        //   - `channel_pitch`, `channel_filter_cutoff`, `channel_filter_res` and
        //     `channel_vol` are model values consumed when a voice is constructed
        //     or applied through the per-voice gain nodes (no stable AudioParam to
        //     ramp), so the next note is the only correct consumer;
        //   - `vst3_param` is owned by the native instrument timeline and must never
        //     be routed through Web Audio.
        // See `automation/automationTargetBindings.ts` for the full rationale.
        // Bind before the loop so the very first scheduled step already knows
        // which scheduler-backed lanes have a live AudioParam (and therefore must
        // not also receive the step write).
        this.bindSampleAccurateAutomationTargets();
        this.activeClips.forEach(clip => {
          if (clip.type === 'automation' && !clip.mute && !this.isPlaylistLaneMuted(clip) && clip.automationTarget && clip.automationPoints && clip.automationPoints.length >= 2) {
            // Every target is still evaluated here so the take's *model* state
            // (channel/mixer/slot values) stays current on each step.
            // `applyAutomationValue` itself defers the AudioParam write to the
            // scheduler whenever the lane is bound to a live AudioParam, so the
            // audible curve comes from the scheduled timeline rather than from
            // per-step smoothing.
            const currentTotalBar = barIdx + (this.currentStep / stepsBar);
            if (currentTotalBar >= clip.startBar && currentTotalBar <= clip.startBar + clip.lengthBars) {
              const relX = (currentTotalBar - clip.startBar) / clip.lengthBars;
              const val = this.interpolateAutomationCurve(clip.automationPoints, relX);
              this.applyAutomationValue(clip.automationTarget, val, this.activeChannels, this.activeMixerTracks, now);
            }
          }
        });

        // Phase 15: schedule the AudioParam-backed lanes for this step window.
        // Anchor to the unswung step audio time and wrapped timeline step (with
        // loop-range endStep capping ramps so wrapped loop passes stay clean).
        const stepMeta = this.currentTransportStepMeta;
        const automationAnchorAudioTime = !this.isOfflineRendering && this.isPlaying
          ? (this.currentTransportUnswungAudioTime
              ?? (unswungStepAudioTime
                ?? (now - (grooveOffsetSecondsArg ?? (this.currentStep % 2 === 1 ? swingOffsetSecondsForStep(this.swing, secondsPerStep) : 0)))))
          : now;
        const automationTimelineStep = stepMeta
          ? stepMeta.anchorTimelineStep
          : transportAbsoluteStep !== undefined
            ? transportAbsoluteStep
            : (Math.max(1, this.currentBar) - 1) * stepsBar + (this.currentStep % stepsBar);
        const automationWindowSteps = stepMeta ? stepMeta.windowSteps : 1;
        const automationSecondsPerStep = stepMeta ? stepMeta.stepDurationSeconds : undefined;
        const automationMaxEndStep = stepMeta
          ? stepMeta.songLoop?.endStep
          : (this.resolveSongLoopStepRange()?.endStep ?? undefined);
        // Offline renders schedule their whole automation timeline once, before
        // `startRendering()` (see `scheduleOfflineAutomationTimeline`), so the
        // live per-step window must not double-write it.
        if (!this.isOfflineRendering) {
          this.scheduleSampleAccurateAutomationForStep(
            automationAnchorAudioTime,
            automationTimelineStep,
            automationWindowSteps,
            automationSecondsPerStep,
            automationMaxEndStep,
          );
        }

        // Pitch-bend S3 (Song Mode): schedule each audible channel's bend for
        // this step window through the shared pure resolver — boundary value,
        // fractional clip starts/ends inside the window (fallback at the
        // actual end, new control from the actual start), and the controlling
        // lane's fractional events and loop wraps at their exact times. Notes
        // dispatched below still come from every audible clip (subordinate
        // clips trigger), but each starts at the controlling lane's value at
        // its own onset position.
        const songBendControllers = new Map<string, (ResolvedPitchBendController & {
          clipStartStep: number; clipEndStep: number; loopLength: number; offsetSteps: number;
        }) | null>();
        for (const channel of this.activeChannels) {
          if (!this.isChannelAudibleInTake(channel)) continue;
          songBendControllers.set(channel.id, this.scheduleSongPitchBendForStep(
            channel, now, secondsPerStep, stepsBar, currentGlobalStep));
        }
        const songBendAtOnset = (channel: Channel, onsetGlobalStep: number): number | undefined => {
          const controller = onsetGlobalStep === currentGlobalStep
            ? songBendControllers.get(channel.id)
            : this.songPitchBendControllerAt(channel, onsetGlobalStep, stepsBar);
          return controller && controller.lane.length > 0 ? controller.value : undefined;
        };

        this.activeClips.forEach(clip => {
          if (clip.type === 'pattern') {
            if (clip.mute || this.isPlaylistLaneMuted(clip)) return;
            const clipStartStep = clip.startBar * stepsBar;
            const clipEndStep = clipStartStep + (clip.lengthBars * stepsBar);

            if ((isFullPatternPlaylistClip(clip) ? currentGlobalStep + 1 > clipStartStep : currentGlobalStep >= clipStartStep) && currentGlobalStep < clipEndStep) {
              for (const channel of resolvePlaylistClipChannels(this.activePatterns, clip, this.activeChannels)) {
                if (!this.isChannelAudibleInTake(channel)) continue;
                // Independent patterns: a clip plays its channel's content in the
                // pattern it names (the live channel content for the selected
                // pattern, stored content for any other). The channel itself still
                // supplies the instrument, level and routing of every voice.
                const content = resolveClipChannelContent(this.activePatterns, clip, channel);
                const loopLength = resolvePlaylistClipLoopLengthSteps(this.activePatterns, clip, channel, this.meter);
                if (isFullPatternPlaylistClip(clip)) {
                  for (const event of fullPatternEventsInWindow(channel, content, clip, loopLength, stepsBar, currentGlobalStep, currentGlobalStep + 1)) {
                    this.playNote(channel, event.note, now + (event.step - currentGlobalStep) * secondsPerStep, safeBpm, undefined, 'pattern', songBendAtOnset(channel, event.step));
                  }
                  continue;
                }
                const stepOffset = clip.offsetSteps || 0;
                const relStep = ((currentGlobalStep - clipStartStep + stepOffset) % loopLength + loopLength) % loopLength;

                if (content.steps[relStep]) {
                  const defaultPitch = channel.instrumentType === 'drumpad' ? 36 : 60;
                  this.playNote(channel, {
                    id: `song-${channel.id}-${relStep}`,
                    pitch: defaultPitch,
                    start: relStep,
                    duration: 1,
                    velocity: 0.9
                  }, now, safeBpm, undefined, 'pattern', songBendAtOnset(channel, currentGlobalStep));
                }
                content.notes.forEach(note => {
                  const offsetSteps = noteOnsetOffsetSteps(note.start, relStep);
                  if (offsetSteps !== null) {
                    this.playNote(channel, note, now + offsetSteps * secondsPerStep, safeBpm, undefined, 'pattern', songBendAtOnset(channel, currentGlobalStep + offsetSteps));
                  }
                });
              }
            }
          } else if (clip.type === 'audio') {
            const clipStartStep = clip.startBar * stepsBar;
            // Audio placements need not land on integer sixteenths (e.g. a
            // quarter-bar in 7/8 is 3.5 steps). Schedule once in the half-open
            // step window, retaining the fractional onset in both live and export.
            const onsetOffsetSteps = clipStartStep - currentGlobalStep;
            if (
              onsetOffsetSteps >= 0 && onsetOffsetSteps < 1 &&
              !clip.mute &&
              !this.isPlaylistLaneMuted(clip) &&
              !this.isClipTakeInactive(clip) &&
              this.isAudioClipChannelAudible(clip)
            ) {
              const slotKey = this.resolveClipSeamSlotKey(clip);
              if (this.consumeWrapHandledClipStart(this.currentTransportAbsoluteStep, slotKey)) {
                return;
              }
              this.playAudioClipWithFades(clip, now + onsetOffsetSteps * secondsPerStep);
            }
          }
        });
      }
    } finally {
      this.sequencerDispatchDepth -= 1;
      if (useLiveMidiStepFrame) {
        this.midiOutputScheduler.endTransportStep();
      }
    }
  }

  /**
   * Phase 10A — the material a take really has, in timeline bars, so a crossfade
   * can be bounded instead of inventing silence.
   *
   * `leadInBars` is the take's `offsetSteps` trim (how much source sits before
   * the group's first sample); `totalBars` is `Buffer.duration / playbackRate`
   * expressed in project bars. A take whose buffer is not loaded yet reports
   * `UNBOUNDED_COMP_MATERIAL`, which lets the plan stay material-agnostic — the
   * scheduler still truncates by `Buffer.duration`, and the export path already
   * refuses to render a project with a missing audible buffer.
   */
  private takeCompMaterialFor(clip: PlaylistClip): TakeCompMaterial {
    const buffer = clip.audioBufferId ? this.sampleBuffers.get(clip.audioBufferId) : null;
    if (!buffer || !Number.isFinite(buffer.duration) || buffer.duration <= 0) {
      return UNBOUNDED_COMP_MATERIAL;
    }
    const safeBpm = Number.isFinite(this.bpm) && this.bpm > 0 ? this.bpm : 120;
    const secondsPerBar = this.secondsPerBarAt(safeBpm);
    if (!(secondsPerBar > 0)) return UNBOUNDED_COMP_MATERIAL;
    const rate = Number.isFinite(clip.timeStretchRate) && (clip.timeStretchRate ?? 1) > 0
      ? (clip.timeStretchRate ?? 1)
      : 1;
    const stepsBar = this.currentStepsPerBar;
    const leadInBars = Math.max(0, (clip.offsetSteps || 0) / stepsBar);
    return {
      leadInBars,
      totalBars: (buffer.duration / rate) / secondsPerBar,
    };
  }

  /**
   * Phase 10A — the comp segments this clip supplies, or `null` when the group
   * has no comp regions (Phase 1M whole-take behaviour, untouched).
   */
  private resolveCompSegmentsForClip(clip: PlaylistClip): TakeCompSegment[] | null {
    if (!clip.takeGroupId) return null;
    const plan = resolveTakeCompPlan({
      clips: this.activeClips,
      takeGroupId: clip.takeGroupId,
      takeMaterial: takeClip => this.takeCompMaterialFor(takeClip),
    });
    if (!plan) return null;
    return plan.segments.filter(segment => segment.takeClipId === clip.id);
  }

  /**
   * Phase 10A — schedules a take group's assembled comp.
   *
   * Every segment is a window of one take clip expressed in the clip's own
   * timeline terms (start bar, length, `offsetSteps` trim, fades), so it runs
   * through exactly the same source/offset/rate/fade pipeline a plain audio clip
   * uses. Nothing here renders audio on its own: live playback, seek/resume,
   * bounce and WAV/stem export all reach this through
   * `playAudioClipWithFades`.
   *
   * `positionOffsetSeconds` is how far into the clip the transport already is
   * (0 at the start-bar trigger). On a seek only the segment that contains the
   * position is started, from the correct offset, with its crossfade shortened
   * by however much of it has already elapsed.
   */
  private scheduleCompClipSegments(
    clip: PlaylistClip,
    segments: readonly TakeCompSegment[],
    startTime: number,
    positionOffsetSeconds: number,
    seamContext?: ClipSeamScheduleContext,
  ): void {
    const safeBpm = Number.isFinite(this.bpm) && this.bpm > 0 ? this.bpm : 120;
    const secondsPerBar = this.secondsPerBarAt(safeBpm);
    const stepsBar = this.currentStepsPerBar;
    if (!(secondsPerBar > 0)) return;
    const elapsedBars = Math.max(0, positionOffsetSeconds) / secondsPerBar;
    const slotKey = seamContext?.slotKey ?? this.resolveClipSeamSlotKey(clip);
    const collector = seamContext?.collector ?? (!this.isOfflineRendering ? [] : undefined);

    for (const segment of segments) {
      // Seeking: only the segment the playhead is inside sounds, and it starts
      // at the playhead rather than at its own downbeat.
      if (elapsedBars > 0) {
        const inside = elapsedBars >= segment.startBar && elapsedBars < segment.endBar;
        if (!inside) continue;
      }
      const consumedBars = Math.max(0, elapsedBars - segment.startBar);
      // A fresh trigger schedules every phrase at its own place on the timeline,
      // so the two takes in a comp are real consecutive sources. A seek starts
      // the phrase the playhead is inside immediately, from the offset it had
      // already reached.
      const segmentStartTime = elapsedBars > 0
        ? startTime
        : startTime + segment.startBar * secondsPerBar;
      const remainingBars = segment.endBar - segment.startBar - consumedBars;
      if (!(remainingBars > 0)) continue;

      const crossfadeInBars = Math.max(0, segment.fadeInBars - consumedBars);
      const startsAtSeamBoundary = Math.abs(segmentStartTime - startTime) <= 1e-6;
      const segmentClip: PlaylistClip = {
        ...clip,
        startBar: clip.startBar + segment.startBar + consumedBars,
        lengthBars: remainingBars,
        // The segment's leading edge is `segment.startBar` bars into the take,
        // on top of whatever trim the take clip itself carries.
        offsetSteps: (clip.offsetSteps || 0) + (segment.startBar + consumedBars) * stepsBar,
        // Clip-level fades only frame the assembled performance's outer edges;
        // inside the comp the equal-power crossfades own both sides.
        fadeInBars: segment.usesClipFadeIn ? clip.fadeInBars ?? 0 : 0,
        fadeOutBars: segment.usesClipFadeOut ? clip.fadeOutBars ?? 0 : 0,
      };

      const segmentSeamContext: ClipSeamScheduleContext | undefined = seamContext || collector
        ? {
            originWrapId: seamContext?.originWrapId ?? null,
            slotKey,
            seamFadeInSec: startsAtSeamBoundary ? seamContext?.seamFadeInSec : 0,
            fadeInHandledBySeam: startsAtSeamBoundary ? seamContext?.fadeInHandledBySeam : false,
            isCompSegment: true,
            collector,
          }
        : undefined;

      this.scheduleClipSource(
        segmentClip,
        segmentStartTime,
        0,
        {
          fadeInSec: segment.usesClipFadeIn ? undefined : crossfadeInBars * secondsPerBar,
          fadeOutSec: segment.usesClipFadeOut ? undefined : segment.fadeOutBars * secondsPerBar,
        },
        segmentSeamContext,
      );
    }

    if (!seamContext?.collector && collector && collector.length > 0 && !this.isOfflineRendering) {
      this.scheduledClipTailBySlot.set(slotKey, collector);
      this.audibleClipBySlot.set(slotKey, collector);
    }
  }

  /**
   * `positionOffsetSeconds` is how far into the clip the transport position
   * already is when the source is (re)started — 0 for the normal start-bar
   * trigger, and `position - clipStart` for seek/resume re-triggers. The
   * clip's own `offsetSteps` trim is applied first, so both compose.
   *
   * Phase 10A: a clip that belongs to a take group carrying comp regions is
   * scheduled as its segments instead of as one whole source.
   */
  private playAudioClipWithFades(
    clip: PlaylistClip,
    startTime: number,
    positionOffsetSeconds = 0,
    seamContext?: ClipSeamScheduleContext,
  ) {
    const compSegments = this.resolveCompSegmentsForClip(clip);
    if (compSegments) {
      this.scheduleCompClipSegments(clip, compSegments, startTime, positionOffsetSeconds, seamContext);
      return;
    }
    this.scheduleClipSource(clip, startTime, positionOffsetSeconds, undefined, seamContext);
  }

  /**
   * Starts one source for `clip` — the single-source path every audio clip has
   * always used, and the per-segment path a comp region reuses.
   *
   * `envelope` pins a side's fade explicitly (in seconds, equal-power) instead
   * of deriving it from the clip's `fadeInBars`/`fadeOutBars`. An explicit `0`
   * still applies the 2 ms click guard, because a hard start on a non-zero
   * sample is a click, not an edit.
   */
  private scheduleClipSource(
    clip: PlaylistClip,
    startTime: number,
    positionOffsetSeconds = 0,
    envelope?: { fadeInSec?: number; fadeOutSec?: number },
    seamContext?: ClipSeamScheduleContext,
  ) {
    if (!this.ctx) return;
    if (!this.isAudioClipChannelAudible(clip)) return;
    const buf = clip.audioBufferId ? this.sampleBuffers.get(clip.audioBufferId) : null;
    if (!buf) return;

    if (!Number.isFinite(clip.lengthBars) || clip.lengthBars <= 0) return;

    const safeBpm = Number.isFinite(this.bpm) && this.bpm > 0 ? this.bpm : 120;
    const secondsPerStep = beatsToSeconds(stepsToBeats(1), safeBpm);

    // Phase 1F: a clip's bar length converts through the resolved project
    // meter, so a 3/4 audio clip lasts 12 steps (not 16) per declared bar.
    const clipDurationSec = clip.lengthBars * this.secondsPerBarAt(safeBpm);
    if (!Number.isFinite(clipDurationSec) || clipDurationSec <= 0.0005) return;

    const rate = Number.isFinite(clip.timeStretchRate) && (clip.timeStretchRate ?? 1) > 0 ? (clip.timeStretchRate ?? 1) : 1;

    // Distinguish timeline time (clip/transport position) from buffer time (source content).
    // Trim and seek offsets are timeline quantities; they must be scaled by the playback
    // rate to obtain the source-buffer offset. The remaining audible duration is the
    // smaller of the clip's remaining timeline window and the remaining buffer content.
    const trimOffsetTimelineSec = Math.max(0, (clip.offsetSteps || 0) * secondsPerStep);
    const elapsedTimelineSec = Math.max(0, positionOffsetSeconds);

    const totalOffsetTimelineSec = trimOffsetTimelineSec + elapsedTimelineSec;
    const bufferOffsetSec = totalOffsetTimelineSec * rate;

    if (!Number.isFinite(bufferOffsetSec) || bufferOffsetSec >= buf.duration) return;

    const remainingTimelineSec = clipDurationSec - elapsedTimelineSec;
    if (!Number.isFinite(remainingTimelineSec) || remainingTimelineSec <= 0.0005) return;

    const remainingBufferSec = remainingTimelineSec * rate;
    const availableBufferSec = buf.duration - bufferOffsetSec;
    const actualDurationBufferSec = Math.min(availableBufferSec, remainingBufferSec);
    if (!Number.isFinite(actualDurationBufferSec) || actualDurationBufferSec <= 0) return;

    const effectiveDuration = actualDurationBufferSec / rate;
    if (!Number.isFinite(effectiveDuration) || effectiveDuration <= 0.0005) return;

    const source = this.ctx.createBufferSource();
    source.buffer = buf;

    // Pitch shift / Playback rate
    if (clip.pitchShiftSemitones) {
      source.detune.setValueAtTime(clip.pitchShiftSemitones * 100, startTime);
    }
    source.playbackRate.setValueAtTime(rate, startTime);

    const gainNode = this.ctx.createGain();

    // Safe fade envelope calculation: in and out cannot invert or exceed half duration
    const maxFade = effectiveDuration / 2;
    const secondsPerBar = this.secondsPerBarAt(safeBpm);
    const rawClipFadeInSec = Math.max(0, (clip.fadeInBars || 0) * secondsPerBar);
    const adjustedClipFadeInSec =
      seamContext?.originWrapId !== null && seamContext?.originWrapId !== undefined && elapsedTimelineSec > 0
        ? Math.max(0, rawClipFadeInSec - elapsedTimelineSec)
        : rawClipFadeInSec;
    const requestedFadeIn = envelope?.fadeInSec !== undefined
      ? Math.max(0, envelope.fadeInSec)
      : adjustedClipFadeInSec;
    const requestedFadeOut = envelope?.fadeOutSec !== undefined
      ? Math.max(0, envelope.fadeOutSec)
      : Math.max(0, (clip.fadeOutBars || 0) * secondsPerBar);

    const minMicroFade = Math.min(0.002, maxFade);
    const fadeInSec = seamContext?.fadeInHandledBySeam && !(requestedFadeIn > 0)
      ? 0
      : Math.min(maxFade, requestedFadeIn > 0 ? requestedFadeIn : minMicroFade);
    const fadeOutSec = Math.min(maxFade, requestedFadeOut > 0 ? requestedFadeOut : minMicroFade);
    // Phase 10A: a comp crossfade is an equal-power blend, so each side of the
    // seam follows sin/cos instead of the clip fade's exponential dB ramp.
    const equalPowerIn = envelope?.fadeInSec !== undefined;
    const equalPowerOut = envelope?.fadeOutSec !== undefined;

    const t0 = startTime;
    const t1 = startTime + fadeInSec;
    const t2 = Math.max(t1, startTime + effectiveDuration - fadeOutSec);
    const t3 = startTime + effectiveDuration;

    let mixerTrackId = Math.max(1, Math.floor(clip.trackIndex) + 1);
    let baseGain = 1.0;
    let clipChannel: Channel | undefined;
    if (clip.channelId) {
      const ch = this.activeChannels.find(c => c.id === clip.channelId);
      if (ch) {
        if (!this.isChannelAudibleInTake(ch)) return;
        clipChannel = ch;
        if (Number.isFinite(ch.mixerTrackId)) {
          mixerTrackId = ch.mixerTrackId;
        }
        if (Number.isFinite(ch.volume)) {
          baseGain = Math.max(0, ch.volume);
        }
      }
    }

    if (clip.audioMixerTrackId === 0 && !clipChannel) mixerTrackId = 0;

    const effectiveBaseVolume = baseGain > 1e-4 ? baseGain : 1.0;
    const peakGain = Math.max(0.0001, effectiveBaseVolume);
    if (equalPowerIn && fadeInSec > 0.0001) {
      gainNode.gain.setValueAtTime(0, t0);
      gainNode.gain.setValueCurveAtTime(createEqualPowerFadeCurve('in', peakGain), t0, fadeInSec);
    } else if (fadeInSec > 0.0001) {
      gainNode.gain.setValueAtTime(0.0001, t0);
      gainNode.gain.exponentialRampToValueAtTime(peakGain, t1);
    } else {
      gainNode.gain.setValueAtTime(peakGain, t0);
    }

    // The fade-out curve sits at [t2, t3], so no other event may be scheduled
    // there. Without an equal-power fade-out the value must still be pinned back
    // to peak at t2: otherwise the exponential ramp below would interpolate all
    // the way from the previous event (the fade-in curve) and the phrase would
    // keep decaying for its whole length.
    if (t2 > t1 && !equalPowerOut) {
      gainNode.gain.setValueAtTime(peakGain, t2);
    }

    if (fadeOutSec > 0.0001 && t3 > t2) {
      if (equalPowerOut) {
        gainNode.gain.setValueCurveAtTime(createEqualPowerFadeCurve('out', peakGain), t2, fadeOutSec);
      } else {
        gainNode.gain.exponentialRampToValueAtTime(0.0001, t3);
      }
    }

    source.connect(gainNode);

    // Phase 17 — dedicated per-instance clip-gain stage, inserted AFTER the
    // fade envelope (gainNode) and BEFORE the seam/trim stages. Keeping it a
    // separate node means the fade curves, equal-power comp crossfades and
    // Phase 16B seam ramps scheduled on their own params are never rewritten
    // by a gain edit, and a legacy unity-gain clip in an offline render keeps
    // exactly the graph it had before Phase 17 (no stage node at 0 dB). Live
    // instances always carry the stage — even at unity — so a gain edit can
    // ramp an already-scheduled clip via `rampChangedClipGains` instead of
    // restarting its source. The multiplier is the single contract in
    // `clipGain.ts`; a missing gainDb resolves to exactly 1.
    const clipGainLinear = clipGainDbToLinear(clip.gainDb);
    let clipLevelGainNode: GainNode | null = null;
    if ((clipGainLinear !== 1 || !this.isOfflineRendering) && typeof this.ctx.createGain === 'function') {
      clipLevelGainNode = this.ctx.createGain();
      this.applyGainToNode(clipLevelGainNode, clipGainLinear, startTime);
    }

    const seamGainNode = !this.isOfflineRendering && typeof this.ctx.createGain === 'function'
      ? this.ctx.createGain()
      : null;
    let activeRamp = STEADY_UNITY_SEAM_RAMP;
    let postEnvelopeNode: AudioNode = gainNode;
    if (clipLevelGainNode) {
      gainNode.connect(clipLevelGainNode);
      postEnvelopeNode = clipLevelGainNode;
    }
    if (seamGainNode) {
      if (seamContext?.seamFadeInSec && seamContext.seamFadeInSec >= MIN_SONG_LOOP_SEAM_FADE_SECONDS) {
        activeRamp = scheduleSeamFadeIn(seamGainNode.gain, startTime, seamContext.seamFadeInSec);
      } else {
        this.applyGainToNode(seamGainNode, 1, startTime);
      }
      postEnvelopeNode.connect(seamGainNode);
      postEnvelopeNode = seamGainNode;
    }

    const mixer = this.getOrCreateMixerChannel(mixerTrackId);
    const clipDestination = clipChannel
      ? this.getOrCreateChannelPanner(clipChannel, startTime)
      : null;

    let clipTrimGainNode: GainNode | null = null;
    if (clipChannel && typeof this.ctx.createGain === 'function') {
      clipTrimGainNode = this.ctx.createGain();
      if (baseGain <= 1e-4) {
        this.applyGainToNode(clipTrimGainNode, 0, startTime);
      }
      postEnvelopeNode.connect(clipTrimGainNode);
      clipTrimGainNode.connect(clipDestination ?? mixer.input);
      if (!this.activeClipSourceChannels) {
        this.activeClipSourceChannels = new Map();
      }
      if (!this.activeClipChannelVolumes) {
        this.activeClipChannelVolumes = new Map();
      }
      this.activeClipSourceChannels.set(source, clipChannel.id);
      this.activeClipChannelVolumes.set(source, {
        channelId: clipChannel.id,
        baseVolume: effectiveBaseVolume,
        gainNode: clipTrimGainNode,
      });
    } else {
      postEnvelopeNode.connect(clipDestination ?? mixer.input);
    }

    source.start(startTime, bufferOffsetSec, actualDurationBufferSec);
    source.stop(startTime + effectiveDuration);

    // Keep the take's playlist audio under transport control: pause, seek and
    // stop cancel it instead of letting it keep playing as zombie audio.
    this.activeClipSources.add(source);
    const laneIndex = Number.isFinite(clip.trackIndex) ? Math.floor(clip.trackIndex) : null;
    if (laneIndex !== null) {
      this.activeClipSourceLanes.set(source, laneIndex);
    }
    if (!this.isOfflineRendering) {
      const slotKey = seamContext?.slotKey ?? this.resolveClipSeamSlotKey(clip);
      const instance: SongLoopClipInstance = {
        instanceId: this.nextClipInstanceId++,
        source,
        clipId: slotKey,
        trackIndex: laneIndex,
        channelId: clipChannel?.id ?? clip.channelId ?? null,
        startAudioTime: startTime,
        naturalEndAudioTime: startTime + effectiveDuration,
        effectivePlaybackRate: rate,
        clipGainNode: gainNode,
        clipLevelGainNode,
        seamGainNode,
        clipTrimGainNode,
        originWrapId: seamContext?.originWrapId ?? null,
        isCompSegment: Boolean(seamContext?.isCompSegment),
        claimedByWrapId: null,
        activeRamp,
        retireAtAudioTime: Number.POSITIVE_INFINITY,
        retired: false,
      };
      this.activeClipInstances.set(source, instance);
      if (seamContext?.collector) {
        seamContext.collector.push(instance);
      } else {
        this.scheduledClipTailBySlot.set(slotKey, [instance]);
        this.audibleClipBySlot.set(slotKey, [instance]);
      }
    }
    source.addEventListener('ended', () => {
      this.retireClipSourceInstance(source, this.ctx?.currentTime ?? 0, true);
    }, { once: true });
  }

  private resolveClipSeamSlotKey(clip: PlaylistClip): string {
    return clip.id || `__clip_${Math.floor(clip.trackIndex)}_${clip.startBar}_${clip.audioBufferId ?? ''}`;
  }

  private previewClipEffectiveDuration(clip: PlaylistClip, positionOffsetSeconds: number): number {
    const buf = clip.audioBufferId ? this.sampleBuffers.get(clip.audioBufferId) : null;
    if (!buf || !Number.isFinite(clip.lengthBars) || clip.lengthBars <= 0) return 0;
    const safeBpm = Number.isFinite(this.bpm) && this.bpm > 0 ? this.bpm : 120;
    const secondsPerStep = beatsToSeconds(stepsToBeats(1), safeBpm);
    const clipDurationSec = clip.lengthBars * this.secondsPerBarAt(safeBpm);
    if (!Number.isFinite(clipDurationSec) || clipDurationSec <= MIN_SONG_LOOP_SEAM_FADE_SECONDS) return 0;
    const rate = Number.isFinite(clip.timeStretchRate) && (clip.timeStretchRate ?? 1) > 0
      ? (clip.timeStretchRate ?? 1)
      : 1;
    const trimOffsetTimelineSec = Math.max(0, (clip.offsetSteps || 0) * secondsPerStep);
    const elapsedTimelineSec = Math.max(0, positionOffsetSeconds);
    const bufferOffsetSec = (trimOffsetTimelineSec + elapsedTimelineSec) * rate;
    if (!Number.isFinite(bufferOffsetSec) || bufferOffsetSec >= buf.duration) return 0;
    const remainingTimelineSec = clipDurationSec - elapsedTimelineSec;
    if (!Number.isFinite(remainingTimelineSec) || remainingTimelineSec <= MIN_SONG_LOOP_SEAM_FADE_SECONDS) return 0;
    const actualDurationBufferSec = Math.min(buf.duration - bufferOffsetSec, remainingTimelineSec * rate);
    if (!Number.isFinite(actualDurationBufferSec) || actualDurationBufferSec <= 0) return 0;
    const effectiveDuration = actualDurationBufferSec / rate;
    return Number.isFinite(effectiveDuration) && effectiveDuration > MIN_SONG_LOOP_SEAM_FADE_SECONDS
      ? effectiveDuration
      : 0;
  }

  private consumeWrapHandledClipStart(unwrappedStep: number | undefined, slotKey: string): boolean {
    if (unwrappedStep === undefined || this.isOfflineRendering) return false;
    const entry = this.wrapScheduledStartsByUnwrappedStep.get(unwrappedStep);
    if (!entry || !entry.clipIds.has(slotKey)) return false;
    entry.clipIds.delete(slotKey);
    if (entry.clipIds.size === 0) {
      this.wrapScheduledStartsByUnwrappedStep.delete(unwrappedStep);
    }
    return true;
  }

  private removeInstanceFromSlotMap(
    slotMap: Map<string, SongLoopClipInstance[]>,
    instance: SongLoopClipInstance,
  ): void {
    const existing = slotMap.get(instance.clipId);
    if (!existing) return;
    const filtered = existing.filter(candidate => candidate !== instance);
    if (filtered.length === 0) {
      slotMap.delete(instance.clipId);
    } else if (filtered.length !== existing.length) {
      slotMap.set(instance.clipId, filtered);
    }
  }

  private retireClipSourceInstance(
    source: AudioBufferSourceNode,
    now: number,
    fromEndedEvent = false,
  ): void {
    const instance = this.activeClipInstances.get(source);
    if (!fromEndedEvent) {
      try { source.stop(); } catch (_) { /* already inactive */ }
    }
    this.cleanupClipChannelVolume(source);
    this.activeClipSources.delete(source);
    this.activeClipSourceLanes.delete(source);
    if (!instance) return;

    this.activeClipInstances.delete(source);
    if (!instance.retired) {
      instance.retired = true;
      if (instance.seamGainNode) {
        const seamParam = instance.seamGainNode.gain as Partial<AudioParam> | undefined;
        if (typeof seamParam?.cancelScheduledValues === 'function') {
          try { seamParam.cancelScheduledValues(0); } catch (_) {}
        }
        this.applyGainToNode(instance.seamGainNode, 0, now);
        try { instance.seamGainNode.disconnect?.(); } catch (_) {}
      }
      try { instance.clipTrimGainNode?.disconnect?.(); } catch (_) {}
      try { instance.clipLevelGainNode?.disconnect?.(); } catch (_) {}
      try { instance.clipGainNode.disconnect?.(); } catch (_) {}
      try { source.disconnect?.(); } catch (_) {}
    }

    for (let i = this.pendingClipRetirements.length - 1; i >= 0; i -= 1) {
      if (this.pendingClipRetirements[i].instance === instance) {
        this.pendingClipRetirements.splice(i, 1);
      }
    }
    this.removeInstanceFromSlotMap(this.scheduledClipTailBySlot, instance);
    this.removeInstanceFromSlotMap(this.audibleClipBySlot, instance);
  }

  private flushPendingClipRetirements(now: number): void {
    if (!this.pendingClipRetirements.length) return;
    for (let i = this.pendingClipRetirements.length - 1; i >= 0; i -= 1) {
      const pending = this.pendingClipRetirements[i];
      if (now >= pending.retireAtAudioTime - 1e-6) {
        this.pendingClipRetirements.splice(i, 1);
        this.retireClipSourceInstance(pending.instance.source, now);
      }
    }
  }

  private resetSongLoopClipSeamState(): void {
    this.activeClipInstances.clear();
    this.scheduledClipTailBySlot.clear();
    this.audibleClipBySlot.clear();
    this.pendingSongLoopWrapsOrder = [];
    this.pendingSongLoopWrapPlans.clear();
    this.pendingClipRetirements = [];
    this.wrapScheduledStartsByUnwrappedStep.clear();
  }

  private handleSongLoopWrapScheduled(event: SongLoopWrapEvent): void {
    if (!this.ctx || this.activePlayMode !== 'song') return;
    if (this.pendingSongLoopWrapPlans.has(event.wrapId)) return;

    const now = this.ctx.currentTime;
    this.flushPendingClipRetirements(now);

    const safeBpm = Number.isFinite(this.bpm) && this.bpm > 0 ? this.bpm : 120;
    const secondsPerStep = beatsToSeconds(stepsToBeats(1), safeBpm);
    const secondsPerBar = this.secondsPerBarAt(safeBpm);
    const stepsBar = this.currentStepsPerBar;
    const wrapAudioTime = event.wrapAudioTime;
    const loopStartStep = event.loopStartStep;
    const loopDurationSec = (event.loopEndStep - event.loopStartStep) * secondsPerStep;
    if (!(loopDurationSec > 0) || !(secondsPerBar > 0)) return;

    // 1. Gather latest scheduled unclaimed instances from `scheduledClipTailBySlot` grouped by lane.
    const tailByLane = new Map<number, Array<{ slotKey: string; instance: SongLoopClipInstance }>>();
    for (const [slotKey, instances] of this.scheduledClipTailBySlot.entries()) {
      for (const instance of instances) {
        if (instance.retired || instance.claimedByWrapId !== null || instance.originWrapId === event.wrapId) continue;
        const lane = instance.trackIndex !== null && Number.isFinite(instance.trackIndex)
          ? Math.floor(instance.trackIndex)
          : 0;
        let bucket = tailByLane.get(lane);
        if (!bucket) {
          bucket = [];
          tailByLane.set(lane, bucket);
        }
        bucket.push({ slotKey, instance });
      }
    }

    // 2. Gather audible incoming Playlist audio clips spanning or starting at `loopStartStep`, grouped by lane.
    interface IncomingWrapClipSpec {
      readonly clip: PlaylistClip;
      readonly slotKey: string;
      readonly clipStartStep: number;
      readonly positionOffsetSeconds: number;
      readonly firstAudibleDurationSec: number;
    }
    const incomingByLane = new Map<number, IncomingWrapClipSpec[]>();
    for (const clip of this.activeClips) {
      if (clip.type !== 'audio' || clip.mute) continue;
      if (this.isPlaylistLaneMuted(clip)) continue;
      if (this.isClipTakeInactive(clip)) continue;
      if (!this.isAudioClipChannelAudible(clip)) continue;
      if (!Number.isFinite(clip.startBar) || !Number.isFinite(clip.lengthBars) || clip.lengthBars <= 0) continue;

      const clipStartStep = clip.startBar * stepsBar;
      const clipEndStep = clipStartStep + clip.lengthBars * stepsBar;
      if (clipStartStep > loopStartStep + 1e-6 || clipEndStep <= loopStartStep + 1e-6) continue;

      const positionOffsetSeconds = Math.max(0, (loopStartStep - clipStartStep) * secondsPerStep);
      const compSegments = this.resolveCompSegmentsForClip(clip);
      let firstAudibleDurationSec = 0;

      if (compSegments) {
        const elapsedBars = positionOffsetSeconds / secondsPerBar;
        if (compSegments.length === 0) continue;
        if (elapsedBars <= 1e-6) {
          for (const segment of compSegments) {
            if (segment.startBar <= 1e-6 && segment.endBar > 1e-6) {
              const segClip: PlaylistClip = {
                ...clip,
                startBar: clip.startBar + segment.startBar,
                lengthBars: segment.endBar - segment.startBar,
                offsetSteps: (clip.offsetSteps || 0) + segment.startBar * stepsBar,
              };
              firstAudibleDurationSec = Math.max(
                firstAudibleDurationSec,
                this.previewClipEffectiveDuration(segClip, 0),
              );
            }
          }
        } else {
          // Deferred mid-group phrase-comped wrap: preserve scheduleCompClipSegments(elapsedBars > 0)
          // semantics by previewing only the spanning segment.
          for (const segment of compSegments) {
            if (elapsedBars >= segment.startBar && elapsedBars < segment.endBar) {
              const consumedBars = Math.max(0, elapsedBars - segment.startBar);
              const segClip: PlaylistClip = {
                ...clip,
                startBar: clip.startBar + segment.startBar + consumedBars,
                lengthBars: segment.endBar - segment.startBar - consumedBars,
                offsetSteps: (clip.offsetSteps || 0) + (segment.startBar + consumedBars) * stepsBar,
              };
              firstAudibleDurationSec = this.previewClipEffectiveDuration(segClip, 0);
              break;
            }
          }
          if (firstAudibleDurationSec <= MIN_SONG_LOOP_SEAM_FADE_SECONDS) continue;
        }
      } else {
        firstAudibleDurationSec = this.previewClipEffectiveDuration(clip, positionOffsetSeconds);
        if (firstAudibleDurationSec <= MIN_SONG_LOOP_SEAM_FADE_SECONDS) continue;
      }

      const lane = Number.isFinite(clip.trackIndex) ? Math.floor(clip.trackIndex) : 0;
      let laneSpecs = incomingByLane.get(lane);
      if (!laneSpecs) {
        laneSpecs = [];
        incomingByLane.set(lane, laneSpecs);
      }
      laneSpecs.push({
        clip,
        slotKey: this.resolveClipSeamSlotKey(clip),
        clipStartStep,
        positionOffsetSeconds,
        firstAudibleDurationSec,
      });
    }

    const incomingInstances: SongLoopClipInstance[] = [];
    const outgoingRetirements: Array<{ readonly instance: SongLoopClipInstance; readonly retireAtAudioTime: number }> = [];
    const previousTailSlots = new Map<string, SongLoopClipInstance[] | undefined>();
    const snapshotTailSlot = (slotKey: string) => {
      if (previousTailSlots.has(slotKey)) return;
      const existing = this.scheduledClipTailBySlot.get(slotKey);
      previousTailSlots.set(slotKey, existing ? existing.slice() : undefined);
    };
    const handledClipIdsAtLoopStart = new Set<string>();

    const allLanes = new Set<number>([...tailByLane.keys(), ...incomingByLane.keys()]);
    for (const lane of allLanes) {
      const laneTail = tailByLane.get(lane) ?? [];
      const laneIncoming = incomingByLane.get(lane) ?? [];

      const outgoingAcrossW = laneTail.filter(
        item =>
          item.instance.startAudioTime < wrapAudioTime - 1e-6
          && item.instance.naturalEndAudioTime > wrapAudioTime + MIN_SONG_LOOP_SEAM_FADE_SECONDS,
      );
      const postWrapFuture = laneTail.filter(
        item => item.instance.startAudioTime >= wrapAudioTime - 1e-6,
      );
      const incomingAtW = laneIncoming.filter(
        spec => spec.firstAudibleDurationSec > MIN_SONG_LOOP_SEAM_FADE_SECONDS,
      );

      let fadeDuration = 0;
      if (outgoingAcrossW.length > 0 && incomingAtW.length > 0) {
        fadeDuration = computeLaneCrossfadeDuration({
          loopDurationSeconds: loopDurationSec,
          outgoingRemainingSeconds: outgoingAcrossW.map(
            item => item.instance.naturalEndAudioTime - wrapAudioTime,
          ),
          incomingEffectiveDurations: incomingAtW.map(spec => spec.firstAudibleDurationSec),
        });

        for (const item of outgoingAcrossW) {
          snapshotTailSlot(item.slotKey);
          if (fadeDuration > 0 && item.instance.seamGainNode) {
            item.instance.activeRamp = scheduleSeamFadeOut(
              item.instance.seamGainNode.gain,
              item.instance.activeRamp,
              wrapAudioTime,
              fadeDuration,
              now,
            );
          }
          item.instance.claimedByWrapId = event.wrapId;
          outgoingRetirements.push({
            instance: item.instance,
            retireAtAudioTime: wrapAudioTime + fadeDuration + SONG_LOOP_SEAM_RETIRE_MARGIN_SECONDS,
          });
          this.removeInstanceFromSlotMap(this.scheduledClipTailBySlot, item.instance);
        }
      } else if (outgoingAcrossW.length > 0 && incomingAtW.length === 0) {
        fadeDuration = computeLaneSilentTargetFadeDuration({
          loopDurationSeconds: loopDurationSec,
          outgoingPreBoundaryDurations: outgoingAcrossW.map(item =>
            Math.max(0, wrapAudioTime - Math.max(now, item.instance.startAudioTime)),
          ),
        });

        for (const item of outgoingAcrossW) {
          snapshotTailSlot(item.slotKey);
          if (fadeDuration > 0 && item.instance.seamGainNode) {
            const fadeStart = Math.max(now, wrapAudioTime - fadeDuration);
            const effectiveFadeDur = Math.max(MIN_SONG_LOOP_SEAM_FADE_SECONDS, wrapAudioTime - fadeStart);
            item.instance.activeRamp = scheduleSeamFadeOut(
              item.instance.seamGainNode.gain,
              item.instance.activeRamp,
              fadeStart,
              effectiveFadeDur,
              now,
            );
          }
          item.instance.claimedByWrapId = event.wrapId;
          outgoingRetirements.push({
            instance: item.instance,
            retireAtAudioTime: wrapAudioTime + SONG_LOOP_SEAM_RETIRE_MARGIN_SECONDS,
          });
          this.removeInstanceFromSlotMap(this.scheduledClipTailBySlot, item.instance);
        }
      }

      for (const item of postWrapFuture) {
        snapshotTailSlot(item.slotKey);
        item.instance.claimedByWrapId = event.wrapId;
        outgoingRetirements.push({
          instance: item.instance,
          retireAtAudioTime: wrapAudioTime,
        });
        this.removeInstanceFromSlotMap(this.scheduledClipTailBySlot, item.instance);
      }

      for (const spec of laneIncoming) {
        snapshotTailSlot(spec.slotKey);
        const collector: SongLoopClipInstance[] = [];
        const hasAudioAtW = spec.firstAudibleDurationSec > MIN_SONG_LOOP_SEAM_FADE_SECONDS;
        this.playAudioClipWithFades(spec.clip, wrapAudioTime, spec.positionOffsetSeconds, {
          originWrapId: event.wrapId,
          slotKey: spec.slotKey,
          seamFadeInSec: hasAudioAtW ? fadeDuration : 0,
          fadeInHandledBySeam: fadeDuration > 0 && hasAudioAtW,
          collector,
        });
        if (collector.length > 0) {
          this.scheduledClipTailBySlot.set(spec.slotKey, collector);
          incomingInstances.push(...collector);
        }
        if (Math.abs(spec.clipStartStep - loopStartStep) <= 1e-6) {
          handledClipIdsAtLoopStart.add(spec.slotKey);
        }
      }
    }

    if (handledClipIdsAtLoopStart.size > 0) {
      this.wrapScheduledStartsByUnwrappedStep.set(event.unwrappedStep, {
        wrapId: event.wrapId,
        clipIds: handledClipIdsAtLoopStart,
      });
    }

    const plan: PendingSongLoopWrapPlan = {
      event,
      incomingInstances,
      outgoingRetirements,
      previousTailSlots,
    };
    this.pendingSongLoopWrapPlans.set(event.wrapId, plan);
    this.pendingSongLoopWrapsOrder.push(event);
  }

  private handleSongLoopBoundary(event: SongLoopWrapEvent): void {
    const orderIdx = this.pendingSongLoopWrapsOrder.findIndex(item => item.wrapId === event.wrapId);
    if (orderIdx !== -1) {
      this.pendingSongLoopWrapsOrder.splice(orderIdx, 1);
    }
    const plan = this.pendingSongLoopWrapPlans.get(event.wrapId);
    this.pendingSongLoopWrapPlans.delete(event.wrapId);

    for (const [unwrappedStep, handled] of this.wrapScheduledStartsByUnwrappedStep.entries()) {
      if (unwrappedStep < event.unwrappedStep && handled.wrapId !== event.wrapId) {
        this.wrapScheduledStartsByUnwrappedStep.delete(unwrappedStep);
      }
    }

    const now = this.ctx?.currentTime ?? event.wrapAudioTime;
    if (plan) {
      const groupedIncoming = new Map<string, SongLoopClipInstance[]>();
      for (const inst of plan.incomingInstances) {
        if (inst.retired) continue;
        let list = groupedIncoming.get(inst.clipId);
        if (!list) {
          list = [];
          groupedIncoming.set(inst.clipId, list);
        }
        list.push(inst);
      }
      for (const [slotKey, list] of groupedIncoming.entries()) {
        this.audibleClipBySlot.set(slotKey, list);
      }

      for (const outgoing of plan.outgoingRetirements) {
        if (outgoing.instance.retired) continue;
        outgoing.instance.retireAtAudioTime = outgoing.retireAtAudioTime;
        this.pendingClipRetirements.push({
          instance: outgoing.instance,
          retireAtAudioTime: outgoing.retireAtAudioTime,
        });
      }
    }

    this.flushPendingClipRetirements(now);
  }

  private cancelSongLoopWrapInternal(wrapId: number, now: number): void {
    const orderIdx = this.pendingSongLoopWrapsOrder.findIndex(item => item.wrapId === wrapId);
    if (orderIdx !== -1) {
      this.pendingSongLoopWrapsOrder.splice(orderIdx, 1);
    }
    const plan = this.pendingSongLoopWrapPlans.get(wrapId);
    this.pendingSongLoopWrapPlans.delete(wrapId);

    for (const [unwrappedStep, handled] of this.wrapScheduledStartsByUnwrappedStep.entries()) {
      if (handled.wrapId === wrapId) {
        this.wrapScheduledStartsByUnwrappedStep.delete(unwrappedStep);
      }
    }

    if (!plan) return;

    // 1. Cancel and immediately disconnect/mute all unused future incoming instances.
    for (const incoming of plan.incomingInstances) {
      this.retireClipSourceInstance(incoming.source, now);
    }

    // 2. Restore outgoing instances claimed by this wrap and cancel any active/scheduled seam fade.
    for (const outgoing of plan.outgoingRetirements) {
      const inst = outgoing.instance;
      if (inst.claimedByWrapId === wrapId) {
        inst.claimedByWrapId = null;
      }
      if (!inst.retired && inst.seamGainNode) {
        inst.activeRamp = cancelSeamFadeToUnity(inst.seamGainNode.gain, inst.activeRamp, now);
      }
    }

    // 3. Restore `scheduledClipTailBySlot` cleanly even if wraps are cancelled out of order.
    for (const [slotKey, prevValue] of plan.previousTailSlots.entries()) {
      const survivingPrev = prevValue?.filter(inst => !inst.retired);
      const nextValue = survivingPrev && survivingPrev.length > 0 ? survivingPrev : undefined;

      // Check if a later still-pending wrap already took ownership of `slotKey`; if so,
      // re-link that later wrap's `previousTailSlots` entry rather than overwriting the current head.
      let handedToLaterWrap = false;
      for (let i = orderIdx; i < this.pendingSongLoopWrapsOrder.length; i += 1) {
        const laterPlan = this.pendingSongLoopWrapPlans.get(this.pendingSongLoopWrapsOrder[i].wrapId);
        if (laterPlan && laterPlan.previousTailSlots.has(slotKey)) {
          laterPlan.previousTailSlots.set(slotKey, nextValue);
          handedToLaterWrap = true;
          break;
        }
      }
      if (!handedToLaterWrap) {
        if (nextValue) {
          this.scheduledClipTailBySlot.set(slotKey, nextValue);
        } else {
          this.scheduledClipTailBySlot.delete(slotKey);
        }
      }
    }
  }

  private handleSongLoopWrapCancelled(event: SongLoopWrapCancelledEvent): void {
    const now = this.ctx?.currentTime ?? 0;
    this.cancelSongLoopWrapInternal(event.wrapId, now);
    this.flushPendingClipRetirements(now);
  }

  private reconcilePendingSongLoopWrapsForLiveStateEdit(): void {
    if (!this.ctx || !this.isPlaying || this.activePlayMode !== 'song') return;
    if (this.pendingSongLoopWrapsOrder.length === 0) return;

    const now = this.ctx.currentTime;
    // Flush any boundary whose audio time already elapsed before re-planning remaining future wraps.
    while (
      this.pendingSongLoopWrapsOrder.length > 0
      && this.pendingSongLoopWrapsOrder[0].wrapAudioTime <= now + 1e-12
    ) {
      this.handleSongLoopBoundary(this.pendingSongLoopWrapsOrder[0]);
    }

    const futureWraps = this.pendingSongLoopWrapsOrder.slice();
    if (futureWraps.length === 0) return;

    for (let i = futureWraps.length - 1; i >= 0; i -= 1) {
      this.cancelSongLoopWrapInternal(futureWraps[i].wrapId, now);
    }
    for (const wrapEvent of futureWraps) {
      this.handleSongLoopWrapScheduled(wrapEvent);
    }
  }

  /**
   * Read-only diagnostic metrics for Stage 2 lookahead/retention verification.
   */
  public getSongLoopSeamMetrics(): SongLoopSeamMetrics {
    const now = this.ctx?.currentTime ?? 0;
    let audibleInstances = 0;
    let futureInstances = 0;
    const retiringSet = new Set<SongLoopClipInstance>(
      this.pendingClipRetirements.map(entry => entry.instance),
    );
    const activeSlotSet = new Set<string>();

    for (const instance of this.activeClipInstances.values()) {
      if (instance.retired) continue;
      activeSlotSet.add(instance.clipId);
      if (instance.startAudioTime > now + 1e-9) {
        futureInstances += 1;
      } else if (!retiringSet.has(instance) && now < instance.naturalEndAudioTime) {
        audibleInstances += 1;
      }
    }

    const safeBpm = Number.isFinite(this.bpm) && this.bpm > 0 ? this.bpm : 120;
    const stepDurationSeconds = beatsToSeconds(stepsToBeats(1), safeBpm);
    const songLoop = this.resolveSongLoopStepRange();
    const lookAheadSeconds =
      (this.transport as unknown as { lookAheadSeconds?: number } | null)?.lookAheadSeconds
      ?? DEFAULT_TRANSPORT_LOOKAHEAD_SECONDS;
    const loopDurationSeconds = songLoop
      ? (songLoop.endStep - songLoop.startStep) * stepDurationSeconds
      : 0;
    const lookaheadWrapBound = loopDurationSeconds > 0
      ? computeLookaheadPendingWrapBound(lookAheadSeconds, stepDurationSeconds, loopDurationSeconds)
      : 0;
    const audibleSlotCount = Math.max(this.audibleClipBySlot.size, activeSlotSet.size);

    return {
      connectedInstances: this.activeClipInstances.size,
      audibleInstances,
      futureInstances,
      retiringInstances: this.pendingClipRetirements.length,
      pendingWrapCount: this.pendingSongLoopWrapPlans.size,
      scheduledTailSlotCount: this.scheduledClipTailBySlot.size,
      audibleSlotCount,
      lookaheadWrapBound,
      conservativeConnectedBound: computeConservativeConnectedInstanceBound(
        lookaheadWrapBound,
        audibleSlotCount,
      ),
    };
  }

  /** Render a whole-pattern lane's actual window, before the shared master stage.
   * Automation keeps its absolute phase; source clips remain (bounce is additive).
   */
  public async bouncePlaylistLaneToAudioClip(
    channels: Channel[], clips: PlaylistClip[], patterns: Pattern[], mixerTracks: MixerTrack[],
    playlistTracks: PlaylistTrack[], laneIndex: number, bpm: number
  ): Promise<{ buffer: AudioBuffer; waveform: number[]; startBar: number; lengthBars: number }> {
    const safeBpm = Math.max(20, Math.min(300, Number(bpm) || 120));
    const secondsPerBar = this.secondsPerBarAt(safeBpm);
    const material = clips.filter(c => c.trackIndex === laneIndex && c.type !== 'automation'
      && Number.isFinite(c.startBar) && c.startBar >= 0 && Number.isFinite(c.lengthBars) && c.lengthBars > 0);
    if (!material.length) throw new Error('Nothing to bounce on this lane.');
    const startBar = Math.min(...material.map(c => c.startBar));
    const endBar = Math.max(...material.map(c => c.startBar + c.lengthBars));
    const lengthBars = endBar - startBar;
    const schedule = clips.filter(c => c.trackIndex === laneIndex || c.type === 'automation');
    // Schedule in absolute time first: fractional lane starts must inherit the
    // same swing grid and automation history as Song playback. Crop only PCM.
    const rendered = await this.renderTimelineOffline(channels, schedule, mixerTracks, safeBpm, endBar,
      undefined, true, 'song', undefined, undefined, playlistTracks, 0, patterns, 'pre-master');
    const startFrame = Math.round(startBar * secondsPerBar * rendered.sampleRate);
    const frameCount = Math.min(rendered.length - startFrame, Math.round(lengthBars * secondsPerBar * rendered.sampleRate));
    const buffer = this.getContext().createBuffer(rendered.numberOfChannels, frameCount, rendered.sampleRate);
    for (let ch = 0; ch < buffer.numberOfChannels; ch++) {
      buffer.getChannelData(ch).set(rendered.getChannelData(ch).subarray(startFrame, startFrame + frameCount));
    }
    const left = buffer.getChannelData(0);
    const waveform = Array.from({ length: 32 }, (_, index) => {
      let peak = 0;
      const end = Math.floor((index + 1) * left.length / 32);
      for (let i = Math.floor(index * left.length / 32); i < end; i++) peak = Math.max(peak, Math.abs(left[i]));
      return Math.min(1, peak);
    });
    return { buffer, waveform, startBar, lengthBars };
  }

  /**
   * Fast offline Bounce-In-Place / Channel Render.
   *
   * The channel is read over its full playable length — the same
   * `resolvePlayableContentLengthSteps()` resolution Song Mode loops a pattern
   * clip with — so 32/64-step sequences and piano-roll notes past step 15 are
   * rendered instead of being cut to the first bar. The stem always contains
   * whole passes of that content and is at least `minBars` long.
   *
   * `bpm` is the project tempo; it must come from project state so the stem's
   * step spacing matches the arrangement grid. A non-finite value falls back to
   * the transport tempo, which App keeps in sync with `meta.bpm`. The rendered
   * length is returned so callers can derive `PlaylistClip.lengthBars` from the
   * audio that was actually produced instead of a fixed number.
   *
   * Phase 64 — optional mixer pass-through. Bouncing a playlist lane used to be
   * dry: the insert FX, the strip fader and the bus routing the user monitored
   * were bypassed, so the bounced clip did not sound like the lane it replaced.
   * Callers that want the monitored mix pass the project's `mixerTracks` (and
   * opt into FX with `includeMixerFx`, the same default-on/opt-in switch the WAV
   * export uses). Omitting the options keeps the historical dry contract for
   * internal callers that render a bare channel.
   */
  public async bounceChannelToAudioClip(
    channel: Channel,
    bpm: number,
    minBars: number = 1,
    options: { mixerTracks?: MixerTrack[]; includeMixerFx?: boolean } = {}
  ): Promise<{ buffer: AudioBuffer; waveform: number[]; lengthBars: number; bpm: number }> {
    const requestedBpm = Number.isFinite(bpm) && bpm > 0 ? bpm : this.bpm;
    const safeBpm = Math.max(20, Math.min(300, requestedBpm));
    const sampleRate = this.ctx?.sampleRate || 44100;

    const loopLengthSteps = resolvePlayableContentLengthSteps(channel, undefined, this.meter);
    const stepsBar = this.currentStepsPerBar;
    const loopLengthBars = loopLengthSteps / stepsBar;
    const safeMinBars = Number.isFinite(minBars) && minBars > 0 ? minBars : 1;
    const passes = Math.max(1, Math.ceil(safeMinBars / loopLengthBars));
    const lengthBars = passes * loopLengthBars;

    const stepDuration = beatsToSeconds(stepsToBeats(1), safeBpm);
    const durationSec = lengthBars * stepsBar * stepDuration;

    // Bounce-In-Place is an offline scheduling/rendering operation, not a second
    // instrument DSP implementation. The existing timeline renderer already
    // drives InstrumentRegistry -> instrument renderer against OfflineAudioContext.
    // Disable arpeggiation and channel mute here to preserve the historical
    // bounce contract: this method renders the channel's own step/note content,
    // independent of live transport-only controls.
    const bounceChannel = {
      ...structuredClone(channel),
      arp: undefined,
      mute: false,
    };

    const renderedBuffer = await this.renderTimelineOffline(
      [bounceChannel],
      [],
      Array.isArray(options.mixerTracks) ? options.mixerTracks : [],
      safeBpm,
      lengthBars,
      sampleRate,
      options.includeMixerFx === true,
      'pattern',
      undefined,
      loopLengthSteps,
      undefined,
      durationSec,
    );

    // The offline renderer is intentionally sized to the exact bounce duration
    // above, so the returned AudioBuffer remains contract-compatible with the
    // existing PlaylistClip lengthBars metadata.
    const waveform: number[] = [];
    const left = renderedBuffer.getChannelData(0);
    const blockSize = Math.max(1, Math.floor(renderedBuffer.length / 32));
    for (let b = 0; b < 32; b += 1) {
      let max = 0;
      const offset = b * blockSize;
      for (let j = 0; j < blockSize && offset + j < renderedBuffer.length; j += 1) {
        max = Math.max(max, Math.abs(left[offset + j]));
      }
      waveform.push(Math.min(1.0, max * 1.5));
    }

    // Session-only convenience registration. The caller registers the buffer under
    // the clip's own asset id via setSampleBuffer (which is what gets persisted).
    const bufId = `bounced-${channel.id}-${Date.now()}`;
    this.setSessionSampleBuffer(bufId, renderedBuffer);

    return { buffer: renderedBuffer, waveform, lengthBars, bpm: safeBpm };
  }


  /**
   * Master-bus measurement snapshot.
   *
   * Every number here comes from samples that actually passed the master
   * output: BS.1770-4 loudness from the splitter tap, inter-sample peaks from
   * the oversampled detector, and correlation from independent L/R buffers.
   * Fields stay null until the audio exists to measure them - a meter may show
   * less, but it must never show a measurement it did not make.
   */
  public getMasterLoudnessMetrics(): MasterMeasurementSnapshot {
    // During an offline bounce `ctx` and `masterAnalyser` are swapped for the
    // render graph, so reading them here would meter a non-real-time graph and
    // present it as live. Same protection the spectrum getters already use.
    if (this.isOfflineRendering) {
      return this.unavailableMasterMeasurement('offline-render');
    }
    if (!this.loudnessMeter || !this.truePeakMeter || !this.stereoFieldMeter) {
      return this.unavailableMasterMeasurement('engine-idle');
    }

    const loudness = this.loudnessMeter.getReading();
    const peaks = this.truePeakMeter.getReading();
    const field = this.stereoFieldMeter.getReading();
    const measured = loudness.blockCount > 0 || peaks.truePeakDbfs !== null;
    const truePeakDbfs = peaks.truePeakDbfs;

    return {
      momentaryLufs: loudness.momentaryLufs,
      shortTermLufs: loudness.shortTermLufs,
      integratedLufs: loudness.integratedLufs,
      blockCount: loudness.blockCount,
      gatedBlockCount: loudness.gatedBlockCount,
      measuredSeconds: loudness.measuredSeconds,
      shortTermReady: loudness.shortTermReady,
      truePeakDbfs,
      truePeakLeftDbfs: peaks.leftDbfs,
      truePeakRightDbfs: peaks.rightDbfs,
      samplePeakDbfs: peaks.samplePeakDbfs,
      oversampleFactor: peaks.oversample,
      phaseCorrelation: field.correlation,
      sideMidRatioDb: field.sideMidRatioDb,
      midPowerDbfs: field.midPowerDbfs,
      sidePowerDbfs: field.sidePowerDbfs,
      headroomDb: truePeakDbfs === null ? null : Math.round(-truePeakDbfs * 10) / 10,
      // Clipping is decided from the reconstructed peak, not from the largest
      // sample value: fs/4 material can overshoot by 3 dB between samples.
      isClipping: truePeakDbfs === null ? null : truePeakDbfs >= 0,
      isPumping: this.measurementPumping,
      droppedSampleCount: this.measurementPlanner.unreadSampleCount,
      sampleRate: this.ctx?.sampleRate ?? null,
      availability: measured ? 'measured' : 'no-audio',
    };
  }

  /**
   * Goniometer vectors built from real Mid/Side of the master bus.
   *
   * Returns nothing when there is no signal: an empty scope is the honest
   * rendering of "not measured", where a fabricated cluster of points would be
   * a drawing of a stereo field that was never observed.
   */
  public getStereoVectors(numPoints: number = 64): { x: number; y: number }[] {
    if (this.isOfflineRendering) return [];
    const windows = this.readMasterChannelWindows();
    if (!windows) return [];
    return computeMidSideVectors(windows.left, windows.right, numPoints);
  }

  /**
   * Sample rate and latency of the live context, for surfaces that must not
   * print a hard-coded "44.1kHz". Null means "there is no audio context yet",
   * which the UI renders as an unavailable state rather than a guess.
   */
  public getSampleRate(): number | null {
    const ctx = this.liveCtx ?? this.ctx;
    return ctx ? ctx.sampleRate : null;
  }

  public getLatencyMetrics(): AudioLatencyMetrics | null {
    const ctx = this.liveCtx ?? this.ctx;
    if (!ctx) return null;
    const baseLatency = (ctx as AudioContext & { baseLatency?: number }).baseLatency;
    const outputLatency = (ctx as AudioContext & { outputLatency?: number }).outputLatency;
    // Chromium renders in fixed 128-frame quanta; that is a block size, not a
    // round-trip latency, so both are reported and labelled separately.
    const renderQuantumSamples = 128;
    return {
      sampleRate: ctx.sampleRate,
      baseLatencySeconds: Number.isFinite(baseLatency) ? (baseLatency as number) : null,
      outputLatencySeconds: Number.isFinite(outputLatency) ? (outputLatency as number) : null,
      renderQuantumSamples,
      renderQuantumSeconds: renderQuantumSamples / ctx.sampleRate,
    };
  }

  /**
   * Discards every accumulated measurement. Callers that replace a project or
   * restart a take must not keep an integrated value that belongs to the
   * previous programme.
   */
  public resetMasterMeasurement(): void {
    this.loudnessMeter?.reset();
    this.truePeakMeter?.reset();
    this.stereoFieldMeter?.reset();
    this.measurementPlanner.reset();
  }

  private unavailableMasterMeasurement(availability: MasterMeasurementSnapshot['availability']): MasterMeasurementSnapshot {
    return {
      momentaryLufs: null,
      shortTermLufs: null,
      integratedLufs: null,
      blockCount: 0,
      gatedBlockCount: 0,
      measuredSeconds: 0,
      shortTermReady: false,
      truePeakDbfs: null,
      truePeakLeftDbfs: null,
      truePeakRightDbfs: null,
      samplePeakDbfs: null,
      oversampleFactor: this.truePeakMeter ? this.truePeakMeter.getReading().oversample : null,
      phaseCorrelation: null,
      sideMidRatioDb: null,
      midPowerDbfs: null,
      sidePowerDbfs: null,
      headroomDb: null,
      isClipping: null,
      isPumping: false,
      droppedSampleCount: this.measurementPlanner.unreadSampleCount,
      sampleRate: this.getSampleRate(),
      availability,
    };
  }

  /**
   * Adds the stereo measurement tap: master output -> ChannelSplitter(2) ->
   * one analyser per channel, both as leaves. The audible path is untouched.
   */
  private createMasterMeasurementTap(ctx: AudioContext | OfflineAudioContext): void {
    this.disposeMasterMeasurementTap();
    if (typeof ctx.createChannelSplitter !== 'function' || typeof ctx.createAnalyser !== 'function') {
      return;
    }

    const splitter = ctx.createChannelSplitter(2);
    // 4096 samples keeps ~85 ms of history at 48 kHz, which is more headroom
    // than the pump interval needs, so no audio is ever skipped between reads.
    const analyserL = ctx.createAnalyser();
    const analyserR = ctx.createAnalyser();
    for (const analyser of [analyserL, analyserR]) {
      analyser.fftSize = 4096;
      // Smoothing belongs to the FFT; time-domain reads must see raw samples
      // or the reconstructed peak and block energies would be filtered values.
      analyser.smoothingTimeConstant = 0;
    }

    this.masterSplitter = splitter;
    this.masterAnalyserL = analyserL;
    this.masterAnalyserR = analyserR;

    // Phase 90: measure the master output, not an interior node of the master
    // chain. The mastering processor was introduced after this tap was written,
    // and the tap kept hanging off `grossBeatNode`, which is the processor's
    // *input*. `getMasterLoudnessMetrics` documents its readings as coming from
    // "samples that actually passed the master output", and the maximizer's
    // ceiling is only verifiable against a post-processor reading, so a
    // pre-processor tap made the gated loudness, true peak and stereo field
    // describe a signal the user never hears whenever mastering is enabled.
    //
    // The tap now follows the same master-output node that feeds the destination
    // above: `masteringProcessor.output` when the stage is present, and the
    // pre-processor node when it is not. This is measurement wiring only — the
    // audible path is untouched, and both analysers remain leaves with no path
    // back into the graph, so there is no parallel output, gain change, or
    // feedback. `disposeMasterMeasurementTap()` clears the edge on every
    // `createMasterMeasurementTap` call and on shutdown.
    const masterOutputNode: AudioNode | null = this.masteringProcessor
      ? this.masteringProcessor.output
      : this.grossBeatNode;
    if (masterOutputNode) {
      this.masterMeasurementSource = masterOutputNode;
      masterOutputNode.connect(splitter);
      splitter.connect(analyserL, 0);
      splitter.connect(analyserR, 1);
    }

    const sampleRate = ctx.sampleRate;
    this.loudnessMeter = new LoudnessMeter(sampleRate);
    this.truePeakMeter = new TruePeakMeter({ oversample: 4, tapsPerPhase: 12 });
    this.stereoFieldMeter = new StereoFieldMeter();
    this.stereoFieldMeter.setSampleRate(sampleRate);
    this.measurementPlanner.reset();
  }

  private disposeMasterMeasurementTap(): void {
    const splitter = this.masterSplitter;
    const source = this.masterMeasurementSource;
    // Detach the tap's *incoming* edge first. `splitter.disconnect()` below only
    // clears what the splitter feeds; without this the master output would keep
    // feeding every splitter this method has ever retired.
    if (splitter && source) {
      try { source.disconnect(splitter); } catch (_) { /* already detached */ }
    }
    try { this.masterSplitter?.disconnect(); } catch (_) { /* already torn down */ }
    try { this.masterAnalyserL?.disconnect(); } catch (_) { /* already torn down */ }
    try { this.masterAnalyserR?.disconnect(); } catch (_) { /* already torn down */ }
    this.masterSplitter = null;
    this.masterAnalyserL = null;
    this.masterAnalyserR = null;
    this.masterMeasurementSource = null;
    this.measurementScratch = null;
  }

  /**
   * Measurement is driven by the engine, not by whoever happens to be looking.
   * A modal that only samples while it is mounted would silently freeze the
   * integrated value, which is how a stale figure ends up presented as live.
   */
  private startMasterMeasurementPump(): void {
    if (this.measurementTimerId !== null) return;
    this.measurementPumping = true;
    this.measurementTimerId = setInterval(() => {
      this.pumpMasterMeasurement();
    }, 20);
    // A live timer holds the Node event loop open (tests, SSR). The pump is
    // housekeeping, never a reason to keep a process alive; browsers return a
    // plain number here, hence the capability check.
    const timer = this.measurementTimerId as unknown as { unref?: () => void };
    if (typeof timer?.unref === 'function') timer.unref();
  }

  private stopMasterMeasurementPump(): void {
    if (this.measurementTimerId !== null) {
      clearInterval(this.measurementTimerId);
      this.measurementTimerId = null;
    }
    this.measurementPumping = false;
  }

  /**
   * Consumes only the samples that arrived since the previous read.
   *
   * An AnalyserNode only offers the tail of its input, so the engine maps the
   * context clock onto a sample index and takes exactly the new region. If the
   * page was throttled and audio went by unread, the shortfall is counted and
   * published instead of being quietly guessed at.
   */
  private pumpMasterMeasurement(): void {
    if (this.isOfflineRendering) return;
    const ctx = this.ctx;
    if (!ctx || !this.masterAnalyserL || !this.masterAnalyserR) return;
    if (!this.loudnessMeter || !this.truePeakMeter || !this.stereoFieldMeter) return;

    const windows = this.readMasterChannelWindows();
    if (!windows) return;

    const size = windows.left.length;
    // Absolute sample index of the newest frame the context has rendered. The
    // planner decides which part of the tail has not been measured yet, and
    // counts anything that went by unread (published as droppedSampleCount
    // rather than quietly guessed at).
    const plan = this.measurementPlanner.plan(Math.floor(ctx.currentTime * ctx.sampleRate), size);
    if (plan.primed || plan.count <= 0) return;

    const left = windows.left.subarray(plan.offset, plan.offset + plan.count);
    const right = windows.right.subarray(plan.offset, plan.offset + plan.count);
    this.loudnessMeter.pushFrame(left, right);
    this.truePeakMeter.pushFrame(left, right);
    this.stereoFieldMeter.pushFrame(left, right);
  }

  /** Raw, unsmoothed time-domain windows of the two master channels. */
  private readMasterChannelWindows(): { left: Float32Array; right: Float32Array } | null {
    const analyserL = this.masterAnalyserL;
    const analyserR = this.masterAnalyserR;
    if (!analyserL || !analyserR) return null;

    const size = analyserL.fftSize;
    if (!this.measurementScratch || this.measurementScratch.left.length !== size) {
      this.measurementScratch = { left: new Float32Array(size), right: new Float32Array(size) };
    }
    analyserL.getFloatTimeDomainData(this.measurementScratch.left);
    analyserR.getFloatTimeDomainData(this.measurementScratch.right);
    return this.measurementScratch;
  }

  // Real-time timeline tape scrub audition sound synthesis
  public playTimelineScrubSound(bar: number, speedMultiplier: number = 1.0) {
    if (this.shouldBlockLiveMutation()) return;
    const ctx = this.getContext();
    if (ctx.state === 'suspended') ctx.resume();

    const now = ctx.currentTime;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    const filter = ctx.createBiquadFilter();

    // Analog tape scrub pitch calculation based on bar and scrub speed
    const baseFreq = 110 * Math.pow(2, ((bar % 12) + 24) / 12);
    const scrubPitch = Math.max(60, Math.min(3000, baseFreq * speedMultiplier));

    osc.type = 'sawtooth';
    osc.frequency.setValueAtTime(scrubPitch, now);
    osc.frequency.exponentialRampToValueAtTime(Math.max(40, scrubPitch * 0.4), now + 0.08);

    filter.type = 'bandpass';
    filter.frequency.setValueAtTime(Math.min(4000, scrubPitch * 1.5), now);
    filter.Q.value = 3.0;

    gain.gain.setValueAtTime(0.2, now);
    gain.gain.exponentialRampToValueAtTime(0.001, now + 0.08);

    osc.connect(filter);
    filter.connect(gain);
    if (this.masterGain) {
      gain.connect(this.masterGain);
    } else {
      gain.connect(ctx.destination);
    }

    osc.start(now);
    osc.stop(now + 0.09);
  }
}

/**
 * Default synth parameters shared by the engine and by preset construction.
 * Exported at module scope so presets can call it without importing the
 * `audioEngine` singleton (which would create a circular import between
 * `audioEngine` and `presets` and trigger a TDZ at module load).
 */
export function getDefaultSynthParamsValue(): SynthParameters {
  return {
    osc1Type: 'sawtooth',
    osc1Octave: 0,
    osc1Detune: 0,
    osc1Mix: 0.8,

    osc2Type: 'square',
    osc2Octave: 0,
    osc2Detune: 7,
    osc2Mix: 0.5,

    filterType: 'lowpass',
    filterCutoff: 3500,
    filterResonance: 2.5,
    filterEnvAmount: 0.4,

    attack: 0.01,
    decay: 0.25,
    sustain: 0.6,
    release: 0.2,

    lfoRate: 4,
    lfoDepth: 0.1,
    lfoTarget: 'none',

    fmCarrierMultiplier: 1.0,
    fmModulatorMultiplier: 2.0,
    fmModulationIndex: 200,
    fmFeedback: 0,

    sampleRootNote: 60,
    sampleGlide: 0,
    sampleReverse: false,
    sampleLoop: false,
    sampleDrive: 0,
  };
}

export const audioEngine = new AudioEngine();
