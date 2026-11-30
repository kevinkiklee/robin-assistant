import rehypeParse from 'rehype-parse';
import { unified } from 'unified';

/**
 * Page length check. The operator skims published pages and won't read long
 * ones, so publish warns when the words a reader sees on load pass a budget.
 * Text folded into <details> doesn't count (only its <summary> line does):
 * that's where sources, method and depth belong.
 *
 * Reference pages whose rows are the point (film lists, checklists) opt out
 * with <meta name="robin:length" content="long"> (markdown: `length: long`
 * frontmatter, checked by the caller).
 */

export const PAGE_WORD_BUDGET = 600;

interface Node {
  type: string;
  tagName?: string;
  value?: string;
  properties?: Record<string, unknown>;
  children?: Node[];
}

const SKIP = new Set(['head', 'style', 'script', 'noscript', 'template', 'svg', 'select']);

/** A token counts only if it holds a letter or digit: a spaced "—" or "·" isn't a word. */
const WORDLIKE = /[\p{L}\p{N}]/u;

function count(node: Node): number {
  if (node.type === 'text') {
    return (node.value ?? '').split(/\s+/).filter((t) => WORDLIKE.test(t)).length;
  }
  if (node.type !== 'element' && node.type !== 'root') return 0;
  const tag = node.tagName ?? '';
  if (SKIP.has(tag)) return 0;
  // Not visible on load: [hidden] or inline display:none panels, closed dialogs.
  if (node.properties?.hidden !== undefined) return 0;
  if (/display\s*:\s*none/i.test(String(node.properties?.style ?? ''))) return 0;
  if (tag === 'dialog' && node.properties?.open === undefined) return 0;
  const kids = node.children ?? [];
  if (tag === 'details' && node.properties?.open === undefined) {
    return kids.filter((c) => c.tagName === 'summary').reduce((n, c) => n + count(c), 0);
  }
  return kids.reduce((n, c) => n + count(c), 0);
}

function optedOut(node: Node): boolean {
  if (
    node.tagName === 'meta' &&
    String(node.properties?.name ?? '').toLowerCase() === 'robin:length' &&
    String(node.properties?.content ?? '')
      .trim()
      .toLowerCase() === 'long'
  ) {
    return true;
  }
  return (node.children ?? []).some(optedOut);
}

function parse(html: string): Node {
  return unified().use(rehypeParse).parse(html) as unknown as Node;
}

/** Words visible on load: body text outside closed <details>/<dialog>, [hidden], scripts and SVG. */
export function pageWords(html: string): number {
  return count(parse(html));
}

/** A publish warning when the page runs over budget, else null. */
export function lengthWarning(html: string, budget = PAGE_WORD_BUDGET): string | null {
  const tree = parse(html);
  if (optedOut(tree)) return null;
  const n = count(tree);
  if (n <= budget) return null;
  return (
    `page shows ${n} words on load (budget ${budget}) — cut it to a verdict, one short table and a few bullets; ` +
    `fold sources and depth into <details>, or mark a reference list <meta name="robin:length" content="long">`
  );
}
