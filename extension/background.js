/**
 * The extension's clock.
 *
 * A new tab is open or it is not. When it is closed, this service worker is the
 * only thing left that owns time: the page hands it the day's alerts and the
 * running focus countdown, and it raises a local notification at each instant
 * even if every tab is gone.
 *
 * Its state lives in `chrome.storage.local`, not `localStorage` and not the
 * page: one entry list, one focus target, and the keys it has already fired, so
 * a worker restart or a browser restart cannot announce the same thing twice.
 * It never asks for a permission and never talks to a server.
 *
 * Messages (from an extension page only, through `chrome.runtime.sendMessage`):
 *
 *   { type: 'schedule', alerts: [{ key, atMs, title, body, kind }] }
 *   { type: 'cancel', key }
 *   { type: 'focus', endsAt, title, body }
 *   { type: 'focusCancel' }
 *
 * `schedule` replaces the whole list: a block that moved or was dropped simply
 * is not in the next list, and its alarm goes away with it.
 */

'use strict';

const ALERT_ALARM_PREFIX = 'ppd:alert:';
const FOCUS_ALARM = 'ppd:focus';
const STORE_KEY = 'ppd.worker.v1';
const ICON = 'icon-128.png';
/** A fired key is remembered this long: long enough for a clock skew, short enough to prune. */
const FIRED_RETENTION_MS = 36 * 60 * 60 * 1000;
/** On a restart, an instant this far past is history, not a pending alert. */
const RESTORE_GRACE_MS = 60 * 1000;
/** A Chrome API that has not answered by now is treated as failed, not empty. */
const ANSWER_TIMEOUT_MS = 5000;

/**
 * Call a Chrome API that answers through a callback (and may also return a
 * promise) and resolve with its answer. A synchronous throw or a missed answer
 * resolves `undefined`, which every caller must read as "failed", never as
 * "empty": reading a failed store as an empty one would silently drop alerts.
 */
function ask(run) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => finish(undefined), ANSWER_TIMEOUT_MS);
    try {
      const maybe = run(finish);
      if (maybe && typeof maybe.then === 'function') maybe.then(finish, () => finish(undefined));
    } catch {
      finish(undefined);
    }
  });
}

function emptyStore() {
  return { alerts: {}, fired: {}, focus: null, focusFired: null };
}

function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function finite(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

/** Only a well-formed alert from the page is stored or armed. */
function cleanAlert(value) {
  if (!isRecord(value)) return null;
  const key = value.key;
  const atMs = value.atMs;
  const title = value.title;
  const body = value.body;
  const kind = value.kind;
  if (typeof key !== 'string' || key.length === 0) return null;
  if (!finite(atMs)) return null;
  if (typeof title !== 'string' || typeof body !== 'string') return null;
  if (kind !== 'pre' && kind !== 'start') return null;
  return { key, atMs, title, body, kind };
}

function cleanStore(value) {
  const store = emptyStore();
  if (!isRecord(value)) return store;

  if (isRecord(value.alerts)) {
    for (const [key, alert] of Object.entries(value.alerts)) {
      const clean = cleanAlert(alert);
      if (clean && clean.key === key) store.alerts[key] = clean;
    }
  }
  if (isRecord(value.fired)) {
    for (const [key, atMs] of Object.entries(value.fired)) {
      if (finite(atMs)) store.fired[key] = atMs;
    }
  }
  if (isRecord(value.focus) && finite(value.focus.atMs)) {
    store.focus = {
      atMs: value.focus.atMs,
      title: typeof value.focus.title === 'string' ? value.focus.title : 'Focus done',
      body:
        typeof value.focus.body === 'string'
          ? value.focus.body
          : 'The planned stretch has ended.',
    };
  }
  if (finite(value.focusFired)) store.focusFired = value.focusFired;
  return store;
}

/**
 * One mutation at a time. Two alarms can fall on the same minute — a block
 * starts while a focus stretch ends — and each handler reads, changes and
 * writes the whole stored list. Run together, the later write wins and the
 * earlier change is lost. Everything that touches the store goes through here.
 */
let mutations = Promise.resolve();

function serial(run) {
  const next = mutations.then(run, run);
  mutations = next.then(
    () => undefined,
    () => undefined,
  );
  return next;
}

/** @returns the store, or null when storage did not answer. */
async function readStore() {
  const raw = await ask((done) => chrome.storage.local.get(STORE_KEY, done));
  if (!isRecord(raw)) return null;
  return cleanStore(raw[STORE_KEY]);
}

async function writeStore(store) {
  return (await ask((done) => chrome.storage.local.set({ [STORE_KEY]: store }, done))) !== null;
}

function pruneFired(store, at) {
  for (const [key, when] of Object.entries(store.fired)) {
    if (!finite(when) || when < at - FIRED_RETENTION_MS) delete store.fired[key];
  }
}

function alertAlarm(key) {
  return ALERT_ALARM_PREFIX + key;
}

/** `alarms.create` answers nothing and returns void: call it, do not wait. */
function createAlarm(name, atMs) {
  try {
    chrome.alarms.create(name, { when: atMs });
  } catch {
    // An alarm that could not be created is not a reason to fail the schedule.
  }
}

async function clearAlarm(name) {
  await ask((done) => chrome.alarms.clear(name, done));
}

async function clearAlertAlarms() {
  const all = await ask((done) => chrome.alarms.getAll(done));
  if (!Array.isArray(all)) return;
  for (const alarm of all) {
    if (alarm && typeof alarm.name === 'string' && alarm.name.startsWith(ALERT_ALARM_PREFIX)) {
      await clearAlarm(alarm.name);
    }
  }
}

/** A pre-alert is informational; a start alert is the louder of the two. */
function priorityFor(kind) {
  if (kind === 'pre') return 1;
  return 0;
}

async function notify(key, title, body, priority) {
  const options = {
    type: 'basic',
    iconUrl: chrome.runtime.getURL(ICON),
    title,
    message: body,
    priority,
    // The page owns the optional tone; the system sound would be a second one.
    silent: true,
  };
  await ask((done) => chrome.notifications.create('ppd:' + key, options, done));
}

/**
 * Replace the alert list and rebuild the alarms. A fired key is never armed
 * again: a stale schedule resent in the same second cannot double-announce.
 */
async function schedule(alerts) {
  const store = await readStore();
  if (store === null) return null;
  const at = Date.now();
  pruneFired(store, at);

  const next = {};
  for (const item of Array.isArray(alerts) ? alerts : []) {
    const alert = cleanAlert(item);
    if (!alert) continue;
    if (Object.prototype.hasOwnProperty.call(store.fired, alert.key)) continue;
    // Time this far past is the page's ledger's business, not an alarm.
    if (alert.atMs <= at - RESTORE_GRACE_MS) continue;
    next[alert.key] = alert;
  }

  store.alerts = next;
  await writeStore(store);
  await clearAlertAlarms();
  for (const alert of Object.values(next)) {
    await createAlarm(alertAlarm(alert.key), alert.atMs);
  }
  return Object.keys(next).length;
}

async function cancel(key) {
  if (typeof key !== 'string' || key.length === 0) return;
  const store = await readStore();
  if (store !== null) {
    delete store.alerts[key];
    await writeStore(store);
  }
  await clearAlarm(alertAlarm(key));
}

async function setFocus(message) {
  const raw = message.endsAt;
  const atMs =
    finite(raw) ? raw : typeof raw === 'string' && Number.isFinite(Date.parse(raw)) ? Date.parse(raw) : null;
  if (atMs === null) return;

  const store = await readStore();
  // Without a readable store there is no way to know whether this target has
  // already fired, and a duplicate is worse than a missing alarm.
  if (store === null) return;
  // The page may resend the target it has just seen fire; it is spent.
  if (store.focusFired === atMs) return;

  store.focus = {
    atMs,
    title: typeof message.title === 'string' ? message.title : 'Focus done',
    body:
      typeof message.body === 'string'
        ? message.body
        : 'The planned stretch has ended. Stop the block when you are ready.',
  };
  await writeStore(store);
  await createAlarm(FOCUS_ALARM, atMs);
}

async function focusCancel() {
  const store = await readStore();
  if (store !== null && store.focus !== null) {
    store.focus = null;
    await writeStore(store);
  }
  await clearAlarm(FOCUS_ALARM);
}

/**
 * Bring the alarms back in line with the stored list. A browser restart keeps
 * the pending ones; an instant that passed while the browser was closed is
 * dropped rather than announced late.
 */
async function restore() {
  const store = await readStore();
  if (store === null) return;
  const at = Date.now();
  pruneFired(store, at);
  let changed = false;

  for (const [key, alert] of Object.entries(store.alerts)) {
    if (alert.atMs <= at - RESTORE_GRACE_MS) {
      delete store.alerts[key];
      changed = true;
      continue;
    }
    await createAlarm(alertAlarm(key), alert.atMs);
  }

  if (store.focus !== null && store.focus.atMs <= at - RESTORE_GRACE_MS) {
    store.focus = null;
    changed = true;
  }
  if (store.focus !== null) await createAlarm(FOCUS_ALARM, store.focus.atMs);

  if (changed) await writeStore(store);
}

/** The alarm fired: write the fact first, then notify. At most once, never twice. */
async function fireAlert(name) {
  const key = name.slice(ALERT_ALARM_PREFIX.length);
  const store = await readStore();

  // An unreadable store is not an empty one. Leave the alert for the next
  // restore to arm rather than announcing it twice or losing it.
  if (store === null) return;

  const alert = store.alerts[key];
  if (!alert) {
    await clearAlarm(name);
    return;
  }

  delete store.alerts[key];
  store.fired[key] = alert.atMs;
  pruneFired(store, Date.now());
  await writeStore(store);
  await clearAlarm(name);
  await notify(key, alert.title, alert.body, priorityFor(alert.kind));
}

async function fireFocus() {
  const store = await readStore();
  if (store === null) return;
  const focus = store.focus;

  store.focus = null;
  if (focus !== null) store.focusFired = focus.atMs;
  await writeStore(store);
  await clearAlarm(FOCUS_ALARM);

  if (focus === null) return;
  await notify('focus', focus.title, focus.body, 0);
}

async function onAlarm(alarm) {
  if (!alarm || typeof alarm.name !== 'string') return;
  if (alarm.name === FOCUS_ALARM) {
    await serial(() => fireFocus());
    return;
  }
  if (alarm.name.startsWith(ALERT_ALARM_PREFIX)) {
    await serial(() => fireAlert(alarm.name));
  }
}

async function handle(message) {
  if (!isRecord(message)) return { ok: false, error: 'bad_message' };

  switch (message.type) {
    case 'schedule': {
      const scheduled = await serial(() => schedule(message.alerts));
      if (scheduled === null) return { ok: false, error: 'storage_unavailable' };
      return { ok: true, scheduled };
    }
    case 'cancel':
      await serial(() => cancel(message.key));
      return { ok: true };
    case 'focus':
      await serial(() => setFocus(message));
      return { ok: true };
    case 'focusCancel':
      await serial(() => focusCancel());
      return { ok: true };
    default:
      return { ok: false, error: 'unknown_type' };
  }
}

// Listeners are registered synchronously, before any await: a worker that is
// woken by a message or an alarm must already be listening.
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  handle(message).then(sendResponse, () => sendResponse({ ok: false, error: 'failed' }));
  return true;
});

chrome.alarms.onAlarm.addListener((alarm) => onAlarm(alarm));

chrome.runtime.onStartup.addListener(() => serial(() => restore()));
chrome.runtime.onInstalled.addListener(() => serial(() => restore()));
