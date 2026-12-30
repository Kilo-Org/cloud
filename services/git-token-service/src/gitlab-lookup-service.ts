import * as z from 'zod';
import { getWorkerDb, type WorkerDb } from '@kilocode/db/client';
import {
  platform_integrations,
  organization_memberships,
  organizations,
  kilocode_users,
} from '@kilocode/db/schema';
import { eq, and, inArray, isNotNull, isNull, sql, type SQL } from 'drizzle-orm';
import { availableAccountCondition } from './account-availability';
import {
  DEFAULT_GITLAB_INSTANCE_URL,
  parseGitLabCloneUrl,
} from '@kilocode/worker-utils/gitlab-url';

export type GitLabLookupParams = {
  userId: string;
  orgId?: string;
};

export type GitLabIntegrationMetadata = {
  gitlab_instance_url?: string;
  auth_type?: 'oauth' | 'pat';
};

export type AuthorizedGitLabIntegration = {
  integrationId: string;
  integrationType: string;
  accountId: string | null;
  accountLogin: string | null;
  metadata: GitLabIntegrationMetadata;
};

export type GitLabLookupSuccess = AuthorizedGitLabIntegration & {
  success: true;
};

export type GitLabLookupFailure = {
  success: false;
  reason: 'database_not_configured' | 'no_integration_found' | 'invalid_org_id';
};

export type GitLabLookupResult = GitLabLookupSuccess | GitLabLookupFailure;

export type AuthorizedGitLabIntegrationsResult =
  | { success: true; integrations: AuthorizedGitLabIntegration[] }
  | GitLabLookupFailure;

export type GitLabRepositoryMatch = AuthorizedGitLabIntegration & {
  instanceUrl: string;
  projectPath: string;
};

const GitLabMetadataSchema = z
  .object({
    gitlab_instance_url: z.string().optional(),
    auth_type: z.enum(['oauth', 'pat']).optional(),
  })
  .passthrough();

export function matchGitLabRepositoryToIntegration(
  repositoryUrl: string,
  integration: AuthorizedGitLabIntegration
): GitLabRepositoryMatch | null {
  const repository = parseGitLabCloneUrl(
    repositoryUrl,
    integration.metadata.gitlab_instance_url || DEFAULT_GITLAB_INSTANCE_URL
  );
  if (!repository.success) return null;
  return {
    ...integration,
    instanceUrl: repository.instanceOrigin,
    projectPath: repository.projectPath,
  };
}

export function buildAuthorizedGitLabIntegrationQuery(
  db: WorkerDb,
  params: GitLabLookupParams,
  integrationId?: string | string[]
) {
  return db
    .select({
      id: platform_integrations.id,
      integration_type: platform_integrations.integration_type,
      platform_account_id: platform_integrations.platform_account_id,
      platform_account_login: platform_integrations.platform_account_login,
      metadata: platform_integrations.metadata,
    })
    .from(platform_integrations)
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
    .leftJoin(organizations, eq(platform_integrations.owned_by_organization_id, organizations.id))
    .innerJoin(
      kilocode_users,
      and(eq(kilocode_users.id, params.userId), availableAccountCondition())
    )
    .where(
      and(
        ...authorizedGitLabIntegrationConditions(
          params,
          typeof integrationId === 'string' ? integrationId : undefined
        ),
        ...(Array.isArray(integrationId) && integrationId.length > 0
          ? [inArray(platform_integrations.id, integrationId)]
          : [])
      )
    );
}

export function isValidGitLabOrgId(orgId: string): boolean {
  return z.string().uuid().safeParse(orgId).success;
}

export function authorizedGitLabIntegrationConditions(
  params: GitLabLookupParams,
  integrationId?: string
): SQL[] {
  const conditions: SQL[] = [
    eq(platform_integrations.platform, 'gitlab'),
    eq(platform_integrations.integration_status, 'active'),
    isNull(platform_integrations.suspended_at),
    isNull(platform_integrations.auth_invalid_at),
  ];
  if (integrationId !== undefined) {
    conditions.push(eq(platform_integrations.id, integrationId));
  }
  const ownerCondition = params.orgId
    ? and(
        eq(platform_integrations.owned_by_organization_id, sql`${params.orgId}::uuid`),
        isNull(platform_integrations.owned_by_user_id),
        isNotNull(organizations.id),
        isNull(organizations.deleted_at),
        isNotNull(organization_memberships.id)
      )
    : and(
        isNotNull(platform_integrations.owned_by_user_id),
        isNull(platform_integrations.owned_by_organization_id),
        eq(platform_integrations.owned_by_user_id, params.userId)
      );
  if (ownerCondition) {
    conditions.push(ownerCondition);
  }
  return conditions;
}

export function parseAuthorizedGitLabIntegration(row: {
  id: string;
  integration_type: string;
  platform_account_id: string | null;
  platform_account_login: string | null;
  metadata: unknown;
}): AuthorizedGitLabIntegration {
  return {
    integrationId: row.id,
    integrationType: row.integration_type,
    accountId: row.platform_account_id,
    accountLogin: row.platform_account_login,
    metadata: GitLabMetadataSchema.parse(row.metadata ?? {}),
  };
}

export class GitLabLookupService {
  constructor(private env: CloudflareEnv) {}

  isConfigured(): boolean {
    return Boolean(this.env.HYPERDRIVE);
  }

  private getDb(): WorkerDb {
    if (!this.env.HYPERDRIVE) {
      throw new Error('Hyperdrive not configured');
    }
    return getWorkerDb(this.env.HYPERDRIVE.connectionString, { statement_timeout: 10_000 });
  }

  private validateLookup(params: GitLabLookupParams): GitLabLookupFailure | undefined {
    if (!this.isConfigured()) {
      return { success: false, reason: 'database_not_configured' };
    }

    if (params.orgId !== undefined && !isValidGitLabOrgId(params.orgId)) {
      return { success: false, reason: 'invalid_org_id' };
    }
  }

  async findGitLabIntegration(
    params: GitLabLookupParams,
    integrationId?: string
  ): Promise<GitLabLookupResult> {
    const validationFailure = this.validateLookup(params);
    if (validationFailure) {
      return validationFailure;
    }

    const rows = await buildAuthorizedGitLabIntegrationQuery(
      this.getDb(),
      params,
      integrationId
    ).limit(1);
    if (rows.length === 0) {
      return { success: false, reason: 'no_integration_found' };
    }

    return {
      success: true,
      ...parseAuthorizedGitLabIntegration(rows[0]),
    };
  }

  async findAuthorizedGitLabIntegrations(
    params: GitLabLookupParams
  ): Promise<AuthorizedGitLabIntegrationsResult> {
    const validationFailure = this.validateLookup(params);
    if (validationFailure) {
      return validationFailure;
    }

    const rows = await buildAuthorizedGitLabIntegrationQuery(this.getDb(), params);
    if (rows.length === 0) {
      return { success: false, reason: 'no_integration_found' };
    }

    return {
      success: true,
      integrations: rows.map(parseAuthorizedGitLabIntegration),
    };
  }
}
