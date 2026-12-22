import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { LEGAL_SECTIONS, LegalDialog } from './LegalDialog';

/**
 * The launch legal surface, read from static markup: the trigger is a real
 * button, every section is plain-English and present, the local-first promise
 * names zero telemetry and zero servers and discloses edge delivery, the
 * Nightride FM link is safe, and the open-source credits name their licenses.
 */

const rawSources = import.meta.glob('./LegalDialog.css', {
  query: '?raw',
  import: 'default',
  eager: true,
}) as Record<string, string>;

function stripComments(css: string): string {
  return css.replace(/\/\*[\s\S]*?\*\//g, '');
}

function renderOpen(): string {
  return renderToStaticMarkup(<LegalDialog defaultOpen />);
}

describe('the legal trigger', () => {
  it('renders a quiet button with the default footer label', () => {
    const html = renderToStaticMarkup(<LegalDialog />);
    expect(html).toContain('type="button"');
    expect(html).toContain('class="legal-trigger"');
    expect(html).toContain('Terms, Privacy &amp; Attribution');
  });

  it('accepts a custom label and class for a surface footer', () => {
    const html = renderToStaticMarkup(
      <LegalDialog triggerLabel="Legal" triggerClassName="legal-trigger-quiet" />,
    );
    expect(html).toContain('class="legal-trigger legal-trigger-quiet"');
    expect(html).toContain('>Legal</button>');
  });
});

describe('the legal dialog content', () => {
  it('exposes the four reusable launch sections in order', () => {
    expect(LEGAL_SECTIONS.map((section) => section.id)).toEqual([
      'terms',
      'privacy',
      'copyright',
      'streams',
    ]);
    expect(LEGAL_SECTIONS.map((section) => section.title)).toEqual([
      'Terms of Use',
      'Local-First Privacy Policy',
      'Copyright & Open-Source Attribution',
      'Third-Party Radio Stream Notice',
    ]);
  });

  it('renders the dialog with its title, description and all four sections', () => {
    const html = renderOpen();
    expect(html).toContain('role="dialog"');
    expect(html).toContain('aria-modal="true"');
    expect(html).toContain('legal-dialog');
    expect(html).toContain('Terms, Privacy &amp; Attribution');
    for (const title of [
      'Terms of Use',
      'Local-First Privacy Policy',
      'Copyright &amp; Open-Source Attribution',
      'Third-Party Radio Stream Notice',
    ]) {
      expect(html, title).toContain(title);
    }
  });

  it('covers the Terms of Use warranty, liability, backup and agent responsibilities', () => {
    const html = renderOpen();
    expect(html).toContain('as is');
    expect(html).toContain('as available');
    expect(html).toContain('without warranty');
    expect(html).toContain('browser profile resets');
    expect(html).toContain('low-disk eviction');
    expect(html).toContain('private-mode eviction');
    expect(html).toContain('corrupted backups');
    expect(html).toContain('.zip</code> exports or backups');
    expect(html).toContain('schedule data');
    expect(html).toContain('AI Agent');
    expect(html).toContain('WebMCP');
    expect(html).toContain('open dashboard tab');
    expect(html).toContain('turn access on');
    expect(html).toContain('third-party AI app');
    expect(html).toContain('follows its own terms');
  });

  it('states the local-first privacy promise, edge delivery, opt-in local relay and local focus synth', () => {
    const html = renderOpen();
    expect(html).toContain('Zero accounts');
    expect(html).toContain('Zero telemetry or analytics');
    expect(html).toContain('Zero tracking scripts');
    expect(html).toContain('Zero cookies');
    expect(html).toContain('Zero remote fonts');
    expect(html).toContain('Optional accountless E2EE Sync');
    expect(html).toContain('off by default');
    expect(html).toContain('Cloudflare Durable Objects');
    expect(html).toContain('VITE_SYNC_RELAY_URL');
    expect(html).toContain('IndexedDB');
    expect(html).toContain('SQLite');
    expect(html).toContain('Cloudflare Pages');
    expect(html).toContain('transient network metadata');
    expect(html).toContain('IP address');
    expect(html).toContain('user-agent');
    expect(html).toContain('privacy policy');
    expect(html).toContain('PPBoard never receives');
    expect(html).toContain('127.0.0.1');
    expect(html).toContain('opt in');
    expect(html).toContain('local relay');
    expect(html).toContain('while a dashboard tab is open');
    expect(html).toContain('Focus Synth soundscapes');
    expect(html).toContain('Web Audio API');
    expect(html).toContain('zero network requests');
    expect(html).toContain('preload=&quot;none&quot;');
    expect(html).toContain('Nightride FM');
    expect(html).toContain('Unless you turn on Sync, your events, blocks, habits, notes and ideas are never sent');
  });

  it('names the copyright, MIT license and open-source components with their licenses', () => {
    const html = renderOpen();
    expect(html).toContain('2026 PPBoard');
    expect(html).toContain('Released under the MIT License');
    expect(html).toContain('LICENSE</code>');
    for (const credit of [
      'React',
      '@ui-sdk/core',
      '@ui-sdk/react',
      'sql.js',
      'animejs',
      '@gsap/react',
      'GSAP',
      'Standard No-Charge License by Webflow',
      'static site use with no competing visual animation builder',
      '@w3c/webmcp-polyfill',
      'Apache-2.0',
      '@mcp-b/webmcp-local-relay',
      'MIT',
      'Vite',
    ]) {
      expect(html, credit).toContain(credit);
    }
  });

  it('aligns the legal credits for the on-device focus synth and Nightride FM streams', () => {
    const html = renderOpen();
    // Local procedural soundscapes: Web Audio, on-device, no files or network,
    // and no copyright restrictions.
    expect(html).toContain('Built-in Focus Soundscapes');
    expect(html).toContain('synthesized procedurally on-device');
    expect(html).toContain('Web Audio API');
    expect(html).toContain('no audio files');
    expect(html).toContain('zero external requests');
    expect(html).toContain('no copyright restrictions');

    // Nightride FM streams stay credited, opt-in and clearly copyrighted.
    expect(html).toContain('Nightride FM');
    expect(html).toContain('href="https://nightride.fm/"');
    expect(html).toContain('info@nightride.fm');
    expect(html).toContain('href="mailto:info@nightride.fm"');
    expect(html).toContain('rel="noopener noreferrer"');
    expect(html).toContain('target="_blank"');
    expect(html).toContain('preload=&quot;none&quot;');
    expect(html).toContain('switch to Nightride FM and press Play');
    expect(html).toContain('belong to their respective artists and platform operators');
    expect(html).toContain('non-commercial listening');
  });
});

describe('the legal stylesheet keeps to the locked system', () => {
  const css = stripComments(rawSources['./LegalDialog.css'] ?? '');

  it('declares no raw colour of its own', () => {
    expect(css).not.toMatch(/#[0-9a-f]{3,8}\b/i);
  });

  it('carries no literal CSS duration', () => {
    expect(css).not.toMatch(/(?:^|[^\w-])(?:\d+(?:\.\d+)?|\.\d+)(?:ms|s)\b/);
  });
});
