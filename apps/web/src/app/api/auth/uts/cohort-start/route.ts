import type { NextRequest } from 'next/server';
import {
  browserSessionResponse,
  browserSessionSetup,
  safeReturnPath,
} from '@kilocode/web-shared/lib/uts-bff/browser-session';
import { readBrowserAuthority } from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';
import { getUserFromSessionForCredentialIssuance } from '@kilocode/web-shared/lib/user/server';
import { isSameOriginNavigation } from '@/lib/auth/same-origin';
import {
  assignBrowserSessionCohort,
  browserCohortAttemptId,
  browserSessionCohortSecret,
  browserSessionCohortStage,
  browserSessionStaffSubject,
  cohortSessionId,
  mintBrowserCohortLaunch,
} from '@/lib/auth/browser-session-cohort';

/**
 * The one server-bound setup path for a fresh UTS browser session started from an account page
 * (D136). The server decides eligibility with the same stable assignment and verified staff fact as
 * a sign-in, mints the launch proof, and sends the browser to `/api/auth/uts/start`. With no cohort
 * stage on it forwards straight to the start route, so the feature behaves as it did before. An
 * unselected browser is refused instead of being given an unproved direct launch.
 */
export async function GET(request: NextRequest): Promise<Response> {
  const setup = browserSessionSetup();
  if (setup === null) return browserSessionResponse({ status: 404 });
  if (request.nextUrl.origin !== setup.appOrigin || !isSameOriginNavigation(request)) {
    return browserSessionResponse({ status: 403, text: 'Start the sign-in from the app.' });
  }
  // Reauth keeps its own path and its own proof; this route never mints one.
  if (request.nextUrl.searchParams.has('reauth')) {
    return browserSessionResponse({
      status: 403,
      text: 'Start the sign-in again from the account page.',
    });
  }
  const requested = request.nextUrl.searchParams.getAll('callbackPath');
  const returnPath = requested.length === 1 ? safeReturnPath(requested[0] ?? '') : null;
  if (returnPath === null) {
    return browserSessionResponse({ status: 400, text: 'Start the sign-in from the app.' });
  }
  const startPath = `${setup.appOrigin}/api/auth/uts/start`;
  const stage = browserSessionCohortStage();
  if (stage === 'off') {
    return browserSessionResponse({
      status: 303,
      location: `${startPath}?${new URLSearchParams({ callbackPath: returnPath })}`,
    });
  }

  const secure = setup.appOrigin.startsWith('https://');
  const cookieHeader = request.headers.get('cookie');
  try {
    const auth = await getUserFromSessionForCredentialIssuance();
    if (auth.sessionCheckUnavailable) return auth.authFailedResponse;
    const { user } = auth;
    if (user === null) {
      return browserSessionResponse({ status: 401, text: 'Sign in to start credential setup.' });
    }
    const secret = await browserSessionCohortSecret();
    if (secret === null) {
      return browserSessionResponse({ status: 503, text: 'A new sign-in is unavailable.' });
    }
    const selected = await readBrowserAuthority(cookieHeader, secure);
    if (selected.kind === 'unavailable') {
      return browserSessionResponse({
        status: 503,
        text: 'Could not check your sign-in. Try again.',
      });
    }
    if (
      selected.kind === 'current'
        ? selected.authority.user_id !== user.id
        : selected.kind !== 'unbound' && selected.kind !== 'initial'
    ) {
      return browserSessionResponse({
        status: 409,
        text: 'Your sign-in has changed. Reload the account page.',
      });
    }
    const staff =
      selected.kind === 'current'
        ? await browserSessionStaffSubject(selected.authority.user_id)
        : null;
    const assignment = assignBrowserSessionCohort({
      stage,
      secure,
      cookieHeader,
      secret,
      staff: staff !== null,
      holder: selected.kind === 'current' && selected.authority.family === 'uts',
      sessionId:
        cohortSessionId(secret, auth.webSessionId, cookieHeader) ??
        (selected.kind === 'current' || selected.kind === 'initial'
          ? selected.authority.binding_hash
          : undefined),
    });
    if (assignment.cohort !== 'uts' || assignment.id === null) {
      return browserSessionResponse({
        status: 403,
        text: 'A new sign-in is unavailable.',
        setCookies: assignment.setCookie === undefined ? [] : [assignment.setCookie],
      });
    }
    const attempt = browserCohortAttemptId();
    const launch = mintBrowserCohortLaunch({
      secure,
      secret,
      attempt,
      cohortId: assignment.id,
      subject: user.id,
      requiresStaff: staff !== null,
      provider: null,
      returnPath,
    });
    return browserSessionResponse({
      status: 303,
      location: `${startPath}?${new URLSearchParams({ callbackPath: returnPath, attempt })}`,
      setCookies: [...(assignment.setCookie === undefined ? [] : [assignment.setCookie]), launch],
    });
  } catch {
    return browserSessionResponse({ status: 503, text: 'A new sign-in is unavailable.' });
  }
}
