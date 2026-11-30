import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { rulesFilePath } from '../paths.ts';
import { withFileLock, writeFileAtomic } from './lock.ts';

/**
 * The operator's rules file (`content/profile/rules.md`). One rule per list item; a rule
 * accepted from a proposal carries a `<!-- rule:<proposal id> -->` marker, a hand-written
 * one needs none. The primer renders these ahead of corrections.
 */

export const RULE_MAX_CHARS = 300;

const MARKER_RE = /<!--\s*rule:([^>]*?)\s*-->/g;
const LIST_ITEM_RE = /^[-*]\s+(.*)$/;
const RULE_ID_RE = /^[\w.-]+$/;
/**
 * Control (Cc) and format (Cf: bidi, zero-width) characters, plus code points that
 * render as nothing or as blank space without being whitespace: variation selectors,
 * the combining grapheme joiner, Hangul fillers and the blank Braille pattern.
 */
const INVISIBLE_RE =
  /[\p{Cc}\p{Cf}\u115F\u1160\u3164\uFFA0\u2800]|\u034F|[\uFE00-\uFE0F]|[\u{E0100}-\u{E01EF}]/gu;

/** Drop invisible characters; collapse whitespace; trim. */
export function cleanRuleText(text: string): string {
  return text.replace(/\s+/g, ' ').replace(INVISIBLE_RE, '').replace(/ {2,}/g, ' ').trim();
}

/**
 * The exact text a rule line will hold, or a throw: no newline, no marker, not empty,
 * at most RULE_MAX_CHARS. Staging and appending share this, so what the operator is
 * shown is what lands in rules.md. Checks run on the CLEANED text: stripping invisibles
 * can join `<\u200B!--` into a real marker.
 */
export function validateRuleText(text: string): string {
  // A raw newline is refused outright rather than collapsed into a space.
  if (/[\r\n]/.test(text)) throw new Error('rule text must not contain a newline');
  const clean = cleanRuleText(text);
  if (/[\r\n]/.test(clean)) throw new Error('rule text must not contain a newline');
  if (/<!--|-->/.test(clean) || hasMarker(clean)) {
    throw new Error('rule text must not contain a marker');
  }
  if (!clean) throw new Error('rule text is empty');
  if (clean.length > RULE_MAX_CHARS) {
    throw new Error(`rule text is over ${RULE_MAX_CHARS} characters`);
  }
  return clean;
}

function hasMarker(text: string): boolean {
  return markerIds(text).length > 0;
}

/** Every `<!-- rule:<id> -->` id in `text`, in order. */
function markerIds(text: string): string[] {
  return [...text.matchAll(MARKER_RE)].map((m) => m[1]);
}

function readFileOrEmpty(path: string): string {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return '';
  }
}

/**
 * Each non-empty list item of rules.md as its visible text: marker stripped, cleaned.
 * A marker id seen twice renders once (first wins). Missing file → [].
 */
export function readRules(userData: string): string[] {
  const rules: string[] = [];
  const seenIds = new Set<string>();
  for (const raw of readFileOrEmpty(rulesFilePath(userData)).split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const m = LIST_ITEM_RE.exec(line);
    if (!m) continue;
    // Clean first, so a marker split by invisibles is recognised (and stripped) too.
    const visible = cleanRuleText(m[1]);
    const ids = markerIds(visible);
    if (ids.some((id) => seenIds.has(id))) continue;
    for (const id of ids) seenIds.add(id);
    const text = cleanRuleText(visible.replace(MARKER_RE, ''));
    if (text) rules.push(text);
  }
  return rules;
}

/**
 * Append one rule line `- <text> <!-- rule:<id> -->` under the rules.md lock, creating
 * the file with a `# Rules` heading if absent. A rule whose id is already in the file is
 * left alone (no write). Throws on a bad id or text `validateRuleText` refuses.
 */
export function appendRule(userData: string, text: string, id: string): void {
  if (!RULE_ID_RE.test(id)) throw new Error(`appendRule: bad rule id '${id}'`);
  const clean = validateRuleText(text);
  const path = rulesFilePath(userData);
  const line = `- ${clean} <!-- rule:${id} -->\n`;
  mkdirSync(dirname(path), { recursive: true });
  withFileLock(path, () => {
    const body = existsSync(path) ? readFileSync(path, 'utf8') : '';
    if (!body.trim()) {
      writeFileAtomic(path, `# Rules\n\n${line}`);
      return;
    }
    // Parse ids (cleaned, so spacing or invisibles inside a marker don't hide one).
    if (markerIds(cleanRuleText(body)).includes(id)) return;
    appendFileSync(path, body.endsWith('\n') ? line : `\n${line}`);
  });
}
