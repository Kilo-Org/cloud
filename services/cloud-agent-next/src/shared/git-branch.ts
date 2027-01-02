import { z } from 'zod';

/**
 * Mirrors `MAX_GIT_BRANCH_LENGTH` from `@kilocode/session-ingest-contracts` for
 * the isolated wrapper build, which cannot resolve that package.
 * `git-branch-max-length.parity.test.ts` keeps the two values equal.
 */
export const MAX_GIT_BRANCH_LENGTH = 256;

export const GITHUB_PULL_REF_PATTERN = /^refs\/pull\/\d+\/head$/;
export const GITLAB_MR_REF_PATTERN = /^refs\/merge-requests\/\d+\/head$/;

export function matchesProviderReviewRef(platform: string | undefined, branch: string): boolean {
  return (
    (platform === 'github' && GITHUB_PULL_REF_PATTERN.test(branch)) ||
    (platform === 'gitlab' && GITLAB_MR_REF_PATTERN.test(branch))
  );
}

/**
 * Wrapper-safe mirror of `branchNameSchema` and `optionalReviewBaseBranchSchema`
 * from `@kilocode/app-shared/code-review` (kept free of workspace imports so the
 * isolated wrapper build can bundle this file). `git-branch-max-length.parity.test.ts`
 * keeps both schemas behaviorally aligned with the canonical module.
 */
const forbiddenGitBranchCharacters = new Set(['~', '^', ':', '?', '*', '[', '\\', "'"]);

function containsForbiddenGitBranchCharacter(value: string): boolean {
  for (const character of value) {
    const charCode = character.charCodeAt(0);
    if (charCode <= 32 || charCode === 127 || forbiddenGitBranchCharacters.has(character)) {
      return true;
    }
  }

  return false;
}

function isShellSafeGitBranchName(value: string): boolean {
  if (value === '@') return false;
  if (value.startsWith('-') || value.startsWith('/') || value.endsWith('/')) return false;
  if (value.endsWith('.') || value.includes('..') || value.includes('//')) return false;
  if (value.includes('@{') || containsForbiddenGitBranchCharacter(value)) return false;

  return value
    .split('/')
    .every(segment => segment.length > 0 && !segment.startsWith('.') && !segment.endsWith('.lock'));
}

export const branchNameSchema = z
  .string()
  .min(1, 'Branch name cannot be empty')
  .max(255, 'Branch name too long')
  .refine(
    isShellSafeGitBranchName,
    'Branch name must be a valid shell-safe Git branch or review ref'
  );

// A review base is a short branch name for git clone --branch. Invalid hints
// fall back to the ordinary checkout rather than failing an otherwise valid review.
export const optionalReviewBaseBranchSchema = branchNameSchema
  .refine(branch => branch !== 'HEAD' && !branch.startsWith('refs/'))
  .optional()
  .catch(undefined);
