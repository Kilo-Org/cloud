import 'server-only';
import { KILO_API_UTS_SCOPES } from '@kilocode/uts-contracts';
import { createKiloChatTokenResponse } from '@/lib/kilo-chat/token';
import { baseProcedure, createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';

export const kiloChatRouter = createTRPCRouter({
  // The installed mobile clients take this procedure for their Event ticket. It stays the
  // legacy mint at every flag value; only the Web REST route moves to UTS.
  getToken: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.kiloChatUse })
    .query(({ ctx }) => createKiloChatTokenResponse(ctx.user)),
});
