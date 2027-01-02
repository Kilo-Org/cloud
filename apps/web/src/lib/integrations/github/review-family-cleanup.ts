import 'server-only';

import { db } from '@kilocode/web-shared/lib/drizzle';
import { organizations, platform_integrations } from '@kilocode/db/schema';
import { and, eq, exists, isNotNull, isNull, ne, notInArray, or, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { disconnectGitHubInstallation } from '@/lib/integrations/db/github-installations';
import {
  getSharedGitHubInstallationOrganizationIds,
  GITHUB_SHARED_CONNECTION_ADMISSION_KEY,
} from '@/lib/integrations/github/multiple-installations';

/**
 * A family-admitted agent-only link must not outlive the family that admitted
 * it. Disconnect both the leaving organization's agent-only links on
 * installations the old family held and former-family organizations'
 * agent-only links on installations the leaving organization holds as workflow
 * holder, except for link owners admitted independently by the
 * shared-installation allowlist.
 */
export async function disconnectLeavingFamilyReviewLinks(input: {
  organizationId: string;
  /** Root of the family the organization is leaving, when it had one. */
  previousRootOrganizationId: string | null;
}): Promise<void> {
  const sharedConnectionOrganizationIds = getSharedGitHubInstallationOrganizationIds();
  const rootOrganizationId = input.previousRootOrganizationId ?? input.organizationId;
  const workflowHolder = alias(platform_integrations, 'family_workflow_holder');
  const workflowHolderChild = alias(organizations, 'family_workflow_holder_child');
  const linkOwnerChild = alias(organizations, 'family_link_owner_child');
  const notAllowlistAdmitted = sql`${platform_integrations.metadata}->>${GITHUB_SHARED_CONNECTION_ADMISSION_KEY} IS DISTINCT FROM 'allowlist'`;
  const notSharedAllowlistedOrganization =
    sharedConnectionOrganizationIds.size > 0
      ? notInArray(platform_integrations.owned_by_organization_id, [
          ...sharedConnectionOrganizationIds,
        ])
      : undefined;
  const rootOrganization = alias(organizations, 'family_root_organization');
  const rootOrganizationDeleted =
    input.organizationId === rootOrganizationId
      ? exists(
          db
            .select({ id: rootOrganization.id })
            .from(rootOrganization)
            .where(
              and(
                eq(rootOrganization.id, rootOrganizationId),
                isNotNull(rootOrganization.deleted_at)
              )
            )
        )
      : undefined;

  const leavingOrgLinks = db
    .select({
      id: platform_integrations.id,
      organizationId: platform_integrations.owned_by_organization_id,
    })
    .from(platform_integrations)
    .where(
      and(
        eq(platform_integrations.platform, 'github'),
        eq(platform_integrations.owned_by_organization_id, input.organizationId),
        eq(platform_integrations.github_connection_role, 'agent_only'),
        isNull(platform_integrations.github_disconnected_at),
        notAllowlistAdmitted,
        notSharedAllowlistedOrganization,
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
                ne(workflowHolder.owned_by_organization_id, input.organizationId),
                or(
                  eq(workflowHolder.owned_by_organization_id, rootOrganizationId),
                  exists(
                    db
                      .select({ id: workflowHolderChild.id })
                      .from(workflowHolderChild)
                      .where(
                        and(
                          eq(workflowHolderChild.id, workflowHolder.owned_by_organization_id),
                          eq(workflowHolderChild.parent_organization_id, rootOrganizationId),
                          isNull(workflowHolderChild.deleted_at)
                        )
                      )
                  )
                )
              )
            )
        )
      )
    );

  const formerFamilyLinksOnLeavingHolder = db
    .select({
      id: platform_integrations.id,
      organizationId: platform_integrations.owned_by_organization_id,
    })
    .from(workflowHolder)
    .innerJoin(
      platform_integrations,
      and(
        eq(platform_integrations.github_installation_id, workflowHolder.github_installation_id),
        eq(platform_integrations.platform, 'github'),
        eq(platform_integrations.github_connection_role, 'agent_only'),
        isNull(platform_integrations.github_disconnected_at),
        isNotNull(platform_integrations.owned_by_organization_id),
        ne(platform_integrations.owned_by_organization_id, input.organizationId),
        ne(platform_integrations.owned_by_organization_id, workflowHolder.owned_by_organization_id),
        notAllowlistAdmitted,
        notSharedAllowlistedOrganization
      )
    )
    .where(
      and(
        eq(workflowHolder.platform, 'github'),
        eq(workflowHolder.github_connection_role, 'workflow'),
        isNotNull(workflowHolder.github_installation_id),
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
        or(
          eq(workflowHolder.owned_by_organization_id, input.organizationId),
          ...(rootOrganizationDeleted
            ? [
                and(
                  rootOrganizationDeleted,
                  exists(
                    db
                      .select({ id: workflowHolderChild.id })
                      .from(workflowHolderChild)
                      .where(
                        and(
                          eq(workflowHolderChild.id, workflowHolder.owned_by_organization_id),
                          eq(workflowHolderChild.parent_organization_id, rootOrganizationId),
                          isNull(workflowHolderChild.deleted_at)
                        )
                      )
                  )
                ),
              ]
            : [])
        )
      )
    );

  const links = await leavingOrgLinks.unionAll(formerFamilyLinksOnLeavingHolder);

  for (const link of links) {
    if (!link.organizationId) continue;
    await disconnectGitHubInstallation({ type: 'org', id: link.organizationId }, link.id);
  }
}
