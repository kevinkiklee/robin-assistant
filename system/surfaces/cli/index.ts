#!/usr/bin/env node
import { argv, exit } from 'node:process';
import { VERSION } from '../../lib/version.ts';
import { loadCliEnv, loadsCliEnv } from './cli-env.ts';

function extractFlag(args: string[], prefix: string): string | undefined {
  const found = args.find((a) => a.startsWith(prefix));
  return found?.slice(prefix.length);
}

function printHelp(all = false): void {
  // Robin runs as a daemon and is driven through Claude (the MCP tools). The CLI
  // is deliberately tiny: setup, re-auth, and a health check are the only things a
  // user normally runs. Everything else is automatic, conversational (MCP), or
  // host-invoked — shown only under `robin help --all`.
  const primary = `robin ${VERSION}

USAGE
  robin <command> [options]

Robin runs in the background and is driven through Claude (the MCP tools).
You rarely need the CLI — typically just these:

COMMANDS
  init              One-time setup: daemon, MCP servers, capture hooks, schema [--client claude|agy|all]
  reauth <name>     Re-authorize an integration's OAuth (gmail | google_calendar | <custom>)
  doctor            Health check: daemon, environment, integrations, runtime state

Run \`robin help --all\` for advanced + maintenance commands.`;

  const advanced = `
ADVANCED
  agent "<goal>"        Run a guarded agentic task (--handler=A..L | --write, --cwd=, --max-turns=, --budget=, [--backend=claude|agy] [--model=<name>], --force)
  beliefs review        Manage the belief-candidate queue (promote <id> | reject <id> | backfill-provenance)
  beliefs triage --older-than <days> [--provenance <class>] [--held] --reject [--apply]
                        Bulk-reject old pending candidates (dry-run unless --apply)
  beliefs canonicalize [--apply] Collapse duplicate belief heads onto canonical topics (dry-run default)
  beliefs hygiene [--backlog]      Merge topics that track the same fact (LLM-judged; --backlog sweeps all)
  beliefs reconcile [--apply] [--include-expired]   LLM-judge conflicted candidates vs heads (dry-run default)
  entities hygiene [--apply] [--backlog] [--nominate-only]
                        Merge entities that are one thing under several names (LLM-judged; dry-run default)
  corrections topics [--apply] [--limit=N]
                        LLM-link topic-less corrections to the belief topic they correct
                        (so apply-corrections can act on them; dry-run default)
  habits [--all]        Inferred behavioral habits (--all incl. retired, --status=soft|graduated|retired)
  recommendations       Recommendation ledger + acted-rate calibration (--status=<s>)
  recommendations dedupe [--apply]   Supersede duplicate open recs, keep newest (dry-run default)
  actions list [--status <s>] [--limit N]   External-action ledger (unknown rows first; read-only)
  actions show <id>     One ledger row in full, body included
  rules proposals | list   Rule proposals waiting for a decision / the current rules
  rules accept <id> | reject <id>   Decide a rule proposal (interactive terminal only)
  predictions specs [--backfill [--apply] [--limit=N]]
                        Open predictions' resolution specs; --backfill LLM-proposes
                        specs for spec-less open rows (dry-run default)
  publish / published   Publish an HTML page (or markdown) to the web / list published
  import <dir>          Import NDJSON dumps from content/imported-from-<source>/
  biographer            Run a bounded entity/relation extraction pass (--limit=N, --dry-run)
  reindex --force       Rebuild the vector index (repair; normal backfill is automatic)
  reindex --local       Backfill the local (offline) embedding index [--limit=N] [--force to rebuild]
  alerts [--all]        List open health alerts (--all includes resolved/acked history)
  alerts ack <id>       Acknowledge an alert by id
  accounts [use <name>] Claude credential status; pin one for manual rotation
  quota [begin|end [label] | log]   Claude Code + agy subscription quota; measure one task
  secret begin <provider> <NAME> [--rotate|--get] [--to <path> [--as VAR]]
                        Get or create an API key through Claude in Chrome (prints the recipe)
  secret arm --tab <id> | set <NAME> [--from-clipboard|--wait|--stdin] [--to <path>] | abort
                        Blind key window: open it, save the copied key, or abandon it
  secret list | log [--limit N] | deliveries [--prune] | deliver <NAME> | import
                        Vault names + fingerprints (never values), history, delivery targets
  secret exec <NAME>... -- <cmd> | pipe <NAME> -- <cmd> | restart
                        Run with keys in env; send one to a service CLI (operator dialog); bounce the daemon
  metrics --agents      Per-handler agent ROI: runs, spend, outcomes, last did-work
  memory audit-sample [N]   Recent extractions grouped by personal domain
  memory compact-sessions [--apply]   Keep only the operator's turns in captured sessions > 90 days old
  memory degate [--heads] [--apply] [--llm] [--out=f.json] [--from=f.json]
                        Cull engineering belief candidates, or with --heads retract
                        engineering live beliefs (reversible; dry-run default)
  memory prune-noise [--apply] [--rebuild]
                        Drop vectors for kinds the embed policy denies (dry-run default;
                        --rebuild repacks events_vec — stop the daemon first)
  recall [--debug] <q>  Search memory (RRF hybrid); --debug prints scores/distances
  ingest-docs           Index content/* now (also runs automatically every 10 min)
  ingest-archive <dir>  Ingest text files from a directory into Robin memory
  db backup|restore|vacuum   Database maintenance
  db merge-entities --from=<groups.json> [--apply]
                             Merge duplicate entities (dry-run unless --apply)
  pause | resume        Pause / resume scheduled work
  claude [--offline|--online] [-- args]   Open Claude Code (local Ollama model when offline)
  offline-profile install --fast <tag> --big <tag> [--default fast|big] [--big-needs-wired-limit]   Write the offline Claude Code profile
  offline | online      Block / restore outbound network
  incognito [--for=1h|off]  Disable (or re-enable) session capture

MAINTENANCE / INTERNAL (run automatically or by the host — init handles setup)
  cloud status|dry-run|cutover|rollback --host <alias>
                               Move Robin between this Mac and a VM (one writer; docs/CLOUD-VM.md)
  watchdog          VM only: ping the operator if the daemon stops answering
  reap [--dry-run]  VM only: kill leftover children (>6 h) in the daemon's cgroup
  daemon [install|uninstall]   The daemon (launchd-managed)
  mcp core [--offline] | extension  MCP servers (Claude Code / agy spawn these over stdio)
  mcp remote [--port N]        OAuth MCP over HTTP for claude.ai connectors (read / read+write)
  mcp install [--client claude|agy|all]
                               Register MCP servers in ~/.claude.json and/or agy plugin
  hooks install | uninstall [--client claude|agy|all]
                               Claude Code / agy lifecycle hooks
  secret install | uninstall [--client claude|agy|all]
                               Secret guard/redaction hooks + rule file
  primer                       Print the session-start primer (used by the hook)`;

  console.log(all ? `${primary}\n${advanced}\n` : `${primary}\n`);
}

async function main(): Promise<void> {
  const args = argv.slice(2);
  const cmd = args[0];
  // Secrets first, so every command (agent, biographer, …) uses the credential
  // chain. The daemon loads (and logs) its own in Daemon.start().
  // Cloud role: a locked Mac copy refuses everything but `cloud`/help/version —
  // before secrets load or any command can touch the DB. No role file = no-op.
  {
    const { lockedCliRefusal } = await import('../../lib/cloud/role.ts');
    const { resolveUserDataDir } = await import('../../lib/paths.ts');
    let refusal: string | null = null;
    try {
      // `robin daemon` (the service entry point) is left to Daemon.start(), which
      // logs and exits 0 under a lock. launchd KeepAlive / systemd Restart=always
      // respawn on exit 0 too; that loop is bounded because cutover boots out and
      // disables the service labels. Installing or uninstalling the service is
      // refused here, belt and braces for the SessionStart hook that calls
      // `daemon install`.
      const daemonRun = cmd === 'daemon' && args[1] !== 'install' && args[1] !== 'uninstall';
      if (!daemonRun) refusal = lockedCliRefusal(resolveUserDataDir(), cmd);
    } catch {
      /* no resolvable user-data dir: nothing can be locked */
    }
    if (refusal) {
      console.error(refusal);
      exit(1);
    }
  }
  // `daemon`, `secret` and `claude` skip it (see loadsCliEnv).
  if (loadsCliEnv(cmd)) loadCliEnv();

  switch (cmd) {
    case undefined:
    case '--help':
    case '-h':
    case 'help': {
      printHelp(args.includes('--all') || args.includes('-a'));
      exit(0);
      break;
    }

    case '--version':
    case '-v': {
      console.log(VERSION);
      exit(0);
      break;
    }

    case 'cloud': {
      const { runCloudCommand } = await import('./cloud.ts');
      exit(await runCloudCommand(args.slice(1)));
      break;
    }

    case 'agent': {
      const { runAgentCommand } = await import('./agent.ts');
      await runAgentCommand(args.slice(1));
      return;
    }

    case 'beliefs': {
      const sub = args[1];
      const beliefs = await import('./beliefs.ts');
      const { runBeliefsReview, runBeliefsPromote, runBeliefsReject, runBeliefsCanonicalizeCmd } =
        beliefs;
      const limitFlag = extractFlag(args, '--limit=');
      const reason = extractFlag(args, '--reason=');
      const statusFlag = extractFlag(args, '--status=');
      const status =
        statusFlag === 'pending' || statusFlag === 'promoted' || statusFlag === 'rejected'
          ? statusFlag
          : undefined;
      const opts: import('./beliefs.ts').BeliefsCliOptions = {
        ...(status ? { status } : {}),
        ...(limitFlag ? { limit: Number(limitFlag) } : {}),
        ...(reason ? { reason } : {}),
      };
      if (sub === undefined || sub === 'review' || sub === 'list') {
        runBeliefsReview(opts);
        exit(0);
      }
      if (sub === 'promote' || sub === 'reject') {
        const idArg = args[2];
        const id = idArg ? Number(idArg) : NaN;
        if (!Number.isInteger(id)) {
          console.error(`usage: robin beliefs ${sub} <id> [--reason=...]`);
          exit(2);
        }
        try {
          exit(sub === 'promote' ? runBeliefsPromote(id, opts) : runBeliefsReject(id, opts));
        } catch (err) {
          console.error(err instanceof Error ? err.message : String(err));
          exit(1);
        }
      }
      if (sub === 'hygiene') {
        try {
          const { runBeliefsHygieneCmd } = await import('./beliefs.ts');
          await runBeliefsHygieneCmd({ backlog: args.includes('--backlog') });
          exit(0);
        } catch (err) {
          console.error(err instanceof Error ? err.message : String(err));
          exit(1);
        }
      }
      if (sub === 'reconcile') {
        try {
          const { runBeliefsReconcileCmd } = await import('./beliefs.ts');
          await runBeliefsReconcileCmd({
            apply: args.includes('--apply'),
            includeExpired: args.includes('--include-expired'),
            ...(limitFlag ? { limit: Number(limitFlag) } : {}),
          });
          exit(0);
        } catch (err) {
          console.error(err instanceof Error ? err.message : String(err));
          exit(1);
        }
      }
      if (sub === 'triage') {
        // Strict parsing lives in beliefs.ts: bad input is a usage error, never a wider selection.
        try {
          const { runBeliefsTriageCmd } = await import('./beliefs.ts');
          exit(runBeliefsTriageCmd(args.slice(2)));
        } catch (err) {
          console.error(err instanceof Error ? err.message : String(err));
          exit(1);
        }
      }
      if (sub === 'canonicalize') {
        try {
          runBeliefsCanonicalizeCmd({ apply: args.includes('--apply') });
          exit(0);
        } catch (err) {
          console.error(err instanceof Error ? err.message : String(err));
          exit(1);
        }
      }
      if (sub === 'backfill-provenance') {
        const { backfillProvenance } = await import('../../brain/memory/backfill-provenance.ts');
        const { openDb } = await import('../../brain/memory/db.ts');
        const { allMigrations, applyMigrations } = await import(
          '../../brain/memory/migrations/index.ts'
        );
        const { dbFilePath, resolveUserDataDir } = await import('../../lib/paths.ts');
        const userData = resolveUserDataDir();
        const db = openDb(dbFilePath(userData));
        applyMigrations(db, allMigrations);
        const result = backfillProvenance(db);
        db.close();
        console.log(JSON.stringify(result));
        exit(0);
      }
      console.error(`Unknown beliefs subcommand: ${sub}`);
      exit(2);
      break;
    }

    case 'entities': {
      if (args[1] !== 'hygiene') {
        console.error(
          'usage: robin entities hygiene [--apply] [--backlog] [--nominate-only] [--limit=N]',
        );
        exit(2);
      }
      try {
        const { runEntitiesHygieneCmd } = await import('./entities.ts');
        const limit = extractFlag(args, '--limit=');
        await runEntitiesHygieneCmd({
          apply: args.includes('--apply'),
          backlog: args.includes('--backlog'),
          nominateOnly: args.includes('--nominate-only'),
          ...(limit ? { limit: Number(limit) } : {}),
        });
        exit(0);
      } catch (err) {
        console.error(err instanceof Error ? err.message : String(err));
        exit(1);
      }
      break;
    }

    case 'habits': {
      const { runHabitsCli } = await import('./habits.ts');
      await runHabitsCli(args.slice(1));
      exit(0);
      break;
    }

    case 'recommendations': {
      const { runRecommendationsCli } = await import('./recommendations.ts');
      await runRecommendationsCli(args.slice(1));
      exit(0);
      break;
    }

    case 'actions': {
      const { runActionsCommand } = await import('./actions.ts');
      exit(runActionsCommand(args.slice(1)));
      break;
    }

    case 'rules': {
      const { runRulesCommand } = await import('./rules.ts');
      exit(runRulesCommand(args.slice(1)));
      break;
    }

    case 'predictions': {
      try {
        const { runPredictionsCli } = await import('./predictions.ts');
        await runPredictionsCli(args.slice(1));
        exit(0);
      } catch (err) {
        console.error(err instanceof Error ? err.message : String(err));
        exit(1);
      }
      break;
    }

    case 'doctor': {
      if (args.includes('--emit-runbook')) {
        const { emitRunbook } = await import('./doctor.ts');
        const write = args.includes('--write');
        const r = emitRunbook({ write });
        console.log(
          write
            ? `Runbook ${r.existed ? 'updated' : 'created'} at ${r.path}`
            : `Dry run: nothing written. Re-run with --write to update ${r.path}`,
        );
        exit(0);
      }
      const json = args.includes('--json');
      const fix = args.includes('--fix');
      const { printDoctorHuman, runDoctor } = await import('./doctor.ts');
      const report = await runDoctor({ version: VERSION, fix });
      if (json) {
        console.log(JSON.stringify(report, null, 2));
      } else {
        printDoctorHuman(report);
        // Consolidated view: doctor also shows per-integration health and the
        // current runtime state (formerly the separate `integrations`/`status`
        // commands), so one command answers "is everything OK?".
        const { runIntegrationsReport, printIntegrationsHuman } = await import('./integrations.ts');
        const { runStatus } = await import('./power.ts');
        console.log('');
        printIntegrationsHuman(runIntegrationsReport());
        console.log('');
        runStatus(false);
      }
      exit(report.summary.exit_code);
      break;
    }

    case 'watchdog':
    case 'reap': {
      const { detectServiceManager } = await import('../../lib/service/manager.ts');
      if (process.platform !== 'linux' || detectServiceManager() !== 'systemd') {
        console.log(`${cmd}: only runs on a Linux systemd host; nothing to do`);
        exit(0);
      }
      if (cmd === 'watchdog') {
        const { resolveUserDataDir } = await import('../../lib/paths.ts');
        const { watchdog } = await import('../../lib/cloud/watchdog.ts');
        const r = await watchdog({ userData: resolveUserDataDir() });
        console.log(`watchdog: ${r}`);
        exit(0);
      }
      const { reap } = await import('../../lib/cloud/reap.ts');
      const { execFile } = await import('node:child_process');
      const exec = (c: string, a: string[]): Promise<{ stdout: string }> =>
        new Promise((resolve, reject) => {
          execFile(c, a, (err, stdout) =>
            err ? reject(err) : resolve({ stdout: String(stdout) }),
          );
        });
      await reap({ exec, dryRun: args.includes('--dry-run') });
      exit(0);
      break;
    }

    case 'daemon': {
      const sub = args[1];
      if (sub === 'install') {
        // Explicit refusal (belt and braces with the top-level guard): the
        // SessionStart hook calls `daemon install` and must not revive a locked Mac.
        const { lockedCliRefusal } = await import('../../lib/cloud/role.ts');
        const { resolveUserDataDir } = await import('../../lib/paths.ts');
        const refusal = lockedCliRefusal(resolveUserDataDir(), 'daemon');
        if (refusal) {
          console.error(refusal);
          exit(1);
        }
      }
      let serviceManager: 'launchd' | 'systemd' | 'none' = 'none';
      if (sub === 'install' || sub === 'uninstall') {
        const { detectServiceManager } = await import('../../lib/service/manager.ts');
        serviceManager = detectServiceManager();
        if (serviceManager === 'none') {
          const hint =
            process.platform === 'linux'
              ? ' If systemd is installed, log in over SSH as this user (a user session provides XDG_RUNTIME_DIR) and retry.'
              : '';
          console.error(
            `no service manager found; run \`robin daemon --foreground\` under your own supervisor${hint}`,
          );
          exit(1);
        }
      }
      if (sub === 'install') {
        const { installDaemonLaunchd, buildDaemonSpecFromEnv } = await import(
          '../../lib/launchd/install.ts'
        );
        try {
          const spec = buildDaemonSpecFromEnv();
          if (serviceManager === 'systemd') {
            const { installDaemonSystemd, daemonEnvPath } = await import(
              '../../lib/service/systemd.ts'
            );
            const r = await installDaemonSystemd(spec);
            console.log(`Installed systemd user unit at ${r.unitPath}`);
            console.log(`  Data:   ${spec.userDataDir}`);
            console.log(`  Env:    ${daemonEnvPath(spec.userDataDir)}`);
            if (!r.lingerEnabled) {
              console.log(
                'Linger is off — the daemon stops at logout. Run: sudo loginctl enable-linger $USER',
              );
            }
            exit(0);
          }
          const r = installDaemonLaunchd(spec);
          console.log(`${r.alreadyLoaded ? 'Reloaded' : 'Loaded'} launchd agent at ${r.plistPath}`);
          console.log(`  Daemon: ${spec.nodePath} ${spec.cliPath} daemon --foreground`);
          console.log(`  Data:   ${spec.userDataDir}`);
          exit(0);
        } catch (err) {
          console.error(err instanceof Error ? err.message : String(err));
          exit(1);
        }
      }
      if (sub === 'uninstall') {
        const { uninstallDaemonLaunchd } = await import('../../lib/launchd/install.ts');
        try {
          if (serviceManager === 'systemd') {
            const { uninstallDaemonSystemd } = await import('../../lib/service/systemd.ts');
            const r = await uninstallDaemonSystemd();
            console.log(
              r.removed
                ? `Removed systemd user unit at ${r.unitPath}`
                : `No systemd user unit at ${r.unitPath}`,
            );
            exit(0);
          }
          const r = uninstallDaemonLaunchd();
          console.log(
            r.removed
              ? `Removed launchd agent at ${r.plistPath}`
              : `No launchd agent at ${r.plistPath}`,
          );
          exit(0);
        } catch (err) {
          console.error(err instanceof Error ? err.message : String(err));
          exit(1);
        }
      }
      const fg = args.includes('--foreground') || args.includes('-f');
      const { Daemon } = await import('../../kernel/runtime/daemon.ts');
      const daemon = new Daemon();
      // Register a simple test handler so end-to-end tests can verify the loop
      daemon.registerHandler('test.noop', async () => {
        /* no-op */
      });
      await daemon.start({ foreground: fg });
      return;
    }

    case 'init': {
      const { parseClientFlag } = await import('./client-install.ts');
      let client: string | undefined;
      try {
        client = parseClientFlag(args.slice(1));
      } catch (err) {
        console.error(err instanceof Error ? err.message : String(err));
        exit(2);
      }
      const { runInit } = await import('./init.ts');
      try {
        await runInit({
          yes: args.includes('--yes') || args.includes('-y'),
          profile: extractFlag(args, '--profile='),
          noModels: args.includes('--no-models'),
          noLaunchd: args.includes('--no-launchd'),
          client,
        });
        exit(0);
      } catch (err) {
        console.error(err instanceof Error ? err.message : String(err));
        exit(2);
      }
      break;
    }

    case 'pause': {
      const { runPause } = await import('./power.ts');
      runPause();
      exit(0);
      break;
    }

    case 'primer': {
      const { runPrimer } = await import('./primer.ts');
      runPrimer({ write: args.includes('--write'), path: extractFlag(args, '--path=') });
      exit(0);
      break;
    }

    case 'resume': {
      const { runResume } = await import('./power.ts');
      runResume();
      exit(0);
      break;
    }

    case 'incognito': {
      const dur =
        extractFlag(args, '--for=') ?? (args[1] && !args[1].startsWith('-') ? args[1] : undefined);
      const { runIncognito } = await import('./power.ts');
      runIncognito(dur);
      exit(0);
      break;
    }

    case 'claude': {
      const { runClaude, defaultLaunchDeps } = await import('./claude-launch.ts');
      const { OFFLINE_CONFIG_DIR } = await import('./offline-profile.ts');
      const { resolveUserDataDir } = await import('../../lib/paths.ts');
      const { loadPolicies } = await import('../../kernel/config/load.ts');
      const { dirname, join } = await import('node:path');
      const { fileURLToPath } = await import('node:url');
      let net = null;
      try {
        net = loadPolicies(resolveUserDataDir()).network;
      } catch {
        /* no policy file: the launcher probes reachability */
      }
      const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
      exit(
        await runClaude(args.slice(1), {
          repoRoot,
          configDir: OFFLINE_CONFIG_DIR,
          deps: defaultLaunchDeps(net),
        }),
      );
      break;
    }

    case 'offline-profile': {
      const {
        installOfflineProfile,
        nodeGuard,
        OFFLINE_CONFIG_DIR,
        OFFLINE_CWD,
        parseOfflineDefault,
        worktreeRefusal,
      } = await import('./offline-profile.ts');
      const flagVal = (name: string): string | undefined => {
        const eq = extractFlag(args, `${name}=`);
        if (eq) return eq;
        const i = args.indexOf(name);
        return i >= 0 ? args[i + 1] : undefined;
      };
      const fast = flagVal('--fast');
      const big = flagVal('--big');
      if (args[1] !== 'install' || !fast || !big) {
        console.error(
          'usage: robin offline-profile install --fast <tag> --big <tag> [--default fast|big] [--big-needs-wired-limit]',
        );
        exit(1);
      }
      const dflt = parseOfflineDefault(flagVal('--default'));
      if (dflt.error) {
        console.error(dflt.error);
        exit(1);
      }
      const { dirname, join } = await import('node:path');
      const { fileURLToPath } = await import('node:url');
      const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
      const refusal = worktreeRefusal(repoRoot);
      if (refusal) {
        console.error(refusal);
        exit(1);
      }
      const { existsSync } = await import('node:fs');
      const guard = nodeGuard(flagVal('--node'), process.versions.node, existsSync);
      if (guard.error) {
        console.error(guard.error);
        exit(1);
      }
      try {
        const { written } = installOfflineProfile({
          nodePath: guard.nodePath,
          configDir: OFFLINE_CONFIG_DIR,
          cwd: OFFLINE_CWD,
          repoRoot,
          fast,
          big,
          default: dflt.value,
          bigNeedsWiredLimit: args.includes('--big-needs-wired-limit'),
        });
        for (const f of written) console.log(f);
      } catch (err) {
        console.error(err instanceof Error ? err.message : String(err));
        exit(1);
      }
      exit(0);
      break;
    }

    case 'offline': {
      const { runOffline } = await import('./power.ts');
      runOffline();
      exit(0);
      break;
    }

    case 'online': {
      const { runOnline } = await import('./power.ts');
      runOnline();
      exit(0);
      break;
    }

    case 'db': {
      const sub = args[1];
      const { runDbBackup, runDbRestore, runDbVacuum } = await import('./db.ts');
      if (sub === 'backup') {
        runDbBackup({ path: extractFlag(args, '--path=') });
        exit(0);
      }
      if (sub === 'restore') {
        const path = extractFlag(args, '--from=') ?? args[2];
        if (!path) {
          console.error('usage: robin db restore --from=<path>');
          exit(2);
        }
        runDbRestore({ path });
        exit(0);
      }
      if (sub === 'vacuum') {
        runDbVacuum();
        exit(0);
      }
      if (sub === 'merge-entities') {
        const from = extractFlag(args, '--from=') ?? args[2];
        if (!from) {
          console.error('usage: robin db merge-entities --from=<groups.json> [--apply]');
          exit(2);
        }
        const { runMergeEntities } = await import('./merge-entities.ts');
        runMergeEntities({ from, apply: args.includes('--apply') });
        exit(0);
      }
      console.error(`Unknown db subcommand: ${sub}`);
      exit(2);
      break;
    }

    case 'import': {
      const { runImport, printImportHuman, ALL_KINDS } = await import('./import.ts');
      const dir = args[1] && !args[1].startsWith('-') ? args[1] : extractFlag(args, '--dir=');
      if (!dir) {
        console.error(
          'usage: robin import <dir> [--kinds=events,entities,...] [--limit=N] [--dry-run] [--json]',
        );
        exit(2);
      }
      const kindsFlag = extractFlag(args, '--kinds=');
      const limitFlag = extractFlag(args, '--limit=');
      const kinds = kindsFlag
        ? (kindsFlag.split(',').filter((k) => ALL_KINDS.includes(k as never)) as typeof ALL_KINDS)
        : undefined;
      const report = await runImport({
        dir: dir as string,
        kinds,
        limit: limitFlag ? Number(limitFlag) : undefined,
        dryRun: args.includes('--dry-run'),
      });
      if (args.includes('--json')) {
        console.log(JSON.stringify(report, null, 2));
      } else {
        printImportHuman(report);
      }
      exit(report.errors.length > 0 ? 1 : 0);
      break;
    }

    case 'biographer': {
      const { runBiographerCli, printBiographerHuman } = await import('./biographer.ts');
      const limitFlag = extractFlag(args, '--limit=');
      const report = await runBiographerCli({
        limit: limitFlag ? Number(limitFlag) : undefined,
        dryRun: args.includes('--dry-run'),
      });
      if (args.includes('--json')) {
        console.log(JSON.stringify(report, null, 2));
      } else {
        printBiographerHuman(report);
      }
      exit(report.errors.length > 0 ? 1 : 0);
      break;
    }

    case 'ingest-docs': {
      const { runIngestDocs, printIngestDocsHuman } = await import('./ingest-docs.ts');
      const r = runIngestDocs();
      if (args.includes('--json')) {
        console.log(JSON.stringify(r, null, 2));
      } else {
        printIngestDocsHuman(r);
      }
      exit(0);
      break;
    }

    case 'ingest-archive': {
      const dir = args.find((a) => !a.startsWith('--'));
      if (!dir) {
        console.error('Usage: robin ingest-archive <dir> [--source=name] [--json]');
        exit(2);
        break;
      }
      const srcFlag = args.find((a) => a.startsWith('--source='));
      const source = srcFlag ? srcFlag.slice('--source='.length) : undefined;
      const { runIngestArchive, printIngestArchiveHuman } = await import('./ingest-archive.ts');
      const r = runIngestArchive(dir, source);
      if (args.includes('--json')) {
        console.log(JSON.stringify(r, null, 2));
      } else {
        printIngestArchiveHuman(r);
      }
      exit(0);
      break;
    }

    case 'reindex': {
      const { runReindex, printReindexHuman, reindexForceWarning } = await import('./reindex.ts');
      const limitFlag = extractFlag(args, '--limit=');
      const batchFlag = extractFlag(args, '--batch=');
      const idsFlag = extractFlag(args, '--ids=');
      const ids = idsFlag
        ? idsFlag
            .split(',')
            .map((s) => Number(s.trim()))
            .filter((n) => Number.isFinite(n))
        : undefined;
      const local = args.includes('--local');
      const reindexOpts: import('./reindex.ts').ReindexOptions = {
        limit: limitFlag ? Number(limitFlag) : undefined,
        force: args.includes('--force'),
        space: local ? 'local' : 'gemini',
        ids,
        batchSize: batchFlag ? Number(batchFlag) : 50,
        onProgress: ({ processed, embedded, failed }) => {
          process.stderr.write(`  ${processed} processed (${embedded} ok, ${failed} fail)\n`);
        },
      };
      const forceWarning = reindexForceWarning(reindexOpts);
      if (forceWarning) console.error(forceWarning);
      const report = await runReindex(reindexOpts);
      if (args.includes('--json')) {
        console.log(JSON.stringify(report, null, 2));
      } else {
        printReindexHuman(report);
      }
      exit(report.errors.length > 0 && report.embedded === 0 ? 1 : 0);
      break;
    }

    case 'alerts': {
      const { runAlertsCommand } = await import('./alerts.ts');
      await runAlertsCommand(args.slice(1));
      exit(0);
      break;
    }

    case 'memory': {
      const { runMemoryCommand } = await import('./memory.ts');
      await runMemoryCommand(args.slice(1));
      exit(0);
      break;
    }

    case 'corrections': {
      const { runCorrectionsCommand } = await import('./corrections.ts');
      await runCorrectionsCommand(args.slice(1));
      exit(process.exitCode ?? 0);
      break;
    }

    case 'accounts': {
      const { runAccountsCommand } = await import('./accounts.ts');
      await runAccountsCommand(args.slice(1));
      exit(process.exitCode ?? 0);
      break;
    }

    case 'quota': {
      const { runQuotaCommand } = await import('./quota.ts');
      await runQuotaCommand(args.slice(1));
      exit(process.exitCode ?? 0);
      break;
    }

    case 'secret': {
      const { runSecretCommand } = await import('./secret.ts');
      exit(await runSecretCommand(args.slice(1)));
      break;
    }

    case 'metrics': {
      const { runMetricsCommand } = await import('./metrics.ts');
      await runMetricsCommand(args.slice(1));
      exit(0);
      break;
    }

    case 'recall': {
      const { runRecall } = await import('./recall.ts');
      await runRecall(args.slice(1));
      return;
    }

    case 'publish': {
      const { runPublishCli } = await import('./publish.ts');
      await runPublishCli(args.slice(1));
      return;
    }

    case 'published': {
      const { runPublishedCli } = await import('./publish.ts');
      await runPublishedCli(args.slice(1));
      return;
    }

    case 'reauth': {
      const integration = args[1];
      if (!integration) {
        console.error('Usage: robin reauth <integration>   (gmail | google_calendar | <custom>)');
        exit(2);
      }
      const portFlag = extractFlag(args, '--port=');
      const { runReauth } = await import('./reauth.ts');
      try {
        await runReauth({
          integration,
          port: portFlag ? Number(portFlag) : undefined,
        });
        exit(0);
      } catch (err) {
        console.error(`reauth failed: ${err instanceof Error ? err.message : String(err)}`);
        exit(1);
      }
      break;
    }

    case 'hooks': {
      const { runHooksCommand } = await import('./client-install.ts');
      try {
        exit(runHooksCommand(args.slice(1)));
      } catch (err) {
        console.error(err instanceof Error ? err.message : String(err));
        exit(2);
      }
      break;
    }

    case 'mcp': {
      const sub = args[1];
      if (sub === 'core') {
        const { runMcpCore } = await import('../mcp/core/run.ts');
        await runMcpCore({ offline: args.includes('--offline') });
        return;
      }
      if (sub === 'extension') {
        const { runMcpExtension } = await import('../mcp/extension/run.ts');
        await runMcpExtension();
        return;
      }
      if (sub === 'remote') {
        const { runMcpRemote } = await import('../mcp/remote/run.ts');
        const portArg = args.indexOf('--port');
        const port = portArg === -1 ? undefined : Number.parseInt(args[portArg + 1] ?? '', 10);
        if (port !== undefined && !Number.isInteger(port)) {
          console.error('--port requires an integer');
          exit(2);
          return;
        }
        try {
          const handle = await runMcpRemote({ port });
          console.log(
            `robin remote MCP (OAuth; read or read+write per grant) listening on http://${handle.host}:${handle.port}${handle.path}`,
          );
          console.log(
            'Expose that with a tunnel, then add the public URL as a claude.ai custom connector.',
          );
        } catch (err) {
          console.error(err instanceof Error ? err.message : String(err));
          exit(1);
        }
        return;
      }
      if (sub === 'install') {
        const mcpArgs = args.slice(2);
        const { resolveClients } = await import('../../lib/agy-plugin/install.ts');
        const { parseClientFlag, runMcpInstall } = await import('./client-install.ts');
        try {
          resolveClients(parseClientFlag(mcpArgs));
        } catch (err) {
          console.error(err instanceof Error ? err.message : String(err));
          exit(2);
        }
        try {
          runMcpInstall(mcpArgs);
          exit(0);
        } catch (err) {
          console.error(err instanceof Error ? err.message : String(err));
          exit(1);
        }
      }
      console.error(`Unknown mcp subcommand: ${sub}`);
      exit(2);
      break;
    }

    default: {
      console.error(`Unknown command: ${cmd}`);
      printHelp();
      exit(2);
      break;
    }
  }
}

await main();
