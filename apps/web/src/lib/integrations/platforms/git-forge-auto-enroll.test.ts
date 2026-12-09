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
} from './bitbucket/metadata';
import { disconnectBitbucketWorkspaceAccessToken } from './bitbucket/workspace-access-token-credentials';
import { enrollBitbucketCodeReviewGrant } from './bitbucket/code-review-grant';
import {
  BITBUCKET_AUTO_ENROLL_ORPHANS_KEY,
  drainBitbucketAutoEnrollOrphans,
} from './bitbucket/auto-enroll-orphans';
import {
  enrollUnenrolledGitForgeGrants,
  isGitForgeAutoEnrollCandidate,
  scheduleGitForgeAutoEnroll,
  utsBrowserSessionFingerprint,
  type GitForgeAutoEnrollCounts,
} from './git-forge-auto-enroll';

const BITBUCKET_WORKSPACE_SCOPE = 'git-token-service:bitbucket.workspace-access-token';
const BITBUCKET_CODE_REVIEW_SCOPE = Object.values(BITBUCKET_CODE_REVIEW_SCOPES)[0];
const ORPHANS_KEY = BITBUCKET_AUTO_ENROLL_ORPHANS_KEY;

const mockCreateGrant = jestGlobals.fn<typeof GitForgeGrants.createGitForgeGrant>();
const mockRetireWorkspaceGrant =
  jestGlobals.fn<typeof GitForgeGrants.retireBitbucketWorkspaceAccessTokenGrant>();
const mockEndCodeReviewGrant =
  jestGlobals.fn<typeof GitForgeGrants.endBitbucketCodeReviewWorkflowGrant>();
const mockRedisSet =
  jestGlobals.fn<(key: string, value: string, options: unknown) => Promise<'OK' | null>>();
const mockMget = jestGlobals.fn<(keys: string[]) => Promise<(string | null)[]>>();
const mockHset = jestGlobals.fn<(key: string, kv: Record<string, string>) => Promise<number>>();
const mockHdel = jestGlobals.fn<(key: string, field: string) => Promise<number>>();
const mockHscan = jestGlobals.fn<
  (key: string, cursor: string, options: unknown) => Promise<[string, (string | number)[]]>
>();
const mockGetRedis = jestGlobals.fn<() => Promise<unknown>>();
const mockEnrollWorkspaceBind = jestGlobals.fn<
  (input: {
    organizationId: string;
    integrationId: string;
    userId: string;
    grantId: string;
    lockTimeoutMs?: number;
  }) => Promise<'enrolled' | 'skipped'>
>();

const redisClient = {
  set: mockRedisSet,
  mget: mockMget,
  hset: mockHset,
  hdel: mockHdel,
  hscan: mockHscan,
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

jest.mock('./bitbucket/workspace-access-token-credentials', () => ({
  ...jest.requireActual('./bitbucket/workspace-access-token-credentials'),
  enrollUnenrolledBitbucketWorkspaceAccessTokenGrant: (input: {
    organizationId: string;
    integrationId: string;
    userId: string;
    grantId: string;
    lockTimeoutMs?: number;
  }) => mockEnrollWorkspaceBind(input),
}));

const EMPTY: GitForgeAutoEnrollCounts = { enrolled: 0, skipped: 0, failed: 0, denied: 0 };
const SESSION_A = `kilo-web-authority-fixture=${'a'.repeat(43)}`;
const SESSION_B = `kilo-web-authority-fixture=${'b'.repeat(43)}`;
const headers = (cookie = SESSION_A) => new Headers({ cookie });

beforeEach(() => {
  jest.resetAllMocks();
  delete process.env.UTS_FORGE_GRANT_AUTO_ENROLL;
  mockEnrollWorkspaceBind.mockImplementation(
    jest.requireActual<typeof import('./bitbucket/workspace-access-token-credentials')>(
      './bitbucket/workspace-access-token-credentials'
    ).enrollUnenrolledBitbucketWorkspaceAccessTokenGrant
  );
  mockGetRedis.mockResolvedValue(redisClient);
  mockCreateGrant.mockResolvedValue({ kind: 'created', grantId: randomUUID() });
  mockRedisSet.mockResolvedValue('OK');
  mockMget.mockImplementation(async keys => keys.map(() => null));
  mockHscan.mockResolvedValue(['0', []]);
  mockHset.mockResolvedValue(1);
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

function orphanValue(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    platform: 'bitbucketWorkspace',
    organizationId: randomUUID(),
    integrationId: randomUUID(),
    userId: 'test-user',
    grantId: randomUUID(),
    attempt: 0,
    nextAttemptAt: 0,
    ...overrides,
  });
}

function delay(ms: number): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  setTimeout(resolve, ms);
  return promise;
}

describe('isGitForgeAutoEnrollCandidate', () => {
  it('admits only a UTS browser session while the deployment switch is on', () => {
    expect(isGitForgeAutoEnrollCandidate({ browserSessionFamily: 'uts' })).toBe(true);
    expect(isGitForgeAutoEnrollCandidate({ browserSessionFamily: 'nextauth' })).toBe(false);
    expect(isGitForgeAutoEnrollCandidate({})).toBe(false);

    process.env.UTS_FORGE_GRANT_AUTO_ENROLL = 'off';
    expect(isGitForgeAutoEnrollCandidate({ browserSessionFamily: 'uts' })).toBe(false);
  });

  it('fingerprints the authority cookie without exposing it', () => {
    const fingerprint = utsBrowserSessionFingerprint(headers());
    expect(fingerprint).toMatch(/^[0-9a-f]{16}$/);
    expect(fingerprint).not.toContain('a'.repeat(43));
    expect(utsBrowserSessionFingerprint(headers(SESSION_B))).not.toBe(fingerprint);
  });
});

describe('scheduleGitForgeAutoEnroll', () => {
  it('skips the pass while another request owns the window, leaving the connection unenrolled', async () => {
    const { manager, integrationId } = await workspaceFixture();
    mockRedisSet.mockResolvedValueOnce(null);

    await scheduleGitForgeAutoEnroll({ user: manager, headersList: headers() });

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

  it('scopes a denied backoff to the session that was refused', async () => {
    const { manager, integrationId } = await workspaceFixture();
    mockCreateGrant.mockResolvedValueOnce({ kind: 'denied' });

    await scheduleGitForgeAutoEnroll({ user: manager, headersList: headers(SESSION_A) });

    const fingerprintA = utsBrowserSessionFingerprint(headers(SESSION_A));
    const deniedKey = `git-forge-auto-enroll:denied:${fingerprintA}:bitbucketWorkspace:${integrationId}`;
    expect(mockRedisSet).toHaveBeenCalledWith(deniedKey, 'denied', { ex: 3600 });

    // A fresh session for the same user is not blocked by the other session's refusal.
    await scheduleGitForgeAutoEnroll({ user: manager, headersList: headers(SESSION_B) });
    expect(mockCreateGrant).toHaveBeenCalledTimes(2);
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

  it('counts a bind that committed before its transaction reported a failure as enrolled', async () => {
    const { manager, integrationId } = await workspaceFixture();
    const minted = randomUUID();
    mockEnrollWorkspaceBind.mockImplementation(async input => {
        await db
          .update(platform_integrations)
          .set({
            metadata: {
              displayName: 'Acme',
              [BITBUCKET_WORKSPACE_GRANT_ID_KEY]: input.grantId,
              [BITBUCKET_WORKSPACE_GRANT_SUBJECT_KEY]: input.userId,
            },
          })
          .where(eq(platform_integrations.id, input.integrationId));
        throw new Error('connection reset after commit');
    });
    mockCreateGrant.mockResolvedValue({ kind: 'created', grantId: minted });

    const summary = await enrollUnenrolledGitForgeGrants({
      userId: manager.id,
      headers: headers(),
    });

    expect(mockEnrollWorkspaceBind).toHaveBeenCalled();
    expect(summary.bitbucketWorkspace.enrolled).toBe(1);
    expect(mockRetireWorkspaceGrant).not.toHaveBeenCalled();
    expect(mockHset).not.toHaveBeenCalled();
    await expect(storedMetadata(integrationId)).resolves.toMatchObject({
      [BITBUCKET_WORKSPACE_GRANT_ID_KEY]: minted,
    });
  });

  it('records an unconfirmed retirement and drains it without touching a page load', async () => {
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
    const orphanValueStored = mockHset.mock.calls[0][1][field];
    expect(JSON.parse(orphanValueStored)).toMatchObject({
      platform: 'bitbucketWorkspace',
      organizationId,
      integrationId,
      userId: manager.id,
      grantId: minted,
    });

    mockHscan.mockResolvedValue(['0', [field, orphanValueStored]]);
    const drained = await drainBitbucketAutoEnrollOrphans(Date.now() + 5_000);

    expect(mockRetireWorkspaceGrant).toHaveBeenLastCalledWith(minted, organizationId);
    expect(mockHdel).toHaveBeenCalledWith(ORPHANS_KEY, field);
    expect(drained.retired).toBe(1);
  });

  it('keeps a drain record whose grant the database already binds, without retiring it', async () => {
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
    mockHscan.mockResolvedValue([
      '0',
      [field, orphanValue({ organizationId, integrationId, userId: manager.id, grantId: bound })],
    ]);

    const drained = await drainBitbucketAutoEnrollOrphans(Date.now() + 5_000);

    expect(mockHdel).toHaveBeenCalledWith(ORPHANS_KEY, field);
    expect(mockRetireWorkspaceGrant).not.toHaveBeenCalled();
    expect(drained.skipped).toBe(1);
  });

  it('drains at most ten entries and backs off a failed retirement', async () => {
    const entries = Array.from({ length: 12 }, () => {
      const field = `bitbucketWorkspace:${randomUUID()}:${randomUUID()}`;
      return [field, orphanValue()] as const;
    });
    mockHscan.mockResolvedValue(['0', entries.flatMap(([field, value]) => [field, value])]);
    mockRetireWorkspaceGrant.mockRejectedValue(new Error('uts down'));

    const drained = await drainBitbucketAutoEnrollOrphans(Date.now() + 5_000);

    expect(drained.scanned).toBe(10);
    expect(mockRetireWorkspaceGrant).toHaveBeenCalledTimes(10);
    expect(mockHset).toHaveBeenCalledTimes(10);
    const firstStored = mockHset.mock.calls[0]?.[1] ?? {};
    const rewoundValue = Object.values(firstStored)[0] ?? '{}';
    const rewound = JSON.parse(rewoundValue);
    expect(rewound.attempt).toBe(1);
    expect(rewound.nextAttemptAt).toBeGreaterThan(Date.now());
  });

  it('skips a drain record that is still backing off', async () => {
    const field = 'bitbucketWorkspace:future:grant';
    mockHscan.mockResolvedValue([
      '0',
      [field, orphanValue({ nextAttemptAt: Date.now() + 60_000 })],
    ]);

    const drained = await drainBitbucketAutoEnrollOrphans(Date.now() + 5_000);

    expect(drained.skipped).toBe(1);
    expect(mockRetireWorkspaceGrant).not.toHaveBeenCalled();
    expect(mockHset).not.toHaveBeenCalled();
    expect(mockHdel).not.toHaveBeenCalled();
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
  it('never runs the destructive cleanup when the workspace grant retirement fails', async () => {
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
    const retireWorkflowGrant = jestGlobals.fn<(grantId: string) => Promise<void>>();
    retireWorkflowGrant.mockRejectedValue(new Error('uts down'));
    const beforeDisconnect = jestGlobals.fn<() => Promise<void>>();
    beforeDisconnect.mockResolvedValue(undefined);

    await expect(
      disconnectBitbucketWorkspaceAccessToken({
        organizationId,
        actorUserId: manager.id,
        integrationId,
        authority: 'member',
        beforeDisconnect,
        retireWorkflowGrant,
      })
    ).rejects.toThrow('uts down');

    expect(beforeDisconnect).not.toHaveBeenCalled();
    const [row] = await db
      .select({
        id: platform_integrations.id,
        authInvalidAt: platform_integrations.auth_invalid_at,
        metadata: platform_integrations.metadata,
      })
      .from(platform_integrations)
      .where(eq(platform_integrations.id, integrationId));
    expect(row).toMatchObject({ id: integrationId, authInvalidAt: null });
    expect(row?.metadata).toMatchObject({ [BITBUCKET_WORKSPACE_GRANT_ID_KEY]: bound });
  });

  it('retires a grant bound while disconnect waited on the organization lock', async () => {
    const { manager, organizationId, integrationId } = await workspaceFixture();
    const bound = randomUUID();
    const holder = await db.$client.connect();
    const advisorKey = await db.execute<{ key: string }>(
      sql`SELECT hashtextextended(${buildBitbucketOrganizationCredentialLockKey(organizationId)}, 0)::text AS key`
    );
    const key = advisorKey.rows[0]?.key;
    if (key === undefined) throw new Error('advisory key unavailable');

    const retireWorkflowGrant = jestGlobals.fn<(grantId: string) => Promise<void>>();
    retireWorkflowGrant.mockResolvedValue(undefined);
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
        buildBitbucketOrganizationCredentialLockKey(organizationId),
      ]);
      const disconnect = disconnectBitbucketWorkspaceAccessToken({
        organizationId,
        actorUserId: manager.id,
        integrationId,
        authority: 'member',
        retireWorkflowGrant,
      });

      // Real backend convergence: poll the platform's lock table until disconnect's session is
      // queued on exactly this advisory key, so a short delay would only guess at the race.
      let waiting = 0;
      for (let attempt = 0; attempt < 200 && waiting === 0; attempt += 1) {
        const result = await db.execute<{ waiting: number }>(sql`
          SELECT count(*)::int AS waiting
          FROM pg_locks
          WHERE locktype = 'advisory'
            AND NOT granted
            AND classid::bigint = ((${key}::bigint >> 32) & 4294967295)
            AND objid::bigint = (${key}::bigint & 4294967295)
        `);
        waiting = result.rows[0]?.waiting ?? 0;
        if (waiting === 0) await delay(10);
      }
      expect(waiting).toBeGreaterThan(0);

      await holder.query(
        `UPDATE platform_integrations SET metadata = $1::jsonb WHERE id = $2`,
        [
          JSON.stringify({
            displayName: 'Acme',
            [BITBUCKET_WORKSPACE_GRANT_ID_KEY]: bound,
            [BITBUCKET_WORKSPACE_GRANT_SUBJECT_KEY]: manager.id,
          }),
          integrationId,
        ]
      );
      await holder.query('COMMIT');
      await disconnect;

      expect(retireWorkflowGrant).toHaveBeenCalledWith(bound);
      const [row] = await db
        .select({ id: platform_integrations.id })
        .from(platform_integrations)
        .where(eq(platform_integrations.id, integrationId));
      expect(row).toBeUndefined();
    } finally {
      await holder.query('ROLLBACK').catch(() => undefined);
      holder.release();
    }
  });
});

describe('Bitbucket Code Reviewer enrollment serialization', () => {
  it('replaces a live auto-enrolled grant and revokes the old grant after the commit', async () => {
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
        workspace: { integrationId, workspaceUuid, workspaceSlug: 'acme' },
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

  it('keeps the winning live grant when keepLive races with a concurrent bind', async () => {
    const { manager, organizationId, workspaceUuid, integrationId } = await codeReviewFixture();
    const winner = randomUUID();
    await db.insert(bitbucket_code_review_grants).values({
      grant_id: winner,
      organization_id: organizationId,
      platform_integration_id: integrationId,
      workspace_uuid: workspaceUuid,
      kilo_user_id: manager.id,
    });
    const unused = randomUUID();
    mockCreateGrant.mockResolvedValue({ kind: 'created', grantId: unused });

    await expect(
      enrollBitbucketCodeReviewGrant({
        headers: headers(),
        userId: manager.id,
        organizationId,
        workspace: { integrationId, workspaceUuid, workspaceSlug: 'acme' },
        keepLive: true,
      })
    ).resolves.toEqual({ kind: 'enrolled' });

    expect(mockEndCodeReviewGrant).toHaveBeenCalledWith(unused, organizationId);
    expect(mockEndCodeReviewGrant).not.toHaveBeenCalledWith(winner, organizationId);
    const rows = await db
      .select({
        grantId: bitbucket_code_review_grants.grant_id,
        revokedAt: bitbucket_code_review_grants.revoked_at,
      })
      .from(bitbucket_code_review_grants)
      .where(eq(bitbucket_code_review_grants.platform_integration_id, integrationId));
    expect(rows).toEqual([{ grantId: winner, revokedAt: null }]);
  });

  it('leaves the live grant unrevoked when the replacement transaction fails', async () => {
    const { manager, organizationId, workspaceUuid, integrationId } = await codeReviewFixture();
    const live = randomUUID();
    await db.insert(bitbucket_code_review_grants).values({
      grant_id: live,
      organization_id: organizationId,
      platform_integration_id: integrationId,
      workspace_uuid: workspaceUuid,
      kilo_user_id: manager.id,
    });
    const colliding = randomUUID();
    await db.insert(bitbucket_code_review_grants).values({
      grant_id: colliding,
      organization_id: organizationId,
      platform_integration_id: integrationId,
      workspace_uuid: randomUUID(),
      kilo_user_id: manager.id,
      revoked_at: new Date().toISOString(),
    });
    mockCreateGrant.mockResolvedValue({ kind: 'created', grantId: colliding });

    await expect(
      enrollBitbucketCodeReviewGrant({
        headers: headers(),
        userId: manager.id,
        organizationId,
        workspace: { integrationId, workspaceUuid, workspaceSlug: 'acme' },
        keepLive: false,
      })
    ).rejects.toThrow();

    expect(mockEndCodeReviewGrant).not.toHaveBeenCalledWith(live, organizationId);
    const rows = await db
      .select({
        grantId: bitbucket_code_review_grants.grant_id,
        revokedAt: bitbucket_code_review_grants.revoked_at,
      })
      .from(bitbucket_code_review_grants)
      .where(eq(bitbucket_code_review_grants.platform_integration_id, integrationId));
    expect(rows).toEqual(
      expect.arrayContaining([
        { grantId: live, revokedAt: null },
        { grantId: colliding, revokedAt: expect.any(String) },
      ])
    );
  });
});
