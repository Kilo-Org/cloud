import 'server-only';

import { db } from '@kilocode/web-shared/lib/drizzle';
import { INTEGRATION_STATUS, PLATFORM } from '@/lib/integrations/core/constants';
import type { GitHubAppType } from '@/lib/integrations/platforms/github/app-selector';
import { effectiveAppTypeCondition } from '@/lib/integrations/db/predicates';
import {
  github_app_installations,
  kilocode_users,
  organizations,
  platform_integrations,
} from '@kilocode/db/schema';
import {
  canonicalOrLegacyGitHubInstallationSql,
  organizationWorkflowGitHubConnectionSql,
} from '@kilocode/db';
import {
  getOrganizationsInGitHubReviewFamily,
  hasGitHubReviewRepositoryAssignmentForOrganization,
  isOrganizationInGitHubReviewFamily,
} from '@/lib/integrations/github/review-repository-assignments';
import { isBlockedAccount } from '@kilocode/web-shared/lib/user/account-status';
import { and, eq, inArray, isNull, or } from 'drizzle-orm';
import {
  canOrganizationCreateSharedGitHubConnection,
  getGitHubSharedConnectionAdmission,
  getSharedGitHubInstallationOrganizationIds,
} from './multiple-installations';
import { getGitHubRuntimeAuthorizationScope } from './runtime-authorization-scope';

export type GitHubRuntimeAuthorizationRejectionReason =
  | 'missing_association'
  | 'ambiguous_association'
  | 'malformed_owner'
  | 'missing_personal_owner'
  | 'blocked_personal_owner'
  | 'deleted_organization'
  | 'integration_status'
  | 'suspended'
  | 'auth_invalid'
  | 'disconnected'
  | 'installation_unavailable'
  | 'sharing_not_allowed';

type GitHubRuntimeAuthorizationDiagnostics = {
  installationId: string;
  appType: GitHubAppType;
  integrationIds: string[];
};

export class GitHubRuntimeAuthorizationError extends Error {
  constructor(
    readonly reason?: GitHubRuntimeAuthorizationRejectionReason,
    readonly diagnostics?: GitHubRuntimeAuthorizationDiagnostics
  ) {
    super('GitHub installation is unavailable for runtime use');
    this.name = 'GitHubRuntimeAuthorizationError';
  }
}

/** Owner and association eligibility of a row that can act for an installation. */
export type GitHubInstallationHolderRejectionReason = Exclude<
  GitHubRuntimeAuthorizationRejectionReason,
  | 'missing_association'
  | 'ambiguous_association'
  | 'installation_unavailable'
  | 'sharing_not_allowed'
>;

export type GitHubInstallationHolderState = {
  integration: {
    owned_by_user_id: string | null;
    owned_by_organization_id: string | null;
    integration_status: string | null;
    suspended_at: string | null;
    auth_invalid_at: string | null;
    github_disconnected_at: string | null;
  };
  organizationDeletedAt: string | null;
  userRecordId: string | null;
  userBlockedAt: string | null;
  userBlockedReason: string | null;
};

type RuntimeAssociation = GitHubInstallationHolderState & {
  integration: GitHubInstallationHolderState['integration'] & {
    github_installation_id: string | null;
    github_connection_role: 'workflow' | 'agent_only' | null;
    metadata: unknown;
  };
  installation: {
    lifecycle_state: 'unknown' | 'active' | 'suspended' | 'deleted';
    sharing_mode: 'exclusive' | 'web_cloud_agent';
    suspended_at: string | null;
    deleted_at: string | null;
    auth_invalid_at: string | null;
  } | null;
  organizationDeletedAt: string | null;
  userRecordId: string | null;
  userBlockedAt: string | null;
  userBlockedReason: string | null;
};

/**
 * How a caller is asking about an association.
 *
 * `resolvedOrganizationWorkflowConnection` states that the caller fetched this
 * association through the organization workflow connection definition, which
 * also accepts an eligible organization association that no writer gave a role.
 * The definition is what established that connection, so a missing role there
 * is not a sharing decision and must not be rejected as one. Personal
 * associations always store their role, so the flag cannot widen a personal
 * lookup.
 */
export type GitHubRuntimePurpose = 'workflow' | 'agent' | 'management' | 'code_review';

type RuntimeAuthorizationOptions = {
  purpose?: GitHubRuntimePurpose;
  resolvedOrganizationWorkflowConnection?: boolean;
  /**
   * Set only after the caller verified that the association's organization has
   * a repository assignment on this installation. An agent-only association is
   * delegated for code review work exactly by such an assignment.
   */
  delegatedCodeReview?: boolean;
  /**
   * Set only after the caller verified that an organization-owned agent-only
   * association is admitted by the shared-installation allowlist or by the
   * workflow holder's live review family on its bound installation.
   */
  agentOnlySharingAllowed?: boolean;
};

/**
 * Why a row cannot act for its installation, judged by owner and lifecycle
 * health alone.
 *
 * Role and sharing checks stay out because a roleless organization row is a
 * legitimate holder: the organization workflow connection definition matches
 * it. The canonical installation check also stays out because the connect path
 * validates it separately. A null row has no holder to reject.
 */
export function getGitHubInstallationHolderRejectionReason(
  association: GitHubInstallationHolderState | null | undefined
): GitHubInstallationHolderRejectionReason | null {
  if (!association) return null;

  const { integration, organizationDeletedAt, userRecordId, userBlockedAt, userBlockedReason } =
    association;
  const hasUserOwner = integration.owned_by_user_id !== null;
  const hasOrganizationOwner = integration.owned_by_organization_id !== null;
  if (hasUserOwner === hasOrganizationOwner) return 'malformed_owner';
  if (hasUserOwner) {
    if (userRecordId !== integration.owned_by_user_id) return 'missing_personal_owner';
    if (isBlockedAccount({ blocked_at: userBlockedAt, blocked_reason: userBlockedReason })) {
      return 'blocked_personal_owner';
    }
  } else if (organizationDeletedAt !== null) {
    return 'deleted_organization';
  }

  if (integration.integration_status !== INTEGRATION_STATUS.ACTIVE) return 'integration_status';
  if (integration.suspended_at !== null) return 'suspended';
  if (integration.auth_invalid_at !== null) return 'auth_invalid';
  if (integration.github_disconnected_at != null) return 'disconnected';

  return null;
}

export function getGitHubRuntimeAssociationRejectionReason(
  association: RuntimeAssociation | null | undefined,
  options?: RuntimeAuthorizationOptions
): GitHubRuntimeAuthorizationRejectionReason | null {
  if (!association) return 'missing_association';

  const holderRejection = getGitHubInstallationHolderRejectionReason(association);
  if (holderRejection !== null) return holderRejection;

  const { integration, installation } = association;
  const isWorkflowConnection =
    integration.github_connection_role === 'workflow' ||
    (integration.github_connection_role === null &&
      integration.owned_by_organization_id !== null &&
      options?.resolvedOrganizationWorkflowConnection === true);
  const delegatedCodeReviewAdmitted =
    options?.purpose === 'code_review' && options?.delegatedCodeReview === true;
  const agentOnlyPurpose =
    options?.purpose === 'agent' ||
    options?.purpose === 'management' ||
    delegatedCodeReviewAdmitted;
  const organizationAgentOnlyAdmitted =
    integration.owned_by_organization_id === null ||
    (integration.github_installation_id !== null &&
      (delegatedCodeReviewAdmitted || options?.agentOnlySharingAllowed === true));
  if (
    !isWorkflowConnection &&
    !(
      integration.github_connection_role === 'agent_only' &&
      agentOnlyPurpose &&
      organizationAgentOnlyAdmitted
    )
  )
    return 'sharing_not_allowed';
  if (integration.github_installation_id !== null) {
    if (
      installation === null ||
      installation.lifecycle_state !== 'active' ||
      installation.suspended_at !== null ||
      installation.deleted_at !== null ||
      installation.auth_invalid_at !== null
    ) {
      return 'installation_unavailable';
    }
  }

  return null;
}

export function isGitHubRuntimeAssociationAuthorized(
  association: RuntimeAssociation | null | undefined,
  options?: RuntimeAuthorizationOptions
): boolean {
  return getGitHubRuntimeAssociationRejectionReason(association, options) === null;
}

const runtimeAssociationSelection = {
  integration: {
    id: platform_integrations.id,
    owned_by_user_id: platform_integrations.owned_by_user_id,
    owned_by_organization_id: platform_integrations.owned_by_organization_id,
    integration_status: platform_integrations.integration_status,
    suspended_at: platform_integrations.suspended_at,
    auth_invalid_at: platform_integrations.auth_invalid_at,
    github_disconnected_at: platform_integrations.github_disconnected_at,
    github_installation_id: platform_integrations.github_installation_id,
    github_connection_role: platform_integrations.github_connection_role,
    metadata: platform_integrations.metadata,
  },
  installation: {
    lifecycle_state: github_app_installations.lifecycle_state,
    sharing_mode: github_app_installations.sharing_mode,
    suspended_at: github_app_installations.suspended_at,
    deleted_at: github_app_installations.deleted_at,
    auth_invalid_at: github_app_installations.auth_invalid_at,
  },
  organizationDeletedAt: organizations.deleted_at,
  userRecordId: kilocode_users.id,
  userBlockedAt: kilocode_users.blocked_at,
  userBlockedReason: kilocode_users.blocked_reason,
};

function queryRuntimeAssociations(params: {
  installationId: string;
  appType: GitHubAppType;
  allowAgentOnly: boolean;
  exactAssociationId?: string;
  integrationIds?: readonly string[];
}) {
  const { installationId, appType, allowAgentOnly, exactAssociationId, integrationIds } = params;
  return db
    .select(runtimeAssociationSelection)
    .from(platform_integrations)
    .leftJoin(
      github_app_installations,
      eq(platform_integrations.github_installation_id, github_app_installations.id)
    )
    .leftJoin(organizations, eq(platform_integrations.owned_by_organization_id, organizations.id))
    .leftJoin(kilocode_users, eq(platform_integrations.owned_by_user_id, kilocode_users.id))
    .where(
      and(
        eq(platform_integrations.platform, PLATFORM.GITHUB),
        // The workflow branch admits the organization workflow connection
        // definition next to the stored role, so an installation the product
        // reports as connected can mint a token for this organization. Any row
        // it returns without a role was resolved by that definition, which is
        // what the rejection check is told below.
        allowAgentOnly
          ? or(
              eq(platform_integrations.github_connection_role, 'workflow'),
              eq(platform_integrations.github_connection_role, 'agent_only')
            )
          : or(
              eq(platform_integrations.github_connection_role, 'workflow'),
              organizationWorkflowGitHubConnectionSql()
            ),
        eq(platform_integrations.integration_status, INTEGRATION_STATUS.ACTIVE),
        isNull(platform_integrations.github_disconnected_at),
        isNull(platform_integrations.suspended_at),
        isNull(platform_integrations.auth_invalid_at),
        exactAssociationId !== undefined
          ? eq(platform_integrations.id, exactAssociationId)
          : integrationIds !== undefined
            ? inArray(platform_integrations.id, [...integrationIds])
            : undefined,
        eq(platform_integrations.platform_installation_id, installationId),
        effectiveAppTypeCondition(appType),
        // Candidacy for THIS query: an unhealthy row must not count toward ambiguous-association
        // detection or be returned as a false candidate alongside a legitimate one (for example,
        // a disconnected former owner's stale row must not make a still-healthy owner's row look
        // ambiguous). getGitHubRuntimeAssociationRejectionReason below still re-checks the same
        // association-level health fields so it stays correct for callers that fetch an
        // association through a different, unfiltered path (for example prepare-review-payload).
        canonicalOrLegacyGitHubInstallationSql()
      )
    );
}

async function filterAuthorizedGitHubInstallationIntegrationIdsUncached(
  installationId: string,
  appType: GitHubAppType,
  ids: readonly string[]
): Promise<string[]> {
  const associations = await queryRuntimeAssociations({
    installationId,
    appType,
    allowAgentOnly: true,
    integrationIds: ids,
  });
  const sharedOrganizationIds = getSharedGitHubInstallationOrganizationIds();
  const familyCandidatesByInstallation = new Map<string, Set<string>>();
  for (const association of associations) {
    const { integration } = association;
    if (
      integration.github_connection_role === 'agent_only' &&
      integration.owned_by_organization_id !== null &&
      integration.github_installation_id !== null &&
      getGitHubSharedConnectionAdmission(integration.metadata) !== 'allowlist' &&
      !sharedOrganizationIds.has(integration.owned_by_organization_id)
    ) {
      const candidates =
        familyCandidatesByInstallation.get(integration.github_installation_id) ?? new Set<string>();
      candidates.add(integration.owned_by_organization_id);
      familyCandidatesByInstallation.set(integration.github_installation_id, candidates);
    }
  }
  const familyOrganizationsByInstallation = new Map<string, Set<string>>();
  for (const [canonicalInstallationId, organizationIds] of familyCandidatesByInstallation) {
    const familyOrganizations = await getOrganizationsInGitHubReviewFamily(
      canonicalInstallationId,
      [...organizationIds]
    );
    familyOrganizationsByInstallation.set(canonicalInstallationId, new Set(familyOrganizations));
  }
  const authorized = new Set<string>();
  for (const association of associations) {
    const { integration } = association;
    const organizationId = integration.owned_by_organization_id;
    const agentOnlySharingAllowed =
      organizationId !== null &&
      (getGitHubSharedConnectionAdmission(integration.metadata) === 'allowlist' ||
        sharedOrganizationIds.has(organizationId) ||
        (integration.github_installation_id !== null &&
          familyOrganizationsByInstallation
            .get(integration.github_installation_id)
            ?.has(organizationId) === true));
    const reason = getGitHubRuntimeAssociationRejectionReason(association, {
      purpose: 'agent',
      resolvedOrganizationWorkflowConnection: false,
      delegatedCodeReview: false,
      agentOnlySharingAllowed,
    });
    if (reason === null) authorized.add(association.integration.id);
  }
  return ids.filter(id => authorized.has(id));
}

export async function filterAuthorizedGitHubInstallationIntegrationIds(
  installationId: string,
  appType: GitHubAppType,
  integrationIds: readonly string[]
): Promise<string[]> {
  const ids = [...new Set(integrationIds)];
  if (ids.length === 0) return [];
  const scope = getGitHubRuntimeAuthorizationScope();
  if (!scope) {
    return filterAuthorizedGitHubInstallationIntegrationIdsUncached(installationId, appType, ids);
  }

  const key = `filter:${JSON.stringify([installationId, appType, ids])}`;
  const existing = scope.get(key);
  if (existing) return existing as Promise<string[]>;

  const promise = filterAuthorizedGitHubInstallationIntegrationIdsUncached(
    installationId,
    appType,
    ids
  );
  scope.set(key, promise);
  try {
    return await promise;
  } catch (error) {
    // Transient query failures must not be pinned for the rest of the request.
    if (scope.get(key) === promise) scope.delete(key);
    throw error;
  }
}

async function assertGitHubInstallationRuntimeAuthorizedUncached(
  installationId: string,
  appType: GitHubAppType,
  exactAssociationId: string | undefined,
  purpose: GitHubRuntimePurpose,
  repositoryId: number | undefined
): Promise<void> {
  const allowAgentOnly = exactAssociationId !== undefined && purpose !== 'workflow';
  const associations = await queryRuntimeAssociations({
    installationId,
    appType,
    allowAgentOnly,
    exactAssociationId,
  }).limit(exactAssociationId !== undefined ? 1 : 2);

  const delegatedCodeReview =
    purpose === 'code_review' &&
    associations.length === 1 &&
    associations[0].integration.github_connection_role === 'agent_only' &&
    associations[0].integration.owned_by_organization_id !== null &&
    associations[0].integration.github_installation_id !== null &&
    typeof repositoryId === 'number' &&
    Number.isSafeInteger(repositoryId) &&
    repositoryId > 0
      ? await hasGitHubReviewRepositoryAssignmentForOrganization(
          associations[0].integration.github_installation_id,
          associations[0].integration.owned_by_organization_id,
          repositoryId
        )
      : false;
  const association = associations.length === 1 ? associations[0] : undefined;
  const agentOnlySharingAllowed =
    allowAgentOnly &&
    association !== undefined &&
    (purpose === 'agent' || purpose === 'management') &&
    association.integration.github_connection_role === 'agent_only' &&
    association.integration.owned_by_organization_id !== null &&
    association.integration.github_installation_id !== null
      ? getGitHubSharedConnectionAdmission(association.integration.metadata) === 'allowlist' ||
        canOrganizationCreateSharedGitHubConnection(
          association.integration.owned_by_organization_id
        ) ||
        (await isOrganizationInGitHubReviewFamily(
          association.integration.github_installation_id,
          association.integration.owned_by_organization_id
        ))
      : false;
  const reason =
    associations.length > 1
      ? 'ambiguous_association'
      : getGitHubRuntimeAssociationRejectionReason(associations[0], {
          purpose: allowAgentOnly ? purpose : 'workflow',
          // The query above accepted this row on the workflow path, so a row
          // without a role is the organization workflow connection it
          // resolved, not a shared association this caller may not use.
          resolvedOrganizationWorkflowConnection: !allowAgentOnly,
          delegatedCodeReview,
          agentOnlySharingAllowed,
        });
  if (reason) {
    throw new GitHubRuntimeAuthorizationError(reason, {
      installationId,
      appType,
      integrationIds: associations.map(({ integration }) => integration.id),
    });
  }
}

function normalizeExactAssociationId(expectedIntegrationId?: string): string | undefined {
  return expectedIntegrationId && expectedIntegrationId.length > 0
    ? expectedIntegrationId
    : undefined;
}

export async function assertGitHubInstallationRuntimeAuthorized(
  installationId: string,
  appType: GitHubAppType,
  expectedIntegrationId?: string,
  purpose: GitHubRuntimePurpose = 'workflow',
  repositoryId?: number
): Promise<void> {
  const exactAssociationId = normalizeExactAssociationId(expectedIntegrationId);
  const scope = getGitHubRuntimeAuthorizationScope();
  if (!scope) {
    await assertGitHubInstallationRuntimeAuthorizedUncached(
      installationId,
      appType,
      exactAssociationId,
      purpose,
      repositoryId
    );
    return;
  }

  const key = `assert:${JSON.stringify([
    installationId,
    appType,
    exactAssociationId ?? null,
    purpose,
    repositoryId ?? null,
  ])}`;
  const existing = scope.get(key);
  if (existing) {
    await existing;
    return;
  }

  const promise = assertGitHubInstallationRuntimeAuthorizedUncached(
    installationId,
    appType,
    exactAssociationId,
    purpose,
    repositoryId
  );
  scope.set(key, promise);
  try {
    await promise;
  } catch (error) {
    // Authorization denials are stable for the request and stay memoized;
    // transient lookup failures are evicted so a later attempt can recover.
    if (!(error instanceof GitHubRuntimeAuthorizationError) && scope.get(key) === promise) {
      scope.delete(key);
    }
    throw error;
  }
}

/**
 * Re-checks the current association state without consulting the request-scoped
 * memo. Work deferred with `after()` runs after the response is sent, so it must
 * observe disconnects, suspensions, or owner blocks that happen after receipt.
 */
export async function revalidateGitHubInstallationRuntimeAuthorized(
  installationId: string,
  appType: GitHubAppType,
  expectedIntegrationId?: string,
  purpose: GitHubRuntimePurpose = 'workflow',
  repositoryId?: number
): Promise<void> {
  await assertGitHubInstallationRuntimeAuthorizedUncached(
    installationId,
    appType,
    normalizeExactAssociationId(expectedIntegrationId),
    purpose,
    repositoryId
  );
}
