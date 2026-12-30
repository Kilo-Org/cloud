import { getWorkerDb, type WorkerDb } from '@kilocode/db/client';
import {
  agent_configs,
  kilocode_users,
  organization_memberships,
  organizations,
  platform_access_token_credentials,
  platform_integrations,
  platform_oauth_credentials,
} from '@kilocode/db/schema';
import {
  and,
  eq,
  exists,
  inArray,
  isNotNull,
  isNull,
  lte,
  ne,
  or,
  sql,
  type SQL,
} from 'drizzle-orm';
import type { SelectedFields } from 'drizzle-orm/pg-core';
import {
  GITLAB_FORGE_GRANT_METADATA_KEY,
  hasGitLabForgeGrantKey,
  readGitLabForgeGrantBinding,
} from '@kilocode/worker-utils/gitlab-credential';
import {
  DEFAULT_GITLAB_INSTANCE_URL,
  normalizeGitLabInstanceUrl,
} from '@kilocode/worker-utils/gitlab-url';
import {
  GitLabLookupService,
  authorizedGitLabIntegrationConditions,
  buildAuthorizedGitLabIntegrationQuery,
  isValidGitLabOrgId,
  parseAuthorizedGitLabIntegration,
  type AuthorizedGitLabIntegration,
  type GitLabLookupParams,
} from './gitlab-lookup-service.js';
import { availableAccountCondition } from './account-availability';
import type {
  GitLabAuthorizedIntegrationCredentialLookup,
  GitLabCredentialActor,
  GitLabCredentialFence,
  GitLabCredentialParent,
  GitLabCredentialStore,
} from './gitlab-credential-service.js';

const providerPlatform = 'gitlab';

function liveUserCondition(db: WorkerDb, userId: string) {
  return exists(
    db
      .select({ id: kilocode_users.id })
      .from(kilocode_users)
      .where(and(eq(kilocode_users.id, userId), availableAccountCondition()))
  );
}

function liveOrganizationMembershipCondition(db: WorkerDb, organizationId: string, userId: string) {
  return exists(
    db
      .select({ id: organization_memberships.id })
      .from(organization_memberships)
      .innerJoin(organizations, eq(organizations.id, organization_memberships.organization_id))
      .where(
        and(
          eq(organization_memberships.organization_id, organizationId),
          eq(organization_memberships.kilo_user_id, userId),
          isNull(organizations.deleted_at)
        )
      )
  );
}

function gitLabProjectSelectedSql(projectId: string) {
  const numericProjectId = Number(projectId);
  return Number.isSafeInteger(numericProjectId)
    ? sql<boolean>`(
        (${agent_configs.config} -> 'selected_repository_ids') @> jsonb_build_array(${numericProjectId}::numeric)
        OR (${agent_configs.config} -> 'selected_repository_ids') @> jsonb_build_array(${numericProjectId}::text)
        OR (${agent_configs.config} -> 'manually_added_repositories') @> jsonb_build_array(jsonb_build_object('id', ${numericProjectId}::numeric))
        OR (${agent_configs.config} -> 'manually_added_repositories') @> jsonb_build_array(jsonb_build_object('id', ${numericProjectId}::text))
      )`
    : sql`FALSE`;
}

function forgeGrantState(metadata: unknown): 'absent' | 'tombstone' | 'live' | 'invalid' {
  if (!hasGitLabForgeGrantKey(metadata)) return 'absent';
  if (readGitLabForgeGrantBinding(metadata) !== null) return 'live';
  if (typeof metadata === 'object' && metadata !== null && !Array.isArray(metadata)) {
    return (metadata as Record<string, unknown>)[GITLAB_FORGE_GRANT_METADATA_KEY] === null
      ? 'tombstone'
      : 'invalid';
  }
  return 'invalid';
}

function liveGitLabIntegrationCondition(
  db: WorkerDb,
  integrationId: string,
  actor: GitLabCredentialActor,
  extraConditions: SQL[] = []
) {
  const ownerCondition =
    actor.orgId !== undefined
      ? and(
          eq(platform_integrations.owned_by_organization_id, actor.orgId),
          isNull(platform_integrations.owned_by_user_id),
          isNotNull(organizations.id),
          isNull(organizations.deleted_at)
        )
      : and(
          eq(platform_integrations.owned_by_user_id, actor.userId),
          isNull(platform_integrations.owned_by_organization_id)
        );

  return exists(
    db
      .select({ id: platform_integrations.id })
      .from(platform_integrations)
      .leftJoin(organizations, eq(platform_integrations.owned_by_organization_id, organizations.id))
      .where(
        and(
          eq(platform_integrations.id, integrationId),
          eq(platform_integrations.platform, 'gitlab'),
          eq(platform_integrations.integration_status, 'active'),
          isNull(platform_integrations.suspended_at),
          isNull(platform_integrations.auth_invalid_at),
          ownerCondition,
          ...extraConditions
        )
      )
  );
}

export function buildGitLabOAuthFenceConditions(db: WorkerDb, fence: GitLabCredentialFence) {
  const conditions = [
    eq(platform_oauth_credentials.id, fence.credentialId),
    eq(platform_oauth_credentials.platform_integration_id, fence.integrationId),
    eq(platform_oauth_credentials.credential_version, fence.credentialVersion),
    isNull(platform_oauth_credentials.revoked_at),
    liveGitLabIntegrationCondition(db, fence.integrationId, fence.actor),
    liveUserCondition(db, fence.actor.userId),
  ];
  if (fence.actor.orgId !== undefined) {
    conditions.push(liveOrganizationMembershipCondition(db, fence.actor.orgId, fence.actor.userId));
  }
  return conditions;
}

export function buildGitLabAccessTokenFenceConditions(db: WorkerDb, fence: GitLabCredentialFence) {
  const workflow = fence.workflow;
  const conditions = [
    eq(platform_access_token_credentials.id, fence.credentialId),
    eq(platform_access_token_credentials.platform_integration_id, fence.integrationId),
    eq(platform_access_token_credentials.credential_version, fence.credentialVersion),
  ];
  if (workflow) {
    const binding = workflow.binding;
    const orgId = binding.organization_id;
    conditions.push(
      eq(platform_access_token_credentials.token_encrypted, workflow.ciphertext),
      exists(
        db
          .select({ id: agent_configs.id })
          .from(agent_configs)
          .where(
            and(
              eq(agent_configs.id, binding.config_id),
              eq(agent_configs.config_revision, binding.config_revision),
              eq(agent_configs.agent_type, 'code_review'),
              eq(agent_configs.platform, 'gitlab'),
              eq(agent_configs.is_enabled, true),
              orgId === null
                ? eq(agent_configs.owned_by_user_id, binding.subject_user_id)
                : eq(agent_configs.owned_by_organization_id, orgId)
            )
          )
      ),
      exists(
        db
          .select({ id: platform_integrations.id })
          .from(platform_integrations)
          .where(
            and(
              eq(platform_integrations.id, fence.integrationId),
              eq(platform_integrations.platform, 'gitlab'),
              eq(platform_integrations.integration_status, 'active'),
              isNull(platform_integrations.suspended_at),
              isNull(platform_integrations.auth_invalid_at),
              eq(platform_integrations.platform_account_id, binding.provider_account_id),
              sql`${platform_integrations.metadata}->${GITLAB_FORGE_GRANT_METADATA_KEY}::text->>'grant_id' = ${binding.grant_id}`,
              orgId === null
                ? and(
                    eq(platform_integrations.owned_by_user_id, binding.subject_user_id),
                    isNull(platform_integrations.owned_by_organization_id)
                  )
                : and(
                    eq(platform_integrations.owned_by_organization_id, orgId),
                    isNull(platform_integrations.owned_by_user_id)
                  )
            )
          )
      ),
      liveUserCondition(db, binding.subject_user_id)
    );
    if (orgId !== null) {
      conditions.push(liveOrganizationMembershipCondition(db, orgId, binding.subject_user_id));
    }
  }
  const unenrolled = fence.unenrolledFallback;
  if (unenrolled) {
    const selected = gitLabProjectSelectedSql(unenrolled.projectId);
    conditions.push(
      exists(
        db
          .select({ id: platform_integrations.id })
          .from(platform_integrations)
          .where(
            and(
              eq(platform_integrations.id, fence.integrationId),
              eq(platform_integrations.platform, 'gitlab'),
              eq(platform_integrations.integration_status, 'active'),
              isNull(platform_integrations.suspended_at),
              isNull(platform_integrations.auth_invalid_at),
              sql`NOT (COALESCE(${platform_integrations.metadata}, '{}'::jsonb) ? ${GITLAB_FORGE_GRANT_METADATA_KEY})`,
              unenrolled.ownerOrgId === null
                ? and(
                    eq(platform_integrations.owned_by_user_id, unenrolled.ownerUserId ?? ''),
                    isNull(platform_integrations.owned_by_organization_id)
                  )
                : and(
                    eq(platform_integrations.owned_by_organization_id, unenrolled.ownerOrgId),
                    isNull(platform_integrations.owned_by_user_id)
                  )
            )
          )
      ),
      exists(
        db
          .select({ id: agent_configs.id })
          .from(agent_configs)
          .where(
            and(
              eq(agent_configs.agent_type, 'code_review'),
              eq(agent_configs.platform, 'gitlab'),
              eq(agent_configs.is_enabled, true),
              unenrolled.ownerOrgId === null
                ? eq(agent_configs.owned_by_user_id, unenrolled.ownerUserId ?? '')
                : eq(agent_configs.owned_by_organization_id, unenrolled.ownerOrgId),
              selected
            )
          )
      )
    );
    const userId = fence.actor?.userId ?? unenrolled.ownerUserId;
    if (userId !== null) {
      conditions.push(liveUserCondition(db, userId));
    }
    if (unenrolled.ownerOrgId !== null) {
      conditions.push(
        liveOrganizationMembershipCondition(db, unenrolled.ownerOrgId, fence.actor.userId)
      );
    }
  }
  const enrollment = fence.enrollmentRead;
  if (enrollment) {
    const metadata = platform_integrations.metadata;
    const grantMetadata = sql`${metadata}->${GITLAB_FORGE_GRANT_METADATA_KEY}::text`;
    const selected = gitLabProjectSelectedSql(enrollment.projectId);
    const binding = enrollment.binding;
    // Postgres compares jsonb values structurally: a live binding must be unchanged and the
    // retired state must be the exact null tombstone, never an absent or malformed value.
    const bindingCondition = binding
      ? sql<boolean>`${grantMetadata} = ${JSON.stringify(binding)}::jsonb`
      : sql<boolean>`${grantMetadata} = 'null'::jsonb`;
    conditions.push(
      exists(
        db
          .select({ id: platform_integrations.id })
          .from(platform_integrations)
          .where(
            and(
              eq(platform_integrations.id, fence.integrationId),
              eq(platform_integrations.platform, providerPlatform),
              eq(platform_integrations.integration_status, 'active'),
              isNull(platform_integrations.suspended_at),
              isNull(platform_integrations.auth_invalid_at),
              enrollment.providerAccountId === null
                ? isNull(platform_integrations.platform_account_id)
                : eq(platform_integrations.platform_account_id, enrollment.providerAccountId),
              bindingCondition,
              enrollment.ownerOrgId === null
                ? and(
                    eq(platform_integrations.owned_by_user_id, enrollment.ownerUserId ?? ''),
                    isNull(platform_integrations.owned_by_organization_id)
                  )
                : and(
                    eq(platform_integrations.owned_by_organization_id, enrollment.ownerOrgId),
                    isNull(platform_integrations.owned_by_user_id)
                  )
            )
          )
      ),
      exists(
        db
          .select({ id: agent_configs.id })
          .from(agent_configs)
          .where(
            and(
              eq(agent_configs.agent_type, 'code_review'),
              eq(agent_configs.platform, providerPlatform),
              eq(agent_configs.is_enabled, true),
              enrollment.ownerOrgId === null
                ? eq(agent_configs.owned_by_user_id, enrollment.ownerUserId ?? '')
                : eq(agent_configs.owned_by_organization_id, enrollment.ownerOrgId),
              selected
            )
          )
      ),
      liveUserCondition(db, fence.actor.userId)
    );
    if (enrollment.ownerOrgId !== null) {
      conditions.push(
        liveOrganizationMembershipCondition(db, enrollment.ownerOrgId, fence.actor.userId)
      );
    }
  }
  if (!workflow && !unenrolled && !enrollment) {
    const forgeGrant = fence.projectExactForgeGrant;
    const integrationConditions: SQL[] = [];
    if (forgeGrant) {
      const metadata = platform_integrations.metadata;
      integrationConditions.push(
        forgeGrant.providerAccountId === null
          ? isNull(platform_integrations.platform_account_id)
          : eq(platform_integrations.platform_account_id, forgeGrant.providerAccountId)
      );
      if (forgeGrant.binding === null) {
        integrationConditions.push(
          sql`NOT (COALESCE(${metadata}, '{}'::jsonb) ? ${GITLAB_FORGE_GRANT_METADATA_KEY})`
        );
      } else {
        const grantMetadata = sql`${metadata}->${GITLAB_FORGE_GRANT_METADATA_KEY}::text`;
        integrationConditions.push(
          sql<boolean>`${grantMetadata} = ${JSON.stringify(forgeGrant.binding)}::jsonb`
        );
      }
    }
    conditions.push(
      liveGitLabIntegrationCondition(db, fence.integrationId, fence.actor, integrationConditions),
      liveUserCondition(db, fence.actor.userId)
    );
    if (fence.actor.orgId !== undefined) {
      conditions.push(
        liveOrganizationMembershipCondition(db, fence.actor.orgId, fence.actor.userId)
      );
    }
  }
  return conditions;
}

type FindGitLabCredentialInput = Parameters<GitLabCredentialStore['findCredential']>[0];

type FindGitLabCredentialRow = {
  id: string;
  integration_type: string;
  platform_account_id: string | null;
  platform_account_login: string | null;
  metadata: unknown;
  credential?: unknown;
  oauthCredential?: unknown;
  accessTokenCredential?: unknown;
  projectSelected?: boolean | null;
};

const integrationSelection = {
  id: platform_integrations.id,
  integration_type: platform_integrations.integration_type,
  platform_account_id: platform_integrations.platform_account_id,
  platform_account_login: platform_integrations.platform_account_login,
  metadata: platform_integrations.metadata,
};

function authorizedIntegrationQuery(
  db: WorkerDb,
  actor: GitLabLookupParams,
  selection: SelectedFields
) {
  return db
    .select(selection)
    .from(platform_integrations)
    .leftJoin(
      organization_memberships,
      and(
        eq(
          platform_integrations.owned_by_organization_id,
          organization_memberships.organization_id
        ),
        eq(organization_memberships.kilo_user_id, actor.userId)
      )
    )
    .leftJoin(organizations, eq(platform_integrations.owned_by_organization_id, organizations.id))
    .innerJoin(
      kilocode_users,
      and(eq(kilocode_users.id, actor.userId), availableAccountCondition())
    );
}

function normalizeJoinedCredential(value: unknown): unknown {
  if (typeof value !== 'object' || value === null) return null;
  const id = (value as { id?: unknown }).id;
  return typeof id === 'string' && id.length > 0 ? value : null;
}

function authorizedIntegrationCredentialQuery(
  db: WorkerDb,
  actor: GitLabCredentialActor,
  integrationId?: string
) {
  return authorizedIntegrationQuery(db, actor, {
    ...integrationSelection,
    oauthCredential: platform_oauth_credentials,
    accessTokenCredential: platform_access_token_credentials,
  })
    .leftJoin(
      platform_oauth_credentials,
      and(
        eq(platform_oauth_credentials.platform_integration_id, platform_integrations.id),
        eq(platform_integrations.integration_type, 'oauth')
      )
    )
    .leftJoin(
      platform_access_token_credentials,
      and(
        eq(platform_access_token_credentials.platform_integration_id, platform_integrations.id),
        ne(platform_integrations.integration_type, 'oauth'),
        isNull(platform_access_token_credentials.provider_resource_id)
      )
    )
    .where(and(...authorizedGitLabIntegrationConditions(actor, integrationId)))
    .limit(1);
}

export function buildFindAuthorizedGitLabIntegrationCredentialQuery(
  db: WorkerDb,
  actor: GitLabCredentialActor
) {
  return authorizedIntegrationCredentialQuery(db, actor);
}

export function buildProjectCredentialCandidateIntegrationIdsQuery(
  db: WorkerDb,
  integrationIds: string[]
) {
  return db
    .selectDistinct({ integrationId: platform_access_token_credentials.platform_integration_id })
    .from(platform_access_token_credentials)
    .where(
      and(
        inArray(platform_access_token_credentials.platform_integration_id, integrationIds),
        eq(platform_access_token_credentials.provider_credential_type, 'project_access_token')
      )
    );
}

function toLoadedCredential(
  input: Pick<FindGitLabCredentialInput, 'actor' | 'selector' | 'workflowGrantId'>,
  row: FindGitLabCredentialRow
): { parent: GitLabCredentialParent; credential: unknown } {
  const integration = parseAuthorizedGitLabIntegration({
    id: row.id,
    integration_type: row.integration_type,
    platform_account_id: row.platform_account_id,
    platform_account_login: row.platform_account_login,
    metadata: row.metadata,
  });
  const providerBaseUrl = normalizeGitLabInstanceUrl(
    integration.metadata.gitlab_instance_url ?? DEFAULT_GITLAB_INSTANCE_URL
  );
  const organizationId = input.actor.orgId;
  const credential = normalizeJoinedCredential(
    input.selector.credential === 'project-exact'
      ? row.credential
      : integration.integrationType === 'oauth'
        ? row.oauthCredential
        : row.accessTokenCredential
  );
  const projectSelected =
    input.selector.credential === 'project-exact' && input.workflowGrantId === undefined
      ? row.projectSelected === true
      : undefined;

  return {
    parent: {
      integrationId: integration.integrationId,
      platform: 'gitlab',
      integrationType: integration.integrationType,
      integrationStatus: 'active',
      ownedByUserId: organizationId ? null : input.actor.userId,
      ownedByOrganizationId: organizationId ?? null,
      providerBaseUrl,
      providerSubjectId: integration.accountId,
      providerSubjectLogin: integration.accountLogin,
      ...(input.selector.credential === 'project-exact' && {
        forgeGrant: readGitLabForgeGrantBinding(integration.metadata),
        forgeGrantState: forgeGrantState(integration.metadata),
      }),
      hasForgeGrantKey: hasGitLabForgeGrantKey(integration.metadata),
      ...(projectSelected === undefined ? {} : { projectSelected }),
    },
    credential,
  };
}

export function buildFindGitLabCredentialQuery(db: WorkerDb, input: FindGitLabCredentialInput) {
  const conditions = authorizedGitLabIntegrationConditions(
    input.actor,
    input.selector.integrationId
  );

  if (input.selector.credential === 'project-exact') {
    const { projectId } = input.selector;
    const credentialJoin = and(
      eq(platform_access_token_credentials.platform_integration_id, platform_integrations.id),
      eq(platform_access_token_credentials.provider_credential_type, 'project_access_token'),
      eq(platform_access_token_credentials.provider_resource_id, projectId)
    );
    if (input.workflowGrantId === undefined && Number.isSafeInteger(Number(projectId))) {
      return authorizedIntegrationQuery(db, input.actor, {
        ...integrationSelection,
        credential: platform_access_token_credentials,
        projectSelected: sql<boolean>`COALESCE(${gitLabProjectSelectedSql(projectId)}, false)`,
      })
        .leftJoin(platform_access_token_credentials, credentialJoin)
        .leftJoin(
          agent_configs,
          and(
            input.actor.orgId === undefined
              ? eq(agent_configs.owned_by_user_id, input.actor.userId)
              : eq(agent_configs.owned_by_organization_id, input.actor.orgId),
            eq(agent_configs.agent_type, 'code_review'),
            eq(agent_configs.platform, 'gitlab'),
            eq(agent_configs.is_enabled, true)
          )
        )
        .where(and(...conditions))
        .limit(1);
    }
    return authorizedIntegrationQuery(db, input.actor, {
      ...integrationSelection,
      credential: platform_access_token_credentials,
    })
      .leftJoin(platform_access_token_credentials, credentialJoin)
      .where(and(...conditions))
      .limit(1);
  }

  return authorizedIntegrationCredentialQuery(db, input.actor, input.selector.integrationId);
}

export class DrizzleGitLabCredentialStore implements GitLabCredentialStore {
  private lookupService: GitLabLookupService;

  constructor(private env: CloudflareEnv) {
    this.lookupService = new GitLabLookupService(env);
  }

  async findCredential(input: Parameters<GitLabCredentialStore['findCredential']>[0]) {
    if (!this.env.HYPERDRIVE) {
      throw new Error('GitLab credential database is unavailable');
    }
    if (input.actor.orgId !== undefined && !isValidGitLabOrgId(input.actor.orgId)) {
      return null;
    }

    const db = this.getDb();
    const [row] = (await buildFindGitLabCredentialQuery(
      db,
      input
    )) as unknown as FindGitLabCredentialRow[];
    if (!row) return null;
    return toLoadedCredential(input, row);
  }

  async findAuthorizedIntegrationCredential(input: {
    actor: GitLabCredentialActor;
  }): Promise<GitLabAuthorizedIntegrationCredentialLookup> {
    if (!this.env.HYPERDRIVE) return { status: 'database_not_configured' };
    if (input.actor.orgId !== undefined && !isValidGitLabOrgId(input.actor.orgId)) {
      return { status: 'invalid_org_id' };
    }

    const db = this.getDb();
    const [row] = (await buildFindAuthorizedGitLabIntegrationCredentialQuery(
      db,
      input.actor
    )) as unknown as FindGitLabCredentialRow[];
    if (!row) return { status: 'no_integration_found' };
    const loaded = toLoadedCredential(
      {
        actor: input.actor,
        selector: { credential: 'integration', integrationId: row.id },
      },
      row
    );
    return { status: 'found', ...loaded };
  }

  async findProjectCredentialCandidateIntegrationIds(input: {
    actor: GitLabCredentialActor;
    integrationIds: string[];
    authorizedIntegrations?: AuthorizedGitLabIntegration[];
  }): Promise<string[]> {
    const requestedIds = [...new Set(input.integrationIds)];
    if (requestedIds.length === 0) return [];
    if (input.actor.orgId !== undefined && !isValidGitLabOrgId(input.actor.orgId)) {
      return [];
    }
    if (!this.env.HYPERDRIVE) {
      throw new Error('GitLab credential database is unavailable');
    }

    const db = this.getDb();
    const requested = new Set(requestedIds);
    const authorized = new Set<string>();
    for (const integration of input.authorizedIntegrations ?? []) {
      if (requested.has(integration.integrationId)) authorized.add(integration.integrationId);
    }
    const unverifiedIds = requestedIds.filter(id => !authorized.has(id));
    if (unverifiedIds.length > 0) {
      const rows = await buildAuthorizedGitLabIntegrationQuery(db, input.actor, unverifiedIds);
      for (const row of rows) authorized.add(row.id);
    }
    if (authorized.size === 0) return [];

    const rows = await buildProjectCredentialCandidateIntegrationIdsQuery(db, [...authorized]);
    return rows
      .map(row => row.integrationId)
      .filter((integrationId): integrationId is string => integrationId !== null);
  }

  async verifyFence(fence: GitLabCredentialFence): Promise<boolean> {
    const db = this.getDb();
    if (fence.credentialTable === 'oauth') {
      const rows = await db
        .select({ id: platform_oauth_credentials.id })
        .from(platform_oauth_credentials)
        .where(and(...buildGitLabOAuthFenceConditions(db, fence)))
        .limit(1);
      return rows.length === 1;
    }
    const rows = await db
      .select({ id: platform_access_token_credentials.id })
      .from(platform_access_token_credentials)
      .where(and(...buildGitLabAccessTokenFenceConditions(db, fence)))
      .limit(1);
    return rows.length === 1;
  }

  async markUsed(fence: GitLabCredentialFence, at: string, staleBefore?: string): Promise<boolean> {
    const db = this.getDb();
    if (fence.credentialTable === 'oauth') {
      const conditions = buildGitLabOAuthFenceConditions(db, fence);
      if (staleBefore !== undefined) {
        conditions.push(
          or(
            isNull(platform_oauth_credentials.last_used_at),
            lte(platform_oauth_credentials.last_used_at, staleBefore)
          ) ?? sql`FALSE`
        );
      }
      const updated = await db
        .update(platform_oauth_credentials)
        .set({ last_used_at: at })
        .where(and(...conditions))
        .returning({ id: platform_oauth_credentials.id });
      return updated.length === 1;
    }

    const conditions = buildGitLabAccessTokenFenceConditions(db, fence);
    if (staleBefore !== undefined) {
      conditions.push(
        or(
          isNull(platform_access_token_credentials.last_used_at),
          lte(platform_access_token_credentials.last_used_at, staleBefore)
        ) ?? sql`FALSE`
      );
    }
    const updated = await db
      .update(platform_access_token_credentials)
      .set({ last_used_at: at })
      .where(and(...conditions))
      .returning({ id: platform_access_token_credentials.id });
    return updated.length === 1;
  }

  async hasProjectCredentialCandidates(input: {
    actor: GitLabLookupParams;
    integrationId: string;
    authorizedIntegration?: AuthorizedGitLabIntegration;
  }): Promise<boolean> {
    let integration: AuthorizedGitLabIntegration;
    if (
      input.authorizedIntegration &&
      input.authorizedIntegration.integrationId === input.integrationId
    ) {
      integration = input.authorizedIntegration;
    } else {
      const lookedUp = await this.lookupService.findGitLabIntegration(
        input.actor,
        input.integrationId
      );
      if (!lookedUp.success) {
        if (lookedUp.reason === 'database_not_configured') {
          throw new Error('GitLab credential database is unavailable');
        }
        return false;
      }
      integration = lookedUp;
    }
    const rows = await this.getDb()
      .select({ id: platform_access_token_credentials.id })
      .from(platform_access_token_credentials)
      .where(
        and(
          eq(platform_access_token_credentials.platform_integration_id, integration.integrationId),
          eq(platform_access_token_credentials.provider_credential_type, 'project_access_token')
        )
      )
      .limit(1);
    return rows.length > 0;
  }

  private getDb(): WorkerDb {
    if (!this.env.HYPERDRIVE) throw new Error('Hyperdrive not configured');
    return getWorkerDb(this.env.HYPERDRIVE.connectionString, { statement_timeout: 10_000 });
  }
}
