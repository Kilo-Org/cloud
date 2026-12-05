import { UTS_OAUTH_PROVIDERS } from '@kilocode/uts-contracts';
import { z } from 'zod';

/**
 * The method this browser last signed in with, for the sign-in page's "Last used" badge. A
 * finished sign-in sets it; the page reads it when it renders. The cookie names the method only:
 * no account, address or subject. `__Host-` keeps it to this host over HTTPS on every path, and
 * `SameSite=Lax` keeps it off cross-site subrequests. Only the server reads it, so it is
 * `HttpOnly`. It lives a year.
 */
export const LAST_METHOD_COOKIE = '__Host-uts_last_method';

const LastMethodSchema = z.enum([...UTS_OAUTH_PROVIDERS, 'workos', 'email', 'passkey']);
export type LastMethod = z.infer<typeof LastMethodSchema>;

const ONE_YEAR_SECONDS = 365 * 24 * 60 * 60;

export function lastMethodCookie(method: LastMethod): string {
  return `${LAST_METHOD_COOKIE}=${method}; Path=/; Max-Age=${ONE_YEAR_SECONDS}; Secure; HttpOnly; SameSite=Lax`;
}

/** The method the request's cookie names, or null: none, an unknown value, or two cookies. */
export function lastMethodOf(request: Request): LastMethod | null {
  const values = (request.headers.get('Cookie') ?? '')
    .split(';')
    .map(part => part.trim())
    .filter(part => part.startsWith(`${LAST_METHOD_COOKIE}=`))
    .map(part => part.slice(LAST_METHOD_COOKIE.length + 1));
  if (values.length !== 1) return null;
  const parsed = LastMethodSchema.safeParse(values[0]);
  return parsed.success ? parsed.data : null;
}
