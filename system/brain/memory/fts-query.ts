/**
 * Build a safe FTS5 MATCH expression from free text.
 *
 * The old recall sanitizer only stripped `- : * " ^`, so any prompt containing
 * `.`, `?`, `'`, `,`, `/`, `[`, `<` … raised an FTS5 syntax error and the lexical
 * branch silently returned nothing. Measured 2026-10-03 on 60 real prompts: 43
 * (72%) failed to parse. Even the ones that parsed were bare-word implicit-AND
 * queries, so a long conversational prompt matched almost nothing while a short
 * one ("ok sounds good, do that") matched on stopwords alone.
 *
 * This extracts word tokens (Unicode letters/digits — the same split the default
 * `unicode61` tokenizer makes), drops stopwords and contraction fragments, dedupes,
 * caps the term count, and double-quotes every term so nothing can be read as an
 * operator. `all` joins with implicit AND (manual recall's historical semantics);
 * `any` joins with OR so bm25 ranks by how many rare terms a row shares with a
 * conversational prompt — the caller then needs a score floor (see recall.ts).
 * Returns '' when no content term survives — the caller must skip the lex branch.
 */

/** Cap on terms — bounds FTS cost on a pasted file and keeps bm25 focused on the prompt head. */
export const MAX_FTS_TERMS = 24;

const STOPWORDS: ReadonlySet<string> = new Set(
  `a about above after again against all also am an and any are aren as at be because been before
  being below between both but by can cannot could couldn did didn do does doesn doing don down
  during each few for from further get got had hasn has have haven having he her here hers herself
  him himself his how i if in into is isn it its itself just let me more most my myself no nor not
  now of off on once only or other ought our ours ourselves out over own same she should shouldn
  so some such than that the their theirs them themselves then there these they this those through
  to too under until up very was wasn we were weren what when where which while who whom why will
  with won would wouldn you your yours yourself yourselves ok okay yes yeah please thanks thank
  want wants need needs make made take care go goes going gone ahead look looks looking see seen
  think know like really maybe sure still even well way thing things something anything everything
  one two use using used tell said say says sound sounds right good great new next now also lets
  us vs ve ll re hi oh ah im eh id ya`
    .split(/\s+/)
    .filter(Boolean),
);

/** Word tokens of `text` that carry topical signal. Exported for tests. */
export function contentTerms(text: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const m of text.toLowerCase().matchAll(/[\p{L}\p{N}]+/gu)) {
    const tok = m[0];
    // Single characters (contraction tails "t"/"s"/"m") carry no topic; two-letter
    // tokens survive unless listed ("x1", "x2", "q3" are model names; "is", "ve" are not).
    if (tok.length < 2) continue;
    if (STOPWORDS.has(tok)) continue;
    if (seen.has(tok)) continue;
    seen.add(tok);
    out.push(tok);
    if (out.length >= MAX_FTS_TERMS) break;
  }
  return out;
}

/**
 * Bidirectional synonym/acronym groups for high-value reference terms that are
 * routinely written one way in notes ("SSN", "DOB", "EIN") and asked another way
 * in natural speech ("social security", "date of birth", "tax id"). Each group
 * lists interchangeable phrases (arrays of lowercase tokens matched adjacently,
 * skipping at most one stopword like "of" inside "date of birth").
 */
const SYNONYM_GROUPS: readonly (readonly (readonly string[])[])[] = [
  [['ssn'], ['social', 'security']],
  [['dob'], ['date', 'of', 'birth'], ['date', 'birth'], ['birthday'], ['birthdate']],
  [['ein'], ['tax', 'id'], ['employer', 'identification']],
  [['dl'], ['drivers', 'license'], ['driver', 's', 'license'], ['driver', 'license']],
];

/** Cap scanned words for synonym matching so giant pasted prompts stay cheap. */
const MAX_SYNONYM_SCAN_WORDS = 200;

function formatPhrase(phrase: readonly string[]): string {
  const words = phrase.filter((w) => w.length >= 2 && w !== 'of');
  if (words.length === 0) return '';
  return words.length === 1 ? `"${words[0]}"` : `(${words.map((w) => `"${w}"`).join(' AND ')})`;
}

/** Ordered lowercased word tokens (normalizing curly apostrophes, capped). */
function rawWordList(text: string): string[] {
  const normalized = text.replace(/[\u2018\u2019]/g, "'").toLowerCase();
  const words: string[] = [];
  for (const m of normalized.matchAll(/[\p{L}\p{N}]+/gu)) {
    words.push(m[0]);
    if (words.length >= MAX_SYNONYM_SCAN_WORDS) break;
  }
  return words;
}

/** True when `phrase` occurs as a contiguous token sequence inside `words`. */
function hasAdjacentPhrase(words: readonly string[], phrase: readonly string[]): boolean {
  if (phrase.length === 0 || phrase.length > words.length) return false;
  for (let i = 0; i <= words.length - phrase.length; i++) {
    let ok = true;
    for (let j = 0; j < phrase.length; j++) {
      if (words[i + j] !== phrase[j]) {
        ok = false;
        break;
      }
    }
    if (ok) return true;
  }
  return false;
}

/**
 * Content terms plus any non-stopword synonym tokens matched as adjacent phrases
 * from `SYNONYM_GROUPS` (e.g. `"social security"` adds `"ssn"`). Stopwords like
 * `"id"` are omitted so snippet centering and section slicing never match noise.
 */
export function expandQueryTokens(text: string): string[] {
  const base = contentTerms(text);
  const words = rawWordList(text);
  const seen = new Set(base);
  const out = [...base];
  for (const group of SYNONYM_GROUPS) {
    if (!group.some((phrase) => hasAdjacentPhrase(words, phrase))) continue;
    for (const phrase of group) {
      for (const w of phrase) {
        if (w.length >= 2 && !STOPWORDS.has(w) && !seen.has(w)) {
          seen.add(w);
          out.push(w);
        }
      }
    }
  }
  return out;
}

/**
 * Expand extracted content terms with synonym groups.
 * - `all`: replaces any matched token/phrase with an OR group of its equivalents
 *   (e.g. `["sam", "social", "security"]` → `("ssn" OR ("social" AND "security")) AND "sam"`),
 *   so an AND query matches whichever form the document used.
 * - `any`: appends the alternate tokens/phrases to the OR list.
 */
export function buildFtsQuery(text: string, match: 'all' | 'any' = 'all'): string {
  const terms = contentTerms(text);
  if (terms.length === 0) return '';
  const words = rawWordList(text);

  if (match === 'any') {
    const clauses: string[] = terms.map((t) => `"${t}"`);
    const seen = new Set(clauses);
    for (const group of SYNONYM_GROUPS) {
      const matched = group.some((phrase) => hasAdjacentPhrase(words, phrase));
      if (!matched) continue;
      for (const phrase of group) {
        const expr = formatPhrase(phrase);
        if (expr && !seen.has(expr)) {
          seen.add(expr);
          clauses.push(expr);
        }
      }
    }
    return clauses.join(' OR ');
  }

  // `all` mode: consume matched phrase tokens into a single OR-group clause so
  // every required concept must match in at least one equivalent form.
  const consumed = new Set<string>();
  const clauses: string[] = [];
  let hasGroup = false;
  for (const group of SYNONYM_GROUPS) {
    const hits = group.filter((phrase) => hasAdjacentPhrase(words, phrase));
    if (hits.length === 0) continue;
    hasGroup = true;
    for (const phrase of hits) for (const w of phrase) consumed.add(w);
    const exprs = [...new Set(group.map(formatPhrase).filter(Boolean))];
    clauses.push(`(${exprs.join(' OR ')})`);
  }
  for (const t of terms) {
    if (!consumed.has(t)) clauses.push(`"${t}"`);
  }
  return clauses.join(hasGroup ? ' AND ' : ' ');
}
