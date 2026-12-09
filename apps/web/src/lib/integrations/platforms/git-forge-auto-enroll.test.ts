import { randomUUID } from 'node:crypto';
import { jest as jestGlobals } from '@jest/globals';
import {
  agent_configs,
  bitbucket_code_review_grants,
  organization_memberships,
  organizations,
  platform_integrations,
} from '@kilocode/db/schema';
import { BITBUCKET_CODE_REVIEW_SCOPES } from '@kilocode/uts-contracts';
import { buildBitbucketOrganizationCredentialLockKey } from '@kilocode/worker-utils/bitbucket-workspace-access-token';
import { and, eq, sql } from 'drizzle-orm';
import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  addUserToOrganization,
  createOrganization,
} from '@kilocode/web-shared/lib/organizations/organizations';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import type * as GitForgeGrants from './git-forge-grants';
import {
  BITBUCKET_WORKSPACE_GRANT_ID_KEY,
  BITBUCKET_WORKSPACE_GRANT_SUBJECT_KEY,
  disconnectBitbucketWorkspaceAccessToken,
} from './bitbucket/workspace-access-token-credentials';
import { enrollBitbucketCodeReviewGrant } from './bitbucket/code-review-grant';
import {
  enrollUnenrolledGitForgeGrants,
  isGitForgeAutoEnrollCandidate,
  scheduleGitForgeAutoEnroll,
  type GitForgeAutoEnrollCounts,
} from './git-forge-auto-enroll';

const BITBUCKET_WORKSPACE_SCOPE = 'git-token-service:bitbucket.workspace-access-token';
const BITBUCKET_CODE_REVIEW_SCOPE = Object.values(BITBUCKET_CODE_REVIEW_SCOPES)[0];
const ORPHANS_KEY = 'git-forge-auto-enroll:orphans';

const mockCreateGrant = jestGlobals.fn<typeof GitForgeGrants.createGitForgeGrant>();
const mockRetireWorkspaceGrant =
  jestGlobals.fn<typeof GitForgeGrants.retireBitbucketWorkspaceAccessTokenGrant>();
const mockEndCodeReviewGrant =
  jestGlobals.fn<typeof GitForgeGrants.endBitbucketCodeReviewWorkflowGrant>();
const mockRedisSet =
  jestGlobals.fn<(key: string, value: string, options: unknown) => Promise<'OK' | null>>();
const mockRedisGet = jestGlobals.fn<(key: string) => Promise<string | null>>();
const mockHset =
  jestGlobals.fn<(key: string, kv: Record<string, string>) => Promise<number>>();
const mockExpire = jestGlobals.fn<(key: string, seconds: number) => Promise<number>>();
const mockHkeys = jestGlobals.fn<(key: string) => Promise<string[]>>();
const mockHget = jestGlobals.fn<(key: string, field: string) => Promise<string | null>>();
const mockHdel = jestGlobals.fn<(key: string, field: string) => Promise<number>>();
const mockGetRedis = jestGlobals.fn<() => Promise<unknown>>();

const redisClient = {
  set: mockRedisSet,
  get: mockRedisGet,
  hset: mockHset,
  expire: mockExpire,
  hkeys: mockHkeys,
  hget: mockHget,
  hdel: mockHdel,
};

jest.mock('./git-forge-grants', () => ({
  ...jest.requireActual('./git-forge-grants'),
  createGitForgeGrant: (
    headers: Headers,
    userId: string,
    request: { scopes: string[]; org?: string }
  ) => mockCreateGrant(headers, userId, request),
  retireBitbucketWorkspaceAccessTokenGrant: (grantId: string, organizationId: string) =>
    mockRetireWorkspaceGrant(grantId, organizationId),
  endBitbucketCodeReviewWorkflowGrant: (grantId: string, organizationId: string) =>
    mockEndCodeReviewGrant(grantId, organizationId),
}));

jest.mock('@kilocode/web-shared/lib/redis', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/redis'),
  getDeferredRedisClient: () => mockGetRedis(),
}));

const EMPTY: GitForgeAutoEnrollCounts = { enrolled: 0, skipped: 0, failed: 0, denied: 0 };
const headers = () => new Headers({ cookie: 'kilo-web=fixture-session' });

beforeEach(() => {
  jest.resetAllMocks();
  delete process.env.UTS_FORGE_GRANT_AUTO_ENROLL;
  mockGetRedis.mockResolvedValue(redisClient);
  mockCreateGrant.mockResolvedValue({ kind: 'created', grantId: randomUUID() });
  mockRedisSet.mockResolvedValue('OK');
  mockRedisGet.mockResolvedValue(null);
  mockHkeys.mockResolvedValue([]);
  mockHget.mockResolvedValue(null);
  mockHset.mockResolvedValue(1);
  mockExpire.mockResolvedValue(1);
  mockHdel.mockResolvedValue(1);
  mockRetireWorkspaceGrant.mockResolvedValue(undefined);
  mockEndCodeReviewGrant.mockResolvedValue(undefined);
});

async function workspaceFixture(input?: { ownerUserId?: string; organizationId?: string }) {
  const manager = input?.ownerUserId ? { id: input.ownerUserId } : await insertTestUser();
  const organizationId =
    input?.organizationId ??
    (await createTestOrganization('Auto enroll workspace', manager.id, 0)).id;
  const workspaceUuid = randomUUID();
  const [integration] = await db
    .insert(platform_integrations)
    .values({
      owned_by_organization_id: organizationId,
      owned_by_user_id: null,
      created_by_user_id: manager.id,
      platform: 'bitbucket',
      integration_type: 'workspace_access_token',
      platform_account_id: workspaceUuid,
      platform_account_login: 'acme',
      integration_status: 'active',
      metadata: { displayName: 'Acme' },
    })
    .returning({ id: platform_integrations.id });
  return { manager, organizationId, workspaceUuid, integrationId: integration.id };
}

async function codeReviewFixture(input?: { ownerUserId?: string; organizationId?: string }) {
  const manager = input?.ownerUserId ? { id: input.ownerUserId } : await insertTestUser();
  const organizationId =
    input?.organizationId ??
    (await createTestOrganization('Auto enroll code review', manager.id, 0)).id;
  const workspaceUuid = randomUUID();
  const [integration] = await db
    .insert(platform_integrations)
    .values({
      owned_by_organization_id: organizationId,
      owned_by_user_id: null,
      created_by_user_id: manager.id,
      platform: 'bitbucket',
      integration_type: 'workspace_access_token',
      platform_account_id: workspaceUuid,
      platform_account_login: 'acme',
      integration_status: 'active',
      metadata: { displayName: 'Acme' },
    })
    .returning({ id: platform_integrations.id });
  const [config] = await db
    .insert(agent_configs)
    .values({
      owned_by_organization_id: organizationId,
      agent_type: 'code_review',
      platform: 'bitbucket',
      created_by: manager.id,
      is_enabled: true,
      config: {},
    })
    .returning({ id: agent_configs.id });
  return {
    manager,
    organizationId,
    workspaceUuid,
    integrationId: integration.id,
    configId: config.id,
  };
}

async function storedMetadata(integrationId: string): Promise<unknown> {
  const [row] = await db
    .select({ metadata: platform_integrations.metadata })
    .from(platform_integrations)
    .where(eq(platform_integrations.id, integrationId));
  return row.metadata;
}

function windowSet(userId: string) {
  return [`git-forge-auto-enroll:${userId}`, '1', { nx: true, ex: 300 }];
}

describe('isGitForgeAutoEnrollCandidate', () => {
  it('admits only a UTS browser session while the deployment switch is on', () => {
    expect(isGitForgeAutoEnrollCandidate({ browserSessionFamily: 'uts' })).toBe(true);
    expect(isGitForgeAutoEnrollCandidate({ browserSessionFamily: 'nextauth' })).toBe(false);
    expect(isGitForgeAutoEnrollCandidate({})).toBe(false);

    process.env.UTS_FORGE_GRANT_AUTO_ENROLL = 'off';
    expect(isGitForgeAutoEnrollCandidate({ browserSessionFamily: 'uts' })).toBe(false);
  });
});

describe('scheduleGitForgeAutoEnroll', () => {
  it('skips the pass while another request owns the window, leaving the connection unenrolled', async () => {
    const { manager, integrationId } = await workspaceFixture();
    mockRedisSet.mockResolvedValueOnce(null);

    await scheduleGitForgeAutoEnroll({ user: manager, headersList: headers() });

    expect(mockRedisSet).toHaveBeenCalledWith(...windowSet(manager.id));
    expect(mockCreateGrant).not.toHaveBeenCalled();
    await expect(storedMetadata(integrationId)).resolves.not.toHaveProperty(
      BITBUCKET_WORKSPACE_GRANT_ID_KEY
    );
  });

  it('runs one pass for two concurrent schedules', async () => {
    const { manager } = await workspaceFixture();
    const mintGate = Promise.withResolvers<{ kind: 'created'; grantId: string }>();
    const mintStarted = Promise.withResolvers<void>();
    mockCreateGrant.mockImplementation(() => {
      mintStarted.resolve();
      return mintGate.promise;
    });

    const first = scheduleGitForgeAutoEnroll({ user: manager, headersList: headers() });
    await mintStarted.promise;
    await scheduleGitForgeAutoEnroll({ user: manager, headersList: headers() });

    expect(mockRedisSet).toHaveBeenCalledTimes(1);
    mintGate.resolve({ kind: 'created', grantId: randomUUID() });
    await first;
    expect(mockCreateGrant).toHaveBeenCalledTimes(1);
  });

  it('fails closed when Redis is unreachable', async () => {
    const { manager, integrationId } = await workspaceFixture();
    mockGetRedis.mockRejectedValueOnce(new Error('redis down'));

    await scheduleGitForgeAutoEnroll({ user: manager, headersList: headers() });

    expect(mockCreateGrant).not.toHaveBeenCalled();
    await expect(storedMetadata(integrationId)).resolves.not.toHaveProperty(
      BITBUCKET_WORKSPACE_GRANT_ID_KEY
    );
  });

  it('backs off a refused connection instead of minting on every window', async () => {
    const { manager, integrationId } = await workspaceFixture();
    mockCreateGrant.mockResolvedValueOnce({ kind: 'denied' });

    await scheduleGitForgeAutoEnroll({ user: manager, headersList: headers() });

    expect(mockCreateGrant).toHaveBeenCalledTimes(1);
    const backoffKey = `git-forge-auto-enroll:backoff:${manager.id}:bitbucketWorkspace:${integrationId}`;
    expect(mockRedisSet).toHaveBeenCalledWith(backoffKey, 'denied', { ex: 3600 });

    mockRedisGet.mockResolvedValue('1');
    await scheduleGitForgeAutoEnroll({ user: manager, headersList: headers() });
    expect(mockCreateGrant).toHaveBeenCalledTimes(1);
  });
});

describe('enrollUnenrolledGitForgeGrants', () => {
  it('refuses a bearer request, which carries no browser consent', async () => {
    await expect(
      enrollUnenrolledGitForgeGrants({
        userId: 'test-user',
        headers: new Headers({ authorization: 'Bearer fixture' }),
      })
    ).resolves.toEqual({ bitbucketWorkspace: EMPTY, bitbucketCodeReview: EMPTY });
    expect(mockCreateGrant).not.toHaveBeenCalled();
  });

  it('enrolls a Bitbucket workspace connection the user manages directly', async () => {
    const { manager, organizationId, integrationId } = await workspaceFixture();
    const minted = randomUUID();
    mockCreateGrant.mockResolvedValue({ kind: 'created', grantId: minted });
    const captured = headers();

    const summary = await enrollUnenrolledGitForgeGrants({
      userId: manager.id,
      headers: captured,
    });

    expect(summary.bitbucketWorkspace).toEqual({
      enrolled: 1,
      skipped: 0,
      failed: 0,
      denied: 0,
    });
    expect(mockCreateGrant).toHaveBeenCalledWith(captured, manager.id, {
      scopes: [BITBUCKET_WORKSPACE_SCOPE],
      org: organizationId,
    });
    await expect(storedMetadata(integrationId)).resolves.toMatchObject({
      [BITBUCKET_WORKSPACE_GRANT_ID_KEY]: minted,
      [BITBUCKET_WORKSPACE_GRANT_SUBJECT_KEY]: manager.id,
    });
  });

  it.each(['owner', 'admin', 'billing_manager'] as const)(
    'enrolls a child organization where the user holds a direct %s role',
    async role => {
      const manager = await insertTestUser();
      const parent = await createTestOrganization('Auto enroll parent', manager.id, 0);
      const child = await createOrganization('Auto enroll child');
      await db
        .update(organizations)
        .set({ parent_organization_id: parent.id })
        .where(eq(organizations.id, child.id));
      await addUserToOrganization(child.id, manager.id, role);
      const { integrationId } = await workspaceFixture({
        ownerUserId: manager.id,
        organizationId: child.id,
      });
      mockCreateGrant.mockResolvedValue({ kind: 'created', grantId: randomUUID() });

      const summary = await enrollUnenrolledGitForgeGrants({
        userId: manager.id,
        headers: headers(),
      });

      expect(summary.bitbucketWorkspace.enrolled).toBe(1);
      await expect(storedMetadata(integrationId)).resolves.toHaveProperty(
        BITBUCKET_WORKSPACE_GRANT_ID_KEY
      );
    }
  );

  it('never enrolls a parent-organization owner who only inherits the child role', async () => {
    const manager = await insertTestUser();
    const parent = await createTestOrganization('Auto enroll inherited parent', manager.id, 0);
    const child = await createOrganization('Auto enroll inherited child');
    await db
      .update(organizations)
      .set({ parent_organization_id: parent.id })
      .where(eq(organizations.id, child.id));
    const { integrationId } = await workspaceFixture({
      ownerUserId: manager.id,
      organizationId: child.id,
    });

    const summary = await enrollUnenrolledGitForgeGrants({
      userId: manager.id,
      headers: headers(),
    });

    expect(summary.bitbucketWorkspace).toEqual(EMPTY);
    expect(mockCreateGrant).not.toHaveBeenCalled();
    await expect(storedMetadata(integrationId)).resolves.not.toHaveProperty(
      BITBUCKET_WORKSPACE_GRANT_ID_KEY
    );
  });

  it('aborts the bind and retires the mint when the manager is demoted mid-mint', async () => {
    const { manager, organizationId, integrationId } = await workspaceFixture();
    const minted = randomUUID();
    mockCreateGrant.mockImplementation(async () => {
      await db
        .delete(organization_memberships)
        .where(
          and(
            eq(organization_memberships.organization_id, organizationId),
            eq(organization_memberships.kilo_user_id, manager.id)
          )
        );
      return { kind: 'created', grantId: minted };
    });

    const summary = await enrollUnenrolledGitForgeGrants({
      userId: manager.id,
      headers: headers(),
    });

    expect(summary.bitbucketWorkspace).toEqual({
      enrolled: 0,
      skipped: 1,
      failed: 0,
      denied: 0,
    });
    expect(mockRetireWorkspaceGrant).toHaveBeenCalledWith(minted, organizationId);
    await expect(storedMetadata(integrationId)).resolves.not.toHaveProperty(
      BITBUCKET_WORKSPACE_GRANT_ID_KEY
    );
  });

  it('does not overwrite a workspace binding a concurrent connect wrote first', async () => {
    const { manager, organizationId, integrationId } = await workspaceFixture();
    const minted = randomUUID();
    const winner = randomUUID();
    mockCreateGrant.mockImplementation(async () => {
      await db
        .update(platform_integrations)
        .set({
          metadata: {
            displayName: 'Acme',
            [BITBUCKET_WORKSPACE_GRANT_ID_KEY]: winner,
            [BITBUCKET_WORKSPACE_GRANT_SUBJECT_KEY]: manager.id,
          },
        })
        .where(eq(platform_integrations.id, integrationId));
      return { kind: 'created', grantId: minted };
    });

    const summary = await enrollUnenrolledGitForgeGrants({
      userId: manager.id,
      headers: headers(),
    });

    expect(summary.bitbucketWorkspace).toEqual({
      enrolled: 0,
      skipped: 1,
      failed: 0,
      denied: 0,
    });
    expect(mockRetireWorkspaceGrant).toHaveBeenCalledWith(minted, organizationId);
    await expect(storedMetadata(integrationId)).resolves.toMatchObject({
      [BITBUCKET_WORKSPACE_GRANT_ID_KEY]: winner,
    });
  });

  it('records an unconfirmed retirement and drains it on the next pass', async () => {
    const { manager, organizationId, integrationId } = await workspaceFixture();
    const minted = randomUUID();
    mockCreateGrant.mockImplementation(async () => {
      await db
        .update(platform_integrations)
        .set({
          metadata: {
            displayName: 'Acme',
            [BITBUCKET_WORKSPACE_GRANT_ID_KEY]: randomUUID(),
            [BITBUCKET_WORKSPACE_GRANT_SUBJECT_KEY]: manager.id,
          },
        })
        .where(eq(platform_integrations.id, integrationId));
      return { kind: 'created', grantId: minted };
    });
    mockRetireWorkspaceGrant.mockRejectedValueOnce(new Error('uts down'));

    await scheduleGitForgeAutoEnroll({ user: manager, headersList: headers() });

    const field = `bitbucketWorkspace:${organizationId}:${minted}`;
    expect(mockHset).toHaveBeenCalledWith(ORPHANS_KEY, { [field]: expect.any(String) });
    const orphanValue = mockHset.mock.calls[0][1][field];
    expect(JSON.parse(orphanValue)).toMatchObject({
      platform: 'bitbucketWorkspace',
      organizationId,
      integrationId,
      userId: manager.id,
      grantId: minted,
    });

    mockHkeys.mockResolvedValue([field]);
    mockHget.mockResolvedValue(orphanValue);
    const other = await insertTestUser();
    await scheduleGitForgeAutoEnroll({ user: other, headersList: headers() });

    expect(mockRetireWorkspaceGrant).toHaveBeenLastCalledWith(minted, organizationId);
    expect(mockHdel).toHaveBeenCalledWith(ORPHANS_KEY, field);
  });

  it('forgets an orphan record whose grant the database actually bound', async () => {
    const { manager, organizationId, integrationId } = await workspaceFixture();
    const bound = randomUUID();
    await db
      .update(platform_integrations)
      .set({
        metadata: {
          displayName: 'Acme',
          [BITBUCKET_WORKSPACE_GRANT_ID_KEY]: bound,
          [BITBUCKET_WORKSPACE_GRANT_SUBJECT_KEY]: manager.id,
        },
      })
      .where(eq(platform_integrations.id, integrationId));
    const field = `bitbucketWorkspace:${organizationId}:${bound}`;
    mockHkeys.mockResolvedValue([field]);
    mockHget.mockResolvedValue(
      JSON.stringify({
        platform: 'bitbucketWorkspace',
        organizationId,
        integrationId,
        userId: manager.id,
        grantId: bound,
      })
    );

    await scheduleGitForgeAutoEnroll({ user: manager, headersList: headers() });

    expect(mockHdel).toHaveBeenCalledWith(ORPHANS_KEY, field);
    expect(mockRetireWorkspaceGrant).not.toHaveBeenCalled();
  });

  it('enrolls an enabled Bitbucket Code Reviewer with no grant row', async () => {
    const { manager, workspaceUuid, integrationId } = await codeReviewFixture();
    const minted = randomUUID();
    mockCreateGrant.mockResolvedValue({ kind: 'created', grantId: minted });

    const summary = await enrollUnenrolledGitForgeGrants({
      userId: manager.id,
      headers: headers(),
    });

    expect(summary.bitbucketCodeReview).toEqual({
      enrolled: 1,
      skipped: 0,
      failed: 0,
      denied: 0,
    });
    const rows = await db
      .select({
        grantId: bitbucket_code_review_grants.grant_id,
        workspaceUuid: bitbucket_code_review_grants.workspace_uuid,
        subject: bitbucket_code_review_grants.kilo_user_id,
      })
      .from(bitbucket_code_review_grants)
      .where(eq(bitbucket_code_review_grants.platform_integration_id, integrationId));
    expect(rows).toEqual([{ grantId: minted, workspaceUuid, subject: manager.id }]);
  });

  it('never re-enrolls a Bitbucket Code Reviewer whose grant row was revoked', async () => {
    const { manager, organizationId, workspaceUuid, integrationId } = await codeReviewFixture();
    await db.insert(bitbucket_code_review_grants).values({
      grant_id: randomUUID(),
      organization_id: organizationId,
      platform_integration_id: integrationId,
      workspace_uuid: workspaceUuid,
      kilo_user_id: manager.id,
      revoked_at: new Date().toISOString(),
    });
    mockCreateGrant.mockResolvedValue({ kind: 'created', grantId: randomUUID() });

    const summary = await enrollUnenrolledGitForgeGrants({
      userId: manager.id,
      headers: headers(),
    });

    expect(summary.bitbucketCodeReview).toEqual(EMPTY);
    expect(
      mockCreateGrant.mock.calls.some(([, , request]) =>
        request.scopes.includes(BITBUCKET_CODE_REVIEW_SCOPE)
      )
    ).toBe(false);
  });

  it('ends the minted Code Reviewer grant when a concurrent enrollment inserted first', async () => {
    const { manager, organizationId, workspaceUuid, integrationId } = await codeReviewFixture();
    const minted = randomUUID();
    const winner = randomUUID();
    const workspaceGrant = randomUUID();
    mockCreateGrant.mockImplementation(async (_headers, _userId, request) => {
      if (!request.scopes.includes(BITBUCKET_CODE_REVIEW_SCOPE)) {
        return { kind: 'created', grantId: workspaceGrant };
      }
      await db.insert(bitbucket_code_review_grants).values({
        grant_id: winner,
        organization_id: organizationId,
        platform_integration_id: integrationId,
        workspace_uuid: workspaceUuid,
        kilo_user_id: manager.id,
      });
      return { kind: 'created', grantId: minted };
    });

    const summary = await enrollUnenrolledGitForgeGrants({
      userId: manager.id,
      headers: headers(),
    });

    expect(summary.bitbucketCodeReview).toEqual({
      enrolled: 0,
      skipped: 1,
      failed: 0,
      denied: 0,
    });
    expect(mockEndCodeReviewGrant).toHaveBeenCalledWith(minted, organizationId);
    const rows = await db
      .select({ grantId: bitbucket_code_review_grants.grant_id })
      .from(bitbucket_code_review_grants)
      .where(eq(bitbucket_code_review_grants.platform_integration_id, integrationId));
    expect(rows).toEqual([{ grantId: winner }]);
  });
});

describe('Bitbucket disconnect fencing', () => {
  it('retires a grant bound while disconnect waited on the organization lock', async () => {
    const { manager, organizationId, integrationId } = await workspaceFixture();
    const bound = randomUUID();
    const binderGate = Promise.withResolvers<void>();

    // The concurrent bind holds the organization lock and commits only when disconnect's
    // `beforeDisconnect` lets it, so the disconnect must read the bound metadata afterwards.
    const holder = db.transaction(async tx => {
      await tx.execute(
        sql`SELECT pg_advisory_xact_lock(hashtextextended(${buildBitbucketOrganizationCredentialLockKey(organizationId)}, 0))`
      );
      await binderGate.promise;
      await tx
        .update(platform_integrations)
        .set({
          metadata: {
            displayName: 'Acme',
            [BITBUCKET_WORKSPACE_GRANT_ID_KEY]: bound,
            [BITBUCKET_WORKSPACE_GRANT_SUBJECT_KEY]: manager.id,
          },
        })
        .where(eq(platform_integrations.id, integrationId));
    });

    const retireWorkflowGrant = jestGlobals.fn<(grantId: string) => Promise<void>>();
    retireWorkflowGrant.mockResolvedValue(undefined);
    const disconnect = disconnectBitbucketWorkspaceAccessToken({
      organizationId,
      actorUserId: manager.id,
      integrationId,
      authority: 'member',
      beforeDisconnect: async () => {
        binderGate.resolve();
        await holder;
      },
      retireWorkflowGrant,
    });

    await disconnect;

    expect(retireWorkflowGrant).toHaveBeenCalledWith(bound);
    const [row] = await db
      .select({ id: platform_integrations.id })
      .from(platform_integrations)
      .where(eq(platform_integrations.id, integrationId));
    expect(row).toBeUndefined();
  });
});

describe('Bitbucket Code Reviewer enrollment serialization', () => {
  it('replaces a live auto-enrolled grant instead of colliding with it', async () => {
    const { manager, organizationId, workspaceUuid, integrationId } = await codeReviewFixture();
    const autoEnrolled = randomUUID();
    await db.insert(bitbucket_code_review_grants).values({
      grant_id: autoEnrolled,
      organization_id: organizationId,
      platform_integration_id: integrationId,
      workspace_uuid: workspaceUuid,
      kilo_user_id: manager.id,
    });
    const interactive = randomUUID();
    mockCreateGrant.mockResolvedValue({ kind: 'created', grantId: interactive });

    await expect(
      enrollBitbucketCodeReviewGrant({
        headers: headers(),
        userId: manager.id,
        organizationId,
        workspace: {
          integrationId,
          workspaceUuid,
          workspaceSlug: 'acme',
        },
        keepLive: false,
      })
    ).resolves.toEqual({ kind: 'enrolled' });

    expect(mockEndCodeReviewGrant).toHaveBeenCalledWith(autoEnrolled, organizationId);
    const rows = await db
      .select({
        grantId: bitbucket_code_review_grants.grant_id,
        revokedAt: bitbucket_code_review_grants.revoked_at,
      })
      .from(bitbucket_code_review_grants)
      .where(eq(bitbucket_code_review_grants.platform_integration_id, integrationId));
    expect(rows).toEqual(
      expect.arrayContaining([
        { grantId: autoEnrolled, revokedAt: expect.any(String) },
        { grantId: interactive, revokedAt: null },
      ])
    );
  });
});
