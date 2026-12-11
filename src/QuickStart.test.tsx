import { createRef } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  MAX_QUICK_TITLE_LENGTH,
  QuickStart,
  readQuickTitle,
  type QuickStartProps,
} from './QuickStart';

/**
 * The quick-start line's first paint and its one reading rule. The line is a
 * form, so static markup is the right surface: what it commits to before any
 * effect runs is the label, the error, and the words that say a session is
 * running.
 */

function render(overrides: Partial<QuickStartProps> = {}): string {
  return renderToStaticMarkup(
    <QuickStart
      title=""
      busy={false}
      error={null}
      running={null}
      inputRef={createRef<HTMLInputElement>()}
      onTitleChange={() => undefined}
      onStart={() => undefined}
      {...overrides}
    />,
  );
}

describe('reading the quick-start line', () => {
  it('accepts a task with no duration, using the service default', () => {
    // The dogfood text that "did nothing": there is no duration syntax to
    // fail on, so the whole line is the title.
    expect(readQuickTitle('Read the book')).toEqual({
      ok: true,
      title: 'Read the book',
    });
  });

  it('keeps a duration in the title rather than pretending to parse it', () => {
    expect(readQuickTitle('  Deep work 30m  ')).toEqual({
      ok: true,
      title: 'Deep work 30m',
    });
  });

  it('says what is wrong with text that cannot start anything', () => {
    expect(readQuickTitle('   ')).toEqual({
      ok: false,
      error: 'Type what you want to start.',
    });
    expect(readQuickTitle('x'.repeat(MAX_QUICK_TITLE_LENGTH + 1))).toMatchObject({
      ok: false,
    });
  });
});

describe('the quick-start line in markup', () => {
  it('names the input with a label and an explicit name, not its placeholder', () => {
    const html = render();
    expect(html).toMatch(/<label[^>]*for="quick-start-input"[^>]*>Quick start<\/label>/);
    expect(html).not.toMatch(/<label[^>]*for="quick-start-input"[^>]*>now<\/label>/);
    expect(html).toMatch(/<input[^>]*id="quick-start-input"/);
    // Label-in-name (WCAG 2.5.3): the visible label's words are part of the
    // accessible name, so voice control can say what the person sees.
    const accessibleName = /<input[^>]*aria-label="([^"]*)"/.exec(html)?.[1] ?? '';
    expect(accessibleName.toLowerCase()).toContain('quick start');
    expect(html).toContain('aria-label="Quick start: task to start now"');

    // Removing the placeholder leaves the name intact: the placeholder is a
    // hint, never the only thing the field is called.
    const withoutPlaceholder = html.replace(/placeholder="[^"]*"/g, '');
    expect(withoutPlaceholder).toContain('for="quick-start-input"');
    expect(withoutPlaceholder).toContain('aria-label="Quick start: task to start now"');
  });

  it('describes an error with a sentence and ties it to the input', () => {
    const html = render({ error: 'The service did not answer. Nothing was started.' });
    expect(html).toContain('role="alert"');
    expect(html).toContain('id="quick-start-error"');
    expect(html).toContain('aria-describedby="quick-start-keys quick-start-error"');
    expect(html).toContain('id="quick-start-keys"');
    expect(html).toContain('aria-invalid="true"');
    expect(html).toContain('The service did not answer. Nothing was started.');
  });

  it('states a running session in words, not only as a timer', () => {
    const html = render({ running: { title: 'Read the book' } });
    expect(html).toContain('role="status"');
    const words = html.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ');
    expect(words).toContain('Running now: Read the book');
    expect(render()).not.toContain('Running now');
  });

  it('says a start is in flight instead of offering it twice', () => {
    const html = render({ title: 'Read the book', busy: true });
    expect(html).toContain('Starting…');
    expect(html).toContain('aria-busy="true"');
    expect(html).toContain('aria-disabled="true"');
  });
});
