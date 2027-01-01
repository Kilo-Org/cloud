import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { expect, it } from 'vitest';
import { environmentActorAccess, resolveBuilderGitSource } from './access.js';
import type { WorkerDb } from '@kilocode/db/client';
import type { GitTokenService } from '../types.js';
import type { EnvironmentScope } from './reference.js';

const orgId = '11111111-1111-4111-8111-111111111111';
const repository = { platform: 'github', repoFullName: 'acme/tools' } as const;
const reference: EnvironmentScope = {
  environmentId: '22222222-2222-4222-8222-222222222222',
  owner: { type: 'organization', id: orgId },
  configurationRevision: 1,
  repository,
};

const member = { identity: repository, repoFullName: repository.repoFullName, leaf: 'tools' };

function dbWithMembershipRole(
  role: string | undefined,
  captured?: { join?: SQL; where?: SQL }
): WorkerDb {
  return {
    select: () => ({
      from: () => ({
        innerJoin: (_table: unknown, condition: SQL) => {
          if (captured !== undefined) captured.join = condition;
          return {
            where: (where: SQL) => {
              if (captured !== undefined) captured.where = where;
              return {
                limit: async () => (role === undefined ? [] : [{ role }]),
              };
            },
          };
        },
      }),
    }),
  } as unknown as WorkerDb;
}

it.each([
  { role: 'owner', access: 'manage' },
  { role: 'admin', access: 'manage' },
  { role: 'member', access: 'read' },
  { role: 'billing_manager', access: 'read' },
  { role: undefined, access: 'none' },
] as const)(
  'derives organization environment access from the shared role authority ($role)',
  async ({ role, access }) => {
    await expect(
      environmentActorAccess(
        dbWithMembershipRole(role),
        { type: 'organization', id: orgId },
        'actor'
      )
    ).resolves.toBe(access);
  }
);

it('scopes organization role lookups to live organizations and active service accounts', async () => {
  const captured: { join?: SQL; where?: SQL } = {};
  await expect(
    environmentActorAccess(
      dbWithMembershipRole('member', captured),
      { type: 'organization', id: orgId },
      'actor'
    )
  ).resolves.toBe('read');
  if (captured.join === undefined || captured.where === undefined) {
    throw new Error('Expected a live organization join and a membership predicate');
  }
  const dialect = new PgDialect();
  const joinSql = dialect.sqlToQuery(captured.join).sql;
  const whereSql = dialect.sqlToQuery(captured.where).sql;
  expect(joinSql).toMatch(/organizations.*deleted_at.*is null/i);
  expect(whereSql).toMatch(/organization_service_accounts/);
  expect(whereSql).toMatch(/status.*<>.*'active'/i);
  expect(whereSql).toMatch(/deleted_at.*is not null/i);
});

function dbWithUser(userId: string | undefined, onQuery?: () => void): WorkerDb {
  return {
    select: () => ({
      from: () => ({
        where: () => ({
          limit: async () => {
            onQuery?.();
            return userId === undefined ? [] : [{ id: userId }];
          },
        }),
      }),
    }),
  } as unknown as WorkerDb;
}

it('restricts personal environment access to an existing owner row', async () => {
  const owner = { type: 'user', id: 'actor' } as const;
  let queries = 0;
  await expect(
    environmentActorAccess(
      dbWithUser('actor', () => {
        queries += 1;
      }),
      owner,
      'actor'
    )
  ).resolves.toBe('manage');
  expect(queries).toBe(1);
  await expect(environmentActorAccess(dbWithUser(undefined), owner, 'actor')).resolves.toBe('none');
  let nonOwnerQueries = 0;
  await expect(
    environmentActorAccess(
      dbWithUser(undefined, () => {
        nonOwnerQueries += 1;
      }),
      owner,
      'other'
    )
  ).resolves.toBe('none');
  expect(nonOwnerQueries).toBe(0);
});

function envWith(getCloudAgentAuthForRepo: GitTokenService['getCloudAgentAuthForRepo']) {
  const unexpected = async () => {
    throw new Error('Unexpected Git token service call');
  };
  return {
    GIT_TOKEN_SERVICE: {
      getCloudAgentAuthForRepo,
      getTokenForRepo: unexpected,
      getTokenForRepositoryId: unexpected,
      getToken: unexpected,
      getRepositoryToken: unexpected,
      getTokenForIntegration: unexpected,
      issueGitHubSessionCapability: unexpected,
      redeemGitHubSessionCapability: unexpected,
      getGitLabToken: unexpected,
      issueGitLabSessionCapability: unexpected,
      redeemGitLabSessionCapability: unexpected,
    },
  } satisfies { GIT_TOKEN_SERVICE: GitTokenService };
}

it.each([
  { rejectionProvenance: 'ambiguous_eligible_installations', reason: 'unavailable' },
  { rejectionProvenance: 'managed_lookup_miss', reason: 'repository_unauthorized' },
] as const)(
  'retries a GitHub lookup only when more than one installation is eligible ($rejectionProvenance)',
  async ({ rejectionProvenance, reason }) => {
    const env = envWith(async () => ({
      success: false,
      reason: 'no_installation_found',
      rejectionProvenance,
    }));
    await expect(
      resolveBuilderGitSource(env, { reference, member, actorUserId: 'fixture-actor' })
    ).resolves.toEqual({ ok: false, reason });
  }
);

it.each([
  { ownedByOrganizationId: null, source: 'installation', allowed: false },
  {
    ownedByOrganizationId: '33333333-3333-4333-8333-333333333333',
    source: 'installation',
    allowed: false,
  },
  { ownedByOrganizationId: orgId, source: 'user', allowed: false },
  { ownedByOrganizationId: orgId, source: 'installation', allowed: true },
] as const)(
  'checks GitHub installation provenance ($source, $ownedByOrganizationId)',
  async ({ ownedByOrganizationId, source, allowed }) => {
    const env = envWith(async () => ({
      success: true,
      githubToken: 'fixture-token',
      installationId: '123',
      accountLogin: 'acme',
      appType: 'standard',
      gitAuthor: { name: 'builder', email: 'builder@example.test' },
      source,
      ownedByOrganizationId,
    }));
    const result = await resolveBuilderGitSource(env, {
      reference,
      member,
      actorUserId: 'fixture-actor',
    });
    expect(result).toEqual(
      allowed
        ? {
            ok: true,
            git: {
              url: 'https://github.com/acme/tools.git',
              token: 'fixture-token',
              platform: 'github',
            },
          }
        : { ok: false, reason: 'repository_unauthorized' }
    );
  }
);
