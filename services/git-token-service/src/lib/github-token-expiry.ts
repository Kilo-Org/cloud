/**
 * Safety margin required before a GitHub token is considered usable. Tokens
 * within this buffer of expiry are refreshed/rejected so requests do not race
 * the expiry boundary.
 */
export const GITHUB_TOKEN_EXPIRY_BUFFER_MS = 5 * 60 * 1000;

/**
 * Returns true only when `expiresAt` is a valid timestamp at least
 * `GITHUB_TOKEN_EXPIRY_BUFFER_MS` in the future. Null, undefined, and
 * non-finite timestamps are treated as lacking sufficient buffer.
 */
export function hasGitHubTokenExpiryBuffer(
  expiresAt: string | number | null | undefined,
  now: number = Date.now()
): boolean {
  if (expiresAt === null || expiresAt === undefined) return false;
  const timestamp = typeof expiresAt === 'number' ? expiresAt : new Date(expiresAt).getTime();
  if (!Number.isFinite(timestamp)) return false;
  return timestamp - now >= GITHUB_TOKEN_EXPIRY_BUFFER_MS;
}
