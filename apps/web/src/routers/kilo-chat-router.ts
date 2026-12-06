import 'server-only';
import { createKiloChatTokenResponse } from '@/lib/kilo-chat/token';
import { baseProcedure, createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';

export const kiloChatRouter = createTRPCRouter({
  // The installed mobile clients take this procedure for their Chat credential. It stays the
  // legacy HS256 mint until those builds move to the UTS browser-session path.
  getToken: baseProcedure.query(({ ctx }) => createKiloChatTokenResponse(ctx.user)),
});
