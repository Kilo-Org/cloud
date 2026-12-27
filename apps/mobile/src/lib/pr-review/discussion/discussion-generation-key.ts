import { type GitHubPrRef, providerPrRefKey } from '@kilocode/app-shared/provider-review';

/**
 * The generation-key sequence shared by every optimistic mutation that snapshots
 * one GitHub PR's `listReviewThreads` cache (resolve, reactions, and comment
 * edit/delete), so a stale rollback from one hook cannot restore over a newer
 * write from another.
 */
export function githubReviewThreadsGenerationKey(
  input: Pick<GitHubPrRef, 'owner' | 'repo' | 'number'>
): string {
  return `githubPrReview.listReviewThreads@${providerPrRefKey({
    platform: 'github',
    owner: input.owner,
    repo: input.repo,
    number: input.number,
  })}`;
}
