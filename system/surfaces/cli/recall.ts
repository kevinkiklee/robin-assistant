import { buildDispatcherFromConfig } from '../../brain/llm/build-dispatcher.ts';
import type { LLMDispatcher } from '../../brain/llm/dispatcher.ts';
import { closeDb, openDb } from '../../brain/memory/db.ts';
import { expandQueryTokens } from '../../brain/memory/fts-query.ts';
import { allMigrations, applyMigrations } from '../../brain/memory/migrations/index.ts';
import { recallPrefersLocal } from '../../brain/memory/query-embed.ts';
import {
  CURATED_RECALL_KINDS,
  type RecallHit,
  type RecallOptions,
  recall,
} from '../../brain/memory/recall.ts';
import { sliceToRelevantSection } from '../../brain/memory/section-slice.ts';
import { loadModels } from '../../kernel/config/load.ts';
import { dbFilePath, resolveUserDataDir } from '../../lib/paths.ts';
import { loadEnvFile } from '../../lib/secrets/load-env.ts';

const CLI_SNIPPET_CHARS = 360;

function flagValue(args: string[], prefix: string): string | undefined {
  return args.find((a) => a.startsWith(prefix))?.slice(prefix.length);
}

/**
 * Render a readable single-line snippet for CLI recall output: slice whole
 * knowledge docs to the matching `##` section instead of printing YAML
 * frontmatter, and center long bodies around the first matching query term.
 */
export function formatCliRecallSnippet(hit: RecallHit, query: string): string {
  const body =
    hit.kind === 'knowledge.doc'
      ? sliceToRelevantSection(hit.body, query)
      : hit.kind === 'knowledge.doc.section'
        ? hit.body.replace(/^﻿?---\r?\n[\s\S]*?\r?\n---\r?\n?/, '').trim()
        : hit.body;
  const compact = body.replace(/\s+/g, ' ').trim();
  if (compact.length <= CLI_SNIPPET_CHARS) return compact;

  const terms = expandQueryTokens(query);
  let matchIdx = -1;
  for (const t of terms) {
    const m = new RegExp(`\\b${t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').exec(compact);
    if (m && (matchIdx === -1 || m.index < matchIdx)) matchIdx = m.index;
  }
  if (matchIdx === -1 || matchIdx < CLI_SNIPPET_CHARS - 80) {
    return `${compact.slice(0, CLI_SNIPPET_CHARS)}…`;
  }
  const start = Math.max(0, matchIdx - 80);
  const end = Math.min(compact.length, start + CLI_SNIPPET_CHARS);
  return `${start > 0 ? '…' : ''}${compact.slice(start, end)}${end < compact.length ? '…' : ''}`;
}

/**
 * `robin recall [--debug] [--curated] [--kinds=a,b] [--limit=N] [--mode=lex|vec|hybrid] <query…>`
 *
 * The first real CLI surface over `recall()`. Also the L2-floor tuning tool:
 * `robin recall --debug --mode=vec "<query>"` prints each vec hit's distance
 * (derived from `1 - score`), so the conservative `maxDistance` floor used by
 * auto-recall can be set from measured numbers rather than guessed.
 */
export async function runRecall(args: string[]): Promise<void> {
  const debug = args.includes('--debug');
  const curated = args.includes('--curated');
  const kindsRaw = flagValue(args, '--kinds=');
  const limitRaw = flagValue(args, '--limit=');
  const modeRaw = flagValue(args, '--mode=');
  const limit = limitRaw ? Number(limitRaw) : 10;
  const mode: RecallOptions['mode'] | undefined =
    modeRaw === 'lex' || modeRaw === 'vec' || modeRaw === 'hybrid' ? modeRaw : undefined;
  const kinds = kindsRaw
    ? kindsRaw
        .split(',')
        .map((k) => k.trim())
        .filter(Boolean)
    : curated
      ? [...CURATED_RECALL_KINDS]
      : undefined;

  const query = args
    .filter((a) => !a.startsWith('--'))
    .join(' ')
    .trim();
  if (!query) {
    console.error(
      'usage: robin recall [--debug] [--curated] [--kinds=a,b] [--limit=N] [--mode=lex|vec|hybrid] <query…>',
    );
    process.exit(2);
  }

  const userData = resolveUserDataDir();
  // MCP servers / daemon load env at their entry points; a standalone CLI must too,
  // or the embed provider sees no GEMINI_API_KEY and vec recall silently degrades.
  loadEnvFile(userData);

  // Build the dispatcher; fall back to lex-only recall if no embed provider is wired.
  let dispatcher: LLMDispatcher | null = null;
  try {
    dispatcher = buildDispatcherFromConfig(loadModels(userData), { lenient: true, userData });
  } catch (err) {
    console.error(`(no LLM dispatcher; lex-only) ${err instanceof Error ? err.message : err}`);
  }

  const db = openDb(dbFilePath(userData));
  applyMigrations(db, allMigrations);
  try {
    // Offline (or unreachable) → the local embedding space, as the MCP recall tool does.
    const preferLocal = recallPrefersLocal(userData);
    const hits = await recall(db, dispatcher, query, {
      limit,
      mode,
      kinds,
      source: 'manual',
      preferLocal,
    });
    if (hits.length === 0) {
      console.log('(no hits)');
      return;
    }
    hits.forEach((h, i) => {
      const tags = [h.source, h.kind].filter(Boolean).join(' ');
      let head = `${i + 1}. [${tags}] score=${h.score.toFixed(4)}`;
      if (debug) {
        if (h.distance !== undefined) head += ` distance≈${h.distance.toFixed(4)}`;
        else if (h.source === 'vec') head += ` distance≈${(1 - h.score).toFixed(4)}`;
        if (h.ageDays !== undefined) head += ` age=${h.ageDays}d`;
        if (h.confidence != null) head += ` conf=${h.confidence}`;
      }
      console.log(head);
      console.log(`   ${formatCliRecallSnippet(h, query)}`);
    });
  } finally {
    closeDb(db);
  }
}
