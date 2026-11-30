import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { anthropic } from './anthropic.ts';
import { cloudflare } from './cloudflare.ts';
import { discord } from './discord.ts';
import { gcp } from './gcp.ts';
import {
  buildBaselineScript,
  buildBlindScripts,
  buildCopyNowScript,
  buildInspectScript,
  buildLocateScript,
  scriptHashes,
  toArrowFunction,
} from './generic.ts';
import { github } from './github.ts';
import { google, googleIntegrationFor } from './google.ts';
import { getRecipe, listRecipes } from './index.ts';
import { linear } from './linear.ts';
import { neon } from './neon.ts';
import { resend } from './resend.ts';
import { vercel } from './vercel.ts';

const here = dirname(fileURLToPath(import.meta.url));
const FAKE_GCP_KEY = ['AIza', 'Sy', 'FAKE'.repeat(7), '12345'].join('');
const fakeKey = (name: string): string => {
  const html = readFileSync(join(here, 'fixtures', `${name}.html`), 'utf8');
  const m = html.match(/data-fake-key="([^"]+)"/);
  assert.ok(m, `fixture ${name} lacks data-fake-key`);
  return m[1].replace('__GCP_FAKE_KEY__', FAKE_GCP_KEY);
};

test('buildLocateScript: script text never references innerText/value in its return', () => {
  const s = buildLocateScript({ buttonText: /copy/i, nearValueShape: /^x+$/ });
  const returns = s.match(/return\s*\{[^;]*\};/g) ?? [];
  assert.ok(returns.length > 0);
  for (const r of returns) {
    assert.doesNotMatch(r, /innerText|textContent|value/);
    const keys = [...r.matchAll(/(\w+)\s*:/g)].map((k) => k[1]);
    for (const k of keys) assert.ok(['found', 'mode', 'x', 'y'].includes(k), `unexpected key ${k}`);
  }
  assert.doesNotMatch(s, /clipboard|Date\.now|Math\.random/);
});

test('scriptHashes: stable across calls and covers inline + arrow scripts', () => {
  assert.deepEqual(scriptHashes(linear), scriptHashes(linear));
  assert.ok(scriptHashes(linear).length >= 6);
  for (const h of scriptHashes(linear)) assert.match(h, /^[0-9a-f]{64}$/);
  assert.ok(scriptHashes(undefined).length >= 6, 'universal scripts armed even without a recipe');
});

test("every recipe: shape matches its fixture's fake key and rejects 'not a key'", () => {
  for (const r of [cloudflare, linear, anthropic, vercel, gcp, github, resend, discord, neon]) {
    const k = fakeKey(r.provider);
    assert.match(k, /FAKE|face0000/i);
    assert.doesNotMatch(k, /AA$/);
    assert.ok(r.shape.test(k), `${r.provider} shape should match fixture key`);
    assert.ok(!r.shape.test('not a key'), `${r.provider} shape should reject`);
  }
});

test('billing tiers and optional targets match spec 5.6', () => {
  assert.equal(anthropic.billing, 'paid');
  assert.equal(gcp.billing, 'paid');
  for (const r of [cloudflare, linear, vercel, github, resend, discord, neon]) {
    assert.equal(r.billing, 'free', `${r.provider} should be free tier`);
  }
  assert.deepEqual(discord.target, { kind: 'robin-env', var: 'DISCORD_BOT_TOKEN' });
  for (const r of [cloudflare, vercel, gcp, github, resend, neon]) {
    assert.equal(r.target, undefined, `${r.provider} is vault-only unless --to`);
  }
  for (const name of ['cloudflare', 'vercel', 'gcp', 'github', 'resend', 'discord', 'neon']) {
    assert.ok(getRecipe(name), `getRecipe(${name}) should be registered`);
  }
});

test('gcp cliMint validates project IDs and api targets', () => {
  assert.ok(gcp.cliMint);
  const args = gcp.cliMint.buildCreateArgs({
    displayName: 'robin-google-places-20261129',
    project: 'my-demo-project-123',
    apiTargets: ['places.googleapis.com'],
  });
  assert.ok(args.includes('--project=my-demo-project-123'));
  assert.ok(args.includes('--api-target=service=places.googleapis.com'));
  assert.throws(() =>
    gcp.cliMint?.buildCreateArgs({ displayName: 'x', project: 'BAD PROJECT; rm -rf /' }),
  );
  assert.throws(() => gcp.cliMint?.buildCreateArgs({ displayName: 'x', apiTargets: ['bad;cmd'] }));
  const parsed = gcp.cliMint.parseKey(JSON.stringify({ keyString: FAKE_GCP_KEY }));
  assert.equal(parsed, FAKE_GCP_KEY);
});

test('listRecipes: hides recipes still marked FILL IN', () => {
  const unfinished = [cloudflare, linear, anthropic].filter((r) =>
    r.steps.some((s) => s.includes('FILL IN')),
  );
  const listed = listRecipes().map((r) => r.provider);
  for (const r of unfinished)
    assert.ok(!listed.includes(r.provider), `${r.provider} is unfinished`);
  assert.ok(listed.includes('google'));
  for (const r of [cloudflare, linear, anthropic].filter((x) => !unfinished.includes(x)))
    assert.ok(listed.includes(r.provider), `${r.provider} steps are filled`);
});

test('defaults', () => {
  assert.equal(cloudflare.target, undefined);
  assert.equal(cloudflare.rotate, 'roll');
  assert.equal(linear.rotate, 'create-revoke');
});

test('google recipe: oauth, no scripts, integration from NAME prefix', () => {
  assert.equal(google.rotate, 'oauth');
  assert.deepEqual(scriptHashes(google), []);
  assert.equal(google.locateCopy, undefined);
  assert.equal(googleIntegrationFor('GMAIL_REFRESH_TOKEN'), 'gmail');
  assert.equal(googleIntegrationFor('GOOGLE_CALENDAR_REFRESH_TOKEN'), 'google_calendar');
  assert.equal(googleIntegrationFor('OTHER'), undefined);
});

interface StubEl {
  tag: string;
  rect: { left: number; top: number; width: number; height: number };
  text?: string;
  value?: string;
  aria?: string;
  title?: string;
  role?: string;
  type?: string;
  readonly?: boolean;
  hasSvg?: boolean;
  inDialog?: boolean;
  scrolled?: unknown;
  focused?: boolean;
  clicked?: boolean;
  selectedRange?: [number, number] | 'all';
}
interface StubEnv {
  storage?: Map<string, string>;
  copied?: string[];
  selectedText?: string;
  execCopyFails?: boolean;
}
function runScript(script: string, els: StubEl[], env: StubEnv = {}): unknown {
  const storageMap = env.storage ?? new Map<string, string>();
  const copied = env.copied ?? [];
  const cache = new Map<StubEl, Record<string, unknown>>();
  const dialogRoots: Record<string, unknown>[] = [];
  const wrap = (e: StubEl): Record<string, unknown> => {
    if (!cache.has(e)) {
      const textNode = e.text ? { nodeType: 3, textContent: e.text } : null;
      const node: Record<string, unknown> = {
        ...(e.value !== undefined ? { value: e.value } : {}),
        ...(e.type !== undefined ? { type: e.type } : {}),
        ...(e.readonly ? { readOnly: true } : {}),
        textContent: e.text ?? '',
        tagName: e.tag.toUpperCase(),
        childNodes: textNode ? [textNode] : [],
        getAttribute: (n: string) =>
          n === 'aria-label'
            ? (e.aria ?? null)
            : n === 'title'
              ? (e.title ?? null)
              : n === 'role'
                ? (e.role ?? null)
                : n === 'type'
                  ? (e.type ?? null)
                  : null,
        getBoundingClientRect: () => e.rect,
        getRootNode: () => ({}),
        querySelector: (sel: string) => (sel === 'svg' && e.hasSvg ? { tagName: 'SVG' } : null),
        closest: () => null,
        contains: (other: unknown) => {
          if (other === node) return true;
          if (e.role === 'dialog' || e.role === 'alertdialog') {
            const found = els.find((x) => cache.get(x) === other);
            return Boolean(found?.inDialog);
          }
          return false;
        },
        scrollIntoView: (o: unknown) => {
          e.scrolled = o;
        },
        focus: () => {
          e.focused = true;
        },
        click: () => {
          e.clicked = true;
        },
        select: () => {
          e.selectedRange = 'all';
          env.selectedText = e.value ?? e.text ?? '';
        },
        setSelectionRange: (a: number, b: number) => {
          e.selectedRange = [a, b];
          env.selectedText = (e.value ?? '').slice(a, b);
        },
      };
      cache.set(e, node);
      if (e.role === 'dialog' || e.role === 'alertdialog') dialogRoots.push(node);
    }
    return cache.get(e) as Record<string, unknown>;
  };
  for (const e of els) wrap(e);
  const matchSel = (e: StubEl, s: string): boolean => {
    const t = s.trim();
    if (t === '*') return true;
    if (t === e.tag) return true;
    if (t === '[role="button"]' && e.role === 'button') return true;
    if (t === '[role="dialog"]' && e.role === 'dialog') return true;
    if (t === '[role="alertdialog"]' && e.role === 'alertdialog') return true;
    if (t === 'dialog[open]' && e.tag === 'dialog') return true;
    return false;
  };
  const pick = (sel: string) =>
    els.filter((e) => sel.split(',').some((s) => matchSel(e, s))).map(wrap);
  const appended: Array<{ value: string; removed?: boolean }> = [];
  let activeSelection = '';
  const body = {
    contains: () => true,
    appendChild: (el: { value: string }) => {
      appended.push(el);
    },
    removeChild: (el: { value: string; removed?: boolean }) => {
      el.removed = true;
    },
  };
  const ctx: Record<string, unknown> = {
    document: {
      querySelectorAll: pick,
      body,
      createRange: () => {
        let start = 0;
        let end = 0;
        let text = '';
        return {
          setStart: (n: { textContent?: string }, s: number) => {
            text = n.textContent ?? '';
            start = s;
          },
          setEnd: (_n: unknown, e: number) => {
            end = e;
          },
          toString: () => text.slice(start, end),
        };
      },
      createElement: () => {
        const ta = {
          value: '',
          style: {} as Record<string, string>,
          setAttribute: () => {},
          focus: () => {},
          select: () => {
            activeSelection = ta.value;
          },
          remove: () => {},
        };
        return ta;
      },
      execCommand: (cmd: string) => {
        if (env.execCopyFails) return false;
        if (cmd === 'copy' && activeSelection) {
          copied.push(activeSelection);
          return true;
        }
        return false;
      },
    },
    getComputedStyle: () => ({ visibility: 'visible', display: 'block', fontFamily: 'monospace' }),
    sessionStorage: {
      getItem: (k: string) => storageMap.get(k) ?? null,
      setItem: (k: string, v: string) => storageMap.set(k, v),
      removeItem: (k: string) => storageMap.delete(k),
    },
    window: {} as Record<string, unknown>,
    setTimeout,
  };
  (ctx.window as Record<string, unknown>).getSelection = () => ({
    removeAllRanges: () => {
      activeSelection = '';
    },
    addRange: (r: { toString: () => string }) => {
      activeSelection = r.toString();
      env.selectedText = activeSelection;
    },
  });
  return vm.runInNewContext(script, ctx);
}

test('locate script executes: near Copy button centre, ignores far Copy ID', () => {
  const script = buildLocateScript({ buttonText: /copy/i, nearValueShape: /^lin_api_\w+$/ });
  const els: StubEl[] = [
    {
      tag: 'pre',
      rect: { left: 10, top: 100, width: 200, height: 20 },
      text: 'KEY=lin_api_FAKE123456',
    },
    { tag: 'button', rect: { left: 220, top: 100, width: 40, height: 20 }, text: 'Copy' },
    { tag: 'button', rect: { left: 10, top: 2000, width: 60, height: 20 }, text: 'Copy ID' },
  ];
  const r = JSON.parse(JSON.stringify(runScript(script, els)));
  assert.deepEqual(r, { found: true, mode: 'button', x: 240, y: 110 });
  assert.deepEqual(JSON.parse(JSON.stringify(els[1].scrolled)), {
    block: 'center',
    behavior: 'instant',
  });
  assert.equal(els[2].scrolled, undefined);
});

test('locate script: {found:false} when no key-shaped holder', () => {
  const script = buildLocateScript({ buttonText: /copy/i, nearValueShape: /^lin_api_\w+$/ });
  const els: StubEl[] = [
    { tag: 'input', rect: { left: 0, top: 0, width: 100, height: 20 }, value: 'hello' },
    { tag: 'button', rect: { left: 110, top: 0, width: 40, height: 20 }, text: 'Copy ID' },
  ];
  assert.deepEqual(JSON.parse(JSON.stringify(runScript(script, els))), { found: false });
});

test('locate script: key in a plain div, icon Copy button labelled by aria-label', () => {
  const script = buildLocateScript({
    buttonText: /copy/i,
    nearValueShape: /^[A-Za-z0-9_-]{40,64}$/,
  });
  const els: StubEl[] = [
    {
      tag: 'div',
      rect: { left: 0, top: 50, width: 300, height: 20 },
      text: 'spk_test_FAKEcloudflare0123456789abcdefghijkl',
    },
    {
      tag: 'button',
      rect: { left: 310, top: 50, width: 20, height: 20 },
      aria: 'Copy to clipboard',
    },
  ];
  assert.deepEqual(JSON.parse(JSON.stringify(runScript(script, els))), {
    found: true,
    mode: 'button',
    x: 320,
    y: 60,
  });
});

test('locate script: title attribute counts as a Copy label', () => {
  const script = buildLocateScript({ buttonText: /copy/i, nearValueShape: /^lin_api_\w+$/ });
  const els: StubEl[] = [
    { tag: 'span', rect: { left: 0, top: 0, width: 100, height: 20 }, text: 'lin_api_FAKE123456' },
    { tag: 'button', rect: { left: 110, top: 0, width: 20, height: 20 }, title: 'Copy' },
  ];
  assert.deepEqual(JSON.parse(JSON.stringify(runScript(script, els))), {
    found: true,
    mode: 'button',
    x: 120,
    y: 10,
  });
});

test('inspect script: structure only — never the key, never page text', () => {
  const fake = 'spk_test_FAKEcloudflare0123456789abcdefghijkl';
  const script = buildInspectScript(/^[A-Za-z0-9_-]{40,64}$/);
  const els: StubEl[] = [
    { tag: 'div', rect: { left: 0, top: 50, width: 300, height: 20 }, text: fake },
    {
      tag: 'span',
      rect: { left: 0, top: 80, width: 300, height: 20 },
      text: 'Keep it somewhere safe 42',
    },
    {
      tag: 'button',
      rect: { left: 310, top: 50, width: 20, height: 20 },
      aria: 'Copy to clipboard',
    },
  ];
  const r = JSON.parse(JSON.stringify(runScript(script, els)));
  const out = JSON.stringify(r);
  assert.equal(r.anyShape, true);
  assert.ok(!out.includes(fake), 'key leaked');
  assert.ok(!out.includes('FAKEcloud'), 'key fragment leaked');
  assert.ok(!out.includes('somewhere'), 'page text leaked');
  const btn = r.els.find((e: { tag: string }) => e.tag === 'button');
  assert.equal(btn.label, 'Copy to clipboard');
  const div = r.els.find((e: { tag: string }) => e.tag === 'div');
  assert.equal(div.ownShape, true);
  assert.equal(div.ownLen, fake.length);
});

test('inspect script: a label that is not letters-only is withheld', () => {
  const script = buildInspectScript(/^[A-Za-z0-9_-]{40,64}$/);
  const els: StubEl[] = [
    {
      tag: 'button',
      rect: { left: 0, top: 0, width: 20, height: 20 },
      aria: 'copy spk_test_FAKE123',
    },
  ];
  const r = JSON.parse(JSON.stringify(runScript(script, els)));
  assert.equal(r.els[0].label, '<other>');
});

test('inspect script: a letters-only label that has the key shape is withheld', () => {
  const script = buildInspectScript(/^[A-Za-z]{10,}$/);
  const els: StubEl[] = [
    { tag: 'button', rect: { left: 0, top: 0, width: 20, height: 20 }, aria: 'abcdefghijkl' },
    { tag: 'button', rect: { left: 30, top: 0, width: 20, height: 20 }, aria: 'Copy key' },
  ];
  const r = JSON.parse(JSON.stringify(runScript(script, els)));
  assert.equal(r.els[0].label, '<other>');
  assert.equal(r.els[1].label, 'Copy key', 'no token of "Copy key" has the key shape');
});

test('cloudflare locateCopy: masked token — anchors on Reveal, picks Copy to clipboard, not the curl Copy', () => {
  // Layout recorded from the live roll dialog on 2026-11-13 (structure only).
  const els: StubEl[] = [
    { tag: 'span', rect: { left: 636, top: 374, width: 450, height: 15 }, text: '••••••••' },
    { tag: 'button', rect: { left: 1086, top: 362, width: 39, height: 40 }, aria: 'Reveal value' },
    {
      tag: 'button',
      rect: { left: 1125, top: 362, width: 39, height: 40 },
      aria: 'Copy to clipboard',
    },
    { tag: 'button', rect: { left: 1109, top: 473, width: 46, height: 26 }, text: 'Copy' },
  ];
  assert.deepEqual(JSON.parse(JSON.stringify(runScript(cloudflare.locateCopy as string, els))), {
    found: true,
    mode: 'button',
    x: 1145,
    y: 382,
  });
});

test('anchor fallback is off unless the recipe asks for it', () => {
  const els: StubEl[] = [
    { tag: 'button', rect: { left: 0, top: 0, width: 20, height: 20 }, aria: 'Reveal value' },
    { tag: 'button', rect: { left: 30, top: 0, width: 20, height: 20 }, aria: 'Copy to clipboard' },
  ];
  assert.deepEqual(JSON.parse(JSON.stringify(runScript(linear.locateCopy as string, els))), {
    found: false,
  });
});

test('inspect script skips icon sprites and hidden elements', () => {
  const script = buildInspectScript(/^lin_api_\w+$/);
  const els: StubEl[] = [
    { tag: 'svg', rect: { left: 0, top: 0, width: 0, height: 0 } },
    { tag: 'path', rect: { left: 0, top: 0, width: 0, height: 0 } },
    { tag: 'div', rect: { left: 0, top: 0, width: 0, height: 0 }, text: 'hidden' },
    { tag: 'button', rect: { left: 10, top: 10, width: 20, height: 20 }, aria: 'Copy' },
  ];
  const r = JSON.parse(JSON.stringify(runScript(script, els)));
  assert.deepEqual(
    r.els.map((e: { tag: string }) => e.tag),
    ['button'],
  );
});

test('inspect script is hash-allowlisted with the recipe', () => {
  assert.ok(cloudflare.inspectReveal);
  assert.ok(scriptHashes(cloudflare).length >= 6);
});

test('locate script text splits on whitespace, = and : (escaped in the template)', () => {
  const s = buildLocateScript({ buttonText: /copy/i, nearValueShape: /^lin_api_\w+$/ });
  assert.ok(s.includes('[\\s=:]'));
  assert.ok(!s.includes('[s=:]'));
});

test('locate script: space-separated holder and key containing the letter s', () => {
  const script = buildLocateScript({ buttonText: /copy/i, nearValueShape: /^lin_api_\w+$/ });
  for (const text of ['Your key lin_api_FAKE123456', 'lin_api_FAKEssss123s']) {
    const els: StubEl[] = [
      { tag: 'code', rect: { left: 0, top: 0, width: 100, height: 20 }, text },
      { tag: 'button', rect: { left: 110, top: 0, width: 40, height: 20 }, text: 'Copy' },
    ];
    assert.deepEqual(JSON.parse(JSON.stringify(runScript(script, els))), {
      found: true,
      mode: 'button',
      x: 130,
      y: 10,
    });
  }
});

test('baseline + universal locateCopy: survives full-page navigation via sessionStorage and picks NEW key over existing key', () => {
  const storage = new Map<string, string>();
  const oldKey = 'ak_old_FAKE1111222233334444';
  const newKey = 'ak_new_FAKE9999888877776666';
  const beforeEls: StubEl[] = [
    { tag: 'code', rect: { left: 10, top: 50, width: 220, height: 20 }, text: oldKey },
    { tag: 'button', rect: { left: 240, top: 50, width: 40, height: 20 }, text: 'Copy' },
    {
      tag: 'div',
      rect: { left: 10, top: 10, width: 300, height: 20 },
      text: 'https://example.com/settings/api-keys-documentation',
    },
  ];
  const baseRes = JSON.parse(
    JSON.stringify(runScript(buildBaselineScript(), beforeEls, { storage })),
  );
  assert.equal(baseRes.ok, true);
  assert.ok(baseRes.count >= 1);
  assert.ok(storage.has('__robin_secret_baseline'));
  assert.ok(
    !storage.get('__robin_secret_baseline')?.includes(oldKey),
    'baseline stores hashes only',
  );

  // Fresh window after navigation, same sessionStorage: old key + new key both shown
  const afterEls: StubEl[] = [
    ...beforeEls,
    { tag: 'code', rect: { left: 10, top: 200, width: 220, height: 20 }, text: newKey },
    { tag: 'button', rect: { left: 240, top: 200, width: 40, height: 20 }, text: 'Copy' },
  ];
  const loc = buildLocateScript({ buttonText: /copy/i, universal: true });
  const r = JSON.parse(JSON.stringify(runScript(loc, afterEls, { storage })));
  assert.deepEqual(r, { found: true, mode: 'button', x: 260, y: 210 });
  assert.equal(afterEls[4].focused, true);
});

test('universal locateCopy: rejects URLs, emails, ISO timestamps, and plain words', () => {
  const els: StubEl[] = [
    {
      tag: 'div',
      rect: { left: 0, top: 0, width: 300, height: 20 },
      text: 'https://api.example.com/v1/tokens/generate',
    },
    {
      tag: 'div',
      rect: { left: 0, top: 30, width: 300, height: 20 },
      text: 'person.name@example.org',
    },
    {
      tag: 'div',
      rect: { left: 0, top: 60, width: 300, height: 20 },
      text: '2026-11-29T21:00:00Z',
    },
    {
      tag: 'div',
      rect: { left: 0, top: 90, width: 300, height: 20 },
      text: 'configuration_settings_panel',
    },
    { tag: 'button', rect: { left: 310, top: 0, width: 40, height: 20 }, text: 'Copy' },
  ];
  const loc = buildLocateScript({ buttonText: /copy/i, universal: true });
  assert.deepEqual(JSON.parse(JSON.stringify(runScript(loc, els))), { found: false });
});

test('universal locateCopy: selects key directly when NO Copy button exists', () => {
  const key = '0123456789abcdef0123456789abcdefFAKE9999000011112222333344445555';
  const els: StubEl[] = [
    { tag: 'code', rect: { left: 20, top: 80, width: 400, height: 20 }, text: `API Key: ${key}` },
  ];
  const env: StubEnv = {};
  const loc = buildLocateScript({ buttonText: /copy/i, universal: true });
  const r = JSON.parse(JSON.stringify(runScript(loc, els, env)));
  assert.equal(r.found, true);
  assert.equal(r.mode, 'select');
  assert.equal(env.selectedText, key);
});

test('universal locateCopy: picks adjacent icon-only SVG button next to key holder, skips Delete', () => {
  const key = 'tok_FAKE9876543210abcdef123456';
  const els: StubEl[] = [
    {
      tag: 'input',
      rect: { left: 10, top: 100, width: 220, height: 30 },
      value: key,
      readonly: true,
    },
    { tag: 'button', rect: { left: 240, top: 100, width: 30, height: 30 }, hasSvg: true },
    {
      tag: 'button',
      rect: { left: 275, top: 100, width: 30, height: 30 },
      aria: 'Delete key',
      hasSvg: true,
    },
  ];
  const loc = buildLocateScript({ buttonText: /copy/i, universal: true });
  const r = JSON.parse(JSON.stringify(runScript(loc, els)));
  assert.deepEqual(r, { found: true, mode: 'button', x: 255, y: 115 });
});

test('universal locateCopy: returns reveal-first when key is masked behind password input + Reveal button', () => {
  const els: StubEl[] = [
    { tag: 'div', role: 'dialog', rect: { left: 0, top: 0, width: 500, height: 300 } },
    {
      tag: 'input',
      type: 'password',
      value: '••••••••••••••',
      rect: { left: 20, top: 60, width: 200, height: 30 },
      inDialog: true,
    },
    {
      tag: 'button',
      aria: 'Reveal secret',
      rect: { left: 230, top: 60, width: 40, height: 30 },
      inDialog: true,
    },
  ];
  const loc = buildLocateScript({ buttonText: /copy/i, universal: true });
  const r = JSON.parse(JSON.stringify(runScript(loc, els)));
  assert.deepEqual(r, { found: true, mode: 'reveal-first', x: 250, y: 75 });
});

test('copyNow: async polls delayed reveal, clicks Copy button or exec-copies without leaking value', async () => {
  const key = 'vcp_FAKEdelayed1234567890abcdef';
  const els: StubEl[] = [];
  const copied: string[] = [];
  setTimeout(() => {
    els.push({ tag: 'code', rect: { left: 10, top: 40, width: 240, height: 20 }, text: key });
  }, 30);
  const fnSrc = buildCopyNowScript({
    buttonText: /copy/i,
    universal: true,
    pollMs: 15,
    maxWaitMs: 300,
  });
  assert.ok(fnSrc.startsWith('async () =>'));
  const promise = runScript(`(${fnSrc})()`, els, { copied }) as Promise<unknown>;
  const r = JSON.parse(JSON.stringify(await promise));
  assert.equal(r.found, true);
  assert.equal(r.method, 'exec-copy');
  assert.deepEqual(copied, [key]);
  assert.ok(!JSON.stringify(r).includes(key));
});

test('copyNow: clicks Copy button when present; selectOnly bypasses Copy button and exec-copies', async () => {
  const key = 'ghp_FAKEtoken1234567890abcdefghij';
  const els: StubEl[] = [
    { tag: 'code', rect: { left: 10, top: 40, width: 240, height: 20 }, text: key },
    { tag: 'button', rect: { left: 260, top: 40, width: 50, height: 20 }, text: 'Copy' },
  ];
  const copyFn = buildCopyNowScript({
    buttonText: /copy/i,
    universal: true,
    pollMs: 10,
    maxWaitMs: 50,
  });
  const r1 = JSON.parse(
    JSON.stringify(await (runScript(`(${copyFn})()`, els) as Promise<unknown>)),
  );
  assert.equal(r1.found, true);
  assert.equal(r1.method, 'button-click');
  assert.equal(els[1].clicked, true);

  const copied: string[] = [];
  const selFn = buildCopyNowScript({
    buttonText: /copy/i,
    universal: true,
    selectOnly: true,
    pollMs: 10,
    maxWaitMs: 50,
  });
  const r2 = JSON.parse(
    JSON.stringify(await (runScript(`(${selFn})()`, els, { copied }) as Promise<unknown>)),
  );
  assert.equal(r2.found, true);
  assert.equal(r2.method, 'exec-copy');
  assert.deepEqual(copied, [key]);

  // When execCommand('copy') fails, copyNow reports method: 'select-only' instead of lying
  const rFail = JSON.parse(
    JSON.stringify(
      await (runScript(`(${selFn})()`, els, { execCopyFails: true }) as Promise<unknown>),
    ),
  );
  assert.equal(rFail.found, true);
  assert.equal(rFail.method, 'select-only');
});

test('locateCopy: password input holding real key without Copy button returns reveal-first when Reveal exists', () => {
  const key = 'sk-ant-api03-FAKEpasswordInputKey1234567890abcdefghij';
  const els: StubEl[] = [
    {
      tag: 'input',
      type: 'password',
      value: key,
      rect: { left: 20, top: 60, width: 220, height: 30 },
    },
    { tag: 'button', aria: 'Reveal secret', rect: { left: 250, top: 60, width: 40, height: 30 } },
  ];
  const loc = buildLocateScript({ buttonText: /copy/i, universal: true });
  const r = JSON.parse(JSON.stringify(runScript(loc, els)));
  assert.deepEqual(r, { found: true, mode: 'reveal-first', x: 270, y: 75 });
});

test('copyNow: password input without Copy button clicks Reveal when execCommand fails', async () => {
  const key = 'sk-ant-api03-FAKEpasswordRevealCopy1234567890abcdef';
  const els: StubEl[] = [
    {
      tag: 'input',
      type: 'password',
      value: key,
      rect: { left: 20, top: 60, width: 220, height: 30 },
    },
    { tag: 'button', aria: 'Reveal secret', rect: { left: 250, top: 60, width: 40, height: 30 } },
  ];
  const copyFn = buildCopyNowScript({
    buttonText: /copy/i,
    universal: true,
    pollMs: 10,
    maxWaitMs: 500,
  });
  const r = JSON.parse(
    JSON.stringify(
      await (runScript(`(${copyFn})()`, els, { execCopyFails: true }) as Promise<unknown>),
    ),
  );
  assert.equal(els[1].clicked, true, 'must click Reveal before falling back to select-only');
  assert.equal(r.found, true);
  assert.equal(r.method, 'select-only');
});

test('cloudflare recipe steps do not read token via shell curl', () => {
  const text = cloudflare.steps.join('\n');
  assert.doesNotMatch(text, /Authorization:\s*Bearer/i);
  assert.doesNotMatch(text, /tr -d/);
});

test('buildBlindScripts + toArrowFunction: builds all 6 scripts with or without a recipe', () => {
  const univ = buildBlindScripts(undefined);
  assert.deepEqual(Object.keys(univ.files).sort(), [
    'baseline.js',
    'copy-now.js',
    'inspect-reveal.js',
    'locate-copy.js',
    'locate-reveal.js',
    'select-only.js',
  ]);
  for (const src of Object.values(univ.files)) {
    assert.match(src, /^(?:async\s+)?\(\)\s*=>/);
  }
  assert.ok(univ.hashes.length >= 6);
  assert.equal(toArrowFunction('(() => { return 1; })()'), '() => { return 1; }');
});
