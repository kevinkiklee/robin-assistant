/**
 * The contents sidebar's client script, run in a real browser: system Chrome through playwright-core
 * (no browser download — the same Chrome thumbs.ts captures with). Skips when Chrome can't launch: off
 * macOS, inside the auto-land sandbox, or with ROBIN_SKIP_BROWSER_TESTS=1.
 */
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';
import { type Browser, chromium, type Page } from 'playwright-core';
import { renderHtmlPage } from './html-page.ts';

const CHROME =
  process.env.ROBIN_CHROME_PATH ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

const words = Array.from({ length: 300 }, (_, i) => `knead${i}`).join(' ');
const sections = Array.from({ length: 6 }, (_, i) => `<h2>Bake ${i}</h2><p>${words}</p>`).join('');
const doc = (body: string, bodyStyle = 'margin:0') =>
  `<!doctype html><html><head><title>Bread</title></head><body style="${bodyStyle}">${body}</body></html>`;

const PAGES = {
  plain: doc(`<main style="max-width:640px;margin:40px auto">${sections}</main>`),
  fixedBar: doc(
    `<div style="position:fixed;top:0;left:0;right:0;height:64px;background:#222"></div><main style="max-width:640px;margin:80px auto">${sections}</main>`,
  ),
  darkWrapper: doc(
    `<div style="background:rgb(20, 24, 28);color:rgb(230, 230, 230);min-height:100vh"><main style="max-width:640px;margin:0 auto;padding:40px 0">${sections}</main></div>`,
  ),
  fixedLeft: doc(
    `<div style="position:fixed;top:0;left:0;bottom:0;width:300px;background:#ddd"></div><main style="max-width:640px;margin:40px auto">${sections}</main>`,
  ),
  innerScroll: doc(
    `<main style="height:100vh;overflow:auto"><div style="max-width:640px;margin:0 auto">${sections}</div></main>`,
    'margin:0;height:100vh;overflow:hidden',
  ),
};

let browser: Browser | null = null;
let dir = '';
const urls: Record<string, string> = {};
let skip: string | false = false;

before(async () => {
  if (process.env.ROBIN_SKIP_BROWSER_TESTS === '1') skip = 'ROBIN_SKIP_BROWSER_TESTS=1';
  else if (!existsSync(CHROME)) skip = `no Chrome at ${CHROME}`;
  if (skip) return;
  try {
    browser = await chromium.launch({ executablePath: CHROME, headless: true, timeout: 10_000 });
  } catch (err) {
    skip = `Chrome did not launch: ${(err as Error).message.split('\n')[0]}`;
    return;
  }
  dir = await mkdtemp(join(tmpdir(), 'robin-toc-'));
  for (const [name, raw] of Object.entries(PAGES)) {
    const { html } = await renderHtmlPage({ raw, rewriteHref: (h) => h });
    const file = join(dir, `${name}.html`);
    await writeFile(file, html);
    urls[name] = pathToFileURL(file).href;
  }
});

after(async () => {
  await browser?.close();
  if (dir) await rm(dir, { recursive: true, force: true });
});

async function open(name: keyof typeof PAGES, width: number): Promise<Page> {
  assert.ok(browser);
  const page = await browser.newPage({ viewport: { width, height: 800 } });
  await page.goto(urls[name], { waitUntil: 'load' });
  return page;
}

interface TocState {
  sideShown: boolean;
  fabShown: boolean;
  sideTop: string;
  active: string | null;
  dialogOpen: boolean;
}

// In-page code goes in as strings: the repo's tsconfig has no DOM lib, and adding one would retype
// fetch/RequestInit for the whole program.
const STATE = `(() => {
  const root = document.querySelector('robin-toc')?.shadowRoot;
  if (!root) return null;
  const side = root.querySelector('.side');
  const fab = root.querySelector('.fab');
  const shown = (el) => !!el && !el.hidden && getComputedStyle(el).visibility === 'visible';
  return {
    sideShown: shown(side),
    fabShown: shown(fab),
    sideTop: side ? getComputedStyle(side).top : '',
    active: root.querySelector('.side a[aria-current="true"]')?.textContent ?? null,
    dialogOpen: !!root.querySelector('dialog')?.open,
  };
})()`;
const toc = (page: Page) => page.evaluate<TocState | null>(STATE);
const scrollTo = (page: Page, id: string) =>
  page.evaluate(`document.getElementById(${JSON.stringify(id)})?.scrollIntoView()`);

/** Waits out the rAF-throttled scroll handler. */
const settle = (page: Page) => page.waitForTimeout(250);

describe('contents sidebar in a browser', () => {
  it('wide screen: sidebar in the margin; a jump scroll updates the active section', async (t) => {
    if (skip) return t.skip(skip);
    const page = await open('plain', 1440);
    await scrollTo(page, 'bake-4');
    await settle(page);
    const s = await toc(page);
    assert.equal(s?.sideShown, true);
    assert.equal(s?.fabShown, false);
    assert.equal(s?.active, 'Bake 4');
    await page.close();
  });

  it('phone: the button opens a dialog; a link closes it and moves focus to the section', async (t) => {
    if (skip) return t.skip(skip);
    const page = await open('plain', 390);
    await scrollTo(page, 'bake-1');
    await settle(page);
    assert.equal((await toc(page))?.fabShown, true);
    await page.locator('robin-toc').locator('.fab').click();
    assert.equal((await toc(page))?.dialogOpen, true);
    assert.equal(
      await page.evaluate<string | undefined>(
        "document.querySelector('robin-toc')?.shadowRoot?.activeElement?.className",
      ),
      'x',
      'focus starts on the close button',
    );
    await page.locator('robin-toc').locator('dialog a').nth(3).click();
    await settle(page);
    const after = await page.evaluate<{ hash: string; focus: string }>(
      '({ hash: location.hash, focus: document.activeElement?.id })',
    );
    assert.equal((await toc(page))?.dialogOpen, false);
    assert.deepEqual(after, { hash: '#bake-3', focus: 'bake-3' });
    await page.close();
  });

  it('fixed top bar: the sidebar starts below it and jumps land below it', async (t) => {
    if (skip) return t.skip(skip);
    const page = await open('fixedBar', 1440);
    await scrollTo(page, 'bake-1');
    await settle(page);
    assert.equal((await toc(page))?.sideTop, '64px');
    await page.locator('robin-toc').locator('.side a').nth(3).click();
    await settle(page);
    const top = await page.evaluate<number>(
      "document.getElementById('bake-3')?.getBoundingClientRect().top ?? 0",
    );
    assert.ok(top >= 64, `heading at ${top}px is under the 64px bar`);
    await page.close();
  });

  it('a sealed page keeps its #ak= key when a contents link is used', async (t) => {
    if (skip) return t.skip(skip);
    assert.ok(browser);
    const page = await browser.newPage({ viewport: { width: 1440, height: 800 } });
    await page.goto(`${urls.plain}#ak=test-key`, { waitUntil: 'load' });
    await scrollTo(page, 'bake-1');
    await settle(page);
    await page.locator('robin-toc').locator('.side a').nth(4).click();
    await page.waitForTimeout(800);
    const got = await page.evaluate<{ hash: string; top: number }>(
      "({ hash: location.hash, top: Math.round(document.getElementById('bake-4').getBoundingClientRect().top) })",
    );
    assert.equal(got.hash, '#ak=test-key');
    assert.ok(Math.abs(got.top) < 40, `bake-4 scrolled into view (top ${got.top})`);
    await page.close();
  });

  it('takes its colours from the wrapper that paints the page, not a white default', async (t) => {
    if (skip) return t.skip(skip);
    const page = await open('darkWrapper', 1440);
    const bg = await page.evaluate<string>(
      "document.querySelector('robin-toc').style.getPropertyValue('--rt-bg')",
    );
    assert.equal(bg, 'rgb(20, 24, 28)');
    await page.close();
  });

  it("falls back to the button rather than covering the page's own fixed left column", async (t) => {
    if (skip) return t.skip(skip);
    const page = await open('fixedLeft', 1600);
    await scrollTo(page, 'bake-1');
    await settle(page);
    const s = await toc(page);
    assert.equal(s?.sideShown, false);
    assert.equal(s?.fabShown, true);
    await page.close();
  });

  it('a page that scrolls an inner element still updates the active section', async (t) => {
    if (skip) return t.skip(skip);
    const page = await open('innerScroll', 1440);
    await page.evaluate(
      "document.querySelector('main').scrollTo(0, document.getElementById('bake-4').offsetTop)",
    );
    await settle(page);
    assert.equal((await toc(page))?.active, 'Bake 4');
    await page.close();
  });
});
