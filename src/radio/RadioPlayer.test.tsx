import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { RadioPlayer, RadioView } from './RadioPlayer';
import {
  DEFAULT_SOURCE,
  DEFAULT_STATION,
  DEFAULT_SYNTH,
  DEFAULT_VOLUME,
  RADIO_STORAGE_KEY,
  SITE_URL,
  STATIONS,
  STREAM_ORIGIN,
  SYNTH_STATIONS,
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
 * The Radio has one hard promise — no request and no sound before a person
 * presses Play — and two sources that never confuse their rules:
 * Focus Synth works offline with zero network, Nightride FM streams only on
 * demand and drops cleanly when the network goes away.
 *
 * The page has no DOM test environment (no jsdom, and the repository takes no
 * new dependency for one), so the interaction path is covered the way it is
 * built: pure reducer + storage rules, the synth's own mocked Web Audio test,
 * and the states read back from a plain server render.
 */

function view(state: RadioState): string {
  return renderToStaticMarkup(
    <RadioView
      state={state}
      onPlay={() => undefined}
      onPause={() => undefined}
      onRetry={() => undefined}
      onStation={() => undefined}
      onSynth={() => undefined}
      onSource={() => undefined}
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

    // The first paint is silent and local: no stream host, no Audio element,
    // no network-backed credit over a synth that never touches the network.
    expect(html).not.toContain(STREAM_ORIGIN);
    expect(html).not.toContain('<audio');
    expect(html).not.toContain('audio/mpeg');
    expect(html).toContain('local synth');
    expect(html).not.toContain('href="https://nightride.fm"');
    expect(html).toContain('aria-pressed="false"');
    expect(html).toContain('Brown Noise');
    expect(html).toContain('data-state="off"');
    expect(html).toContain('data-source="offline"');
    expect(html).toContain('Focus synth');
    expect(html).toContain('Nightride FM');
  });

  it('exposes the controls the shell mounts: source tabs, play, selector, volume', () => {
    const html = view(initialRadioState(true));

    expect(html).toContain('aria-label="Radio"');
    expect(html).toContain('aria-label="Audio source"');
    expect(html).toContain('role="radio"');
    expect(html).toContain('Focus synth');
    expect(html).toContain('Nightride FM');
    expect(html).toContain('type="button"');
    expect(html).toContain('aria-pressed="false"');
    expect(html).toContain('aria-label="Volume"');
    expect(html).toContain('type="range"');
    expect(html).toContain('role="status"');
    expect(html).toContain('local synth');
    // Volume sits on its own row below the play/station controls, with a quiet
    // cue on the left and the screen-reader key hint kept inside the row.
    expect(html).toContain('class="radio-volume"');
    expect(html).toContain('class="radio-volume-label"');
    expect(html).toContain('>VOL<');
    expect(html).toContain('aria-describedby="radio-volume-keys"');
    expect(html.indexOf('class="radio-controls"')).toBeLessThan(
      html.indexOf('class="radio-volume"'),
    );
  });

  it('uses the UI SDK select scoped to the active source', () => {
    const html = view(initialRadioState(true));

    expect(html).toContain('role="combobox"');
    expect(html).toContain('aria-haspopup="listbox"');
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain('aria-labelledby=');
    // The active source's label is visible: Sound for the synth, Station for
    // Nightride FM, so a bare dropdown never hides what it picks.
    expect(html).toContain('>Sound<');
    expect(html).toContain('radio-label');
    expect(html).toContain('data-slot="select-value"');
    expect(html).toContain('Brown Noise');
    // Offline items are the five synth sounds, not the seven live stations.
    expect(html).not.toContain('Chillsynth FM');

    const nightride = view(
      radioReducer(initialRadioState(true), { type: 'source', source: 'nightride' }),
    );
    expect(nightride).toContain('>Station<');
    expect(nightride).toContain('Chillsynth FM');
    expect(nightride).not.toContain('Brown Noise');
  });

  it('shows the Nightride FM attribution link only when Nightride FM is selected', () => {
    const nightride = view(
      radioReducer(initialRadioState(true), { type: 'source', source: 'nightride' }),
    );

    expect(nightride).toContain(`href="${SITE_URL}"`);
    expect(nightride).toContain('rel="noopener noreferrer"');
    expect(nightride).toContain('target="_blank"');
    expect(nightride).toContain('nightride.fm');
    expect(nightride).not.toContain('local synth');
  });

  it('turns Play into a pressed Pause while the Focus synth plays', () => {
    const playing = reduce(initialRadioState(true), { type: 'play' });
    const html = view(playing);

    expect(playing.source).toBe('offline');
    expect(playing.status).toBe('playing');
    expect(html).toContain('data-state="playing"');
    expect(html).toContain('aria-pressed="true"');
    expect(html).toContain('>Pause<');
    expect(html).toContain('playing');
    expect(html).not.toContain('>live<');
  });

  it('turns Play into a pressed Pause while Nightride FM is live', () => {
    const playing = reduce(
      initialRadioState(true),
      { type: 'source', source: 'nightride' },
      { type: 'play' },
      { type: 'started' },
    );
    const html = view(playing);

    expect(playing.status).toBe('playing');
    expect(html).toContain('data-state="playing"');
    expect(html).toContain('aria-pressed="true"');
    expect(html).toContain('>Pause<');
    expect(html).toContain('live');
  });

  it('switches the station when the station changes while playing', () => {
    const playing = reduce(
      initialRadioState(true),
      { type: 'source', source: 'nightride' },
      { type: 'play' },
      { type: 'started' },
    );
    const before = streamUrl(playing.station);

    const changed = radioReducer(playing, { type: 'station', station: 'spacesynth' });
    const after = streamUrl(changed.station);

    expect(before).toBe(`${STREAM_ORIGIN}/chillsynth.mp3`);
    expect(after).toBe(`${STREAM_ORIGIN}/spacesynth.mp3`);
    expect(after).not.toBe(before);
    // The element is re-pointed: a fresh attempt, not a silent station swap.
    expect(changed.status).toBe('tuning');
    expect(view(changed)).toContain('Spacesynth FM');

    const restarted = radioReducer(changed, { type: 'started' });
    expect(restarted.status).toBe('playing');
    expect(streamUrl(restarted.station)).toBe(`${STREAM_ORIGIN}/spacesynth.mp3`);
  });

  it('changes station without starting anything while off', () => {
    const off = radioReducer(initialRadioState(true), { type: 'station', station: 'darksynth' });

    expect(off.station).toBe('darksynth');
    expect(off.status).toBe('off');
    const html = view(off);
    expect(html).toContain('data-state="off"');
    expect(html).not.toContain('data-state="tuning"');

    const nightrideOff = reduce(
      initialRadioState(true),
      { type: 'source', source: 'nightride' },
      { type: 'station', station: 'darksynth' },
    );
    expect(nightrideOff.status).toBe('off');
    expect(view(nightrideOff)).toContain('Darksynth');
  });

  it('switches synth sound without leaving the playing state', () => {
    const playing = reduce(initialRadioState(true), { type: 'play' });
    const changed = radioReducer(playing, { type: 'synth', synthId: 'rain' });

    expect(changed.source).toBe('offline');
    expect(changed.synthId).toBe('rain');
    expect(changed.status).toBe('playing');
    expect(view(changed)).toContain('Steady Rain');
    expect(view(changed)).toContain('data-state="playing"');

    expect(radioReducer(changed, { type: 'synth', synthId: 'evil' })).toBe(changed);
  });

  it('switching source while playing stops prior audio cleanly', () => {
    const synthPlaying = reduce(initialRadioState(true), { type: 'play' });
    const toNightride = radioReducer(synthPlaying, { type: 'source', source: 'nightride' });
    expect(toNightride.source).toBe('nightride');
    expect(toNightride.status).toBe('off');
    expect(isPlayButtonDisabled(toNightride)).toBe(false);

    const streamPlaying = reduce(
      toNightride,
      { type: 'play' },
      { type: 'started' },
    );
    const toSynth = radioReducer(streamPlaying, { type: 'source', source: 'offline' });
    expect(toSynth.source).toBe('offline');
    expect(toSynth.status).toBe('off');
    expect(toSynth.synthId).toBe(DEFAULT_SYNTH);
    expect(radioReducer(toNightride, { type: 'source', source: 'nightride' })).toBe(
      toNightride,
    );
  });

  it('shows "stream unavailable" with a Retry button, and does not retry by itself', () => {
    const tuning = reduce(
      initialRadioState(true),
      { type: 'source', source: 'nightride' },
      { type: 'play' },
    );
    const failed = radioReducer(tuning, { type: 'failed' });
    const html = view(failed);

    expect(failed.status).toBe('unavailable');
    expect(html).toContain('stream unavailable');
    expect(html).toContain('Retry');
    expect(html).toContain('data-state="unavailable"');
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

  it('lands on unavailable when the synth cannot start, and Retry works offline', () => {
    const playing = reduce(initialRadioState(true), { type: 'play' });
    const failed = radioReducer(playing, { type: 'failed' });
    const disabledByNetwork = radioReducer(failed, { type: 'offline' });

    expect(failed.status).toBe('unavailable');
    expect(view(failed)).toContain('stream unavailable');
    expect(view(failed)).toContain('Retry');
    expect(disabledByNetwork.status).toBe('unavailable');
    expect(disabledByNetwork.online).toBe(false);

    const retried = radioReducer(disabledByNetwork, { type: 'retry' });
    expect(retried.status).toBe('playing');
    expect(retried.online).toBe(false);
    expect(view(retried)).not.toContain('disabled');
  });

  it('treats a stream error mid-play as the same failure', () => {
    const playing = reduce(
      initialRadioState(true),
      { type: 'source', source: 'nightride' },
      { type: 'play' },
      { type: 'started' },
    );
    const failed = radioReducer(playing, { type: 'failed' });

    expect(failed.status).toBe('unavailable');
    expect(view(failed)).toContain('stream unavailable');
  });

  it('keeps Focus synth playable when the browser is offline', () => {
    const online = initialRadioState(true);
    const offline = radioReducer(online, { type: 'offline' });
    const html = view(offline);

    expect(offline.source).toBe('offline');
    expect(offline.online).toBe(false);
    expect(isPlayButtonDisabled(offline)).toBe(false);
    expect(html).toContain('data-state="offline"');
    expect(html).toContain('offline');
    expect(html).not.toContain('disabled');

    // Pressing Play while offline starts the local synth, not a network stream.
    const playing = radioReducer(offline, { type: 'play' });
    expect(playing.status).toBe('playing');
    expect(isPlayButtonDisabled(playing)).toBe(false);
    expect(view(playing)).toContain('data-state="playing"');
    expect(view(playing)).toContain('>Pause<');
    expect(view(playing)).toContain('playing');

    // Losing the network mid-play does not interrupt the synth; coming back
    // leaves it playing without restarting anything.
    const dropped = radioReducer(playing, { type: 'offline' });
    expect(dropped).toBe(playing);
    const back = radioReducer(playing, { type: 'online' });
    expect(back.online).toBe(true);
    expect(back.status).toBe('playing');
  });

  it('says offline and disables Nightride play, and never starts a request there', () => {
    const nightride = radioReducer(initialRadioState(true), {
      type: 'source',
      source: 'nightride',
    });
    const offline = radioReducer(nightride, { type: 'offline' });
    const html = view(offline);

    expect(offline.online).toBe(false);
    expect(isPlayButtonDisabled(offline)).toBe(true);
    expect(html).toContain('data-state="offline"');
    expect(html).toContain('offline');
    expect(html).toContain('disabled');

    // A press while offline is not an attempt, and a retry is not either.
    expect(radioReducer(offline, { type: 'play' })).toBe(offline);
    expect(radioReducer(offline, { type: 'retry' })).toBe(offline);

    // Losing the network stops Nightride playback; coming back does not
    // restart it.
    const playing = reduce(nightride, { type: 'play' }, { type: 'started' });
    const dropped = radioReducer(playing, { type: 'offline' });
    expect(dropped.status).toBe('off');
    expect(dropped.online).toBe(false);

    const back = radioReducer(dropped, { type: 'online' });
    expect(back.online).toBe(true);
    expect(back.status).toBe('off');
    expect(radioReducer(back, { type: 'started' })).toBe(back);
  });

  it('stops playback on pause and keeps the chosen sound and station', () => {
    const playing = reduce(initialRadioState(true), { type: 'play' });
    const paused = radioReducer(playing, { type: 'pause' });

    expect(paused.status).toBe('off');
    expect(paused.synthId).toBe(DEFAULT_SYNTH);
    expect(view(paused)).toContain('aria-pressed="false"');
    expect(view(paused)).toContain('data-state="off"');

    const nightridePlaying = reduce(
      initialRadioState(true),
      { type: 'source', source: 'nightride' },
      { type: 'play' },
      { type: 'started' },
    );
    const nightridePaused = radioReducer(nightridePlaying, { type: 'pause' });
    expect(nightridePaused.status).toBe('off');
    expect(nightridePaused.station).toBe(DEFAULT_STATION);
  });
});

describe('the station and synth lists and the one stream URL', () => {
  it('builds unique station paths under the Nightride FM host', () => {
    const urls = STATIONS.map((station) => streamUrl(station.id));
    for (const [index, station] of STATIONS.entries()) {
      expect(urls[index]).toBe(`${STREAM_ORIGIN}/${station.id}.mp3`);
    }
    expect(new Set(urls).size).toBe(STATIONS.length);
    expect(STATIONS[0]?.id).toBe(DEFAULT_STATION);
    expect(STATIONS.map((station) => station.id)).toEqual([
      'chillsynth',
      'nightride',
      'datawave',
      'spacesynth',
      'darksynth',
      'horrorsynth',
      'ebsm',
    ]);
  });

  it('keeps the five built-in synth stations in order', () => {
    expect(SYNTH_STATIONS.map((station) => station.id)).toEqual([
      'brown',
      'pink',
      'rain',
      'pad',
      'pulse',
    ]);
    expect(DEFAULT_SOURCE).toBe('offline');
    expect(DEFAULT_SYNTH).toBe('brown');
    expect(SYNTH_STATIONS[0]?.label).toBe('Brown Noise');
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
    expect(playerSource).toContain('synth.current?.stop()');
  });

  it('falls back to the default station for an id it does not know', () => {
    expect(streamUrl('../../elsewhere')).toBe(`${STREAM_ORIGIN}/${DEFAULT_STATION}.mp3`);
    expect(streamUrl('https://example.test/x.mp3')).toBe(
      `${STREAM_ORIGIN}/${DEFAULT_STATION}.mp3`,
    );
    expect(radioReducer(initialRadioState(true), { type: 'station', station: 'evil' }).station).toBe(
      DEFAULT_STATION,
    );
  });
});

describe('the saved preference', () => {
  it('writes source, synth, station, volume and playing under ppd.radio', () => {
    const storage = fakeStorage();
    writePrefs(storage, {
      source: 'nightride',
      synthId: 'rain',
      station: 'datawave',
      volume: 0.4,
      status: 'playing',
    });

    const raw = storage.data.get(RADIO_STORAGE_KEY);
    expect(RADIO_STORAGE_KEY).toBe('ppd.radio');
    expect(raw).toBeDefined();
    expect(JSON.parse(raw ?? '{}')).toEqual({
      source: 'nightride',
      synthId: 'rain',
      station: 'datawave',
      volume: 0.4,
      playing: true,
    });
  });

  it('never reads a stored playing flag back as true', () => {
    const storage = fakeStorage({
      [RADIO_STORAGE_KEY]: JSON.stringify({
        source: 'nightride',
        synthId: 'pad',
        station: 'ebsm',
        volume: 0.2,
        playing: true,
      }),
    });

    const prefs = readPrefs(storage);
    expect(prefs.source).toBe('nightride');
    expect(prefs.synthId).toBe('pad');
    expect(prefs.station).toBe('ebsm');
    expect(prefs.volume).toBe(0.2);
    expect(prefs.playing).toBe(false);

    const state = initialRadioState(true, prefs);
    expect(state.status).toBe('off');
    expect(state.station).toBe('ebsm');
    expect(state.volume).toBe(0.2);
    expect(view(state)).toContain('EBSM');

    const offlineStorage = fakeStorage({
      [RADIO_STORAGE_KEY]: JSON.stringify({
        source: 'offline',
        synthId: 'rain',
        volume: 0.3,
        playing: true,
      }),
    });
    const offlinePrefs = readPrefs(offlineStorage);
    expect(offlinePrefs.source).toBe('offline');
    expect(offlinePrefs.synthId).toBe('rain');
    expect(offlinePrefs.playing).toBe(false);
    const offlineState = initialRadioState(true, offlinePrefs);
    expect(offlineState.status).toBe('off');
    expect(view(offlineState)).toContain('Steady Rain');
  });

  it('loads legacy station/volume preferences cleanly on the offline default', () => {
    const legacy = parsePrefs(
      JSON.stringify({ station: 'ebsm', volume: 0.25, playing: true }),
    );

    expect(legacy).toEqual({
      source: DEFAULT_SOURCE,
      synthId: DEFAULT_SYNTH,
      station: 'ebsm',
      volume: 0.25,
      playing: false,
    });
    const state = initialRadioState(true, legacy);
    expect(state.source).toBe('offline');
    expect(state.station).toBe('ebsm');
    expect(state.status).toBe('off');
  });

  it('falls back to the defaults for a malformed or foreign value', () => {
    const fallback = {
      source: DEFAULT_SOURCE,
      synthId: DEFAULT_SYNTH,
      station: DEFAULT_STATION,
      volume: DEFAULT_VOLUME,
      playing: false,
    };

    expect(parsePrefs(null)).toEqual(fallback);
    expect(parsePrefs('')).toEqual(fallback);
    expect(parsePrefs('{')).toEqual(fallback);
    expect(parsePrefs('null')).toEqual(fallback);
    expect(parsePrefs('"chillsynth"')).toEqual(fallback);
    expect(parsePrefs(JSON.stringify({ station: 'elsewhere', volume: 'loud', playing: 'yes' }))).toEqual(
      fallback,
    );
    expect(
      parsePrefs(
        JSON.stringify({
          source: 'custom',
          synthId: 'evil',
          station: 42,
          volume: 0.5,
          playing: true,
        }),
      ),
    ).toEqual({
      source: DEFAULT_SOURCE,
      synthId: DEFAULT_SYNTH,
      station: DEFAULT_STATION,
      volume: 0.5,
      playing: false,
    });
  });

  it('clamps volume to 0..1 and ignores a non-number', () => {
    const state = initialRadioState(true);

    expect(clampVolume(-1)).toBe(0);
    expect(clampVolume(2)).toBe(1);
    expect(clampVolume(Number.NaN)).toBe(DEFAULT_VOLUME);
    expect(clampVolume('0.5')).toBe(DEFAULT_VOLUME);
    expect(radioReducer(state, { type: 'volume', volume: 2 }).volume).toBe(1);
    expect(radioReducer(state, { type: 'volume', volume: -3 }).volume).toBe(0);
    expect(radioReducer(state, { type: 'volume', volume: Number.NaN }).volume).toBe(
      DEFAULT_VOLUME,
    );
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
      source: DEFAULT_SOURCE,
      synthId: DEFAULT_SYNTH,
      station: DEFAULT_STATION,
      volume: DEFAULT_VOLUME,
      playing: false,
    });
    expect(() => writePrefs(hostile, initialRadioState(true))).not.toThrow();
    expect(readPrefs(null).station).toBe(DEFAULT_STATION);
  });

  it('serializes the playing flag from the status, not from a stale field', () => {
    const playing = reduce(
      initialRadioState(true),
      { type: 'source', source: 'nightride' },
      { type: 'play' },
      { type: 'started' },
    );
    const tuning = radioReducer(playing, { type: 'station', station: 'nightride' });
    const synthPlaying = reduce(initialRadioState(true), { type: 'play' });

    expect(JSON.parse(serializePrefs(playing)).playing).toBe(true);
    expect(JSON.parse(serializePrefs(synthPlaying)).playing).toBe(true);
    expect(JSON.parse(serializePrefs(tuning)).playing).toBe(false);
    expect(JSON.parse(serializePrefs(radioReducer(playing, { type: 'pause' }))).playing).toBe(false);
  });
});
