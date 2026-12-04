import type { NextRequest } from 'next/server';
import {
  browserSessionSetup,
  clearedCookie,
} from '@kilocode/web-shared/lib/uts-bff/browser-session';
import { isSameOriginNavigation } from '@/lib/auth/same-origin';

const SIGN_IN = '/users/sign_in?uts_reset=1';
const SCOPED_AUTHORITY_PREFIX = 'kilo-web-authority-';

/**
 * Clears a stale UTS browser cookie and returns to the sign-in page. This is the end-safe exit for
 * a handle the app already refused (ended, signed out, or refused): it never calls UTS. The sign-in
 * page sees `uts_reset=1` and renders the NextAuth form, so a dead handle cannot bounce between
 * the app and the sign-in page. A cross-site or unknown deployment request clears nothing.
 */
export async function GET(request: NextRequest): Promise<Response> {
  const setup = browserSessionSetup();
  const respond = (clear: boolean): Response => {
    const headers = new Headers({
      Location: SIGN_IN,
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer',
    });
    if (setup !== null && clear) {
      const prefix = `${setup.environment === 'development' ? '' : '__Host-'}${SCOPED_AUTHORITY_PREFIX}`;
      const names = new Set<string>([setup.cookies.session]);
      for (const pair of (request.headers.get('cookie') ?? '').split(';')) {
        const separator = pair.indexOf('=');
        const name = separator === -1 ? '' : pair.slice(0, separator).trim();
        if (name.startsWith(prefix)) names.add(name);
      }
      for (const name of names) headers.append('set-cookie', clearedCookie(setup, name));
    }
    return new Response(null, { status: 303, headers });
  };
  if (setup === null || !isSameOriginNavigation(request)) return respond(false);
  return respond(true);
}
