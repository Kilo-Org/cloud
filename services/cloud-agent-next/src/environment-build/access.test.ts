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

function dbWithMembershipRole(role: string | undefined): WorkerDb {
  return {
    select: () => ({
      from: () => ({
        where: () => ({
          limit: async () => (role === undefined ? [] : [{ role }]),
        }),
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

it('restricts personal environment access to the owner', async () => {
  const owner = { type: 'user', id: 'actor' } as const;
  await expect(environmentActorAccess({} as WorkerDb, owner, 'actor')).resolves.toBe('manage');
  await expect(environmentActorAccess({} as WorkerDb, owner, 'other')).resolves.toBe('none');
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
