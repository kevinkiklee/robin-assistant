import type { LLMDispatcher } from '../../brain/llm/dispatcher.ts';
import { expandQueryTokens } from '../../brain/memory/fts-query.ts';
import type { RecallHit, RecallOptions } from '../../brain/memory/recall.ts';
import { sliceToRelevantSection } from '../../brain/memory/section-slice.ts';
import {
  type DaemonRecallRequest,
  type DaemonRecallResponse,
  tryDaemonRecall,
} from '../http/recall-client.ts';

const CLI_SNIPPET_CHARS = 360;

export interface RecallCliDeps {
  tryDaemon?: (
    req: DaemonRecallRequest,
    opts?: { port?: number; timeoutMs?: number },
  ) => Promise<DaemonRecallResponse | null>;
  port?: number;
  userData?: string;
  stdout?: (line: string) => void;
  stderr?: (line: string) => void;
  exit?: (code: number) => never;
}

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

function printHits(
  hits: RecallHit[],
  query: string,
  debug: boolean,
  stdout: (line: string) => void,
): void {
  if (hits.length === 0) {
    stdout('(no hits)');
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
    stdout(head);
    stdout(`   ${formatCliRecallSnippet(h, query)}`);
  });
}

/**
 * `robin recall [--debug] [--curated] [--kinds=a,b] [--limit=N] [--mode=lex|vec|hybrid] [--direct] [--gemini] <query…>`
 *
 * Routes via the daemon's warm `POST /recall` endpoint by default so repeated queries
 * avoid cold DB/migration/dispatcher startup, falling back transparently to direct-DB
 * `recall()` when `--direct` is set or the daemon is unreachable.
 */
export async function runRecall(args: string[], deps: RecallCliDeps = {}): Promise<void> {
  const stdout = deps.stdout ?? ((line: string) => console.log(line));
  const stderr = deps.stderr ?? ((line: string) => console.error(line));
  const exit = deps.exit ?? ((code: number): never => process.exit(code));

  const debug = args.includes('--debug');
  const curated = args.includes('--curated');
  const direct = args.includes('--direct');
  const gemini = args.includes('--gemini');
  const kindsRaw = flagValue(args, '--kinds=');
  const limitRaw = flagValue(args, '--limit=');
  const modeRaw = flagValue(args, '--mode=');
  const parsedLimit = limitRaw ? Number(limitRaw) : 10;
  const limit = Number.isFinite(parsedLimit) && parsedLimit > 0 ? Math.floor(parsedLimit) : 10;
  const mode: RecallOptions['mode'] | undefined =
    modeRaw === 'lex' || modeRaw === 'vec' || modeRaw === 'hybrid' ? modeRaw : undefined;
  const kinds = kindsRaw
    ? kindsRaw
        .split(',')
        .map((k) => k.trim())
        .filter(Boolean)
    : undefined;

  const query = args
    .filter((a) => !a.startsWith('--'))
    .join(' ')
    .trim();
  if (!query) {
    stderr(
      'usage: robin recall [--debug] [--curated] [--kinds=a,b] [--limit=N] [--mode=lex|vec|hybrid] [--direct] [--gemini] <query…>',
    );
    exit(2);
  }

  if (!direct) {
    const daemonRes = await (deps.tryDaemon ?? tryDaemonRecall)(
      {
        query,
        limit,
        ...(mode ? { mode } : {}),
        ...(kinds && kinds.length > 0 ? { kinds } : curated ? { curated: true } : {}),
        ...(gemini ? { space: 'gemini' as const } : {}),
      },
      deps.port !== undefined ? { port: deps.port } : undefined,
    );
    if (daemonRes) {
      printHits(daemonRes.hits, query, debug, stdout);
      return;
    }
  }

  const [
    { buildDispatcherFromConfig },
    { closeDb, openDb },
    { allMigrations, applyMigrations },
    { recallIsOffline, recallPrefersLocal },
    { CURATED_RECALL_KINDS, recall },
    { loadModels },
    { dbFilePath, resolveUserDataDir },
    { loadEnvFile },
  ] = await Promise.all([
    import('../../brain/llm/build-dispatcher.ts'),
    import('../../brain/memory/db.ts'),
    import('../../brain/memory/migrations/index.ts'),
    import('../../brain/memory/query-embed.ts'),
    import('../../brain/memory/recall.ts'),
    import('../../kernel/config/load.ts'),
    import('../../lib/paths.ts'),
    import('../../lib/secrets/load-env.ts'),
  ]);

  const userData = deps.userData ?? resolveUserDataDir();
  // MCP servers / daemon load env at their entry points; a standalone CLI must too,
  // or the embed provider sees no GEMINI_API_KEY and vec recall silently degrades.
  loadEnvFile(userData);

  // Build the dispatcher; fall back to lex-only recall if no embed provider is wired.
  let dispatcher: LLMDispatcher | null = null;
  try {
    dispatcher = buildDispatcherFromConfig(loadModels(userData), { lenient: true, userData });
  } catch (err) {
    stderr(`(no LLM dispatcher; lex-only) ${err instanceof Error ? err.message : err}`);
  }

  const db = openDb(dbFilePath(userData));
  applyMigrations(db, allMigrations);
  try {
    const effectiveKinds =
      kinds && kinds.length > 0 ? kinds : curated ? [...CURATED_RECALL_KINDS] : undefined;
    // Offline (or unreachable) → local-only; policies.recall.preferLocal → online local-first.
    const offline = gemini ? false : recallIsOffline(userData);
    const preferLocal = gemini ? false : recallPrefersLocal(userData, 'manual');
    const hits = await recall(db, dispatcher, query, {
      limit,
      mode,
      kinds: effectiveKinds,
      source: 'manual',
      preferLocal,
      offline,
      ...(gemini ? { space: 'gemini' as const } : {}),
    });
    printHits(hits, query, debug, stdout);
  } finally {
    closeDb(db);
  }
}
