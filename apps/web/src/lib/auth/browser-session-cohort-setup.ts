import 'server-only';
import { cookies } from 'next/headers';
import { NEXTAUTH_URL } from '@kilocode/web-shared/lib/config.server';
import {
  readBrowserAuthority,
  type BrowserAuthorityRead,
} from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';
import {
  browserSessionCohortSecret,
  browserSessionCohortStage,
  browserSessionStaffSubject,
  evaluateBrowserSessionCohort,
} from '@/lib/auth/browser-session-cohort';

export type BrowserFreshSetupPath = '/api/auth/uts/start' | '/api/auth/uts/cohort-start';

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
export async function browserSessionSetupChoice(): Promise<{
  /** The fresh setup link: the original direct start while no stage is on. */
  path: BrowserFreshSetupPath;
  /** Whether this browser's established assignment selects a fresh UTS setup now. */
  allowed: boolean;
}> {
  const stage = browserSessionCohortStage();
  if (stage === 'off') return { path: '/api/auth/uts/start', allowed: true };
  const secure = NEXTAUTH_URL?.startsWith('https://') ?? false;
  const cookieHeader = await browserSessionCookieHeader();
  try {
    const secret = await browserSessionCohortSecret();
    if (secret === null) return { path: '/api/auth/uts/cohort-start', allowed: false };
    const selected = await readBrowserAuthority(cookieHeader, secure);
    if (selected.kind === 'unavailable')
      return { path: '/api/auth/uts/cohort-start', allowed: false };
    const staff = (await currentBrowserStaffSubject(cookieHeader, secure, selected)) !== null;
    const holder = selected.kind === 'current' && selected.authority.family === 'uts';
    const assignment = evaluateBrowserSessionCohort({
      stage,
      secure,
      cookieHeader,
      secret,
      staff,
      holder,
    });
    return { path: '/api/auth/uts/cohort-start', allowed: assignment.cohort === 'uts' };
  } catch {
    return { path: '/api/auth/uts/cohort-start', allowed: false };
  }
}
