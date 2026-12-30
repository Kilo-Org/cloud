import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import { ORGANIZATION_MANAGE_ROLES } from '@kilocode/app-shared/organizations';
import type * as SlackRouterModule from './slack-router';

const mockGetInstallation = jest.fn<() => Promise<unknown>>();
const mockResolveOwner = jest.fn<
  (
    ctx: unknown,
    organizationId?: string
  ) => { type: 'user'; id: string } | { type: 'org'; id: string }
>((_ctx, organizationId) =>
  organizationId ? { type: 'org', id: organizationId } : { type: 'user', id: 'user-1' }
);
const mockResolveAuthorizedOwner = jest.fn<
  (
    ctx: unknown,
    organizationId?: string,
    roles?: readonly string[]
  ) => Promise<{ type: 'user'; id: string } | { type: 'org'; id: string }>
>(async () => ({ type: 'user', id: 'user-1' }));
const mockRequireActiveSubscriptionOrTrial = jest.fn<(organizationId: string) => Promise<void>>();
const mockEnsureOrganizationAccess = jest.fn<(...args: unknown[]) => Promise<void>>();
const mockUninstallApp = jest.fn<(...args: unknown[]) => Promise<{ success: boolean }>>();
const mockTestConnection = jest.fn<(...args: unknown[]) => Promise<{ success: boolean }>>();
const mockUpdateModel = jest.fn<(...args: unknown[]) => Promise<{ success: boolean }>>();
const mockRemoveDbRowOnly = jest.fn<(...args: unknown[]) => Promise<{ success: boolean }>>();
const mockCreateAuditLog = jest.fn<(...args: unknown[]) => Promise<void>>();

jest.mock('@/lib/integrations/slack-service', () => ({
  getInstallation: mockGetInstallation,
  getMissingSlackScopes: () => [],
  uninstallApp: (...args: unknown[]) => mockUninstallApp(...args),
  testConnection: (...args: unknown[]) => mockTestConnection(...args),
  updateModel: (...args: unknown[]) => mockUpdateModel(...args),
  removeDbRowOnly: (...args: unknown[]) => mockRemoveDbRowOnly(...args),
  deleteSlackAdapterInstallation: jest.fn(),
}));

jest.mock('@/lib/bot-identity', () => ({
  unlinkTeamKiloUsers: jest.fn(),
}));

jest.mock('@/lib/integrations/resolve-owner', () => ({
  resolveOwner: (ctx: unknown, organizationId?: string) => mockResolveOwner(ctx, organizationId),
  resolveAuthorizedOwner: (...args: Parameters<typeof mockResolveAuthorizedOwner>) =>
    mockResolveAuthorizedOwner(...args),
  optionalOrgInput: { _def: { typeName: 'ZodOptional' } },
}));

jest.mock('@kilocode/web-shared/lib/trpc/init', () => {
  interface FakeProcedure {
    meta: (meta: unknown) => FakeProcedure;
    input: (input: unknown) => FakeProcedure;
    query: (resolver: unknown) => unknown;
    mutation: (resolver: unknown) => unknown;
  }
  const procedure: FakeProcedure = {
    meta: () => procedure,
    input: () => procedure,
    query: resolver => resolver,
    mutation: resolver => resolver,
  };
  return {
    baseProcedure: procedure,
    createTRPCRouter: (routes: Record<string, unknown>) => routes,
  };
});

jest.mock('@kilocode/web-shared/routers/organizations/utils', () => ({
  ensureOrganizationAccess: (...args: unknown[]) => mockEnsureOrganizationAccess(...args),
}));

jest.mock('@kilocode/web-shared/lib/organizations/trial-middleware', () => ({
  requireActiveSubscriptionOrTrial: (organizationId: string) =>
    mockRequireActiveSubscriptionOrTrial(organizationId),
}));

jest.mock('@kilocode/web-shared/lib/organizations/organization-audit-logs', () => ({
  createAuditLog: (...args: unknown[]) => mockCreateAuditLog(...args),
}));

jest.mock('@kilocode/uts-contracts', () => ({
  KILO_API_UTS_SCOPES: { organizationsIntegrationsWrite: 'test-scope' },
}));

const { slackRouter } = jest.requireActual<typeof SlackRouterModule>('./slack-router');
const { getInstallation, uninstallApp, testConnection, updateModel, devRemoveDbRowOnly } =
  slackRouter as unknown as {
    getInstallation: (request: {
      ctx: Record<string, unknown>;
      input?: { organizationId?: string };
    }) => Promise<unknown>;
    uninstallApp: (request: {
      ctx: Record<string, unknown>;
      input?: { organizationId?: string };
    }) => Promise<unknown>;
    testConnection: (request: {
      ctx: Record<string, unknown>;
      input?: { organizationId?: string };
    }) => Promise<unknown>;
    updateModel: (request: {
      ctx: Record<string, unknown>;
      input: { organizationId?: string; modelSlug: string };
    }) => Promise<unknown>;
    devRemoveDbRowOnly: (request: {
      ctx: Record<string, unknown>;
      input?: { organizationId?: string };
    }) => Promise<unknown>;
  };

describe('slackRouter organization authorization', () => {
  const organizationId = '00000000-0000-4000-8000-000000000001';
  const ctx = {
    user: {
      id: 'user-1',
      google_user_email: 'user@example.com',
      google_user_name: 'User',
    },
  };

  beforeEach(() => {
    mockGetInstallation.mockReset();
    mockResolveOwner.mockClear();
    mockResolveAuthorizedOwner
      .mockReset()
      .mockImplementation(async (_ctx, orgId) =>
        orgId ? { type: 'org', id: orgId } : { type: 'user', id: 'user-1' }
      );
    mockEnsureOrganizationAccess.mockReset().mockResolvedValue(undefined);
    mockRequireActiveSubscriptionOrTrial.mockReset().mockResolvedValue(undefined);
    mockUninstallApp.mockReset().mockResolvedValue({ success: true });
    mockTestConnection.mockReset().mockResolvedValue({ success: true });
    mockUpdateModel.mockReset().mockResolvedValue({ success: true });
    mockRemoveDbRowOnly.mockReset().mockResolvedValue({ success: true });
    mockCreateAuditLog.mockReset().mockResolvedValue(undefined);
  });

  const organizationMutations = [
    {
      name: 'uninstallApp',
      invoke: (input: { organizationId?: string }) => uninstallApp({ ctx, input }),
      expectedRoles: ORGANIZATION_MANAGE_ROLES as readonly string[] | null,
    },
    {
      name: 'updateModel',
      invoke: (input: { organizationId?: string }) =>
        updateModel({
          ctx,
          input: { organizationId: input.organizationId, modelSlug: 'test/model' },
        }),
      expectedRoles: ORGANIZATION_MANAGE_ROLES as readonly string[] | null,
    },
    {
      name: 'devRemoveDbRowOnly',
      invoke: async (input: { organizationId?: string }) => {
        const replaced = jest.replaceProperty(process, 'env', {
          ...process.env,
          NODE_ENV: 'development',
        });
        try {
          return await devRemoveDbRowOnly({ ctx, input });
        } finally {
          replaced.restore();
        }
      },
      expectedRoles: null as readonly string[] | null,
    },
  ];

  function expectAuthorized(organizationId: string | undefined, roles: readonly string[] | null) {
    if (roles === null) {
      expect(mockResolveAuthorizedOwner).toHaveBeenCalledWith(ctx, organizationId);
    } else {
      expect(mockResolveAuthorizedOwner).toHaveBeenCalledWith(ctx, organizationId, roles);
    }
  }

  it.each(organizationMutations)(
    '$name authorizes the manage role before checking the subscription without a duplicate membership check',
    async ({ invoke, expectedRoles }) => {
      const order: string[] = [];
      mockResolveAuthorizedOwner.mockImplementation(async () => {
        order.push('authorize');
        return { type: 'org', id: organizationId };
      });
      mockRequireActiveSubscriptionOrTrial.mockImplementation(async () => {
        order.push('subscription');
      });

      await invoke({ organizationId });

      expectAuthorized(organizationId, expectedRoles);
      expect(mockRequireActiveSubscriptionOrTrial).toHaveBeenCalledWith(organizationId);
      expect(mockEnsureOrganizationAccess).not.toHaveBeenCalled();
      expect(order).toEqual(['authorize', 'subscription']);
    }
  );

  it.each(organizationMutations)(
    '$name skips the subscription gate when authorization fails',
    async ({ invoke }) => {
      mockResolveAuthorizedOwner.mockRejectedValue(new Error('forbidden'));

      await expect(invoke({ organizationId })).rejects.toThrow('forbidden');

      expect(mockRequireActiveSubscriptionOrTrial).not.toHaveBeenCalled();
      expect(mockUninstallApp).not.toHaveBeenCalled();
      expect(mockUpdateModel).not.toHaveBeenCalled();
      expect(mockRemoveDbRowOnly).not.toHaveBeenCalled();
    }
  );

  it.each(organizationMutations)(
    '$name bypasses the subscription gate for personal scope',
    async ({ invoke, expectedRoles }) => {
      await invoke({});

      expectAuthorized(undefined, expectedRoles);
      expect(mockRequireActiveSubscriptionOrTrial).not.toHaveBeenCalled();
      expect(mockEnsureOrganizationAccess).not.toHaveBeenCalled();
    }
  );

  it('keeps the explicit organization access check for getInstallation', async () => {
    mockGetInstallation.mockResolvedValue(null);

    await getInstallation({ ctx, input: { organizationId } });

    expect(mockEnsureOrganizationAccess).toHaveBeenCalledWith(ctx, organizationId);
    expect(mockResolveOwner).toHaveBeenCalledWith(ctx, organizationId);
  });

  it('reports an active installation carrying suspended_at as not installed', async () => {
    mockGetInstallation.mockResolvedValue({
      platform_account_id: 'synthetic-workspace',
      platform_account_login: 'Synthetic Workspace',
      integration_status: 'active',
      suspended_at: '2026-06-25T18:00:00.000Z',
      suspended_by: 'synthetic-admin',
      scopes: [],
      installed_at: '2026-01-01T00:00:00.000Z',
      metadata: null,
    });

    const result = await getInstallation({ ctx });

    expect(result).toMatchObject({
      installed: false,
      installation: {
        status: 'active',
        suspendedAt: '2026-06-25T18:00:00.000Z',
      },
    });
  });

  it('keeps the explicit organization access check and subscription gate for testConnection', async () => {
    await testConnection({ ctx, input: { organizationId } });

    expect(mockEnsureOrganizationAccess).toHaveBeenCalledWith(ctx, organizationId);
    expect(mockRequireActiveSubscriptionOrTrial).toHaveBeenCalledWith(organizationId);
    expect(mockResolveOwner).toHaveBeenCalledWith(ctx, organizationId);
    expect(mockTestConnection).toHaveBeenCalledWith({ type: 'org', id: organizationId });
  });
});
