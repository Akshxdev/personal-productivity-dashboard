import { randomUUID } from 'node:crypto';
import { dayOf, isDayKey, minutesSinceDayStart } from './day.mjs';
import { appendEvent, transact } from './events.mjs';
import { isDaySealed, sealedDayFailure } from './seal.mjs';
import { markedOffDays } from './off-day-state.mjs';
import { DONE_COVERAGE } from './coverage.mjs';

/**
 * Habits are their own ticks, not blocks. A habit is a standing commitment
 * ("Read 20 pages") that a person ticks on a day; a tick is an event, and a
 * tick is never faked with a zero-length block. Ticking a habit does not move
 * coverage, planned minutes or a block's own bar: it is a fact about the day,
 * recorded beside the schedule rather than on it.
 *
 * A habit is a mutable record like a task: it has a name, an order, and it can
 * be retired (retiring keeps every tick, because the history is the point).
 * `habits` and `habit_ticks` are projections of the event log and can be
 * emptied and replayed, exactly like blocks and sessions.
 *
 * The event vocabulary, each with a fixed payload:
 *
 *   habit_created  { habitId, title, order }
 *   habit_renamed  { habitId, from, to }
 *   habit_retired  { habitId }                 — no delete; the ticks stay
 *   habit_ticked   { habitId, day }             — the event's day is the tick's day
 *   habit_unticked { habitId, day }             — the undo of a tick, and a fact
 *
 * A tick is idempotent per (habit, day): the projection holds one row for that
 * pair, so a repeat tick writes nothing and changes nothing. Ticking a habit
 * that does not exist — or is retired — is refused, never invented.
 *
 * The streak rule is the owner's, pinned 2026-12-05, and it lives in exactly
 * one function in this file (`streakFrom`) so the page and the service cannot
 * disagree about it.
 */

export const HABIT_MIN_TITLE_LENGTH = 1;
export const HABIT_MAX_TITLE_LENGTH = 80;
export const MAX_HABITS = 12;

/**
 * The completion criteria of a clean day, as ONE named constant. The ticket
 * body says: "every block at 90% coverage or more with no misses". The number
 * is not repeated in the UI or in a route: `cleanDayOf` reads it, and the page
 * renders whatever the service derived.
 *
 * The boundary is inclusive: exactly 0.9 coverage is done (see
 * `coverage.mjs`), so a block at exactly the threshold is met, and the test
 * pins that edge.
 */
export const CLEAN_DAY_COVERAGE = DONE_COVERAGE;

/** A day is scheduled when at least one block exists on it. */
export const SCHEDULED_MINUTES = 1;

/** The seven days a habit grid draws, ending with `day`. */
export const HABIT_WINDOW_DAYS = 7;

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * @param {string} error
 * @param {string} detail
 * @param {number} [status]
 * @returns {{ ok: false, error: string, detail: string, status?: number }}
 */
function invalid(error, detail, status) {
  return status === undefined ? { ok: false, error, detail } : { ok: false, error, detail, status };
}

function pad2(value) {
  return String(value).padStart(2, '0');
}

/**
 * The day key `count` days before `dayKey`, in the local calendar. Days are
 * midnight-to-midnight, so walking the calendar one label at a time is the
 * same walk the log, the grid and the seal already use.
 *
 * @param {string} dayKey
 * @param {number} count
 * @returns {string}
 */
export function shiftDay(dayKey, count) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dayKey);
  if (!match) throw new TypeError(`Invalid day key: ${String(dayKey)}`);
  const date = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]) + count);
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

/**
 * Validate a habit title. The same words a block title gets: trimmed, non-empty
 * and bounded, so a habit cannot be an unnamed square.
 *
 * @param {unknown} value
 * @returns {{ ok: true, value: string } | { ok: false, error: string, detail: string }}
 */
export function validateHabitTitle(value) {
  if (typeof value !== 'string') {
    return invalid('invalid_title', 'title must be a string.');
  }
  const trimmed = value.trim();
  if (trimmed.length < HABIT_MIN_TITLE_LENGTH || trimmed.length > HABIT_MAX_TITLE_LENGTH) {
    return invalid(
      'invalid_title',
      `title must be ${HABIT_MIN_TITLE_LENGTH}..${HABIT_MAX_TITLE_LENGTH} characters after trim.`,
    );
  }
  return { ok: true, value: trimmed };
}

/** @typedef {{ id: string, title: string, order: number, retiredAt: string | null }} Habit */

/**
 * @param {Record<string, unknown>} row
 * @returns {Habit}
 */
function toHabit(row) {
  return {
    id: String(row.id),
    title: String(row.title),
    order: Number(row.sort_order),
    retiredAt:
      row.retired_at === null || row.retired_at === undefined ? null : String(row.retired_at),
  };
}

/**
 * Every habit, retired ones included. A retired habit keeps its ticks and its
 * place in the history; the page decides whether to draw it.
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @returns {Habit[]}
 */
export function readHabits(db) {
  return db
    .prepare('SELECT id, title, sort_order, retired_at FROM habits ORDER BY sort_order, id')
    .all()
    .map((row) => toHabit(/** @type {Record<string, unknown>} */ (row)));
}

/**
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} id
 * @returns {Habit | null}
 */
export function findHabit(db, id) {
  const row = db.prepare('SELECT id, title, sort_order, retired_at FROM habits WHERE id = ?').get(id);
  return row ? toHabit(/** @type {Record<string, unknown>} */ (row)) : null;
}

/**
 * The next free order. Order is a display fact, not a fact about time, so it is
 * stored on the row rather than derived from an event argument.
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @returns {number}
 */
function nextOrder(db) {
  const row = db.prepare('SELECT COALESCE(MAX(sort_order), -1) AS last FROM habits').get();
  return Number(row?.last ?? -1) + 1;
}

/**
 * Whether another active (non-retired) habit already uses this title,
 * ignoring case. Retired habits keep their history and do not block reusing
 * their name for a new standing habit.
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} title
 * @param {string | null} [excludeId]
 * @returns {boolean}
 */
function hasActiveHabitTitle(db, title, excludeId = null) {
  const row =
    excludeId === null
      ? db
          .prepare(
            'SELECT 1 AS found FROM habits WHERE retired_at IS NULL AND LOWER(title) = LOWER(?) LIMIT 1',
          )
          .get(title)
      : db
          .prepare(
            'SELECT 1 AS found FROM habits WHERE retired_at IS NULL AND id != ? AND LOWER(title) = LOWER(?) LIMIT 1',
          )
          .get(excludeId, title);
  return row !== undefined;
}

/**
 * Create a habit. Nothing about a habit belongs to a day, so this is not
 * blocked by a seal: a habit started after a day ended is a habit, and its
 * first tick will say which day it was true on.
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {unknown} input
 * @param {Date} [now]
 * @returns {{ ok: true, habit: Habit } | { ok: false, error: string, detail: string, status?: number }}
 */
export function createHabit(db, input, now = new Date()) {
  if (!isRecord(input)) return invalid('invalid_body', 'Expected a JSON object.');
  const title = validateHabitTitle(input.title);
  if (!title.ok) return title;
  if (hasActiveHabitTitle(db, title.value)) {
    return invalid('duplicate_habit', 'A habit with that name already exists.', 409);
  }

  const existing = db.prepare('SELECT COUNT(*) AS count FROM habits').get();
  if (Number(existing?.count ?? 0) >= MAX_HABITS) {
    return invalid(
      'too_many_habits',
      `At most ${MAX_HABITS} habits. Retire one to add another.`,
      409,
    );
  }

  const id = randomUUID();
  const at = now.toISOString();
  const order = nextOrder(db);

  transact(db, () => {
    appendEvent(db, {
      at,
      day: dayOf(now),
      type: 'habit_created',
      payload: { habitId: id, title: title.value, order },
    });
    db.prepare(
      `INSERT INTO habits (id, title, sort_order, created_at, retired_at)
       VALUES (?, ?, ?, ?, NULL)`,
    ).run(id, title.value, order, at);
  });

  const habit = findHabit(db, id);
  if (!habit) return invalid('not_found', 'The habit was written but cannot be read.');
  return { ok: true, habit };
}

/**
 * Rename a habit, or retire it. A retired habit is not deleted: its ticks stay
 * in the log and in the projection, and a rename of a retired habit is refused
 * because the surface no longer offers one.
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} id
 * @param {unknown} patch
 * @param {Date} [now]
 * @returns {{ ok: true, habit: Habit } | { ok: false, error: string, detail: string, status?: number } | null}
 */
export function updateHabit(db, id, patch, now = new Date()) {
  const current = findHabit(db, id);
  if (!current) return null;
  if (!isRecord(patch)) return invalid('invalid_body', 'Expected a JSON object.');

  const hasTitle = Object.prototype.hasOwnProperty.call(patch, 'title');
  const wantsRetire = patch.retire === true;
  if (!hasTitle && !wantsRetire) {
    return invalid('invalid_patch', 'Send title or retire.');
  }
  if (current.retiredAt !== null) {
    return invalid('habit_retired', 'A retired habit cannot be changed.', 409);
  }

  /** @type {{ from: string, to: string } | null} */
  let rename = null;
  if (hasTitle) {
    const title = validateHabitTitle(patch.title);
    if (!title.ok) return title;
    if (title.value !== current.title) {
      if (hasActiveHabitTitle(db, title.value, id)) {
        return invalid('duplicate_habit', 'A habit with that name already exists.', 409);
      }
      rename = { from: current.title, to: title.value };
    }
  }

  if (rename === null && !wantsRetire) return { ok: true, habit: current };

  const at = now.toISOString();
  transact(db, () => {
    if (rename !== null) {
      appendEvent(db, {
        at,
        day: dayOf(now),
        type: 'habit_renamed',
        payload: { habitId: id, from: rename.from, to: rename.to },
      });
      db.prepare('UPDATE habits SET title = ? WHERE id = ?').run(rename.to, id);
    }
    if (wantsRetire) {
      appendEvent(db, {
        at,
        day: dayOf(now),
        type: 'habit_retired',
        payload: { habitId: id },
      });
      db.prepare('UPDATE habits SET retired_at = ? WHERE id = ?').run(at, id);
    }
  });

  const habit = findHabit(db, id);
  if (!habit) return invalid('not_found', 'The habit was written but cannot be read.');
  return { ok: true, habit };
}

/**
 * Ticks per habit for a window of days, keyed `habitId` then day. Only ticked
 * pairs appear: an absent pair is unticked, and that is a state, not a row.
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} fromDay
 * @param {string} toDay
 * @returns {Map<string, Set<string>>}
 */
function readTicks(db, fromDay, toDay) {
  /** @type {Map<string, Set<string>>} */
  const ticks = new Map();
  const rows = db
    .prepare('SELECT habit_id, day FROM habit_ticks WHERE day >= ? AND day <= ?')
    .all(fromDay, toDay);
  for (const row of rows) {
    const habitId = String(row.habit_id);
    const set = ticks.get(habitId) ?? new Set();
    set.add(String(row.day));
    ticks.set(habitId, set);
  }
  return ticks;
}

/**
 * Whether each day in a range had at least one block, with the coverage each of
 * its blocks earned. One query per fact rather than one per day: the whole
 * history is walked by the streak, and the page must not pay a query a day for
 * two years of use.
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} fromDay
 * @param {string} toDay
 * @returns {Map<string, { scheduled: boolean, busy: Array<{ endMin: number, coverage: number }> }>}
 */
export function readSchedules(db, fromDay, toDay) {
  /** @type {Map<string, { planned: number, blocks: Array<{ id: string, endMin: number, planned: number }> }>} */
  const days = new Map();
  const blocks = db
    .prepare(
      `SELECT id, day, start_min, end_min
         FROM blocks
        WHERE day >= ? AND day <= ?
        ORDER BY day, start_min, id`,
    )
    .all(fromDay, toDay);
  for (const row of blocks) {
    const day = String(row.day);
    const planned = Math.max(0, Number(row.end_min) - Number(row.start_min));
    const entry = days.get(day) ?? { planned: 0, blocks: [] };
    entry.planned += planned;
    entry.blocks.push({ id: String(row.id), endMin: Number(row.end_min), planned });
    days.set(day, entry);
  }

  // Worked minutes per block, floored like every session duration: a minute
  // that has not finished has not been worked. An open session has not
  // finished either, so it adds nothing here; the live number is the strip's.
  /** @type {Map<string, number>} */
  const worked = new Map();
  const sessions = db
    .prepare(
      `SELECT block_id, started_at, stopped_at
         FROM sessions
        WHERE day >= ? AND day <= ? AND stopped_at IS NOT NULL`,
    )
    .all(fromDay, toDay);
  for (const row of sessions) {
    const minutes = Math.max(
      0,
      Math.floor(
        (Date.parse(String(row.stopped_at)) - Date.parse(String(row.started_at))) / 60_000,
      ),
    );
    const blockId = String(row.block_id);
    worked.set(blockId, (worked.get(blockId) ?? 0) + minutes);
  }

  /** @type {Set<string>} */
  const offDays = markedOffDays(db, fromDay, toDay);
  /** @type {Map<string, { scheduled: boolean, busy: Array<{ endMin: number, coverage: number }> }>} */
  const schedules = new Map();
  for (const [day, entry] of days) {
    /** @type {Array<{ endMin: number, coverage: number }>} */
    const busy = entry.blocks.map((block) => ({
      endMin: block.endMin,
      coverage:
        block.planned <= 0
          ? 0
          : Math.min(1, Math.max(0, (worked.get(block.id) ?? 0) / block.planned)),
    }));
    // An explicit Off day is never scheduled, even if a stale block sits on
    // it; the streak is neutral and the day is not judged as a failure.
    const scheduled = !offDays.has(day) && entry.planned >= SCHEDULED_MINUTES;
    schedules.set(day, { scheduled, busy });
  }
  return schedules;
}

/**
 * Whether one day had at least one block, read through the ranged path so a
 * single day and a range can never disagree.
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} dayKey
 * @returns {{ scheduled: boolean, busy: Array<{ endMin: number, coverage: number }> }}
 */
export function readDaySchedule(db, dayKey) {
  return readSchedules(db, dayKey, dayKey).get(dayKey) ?? { scheduled: false, busy: [] };
}

/**
 * The completion criteria, derived, never stored. A day meets them when it had
 * blocks and every one of them reached `CLEAN_DAY_COVERAGE` and none was
 * missed. "No misses" is implied by the threshold: a miss is zero coverage, so
 * it is below the threshold by definition. The two clauses are spelled out here
 * anyway, because the ticket names both and the next reader should see both.
 *
 * A day that is still running or in the future cannot be judged yet: a block
 * that has not ended (or has not arrived) is not a miss. `judged` says whether
 * the day can be answered at all.
 *
 * @param {{ scheduled: boolean, busy: Array<{ endMin: number, coverage: number }> }} schedule
 * @param {{ sealed: boolean, isToday: boolean, isFuture?: boolean, nowMinutes: number }} clock
 * @returns {{ judged: boolean, met: boolean, misses: number, belowThreshold: number }}
 */
export function cleanDayOf(schedule, clock) {
  if (clock.isFuture) return { judged: false, met: false, misses: 0, belowThreshold: 0 };
  if (!schedule.scheduled) return { judged: true, met: false, misses: 0, belowThreshold: 0 };

  let misses = 0;
  let belowThreshold = 0;
  for (const block of schedule.busy) {
    if (block.coverage <= 0) misses += 1;
    if (block.coverage < CLEAN_DAY_COVERAGE) belowThreshold += 1;
  }
  const met = belowThreshold === 0;

  // The current unsealed day is special, and the owner's rule says exactly how:
  // it may EXTEND a streak once it already meets the criteria, and it must never
  // break one. So it is "judged" only when it is already clean. A running day
  // that does not yet meet is not a failure — it is still ahead of itself — and
  // the seal, not the clock, decides it.
  const running = clock.isToday && !clock.sealed;
  if (running) {
    return { judged: met, met, misses, belowThreshold };
  }

  // Every other day is over by the clock, so it is judged on what it earned.
  // A past day whose seal was never written is still judged: the seal records
  // that the service saw the day, not whether the day happened.
  return { judged: true, met, misses, belowThreshold };
}

/**
 * THE STREAK RULE. One function, one place.
 *
 * Pinned by the owner on 2026-12-05, overriding any looser reading:
 *
 * 1. A day is scheduled when at least one block exists on it.
 * 2. A day with zero blocks is OFF: neutral. It neither extends nor breaks.
 * 3. The streak breaks only when a scheduled day's criteria were not met.
 * 4. A scheduled day that meets the criteria extends by one.
 * 5. Only a sealed day is judged; the current unsealed day can extend but
 *    never break. A day that cannot be judged yet is skipped, not counted.
 *
 * The days are walked oldest first and the streak is the run that ends at the
 * newest judged day. `best` is the longest run anywhere in the history, off
 * days skipped exactly the same way.
 *
 * `lastJudgedDay` is the newest scheduled, judged day, or `null` when no day
 * has been judged yet. It is the only date the page needs to explain a zero
 * streak, and it comes from the same walk as the number.
 *
 * @param {Array<{ day: string, scheduled: boolean, judged: boolean, met: boolean }>} days oldest first
 * @returns {{ current: number, best: number, judgedDays: number, lastJudgedDay: string | null }}
 */
export function streakFrom(days) {
  let current = 0;
  let best = 0;
  let judgedDays = 0;
  /** @type {string | null} */
  let lastJudgedDay = null;

  for (const entry of days) {
    // An off day is neutral whether or not it is judged: it carries the streak
    // across unchanged, and it is not a run of its own.
    if (!entry.scheduled) continue;
    // A day that cannot be judged yet (the running day) never breaks a streak
    // and does not extend it either; the next sealed day decides.
    if (!entry.judged) continue;

    judgedDays += 1;
    lastJudgedDay = entry.day;
    if (entry.met) {
      current += 1;
      if (current > best) best = current;
    } else {
      current = 0;
    }
  }

  return { current, best, judgedDays, lastJudgedDay };
}

/**
 * The first day the system has any fact about, or `null` when it has none.
 * Blocks and seals are the facts the streak is judged from; a habit tick alone
 * is not a schedule, so it cannot start the history.
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @returns {string | null}
 */
export function firstRecordedDay(db) {
  const row = db
    .prepare(
      `SELECT MIN(day) AS first FROM (
         SELECT day FROM blocks
         UNION ALL
         SELECT day FROM events WHERE type = 'day_sealed'
       )`,
    )
    .get();
  const first = row?.first;
  if (first === null || first === undefined) return null;
  return isDayKey(String(first)) ? String(first) : null;
}

/**
 * Every sealed day in a range, as one query. Sealing is the fact that a day is
 * over, so this is what the streak's "only a sealed day is judged" rule reads.
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} toDay
 * @returns {Set<string>}
 */
function sealedDays(db, toDay) {
  /** @type {Set<string>} */
  const days = new Set();
  for (const row of db
    .prepare("SELECT DISTINCT day FROM events WHERE type = 'day_sealed' AND day <= ?")
    .all(toDay)) {
    days.add(String(row.day));
  }
  return days;
}

/**
 * One day, judged. The clock facts are the only ones that differ between days,
 * and they come from the same `cleanDayOf` the window uses, so the streak and
 * the drawn day can never disagree about what a day was.
 *
 * @param {string} day
 * @param {string} todayKey
 * @param {number} nowMinutes
 * @param {Set<string>} sealed
 * @param {Set<string>} markedOff
 * @param {Map<string, { scheduled: boolean, busy: Array<{ endMin: number, coverage: number }> }>} schedules
 * @returns {{ day: string, scheduled: boolean, markedOff: boolean, judged: boolean, met: boolean, misses: number }}
 */
function judgeDay(day, todayKey, nowMinutes, sealed, markedOff, schedules) {
  const raw = schedules.get(day) ?? { scheduled: false, busy: [] };
  const off = markedOff.has(day);
  // An explicit Off day is neutral: it never counts as scheduled, even when a
  // stale or force-written block still sits on it. The streak skips it.
  const schedule = { ...raw, scheduled: !off && raw.scheduled };
  const isToday = day === todayKey;
  const isFuture = day > todayKey;
  // A day in the past is over whether or not its seal was written: sealing is
  // the service's action, and a day the service was down for is still judged by
  // its own blocks. Only the running day and future days are unjudgeable.
  const daySealed = isFuture ? false : sealed.has(day);
  const clean = cleanDayOf(schedule, {
    sealed: isFuture ? false : daySealed || day < todayKey,
    isToday,
    isFuture,
    nowMinutes,
  });
  return {
    day,
    scheduled: schedule.scheduled,
    markedOff: off,
    judged: clean.judged,
    met: clean.met,
    misses: clean.misses,
  };
}

/**
 * The whole standing surface for one window: the habits, their ticks, the
 * clean-day verdict per day and the streak. Everything is derived from the log
 * and the schedule; nothing here writes.
 *
 * `days` is the seven-day window, oldest first, so the page draws it directly.
 * The streak is not a window fact: a day with no blocks is neutral, so the run
 * carries across any number of off days and would read zero if it only saw
 * seven blank days. It is therefore walked over the whole history, from the
 * first recorded day to today, through the one rule in `streakFrom`.
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} today
 * @param {Date} [now]
 * @returns {HabitsSurface}
 */
export function readHabitsSurface(db, today, now = new Date()) {
  if (!isDayKey(today)) throw new TypeError(`Invalid day key: ${String(today)}`);

  const from = shiftDay(today, -(HABIT_WINDOW_DAYS - 1));
  const habits = readHabits(db);
  const ticks = readTicks(db, from, today);
  const currentMinutes = minutesSinceDayStart(now);
  const todayKey = dayOf(now);

  const historyFrom = firstRecordedDay(db);
  const walkFrom = historyFrom === null ? from : historyFrom < from ? historyFrom : from;
  const schedules = readSchedules(db, walkFrom, today);
  const sealed = sealedDays(db, today);
  const markedOff = markedOffDays(db, walkFrom, today);

  /** @type {Array<HabitsDay>} */
  const days = [];
  for (let offset = 0; offset < HABIT_WINDOW_DAYS; offset += 1) {
    const day = shiftDay(from, offset);
    const judged = judgeDay(day, todayKey, currentMinutes, sealed, markedOff, schedules);

    /** @type {Record<string, boolean>} */
    const dayTicks = {};
    for (const habit of habits) {
      const set = ticks.get(habit.id);
      if (set?.has(day)) dayTicks[habit.id] = true;
    }

    days.push({
      day,
      scheduled: judged.scheduled,
      markedOff: judged.markedOff,
      sealed: day <= todayKey && sealed.has(day),
      clean: judged.met,
      judged: judged.judged,
      misses: judged.misses,
      ticks: dayTicks,
    });
  }

  // The rule's input: every day from the first recorded one to at most todayKey,
  // oldest first. Future days are never judged by the streak even when the
  // window is opened on a future date.
  /** @type {Array<{ day: string, scheduled: boolean, judged: boolean, met: boolean }>} */
  const ruleInput = [];
  const ruleEnd = today < todayKey ? today : todayKey;
  let day = walkFrom;
  while (day <= ruleEnd) {
    ruleInput.push(judgeDay(day, todayKey, currentMinutes, sealed, markedOff, schedules));
    day = shiftDay(day, 1);
  }
  const streak = streakFrom(ruleInput);

  return {
    today,
    window: { from, to: today },
    habits: habits.map((habit) => ({
      ...habit,
      ticks: days.filter((entry) => entry.ticks[habit.id] === true).map((entry) => entry.day),
    })),
    days,
    streak: { current: streak.current, best: streak.best },
    lastJudgedDay: streak.lastJudgedDay,
    generatedAt: new Date().toISOString(),
  };
}

/**
 * Tick or untick one habit on one day. A tick is an event, so it is recorded and
 * never inferred; a repeat tick writes nothing and answers the same surface,
 * which is what makes a double click harmless.
 *
 * A sealed day is read-only: its plan and its facts cannot change, so
 * a tick on it is refused. The tick is about the day it names, not about today.
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{ habitId: unknown, day: unknown, ticked: unknown }} input
 * @param {Date} [now]
 * @returns {{ ok: true, changed: boolean, surface: HabitsSurface } | { ok: false, error: string, detail: string, status?: number }}
 */
export function writeHabitTick(db, input, now = new Date()) {
  if (!isRecord(input)) return invalid('invalid_body', 'Expected a JSON object.');

  const habitId = input.habitId;
  if (typeof habitId !== 'string' || habitId.length === 0) {
    return invalid('invalid_habit', 'habitId must be a non-empty string.');
  }
  if (!isDayKey(input.day)) {
    return invalid('invalid_day', 'day must be a day key such as 2026-12-04.');
  }
  const day = /** @type {string} */ (input.day);
  if (typeof input.ticked !== 'boolean') {
    return invalid('invalid_tick', 'ticked must be true or false.');
  }
  const ticked = input.ticked;

  const habit = findHabit(db, habitId);
  if (!habit) {
    return invalid('habit_not_found', 'No habit with that id.', 404);
  }
  if (habit.retiredAt !== null) {
    return invalid('habit_retired', 'That habit is retired. Its history is kept.', 409);
  }
  if (isDaySealed(db, day)) return sealedDayFailure(day);

  const existing = db
    .prepare('SELECT 1 AS found FROM habit_ticks WHERE habit_id = ? AND day = ? LIMIT 1')
    .get(habitId, day);
  const already = existing !== undefined;

  if (already === ticked) {
    return { ok: true, changed: false, surface: readHabitsSurface(db, day, now) };
  }

  const at = now.toISOString();
  transact(db, () => {
    if (ticked) {
      appendEvent(db, {
        at,
        day,
        type: 'habit_ticked',
        payload: { habitId, day },
      });
      db.prepare('INSERT INTO habit_ticks (habit_id, day, ticked_at) VALUES (?, ?, ?)').run(
        habitId,
        day,
        at,
      );
      return;
    }

    appendEvent(db, {
      at,
      day,
      type: 'habit_unticked',
      payload: { habitId, day },
    });
    db.prepare('DELETE FROM habit_ticks WHERE habit_id = ? AND day = ?').run(habitId, day);
  });

  return { ok: true, changed: true, surface: readHabitsSurface(db, day, now) };
}

/**
 * Replay the habits and their ticks from the log alone. The projections may be
 * emptied and rebuilt without loss (ADR 0001); this proves it and is the repair
 * path for a corrupted view.
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @returns {{ value: number }}
 */
export function rebuildHabits(db) {
  return transact(db, () => {
    db.prepare('DELETE FROM habits').run();
    db.prepare('DELETE FROM habit_ticks').run();

    const events = db
      .prepare(
        `SELECT at, day, type, payload
           FROM events
          WHERE type IN (
            'habit_created',
            'habit_renamed',
            'habit_retired',
            'habit_ticked',
            'habit_unticked'
          )
          ORDER BY COALESCE(hlc, at), id`,
      )
      .all();

    const insertHabit = db.prepare(
      `INSERT OR REPLACE INTO habits (id, title, sort_order, created_at, retired_at)
       VALUES (?, ?, ?, ?, ?)`,
    );
    const renameHabit = db.prepare('UPDATE habits SET title = ? WHERE id = ?');
    const retireHabit = db.prepare('UPDATE habits SET retired_at = ? WHERE id = ?');
    const tickHabit = db.prepare(
      'INSERT OR REPLACE INTO habit_ticks (habit_id, day, ticked_at) VALUES (?, ?, ?)',
    );
    const untickHabit = db.prepare('DELETE FROM habit_ticks WHERE habit_id = ? AND day = ?');

    let replayed = 0;

    // First pass: the habits themselves. Everything else needs a habit to
    // attach to, and a clock that jumped must not lose a tick.
    for (const event of events) {
      if (String(event.type) !== 'habit_created') continue;
      /** @type {Record<string, unknown>} */
      let payload;
      try {
        payload = JSON.parse(String(event.payload));
      } catch {
        continue;
      }
      if (!isRecord(payload)) continue;
      if (typeof payload.habitId !== 'string') continue;

      const title = validateHabitTitle(payload.title);
      if (!title.ok) continue;
      const order = Number.isInteger(payload.order) ? Number(payload.order) : 0;
      insertHabit.run(payload.habitId, title.value, order, String(event.at), null);
      replayed += 1;
    }

    for (const event of events) {
      const type = String(event.type);
      const at = String(event.at);

      /** @type {Record<string, unknown>} */
      let payload;
      try {
        payload = JSON.parse(String(event.payload));
      } catch {
        // A malformed event cannot be replayed; the rest of the log still can.
        continue;
      }
      if (!isRecord(payload)) continue;

      const habitId = payload.habitId;
      if (typeof habitId !== 'string') continue;

      // Creation was replayed in the first pass.
      if (type === 'habit_created') continue;

      // A tick, a rename and a retirement all name a habit that must already
      // exist. Creation is replayed in a first pass (below), so a tick whose
      // clock reads earlier than its habit's creation is still restored: the
      // habit is a standing record, and its creation is a precondition for its
      // ticks rather than a fact ordered against them.
      if (type !== 'habit_renamed' && type !== 'habit_retired') {
        const known = db.prepare('SELECT 1 AS found FROM habits WHERE id = ?').get(habitId);
        if (!known) continue;
      }

      if (type === 'habit_renamed') {
        const title = validateHabitTitle(payload.to);
        if (!title.ok) continue;
        renameHabit.run(title.value, habitId);
        replayed += 1;
        continue;
      }

      if (type === 'habit_retired') {
        retireHabit.run(at, habitId);
        replayed += 1;
        continue;
      }

      // A tick names its own day; the event row's day is that day too, so a
      // replay never has to guess. A tick for a habit that was never created is
      // dropped rather than resurrecting an unnamed square.
      if (typeof payload.day !== 'string' || !isDayKey(payload.day)) continue;
      const tickDay = payload.day;

      if (type === 'habit_ticked') {
        tickHabit.run(habitId, tickDay, at);
        replayed += 1;
        continue;
      }

      if (type === 'habit_unticked') {
        untickHabit.run(habitId, tickDay);
        replayed += 1;
        continue;
      }
    }

    return { value: replayed };
  });
}


/**
 * @typedef {{ id: string, title: string, order: number, retiredAt: string | null, ticks: string[] }} HabitsHabit
 * @typedef {{
 *   day: string,
 *   scheduled: boolean,
 *   markedOff: boolean,
 *   sealed: boolean,
 *   clean: boolean,
 *   judged: boolean,
 *   misses: number,
 *   ticks: Record<string, boolean>,
 * }} HabitsDay
 * @typedef {{
 *   today: string,
 *   window: { from: string, to: string },
 *   habits: HabitsHabit[],
 *   days: HabitsDay[],
 *   streak: { current: number, best: number },
 *   lastJudgedDay: string | null,
 *   generatedAt: string,
 * }} HabitsSurface
 */
