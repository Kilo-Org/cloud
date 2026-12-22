import { UTS_AUTHORIZE_PATH, UTS_BROWSER_RECOVERY_REQUEST_PARAM } from '@kilocode/uts-contracts';

/**
 * Whether the authorization request a sign-in returns to asks for a new authentication: an OIDC
 * request with `prompt=login` or any `max_age` (OIDC Core 3.1.2.1), or the signed `kilo-web`
 * request behind a Tier B `recent_sign_in` check. The stored return path carries the request, so a
 * flow's start and its callback read the same answer without a column of their own. An identity
 * provider's existing session never satisfies such a request by itself.
 */
export function requiresReauthentication(returnTo: string): boolean {
  const url = new URL(returnTo, 'https://issuer.invalid');
  if (url.pathname !== UTS_AUTHORIZE_PATH) return false;
  const params = url.searchParams;
  if (params.has(UTS_BROWSER_RECOVERY_REQUEST_PARAM)) return true;
  // `prompt` and `max_age` count only beside the `openid` scope, as `/authorize` reads them.
  const words = (name: string) => params.get(name)?.split(' ') ?? [];
  return (
    words('scope').includes('openid') &&
    (params.has('max_age') || words('prompt').includes('login'))
  );
}
