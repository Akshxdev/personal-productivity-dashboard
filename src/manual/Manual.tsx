import { useEffect, useRef } from 'react';
import type { Ref } from 'react';
import './Manual.css';

/**
 * The manual: what this dashboard is, how a day works, and the plain truth about
 * where the data lives and what deletes it.
 *
 * It fills the screen and scrolls, it has no spinner and no network read, and
 * it is readable with storage unavailable. The shell mounts it on the first
 * visit and again from the `?` button.
 *
 * It is a modal dialog, not a second screen: `role="dialog"` with
 * `aria-modal`, the shell behind it marked `inert` by the shell, focus placed
 * inside it on open (on the dialog itself, which is `tabIndex={-1}`, so the
 * words are read before the controls), and focus given back to the `?` button
 * by the shell when it closes. Tab therefore walks the manual and nothing else.
 */

export const MANUAL_SEEN_KEY = 'ppd.seenManual';

/** The slice of Storage this module uses, so a test can pass a plain object. */
export interface ManualStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

function defaultStore(): ManualStorage | null {
  try {
    if (typeof window === 'undefined') return null;
    return window.localStorage ?? null;
  } catch {
    // Storage can be unavailable (private mode, file://, a blocked profile).
    // The manual still opens; only the "seen once" rule is lost.
    return null;
  }
}

/** True once the manual has been read or skipped. */
export function hasSeenManual(store: ManualStorage | null = defaultStore()): boolean {
  if (!store) return false;
  try {
    const value = store.getItem(MANUAL_SEEN_KEY);
    return value !== null && value !== '';
  } catch {
    return false;
  }
}

/**
 * @returns true when the key reached storage. A false return means the manual
 * will open again next time; that is a quiet failure, never an error screen.
 */
export function markManualSeen(store: ManualStorage | null = defaultStore()): boolean {
  if (!store) return false;
  try {
    store.setItem(MANUAL_SEEN_KEY, new Date().toISOString());
    return true;
  } catch {
    return false;
  }
}

/**
 * What both ways forward do on a first run: write the key, then leave. Escape
 * closes without writing, so a person who only wanted to look around still
 * meets the manual next time.
 */
export function completeManual(onDone: () => void, store: ManualStorage | null = defaultStore()): void {
  markManualSeen(store);
  onDone();
}

export interface ManualProps {
  /** The shell unmounts the manual here. */
  onDone: () => void;
  /** True when opened from the `?` button: the manual is already seen. */
  reopened?: boolean | undefined;
  /** Test seam. In the dashboard this is `window.localStorage`. */
  store?: ManualStorage | null | undefined;
}

export function Manual({ onDone, reopened = false, store }: ManualProps) {
  const resolvedStore = store === undefined ? defaultStore() : store;
  const firstRun = !hasSeenManual(resolvedStore) && !reopened;
  const dialogRef = useRef<HTMLElement | null>(null);

  // The dialog takes focus when it opens. It is `tabIndex={-1}`, so the first
  // thing a screen reader reads is the title and the lead paragraph, and Tab
  // then reaches the two buttons rather than the controls behind the overlay.
  useEffect(() => {
    dialogRef.current?.focus();
  }, []);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      onDone();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onDone]);

  // The primary action and Skip both commit the first run. On a reopen the
  // key is already written, so the primary action only closes; Skip stays in
  // the same place in the bar and still closes.
  const finish = (): void => completeManual(onDone, resolvedStore);

  return (
    <section
      className="manual"
      ref={dialogRef}
      role="dialog"
      aria-modal="true"
      aria-labelledby="manual-title"
      tabIndex={-1}
    >
      <div className="manual-bar">
        <p className="manual-mark">Manual</p>
        <button type="button" className="manual-skip" onClick={finish}>
          Skip
        </button>
      </div>

      <div className="manual-scroll">
        <div className="manual-page">
          <header className="manual-hero">
            <h1 id="manual-title" className="manual-title">
              How this dashboard works
            </h1>
            <p className="manual-lead">
              A plan, a backlog, notes and a log of what happened here.
            </p>
            <div className="manual-actions">
              <button
                type="button"
                className="manual-start"
                onClick={firstRun ? finish : onDone}
              >
                {firstRun ? 'Start using the dashboard' : 'Close the manual'}
              </button>
            </div>
          </header>

          <div className="manual-body">
            <section aria-labelledby="manual-what">
              <h2 id="manual-what">What this is</h2>
              <p>
                A local-first dashboard for one person. Put blocks on a timeline, work on them
                in sessions, and the dashboard writes down what happened as it happens.
              </p>
              <p>
                There is no account, no server and no sync. Once loaded, the page works
                with the network unplugged.
              </p>
            </section>

            <section aria-labelledby="manual-day">
              <h2 id="manual-day">The Day</h2>
              <p>
                A day runs from 00:00 to 24:00 in your local time, and the grid draws
                those 24 hours on every day, including the two days a year the clocks
                change: a block is a pair of wall-clock times on one day, not a length of
                elapsed time. A block belongs to the day it starts on, so nothing crosses
                midnight. 24:00 is the end of the day, not the start of the next one.
              </p>
              <p>
                A block is one scheduled thing, with a start and an end. Create one on
                empty timeline space, or focus the grid and press Enter.
              </p>
              <p>
                A session is one stretch of work on a block. Start and stop it with S, or
                with the button in the current strip. Coverage is the minutes worked
                divided by the minutes planned, computed from the sessions and never
                typed in.
              </p>
              <p>
                Outcome is how a block ended: done, partial, slip, missed, interrupted or
                dropped. A block that ends without being done enters the backlog with a
                cause: missed, or interrupted.
              </p>
              <p>
                A day with no blocks is an off day. It is neutral and does not break a
                streak. A clean day is one whose blocks all reached at least 90% coverage,
                with no misses.
              </p>
              <p>A past day is sealed the next time the dashboard opens. A sealed day cannot be changed.</p>
            </section>

            <section aria-labelledby="manual-log">
              <h2 id="manual-log">The event log</h2>
              <p>
                Every action is written as an event: what happened, and when. The write
                lands before the screen says saved.
              </p>
              <p>
                Events are append-only. Nothing is edited or deleted during normal use. A
                correction is a new event, not a change to an old one.
              </p>
              <p>
                The log shows one day&rsquo;s events in order. You can attach one line of
                annotation to any event. The annotation is its own event, so the event it
                describes stays exactly as it was.
              </p>
            </section>

            <section aria-labelledby="manual-storage">
              <h2 id="manual-storage">Where your data lives</h2>
              <dl className="manual-facts">
                <div className="manual-fact">
                  <dt>Where it lives</dt>
                  <dd>
                    IndexedDB in this browser, on this device. The events are the record.
                    The SQL view is a copy rebuilt from them.
                  </dd>
                </div>
                <div className="manual-fact">
                  <dt>Kept on this device</dt>
                  <dd>
                    The dashboard does not ask the browser to keep this storage on its own.
                    The Storage panel has a button that asks, and the panel says whether
                    the request was granted. Until it is, the browser may delete the data
                    if the disk fills.
                  </dd>
                </div>
                <div className="manual-fact">
                  <dt>Last export</dt>
                  <dd>
                    Shown in the app shell and in the Storage panel, with the time since it
                    happened.
                  </dd>
                </div>
              </dl>
              <p>
                The events are what the dashboard keeps. On open, they are replayed into a local
                SQL view, and a checkpoint makes that next open fast. If the checkpoint
                fails its own consistency check, it is deleted and rebuilt from the events.
              </p>
              <p>
                The data belongs to this browser profile on this device. A different
                browser, a different profile, or a different device starts empty. There is
                no sync and no merge.
              </p>
              <p>
                Alert preferences, the last export time, the backup folder and the radio
                state are device state. They live in a separate local store, never in the
                events, and an import never overwrites them.
              </p>
            </section>

            <section aria-labelledby="manual-deletes">
              <h2 id="manual-deletes">What deletes it</h2>
              <ul className="manual-list">
                <li>
                  <strong>Clearing site data.</strong> Clearing this site&rsquo;s cookies
                  and site data in the browser settings deletes the events. Clearing
                  browsing history alone does not.
                </li>
                <li>
                  <strong>The browser, when storage runs low.</strong> Without permission
                  to keep the storage, the browser may evict this site&rsquo;s data under
                  pressure or after a long time unused. The persist request in Storage makes
                  that less likely. It does not make it impossible.
                </li>
                <li>
                  <strong>iPhone and iPad Safari, after seven days.</strong> Safari deletes
                  a site&rsquo;s local data after seven days without a tap on that site. The
                  dashboard can lose its data while the browser is still installed. Opening the
                  dashboard again restarts the seven days; leaving it unopened is enough to lose
                  it.
                </li>
                <li>
                  <strong>The Home Screen container on iOS.</strong> A dashboard added to the
                  Home Screen is stored in a separate container from Safari. The two do not
                  share data, so the Home Screen copy starts empty.
                </li>
                <li>
                  <strong>Private windows.</strong> An incognito or private window keeps
                  its storage until the last private tab closes, then deletes it.
                </li>
                <li>
                  <strong>Another device.</strong> A second device has its own copy. What
                  you export from this one is the only way to move data between them. There
                  is no live copy anywhere.
                </li>
                <li>
                  <strong>Removing the browser or resetting the device.</strong> The data
                  goes with it. No copy is kept for you.
                </li>
              </ul>
              <p>
                An export is the only copy that survives all of these. Keep one outside the
                browser.
              </p>
            </section>

            <section aria-labelledby="manual-backup">
              <h2 id="manual-backup">Backup and export</h2>
              <p>
                Export now sits in the app shell, with the time since the last export beside
                it. One export is one .zip file: <code>events.jsonl</code>,{' '}
                <code>state.sqlite</code>, and <code>manifest.json</code> with the format
                version, the app version, the export time, the event count, the last
                sequence number, and a SHA-256 of both data files.
              </p>
              <p>
                Import checks the hashes, the counts, the seq order and the database
                header, replays the events into a scratch database, and shows the current
                and incoming counts and date ranges before it replaces anything. The swap
                is one write, so it never half-imports.
              </p>
              <p>
                On Chromium desktop you can choose a backup folder. Auto-export writes{' '}
                <code>backup-YYYY-MM-DD.zip</code> once a day, on the first open of the day,
                whenever the record is not empty, and keeps the last 14. If the folder loses
                permission, a banner offers to re-authorize it.
              </p>
              <p>
                Elsewhere a nudge appears 14 days after the last export. It can be dismissed
                for two weeks.
              </p>
              <p>
                An export is a snapshot. It does not sync back, and it is not written
                anywhere except the file you saved.
              </p>
            </section>

            <section aria-labelledby="manual-keys">
              <h2 id="manual-keys">Keyboard shortcuts</h2>
              <p>
                No shortcut is the only way to do anything. Every action has a button and a
                keyboard path.
              </p>
              <dl className="manual-keys">
                <div className="manual-key">
                  <dt>
                    <kbd>W</kbd>
                  </dt>
                  <dd>Day and week.</dd>
                </div>
                <div className="manual-key">
                  <dt>
                    <kbd>M</kbd>
                  </dt>
                  <dd>Month.</dd>
                </div>
                <div className="manual-key">
                  <dt>
                    <kbd>C</kbd>
                  </dt>
                  <dd>Cadence: every note and every idea, searchable.</dd>
                </div>
                <div className="manual-key">
                  <dt>
                    <kbd>B</kbd>
                  </dt>
                  <dd>
                    Backlog. On a focused block, send that block to the backlog
                    instead.
                  </dd>
                </div>
                <div className="manual-key">
                  <dt>
                    <kbd>H</kbd>
                  </dt>
                  <dd>Habits.</dd>
                </div>
                <div className="manual-key">
                  <dt>
                    <kbd>L</kbd>
                  </dt>
                  <dd>The day&rsquo;s event log.</dd>
                </div>
                <div className="manual-key">
                  <dt>
                    <kbd>S</kbd>
                  </dt>
                  <dd>Start or stop a session on the current block.</dd>
                </div>
                <div className="manual-key">
                  <dt>
                    <kbd>E</kbd>
                  </dt>
                  <dd>On a focused block: edit its title and time, in place.</dd>
                </div>
                <div className="manual-key">
                  <dt>
                    <kbd>D</kbd>
                  </dt>
                  <dd>On a focused block: duplicate it. Elsewhere D opens the Day.</dd>
                </div>
                <div className="manual-key">
                  <dt>
                    <kbd>R</kbd>
                  </dt>
                  <dd>On a focused block: move it to the next free slot on the day.</dd>
                </div>
                <div className="manual-key">
                  <dt>
                    <kbd>Delete</kbd>
                  </dt>
                  <dd>
                    On a focused block: remove it. The removal is recorded in the log,
                    and can be undone. A running block is refused until its session
                    stops.
                  </dd>
                </div>
                <div className="manual-key">
                  <dt>
                    <kbd>Ctrl</kbd> + <kbd>Z</kbd>
                  </dt>
                  <dd>Undo the last block removal.</dd>
                </div>
                <div className="manual-key">
                  <dt>
                    <kbd>/</kbd>
                  </dt>
                  <dd>The note for the day on screen.</dd>
                </div>
                <div className="manual-key">
                  <dt>
                    <kbd>Enter</kbd>
                  </dt>
                  <dd>
                    On the grid: a new block at the next quarter hour. On a block: edit
                    its title and time.
                  </dd>
                </div>
                <div className="manual-key">
                  <dt>
                    <kbd>&larr;</kbd> <kbd>&rarr;</kbd>
                  </dt>
                  <dd>Move between blocks.</dd>
                </div>
                <div className="manual-key">
                  <dt>
                    <kbd>&uarr;</kbd> <kbd>&darr;</kbd>
                  </dt>
                  <dd>Move the focused block by 15 minutes.</dd>
                </div>
                <div className="manual-key">
                  <dt>
                    <kbd>Alt</kbd> + <kbd>&uarr;</kbd> <kbd>&darr;</kbd>
                  </dt>
                  <dd>
                    Resize the focused block by 15 minutes; hold Shift to move its
                    top edge. While dragging, hold Shift for exact minutes &mdash; the
                    record keeps quarter hours, so the release returns to the grid.
                  </dd>
                </div>
                <div className="manual-key">
                  <dt>
                    <kbd>Alt</kbd> + <kbd>&larr;</kbd> <kbd>&rarr;</kbd>
                  </dt>
                  <dd>In the week, move the focused block to the previous or next day.</dd>
                </div>
                <div className="manual-key">
                  <dt>
                    <kbd>Escape</kbd>
                  </dt>
                  <dd>Close the open panel, drawer or manual, or cancel an edit.</dd>
                </div>
                <div className="manual-key">
                  <dt>
                    <kbd>Ctrl</kbd> / <kbd>&#8984;</kbd> + <kbd>Enter</kbd>
                  </dt>
                  <dd>Save the note. Ctrl on Windows and Linux, Command on macOS.</dd>
                </div>
              </dl>
            </section>

            <footer className="manual-foot">
              <p>
                This page is text. It opens with the network unplugged, and it is the same
                words whenever you come back.
              </p>
            </footer>
          </div>
        </div>
      </div>
    </section>
  );
}

export interface ManualButtonProps {
  onOpen: () => void;
  /** The button itself, so the shell can give focus back after a close. */
  buttonRef?: Ref<HTMLButtonElement> | undefined;
}

/**
 * The `?` that reopens the manual from anywhere in the shell. It is a plain
 * button: the shell renders it in the header next to the other views.
 */
export function ManualButton({ onOpen, buttonRef }: ManualButtonProps) {
  return (
    <button
      type="button"
      ref={buttonRef}
      className="manual-open"
      onClick={onOpen}
      aria-label="Open the manual"
      title="Open the manual"
    >
      ?
    </button>
  );
}
