import { UTS_BROWSER_SESSION_ABSOLUTE_SECONDS } from '@kilocode/uts-contracts';
import { isRandomCredential, sha256 } from '../token/credentials';
import { uniqueCookie } from './cookies';

/**
 * The browser session of the sign-in pages (design 5.3): an opaque cookie on the issuer origin,
 * 32 random bytes, stored only as its SHA-256. `__Host-` keeps it to this host, over HTTPS, on
 * every path; `HttpOnly` keeps it from page script; `SameSite=Lax` keeps it off cross-site
 * subrequests and form posts. The row decides the session's life (14 days idle, 30 days at most);
 * the cookie lasts the 30 days.
 */
export const SESSION_COOKIE = '__Host-uts_session';

/** The session value the request's `Cookie` header carries, or null. */
export function sessionCookieValue(request: Request): string | null {
  const value = uniqueCookie(request.headers.get('Cookie'), SESSION_COOKIE);
  return value !== null && isRandomCredential(value) ? value : null;
}

/** The issuer session a sign-in replaces in the browser that finishes it. */
export type ReplacedSession = {
  /** The hash of the session cookie the request carried, which the new cookie overwrites. */
  replacedSessionTokenHash?: Uint8Array;
};

export async function replacedSession(request: Request): Promise<ReplacedSession> {
  const value = sessionCookieValue(request);
  return value === null ? {} : { replacedSessionTokenHash: await sha256(value) };
}

function sessionSetCookie(value: string, maxAge: number): string {
  return `${SESSION_COOKIE}=${value}; Path=/; Max-Age=${maxAge}; Secure; HttpOnly; SameSite=Lax`;
}

/** The `Set-Cookie` value that starts a session. */
export function sessionCookie(value: string): string {
  return sessionSetCookie(value, UTS_BROWSER_SESSION_ABSOLUTE_SECONDS);
}

/** The `Set-Cookie` value that clears the issuer session. */
export function endSessionCookie(): string {
  return sessionSetCookie('', 0);
}
