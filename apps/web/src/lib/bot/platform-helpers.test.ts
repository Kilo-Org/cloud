const mockLimit = jest.fn();
const mockFindOrganizationMemberRole = jest.fn();

jest.mock('@kilocode/web-shared/lib/drizzle', () => ({
  db: {
    select: jest.fn(() => ({
      from: jest.fn(() => ({
        where: jest.fn(() => ({
          limit: mockLimit,
        })),
      })),
    })),
  },
}));
jest.mock('@kilocode/worker-utils/account-access', () => ({
  findOrganizationMemberRole: (...args: unknown[]) => mockFindOrganizationMemberRole(...args),
}));

import { ORGANIZATION_SESSION_ACCESS_ROLES } from '@kilocode/app-shared/organizations';
import { INTEGRATION_STATUS, PLATFORM } from '@/lib/integrations/core/constants';
import {
  BOT_ACCESS_ORGANIZATION_ROLES,
  canKiloUserAccessPlatformIntegration,
  getPlatformIntegration,
  getPlatformIntegrationByBotUserId,
  getPlatformIntegrationById,
  PlatformIntegrationUnavailableError,
} from './platform-helpers';
import type { PlatformIntegration } from '@kilocode/db';

const HEALTHY_INTEGRATION = {
  integration_status: INTEGRATION_STATUS.ACTIVE,
  suspended_at: null,
  auth_invalid_at: null,
  github_disconnected_at: null,
} as const;

describe('platform helpers', () => {
  beforeEach(() => {
    mockLimit.mockReset();
    mockFindOrganizationMemberRole.mockReset();
  });

  it('returns the platform integration for a given identity', async () => {
    const integration = {
      ...HEALTHY_INTEGRATION,
      id: 'pi_slack',
      platform: PLATFORM.SLACK,
      platform_installation_id: 'T123',
    };
    mockLimit.mockResolvedValue([integration]);

    const result = await getPlatformIntegration({
      platform: 'slack',
      teamId: 'T123',
      userId: 'U123',
    });

    expect(result).toBe(integration);
  });

  it('returns null when no platform integration exists', async () => {
    mockLimit.mockResolvedValue([]);

    const result = await getPlatformIntegration({
      platform: 'slack',
      teamId: 'T404',
      userId: 'U123',
    });

    expect(result).toBeNull();
  });

  it('returns null for a suspended integration', async () => {
    mockLimit.mockResolvedValue([
      {
        ...HEALTHY_INTEGRATION,
        id: 'pi_slack',
        platform: PLATFORM.SLACK,
        platform_installation_id: 'T123',
        integration_status: INTEGRATION_STATUS.SUSPENDED,
        suspended_at: '2026-10-01T00:00:00.000Z',
      },
    ]);

    const result = await getPlatformIntegration({
      platform: 'slack',
      teamId: 'T123',
      userId: 'U123',
    });

    expect(result).toBeNull();
  });

  it('returns null for an integration with invalid credentials', async () => {
    mockLimit.mockResolvedValue([
      {
        ...HEALTHY_INTEGRATION,
        id: 'pi_linear',
        platform: PLATFORM.LINEAR,
        platform_installation_id: 'linear-org-1',
        auth_invalid_at: '2026-10-01T00:00:00.000Z',
      },
    ]);

    const result = await getPlatformIntegration({
      platform: 'linear',
      teamId: 'linear-org-1',
      userId: 'linear-user-1',
    });

    expect(result).toBeNull();
  });

  it('returns a GitHub workflow integration that is healthy', async () => {
    const integration = {
      ...HEALTHY_INTEGRATION,
      id: 'pi_github',
      platform: PLATFORM.GITHUB,
      platform_installation_id: '42',
      github_connection_role: 'workflow',
    };
    mockLimit.mockResolvedValue([integration]);

    const result = await getPlatformIntegration({
      platform: 'github',
      teamId: '42',
      userId: 'github-user-1',
      githubAppType: 'standard',
    });

    expect(result).toBe(integration);
  });

  it('returns null for a GitHub integration that is not a workflow connection', async () => {
    mockLimit.mockResolvedValue([
      {
        ...HEALTHY_INTEGRATION,
        id: 'pi_github',
        platform: PLATFORM.GITHUB,
        platform_installation_id: '42',
        github_connection_role: 'agent_only',
      },
    ]);

    const result = await getPlatformIntegration({
      platform: 'github',
      teamId: '42',
      userId: 'github-user-1',
      githubAppType: 'standard',
    });

    expect(result).toBeNull();
  });

  it('returns the platform integration for a given id', async () => {
    const integration = {
      ...HEALTHY_INTEGRATION,
      id: 'pi_slack',
      platform: PLATFORM.SLACK,
      platform_installation_id: 'T123',
    };
    mockLimit.mockResolvedValue([integration]);

    const result = await getPlatformIntegrationById('pi_slack');

    expect(result).toBe(integration);
  });

  it('throws when no platform integration exists for an id', async () => {
    mockLimit.mockResolvedValue([]);

    await expect(getPlatformIntegrationById('pi_missing')).rejects.toThrow(
      'Could not find platform integration pi_missing'
    );
  });

  it('throws an unavailable error for a suspended integration id', async () => {
    mockLimit.mockResolvedValue([
      {
        ...HEALTHY_INTEGRATION,
        id: 'pi_slack',
        platform: PLATFORM.SLACK,
        platform_installation_id: 'T123',
        integration_status: INTEGRATION_STATUS.SUSPENDED,
        suspended_at: '2026-10-01T00:00:00.000Z',
      },
    ]);

    await expect(getPlatformIntegrationById('pi_slack')).rejects.toThrow(
      PlatformIntegrationUnavailableError
    );
  });

  it('returns the platform integration for a bot user id', async () => {
    const integration = {
      ...HEALTHY_INTEGRATION,
      id: 'pi_slack',
      platform: PLATFORM.SLACK,
      metadata: { bot_user_id: 'U_BOT' },
    };
    mockLimit.mockResolvedValue([integration]);

    const result = await getPlatformIntegrationByBotUserId('slack', 'U_BOT');

    expect(result).toBe(integration);
  });

  it('returns null for a bot user id on a suspended integration', async () => {
    mockLimit.mockResolvedValue([
      {
        ...HEALTHY_INTEGRATION,
        id: 'pi_slack',
        platform: PLATFORM.SLACK,
        metadata: { bot_user_id: 'U_BOT' },
        integration_status: INTEGRATION_STATUS.SUSPENDED,
        suspended_at: '2026-10-01T00:00:00.000Z',
      },
    ]);

    const result = await getPlatformIntegrationByBotUserId('slack', 'U_BOT');

    expect(result).toBeNull();
  });

  it('returns null when no bot user id is available', async () => {
    const result = await getPlatformIntegrationByBotUserId('slack', undefined);

    expect(result).toBeNull();
    expect(mockLimit).not.toHaveBeenCalled();
  });

  it('derives bot access roles from the canonical session access roles', () => {
    expect(BOT_ACCESS_ORGANIZATION_ROLES).toBe(ORGANIZATION_SESSION_ACCESS_ROLES);
  });

  describe('canKiloUserAccessPlatformIntegration', () => {
    const activeUser = {
      blocked_at: null,
      blocked_reason: null,
      personal_account_disabled: false,
    };

    it('allows access to user-owned integrations only for an active owner', async () => {
      const integration = { owned_by_user_id: 'user-1' } as PlatformIntegration;

      await expect(
        canKiloUserAccessPlatformIntegration(integration, 'user-1', activeUser)
      ).resolves.toBe(true);
      await expect(
        canKiloUserAccessPlatformIntegration(integration, 'user-2', activeUser)
      ).resolves.toBe(false);
      expect(mockFindOrganizationMemberRole).not.toHaveBeenCalled();
      expect(mockLimit).not.toHaveBeenCalled();
    });

    it.each(['owner', 'admin', 'member'])('allows active organization %s users', async role => {
      const integration = { owned_by_organization_id: 'org-1' } as PlatformIntegration;
      mockFindOrganizationMemberRole.mockResolvedValue(role);

      await expect(
        canKiloUserAccessPlatformIntegration(integration, 'user-1', activeUser)
      ).resolves.toBe(true);
      expect(mockFindOrganizationMemberRole).toHaveBeenCalledWith(
        expect.anything(),
        'org-1',
        'user-1'
      );
    });

    it.each([['billing_manager'], [null]])('denies organization users with role %s', async role => {
      const integration = { owned_by_organization_id: 'org-1' } as PlatformIntegration;
      mockFindOrganizationMemberRole.mockResolvedValue(role);

      await expect(
        canKiloUserAccessPlatformIntegration(integration, 'user-1', activeUser)
      ).resolves.toBe(false);
    });

    it.each([
      ['blocked_at', { ...activeUser, blocked_at: '2026-01-01T00:00:00.000Z' }],
      ['blocked_reason', { ...activeUser, blocked_reason: 'abuse' }],
      ['personal_account_disabled', { ...activeUser, personal_account_disabled: true }],
    ])('denies users with %s set', async (_label, user) => {
      const integration = { owned_by_organization_id: 'org-1' } as PlatformIntegration;

      await expect(canKiloUserAccessPlatformIntegration(integration, 'user-1', user)).resolves.toBe(
        false
      );
      expect(mockFindOrganizationMemberRole).not.toHaveBeenCalled();
    });

    it('loads account availability when no user snapshot is supplied', async () => {
      const integration = { owned_by_organization_id: 'org-1' } as PlatformIntegration;
      mockLimit.mockResolvedValue([activeUser]);
      mockFindOrganizationMemberRole.mockResolvedValue('member');

      await expect(canKiloUserAccessPlatformIntegration(integration, 'user-1')).resolves.toBe(true);
    });

    it('denies blocked accounts loaded from the database', async () => {
      const integration = { owned_by_organization_id: 'org-1' } as PlatformIntegration;
      mockLimit.mockResolvedValue([{ ...activeUser, blocked_at: '2026-01-01T00:00:00.000Z' }]);

      await expect(canKiloUserAccessPlatformIntegration(integration, 'user-1')).resolves.toBe(
        false
      );
      expect(mockFindOrganizationMemberRole).not.toHaveBeenCalled();
    });

    it('denies integrations without ownership data', async () => {
      await expect(
        canKiloUserAccessPlatformIntegration({} as PlatformIntegration, 'user-1', activeUser)
      ).resolves.toBe(false);
    });
  });
});
