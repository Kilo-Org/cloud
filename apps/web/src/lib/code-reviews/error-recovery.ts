import { getGitLabIntegrationHref } from './action-required-shared';
import { isGitLabReviewCredentialRejectedMessage } from '@kilocode/app-shared/code-review';

export type CodeReviewFailureRecovery = {
  href: string;
  label: string;
};

/**
 * Map a review's stored error message to a direct recovery link, when one
 * exists. Currently the only such failure is a rejected GitLab credential,
 * which is fixed by reconnecting the integration rather than retrying.
 */
export function getCodeReviewFailureRecovery(
  errorMessage: string | null | undefined,
  organizationId?: string
): CodeReviewFailureRecovery | null {
  if (!isGitLabReviewCredentialRejectedMessage(errorMessage)) {
    return null;
  }
  return {
    href: getGitLabIntegrationHref(organizationId),
    label: 'Reconnect GitLab',
  };
}
