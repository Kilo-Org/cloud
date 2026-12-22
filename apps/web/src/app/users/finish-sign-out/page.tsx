import { safeReturnPath } from '@kilocode/web-shared/lib/uts-bff/browser-session';
import { FinishSignOutClient } from './FinishSignOutClient';

const SIGN_IN_PATH = '/users/sign_in';
const AFTER_SIGN_IN_PATH = '/users/after-sign-in';
const PATH_BASE = 'https://finish-sign-out.invalid';

/**
 * The sign-in page that keeps the start's destination. The sign-in page wraps its own query into
 * `/users/after-sign-in`, so that query is handed back as is rather than nested in a second
 * after-sign-in hop. Only a canonical app page path survives; the sign-in page validates it again.
 */
function signInAgainHref(callbackPath: string | string[] | undefined): string {
  const returnTo = typeof callbackPath === 'string' ? safeReturnPath(callbackPath) : null;
  if (returnTo === null) return SIGN_IN_PATH;
  const url = new URL(returnTo, PATH_BASE);
  if (url.pathname === AFTER_SIGN_IN_PATH) return `${SIGN_IN_PATH}${url.search}`;
  return `${SIGN_IN_PATH}?${new URLSearchParams({ callbackPath: returnTo })}`;
}

/**
 * Where `/api/auth/uts/start` sends a browser that still owes an unconfirmed sign-out: a sign-in
 * cannot claim over it, so this page finishes that sign-out first, then returns to sign-in.
 */
export default async function FinishSignOutPage({ searchParams }: AppPageProps) {
  const { callbackPath } = await searchParams;
  return <FinishSignOutClient callbackUrl={signInAgainHref(callbackPath)} />;
}
