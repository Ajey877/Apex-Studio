import { barsToBeats, beatsToSeconds, resolveProjectTimeSignature } from './music/musicalTime';
import { DEFAULT_MASTERING_SUITE_STATE } from './audio/masteringState';
import {
  WORKSPACE_LAYOUT_LIMITS,
  WORKSPACE_LAYOUT_KEYS,
  clamp,
  loadBrowserWidth,
  loadDensity,
  loadInspectorWidth,
  normalizeBrowserWidth,
  normalizeDensity,
  normalizeInspectorWidth,
  writeWorkspaceLayoutPreference,
} from './state/workspaceLayout';
import React, { useState, useEffect, useLayoutEffect, useCallback, useMemo, useRef } from 'react';
import { 
  ProjectState, 
  ViewMode, 
  PlayMode, 
  Channel, 
  InstrumentType, 
  PlaylistTrack, 
  PlaylistClip, 
  MixerTrack, 
  Note,
  FxType, 
  FxSlot, 
  AudioRecording, 
  ProjectMetadata,
  Pattern,
} from './types/daw';
import { audioEngine, type MidiEventPayload, type PlaybackStateUpdate } from './audio/audioEngine';
import { getVst3Bridge, type Vst3Effect, type Vst3ParameterChange } from './audio/nativeVst3Types';
import { Vst3EditorWindowPanel } from './components/Vst3EditorWindowPanel';
import { NativeVst3EditorSession, supportsNativeVst3Editor } from './audio/nativeVst3EditorSession';
import { MidiCcMappingRuntime, MidiNoteInputRuntime, isRackChannelAudible } from './audio/midiMappingRuntime';
import { MidiPerformanceRecorder, appendRecordedNotesToChannelInProjectState, type MidiRecordingClock } from './audio/midiRecording';
import {
  AutomationRecordingRuntime,
  automationModeForTarget,
  mixerTrackVolumeNormalized,
} from './audio/automationRecordingRuntime';
import {
  automationTargetKey as automationTargetKeyOf,
  isAutomationRecordingMode,
  readAutomationTargetValue,
  resolveAutomationMode,
  setAutomationMode,
} from './audio/automationRecording';
import { channelVolumeToNormalized, panToNormalized } from './audio/parameterScaling';
import { formatFxSlotTargetId } from './audio/fxParameterControl';
import { finishMidiTake, type FinishMidiTakeOptions } from './audio/midiTakeBoundary';
import { VirtualMidiInputBridge } from './audio/virtualMidiInput';
import { 
  DEFAULT_PROJECT, 
  createDefaultMixerTracks, 
  createDefaultPlaylistTracks 
} from './audio/presets';
import { allocateMixerTrackIdentity, appendChannelWithAllocatedMixerTrackId } from './state/mixerTrackIdentity';
import { deleteChannelFromProjectState, normalizeProjectState } from './state/projectState';
import { reapplyMacroRackOnHydration } from './state/macroMappings';
import {
  DEFAULT_PATTERN_LENGTH_STEPS,
  getSelectedPattern,
  getSelectedPatternLengthSteps,
  setPatternLengthStepsInProjectState
} from './state/patternLength';
import { getHistoryAudioIds, getAudioIdsForProject, hydrateProjectAudio, persistProjectBundleImport, persistProjectState, reconcilePersistedAudio, restorePersistedProjectState, saveAndReconcileProjectState, type PreparedAudioFile } from './state/projectPersistence';
import { ProjectBackupError, backupProjectBeforeReplacement } from './state/projectBackup';
import { ProjectBundleCommitCancelledError } from './audio/audioPersistence';
import type { BundleAudioImportPlan } from './components/projectBundleImport';
import { runBundleImportCommit } from './components/projectBundleImport';
import { getSampleBufferPersistenceController, waitForSampleBufferPersistence } from './audio/sampleBufferPersistence';
import { freezeChannel, unfreezeChannel } from './audio/channelFreezeWorkflow';
import { channelFreezeSourceFromProject, resolveChannelFreezeStatus, type ChannelFreezeStatus } from './state/trackFreeze';
import { getProjectSessionBlobUrls, replaceProjectSessionBlobUrls, sessionBlobUrlRegistry } from './state/sessionBlobUrlRegistry';
import { planProjectReplacement, runProjectReplacementAfterBackup, runProjectReplacementAfterBackupAndCommit, type ProjectReplacementCommitOutcome, type ProjectReplacementPlan, type ProjectReplacementSource } from './state/projectReplacement';
import {
  collectMissingAudioAssets,
  describeMissingAudioAssets,
  getMissingAudioAssetsSignature
} from './state/audioAssetAvailability';
import { createPunchRecordingPlaylistClip, createRecordingPlaylistClip, getRecordingAudioBufferId, trimAudioBufferToSeconds, validateRecordingTargetTrack, type PunchClipPlacement } from './audio/recordingPipeline';
import { applyCompRegionsToClips } from './audio/takeCompRegions';
import { findMatchingTakeGroup, addTakeToProjectClips, selectActiveTake } from './audio/takeLaneManager';
import { createHistory, type ProjectHistory, resolveSaveShortcut, resolveUndoRedoShortcut } from './state/projectHistory';
import { KEY_NOTE_MAP, MusicalKeyboardHeldNotes, getKeyboardNotePitch } from './state/musicalKeyboard';
import { fullscreenController } from './state/fullscreen';
import { createNewSessionRequest } from './state/newSession';
import { getProjectTimelineBars, setTimelineBarsInProjectState } from './state/playlistTimeline';
import { resolveApplicationMenuShortcut, type ApplicationMenuCommandId } from './state/applicationMenu';
import {
  createApplicationMenuCommandState,
  runApplicationMenuCommand,
  type ApplicationMenuCommandDeps
} from './state/applicationMenuCommands';
import { commitRecordingForCurrentProject, isRecordingProjectGenerationCurrent, nextRecordingProjectGeneration } from './state/recordingProjectLifecycle';
import { isPureAdditivePlaylistClipAppend, resolveAdditivePlaylistClipPublication } from './state/playlistAudioPublication';
import {
  describeRejectedPlaylistAudioClips,
  isPublishablePlaylistClip,
  resolvePlaylistClipPublication
} from './state/playlistClipIntegrity';
import { synchronizeBeforeRuntimePublication } from './state/runtimeStatePublication';
import { canonicalProjectJson, sanitizeProjectSnapshot } from './state/projectHistory';
import { resynchronizeLiveEngineFromProjectState } from './state/liveEngineResynchronization';
import { addEmptyPatternToProjectState, clonePatternInProjectState, selectPatternInHistory, selectPatternInProjectState } from './state/patternContent';
import { audioToMidiNewPatternLengthSteps, commitAudioToMidiNotes } from './state/audioToMidiCommit';
import { commitThemeSelection, readThemePreference, type ThemeMode } from './state/theme';
import {
  ContinuousHistoryBatcher,
  addCollabCommentInProjectState,
  addFxSlotToProjectState,
  applyRuntimeProjectStateMutation,
  addPatternToProjectState,
  createLocalCollabComment,
  deleteFxSlotFromProjectState,
  moveFxSlotInProjectState,
  getChannelUpdateLabel,
  getFxUpdateLabel,
  getMetaUpdateLabel,
  getMixerUpdateLabel,
  getPatternUpdateLabel,
  isContinuousChannelUpdate,
  isContinuousFxUpdate,
  isContinuousMetaUpdate,
  isContinuousMixerUpdate,
  toggleCollabCommentResolvedInProjectState,
  updateChannelInProjectState,
  updateFxSlotInProjectState,
  updateMacroRackInProjectState,
  updateMidiMappingsInProjectState,
  updateMixerTrackInProjectState,
  updateProjectMetadataInProjectState,
  setProjectTimeSignatureInProjectState,
  setSevenEightGroupingInProjectState,
  setRecordingCountInBarsInProjectState,
  setPunchRecordingInProjectState,
  getTimeSignatureEditLabel,
  updateGrossBeatInProjectState,
  updateVocalTunerInProjectState
} from './state/projectMutations';
import type { PunchRecordingSettings } from './music/punchRecording';
import { resolvePunchRecording, validatePunchRecording } from './music/punchRecording';
import { resolveSevenEightGrouping } from './music/meterPulse';
import { DEFAULT_GROSS_BEAT_STATE } from './state/projectState';

// Component Suite
import { ApplicationMenuBar } from './components/ApplicationMenuBar';
import { TransportBar } from './components/TransportBar';
import { ChannelRack } from './components/ChannelRack';
import { PianoRoll } from './components/PianoRoll';
import { PlaylistArranger } from './components/PlaylistArranger';
import { Mixer } from './components/Mixer';
import { Vst3StatusBanner } from './components/Vst3InstrumentPanel';
import { InstrumentRack } from './components/InstrumentRack';
import { SampleSlicerPanel } from './components/SampleSlicerPanel';
import { SampleLibraryPanel } from './components/SampleLibraryPanel';
import { StudioBrowser } from './components/StudioBrowser';
import { StatusBar } from './components/StatusBar';

// Modals
import { AudioRecorderModal } from './components/AudioRecorderModal';
import { ExportModal } from './components/ExportModal';
import { CollaborationModal } from './components/CollaborationModal';
import { AnalyticsModal } from './components/AnalyticsModal';
import { ProjectManagerModal } from './components/ProjectManagerModal';
import { HotkeysModal } from './components/HotkeysModal';
import { ProjectSettingsModal } from './components/ProjectSettingsModal';
import { OrientationLockModal } from './components/OrientationLockModal';
import { MidiControllerModal } from './components/MidiControllerModal';
import { ParametricEqModal } from './components/ParametricEqModal';
import { MasteringSuiteModal } from './components/MasteringSuiteModal';
import { ArpeggiatorModal } from './components/ArpeggiatorModal';
import { SampleManagerModal } from './components/SampleManagerModal';
import { GrossBeatModal } from './components/GrossBeatModal';
import { AudioSlicerModal } from './components/AudioSlicerModal';
import { VocalTunerModal } from './components/VocalTunerModal';
import { MidiLearnModal } from './components/MidiLearnModal';
import { MultiZoneSamplerModal } from './components/MultiZoneSamplerModal';
import { WavetableSynthModal } from './components/WavetableSynthModal';
import { TakeCompingModal } from './components/TakeCompingModal';
import { SidechainRoutingModal } from './components/SidechainRoutingModal';
import { AudioToMidiModal, type AudioToMidiCommitRequest, type AudioToMidiCommitOutcome } from './components/AudioToMidiModal';
import { DesktopAppModal } from './components/DesktopAppModal';
import { WaveformEditorModal } from './components/WaveformEditorModal';
import { commitWaveformSession, isWaveformSessionCurrent, publishWaveformClip } from './audio/waveformEditorCommit';
import { WarpAudioProcessorModal } from './components/WarpAudioProcessorModal';
import { DEFAULT_INCLUDE_MIXER_FX } from './components/exportMixerFxPreference';
import { MasterMacroRackModal } from './components/MasterMacroRackModal';
import { ProjectBundleZipModal } from './components/ProjectBundleZipModal';
import { AppearanceSettingsModal } from './components/AppearanceSettingsModal';
import { AudioSettingsModal } from './components/AudioSettingsModal';
import { ProjectReplaceConfirmModal } from './components/ProjectReplaceConfirmModal';
import { hasOpenModalDialog } from './components/ModalFrame';

import { AlertTriangle, X } from 'lucide-react';

type ProjectLoadResult = boolean | { committed: true; warning?: string };

interface BundleProjectLoadRequest {
  plan: BundleAudioImportPlan;
  controller: AbortController;
  isCurrent: () => boolean;
  onCommitted: () => void;
}

interface PendingProjectReplacement {
  requestId: number;
  incomingState: ProjectState;
  plan: ProjectReplacementPlan;
  resolve: (result: ProjectLoadResult) => void;
  isWorking: boolean;
  backupError: string | null;
  error: string | null;
  didCommit: boolean;
  bundleImport?: BundleProjectLoadRequest;
}

export function App() {
  // --- Core DAW State ---
  const [projectState, setProjectState] = useState<ProjectState>(DEFAULT_PROJECT);
  const [isProjectHydrating, setIsProjectHydrating] = useState(true);
  const projectPersistenceReadyRef = useRef(false);
  const hasUnsavedChangesRef = useRef(false);
  const skipNextAutosaveStateRef = useRef<ProjectState | null>(null);
  const lifecycleSavePromiseRef = useRef<Promise<boolean> | null>(null);
  const committedBundlePublicationRef = useRef(false);
  const blockedStaleProjectSaveRef = useRef<ProjectState | null>(null);
  const projectSaveGenerationRef = useRef(0);
  const [saveError, setSaveError] = useState<string | null>(null);
  // Phase 8C (P1-11): missing audio must be visible in the app, not only in the
  // console. The banner re-appears whenever the set of missing assets changes.
  const [dismissedMissingAudioSignature, setDismissedMissingAudioSignature] = useState<string | null>(null);
  // Phase 8A: destructive project replacement waits for explicit confirmation (and a backup).
  const [pendingReplacement, setPendingReplacement] = useState<PendingProjectReplacement | null>(null);
  const pendingReplacementRef = useRef<PendingProjectReplacement | null>(null);
  const replacementRequestIdRef = useRef(0);
  const activeBundleImportRef = useRef<{ requestId: number; controller: AbortController; didCommit: boolean } | null>(null);
  const projectReplacementWorkRef = useRef<Promise<unknown> | null>(null);
  const [currentView, setCurrentView] = useState<ViewMode>('channel_rack');
  const [playMode, setPlayMode] = useState<PlayMode>('pat');
  // Phase 10H: Track Freeze UI state. The freeze itself lives in the project
  // document (`Channel.freeze`); these only describe an operation in flight.
  const [freezeBusyChannelId, setFreezeBusyChannelId] = useState<string | null>(null);
  const [freezeMessage, setFreezeMessage] = useState<{ tone: 'info' | 'error'; text: string } | null>(null);
  const freezeBusyRef = useRef(false);
  const [isPlaying, setIsPlaying] = useState(false);
  const [isRecording, setIsRecording] = useState(false);
  // MIDI performance recording (Piano Roll): the recorder instance is the
  // source of truth for an in-flight take; React state only mirrors it for UI.
  const midiRecorderRef = useRef<MidiPerformanceRecorder | null>(null);
  const midiNoteIdCounterRef = useRef(0);
  if (midiRecorderRef.current === null) {
    midiRecorderRef.current = new MidiPerformanceRecorder({
      createNoteId: sequence => `midi-rec-${Date.now()}-${midiNoteIdCounterRef.current++}-${sequence}`,
    });
  }
  // Live instrument monitor for the virtual-input bridge (the same runtime the
  // hardware path drives). Populated inside the MIDI effect below.
  const midiNoteRuntimeRef = useRef<MidiNoteInputRuntime | null>(null);
  // Shared virtual-input bridge: routes on-screen note controls through the same
  // normalized event path the recorder consumes. Lazily created once.
  const virtualMidiInputRef = useRef<VirtualMidiInputBridge | null>(null);
  if (virtualMidiInputRef.current === null) {
    virtualMidiInputRef.current = new VirtualMidiInputBridge({
      getLiveMonitor: () => midiNoteRuntimeRef.current,
      getRecorder: () => midiRecorderRef.current,
      getClock: () => audioEngine.getTransportMusicalPosition(),
    });
  }
  // Computer-keyboard (QWERTY/numpad) note lifecycle: the global key handler
  // delegates press/release to this tracker, which stores the pitch resolved
  // at keydown per physical key code and speaks note-on/off to the bridge
  // above — so keyboard playing is live-monitored and recorded through the
  // same transport-stamped path as hardware and on-screen keys.
  const heldKeyboardNotesRef = useRef<MusicalKeyboardHeldNotes | null>(null);
  if (heldKeyboardNotesRef.current === null) {
    heldKeyboardNotesRef.current = new MusicalKeyboardHeldNotes(() => virtualMidiInputRef.current);
  }
  // Transport-boundary finalizer (pause/seek/mode switch/stop/Song end/device
  // disconnect): closes the active take at the pre-boundary clock and releases
  // held live-monitor notes. Handlers defined before the MIDI section reach
  // the current finalizer through this ref.
  const finalizeMidiRecordingRef = useRef<((clock?: MidiRecordingClock) => void) | null>(null);
  const cancelMidiRecordingRef = useRef<(() => void) | null>(null);
  const toggleMidiRecordingRef = useRef<(() => void) | null>(null);
  const [isMidiRecording, setIsMidiRecording] = useState(false);
  const [midiRecordingTargetLabel, setMidiRecordingTargetLabel] = useState<string | null>(null);
  const [midiRecordedNoteCount, setMidiRecordedNoteCount] = useState(0);
  const [currentStep, setCurrentStep] = useState(0);
  const [currentBar, setCurrentBar] = useState(1);
  const [metronome, setMetronome] = useState(false);
  const [selectedChannelId, setSelectedChannelId] = useState<string>(DEFAULT_PROJECT.channels[0]?.id || 'ch-1');
  const [selectedTrackId, setSelectedTrackId] = useState<number>(0); // 0 = Master
  /**
   * Phase 52: the playlist's selected clip id, published up from
   * PlaylistArranger. Timeline tools (the Warp processor) use it so they edit
   * the clip the user selected instead of whichever clip happened to be first
   * in the array.
   */
  const [selectedPlaylistClipId, setSelectedPlaylistClipId] = useState<string | null>(null);

  // Project-wide history preserving channels, notes, playlist, and markers.
  const projectHistoryRef = useRef<ProjectHistory>(createHistory(DEFAULT_PROJECT));
  const playlistInteractionActiveRef = useRef(false);
  const projectStateRef = useRef<ProjectState>(DEFAULT_PROJECT);
  const recordingProjectGenerationRef = useRef(0);
  const cancelRecordingForReplacementRef = useRef<(() => Promise<void>) | null>(null);
  const [projectHistoryVersion, setProjectHistoryVersion] = useState(0);

  // --- Studio Browser / Sidebar State ---
  const [isSidebarOpen, setIsSidebarOpen] = useState(() => {
    try {
      const raw = typeof window !== 'undefined' ? window.localStorage.getItem('apex:browserCollapsed') : null;
      if (raw === 'true') return false;
      if (raw === 'false') return true;
    } catch {}
    if (typeof window !== 'undefined') {
      return window.innerWidth >= 1024;
    }
    return false;
  });
  const [browserSearch, setBrowserSearch] = useState('');
  const [expandedFolders, setExpandedFolders] = useState<Record<string, boolean>>({
    'instruments': true,
    'drums': true,
    'presets': true
  });
  const [previewingAudio, setPreviewingAudio] = useState<string | null>(null);

  // --- UI-02: Resizable workspace shell & density ---
  const [density, setDensity] = useState<'compact' | 'comfy'>(() => {
    try { return loadDensity(); } catch { return 'comfy'; }
  });
  const [browserExpandedWidth, setBrowserExpandedWidth] = useState<number>(() => {
    try { return loadBrowserWidth(); } catch { return WORKSPACE_LAYOUT_LIMITS.browser.default; }
  });
  const [inspectorExpandedWidth, setInspectorExpandedWidth] = useState<number>(() => {
    try { return loadInspectorWidth(); } catch { return WORKSPACE_LAYOUT_LIMITS.inspector.default; }
  });
  const [isInspectorOpen, setIsInspectorOpen] = useState<boolean>(() => {
    try {
      const raw = typeof window !== 'undefined' ? window.localStorage.getItem('apex:inspectorCollapsed') : null;
      if (raw === 'true') return false;
      if (raw === 'false') return true;
    } catch {}
    return false;
  });
  const browserWidth = isSidebarOpen ? browserExpandedWidth : WORKSPACE_LAYOUT_LIMITS.browser.collapsed;
  const inspectorWidth = isInspectorOpen ? inspectorExpandedWidth : WORKSPACE_LAYOUT_LIMITS.inspector.collapsed;
  const activeGutterRef = useRef<'browser' | 'inspector' | null>(null);
  const isResizingRef = useRef(false);
  const [isResizing, setIsResizing] = useState(false);
  const gutterCleanupRef = useRef<(() => void) | null>(null);

  const handleBrowserGutterPointerDown = useCallback((event: React.PointerEvent) => {
    if (!isSidebarOpen) return;
    event.preventDefault();
    const target = event.currentTarget as HTMLElement;
    try { (target as any).setPointerCapture?.(event.pointerId); } catch {}
    // cleanup any previous drag (small-window rapid switch edge case)
    gutterCleanupRef.current?.();
    activeGutterRef.current = 'browser';
    isResizingRef.current = true;
    setIsResizing(true);
    const onMove = (e: PointerEvent) => {
      if (activeGutterRef.current !== 'browser') return;
      const rect = (document.getElementById('apex-workspace-main') as HTMLElement | null)?.getBoundingClientRect();
      const baseLeft = rect ? rect.left : 0;
      const next = clamp(e.clientX - baseLeft, WORKSPACE_LAYOUT_LIMITS.browser.min, WORKSPACE_LAYOUT_LIMITS.browser.max);
      setBrowserExpandedWidth(normalizeBrowserWidth(next));
    };
    const onUp = () => {
      activeGutterRef.current = null;
      isResizingRef.current = false;
      setIsResizing(false);
      gutterCleanupRef.current = null;
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
    };
    gutterCleanupRef.current = onUp;
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
  }, [isSidebarOpen]);

  const handleInspectorGutterPointerDown = useCallback((event: React.PointerEvent) => {
    if (!isInspectorOpen) return;
    event.preventDefault();
    const target = event.currentTarget as HTMLElement;
    try { (target as any).setPointerCapture?.(event.pointerId); } catch {}
    gutterCleanupRef.current?.();
    activeGutterRef.current = 'inspector';
    isResizingRef.current = true;
    setIsResizing(true);
    const onMove = (e: PointerEvent) => {
      if (activeGutterRef.current !== 'inspector') return;
      const rect = (document.getElementById('apex-workspace-main') as HTMLElement | null)?.getBoundingClientRect();
      const width = rect ? rect.width : window.innerWidth;
      // inspector gutter at right: distance from right edge
      const next = clamp(width - (e.clientX - (rect ? rect.left : 0)), WORKSPACE_LAYOUT_LIMITS.inspector.min, WORKSPACE_LAYOUT_LIMITS.inspector.max);
      setInspectorExpandedWidth(normalizeInspectorWidth(next));
    };
    const onUp = () => {
      activeGutterRef.current = null;
      isResizingRef.current = false;
      setIsResizing(false);
      gutterCleanupRef.current = null;
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
    };
    gutterCleanupRef.current = onUp;
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
  }, [isInspectorOpen]);

  // cleanup pointer listeners if component unmounts mid-drag (prevents leak)
  useEffect(() => {
    return () => {
      try { gutterCleanupRef.current?.(); } catch {}
      activeGutterRef.current = null;
      isResizingRef.current = false;
    };
  }, []);

  const handleGutterKeyDown = useCallback((gutter: 'browser' | 'inspector', event: React.KeyboardEvent) => {
    const step = event.shiftKey ? 24 : 8;
    if (gutter === 'browser' && isSidebarOpen) {
      if (event.key === 'ArrowLeft') { event.preventDefault(); setBrowserExpandedWidth(v => normalizeBrowserWidth(v - step)); }
      if (event.key === 'ArrowRight') { event.preventDefault(); setBrowserExpandedWidth(v => normalizeBrowserWidth(v + step)); }
      if (event.key === 'Home') { event.preventDefault(); setBrowserExpandedWidth(WORKSPACE_LAYOUT_LIMITS.browser.min); }
      if (event.key === 'End') { event.preventDefault(); setBrowserExpandedWidth(WORKSPACE_LAYOUT_LIMITS.browser.max); }
    }
    if (gutter === 'inspector' && isInspectorOpen) {
      if (event.key === 'ArrowLeft') { event.preventDefault(); setInspectorExpandedWidth(v => normalizeInspectorWidth(v + step)); }
      if (event.key === 'ArrowRight') { event.preventDefault(); setInspectorExpandedWidth(v => normalizeInspectorWidth(v - step)); }
      if (event.key === 'Home') { event.preventDefault(); setInspectorExpandedWidth(WORKSPACE_LAYOUT_LIMITS.inspector.max); }
      if (event.key === 'End') { event.preventDefault(); setInspectorExpandedWidth(WORKSPACE_LAYOUT_LIMITS.inspector.min); }
    }
  }, [isSidebarOpen, isInspectorOpen]);

  // --- Modals Visibility State ---
  const [isExportOpen, setIsExportOpen] = useState(false);
  const [isProjectManagerOpen, setIsProjectManagerOpen] = useState(false);
  const [isCollabOpen, setIsCollabOpen] = useState(false);
  const [isAnalyticsOpen, setIsAnalyticsOpen] = useState(false);
  const [isHotkeysOpen, setIsHotkeysOpen] = useState(false);
  const [isProjectSettingsOpen, setIsProjectSettingsOpen] = useState(false);
  const [isAudioRecorderOpen, setIsAudioRecorderOpen] = useState(false);
  const [isMidiModalOpen, setIsMidiModalOpen] = useState(false);
  const [isParametricEqOpen, setIsParametricEqOpen] = useState(false);
  const [eqModalTrackId, setEqModalTrackId] = useState<number>(0);
  const [isMasteringSuiteOpen, setIsMasteringSuiteOpen] = useState(false);
  const [isGrossBeatOpen, setIsGrossBeatOpen] = useState(false);
  const [isAudioSlicerOpen, setIsAudioSlicerOpen] = useState(false);
  const [isArpeggiatorOpen, setIsArpeggiatorOpen] = useState(false);
  const [arpChannelId, setArpChannelId] = useState<string>(DEFAULT_PROJECT.channels[0]?.id || 'ch-1');
  const [isSampleManagerOpen, setIsSampleManagerOpen] = useState(false);
  const [sampleChannelId, setSampleChannelId] = useState<string>(DEFAULT_PROJECT.channels[0]?.id || 'ch-1');
  const [isVocalTunerOpen, setIsVocalTunerOpen] = useState(false);
  const [isMidiLearnOpen, setIsMidiLearnOpen] = useState(false);
  const [isMidiLearnActive, setIsMidiLearnActive] = useState(false);
  const [isMultiZoneSamplerOpen, setIsMultiZoneSamplerOpen] = useState(false);
  const [isWavetableSynthOpen, setIsWavetableSynthOpen] = useState(false);
  const [isTakeCompingOpen, setIsTakeCompingOpen] = useState(false);
  const [isSidechainOpen, setIsSidechainOpen] = useState(false);
  const [isAudioToMidiOpen, setIsAudioToMidiOpen] = useState(false);
  const [isDesktopAppOpen, setIsDesktopAppOpen] = useState(false);
  // Genuine VST3 editor window state (the plug-in draws the controls itself in
  // a native OS window; this is its renderer-side status/lifecycle panel).
  const [vst3EditorView, setVst3EditorView] = useState<import('./audio/nativeVst3EditorSession').Vst3EditorView | null>(null);
  const [isVst3EditorBusy, setIsVst3EditorBusy] = useState(false);
  const vst3EditorRef = useRef<import('./audio/nativeVst3EditorSession').NativeVst3EditorSession | null>(null);
  /**
   * The last native-editor open failure, kept so the packaged acceptance run can
   * report why an editor failed to appear. Without this the helper's own stderr
   * (the only place the native cause is described) is lost between processes.
   */
  const lastEditorOpenErrorRef = useRef<string | null>(null);
  /**
   * The last commit's own account of what it did: whether the captured state was
   * byte-identical to the stored one (a legitimate no-op), and enough of both states
   * to see why.
   */
  const lastEditorCommitRef = useRef<{
    unchanged: boolean;
    capturedParameterCount: number | null;
    storedParameterCount: number | null;
    capturedParameters: string | null;
    storedParameters: string | null;
  } | null>(null);
  const [audioEditorClipId, setAudioEditorClipId] = useState<string | null>(null);
  const [audioEditorNotice, setAudioEditorNotice] = useState('');
  const [isWarpProcessorOpen, setIsWarpProcessorOpen] = useState(false);
  const [isMasterMacrosOpen, setIsMasterMacrosOpen] = useState(false);
  const [isProjectZipOpen, setIsProjectZipOpen] = useState(false);
  const [isAppearanceSettingsOpen, setIsAppearanceSettingsOpen] = useState(false);
  const [isAudioSettingsOpen, setIsAudioSettingsOpen] = useState(false);
  // UI-03A: `readThemePreference` is total — blocked storage, a null storage
  // object and an unrecognised stored value all resolve to the default dark
  // theme — so this initial state can never throw before the app renders. The
  // pre-paint script in index.html has already written the same value to
  // <html data-theme>, which is what keeps the first frame consistent with it.
  const [themeMode, setThemeMode] = useState<ThemeMode>(() => readThemePreference());

  // --- Collab State ---
  // Phase 70: studio notes and collaborators are project data. The panel reads
  // the document directly and edits it through `mutateProjectState`, so a note
  // survives a reload exactly like every other project edit. No demo people and
  // no session-local list exist any more.
  const collaborators = projectState.collaborators;
  const comments = projectState.comments;

  // Phase 89: saved project state is the sole owner of mastering controls.
  useEffect(() => {
    audioEngine.setMasteringState(projectState.masteringSuiteState ?? DEFAULT_MASTERING_SUITE_STATE);
  }, [projectState.masteringSuiteState]);

  // UI-02: persist workspace layout preferences independently of project data
  useEffect(() => { writeWorkspaceLayoutPreference(WORKSPACE_LAYOUT_KEYS.density, density); }, [density]);
  // UI-03A: one pre-paint commit for the theme. It writes the root palette and
  // the stored preference together, before the browser paints, so a saved Light
  // preference neither flashes the dark defaults nor waits for a passive effect.
  // Storage failures are swallowed inside the commit; the in-memory mode and the
  // document attribute stay authoritative for the session.
  useLayoutEffect(() => {
    commitThemeSelection(themeMode);
  }, [themeMode]);
  useEffect(() => { writeWorkspaceLayoutPreference(WORKSPACE_LAYOUT_KEYS.browserWidth, String(browserExpandedWidth)); }, [browserExpandedWidth]);
  useEffect(() => { writeWorkspaceLayoutPreference(WORKSPACE_LAYOUT_KEYS.inspectorWidth, String(inspectorExpandedWidth)); }, [inspectorExpandedWidth]);
  useEffect(() => {
    try { if (typeof window !== 'undefined' && window.localStorage) window.localStorage.setItem('apex:browserCollapsed', String(!isSidebarOpen)); } catch {}
  }, [isSidebarOpen]);
  useEffect(() => {
    try { if (typeof window !== 'undefined' && window.localStorage) window.localStorage.setItem('apex:inspectorCollapsed', String(!isInspectorOpen)); } catch {}
  }, [isInspectorOpen]);

  // Project persistence is intentionally hydrated before autosave is enabled.
  useEffect(() => {
    let cancelled = false;
    try {
      audioEngine.init();
    } catch (error) {
      console.warn('[Apex Studio] Audio engine startup initialization failed; continuing with project hydration.', error);
    }

    const restore = async () => {
      try {
        const restored = await restorePersistedProjectState(audioEngine, DEFAULT_PROJECT);
        if (!cancelled && restored.restored) {
          setProjectState(restored.state);
          projectStateRef.current = restored.state;
          resetProjectHistory(restored.state);
          setSelectedChannelId(restored.state.selectedChannelId || DEFAULT_PROJECT.channels[0]?.id || 'ch-1');
          setSelectedTrackId(restored.state.selectedMixerTrackId ?? 0);
          setDismissedMissingAudioSignature(restored.state.dismissedMissingAudioSignature ?? null);
          audioEngine.setProjectSampleBufferOwnership(getAudioIdsForProject(restored.state));
          if (restored.recovered) {
            console.warn('[Apex Studio] The active project record was recovered from a last-known-good snapshot.');
          }
          if (restored.missingAudioIds.length > 0) {
            console.warn(`[Apex Studio] ${restored.missingAudioIds.length} persisted audio asset(s) were unavailable after reload.`);
          }
        }
      } catch (error) {
        console.warn('[Apex Studio] Project startup hydration failed; continuing with the current project.', error);
      } finally {
        if (!cancelled) {
          projectPersistenceReadyRef.current = true;
          setIsProjectHydrating(false);
        }
      }
    };

    void restore();
    return () => {
      cancelled = true;
    };
  }, []);

  const performSave = useCallback(async (
    stateToSave: ProjectState = projectStateRef.current,
    options?: { reconcileAudio?: boolean; additionalReferencedIds?: Iterable<string> }
  ): Promise<boolean> => {
    const saveGeneration = projectSaveGenerationRef.current;
    const shouldPersist = () =>
      saveGeneration === projectSaveGenerationRef.current &&
      !committedBundlePublicationRef.current &&
      stateToSave !== blockedStaleProjectSaveRef.current;

    // Once a bundle transaction completes, stale lifecycle/autosave callbacks
    // must not rewrite the outgoing document over the durable incoming commit.
    if (!shouldPersist()) return true;
    try {
      if (options?.reconcileAudio) {
        await saveAndReconcileProjectState(stateToSave, {
          history: projectHistoryRef.current,
          reconcileAudio: true,
          shouldPersist,
          // Preserve explicit session-only buffers without treating stale project-owned
          // engine residency as a reference to the active project.
          additionalReferencedIds: options?.additionalReferencedIds ?? audioEngine.getPersistableSampleBufferIds()
        });
      } else {
        await persistProjectState(stateToSave, { shouldPersist });
      }

      // A save can have been queued behind an import transaction while it still
      // looked current. Its queue-time predicate skips the write; this second
      // check also prevents stale runtime ownership/dirty-state publication.
      if (!shouldPersist()) return true;
      audioEngine.setProjectSampleBufferOwnership(new Set([...getAudioIdsForProject(stateToSave), ...getHistoryAudioIds(projectHistoryRef.current)]));
      if (projectStateRef.current === stateToSave) {
        hasUnsavedChangesRef.current = false;
      }
      setSaveError(null);
      return true;
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Storage persistence failed';
      console.warn('[Apex Studio] Project save failed.', error);
      setSaveError(message);
      return false;
    }
  }, []);

  // Controlled autosave: persist settled project changes without writing on every render.
  useEffect(() => {
    if (!projectPersistenceReadyRef.current) return;
    if (skipNextAutosaveStateRef.current === projectState) {
      skipNextAutosaveStateRef.current = null;
      return;
    }
    hasUnsavedChangesRef.current = true;
    const timer = window.setTimeout(() => {
      void performSave(projectState);
    }, 350);
    return () => window.clearTimeout(timer);
  }, [projectState, performSave]);

  // Save while the page is still active. IndexedDB writes created during
  // unload/beforeunload are not guaranteed to complete, so visibilitychange is
  // the primary recovery signal; beforeunload remains a last-chance trigger and
  // warns when changes are still unsettled.
  useEffect(() => {
    const flushLifecycleSave = () => {
      if (!projectPersistenceReadyRef.current || !hasUnsavedChangesRef.current) return;
      if (lifecycleSavePromiseRef.current) return;
      const pendingAudio = getSampleBufferPersistenceController(audioEngine);
      lifecycleSavePromiseRef.current = (async () => {
        try {
          if (pendingAudio) await pendingAudio.flush();
          return await performSave(projectStateRef.current);
        } finally {
          lifecycleSavePromiseRef.current = null;
        }
      })();
      void lifecycleSavePromiseRef.current.catch(error => {
        console.warn('[Apex Studio] Lifecycle project save failed.', error);
      });
    };

    const handleVisibilityChange = () => {
      if (document.visibilityState === 'hidden') flushLifecycleSave();
    };
    const handleBeforeUnload = (e: BeforeUnloadEvent) => {
      audioEngine.liveInputMonitor.stop('Application closing. Monitoring is OFF.');
      audioEngine.shutdownMidiOutputs();
      flushLifecycleSave();
      if (hasUnsavedChangesRef.current) {
        e.preventDefault();
        e.returnValue = '';
      }
    };

    document.addEventListener('visibilitychange', handleVisibilityChange);
    window.addEventListener('beforeunload', handleBeforeUnload);
    return () => {
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      window.removeEventListener('beforeunload', handleBeforeUnload);
    };
  }, [performSave]);

  // Update audio engine settings when state changes
  useEffect(() => {
    audioEngine.setBpm(projectState.meta.bpm);
  }, [projectState.meta.bpm]);

  // Phase 1F/1I: publish the project meter to the runtime. The engine resolves
  // missing/unsupported values to the legacy 4/4 grid itself, so this is the
  // single source of truth for playback, offline render, bounce and seeking.
  useEffect(() => {
    audioEngine.setTimeSignature(projectState.meta.timeSignature);
  }, [projectState.meta.timeSignature]);

  // Phase 1J: the 7/8 metronome accent grouping is project data published the
  // same way as the meter (undo/redo, load and replacement all flow through
  // projectState). Missing/unknown values resolve to 2+2+3 inside the engine.
  useEffect(() => {
    audioEngine.setSevenEightGrouping(projectState.meta.sevenEightGrouping);
  }, [projectState.meta.sevenEightGrouping]);

  // Phase 1K: the recording count-in length is project data published like the
  // meter and grouping. Missing/unknown values resolve to Off in the engine.
  useEffect(() => {
    audioEngine.setCountInBars(projectState.meta.countInBars);
  }, [projectState.meta.countInBars]);

  // Phase 1L: the punch window is published the same way, so the engine arms
  // exactly the window the document holds (load, undo/redo and project
  // replacement included). Missing/unknown values resolve to punch off.
  useEffect(() => {
    audioEngine.setPunchRecording(projectState.meta.punchRecording);
  }, [projectState.meta.punchRecording]);

  useEffect(() => {
    audioEngine.setSwing(projectState.meta.swing);
  }, [projectState.meta.swing]);

  useEffect(() => {
    audioEngine.setMetronome(metronome);
  }, [metronome]);

  /**
   * Phase 66 F2: an offline render holds the render lease, which fences live
   * mutations out of the frozen offline take — including the tempo/swing/mixer
   * writes made while the Export dialog renders. Those changes are still written
   * to the project document here, so when the lease is released the engine has to
   * be re-published from it. Otherwise playback would keep the pre-render tempo
   * and swing while the UI (and the next save) show the new values.
   */
  useEffect(() => {
    audioEngine.setOfflineRenderCompleteCallback(() => {
      resynchronizeLiveEngineFromProjectState(audioEngine, projectStateRef.current, { metronome });
    });
    audioEngine.setAudioContextReconfiguredCallback(() => {
      const current = projectStateRef.current;
      resynchronizeLiveEngineFromProjectState(audioEngine, current, { metronome });
      if (current.masteringSuiteState) {
        audioEngine.setMasteringState(current.masteringSuiteState);
      }
      for (const channel of current.channels) {
        if (channel.pan !== 0) {
          audioEngine.updateChannel(channel);
        }
      }
    });
    return () => {
      audioEngine.setOfflineRenderCompleteCallback(null);
      audioEngine.setAudioContextReconfiguredCallback(null);
    };
  }, [metronome]);

  useEffect(() => {
    void audioEngine.startDeviceMonitoring();
    return () => {
      audioEngine.stopDeviceMonitoring();
    };
  }, []);

  useEffect(() => {
    audioEngine.setExternalActiveOperationCheck(() => {
      if (midiRecorderRef.current?.isRecording) {
        return 'Stop active MIDI performance recording before reconfiguring the audio engine.';
      }
      return null;
    });
    return () => audioEngine.setExternalActiveOperationCheck(null);
  }, []);

  // Audio-clock transport state drives the UI playhead.
  useEffect(() => {
    const handleTransportState = (state: { playing: boolean; step: number; bar: number }) => {
      setIsPlaying(prev => prev === state.playing ? prev : state.playing);
      setCurrentStep(prev => prev === state.step ? prev : state.step);
      setCurrentBar(prev => prev === state.bar ? prev : state.bar);
      // Phase 12: the transport's own callback is the recording clock. A lane in
      // WRITE/TOUCH/LATCH arms when the playhead enters it, and WRITE/LATCH cover
      // the interval they ran over even when the control itself did not move.
      const recording = automationRecordingRef.current;
      if (recording) {
        recording.tick();
        syncAutomationRecordingStatusRef.current();
      }
    };

    audioEngine.setTransportStateCallback(handleTransportState);
    return () => audioEngine.setTransportStateCallback(null);
  }, []);

  // Natural Song end is the one transport boundary the App does not initiate:
  // the engine reports the arrangement endpoint synchronously, before its
  // Song-end teardown, so an active MIDI take closes exactly on the end
  // instead of spanning the halt (and a later restart from the top).
  useEffect(() => {
    audioEngine.setSongEndCallback((position) => {
      finalizeMidiRecordingRef.current?.(position);
      // Phase 12: a recording pass ends at the arrangement endpoint, exactly
      // where the transport halted, not at a later stop.
      automationRecordingRef.current?.finish('song end');
      syncAutomationRecordingStatusRef.current();
    });
    return () => audioEngine.setSongEndCallback(null);
  }, []);

  // --- Transport Controls ---
  // Pattern Mode loops over the selected pattern's declared length (16/32/64).
  // `Pattern.lengthSteps` is the single source of truth: the Channel Rack grid,
  // the Piano Roll width, this transport argument and Pattern export all read it.
  const selectedPatternLengthSteps = getSelectedPatternLengthSteps(projectState);

  const handleTogglePlay = () => {
    if (audioEngine.isOfflineRenderLeaseHeld()) return;
    if (isPlaying) {
      // A take never spans a pause: close it at the position playback pauses
      // (held gates end here, live voices release) before pausing. Resuming
      // later does not reopen it — the Play branch below creates no boundary
      // and also revives no old take.
      finalizeMidiRecordingRef.current?.();
      // Phase 12: close the automation pass at the pause position before the
      // clock stops, so its last point is where the audio actually stopped.
      automationRecordingRef.current?.finish('pause');
      syncAutomationRecordingStatusRef.current();
      // Real pause: the transport keeps its position, scheduled audio is
      // cancelled, and Play resumes from the paused position.
      audioEngine.pause();
      setIsPlaying(false);
    } else {
      // Play from an isolated snapshot: automation writes channel volume/pan/filter
      // during playback and must never mutate live project state (undo/redo and
      // saves would otherwise capture transient playback values).
      const snapshot = audioEngine.createPlaybackSnapshot(
        projectState.channels,
        projectState.playlistClips,
        projectState.mixerTracks
      );
      audioEngine.play(
        snapshot.channels,
        snapshot.clips,
        playMode,
        projectState.selectedPatternId,
        snapshot.mixerTracks,
        selectedPatternLengthSteps,
        projectState.playlistTracks,
        projectState.patterns
      );
      setIsPlaying(true);
    }
  };

  const handleStop = () => {
    if (audioEngine.isOfflineRenderLeaseHeld()) return;
    // Stopping the transport finalizes any MIDI take at the pre-stop
    // position through the shared boundary path, committing its notes and
    // releasing held live voices before the playhead resets.
    finalizeMidiRecordingRef.current?.();
    automationRecordingRef.current?.finish('stop');
    syncAutomationRecordingStatusRef.current();
    audioEngine.stop();
    setIsPlaying(false);
    setCurrentStep(0);
    setCurrentBar(1);
  };

  const handleTogglePlayMode = () => {
    if (audioEngine.isOfflineRenderLeaseHeld()) return;
    // A take never spans a playback-mode change: finalize at the old
    // transport position (original channel/pattern target intact) before the
    // switch stops and restarts playback in the new mode.
    finalizeMidiRecordingRef.current?.();
    automationRecordingRef.current?.cancel();
    syncAutomationRecordingStatusRef.current();
    const nextMode: PlayMode = playMode === 'pat' ? 'song' : 'pat';
    setPlayMode(nextMode);
    if (isPlaying) {
      audioEngine.stop();
      const snapshot = audioEngine.createPlaybackSnapshot(
        projectState.channels,
        projectState.playlistClips,
        projectState.mixerTracks
      );
      audioEngine.play(
        snapshot.channels,
        snapshot.clips,
        nextMode,
        projectState.selectedPatternId,
        snapshot.mixerTracks,
        selectedPatternLengthSteps,
        projectState.playlistTracks,
        projectState.patterns
      );
    }
  };

  const handleToggleRecord = () => {
    if (audioEngine.isOfflineRenderLeaseHeld()) return;
    if (isRecording) {
      setIsRecording(false);
    } else {
      setIsRecording(true);
      setIsAudioRecorderOpen(true);
    }
  };

  // Keep a synchronous project ref for pointer and history interactions.
  useEffect(() => {
    projectStateRef.current = projectState;
  }, [projectState]);

  const continuousBatcherRef = useRef<ContinuousHistoryBatcher>(
    new ContinuousHistoryBatcher({
      debounceMs: 300,
      onCommit: (state, label) => commitProjectHistory(state, label)
    })
  );

  const resetProjectHistory = useCallback((state: ProjectState) => {
    continuousBatcherRef.current.cancel();
    projectHistoryRef.current = createHistory(state);
    playlistInteractionActiveRef.current = false;
    setProjectHistoryVersion(version => version + 1);
  }, []);

  const commitProjectHistory = useCallback((state: ProjectState, label: string) => {
    continuousBatcherRef.current.cancel();
    const nextHistory = projectHistoryRef.current.commit(state, label);
    if (nextHistory !== projectHistoryRef.current) {
      projectHistoryRef.current = nextHistory;
      setProjectHistoryVersion(version => version + 1);
    }
  }, []);

  /**
   * Keep only playback-consumed project collections synchronized while the
   * engine owns an isolated take. Other React state remains UI/history state
   * and is intentionally not copied into the real-time scheduler.
   */
  const synchronizeActivePlayback = useCallback((previous: ProjectState, next: ProjectState) => {
    const update: PlaybackStateUpdate = {};
    if (previous.channels !== next.channels) update.channels = next.channels;
    if (previous.playlistClips !== next.playlistClips) update.clips = next.playlistClips;
    if (previous.mixerTracks !== next.mixerTracks) update.mixerTracks = next.mixerTracks;
    // Playlist lane mute is audio state for the running take: muting a lane
    // silences its clips at the trigger boundary, unmuting restarts the clip the
    // playhead is inside. The mixer insert routing is never touched.
    if (previous.playlistTracks !== next.playlistTracks) update.playlistTracks = next.playlistTracks;
    // Pattern Mode plays the selected pattern, so its declared length belongs to
    // the live take: a 16 <-> 32 change (or switching to a pattern of a different
    // length) moves the running loop boundary instead of waiting for a restart.
    // Song Mode ignores it inside the engine.
    const previousPatternLengthSteps = getSelectedPatternLengthSteps(previous);
    const nextPatternLengthSteps = getSelectedPatternLengthSteps(next);
    if (previousPatternLengthSteps !== nextPatternLengthSteps) {
      update.patternLengthSteps = nextPatternLengthSteps;
    }
    // Independent patterns: Song Mode clips play stored pattern content, and a
    // pattern selection swap moves content between the channels and the
    // patterns — both travel in this one update.
    if (previous.patterns !== next.patterns) update.patterns = next.patterns;
    if (update.channels || update.clips || update.mixerTracks || update.playlistTracks || update.patternLengthSteps !== undefined || update.patterns) {
      audioEngine.synchronizePlaybackState(update);
    }
  }, []);

  const synchronizeRuntimeState = useCallback((previous: ProjectState, next: ProjectState) => {
    audioEngine.reconcileNativeInstruments(next.channels);
    synchronizeActivePlayback(previous, next);
    // Phase 79: Gross Beat state lives in ProjectState; push any change to the
    // engine immediately so the master gate follows undo/redo/load/preset edits.
    const prevGross = previous.grossBeatState ?? DEFAULT_GROSS_BEAT_STATE;
    const nextGross = next.grossBeatState ?? DEFAULT_GROSS_BEAT_STATE;
    if (
      prevGross.enabled !== nextGross.enabled ||
      prevGross.mix !== nextGross.mix ||
      prevGross.gateSteps.length !== nextGross.gateSteps.length ||
      prevGross.gateSteps.some((v, i) => v !== nextGross.gateSteps[i])
    ) {
      audioEngine.setGrossBeatState(nextGross);
    }
    if (!audioEngine.isPlaybackActive()) {
      if (previous.mixerTracks !== next.mixerTracks) {
        const nextTrackIds = new Set(next.mixerTracks.map(track => track.id));
        for (const previousTrack of previous.mixerTracks) {
          if (previousTrack.id !== 0 && !nextTrackIds.has(previousTrack.id)) {
            audioEngine.removeMixerChannel(previousTrack.id);
          }
        }
        next.mixerTracks.forEach(track => audioEngine.updateMixerTrack(track));
      }
      if (previous.channels !== next.channels) {
        audioEngine.reconcileChannelMidiOutputs(previous.channels, next.channels);
        const nextChannelIds = new Set(next.channels.map(channel => channel.id));
        for (const previousChannel of previous.channels) {
          if (!nextChannelIds.has(previousChannel.id)) {
            audioEngine.stopChannelVoices(previousChannel.id);
            audioEngine.removeChannelPanner(previousChannel.id);
          }
        }
        for (const nextChannel of next.channels) {
          const prevChannel = previous.channels.find(c => c.id === nextChannel.id);
          if (
            prevChannel &&
            isRackChannelAudible(prevChannel, previous.channels) &&
            !isRackChannelAudible(nextChannel, next.channels)
          ) {
            audioEngine.stopChannelVoices(nextChannel.id);
          }
        }
        next.channels.forEach(channel => {
          if (audioEngine.getChannelPanner(channel.id)) {
            audioEngine.updateChannel(channel);
          }
        });
      }
    }
  }, [synchronizeActivePlayback]);

  const restoreRuntimeState = useCallback((previous: ProjectState) => {
    // Phase 79: undo/redo restores the document; republish the Gross Beat gate
    // so the engine can't keep playing a pattern the user just undid.
    audioEngine.setGrossBeatState(previous.grossBeatState ?? DEFAULT_GROSS_BEAT_STATE);
    if (audioEngine.isPlaybackActive()) {
      previous.mixerTracks.forEach(track => audioEngine.updateMixerTrack(track));
      audioEngine.synchronizePlaybackState({
        channels: previous.channels,
        clips: previous.playlistClips,
        mixerTracks: previous.mixerTracks,
        playlistTracks: previous.playlistTracks,
        patternLengthSteps: getSelectedPatternLengthSteps(previous),
        patterns: previous.patterns,
      });
    } else {
      previous.mixerTracks.forEach(track => audioEngine.updateMixerTrack(track));
      previous.channels.forEach(channel => {
        if (audioEngine.getChannelPanner(channel.id)) {
          audioEngine.updateChannel(channel);
        }
      });
    }
  }, []);


  const resetPlaylistHistory = resetProjectHistory;
  const commitPlaylistHistory = commitProjectHistory;

  const updatePlaylistProjectState = useCallback((state: ProjectState) => {
    const previousState = projectStateRef.current;
    synchronizeBeforeRuntimePublication(
      previousState,
      state,
      synchronizeRuntimeState,
      publishedState => {
        projectStateRef.current = publishedState;
        setProjectState(publishedState);
        return publishedState;
      },
      restoreRuntimeState,
    );
  }, [restoreRuntimeState, synchronizeRuntimeState]);

  /**
   * Phase 12: a pass can be invalidated by an unrelated edit (the user deletes the
   * FX insert or the channel a lane addresses while it is recording). The reconcile
   * hook is assigned once the recorder exists, and every published document is
   * checked against it, so a pass never outlives its target.
   */
  const reconcileAutomationRecordingRef = useRef<(() => void) | null>(null);

  /**
   * Phase 12 — automation recording. `automationRecordingRef` owns the capture
   * state machine (one armed target, transport-stamped samples, boundary rules);
   * `automationRecordingStatus` only mirrors it for the status surfaces. The
   * runtime talks to the document through `mutateProjectState`, so a finished
   * pass is ONE history entry, never one per control movement.
   */
  const automationRecordingRef = useRef<AutomationRecordingRuntime | null>(null);
  if (automationRecordingRef.current === null) {
    automationRecordingRef.current = new AutomationRecordingRuntime({
      getProjectState: () => projectStateRef.current,
      getTransportPosition: () => audioEngine.getTransportMusicalPosition(),
      commitPass: (label, apply) => {
        // A pass is an edit, never a continuous drag: it commits its own single
        // history entry.
        mutateProjectStateRef.current(apply, label);
      },
    });
  }
  const [automationRecordingStatus, setAutomationRecordingStatus] = useState(
    () => automationRecordingRef.current?.getStatus() ?? null,
  );
  /** Mirrors the recorder's state to the badge without re-rendering needlessly. */
  const syncAutomationRecordingStatus = useCallback(() => {
    const next = automationRecordingRef.current?.getStatus() ?? null;
    setAutomationRecordingStatus(previous => {
      if (previous === next) return previous;
      if (previous && next && previous.active === next.active && previous.holding === next.holding &&
          previous.mode === next.mode && previous.targetKey === next.targetKey &&
          previous.clipId === next.clipId && previous.capturedPoints === next.capturedPoints) {
        return previous;
      }
      return next;
    });
  }, []);
  const syncAutomationRecordingStatusRef = useRef(syncAutomationRecordingStatus);
  syncAutomationRecordingStatusRef.current = syncAutomationRecordingStatus;
  useEffect(() => {
    reconcileAutomationRecordingRef.current = () => {
      automationRecordingRef.current?.reconcileWithProject();
      syncAutomationRecordingStatusRef.current();
    };
    return () => { reconcileAutomationRecordingRef.current = null; };
  }, []);

  const mutateProjectState = useCallback((
    updater: (current: ProjectState) => ProjectState,
    label: string,
    options?: { isContinuous?: boolean }
  ): ProjectState => {
    const currentState = projectStateRef.current;
    const nextState = applyRuntimeProjectStateMutation(currentState, updater);
    return synchronizeBeforeRuntimePublication(
      currentState,
      nextState,
      synchronizeRuntimeState,
      publishedState => {
        projectStateRef.current = publishedState;
        setProjectState(publishedState);

        if (options?.isContinuous) {
          continuousBatcherRef.current.update(publishedState, label);
        } else {
          continuousBatcherRef.current.flush();
          commitProjectHistory(publishedState, label);
        }
        reconcileAutomationRecordingRef.current?.();
        return publishedState;
      },
      restoreRuntimeState,
    );
  }, [commitProjectHistory, restoreRuntimeState, synchronizeRuntimeState]);

  // Keep the MIDI bridge pointed at the freshest mutation callback without
  // re-subscribing to the engine's MIDI stream on every render.
  const mutateProjectStateRef = useRef(mutateProjectState);
  useEffect(() => {
    mutateProjectStateRef.current = mutateProjectState;
  }, [mutateProjectState]);

  const selectedChannelIdRef = useRef(selectedChannelId);
  useEffect(() => {
    selectedChannelIdRef.current = selectedChannelId;
  }, [selectedChannelId]);

  /**
   * MIDI performance recording into the Piano Roll.
   *
   * A take targets the channel and pattern selected when recording starts
   * (shown in the Piano Roll before and during the take). Events are stamped
   * with the engine's AudioContext transport position at message arrival and
   * committed as ONE history entry of real `Channel.notes`, so the take
   * undoes/redoes as a unit and persists like any Piano Roll edit. A take
   * never spans a transport discontinuity: pause, ruler seek, playback-mode
   * switch, natural Song end, manual Stop and device disconnect all finalize
   * it at the pre-boundary position through `finishMidiTake` (see
   * `finalizeMidiTakeAtBoundary` below), as does stopping from the record
   * toggle. Live monitoring stays with `MidiNoteInputRuntime`; this
   * recorder only captures.
   */
  const finishMidiRecording = useCallback((options?: FinishMidiTakeOptions) => {
    finishMidiTake(
      {
        getRecorder: () => midiRecorderRef.current,
        getClock: () => audioEngine.getTransportMusicalPosition(),
        commitTake: (target, notes) => {
          mutateProjectStateRef.current(
            // The take belongs to the pattern it started in, even if another
            // pattern was selected before it was finalized.
            current => appendRecordedNotesToChannelInProjectState(current, target.channelId, notes, target.patternId),
            'Record MIDI performance',
          );
        },
        releaseHeldNotes: () => {
          virtualMidiInputRef.current?.releaseAll();
          // The bridge release above already sent the note-offs; drop the
          // computer-keyboard tracker's bookkeeping so a later physical
          // keyup cannot emit a duplicate note-off.
          heldKeyboardNotesRef.current?.forgetAll();
          midiNoteRuntimeRef.current?.releaseAllNotes();
        },
        onTakeEnded: () => {
          setIsMidiRecording(false);
          setMidiRecordingTargetLabel(null);
          setMidiRecordedNoteCount(0);
        },
      },
      options,
    );
  }, []);

  /**
   * Transport-boundary ending shared by pause, ruler seek, mode switch,
   * manual Stop, natural Song end and device disconnect: finalize the take
   * at the pre-boundary position (the caller invokes this *before* moving
   * the playhead, or passes the boundary clock explicitly as Song end does)
   * and release held live-monitor notes so no stale voice or held-note
   * bookkeeping survives the engine tearing the take's audio down. A manual
   * stop from the record toggle uses `finishMidiRecording` without the
   * release, leaving a still-held key sounding until its own note-off.
   */
  const finalizeMidiTakeAtBoundary = useCallback((clock?: MidiRecordingClock) => {
    finishMidiRecording({ clock, releaseHeldNotes: true });
  }, [finishMidiRecording]);

  const cancelMidiRecording = useCallback(() => {
    midiRecorderRef.current?.cancel();
    setIsMidiRecording(false);
    setMidiRecordingTargetLabel(null);
    setMidiRecordedNoteCount(0);
  }, []);

  // Not memoized: it must call the current render's handleTogglePlay/project
  // snapshot when starting the transport. The ref below republishes it.
  const toggleMidiRecording = () => {
    if (audioEngine.isOfflineRenderLeaseHeld()) return;
    const recorder = midiRecorderRef.current;
    if (!recorder) return;
    if (recorder.isRecording) {
      finishMidiRecording();
      return;
    }
    const state = projectStateRef.current;
    const channel = state.channels.find(c => c.id === selectedChannelIdRef.current) ?? state.channels[0];
    const pattern = getSelectedPattern(state);
    if (!channel || !pattern) return;
    const started = recorder.start(
      {
        channelId: channel.id,
        patternId: pattern.id,
        patternLengthSteps: getSelectedPatternLengthSteps(state),
        bpm: state.meta.bpm,
      },
      audioEngine.getTransportMusicalPosition(),
    );
    if (!started) return;
    setMidiRecordingTargetLabel(`${channel.name} · ${pattern.name}`);
    setMidiRecordedNoteCount(0);
    setIsMidiRecording(true);
    // Recording is timed by the running transport: start Pattern playback
    // when the transport is stopped/paused so positions actually advance.
    if (!audioEngine.getTransportMusicalPosition().playing) {
      handleTogglePlay();
    }
  };

  useEffect(() => {
    finalizeMidiRecordingRef.current = finalizeMidiTakeAtBoundary;
    cancelMidiRecordingRef.current = cancelMidiRecording;
    toggleMidiRecordingRef.current = toggleMidiRecording;
  }, [finalizeMidiTakeAtBoundary, cancelMidiRecording, toggleMidiRecording]);

  const handleToggleMidiRecording = useCallback(() => {
    toggleMidiRecordingRef.current?.();
  }, []);

  /**
   * Phase 46 & Phase 61: make saved MIDI CC mappings control their targets and
   * route hardware MIDI `noteOn`/`noteOff` messages to the active Channel Rack
   * instrument.
   *
   * Both runtimes consume the audio engine's existing MIDI stream (the same one
   * the transport LED and MIDI Learn use).
   */
  useEffect(() => {
    const midiMappingRuntime = new MidiCcMappingRuntime({
      getProjectState: () => projectStateRef.current,
      applyProjectMutation: (updater, label) => {
        mutateProjectStateRef.current(updater, label, { isContinuous: true });
      },
      applyMasterVolume: normalizedValue => {
        const state = projectStateRef.current;
        audioEngine.applyAutomationValue(
          { type: 'master_vol', targetId: 0 },
          normalizedValue,
          state.channels,
          state.mixerTracks,
        );
      }
    });

    const midiNoteRuntime = new MidiNoteInputRuntime({
      getProjectState: () => projectStateRef.current,
      getSelectedChannelId: () => selectedChannelIdRef.current,
      playNote: (channel, note, startTime, bpm, midiChannel) => {
        // Pitch-bend S2: hardware/virtual-keyboard performance voices are
        // explicitly 'live-input' — a pattern bend lane must never bend them.
        audioEngine.playNote(channel, note, startTime, bpm, midiChannel, 'live-input');
      },
      stopChannelNote: (channelId, pitch, midiChannel) => {
        audioEngine.stopChannelNote(channelId, pitch, midiChannel);
      },
    });

    // Expose the live monitor to the virtual-input bridge (created once above).
    midiNoteRuntimeRef.current = midiNoteRuntime;

    const handleMidiMessage = (event: MidiEventPayload) => {
      if (event.type === 'deviceState') {
        if (event.deviceState === 'disconnected') {
          // The shared boundary path finalizes the take at the disconnect
          // position (held gates are closed, not left open) and releases
          // every live voice so nothing sustains from a keyboard that is no
          // longer connected.
          finalizeMidiRecordingRef.current?.();
        }
        return;
      }
      midiNoteRuntime.handleMidiEvent(event);
      // Capture alongside live monitoring, stamped with the AudioContext
      // transport position at message arrival (never render/handler time).
      const recorder = midiRecorderRef.current;
      if (recorder?.isRecording) {
        recorder.handleMidiEvent(event, audioEngine.getTransportMusicalPosition());
        setMidiRecordedNoteCount(recorder.capturedNoteCount);
      }
      const ccResult = midiMappingRuntime.handleMidiEvent(event);
      if (ccResult.status === 'unmapped' && ccResult.ccNumber === 64) {
        const state = projectStateRef.current;
        const selectedId = selectedChannelIdRef.current ?? state.selectedChannelId;
        const channel = state.channels.find(c => c.id === selectedId) ?? state.channels[0];
        if (channel && isRackChannelAudible(channel, state.channels)) {
          audioEngine.sendChannelMidiControlChange(
            channel,
            64,
            Math.round(Math.max(0, Math.min(1, event.value ?? 0)) * 127),
          );
        }
      }
    };

    audioEngine.addMidiListener(handleMidiMessage);
    return () => {
      midiRecorderRef.current?.cancel();
      midiNoteRuntime.releaseAllNotes();
      midiNoteRuntimeRef.current = null;
      audioEngine.removeMidiListener(handleMidiMessage);
    };
  }, []);

  const handleContinuousInteractionStart = useCallback((label?: string) => {
    continuousBatcherRef.current.start(label);
    // Phase 12: a grab is the start of a TOUCH/LATCH performance. The runtime
    // falls back to the armed lane, so this stays target-agnostic here and the
    // specific control's value still arrives through its own funnel.
    const recording = automationRecordingRef.current;
    if (recording?.beginGesture()) {
      syncAutomationRecordingStatusRef.current();
    }
  }, []);

  const handleContinuousInteractionEnd = useCallback((label?: string) => {
    continuousBatcherRef.current.flush(label);
    // Release closes a TOUCH pass (LATCH keeps holding until recording stops).
    const recording = automationRecordingRef.current;
    if (recording?.endGesture()) {
      syncAutomationRecordingStatusRef.current();
    }
  }, []);

  /**
   * Phase 12 — changing a lane's recording mode is a normal project edit, so it
   * goes through `mutateProjectState` (one undo entry, autosaved, persisted).
   * READ is the default and is stored as the absence of an entry, which keeps
   * pre-Phase-12 documents byte-identical.
   */
  const handleUpdateAutomationMode = useCallback((
    target: import('./types/daw').PlaylistClip['automationTarget'],
    mode: import('./types/daw').AutomationRecordingMode,
  ) => {
    if (!target) return;
    mutateProjectState(
      current => ({ ...current, automationModes: setAutomationMode(current.automationModes, target, mode) }),
      `${isAutomationRecordingMode(mode) && mode !== 'read' ? 'Arm' : 'Set'} automation ${mode.toUpperCase()} (${target.label ?? target.type})`,
    );
    // Arming a lane while the transport is already inside it starts the pass now
    // rather than at the next tick; disarming cancels a running pass immediately.
    automationRecordingRef.current?.reconcileWithProject();
    if (isAutomationRecordingMode(mode) && mode !== 'read') {
      automationRecordingRef.current?.tick();
    }
    syncAutomationRecordingStatus();
  }, [mutateProjectState, syncAutomationRecordingStatus]);

  const handleUndo = useCallback(() => {
    if (playlistInteractionActiveRef.current) return;
    continuousBatcherRef.current.flush();
    const previousState = projectStateRef.current;
    const nextHistory = projectHistoryRef.current.undo();
    if (nextHistory === projectHistoryRef.current) return;
    synchronizeBeforeRuntimePublication(
      previousState,
      nextHistory.present,
      synchronizeRuntimeState,
      publishedState => {
        projectHistoryRef.current = nextHistory;
        projectStateRef.current = publishedState;
        setProjectState(publishedState);
        setProjectHistoryVersion(version => version + 1);
        return publishedState;
      },
      restoreRuntimeState,
    );

  }, [restoreRuntimeState, synchronizeRuntimeState]);

  const handleRedo = useCallback(() => {
    if (playlistInteractionActiveRef.current) return;
    continuousBatcherRef.current.flush();
    const previousState = projectStateRef.current;
    const nextHistory = projectHistoryRef.current.redo();
    if (nextHistory === projectHistoryRef.current) return;
    synchronizeBeforeRuntimePublication(
      previousState,
      nextHistory.present,
      synchronizeRuntimeState,
      publishedState => {
        projectHistoryRef.current = nextHistory;
        projectStateRef.current = publishedState;
        setProjectState(publishedState);
        setProjectHistoryVersion(version => version + 1);
        return publishedState;
      },
      restoreRuntimeState,
    );

  }, [restoreRuntimeState, synchronizeRuntimeState]);

  const handlePlaylistUndo = handleUndo;
  const handlePlaylistRedo = handleRedo;

  const handlePlaylistInteractionStart = useCallback(() => {
    playlistInteractionActiveRef.current = true;
  }, []);

  const handlePlaylistInteractionEnd = useCallback(() => {
    if (!playlistInteractionActiveRef.current) return;
    playlistInteractionActiveRef.current = false;
    commitProjectHistory(projectStateRef.current, 'Playlist interaction');
  }, [commitProjectHistory]);

  /**
   * Replaces the open project. Validation happens before anything destructive:
   * a project that fails normalization leaves the current project untouched.
   * Portable ZIPs use a separate durable boundary: backup, prepare, atomically
   * commit project+audio, and only then hydrate/publish runtime state.
   */
  const applyProjectReplacement = useCallback(async (
    state: ProjectState,
    options: { backup: boolean; bundleImport?: BundleProjectLoadRequest }
  ): Promise<ProjectLoadResult> => {
    const normalized = reapplyMacroRackOnHydration(normalizeProjectState(state));

    if (options.bundleImport) {
      const bundleImport = options.bundleImport;
      let didCommit = false;
      const preparedAudio = new Map<string, PreparedAudioFile>();
      const publishCommittedBundle = async (): Promise<ProjectLoadResult> => {
        const warnings: string[] = [];
        const describeError = (error: unknown): string => error instanceof Error ? error.message : String(error);
        const warn = (label: string, error: unknown) => warnings.push(`${label}: ${describeError(error)}`);
        const outgoingState = projectStateRef.current;

        setAudioEditorClipId(null);
        setAudioEditorNotice('');
        recordingProjectGenerationRef.current = nextRecordingProjectGeneration(recordingProjectGenerationRef.current);
        try { await cancelRecordingForReplacementRef.current?.(); } catch (error) { warn('Recording shutdown warning', error); }
        try { cancelMidiRecordingRef.current?.(); } catch (error) { warn('MIDI recording shutdown warning', error); }
        try { audioEngine.panicExternalMidi(outgoingState.channels); } catch (error) { warn('External MIDI shutdown warning', error); }
        try { handleStop(); } catch (error) { warn('Transport shutdown warning', error); }
        try { audioEngine.releaseNativeInstruments(); } catch (error) { warn('Instrument release warning', error); }

        let publishedState = normalized;
        try {
          const hydrated = await hydrateProjectAudio(normalized, audioEngine, { preparedAudio });
          preparedAudio.clear();
          publishedState = hydrated.state;
          if (hydrated.missingAudioIds.length > 0) {
            warnings.push(`${hydrated.missingAudioIds.length} referenced audio asset(s) could not be hydrated after the project commit.`);
          }
        } catch (error) {
          warn('Audio hydration warning', error);
        }

        try { synchronizeRuntimeState(outgoingState, publishedState); }
        catch (error) { warn('Runtime synchronization warning', error); }
        try { replaceProjectSessionBlobUrls(outgoingState, publishedState); }
        catch (error) {
          warn('Session URL cleanup warning', error);
          for (const url of getProjectSessionBlobUrls(outgoingState)) sessionBlobUrlRegistry.release(url);
        }

        // IndexedDB already contains the incoming state. Publish it even when a
        // runtime subsystem failed; never turn a durable import into a false
        // "unchanged" result or issue a second, non-atomic project save here.
        projectStateRef.current = publishedState;
        skipNextAutosaveStateRef.current = publishedState;
        setProjectState(publishedState);
        resetProjectHistory(publishedState);
        setSelectedChannelId(publishedState.selectedChannelId || publishedState.channels[0]?.id || 'ch-1');
        setSelectedTrackId(publishedState.selectedMixerTrackId ?? 0);
        setDismissedMissingAudioSignature(publishedState.dismissedMissingAudioSignature ?? null);
        hasUnsavedChangesRef.current = false;
        setSaveError(null);
        try {
          audioEngine.setProjectSampleBufferOwnership(new Set([
            ...getAudioIdsForProject(publishedState),
            ...getHistoryAudioIds(projectHistoryRef.current),
          ]));
        } catch (error) { warn('Audio ownership publication warning', error); }

        try {
          // Reconciliation is deliberately post-commit and sees the new history
          // plus retained outgoing backups before considering any audio deletion.
          await reconcilePersistedAudio(publishedState, {
            history: projectHistoryRef.current,
            additionalReferencedIds: audioEngine.getPersistableSampleBufferIds(),
          });
        } catch (error) { warn('Audio reconciliation warning', error); }

        committedBundlePublicationRef.current = false;
        return warnings.length > 0
          ? { committed: true, warning: warnings.join(' ') }
          : { committed: true };
      };

      try {
        const outcome: ProjectReplacementCommitOutcome<ProjectLoadResult> = await runProjectReplacementAfterBackupAndCommit(
          true,
          options.backup
            ? () => backupProjectBeforeReplacement(projectStateRef.current, { reason: 'replace' })
            : undefined,
          () => runBundleImportCommit(bundleImport.plan, {
            accepted: true,
            signal: bundleImport.controller.signal,
            isCurrent: bundleImport.isCurrent,
            prepare: async plan => {
              for (const asset of plan.validatedAssets) {
                if (bundleImport.controller.signal.aborted || !bundleImport.isCurrent()) {
                  throw new ProjectBundleCommitCancelledError();
                }
                preparedAudio.set(asset.id, await audioEngine.decodeAudioFile(asset.blob));
              }
            },
            persist: assets => persistProjectBundleImport(
              normalized,
              assets.map(({ id, blob, mimeType }) => ({ id, blob, mimeType })),
              {
                signal: bundleImport.controller.signal,
                isCurrent: bundleImport.isCurrent,
                onCommitted: () => {
                  didCommit = true;
                  projectSaveGenerationRef.current += 1;
                  committedBundlePublicationRef.current = true;
                  blockedStaleProjectSaveRef.current = projectStateRef.current;
                  bundleImport.onCommitted();
                },
              },
            ),
          }),
          publishCommittedBundle,
        );
        return outcome.committed ? outcome.value : false;
      } catch (error) {
        if (!didCommit) throw error;
        // A post-commit exception must still be represented as a committed load.
        // The normal publication helper catches subsystem failures individually;
        // this final fallback protects against an unexpected state/UI exception.
        const warning = error instanceof Error ? error.message : String(error);
        try {
          projectStateRef.current = normalized;
          skipNextAutosaveStateRef.current = normalized;
          setProjectState(normalized);
          resetProjectHistory(normalized);
          setSelectedChannelId(normalized.selectedChannelId || normalized.channels[0]?.id || 'ch-1');
          setSelectedTrackId(normalized.selectedMixerTrackId ?? 0);
          hasUnsavedChangesRef.current = false;
        } catch (fallbackError) {
          console.error('[Apex Studio] Committed ZIP project fallback publication failed.', fallbackError);
        }
        committedBundlePublicationRef.current = false;
        return { committed: true, warning: `The project was imported, but runtime publication reported a warning: ${warning}` };
      }
    }

    await runProjectReplacementAfterBackup(
      options.backup
        ? () => backupProjectBeforeReplacement(projectStateRef.current, { reason: 'replace' }).then(() => undefined)
        : undefined,
      async () => {
        setAudioEditorClipId(null);
        setAudioEditorNotice('');
        recordingProjectGenerationRef.current = nextRecordingProjectGeneration(recordingProjectGenerationRef.current);
        await cancelRecordingForReplacementRef.current?.();
        // An in-flight MIDI take belongs to the outgoing project: discard it
        // rather than committing its notes into the replacement.
        cancelMidiRecordingRef.current?.();
        audioEngine.panicExternalMidi(projectStateRef.current.channels);
        handleStop();
        audioEngine.releaseNativeInstruments();
        try {
          const previousProjectState = projectStateRef.current;
          const hydrated = await hydrateProjectAudio(normalized, audioEngine);
          synchronizeRuntimeState(previousProjectState, hydrated.state);
          replaceProjectSessionBlobUrls(previousProjectState, hydrated.state);
          projectStateRef.current = hydrated.state;
          skipNextAutosaveStateRef.current = hydrated.state;
          setProjectState(hydrated.state);
          resetProjectHistory(hydrated.state);
          setSelectedChannelId(hydrated.state.selectedChannelId || hydrated.state.channels[0]?.id || 'ch-1');
          setSelectedTrackId(hydrated.state.selectedMixerTrackId ?? 0);
          const replacementReferencedIds = new Set([
            ...getAudioIdsForProject(hydrated.state),
            ...audioEngine.getSessionSampleBufferIds()
          ]);
          const saved = await performSave(hydrated.state, {
            reconcileAudio: true,
            additionalReferencedIds: replacementReferencedIds
          });
          if (!saved) throw new Error('Replaced project could not be persisted');
        } catch (error) {
          console.warn('[Apex Studio] Project audio hydration failed; loading project without audio.', error);
          const previousProjectState = projectStateRef.current;
          synchronizeRuntimeState(previousProjectState, normalized);
          for (const url of getProjectSessionBlobUrls(previousProjectState)) {
            sessionBlobUrlRegistry.release(url);
          }
          projectStateRef.current = normalized;
          skipNextAutosaveStateRef.current = normalized;
          setProjectState(normalized);
          resetProjectHistory(normalized);
          setSelectedChannelId(normalized.selectedChannelId || normalized.channels[0]?.id || 'ch-1');
          setSelectedTrackId(normalized.selectedMixerTrackId ?? 0);
          const saved = await performSave(normalized, { reconcileAudio: false });
          if (!saved) throw new Error('Replaced project could not be persisted');
        }
      }
    );
    return true;
  }, [handleStop, resetProjectHistory, performSave, synchronizeRuntimeState]);

  const settlePendingReplacement = useCallback((result: ProjectLoadResult, expectedRequestId?: number) => {
    const pending = pendingReplacementRef.current;
    if (!pending || (expectedRequestId !== undefined && pending.requestId !== expectedRequestId)) return;
    pendingReplacementRef.current = null;
    setPendingReplacement(null);
    const resolved = pending.didCommit && result === false
      ? { committed: true as const, warning: 'The project was already committed and could not be cancelled.' }
      : result;
    if (activeBundleImportRef.current?.requestId === pending.requestId) activeBundleImportRef.current = null;
    pending.resolve(resolved);
  }, []);

  /**
   * Entry point for every project load (demos, manifest/bundle import, new session,
   * backup restore). Pristine templates are replaced immediately; ZIP imports
   * always require explicit acceptance and a successful outgoing backup.
   */
  const handleLoadProjectState = useCallback(async (
    state: ProjectState,
    options?: {
      source?: ProjectReplacementSource;
      bundleImportPlan?: BundleAudioImportPlan;
      bundleImportController?: AbortController;
    }
  ): Promise<ProjectLoadResult> => {
    const committedPending = pendingReplacementRef.current;
    const committedActive = activeBundleImportRef.current;
    const committedWork = projectReplacementWorkRef.current;
    if ((committedPending?.didCommit || committedActive?.didCommit) && committedWork) {
      let committedResult: ProjectLoadResult = { committed: true };
      try {
        const result = await committedWork;
        committedResult = result === undefined ? true : result as ProjectLoadResult;
      } catch (error) {
        committedResult = {
          committed: true,
          warning: error instanceof Error ? error.message : String(error),
        };
      }
      if (committedPending?.didCommit) {
        settlePendingReplacement(committedResult, committedPending.requestId);
      }
    }

    const requestId = ++replacementRequestIdRef.current;
    const controller = options?.bundleImportController;
    const previousPending = pendingReplacementRef.current;
    const previousActive = activeBundleImportRef.current;
    if (previousActive && previousActive.controller !== controller && !previousActive.didCommit) {
      previousActive.controller.abort();
    }
    if (previousPending && previousPending.requestId !== requestId && !previousPending.didCommit) {
      previousPending.bundleImport?.controller.abort();
      settlePendingReplacement(false, previousPending.requestId);
    }

    const basePlan = planProjectReplacement(projectStateRef.current, state, { source: options?.source });
    const isBundleImport = options?.source === 'bundle-import' || Boolean(options?.bundleImportPlan || controller);
    if (isBundleImport && (!options?.bundleImportPlan || !controller)) {
      throw new Error('Portable ZIP replacement requires its validated import plan and cancellation controller.');
    }
    const plan = isBundleImport
      ? { ...basePlan, requiresConfirmation: true, shouldBackup: true }
      : basePlan;
    if (!plan.requiresConfirmation && !isBundleImport) {
      await applyProjectReplacement(state, { backup: false });
      return true;
    }

    let bundleImport: BundleProjectLoadRequest | undefined;
    if (isBundleImport && controller && options?.bundleImportPlan) {
      const active = { requestId, controller, didCommit: false };
      activeBundleImportRef.current = active;
      bundleImport = {
        plan: options.bundleImportPlan,
        controller,
        isCurrent: () => {
          const current = activeBundleImportRef.current;
          return !controller.signal.aborted && current?.requestId === requestId && current.controller === controller;
        },
        onCommitted: () => {
          active.didCommit = true;
          if (activeBundleImportRef.current?.requestId === requestId) activeBundleImportRef.current.didCommit = true;
          committedBundlePublicationRef.current = true;
          blockedStaleProjectSaveRef.current = projectStateRef.current;
          const currentPending = pendingReplacementRef.current;
          if (currentPending?.requestId === requestId) {
            const committedPending = { ...currentPending, didCommit: true };
            pendingReplacementRef.current = committedPending;
            setPendingReplacement(committedPending);
          }
        },
      };
      controller.signal.addEventListener('abort', () => {
        const currentPending = pendingReplacementRef.current;
        if (active.didCommit || currentPending?.requestId !== requestId) return;
        // Before acceptance, resolve immediately so closing the ZIP modal can
        // unwind its pending request. Once the user accepted, wait for the
        // transaction result: its synchronous onCommitted hook is the authority
        // when abort races the IndexedDB completion event.
        if (!currentPending.isWorking) settlePendingReplacement(false, requestId);
      }, { once: true });
    }

    return new Promise<ProjectLoadResult>(resolve => {
      const pending: PendingProjectReplacement = {
        requestId,
        incomingState: state,
        plan,
        resolve,
        isWorking: false,
        backupError: null,
        error: null,
        didCommit: false,
        bundleImport,
      };
      pendingReplacementRef.current = pending;
      setPendingReplacement(pending);
      if (controller?.signal.aborted) settlePendingReplacement(false, requestId);
    });
  }, [applyProjectReplacement, settlePendingReplacement]);

  const confirmPendingReplacement = useCallback(async () => {
    const pending = pendingReplacementRef.current;
    if (!pending || pending.isWorking) return;
    const update = (patch: Partial<PendingProjectReplacement>) => {
      const current = pendingReplacementRef.current;
      if (!current || current.requestId !== pending.requestId) return; // superseded or cancelled while working
      const next = { ...current, ...patch };
      pendingReplacementRef.current = next;
      setPendingReplacement(next);
    };
    update({ isWorking: true, backupError: null, error: null });
    const work = applyProjectReplacement(pending.incomingState, {
      backup: pending.plan.shouldBackup,
      bundleImport: pending.bundleImport,
    });
    projectReplacementWorkRef.current = work;
    try {
      const result = await work;
      settlePendingReplacement(result === undefined ? true : result, pending.requestId);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error';
      console.warn('[Apex Studio] Project replacement did not complete.', error);
      const current = pendingReplacementRef.current;
      const committed = (current?.requestId === pending.requestId && current.didCommit) ||
        (activeBundleImportRef.current?.requestId === pending.requestId && activeBundleImportRef.current.didCommit);
      if (error instanceof ProjectBundleCommitCancelledError || pending.bundleImport?.controller.signal.aborted) {
        if (committed) settlePendingReplacement({ committed: true, warning: message }, pending.requestId);
        else settlePendingReplacement(false, pending.requestId);
      } else if (committed) {
        settlePendingReplacement({ committed: true, warning: message }, pending.requestId);
      } else if (error instanceof ProjectBackupError) {
        update({ isWorking: false, backupError: message });
      } else {
        update({ isWorking: false, error: message });
      }
    } finally {
      if (projectReplacementWorkRef.current === work) projectReplacementWorkRef.current = null;
    }
  }, [applyProjectReplacement, settlePendingReplacement]);

  // --- Project State Handlers ---
  const handleUpdateMeta = (updates: Partial<ProjectMetadata>, options?: { isContinuous?: boolean }) => {
    const isContinuous = options?.isContinuous ?? isContinuousMetaUpdate(updates);
    mutateProjectState(
      current => updateProjectMetadataInProjectState(current, updates),
      getMetaUpdateLabel(updates),
      { isContinuous }
    );
  };

  /**
   * Phase 1J: Project Settings meter edit. One discrete history entry per real
   * change; selecting the active meter is a no-op. The mutation rejects any
   * meter outside 4/4, 3/4, 6/8 and 7/8 and never touches clips or patterns.
   */
  const handleSetTimeSignature = (meter: [number, number]) => {
    const current = projectStateRef.current;
    if (setProjectTimeSignatureInProjectState(current, meter) === current) return;
    mutateProjectState(
      state => setProjectTimeSignatureInProjectState(state, meter),
      getTimeSignatureEditLabel(meter)
    );
  };

  const handleSetSevenEightGrouping = (grouping: '2+2+3' | '3+2+2' | '2+3+2') => {
    const current = projectStateRef.current;
    if (setSevenEightGroupingInProjectState(current, grouping) === current) return;
    mutateProjectState(
      state => setSevenEightGroupingInProjectState(state, grouping),
      'Change 7/8 accent grouping'
    );
  };

  /** Phase 1K: recording count-in setting (Off / 1 bar / 2 bars), persisted. */
  const handleSetRecordingCountInBars = (bars: 0 | 1 | 2) => {
    const current = projectStateRef.current;
    if (setRecordingCountInBarsInProjectState(current, bars) === current) return;
    mutateProjectState(
      state => setRecordingCountInBarsInProjectState(state, bars),
      'Change recording count-in'
    );
  };

  /**
   * Phase 1L: punch-in / punch-out window, persisted like the count-in. The
   * mutation boundary validates it against the project's own meter and
   * timeline, so an invalid window can never reach the document.
   */
  const handleSetPunchRecording = (settings: PunchRecordingSettings) => {
    const current = projectStateRef.current;
    let next: ProjectState;
    try {
      next = setPunchRecordingInProjectState(current, settings);
    } catch (error) {
      // The recorder shows the field-level reason; nothing is stored.
      console.warn('[Apex Studio] Punch recording change rejected.', error);
      return;
    }
    if (next === current) return;
    mutateProjectState(
      state => setPunchRecordingInProjectState(state, settings),
      settings.enabled ? 'Change punch recording range' : 'Turn off punch recording'
    );
  };

  const handleUpdateChannel = (
    channelId: string,
    updates: Partial<Channel>,
    options?: { isContinuous?: boolean }
  ) => {
    const isContinuous = options?.isContinuous ?? isContinuousChannelUpdate(updates);
    mutateProjectState(
      current => updateChannelInProjectState(current, channelId, updates),
      getChannelUpdateLabel(updates),
      { isContinuous }
    );

    // Phase 12: channel rack volume/pan feed `channel_vol` / `channel_pan` lanes
    // through this same funnel.
    const recording = automationRecordingRef.current;
    if (recording) {
      if (typeof updates.volume === 'number') {
        recording.reportValue({ type: 'channel_vol', targetId: channelId }, channelVolumeToNormalized(updates.volume));
      }
      if (typeof updates.pan === 'number') {
        recording.reportValue({ type: 'channel_pan', targetId: channelId }, panToNormalized(updates.pan));
      }
    }
  };

  const handleEditVst3Parameters: import('./audio/nativeVst3Types').Vst3ParameterEditorCommit = async (channel, changes, signal) => {
    const generation = recordingProjectGenerationRef.current;
    const isCurrent = () => !signal.aborted && generation === recordingProjectGenerationRef.current &&
      selectedChannelIdRef.current === channel.id && projectStateRef.current.channels.some(c => c.id === channel.id && c.instrumentType === 'vst3' && c.vst3 === channel.vst3);
    if (!isCurrent()) throw new Error('VST3 parameter edit is stale; reopen the selected instrument.');
    await audioEngine.editVst3Parameters(channel, changes, isCurrent, instrument => {
      if (!isCurrent()) throw new Error('VST3 parameter edit cancelled');
      mutateProjectState(current => updateChannelInProjectState(current, channel.id, { vst3: instrument }), 'Edit VST3 parameters');

      // Phase 12: a committed VST3 edit is the capture point for `vst3_param`
      // lanes. The editor is draft-then-Apply, so the lane records committed
      // values only — never the intermediate knob positions of a draft.
      const recording = automationRecordingRef.current;
      if (recording) {
        /*
         * Address the lane by the committed plug-in identity, then read the value
         * back from the document: `readAutomationTargetValue` returns null for a
         * parameter that is not in the stored state, so an edit that did not
         * actually land can never write a lane point. Only lanes whose target key
         * matches exactly are written, which means a lane that was authored from
         * an automatable parameter — the only kind that can exist.
         */
        const committed = projectStateRef.current.channels.find(candidate => candidate.id === channel.id)?.vst3;
        const current = projectStateRef.current;
        for (const change of changes) {
          if (!committed) continue;
          const target = {
            type: 'vst3_param' as const,
            targetId: channel.id,
            native: {
              path: committed.path,
              classId: committed.classId,
              automationId: committed.automationId ?? null,
              parameterId: change.id,
            },
          };
          const normalized = readAutomationTargetValue(target, current.channels, current.mixerTracks);
          if (normalized === null) continue;
          recording.reportValue(target, normalized);
        }
      }
    });
  };

  /**
   * Phase 66 F3-B: a Standard MIDI File may hold several note-bearing tracks.
   * The track that lands in the channel being edited is written by the Piano
   * Roll itself; every additional track gets a channel of its own through this
   * callback. `appendChannelWithAllocatedMixerTrackId` is the same project-state
   * path the Channel Rack uses, so the new channel is published with its notes in
   * one mutation (no window where it exists empty) and is persisted with an
   * allocated mixer insert like any other channel.
   */
  const midiImportChannelSequenceRef = useRef(0);
  const handleCreateChannelFromMidiImport = (name: string, notes: Note[]): string => {
    const channelId = `ch-midi-${Date.now()}-${midiImportChannelSequenceRef.current}`;
    midiImportChannelSequenceRef.current += 1;
    const channel = {
      id: channelId,
      name,
      color: '#00e5ff',
      instrumentType: 'minisynth',
      volume: 0.85,
      pan: 0,
      pitch: 0,
      mute: false,
      solo: false,
      steps: Array(16).fill(false),
      notes,
      synthParams: audioEngine.getDefaultSynthParams()
    } satisfies Omit<Channel, 'mixerTrackId'>;

    mutateProjectState(
      current => appendChannelWithAllocatedMixerTrackId(current, channel),
      'Import MIDI track'
    );
    return channelId;
  };

  const handleAddChannel = (type: InstrumentType, name: string, color: string) => {
    const channel = {
      id: `ch-${Date.now()}`,
      name,
      color,
      instrumentType: type,
      volume: 0.85,
      pan: 0,
      pitch: 0,
      mute: false,
      solo: false,
      steps: Array(16).fill(false),
      notes: [],
      synthParams: audioEngine.getDefaultSynthParams()
    } satisfies Omit<Channel, 'mixerTrackId'>;

    mutateProjectState(
      current => appendChannelWithAllocatedMixerTrackId(current, channel),
      'Add channel'
    );
    setSelectedChannelId(channel.id);
  };

  /**
   * Phase 10H — Freeze a Channel Rack channel.
   *
   * Renders the channel from its untouched source, waits until the render is
   * durable, and only then attaches the freeze record as one undoable edit. Any
   * failure before that leaves the project exactly as it was.
   */
  const handleFreezeChannel = useCallback(async (channelId: string) => {
    if (freezeBusyRef.current) return;
    const name = projectStateRef.current.channels.find(channel => channel.id === channelId)?.name ?? 'Channel';
    freezeBusyRef.current = true;
    setFreezeBusyChannelId(channelId);
    setFreezeMessage({ tone: 'info', text: `Freezing ${name}…` });
    try {
      const result = await freezeChannel({
        engine: audioEngine,
        getState: () => projectStateRef.current,
        waitForPersistence: id => waitForSampleBufferPersistence(audioEngine, id, { allowAdditivePlaylistRevision: true }),
        mutate: (updater, label) => { mutateProjectState(updater, label); },
        onProgress: (progress, status) => setFreezeMessage({ tone: 'info', text: `Freezing ${name}: ${Math.round(progress)}% — ${status}` }),
      }, channelId);
      if (result.status === 'frozen') {
        setFreezeMessage({
          tone: 'info',
          text: result.tailDecayed
            ? `${name} is frozen. Song playback now uses the frozen audio and exports are unchanged; the instrument and notes are kept for Unfreeze.`
            : `${name} is frozen, but it was still sounding ${Math.round(result.freeze.tailSeconds)} s after its last clip, so the frozen audio ends earlier than the live instrument would.`,
        });
      } else {
        setFreezeMessage({ tone: 'error', text: `${name} was not frozen. ${result.reason}` });
      }
    } catch (error) {
      setFreezeMessage({ tone: 'error', text: `${name} was not frozen. ${error instanceof Error ? error.message : String(error)}` });
    } finally {
      freezeBusyRef.current = false;
      setFreezeBusyChannelId(null);
    }
  }, [mutateProjectState]);

  /** Phase 10H — Unfreeze: removes the freeze record; the source was never altered. */
  const handleUnfreezeChannel = useCallback((channelId: string) => {
    if (freezeBusyRef.current) return;
    const name = projectStateRef.current.channels.find(channel => channel.id === channelId)?.name ?? 'Channel';
    const removed = unfreezeChannel({
      getState: () => projectStateRef.current,
      mutate: (updater, label) => { mutateProjectState(updater, label); },
    }, channelId);
    if (removed) setFreezeMessage({ tone: 'info', text: `${name} is unfrozen and plays its instrument again.` });
  }, [mutateProjectState]);

  const handleDeleteChannel = (channelId: string) => {
    const currentState = projectStateRef.current;
    if (currentState.channels.length <= 1) return;

    const result = deleteChannelFromProjectState(currentState, channelId);
    if (!result.deletedChannel) return;

    audioEngine.stopChannelVoices(channelId);
    audioEngine.removeChannelPanner(channelId);

    if (result.removedMixerTrackId !== null) {
      audioEngine.removeMixerChannel(result.removedMixerTrackId);
      if (selectedTrackId === result.removedMixerTrackId) {
        setSelectedTrackId(0);
      }
    }

    mutateProjectState(
      () => result.state,
      'Delete channel'
    );
    if (selectedChannelId === channelId) {
      setSelectedChannelId(result.state.selectedChannelId);
    }
  };

  /**
   * Phase 8C — Audio-to-MIDI commit.
   *
   * The transcription is previewed in the modal (pure analysis, no mutation).
   * This is the only path that writes it: the notes go through
   * `commitAudioToMidiNotes` (which resolves whether the destination pattern's
   * content lives on the live channel or in `Pattern.channelContent`) inside
   * `mutateProjectState`, so the whole transcription is ONE undoable history
   * step and is autosaved by the existing project writer.
   *
   * The default destination is a NEW pattern (`patternId === null`): creating it
   * also selects it, so the Piano Roll shows exactly what was written and the
   * previously selected pattern keeps its content untouched.
   */
  const handleCommitAudioToMidi = (request: AudioToMidiCommitRequest): AudioToMidiCommitOutcome => {
    const current = projectStateRef.current;
    const channel = current.channels.find(candidate => candidate.id === request.channelId);
    if (!channel) {
      return { ok: false, message: 'That channel is no longer in the project, so nothing was written.' };
    }
    const clip = current.playlistClips.find(candidate => candidate.id === selectedPlaylistClipId);
    const newPatternId = request.patternId ? null : `pat-${current.patterns.length + 1}-${Date.now()}`;
    const newPatternName = `Audio to MIDI — ${clip?.name ?? 'clip'}`;
    const patternId = request.patternId ?? newPatternId ?? '';
    const patternName = request.patternId
      ? current.patterns.find(candidate => candidate.id === request.patternId)?.name ?? 'pattern'
      : newPatternName;
    // Assigned once, by the updater that actually ran. `mutateProjectState`
    // invokes it synchronously, and it returns the very state it published.
    let written: number | null = null;
    try {
      mutateProjectState(state => {
        const base = newPatternId
          ? addEmptyPatternToProjectState(state, {
              id: newPatternId,
              name: newPatternName,
              color: '#00e5ff',
              lengthSteps: audioToMidiNewPatternLengthSteps(request.notes),
            })
          : state;
        const result = commitAudioToMidiNotes(base, {
          patternId,
          channelId: request.channelId,
          notes: request.notes,
          mode: request.mode,
          confirmReplace: request.confirmReplace,
        });
        written = result.notesWritten;
        return result.state;
      }, 'Audio to MIDI');
    } catch (error) {
      return {
        ok: false,
        message:
          error instanceof Error
            ? `${error.message} Nothing was written.`
            : `The transcription could not be committed (${String(error)}). Nothing was written.`,
      };
    }
    return {
      ok: true,
      patternId,
      patternName,
      channelName: channel.name,
      notesWritten: written ?? request.notes.length,
      message:
        `Wrote ${written ?? request.notes.length} note${(written ?? request.notes.length) === 1 ? '' : 's'} from ` +
        `"${clip?.name ?? 'the selected clip'}" into "${patternName}" / "${channel.name}". One undo step; the project is autosaved.`,
    };
  };

  const handleAddPattern = () => {
    const current = projectStateRef.current;
    const nextIdx = current.patterns.length + 1;
    const newPat: Pattern = {
      id: `pat-${nextIdx}-${Date.now()}`,
      name: `Pattern ${nextIdx}`,
      color: '#ff6e00',
      lengthSteps: DEFAULT_PATTERN_LENGTH_STEPS
    };
    mutateProjectState(
      curr => addPatternToProjectState(curr, newPat),
      'Add pattern'
    );
  };

  /**
   * Clone pattern: a new pattern holding an exact copy of the selected
   * pattern's steps, notes and length, selected for editing — the starting
   * point for a variation (verse -> chorus). History-aware like Add pattern.
   */
  const handleClonePattern = () => {
    const current = projectStateRef.current;
    const source = current.patterns.find(pattern => pattern.id === current.selectedPatternId);
    if (!source) return;
    const clone: Pattern = {
      id: `pat-${current.patterns.length + 1}-${Date.now()}`,
      name: `${source.name} (copy)`,
      color: source.color,
      lengthSteps: source.lengthSteps
    };
    mutateProjectState(
      curr => clonePatternInProjectState(curr, source.id, clone),
      'Clone pattern'
    );
  };

  /**
   * Selects a pattern for editing and Pattern Mode. Selection is a view change,
   * never an undo step, but it is no longer a bare id write: the outgoing
   * pattern stores its content and the incoming pattern's content becomes the
   * live channel content, atomically, so no pattern ever shows or plays another
   * pattern's steps and notes.
   *
   * History's present takes the same swap without recording a step, so the next
   * edit is recorded against what the user sees: undoing it keeps this pattern
   * selected, and no later no-op commit can record a selection-only undo step.
   */
  const handleSelectPattern = (id: string) => {
    const previousState = projectStateRef.current;
    const nextState = selectPatternInProjectState(previousState, id);
    if (nextState === previousState) return;
    // A continuous edit still inside its debounce window was made in the
    // outgoing pattern: commit it first, so the batcher can never publish its
    // pre-swap state as history's present after the swap.
    continuousBatcherRef.current.flush();
    projectStateRef.current = nextState;
    setProjectState(nextState);
    projectHistoryRef.current = selectPatternInHistory(projectHistoryRef.current, id);
    // Pattern Mode plays the selected pattern, so the running take follows the
    // new content and declared length; Song Mode keeps playing every clip's own
    // pattern unchanged.
    synchronizeActivePlayback(previousState, nextState);
  };

  /**
   * Channel Rack 16/32 control. It writes the SELECTED pattern's declared length
   * through the project mutation layer, so the change is history-aware (undo/redo),
   * persisted, and reaches the running playback take via `synchronizeActivePlayback`.
   * A pattern id that matches nothing (corrupt/legacy project) is a safe no-op.
   */
  const handleUpdatePatternLength = (lengthSteps: number) => {
    const updates = { lengthSteps };
    mutateProjectState(
      current => setPatternLengthStepsInProjectState(current, current.selectedPatternId, lengthSteps),
      getPatternUpdateLabel(updates)
    );
  };

  const handleUpdateTracks = (tracks: PlaylistTrack[]) => {
    const nextState = { ...projectStateRef.current, playlistTracks: tracks };
    updatePlaylistProjectState(nextState);
    if (!playlistInteractionActiveRef.current) {
      commitPlaylistHistory(nextState, 'Track change');
    }
  };

  const handleUpdateClips = (incomingClips: PlaylistClip[]) => {
    const currentState = projectStateRef.current;

    /**
     * Phase 48 publication invariant. A `type: 'audio'` clip with no real
     * `audioBufferId` is silent during playback, is never flagged by the
     * missing-audio surfaces, and hard-blocks WAV and stem export for the whole
     * project. It must never reach project state, project history, or
     * persistence — so the gate runs before `updatePlaylistProjectState`,
     * before the history commit, and before the autosave that follows it.
     *
     * Valid clips in the same batch still publish, so a legitimate drag/drop
     * travelling alongside a rejected clip is never lost. When a rejection
     * leaves nothing that differs from the live playlist we return instead of
     * publishing a no-op state object.
     */
    const { publishable: clips, rejected, shouldPublish } =
      resolvePlaylistClipPublication(currentState.playlistClips, incomingClips);
    if (rejected.length > 0) {
      setSaveError(describeRejectedPlaylistAudioClips(rejected));
      if (!shouldPublish) return;
    }

    const currentAudioIds = new Set(
      currentState.playlistClips
        .map(clip => clip.type === 'audio' ? clip.audioBufferId : undefined)
        .filter((id): id is string => Boolean(id))
    );
    const newAudioIds = [...new Set(
      clips
        .filter(clip => clip.type === 'audio' && Boolean(clip.audioBufferId))
        .map(clip => clip.audioBufferId as string)
        .filter(id => !currentAudioIds.has(id))
    )];

    // An import that only appends clips can land on top of whatever the playlist
    // became while its asset was being persisted. Anything else keeps the strict
    // gate, so a stale or conflicting write can never clobber newer edits.
    const isAdditiveImport = isPureAdditivePlaylistClipAppend(currentState.playlistClips, clips);

    const commitClipChange = () => {
      const latestState = projectStateRef.current;
      const playlistClips = isAdditiveImport
        ? resolveAdditivePlaylistClipPublication(latestState.playlistClips, currentState.playlistClips, clips)
        : clips;
      // Null means the captured update is no longer valid against the live
      // playlist: reject it rather than republishing the stale snapshot. When the
      // merge resolves to the live array itself, a sibling publication already
      // carried every appended clip and there is nothing left to publish.
      if (playlistClips === null) return;
      if (playlistClips === latestState.playlistClips && playlistClips !== clips) return;
      const nextState = { ...latestState, playlistClips };
      updatePlaylistProjectState(nextState);
      if (!playlistInteractionActiveRef.current) {
        commitPlaylistHistory(nextState, 'Clip change');
      }
    };

    if (newAudioIds.length === 0) {
      commitClipChange();
      return;
    }

    // Dropped/bounced buffers are registered synchronously, but their storage
    // write is asynchronous. Do not put the clip id into project state until
    // every newly referenced asset has completed successfully.
    void Promise.all(newAudioIds.map(id => waitForSampleBufferPersistence(
      audioEngine,
      id,
      isAdditiveImport ? { allowAdditivePlaylistRevision: true } : undefined
    )))
      .then(() => {
        commitClipChange();
      })
      .catch(error => {
        const message = error instanceof Error ? error.message : 'audio persistence failed';
        setSaveError(`Audio asset could not be persisted: ${message}`);
      });
  };

  const handleUpdateMarkers = (markers: ProjectState['markers']) => {
    const nextState = { ...projectStateRef.current, markers };
    updatePlaylistProjectState(nextState);
    commitPlaylistHistory(nextState, 'Marker change');
  };

  /**
   * Phase 54: the playlist timeline length is project state, not component
   * state, so changing it goes through the same mutation + history path as any
   * other arrangement edit. `setTimelineBarsInProjectState` also revalidates
   * every clip against the new boundary, which is what makes shrink safe.
   */
  const handleUpdateTotalBars = (totalBars: number) => {
    mutateProjectState(
      current => setTimelineBarsInProjectState(current, totalBars),
      'Change timeline length'
    );
  };

  const handleAddPlaylistTrack = () => {
    const nextId = projectStateRef.current.playlistTracks.length + 1;
    const newTrack: PlaylistTrack = {
      id: nextId,
      name: `Track ${nextId}`,
      color: '#ff6e00',
      volume: 0.9,
      pan: 0,
      mute: false,
      solo: false
    };
    const nextState = {
      ...projectStateRef.current,
      playlistTracks: [...projectStateRef.current.playlistTracks, newTrack]
    };
    updatePlaylistProjectState(nextState);
    commitPlaylistHistory(nextState, 'Add playlist track');
  };

  const handleUpdateMixerTrack = (
    trackId: number,
    updates: Partial<MixerTrack>,
    options?: { isContinuous?: boolean }
  ) => {
    const isContinuous = options?.isContinuous ?? isContinuousMixerUpdate(updates);
    mutateProjectState(
      current => updateMixerTrackInProjectState(current, trackId, updates),
      getMixerUpdateLabel(updates),
      { isContinuous }
    );

    // Phase 12: the mixer fader/pan is the capture funnel for `mixer_vol` and
    // `mixer_pan` lanes. The value is normalized through the same scaling the
    // lane evaluator uses, so what is recorded is what playback will apply.
    const recording = automationRecordingRef.current;
    if (recording) {
      if (typeof updates.volume === 'number') {
        recording.reportValue({ type: 'mixer_vol', targetId: trackId }, mixerTrackVolumeNormalized({ volume: updates.volume }));
      }
      if (typeof updates.pan === 'number') {
        recording.reportValue({ type: 'mixer_pan', targetId: trackId }, panToNormalized(updates.pan));
      }
    }

    const target = projectStateRef.current.mixerTracks.find(t => t.id === trackId);
    if (target && !audioEngine.isPlaybackActive()) {
      audioEngine.updateMixerTrack(target);
    }
  };

  const handleCreateAuxReturnTrack = () => {
    const allocation = allocateMixerTrackIdentity(projectStateRef.current);
    const newTrack: MixerTrack = {
      id: allocation.mixerTrackId,
      name: `Return ${allocation.mixerTrackId}`,
      color: '#7e57c2',
      volume: 0.85,
      pan: 0,
      mute: false,
      solo: false,
      peakL: 0,
      peakR: 0,
      fxSlots: [
        {
          id: `fx-${allocation.mixerTrackId}-verb`,
          type: 'reverb',
          name: 'Studio Reverb',
          enabled: true,
          mix: 1.0,
          params: { roomSize: 0.7, decay: 2.0 },
        },
      ],
      isAux: true,
      routingTargetId: 0,
    };
    mutateProjectState(
      current => ({
        ...current,
        mixerTracks: [...current.mixerTracks, newTrack],
        nextMixerTrackId: allocation.nextMixerTrackId,
        selectedMixerTrackId: newTrack.id,
      }),
      'Create aux return'
    );
    setSelectedTrackId(newTrack.id);
    try {
      audioEngine.getOrCreateMixerChannel(newTrack.id);
      audioEngine.updateMixerTrack(newTrack);
    } catch (_) {}
  };

  const handleAddFxSlot = (trackId: number, type: FxType) => {
    if (type === 'vst3') return; // Native inserts must be selected through discovery, never fabricated.
    const newSlot: FxSlot = {
      id: `fx-${Date.now()}`,
      type,
      name: `Studio ${type.toUpperCase()}`,
      enabled: true,
      mix: 0.8,
      params: {}
    };

    mutateProjectState(
      current => addFxSlotToProjectState(current, trackId, newSlot),
      'Add effect'
    );
  };

  const handleAddVst3FxSlot = (trackId: number, effect: Vst3Effect) => {
    const slot: FxSlot = {
      id: `vst3-fx-${crypto.randomUUID()}`,
      type: 'vst3',
      name: effect.name,
      enabled: true,
      mix: 1,
      params: {},
      vst3Effect: effect,
    };
    mutateProjectState(current => addFxSlotToProjectState(current, trackId, slot), 'Add VST3 Mixer effect');
  };

  const handleMoveFxSlot = (trackId: number, slotId: string, direction: -1 | 1) => {
    mutateProjectState(current => moveFxSlotInProjectState(current, trackId, slotId, direction), 'Reorder Mixer effects');
  };

  const handleEditVst3Effect = async (trackId: number, slotId: string, changes: Vst3ParameterChange[]) => {
    if (audioEngine.isPlaybackActive()) throw new Error('Stop playback before editing native Mixer-effect parameters.');
    const track = projectStateRef.current.mixerTracks.find(candidate => candidate.id === trackId);
    const slot = track?.fxSlots.find(candidate => candidate.id === slotId);
    const effect = slot?.vst3Effect;
    if (!effect || slot?.type !== 'vst3') throw new Error('VST3 effect identity/state is missing; original project data is retained. Relink this slot.');
    const bridge = getVst3Bridge();
    if (!bridge) throw new Error('Native VST3 effect editing requires the desktop application.');
    const originalParameters = effect.state.parameters ?? [];
    const merged = new Map(originalParameters.map(parameter => [parameter.id, parameter.value]));
    for (const change of changes) merged.set(change.id, change.value);
    const parameterState = [...merged].map(([id, value]) => ({ id, value }));
    const opened = await bridge.open(effect, 48000, 'offline', 'effect');
    try {
      await bridge.parameters(opened.id, changes);
    } finally {
      await bridge.close(opened.id);
    }
    const inspected = await bridge.inspectEffect(effect, { ...effect.state, parameters: parameterState });
    const updatedEffect: Vst3Effect = {
      ...inspected,
      state: { ...inspected.state, parameters: parameterState },
    };
    const current = projectStateRef.current.mixerTracks.find(candidate => candidate.id === trackId)
      ?.fxSlots.find(candidate => candidate.id === slotId);
    if (!current?.vst3Effect || JSON.stringify(current.vst3Effect) !== JSON.stringify(effect)) {
      throw new Error('The project/effect changed while the native edit was pending; the stale edit was discarded.');
    }
    mutateProjectState(state => updateFxSlotInProjectState(state, trackId, slotId, { vst3Effect: updatedEffect }),
      'Edit VST3 effect parameters');
  };

  /**
   * Opens the plug-in's OWN VST3 editor view. The saved insert state is loaded
   * into the plug-in first, and only the plug-in's native HWND is shown; Apex's
   * parameter list remains available as a separate, genuine-parameter fallback.
   */
  const handleOpenVst3Editor = async (trackId: number, slotId: string) => {
    const bridge = getVst3Bridge();
    if (!supportsNativeVst3Editor(bridge)) {
      throw new Error('Genuine VST3 editor windows require the Windows desktop application.');
    }
    if (audioEngine.isPlaybackActive()) throw new Error('Stop playback before opening a native VST3 editor window.');
    if (isRecording) throw new Error('Stop recording before opening a native VST3 editor window.');
    // A finished session (committed/recovered/failed) no longer owns a native
    // window; only a live one blocks opening another.
    if (vst3EditorRef.current && !vst3EditorRef.current.isFinished) {
      throw new Error('Close the open native VST3 editor window first.');
    }
    vst3EditorRef.current = null;
    const state = projectStateRef.current;
    const slot = state.mixerTracks.find(track => track.id === trackId)?.fxSlots.find(candidate => candidate.id === slotId);
    const effect = slot?.vst3Effect;
    if (!slot || slot.type !== 'vst3' || !effect) throw new Error('VST3 effect identity/state is missing; relink the insert first.');
    const openedEffect = effect;
    lastEditorOpenErrorRef.current = null;
    // Cleared per open, so a close that never reached the commit cannot report the
    // verdict of a previous, unrelated session.
    lastEditorCommitRef.current = null;
    const session = new NativeVst3EditorSession(bridge, openedEffect, {
      projectId: state.meta.id, trackId, slotId,
    }, {
      onView: view => setVst3EditorView(view),
      commit: async finalState => {
        // The captured state is committed to exactly the insert that was edited:
        // if the project, the track or the slot changed while the plug-in window
        // was open, the newer state wins and the capture becomes a recovery record.
        const currentState = projectStateRef.current;
        if (currentState.meta.id !== state.meta.id) throw new Error('A different project was loaded while the editor was open.');
        const currentSlot = currentState.mixerTracks.find(track => track.id === trackId)?.fxSlots.find(candidate => candidate.id === slotId);
        if (!currentSlot || currentSlot.type !== 'vst3' || !currentSlot.vst3Effect ||
            currentSlot.vst3Effect.classId !== openedEffect.classId || currentSlot.vst3Effect.path !== openedEffect.path) {
          throw new Error('This insert was removed or relinked while the editor was open.');
        }
        const updatedEffect: Vst3Effect = { ...currentSlot.vst3Effect, state: finalState };
        // A plug-in that changed nothing must not add an empty undo step; the
        // captured state still replaces the previous one so a plugin-internal
        // (non-parameter) change reported only through setDirty is preserved.
        const unchanged = JSON.stringify(updatedEffect.state) === JSON.stringify(currentSlot.vst3Effect.state);
        // Record the commit's OWN verdict. A zero-entry close has several legitimate
        // explanations -- nothing changed, a stale identity, a refused save -- and they
        // were indistinguishable from the outside, which is why one packaged run could
        // report "committed" with no entry and no way to say whether that was correct.
        lastEditorCommitRef.current = {
          unchanged,
          capturedParameterCount: finalState?.parameters?.length ?? null,
          storedParameterCount: currentSlot.vst3Effect.state?.parameters?.length ?? null,
          capturedParameters: JSON.stringify(finalState?.parameters ?? null),
          storedParameters: JSON.stringify(currentSlot.vst3Effect.state?.parameters ?? null),
        };
        const published = unchanged ? currentState
          : mutateProjectState(current => updateFxSlotInProjectState(current, trackId, slotId, { vst3Effect: updatedEffect }),
            'Edit VST3 effect in native editor');
        // Persist synchronously here: closing a plug-in window and then quitting
        // must not depend on the debounced autosave succeeding in time.
        const saved = await performSave(published);
        if (!saved) throw new Error('The project could not be saved; the captured state was kept for recovery.');
      },
    });
    vst3EditorRef.current = session;
    setIsVst3EditorBusy(true);
    setVst3EditorView(session.currentView);
    try {
      await session.open();
    } catch (error) {
      // Keep the reason. The helper's own stderr is the only description of the
      // native cause, and the session that carries it is discarded right here.
      lastEditorOpenErrorRef.current = error instanceof Error ? error.message : String(error);
      if (vst3EditorRef.current === session) vst3EditorRef.current = null;
      throw error;
    } finally { setIsVst3EditorBusy(false); }
  };

  const handleCloseVst3Editor = useCallback(async () => {
    const session = vst3EditorRef.current;
    if (!session) return;
    setIsVst3EditorBusy(true);
    try {
      await session.close();
    } finally {
      setIsVst3EditorBusy(false);
    }
  }, []);

  const handleDismissVst3Editor = useCallback(() => {
    const session = vst3EditorRef.current;
    if (session && !['committed', 'recovered', 'failed'].includes(session.currentView.phase)) return;
    vst3EditorRef.current = null;
    setVst3EditorView(null);
  }, []);

  // Project replacement (load/new session/bundle import) and unmount must not
  // leave a plug-in window pointing at a document that no longer exists. The
  // session discards without committing; the main process keeps the captured
  // state as a recovery record.
  useEffect(() => () => {
    const session = vst3EditorRef.current;
    vst3EditorRef.current = null;
    if (session) void session.discard();
  }, [projectState.meta.id]);

  // Deleting or relinking the insert while its plug-in window is open must also
  // close the window (capturing a recovery record) instead of leaving an editor
  // bound to a slot that no longer exists.
  useEffect(() => {
    const session = vst3EditorRef.current;
    if (!session || session.isFinished) return;
    const { trackId, slotId } = session.context;
    const slot = projectState.mixerTracks.find(track => track.id === trackId)?.fxSlots.find(candidate => candidate.id === slotId);
    if (slot?.type === 'vst3' && slot.vst3Effect?.classId === session.effect.classId &&
        slot.vst3Effect.path === session.effect.path) return;
    vst3EditorRef.current = null;
    void session.discard();
  }, [projectState.mixerTracks]);

  // Packaged-acceptance hook. Enabled ONLY by a main-process launch flag
  // (APEX_ACCEPTANCE=1), exactly like the existing packaged smoke entry; ordinary
  // desktop/browser sessions never expose it. It drives this component's real
  // handlers, so an acceptance run exercises the shipped code path rather than a
  // parallel one.
  useEffect(() => {
    const host = globalThis as unknown as { desktopApp?: { packagedAcceptance?: boolean } };
    if (!host.desktopApp?.packagedAcceptance) return;
    const slotIds = (trackId: number) => projectStateRef.current.mixerTracks
      .find(track => track.id === trackId)?.fxSlots.map(slot => slot.id) ?? [];
    const acceptance = {
      runLiveInputGraphPreservationAcceptance: async () => {
        const { runLiveInputGraphPreservationAcceptance } = await import('./audio/liveInputAcceptance');
        return runLiveInputGraphPreservationAcceptance(audioEngine);
      },
      runLiveInputAcceptance: async () => {
        const { runLiveInputAcceptance } = await import('./audio/liveInputAcceptance');
        return runLiveInputAcceptance(audioEngine);
      },
      liveInputState: () => audioEngine.liveInputMonitor.getSnapshot(),
      /** Real project-state view of an insert's FX slots, so an acceptance run can
       *  name the slot a UI click just created instead of guessing an index. */
      mixerInsertSlots: (trackId: number) => (projectStateRef.current.mixerTracks
        .find(track => track.id === trackId)?.fxSlots ?? [])
        .map(slot => ({ id: slot.id, type: slot.type, name: slot.name, enabled: slot.enabled })),
      // Native VST3 / live-input coexistence acceptance. Measurement only: the
      // scenario itself is driven by the packaged acceptance script through the
      // real Mixer and transport UI, so it exercises the shipped code path.
      armNativeMonitoringCoexistenceProbe: async (trackId: number, slotId: string, options?: { inputSignal?: boolean }) => {
        const { armNativeVst3MonitoringCoexistenceProbe } = await import('./audio/liveInputAcceptance');
        armNativeVst3MonitoringCoexistenceProbe(audioEngine, trackId, slotId, options ?? {});
        return { armed: true, trackId, slotId };
      },
      measureNativeMonitoringCoexistence: async (label: string) => {
        const { measureNativeVst3MonitoringCoexistence } = await import('./audio/liveInputAcceptance');
        return measureNativeVst3MonitoringCoexistence(audioEngine, label);
      },
      disarmNativeMonitoringCoexistenceProbe: async () => {
        const { disarmNativeVst3MonitoringCoexistenceProbe } = await import('./audio/liveInputAcceptance');
        disarmNativeVst3MonitoringCoexistenceProbe(audioEngine);
        return { armed: false };
      },
      addVst3Insert: async (trackId: number, effect: import('./audio/nativeVst3Types').Vst3Effect) => {
        // Tracks already carry FX slots, so the new insert is appended, not first.
        // Report its real id and index instead of letting callers guess index 0.
        const slotId = `acceptance-vst3-${Date.now()}`;
        mutateProjectStateRef.current(state => updateMixerTrackInProjectState(state, trackId, {
          fxSlots: [...(state.mixerTracks.find(track => track.id === trackId)?.fxSlots ?? []),
            { id: slotId, type: 'vst3' as const, name: effect.name,
              enabled: true, mix: 1, params: {}, vst3Effect: effect }],
        }), 'Add VST3 effect');
        return { slotId, slotIndex: slotIds(trackId).indexOf(slotId), slotIds: slotIds(trackId) };
      },
      openEditorOnInsert: async (trackId: number, slot?: number | string) => {
        // Resolve by id when given one, else take the first VST3 insert on the
        // track. Positional indices are unreliable: tracks already carry FX slots
        // and a reopened project keeps whatever order it was saved with.
        const slots = projectStateRef.current.mixerTracks.find(track => track.id === trackId)?.fxSlots ?? [];
        const chosen = typeof slot === 'string'
          ? slots.find(candidate => candidate.id === slot)
          : typeof slot === 'number'
            ? slots[slot]
            : slots.find(candidate => candidate.type === 'vst3');
        if (!chosen) throw new Error(`Acceptance insert is missing (track ${trackId}, requested ${String(slot)})`);
        if (chosen.type !== 'vst3' || !chosen.vst3Effect) {
          throw new Error(`Acceptance slot ${chosen.id} is not a VST3 insert (type ${chosen.type})`);
        }
        await handleOpenVst3Editor(trackId, chosen.id);
        return { slotId: chosen.id, slotIndex: slotIds(trackId).indexOf(chosen.id) };
      },
      /**
       * ACCEPTANCE ONLY. Aim genuine OS input at a point inside the plug-in's own
       * editor window, then report what the helper observed. Nothing here creates a
       * parameter change: the edit comes from the plug-in reacting to real input,
       * and the panel's normal poll loop forwards it exactly as for a human user.
       */
      driveEditorWithRealInput: async (
        point: number | { x: number; y: number; to?: { x: number; y: number } },
      ) => {
        const session = vst3EditorRef.current;
        if (!session) throw new Error('No native editor session is open');
        const bridge = getVst3Bridge();
        if (!bridge?.editorInput) throw new Error('This build cannot inject editor input');
        // The id exists only after openEditor resolves, which is after the click that
        // opened the editor returned. Wait for it instead of sampling once.
        const id = await (async () => {
          const deadline = Date.now() + 20000;
          while (Date.now() < deadline) {
            if (session.sessionId) return session.sessionId;
            if (session.isFinished) break;
            await new Promise(resolve => setTimeout(resolve, 100));
          }
          return null;
        })();
        if (!id) throw new Error('The native editor session never produced an id');
        /**
         * A DRAG, not a click at one point.
         *
         * VSTGUI's slider computes a delta from the mouse position, and a click that
         * lands where the handle already is computes the value it already has: the
         * control begins an edit, sets the same value, and `isDirty()` is false, so
         * `valueChanged()` is never called and no performEdit is emitted. The
         * packaged run showed exactly that -- a well-aimed press at the slider's
         * centre produced no edited parameter, because the fixture's default gain of
         * 0.5 puts the handle under that centre.
         *
         * Real input therefore has to travel: press where the value is, move to where
         * it should be, release. Every step is genuine OS input through SendInput;
         * the helper reports what its window procedure and the plug-in's own
         * IPlugView callbacks actually received after each one.
         */
        const requested = typeof point === 'number' ? { x: point, y: 61 } : point;
        const start = { x: requested.x, y: requested.y };
        // Default to a short slide to the right, which raises the gain.
        const target = requested.to ?? { x: start.x + 40, y: start.y };
        /**
         * The gesture is a SHIFT-DRAG, and both halves are needed.
         *
         * Win32Frame takes the button state from GetAsyncKeyState, not from the
         * message, so a press/move/release sequence posted on its own reaches the
         * control's drag handler with no button held and is ignored. Press, move and
         * release therefore travel as real mouse messages carrying their button
         * state (see the helper's deliverMouse), and the shift key is genuinely
         * held so VSTGUI treats the drag as its zoom modifier -- a stepped change
         * rather than a jump to the pointer position.
         */
        const steps: Array<{
          action: 'move' | 'down' | 'up' | 'modifier';
          point: { x: number; y: number } | { down: boolean } | { x: number; y: number; zoomModifier: boolean };
          label: string;
        }> = [
          { action: 'modifier', point: { down: true }, label: 'modifier@down' },
          // Land on the handle first so the press starts an edit on the control.
          { action: 'move', point: { ...start, zoomModifier: true }, label: `move@${start.x},${start.y}` },
          { action: 'down', point: { ...start, zoomModifier: true }, label: `down@${start.x},${start.y}` },
          // Then slide it: same y, offset x, which raises a real mouse-move.
          { action: 'move', point: { ...target, zoomModifier: true }, label: `move@${target.x},${target.y}` },
          { action: 'up', point: { ...target, zoomModifier: true }, label: `up@${target.x},${target.y}` },
          { action: 'modifier', point: { down: false }, label: 'modifier@up' },
        ];
        /**
         * Deliver one step, waiting out the session being busy.
         *
         * The panel polls the open editor on its own loop, and the service refuses
         * input while any request is in flight ("VST3 editor is still servicing
         * another request"). That refusal is correct back-pressure, but it made the
         * whole gesture abort on its FIRST step, so the packaged run recorded no
         * gesture at all and could not say where the drag stopped. Retrying only this
         * specific transient error lets the genuine input be delivered without
         * pretending anything happened: every other error still propagates.
         */
        const deliverStep = async (step: (typeof steps)[number]) => {
          const deadline = Date.now() + 5000;
          for (;;) {
            try {
              return await bridge.editorInput(id, step.action, step.point);
            } catch (error) {
              const message = String((error as Error)?.message ?? error);
              const busy = message.includes('still servicing another request');
              if (!busy || Date.now() > deadline) throw error;
              await new Promise(resolve => setTimeout(resolve, 50));
            }
          }
        };
        const delivered: Record<string, unknown> = {};
        for (const step of steps) {
          delivered[step.label] = await deliverStep(step);
          // The OS delivers asynchronously; let the plug-in consume each event before
          // the next one so it sees a press, a move and a release in order.
          await new Promise(resolve => setTimeout(resolve, 100));
        }
        return {
          target,
          start,
          injectedThrough: 'vst3:editorInput -> helper SendInput (real OS input)',
          sent: steps.map(step => step.action),
          gesture: 'shift-drag: press at the handle, move to the target, release',
          whyDrag: 'a click at the handle value re-sets the same value, so VSTGUI emits no performEdit',
          whyShift: 'VSTGUI reads its zoom modifier from the live key state, so the drag must happen with shift really held',
          delivered,
        };
      },
      closeOpenEditor: async () => {
        // Same handler the "Close" control uses, so the commit and undo path is shipped.
        await handleCloseVst3Editor();
        const session = vst3EditorRef.current;
        if (session) await session.close();
        return { phase: vst3EditorRef.current?.currentView.phase ?? null };
      },
      /**
       * Why the last open attempt failed, as the UI knows it. The packaged
       * acceptance run records this so a failed open is diagnosable from CI instead
       * of showing up as a helper that appeared and vanished.
       */
      lastEditorOpenError: () => lastEditorOpenErrorRef.current,
      /** Poll the open session once, exactly as the panel's loop does. */
      pollOpenEditor: async () => {
        const session = vst3EditorRef.current;
        if (!session) throw new Error('No native editor session is open');
        const view = session.currentView;
        return {
          delivered: true,
          phase: view.phase,
          editedParameterIds: view.editedParameterIds,
          activeEditIds: view.activeEditIds,
          dirty: view.dirty,
          error: view.error,
        };
      },
      historySnapshot: async () => ({
        undoDepth: projectHistoryRef.current.past.length,
        redoDepth: projectHistoryRef.current.future.length,
        lastLabel: projectHistoryRef.current.past.at(-1)?.label ?? null,
      }),
      projectSnapshot: async () => {
        const state = projectStateRef.current;
        return { metaId: state.meta.id, mixerTracks: state.mixerTracks, vst3State: JSON.stringify(state.mixerTracks) };
      },
      /**
       * The insert's first parameter, as the Mixer stores it.
       *
       * Without a trackId this searches every track for the VST3 insert. Callers that
       * have no id to hand (the packaged reload check) must still be able to read the
       * value; filtering on an undefined track matched nothing and reported null, which
       * looked like a lost parameter rather than a lookup that never found the insert.
       */
      readInsertParameter: async (trackId?: number, slotId?: string) => {
        for (const track of projectStateRef.current.mixerTracks) {
          if (trackId !== undefined && track.id !== trackId) continue;
          const slots = track.fxSlots ?? [];
          const effect = (slotId ? slots.find(slot => slot.id === slotId) : slots.find(slot => slot.type === 'vst3'))?.vst3Effect;
          if (!effect) continue;
          return { value: effect.state?.parameters?.[0]?.value ?? null, classId: effect.classId ?? null,
            parameterCount: effect.state?.parameters?.length ?? null, trackId: track.id,
            slotIds: slots.map(slot => `${slot.type}:${slot.id}`) };
        }
        return { value: null, classId: null, parameterCount: null, trackId: null, slotIds: [] };
      },
      /**
       * The EFFECTIVE value of the insert's first parameter, as the plug-in's own
       * controller holds it.
       *
       * readInsertParameter reports the value stored in project state. That is not the
       * same thing: a freshly added insert has no serialized parameter at all (null),
       * and the controller may hold something the project never captured. Undo/redo
       * must be proven on what the user can actually see, so this asks the controller
       * through the shipped describeEffect path -- the same one the Mixer uses to show
       * a parameter -- and never infers a value from a missing override.
       */
      readEffectiveParameter: async (trackId?: number, slotId?: string) => {
        // Same lookup rules as readInsertParameter: scope by track/slot when the caller
        // knows them, and otherwise take the first VST3 insert anywhere. A mismatch
        // between the two hooks would let p4 compare values from different inserts.
        const locate = () => {
          for (const track of projectStateRef.current.mixerTracks) {
            if (trackId !== undefined && track.id !== trackId) continue;
            for (const slot of track.fxSlots ?? []) {
              if (slot.type !== 'vst3' || !slot.vst3Effect) continue;
              if (slotId && slot.id !== slotId) continue;
              return slot;
            }
          }
          return undefined;
        };
        const slot = locate();
        if (!slot?.vst3Effect) return { value: null, id: null, reason: 'no VST3 insert in project state' };
        const bridge = getVst3Bridge();
        if (!bridge) return { value: null, id: null, reason: 'no VST3 bridge in this build' };
        try {
          const described = await bridge.describeEffect(slot.vst3Effect);
          const first = described?.parameters?.[0];
          // `currentValue` is read from controller->getParamNormalized() on the native
          // side. A null means the controller could not answer -- reported as such
          // rather than coerced to a number, because 0 is a legitimate gain.
          return {
            value: typeof first?.currentValue === 'number' ? first.currentValue : null,
            id: first?.id ?? null,
            defaultValue: typeof first?.defaultValue === 'number' ? first.defaultValue : null,
            parameterCount: described?.parameters?.length ?? null,
            controllerAvailable: described?.controllerAvailable === true,
            slotId: slot.id,
          };
        } catch (error) {
          return { value: null, id: null, reason: error instanceof Error ? error.message : String(error) };
        }
      },
      saveProject: async () => ({ ok: await performSave(projectStateRef.current, { reconcileAudio: true }) }),
      /**
       * Undo/redo measured on the EDITED PARAMETER specifically.
       *
       * The generic round trip compares the whole history-governed document, which proves
       * undo/redo move something but not that the gain the user just edited survives
       * the round trip. This closes the editor (the gesture that commits), then reads
       * the insert's parameter value across undo, redo and undo again, so the packaged
       * criterion can assert the actual numbers: original before the edit, edited
       * after it, original after undo, edited after redo.
       */
      editorParameterUndoRedo: async (trackId: number, slotId?: string) => {
        // Find the insert rather than trusting a caller-supplied id: the packaged
        // harness passes the project snapshot's shape, which has no per-insert id, so
        // a slotId argument arrives undefined and a lookup keyed on it silently reads
        // nothing. Searching the live state is both correct and self-contained.
        const locate = () => {
          for (const track of projectStateRef.current.mixerTracks) {
            if (trackId !== undefined && track.id !== trackId) continue;
            for (const slot of track.fxSlots ?? []) {
              if (slot.type !== 'vst3') continue;
              if (slotId && slot.id !== slotId) continue;
              return slot;
            }
          }
          return undefined;
        };
        const read = () => locate()?.vst3Effect?.state?.parameters?.[0]?.value ?? null;
        // Effective value via the controller, through the same describeEffect path the
        // Mixer uses. Returns null (with a reason) when it cannot be measured; it never
        // substitutes the stored override, which is absent for an unedited insert.
        const effectiveParameter = async () => {
          const slot = locate();
          const bridge = slot?.vst3Effect ? getVst3Bridge() : null;
          if (!slot?.vst3Effect || !bridge) return null;
          try {
            const described = await bridge.describeEffect(slot.vst3Effect);
            const first = described?.parameters?.[0];
            return typeof first?.currentValue === 'number'
              ? { value: first.currentValue, id: first.id ?? null, parameterCount: described.parameters.length }
              : { value: null, id: first?.id ?? null, parameterCount: described?.parameters?.length ?? null };
          } catch { return null; }
        };
        // Naming the entries makes a surprising undo result diagnosable: if the value
        // after undo is null, the question is whether undo consumed the edit or walked
        // past the insert that created it.
        const undoLabels = () => projectHistoryRef.current.past.map(entry => entry.label);
        const depths = () => ({ undo: projectHistoryRef.current.past.length, redo: projectHistoryRef.current.future.length });
        const edited = read();
        const before = depths();
        const labelsBefore = undoLabels();
        // What the renderer believed about the edit BEFORE the commit, so a commit
        // that discarded it can be told apart from a drag that never registered.
        const sessionBeforeClose = vst3EditorRef.current?.currentView ?? null;
        const editedIdsBeforeClose = sessionBeforeClose?.editedParameterIds ?? [];
        await handleCloseVst3Editor();
        // The commit runs inside close(): if it threw, the session reports 'recovered'
        // and no undo entry is added. Recording the phase and error is what explains a
        // gesture that provably edited the plug-in but added nothing to history.
        const sessionAfterClose = vst3EditorRef.current?.currentView ?? null;
        const phaseAfterClose = sessionAfterClose?.phase ?? null;
        const errorAfterClose = sessionAfterClose?.error ?? null;
        const afterClose = read();
        const afterCloseDepths = depths();
        const labelsAfterClose = undoLabels();
        // The EFFECTIVE value, read from the plug-in's own controller after loading
        // the project's stored state. Only sampled while no editor window is open, so
        // this cannot disturb the session under test. A stored-value read cannot stand
        // in for this: an insert with no saved parameter reports null while its
        // controller still holds the default.
        const effectiveAfterClose = await effectiveParameter();
        handleUndo();
        await new Promise(resolve => setTimeout(resolve, 150));
        const afterUndo = read();
        const afterUndoDepths = depths();
        const labelsAfterUndo = undoLabels();
        const effectiveAfterUndo = await effectiveParameter();
        handleRedo();
        await new Promise(resolve => setTimeout(resolve, 150));
        const afterRedo = read();
        const afterRedoDepths = depths();
        const effectiveAfterRedo = await effectiveParameter();
        // Leave the document exactly as the edit left it, so the later persistence
        // checks see the edited value and not the undone one.
        return {
          // Which insert the numbers came from: a null value with a null slot means
          // the insert was never located, which is a different finding from an edit
          // that did not change the value.
          locatedSlotId: locate()?.id ?? null,
          locatedTrackId: projectStateRef.current.mixerTracks.find(t => (t.fxSlots ?? []).some(sl => sl.type === 'vst3'))?.id ?? null,
          parameterCount: locate()?.vst3Effect?.state?.parameters?.length ?? null,
          editedValue: edited,
          valueAfterClose: afterClose,
          valueAfterUndo: afterUndo,
          valueAfterRedo: afterRedo,
          // What the plug-in's controller actually holds at each stage.
          effectiveAfterClose,
          effectiveAfterUndo,
          effectiveAfterRedo,
          editedIdsBeforeClose,
          phaseAfterClose,
          errorAfterClose,
          // The commit's own verdict: `unchanged: true` is a legitimate no-op and
          // NOT a lost edit, and the two parameter dumps say which it was.
          commitVerdict: lastEditorCommitRef.current,
          labelsBeforeClose: labelsBefore,
          labelsAfterClose,
          labelsAfterUndo,
          depthBeforeClose: before,
          depthAfterClose: afterCloseDepths,
          depthAfterUndo: afterUndoDepths,
          depthAfterRedo: afterRedoDepths,
          // Exactly one entry for one completed gesture.
          entriesAddedByGesture: afterCloseDepths.undo - before.undo,
          // Undo must land on something different from the edited value, and redo must
          // bring the edited value back exactly.
          undoChanged: afterUndo !== afterClose,
          undoRestoredOriginal: afterUndo !== afterClose && afterUndo !== null,
          redoRestoredEdited: afterRedo === afterClose && afterRedo !== null,
          // A phantom entry would show up as the undo stack growing without an edit.
          noDuplicateEntries: afterCloseDepths.undo - before.undo <= 1,
        };
      },
      // Quit through the real File > Quit path, so the before-quit capture and
      // helper reaping that ships in the app is what gets exercised.
      // Closing the window is the shipped quit path: window-all-closed -> app.quit()
      // -> before-quit, which captures the open editor and reaps every helper.
      quitApp: async () => {
        await performSave(projectStateRef.current, { reconcileAudio: true });
        (globalThis as unknown as { desktopApp?: { closeWindow?: () => void } }).desktopApp?.closeWindow?.();
      },
      /**
       * Kill the editor helper while its window is open, then ask the app for the
       * recovery record. Uses the shipped recovery surface, not a parallel one.
       */
      crashEditorAndRecover: async () => {
        const session = vst3EditorRef.current;
        if (!session) throw new Error('No native editor session is open');
        const bridge = getVst3Bridge();
        if (!bridge) throw new Error('VST3 bridge missing');
        if (!bridge.editorCrash) throw new Error('This build cannot force an editor crash');
        // The id is assigned only once openEditor has resolved, and the click that
        // opened this session returns before that. Wait for it instead of sampling
        // once: a single read races the open and reports "no id yet".
        const sessionId = await (async () => {
          const deadline = Date.now() + 20000;
          while (Date.now() < deadline) {
            if (session.sessionId) return session.sessionId;
            if (session.isFinished) break;
            await new Promise(resolve => setTimeout(resolve, 100));
          }
          return null;
        })();
        if (!sessionId) throw new Error('The native editor session never produced an id');
        // Kill the real helper. Without this the session simply stays open and no
        // recovery path is ever exercised -- which is what happened when the
        // criterion first ran: it observed "open" and no recovery record.
        const crash = await bridge.editorCrash(sessionId);
        // Let the session observe the dead helper through its normal poll loop.
        await new Promise(resolve => setTimeout(resolve, 2500));
        const view = session.currentView;
        const recovery = await bridge.editorRecovery();
        return {
          killedPid: crash.killedPid,
          signal: crash.signal,
          phaseAfterCrash: view.phase,
          reportedError: view.error,
          recoveryRecordOffered: Boolean(recovery?.recovery),
          recoveryLoadError: recovery?.loadError ?? null,
          recoveryClassId: recovery?.recovery?.effect?.classId ?? null,
        };
      },
      undoRedoRoundTrip: async () => {
        /**
         * The fields undo/redo governs. Live meters are excluded because they are
         * deliberately not part of history (see audioEngine's topLevelKeys, which
         * treats peakL/peakR as volatile playback values): comparing them made redo
         * look broken whenever a meter ticked between the snapshot and the compare,
         * which is a property of the test, not of undo.
         */
        /**
         * Canonical text for the state undo/redo governs.
         *
         * Two corrections, both found by redo reporting failure when it had actually
         * worked:
         *
         * 1. History stores sanitizeProjectSnapshot(state) -- a normalize + document
         *    round-trip -- not the raw React state object. So after a redo the live
         *    state is the SANITIZED representation, and comparing a restored state
         *    against the raw pre-undo object reported a difference that undo/redo
         *    neither caused nor controls. Both sides are snapshotted the same way
         *    history snapshots them.
         * 2. Key order is normalised. JSON.stringify preserves insertion order, and a
         *    redo that rebuilds an equal document with its keys in another order
         *    compared unequal while every value matched.
         *
         * Live meters (peakL/peakR) are excluded because they are deliberately not
         * part of history, and array order is preserved because it is meaningful.
         */
        const comparable = (state: typeof projectStateRef.current) => {
          const snapshot = sanitizeProjectSnapshot(state);
          // Same canonicalisation history itself uses, so the comparison and the
          // decision to record an entry can never disagree.
          return canonicalProjectJson({
            ...snapshot,
            mixerTracks: snapshot.mixerTracks.map(track => {
              const { peakL: _peakL, peakR: _peakR, ...rest } = track;
              return rest;
            }),
          });
        };
        const depths = () => ({
          undo: projectHistoryRef.current.past.length,
          redo: projectHistoryRef.current.future.length,
        });
        /** First path whose value differs, so a failed redo names its field. */
        const firstDifference = (left: unknown, right: unknown, path = ''): string => {
          if (left === right) return '';
          const isObject = (value: unknown) => Boolean(value) && typeof value === 'object';
          if (!isObject(left) || !isObject(right)) {
            return `${path || '(root)'}: ${JSON.stringify(left)?.slice(0, 60)} != ${JSON.stringify(right)?.slice(0, 60)}`;
          }
          // Arrays are values here, not containers to recurse into: comparing a
          // two-element tuple key by key reported "structurally different" only
          // because the closure's three-argument signature collided with Array#map's
          // index argument, which said nothing about the actual contents.
          if (Array.isArray(left) || Array.isArray(right)) {
            const leftText = JSON.stringify(left);
            const rightText = JSON.stringify(right);
            return leftText === rightText ? ''
              : `${path || '(root)'}: ${leftText?.slice(0, 60)} != ${rightText?.slice(0, 60)}`;
          }
          const keys = new Set([...Object.keys(left as object), ...Object.keys(right as object)]);
          for (const key of keys) {
            const found = firstDifference((left as Record<string, unknown>)[key],
              (right as Record<string, unknown>)[key], path ? `${path}.${key}` : key);
            if (found) return found;
          }
          return `${path || '(root)'}: structurally different (keys ${[...keys].join(',')})`;
        };
        const before = projectStateRef.current;
        const beforeText = comparable(before);
        const depthsBefore = depths();
        handleUndo();
        await new Promise(resolve => setTimeout(resolve, 120));
        const undone = projectStateRef.current;
        const undoneText = comparable(undone);
        const depthsAfterUndo = depths();
        handleRedo();
        await new Promise(resolve => setTimeout(resolve, 120));
        const redone = projectStateRef.current;
        const redoneText = comparable(redone);
        const depthsAfterRedo = depths();
        return {
          // Undo must actually change something, and redo must restore exactly what
          // undo replaced -- both measured against history-governed state only.
          undoRestored: undoneText !== beforeText,
          redoReapplied: redoneText === beforeText,
          changedByUndo: undoneText !== beforeText,
          // The stacks decide whether a failed redo is a bug or simply nothing to
          // redo: an emptied redo stack means something recorded a new edit between
          // undo and redo, which discards the redo branch by design.
          depthsBefore,
          depthsAfterUndo,
          depthsAfterRedo,
          // A prefix is useless for diagnosis: it always matches. Report the first
          // path that differs, so a genuine redo defect names its field.
          redoDiffersAt: redoneText === beforeText ? null
            : firstDifference(before, redone),
        };
      },
    };
    (globalThis as unknown as { __apexAcceptance?: unknown }).__apexAcceptance = acceptance;
    return () => { delete (globalThis as unknown as { __apexAcceptance?: unknown }).__apexAcceptance; };
  });

  // A captured native-editor state that could not be committed (the insert was
  // removed, the project was replaced, or the renderer/app went away) is offered
  // on the next launch. Nothing is applied silently: the user chooses.
  const [vst3EditorRecovery, setVst3EditorRecovery] = useState<import('./audio/nativeVst3Types').Vst3EditorRecovery | null>(null);
  useEffect(() => {
    let active = true;
    const bridge = getVst3Bridge();
    if (!bridge?.editorRecovery) return;
    void bridge.editorRecovery().then(result => {
      if (!active) return;
      if (result?.loadError) console.warn('[Apex Studio] VST3 editor recovery data could not be read:', result.loadError);
      if (result?.recovery) setVst3EditorRecovery(result.recovery);
    }).catch(error => console.warn('[Apex Studio] VST3 editor recovery lookup failed.', error));
    return () => { active = false; };
  }, []);

  const handleRestoreVst3EditorRecovery = () => {
    const recovery = vst3EditorRecovery;
    const bridge = getVst3Bridge();
    if (!recovery || !bridge?.dismissEditorRecovery) return;
    setVst3EditorRecovery(null);
    const currentState = projectStateRef.current;
    const slot = currentState.mixerTracks.find(track => track.id === recovery.trackId)
      ?.fxSlots.find(candidate => candidate.id === recovery.slotId);
    if (currentState.meta.id !== recovery.projectId || !slot || slot.type !== 'vst3' || !slot.vst3Effect) {
      console.warn('[Apex Studio] The VST3 editor recovery record does not match an insert in this project; it was left on disk.');
      void bridge.dismissEditorRecovery(recovery.id).catch(() => {});
      return;
    }
    const effect = recovery.effect ?? recovery.originalEffect;
    if (effect.classId !== slot.vst3Effect.classId || effect.path !== slot.vst3Effect.path) {
      console.warn('[Apex Studio] The VST3 editor recovery record belongs to a different plug-in; it was left on disk.');
      return;
    }
    mutateProjectState(current => updateFxSlotInProjectState(current, recovery.trackId, recovery.slotId, { vst3Effect: effect }),
      'Recover VST3 editor state');
    void bridge.dismissEditorRecovery(recovery.id).catch(error =>
      console.warn('[Apex Studio] Recovered VST3 state could not be cleared from disk.', error));
  };

  const handleDiscardVst3EditorRecovery = () => {
    const recovery = vst3EditorRecovery;
    const bridge = getVst3Bridge();
    if (!recovery || !bridge?.dismissEditorRecovery) return;
    setVst3EditorRecovery(null);
    void bridge.dismissEditorRecovery(recovery.id).catch(error =>
      console.warn('[Apex Studio] Pending VST3 editor recovery could not be cleared.', error));
  };

  const handleDeleteFxSlot = (trackId: number, slotId: string) => {
    mutateProjectState(
      current => deleteFxSlotFromProjectState(current, trackId, slotId),
      'Delete effect'
    );
  };

  const handleUpdateFxSlot = (
    trackId: number,
    slotId: string,
    updates: Partial<FxSlot>,
    options?: { isContinuous?: boolean }
  ) => {
    const isContinuous = options?.isContinuous ?? isContinuousFxUpdate(updates);
    mutateProjectState(
      current => updateFxSlotInProjectState(current, trackId, slotId, updates),
      getFxUpdateLabel(updates),
      { isContinuous }
    );

    // Phase 12: FX controls reach automation through this one funnel — the same
    // `resolveFxParameterUpdate` contract the lane evaluator resolves against, so
    // an unaddressable parameter is never recorded as a lane point.
    const recording = automationRecordingRef.current;
    if (recording) {
      const targetId = formatFxSlotTargetId(trackId, slotId);
      if (typeof updates.mix === 'number') {
        recording.reportValue({ type: 'fx_mix', targetId }, Math.max(0, Math.min(1, updates.mix)));
      }
      if (updates.params) {
        const current = projectStateRef.current;
        for (const paramName of Object.keys(updates.params)) {
          const target = { type: 'fx_param' as const, targetId, paramName };
          // Read back from the mutated document: the lane must hold the value
          // the engine will resolve, not the raw control value, so a parameter
          // outside its contract is rejected here instead of being recorded.
          const normalized = readAutomationTargetValue(target, current.channels, current.mixerTracks);
          if (normalized === null) continue;
          recording.reportValue(target, normalized);
        }
      }
    }
  };

  /**
   * Phase 48: the take-comping promotion path is gated by the same invariant as
   * `handleUpdateClips`. A clip with no real `audioBufferId` never reaches
   * project state or history; the refusal is reported through the existing
   * save-error surface. Nothing here fabricates audio or a buffer id.
   */

  // --- Phase 6D: Recording -> decode -> register -> playlist clip ---
  const handleSaveRecordingToPlaylist = async (
    recording: AudioRecording,
    targetTrackIndex: number,
    recordingProjectGeneration: number,
    captureStartBar = 0,
    punchPlacement?: PunchClipPlacement
  ) => {
    if (!isRecordingProjectGenerationCurrent(recordingProjectGeneration, recordingProjectGenerationRef.current)) {
      throw new Error('The recording belongs to a project that has already been replaced');
    }
    if (!recording.audioBlob || recording.audioBlob.size === 0) {
      throw new Error('The recording contains no audio data');
    }

    // Validate before registering so stale UI selections cannot leave orphaned buffers.
    const targetTrack = validateRecordingTargetTrack(projectState.playlistTracks, targetTrackIndex);
    const targetTrackId = targetTrack.id;

    const audioBufferId = getRecordingAudioBufferId(recording.id);
    const loaded = await audioEngine.loadAudioFile(recording.audioBlob, audioBufferId);
    // Recording registration uses the same persistence gate as dropped/bounced
    // playlist audio. Do not commit a project reference before its asset is durable.
    await waitForSampleBufferPersistence(audioEngine, audioBufferId);
    if (!isRecordingProjectGenerationCurrent(recordingProjectGeneration, recordingProjectGenerationRef.current)) {
      sessionBlobUrlRegistry.release(recording.audioUrl ?? '');
      throw new Error('The recording belongs to a project that has already been replaced');
    }
    const persistedRecording: AudioRecording = { ...recording, audioBufferId };
    /**
     * Phase 1L: the capture worklet already writes the exact frame window, but
     * keep this defensive trim at the playlist hand-off. A tempo retime or
     * decoded-buffer rounding may make the punched geometry shorter than the
     * decoded asset; re-registering a shortened buffer through `setSampleBuffer`
     * replaces both the in-memory asset and its persisted float32 WAV under the
     * same id, so no audio beyond punch-out can play, export, or survive reload.
     * The clip's `lengthBars` independently bounds playback as well.
     */
    let registration = { id: audioBufferId, buffer: loaded.buffer, peaks: loaded.peaks, duration: loaded.duration };
    if (punchPlacement) {
      const trimmed = trimAudioBufferToSeconds(loaded.buffer, punchPlacement.trimSeconds, (channels, length, sampleRate) =>
        audioEngine.getContext().createBuffer(channels, length, sampleRate));
      if (trimmed !== loaded.buffer) {
        audioEngine.setSampleBuffer(audioBufferId, trimmed);
        await waitForSampleBufferPersistence(audioEngine, audioBufferId);
        registration = { id: audioBufferId, buffer: trimmed, peaks: loaded.peaks, duration: trimmed.duration };
      }
    }
    // AudioEngine has no buffer-removal API; a removed target leaves only this narrow in-memory orphan.
    const currentState = projectStateRef.current;
    if (!isRecordingProjectGenerationCurrent(recordingProjectGeneration, recordingProjectGenerationRef.current)) {
      sessionBlobUrlRegistry.release(recording.audioUrl ?? '');
      throw new Error('The recording belongs to a project that has already been replaced');
    }
    if (!currentState.playlistTracks.some(track => track.id === targetTrackId)) {
      // The temporary take is being discarded because its target disappeared.
      sessionBlobUrlRegistry.release(recording.audioUrl ?? '');
      return;
    }
    const currentTargetTrackIndex = currentState.playlistTracks.findIndex(track => track.id === targetTrackId);
    // A punch take keeps its exact punched geometry (fractional bar, fractional
    // length). An ordinary take is unchanged: whole-bar rounding from the
    // measured buffer duration, placed at the count-in capture bar.
    const recordingClip = punchPlacement
      ? createPunchRecordingPlaylistClip(
          persistedRecording,
          registration,
          currentState.playlistTracks,
          currentTargetTrackIndex,
          punchPlacement,
          `punch-clip-${Date.now()}`,
          currentState.totalBars
        )
      : createRecordingPlaylistClip(
          persistedRecording,
          registration,
          currentState.playlistTracks,
          currentTargetTrackIndex,
          currentState.meta.bpm,
          `rec-clip-${Date.now()}`,
          currentState.meta.timeSignature,
          // Phase 1K: the take lands on the bar capture began on after the count-in.
          captureStartBar
        );
    
    // Phase 1M: Check if this recording should join an existing take group
    const matchingGroupId = findMatchingTakeGroup(
      currentState.playlistClips,
      currentTargetTrackIndex,
      recordingClip.startBar,
      recordingClip.lengthBars
    );
    
    // Add the clip to the project, grouping it with existing takes if applicable
    const updatedClips = addTakeToProjectClips(
      currentState.playlistClips,
      recordingClip,
      matchingGroupId
    );
    
    const nextState = {
      ...currentState,
      recordings: [...currentState.recordings, persistedRecording],
      playlistClips: updatedClips,
      meta: { ...currentState.meta, updated: Date.now() }
    };
    const published = commitRecordingForCurrentProject(
      recordingProjectGeneration,
      recordingProjectGenerationRef.current,
      () => {
        updatePlaylistProjectState(nextState);
        commitPlaylistHistory(nextState, 'Record audio to playlist');
        // The modal's temporary recording ownership is transferred to the project
        // only after the project state has successfully accepted the take.
        sessionBlobUrlRegistry.transfer(recording.audioUrl ?? '');
      },
    );
    if (!published) {
      sessionBlobUrlRegistry.release(recording.audioUrl ?? '');
      throw new Error('The recording belongs to a project that has already been replaced');
    }
  };

  // --- Computer Keypad & Keyboard Live Engine ---
  // --- Application Menu (UI Milestone 1B) ---
  // Every entry below is an existing production entry point. The menu adds no new
  // project lifecycle, persistence or audio behaviour — it only makes the current
  // capabilities reachable from a desktop-style menu bar.
  const bpmInputRef = useRef<HTMLInputElement | null>(null);
  const manifestInputRef = useRef<HTMLInputElement | null>(null);

  /**
   * Opens a project manifest (.flmp/.json). This is the single importer: the
   * Project Hub button and File → Open Project Manifest both reach it, and it
   * funnels into the same handleLoadProjectState replacement path as every other
   * project load.
   */
  const handleManifestImport = useCallback(async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (!file) return;
    try {
      const parsed = JSON.parse(await file.text());
      const normalized = normalizeProjectState(parsed);
      const replaced = await handleLoadProjectState(normalized, { source: 'manifest-import' });
      if (replaced !== false) setIsProjectManagerOpen(false);
    } catch (error) {
      console.error('Could not load project file.', error);
      window.alert(error instanceof Error ? error.message : 'Could not load project file.');
    } finally {
      event.target.value = '';
    }
  }, [handleLoadProjectState]);

  const menuCommandDeps: ApplicationMenuCommandDeps = {
    newSession: () => {
      // Shared with the Project Hub "New Session" tile: one blank document and one
      // replacement source, so both entry points run the identical lifecycle.
      const request = createNewSessionRequest();
      void handleLoadProjectState(request.state, request.options);
    },
    openProjectManifest: () => manifestInputRef.current?.click(),
    save: () => performSave(projectStateRef.current, { reconcileAudio: true }),
    exportAudio: () => setIsExportOpen(true),
    exportProjectBundle: () => setIsProjectZipOpen(true),
    exportProjectManifest: () => setIsProjectManagerOpen(true),

    undo: handleUndo,
    redo: handleRedo,

    selectView: view => setCurrentView(view),
    toggleBrowser: () => setIsSidebarOpen(open => !open),
    toggleInspector: () => setIsInspectorOpen(open => !open),
    setDensity: (next: 'compact' | 'comfy') => setDensity(normalizeDensity(next)),
    toggleFullscreen: () => {
      void fullscreenController.toggle();
    },

    openProjectHub: () => setIsProjectManagerOpen(true),
    openProjectStatistics: () => setIsAnalyticsOpen(true),
    editTempo: () => {
      const input = bpmInputRef.current;
      if (!input) return;
      input.focus();
      input.select();
    },

    openProjectSettings: () => setIsProjectSettingsOpen(true),

    showInstrumentBrowser: () => setIsSidebarOpen(true),
    addPlaylistTrack: handleAddPlaylistTrack,
    toggleSelectedChannelMute: () => {
      const channel = projectStateRef.current.channels.find(candidate => candidate.id === selectedChannelId);
      if (channel) handleUpdateChannel(channel.id, { mute: !channel.mute });
    },
    toggleSelectedChannelSolo: () => {
      const channel = projectStateRef.current.channels.find(candidate => candidate.id === selectedChannelId);
      if (channel) handleUpdateChannel(channel.id, { solo: !channel.solo });
    },
    deleteSelectedChannel: () => handleDeleteChannel(selectedChannelId),

    toggleMetronome: () => setMetronome(value => !value),
    toggleRecord: handleToggleRecord,
    openAudioSettings: () => setIsAudioSettingsOpen(true),

    openMidiDevices: () => setIsMidiModalOpen(true),
    openMidiLearn: () => setIsMidiLearnOpen(true),
    openKeyboardShortcuts: () => setIsHotkeysOpen(true),

    // UI-03A: one Settings entry point, reachable from the header control, the
    // sidebar control and the View menu.
    openSettings: () => setIsAppearanceSettingsOpen(true),

    // projectHistoryVersion is read so the menu re-renders with fresh history
    // state exactly like the existing Playlist undo/redo wiring does.
    canUndo: () => projectHistoryVersion >= 0 && projectHistoryRef.current.canUndo,
    canRedo: () => projectHistoryVersion >= 0 && projectHistoryRef.current.canRedo,
    hasSelectedChannel: () => projectState.channels.some(channel => channel.id === selectedChannelId),
    canDeleteSelectedChannel: () => projectState.channels.length > 1,
    currentView: () => currentView,
    isBrowserOpen: () => isSidebarOpen,
    isInspectorOpen: () => isInspectorOpen,
    getDensity: () => density,
    isFullscreen: () => fullscreenController.isFullscreen(),
    isMetronomeOn: () => metronome,
    isRecording: () => isRecording,
  };

  const menuCommandState = createApplicationMenuCommandState(menuCommandDeps);

  const menuCommandDepsRef = useRef(menuCommandDeps);
  useEffect(() => {
    menuCommandDepsRef.current = menuCommandDeps;
  });

  const handleMenuCommand = useCallback((id: ApplicationMenuCommandId) => {
    runApplicationMenuCommand(id, menuCommandDepsRef.current);
  }, []);

  // Keeps the global keydown subscription stable while always dispatching to the
  // freshest menu dependencies.
  const runApplicationMenuCommandRef = useRef(handleMenuCommand);
  useEffect(() => {
    runApplicationMenuCommandRef.current = handleMenuCommand;
  }, [handleMenuCommand]);

  const [keyboardOctave, setKeyboardOctave] = useState<number>(0);

  // Lost-keyup safety: if the window loses focus while musical keys are held
  // (or the shell unmounts mid-hold), release every computer-keyboard note
  // through the bridge so no voice or recorded gate is left stuck. This is a
  // mount-once effect on purpose: the shortcut effect below re-subscribes
  // whenever project/octave state changes, and its cleanup must never cut a
  // note that is still physically held.
  useEffect(() => {
    const releaseHeldKeyboardNotes = () => {
      heldKeyboardNotesRef.current?.releaseAll();
    };
    window.addEventListener('blur', releaseHeldKeyboardNotes);
    return () => {
      window.removeEventListener('blur', releaseHeldKeyboardNotes);
      releaseHeldKeyboardNotes();
    };
  }, []);

  // --- Keyboard Shortcuts & Global Hotkeys ---
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (['INPUT', 'SELECT', 'TEXTAREA'].includes((e.target as HTMLElement).tagName)) {
        return;
      }

      // UI Milestone 1C Step 4 — while any modal owns the interaction, the
      // shell shortcuts stay inert (Escape itself is handled by the dialog).
      if (hasOpenModalDialog(typeof document === 'undefined' ? undefined : document)) {
        return;
      }

      // UI-02: do not steal keys while a gutter is being dragged or focused for keyboard resize
      if (activeGutterRef.current !== null || isResizingRef.current) {
        return;
      }

      // Modifier shortcuts take precedence over virtual piano keyboard triggers.
      const shortcut = resolveUndoRedoShortcut(e);
      const isModifier = Boolean(e.ctrlKey || e.metaKey);
      // UI Milestone 1B application-shell accelerators. The resolver requires
      // Ctrl/Cmd and rejects Shift/Alt, while note entry is only reachable without
      // a modifier, so these can never take a key away from the virtual piano.
      const applicationShortcut = resolveApplicationMenuShortcut(e);
      if (audioEngine.isOfflineRenderLeaseHeld()) {
        const isOfflineRenderMutationKey = shortcut.action !== 'none' ||
          applicationShortcut !== null ||
          (!isModifier && (e.code === 'Space' || e.code === 'KeyL' || e.code === 'KeyR' || e.code === 'KeyM')) ||
          e.code === 'Numpad0' || e.code === 'Home' ||
          (!isModifier && e.key === '0') ||
          (!isModifier && KEY_NOTE_MAP[e.code] !== undefined);
        if (isOfflineRenderMutationKey) {
          e.preventDefault();
          return;
        }
      }

      if (applicationShortcut) {
        e.preventDefault();
        runApplicationMenuCommandRef.current(applicationShortcut);
        return;
      }

      if (shortcut.action === 'undo') {
        e.preventDefault();
        handleUndo();
        return;
      } else if (shortcut.action === 'redo') {
        e.preventDefault();
        handleRedo();
        return;
      }

      if (resolveSaveShortcut(e)) {
        e.preventDefault();
        void performSave(projectStateRef.current, { reconcileAudio: true });
        return;
      }

      if (!isModifier && e.code === 'Space') {
        e.preventDefault();
        handleTogglePlay();
        return;
      } else if (!isModifier && (e.key === 'l' || e.key === 'L')) {
        handleTogglePlayMode();
        return;
      } else if (!isModifier && (e.key === 'r' || e.key === 'R')) {
        handleToggleRecord();
        return;
      } else if (!isModifier && (e.key === 'm' || e.key === 'M')) {
        setMetronome(m => !m);
        return;
      } else if (e.code === 'Numpad0' || (!isModifier && e.key === '0') || e.code === 'Home') {
        handleStop();
        return;
      }

      if (!isModifier && (e.key === '1' || e.code === 'F6')) {
        e.preventDefault();
        setCurrentView('channel_rack');
        return;
      } else if (!isModifier && (e.key === '2' || e.code === 'F7')) {
        e.preventDefault();
        setCurrentView('piano_roll');
        return;
      } else if (!isModifier && (e.key === '3' || e.code === 'F5')) {
        e.preventDefault();
        setCurrentView('playlist');
        return;
      } else if (!isModifier && (e.key === '4' || e.code === 'F9')) {
        e.preventDefault();
        setCurrentView('mixer');
        return;
      } else if (!isModifier && (e.key === '5' || e.code === 'F8')) {
        e.preventDefault();
        setCurrentView('instruments');
        return;
      }

      if (!isModifier && e.code === 'KeyZ') {
        setKeyboardOctave(prev => Math.max(-2, prev - 1));
        return;
      } else if (!isModifier && e.code === 'KeyX') {
        setKeyboardOctave(prev => Math.min(2, prev + 1));
        return;
      }

      // Musical keys route through the shared virtual-input bridge (live
      // monitor + armed recorder), never a direct fixed-duration audition.
      // The tracker dedupes held keys and stores this keydown pitch against
      // the physical code, so the matching keyup releases the exact note
      // even after a Z/X octave change.
      const notePitch = isModifier ? null : getKeyboardNotePitch(e.code, keyboardOctave);
      if (notePitch !== null && !e.repeat) {
        heldKeyboardNotesRef.current?.press(e.code, notePitch);
      }
    };

    const handleKeyUp = (e: KeyboardEvent) => {
      heldKeyboardNotesRef.current?.release(e.code);
    };

    window.addEventListener('keydown', handleKeyDown);
    window.addEventListener('keyup', handleKeyUp);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
      window.removeEventListener('keyup', handleKeyUp);
    };
  }, [isPlaying, playMode, projectState, selectedChannelId, keyboardOctave, handleUndo, handleRedo]);

  const selectedChannel = projectState.channels.find(c => c.id === selectedChannelId) || projectState.channels[0];

  /**
   * Phase 54: resolved once here and passed to both the arranger and the export
   * modal, so clip bounds and the render window can never disagree about how
   * long the arrangement is.
   */
  const projectTimelineBars = getProjectTimelineBars(projectState);

  /**
   * Phase 1L: the punch window in absolute beats, for the playlist ruler
   * overlay. Derived from the same document the recorder arms from, so the
   * timeline shows exactly the range that will be captured. Null when punch
   * recording is off or the stored window is not valid under the active meter.
   */
  const punchRegionForRuler = (() => {
    const settings = resolvePunchRecording(projectState.meta);
    if (!settings.enabled) return null;
    return validatePunchRecording(settings, {
      meter: resolveProjectTimeSignature(projectState.meta),
      grouping: resolveSevenEightGrouping(projectState.meta),
      totalBars: projectTimelineBars,
    }).range;
  })();

  // Phase 8C (P1-11): missing audio is derived from the project itself (hydration
  // flags clips/samples), so it stays accurate across save, reload and recovery
  // without a second source of truth.
  // Phase 10H: one status per channel, from the same function the engine uses.
  const channelFreezeStatuses = useMemo(() => {
    const statuses: Record<string, ChannelFreezeStatus> = {};
    if (!projectState.channels.some(channel => channel.freeze)) return statuses;
    const source = channelFreezeSourceFromProject(projectState);
    for (const channel of projectState.channels) {
      if (channel.freeze) statuses[channel.id] = resolveChannelFreezeStatus(channel, source);
    }
    return statuses;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    projectState.channels, projectState.playlistClips, projectState.patterns, projectState.playlistTracks,
    projectState.meta.bpm, projectState.meta.swing, projectState.meta.timeSignature,
  ]);

  const missingAudioAssets = useMemo(
    () => collectMissingAudioAssets(projectState),
    [projectState]
  );
  const missingAudioSignature = getMissingAudioAssetsSignature(missingAudioAssets);
  const showMissingAudioBanner =
    missingAudioAssets.totalCount > 0 && missingAudioSignature !== dismissedMissingAudioSignature;

  const handleAuditionSample = (name: string, pitch = 60) => {
    setPreviewingAudio(name);
    if (selectedChannel) {
      audioEngine.playNote(selectedChannel, {
        id: `prev-${Date.now()}`,
        pitch,
        start: 0,
        duration: 0.8,
        velocity: 0.9
      }, undefined, undefined, undefined, 'preview');
    }
    setTimeout(() => setPreviewingAudio(null), 800);
  };

  if (isProjectHydrating) {
    return (
      <div className="bg-[var(--apex-bg)] text-[var(--apex-text)] h-screen w-screen flex items-center justify-center font-sans">
        <div className="text-xs font-bold tracking-[0.2em] text-[var(--apex-accent)]">LOADING PROJECT</div>
      </div>
    );
  }

  return (
    <div id="phantom-mobile-daw" data-theme={themeMode} className="bg-[var(--apex-bg)] text-[var(--apex-text)] h-screen w-screen flex flex-col font-sans select-none overflow-hidden">
      {/* 0. Application Menu (UI Milestone 1B).
          Rendered as a SIBLING ABOVE the transport on purpose: src/uiAudit.css
          positions the transport with `#fl-transport-bar > div:first-child >
          div:nth-child(4)`, so the transport must keep its current parent and
          child order. Nesting the menu inside the header would silently
          re-target those overrides and move the workspace. */}
      <ApplicationMenuBar commandState={menuCommandState} onRunCommand={handleMenuCommand} />

      {/* 1. Top Transport Header */}
      <TransportBar
        currentView={currentView}
        onSelectView={(v) => setCurrentView(v)}
        isPlaying={isPlaying}
        onTogglePlay={handleTogglePlay}
        onStop={handleStop}
        playMode={playMode}
        onTogglePlayMode={handleTogglePlayMode}
        isRecording={isRecording}
        onToggleRecord={handleToggleRecord}
        meta={projectState.meta}
        onUpdateMeta={handleUpdateMeta}
        currentStep={currentStep}
        currentBar={currentBar}
        metronome={metronome}
        onToggleMetronome={() => setMetronome(!metronome)}
        onOpenExport={() => setIsExportOpen(true)}
        onOpenProjectManager={() => setIsProjectManagerOpen(true)}
        onOpenCollab={() => setIsCollabOpen(true)}
        onOpenAnalytics={() => setIsAnalyticsOpen(true)}
        onOpenHotkeys={() => setIsHotkeysOpen(true)}
        onOpenProjectSettings={() => setIsProjectSettingsOpen(true)}
        onOpenMidi={() => setIsMidiModalOpen(true)}
        onOpenParametricEq={() => {
          setEqModalTrackId(0);
          setIsParametricEqOpen(true);
        }}
        onOpenGrossBeat={() => setIsGrossBeatOpen(true)}
        onOpenSlicer={() => setIsAudioSlicerOpen(true)}
        onOpenMasteringSuite={() => setIsMasteringSuiteOpen(true)}
        onOpenSampleManager={() => {
          setSampleChannelId(selectedChannelId);
          setIsSampleManagerOpen(true);
        }}
        onOpenVocalTuner={() => setIsVocalTunerOpen(true)}
        onOpenMidiLearn={() => setIsMidiLearnOpen(true)}
        onOpenMultiZoneSampler={() => setIsMultiZoneSamplerOpen(true)}
        onOpenWavetableSynth={() => setIsWavetableSynthOpen(true)}
        onOpenTakeComping={() => setIsTakeCompingOpen(true)}
        onOpenSidechain={() => setIsSidechainOpen(true)}
        onOpenAudioToMidi={() => setIsAudioToMidiOpen(true)}
        onOpenDesktopApp={() => setIsDesktopAppOpen(true)}
        onOpenWarpProcessor={() => setIsWarpProcessorOpen(true)}
        onOpenMasterMacros={() => setIsMasterMacrosOpen(true)}
        onOpenProjectZipBundle={() => setIsProjectZipOpen(true)}
        collaboratorCount={collaborators.length}
        isSidebarOpen={isSidebarOpen}
        onToggleSidebar={() => setIsSidebarOpen(!isSidebarOpen)}
        saveError={saveError}
        bpmInputRef={bpmInputRef}
      />

      <Vst3StatusBanner />
      {audioEditorNotice && <div role="status" className="p-2 text-xs bg-[var(--apex-panel)] text-[var(--apex-text)]">{audioEditorNotice} <button onClick={() => setAudioEditorNotice('')}>Dismiss</button></div>}
      {saveError && (
        <div
          id="save-failure-banner"
          role="alert"
          className="bg-[color-mix(in_srgb,var(--apex-danger)_12%,var(--apex-panel))] border-b border-[color-mix(in_srgb,var(--apex-danger)_55%,transparent)] px-3 sm:px-4 py-1.5 flex items-center justify-between text-xs text-[var(--apex-danger)] z-40 shrink-0 select-text"
        >
          <div className="flex items-center gap-2">
            <AlertTriangle className="w-4 h-4 text-[var(--apex-danger)] shrink-0" />
            <span>
              <strong>Project save failed:</strong> {saveError}. Recent changes could not be saved to local storage.
            </span>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <button
              id="save-retry-btn"
              onClick={() => void performSave(projectStateRef.current, { reconcileAudio: true })}
              className="px-2.5 py-0.5 bg-[var(--apex-danger)] hover:brightness-110 text-[var(--apex-state-recording-fg)] font-bold text-[11px] rounded transition cursor-pointer"
            >
              Retry Save
            </button>
            <button
              id="save-failure-dismiss-btn"
              onClick={() => setSaveError(null)}
              className="text-[var(--apex-danger)] hover:text-[var(--apex-text)] p-0.5 transition cursor-pointer"
              title="Dismiss warning"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>
      )}

      {showMissingAudioBanner && (
        <div
          id="missing-audio-banner"
          role="alert"
          data-audio-unavailable="true"
          title={missingAudioAssets.messages.join('\n')}
          className="bg-[color-mix(in_srgb,var(--apex-gold)_12%,var(--apex-panel))] border-b border-[color-mix(in_srgb,var(--apex-gold)_55%,transparent)] px-3 sm:px-4 py-1.5 flex items-center justify-between text-xs text-[var(--apex-text)] z-40 shrink-0 select-text"
        >
          <div className="flex items-center gap-2">
            <AlertTriangle className="w-4 h-4 text-[var(--apex-gold)] shrink-0" />
            <span>
              <strong>Missing audio:</strong> {describeMissingAudioAssets(missingAudioAssets)}
            </span>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            {missingAudioAssets.samples.length > 0 && (
              <button
                id="missing-audio-open-sample-loader-btn"
                onClick={() => {
                  setSampleChannelId(missingAudioAssets.samples[0].channelId);
                  setIsSampleManagerOpen(true);
                }}
                className="px-2.5 py-0.5 bg-[var(--apex-gold)] hover:brightness-110 text-[var(--apex-state-playing-fg)] font-bold text-[11px] rounded transition cursor-pointer"
              >
                Re-import Sample
              </button>
            )}
            <button
              id="missing-audio-dismiss-btn"
              onClick={() => {
                const nextState = { ...projectStateRef.current, dismissedMissingAudioSignature: missingAudioSignature, meta: { ...projectStateRef.current.meta, updated: Date.now() } };
                projectStateRef.current = nextState;
                setProjectState(nextState);
                setDismissedMissingAudioSignature(missingAudioSignature);
              }}
              className="text-[var(--apex-gold)] hover:text-[var(--apex-text)] p-0.5 transition cursor-pointer"
              title="Dismiss warning"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>
      )}

      {/* 2. Main Studio Work Area — UI-02: Resizable three-pane shell */}
      <main id="apex-workspace-main" data-density={density} className="flex-1 flex overflow-hidden relative">
        {/* Browser pane — collapses to 40px rail, restores last expanded width */}
        <div
          id="apex-browser-pane"
          data-collapsed={!isSidebarOpen}
          style={{ width: browserWidth, minWidth: browserWidth, maxWidth: browserWidth }}
          className="shrink-0 flex flex-col overflow-hidden bg-[var(--apex-panel)] border-r border-[var(--apex-border)]"
        >
          {isSidebarOpen && (
            <div className="min-w-0 grow flex flex-col overflow-hidden">
              <StudioBrowser
                search={browserSearch}
                onSearchChange={setBrowserSearch}
                expandedFolders={expandedFolders}
                onToggleFolder={(folderId) => setExpandedFolders(f => ({ ...f, [folderId]: !f[folderId] }))}
                previewingAudio={previewingAudio}
                onOpenProjectManager={() => setIsProjectManagerOpen(true)}
                onAddInstrument={(instrument) => handleAddChannel(instrument.type, instrument.name, instrument.color)}
                onAuditionSample={handleAuditionSample}
                onLoadPresetProject={(preset) => void handleLoadProjectState(preset.state, { source: 'studio-demo' })}
              />
            </div>
          )}
          {!isSidebarOpen && (
            <div className="h-full flex flex-col items-center py-3 gap-2">
              <button
                type="button"
                aria-label="Expand Studio Browser"
                title="Expand Studio Browser (Ctrl+B)"
                onClick={() => setIsSidebarOpen(true)}
                className="w-7 h-7 rounded-md bg-[var(--apex-panel-header)] border border-[var(--apex-border)] flex items-center justify-center text-[var(--apex-text-2)] hover:text-[var(--apex-text)] hover:border-[var(--apex-accent)] transition-colors"
              >
                <span aria-hidden="true" className="text-[11px]">≡</span>
              </button>
              <span className="text-[10px] tracking-[0.18em] text-[var(--apex-text-3)] [writing-mode:vertical-lr] rotate-180 select-none">BROWSER</span>
            </div>
          )}
        </div>

        {/* Browser gutter — 6px, pointer + keyboard resizable, no leak */}
        <div
          id="apex-browser-gutter"
          role="separator"
          aria-orientation="vertical"
          aria-label="Resize Studio Browser"
          aria-valuenow={browserExpandedWidth}
          aria-valuemin={WORKSPACE_LAYOUT_LIMITS.browser.min}
          aria-valuemax={WORKSPACE_LAYOUT_LIMITS.browser.max}
          tabIndex={isSidebarOpen ? 0 : -1}
          onPointerDown={handleBrowserGutterPointerDown}
          onKeyDown={event => handleGutterKeyDown('browser', event)}
          className={`w-[6px] shrink-0 flex items-center justify-center cursor-col-resize select-none transition-colors ${isSidebarOpen ? 'bg-[var(--apex-canvas)] hover:bg-[var(--apex-surface-3)] focus-visible:bg-[var(--apex-accent)] focus-visible:outline-none' : 'bg-[var(--apex-canvas)] opacity-60 pointer-events-none'}`}
          style={{ touchAction: 'none' }}
        >
          <span aria-hidden="true" className="w-px h-8 bg-[var(--apex-border)] pointer-events-none" />
        </div>

        <section className="flex-1 flex flex-col bg-[var(--apex-canvas)] overflow-hidden min-w-[320px]">
          {currentView === 'channel_rack' && (
            <ChannelRack
              channels={projectState.channels}
              patterns={projectState.patterns}
              selectedPatternId={projectState.selectedPatternId}
              onSelectPattern={handleSelectPattern}
              onAddPattern={handleAddPattern}
              onClonePattern={handleClonePattern}
              onUpdatePatternLength={handleUpdatePatternLength}
              selectedChannelId={selectedChannelId}
              onSelectChannel={(id) => setSelectedChannelId(id)}
              onUpdateChannel={handleUpdateChannel}
              onAddChannel={handleAddChannel}
              onDeleteChannel={handleDeleteChannel}
              onOpenPianoRoll={(id) => { setSelectedChannelId(id); setCurrentView('piano_roll'); }}
              onOpenInstrument={(id) => { setSelectedChannelId(id); setCurrentView('instruments'); }}
              onOpenArp={(id) => { setArpChannelId(id); setIsArpeggiatorOpen(true); }}
              onOpenSampleManager={(id) => { setSampleChannelId(id); setIsSampleManagerOpen(true); }}
              currentStep={currentStep}
              isPlaying={isPlaying}
              swing={projectState.meta.swing}
              onUpdateSwing={(swing) => handleUpdateMeta({ swing })}
              onInteractionStart={handleContinuousInteractionStart}
              onInteractionEnd={handleContinuousInteractionEnd}
              freezeStatuses={channelFreezeStatuses}
              freezeBusyChannelId={freezeBusyChannelId}
              freezeMessage={freezeMessage}
              onDismissFreezeMessage={() => setFreezeMessage(null)}
              onFreezeChannel={handleFreezeChannel}
              onUnfreezeChannel={handleUnfreezeChannel}
              playMode={playMode}
            />
          )}

          {currentView === 'piano_roll' && selectedChannel && (
            <PianoRoll
              channel={selectedChannel}
              allChannels={projectState.channels}
              onSelectChannel={(id) => setSelectedChannelId(id)}
              onUpdateChannel={handleUpdateChannel}
              onInteractionStart={handleContinuousInteractionStart}
              onInteractionEnd={handleContinuousInteractionEnd}
              currentStep={currentStep}
              isPlaying={isPlaying}
              patternLengthSteps={selectedPatternLengthSteps}
              bpm={projectState.meta.bpm}
              midiRecordingActive={isMidiRecording}
              midiRecordingTargetLabel={midiRecordingTargetLabel ?? `${selectedChannel.name} · ${getSelectedPattern(projectState)?.name ?? 'Pattern'}`}
              midiRecordedNoteCount={midiRecordedNoteCount}
              onToggleMidiRecording={handleToggleMidiRecording}
              virtualMidiInput={virtualMidiInputRef.current ?? undefined}
              onCreateChannelFromMidiImport={handleCreateChannelFromMidiImport}
              timeSignature={projectState.meta.timeSignature}
              sevenEightGrouping={projectState.meta.sevenEightGrouping}
            />
          )}

          {currentView === 'playlist' && (
            <PlaylistArranger
              totalBars={projectTimelineBars}
              onUpdateTotalBars={handleUpdateTotalBars}
              punchRegion={punchRegionForRuler}
              tracks={projectState.playlistTracks}
              clips={projectState.playlistClips}
              patterns={projectState.patterns}
              selectedPatternId={projectState.selectedPatternId}
              onSelectPattern={handleSelectPattern}
              channels={projectState.channels}
              mixerTracks={projectState.mixerTracks}
              markers={projectState.markers || []}
              onUpdateTracks={handleUpdateTracks}
              onUpdateClips={handleUpdateClips}
              onAddTrack={handleAddPlaylistTrack}
              onUpdateMarkers={handleUpdateMarkers}
              onPlaylistInteractionStart={handlePlaylistInteractionStart}
              onPlaylistInteractionEnd={handlePlaylistInteractionEnd}
              canUndo={projectHistoryVersion >= 0 && projectHistoryRef.current.canUndo}
              canRedo={projectHistoryVersion >= 0 && projectHistoryRef.current.canRedo}
              onUndo={handleUndo}
              onRedo={handleRedo}
              onSelectedClipIdChange={setSelectedPlaylistClipId}
              onOpenAudioEditor={id => { if (audioEngine.isOfflineRenderLeaseHeld()) return; audioEngine.pause(); setAudioEditorClipId(id); }}
              automationModeForTarget={target => resolveAutomationMode(projectState.automationModes, target)}
              onUpdateAutomationMode={handleUpdateAutomationMode}
              automationRecordingStatus={automationRecordingStatus}
              automationRecordingLabel={automationRecordingStatus?.targetKey
                ? automationTargetLabel(projectState.playlistClips, automationRecordingStatus.targetKey)
                : null}
              onSeekToBar={(bar) => {
                // A take never spans a position jump: finalize at the old
                // position before the playhead moves, so held gates end here
                // and events at the new position cannot join the closed take.
                // (Scrubbing fires this per bar; only the first call finds a
                // take to finalize.)
                finalizeMidiRecordingRef.current?.();
                // Phase 12: a pass never spans a position jump. Close it at the
                // pre-seek position; playback arms a fresh pass at the new one.
                automationRecordingRef.current?.finish('seek');
                syncAutomationRecordingStatusRef.current();
                // Real transport seek: works stopped, paused and playing. While
                // playing it cancels audio scheduled for the old position and
                // restarts any playlist audio clip the new position lands in.
                const targetBar = Math.max(1, Math.floor(Number(bar) || 1));
                // Phase 1F: a bar seek converts through the resolved project
                // meter — bar 2 of a 3/4 project starts 12 steps (1.5 s @ 120
                // BPM) after the origin, not 16.
                const secondsPerBar = beatsToSeconds(barsToBeats(1, resolveProjectTimeSignature(projectState.meta)), projectState.meta.bpm);
                audioEngine.seek((targetBar - 1) * secondsPerBar);
                setCurrentBar(targetBar);
              }}
              currentBar={currentBar}
              isPlaying={isPlaying}
              bpm={projectState.meta.bpm}
              timeSignature={projectState.meta.timeSignature}
              sevenEightGrouping={projectState.meta.sevenEightGrouping}
            />
          )}

          {currentView === 'mixer' && (
            <Mixer
              tracks={projectState.mixerTracks}
              selectedTrackId={selectedTrackId}
              onSelectTrack={(id) => setSelectedTrackId(id)}
              onUpdateTrack={handleUpdateMixerTrack}
              onAddFxSlot={handleAddFxSlot}
              onAddVst3FxSlot={handleAddVst3FxSlot}
              onMoveFxSlot={handleMoveFxSlot}
              onEditVst3Effect={handleEditVst3Effect}
              onOpenVst3Editor={handleOpenVst3Editor}
              onDeleteFxSlot={handleDeleteFxSlot}
              onUpdateFxSlot={handleUpdateFxSlot}
              isPlaying={isPlaying}
              onOpenParametricEq={(track) => { setEqModalTrackId(track.id); setIsParametricEqOpen(true); }}
              onInteractionStart={handleContinuousInteractionStart}
              onInteractionEnd={handleContinuousInteractionEnd}
              onCreateAuxReturn={handleCreateAuxReturnTrack}
            />
          )}

          {vst3EditorRecovery && !vst3EditorView && (
            <div role="alert" className="mx-3 mt-2 rounded border border-[var(--apex-border)] bg-[var(--apex-panel)] px-3 py-2 text-[10px] text-[var(--apex-text)]">
              <p>
                A native VST3 editor captured changes that were never applied to this project
                (track {vst3EditorRecovery.trackId}, slot {vst3EditorRecovery.slotId}
                {vst3EditorRecovery.error ? `: ${vst3EditorRecovery.error}` : ''}).
              </p>
              <div className="mt-1 flex gap-1">
                <button className="rounded border border-[var(--apex-border)] px-2 py-0.5" onClick={handleRestoreVst3EditorRecovery}>Restore captured state</button>
                <button className="rounded border border-[var(--apex-border)] px-2 py-0.5" onClick={handleDiscardVst3EditorRecovery}>Discard</button>
              </div>
            </div>
          )}

          {vst3EditorView && (
            <Vst3EditorWindowPanel
              view={vst3EditorView}
              busy={isVst3EditorBusy}
              onClose={() => void handleCloseVst3Editor()}
              onDismiss={handleDismissVst3Editor}
            />
          )}

          {currentView === 'instruments' && selectedChannel && (
            <InstrumentRack
              channel={selectedChannel}
              allChannels={projectState.channels}
              onSelectChannel={(id) => { selectedChannelIdRef.current = id; setSelectedChannelId(id); }}
              onUpdateChannel={handleUpdateChannel}
              onEditVst3Parameters={handleEditVst3Parameters}
              sampleLibrary={projectState.sampleLibrary || []}
            />
          )}

          {currentView === 'sampler' && (
            <div className="flex flex-col h-full overflow-y-auto p-4 bg-[var(--apex-canvas)] text-[var(--apex-text-2)] items-center gap-4">
              <div className="w-full max-w-4xl flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h2 className="text-lg font-bold text-[var(--apex-text)]">APEX SAMPLE WORKSTATION</h2>
                  <p className="text-[10px] text-[var(--apex-text-3)]">Import, inspect, slice and map real audio into the drum sampler.</p>
                </div>
                <div className="flex gap-2">
                  <button onClick={() => setIsAudioRecorderOpen(true)} className="px-3 py-2 bg-[var(--apex-accent)] text-[var(--apex-state-playing-fg)] font-bold text-xs rounded">RECORD</button>
                  <button onClick={() => { setSampleChannelId(selectedChannelId); setIsSampleManagerOpen(true); }} className="px-3 py-2 bg-[var(--apex-success)] text-[var(--apex-state-playing-fg)] font-bold text-xs rounded">SAMPLE LIBRARY</button>
                  <button onClick={() => setCurrentView('instruments')} className="px-3 py-2 bg-[var(--apex-surface-2)] text-[var(--apex-text)] font-bold text-xs rounded border border-[var(--apex-border)]">INSTRUMENTS</button>
                </div>
              </div>
              {selectedChannel && (
                <>
                  <SampleLibraryPanel
                    samples={projectState.sampleLibrary || []}
                    packs={projectState.samplePacks || []}
                    selectedChannel={selectedChannel}
                    onUpdateSample={(sample) => mutateProjectState(
                      current => ({
                        ...current,
                        sampleLibrary: (current.sampleLibrary || []).map(item => item.id === sample.id ? sample : item)
                      }),
                      'Update sample library metadata'
                    )}
                    onUpdatePacks={(samplePacks) => mutateProjectState(
                      current => ({ ...current, samplePacks }),
                      'Update sample packs'
                    )}
                    onUpdateChannel={handleUpdateChannel}
                  />
                  <SampleSlicerPanel channel={selectedChannel} sampleLibrary={projectState.sampleLibrary || []} onUpdateChannel={handleUpdateChannel} />
                </>
              )}
            </div>
          )}
        </section>

        {/* Inspector gutter — 6px, keyboard + pointer */}
        <div
          id="apex-inspector-gutter"
          role="separator"
          aria-orientation="vertical"
          aria-label="Resize Inspector"
          aria-valuenow={inspectorExpandedWidth}
          aria-valuemin={WORKSPACE_LAYOUT_LIMITS.inspector.min}
          aria-valuemax={WORKSPACE_LAYOUT_LIMITS.inspector.max}
          tabIndex={isInspectorOpen ? 0 : -1}
          onPointerDown={handleInspectorGutterPointerDown}
          onKeyDown={event => handleGutterKeyDown('inspector', event)}
          className={`w-[6px] shrink-0 flex items-center justify-center cursor-col-resize select-none transition-colors ${isInspectorOpen ? 'bg-[var(--apex-canvas)] hover:bg-[var(--apex-surface-3)] focus-visible:bg-[var(--apex-accent)] focus-visible:outline-none' : 'bg-[var(--apex-canvas)] opacity-60 pointer-events-none'}`}
          style={{ touchAction: 'none' }}
        >
          <span aria-hidden="true" className="w-px h-8 bg-[var(--apex-border)] pointer-events-none" />
        </div>

        {/* Inspector pane — honest empty state when no context */}
        <div
          id="apex-inspector-pane"
          data-collapsed={!isInspectorOpen}
          style={{ width: inspectorWidth, minWidth: inspectorWidth, maxWidth: inspectorWidth }}
          className="shrink-0 flex flex-col overflow-hidden bg-[var(--apex-panel)] border-l border-[var(--apex-border)]"
        >
          {isInspectorOpen ? (
            <div className="h-full flex flex-col">
              <header className="h-10 shrink-0 flex items-center justify-between px-3 border-b border-[var(--apex-border)] bg-[var(--apex-panel-header)]">
                <span className="text-[11px] font-bold tracking-[0.12em] text-[var(--apex-text)]">INSPECTOR</span>
                <div className="flex items-center gap-1">
                  <button type="button" onClick={() => setIsAppearanceSettingsOpen(true)} aria-label="Open Settings" title="Settings" className="rounded px-1.5 py-1 text-[10px] text-[var(--apex-text-2)] hover:text-[var(--apex-text)]">SETTINGS</button>
                  <button
                  type="button"
                  aria-label="Collapse Inspector"
                  title="Collapse Inspector"
                  onClick={() => setIsInspectorOpen(false)}
                  className="w-6 h-6 rounded flex items-center justify-center text-[var(--apex-text-3)] hover:text-[var(--apex-text)] hover:bg-[var(--apex-state-hover)] transition-colors"
                >
                  <span aria-hidden="true">›</span>
                </button>
                </div>
              </header>
              <div className="flex-1 overflow-y-auto custom-scrollbar p-3 flex flex-col gap-3">
                {selectedChannel ? (
                  <div className="rounded-lg border border-[var(--apex-border)] bg-[var(--apex-surface-2)] p-3">
                    <div className="text-[10px] tracking-[0.14em] text-[var(--apex-text-3)] mb-1">SELECTED CHANNEL</div>
                    <div className="text-sm font-semibold text-[var(--apex-text)] truncate">{selectedChannel.name}</div>
                    <div className="text-xs text-[var(--apex-text-2)]">{selectedChannel.instrumentType} • {selectedChannel.mute ? 'Muted' : 'Audible'} {selectedChannel.solo ? '• Solo' : ''}</div>
                  </div>
                ) : (
                  <div className="rounded-lg border border-dashed border-[var(--apex-border)] p-4 text-center">
                    <div className="text-sm font-semibold text-[var(--apex-text-2)]">No channel</div>
                    <div className="text-xs text-[var(--apex-text-3)] mt-1">Select a channel in the Rack</div>
                  </div>
                )}
                {projectState.playlistClips.find(c => c.id === (typeof selectedPlaylistClipId === 'string' ? selectedPlaylistClipId : null)) ? (
                  <div className="rounded-lg border border-[var(--apex-border)] bg-[var(--apex-surface-2)] p-3">
                    <div className="text-[10px] tracking-[0.14em] text-[var(--apex-text-3)] mb-1">SELECTED CLIP</div>
                    <div className="text-sm font-semibold text-[var(--apex-text)] truncate">{projectState.playlistClips.find(c => c.id === selectedPlaylistClipId)!.name || projectState.playlistClips.find(c => c.id === selectedPlaylistClipId)!.id}</div>
                    <div className="text-xs text-[var(--apex-text-2)]">Bar {(projectState.playlistClips.find(c => c.id === selectedPlaylistClipId) as any).startBar ?? '?'}</div>
                  </div>
                ) : (
                  <div className="rounded-lg border border-dashed border-[var(--apex-border)] p-4 text-center">
                    <div className="w-8 h-8 mx-auto mb-2 rounded-full bg-[var(--apex-surface-3)] flex items-center justify-center text-[var(--apex-text-3)]">◯</div>
                    <div className="text-xs font-semibold text-[var(--apex-text-2)]">No selection</div>
                    <div className="text-[11px] text-[var(--apex-text-3)] mt-1">Select a clip, note or channel to inspect its properties.</div>
                  </div>
                )}
                <div className="rounded-lg border border-[var(--apex-border)] bg-[var(--apex-surface-2)] p-3">
                  <div className="text-[10px] tracking-[0.14em] text-[var(--apex-text-3)] mb-2">WORKSPACE</div>
                  <div className="flex items-center justify-between text-xs"><span className="text-[var(--apex-text-2)]">Density</span><span className="font-mono text-[var(--apex-text)]">{density === 'compact' ? '48px Compact' : '64px Comfortable'}</span></div>
                  <div className="mt-2 flex gap-1">
                    <button type="button" role="radio" aria-checked={density === 'compact'} onClick={() => setDensity('compact')} className={`flex-1 h-7 rounded text-xs font-semibold border ${density === 'compact' ? 'bg-[var(--apex-accent)] text-[var(--apex-state-playing-fg)] border-[var(--apex-accent)]' : 'bg-[var(--apex-surface-3)] text-[var(--apex-text-2)] border-[var(--apex-border)] hover:border-[var(--apex-accent)]'}`}>Compact</button>
                    <button type="button" role="radio" aria-checked={density === 'comfy'} onClick={() => setDensity('comfy')} className={`flex-1 h-7 rounded text-xs font-semibold border ${density === 'comfy' ? 'bg-[var(--apex-accent)] text-[var(--apex-state-playing-fg)] border-[var(--apex-accent)]' : 'bg-[var(--apex-surface-3)] text-[var(--apex-text-2)] border-[var(--apex-border)] hover:border-[var(--apex-accent)]'}`}>Comfortable</button>
                  </div>
                </div>
              </div>
            </div>
          ) : (
            <div className="h-full flex flex-col items-center py-3 gap-2">
              <button
                type="button"
                aria-label="Expand Inspector"
                title="Expand Inspector"
                onClick={() => setIsInspectorOpen(true)}
                className="w-7 h-7 rounded-md bg-[var(--apex-panel-header)] border border-[var(--apex-border)] flex items-center justify-center text-[var(--apex-text-2)] hover:text-[var(--apex-text)] hover:border-[var(--apex-accent)] transition-colors"
              >
                <span aria-hidden="true" className="text-[11px]">≡</span>
              </button>
              <span className="text-[10px] tracking-[0.18em] text-[var(--apex-text-3)] [writing-mode:vertical-lr] rotate-180 select-none">INSPECTOR</span>
              <button type="button" onClick={() => setIsAppearanceSettingsOpen(true)} aria-label="Open Settings" className="mt-3 rounded-md px-1 py-2 text-[10px] text-[var(--apex-text-2)] hover:text-[var(--apex-text)] [writing-mode:vertical-lr]">SETTINGS</button>
            </div>
          )}
        </div>
        {isResizing && (
          <div
            aria-hidden="true"
            className="absolute inset-0 z-30 cursor-col-resize select-none"
            style={{ touchAction: 'none' }}
          />
        )}
      </main>

      <StatusBar
        meta={projectState.meta}
        currentView={currentView}
        saveError={saveError}
        channelCount={projectState.channels.length}
        clipCount={projectState.playlistClips.length}
      />

      <ExportModal isOpen={isExportOpen} onClose={() => setIsExportOpen(false)} channels={projectState.channels} clips={projectState.playlistClips} mixerTracks={projectState.mixerTracks} meta={projectState.meta} patternLengthSteps={selectedPatternLengthSteps} playlistTracks={projectState.playlistTracks} includeMixerFx={DEFAULT_INCLUDE_MIXER_FX} totalBars={projectTimelineBars} patterns={projectState.patterns} />
      {/* The single manifest importer, shared by File → Open Project Manifest and the Project Hub. */}
      <input
        id="project-manifest-input"
        type="file"
        ref={manifestInputRef}
        onChange={handleManifestImport}
        accept=".json,.flmp"
        className="hidden"
      />
      <ProjectManagerModal isOpen={isProjectManagerOpen} onClose={() => setIsProjectManagerOpen(false)} currentState={projectState} onLoadProject={async (state, options) => (await handleLoadProjectState(state, options)) !== false} onUpdateMeta={handleUpdateMeta} onRequestManifestImport={() => manifestInputRef.current?.click()} />
      <CollaborationModal
        isOpen={isCollabOpen}
        onClose={() => setIsCollabOpen(false)}
        comments={comments}
        collaborators={collaborators}
        onAddComment={(text, bar) => {
          mutateProjectState(
            state => addCollabCommentInProjectState(state, createLocalCollabComment(text, bar, Date.now())),
            'Add studio note'
          );
        }}
        onToggleResolveComment={(id) => {
          mutateProjectState(
            state => toggleCollabCommentResolvedInProjectState(state, id),
            'Resolve studio note'
          );
        }}
      />
      <AnalyticsModal isOpen={isAnalyticsOpen} onClose={() => setIsAnalyticsOpen(false)} meta={projectState.meta} channels={projectState.channels} patterns={projectState.patterns} clips={projectState.playlistClips} saveError={saveError} />
      <HotkeysModal isOpen={isHotkeysOpen} onClose={() => setIsHotkeysOpen(false)} />
      <ProjectSettingsModal
        isOpen={isProjectSettingsOpen}
        timeSignature={projectState.meta.timeSignature}
        sevenEightGrouping={projectState.meta.sevenEightGrouping}
        countInBars={projectState.meta.countInBars}
        onSelectTimeSignature={handleSetTimeSignature}
        onSelectSevenEightGrouping={handleSetSevenEightGrouping}
        onSelectCountInBars={handleSetRecordingCountInBars}
        onClose={() => setIsProjectSettingsOpen(false)}
      />
      <MidiControllerModal isOpen={isMidiModalOpen} onClose={() => setIsMidiModalOpen(false)} channels={projectState.channels} mixerTracks={projectState.mixerTracks} midiMappings={projectState.midiMappings || []} onUpdateMidiMappings={(mappings) => mutateProjectState(curr => updateMidiMappingsInProjectState(curr, mappings), 'Update MIDI mappings')} activeChannel={selectedChannel} onUpdateChannel={handleUpdateChannel} />
      <ParametricEqModal isOpen={isParametricEqOpen} onClose={() => setIsParametricEqOpen(false)} mixerTrack={projectState.mixerTracks.find(t => t.id === eqModalTrackId) || projectState.mixerTracks[0]} onUpdateTrack={(track) => handleUpdateMixerTrack(track.id, track)} />
      <MasteringSuiteModal isOpen={isMasteringSuiteOpen} onClose={() => setIsMasteringSuiteOpen(false)} masteringState={projectState.masteringSuiteState ?? DEFAULT_MASTERING_SUITE_STATE} onUpdateMasteringState={(st) => mutateProjectState(curr => ({ ...curr, masteringSuiteState: st }), "Update mastering settings")} isPlaying={isPlaying} />
      <GrossBeatModal
        isOpen={isGrossBeatOpen}
        onClose={() => setIsGrossBeatOpen(false)}
        currentStep={currentStep}
        isPlaying={isPlaying}
        grossBeatState={projectState.grossBeatState ?? DEFAULT_GROSS_BEAT_STATE}
        onUpdateGrossBeat={(patch) => mutateProjectState(curr => updateGrossBeatInProjectState(curr, patch), 'Update Gross Beat gate')}
      />
      <AudioSlicerModal isOpen={isAudioSlicerOpen} onClose={() => setIsAudioSlicerOpen(false)} channels={projectState.channels} onUpdateChannel={(chId, updates) => handleUpdateChannel(chId, updates)} />
      {(() => {
        const targetArpChannel = projectState.channels.find(c => c.id === arpChannelId) || projectState.channels[0];
        return targetArpChannel ? <ArpeggiatorModal isOpen={isArpeggiatorOpen} onClose={() => setIsArpeggiatorOpen(false)} channel={targetArpChannel} onUpdateChannel={(updatedCh) => handleUpdateChannel(updatedCh.id, updatedCh)} bpm={projectState.meta.bpm} projectGeneration={recordingProjectGenerationRef.current} /> : null;
      })()}
      <SampleManagerModal isOpen={isSampleManagerOpen} onClose={() => setIsSampleManagerOpen(false)} projectGeneration={recordingProjectGenerationRef.current} channels={projectState.channels} sampleLibrary={projectState.sampleLibrary || []} selectedChannel={projectState.channels.find(c => c.id === sampleChannelId) || projectState.channels[0]} onSampleImported={(sample) => { mutateProjectState(current => ({ ...current, sampleLibrary: [...(current.sampleLibrary || []).filter(existing => existing.id !== sample.id), sample] }), 'Import sample into library'); }} onAssignSampleToChannel={(chId, sampleData) => { handleUpdateChannel(chId, { customSample: sampleData }); }} onCreateChannelFromSample={(sampleData) => { const channel = { id: `ch-sample-${Date.now()}`, name: sampleData.name || 'Sample Pad', instrumentType: 'sampler' as const, volume: 0.85, pan: 0, pitch: 0, mute: false, solo: false, color: '#00ff88', steps: Array(16).fill(false), notes: [], synthParams: { ...DEFAULT_PROJECT.channels[0].synthParams }, customSample: sampleData } satisfies Omit<Channel, 'mixerTrackId'>; mutateProjectState(current => appendChannelWithAllocatedMixerTrackId(current, channel), 'Create channel from sample'); setSelectedChannelId(channel.id); }} />
      <AudioRecorderModal
        isOpen={isAudioRecorderOpen}
        projectGeneration={recordingProjectGenerationRef.current}
        getCurrentProjectGeneration={() => recordingProjectGenerationRef.current}
        countInBars={projectState.meta.countInBars}
        onUpdateCountInBars={handleSetRecordingCountInBars}
        punchRecording={projectState.meta.punchRecording}
        onUpdatePunchRecording={handleSetPunchRecording}
        timeSignature={projectState.meta.timeSignature}
        sevenEightGrouping={projectState.meta.sevenEightGrouping}
        totalBars={projectState.totalBars}
        bpm={projectState.meta.bpm}
        currentBar={currentBar}
        currentStep={currentStep}
        onRegisterProjectReplacementHandler={handler => { cancelRecordingForReplacementRef.current = handler; }}
        onClose={() => { setIsAudioRecorderOpen(false); setIsRecording(false); }}
        onSaveRecording={handleSaveRecordingToPlaylist}
      />
      <VocalTunerModal isOpen={isVocalTunerOpen} onClose={() => setIsVocalTunerOpen(false)} vocalTunerSettings={projectState.vocalTuner || { enabled: true, rootKey: 0, scale: 'minor', retuneSpeedMs: 15, formantShift: 0, vibratoDepth: 0.2, humanize: 0.3 }} onUpdateVocalTuner={(settings) => mutateProjectState(curr => updateVocalTunerInProjectState(curr, settings), 'Update vocal tuner')} channels={projectState.channels} clips={projectState.playlistClips} selectedClipId={selectedPlaylistClipId} onUpdateClip={(updatedClip) => { const nextState = { ...projectStateRef.current, playlistClips: projectStateRef.current.playlistClips.map(c => c.id === updatedClip.id ? updatedClip : c) }; updatePlaylistProjectState(nextState); commitPlaylistHistory(nextState, 'Correct vocal pitch'); }} />
      <MidiLearnModal isOpen={isMidiLearnOpen} onClose={() => setIsMidiLearnOpen(false)} midiMappings={projectState.midiMappings || []} onUpdateMidiMappings={(mappings) => mutateProjectState(curr => updateMidiMappingsInProjectState(curr, mappings), 'Update MIDI mappings')} channels={projectState.channels} mixerTracks={projectState.mixerTracks} connectedDevices={projectState.connectedMidiDevices || []} isMidiLearnActive={isMidiLearnActive} onToggleMidiLearn={(active) => setIsMidiLearnActive(active)} />
      <MultiZoneSamplerModal isOpen={isMultiZoneSamplerOpen} onClose={() => setIsMultiZoneSamplerOpen(false)} channels={projectState.channels} selectedChannelId={selectedChannelId} sampleLibrary={projectState.sampleLibrary || []} onUpdateChannel={handleUpdateChannel} />
      <WavetableSynthModal
        isOpen={isWavetableSynthOpen}
        onClose={() => setIsWavetableSynthOpen(false)}
        channels={projectState.channels}
        onUpdateChannel={handleUpdateChannel}
        selectedChannelId={selectedChannelId}
      />
      <TakeCompingModal
        isOpen={isTakeCompingOpen}
        onClose={() => setIsTakeCompingOpen(false)}
        playlistClips={projectState.playlistClips}
        onSelectActiveTake={(groupId, takeIndex) => {
          const updatedClips = selectActiveTake(projectStateRef.current.playlistClips, groupId, takeIndex);
          const nextState = { ...projectStateRef.current, playlistClips: updatedClips };
          updatePlaylistProjectState(nextState);
          commitPlaylistHistory(nextState, 'Select active take');
        }}
        // Phase 10A: auditioning publishes the comp into project state without a
        // history entry, so the shared engine plays exactly what the editor
        // shows (and the offline export would render), never a private preview.
        onAuditionCompRegions={(groupId, regions) => {
          const nextState = {
            ...projectStateRef.current,
            playlistClips: applyCompRegionsToClips(projectStateRef.current.playlistClips, groupId, regions),
          };
          updatePlaylistProjectState(nextState);
        }}
        onCommitCompRegions={(groupId, regions) => {
          const updatedClips = applyCompRegionsToClips(projectStateRef.current.playlistClips, groupId, regions);
          const nextState = { ...projectStateRef.current, playlistClips: updatedClips };
          updatePlaylistProjectState(nextState);
          commitPlaylistHistory(nextState, regions === null ? 'Revert take comp' : 'Edit take comp');
        }}
      />
      <SidechainRoutingModal isOpen={isSidechainOpen} onClose={() => setIsSidechainOpen(false)} mixerTracks={projectState.mixerTracks} onUpdateMixerTracks={(tracks) => mutateProjectState(curr => ({ ...curr, mixerTracks: tracks }), 'Update mixer routing')} />
      <AudioToMidiModal
        isOpen={isAudioToMidiOpen}
        onClose={() => setIsAudioToMidiOpen(false)}
        project={projectState}
        clips={projectState.playlistClips}
        selectedClipId={selectedPlaylistClipId}
        onCommitNotes={handleCommitAudioToMidi}
        onRevealInPianoRoll={(patternId, targetChannelId) => {
          handleSelectPattern(patternId);
          setSelectedChannelId(targetChannelId);
          setCurrentView('piano_roll');
        }}
      />
      <DesktopAppModal isOpen={isDesktopAppOpen} onClose={() => setIsDesktopAppOpen(false)} />
      {audioEditorClipId && projectState.playlistClips.find(clip => clip.id === audioEditorClipId) && <WaveformEditorModal
        key={`${recordingProjectGenerationRef.current}:${audioEditorClipId}`}
        clip={projectState.playlistClips.find(clip => clip.id === audioEditorClipId)!}
        bpm={projectState.meta.bpm} timeSignature={projectState.meta.timeSignature}
        onClose={() => setAudioEditorClipId(null)}
        onCommit={async (session, buffer, signal) => {
          await commitWaveformSession(session, buffer, audioEngine, {
            signal, isCurrent: () => isWaveformSessionCurrent(session, projectStateRef.current),
            publish: clip => {
              continuousBatcherRef.current.flush();
              const current = projectStateRef.current;
              const next = publishWaveformClip(current, session, clip);
              // Allocate/validate history before any project publication, so a
              // rejected snapshot cannot leave a dangling new asset reference.
              const history = projectHistoryRef.current.commit(next, 'Edit waveform audio');
              synchronizeBeforeRuntimePublication(current, next, synchronizeRuntimeState, published => {
                projectHistoryRef.current = history;
                projectStateRef.current = published;
                setProjectState(published);
                setProjectHistoryVersion(version => version + 1);
              }, restoreRuntimeState);
            },
          });
          setAudioEditorNotice(`Waveform edit committed to "${session.clip.name}" as a new durable asset. Project Undo restores the original; Redo restores the edited PCM.`);
          setAudioEditorClipId(null);
        }} />}
      <WarpAudioProcessorModal isOpen={isWarpProcessorOpen} onClose={() => setIsWarpProcessorOpen(false)} clips={projectState.playlistClips} selectedClipId={selectedPlaylistClipId} projectBpm={projectState.meta.bpm} timeSignature={projectState.meta.timeSignature} onUpdateClip={(updatedClip) => { const nextState = { ...projectStateRef.current, playlistClips: projectStateRef.current.playlistClips.map(c => c.id === updatedClip.id ? updatedClip : c) }; updatePlaylistProjectState(nextState); commitPlaylistHistory(nextState, 'Warp audio clip'); }} />
      <MasterMacroRackModal isOpen={isMasterMacrosOpen} onClose={() => setIsMasterMacrosOpen(false)} mixerTracks={projectState.mixerTracks} channels={projectState.channels} macroKnobs={projectState.macroKnobs} onUpdateMacros={(macros) => mutateProjectState(curr => updateMacroRackInProjectState(curr, macros), 'Update macro controls', { isContinuous: true })} />
      <ProjectBundleZipModal isOpen={isProjectZipOpen} onClose={() => setIsProjectZipOpen(false)} projectState={projectState} onLoadProjectState={handleLoadProjectState} />
      <ProjectReplaceConfirmModal
        plan={pendingReplacement?.plan ?? null}
        isWorking={pendingReplacement?.isWorking ?? false}
        backupError={pendingReplacement?.backupError ?? null}
        error={pendingReplacement?.error ?? null}
        onConfirm={() => void confirmPendingReplacement()}
        onCancel={() => settlePendingReplacement(false)}
      />
      <AppearanceSettingsModal isOpen={isAppearanceSettingsOpen} mode={themeMode} onChange={setThemeMode} onClose={() => setIsAppearanceSettingsOpen(false)} />
      <AudioSettingsModal isOpen={isAudioSettingsOpen} onClose={() => setIsAudioSettingsOpen(false)} />
      <OrientationLockModal />
    </div>
  );
}

/**
 * Phase 12 — human label for the lane a pass is recording. The badge names the
 * target the user recognises (the lane's own label), falling back to the target
 * address so a hand-edited document still shows something meaningful.
 */
function automationTargetLabel(clips: readonly import('./types/daw').PlaylistClip[], targetKey: string): string | null {
  const clip = clips.find(candidate =>
    candidate.type === 'automation' && candidate.automationTarget &&
    automationTargetKeyOf(candidate.automationTarget) === targetKey);
  const target = clip?.automationTarget;
  if (!target) return null;
  return target.label ?? clip?.name ?? targetKey;
}

export default App;
