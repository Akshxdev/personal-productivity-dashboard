import { useEffect, useMemo, useState } from 'react';
import { REQUEST_TIMEOUT_MS, fetchDay, type DayPayload } from './api';
import { readSnapshot, writeSnapshot, type Snapshot } from './cache';
import { DayGrid } from './DayGrid';
import { NowLine } from './NowLine';
import { dayBounds, dayOf, minutesSinceDayStart } from '../service/day.mjs';

const WEEKDAY = new Intl.DateTimeFormat('en-GB', { weekday: 'long' });
const DAY_MONTH = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'long' });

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
  const [offline, setOffline] = useState(false);
  const [now, setNow] = useState<Date>(() => new Date());

  useEffect(() => {
    const timer = window.setInterval(() => setNow(new Date()), 1000);
    return () => window.clearInterval(timer);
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
        writeSnapshot(payload);
        setOffline(false);
      })
      .catch(() => {
        if (!active) return;
        // Keep the cached view. The grid stays; only the header gains a mark.
        setOffline(true);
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
        {offline ? (
          <p className="offline" role="status">
            <span className="offline-dot" aria-hidden="true" />
            offline · not saved
          </p>
        ) : null}
      </header>

      <div className="day-scroll">
        <DayGrid blocks={visiblePlan?.blocks ?? []}>
          <NowLine minutes={nowMinutes} />
        </DayGrid>
      </div>
    </main>
  );
}
