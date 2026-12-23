import 'server-only';

import { db } from '@kilocode/web-shared/lib/drizzle';
import { organizations, platform_integrations } from '@kilocode/db/schema';
import { and, eq, exists, isNotNull, isNull, ne, or } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { disconnectGitHubInstallation } from '@/lib/integrations/db/github-installations';
import { canOrganizationCreateSharedGitHubConnection } from '@/lib/integrations/github/multiple-installations';

/**
 * A family-admitted agent-only link must not outlive the family that admitted
 * it. Disconnect the leaving organization's links on installations the old
 * family held, and the previous family's links on installations the leaving
 * organization held, except for organizations the shared-installation
 * allowlist admits on its own.
 */
export async function disconnectLeavingFamilyReviewLinks(input: {
  organizationId: string;
  /** Root of the family the organization is leaving, when it had one. */
  previousRootOrganizationId: string | null;
}): Promise<void> {
  const leavingIsAdmitted = canOrganizationCreateSharedGitHubConnection(input.organizationId);
  const rootOrganizationId = input.previousRootOrganizationId ?? input.organizationId;
  const leavingIsOldRoot = rootOrganizationId === input.organizationId;
  const workflowHolder = alias(platform_integrations, 'family_workflow_holder');
  const leavingWorkflowHolder = alias(platform_integrations, 'leaving_family_workflow_holder');
  const familyChild = alias(organizations, 'family_child');
  const familyMember = alias(organizations, 'family_member');

  const leavingOwnLinks = leavingIsAdmitted
    ? undefined
    : and(
        eq(platform_integrations.owned_by_organization_id, input.organizationId),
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
      );

  const previousFamilyLinks = and(
    ne(platform_integrations.owned_by_organization_id, input.organizationId),
    or(
      eq(platform_integrations.owned_by_organization_id, rootOrganizationId),
      exists(
        db
          .select({ id: familyMember.id })
          .from(familyMember)
          .where(
            and(
              eq(familyMember.id, platform_integrations.owned_by_organization_id),
              eq(familyMember.parent_organization_id, rootOrganizationId)
            )
          )
      )
    ),
    exists(
      db
        .select({ id: leavingWorkflowHolder.id })
        .from(leavingWorkflowHolder)
        .where(
          and(
            eq(leavingWorkflowHolder.platform, 'github'),
            eq(leavingWorkflowHolder.github_connection_role, 'workflow'),
            isNotNull(leavingWorkflowHolder.github_installation_id),
            eq(
              leavingWorkflowHolder.github_installation_id,
              platform_integrations.github_installation_id
            ),
            leavingIsOldRoot
              ? or(
                  eq(leavingWorkflowHolder.owned_by_organization_id, input.organizationId),
                  exists(
                    db
                      .select({ id: familyChild.id })
                      .from(familyChild)
                      .where(
                        and(
                          eq(familyChild.id, leavingWorkflowHolder.owned_by_organization_id),
                          eq(familyChild.parent_organization_id, rootOrganizationId),
                          isNull(familyChild.deleted_at)
                        )
                      )
                  )
                )
              : eq(leavingWorkflowHolder.owned_by_organization_id, input.organizationId)
          )
        )
    )
  );

  const links = await db
    .select({
      id: platform_integrations.id,
      organizationId: platform_integrations.owned_by_organization_id,
    })
    .from(platform_integrations)
    .where(
      and(
        eq(platform_integrations.platform, 'github'),
        eq(platform_integrations.github_connection_role, 'agent_only'),
        isNull(platform_integrations.github_disconnected_at),
        leavingOwnLinks ? or(leavingOwnLinks, previousFamilyLinks) : previousFamilyLinks
      )
    );

  for (const link of links) {
    if (!link.organizationId) continue;
    if (canOrganizationCreateSharedGitHubConnection(link.organizationId)) continue;
    await disconnectGitHubInstallation({ type: 'org', id: link.organizationId }, link.id);
  }
}
