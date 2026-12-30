import { afterEach, describe, expect, it } from '@jest/globals';
import type { User } from '@kilocode/db/schema';
import type { CloudAgentAuthority } from '@kilocode/worker-utils/cloud-agent-authority';
import { cleanupDbForTest } from '@kilocode/web-shared/lib/drizzle';
import {
  createCallerFactory,
  createTRPCRouter,
  type TRPCContext,
} from '@kilocode/web-shared/lib/trpc/init';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { cloudEnvironmentsRouter } from './cloud-environments-router';

const createCaller = createCallerFactory(
  createTRPCRouter({ cloudEnvironments: cloudEnvironmentsRouter })
);
const USER_ID = 'oauth/github|scoped-environment-owner';
const PARENT_SESSION_ID = 'workspace_9a345678-1234-4234-9234-123456789abc';
const REPOSITORY = { platform: 'github' as const, fullName: 'acme/widgets' };

function authorityFor(organizationId: string | null): CloudAgentAuthority {
  return {
    version: 1,
    ownerId: USER_ID,
    parentSessionId: PARENT_SESSION_ID,
    organizationId,
    authorizationId: '6a345678-1234-4234-9234-123456789abc',
    expiresAt: Math.floor(Date.now() / 1000) + 3600,
  };
}

function callerFor(user: User, cloudAgentAuthority?: CloudAgentAuthority) {
  return createCaller({
    user,
    cloudAgentAuthority,
    headersList: new Headers({ authorization: 'Bearer scoped-token' }),
  } as TRPCContext);
}

function signedCallerFor(
  user: User,
  scope:
    | { signedOrganizationId: string }
    | { utsSignedOrganizationId: string }
    | { utsPersonalScopeOnly: true }
) {
  return createCaller({
    user,
    headersList: new Headers({ authorization: 'Bearer scoped-token' }),
    ...scope,
  } as TRPCContext);
}

afterEach(cleanupDbForTest);

describe('scoped cloud environment listing', () => {
  it('lists the signed organization and returns secret-free summaries', async () => {
    const user = await insertTestUser({ id: USER_ID });
    const organization = await createTestOrganization('Scoped environment org', user.id, 0);
    const { id } = await callerFor(user).cloudEnvironments.create({
      organizationId: organization.id,
      name: 'shared',
      repository: REPOSITORY,
      plainVars: { PUBLIC_VALUE: 'visible-value' },
      secrets: { SECRET_TOKEN: 'must-not-leak' },
      commands: ['pnpm install'],
    });

    const summaries = await callerFor(user, authorityFor(organization.id)).cloudEnvironments.list({
      organizationId: organization.id,
      repository: REPOSITORY,
    });

    expect(summaries.map(summary => summary.id)).toEqual([id]);
    expect(summaries[0]).toMatchObject({
      name: 'shared',
      repoFullName: REPOSITORY.fullName,
      plainVarCount: 1,
      secretCount: 1,
      commandCount: 1,
    });
    expect(summaries[0]).not.toHaveProperty('secrets');
    expect(summaries[0]).not.toHaveProperty('plainVars');
    expect(summaries[0]).not.toHaveProperty('secretKeys');
    expect(JSON.stringify(summaries)).not.toContain('must-not-leak');
    expect(JSON.stringify(summaries)).not.toContain('SECRET_TOKEN');
  });

  it('denies another organization even when the owner belongs to both', async () => {
    const user = await insertTestUser({ id: USER_ID });
    const organization = await createTestOrganization('Scoped environment A', user.id, 0);
    const otherOrganization = await createTestOrganization('Scoped environment B', user.id, 0);

    await expect(
      callerFor(user, authorityFor(organization.id)).cloudEnvironments.list({
        organizationId: otherOrganization.id,
        repository: REPOSITORY,
      })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(
      callerFor(user, authorityFor(organization.id)).cloudEnvironments.list({
        repository: REPOSITORY,
      })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  it('denies personal authority injecting an organization scope', async () => {
    const user = await insertTestUser({ id: USER_ID });
    const organization = await createTestOrganization('Scoped environment C', user.id, 0);
    await callerFor(user).cloudEnvironments.create({
      name: 'personal',
      repository: REPOSITORY,
    });

    await expect(
      callerFor(user, authorityFor(null)).cloudEnvironments.list({ repository: REPOSITORY })
    ).resolves.toMatchObject([{ name: 'personal', repoFullName: REPOSITORY.fullName }]);
    await expect(
      callerFor(user, authorityFor(null)).cloudEnvironments.list({
        organizationId: organization.id,
        repository: REPOSITORY,
      })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });
});

const ORGANIZATION_ID = '77777777-7777-4777-8777-777777777777';
const OTHER_ORGANIZATION_ID = '88888888-8888-4888-8888-888888888888';
const ENVIRONMENT_ID = '99999999-9999-4999-8999-999999999999';
const RUN_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

type ScopedCredential = { signedOrganizationId: string } | { utsSignedOrganizationId: string };

const SCOPED_CREDENTIALS: [string, ScopedCredential][] = [
  ['signedOrganizationId', { signedOrganizationId: ORGANIZATION_ID }],
  ['utsSignedOrganizationId', { utsSignedOrganizationId: ORGANIZATION_ID }],
];

describe('signed organization scope enforcement', () => {
  it.each(SCOPED_CREDENTIALS)(
    'rejects an omitted organization across cloudEnvironments procedures for %s',
    async (_name, scope) => {
      const user = await insertTestUser({ id: USER_ID });
      const caller = signedCallerFor(user, scope).cloudEnvironments;

      const calls: Array<() => Promise<unknown>> = [
        () => caller.list({ repository: REPOSITORY }),
        () => caller.listAll({}),
        () => caller.get({ environmentId: ENVIRONMENT_ID }),
        () => caller.create({ name: 'omitted', repository: REPOSITORY }),
        () => caller.update({ environmentId: ENVIRONMENT_ID, name: 'omitted' }),
        () => caller.delete({ environmentId: ENVIRONMENT_ID }),
        () => caller.buildStatus({ environmentId: ENVIRONMENT_ID }),
        () => caller.buildStatuses({ environmentIds: [ENVIRONMENT_ID] }),
        () =>
          caller.build({
            environmentId: ENVIRONMENT_ID,
            expectedRevision: 1,
            requestId: RUN_ID,
          }),
        () => caller.buildLogs({ environmentId: ENVIRONMENT_ID, buildId: RUN_ID }),
        () => caller.cancelBuild({ environmentId: ENVIRONMENT_ID, buildId: RUN_ID }),
      ];

      for (const call of calls) {
        await expect(call()).rejects.toMatchObject({
          code: 'FORBIDDEN',
          message: 'Organization does not match the credential',
        });
      }
    }
  );

  it.each(SCOPED_CREDENTIALS)(
    'rejects an omitted organization across setupRuns procedures for %s',
    async (_name, scope) => {
      const user = await insertTestUser({ id: USER_ID });
      const setupRuns = signedCallerFor(user, scope).cloudEnvironments.setupRuns;

      const calls: Array<() => Promise<unknown>> = [
        () => setupRuns.isEnabled({}),
        () => setupRuns.start({ repositories: [REPOSITORY], model: 'test-model' }),
        () => setupRuns.get({ runId: RUN_ID }),
        () => setupRuns.getCompact({ runId: RUN_ID }),
        () => setupRuns.getBySession({ cloudAgentSessionId: 'session-id' }),
        () => setupRuns.getBySessionCompact({ cloudAgentSessionId: 'session-id' }),
        () => setupRuns.getBySessionWithCompact({ cloudAgentSessionId: 'session-id' }),
        () => setupRuns.listForEnvironment({ environmentId: ENVIRONMENT_ID }),
        () => setupRuns.listForEnvironmentCompact({ environmentId: ENVIRONMENT_ID }),
        () => setupRuns.listForEnvironmentWithCompact({ environmentId: ENVIRONMENT_ID }),
        () => setupRuns.listOpen({}),
        () => setupRuns.resolveSecretRequests({ runId: RUN_ID, skipped: [] }),
        () => setupRuns.resolveNetworkRequests({ runId: RUN_ID, approved: [], declined: [] }),
        () => setupRuns.publish({ runId: RUN_ID }),
        () => setupRuns.revert({ runId: RUN_ID }),
        () => setupRuns.cancel({ runId: RUN_ID }),
        () => setupRuns.resume({ runId: RUN_ID }),
        () => setupRuns.buildSnapshot({ runId: RUN_ID }),
      ];

      for (const call of calls) {
        await expect(call()).rejects.toMatchObject({
          code: 'FORBIDDEN',
          message: 'Organization does not match the credential',
        });
      }
    }
  );

  it('rejects a different organization than the signed credential', async () => {
    const user = await insertTestUser({ id: USER_ID });
    const caller = signedCallerFor(user, {
      signedOrganizationId: ORGANIZATION_ID,
    }).cloudEnvironments;

    await expect(
      caller.list({ organizationId: OTHER_ORGANIZATION_ID, repository: REPOSITORY })
    ).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'Organization does not match the credential',
    });
    await expect(
      caller.setupRuns.isEnabled({ organizationId: OTHER_ORGANIZATION_ID })
    ).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'Organization does not match the credential',
    });
  });

  it('allows a matching signed credential to access its organization', async () => {
    const user = await insertTestUser({ id: USER_ID });
    const organization = await createTestOrganization('Signed credential org', user.id, 0);
    const { id } = await callerFor(user).cloudEnvironments.create({
      organizationId: organization.id,
      name: 'signed',
      repository: REPOSITORY,
    });

    const summaries = await signedCallerFor(user, {
      signedOrganizationId: organization.id,
    }).cloudEnvironments.list({
      organizationId: organization.id,
      repository: REPOSITORY,
    });

    expect(summaries.map(summary => summary.id)).toEqual([id]);
  });

  it('requires a personal-only delegated credential to omit the organization', async () => {
    const user = await insertTestUser({ id: USER_ID });
    const organization = await createTestOrganization('Personal-only org', user.id, 0);
    const caller = signedCallerFor(user, { utsPersonalScopeOnly: true }).cloudEnvironments;

    await expect(
      caller.list({ organizationId: organization.id, repository: REPOSITORY })
    ).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'Organization does not match the credential',
    });
    await expect(caller.list({ repository: REPOSITORY })).resolves.toEqual([]);
    await expect(
      caller.setupRuns.isEnabled({ organizationId: organization.id })
    ).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'Organization does not match the credential',
    });
    await expect(caller.setupRuns.isEnabled({})).resolves.toEqual({
      enabled: true,
      canStart: true,
    });
  });
});
