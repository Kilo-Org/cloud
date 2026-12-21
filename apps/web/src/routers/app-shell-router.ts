import 'server-only';
import { TRPCError } from '@trpc/server';
import { baseProcedure, createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';
import {
  assertOrganizationSso,
  assertSignedOrganizationTarget,
  ensureMemberOrganizationAccess,
} from '@kilocode/web-shared/routers/organizations/utils';
import {
  APP_SHELL_HANDOFF_START_PATH,
  appShellTargetSchema,
  organizationIdOfTarget,
} from '@/lib/app-shell/shell-paths';

/**
 * The bridge the native app uses to open a page it cannot render itself. The
 * mutation is authenticated and decides the shell target, so the browser cannot
 * be pointed anywhere else; it returns the UTS-bound browser start URL rather
 * than minting an unbound hand-off token.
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
    // Installed app builds still call this mutation. It routes them through the
    // browser start flow, which binds the hand-off to the browser's own UTS
    // session; no unbound hand-off token is minted here.
    const organizationId = organizationIdOfTarget(input);
    if (organizationId) {
      // The credential's signed organization and its live SSO policy decide
      // before the browser start flow is offered for that target.
      assertSignedOrganizationTarget(ctx, organizationId);
      await ensureMemberOrganizationAccess(ctx.user, organizationId);
      await assertOrganizationSso(ctx, organizationId);
    }
    const query = new URLSearchParams();
    for (const [key, value] of Object.entries(input)) {
      if (value !== undefined) query.set(key, value);
    }

    return {
      path: `${APP_SHELL_HANDOFF_START_PATH}?${query.toString()}`,
    };
  }),
});
