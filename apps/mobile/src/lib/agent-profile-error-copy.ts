import { BITBUCKET_REQUIRED_ROLE_DENIAL_MESSAGE } from '@kilocode/app-shared/integrations-errors';

import { i18n } from '@/i18n';

/**
 * The toast text for a rejected profile write. The server's sentences are
 * English, so the organization-role denial gets the app's own sentence in the
 * active language, the way `manualReviewStartFailure` explains a refused
 * code-review start; every other message reaches the screen unchanged.
 */
export function agentProfileMutationErrorMessage(message: string): string {
  return message === BITBUCKET_REQUIRED_ROLE_DENIAL_MESSAGE
    ? i18n.t('profiles.organizationRoleRequired')
    : message;
}
