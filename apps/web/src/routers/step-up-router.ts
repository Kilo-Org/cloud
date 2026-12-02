import 'server-only';
import { evaluateStepUp } from '@kilocode/web-shared/lib/admin/step-up-store';
import {
  isStaffStepUpEnabled,
  staffProofSessionId,
} from '@kilocode/web-shared/lib/admin/admin-guard';
import { reportStepUpFailure } from '@kilocode/web-shared/lib/admin/step-up-observation';
import { adminProcedure, createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';

export const stepUpRouter = createTRPCRouter({
  /**
   * Status for the verification dialog. The one admin procedure that needs no
   * proof, so it can report enrollment and freshness while the session is not
   * verified. `adminProcedure` still admits only a current admin on an allowed
   * network with a current browser session.
   */
  getStatus: adminProcedure.query(async ({ ctx }) => {
    const webSessionId = staffProofSessionId(ctx);
    if (!isStaffStepUpEnabled(ctx.credential)) {
      return {
        enrolled: false,
        passkeyCount: 0,
        sessionBound: Boolean(webSessionId),
        fresh: false,
        status: { status: 'absent' as const },
        unavailable: false,
      };
    }

    try {
      const evaluation = await evaluateStepUp({
        userId: ctx.user.id,
        webSessionId,
        actionClass: 'platform_read',
      });
      return {
        enrolled: evaluation.passkeyCount > 0,
        passkeyCount: evaluation.passkeyCount,
        sessionBound: Boolean(webSessionId),
        fresh: evaluation.state.status === 'fresh',
        status: evaluation.state,
        unavailable: false,
      };
    } catch (error) {
      reportStepUpFailure('admin_step_up_status', error);
      return {
        enrolled: false,
        passkeyCount: 0,
        sessionBound: Boolean(webSessionId),
        fresh: false,
        status: { status: 'absent' as const },
        unavailable: true,
      };
    }
  }),
});
