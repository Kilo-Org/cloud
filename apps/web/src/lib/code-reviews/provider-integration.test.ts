const mockGetIntegrationById = jest.fn();

jest.mock('@/lib/integrations/db/platform-integrations', () => ({
  getIntegrationById: (...args: unknown[]) => mockGetIntegrationById(...args),
}));

import type { CloudAgentCodeReview, PlatformIntegration } from '@kilocode/db/schema';
import { resolveReviewProviderIntegration, type ReviewOwner } from './provider-integration';

const OWNER: ReviewOwner = { type: 'user', id: 'user-1' };

function review(overrides: Partial<CloudAgentCodeReview> = {}): CloudAgentCodeReview {
  return {
    platform: 'github',
    owned_by_user_id: 'user-1',
    owned_by_organization_id: null,
    platform_integration_id: 'integration-1',
    ...overrides,
  } as CloudAgentCodeReview;
}

function integration(overrides: Partial<PlatformIntegration> = {}): PlatformIntegration {
  return {
    id: 'integration-1',
    platform: 'github',
    owned_by_user_id: 'user-1',
    owned_by_organization_id: null,
    integration_status: 'active',
    suspended_at: null,
    auth_invalid_at: null,
    github_disconnected_at: null,
    ...overrides,
  } as PlatformIntegration;
}

describe('resolveReviewProviderIntegration', () => {
  beforeEach(() => {
    mockGetIntegrationById.mockReset();
  });

  it('returns a healthy integration owned by the review owner', async () => {
    const healthy = integration();
    mockGetIntegrationById.mockResolvedValue(healthy);

    await expect(resolveReviewProviderIntegration(review(), OWNER)).resolves.toBe(healthy);
    expect(mockGetIntegrationById).toHaveBeenCalledWith('integration-1', undefined);
  });

  it.each([
    ['inactive', { integration_status: 'inactive' }],
    ['pending', { integration_status: 'pending' }],
    ['null status', { integration_status: null }],
    ['suspended', { suspended_at: '2026-01-01T00:00:00Z' }],
    ['auth invalid', { auth_invalid_at: '2026-01-01T00:00:00Z' }],
    ['disconnected', { github_disconnected_at: '2026-01-01T00:00:00Z' }],
  ])('returns null for an %s integration', async (_name, unhealth) => {
    mockGetIntegrationById.mockResolvedValue(integration(unhealth));

    await expect(resolveReviewProviderIntegration(review(), OWNER)).resolves.toBeNull();
  });

  it('returns null when the integration belongs to another owner', async () => {
    mockGetIntegrationById.mockResolvedValue(integration({ owned_by_user_id: 'user-2' }));

    await expect(resolveReviewProviderIntegration(review(), OWNER)).resolves.toBeNull();
  });

  it('returns null when the integration serves another platform', async () => {
    mockGetIntegrationById.mockResolvedValue(integration({ platform: 'gitlab' }));

    await expect(resolveReviewProviderIntegration(review(), OWNER)).resolves.toBeNull();
  });

  it('returns null without a lookup when the review has no integration', async () => {
    await expect(
      resolveReviewProviderIntegration(review({ platform_integration_id: null }), OWNER)
    ).resolves.toBeNull();
    expect(mockGetIntegrationById).not.toHaveBeenCalled();
  });

  it('passes the organization scope when resolving an organization review', async () => {
    const orgOwner: ReviewOwner = { type: 'org', id: 'org-1' };
    const owned = integration({
      owned_by_user_id: null,
      owned_by_organization_id: 'org-1',
    });
    mockGetIntegrationById.mockResolvedValue(owned);

    await expect(
      resolveReviewProviderIntegration(
        review({
          owned_by_user_id: null,
          owned_by_organization_id: 'org-1',
        }),
        orgOwner
      )
    ).resolves.toBe(owned);
    expect(mockGetIntegrationById).toHaveBeenCalledWith('integration-1', 'org-1');
  });
});
