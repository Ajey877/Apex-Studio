/**
 * Phase 79 — ProjectState audio-consumer registry.
 *
 * Every persisted audio-affecting field in ProjectState (and the nested
 * objects ProjectState owns: Channel, PlaylistClip, MixerTrack,
 * SidechainSettings, ProjectMetadata) must be accounted for here. The
 * purpose is to make it hard to add a new audio-affecting field to
 * ProjectState without either wiring it to a real src/audio/ consumer or
 * explicitly marking it as non-audio/metadata.
 *
 *   - 'consumed'  : a concrete consumer in src/audio/ reads this field
 *                   and affects output. Give the file + a short note.
 *   - 'metadata'  : non-audio UI/document metadata (names, ids, colors,
 *                   comments, timestamps, collaboration state, UI
 *                   preferences, etc.). Persisted but never affects DSP.
 *   - 'ui-intent' : persisted forward-compat intent for a FUTURE DSP
 *                   feature. The UI may surface these as disabled or
 *                   marked "NOT APPLIED", and they MUST be documented as
 *                   intent-only. They MUST NOT be read by any audio
 *                   consumer (if one is added, move them to 'consumed').
 *
 * To add a new audio-affecting field, you must add it to this registry
 * AND provide a consumer (or mark it non-audio metadata). The
 * phase79.projectStateConsumers test enforces that the registry covers
 * every field reachable from ProjectState; if you add a field without
 * classifying it, the test fails.
 *
 * If you REMOVE a field from the types, remove its entry here too. If
 * you add a consumer for an 'ui-intent' field, change its classification
 * to 'consumed' and cite the consumer.
 */

export type AudioFieldClassification =
  | { classification: 'consumed'; consumer: string; note: string }
  | { classification: 'metadata'; note: string }
  | { classification: 'ui-intent'; note: string };

export interface AudioFieldRegistry {
  // path is a dot-separated path relative to ProjectState; arrays use [].
  [fieldPath: string]: AudioFieldClassification;
}

export const PROJECT_STATE_AUDIO_FIELDS: AudioFieldRegistry = {
  'playlistClips[].patternScope': { classification: 'consumed', consumer: 'audioEngine.ts:resolvePlaylistClipLoopLengthSteps / state/patternContent', note: 'Explicit all-channel pattern scheduling, absent preserves legacy clips.' },
  'playlistClips[].audioMixerTrackId': { classification: 'consumed', consumer: 'audioEngine.ts:playAudioClipWithFades', note: 'Pre-master lane bounces return to Master instead of a second lane insert pass.' },
  'playlistClips[].gainDb': { classification: 'consumed', consumer: 'audioEngine.ts:scheduleClipSource (per-instance clipLevelGain stage) + audio/clipGain.ts', note: 'Phase 17: non-destructive per-audio-clip gain in dB (−60…+12, absent = 0 dB unity). Read in the single clip voice builder shared by live playback, renderTimelineOffline, stems and lane bounce; pattern/automation clips never read it and normalizeProjectState strips it from them.' },
  // ---- ProjectMetadata ----
  'meta.bpm':              { classification: 'consumed', consumer: 'audioEngine.ts:setBpm / transport', note: 'Drives transport tempo.' },
  'meta.swing':            { classification: 'consumed', consumer: 'audioEngine.ts:setSwing / swingOffsetSecondsForStep', note: 'Shifts every off-step.' },
  'meta.masterVolume':     { classification: 'consumed', consumer: 'audioEngine.ts:setMasterVolume (Phase 79 wire)', note: 'Master bus gain at project load/undo.' },
  'meta.masterPitch':      { classification: 'metadata', note: 'Reserved for future master pitch; not consumed today.' },
  'meta.name':             { classification: 'metadata', note: 'Display only.' },
  'meta.author':           { classification: 'metadata', note: 'Display only.' },
  'meta.id':               { classification: 'metadata', note: 'Document id.' },
  'meta.timeSignature':    { classification: 'consumed', consumer: 'audioEngine.ts:setTimeSignature / transport / render', note: 'Sets the resolved bar grid: 4/4, 3/4, mechanical 6/8, or 7/8; unsupported/missing values fall back to 4/4.' },
  'meta.sevenEightGrouping': { classification: 'consumed', consumer: 'audioEngine.ts:setSevenEightGrouping / metronome + playlist ruler', note: 'Phase 1J: 7/8 accent grouping (2+2+3, 3+2+2, 2+3+2) for metronome clicks and ruler ticks; missing/unknown resolves to 2+2+3. Never moves notes or clips.' },
  'meta.countInBars':      { classification: 'consumed', consumer: 'audioEngine.ts:setCountInBars / countInScheduler.ts', note: 'Phase 1K: recording count-in length (0=Off, 1, 2 bars) using the meter pulse layout; missing/unknown resolves to 0. Never moves notes or clips.' },
  'meta.punchRecording':   { classification: 'consumed', consumer: 'audioEngine.ts:setPunchRecording / beginPunchRecording / punchCaptureWindow.ts', note: 'Phase 1L: bar/beat-anchored punch window. Capture starts at punch-in (after the count-in pre-roll) and stops at punch-out; the take is placed at the punch-in bar. Disabled/missing keeps ordinary recording. Never moves or deletes other clips.' },
  'meta.playlistLoop':     { classification: 'consumed', consumer: 'audioEngine.ts:setPlaylistLoop / transport.ts:setSongLoop (Phase 16B Stage 1)', note: 'Phase 16B Stage 1: Song-mode playlist loop [startBar, endBar) in 0-based float bars quantized to integer transport steps [loopStart, loopEnd) under the active meter; missing/disabled keeps linear Song playback.' },
  'meta.created':          { classification: 'metadata', note: 'Timestamp.' },
  'meta.updated':          { classification: 'metadata', note: 'Timestamp.' },
  'meta.version':          { classification: 'metadata', note: 'Display string.' },
  'meta.offlineReady':     { classification: 'metadata', note: 'UI cache hint.' },
  'meta.totalEditTimeSeconds': { classification: 'metadata', note: 'Telemetry.' },

  // ---- Top-level arrays / scalars ----
  'patterns':              { classification: 'consumed', consumer: 'audioEngine transport / patternLength; audioEngine.triggerCurrentStep (Song Mode) via state/patternContent', note: 'Sequencer pattern data: declared length, and each non-selected pattern\'s own channel content (`Pattern.channelContent`) that Song Mode pattern clips play.' },
  'selectedPatternId':     { classification: 'metadata', note: 'UI selection.' },
  'sampleLibrary':         { classification: 'consumed', consumer: 'audioEngine.sampleBuffer map', note: 'Sample persistence; engine reads buffers by id.' },
  'samplePacks':           { classification: 'metadata', note: 'Sample-pack catalog metadata.' },
  'channels':              { classification: 'consumed', consumer: 'audioEngine channel graph', note: 'Channel voices/parameters drive the mixer.' },
  // ---- Phase 8B wavetable instrument (Channel.wavetable) ----
  // Every leaf below is read by renderWavetableVoice through
  // audio/wavetableTables.ts, in live playback and offline export alike.
  'channels[].wavetable':              { classification: 'consumed', consumer: 'audio/wavetableTables.ts + audio/instruments/wavetableSynth.ts', note: 'Phase 8B wavetable settings; absent on pre-8B projects, where DEFAULT_WAVETABLE_PARAMETERS apply.' },
  'channels[].wavetable.morph':        { classification: 'consumed', consumer: 'wavetableTables.morphFrameAmplitudes', note: 'Interpolates the six waveform frames that build the oscillator table.' },
  'channels[].wavetable.harmonics':    { classification: 'consumed', consumer: 'wavetableTables.buildWavetableShape', note: 'Scales partials 1–8 of the generated cycle before band limiting.' },
  'channels[].wavetable.warpMode':     { classification: 'consumed', consumer: 'wavetableTables.warpSource', note: 'Selects none/pwm/bend/sync; unsupported modes never reach the engine.' },
  'channels[].wavetable.warpAmount':   { classification: 'consumed', consumer: 'wavetableTables.warpSource', note: 'Depth of the selected warp mode.' },
  'channels[].wavetable.unisonVoices': { classification: 'consumed', consumer: 'instruments/wavetableSynth.ts', note: 'Number of bounded (max 7) unison oscillators per note.' },
  'channels[].wavetable.unisonDetuneCents': { classification: 'consumed', consumer: 'instruments/wavetableSynth.ts', note: 'Half-spread of unison detune in cents.' },
  'channels[].wavetable.unisonSpread': { classification: 'consumed', consumer: 'instruments/wavetableSynth.ts', note: 'Per-voice StereoPanner spread when the context supports panners.' },
  'channels[].midiOutput': { classification: 'consumed', consumer: 'audio/midiOutputScheduler.ts + audio/audioEngine.ts', note: 'Phase 1 external MIDI output routing for the channel (device, MIDI channel 1-16, off/mirror/external mode).' },
  'channels[].midiOutput.outputDeviceId': { classification: 'consumed', consumer: 'audio/midiOutputScheduler.ts', note: 'Exact Web MIDI output port ID; preserved verbatim when disconnected and never substituted.' },
  'channels[].midiOutput.midiChannel': { classification: 'consumed', consumer: 'audio/midiOutputScheduler.ts + utils/exportUtils.ts', note: 'Target MIDI channel 1-16 encoded into status nibble 0-15.' },
  'channels[].midiOutput.mode': { classification: 'consumed', consumer: 'audio/audioEngine.ts + audio/midiOutputScheduler.ts', note: 'Controls off vs mirror vs external-only internal audio suppression and MIDI transmission.' },
  'channels[].freeze': { classification: 'consumed', consumer: 'state/trackFreeze.ts + audio/audioEngine.ts (refreshChannelFreezes)', note: 'Phase 10H Track Freeze record. While its fingerprint matches the current source and its audio is loaded, Song playback and Song renders play the frozen asset instead of the channel instrument.' },
  'channels[].freeze.version': { classification: 'consumed', consumer: 'state/trackFreeze.isChannelFreezeRecord', note: 'Record format; an unknown version is dropped on load and the channel plays live.' },
  'channels[].freeze.audioBufferId': { classification: 'consumed', consumer: 'audio/audioEngine.ts (startDueFreezeSources) + state/projectPersistence.getAudioIdsForProject', note: 'Durable audio asset that holds the frozen PCM; hydrated, backed up and reclaimed like every other project audio id.' },
  'channels[].freeze.sourceFingerprint': { classification: 'consumed', consumer: 'state/trackFreeze.resolveChannelFreezeStatus', note: 'Fingerprint of the baked source; a mismatch makes the freeze Stale and the instrument plays instead.' },
  'channels[].freeze.frozenAt': { classification: 'metadata', note: 'Wall-clock time of the freeze render; display only.' },
  'channels[].freeze.sampleRate': { classification: 'consumed', consumer: 'state/trackFreeze.isChannelFreezeSampleExact (audio/audioEngine.ts renderTimelineOffline)', note: 'Sample rate of the frozen asset. An offline render at another rate renders the instrument instead of resampling the frozen audio.' },
  'channels[].freeze.frameCount': { classification: 'metadata', note: 'Length of the frozen asset in frames; display only.' },
  'channels[].freeze.leadInFrames': { classification: 'consumed', consumer: 'state/trackFreeze.isChannelFreezeSampleExact (audio/audioEngine.ts renderTimelineOffline)', note: 'Lead-in of the freeze render. An offline render substitutes the frozen audio only on the same render-quantum phase and sample rate, where it is sample-exact; otherwise it renders the instrument.' },
  'channels[].freeze.contentSeconds': { classification: 'metadata', note: 'Timeline end of the frozen content at freeze time; display only.' },
  'channels[].freeze.tailSeconds': { classification: 'metadata', note: 'Rendered decay tail in seconds; display only.' },
  'channels[].freeze.tailDecayed': { classification: 'metadata', note: 'Whether the instrument had decayed by the end of the rendered tail; drives a UI warning only.' },
  'channels[].freeze.audioUnavailable': { classification: 'consumed', consumer: 'state/trackFreeze.resolveChannelFreezeStatus', note: 'Hydration flag: the frozen asset could not be restored, so the channel plays its instrument and the UI reports Missing audio.' },
  'selectedChannelId':     { classification: 'metadata', note: 'UI selection.' },
  'playlistTracks':        { classification: 'consumed', consumer: 'audioEngine playlist scheduler', note: 'Lanes for clip placement + lane mute.' },
  'playlistClips':         { classification: 'consumed', consumer: 'audioEngine playlist scheduler', note: 'Clip triggers drive playback.' },
  'mixerTracks':           { classification: 'consumed', consumer: 'audioEngine mixer graph', note: 'Mixer volumes/pan/routing/FX/sends.' },
  'selectedMixerTrackId':  { classification: 'metadata', note: 'UI selection.' },
  'nextMixerTrackId':      { classification: 'metadata', note: 'Identity allocator.' },
  'recordings':            { classification: 'consumed', consumer: 'audioEngine recording playback / hydration', note: 'Recorded-take buffers.' },
  'comments':              { classification: 'metadata', note: 'Collaboration comments.' },
  'collaborators':         { classification: 'metadata', note: 'Collaboration presence.' },
  'midiMappings':          { classification: 'consumed', consumer: 'midiMappingRuntime.ts', note: 'CC → parameter bridge.' },
  'connectedMidiDevices':  { classification: 'metadata', note: 'Hardware device list for reconnect.' },
  'markers':               { classification: 'metadata', note: 'Arrangement markers.' },
  'totalBars':             { classification: 'consumed', consumer: 'playlistTimeline (render window + export)', note: 'Phase 54 timeline length authority.' },
  'vocalTuner':            { classification: 'ui-intent', note: 'Disabled "NOT APPLIED" panel; persisted for future phase. No consumer in src/audio/.' },
  'grossBeatState':        { classification: 'consumed', consumer: 'audioEngine master gate (grossBeatGate.resolveGrossBeatGateGain)', note: 'Phase 79 master-bus amplitude gate; applied live AND in offline export.' },
  'macroKnobs':            { classification: 'consumed', consumer: 'macroMappings.ts:resolveMacroRack', note: 'Phase 51 macro-rack resolution drives mapped params at mutation time.' },
  'dismissedMissingAudioSignature': { classification: 'metadata', note: 'UI-only ack flag.' },
  'automationModes':       { classification: 'consumed', consumer: 'audio/automationRecording.ts resolveAutomationMode (App capture path)', note: 'Phase 12: per-target automation recording mode (off/read/write/touch/latch). Read by the recording capture path only; playback of the lane is unchanged, so `off` does not mute an existing lane.' },
  'playlistClips[].automationPoints': { classification: 'consumed', consumer: 'audioEngine.ts interpolateAutomationCurve / applyAutomationValue (live + renderTimelineOffline)', note: 'Automation lane payload. Phase 12 records into this same array; there is no second curve store.' },
  'playlistClips[].automationTarget': { classification: 'consumed', consumer: 'audioEngine.ts applyAutomationValue / fxParameterControl.resolveFxParameterUpdate', note: 'Automation lane addressing; also keys the Phase 12 per-target recording mode through automationTargetKey().' },

  // ---- Channel fields (selected audio-relevant ones; see .channels[] consumer) ----
  // We don't enumerate every leaf of Channel here; the registry instead
  // asserts that any channel.synthParams sub-key that matches an audio
  // parameter is either consumed or on the ui-intent allowlist. Tests
  // below do the leaf-level check by explicitly disallowing known-bad
  // legacy field names.

  // ---- MixerTrack fields (mixerTracks[] is consumed; per-leaf enforcement
  // is in the test — it rejects any non-allowlisted keys that look like
  // audio DSP state.) ----

  // ---- Phase 80: FxSlot fields (mixerTracks[].fxSlots[] is consumed) ----
  // FxSlot itself is consumed via liveFxChainHardening.createEffect
  // (rebuilds the AudioParam-based chain at construction) and the
  // live bridge (applyLiveFxChainMix / applyLiveFxSlotParameter updates
  // the running AudioParam values without a rebuild). The full parameter
  // catalog is in src/audio/fxParameterContract.ts: every param in that
  // file is a real AudioParam on a real AudioEffect, and the
  // phase80.fxParameterContract test guards it.
  'mixerTracks[].fxSlots[].type':    { classification: 'consumed', consumer: 'liveFxChainHardening.createEffect', note: 'Phase 80 — selects the AudioEffect factory at chain construction.' },
  'mixerTracks[].fxSlots[].enabled': { classification: 'consumed', consumer: 'liveFxChainHardening.buildChain (skip when false)', note: 'Phase 80 — disabled slots are not wired into the live or offline chain.' },
  'mixerTracks[].fxSlots[].mix':     { classification: 'consumed', consumer: 'audioEngine.setFxSlotMix / applyLiveFxChainMix (live + offline)', note: 'Phase 80 — wet/dry mix of the slot, owned by the WetDryEffect wrapper. Live-updatable.' },
  'mixerTracks[].fxSlots[].params':  { classification: 'consumed', consumer: 'liveFxChainHardening.createEffect + audioEngine.setFxSlotParameter', note: 'Phase 80 — slot-param dict. Each key is registered in src/audio/fxParameterContract.ts and routes to a real AudioParam on a real AudioEffect. Live-updatable for the AudioParam-updatable families (equalizer, compressor, delay, limiter). The remaining families (distortion, bitcrusher, tape_saturation, chorus) deliberately have no entry in the contract; a future phase that adds live editing for them must (a) wire an AudioParam in the AudioEffect and (b) register the params in the contract — there is no path that lets a slot param reach DSP without both.' },
  'mixerTracks[].fxSlots[].id':      { classification: 'metadata', note: 'Slot id; used by the live bridge to look up the WetDryEffect on the running chain.' },
  'mixerTracks[].fxSlots[].name':    { classification: 'metadata', note: 'UI display only.' },
};

/**
 * Explicit list of audio-affecting field names that have been stripped in
 * Phase 79 and MUST NOT return on the persisted types without moving to
 * 'consumed' (with a real src/audio/ consumer). Any re-addition of these
 * names anywhere under ProjectState/Channel/MixerTrack/PlaylistClip will
 * fail the consumer-invariant test.
 */
export const STRIPPED_INERT_FIELDS: ReadonlyArray<string> = [
  // Sidechain UI ghosts (Phase 79)
  'threshold',       // on SidechainSettings — was UI-only slider, no level detector
  'lowFreqOnly',     // on SidechainSettings — UI-only toggle, no crossover DSP
  'highPassFilterHz',// on SidechainSettings — UI-only slider, no detector filter
  'gainReductionDb', // on SidechainSettings — phantom readout, zero writers
  // Mixer-track ghost
  'stereoWidth',     // on MixerTrack — no StereoPanner width automation
  // Clip ghost
  'spatialAudio',    // on PlaylistClip — no binaural/panner/spatializer DSP
];
