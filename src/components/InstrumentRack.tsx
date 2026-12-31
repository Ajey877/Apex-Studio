import React, { useState } from 'react';
import { 
  Music, 
  Disc, 
  Radio, 
  Sparkles, 
  Cpu, 
  Sliders, 
  Volume2, 
  Layers, 
  Play, 
  Flame, 
  Activity
} from 'lucide-react';
import { Channel, SynthParameters, InstrumentType } from '../types/daw';
import { audioEngine } from '../audio/audioEngine';
import { Vst3InstrumentPanel } from './Vst3InstrumentPanel';
import { DrumSamplerPanel } from './DrumSamplerPanel';

interface InstrumentRackProps {
  channel: Channel;
  allChannels: Channel[];
  onSelectChannel: (channelId: string) => void;
  onEditVst3Parameters?: import('../audio/nativeVst3Types').Vst3ParameterEditorCommit;
  onUpdateChannel: (channelId: string, updates: Partial<Channel>) => void;
  sampleLibrary: NonNullable<Channel['customSample']>[];
}

const SYNTH_PRESETS = [
  {
    name: 'Grand Concert Piano',
    type: 'grand_piano',
    params: { osc1Type: 'triangle', osc2Type: 'sine', filterCutoff: 6500, filterResonance: 1.2, attack: 0.003, decay: 1.2, sustain: 0.2, release: 0.4 }
  },
  {
    name: 'Vintage Rhodes MK1',
    type: 'rhodes_epiano',
    params: { osc1Type: 'sine', osc2Type: 'sine', filterCutoff: 4800, filterResonance: 1.0, attack: 0.005, decay: 0.9, sustain: 0.3, release: 0.3 }
  },
  {
    name: 'Hammond B3 Organ',
    type: 'hammond_organ',
    params: { osc1Type: 'sine', osc2Type: 'sine', filterCutoff: 8000, filterResonance: 1.0, attack: 0.001, decay: 0.1, sustain: 0.9, release: 0.1 }
  },
  {
    name: 'Orchestral Strings',
    type: 'strings_ensemble',
    params: { osc1Type: 'sawtooth', osc2Type: 'sawtooth', osc1Detune: -8, osc2Detune: 8, filterCutoff: 5500, filterResonance: 1.5, attack: 0.25, decay: 0.8, sustain: 0.85, release: 0.6 }
  },
  {
    name: 'Pizzicato Pluck',
    type: 'pizzicato_strings',
    params: { osc1Type: 'sawtooth', filterCutoff: 3200, filterResonance: 3.5, attack: 0.002, decay: 0.3, sustain: 0.0, release: 0.15 }
  },
  {
    name: 'Nylon Guitar Pluck',
    type: 'nylon_guitar',
    params: { osc1Type: 'sawtooth', osc2Type: 'triangle', filterCutoff: 4200, filterResonance: 2.0, attack: 0.002, decay: 0.6, sustain: 0.1, release: 0.25 }
  },
  {
    name: 'Cinematic Brass Section',
    type: 'cinematic_brass',
    params: { osc1Type: 'sawtooth', osc2Type: 'square', filterCutoff: 4800, filterResonance: 4.0, attack: 0.06, decay: 0.7, sustain: 0.75, release: 0.3 }
  },
  {
    name: '808 Saturated Sub',
    type: 'sub_808',
    params: { osc1Type: 'sine', osc2Type: 'triangle', osc1Mix: 1.0, osc2Mix: 0.2, filterCutoff: 450, filterResonance: 3.5, decay: 0.6, sustain: 0.3, release: 0.4 }
  },
  {
    name: 'Acid 303 Resonant Bass',
    type: 'acid_303',
    params: { osc1Type: 'sawtooth', osc1Mix: 1.0, osc2Mix: 0, filterCutoff: 900, filterResonance: 12.0, filterEnvAmount: 0.8, decay: 0.2, sustain: 0.2, release: 0.1 }
  },
  {
    name: 'Neuro Reese Bass',
    type: 'reese_bass',
    params: { osc1Type: 'sawtooth', osc2Type: 'sawtooth', osc1Detune: -15, osc2Detune: 15, filterCutoff: 1100, filterResonance: 3.0, attack: 0.02, decay: 0.5, sustain: 0.8, release: 0.2 }
  },
  {
    name: 'JP-8000 Supersaw Lead',
    type: 'supersaw_lead',
    params: { osc1Type: 'sawtooth', osc2Type: 'sawtooth', osc1Detune: -14, osc2Detune: 14, filterCutoff: 7800, filterResonance: 2.5, attack: 0.01, decay: 0.4, sustain: 0.7, release: 0.3 }
  },
  {
    name: 'Dreamy Ambient Pad',
    type: 'ambient_pad',
    params: { osc1Type: 'sawtooth', osc2Type: 'triangle', filterCutoff: 1800, attack: 0.4, decay: 0.9, sustain: 0.8, release: 0.9, lfoRate: 2, lfoDepth: 0.25, lfoTarget: 'filter' }
  },
  {
    name: 'Vocal Choir Formant',
    type: 'vox_choir',
    params: { osc1Type: 'sawtooth', filterCutoff: 2400, filterResonance: 5.0, attack: 0.1, decay: 0.5, sustain: 0.8, release: 0.4 }
  },
  {
    name: 'Marimba Wood Mallet',
    type: 'marimba_bell',
    params: { osc1Type: 'sine', filterCutoff: 3800, filterResonance: 1.0, attack: 0.002, decay: 0.45, sustain: 0.0, release: 0.2 }
  },
  {
    name: '8-Bit Retro GameBoy',
    type: 'chiptune_8bit',
    params: { osc1Type: 'square', filterCutoff: 12000, filterResonance: 1.0, attack: 0.001, decay: 0.2, sustain: 0.4, release: 0.05 }
  },
  {
    name: 'Dark FM Bell Pluck',
    type: 'fmsynth',
    params: { fmCarrierMultiplier: 1.0, fmModulatorMultiplier: 3.5, fmModulationIndex: 260, decay: 0.4 }
  }
];

export const InstrumentRack: React.FC<InstrumentRackProps> = ({
  channel,
  allChannels,
  onSelectChannel,
  onUpdateChannel,
  onEditVst3Parameters,
  sampleLibrary
}) => {
  const p = channel.synthParams || audioEngine.getDefaultSynthParams();

  const handleUpdateParams = (updates: Partial<SynthParameters>) => {
    onUpdateChannel(channel.id, {
      synthParams: { ...p, ...updates }
    });
  };

  const handleApplyPreset = (preset: typeof SYNTH_PRESETS[0]) => {
    onUpdateChannel(channel.id, {
      instrumentType: preset.type as Channel['instrumentType'],
      synthParams: { ...p, ...preset.params } as SynthParameters
    });
  };

  const handleTriggerVirtualKey = (midiNote: number) => {
    audioEngine.playNote(channel, {
      id: `live-${midiNote}`,
      pitch: midiNote,
      start: 0,
      duration: 1.2,
      velocity: 0.9
    }, undefined, undefined, undefined, 'preview');
  };

  if (channel.instrumentType === 'vst3') return <div id="fl-instrument-rack" className="h-full overflow-auto bg-[var(--apex-canvas)] text-[var(--apex-text)]">
    <div className="p-3 flex gap-3 items-center"><strong>{channel.name}</strong>
      <select aria-label="Instrument channel" value={channel.id} onChange={event => onSelectChannel(event.target.value)}>
        {allChannels.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
      </select>
    </div>
    <Vst3InstrumentPanel channel={channel} onUpdateChannel={onUpdateChannel} onEditParameters={onEditVst3Parameters} />
    <div className="p-3 flex gap-2" aria-label="VST3 audition keys">{[60, 62, 64, 65, 67, 69, 71, 72].map(pitch =>
      <button key={pitch} type="button" className="p-3 border border-[var(--apex-border)]" onClick={() => handleTriggerVirtualKey(pitch)}>Note {pitch}</button>)}</div>
    <p className="p-3 text-xs">Edit notes in the existing Piano Roll, play the Channel Rack/Playlist, and route this channel in the Mixer. Save/export use the selected plugin state. Native monitoring is buffered, not zero latency.</p>
  </div>;

  return (
    <div id="fl-instrument-rack" className="flex flex-col h-full bg-[var(--apex-canvas)] select-none text-[var(--apex-text-2)]">
      <Vst3InstrumentPanel channel={channel} onUpdateChannel={onUpdateChannel} onEditParameters={onEditVst3Parameters} />
      {/* Top Bar with Channel Switcher & Preset Selector */}
      <div className="h-9 bg-[var(--apex-panel-header)] border-b border-[var(--apex-border)] flex items-center justify-between px-4 shrink-0 gap-4">
        {/* Active Instrument Title */}
        <div className="flex items-center gap-2">
          <Cpu className="w-3.5 h-3.5 text-[var(--apex-accent)]" />
          <span className="text-[10px] font-bold text-[var(--apex-text)] uppercase tracking-wider inline-flex items-center gap-1.5">
            INSTRUMENT:
            <span className="inline-flex min-w-0 items-center gap-1.5">
              <span
                aria-hidden="true"
                data-testid="instrument-identity-marker"
                data-identity-color={channel.color}
                className="inline-block h-2.5 w-2.5 shrink-0 rounded-[2px] border border-[var(--apex-text-3)]"
                style={{ backgroundColor: channel.color || 'var(--apex-text)' }}
              />
              <span data-testid="instrument-name" className="truncate text-[var(--apex-text)]">{channel.name}</span>
            </span>
          </span>

          <select
            value={channel.id}
            onChange={(e) => onSelectChannel(e.target.value)}
            className="bg-[var(--apex-chrome-inset)] text-[var(--apex-accent)] font-bold text-xs px-2 py-0.5 rounded border border-[var(--apex-border)] focus:outline-none cursor-pointer ml-2"
          >
            {allChannels.map((ch) => (
              <option key={ch.id} value={ch.id}>{ch.name}</option>
            ))}
          </select>
        </div>

        {/* Quick Synth Presets */}
        <div className="flex items-center gap-1.5 overflow-x-auto no-scrollbar">
          <span className="text-[9px] text-[var(--apex-text-3)] uppercase font-bold">PRESETS:</span>
          {SYNTH_PRESETS.map((pre, idx) => (
            <button
              key={idx}
              onClick={() => handleApplyPreset(pre)}
              className="px-2 py-0.5 bg-[var(--apex-chrome-inset)] hover:bg-[var(--apex-accent-strong)] hover:text-[var(--apex-state-playing-fg)] text-[var(--apex-text)] text-[10px] font-semibold rounded border border-[var(--apex-border)] transition whitespace-nowrap"
            >
              {pre.name}
            </button>
          ))}
        </div>
      </div>

      {channel.instrumentType === 'drumpad' && (
        <div className="p-4 pb-0">
          <DrumSamplerPanel channel={channel} sampleLibrary={sampleLibrary} onUpdateChannel={onUpdateChannel} />
        </div>
      )}

      {/* Main Synthesizer & Sound Design Dashboard */}
      <div className="flex-1 overflow-y-auto custom-scrollbar p-4 space-y-4">
        {/* Synth Engine Sections */}
        <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
          {/* Section 1: Dual Oscillators (Sound Generation) */}
          <div className="bg-[var(--apex-panel)] border border-[var(--apex-border)] rounded-lg p-3 space-y-3">
            <div className="flex items-center justify-between border-b border-[var(--apex-border)] pb-1.5">
              <span className="text-xs font-bold text-[var(--apex-text)] uppercase tracking-tight flex items-center gap-1.5">
                <Activity className="w-3.5 h-3.5 text-[var(--apex-accent)]" />
                <span>OSCILLATORS 1 & 2</span>
              </span>
              <span className="text-[9px] text-[var(--apex-accent)] font-mono font-bold">SUBTRACTIVE / FM</span>
            </div>

            {/* Osc 1 */}
            <div className="space-y-1.5 bg-[var(--apex-chrome-inset)] p-2.5 rounded border border-[var(--apex-border)]">
              <div className="flex items-center justify-between text-xs">
                <span className="text-[var(--apex-text)] font-bold">OSC 1 (Waveform)</span>
                <select
                  value={p.osc1Type}
                  onChange={(e) => handleUpdateParams({ osc1Type: e.target.value as OscillatorType })}
                  className="bg-[var(--apex-surface-2)] text-[var(--apex-text)] text-xs px-2 py-0.5 rounded border border-[var(--apex-border)]"
                >
                  <option value="sawtooth">Sawtooth</option>
                  <option value="square">Square / Pulse</option>
                  <option value="sine">Pure Sine</option>
                  <option value="triangle">Triangle</option>
                </select>
              </div>

              <div className="grid grid-cols-2 gap-2 text-[10px] text-[var(--apex-text-3)] pt-1">
                <div>
                  <div className="flex justify-between"><span>DETUNE</span><span className="text-[var(--apex-accent)]">{p.osc1Detune}c</span></div>
                  <input
                    type="range"
                    min="-50"
                    max="50"
                    value={p.osc1Detune}
                    onChange={(e) => handleUpdateParams({ osc1Detune: Number(e.target.value) })}
                    className="w-full h-1 accent-[var(--apex-accent)] bg-[var(--apex-surface-3)] rounded"
                  />
                </div>
                <div>
                  <div className="flex justify-between"><span>MIX</span><span className="text-[var(--apex-accent)]">{Math.round(p.osc1Mix * 100)}%</span></div>
                  <input
                    type="range"
                    min="0"
                    max="1"
                    step="0.05"
                    value={p.osc1Mix}
                    onChange={(e) => handleUpdateParams({ osc1Mix: parseFloat(e.target.value) })}
                    className="w-full h-1 accent-[var(--apex-accent)] bg-[var(--apex-surface-3)] rounded"
                  />
                </div>
              </div>
            </div>

            {/* Osc 2 */}
            <div className="space-y-1.5 bg-[var(--apex-chrome-inset)] p-2.5 rounded border border-[var(--apex-border)]">
              <div className="flex items-center justify-between text-xs">
                <span className="text-[var(--apex-text)] font-bold">OSC 2 (Layer)</span>
                <select
                  value={p.osc2Type}
                  onChange={(e) => handleUpdateParams({ osc2Type: e.target.value as OscillatorType })}
                  className="bg-[var(--apex-surface-2)] text-[var(--apex-text)] text-xs px-2 py-0.5 rounded border border-[var(--apex-border)]"
                >
                  <option value="sawtooth">Sawtooth</option>
                  <option value="square">Square / Pulse</option>
                  <option value="sine">Pure Sine</option>
                  <option value="triangle">Triangle</option>
                </select>
              </div>

              <div className="grid grid-cols-2 gap-2 text-[10px] text-[var(--apex-text-3)] pt-1">
                <div>
                  <div className="flex justify-between"><span>DETUNE</span><span className="text-[var(--apex-accent)]">{p.osc2Detune}c</span></div>
                  <input
                    type="range"
                    min="-50"
                    max="50"
                    value={p.osc2Detune}
                    onChange={(e) => handleUpdateParams({ osc2Detune: Number(e.target.value) })}
                    className="w-full h-1 accent-[var(--apex-accent)] bg-[var(--apex-surface-3)] rounded"
                  />
                </div>
                <div>
                  <div className="flex justify-between"><span>MIX</span><span className="text-[var(--apex-accent)]">{Math.round(p.osc2Mix * 100)}%</span></div>
                  <input
                    type="range"
                    min="0"
                    max="1"
                    step="0.05"
                    value={p.osc2Mix}
                    onChange={(e) => handleUpdateParams({ osc2Mix: parseFloat(e.target.value) })}
                    className="w-full h-1 accent-[var(--apex-accent)] bg-[var(--apex-surface-3)] rounded"
                  />
                </div>
              </div>
            </div>
          </div>

          {/* Section 2: Analog Ladder Filter & LFO */}
          <div className="bg-[var(--apex-panel)] border border-[var(--apex-border)] rounded-lg p-3 space-y-3">
            <div className="flex items-center justify-between border-b border-[var(--apex-border)] pb-1.5">
              <span className="text-xs font-bold text-[var(--apex-text)] uppercase tracking-tight flex items-center gap-1.5">
                <Sliders className="w-3.5 h-3.5 text-[var(--apex-accent)]" />
                <span>STATE VARIABLE FILTER</span>
              </span>
              <span className="text-[9px] text-[var(--apex-accent)] font-mono font-bold">24dB LADDER</span>
            </div>

            <div className="space-y-3 bg-[var(--apex-chrome-inset)] p-3 rounded border border-[var(--apex-border)]">
              {/* Cutoff */}
              <div className="space-y-1">
                <div className="flex justify-between text-xs">
                  <span className="text-[var(--apex-text)] font-semibold">CUTOFF FREQUENCY</span>
                  <span className="text-[var(--apex-accent)] font-mono">{Math.round(p.filterCutoff)} Hz</span>
                </div>
                <input
                  type="range"
                  min="40"
                  max="16000"
                  step="20"
                  value={p.filterCutoff}
                  onChange={(e) => handleUpdateParams({ filterCutoff: Number(e.target.value) })}
                  className="w-full h-1.5 accent-[var(--apex-accent)] bg-[var(--apex-surface-3)] rounded"
                />
              </div>

              {/* Resonance */}
              <div className="space-y-1">
                <div className="flex justify-between text-xs">
                  <span className="text-[var(--apex-text)] font-semibold">RESONANCE (Q-FACTOR)</span>
                  <span className="text-[var(--apex-accent)] font-mono">{p.filterResonance.toFixed(1)}</span>
                </div>
                <input
                  type="range"
                  min="0.1"
                  max="18"
                  step="0.5"
                  value={p.filterResonance}
                  onChange={(e) => handleUpdateParams({ filterResonance: parseFloat(e.target.value) })}
                  className="w-full h-1.5 accent-[var(--apex-accent)] bg-[var(--apex-surface-3)] rounded"
                />
              </div>

              {/* LFO Modulation Rate & Target */}
              <div className="pt-2 border-t border-[var(--apex-border)] space-y-2 text-xs">
                <div className="flex items-center justify-between">
                  <span className="text-[var(--apex-text-3)] font-bold text-[10px]">LFO MOD DESTINATION</span>
                  <select
                    value={p.lfoTarget}
                    onChange={(e) => handleUpdateParams({ lfoTarget: e.target.value as any })}
                    className="bg-[var(--apex-surface-2)] text-[var(--apex-text)] text-[10px] px-2 py-0.5 rounded border border-[var(--apex-border)]"
                  >
                    <option value="none">Off (No Mod)</option>
                    <option value="filter">Filter Cutoff (Wah)</option>
                    <option value="pitch">Vibrato Pitch</option>
                    <option value="volume">Tremolo Amplitude</option>
                  </select>
                </div>

                <div className="flex justify-between text-[10px] text-[var(--apex-text-3)]">
                  <span>RATE: {p.lfoRate} Hz</span>
                  <input
                    type="range"
                    min="0.1"
                    max="15"
                    step="0.5"
                    value={p.lfoRate}
                    onChange={(e) => handleUpdateParams({ lfoRate: parseFloat(e.target.value) })}
                    className="w-24 h-1 accent-[var(--apex-accent)] bg-[var(--apex-surface-3)] rounded"
                  />
                </div>
              </div>
            </div>
          </div>

          {/* Section 3: ADSR Amplitude Envelope */}
          <div className="bg-[var(--apex-panel)] border border-[var(--apex-border)] rounded-lg p-3 space-y-3">
            <div className="flex items-center justify-between border-b border-[var(--apex-border)] pb-1.5">
              <span className="text-xs font-bold text-[var(--apex-text)] uppercase tracking-tight flex items-center gap-1.5">
                <Flame className="w-3.5 h-3.5 text-[var(--apex-accent)]" />
                <span>ADSR AMPLITUDE ENVELOPE</span>
              </span>
              <span className="text-[9px] text-[var(--apex-accent)] font-mono font-bold">SHAPE</span>
            </div>

            <div className="bg-[var(--apex-chrome-inset)] p-3 rounded border border-[var(--apex-border)] space-y-2.5">
              {/* Attack */}
              <div className="space-y-0.5 text-xs">
                <div className="flex justify-between text-[10px] text-[var(--apex-text-3)]">
                  <span>ATTACK TIME</span>
                  <span className="text-[var(--apex-accent)] font-mono">{(p.attack * 1000).toFixed(0)} ms</span>
                </div>
                <input
                  type="range"
                  min="0.005"
                  max="1.5"
                  step="0.01"
                  value={p.attack}
                  onChange={(e) => handleUpdateParams({ attack: parseFloat(e.target.value) })}
                  className="w-full h-1 accent-[var(--apex-accent)] bg-[var(--apex-surface-3)] rounded"
                />
              </div>

              {/* Decay */}
              <div className="space-y-0.5 text-xs">
                <div className="flex justify-between text-[10px] text-[var(--apex-text-3)]">
                  <span>DECAY TIME</span>
                  <span className="text-[var(--apex-accent)] font-mono">{(p.decay * 1000).toFixed(0)} ms</span>
                </div>
                <input
                  type="range"
                  min="0.01"
                  max="2.0"
                  step="0.05"
                  value={p.decay}
                  onChange={(e) => handleUpdateParams({ decay: parseFloat(e.target.value) })}
                  className="w-full h-1 accent-[var(--apex-accent)] bg-[var(--apex-surface-3)] rounded"
                />
              </div>

              {/* Sustain */}
              <div className="space-y-0.5 text-xs">
                <div className="flex justify-between text-[10px] text-[var(--apex-text-3)]">
                  <span>SUSTAIN LEVEL</span>
                  <span className="text-[var(--apex-accent)] font-mono">{Math.round(p.sustain * 100)}%</span>
                </div>
                <input
                  type="range"
                  min="0"
                  max="1.0"
                  step="0.05"
                  value={p.sustain}
                  onChange={(e) => handleUpdateParams({ sustain: parseFloat(e.target.value) })}
                  className="w-full h-1 accent-[var(--apex-accent)] bg-[var(--apex-surface-3)] rounded"
                />
              </div>

              {/* Release */}
              <div className="space-y-0.5 text-xs">
                <div className="flex justify-between text-[10px] text-[var(--apex-text-3)]">
                  <span>RELEASE TIME</span>
                  <span className="text-[var(--apex-accent)] font-mono">{(p.release * 1000).toFixed(0)} ms</span>
                </div>
                <input
                  type="range"
                  min="0.02"
                  max="3.0"
                  step="0.05"
                  value={p.release}
                  onChange={(e) => handleUpdateParams({ release: parseFloat(e.target.value) })}
                  className="w-full h-1 accent-[var(--apex-accent)] bg-[var(--apex-surface-3)] rounded"
                />
              </div>
            </div>
          </div>
        </div>

        {/* Live Touch Synthesizer Keyboard (2 Octaves: C3 to C5) */}
        <div className="bg-[var(--apex-panel)] border border-[var(--apex-border)] rounded-lg p-3 space-y-2">
          <div className="flex items-center justify-between text-xs">
            <span className="font-bold text-[var(--apex-text)] tracking-wider text-[10px] uppercase">LIVE TOUCH SYNTHESIZER KEYBOARD</span>
            <span className="text-[10px] text-[var(--apex-text-3)]">Trigger live with mouse, touch, or computer keys (A-K)</span>
          </div>

          <div className="flex h-28 bg-[var(--apex-chrome-inset)] p-1.5 rounded border border-[var(--apex-border)] overflow-x-auto select-none">
            {[48, 49, 50, 51, 52, 53, 54, 55, 56, 57, 58, 59, 60, 61, 62, 63, 64, 65, 66, 67, 68, 69, 70, 71, 72].map((midiNote) => {
              const isBlack = [1, 3, 6, 8, 10].includes(midiNote % 12);
              const noteNames = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
              const octave = Math.floor(midiNote / 12) - 1;
              const label = `${noteNames[midiNote % 12]}${octave}`;

              return (
                <button
                  key={midiNote}
                  onMouseDown={() => handleTriggerVirtualKey(midiNote)}
                  onTouchStart={(e) => {
                    e.preventDefault();
                    handleTriggerVirtualKey(midiNote);
                  }}
                  className={`flex-1 min-w-[28px] sm:min-w-[34px] rounded-sm transition active:scale-95 flex flex-col justify-end items-center pb-2 text-[8px] font-mono font-bold mx-0.5 select-none ${
                    isBlack
                      ? 'bg-[var(--apex-piano-key-accidental)] text-[var(--apex-text-3)] hover:bg-[var(--apex-state-hover)] active:bg-[var(--apex-accent)] active:text-[var(--apex-state-playing-fg)] border border-[var(--apex-grid-line)] h-3/4 z-10 -mx-2.5 shadow'
                      : 'bg-[var(--apex-piano-key-natural)] text-[var(--apex-text)] hover:bg-[var(--apex-state-hover)] active:bg-[var(--apex-accent)] active:text-[var(--apex-state-playing-fg)] border border-[var(--apex-grid-line-strong)] h-full shadow-sm'
                  }`}
                >
                  <span className={midiNote % 12 === 0 ? 'text-[var(--apex-accent)] font-bold' : ''}>{label}</span>
                </button>
              );
            })}
          </div>
        </div>
      </div>
    </div>
  );
};
