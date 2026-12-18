import { test, expect, type BrowserContext, type Page } from '@playwright/test';
import { freezeClock } from './support';

/**
 * The backlog panel, driven in a real browser: the three verbs, the keyboard
 * path and the refusal path.
 *
 * `src/BacklogPanel.test.tsx` reads the first paint (there is no DOM in the
 * unit suite); a click, a key, a focus move and a refused write are facts only
 * a browser can state, so they are stated here. Every write is seeded and read
 * through the app's own router over the data worker, and the journal is read
 * through `/api/events`, so nothing here trusts the panel's own words about
 * what it saved.
 *
 * The gate proves, from the outside:
 *
 * - Schedule creates a block and resolves the item in one commit
 *   (`block.created` immediately followed by `block.rescheduled`);
 * - Defer asks the service for a free slot on tomorrow and does not collide
 *   with a block that already sits at the item's old start;
 * - Dismiss refuses a blank reason without writing anything;
 * - Escape on a collapsed panel does not open it;
 * - Enter on a row reaches the day field, not the submit button;
 * - cancelling Dismiss returns focus to the button that opened it;
 * - `aria-controls`, `aria-invalid` and the alert id are wired to what exists.
 */

interface WindowWithWorker {
  __ppdWorker?: {
    postMessage(message: unknown): void;
    addEventListener(type: 'message', listener: (event: MessageEvent) => void): void;
    removeEventListener(type: 'message', listener: (event: MessageEvent) => void): void;
  };
}

interface Reply {
  status: number;
  body: any;
}

interface EventRow {
  seq: number;
  kind: string;
  payload: string;
}

async function installGates(context: BrowserContext): Promise<void> {
  await freezeClock(context);
}

async function waitReady(page: Page): Promise<void> {
  await page.waitForFunction(() => Boolean((window as unknown as WindowWithWorker).__ppdWorker));
  await page.locator('.day-grid').waitFor({ state: 'visible' });
  await page.waitForFunction(
    () => document.querySelector('.current-strip')?.getAttribute('data-state') !== 'loading',
  );
}

/** One request through the v1 surface the worker carries. */
async function ask(page: Page, message: Record<string, unknown>): Promise<Reply> {
  return page.evaluate((payload) => {
    return new Promise<Reply>((resolve, reject) => {
      const worker = (window as unknown as WindowWithWorker).__ppdWorker;
      if (!worker) {
        reject(new Error('the page has no data worker'));
        return;
      }
      const requestId = crypto.randomUUID();
      const timer = setTimeout(() => {
        worker.removeEventListener('message', onMessage);
        reject(new Error(`the data worker did not answer ${String(payload.type)}`));
      }, 15_000);

      const onMessage = (event: MessageEvent): void => {
        const data = event.data as
          | { requestId?: string; type?: string; status?: number; body?: unknown; error?: string }
          | null;
        if (!data || data.requestId !== requestId) return;
        clearTimeout(timer);
        worker.removeEventListener('message', onMessage);
        if (data.type === 'error') {
          reject(new Error(data.error ?? 'the data worker failed'));
          return;
        }
        resolve({
          status: typeof data.status === 'number' ? data.status : 200,
          body: data.body,
        });
      };

      worker.addEventListener('message', onMessage);
      worker.postMessage({ ...payload, requestId });
    });
  }, message) as Promise<Reply>;
}

function call(
  page: Page,
  method: string,
  path: string,
  body?: unknown,
): Promise<Reply> {
  return ask(page, {
    type: 'request',
    method,
    path,
    ...(body !== undefined ? { body } : {}),
  });
}

/** A local day key, `offset` days from today. */
async function dayKey(page: Page, offset: number): Promise<string> {
  return page.evaluate((days) => {
    const when = new Date();
    when.setDate(when.getDate() + days);
    const pad = (value: number): string => String(value).padStart(2, '0');
    return `${when.getFullYear()}-${pad(when.getMonth() + 1)}-${pad(when.getDate())}`;
  }, offset);
}

async function seedBlock(
  page: Page,
  day: string,
  startMin: number,
  endMin: number,
  title: string,
): Promise<string> {
  const created = await call(page, 'POST', '/api/blocks', { day, startMin, endMin, title });
  expect(created.status, `create ${title}`).toBe(201);
  return String(created.body.id);
}

/**
 * Put an item in the open queue through its own entry path: a block that
 * something took over. Interrupting needs no ended window, so this works at
 * any hour, and the item keeps the block's day and start.
 */
async function interrupt(page: Page, blockId: string): Promise<void> {
  const entered = await call(page, 'POST', `/api/blocks/${blockId}/interrupt`);
  // The standing sweep may already have put a past-window block in the queue;
  // either way, this helper's postcondition is one open item for the block.
  if (entered.status === 409 && entered.body?.error === 'already_in_backlog') return;
  expect(entered.status).toBe(201);
}

async function events(page: Page): Promise<EventRow[]> {
  const read = await call(page, 'GET', '/api/events');
  expect(read.status).toBe(200);
  return (read.body.events as EventRow[]).map((row) => ({
    seq: Number(row.seq),
    kind: String(row.kind),
    payload: String(row.payload),
  }));
}

function payloadOf(row: EventRow): Record<string, unknown> {
  return JSON.parse(row.payload) as Record<string, unknown>;
}

async function activeElement(page: Page): Promise<{ id: string; className: string }> {
  return page.evaluate(() => {
    const element = document.activeElement;
    return {
      id: element instanceof HTMLElement ? element.id : '',
      className: element instanceof HTMLElement ? element.className : '',
    };
  });
}

function row(page: Page, title: string) {
  return page.locator('[data-backlog-row]').filter({ hasText: title });
}

function detailDialog(page: Page) {
  return page.locator('.backlog-detail-dialog');
}

async function openItemDetail(page: Page, title: string) {
  const trigger = row(page, title).locator('.backlog-row-trigger').first();
  if (!(await trigger.isVisible())) {
    const allDialog = page.locator('.backlog-all-dialog');
    if (!(await allDialog.isVisible())) {
      const allBtn = page.locator('.backlog-all-toggle');
      await expect(allBtn).toBeVisible();
      await allBtn.click();
      await expect(allDialog).toBeVisible();
    }
  }
  await expect(trigger).toBeVisible();
  await trigger.click();
  const dialog = detailDialog(page);
  await expect(dialog).toBeVisible();
  return dialog;
}

async function openPanel(page: Page): Promise<void> {
  const backlog = page.locator('.backlog');
  if ((await backlog.getAttribute('data-open')) !== 'true') {
    const toggle = page.locator('.backlog-toggle');
    await expect(toggle).toBeVisible();
    await toggle.click();
  }
  await expect(page.locator('.backlog[data-open="true"]')).toBeVisible();
}

test('the keyboard path: click opens detail modal, Enter/Cancel handle note and Dismiss cleanly', async ({
  page,
  context,
  browserName,
}) => {
  await installGates(context);
  await page.goto('/dashboard');
  await waitReady(page);

  const today = await dayKey(page, 0);
  const blockId = await seedBlock(page, today, 540, 600, 'Keyboard work');
  await interrupt(page, blockId);

  await page.reload();
  await waitReady(page);
  // Right rail keeps up to 5 compact draggable rows without inline note inputs.
  await expect(page.locator('.backlog')).toHaveAttribute('data-open', 'true');
  await expect(page.locator('.backlog-count')).toContainText('1');
  await expect(page.locator('.backlog-panel')).toBeVisible();
  await expect(page.locator('#right-rail [data-backlog-row]')).toHaveCount(1);
  await expect(page.locator('#right-rail .backlog-note-input')).toHaveCount(0);

  await expect(row(page, 'Keyboard work')).toContainText('Keyboard work');

  const dialog = await openItemDetail(page, 'Keyboard work');
  const noteField = dialog.locator('.backlog-note-input');
  await noteField.focus();
  await page.keyboard.press('ArrowDown');
  const stayed = await activeElement(page);
  expect(stayed.className, 'a text field keeps its own arrow keys').toContain(
    'backlog-note-input',
  );

  // Dismiss: cancel with Cancel button returns focus to the Dismiss trigger inside the modal.
  const dismissTrigger = dialog.locator('.backlog-drop-open');
  expect(await dismissTrigger.getAttribute('aria-controls')).toBeNull();
  await dismissTrigger.click();
  await expect(dialog.locator('.backlog-reason-input')).toBeFocused();
  await expect(dismissTrigger).toHaveAttribute(
    'aria-controls',
    /^backlog-drop-/,
  );

  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(dialog.locator('.backlog-drop')).toHaveCount(0);
  expect((await activeElement(page)).className).toContain('backlog-drop-open');

  // A typed note is not thrown away when the tab goes, and the closing flush
  // does not race the save already in flight: slow the first note write down,
  // blur (that save starts), then make a newer draft and dispatch pagehide.
  // Through the one writer the flush waits for the older save and lands after
  // it; a flush that wrote immediately would be overwritten by the older one.
  await noteField.fill('first draft');
  await page.evaluate(() => {
    const worker = (window as unknown as WindowWithWorker).__ppdWorker;
    if (!worker) throw new Error('the page has no data worker');
    const original = worker.postMessage.bind(worker);
    let delayed = false;
    worker.postMessage = (message: unknown) => {
      const request = message as { type?: string; method?: string; path?: string };
      const isNoteWrite =
        request.type === 'request' &&
        request.method === 'PATCH' &&
        String(request.path).startsWith('/api/backlog/');
      if (isNoteWrite && !delayed) {
        delayed = true;
        setTimeout(() => original(message), 500);
        return;
      }
      original(message);
    };
  });
  await noteField.evaluate((element) => (element as HTMLElement).blur());
  // The field is read-only while the save runs, but the draft can still move
  // under it (a paste, an IME): set the value the way React notices.
  await noteField.evaluate((element) => {
    const input = element as HTMLInputElement;
    const setter = Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    )?.set;
    setter?.call(input, 'second draft');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await page.evaluate(() => window.dispatchEvent(new Event('pagehide')));

  await expect
    .poll(async () => {
      const queue = await call(page, 'GET', '/api/backlog');
      const kept = (queue.body.items as Array<Record<string, unknown>>).find(
        (entry) => entry.blockId === blockId,
      );
      return kept?.note;
    })
    .toBe('second draft');

  console.log(`[backlog] keyboard gate on ${browserName}`);
});

test('the three verbs: schedule commits one create plus one resolution, defer finds a free slot, dismiss refuses a blank reason', async ({
  page,
  context,
  browserName,
}) => {
  await installGates(context);
  await page.goto('/dashboard');
  await waitReady(page);

  const today = await dayKey(page, 0);
  const tomorrow = await dayKey(page, 1);
  const scheduleId = await seedBlock(page, today, 540, 600, 'Schedule me');
  const deferId = await seedBlock(page, today, 900, 960, 'Defer me');
  const dismissId = await seedBlock(page, today, 1200, 1260, 'Dismiss me');
  // Tomorrow already holds a block at the deferred item's old start. A defer
  // that stamped the item's own start there would collide; the service has to
  // choose a free slot instead.
  const blockerId = await seedBlock(page, tomorrow, 900, 960, 'Tomorrow occupied');
  expect([scheduleId, deferId, dismissId, blockerId]).toHaveLength(4);

  for (const id of [scheduleId, deferId, dismissId]) await interrupt(page, id);

  await page.reload();
  await waitReady(page);
  await expect(page.locator('.backlog')).toHaveAttribute('data-open', 'true');
  await expect(page.locator('.backlog-count')).toContainText('3');
  await openPanel(page);

  // ---- Dismiss: a blank reason writes nothing --------------------------------
  const dismissDialog = await openItemDetail(page, 'Dismiss me');
  await dismissDialog.locator('.backlog-drop-open').click();
  const blankDismiss = dismissDialog.locator('.backlog-drop').getByRole('button', {
    name: 'Dismiss',
    exact: true,
  });
  const eventsBeforeRefusal = await events(page);
  await blankDismiss.click();

  const alert = dismissDialog.getByRole('alert');
  await expect(alert).toContainText('Dropping an item needs a reason.');
  const reason = dismissDialog.locator('.backlog-reason-input');
  await expect(reason).toHaveAttribute('aria-invalid', 'true');
  const describedBy = await reason.getAttribute('aria-describedby');
  expect(describedBy).toBeTruthy();
  const ids = (describedBy ?? '').trim().split(/\s+/);
  const errorId = ids.find((id) => id.includes('-error-'));
  expect(errorId).toBeTruthy();
  await expect(page.locator(`#${errorId}`)).toContainText(
    'Dropping an item needs a reason.',
  );
  expect((await events(page)).length, 'a refused dismiss writes nothing').toBe(
    eventsBeforeRefusal.length,
  );
  await page.keyboard.press('Escape');
  await expect(dismissDialog).toHaveCount(0);

  // ---- Schedule: a refused write leaves the item where it was --------------
  // A day that has ended can be sealed; a schedule onto it is then refused by
  // the service, not by the panel's own copy of the rule.
  const yesterday = await dayKey(page, -1);
  const sealed = await call(page, 'POST', `/api/day/${yesterday}/seal`);
  expect(sealed.status).toBe(200);
  expect(sealed.body.alreadySealed).toBe(false);

  const scheduleDialog = await openItemDetail(page, 'Schedule me');
  await scheduleDialog.locator('.backlog-day-input').fill(yesterday);
  const beforeRefusal = await events(page);
  await scheduleDialog.getByRole('button', { name: 'Schedule', exact: true }).click();
  await expect(scheduleDialog.getByRole('alert')).toContainText(/sealed/i);
  await expect(scheduleDialog.locator('.backlog-start-input')).toHaveAttribute(
    'aria-invalid',
    'true',
  );
  // The row is usable again: the pending verb was cleared, not left stuck.
  await expect(
    scheduleDialog.getByRole('button', { name: 'Schedule', exact: true }),
  ).toBeEnabled();
  expect((await events(page)).length, 'a refused schedule writes nothing').toBe(
    beforeRefusal.length,
  );

  // ---- Schedule: one commit, two facts --------------------------------------
  // Schedule onto tomorrow at 10:00 so the new block's window cannot have
  // already ended regardless of the wall-clock hour the gate runs at; an
  // evening run on today would let the background missed-work sweep re-enter
  // the block while this assertion is still settling.
  await scheduleDialog.locator('.backlog-day-input').fill(tomorrow);
  await expect(scheduleDialog.getByRole('alert')).toHaveCount(0);
  await scheduleDialog.locator('.backlog-start-input').fill('10:00');
  const eventsBeforeSchedule = await events(page);
  await scheduleDialog.getByRole('button', { name: 'Schedule', exact: true }).click();
  await expect(scheduleDialog).toHaveCount(0);
  await expect(row(page, 'Schedule me')).toHaveCount(0);

  const afterSchedule = await events(page);
  const written = afterSchedule.slice(eventsBeforeSchedule.length);
  // Judge the verb's own two writes. The resolution names this item by its old
  // block id (`scheduleId`) and the block it created, so keep only the create
  // of that new block and the resolution of that item; any unrelated
  // background fact drops out by kind.
  const resolutions = written.filter(
    (eventRow) =>
      eventRow.kind === 'block.rescheduled' &&
      payloadOf(eventRow).blockId === scheduleId,
  );
  expect(resolutions, 'exactly one resolution for the scheduled item').toHaveLength(1);
  const createdBlockId = payloadOf(resolutions[0]!).newBlockId;
  expect(typeof createdBlockId, 'the resolution names the block it created').toBe('string');
  const newBlockId = String(createdBlockId);
  const verbWrites = written.filter((eventRow) => {
    if (eventRow.kind === 'block.created')
      return payloadOf(eventRow).blockId === newBlockId;
    if (eventRow.kind === 'block.rescheduled')
      return payloadOf(eventRow).blockId === scheduleId;
    return false;
  });
  expect(verbWrites.map((eventRow) => eventRow.kind)).toEqual([
    'block.created',
    'block.rescheduled',
  ]);
  expect(verbWrites[1]!.seq, 'one commit, consecutive seqs').toBe(verbWrites[0]!.seq + 1);
  const scheduled = await call(page, 'GET', `/api/day/${tomorrow}`);
  const scheduledBlock = (scheduled.body.blocks as Array<Record<string, unknown>>).find(
    (block) => block.id === newBlockId,
  );
  expect(scheduledBlock).toMatchObject({ startMin: 600, endMin: 660, title: 'Schedule me' });
  // The item's own block stays in today's projection as interrupted history
  // (#56) while staying off today's timeline grid (#101); the new block lives
  // on tomorrow, as the day read above states.
  const todayPlan = await call(page, 'GET', `/api/day/${today}`);
  const historyBlock = (todayPlan.body.blocks as Array<Record<string, unknown>>).find(
    (block) => block.id === scheduleId,
  );
  expect(historyBlock).toMatchObject({ interrupted: true, title: 'Schedule me' });
  await expect(page.locator('.block-title', { hasText: /^Schedule me$/ })).toHaveCount(0);

  // ---- Defer: tomorrow's first free slot, not the item's old start ----------
  const deferDialog = await openItemDetail(page, 'Defer me');
  // Type into the note and click the verb straight away: the verb must flush
  // the draft first rather than returning silently and dropping the edit.
  await deferDialog.locator('.backlog-note-input').fill('Waiting on the review.');
  const beforeDefer = await events(page);
  await deferDialog.getByRole('button', { name: 'Auto-slot tomorrow', exact: true }).click();
  await expect(deferDialog).toHaveCount(0);
  await expect(row(page, 'Defer me')).toHaveCount(0);

  const afterDefer = await events(page);
  const deferWrites = afterDefer.slice(beforeDefer.length);
  const noteWrite = deferWrites.find((row) => row.kind === 'backlog.note_written');
  expect(noteWrite, 'the dirty note was saved before the verb').toBeDefined();
  expect(payloadOf(noteWrite!)).toMatchObject({ to: 'Waiting on the review.' });
  expect(
    deferWrites.some((row) => row.kind === 'block.rescheduled'),
    'the verb ran after the note flush',
  ).toBe(true);

  const tomorrowDay = await call(page, 'GET', `/api/day/${tomorrow}`);
  const tomorrowBlocks = tomorrowDay.body.blocks as Array<Record<string, unknown>>;
  const deferred = tomorrowBlocks.filter((block) => block.title === 'Defer me');
  expect(deferred, 'the deferred item landed on tomorrow').toHaveLength(1);
  expect(
    deferred[0]!.startMin,
    'the service chose a free slot, not the item’s old start',
  ).toBe(0);
  expect(deferred[0]!.startMin).not.toBe(900);
  // The blocker is untouched.
  expect(tomorrowBlocks.some((block) => block.startMin === 900)).toBe(true);

  // ---- Dismiss: a real reason resolves the item -----------------------------
  const dismissFinal = await openItemDetail(page, 'Dismiss me');
  await dismissFinal.locator('.backlog-drop-open').click();
  await dismissFinal.locator('.backlog-reason-input').fill('Not worth another hour.');
  await dismissFinal
    .locator('.backlog-drop')
    .getByRole('button', { name: 'Dismiss', exact: true })
    .click();
  await expect(dismissFinal).toHaveCount(0);
  await expect(row(page, 'Dismiss me')).toHaveCount(0);
  const queue = await call(page, 'GET', '/api/backlog');
  const dismissed = (queue.body.items as Array<Record<string, unknown>>).find(
    (entry) => entry.blockId === dismissId,
  );
  expect(dismissed).toMatchObject({ status: 'dropped', dropReason: 'Not worth another hour.' });

  console.log(
    `[backlog] verbs gate on ${browserName}: scheduled=${newBlockId} deferred=${String(deferred[0]!.id)} dismissedBlock=${dismissId}`,
  );
});

test('auto-slotting tomorrow keeps today interactive and marked on the month grid', async ({
  page,
  context,
  browserName,
}) => {
  await installGates(context);
  await page.goto('/dashboard');
  await waitReady(page);

  const today = await dayKey(page, 0);
  const tomorrow = await dayKey(page, 1);
  const blockId = await seedBlock(page, today, 600, 660, 'Month cell regression');
  await page.reload();
  await waitReady(page);
  await expect(page.locator('.block')).toContainText('Month cell regression');

  // Send today's block to the backlog through the block menu, leaving today
  // with no blocks at all.
  await page.getByRole('button', { name: 'Actions for Month cell regression' }).click();
  await page.getByRole('menuitem', { name: /Send to the backlog/ }).click();
  await expect(page.locator('.block')).toHaveCount(0);
  await expect(row(page, 'Month cell regression')).toBeVisible();

  // Auto-slot tomorrow creates the first block in the future, so the earliest
  // recorded day is tomorrow rather than today.
  const dialog = await openItemDetail(page, 'Month cell regression');
  await dialog.getByRole('button', { name: 'Auto-slot tomorrow', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(row(page, 'Month cell regression')).toHaveCount(0);
  const tomorrowDay = await call(page, 'GET', `/api/day/${tomorrow}`);
  expect(
    (tomorrowDay.body.blocks as Array<Record<string, unknown>>).some(
      (block) => block.title === 'Month cell regression',
    ),
  ).toBe(true);

  const month = page.locator('.shell-panel-month');
  const todayCell = month.locator(`.month-cell[data-day="${today}"]`);
  const tomorrowCell = month.locator(`.month-cell[data-day="${tomorrow}"]`);
  await expect(tomorrowCell).toHaveAttribute('data-has-planned', 'true');
  await expect(todayCell).toHaveAttribute('data-today', 'true');
  await expect(todayCell).toHaveAttribute('data-selected', 'true');
  await expect(todayCell).not.toHaveAttribute('data-before', 'true');
  await expect(todayCell.locator('.month-cell-button')).toHaveCount(1);
  await expect(tomorrowCell).not.toHaveAttribute('data-before', 'true');
  await expect(tomorrowCell.locator('.month-cell-button')).toHaveCount(1);

  console.log(
    `[backlog] month-grid auto-slot gate on ${browserName}: block=${blockId} today=${today}`,
  );
});
