import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDrizzleClient, getWorkerDb, pg } from '@kilocode/db/client';
import {
  agent_configs,
  kilocode_users,
  platform_access_token_credentials,
  platform_integrations,
  platform_oauth_credentials,
} from '@kilocode/db/schema';
import { and, eq } from 'drizzle-orm';
import {
  DrizzleGitLabCredentialStore,
  buildFindAuthorizedGitLabIntegrationCredentialQuery,
  buildFindGitLabCredentialQuery,
  buildGitLabAccessTokenFenceConditions,
  buildGitLabOAuthFenceConditions,
  buildProjectCredentialCandidateIntegrationIdsQuery,
} from './gitlab-credential-store.js';
import type { GitLabCredentialFence } from './gitlab-credential-service.js';
import type { AuthorizedGitLabIntegration } from './gitlab-lookup-service.js';

const databaseUrl = process.env.GITHUB_IDENTITY_TEST_POSTGRES_URL;
const now = '2026-07-13T12:00:00.000Z';
const staleBefore = '2026-07-13T11:55:00.000Z';
const queryOrgId = '123e4567-e89b-12d3-a456-426614174030';
const queryIntegrationId = '123e4567-e89b-12d3-a456-426614174031';

describe('GitLab credential find query shape and query count', () => {
  const db = getWorkerDb('');
  const personalActor = { userId: 'user-1' };
  const orgActor = { userId: 'member-1', orgId: queryOrgId };

  function queryFor(input: Parameters<typeof buildFindGitLabCredentialQuery>[1]) {
    return buildFindGitLabCredentialQuery(db, input).toSQL();
  }

  it('merges project-exact credential and selected-project lookups for a personal safe-integer project id', () => {
    const query = queryFor({
      actor: personalActor,
      selector: { credential: 'project-exact', integrationId: queryIntegrationId, projectId: '42' },
    });

    expect(query.sql).toContain('left join "platform_access_token_credentials"');
    expect(query.sql).toContain(
      '"platform_access_token_credentials"."provider_credential_type" = $'
    );
    expect(query.params).toContain('project_access_token');
    expect(query.sql).toContain('"platform_access_token_credentials"."provider_resource_id" = $');
    expect(query.params).toContain('42');
    expect(query.sql).toContain('left join "agent_configs"');
    expect(query.sql).toContain('COALESCE(');
    expect(query.sql).toContain('selected_repository_ids');
    expect(query.sql).toContain('"agent_configs"."owned_by_user_id" =');
    expect(query.sql).toContain('"platform_integrations"."owned_by_user_id" =');
    expect(query.sql).not.toContain('"platform_oauth_credentials"');
    expect(query.params).toContain(personalActor.userId);
  });

  it('keeps organization authorization and enables the selected-project join for organization ownership', () => {
    const query = queryFor({
      actor: orgActor,
      selector: { credential: 'project-exact', integrationId: queryIntegrationId, projectId: '42' },
    });

    expect(query.sql).toContain('"platform_integrations"."owned_by_organization_id" = $');
    expect(query.sql).toContain('::uuid');
    expect(query.sql).toContain('"organizations"."deleted_at" is null');
    expect(query.sql).toContain('"organization_memberships"."id" is not null');
    expect(query.sql).toContain('"agent_configs"."owned_by_organization_id" =');
    expect(query.sql).toContain('left join "agent_configs"');
    expect(query.params).toContain(queryOrgId);
    expect(query.params).toContain(orgActor.userId);
  });

  it('skips the agent_configs join for project-exact reads without a safe-integer project id', () => {
    const query = queryFor({
      actor: personalActor,
      selector: {
        credential: 'project-exact',
        integrationId: queryIntegrationId,
        projectId: '9007199254740993',
      },
    });

    expect(query.sql).toContain('left join "platform_access_token_credentials"');
    expect(query.sql).not.toContain('"agent_configs"');
    expect(query.sql).not.toContain('selected_repository_ids');
  });

  it('skips the agent_configs join for workflow-grant project-exact reads', () => {
    const query = queryFor({
      actor: personalActor,
      selector: { credential: 'project-exact', integrationId: queryIntegrationId, projectId: '42' },
      workflowGrantId: '123e4567-e89b-12d3-a456-426614174032',
    });

    expect(query.sql).toContain('left join "platform_access_token_credentials"');
    expect(query.sql).not.toContain('"agent_configs"');
    expect(query.sql).not.toContain('selected_repository_ids');
  });

  it('conditionally joins OAuth and integration-level PAT credentials for integration reads', () => {
    const query = queryFor({
      actor: personalActor,
      selector: { credential: 'integration', integrationId: queryIntegrationId },
    });

    expect(query.sql).toContain('left join "platform_oauth_credentials"');
    expect(query.sql).toContain('left join "platform_access_token_credentials"');
    expect(query.sql).toContain('"platform_integrations"."integration_type" = $');
    expect(query.sql).toContain('"platform_integrations"."integration_type" <> $');
    expect(query.sql).toContain(
      '"platform_access_token_credentials"."provider_resource_id" is null'
    );
    expect(query.params).toContain('oauth');
    expect(query.sql).not.toContain('"agent_configs"');
  });

  it('merges authorized integration selection with credential reads in one query', () => {
    const query = buildFindAuthorizedGitLabIntegrationCredentialQuery(db, personalActor).toSQL();

    expect(query.sql).toContain('from "platform_integrations"');
    expect(query.sql).toContain('left join "platform_oauth_credentials"');
    expect(query.sql).toContain('left join "platform_access_token_credentials"');
    expect(query.sql).toContain('"platform_integrations"."owned_by_user_id" =');
    expect(query.sql).not.toMatch(/"platform_integrations"."id" = \$\d+/);
    expect(query.sql).toContain('limit');
    expect(query.params).toContain(personalActor.userId);
    expect(query.params).toContain('gitlab');
  });

  it('builds one distinct batched project candidate query', () => {
    const query = buildProjectCredentialCandidateIntegrationIdsQuery(db, [
      queryIntegrationId,
    ]).toSQL();

    expect(query.sql).toMatch(
      /^select distinct "platform_integration_id" from "platform_access_token_credentials"/
    );
    expect(query.sql).toContain('"platform_access_token_credentials"."platform_integration_id" in');
    expect(query.sql).toContain('"platform_access_token_credentials"."provider_credential_type" =');
    expect(query.params).toContain(queryIntegrationId);
    expect(query.params).toContain('project_access_token');
  });

  it('executes exactly one query per findCredential call and validates before opening a pool', async () => {
    const executedSql: string[] = [];
    const connectSpy = vi.spyOn(pg.Pool.prototype, 'connect').mockImplementation(((
      callback?: unknown
    ) => {
      const client = {
        query: (config: unknown, values: unknown, queryCallback: unknown) => {
          let callback = queryCallback;
          if (typeof values === 'function') {
            callback = values;
          }
          executedSql.push(
            typeof config === 'string'
              ? config
              : ((config as { text?: string; name?: string }).text ?? '')
          );
          const result = { rows: [], fields: [], command: 'SELECT', rowCount: 0, oid: 0 };
          if (typeof callback === 'function') {
            (callback as (error: unknown, result: unknown) => void)(null, result);
            return undefined;
          }
          return Promise.resolve(result);
        },
        release: () => {},
        on: () => {},
        once: () => {},
        removeListener: () => {},
      };
      if (typeof callback === 'function') {
        (callback as (error: unknown, client: unknown, release: () => void) => void)(
          null,
          client,
          () => {}
        );
        return undefined;
      }
      return Promise.resolve(client);
    }) as never);

    try {
      const store = new DrizzleGitLabCredentialStore({
        HYPERDRIVE: { connectionString: '' },
      } as never);
      const inputs: Array<Parameters<typeof buildFindGitLabCredentialQuery>[1]> = [
        {
          actor: personalActor,
          selector: {
            credential: 'project-exact',
            integrationId: queryIntegrationId,
            projectId: '42',
          },
        },
        {
          actor: orgActor,
          selector: {
            credential: 'project-exact',
            integrationId: queryIntegrationId,
            projectId: '42',
          },
        },
        {
          actor: personalActor,
          selector: {
            credential: 'project-exact',
            integrationId: queryIntegrationId,
            projectId: '9007199254740993',
          },
        },
        {
          actor: personalActor,
          selector: {
            credential: 'project-exact',
            integrationId: queryIntegrationId,
            projectId: '42',
          },
          workflowGrantId: '123e4567-e89b-12d3-a456-426614174032',
        },
        {
          actor: personalActor,
          selector: { credential: 'integration', integrationId: queryIntegrationId },
        },
        {
          actor: orgActor,
          selector: { credential: 'integration', integrationId: queryIntegrationId },
        },
      ];

      for (const input of inputs) {
        executedSql.length = 0;
        await expect(store.findCredential(input)).resolves.toBeNull();
        expect(executedSql).toHaveLength(1);
      }

      executedSql.length = 0;
      await expect(
        store.findCredential({
          actor: { userId: 'user-1', orgId: 'not-a-uuid' },
          selector: { credential: 'integration', integrationId: queryIntegrationId },
        })
      ).resolves.toBeNull();
      expect(executedSql).toHaveLength(0);

      const unconfigured = new DrizzleGitLabCredentialStore({} as never);
      await expect(
        unconfigured.findCredential({
          actor: personalActor,
          selector: { credential: 'integration', integrationId: queryIntegrationId },
        })
      ).rejects.toThrow(new Error('GitLab credential database is unavailable'));
      expect(executedSql).toHaveLength(0);
    } finally {
      connectSpy.mockRestore();
    }
  });
});

describe('GitLab credential fence SQL guards', () => {
  const db = getWorkerDb('postgres://query-builder');
  const orgId = '123e4567-e89b-12d3-a456-426614174030';
  const integrationId = '123e4567-e89b-12d3-a456-426614174031';
  const credentialId = '123e4567-e89b-12d3-a456-426614174032';
  const configId = '123e4567-e89b-12d3-a456-426614174033';
  const grantId = '123e4567-e89b-12d3-a456-426614174034';
  const grantBinding = {
    grant_id: grantId,
    subject_user_id: 'user-1',
    organization_id: null,
    provider_account_id: '77',
    config_id: configId,
    config_revision: 1,
    projects: {
      '42': {
        credential_id: credentialId,
        credential_version: 1,
        token_digest: 'a'.repeat(64),
      },
    },
  };

  it('fences OAuth verifyFence and markUsed against revoked credentials, blocked users, and deleted orgs', () => {
    const orgQuery = db
      .select({ id: platform_oauth_credentials.id })
      .from(platform_oauth_credentials)
      .where(
        and(
          ...buildGitLabOAuthFenceConditions(db, {
            credentialTable: 'oauth',
            integrationId,
            credentialId,
            credentialVersion: 2,
            actor: { userId: 'member-1', orgId },
          })
        )
      )
      .toSQL();

    expect(orgQuery.sql).toContain('"platform_oauth_credentials"."revoked_at" is null');
    expect(orgQuery.sql).toContain('"platform_integrations"."suspended_at" is null');
    expect(orgQuery.sql).toContain('"platform_integrations"."auth_invalid_at" is null');
    expect(orgQuery.sql).toContain('"platform_integrations"."owned_by_user_id" is null');
    expect(orgQuery.sql).toContain('"organizations"."deleted_at" is null');
    expect(orgQuery.sql).toContain('"organization_memberships"');
    expect(orgQuery.sql).toContain('"kilocode_users"."blocked_at" is null');
    expect(orgQuery.sql).toContain('"kilocode_users"."blocked_reason" is null');
    expect(orgQuery.params).toContain('member-1');
    expect(orgQuery.params).toContain(orgId);
  });

  it('fences non-workflow PAT and unenrolled fallback credentials against blocked users, deleted orgs, and dual-owned rows', () => {
    const patQuery = db
      .select({ id: platform_access_token_credentials.id })
      .from(platform_access_token_credentials)
      .where(
        and(
          ...buildGitLabAccessTokenFenceConditions(db, {
            credentialTable: 'access-token',
            integrationId,
            credentialId,
            credentialVersion: 1,
            actor: { userId: 'member-1', orgId },
          })
        )
      )
      .toSQL();

    expect(patQuery.sql).toContain('"platform_integrations"."owned_by_user_id" is null');
    expect(patQuery.sql).toContain('"platform_integrations"."suspended_at" is null');
    expect(patQuery.sql).toContain('"platform_integrations"."auth_invalid_at" is null');
    expect(patQuery.sql).toContain('"organizations"."deleted_at" is null');
    expect(patQuery.sql).toContain('"organization_memberships"');
    expect(patQuery.sql).toContain('"kilocode_users"."blocked_at" is null');
    expect(patQuery.sql).toContain('"kilocode_users"."blocked_reason" is null');

    const unenrolledOrgQuery = db
      .select({ id: platform_access_token_credentials.id })
      .from(platform_access_token_credentials)
      .where(
        and(
          ...buildGitLabAccessTokenFenceConditions(db, {
            credentialTable: 'access-token',
            integrationId,
            credentialId,
            credentialVersion: 1,
            actor: { userId: 'member-1', orgId },
            unenrolledFallback: {
              projectId: '42',
              ownerUserId: null,
              ownerOrgId: orgId,
              providerAccountId: '77',
            },
          })
        )
      )
      .toSQL();

    expect(unenrolledOrgQuery.sql).toContain('"platform_integrations"."owned_by_user_id" is null');
    expect(unenrolledOrgQuery.sql).toContain('"organizations"."deleted_at" is null');
    expect(unenrolledOrgQuery.sql).toContain('"organization_memberships"');
    expect(unenrolledOrgQuery.sql).toContain('"kilocode_users"."blocked_at" is null');
    expect(unenrolledOrgQuery.sql).toContain('"kilocode_users"."blocked_reason" is null');
    expect(unenrolledOrgQuery.sql).toContain('"platform_integrations"."platform_account_id" =');
    expect(unenrolledOrgQuery.params).toContain('77');

    const unenrolledNoAccountQuery = db
      .select({ id: platform_access_token_credentials.id })
      .from(platform_access_token_credentials)
      .where(
        and(
          ...buildGitLabAccessTokenFenceConditions(db, {
            credentialTable: 'access-token',
            integrationId,
            credentialId,
            credentialVersion: 1,
            actor: { userId: 'user-1' },
            unenrolledFallback: {
              projectId: '42',
              ownerUserId: 'user-1',
              ownerOrgId: null,
              providerAccountId: null,
            },
          })
        )
      )
      .toSQL();

    expect(unenrolledNoAccountQuery.sql).toContain(
      '"platform_integrations"."platform_account_id" is null'
    );

    const workflowPersonalQuery = db
      .select({ id: platform_access_token_credentials.id })
      .from(platform_access_token_credentials)
      .where(
        and(
          ...buildGitLabAccessTokenFenceConditions(db, {
            credentialTable: 'access-token',
            integrationId,
            credentialId,
            credentialVersion: 1,
            actor: { userId: 'user-1' },
            workflow: {
              ciphertext: 'enc',
              binding: {
                grant_id: grantId,
                subject_user_id: 'user-1',
                organization_id: null,
                provider_account_id: '77',
                config_id: configId,
                config_revision: 1,
                projects: {},
              },
            },
          })
        )
      )
      .toSQL();

    expect(workflowPersonalQuery.sql).toContain(
      '"platform_integrations"."owned_by_organization_id" is null'
    );
    expect(workflowPersonalQuery.sql).toContain('"platform_integrations"."suspended_at" is null');
    expect(workflowPersonalQuery.sql).toContain(
      '"platform_integrations"."auth_invalid_at" is null'
    );

    const enrollmentLiveQuery = db
      .select({ id: platform_access_token_credentials.id })
      .from(platform_access_token_credentials)
      .where(
        and(
          ...buildGitLabAccessTokenFenceConditions(db, {
            credentialTable: 'access-token',
            integrationId,
            credentialId,
            credentialVersion: 1,
            actor: { userId: 'user-1' },
            enrollmentRead: {
              projectId: '42',
              ownerUserId: 'user-1',
              ownerOrgId: null,
              providerAccountId: '77',
              binding: grantBinding,
            },
          })
        )
      )
      .toSQL();

    expect(enrollmentLiveQuery.sql).toContain('"platform_integrations"."metadata"');
    expect(enrollmentLiveQuery.sql).toContain('selected_repository_ids');
    expect(enrollmentLiveQuery.sql).toContain('"platform_integrations"."suspended_at" is null');
    expect(enrollmentLiveQuery.sql).toContain('::jsonb');
    expect(enrollmentLiveQuery.sql).not.toContain('::int');
    expect(enrollmentLiveQuery.params).toContain(JSON.stringify(grantBinding));
    expect(enrollmentLiveQuery.params).toContain('uts_forge_grant');

    const enrollmentRetiredQuery = db
      .select({ id: platform_access_token_credentials.id })
      .from(platform_access_token_credentials)
      .where(
        and(
          ...buildGitLabAccessTokenFenceConditions(db, {
            credentialTable: 'access-token',
            integrationId,
            credentialId,
            credentialVersion: 1,
            actor: { userId: 'user-1' },
            enrollmentRead: {
              projectId: '42',
              ownerUserId: 'user-1',
              ownerOrgId: null,
              providerAccountId: '77',
              binding: null,
            },
          })
        )
      )
      .toSQL();

    expect(enrollmentRetiredQuery.sql).toContain("'null'::jsonb");
    expect(enrollmentRetiredQuery.sql).toContain('"platform_integrations"."metadata"');
    expect(enrollmentRetiredQuery.sql).not.toContain('jsonb_typeof');
    expect(enrollmentRetiredQuery.params).toContain('uts_forge_grant');

    const projectExactAbsentQuery = db
      .select({ id: platform_access_token_credentials.id })
      .from(platform_access_token_credentials)
      .where(
        and(
          ...buildGitLabAccessTokenFenceConditions(db, {
            credentialTable: 'access-token',
            integrationId,
            credentialId,
            credentialVersion: 1,
            actor: { userId: 'user-1' },
            projectExactForgeGrant: { providerAccountId: '77', binding: null },
          })
        )
      )
      .toSQL();

    expect(projectExactAbsentQuery.sql).toContain(
      '"platform_integrations"."platform_account_id" ='
    );
    expect(projectExactAbsentQuery.params).toContain('77');
    expect(projectExactAbsentQuery.sql).toContain('COALESCE');
    expect(projectExactAbsentQuery.sql).toContain('"platform_integrations"."metadata"');
    expect(projectExactAbsentQuery.params).toContain('uts_forge_grant');
    expect(projectExactAbsentQuery.params).not.toContain(JSON.stringify(grantBinding));

    const projectExactLiveQuery = db
      .select({ id: platform_access_token_credentials.id })
      .from(platform_access_token_credentials)
      .where(
        and(
          ...buildGitLabAccessTokenFenceConditions(db, {
            credentialTable: 'access-token',
            integrationId,
            credentialId,
            credentialVersion: 1,
            actor: { userId: 'user-1' },
            projectExactForgeGrant: { providerAccountId: '77', binding: grantBinding },
          })
        )
      )
      .toSQL();

    expect(projectExactLiveQuery.sql).toContain('"platform_integrations"."platform_account_id" =');
    expect(projectExactLiveQuery.params).toContain('77');
    expect(projectExactLiveQuery.sql).toContain('"platform_integrations"."metadata"');
    expect(projectExactLiveQuery.sql).toContain('::jsonb');
    expect(projectExactLiveQuery.params).toContain(JSON.stringify(grantBinding));
    expect(projectExactLiveQuery.params).toContain('uts_forge_grant');
  });
});

describe('DrizzleGitLabCredentialStore authorized integration reuse', () => {
  const actor = { userId: 'user-1' };
  const authorizedIntegration: AuthorizedGitLabIntegration = {
    integrationId: 'integration-1',
    integrationType: 'oauth',
    accountId: '42',
    accountLogin: 'octocat',
    metadata: {
      gitlab_instance_url: 'https://gitlab.example.com',
      uts_forge_grant: { grant_id: 'grant-1' },
    } as AuthorizedGitLabIntegration['metadata'],
  };
  const credentialRow = {
    id: authorizedIntegration.integrationId,
    integration_type: authorizedIntegration.integrationType,
    platform_account_id: authorizedIntegration.accountId,
    platform_account_login: authorizedIntegration.accountLogin,
    metadata: authorizedIntegration.metadata,
    oauthCredential: { id: 'credential-1' },
  };

  function createStore(row: Record<string, unknown> | null = credentialRow) {
    const store = new DrizzleGitLabCredentialStore({
      HYPERDRIVE: { connectionString: 'postgres://unit-test' },
    } as never);
    const query = () => {
      const builder = {
        leftJoin: () => builder,
        innerJoin: () => builder,
        where: () => builder,
        limit: async () => (row ? [row] : []),
      };
      return builder;
    };
    const fakeDb = {
      select: () => ({
        from: query,
      }),
    };
    (
      store as unknown as {
        getDb: () => typeof fakeDb;
      }
    ).getDb = () => fakeDb;
    const findGitLabIntegration = vi
      .fn()
      .mockResolvedValue({ success: true, ...authorizedIntegration });
    (
      store as unknown as {
        lookupService: { findGitLabIntegration: typeof findGitLabIntegration };
      }
    ).lookupService.findGitLabIntegration = findGitLabIntegration;
    return { store, findGitLabIntegration };
  }

  it('uses the merged credential query without re-running the integration lookup when a matching snapshot is provided', async () => {
    const { store, findGitLabIntegration } = createStore();

    const loaded = await store.findCredential({
      actor,
      selector: { credential: 'integration', integrationId: authorizedIntegration.integrationId },
      authorizedIntegration,
    });

    expect(findGitLabIntegration).not.toHaveBeenCalled();
    expect(loaded?.parent).toMatchObject({
      integrationId: authorizedIntegration.integrationId,
      integrationType: 'oauth',
      providerBaseUrl: 'https://gitlab.example.com',
      providerSubjectId: '42',
      providerSubjectLogin: 'octocat',
    });
  });

  it('does not run a separate integration lookup when no snapshot or a mismatched integrationId is provided', async () => {
    const { store, findGitLabIntegration } = createStore();

    const withoutSnapshot = await store.findCredential({
      actor,
      selector: { credential: 'integration', integrationId: authorizedIntegration.integrationId },
    });
    expect(findGitLabIntegration).not.toHaveBeenCalled();
    expect(withoutSnapshot?.parent.integrationId).toBe(authorizedIntegration.integrationId);

    const mismatched = await store.findCredential({
      actor,
      selector: { credential: 'integration', integrationId: 'other-integration' },
      authorizedIntegration,
    });
    expect(findGitLabIntegration).not.toHaveBeenCalled();
    expect(mismatched?.parent.integrationId).toBe(authorizedIntegration.integrationId);
  });

  it('reuses the snapshot for project candidate checks only when the integrationId matches', async () => {
    const { store, findGitLabIntegration } = createStore(null);

    await expect(
      store.hasProjectCredentialCandidates({
        actor,
        integrationId: authorizedIntegration.integrationId,
        authorizedIntegration,
      })
    ).resolves.toBe(false);
    expect(findGitLabIntegration).not.toHaveBeenCalled();

    await expect(
      store.hasProjectCredentialCandidates({
        actor,
        integrationId: 'other-integration',
        authorizedIntegration,
      })
    ).resolves.toBe(false);
    expect(findGitLabIntegration).toHaveBeenCalledTimes(1);

    await expect(
      store.hasProjectCredentialCandidates({
        actor,
        integrationId: authorizedIntegration.integrationId,
      })
    ).resolves.toBe(false);
    expect(findGitLabIntegration).toHaveBeenCalledTimes(2);
  });

  it('reads the authorized integration credential in one merged query', async () => {
    const { store, findGitLabIntegration } = createStore();

    const loaded = await store.findAuthorizedIntegrationCredential({ actor });

    expect(loaded).toMatchObject({
      status: 'found',
      parent: {
        integrationId: authorizedIntegration.integrationId,
        integrationType: 'oauth',
        providerBaseUrl: 'https://gitlab.example.com',
      },
      credential: { id: 'credential-1' },
    });
    expect(findGitLabIntegration).not.toHaveBeenCalled();
  });

  it('returns validation and lookup failures for the combined read without opening a pool', async () => {
    const unconfigured = new DrizzleGitLabCredentialStore({} as never);
    await expect(unconfigured.findAuthorizedIntegrationCredential({ actor })).resolves.toEqual({
      status: 'database_not_configured',
    });

    const { store } = createStore(null);
    await expect(
      store.findAuthorizedIntegrationCredential({
        actor: { userId: 'user-1', orgId: 'not-a-uuid' },
      })
    ).resolves.toEqual({ status: 'invalid_org_id' });
    await expect(store.findAuthorizedIntegrationCredential({ actor })).resolves.toEqual({
      status: 'no_integration_found',
    });
  });

  it('queries batched project candidates on one handle and authorizes unverified ids', async () => {
    let authQueryCount = 0;
    let candidateQueryCount = 0;
    let getDbCount = 0;
    let candidateRows = [{ integrationId: 'verified' }];
    const candidateQueryInput = vi.fn();
    const fakeDb = {
      select: vi.fn(() => {
        authQueryCount += 1;
        return {
          from: () => {
            const builder = {
              leftJoin: () => builder,
              innerJoin: () => builder,
              where: async () => [{ id: 'unverified-authorized' }],
            };
            return builder;
          },
        };
      }),
      selectDistinct: vi.fn(() => {
        candidateQueryCount += 1;
        return {
          from: () => ({
            where: async (condition: unknown) => {
              candidateQueryInput(condition);
              return candidateRows;
            },
          }),
        };
      }),
    };
    const store = new DrizzleGitLabCredentialStore({
      HYPERDRIVE: { connectionString: 'postgres://unit-test' },
    } as never);
    (
      store as unknown as {
        getDb: () => typeof fakeDb;
      }
    ).getDb = () => {
      getDbCount += 1;
      return fakeDb;
    };
    const verified: AuthorizedGitLabIntegration = {
      ...authorizedIntegration,
      integrationId: 'verified',
    };

    await expect(
      store.findProjectCredentialCandidateIntegrationIds({
        actor,
        integrationIds: ['verified'],
        authorizedIntegrations: [verified],
      })
    ).resolves.toEqual(['verified']);
    expect(authQueryCount).toBe(0);
    expect(candidateQueryCount).toBe(1);
    expect(getDbCount).toBe(1);

    candidateRows = [{ integrationId: 'verified' }, { integrationId: 'unverified-authorized' }];
    await expect(
      store.findProjectCredentialCandidateIntegrationIds({
        actor,
        integrationIds: ['verified', 'unverified'],
        authorizedIntegrations: [verified],
      })
    ).resolves.toEqual(['verified', 'unverified-authorized']);
    expect(authQueryCount).toBe(1);
    expect(candidateQueryCount).toBe(2);
    expect(candidateQueryInput).toHaveBeenCalledTimes(2);
    expect(getDbCount).toBe(2);

    await expect(
      store.findProjectCredentialCandidateIntegrationIds({
        actor: { userId: 'user-1', orgId: 'not-a-uuid' },
        integrationIds: ['verified'],
      })
    ).resolves.toEqual([]);
    expect(candidateQueryCount).toBe(2);
  });
});

/*
 * The last-use fence of an unenrolled GitLab release: the final conditional update must still see
 * no grant key on the integration and an enabled reviewer selecting the project, so an enrollment
 * or deselection that commits after the initial read updates zero rows.
 */
describe.skipIf(!databaseUrl)('GitLab credential last-use fence', () => {
  const ownerId = `gitlab-store-owner-${randomUUID()}`;
  const integrationId = randomUUID();
  const credentialId = randomUUID();
  const configId = randomUUID();
  let database: ReturnType<typeof createDrizzleClient>;
  let store: DrizzleGitLabCredentialStore;

  function fence(projectId = '42'): GitLabCredentialFence {
    return {
      credentialTable: 'access-token',
      integrationId,
      credentialId,
      credentialVersion: 1,
      actor: { userId: ownerId },
      unenrolledFallback: {
        projectId,
        ownerUserId: ownerId,
        ownerOrgId: null,
        providerAccountId: '101',
      },
    };
  }

  async function setSelection(repositoryIds: Array<number | string>) {
    await database.db
      .update(agent_configs)
      .set({
        config: { repository_selection_mode: 'selected', selected_repository_ids: repositoryIds },
      })
      .where(eq(agent_configs.id, configId));
  }

  beforeAll(async () => {
    if (!databaseUrl) throw new Error('A local test database is required');
    database = createDrizzleClient({ connectionString: databaseUrl });
    await database.db.insert(kilocode_users).values({
      id: ownerId,
      google_user_email: `${ownerId}@example.com`,
      google_user_name: 'Synthetic GitLab owner',
      google_user_image_url: '',
      stripe_customer_id: 'synthetic',
    });
    await database.db.insert(platform_integrations).values({
      id: integrationId,
      owned_by_user_id: ownerId,
      platform: 'gitlab',
      integration_type: 'oauth',
      integration_status: 'active',
      platform_account_id: '101',
      platform_account_login: 'fixture-login',
      metadata: { gitlab_instance_url: 'https://gitlab.com' },
    });
    await database.db.insert(platform_access_token_credentials).values({
      id: credentialId,
      platform_integration_id: integrationId,
      token_encrypted: 'opaque-envelope',
      provider_credential_type: 'project_access_token',
      provider_resource_id: '42',
      provider_base_url: 'https://gitlab.com',
      credential_version: 1,
    });
    await database.db.insert(agent_configs).values({
      id: configId,
      owned_by_user_id: ownerId,
      agent_type: 'code_review',
      platform: 'gitlab',
      created_by: ownerId,
      is_enabled: true,
      config: { repository_selection_mode: 'selected', selected_repository_ids: [42] },
    });
    store = new DrizzleGitLabCredentialStore({
      HYPERDRIVE: { connectionString: databaseUrl },
    } as never);
  });

  beforeEach(async () => {
    await database.db
      .update(platform_integrations)
      .set({
        metadata: { gitlab_instance_url: 'https://gitlab.com' },
        platform_account_id: '101',
      })
      .where(eq(platform_integrations.id, integrationId));
    await setSelection([42]);
    await database.db
      .update(platform_access_token_credentials)
      .set({ last_used_at: null })
      .where(eq(platform_access_token_credentials.id, credentialId));
  });

  afterAll(async () => {
    if (!database) return;
    await database.db
      .delete(platform_integrations)
      .where(eq(platform_integrations.id, integrationId));
    await database.db.delete(agent_configs).where(eq(agent_configs.id, configId));
    await database.db.delete(kilocode_users).where(eq(kilocode_users.id, ownerId));
    await database.pool.end();
  });

  it('updates the credential while the integration is unenrolled and the project is selected', async () => {
    await expect(store.verifyFence(fence())).resolves.toBe(true);
    await expect(store.markUsed(fence(), now, staleBefore)).resolves.toBe(true);
    await database.db
      .update(platform_access_token_credentials)
      .set({ last_used_at: null })
      .where(eq(platform_access_token_credentials.id, credentialId));
    await expect(store.markUsed(fence('42'), now, staleBefore)).resolves.toBe(true);
  });

  it('updates zero rows for a fresh last_used_at timestamp', async () => {
    await database.db
      .update(platform_access_token_credentials)
      .set({ last_used_at: '2026-07-13T11:58:00.000Z' })
      .where(eq(platform_access_token_credentials.id, credentialId));

    await expect(store.verifyFence(fence())).resolves.toBe(true);
    await expect(store.markUsed(fence(), now, staleBefore)).resolves.toBe(false);
  });

  it('updates zero rows once an enrollment writes the grant key', async () => {
    await database.db
      .update(platform_integrations)
      .set({
        metadata: {
          gitlab_instance_url: 'https://gitlab.com',
          uts_forge_grant: { grant_id: randomUUID() },
        },
      })
      .where(eq(platform_integrations.id, integrationId));

    await expect(store.verifyFence(fence())).resolves.toBe(false);
    await expect(store.markUsed(fence(), now, staleBefore)).resolves.toBe(false);
  });

  it('updates zero rows once a credential replacement tombstones the grant key', async () => {
    await database.db
      .update(platform_integrations)
      .set({ metadata: { gitlab_instance_url: 'https://gitlab.com', uts_forge_grant: null } })
      .where(eq(platform_integrations.id, integrationId));

    await expect(store.verifyFence(fence())).resolves.toBe(false);
    await expect(store.markUsed(fence(), now, staleBefore)).resolves.toBe(false);
  });

  it('updates zero rows once the project is deselected', async () => {
    await setSelection([43]);

    await expect(store.verifyFence(fence())).resolves.toBe(false);
    await expect(store.markUsed(fence(), now, staleBefore)).resolves.toBe(false);
  });

  it('updates zero rows once the integration switches provider account id', async () => {
    await database.db
      .update(platform_integrations)
      .set({ platform_account_id: '102' })
      .where(eq(platform_integrations.id, integrationId));

    await expect(store.verifyFence(fence())).resolves.toBe(false);
    await expect(store.markUsed(fence(), now, staleBefore)).resolves.toBe(false);
  });
});
