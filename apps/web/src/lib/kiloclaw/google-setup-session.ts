import 'server-only';

import { TRPCError } from '@trpc/server';
import type { User } from '@kilocode/db/schema';
import { isBrowserSessionCredential } from '@kilocode/web-shared/lib/admin/privileged-access';
import type { TRPCContext } from '@kilocode/web-shared/lib/trpc/init';
import { getUserFromSessionForCredentialIssuance } from '@kilocode/web-shared/lib/user/server';

export async function requireFreshGoogleSetupBrowserPrincipal(ctx: TRPCContext): Promise<User> {
  if (
    ctx.authViaToken ||
    (ctx.credential !== undefined && !isBrowserSessionCredential(ctx.credential))
  ) {
    throw new TRPCError({
      code: 'FORBIDDEN',
      message: 'Google setup requires an authenticated browser session',
    });
  }

  const session = await getUserFromSessionForCredentialIssuance();
  if (session.sessionCheckUnavailable) {
    throw new TRPCError({
      code: 'SERVICE_UNAVAILABLE',
      message: 'Session verification is temporarily unavailable. Retry in a moment.',
    });
  }
  if (!session.user || session.user.id !== ctx.user.id) {
    throw new TRPCError({
      code: 'UNAUTHORIZED',
      message: 'Google setup requires an active browser session. Sign in again and retry.',
    });
  }

  return session.user;
}
