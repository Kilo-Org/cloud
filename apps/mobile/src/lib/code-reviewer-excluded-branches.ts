import {
  ExcludedBaseBranchNameSchema,
  MAX_EXCLUDED_BASE_BRANCHES,
} from '@kilocode/app-shared/code-review';

/**
 * Owner-wide skipped base branch validation using the canonical
 * `ExcludedBaseBranchNameSchema` and `MAX_EXCLUDED_BASE_BRANCHES`: trim the
 * input, treat blank input and exact case-sensitive duplicates as silent
 * no-ops, reject invalid names, and cap the list at the shared limit.
 */
export type ExcludedBranchAddError = 'invalid' | 'limit';

type ExcludedBranchAddDecision =
  | { accepted: true; branch: string }
  /** Blank input or an exact case-sensitive duplicate: clear the field, no error. */
  | { accepted: false; silent: true }
  /** Invalid name or reached cap: keep the text and show `error`. */
  | { accepted: false; silent: false; error: ExcludedBranchAddError };

export function decideGlobalExcludedBranchAdd(input: {
  value: string;
  existingBranches: readonly string[];
}): ExcludedBranchAddDecision {
  const branch = input.value.trim();
  if (branch === '') {
    return { accepted: false, silent: true };
  }
  if (!ExcludedBaseBranchNameSchema.safeParse(branch).success) {
    return { accepted: false, silent: false, error: 'invalid' };
  }
  if (input.existingBranches.includes(branch)) {
    return { accepted: false, silent: true };
  }
  if (input.existingBranches.length >= MAX_EXCLUDED_BASE_BRANCHES) {
    return { accepted: false, silent: false, error: 'limit' };
  }
  return { accepted: true, branch };
}
