import type { ClientIdMetadataUrlProblem } from '@kilocode/uts-contracts';
import { clientIdMetadataUrlProblem } from '@kilocode/uts-contracts';
import type { OAuthClientMetadata } from '@modelcontextprotocol/sdk/shared/auth.js';

/**
 * Pure OAuth helpers for the remote MCP feature. No browser APIs live here so
 * everything is unit-testable in plain Node.
 */

const OAUTH_STATE_BYTES = 32;

/** Generates a cryptographically random URL-safe OAuth state value. */
export const generateOAuthState = (): string => {
  const bytes = new Uint8Array(OAUTH_STATE_BYTES);
  crypto.getRandomValues(bytes);
  let binary = '';
  for (const byte of bytes) {
    binary += String.fromCodePoint(byte);
  }
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/u, '');
};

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

const CLIENT_METADATA_URL_PROBLEM_MESSAGES = {
  'carries credentials': 'Client metadata URL must not include userinfo.',
  'has a query or fragment': 'Client metadata URL must not include a query or fragment.',
  'has no path': 'Client metadata URL must include a non-root path.',
  'names a port': 'Client metadata URL must not specify a port.',
  'not HTTPS': 'Client metadata URL must use the https scheme.',
  'not a URL': 'Client metadata URL must be a valid URL.',
  'not in canonical form': 'Client metadata URL must be in canonical form.',
} satisfies Record<ClientIdMetadataUrlProblem, string>;

const parseClientMetadataUrl = (value: string): URL => {
  try {
    return new URL(value);
  } catch {
    throw new Error('Client metadata URL must be a valid URL.');
  }
};

const decodeClientMetadataPathSegment = (segment: string): string => {
  try {
    return decodeURIComponent(segment);
  } catch {
    throw new Error('Client metadata URL must not contain invalid path encoding.');
  }
};

/**
 * Validates an OAuth 2.0 Client ID Metadata Document URL
 * (`draft-ietf-oauth-client-id-metadata-document`). The value must be a
 * canonical HTTPS URL with a non-root path and no userinfo, explicit port,
 * query, or fragment.
 */
export const validateClientMetadataUrl = (value: string): string => {
  const url = parseClientMetadataUrl(value);

  if (url.protocol !== 'https:') {
    throw new Error('Client metadata URL must use the https scheme.');
  }
  if (value.includes('#')) {
    throw new Error('Client metadata URL must not include a fragment.');
  }
  if (value.includes('?')) {
    throw new Error('Client metadata URL must not include a query string.');
  }

  const schemeSeparator = value.indexOf('://');
  if (schemeSeparator === -1) {
    throw new Error('Client metadata URL must be an absolute URL.');
  }
  const afterScheme = value.slice(schemeSeparator + 3).replace(/^[/\\]+/u, '');
  const authorityEnd = afterScheme.search(/[\\/?#]/u);
  const authority = authorityEnd === -1 ? afterScheme : afterScheme.slice(0, authorityEnd);
  if (authority.includes('@')) {
    throw new Error('Client metadata URL must not include userinfo.');
  }
  if (url.pathname === '/' || url.pathname === '') {
    throw new Error('Client metadata URL must include a non-root path.');
  }

  const pathDelimiter = /[\\/]/u.exec(afterScheme);
  if (pathDelimiter !== null) {
    for (const segment of afterScheme.slice(pathDelimiter.index).split(/[\\/]/u)) {
      const decoded = decodeClientMetadataPathSegment(segment);
      if (decoded === '.' || decoded === '..') {
        throw new Error('Client metadata URL must not contain dot-segment path traversal.');
      }
    }
  }

  const problem = clientIdMetadataUrlProblem(value);
  if (problem !== null) {
    throw new Error(CLIENT_METADATA_URL_PROBLEM_MESSAGES[problem]);
  }

  return url.toString();
};

/** Builds public-client (no secret) PKCE registration metadata. */
export const buildPublicClientMetadata = (redirectUrl: string): OAuthClientMetadata => ({
  client_name: 'Kilo Extension',
  grant_types: ['authorization_code', 'refresh_token'],
  redirect_uris: [redirectUrl],
  response_types: ['code'],
  token_endpoint_auth_method: 'none',
});
