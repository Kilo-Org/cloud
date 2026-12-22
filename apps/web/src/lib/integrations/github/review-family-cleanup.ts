import 'server-only';

import { db } from '@kilocode/web-shared/lib/drizzle';
import { organizations, platform_integrations } from '@kilocode/db/schema';
import { and, eq, exists, isNotNull, isNull, or } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import {
  githubSharedAllowlistAdmissionMetadataSql,
  isGitHubAllowlistSharedAdmission,
} from '@kilocode/db';
import { disconnectGitHubInstallation } from '@/lib/integrations/db/github-installations';
import { canOrganizationCreateSharedGitHubConnection } from '@/lib/integrations/github/multiple-installations';

/**
 * A family-admitted agent-only link must not outlive the family that admitted
 * it. Disconnect both the leaving organization's links on installations the
 * old family held, and former family members' links on installations the
 * leaving organization held, except where the shared-installation allowlist
 * admits the link owner on its own.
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
  const linkOwnerChild = alias(organizations, 'link_owner_child');

  const leavingFamilyLinks = canOrganizationCreateSharedGitHubConnection(input.organizationId)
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

  const departedHolderLinks = and(
    or(
      eq(platform_integrations.owned_by_organization_id, rootOrganizationId),
      exists(
        db
          .select({ id: linkOwnerChild.id })
          .from(linkOwnerChild)
          .where(
            and(
              eq(linkOwnerChild.id, platform_integrations.owned_by_organization_id),
              eq(linkOwnerChild.parent_organization_id, rootOrganizationId)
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
            isNotNull(departingWorkflowHolder.github_installation_id),
            eq(
              departingWorkflowHolder.github_installation_id,
              platform_integrations.github_installation_id
            ),
            eq(departingWorkflowHolder.owned_by_organization_id, input.organizationId)
          )
        )
    )
  );

  const links = await db
    .select({
      id: platform_integrations.id,
      ownedByOrganizationId: platform_integrations.owned_by_organization_id,
      metadata: platform_integrations.metadata,
    })
    .from(platform_integrations)
    .where(
      and(
        eq(platform_integrations.platform, 'github'),
        eq(platform_integrations.github_connection_role, 'agent_only'),
        isNull(platform_integrations.github_disconnected_at),
        leavingFamilyLinks === undefined
          ? departedHolderLinks
          : or(leavingFamilyLinks, departedHolderLinks)
      )
    );
  for (const link of links) {
    if (link.ownedByOrganizationId === null) continue;
    if (isGitHubAllowlistSharedAdmission(link.metadata)) continue;
    if (canOrganizationCreateSharedGitHubConnection(link.ownedByOrganizationId)) {
      // Keep the allowlist admission with the link so a later allowlist change
      // does not revoke it.
      await db
        .update(platform_integrations)
        .set({ metadata: githubSharedAllowlistAdmissionMetadataSql() })
        .where(eq(platform_integrations.id, link.id));
      continue;
    }
    await disconnectGitHubInstallation({ type: 'org', id: link.ownedByOrganizationId }, link.id);
  }
}
