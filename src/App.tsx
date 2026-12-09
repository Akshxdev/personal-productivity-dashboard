import { useWorkspace } from './app/useWorkspace';
import { CurrentStrip } from './CurrentStrip';
import { AlertBanner, AlertsPanel } from './AlertsPanel';
import { DayGrid } from './DayGrid';
import { IdeasPanel } from './IdeasPanel';
import { HabitsPanel } from './HabitsPanel';
import { BacklogPanel } from './BacklogPanel';
import { InterruptSheet } from './InterruptSheet';
import { QuickStart } from './QuickStart';
import { LogDrawer } from './LogDrawer';
import { NoteDrawer } from './NoteDrawer';
import { NowLine } from './NowLine';
import { WeekBoard } from './WeekBoard';
import { MonthBoard } from './MonthBoard';
import { clockLabel } from './time';
import { STATUS_MARK } from './app/dayStatus';
import { countOpen } from './ideas';
import { shiftMonth } from './month';
import { shiftWeek } from './week';

/**
 * The legacy page: the v1 layout over the shared workspace. It stays reachable
 * at `?legacy=1` until ticket #32 removes it; the shell is the shipped app.
 */
export function App() {
  const {
    status,
    unsavedIds,
    ideas,
    ideasStatus,
    unsavedIdeaIds,
    ideasOpen,
    setIdeasOpen,
    habits,
    habitsStatus,
    habitsWriting,
    habitsOpen,
    setHabitsOpen,
    unsavedHabitDays,
    backlog,
    backlogStatus,
    backlogOpen,
    setBacklogOpen,
    now,
    sessionBusy,
    quickTitle,
    setQuickTitle,
    quickBusy,
    quickError,
    setQuickError,
    interrupt,
    interruptBusy,
    interruptError,
    backlogFocusId,
    quickInputRef,
    sessionError,
    noteDay,
    setNoteDay,
    logOpen,
    setLogOpen,
    view,
    setView,
    setWeekAnchor,
    weekStatus,
    setMonthAnchor,
    monthStatus,
    setMonthReload,
    scrollRef,
    weekRef,
    monthRef,
    viewTabsRef,
    ideasToggleRef,
    habitsToggleRef,
    logToggleRef,
    displayedDay,
    weekStartKey,
    readWeek,
    boardWeek,
    readMonth,
    boardMonth,
    openNote,
    closeHabits,
    closeLog,
    nowMinutes,
    visiblePlan,
    runSessionWrite,
    handleQuickStart,
    resolveInterruption,
    cancelInterruption,
    clearBacklogFocus,
    present,
    toggleSession,
    handleCreate,
    handlePatch,
    handleHabitTick,
    handleCreateHabit,
    handleRetireHabit,
    retryHabits,
    retryIdeas,
    handleCreateIdea,
    handlePatchIdea,
    handlePickIdea,
    handleBacklogNote,
    handleBacklogDoneLate,
    handleBacklogDrop,
    handleBacklogReschedule,
    retryBacklog,
    handleWeekMove,
    handleWeekCopy,
    handleWeekReschedule,
    handleWeekPickIdea,
    retryWeek,
    closeIdeas,
    label,
    sealed,
    alerts,
    stripTitle,
    stripWindow,
    stripNote,
    canStart,
    dayStats,
    plannedLabel,
    workedLabel,
  } = useWorkspace();


  return (
    <main className="page">
      <header className="page-header">
        <h1 className="page-title">
          {label.weekday} <span>{label.rest}</span>
        </h1>
        <span className="clock mono" aria-label="Local time">
          {clockLabel(now)}
        </span>
        <p className="day-stats mono" data-state={dayStats ? 'ready' : 'loading'}>
          <span>
            planned <span className="day-stats-value">{plannedLabel}</span>
          </span>
          <span>
            worked <span className="day-stats-value">{workedLabel}</span>
          </span>
        </p>
        <div className="header-actions">
          {/* Two views of the same facts. The day keeps its grid and its scroll
              while the week is open, so switching back changes nothing. */}
          <div className="view-tabs" role="group" aria-label="View" ref={viewTabsRef}>
            <button
              type="button"
              className="view-tab"
              aria-pressed={view === 'day'}
              onClick={() => setView('day')}
            >
              Day
            </button>
            <button
              type="button"
              className="view-tab"
              aria-pressed={view === 'week'}
              aria-keyshortcuts="w"
              title="The week's plan (w)"
              onClick={() => setView('week')}
            >
              Week
            </button>
            <button
              type="button"
              className="view-tab"
              aria-pressed={view === 'month'}
              aria-keyshortcuts="m"
              title="The month at a glance (m)"
              onClick={() => setView('month')}
            >
              Month
            </button>
          </div>
          {sealed ? (
            <p className="status-mark sealed-mark" role="status">
              <span className="status-dot" aria-hidden="true" />
              sealed · read only
            </p>
          ) : null}
          {status !== 'ok' ? (
            <p className="status-mark" role="status">
              <span className="status-dot" aria-hidden="true" />
              {STATUS_MARK[status]}
            </p>
          ) : null}
          {/* The month grid reaches the same drawer through `openNote(day)`; the
              header button is the keyboard-first way in from the day view. */}
          <button
            type="button"
            className="note-open"
            onClick={() => openNote(displayedDay)}
            aria-expanded={noteDay !== null}
            aria-controls="note-drawer"
            aria-keyshortcuts="/"
            title="Note for this day (/)"
          >
            Note
          </button>
          <button
            type="button"
            ref={logToggleRef}
            className="log-toggle"
            aria-expanded={logOpen}
            aria-controls={logOpen ? 'log-drawer' : undefined}
            aria-keyshortcuts="l"
            title="This day's log (l)"
            onClick={() => (logOpen ? closeLog() : setLogOpen(true))}
          >
            Log
          </button>
          <button
            type="button"
            ref={ideasToggleRef}
            className="ideas-toggle"
            aria-expanded={ideasOpen}
            aria-controls={ideasOpen ? 'ideas-panel' : undefined}
            onClick={() => setIdeasOpen((open) => !open)}
          >
            Ideas
            {ideas ? ` · ${countOpen(ideas)} open` : ''}
          </button>
          <button
            type="button"
            ref={habitsToggleRef}
            className="habits-toggle"
            aria-expanded={habitsOpen}
            aria-controls={habitsOpen ? 'habits-panel' : undefined}
            aria-keyshortcuts="h"
            title="Habits and the streak (h)"
            onClick={() => (habitsOpen ? closeHabits() : setHabitsOpen(true))}
          >
            Habits
            {habits && habits.streak.current > 0 ? ` · ${habits.streak.current}` : ''}
          </button>
        </div>
      </header>

      {view === 'day' ? (
        <>
          <CurrentStrip
            state={present.state}
            loading={visiblePlan === null && status === 'ok'}
            title={stripTitle}
            windowLabel={stripWindow}
            note={stripNote}
            queued={present.state === 'current' ? present.queued : null}
            elapsed={present.state === 'current' ? present.elapsed : null}
            busy={sessionBusy}
            error={sessionError}
            canStart={canStart}
            onStart={() => {
              if (present.named) toggleSession(present.named);
            }}
            onStop={() => {
              const running = present.openSession?.blockId;
              if (running) runSessionWrite('stop', running);
            }}
          />

          {/* The permanent quick-start line: an interruption is one line of
              typing and Enter, and any answer about the displaced work is
              recorded. */}
          <QuickStart
            title={quickTitle}
            busy={quickBusy || interrupt !== null}
            error={quickError}
            inputRef={quickInputRef}
            onTitleChange={(value) => {
              setQuickTitle(value);
              if (quickError) setQuickError(null);
            }}
            onStart={handleQuickStart}
          />
        </>
      ) : null}

      {/* An alert is about the day's blocks, not about which view is open. It
          stays mounted above both, so planning the week never swallows one. */}
      <AlertBanner alerts={alerts} />
      <AlertsPanel alerts={alerts} offline={status === 'offline'} />

      <div className="page-body" hidden={view !== 'day'} aria-hidden={view !== 'day'}>
        <div className="day-scroll" ref={scrollRef}>
          <DayGrid
            day={displayedDay}
            blocks={visiblePlan?.blocks ?? []}
            nowMinutes={nowMinutes}
            unsavedIds={unsavedIds}
            runningId={present.openSession?.blockId ?? null}
            elapsed={present.elapsed}
            sealed={sealed}
            onToggleSession={toggleSession}
            onCreate={handleCreate}
            onPatch={handlePatch}
          >
            <NowLine minutes={nowMinutes} />
          </DayGrid>
        </div>

        {habitsOpen ? (
          <HabitsPanel
            payload={habits}
            status={habitsStatus}
            unsavedDays={unsavedHabitDays}
            busy={habitsWriting}
            onTick={handleHabitTick}
            onCreate={handleCreateHabit}
            onRetire={handleRetireHabit}
            onRetry={retryHabits}
          />
        ) : null}

        {ideasOpen ? (
          <IdeasPanel
            day={displayedDay}
            sealed={sealed}
            ideas={ideas}
            status={ideasStatus}
            unsavedIds={unsavedIdeaIds}
            onCreate={handleCreateIdea}
            onPatch={handlePatchIdea}
            onPick={handlePickIdea}
            onRetry={retryIdeas}
            onClose={closeIdeas}
          />
        ) : null}

        {logOpen ? (
          <LogDrawer key={displayedDay} day={displayedDay} onClose={closeLog} />
        ) : null}

        {noteDay ? (
          <NoteDrawer day={noteDay} onClose={() => setNoteDay(null)} />
        ) : null}
      </div>

      {/* The week: seven columns of the same day projections, the twin bar
          planned against worked, and the backlog pinned beside them. The day
          view stays mounted above, so its scroll and its draft survive. */}
      {view === 'month' ? (
        <MonthBoard
          boardRef={monthRef}
          month={boardMonth}
          hasRead={readMonth !== null}
          status={monthStatus}
          today={displayedDay}
          currentWeekStart={weekStartKey}
          onPrevMonth={() => setMonthAnchor((anchor) => shiftMonth(anchor, -1))}
          onNextMonth={() => setMonthAnchor((anchor) => shiftMonth(anchor, 1))}
          onThisMonth={() => setMonthAnchor(displayedDay)}
          onBackToDay={() => setView('day')}
          onRetry={() => setMonthReload((count) => count + 1)}
          onOpenDay={(day) => {
            setView('day');
            openNote(day);
          }}
        />
      ) : null}

      {view === 'week' ? (
        <div className="page-body week-body">
          <WeekBoard
            boardRef={weekRef}
            week={boardWeek}
            hasRead={readWeek !== null}
            status={weekStatus}
            today={displayedDay}
            now={now}
            ideas={ideas}
            ideasStatus={ideasStatus}
            backlog={backlog}
            backlogStatus={backlogStatus}
            onBackToDay={() => setView('day')}
            onPrevWeek={() => setWeekAnchor((anchor) => shiftWeek(anchor, -1))}
            onNextWeek={() => setWeekAnchor((anchor) => shiftWeek(anchor, 1))}
            onThisWeek={() => setWeekAnchor(displayedDay)}
            onRetry={retryWeek}
            onMoveBlock={handleWeekMove}
            onCopyPlan={handleWeekCopy}
            onRescheduleBacklog={handleWeekReschedule}
            onRetryBacklog={retryBacklog}
            onPickIdea={handleWeekPickIdea}
          />
        </div>
      ) : null}

      {/* Bottom-left, collapsed to a count and the oldest age. It sits above
          the grid, not in the flow, so opening it never moves the day. The
          week board carries its own strip, so this one waits with the day. */}
      {view === 'day' ? (
        <BacklogPanel
          items={backlog}
          status={backlogStatus}
          now={now}
          today={displayedDay}
          open={backlogOpen}
          onToggle={() => setBacklogOpen((open) => !open)}
          onNote={handleBacklogNote}
          onReschedule={handleBacklogReschedule}
          onDoneLate={handleBacklogDoneLate}
          onDrop={handleBacklogDrop}
          onRetry={retryBacklog}
          focusNoteId={backlogFocusId}
          onNoteFocused={clearBacklogFocus}
        />
      ) : null}

      {/* The service's question, not the page's. Cancel closes it without a
          request, so no event and no state change. */}
      {interrupt ? (
        <InterruptSheet
          prompt={interrupt}
          busy={interruptBusy}
          error={interruptError}
          onResolve={resolveInterruption}
          onCancel={cancelInterruption}
        />
      ) : null}
    </main>
  );
}
