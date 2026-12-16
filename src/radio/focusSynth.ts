/**
 * Procedural focus soundscapes, generated on-device with the Web Audio API.
 *
 * Zero audio files, zero network requests and zero copyrighted recordings:
 * five presets built from seamlessly looped stereo noise (6 s, crossfaded
 * head and tail) and slowly breathing oscillator graphs. The synth keeps its
 * whole lifecycle here so the component only decides when a person asked for
 * sound; nothing starts at import time and every node is released on stop.
 *
 * Alert earcon vs focus soundscape:
 * - `src/notification.ts` `playChime()` is a short one-shot cue and closes
 *   its own AudioContext.
 * - `createFocusSynth()` plays continuous ambience until Pause or unmount.
 */

export type SynthPresetId = 'brown' | 'pink' | 'rain' | 'pad' | 'pulse';

export interface SynthPresetInfo {
  readonly id: SynthPresetId;
  readonly label: string;
  readonly kind: string;
  readonly blurb: string;
}

export const SYNTH_PRESETS: readonly SynthPresetInfo[] = [
  {
    id: 'brown',
    label: 'Brown Noise',
    kind: 'Noise',
    blurb: 'Seamless 6 s brown noise loop through a warm 360 Hz lowpass (Q 0.6).',
  },
  {
    id: 'pink',
    label: 'Pink Noise',
    kind: 'Noise',
    blurb: 'Seamless 6 s Paul Kellet pink noise with a soft low-shelf and 2200 Hz roll-off.',
  },
  {
    id: 'rain',
    label: 'Steady Rain',
    kind: 'Texture',
    blurb: 'Filtered pink rain body plus a slow LFO-swept 1400–2400 Hz droplets layer.',
  },
  {
    id: 'pad',
    label: 'Ambient Pad',
    kind: 'Synth',
    blurb: 'Detuned D-major pentatonic drone, lowpass breathing 260–560 Hz at 0.07 Hz.',
  },
  {
    id: 'pulse',
    label: 'Lo-Fi Pulse',
    kind: 'Pulse',
    blurb: 'Warm sub-pad with a 0.5 Hz filter breath and a faint vinyl noise floor.',
  },
];

export const DEFAULT_SYNTH_PRESET: SynthPresetId = 'brown';

const PRESET_BY_ID = new Map<string, SynthPresetInfo>(
  SYNTH_PRESETS.map((preset) => [preset.id, preset]),
);

export function isSynthPresetId(value: unknown): value is SynthPresetId {
  return typeof value === 'string' && PRESET_BY_ID.has(value);
}

export function getSynthPreset(presetId: string): SynthPresetInfo {
  return PRESET_BY_ID.get(presetId) ?? (SYNTH_PRESETS[0] as SynthPresetInfo);
}

export interface FocusSynth {
  /**
   * Starts (or crossfades to) a preset. Call only from a person's gesture.
   * Returns false when this browser cannot give us an AudioContext.
   */
  start(presetId: string, volume: number): boolean;
  /** Ramps the master gain without restarting the loop. */
  setVolume(volume: number): void;
  /** Fades out, stops every node and closes the AudioContext. */
  stop(): void;
}

interface AudioScope {
  webkitAudioContext?: typeof AudioContext;
}

function makeContext(): AudioContext | null {
  const scope = (
    typeof window !== 'undefined' ? window : globalThis
  ) as unknown as AudioScope;
  const Ctor =
    typeof AudioContext !== 'undefined' ? AudioContext : scope.webkitAudioContext;
  if (typeof Ctor !== 'function') return null;
  try {
    return new Ctor();
  } catch {
    return null;
  }
}

function clampVolume(volume: number): number {
  if (!Number.isFinite(volume)) return 0.65;
  return Math.min(1, Math.max(0, volume));
}

/* ---------- seamless loop buffers ---------- */

type NoiseKind = 'white' | 'pink' | 'brown';

const NOISE_CACHE = new WeakMap<BaseAudioContext, Map<NoiseKind, AudioBuffer>>();

function fillNoise(raw: Float32Array, kind: NoiseKind): void {
  if (kind === 'white') {
    for (let i = 0; i < raw.length; i += 1) raw[i] = Math.random() * 2 - 1;
    return;
  }

  if (kind === 'brown') {
    let last = 0;
    for (let i = 0; i < raw.length; i += 1) {
      const white = Math.random() * 2 - 1;
      last = (last + 0.02 * white) / 1.02;
      raw[i] = last * 3.2;
    }
    return;
  }

  // Paul Kellet's refined pink-noise filter.
  let b0 = 0;
  let b1 = 0;
  let b2 = 0;
  let b3 = 0;
  let b4 = 0;
  let b5 = 0;
  let b6 = 0;
  for (let i = 0; i < raw.length; i += 1) {
    const white = Math.random() * 2 - 1;
    b0 = 0.99886 * b0 + white * 0.0555179;
    b1 = 0.99332 * b1 + white * 0.0750759;
    b2 = 0.969 * b2 + white * 0.153852;
    b3 = 0.8665 * b3 + white * 0.3104856;
    b4 = 0.55 * b4 + white * 0.5329522;
    b5 = -0.7616 * b5 - white * 0.016898;
    raw[i] = (b0 + b1 + b2 + b3 + b4 + b5 + b6 + white * 0.5362) * 0.11;
    b6 = white * 0.115926;
  }
}

/**
 * Builds a 6-second stereo loop whose end flows into its start: the tail is
 * rendered extra and crossfaded into the head, so no loop seam ever clicks.
 */
function noiseBuffer(ctx: BaseAudioContext, kind: NoiseKind): AudioBuffer {
  let cache = NOISE_CACHE.get(ctx);
  if (!cache) {
    cache = new Map();
    NOISE_CACHE.set(ctx, cache);
  }
  const cached = cache.get(kind);
  if (cached) return cached;

  const sr = ctx.sampleRate;
  const loopLen = Math.max(1, Math.floor(sr * 6));
  const fadeLen = Math.min(Math.floor(sr * 0.45), Math.floor(loopLen / 4));
  const rawLen = loopLen + fadeLen;
  const buffer = ctx.createBuffer(2, loopLen, sr);

  for (let channel = 0; channel < 2; channel += 1) {
    const raw = new Float32Array(rawLen);
    fillNoise(raw, kind);
    const out = new Float32Array(loopLen);

    // Circular continuity: out[loopLen - 1] is raw[loopLen - 1], and out[0]
    // starts as raw[loopLen] (the natural next sample), then blends into
    // raw[0..fadeLen] so the head joins the body without a step.
    for (let k = 0; k < fadeLen; k += 1) {
      const t = k / fadeLen;
      const w = t * t * (3 - 2 * t);
      out[k] = (raw[loopLen + k] as number) * (1 - w) + (raw[k] as number) * w;
    }
    for (let i = fadeLen; i < loopLen; i += 1) out[i] = raw[i] as number;

    let peak = 0;
    for (let i = 0; i < loopLen; i += 1) {
      const value = Math.abs(out[i] as number);
      if (value > peak) peak = value;
    }
    const scale = peak > 0 ? 0.72 / peak : 1;
    for (let i = 0; i < loopLen; i += 1) out[i] = (out[i] as number) * scale;

    buffer.copyToChannel(out, channel);
  }

  cache.set(kind, buffer);
  return buffer;
}

/* ---------- voice graphs ---------- */

type Stoppable = OscillatorNode | AudioBufferSourceNode;

interface Voice {
  readonly out: GainNode;
  readonly nodes: AudioNode[];
  readonly stoppables: Stoppable[];
}

function addLoop(
  ctx: AudioContext,
  kind: NoiseKind,
  when: number,
  stoppables: Stoppable[],
): AudioBufferSourceNode {
  const src = ctx.createBufferSource();
  src.buffer = noiseBuffer(ctx, kind);
  src.loop = true;
  src.start(when);
  stoppables.push(src);
  return src;
}

function addOsc(
  ctx: AudioContext,
  type: OscillatorType,
  frequency: number,
  detune: number,
  when: number,
  stoppables: Stoppable[],
): OscillatorNode {
  const osc = ctx.createOscillator();
  osc.type = type;
  osc.frequency.setValueAtTime(frequency, when);
  osc.detune.setValueAtTime(detune, when);
  osc.start(when);
  stoppables.push(osc);
  return osc;
}

function buildVoice(
  ctx: AudioContext,
  preset: SynthPresetId,
  destination: AudioNode,
  when: number,
): Voice {
  const out = ctx.createGain();
  out.gain.setValueAtTime(0.0001, when);
  out.connect(destination);
  const nodes: AudioNode[] = [out];
  const stoppables: Stoppable[] = [];

  if (preset === 'brown') {
    const src = addLoop(ctx, 'brown', when, stoppables);
    const lowpass = ctx.createBiquadFilter();
    lowpass.type = 'lowpass';
    lowpass.frequency.setValueAtTime(360, when);
    lowpass.Q.setValueAtTime(0.6, when);
    const level = ctx.createGain();
    level.gain.setValueAtTime(0.9, when);
    src.connect(lowpass);
    lowpass.connect(level);
    level.connect(out);
    nodes.push(src, lowpass, level);
    return { out, nodes, stoppables };
  }

  if (preset === 'pink') {
    const src = addLoop(ctx, 'pink', when, stoppables);
    const shelf = ctx.createBiquadFilter();
    shelf.type = 'lowshelf';
    shelf.frequency.setValueAtTime(180, when);
    shelf.gain.setValueAtTime(2.5, when);
    const lowpass = ctx.createBiquadFilter();
    lowpass.type = 'lowpass';
    lowpass.frequency.setValueAtTime(2200, when);
    lowpass.Q.setValueAtTime(0.5, when);
    const level = ctx.createGain();
    level.gain.setValueAtTime(0.85, when);
    src.connect(shelf);
    shelf.connect(lowpass);
    lowpass.connect(level);
    level.connect(out);
    nodes.push(src, shelf, lowpass, level);
    return { out, nodes, stoppables };
  }

  if (preset === 'rain') {
    // Calm rain body: soft-filtered pink noise.
    const bodySrc = addLoop(ctx, 'pink', when, stoppables);
    const bodyLowpass = ctx.createBiquadFilter();
    bodyLowpass.type = 'lowpass';
    bodyLowpass.frequency.setValueAtTime(1800, when);
    bodyLowpass.Q.setValueAtTime(0.5, when);
    const bodyLevel = ctx.createGain();
    bodyLevel.gain.setValueAtTime(0.72, when);
    bodySrc.connect(bodyLowpass);
    bodyLowpass.connect(bodyLevel);
    bodyLevel.connect(out);
    nodes.push(bodySrc, bodyLowpass, bodyLevel);

    // Droplets texture: a slow LFO sweeps a bandpass between 1400 and 2400 Hz,
    // with a second slow LFO breathing its level.
    const dropSrc = addLoop(ctx, 'white', when, stoppables);
    const bandpass = ctx.createBiquadFilter();
    bandpass.type = 'bandpass';
    bandpass.frequency.setValueAtTime(1900, when);
    bandpass.Q.setValueAtTime(1.4, when);
    const dropLevel = ctx.createGain();
    dropLevel.gain.setValueAtTime(0.18, when);

    const sweepLfo = addOsc(ctx, 'sine', 0.09, 0, when, stoppables);
    const sweepDepth = ctx.createGain();
    sweepDepth.gain.setValueAtTime(500, when);
    sweepLfo.connect(sweepDepth);
    sweepDepth.connect(bandpass.frequency);

    const breathLfo = addOsc(ctx, 'sine', 0.23, 0, when, stoppables);
    const breathDepth = ctx.createGain();
    breathDepth.gain.setValueAtTime(0.06, when);
    breathLfo.connect(breathDepth);
    breathDepth.connect(dropLevel.gain);

    dropSrc.connect(bandpass);
    bandpass.connect(dropLevel);
    dropLevel.connect(out);
    nodes.push(
      dropSrc,
      bandpass,
      dropLevel,
      sweepLfo,
      sweepDepth,
      breathLfo,
      breathDepth,
    );
    return { out, nodes, stoppables };
  }

  if (preset === 'pad') {
    const lowpass = ctx.createBiquadFilter();
    lowpass.type = 'lowpass';
    lowpass.frequency.setValueAtTime(410, when);
    lowpass.Q.setValueAtTime(0.8, when);
    const filterLevel = ctx.createGain();
    filterLevel.gain.setValueAtTime(0.65, when);
    lowpass.connect(filterLevel);
    filterLevel.connect(out);
    nodes.push(lowpass, filterLevel);

    // 0.07 Hz breath: 410 ± 150 Hz -> 260..560 Hz.
    const lfo = addOsc(ctx, 'sine', 0.07, 0, when, stoppables);
    const lfoDepth = ctx.createGain();
    lfoDepth.gain.setValueAtTime(150, when);
    lfo.connect(lfoDepth);
    lfoDepth.connect(lowpass.frequency);
    nodes.push(lfo, lfoDepth);

    const notes: ReadonlyArray<{ freq: number; mix: number }> = [
      { freq: 73.4, mix: 0.34 }, // D2
      { freq: 110, mix: 0.28 }, // A2
      { freq: 185, mix: 0.2 }, // F#3
      { freq: 329.6, mix: 0.11 }, // E4
    ];
    for (const note of notes) {
      const tri = addOsc(ctx, 'triangle', note.freq, 4, when, stoppables);
      const sine = addOsc(ctx, 'sine', note.freq, -5, when, stoppables);
      const triGain = ctx.createGain();
      triGain.gain.setValueAtTime(note.mix, when);
      const sineGain = ctx.createGain();
      sineGain.gain.setValueAtTime(note.mix * 0.75, when);
      tri.connect(triGain);
      sine.connect(sineGain);
      triGain.connect(lowpass);
      sineGain.connect(lowpass);
      nodes.push(tri, sine, triGain, sineGain);
    }
    return { out, nodes, stoppables };
  }

  // 'pulse' — warm sub-pad with a 0.5 Hz filter breath and vinyl noise floor.
  const subLowpass = ctx.createBiquadFilter();
  subLowpass.type = 'lowpass';
  subLowpass.frequency.setValueAtTime(320, when);
  subLowpass.Q.setValueAtTime(0.7, when);
  const subLevel = ctx.createGain();
  subLevel.gain.setValueAtTime(0.7, when);
  subLowpass.connect(subLevel);
  subLevel.connect(out);
  nodes.push(subLowpass, subLevel);

  const breath = addOsc(ctx, 'sine', 0.5, 0, when, stoppables);
  const breathDepth = ctx.createGain();
  breathDepth.gain.setValueAtTime(90, when);
  breath.connect(breathDepth);
  breathDepth.connect(subLowpass.frequency);
  nodes.push(breath, breathDepth);

  const subNotes: ReadonlyArray<{
    type: OscillatorType;
    freq: number;
    detune: number;
    mix: number;
  }> = [
    { type: 'sine', freq: 73.4, detune: 0, mix: 0.34 },
    { type: 'triangle', freq: 110, detune: 3, mix: 0.22 },
    { type: 'sine', freq: 185, detune: -4, mix: 0.12 },
  ];
  for (const note of subNotes) {
    const osc = addOsc(ctx, note.type, note.freq, note.detune, when, stoppables);
    const gain = ctx.createGain();
    gain.gain.setValueAtTime(note.mix, when);
    osc.connect(gain);
    gain.connect(subLowpass);
    nodes.push(osc, gain);
  }

  // Faint vinyl crackle / noise floor: gain 0.015.
  const crackleSrc = addLoop(ctx, 'white', when, stoppables);
  const crackleHighpass = ctx.createBiquadFilter();
  crackleHighpass.type = 'highpass';
  crackleHighpass.frequency.setValueAtTime(1400, when);
  crackleHighpass.Q.setValueAtTime(0.5, when);
  const crackleGain = ctx.createGain();
  crackleGain.gain.setValueAtTime(0.015, when);
  crackleSrc.connect(crackleHighpass);
  crackleHighpass.connect(crackleGain);
  crackleGain.connect(out);
  nodes.push(crackleSrc, crackleHighpass, crackleGain);

  return { out, nodes, stoppables };
}

function holdParam(param: AudioParam, now: number): void {
  const holdable = param as AudioParam & {
    cancelAndHoldAtTime?: (time: number) => AudioParam;
  };
  if (typeof holdable.cancelAndHoldAtTime === 'function') {
    holdable.cancelAndHoldAtTime(now);
    return;
  }
  try {
    param.cancelScheduledValues(now);
  } catch {
    // Older engines: best effort.
  }
  param.setValueAtTime(Math.max(0.0001, param.value), now);
}

const FLOOR = 0.0001;
const STOP_FADE = 0.2;

export function createFocusSynth(): FocusSynth {
  let ctx: AudioContext | null = null;
  let master: GainNode | null = null;
  let current: Voice | null = null;
  let volume = 0.65;
  const voices = new Set<Voice>();
  const timers = new Set<ReturnType<typeof setTimeout>>();

  const schedule = (fn: () => void, delayMs: number): void => {
    const timer = setTimeout(() => {
      timers.delete(timer);
      fn();
    }, delayMs);
    timers.add(timer);
  };

  const disposeVoice = (voice: Voice): void => {
    voices.delete(voice);
    for (const node of voice.nodes) {
      try {
        node.disconnect();
      } catch {
        // Already disconnected.
      }
    }
    try {
      voice.out.disconnect();
    } catch {
      // Already disconnected.
    }
  };

  const ensureContext = (): AudioContext | null => {
    if (ctx) return ctx;
    ctx = makeContext();
    if (!ctx) return null;
    master = ctx.createGain();
    master.gain.value = FLOOR;
    master.connect(ctx.destination);
    return ctx;
  };

  const retire = (context: AudioContext, voice: Voice, fade: number): void => {
    const now = context.currentTime;
    const gain = voice.out.gain;
    holdParam(gain, now);
    gain.linearRampToValueAtTime(FLOOR, now + fade);
    const stopAt = now + fade + 0.02;
    for (const stoppable of voice.stoppables) {
      try {
        stoppable.stop(stopAt);
      } catch {
        // Already stopped.
      }
    }
    schedule(() => disposeVoice(voice), (fade + 0.12) * 1000);
  };

  return {
    start(presetId: string, nextVolume: number): boolean {
      const preset = getSynthPreset(presetId).id;
      volume = clampVolume(nextVolume);
      const context = ensureContext();
      if (!context || !master) return false;

      if (context.state === 'suspended') {
        void context.resume().catch(() => undefined);
      }

      const now = context.currentTime;
      const masterGain = master.gain;
      holdParam(masterGain, now);
      if (!current) masterGain.setValueAtTime(FLOOR, now);
      masterGain.linearRampToValueAtTime(Math.max(FLOOR, volume), now + 0.24);

      const nextVoice = buildVoice(context, preset, master, now);
      voices.add(nextVoice);
      // Fade the voice in over 220 ms: zero click on first Play or preset switch.
      nextVoice.out.gain.linearRampToValueAtTime(1, now + 0.22);

      if (current) retire(context, current, 0.22);
      current = nextVoice;
      return true;
    },

    setVolume(nextVolume: number): void {
      volume = clampVolume(nextVolume);
      if (!ctx || !master) return;
      const now = ctx.currentTime;
      holdParam(master.gain, now);
      master.gain.linearRampToValueAtTime(Math.max(FLOOR, volume), now + 0.08);
    },

    stop(): void {
      const context = ctx;
      if (!context) return;

      // Detach first so a later start builds a fresh context while this one
      // finishes its fade and closes.
      const stoppedMaster = master;
      const stoppingVoices = [...voices];
      ctx = null;
      master = null;
      current = null;

      const now = context.currentTime;
      for (const voice of stoppingVoices) {
        retire(context, voice, STOP_FADE);
      }
      if (stoppedMaster) {
        holdParam(stoppedMaster.gain, now);
        stoppedMaster.gain.linearRampToValueAtTime(FLOOR, now + STOP_FADE);
      }

      // Full teardown: disconnect every node and close the AudioContext once
      // the fade has finished, so no silent graph or hardware stream lingers.
      schedule(() => {
        for (const voice of stoppingVoices) disposeVoice(voice);
        if (stoppedMaster) {
          try {
            stoppedMaster.disconnect();
          } catch {
            // Already disconnected.
          }
        }
        void context.close().catch(() => undefined);
      }, (STOP_FADE + 0.14) * 1000);
    },
  };
}
