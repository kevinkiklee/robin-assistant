import type { z } from 'zod';
import type { WriteOrigin } from '../../brain/memory/origin.ts';
import { loadPolicies } from '../../kernel/config/load.ts';
import type { actionsPolicySchema } from '../../kernel/config/schema.ts';
import { resolveUserDataDir } from '../paths.ts';

export type ActionsPolicy = z.infer<typeof actionsPolicySchema>;

export class OperatorOnlyError extends Error {
  constructor(message = 'operator-only action') {
    super(message);
    this.name = 'OperatorOnlyError';
  }
}

/** Second layer for write actions: only a local operator session passes; a missing origin is refused. */
export function requireOperator(ctx: { origin?: WriteOrigin }): void {
  if (ctx.origin !== 'local') throw new OperatorOnlyError();
}

/**
 * Positive marker that this process is the operator's own interactive session: the
 * operator's MCP entry sets ROBIN_OPERATOR_SESSION=1. An agent run never carries it.
 */
export function isOperatorSession(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.ROBIN_OPERATOR_SESSION === '1' && env.ROBIN_AGENT_RUN !== '1';
}

/** The override when given; else the on-disk policy. Any failure reads as disabled (fail closed). */
export function actionsPolicy(override?: ActionsPolicy): ActionsPolicy {
  if (override) return override;
  try {
    return loadPolicies(resolveUserDataDir()).actions;
  } catch {
    return { enabled: false, approvalTtlHours: 24, notifyOnApproval: true };
  }
}
