import 'server-only';
import { TRPCError } from '@trpc/server';
import { baseProcedure, createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';
import { issueKiloChatEventServiceToken } from '@/lib/kilo-chat/token';

export const kiloChatRouter = createTRPCRouter({
  // The installed mobile clients take this procedure for their Event ticket. It now mints the
  // same UTS `event-service:events.subscribe` token as the REST route from the caller's live
  // browser session; a caller without one is refused, never served a legacy token.
  getToken: baseProcedure.query(async ({ ctx }) => {
    const issuance = await issueKiloChatEventServiceToken({
      user: ctx.user,
      browserSessionFamily: ctx.browserSessionFamily,
      scopedUtsBrowserSession: ctx.scopedUtsBrowserSession,
      webSessionId: ctx.webSessionId,
      webSessionPepper: ctx.webSessionPepper,
      cookieHeader: ctx.headersList?.get('cookie') ?? null,
    });
    if (issuance.kind === 'refused') {
      throw new TRPCError({
        code: issuance.status === 403 ? 'FORBIDDEN' : 'UNAUTHORIZED',
        message: issuance.error,
      });
    }
    return issuance.response;
  }),
});
