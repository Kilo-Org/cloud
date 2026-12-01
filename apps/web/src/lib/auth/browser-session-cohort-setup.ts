import 'server-only';
import { cookies } from 'next/headers';
import { NEXTAUTH_URL } from '@kilocode/web-shared/lib/config.server';
import {
  readBrowserAuthority,
  type BrowserAuthorityRead,
} from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';
import {
  assignBrowserSessionCohort,
  browserSessionCohortSecret,
  browserSessionCohortStage,
  browserSessionStaffSubject,
} from '@/lib/auth/browser-session-cohort';

/** The whole cookie header of the current request, as the browser-session reads expect it. */
export async function browserSessionCookieHeader(): Promise<string> {
  return (await cookies())
    .getAll()
    .map(cookie => `${cookie.name}=${cookie.value}`)
    .join('; ');
}

/**
 * The verified staff subject for this request's server-bound browser identity, or null. Pages and
 * routes read the identity through the existing trust boundary, never from a typed email.
 */
export async function currentBrowserStaffSubject(
  cookieHeader: string,
  secure: boolean,
  selected?: BrowserAuthorityRead
): Promise<string | null> {
  const authority = selected ?? (await readBrowserAuthority(cookieHeader, secure));
  return authority.kind === 'current'
    ? await browserSessionStaffSubject(authority.authority.user_id)
    : null;
}

/**
 * Whether this browser may start a fresh UTS credential setup now: always with no cohort stage on,
 * and otherwise only where the same server-side assignment used for sign-in selects UTS. A page
 * that finds this false hides the setup call to action instead of sending the browser to a launch
 * the start route would refuse.
 */
export async function browserSessionCohortSetupAllowed(): Promise<boolean> {
  const stage = browserSessionCohortStage();
  if (stage === 'off') return true;
  const secure = NEXTAUTH_URL?.startsWith('https://') ?? false;
  const cookieHeader = await browserSessionCookieHeader();
  try {
    const secret = await browserSessionCohortSecret();
    if (secret === null) return false;
    const selected = await readBrowserAuthority(cookieHeader, secure);
    if (selected.kind === 'unavailable') return false;
    const staff = (await currentBrowserStaffSubject(cookieHeader, secure, selected)) !== null;
    const holder = selected.kind === 'current' && selected.authority.family === 'uts';
    return (
      assignBrowserSessionCohort({ stage, secure, cookieHeader, secret, staff, holder }).cohort ===
      'uts'
    );
  } catch {
    return false;
  }
}
