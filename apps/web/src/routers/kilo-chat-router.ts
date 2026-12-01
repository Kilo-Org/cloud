import 'server-only';
import { TRPCError } from '@trpc/server';
import { issueKiloChatToken } from '@/lib/kilo-chat/token';
import { baseProcedure, createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';

export const kiloChatRouter = createTRPCRouter({
  getToken: baseProcedure.query(async ({ ctx }) => {
    const issuance = await issueKiloChatToken({
      user: ctx.user,
      browserSessionFamily: ctx.browserSessionFamily,
      webSessionId: ctx.webSessionId,
      webSessionPepper: ctx.webSessionPepper,
      cookieHeader: ctx.headersList?.get('cookie') ?? null,
    });
    if (issuance.kind === 'refused') {
      throw new TRPCError({
        code:
          issuance.status === 401
            ? 'UNAUTHORIZED'
            : issuance.status === 403
              ? 'FORBIDDEN'
              : 'SERVICE_UNAVAILABLE',
        message: issuance.error,
      });
    }
    return issuance.response;
  }),
});
