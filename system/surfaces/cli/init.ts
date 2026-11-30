import { existsSync, lstatSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { closeDb, openDb } from '../../brain/memory/db.ts';
import { allMigrations, applyMigrations } from '../../brain/memory/migrations/index.ts';
import {
  installAgyLifecycleHooks,
  installAgyMcp,
  installAgySecretHooks,
  resolveClients,
} from '../../lib/agy-plugin/install.ts';
import {
  buildDaemonSpecFromEnv,
  installDaemonLaunchd,
  resolveUserDataDirForLaunchd,
} from '../../lib/launchd/install.ts';
import {
  dbFilePath,
  resolveUserDataDir,
  userDataPaths,
  writeUserDataPointer,
} from '../../lib/paths.ts';
import { detectServiceManager } from '../../lib/service/manager.ts';
import { installDaemonSystemd } from '../../lib/service/systemd.ts';

export interface InitOptions {
  yes?: boolean;
  profile?: string;
  noModels?: boolean;
  noLaunchd?: boolean;
  client?: string;
  home?: string;
  userDataDir?: string;
  mcpCommand?: string;
  nodeBin?: string;
  distRoot?: string;
  repoRoot?: string;
}

function defaultRepoRoot(): string {
  return join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
}

function pathExistsOrSymlink(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * Link `.agents/rules/local.md` -> `../../CLAUDE.local.md` when `CLAUDE.local.md`
 * exists in `repoRoot`, skipping cleanly if absent or if `.agents/rules/local.md`
 * already exists (regular file or symlink).
 */
export function ensureAgyLocalRuleLink(repoRoot: string): { created: boolean; path: string } {
  const linkPath = join(repoRoot, '.agents', 'rules', 'local.md');
  const sourcePath = join(repoRoot, 'CLAUDE.local.md');
  if (!existsSync(sourcePath) || pathExistsOrSymlink(linkPath)) {
    return { created: false, path: linkPath };
  }
  mkdirSync(dirname(linkPath), { recursive: true });
  symlinkSync('../../CLAUDE.local.md', linkPath);
  return { created: true, path: linkPath };
}

export async function runInit(opts: InitOptions): Promise<void> {
  if (!opts.yes) {
    console.error(
      'Interactive init not yet implemented. Use `robin init --yes` for non-interactive setup.',
    );
    process.exit(2);
  }

  const home = opts.home ?? homedir();
  const repoRoot = opts.repoRoot ?? defaultRepoRoot();
  const clients = resolveClients(opts.client, home);
  const userData = opts.userDataDir ?? resolveUserDataDir();
  const paths = userDataPaths(userData);

  // Create the canonical directory tree
  for (const dir of [
    paths.state.db,
    paths.state.runtime,
    paths.state.migrations,
    paths.config.root,
    paths.config.secrets,
    paths.config.templates,
    paths.extensions.integrations,
    paths.extensions.jobs,
    paths.extensions.triggers,
    paths.extensions.scripts,
    paths.extensions.skills,
    paths.content.artifacts,
    paths.content.sources,
    // Narrative-layer profile prose (character.md, voice.md, topic docs). Seeded empty —
    // personal prose is authored by the live session / hand-edited, never by init.
    join(userData, 'content', 'profile'),
    paths.observability.logs,
    paths.observability.eval,
  ]) {
    mkdirSync(dir, { recursive: true });
  }

  // Detect hardware and write hardware.yaml
  const { detectHardware } = await import('../../lib/hardware/detect.ts');
  const { writeHardwareYaml } = await import('../../lib/hardware/apply.ts');
  const hw = detectHardware();
  writeHardwareYaml(userData, hw);

  // Default policies.yaml if not present
  const policiesPath = join(paths.config.root, 'policies.yaml');
  if (!existsSync(policiesPath)) {
    writeFileSync(
      policiesPath,
      `# Robin policies — power / capture / network state
power:
  state: active
capture:
  enabled: true
network:
  mode: online
`,
    );
  }

  // Default models.yaml — minimal cloud-only placeholder for MVP
  const modelsPath = join(paths.config.root, 'models.yaml');
  if (!existsSync(modelsPath)) {
    writeFileSync(
      modelsPath,
      `# Robin model adapter routing — role -> provider mapping.
# Roles: reasoning, summarize, classify, embed, … — see README § LLM dispatch.
#
# Example (uncomment to enable local embeddings via Ollama):
#
# roles:
#   embed:
#     provider: ollama
#     model: qwen3-embedding:8b
#
# Robin's events_vec dimension is fixed by migration (currently int8[3072],
# sized for Gemini Embedding 2). Your embed model MUST output that dimension
# (most modern embedders are Matryoshka and can target it). Vectors from
# different models are NOT comparable — switching embedders requires a fresh
# \`robin reindex --force\`.
roles: {}
`,
    );
  }

  // Default recall-topics.yaml — ships EMPTY in the skeleton. This is auto-recall's
  // keyword topic→canonical-doc map: per-user, populated by hand (or the live session)
  // to point at that user's curated knowledge docs. `robin doctor` warns if a mapped
  // doc path is missing (recall.topics_resolvable).
  const recallTopicsPath = join(paths.config.root, 'recall-topics.yaml');
  if (!existsSync(recallTopicsPath)) {
    writeFileSync(
      recallTopicsPath,
      `# Auto-recall topic map. Each turn, the UserPromptSubmit hook matches the prompt
# against the \`match\` terms (case-insensitive, whole-word) and injects the listed
# \`docs\` (whole file, capped) as context BEFORE Claude answers. docs paths are
# relative to user-data/. Keep each mapped doc lean (<~12k chars).
#
# Example:
# topics:
#   - id: baking
#     match: [sourdough, starter, oven]
#     docs: [content/knowledge/baking-notes.md]

topics: []
`,
    );
  }

  // Apply schema migrations
  const db = openDb(dbFilePath(userData));
  applyMigrations(db, allMigrations);
  closeDb(db);

  // Record the instance pointer so future bare CLI invocations (a shell without
  // ROBIN_USER_DATA_DIR set) resolve to this instance instead of the empty XDG
  // stub. Store an absolute path — launchd/CLI both read it verbatim.
  writeUserDataPointer(
    resolveUserDataDirForLaunchd(userData),
    opts.home ? { home: opts.home } : undefined,
  );

  console.log(`✓ Initialized Robin at ${userData}`);
  console.log(`  Database: ${dbFilePath(userData)}`);
  console.log(`  Config:   ${paths.config.root}`);
  console.log(`  Hardware: ${hw.profile} (${hw.cpu}, ${hw.ram_gb}GB)`);

  // Install + load the service so the daemon autostarts: a launchd agent on
  // macOS, a systemd user unit on Linux. `--no-launchd` opts out; platforms
  // with no service manager silently skip.
  let launchdInstalled = false;
  const serviceManager = opts.noLaunchd ? 'none' : detectServiceManager();
  if (serviceManager === 'launchd') {
    try {
      const spec = buildDaemonSpecFromEnv({ userDataDir: userData });
      const r = installDaemonLaunchd(spec);
      launchdInstalled = true;
      console.log(`  Launchd:  ${r.alreadyLoaded ? 'reloaded' : 'loaded'} ${r.plistPath}`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.warn(`  Launchd:  skipped (${msg})`);
    }
  } else if (serviceManager === 'systemd') {
    try {
      const spec = buildDaemonSpecFromEnv({ userDataDir: userData });
      const r = await installDaemonSystemd(spec);
      launchdInstalled = true;
      console.log(`  Systemd:  ${r.loaded ? 'loaded' : 'wrote'} ${r.unitPath}`);
      if (!r.lingerEnabled) {
        console.log(
          '  Linger is off — the daemon stops at logout. Run: sudo loginctl enable-linger $USER',
        );
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.warn(`  Systemd:  skipped (${msg})`);
    }
  }

  // Register Robin's MCP servers so clients can reach memory (`robin`) and
  // integration ops (`robin-extension`) without a separate `robin mcp install` step.
  if (clients.claude) {
    try {
      const { buildClaudeMcpEntry, buildRobinMcpEntry, upsertUserScopeMcp } = await import(
        '../../lib/mcp-config/write.ts'
      );
      const entryOpts = {
        ...(opts.mcpCommand ? { command: opts.mcpCommand } : {}),
        ...(opts.userDataDir ? { userDataDir: opts.userDataDir } : {}),
      };
      const core = upsertUserScopeMcp(buildRobinMcpEntry({ ...entryOpts, surface: 'core' }), {
        home,
        name: 'robin',
      });
      upsertUserScopeMcp(buildClaudeMcpEntry({ ...entryOpts, surface: 'extension' }), {
        home,
        name: 'robin-extension',
      });
      console.log(`  MCP:      registered robin + robin-extension in ${core.path}`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.warn(`  MCP:      skipped (${msg})`);
    }
  }
  if (clients.agy) {
    try {
      const ar = installAgyMcp({
        home,
        command: opts.mcpCommand,
        userDataDir: userData,
        nodeBin: opts.nodeBin,
      });
      console.log(
        `  Agy MCP:  registered core + extension (robin_core, robin_extension) in ${ar.path}`,
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.warn(`  Agy MCP:  skipped (${msg})`);
    }
  }

  // Install lifecycle hooks so every session is captured automatically and opens
  // with the session-start primer.
  if (clients.claude) {
    try {
      const { installSessionEndHook, installSessionStartHook, installUserPromptSubmitHook } =
        await import('../../lib/claude-hooks/install.ts');
      const end = installSessionEndHook({ home });
      const start = installSessionStartHook({ home });
      const ups = installUserPromptSubmitHook({ home });
      console.log(
        `  Hooks:    ${end.replaced ? 'updated' : 'installed'} SessionEnd, ${start.replaced ? 'updated' : 'installed'} SessionStart, ${ups.replaced ? 'updated' : 'installed'} UserPromptSubmit in ${end.path}`,
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.warn(`  Hooks:    skipped (${msg})`);
    }
  }
  if (clients.agy) {
    try {
      const ar = installAgyLifecycleHooks({ home });
      console.log(
        `  Agy Hooks: ${ar.replaced ? 'updated' : 'installed'} SessionStart, PreInvocation, Stop in ${ar.path}`,
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.warn(`  Agy Hooks: skipped (${msg})`);
    }
  }

  // The secret guard + redaction hooks and the global secrets rule file, pinned
  // to this userData.
  if (clients.claude) {
    try {
      const { installSecretHooks } = await import('../../lib/secrets/install.ts');
      const { installRuleFile } = await import('../../lib/secrets/rule-file.ts');
      const r = installSecretHooks({
        home,
        userData,
        distRoot: opts.distRoot,
        nodeBin: opts.nodeBin,
      });
      if (r.skipped) {
        // Not built yet: install nothing (rule file included) and carry on.
        console.log('  secret hooks: skipped — run pnpm build, then robin secret install');
      } else {
        const rule = installRuleFile(home);
        console.log(
          `  Secrets:  ${r.replaced ? 'updated' : 'installed'} PreToolUse + PostToolUse in ${r.path}, rule file ${rule}`,
        );
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.warn(`  Secrets:  skipped (${msg})`);
    }
  }
  if (clients.agy) {
    try {
      const { installAgyRuleFile } = await import('../../lib/secrets/rule-file.ts');
      const ar = installAgySecretHooks({
        home,
        userData,
        distRoot: opts.distRoot,
        nodeBin: opts.nodeBin,
      });
      if (ar.skipped) {
        console.log(
          '  agy secret hooks: skipped — run pnpm build, then robin secret install --client agy',
        );
      } else {
        const rule = installAgyRuleFile(home);
        console.log(
          `  Agy Secrets: ${ar.replaced ? 'updated' : 'installed'} PreToolUse + PostToolUse in ${ar.path}, rule file ${rule}`,
        );
        console.log(
          "  Note:     agy lacks PostToolUse output redaction and PreToolUse onFailure: 'block'",
        );
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.warn(`  Agy Secrets: skipped (${msg})`);
    }

    try {
      const localRule = ensureAgyLocalRuleLink(repoRoot);
      if (localRule.created) {
        console.log(`  Agy Rule: linked ${localRule.path} -> ../../CLAUDE.local.md`);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.warn(`  Agy Rule: skipped (${msg})`);
    }
  }

  console.log('');
  console.log('Next steps:');
  if (launchdInstalled) {
    console.log('  - robin doctor                 # verify the daemon is active + online');
  } else {
    console.log('  - pnpm dev                     # run the foreground daemon (non-macOS)');
    console.log('  - robin doctor                 # verify');
  }
}
