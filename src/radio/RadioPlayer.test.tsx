import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { RadioPlayer, RadioView } from './RadioPlayer';
import {
  DEFAULT_STATION,
  DEFAULT_VOLUME,
  RADIO_STORAGE_KEY,
  STATIONS,
  STREAM_ORIGIN,
  clampVolume,
  initialRadioState,
  isPlayButtonDisabled,
  parsePrefs,
  radioReducer,
  readPrefs,
  serializePrefs,
  streamUrl,
  writePrefs,
  type PrefStorage,
  type RadioAction,
  type RadioState,
} from './radio';

/**
 * The Radio has one hard promise — no request before a person presses Play —
 * and three states it must never confuse: tuning, playing, unavailable.
 *
 * The page has no DOM test environment (no jsdom, and the repository takes no
 * new dependency for one), so the interaction path is covered the way it is
 * built: a pure reducer plus the storage rules, and the states read back from a
 * plain server render. The audio element itself is created only inside the
 * effect that runs after a press, which is why the first render is provably
 * silent.
 */

function view(state: RadioState): string {
  return renderToStaticMarkup(
    <RadioView
      state={state}
      onPlay={() => undefined}
      onPause={() => undefined}
      onRetry={() => undefined}
      onStation={() => undefined}
      onVolume={() => undefined}
    />,
  );
}

function reduce(state: RadioState, ...actions: RadioAction[]): RadioState {
  return actions.reduce(radioReducer, state);
}

function fakeStorage(entries: Record<string, string> = {}): PrefStorage & {
  data: Map<string, string>;
} {
  const data = new Map(Object.entries(entries));
  return {
    data,
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => {
      data.set(key, value);
    },
  };
}

describe('RadioPlayer', () => {
  it('renders no audio element and no stream URL before a press', () => {
    const html = renderToStaticMarkup(<RadioPlayer />);

    // The attribution link is the only fluxfm.de the first paint may name.
    expect(html).not.toContain(STREAM_ORIGIN);
    expect(html).not.toContain('<audio');
    expect(html).not.toContain('audio/mpeg');
    expect(html).toContain('fluxfm.de');
    expect(html).toContain('aria-pressed="false"');
    expect(html).toContain('Chillhop · Lo-Fi');
    expect(html).toContain('data-state="off"');
  });

  it('exposes the controls the shell mounts: a pressed-state button, a named volume, a real link', () => {
    const html = view(initialRadioState(true));

    expect(html).toContain('aria-label="Radio"');
    expect(html).toContain('type="button"');
    expect(html).toContain('aria-pressed="false"');
    expect(html).toContain('aria-label="Volume"');
    expect(html).toContain('type="range"');
    expect(html).toContain('role="status"');
    expect(html).toContain('href="https://www.fluxfm.de"');
    expect(html).toContain('rel="noopener noreferrer"');
    expect(html).toContain('target="_blank"');
  });

  it('uses the UI SDK select for the station picker, not a hand-built popup', () => {
    const html = view(initialRadioState(true));

    expect(html).toContain('role="combobox"');
    expect(html).toContain('aria-haspopup="listbox"');
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain('aria-labelledby=');
    // The station's label is visible, not only in the accessibility tree: a
    // bare dropdown with a station name gives no clue what it picks.
    expect(html).toContain('>Station<');
    expect(html).toContain('radio-label');
    expect(html).not.toContain('visually-hidden">Station');
    // The selected station's label is the trigger's text.
    expect(html).toContain('data-slot="select-value"');
    expect(html).toContain('Chillhop · Lo-Fi');
  });

  it('turns Play into a pressed Pause while the stream is live', () => {
    const playing = reduce(initialRadioState(true), { type: 'play' }, { type: 'started' });
    const html = view(playing);

    expect(playing.status).toBe('playing');
    expect(html).toContain('data-state="playing"');
    expect(html).toContain('aria-pressed="true"');
    expect(html).toContain('>Pause<');
    expect(html).toContain('live');
  });

  it('switches the source when the station changes while playing', () => {
    const playing = reduce(initialRadioState(true), { type: 'play' }, { type: 'started' });
    const before = streamUrl(playing.station);

    const changed = radioReducer(playing, { type: 'station', station: 'chillout' });
    const after = streamUrl(changed.station);

    expect(before).toBe(`${STREAM_ORIGIN}/Chillhop/mp3-128/streams.fluxfm.de/`);
    expect(after).toBe(`${STREAM_ORIGIN}/chillout/mp3-128/streams.fluxfm.de/`);
    expect(after).not.toBe(before);
    // The element is re-pointed: a fresh attempt, not a silent station swap.
    expect(changed.status).toBe('tuning');
    expect(view(changed)).toContain('Chillout');

    const restarted = radioReducer(changed, { type: 'started' });
    expect(restarted.status).toBe('playing');
    expect(streamUrl(restarted.station)).toBe(`${STREAM_ORIGIN}/chillout/mp3-128/streams.fluxfm.de/`);
  });

  it('changes station without starting anything while off', () => {
    const off = radioReducer(initialRadioState(true), { type: 'station', station: 'yogasounds' });

    expect(off.station).toBe('yogasounds');
    expect(off.status).toBe('off');
    const html = view(off);
    expect(html).toContain('Ambient · Yoga');
    expect(html).toContain('data-state="off"');
    expect(html).not.toContain('data-state="tuning"');
  });

  it('shows "stream unavailable" with a Retry button, and does not retry by itself', () => {
    const tuning = radioReducer(initialRadioState(true), { type: 'play' });
    const failed = radioReducer(tuning, { type: 'failed' });
    const html = view(failed);

    expect(failed.status).toBe('unavailable');
    expect(html).toContain('stream unavailable');
    expect(html).toContain('Retry');
    expect(html).toContain('data-state="unavailable"');
    expect(html).toContain('disabled');
    // No spinner, no live region that promises progress.
    expect(html).not.toContain('progressbar');
    expect(html).not.toContain('aria-busy');
    expect(html).not.toContain('spinner');

    // Started and failed late events change nothing: the attempt is over.
    expect(radioReducer(failed, { type: 'started' })).toBe(failed);
    expect(radioReducer(failed, { type: 'failed' })).toBe(failed);
    expect(radioReducer(failed, { type: 'play' })).toBe(failed);
    expect(radioReducer(failed, { type: 'pause' })).toBe(failed);

    // One retry is one attempt; a second failure lands in the same place.
    const retried = radioReducer(failed, { type: 'retry' });
    expect(retried.status).toBe('tuning');
    expect(radioReducer(retried, { type: 'failed' }).status).toBe('unavailable');
  });

  it('treats a stream error mid-play as the same failure', () => {
    const playing = reduce(initialRadioState(true), { type: 'play' }, { type: 'started' });
    const failed = radioReducer(playing, { type: 'failed' });

    expect(failed.status).toBe('unavailable');
    expect(view(failed)).toContain('stream unavailable');
  });

  it('says offline and disables play, and never starts a request there', () => {
    const online = initialRadioState(true);
    const offline = radioReducer(online, { type: 'offline' });
    const html = view(offline);

    expect(offline.online).toBe(false);
    expect(isPlayButtonDisabled(offline)).toBe(true);
    expect(html).toContain('data-state="offline"');
    expect(html).toContain('offline');
    expect(html).toContain('disabled');

    // A press while offline is not an attempt, and a retry is not either.
    expect(radioReducer(offline, { type: 'play' })).toBe(offline);
    expect(radioReducer(offline, { type: 'retry' })).toBe(offline);

    // Losing the network stops playback; coming back does not restart it.
    const playing = reduce(online, { type: 'play' }, { type: 'started' });
    const dropped = radioReducer(playing, { type: 'offline' });
    expect(dropped.status).toBe('off');
    expect(dropped.online).toBe(false);

    const back = radioReducer(dropped, { type: 'online' });
    expect(back.online).toBe(true);
    expect(back.status).toBe('off');
    expect(radioReducer(back, { type: 'started' })).toBe(back);
  });

  it('stops playback on pause and keeps the station it was on', () => {
    const playing = reduce(initialRadioState(true), { type: 'play' }, { type: 'started' });
    const paused = radioReducer(playing, { type: 'pause' });

    expect(paused.status).toBe('off');
    expect(paused.station).toBe(DEFAULT_STATION);
    expect(view(paused)).toContain('aria-pressed="false"');
    expect(view(paused)).toContain('data-state="off"');
  });
});

describe('the station list and the one stream URL', () => {
  it('builds unique station paths under the FluxFM host', () => {
    const urls = STATIONS.map((station) => streamUrl(station.id));
    for (const [index, station] of STATIONS.entries()) {
      expect(urls[index]).toBe(`${STREAM_ORIGIN}/${station.id}/mp3-128/streams.fluxfm.de/`);
    }
    expect(new Set(urls).size).toBe(STATIONS.length);
    expect(STATIONS[0]?.id).toBe(DEFAULT_STATION);
  });

  it('pauses and reloads the audio element before switching station source', () => {
    const playerSource =
      (
        import.meta.glob('./RadioPlayer.tsx', {
          query: '?raw',
          import: 'default',
          eager: true,
        }) as Record<string, string>
      )['./RadioPlayer.tsx'] ?? '';
    expect(playerSource).toContain('element.pause()');
    expect(playerSource).toContain('element.load()');
  });

  it('falls back to the default station for an id it does not know', () => {
    expect(streamUrl('../../elsewhere')).toBe(`${STREAM_ORIGIN}/${DEFAULT_STATION}/mp3-128/streams.fluxfm.de/`);
    expect(streamUrl('https://example.test/x.mp3')).toBe(
      `${STREAM_ORIGIN}/${DEFAULT_STATION}/mp3-128/streams.fluxfm.de/`,
    );
    expect(radioReducer(initialRadioState(true), { type: 'station', station: 'evil' }).station).toBe(
      DEFAULT_STATION,
    );
  });
});

describe('the saved preference', () => {
  it('writes station, volume and playing under ppd.radio', () => {
    const storage = fakeStorage();
    writePrefs(storage, { station: 'lounge', volume: 0.4, status: 'playing' });

    const raw = storage.data.get(RADIO_STORAGE_KEY);
    expect(RADIO_STORAGE_KEY).toBe('ppd.radio');
    expect(raw).toBeDefined();
    expect(JSON.parse(raw ?? '{}')).toEqual({
      station: 'lounge',
      volume: 0.4,
      playing: true,
    });
  });

  it('never reads a stored playing flag back as true', () => {
    const storage = fakeStorage({
      [RADIO_STORAGE_KEY]: JSON.stringify({ station: 'xjazz', volume: 0.2, playing: true }),
    });

    const prefs = readPrefs(storage);
    expect(prefs.station).toBe('xjazz');
    expect(prefs.volume).toBe(0.2);
    expect(prefs.playing).toBe(false);

    const state = initialRadioState(true, prefs);
    expect(state.status).toBe('off');
    expect(state.station).toBe('xjazz');
    expect(state.volume).toBe(0.2);
    expect(view(state)).toContain('XJAZZ');
  });

  it('falls back to the defaults for a malformed or foreign value', () => {
    const fallback = { station: DEFAULT_STATION, volume: DEFAULT_VOLUME, playing: false };

    expect(parsePrefs(null)).toEqual(fallback);
    expect(parsePrefs('')).toEqual(fallback);
    expect(parsePrefs('{')).toEqual(fallback);
    expect(parsePrefs('null')).toEqual(fallback);
    expect(parsePrefs('"chillsynth"')).toEqual(fallback);
    expect(
      parsePrefs(JSON.stringify({ station: 'elsewhere', volume: 'loud', playing: 'yes' })),
    ).toEqual(fallback);
  });

  it('clamps volume to 0..1 and ignores a non-number', () => {
    const state = initialRadioState(true);

    expect(clampVolume(-1)).toBe(0);
    expect(clampVolume(2)).toBe(1);
    expect(clampVolume(Number.NaN)).toBe(DEFAULT_VOLUME);
    expect(clampVolume('0.5')).toBe(DEFAULT_VOLUME);
    expect(radioReducer(state, { type: 'volume', volume: 2 }).volume).toBe(1);
    expect(radioReducer(state, { type: 'volume', volume: -3 }).volume).toBe(0);
    expect(
      radioReducer(state, { type: 'volume', volume: Number.NaN }).volume,
    ).toBe(DEFAULT_VOLUME);
    expect(view(radioReducer(state, { type: 'volume', volume: 0.5 }))).toContain('50%');
  });

  it('survives a storage that refuses to write', () => {
    const hostile: PrefStorage = {
      getItem: () => {
        throw new Error('blocked');
      },
      setItem: () => {
        throw new Error('quota');
      },
    };

    expect(readPrefs(hostile)).toEqual({
      station: DEFAULT_STATION,
      volume: DEFAULT_VOLUME,
      playing: false,
    });
    expect(() => writePrefs(hostile, initialRadioState(true))).not.toThrow();
    expect(readPrefs(null).station).toBe(DEFAULT_STATION);
  });

  it('serializes the playing flag from the status, not from a stale field', () => {
    const playing = reduce(initialRadioState(true), { type: 'play' }, { type: 'started' });
    const tuning = radioReducer(playing, { type: 'station', station: 'clubsandwich' });

    expect(JSON.parse(serializePrefs(playing)).playing).toBe(true);
    expect(JSON.parse(serializePrefs(tuning)).playing).toBe(false);
    expect(JSON.parse(serializePrefs(radioReducer(playing, { type: 'pause' }))).playing).toBe(false);
  });
});
