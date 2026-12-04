import { useEffect, useMemo, useRef, useState } from 'react';
import { REQUEST_TIMEOUT_MS, fetchDay, type DayPayload } from './api';
import { readSnapshot, writeSnapshot, type Snapshot } from './cache';
import { DayGrid } from './DayGrid';
import { NowLine } from './NowLine';
import { dayBounds, dayOf, minutesSinceDayStart } from '../service/day.mjs';

const WEEKDAY = new Intl.DateTimeFormat('en-GB', { weekday: 'long' });
const DAY_MONTH = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'long' });

/**
 * One mark, three states. `ok` hides it; the other two say what is true and
 * never turn the page into an error screen.
 */
type DayStatus = 'ok' | 'offline' | 'not-saved';

const STATUS_MARK: Record<Exclude<DayStatus, 'ok'>, string> = {
  offline: 'offline · not saved',
  'not-saved': 'not saved · storage full',
};

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

function clockLabel(date: Date): string {
  return `${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`;
}

export function App() {
  // Read the snapshot in the state initializer: it runs during the first
  // render, so the grid is painted before the service has answered.
  const [snapshot] = useState<Snapshot | null>(() => readSnapshot());
  const [plan, setPlan] = useState<DayPayload | null>(null);
  const [status, setStatus] = useState<DayStatus>('ok');
  const [now, setNow] = useState<Date>(() => new Date());
  const scrollRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const timer = window.setInterval(() => setNow(new Date()), 1000);
    return () => window.clearInterval(timer);
  }, []);

  // The day is 1296px tall, so the present moment is usually below the fold.
  // Bring it about a third of the way down once, on mount. Doing this on every
  // tick would fight someone reading the morning.
  useEffect(() => {
    const container = scrollRef.current;
    if (!container) return;
    const line = container.querySelector<HTMLElement>('.now-line');
    if (!line) return;

    const lineTop =
      line.getBoundingClientRect().top -
      container.getBoundingClientRect().top +
      container.scrollTop;
    const target = lineTop - container.clientHeight / 3;
    if (target > 0) container.scrollTop = target;
  }, []);

  const displayedDay = dayOf(now);

  // Quantized to 30 seconds: the line moves every half minute, not every tick.
  const nowMinutes = Math.floor(minutesSinceDayStart(now) * 2) / 2;

  // A snapshot from a previous day must never render under today's header.
  const cachedPlan =
    snapshot && snapshot.payload.date === displayedDay ? snapshot.payload : null;
  const visiblePlan = plan && plan.date === displayedDay ? plan : cachedPlan;

  useEffect(() => {
    let active = true;
    const controller = new AbortController();

    fetchDay(displayedDay, {
      signal: controller.signal,
      timeoutMs: REQUEST_TIMEOUT_MS,
    })
      .then((payload) => {
        if (!active) return;
        setPlan(payload);
        // The service answered; say so only if the snapshot reached storage.
        setStatus(writeSnapshot(payload) ? 'ok' : 'not-saved');
      })
      .catch(() => {
        if (!active) return;
        // Keep the cached view. The grid stays; only the header gains a mark.
        setStatus('offline');
      });

    return () => {
      active = false;
      controller.abort();
    };
  }, [displayedDay]);

  const label = useMemo(() => {
    const { start } = dayBounds(displayedDay);
    return { weekday: WEEKDAY.format(start), rest: DAY_MONTH.format(start) };
  }, [displayedDay]);

  return (
    <main className="page">
      <header className="page-header">
        <h1 className="page-title">
          {label.weekday} <span>{label.rest}</span>
        </h1>
        <span className="clock mono" aria-label="Local time">
          {clockLabel(now)}
        </span>
        {status !== 'ok' ? (
          <p className="status-mark" role="status">
            <span className="status-dot" aria-hidden="true" />
            {STATUS_MARK[status]}
          </p>
        ) : null}
      </header>

      <div className="day-scroll" ref={scrollRef}>
        <DayGrid blocks={visiblePlan?.blocks ?? []}>
          <NowLine minutes={nowMinutes} />
        </DayGrid>
      </div>
    </main>
  );
}
