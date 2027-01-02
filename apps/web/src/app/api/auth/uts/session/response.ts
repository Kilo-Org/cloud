import { readNextAuthSecret } from '@kilocode/web-shared/lib/tokens';
import {
  browserSessionResponse,
  existingBrowserSessionSetup,
  isAppOriginSubmission,
} from '@kilocode/web-shared/lib/uts-bff/browser-session';
import {
  DBSC_PENDING_COOKIE,
  DBSC_REGISTRATION_HEADER,
  dbscOriginSupported,
  pendingDbscRegistration,
} from '@kilocode/web-shared/lib/uts-bff/dbsc';
import {
  cookieValues,
  utsBrowserSessionEnvironment,
} from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
import {
  hasBrowserBinding,
  hasScopedBrowserAuthority,
  type BrowserAuthorityRead,
} from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';
import {
  getBrowserSessionStateWithAuthority,
  getBrowserSessionStateWithViewerAndAuthority,
  type BrowserSessionState,
} from '@kilocode/web-shared/lib/user/server';
import type { User } from '@kilocode/db/schema';
import { toClientUser } from '@/lib/user/client-user';
import {
  browserSessionCheckOutcome,
  logBrowserSessionCheck,
} from '@/lib/auth/browser-session-check-log';
import {
  browserSessionSignedInSchema,
  browserSessionViewerAnswerSchema,
  type BrowserSessionSignedOut,
  type BrowserSessionUnavailable,
} from '@/lib/auth/browser-session-check';

async function signedInResponse(
  request: Request | undefined,
  cookieHeader: string | null,
  state: Extract<BrowserSessionState, { status: 'signed_in' }>,
  authorityRead: BrowserAuthorityRead | undefined,
  user: User | undefined,
  includeViewer: boolean
): Promise<Response> {
  const signedIn = browserSessionSignedInSchema.parse({
    status: 'signed_in',
    family: state.family,
    expires: state.expires,
    isNewUser: state.isNewUser,
  });
  const json =
    includeViewer && user !== undefined
      ? browserSessionViewerAnswerSchema.parse({ ...signedIn, user: toClientUser(user) })
      : signedIn;
  const response = browserSessionResponse({ status: 200, json });
  if (
    authorityRead?.kind !== 'current' ||
    request?.headers.get('sec-fetch-site') !== 'same-origin' ||
    cookieHeader === null ||
    cookieValues(cookieHeader, DBSC_PENDING_COOKIE).length !== 1
  ) {
    return response;
  }
  try {
    const setup = existingBrowserSessionSetup();
    if (!setup || !dbscOriginSupported(setup.appOrigin) || !isAppOriginSubmission(setup, request)) {
      return response;
    }
    const registration = pendingDbscRegistration(
      await readNextAuthSecret(),
      setup.appOrigin,
      authorityRead.authority.generation,
      cookieHeader
    );
    if (registration !== null) response.headers.set(DBSC_REGISTRATION_HEADER, registration);
  } catch {
    // A failed device binding must never downgrade the signed-in answer.
    console.warn(JSON.stringify({ event: 'uts.session.dbsc_unavailable' }));
  }
  return response;
}

async function respondToBrowserSession(
  request: Request | undefined,
  cookieHeader: string | null,
  state: BrowserSessionState,
  authorityRead: BrowserAuthorityRead | undefined,
  user: User | undefined,
  includeViewer: boolean
): Promise<Response> {
  const outcome = browserSessionCheckOutcome(state);
  logBrowserSessionCheck(request, outcome);
  switch (state.status) {
    case 'signed_in':
      return signedInResponse(request, cookieHeader, state, authorityRead, user, includeViewer);
    case 'unavailable':
      return browserSessionResponse({
        status: 503,
        json: { status: 'unavailable' } satisfies BrowserSessionUnavailable,
        retryAfterSeconds: state.retryAfterSeconds,
      });
    case 'refused':
      return browserSessionResponse({
        status: state.httpStatus,
        json: { status: 'refused' } satisfies BrowserSessionSignedOut,
      });
    case 'signed_out':
      return browserSessionResponse({
        status: 401,
        json: {
          status: outcome === 'ended' ? 'ended' : 'signed_out',
        } satisfies BrowserSessionSignedOut,
      });
  }
}

export async function handleBrowserSessionCheck(
  request: Request | undefined,
  includeViewer: boolean
): Promise<Response> {
  const cookieHeader = request?.headers.get('cookie') ?? null;
  if (
    utsBrowserSessionEnvironment() === null &&
    !hasBrowserBinding(cookieHeader) &&
    !hasScopedBrowserAuthority(cookieHeader)
  ) {
    logBrowserSessionCheck(request, 'route_unavailable');
    return browserSessionResponse({ status: 404 });
  }
  if (includeViewer) {
    const { state, authorityRead, user } = await getBrowserSessionStateWithViewerAndAuthority({
      requestHeaders: request?.headers,
    });
    return respondToBrowserSession(request, cookieHeader, state, authorityRead, user, true);
  }
  const { state, authorityRead } = await getBrowserSessionStateWithAuthority({
    requestHeaders: request?.headers,
  });
  return respondToBrowserSession(request, cookieHeader, state, authorityRead, undefined, false);
}
