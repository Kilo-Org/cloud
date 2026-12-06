import 'server-only';

import { and, eq } from 'drizzle-orm';
import { agent_configs } from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import type { AgentConfigOwner } from '@/lib/agent-config/db/agent-configs';

/**
 * The settlement boundary of a code-review write that triggers GitLab grant enrolment: when the
 * enrolment fails, put the previous config and revision back, fenced by the exact revision this
 * request wrote. A concurrent save that already moved the revision is never overwritten.
 */
export async function settleFailedCodeReviewWrite(input: {
  owner: AgentConfigOwner;
  platform: string;
  previousConfig: { id: string; config: unknown; config_revision: number } | null | undefined;
  writtenConfigRevision: number | undefined;
}): Promise<void> {
  if (!input.previousConfig || input.writtenConfigRevision === undefined) return;
  const ownerCondition =
    input.owner.type === 'org'
      ? eq(agent_configs.owned_by_organization_id, input.owner.id)
      : eq(agent_configs.owned_by_user_id, input.owner.id);
  await db
    .update(agent_configs)
    .set({
      config: input.previousConfig.config as Record<string, unknown>,
      config_revision: input.previousConfig.config_revision,
    })
    .where(
      and(
        eq(agent_configs.id, input.previousConfig.id),
        ownerCondition,
        eq(agent_configs.platform, input.platform),
        eq(agent_configs.config_revision, input.writtenConfigRevision)
      )
    );
}
