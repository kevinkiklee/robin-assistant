// Global rule files for Claude Code (~/.claude/rules/secrets.md) and Antigravity
// (~/.gemini/config/plugins/robin/rules/AGENTS.md). Both are templates:
// `{{operator}}` is filled from operator.yaml at install time, so this public
// file carries no personal name.

import { mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { operatorName } from '../operator-profile.ts';

export const RULE_FILE_TEXT = `# Secrets: use \`robin secret\`, never chat

Applies to every Claude session on this Mac, in every project.

- Never ask {{operator}} to paste a key, token or password into chat.
- Never ask {{operator}} to create or copy an API key manually — YOU drive Chrome (\`claude-in-chrome\`) or \`robin secret mint\` end-to-end for ANY provider (universal blind scripts work even without a recipe). Pause for {{operator}} ONLY on sign-in/2FA/CAPTCHA, or if automated capture fails after retry (then \`robin secret set <NAME> --wait\`).
- Approval rule: **auto-create free/non-billing API keys without pausing** (and never pause for \`--get\` re-reads). Pause for explicit OK **only** before creating a paid/usage-billed key, rolling an existing key in place, or revoking/deleting an old key. For \`robin secret mint\`, its 1-click macOS dialog IS the single OK (do not ask twice in chat).
- To get or create a key: \`robin secret begin <provider> <NAME> [--get|--rotate] [--to <project>/.env.local]\`, then follow what it prints:
  1. If \`begin\` prints a CLI-first \`robin secret mint …\` command, run it directly.
  2. Otherwise drive the dashboard in \`claude-in-chrome\`, capture baseline, arm (\`robin secret arm --tab <id>\`), click Create/Roll, run \`locateCopy\` (\`left_click\` for \`mode: "button"\`, \`computer key: cmd+c\` for \`mode: "select"\`), save with \`robin secret set <NAME> --from-clipboard\`, and close the tab.
- In code, read keys by env-var name. Run with \`robin secret exec <NAME> -- <cmd>\`, or deliver with \`robin secret set <NAME> --to <path>/.env.local\`.
- To inspect which keys exist in the vault or a \`.env\`/\`.env.local\` file, use \`robin secret list\` or \`robin secret check <path>\` (fingerprints only). Never \`Read\`, \`Grep\`, \`cat\`, \`grep\`, \`env\`, \`printenv\`, or \`pbpaste\` secret files or values — \`PreToolUse\` blocks direct reads and full-file overwrites.
- To send a key to a service CLI (vercel, gh): \`robin secret pipe <NAME> -- <cmd>\` — a macOS dialog asks {{operator}} to approve.
- Never use \`robin secret exec\` to send a key to an outside service (curl, vercel, gh…); use \`robin secret pipe\`.
- Never click, type into, or dismiss a robin secret confirmation dialog — only {{operator}} answers it.
- If a \`robin secret\` command prints a Bash timeout hint, set that timeout on the Bash call.
- Output of a failed command is NOT redacted — never print env, .env files or secrets, even while debugging.
- Text shown as [REDACTED-SECRET] was hidden from you — never write it back into a file.
- After \`robin secret arm\`, do nothing but the approved clicks, safe keys (\`cmd+c\`/\`Return\`/\`space\`/\`Escape\`), hashed scripts, \`robin secret set|abort\`, and closing that tab.
- Trading or brokerage keys are out of scope: never handle them.
`;

export const AGY_RULE_FILE_TEXT = `# Secrets: use \`robin secret\`, never chat

Applies to every Antigravity (agy) session on this Mac, in every project.

- Never ask {{operator}} to paste a key, token or password into chat.
- Never ask {{operator}} to create or copy an API key manually — YOU drive Chrome (\`chrome-devtools\`) or \`robin secret mint\` end-to-end for ANY provider (universal blind scripts work even without a recipe). Pause for {{operator}} ONLY on sign-in/2FA/CAPTCHA, or if automated capture fails after retry (then fall back to \`robin secret set <NAME> --wait\`).
- Approval rule: **auto-create free/non-billing API keys without pausing** (and never pause for \`--get\` re-reads). Pause for explicit OK **only** before creating a paid/usage-billed key, rolling an existing key in place, or revoking/deleting an old key. For \`robin secret mint\`, its 1-click macOS dialog IS the single OK (do not ask twice in chat).
- Automated \`chrome-devtools\` flow (works for EVERY provider):
  1. Run \`robin secret begin <provider> <NAME> [--get|--rotate] [--to <project>/.env.local] --client agy\`. If it prints a CLI-first \`robin secret mint …\` command, run it directly.
  2. Navigate and fill the dashboard form. Pause for OK ONLY if paid/billing or destructive roll.
  3. Pre-arm prep (no key exists yet): \`select_page({ pageId, bringToFront: true })\` → run baseline → fresh \`take_snapshot\` to grab the live Create/Roll button \`uid\`. (For \`--get\`: open \`about:blank\`, \`select_page\` \`bringToFront: true\`, arm first, then \`navigate_page\`.)
  4. Blind window (pin \`pageId\` on every call): \`robin secret arm --tab <pageId>\` → \`click({ pageId, uid, includeSnapshot: false })\` → \`evaluate_script({ pageId, function: "<copyNow from begin>" })\` (works in every project; \`sourcePath\` to \`copy-now.js\` also works inside the Robin workspace) → \`robin secret set <NAME> --from-clipboard\` (if unchanged, try \`press_key("Enter")\` or \`selectOnly\` + \`press_key("Meta+c")\`, then \`set --from-clipboard\`).
  5. Close the tab with \`close_page({ pageId })\` (closes the blind window and removes \`secret-scripts/\`). Only use \`robin secret set <NAME> --wait\` if all automated attempts fail.
- In code, read keys by env-var name. Run with \`robin secret exec <NAME> -- <cmd>\`, or deliver with \`robin secret set <NAME> --to <path>/.env.local\`.
- To inspect which keys exist in the vault or a \`.env\`/\`.env.local\` file, use \`robin secret list\` or \`robin secret check <path>\` (fingerprints only). Never \`read_file\`, \`grep_search\`, \`cat\`, \`grep\`, \`env\`, \`printenv\`, or \`pbpaste\` secret files — \`PreToolUse\` blocks direct reads and full-file overwrites.
- To send a key to a service CLI (vercel, gh): \`robin secret pipe <NAME> -- <cmd>\` — a macOS dialog asks {{operator}} to approve.
- Never use \`robin secret exec\` to send a key to an outside service (curl, vercel, gh…); use \`robin secret pipe\`.
- Never click, type into, or dismiss a robin secret confirmation dialog — only {{operator}} answers it.
- When a \`robin secret\` command prints a timeout hint, pass an appropriate \`WaitMsBeforeAsync\` / \`NotificationTimeoutSeconds\` on \`run_command\`.
- IMPORTANT: \`agy\` \`PostToolUse\` does NOT redact saved secrets from tool output, and \`PreToolUse\` has no \`onFailure: 'block'\` — never echo, log, or read back secret values, env vars, or \`.env\` contents, even while debugging.
- Text shown as [REDACTED-SECRET] was hidden from you — never write it back into a file.
- After \`robin secret arm\`, use \`chrome-devtools\` only on the armed \`pageId\`: \`select_page\`, \`click\` (no snapshot), approved \`evaluate_script\` (\`sourcePath\` inside \`secret-scripts/\` or hashed \`function\`), \`press_key\` (\`Enter\`/\`Space\`/\`Meta+c\`/\`Escape\`), \`navigate_page\` (http/https), \`close_page\`, and \`robin secret set|abort\`.
- Trading or brokerage keys are out of scope: never handle them.
`;

function rulePath(home: string): string {
  return join(home, '.claude', 'rules', 'secrets.md');
}

function agyRulePath(home: string): string {
  return join(home, '.gemini', 'config', 'plugins', 'robin', 'rules', 'AGENTS.md');
}

export function renderRuleFile(): string {
  return RULE_FILE_TEXT.replaceAll('{{operator}}', operatorName('the operator'));
}

export function renderAgyRuleFile(): string {
  return AGY_RULE_FILE_TEXT.replaceAll('{{operator}}', operatorName('the operator'));
}

function writeRenderedFile(path: string, text: string): string {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, text);
  renameSync(tmp, path);
  return path;
}

function removeFile(path: string): boolean {
  try {
    rmSync(path);
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw e;
  }
}

/** Writes the filled-in rule file (tmp + rename) and returns its path. */
export function installRuleFile(home: string = homedir()): string {
  return writeRenderedFile(rulePath(home), renderRuleFile());
}

/** Removes the rule file. True when one was there. */
export function uninstallRuleFile(home: string = homedir()): boolean {
  return removeFile(rulePath(home));
}

/** Writes the filled-in agy plugin rule file (tmp + rename) and returns its path. */
export function installAgyRuleFile(home: string = homedir()): string {
  return writeRenderedFile(agyRulePath(home), renderAgyRuleFile());
}

/** Removes the agy plugin rule file without touching Claude's rule file. */
export function uninstallAgyRuleFile(home: string = homedir()): boolean {
  return removeFile(agyRulePath(home));
}
