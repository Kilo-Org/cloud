import 'server-only';

import { db } from '@kilocode/web-shared/lib/drizzle';
import { organizations, platform_integrations } from '@kilocode/db/schema';
import { and, eq, exists, isNotNull, isNull, or } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { disconnectGitHubInstallation } from '@/lib/integrations/db/github-installations';
import { hasIndependentGitHubSharingApproval } from '@/lib/integrations/github/review-repository-assignments';

/**
 * A family-admitted agent-only link must not outlive the family that admitted
 * it. Disconnect both the leaving organization's links on installations the old
 * family held and the old family's links on installations the leaving workflow
 * holder owned, applying the independent-approval record to each recipient.
 */
export async function disconnectLeavingFamilyReviewLinks(input: {
  organizationId: string;
  /** Root of the family the organization is leaving, when it had one. */
  previousRootOrganizationId: string | null;
}): Promise<void> {
  const rootOrganizationId = input.previousRootOrganizationId ?? input.organizationId;
  const workflowHolder = alias(platform_integrations, 'family_workflow_holder');
  const departingWorkflowHolder = alias(platform_integrations, 'departing_family_workflow_holder');
  const familyChild = alias(organizations, 'family_child');
  const recipientChild = alias(organizations, 'recipient_family_child');
  const links = await db
    .select({
      id: platform_integrations.id,
      organizationId: platform_integrations.owned_by_organization_id,
      metadata: platform_integrations.metadata,
    })
    .from(platform_integrations)
    .where(
      or(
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
        ),
        and(
          eq(platform_integrations.platform, 'github'),
          eq(platform_integrations.github_connection_role, 'agent_only'),
          isNotNull(platform_integrations.owned_by_organization_id),
          isNull(platform_integrations.github_disconnected_at),
          or(
            eq(platform_integrations.owned_by_organization_id, rootOrganizationId),
            exists(
              db
                .select({ id: recipientChild.id })
                .from(recipientChild)
                .where(
                  and(
                    eq(recipientChild.id, platform_integrations.owned_by_organization_id),
                    eq(recipientChild.parent_organization_id, rootOrganizationId),
                    isNull(recipientChild.deleted_at)
                  )
                )
            )
          ),
          exists(
            db
              .select({ id: departingWorkflowHolder.id })
              .from(departingWorkflowHolder)
              .where(
                and(
                  eq(departingWorkflowHolder.platform, 'github'),
                  eq(departingWorkflowHolder.github_connection_role, 'workflow'),
                  eq(departingWorkflowHolder.owned_by_organization_id, input.organizationId),
                  isNotNull(departingWorkflowHolder.github_installation_id),
                  eq(
                    departingWorkflowHolder.github_installation_id,
                    platform_integrations.github_installation_id
                  )
                )
              )
          )
        )
      )
    );
  for (const link of links) {
    if (!link.organizationId) continue;
    if (hasIndependentGitHubSharingApproval(link.metadata, link.organizationId)) continue;
    await disconnectGitHubInstallation({ type: 'org', id: link.organizationId }, link.id);
  }
}
