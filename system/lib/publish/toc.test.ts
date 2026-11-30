import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Script } from 'node:vm';
import { renderHtmlPage } from './html-page.ts';
import { MIN_SECTIONS, MIN_WORDS } from './toc.ts';

const filler = (n: number) => Array.from({ length: n }, (_, i) => `word${i}`).join(' ');

function page(opts: { sections?: number; words?: number; head?: string; extra?: string } = {}) {
  const sections = opts.sections ?? MIN_SECTIONS;
  const per = Math.ceil((opts.words ?? MIN_WORDS) / sections);
  const body = Array.from(
    { length: sections },
    (_, i) => `<h2>Section ${i + 1}: Sourdough &amp; rye</h2><p>${filler(per)}</p>`,
  ).join('\n');
  return `<!doctype html><html><head><title>Baking</title>${opts.head ?? ''}</head><body><main>${opts.extra ?? ''}${body}</main></body></html>`;
}

const render = (raw: string) => renderHtmlPage({ raw, rewriteHref: (h) => h });
const tocData = (html: string) => {
  const m = /<script data-robin-toc="">\(function\(\)\{\nvar E=(\[.*?\]),d=document/s.exec(html);
  return m ? (JSON.parse(m[1]) as Array<{ id: string; text: string; level: number }>) : null;
};

describe('contents sidebar on standalone pages', () => {
  it('adds one to a long page with many sections, assigning heading ids', async () => {
    const { html } = await render(page());
    const entries = tocData(html);
    assert.ok(entries, 'sidebar script present');
    assert.equal(entries.length, MIN_SECTIONS);
    assert.deepEqual(entries[0], {
      id: 'section-1-sourdough-rye',
      text: 'Section 1: Sourdough & rye',
      level: 2,
    });
    assert.match(html, /<h2 id="section-1-sourdough-rye" tabindex="-1">/);
  });

  it('skips short pages and pages with few sections', async () => {
    assert.equal(tocData((await render(page({ words: MIN_WORDS / 2 }))).html), null);
    assert.equal(tocData((await render(page({ sections: MIN_SECTIONS - 1 }))).html), null);
  });

  it('skips a page that already has its own contents nav', async () => {
    const nav = `<nav class="toc">${[1, 2, 3, 4].map((i) => `<a href="#s${i}">S${i}</a>`).join('')}</nav>`;
    assert.equal(tocData((await render(page({ extra: nav }))).html), null);
  });

  it('honours robin:toc on/off and drops the meta', async () => {
    const off = await render(page({ head: '<meta name="robin:toc" content="off">' }));
    assert.equal(tocData(off.html), null);
    assert.doesNotMatch(off.html, /robin:toc/);
    const on = await render(
      page({ sections: 2, words: 50, head: '<meta name="robin:toc" content="on">' }),
    );
    assert.equal(tocData(on.html)?.length, 2);
  });

  it('keeps author ids, de-duplicates generated ones, and escapes heading text', async () => {
    const extra =
      '<h2 id="intro">Intro</h2><p>x</p><h2>Section 1: Sourdough &amp; rye</h2><h2>&lt;/script&gt;&lt;b&gt;</h2>';
    const { html } = await render(page({ extra }));
    const entries = tocData(html);
    assert.ok(entries);
    assert.equal(entries[0].id, 'intro');
    const ids = entries.map((e) => e.id);
    assert.equal(new Set(ids).size, ids.length);
    assert.ok(ids.includes('section-1-sourdough-rye-2'));
    assert.ok(entries.some((e) => e.text === '</script><b>'));
    assert.equal(html.match(/<\/script>/g)?.length, 1, 'heading text cannot close the script');
  });

  it('lists h3s while short, ignores headings in nav/aside/details', async () => {
    const extra =
      '<h3>Starter</h3><aside><h2>Sidebar note</h2></aside><details><h2>Hidden</h2></details>';
    const entries = tocData((await render(page({ extra }))).html);
    assert.ok(entries);
    assert.ok(entries.some((e) => e.level === 3 && e.text === 'Starter'));
    assert.ok(!entries.some((e) => e.text === 'Sidebar note' || e.text === 'Hidden'));
  });

  it('leaves the storage decision to the page: none added, none taken away', async () => {
    assert.doesNotMatch((await render(page())).html, /robin:storage/);
    const store = '<script>try{localStorage.setItem("bake-x","1")}catch(e){}</script>';
    const { html } = await render(page({ extra: store }));
    assert.match(html, /<meta name="robin:storage" content="local">/);
    assert.ok(tocData(html));
  });

  it('drops h3s once the list would pass 30 entries', async () => {
    const extra = Array.from({ length: 30 }, (_, i) => `<h3>Step ${i}</h3>`).join('');
    const entries = tocData((await render(page({ extra }))).html);
    assert.ok(entries);
    assert.ok(entries.every((e) => e.level === 2));
  });

  it("robin:toc on adds one even beside the page's own contents nav", async () => {
    const nav = `<nav>${[1, 2, 3, 4].map((i) => `<a href="#s${i}">S${i}</a>`).join('')}</nav>`;
    const head = '<meta name="robin:toc" content="on">';
    assert.ok(tocData((await render(page({ extra: nav, head }))).html));
  });

  it("treats a named contents list as the page's own, but not a wrapper named contents", async () => {
    const list = `<ol class="page-contents">${[1, 2, 3, 4].map((i) => `<li><a href="#s${i}">S${i}</a></li>`).join('')}</ol>`;
    assert.equal(tocData((await render(page({ extra: list }))).html), null);
    const raw = page({
      extra: '<a href="#a">a</a><a href="#b">b</a><a href="#c">c</a><a href="#d">d</a>',
    })
      .replace('<main>', '<main><div class="contents">')
      .replace('</main>', '</div></main>');
    assert.ok(tocData((await render(raw)).html));
  });

  it("lists a section's own <header> heading, not the page header's", async () => {
    const raw = page()
      .replace('<main>', '<header><h2>Site banner</h2></header><main>')
      .replace(/<h2>(Section 1[^<]*)<\/h2>/, '<section><header><h2>$1</h2></header></section>');
    const entries = tocData((await render(raw)).html);
    assert.ok(entries);
    assert.ok(entries.some((e) => e.text.startsWith('Section 1')));
    assert.ok(!entries.some((e) => e.text === 'Site banner'));
  });
});

describe('contents sidebar entry text', () => {
  it('spaces element boundaries and drops links out, icons and buttons', async () => {
    const extra =
      '<h2><span class="n">01</span>Proofing <a href="https://example.com/map">Map ↗</a><svg><title>i</title></svg><button>Copy</button></h2>';
    const entries = tocData((await render(page({ extra }))).html);
    assert.equal(entries?.[0].text, '01 Proofing');
  });
});

describe('contents sidebar script', () => {
  it('is valid JavaScript after templating (escapes survive the TS template literal)', async () => {
    const { html } = await render(page());
    const code = /<script data-robin-toc="">([\s\S]*?)<\/script>/.exec(html)?.[1];
    assert.ok(code);
    assert.doesNotThrow(() => new Script(code));
    assert.match(code, /'\\u00d7'/, 'close glyph stays an escape');
  });

  it('lists a heading once when two share an author id', async () => {
    const extra = '<h2 id="dup">First</h2><h2 id="dup">Second</h2>';
    const entries = tocData((await render(page({ extra }))).html);
    assert.equal(entries?.filter((e) => e.id === 'dup').length, 1);
  });
});

describe('contents sidebar: pages that already have contents', () => {
  const six = [1, 2, 3, 4, 5, 6].map((i) => `<li><a href="#s${i}">S${i}</a></li>`).join('');

  it('a named block with its own title heading counts as the page contents', async () => {
    for (const block of [
      `<div class="toc"><h2>Contents</h2><ol>${six}</ol></div>`,
      `<aside id="contents"><h2>On this page</h2><ol>${six}</ol></aside>`,
    ]) {
      assert.equal(tocData((await render(page({ extra: block }))).html), null, block);
    }
  });

  it('an empty toc placeholder (filled by the page script) counts too', async () => {
    assert.equal(tocData((await render(page({ extra: '<nav id="toc"></nav>' }))).html), null);
    assert.equal(tocData((await render(page({ extra: '<div class="toc"></div>' }))).html), null);
  });

  it('publishing its own output adds no second sidebar', async () => {
    const once = (await render(page())).html;
    const twice = (await render(once)).html;
    assert.equal(twice.match(/data-robin-toc/g)?.length, 1);
  });
});

describe('contents sidebar entry text: linked headings', () => {
  it('a heading that is all link keeps its text', async () => {
    const raw = page().replace(
      '<h2>Section 1: Sourdough &amp; rye</h2>',
      '<h2><a href="https://example.com/rye">Rye bakery</a></h2>',
    );
    const entries = tocData((await render(raw)).html);
    assert.ok(entries?.some((e) => e.text === 'Rye bakery'));
  });
});
