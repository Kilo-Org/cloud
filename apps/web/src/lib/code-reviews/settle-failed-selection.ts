import 'server-only';

import { and, eq } from 'drizzle-orm';
import { agent_configs } from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import type { AgentConfigOwner } from '@/lib/agent-config/db/agent-configs';

export type SettleFailedCodeReviewWriteInput = {
  owner: AgentConfigOwner;
  platform: string;
  /** The row as it was before this request wrote, or null when this request inserted it. */
  previousConfig:
    | {
        id: string;
        config: unknown;
        config_revision: number;
        is_enabled: boolean;
      }
    | null
    | undefined;
  /** The revision and timestamp this request's own write produced. */
  writtenConfigRevision: number | undefined;
  writtenUpdatedAt: string | undefined;
  /** True only when this request's own write created the row. */
  inserted: boolean;
  /** Restore the whole row (a config save) or only the enable flag (an enable toggle). */
  restore?: 'all' | 'is_enabled';
};

/**
 * The settlement boundary of a code-review write that triggers GitLab grant enrolment: when the
 * enrolment fails, put the previous row back — or delete the row this request inserted — fenced by
 * the exact revision AND timestamp this request wrote. A concurrent save that already moved either
 * is never overwritten.
 */
export async function settleFailedCodeReviewWrite(
  input: SettleFailedCodeReviewWriteInput
): Promise<void> {
  if (input.writtenConfigRevision === undefined || input.writtenUpdatedAt === undefined) return;
  const ownerCondition =
    input.owner.type === 'org'
      ? eq(agent_configs.owned_by_organization_id, input.owner.id)
      : eq(agent_configs.owned_by_user_id, input.owner.id);
  const fence = and(
    ownerCondition,
    eq(agent_configs.platform, input.platform),
    eq(agent_configs.agent_type, 'code_review'),
    eq(agent_configs.config_revision, input.writtenConfigRevision),
    eq(agent_configs.updated_at, input.writtenUpdatedAt)
  );
  if (input.previousConfig === null || input.previousConfig === undefined) {
    if (input.inserted) await db.delete(agent_configs).where(fence);
    return;
  }
  await db
    .update(agent_configs)
    .set({
      ...(input.restore === 'is_enabled'
        ? { is_enabled: input.previousConfig.is_enabled }
        : {
            config: input.previousConfig.config as Record<string, unknown>,
            config_revision: input.previousConfig.config_revision,
            is_enabled: input.previousConfig.is_enabled,
          }),
    })
    .where(and(eq(agent_configs.id, input.previousConfig.id), fence));
}
