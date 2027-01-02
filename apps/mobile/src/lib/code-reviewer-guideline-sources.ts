/**
 * Allowed REVIEW.md guideline source repository validation, mirroring the
 * persistence schema (`ReviewGuidelineSourceRepositoriesSchema`): trim the
 * input, treat blank input and case-insensitive duplicates as silent
 * no-ops, require `owner/repo` with `[A-Za-z0-9-]+/[A-Za-z0-9_.-]+`, reject
 * entries over 140 characters, and cap the list at 100 entries.
 */
export const MAX_GUIDELINE_SOURCE_REPOSITORIES = 100;

const MAX_GUIDELINE_SOURCE_LENGTH = 140;

const GUIDELINE_SOURCE_REPOSITORY_PATTERN = /^[A-Za-z0-9-]+\/[A-Za-z0-9_.-]+$/;

/** Trimmed, case-folded key used to detect duplicate repository entries. */
export function toGuidelineSourceRepositoryKey(repository: string): string {
  return repository.trim().toLowerCase();
}

export type GuidelineSourceAddError = 'invalid' | 'limit';

type GuidelineSourceAddDecision =
  | { accepted: true; repository: string }
  /** Blank input or a case-insensitive duplicate: clear the field, no error. */
  | { accepted: false; silent: true }
  /** Invalid repository or reached cap: keep the text and show `error`. */
  | { accepted: false; silent: false; error: GuidelineSourceAddError };

export function decideGuidelineSourceRepositoryAdd(input: {
  value: string;
  existingRepositories: readonly string[];
}): GuidelineSourceAddDecision {
  const repository = input.value.trim();
  if (repository === '') {
    return { accepted: false, silent: true };
  }
  if (
    repository.length > MAX_GUIDELINE_SOURCE_LENGTH ||
    !GUIDELINE_SOURCE_REPOSITORY_PATTERN.test(repository)
  ) {
    return { accepted: false, silent: false, error: 'invalid' };
  }
  const normalized = toGuidelineSourceRepositoryKey(repository);
  if (
    input.existingRepositories.some(
      existing => toGuidelineSourceRepositoryKey(existing) === normalized
    )
  ) {
    return { accepted: false, silent: true };
  }
  if (input.existingRepositories.length >= MAX_GUIDELINE_SOURCE_REPOSITORIES) {
    return { accepted: false, silent: false, error: 'limit' };
  }
  return { accepted: true, repository };
}
