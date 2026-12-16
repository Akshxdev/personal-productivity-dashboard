import { useEffect, useReducer, useRef } from 'react';
import {
  SegmentedControl,
  SegmentedControlItem,
} from '@ui-sdk/react/segmented-control';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectLabel,
  SelectTrigger,
  SelectValue,
} from '@ui-sdk/react/select';
import { Icon } from '../ui/Icon';
import { FieldHint } from '../app/FieldHint';
import { createFocusSynth, type FocusSynth } from './focusSynth';
import {
  SITE_URL,
  STATIONS,
  SYNTH_STATIONS,
  browserOnline,
  browserStorage,
  clampVolume,
  initialRadioState,
  isActive,
  isPlayButtonDisabled,
  radioReducer,
  readPrefs,
  streamUrl,
  writePrefs,
  type RadioSource,
  type RadioState,
} from './radio';
import './RadioPlayer.css';

/**
 * The Radio: two sources, silent until a person asks for sound.
 *
 * Focus Synth is generated on-device with the Web Audio API, so it needs no
 * network and makes zero requests. Nightride FM is a plain `Audio` element
 * pointed at the station's mp3; it is created only after a person chooses
 * Nightride FM and presses Play. Three rules shape the code:
 *
 * 1. No request before a press. The `Audio` element is created on the press,
 *    it is given a `src` only while a request is wanted, and dropping the
 *    source on pause closes the connection. Loading the page is silent.
 * 2. A failure is a state, not a spin. `play()` rejecting, the element
 *    erroring or a missing AudioContext lands on `unavailable` with a Retry
 *    button; nothing retries on a timer, and coming back online does not
 *    resume playback.
 * 3. Switching source stops the prior audio cleanly. Nightride FM never loads
 *    on the source switch alone; the person presses Play.
 *
 * The shell mounts `<RadioPlayer />` in the right rail; it needs no props.
 *
 * DOM contract, for the shell and for tests:
 *
 *   section.radio[data-state="off|tuning|playing|unavailable|offline"]
 *                [data-source="offline|nightride"]
 *                [aria-label="Radio"]
 *     span.radio-status[role="status"]            playing | live | tuning |
 *                                                 offline | stream unavailable
 *     a.radio-credit[href][rel=noopener noreferrer]   nightride.fm
 *     span.radio-credit.radio-credit-local        local synth
 *     div.radio-source-group [role=radiogroup]    Focus synth | Nightride FM
 *     div.radio-controls                          row 3: play + station picker
 *       button.radio-play[aria-pressed][disabled] "Play" | "Pause"
 *       button.radio-station[role=combobox]       the SDK Select trigger,
 *          > span[data-slot=select-value]          showing the active label
 *          > span.radio-caret[aria-hidden]
 *     div.radio-volume                            row 4: its own full-width row
 *       span.radio-volume-label[aria-hidden]      "VOL"
 *       input.radio-slider[type=range][aria-label="Volume"]
 *       span.radio-percent[aria-hidden]           "65%"
 *       p.keyboard-hint#radio-volume-keys         screen-reader hint
 *     button.radio-retry                          only when unavailable
 */

const NIGHTRIDE_ITEMS = STATIONS.map((station) => ({
  value: station.id,
  label: station.label,
}));
const SYNTH_ITEMS = SYNTH_STATIONS.map((station) => ({
  value: station.id,
  label: station.label,
}));

export interface RadioViewProps {
  readonly state: RadioState;
  readonly onPlay: () => void;
  readonly onPause: () => void;
  readonly onRetry: () => void;
  readonly onStation: (station: string) => void;
  readonly onSynth?: (synthId: string) => void;
  readonly onSource?: (source: RadioSource) => void;
  readonly onVolume: (volume: number) => void;
}

/**
 * Every state as markup: off, tuning, playing, unavailable and offline. It
 * takes no decisions, so the states can be read from a plain render.
 */
export function RadioView({
  state,
  onPlay,
  onPause,
  onRetry,
  onStation,
  onSynth,
  onSource,
  onVolume,
}: RadioViewProps) {
  const active = isActive(state);
  const offline = !state.online;
  const local = state.source === 'offline';
  const failed = state.status === 'unavailable';

  const dataState = local
    ? state.status === 'off' && offline
      ? 'offline'
      : state.status
    : offline
      ? 'offline'
      : state.status;

  const status = local
    ? failed
      ? 'stream unavailable'
      : state.status === 'tuning'
        ? 'tuning'
        : state.status === 'playing'
          ? 'playing'
          : offline
            ? 'offline'
            : ''
    : offline
      ? 'offline'
      : failed
        ? 'stream unavailable'
        : state.status === 'tuning'
          ? 'tuning'
          : state.status === 'playing'
            ? 'live'
            : '';

  const synthItems = SYNTH_ITEMS;
  const stationItems = NIGHTRIDE_ITEMS;
  const activeValue = local ? state.synthId : state.station;

  return (
    <section
      className="radio"
      data-state={dataState}
      data-source={state.source}
      aria-label="Radio"
    >
      <span className="radio-line">
        <span className="radio-name">
          <Icon name="radio" size={16} />
          <span className="radio-name-text">Radio</span>
          <span className="radio-bars" aria-hidden="true">
            <span
              className={
                state.status === 'playing' ? 'radio-bar motion-radio-bar' : 'radio-bar'
              }
            />
            <span
              className={
                state.status === 'playing' ? 'radio-bar motion-radio-bar' : 'radio-bar'
              }
            />
            <span
              className={
                state.status === 'playing' ? 'radio-bar motion-radio-bar' : 'radio-bar'
              }
            />
          </span>
        </span>
        <span className="radio-status mono" role="status" aria-live="polite">
          {status}
        </span>
        {local ? (
          <span className="radio-credit radio-credit-local">local synth</span>
        ) : (
          <a
            className="radio-credit"
            href={SITE_URL}
            target="_blank"
            rel="noopener noreferrer"
          >
            nightride.fm<span className="visually-hidden"> (opens in a new tab)</span>
          </a>
        )}
      </span>

      <SegmentedControl
        aria-label="Audio source"
        className="radio-source-group"
        value={state.source}
        onValueChange={(next) => {
          if (next === 'offline' || next === 'nightride') onSource?.(next);
        }}
      >
        <SegmentedControlItem className="radio-source-item" value="offline">
          Focus synth
        </SegmentedControlItem>
        <SegmentedControlItem className="radio-source-item" value="nightride">
          Nightride FM
        </SegmentedControlItem>
      </SegmentedControl>

      <div className="radio-controls">
        <button
          type="button"
          className="radio-play"
          aria-pressed={active}
          disabled={isPlayButtonDisabled(state)}
          onClick={active ? onPause : onPlay}
        >
          <Icon name={active ? 'pause' : 'play'} size={16} />
          <span>{active ? 'Pause' : 'Play'}</span>
        </button>
        <Select
          value={activeValue}
          items={local ? synthItems : stationItems}
          onValueChange={(value) => {
            if (typeof value !== 'string') return;
            if (local) onSynth?.(value);
            else onStation(value);
          }}
        >
          <SelectLabel className="radio-label visually-hidden">
            {local ? 'Sound' : 'Station'}
          </SelectLabel>
          <SelectTrigger className="radio-station">
            <SelectValue />
            <span className="radio-caret" aria-hidden="true">
              ▾
            </span>
          </SelectTrigger>
          <SelectContent className="radio-stations">
            {local
              ? SYNTH_STATIONS.map((station) => (
                  <SelectItem key={station.id} value={station.id}>
                    {station.label}
                  </SelectItem>
                ))
              : STATIONS.map((station) => (
                  <SelectItem key={station.id} value={station.id}>
                    {station.label}
                  </SelectItem>
                ))}
          </SelectContent>
        </Select>
      </div>

      <div className="radio-volume">
        <span className="radio-volume-label" aria-hidden="true">
          VOL
        </span>
        <input
          className="radio-slider"
          type="range"
          min={0}
          max={1}
          step={0.01}
          aria-describedby="radio-volume-keys"
          value={state.volume}
          aria-label="Volume"
          onChange={(event) => onVolume(clampVolume(Number(event.currentTarget.value)))}
        />
        <span className="radio-percent mono" aria-hidden="true">
          {Math.round(state.volume * 100)}%
        </span>
        <FieldHint id="radio-volume-keys">
          Arrow keys turn it down and up. Esc leaves the slider.
        </FieldHint>
      </div>

      {failed ? (
        <span className="radio-foot">
          <button
            type="button"
            className="radio-retry"
            onClick={onRetry}
            disabled={!local && offline}
          >
            Retry
          </button>
        </span>
      ) : null}
    </section>
  );
}

export function RadioPlayer() {
  const [state, dispatch] = useReducer(radioReducer, undefined, () =>
    initialRadioState(browserOnline(), readPrefs(browserStorage())),
  );

  const audio = useRef<HTMLAudioElement | null>(null);
  const synth = useRef<FocusSynth | null>(null);

  // The network state is the page's, not the player's: one set of listeners,
  // read once on mount so a page opened offline says so immediately.
  useEffect(() => {
    const sync = () => dispatch({ type: navigator.onLine ? 'online' : 'offline' });
    sync();
    window.addEventListener('online', sync);
    window.addEventListener('offline', sync);
    return () => {
      window.removeEventListener('online', sync);
      window.removeEventListener('offline', sync);
    };
  }, []);

  // Source, sound, station and volume are a preference; `playing` is written
  // but never read back (see `parsePrefs`), because the page must not start
  // on its own.
  useEffect(() => {
    writePrefs(browserStorage(), state);
  }, [state.source, state.synthId, state.station, state.volume, state.status]);

  // Offline Focus Synth: start on Play or on a soundscape switch (crossfade).
  // It never checks the network; a missing AudioContext lands on unavailable.
  useEffect(() => {
    if (state.source !== 'offline' || !isActive(state)) return;
    const engine = synth.current ?? (synth.current = createFocusSynth());
    const ok = engine.start(state.synthId, state.volume);
    if (!ok) dispatch({ type: 'failed' });
  }, [state.source, state.synthId, state.status]);

  // Stop the synth on Pause, on switching to Nightride FM, or on failure.
  useEffect(() => {
    if (state.source === 'offline' && isActive(state)) return;
    synth.current?.stop();
  }, [state.source, state.status]);

  // Volume ramps on both engines without restarting the loop or stream.
  useEffect(() => {
    synth.current?.setVolume(state.volume);
    if (audio.current) audio.current.volume = state.volume;
  }, [state.volume]);

  // The only place a network audio request starts. `source` is null unless a
  // press put the Nightride player in `tuning`/`playing`, so the element never
  // has a `src` on load.
  const active = isActive(state);
  const source =
    state.source === 'nightride' && active ? streamUrl(state.station) : null;

  useEffect(() => {
    if (source === null) return;
    const element = audio.current ?? new Audio();
    audio.current = element;
    element.preload = 'none';
    element.volume = state.volume;
    if (element.src !== source) {
      element.pause();
      element.src = source;
      element.load();
    }

    let live = true;
    const onError = () => {
      if (live) dispatch({ type: 'failed' });
    };
    element.addEventListener('error', onError);
    element.play().then(
      () => {
        if (live) dispatch({ type: 'started' });
      },
      () => {
        // Autoplay policy, a blocked host, a dead stream: the same answer.
        if (live) dispatch({ type: 'failed' });
      },
    );
    return () => {
      live = false;
      element.removeEventListener('error', onError);
    };
  }, [source]);

  // Pause closes the connection instead of leaving the stream warm. A `load()`
  // with no source makes no request.
  useEffect(() => {
    if (source !== null) return;
    const element = audio.current;
    if (!element) return;
    element.pause();
    element.removeAttribute('src');
    element.load();
  }, [source]);

  // Leaving the rail (a view change, a remount) must not leave audio playing.
  useEffect(() => {
    return () => {
      const engine = synth.current;
      synth.current = null;
      engine?.stop();
      const element = audio.current;
      audio.current = null;
      if (!element) return;
      element.pause();
      element.removeAttribute('src');
      element.load();
    };
  }, []);

  return (
    <RadioView
      state={state}
      onPlay={() => dispatch({ type: 'play' })}
      onPause={() => dispatch({ type: 'pause' })}
      onRetry={() => dispatch({ type: 'retry' })}
      onStation={(station) => dispatch({ type: 'station', station })}
      onSynth={(synthId) => dispatch({ type: 'synth', synthId })}
      onSource={(next) => dispatch({ type: 'source', source: next })}
      onVolume={(volume) => dispatch({ type: 'volume', volume })}
    />
  );
}
