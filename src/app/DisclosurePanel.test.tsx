import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { DisclosurePanel } from './DisclosurePanel';

/**
 * The rail disclosure: one persistent toggle that names its own panel.
 *
 * Static markup is enough for the rule that matters here — the surface is in
 * the document only while it is open, and the control that opens it says which
 * panel it belongs to and whether that panel is open.
 */

function render(open: boolean, onToggle = () => {}): string {
  return renderToStaticMarkup(
    <DisclosurePanel
      title="Habits"
      meta="7-day window"
      open={open}
      onToggle={onToggle}
      shortcut="h"
      controls="habits-rail"
      closedNote="Hidden. Press H or Show habits."
    >
      <aside id="habits-rail">the habit grid</aside>
    </DisclosurePanel>,
  );
}

describe('DisclosurePanel', () => {
  it('draws the surface while it is open, and names the toggle for closing it', () => {
    const html = render(true);

    expect(html).toContain('the habit grid');
    expect(html).toContain('aria-expanded="true"');
    expect(html).toContain('aria-controls="habits-rail"');
    expect(html).toContain('>Hide habits</button>');
    expect(html).toContain('aria-keyshortcuts="h"');
    expect(html).toContain('7-day window');
    expect(html).not.toContain('Hidden. Press H');
  });

  it('unmounts the surface when closed, and says how to bring it back', () => {
    const html = render(false);

    expect(html).not.toContain('the habit grid');
    expect(html).not.toContain('aria-controls');
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain('>Show habits</button>');
    expect(html).toContain('Hidden. Press H or Show habits.');
    expect(html).toContain('data-open="false"');
  });

  it('says nothing extra when closed without a note, beyond the toggle', () => {
    const html = renderToStaticMarkup(
      <DisclosurePanel title="Habits" open={false} onToggle={() => {}}>
        <aside>the habit grid</aside>
      </DisclosurePanel>,
    );

    expect(html).not.toContain('the habit grid');
    expect(html).not.toContain('shell-panel-note');
    expect(html).toContain('>Show habits</button>');
  });

  it('keeps the toggle in the document in both states, so focus has a home', () => {
    for (const open of [true, false]) {
      const html = render(open);
      expect(html).toContain('class="shell-link shell-panel-toggle"');
      expect(html).toContain('type="button"');
    }
  });

  it('labels the section with the panel name, not with the whole rail', () => {
    expect(render(true)).toContain('aria-label="Habits"');
  });

  it('is a plain, labelled button the keyboard can reach', () => {
    const onToggle = vi.fn();
    const html = render(true, onToggle);

    expect(html).not.toContain('disabled');
    expect(html).toContain('Habits');
    expect(onToggle).not.toHaveBeenCalled();
  });
});
