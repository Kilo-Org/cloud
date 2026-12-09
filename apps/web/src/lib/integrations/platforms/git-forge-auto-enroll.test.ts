import { randomUUID } from 'node:crypto';
import { jest as jestGlobals } from '@jest/globals';
import {
  agent_configs,
  bitbucket_code_review_grants,
  organization_memberships,
  organizations,
  platform_integrations,
  user_github_app_tokens,
  user_github_forge_grants,
} from '@kilocode/db/schema';
import { GITLAB_FORGE_GRANT_METADATA_KEY } from '@kilocode/worker-utils/gitlab-credential';
import { BITBUCKET_CODE_REVIEW_SCOPES } from '@kilocode/uts-contracts';
import { eq } from 'drizzle-orm';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { createOrganization } from '@kilocode/web-shared/lib/organizations/organizations';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import type { repairGitLabForgeGrantEnrollment } from '@/lib/integrations/gitlab-service';
import type * as GitForgeGrants from './git-forge-grants';
import type { revokeGitHubUserAuthorizationGrant } from './github/forge-grant';
import {
  BITBUCKET_WORKSPACE_GRANT_ID_KEY,
  BITBUCKET_WORKSPACE_GRANT_SUBJECT_KEY,
} from './bitbucket/workspace-access-token-credentials';
import {
  enrollUnenrolledGitForgeGrants,
  isGitForgeAutoEnrollCandidate,
  scheduleGitForgeAutoEnroll,
  type GitForgeAutoEnrollCounts,
} from './git-forge-auto-enroll';

const GITHUB_SCOPE = 'git-token-service:github-user-authorizations.read';
const BITBUCKET_WORKSPACE_SCOPE = 'git-token-service:bitbucket.workspace-access-token';
const BITBUCKET_CODE_REVIEW_SCOPE = Object.values(BITBUCKET_CODE_REVIEW_SCOPES)[0];

const mockCreateGrant = jestGlobals.fn<typeof GitForgeGrants.createGitForgeGrant>();
const mockRetireWorkspaceGrant =
  jestGlobals.fn<typeof GitForgeGrants.retireBitbucketWorkspaceAccessTokenGrant>();
const mockEndCodeReviewGrant =
  jestGlobals.fn<typeof GitForgeGrants.endBitbucketCodeReviewWorkflowGrant>();
const mockRevokeGitHubGrant = jestGlobals.fn<typeof revokeGitHubUserAuthorizationGrant>();
const mockRepairGitLab = jestGlobals.fn<typeof repairGitLabForgeGrantEnrollment>();
const mockRedisSet = jestGlobals.fn<
  (key: string, value: string, options: unknown) => Promise<'OK' | null>
>();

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

jest.mock('./github/forge-grant', () => ({
  ...jest.requireActual('./github/forge-grant'),
  revokeGitHubUserAuthorizationGrant: (input: { grantId: string; generation: string }) =>
    mockRevokeGitHubGrant(input),
}));

jest.mock('@/lib/integrations/gitlab-service', () => ({
  repairGitLabForgeGrantEnrollment: (
    owner: { type: 'user' | 'org'; id: string },
    userId: string,
    options?: { headers?: Headers; signal?: AbortSignal }
  ) => mockRepairGitLab(owner, userId, options),
}));

jest.mock('@kilocode/web-shared/lib/redis', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/redis'),
  getDeferredRedisClient: async () => ({ set: mockRedisSet }),
}));

const EMPTY: GitForgeAutoEnrollCounts = { enrolled: 0, skipped: 0, failed: 0, denied: 0 };
const headers = () => new Headers({ cookie: 'kilo-web=fixture-session' });

beforeEach(() => {
  jest.resetAllMocks();
  delete process.env.UTS_FORGE_GRANT_AUTO_ENROLL;
  mockCreateGrant.mockResolvedValue({ kind: 'created', grantId: randomUUID() });
  mockRedisSet.mockResolvedValue('OK');
  mockRetireWorkspaceGrant.mockResolvedValue(undefined);
  mockEndCodeReviewGrant.mockResolvedValue(undefined);
  mockRevokeGitHubGrant.mockResolvedValue(true);
  mockRepairGitLab.mockResolvedValue('enrolled');
});

async function githubFixture() {
  const user = await insertTestUser();
  const generation = randomUUID();
  const [token] = await db
    .insert(user_github_app_tokens)
    .values({
      kilo_user_id: user.id,
      github_app_type: 'standard',
      credential_source: 'github_app',
      github_user_id: randomUUID(),
      github_login: 'fixture-login',
      access_token_encrypted: 'opaque',
      access_token_expires_at: new Date(Date.now() + 3_600_000).toISOString(),
      refresh_token_encrypted: 'opaque',
      refresh_token_expires_at: new Date(Date.now() + 86_400_000).toISOString(),
      connection_generation: generation,
    })
    .returning({ id: user_github_app_tokens.id });
  return { user, generation, tokenId: token.id };
}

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

async function codeReviewFixture() {
  const manager = await insertTestUser();
  const organization = await createTestOrganization('Auto enroll code review', manager.id, 0);
  const workspaceUuid = randomUUID();
  const [integration] = await db
    .insert(platform_integrations)
    .values({
      owned_by_organization_id: organization.id,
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
      owned_by_organization_id: organization.id,
      agent_type: 'code_review',
      platform: 'bitbucket',
      created_by: manager.id,
      is_enabled: true,
      config: {},
    })
    .returning({ id: agent_configs.id });
  return {
    manager,
    organization,
    workspaceUuid,
    integrationId: integration.id,
    configId: config.id,
  };
}

async function gitlabFixture(input: { owner: 'user' | 'org'; tombstone?: boolean }) {
  const user = await insertTestUser();
  const organization =
    input.owner === 'org' ? await createTestOrganization('Auto enroll gitlab', user.id, 0) : null;
  const metadata = input.tombstone ? { [GITLAB_FORGE_GRANT_METADATA_KEY]: null } : {};
  const [integration] = await db
    .insert(platform_integrations)
    .values({
      owned_by_organization_id: organization?.id ?? null,
      owned_by_user_id: organization === null ? user.id : null,
      created_by_user_id: user.id,
      platform: 'gitlab',
      integration_type: 'pat',
      platform_account_id: randomUUID(),
      platform_account_login: 'fixture-user',
      integration_status: 'active',
      metadata,
    })
    .returning({ id: platform_integrations.id });
  await db.insert(agent_configs).values({
    owned_by_organization_id: organization?.id ?? null,
    owned_by_user_id: organization === null ? user.id : null,
    agent_type: 'code_review',
    platform: 'gitlab',
    created_by: user.id,
    is_enabled: true,
    config: { selected_repository_ids: ['123'] },
  });
  return { user, organization, integrationId: integration.id };
}

async function storedMetadata(integrationId: string): Promise<unknown> {
  const [row] = await db
    .select({ metadata: platform_integrations.metadata })
    .from(platform_integrations)
    .where(eq(platform_integrations.id, integrationId));
  return row.metadata;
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
  it('claims one Redis window per user and enrolls once inside it', async () => {
    const { user } = await githubFixture();
    const minted = randomUUID();
    mockCreateGrant.mockResolvedValue({ kind: 'created', grantId: minted });

    const firstHeaders = headers();
    await scheduleGitForgeAutoEnroll({ user, headersList: firstHeaders });
    await scheduleGitForgeAutoEnroll({ user, headersList: headers() });

    expect(mockRedisSet).toHaveBeenNthCalledWith(1, `git-forge-auto-enroll:${user.id}`, '1', {
      nx: true,
      ex: 300,
    });
    expect(mockRedisSet).toHaveBeenCalledTimes(2);
    expect(mockCreateGrant).toHaveBeenCalledTimes(1);
  });

  it('skips the window when Redis says another request owns it', async () => {
    const { user } = await githubFixture();
    mockRedisSet.mockResolvedValueOnce('OK').mockResolvedValueOnce(null);
    mockCreateGrant.mockResolvedValue({ kind: 'created', grantId: randomUUID() });

    await scheduleGitForgeAutoEnroll({ user, headersList: headers() });
    await scheduleGitForgeAutoEnroll({ user, headersList: headers() });

    expect(mockCreateGrant).toHaveBeenCalledTimes(1);
  });

  it('enrolls anyway when Redis is unreachable', async () => {
    const { user, generation } = await githubFixture();
    const minted = randomUUID();
    mockRedisSet.mockRejectedValueOnce(new Error('redis down'));
    mockCreateGrant.mockResolvedValue({ kind: 'created', grantId: minted });

    await scheduleGitForgeAutoEnroll({ user, headersList: headers() });

    const rows = await db
      .select({ grantId: user_github_forge_grants.grant_id })
      .from(user_github_forge_grants)
      .where(eq(user_github_forge_grants.connection_generation, generation));
    expect(rows).toEqual([{ grantId: minted }]);
  });
});

describe('enrollUnenrolledGitForgeGrants', () => {
  it('refuses a bearer request, which carries no browser consent', async () => {
    const { user } = await githubFixture();
    await expect(
      enrollUnenrolledGitForgeGrants({
        userId: user.id,
        headers: new Headers({ authorization: 'Bearer fixture' }),
      })
    ).resolves.toEqual({
      github: EMPTY,
      bitbucketWorkspace: EMPTY,
      bitbucketCodeReview: EMPTY,
      gitlab: EMPTY,
    });
    expect(mockCreateGrant).not.toHaveBeenCalled();
  });

  it('enrolls a live personal GitHub connection from the captured headers', async () => {
    const { user, generation } = await githubFixture();
    const minted = randomUUID();
    mockCreateGrant.mockResolvedValue({ kind: 'created', grantId: minted });
    const captured = headers();

    const summary = await enrollUnenrolledGitForgeGrants({ userId: user.id, headers: captured });

    expect(summary.github).toEqual({ enrolled: 1, skipped: 0, failed: 0, denied: 0 });
    expect(mockCreateGrant).toHaveBeenCalledWith(captured, user.id, { scopes: [GITHUB_SCOPE] });
    const rows = await db
      .select({
        grantId: user_github_forge_grants.grant_id,
        environment: user_github_forge_grants.environment,
      })
      .from(user_github_forge_grants)
      .where(eq(user_github_forge_grants.connection_generation, generation));
    expect(rows).toEqual([{ grantId: minted, environment: 'development' }]);
  });

  it('retires the minted GitHub grant when another writer bound the connection first', async () => {
    const { user, generation, tokenId } = await githubFixture();
    const minted = randomUUID();
    const winner = randomUUID();
    mockCreateGrant.mockImplementation(async () => {
      await db.insert(user_github_forge_grants).values({
        grant_id: winner,
        authorization_id: tokenId,
        connection_generation: generation,
        environment: 'development',
      });
      return { kind: 'created', grantId: minted };
    });

    const summary = await enrollUnenrolledGitForgeGrants({ userId: user.id, headers: headers() });

    expect(summary.github).toEqual({ enrolled: 0, skipped: 1, failed: 0, denied: 0 });
    expect(mockRevokeGitHubGrant).toHaveBeenCalledWith({ grantId: minted, generation });
    const rows = await db
      .select({ grantId: user_github_forge_grants.grant_id })
      .from(user_github_forge_grants)
      .where(eq(user_github_forge_grants.connection_generation, generation));
    expect(rows).toEqual([{ grantId: winner }]);
  });

  it('counts a refused GitHub consent without writing a binding', async () => {
    const { user, generation } = await githubFixture();
    mockCreateGrant.mockResolvedValue({ kind: 'denied' });

    const summary = await enrollUnenrolledGitForgeGrants({ userId: user.id, headers: headers() });

    expect(summary.github).toEqual({ enrolled: 0, skipped: 0, failed: 0, denied: 1 });
    const rows = await db
      .select({ grantId: user_github_forge_grants.grant_id })
      .from(user_github_forge_grants)
      .where(eq(user_github_forge_grants.connection_generation, generation));
    expect(rows).toEqual([]);
  });

  it('enrolls a Bitbucket workspace connection the user manages', async () => {
    const { manager, organizationId, integrationId } = await workspaceFixture();
    const minted = randomUUID();
    mockCreateGrant.mockResolvedValue({ kind: 'created', grantId: minted });

    const summary = await enrollUnenrolledGitForgeGrants({
      userId: manager.id,
      headers: headers(),
    });

    expect(summary.bitbucketWorkspace).toEqual({
      enrolled: 1,
      skipped: 0,
      failed: 0,
      denied: 0,
    });
    expect(mockCreateGrant).toHaveBeenCalledWith(expect.any(Headers), manager.id, {
      scopes: [BITBUCKET_WORKSPACE_SCOPE],
      org: organizationId,
    });
    await expect(storedMetadata(integrationId)).resolves.toMatchObject({
      [BITBUCKET_WORKSPACE_GRANT_ID_KEY]: minted,
      [BITBUCKET_WORKSPACE_GRANT_SUBJECT_KEY]: manager.id,
    });
  });

  it('enrolls a child organization through the parent organization owner role', async () => {
    const manager = await insertTestUser();
    const parent = await createTestOrganization('Auto enroll parent', manager.id, 0);
    const child = await createOrganization('Auto enroll child');
    await db
      .update(organizations)
      .set({ parent_organization_id: parent.id })
      .where(eq(organizations.id, child.id));
    const { integrationId } = await workspaceFixture({
      ownerUserId: manager.id,
      organizationId: child.id,
    });
    const minted = randomUUID();
    mockCreateGrant.mockResolvedValue({ kind: 'created', grantId: minted });

    const summary = await enrollUnenrolledGitForgeGrants({
      userId: manager.id,
      headers: headers(),
    });

    expect(summary.bitbucketWorkspace.enrolled).toBe(1);
    await expect(storedMetadata(integrationId)).resolves.toMatchObject({
      [BITBUCKET_WORKSPACE_GRANT_ID_KEY]: minted,
      [BITBUCKET_WORKSPACE_GRANT_SUBJECT_KEY]: manager.id,
    });
  });

  it('leaves an inherited member without a manager role out', async () => {
    const manager = await insertTestUser();
    const member = await insertTestUser();
    const organization = await createTestOrganization('Auto enroll member', manager.id, 0);
    await db.insert(organization_memberships).values({
      organization_id: organization.id,
      kilo_user_id: member.id,
      role: 'member',
    });
    const { integrationId } = await workspaceFixture({
      ownerUserId: manager.id,
      organizationId: organization.id,
    });
    mockCreateGrant.mockResolvedValue({ kind: 'created', grantId: randomUUID() });

    const summary = await enrollUnenrolledGitForgeGrants({
      userId: member.id,
      headers: headers(),
    });

    expect(summary.bitbucketWorkspace).toEqual(EMPTY);
    expect(mockCreateGrant).not.toHaveBeenCalled();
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
    const { manager, organization, workspaceUuid, integrationId } = await codeReviewFixture();
    await db.insert(bitbucket_code_review_grants).values({
      grant_id: randomUUID(),
      organization_id: organization.id,
      platform_integration_id: integrationId,
      workspace_uuid: workspaceUuid,
      kilo_user_id: manager.id,
      revoked_at: new Date().toISOString(),
    });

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
    const { manager, organization, workspaceUuid, integrationId } = await codeReviewFixture();
    const minted = randomUUID();
    const winner = randomUUID();
    const workspaceGrant = randomUUID();
    mockCreateGrant.mockImplementation(async (_headers, _userId, request) => {
      if (!request.scopes.includes(BITBUCKET_CODE_REVIEW_SCOPE)) {
        return { kind: 'created', grantId: workspaceGrant };
      }
      await db.insert(bitbucket_code_review_grants).values({
        grant_id: winner,
        organization_id: organization.id,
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
    expect(mockEndCodeReviewGrant).toHaveBeenCalledWith(minted, organization.id);
    const rows = await db
      .select({ grantId: bitbucket_code_review_grants.grant_id })
      .from(bitbucket_code_review_grants)
      .where(eq(bitbucket_code_review_grants.platform_integration_id, integrationId));
    expect(rows).toEqual([{ grantId: winner }]);
  });

  it('repairs a personal GitLab connection with the captured headers', async () => {
    const { user } = await gitlabFixture({ owner: 'user' });
    const captured = headers();

    const summary = await enrollUnenrolledGitForgeGrants({ userId: user.id, headers: captured });

    expect(summary.gitlab).toEqual({ enrolled: 1, skipped: 0, failed: 0, denied: 0 });
    expect(mockRepairGitLab).toHaveBeenCalledWith(
      { type: 'user', id: user.id },
      user.id,
      expect.objectContaining({ headers: captured, signal: expect.any(AbortSignal) })
    );
  });

  it('repairs a GitLab connection whose binding is a null tombstone', async () => {
    const { user } = await gitlabFixture({ owner: 'user', tombstone: true });

    const summary = await enrollUnenrolledGitForgeGrants({ userId: user.id, headers: headers() });

    expect(summary.gitlab.enrolled).toBe(1);
    expect(mockRepairGitLab).toHaveBeenCalledTimes(1);
  });

  it('repairs an organization GitLab connection as the managing user', async () => {
    const { user } = await gitlabFixture({ owner: 'org' });

    const summary = await enrollUnenrolledGitForgeGrants({ userId: user.id, headers: headers() });

    expect(summary.gitlab.enrolled).toBe(1);
    expect(mockRepairGitLab).toHaveBeenCalledWith(
      { type: 'org', id: expect.any(String) },
      user.id,
      expect.objectContaining({ headers: expect.any(Headers) })
    );
  });

  it('counts a revoked GitLab subject as denied and an outage as failed', async () => {
    const revoked = await gitlabFixture({ owner: 'user' });
    mockRepairGitLab.mockResolvedValueOnce('subject_revoked');
    await expect(
      enrollUnenrolledGitForgeGrants({ userId: revoked.user.id, headers: headers() })
    ).resolves.toMatchObject({ gitlab: { ...EMPTY, denied: 1 } });

    const outage = await gitlabFixture({ owner: 'user' });
    mockRepairGitLab.mockResolvedValueOnce('unavailable');
    await expect(
      enrollUnenrolledGitForgeGrants({ userId: outage.user.id, headers: headers() })
    ).resolves.toMatchObject({ gitlab: { ...EMPTY, failed: 1 } });
  });

  it('keeps enrolling sibling platforms when one mint is denied', async () => {
    const manager = await insertTestUser();
    const generation = randomUUID();
    await db.insert(user_github_app_tokens).values({
      kilo_user_id: manager.id,
      github_app_type: 'standard',
      credential_source: 'github_app',
      github_user_id: randomUUID(),
      github_login: 'fixture-login',
      access_token_encrypted: 'opaque',
      access_token_expires_at: new Date(Date.now() + 3_600_000).toISOString(),
      refresh_token_encrypted: 'opaque',
      refresh_token_expires_at: new Date(Date.now() + 86_400_000).toISOString(),
      connection_generation: generation,
    });
    const { integrationId } = await workspaceFixture({ ownerUserId: manager.id });
    const workspaceGrant = randomUUID();
    mockCreateGrant.mockImplementation(async (_headers, _userId, request) =>
      request.scopes.includes(GITHUB_SCOPE)
        ? { kind: 'denied' }
        : { kind: 'created', grantId: workspaceGrant }
    );

    const summary = await enrollUnenrolledGitForgeGrants({
      userId: manager.id,
      headers: headers(),
    });

    expect(summary.github.denied).toBe(1);
    expect(summary.bitbucketWorkspace.enrolled).toBe(1);
    const githubRows = await db
      .select({ grantId: user_github_forge_grants.grant_id })
      .from(user_github_forge_grants)
      .where(eq(user_github_forge_grants.connection_generation, generation));
    expect(githubRows).toEqual([]);
    await expect(storedMetadata(integrationId)).resolves.toMatchObject({
      [BITBUCKET_WORKSPACE_GRANT_ID_KEY]: workspaceGrant,
    });
  });
});
