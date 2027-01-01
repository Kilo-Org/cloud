import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import { ORGANIZATION_BILLING_ROLES } from '@kilocode/app-shared/organizations';
import type * as DiscordRouterModule from './discord-router';

const mockResolveAuthorizedOwner = jest.fn<
  (
    ctx: unknown,
    organizationId?: string,
    roles?: readonly string[]
  ) => Promise<{ type: 'user'; id: string }>
>(async () => ({ type: 'user', id: 'user-1' }));
const mockUninstallApp = jest.fn<(...args: unknown[]) => Promise<{ success: boolean }>>();
const mockUpdateModel = jest.fn<(...args: unknown[]) => Promise<{ success: boolean }>>();
const mockRemoveDbRowOnly = jest.fn<(...args: unknown[]) => Promise<{ success: boolean }>>();

jest.mock('@/lib/integrations/discord-service', () => ({
  uninstallApp: (...args: unknown[]) => mockUninstallApp(...args),
  testConnection: jest.fn(),
  updateModel: (...args: unknown[]) => mockUpdateModel(...args),
  removeDbRowOnly: (...args: unknown[]) => mockRemoveDbRowOnly(...args),
}));

jest.mock('@/lib/integrations/resolve-owner', () => ({
  resolveOwner: () => ({ type: 'user', id: 'user-1' }),
  resolveAuthorizedOwner: (ctx: unknown, organizationId?: string, roles?: readonly string[]) =>
    mockResolveAuthorizedOwner(ctx, organizationId, roles),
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

jest.mock('@/lib/integrations/core/health', () => ({
  isPlatformIntegrationActive: () => true,
}));

jest.mock('@kilocode/web-shared/routers/organizations/utils', () => ({
  ensureOrganizationAccess: jest.fn(),
}));

jest.mock('@kilocode/web-shared/lib/organizations/organization-audit-logs', () => ({
  createAuditLog: jest.fn(),
}));

jest.mock('@kilocode/uts-contracts', () => ({
  KILO_API_UTS_SCOPES: { organizationsIntegrationsWrite: 'test-scope' },
}));

const { discordRouter } = jest.requireActual<typeof DiscordRouterModule>('./discord-router');
const { uninstallApp, updateModel, devRemoveDbRowOnly } = discordRouter as unknown as {
  uninstallApp: (request: {
    ctx: Record<string, unknown>;
    input: { organizationId?: string };
  }) => Promise<unknown>;
  updateModel: (request: {
    ctx: Record<string, unknown>;
    input: { organizationId?: string; modelSlug: string };
  }) => Promise<unknown>;
  devRemoveDbRowOnly: (request: {
    ctx: Record<string, unknown>;
    input: { organizationId?: string };
  }) => Promise<unknown>;
};

describe('discordRouter organization role handling', () => {
  const organizationId = '00000000-0000-4000-8000-000000000001';
  const ctx = {
    user: {
      id: 'user-1',
      google_user_email: 'user@example.com',
      google_user_name: 'User',
    },
  };

  beforeEach(() => {
    mockResolveAuthorizedOwner.mockClear();
    mockUninstallApp.mockReset().mockResolvedValue({ success: true });
    mockUpdateModel.mockReset().mockResolvedValue({ success: true });
    mockRemoveDbRowOnly.mockReset().mockResolvedValue({ success: true });
  });

  it('keeps billing managers for uninstallApp', async () => {
    await uninstallApp({ ctx, input: { organizationId } });

    expect(mockResolveAuthorizedOwner).toHaveBeenCalledWith(
      ctx,
      organizationId,
      ORGANIZATION_BILLING_ROLES
    );
  });

  it('keeps billing managers for updateModel', async () => {
    await updateModel({ ctx, input: { organizationId, modelSlug: 'test/model' } });

    expect(mockResolveAuthorizedOwner).toHaveBeenCalledWith(
      ctx,
      organizationId,
      ORGANIZATION_BILLING_ROLES
    );
  });

  it('keeps billing managers for devRemoveDbRowOnly', async () => {
    const replaced = jest.replaceProperty(process, 'env', {
      ...process.env,
      NODE_ENV: 'development',
    });
    try {
      await devRemoveDbRowOnly({ ctx, input: { organizationId } });
    } finally {
      replaced.restore();
    }

    expect(mockResolveAuthorizedOwner).toHaveBeenCalledWith(
      ctx,
      organizationId,
      ORGANIZATION_BILLING_ROLES
    );
  });
});
