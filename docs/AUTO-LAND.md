# Auto-land Static-Analysis Gates (`system/agent/auto-land.ts`)

The 4:00am `reliability-audit.run` turns its findings (needs-human, recurring repairs, stale integrations, flags) into a remediation request (`state/runtime/remediation-request.json`). The agent runner's next tick dispatches K with it ahead of the round-robin; the request survives until K completes a run on it (a backlog skip or failed run is retried, max 3 attempts).

A verified K branch auto-lands via `system/agent/auto-land.ts` **only** if it clears every gate below. Anything else stays a review branch.

## Gates

- **Scope:** reliability code only — `system/kernel/invariants/`, the health monitor and its helpers in `system/kernel/runtime/`, `system/kernel/scheduler/`, `system/integrations/_runtime/`, `system/jobs/_runtime/` (operator decision 2026-10-31: everything else goes to review); and **never** the agent runtime's computed import graph, nor `surfaces/`, `kernel/config/`, `scripts/`, secrets, capture, publish/discretion/notify, the reliability audit, or migrations. The service layer is in that protected import closure (`auto-land` → `lib/service`): `kernel/runtime/pidfile.ts`, `lib/launchd/install.ts`, and `lib/service/manager.ts` go to review, never auto-land.
- **Size and proof:** ≤8 files / ≤400 lines, includes a test, no commits ahead of `main`, no overlap with uncommitted work in the live checkout.
- **Reach:**
  - No new network/subprocess/secrets/dynamic-code access, stdout/exit tampering, or `node:v8` in any file.
  - No NEW `process`/`globalThis`/`Reflect`/`console` internals, `eval`/`Function`, env assignment, `/dev` paths, or numeric-fd writes (exact contexts, comment-stripped whole file vs `HEAD`).
  - Only regular files (no symlinks/gitlinks); unreadable changed files hold.
  - No env/URL access or new imports in non-test code.
  - A changed file (tests included — they run unsandboxed on the next `pnpm test`) may use no `fs` member off a read-only allowlist (any other is a write, called, `new`-ed, or referenced), new or old, unless its target is provably inside a fresh `mkdtemp` dir (a bare `tmpdir()` name doesn't count; `join`/`resolve`/`tmpdir`/`mkdtemp` only when bound to the real `node:path`/`os`/`fs`) — fail closed, since an unchanged call writes wherever the diff re-binds its path, so state-writing modules go to review.
  - No `require`/`createRequire`/`node:module`, non-literal or `fs` dynamic import, `fs` re-export, or import of a local module that hands `fs` out (re-export hops followed).
  - No new `homedir`/`userInfo`/`env.HOME` and no new sensitive path literal (absolute, `~`, `$HOME`, githooks, `.git`, `Library`, shell rc, `.ssh`, `.claude`, `node_modules`…) — a tripwire, not a proof: a path built in pieces evades it.
  - No ignored path in the worktree, before or after the checks, except its top-level `node_modules` symlink.
  - **Not followed:** a write in an unchanged module reached through an existing import (only the tripwire sees what it's handed) and non-fs writers (SQLite).
- **Loosening (`weakeningViolation`):** no raised threshold, downgraded severity, or early pass in check code, no dropped invariant, no removed/rewritten/skipped assertion.
- **Verify:** typecheck + lint + the full suite pass inside a macOS seatbelt sandbox (`gateSandboxProfile` + `gateEnv`):
  - Reads deny-by-default (toolchain, worktree, repo `node_modules`, a private temp dir); TCP loopback only minus ports already listening, no DNS.
  - Writes to the worktree (not its `.git`), the private dir, and NEW `/tmp` entries only (never reserved names like `tsx-*`).
  - Exec allowlist (shells, `node`, CLT `git`, inert utilities, `node_modules` — no interpreters, `launchctl`, `osascript`, `open`, `security`); native code mapped only from system paths and `node_modules`; app/keychain/clipboard services denied; fake `HOME`, no shared caches, no `pnpm`.
  - `tsc`/`biome`/`PATH` resolve from the repo's `node_modules`, never the worktree's (gitignored, so invisible to every diff): the worktree's must be exactly the repo symlink before and after the checks (write-denied in the sandbox), and an ignored nested `node_modules` or `tsbuildinfo` holds.
  - The base's sandbox failures are taken first (before any K code runs, own private dir); candidate failures come from `node:test`'s JUnit report (the runner's stdout — test output can't reach it) keyed `file :: suite > name` — untouched test files must run exactly the base's cases (inventory cross-check), exit status must agree with the report, and only NEW failures hold; failures in files the diff touches are never excused.
  - The `.git` pointer must target the repo's worktree admin dir, and worktree `git` runs with hooks/fsmonitor/signing off. The worktree must be unchanged afterwards. No sandbox (non-macOS) means nothing lands.

## Land, Probation, and Limits

1. Commit, merge into `main`, `pnpm build` (a failed build reverts the merge), daemon restart, and a 150s probation (`land-probation.ts`) that reverts if the daemon isn't up and settled.
2. Every land/hold/probation goes to `state/runtime/auto-land-log.jsonl` (the audit shows K the last 7 days); a land or probation also posts a silent Discord note, a hold does not.
3. **Limit:** static analysis of LLM-authored JS narrows the ways out, it can't prove there are none, and landed code runs unsandboxed in the daemon.
4. **Kill switch:** `agent.auto_land: false`.
5. **Gap:** `user-data` extensions are gitignored, so K can't fix them.
