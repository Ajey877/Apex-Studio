import type { Channel, InstrumentType, Note } from '../types/daw';

/**
 * Where a voice came from — the explicit origin threaded through
 * `AudioEngine.playNote`/`playSingleVoice` (pitch-bend S2).
 *
 * Origin is DATA, never inferred: it must not be derived from whether
 * `midiChannel` is defined, because a pattern voice and a preview voice both
 * have `midiChannel === undefined` yet only the pattern voice may be bent by
 * a channel pitch-bend lane. The bend dispatch in S3/S4 keys off this tag.
 *
 * - `pattern`: transport-dispatched sequencer/Song voices. The ONLY origin a
 *   pattern bend lane may bend.
 * - `live-input`: hardware/virtual-keyboard performance notes routed through
 *   `MidiNoteInputRuntime`. Never bent by a pattern lane.
 * - `preview`: Piano Roll audition, kit/zone previews and other UI one-shots.
 *   Never bent by a pattern lane.
 * - `arp`: voices spawned by the arpeggiator from a trigger note. The
 *   arpeggiator owns these; a pattern lane does not bend them directly.
 * - `fallback`: the engine's sampler→subtractive substitute voice
 *   (Phase 1C). Carries its own tag so it is never mistaken for the
 *   pattern voice it stands in for.
 */
export type VoiceOrigin = 'pattern' | 'preview' | 'live-input' | 'arp' | 'fallback';

export interface InstrumentVoiceContext {
  channel: Channel;
  note: Note;
  time: number;
  destination: AudioNode;
  /** The active live or OfflineAudioContext used for this render. */
  audioContext: BaseAudioContext;
  voiceId: string;
  midiChannel?: number;
  /**
   * The authoritative project/transport tempo for this render, in BPM.
   *
   * Phase 1B: required so a renderer can turn `Note.duration` (sixteenth-note
   * steps) into a gate in seconds. Renderers must never guess, default or
   * hard-code a tempo — the scheduling path already resolved it, and live and
   * offline renders both receive the same value, which is what keeps an export
   * gate identical to the gate the user monitored.
   */
  bpm: number;
  /** True when `destination` already applies channel-level panning (`Channel.pan`). */
  channelPanApplied?: boolean;
  /**
   * Explicit origin of this voice (pitch-bend S2). `undefined` for legacy
   * callers that predate the tag; such voices are bend-immune because only
   * `'pattern'` voices are bendable by a pattern lane. Renderers must not
   * invent a different classification from `midiChannel`.
   */
  voiceOrigin?: VoiceOrigin;
  /**
   * Normalized pitch-bend (−1..1) in effect at this voice's onset, when the
   * dispatcher already knows it (pattern lane value at the note start).
   * The engine applies it exactly once, at the voice's start time, through
   * the returned handle's `setPitchBend` — renderers must NOT also schedule
   * it or the bend would be applied twice. `undefined` means centred (no
   * bend scheduled). Only meaningful for `'pattern'` voices — live/preview
   * voices are created centred and bent afterwards through the handle.
   */
  initialPitchBend?: number;
  /** Called by a standalone renderer when its scheduled voice naturally completes. */
  onEnded?: () => void;
  /** Narrow lookup into AudioEngine's in-memory sample buffer cache. */
  getSampleBuffer?: (id: string) => AudioBuffer | undefined;
}

export interface InstrumentVoiceHandle {
  stop: (time?: number) => void;
  /**
   * Pitch-bend surface (pitch-bend S2): retune this sounding voice without
   * restarting it. `value` is normalized −1..1 (0 = centre); `time` is an
   * AudioContext time at which the new tuning takes effect (defaults handled
   * by the renderer). Optional because not every voice is bendable:
   * synthesized-noise voices and the native VST3 channel scope have no
   * WebAudio pitch surface — callers must feature-check, never assume.
   * Implementations schedule `setValueAtTime` on the pitch parameter and
   * must not stop/restart any source node.
   */
  setPitchBend?: (value: number, time?: number) => void;
}

export type InstrumentVoiceRenderer = (context: InstrumentVoiceContext) => InstrumentVoiceHandle | void;

export interface InstrumentRegistry {
  get(instrumentType: InstrumentType): InstrumentVoiceRenderer;
  has(instrumentType: InstrumentType): boolean;
  /** Channel renderers own a shared polyphonic output, not disposable per-note nodes. */
  scope?(instrumentType: InstrumentType): 'voice' | 'channel';
}

export const createInstrumentRegistry = (
  renderers: Partial<Record<InstrumentType, InstrumentVoiceRenderer>>,
  fallback: InstrumentVoiceRenderer,
  channelOwned: readonly InstrumentType[] = [],
): InstrumentRegistry => {
  const registry = new Map<InstrumentType, InstrumentVoiceRenderer>();

  for (const [instrumentType, renderer] of Object.entries(renderers)) {
    if (renderer) {
      registry.set(instrumentType as InstrumentType, renderer);
    }
  }

  return {
    get: (instrumentType: InstrumentType) => registry.get(instrumentType) ?? fallback,
    has: (instrumentType: InstrumentType) => registry.has(instrumentType),
    scope: (instrumentType: InstrumentType) => channelOwned.includes(instrumentType) ? 'channel' : 'voice',
  };
};
