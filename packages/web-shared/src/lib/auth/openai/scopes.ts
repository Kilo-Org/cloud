/**
 * The OAuth scopes for the OpenAI ("Sign in with ChatGPT") client.
 *
 * This module is deliberately free of `server-only` and of environment reads:
 * the BYOK card is a client component and needs `OPENAI_TOKEN_SHARING_SCOPE` to
 * add the delegated-access scope to the authorization request. Server code
 * keeps importing it from `./config`, which re-exports these values.
 */

/** Identity-only scopes: stable subject, profile, and email claims. */
export const OPENAI_IDENTITY_SCOPE = 'openid profile email';

/**
 * The scopes that make a grant a delegated BYOK credential rather than an
 * identity-only sign-in: `resource.invoke` calls the API on the person's
 * behalf, `chatgpt.tokens.use.obo` spends their ChatGPT allowance, and
 * `offline_access` makes the token renewable. This is the single source of
 * truth for the token-sharing request and grant check; a person can decline
 * token sharing while still granting identity, so identity-only grants none.
 */
const OPENAI_DELEGATED_SCOPES = [
  'offline_access',
  'resource.invoke',
  'chatgpt.tokens.use.obo',
] as const;

/** Token-sharing scopes, used once a client is approved for delegated access. */
export const OPENAI_TOKEN_SHARING_SCOPE = `${OPENAI_IDENTITY_SCOPE} ${OPENAI_DELEGATED_SCOPES.join(' ')}`;

/** The API resource that token sharing targets. */
export const OPENAI_RESOURCE = 'https://api.openai.com/v1';

/**
 * True when a completed authorization granted the delegated-access scopes.
 *
 * RFC 6749 §5.1 lets a token response omit `scope` when it is identical to the
 * scope that was requested, so an omitted scope falls back to the refresh token:
 * `offline_access` is the only scope for which OpenAI issues one, and the
 * identity-only sign-in flow never requests it.
 */
export function isOpenAiTokenSharingGrant(grant: {
  scope?: string | null;
  refresh_token?: string | null;
}): boolean {
  const scope = typeof grant.scope === 'string' ? grant.scope.trim() : '';
  if (scope !== '') {
    const granted = new Set(scope.split(/\s+/));
    return OPENAI_DELEGATED_SCOPES.every(required => granted.has(required));
  }

  return typeof grant.refresh_token === 'string' && grant.refresh_token !== '';
}
