/**
 * The Radio's rules, kept apart from React.
 *
 * The Radio has two sources that stay honest about what needs the network:
 *
 * - `offline`: built-in Focus Synth soundscapes generated on-device with the
 *   Web Audio API. They make zero network requests and keep playing even when
 *   the browser reports `navigator.onLine === false`.
 * - `nightride`: free, ad-free HTTPS audio from Nightride FM. The stream is an
 *   `audio/mpeg` endpoint that a plain `Audio` element can play, loaded only
 *   after a person chooses Nightride FM and presses Play.
 *
 * This module owns the facts that must not drift apart:
 *
 * - which stations and synth sounds exist, and the only URL shape requested;
 * - what a saved preference is allowed to say (`playing` is never read back as
 *   true, because the page must not start sound on its own);
 * - the small state machine that decides whether a request may start, where
 *   losing the network stops Nightride FM but never the local synth;
 * - the one place the stream URL is built, so a corrupted preference cannot
 *   point the player at another host.
 *
 * Nothing here touches `window`, `Audio` or storage beyond the interface it is
 * handed, so the rules are testable without a DOM.
 */

import {
  DEFAULT_SYNTH_PRESET,
  SYNTH_PRESETS,
  isSynthPresetId,
  type SynthPresetId,
} from './focusSynth';

export interface Station {
  readonly id: string;
  readonly label: string;
}

/** Nightride FM free, ad-free HTTPS streams verified live with distinct stream endpoints. */
export const STATIONS: readonly Station[] = [
  { id: 'chillsynth', label: 'Chillsynth FM' },
  { id: 'nightride', label: 'Nightride FM' },
  { id: 'datawave', label: 'Datawave FM' },
  { id: 'spacesynth', label: 'Spacesynth FM' },
  { id: 'darksynth', label: 'Darksynth' },
  { id: 'horrorsynth', label: 'Horrorsynth' },
  { id: 'ebsm', label: 'EBSM' },
];

/** Built-in procedural Focus Synth soundscapes, playable with zero network. */
export const SYNTH_STATIONS: readonly Station[] = SYNTH_PRESETS.map((preset) => ({
  id: preset.id,
  label: preset.label,
}));

export type RadioSource = 'offline' | 'nightride';
export type SynthId = SynthPresetId;

export const DEFAULT_SOURCE: RadioSource = 'offline';
export const DEFAULT_SYNTH: SynthId = DEFAULT_SYNTH_PRESET;
export const DEFAULT_STATION = 'chillsynth';
export const DEFAULT_VOLUME = 0.65;
export const STREAM_ORIGIN = 'https://stream.nightride.fm';
export const SITE_URL = 'https://nightride.fm';

/** One key, one object: source, synth, station, volume and the playing flag. */
export const RADIO_STORAGE_KEY = 'ppd.radio';

export function isSource(value: unknown): value is RadioSource {
  return value === 'offline' || value === 'nightride';
}

export function isSynthId(value: unknown): value is SynthId {
  return isSynthPresetId(value);
}

export function isStation(id: unknown): id is string {
  return typeof id === 'string' && STATIONS.some((station) => station.id === id);
}

export function stationLabel(id: string): string {
  // The id itself is the honest fallback if the list ever loses an entry.
  return STATIONS.find((station) => station.id === id)?.label ?? id;
}

export function synthLabel(id: string): string {
  return SYNTH_STATIONS.find((station) => station.id === id)?.label ?? id;
}

/**
 * The only stream URL this app builds. An unknown id becomes the default
 * station rather than a path of the caller's choosing.
 */
export function streamUrl(station: string): string {
  const id = isStation(station) ? station : DEFAULT_STATION;
  return `${STREAM_ORIGIN}/${id}.mp3`;
}

export function clampVolume(volume: unknown): number {
  if (typeof volume !== 'number' || !Number.isFinite(volume)) return DEFAULT_VOLUME;
  return Math.min(1, Math.max(0, volume));
}

/* ---------- the state machine ---------- */

/**
 * `off` — nothing is playing. `tuning` — a stream request is in flight and has
 * not reported back (the local synth starts synchronously). `playing` — audio
 * is coming out. `unavailable` — it failed; no retry happens until a person
 * presses Retry.
 */
export type RadioStatus = 'off' | 'tuning' | 'playing' | 'unavailable';

export interface RadioState {
  readonly source: RadioSource;
  readonly synthId: string;
  readonly station: string;
  readonly volume: number;
  readonly status: RadioStatus;
  readonly online: boolean;
}

export type RadioAction =
  | { readonly type: 'play' }
  | { readonly type: 'pause' }
  | { readonly type: 'started' }
  | { readonly type: 'failed' }
  | { readonly type: 'retry' }
  | { readonly type: 'station'; readonly station: string }
  | { readonly type: 'synth'; readonly synthId: string }
  | { readonly type: 'source'; readonly source: RadioSource }
  | { readonly type: 'volume'; readonly volume: number }
  | { readonly type: 'online' }
  | { readonly type: 'offline' };

export interface RadioPrefs {
  readonly source: RadioSource;
  readonly synthId: string;
  readonly station: string;
  readonly volume: number;
  /** Stored for completeness, never honoured: load always starts off. */
  readonly playing: boolean;
}

export function defaultPrefs(): RadioPrefs {
  return {
    source: DEFAULT_SOURCE,
    synthId: DEFAULT_SYNTH,
    station: DEFAULT_STATION,
    volume: DEFAULT_VOLUME,
    playing: false,
  };
}

export function initialRadioState(
  online: boolean,
  prefs: RadioPrefs = defaultPrefs(),
): RadioState {
  return {
    source: isSource(prefs.source) ? prefs.source : DEFAULT_SOURCE,
    synthId: isSynthId(prefs.synthId) ? prefs.synthId : DEFAULT_SYNTH,
    station: isStation(prefs.station) ? prefs.station : DEFAULT_STATION,
    volume: clampVolume(prefs.volume),
    status: 'off',
    online,
  };
}

/** A request is in flight, or audio is coming out. */
export function isActive(state: RadioState): boolean {
  return state.status === 'tuning' || state.status === 'playing';
}

/** The play/pause button is the way in and out of playback; Retry is separate. */
export function isPlayButtonDisabled(state: RadioState): boolean {
  if (state.source === 'offline') return state.status === 'unavailable';
  return !state.online || state.status === 'unavailable';
}

export function radioReducer(state: RadioState, action: RadioAction): RadioState {
  switch (action.type) {
    case 'play':
      // Nothing starts except a press. The offline synth needs no network; a
      // Nightride stream only starts while the page believes it is online.
      if (state.status !== 'off') return state;
      if (state.source === 'offline') return { ...state, status: 'playing' };
      if (!state.online) return state;
      return { ...state, status: 'tuning' };

    case 'retry':
      if (state.status !== 'unavailable') return state;
      if (state.source === 'offline') return { ...state, status: 'playing' };
      if (!state.online) return state;
      return { ...state, status: 'tuning' };

    case 'pause':
      // Pausing only applies to something that is playing or trying to. The
      // error state is left by Retry, not by Pause.
      if (!isActive(state)) return state;
      return { ...state, status: 'off' };

    case 'started':
      if (state.status !== 'tuning') return state;
      return { ...state, status: 'playing' };

    case 'failed':
      // A rejection, a missing AudioContext or a stream error ends the
      // attempt. There is no timer and no backoff loop: the next request is a
      // person pressing Retry.
      if (state.status !== 'tuning' && state.status !== 'playing') return state;
      return { ...state, status: 'unavailable' };

    case 'station': {
      if (!isStation(action.station) || action.station === state.station) return state;
      // Changing the station while a Nightride stream plays re-points the
      // same audio element, so the new stream starts as a fresh attempt.
      return {
        ...state,
        station: action.station,
        status:
          state.source === 'nightride' && isActive(state) ? 'tuning' : state.status,
      };
    }

    case 'synth': {
      if (!isSynthId(action.synthId) || action.synthId === state.synthId) return state;
      // The synth crossfades to the new preset while playing; while off this
      // only remembers the preference.
      return { ...state, synthId: action.synthId };
    }

    case 'source': {
      if (!isSource(action.source) || action.source === state.source) return state;
      // Switching source stops the prior audio cleanly; the new source waits
      // for an explicit Play, and Nightride FM never loads on the switch.
      return { ...state, source: action.source, status: 'off' };
    }

    case 'volume': {
      const volume = clampVolume(action.volume);
      if (volume === state.volume) return state;
      return { ...state, volume };
    }

    case 'online':
      return state.online ? state : { ...state, online: true };

    case 'offline':
      if (!state.online) return state;
      // Losing the network ends Nightride FM playback; the on-device synth
      // keeps playing uninterrupted. Coming back does not resume a stream.
      if (state.source === 'offline') return { ...state, online: false };
      return { ...state, online: false, status: 'off' };
  }
}

/* ---------- the saved preference ---------- */

/**
 * What may be read back. A malformed value, a foreign station or synth id or
 * a volume outside 0..1 becomes the default; `playing` is always false.
 * Legacy `{ station, volume, playing }` objects load their station and volume
 * and fall back to the default offline source and synth.
 */
export function parsePrefs(raw: string | null | undefined): RadioPrefs {
  const fallback = defaultPrefs();
  if (!raw) return fallback;

  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return fallback;
  }
  if (typeof value !== 'object' || value === null) return fallback;

  const record = value as Record<string, unknown>;
  return {
    source: isSource(record.source) ? record.source : fallback.source,
    synthId: isSynthId(record.synthId) ? record.synthId : fallback.synthId,
    station: isStation(record.station) ? record.station : fallback.station,
    volume: clampVolume(record.volume),
    playing: false,
  };
}

export type RadioPrefSnapshot = Pick<
  RadioState,
  'source' | 'synthId' | 'station' | 'volume' | 'status'
>;

export function serializePrefs(state: RadioPrefSnapshot): string {
  return JSON.stringify({
    source: state.source,
    synthId: state.synthId,
    station: state.station,
    volume: state.volume,
    playing: state.status === 'playing',
  });
}

/** The slice of `Storage` this module needs, so a test can hand it a fake. */
export interface PrefStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export function readPrefs(storage: PrefStorage | null): RadioPrefs {
  if (!storage) return defaultPrefs();
  try {
    return parsePrefs(storage.getItem(RADIO_STORAGE_KEY));
  } catch {
    return defaultPrefs();
  }
}

/** Best effort: a blocked or full store must not break playback. */
export function writePrefs(storage: PrefStorage | null, state: RadioPrefSnapshot): void {
  if (!storage) return;
  try {
    storage.setItem(RADIO_STORAGE_KEY, serializePrefs(state));
  } catch {
    // Private mode, a full quota, a blocked origin: audio still plays.
  }
}

/** `localStorage`, or nothing where the browser refuses to hand it over. */
export function browserStorage(): PrefStorage | null {
  if (typeof window === 'undefined') return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

/**
 * The page's first answer about the network, before any event has fired. A
 * runtime without `onLine` is treated as online: better to offer Play and
 * report one failed attempt than to hide the player behind a guess.
 */
export function browserOnline(): boolean {
  if (typeof navigator === 'undefined' || typeof navigator.onLine !== 'boolean') return true;
  return navigator.onLine;
}
