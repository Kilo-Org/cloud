import {
  getGitLabMergeRequestCheckoutRef,
  resolveMergeRequestHeadRef,
} from '@/lib/integrations/platforms/gitlab/webhook-handlers/merge-request-checkout-ref';

describe('getGitLabMergeRequestCheckoutRef', () => {
  it('uses the merge-request ref for the review session checkout', () => {
    expect(getGitLabMergeRequestCheckoutRef(42)).toBe('refs/merge-requests/42/head');
  });
});

describe('resolveMergeRequestHeadRef', () => {
  it('keeps the source branch for same-project MRs', () => {
    const result = resolveMergeRequestHeadRef({
      object_attributes: {
        iid: 42,
        source_branch: 'feature/same-project',
        source_project_id: 100,
        target_project_id: 100,
      },
    });

    expect(result).toEqual({
      headRef: 'feature/same-project',
      isForkMr: false,
    });
  });

  it('uses refs/merge-requests/<iid>/head for fork MRs', () => {
    const result = resolveMergeRequestHeadRef({
      object_attributes: {
        iid: 99,
        source_branch: 'bugfixes',
        source_project_id: 200,
        target_project_id: 100,
      },
    });

    expect(result).toEqual({
      headRef: 'refs/merge-requests/99/head',
      isForkMr: true,
    });
  });
});
