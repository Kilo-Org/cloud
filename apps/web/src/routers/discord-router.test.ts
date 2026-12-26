import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import type { PlatformIntegration } from '@kilocode/db/schema';
import { ORGANIZATION_BILLING_ROLES } from '@kilocode/app-shared/organizations';
import type * as DiscordRouterModule from './discord-router';

const mockGetInstallation = jest.fn<() => Promise<PlatformIntegration | null>>();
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
  getInstallation: mockGetInstallation,
  getDiscordGuildId: (
    integration: Pick<PlatformIntegration, 'platform_installation_id' | 'platform_account_id'>
  ) => integration.platform_installation_id ?? integration.platform_account_id ?? null,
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
const { getInstallation, uninstallApp, updateModel, devRemoveDbRowOnly } =
  discordRouter as unknown as {
    getInstallation: (input: Record<string, unknown>) => Promise<unknown>;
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

function installation(overrides: Record<string, unknown>) {
  return {
    id: 'integration-1',
    platform_installation_id: null,
    platform_account_id: null,
    platform_account_login: 'Test Server',
    scopes: 'bot guilds',
    installed_at: '2026-01-01T00:00:00.000Z',
    metadata: { model_slug: 'test/model' },
    integration_status: 'active',
    ...overrides,
  } as unknown as PlatformIntegration;
}

describe('discordRouter.getInstallation', () => {
  beforeEach(() => {
    mockGetInstallation.mockReset();
  });

  it('reports the canonical installation guild ID when the account column is null', async () => {
    mockGetInstallation.mockResolvedValue(
      installation({
        platform_installation_id: '123456789012345678',
        platform_account_id: null,
      })
    );

    const result = (await getInstallation({})) as {
      installed: boolean;
      installation: { guildId: string | null };
    };

    expect(result.installation.guildId).toBe('123456789012345678');
  });

  it('prefers the canonical installation guild ID over a diverged account guild ID', async () => {
    mockGetInstallation.mockResolvedValue(
      installation({
        platform_installation_id: '123456789012345678',
        platform_account_id: '999999999999999999',
      })
    );

    const result = (await getInstallation({})) as {
      installation: { guildId: string | null };
    };

    expect(result.installation.guildId).toBe('123456789012345678');
  });

  it('falls back to the legacy account guild ID when installation ID is null', async () => {
    mockGetInstallation.mockResolvedValue(
      installation({
        platform_installation_id: null,
        platform_account_id: '123456789012345678',
      })
    );

    const result = (await getInstallation({})) as {
      installation: { guildId: string | null };
    };

    expect(result.installation.guildId).toBe('123456789012345678');
  });
});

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
