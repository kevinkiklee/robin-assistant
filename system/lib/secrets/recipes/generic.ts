import { createHash } from 'node:crypto';
import type { Recipe } from './types.ts';

export interface LocateOpts {
  buttonText: RegExp;
  /** Required unless `universal` is true. */
  nearValueShape?: RegExp;
  /** When true, use the smart universal API-key token scorer instead of a fixed regex. */
  universal?: boolean;
  /**
   * For dashboards that show the new key MASKED (nothing on the page has its
   * shape): when no key-shaped holder exists, visible buttons matching this
   * inside the top-most dialog act as the holder (e.g. Cloudflare's "Reveal
   * value" sits right beside its "Copy to clipboard").
   */
  anchorButton?: RegExp;
  /** Allow falling back to selecting the key holder directly when no Copy button exists. Default true. */
  allowSelect?: boolean;
}

export interface CopyNowOpts extends LocateOpts {
  /** Force skipping Copy button and exec-copying the holder directly. */
  selectOnly?: boolean;
  pollMs?: number;
  maxWaitMs?: number;
}

export interface BlindScriptBundle {
  /** Inline IIFE scripts for `claude-in-chrome` `javascript_tool`. */
  inline: Record<string, string>;
  /** Arrow-function scripts written to `secret-scripts/*.js` for `chrome-devtools` `evaluate_script`. */
  files: Record<string, string>;
  /** Deduplicated SHA-256 hashes of every inline and file script. */
  hashes: string[];
}

/** A button further than this (CSS px) from every key holder is never returned. */
export const MAX_HOLDER_DISTANCE = 400;
const ICON_BUTTON_MAX_DISTANCE = 80;

/**
 * Shared in-page helpers (template text, hashed with each script). Walks the
 * document, every open shadow root and every same-origin iframe; `q(sel)`
 * returns `{el, dx, dy}` with the frame offset so centres are top-viewport
 * coordinates. Includes two-pass 32-bit FNV-1a token hashing + baseline storage
 * in `sessionStorage` (survives full-page POST redirects) with `window` fallback.
 */
const SCAN_HELPERS = `    const roots = [];
    const walk = (root, dx, dy) => {
      roots.push({ root, dx, dy });
      for (const el of Array.from(root.querySelectorAll('*'))) {
        if (el.shadowRoot) walk(el.shadowRoot, dx, dy);
        if (el.tagName === 'IFRAME') {
          try {
            const d = el.contentDocument;
            if (d) {
              const r = el.getBoundingClientRect();
              walk(d, dx + r.left, dy + r.top);
            }
          } catch (e) {}
        }
      }
    };
    walk(document, 0, 0);
    const q = (sel) =>
      roots.flatMap(({ root, dx, dy }) => Array.from(root.querySelectorAll(sel)).map((el) => ({ el, dx, dy })));
    const visible = (e) => {
      const r = e.getBoundingClientRect();
      const s = getComputedStyle(e);
      return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none';
    };
    const centre = (h) => {
      const r = h.el.getBoundingClientRect();
      return [h.dx + r.left + r.width / 2, h.dy + r.top + r.height / 2];
    };
    const boxDist = (a, b) => {
      const ra = a.el.getBoundingClientRect();
      const rb = b.el.getBoundingClientRect();
      const ax1 = a.dx + ra.left, ay1 = a.dy + ra.top, ax2 = ax1 + ra.width, ay2 = ay1 + ra.height;
      const bx1 = b.dx + rb.left, by1 = b.dy + rb.top, bx2 = bx1 + rb.width, by2 = by1 + rb.height;
      const dx = Math.max(0, ax1 - bx2, bx1 - ax2);
      const dy = Math.max(0, ay1 - by2, by1 - ay2);
      return Math.hypot(dx, dy);
    };
    const ownText = (e) =>
      Array.from(e.childNodes || [])
        .filter((n) => n.nodeType === 3)
        .map((n) => n.textContent || '')
        .join('')
        .trim();
    const labelOf = (b) =>
      (b.getAttribute('aria-label') || '') + ' ' + (b.getAttribute('title') || '') + ' ' + (b.textContent || '');
    const fnv = (str, seed) => {
      let h = seed >>> 0;
      for (let i = 0; i < str.length; i++) {
        h ^= str.charCodeAt(i);
        h = Math.imul(h, 16777619) >>> 0;
      }
      return h.toString(36);
    };
    const tokHash = (s) => fnv(s, 2166136261) + ':' + fnv(s, 33554467);
    const BASE_KEY = '__robin_secret_baseline';
    const loadBaseline = () => {
      try {
        const raw = typeof sessionStorage !== 'undefined' ? sessionStorage.getItem(BASE_KEY) : null;
        if (raw) return new Set(JSON.parse(raw));
      } catch (e) {}
      try {
        if (typeof window !== 'undefined' && Array.isArray(window.__robinSecretBaseline)) {
          return new Set(window.__robinSecretBaseline);
        }
      } catch (e) {}
      return new Set();
    };
    const tokensOf = (t) => {
      const s = String(t || '').trim();
      if (!s) return [];
      const parts = s.split(/[\\s=:]+/).filter((p) => p !== '');
      return parts.length > 1 ? [s, ...parts] : [s];
    };
    const isLikelySecret = (tok) => {
      if (!tok || tok.length < 16 || tok.length > 512 || /\\s/.test(tok)) return false;
      if (/^https?:\\/\\//i.test(tok) || /^www\\./i.test(tok) || /^\\//.test(tok)) return false;
      if (/^[^\\s@]+@[^\\s@]+\\.[^\\s@]{2,}$/.test(tok)) return false;
      if (/[a-z0-9-]+\\.(?:com|org|net|io|dev|app|ai|co|gov|edu)\\//i.test(tok)) return false;
      if (/^\\d{4}-\\d{2}-\\d{2}(?:[T ]\\d{2}:\\d{2}(?::\\d{2})?(?:\\.\\d+)?(?:Z|[+-]\\d{2}:?\\d{2})?)?$/.test(tok)) return false;
      if (/^[a-z]+(?:[_-][a-z]+)+$/.test(tok)) return false;
      if (/^[A-Za-z]+$/.test(tok) && tok.length < 32) return false;
      if (/^[a-fA-F0-9]{24,}$/.test(tok)) return true;
      const hasDigit = /\\d/.test(tok);
      const hasAlpha = /[A-Za-z]/.test(tok);
      const hasUpper = /[A-Z]/.test(tok);
      const hasLower = /[a-z]/.test(tok);
      if (hasDigit && hasAlpha && /^[A-Za-z0-9._~+/=-]{16,}$/.test(tok)) return true;
      if (hasUpper && hasLower && tok.length >= 24 && /^[A-Za-z0-9+/=_-]{24,}$/.test(tok)) return true;
      return false;
    };`;

/**
 * Captures FNV-1a hashes of every visible token on the page into sessionStorage
 * (and window fallback) before Create/Roll so post-reveal scripts pick ONLY
 * newly minted keys on multi-key or unrecipied dashboards. Never returns text.
 */
export function buildBaselineScript(): string {
  return `(() => {
  try {
${SCAN_HELPERS}
    const hashes = new Set();
    const add = (t) => {
      for (const p of tokensOf(t)) {
        if (p.length >= 10 && p.length <= 512) hashes.add(tokHash(p));
      }
    };
    for (const { el } of q('input, textarea, code, pre, kbd, span, div, td, p, li, a')) {
      if (!visible(el)) continue;
      if ('value' in el && typeof el.value === 'string' && el.value.trim()) add(el.value);
      const own = ownText(el);
      if (own) add(own);
    }
    const arr = Array.from(hashes).slice(0, 4000);
    try {
      if (typeof sessionStorage !== 'undefined') sessionStorage.setItem(BASE_KEY, JSON.stringify(arr));
    } catch (e) {}
    try {
      if (typeof window !== 'undefined') window.__robinSecretBaseline = arr;
    } catch (e) {}
    return { ok: true, count: arr.length };
  } catch (e) {
    return { ok: false, count: 0 };
  }
})()`;
}

/**
 * Shared holder + Copy/Reveal scoring snippet used by both `buildLocateScript`
 * and `buildCopyNowScript`. Assumes `BTN`, `VAL` (RegExp | null), `UNIV`,
 * `ANCHOR` (RegExp | null), `MAXD`, `ICOND`, and `SCAN_HELPERS` are in scope.
 */
const RESOLVE_TARGET_HELPER = `    const IGNORE_ICON = /(delete|remove|revoke|close|cancel|dismiss|hide|mask|edit|roll|regen)/i;
    const REVEAL_RE = /(reveal|show|view|unmask)/i;
    const MASK_RE = /^[•*●▪]{6,}$/;
    const matchToken = (tok) => (VAL ? VAL.test(tok) : isLikelySecret(tok));
    const extractToken = (raw) => {
      const s = String(raw || '').trim();
      if (!s) return null;
      if (matchToken(s)) return s;
      if (!VAL && /^https?:\\/\\//i.test(s)) return null;
      const parts = s.split(/[\\s=:]+/).filter((p) => p !== '');
      for (const p of parts) {
        if (matchToken(p)) return p;
      }
      return null;
    };
    const findTarget = () => {
      const base = loadBaseline();
      const dialogs = q('[role="dialog"], [role="alertdialog"], dialog[open]').filter(({ el }) => visible(el));
      const topDialog = dialogs.length ? dialogs[dialogs.length - 1].el : null;
      const inTop = (el) =>
        !topDialog ||
        el === topDialog ||
        (typeof topDialog.contains === 'function' && topDialog.contains(el)) ||
        Boolean(el.getRootNode && el.getRootNode().host && typeof topDialog.contains === 'function' && topDialog.contains(el.getRootNode().host));
      const allButtons = q('button, [role="button"]').filter(({ el }) => visible(el));
      const copyButtons = allButtons.filter(({ el }) => BTN.test(labelOf(el)));
      const revealButtons = allButtons.filter(({ el }) => REVEAL_RE.test(labelOf(el)));

      const seen = new Set();
      const holders = [];
      const consider = (h, raw, isField) => {
        if (seen.has(h.el) || !visible(h.el)) return;
        const tok = extractToken(raw);
        if (!tok) return;
        seen.add(h.el);
        let score = 0;
        if (base.size > 0 && !base.has(tokHash(tok))) score += 100;
        if (topDialog && inTop(h.el)) score += 40;
        if (isField) score += 25;
        for (const b of copyButtons) {
          if (boxDist(b, h) <= MAXD) {
            score += 20;
            break;
          }
        }
        holders.push([h, tok, score]);
      };
      for (const h of q('input, textarea, code, pre, kbd')) {
        const el = h.el;
        const raw = 'value' in el && el.value ? String(el.value) : el.textContent || '';
        consider(h, raw, true);
      }
      for (const h of q('*')) {
        consider(h, ownText(h.el), false);
      }
      holders.sort((a, b) => b[2] - a[2]);

      const nearestBtn = (list, ref, maxDist, useEdge) => {
        let best = null;
        let bestD = maxDist;
        const [rx, ry] = centre(ref);
        for (const b of list) {
          const [bx, by] = centre(b);
          const d = useEdge ? boxDist(b, ref) : Math.hypot(bx - rx, by - ry);
          if (d <= bestD) {
            bestD = d;
            best = b;
          }
        }
        return best;
      };

      const iconCopyButtons = allButtons.filter(({ el }) => {
        const lbl = labelOf(el).trim();
        if (lbl !== '' && IGNORE_ICON.test(lbl)) return false;
        if ((el.textContent || '').trim() !== '') return false;
        return Boolean(typeof el.querySelector === 'function' && el.querySelector('svg'));
      });

      if (holders.length > 0) {
        const bestHolder = holders[0];
        let btn = nearestBtn(copyButtons, bestHolder[0], MAXD, false);
        if (!btn) btn = nearestBtn(copyButtons, bestHolder[0], MAXD, true);
        if (!btn) btn = nearestBtn(iconCopyButtons, bestHolder[0], ICOND, true);
        if (btn) return ['button', btn, bestHolder[0], bestHolder[1]];
        const hEl = bestHolder[0].el;
        const isPwd =
          hEl.tagName === 'INPUT' && (hEl.type === 'password' || hEl.getAttribute('type') === 'password');
        if (isPwd && typeof EXEC_COPY_SUPPORTED === 'undefined') {
          const revNear = nearestBtn(revealButtons, bestHolder[0], MAXD, true);
          if (revNear) return ['reveal', revNear, bestHolder[0], null];
        }
        return ['holder', null, bestHolder[0], bestHolder[1]];
      }

      if (ANCHOR) {
        const scope = topDialog || document.body;
        const anchors = allButtons.filter(
          ({ el }) => ANCHOR.test(labelOf(el)) && (el === scope || (typeof scope.contains === 'function' && scope.contains(el))),
        );
        if (anchors.length > 0) {
          const btn = nearestBtn(copyButtons, anchors[0], MAXD, false);
          if (btn) return ['button', btn, anchors[0], null];
        }
      }

      const masked = q('input, span, div, code').filter(({ el }) => {
        if (!visible(el)) return false;
        if (el.tagName === 'INPUT' && (el.type === 'password' || el.getAttribute('type') === 'password')) return true;
        return MASK_RE.test(ownText(el));
      });
      if (masked.length > 0) {
        const m = masked.find(({ el }) => inTop(el)) || masked[0];
        const copyNear = nearestBtn(copyButtons, m, MAXD, true);
        if (copyNear && (ANCHOR || UNIV)) return ['button', copyNear, m, null];
        const revNear = nearestBtn(revealButtons, m, MAXD, true);
        if (revNear) return ['reveal', revNear, m, null];
      }
      return null;
    };
    const selectHolder = (h, tok) => {
      const el = h.el;
      if (typeof el.scrollIntoView === 'function') el.scrollIntoView({ block: 'center', behavior: 'instant' });
      if (typeof el.focus === 'function') el.focus();
      if (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') {
        const val = String(el.value || '');
        const idx = tok ? val.indexOf(tok) : -1;
        if (idx >= 0 && typeof el.setSelectionRange === 'function') {
          el.setSelectionRange(idx, idx + tok.length);
        } else if (typeof el.select === 'function') {
          el.select();
        }
        return;
      }
      if (typeof document.createRange === 'function' && typeof window !== 'undefined' && typeof window.getSelection === 'function') {
        const sel = window.getSelection();
        if (!sel) return;
        for (const n of Array.from(el.childNodes || [])) {
          if (n.nodeType !== 3) continue;
          const t = n.textContent || '';
          const idx = tok ? t.indexOf(tok) : 0;
          if (idx >= 0) {
            const range = document.createRange();
            range.setStart(n, idx);
            range.setEnd(n, tok ? idx + tok.length : t.length);
            sel.removeAllRanges();
            sel.addRange(range);
            return;
          }
        }
      }
    };`;

/**
 * Structure-only probe for when locateCopy finds nothing. Returns counts,
 * whether ANY text or value anywhere has the key's shape, and up to 120
 * elements under the top-most dialog (or body): tag, role, a label kept only
 * if it is letters/spaces <=30 chars, own-text length + shape boolean, value
 * length + shape boolean, shadow-host flag and rect. Never returns page text,
 * class names or attribute values beyond those safe labels.
 */
export function buildInspectScript(shape?: RegExp): string {
  const valLit = shape ? shape.toString() : 'null';
  return `(() => {
  try {
    const VAL = ${valLit};
${SCAN_HELPERS}
    const matches = (t) =>
      tokensOf(t).some((p) => (VAL ? VAL.test(p) : isLikelySecret(p)));
    const safe = (s) => {
      const t = String(s || '').replace(/\\s+/g, ' ').trim();
      if (t === '') return '';
      if (matches(t)) return '<other>';
      return /^[A-Za-z][A-Za-z ,.'-]{0,29}$/.test(t) ? t : '<other>';
    };
    const dialogs = q('[role="dialog"], [role="alertdialog"], dialog[open]').filter(({ el }) => visible(el));
    const top = dialogs.length ? dialogs[dialogs.length - 1] : { el: document.body, dx: 0, dy: 0 };
    const SKIP = /^(svg|path|symbol|defs|use|g|script|style|noscript|template|link|meta)$/i;
    const inside = q('*').filter(
      ({ el }) =>
        !SKIP.test(el.tagName || '') &&
        (!el.closest || !el.closest('svg')) &&
        visible(el) &&
        (el === top.el ||
          top.el.contains(el) ||
          (el.getRootNode && el.getRootNode().host && top.el.contains(el.getRootNode().host))),
    );
    const all = q('*');
    let anyShape = false;
    for (const { el } of all) {
      const v = 'value' in el && typeof el.value === 'string' ? el.value : '';
      if (matches(ownText(el)) || (v && matches(v.trim()))) {
        anyShape = true;
        break;
      }
    }
    const els = inside.slice(0, 120).map((h) => {
      const el = h.el;
      const r = el.getBoundingClientRect();
      const own = ownText(el);
      const v = 'value' in el && typeof el.value === 'string' ? el.value.trim() : '';
      const isBtn = el.tagName === 'BUTTON' || el.getAttribute('role') === 'button';
      return {
        tag: String(el.tagName || '').toLowerCase(),
        role: safe(el.getAttribute('role')),
        label: safe(isBtn ? labelOf(el) : (el.getAttribute('aria-label') || el.getAttribute('title') || '')),
        ownLen: own.length,
        ownShape: own !== '' && matches(own),
        valueLen: v.length,
        valueShape: v !== '' && matches(v),
        shadow: !!el.shadowRoot,
        visible: visible(el),
        x: Math.round(h.dx + r.left),
        y: Math.round(h.dy + r.top),
        w: Math.round(r.width),
        h: Math.round(r.height),
      };
    });
    return {
      frames: roots.length,
      dialogs: dialogs.length,
      shadowHosts: all.filter(({ el }) => !!el.shadowRoot).length,
      iframes: all.filter(({ el }) => el.tagName === 'IFRAME').length,
      anyShape,
      els,
    };
  } catch (e) {
    return { error: true };
  }
})()`;
}

/**
 * Self-contained page expression (sync IIFE). Finds the best Copy button
 * (labeled or adjacent icon-only SVG), or selects the exact key token when no
 * Copy button exists, or locates a Reveal button for masked keys. Scrolls and
 * focuses the target; returns `{found:false}` or `{found:true,mode,x,y}`.
 * Never reads or writes the clipboard and never returns page text.
 */
export function buildLocateScript(opts: LocateOpts): string {
  const btn = opts.buttonText.toString();
  const val = opts.nearValueShape && !opts.universal ? opts.nearValueShape.toString() : 'null';
  const anchor = opts.anchorButton ? opts.anchorButton.toString() : 'null';
  const univ = opts.universal === true ? 'true' : 'false';
  const allowSelect = opts.allowSelect === false ? 'false' : 'true';
  return `(() => {
  try {
    const BTN = ${btn};
    const VAL = ${val};
    const ANCHOR = ${anchor};
    const UNIV = ${univ};
    const ALLOW_SELECT = ${allowSelect};
    const MAXD = ${MAX_HOLDER_DISTANCE};
    const ICOND = ${ICON_BUTTON_MAX_DISTANCE};
${SCAN_HELPERS}
${RESOLVE_TARGET_HELPER}
    const target = findTarget();
    if (!target) {
      return { found: false };
    }
    const [kind, btn, holder, tok] = target;
    if (kind === 'button') {
      if (typeof btn.el.scrollIntoView === 'function') {
        btn.el.scrollIntoView({ block: 'center', behavior: 'instant' });
      }
      if (typeof btn.el.focus === 'function') btn.el.focus();
      const [x, y] = centre(btn);
      return { found: true, mode: 'button', x: Math.round(x), y: Math.round(y) };
    }
    if (kind === 'reveal') {
      if (typeof btn.el.scrollIntoView === 'function') {
        btn.el.scrollIntoView({ block: 'center', behavior: 'instant' });
      }
      if (typeof btn.el.focus === 'function') btn.el.focus();
      const [x, y] = centre(btn);
      return { found: true, mode: 'reveal-first', x: Math.round(x), y: Math.round(y) };
    }
    if (!ALLOW_SELECT) {
      return { found: false };
    }
    selectHolder(holder, tok);
    const [x, y] = centre(holder);
    return { found: true, mode: 'select', x: Math.round(x), y: Math.round(y) };
  } catch (e) {
    return { found: false };
  }
})()`;
}

/**
 * Async arrow-function script for `chrome-devtools` `evaluate_script`. Polls
 * in-page up to `maxWaitMs` (default 5000 ms) for async Create modals, then
 * clicks the Copy button (`button-click`) or copies the exact key token via
 * ephemeral textarea + `document.execCommand('copy')` (`exec-copy`). Returns
 * only `{found, method, x, y}` or `{found:false}` — never the key value.
 */
export function buildCopyNowScript(opts: CopyNowOpts): string {
  const btn = opts.buttonText.toString();
  const val = opts.nearValueShape && !opts.universal ? opts.nearValueShape.toString() : 'null';
  const anchor = opts.anchorButton ? opts.anchorButton.toString() : 'null';
  const univ = opts.universal === true ? 'true' : 'false';
  const selectOnly = opts.selectOnly === true ? 'true' : 'false';
  const pollMs = opts.pollMs ?? 250;
  const maxWaitMs = opts.maxWaitMs ?? 5000;
  return `async () => {
  try {
    const BTN = ${btn};
    const VAL = ${val};
    const ANCHOR = ${anchor};
    const UNIV = ${univ};
    const SELECT_ONLY = ${selectOnly};
    const EXEC_COPY_SUPPORTED = true;
    const MAXD = ${MAX_HOLDER_DISTANCE};
    const ICOND = ${ICON_BUTTON_MAX_DISTANCE};
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const execCopyToken = (tok) => {
      if (!tok || typeof document.createElement !== 'function' || typeof document.execCommand !== 'function') {
        return false;
      }
      const ta = document.createElement('textarea');
      ta.value = tok;
      ta.setAttribute('readonly', '');
      if (ta.style) {
        ta.style.position = 'fixed';
        ta.style.left = '-9999px';
        ta.style.top = '0';
        ta.style.opacity = '0';
      }
      document.body.appendChild(ta);
      let ok = false;
      try {
        if (typeof ta.focus === 'function') ta.focus();
        if (typeof ta.select === 'function') ta.select();
        ok = Boolean(document.execCommand('copy'));
      } finally {
        if (typeof ta.remove === 'function') ta.remove();
        else if (typeof document.body.removeChild === 'function') document.body.removeChild(ta);
      }
      return ok;
    };
    const scanOnce = () => {
${SCAN_HELPERS}
${RESOLVE_TARGET_HELPER}
      const findRevealNear = (ref) => {
        const revs = q('button, [role="button"]').filter(
          ({ el }) => visible(el) && REVEAL_RE.test(labelOf(el)),
        );
        let best = null;
        let bestD = MAXD;
        for (const b of revs) {
          const d = boxDist(b, ref);
          if (d <= bestD) {
            bestD = d;
            best = b;
          }
        }
        return best;
      };
      return [findTarget(), centre, selectHolder, findRevealNear];
    };
    let revealed = false;
    for (let elapsed = 0; elapsed <= ${maxWaitMs}; elapsed += ${pollMs}) {
      const [target, centre, selectHolder, findRevealNear] = scanOnce();
      if (target) {
        const [kind, btn, holder, tok] = target;
        if (kind === 'reveal') {
          if (typeof btn.el.scrollIntoView === 'function') {
            btn.el.scrollIntoView({ block: 'center', behavior: 'instant' });
          }
          if (typeof btn.el.focus === 'function') btn.el.focus();
          if (!revealed) {
            revealed = true;
            if (typeof btn.el.click === 'function') btn.el.click();
            await sleep(400);
            continue;
          }
          const [x, y] = centre(btn);
          return { found: true, method: 'reveal-first', x: Math.round(x), y: Math.round(y) };
        }
        if (kind === 'button' && !SELECT_ONLY) {
          if (typeof btn.el.scrollIntoView === 'function') {
            btn.el.scrollIntoView({ block: 'center', behavior: 'instant' });
          }
          if (typeof btn.el.focus === 'function') btn.el.focus();
          if (typeof btn.el.click === 'function') btn.el.click();
          await sleep(150);
          const [x, y] = centre(btn);
          return { found: true, method: 'button-click', x: Math.round(x), y: Math.round(y) };
        }
        if (tok) {
          const copied = execCopyToken(tok);
          if (copied) {
            selectHolder(holder, tok);
            const [x, y] = centre(holder);
            return { found: true, method: 'exec-copy', x: Math.round(x), y: Math.round(y) };
          }
          // Chrome blocks Cmd+C on <input type="password">; reveal first if execCommand('copy') failed.
          const hEl = holder.el;
          const isPwd =
            hEl.tagName === 'INPUT' &&
            (hEl.type === 'password' || hEl.getAttribute('type') === 'password');
          if (isPwd && !revealed) {
            const revBtn = findRevealNear(holder);
            if (revBtn) {
              revealed = true;
              if (typeof revBtn.el.scrollIntoView === 'function') {
                revBtn.el.scrollIntoView({ block: 'center', behavior: 'instant' });
              }
              if (typeof revBtn.el.focus === 'function') revBtn.el.focus();
              if (typeof revBtn.el.click === 'function') revBtn.el.click();
              await sleep(400);
              continue;
            }
          }
          selectHolder(holder, tok);
          const [x, y] = centre(holder);
          return { found: true, method: 'select-only', x: Math.round(x), y: Math.round(y) };
        }
      }
      if (elapsed + ${pollMs} > ${maxWaitMs}) break;
      await sleep(${pollMs});
    }
    return { found: false };
  } catch (e) {
    return { found: false };
  }
}`;
}

/** Converts a sync IIFE `(() => { ... })()` to `() => { ... }` for `chrome-devtools` `evaluate_script`. */
export function toArrowFunction(script: string): string {
  const t = script.trim();
  if (/^(?:async\s+)?\(\)\s*=>/.test(t)) return t;
  const m = /^\(\s*((?:async\s+)?\(\)\s*=>[\s\S]*)\)\(\)\s*;?$/.exec(t);
  return m ? m[1].trim() : `() => { return (${t}); }`;
}

export const COPY_BUTTON = /copy/i;
export const REVEAL_BUTTON = /(reveal|show|view|unmask)/i;

export function standardLocators(
  shape: RegExp,
  opts?: { anchorButton?: RegExp },
): {
  baseline: string;
  locateReveal: string;
  locateCopy: string;
  copyNow: string;
  selectOnly: string;
  inspectReveal: string;
} {
  return {
    baseline: buildBaselineScript(),
    locateReveal: buildLocateScript({
      buttonText: REVEAL_BUTTON,
      nearValueShape: /./,
      allowSelect: false,
    }),
    locateCopy: buildLocateScript({
      buttonText: COPY_BUTTON,
      nearValueShape: shape,
      anchorButton: opts?.anchorButton,
    }),
    copyNow: buildCopyNowScript({
      buttonText: COPY_BUTTON,
      nearValueShape: shape,
      anchorButton: opts?.anchorButton,
    }),
    selectOnly: buildCopyNowScript({
      buttonText: COPY_BUTTON,
      nearValueShape: shape,
      selectOnly: true,
    }),
    inspectReveal: buildInspectScript(shape),
  };
}

/**
 * Builds the full 6-script blind suite (both inline IIFE for `claude-in-chrome`
 * and arrow-function files for `chrome-devtools`). Works identically when
 * `recipe` is undefined (universal mode for any unrecipied provider).
 */
export function buildBlindScripts(recipe?: Recipe): BlindScriptBundle {
  if (recipe?.rotate === 'oauth') {
    return { inline: {}, files: {}, hashes: [] };
  }
  const baseline = recipe?.baseline ?? buildBaselineScript();
  const locateReveal =
    recipe?.locateReveal ??
    buildLocateScript({ buttonText: REVEAL_BUTTON, nearValueShape: /./, allowSelect: false });
  const locateCopy =
    recipe?.locateCopy ??
    buildLocateScript({
      buttonText: COPY_BUTTON,
      ...(recipe
        ? { nearValueShape: recipe.shape, anchorButton: recipe.anchorButton }
        : { universal: true }),
    });
  const copyNow =
    recipe?.copyNow ??
    buildCopyNowScript({
      buttonText: COPY_BUTTON,
      ...(recipe
        ? { nearValueShape: recipe.shape, anchorButton: recipe.anchorButton }
        : { universal: true }),
    });
  const selectOnly =
    recipe?.selectOnly ??
    buildCopyNowScript({
      buttonText: COPY_BUTTON,
      ...(recipe ? { nearValueShape: recipe.shape } : { universal: true }),
      selectOnly: true,
    });
  const inspectReveal = recipe?.inspectReveal ?? buildInspectScript(recipe?.shape);

  const inline: Record<string, string> = {
    baseline,
    locateReveal,
    locateCopy,
    inspectReveal,
  };
  if (recipe?.precheck) inline.precheck = recipe.precheck;

  const files: Record<string, string> = {
    'baseline.js': toArrowFunction(baseline),
    'locate-reveal.js': toArrowFunction(locateReveal),
    'locate-copy.js': toArrowFunction(locateCopy),
    'copy-now.js': toArrowFunction(copyNow),
    'select-only.js': toArrowFunction(selectOnly),
    'inspect-reveal.js': toArrowFunction(inspectReveal),
  };
  if (recipe?.precheck) files['precheck.js'] = toArrowFunction(recipe.precheck);

  const sha = (s: string) => createHash('sha256').update(s).digest('hex');
  const hashes = [...new Set([...Object.values(inline), ...Object.values(files)].map(sha))];
  return { inline, files, hashes };
}

export function scriptHashes(r?: Recipe): string[] {
  return buildBlindScripts(r).hashes;
}
