import { useEffect, useReducer, useRef } from 'react';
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
import {
  SITE_URL,
  STATIONS,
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
  type RadioState,
} from './radio';
import './RadioPlayer.css';

/**
 * The Radio: one stream, off until a person asks for it.
 *
 * The site refuses to be framed and sends no player we could embed, so this is
 * a plain `Audio` element pointed at the station's mp3. Three rules shape the
 * code:
 *
 * 1. No request before a press. The `Audio` element is created on the press,
 *    it is given a `src` only while a request is wanted, and dropping the
 *    source on pause closes the connection. Loading the page is silent.
 * 2. A failure is a state, not a spin. `play()` rejecting or the element
 *    erroring lands on `unavailable` with a Retry button; nothing retries on a
 *    timer, and coming back online does not resume playback.
 * 3. The station picker is the UI SDK's Select — combobox role, listbox popup,
 *    arrow keys, typeahead and dismissal are its work, not ours.
 *
 * The shell mounts `<RadioPlayer />` in the right rail; it needs no props.
 *
 * DOM contract, for the shell and for tests:
 *
 *   section.radio[data-state="off|tuning|playing|unavailable|offline"]
 *                                               [aria-label="Radio"]
 *     button.radio-play[aria-pressed][disabled]   "Play" | "Pause"
 *     span.radio-status[role="status"]            live | tuning | offline |
 *                                                 stream unavailable
 *     button.radio-station[role="combobox"]       the SDK Select trigger,
 *        > span[data-slot=select-value]            showing the station name
 *        > span.radio-caret[aria-hidden]
 *     input.radio-slider[type=range][aria-label="Volume"]
 *     span.radio-percent[aria-hidden]             "65%"
 *     button.radio-retry                          only when unavailable
 *     a.radio-credit[href][rel=noopener noreferrer]   nightride.fm
 */

const STATION_ITEMS = STATIONS.map((station) => ({ value: station.id, label: station.label }));

export interface RadioViewProps {
  readonly state: RadioState;
  readonly onPlay: () => void;
  readonly onPause: () => void;
  readonly onRetry: () => void;
  readonly onStation: (station: string) => void;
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
  onVolume,
}: RadioViewProps) {
  const active = isActive(state);
  const offline = !state.online;
  const failed = state.status === 'unavailable';
  const dataState = offline ? 'offline' : state.status;
  const status = offline
    ? 'offline'
    : failed
      ? 'stream unavailable'
      : state.status === 'tuning'
        ? 'tuning'
        : state.status === 'playing'
          ? 'live'
          : '';

  return (
    <section className="radio" data-state={dataState} aria-label="Radio">
      <span className="radio-line">
        <span className="radio-name">
          <Icon name="radio" size={16} />
          <span className="radio-name-text">Radio</span>
          <span className="radio-bars" aria-hidden="true">
            <span className={state.status === 'playing' ? 'radio-bar motion-radio-bar' : 'radio-bar'} />
            <span className={state.status === 'playing' ? 'radio-bar motion-radio-bar' : 'radio-bar'} />
            <span className={state.status === 'playing' ? 'radio-bar motion-radio-bar' : 'radio-bar'} />
          </span>
        </span>
        <span className="radio-status mono" role="status" aria-live="polite">
          {status}
        </span>
        <a className="radio-credit" href={SITE_URL} target="_blank" rel="noopener noreferrer">
          nightride.fm<span className="visually-hidden"> (opens in a new tab)</span>
        </a>
      </span>

      <span className="radio-controls">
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
          value={state.station}
          items={STATION_ITEMS}
          onValueChange={(value) => {
            if (typeof value === 'string') onStation(value);
          }}
        >
          <SelectLabel className="radio-label">Station</SelectLabel>
          <SelectTrigger className="radio-station">
            <SelectValue />
            <span className="radio-caret" aria-hidden="true">
              ▾
            </span>
          </SelectTrigger>
          <SelectContent className="radio-stations">
            {STATIONS.map((station) => (
              <SelectItem key={station.id} value={station.id}>
                {station.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>

        <span className="radio-volume">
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
        </span>
      </span>

      {failed ? (
        <span className="radio-foot">
          <button type="button" className="radio-retry" onClick={onRetry} disabled={offline}>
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
  const active = isActive(state);
  const source = active ? streamUrl(state.station) : null;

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

  // Station and volume are a preference; `playing` is written but never read
  // back (see `parsePrefs`), because the page must not start on its own.
  useEffect(() => {
    writePrefs(browserStorage(), state);
  }, [state.station, state.volume, state.status]);

  // The only place a request starts. `source` is null unless a press put the
  // player in `tuning`/`playing`, so the element never has a `src` on load.
  // Volume is read here once, when the element is made; its own effect below
  // keeps a later move of the slider from restarting the stream.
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

  useEffect(() => {
    if (!audio.current) return;
    audio.current.volume = state.volume;
  }, [state.volume]);

  // Leaving the rail (a view change, a remount) must not leave music playing.
  useEffect(() => {
    return () => {
      const element = audio.current;
      if (!element) return;
      element.pause();
      element.removeAttribute('src');
      element.load();
      audio.current = null;
    };
  }, []);

  return (
    <RadioView
      state={state}
      onPlay={() => dispatch({ type: 'play' })}
      onPause={() => dispatch({ type: 'pause' })}
      onRetry={() => dispatch({ type: 'retry' })}
      onStation={(station) => dispatch({ type: 'station', station })}
      onVolume={(volume) => dispatch({ type: 'volume', volume })}
    />
  );
}
