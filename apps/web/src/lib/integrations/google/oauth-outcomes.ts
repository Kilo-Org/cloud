/**
 * Runtime-neutral Google OAuth outcome codes and Claw settings redirect path
 * builders shared by the API route handlers and client-side callers. Keep this
 * module free of server-only, node:*, next/*, and React imports.
 */

export const GOOGLE_OAUTH_SUCCESS_CODE = {
  GOOGLE_CONNECTED: 'google_connected',
  GOOGLE_DISCONNECTED: 'google_disconnected',
} as const;

export type GoogleOAuthSuccessCode =
  (typeof GOOGLE_OAUTH_SUCCESS_CODE)[keyof typeof GOOGLE_OAUTH_SUCCESS_CODE];

export const GOOGLE_OAUTH_ERROR_CODE = {
  ACCESS_DENIED: 'access_denied',
  OAUTH_ERROR: 'oauth_error',
  MISSING_PERMISSIONS: 'missing_permissions',
  CONNECTION_FAILED: 'connection_failed',
  OAUTH_INIT_FAILED: 'oauth_init_failed',
  MISSING_INSTANCE: 'missing_instance',
  MISSING_CODE: 'missing_code',
  INVALID_STATE: 'invalid_state',
  INVALID_ORIGIN: 'invalid_origin',
  INVALID_ORGANIZATION: 'invalid_organization',
  UNAUTHORIZED: 'unauthorized',
  DISCONNECT_FAILED: 'disconnect_failed',
  METHOD_NOT_ALLOWED: 'method_not_allowed',
} as const;

export type GoogleOAuthErrorCode =
  (typeof GOOGLE_OAUTH_ERROR_CODE)[keyof typeof GOOGLE_OAUTH_ERROR_CODE];

export const KNOWN_GOOGLE_OAUTH_ERROR_CODES: ReadonlySet<string> = new Set(
  Object.values(GOOGLE_OAUTH_ERROR_CODE)
);

export function isKnownGoogleOAuthErrorCode(value: string): value is GoogleOAuthErrorCode {
  return KNOWN_GOOGLE_OAUTH_ERROR_CODES.has(value);
}

/**
 * Append a key=value query param to the given path, URL-encoding both.
 */
export function appendQueryParam(path: string, key: string, value: string): string {
  const separator = path.includes('?') ? '&' : '?';
  return `${path}${separator}${encodeURIComponent(key)}=${encodeURIComponent(value)}`;
}

/**
 * Build a Claw settings path for the given (already verified) organization
 * scope. Pass `undefined` for the personal settings path.
 */
export function buildGoogleOAuthSettingsPath(
  organizationId: string | undefined | null,
  key: string,
  value: string
): string {
  const basePath = organizationId
    ? `/organizations/${organizationId}/claw/settings`
    : '/claw/settings';
  return appendQueryParam(basePath, key, value);
}

export type GoogleOAuthRedirectState =
  | {
      owner?: { type: 'user' | 'org'; id: string } | null;
      returnTo?: string;
    }
  | null
  | undefined;

/**
 * Build the post-OAuth redirect path. `returnTo` takes precedence, then the
 * verified organization settings path, then the personal settings path.
 */
export function buildGoogleOAuthRedirectPath(
  state: GoogleOAuthRedirectState,
  key: string,
  value: string
): string {
  if (state?.returnTo) {
    return appendQueryParam(state.returnTo, key, value);
  }

  const owner = state?.owner;
  return buildGoogleOAuthSettingsPath(owner?.type === 'org' ? owner.id : undefined, key, value);
}
