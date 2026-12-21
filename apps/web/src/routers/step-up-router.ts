import 'server-only';
import { UTS_ENDPOINTS } from '@kilocode/uts-contracts';
import { freshUtsSessionStepUpState } from '@kilocode/web-shared/lib/admin/step-up-guard';
import { evaluateStepUp } from '@kilocode/web-shared/lib/admin/step-up-store';
import { isAdminStepUpEnabled } from '@kilocode/web-shared/lib/config.server';
import { reportStepUpFailure } from '@kilocode/web-shared/lib/admin/step-up-observation';

import { adminProcedure, createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';
import { refreshUtsPasskeyVerifiedAt } from '@kilocode/web-shared/lib/user/server';
import { utsBrowserSessionServingEnvironment } from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
function utsStepUpTarget(ctx: {
  browserSessionFamily?: 'uts';
  webSessionId?: string | null;
}): { issuer: string; sessionId: string } | null {
  if (ctx.browserSessionFamily !== 'uts' || !ctx.webSessionId) return null;
  const env = utsBrowserSessionServingEnvironment();
  const issuer = (env ? UTS_ENDPOINTS[env] : UTS_ENDPOINTS.production).issuer;
  return { issuer, sessionId: ctx.webSessionId };
}

export const stepUpRouter = createTRPCRouter({
  /**
   * Status for the verification dialog. The one admin procedure that needs no
   * proof, so it can report enrollment and freshness while the session is not
   * verified. `adminProcedure` still admits only a current admin on an allowed
   * network with a current browser session.
   */
  getStatus: adminProcedure.query(async ({ ctx }) => {
    const utsStepUp = utsStepUpTarget(ctx);
    if (!isAdminStepUpEnabled()) {
      return {
        enrolled: false,
        passkeyCount: 0,
        sessionBound: Boolean(ctx.webSessionId),
        fresh: false,
        status: { status: 'absent' as const },
        unavailable: false,
        utsStepUp,
      };
    }

    let utsFresh =
      ctx.browserSessionFamily === 'uts' && ctx.webSessionId
        ? freshUtsSessionStepUpState(ctx.utsPasskeyVerifiedAt, 'platform_read')
        : null;

    try {
      const evaluation = await evaluateStepUp({
        userId: ctx.user.id,
        webSessionId: ctx.webSessionId,
        actionClass: 'platform_read',
      });
      if (
        utsFresh === null &&
        evaluation.state.status !== 'fresh' &&
        ctx.browserSessionFamily === 'uts' &&
        ctx.webSessionId &&
        ctx.headersList
      ) {
        const refreshed = await refreshUtsPasskeyVerifiedAt(
          ctx.headersList,
          ctx.user.id,
          ctx.webSessionId
        );
        utsFresh = freshUtsSessionStepUpState(refreshed, 'platform_read');
      }
      const status = utsFresh ?? evaluation.state;
      const passkeyCount =
        utsFresh !== null ? Math.max(1, evaluation.passkeyCount) : evaluation.passkeyCount;
      return {
        enrolled: passkeyCount > 0,
        passkeyCount,
        sessionBound: Boolean(ctx.webSessionId),
        fresh: status.status === 'fresh',
        status,
        unavailable: false,
        utsStepUp,
      };
    } catch (error) {
      if (utsFresh !== null) {
        return {
          enrolled: true,
          passkeyCount: 1,
          sessionBound: Boolean(ctx.webSessionId),
          fresh: true,
          status: utsFresh,
          unavailable: false,
          utsStepUp,
        };
      }
      reportStepUpFailure('admin_step_up_status', error);
      return {
        enrolled: false,
        passkeyCount: 0,
        sessionBound: Boolean(ctx.webSessionId),
        fresh: false,
        status: { status: 'absent' as const },
        unavailable: true,
        utsStepUp,
      };
    }
  }),
});
