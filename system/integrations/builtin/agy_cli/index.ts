import { existsSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import {
  captureSession,
  getAllowedCwds,
  isCaptureSuspended,
  isCwdAllowed,
  type SessionCapture,
  TRANSCRIPT_MAX_BYTES,
} from '../../../brain/cognition/capture.ts';
import { loadPolicies } from '../../../kernel/config/load.ts';
import { AGY_INTEGRATION_NAME, listAgySessions } from '../../../lib/agy-session-registry.ts';
import { resolveUserDataDir } from '../../../lib/paths.ts';
import type { Integration, IntegrationContext, TickResult } from '../../_runtime/types.ts';
import { agyBrainRoot, agyTranscriptFileToCapture, checkAgyTranscriptPath } from './parse.ts';

const SESSION_IDLE_MS = 10 * 60_000;
const SESSION_MAX_AGE_MS = 48 * 3_600_000;
const MAX_CAPTURES_PER_TICK = 20;
const MAX_TRANSCRIPT_BYTES = TRANSCRIPT_MAX_BYTES;
const STATE_KEY_PREFIX = 'session:';

function homeDir(): string {
  return process.env.HOME ?? homedir();
}

export const integration: Integration = {
  async health(_ctx: IntegrationContext) {
    return {
      ok: true,
      message: `${AGY_INTEGRATION_NAME} reads registered agy CLI session transcripts`,
    };
  },

  async tick(ctx: IntegrationContext): Promise<TickResult> {
    const home = homeDir();
    const sessions = listAgySessions(ctx.db);
    if (!existsSync(agyBrainRoot(home)) || sessions.length === 0) {
      return { status: 'ok', ingested: 0, message: 'captured=0 skipped=0 errored=0' };
    }

    const now = ctx.now().getTime();
    let captured = 0;
    let skipped = 0;
    let errored = 0;
    let deferred = 0;

    let incognito = false;
    try {
      const userData = resolveUserDataDir();
      try {
        incognito = isCaptureSuspended(loadPolicies(userData).capture, now);
      } catch (err) {
        ctx.log.warn({ err }, 'agy_cli: policies unreadable, incognito check skipped');
      }
    } catch {
      incognito = false;
    }

    const allowedCwds = getAllowedCwds();

    for (const meta of sessions) {
      const stateKey = `${STATE_KEY_PREFIX}${meta.conversationId}`;
      const lastCapturedMtime = Number(ctx.state.get(stateKey) ?? 0);

      if (!meta.cwd || !isCwdAllowed(meta.cwd, allowedCwds)) {
        skipped++;
        ctx.log.info(
          { conversationId: meta.conversationId, cwd: meta.cwd },
          'agy_cli session skipped: cwd not allowed',
        );
        continue;
      }

      const pathCheck = checkAgyTranscriptPath(meta.transcriptPath, home);
      if (!pathCheck.ok) {
        skipped++;
        ctx.log.warn(
          { conversationId: meta.conversationId, reason: pathCheck.reason },
          'agy_cli session skipped: invalid transcript path',
        );
        continue;
      }

      let stat: ReturnType<typeof statSync>;
      try {
        stat = statSync(pathCheck.realPath);
      } catch {
        skipped++;
        continue;
      }

      const mtimeMs = stat.mtimeMs;
      const idleMs = now - mtimeMs;

      if (mtimeMs <= lastCapturedMtime) continue;

      if (idleMs < SESSION_IDLE_MS) {
        skipped++;
        continue;
      }

      if (incognito) {
        ctx.state.set(stateKey, String(mtimeMs));
        skipped++;
        continue;
      }

      if (idleMs > SESSION_MAX_AGE_MS && lastCapturedMtime === 0) {
        ctx.state.set(stateKey, String(mtimeMs));
        skipped++;
        continue;
      }

      if (captured >= MAX_CAPTURES_PER_TICK) {
        deferred++;
        continue;
      }

      if (stat.size > MAX_TRANSCRIPT_BYTES) {
        skipped++;
        ctx.log.warn(
          { conversationId: meta.conversationId, bytes: stat.size, limit: MAX_TRANSCRIPT_BYTES },
          'agy_cli session skipped: transcript exceeds size limit',
        );
        ctx.state.set(stateKey, String(mtimeMs));
        continue;
      }

      try {
        const capture: SessionCapture = agyTranscriptFileToCapture(
          meta.conversationId,
          pathCheck.realPath,
          meta.cwd,
        );
        if (capture.turns.length === 0) {
          skipped++;
          ctx.state.set(stateKey, String(mtimeMs));
          continue;
        }
        const result = await captureSession(ctx.db, ctx.llm, capture);
        if (result.captured) {
          captured++;
          ctx.log.info(
            {
              conversationId: meta.conversationId,
              turns: capture.turns.length,
              eventId: result.eventId,
            },
            'agy_cli session captured',
          );
        } else {
          skipped++;
          ctx.log.info(
            { conversationId: meta.conversationId, reason: result.skipReason },
            'agy_cli session skipped',
          );
        }
        ctx.state.set(stateKey, String(mtimeMs));
      } catch (err) {
        errored++;
        ctx.log.error(
          { err, conversationId: meta.conversationId },
          'agy_cli session capture error',
        );
      }
    }

    if (deferred > 0) {
      ctx.log.info(
        { deferred, cap: MAX_CAPTURES_PER_TICK },
        'agy_cli captures deferred to next tick (per-tick cap reached)',
      );
    }

    return {
      status: errored > 0 && captured === 0 ? 'error' : 'ok',
      ingested: captured,
      message: `captured=${captured} skipped=${skipped} errored=${errored}`,
    };
  },
};
