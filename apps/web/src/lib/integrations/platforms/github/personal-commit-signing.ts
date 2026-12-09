import { GITHUB_PERSONAL_COMMIT_SIGNING_ENABLED_USER_IDS } from '@kilocode/web-shared/lib/config.server';
import { isGitHubPersonalCommitSigningEnabledForUser } from '@kilocode/worker-utils/personal-commit-signing';

/**
 * Whether this account may use personal GitHub commit signing right now. The
 * Web app refuses key writes and hides generation when it is false; the token
 * service withholds and refuses signatures from the same allowlist.
 */
export function isGitHubUserSigningKeyEnabled(kiloUserId: string): boolean {
  return isGitHubPersonalCommitSigningEnabledForUser(
    GITHUB_PERSONAL_COMMIT_SIGNING_ENABLED_USER_IDS,
    kiloUserId
  );
}
