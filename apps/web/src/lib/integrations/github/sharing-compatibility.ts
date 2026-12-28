import 'server-only';

import { db, type DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import type { Owner } from '@/lib/integrations/core/types';
import { platformIntegrationHealthSql } from '@/lib/integrations/core/health';
import { ownerCondition } from '@/lib/integrations/db/predicates';
import { platform_integrations } from '@kilocode/db/schema';
import { and, eq, sql } from 'drizzle-orm';
import { TRPCError } from '@trpc/server';
import { hasGitHubReviewRepositoryAssignmentForOrganizationOnInstallations } from '@/lib/integrations/github/review-repository-assignments';

export async function assertGitHubAutomationCanBeEnabled(
  owner: Owner,
  executor: typeof db | DrizzleTransaction = db,
  agentType?: string
): Promise<void> {
  await executor.execute(
    sql`SELECT pg_advisory_xact_lock(hashtext(${`${owner.type}:${owner.id}`}))`
  );
  const integrations = await executor
    .select({
      role: platform_integrations.github_connection_role,
      installationId: platform_integrations.github_installation_id,
    })
    .from(platform_integrations)
    .where(
      and(
        ownerCondition(owner),
        eq(platform_integrations.platform, 'github'),
        platformIntegrationHealthSql()
      )
    );
  if (
    integrations.some(integration => integration.role === 'agent_only') &&
    !integrations.some(integration => integration.role === 'workflow')
  ) {
    // A delegated Code Review association is agent-only by design: its
    // organization may run reviews for the repositories assigned to it.
    if (agentType === 'code_review' && owner.type === 'org') {
      const installationIds = integrations.flatMap(({ installationId }) =>
        installationId ? [installationId] : []
      );
      if (
        await hasGitHubReviewRepositoryAssignmentForOrganizationOnInstallations(
          installationIds,
          owner.id,
          undefined,
          executor
        )
      ) {
        return;
      }
    }
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message: 'Agent access connections support Slack and Cloud Agent only',
    });
  }
}
