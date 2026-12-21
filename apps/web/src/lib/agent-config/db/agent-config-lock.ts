import { agent_configs } from '@kilocode/db/schema';
import { sql } from 'drizzle-orm';
import type { DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import { CODE_REVIEW_ACTION_REQUIRED_RUNTIME_STATE_KEY } from '@/lib/code-reviews/action-required-shared';

export type AgentConfigOwner = { type: 'org'; id: string } | { type: 'user'; id: string };

/**
 * The canonical per-owner agent-config advisory lock key. Every writer that
 * changes an agent config row's state — manual enable/disable toggles, config
 * saves, code-review action-required auto-disable and email marking — uses this
 * same key so those mutations serialize instead of interleaving.
 */
export function agentConfigLockKey(
  owner: AgentConfigOwner,
  agentType: string,
  platform: string
): string {
  return `agent-config:${owner.type}:${owner.id}:${platform}:${agentType}`;
}

/** Acquires the canonical per-owner agent-config transaction advisory lock. */
export async function lockAgentConfigForOwner(
  tx: DrizzleTransaction,
  owner: AgentConfigOwner,
  agentType: string,
  platform: string
): Promise<void> {
  const lockKey = agentConfigLockKey(owner, agentType, platform);
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`);
}

/**
 * Subtracts only the code-review action-required key from `runtime_state`,
 * preserving every other key such as `uts_work_grants`. Use this in the same
 * UPDATE/upsert that writes `is_enabled` so clearing the marker is atomic with
 * the toggle.
 */
export function clearCodeReviewActionRequiredRuntimeState() {
  return sql`COALESCE(${agent_configs.runtime_state}, '{}'::jsonb) - ${CODE_REVIEW_ACTION_REQUIRED_RUNTIME_STATE_KEY}`;
}
