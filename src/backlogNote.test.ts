import { describe, expect, it, vi } from 'vitest';
import { adoptNote, createNoteWriter, type NoteWriteOptions } from './backlogNote';

/**
 * The note write is the one place a blur, a verb and a closing tab meet. These
 * tests hold the two promises that meeting depends on: a second caller joins
 * the write in flight instead of racing it, and the pagehide flush sends the
 * newest text after it, with keepalive, and answers a failure instead of
 * swallowing it.
 */

function deferred<T>(): {
  promise: Promise<T>;
  resolve(value: T): void;
  reject(reason: unknown): void;
} {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('the single-flight note writer', () => {
  it('joins the save in flight instead of starting a second write', async () => {
    const first = deferred<boolean>();
    const write = vi.fn((_text: string, _options?: NoteWriteOptions) => first.promise);
    const writer = createNoteWriter(write);

    const older = writer.save('first draft');
    const newer = writer.save('second draft');

    expect(write).toHaveBeenCalledTimes(1);
    expect(write).toHaveBeenCalledWith('first draft', undefined);

    first.resolve(true);
    await expect(older).resolves.toBe(true);
    await expect(newer).resolves.toBe(true);
    expect(write).toHaveBeenCalledTimes(1);
  });

  it('a flush waits for the save in flight, then sends the newest text with keepalive', async () => {
    const first = deferred<boolean>();
    const write = vi
      .fn<(_text: string, _options?: NoteWriteOptions) => Promise<boolean>>()
      .mockImplementationOnce(() => first.promise)
      .mockResolvedValue(true);
    const writer = createNoteWriter(write);

    void writer.save('typed');
    const flushed = writer.flush('typed and more');

    // The older write has not landed, so the newer text must not be sent yet.
    expect(write).toHaveBeenCalledTimes(1);
    first.resolve(true);
    await expect(flushed).resolves.toBe(true);

    expect(write).toHaveBeenCalledTimes(2);
    expect(write).toHaveBeenLastCalledWith('typed and more', { keepalive: true });
  });

  it('sends a flush with keepalive at once when nothing is in flight', async () => {
    const write = vi.fn().mockResolvedValue(true);
    const writer = createNoteWriter(write);

    await expect(writer.flush('latest words')).resolves.toBe(true);

    expect(write).toHaveBeenCalledWith('latest words', { keepalive: true });
  });

  it('reports a refused or broken write as false, never as a swallowed undefined', async () => {
    const refused = createNoteWriter(vi.fn().mockResolvedValue(false));
    const broken = createNoteWriter(vi.fn().mockRejectedValue(new Error('offline')));
    const threw = createNoteWriter(() => {
      throw new Error('no transport');
    });

    await expect(refused.save('a')).resolves.toBe(false);
    await expect(broken.save('b')).resolves.toBe(false);
    await expect(broken.flush('b again')).resolves.toBe(false);
    await expect(threw.flush('c')).resolves.toBe(false);
  });

  it('is busy until the write settles', async () => {
    const first = deferred<boolean>();
    const writer = createNoteWriter(() => first.promise);

    expect(writer.busy()).toBe(false);
    const run = writer.save('a');
    expect(writer.busy()).toBe(true);
    expect(writer.pending()).not.toBeNull();

    first.resolve(true);
    await run;
    expect(writer.busy()).toBe(false);
    expect(writer.pending()).toBeNull();
  });
});

describe('adopting the record’s note under a draft', () => {
  it('keeps an edited draft and reports the conflict', () => {
    expect(adoptNote({ incoming: 'from the record', draft: 'mine', base: 'old' })).toEqual({
      status: 'conflict',
      incoming: 'from the record',
    });
  });

  it('adopts the new note when the draft was not edited', () => {
    expect(adoptNote({ incoming: 'from the record', draft: 'old', base: 'old' })).toEqual({
      status: 'adopted',
      draft: 'from the record',
    });
  });

  it('adopts when the incoming note is already what the draft says', () => {
    expect(adoptNote({ incoming: 'mine', draft: 'mine', base: 'old' })).toEqual({
      status: 'adopted',
      draft: 'mine',
    });
  });

  it('treats surrounding whitespace as no edit', () => {
    expect(adoptNote({ incoming: 'old', draft: '  old  ', base: 'old' })).toEqual({
      status: 'adopted',
      draft: 'old',
    });
  });
});
