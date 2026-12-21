import 'server-only';

import { db, type DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import {
  github_review_repository_assignments,
  organizations,
  platform_integrations,
} from '@kilocode/db/schema';
import { and, eq, inArray, isNull, or, sql, type AnyColumn, type SQL } from 'drizzle-orm';
import { PLATFORM } from '@/lib/integrations/core/constants';
import { platformIntegrationHealthSql } from '@/lib/integrations/core/health';
import { canOrganizationCreateSharedGitHubConnection } from '@/lib/integrations/github/multiple-installations';
import type { PlatformIntegration } from '@kilocode/db/schema';

export const GITHUB_SHARED_INSTALLATION_APPROVAL_METADATA_KEY =
  'github_shared_installation_approval';

type SqlExpression = AnyColumn | SQL;

/**
 * Whether an association was independently approved for a shared installation.
 * An explicit admission record or the current allowlist is sufficient: adding
 * an organization to the allowlist grants independent approval even for rows
 * originally admitted through family sharing.
 */
export function hasIndependentGitHubSharingApproval(
  metadata: unknown,
  organizationId: string
): boolean {
  if (canOrganizationCreateSharedGitHubConnection(organizationId)) return true;
  const record =
    typeof metadata === 'object' && metadata !== null && !Array.isArray(metadata)
      ? (metadata as Record<string, unknown>)
      : null;
  return record?.[GITHUB_SHARED_INSTALLATION_APPROVAL_METADATA_KEY] === true;
}

export function independentGitHubSharingApprovalSql(
  metadata: SqlExpression,
  organizationId: SqlExpression,
  legacyApprovedOrganizationIds: readonly string[]
): SQL {
  const approved = sql`(COALESCE(${metadata}, '{}'::jsonb) ->> ${GITHUB_SHARED_INSTALLATION_APPROVAL_METADATA_KEY}) = 'true'`;
  if (legacyApprovedOrganizationIds.length === 0) return approved;
  const legacyIds = sql.join(
    legacyApprovedOrganizationIds.map(organizationIdValue => sql`${organizationIdValue}`),
    sql`, `
  );
  return sql`(${approved} OR ${organizationId} IN (${legacyIds}))`;
}

type AssignmentDb = typeof db | DrizzleTransaction;

export async function getWorkflowGitHubIntegrationById(
  integrationId: string,
  client: AssignmentDb = db
) {
  const [integration] = await client
    .select()
    .from(platform_integrations)
    .where(
      and(
        eq(platform_integrations.id, integrationId),
        eq(platform_integrations.platform, PLATFORM.GITHUB)
      )
    )
    .limit(1);
  return integration ?? null;
}

export type GitHubReviewOrganizationFamily = {
  holderOrganizationId: string;
  rootOrganizationId: string;
  /** The holder, its parent (or the holder itself when it is the root), and the root's live children. */
  organizationIds: readonly string[];
};

/**
 * The organizations a review repository of `holderOrganizationId` may be
 * assigned to: the root of the holder's hierarchy and the root's live direct
 * children. A holder with no parent is itself the root, so its own children
 * are part of its family.
 */
export async function getGitHubReviewOrganizationFamily(
  holderOrganizationId: string,
  client: AssignmentDb = db
): Promise<GitHubReviewOrganizationFamily | null> {
  const [holder] = await client
    .select({
      id: organizations.id,
      parent_organization_id: organizations.parent_organization_id,
      deleted_at: organizations.deleted_at,
    })
    .from(organizations)
    .where(eq(organizations.id, holderOrganizationId))
    .limit(1);
  if (!holder || holder.deleted_at !== null) return null;

  const rootOrganizationId = holder.parent_organization_id ?? holder.id;
  if (rootOrganizationId !== holder.id) {
    const [root] = await client
      .select({ id: organizations.id })
      .from(organizations)
      .where(and(eq(organizations.id, rootOrganizationId), isNull(organizations.deleted_at)))
      .limit(1);
    // A holder whose parent is gone has no family to share with.
    if (!root) {
      return {
        holderOrganizationId,
        rootOrganizationId: holder.id,
        organizationIds: [holder.id],
      };
    }
  }

  const children = await client
    .select({ id: organizations.id })
    .from(organizations)
    .where(
      and(
        eq(organizations.parent_organization_id, rootOrganizationId),
        isNull(organizations.deleted_at)
      )
    );
  return {
    holderOrganizationId,
    rootOrganizationId,
    organizationIds: [rootOrganizationId, ...children.map(child => child.id)],
  };
}

export type GitHubReviewRepositoryAssignmentRow = {
  id: string;
  github_installation_id: string;
  repository_id: number;
  organization_id: string;
  created_by: string;
  created_at: string;
};

export async function listGitHubReviewRepositoryAssignments(
  githubInstallationId: string,
  client: AssignmentDb = db
): Promise<GitHubReviewRepositoryAssignmentRow[]> {
  return client
    .select({
      id: github_review_repository_assignments.id,
      github_installation_id: github_review_repository_assignments.github_installation_id,
      repository_id: github_review_repository_assignments.repository_id,
      organization_id: github_review_repository_assignments.organization_id,
      created_by: github_review_repository_assignments.created_by,
      created_at: github_review_repository_assignments.created_at,
    })
    .from(github_review_repository_assignments)
    .where(eq(github_review_repository_assignments.github_installation_id, githubInstallationId));
}

export async function listGitHubReviewRepositoryAssignmentsForOrganization(
  organizationId: string,
  client: AssignmentDb = db
): Promise<GitHubReviewRepositoryAssignmentRow[]> {
  return client
    .select({
      id: github_review_repository_assignments.id,
      github_installation_id: github_review_repository_assignments.github_installation_id,
      repository_id: github_review_repository_assignments.repository_id,
      organization_id: github_review_repository_assignments.organization_id,
      created_by: github_review_repository_assignments.created_by,
      created_at: github_review_repository_assignments.created_at,
    })
    .from(github_review_repository_assignments)
    .where(eq(github_review_repository_assignments.organization_id, organizationId));
}

export async function findGitHubReviewRepositoryAssignment(
  githubInstallationId: string,
  repositoryId: number,
  client: AssignmentDb = db
): Promise<GitHubReviewRepositoryAssignmentRow | null> {
  const [assignment] = await client
    .select({
      id: github_review_repository_assignments.id,
      github_installation_id: github_review_repository_assignments.github_installation_id,
      repository_id: github_review_repository_assignments.repository_id,
      organization_id: github_review_repository_assignments.organization_id,
      created_by: github_review_repository_assignments.created_by,
      created_at: github_review_repository_assignments.created_at,
    })
    .from(github_review_repository_assignments)
    .where(
      and(
        eq(github_review_repository_assignments.github_installation_id, githubInstallationId),
        eq(github_review_repository_assignments.repository_id, repositoryId)
      )
    )
    .limit(1);
  return assignment ?? null;
}

/**
 * Whether the organization is in the review family of the workflow holder. The
 * predicate mirrors `getGitHubReviewOrganizationFamily`: a live holder belongs
 * to its own family, and to its live root's family when its parent is live.
 */
export function organizationInReviewFamilySql(holderOrganizationId: SQL, organizationId: SQL): SQL {
  return sql`EXISTS (
    SELECT 1
    FROM organizations holder
    WHERE holder.id = ${holderOrganizationId}
      AND holder.deleted_at IS NULL
      AND (
        ${organizationId} = holder.id
        OR EXISTS (
          SELECT 1
          FROM organizations root
          WHERE root.id = COALESCE(holder.parent_organization_id, holder.id)
            AND root.deleted_at IS NULL
            AND (
              ${organizationId} = root.id
              OR EXISTS (
                SELECT 1
                FROM organizations child
                WHERE child.id = ${organizationId}
                  AND child.parent_organization_id = root.id
                  AND child.deleted_at IS NULL
              )
            )
        )
      )
  )`;
}

/**
 * Whether the organization belongs to a live workflow family holding this
 * canonical installation. Used by runtime authorization as well as review
 * assignment admission so family grants expire with the family.
 */
export function githubInstallationWorkflowFamilySql(
  githubInstallationId: SqlExpression,
  organizationId: SqlExpression
): SQL {
  return sql`EXISTS (
    SELECT 1
    FROM platform_integrations workflow
    WHERE workflow.github_installation_id = ${githubInstallationId}
      AND workflow.platform = ${PLATFORM.GITHUB}
      AND workflow.github_connection_role = 'workflow'
      AND workflow.owned_by_organization_id IS NOT NULL
      AND ${organizationInReviewFamilySql(
        sql`workflow.owned_by_organization_id`,
        sql`${organizationId}`
      )}
  )`;
}

function reviewAssignmentWorkflowFamilySql(): SQL {
  return githubInstallationWorkflowFamilySql(
    github_review_repository_assignments.github_installation_id,
    github_review_repository_assignments.organization_id
  );
}

/**
 * Whether the organization has any repository delegated to it on one of these
 * installations. Runtime authorization uses it to admit an agent-only row for
 * code review work, and nothing else.
 */
export async function hasGitHubReviewRepositoryAssignmentForOrganizationOnInstallations(
  githubInstallationIds: readonly string[],
  organizationId: string,
  repositoryId?: number,
  client: AssignmentDb = db
): Promise<boolean> {
  if (githubInstallationIds.length === 0) return false;
  const [assignment] = await client
    .select({ id: github_review_repository_assignments.id })
    .from(github_review_repository_assignments)
    .where(
      and(
        inArray(github_review_repository_assignments.github_installation_id, githubInstallationIds),
        eq(github_review_repository_assignments.organization_id, organizationId),
        repositoryId === undefined
          ? undefined
          : eq(github_review_repository_assignments.repository_id, repositoryId),
        reviewAssignmentWorkflowFamilySql()
      )
    )
    .limit(1);
  return assignment !== undefined;
}

/**
 * Whether the organization has any repository delegated to it on this
 * installation. Runtime authorization uses it to admit an agent-only row for
 * code review work, and nothing else.
 */
export async function hasGitHubReviewRepositoryAssignmentForOrganization(
  githubInstallationId: string,
  organizationId: string,
  repositoryId?: number,
  client: AssignmentDb = db
): Promise<boolean> {
  return hasGitHubReviewRepositoryAssignmentForOrganizationOnInstallations(
    [githubInstallationId],
    organizationId,
    repositoryId,
    client
  );
}

/**
 * A healthy link the organization owns on one installation. Family membership
 * is checked by the callers that admit a delegated link.
 */
export async function getHealthyOrganizationLinkForInstallation(
  organizationId: string,
  githubInstallationId: string,
  client: AssignmentDb = db
): Promise<PlatformIntegration | null> {
  const [integration] = await client
    .select()
    .from(platform_integrations)
    .where(
      and(
        eq(platform_integrations.owned_by_organization_id, organizationId),
        eq(platform_integrations.platform, PLATFORM.GITHUB),
        eq(platform_integrations.github_installation_id, githubInstallationId),
        inArray(platform_integrations.github_connection_role, ['workflow', 'agent_only']),
        platformIntegrationHealthSql()
      )
    )
    .limit(1);
  return integration ?? null;
}

export type ReviewRoutingResolution =
  | { status: 'workflow' }
  | { status: 'assigned'; integration: PlatformIntegration }
  | { status: 'unavailable' };

/**
 * The integration a repository's Code Review runs as. An assignment on the
 * installation names the organization that owns the review; without one the
 * workflow holder keeps reviewing the repository. A stale assignment whose
 * organization left the current holder's family is unavailable, never a
 * fallback to the holder.
 */
export async function resolveReviewRoutingIntegration(
  workflowIntegration: PlatformIntegration,
  repositoryId: number,
  client: AssignmentDb = db
): Promise<ReviewRoutingResolution> {
  if (
    !workflowIntegration.github_installation_id ||
    !workflowIntegration.owned_by_organization_id
  ) {
    return { status: 'workflow' };
  }
  const [assignment] = await client
    .select({
      assignmentOrganizationId: github_review_repository_assignments.organization_id,
      inFamily: sql<boolean>`${organizationInReviewFamilySql(
        sql`${workflowIntegration.owned_by_organization_id}`,
        sql`${github_review_repository_assignments.organization_id}`
      )}`,
      integration: platform_integrations,
    })
    .from(github_review_repository_assignments)
    .leftJoin(
      platform_integrations,
      and(
        eq(
          platform_integrations.owned_by_organization_id,
          github_review_repository_assignments.organization_id
        ),
        eq(platform_integrations.platform, PLATFORM.GITHUB),
        eq(
          platform_integrations.github_installation_id,
          github_review_repository_assignments.github_installation_id
        ),
        inArray(platform_integrations.github_connection_role, ['workflow', 'agent_only']),
        platformIntegrationHealthSql()
      )
    )
    .where(
      and(
        eq(
          github_review_repository_assignments.github_installation_id,
          workflowIntegration.github_installation_id
        ),
        eq(github_review_repository_assignments.repository_id, repositoryId)
      )
    )
    .limit(1);
  if (
    !assignment ||
    assignment.assignmentOrganizationId === workflowIntegration.owned_by_organization_id
  ) {
    return { status: 'workflow' };
  }
  if (!assignment.inFamily) {
    return { status: 'unavailable' };
  }
  const integration = assignment.integration as unknown as PlatformIntegration | null;
  return integration?.id ? { status: 'assigned', integration } : { status: 'unavailable' };
}

export async function deleteGitHubReviewRepositoryAssignmentsForInstallation(
  githubInstallationId: string,
  client: AssignmentDb = db
): Promise<void> {
  await client
    .delete(github_review_repository_assignments)
    .where(eq(github_review_repository_assignments.github_installation_id, githubInstallationId));
}

/** The numeric repository id a review names, from the integration's cached list. */
export async function findGitHubRepositoryIdForReview(
  integration: PlatformIntegration,
  repoFullName: string,
  client: AssignmentDb = db
): Promise<number | null> {
  const cached = Array.isArray(integration.repositories)
    ? integration.repositories.find(
        repository => typeof repository?.id === 'number' && repository.full_name === repoFullName
      )
    : undefined;
  if (cached) return cached.id as number;
  if (!integration.github_installation_id) return null;
  const [workflow] = await client
    .select({ repositories: platform_integrations.repositories })
    .from(platform_integrations)
    .where(
      and(
        eq(platform_integrations.platform, PLATFORM.GITHUB),
        eq(platform_integrations.github_installation_id, integration.github_installation_id),
        eq(platform_integrations.github_connection_role, 'workflow')
      )
    )
    .limit(1);
  const match = Array.isArray(workflow?.repositories)
    ? workflow.repositories.find(
        repository => typeof repository?.id === 'number' && repository.full_name === repoFullName
      )
    : undefined;
  return match ? (match.id as number) : null;
}

/**
 * Whether `organizationId` is the workflow holder of the installation or a
 * member of the holder's family. Family-aware admission grants an agent-only
 * association only to these organizations.
 */
export async function isOrganizationInGitHubReviewFamily(
  githubInstallationId: string,
  organizationId: string,
  client: AssignmentDb = db
): Promise<boolean> {
  const [holder] = await client
    .select({ organizationId: platform_integrations.owned_by_organization_id })
    .from(platform_integrations)
    .where(
      and(
        eq(platform_integrations.github_installation_id, githubInstallationId),
        eq(platform_integrations.platform, PLATFORM.GITHUB),
        eq(platform_integrations.github_connection_role, 'workflow'),
        organizationInReviewFamilySql(
          sql`${platform_integrations.owned_by_organization_id}`,
          sql`${organizationId}`
        )
      )
    )
    .limit(1);
  return holder !== undefined;
}

export async function assignGitHubReviewRepository(input: {
  githubInstallationId: string;
  repositoryId: number;
  organizationId: string;
  createdBy: string;
  expectedOrganizationId?: string;
}): Promise<GitHubReviewRepositoryAssignmentRow | null> {
  const [assignment] = await db
    .insert(github_review_repository_assignments)
    .values({
      github_installation_id: input.githubInstallationId,
      repository_id: input.repositoryId,
      organization_id: input.organizationId,
      created_by: input.createdBy,
    })
    .onConflictDoUpdate({
      target: [
        github_review_repository_assignments.github_installation_id,
        github_review_repository_assignments.repository_id,
      ],
      set: {
        organization_id: input.organizationId,
        created_by: input.createdBy,
      },
      ...(input.expectedOrganizationId === undefined
        ? {}
        : {
            setWhere: eq(
              github_review_repository_assignments.organization_id,
              input.expectedOrganizationId
            ),
          }),
    })
    .returning({
      id: github_review_repository_assignments.id,
      github_installation_id: github_review_repository_assignments.github_installation_id,
      repository_id: github_review_repository_assignments.repository_id,
      organization_id: github_review_repository_assignments.organization_id,
      created_by: github_review_repository_assignments.created_by,
      created_at: github_review_repository_assignments.created_at,
    });
  return assignment ?? null;
}

export async function unassignGitHubReviewRepository(
  githubInstallationId: string,
  repositoryId: number,
  expectedOrganizationId?: string
): Promise<boolean> {
  const deleted = await db
    .delete(github_review_repository_assignments)
    .where(
      and(
        eq(github_review_repository_assignments.github_installation_id, githubInstallationId),
        eq(github_review_repository_assignments.repository_id, repositoryId),
        ...(expectedOrganizationId === undefined
          ? []
          : [eq(github_review_repository_assignments.organization_id, expectedOrganizationId)])
      )
    )
    .returning({ id: github_review_repository_assignments.id });
  return deleted.length > 0;
}

/**
 * Removes the assignments an organization can no longer keep when it leaves
 * its family: the repositories delegated to it, and — when it held the
 * installation — every assignment made inside the family it left.
 */
export async function deleteGitHubReviewRepositoryAssignmentsForLeavingOrganization(
  organizationId: string,
  client: AssignmentDb = db
): Promise<void> {
  const heldInstallations = await client
    .select({ github_installation_id: platform_integrations.github_installation_id })
    .from(platform_integrations)
    .where(
      and(
        eq(platform_integrations.owned_by_organization_id, organizationId),
        eq(platform_integrations.platform, PLATFORM.GITHUB),
        eq(platform_integrations.github_connection_role, 'workflow')
      )
    );
  const installationIds = heldInstallations.flatMap(({ github_installation_id }) =>
    github_installation_id ? [github_installation_id] : []
  );
  await client
    .delete(github_review_repository_assignments)
    .where(
      installationIds.length > 0
        ? or(
            eq(github_review_repository_assignments.organization_id, organizationId),
            inArray(github_review_repository_assignments.github_installation_id, installationIds)
          )
        : eq(github_review_repository_assignments.organization_id, organizationId)
    );
}

export async function getWorkflowIntegrationsByCanonicalInstallationIds(
  githubInstallationIds: readonly string[],
  client: AssignmentDb = db
) {
  if (githubInstallationIds.length === 0) return [];
  return client
    .select()
    .from(platform_integrations)
    .where(
      and(
        eq(platform_integrations.platform, PLATFORM.GITHUB),
        inArray(platform_integrations.github_installation_id, githubInstallationIds),
        eq(platform_integrations.github_connection_role, 'workflow')
      )
    );
}
