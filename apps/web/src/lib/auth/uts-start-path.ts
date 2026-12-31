import {
  KILO_WEB_START_PATH,
  UTS_SIGNIN_MODE_PARAM,
  UTS_SIGNIN_MODE_SIGNUP,
} from '@kilocode/uts-contracts';
import type { SignInRoutingHint } from '@kilocode/web-shared/lib/uts-bff/browser-signin-hint';
import getSignInCallbackUrl from '@/lib/getSignInCallbackUrl';

/**
 * The UTS start path with the caller's validated parts as its query: the callback path, the
 * SSO routing hint (a domain alone still sends `sso=true`), the signup mode and any reauth
 * credential references. Pure and client-safe; no part is validated here, because every
 * caller has already validated its own.
 */
export function utsStartHref(init: {
  callbackPath?: string | null;
  sso?: boolean;
  domain?: string | null;
  mode?: 'signup';
  reauth?: string | readonly string[];
}): string {
  const search = new URLSearchParams();
  if (init.callbackPath) search.set('callbackPath', init.callbackPath);
  if (init.sso || init.domain) search.set('sso', 'true');
  if (init.domain) search.set('domain', init.domain);
  if (init.mode === 'signup') search.set(UTS_SIGNIN_MODE_PARAM, UTS_SIGNIN_MODE_SIGNUP);
  const reauth = init.reauth;
  if (typeof reauth === 'string') {
    if (reauth) search.append('reauth', reauth);
  } else if (reauth !== undefined) {
    for (const value of reauth) search.append('reauth', value);
  }
  const query = search.toString();
  return query === '' ? KILO_WEB_START_PATH : `${KILO_WEB_START_PATH}?${query}`;
}

/**
 * The UTS start the sign-in and sign-up pages redirect to: the validated callback path (which
 * keeps the attribution parameters) and the validated SSO hint. `mode=signup` asks UTS for the
 * create copy; it is display context only and UTS validates it again.
 */
export function utsStartPath(
  params: NextAppSearchParams,
  hint: SignInRoutingHint | null,
  mode?: 'signup'
): string {
  return utsStartHref({
    callbackPath: getSignInCallbackUrl(params),
    sso: hint?.sso,
    domain: hint?.domain,
    mode,
  });
}
