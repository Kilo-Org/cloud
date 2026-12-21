import 'server-only';

import { db } from '@kilocode/web-shared/lib/drizzle';
import { organizations, platform_integrations } from '@kilocode/db/schema';
import { and, eq, exists, isNotNull, isNull, or } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { disconnectGitHubInstallation } from '@/lib/integrations/db/github-installations';
import { canOrganizationCreateSharedGitHubConnection } from '@/lib/integrations/github/multiple-installations';

/**
 * A family-admitted agent-only link must not outlive the family that admitted
 * it. Disconnect the leaving organization's links on installations the old
 * family held, except for organizations the shared-installation allowlist
 * admits on its own.
 */
export async function disconnectLeavingFamilyReviewLinks(input: {
  organizationId: string;
  /** Root of the family the organization is leaving, when it had one. */
  previousRootOrganizationId: string | null;
}): Promise<void> {
  if (canOrganizationCreateSharedGitHubConnection(input.organizationId)) return;

  const rootOrganizationId = input.previousRootOrganizationId ?? input.organizationId;
  const workflowHolder = alias(platform_integrations, 'family_workflow_holder');
  const familyChild = alias(organizations, 'family_child');
  const links = await db
    .select({ id: platform_integrations.id })
    .from(platform_integrations)
    .where(
      and(
        eq(platform_integrations.platform, 'github'),
        eq(platform_integrations.owned_by_organization_id, input.organizationId),
        eq(platform_integrations.github_connection_role, 'agent_only'),
        isNull(platform_integrations.github_disconnected_at),
        exists(
          db
            .select({ id: workflowHolder.id })
            .from(workflowHolder)
            .where(
              and(
                eq(workflowHolder.platform, 'github'),
                eq(workflowHolder.github_connection_role, 'workflow'),
                isNotNull(workflowHolder.github_installation_id),
                eq(
                  workflowHolder.github_installation_id,
                  platform_integrations.github_installation_id
                ),
                or(
                  eq(workflowHolder.owned_by_organization_id, rootOrganizationId),
                  exists(
                    db
                      .select({ id: familyChild.id })
                      .from(familyChild)
                      .where(
                        and(
                          eq(familyChild.id, workflowHolder.owned_by_organization_id),
                          eq(familyChild.parent_organization_id, rootOrganizationId),
                          isNull(familyChild.deleted_at)
                        )
                      )
                  )
                )
              )
            )
        )
      )
    );
  for (const link of links) {
    await disconnectGitHubInstallation({ type: 'org', id: input.organizationId }, link.id);
  }
}
