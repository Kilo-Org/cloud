import 'server-only';
import { TRPCError } from '@trpc/server';
import { baseProcedure, createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';
import {
  assertOrganizationSso,
  assertSignedOrganizationTarget,
  ensureMemberOrganizationAccess,
} from '@kilocode/web-shared/routers/organizations/utils';
import { createAppShellHandoff } from '@/lib/app-shell/handoff-token';
import {
  APP_SHELL_HANDOFF_PATH,
  appShellTargetSchema,
  buildAppShellTargetPath,
  organizationIdOfTarget,
} from '@/lib/app-shell/shell-paths';

/**
 * The bridge the native app uses to open a page it cannot render itself. The
 * mint is authenticated, so the token names the caller; the mutation decides
 * the shell path, so the browser cannot be pointed anywhere else. The token is
 * bound to the account's current web-session pepper, so a session revocation
 * between this mint and the consume leaves it unusable.
 *
 * With UTS issuance, the browser start route replaces this legacy mint.
 */
export const appShellRouter = createTRPCRouter({
  mintHandoff: baseProcedure.input(appShellTargetSchema).mutation(async ({ ctx, input }) => {
    // The app-shell cookie carries no tenant binding, so every later shell page
    // authorizes by user membership alone. A tenant-bound credential must not
    // start a session whose pages cannot keep its organization scope.
    if (ctx.signedOrganizationId !== undefined || ctx.utsSignedOrganizationId !== undefined) {
      throw new TRPCError({
        code: 'FORBIDDEN',
        message: 'Organization-scoped credentials cannot start an app-shell session',
      });
    }
    // Installed app builds still call this mint. The browser start route
    // (`/app-shell/handoff/start`) is the UTS-session path; this procedure keeps the legacy
    // pepper-bound hand-off until those builds drain.
    const organizationId = organizationIdOfTarget(input);
    if (organizationId) {
      // The credential's signed organization and its live SSO policy decide
      // before the hand-off is minted for that target.
      assertSignedOrganizationTarget(ctx, organizationId);
      await ensureMemberOrganizationAccess(ctx.user, organizationId);
      await assertOrganizationSso(ctx, organizationId);
    }
    const token = await createAppShellHandoff({
      userId: ctx.user.id,
      targetPath: buildAppShellTargetPath(input),
      utsSessionId: null,
    });

    return {
      path: `${APP_SHELL_HANDOFF_PATH}?${new URLSearchParams({ token }).toString()}`,
    };
  }),
});
