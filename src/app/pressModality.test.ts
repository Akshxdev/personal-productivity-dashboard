import { describe, expect, it } from 'vitest';
import { INPUT_MODALITY_ATTR, installPressModality } from './pressModality';

/**
 * The modality gate behind the press scale: a pointer press records
 * "pointer", any key records "keyboard", and removing the listeners stops
 * both. The stylesheet side (the scale applies only under "pointer") is
 * proved in src/motion.test.ts.
 */

function fakeDocument() {
  const listeners = new Map<string, Array<{ listener: () => void; capture: boolean }>>();
  const attrs = new Map<string, string>();
  const doc = {
    documentElement: {
      setAttribute(name: string, value: string): void {
        attrs.set(name, value);
      },
    },
    addEventListener(type: string, listener: () => void, capture: boolean): void {
      const list = listeners.get(type) ?? [];
      list.push({ listener, capture });
      listeners.set(type, list);
    },
    removeEventListener(type: string, listener: () => void, capture: boolean): void {
      const list = listeners.get(type) ?? [];
      listeners.set(
        type,
        list.filter((entry) => entry.listener !== listener || entry.capture !== capture),
      );
    },
  };
  return {
    doc: doc as unknown as Document,
    attrs,
    listeners,
    fire(type: string): void {
      for (const entry of listeners.get(type) ?? []) entry.listener();
    },
  };
}

describe('installPressModality', () => {
  it('records pointer for a pointerdown and keyboard for a keydown, in capture phase', () => {
    const fake = fakeDocument();
    const uninstall = installPressModality(fake.doc);

    fake.fire('pointerdown');
    expect(fake.attrs.get(INPUT_MODALITY_ATTR)).toBe('pointer');
    fake.fire('keydown');
    expect(fake.attrs.get(INPUT_MODALITY_ATTR)).toBe('keyboard');
    fake.fire('pointerdown');
    expect(fake.attrs.get(INPUT_MODALITY_ATTR)).toBe('pointer');

    for (const list of fake.listeners.values()) {
      for (const entry of list) expect(entry.capture).toBe(true);
    }
    uninstall();
  });

  it('stops recording after uninstall', () => {
    const fake = fakeDocument();
    const uninstall = installPressModality(fake.doc);
    fake.fire('pointerdown');
    uninstall();

    fake.fire('keydown');
    expect(fake.attrs.get(INPUT_MODALITY_ATTR)).toBe('pointer');
  });
});
