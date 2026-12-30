/**
 * Allowed guideline source repository validation, mirroring
 * `ReviewGuidelineSourceRepositoriesSchema`: trim the input, treat blank input
 * and exact case-sensitive duplicates as silent no-ops, require owner/repo
 * entries up to 140 characters matching the schema pattern, and cap the list
 * at 100 entries.
 */
export const MAX_GUIDELINE_SOURCE_REPOSITORIES = 100;

const MAX_GUIDELINE_SOURCE_LENGTH = 140;

const GUIDELINE_SOURCE_PATTERN = /^[A-Za-z0-9-]+\/[A-Za-z0-9_.-]+$/;

export type GuidelineSourceAddError = 'invalid' | 'limit';

type GuidelineSourceAddDecision =
  | { accepted: true; source: string }
  /** Blank input or an exact case-sensitive duplicate: clear the field, no error. */
  | { accepted: false; silent: true }
  /** Invalid entry or reached cap: keep the text and show `error`. */
  | { accepted: false; silent: false; error: GuidelineSourceAddError };

export function decideGuidelineSourceAdd(input: {
  value: string;
  existingSources: readonly string[];
}): GuidelineSourceAddDecision {
  const source = input.value.trim();
  if (source === '') {
    return { accepted: false, silent: true };
  }
  if (source.length > MAX_GUIDELINE_SOURCE_LENGTH || !GUIDELINE_SOURCE_PATTERN.test(source)) {
    return { accepted: false, silent: false, error: 'invalid' };
  }
  if (input.existingSources.includes(source)) {
    return { accepted: false, silent: true };
  }
  if (input.existingSources.length >= MAX_GUIDELINE_SOURCE_REPOSITORIES) {
    return { accepted: false, silent: false, error: 'limit' };
  }
  return { accepted: true, source };
}
