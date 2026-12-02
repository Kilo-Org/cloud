import type { NextRequest } from 'next/server';
import { TRPCError } from '@trpc/server';
import { readScopedUtsBrowserSession } from '@kilocode/web-shared/lib/user/server';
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

export async function GET(request: NextRequest) {
  let destination = APP_SHELL_EXPIRED_PATH;
  if (
    process.env.APP_SHELL_HANDOFF_ISSUER === 'uts' &&
    !request.headers.has('authorization') &&
    isSameOriginNavigation(request)
  ) {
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
      }
    }
  }

  const response = appShellRedirect(destination);
  response.headers.set('Cache-Control', 'no-store, max-age=0');
  response.headers.set('Referrer-Policy', 'no-referrer');
  return response;
}
