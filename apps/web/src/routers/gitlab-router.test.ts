import { beforeAll, beforeEach, describe, expect, it } from '@jest/globals';
import { platform_integrations, type Organization, type User } from '@kilocode/db/schema';
import { and, eq } from 'drizzle-orm';
import { db, pool } from '@kilocode/web-shared/lib/drizzle';
import {
  addUserToOrganization,
  createOrganization,
} from '@kilocode/web-shared/lib/organizations/organizations';
import { createCallerFactory, createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';
import { createCallerForRouter, type CallerForRouterOptions } from '@/routers/router-test-caller';
import { gitlabRouter } from './gitlab-router';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { GITLAB_PROJECT_NOT_IN_CACHE_MESSAGE } from '@/lib/integrations/platforms/gitlab/project-scope';
import { GITLAB_INSTALLATION_REPOSITORY_PREVIEW_LIMIT } from '@/lib/integrations/gitlab-service';

const testRouter = createTRPCRouter({ gitlab: gitlabRouter });
const createCallerForUser = (userId: string, opts?: CallerForRouterOptions) =>
  createCallerForRouter(testRouter, userId, opts);

type CapturedQuery = { text: string; params: unknown[] };

function readCapturedQuery(call: unknown[]): CapturedQuery {
  const first = call[0];
  let text = '';
  if (typeof first === 'string') {
    text = first;
  } else if (first && typeof first === 'object' && 'text' in first) {
    text = (first as { text?: string }).text ?? '';
  }

  const second = call[1];
  if (second !== undefined) return { text, params: second as unknown[] };
  if (first && typeof first === 'object' && 'values' in first) {
    return { text, params: (first as { values?: unknown[] }).values ?? [] };
  }
  return { text, params: [] };
}

type PlanNode = {
  'Node Type'?: string;
  'Function Name'?: string;
  'Actual Rows'?: number;
  'Actual Loops'?: number;
  'Rows Removed by Filter'?: number;
  'Rows Removed by Index Recheck'?: number;
  Plans?: PlanNode[];
};

function collectPlanNodes(node: PlanNode): PlanNode[] {
  return [node, ...(node.Plans ?? []).flatMap(collectPlanNodes)];
}

function parsePlan(rows: { 'QUERY PLAN': unknown }[]): PlanNode {
  const raw = rows[0]?.['QUERY PLAN'];
  const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
  const plan = (parsed as [{ Plan: PlanNode }] | undefined)?.[0]?.Plan;
  if (!plan) throw new Error('Missing EXPLAIN plan');
  return plan;
}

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

  it('caps the repository preview at 10 in original order and reports the exact total count', async () => {
    const repositories = Array.from({ length: 12 }, (_, index) => ({
      id: index + 1,
      name: `Repo ${index + 1}`,
      full_name: `group/repo-${index + 1}`,
      private: false,
    }));
    await db
      .delete(platform_integrations)
      .where(eq(platform_integrations.owned_by_organization_id, organization.id));
    const [row] = await db
      .insert(platform_integrations)
      .values({
        owned_by_organization_id: organization.id,
        platform: 'gitlab',
        integration_type: 'oauth',
        platform_installation_id: crypto.randomUUID(),
        platform_account_id: 'account-1',
        platform_account_login: 'group',
        integration_status: 'active',
        repository_access: 'all',
        metadata: {
          gitlab_instance_url: 'https://gitlab.example.com',
          token_expires_at: null,
          auth_type: 'pat',
          webhook_secret: 'not-projected',
        },
        repositories,
      })
      .returning();
    const caller = await createCallerForUser(member.id);

    const result = await caller.gitlab.getInstallation({ organizationId: organization.id });

    expect(result.installed).toBe(true);
    expect(result.installation).toMatchObject({
      id: row.id,
      accountId: 'account-1',
      accountLogin: 'group',
      instanceUrl: 'https://gitlab.example.com',
      authType: 'oauth',
      repositoryCount: 12,
    });
    expect(result.installation?.repositories?.map(repo => repo.id)).toEqual([
      1, 2, 3, 4, 5, 6, 7, 8, 9, 10,
    ]);
  });

  it('returns an empty preview and zero count for an empty repositories snapshot', async () => {
    await db
      .delete(platform_integrations)
      .where(eq(platform_integrations.owned_by_organization_id, organization.id));
    const [row] = await db
      .insert(platform_integrations)
      .values({
        owned_by_organization_id: organization.id,
        platform: 'gitlab',
        integration_type: 'oauth',
        platform_installation_id: crypto.randomUUID(),
        platform_account_id: 'account-empty',
        platform_account_login: 'group',
        integration_status: 'active',
        repository_access: 'all',
        metadata: {
          gitlab_instance_url: 'https://gitlab.example.com',
          auth_type: 'oauth',
        },
        repositories: [],
      })
      .returning();
    const caller = await createCallerForUser(member.id);

    const result = await caller.gitlab.getInstallation({ organizationId: organization.id });

    expect(result.installation).toMatchObject({
      id: row.id,
      repositories: [],
      repositoryCount: 0,
    });
  });

  it('stops scanning the repositories array once the preview limit is reached', async () => {
    const overloadRepositories = Array.from({ length: 200 }, (_, index) => ({
      id: index + 1,
      name: `Repo ${index + 1}`,
      full_name: `group/repo-${index + 1}`,
      private: false,
    }));
    await db
      .delete(platform_integrations)
      .where(eq(platform_integrations.owned_by_organization_id, organization.id));
    await db.insert(platform_integrations).values({
      owned_by_organization_id: organization.id,
      platform: 'gitlab',
      integration_type: 'oauth',
      platform_installation_id: crypto.randomUUID(),
      platform_account_id: 'account-large',
      platform_account_login: 'group',
      integration_status: 'active',
      repository_access: 'all',
      metadata: {
        gitlab_instance_url: 'https://gitlab.example.com',
        auth_type: 'oauth',
      },
      repositories: overloadRepositories,
    });
    const caller = await createCallerForUser(member.id);

    const querySpy = jest.spyOn(pool, 'query');
    let captured: CapturedQuery | undefined;
    try {
      await caller.gitlab.getInstallation({ organizationId: organization.id });
      captured = (querySpy.mock.calls as unknown as unknown[][])
        .map(readCapturedQuery)
        .find(query => query.text.includes('jsonb_array_elements'));
    } finally {
      querySpy.mockRestore();
    }

    if (!captured) throw new Error('getInstallation did not query the repositories preview');
    const { rows } = await pool.query<{ 'QUERY PLAN': unknown }>(
      `EXPLAIN (ANALYZE, TIMING OFF, FORMAT JSON) ${captured.text}`,
      captured.params
    );
    const previewScans = collectPlanNodes(parsePlan(rows)).filter(
      node => node['Function Name'] === 'jsonb_array_elements'
    );
    expect(previewScans.length).toBeGreaterThan(0);
    const scannedElements = previewScans.reduce(
      (total, node) =>
        total +
        ((node['Actual Rows'] ?? 0) +
          (node['Rows Removed by Filter'] ?? 0) +
          (node['Rows Removed by Index Recheck'] ?? 0)) *
          (node['Actual Loops'] ?? 1),
      0
    );
    expect(scannedElements).toBeGreaterThan(0);
    expect(scannedElements).toBeLessThanOrEqual(GITLAB_INSTALLATION_REPOSITORY_PREVIEW_LIMIT);
  });

  it('omits the repository snapshot and count when the preview is not requested', async () => {
    const repositories = Array.from({ length: 12 }, (_, index) => ({
      id: index + 1,
      name: `Repo ${index + 1}`,
      full_name: `group/repo-${index + 1}`,
      private: false,
    }));
    await db
      .delete(platform_integrations)
      .where(eq(platform_integrations.owned_by_organization_id, organization.id));
    const [row] = await db
      .insert(platform_integrations)
      .values({
        owned_by_organization_id: organization.id,
        platform: 'gitlab',
        integration_type: 'oauth',
        platform_installation_id: crypto.randomUUID(),
        platform_account_id: 'account-2',
        platform_account_login: 'group',
        integration_status: 'active',
        repository_access: 'all',
        metadata: {
          gitlab_instance_url: 'https://gitlab.example.com',
          auth_type: 'oauth',
        },
        repositories,
      })
      .returning();
    const caller = await createCallerForUser(member.id);

    const result = await caller.gitlab.getInstallation({
      organizationId: organization.id,
      includeRepositoriesPreview: false,
    });

    expect(result.installed).toBe(true);
    expect(result.installation).toMatchObject({
      id: row.id,
      accountId: 'account-2',
      instanceUrl: 'https://gitlab.example.com',
      authType: 'oauth',
      repositories: null,
      repositoryCount: null,
    });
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
    return createCallerFactory(testRouter)({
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
    const caller = createCallerFactory(testRouter)({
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

describe('gitlabRouter.disconnect organization roles', () => {
  let organizationWithIntegration: Organization;
  let billingManager: User;
  let member: User;

  beforeAll(async () => {
    const owner = await insertTestUser();
    billingManager = await insertTestUser();
    member = await insertTestUser();
    organizationWithIntegration = await createOrganization(
      `GitLab disconnect ${crypto.randomUUID()}`,
      owner.id
    );
    await addUserToOrganization(
      organizationWithIntegration.id,
      billingManager.id,
      'billing_manager'
    );
    await addUserToOrganization(organizationWithIntegration.id, member.id, 'member');
  });

  beforeEach(async () => {
    mockFetchGitLabCredential.mockReset();
    mockFetchGitLabCredential.mockResolvedValue({ status: 'not_connected' });
    await db
      .delete(platform_integrations)
      .where(eq(platform_integrations.owned_by_organization_id, organizationWithIntegration.id));
    await db.insert(platform_integrations).values({
      owned_by_organization_id: organizationWithIntegration.id,
      platform: 'gitlab',
      integration_type: 'pat',
      integration_status: 'active',
      repository_access: 'all',
      metadata: { gitlab_instance_url: 'https://gitlab.com', auth_type: 'pat' },
    });
  });

  it('allows a billing manager to disconnect the organization integration', async () => {
    const caller = await createCallerForUser(billingManager.id);

    await expect(
      caller.gitlab.disconnect({ organizationId: organizationWithIntegration.id })
    ).resolves.toEqual({ success: true });
    const [integration] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.owned_by_organization_id, organizationWithIntegration.id));
    expect(integration?.integration_status).toBe('suspended');
  });

  it('rejects disconnect by an ordinary member', async () => {
    const caller = await createCallerForUser(member.id);

    await expect(
      caller.gitlab.disconnect({ organizationId: organizationWithIntegration.id })
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
  });
});
