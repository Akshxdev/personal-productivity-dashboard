import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { NoteMarkdown } from './NoteMarkdown';
import {
  applyChecksToText,
  applyFormat,
  checkboxKey,
  parseInline,
  parseNote,
  plainText,
  safeHref,
  setCheckboxInText,
  type Span,
} from './markdown';

function render(markdown: string, checks: Record<string, boolean> = {}): string {
  return renderToStaticMarkup(
    <NoteMarkdown markdown={markdown} checks={checks} onToggleCheck={() => undefined} />,
  );
}

describe('parseNote', () => {
  it('reads nothing from an empty note', () => {
    expect(parseNote('')).toEqual([]);
  });

  it('reads nothing from a whitespace-only note', () => {
    expect(parseNote('   \n\t\n  ')).toEqual([]);
  });

  it('reads headings at three levels', () => {
    const nodes = parseNote('# One\n## Two\n### Three');
    expect(nodes.map((node) => node.type)).toEqual(['heading', 'heading', 'heading']);
    expect(nodes.map((node) => (node.type === 'heading' ? node.level : 0))).toEqual([1, 2, 3]);
  });

  it('joins consecutive plain lines into one paragraph', () => {
    const nodes = parseNote('first line\nsecond line\n\nanother paragraph');
    expect(nodes).toHaveLength(2);
    expect(nodes[0]).toMatchObject({ type: 'paragraph' });
    if (nodes[0]?.type === 'paragraph') {
      expect(plainText(nodes[0].spans)).toBe('first line\nsecond line');
    }
  });

  it('groups consecutive bullets into one list and closes it at a blank line', () => {
    const nodes = parseNote('- one\n- two\n\n- three');
    expect(nodes.filter((node) => node.type === 'list')).toHaveLength(2);
    const [first, second] = nodes;
    if (first?.type !== 'list' || second?.type !== 'list') throw new Error('expected lists');
    expect(first.items.map(plainText)).toEqual(['one', 'two']);
    expect(second.items.map(plainText)).toEqual(['three']);
  });

  it('reads checkbox lines with their text state and a stable key', () => {
    const nodes = parseNote('# Day\n- [ ] ship it\n- [x] done already');
    const checks = nodes.filter((node) => node.type === 'checkbox');
    expect(checks).toHaveLength(2);
    expect(checks[0]).toMatchObject({
      key: checkboxKey('ship it', 0),
      label: 'ship it',
      checkedInText: false,
    });
    expect(checks[1]).toMatchObject({ checkedInText: true });
  });

  it('gives two identical checkboxes distinct keys by occurrence', () => {
    const nodes = parseNote('- [ ] same\n- [ ] same');
    const keys = nodes
      .filter((node) => node.type === 'checkbox')
      .map((node) => (node.type === 'checkbox' ? node.key : ''));
    expect(keys).toEqual([checkboxKey('same', 0), checkboxKey('same', 1)]);
    expect(keys[0]).not.toBe(keys[1]);
  });

  it('keeps a checkbox key when a line is added above it', () => {
    const before = parseNote('- [ ] ship it');
    const after = parseNote('A line added above\n\n- [ ] ship it');
    const beforeKey = before.find((node) => node.type === 'checkbox');
    const afterKey = after.find((node) => node.type === 'checkbox');
    if (beforeKey?.type !== 'checkbox' || afterKey?.type !== 'checkbox') {
      throw new Error('expected checkboxes');
    }
    expect(afterKey.key).toBe(beforeKey.key);
  });

  it('gives an empty checkbox line a usable label', () => {
    const [node] = parseNote('- [ ]');
    expect(node).toMatchObject({ type: 'checkbox', label: 'Checkbox' });
  });

  it('treats unclosed markers as literal text', () => {
    for (const literal of ['**not bold', '*not italic', '`not code', '[not a link']) {
      const nodes = parseNote(literal);
      expect(nodes[0]?.type).toBe('paragraph');
      if (nodes[0]?.type === 'paragraph') {
        expect(plainText(nodes[0].spans)).toBe(literal);
      }
    }
  });
});

describe('parseInline', () => {
  function flatten(spans: readonly Span[]): string[] {
    return spans.map((span) => {
      if (span.type === 'text' || span.type === 'code') return `${span.type}:${span.text}`;
      return `${span.type}(${flatten(span.children).join(',')})`;
    });
  }

  it('reads bold, italic and inline code', () => {
    expect(flatten(parseInline('**b** *i* `c`'))).toEqual([
      'strong(text:b)',
      'text: ',
      'em(text:i)',
      'text: ',
      'code:c',
    ]);
  });

  it('reads a link with an allowed scheme', () => {
    expect(flatten(parseInline('[the docs](https://example.com/a)'))).toEqual([
      'link(text:the docs)',
    ]);
  });

  it('leaves a javascript: link as literal text', () => {
    const spans = parseInline('[click](javascript:alert(1))');
    expect(spans.some((span) => span.type === 'link')).toBe(false);
    expect(plainText(spans)).toBe('[click](javascript:alert(1))');
  });

  it('leaves a data: link as literal text', () => {
    const spans = parseInline('[x](data:text/html,<script>alert(1)</script>)');
    expect(spans.some((span) => span.type === 'link')).toBe(false);
  });

  it('refuses hrefs with control characters', () => {
    expect(safeHref('https://example.com/\nnext')).toBeNull();
    expect(safeHref('https://example.com')).toBe('https://example.com');
    expect(safeHref('mailto:me@example.com')).toBe('mailto:me@example.com');
    expect(safeHref('/relative')).toBeNull();
  });
});

describe('NoteMarkdown', () => {
  it('renders an empty note as a sentence, not a blank box', () => {
    expect(render('')).toContain('Empty note.');
    expect(render('   ')).toContain('Empty note.');
  });

  it('renders a script tag as text, never as markup', () => {
    const html = render('<script>window.pwned = true</script>');
    expect(html).not.toContain('<script>');
    expect(html).toContain('&lt;script&gt;');
    expect(html).toContain('window.pwned = true');
  });

  it('escapes markup inside a heading, a checkbox label and bold text', () => {
    const html = render(
      '# <img src=x onerror="alert(1)">\n- [ ] <script>alert(2)</script>\n**<b>bold</b>**',
    );
    expect(html).not.toContain('<img');
    expect(html).not.toContain('<script>');
    expect(html).not.toContain('<b>');
    expect(html).toContain('&lt;img');
    expect(html).toContain('&lt;script&gt;');
    expect(html).toContain('&lt;b&gt;');
  });

  it('does not put a javascript: URL in an href', () => {
    const html = render('[click me](javascript:alert(1))');
    expect(html).not.toContain('href="javascript');
    expect(html).not.toContain('<a ');
    expect(html).toContain('click me');
  });

  it('renders a checkbox from stored state, not from the text', () => {
    const markdown = '- [ ] ship it';
    const unchecked = render(markdown);
    expect(unchecked).toContain('type="checkbox"');
    expect(unchecked).not.toContain('checked=""');

    const key = checkboxKey('ship it', 0);
    const ticked = render(markdown, { [key]: true });
    expect(ticked).toContain('checked=""');
    expect(ticked).toContain('data-ticked="true"');
  });

  it('names a checkbox that has no words of its own', () => {
    // The format strip inserts `- [ ] ` with no label; an unnamed checkbox has
    // no accessible name at all, so the parser's fallback is rendered.
    const html = render('- [ ] ');
    expect(html).toContain('type="checkbox"');
    expect(html).toContain('aria-label="Checkbox"');
  });

  it('lets the visible label name a checkbox that has words', () => {
    const html = render('- [ ] ship it');
    expect(html).toContain('ship it');
    // One name, not two: the wrapping label already names it.
    expect(html).not.toContain('aria-label=');
  });

  it('renders a read-only preview as disabled rather than silently ignored', () => {
    const html = renderToStaticMarkup(<NoteMarkdown markdown="- [ ] ship it" />);
    expect(html).toContain('disabled=""');
  });

  it('renders a link with noreferrer and a new target', () => {
    const html = render('[the docs](https://example.com)');
    expect(html).toContain('href="https://example.com"');
    expect(html).toContain('rel="noreferrer noopener"');
  });
});

describe('a tick is an edit of the text', () => {
  const checklist = '# Day\n- [ ] ship it\n- [x] done already\n- [ ] ship it';

  it('flips the mark on the line the key names, and nothing else', () => {
    const ticked = setCheckboxInText(checklist, checkboxKey('ship it', 0), true);
    expect(ticked).toBe('# Day\n- [x] ship it\n- [x] done already\n- [ ] ship it');
  });

  it('does not reorder the text, so a tick survives a reload', () => {
    const ticked = setCheckboxInText(checklist, checkboxKey('ship it', 0), true);
    const lines = ticked.split('\n');
    expect(lines).toHaveLength(checklist.split('\n').length);
    expect(lines.map((line) => line.replace(/\[[x ]\]/, '[ ]'))).toEqual(
      checklist.split('\n').map((line) => line.replace(/\[[x ]\]/, '[ ]')),
    );

    // Read it back the way the drawer renders it: the text now holds the tick.
    const boxes = parseNote(ticked).filter((node) => node.type === 'checkbox');
    expect(boxes.map((node) => node.type === 'checkbox' && node.checkedInText)).toEqual([
      true,
      true,
      false,
    ]);
  });

  it('unticking writes a blank box back', () => {
    const cleared = setCheckboxInText(checklist, checkboxKey('done already', 0), false);
    expect(cleared).toContain('- [ ] done already');
  });

  it('is idempotent and leaves an unknown key alone', () => {
    const once = setCheckboxInText(checklist, checkboxKey('ship it', 1), true);
    expect(setCheckboxInText(once, checkboxKey('ship it', 1), true)).toBe(once);
    expect(setCheckboxInText(checklist, 'not-a-key', true)).toBe(checklist);
    expect(setCheckboxInText('', 'not-a-key', true)).toBe('');
  });

  it('keeps indentation and every character around the mark', () => {
    const indented = '  - [ ] nested **bold** label';
    expect(setCheckboxInText(indented, checkboxKey('nested **bold** label', 0), true)).toBe(
      '  - [x] nested **bold** label',
    );
  });

  it('folds tick state stored beside an older note into its text once', () => {
    const folded = applyChecksToText('- [ ] one\n- [ ] two', {
      [checkboxKey('one', 0)]: true,
      [checkboxKey('two', 0)]: false,
    });
    expect(folded).toBe('- [x] one\n- [ ] two');
    expect(applyChecksToText(folded, { [checkboxKey('one', 0)]: true })).toBe(folded);
  });
});

describe('applyFormat', () => {
  it('wraps a selection in bold and keeps it selected', () => {
    expect(applyFormat({ text: 'hello', start: 0, end: 5 }, 'bold')).toEqual({
      text: '**hello**',
      start: 2,
      end: 7,
    });
  });

  it('places a placeholder inside bold when nothing is selected', () => {
    const result = applyFormat({ text: 'hello', start: 5, end: 5 }, 'bold');
    expect(result).toEqual({ text: 'hello**bold**', start: 7, end: 11 });
  });

  it('wraps a selection in italic', () => {
    expect(applyFormat({ text: 'hello', start: 0, end: 5 }, 'italic')).toEqual({
      text: '*hello*',
      start: 1,
      end: 6,
    });
  });

  it('prefixes the caret line with a heading and moves the caret with it', () => {
    expect(applyFormat({ text: 'a\nb', start: 3, end: 3 }, 'heading')).toEqual({
      text: 'a\n## b',
      start: 6,
      end: 6,
    });
  });

  it('toggles an existing heading off', () => {
    expect(applyFormat({ text: '## title', start: 8, end: 8 }, 'heading')).toEqual({
      text: 'title',
      start: 5,
      end: 5,
    });
  });

  it('bullets every selected line', () => {
    expect(applyFormat({ text: 'a\nb', start: 0, end: 3 }, 'list')).toEqual({
      text: '- a\n- b',
      start: 2,
      end: 7,
    });
  });

  it('inserts a checkbox line at the caret', () => {
    expect(applyFormat({ text: '', start: 0, end: 0 }, 'checkbox')).toEqual({
      text: '- [ ] ',
      start: 6,
      end: 6,
    });
  });

  it('leaves a checkbox line alone when the list button is used', () => {
    expect(applyFormat({ text: '- [ ] ship it', start: 4, end: 4 }, 'list')).toEqual({
      text: '- [ ] ship it',
      start: 4,
      end: 4,
    });
  });

  it('wraps a selection in a link and selects the label', () => {
    expect(applyFormat({ text: 'the docs', start: 0, end: 8 }, 'link')).toEqual({
      text: '[the docs](url)',
      start: 1,
      end: 9,
    });
  });

  it('places a placeholder label inside a new link', () => {
    expect(applyFormat({ text: '', start: 0, end: 0 }, 'link')).toEqual({
      text: '[text](url)',
      start: 1,
      end: 5,
    });
  });

  it('normalizes a backwards selection', () => {
    expect(applyFormat({ text: 'hello', start: 5, end: 0 }, 'bold')).toEqual({
      text: '**hello**',
      start: 2,
      end: 7,
    });
  });

  it('clamps a selection that runs past the text', () => {
    expect(applyFormat({ text: 'hi', start: 0, end: 99 }, 'bold')).toEqual({
      text: '**hi**',
      start: 2,
      end: 4,
    });
  });
});
