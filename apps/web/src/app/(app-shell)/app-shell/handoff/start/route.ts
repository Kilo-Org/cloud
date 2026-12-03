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
  APP_SHELL_EXPIRED_PATH,
  APP_SHELL_HANDOFF_PATH,
  appShellTargetSchema,
  buildAppShellTargetPath,
  organizationIdOfTarget,
} from '@/lib/app-shell/shell-paths';
import { isSameOriginNavigation } from '@/lib/auth/same-origin';

/**
 * The native app opens this URL in the system browser. The browser's own UTS
 * session mints the hand-off, so the URL carries no credential. A signed-out
 * browser signs in first and comes back here; any other refusal lands on the
 * terminal shell page.
 */
export async function GET(request: NextRequest) {
  let destination = APP_SHELL_EXPIRED_PATH;
  if (!request.headers.has('authorization') && isSameOriginNavigation(request)) {
    const target = appShellTargetSchema.safeParse(Object.fromEntries(request.nextUrl.searchParams));
    if (target.success) {
      const browser = await readScopedUtsBrowserSession(request.headers.get('cookie'));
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
        if (state.status === 'signed_out' || state.status === 'ended') {
          const callbackPath = `${request.nextUrl.pathname}${request.nextUrl.search}`;
          destination = `/users/sign_in?${new URLSearchParams({ callbackPath })}`;
        }
      }
    }
  }

  const response = appShellRedirect(destination);
  response.headers.set('Cache-Control', 'no-store, max-age=0');
  response.headers.set('Referrer-Policy', 'no-referrer');
  return response;
}
