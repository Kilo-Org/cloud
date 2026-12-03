import type { NextRequest } from 'next/server';
import { TRPCError } from '@trpc/server';
import {
  getBrowserSessionState,
  readScopedUtsBrowserSession,
} from '@kilocode/web-shared/lib/user/server';
import { ensureMemberOrganizationAccess } from '@kilocode/web-shared/routers/organizations/utils';
import { createAppShellHandoff } from '@/lib/app-shell/handoff-token';
import { appShellRedirect } from '@/lib/app-shell/redirect';
import {
  APP_SHELL_CONTINUE_PATH,
  APP_SHELL_EXPIRED_PATH,
  APP_SHELL_HANDOFF_PATH,
  appShellTargetSchema,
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
 * The native app opens this URL in the system browser. The browser's own UTS
 * session mints the hand-off, so the URL carries no credential. Only a
 * same-origin or direct navigation mints. A navigation from outside this
 * origin, such as the app's own Custom Tab open, never mints: a signed-out
 * browser goes to sign in and a browser with a UTS session goes to a page whose
 * button starts the same-origin navigation; both come back here. Any other
 * refusal lands on the terminal shell page.
 */
export async function GET(request: NextRequest) {
  let destination = APP_SHELL_EXPIRED_PATH;
  const target = appShellTargetSchema.safeParse(Object.fromEntries(request.nextUrl.searchParams));
  const sameOrigin = isSameOriginNavigation(request);
  if (
    target.success &&
    !request.headers.has('authorization') &&
    (sameOrigin || isDocumentNavigation(request))
  ) {
    const browser = sameOrigin
      ? await readScopedUtsBrowserSession(request.headers.get('cookie'))
      : null;
    if (browser?.status === 'active') {
      try {
        const organizationId = organizationIdOfTarget(target.data);
        if (organizationId) await ensureMemberOrganizationAccess(browser.user, organizationId);
        const token = await createAppShellHandoff({
          userId: browser.user.id,
          targetPath: buildAppShellTargetPath(target.data),
          utsSessionId: browser.sessionId,
        });
        destination = `${APP_SHELL_HANDOFF_PATH}?${new URLSearchParams({ token })}`;
      } catch (error) {
        const code = error instanceof TRPCError ? error.code : null;
        if (code !== 'UNAUTHORIZED' && code !== 'NOT_FOUND') throw error;
      }
    } else if (browser === null) {
      const state = await getBrowserSessionState();
      const query = request.nextUrl.search;
      if (state.status === 'signed_out' || state.status === 'ended') {
        const callbackPath = `${request.nextUrl.pathname}${query}`;
        destination = `/users/sign_in?${new URLSearchParams({ callbackPath })}`;
      } else if (!sameOrigin && state.status === 'signed_in' && state.family === 'uts') {
        destination = `${APP_SHELL_CONTINUE_PATH}${query}`;
      }
    }
  }

  const response = appShellRedirect(destination);
  response.headers.set('Cache-Control', 'no-store, max-age=0');
  response.headers.set('Referrer-Policy', 'no-referrer');
  return response;
}
