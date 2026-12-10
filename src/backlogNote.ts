/**
 * The note write, outside React: one write at a time, and one flush for the
 * tab that is closing.
 *
 * A note is saved on blur, before a verb, and when the tab goes away. Those
 * three callers must not race each other: two writes for one note can land in
 * either order, and the earlier one can overwrite the later one. The writer
 * keeps a single promise in flight; a caller that arrives while it runs joins
 * it instead of starting a second.
 *
 * The pagehide flush is different in one way: it may have newer text than the
 * write in flight, and the page is about to be gone. It waits for the write in
 * flight (so the older text cannot land after the newer), then sends the newest
 * text with `keepalive`, which lets the browser finish it after the page is
 * gone. A failure is answered, never swallowed.
 */

export interface NoteWriteOptions {
  /** Let the request outlive the page. Only the pagehide flush sets it. */
  keepalive?: boolean;
}

/** Write one note. Resolves true when the record kept it. */
export type NoteWrite = (text: string, options?: NoteWriteOptions) => Promise<boolean>;

export interface NoteWriter {
  /** Save the text, or join the save already in flight. */
  save(text: string): Promise<boolean>;
  /** The page is going: wait for any save, then send the newest text. */
  flush(text: string): Promise<boolean>;
  /** The write in flight, if any; callers can wait for it. */
  pending(): Promise<boolean> | null;
  /** True while a write is in flight. */
  busy(): boolean;
}

export function createNoteWriter(write: NoteWrite): NoteWriter {
  let inFlight: Promise<boolean> | null = null;

  const start = (text: string, keepalive: boolean): Promise<boolean> => {
    let attempt: Promise<boolean>;
    try {
      attempt = Promise.resolve(write(text, keepalive ? { keepalive: true } : undefined));
    } catch {
      attempt = Promise.resolve(false);
    }
    const settled = attempt.catch(() => false);
    inFlight = settled;
    void settled.finally(() => {
      if (inFlight === settled) inFlight = null;
    });
    return settled;
  };

  return {
    save(text) {
      return inFlight ?? start(text, false);
    },
    flush(text) {
      const pending = inFlight;
      // No write to order against: send the newest text at once, while the
      // page still exists to start the request.
      if (pending === null) return start(text, true);
      // An older text is in flight. Sending the newer one now could be
      // overwritten when the older one lands, so the newer waits its turn.
      return pending.then(() => start(text, true));
    },
    pending: () => inFlight,
    busy: () => inFlight !== null,
  };
}

export type NoteAdoption =
  | { status: 'adopted'; draft: string }
  | { status: 'conflict'; incoming: string };

/**
 * What to do when the record's note changes under a draft.
 *
 * A draft the person has not edited (it still equals the note it was typed
 * against) follows the record. A draft they have edited is never overwritten:
 * the caller keeps it and shows the conflict, with the record's note offered
 * as a choice. Whitespace is not an edit: the saved text is trimmed.
 */
export function adoptNote(input: {
  incoming: string;
  draft: string;
  base: string;
}): NoteAdoption {
  const draft = input.draft.trim();
  if (draft === input.incoming || draft === input.base) {
    return { status: 'adopted', draft: input.incoming };
  }
  return { status: 'conflict', incoming: input.incoming };
}
