import React, { useState, useEffect, useMemo, useRef } from 'react';
import { ModalFrame } from './ModalFrame';
import {
  X,
  Sparkles,
  Waves,
  Play,
  RotateCcw,
  Layers,
  Radio,
  Zap,
  Activity,
} from 'lucide-react';
import { Channel, WavetableParameters, WavetableWarpMode } from '../types/daw';
import { audioEngine } from '../audio/audioEngine';
import { readWavetablePalette, waveFrameStroke } from './wavetableTheme';
import { WAVETABLE_PRESETS, type WavetablePreset } from '../audio/wavetablePresets';
import {
  DEFAULT_WAVETABLE_PARAMETERS,
  WAVETABLE_FRAME_COUNT,
  WAVETABLE_FRAME_LABELS,
  WAVETABLE_HARMONIC_LIMIT,
  WAVETABLE_MAX_UNISON_DETUNE_CENTS,
  WAVETABLE_MAX_UNISON_VOICES,
  WAVETABLE_WARP_LABELS,
  WAVETABLE_WARP_MODES,
  buildWavetableSamples,
  normalizeWavetableParameters,
  resolveWavetableParameters,
  wavetableFramePosition,
} from '../audio/wavetableTables';

interface WavetableSynthModalProps {
  isOpen: boolean;
  onClose: () => void;
  channels: Channel[];
  onUpdateChannel: (channelId: string, updates: Partial<Channel>) => void;
  /** Channel Rack selection, used as the initial target when the modal opens. */
  selectedChannelId?: string;
}

/** Waterfall frames drawn on the canvas. */
const WATERFALL_FRAMES = 12;
const WATERFALL_SAMPLE_COUNT = 256;


export const WavetableSynthModal: React.FC<WavetableSynthModalProps> = ({
  isOpen,
  onClose,
  channels,
  onUpdateChannel,
  selectedChannelId: initialChannelId,
}) => {
  const [selectedChannelId, setSelectedChannelId] = useState<string>(
    initialChannelId || channels[0]?.id || '',
  );
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const canvas3DRef = useRef<HTMLCanvasElement | null>(null);

  const channel =
    channels.find((candidate) => candidate.id === selectedChannelId) || channels[0];

  // Persisted channel state is the single source of truth. Local state exists
  // only for which channel is being edited and the transient status line.
  const params = useMemo(
    () => resolveWavetableParameters(channel?.wavetable),
    [channel?.wavetable],
  );
  const isWavetableChannel = channel?.instrumentType === 'wavetable';

  // Follow the Channel Rack selection whenever the modal is (re)opened.
  useEffect(() => {
    if (!isOpen) return;
    const target =
      (initialChannelId && channels.some((c) => c.id === initialChannelId) && initialChannelId) ||
      channels[0]?.id ||
      '';
    setSelectedChannelId(target);
    // Intentionally re-open only.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen]);

  // Keep the local selection valid when a channel is deleted while open.
  useEffect(() => {
    if (channels.length === 0) return;
    if (!channels.some((c) => c.id === selectedChannelId)) {
      setSelectedChannelId(channels[0].id);
    }
  }, [channels, selectedChannelId]);

  const showStatus = (message: string, ms = 2600) => {
    setStatusMessage(message);
    window.setTimeout(() => setStatusMessage(null), ms);
  };

  const writeParams = (next: WavetableParameters) => {
    if (!channel) return;
    onUpdateChannel(channel.id, { wavetable: next });
  };

  const updateParams = (patch: Partial<WavetableParameters>) => {
    writeParams(normalizeWavetableParameters({ ...params, ...patch }));
  };

  const enableOnChannel = (message = 'Wavetable engine enabled on this channel.') => {
    if (!channel) return;
    onUpdateChannel(channel.id, {
      instrumentType: 'wavetable',
      wavetable: normalizeWavetableParameters({ ...params }),
    });
    showStatus(message);
  };

  const applyPreset = (preset: WavetablePreset) => {
    if (!channel) return;
    const next = normalizeWavetableParameters({ ...params, ...preset.values });
    onUpdateChannel(channel.id, { instrumentType: 'wavetable', wavetable: next });
    showStatus(`Applied “${preset.name}” to ${channel.name}.`);
  };

  const resetToDefaults = () => {
    if (!channel) return;
    onUpdateChannel(channel.id, {
      wavetable: normalizeWavetableParameters(DEFAULT_WAVETABLE_PARAMETERS),
    });
    showStatus('Reset wavetable settings to defaults.');
  };

  const handleAudition = () => {
    if (!channel) return;
    // Audition always runs the production wavetable renderer with the values
    // saved on the channel, routed through the channel's mixer track (effects
    // included). If the channel has not been switched to `wavetable` yet, the
    // audition still plays the wavetable voice and the banner says so.
    audioEngine.playNote(
      { ...channel, instrumentType: 'wavetable' },
      { id: `wt-aud-${Date.now()}`, pitch: 60, start: 0, duration: 2, velocity: 0.85 },
      undefined, undefined, undefined, 'preview',
    );
    showStatus(
      isWavetableChannel
        ? `Auditioning ${channel.name} with the wavetable engine (C4).`
        : `Auditioning the wavetable voice (C4). ${channel.name} still plays ${channel.instrumentType} in the timeline.`,
    );
  };

  // Waterfall: every drawn cycle is generated by the same table builder the
  // renderer uses, at that frame's morph position. Recomputed only when a
  // parameter that changes the table changes.
  const harmonicKey = params.harmonics.join(',');
  const previewFrames = useMemo(() => {
    if (!isOpen) return [] as Float32Array[];
    const frames: Float32Array[] = [];
    for (let i = 0; i < WATERFALL_FRAMES; i++) {
      const morph = i / (WATERFALL_FRAMES - 1);
      frames.push(
        buildWavetableSamples(
          { ...params, morph },
          WATERFALL_SAMPLE_COUNT,
          WAVETABLE_HARMONIC_LIMIT,
        ),
      );
    }
    return frames;
    // `params` is re-derived from channel state on every update; the fields
    // below are the complete table input.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen, params.morph, params.warpMode, params.warpAmount, harmonicKey]);

  useEffect(() => {
    if (!isOpen) return;
    let animId: number;
    let time = 0;

    const render = () => {
      time += 0.02;
      const canvas = canvas3DRef.current;
      if (!canvas) return;
      const ctx = canvas.getContext('2d');
      if (!ctx) return;
      const palette = readWavetablePalette();

      const width = canvas.width;
      const height = canvas.height;
      ctx.clearRect(0, 0, width, height);

      ctx.fillStyle = palette.canvasBackground;
      ctx.fillRect(0, 0, width, height);

      const frames = previewFrames;
      const highlighted = wavetableFramePosition(params.morph, WATERFALL_FRAMES);
      const frameWidth = width - 180;

      for (let f = frames.length - 1; f >= 0; f--) {
        const frameProgress = frames.length === 1 ? 0 : f / (frames.length - 1);
        const isCurrent = f === highlighted;
        const yOffset = 44 + f * 11;
        const xOffset = 24 + f * 10;
        const samples = frames[f];

        ctx.beginPath();
        ctx.strokeStyle = isCurrent
          ? palette.signal.current
          : waveFrameStroke(palette.signal, frameProgress);
        ctx.lineWidth = isCurrent ? 2.5 : 1;

        for (let x = 0; x <= frameWidth; x += 2) {
          const normX = x / frameWidth;
          const sampleIndex = Math.min(
            samples.length - 1,
            Math.max(0, Math.floor(normX * samples.length)),
          );
          const wave = samples[sampleIndex] ?? 0;
          const amp = isCurrent ? 38 : 22;
          const py = yOffset - wave * amp;
          const px = xOffset + x;
          if (x === 0) ctx.moveTo(px, py);
          else ctx.lineTo(px, py);
        }
        ctx.stroke();
      }

      animId = requestAnimationFrame(render);
    };

    animId = requestAnimationFrame(render);
    return () => cancelAnimationFrame(animId);
  }, [isOpen, previewFrames, params.morph]);

  if (!isOpen) return null;

  if (!channel) {
    return (
      <ModalFrame
        id="fl-wavetable-synth-modal"
        labelledBy="fl-wavetable-synth-modal-title"
        onClose={onClose}
        className="fixed inset-0 apex-modal-overlay backdrop-blur-md z-50 flex items-center justify-center p-3 sm:p-4 select-none"
      >
        <div className="bg-[var(--apex-surface)] border border-[var(--apex-cyan)]/40 rounded-xl w-full max-w-lg p-6 text-[var(--apex-text-2)] space-y-3">
          <h2
            id="fl-wavetable-synth-modal-title"
            className="text-sm font-bold text-[var(--apex-text)] tracking-wide"
          >
            WAVETABLE SYNTH
          </h2>
          <p className="text-xs text-[var(--apex-text-3)]">
            Create a channel in the Channel Rack first, then reopen this window.
          </p>
          <button
            onClick={onClose}
            aria-label="Close wavetable synth"
            className="px-4 py-1.5 bg-[var(--apex-surface-2)] hover:bg-[var(--apex-surface-3)] text-[var(--apex-text)] font-bold text-xs rounded transition"
          >
            Close
          </button>
        </div>
      </ModalFrame>
    );
  }

  const currentFrame = wavetableFramePosition(params.morph, WAVETABLE_FRAME_COUNT);
  const frameLabel = WAVETABLE_FRAME_LABELS[currentFrame] ?? WAVETABLE_FRAME_LABELS[0];

  return (
    <ModalFrame
      id="fl-wavetable-synth-modal"
      labelledBy="fl-wavetable-synth-modal-title"
      onClose={onClose}
      className="fixed inset-0 apex-modal-overlay backdrop-blur-md z-50 flex items-center justify-center p-3 sm:p-4 select-none"
    >
      <div className="bg-[var(--apex-surface)] border border-[var(--apex-cyan)]/40 rounded-xl w-full max-w-4xl shadow-2xl overflow-hidden text-[var(--apex-text-2)] flex flex-col max-h-[92vh]">
        {/* Header */}
        <div className="px-5 py-3.5 bg-[var(--apex-panel-header)] border-b border-[var(--apex-border)] flex items-center justify-between gap-3">
          <div className="flex items-center gap-3 min-w-0">
            <div className="w-8 h-8 shrink-0 rounded-lg bg-gradient-to-br from-[var(--apex-cyan)] to-[var(--apex-accent)] flex items-center justify-center text-[var(--apex-state-playing-fg)] shadow-md font-bold">
              <Waves className="w-5 h-5" />
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <h2
                  id="fl-wavetable-synth-modal-title"
                  className="text-sm font-bold text-[var(--apex-text)] tracking-wide"
                >
                  WAVETABLE SYNTH
                </h2>
                <span className="px-1.5 py-0.5 rounded text-[9px] font-mono font-bold bg-[var(--apex-success)]/20 text-[var(--apex-text)] border border-[var(--apex-success)]/40">
                  WT ENGINE
                </span>
              </div>
              <p className="text-[10px] text-[var(--apex-text-3)] truncate">
                {WAVETABLE_FRAME_COUNT}-frame morphing table · {WAVETABLE_HARMONIC_LIMIT}-partial band limit · edits save to the selected channel
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <label className="sr-only" htmlFor="wt-channel-select">
              Wavetable target channel
            </label>
            <select
              id="wt-channel-select"
              value={channel.id}
              onChange={(event) => setSelectedChannelId(event.target.value)}
              className="bg-[var(--apex-surface-2)] text-[var(--apex-text)] text-xs p-1.5 rounded border border-[var(--apex-border)] max-w-[9rem]"
            >
              {channels.map((candidate) => (
                <option key={candidate.id} value={candidate.id}>
                  {candidate.name}
                </option>
              ))}
            </select>

            <button
              id="wt-audition"
              onClick={handleAudition}
              className="px-3 py-1 bg-[var(--apex-cyan)] hover:bg-[var(--apex-cyan-strong)] text-[var(--apex-state-playing-fg)] font-bold text-xs rounded transition flex items-center gap-1.5 shadow"
            >
              <Play className="w-3.5 h-3.5" />
              <span>Audition C4</span>
            </button>

            <button
              onClick={onClose}
              aria-label="Close wavetable synth"
              className="text-[var(--apex-text-3)] hover:text-[var(--apex-text)] p-1 rounded hover:bg-[var(--apex-surface-2)] transition"
            >
              <X className="w-5 h-5" />
            </button>
          </div>
        </div>

        {/* Status Toast */}
        {statusMessage && (
          <div className="bg-[var(--apex-cyan)] text-[var(--apex-state-playing-fg)] font-bold text-xs px-4 py-1.5 flex items-center justify-between shadow-md">
            <div className="flex items-center gap-1.5">
              <Sparkles className="w-4 h-4" />
              <span>{statusMessage}</span>
            </div>
            <button
              onClick={() => setStatusMessage(null)}
              aria-label="Dismiss status message"
              className="text-[var(--apex-state-playing-fg)] hover:text-[var(--apex-state-playing-fg)]"
            >
              ✕
            </button>
          </div>
        )}

        {/* Modal Body */}
        <div className="p-5 overflow-y-auto custom-scrollbar space-y-4">
          {isWavetableChannel ? (
            <div className="bg-[var(--apex-bg)] border border-[var(--apex-success)]/40 rounded-lg px-3 py-2 flex items-center justify-between gap-2">
              <span className="text-[10px] font-mono font-bold text-[var(--apex-success)] uppercase tracking-wider">
                PLAYING THESE SETTINGS — {channel.name.toUpperCase()} USES THE WAVETABLE ENGINE
              </span>
              <span className="text-[10px] text-[var(--apex-text-3)] whitespace-nowrap">
                LIVE + EXPORT
              </span>
            </div>
          ) : (
            <div className="bg-[var(--apex-bg)] border border-[var(--apex-gold)]/40 rounded-lg px-3 py-2 flex flex-wrap items-center justify-between gap-2">
              <span className="text-[10px] font-mono font-bold text-[var(--apex-gold)] uppercase tracking-wider">
                {channel.name.toUpperCase()} STILL PLAYS {channel.instrumentType.toUpperCase()}
              </span>
              <div className="flex items-center gap-2">
                <span className="text-[10px] text-[var(--apex-text-3)]">
                  Audition previews the wavetable voice; the timeline keeps the current instrument until you switch.
                </span>
                <button
                  id="wt-enable"
                  onClick={() => enableOnChannel()}
                  className="px-2 py-1 bg-[var(--apex-success)] text-[var(--apex-state-playing-fg)] font-bold text-[10px] rounded transition flex items-center gap-1"
                >
                  <Zap className="w-3 h-3" />
                  <span>Enable Wavetable</span>
                </button>
              </div>
            </div>
          )}

          {/* 3D Waterfall Display */}
          <div className="bg-[var(--apex-bg)] p-3 rounded-xl border border-[var(--apex-border)] flex flex-col gap-2">
            <div className="flex items-center justify-between text-xs">
              <span className="font-bold text-[var(--apex-text)] flex items-center gap-1.5">
                <Radio className="w-3.5 h-3.5 text-[var(--apex-cyan)]" />
                <span>WAVETABLE WATERFALL — GENERATED CYCLES</span>
              </span>
              <span id="wt-frame-readout" className="text-[10px] font-mono text-[var(--apex-cyan-text)]">
                FRAME {currentFrame + 1} / {WAVETABLE_FRAME_COUNT} · {frameLabel.toUpperCase()} · {Math.round(params.morph * 100)}% MORPH
              </span>
            </div>

            <canvas
              ref={canvas3DRef}
              width={760}
              height={200}
              className="w-full h-48 rounded-lg bg-[var(--apex-canvas)] border border-[var(--apex-border)]"
            />
            <p className="text-[10px] text-[var(--apex-text-3)]">
              Each drawn cycle is produced by the same table builder the oscillator uses: morph, warp and partial gains included. The highlighted cycle is the frame nearest the morph position.
            </p>
          </div>

          {/* Wavetable Controls Matrix */}
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            {/* Morph Position */}
            <div className="bg-[var(--apex-surface-2)] p-3 rounded-xl border border-[var(--apex-border)] space-y-2">
              <div className="flex justify-between text-xs text-[var(--apex-text)] font-bold">
                <span>WAVETABLE MORPH (WT POS)</span>
                <span className="text-[var(--apex-cyan-text)] font-mono">
                  {Math.round(params.morph * 100)}%
                </span>
              </div>
              <input
                id="wt-morph"
                type="range"
                aria-label="Wavetable morph position"
                min="0"
                max="1"
                step="0.01"
                value={params.morph}
                onChange={(event) => updateParams({ morph: Number(event.target.value) })}
                className="w-full accent-[var(--apex-cyan)]"
              />
              <p className="text-[10px] text-[var(--apex-text-3)]">
                Interpolates {WAVETABLE_FRAME_LABELS.join(' → ')}.
              </p>
            </div>

            {/* Table Warp */}
            <div className="bg-[var(--apex-surface-2)] p-3 rounded-xl border border-[var(--apex-border)] space-y-2">
              <div className="flex justify-between text-xs text-[var(--apex-text)] font-bold">
                <span>TABLE WARP</span>
                <span className="text-[var(--apex-accent)] font-mono uppercase">
                  {params.warpMode}
                </span>
              </div>
              <select
                id="wt-warp-mode"
                aria-label="Table warp mode"
                value={params.warpMode}
                onChange={(event) =>
                  updateParams({ warpMode: event.target.value as WavetableWarpMode })
                }
                className="w-full bg-[var(--apex-surface)] text-[var(--apex-text)] text-xs p-1.5 rounded border border-[var(--apex-border)]"
              >
                {WAVETABLE_WARP_MODES.map((mode) => (
                  <option key={mode} value={mode}>
                    {WAVETABLE_WARP_LABELS[mode]}
                  </option>
                ))}
              </select>

              <input
                id="wt-warp-amount"
                type="range"
                aria-label="Table warp amount"
                min="0"
                max="1"
                step="0.01"
                value={params.warpAmount}
                disabled={params.warpMode === 'none'}
                onChange={(event) => updateParams({ warpAmount: Number(event.target.value) })}
                className="w-full accent-[var(--apex-accent)] disabled:opacity-40"
              />
              <p className="text-[10px] text-[var(--apex-text-3)]">
                {params.warpMode === 'none'
                  ? 'No warp: the morphed table is used as-is.'
                  : `Amount ${Math.round(params.warpAmount * 100)}% · ${WAVETABLE_WARP_LABELS[params.warpMode]}`}
              </p>
            </div>

            {/* Unison */}
            <div className="bg-[var(--apex-surface-2)] p-3 rounded-xl border border-[var(--apex-border)] space-y-2">
              <div className="flex justify-between text-xs text-[var(--apex-text)] font-bold">
                <span>UNISON VOICES (MAX {WAVETABLE_MAX_UNISON_VOICES})</span>
                <span className="text-[var(--apex-success)] font-mono">{params.unisonVoices} Voices</span>
              </div>
              <input
                id="wt-unison-voices"
                type="range"
                aria-label="Unison voices"
                min="1"
                max={WAVETABLE_MAX_UNISON_VOICES}
                step="1"
                value={params.unisonVoices}
                onChange={(event) => updateParams({ unisonVoices: Number(event.target.value) })}
                className="w-full accent-[var(--apex-success)]"
              />
              <label className="block text-[10px] text-[var(--apex-text-3)]" htmlFor="wt-unison-detune">
                Detune {params.unisonDetuneCents.toFixed(0)} cents (max {WAVETABLE_MAX_UNISON_DETUNE_CENTS})
              </label>
              <input
                id="wt-unison-detune"
                type="range"
                aria-label="Unison detune cents"
                min="0"
                max="50"
                step="1"
                value={params.unisonDetuneCents}
                onChange={(event) => updateParams({ unisonDetuneCents: Number(event.target.value) })}
                className="w-full accent-[var(--apex-success)]"
              />
              <label className="block text-[10px] text-[var(--apex-text-3)]" htmlFor="wt-unison-spread">
                Stereo spread {Math.round(params.unisonSpread * 100)}%
              </label>
              <input
                id="wt-unison-spread"
                type="range"
                aria-label="Unison stereo spread"
                min="0"
                max="1"
                step="0.01"
                value={params.unisonSpread}
                onChange={(event) => updateParams({ unisonSpread: Number(event.target.value) })}
                className="w-full accent-[var(--apex-success)]"
              />
            </div>
          </div>

          {/* Additive Harmonic Series Bars */}
          <div className="bg-[var(--apex-surface-2)] p-3 rounded-xl border border-[var(--apex-border)] space-y-2">
            <div className="flex items-center justify-between">
              <span className="text-xs font-bold text-[var(--apex-text)] flex items-center gap-1.5 uppercase tracking-wider">
                <Activity className="w-3.5 h-3.5 text-[var(--apex-cyan)]" />
                <span>PARTIAL GAINS (H1 – H8)</span>
              </span>
              <button
                onClick={resetToDefaults}
                className="text-[10px] font-mono text-[var(--apex-text-3)] hover:text-[var(--apex-text)] flex items-center gap-1"
              >
                <RotateCcw className="w-3 h-3" />
                Reset to defaults
              </button>
            </div>
            <div className="grid grid-cols-4 sm:grid-cols-8 gap-2">
              {params.harmonics.map((hVal, idx) => (
                <div
                  key={idx}
                  className="flex flex-col items-center gap-1 bg-[var(--apex-surface)] p-2 rounded border border-[var(--apex-border)]"
                >
                  <span className="text-[9px] font-mono text-[var(--apex-text-3)]">H{idx + 1}</span>
                  <input
                    id={`wt-harmonic-${idx + 1}`}
                    type="range"
                    aria-label={`Partial ${idx + 1} gain`}
                    min="0"
                    max="1"
                    step="0.05"
                    value={hVal}
                    onChange={(event) => {
                      const next = [...params.harmonics];
                      next[idx] = Number(event.target.value);
                      updateParams({ harmonics: next });
                    }}
                    className="w-full accent-[var(--apex-cyan)] h-16 [writing-mode:vertical-lr] [direction:rtl]"
                  />
                  <span className="text-[9px] font-mono text-[var(--apex-text)]">
                    {(hVal * 100).toFixed(0)}%
                  </span>
                </div>
              ))}
            </div>
            <p className="text-[10px] text-[var(--apex-text-3)]">
              Each slider scales that partial of the morphed, warped cycle before the {WAVETABLE_HARMONIC_LIMIT}-partial band limit.
            </p>
          </div>

          {/* Presets Grid */}
          <div className="bg-[var(--apex-surface)] p-3 rounded-xl border border-[var(--apex-border)] space-y-2">
            <span className="text-xs font-bold text-[var(--apex-text)] flex items-center gap-1.5 uppercase tracking-wider">
              <Layers className="w-3.5 h-3.5 text-[var(--apex-cyan)]" />
              <span>PRESETS — APPLY TO {channel.name.toUpperCase()} AND SWITCH IT TO WAVETABLE</span>
            </span>
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2">
              {WAVETABLE_PRESETS.map((preset, idx) => (
                <button
                  key={preset.name}
                  id={`wt-preset-${idx}`}
                  onClick={() => applyPreset(preset)}
                  className="p-2.5 rounded-lg bg-[var(--apex-surface-2)] hover:bg-[var(--apex-surface-3)] border border-[var(--apex-border)] hover:border-[var(--apex-cyan)] text-left transition group"
                >
                  <span className="text-xs font-bold text-[var(--apex-text)] group-hover:text-[var(--apex-cyan-text)] transition block">
                    {preset.name}
                  </span>
                  <span className="text-[9px] text-[var(--apex-text-3)] block">{preset.description}</span>
                </button>
              ))}
            </div>
          </div>
        </div>

        {/* Footer */}
        <div className="px-5 py-3.5 bg-[var(--apex-panel-header)] border-t border-[var(--apex-border)] flex items-center justify-between text-xs gap-3">
          <span className="text-[10px] text-[var(--apex-text-3)]">
            Settings save to the selected channel as you edit; undo restores the previous value and export renders the same table.
          </span>
          <button
            onClick={onClose}
            className="px-4 py-1.5 bg-[var(--apex-cyan)] hover:bg-[var(--apex-cyan-strong)] text-[var(--apex-state-playing-fg)] font-bold rounded transition shadow whitespace-nowrap"
          >
            Close
          </button>
        </div>
      </div>
    </ModalFrame>
  );
};
