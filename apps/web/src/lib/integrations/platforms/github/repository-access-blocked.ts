/**
 * Is this GitHub failure the provider's own refusal of a repository?
 *
 * GitHub answers a blocked repository with 451 for a legal block and with 403
 * and the message "Repository access blocked" for a policy block. A 403 also
 * carries rate limits and plain permission denials, so the message decides
 * there and every other status keeps the caller's existing handling.
 */
export function isGitHubRepositoryAccessBlockedError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null || !('status' in error)) return false;
  const status = (error as { status: unknown }).status;
  if (status === 451) return true;
  if (status !== 403) return false;
  const message = (error as { message?: unknown }).message;
  return typeof message === 'string' && message.toLowerCase().includes('repository access blocked');
}
