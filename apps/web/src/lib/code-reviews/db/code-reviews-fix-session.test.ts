import { beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import type * as CodeReviewsModule from './code-reviews';

const mockCaptureException = jest.fn();
const mockDbSelect = jest.fn();

jest.mock('@sentry/nextjs', () => ({
  captureException: (...args: unknown[]) => mockCaptureException(...args),
  captureMessage: jest.fn(),
}));

jest.mock('@kilocode/web-shared/lib/drizzle', () => ({
  db: { select: (...args: unknown[]) => mockDbSelect(...args) },
}));

jest.mock('@/lib/agent-config/db/unattended-work-grants', () => ({
  publishWorkGrantRetirements: jest.fn(),
  reconcileWorkGrants: jest.fn(),
}));

jest.mock('@/lib/agent-config/db/agent-config-lock', () => ({
  clearCodeReviewActionRequiredRuntimeState: jest.fn(),
  lockAgentConfigForOwner: jest.fn(),
}));

let getCodeReviewForFixSession: typeof CodeReviewsModule.getCodeReviewForFixSession;

beforeAll(async () => {
  ({ getCodeReviewForFixSession } = await import('./code-reviews'));
});

function mockSelectResult(result: unknown) {
  const limit = jest.fn<() => Promise<unknown[]>>().mockResolvedValue(result as unknown[]);
  const where = jest.fn(() => ({ limit }));
  const from = jest.fn(() => ({ where }));
  mockDbSelect.mockReturnValue({ from });
  return { from, where, limit };
}

describe('getCodeReviewForFixSession', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('returns the narrow review projection', async () => {
    const row = {
      owned_by_user_id: 'user-1',
      owned_by_organization_id: null,
      platform_integration_id: 'integration-1',
      repo_full_name: 'acme/widgets',
      pr_number: 42,
      pr_url: 'https://example.test/acme/widgets/pull/42',
      pr_author: 'octocat',
      head_ref: 'feature/widgets',
      head_sha: 'abc123',
      platform: 'github',
    };
    mockSelectResult([row]);

    await expect(getCodeReviewForFixSession('review-1')).resolves.toEqual(row);
    expect(mockCaptureException).not.toHaveBeenCalled();
  });

  it('returns null when the review does not exist', async () => {
    mockSelectResult([]);

    await expect(getCodeReviewForFixSession('review-1')).resolves.toBeNull();
  });

  it('captures and rethrows database failures with the review id', async () => {
    const error = new Error('database unavailable');
    const limit = jest.fn<() => Promise<unknown[]>>().mockRejectedValue(error);
    const where = jest.fn(() => ({ limit }));
    const from = jest.fn(() => ({ where }));
    mockDbSelect.mockReturnValue({ from });

    await expect(getCodeReviewForFixSession('review-1')).rejects.toBe(error);
    expect(mockCaptureException).toHaveBeenCalledWith(error, {
      tags: { operation: 'getCodeReviewForFixSession' },
      extra: { reviewId: 'review-1' },
    });
  });
});
