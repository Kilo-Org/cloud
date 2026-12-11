const mockLogExceptInTest = jest.fn();

jest.mock('@kilocode/web-shared/lib/utils.server', () => ({
  logExceptInTest: (...args: unknown[]) => mockLogExceptInTest(...args),
}));

import { branchExclusionSkipEvent, logBranchExclusionSkip } from './branch-exclusion-log';

const scope = {
  owner: { type: 'org' as const, id: 'org-1', userId: 'bot-1' },
  platform: 'github' as const,
  repoFullName: 'acme/widgets',
  prNumber: 42,
  platformIntegrationId: 'integration-1',
};

beforeEach(() => {
  jest.clearAllMocks();
});

describe('branchExclusionSkipEvent', () => {
  it('names the skip event with the review scope IDs and no branch name', () => {
    const event = branchExclusionSkipEvent(scope, 'repository');
    expect(event).toEqual({
      event: 'code_review.automated_review_skipped',
      reason: 'branch_excluded',
      scope: 'repository',
      platform: 'github',
      ownerType: 'org',
      ownerId: 'org-1',
      repoFullName: 'acme/widgets',
      prNumber: 42,
      platformIntegrationId: 'integration-1',
    });
    expect(JSON.stringify(event)).not.toContain('release');
  });

  it('reports a null integration id when the scope omits it', () => {
    const event = branchExclusionSkipEvent(
      { ...scope, platformIntegrationId: undefined },
      'global'
    );
    expect(event.platformIntegrationId).toBeNull();
  });
});

describe('logBranchExclusionSkip', () => {
  it('emits exactly one JSON line', () => {
    logBranchExclusionSkip(scope, 'global');

    expect(mockLogExceptInTest).toHaveBeenCalledTimes(1);
    const [line] = mockLogExceptInTest.mock.calls[0] as [string];
    expect(JSON.parse(line)).toMatchObject({
      event: 'code_review.automated_review_skipped',
      reason: 'branch_excluded',
      scope: 'global',
    });
  });
});
