import {
  browserSessionResponse,
  clearedCookie,
  existingBrowserSessionSetup,
  isAppOriginSubmission,
  retiredNextAuthSessionCookies,
} from '@kilocode/web-shared/lib/uts-bff/browser-session';
import { expiredDbscCookies } from '@kilocode/web-shared/lib/uts-bff/dbsc';
import { isSecureBrowserAuthority } from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
import { presentedBrowserAuthorityCookies } from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';

/**
 * The reset page's button (`browserResetResponse`): expires every sign-in cookie this browser
 * presented (authority bindings and credentials, the UTS session and transaction cookies, the
 * NextAuth session chunks, the DBSC bound cookie), then hands off via a `200` page to sign-in.
 * Ending the POST with a handoff page breaks the `form-action` CSP redirect chain before
 * `/users/sign_in` redirects to the UTS issuer. It writes no row and ends no session, so no other
 * browser is touched. Only a same-origin form submission is admitted: a cross-site POST clears
 * nothing.
 */
export async function POST(request: Request): Promise<Response> {
  const setup = existingBrowserSessionSetup();
  if (setup === null) return browserSessionResponse({ status: 404 });
  if (!isAppOriginSubmission(setup, request) || request.headers.has('authorization')) {
    return browserSessionResponse({ status: 403 });
  }
  const cookieHeader = request.headers.get('cookie') ?? '';
  const transactionPrefix = `${setup.cookies.transaction}-`;
  const names = new Set<string>();
  for (const pair of cookieHeader.split(';')) {
    const name = pair.slice(0, Math.max(pair.indexOf('='), 0)).trim();
    if (name === setup.cookies.session || name.startsWith(transactionPrefix)) names.add(name);
  }
  return browserSessionResponse({
    status: 200,
    handoff: {
      title: 'Continue to sign in',
      message: 'This browser session was reset. Continue to sign in.',
      destination: `${setup.appOrigin}/users/sign_in`,
      appOrigin: setup.appOrigin,
    },
    setCookies: [
      ...presentedBrowserAuthorityCookies(cookieHeader, isSecureBrowserAuthority(setup)),
      ...[...names].map(name => clearedCookie(setup, name)),
      ...retiredNextAuthSessionCookies(cookieHeader),
      ...expiredDbscCookies(cookieHeader),
    ],
  });
}
