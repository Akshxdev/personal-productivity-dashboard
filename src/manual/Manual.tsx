import { useEffect, useRef } from 'react';
import type { Ref } from 'react';
import { IntroCanvas } from './IntroCanvas';
import './Manual.css';

/**
 * The manual: what this page is, how a day works, and the plain truth about
 * where the data lives and what deletes it.
 *
 * It fills the screen and scrolls, it has no spinner and no network read, and
 * it is readable with storage unavailable. The shell mounts it on the first
 * visit and again from the `?` button.
 *
 * It is a modal dialog, not a second page: `role="dialog"` with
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
 * What Skip does: write the key, then leave. Escape closes without writing, so
 * a person who only wanted to look around still meets the manual next time.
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
  /** Test seam. In the page this is `window.localStorage`. */
  store?: ManualStorage | null | undefined;
  /** Test seam for the canvas. In the page the media query answers. */
  reducedMotion?: boolean | undefined;
}

export function Manual({ onDone, reopened = false, store, reducedMotion }: ManualProps) {
  const seen = hasSeenManual(store === undefined ? defaultStore() : store);
  const firstRun = !seen && !reopened;
  const dialogRef = useRef<HTMLElement | null>(null);

  // The dialog takes focus when it opens. It is `tabIndex={-1}`, so the first
  // thing a screen reader reads is the title and the lead paragraph, and Tab
  // then reaches Skip or Close rather than the controls behind the overlay.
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
        {firstRun ? (
          <button
            type="button"
            className="manual-skip"
            onClick={() => completeManual(onDone, store === undefined ? defaultStore() : store)}
          >
            Skip
          </button>
        ) : (
          <button type="button" className="manual-close" onClick={onDone}>
            Close
          </button>
        )}
      </div>

      <div className="manual-scroll">
        <div className="manual-page">
          <header className="manual-head">
            <h1 id="manual-title" className="manual-title">
              How this page works
            </h1>
            <p className="manual-lead">
              One page for a day: a plan, a backlog, notes, and a log of what actually
              happened. It runs in this browser and nowhere else.
            </p>
          </header>

          <IntroCanvas reducedMotion={reducedMotion} />

          <div className="manual-body">
            <section aria-labelledby="manual-what">
              <h2 id="manual-what">
                <span className="manual-index" aria-hidden="true">
                  01
                </span>
                What this is
              </h2>
              <p>
                A local-first page for one person. You put blocks on a timeline, work on them
                in sessions, and the page writes down what happened as it happens.
              </p>
              <p>
                There is no account, no server and no sync. Nothing is sent anywhere, and
                there is no telemetry. Nothing runs while the page is closed.
              </p>
              <p>
                The page needs no network once it has loaded. With the network unplugged it
                still opens, still draws the plan from the last confirmed read, and marks
                anything it could not write.
              </p>
            </section>

            <section aria-labelledby="manual-day">
              <h2 id="manual-day">
                <span className="manual-index" aria-hidden="true">
                  02
                </span>
                The Day
              </h2>
              <p>
                A day runs from 00:00 to 24:00 in your local time, and the grid draws
                those 24 hours on every day, including the two days a year the clocks
                change: a block is a pair of wall-clock times on one day, not a length of
                elapsed time. A block belongs to the day it starts on, so nothing crosses
                midnight — 24:00 is the end of the day, not the start of the next one.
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
              <p>A past day is sealed the next time the page opens. A sealed day cannot be changed.</p>
            </section>

            <section aria-labelledby="manual-log">
              <h2 id="manual-log">
                <span className="manual-index" aria-hidden="true">
                  03
                </span>
                The event log
              </h2>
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
              <h2 id="manual-storage">
                <span className="manual-index" aria-hidden="true">
                  04
                </span>
                Where your data lives
              </h2>
              <dl className="manual-facts">
                <div className="manual-fact">
                  <dt>Where it lives</dt>
                  <dd>
                    IndexedDB in this browser, on this device. The events are the record.
                    The SQL view is a copy rebuilt from them.
                  </dd>
                </div>
                <div className="manual-fact">
                  <dt>What deletes it</dt>
                  <dd>
                    Clearing this site&rsquo;s data, browser storage pressure, a private
                    window closing, or seven days without a tap in iPhone or iPad Safari.
                  </dd>
                </div>
                <div className="manual-fact">
                  <dt>persist() status</dt>
                  <dd>
                    The page does not ask the browser to keep this storage on its own.
                    The Storage panel has a button that asks, and the panel says whether
                    the request was granted. Until it is, the browser may evict this
                    site&rsquo;s data under pressure.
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
                The events are what the page keeps. On open, they are replayed into a local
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
              <h2 id="manual-deletes">
                <span className="manual-index" aria-hidden="true">
                  05
                </span>
                What deletes it
              </h2>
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
                  page can lose its data while the browser is still installed. Opening the
                  page again restarts the seven days; leaving it unopened is enough to lose
                  it.
                </li>
                <li>
                  <strong>The Home Screen container on iOS.</strong> A page added to the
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
              <h2 id="manual-backup">
                <span className="manual-index" aria-hidden="true">
                  06
                </span>
                Backup and export
              </h2>
              <p>
                Export now sits in the app shell, with the time since the last export beside
                it. One export is one .zip file: <code>events.jsonl</code>,{' '}
                <code>state.sqlite</code>, and <code>manifest.json</code> with the format
                version, the app version, the export time, the event count, the last
                sequence number, and a SHA-256 of both data files.
              </p>
              <p>
                Import checks the hashes and the counts, replays the events into a scratch
                database, and shows the current and incoming counts and date ranges before
                it replaces anything. It takes the write lock and swaps the whole store at
                once. It never half-imports.
              </p>
              <p>
                On Chromium desktop you can choose a backup folder. Auto-export writes{' '}
                <code>backup-YYYY-MM-DD.zip</code> once a day, on the first sealed day or
                after 24 hours with new writes, and keeps the last 14. If the folder loses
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
              <h2 id="manual-keys">
                <span className="manual-index" aria-hidden="true">
                  07
                </span>
                Keyboard shortcuts
              </h2>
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
                  <dd>Backlog.</dd>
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
                    <kbd>/</kbd>
                  </dt>
                  <dd>The note for the day on screen.</dd>
                </div>
                <div className="manual-key">
                  <dt>
                    <kbd>Enter</kbd>
                  </dt>
                  <dd>
                    On the grid: a new block at the next quarter hour. On a block: rename
                    it.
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
                    <kbd>Shift</kbd> + <kbd>&uarr;</kbd> <kbd>&darr;</kbd>
                  </dt>
                  <dd>Resize the focused block by 15 minutes.</dd>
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
                  <dd>Close the open panel, drawer or manual, or cancel a rename.</dd>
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
                This page is text and one small drawing. It opens with the network
                unplugged, and it is the same words whenever you come back.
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
