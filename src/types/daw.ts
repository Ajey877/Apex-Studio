import type { Vst3Effect, Vst3Instrument } from '../audio/nativeVst3Types';
export type ViewMode = 
  | 'channel_rack' 
  | 'piano_roll' 
  | 'playlist' 
  | 'mixer' 
  | 'instruments' 
  | 'sampler' 
  | 'clip_matrix'
  | 'collaboration' 
  | 'analytics' 
  | 'settings';

export type PlayMode = 'pat' | 'song';

export type InstrumentType = 
  | 'vst3'
  | 'minisynth' 
  | 'fmsynth' 
  | 'drumpad' 
  | 'wavetable' 
  | 'sampler' 
  | 'grand_piano'
  | 'rhodes_epiano'
  | 'hammond_organ'
  | 'harpsichord'
  | 'nylon_guitar'
  | 'strings_ensemble'
  | 'pizzicato_strings'
  | 'cinematic_brass'
  | 'acid_303'
  | 'reese_bass'
  | 'sub_808'
  | 'slap_bass'
  | 'supersaw_lead'
  | 'ambient_pad'
  | 'vox_choir'
  | 'marimba_bell'
  | 'fm_bell'
  | 'chiptune_8bit'
  | 'independent_pluck';

export type FxType = 
  | 'equalizer' 
  | 'reverb' 
  | 'delay' 
  | 'distortion' 
  | 'compressor' 
  | 'chorus' 
  | 'bitcrusher' 
  | 'limiter'
  | 'tape_saturation'
  | 'vst3';

export interface Note {
  id: string;
  pitch: number; // MIDI note number 0-127 (e.g. 60 = C4)
  start: number; // in steps (16th notes or fractional steps)
  duration: number; // in steps
  velocity: number; // 0 - 1.0
  pan?: number; // -1.0 to 1.0
  muted?: boolean;
}

export type ChordVoicing = 'root' | 'inversion1' | 'inversion2' | 'inversion3' | 'drop2' | 'open_spread';

/**
 * Phase 57: Gross Beat is an amplitude gate, not a time/pitch processor.
 * The engine gates the master bus gain on a 16-step grid; there is no
 * time-stretch, pitch-shift, half-time or tape processing to configure.
 */
export interface GrossBeatState {
  enabled: boolean;
  mix: number; // 0 - 1.0 gate depth
  gateSteps: boolean[]; // 16 steps
}

/**
 * Phase 9A — how a sidechain ducks its destination.
 *
 * - `note-trigger`: legacy behaviour. A note on the source track schedules a
 *   fixed envelope; no audio is analysed.
 * - `level-detected`: an AudioWorklet peak detector reads the source track's
 *   post-fader output and drives the destination gain through `thresholdDb`
 *   and `ratio`. Works identically in playback and offline export.
 *
 * Documents written before Phase 9A carry no `mode`; `normalizeProjectState()`
 * resolves them to `note-trigger` so their audio response is unchanged.
 */
export type SidechainMode = 'note-trigger' | 'level-detected';

export interface SidechainSettings {
  enabled: boolean;
  sourceTrackId: number; // Mixer track ID of trigger (e.g. 1 for Kick)
  /**
   * Phase 79: the following three fields were previously exposed in the UI
   * and persisted, but the engine's sidechain ducking is note-triggered, not
   * level-detected — there is no threshold detector, no frequency-selective
   * ducking, and no detector high-pass. They are preserved here as OPTIONAL
   * fields for backward-compat loading; normalizeProjectState strips them
   * from the normalized ProjectState so they no longer survive a save/load
   * round-trip into the active document. They will return if a Phase 88
   * level-detected sidechain compressor is implemented.
   */
  /** @deprecated Obsolete Phase 79 — persisted from an inert UI control; stripped on load. */
  threshold?: number;
  amount: number; // 0 to 1.0 (ducking depth, shared by both modes)
  attackMs: number; // 1 to 50 ms
  releaseMs: number; // 20 to 500 ms
  /**
   * Phase 9A — explicit mode. Optional only for pre-9A documents and callers
   * that construct a legacy payload; the engine treats `undefined` exactly as
   * `note-trigger`.
   */
  mode?: SidechainMode;
  /**
   * Phase 9A — level-detected mode only: detector threshold in dBFS
   * (-60 … 0). Signals below it cause no ducking.
   */
  thresholdDb?: number;
  /** Phase 9A — level-detected mode only: compressor ratio (1 … 20). */
  ratio?: number;
  /** @deprecated Obsolete Phase 79 — persisted from an inert UI control; stripped on load. */
  lowFreqOnly?: boolean;
  /** @deprecated Obsolete Phase 79 — persisted from an inert UI control; stripped on load. */
  highPassFilterHz?: number;
}

export interface TakeRegion {
  id: string;
  takeIndex: number;
  startStep: number;
  lengthSteps: number;
  isSelected: boolean;
  color: string;
  name?: string;
}

export interface TakeLane {
  id: string;
  name: string;
  waveform: number[];
  takeIndex: number;
  timestamp: number;
  color: string;
  rating?: number; // 1 to 5 stars
  isMuted?: boolean;
}

export interface PolyphonicBlob {
  id: string;
  originalPitch: number; // MIDI note (e.g. 64 = E4)
  targetPitch: number; // Corrected MIDI note
  startStep: number;
  durationSteps: number;
  amplitude: number;
  formantShift: number; // semitones (-12 to +12)
  pitchDriftAmount: number; // 0 to 1
  vibratoDepth: number; // 0 to 1
  color: string;
}

export type WarpMode = 'beats' | 'tones' | 'texture' | 'complex_pro' | 'repitch';

/**
 * Phase 79: SpatialAudioSettings is retained as a type-only export for
 * backward-compat hydration (normalizeProjectState needs to recognise the
 * shape to strip it from legacy clips). No mixer/instrument/clip DSP reads
 * it, and no UI edits it. It will not round-trip into normalized state.
 */
export interface SpatialAudioSettings {
  enabled: boolean;
  azimuthDeg: number;
  elevationDeg: number;
  distanceMeters: number;
  binauralRoomSize: 'studio_dry' | 'concert_hall' | 'cathedral' | 'cinema_atmos';
  lfeSubLevel: number;
  spread: number;
}

export interface VideoScoringTrack {
  enabled: boolean;
  videoUrl?: string;
  videoName?: string;
  smpteOffsetFps: 24 | 25 | 29.97 | 30; // SMPTE Timecode frame rate
  smpteStartHours: number;
  smpteStartMinutes: number;
  smpteStartSeconds: number;
  smpteStartFrames: number;
  hitPoints: Array<{ id: string; bar: number; name: string; type: 'dialogue' | 'hit' | 'cue' | 'transition'; color: string }>;
}

export interface AutomationPoint {
  x: number; // 0 to 1 normalized along clip length or bar position
  y: number; // 0 to 1 normalized parameter value
  tension?: number; // -1 to 1 bezier tension (-1 log, 0 linear, +1 exp)
  lfoRateHz?: number; // If modulated by LFO
  lfoDepth?: number;
}

/**
 * Phase 12 — automation recording mode, per automation target.
 *
 * The mode belongs to the *target* ("Mixer track 2 volume"), not to a clip: a
 * lane clip can be split, deleted and re-created while the user expects the
 * target to keep the mode they chose. `read` is the historical behaviour and is
 * the default, so an old document without `ProjectState.automationModes` reads
 * exactly as before.
 *
 * `off` stops *recording*; it does not mute playback. A lane in `off` still
 * plays its points — the mode is a capture setting, not a bypass, and the UI
 * says so.
 */
export type AutomationRecordingMode = 'off' | 'read' | 'write' | 'touch' | 'latch';

export const AUTOMATION_RECORDING_MODES: readonly AutomationRecordingMode[] = [
  'off',
  'read',
  'write',
  'touch',
  'latch',
] as const;

/** Persisted per-target mode map. Keys are `automationTargetKey(target)`. */
export type AutomationModeSettings = Record<string, AutomationRecordingMode>;

export type AutomationTargetType = 
  | 'vst3_param'
  | 'channel_vol' 
  | 'channel_pan' 
  | 'channel_filter_cutoff' 
  | 'channel_filter_res'
  | 'channel_pitch'
  | 'mixer_vol' 
  | 'mixer_pan' 
  | 'fx_mix' 
  /**
   * Phase 81: any parameter the FX contract (`fxParameterContract.ts`) owns on
   * a mixer insert slot, including the slot's wet/dry mix.
   *
   * Addressing: `targetId` is the composite `"<mixerTrackId>/<fxSlotId>"` and
   * `paramName` is the contract slot-param id (`'lowFreq'`, `'threshold'`,
   * `'time'`, `'ceiling'`, … , or `'mix'`). The composite id pins the track, so
   * a deleted or replaced slot resolves to nothing instead of silently driving
   * a different insert. `fxParameterControl.resolveFxParameterUpdate` is the
   * single resolver; the legacy bare-slot-id form is accepted there for
   * pre-Phase 81 documents but is never written by the UI.
   *
   * `fx_mix` is retained unchanged: it addresses `targetId` = mixer track id
   * (number) and `paramName` = slot id, and existing projects keep using it.
   */
  | 'fx_param'
  | 'master_vol'
  /**
   * Phase 88: post-fader aux send amount. Each targetId is the source mixer
   * track id; `mixer_send1` drives `auxSends[0].amount`, `mixer_send2` drives
   * `auxSends[1].amount` (0..1). They exist on the same automation infra as
   * `mixer_vol` / `mixer_pan` and are clamped + persisted like any other lane.
   */
  | 'mixer_send1'
  | 'mixer_send2';

export interface ArpSettings {
  enabled: boolean;
  mode: 'up' | 'down' | 'updown' | 'random' | 'chord_strum' | 'euclidean';
  rate: '1/4' | '1/8' | '1/16' | '1/32' | '1/8t' | '1/16t';
  octaves: number; // 1 to 4
  gate: number; // 0.1 to 1.5
  swing: number; // 0 to 1.0
  strumMs: number; // 0 to 50ms
  euclideanSteps?: number; // e.g. 16
  euclideanHits?: number; // e.g. 5
  euclideanRotate?: number; // e.g. 0
}

export interface SampleZone {
  id: string;
  sampleId: string;
  lowNote: number;
  highNote: number;
  rootNote: number;
  lowVelocity: number;
  highVelocity: number;
  tuneSemitones: number;
  trimStart?: number;
  trimEnd?: number;
  reverse?: boolean;
  loop?: boolean;
  loopStart?: number;
  loopEnd?: number;
  userAuthored?: boolean;
}

export interface CustomSampleData {
  id: string;
  name: string;
  duration: number;
  sampleRate: number;
  channels: number;
  waveformPeaks: number[];
  blob?: Blob;
  url?: string;
  /**
   * Set by project hydration when this sample's persisted audio could not be
   * restored. Mirrors `PlaylistClip.audioUnavailable`: the project keeps the
   * reference so the user can see (and recover) the missing asset; the audio
   * itself is never fabricated.
   */
  audioUnavailable?: boolean;
  trimStart?: number; // 0 to 1
  trimEnd?: number; // 0 to 1
  normalize?: boolean;
  reverse?: boolean;
  rootPitch?: number; // default 60 (C4)
  /** Phase 19: reusable library organization metadata. */
  packId?: string;
  category?: string;
  tags?: string[];
}

export interface SamplePack {
  id: string;
  name: string;
  description?: string;
  category?: string;
  tags: string[];
  created: number;
  updated: number;
}

export interface DrumPad {
  id: string;
  note: number;
  name: string;
  sampleId: string;
  volume: number;
  pan: number;
  tuneSemitones: number;
  trimStart?: number;
  trimEnd?: number;
  reverse?: boolean;
  loop?: boolean;
  chokeGroup?: number;
}

/**
 * Phase 10H — Track Freeze record of one Channel Rack instrument channel.
 *
 * Freeze unit: the rack `Channel` (the instrument track). The record states
 * "the audio asset `audioBufferId` is this channel's own contribution to the
 * input of its mixer track — instrument, pitch, filter, arpeggiator, channel
 * volume and channel pan, with the automation that targets the channel — for
 * every pattern clip that plays the channel on the Song timeline, rendered
 * while that source had the fingerprint `sourceFingerprint`".
 *
 * The record never replaces project data. Notes, patterns, clips, instrument
 * settings and VST3 state stay exactly where they are; Unfreeze removes this
 * record and nothing else. The PCM lives in the durable audio-asset store
 * under `audioBufferId`, never in the project document.
 *
 * Whether the frozen audio is played is decided by `src/state/trackFreeze.ts`
 * and applied by the engine: only in Song playback / Song renders, only while
 * the current source fingerprint equals `sourceFingerprint`, and only while the
 * asset is loaded. In every other case the channel plays its original
 * instrument and the UI reports Stale or Missing audio.
 */
export interface ChannelFreeze {
  version: 1;
  /** Durable audio asset holding the rendered PCM (32-bit float WAV in storage). */
  audioBufferId: string;
  /** Fingerprint of everything baked into the render; see `computeChannelFreezeFingerprint`. */
  sourceFingerprint: string;
  /** Wall-clock time of the render, ms since epoch. Display only. */
  frozenAt: number;
  sampleRate: number;
  frameCount: number;
  /**
   * Frames of silence the freeze render placed before timeline zero (already
   * trimmed from the asset). Web Audio renders a voice slightly differently
   * depending on where its start falls inside the 128-frame render quantum, so
   * an offline render uses the frozen audio only when its own lead-in puts the
   * timeline on the same quantum phase at the same sample rate; any other
   * offline render plays the original instrument. See `isChannelFreezeSampleExact`.
   */
  leadInFrames: number;
  /** End of the channel's last pattern clip on the timeline when it was frozen, in seconds. */
  contentSeconds: number;
  /** Seconds rendered past `contentSeconds` before trailing silence was trimmed. */
  tailSeconds: number;
  /**
   * False when the instrument was still sounding at the end of the rendered
   * tail, i.e. the frozen audio ends earlier than the live instrument would.
   */
  tailDecayed: boolean;
  /**
   * Set by project hydration when the persisted PCM could not be restored.
   * Mirrors `PlaylistClip.audioUnavailable`; the channel then plays live.
   */
  audioUnavailable?: boolean;
}

export interface Channel {
  id: string;
  name: string;
  color: string;
  instrumentType: InstrumentType;
  /** Desktop-only instrument configuration. Retain verbatim for missing-plugin recovery. */
  vst3?: Vst3Instrument;
  mixerTrackId: number; // 0 = Master, 1-8 = Inserts
  volume: number; // 0 - 1.0
  pan: number; // -1.0 to 1.0
  pitch: number; // semitones offset (-12 to +12)
  mute: boolean;
  solo: boolean;
  steps: boolean[]; // Channel-scoped sequencer data; typically 16/32, may preserve later steps
  stepVelocities?: number[];
  notes: Note[]; // Notes for piano roll
  /**
   * Live pitch-bend lane for the SELECTED pattern (the bend counterpart of
   * `steps`/`notes`): stored on the pattern's `PatternChannelContent` while
   * another pattern is selected. Absent = no bend events. Owned by
   * `src/state/patternContent.ts` alongside the rest of the pattern content.
   */
  pitchBendEvents?: PitchBendLaneEvent[];
  synthParams: SynthParameters;
  /**
   * Phase 8B — persisted wavetable instrument settings. Optional so every
   * project saved before the engine existed still loads; absent (or malformed)
   * values resolve to `DEFAULT_WAVETABLE_PARAMETERS` in
   * `src/audio/wavetableTables.ts`. Only the `wavetable` instrument reads it.
   */
  wavetable?: WavetableParameters;
  sampleUrl?: string;
  sampleName?: string;
  customSample?: CustomSampleData;
  sampleZones?: SampleZone[];
  drumPads?: DrumPad[];
  arp?: ArpSettings;
  /**
   * Phase 1 — external MIDI output routing for this channel.
   *
   * Optional so legacy projects load unchanged (`undefined` resolves to
   * `{ outputDeviceId: null, midiChannel: 1, mode: 'off' }`). Configured device
   * IDs are preserved verbatim across save/reopen even when hardware is
   * disconnected; another port is never silently substituted.
   */
  midiOutput?: ChannelMidiOutputRouting;
  /**
   * Phase 10H: present while the channel carries a frozen render. Absent =
   * never frozen / unfrozen. See `ChannelFreeze`.
   */
  freeze?: ChannelFreeze;
}

export type ChannelMidiOutputMode = 'off' | 'mirror' | 'external';

export interface ChannelMidiOutputRouting {
  /** Web MIDI output port ID, or null when no hardware output is selected. */
  outputDeviceId: string | null;
  /** Target MIDI channel, 1–16 inclusive. */
  midiChannel: number;
  /**
   * - `off`: internal synth/sampler/VST3 audio only; no external MIDI sent.
   * - `mirror`: internal audio AND external MIDI output.
   * - `external`: external MIDI output only; internal channel audio suppressed.
   */
  mode: ChannelMidiOutputMode;
}

/**
 * Phase 8B — supported wavetable warp modes.
 *
 * Every mode below is implemented by `src/audio/wavetableTables.ts` before the
 * table reaches the oscillator. There are deliberately no FM / mirror entries:
 * this MVP does not implement them, so the UI must not offer them.
 */
export type WavetableWarpMode = 'none' | 'pwm' | 'bend' | 'sync';

/**
 * Phase 8B — persisted wavetable instrument settings.
 *
 * These values are read by `renderWavetableVoice` (the `wavetable` instrument
 * renderer) in both live playback and offline export, and drawn by the
 * wavetable modal from the same table builder, so the display visualises the
 * sound that is actually generated. The modal never owns this state: it reads
 * the selected channel and writes through `onUpdateChannel`.
 */
export interface WavetableParameters {
  /** Position across the frame table, 0 – 1. 0 is frame 0, 1 is the last frame. */
  morph: number;
  /** Gain of partials 1–8 applied after morph/warp, 0 – 1 each. */
  harmonics: number[];
  warpMode: WavetableWarpMode;
  /** 0 – 1; meaning depends on `warpMode`. */
  warpAmount: number;
  /** Unison voices, 1 – 7 (bounded so a note can never allocate unbounded voices). */
  unisonVoices: number;
  /** Half-spread of unison detune in cents, 0 – 50. */
  unisonDetuneCents: number;
  /** Unison stereo spread, 0 – 1. 0 keeps the voice mono. */
  unisonSpread: number;
}

export interface SynthParameters {
  // MiniSynth (Subtractive)
  osc1Type: OscillatorType;
  osc1Octave: number;
  osc1Detune: number;
  osc1Mix: number;
  
  osc2Type: OscillatorType;
  osc2Octave: number;
  osc2Detune: number;
  osc2Mix: number;

  filterType: BiquadFilterType;
  filterCutoff: number; // 20 - 20000 Hz
  filterResonance: number; // 0 - 20
  filterEnvAmount: number; // 0 - 1.0

  attack: number; // seconds
  decay: number;
  sustain: number; // 0 - 1.0
  release: number; // seconds

  lfoRate: number; // Hz
  lfoDepth: number; // 0 - 1.0
  lfoTarget: 'pitch' | 'filter' | 'volume' | 'none';

  // Subtractive (MiniSynth) unison. Read by `renderSubtractiveSynthVoice`.
  // Wavetable unison lives on `Channel.wavetable` (Phase 8B) so the two
  // instruments never overwrite each other's settings.
  unisonVoices?: number; // 1 to 7 voices
  unisonDetune?: number; // 0 to 50 cents

  // FM Synth
  fmCarrierMultiplier: number;
  fmModulatorMultiplier: number;
  fmModulationIndex: number;
  fmFeedback: number;

  // Sampler
  sampleRootNote: number;
  sampleGlide: number;
  sampleReverse: boolean;
  sampleLoop: boolean;
  sampleDrive: number;
}

export interface VocalTunerSettings {
  enabled: boolean;
  scale: MusicalScale;
  rootKey: number; // 0 = C, 1 = C#, etc.
  retuneSpeedMs: number; // 0 (hard snap / T-Pain) to 80 (natural)
  formantShift: number; // -12 to +12 semitones
  vibratoDepth: number; // 0 to 1.0
  humanize: number; // 0 to 1.0
}

export interface PlaylistClip {
  id: string;
  trackIndex: number; // Playlist track row (0-15)
  startBar: number; // Start in bars (1 bar = 16 steps)
  lengthBars: number; // Duration in bars
  type: 'pattern' | 'audio' | 'automation';
  /**
   * Pattern clips: the pattern whose content the clip plays (all channels when
   * `patternScope` is all, otherwise only `channelId`).
   * New clips are stamped with the selected pattern; legacy clips are stamped
   * with the pattern that was selected when the project was migrated. A clip
   * without one plays the live channel content (pre-migration behaviour).
   */
  patternId?: string;
  /** Explicit full-pattern opt-in. Absent = historical per-channel behavior, even without channelId. */
  patternScope?: 'all';
  channelId?: string;
  audioBufferId?: string;
  /** Explicit route for pre-master lane bounces; absent preserves channel/lane routing. */
  audioMixerTrackId?: 0;
  audioName?: string;
  audioWaveform?: number[]; // Normalized peaks for rendering
  audioUnavailable?: boolean;
  color: string;
  name: string;
  offsetSteps?: number;
  mute?: boolean;
  // Audio clip processing & crossfades
  pitchShiftSemitones?: number; // -24 to +24 semitones
  timeStretchRate?: number; // 0.5x to 2.0x
  fadeInBars?: number; // 0 to 1 bar
  fadeOutBars?: number; // 0 to 1 bar
  warpMode?: WarpMode; // Beats, Tones, Texture, Complex Pro
  /**
   * Phase 17: non-destructive per-audio-clip gain in decibels (−60…+12,
   * default/unity 0). Audio clips only — absent means 0 dB, so pre-Phase-17
   * projects play exactly as before. The engine applies `10^(gainDb/20)` on a
   * dedicated per-instance gain stage after the clip fade envelope
   * (`scheduleClipSource`); pattern/automation clips never read it. The
   * underlying sample asset is never modified. See `src/audio/clipGain.ts`
   * for the single clamp/round/convert contract.
   */
  gainDb?: number;
  // Phase 79: spatialAudio was persisted on clips but no DSP consumer, no
  // UI editor, no playback code ever read it. Removed from the type;
  // normalizeProjectState strips it from legacy documents on load so old
  // files still parse without carrying dead data.
  // Automation specific
  automationTarget?: {
    type: AutomationTargetType;
    targetId: string | number; // channel id or mixer track id
    paramName?: string;
    label?: string;
    native?: { path: string; classId: string; automationId: string | null; parameterId: number };
  };
  automationPoints?: AutomationPoint[];
  // Phase 1M: take-grouping fields for comping lanes. Clips sharing the same
  // `takeGroupId` are alternative recording passes over the same musical region.
  // Only the clip whose `takeIndex` matches the group's `activeTakeIndex`
  // (resolved by `resolveActiveTakeIndex`) is audible; inactive takes are
  // preserved but silent. Clips without `takeGroupId` are ordinary clips.
  takeGroupId?: string;
  takeIndex?: number;
  activeTakeIndex?: number;
  /**
   * Phase 10A: phrase-level comp regions for this take group.
   *
   * Group state, replicated on every clip of the group (clips are the project's
   * persistence unit) and canonicalized on load by
   * `normalizeTakeCompRegionsInClips`. Each region names the `takeIndex` that
   * sounds inside it, in bars relative to the group's start, plus the equal-power
   * crossfade joining it to the next region. Absent or empty = the Phase 1M
   * whole-take behaviour (`activeTakeIndex`).
   */
  compRegions?: TakeCompRegion[];
}

/**
 * Phase 10A: one phrase of an assembled take comp.
 *
 * `startBar` / `lengthBars` are measured in bars *relative to the take group's
 * start*, so moving or trimming the group moves the comp with it.
 * `crossfadeBars` is the trailing edge: the equal-power blend into the region
 * that follows, when that region exists, is adjacent, and names a different
 * take. It is bounded by half of either neighbouring phrase and by the material
 * the two takes really have.
 */
export interface TakeCompRegion {
  id: string;
  startBar: number;
  lengthBars: number;
  takeIndex: number;
  crossfadeBars: number;
}

export interface MultibandBandSettings {
  enabled: boolean;
  gain: number; // dB (-12 to +12)
  threshold: number; // dB (-48 to 0)
  ratio: number; // 1 to 20
  attack: number; // ms
  release: number; // ms
  knee: number; // dB
  solo: boolean;
  mute: boolean;
}

export interface MasteringSuiteState {
  enabled: boolean;
  // Multiband Crossover Frequencies
  lowCrossFreq: number; // Hz (e.g. 150)
  highCrossFreq: number; // Hz (e.g. 3500)
  lowBand: MultibandBandSettings;
  midBand: MultibandBandSettings;
  highBand: MultibandBandSettings;
  // Stereo Imager
  monoSubFreq: number; // Hz (e.g. 120 - sum to mono below this)
  stereoSpread: number; // 0 (mono) to 2.0 (super-wide)
  // Maximizer / Brickwall Limiter
  maximizerThreshold: number; // dB (-12 to 0)
  maximizerCeiling: number; // dB (-1.0 to 0.0)
  maximizerRelease: number; // ms (10 to 500)
  /**
   * Phase 9B legacy flag. Before 9B this selected a compressor attack (1 ms vs
   * 5 ms) and produced no delay. It now selects the lookahead **mode** of the
   * real true-peak limiter: `true` = the documented default lookahead (5 ms),
   * `false` = direct (0 ms, causal detection). Migrated documents that carry
   * only this flag keep exactly that meaning — see
   * `resolveLimiterLookaheadMs()` in `src/audio/masteringLimiter.ts`.
   */
  maximizerLookahead: boolean;
  /**
   * Phase 9B — limiter lookahead in milliseconds (0…20). When present it takes
   * precedence over `maximizerLookahead`; when absent (pre-9B documents) the
   * boolean above is the migration source. Persisted with the project so a
   * chosen mode survives save/load.
   */
  maximizerLookaheadMs?: number;
  // Metering Targets
  lufsTarget: number; // -14 for Spotify / Youtube, -9 for Club / Beatport
}

/**
 * Why a master measurement is unavailable. Kept explicit so the UI can say
 * "not measured" instead of quietly displaying a plausible number.
 * - `measured`: at least one real block of master audio has been analysed.
 * - `no-audio`: the engine ran but the master bus carried only silence.
 * - `engine-idle`: no audio context / measurement tap exists yet.
 * - `offline-render`: a bounce owns the graph; live meters must not read it.
 */
export type MasterMeasurementAvailability =
  | 'measured'
  | 'no-audio'
  | 'engine-idle'
  | 'offline-render';

/**
 * Snapshot of genuine master-bus measurements (Phase 45).
 *
 * Nullability is the contract: `null` means "this was not measured", and no
 * consumer may render one of these fields as a result, a status, or a pass.
 */
export interface MasterMeasurementSnapshot {
  // --- ITU-R BS.1770-4 loudness (K-weighted, gated) ---
  momentaryLufs: number | null;
  shortTermLufs: number | null;
  integratedLufs: number | null;
  /** Complete 400 ms gating blocks produced since the last reset. */
  blockCount: number;
  /** Blocks that survived the absolute and relative gates. */
  gatedBlockCount: number;
  /** Seconds of master audio actually measured. */
  measuredSeconds: number;
  /** False until 3 s of blocks exist, i.e. while short-term is not yet a 3 s figure. */
  shortTermReady: boolean;

  // --- Inter-sample peaks (never a plain sample peak) ---
  truePeakDbfs: number | null;
  truePeakLeftDbfs: number | null;
  truePeakRightDbfs: number | null;
  /** Largest raw sample magnitude, kept separate so the two cannot be confused. */
  samplePeakDbfs: number | null;
  /** Oversampling factor the detector actually used; null when there was no
   * detector to ask, never a default that implies a measurement happened. */
  oversampleFactor: number | null;
  headroomDb: number | null;
  /** Null when undecidable; true only when the reconstructed peak reaches 0 dBFS. */
  isClipping: boolean | null;

  // --- Stereo field from an independent L/R tap ---
  phaseCorrelation: number | null;
  sideMidRatioDb: number | null;
  midPowerDbfs: number | null;
  sidePowerDbfs: number | null;

  // --- Measurement provenance ---
  /** True while the engine is actively consuming master audio. */
  isPumping: boolean;
  /** Samples the pump could not read (e.g. a throttled tab); never guessed. */
  droppedSampleCount: number;
  sampleRate: number | null;
  availability: MasterMeasurementAvailability;
}

/** Latency reported by the live audio context, with unknowns left unknown. */
export interface AudioLatencyMetrics {
  sampleRate: number;
  baseLatencySeconds: number | null;
  outputLatencySeconds: number | null;
  renderQuantumSamples: number;
  renderQuantumSeconds: number;
}

export interface PlaylistTrack {
  id: number;
  name: string;
  color: string;
  volume: number;
  pan: number;
  mute: boolean;
  solo: boolean;
  height?: 'compact' | 'normal' | 'large';
  armedForRecord?: boolean;
}

/**
 * One channel-wide pitch-bend lane event (MIDI pitch bend is channel-wide,
 * not per-note). `step` is a fractional pattern-relative step position and
 * `value` is normalized bend in [-1, 1] (0 = centre). Apex assumes a
 * ±2-semitone bend range; hardware sensitivity may differ. A lane holds at
 * most 1,024 events (enforced by `sanitizePitchBendEvents` in
 * `src/state/patternContent.ts`).
 */
export interface PitchBendLaneEvent {
  step: number;
  value: number;
}

/**
 * One channel's sequencer content inside one pattern: its step-sequencer cells
 * and its piano-roll notes. Same shapes as `Channel.steps` / `Channel.notes`.
 */
export interface PatternChannelContent {
  channelId: string;
  steps: boolean[];
  notes: Note[];
  /** Optional pitch-bend lane; absent = no bend events (centre throughout). */
  pitchBendEvents?: PitchBendLaneEvent[];
}

export interface Pattern {
  id: string;
  name: string;
  color: string;
  lengthSteps: number; // usually 16, 32, or 64
  /**
   * Independent patterns: what each channel holds in this pattern while the
   * pattern is NOT the selected one. The selected pattern never carries this
   * field — its content is the live `Channel.steps` / `Channel.notes` that the
   * Channel Rack and Piano Roll edit. A channel without an entry is empty in
   * this pattern. Owned by `src/state/patternContent.ts`; every selection change
   * goes through `selectPatternInProjectState`, which moves content between the
   * two places atomically.
   */
  channelContent?: PatternChannelContent[];
}

export interface FxSlot {
  id: string;
  type: FxType;
  name: string;
  enabled: boolean;
  mix: number; // Wet/Dry 0 - 1.0
  params: Record<string, number | string | boolean>;
  /** Present only for a genuine native VST3 audio-effect insert. */
  vst3Effect?: Vst3Effect;
}

export interface MixerTrack {
  id: number; // 0 is Master, 1-8+ are inserts, 9+ can be sub-busses / sends
  name: string;
  color: string;
  volume: number; // 0 - 1.25 (1.0 = 0dB)
  pan: number; // -1.0 to 1.0
  mute: boolean;
  solo: boolean;
  /**
   * Phase 79: stereoWidth was persisted on every mixer track and populated by
   * presets, but no DSP consumer, no UI control, and no live-sync path ever
   * read it. It is retained as OPTIONAL for backward-compat (old project
   * files still have it); normalizeProjectState strips it from the
   * normalized active ProjectState so it does not survive a save/load cycle.
   * If a future stereo-widener phase implements this, it will re-add the
   * field with a real consumer and a UI control.
   * @deprecated Obsolete Phase 79 — persisted inert value; stripped on load.
   */
  stereoWidth?: number;
  fxSlots: FxSlot[];
  peakL: number;
  peakR: number;
  sidechain?: SidechainSettings;
  routingTargetId?: number; // 0 = Master, or id of sub-group track
  /**
   * @deprecated Legacy pre-Phase-88 inert sends. Still parsed for migration
   * but never written by Phase-88 code; normalizeProjectState migrates
   * non-zero values into `auxSends` on first load.
   */
  sends?: {
    send1: number; // 0 to 1.0 (e.g. Reverb Aux)
    send2: number; // 0 to 1.0 (e.g. Delay Aux)
  };
  /**
   * Phase 88: explicit post-fader aux sends. Each entry is a connection
   * from this track's post-fader output through a dedicated GainNode into
   * the target track's input. `amount` is linear 0..1 gain. At most 2
   * entries; empty or undefined means no sends. Persisted, normalized,
   * and automated via `mixer_send1` / `mixer_send2`.
   */
  auxSends?: Array<{ targetId: number; amount: number }>;
  /**
   * Phase 88: true for a return/aux bus track. An `isAux` track has its
   * own MixerChannel and FX chain (insert→…→Master) and is typically the
   * target of one or more `auxSends`. Not exclusive — any track can be a
   * target — but marking returns helps UI/filtering and stabilizes IDs.
   */
  isAux?: boolean;
}

export interface ProjectMetadata {
  id: string;
  name: string;
  author: string;
  bpm: number;
  timeSignature: [number, number]; // [4, 4]
  /**
   * Phase 1J: metronome/ruler accent grouping used while the meter is 7/8.
   * Optional and additive — projects saved before Phase 1J omit it and resolve
   * to '2+2+3' (see `resolveSevenEightGrouping`). Ignored in other meters.
   */
  sevenEightGrouping?: '2+2+3' | '3+2+2' | '2+3+2';
  /**
   * Phase 1K: recording count-in length in bars — 0 (Off), 1 or 2. Optional
   * and additive — projects saved before Phase 1K omit it and resolve to 0
   * (recording starts immediately, the pre-Phase-1K behaviour). See
   * `resolveCountInBars`.
   */
  countInBars?: 0 | 1 | 2;
  /**
   * Phase 1L: punch-in / punch-out recording window. Optional and additive —
   * projects saved before Phase 1L omit it and record ordinary takes.
   *
   * The window is BAR/BEAT anchored (1-based bar, 1-based metronome pulse, the
   * transport readout's notation) rather than stored as absolute beats, so it
   * follows the same bar-anchored policy as playlist clips: a meter change
   * keeps "bar 9 beat 1" on bar 9 beat 1 and only its length in seconds
   * changes. See `resolvePunchRecording` / `planPunchCapture`.
   */
  punchRecording?: {
    enabled: boolean;
    inBar: number;
    inBeat: number;
    outBar: number;
    outBeat: number;
  };
  /**
   * Phase 16B Stage 1: Song-mode playlist cycle/loop region in 0-based float
   * bars (matching `PlaylistClip.startBar`/`lengthBars`). Optional and
   * additive — projects saved before Phase 16B omit it (loop disabled).
   * Runtime step scheduling quantizes `[startBar, endBar)` to integer
   * transport steps under the resolved meter (`[loopStart, loopEnd)`).
   */
  playlistLoop?: {
    enabled: boolean;
    startBar: number;
    endBar: number;
  };
  swing: number; // 0 - 1.0
  masterVolume: number;
  masterPitch: number;
  created: number;
  updated: number;
  version: string;
  offlineReady: boolean;
  totalEditTimeSeconds: number;
}

export interface CollabComment {
  id: string;
  author: string;
  avatarColor: string;
  timestamp: number;
  barPosition: number;
  text: string;
  resolved: boolean;
}

export interface CollabUser {
  id: string;
  name: string;
  color: string;
  avatar: string;
  role: 'Admin' | 'Producer' | 'Vocalist' | 'Mixing Engineer' | 'Guest';
  status: 'online' | 'editing' | 'idle';
  currentTrack?: string;
  lastActive: string;
}

export interface MidiMapping {
  ccNumber: number;
  targetType: 'channel_vol' | 'channel_pan' | 'mixer_vol' | 'mixer_pan' | 'fx_param' | 'master_vol';
  targetId: string | number;
  paramName?: string;
}

export interface AudioRecording {
  id: string;
  name: string;
  timestamp: number;
  durationSeconds: number;
  waveform: number[];
  audioBufferId?: string;
  audioBlob?: Blob;
  audioUrl?: string;
}

export interface MidiDeviceInfo {
  id: string;
  name: string;
  manufacturer?: string;
  state: string;
  connection?: string;
  type: 'input' | 'output';
  /** True only when an output port is connected, opened (if supported), and has a verified send path without error. */
  usable?: boolean;
  /** Honest human-readable reason when an enumerated port is unavailable or not ready. */
  statusReason?: string;
}

export type MusicalScale = 
  | 'major' 
  | 'minor' 
  | 'harmonic_minor' 
  | 'melodic_minor' 
  | 'dorian' 
  | 'phrygian' 
  | 'lydian' 
  | 'mixolydian' 
  | 'locrian' 
  | 'pentatonic_minor' 
  | 'pentatonic_major' 
  | 'blues' 
  | 'japanese_hirajoshi' 
  | 'arabic_double_harmonic' 
  | 'whole_tone';

export type ChordStampType = 
  | 'none'
  | 'major_triad'
  | 'minor_triad'
  | 'sus2'
  | 'sus4'
  | 'diminished'
  | 'augmented'
  | 'maj7'
  | 'min7'
  | 'dom7'
  | 'min_maj7'
  | 'maj9'
  | 'min9'
  | 'octave_double'
  | 'power_chord_5';

export interface ParametricEqBand {
  id: number;
  type: 'highpass' | 'lowshelf' | 'peaking' | 'highshelf' | 'lowpass';
  frequency: number; // Hz (20 to 20000)
  gain: number; // dB (-18 to +18)
  q: number; // 0.1 to 18
  enabled: boolean;
  color: string;
}

export interface ArrangementMarker {
  id: string;
  name: string; // e.g. "Intro", "Verse", "Build", "Drop", "Chorus", "Bridge", "Outro"
  bar: number; // 0-indexed or 1-indexed bar position (e.g. 1, 9, 17, 33)
  color: string; // Hex badge color
}

export interface MasterMacroKnob {
  id: string;
  name: string;
  value: number; // 0 to 1
  color: string;
  mappings: Array<{
    targetType: 'channel_volume' | 'channel_pan' | 'mixer_volume' | 'mixer_pan' | 'filter_cutoff' | 'reverb_wet' | 'delay_feedback';
    targetId: string | number;
    min: number;
    max: number;
    curve?: 'linear' | 'exponential' | 'logarithmic';
  }>;
}

export interface StemSeparationResult {
  vocalsBlobUrl?: string;
  drumsBlobUrl?: string;
  bassBlobUrl?: string;
  otherBlobUrl?: string;
  originalFileName: string;
  durationSeconds: number;
}

export interface ProjectState {
  meta: ProjectMetadata;
  patterns: Pattern[];
  selectedPatternId: string;
  /** Persistent metadata for every imported sample available to the project. */
  sampleLibrary?: CustomSampleData[];
  /** Phase 19: persistent reusable sample-pack metadata. */
  samplePacks?: SamplePack[];
  channels: Channel[];
  selectedChannelId: string;
  playlistTracks: PlaylistTrack[];
  playlistClips: PlaylistClip[];
  mixerTracks: MixerTrack[];
  selectedMixerTrackId: number;
  nextMixerTrackId: number;
  recordings: AudioRecording[];
  comments: CollabComment[];
  collaborators: CollabUser[];
  midiMappings: MidiMapping[];
  connectedMidiDevices?: MidiDeviceInfo[];
  markers?: ArrangementMarker[];
  /**
   * Phase 54: playlist timeline length in bars — the single authority for
   * playlist clip bounds and the export render window.
   *
   * Optional in the type so project documents written before this phase still
   * load; `normalizeProjectState` always resolves it to a concrete, legal
   * length (`DEFAULT_TIMELINE_BARS` when absent), and revalidates the
   * arrangement against it.
   */
  totalBars?: number;
  vocalTuner?: VocalTunerSettings;
  /**
   * Phase 79: Gross Beat gate state owned by the project. Hydrated into the
   * engine on project load; mutated through the same macro-rack bridge
   * pattern as Phase 51 master macros so save/load, undo/redo, and project
   * replacement all round-trip the gate pattern correctly.
   */
  grossBeatState?: GrossBeatState;
  /** Phase 89: mastering controls belong to the project document, not a component-local state. */
  masteringSuiteState?: MasteringSuiteState;
  macroKnobs?: MasterMacroKnob[];
  /** UI-only persistence marker for an acknowledged missing-audio warning. */
  dismissedMissingAudioSignature?: string;
  /**
   * Phase 12: per-target automation recording mode (`off`/`read`/`write`/
   * `touch`/`latch`). Absent means every target is in `read`, which is the
   * historical playback-only behaviour. See `automationTargetKey` in
   * `src/audio/automationRecording.ts` for the key format, and
   * `normalizeAutomationModes` for the load-time validation.
   */
  automationModes?: AutomationModeSettings;
}
