import { z } from 'zod';

const nonEmptyString = z.string().min(1);

/*
 * Persisted state may contain an empty string for an optional OAuth field; treat it as
 * absent so a single blank value neither drops the whole entry nor survives a reload.
 */
const optionalNonEmptyString = z
  .string()
  .transform(value => (value === '' ? undefined : value))
  .optional();

const pruneUndefinedFields = <Value extends Record<string, unknown>>(value: Value): Value => {
  const result = { ...value };
  for (const [key, field] of Object.entries(result)) {
    if (field === undefined) {
      Reflect.deleteProperty(result, key);
    }
  }
  return result;
};

/** OAuth tokens for one remote MCP server, keeping extra MCP SDK fields. */
export const remoteMcpOAuthTokensSchema = z
  .object({
    access_token: nonEmptyString,
    token_type: nonEmptyString,
    id_token: optionalNonEmptyString,
    expires_in: z.number().optional(),
    scope: optionalNonEmptyString,
    refresh_token: optionalNonEmptyString,
  })
  .loose()
  .transform(pruneUndefinedFields);

/** Dynamically registered OAuth client information, keeping extra MCP SDK fields. */
export const remoteMcpOAuthClientSchema = z
  .object({
    client_id: nonEmptyString,
    client_secret: optionalNonEmptyString,
    client_id_issued_at: z.number().optional(),
    client_secret_expires_at: z.number().optional(),
    token_endpoint_auth_method: optionalNonEmptyString,
  })
  .loose()
  .transform(pruneUndefinedFields);

/** Thrown when the OAuth authorization callback fails, denies access, or returns an invalid payload. */
export class RemoteMcpOAuthRedirectError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RemoteMcpOAuthRedirectError';
  }
}

const parseRedirectUrl = (redirectUrl: string): URL => {
  try {
    return new URL(redirectUrl);
  } catch {
    throw new RemoteMcpOAuthRedirectError('Authorization redirect URL is malformed.');
  }
};

/**
 * Parses the redirect URL the auth flow returns and extracts the `code`.
 * Throws if the URL is malformed, carries an OAuth `error`, lacks a `code`, or
 * its OAuth `state` does not exactly match `expectedState`.
 */
export const parseAuthorizationRedirect = (redirectUrl: string, expectedState: string): string => {
  if (expectedState.length === 0) {
    throw new RemoteMcpOAuthRedirectError('Expected OAuth state must not be empty.');
  }

  const params = parseRedirectUrl(redirectUrl).searchParams;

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
    throw new RemoteMcpOAuthRedirectError('Authorization redirect state did not match.');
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
