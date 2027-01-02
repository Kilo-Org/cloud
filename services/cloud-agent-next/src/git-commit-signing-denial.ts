import type { SessionGitCommitSigningAuthorization } from './control-plane/session/session-do.js';

export type DeniedGitCommitSigningAuthorization = Extract<
  SessionGitCommitSigningAuthorization,
  { type: 'denied' }
>;

/** The one mapping from a commit-signing denial reason to its HTTP status. */
export function gitCommitSigningDenialStatus(
  authorization: DeniedGitCommitSigningAuthorization
): 401 | 403 | 429 {
  if (authorization.reason === 'quota_exceeded') return 429;
  if (authorization.reason === 'handle_invalid') return 401;
  return 403;
}

/**
 * The Sandbox DO logs its own denials with the sandbox and provider ids; only a
 * Session DO denial, which has no provider, is logged by the transport handler.
 */
export function shouldLogGitCommitSigningDenial(
  authorization: DeniedGitCommitSigningAuthorization
): boolean {
  return !('provider' in authorization);
}
