import {
  ExcludedBaseBranchNameSchema,
  MAX_EXCLUDED_BASE_BRANCHES,
} from '@kilocode/app-shared/code-review';

export { MAX_EXCLUDED_BASE_BRANCHES };

/**
 * Owner-wide skipped base branch validation, mirroring the persistence schema
 * (`ExcludedBaseBranchNameSchema` and `MAX_EXCLUDED_BASE_BRANCHES`): trim the
 * input, treat blank input and exact case-sensitive duplicates as silent
 * no-ops, reject invalid names, and cap the list at `MAX_EXCLUDED_BASE_BRANCHES`.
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
  if (input.value.trim() === '') {
    return { accepted: false, silent: true };
  }
  const parsed = ExcludedBaseBranchNameSchema.safeParse(input.value);
  if (!parsed.success) {
    return { accepted: false, silent: false, error: 'invalid' };
  }
  const branch = parsed.data;
  if (input.existingBranches.includes(branch)) {
    return { accepted: false, silent: true };
  }
  if (input.existingBranches.length >= MAX_EXCLUDED_BASE_BRANCHES) {
    return { accepted: false, silent: false, error: 'limit' };
  }
  return { accepted: true, branch };
}
