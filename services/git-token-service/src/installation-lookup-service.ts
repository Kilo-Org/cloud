import * as z from 'zod';
import { getWorkerDb, type WorkerDb } from '@kilocode/db/client';
import {
  githubSharedAllowlistAdmissionSql,
  organizationInGitHubReviewFamilySql,
  organizationWorkflowGitHubConnectionSql,
  organizationWorkflowGitHubPreferenceSql,
  parseSharedGitHubInstallationOrganizationIds,
} from '@kilocode/db';
import {
  platform_integrations,
  organization_memberships,
  kilocode_users,
  organizations,
  github_app_installations,
} from '@kilocode/db/schema';
import { eq, and, desc, exists, inArray, isNull, isNotNull, notExists, or, sql } from 'drizzle-orm';
import { availableAccountCondition } from './account-availability';

export type FindInstallationParams = {
  githubRepo: string;
  userId: string;
  orgId?: string;
  expectedIntegrationId?: string;
  accessPurpose?: 'workflow' | 'agent';
};

export type FindInstallationForRepositoryIdParams = {
  repositoryId: number;
  userId: string;
  orgId?: string;
  expectedIntegrationId: string;
};

const InstallationLookupResultSchema = z.object({
  platform_installation_id: z.string(),
  platform_account_login: z.string().nullable(),
  github_app_type: z.enum(['standard', 'lite']).nullable().optional(),
  owned_by_organization_id: z.string().nullable(),
});

const InstallationRefreshCandidateSchema = InstallationLookupResultSchema.extend({
  id: z.string(),
});

const ManagedInstallationLookupResultSchema = InstallationLookupResultSchema.extend({
  id: z.string().uuid().optional(),
  owned_by_organization_id: z.string().nullable(),
  repository_access: z.string().nullable(),
  repositories: z
    .array(
      z.object({
        full_name: z.string(),
      })
    )
    .nullable(),
  permissions: z.record(z.string(), z.unknown()).nullable(),
});

const ExactManagedInstallationLookupResultSchema = ManagedInstallationLookupResultSchema.extend({
  id: z.string().uuid(),
  integration_status: z.string(),
  owned_by_user_id: z.string().nullable(),
});

const MAX_INSTALLATION_LOGIN_REFRESH_CANDIDATES = 10;

export type InstallationLookupSuccess = {
  success: true;
  installationId: string;
  accountLogin: string;
  githubAppType: 'standard' | 'lite';
};

export type InstallationLookupFailure = {
  success: false;
  reason:
    | 'database_not_configured'
    | 'invalid_repo_format'
    | 'no_installation_found'
    | 'ambiguous_installation'
    | 'invalid_org_id'
    | 'integration_mismatch';
};

export type InstallationLookupResult = InstallationLookupSuccess | InstallationLookupFailure;

export type InstallationRefreshCandidate = {
  integrationId: string;
  installationId: string;
  accountLogin: string | null;
  githubAppType: 'standard' | 'lite';
};

export type InstallationRefreshCandidatesResult =
  | { success: true; candidates: InstallationRefreshCandidate[] }
  | InstallationLookupFailure;

export type ManagedInstallationLookupSuccess = InstallationLookupSuccess & {
  integrationId?: string;
  repoName: string;
  permissions: Record<string, unknown> | null;
  /** The Kilo organization that owns the selected integration; null for a personal one. */
  ownedByOrganizationId: string | null;
};

export type ManagedInstallationLookupResult =
  | ManagedInstallationLookupSuccess
  | InstallationLookupFailure
  | { success: false; reason: 'repository_not_installed' };

export type HostedWorkspaceInstallation = InstallationLookupSuccess & {
  selectedRepositories: ReadonlySet<string> | null;
};

export class GitHubInstallationAccessDeniedError extends Error {
  constructor() {
    super('GitHub installation is not available through one active association');
    this.name = 'GitHubInstallationAccessDeniedError';
  }
}

function buildAuthorizedInstallationsQuery(
  db: WorkerDb,
  params: FindInstallationParams,
  repoOwner: string | undefined,
  authorizationMode: 'generic' | 'managed',
  sharedInstallationOrganizationIds: readonly string[] = []
) {
  const accountLoginFilter =
    repoOwner === undefined
      ? undefined
      : sql`lower(COALESCE(${github_app_installations.account_login}, ${platform_integrations.platform_account_login})) = lower(${repoOwner})`;
  const requestedOrganizationMembership =
    params.orgId === undefined
      ? undefined
      : exists(
          db
            .select({ id: organization_memberships.id })
            .from(organization_memberships)
            .where(
              and(
                eq(organization_memberships.organization_id, sql`${params.orgId}::uuid`),
                eq(organization_memberships.kilo_user_id, params.userId)
              )
            )
        );
  const requireExactOwner =
    params.expectedIntegrationId !== undefined ||
    (authorizationMode === 'managed' && params.orgId !== undefined);
  const exactIntegrationOwner = !requireExactOwner
    ? undefined
    : params.orgId === undefined
      ? and(
          eq(platform_integrations.owned_by_user_id, params.userId),
          isNull(platform_integrations.owned_by_organization_id)
        )
      : and(
          isNotNull(platform_integrations.owned_by_organization_id),
          eq(platform_integrations.owned_by_organization_id, sql`${params.orgId}::uuid`),
          isNull(platform_integrations.owned_by_user_id),
          isNotNull(organization_memberships.id)
        );
  const legacyAuthorizedOwner = !requireExactOwner
    ? or(
        and(
          isNotNull(platform_integrations.owned_by_organization_id),
          eq(platform_integrations.owned_by_organization_id, sql`${params.orgId ?? null}::uuid`),
          isNotNull(organization_memberships.id)
        ),
        and(
          isNotNull(platform_integrations.owned_by_user_id),
          eq(platform_integrations.owned_by_user_id, params.userId)
        )
      )
    : undefined;

  const agentOnlySharingAdmitted =
    authorizationMode === 'managed' &&
    params.accessPurpose === 'agent' &&
    params.expectedIntegrationId !== undefined
      ? and(
          eq(platform_integrations.github_connection_role, 'agent_only'),
          or(
            isNotNull(platform_integrations.owned_by_user_id),
            githubSharedAllowlistAdmissionSql(),
            sharedInstallationOrganizationIds.length > 0
              ? inArray(platform_integrations.owned_by_organization_id, [
                  ...sharedInstallationOrganizationIds,
                ])
              : undefined,
            sql`EXISTS (
              SELECT 1
              FROM platform_integrations shared_workflow_holder
              WHERE shared_workflow_holder.github_installation_id = ${platform_integrations.github_installation_id}
                AND shared_workflow_holder.platform = 'github'
                AND shared_workflow_holder.github_connection_role = 'workflow'
                AND shared_workflow_holder.owned_by_organization_id IS NOT NULL
                AND shared_workflow_holder.integration_status = 'active'
                AND shared_workflow_holder.suspended_at IS NULL
                AND shared_workflow_holder.auth_invalid_at IS NULL
                AND shared_workflow_holder.github_disconnected_at IS NULL
                AND ${organizationInGitHubReviewFamilySql(
                  sql`shared_workflow_holder.owned_by_organization_id`,
                  sql`${platform_integrations.owned_by_organization_id}`
                )}
            )`
          )
        )
      : undefined;

  return db
    .select({
      id: platform_integrations.id,
      platform_installation_id: sql<string>`COALESCE(${github_app_installations.installation_id}, ${platform_integrations.platform_installation_id})`,
      platform_account_login: sql<
        string | null
      >`COALESCE(${github_app_installations.account_login}, ${platform_integrations.platform_account_login})`,
      github_app_type: sql<
        'standard' | 'lite' | null
      >`COALESCE(${github_app_installations.github_app_type}, ${platform_integrations.github_app_type})`,
      integration_status: platform_integrations.integration_status,
      owned_by_organization_id: platform_integrations.owned_by_organization_id,
      owned_by_user_id: platform_integrations.owned_by_user_id,
      repository_access: sql<
        string | null
      >`COALESCE(${github_app_installations.repository_access}, ${platform_integrations.repository_access})`,
      repositories: sql`COALESCE(${github_app_installations.repositories}, ${platform_integrations.repositories})`,
      permissions: sql`COALESCE(${github_app_installations.permissions}, ${platform_integrations.permissions})`,
    })
    .from(platform_integrations)
    .leftJoin(
      github_app_installations,
      eq(platform_integrations.github_installation_id, github_app_installations.id)
    )
    .leftJoin(
      organization_memberships,
      and(
        eq(
          platform_integrations.owned_by_organization_id,
          organization_memberships.organization_id
        ),
        eq(organization_memberships.kilo_user_id, params.userId)
      )
    )
    .innerJoin(
      kilocode_users,
      and(eq(kilocode_users.id, params.userId), availableAccountCondition())
    )
    .leftJoin(organizations, eq(platform_integrations.owned_by_organization_id, organizations.id))
    .where(
      and(
        eq(platform_integrations.platform, 'github'),
        or(
          eq(platform_integrations.github_connection_role, 'workflow'),
          and(
            isNotNull(platform_integrations.owned_by_organization_id),
            organizationWorkflowGitHubConnectionSql()
          ),
          agentOnlySharingAdmitted
        ),
        eq(platform_integrations.integration_type, 'app'),
        eq(platform_integrations.integration_status, 'active'),
        isNull(platform_integrations.suspended_at),
        isNull(platform_integrations.auth_invalid_at),
        isNull(platform_integrations.github_disconnected_at),
        or(
          and(
            isNull(platform_integrations.github_installation_id),
            notExists(
              db
                .select({ id: github_app_installations.id })
                .from(github_app_installations)
                .where(
                  and(
                    eq(
                      github_app_installations.github_app_type,
                      sql`COALESCE(${platform_integrations.github_app_type}, 'standard')`
                    ),
                    eq(
                      github_app_installations.installation_id,
                      platform_integrations.platform_installation_id
                    )
                  )
                )
            )
          ),
          and(
            eq(github_app_installations.lifecycle_state, 'active'),
            eq(
              github_app_installations.installation_id,
              platform_integrations.platform_installation_id
            ),
            eq(
              github_app_installations.github_app_type,
              sql`COALESCE(${platform_integrations.github_app_type}, 'standard')`
            ),
            isNull(github_app_installations.suspended_at),
            isNull(github_app_installations.deleted_at),
            isNull(github_app_installations.auth_invalid_at)
          )
        ),
        or(
          isNotNull(platform_integrations.owned_by_user_id),
          and(
            isNotNull(platform_integrations.owned_by_organization_id),
            isNull(organizations.deleted_at)
          )
        ),
        accountLoginFilter,
        isNotNull(platform_integrations.platform_installation_id),
        requestedOrganizationMembership,
        params.expectedIntegrationId === undefined
          ? undefined
          : eq(platform_integrations.id, params.expectedIntegrationId),
        exactIntegrationOwner,
        legacyAuthorizedOwner
      )
    )
    .orderBy(
      sql`CASE WHEN ${platform_integrations.owned_by_organization_id} IS NOT NULL THEN 0 ELSE 1 END`,
      desc(organizationWorkflowGitHubPreferenceSql())
    );
}

export function buildInstallationLookupQuery(
  db: WorkerDb,
  params: FindInstallationParams,
  sharedInstallationOrganizationIds: readonly string[] = []
) {
  const [repoOwner = ''] = params.githubRepo.split('/');
  return buildAuthorizedInstallationsQuery(
    db,
    params,
    repoOwner,
    'generic',
    sharedInstallationOrganizationIds
  ).limit(params.expectedIntegrationId === undefined ? 2 : 1);
}

export function buildInstallationRefreshCandidatesQuery(
  db: WorkerDb,
  params: FindInstallationParams,
  authorizationMode: 'generic' | 'managed' = 'generic',
  sharedInstallationOrganizationIds: readonly string[] = []
) {
  return buildAuthorizedInstallationsQuery(
    db,
    params,
    undefined,
    authorizationMode,
    sharedInstallationOrganizationIds
  ).limit(MAX_INSTALLATION_LOGIN_REFRESH_CANDIDATES);
}

export function buildManagedInstallationLookupQuery(
  db: WorkerDb,
  params: FindInstallationParams,
  sharedInstallationOrganizationIds: readonly string[] = []
) {
  const [repoOwner = ''] = params.githubRepo.split('/');
  return buildAuthorizedInstallationsQuery(
    db,
    params,
    repoOwner,
    'managed',
    sharedInstallationOrganizationIds
  ).limit(params.expectedIntegrationId === undefined ? 2 : 1);
}

export class InstallationLookupService {
  private readonly sharedInstallationOrganizationIds: readonly string[];

  constructor(
    private env: {
      HYPERDRIVE?: { connectionString: string };
      GITHUB_SHARED_INSTALLATION_ORGANIZATION_IDS?: string;
    },
    private database?: WorkerDb
  ) {
    const allowlistedOrganizationIds = env.GITHUB_SHARED_INSTALLATION_ORGANIZATION_IDS;
    this.sharedInstallationOrganizationIds = allowlistedOrganizationIds
      ? [...parseSharedGitHubInstallationOrganizationIds(allowlistedOrganizationIds)]
      : [];
  }

  isConfigured(): boolean {
    return Boolean(this.env.HYPERDRIVE);
  }

  private getDb() {
    if (!this.env.HYPERDRIVE) {
      throw new Error('Hyperdrive not configured');
    }
    return (
      this.database ??
      getWorkerDb(this.env.HYPERDRIVE.connectionString, { statement_timeout: 10_000 })
    );
  }

  private validateParams(params: FindInstallationParams): InstallationLookupFailure | null {
    if (!this.isConfigured()) {
      return { success: false, reason: 'database_not_configured' };
    }

    if (params.orgId !== undefined && !z.string().uuid().safeParse(params.orgId).success) {
      return { success: false, reason: 'invalid_org_id' };
    }

    if (
      params.expectedIntegrationId !== undefined &&
      !z.string().uuid().safeParse(params.expectedIntegrationId).success
    ) {
      return { success: false, reason: 'integration_mismatch' };
    }

    const repoParts = params.githubRepo.split('/');
    if (repoParts.length !== 2 || repoParts.some(part => part.length === 0)) {
      return { success: false, reason: 'invalid_repo_format' };
    }

    return null;
  }

  async findInstallationId(params: FindInstallationParams): Promise<InstallationLookupResult> {
    const validationFailure = this.validateParams(params);
    if (validationFailure) {
      return validationFailure;
    }

    const rows = await buildInstallationLookupQuery(
      this.getDb(),
      params,
      this.sharedInstallationOrganizationIds
    );

    if (params.expectedIntegrationId !== undefined) {
      const selected = ExactManagedInstallationLookupResultSchema.safeParse(rows[0]);
      if (!selected.success || !this.matchesExpectedIntegration(selected.data, params)) {
        return { success: false, reason: 'integration_mismatch' };
      }

      return {
        success: true,
        installationId: selected.data.platform_installation_id,
        accountLogin: selected.data.platform_account_login ?? '',
        githubAppType: selected.data.github_app_type ?? 'standard',
      };
    }

    if (rows.length === 0) {
      return { success: false, reason: 'no_installation_found' };
    }

    const [selected, other] = rows.map(row => InstallationLookupResultSchema.parse(row));
    if (!selected) {
      return { success: false, reason: 'no_installation_found' };
    }

    if (other) {
      console.warn(
        JSON.stringify({
          message: 'Multiple exact GitHub App integrations found during token resolution',
        })
      );
      return { success: false, reason: 'ambiguous_installation' };
    }

    return {
      success: true,
      installationId: selected.platform_installation_id,
      accountLogin: selected.platform_account_login ?? '',
      githubAppType: selected.github_app_type ?? 'standard',
    };
  }

  /**
   * Selects the exact integration for a repository identified by its immutable GitHub ID.
   * The repository name plays no part: the integration must be the expected one for this
   * owner, and a selected-repositories installation must list the ID.
   */
  async findInstallationForRepositoryId(
    params: FindInstallationForRepositoryIdParams
  ): Promise<
    | (InstallationLookupSuccess & { permissions?: Record<string, unknown> | null })
    | InstallationLookupFailure
  > {
    if (!this.isConfigured()) return { success: false, reason: 'database_not_configured' };
    if (params.orgId !== undefined && !z.string().uuid().safeParse(params.orgId).success) {
      return { success: false, reason: 'invalid_org_id' };
    }
    if (!z.string().uuid().safeParse(params.expectedIntegrationId).success) {
      return { success: false, reason: 'integration_mismatch' };
    }
    if (!Number.isSafeInteger(params.repositoryId) || params.repositoryId <= 0) {
      return { success: false, reason: 'invalid_repo_format' };
    }

    const rows = await buildAuthorizedInstallationsQuery(
      this.getDb(),
      { ...params, githubRepo: '' },
      undefined,
      'generic',
      this.sharedInstallationOrganizationIds
    ).limit(1);
    const selected = ExactManagedInstallationLookupResultSchema.extend({
      repositories: z.array(z.object({ id: z.number() })).nullable(),
    }).safeParse(rows[0]);
    if (
      !selected.success ||
      selected.data.id !== params.expectedIntegrationId ||
      selected.data.integration_status !== 'active' ||
      (params.orgId === undefined
        ? selected.data.owned_by_user_id !== params.userId ||
          selected.data.owned_by_organization_id !== null
        : selected.data.owned_by_organization_id !== params.orgId ||
          selected.data.owned_by_user_id !== null)
    ) {
      return { success: false, reason: 'integration_mismatch' };
    }
    const listed =
      selected.data.repository_access === 'all' ||
      (selected.data.repository_access === 'selected' &&
        Boolean(selected.data.repositories?.some(r => r.id === params.repositoryId)));
    if (!listed) return { success: false, reason: 'integration_mismatch' };

    return {
      success: true,
      installationId: selected.data.platform_installation_id,
      accountLogin: selected.data.platform_account_login ?? '',
      githubAppType: selected.data.github_app_type ?? 'standard',
      permissions: selected.data.permissions,
    };
  }

  async findRefreshCandidates(
    params: FindInstallationParams,
    authorizationMode: 'generic' | 'managed' = 'generic'
  ): Promise<InstallationRefreshCandidatesResult> {
    const validationFailure = this.validateParams(params);
    if (validationFailure) {
      return validationFailure;
    }

    const rows = await buildInstallationRefreshCandidatesQuery(
      this.getDb(),
      params,
      authorizationMode,
      this.sharedInstallationOrganizationIds
    );
    return {
      success: true,
      candidates: rows.map(row => {
        const parsed = InstallationRefreshCandidateSchema.parse(row);
        return {
          integrationId: parsed.id,
          installationId: parsed.platform_installation_id,
          accountLogin: parsed.platform_account_login,
          githubAppType: parsed.github_app_type ?? 'standard',
        };
      }),
    };
  }

  async updateAccountLogin(integrationId: string, accountLogin: string): Promise<boolean> {
    return this.getDb().transaction(async tx => {
      const [integration] = await tx
        .select({ canonicalId: platform_integrations.github_installation_id })
        .from(platform_integrations)
        .where(eq(platform_integrations.id, integrationId))
        .for('update');
      if (!integration) return false;
      const now = new Date().toISOString();
      if (integration.canonicalId) {
        await tx
          .update(github_app_installations)
          .set({ account_login: accountLogin, observed_at: now, updated_at: now })
          .where(eq(github_app_installations.id, integration.canonicalId));
      }
      const updatedRows = await tx
        .update(platform_integrations)
        .set({ platform_account_login: accountLogin, updated_at: now })
        .where(
          and(
            eq(platform_integrations.id, integrationId),
            eq(platform_integrations.integration_status, 'active'),
            isNull(platform_integrations.github_disconnected_at),
            isNull(platform_integrations.suspended_at),
            isNull(platform_integrations.auth_invalid_at)
          )
        )
        .returning({ id: platform_integrations.id });
      return updatedRows.length > 0;
    });
  }

  async assertActiveAssociationForInstallation(
    installationId: string,
    appType: 'standard' | 'lite',
    expectedIntegrationId?: string,
    allowAuthenticationRecovery = false
  ): Promise<void> {
    if (!this.isConfigured() || !/^[1-9]\d*$/.test(installationId)) {
      throw new GitHubInstallationAccessDeniedError();
    }

    const appTypeCondition =
      appType === 'standard'
        ? or(
            eq(platform_integrations.github_app_type, 'standard'),
            isNull(platform_integrations.github_app_type)
          )
        : eq(platform_integrations.github_app_type, 'lite');
    const db = this.getDb();
    const rows = await db
      .select({ id: platform_integrations.id })
      .from(platform_integrations)
      .leftJoin(
        github_app_installations,
        eq(platform_integrations.github_installation_id, github_app_installations.id)
      )
      .leftJoin(kilocode_users, eq(platform_integrations.owned_by_user_id, kilocode_users.id))
      .leftJoin(organizations, eq(platform_integrations.owned_by_organization_id, organizations.id))
      .where(
        and(
          eq(platform_integrations.platform, 'github'),
          or(
            eq(platform_integrations.github_connection_role, 'workflow'),
            and(
              isNotNull(platform_integrations.owned_by_organization_id),
              organizationWorkflowGitHubConnectionSql()
            )
          ),
          eq(platform_integrations.integration_type, 'app'),
          eq(platform_integrations.integration_status, 'active'),
          isNull(platform_integrations.suspended_at),
          allowAuthenticationRecovery ? undefined : isNull(platform_integrations.auth_invalid_at),
          eq(platform_integrations.platform_installation_id, installationId),
          appTypeCondition,
          isNull(platform_integrations.github_disconnected_at),
          or(
            and(
              isNull(platform_integrations.github_installation_id),
              notExists(
                db
                  .select({ id: github_app_installations.id })
                  .from(github_app_installations)
                  .where(
                    and(
                      eq(
                        github_app_installations.github_app_type,
                        sql`COALESCE(${platform_integrations.github_app_type}, 'standard')`
                      ),
                      eq(
                        github_app_installations.installation_id,
                        platform_integrations.platform_installation_id
                      )
                    )
                  )
              )
            ),
            and(
              eq(github_app_installations.installation_id, installationId),
              eq(github_app_installations.github_app_type, appType),
              eq(github_app_installations.lifecycle_state, 'active'),
              isNull(github_app_installations.suspended_at),
              isNull(github_app_installations.deleted_at),
              allowAuthenticationRecovery
                ? undefined
                : isNull(github_app_installations.auth_invalid_at)
            )
          ),
          expectedIntegrationId === undefined
            ? undefined
            : eq(platform_integrations.id, expectedIntegrationId),
          or(
            and(isNotNull(platform_integrations.owned_by_user_id), availableAccountCondition()),
            and(
              isNotNull(platform_integrations.owned_by_organization_id),
              isNull(organizations.deleted_at)
            )
          )
        )
      )
      .limit(2);

    if (rows.length !== 1) {
      throw new GitHubInstallationAccessDeniedError();
    }
  }

  /**
   * Resolves an active workflow integration that belongs to `owner`: a
   * personal integration of `owner.userId`, or, with `owner.orgId`, an
   * organization integration of an org that `owner.userId` belongs to.
   *
   * This lookup backs the id-based mint RPC and keeps the stored workflow role:
   * its caller already holds the integration id it authorized. Every product
   * path that resolves an organization's installation — the Security Agent
   * operations and the repository-scoped mint — uses
   * `assertActiveAssociationForInstallation` or the authorized-installations
   * query, which follow the shared organization workflow connection definition.
   */
  async findActiveAssociationById(
    integrationId: string,
    owner: { userId: string; orgId?: string }
  ): Promise<
    | { success: true; installationId: string; githubAppType: 'standard' | 'lite' }
    | { success: false }
  > {
    if (
      !this.isConfigured() ||
      !z.string().uuid().safeParse(integrationId).success ||
      owner.userId.length === 0 ||
      (owner.orgId !== undefined && !z.string().uuid().safeParse(owner.orgId).success)
    ) {
      return { success: false };
    }
    const db = this.getDb();
    const integrationOwner =
      owner.orgId === undefined
        ? and(
            eq(platform_integrations.owned_by_user_id, owner.userId),
            isNull(platform_integrations.owned_by_organization_id)
          )
        : and(
            eq(platform_integrations.owned_by_organization_id, sql`${owner.orgId}::uuid`),
            isNull(platform_integrations.owned_by_user_id),
            exists(
              db
                .select({ id: organization_memberships.id })
                .from(organization_memberships)
                .where(
                  and(
                    eq(organization_memberships.organization_id, sql`${owner.orgId}::uuid`),
                    eq(organization_memberships.kilo_user_id, owner.userId)
                  )
                )
            )
          );
    const rows = await db
      .select({
        installationId: sql<
          string | null
        >`COALESCE(${github_app_installations.installation_id}, ${platform_integrations.platform_installation_id})`,
        githubAppType: sql<
          'standard' | 'lite' | null
        >`COALESCE(${github_app_installations.github_app_type}, ${platform_integrations.github_app_type})`,
      })
      .from(platform_integrations)
      .leftJoin(
        github_app_installations,
        eq(platform_integrations.github_installation_id, github_app_installations.id)
      )
      .leftJoin(kilocode_users, eq(platform_integrations.owned_by_user_id, kilocode_users.id))
      .leftJoin(organizations, eq(platform_integrations.owned_by_organization_id, organizations.id))
      .where(
        and(
          eq(platform_integrations.id, integrationId),
          integrationOwner,
          eq(platform_integrations.github_connection_role, 'workflow'),
          eq(platform_integrations.platform, 'github'),
          eq(platform_integrations.integration_type, 'app'),
          eq(platform_integrations.integration_status, 'active'),
          isNull(platform_integrations.suspended_at),
          isNull(platform_integrations.auth_invalid_at),
          isNull(platform_integrations.github_disconnected_at),
          isNotNull(platform_integrations.platform_installation_id),
          or(
            and(
              isNull(platform_integrations.github_installation_id),
              notExists(
                db
                  .select({ id: github_app_installations.id })
                  .from(github_app_installations)
                  .where(
                    and(
                      eq(
                        github_app_installations.github_app_type,
                        sql`COALESCE(${platform_integrations.github_app_type}, 'standard')`
                      ),
                      eq(
                        github_app_installations.installation_id,
                        platform_integrations.platform_installation_id
                      )
                    )
                  )
              )
            ),
            and(
              eq(github_app_installations.lifecycle_state, 'active'),
              eq(
                github_app_installations.installation_id,
                platform_integrations.platform_installation_id
              ),
              eq(
                github_app_installations.github_app_type,
                sql`COALESCE(${platform_integrations.github_app_type}, 'standard')`
              ),
              isNull(github_app_installations.suspended_at),
              isNull(github_app_installations.deleted_at),
              isNull(github_app_installations.auth_invalid_at)
            )
          ),
          or(
            and(isNotNull(platform_integrations.owned_by_user_id), availableAccountCondition()),
            and(
              isNotNull(platform_integrations.owned_by_organization_id),
              isNull(organizations.deleted_at)
            )
          )
        )
      )
      .limit(1);
    const row = rows[0];
    if (!row?.installationId) return { success: false };
    return {
      success: true,
      installationId: row.installationId,
      githubAppType: row.githubAppType ?? 'standard',
    };
  }

  async findManagedInstallationForRepo(
    params: FindInstallationParams
  ): Promise<ManagedInstallationLookupResult> {
    const validationFailure = this.validateParams(params);
    if (validationFailure) {
      return validationFailure;
    }

    const [, repoName] = params.githubRepo.split('/');
    if (!repoName) {
      return { success: false, reason: 'invalid_repo_format' };
    }

    const rows = await buildManagedInstallationLookupQuery(
      this.getDb(),
      params,
      this.sharedInstallationOrganizationIds
    );
    if (params.expectedIntegrationId !== undefined) {
      const selected = ExactManagedInstallationLookupResultSchema.safeParse(rows[0]);
      if (!selected.success || !this.matchesExpectedIntegration(selected.data, params)) {
        return { success: false, reason: 'integration_mismatch' };
      }

      return {
        success: true,
        installationId: selected.data.platform_installation_id,
        accountLogin: selected.data.platform_account_login ?? '',
        githubAppType: selected.data.github_app_type ?? 'standard',
        repoName,
        integrationId: selected.data.id,
        permissions: selected.data.permissions,
        ownedByOrganizationId: selected.data.owned_by_organization_id,
      };
    }

    if (rows.length === 0) {
      return { success: false, reason: 'no_installation_found' };
    }

    const [selected, other] = rows.map(row => ManagedInstallationLookupResultSchema.parse(row));
    if (!selected) {
      return { success: false, reason: 'no_installation_found' };
    }

    if (other) {
      console.warn(
        JSON.stringify({
          message: 'Multiple exact GitHub App integrations found during managed token resolution',
        })
      );
      return { success: false, reason: 'ambiguous_installation' };
    }

    if (
      selected.repository_access === 'selected' &&
      !selected.repositories?.some(
        repository => repository.full_name.toLowerCase() === params.githubRepo.toLowerCase()
      )
    ) {
      return { success: false, reason: 'repository_not_installed' };
    }

    return {
      success: true,
      installationId: selected.platform_installation_id,
      accountLogin: selected.platform_account_login ?? '',
      githubAppType: selected.github_app_type ?? 'standard',
      repoName,
      ...(selected.id === undefined ? {} : { integrationId: selected.id }),
      permissions: selected.permissions,
      ownedByOrganizationId: selected.owned_by_organization_id,
    };
  }

  async findHostedWorkspaceInstallation(
    params: FindInstallationParams & { orgId: string; expectedIntegrationId: string }
  ): Promise<
    | HostedWorkspaceInstallation
    | InstallationLookupFailure
    | { success: false; reason: 'repository_not_installed' }
  > {
    const validationFailure = this.validateParams(params);
    if (validationFailure) return validationFailure;

    const rows = await buildManagedInstallationLookupQuery(
      this.getDb(),
      {
        ...params,
        accessPurpose: 'workflow',
      },
      this.sharedInstallationOrganizationIds
    );
    const selected = ExactManagedInstallationLookupResultSchema.safeParse(rows[0]);
    if (!selected.success || !this.matchesExpectedAssociation(selected.data, params)) {
      return { success: false, reason: 'integration_mismatch' };
    }
    if (!this.matchesStoredRepositoryAccess(selected.data, params.githubRepo)) {
      return { success: false, reason: 'repository_not_installed' };
    }

    return {
      success: true,
      installationId: selected.data.platform_installation_id,
      accountLogin: selected.data.platform_account_login ?? '',
      githubAppType: selected.data.github_app_type ?? 'standard',
      selectedRepositories:
        selected.data.repository_access === 'all'
          ? null
          : new Set(
              selected.data.repositories?.map(repository => repository.full_name.toLowerCase())
            ),
    };
  }

  private matchesExpectedIntegration(
    selected: z.infer<typeof ExactManagedInstallationLookupResultSchema>,
    params: FindInstallationParams
  ): boolean {
    return (
      this.matchesExpectedAssociation(selected, params) &&
      this.matchesStoredRepositoryAccess(selected, params.githubRepo)
    );
  }

  private matchesExpectedAssociation(
    selected: z.infer<typeof ExactManagedInstallationLookupResultSchema>,
    params: FindInstallationParams
  ): boolean {
    return (
      selected.id === params.expectedIntegrationId &&
      selected.integration_status === 'active' &&
      (params.orgId === undefined
        ? selected.owned_by_user_id === params.userId && selected.owned_by_organization_id === null
        : selected.owned_by_organization_id === params.orgId &&
          selected.owned_by_user_id === null) &&
      selected.platform_account_login?.toLowerCase() ===
        params.githubRepo.split('/')[0]?.toLowerCase()
    );
  }

  private matchesStoredRepositoryAccess(
    selected: z.infer<typeof ExactManagedInstallationLookupResultSchema>,
    githubRepo: string
  ): boolean {
    if (selected.repository_access === 'all') return true;
    if (selected.repository_access !== 'selected') return false;
    return Boolean(
      selected.repositories?.some(
        repository => repository.full_name.toLowerCase() === githubRepo.toLowerCase()
      )
    );
  }
}
