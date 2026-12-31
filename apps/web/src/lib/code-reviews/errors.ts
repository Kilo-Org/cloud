import {
  GITLAB_CREDENTIAL_REJECTED_MESSAGE_PREFIX,
  GITLAB_CREDENTIAL_REJECTED_MESSAGE_SUFFIX,
  isGitLabReviewCredentialRejectedMessage,
} from '@kilocode/app-shared/code-review';

export { isGitLabReviewCredentialRejectedMessage };

/**
 * A review cannot prepare because GitLab refused the connection's stored
 * credential.
 *
 * This is an expected customer-side state, not a service fault: the owner
 * reconnects the GitLab integration and retries. Callers fail the review with
 * this message and keep the condition out of unexpected-error reporting, while
 * every other prepare failure stays reported as before.
 */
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
