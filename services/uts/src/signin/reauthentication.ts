import { UTS_AUTHORIZE_PATH, UTS_BROWSER_RECOVERY_REQUEST_PARAM } from '@kilocode/uts-contracts';
import { paramsOf } from '../oauth/params';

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
  // Read as `/authorize` reads them: an empty value is absent, and `prompt` and `max_age` count
  // only beside the `openid` scope.
  const params = paramsOf(url.searchParams);
  if (params.one(UTS_BROWSER_RECOVERY_REQUEST_PARAM).status !== 'absent') return true;
  const words = (name: string) => {
    const param = params.one(name);
    return param.status === 'present' ? param.value.split(' ') : [];
  };
  return (
    words('scope').includes('openid') &&
    (params.one('max_age').status !== 'absent' || words('prompt').includes('login'))
  );
}
