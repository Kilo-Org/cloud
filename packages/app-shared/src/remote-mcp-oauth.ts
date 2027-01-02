import { z } from 'zod';

const nonEmptyStringSchema = z.string().min(1);

// SDK OAuthClientInformation: client_id is required; other fields are optional.
export const remoteMcpOAuthClientInformationSchema = z
  .object({
    client_id: nonEmptyStringSchema,
    client_id_issued_at: z.number().optional(),
    client_secret: nonEmptyStringSchema.optional(),
    client_secret_expires_at: z.number().optional(),
  })
  .loose();

// SDK OAuthTokens: access_token and token_type are required.
export const remoteMcpOAuthTokensSchema = z
  .object({
    access_token: nonEmptyStringSchema,
    expires_in: z.number().optional(),
    id_token: nonEmptyStringSchema.optional(),
    refresh_token: nonEmptyStringSchema.optional(),
    scope: nonEmptyStringSchema.optional(),
    token_type: nonEmptyStringSchema,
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

  let params: URLSearchParams;
  try {
    params = new URL(redirectUrl).searchParams;
  } catch {
    throw new RemoteMcpOAuthRedirectError('Authorization redirect URL is not valid.');
  }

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
      'Authorization redirect state did not match: the authorization redirect answered another request.'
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
    throw new RemoteMcpOAuthRedirectError('Authorization redirect carried no code.');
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
