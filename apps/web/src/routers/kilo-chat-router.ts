import 'server-only';
import { createKiloChatTokenResponse } from '@/lib/kilo-chat/token';
import { baseProcedure, createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';

export const kiloChatRouter = createTRPCRouter({
  // The installed mobile clients take this procedure for their Event ticket. It stays the
  // legacy mint at every flag value; only the Web REST route moves to UTS.
  getToken: baseProcedure.query(({ ctx }) =>
    createKiloChatTokenResponse(ctx.user, ctx.deviceSessionId)
  ),
});
