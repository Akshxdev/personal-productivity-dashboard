import { useEffect, useMemo, useRef, useState } from 'react';
import './Manual.css';
import { DayGrid } from '../DayGrid';
import { NowLine } from '../NowLine';
import { CurrentStrip } from '../CurrentStrip';
import { QuickStart } from '../QuickStart';
import { BacklogPanel } from '../BacklogPanel';
import { HabitsPanel } from '../HabitsPanel';
import { MonthBoard } from '../MonthBoard';
import { CadenceView } from '../Cadence';
import { ideaEntries, noteEntries, sortEntries } from '../cadence';
import { BrandMark } from '../ui/BrandMark';
import { Icon } from '../ui/Icon';
import { NoteMarkdown } from '../NoteMarkdown';
import { RadioView } from '../radio/RadioPlayer';
import { DEFAULT_SYNTH, STATIONS } from '../radio/radio';
import { LegalDialog } from '../legal/LegalDialog';
import type {
  BacklogItem,
  DayBlock,
  HabitsPayload,
  Idea,
  ListedNote,
  MonthDay,
  MonthPayload,
} from '../api';
import type { BacklogWriteResult } from '../backlog';
import type { HabitWriteResult } from '../habits';
import type { IdeaWriteResult } from '../ideas';
import { addDays } from '../../service/day.mjs';
import { monthCells } from '../month';
import { dashboardHref, homeHref } from '../routes';
import {
  KEYBOARD_MAP,
  KEYBOARD_SCOPES,
  formatGlobalShortcutKeys,
} from '../app/keyboard';

// Rows whose parts are alternatives (J or K), drawn with a space rather
// than a plus: every other multi-part row is a chord.
const ALTERNATIVE_ROWS = new Set(['ideas-move', 'cadence-move', 'block-move', 'block-move-horizontal']);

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

function previewBacklogItems(today: string, idPrefix: string): BacklogItem[] {
  const enteredAt = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
  return [
    {
      id: idPrefix + '-backlog-1',
      blockId: idPrefix + '-old-block',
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
}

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
  const backlogItems = useMemo(() => previewBacklogItems(today, 'manual-preview'), [today]);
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
                sealed={false}
                onToggleSession={() => undefined}
                onCreate={() => Promise.resolve(null)}
                onPatch={() => Promise.resolve(false)}
              >
                <NowLine minutes={previewMinutes} />
              </DayGrid>
            </div>
          </div>
          <div className="manual-preview-rails">
            <section
              className="shell-panel shell-focus-timer"
              data-slot="focus-timer"
              aria-label="Focus timer"
            >
              <div className="shell-panel-head">
                <h2 className="shell-panel-title shell-kicker">Focus timer</h2>
              </div>
              <div className="focus-timer-card" data-state="current">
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
              </div>
            </section>
            <BacklogPanel
              items={backlogItems}
              status="ok"
              now={now}
              today={today}
              open={true}
              compact
              hideOfflineMark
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
  const [duration, setDuration] = useState(60);
  const [error, setError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  return (
    <div className="habits-dialog urgent-dialog manual-urgent-preview">
      <div className="habits-dialog-head">
        <div className="urgent-dialog-title-row">
          <Icon name="urgent" size={16} className="urgent-dialog-icon" />
          <h2 className="habits-dialog-title">Start urgent task</h2>
        </div>
      </div>
      <p className="habits-dialog-desc">
        Starts right now at the current quarter hour. If a session is running, you can park or
        reschedule it next.
      </p>
      <QuickStart
        title={title}
        busy={false}
        error={error}
        running={{ title: 'Write the week notes' }}
        inputRef={inputRef}
        inputId="manual-quick-start-input"
        placeholder="What needs attention right now?"
        submitLabel="Start now"
        durationMinutes={duration}
        onDurationChange={(value) => {
          setDuration(value);
          setError(null);
        }}
        onCancel={() => {
          setTitle('');
          setError(null);
        }}
        onTitleChange={(value) => {
          setTitle(value);
          if (error) setError(null);
        }}
        onStart={() => setError('This preview writes nothing.')}
      />
    </div>
  );
}

function previewMonthPayload(today: string): MonthPayload {
  const month = today.slice(0, 7);
  const todayNumber = Number(today.slice(8, 10));
  const offDayNumber = todayNumber === 10 ? 11 : 10;
  const cells = monthCells(month);
  const days: MonthDay[] = cells.map((day) => {
    const inMonth = day.slice(0, 7) === month;
    const date = Number(day.slice(8, 10));
    const isToday = day === today;
    const markedOff = inMonth && date === offDayNumber;
    const sealed = inMonth && day < today;
    let plannedMinutes = 0;
    let workedMinutes = 0;
    let slips = 0;
    let hasNote = false;
    if (inMonth && !markedOff) {
      if (isToday) {
        plannedMinutes = 180;
        workedMinutes = 72;
        hasNote = true;
      } else if (date < todayNumber) {
        plannedMinutes = 120 + (date % 4) * 30;
        workedMinutes = plannedMinutes - (date % 3) * 15;
        slips = date % 5 === 0 ? 1 : 0;
        hasNote = date % 4 === 0;
      } else if (date <= todayNumber + 3) {
        plannedMinutes = 90 + (date % 3) * 30;
        hasNote = date % 4 === 0;
      }
    }
    return {
      day,
      known: inMonth,
      sealed,
      markedOff,
      hasNote,
      slips,
      stats: { plannedMinutes, workedMinutes },
    };
  });
  const inMonthDays = days.filter((entry) => entry.known);
  return {
    month,
    days,
    stats: {
      plannedMinutes: inMonthDays.reduce((total, entry) => total + entry.stats.plannedMinutes, 0),
      workedMinutes: inMonthDays.reduce((total, entry) => total + entry.stats.workedMinutes, 0),
      slips: inMonthDays.reduce((total, entry) => total + entry.slips, 0),
      plannedDays: inMonthDays.filter((entry) => entry.stats.plannedMinutes > 0).length,
    },
    firstRecordedDay: `${month}-01`,
    generatedAt: new Date().toISOString(),
    known: true,
  };
}

function MonthSandbox() {
  const today = useMemo(() => dayKeyOf(new Date()), []);
  const month = useMemo(() => previewMonthPayload(today), [today]);
  return (
    <div className="manual-walk-preview" inert>
      <div className="shell-panel shell-panel-month">
        <MonthBoard
          month={month}
          hasRead={true}
          status="ok"
          today={today}
          selectedDay={today}
          onPrevMonth={() => undefined}
          onNextMonth={() => undefined}
          onThisMonth={() => undefined}
          onBackToDay={() => undefined}
          onRetry={() => undefined}
          onOpenDay={() => undefined}
          compact
          hideOfflineMark
        />
      </div>
    </div>
  );
}

function BacklogSandbox() {
  const today = useMemo(() => dayKeyOf(new Date()), []);
  const now = useMemo(() => new Date(), []);
  const items = useMemo(() => previewBacklogItems(today, 'manual-walk'), [today]);
  const refuseBacklog = async (): Promise<BacklogWriteResult> => previewRefused();
  return (
    <div className="manual-walk-preview">
      <BacklogPanel
        items={items}
        status="ok"
        now={now}
        today={today}
        open={true}
        compact
        hideOfflineMark
        onToggle={() => undefined}
        onNote={refuseBacklog}
        onReschedule={refuseBacklog}
        onDrop={refuseBacklog}
        onRetry={() => undefined}
      />
    </div>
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
      markedOff: false,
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

function previewNotes(today: string): ListedNote[] {
  const stamp = today + 'T09:00:00.000Z';
  const previous = addDays(today, -1);
  return [
    {
      id: `manual-note-${today}`,
      date: today,
      title: 'Notes for the day',
      markdown: [
        '## Notes for the day',
        '',
        '- [x] Read and plan',
        '- [ ] Write the week notes',
      ].join('\n'),
      createdAt: stamp,
      updatedAt: stamp,
    },
    {
      id: `manual-note-${previous}`,
      date: previous,
      title: '',
      markdown: 'Keep the afternoon open for a walk and a reset.',
      createdAt: previous + 'T17:10:00.000Z',
      updatedAt: previous + 'T17:10:00.000Z',
    },
  ];
}

function previewIdeas(today: string): Idea[] {
  const stamp = today + 'T09:00:00.000Z';
  return [
    {
      id: 'manual-preview-idea-1',
      title: 'Sketch a weekly review',
      body: 'A fifteen-minute Friday ritual before the week closes.',
      status: 'open',
      actionTaken: '',
      qOrder: 0,
      tags: ['ritual'],
      dropReason: null,
      createdAt: stamp,
      updatedAt: stamp,
      droppedAt: null,
      picks: [
        {
          blockId: 'manual-preview-pick-1',
          day: today,
          startMin: 540,
          endMin: 570,
        },
      ],
    },
    {
      id: 'manual-preview-idea-2',
      title: 'Tidy the reading list',
      body: 'Keep only what still matters.',
      status: 'open',
      actionTaken: '',
      qOrder: 1,
      tags: ['reading'],
      dropReason: null,
      createdAt: stamp,
      updatedAt: stamp,
      droppedAt: null,
      picks: [],
    },
  ];
}

function CadenceSandbox() {
  const today = useMemo(() => dayKeyOf(new Date()), []);
  const notes = useMemo(() => previewNotes(today), [today]);
  const ideas = useMemo(() => previewIdeas(today), [today]);
  const entries = useMemo(
    () => sortEntries([...noteEntries(notes), ...ideaEntries(ideas)]),
    [notes, ideas],
  );
  const refuseIdea = async (): Promise<IdeaWriteResult> => previewRefused();
  return (
    <div className="manual-walk-preview manual-sandbox-cadence" inert>
      <CadenceView
        entries={entries}
        notesStatus="ready"
        ideasStatus="ok"
        unsavedIds={new Set<string>()}
        today={today}
        onOpenDay={() => undefined}
        onCreateIdea={refuseIdea}
        onPickIdea={refuseIdea}
        onPatchIdea={refuseIdea}
        onRetryIdeas={() => undefined}
        onReloadNotes={() => undefined}
      />
    </div>
  );
}

function NotesAndLogSandbox({ today }: { today: string }) {
  const note = ['## Notes for the day', '', '- [x] Read and plan', '- [ ] Write the week notes'].join(
    '\n',
  );
  return (
    <div className="manual-preview manual-notes-log">
      <div className="manual-preview-head">
        <p className="manual-preview-title">Note and event log</p>
        <p className="manual-preview-note">Example only — writes nothing.</p>
      </div>
      <div className="manual-notes-log-grid">
        <article className="manual-sandbox-card" aria-label={'Example note for ' + today}>
          <p className="manual-sandbox-label">Today’s note</p>
          <NoteMarkdown markdown={note} />
        </article>
        <ol className="manual-sandbox-log" aria-label="Example event log">
          <li>
            <span className="manual-sandbox-time">09:00</span>
            <span>Block created: Read and plan</span>
            <span className="manual-sandbox-actor">you</span>
          </li>
          <li>
            <span className="manual-sandbox-time">09:12</span>
            <span>Session started: Write the week notes</span>
            <span className="manual-sandbox-actor">you</span>
          </li>
          <li>
            <span className="manual-sandbox-time">09:14</span>
            <span>Block scheduled: Walk and reset</span>
            <span className="manual-sandbox-actor manual-sandbox-agent">agent</span>
          </li>
        </ol>
      </div>
    </div>
  );
}

function AgentFlowSandbox() {
  const [step, setStep] = useState(0);
  const steps = [
    'Turn on Allow AI agent access in the dashboard’s AI Agent dialog — one toggle for both external MCP tools and browser-native AI.',
    'Copy the setup prompt from the dialog or point your agent at /llms.txt.',
    'Keep a dashboard tab open: a background tab keeps working until closed. Agent writes show an agent badge in the Activity Log, and wipe, import and seal stay human-only.',
  ];
  return (
    <div className="manual-preview manual-agent-sandbox">
      <div className="manual-preview-head">
        <p className="manual-preview-title">AI Agent setup</p>
        <p className="manual-preview-note">Opt-in · one toggle · preview writes nothing.</p>
      </div>
      <ol className="manual-agent-steps">
        {steps.map((text, index) => (
          <li key={text} data-active={index === step ? 'true' : undefined}>
            <span className="manual-agent-step-index" aria-hidden="true">
              {index + 1}
            </span>
            <span>{text}</span>
          </li>
        ))}
      </ol>
      <div className="manual-agent-actions">
        <button
          type="button"
          className="manual-agent-next motion-press"
          onClick={() => setStep((value) => (value + 1) % steps.length)}
        >
          Next step
        </button>
        <code className="manual-agent-command">npx -y @mcp-b/webmcp-local-relay@latest</code>
      </div>
      <p className="manual-agent-foot" role="status">
        {step === 2
          ? 'The Activity Log shows the agent badge beside every agent-committed fact; wipe, import and seal stay human-only.'
          : 'Wipe, import and seal stay human-only.'}
      </p>
    </div>
  );
}

export function Manual() {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const today = useMemo(() => dayKeyOf(new Date()), []);
  const walkOffsetTop = Math.round(120 - PREVIEW_START_MINUTES * 0.9);

  useEffect(() => {
    const node = scrollRef.current;
    if (node && typeof node.focus === 'function') node.focus({ preventScroll: true });
  }, []);

  const refuseHabit = async (): Promise<HabitWriteResult> => previewRefused();
  const refuseRadio = (): void => undefined;
  const homeLink = homeHref();
  const dashboardLink = dashboardHref();

  return (
    <div className="manual">
      <header className="manual-bar">
        <a className="manual-brand" href={homeLink} aria-label="PPBoard · Manual — Home">
          <BrandMark size={24} />
          <p className="manual-mark">PPBoard · Manual</p>
        </a>
        <nav className="manual-nav" aria-label="Manual navigation">
          <a className="manual-nav-link" href={homeLink}>
            Home
          </a>
          <a className="manual-nav-link manual-nav-primary motion-press" href={dashboardLink}>
            Open Dashboard
          </a>
        </nav>
      </header>

      <main
        className="manual-scroll"
        ref={scrollRef}
        tabIndex={-1}
        id="manual-main"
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
              <p className="manual-hero-note">
                Try the examples below. Every preview writes nothing.
              </p>
            </div>
            <LandingPreview />
          </header>

          <div className="manual-walk">
            <section className="manual-walk-item" aria-labelledby="manual-walk-timeline">
              <div className="manual-walk-copy">
                <h2 id="manual-walk-timeline">Day timeline</h2>
                <p>
                  A day runs from 00:00 to 24:00, and the line marks where now sits in it. Click or
                  drag to plan a block. On load the timeline scrolls to Now, and the Now jump pill
                  brings you back whenever you scroll away. Mark off day keeps a streak intact and
                  offers to sweep planned blocks back to the Backlog; Resume day opens the day for
                  planning again.
                </p>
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

            <section className="manual-walk-item" aria-labelledby="manual-walk-plan">
              <div className="manual-walk-copy">
                <h2 id="manual-walk-plan">Month &amp; Week</h2>
                <p>
                  Month sits in the left rail: click any day to open its Day timeline and schedule.
                  Week (<kbd>W</kbd>) in the top tabs opens a 7-day planning board showing daily
                  totals, off days, blocks you can move between days, Backlog and Ideas. The top
                  tabs are Day (<kbd>D</kbd>), Week (<kbd>W</kbd>) and Cadence (<kbd>C</kbd>).
                </p>
              </div>
              <MonthSandbox />
            </section>

            <section className="manual-walk-item" aria-labelledby="manual-walk-quickstart">
              <div className="manual-walk-copy">
                <h2 id="manual-walk-quickstart">Quick start</h2>
                <p>
                  In the Dashboard, click Urgent in the Day toolbar to start an immediate block
                  right now. You can also type a task and press Enter to start it now.
                </p>
              </div>
              <div className="manual-walk-preview">
                <WalkQuickStart />
              </div>
            </section>

            <section className="manual-walk-item" aria-labelledby="manual-walk-backlog">
              <div className="manual-walk-copy">
                <h2 id="manual-walk-backlog">Backlog</h2>
                <p>
                  What a block did not finish lands here, with its cause, until you schedule, defer
                  or dismiss it.
                </p>
              </div>
              <BacklogSandbox />
            </section>

            <section className="manual-walk-item" aria-labelledby="manual-walk-habits">
              <div className="manual-walk-copy">
                <h2 id="manual-walk-habits">Habits</h2>
                <p>A habit is ticked by the day, never by adding a zero-length block.</p>
              </div>
              <div className="manual-walk-preview" inert>
                <section
                  className="shell-panel shell-panel-habits"
                  aria-label="Habits"
                >
                  <div className="shell-panel-head">
                    <h2 className="shell-panel-title shell-kicker">Habits</h2>
                  </div>
                  <HabitsPanel
                    payload={previewHabitsPayload(today)}
                    status="ok"
                    unsavedDays={new Set<string>()}
                    busy={false}
                    onTick={() => undefined}
                    onCreate={refuseHabit}
                    onRetire={refuseHabit}
                    onRetry={() => undefined}
                    compact
                    hideHeading
                    hideOfflineMark
                  />
                </section>
              </div>
            </section>

            <section className="manual-walk-item" aria-labelledby="manual-walk-cadence">
              <div className="manual-walk-copy">
                <h2 id="manual-walk-cadence">Cadence</h2>
                <p>
                  Ideas wait in a queue, in order, until you pick one into the day. Every note and
                  idea stays searchable in Cadence.
                </p>
              </div>
              <CadenceSandbox />
            </section>

            <section className="manual-walk-item" aria-labelledby="manual-walk-notes">
              <div className="manual-walk-copy">
                <h2 id="manual-walk-notes">Notes, Cadence &amp; Log</h2>
                <p>
                  Every day holds multiple Markdown notes — press <kbd>/</kbd> from any day, or
                  open a day’s notes sidebar in Cadence (<kbd>C</kbd>) and pick any note to edit in
                  the centered modal. You can also add a note directly using Note for a day… and Add.
                  Activity log (<kbd>L</kbd>) sits in the right rail and opens a chronological
                  read-only drawer tagged with you or agent. Every action is written as it happens,
                  in order, and nothing is edited after.
                </p>
              </div>
              <NotesAndLogSandbox today={today} />
            </section>

            <section className="manual-walk-item" aria-labelledby="manual-walk-agent">
              <div className="manual-walk-copy">
                <h2 id="manual-walk-agent">AI Agent (WebMCP)</h2>
                <p>
                  Optional WebMCP tools let an external agent or browser-native AI read and schedule
                  through the same log. One Allow AI agent access toggle enables both; copy the setup
                  prompt from the dialog or point your agent at /llms.txt. A background tab keeps
                  working until closed, agent writes show an agent badge in the Activity Log, and
                  wipe, import and seal stay human-only. Nothing runs until you opt in.
                </p>
              </div>
              <AgentFlowSandbox />
            </section>

            <section className="manual-walk-item" aria-labelledby="manual-walk-radio">
              <div className="manual-walk-copy">
                <h2 id="manual-walk-radio">Radio</h2>
                <p>
                  Focus synth offers five offline procedural soundscapes — brown noise, pink noise,
                  rain, warm pad and pulse — with zero network. Optional Nightride FM live streams
                  load only when you press Play, nothing streams on load, and the volume slider has
                  its own dedicated row.
                </p>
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
                <h2 id="manual-walk-storage">Storage &amp; Alerts</h2>
                <p>
                  Everything lives in this browser by default with no account and zero tracking.
                  Optional accountless E2EE sync &amp; encrypted cloud backup (on Cloudflare Durable
                  Objects, or self-hosted via <code>VITE_SYNC_RELAY_URL</code>) lives at{' '}
                  <code>/sync</code>. The Storage drawer holds archive .zip export and restore,
                  Export Day / Week .ics, the browser storage protection check (Persist), and the
                  auto-export folder for daily backups.
                </p>
              </div>
              <div className="manual-walk-preview">
                <dl className="manual-facts manual-walk-storage-facts">
                  <div className="manual-fact">
                    <dt>Where it lives</dt>
                    <dd>IndexedDB in this browser, on this device. The events are the record.</dd>
                  </div>
                  <div className="manual-fact">
                    <dt>In Storage</dt>
                    <dd>
                      Archive .zip export and restore, Export Day / Week .ics, the browser storage
                      protection check (Persist), and the auto-export folder.
                    </dd>
                  </div>
                  <div className="manual-fact">
                    <dt>Last export</dt>
                    <dd>Shown in the Storage drawer, with the time since it happened.</dd>
                  </div>
                  <div className="manual-fact">
                    <dt>Alerts, Sync &amp; Home</dt>
                    <dd>
                      In-page reminders appear at the top of the dashboard with Dismiss, and Dismiss
                      all when several stack up. Home sits beside the date on the left; Sync sits
                      between AI Agent and Alerts ahead of Guide and Storage on the right.
                    </dd>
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
                Local-first by default with zero accounts and zero tracking. Once loaded, the
                page works with the network unplugged. Optional accountless E2EE sync &amp;
                encrypted cloud backup on Cloudflare Durable Objects (self-hostable via{' '}
                <code>VITE_SYNC_RELAY_URL</code>) is off until you turn it on at{' '}
                <code>/sync</code>.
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
                On load the Day timeline scrolls to the Now line; if you scroll away, the
                Now jump pill in the timeline bar jumps back to it. The Month rail and
                the Week board (<kbd>W</kbd>) show the same days with daily totals, planned
                and worked marks, and explicit off days; <kbd>D</kbd> opens Day and{' '}
                <kbd>C</kbd> opens Cadence.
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
                A day with no blocks is not automatically an off day. Use Mark off day to
                mark it off deliberately; it stays neutral, keeps the streak intact, and
                offers to sweep planned blocks back to the Backlog. Press Resume day to make
                the day active again. A clean day is one whose blocks all reached at least
                90% coverage, with no misses.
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
                    The Storage drawer has the browser storage protection check (Persist) and
                    a button that asks, and says whether the request was granted. Until it
                    is, the browser may delete the data if the disk fills.
                  </dd>
                </div>
                <div className="manual-fact">
                  <dt>Last export</dt>
                  <dd>
                    Shown in the Storage drawer, with the time since it happened.
                  </dd>
                </div>
              </dl>
              <p>
                Home sits beside the date on the left of the header and returns to the landing
                page. On the right, Sync sits between AI Agent and Alerts ahead of Guide and
                Storage. Alerts can show in-page reminders at the top of the dashboard; press
                Dismiss for one reminder, or Dismiss all when several reminders are stacked.
              </p>
              <p>
                The events are what the dashboard keeps. On open, they are replayed into a local
                SQL view, and a checkpoint makes that next open fast. If the checkpoint
                fails its own consistency check, it is deleted and rebuilt from the events.
              </p>
              <p>
                By default the data belongs to this browser profile on this device: a
                different browser, profile, or device starts empty until you import a
                backup or turn on optional accountless E2EE sync at <code>/sync</code>.
                Synced devices merge event logs automatically and keep concurrent offline
                note edits as a <code>(sync conflict)</code> copy.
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
                  <strong>Another device.</strong> Without Sync enabled, a second device
                  starts with its own empty copy — a manual export or archive restore is
                  how data moves between them. With optional E2EE sync turned on at{' '}
                  <code>/sync</code>, encrypted chunks are kept in an accountless mailbox
                  on Cloudflare Durable Objects (or your self-hosted relay), and Wipe
                  lets you either unlink just this device or delete the remote copy too.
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
                Export now lives in the Storage drawer, with the time since the last export
                beside it. The same drawer holds Export Day / Week <code>.ics</code>{' '}
                snapshots for the open view, archive <code>.zip</code> export and restore, the
                browser storage protection check (<code>Persist</code>), and the auto-export
                folder. One archive export is one .zip file: <code>events.jsonl</code>,{' '}
                <code>state.sqlite</code>, and <code>manifest.json</code> with the format
                version, the app version, the export time, the event count, the last
                sequence number, and a SHA-256 of both data files.
              </p>
              <p>
                Restore from the Storage drawer checks the hashes, the counts, the seq order
                and the database header, replays the events into a scratch database, and
                shows the current and incoming counts and date ranges before it replaces
                anything. The swap is one write, so it never half-imports.
              </p>
              <p>
                On Chromium desktop you can choose a backup folder in Storage. Auto-export
                writes <code>backup-YYYY-MM-DD.zip</code> once a day, on the first open of
                the day, whenever the record is not empty, and keeps the last 14. If the
                folder loses permission, a banner offers to re-authorize it.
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
                <li>Close the open drawer or panel: a note, the log, a sheet, or the open backlog or habits panel.</li>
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
              ))}
            </section>

            <footer className="manual-foot">
              <p>
                This page is text and live examples. It opens with the network unplugged, and it is
                the same words whenever you come back.
              </p>
              <div className="manual-foot-legal">
                <LegalDialog />
              </div>
            </footer>
          </div>
        </div>
      </main>
    </div>
  );
}
