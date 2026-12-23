import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { eq, inArray, sql } from 'drizzle-orm';
import { createDrizzleClient } from '@kilocode/db/client';
import {
  cloud_agent_environment_vars,
  cloud_agent_environments,
  cloud_agent_worktrees,
  kilocode_users,
  operation_ledgers,
  organization_memberships,
  organizations,
} from '@kilocode/db/schema';
import {
  listHostedEnvironmentSummaries,
  loadHostedEnvironmentForSession,
} from '@kilocode/cloud-agent-profile';
import { appRouter } from '../../src/router.js';
import type { Env, TRPCContext } from '../../src/types.js';

const connectionString = process.env.POSTGRES_URL;
if (
  !connectionString ||
  !['localhost', '127.0.0.1', '[::1]'].includes(new URL(connectionString).hostname)
) {
  throw new Error('Hosted environment catalog tests require a migrated local test database');
}
const client = createDrizzleClient({ connectionString, ssl: false });
const userA = `oauth/catalog-a-${randomUUID()}`;
const userB = `oauth/catalog-b-${randomUUID()}`;
const orgActive = randomUUID();
const orgDeleted = randomUUID();

async function insertEnvironment(input: {
  owner: { type: 'user'; id: string } | { type: 'organization'; id: string };
  repositories?: Array<{ platform: 'github'; repoFullName: string }>;
  repoFullName?: string;
  name?: string;
  draft?: boolean;
  revision?: number;
  commands?: string[];
  allocation?: string | null;
  egressMode?: 'allowlist' | null;
  egressAllowlist?: string[] | null;
}) {
  const [environment] = await client.db
    .insert(cloud_agent_environments)
    .values({
      ...(input.owner.type === 'user'
        ? { owned_by_user_id: input.owner.id }
        : { owned_by_organization_id: input.owner.id }),
      name: input.name ?? `Environment ${randomUUID()}`,
      ...(input.repositories === undefined
        ? { platform: 'github' as const, repo_full_name: input.repoFullName ?? 'acme/widgets' }
        : { repositories: input.repositories }),
      commands: input.commands ?? [],
      sandbox_allocation: input.allocation ?? null,
      egress_mode: input.egressMode ?? null,
      egress_allowlist: input.egressAllowlist ?? null,
      configuration_revision: input.revision ?? 1,
      is_draft: input.draft ?? false,
    })
    .returning({ id: cloud_agent_environments.id });
  if (environment === undefined) throw new Error('Environment insert failed');
  return environment.id;
}

async function insertVariable(environmentId: string, key: string, value: string, secret: boolean) {
  await client.db.insert(cloud_agent_environment_vars).values({
    environment_id: environmentId,
    key,
    value,
    delivery: 'env',
    is_secret: secret,
  });
}

function catalogContext(userId: string): TRPCContext {
  return {
    userId,
    authToken: 'authenticated-user-token',
    request: new Request('https://worker.test/trpc/listHostedWorkspaceEnvironments'),
    env: {
      HYPERDRIVE: { connectionString },
      GIT_TOKEN_SERVICE: {
        authorizeCloudAgentGitHubRepo: async () => ({ success: true }),
      },
    } as unknown as Env,
  } as TRPCContext;
}

function hostedCreateInput(input: {
  environment: { id: string; configurationRevision: number };
  repository?: { type: 'github'; repo: string } | { type: 'git'; url: string };
  additionalRepositoryIds?: number[];
}) {
  return {
    operationKey: randomUUID(),
    clientProvenance: 'agent-manager' as const,
    repository: input.repository ?? { type: 'github' as const, repo: 'acme/widgets' },
    environment: input.environment,
    ...(input.additionalRepositoryIds
      ? { additionalRepositoryIds: input.additionalRepositoryIds }
      : {}),
    agent: { mode: 'code' as const, model: 'anthropic/claude-sonnet-4' },
  };
}

async function clearRows() {
  const userIds = [userA, userB];
  await client.db
    .delete(cloud_agent_worktrees)
    .where(inArray(cloud_agent_worktrees.kilo_user_id, userIds));
  await client.db
    .delete(cloud_agent_environments)
    .where(inArray(cloud_agent_environments.owned_by_user_id, userIds));
  await client.db
    .delete(cloud_agent_environments)
    .where(inArray(cloud_agent_environments.owned_by_organization_id, [orgActive, orgDeleted]));
  await client.db
    .delete(organization_memberships)
    .where(inArray(organization_memberships.kilo_user_id, userIds));
  await client.db.delete(operation_ledgers).where(inArray(operation_ledgers.kilo_user_id, userIds));
}

beforeAll(async () => {
  await clearRows();
  await client.db.insert(kilocode_users).values([
    {
      id: userA,
      google_user_email: `${randomUUID()}@example.test`,
      google_user_name: 'Catalog A',
      google_user_image_url: '',
      stripe_customer_id: '',
    },
    {
      id: userB,
      google_user_email: `${randomUUID()}@example.test`,
      google_user_name: 'Catalog B',
      google_user_image_url: '',
      stripe_customer_id: '',
    },
  ]);
  await client.db.insert(organizations).values([
    { id: orgActive, name: 'Active catalog org' },
    { id: orgDeleted, name: 'Deleted catalog org', deleted_at: new Date().toISOString() },
  ]);
});

beforeEach(async () => {
  await clearRows();
});

afterAll(async () => {
  await clearRows();
  await client.db
    .delete(organization_memberships)
    .where(inArray(organization_memberships.kilo_user_id, [userA, userB]));
  await client.db.delete(organizations).where(inArray(organizations.id, [orgActive, orgDeleted]));
  await client.db.delete(kilocode_users).where(inArray(kilocode_users.id, [userA, userB]));
  await client.pool.end();
});

describe('hosted workspace environment catalog', () => {
  it('lists personal compatible environments with display-safe projection and zero compute rows', async () => {
    const compatibleId = await insertEnvironment({
      owner: { type: 'user', id: userA },
      name: 'Build environment',
      repositories: [
        { platform: 'github', repoFullName: 'acme/widgets' },
        { platform: 'github', repoFullName: 'acme/api' },
      ],
      revision: 4,
      commands: ['echo "secret-command"'],
      allocation: 'cloudflare-containers-standard-4',
      egressMode: 'allowlist',
      egressAllowlist: ['secret.internal.example'],
    });
    await insertVariable(compatibleId, 'API_TOKEN', 'super-secret-value', true);
    await insertVariable(compatibleId, 'PUBLIC_FLAG', 'plain-value', false);
    await insertEnvironment({
      owner: { type: 'user', id: userA },
      name: 'Draft environment',
      repoFullName: 'acme/widgets',
      draft: true,
    });
    await insertEnvironment({
      owner: { type: 'user', id: userA },
      name: 'Other repository environment',
      repoFullName: 'acme/other',
    });
    await insertEnvironment({
      owner: { type: 'user', id: userB },
      name: 'Foreign environment',
      repoFullName: 'acme/widgets',
    });
    await insertEnvironment({
      owner: { type: 'organization', id: orgActive },
      name: 'Organization environment',
      repoFullName: 'acme/widgets',
    });

    const caller = appRouter.createCaller(catalogContext(userA));
    const result = await caller.listHostedWorkspaceEnvironments({
      repository: { type: 'github', repo: 'acme/widgets' },
    });

    expect(result).toEqual({
      hostedEnvironmentsVersion: 1,
      environments: [
        {
          id: compatibleId,
          name: 'Build environment',
          description: null,
          configurationRevision: 4,
          repositories: [
            { platform: 'github', repoFullName: 'acme/widgets' },
            { platform: 'github', repoFullName: 'acme/api' },
          ],
        },
      ],
    });
    const body = JSON.stringify(result);
    for (const forbidden of [
      'super-secret-value',
      'plain-value',
      'secret-command',
      'secret.internal.example',
      'cloudflare-containers-standard-4',
      'API_TOKEN',
      'PUBLIC_FLAG',
    ]) {
      expect(body).not.toContain(forbidden);
    }

    const [worktreeCount] = await client.db
      .select({ count: sql<number>`count(*)::int` })
      .from(cloud_agent_worktrees)
      .where(eq(cloud_agent_worktrees.kilo_user_id, userA));
    const [ledgerCount] = await client.db
      .select({ count: sql<number>`count(*)::int` })
      .from(operation_ledgers)
      .where(eq(operation_ledgers.kilo_user_id, userA));
    expect(worktreeCount?.count).toBe(0);
    expect(ledgerCount?.count).toBe(0);
  });

  it('lists an organization catalog only for its active published environments after membership check', async () => {
    const orgEnvironmentId = await insertEnvironment({
      owner: { type: 'organization', id: orgActive },
      name: 'Org build environment',
      repoFullName: 'acme/widgets',
      revision: 2,
    });
    await insertEnvironment({
      owner: { type: 'organization', id: orgActive },
      name: 'Org draft environment',
      repositories: [{ platform: 'github', repoFullName: 'acme/widgets' }],
      draft: true,
    });
    await insertEnvironment({
      owner: { type: 'organization', id: orgDeleted },
      name: 'Deleted org environment',
      repoFullName: 'acme/widgets',
    });
    await insertEnvironment({
      owner: { type: 'user', id: userA },
      name: 'Personal environment',
      repoFullName: 'acme/widgets',
    });

    const caller = appRouter.createCaller(catalogContext(userA));
    await expect(
      caller.listHostedWorkspaceEnvironments({
        kilocodeOrganizationId: orgActive,
        repository: { type: 'github', repo: 'acme/widgets' },
      })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });

    await client.db.insert(organization_memberships).values({
      organization_id: orgActive,
      kilo_user_id: userA,
      role: 'owner',
    });
    const result = await caller.listHostedWorkspaceEnvironments({
      kilocodeOrganizationId: orgActive,
      repository: { type: 'github', repo: 'acme/widgets' },
    });
    expect(result).toEqual({
      hostedEnvironmentsVersion: 1,
      environments: [
        {
          id: orgEnvironmentId,
          name: 'Org build environment',
          description: null,
          configurationRevision: 2,
          repositories: [{ platform: 'github', repoFullName: 'acme/widgets' }],
        },
      ],
    });
  });

  it('pages compatible environment summaries deterministically', async () => {
    for (const name of ['Alpha', 'Bravo', 'Charlie']) {
      await insertEnvironment({
        owner: { type: 'user', id: userA },
        name,
        repositories: [{ platform: 'github', repoFullName: 'acme/widgets' }],
      });
    }
    const repository = { platform: 'github' as const, repoFullName: 'acme/widgets' };
    const first = await listHostedEnvironmentSummaries(client.db, {
      owner: { type: 'user', id: userA },
      repository,
      limit: 2,
      offset: 0,
    });
    expect(first.environments.map(environment => environment.name)).toEqual(['Alpha', 'Bravo']);
    expect(first.hasMore).toBe(true);
    const second = await listHostedEnvironmentSummaries(client.db, {
      owner: { type: 'user', id: userA },
      repository,
      limit: 2,
      offset: 2,
    });
    expect(second.environments.map(environment => environment.name)).toEqual(['Charlie']);
    expect(second.hasMore).toBe(false);
  });

  it('distinguishes owned matches from draft, incompatible, foreign and revoked selections', async () => {
    const ownedId = await insertEnvironment({
      owner: { type: 'user', id: userA },
      name: 'Owned',
      repositories: [
        { platform: 'github', repoFullName: 'acme/widgets' },
        { platform: 'github', repoFullName: 'acme/api' },
      ],
      revision: 7,
    });
    const draftId = await insertEnvironment({
      owner: { type: 'user', id: userA },
      name: 'Draft',
      repoFullName: 'acme/widgets',
      draft: true,
    });
    const foreignId = await insertEnvironment({
      owner: { type: 'user', id: userB },
      name: 'Foreign',
      repoFullName: 'acme/widgets',
    });
    const deletedOrgEnvironmentId = await insertEnvironment({
      owner: { type: 'organization', id: orgDeleted },
      name: 'Deleted org',
      repoFullName: 'acme/widgets',
    });

    const resolve = (environmentId: string, owner = { type: 'user' as const, id: userA }) =>
      loadHostedEnvironmentForSession(client.db, {
        owner,
        repository: { platform: 'github', repoFullName: 'acme/widgets' },
        environmentId,
      });

    const match = await resolve(ownedId);
    expect(match.status).toBe('match');
    if (match.status === 'match') {
      expect(match.environment.reference).toMatchObject({
        environmentId: ownedId,
        owner: { type: 'user', id: userA },
        configurationRevision: 7,
      });
      expect(
        match.environment.reference.repositories?.map(repository => repository.repoFullName)
      ).toEqual(['acme/widgets', 'acme/api']);
    }

    await expect(resolve(draftId)).resolves.toEqual({ status: 'draft' });
    await expect(
      loadHostedEnvironmentForSession(client.db, {
        owner: { type: 'user', id: userA },
        repository: { platform: 'github', repoFullName: 'acme/other' },
        environmentId: ownedId,
      })
    ).resolves.toEqual({ status: 'incompatible' });
    await expect(resolve(foreignId)).resolves.toEqual({ status: 'foreign' });
    await expect(
      resolve(deletedOrgEnvironmentId, { type: 'organization', id: orgDeleted })
    ).resolves.toEqual({ status: 'revoked' });
    await expect(resolve(randomUUID())).resolves.toEqual({ status: 'revoked' });
  });

  it('rejects typed environment selection failures through the real router before admitting an intent', async () => {
    const ownedId = await insertEnvironment({
      owner: { type: 'user', id: userA },
      name: 'Owned environment',
      repositories: [{ platform: 'github', repoFullName: 'acme/widgets' }],
      revision: 4,
    });
    const draftId = await insertEnvironment({
      owner: { type: 'user', id: userA },
      name: 'Draft environment',
      repositories: [{ platform: 'github', repoFullName: 'acme/widgets' }],
      draft: true,
    });
    const otherRepositoryId = await insertEnvironment({
      owner: { type: 'user', id: userA },
      name: 'Other repository environment',
      repositories: [{ platform: 'github', repoFullName: 'acme/other' }],
    });
    const foreignId = await insertEnvironment({
      owner: { type: 'user', id: userB },
      name: 'Foreign environment',
      repositories: [{ platform: 'github', repoFullName: 'acme/widgets' }],
    });
    const caller = appRouter.createCaller(catalogContext(userA));

    await expect(
      caller.createHostedWorkspace(
        hostedCreateInput({ environment: { id: ownedId, configurationRevision: 3 } })
      )
    ).rejects.toMatchObject({
      code: 'CONFLICT',
      message: 'hosted_workspace_environment_stale',
    });
    await expect(
      caller.createHostedWorkspace(
        hostedCreateInput({ environment: { id: draftId, configurationRevision: 1 } })
      )
    ).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: 'hosted_workspace_environment_draft',
    });
    await expect(
      caller.createHostedWorkspace(
        hostedCreateInput({ environment: { id: foreignId, configurationRevision: 1 } })
      )
    ).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'hosted_workspace_environment_foreign',
    });
    await expect(
      caller.createHostedWorkspace(
        hostedCreateInput({ environment: { id: randomUUID(), configurationRevision: 1 } })
      )
    ).rejects.toMatchObject({
      code: 'NOT_FOUND',
      message: 'hosted_workspace_environment_revoked',
    });
    await expect(
      caller.createHostedWorkspace(
        hostedCreateInput({ environment: { id: otherRepositoryId, configurationRevision: 1 } })
      )
    ).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: 'hosted_workspace_environment_incompatible',
    });
    await expect(
      caller.createHostedWorkspace(
        hostedCreateInput({
          environment: { id: ownedId, configurationRevision: 4 },
          repository: { type: 'git', url: 'https://git.example.com/acme/widgets.git' },
        })
      )
    ).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: 'hosted_workspace_environment_unsupported',
    });
    await expect(
      caller.createHostedWorkspace(
        hostedCreateInput({
          environment: { id: ownedId, configurationRevision: 4 },
          additionalRepositoryIds: [7],
        })
      )
    ).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: 'hosted_workspace_environment_repository_conflict',
    });

    const [ledgerCount] = await client.db
      .select({ count: sql<number>`count(*)::int` })
      .from(operation_ledgers)
      .where(eq(operation_ledgers.kilo_user_id, userA));
    expect(ledgerCount?.count).toBe(0);
  });
});
