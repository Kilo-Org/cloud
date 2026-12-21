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

/** Longest Bitbucket workspace access token accepted by the server and mobile. */
export const BITBUCKET_TOKEN_MAX_LENGTH = 8_192;

/** Wire refusal when the caller has no effective membership in the organization. */
export const ORGANIZATION_ACCESS_REQUIRED_MESSAGE = 'You do not have access to this organization';

/** Wire refusal when the caller's organization role is narrower than required. */
export const ORGANIZATION_ROLE_REQUIRED_MESSAGE =
  'You do not have the required organizational role to access this feature';

/** Wire refusal when the caller cannot manage the organization's Bitbucket credential. */
export const BITBUCKET_INTEGRATION_MANAGER_REQUIRED_MESSAGE =
  'The current user cannot manage this organization integration';
