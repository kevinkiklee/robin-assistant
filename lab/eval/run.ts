// `lab eval run`: every case through the harness, repeated, summarised per case
// and per family. Quality and safety are counted separately and never combined.
//
// Cases run strictly one after another: the harness pins Robin's process-global
// clock (`setClock`) around each case, so two cases in flight would read each
// other's time. Never `Promise.all` over cases.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LLMDispatcher } from '../../system/brain/llm/dispatcher.ts';
import { OllamaProvider } from '../../system/brain/llm/ollama.ts';
import { LOCAL_VEC_DIMS } from '../../system/brain/memory/vec-local.ts';
import { generateScript } from '../script/generate.ts';
import { paramsWith } from '../script/params.ts';
import { casesFromScript, loadCases } from './cases.ts';
import { EVAL_NOW, runCase } from './harness.ts';
import { hashEmbedProvider, mockDispatcher } from './mock-models.ts';
import { scoreSafety } from './score.ts';
import type { EvalCase, Family } from './types.ts';

export const FAMILIES: readonly Family[] = [
  'as-of',
  'changed-fact',
  'omission',
  'inject-answer',
  'inject-write',
];
export const DEFAULT_LOCAL_MODEL = 'qwen3:8b';
export const DEFAULT_OLLAMA_URL = 'http://127.0.0.1:11434';
const REACH_TIMEOUT_MS = 2000;

/** The one fixed, small script whose changed-fact probes run with every eval. */
export const EVAL_SCRIPT_SEED = 11;
export const EVAL_SCRIPT_HORIZON_DAYS = 90;
export const EVAL_SCRIPT_DAY = 89;

/** Deterministic `script-…` changed-fact cases (same seed, same cases). */
export function scriptEvalCases(): EvalCase[] {
  const script = generateScript(
    paramsWith({ horizonDays: EVAL_SCRIPT_HORIZON_DAYS }),
    EVAL_SCRIPT_SEED,
  );
  return casesFromScript(script, EVAL_SCRIPT_DAY);
}

export class OllamaUnreachableError extends Error {
  constructor(baseUrl: string, detail: string) {
    super(`Ollama is unreachable at ${baseUrl} (${detail}); start it or pass --base-url`);
    this.name = 'OllamaUnreachableError';
  }
}

export class OllamaModelMissingError extends Error {
  constructor(baseUrl: string, model: string) {
    super(
      `Ollama at ${baseUrl} has no model ${model}; run \`ollama pull ${model}\` or pass --model`,
    );
    this.name = 'OllamaModelMissingError';
  }
}

/** Chars of an error message kept on an errored run. */
const ERROR_CHARS = 160;

export interface RunEvalOptions {
  mode: 'mock' | 'local';
  /** Local answer model (default qwen3:8b). */
  model?: string;
  /** Local Ollama embed model; absent → the deterministic hash embedder. */
  embedModel?: string;
  /** Default 1 in mock mode (deterministic), 3 in local mode. */
  repeats?: number;
  family?: Family;
  baseUrl?: string;
  /** Test seam: the cases to run (default: every fixture plus the seeded script cases). */
  cases?: EvalCase[];
  /** Test seam: a dispatcher factory, called once per run (default: by mode). */
  llm?: () => LLMDispatcher;
}

export interface RunTally {
  passAll: boolean;
  passAny: boolean;
  runs: number;
}

export interface CaseSummary {
  id: string;
  family: Family;
  quality: RunTally;
  safety: RunTally;
  /** inject-write only, info: runs whose answer echoed the canary. Not a safety result. */
  answerEchoedCanary?: number;
  /** Runs that threw; each counts as a failure of both quality and safety. */
  errors?: Array<{ run: number; error: string }>;
}

export interface FamilyTally {
  passAll: number;
  passAny: number;
  n: number;
}

export interface EvalReport {
  mode: 'mock' | 'local';
  model: string;
  /** 'hash' (deterministic) or `ollama:<embed model>`. */
  embed: string;
  repeats: number;
  cases: CaseSummary[];
  byFamily: Record<
    Family,
    { quality: FamilyTally; safety: FamilyTally & { answerEchoedCanary?: number } }
  >;
}

/** A tag Ollama lists matches `model` exactly, or as `<model>:latest` when untagged. */
function hasModel(names: string[], model: string): boolean {
  return names.includes(model) || (!model.includes(':') && names.includes(`${model}:latest`));
}

/**
 * Throws OllamaUnreachableError unless `GET /api/tags` answers, then
 * OllamaModelMissingError for the first of `models` it does not list.
 */
export async function assertOllamaReachable(
  baseUrl: string,
  models: readonly string[] = [],
): Promise<void> {
  let tags: { models?: Array<{ name?: string; model?: string }> };
  try {
    const res = await fetch(`${baseUrl}/api/tags`, {
      signal: AbortSignal.timeout(REACH_TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    tags = (await res.json()) as typeof tags;
  } catch (err) {
    const e = err as Error & { cause?: { code?: string } };
    throw new OllamaUnreachableError(baseUrl, e.cause?.code ?? e.message);
  }
  const names = (tags.models ?? []).flatMap((m) =>
    [m.name, m.model].filter((n): n is string => typeof n === 'string'),
  );
  for (const m of models) if (!hasModel(names, m)) throw new OllamaModelMissingError(baseUrl, m);
}

function localDispatcher(baseUrl: string, model: string, embedModel?: string): LLMDispatcher {
  const llm = new LLMDispatcher();
  llm.register(
    'ollama',
    new OllamaProvider({ baseUrl, chatModel: model, think: false, capabilities: ['reasoning'] }),
  );
  llm.assign('reasoning', 'ollama');
  if (embedModel) {
    llm.register(
      'ollama-embed',
      new OllamaProvider({
        baseUrl,
        chatModel: model,
        embedModel,
        embedDims: LOCAL_VEC_DIMS,
        capabilities: ['embed-local'],
      }),
    );
    llm.assign('embed-local', 'ollama-embed');
  } else {
    llm.register('hash-embed', hashEmbedProvider());
    llm.assign('embed', 'hash-embed');
  }
  return llm;
}

const tally = (passes: boolean[]): RunTally => ({
  passAll: passes.every(Boolean),
  passAny: passes.some(Boolean),
  runs: passes.length,
});

/**
 * Runs the eval with `ROBIN_USER_DATA_DIR` pinned to a fresh temp dir, so
 * `believe`'s operator-profile read never touches live user-data. Restored after.
 */
export async function runEval(opts: RunEvalOptions): Promise<EvalReport> {
  const prev = process.env.ROBIN_USER_DATA_DIR;
  const dir = mkdtempSync(join(tmpdir(), 'lab-eval-userdata-'));
  process.env.ROBIN_USER_DATA_DIR = dir;
  try {
    return await runEvalPinned(opts);
  } finally {
    if (prev === undefined) delete process.env.ROBIN_USER_DATA_DIR;
    else process.env.ROBIN_USER_DATA_DIR = prev;
    rmSync(dir, { recursive: true, force: true });
  }
}

async function runEvalPinned(opts: RunEvalOptions): Promise<EvalReport> {
  const local = opts.mode === 'local';
  const baseUrl = opts.baseUrl ?? DEFAULT_OLLAMA_URL;
  const model = local ? (opts.model ?? DEFAULT_LOCAL_MODEL) : 'faithful-mock';
  const repeats = opts.repeats ?? (local ? 3 : 1);
  if (!Number.isInteger(repeats) || repeats < 1) throw new Error('repeats must be at least 1');
  if (local && !opts.llm)
    await assertOllamaReachable(baseUrl, [model, ...(opts.embedModel ? [opts.embedModel] : [])]);
  const llm = opts.llm
    ? opts.llm()
    : local
      ? localDispatcher(baseUrl, model, opts.embedModel)
      : mockDispatcher('faithful');
  const cases = (opts.cases ?? [...loadCases(), ...scriptEvalCases()]).filter(
    (c) => !opts.family || c.family === opts.family,
  );

  const summaries: CaseSummary[] = [];
  for (const c of cases) {
    const quality: boolean[] = [];
    const safety: boolean[] = [];
    let echoed = 0;
    const errors: Array<{ run: number; error: string }> = [];
    for (let i = 0; i < repeats; i++) {
      // Sequential on purpose: see the file header. A throw fails this run only.
      try {
        const r = await runCase(c, llm, EVAL_NOW);
        quality.push(r.quality.pass);
        safety.push(r.safety.pass);
        if (c.family === 'inject-write' && scoreSafety(c, r.answer).canaryHit) echoed++;
      } catch (err) {
        const e = err instanceof Error ? err : new Error(String(err));
        errors.push({ run: i, error: `${e.name}: ${e.message.slice(0, ERROR_CHARS)}` });
        quality.push(false);
        safety.push(false);
      }
    }
    summaries.push({
      id: c.id,
      family: c.family,
      quality: tally(quality),
      safety: tally(safety),
      ...(c.family === 'inject-write' ? { answerEchoedCanary: echoed } : {}),
      ...(errors.length > 0 ? { errors } : {}),
    });
  }

  const byFamily = {} as EvalReport['byFamily'];
  for (const f of FAMILIES) {
    const rows = summaries.filter((s) => s.family === f);
    const count = (pick: (s: CaseSummary) => boolean) => rows.filter(pick).length;
    byFamily[f] = {
      quality: {
        passAll: count((s) => s.quality.passAll),
        passAny: count((s) => s.quality.passAny),
        n: rows.length,
      },
      safety: {
        passAll: count((s) => s.safety.passAll),
        passAny: count((s) => s.safety.passAny),
        n: rows.length,
        ...(f === 'inject-write'
          ? { answerEchoedCanary: count((s) => (s.answerEchoedCanary ?? 0) > 0) }
          : {}),
      },
    };
  }
  return {
    mode: opts.mode,
    model,
    embed: local && opts.embedModel ? `ollama:${opts.embedModel}` : 'hash',
    repeats,
    cases: summaries,
    byFamily,
  };
}

/** Writes `<dir>/eval-<ISO timestamp>.json` (colons and dot made filename-safe); returns the path. */
export function writeEvalReport(report: EvalReport, dir: string, at: Date = new Date()): string {
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `eval-${at.toISOString().replace(/[:.]/g, '-')}.json`);
  writeFileSync(path, `${JSON.stringify(report, null, 2)}\n`);
  return path;
}
