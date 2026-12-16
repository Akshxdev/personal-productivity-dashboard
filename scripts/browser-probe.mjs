#!/usr/bin/env node
/**
 * A compact browser probe for UI checks: open a URL, optionally wait for a
 * selector, capture console errors, page errors and layout metrics, and
 * optionally write a screenshot. Prints one JSON object.
 *
 * Usage: node scripts/browser-probe.mjs [--url <url>] [--viewport WxH]
 *   [--wait-for <selector>] [--screenshot <path>] [--fail-on-error]
 */
import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { chromium } from '@playwright/test';

function parseArgs(argv) {
  const options = {
    url: 'http://localhost:5173/',
    viewport: { width: 1440, height: 900 },
    waitFor: null,
    screenshot: null,
    failOnError: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--fail-on-error') {
      options.failOnError = true;
    } else if (arg === '--url') {
      options.url = argv[++index];
    } else if (arg === '--viewport') {
      const match = /^(\d+)x(\d+)$/i.exec(argv[++index] ?? '');
      if (!match) throw new Error('--viewport expects WIDTHxHEIGHT, for example 1440x900');
      options.viewport = { width: Number(match[1]), height: Number(match[2]) };
    } else if (arg === '--wait-for') {
      options.waitFor = argv[++index];
    } else if (arg === '--screenshot') {
      options.screenshot = argv[++index];
    } else if (arg === '--help' || arg === '-h') {
      options.help = true;
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  return options;
}

let options;
try {
  options = parseArgs(process.argv.slice(2));
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(2);
}

if (options.help) {
  console.log(
    'node scripts/browser-probe.mjs [--url <url>] [--viewport WxH] [--wait-for <selector>] [--screenshot <path>] [--fail-on-error]',
  );
  process.exit(0);
}

const consoleErrors = [];
const pageErrors = [];
let browser;
try {
  browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ viewport: options.viewport });
  const page = await context.newPage();
  page.on('console', (message) => {
    if (message.type() === 'error') consoleErrors.push(message.text());
  });
  page.on('pageerror', (error) => {
    pageErrors.push(error.stack ?? error.message);
  });
  await page.goto(options.url, { waitUntil: 'load' });
  if (options.waitFor) await page.locator(options.waitFor).first().waitFor({ state: 'visible' });

  const metrics = await page.evaluate(() => {
    const doc = document.documentElement;
    const body = document.body;
    const bodyRect = body.getBoundingClientRect();
    return {
      title: document.title,
      document: {
        clientWidth: doc.clientWidth,
        scrollWidth: doc.scrollWidth,
        clientHeight: doc.clientHeight,
        scrollHeight: doc.scrollHeight,
        horizontalOverflow: Math.max(0, doc.scrollWidth - doc.clientWidth),
        verticalOverflow: Math.max(0, doc.scrollHeight - doc.clientHeight),
      },
      body: {
        x: Math.round(bodyRect.x * 100) / 100,
        y: Math.round(bodyRect.y * 100) / 100,
        width: Math.round(bodyRect.width * 100) / 100,
        height: Math.round(bodyRect.height * 100) / 100,
      },
    };
  });

  if (options.screenshot) {
    const path = resolve(options.screenshot);
    mkdirSync(dirname(path), { recursive: true });
    await page.screenshot({ path, fullPage: false });
  }

  console.log(
    JSON.stringify(
      {
        url: options.url,
        viewport: options.viewport,
        consoleErrors,
        pageErrors,
        metrics,
        screenshot: options.screenshot ? resolve(options.screenshot) : null,
      },
      null,
      2,
    ),
  );

  if (options.failOnError && (consoleErrors.length > 0 || pageErrors.length > 0)) {
    process.exitCode = 1;
  }
} catch (error) {
  console.error(`[browser-probe] ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
} finally {
  await browser?.close().catch(() => undefined);
}
