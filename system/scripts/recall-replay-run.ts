import { writeFile } from 'node:fs/promises';
import { buildDispatcherFromConfig } from '../brain/llm/build-dispatcher.ts';
import type { LLMDispatcher } from '../brain/llm/dispatcher.ts';
import { closeDb, openDb, type RobinDb } from '../brain/memory/db.ts';
import {
  type HeadToHeadReport,
  runHeadToHeadReplay,
  runReplay,
} from '../brain/memory/recall-replay.ts';
import { loadModels } from '../kernel/config/load.ts';
import { dbFilePath, resolveUserDataDir } from '../lib/paths.ts';
import { loadEnvFile } from '../lib/secrets/load-env.ts';

/**
 * Offline recall-replay run (Wave C + Fast-Recall Parity Gate):
 *
 *   pnpm exec tsx system/scripts/recall-replay-run.ts --limit 25 --out <path>
 *   pnpm exec tsx system/scripts/recall-replay-run.ts --compare --limit 30 --out <path>
 *
 * In default mode, replays captured prompts through wide Gemini vec recall and
 * sweeps candidate distance floors.
 *
 * In `--compare` mode, runs the two-pool head-to-head parity gate (`local` vs
 * `gemini`) across an unstratified general pool (auto Hit@4/MRR, manual Hit@10,
 * correction FP-prompt rate, informational habits) and a correction-triggering
 * pool (sweeping local correction cosine floor), returning explicit
 * `{ gatePassed, autoPassed, manualPassed, correctionsPassed, recommendedFloors }`.
 * Replay queries pass `deferLog: () => {}` so `recall_log` stays untouched.
 */

export interface RecallReplayCliArgs {
  compare: boolean;
  limit: number;
  correctionLimit: number;
  out: string | undefined;
}

export interface RecallReplayCliDeps {
  db?: RobinDb;
  llm?: LLMDispatcher;
  stdout?: (text: string) => void;
  stderr?: (text: string) => void;
}

export function parseRecallReplayArgs(argv: string[]): RecallReplayCliArgs {
  let compare = false;
  let explicitLimit: number | undefined;
  let correctionLimit = 20;
  let out: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--compare') {
      compare = true;
    } else if (arg === '--limit') {
      explicitLimit = Number(argv[++i]);
    } else if (arg.startsWith('--limit=')) {
      explicitLimit = Number(arg.slice('--limit='.length));
    } else if (arg === '--correction-limit') {
      correctionLimit = Number(argv[++i]);
    } else if (arg.startsWith('--correction-limit=')) {
      correctionLimit = Number(arg.slice('--correction-limit='.length));
    } else if (arg === '--out') {
      out = argv[++i];
    } else if (arg.startsWith('--out=')) {
      out = arg.slice('--out='.length);
    }
  }
  const defaultLimit = compare ? 30 : 25;
  const limit =
    explicitLimit !== undefined && Number.isFinite(explicitLimit) && explicitLimit > 0
      ? Math.floor(explicitLimit)
      : defaultLimit;
  if (!Number.isFinite(correctionLimit) || correctionLimit <= 0) correctionLimit = 20;
  return { compare, limit, correctionLimit: Math.floor(correctionLimit), out };
}

function formatPct(n: number): string {
  return `${(n * 100).toFixed(1)}%`;
}

function formatCompareLines(report: HeadToHeadReport): string[] {
  const { general, correctionPool, recommendedFloors } = report;
  const lines: string[] = [
    `compare: model=${report.localModel ?? 'unknown'} gatePassed=${report.gatePassed} autoPassed=${report.autoPassed} manualPassed=${report.manualPassed} correctionsPassed=${report.correctionsPassed}`,
    `  auto (n=${general.auto.gemini.evaluatedPrompts}/${general.samples}): gemini Hit@4=${formatPct(general.auto.gemini.hitAt4)} MRR=${general.auto.gemini.mrr.toFixed(3)} | local Hit@4=${formatPct(general.auto.local.hitAt4)} MRR=${general.auto.local.mrr.toFixed(3)}`,
    `  manual (n=${general.manual.gemini.evaluatedPrompts}/${general.samples}): gemini Hit@10=${formatPct(general.manual.gemini.hitAt10)} | local Hit@10=${formatPct(general.manual.local.hitAt10)}`,
    `  corrections (pool=${correctionPool.samples}, items=${correctionPool.totalGeminiItems}): recall=${formatPct(correctionPool.recallAtRecommended)} @ minSim=${correctionPool.recommendedFloor.toFixed(2)} | general FP prompt rate: gemini=${formatPct(general.corrections.gemini.fpPromptRate)} local=${formatPct(general.corrections.localAtRecommended.fpPromptRate)}`,
    `  recommendedFloors: maxDistance=${recommendedFloors.maxDistance} lexMaxDistance=${recommendedFloors.lexMaxDistance} sensitiveMaxDistance=${recommendedFloors.sensitiveMaxDistance} correctionMinSim=${recommendedFloors.correctionMinSim}`,
    `  habits (informational, non-gating): gemini=${general.habits.geminiMatchedPrompts}/${general.samples} local=${general.habits.localMatchedPrompts}/${general.samples} overlap=${general.habits.overlapPrompts}`,
    `  judges: judgeFailures=${report.judgeFailures}/${report.attemptedJudges} correctionJudgeFailures=${report.correctionJudgeFailures}/${report.attemptedCorrectionJudges}`,
  ];
  for (const m of general.habits.matches) {
    const gemSummary =
      m.gemini.map((h) => `#${h.habitId}(${h.similarity.toFixed(2)}): ${h.statement}`).join('; ') ||
      'none';
    const locSummary =
      m.local.map((h) => `#${h.habitId}(${h.similarity.toFixed(2)}): ${h.statement}`).join('; ') ||
      'none';
    lines.push(
      `    habit prompt="${m.prompt.slice(0, 70)}": gemini=[${gemSummary}] | local=[${locSummary}]`,
    );
  }
  return lines;
}

export async function runRecallReplayCli(
  argv: string[],
  deps: RecallReplayCliDeps = {},
): Promise<number> {
  const { compare, limit, correctionLimit, out } = parseRecallReplayArgs(argv);
  const stdout = deps.stdout ?? ((s: string) => console.log(s));
  const stderr = deps.stderr ?? ((s: string) => console.error(s));

  const ownsDb = !deps.db;
  let userData: string | undefined;
  const ensureUserData = () => {
    if (!userData) {
      userData = resolveUserDataDir();
      loadEnvFile(userData);
    }
    return userData;
  };
  const llm = deps.llm ?? buildDispatcherFromConfig(loadModels(ensureUserData()));
  const db = deps.db ?? openDb(dbFilePath(ensureUserData()));

  try {
    if (compare) {
      const report = await runHeadToHeadReplay(db, llm, {
        generalLimit: limit,
        correctionLimit,
      });
      const json = `${JSON.stringify({ ts: new Date().toISOString(), generalLimit: limit, correctionLimit, ...report }, null, 2)}\n`;
      if (out) {
        await writeFile(out, json);
        for (const line of formatCompareLines(report)) stdout(line);
        stdout(
          `  report → ${out} (judgeFailures=${report.judgeFailures}/${report.attemptedJudges}, correctionJudgeFailures=${report.correctionJudgeFailures}/${report.attemptedCorrectionJudges})`,
        );
      } else {
        if (deps.stdout) deps.stdout(json);
        else process.stdout.write(json);
        for (const line of formatCompareLines(report)) stderr(line);
      }
      const allHitJudgesFailed =
        report.attemptedJudges > 0 && report.judgeFailures >= report.attemptedJudges;
      const allCorrJudgesFailed =
        report.attemptedCorrectionJudges > 0 &&
        report.correctionJudgeFailures >= report.attemptedCorrectionJudges;
      if (report.correctionJudgeFailures > 0 && !allCorrJudgesFailed) {
        stderr(
          `replay: WARNING — ${report.correctionJudgeFailures}/${report.attemptedCorrectionJudges} correction judge call(s) failed; unjudged items default to false-positive and may distort correctionsPassed.`,
        );
      }
      if (allHitJudgesFailed || allCorrJudgesFailed) {
        const reasons: string[] = [];
        if (allHitJudgesFailed) {
          reasons.push(
            `every hit judge call failed (${report.judgeFailures}/${report.attemptedJudges})`,
          );
        }
        if (allCorrJudgesFailed) {
          reasons.push(
            `every correction judge call failed (${report.correctionJudgeFailures}/${report.attemptedCorrectionJudges})`,
          );
        }
        stderr(
          `replay: ${reasons.join('; ')} — the comparison is all-false garbage, not a measurement. Check the classify role assignment in models.yaml.`,
        );
        return 1;
      }
      return 0;
    }

    const report = await runReplay(db, llm, { promptLimit: limit });
    const json = `${JSON.stringify({ ts: new Date().toISOString(), promptLimit: limit, ...report }, null, 2)}\n`;
    if (out) {
      await writeFile(out, json);
      stdout(
        `replay: ${report.samples} prompts, ${report.judgedPairs} judged pairs, ${report.judgeFailures} judge failures → ${out}`,
      );
    } else {
      if (deps.stdout) deps.stdout(json);
      else process.stdout.write(json);
    }
    if (report.samples > 0 && report.judgeFailures === report.samples) {
      stderr(
        'replay: EVERY judge call failed — the sweep is all-false garbage, not a measurement. Check the classify role assignment in models.yaml.',
      );
      return 1;
    }
    return 0;
  } finally {
    if (ownsDb) closeDb(db);
  }
}

async function main(): Promise<void> {
  process.exitCode = await runRecallReplayCli(process.argv.slice(2));
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    console.error(err instanceof Error ? (err.stack ?? err.message) : String(err));
    process.exitCode = 1;
  });
}
