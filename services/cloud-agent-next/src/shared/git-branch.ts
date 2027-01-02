import { z } from 'zod';

/**
 * Mirrors `MAX_GIT_BRANCH_LENGTH` from `@kilocode/session-ingest-contracts`
 * and `isValidGitBranchName` / `branchNameSchema` from
 * `@kilocode/worker-utils/cloud-agent-authority` for the isolated wrapper build,
 * which cannot resolve workspace packages. `git-branch-max-length.parity.test.ts`
 * keeps the mirrored values and validation rules equal to the canonical contracts.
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

const forbiddenGitBranchCharacters = new Set(['~', '^', ':', '?', '*', '[', '\\']);

export type GitBranchNameValidationOptions = {
  maxLength?: number;
  rejectHead?: boolean;
  rejectRefsPrefix?: boolean;
  rejectLeadingPlus?: boolean;
  rejectApostrophe?: boolean;
};

export function isValidGitBranchName(
  value: string,
  options: GitBranchNameValidationOptions = {}
): boolean {
  if (value.length === 0 || value === '@' || (options.rejectHead && value === 'HEAD')) return false;
  if (options.maxLength !== undefined && value.length > options.maxLength) return false;
  if (value.startsWith('-') || (options.rejectLeadingPlus && value.startsWith('+'))) return false;
  if (options.rejectRefsPrefix && value.startsWith('refs/')) return false;
  if (value.startsWith('/') || value.endsWith('/') || value.endsWith('.')) return false;
  if (value.includes('..') || value.includes('@{') || value.includes('//')) return false;
  for (const character of value) {
    const code = character.charCodeAt(0);
    if (
      code <= 32 ||
      code === 127 ||
      forbiddenGitBranchCharacters.has(character) ||
      (options.rejectApostrophe && character === "'")
    ) {
      return false;
    }
  }
  return value
    .split('/')
    .every(segment => segment.length > 0 && !segment.startsWith('.') && !segment.endsWith('.lock'));
}

/**
 * Mirrors the canonical schema's bound. It intentionally differs from
 * `MAX_GIT_BRANCH_LENGTH`: validated branch inputs keep their historical
 * 255-code-unit limit while display-only branch values truncate to 256.
 */
const BRANCH_NAME_SCHEMA_MAX_LENGTH = 255;

export const branchNameSchema = z
  .string()
  .min(1, 'Branch name cannot be empty')
  .max(BRANCH_NAME_SCHEMA_MAX_LENGTH, 'Branch name too long')
  .refine(
    value => isValidGitBranchName(value, { rejectApostrophe: true }),
    'Branch name must be a valid shell-safe Git branch or review ref'
  );

// A review base is a short branch name for git clone --branch. Invalid hints
// fall back to the ordinary checkout rather than failing an otherwise valid review.
export const optionalReviewBaseBranchSchema = branchNameSchema
  .refine(branch => branch !== 'HEAD' && !branch.startsWith('refs/'))
  .optional()
  .catch(undefined);
