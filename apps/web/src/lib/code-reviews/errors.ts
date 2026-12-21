/**
 * A review cannot prepare because GitLab refused the connection's stored
 * credential.
 *
 * This is an expected customer-side state, not a service fault: the owner
 * reconnects the GitLab integration and retries. Callers fail the review with
 * this message and keep the condition out of unexpected-error reporting, while
 * every other prepare failure stays reported as before.
 */
const GITLAB_CREDENTIAL_REJECTED_MESSAGE_PREFIX =
  'GitLab rejected the connected credential while preparing this review of ';
const GITLAB_CREDENTIAL_REJECTED_MESSAGE_SUFFIX = '. Reconnect the GitLab integration, then retry.';
const DISPATCH_FAILED_PREFIX = 'Dispatch failed: ';

export class GitLabReviewCredentialRejectedError extends Error {
  readonly reason = 'gitlab_credential_rejected';

  constructor(
    readonly integrationId: string,
    readonly repoFullName: string
  ) {
    super(
      `${GITLAB_CREDENTIAL_REJECTED_MESSAGE_PREFIX}${repoFullName}${GITLAB_CREDENTIAL_REJECTED_MESSAGE_SUFFIX}`
    );
    this.name = 'GitLabReviewCredentialRejectedError';
  }
}

/**
 * Whether a stored review error message came from a rejected GitLab credential.
 *
 * Dispatch persists the error message with a `Dispatch failed: ` prefix, while
 * some surfaces store it verbatim, so both forms are accepted.
 */
export function isGitLabReviewCredentialRejectedMessage(
  message: string | null | undefined
): boolean {
  if (!message) {
    return false;
  }
  const detail = message.startsWith(DISPATCH_FAILED_PREFIX)
    ? message.slice(DISPATCH_FAILED_PREFIX.length)
    : message;
  const minimumLength =
    GITLAB_CREDENTIAL_REJECTED_MESSAGE_PREFIX.length +
    GITLAB_CREDENTIAL_REJECTED_MESSAGE_SUFFIX.length;
  return (
    detail.length > minimumLength &&
    detail.startsWith(GITLAB_CREDENTIAL_REJECTED_MESSAGE_PREFIX) &&
    detail.endsWith(GITLAB_CREDENTIAL_REJECTED_MESSAGE_SUFFIX)
  );
}
