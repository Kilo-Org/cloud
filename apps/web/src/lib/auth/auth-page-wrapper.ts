import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import {
  throwIfSessionCheckUnavailable,
  utsBrowserSessionEnvironment,
} from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
import { redirect } from 'next/navigation';
import { detectSsoAccountMismatch, type SsoAccountMismatch } from '@/lib/auth/sso-account-mismatch';

export type AuthPageProps = {
  params: Record<string, string>;
  error: string | undefined;
  /**
   * The mismatch carries the account this server read resolved, so the notice can bind its
   * sign-out without waiting for a client viewer that may have changed account since.
   */
  accountMismatch?: SsoAccountMismatch & { currentUserId: string };
};

/**
 * Collapses raw search params to one string per key. The first value wins,
 * matching the device-auth page. Without this, a repeated key (`?email=a&email=b`)
 * arrives as an array and reaches `normalizeAccountEmail` (or the sign-in form),
 * where `.trim()` throws a `TypeError` instead of rendering the page.
 */
function normalizeSearchParams(params: NextAppSearchParams): Record<string, string> {
  const normalized: Record<string, string> = {};
  for (const [key, value] of Object.entries(params)) {
    const firstValue = Array.isArray(value) ? value[0] : value;
    if (firstValue !== undefined) {
      normalized[key] = firstValue;
    }
  }
  return normalized;
}

// The retired code cannot describe the outcome of a current submission. Only a deployment whose
// browser sessions are UTS retired it; with the UTS flag off the legacy page must still answer it.
const RETIRED_SIGN_OUT_ERROR = 'SIGN-OUT-REQUIRED';

/** Normalizes auth page search params and strips retired error codes without touching auth state. */
export async function resolveAuthPageSearchParams(
  searchParams: NextAppSearchParamsPromise
): Promise<{ params: Record<string, string>; error: string | undefined }> {
  const params = normalizeSearchParams(await searchParams);
  const error =
    params['error'] === RETIRED_SIGN_OUT_ERROR && utsBrowserSessionEnvironment() !== null
      ? undefined
      : params['error'];
  return { params, error };
}

/**
 * Shared server-side logic for auth pages (sign in and sign up).
 * Checks if user is already logged in and redirects if so.
 * Returns the search params for use in the page component.
 *
 * An Enterprise SSO request that names a different address than the signed-in
 * session must not redirect: the page renders a mismatch notice so the visitor
 * can sign out and continue as the address the app asked for. A signed-in
 * visitor with a missing or matching `email` keeps the existing redirect, while
 * a signed-out visitor returns `{ params, error }` without redirecting so the
 * auth page renders.
 */
export async function getAuthPageProps(
  searchParams: NextAppSearchParamsPromise,
  loggedInRedirectPath?: string
): Promise<AuthPageProps> {
  const { params, error } = await resolveAuthPageSearchParams(searchParams);
  const auth = await getUserFromAuth({ adminOnly: false, DANGEROUS_allowBlockedUsers: true });
  // A browser whose UTS session could not be checked is still signed in: never offer it a sign-in.
  throwIfSessionCheckUnavailable(auth);
  const currentUser = auth.user;

  if (currentUser) {
    const accountMismatch = detectSsoAccountMismatch(params, currentUser.google_user_email);
    if (accountMismatch) {
      return {
        params,
        error,
        accountMismatch: { ...accountMismatch, currentUserId: currentUser.id },
      };
    }

    const redirectPath = loggedInRedirectPath ?? '/users/after-sign-in';
    redirect(`${redirectPath}?${new URLSearchParams(params).toString()}`);
  }

  return { params, error };
}
