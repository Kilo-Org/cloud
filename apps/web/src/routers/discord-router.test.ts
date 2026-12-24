import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import type { PlatformIntegration } from '@kilocode/db/schema';
import type * as DiscordRouterModule from './discord-router';

const mockGetInstallation = jest.fn<() => Promise<PlatformIntegration | null>>();

jest.mock('@/lib/integrations/discord-service', () => ({
  getInstallation: mockGetInstallation,
  getDiscordGuildId: (
    integration: Pick<PlatformIntegration, 'platform_installation_id' | 'platform_account_id'>
  ) => integration.platform_installation_id ?? integration.platform_account_id ?? null,
  uninstallApp: jest.fn(),
  testConnection: jest.fn(),
  updateModel: jest.fn(),
  removeDbRowOnly: jest.fn(),
}));

jest.mock('@/lib/integrations/resolve-owner', () => ({
  resolveOwner: () => ({ type: 'user', id: 'user-1' }),
  resolveAuthorizedOwner: async () => ({ type: 'user', id: 'user-1' }),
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
const { getInstallation } = discordRouter as unknown as {
  getInstallation: (input: Record<string, unknown>) => Promise<unknown>;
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
