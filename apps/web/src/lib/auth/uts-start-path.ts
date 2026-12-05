import {
  UTS_SIGNIN_MODE_PARAM,
  UTS_SIGNIN_MODE_SIGNUP,
} from '@kilocode/uts-contracts';
import type { SignInRoutingHint } from '@kilocode/web-shared/lib/uts-bff/browser-signin-hint';
import getSignInCallbackUrl from '@/lib/getSignInCallbackUrl';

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
  const search = new URLSearchParams({ callbackPath: getSignInCallbackUrl(params) });
  if (hint?.sso) search.set('sso', 'true');
  if (hint?.domain) search.set('domain', hint.domain);
  if (mode === 'signup') search.set(UTS_SIGNIN_MODE_PARAM, UTS_SIGNIN_MODE_SIGNUP);
  return `/api/auth/uts/start?${search}`;
}
