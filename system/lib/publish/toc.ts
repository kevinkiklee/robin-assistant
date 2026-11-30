/**
 * Contents sidebar for long standalone HTML pages. Markdown pages already get one from the template
 * (`toc.js` in the serving app); a designed HTML page publishes as itself, so publish adds its own:
 * one inline script, appended to <body>, that builds the sidebar in a shadow root so the page's CSS
 * can't restyle it (and it can't restyle the page).
 *
 *   - auto: added when the page has ≥ MIN_SECTIONS <h2> sections and ≥ MIN_WORDS words of text,
 *     unless it already carries its own contents (≥ OWN_TOC_LINKS in-page links in one <nav>, or in
 *     an element whose class/id names it: toc, contents).
 *   - <meta name="robin:toc" content="on|off"> forces it (on still needs two headings). The caller
 *     reads it and passes it in, since publish drops every robin:* directive.
 *
 * Wide viewport with room in the left margin → fixed sidebar beside the content. Otherwise → a
 * "Contents" button that opens a modal dialog. Headings get an id (when missing) and tabindex=-1 so
 * a jump moves keyboard focus with it.
 */

interface Node {
  type: string;
  value?: string;
  children?: Node[];
}
interface Element extends Node {
  type: 'element';
  tagName: string;
  properties: Record<string, unknown>;
  children: Node[];
}

export const MIN_SECTIONS = 5;
export const MIN_WORDS = 1200;
/** h3s are listed too while the whole list stays this short. */
export const MAX_ENTRIES_WITH_H3 = 30;
const OWN_TOC_LINKS = 4;
const MAX_TEXT = 80;

export interface TocEntry {
  id: string;
  text: string;
  level: 2 | 3;
}

/** Text of these never counts as page words, and headings inside them never become entries. */
const SKIP_TEXT = new Set(['script', 'style', 'noscript', 'template', 'svg']);
const SKIP_HEADINGS = new Set([...SKIP_TEXT, 'nav', 'footer', 'aside', 'dialog', 'details']);
/** A <header> is page chrome unless it heads a section or article (<section><header><h2>). */
const SECTIONING = new Set(['section', 'article']);
/** Class or id naming a contents block the author built: .toc, #contents, .table-of-contents … */
const OWN_TOC_NAME = /(^|[-_])(toc|contents)($|[-_])/i;

function isEl(n: Node): n is Element {
  return n.type === 'element';
}

function textOf(n: Node): string {
  if (n.type === 'text') return n.value ?? '';
  if (isEl(n) && SKIP_TEXT.has(n.tagName)) return '';
  return (n.children ?? []).map(textOf).join('');
}

/** Inside a heading: links out, controls and icons aren't part of its title. */
function headingNoise(el: Element): boolean {
  const p = el.properties ?? {};
  if (['button', 'svg', 'img', 'sup'].includes(el.tagName)) return true;
  if (String(p.ariaHidden) === 'true' || p.hidden != null) return true;
  return el.tagName === 'a' && /^(https?:)?\/\//i.test(String(p.href ?? ''));
}

/** Heading title: element boundaries count as spaces ("<span>01</span>Intro" → "01 Intro"). */
function headingText(n: Node): string {
  if (n.type === 'text') return n.value ?? '';
  if (isEl(n) && (SKIP_TEXT.has(n.tagName) || headingNoise(n))) return '';
  return ` ${(n.children ?? []).map(headingText).join('')} `;
}

function classes(el: Element): string[] {
  return ([] as unknown[]).concat(el.properties?.className ?? []).map(String);
}

function slugify(text: string): string {
  return (
    text
      .toLowerCase()
      .normalize('NFKD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 48)
      .replace(/-+$/, '') || 'section'
  );
}

interface Scan {
  body: Element | null;
  headings: Element[];
  ids: Set<string>;
  words: number;
  ownToc: boolean;
  /** Already carries this sidebar (publish ran on its own output). */
  hasSidebar: boolean;
  mode: 'auto' | 'on' | 'off';
}

function parseMode(author: string | null | undefined): Scan['mode'] {
  const v = author?.trim().toLowerCase();
  return v === 'on' || v === 'off' ? v : 'auto';
}

function scan(root: Node, author: string | null | undefined): Scan {
  const s: Scan = {
    body: null,
    headings: [],
    ids: new Set(),
    words: 0,
    ownToc: false,
    hasSidebar: false,
    mode: parseMode(author),
  };
  const visit = (n: Node, skipHeadings: boolean, inSection: boolean) => {
    if (!isEl(n)) return;
    const p = n.properties ?? {};
    if (typeof p.id === 'string') s.ids.add(p.id);
    if (n.tagName === 'body') s.body = n;
    if (n.tagName === 'script' && p.dataRobinToc != null) s.hasSidebar = true;
    let ownBlock = false;
    const named = [...classes(n), typeof p.id === 'string' ? p.id : ''].some((c) =>
      OWN_TOC_NAME.test(c),
    );
    if (n.tagName === 'nav' || named) {
      let links = 0;
      let sections = 0;
      const count = (c: Node) => {
        if (isEl(c) && c.tagName === 'a' && /^#./.test(String(c.properties?.href ?? ''))) links++;
        if (isEl(c) && c.tagName === 'h2') sections++;
        for (const k of c.children ?? []) count(k);
      };
      count(n);
      // A contents block has at most its own title heading; a named wrapper around the sections
      // themselves (<div class="contents"><h2>…<h2>…) isn't a list of them.
      if (links >= OWN_TOC_LINKS && (n.tagName === 'nav' || sections <= 1)) ownBlock = true;
      // An empty <nav id="toc"></nav> is a placeholder the page's own script fills.
      if (named && links === 0 && !textOf(n).trim()) ownBlock = true;
      if (ownBlock) s.ownToc = true;
    }
    if (!skipHeadings && (n.tagName === 'h2' || n.tagName === 'h3') && p.hidden == null) {
      s.headings.push(n);
    }
    const skip =
      skipHeadings ||
      ownBlock ||
      SKIP_HEADINGS.has(n.tagName) ||
      (n.tagName === 'header' && !inSection) ||
      p.hidden != null;
    const sect = inSection || SECTIONING.has(n.tagName);
    for (const c of n.children ?? []) visit(c, skip, sect);
  };
  for (const c of root.children ?? []) visit(c, false, false);
  if (s.body) s.words = textOf(s.body).split(/\s+/).filter(Boolean).length;
  return s;
}

/**
 * Entries for the page, or null when it gets no sidebar. Assigns missing heading ids in place.
 * `author` is the page's robin:toc meta content (read by the caller: publish drops robin:* metas).
 */
export function planToc(
  root: Node,
  author?: string | null,
): { entries: TocEntry[]; body: Element } | null {
  const s = scan(root, author);
  if (!s.body || s.mode === 'off' || s.hasSidebar) return null;
  const hasWord = (t: string) => /[\p{L}\p{N}]/u.test(t);
  const clean = (t: string) => t.replace(/\s+/g, ' ').trim();
  const titled = s.headings
    .map((el) => {
      const text = clean(headingText(el));
      // A heading that is all link (<h2><a href="https://…">Place</a></h2>) keeps its link text.
      return { el, text: hasWord(text) ? text : clean(textOf(el)) };
    })
    .filter((h) => hasWord(h.text));
  const h2s = titled.filter((h) => h.el.tagName === 'h2');
  if (s.mode === 'auto') {
    if (s.ownToc || h2s.length < MIN_SECTIONS || s.words < MIN_WORDS) return null;
  }
  const picked = titled.length <= MAX_ENTRIES_WITH_H3 ? titled : h2s;
  if (picked.length < 2) return null;

  const seen = new Set<string>();
  const entries = picked.flatMap(({ el, text }) => {
    let id = typeof el.properties.id === 'string' && el.properties.id ? el.properties.id : '';
    if (!id) {
      const base = slugify(text);
      id = base;
      for (let i = 2; s.ids.has(id); i++) id = `${base}-${i}`;
      s.ids.add(id);
      el.properties.id = id;
    }
    if (seen.has(id)) return [];
    seen.add(id);
    if (el.properties.tabIndex == null) el.properties.tabIndex = -1;
    const short = text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT - 1).trimEnd()}…` : text;
    return [{ id, text: short, level: el.tagName === 'h2' ? 2 : 3 } as TocEntry];
  });
  if (entries.length < 2) return null;
  return { entries, body: s.body };
}

/**
 * Adds the contents sidebar to a parsed standalone page when it qualifies. Returns the number of
 * entries listed (0 = not added).
 */
export function addTocSidebar(root: Node, author?: string | null): number {
  const plan = planToc(root, author);
  if (!plan) return 0;
  // JSON inside <script>: escape `<` so a heading can't close the element.
  const data = JSON.stringify(plan.entries).replace(/</g, '\\u003c');
  plan.body.children.push({
    type: 'element',
    tagName: 'script',
    properties: { dataRobinToc: '' },
    children: [{ type: 'text', value: TOC_SCRIPT.replace('__ENTRIES__', () => data) }],
  } as Element);
  return plan.entries.length;
}

const TOC_CSS = `
*{box-sizing:border-box}
[hidden]{display:none!important}
.side,.fab,dialog{font:14px/1.45 var(--rt-font,system-ui,sans-serif);color:var(--rt-fg)}
.side{position:fixed;top:var(--rt-top,0px);left:var(--rt-left,16px);width:200px;max-height:calc(100vh - var(--rt-top,0px));overflow:auto;overscroll-behavior:contain;scrollbar-width:thin;padding:32px 4px 32px 0;z-index:40;opacity:0;visibility:hidden;transition:opacity .2s,visibility .2s}
.side.on,.fab.on{opacity:1;visibility:visible}
.h{margin:0 0 8px 14px;font-size:11.5px;font-weight:600;letter-spacing:.07em;text-transform:uppercase;color:var(--rt-mu)}
ol{list-style:none;margin:0;padding:0}
a{display:block;padding:5px 10px 5px 12px;border-left:2px solid var(--rt-ru);color:var(--rt-mu);text-decoration:none;overflow-wrap:anywhere}
.l3 a{padding-left:24px;font-size:.93em}
a:hover{color:var(--rt-fg)}
a:focus-visible,button:focus-visible{outline:2px solid var(--rt-ac);outline-offset:2px}
a[aria-current=true]{color:var(--rt-fg);font-weight:600;border-left-color:var(--rt-ac)}
.fab{position:fixed;right:max(16px,env(safe-area-inset-right));bottom:max(16px,env(safe-area-inset-bottom));z-index:40;min-height:44px;padding:0 16px;display:inline-flex;align-items:center;gap:8px;border:1px solid var(--rt-ru);border-radius:22px;background:var(--rt-bg);font-weight:600;box-shadow:0 2px 12px rgb(0 0 0/.18);cursor:pointer;opacity:0;visibility:hidden;transition:opacity .2s,visibility .2s}
.fab.left{right:auto;left:max(16px,env(safe-area-inset-left))}
.fab svg{flex:none}
dialog{padding:0;border:0;margin:auto 0 0;width:100%;max-width:100%;max-height:75svh;overflow:auto;overscroll-behavior:contain;background:var(--rt-bg);border-radius:16px 16px 0 0;font-size:15px}
dialog::backdrop{background:rgb(0 0 0/.45)}
dialog a{padding:9px 12px 9px 14px}
dialog .l3 a{padding-left:28px}
.top{position:sticky;top:0;display:flex;align-items:center;justify-content:space-between;padding:6px 6px 6px 0;background:var(--rt-bg)}
.top .h{margin:0 0 0 16px}
.x{min-width:44px;min-height:44px;border:0;border-radius:10px;background:none;color:var(--rt-fg);font:inherit;font-size:24px;line-height:1;cursor:pointer}
.sheet{padding:0 10px max(16px,env(safe-area-inset-bottom))}
@media (min-width:640px){dialog{margin:auto;max-width:420px;max-height:80svh;border-radius:14px}}
@media (prefers-reduced-motion:no-preference){
dialog[open]{transition:translate .22s ease-out,opacity .22s ease-out}
@starting-style{dialog[open]{translate:0 24px;opacity:0}}
}
@media print{.side,.fab{display:none!important}}
`;

/**
 * The client half. Plain ES2017, no storage, no network. `__ENTRIES__` is replaced with the
 * JSON entry list.
 */
const TOC_SCRIPT = `(function(){
var E=__ENTRIES__,d=document,W=200,GAP=24;
function init(){
var items=[];
for(var i=0;i<E.length;i++){var el=d.getElementById(E[i].id);if(el&&el.getClientRects().length)items.push({e:E[i],el:el});}
if(items.length<2||!d.body||!d.body.attachShadow||d.querySelector('robin-toc'))return;
var host=d.createElement('robin-toc');
host.setAttribute('style','all:initial !important');
var root=host.attachShadow({mode:'open'});
var css=d.createElement('style');css.textContent=${JSON.stringify(TOC_CSS)};root.appendChild(css);
var links=[];
function list(){var ol=d.createElement('ol');items.forEach(function(it,k){var li=d.createElement('li');li.className='l'+it.e.level;var a=d.createElement('a');a.href='#'+it.e.id;a.textContent=it.e.text;a.setAttribute('data-k',k);li.appendChild(a);ol.appendChild(li);links.push(a);});return ol;}
function label(){var p=d.createElement('p');p.className='h';p.textContent='On this page';return p;}
var side=d.createElement('nav');side.className='side';side.setAttribute('aria-label','On this page');side.appendChild(label());var sideList=list();side.appendChild(sideList);
var fab=d.createElement('button');fab.type='button';fab.className='fab';fab.setAttribute('aria-haspopup','dialog');fab.setAttribute('aria-expanded','false');
fab.innerHTML='<svg width="18" height="18" viewBox="0 0 20 20" fill="none" aria-hidden="true"><path d="M3 5h14M3 10h14M3 15h9" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/></svg><span>Contents</span>';
var dlg=d.createElement('dialog');dlg.setAttribute('aria-label','On this page');
var top=d.createElement('div');top.className='top';top.appendChild(label());
var x=d.createElement('button');x.type='button';x.className='x';x.setAttribute('aria-label','Close');x.setAttribute('autofocus','');x.textContent='\\u00d7';top.appendChild(x);
var sheet=d.createElement('div');sheet.className='sheet';sheet.appendChild(top);
var dnav=d.createElement('nav');dnav.setAttribute('aria-label','On this page');dnav.appendChild(list());sheet.appendChild(dnav);dlg.appendChild(sheet);
root.appendChild(side);root.appendChild(fab);root.appendChild(dlg);
d.body.appendChild(host);
fab.addEventListener('click',function(){dlg.showModal();fab.setAttribute('aria-expanded','true');});
x.addEventListener('click',function(){dlg.close();});
dlg.addEventListener('click',function(ev){if(ev.target===dlg)dlg.close();});
dlg.addEventListener('close',function(){fab.setAttribute('aria-expanded','false');});
root.addEventListener('click',function(ev){
var a=ev.target&&ev.target.closest?ev.target.closest('a[data-k]'):null;if(!a)return;
if(dlg.open)dlg.close();
if(/[#&]ak=/.test(location.hash)){ev.preventDefault();var t=items[+a.getAttribute('data-k')].el;
t.scrollIntoView({behavior:matchMedia('(prefers-reduced-motion: reduce)').matches?'auto':'smooth'});t.focus({preventScroll:true});}
});
function solid(c){if(!c||c==='transparent')return false;var m=/\\/\\s*([\\d.]+)(%?)\\s*\\)$/.exec(c)||/^rgba\\([^,]+,[^,]+,[^,]+,\\s*([\\d.]+)(%?)\\)$/.exec(c);return !m||parseFloat(m[1])>0;}
function theme(){
var bs=getComputedStyle(d.body);
var bg='Canvas';for(var n=items[0].el;n&&n.nodeType===1;n=n.parentElement){var c=getComputedStyle(n).backgroundColor;if(solid(c)){bg=c;break;}}
var fg=bs.color||'CanvasText';var a=d.querySelector('main a[href],article a[href],p a[href]');var ac=a?getComputedStyle(a).color:fg;if(ac===fg)ac='color-mix(in srgb,'+fg+' 80%,'+bg+')';
var s=host.style;s.setProperty('--rt-bg',bg);s.setProperty('--rt-fg',fg);s.setProperty('--rt-ac',ac);
s.setProperty('--rt-mu','color-mix(in srgb,'+fg+' 64%,'+bg+')');s.setProperty('--rt-ru','color-mix(in srgb,'+fg+' 16%,'+bg+')');
s.setProperty('--rt-font',bs.fontFamily);
}
function contentLeft(){var first=items[0].el,all=d.body.querySelectorAll('p,table,pre,blockquote,ul,ol,figure,img,video,iframe,canvas,h2,h3'),min=Infinity,n=0;
for(var i=0;i<all.length&&n<800;i++){var el=all[i];if(el!==first&&!(first.compareDocumentPosition(el)&4))continue;n++;
var r=el.getBoundingClientRect();if(r.width>0&&r.height>0&&r.left<min)min=r.left;}return min;}
function fixedAt(x,y){var els=d.elementsFromPoint(x,y);for(var i=0;i<els.length;i++){if(els[i]===host)continue;
for(var n=els[i];n&&n!==d.body&&n!==d.documentElement;n=n.parentElement){var p=getComputedStyle(n).position;if(p==='fixed'||p==='sticky')return n;}}return null;}
var barH=-1;
function chrome(){var hb=fixedAt(innerWidth/2,2),t=hb?Math.max(0,Math.ceil(hb.getBoundingClientRect().bottom)):0;if(t>innerHeight/3)t=0;
if(t!==barH){barH=t;items.forEach(function(it){var s=it.el.style;if(s.getPropertyValue('scroll-margin-top')&&!it.sm)return;
if(!it.sm&&parseFloat(getComputedStyle(it.el).scrollMarginTop)>0)return;it.sm=1;s.setProperty('scroll-margin-top',t?(t+12)+'px':'');});}
if(side.hidden)fab.classList.toggle('left',!!fixedAt(innerWidth-30,innerHeight-30));else host.style.setProperty('--rt-top',t+'px');}
var sideMode=null;
function layout(){var L=contentLeft(),sl=Math.max(16,Math.round(L-W-GAP)),wide=innerWidth>=1024&&L>=W+GAP+16&&!fixedAt(sl+8,innerHeight/2)&&!fixedAt(sl+W-8,innerHeight/2);
if(wide)host.style.setProperty('--rt-left',sl+'px');
if(wide!==sideMode){sideMode=wide;side.hidden=!wide;fab.hidden=wide;lastK=-2;if(wide&&dlg.open)dlg.close();}
chrome();}
var raf=0;function relayout(){if(!raf)raf=requestAnimationFrame(function(){raf=0;layout();});}
var shown=null,lastK=-2,lastOn=null;
function setActive(){var on=items[0].el.getBoundingClientRect().top<innerHeight;
if(on!==shown){shown=on;side.classList.toggle('on',on);fab.classList.toggle('on',on);}
var line=innerHeight*0.3,k=-1;for(var i=0;i<items.length;i++){if(items[i].el.getBoundingClientRect().top<=line)k=i;else break;}
if(k===lastK&&on===lastOn)return;lastK=k;lastOn=on;if(on)chrome();
links.forEach(function(a){var on=+a.getAttribute('data-k')===k;if(on)a.setAttribute('aria-current','true');else a.removeAttribute('aria-current');});
if(k>=0&&!side.hidden){var cur=sideList.children[k].firstChild,sr=side.getBoundingClientRect(),cr=cur.getBoundingClientRect();
if(cr.top<sr.top+40||cr.bottom>sr.bottom-40)side.scrollTop+=cr.top-sr.top-sr.height/3;}}
var sraf=0;d.addEventListener('scroll',function(){if(!sraf)sraf=requestAnimationFrame(function(){sraf=0;setActive();});},{passive:true,capture:true});
theme();layout();setActive();
addEventListener('resize',relayout);addEventListener('load',function(){theme();layout();});
var mq=matchMedia('(prefers-color-scheme: dark)');if(mq.addEventListener)mq.addEventListener('change',function(){requestAnimationFrame(theme);});
}
if(d.readyState==='loading')d.addEventListener('DOMContentLoaded',init);else init();
})();`;
