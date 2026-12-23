import 'server-only';
import { createKiloChatTokenResponse } from '@/lib/kilo-chat/token';
import { baseProcedure, createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';
import { assertSignedOrganizationScope } from '@kilocode/web-shared/routers/organizations/utils';

export const kiloChatRouter = createTRPCRouter({
  // The installed mobile clients take this procedure for their Event ticket. It stays the legacy
  // mint and admits no UTS bearer: a UTS token carries a Chat scope but the legacy mint issues an
  // audience-less, grant-unbound JWT, so a narrowly scoped UTS credential must not reach it.
  getToken: baseProcedure.query(({ ctx }) => {
    assertSignedOrganizationScope(ctx, undefined);
    return createKiloChatTokenResponse(ctx.user, ctx.deviceSessionId);
  }),
});
