import type { CodeReviewAgentConfig } from '@/lib/agent-config/core/types';

/**
 * Target branches the owner excluded from automatic reviews.
 *
 * Matching is exact and case-sensitive against the live target branch and the
 * platform repository ID, mirrored from the webhook payload. The stored display
 * name is never used: a platform may report a renamed or re-cased repository,
 * and the typed ID is the stable identity.
 *
 * Both lists are additive. A match in either list skips automatic admission;
 * the repository scope is reported when both match because it names the more
 * specific rule. Manual reviews and direct user retries never consult this
 * module: they carry a person's explicit request.
 */
export type BranchExclusionScope = 'global' | 'repository';

/** The joined set of repository IDs a repository entry may carry. */
export type BranchExclusionRepositoryId = number | string;

/** The stored config fields the matcher reads; both are optional in the JSON. */
export type BranchExclusionConfig = Pick<
  CodeReviewAgentConfig,
  'excluded_base_branches' | 'repository_excluded_base_branches'
>;

export type BranchExclusionTarget = {
  repositoryId: BranchExclusionRepositoryId;
  baseBranch: string;
};

/**
 * The scope whose exclusion matches this target, or null when no list excludes
 * it. The repository scope wins over the global scope when both match, and every
 * stored repository entry is considered, so a stale duplicate entry cannot hide
 * a match.
 */
export function automatedReviewBranchExclusion(
  config: BranchExclusionConfig,
  target: BranchExclusionTarget
): BranchExclusionScope | null {
  const repositoryMatch = config.repository_excluded_base_branches?.some(
    entry =>
      entry.repository_id === target.repositoryId && entry.branches.includes(target.baseBranch)
  );
  if (repositoryMatch) return 'repository';

  if (config.excluded_base_branches?.includes(target.baseBranch)) return 'global';

  return null;
}
