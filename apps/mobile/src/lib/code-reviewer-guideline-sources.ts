export const MAX_GUIDELINE_SOURCE_REPOSITORIES = 100;

const MAX_GUIDELINE_SOURCE_REPOSITORY_LENGTH = 140;
const MAX_INVALID_REPOSITORY_PREVIEW_LENGTH = 80;
const GUIDELINE_SOURCE_REPOSITORY_PATTERN = /^[A-Za-z0-9-]+\/[A-Za-z0-9_.-]+$/;

export type GuidelineSourceParseResult =
  | { success: true; data: string[] }
  | { success: false; reason: 'tooMany'; count: number }
  | { success: false; reason: 'invalid'; repository: string; preview: string };

function previewInvalidRepository(repository: string): string {
  return repository.length > MAX_INVALID_REPOSITORY_PREVIEW_LENGTH
    ? `${repository.slice(0, MAX_INVALID_REPOSITORY_PREVIEW_LENGTH)}…`
    : repository;
}

/**
 * Parses the newline-delimited guideline source repository list with the same
 * rules as the backend schema and the web form: trim each line, ignore blanks,
 * allow an empty list (blocks all imports), cap the list at 100 entries and
 * each entry at 140 characters, and require `owner/repo`.
 */
export function parseGuidelineSourceRepositories(input: string): GuidelineSourceParseResult {
  const values = input
    .split('\n')
    .map(value => value.trim())
    .filter(Boolean);
  if (values.length > MAX_GUIDELINE_SOURCE_REPOSITORIES) {
    return { success: false, reason: 'tooMany', count: values.length };
  }
  const invalid = values.find(
    value =>
      value.length > MAX_GUIDELINE_SOURCE_REPOSITORY_LENGTH ||
      !GUIDELINE_SOURCE_REPOSITORY_PATTERN.test(value)
  );
  if (invalid === undefined) {
    return { success: true, data: values };
  }
  return {
    success: false,
    reason: 'invalid',
    repository: invalid,
    preview: previewInvalidRepository(invalid),
  };
}
