export const CODE_REVIEW_DISPATCH_SERVICE_UNAVAILABLE_MESSAGE =
  'Dispatch failed: could not reach the code review service. It may be offline — retry the review once it is running.';

export const GITLAB_CREDENTIAL_REJECTED_MESSAGE_PREFIX =
  'GitLab rejected the connected credential while preparing this review of ';
export const GITLAB_CREDENTIAL_REJECTED_MESSAGE_SUFFIX =
  '. Reconnect the GitLab integration, then retry.';
export const CODE_REVIEW_DISPATCH_FAILED_PREFIX = 'Dispatch failed: ';

/**
 * Whether a stored review error message came from a rejected GitLab credential.
 *
 * Dispatch persists the error message with a `Dispatch failed: ` prefix, while
 * some surfaces store it verbatim, so both forms are accepted. The repository
 * name between the fixed parts must be non-empty after trimming.
 */
export function isGitLabReviewCredentialRejectedMessage(
  message: string | null | undefined
): boolean {
  if (!message) {
    return false;
  }
  const detail = message.startsWith(CODE_REVIEW_DISPATCH_FAILED_PREFIX)
    ? message.slice(CODE_REVIEW_DISPATCH_FAILED_PREFIX.length)
    : message;
  if (
    !detail.startsWith(GITLAB_CREDENTIAL_REJECTED_MESSAGE_PREFIX) ||
    !detail.endsWith(GITLAB_CREDENTIAL_REJECTED_MESSAGE_SUFFIX)
  ) {
    return false;
  }
  const repository = detail.slice(
    GITLAB_CREDENTIAL_REJECTED_MESSAGE_PREFIX.length,
    -GITLAB_CREDENTIAL_REJECTED_MESSAGE_SUFFIX.length
  );
  return repository.trim().length > 0;
}
