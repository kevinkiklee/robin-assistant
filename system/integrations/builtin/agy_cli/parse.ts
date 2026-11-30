import { lstatSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative } from 'node:path';
import {
  type SessionCapture,
  type SessionTurn,
  TRANSCRIPT_MAX_BYTES,
} from '../../../brain/cognition/capture.ts';

interface RawAgyEntry {
  step_index?: unknown;
  source?: unknown;
  type?: unknown;
  content?: unknown;
  truncated_fields?: unknown;
}

/** Root directory where `agy` CLI stores per-conversation artifacts and transcripts. */
export function agyBrainRoot(home: string = process.env.HOME ?? homedir()): string {
  return join(home, '.gemini', 'antigravity-cli', 'brain');
}

function isInside(root: string, real: string): boolean {
  const rel = relative(root, real);
  return !!rel && !rel.startsWith('..') && !isAbsolute(rel);
}

/**
 * Verify that `transcriptPath` resolves (following symlinks) to a `.jsonl` regular file
 * strictly inside `<home>/.gemini/antigravity-cli/brain/`.
 */
export function checkAgyTranscriptPath(
  transcriptPath: string,
  home: string = process.env.HOME ?? homedir(),
): { ok: true; realPath: string } | { ok: false; reason: string } {
  let rootReal: string;
  try {
    rootReal = realpathSync(agyBrainRoot(home));
  } catch {
    return { ok: false, reason: 'brain_root_unreadable' };
  }

  let real: string;
  try {
    real = realpathSync(transcriptPath);
  } catch {
    return { ok: false, reason: 'transcript_unreadable' };
  }

  if (!isInside(rootReal, real)) {
    return { ok: false, reason: 'transcript_outside_brain' };
  }
  if (!real.endsWith('.jsonl')) {
    return { ok: false, reason: 'transcript_invalid_extension' };
  }
  try {
    if (!statSync(real).isFile()) {
      return { ok: false, reason: 'transcript_not_file' };
    }
  } catch {
    return { ok: false, reason: 'transcript_unreadable' };
  }

  return { ok: true, realPath: real };
}

/**
 * Extract only the user's request text from an `agy` `USER_INPUT` content payload,
 * stripping `<ADDITIONAL_METADATA>`, `<SKILL>`, and `<USER_SETTINGS_CHANGE>` wrappers.
 */
export function extractUserRequest(content: string): string {
  const match = content.match(/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/);
  if (match) return match[1].trim();
  const openTag = '<USER_REQUEST>';
  const openIdx = content.indexOf(openTag);
  if (openIdx !== -1) return content.slice(openIdx + openTag.length).trim();
  return content.trim();
}

/**
 * Load sibling `transcript_full.jsonl` indexed by `step_index` when present and within
 * `TRANSCRIPT_MAX_BYTES`. Returns `null` when absent, oversized, or unreadable.
 */
function loadFullContentMap(transcriptPath: string): Map<number, string> | null {
  const fullPath = join(dirname(transcriptPath), 'transcript_full.jsonl');
  let lstat: ReturnType<typeof lstatSync>;
  try {
    lstat = lstatSync(fullPath);
  } catch {
    return null;
  }
  if (lstat.isSymbolicLink() || !lstat.isFile() || lstat.size > TRANSCRIPT_MAX_BYTES) return null;

  let raw: string;
  try {
    raw = readFileSync(fullPath, 'utf8');
  } catch {
    return null;
  }

  const byStep = new Map<number, string>();
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    let parsed: RawAgyEntry;
    try {
      parsed = JSON.parse(line) as RawAgyEntry;
    } catch {
      continue;
    }
    if (typeof parsed.step_index === 'number' && typeof parsed.content === 'string') {
      byStep.set(parsed.step_index, parsed.content);
    }
  }
  return byStep;
}

function hasTruncatedContent(entry: RawAgyEntry): boolean {
  return Array.isArray(entry.truncated_fields) && entry.truncated_fields.includes('content');
}

/**
 * Parse an `agy` `transcript.jsonl` file into a `SessionCapture` (`sessionId: agy:<conversationId>`).
 * Missing files (`ENOENT`) yield empty turns so callers can skip cleanly.
 */
export function agyTranscriptFileToCapture(
  conversationId: string,
  transcriptPath: string,
  cwd?: string,
): SessionCapture {
  const sessionId = `agy:${conversationId}`;
  let raw: string;
  try {
    raw = readFileSync(transcriptPath, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return { sessionId, turns: [], cwd };
    }
    throw err;
  }

  let fullMapLoaded = false;
  let fullMap: Map<number, string> | null = null;
  const resolveRawContent = (entry: RawAgyEntry): string | null => {
    if (hasTruncatedContent(entry) && typeof entry.step_index === 'number') {
      if (!fullMapLoaded) {
        fullMapLoaded = true;
        fullMap = loadFullContentMap(transcriptPath);
      }
      const fullContent = fullMap?.get(entry.step_index);
      if (typeof fullContent === 'string') return fullContent;
    }
    return typeof entry.content === 'string' ? entry.content : null;
  };

  const turns: SessionTurn[] = [];
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    let entry: RawAgyEntry;
    try {
      entry = JSON.parse(line) as RawAgyEntry;
    } catch {
      continue;
    }
    if (!entry || typeof entry !== 'object') continue;

    if (entry.type === 'USER_INPUT' && entry.source === 'USER_EXPLICIT') {
      const rawContent = resolveRawContent(entry);
      if (rawContent === null) continue;
      const text = extractUserRequest(rawContent);
      if (text) turns.push({ role: 'user', content: text });
    } else if (entry.type === 'PLANNER_RESPONSE' && entry.source === 'MODEL') {
      const rawContent = resolveRawContent(entry);
      if (rawContent === null) continue;
      const text = rawContent.trim();
      if (text) turns.push({ role: 'assistant', content: text });
    }
  }

  return { sessionId, turns, cwd };
}
