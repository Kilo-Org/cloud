import { beforeAll, beforeEach, describe, expect, it } from '@jest/globals';
import { platform_integrations, type Organization, type User } from '@kilocode/db/schema';
import { and, eq } from 'drizzle-orm';
import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  addUserToOrganization,
  createOrganization,
} from '@kilocode/web-shared/lib/organizations/organizations';
import { createCallerForUser } from '@/routers/test-utils';
import { createCallerFactory } from '@kilocode/web-shared/lib/trpc/init';
import { rootRouter } from '@/routers/root-router';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { GITLAB_PROJECT_NOT_IN_CACHE_MESSAGE } from '@/lib/integrations/platforms/gitlab/project-scope';

// @swc/jest only hoists `jest.mock` calls when `jest` is the GLOBAL binding, so
// `jest` is not imported from '@jest/globals' here. Same pattern as
// cloud-agent-next-router.branches.test.ts.
const mockFetchGitLabCredential = jest.fn();
jest.mock('@/lib/integrations/platforms/gitlab/credential-broker-client', () => ({
  ...jest.requireActual('@/lib/integrations/platforms/gitlab/credential-broker-client'),
  fetchGitLabCredential: (...a: unknown[]) => mockFetchGitLabCredential(...a),
}));

const mockConnectWithPAT = jest.fn();
jest.mock('@/lib/integrations/gitlab-service', () => ({
  ...jest.requireActual('@/lib/integrations/gitlab-service'),
  connectWithPAT: (...a: unknown[]) => mockConnectWithPAT(...a),
}));

const mockFetchGitLabBranches = jest.fn();
jest.mock('@/lib/integrations/platforms/gitlab/adapter', () => ({
  ...jest.requireActual('@/lib/integrations/platforms/gitlab/adapter'),
  fetchGitLabBranches: (...a: unknown[]) => mockFetchGitLabBranches(...a),
}));

let organization: Organization;
let member: User;

beforeAll(async () => {
  const owner = await insertTestUser();
  member = await insertTestUser();
  organization = await createOrganization(`GitLab router ${crypto.randomUUID()}`, owner.id);
  await addUserToOrganization(organization.id, member.id, 'member');
});

describe('gitlabRouter.getInstallation', () => {
  it('allows organization members to read installation status', async () => {
    const caller = await createCallerForUser(member.id);

    await expect(
      caller.gitlab.getInstallation({ organizationId: organization.id })
    ).resolves.toEqual({ installed: false, installation: null });
  });

  it.each([
    ['suspended_at', { suspended_at: new Date().toISOString() }],
    ['auth_invalid_at', { auth_invalid_at: new Date().toISOString() }],
  ] as const)('does not report an integration with %s as installed', async (_field, state) => {
    await db
      .delete(platform_integrations)
      .where(eq(platform_integrations.owned_by_organization_id, organization.id));
    await db.insert(platform_integrations).values({
      owned_by_organization_id: organization.id,
      platform: 'gitlab',
      integration_type: 'oauth',
      platform_installation_id: crypto.randomUUID(),
      integration_status: 'active',
      repository_access: 'all',
      ...state,
    });
    const caller = await createCallerForUser(member.id);

    const result = await caller.gitlab.getInstallation({ organizationId: organization.id });

    expect(result.installed).toBe(false);
    expect(result.installation).not.toBeNull();
  });

  async function insertInstallation(overrides: Partial<typeof platform_integrations.$inferInsert>) {
    await db
      .delete(platform_integrations)
      .where(eq(platform_integrations.owned_by_organization_id, organization.id));
    const [row] = await db
      .insert(platform_integrations)
      .values({
        owned_by_organization_id: organization.id,
        platform: 'gitlab',
        integration_type: 'pat',
        integration_status: 'active',
        repository_access: 'all',
        platform_account_id: '42',
        platform_account_login: 'gl-account',
        metadata: {
          gitlab_instance_url: 'https://gitlab.example.com',
          token_expires_at: '2026-12-31T00:00:00.000Z',
          auth_type: 'pat',
        },
        ...overrides,
      })
      .returning();
    return row;
  }

  const repositories = Array.from({ length: 15 }, (_, index) => ({
    id: index + 1,
    name: `repo-${index + 1}`,
    full_name: `group/repo-${index + 1}`,
    private: true,
  }));

  it('returns a bounded repository preview with the total repository count', async () => {
    const integration = await insertInstallation({ repositories });
    const caller = await createCallerForUser(member.id);

    const result = await caller.gitlab.getInstallation({ organizationId: organization.id });

    expect(result.installed).toBe(true);
    expect(result.installation).toMatchObject({
      id: integration.id,
      accountId: '42',
      accountLogin: 'gl-account',
      instanceUrl: 'https://gitlab.example.com',
      repositoryCount: 15,
      tokenExpiresAt: '2026-12-31T00:00:00.000Z',
      authType: 'pat',
    });
    expect(result.installation?.repositories).toHaveLength(10);
    expect(result.installation?.repositories?.map(repository => repository.id)).toEqual([
      1, 2, 3, 4, 5, 6, 7, 8, 9, 10,
    ]);
  });

  it('preserves the null versus empty repository snapshot distinction', async () => {
    await insertInstallation({ repositories: [] });
    const caller = await createCallerForUser(member.id);

    const empty = await caller.gitlab.getInstallation({ organizationId: organization.id });
    expect(empty.installation?.repositories).toEqual([]);
    expect(empty.installation?.repositoryCount).toBe(0);

    await insertInstallation({ repositories: null });
    const missing = await caller.gitlab.getInstallation({ organizationId: organization.id });
    expect(missing.installation?.repositories).toBeNull();
    expect(missing.installation?.repositoryCount).toBeNull();
  });

  it('omits repositories and repositoryCount when includeRepositories is false', async () => {
    await insertInstallation({ repositories });
    const caller = await createCallerForUser(member.id);

    const result = await caller.gitlab.getInstallation({
      organizationId: organization.id,
      includeRepositories: false,
    });

    expect(result.installed).toBe(true);
    expect(result.installation).toMatchObject({
      accountId: '42',
      accountLogin: 'gl-account',
      instanceUrl: 'https://gitlab.example.com',
      tokenExpiresAt: '2026-12-31T00:00:00.000Z',
      authType: 'pat',
    });
    expect(result.installation?.repositories).toBeNull();
    expect(result.installation?.repositoryCount).toBeNull();
  });

  it('falls back to default instance URL and auth type when metadata lacks them', async () => {
    await insertInstallation({ metadata: null, repositories: [] });
    const caller = await createCallerForUser(member.id);

    const result = await caller.gitlab.getInstallation({ organizationId: organization.id });

    expect(result.installation?.instanceUrl).toBe('https://gitlab.com');
    expect(result.installation?.authType).toBe('oauth');
    expect(result.installation?.tokenExpiresAt).toBeNull();
  });
});

describe('gitlabRouter.listBranches', () => {
  /** A cached project: nested namespace, mixed casing as GitLab stores it. */
  const cachedProject = {
    id: 41,
    name: 'Repo',
    full_name: 'Group/Sub/Repo',
    private: true,
  };

  async function insertIntegration(overrides: Partial<typeof platform_integrations.$inferInsert>) {
    await db
      .delete(platform_integrations)
      .where(eq(platform_integrations.owned_by_organization_id, organization.id));
    const [row] = await db
      .insert(platform_integrations)
      .values({
        owned_by_organization_id: organization.id,
        platform: 'gitlab',
        integration_type: 'pat',
        integration_status: 'active',
        repository_access: 'all',
        metadata: { gitlab_instance_url: 'https://gitlab.com', auth_type: 'pat' },
        repositories: [cachedProject],
        repositories_synced_at: '2026-10-01T00:00:00.000Z',
        ...overrides,
      })
      .returning();
    return row;
  }

  beforeEach(() => {
    mockFetchGitLabCredential.mockReset();
    mockFetchGitLabBranches.mockReset();
    mockFetchGitLabCredential.mockResolvedValue({
      status: 'available',
      token: 'glpat-test-token',
      instanceUrl: 'https://gitlab.com',
      glabIsOAuth2: false,
    });
    mockFetchGitLabBranches.mockResolvedValue([
      { name: 'main', default: true, protected: true },
      { name: 'feature/x', default: false, protected: false },
    ]);
  });

  it('lists the branches of a project in the connection cache, addressed by any casing', async () => {
    const integration = await insertIntegration({});
    const caller = await createCallerForUser(member.id);

    const result = await caller.gitlab.listBranches({
      organizationId: organization.id,
      integrationId: integration.id,
      projectPath: '/group/sub/repo/',
    });

    expect(result).toEqual({
      branches: [
        { name: 'main', isDefault: true },
        { name: 'feature/x', isDefault: false },
      ],
    });
    // The provider request carries the connection's canonical project path,
    // not the caller's spelling.
    expect(mockFetchGitLabBranches).toHaveBeenCalledWith(
      'glpat-test-token',
      'Group/Sub/Repo',
      'https://gitlab.com'
    );
  });

  it.each(['other-group/private-project', 'Group/Sub', 'Sub/Repo', 'Group/Sub/Repo-Fork'])(
    'refuses "%s" — outside the connection cache — before any credential is released',
    async projectPath => {
      const integration = await insertIntegration({});
      const caller = await createCallerForUser(member.id);

      await expect(
        caller.gitlab.listBranches({
          organizationId: organization.id,
          integrationId: integration.id,
          projectPath,
        })
      ).rejects.toMatchObject({
        code: 'NOT_FOUND',
        message: GITLAB_PROJECT_NOT_IN_CACHE_MESSAGE,
      });
      expect(mockFetchGitLabCredential).not.toHaveBeenCalled();
      expect(mockFetchGitLabBranches).not.toHaveBeenCalled();
    }
  );

  it('refuses every project when the connection has no cached repositories', async () => {
    const integration = await insertIntegration({
      repositories: null,
      repositories_synced_at: null,
    });
    const caller = await createCallerForUser(member.id);

    await expect(
      caller.gitlab.listBranches({
        organizationId: organization.id,
        integrationId: integration.id,
        projectPath: 'Group/Sub/Repo',
      })
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(mockFetchGitLabCredential).not.toHaveBeenCalled();
    expect(mockFetchGitLabBranches).not.toHaveBeenCalled();
  });

  it('refuses an integration id that does not belong to the caller owner', async () => {
    const otherOwner = await insertTestUser();
    const [foreignRow] = await db
      .insert(platform_integrations)
      .values({
        owned_by_user_id: otherOwner.id,
        platform: 'gitlab',
        integration_type: 'pat',
        integration_status: 'active',
        repository_access: 'all',
        repositories: [cachedProject],
        repositories_synced_at: '2026-10-01T00:00:00.000Z',
      })
      .returning();
    const caller = await createCallerForUser(member.id);

    await expect(
      caller.gitlab.listBranches({
        organizationId: organization.id,
        integrationId: foreignRow.id,
        projectPath: 'Group/Sub/Repo',
      })
    ).rejects.toMatchObject({ code: 'NOT_FOUND', message: 'GitLab integration not found' });
    expect(mockFetchGitLabCredential).not.toHaveBeenCalled();
    expect(mockFetchGitLabBranches).not.toHaveBeenCalled();
  });
});

// A legacy API token or UTS bearer signs the organization it may act in. A subject
// who is a billing member of two organizations must not store a credential in the
// organization its credential does not sign.
describe('gitlabRouter.connectWithPAT credential-organization binding', () => {
  let organizationA: Organization;
  let organizationB: Organization;
  let billingManager: User;

  beforeAll(async () => {
    const owner = await insertTestUser();
    billingManager = await insertTestUser();
    organizationA = await createOrganization(`GitLab PAT A ${crypto.randomUUID()}`, owner.id);
    organizationB = await createOrganization(`GitLab PAT B ${crypto.randomUUID()}`, owner.id);
    // Billing membership of both organizations: the membership check alone admits either.
    await addUserToOrganization(organizationA.id, billingManager.id, 'billing_manager');
    await addUserToOrganization(organizationB.id, billingManager.id, 'billing_manager');
  });

  beforeEach(() => {
    mockConnectWithPAT.mockReset();
    mockConnectWithPAT.mockResolvedValue({
      success: true,
      integration: {
        id: crypto.randomUUID(),
        accountLogin: 'gl-account',
        accountId: '42',
        instanceUrl: 'https://gitlab.com',
      },
    });
  });

  /** A bearer whose own credential signs `signedOrganizationId`. */
  function signedCaller(user: User, signedOrganizationId: string) {
    return createCallerFactory(rootRouter)({
      user,
      authViaToken: true,
      credential: 'human_bearer',
      signedOrganizationId,
    });
  }

  it('refuses a second organization the credential does not sign', async () => {
    const caller = signedCaller(billingManager, organizationA.id);

    await expect(
      caller.gitlab.connectWithPAT({
        token: 'glpat-secret',
        organizationId: organizationB.id,
      })
    ).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'Organization does not match the credential',
    });
    expect(mockConnectWithPAT).not.toHaveBeenCalled();
  });

  it('decides the credential binding before the membership read', async () => {
    // A subject with no membership at all still fails on the credential binding, so the
    // guard cannot be an after-the-fact check on a membership that already admitted it.
    const outsider = await insertTestUser();
    const caller = signedCaller(outsider, organizationA.id);

    await expect(
      caller.gitlab.connectWithPAT({
        token: 'glpat-secret',
        organizationId: organizationB.id,
      })
    ).rejects.toThrow('Organization does not match the credential');
    expect(mockConnectWithPAT).not.toHaveBeenCalled();
  });

  it('stores a credential in the organization the credential signs', async () => {
    const caller = signedCaller(billingManager, organizationA.id);

    await expect(
      caller.gitlab.connectWithPAT({
        token: 'glpat-secret',
        organizationId: organizationA.id,
      })
    ).resolves.toMatchObject({ success: true });
    expect(mockConnectWithPAT).toHaveBeenCalledWith(
      { type: 'org', id: organizationA.id },
      'glpat-secret',
      'https://gitlab.com',
      billingManager.id
    );
  });

  it('refuses a personal connect when the credential signs an organization', async () => {
    const caller = signedCaller(billingManager, organizationA.id);

    // The omitted target is the personal namespace, which the signed credential never covers.
    await expect(caller.gitlab.connectWithPAT({ token: 'glpat-secret' })).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'Organization does not match the credential',
    });
    expect(mockConnectWithPAT).not.toHaveBeenCalled();
  });

  it('leaves a personal connect unchanged', async () => {
    const caller = await createCallerForUser(billingManager.id);

    await expect(caller.gitlab.connectWithPAT({ token: 'glpat-secret' })).resolves.toMatchObject({
      success: true,
    });
    expect(mockConnectWithPAT).toHaveBeenCalledWith(
      { type: 'user', id: billingManager.id },
      'glpat-secret',
      'https://gitlab.com',
      billingManager.id
    );
  });
});

// `regenerateWebhookSecret` constructs the caller's personal owner directly instead of going
// through resolveOwner, so it carries its own tenant guard. A credential signed for an
// organization must not rotate the personal integration while an organization integration is
// also present.
describe('gitlabRouter.regenerateWebhookSecret credential-organization binding', () => {
  let organizationA: Organization;
  let signedUser: User;

  beforeAll(async () => {
    const owner = await insertTestUser();
    signedUser = await insertTestUser();
    organizationA = await createOrganization(`GitLab webhook ${crypto.randomUUID()}`, owner.id);
    await addUserToOrganization(organizationA.id, signedUser.id, 'billing_manager');
    await db.insert(platform_integrations).values([
      {
        owned_by_user_id: signedUser.id,
        owned_by_organization_id: null,
        platform: 'gitlab',
        integration_type: 'pat',
        integration_status: 'active',
        repository_access: 'all',
        metadata: { gitlab_instance_url: 'https://gitlab.com', auth_type: 'pat' },
      },
      {
        owned_by_user_id: null,
        owned_by_organization_id: organizationA.id,
        platform: 'gitlab',
        integration_type: 'pat',
        integration_status: 'active',
        repository_access: 'all',
        metadata: { gitlab_instance_url: 'https://gitlab.com', auth_type: 'pat' },
      },
    ]);
  });

  afterAll(async () => {
    await db
      .delete(platform_integrations)
      .where(
        and(
          eq(platform_integrations.platform, 'gitlab'),
          eq(platform_integrations.owned_by_user_id, signedUser.id)
        )
      );
    await db
      .delete(platform_integrations)
      .where(
        and(
          eq(platform_integrations.platform, 'gitlab'),
          eq(platform_integrations.owned_by_organization_id, organizationA.id)
        )
      );
  });

  function personalIntegration() {
    return db
      .select()
      .from(platform_integrations)
      .where(
        and(
          eq(platform_integrations.platform, 'gitlab'),
          eq(platform_integrations.owned_by_user_id, signedUser.id)
        )
      );
  }

  it('refuses the personal rotation for a signed credential and leaves the secret untouched', async () => {
    const caller = createCallerFactory(rootRouter)({
      user: signedUser,
      authViaToken: true,
      credential: 'human_bearer',
      signedOrganizationId: organizationA.id,
    });

    await expect(caller.gitlab.regenerateWebhookSecret()).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'Organization does not match the credential',
    });

    const [personal] = await personalIntegration();
    expect(personal?.metadata).not.toHaveProperty('webhook_secret');
  });

  it('rotates the personal secret for an unbound credential', async () => {
    const caller = await createCallerForUser(signedUser.id);

    const result = await caller.gitlab.regenerateWebhookSecret();

    expect(result.webhookSecret).toMatch(/^[0-9a-f]{64}$/);
    const [personal] = await personalIntegration();
    expect(personal?.metadata).toMatchObject({ webhook_secret: result.webhookSecret });
    const [organization] = await db
      .select()
      .from(platform_integrations)
      .where(
        and(
          eq(platform_integrations.platform, 'gitlab'),
          eq(platform_integrations.owned_by_organization_id, organizationA.id)
        )
      );
    expect(organization?.metadata).not.toHaveProperty('webhook_secret');
  });
});
