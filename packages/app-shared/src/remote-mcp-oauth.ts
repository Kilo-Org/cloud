import { z } from 'zod';

const nonEmptyStringSchema = z.string().min(1);

/** Persisted OAuth client registration for a remote MCP server. */
export const remoteMcpOAuthClientSchema = z
  .object({
    client_id: nonEmptyStringSchema,
    client_secret: nonEmptyStringSchema.optional(),
    client_id_issued_at: z.number().optional(),
    client_secret_expires_at: z.number().optional(),
    token_endpoint_auth_method: nonEmptyStringSchema.optional(),
  })
  .loose();

/** Persisted OAuth tokens for a remote MCP server. */
export const remoteMcpOAuthTokensSchema = z
  .object({
    access_token: nonEmptyStringSchema,
    token_type: nonEmptyStringSchema,
    id_token: nonEmptyStringSchema.optional(),
    expires_in: z.number().optional(),
    scope: nonEmptyStringSchema.optional(),
    refresh_token: nonEmptyStringSchema.optional(),
  })
  .loose();

/** Thrown when the OAuth authorization callback fails, denies access, or returns an invalid payload. */
export class RemoteMcpOAuthRedirectError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RemoteMcpOAuthRedirectError';
  }
}

/**
 * Parses the redirect URL the auth flow returns and extracts the `code`.
 * Throws if the URL is malformed, carries an OAuth `error`, lacks a `code`, or
 * its OAuth `state` does not exactly match `expectedState`.
 */
export const parseAuthorizationRedirect = (redirectUrl: string, expectedState: string): string => {
  if (expectedState.length === 0) {
    throw new RemoteMcpOAuthRedirectError('Expected OAuth state must not be empty.');
  }

  const params = new URL(redirectUrl).searchParams;

  const states = params.getAll('state');
  if (states.length === 0) {
    throw new RemoteMcpOAuthRedirectError('Authorization redirect did not include a state.');
  }
  if (states.length > 1) {
    throw new RemoteMcpOAuthRedirectError(
      'Authorization redirect included multiple state parameters.'
    );
  }
  if (states[0] !== expectedState) {
    throw new RemoteMcpOAuthRedirectError(
      'The authorization redirect answered another request (state did not match).'
    );
  }

  const error = params.get('error');
  if (error !== null) {
    const description = params.get('error_description');
    throw new RemoteMcpOAuthRedirectError(
      description === null ? error : `${error}: ${description}`
    );
  }

  const codes = params.getAll('code');
  if (codes.length === 0) {
    throw new RemoteMcpOAuthRedirectError('Authorization redirect did not include a code.');
  }
  if (codes.length > 1) {
    throw new RemoteMcpOAuthRedirectError(
      'Authorization redirect included multiple code parameters.'
    );
  }
  const [code] = codes;
  if (code === undefined || code === '') {
    throw new RemoteMcpOAuthRedirectError('Authorization redirect included an empty code.');
  }

  return code;
};
