import { logExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import type { ReviewScope } from '@/lib/code-reviews/db/code-reviews';
import type { BranchExclusionScope } from './branch-exclusions';

/**
 * Structured log for an automatic review skipped by a target-branch exclusion.
 *
 * The line carries the review scope IDs reviewers already use and the exclusion
 * scope that matched. It never carries the branch name: the scope says which
 * list matched, which is enough to count and trace the skip without logging a
 * customer branch name.
 */
export type BranchExclusionSkipEvent = {
  event: 'code_review.automated_review_skipped';
  reason: 'branch_excluded';
  scope: BranchExclusionScope;
  platform: ReviewScope['platform'];
  ownerType: ReviewScope['owner']['type'];
  ownerId: string;
  repoFullName: string;
  prNumber: number;
  platformIntegrationId: string | null;
};

export function branchExclusionSkipEvent(
  scope: ReviewScope,
  exclusionScope: BranchExclusionScope
): BranchExclusionSkipEvent {
  return {
    event: 'code_review.automated_review_skipped',
    reason: 'branch_excluded',
    scope: exclusionScope,
    platform: scope.platform,
    ownerType: scope.owner.type,
    ownerId: scope.owner.id,
    repoFullName: scope.repoFullName,
    prNumber: scope.prNumber,
    platformIntegrationId: scope.platformIntegrationId ?? null,
  };
}

export function logBranchExclusionSkip(
  scope: ReviewScope,
  exclusionScope: BranchExclusionScope
): void {
  logExceptInTest(JSON.stringify(branchExclusionSkipEvent(scope, exclusionScope)));
}
