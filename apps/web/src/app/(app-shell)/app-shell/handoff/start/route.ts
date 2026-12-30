import type { NextRequest } from 'next/server';
import { TRPCError } from '@trpc/server';
import {
  getBrowserSessionState,
  readScopedUtsBrowserSessionOrState,
} from '@kilocode/web-shared/lib/user/server';
import {
  assertOrganizationSso,
  ensureMemberOrganizationAccess,
} from '@kilocode/web-shared/routers/organizations/utils';
import { browserSsoContextFromProvenance } from '@kilocode/app-shared/organizations/sso-policy';
import { createAppShellHandoff } from '@/lib/app-shell/handoff-token';
import { appShellRedirect } from '@/lib/app-shell/redirect';
import {
  APP_SHELL_CONTINUE_PATH,
  APP_SHELL_EXPIRED_PATH,
  APP_SHELL_HANDOFF_PATH,
  APP_SHELL_UNAVAILABLE_PATH,
  appShellTargetSchema,
  buildAppShellSignInPath,
  buildAppShellTargetPath,
  organizationIdOfTarget,
} from '@/lib/app-shell/shell-paths';
import { isSameOriginNavigation } from '@/lib/auth/same-origin';

/**
 * Whether the request is a top-level document navigation as Fetch Metadata
 * reports it. The system browser the app opens (an Android Custom Tab) reports
 * such a navigation as `cross-site`, with no `Origin` or `Referer`.
 */
function isDocumentNavigation(request: NextRequest): boolean {
  return (
    request.headers.get('sec-fetch-mode') === 'navigate' &&
    request.headers.get('sec-fetch-dest') === 'document'
  );
}

/**
 * Whether the request is the user's own tap on a page of this origin: the only
 * request that may mint. A direct navigation, a fetch, a frame, a prefetch or a
 * navigation from another site does not qualify.
 */
function isUserNavigationFromThisOrigin(request: NextRequest): boolean {
  return (
    request.headers.get('sec-fetch-site') === 'same-origin' &&
    isDocumentNavigation(request) &&
    request.headers.get('sec-fetch-user') === '?1' &&
    isSameOriginNavigation(request)
  );
}

/** The validated target, or null when a field is missing, invalid or repeated. */
function parseTarget(params: URLSearchParams) {
  const keys = [...params.keys()];
  if (new Set(keys).size !== keys.length) return null;
  const target = appShellTargetSchema.safeParse(Object.fromEntries(params));
  return target.success ? target.data : null;
}

/**
 * The native app opens this URL in the system browser. The browser's own UTS
 * session mints the hand-off, so the URL carries no credential. Only the user's
 * tap on a page of this origin mints. Any other navigation never mints: a
 * signed-out browser goes to sign in and a browser with a UTS session goes to
 * the Continue page, whose button is that tap; both come back here. Any other
 * refusal lands on the terminal shell page.
 */
export async function GET(request: NextRequest) {
  let destination = APP_SHELL_EXPIRED_PATH;
  let retryAfterSeconds: number | null = null;
  const target = parseTarget(request.nextUrl.searchParams);
  if (
    target &&
    !request.headers.has('authorization') &&
    (isSameOriginNavigation(request) || isDocumentNavigation(request))
  ) {
    const resolved = isUserNavigationFromThisOrigin(request)
      ? await readScopedUtsBrowserSessionOrState(request.headers)
      : {
          kind: 'state' as const,
          state: await getBrowserSessionState({ requestHeaders: request.headers }),
        };
    if (resolved.kind === 'session' && resolved.session.status === 'active') {
      const browser = resolved.session;
      try {
        const organizationId = organizationIdOfTarget(target);
        if (organizationId) {
          const [membership, sso] = await Promise.allSettled([
            ensureMemberOrganizationAccess(browser.user, organizationId),
            assertOrganizationSso(
              browserSsoContextFromProvenance(browser),
              organizationId.toLowerCase()
            ),
          ]);
          if (membership.status === 'rejected') throw membership.reason;
          if (sso.status === 'rejected') throw sso.reason;
        }
        const token = await createAppShellHandoff({
          userId: browser.user.id,
          targetPath: buildAppShellTargetPath(target),
          utsSessionId: browser.sessionId,
        });
        destination = `${APP_SHELL_HANDOFF_PATH}?${new URLSearchParams({ token })}`;
      } catch (error) {
        const code = error instanceof TRPCError ? error.code : null;
        if (code !== 'UNAUTHORIZED' && code !== 'FORBIDDEN' && code !== 'NOT_FOUND') throw error;
      }
    } else if (resolved.kind === 'state') {
      const { state } = resolved;
      const query = `?${new URLSearchParams(Object.entries(target).filter((entry): entry is [string, string] => entry[1] !== undefined))}`;
      if (state.status === 'signed_out') {
        // The full-web sign-in page drops `/app-shell` callbacks, so the
        // browser signs in on the shell's own page and returns here.
        const callbackPath = `${request.nextUrl.pathname}${query}`;
        destination = buildAppShellSignInPath({ callbackPath });
      } else if (state.status === 'signed_in' && state.family === 'uts') {
        destination = `${APP_SHELL_CONTINUE_PATH}${query}`;
      } else if (state.status === 'unavailable') {
        // The service could not say whether the browser holds a session, so
        // nothing mints and nothing ends: offer the same entry again instead
        // of the terminal page. A signed-in or legacy answer above stays
        // distinct; this is only the unknown one.
        destination = `${APP_SHELL_UNAVAILABLE_PATH}${query}`;
        retryAfterSeconds = state.retryAfterSeconds;
      }
    }
  }

  const response = appShellRedirect(destination);
  response.headers.set('Cache-Control', 'no-store, max-age=0');
  response.headers.set('Referrer-Policy', 'no-referrer');
  if (retryAfterSeconds !== null) {
    response.headers.set('Retry-After', String(retryAfterSeconds));
  }
  return response;
}
