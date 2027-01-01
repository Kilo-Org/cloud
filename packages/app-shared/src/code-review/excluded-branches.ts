import { z } from 'zod';

// A source branch name excluded from automatic reviews. Trim surrounding whitespace, then
// reject remaining whitespace and Unicode control characters. Matching is exact and case-sensitive.
export const ExcludedBaseBranchNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(255)
  .refine(value => !/\s/.test(value), 'Use a branch name with no whitespace')
  .refine(value => !/\p{Cc}/u.test(value), 'Use a branch name with no control characters');

// Bound each list so a caller cannot grow the JSONB config unbounded. The per-repository list is
// larger because it covers every repository the owner configures.
export const MAX_EXCLUDED_BASE_BRANCHES = 100;
export const MAX_EXCLUDED_BASE_BRANCHES_PER_REPOSITORY = 100;
export const MAX_REPOSITORY_EXCLUDED_BASE_BRANCHES = 1_000;
