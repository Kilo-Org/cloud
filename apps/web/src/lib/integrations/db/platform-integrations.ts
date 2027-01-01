import {
  db,
  type DrizzleConnection,
  type DrizzleTransaction,
} from '@kilocode/web-shared/lib/drizzle';
import { isBlockedAccount } from '@kilocode/web-shared/lib/user/account-status';
import { loadEffectiveMembershipRows } from '@kilocode/web-shared/lib/organizations/effective-membership';
import { ORGANIZATION_MANAGE_ROLES } from '@kilocode/app-shared/organizations';
import { retireInstallationBotGrants } from '@/lib/bot-grants';
import {
  github_app_installations,
  kilocode_users,
  organizations,
  platform_integrations,
} from '@kilocode/db/schema';
import {
  organizationWorkflowGitHubConnectionSql,
  organizationWorkflowGitHubPreferenceSql,
} from '@kilocode/db';
import {
  fenceInstallationWorkGrants,
  removedWorkGrantRepositories,
} from '@kilocode/db/unattended-work-grants';
import { eq, and, or, isNull, isNotNull, inArray, asc, desc, sql, ne } from 'drizzle-orm';
import type {
  GitHubRequester,
  IntegrationPermissions,
  KiloRequester,
  Owner,
  PlatformRepository,
} from '../core/types';
import { INTEGRATION_STATUS, PLATFORM, PENDING_APPROVAL_STATUS } from '../core/constants';
import type { IntegrationStatus } from '../core/constants';
import { isPlatformIntegrationHealthy, platformIntegrationHealthSql } from '../core/health';
import { PendingInstallationMetadataWrapperSchema } from '../core/schemas';
import type { GitHubAppType } from '../platforms/github/app-selector';
import { canOrganizationUseMultipleGitHubInstallations } from '../github/multiple-installations';
import { ownerFromIntegration } from '../core/owner';
import {
  effectiveAppTypeCondition,
  occupiesAnotherGitHubInstallationSlot,
  ownerCondition,
} from './predicates';
import { lockGitHubInstallationIdentity } from './github-installations';
import {
  cancelActiveCodeReviewsForIntegration,
  settleCancelledReviews,
  type CancelledReviewRow,
} from '@/lib/code-reviews/db/code-reviews';
import { getPostgresErrorCode, RETRYABLE_TRANSACTION_SQLSTATES } from '@/lib/db-errors';
import {
  buildGitLabPlatformRepositoryId,
  GitLabInstanceUrlError,
} from '../platforms/gitlab/instance-url';

/**
 * Exact app-type scope. The writers below must not reach a row whose app type
 * is NULL: the caller named one app, and a legacy row that predates the column
 * cannot be attributed to it. Readers that must include legacy rows use
 * `effectiveAppTypeCondition`.
 */
function exactAppTypeCondition(appType: GitHubAppType) {
  return eq(platform_integrations.github_app_type, appType);
}

/**
 * Scope of one owner's association: owner, platform, and — when the caller
 * knows them — the exact app type and installation row. Shared by every
 * owner-scoped suspend, unsuspend and delete so row selection cannot drift
 * between the entry points.
 */
function ownerIntegrationScope(
  owner: Owner,
  platform: string,
  githubAppType?: GitHubAppType,
  installationId?: string
) {
  const conditions = [ownerCondition(owner), eq(platform_integrations.platform, platform)];
  if (githubAppType) conditions.push(exactAppTypeCondition(githubAppType));
  if (installationId) {
    conditions.push(eq(platform_integrations.platform_installation_id, installationId));
  }
  return conditions;
}

/**
 * Finds a platform integration by installation ID.
 *
 * GitHub uniqueness is keyed on `(platform, github_app_type, installation_id)`,
 * so the same installation ID can exist once per app type (owned by different
 * owners). Callers that know the app type must pass `githubAppType` to select
 * the correct row. Callers without an app type (e.g. legacy bot-link states)
 * keep the unscoped lookup, which preserves legacy behavior.
 */
function installationLookupConditions(
  platform: string,
  installationId: string,
  githubAppType?: GitHubAppType,
  options?: { includeEligibleRolelessOrganizationWorkflow?: boolean }
) {
  const conditions = [
    eq(platform_integrations.platform, platform),
    eq(platform_integrations.platform_installation_id, installationId),
  ];
  if (platform === PLATFORM.GITHUB) {
    conditions.push(
      options?.includeEligibleRolelessOrganizationWorkflow
        ? sql`(${platform_integrations.github_connection_role} = 'workflow' OR ${organizationWorkflowGitHubConnectionSql()})`
        : eq(platform_integrations.github_connection_role, 'workflow')
    );
  }
  if (githubAppType) conditions.push(effectiveAppTypeCondition(githubAppType));
  return conditions;
}

export async function findIntegrationByInstallationId(
  platform: string,
  installationId: string | undefined,
  githubAppType?: GitHubAppType,
  options?: { includeEligibleRolelessOrganizationWorkflow?: boolean }
) {
  if (!installationId) return null;

  const integrations = await db
    .select()
    .from(platform_integrations)
    .where(and(...installationLookupConditions(platform, installationId, githubAppType, options)))
    .limit(platform === PLATFORM.GITHUB ? 2 : 1);

  return integrations.length === 1 ? integrations[0] : null;
}

/**
 * Slim sibling of `findIntegrationByInstallationId` for callers that only need
 * to decide whether a delivery can be routed. Selecting scalar health and
 * ownership columns avoids detoasting the large JSONB/array columns
 * (`repositories`, `metadata`, `permissions`, `scopes`) on acknowledge-only
 * webhook deliveries.
 */
export async function findIntegrationRoutabilityByInstallationId(
  platform: string,
  installationId: string | undefined,
  githubAppType?: GitHubAppType,
  options?: { includeEligibleRolelessOrganizationWorkflow?: boolean }
) {
  if (!installationId) return null;

  const integrations = await db
    .select({
      id: platform_integrations.id,
      owned_by_organization_id: platform_integrations.owned_by_organization_id,
      integration_status: platform_integrations.integration_status,
      suspended_at: platform_integrations.suspended_at,
      auth_invalid_at: platform_integrations.auth_invalid_at,
      github_disconnected_at: platform_integrations.github_disconnected_at,
    })
    .from(platform_integrations)
    .where(and(...installationLookupConditions(platform, installationId, githubAppType, options)))
    .limit(platform === PLATFORM.GITHUB ? 2 : 1);

  return integrations.length === 1 ? integrations[0] : null;
}

/**
 * Resolves the connected (non-locally-disconnected) association for an
 * installation. `findIntegrationByInstallationId` has no health filter and no
 * ordering, so after one tenant disconnects it can return the retained
 * disconnected row ahead of the tenant that still owns the installation.
 */
export async function findConnectedIntegrationByInstallationId(
  platform: string,
  installationId: string | undefined,
  githubAppType?: GitHubAppType
) {
  if (!installationId) return null;

  const integrations = await db
    .select()
    .from(platform_integrations)
    .where(
      and(
        ...installationLookupConditions(platform, installationId, githubAppType),
        isNull(platform_integrations.github_disconnected_at)
      )
    )
    .limit(platform === PLATFORM.GITHUB ? 2 : 1);

  return integrations.length === 1 ? integrations[0] : null;
}

export async function findGitHubBotLinkIntegrations(input: {
  installationId: string;
  appType: GitHubAppType;
  platformIntegrationId?: string;
}): Promise<(typeof platform_integrations.$inferSelect)[]> {
  const canonicalIdentity = await db.query.github_app_installations.findFirst({
    where: and(
      eq(github_app_installations.github_app_type, input.appType),
      eq(github_app_installations.installation_id, input.installationId)
    ),
  });
  const rows = await db
    .select({ integration: platform_integrations, canonical: github_app_installations })
    .from(platform_integrations)
    .leftJoin(
      github_app_installations,
      eq(platform_integrations.github_installation_id, github_app_installations.id)
    )
    .where(
      and(
        eq(platform_integrations.github_connection_role, 'workflow'),
        input.platformIntegrationId
          ? eq(platform_integrations.id, input.platformIntegrationId)
          : and(
              eq(platform_integrations.platform, PLATFORM.GITHUB),
              eq(platform_integrations.platform_installation_id, input.installationId),
              effectiveAppTypeCondition(input.appType)
            )
      )
    )
    .limit(input.platformIntegrationId ? 1 : 2);
  return rows.flatMap(({ integration, canonical }) => {
    if (
      integration.platform !== PLATFORM.GITHUB ||
      integration.github_connection_role !== 'workflow' ||
      integration.platform_installation_id !== input.installationId ||
      (integration.github_app_type ?? 'standard') !== input.appType ||
      !isPlatformIntegrationHealthy(integration)
    ) {
      return [];
    }
    if (!integration.github_installation_id) {
      return !canonicalIdentity && integration.github_app_type === null ? [integration] : [];
    }
    const canonicalUsable =
      canonical?.id === integration.github_installation_id &&
      canonical.installation_id === input.installationId &&
      canonical.github_app_type === input.appType &&
      canonical.lifecycle_state === 'active' &&
      !canonical.suspended_at &&
      !canonical.deleted_at &&
      !canonical.auth_invalid_at;
    return canonicalUsable ? [integration] : [];
  });
}

export async function findIntegrationByInstallationIdForOwner(
  owner: Owner,
  platform: (typeof PLATFORM)[keyof typeof PLATFORM],
  platformInstallationId: string,
  githubAppType?: GitHubAppType,
  /** Run inside a caller-owned transaction, for example when the row was
   *  written in the same transaction and must be read back before commit. */
  transaction?: DrizzleTransaction
) {
  const [integration] = await (transaction ?? db)
    .select()
    .from(platform_integrations)
    .where(
      and(
        ownerCondition(owner),
        eq(platform_integrations.platform, platform),
        eq(platform_integrations.platform_installation_id, platformInstallationId),
        githubAppType ? effectiveAppTypeCondition(githubAppType) : undefined
      )
    )
    .limit(1);
  return integration;
}

/**
 * Gets an organization's preferred integration, including an unhealthy row
 * when no healthy integration exists. Use this for status and recovery UI.
 *
 * A GitHub workflow lookup uses the shared organization workflow connection
 * definition, so a roleless association that is the organization's real
 * installation resolves here exactly as the installation surfaces and the
 * operational lookups resolve it.
 */
export async function getIntegrationForOrganization(
  organizationId: string,
  platform: string,
  purpose: 'workflow' | 'management' = 'workflow',
  connection: DrizzleConnection = db
) {
  const isGithubWorkflow = platform === PLATFORM.GITHUB && purpose === 'workflow';
  const [integration] = await connection
    .select()
    .from(platform_integrations)
    .where(
      and(
        eq(platform_integrations.owned_by_organization_id, organizationId),
        eq(platform_integrations.platform, platform),
        isGithubWorkflow ? organizationWorkflowGitHubConnectionSql() : undefined
      )
    )
    .orderBy(
      desc(platformIntegrationHealthSql()),
      ...(isGithubWorkflow
        ? [
            desc(organizationWorkflowGitHubPreferenceSql()),
            asc(platform_integrations.created_at),
            asc(platform_integrations.id),
          ]
        : [
            platform === PLATFORM.GITHUB
              ? asc(platform_integrations.created_at)
              : desc(platform_integrations.updated_at),
            asc(platform_integrations.id),
          ])
    )
    .limit(1);

  return integration || null;
}

/**
 * Gets the oldest healthy GitHub integration for an organization.
 * Operational callers must not fall back to an unhealthy installation.
 *
 * The healthy organization workflow connection includes a roleless association
 * that is the organization's real installation, so a Security Agent operation
 * serves the same installation its entry gate reports.
 */
function primaryOrgGitHubConditions(organizationId: string) {
  return and(
    eq(platform_integrations.owned_by_organization_id, organizationId),
    eq(platform_integrations.platform, PLATFORM.GITHUB),
    organizationWorkflowGitHubConnectionSql(),
    platformIntegrationHealthSql()
  );
}

function primaryOrgGitHubOrder() {
  return [
    desc(organizationWorkflowGitHubPreferenceSql()),
    asc(platform_integrations.created_at),
    asc(platform_integrations.id),
  ];
}

export async function getPrimaryGitHubIntegrationForOrganization(
  organizationId: string,
  connection: DrizzleConnection = db
) {
  const [integration] = await connection
    .select()
    .from(platform_integrations)
    .where(primaryOrgGitHubConditions(organizationId))
    .orderBy(...primaryOrgGitHubOrder())
    .limit(1);

  return integration ?? null;
}

export async function getAllIntegationsForOrganization(organizationId: string) {
  const integrations = await db
    .select()
    .from(platform_integrations)
    .where(and(eq(platform_integrations.owned_by_organization_id, organizationId)));

  return integrations;
}

export async function getIntegrationById(integrationId: string, organizationId?: string) {
  const [integration] = await db
    .select()
    .from(platform_integrations)
    .where(
      organizationId
        ? and(
            eq(platform_integrations.id, integrationId),
            eq(platform_integrations.owned_by_organization_id, organizationId)
          )
        : eq(platform_integrations.id, integrationId)
    )
    .limit(1);

  return integration || null;
}

/**
 * Narrow projection for code-review fix session confirmation. The route only
 * validates ownership and provenance and reads the bot model metadata, so wide
 * integration columns (`repositories`, `permissions`, `scopes`, ...) stay
 * unread. The primary-key lookup keeps the same row selection as
 * `getIntegrationById` without an organization filter.
 */
export async function getIntegrationForFixSession(integrationId: string) {
  const [integration] = await db
    .select({
      id: platform_integrations.id,
      platform: platform_integrations.platform,
      owned_by_user_id: platform_integrations.owned_by_user_id,
      owned_by_organization_id: platform_integrations.owned_by_organization_id,
      platform_installation_id: platform_integrations.platform_installation_id,
      github_app_type: platform_integrations.github_app_type,
      metadata: platform_integrations.metadata,
    })
    .from(platform_integrations)
    .where(eq(platform_integrations.id, integrationId))
    .limit(1);

  return integration || null;
}

export async function getGitHubIntegrationById(owner: Owner, integrationId: string) {
  const ownershipCondition = ownerCondition(owner);

  const [integration] = await db
    .select()
    .from(platform_integrations)
    .where(
      and(
        eq(platform_integrations.id, integrationId),
        ownershipCondition,
        eq(platform_integrations.platform, PLATFORM.GITHUB)
      )
    )
    .limit(1);

  return integration ?? null;
}

/**
 * Creates or updates a platform integration using atomic upsert
 * @param data - Integration data with required platformInstallationId
 */
export async function upsertPlatformIntegration(data: {
  organizationId: string;
  platform: string;
  integrationType: string;
  platformInstallationId: string;
  platformAccountId?: string;
  platformAccountLogin?: string;
  permissions?: IntegrationPermissions | null;
  scopes?: string[];
  repositoryAccess: string;
  repositories?: PlatformRepository[] | null;
  installedAt?: string;
}) {
  if (data.platform === PLATFORM.GITHUB) {
    const result = await upsertPlatformIntegrationForOwner(
      { type: 'org', id: data.organizationId },
      data
    );
    if (!result.ok) throw new Error('GitHub installation is unavailable');
    return;
  }
  await db
    .insert(platform_integrations)
    .values({
      owned_by_organization_id: data.organizationId,
      platform: data.platform,
      integration_type: data.integrationType,
      platform_installation_id: data.platformInstallationId,
      platform_account_id: data.platformAccountId || null,
      platform_account_login: data.platformAccountLogin || null,
      permissions: (data.permissions as IntegrationPermissions) ?? null,
      scopes: data.scopes || null,
      repository_access: data.repositoryAccess,
      integration_status: INTEGRATION_STATUS.ACTIVE,
      repositories: data.repositories || null,
      installed_at: data.installedAt || new Date().toISOString(),
    })
    .onConflictDoUpdate({
      target: [
        platform_integrations.owned_by_organization_id,
        platform_integrations.platform,
        platform_integrations.platform_installation_id,
      ],
      set: {
        ...reactivatedIntegrationSetSql(),
        platform_account_id: sql`EXCLUDED.platform_account_id`,
        platform_account_login: sql`EXCLUDED.platform_account_login`,
        permissions: sql`EXCLUDED.permissions`,
        scopes: sql`EXCLUDED.scopes`,
        repository_access: sql`EXCLUDED.repository_access`,
        repositories: sql`EXCLUDED.repositories`,
        auth_invalid_at: sql`CASE WHEN ${platform_integrations.github_disconnected_at} IS NULL THEN NULL ELSE ${platform_integrations.auth_invalid_at} END`,
        auth_invalid_reason: sql`CASE WHEN ${platform_integrations.github_disconnected_at} IS NULL THEN NULL ELSE ${platform_integrations.auth_invalid_reason} END`,
        updated_at: sql`now()`,
      },
    });
}

/**
 * Updates repository list for an integration by integration ID
 */
export async function updateRepositoriesForIntegration(
  integrationId: string,
  repositories: PlatformRepository[]
) {
  const [identity] = await db
    .select({
      platform: platform_integrations.platform,
      canonicalId: platform_integrations.github_installation_id,
      installationId: platform_integrations.platform_installation_id,
      appType: platform_integrations.github_app_type,
    })
    .from(platform_integrations)
    .where(eq(platform_integrations.id, integrationId))
    .limit(1);
  if (!identity) return;

  try {
    await db.transaction(async tx => {
      await tx.execute(sql`SET LOCAL lock_timeout = '5s'`);
      await tx.execute(sql`SET LOCAL statement_timeout = '30s'`);
      const now = new Date().toISOString();
      if (identity.platform === PLATFORM.GITHUB && identity.installationId) {
        const appType = identity.appType ?? 'standard';
        await tx.execute(
          sql`SELECT pg_advisory_xact_lock(hashtext(${`${appType}:${identity.installationId}`}))`
        );
        const [canonical] = await tx
          .select({
            id: github_app_installations.id,
            state: github_app_installations.lifecycle_state,
            suspendedAt: github_app_installations.suspended_at,
            deletedAt: github_app_installations.deleted_at,
            repositories: github_app_installations.repositories,
          })
          .from(github_app_installations)
          .where(
            and(
              eq(github_app_installations.github_app_type, appType),
              eq(github_app_installations.installation_id, identity.installationId)
            )
          )
          .for('update');
        if (!canonical) {
          if (identity.canonicalId) return;
          await tx
            .update(platform_integrations)
            .set({
              repositories,
              repositories_synced_at: now,
              auth_invalid_at: null,
              auth_invalid_reason: null,
              updated_at: now,
            })
            .where(
              and(
                eq(platform_integrations.id, integrationId),
                isNull(platform_integrations.github_installation_id),
                eq(platform_integrations.platform_installation_id, identity.installationId),
                eq(platform_integrations.integration_status, INTEGRATION_STATUS.ACTIVE),
                isNull(platform_integrations.github_disconnected_at),
                isNull(platform_integrations.suspended_at)
              )
            );
          return;
        }
        if (canonical.state !== 'active' || canonical.suspendedAt || canonical.deletedAt) {
          return;
        }
        const [integration] = await tx
          .select({
            canonicalId: platform_integrations.github_installation_id,
            installationId: platform_integrations.platform_installation_id,
            appType: platform_integrations.github_app_type,
            status: platform_integrations.integration_status,
            disconnectedAt: platform_integrations.github_disconnected_at,
            suspendedAt: platform_integrations.suspended_at,
          })
          .from(platform_integrations)
          .where(eq(platform_integrations.id, integrationId))
          .for('update');
        if (
          !integration ||
          integration.canonicalId !== canonical.id ||
          integration.installationId !== identity.installationId ||
          (integration.appType ?? 'standard') !== appType ||
          integration.status !== INTEGRATION_STATUS.ACTIVE ||
          integration.disconnectedAt ||
          integration.suspendedAt
        ) {
          return;
        }
        await tx
          .update(github_app_installations)
          .set({ repositories, repositories_synced_at: now, observed_at: now, updated_at: now })
          .where(eq(github_app_installations.id, canonical.id));
        const affected = await tx
          .update(platform_integrations)
          .set({
            repositories,
            repositories_synced_at: now,
            auth_invalid_at: null,
            auth_invalid_reason: null,
            updated_at: now,
          })
          .where(
            and(
              eq(platform_integrations.github_installation_id, canonical.id),
              eq(platform_integrations.integration_status, INTEGRATION_STATUS.ACTIVE),
              isNull(platform_integrations.github_disconnected_at),
              isNull(platform_integrations.suspended_at)
            )
          )
          .returning({ id: platform_integrations.id });
        await fenceInstallationWorkGrants(
          tx,
          affected.map(row => row.id),
          removedWorkGrantRepositories(canonical.repositories, repositories)
        );
        return;
      }

      const [previous] = await tx
        .select({
          repositories: platform_integrations.repositories,
          gitLabInstance: sql<
            string | null
          >`${platform_integrations.metadata} ->> 'gitlab_instance_url'`,
        })
        .from(platform_integrations)
        .where(eq(platform_integrations.id, integrationId))
        .for('update');
      await tx
        .update(platform_integrations)
        .set({
          repositories,
          repositories_synced_at: now,
          auth_invalid_at: null,
          auth_invalid_reason: null,
          updated_at: now,
        })
        .where(eq(platform_integrations.id, integrationId));
      if (
        previous &&
        (identity.platform === PLATFORM.GITLAB || identity.platform === PLATFORM.BITBUCKET)
      ) {
        let removed = removedWorkGrantRepositories(previous.repositories, repositories);
        if (identity.platform === PLATFORM.GITLAB) {
          try {
            removed = removed.map(id =>
              buildGitLabPlatformRepositoryId({
                instanceUrl: previous.gitLabInstance ?? undefined,
                projectId: Number(id),
              })
            );
          } catch (error) {
            if (!(error instanceof GitLabInstanceUrlError)) throw error;
            await fenceInstallationWorkGrants(tx, [integrationId]);
            return;
          }
        }
        await fenceInstallationWorkGrants(tx, [integrationId], removed);
      }
    });
  } catch (error) {
    const code = getPostgresErrorCode(error);
    if (code !== null && RETRYABLE_TRANSACTION_SQLSTATES.has(code)) {
      throw new Error('Repository refresh temporarily unavailable; retry', { cause: error });
    }
    throw error;
  }
}

export async function updateIntegrationAccountIdentity(
  integrationId: string,
  platformAccountId: string,
  platformAccountLogin: string
) {
  await db
    .update(platform_integrations)
    .set({
      platform_account_id: platformAccountId,
      platform_account_login: platformAccountLogin,
      updated_at: new Date().toISOString(),
    })
    .where(eq(platform_integrations.id, integrationId));
}

/**
 * Syncs freshly-fetched GitHub installation details (account identity,
 * permissions, scopes, repository access, and install date) onto a single
 * association row, scoped by its own id.
 *
 * Unlike `upsertPlatformIntegrationForOwner`, this never inspects sibling
 * rows for the same installation, so it is safe to call for an association
 * that shares its canonical installation with other owners
 * (`sharing_mode = 'web_cloud_agent'`); it only ever touches the one row
 * identified by `integrationId`.
 */
export async function syncIntegrationInstallationDetails(
  integrationId: string,
  data: {
    platformAccountId: string;
    platformAccountLogin: string;
    permissions?: IntegrationPermissions | null;
    scopes?: string[];
    repositoryAccess: string;
    installedAt?: string;
  }
) {
  await db
    .update(platform_integrations)
    .set({
      platform_account_id: data.platformAccountId,
      platform_account_login: data.platformAccountLogin,
      permissions: data.permissions ?? null,
      scopes: data.scopes ?? null,
      repository_access: data.repositoryAccess,
      ...(data.installedAt ? { installed_at: data.installedAt } : {}),
      updated_at: new Date().toISOString(),
    })
    .where(eq(platform_integrations.id, integrationId));
}

/**
 * Suspends a platform integration.
 *
 * GitHub rows are unique per `(platform, github_app_type, installation_id)`,
 * so an organization can hold both a standard and a lite row. Pass
 * `githubAppType` when the caller knows it so a suspend touches only the
 * matching app-type row. Pass `installationId` when the caller already
 * matched a specific installation so the suspend touches only that row.
 */
export async function suspendIntegration(
  organizationId: string,
  platform: string,
  suspendedBy: string,
  githubAppType?: GitHubAppType,
  installationId?: string
) {
  await suspendIntegrationForOwner(
    { type: 'org', id: organizationId },
    platform,
    suspendedBy,
    githubAppType,
    installationId
  );
}

/**
 * Deletes a platform integration.
 *
 * Pass `githubAppType` when the caller knows it so a delete removes only the
 * matching standard or lite row. Pass `installationId` when the caller
 * already matched a specific installation so the delete removes only that row.
 */
export async function deleteIntegration(
  organizationId: string,
  platform: string,
  githubAppType?: GitHubAppType,
  installationId?: string
) {
  await deleteIntegrationForOwner(
    { type: 'org', id: organizationId },
    platform,
    githubAppType,
    installationId
  );
}

/**
 * Deletes every association of one GitHub installation and app type.
 *
 * The cancellation and the delete run in one transaction, under the
 * installation advisory lock: the review foreign key is `ON DELETE SET NULL`,
 * not cascade, so a queued or running review left behind would survive the
 * delete with its dispatch reservation and never reach a terminal status. Every
 * selected association is cancelled, including a disconnected one, where the
 * cancellation matches nothing. The ledger settle waits for the commit — see
 * the `settleCancelledReviews` doc comment for why.
 */
export async function deleteGitHubInstallationRecords(
  installationId: string,
  githubAppType: GitHubAppType
) {
  const cancelledReviews = await db.transaction(async tx => {
    await lockGitHubInstallationIdentity(tx, githubAppType, installationId);
    const associations = await tx
      .select({
        id: platform_integrations.id,
        owned_by_user_id: platform_integrations.owned_by_user_id,
        owned_by_organization_id: platform_integrations.owned_by_organization_id,
      })
      .from(platform_integrations)
      .where(
        and(
          eq(platform_integrations.platform, PLATFORM.GITHUB),
          eq(platform_integrations.platform_installation_id, installationId),
          effectiveAppTypeCondition(githubAppType)
        )
      )
      .orderBy(platform_integrations.id)
      .for('update');
    const cancelled: CancelledReviewRow[] = [];
    for (const association of associations) {
      cancelled.push(
        ...(await cancelActiveCodeReviewsForIntegration(
          {
            owner: ownerFromIntegration(association),
            platform: PLATFORM.GITHUB,
            integrationId: association.id,
          },
          tx
        ))
      );
    }
    if (associations.length > 0) {
      const ids = associations.map(association => association.id);
      await fenceInstallationWorkGrants(tx, ids);
      await tx.delete(platform_integrations).where(inArray(platform_integrations.id, ids));
      await retireInstallationBotGrants(tx, ids);
    }
    return cancelled;
  });
  await settleCancelledReviews(cancelledReviews, 'user_cancelled');
}

/**
 * Gets all platform integrations for an organization (supports multiple)
 *
 * A GitHub workflow listing uses the shared organization workflow connection
 * definition, exactly as the status and operational lookups do, so the
 * installation an organization's connection surfaces report as connected is
 * the one whose repositories this listing returns. The listing is also ordered
 * by the same preference rule those lookups use, so an association that stores
 * the workflow role comes before a roleless one that resolves to the same
 * connection.
 *
 * The agent purpose keeps its stored-role scope: roleless associations are not
 * agent connections until a policy decision says they are.
 */
export async function getIntegrationsByOrganization(
  organizationId: string,
  platform: string,
  purpose: 'workflow' | 'agent' | 'management' | 'code_review' = 'workflow'
) {
  const isGithubWorkflow = platform === PLATFORM.GITHUB && purpose === 'workflow';
  const includesAgentOnly =
    platform === PLATFORM.GITHUB && (purpose === 'agent' || purpose === 'code_review');
  return await db
    .select()
    .from(platform_integrations)
    .where(
      and(
        eq(platform_integrations.owned_by_organization_id, organizationId),
        eq(platform_integrations.platform, platform),
        isGithubWorkflow
          ? organizationWorkflowGitHubConnectionSql()
          : includesAgentOnly
            ? or(
                eq(platform_integrations.github_connection_role, 'workflow'),
                eq(platform_integrations.github_connection_role, 'agent_only')
              )
            : undefined
      )
    )
    .orderBy(
      ...(isGithubWorkflow ? [desc(organizationWorkflowGitHubPreferenceSql())] : []),
      asc(platform_integrations.created_at),
      asc(platform_integrations.id)
    );
}

/**
 * Create a pending GitHub installation (awaiting admin approval)
 * Stores requester info for webhook matching
 * Supports both user and organization ownership
 */
export async function createPendingIntegration({
  organizationId,
  userId,
  requester,
  githubRequester,
  githubRequest,
  githubAppType,
}: {
  organizationId?: string;
  userId?: string;
  requester: KiloRequester;
  githubRequester?: GitHubRequester;
  githubRequest?: { id: string; accountId: string; accountLogin: string };
  githubAppType?: 'standard' | 'lite';
}) {
  // Ensure exactly one of organizationId or userId is provided
  if (!organizationId && !userId) {
    throw new Error('Either organizationId or userId must be provided');
  }
  if (organizationId && userId) {
    throw new Error('Cannot provide both organizationId and userId');
  }

  const metadata = {
    pending_approval: {
      requester,
      github_requester: githubRequester,
      github_request_id: githubRequest?.id,
      status: PENDING_APPROVAL_STATUS.AWAITING_INSTALLATION,
    },
  };

  const [result] = await db
    .insert(platform_integrations)
    .values({
      owned_by_organization_id: organizationId || null,
      owned_by_user_id: userId || null,
      platform: PLATFORM.GITHUB,
      integration_type: 'app',
      platform_installation_id: null,
      repository_access: null, // Will be set to GitHub's value when approved
      integration_status: INTEGRATION_STATUS.PENDING, // Use integration_status instead of repository_access
      github_app_type: githubAppType ?? 'standard',
      platform_account_id: githubRequest?.accountId ?? null,
      platform_account_login: githubRequest?.accountLogin ?? null,
      metadata,
      // Denormalized requester columns for fast indexed queries
      kilo_requester_user_id: requester.kilo_user_id,
      platform_requester_account_id: githubRequester?.id || null,
      installed_at: new Date().toISOString(),
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    })
    .onConflictDoNothing(
      organizationId
        ? {
            target: [
              platform_integrations.owned_by_organization_id,
              platform_integrations.platform,
              platform_integrations.github_app_type,
              platform_integrations.platform_account_id,
            ],
            where: sql`${platform_integrations.platform} = 'github' AND ${platform_integrations.owned_by_organization_id} IS NOT NULL AND ${platform_integrations.integration_status} = 'pending' AND ${platform_integrations.platform_installation_id} IS NULL AND ${platform_integrations.platform_account_id} IS NOT NULL`,
          }
        : {
            target: [
              platform_integrations.owned_by_user_id,
              platform_integrations.platform,
              platform_integrations.github_app_type,
              platform_integrations.platform_account_id,
            ],
            where: sql`${platform_integrations.platform} = 'github' AND ${platform_integrations.owned_by_user_id} IS NOT NULL AND ${platform_integrations.integration_status} = 'pending' AND ${platform_integrations.platform_installation_id} IS NULL AND ${platform_integrations.platform_account_id} IS NOT NULL`,
          }
    )
    .returning();

  return result;
}

/**
 * Find all pending installations (awaiting webhook)
 * Returns all pending installations - we'll determine which one matches based on other criteria
 */
export async function findPendingInstallations() {
  const results = await db
    .select()
    .from(platform_integrations)
    .where(
      and(
        eq(platform_integrations.platform, PLATFORM.GITHUB),
        eq(platform_integrations.integration_status, INTEGRATION_STATUS.PENDING),
        isNull(platform_integrations.platform_installation_id)
      )
    );

  // Filter to only return those with proper pending_approval metadata using Zod for safe parsing
  // Only return 'awaiting_installation' status (simplified flow - no more ambiguous)
  return results.filter(integration => {
    const parseResult = PendingInstallationMetadataWrapperSchema.safeParse(integration.metadata);
    return (
      parseResult.success &&
      parseResult.data.pending_approval.status === PENDING_APPROVAL_STATUS.AWAITING_INSTALLATION
    );
  });
}

/**
 * Find the pending installation a Kilo user most recently requested.
 *
 * Several pending rows can exist for one user (the pending-target unique
 * indexes are per owner, app type, and GitHub target account), so the lookup
 * orders explicitly: newest request first, ties broken by id. Without the
 * order Postgres may return any matching row, and a resumed view or a cancel
 * could address a different request than the one the user saw.
 */
export async function findPendingInstallationByKiloUserId(kiloUserId: string) {
  const [result] = await db
    .select()
    .from(platform_integrations)
    .where(
      and(
        eq(platform_integrations.platform, PLATFORM.GITHUB),
        eq(platform_integrations.kilo_requester_user_id, kiloUserId),
        eq(platform_integrations.integration_status, INTEGRATION_STATUS.PENDING),
        isNull(platform_integrations.platform_installation_id)
      )
    )
    .orderBy(desc(platform_integrations.created_at), desc(platform_integrations.id))
    .limit(1);

  return result || null;
}

/**
 * Builds the `github_authorized_*` provenance columns for a
 * `platform_integrations` row, or an empty object if either identity is
 * missing. Shared by every writer that records who authorized a GitHub
 * connection, so the shape can't drift between them.
 */
function buildGitHubAuthorizationProvenance(
  kiloUserId: string | undefined,
  githubUserId: string | undefined,
  authorizedAt: string = new Date().toISOString()
):
  | {
      github_authorized_by_user_id: string;
      github_authorized_user_id: string;
      github_authorized_at: string;
    }
  | Record<string, never> {
  if (!kiloUserId || !githubUserId) return {};
  return {
    github_authorized_by_user_id: kiloUserId,
    github_authorized_user_id: githubUserId,
    github_authorized_at: authorizedAt,
  };
}

export type AutoCompleteInstallationOutcome =
  | { ok: true }
  | {
      ok: false;
      reason:
        | 'not_pending'
        | 'requester_mismatch'
        | 'requester_not_authorized'
        | 'account_mismatch'
        | 'installation_claimed'
        | 'multiple_installations_disabled';
    };

/**
 * Auto-complete a pending installation.
 *
 * Completion is gated on the delivery's installing GitHub actor, not just on
 * the installation account: the pending row records the GitHub identity that
 * requested the connection (`platform_requester_account_id`), and only a
 * delivery by that identity as the installing actor (`sender.id`) may
 * activate it—never a distinct `requester.id` recorded on the installation.
 * A row whose recorded target account is set must also target the account
 * this installation belongs to. An organization request further needs its
 * Kilo requester to still manage the organization, and the organization to
 * have a free installation slot. Anything else leaves the row pending for the
 * verified connect flow, which proves installation administration through
 * OAuth.
 */
export async function autoCompleteInstallation(
  {
    integrationId,
    installationData,
    existingMetadata,
    authorizedRequesterAccountIds,
  }: {
    integrationId: string;
    installationData: {
      installation_id: string;
      account_id: string;
      account_login: string;
      repository_selection: string;
      permissions: Record<string, unknown>;
      events: string[];
      created_at: string;
    };
    existingMetadata: Record<string, unknown>;
    /** GitHub identities attributed to the installation delivery: only the
     *  installing actor (`sender.id`), never a distinct `requester.id`. */
    authorizedRequesterAccountIds: readonly string[];
  },
  /** Run the completion inside a caller-owned transaction (for example
   *  alongside the installation exclusivity check and canonical binding, so
   *  the whole decision is serialized under the installation lock). */
  transaction?: DrizzleTransaction
): Promise<AutoCompleteInstallationOutcome> {
  // Keep requester info for historical purposes, but clear pending_approval since it's complete
  // Use Zod to safely parse the existing metadata
  const parseResult = PendingInstallationMetadataWrapperSchema.safeParse(existingMetadata);
  const pendingApproval = parseResult.success ? parseResult.data.pending_approval : undefined;

  const completedMetadata = {
    completed_installation: {
      requester: pendingApproval?.requester,
      github_requester: pendingApproval?.github_requester,
      completed_at: new Date().toISOString(),
    },
  };

  // The webhook that completes a pending request carries no live OAuth
  // session. The recorded requester's identity was verified via OAuth when
  // the request was created (see createPendingIntegration), and the caller
  // only reaches this write when GitHub attributes the delivery to that same
  // identity. Record the recorded requester as the authorizing identity.
  const authorizationProvenance = buildGitHubAuthorizationProvenance(
    pendingApproval?.requester?.kilo_user_id,
    pendingApproval?.github_requester?.id
  );

  const execute = async (tx: DrizzleTransaction): Promise<AutoCompleteInstallationOutcome> => {
    const [pending] = await tx
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, integrationId))
      .limit(1);
    if (
      !pending ||
      pending.platform !== PLATFORM.GITHUB ||
      pending.integration_status !== INTEGRATION_STATUS.PENDING
    ) {
      return { ok: false, reason: 'not_pending' };
    }
    const appType = pending.github_app_type ?? 'standard';
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtext(${`${appType}:${installationData.installation_id}`}))`
    );
    const recordedRequesterAccountId = pending.platform_requester_account_id;
    if (
      !recordedRequesterAccountId ||
      !authorizedRequesterAccountIds.includes(recordedRequesterAccountId)
    ) {
      return { ok: false, reason: 'requester_mismatch' };
    }
    if (
      pending.platform_account_id &&
      pending.platform_account_id !== installationData.account_id
    ) {
      return { ok: false, reason: 'account_mismatch' };
    }
    const [peer] = await tx
      .select({ id: platform_integrations.id })
      .from(platform_integrations)
      .where(
        and(
          eq(platform_integrations.platform, PLATFORM.GITHUB),
          eq(platform_integrations.platform_installation_id, installationData.installation_id),
          ne(platform_integrations.id, integrationId),
          sql`COALESCE(${platform_integrations.github_app_type}, 'standard') = ${appType}`
        )
      )
      .limit(1);
    if (peer) return { ok: false, reason: 'installation_claimed' };
    const organizationId = pending.owned_by_organization_id;
    if (organizationId) {
      const requesterRows = pending.kilo_requester_user_id
        ? await loadEffectiveMembershipRows(pending.kilo_requester_user_id, organizationId, tx)
        : [];
      if (
        !requesterRows.some(row => ORGANIZATION_MANAGE_ROLES.some(allowed => allowed === row.role))
      ) {
        return { ok: false, reason: 'requester_not_authorized' };
      }
      if (!canOrganizationUseMultipleGitHubInstallations(organizationId)) {
        await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`org:${organizationId}`}))`);
        const ownerIntegrations = await tx
          .select({
            installationId: platform_integrations.platform_installation_id,
            appType: platform_integrations.github_app_type,
          })
          .from(platform_integrations)
          .where(
            and(
              eq(platform_integrations.owned_by_organization_id, organizationId),
              eq(platform_integrations.platform, PLATFORM.GITHUB),
              isNull(platform_integrations.github_disconnected_at)
            )
          );
        const candidate = { installationId: installationData.installation_id, appType };
        if (
          ownerIntegrations.some(integration =>
            occupiesAnotherGitHubInstallationSlot(integration, candidate)
          )
        ) {
          return { ok: false, reason: 'multiple_installations_disabled' };
        }
      }
    }
    // The early read is only a fast path: a writer that does not hold this
    // installation's advisory lock (an owner-scoped delete) can remove the
    // pending row between the read and this update. Gate the outcome on the
    // update itself so a vanished or already-resolved row is reported, not
    // acknowledged as completed.
    const [completedRow] = await tx
      .update(platform_integrations)
      .set({
        platform_installation_id: installationData.installation_id,
        github_connection_role: 'workflow',
        platform_account_id: installationData.account_id,
        platform_account_login: installationData.account_login,
        repository_access: installationData.repository_selection,
        integration_status: INTEGRATION_STATUS.ACTIVE,
        suspended_at: null,
        suspended_by: null,
        permissions: installationData.permissions as IntegrationPermissions,
        scopes: installationData.events,
        installed_at: new Date(installationData.created_at).toISOString(),
        metadata: completedMetadata,
        auth_invalid_at: null,
        auth_invalid_reason: null,
        ...authorizationProvenance,
        updated_at: new Date().toISOString(),
      })
      .where(
        and(
          eq(platform_integrations.id, integrationId),
          eq(platform_integrations.integration_status, INTEGRATION_STATUS.PENDING)
        )
      )
      .returning({ id: platform_integrations.id });
    if (!completedRow) return { ok: false, reason: 'not_pending' };
    return { ok: true };
  };
  return await (transaction ? execute(transaction) : db.transaction(execute));
}

/**
 * Owner-aware functions for dual user/organization support
 */

/**
 * Selection order for a personal owner's GitHub associations, shared by the
 * installation badge and operational lookups so both resolve the same row.
 * Reinstalling keeps the deleted installation's association for history, so a
 * healthy workflow association must outrank it. Unhealthy rows stay selectable
 * only as a fallback for status and recovery messaging.
 */
export function personalGitHubIntegrationOrder() {
  const healthy = sql`(${platformIntegrationHealthSql()}) IS TRUE`;
  const healthyWorkflow = sql`(${platform_integrations.github_connection_role} = 'workflow' AND ${healthy}) IS TRUE`;
  return [
    desc(healthyWorkflow),
    desc(healthy),
    desc(platform_integrations.updated_at),
    asc(platform_integrations.id),
  ];
}

/**
 * Gets platform integration for an owner (user or organization).
 * Optionally filters by integration status (e.g. 'active').
 * Organization GitHub lookups ignore the status argument and return the
 * healthy primary workflow integration.
 */
export async function getIntegrationForOwner(
  owner: Owner,
  platform: string,
  status?: IntegrationStatus,
  connection: DrizzleConnection = db
) {
  if (owner.type === 'org' && platform === PLATFORM.GITHUB) {
    return getPrimaryGitHubIntegrationForOrganization(owner.id, connection);
  }
  const ownershipCondition = ownerCondition(owner);

  const conditions = [ownershipCondition, eq(platform_integrations.platform, platform)];
  if (platform === PLATFORM.GITHUB)
    conditions.push(eq(platform_integrations.github_connection_role, 'workflow'));
  if (status) {
    conditions.push(eq(platform_integrations.integration_status, status));
  }

  const [integration] = await connection
    .select()
    .from(platform_integrations)
    .where(and(...conditions))
    .orderBy(...(platform === PLATFORM.GITHUB ? personalGitHubIntegrationOrder() : []))
    .limit(1);

  return integration || null;
}

/**
 * Connection-status shape consumed by the reviewer status surfaces. `connected`
 * already implies health: an unhealthy row resolves to `integration: null`.
 */
export type GitHubConnectionStatus = {
  connected: boolean;
  integration: {
    accountLogin: string | null;
    repositorySelection: string | null;
    installedAt: string | null;
  } | null;
};

/**
 * One connection rule for the GitHub reviewer surfaces: the owner's workflow
 * installation (org owners resolve to their healthy primary row) counts as
 * connected only when the integration is healthy, matching what the
 * repository picker, Security Agent, and every operational caller require.
 *
 * The predicates and ordering match `getPrimaryGitHubIntegrationForOrganization`
 * for organization owners and `getIntegrationForOwner` for personal owners, so
 * the connection-status surface and the operational callers select the same
 * row: a personal owner's associations are ordered by
 * `personalGitHubIntegrationOrder` — healthy workflow rows first, then the
 * most recently updated row, then a deterministic ascending `id` tie-break —
 * never an unordered `limit(1)`. Only the health and status scalar columns are
 * projected. A user can hold more than one workflow row (a locally
 * disconnected row is retained on disconnect, and reconnecting a different
 * installation inserts another).
 */
export async function getGitHubConnectionStatusForOwner(
  owner: Owner
): Promise<GitHubConnectionStatus> {
  const isOrganization = owner.type === 'org';
  const [integration] = await db
    .select({
      integration_status: platform_integrations.integration_status,
      suspended_at: platform_integrations.suspended_at,
      auth_invalid_at: platform_integrations.auth_invalid_at,
      github_disconnected_at: platform_integrations.github_disconnected_at,
      platform_account_login: platform_integrations.platform_account_login,
      repository_access: platform_integrations.repository_access,
      installed_at: platform_integrations.installed_at,
    })
    .from(platform_integrations)
    .where(
      isOrganization
        ? primaryOrgGitHubConditions(owner.id)
        : and(
            ownerCondition(owner),
            eq(platform_integrations.platform, PLATFORM.GITHUB),
            eq(platform_integrations.github_connection_role, 'workflow')
          )
    )
    .orderBy(...(isOrganization ? primaryOrgGitHubOrder() : personalGitHubIntegrationOrder()))
    .limit(1);

  if (!isPlatformIntegrationHealthy(integration)) {
    return { connected: false, integration: null };
  }

  return {
    connected: true,
    integration: {
      accountLogin: integration.platform_account_login,
      repositorySelection: integration.repository_access,
      installedAt: integration.installed_at,
    },
  };
}

/**
 * Gets all platform integrations for an owner (user or organization)
 */
export async function getAllIntegrationsForOwner(owner: Owner) {
  const ownershipCondition = ownerCondition(owner);

  const integrations = await db.select().from(platform_integrations).where(ownershipCondition);

  return integrations;
}

/**
 * Reads the narrow status projection for a GitLab integration. Health,
 * account, and instance URL are selected; secrets, configured webhooks,
 * repositories, permissions, and scopes are never transferred.
 *
 * Ordered identically to `getIntegrationForOrganization` for organization
 * owners, and deterministically by health, `updated_at` desc, then `id` asc
 * for personal owners.
 */
export async function getGitLabConnectionStatusRowForOwner(owner: Owner) {
  const [row] = await db
    .select({
      id: platform_integrations.id,
      integration_status: platform_integrations.integration_status,
      suspended_at: platform_integrations.suspended_at,
      auth_invalid_at: platform_integrations.auth_invalid_at,
      github_disconnected_at: platform_integrations.github_disconnected_at,
      platform_account_login: platform_integrations.platform_account_login,
      repository_access: platform_integrations.repository_access,
      installed_at: platform_integrations.installed_at,
      gitlab_instance_url: sql<unknown>`${platform_integrations.metadata} -> 'gitlab_instance_url'`,
    })
    .from(platform_integrations)
    .where(and(ownerCondition(owner), eq(platform_integrations.platform, PLATFORM.GITLAB)))
    .orderBy(
      desc(platformIntegrationHealthSql()),
      desc(platform_integrations.updated_at),
      asc(platform_integrations.id)
    )
    .limit(1);

  return row ?? null;
}

/**
 * Gets the columns needed to authorize a GitLab project for an owner.
 *
 * The platform and health predicates stay in SQL so the query matches the
 * `(owned_by_user_id, platform)` / `(owned_by_organization_id, platform)`
 * composite indexes and never returns unhealthy rows. Projecting only the
 * health state and metadata avoids detoasting unused JSONB and array columns.
 */
export async function getGitLabAuthorizationRowsForOwner(owner: Owner) {
  return db
    .select({
      id: platform_integrations.id,
      platform: platform_integrations.platform,
      integration_status: platform_integrations.integration_status,
      suspended_at: platform_integrations.suspended_at,
      auth_invalid_at: platform_integrations.auth_invalid_at,
      github_disconnected_at: platform_integrations.github_disconnected_at,
      metadata: platform_integrations.metadata,
    })
    .from(platform_integrations)
    .where(
      and(
        ownerCondition(owner),
        eq(platform_integrations.platform, PLATFORM.GITLAB),
        platformIntegrationHealthSql()
      )
    );
}

/**
 * Gets only the scalar columns needed to derive setup statuses for an owner,
 * avoiding TOAST reads and JSONB deserialization of unused integration blobs.
 *
 * Roleless organization GitHub associations are resolved by the shared
 * organization workflow predicate in SQL, so shadowed or otherwise ineligible
 * legacy rows never surface as connections. Stored-role rows are always kept:
 * the shared setup-status endpoint reports every existing connection, while
 * workflow availability is derived separately. `organizationWorkflowGitHubPreferenceSql`
 * orders a stored workflow association ahead of an older roleless one, matching
 * every other organization GitHub lookup.
 */
export async function getIntegrationSetupStatusRowsForOwner(owner: Owner) {
  const ownershipCondition = ownerCondition(owner);

  return db
    .select({
      platform: platform_integrations.platform,
      integration_type: platform_integrations.integration_type,
      integration_status: platform_integrations.integration_status,
      platform_account_login: platform_integrations.platform_account_login,
      suspended_at: platform_integrations.suspended_at,
      auth_invalid_at: platform_integrations.auth_invalid_at,
      github_disconnected_at: platform_integrations.github_disconnected_at,
      github_connection_role: platform_integrations.github_connection_role,
      platform_installation_id: platform_integrations.platform_installation_id,
    })
    .from(platform_integrations)
    .where(
      and(
        ownershipCondition,
        or(
          ne(platform_integrations.platform, PLATFORM.GITHUB),
          isNotNull(platform_integrations.github_connection_role),
          organizationWorkflowGitHubConnectionSql()
        )
      )
    )
    .orderBy(
      desc(organizationWorkflowGitHubPreferenceSql()),
      asc(platform_integrations.created_at),
      asc(platform_integrations.id)
    );
}

/**
 * Deletes a platform integration for an owner (user or organization).
 *
 * Pass `githubAppType` when the caller knows it so a delete removes only the
 * matching standard or lite row. Pass `installationId` when the caller
 * already matched a specific installation so the delete removes only that row.
 */
export async function deleteIntegrationForOwner(
  owner: Owner,
  platform: string,
  githubAppType?: GitHubAppType,
  installationId?: string
) {
  const conditions = ownerIntegrationScope(owner, platform, githubAppType, installationId);

  await db.transaction(async tx => {
    const matches = await tx
      .select({ id: platform_integrations.id })
      .from(platform_integrations)
      .where(and(...conditions))
      .orderBy(platform_integrations.id)
      .for('update');
    const ids = matches.map(row => row.id);
    if (!ids.length) return;
    if (
      platform === PLATFORM.GITHUB ||
      platform === PLATFORM.GITLAB ||
      platform === PLATFORM.BITBUCKET
    ) {
      await fenceInstallationWorkGrants(tx, ids);
    }
    await tx.delete(platform_integrations).where(inArray(platform_integrations.id, ids));
    await retireInstallationBotGrants(tx, ids);
  });
}

/**
 * Suspends a platform integration for an owner (user or organization).
 *
 * Pass `githubAppType` when the caller knows it so a suspend touches only the
 * matching standard or lite row. Pass `installationId` when the caller
 * already matched a specific installation so the suspend touches only that row.
 */
export async function suspendIntegrationForOwner(
  owner: Owner,
  platform: string,
  suspendedBy: string,
  githubAppType?: GitHubAppType,
  installationId?: string
) {
  const conditions = ownerIntegrationScope(owner, platform, githubAppType, installationId);

  await db.transaction(async tx => {
    const suspended = await tx
      .update(platform_integrations)
      .set({
        integration_status: INTEGRATION_STATUS.SUSPENDED,
        suspended_at: new Date().toISOString(),
        suspended_by: suspendedBy,
        updated_at: new Date().toISOString(),
      })
      .where(and(...conditions))
      .returning({ id: platform_integrations.id });
    const ids = suspended.map(({ id }) => id);
    if (
      platform === PLATFORM.GITHUB ||
      platform === PLATFORM.GITLAB ||
      platform === PLATFORM.BITBUCKET
    ) {
      await fenceInstallationWorkGrants(tx, ids);
    }
    await retireInstallationBotGrants(tx, ids);
  });
}

/**
 * The status and suspension columns a writer stores on an existing association
 * when it records a fresh authorization for it.
 *
 * An association is either active with no suspension recorded, or it is
 * suspended; `isPlatformIntegrationSuspended` reads the status or `suspended_at`
 * and the health predicates require both to agree. This expression writes the
 * three columns as one state, so a row always answers the same question the same
 * way.
 *
 * A writer that records a fresh authorization records the association as active
 * with no suspension: `integration_status`, `suspended_at` and `suspended_by`
 * move together, so a row that answers active never carries a suspension record.
 * Slack, Linear and GitLab already record the same state on re-authorization,
 * and one writer operation keeps every platform's answer identical.
 *
 * A locally disconnected association keeps its status and its suspension: that
 * record is what marks the disconnect, and the connect path clears
 * `github_disconnected_at` in the same write as it reactivates the association.
 * For GitHub, the provider's own lifecycle is not carried here: it is recorded
 * on the canonical installation row by `observeGitHubInstallationLifecycle`,
 * runtime authorization reads it there as well, and
 * `connectVerifiedGitHubInstallation` refuses to write while that installation is
 * suspended.
 */
export function reactivatedIntegrationSetSql() {
  const reactivated = sql`${platform_integrations.github_disconnected_at} IS NULL`;
  return {
    integration_status: sql`CASE WHEN ${reactivated} THEN ${INTEGRATION_STATUS.ACTIVE} ELSE ${platform_integrations.integration_status} END`,
    suspended_at: sql`CASE WHEN ${reactivated} THEN NULL ELSE ${platform_integrations.suspended_at} END`,
    suspended_by: sql`CASE WHEN ${reactivated} THEN NULL ELSE ${platform_integrations.suspended_by} END`,
  };
}

export type UpsertPlatformIntegrationResult =
  | { ok: true }
  | {
      ok: false;
      reason: 'claimed_by_other_owner' | 'multiple_installations_disabled';
    };

/**
 * Owner-aware upsert for platform integrations.
 * Supports both user and organization ownership.
 *
 * This is the legacy exclusive GitHub writer. It serializes by App identity
 * and refuses cross-owner claims; only connectVerifiedGitHubInstallation can
 * admit a shared association.
 */
export async function upsertPlatformIntegrationForOwner(
  owner: Owner,
  data: {
    platform: string;
    integrationType: string;
    platformInstallationId: string;
    platformAccountId?: string;
    platformAccountLogin?: string;
    permissions?: IntegrationPermissions | null;
    scopes?: string[];
    repositoryAccess: string;
    repositories?: PlatformRepository[] | null;
    installedAt?: string;
    githubAppType?: GitHubAppType;
    /** Kilo user id that authorized this connection, when known. Callers
     *  with a verified GitHub OAuth identity should always pass this and
     *  `githubUserId` so authorization provenance stays consistent with
     *  `connectVerifiedGitHubInstallation`. */
    kiloUserId?: string;
    /** Verified GitHub user id that authorized this connection, when known. */
    githubUserId?: string;
  },
  /** Run the write inside a caller-owned transaction. The caller can then
   *  make the write, the exclusivity guard, and the canonical bind one atomic
   *  unit instead of leaving a committed unbound association behind. */
  transaction?: DrizzleTransaction
): Promise<UpsertPlatformIntegrationResult> {
  const appType = data.githubAppType ?? 'standard';
  const now = new Date().toISOString();
  const authorizationProvenance = buildGitHubAuthorizationProvenance(
    data.kiloUserId,
    data.githubUserId,
    now
  );

  // Build values object used for both insert paths.
  const values = {
    owned_by_user_id: owner.type === 'user' ? owner.id : null,
    owned_by_organization_id: owner.type === 'org' ? owner.id : null,
    platform: data.platform,
    integration_type: data.integrationType,
    platform_installation_id: data.platformInstallationId,
    platform_account_id: data.platformAccountId || null,
    platform_account_login: data.platformAccountLogin || null,
    permissions: (data.permissions as IntegrationPermissions) ?? null,
    scopes: data.scopes || null,
    repository_access: data.repositoryAccess,
    integration_status: INTEGRATION_STATUS.ACTIVE,
    repositories: data.repositories || null,
    // A stored list is the snapshot the caller read from the provider for this
    // request, so it carries its sync time; a row without one stays unsynced
    // and the next repository read fetches a fresh list.
    repositories_synced_at: data.repositories?.length ? now : null,
    installed_at: data.installedAt || new Date().toISOString(),
    github_app_type: appType,
    ...authorizationProvenance,
  };

  // Preserve exclusive behavior for old callback/refresh paths after the
  // database-level global uniqueness constraint is removed.
  if (data.platform === PLATFORM.GITHUB) {
    const execute = async (tx: DrizzleTransaction): Promise<UpsertPlatformIntegrationResult> => {
      await tx.execute(
        sql`SELECT pg_advisory_xact_lock(hashtext(${`${appType}:${data.platformInstallationId}`}))`
      );
      const requiresOwnerCardinalityLock =
        owner.type === 'org' && !canOrganizationUseMultipleGitHubInstallations(owner.id);
      if (requiresOwnerCardinalityLock) {
        await tx.execute(
          sql`SELECT pg_advisory_xact_lock(hashtext(${`${owner.type}:${owner.id}`}))`
        );
      }
      const peers = await tx
        .select()
        .from(platform_integrations)
        .where(
          and(
            eq(platform_integrations.platform, PLATFORM.GITHUB),
            eq(platform_integrations.platform_installation_id, data.platformInstallationId),
            effectiveAppTypeCondition(appType)
          )
        )
        .for('update');
      const existing = peers.find(peer =>
        owner.type === 'org'
          ? peer.owned_by_organization_id === owner.id
          : peer.owned_by_user_id === owner.id
      );
      if (
        (!existing && peers.length > 0) ||
        (existing &&
          existing.github_connection_role !== 'workflow' &&
          existing.integration_status !== 'pending')
      )
        return { ok: false, reason: 'claimed_by_other_owner' };
      const sameOwner =
        existing &&
        ((owner.type === 'user' &&
          existing.owned_by_user_id === owner.id &&
          existing.owned_by_organization_id === null) ||
          (owner.type === 'org' &&
            existing.owned_by_organization_id === owner.id &&
            existing.owned_by_user_id === null));
      if (existing && !sameOwner) return { ok: false, reason: 'claimed_by_other_owner' };

      if (requiresOwnerCardinalityLock) {
        const ownerIntegrations = await tx
          .select({
            installationId: platform_integrations.platform_installation_id,
            appType: platform_integrations.github_app_type,
          })
          .from(platform_integrations)
          .where(
            and(
              eq(platform_integrations.owned_by_organization_id, owner.id),
              eq(platform_integrations.platform, PLATFORM.GITHUB),
              // A locally disconnected connection has relinquished its slot;
              // it must not block attaching a different installation.
              isNull(platform_integrations.github_disconnected_at)
            )
          );
        if (
          ownerIntegrations.some(integration =>
            occupiesAnotherGitHubInstallationSlot(integration, {
              installationId: data.platformInstallationId,
              appType,
            })
          )
        ) {
          return { ok: false, reason: 'multiple_installations_disabled' };
        }
      }

      if (!existing) {
        await tx
          .insert(platform_integrations)
          .values({ ...values, github_connection_role: 'workflow' });
        return { ok: true };
      }
      await tx
        .update(platform_integrations)
        .set({
          ...reactivatedIntegrationSetSql(),
          platform_account_id: values.platform_account_id,
          github_connection_role: existing.github_connection_role ?? 'workflow',
          platform_account_login: values.platform_account_login,
          permissions: values.permissions,
          scopes: values.scopes,
          repository_access: values.repository_access,
          repositories: values.repositories,
          repositories_synced_at: values.repositories_synced_at,
          github_app_type: appType,
          auth_invalid_at: sql`CASE WHEN ${platform_integrations.github_disconnected_at} IS NULL THEN NULL ELSE ${platform_integrations.auth_invalid_at} END`,
          auth_invalid_reason: sql`CASE WHEN ${platform_integrations.github_disconnected_at} IS NULL THEN NULL ELSE ${platform_integrations.auth_invalid_reason} END`,
          ...authorizationProvenance,
          updated_at: new Date().toISOString(),
        })
        .where(eq(platform_integrations.id, existing.id));
      return { ok: true };
    };
    return transaction ? execute(transaction) : db.transaction(execute);
  }

  // Non-GitHub platforms use the existing per-owner pattern. The client is the
  // caller's transaction when it supplied one, so its read, write and any
  // work it does beside them commit or roll back together; otherwise each
  // statement runs on the shared handle as before.
  const client: typeof db | DrizzleTransaction = transaction ?? db;
  const ownershipCondition = ownerCondition(owner);

  const [existing] = await client
    .select()
    .from(platform_integrations)
    .where(
      and(
        ownershipCondition,
        eq(platform_integrations.platform, data.platform),
        eq(platform_integrations.platform_installation_id, data.platformInstallationId)
      )
    )
    .limit(1);

  if (existing) {
    await client
      .update(platform_integrations)
      .set({
        ...reactivatedIntegrationSetSql(),
        platform_account_id: values.platform_account_id,
        platform_account_login: values.platform_account_login,
        permissions: values.permissions,
        scopes: values.scopes,
        repository_access: values.repository_access,
        repositories: values.repositories,
        repositories_synced_at: values.repositories_synced_at,
        github_app_type: appType,
        auth_invalid_at: sql`CASE WHEN ${platform_integrations.github_disconnected_at} IS NULL THEN NULL ELSE ${platform_integrations.auth_invalid_at} END`,
        auth_invalid_reason: sql`CASE WHEN ${platform_integrations.github_disconnected_at} IS NULL THEN NULL ELSE ${platform_integrations.auth_invalid_reason} END`,
        updated_at: new Date().toISOString(),
      })
      .where(eq(platform_integrations.id, existing.id));
  } else {
    await client.insert(platform_integrations).values(values);
  }

  return { ok: true };
}

/**
 * The fields a GitLab webhook delivery needs: what the code-review handler
 * reads, the health fields the route gates on, and the secret itself for the
 * constant-time comparison at the authentication boundary.
 */
export type GitLabWebhookIntegration = {
  id: string;
  owned_by_organization_id: string | null;
  owned_by_user_id: string | null;
  kilo_requester_user_id: string | null;
  integration_status: string | null;
  suspended_at: string | null;
  webhook_secret: string;
};

/**
 * Whether an integration has exactly one live owner: an existing,
 * non-soft-deleted organization, or an existing, unblocked personal user.
 * Missing rows and malformed owner columns are ineligible.
 */
export async function isPlatformIntegrationOwnerActive(integration: {
  owned_by_organization_id: string | null;
  owned_by_user_id: string | null;
}): Promise<boolean> {
  const organizationId = integration.owned_by_organization_id;
  const userId = integration.owned_by_user_id;
  if ((organizationId !== null) === (userId !== null)) return false;

  if (organizationId !== null) {
    const [organization] = await db
      .select({ deleted_at: organizations.deleted_at })
      .from(organizations)
      .where(eq(organizations.id, organizationId))
      .limit(1);
    return organization != null && organization.deleted_at === null;
  }

  if (userId !== null) {
    const [user] = await db
      .select({
        blocked_at: kilocode_users.blocked_at,
        blocked_reason: kilocode_users.blocked_reason,
      })
      .from(kilocode_users)
      .where(eq(kilocode_users.id, userId))
      .limit(1);
    return user != null && !isBlockedAccount(user);
  }

  return false;
}

/**
 * Resolve the GitLab integration that owns a webhook secret.
 *
 * The delivery carries only the shared hook secret, so the match happens in the
 * database against the `metadata` key on the existing platform index, and the
 * query projects only the columns the route needs and returns at most one row.
 * The lookup is independent of integration status; the caller applies its
 * health gate to the row it receives.
 */
export async function findGitLabIntegrationByWebhookToken(
  webhookToken: string
): Promise<GitLabWebhookIntegration | null> {
  const [integration] = await db
    .select({
      id: platform_integrations.id,
      owned_by_organization_id: platform_integrations.owned_by_organization_id,
      owned_by_user_id: platform_integrations.owned_by_user_id,
      kilo_requester_user_id: platform_integrations.kilo_requester_user_id,
      integration_status: platform_integrations.integration_status,
      suspended_at: platform_integrations.suspended_at,
      webhook_secret: sql<string>`${platform_integrations.metadata}->>'webhook_secret'`,
    })
    .from(platform_integrations)
    .where(
      and(
        eq(platform_integrations.platform, PLATFORM.GITLAB),
        sql`${platform_integrations.metadata}->>'webhook_secret' = ${webhookToken}`
      )
    )
    .orderBy(platform_integrations.id)
    .limit(1);

  return integration ?? null;
}

/**
 * Atomically merges `metadataUpdates` into a platform integration's `metadata`
 * JSONB column, scoped to `owner` + `platform` + `integrationId`.
 *
 * `integrationId` is required: the unique index on `platform_integrations` is
 * `(owner, platform, platform_installation_id)`, not `(owner, platform)`, so
 * an owner can hold more than one row for a given platform (GitHub's
 * standard/lite app split, the multiple-installations pilot, or simply a
 * reconnect that left a second row behind). Without `integrationId` this
 * would run as an owner+platform-wide UPDATE and silently touch every
 * matching row instead of the one the caller intended.
 *
 * Uses Postgres's `||` merge operator in a single UPDATE instead of a
 * read-modify-write, so a concurrent writer touching a different key (e.g.
 * `model_slug` vs `pr_review_mode`) cannot be clobbered by a lost update.
 * `nullif(metadata, 'null'::jsonb)` normalizes a stored JSON literal `null` to
 * SQL NULL so `coalesce` can fall back to `{}` in either case.
 */
export async function updateIntegrationMetadataForOwner(
  owner: Owner,
  platform: string,
  metadataUpdates: Record<string, unknown>,
  integrationId: string
): Promise<void> {
  const ownershipCondition = ownerCondition(owner);

  const updated = await db
    .update(platform_integrations)
    .set({
      metadata: sql`coalesce(nullif(${platform_integrations.metadata}, 'null'::jsonb), '{}'::jsonb) || ${JSON.stringify(metadataUpdates)}::jsonb`,
      updated_at: new Date().toISOString(),
    })
    .where(
      and(
        ownershipCondition,
        eq(platform_integrations.platform, platform),
        eq(platform_integrations.id, integrationId)
      )
    )
    .returning({ id: platform_integrations.id });

  if (updated.length === 0) {
    throw new Error(`No ${platform} integration found for owner`);
  }
}
