import { describe, expect, it } from 'vitest';
import { dashboardHref, homeHref, manualHref, RETURNING_KEY, syncHref } from './routes';

describe('route hrefs', () => {
  it('uses clean paths over HTTP(S)', () => {
    expect(dashboardHref('https:')).toBe('/dashboard');
    expect(manualHref('https:')).toBe('/manual');
    expect(syncHref('https:')).toBe('/sync');
    expect(homeHref('https:')).toBe('/?landing=1');
  });

  it('uses sibling .html files over file:', () => {
    expect(dashboardHref('file:')).toBe('./dashboard.html');
    expect(manualHref('file:')).toBe('./manual.html');
    expect(syncHref('file:')).toBe('./sync.html');
    expect(homeHref('file:')).toBe('./index.html?landing=1');
  });

  it('uses the one returning key the gate and dashboard share', () => {
    expect(RETURNING_KEY).toBe('ppd.returning');
  });
});
