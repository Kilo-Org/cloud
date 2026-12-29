const GUIDELINE_SOURCE_REPOSITORY_PATTERN = /^[A-Za-z0-9-]+\/[A-Za-z0-9_.-]+$/;
const MAX_GUIDELINE_SOURCE_REPOSITORY_LENGTH = 140;
const INVALID_GUIDELINE_SOURCE_PREVIEW_LENGTH = 80;

export const MAX_GUIDELINE_SOURCE_REPOSITORIES = 100;

/** A valid owner/repo example that translations must never localize. */
export const GUIDELINE_SOURCE_EXAMPLE = 'acme/review-guidelines';

/** Whether one trimmed entry is a syntactically valid owner/repo slug. */
export function isValidGuidelineSourceRepository(value: string): boolean {
  return (
    value.length <= MAX_GUIDELINE_SOURCE_REPOSITORY_LENGTH &&
    GUIDELINE_SOURCE_REPOSITORY_PATTERN.test(value)
  );
}

/**
 * The field placeholder is a GitHub repository slug, so it has to stay an
 * owner/repo ASCII string in every locale. A translated catalog that replaced
 * the example with words falls back to the literal valid slug.
 */
export function guidelineSourcePlaceholder(translated: string): string {
  return isValidGuidelineSourceRepository(translated) ? translated : GUIDELINE_SOURCE_EXAMPLE;
}

export type GuidelineSourceValidationError =
  | { kind: 'too-many'; count: number }
  | { kind: 'invalid'; preview: string };

type GuidelineSourceParseResult =
  | { success: true; data: string[] }
  | { success: false; error: GuidelineSourceValidationError };

/**
 * Validate the multiline owner/repo list the same way the web editor and the
 * backend schema do: trim each line, ignore blank lines, reject more than 100
 * entries, and reject entries longer than 140 characters or outside owner/repo.
 */
export function parseGuidelineSourceRepositories(input: string): GuidelineSourceParseResult {
  const values = input
    .split('\n')
    .map(value => value.trim())
    .filter(Boolean);
  if (values.length > MAX_GUIDELINE_SOURCE_REPOSITORIES) {
    return { success: false, error: { kind: 'too-many', count: values.length } };
  }
  for (const value of values) {
    if (!isValidGuidelineSourceRepository(value)) {
      const preview =
        value.length > INVALID_GUIDELINE_SOURCE_PREVIEW_LENGTH
          ? `${value.slice(0, INVALID_GUIDELINE_SOURCE_PREVIEW_LENGTH)}…`
          : value;
      return { success: false, error: { kind: 'invalid', preview } };
    }
  }
  return { success: true, data: values };
}

/** Render stored repositories in the editor's one-per-line form. */
export function formatGuidelineSourceRepositories(repositories: readonly string[]): string {
  return repositories.join('\n');
}

/**
 * Whether the draft's normalized lines differ from the saved list. Invalid
 * drafts still compare their trimmed non-blank lines, so editing an invalid
 * entry back to the saved value clears the dirty flag.
 */
export function isGuidelineSourcesDirty(draft: string, saved: readonly string[]): boolean {
  const parsed = parseGuidelineSourceRepositories(draft);
  const lines = parsed.success
    ? parsed.data
    : draft
        .split('\n')
        .map(value => value.trim())
        .filter(Boolean);
  if (lines.length !== saved.length) {
    return true;
  }
  return lines.some((line, index) => line !== saved[index]);
}
