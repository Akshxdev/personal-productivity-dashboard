import { describe, expect, it } from 'vitest';
import { extensionWorker, type WorkerAlert } from './extension';

/**
 * The bridge is one property wide: `chrome.runtime.id`. Inside the extension it
 * exists and every message is posted to the worker; everywhere else there is no
 * bridge, and the page keeps its own delivery. No browser is needed to prove
 * the messages, only a stand-in for the global.
 */

function scope(
  sendMessage: (message: unknown) => unknown,
  id = 'test-extension',
): unknown {
  return { chrome: { runtime: { id, sendMessage } } };
}

const scheduled: WorkerAlert[] = [
  {
    key: 'long:pre:600',
    atMs: 1_766_000_000_000,
    title: 'Write the report starts in 15 minutes',
    body: 'Planned for 15:00–16:00.',
    kind: 'pre',
  },
];

describe('extensionWorker', () => {
  it('is absent outside the extension, so the page keeps its own engine', () => {
    expect(extensionWorker({})).toBeNull();
    expect(extensionWorker({ chrome: {} })).toBeNull();
    expect(extensionWorker({ chrome: { runtime: {} } })).toBeNull();
    expect(extensionWorker({ chrome: { runtime: { id: '' } } })).toBeNull();
    expect(extensionWorker({ chrome: { runtime: { id: 'x' } } })).toBeNull();
    expect(extensionWorker(null)).toBeNull();
    expect(extensionWorker(undefined)).not.toBeNull; // globalThis in this test run has no chrome
  });

  it('owns delivery and posts the schedule, the cancel and the focus target', () => {
    const sent: unknown[] = [];
    const bridge = extensionWorker(scope((message) => {
      sent.push(message);
      return Promise.resolve({ ok: true });
    }));

    expect(bridge?.ownsDelivery).toBe(true);
    bridge?.schedule(scheduled);
    bridge?.cancel('long:pre:600');
    bridge?.focus(1_766_000_000_000, 'Focus done · Write the report', 'The planned stretch has ended.');
    bridge?.focusCancel();

    expect(sent).toEqual([
      { type: 'schedule', alerts: scheduled },
      { type: 'cancel', key: 'long:pre:600' },
      {
        type: 'focus',
        endsAt: 1_766_000_000_000,
        title: 'Focus done · Write the report',
        body: 'The planned stretch has ended.',
      },
      { type: 'focusCancel' },
    ]);
  });

  it('never throws when the worker is gone or the message is refused', async () => {
    const throwing = extensionWorker(
      scope(() => {
        throw new Error('Extension context invalidated.');
      }),
    );
    expect(() => throwing?.schedule(scheduled)).not.toThrow();
    expect(() => throwing?.focusCancel()).not.toThrow();

    const rejecting = extensionWorker(
      scope(() => Promise.reject(new Error('Could not establish connection.'))),
    );
    expect(() => rejecting?.cancel('k')).not.toThrow();
    // The rejection is handled; a tick is enough for the catch to run.
    await Promise.resolve();
  });
});
