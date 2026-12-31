import { beforeAll, describe, expect, it, jest } from '@jest/globals';
import type { DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import type { requireStoredGitLabReviewConfigScope as RequireStoredGitLabReviewConfigScope } from './gitlab-repository-scope';

const mockGetIntegrationForOrganization =
  jest.fn<(...args: unknown[]) => Promise<{ repositories?: { id: unknown }[] } | null>>();
const mockGetIntegrationForOwner =
  jest.fn<(...args: unknown[]) => Promise<{ repositories?: { id: unknown }[] } | null>>();

jest.mock('@/lib/integrations/db/platform-integrations', () => ({
  getIntegrationForOrganization: (...args: unknown[]) => mockGetIntegrationForOrganization(...args),
  getIntegrationForOwner: (...args: unknown[]) => mockGetIntegrationForOwner(...args),
}));

jest.mock('@/lib/integrations/core/health', () => ({
  isPlatformIntegrationHealthy: () => true,
}));

let requireStoredGitLabReviewConfigScope: typeof RequireStoredGitLabReviewConfigScope;

beforeAll(async () => {
  ({ requireStoredGitLabReviewConfigScope } = await import('./gitlab-repository-scope'));
});

const storedConfig = {
  review_style: 'balanced',
  focus_areas: [],
  model_slug: 'test-model',
  repository_selection_mode: 'selected',
  selected_repository_ids: [123],
  manually_added_repositories: [],
};

describe('requireStoredGitLabReviewConfigScope', () => {
  it('reads the organization integration through the supplied transaction connection', async () => {
    const transaction = { id: 'tx-org' } as unknown as DrizzleTransaction;
    mockGetIntegrationForOrganization.mockResolvedValueOnce({
      repositories: [{ id: 123 }],
    });

    await requireStoredGitLabReviewConfigScope(
      { type: 'org', id: 'org-1' },
      storedConfig,
      transaction
    );

    expect(mockGetIntegrationForOrganization).toHaveBeenCalledWith(
      'org-1',
      'gitlab',
      'workflow',
      transaction
    );
  });

  it('reads the personal integration through the supplied transaction connection', async () => {
    const transaction = { id: 'tx-user' } as unknown as DrizzleTransaction;
    mockGetIntegrationForOwner.mockResolvedValueOnce({
      repositories: [{ id: 123 }],
    });

    await requireStoredGitLabReviewConfigScope(
      { type: 'user', id: 'user-1' },
      storedConfig,
      transaction
    );

    expect(mockGetIntegrationForOwner).toHaveBeenCalledWith(
      { type: 'user', id: 'user-1' },
      'gitlab',
      'active',
      transaction
    );
  });
});
