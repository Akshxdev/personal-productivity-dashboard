import { useRef } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { SCROLL_SETTLE_MS, ScrollRail, useScrollIndicator } from './ScrollIndicator';

describe('ScrollRail', () => {
  it('renders the timeline rail as an aria-hidden, transform-driven thumb', () => {
    const html = renderToStaticMarkup(
      <ScrollRail thumb={{ visible: true, top: 24, ratio: 0.5 }} />,
    );

    expect(html).toContain('class="shell-scroll-rail"');
    expect(html).toContain('aria-hidden="true"');
    expect(html).toContain('data-visible="true"');
    expect(html).toContain('class="shell-scroll-thumb"');
    expect(html).toContain('transform:translateY(24px) scaleY(0.5)');
  });

  it('renders the compact Backlog variant with its own quiet rail classes', () => {
    const html = renderToStaticMarkup(
      <ScrollRail variant="subtle" thumb={{ visible: false, top: 0, ratio: 1 }} />,
    );

    expect(html).toContain('class="backlog-scroll-rail"');
    expect(html).toContain('class="backlog-scroll-thumb"');
    expect(html).toContain('aria-hidden="true"');
    expect(html).toContain('data-visible="false"');
  });
});

describe('useScrollIndicator', () => {
  function Probe() {
    const ref = useRef<HTMLDivElement | null>(null);
    const { thumb, scrolling } = useScrollIndicator(ref, { enabled: false });
    return (
      <output
        data-scrolling={scrolling ? 'true' : 'false'}
        data-thumb-visible={thumb.visible ? 'true' : 'false'}
      />
    );
  }

  it('starts settled with a hidden thumb and settles after the shared 500ms pause', () => {
    const html = renderToStaticMarkup(<Probe />);

    expect(SCROLL_SETTLE_MS).toBe(500);
    expect(html).toContain('data-scrolling="false"');
    expect(html).toContain('data-thumb-visible="false"');
  });
});
