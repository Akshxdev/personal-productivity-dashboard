import { describe, expect, it } from 'vitest';
import { EMPTY_PREFERENCES, recordAutoExport } from './preferences';
import { autoExportDue } from './useStorage';

/**
 * The daily backup's due rule, without a browser: once per local day, and then
 * only on a sealed day or after a day has passed. A page opens for seconds at a
 * time, so this is the only moment the rule can be observed.
 */

const NOW = new Date(2026, 11, 6, 9, 0, 0);

describe('when the automatic export runs', () => {
  it('runs the first time, when nothing was ever written', () => {
    expect(autoExportDue(EMPTY_PREFERENCES, NOW, false)).toBe(true);
  });

  it('never runs twice on the same local day', () => {
    const done = recordAutoExport(EMPTY_PREFERENCES, new Date(2026, 11, 6, 8, 0));
    expect(autoExportDue(done, NOW, true)).toBe(false);
    expect(autoExportDue(done, new Date(2026, 11, 6, 23, 59), true)).toBe(false);
  });

  it('waits for a sealed day when the last run was minutes before midnight', () => {
    const done = recordAutoExport(EMPTY_PREFERENCES, new Date(2026, 11, 5, 23, 50));
    const justAfterMidnight = new Date(2026, 11, 6, 0, 10);
    expect(autoExportDue(done, justAfterMidnight, false)).toBe(false);
    expect(autoExportDue(done, justAfterMidnight, true)).toBe(true);
  });

  it('runs once a day has passed, sealed or not', () => {
    const done = recordAutoExport(EMPTY_PREFERENCES, new Date(2026, 11, 4, 9, 0));
    expect(autoExportDue(done, NOW, false)).toBe(true);
  });

  it('treats an unreadable timestamp as due rather than as done', () => {
    const broken = { ...EMPTY_PREFERENCES, lastAutoExportAt: 'rubbish' };
    expect(autoExportDue(broken, NOW, false)).toBe(true);
  });
});
