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

/**
 * Parses the redirect URL the auth flow returns and extracts the `code`.
 * Throws if the URL is malformed, carries an OAuth `error`, lacks a `code`, or
 * its OAuth `state` does not exactly match `expectedState`.
 */
export const parseAuthorizationRedirect = (redirectUrl: string, expectedState: string): string => {
  if (expectedState.length === 0) {
    throw new Error('Expected OAuth state must not be empty.');
  }

  const params = new URL(redirectUrl).searchParams;

  const states = params.getAll('state');
  if (states.length === 0) {
    throw new Error('Authorization redirect did not include a state.');
  }
  if (states.length > 1) {
    throw new Error('Authorization redirect included multiple state parameters.');
  }
  if (states[0] !== expectedState) {
    throw new Error('Authorization redirect state did not match.');
  }

  const error = params.get('error');
  if (error !== null) {
    const description = params.get('error_description');
    throw new Error(description === null ? error : `${error}: ${description}`);
  }

  const codes = params.getAll('code');
  if (codes.length === 0) {
    throw new Error('Authorization redirect did not include a code.');
  }
  if (codes.length > 1) {
    throw new Error('Authorization redirect included multiple code parameters.');
  }
  const [code] = codes;
  if (code === undefined || code === '') {
    throw new Error('Authorization redirect included an empty code.');
  }

  return code;
};

/**
 * Validates and normalizes an OAuth 2.0 Client ID Metadata Document URL
 * (`draft-ietf-oauth-client-id-metadata-document`). The value must use HTTPS,
 * carry a non-root path, omit userinfo and fragments, and avoid dot-segment
 * traversal.
 */
export const validateClientMetadataUrl = (value: string): string => {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error('Client metadata URL must be a valid URL.');
  }

  if (url.protocol !== 'https:') {
    throw new Error('Client metadata URL must use the https scheme.');
  }
  if (value.includes('#')) {
    throw new Error('Client metadata URL must not include a fragment.');
  }

  const schemeSeparator = value.indexOf('://');
  if (schemeSeparator === -1) {
    throw new Error('Client metadata URL must be an absolute URL.');
  }
  const afterScheme = value.slice(schemeSeparator + 3);
  const queryStart = afterScheme.indexOf('?');
  const withoutQuery = queryStart === -1 ? afterScheme : afterScheme.slice(0, queryStart);
  const authorityEnd = withoutQuery.search(/[\\/]/u);
  const authority = authorityEnd === -1 ? withoutQuery : withoutQuery.slice(0, authorityEnd);
  if (authority.includes('@')) {
    throw new Error('Client metadata URL must not include userinfo.');
  }
  if (url.pathname === '/' || url.pathname === '') {
    throw new Error('Client metadata URL must include a non-root path.');
  }

  const pathDelimiter = /[\\/]/u.exec(withoutQuery);
  if (pathDelimiter !== null) {
    for (const segment of withoutQuery.slice(pathDelimiter.index).split(/[\\/]/u)) {
      let decoded: string;
      try {
        decoded = decodeURIComponent(segment);
      } catch {
        throw new Error('Client metadata URL must not contain invalid path encoding.');
      }
      if (decoded === '.' || decoded === '..') {
        throw new Error('Client metadata URL must not contain dot-segment path traversal.');
      }
    }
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
