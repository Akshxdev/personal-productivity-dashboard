import { useEffect, useMemo, useRef, useState } from 'react';
import type { Ref } from 'react';
import './Manual.css';
import { DayGrid } from '../DayGrid';
import { NowLine } from '../NowLine';
import { CurrentStrip } from '../CurrentStrip';
import { QuickStart } from '../QuickStart';
import { BacklogPanel } from '../BacklogPanel';
import { IdeasPanel } from '../IdeasPanel';
import { HabitsPanel } from '../HabitsPanel';
import { RadioView } from '../radio/RadioPlayer';
import { STATIONS } from '../radio/radio';
import { LogRailPreview, NoteRailPreview } from '../app/RailPreviews';
import type { BacklogItem, DayBlock, HabitsPayload, Idea } from '../api';
import type { IdeaListWriteResult, IdeaWriteResult } from '../ideas';
import type { BacklogWriteResult } from '../backlog';
import type { HabitWriteResult } from '../habits';
import { addDays } from '../../service/day.mjs';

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

  const ideas: Idea[] = [
    {
      id: 'manual-preview-idea-1',
      title: 'A slower Sunday plan',
      body: '',
      status: 'open',
      actionTaken: '',
      qOrder: 0,
      tags: ['weekend'],
      dropReason: null,
      createdAt: enteredAt,
      updatedAt: enteredAt,
      droppedAt: null,
      picks: [],
    },
  ];

  const refuseBacklog = async (): Promise<BacklogWriteResult> => previewRefused();
  const refuseIdea = async (): Promise<IdeaWriteResult> => previewRefused();
  const refuseReorder = async (): Promise<IdeaListWriteResult> => previewRefused();

  return (
    <div
      className="manual-preview"
      aria-label="Example dashboard. A running block on the day timeline, with the backlog and an idea beside it. Nothing in this preview writes to your record."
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
            <IdeasPanel
              day={today}
              sealed={false}
              ideas={ideas}
              status="ok"
              unsavedIds={new Set<string>()}
              onCreate={refuseIdea}
              onPatch={refuseIdea}
              onPick={refuseIdea}
              onReorder={refuseReorder}
              onRetry={() => undefined}
              onClose={() => undefined}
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
  const [leaving, setLeaving] = useState(false);
  const leaveTimer = useRef<number | null>(null);
  const today = useMemo(() => dayKeyOf(new Date()), []);
  const walkOffsetTop = Math.round(120 - PREVIEW_START_MINUTES * 0.9);

  useEffect(() => {
    dialogRef.current?.focus();
  }, []);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      if (leaveTimer.current !== null) window.clearTimeout(leaveTimer.current);
      onDone();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onDone]);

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

      <div className="manual-scroll">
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
                  state={{ station: STATIONS[0]!.id, volume: 0.65, status: 'off', online: true }}
                  onPlay={refuseRadio}
                  onPause={refuseRadio}
                  onRetry={refuseRadio}
                  onStation={() => undefined}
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
              <dl className="manual-keys">
                <div className="manual-key">
                  <dt><kbd>W</kbd></dt>
                  <dd>Day and week.</dd>
                </div>
                <div className="manual-key">
                  <dt><kbd>M</kbd></dt>
                  <dd>Month.</dd>
                </div>
                <div className="manual-key">
                  <dt><kbd>C</kbd></dt>
                  <dd>Cadence: every note and every idea, searchable.</dd>
                </div>
                <div className="manual-key">
                  <dt><kbd>B</kbd></dt>
                  <dd>Backlog. On a focused block, send that block to the backlog instead.</dd>
                </div>
                <div className="manual-key">
                  <dt><kbd>H</kbd></dt>
                  <dd>Habits.</dd>
                </div>
                <div className="manual-key">
                  <dt><kbd>L</kbd></dt>
                  <dd>The day&rsquo;s event log.</dd>
                </div>
                <div className="manual-key">
                  <dt><kbd>S</kbd></dt>
                  <dd>Start or stop a session on the current block.</dd>
                </div>
                <div className="manual-key">
                  <dt><kbd>E</kbd></dt>
                  <dd>On a focused block: edit its title and time, in place.</dd>
                </div>
                <div className="manual-key">
                  <dt><kbd>D</kbd></dt>
                  <dd>On a focused block: duplicate it. Elsewhere D opens the Day.</dd>
                </div>
                <div className="manual-key">
                  <dt><kbd>R</kbd></dt>
                  <dd>On a focused block: move it to the next free slot on the day.</dd>
                </div>
                <div className="manual-key">
                  <dt><kbd>Delete</kbd></dt>
                  <dd>On a focused block: remove it. The removal is recorded in the log, and can be undone. A running block is refused until its session stops.</dd>
                </div>
                <div className="manual-key">
                  <dt><kbd>Ctrl</kbd> + <kbd>Z</kbd></dt>
                  <dd>Undo the last block removal.</dd>
                </div>
                <div className="manual-key">
                  <dt><kbd>/</kbd></dt>
                  <dd>The note for the day on screen.</dd>
                </div>
                <div className="manual-key">
                  <dt><kbd>Enter</kbd></dt>
                  <dd>On the grid: a new block at the next quarter hour. On a block: edit its title and time.</dd>
                </div>
                <div className="manual-key">
                  <dt><kbd>&larr;</kbd> <kbd>&rarr;</kbd></dt>
                  <dd>Move between blocks.</dd>
                </div>
                <div className="manual-key">
                  <dt><kbd>&uarr;</kbd> <kbd>&darr;</kbd></dt>
                  <dd>Move the focused block by 15 minutes.</dd>
                </div>
                <div className="manual-key">
                  <dt><kbd>Alt</kbd> + <kbd>&uarr;</kbd> <kbd>&darr;</kbd></dt>
                  <dd>Resize the focused block by 15 minutes; hold Shift to move its top edge. While dragging, hold Shift for exact minutes &mdash; the record keeps quarter hours, so the release returns to the grid.</dd>
                </div>
                <div className="manual-key">
                  <dt><kbd>Alt</kbd> + <kbd>&larr;</kbd> <kbd>&rarr;</kbd></dt>
                  <dd>In the week, move the focused block to the previous or next day.</dd>
                </div>
                <div className="manual-key">
                  <dt><kbd>Escape</kbd></dt>
                  <dd>Close the open panel, drawer or manual, or cancel an edit.</dd>
                </div>
                <div className="manual-key">
                  <dt><kbd>Ctrl</kbd> / <kbd>&#8984;</kbd> + <kbd>Enter</kbd></dt>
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
  buttonRef?: Ref<HTMLButtonElement> | undefined;
}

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