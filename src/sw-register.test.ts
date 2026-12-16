import { describe, expect, it } from 'vitest';
import { shouldRegisterServiceWorker } from './sw-register';

describe('shouldRegisterServiceWorker', () => {
  it('registers in production over http and https', () => {
    expect(shouldRegisterServiceWorker('http:', true)).toBe(true);
    expect(shouldRegisterServiceWorker('https:', true)).toBe(true);
  });

  it('never registers outside production', () => {
    expect(shouldRegisterServiceWorker('http:', false)).toBe(false);
    expect(shouldRegisterServiceWorker('https:', false)).toBe(false);
  });

  it('never registers on file:, about: or an empty protocol', () => {
    expect(shouldRegisterServiceWorker('file:', true)).toBe(false);
    expect(shouldRegisterServiceWorker('about:', true)).toBe(false);
    expect(shouldRegisterServiceWorker('', true)).toBe(false);
  });
});
