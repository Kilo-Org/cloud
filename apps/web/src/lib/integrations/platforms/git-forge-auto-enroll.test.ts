import { createHash, randomUUID } from 'node:crypto';
import { jest as jestGlobals } from '@jest/globals';
import {
  agent_configs,
  bitbucket_code_review_grants,
  bitbucket_grant_retirement_intents,
  organization_memberships,
  organizations,
  platform_integrations,
} from '@kilocode/db/schema';
import { BITBUCKET_CODE_REVIEW_SCOPES } from '@kilocode/uts-contracts';
import { buildBitbucketOrganizationCredentialLockKey } from '@kilocode/worker-utils/bitbucket-workspace-access-token';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { NEXTAUTH_URL } from '@kilocode/web-shared/lib/config.server';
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
import {
  enrollBitbucketCodeReviewGrant,
  enrollUnenrolledBitbucketCodeReviewGrant,
  revokeBitbucketCodeReviewGrants,
} from './bitbucket/code-review-grant';
import {
  BITBUCKET_AUTO_ENROLL_ORPHANS_KEY,
  drainBitbucketAutoEnrollOrphans,
  recordBitbucketGrantRetirementIntentsInTx,
} from './bitbucket/auto-enroll-orphans';
import {
  enrollUnenrolledGitForgeGrants,
  isGitForgeAutoEnrollCandidate,
  isSameOriginGitForgeAutoEnrollRequest,
  scheduleGitForgeAutoEnroll,
  type GitForgeAutoEnrollCounts,
} from './git-forge-auto-enroll';
import {
  isDirectOrganizationManagerRole,
  loadDirectManagerOrganizationIds,
} from './bitbucket/workspace-access-token-organization-authorization';

const BITBUCKET_WORKSPACE_SCOPE = 'git-token-service:bitbucket.workspace-access-token';
const BITBUCKET_CODE_REVIEW_SCOPE = Object.values(BITBUCKET_CODE_REVIEW_SCOPES)[0];

const mockCreateGrant = jestGlobals.fn<typeof GitForgeGrants.createGitForgeGrant>();
const mockResolveGrantSession = jestGlobals.fn<typeof GitForgeGrants.resolveGitForgeGrantSession>();
const mockRetireWorkspaceGrant =
  jestGlobals.fn<typeof GitForgeGrants.retireBitbucketWorkspaceAccessTokenGrant>();
const mockEndCodeReviewGrant =
  jestGlobals.fn<typeof GitForgeGrants.endBitbucketCodeReviewWorkflowGrant>();
const mockRedisSet =
  jestGlobals.fn<(key: string, value: unknown, options?: unknown) => Promise<'OK' | null>>();
const mockMget = jestGlobals.fn<(...keys: string[]) => Promise<(string | null)[]>>();
const mockGetRedis = jestGlobals.fn<() => Promise<unknown>>();
const mockGet = jestGlobals.fn<(key: string) => Promise<unknown>>();
const mockDel = jestGlobals.fn<(key: string) => Promise<number>>();
const redisStrings = new Map<string, unknown>();
const redisHashes = new Map<string, Map<string, unknown>>();
const mockRedisCommit = jestGlobals.fn<() => Promise<void>>();
type WorkspaceBindInput = {
  organizationId: string;
  integrationId: string;
  userId: string;
  grantId: string;
  deadlineAt?: number;
};
type WorkspaceCredentialsModule = {
  enrollUnenrolledBitbucketWorkspaceAccessTokenGrant: (
    input: WorkspaceBindInput
  ) => Promise<'enrolled' | 'skipped'>;
};
const mockEnrollWorkspaceBind =
  jestGlobals.fn<(input: WorkspaceBindInput) => Promise<'enrolled' | 'skipped'>>();

const redisClient = {
  set: mockRedisSet,
  mget: mockMget,
  get: mockGet,
  del: mockDel,
  hlen: async (key: string) => redisHashes.get(key)?.size ?? 0,
  hscan: async (key: string) => ['0', [...(redisHashes.get(key) ?? [])].flat()],
  multi: () => {
    const commands: (() => void)[] = [];
    const transaction = {
      hset(key: string, entries: Record<string, unknown>) {
        commands.push(() => {
          const hash = redisHashes.get(key) ?? new Map<string, unknown>();
          for (const [field, value] of Object.entries(entries)) hash.set(field, value);
          redisHashes.set(key, hash);
        });
        return transaction;
      },
      hdel(key: string, field: string) {
        commands.push(() => {
          redisHashes.get(key)?.delete(field);
        });
        return transaction;
      },
      async exec() {
        await mockRedisCommit();
        for (const command of commands) command();
      },
    };
    return transaction;
  },
};

jest.mock('./git-forge-grants', () => ({
  ...jest.requireActual('./git-forge-grants'),
  createGitForgeGrant: (
    headers: Headers,
    userId: string,
    request: { scopes: string[]; org?: string }
  ) => mockCreateGrant(headers, userId, request),
  resolveGitForgeGrantSession: (
    ...args: Parameters<typeof GitForgeGrants.resolveGitForgeGrantSession>
  ) => mockResolveGrantSession(...args),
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
  enrollUnenrolledBitbucketWorkspaceAccessTokenGrant: (input: WorkspaceBindInput) =>
    mockEnrollWorkspaceBind(input),
}));

const EMPTY: GitForgeAutoEnrollCounts = { enrolled: 0, skipped: 0, failed: 0, denied: 0 };
const SESSION_A = `kilo-web-authority-${randomUUID()}=${'a'.repeat(43)}`;
const SESSION_B = `kilo-web-authority-${randomUUID()}=${'b'.repeat(43)}`;
const webSessionId = randomUUID();
const headers = (cookie = SESSION_A) => new Headers({ cookie, 'sec-fetch-site': 'same-origin' });

describe('isSameOriginGitForgeAutoEnrollRequest', () => {
  it.each([
    ['cross-site', { 'sec-fetch-site': 'cross-site' }],
    ['same-site', { 'sec-fetch-site': 'same-site' }],
    ['none', { 'sec-fetch-site': 'none' }],
    ['missing headers', {}],
    ['mismatched origin', { origin: 'https://other.example' }],
    ['bearer credential', { 'sec-fetch-site': 'same-origin', authorization: 'Bearer fixture' }],
  ] as const)('refuses %s', (_label, extra) => {
    expect(
      isSameOriginGitForgeAutoEnrollRequest(new Headers({ cookie: SESSION_A, ...extra }))
    ).toBe(false);
  });

  it('admits a same-origin browser request', () => {
    expect(isSameOriginGitForgeAutoEnrollRequest(headers())).toBe(true);
    expect(
      isSameOriginGitForgeAutoEnrollRequest(
        new Headers({ cookie: SESSION_A, origin: new URL(NEXTAUTH_URL).origin })
      )
    ).toBe(true);
  });
});

beforeEach(() => {
  jest.resetAllMocks();

  mockEnrollWorkspaceBind.mockImplementation(
    jest.requireActual<WorkspaceCredentialsModule>('./bitbucket/workspace-access-token-credentials')
      .enrollUnenrolledBitbucketWorkspaceAccessTokenGrant
  );
  mockGetRedis.mockResolvedValue(redisClient);
  mockCreateGrant.mockResolvedValue({ kind: 'created', grantId: randomUUID() });
  mockResolveGrantSession.mockImplementation(async (sessionHeaders, userId) => ({
    kind: 'ok',
    createGrant: request => mockCreateGrant(sessionHeaders, userId, request),
  }));
  redisStrings.clear();
  redisHashes.clear();
  mockRedisCommit.mockResolvedValue(undefined);
  mockRedisSet.mockImplementation(async (key, value) => {
    redisStrings.set(key, value);
    return 'OK';
  });
  mockMget.mockImplementation(async (...keys) =>
    keys.map(key => {
      const value = redisStrings.get(key);
      return typeof value === 'string' ? value : null;
    })
  );
  mockGet.mockImplementation(async key => redisStrings.get(key) ?? null);
  mockDel.mockImplementation(async key => Number(redisStrings.delete(key)));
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

function storedIntent(grantId: string) {
  return db.query.bitbucket_grant_retirement_intents.findFirst({
    where: eq(bitbucket_grant_retirement_intents.grant_id, grantId),
  });
}

function delay(ms: number): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  setTimeout(resolve, ms);
  return promise;
}

describe('isGitForgeAutoEnrollCandidate', () => {
  it('admits only a UTS browser session', () => {
    expect(isGitForgeAutoEnrollCandidate({ browserSessionFamily: 'uts', webSessionId })).toBe(true);
    expect(isGitForgeAutoEnrollCandidate({ browserSessionFamily: 'uts' })).toBe(false);
    expect(isGitForgeAutoEnrollCandidate({ browserSessionFamily: 'nextauth' })).toBe(false);
    expect(isGitForgeAutoEnrollCandidate({})).toBe(false);
  });
});

describe('scheduleGitForgeAutoEnroll', () => {
  it.each([
    ['cross-site', { 'sec-fetch-site': 'cross-site' }],
    ['same-site', { 'sec-fetch-site': 'same-site' }],
    ['none', { 'sec-fetch-site': 'none' }],
    ['missing headers', {}],
    ['mismatched origin', { origin: 'https://other.example' }],
  ] as const)('does not mint or consume the debounce window for %s', async (_label, extra) => {
    const { manager, integrationId } = await workspaceFixture();

    await scheduleGitForgeAutoEnroll({
      user: manager,
      headersList: new Headers({ cookie: SESSION_A, ...extra }),
      webSessionId,
    });

    expect(mockRedisSet).not.toHaveBeenCalled();
    expect(mockCreateGrant).not.toHaveBeenCalled();
    await expect(storedMetadata(integrationId)).resolves.not.toHaveProperty(
      BITBUCKET_WORKSPACE_GRANT_ID_KEY
    );
  });

  it.each([
    ['cross-site', { 'sec-fetch-site': 'cross-site' }],
    ['same-site', { 'sec-fetch-site': 'same-site' }],
    ['none', { 'sec-fetch-site': 'none' }],
    ['missing headers', {}],
    ['mismatched origin', { origin: 'https://other.example' }],
  ] as const)(
    'direct enrollment refuses %s before querying or resolving',
    async (_label, extra) => {
      const { manager } = await workspaceFixture();

      await expect(
        enrollUnenrolledGitForgeGrants({
          userId: manager.id,
          headers: new Headers({ cookie: SESSION_A, ...extra }),
          webSessionId,
        })
      ).resolves.toEqual({ bitbucketWorkspace: EMPTY, bitbucketCodeReview: EMPTY });
      expect(mockResolveGrantSession).not.toHaveBeenCalled();
      expect(mockCreateGrant).not.toHaveBeenCalled();
    }
  );

  it('skips the pass while another request owns the window, leaving the connection unenrolled', async () => {
    const { manager, integrationId } = await workspaceFixture();
    mockRedisSet.mockResolvedValueOnce(null);

    await scheduleGitForgeAutoEnroll({ user: manager, headersList: headers(), webSessionId });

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

    const first = scheduleGitForgeAutoEnroll({
      user: manager,
      headersList: headers(),
      webSessionId,
    });
    await mintStarted.promise;
    await scheduleGitForgeAutoEnroll({ user: manager, headersList: headers(), webSessionId });

    expect(mockRedisSet).toHaveBeenCalledTimes(1);
    mintGate.resolve({ kind: 'created', grantId: randomUUID() });
    await first;
    expect(mockCreateGrant).toHaveBeenCalledTimes(1);
  });

  it('fails closed when Redis is unreachable', async () => {
    const { manager, integrationId } = await workspaceFixture();
    mockGetRedis.mockRejectedValueOnce(new Error('redis down'));

    await scheduleGitForgeAutoEnroll({ user: manager, headersList: headers(), webSessionId });

    expect(mockCreateGrant).not.toHaveBeenCalled();
    await expect(storedMetadata(integrationId)).resolves.not.toHaveProperty(
      BITBUCKET_WORKSPACE_GRANT_ID_KEY
    );
  });

  it('backs off the denied authenticated session even when its stale cookie precedes a new one', async () => {
    const { manager, integrationId } = await workspaceFixture();
    mockCreateGrant.mockResolvedValueOnce({ kind: 'denied' });
    const oldSession = { user: manager, headersList: headers(), webSessionId };

    await scheduleGitForgeAutoEnroll(oldSession);
    const fingerprint = createHash('sha256').update(webSessionId).digest('hex');
    const deniedKey = `git-forge-auto-enroll:denied:${fingerprint}:bitbucketWorkspace:${integrationId}`;
    expect(mockRedisSet).toHaveBeenCalledWith(deniedKey, 'denied', { ex: 3600 });
    expect(mockCreateGrant).toHaveBeenCalledTimes(1);

    mockCreateGrant.mockClear();
    await scheduleGitForgeAutoEnroll(oldSession);
    expect(mockCreateGrant).not.toHaveBeenCalled();

    await scheduleGitForgeAutoEnroll({
      user: manager,
      headersList: headers(SESSION_A + '; ' + SESSION_B),
      webSessionId: randomUUID(),
    });
    expect(mockCreateGrant).toHaveBeenCalledTimes(1);
    await expect(storedMetadata(integrationId)).resolves.toHaveProperty(
      BITBUCKET_WORKSPACE_GRANT_ID_KEY
    );
  });
});

it('discovers the next eligible workspace after ten backed-off organizations', async () => {
  const { manager, integrationId } = await workspaceFixture();
  const rows = [{ integrationId }];
  for (let i = 0; i < 10; i += 1) {
    rows.push(await workspaceFixture({ ownerUserId: manager.id }));
  }
  const ids = rows.map(row => row.integrationId).sort();
  const fingerprint = createHash('sha256').update(webSessionId).digest('hex');
  for (const id of ids.slice(0, 10)) {
    redisStrings.set(
      `git-forge-auto-enroll:denied:${fingerprint}:bitbucketWorkspace:${id}`,
      'denied'
    );
  }
  await scheduleGitForgeAutoEnroll({ user: manager, headersList: headers(), webSessionId });
  expect(mockCreateGrant).toHaveBeenCalledTimes(1);
  await expect(storedMetadata(ids[10])).resolves.toHaveProperty(BITBUCKET_WORKSPACE_GRANT_ID_KEY);
});

it.each(['bitbucketWorkspace', 'bitbucketCodeReview'] as const)(
  'skips %s candidates blocked by denied or error backoff and still enrolls the next one',
  async surface => {
    const fixture = surface === 'bitbucketWorkspace' ? workspaceFixture : codeReviewFixture;
    const manager = await insertTestUser();
    const denied = await fixture({ ownerUserId: manager.id });
    const errored = await fixture({ ownerUserId: manager.id });
    const eligible = await fixture({ ownerUserId: manager.id });
    const fingerprint = createHash('sha256').update(webSessionId).digest('hex');
    redisStrings.set(
      `git-forge-auto-enroll:denied:${fingerprint}:${surface}:${denied.integrationId}`,
      'denied'
    );
    redisStrings.set(
      `git-forge-auto-enroll:err:${manager.id}:${surface}:${errored.integrationId}`,
      'unavailable'
    );
    const scope =
      surface === 'bitbucketWorkspace' ? BITBUCKET_WORKSPACE_SCOPE : BITBUCKET_CODE_REVIEW_SCOPE;

    const summary = await enrollUnenrolledGitForgeGrants({
      userId: manager.id,
      headers: headers(),
      webSessionId,
    });

    expect(summary[surface]).toEqual({ ...EMPTY, enrolled: 1 });
    const surfaceCalls = mockCreateGrant.mock.calls.filter(([, , request]) =>
      request.scopes.includes(scope)
    );
    expect(surfaceCalls).toHaveLength(1);
    expect(surfaceCalls[0][2].org).toBe(eligible.organizationId);
  }
);

it.each(['bitbucketWorkspace', 'bitbucketCodeReview'] as const)(
  'resumes %s discovery after the last examined integration and wraps',
  async surface => {
    const fixture = surface === 'bitbucketWorkspace' ? workspaceFixture : codeReviewFixture;
    const first = await fixture();
    const rows = [first];
    for (let i = 0; i < 11; i += 1) rows.push(await fixture({ ownerUserId: first.manager.id }));
    rows.sort((a, b) => a.integrationId.localeCompare(b.integrationId));
    if (surface === 'bitbucketCodeReview') {
      await db
        .update(platform_integrations)
        .set({ metadata: { displayName: 'Acme', workflowGrantId: randomUUID() } })
        .where(
          inArray(
            platform_integrations.id,
            rows.map(row => row.integrationId)
          )
        );
    }
    mockCreateGrant.mockResolvedValue({ kind: 'unavailable' });
    const run = () =>
      enrollUnenrolledGitForgeGrants({
        userId: first.manager.id,
        headers: headers(),
        webSessionId,
      });
    expect((await run())[surface].failed).toBe(10);
    const cursorKey = `git-forge-auto-enroll:cursor:${first.manager.id}:${surface}`;
    expect(mockRedisSet).toHaveBeenCalledWith(cursorKey, rows[9].integrationId, { ex: 3600 });
    // Make the earlier rows retryable again, so only resuming at the cursor reaches the tail.
    for (const key of redisStrings.keys())
      if (key.startsWith('git-forge-auto-enroll:err:')) redisStrings.delete(key);
    mockCreateGrant.mockClear();
    expect((await run())[surface].failed).toBe(2);
    expect(mockCreateGrant.mock.calls.map(([, , request]) => request.org)).toEqual(
      rows.slice(10).map(row => row.organizationId)
    );
    expect(redisStrings.has(cursorKey)).toBe(false);
    mockCreateGrant.mockClear();
    expect((await run())[surface].failed).toBe(10);
    expect(mockCreateGrant.mock.calls[0][2].org).toBe(rows[0].organizationId);
  }
);

describe('enrollUnenrolledGitForgeGrants', () => {
  it('resolves the browser session once per pass across both surfaces', async () => {
    const first = await workspaceFixture();
    await workspaceFixture({ ownerUserId: first.manager.id });
    await codeReviewFixture({ ownerUserId: first.manager.id });

    const summary = await enrollUnenrolledGitForgeGrants({
      userId: first.manager.id,
      headers: headers(),
      webSessionId,
    });

    expect(summary.bitbucketWorkspace.enrolled).toBe(3);
    expect(summary.bitbucketCodeReview.enrolled).toBe(1);
    expect(mockResolveGrantSession).toHaveBeenCalledTimes(1);
    expect(mockCreateGrant).toHaveBeenCalledTimes(4);
  });

  it('does not resolve the browser session when no candidate reaches minting', async () => {
    await enrollUnenrolledGitForgeGrants({
      userId: randomUUID(),
      headers: headers(),
      webSessionId,
    });

    expect(mockResolveGrantSession).not.toHaveBeenCalled();
    expect(mockCreateGrant).not.toHaveBeenCalled();
  });
  it('counts an unrecorded orphan as failed rather than skipped', async () => {
    const { manager } = await workspaceFixture();
    mockEnrollWorkspaceBind.mockResolvedValueOnce('skipped');
    const insert = jest.spyOn(db, 'insert').mockImplementationOnce(() => {
      throw new Error('primary unavailable');
    });
    mockRedisCommit.mockRejectedValueOnce(new Error('redis down'));
    mockRetireWorkspaceGrant.mockRejectedValueOnce(new Error('uts down'));

    try {
      const summary = await enrollUnenrolledGitForgeGrants({
        userId: manager.id,
        headers: headers(),
        webSessionId,
      });
      expect(summary.bitbucketWorkspace).toEqual({ ...EMPTY, failed: 1 });
    } finally {
      insert.mockRestore();
    }
  });

  it('preserves the mint in Redis after a failed Postgres write and UTS retirement, then promotes and drains it', async () => {
    const { manager, organizationId, integrationId } = await workspaceFixture();
    const grantId = randomUUID();
    mockCreateGrant.mockResolvedValueOnce({ kind: 'created', grantId });
    mockEnrollWorkspaceBind.mockResolvedValueOnce('skipped');
    mockRetireWorkspaceGrant.mockRejectedValueOnce(new Error('uts down'));
    const insert = jest.spyOn(db, 'insert').mockImplementationOnce(() => {
      throw new Error('primary unavailable');
    });
    const run = () =>
      enrollUnenrolledGitForgeGrants({ userId: manager.id, headers: headers(), webSessionId });
    try {
      expect((await run()).bitbucketWorkspace).toEqual({ ...EMPTY, skipped: 1 });
    } finally {
      insert.mockRestore();
    }
    await expect(storedIntent(grantId)).resolves.toBeUndefined();
    expect(redisHashes.get(BITBUCKET_AUTO_ENROLL_ORPHANS_KEY)?.get(grantId)).toEqual(
      JSON.stringify({ platform: 'bitbucketWorkspace', organizationId, integrationId, grantId })
    );
    // Redis backoff can expire while the orphan is still pending.
    redisStrings.clear();
    mockCreateGrant.mockClear();
    expect((await run()).bitbucketWorkspace).toEqual({ ...EMPTY, skipped: 1 });
    expect(mockCreateGrant).not.toHaveBeenCalled();

    await expect(drainBitbucketAutoEnrollOrphans(Date.now() + 5_000)).resolves.toEqual({
      scanned: 1,
      retired: 1,
      skipped: 0,
    });
    expect(mockRetireWorkspaceGrant).toHaveBeenCalledTimes(2);
    expect(mockRetireWorkspaceGrant).toHaveBeenLastCalledWith(grantId, organizationId);
    expect(redisHashes.get(BITBUCKET_AUTO_ENROLL_ORPHANS_KEY)?.has(grantId)).toBe(false);
    await expect(storedIntent(grantId)).resolves.toBeUndefined();
    expect((await run()).bitbucketWorkspace).toEqual({ ...EMPTY, enrolled: 1 });
  });

  it('preserves a grant when Postgres cannot confirm its bind and never revokes a live binding after recovery', async () => {
    const { manager, organizationId, integrationId } = await workspaceFixture();
    const grantId = randomUUID();
    mockCreateGrant.mockResolvedValueOnce({ kind: 'created', grantId });
    mockEnrollWorkspaceBind.mockRejectedValueOnce(new Error('bind outcome unknown'));
    const transaction = jest
      .spyOn(db, 'transaction')
      .mockRejectedValueOnce(new Error('primary unavailable'));
    const insert = jest.spyOn(db, 'insert').mockImplementationOnce(() => {
      throw new Error('primary unavailable');
    });
    try {
      const result = await enrollUnenrolledGitForgeGrants({
        userId: manager.id,
        headers: headers(),
        webSessionId,
      });
      expect(result.bitbucketWorkspace).toEqual({ ...EMPTY, failed: 1 });
    } finally {
      transaction.mockRestore();
      insert.mockRestore();
    }
    expect(redisHashes.get(BITBUCKET_AUTO_ENROLL_ORPHANS_KEY)?.has(grantId)).toBe(true);
    expect(mockRetireWorkspaceGrant).not.toHaveBeenCalled();

    await db
      .update(platform_integrations)
      .set({ metadata: { displayName: 'Acme', workflowGrantId: grantId } })
      .where(
        and(
          eq(platform_integrations.id, integrationId),
          eq(platform_integrations.owned_by_organization_id, organizationId)
        )
      );
    await expect(drainBitbucketAutoEnrollOrphans(Date.now() + 5_000)).resolves.toEqual({
      scanned: 1,
      retired: 0,
      skipped: 1,
    });
    expect(mockRetireWorkspaceGrant).not.toHaveBeenCalled();
    expect(redisHashes.get(BITBUCKET_AUTO_ENROLL_ORPHANS_KEY)?.has(grantId)).toBe(false);
    await expect(storedIntent(grantId)).resolves.toBeUndefined();
  });

  it('does not mint when reading backoff uses the remaining budget', async () => {
    const { manager } = await workspaceFixture();
    const deadlineAt = Date.now() + 5000;
    const clock = jest.spyOn(Date, 'now');
    mockMget.mockImplementationOnce(async (...keys) => {
      clock.mockReturnValue(deadlineAt);
      return keys.map(() => null);
    });
    try {
      await enrollUnenrolledGitForgeGrants({
        userId: manager.id,
        headers: headers(),
        webSessionId,
        deadlineAt,
      });
      expect(mockMget).toHaveBeenCalledTimes(1);
      expect(mockCreateGrant).not.toHaveBeenCalled();
    } finally {
      clock.mockRestore();
    }
  });

  it('refuses a bearer request, which carries no browser consent', async () => {
    const { manager } = await workspaceFixture();

    await expect(
      enrollUnenrolledGitForgeGrants({
        userId: manager.id,
        headers: new Headers({ cookie: SESSION_A, authorization: 'Bearer fixture' }),
        webSessionId,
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
      webSessionId,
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
        webSessionId,
      });

      expect(summary.bitbucketWorkspace.enrolled).toBe(1);
      await expect(storedMetadata(integrationId)).resolves.toHaveProperty(
        BITBUCKET_WORKSPACE_GRANT_ID_KEY
      );
    }
  );

  it('never enrolls a child organization where the user is only a direct member', async () => {
    const manager = await insertTestUser();
    const child = await createOrganization('Auto enroll direct member');
    await addUserToOrganization(child.id, manager.id, 'member');
    const { integrationId } = await workspaceFixture({
      ownerUserId: manager.id,
      organizationId: child.id,
    });

    const summary = await enrollUnenrolledGitForgeGrants({
      userId: manager.id,
      headers: headers(),
      webSessionId,
    });

    expect(summary.bitbucketWorkspace).toEqual(EMPTY);
    expect(mockCreateGrant).not.toHaveBeenCalled();
    await expect(storedMetadata(integrationId)).resolves.not.toHaveProperty(
      BITBUCKET_WORKSPACE_GRANT_ID_KEY
    );
  });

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
      webSessionId,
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
      webSessionId,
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
      webSessionId,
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
      webSessionId,
    });

    expect(mockEnrollWorkspaceBind).toHaveBeenCalled();
    expect(summary.bitbucketWorkspace.enrolled).toBe(1);
    expect(mockRetireWorkspaceGrant).not.toHaveBeenCalled();
    await expect(storedIntent(minted)).resolves.toBeUndefined();
    await expect(storedMetadata(integrationId)).resolves.toMatchObject({
      [BITBUCKET_WORKSPACE_GRANT_ID_KEY]: minted,
    });
  });

  it('persists retirement while Redis and UTS are down, blocks reminting, and drains after disconnect', async () => {
    const { manager, organizationId, integrationId } = await workspaceFixture();
    const grantId = randomUUID();
    const run = () =>
      enrollUnenrolledGitForgeGrants({ userId: manager.id, headers: headers(), webSessionId });
    mockCreateGrant.mockResolvedValue({ kind: 'created', grantId });
    mockEnrollWorkspaceBind.mockResolvedValueOnce('skipped');
    mockRedisSet.mockRejectedValue(new Error('redis write failed'));
    mockRetireWorkspaceGrant.mockRejectedValueOnce(new Error('uts down'));

    expect((await run()).bitbucketWorkspace).toEqual({ ...EMPTY, skipped: 1 });
    await expect(storedIntent(grantId)).resolves.toMatchObject({
      grant_id: grantId,
      organization_id: organizationId,
      platform_integration_id: integrationId,
      platform: 'bitbucketWorkspace',
    });
    mockCreateGrant.mockClear();
    expect((await run()).bitbucketWorkspace).toEqual({ ...EMPTY, skipped: 1 });
    expect(mockCreateGrant).not.toHaveBeenCalled();

    await disconnectBitbucketWorkspaceAccessToken({
      organizationId,
      actorUserId: manager.id,
      integrationId,
      authority: 'member',
    });
    await expect(storedIntent(grantId)).resolves.toMatchObject({ grant_id: grantId });
    mockGetRedis.mockRejectedValue(new Error('redis down'));
    await expect(drainBitbucketAutoEnrollOrphans(Date.now() + 5_000)).resolves.toMatchObject({
      retired: 1,
    });
    expect(mockRetireWorkspaceGrant).toHaveBeenLastCalledWith(grantId, organizationId);
    await expect(storedIntent(grantId)).resolves.toBeUndefined();
  });

  it('discards an intent whose grant the database already binds without retiring it', async () => {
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
    await recordBitbucketGrantRetirementIntentsInTx(db, [
      { platform: 'bitbucketWorkspace', organizationId, integrationId, grantId: bound },
    ]);

    const drained = await drainBitbucketAutoEnrollOrphans(Date.now() + 5_000);

    await expect(storedIntent(bound)).resolves.toBeUndefined();
    expect(mockRetireWorkspaceGrant).not.toHaveBeenCalled();
    expect(drained.skipped).toBe(1);
  });

  it('drains at most ten due entries and leaves backed-off entries out of the next pass', async () => {
    await recordBitbucketGrantRetirementIntentsInTx(
      db,
      Array.from({ length: 12 }, () => ({
        platform: 'bitbucketWorkspace',
        organizationId: randomUUID(),
        integrationId: randomUUID(),
        grantId: randomUUID(),
      }))
    );
    mockRetireWorkspaceGrant.mockRejectedValue(new Error('uts down'));
    await expect(drainBitbucketAutoEnrollOrphans(Date.now() + 5_000)).resolves.toEqual({
      scanned: 10,
      retired: 0,
      skipped: 10,
    });
    expect(mockRetireWorkspaceGrant).toHaveBeenCalledTimes(10);
    const firstGrant = mockRetireWorkspaceGrant.mock.calls[0][0];
    const failed = await storedIntent(firstGrant);
    expect(failed?.attempt).toBe(1);
    expect(Date.parse(failed?.next_attempt_at ?? '')).toBeGreaterThan(Date.now());
    mockRetireWorkspaceGrant.mockResolvedValue(undefined);
    await expect(drainBitbucketAutoEnrollOrphans(Date.now() + 5_000)).resolves.toEqual({
      scanned: 2,
      retired: 2,
      skipped: 0,
    });
    await expect(storedIntent(firstGrant)).resolves.toMatchObject({ attempt: 1 });
  });

  it('keeps an orphan pending when the binding lock times out', async () => {
    const { organizationId, integrationId } = await workspaceFixture();
    const grantId = randomUUID();
    await recordBitbucketGrantRetirementIntentsInTx(db, [
      { platform: 'bitbucketWorkspace', organizationId, integrationId, grantId },
    ]);

    await db.transaction(async tx => {
      await tx.execute(
        sql`SELECT pg_advisory_xact_lock(hashtextextended(${buildBitbucketOrganizationCredentialLockKey(organizationId)}, 0))`
      );
      const drained = await drainBitbucketAutoEnrollOrphans(Date.now() + 5_000);
      expect(drained).toEqual({ scanned: 1, retired: 0, skipped: 1 });
      expect(mockRetireWorkspaceGrant).not.toHaveBeenCalled();
      await expect(storedIntent(grantId)).resolves.toMatchObject({ attempt: 1 });
    });

    await db
      .update(bitbucket_grant_retirement_intents)
      .set({ next_attempt_at: sql`now()` })
      .where(eq(bitbucket_grant_retirement_intents.grant_id, grantId));
    await expect(drainBitbucketAutoEnrollOrphans(Date.now() + 5_000)).resolves.toMatchObject({
      retired: 1,
    });
    expect(mockRetireWorkspaceGrant).toHaveBeenCalledWith(grantId, organizationId);
  });

  it('enrolls an enabled Bitbucket Code Reviewer with no grant row', async () => {
    const { manager, workspaceUuid, integrationId } = await codeReviewFixture();
    const minted = randomUUID();
    mockCreateGrant.mockResolvedValue({ kind: 'created', grantId: minted });

    const summary = await enrollUnenrolledGitForgeGrants({
      userId: manager.id,
      headers: headers(),
      webSessionId,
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
      webSessionId,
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
      webSessionId,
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
  it('leaves the connection unchanged on retirement failure, then does not retire again when retrying cleanup', async () => {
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
    retireWorkflowGrant.mockRejectedValueOnce(new Error('uts down')).mockResolvedValue(undefined);
    const beforeDisconnect = jestGlobals.fn<() => Promise<void>>(async () => {
      const [row] = await db
        .select({
          authInvalidAt: platform_integrations.auth_invalid_at,
          metadata: platform_integrations.metadata,
        })
        .from(platform_integrations)
        .where(eq(platform_integrations.id, integrationId));
      expect(row).toMatchObject({
        authInvalidAt: null,
        metadata: { disconnecting: true, workflowGrantSubjectId: null },
      });
      expect(row?.metadata).not.toHaveProperty('workflowGrantId');
      if (beforeDisconnect.mock.calls.length === 1) throw new Error('cleanup down');
    });

    const input = {
      organizationId,
      actorUserId: manager.id,
      integrationId,
      authority: 'member' as const,
      beforeDisconnect,
      retireWorkflowGrant,
    };
    await expect(disconnectBitbucketWorkspaceAccessToken(input)).rejects.toThrow('uts down');
    expect(beforeDisconnect).not.toHaveBeenCalled();
    expect(retireWorkflowGrant).toHaveBeenCalledTimes(1);
    const [row] = await db
      .select({
        id: platform_integrations.id,
        authInvalidAt: platform_integrations.auth_invalid_at,
        metadata: platform_integrations.metadata,
      })
      .from(platform_integrations)
      .where(eq(platform_integrations.id, integrationId));
    expect(row).toMatchObject({ id: integrationId, authInvalidAt: null });
    expect(row?.metadata).toMatchObject({
      [BITBUCKET_WORKSPACE_GRANT_ID_KEY]: bound,
    });
    expect(row?.metadata).not.toHaveProperty('disconnecting');
    await expect(disconnectBitbucketWorkspaceAccessToken(input)).rejects.toThrow('cleanup down');
    expect(retireWorkflowGrant).toHaveBeenCalledTimes(2);
    await expect(disconnectBitbucketWorkspaceAccessToken(input)).resolves.toEqual({
      integrationId,
    });
    expect(beforeDisconnect).toHaveBeenCalledTimes(2);
    expect(retireWorkflowGrant).toHaveBeenCalledTimes(2);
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

      await holder.query(`UPDATE platform_integrations SET metadata = $1::jsonb WHERE id = $2`, [
        JSON.stringify({
          displayName: 'Acme',
          [BITBUCKET_WORKSPACE_GRANT_ID_KEY]: bound,
          [BITBUCKET_WORKSPACE_GRANT_SUBJECT_KEY]: manager.id,
        }),
        integrationId,
      ]);
      await holder.query('COMMIT');
      await disconnect;

      expect(retireWorkflowGrant).toHaveBeenCalledWith(bound);
      expect(retireWorkflowGrant).toHaveBeenCalledTimes(1);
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

describe('Bitbucket Code Reviewer enrollment during disconnect', () => {
  it('refuses both Code Reviewer bind paths once disconnect has fenced the integration', async () => {
    const { manager, organizationId, workspaceUuid, integrationId, configId } =
      await codeReviewFixture();
    await db
      .update(platform_integrations)
      .set({ metadata: { displayName: 'Acme', workflowGrantId: randomUUID() } })
      .where(eq(platform_integrations.id, integrationId));
    const retireWorkflowGrant = jestGlobals.fn<(grantId: string) => Promise<void>>();
    retireWorkflowGrant.mockResolvedValue(undefined);
    const allowDelete = Promise.withResolvers<void>();
    const fenced = Promise.withResolvers<void>();
    const disconnect = disconnectBitbucketWorkspaceAccessToken({
      organizationId,
      integrationId,
      actorUserId: manager.id,
      authority: 'member',
      retireWorkflowGrant,
      beforeDisconnect: async () => {
        fenced.resolve();
        await allowDelete.promise;
      },
    });
    await fenced.promise;
    try {
      const interactive = enrollBitbucketCodeReviewGrant({
        headers: headers(),
        userId: manager.id,
        organizationId,
        workspace: { integrationId, workspaceUuid, workspaceSlug: 'acme' },
        keepLive: false,
      });
      const background = enrollUnenrolledBitbucketCodeReviewGrant({
        organizationId,
        configId,
        integrationId,
        workspaceUuid,
        userId: manager.id,
        grantId: randomUUID(),
      });
      await expect(interactive).resolves.toEqual({ kind: 'denied' });
      await expect(background).resolves.toBe('skipped');
      expect(retireWorkflowGrant).toHaveBeenCalledTimes(1);
    } finally {
      allowDelete.resolve();
      await disconnect;
    }
  });

  it.each(['interactive', 'background'] as const)(
    'revokes a %s enrollment bound while disconnect retires the workspace grant',
    async path => {
      const { manager, organizationId, workspaceUuid, integrationId, configId } =
        await codeReviewFixture();
      await db
        .update(platform_integrations)
        .set({ metadata: { displayName: 'Acme', workflowGrantId: randomUUID() } })
        .where(eq(platform_integrations.id, integrationId));
      const retiring = Promise.withResolvers<void>();
      const allowRetirement = Promise.withResolvers<void>();
      const retireWorkflowGrant = jestGlobals.fn<(grantId: string) => Promise<void>>(async () => {
        retiring.resolve();
        await allowRetirement.promise;
      });
      const minted = randomUUID();
      mockCreateGrant.mockResolvedValue({ kind: 'created', grantId: minted });
      let revokedRows: { grantId: string; revokedAt: string | null }[] = [];
      const beforeDisconnect = jestGlobals.fn<() => Promise<void>>(async () => {
        await revokeBitbucketCodeReviewGrants(organizationId, integrationId);
        revokedRows = await db
          .select({
            grantId: bitbucket_code_review_grants.grant_id,
            revokedAt: bitbucket_code_review_grants.revoked_at,
          })
          .from(bitbucket_code_review_grants)
          .where(eq(bitbucket_code_review_grants.platform_integration_id, integrationId));
      });
      const disconnect = disconnectBitbucketWorkspaceAccessToken({
        organizationId,
        integrationId,
        actorUserId: manager.id,
        authority: 'member',
        retireWorkflowGrant,
        beforeDisconnect,
      });
      await retiring.promise;
      try {
        const enrollment =
          path === 'interactive'
            ? await enrollBitbucketCodeReviewGrant({
                headers: headers(),
                userId: manager.id,
                organizationId,
                workspace: { integrationId, workspaceUuid, workspaceSlug: 'acme' },
                keepLive: false,
              })
            : await enrollUnenrolledBitbucketCodeReviewGrant({
                organizationId,
                configId,
                integrationId,
                workspaceUuid,
                userId: manager.id,
                grantId: minted,
              });
        expect(enrollment).toEqual(path === 'interactive' ? { kind: 'enrolled' } : 'enrolled');
        expect(mockEndCodeReviewGrant).not.toHaveBeenCalled();
      } finally {
        allowRetirement.resolve();
        await disconnect;
      }
      expect(beforeDisconnect).toHaveBeenCalledTimes(1);
      expect(revokedRows).toEqual([{ grantId: minted, revokedAt: expect.any(String) }]);
      expect(mockEndCodeReviewGrant).toHaveBeenCalledTimes(1);
      expect(mockEndCodeReviewGrant).toHaveBeenCalledWith(minted, organizationId);
    }
  );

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
    mockEndCodeReviewGrant.mockRejectedValueOnce(new Error('uts down'));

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
    await expect(storedIntent(autoEnrolled)).resolves.toMatchObject({
      platform: 'bitbucketCodeReview',
    });
    await expect(drainBitbucketAutoEnrollOrphans(Date.now() + 5_000)).resolves.toMatchObject({
      retired: 1,
    });
    expect(mockEndCodeReviewGrant).toHaveBeenCalledTimes(2);
    expect(mockEndCodeReviewGrant).toHaveBeenLastCalledWith(autoEnrolled, organizationId);
    await expect(storedIntent(autoEnrolled)).resolves.toBeUndefined();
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
    const unused = randomUUID();
    mockCreateGrant.mockImplementation(async () => {
      await db.insert(bitbucket_code_review_grants).values({
        grant_id: winner,
        organization_id: organizationId,
        platform_integration_id: integrationId,
        workspace_uuid: workspaceUuid,
        kilo_user_id: manager.id,
      });
      return { kind: 'created', grantId: unused };
    });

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

describe('shared direct organization manager membership rule', () => {
  it('admits owner, admin, and billing_manager and rejects plain members', () => {
    expect(isDirectOrganizationManagerRole('owner')).toBe(true);
    expect(isDirectOrganizationManagerRole('admin')).toBe(true);
    expect(isDirectOrganizationManagerRole('billing_manager')).toBe(true);
    expect(isDirectOrganizationManagerRole('member')).toBe(false);
  });

  it('loads only direct manager organizations, excluding direct members and inherited parent roles', async () => {
    const manager = await insertTestUser();
    const parent = await createTestOrganization('Direct manager parent', manager.id, 0);
    const inheritedChild = await createOrganization('Direct manager inherited child');
    await db
      .update(organizations)
      .set({ parent_organization_id: parent.id })
      .where(eq(organizations.id, inheritedChild.id));
    const directMemberChild = await createOrganization('Direct manager plain member child');
    await addUserToOrganization(directMemberChild.id, manager.id, 'member');
    const directManagerChild = await createOrganization('Direct manager billing child');
    await addUserToOrganization(directManagerChild.id, manager.id, 'billing_manager');

    const organizationIds = await loadDirectManagerOrganizationIds(db, manager.id);

    expect(organizationIds).toEqual(expect.arrayContaining([parent.id, directManagerChild.id]));
    expect(organizationIds).not.toContain(inheritedChild.id);
    expect(organizationIds).not.toContain(directMemberChild.id);
  });
});
