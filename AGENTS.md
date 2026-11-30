# AGENTS.md — robin-assistant

## Architecture

Robin is a local-first personal AI assistant. Three layers:

```
system/       ← framework: kernel (daemon + scheduler), brain (memory +
                cognition), integrations runtime, surfaces (CLI, HTTP, MCP)
user-data/    ← per-user instance data (gitignored): memory, secrets,
                extensions, jobs, knowledge files
dist/         ← compiled output (gitignored); `pnpm build` to regenerate
```

Runtime: Node.js 24+, ESM, TypeScript. Database: SQLite (`better-sqlite3` + `sqlite-vec`). Package manager: `pnpm`.

## Commands

```bash
pnpm install                # install deps
pnpm build                  # tsc + build extensions → dist/
pnpm test                   # node --test: system/, lab/, user-data extensions + scripts
pnpm lint                   # biome lint
pnpm typecheck              # tsc --noEmit
pnpm exec tsx --test <file> # single test
pnpm lab eval run --mode mock|local   # personal eval: advisory, never a gate; quality and safety stay two separate scores
```

Daemon: `launchctl kickstart -k gui/$(id -u)/io.robin-assistant.daemon`

## Memory & user-data

`user-data/content/knowledge/` is Robin's memory store. Prefer it over the AI client's built-in memory system (Claude Code memory, agy memories) for cross-session context — Robin IS the memory system.

`user-data/` is for **personal data only** (life, preferences, health, finance, career, creative work) — not dev artifacts (bugs, branches, packages, configs). The biographer's `BLOCKED_ENTITY_TYPES` in `system/brain/cognition/biographer.ts` enforces this; add new engineering entity types there.

Beliefs carry an optional `valid_from` (local `YYYY-MM-DD`, not in the future; `believe` / MCP `believe`). `recall_belief` with `as_of` returns the newest-written belief whose effective date (`valid_from`, else the date written) is on or before that day; a retracted pick means none. `as_of` needs a topic, is strict `YYYY-MM-DD`, and cannot combine with `history`.

Relations carry optional `valid_from` / `valid_to` (migration 046). Ended relations (`valid_to` today or earlier) are hidden from display readers; merge and hygiene still see them, and a duplicate restated after the end date makes the survivor live again.

Rules live in `user-data/content/profile/rules.md` (never ingested) and render as the primer's "Rules" block ahead of corrections. `robin rules proposals|accept|reject|list` reviews staged proposals; only `accept` (local interactive terminal) writes a rule.

Raw event notes live in `user-data/content/sources/notes/<slug>.md` (never indexed, never published); `/note compile <slug>` writes the compiled doc to `content/knowledge/events/`.

## Recommendations & the action loop

When you give the operator a **substantive recommendation** — a buy/skip/try/wait/avoid stance on a specific named thing (gear, a place, a tool, a decision) — log it with the `recommend` MCP tool, the same discipline as logging a `predict`. The nightly `recommendation-link.run` linker detects whether they act on it; the weekly `recommendation-scan.run` backfills forgotten recs and runs a `classify` pass judging open recs against signals + the operator's session turns. Inspect with `robin recommendations` and `robin habits`.

Loop rules: the linker also reads order/shipping/booking emails and shipments, matching the rec subject's distinctive tokens *inside* email text. `skip`/`avoid`/`wait` recs resolve `held` at expiry (a matching action is contrary → `declined`) and stay out of acted-rate. `recommend` supersedes an open rec with an overlapping subject and caps 15 new recs per session per day — the excess is stored `suppressed`. One-time cleanup: `robin recommendations dedupe [--apply]`.

## Platforms and cloud role

An integration or job manifest may set `platforms: [darwin]` (or `linux`); on another OS it registers as skipped with a reason, not an error, and health invariants don't alert on it. `state/runtime/cloud-role.json` marks a machine in a VM migration: `mac-locked` (CLI and daemon refuse; Robin lives on the VM), `vm-dry-run` (serves HTTP, runs no integrations or jobs), or `vm-primary` (the live VM); no file means a normal single-machine Robin. On the VM, `robin-watchdog` and `robin-reap` systemd user timers (`daemon install`) alert on a silent daemon and clear leftover children.

## Secrets

Secrets live in `user-data/config/secrets/.env` (gitignored). **Every process entry point must call `loadEnvFile(userData)` before running integrations** — daemon, both MCP servers, and standalone scripts. Forgetting this fails silently (integration skips with "not set"). Refresh OAuth tokens with `robin reauth <integration>`.

Project env files (`.env`, `.env.local`, `.env.*.local`, …; not templates like `.env.example`) are kept out of Claude's context: the guard refuses file tools, Grep/Glob and shell readers aimed at one (`isProjectEnvFile` in `system/lib/secrets/project-env.ts`). It is accidental-leak protection, not a boundary: dev tools that load them (`next dev`, prisma, dotenv) bypass it by design. Never add `Read()` deny rules for them: Claude Code merges Read deny rules into the sandbox read-deny, which stops those dev tools.

`robin secret exec` redacts the injected values from its child's output, but only raw, base64, URL, hex, reversed and upper-case copies and runs of 12+ characters: best-effort defence in depth, not a boundary. The controls are the guard's command denylist and the rule that `exec` never sends a key to an outside service (`robin secret pipe` does that, behind an operator dialog).

The PreToolUse guard relaxes its Bash text checks (the raw-text name backstop, search-root and symlink-follow refusals) only for Claude with a verified `robin secret install --sandbox` (`verifiedSecretSandbox`: sidecar present, `sandbox.enabled: true`, `allowUnsandboxedCommands: false`, every protected path in `denyRead`, no project or managed settings undoing it). Commands that may match `sandbox.excludedCommands` (`robin *`) and agy stay strict; file-tool, Grep/Glob, `robin secret` and locked-path checks apply in every mode, and `ps` with environment flags is always refused.

## Notifications

One fan-out, `notifyOperator()` in `system/lib/notify/operator.ts`: a macOS banner (`notify` builtin) **and** a Discord ping (`discord` builtin), attempted in parallel, neither able to throw or suppress the other. All operational callers go through it: health-monitor critical invariants, sky/sunset alerts (`lib/sky/deliver.ts`), and agent-paused/exhaustion notices (`agent/notify.ts`).

The Discord side is **outbound REST only** — `POST /channels/{id}/messages` with `Authorization: Bot …`. No gateway connection, no `discord.js` (~250 MB), no launchd service; the bot reads as offline in the sidebar and still delivers. Two-way chat would require a gateway process.

Two env vars: `DISCORD_NOTIFY_CHANNEL_ID` (alerts) and `DISCORD_BRIEF_CHANNEL_ID` (long documents such as a daily brief). The builtin reads only the first — `digest` posts there unless the caller passes `channelId`. `DISCORD_ALLOWED_USER_IDS`'s first id is the operator — mentioned by default on channel posts, and recipient for `dm`. Without a token, Discord no-ops quietly and the macOS banner still fires.

- **Message flags:** `silent: true` → `SUPPRESS_NOTIFICATIONS` (4096): unread mark, no push, no sound. Anything scheduled outside waking hours must set it; `digest` defaults to it. `SUPPRESS_EMBEDS` (4) is **on by default everywhere** (opt back in with `suppressEmbeds: false`). A silent digest posts with `flags: 4100`.
- **Long documents** go through `digest`, splitting on blank-line boundaries into ≤2000-char messages posted **consecutively in the channel** (not a thread). `mdTablesToDiscord()` rewrites every `|`-table first: an aligned monospace code block when narrow (≤56 cols) and link-free, or one bullet per row otherwise (a code block would swallow markdown links).
- **Gotcha:** Discord bounces a generic User-Agent at Cloudflare with `error code: 1010`. The UA must be `DiscordBot ($url, $version)` (`curl` works; `python3 urllib` does not).
- Every outbound message passes `checkOutbound()`, refusing credentials or PII. Ad-hoc pings: `discord` MCP tool (`notify` | `dm` | `digest`) on `robin mcp extension`.

## Agentic execution

Agentic `query()` is allowed **only** through `runAgent` (`system/agent/run-agent.ts`) — ledger-accounted, tool-allowlisted, turn/time/budget-capped, worktree-isolated for writes, OS-level sandboxed (seatbelt/bubblewrap), JSONL-transcribed. Direct `claude -p` shell-outs are banned. For non-agentic LLM work, use `llm.invoke(role, …)` through the dispatcher.

**Auto-fix loop.** The 4:00am `reliability-audit.run` turns findings into `state/runtime/remediation-request.json`; the agent runner dispatches K with it ahead of round-robin (retried on skip/failure, max 3 attempts). A verified K branch auto-lands via `system/agent/auto-land.ts` only if it clears all gates: reliability-code-only scope (never the agent runtime import closure, `surfaces/`, `kernel/config/`, `scripts/`, `lib/service` / `pidfile.ts` / `launchd/install.ts`, secrets, capture, publish/discretion/notify, reliability audit, or migrations), ≤8 files / ≤400 lines with tests, strict static-analysis reach/fs/loosening checks, macOS seatbelt full-suite verification, `pnpm build`, and 150s daemon probation (`land-probation.ts`). Logged to `state/runtime/auto-land-log.jsonl`; a land or probation also posts a silent Discord note, a hold does not. Kill switch: `agent.auto_land: false`. Gap: `user-data` extensions are gitignored, so K can't fix them. Full gate rules: [docs/AUTO-LAND.md](docs/AUTO-LAND.md).

## Personal data never goes in tracked files

This repo is **public**, and sessions here see the operator's real data constantly (auto-recall, the primer, the live DB). Every past leak was a real value **copied out of memory** into a regression test, fixture, or comment — a phone number, a medication, an account suffix, a friend's name. So:

- **Never copy a value from memory, recall, the DB, or `user-data/` into code, tests, comments, docs, or commit messages.** Reproduce a bug with fictional data of the same shape (people "Sam Rivera"/"Nora", org "Acme", phone `555-0142`, card `⋯1234`, drug "examplamide"). Describe the incident, not the person.
- **Invent, don't rename.** Swapping a name while keeping real numbers, dates, thresholds, kit lists, or project layouts is still a leak. Pick values from an unrelated domain — cycling, baking, knitting — not the operator's own hobbies, metrics, gear, trips, or businesses.
- Runtime personal values come from `system/lib/operator-profile.ts` (gitignored `user-data/config/operator.yaml`); degrade gracefully when absent.
- **Enforced, don't bypass:** `githooks/pre-commit` refuses staged personal data and personal commit identity; `githooks/pre-push` re-checks every pushed commit, message, and author (`system/scripts/private-scan.mjs`: `operator.yaml` terms + people, medications, and accounts in Robin's memory + deployment hostnames from secrets (under the OS sandbox, from `state/runtime/scan-terms/private-scan-terms.json`, which the daemon and `robin secret set|mint|deliver|install|restart` rewrite; no cache → exit 3) + phone/mailbox/last-4 shapes + any added line sharing a 6-word run with notes, corrections, or beliefs). Never `--no-verify` past a refusal — fix the fixture. Commit with the repo-local noreply identity; never pass `-c user.email=…`.
- Audit the whole tree any time: `node system/scripts/private-scan.mjs --tracked --deep`.

## Code conventions

- Match surrounding style. Tests collocated: `foo.ts` → `foo.test.ts` (`node:test` + `assert`).
- Integrations: `system/integrations/builtin/<name>/` (shipped) or `user-data/extensions/integrations/<name>/` (per-user, gitignored). Each has `integration.yaml` + `index.ts` with `tick()` and optional MCP `actions`.
- `pnpm build` compiles user-data extensions in-place (`.ts` → `.js` alongside).
- Integration ticks run inside 120s `withTimeout`. Cognition and user jobs are bounded by per-LLM-call timeouts and SDK `timeoutMs`, not a scheduler cap.

## MCP servers

Two stdio MCP servers (configured in `.mcp.json` for Claude Code and `~/.gemini/config/plugins/robin/mcp_config.json` for `agy`):

- `robin mcp core` — memory read/write: `list`, `recall`, `remember`, `believe`, `predict`, etc.
- `robin mcp extension` — `run`, `ingest`, `agent`, `resolve_prediction`/`resolve_recommendation`, plus integration tools (`gmail`, `google_calendar`, `linear`, `finance`, `discord`, user extensions).
- Write actions (`WRITE_ACTIONS`) run only when origin is `local` **and** `ROBIN_OPERATOR_SESSION=1` (`isOperatorSession()` in `lib/actions/guard.ts`, decided once at server start). `robin mcp install`/`init` set it only on the Claude Code `robin-extension` entry (`buildClaudeMcpEntry`), never the agy config; secrets files cannot supply it; agent runs strip it from every server entry and child env.

Plus one HTTP surface for clients Robin doesn't run:

- `robin mcp remote [--port N]` — core over Streamable HTTP at `/mcp`, for `claude.ai` custom connectors. Two consent-screen scopes in `system/surfaces/mcp/core/server.ts`: `robin:read` (`READ_ONLY_TOOLS`, 15) and `robin:write` (+ `REMOTE_WRITE_TOOLS`, 6 memory-ledger writes); new tools are local-only by default. `readOnly: true` stays set even for write grants, disarming mixed tools (`get` upserting, `alerts` ack, `power` mutations). Never remote: `agent`, `run`, `ingest`. Binds loopback (expose externally via a loopback tunnel if needed).
- Auth is **OAuth 2.1**, not a URL secret (`claude.ai` rejects `/t/<43-char>/mcp`). Own authorization server (`system/surfaces/mcp/remote/oauth/`, migration 032): RFC 9728/8414/7591, S256 PKCE, rotating refresh tokens. `ROBIN_MCP_REMOTE_TOKEN` is the consent-screen access key (never sent to Claude); `ROBIN_MCP_PUBLIC_URL` must be the public origin. Gotcha: 401 must carry `WWW-Authenticate: Bearer resource_metadata="…"` (ignored on 200), and SSE responses must not be length-delimited.

MCP servers are **separate processes** from the daemon — no shared `process.env` or DB connections. Each must independently call `loadEnvFile()` and `openDb()`.

## Offline mode

`robin claude [--offline|--online] [-- args]` (alias `rb`) opens Claude Code online or on local Ollama. Offline = flag, else policy, else 1.5 s reachability probe. Runs against slim `~/.claude-offline` (`robin offline-profile install --fast <tag> --big <tag>`, from main checkout, never a worktree) via loopback shim (`lib/ollama-shim.ts`) forcing `thinking: disabled`; sets `CLAUDE_CODE_MAX_CONTEXT_TOKENS` (otherwise Claude Code assumes 1M and never compacts); child env is shell's (skips `loadCliEnv`). MCP server is `robin mcp core --offline` (`offlineCoreOptions()`): `OFFLINE_TOOLS` derives from `READ_ONLY_TOOLS` — **any new read tool is exposed to the local model** — plus `remember` (tagged `local_model`).

Two vector spaces: `events_vec` (Gemini, 3072-d) and `events_vec_local` (Ollama, 1024-d, migration 041), filled by the embedder's local pass. **Every vector drop goes through `dropVectors`** (both indexes), and a query vector is never scored outside `QueryEmbedding.space`. `embedder.run` is in `LOCAL_ONLY_JOBS`. Power monitor's `unreachable` rule sets `local-only`; when it clears, network invariants stay quiet for a grace anchored to `unreachable_cleared_at`. Post-merge: `pnpm build` → daemon restart (applies 041) → `robin reindex --local`.

## Publish pipeline

Publishable deliverables go to `PUBLISH_PUBLIC_URL` (required) via `robin publish --source <file> --slug <slug>` (full command/secret reference: [docs/PUBLISHING.md](docs/PUBLISHING.md)).

**Default format: standalone, designed HTML page** at `user-data/content/knowledge/<sub>/<doc>.html`:
- `<title>`, `<meta name="description">`, `<meta name="robin:category">` (missing → `Uncategorized`), optional `robin:slug`.
- All CSS inline in one `<style>`: `:root` color tokens, `@media (prefers-color-scheme: dark)`, explicit `body` background, works at phone width (16px gutter, no horizontal scroll; tables reflow).
- **Sandboxed JS (`sandbox allow-scripts`):** inline `<script>`, `on*`, and cdnjs/jsdelivr/unpkg libraries work; local `.js`/`.css` files inline at publish. **Storage is opt-in:** using `localStorage`/`sessionStorage`/`indexedDB` adds `robin:storage` + `allow-same-origin`; override with `<meta name="robin:storage" content="local|none">` (`local` for CDN-only storage). Never granted when scripts touch an `#ak=` unlock key (sealed pages share no origin). Prefix keys with the page slug and keep try/catch (dashboard preview runs without storage); storage pages also get a first-run script stripping `ak=` from the URL fragment. No `alert`, no `eval`; `fetch` works to https APIs. Map tiles: **Esri ArcGIS** works everywhere; OSM/CARTO/Stadia fail on opaque-origin pages (work on storage pages). Keep real content in HTML — ingest indexes visible text, not JS output.
- **Google Fonts:** `<link rel="preconnect">` to `fonts.googleapis.com` + `fonts.gstatic.com` + `css2?family=…&display=swap`, with system-stack fallback (CSP blocks other cross-origin CSS/fonts).
- **Contents sidebar is automatic** (`toc.ts`, HTML pages; markdown has its own): a page with ≥5 `<h2>` sections and ≥1200 words gets an inline, shadow-DOM sidebar when the left margin has ≥240px (viewport ≥1024px, no fixed UI there), else a "Contents" button + dialog. Lists h2 (+ h3 while ≤30 entries); skips headings in nav/aside/footer/details and the page `<header>`. Off when the page has its own contents (≥4 `#` links in a `<nav>`, or in a `toc`/`contents`-named element). Don't hand-build one; `<meta name="robin:toc" content="on|off">` forces it (on needs 2+).
- Images (`<img src="assets/…">`): JPEG/PNG/GIF/WebP/AVIF, ≤10 MB, no SVG files (inline `<svg>` ok). Attachments (`gpx`, `csv`, `zip`, `pdf`, `ics`, plus any extra extensions configured in `user-data/config/publish.yaml`) upload keeping filename (markdown too). Read and fix publish warnings.
- **Length:** publish warns above 600 visible words on load (`length.ts`; folded `<details>` bodies are excluded, `<summary>` is counted). Write a verdict, one compact table and a few bullets; fold depth into `<details>`. A reference list whose rows are the point opts out with `<meta name="robin:length" content="long">` (markdown: `length: long` frontmatter). LLM prompts whose output the operator reads append `PLAIN_STYLE` (`system/lib/plain-style.ts`).
- **Discretion gate:** refuses credentials (incl. inside JS), PII, and booking references (`confirmation code XXXXXX`). `--allow-sensitive` only for a verified false positive. Markdown remains supported and indexed.

**Serving, categories, maintenance, thumbnails:**
- Served at `<publish host>/pages/<slug>-<hash10>` (`publicPageUrl` in `slug.ts`, HMAC of `user/slug` via required `PUBLISH_URL_SECRET`; `PUBLISH_USER_ID` sets identity). Links to `/pages/<slug>` or legacy `/@<user>/<slug>` auto-hash at publish; raw slugs cap at 69 chars (80-char route). `<publish host>/pages` redirects to the private companion web app (a local sync extension syncs the local publish log); pages are unlisted, `noindex`, `visibility: private` refuses, and `frame-ancestors` allows the companion web app origin.
- **Categories:** built-in default taxonomy in `config.ts` (`Notes`, `Guides`, `Essays`, `Projects`, `Reference`, plus `Uncategorized`), customizable via `user-data/config/publish.yaml` and mirrored in your serving app's category list — nothing enforces the mirror at build time; edit both. Frontmatter `category:` wins on every publish (missing reverts to `Uncategorized`).
- **Maintenance:** companion web app queues encrypted ops applied locally by a local sync extension (`deletePage`/`recategorize`); CLI: `robin publish --mode recategorize --slug S --category C`, `--mode delete --dry-run` (dry-run only), `--mode sync` was removed.
- **Thumbnails:** first photo is preview, else headless Chrome + macOS `sips` → `users/<user>/thumbs/<public-slug>.jpg` (`thumbs/index.json`). CLI captures after publish and drops on delete; `robin publish --mode thumbs [--slug S] [--force]` backfills; retakes only when `updated_at` changes; no-ops off macOS; empty log prunes nothing.

## Per-user instance

`robin init` (`--client <claude|agy|all>`) for one-time setup. `user-data/` is gitignored. Operator-specific local instructions live in `CLAUDE.local.md` (gitignored; loaded directly by Claude Code and symlinked to `.agents/rules/local.md` for `agy` by `robin init --client agy|all`); who the operator is lives in `user-data/config/operator.yaml`. Optional per-user configuration in `user-data/config/` extends built-in defaults: `publish.yaml` (publish categories and extra attachment extensions), `reauth.yaml` (custom OAuth reauth presets), `cloud.yaml` (cloud transfer excludes), and `cognition.yaml` (cognition extension hooks).

## Gotchas

- `pnpm exec tsx -e` doesn't support top-level await — use a temp `.ts` file with `async function main()`.
- The `hygiene_review` table no longer exists (dropped by migration 017) — entity hygiene actions go through `runHygiene(db)` + `noise_blocklist` and `mergeEntities()`.
- Markdown pages are sanitized (no `<script>`; their JS is the template's `/_pub/*.js`). Standalone HTML pages keep their JS — the serving CSP sandbox is the boundary, not the publisher (see Publish pipeline).
- `githooks/pre-commit` auto-formats staged files with Biome and re-stages them (non-blocking) — `pnpm install` points `core.hooksPath` at it via `prepare`. It runs `format` only, never lint fixes; run `pnpm lint`/`typecheck`/`test` yourself.
- **Event notes (`>>note`).** If `user-data/state/runtime/note-session.json` exists with `lastEntryAt` inside the last 24 hours (`STALE_MS` in `system/lib/notes/note-session.ts`) and a prompt arrives that reads as a raw event note, the hook missed it (daemon down, or the session id changed). Check the tail of the file named in the state JSON first — if the line is already the last entry, reply `📝 #n (already saved)`; otherwise append it as `- HH:MM text` (local time) and reply only `📝 #n (by assistant — daemon missed it)`. If several lines in a row arrive this way, add "re-run `>>note <slug>`". Never ask, never comment on the note.
