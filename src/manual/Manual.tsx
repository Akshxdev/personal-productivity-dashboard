import { useEffect, useMemo, useRef, useState } from 'react';
import type { Ref } from 'react';
import './Manual.css';
import { DayGrid } from '../DayGrid';
import { NowLine } from '../NowLine';
import { CurrentStrip } from '../CurrentStrip';
import { QuickStart } from '../QuickStart';
import { BacklogPanel } from '../BacklogPanel';
import { HabitsPanel } from '../HabitsPanel';
import { RadioView } from '../radio/RadioPlayer';
import { DEFAULT_SYNTH, STATIONS } from '../radio/radio';
import { LogRailPreview, NoteRailPreview } from '../app/RailPreviews';
import { LegalDialog } from '../legal/LegalDialog';
import type { BacklogItem, DayBlock, HabitsPayload } from '../api';
import type { BacklogWriteResult } from '../backlog';
import type { HabitWriteResult } from '../habits';
import { addDays } from '../../service/day.mjs';
import {
  KEYBOARD_MAP,
  KEYBOARD_SCOPES,
  formatGlobalShortcutKeys,
} from '../app/keyboard';

// Rows whose parts are alternatives (J or K), drawn with a space rather
// than a plus: every other multi-part row is a chord.
const ALTERNATIVE_ROWS = new Set(['ideas-move', 'cadence-move', 'block-move', 'block-move-horizontal']);

export const MANUAL_SEEN_KEY = 'ppd.seenManual';

export interface ManualStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

function defaultStore(): ManualStorage | null {
  try {
    if (typeof window === 'undefined') return null;
    return window.localStorage ?? null;
  } catch {
    return null;
  }
}

export function hasSeenManual(store: ManualStorage | null = defaultStore()): boolean {
  if (!store) return false;
  try {
    const value = store.getItem(MANUAL_SEEN_KEY);
    return value !== null && value !== '';
  } catch {
    return false;
  }
}

export function markManualSeen(store: ManualStorage | null = defaultStore()): boolean {
  if (!store) return false;
  try {
    store.setItem(MANUAL_SEEN_KEY, new Date().toISOString());
    return true;
  } catch {
    return false;
  }
}

export function completeManual(onDone: () => void, store: ManualStorage | null = defaultStore()): void {
  markManualSeen(store);
  onDone();
}

const PREVIEW_START_MINUTES = 612;
const PREVIEW_LOOP_SECONDS = 96;

function dayKeyOf(date: Date): string {
  const pad = (value: number): string => String(value).padStart(2, '0');
  return date.getFullYear() + '-' + pad(date.getMonth() + 1) + '-' + pad(date.getDate());
}

function previewBlock(
  id: string,
  day: string,
  startMin: number,
  endMin: number,
  title: string,
  outcome: DayBlock['outcome'],
  coverage: number | null,
  workedMinutes: number,
): DayBlock {
  return {
    id,
    taskId: null,
    ideaId: null,
    day,
    startMin,
    endMin,
    title,
    conflict: false,
    plannedMinutes: endMin - startMin,
    workedMinutes,
    coverage,
    outcome,
  };
}

function previewBlocks(day: string, prefix: string): DayBlock[] {
  return [
    previewBlock(prefix + '-done', day, 540, 600, 'Read and plan', 'done', 1, 60),
    previewBlock(prefix + '-current', day, 600, 660, 'Write the week notes', null, 0.2, 12),
    previewBlock(prefix + '-next', day, 675, 720, 'Walk and reset', null, null, 0),
  ];
}

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

function formatElapsed(totalSeconds: number): string {
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  return pad2(hours) + ':' + pad2(minutes) + ':' + pad2(seconds);
}

function prefersReducedMotion(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  );
}

const previewRefused = async (): Promise<{ ok: false; detail: string }> => ({
  ok: false,
  detail: 'This preview writes nothing.',
});

function LandingPreview() {
  const today = useMemo(() => dayKeyOf(new Date()), []);
  const [tick, setTick] = useState(0);

  useEffect(() => {
    if (prefersReducedMotion()) return;
    const id = window.setInterval(() => {
      setTick((value) => {
        const next = value + 1;
        return next > PREVIEW_LOOP_SECONDS ? 0 : next;
      });
    }, 1000);
    return () => window.clearInterval(id);
  }, []);

  const previewMinutes = PREVIEW_START_MINUTES + Math.floor(tick / 2);
  const elapsed = formatElapsed(754 + tick);
  const offsetTop = Math.round(150 - PREVIEW_START_MINUTES * 0.9);
  const now = useMemo(() => new Date(), []);
  const enteredAt = useMemo(
    () => new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString(),
    [],
  );

  const backlogItems: BacklogItem[] = [
    {
      id: 'manual-preview-backlog-1',
      blockId: 'manual-preview-old-block',
      cause: 'missed',
      note: 'Reschedule for a quieter morning.',
      status: 'open',
      day: today,
      startMin: 540,
      endMin: 600,
      title: 'Reply to the invoices',
      enteredAt,
      updatedAt: enteredAt,
      resolvedAt: null,
      rescheduledBlockId: null,
      rescheduledDay: null,
      late: false,
      dropReason: null,
    },
  ];

  const refuseBacklog = async (): Promise<BacklogWriteResult> => previewRefused();

  return (
    <div
      className="manual-preview"
      aria-label="Example dashboard. A running block on the day timeline, with the backlog and radio beside it. Nothing in this preview writes to your record."
    >
      <div className="manual-preview-head">
        <p className="manual-preview-title">Example day</p>
        <p className="manual-preview-note">This preview writes nothing.</p>
      </div>
      <div inert>
        <CurrentStrip
          state="current"
          loading={false}
          title="Write the week notes"
          windowLabel="10:00 – 11:00"
          note={null}
          queued={null}
          elapsed={elapsed}
          busy={null}
          error={null}
          canStart={true}
          onStart={() => undefined}
          onStop={() => undefined}
        />
        <div className="manual-preview-grid">
          <div className="manual-preview-timeline-clip">
            <div className="manual-preview-timeline-offset" style={{ marginTop: offsetTop }}>
              <DayGrid
                day={today}
                blocks={previewBlocks(today, 'manual-preview')}
                nowMinutes={previewMinutes}
                unsavedIds={new Set<string>()}
                runningId="manual-preview-current"
                elapsed={elapsed}
                sealed={true}
                sealedNoteId="manual-preview-sealed"
                onToggleSession={() => undefined}
                onCreate={() => Promise.resolve(null)}
                onPatch={() => Promise.resolve(false)}
              >
                <NowLine minutes={previewMinutes} />
              </DayGrid>
            </div>
          </div>
          <div className="manual-preview-rails">
            <BacklogPanel
              items={backlogItems}
              status="ok"
              now={now}
              today={today}
              open={true}
              onToggle={() => undefined}
              onNote={refuseBacklog}
              onReschedule={refuseBacklog}
              onDrop={refuseBacklog}
              onRetry={() => undefined}
            />
            <RadioView
              state={{
                source: 'nightride',
                synthId: DEFAULT_SYNTH,
                station: STATIONS[0]?.id ?? 'chillsynth',
                volume: 0.65,
                status: 'off',
                online: true,
              }}
              onPlay={() => undefined}
              onPause={() => undefined}
              onRetry={() => undefined}
              onStation={() => undefined}
              onSynth={() => undefined}
              onSource={() => undefined}
              onVolume={() => undefined}
            />
          </div>
        </div>
      </div>
    </div>
  );
}

function WalkQuickStart() {
  const [title, setTitle] = useState('');
  const inputRef = useRef<HTMLInputElement | null>(null);
  return (
    <QuickStart
      title={title}
      busy={false}
      error={null}
      running={{ title: 'Write the week notes' }}
      inputRef={inputRef}
      inputId="manual-quick-start-input"
      onTitleChange={setTitle}
      onStart={() => undefined}
    />
  );
}

function previewHabitsPayload(today: string): HabitsPayload {
  const habitId = 'manual-preview-habit-read';
  const days = Array.from({ length: 7 }, (_, index) => {
    const day = addDays(today, index - 6);
    const ticked = index >= 5;
    return {
      day,
      scheduled: true,
      sealed: index < 6,
      clean: index === 4 || index === 5,
      judged: index < 6,
      misses: 0,
      ticks: ticked ? { [habitId]: true } : {},
    };
  });
  return {
    today,
    window: { from: days[0]!.day, to: today },
    habits: [{ id: habitId, title: 'Read', order: 0, retiredAt: null, ticks: [days[5]!.day, today] }],
    days,
    streak: { current: 2, best: 2 },
    lastJudgedDay: days[5]!.day,
    generatedAt: new Date().toISOString(),
  };
}

export interface ManualProps {
  onDone: () => void;
  reopened?: boolean | undefined;
  store?: ManualStorage | null | undefined;
}

export function Manual({ onDone, reopened = false, store }: ManualProps) {
  const resolvedStore = store === undefined ? defaultStore() : store;
  const dialogRef = useRef<HTMLElement | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const [leaving, setLeaving] = useState(false);
  const leaveTimer = useRef<number | null>(null);
  const today = useMemo(() => dayKeyOf(new Date()), []);
  const walkOffsetTop = Math.round(120 - PREVIEW_START_MINUTES * 0.9);

  useEffect(() => {
    // Focus lands on the scroll region so PageDown, ArrowDown and Space
    // scroll the manual immediately on first run; the dialog itself is the
    // fallback if the region is absent.
    (scrollRef.current ?? dialogRef.current)?.focus();
  }, []);

  // Escape closes the manual through the shell's ladder (stage two);
  // the shell owns the manual's open state and gives focus back.

  useEffect(() => {
    return () => {
      if (leaveTimer.current !== null) window.clearTimeout(leaveTimer.current);
    };
  }, []);

  const finish = (): void => completeManual(onDone, resolvedStore);

  const goToDashboard = (): void => {
    if (leaving) return;
    if (prefersReducedMotion()) {
      finish();
      return;
    }
    setLeaving(true);
    leaveTimer.current = window.setTimeout(finish, 360);
  };

  const refuseHabit = async (): Promise<HabitWriteResult> => previewRefused();
  const refuseRadio = (): void => undefined;

  return (
    <section
      className="manual"
      ref={dialogRef}
      role="dialog"
      aria-modal="true"
      aria-labelledby="manual-title"
      tabIndex={-1}
      data-leaving={leaving ? 'true' : undefined}
      data-reopened={reopened ? 'true' : undefined}
    >
      <div className="manual-bar">
        <p className="manual-mark">Manual</p>
        <div className="manual-bar-actions">
          <button type="button" className="manual-skip" onClick={finish}>
            Skip
          </button>
          <button type="button" className="manual-go" onClick={goToDashboard}>
            Go to dashboard
          </button>
        </div>
      </div>

      <div
        className="manual-scroll"
        ref={scrollRef}
        tabIndex={0}
        role="region"
        aria-label="Manual"
      >
        <div className="manual-page">
          <header className="manual-hero">
            <div className="manual-hero-copy">
              <h1 id="manual-title" className="manual-title">
                Your day, on one timeline.
              </h1>
              <p className="manual-lead">
                A plan, a backlog, notes and a log of what happened here.
              </p>
              <p className="manual-hero-note">Scroll down to meet each part of the dashboard.</p>
            </div>
            <LandingPreview />
          </header>

          <div className="manual-walk">
            <section className="manual-walk-item" aria-labelledby="manual-walk-timeline">
              <div className="manual-walk-copy">
                <h2 id="manual-walk-timeline">Timeline</h2>
                <p>A day runs from 00:00 to 24:00, and the line marks where now sits in it.</p>
              </div>
              <div className="manual-walk-preview" inert>
                <div className="manual-walk-timeline-clip">
                  <div style={{ marginTop: walkOffsetTop }}>
                    <DayGrid
                      day={today}
                      blocks={previewBlocks(today, 'manual-walk')}
                      nowMinutes={PREVIEW_START_MINUTES}
                      unsavedIds={new Set<string>()}
                      runningId="manual-walk-current"
                      elapsed="00:12:34"
                      sealed={false}
                      onToggleSession={() => undefined}
                      onCreate={() => Promise.resolve(null)}
                      onPatch={() => Promise.resolve(false)}
                    >
                      <NowLine minutes={PREVIEW_START_MINUTES} />
                    </DayGrid>
                  </div>
                </div>
              </div>
            </section>

            <section className="manual-walk-item" aria-labelledby="manual-walk-quickstart">
              <div className="manual-walk-copy">
                <h2 id="manual-walk-quickstart">Quick start</h2>
                <p>Type a task and press Enter to start it now.</p>
              </div>
              <div className="manual-walk-preview" inert>
                <WalkQuickStart />
              </div>
            </section>

            <section className="manual-walk-item" aria-labelledby="manual-walk-backlog">
              <div className="manual-walk-copy">
                <h2 id="manual-walk-backlog">Backlog</h2>
                <p>What a block did not finish lands here, with its cause, until you schedule, defer or dismiss it.</p>
              </div>
              <div className="manual-walk-preview manual-walk-preview-note">
                <p>The example day above shows the backlog open, with one missed block waiting.</p>
              </div>
            </section>

            <section className="manual-walk-item" aria-labelledby="manual-walk-habits">
              <div className="manual-walk-copy">
                <h2 id="manual-walk-habits">Habits</h2>
                <p>A habit is ticked by the day, never by adding a zero-length block.</p>
              </div>
              <div className="manual-walk-preview" inert>
                <HabitsPanel
                  payload={previewHabitsPayload(today)}
                  status="ok"
                  unsavedDays={new Set<string>()}
                  busy={false}
                  onTick={() => undefined}
                  onCreate={refuseHabit}
                  onRetire={refuseHabit}
                  onRetry={() => undefined}
                />
              </div>
            </section>

            <section className="manual-walk-item" aria-labelledby="manual-walk-notes">
              <div className="manual-walk-copy">
                <h2 id="manual-walk-notes">Notes</h2>
                <p>Each day has one note, so the day&rsquo;s words stay with the day.</p>
              </div>
              <div className="manual-walk-preview">
                <NoteRailPreview day={today} revision={0} />
              </div>
            </section>

            <section className="manual-walk-item" aria-labelledby="manual-walk-ideas">
              <div className="manual-walk-copy">
                <h2 id="manual-walk-ideas">Ideas</h2>
                <p>Ideas wait in a queue, in order, until you pick one into the day.</p>
              </div>
              <div className="manual-walk-preview manual-walk-preview-note">
                <p>The example day above shows an idea in the queue, ready to pick.</p>
              </div>
            </section>

            <section className="manual-walk-item" aria-labelledby="manual-walk-log">
              <div className="manual-walk-copy">
                <h2 id="manual-walk-log">Log</h2>
                <p>Every action is written down as it happens, in order, and nothing is edited after.</p>
              </div>
              <div className="manual-walk-preview">
                <LogRailPreview day={today} revision={0} />
              </div>
            </section>

            <section className="manual-walk-item" aria-labelledby="manual-walk-radio">
              <div className="manual-walk-copy">
                <h2 id="manual-walk-radio">Radio</h2>
                <p>One station plays only when you press Play; nothing streams on load.</p>
              </div>
              <div className="manual-walk-preview" inert>
                <RadioView
                  state={{
                    source: 'nightride',
                    synthId: DEFAULT_SYNTH,
                    station: STATIONS[0]!.id,
                    volume: 0.65,
                    status: 'off',
                    online: true,
                  }}
                  onPlay={refuseRadio}
                  onPause={refuseRadio}
                  onRetry={refuseRadio}
                  onStation={() => undefined}
                  onSynth={() => undefined}
                  onSource={() => undefined}
                  onVolume={() => undefined}
                />
              </div>
            </section>

            <section className="manual-walk-item" aria-labelledby="manual-walk-storage">
              <div className="manual-walk-copy">
                <h2 id="manual-walk-storage">Storage</h2>
                <p>Everything lives in this browser, on this device, with no account, no server and no sync.</p>
              </div>
              <div className="manual-walk-preview">
                <dl className="manual-facts manual-walk-storage-facts">
                  <div className="manual-fact">
                    <dt>Where it lives</dt>
                    <dd>IndexedDB in this browser, on this device. The events are the record.</dd>
                  </div>
                  <div className="manual-fact">
                    <dt>Last export</dt>
                    <dd>Shown in the app shell and in the Storage panel, with the time since it happened.</dd>
                  </div>
                </dl>
              </div>
            </section>
          </div>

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
              <p>
                A focused box owns your typing. While a search box, a line, a
                date or an editor has focus, every letter types there —{' '}
                {formatGlobalShortcutKeys()} rest until the box gives focus back,
                and a typed d is never a surprise. Each field says so while it
                has focus, in one quiet line under it.
              </p>
              <p>
                Escape climbs back in three steps, one per press and never two
                at once:
              </p>
              <ol className="manual-list">
                <li>Leave the field. An edit being cancelled is spent there; a plain field gives focus back to its surface.</li>
                <li>Close the open drawer or panel: the manual, a note, the log, a sheet, or the open backlog or habits panel.</li>
                <li>Return to the Day.</li>
              </ol>
              {KEYBOARD_SCOPES.map((scope) => (
                <div key={scope.id}>
                  <h3 className="manual-keys-heading">{scope.heading}</h3>
                  <dl className="manual-keys">
                    {KEYBOARD_MAP.filter((row) => row.scope === scope.id).map((row) => (
                      <div className="manual-key" key={row.id}>
                        <dt>
                          {row.keys.map((key, index) => (
                            <span key={`${row.id}-${key}`}>
                              {index > 0 ? (ALTERNATIVE_ROWS.has(row.id) ? ' ' : ' + ') : null}
                              <kbd>{key}</kbd>
                            </span>
                          ))}
                        </dt>
                        <dd>{row.label}</dd>
                      </div>
                    ))}
                  </dl>
                </div>
              ))}            </section>

            <footer className="manual-foot">
              <p>
                This page is text. It opens with the network unplugged, and it is the same
                words whenever you come back.
              </p>
              <div className="manual-foot-legal">
                <LegalDialog />
              </div>
            </footer>
          </div>
        </div>
      </div>
    </section>
  );
}

export interface ManualButtonProps {
  onOpen: () => void;
  buttonRef?: Ref<HTMLButtonElement> | undefined;
  /** Visible compact label shown beside the `?` mark in expanded toolbars. */
  label?: string;
}

export function ManualButton({ onOpen, buttonRef, label }: ManualButtonProps) {
  return (
    <button
      type="button"
      ref={buttonRef}
      className="manual-open"
      onClick={onOpen}
      aria-label="Open the manual"
      title="Open the manual"
    >
      {label ? (
        <>
          <span className="manual-open-mark" aria-hidden="true">
            ?
          </span>
          <span className="shell-tool-label">{label}</span>
        </>
      ) : (
        '?'
      )}
    </button>
  );
}