import { z } from 'zod';

/** Every status a Bitbucket repository listing can answer with. */
export const BITBUCKET_REPOSITORY_LIST_STATUSES = [
  'available',
  'not_connected',
  'workspace_selection_required',
  'reconnect_required',
  'insufficient_permissions',
  'temporarily_unavailable',
  'invalid_request',
] as const;

export type BitbucketRepositoryListStatus = (typeof BITBUCKET_REPOSITORY_LIST_STATUSES)[number];

/** Statuses that mean retrying the repository refresh may succeed. */
export const BITBUCKET_REPOSITORY_FAILURE_STATUSES = [
  'temporarily_unavailable',
  'invalid_request',
] as const;

export type BitbucketRepositoryFailureStatus =
  (typeof BITBUCKET_REPOSITORY_FAILURE_STATUSES)[number];

/** Statuses that leave repositories unlisted behind a connection fix. */
export const BITBUCKET_REPOSITORY_UNLISTED_STATUSES = [
  'workspace_selection_required',
  'reconnect_required',
  'insufficient_permissions',
] as const;

export type BitbucketRepositoryUnlistedStatus =
  (typeof BITBUCKET_REPOSITORY_UNLISTED_STATUSES)[number];

export function isBitbucketRepositoryFailureStatus(
  status: string | undefined
): status is BitbucketRepositoryFailureStatus {
  return (
    status !== undefined &&
    (BITBUCKET_REPOSITORY_FAILURE_STATUSES as readonly string[]).includes(status)
  );
}

export function isBitbucketRepositoryUnlistedStatus(
  status: string | undefined
): status is BitbucketRepositoryUnlistedStatus {
  return (
    status !== undefined &&
    (BITBUCKET_REPOSITORY_UNLISTED_STATUSES as readonly string[]).includes(status)
  );
}

const bitbucketRepositoryStatusResultSchema = <const T extends BitbucketRepositoryListStatus>(
  status: T
) => z.object({ status: z.literal(status) }).strict();

/** Status-only result arms shared by every server repository-list schema. */
export const BITBUCKET_REPOSITORY_STATUS_RESULT_SCHEMAS = {
  not_connected: bitbucketRepositoryStatusResultSchema('not_connected'),
  workspace_selection_required: bitbucketRepositoryStatusResultSchema(
    'workspace_selection_required'
  ),
  reconnect_required: bitbucketRepositoryStatusResultSchema('reconnect_required'),
  insufficient_permissions: bitbucketRepositoryStatusResultSchema('insufficient_permissions'),
  temporarily_unavailable: bitbucketRepositoryStatusResultSchema('temporarily_unavailable'),
  invalid_request: bitbucketRepositoryStatusResultSchema('invalid_request'),
} as const;

/** The longest Bitbucket workspace access token server and mobile validation accept. */
export const BITBUCKET_TOKEN_MAX_LENGTH = 8_192;

/** The server's denial sentences for a caller who may not manage organization billing. */
export const BITBUCKET_REQUIRED_ROLE_DENIAL_MESSAGE =
  'You do not have the required organizational role to access this feature';
export const BITBUCKET_ORGANIZATION_ACCESS_DENIED_MESSAGE =
  'You do not have access to this organization';
export const BITBUCKET_INTEGRATION_MANAGEMENT_DENIED_MESSAGE =
  'The current user cannot manage this organization integration';

/**
 * Sentences that classify a refused Bitbucket call as a lost role rather than a
 * refused token. Shared so server emitters and the mobile classifier cannot drift.
 */
export const BITBUCKET_ROLE_REFUSAL_MESSAGES: readonly string[] = [
  BITBUCKET_REQUIRED_ROLE_DENIAL_MESSAGE,
  BITBUCKET_ORGANIZATION_ACCESS_DENIED_MESSAGE,
  BITBUCKET_INTEGRATION_MANAGEMENT_DENIED_MESSAGE,
];

/**
 * The message the server puts on a Slack disconnect it could not confirm
 * (`apps/web/src/lib/integrations/slack-service.ts` `uninstallApp`).
 *
 * The tRPC wire carries only the error code and message, so this string is the
 * one signal a client has for "Slack did not answer, the integration is still
 * connected, try again" — `SERVICE_UNAVAILABLE` also covers other outages. It
 * must stay identical on both sides, which is why it lives here.
 */
export const SLACK_DISCONNECT_UNCONFIRMED_MESSAGE =
  'Slack could not confirm the disconnect. Try again.';

/**
 * The message the server puts on a Slack disconnect it cannot attempt at all
 * (`apps/web/src/lib/integrations/slack-service.ts` `uninstallApp`).
 *
 * The saved Slack access for the connection cannot be read, so no retry of the
 * same request can succeed: removing the connection needs the operator path,
 * and the client names that step instead of offering a retry.
 */
export const SLACK_DISCONNECT_NEEDS_SUPPORT_MESSAGE =
  'Kilo could not read the Slack access saved for this connection. Contact support to finish disconnecting it.';

/**
 * GitHub App install return-outcome refusals that another install attempt
 * cannot resolve. Shared so web and mobile offer the same non-retryable Back
 * action instead of reopening an install that will fail again.
 */
export const GITHUB_APP_INSTALL_NON_RETRYABLE_ERROR_CODES = [
  'install_state_user_mismatch',
  'not_installation_admin',
  'installation_already_claimed',
  'shared_installation_disabled',
  'incompatible_workflow',
  'installation_unavailable',
  'multiple_installations_disabled',
  'installation_start_refused',
] as const;

export type GitHubAppInstallNonRetryableErrorCode =
  (typeof GITHUB_APP_INSTALL_NON_RETRYABLE_ERROR_CODES)[number];

export function isGitHubAppInstallNonRetryableErrorCode(
  error: string | undefined
): error is GitHubAppInstallNonRetryableErrorCode {
  return (
    error !== undefined &&
    (GITHUB_APP_INSTALL_NON_RETRYABLE_ERROR_CODES as readonly string[]).includes(error)
  );
}
