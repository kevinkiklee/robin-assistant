import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { lengthWarning, PAGE_WORD_BUDGET, pageWords } from './length.ts';

const words = (n: number) => Array.from({ length: n }, (_, i) => `w${i}`).join(' ');

describe('pageWords', () => {
  it('counts visible body text', () => {
    assert.equal(
      pageWords('<html><body><h1>Two words</h1><p>three more here</p></body></html>'),
      5,
    );
  });

  it('skips head, scripts, styles, svg and folded <details> bodies', () => {
    const html = `<html><head><title>Ignored title</title><style>a{b:c}</style></head><body>
      <p>one two</p>
      <script>var x = "not counted";</script>
      <svg><text>label</text></svg>
      <details><summary>Sources and method</summary><p>${words(500)}</p></details>
    </body></html>`;
    // "one two" + the summary line, which stays visible when folded.
    assert.equal(pageWords(html), 5);
  });

  it('counts an open <details> in full', () => {
    assert.equal(pageWords('<details open><summary>Head</summary><p>a b c</p></details>'), 4);
  });

  it('skips [hidden] panels and closed dialogs, counts an open dialog', () => {
    assert.equal(pageWords('<p>a</p><div hidden><p>b c d</p></div><dialog><p>e f</p></dialog>'), 1);
    assert.equal(pageWords('<dialog open><p>e f</p></dialog>'), 2);
  });

  it('skips inline display:none panels and <select> options', () => {
    assert.equal(
      pageWords(
        '<p>a</p><div style="display: none"><p>b c</p></div><select><option>d</option></select>',
      ),
      1,
    );
  });

  it('does not count spaced punctuation as words', () => {
    assert.equal(pageWords('<p>a — b · c | d</p>'), 4);
  });

  it('counts table cells — a wide table is still reading', () => {
    assert.equal(pageWords('<table><tr><td>a b</td><td>c</td></tr></table>'), 3);
  });
});

describe('lengthWarning', () => {
  it('is quiet under the budget', () => {
    assert.equal(lengthWarning(`<p>${words(PAGE_WORD_BUDGET)}</p>`), null);
  });

  it('warns over the budget with the count', () => {
    const w = lengthWarning(`<p>${words(PAGE_WORD_BUDGET + 250)}</p>`);
    assert.match(w ?? '', new RegExp(`${PAGE_WORD_BUDGET + 250} words`));
    assert.match(w ?? '', /<details>/);
  });

  it('trims the opt-out value', () => {
    const html = `<meta name="robin:length" content=" Long "><p>${words(2000)}</p>`;
    assert.equal(lengthWarning(html), null);
  });

  it('honours the robin:length=long opt-out for reference lists', () => {
    const html = `<html><head><meta name="robin:length" content="long"></head><body><p>${words(2000)}</p></body></html>`;
    assert.equal(lengthWarning(html), null);
  });
});
