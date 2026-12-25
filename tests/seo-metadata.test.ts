import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const CANONICAL_ORIGIN = 'https://ppboard.pages.dev';
const OG_IMAGE_URL = `${CANONICAL_ORIGIN}/og-card.png`;
const OG_IMAGE_WIDTH = 1200;
const OG_IMAGE_HEIGHT = 630;

interface ShellSpec {
  readonly file: string;
  readonly canonical: string;
  readonly title: string;
  readonly noindex: boolean;
}

const SHELLS: readonly ShellSpec[] = [
  {
    file: 'index.html',
    canonical: `${CANONICAL_ORIGIN}/`,
    title: 'PPBoard — Your quiet desk',
    noindex: false,
  },
  {
    file: 'dashboard.html',
    canonical: `${CANONICAL_ORIGIN}/dashboard`,
    title: 'Dashboard — PPBoard',
    noindex: false,
  },
  {
    file: 'manual.html',
    canonical: `${CANONICAL_ORIGIN}/manual`,
    title: 'Interactive Manual — PPBoard',
    noindex: false,
  },
  {
    file: 'sync.html',
    canonical: `${CANONICAL_ORIGIN}/sync`,
    title: 'Sync & Encrypted Backup — PPBoard',
    noindex: true,
  },
];

function decodeHtmlEntities(value: string): string {
  return value
    .replaceAll('&amp;', '&')
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"')
    .replaceAll('&#39;', "'");
}

function readShell(file: string): string {
  return readFileSync(fileURLToPath(new URL(`../${file}`, import.meta.url)), 'utf8');
}

function extractHead(html: string): string {
  const match = /<head\b[^>]*>([\s\S]*?)<\/head>/i.exec(html);
  expect(match, 'expected a <head> element').not.toBeNull();
  return match?.[1] ?? '';
}

function parseAttributes(tag: string): Map<string, string> {
  const attrs = new Map<string, string>();
  const pattern = /([a-zA-Z_:][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  for (const match of tag.matchAll(pattern)) {
    const key = match[1]?.toLowerCase();
    const raw = match[2] ?? match[3] ?? '';
    if (key) attrs.set(key, decodeHtmlEntities(raw));
  }
  return attrs;
}

function getTitle(head: string): string | null {
  const match = /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(head);
  return match?.[1] !== undefined ? decodeHtmlEntities(match[1].trim()) : null;
}

function getMetaContents(head: string, attrName: 'name' | 'property', key: string): string[] {
  const values: string[] = [];
  for (const match of head.matchAll(/<meta\b[^>]*>/gi)) {
    const attrs = parseAttributes(match[0]);
    if (attrs.get(attrName)?.toLowerCase() === key.toLowerCase()) {
      const content = attrs.get('content');
      if (content !== undefined) values.push(content);
    }
  }
  return values;
}

function getCanonicalHrefs(head: string): string[] {
  const hrefs: string[] = [];
  for (const match of head.matchAll(/<link\b[^>]*>/gi)) {
    const attrs = parseAttributes(match[0]);
    const relTokens = (attrs.get('rel') ?? '').toLowerCase().split(/\s+/);
    if (relTokens.includes('canonical')) {
      const href = attrs.get('href');
      if (href !== undefined) hrefs.push(href);
    }
  }
  return hrefs;
}

function getJsonLdBlocks(head: string): string[] {
  const blocks: string[] = [];
  for (const match of head.matchAll(
    /<script\b([^>]*)>([\s\S]*?)<\/script>/gi,
  )) {
    const attrs = parseAttributes(match[1] ?? '');
    if (attrs.get('type')?.toLowerCase() === 'application/ld+json') {
      blocks.push((match[2] ?? '').trim());
    }
  }
  return blocks;
}

describe('HTML shell SEO & social metadata', () => {
  it('defines unique, concise titles and descriptions on every shell', () => {
    const titles = new Set<string>();
    const descriptions = new Set<string>();

    for (const shell of SHELLS) {
      const head = extractHead(readShell(shell.file));
      const title = getTitle(head);
      expect(title, `${shell.file} title`).toBe(shell.title);
      titles.add(title ?? '');

      const descList = getMetaContents(head, 'name', 'description');
      expect(descList, `${shell.file} meta[name=description]`).toHaveLength(1);
      const description = (descList[0] ?? '').trim();
      expect(
        description.length,
        `${shell.file} description length (${description.length})`,
      ).toBeGreaterThanOrEqual(120);
      expect(
        description.length,
        `${shell.file} description length (${description.length})`,
      ).toBeLessThanOrEqual(165);
      descriptions.add(description);
    }

    expect(titles.size).toBe(SHELLS.length);
    expect(descriptions.size).toBe(SHELLS.length);
  });

  it('declares canonical URLs on https://ppboard.pages.dev and noindex only on /sync', () => {
    for (const shell of SHELLS) {
      const head = extractHead(readShell(shell.file));
      expect(getCanonicalHrefs(head), `${shell.file} canonical`).toEqual([shell.canonical]);

      const robots = getMetaContents(head, 'name', 'robots');
      if (shell.noindex) {
        expect(robots, `${shell.file} robots`).toEqual(['noindex, follow']);
      } else {
        expect(robots, `${shell.file} robots`).toEqual([]);
      }
    }
  });

  it('includes complete Open Graph and Twitter Card metadata pointing to og-card.png', () => {
    for (const shell of SHELLS) {
      const head = extractHead(readShell(shell.file));
      const title = getTitle(head);
      const description = getMetaContents(head, 'name', 'description')[0];

      expect(getMetaContents(head, 'property', 'og:type'), `${shell.file} og:type`).toEqual([
        'website',
      ]);
      expect(
        getMetaContents(head, 'property', 'og:site_name'),
        `${shell.file} og:site_name`,
      ).toEqual(['PPBoard']);
      expect(getMetaContents(head, 'property', 'og:title'), `${shell.file} og:title`).toEqual([
        title,
      ]);
      expect(
        getMetaContents(head, 'property', 'og:description'),
        `${shell.file} og:description`,
      ).toEqual([description]);
      expect(getMetaContents(head, 'property', 'og:url'), `${shell.file} og:url`).toEqual([
        shell.canonical,
      ]);
      expect(getMetaContents(head, 'property', 'og:image'), `${shell.file} og:image`).toEqual([
        OG_IMAGE_URL,
      ]);
      expect(
        getMetaContents(head, 'property', 'og:image:width'),
        `${shell.file} og:image:width`,
      ).toEqual([String(OG_IMAGE_WIDTH)]);
      expect(
        getMetaContents(head, 'property', 'og:image:height'),
        `${shell.file} og:image:height`,
      ).toEqual([String(OG_IMAGE_HEIGHT)]);
      const ogAlt = getMetaContents(head, 'property', 'og:image:alt');
      expect(ogAlt, `${shell.file} og:image:alt`).toHaveLength(1);
      expect((ogAlt[0] ?? '').trim().length).toBeGreaterThan(15);

      expect(
        getMetaContents(head, 'name', 'twitter:card'),
        `${shell.file} twitter:card`,
      ).toEqual(['summary_large_image']);
      expect(
        getMetaContents(head, 'name', 'twitter:title'),
        `${shell.file} twitter:title`,
      ).toEqual([title]);
      expect(
        getMetaContents(head, 'name', 'twitter:description'),
        `${shell.file} twitter:description`,
      ).toEqual([description]);
      expect(
        getMetaContents(head, 'name', 'twitter:image'),
        `${shell.file} twitter:image`,
      ).toEqual([OG_IMAGE_URL]);
      expect(
        getMetaContents(head, 'name', 'twitter:image:alt'),
        `${shell.file} twitter:image:alt`,
      ).toEqual(ogAlt);
    }
  });

  it('embeds valid SoftwareApplication JSON-LD on index.html with no external product hosts', () => {
    const head = extractHead(readShell('index.html'));
    const blocks = getJsonLdBlocks(head);
    expect(blocks).toHaveLength(1);

    const data = JSON.parse(blocks[0] ?? '') as Record<string, unknown>;
    expect(data['@context']).toBe('https://schema.org');
    expect(data['@type']).toBe('SoftwareApplication');
    expect(data.name).toBe('PPBoard');
    expect(data.url).toBe(`${CANONICAL_ORIGIN}/`);
    expect(data.image).toBe(OG_IMAGE_URL);
    expect(data.applicationCategory).toBe('ProductivityApplication');
    expect(data.operatingSystem).toBe('Web');

    const offers = data.offers as Record<string, unknown> | undefined;
    expect(offers?.['@type']).toBe('Offer');
    expect(offers?.price).toBe('0');

    expect(Array.isArray(data.featureList)).toBe(true);
    const features = data.featureList as unknown[];
    expect(features.length).toBeGreaterThanOrEqual(6);
    for (const feature of features) {
      expect(typeof feature).toBe('string');
      expect((feature as string).trim().length).toBeGreaterThan(5);
    }

    // Only schema.org (JSON-LD context) and the canonical origin may appear as URLs.
    const urls = [...(blocks[0] ?? '').matchAll(/https?:\/\/[^\s"'\\]+/g)].map((m) => m[0]);
    expect(urls.length).toBeGreaterThanOrEqual(3);
    for (const url of urls) {
      const origin = new URL(url).origin;
      expect(
        origin === CANONICAL_ORIGIN || origin === 'https://schema.org',
        `unexpected URL in JSON-LD: ${url}`,
      ).toBe(true);
    }
  });

  it('ships a valid 1200x630 PNG at public/og-card.png', () => {
    const cardPath = fileURLToPath(new URL('../public/og-card.png', import.meta.url));
    expect(existsSync(cardPath), 'public/og-card.png must exist').toBe(true);

    const bytes = readFileSync(cardPath);
    // PNG signature: 89 50 4E 47 0D 0A 1A 0A
    expect(bytes.length).toBeGreaterThan(1024);
    expect([...bytes.subarray(0, 8)]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    // First chunk must be IHDR with exact width & height (big-endian uint32).
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    expect(new TextDecoder().decode(bytes.subarray(12, 16))).toBe('IHDR');
    expect(view.getUint32(16, false)).toBe(OG_IMAGE_WIDTH);
    expect(view.getUint32(20, false)).toBe(OG_IMAGE_HEIGHT);
  });

  it('does not preload og-card.png during normal page loads', () => {
    for (const shell of SHELLS) {
      const html = readShell(shell.file);
      expect(html, `${shell.file} should not render og-card.png in DOM`).not.toMatch(
        /<(?:img|link\b[^>]*rel\s*=\s*["']preload["'])[^>]*og-card\.png/i,
      );
    }
  });
});
