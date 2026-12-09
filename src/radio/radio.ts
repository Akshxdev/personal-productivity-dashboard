/**
 * The Radio's rules, kept apart from React.
 *
 * The page streams from Nightride FM. Their site refuses to be framed
 * (`X-Frame-Options: DENY`), so there is no player to embed: the stream is an
 * `audio/mpeg` endpoint that a plain `Audio` element can play. This module owns
 * the four facts that must not drift apart:
 *
 * - which stations exist, and the only URL shape that may be requested;
 * - what a saved preference is allowed to say (`playing` is never read back as
 *   true, because the page must not start a stream on its own);
 * - the small state machine that decides whether a request may start;
 * - the one place the stream URL is built, so a corrupted preference cannot
 *   point the player at another host.
 *
 * Nothing here touches `window`, `Audio` or storage beyond the interface it is
 * handed, so the rules are testable without a DOM.
 */

export interface Station {
  readonly id: string;
  readonly label: string;
}

/** The public Icecast list, default station first. */
export const STATIONS: readonly Station[] = [
  { id: 'chillsynth', label: 'Chillsynth' },
  { id: 'darksynth', label: 'Darksynth' },
  { id: 'datawave', label: 'Datawave' },
  { id: 'ebsm', label: 'EBSM' },
  { id: 'horrorsynth', label: 'Horrorsynth' },
  { id: 'nightride', label: 'Nightride' },
  { id: 'rekt', label: 'Rekt' },
  { id: 'rektify', label: 'Rektify' },
  { id: 'rektory', label: 'Rektory' },
  { id: 'd-notive', label: 'D-Notive' },
];

export const DEFAULT_STATION = 'chillsynth';
export const DEFAULT_VOLUME = 0.65;
export const STREAM_ORIGIN = 'https://stream.nightride.fm';
export const SITE_URL = 'https://nightride.fm';

/** One key, one object: station, volume and the playing flag. */
export const RADIO_STORAGE_KEY = 'ppd.radio';

export function isStation(id: unknown): id is string {
  return typeof id === 'string' && STATIONS.some((station) => station.id === id);
}

export function stationLabel(id: string): string {
  // The id itself is the honest fallback if the list ever loses an entry.
  return STATIONS.find((station) => station.id === id)?.label ?? id;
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
 * `off` — nothing is requested. `tuning` — a request is in flight and has not
 * reported back. `playing` — the stream started. `unavailable` — it failed;
 * no retry happens until a person presses Retry.
 */
export type RadioStatus = 'off' | 'tuning' | 'playing' | 'unavailable';

export interface RadioState {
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
  | { readonly type: 'volume'; readonly volume: number }
  | { readonly type: 'online' }
  | { readonly type: 'offline' };

export interface RadioPrefs {
  readonly station: string;
  readonly volume: number;
  /** Stored for completeness, never honoured: load always starts off. */
  readonly playing: boolean;
}

export function defaultPrefs(): RadioPrefs {
  return { station: DEFAULT_STATION, volume: DEFAULT_VOLUME, playing: false };
}

export function initialRadioState(online: boolean, prefs: RadioPrefs = defaultPrefs()): RadioState {
  return {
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
  return !state.online || state.status === 'unavailable';
}

export function radioReducer(state: RadioState, action: RadioAction): RadioState {
  switch (action.type) {
    case 'play':
      // Nothing starts except a press, and only while the page believes it is
      // online. From `unavailable` the explicit Retry is the way back.
      if (!state.online || state.status !== 'off') return state;
      return { ...state, status: 'tuning' };

    case 'retry':
      if (!state.online || state.status !== 'unavailable') return state;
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
      // A rejection or a stream error ends the attempt. There is no timer and
      // no backoff loop: the next request is a person pressing Retry.
      if (state.status !== 'tuning' && state.status !== 'playing') return state;
      return { ...state, status: 'unavailable' };

    case 'station': {
      if (!isStation(action.station) || action.station === state.station) return state;
      // Changing the station while playing re-points the same audio element,
      // so the new stream starts as a fresh attempt.
      return {
        ...state,
        station: action.station,
        status: isActive(state) ? 'tuning' : state.status,
      };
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
      // Losing the network ends playback; coming back does not resume it.
      return { ...state, online: false, status: 'off' };
  }
}

/* ---------- the saved preference ---------- */

/**
 * What may be read back. A malformed value, a foreign station id or a volume
 * outside 0..1 becomes the default; `playing` is always false.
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
    station: isStation(record.station) ? record.station : fallback.station,
    volume: clampVolume(record.volume),
    playing: false,
  };
}

export function serializePrefs(state: Pick<RadioState, 'station' | 'volume' | 'status'>): string {
  return JSON.stringify({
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
export function writePrefs(
  storage: PrefStorage | null,
  state: Pick<RadioState, 'station' | 'volume' | 'status'>,
): void {
  if (!storage) return;
  try {
    storage.setItem(RADIO_STORAGE_KEY, serializePrefs(state));
  } catch {
    // Private mode, a full quota, a blocked origin: the stream still plays.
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
