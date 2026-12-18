import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { NoteModal } from './NoteModal';

const modalSources = import.meta.glob('./NoteModal.tsx', {
  query: '?raw',
  import: 'default',
  eager: true,
}) as Record<string, string>;

function renderModal(): string {
  return renderToStaticMarkup(
    <NoteModal id="note-1" day="2026-12-04" onClose={() => undefined} />,
  );
}

describe('NoteModal', () => {
  it('is a centered modal dialog with the title field, markdown editor and single-Esc owner', () => {
    const html = renderModal();
    expect(html).toContain('id="note-modal"');
    expect(html).toContain('class="note-modal"');
    expect(html).toContain('role="dialog"');
    expect(html).toContain('aria-modal="true"');
    expect(html).toContain('data-escape-handles="true"');
    expect(html).toContain('Note title');
    expect(html).toContain('Title (optional)');
    expect(html).toContain('Note text, in markdown');
    expect(html).toContain('Friday 4 December');
    expect(html).toContain('Reading the note');
  });

  it('carries the format strip with one tab stop and live preview', () => {
    const html = renderModal();
    expect(html).toContain('role="toolbar"');
    expect(html).toMatch(/aria-label="Bold"[^>]*tabindex="0"/);
    expect(html).toMatch(/aria-label="Italic"[^>]*tabindex="-1"/);
    expect(html.match(/tabindex="0"/g)).toHaveLength(1);
    expect(html).toContain('aria-label="Rendered note"');
    expect(html).toContain('Empty note.');
  });

  it('offers Save, honest save status and delete with inline confirmation', () => {
    const html = renderModal();
    expect(html).toContain('>Save<');
    expect(html).toContain('data-save="clean"');
    expect(html).toContain('data-written="false"');
    expect(html).toContain('Not saved · never written');
    expect(html).toContain('Delete note');
    expect(html).not.toContain('Confirm delete');
  });

  it('reads and writes one note by id and owns Escape for save-and-close', () => {
    const source = Object.values(modalSources).join('\n');
    expect(source).toContain('fetchNoteById(id)');
    expect(source).toContain('saveNoteById(id');
    expect(source).toContain('deleteNoteById(id)');
    expect(source).toContain('withTitle: true');
    expect(source).toContain("event.key === 'Escape'");
    expect(source).toContain('confirmDelete');
    expect(source).toContain('trapTab(event, container)');
  });
});
