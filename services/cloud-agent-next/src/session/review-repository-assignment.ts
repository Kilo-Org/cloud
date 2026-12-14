import type { WorkerDb } from '@kilocode/db/client';
import { github_review_repository_assignments, platform_integrations } from '@kilocode/db/schema';
import { and, eq, isNull } from 'drizzle-orm';

/**
 * Why a delegated Code Review could not be authorized for the repository it
 * names. Every value fails the session: none is a path to ordinary agent
 * access.
 */
export type DelegatedReviewRepositoryFailure =
  | 'organization_missing'
  | 'integration_missing'
  | 'repository_missing'
  | 'association_unavailable'
  | 'assignment_missing'
  | 'assignment_unverifiable';

/** The fixed reason a refused delegated review reports. */
export const REVIEW_REPOSITORY_NOT_ASSIGNED = 'review_repository_not_assigned';

export class DelegatedReviewRepositoryUnavailableError extends Error {
  constructor(readonly reason: DelegatedReviewRepositoryFailure) {
    super('The review repository is not assigned to this organization');
    this.name = 'DelegatedReviewRepositoryUnavailableError';
  }
}

export type DelegatedReviewRepositoryRequest = {
  organizationId: string | null | undefined;
  /** The GitHub association the session pins. */
  expectedIntegrationId: string | undefined;
  /** The immutable GitHub repository ID of the reviewed repository. */
  repositoryId: number | undefined;
};

/**
 * Authorizes one delegated Code Review for the exact repository it names.
 *
 * A review on a shared (`agent_only`) association spends that organization's
 * repository assignment, so the assignment must still name this organization,
 * this installation and this repository. A removed or reassigned entry fails
 * here. The workflow role needs no assignment: its authorization is the
 * ordinary workflow path, and it returns without a query.
 *
 * Callers run this at preflight and again before every credential issuance, so
 * an input saved before the assignment changed cannot obtain a new credential.
 */
export async function assertDelegatedReviewRepositoryAssigned(
  db: WorkerDb,
  request: DelegatedReviewRepositoryRequest
): Promise<void> {
  const { organizationId, expectedIntegrationId, repositoryId } = request;
  if (organizationId === null || organizationId === undefined) {
    throw new DelegatedReviewRepositoryUnavailableError('organization_missing');
  }
  if (expectedIntegrationId === undefined) {
    throw new DelegatedReviewRepositoryUnavailableError('integration_missing');
  }
  if (repositoryId === undefined || !Number.isSafeInteger(repositoryId) || repositoryId <= 0) {
    throw new DelegatedReviewRepositoryUnavailableError('repository_missing');
  }

  const [association] = await db
    .select({
      canonicalInstallationId: platform_integrations.github_installation_id,
      connectionRole: platform_integrations.github_connection_role,
    })
    .from(platform_integrations)
    .where(
      and(
        eq(platform_integrations.id, expectedIntegrationId),
        eq(platform_integrations.platform, 'github'),
        eq(platform_integrations.integration_type, 'app'),
        eq(platform_integrations.owned_by_organization_id, organizationId),
        eq(platform_integrations.integration_status, 'active'),
        isNull(platform_integrations.suspended_at),
        isNull(platform_integrations.auth_invalid_at),
        isNull(platform_integrations.github_disconnected_at)
      )
    )
    .limit(1);
  if (association === undefined) {
    throw new DelegatedReviewRepositoryUnavailableError('association_unavailable');
  }
  if (association.connectionRole !== 'agent_only') return;
  if (association.canonicalInstallationId === null) {
    throw new DelegatedReviewRepositoryUnavailableError('association_unavailable');
  }

  const [assignment] = await db
    .select({ id: github_review_repository_assignments.id })
    .from(github_review_repository_assignments)
    .where(
      and(
        eq(
          github_review_repository_assignments.github_installation_id,
          association.canonicalInstallationId
        ),
        eq(github_review_repository_assignments.organization_id, organizationId),
        eq(github_review_repository_assignments.repository_id, repositoryId)
      )
    )
    .limit(1);
  if (assignment === undefined) {
    throw new DelegatedReviewRepositoryUnavailableError('assignment_missing');
  }
}
