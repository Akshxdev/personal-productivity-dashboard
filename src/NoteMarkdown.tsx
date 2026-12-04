import { Fragment, useMemo, type ReactNode } from 'react';
import { parseNote, type Span } from './markdown';

/**
 * The rendered note. Every span becomes a React element or a text node, so a
 * note containing `<script>` renders the characters and never markup. There is
 * no `dangerouslySetInnerHTML` in this file, and there must never be one.
 */

const HEADING_TAG = { 1: 'h3', 2: 'h4', 3: 'h5' } as const;

function renderSpans(spans: readonly Span[], prefix: string): ReactNode[] {
  return spans.map((span, index) => {
    const key = `${prefix}-${index}`;
    switch (span.type) {
      case 'text':
        return <Fragment key={key}>{span.text}</Fragment>;
      case 'code':
        return (
          <code key={key} className="note-code">
            {span.text}
          </code>
        );
      case 'strong':
        return <strong key={key}>{renderSpans(span.children, key)}</strong>;
      case 'em':
        return <em key={key}>{renderSpans(span.children, key)}</em>;
      case 'link':
        return (
          <a key={key} href={span.href} target="_blank" rel="noreferrer noopener">
            {renderSpans(span.children, key)}
          </a>
        );
    }
  });
}

export interface NoteMarkdownProps {
  markdown: string;
  /** Stored tick state by checkbox key. Absent means "not ticked". */
  checks: Readonly<Record<string, boolean>>;
  /** Store a tick, or clear it. The drawer persists it separately from the text. */
  onToggleCheck: (key: string, checked: boolean) => void;
}

export function NoteMarkdown({ markdown, checks, onToggleCheck }: NoteMarkdownProps) {
  const nodes = useMemo(() => parseNote(markdown), [markdown]);

  if (nodes.length === 0) {
    return (
      <p className="note-empty">
        Empty note. Write a line above, or use the strip to start a list.
      </p>
    );
  }

  return (
    <div className="note-body">
      {nodes.map((node, index) => {
        const key = `block-${index}`;
        switch (node.type) {
          case 'heading': {
            const Tag = HEADING_TAG[node.level];
            return (
              <Tag key={key} className="note-heading" data-level={node.level}>
                {renderSpans(node.spans, key)}
              </Tag>
            );
          }
          case 'paragraph':
            return (
              <p key={key} className="note-paragraph">
                {renderSpans(node.spans, key)}
              </p>
            );
          case 'list':
            return (
              <ul key={key} className="note-list">
                {node.items.map((item, itemIndex) => (
                  <li key={`${key}-${itemIndex}`}>{renderSpans(item, `${key}-${itemIndex}`)}</li>
                ))}
              </ul>
            );
          case 'checkbox':
            return (
              <label key={key} className="note-check" data-ticked={checks[node.key] === true ? 'true' : undefined}>
                <input
                  type="checkbox"
                  className="note-check-box"
                  checked={checks[node.key] ?? node.checkedInText}
                  onChange={(event) => onToggleCheck(node.key, event.target.checked)}
                />
                <span className="note-check-label">{renderSpans(node.spans, key)}</span>
              </label>
            );
        }
      })}
    </div>
  );
}
