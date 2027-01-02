import { CODE_REVIEW_PLATFORMS, type CodeReviewPlatform } from '@kilocode/app-shared/code-review';

/**
 * The provider vocabulary repository keys validate against. Keeping it as an
 * alias of the shared platform union means selection parsing, provider groups,
 * and picker rows all derive from `CODE_REVIEW_PLATFORMS`.
 */
export type RepositoryKeyPlatform = CodeReviewPlatform;

/** Legacy picker rows omitted `platform`; they belong to GitHub until filled. */
export const DEFAULT_REPOSITORY_PLATFORM: RepositoryKeyPlatform = 'github';

const SELECTION_SEPARATOR = ':';
const LOOKUP_SEPARATOR = '/';

/**
 * Resolve a row's provider, defaulting legacy rows that omitted `platform` to
 * GitHub. Picker grouping and lookup keys share this fallback so they agree.
 */
export function resolveRepositoryPlatform(repository: {
  platform?: RepositoryKeyPlatform | null;
}): RepositoryKeyPlatform;
export function resolveRepositoryPlatform(repository: { platform?: string | null }): string;
export function resolveRepositoryPlatform(repository: { platform?: string | null }): string {
  return repository.platform ?? DEFAULT_REPOSITORY_PLATFORM;
}

/** Whether a raw string names one of the canonical repository providers. */
export function isRepositoryPlatform(
  value: string | null | undefined
): value is RepositoryKeyPlatform {
  return value != null && (CODE_REVIEW_PLATFORMS as readonly string[]).includes(value);
}

/**
 * Encode the persisted picker selection as `platform:fullName`. The provider
 * stays canonical and the repository name keeps its original casing.
 */
export function toRepositorySelectionKey(repository: {
  platform: RepositoryKeyPlatform;
  fullName: string;
}): string {
  return `${repository.platform}${SELECTION_SEPARATOR}${repository.fullName}`;
}

/**
 * Decode a persisted `platform:fullName` selection. Unqualified keys, empty
 * provider or repository names, and providers outside `CODE_REVIEW_PLATFORMS`
 * are rejected so a stored selection always names a startable provider.
 */
export function parseRepositorySelectionKey(
  value: string
): { platform: RepositoryKeyPlatform; fullName: string } | null {
  const separator = value.indexOf(SELECTION_SEPARATOR);
  if (separator <= 0) {
    return null;
  }
  const platform = value.slice(0, separator);
  if (!isRepositoryPlatform(platform)) {
    return null;
  }
  const fullName = value.slice(separator + 1);
  if (fullName === '') {
    return null;
  }
  return { platform, fullName };
}

/**
 * Resolve a selection key against rows by canonical platform plus fullName.
 * Invalid or unknown-provider keys name no row.
 */
export function findRepositoryBySelectionKey<T extends { platform: string; fullName: string }>(
  repositories: readonly T[],
  selectionKey: string
): T | undefined {
  const parsed = parseRepositorySelectionKey(selectionKey);
  if (parsed === null) {
    return undefined;
  }
  return repositories.find(
    repository => repository.platform === parsed.platform && repository.fullName === parsed.fullName
  );
}

/**
 * The case-normalized `platform/fullName` key shared by recents resolution and
 * repository deduplication. Legacy rows without a platform default to GitHub,
 * matching how the picker renders them.
 */
export function toRepositoryLookupKey(repository: {
  platform?: string | null;
  fullName: string;
}): string {
  const platform = resolveRepositoryPlatform(repository);
  return `${platform}${LOOKUP_SEPARATOR}${repository.fullName.toLowerCase()}`;
}
