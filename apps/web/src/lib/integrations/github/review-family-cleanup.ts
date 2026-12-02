import 'server-only';

import { db } from '@kilocode/web-shared/lib/drizzle';
import { organizations, platform_integrations } from '@kilocode/db/schema';
import { and, eq, inArray, isNotNull, isNull } from 'drizzle-orm';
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
  const children = await db
    .select({ id: organizations.id })
    .from(organizations)
    .where(
      and(
        eq(organizations.parent_organization_id, rootOrganizationId),
        isNull(organizations.deleted_at)
      )
    );
  const familyOrganizationIds = [rootOrganizationId, ...children.map(child => child.id)];
  const heldInstallations = await db
    .select({ installationId: platform_integrations.github_installation_id })
    .from(platform_integrations)
    .where(
      and(
        eq(platform_integrations.platform, 'github'),
        eq(platform_integrations.github_connection_role, 'workflow'),
        inArray(platform_integrations.owned_by_organization_id, familyOrganizationIds),
        isNotNull(platform_integrations.github_installation_id)
      )
    );
  const installationIds = [
    ...new Set(
      heldInstallations.flatMap(({ installationId }) => (installationId ? [installationId] : []))
    ),
  ];
  if (installationIds.length === 0) return;

  const links = await db
    .select({ id: platform_integrations.id })
    .from(platform_integrations)
    .where(
      and(
        eq(platform_integrations.platform, 'github'),
        eq(platform_integrations.owned_by_organization_id, input.organizationId),
        eq(platform_integrations.github_connection_role, 'agent_only'),
        inArray(platform_integrations.github_installation_id, installationIds),
        isNull(platform_integrations.github_disconnected_at)
      )
    );
  for (const link of links) {
    await disconnectGitHubInstallation(
      { type: 'org', id: input.organizationId },
      link.id
    );
  }
}
