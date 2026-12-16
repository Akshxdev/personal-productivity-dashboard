import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_SYNTH_PRESET,
  SYNTH_PRESETS,
  createFocusSynth,
  getSynthPreset,
  isSynthPresetId,
} from './focusSynth';

interface ParamEvent {
  readonly method: string;
  readonly value: number;
  readonly time: number;
}

class FakeParam {
  value: number;
  readonly events: ParamEvent[] = [];

  constructor(value = 0) {
    this.value = value;
  }

  setValueAtTime(value: number, time: number): this {
    this.value = value;
    this.events.push({ method: 'setValueAtTime', value, time });
    return this;
  }

  linearRampToValueAtTime(value: number, time: number): this {
    this.value = value;
    this.events.push({ method: 'linearRampToValueAtTime', value, time });
    return this;
  }

  cancelScheduledValues(time: number): this {
    this.events.push({ method: 'cancelScheduledValues', value: 0, time });
    return this;
  }

  cancelAndHoldAtTime(time: number): this {
    this.events.push({ method: 'cancelAndHoldAtTime', value: 0, time });
    return this;
  }
}

class FakeNode {
  readonly outputs: Array<FakeNode | FakeParam> = [];
  disconnected = false;

  connect(target: FakeNode | FakeParam): FakeNode | FakeParam {
    this.outputs.push(target);
    return target;
  }

  disconnect(): void {
    this.disconnected = true;
  }
}

class FakeGainNode extends FakeNode {
  readonly gain = new FakeParam(1);
}

class FakeOscillatorNode extends FakeNode {
  type = 'sine';
  readonly frequency = new FakeParam(440);
  readonly detune = new FakeParam(0);
  startedAt: number | null = null;
  stoppedAt: number | null = null;

  start(when = 0): void {
    this.startedAt = when;
  }

  stop(when = 0): void {
    this.stoppedAt = when;
  }
}

class FakeAudioBuffer {
  readonly numberOfChannels: number;
  readonly length: number;
  readonly sampleRate: number;
  readonly channels: Array<Float32Array | undefined>;

  constructor(numberOfChannels: number, length: number, sampleRate: number) {
    this.numberOfChannels = numberOfChannels;
    this.length = length;
    this.sampleRate = sampleRate;
    this.channels = new Array<Float32Array | undefined>(numberOfChannels).fill(undefined);
  }

  copyToChannel(source: Float32Array, channel: number): void {
    this.channels[channel] = source;
  }
}

class FakeBufferSourceNode extends FakeNode {
  buffer: FakeAudioBuffer | null = null;
  loop = false;
  startedAt: number | null = null;
  stoppedAt: number | null = null;

  start(when = 0): void {
    this.startedAt = when;
  }

  stop(when = 0): void {
    this.stoppedAt = when;
  }
}

class FakeBiquadFilterNode extends FakeNode {
  type = 'lowpass';
  readonly frequency = new FakeParam(350);
  readonly Q = new FakeParam(1);
  readonly gain = new FakeParam(0);
}

class FakeAudioContext {
  static instances: FakeAudioContext[] = [];

  state: AudioContextState = 'suspended';
  currentTime = 0;
  sampleRate = 1000;
  readonly destination = new FakeNode();
  readonly nodes: FakeNode[] = [];
  readonly gains: FakeGainNode[] = [];
  readonly oscillators: FakeOscillatorNode[] = [];
  readonly sources: FakeBufferSourceNode[] = [];
  readonly resume = vi.fn(() => {
    this.state = 'running';
    return Promise.resolve();
  });
  readonly suspend = vi.fn(() => {
    this.state = 'suspended';
    return Promise.resolve();
  });
  readonly close = vi.fn(() => {
    this.state = 'closed';
    return Promise.resolve();
  });

  constructor() {
    FakeAudioContext.instances.push(this);
  }

  private track<T extends FakeNode>(node: T): T {
    this.nodes.push(node);
    return node;
  }

  createGain(): FakeGainNode {
    const node = this.track(new FakeGainNode());
    this.gains.push(node);
    return node;
  }

  createBiquadFilter(): FakeBiquadFilterNode {
    return this.track(new FakeBiquadFilterNode());
  }

  createOscillator(): FakeOscillatorNode {
    const node = this.track(new FakeOscillatorNode());
    this.oscillators.push(node);
    return node;
  }

  createBufferSource(): FakeBufferSourceNode {
    const node = this.track(new FakeBufferSourceNode());
    this.sources.push(node);
    return node;
  }

  createBuffer(
    numberOfChannels: number,
    length: number,
    sampleRate: number,
  ): FakeAudioBuffer {
    return new FakeAudioBuffer(numberOfChannels, length, sampleRate);
  }
}

function installAudioContext(): void {
  FakeAudioContext.instances = [];
  vi.stubGlobal('AudioContext', FakeAudioContext);
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  FakeAudioContext.instances = [];
});

describe('focus synth presets', () => {
  it('exposes the five procedural presets with brown as the default', () => {
    expect(SYNTH_PRESETS.map((preset) => preset.id)).toEqual([
      'brown',
      'pink',
      'rain',
      'pad',
      'pulse',
    ]);
    expect(DEFAULT_SYNTH_PRESET).toBe('brown');
    expect(isSynthPresetId('brown')).toBe(true);
    expect(isSynthPresetId('other')).toBe(false);
    expect(getSynthPreset('unknown').id).toBe('brown');
  });
});

describe('createFocusSynth', () => {
  it('hands back false and stays safe when AudioContext is unavailable', () => {
    vi.stubGlobal('AudioContext', undefined);
    const synth = createFocusSynth();

    expect(synth.start('brown', 0.5)).toBe(false);
    expect(() => synth.setVolume(0.2)).not.toThrow();
    expect(() => synth.stop()).not.toThrow();
  });

  it('hands back false when the AudioContext constructor refuses to start', () => {
    class BlockedAudioContext {
      constructor() {
        throw new Error('audio blocked');
      }
    }
    vi.stubGlobal('AudioContext', BlockedAudioContext);
    const synth = createFocusSynth();

    expect(synth.start('pink', 0.5)).toBe(false);
    expect(() => synth.stop()).not.toThrow();
  });

  it('starts a voice, ramps volume and fully tears down on stop', () => {
    vi.useFakeTimers();
    installAudioContext();

    const synth = createFocusSynth();
    expect(synth.start('pad', 0.4)).toBe(true);

    const ctx = FakeAudioContext.instances[0];
    expect(ctx).toBeDefined();
    expect(ctx!.resume).toHaveBeenCalledTimes(1);
    expect(ctx!.gains.length).toBeGreaterThan(1);
    expect(ctx!.oscillators.length).toBeGreaterThan(0);

    const master = ctx!.gains[0];
    expect(master).toBeDefined();
    expect(
      master!.gain.events.some(
        (event) =>
          event.method === 'linearRampToValueAtTime' && Math.abs(event.value - 0.4) < 1e-9,
      ),
    ).toBe(true);

    synth.setVolume(0.8);
    expect(
      master!.gain.events.some(
        (event) =>
          event.method === 'linearRampToValueAtTime' && Math.abs(event.value - 0.8) < 1e-9,
      ),
    ).toBe(true);

    synth.stop();
    expect(ctx!.close).not.toHaveBeenCalled();
    for (const osc of ctx!.oscillators) expect(osc.stoppedAt).not.toBeNull();

    vi.advanceTimersByTime(500);
    expect(ctx!.close).toHaveBeenCalledTimes(1);
    expect(ctx!.nodes.every((node) => node.disconnected)).toBe(true);
  });

  it('crossfades and retires the previous voice when switching presets', () => {
    vi.useFakeTimers();
    installAudioContext();

    const synth = createFocusSynth();
    expect(synth.start('brown', 0.6)).toBe(true);
    const ctx = FakeAudioContext.instances[0]!;
    const firstSource = ctx.sources[0]!;
    expect(firstSource.stoppedAt).toBeNull();

    expect(synth.start('rain', 0.6)).toBe(true);
    expect(FakeAudioContext.instances).toHaveLength(1);
    expect(firstSource.stoppedAt).not.toBeNull();
    expect(ctx.sources.length).toBeGreaterThan(1);

    vi.advanceTimersByTime(500);
    expect(firstSource.disconnected).toBe(true);
    expect(ctx.close).not.toHaveBeenCalled();
  });

  it('builds a fresh context after stop and ignores stop when never started', () => {
    vi.useFakeTimers();
    installAudioContext();

    const idle = createFocusSynth();
    expect(() => idle.stop()).not.toThrow();

    const synth = createFocusSynth();
    expect(synth.start('pulse', 0.5)).toBe(true);
    synth.stop();
    vi.advanceTimersByTime(500);

    expect(synth.start('brown', 0.5)).toBe(true);
    expect(FakeAudioContext.instances).toHaveLength(2);
    synth.stop();
    vi.advanceTimersByTime(500);
    expect(FakeAudioContext.instances[1]!.close).toHaveBeenCalledTimes(1);
  });
});
