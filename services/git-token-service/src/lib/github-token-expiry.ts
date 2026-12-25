/** Safety margin applied to every GitHub token before it is considered usable. */
export const GITHUB_TOKEN_EXPIRY_BUFFER_MS = 5 * 60 * 1000;

export type GitHubTokenExpiry = number | string | Date | null | undefined;

function toEpochMs(expiresAt: GitHubTokenExpiry): number {
  if (typeof expiresAt === 'number') return expiresAt;
  if (expiresAt instanceof Date) return expiresAt.getTime();
  if (typeof expiresAt === 'string') return new Date(expiresAt).getTime();
  return Number.NaN;
}

/**
 * Whether a token expiration timestamp leaves at least the full safety margin
 * relative to `now`. Null, undefined, or non-finite timestamps are never valid.
 *
 * By default the boundary is inclusive (`expiresAt - now >= buffer`). Pass
 * `{ inclusive: false }` for callers that require strictly more than the buffer.
 */
export function hasGitHubTokenSafetyMargin(
  expiresAt: GitHubTokenExpiry,
  now: number = Date.now(),
  options: { inclusive?: boolean } = {}
): boolean {
  const epochMs = toEpochMs(expiresAt);
  if (!Number.isFinite(epochMs) || !Number.isFinite(now)) return false;
  const remainingMs = epochMs - now;
  return options.inclusive === false
    ? remainingMs > GITHUB_TOKEN_EXPIRY_BUFFER_MS
    : remainingMs >= GITHUB_TOKEN_EXPIRY_BUFFER_MS;
}

/** Exact logical complement of {@link hasGitHubTokenSafetyMargin}. */
export function needsGitHubTokenRefresh(
  expiresAt: GitHubTokenExpiry,
  now: number = Date.now()
): boolean {
  return !hasGitHubTokenSafetyMargin(expiresAt, now);
}
