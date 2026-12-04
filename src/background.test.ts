import { describe, expect, it } from 'vitest';
// The worker is a classic script with no imports, so it can be read as text and
// run here with one parameter in place of the browser's global.
import SOURCE from '../extension/background.js?raw';

/**
 * The service worker, run for real in a `node:vm` context with a fake
 * `chrome`. This is not a mock of our own logic: the test loads
 * `extension/background.js` byte for byte and drives its message handler, its
 * alarms and its startup hook, so the alarm lifecycle is proven without a
 * browser.
 */

const STORE_KEY = 'ppd.worker.v1';

interface StoredAlert {
  key: string;
  atMs: number;
  title: string;
  body: string;
  kind: 'pre' | 'start';
}

interface Harness {
  send(message: unknown): Promise<unknown>;
  fireAlarm(name: string): Promise<unknown>;
  startup(): Promise<unknown>;
  installed(): Promise<unknown>;
  alarmNames(): string[];
  notifications: { id: string; options: Record<string, unknown> }[];
  store: Record<string, unknown>;
  storage: Record<string, unknown>;
}

function harness(): Harness & { failStorage(value: boolean): void } {
  const storage: Record<string, unknown> = {};
  // Chrome answers through its callback on a later task, never inline. The
  // fake does the same, so a resolve-before-answer bug cannot hide here.
  let failing = false;
  const later = (fn: () => void) => setTimeout(fn, 0);
  const alarms = new Map<string, { name: string; scheduledTime: number }>();
  const notifications: { id: string; options: Record<string, unknown> }[] = [];
  const listeners: {
    message: ((message: unknown, sender: unknown, respond: (value: unknown) => void) => unknown)[];
    alarm: ((alarm: { name: string; scheduledTime: number }) => unknown)[];
    startup: (() => unknown)[];
    installed: (() => unknown)[];
  } = { message: [], alarm: [], startup: [], installed: [] };

  type MessageListener = (
    message: unknown,
    sender: unknown,
    respond: (value: unknown) => void,
  ) => unknown;
  type AlarmListener = (alarm: { name: string; scheduledTime: number }) => unknown;
  type VoidListener = () => unknown;

  const chrome = {
    storage: {
      local: {
        get(key: string, done: (value: Record<string, unknown>) => void) {
          if (failing) throw new Error('storage unavailable');
          later(() => done({ [key]: storage[key] }));
        },
        set(items: Record<string, unknown>, done: () => void) {
          if (failing) throw new Error('storage unavailable');
          later(() => {
            Object.assign(storage, items);
            done();
          });
        },
      },
    },
    alarms: {
      create(name: string, info: { when?: number }) {
        alarms.set(name, { name, scheduledTime: info.when ?? 0 });
      },
      clear(name: string, done: (cleared: boolean) => void) {
        later(() => done(alarms.delete(name)));
      },
      getAll(done: (all: unknown[]) => void) {
        later(() => done([...alarms.values()]));
      },
      onAlarm: {
        addListener(fn: AlarmListener) {
          listeners.alarm.push(fn);
        },
      },
    },
    notifications: {
      create(id: string, options: Record<string, unknown>, done: (id: string) => void) {
        later(() => {
          notifications.push({ id, options });
          done(id);
        });
      },
    },
    runtime: {
      id: 'test-extension',
      getURL: (path: string) => `chrome-extension://test-extension/${path}`,
      onMessage: {
        addListener(fn: MessageListener) {
          listeners.message.push(fn);
        },
      },
      onStartup: {
        addListener(fn: VoidListener) {
          listeners.startup.push(fn);
        },
      },
      onInstalled: {
        addListener(fn: VoidListener) {
          listeners.installed.push(fn);
        },
      },
    },
  };

  new Function('chrome', SOURCE)(chrome);

  return {
    notifications,
    storage,
    store: storage,
    failStorage: (value: boolean) => {
      failing = value;
    },
    alarmNames: () => [...alarms.keys()].sort(),
    send: (message) =>
      new Promise((resolve) => {
        const listener = listeners.message[0];
        if (!listener) throw new Error('no message listener');
        const answered = listener(message, {}, resolve);
        if (answered !== true) throw new Error('the worker must answer asynchronously');
      }),
    fireAlarm: async (name) => {
      const listener = listeners.alarm[0];
      if (!listener) throw new Error('no alarm listener');
      return listener({ name, scheduledTime: 0 });
    },
    startup: () => {
      const listener = listeners.startup[0];
      if (!listener) throw new Error('no startup listener');
      return Promise.resolve(listener());
    },
    installed: () => {
      const listener = listeners.installed[0];
      if (!listener) throw new Error('no installed listener');
      return Promise.resolve(listener());
    },
  };
}

function alert(key: string, atMs: number, kind: StoredAlert['kind'] = 'pre'): StoredAlert {
  return {
    key,
    atMs,
    title: kind === 'pre' ? 'Write the report starts in 15 minutes' : 'Write the report starts now',
    body: 'Planned for 15:00–16:00.',
    kind,
  };
}

describe('the extension worker', () => {
  it('arms one alarm per alert and keeps the list in extension storage', async () => {
    const worker = harness();
    const at = Date.now();
    const answer = await worker.send({
      type: 'schedule',
      alerts: [alert('a:pre:600', at + 60_000), alert('a:start:600', at + 960_000, 'start')],
    });

    expect(answer).toEqual({ ok: true, scheduled: 2 });
    expect(worker.alarmNames()).toEqual(['ppd:alert:a:pre:600', 'ppd:alert:a:start:600']);
    expect(Object.keys((worker.store[STORE_KEY] as { alerts: object }).alerts).sort()).toEqual([
      'a:pre:600',
      'a:start:600',
    ]);
    expect(worker.notifications).toEqual([]);
  });

  it('notifies once on the alarm, clears it, and never re-arms a fired key', async () => {
    const worker = harness();
    const at = Date.now();
    const scheduled = [alert('a:pre:600', at + 60_000), alert('a:start:600', at + 960_000, 'start')];
    await worker.send({ type: 'schedule', alerts: scheduled });

    await worker.fireAlarm('ppd:alert:a:pre:600');

    expect(worker.notifications).toHaveLength(1);
    expect(worker.notifications[0]).toMatchObject({
      id: 'ppd:a:pre:600',
      options: {
        type: 'basic',
        iconUrl: 'chrome-extension://test-extension/icon-128.png',
        title: 'Write the report starts in 15 minutes',
        priority: 1,
        silent: true,
      },
    });
    expect(worker.alarmNames()).toEqual(['ppd:alert:a:start:600']);

    // The page may resend the same list a second later, before its own ledger
    // has caught up. The worker remembers, so nothing fires twice.
    await worker.send({ type: 'schedule', alerts: scheduled });
    expect(worker.alarmNames()).toEqual(['ppd:alert:a:start:600']);

    await worker.fireAlarm('ppd:alert:a:pre:600');
    expect(worker.notifications).toHaveLength(1);
  });

  it('makes the start alert quieter than the pre-alert', async () => {
    const worker = harness();
    const at = Date.now();
    await worker.send({
      type: 'schedule',
      alerts: [alert('a:pre:600', at + 60_000), alert('a:start:600', at + 960_000, 'start')],
    });

    await worker.fireAlarm('ppd:alert:a:pre:600');
    await worker.fireAlarm('ppd:alert:a:start:600');

    expect(worker.notifications).toHaveLength(2);
    const pre = worker.notifications[0]?.options.priority as number;
    const start = worker.notifications[1]?.options.priority as number;
    expect(start).toBeLessThan(pre);
  });

  it('replaces the whole list, so a block moved away loses its alarm', async () => {
    const worker = harness();
    const at = Date.now();
    await worker.send({ type: 'schedule', alerts: [alert('moved:pre:600', at + 60_000)] });
    expect(worker.alarmNames()).toEqual(['ppd:alert:moved:pre:600']);

    // The block is now at 11:00: the page sends the new time only.
    await worker.send({ type: 'schedule', alerts: [alert('moved:pre:660', at + 3_660_000)] });
    expect(worker.alarmNames()).toEqual(['ppd:alert:moved:pre:660']);
  });

  it('cancels one alert on request', async () => {
    const worker = harness();
    const at = Date.now();
    await worker.send({
      type: 'schedule',
      alerts: [alert('a:pre:600', at + 60_000), alert('b:pre:600', at + 120_000)],
    });

    await worker.send({ type: 'cancel', key: 'a:pre:600' });
    expect(worker.alarmNames()).toEqual(['ppd:alert:b:pre:600']);
  });

  it('drops a malformed or past alert instead of arming it', async () => {
    const worker = harness();
    const at = Date.now();
    const answer = await worker.send({
      type: 'schedule',
      alerts: [
        { key: '', atMs: at + 60_000, title: 'x', body: 'y', kind: 'pre' },
        { key: 'later:pre:600', atMs: Number.NaN, title: 'x', body: 'y', kind: 'pre' },
        alert('past:pre:600', at - 120_000),
        { key: 'odd:pre:600', atMs: at + 60_000, title: 'x', body: 'y', kind: 'focus' },
        alert('good:pre:600', at + 60_000),
      ],
    });

    expect(answer).toEqual({ ok: true, scheduled: 1 });
    expect(worker.alarmNames()).toEqual(['ppd:alert:good:pre:600']);
  });

  it('fires the focus countdown at its instant, once, and cancels it', async () => {
    const worker = harness();
    const endsAt = Date.now() + 25 * 60_000;

    await worker.send({
      type: 'focus',
      endsAt,
      title: 'Focus done · Write the report',
      body: 'The planned stretch has ended.',
    });
    expect(worker.alarmNames()).toEqual(['ppd:focus']);

    await worker.fireAlarm('ppd:focus');
    expect(worker.notifications).toHaveLength(1);
    expect(worker.notifications[0]?.options.title).toBe('Focus done · Write the report');
    expect(worker.alarmNames()).toEqual([]);

    // A tick after the fire must not re-arm the target it just announced.
    await worker.send({ type: 'focus', endsAt, title: 'again', body: 'again' });
    expect(worker.alarmNames()).toEqual([]);

    await worker.send({ type: 'focus', endsAt: endsAt + 60_000, title: 'next', body: 'next' });
    expect(worker.alarmNames()).toEqual(['ppd:focus']);
    await worker.send({ type: 'focusCancel' });
    expect(worker.alarmNames()).toEqual([]);
  });

  it('restores pending alarms on startup and drops what already passed', async () => {
    const worker = harness();
    const at = Date.now();
    worker.storage[STORE_KEY] = {
      alerts: {
        'future:pre:600': alert('future:pre:600', at + 120_000),
        'stale:pre:600': alert('stale:pre:600', at - 120_000),
      },
      fired: {},
      focus: { atMs: at + 300_000, title: 'Focus done', body: 'ended' },
      focusFired: null,
    };

    await worker.startup();
    expect(worker.alarmNames()).toEqual([
      'ppd:alert:future:pre:600',
      'ppd:focus',
    ]);

    // And the install hook runs the same restore path.
    await worker.installed();
    expect(worker.alarmNames()).toHaveLength(2);
  });

  it('keeps the alert when storage cannot be read, rather than losing or duplicating it', async () => {
    const worker = harness();
    const at = Date.now();
    await worker.send({ type: 'schedule', alerts: [alert('a:pre:600', at + 60_000)] });

    worker.failStorage(true);
    await worker.fireAlarm('ppd:alert:a:pre:600');

    // Not announced on a guess, and the alarm is left armed for a later pass.
    expect(worker.notifications).toEqual([]);
    expect(worker.alarmNames()).toEqual(['ppd:alert:a:pre:600']);
    expect(worker.failStorage(false), 'storage is back').toBeUndefined();

    await worker.fireAlarm('ppd:alert:a:pre:600');
    expect(worker.notifications).toHaveLength(1);
    expect(worker.alarmNames()).toEqual([]);
  });

  it('keeps both changes when two alarms fall on the same instant', async () => {
    const worker = harness();
    const at = Date.now();
    await worker.send({
      type: 'schedule',
      alerts: [alert('a:start:600', at + 60_000, 'start')],
    });
    await worker.send({ type: 'focus', endsAt: at + 60_000, title: 'Focus done · A', body: 'ended' });

    // The block's start and the countdown's end are the same minute.
    await Promise.all([
      worker.fireAlarm('ppd:alert:a:start:600'),
      worker.fireAlarm('ppd:focus'),
    ]);

    const stored = worker.store[STORE_KEY] as {
      alerts: Record<string, unknown>;
      fired: Record<string, number>;
      focus: unknown;
      focusFired: number | null;
    };
    expect(stored.alerts).toEqual({});
    expect(stored.fired['a:start:600']).toBe(at + 60_000);
    expect(stored.focus).toBeNull();
    expect(stored.focusFired).toBe(at + 60_000);
    expect(worker.notifications.map((n) => n.id).sort()).toEqual(['ppd:a:start:600', 'ppd:focus']);
  });

  it('refuses an unknown message and never asks for a permission', async () => {
    const worker = harness();
    expect(await worker.send({ type: 'wat' })).toEqual({ ok: false, error: 'unknown_type' });
    expect(await worker.send(null)).toEqual({ ok: false, error: 'bad_message' });

    expect(SOURCE).not.toContain('requestPermission');
    expect(SOURCE).not.toContain('chrome.permissions');
    expect(SOURCE).not.toContain('fetch(');
  });
});
