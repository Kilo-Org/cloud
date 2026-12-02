import 'server-only';
import { createTRPCUntypedClient, httpLink } from '@trpc/client';
import { TRPCError } from '@trpc/server';
import { decodeJwt } from 'jose';
import {
  KILO_WEB_CLIENT_ID,
  resourceOriginOf,
  UtsAccessTokenClaimsSchema,
} from '@kilocode/uts-contracts';
import { CLOUD_AGENT_NEXT_AUDIENCE } from '@kilocode/worker-utils/internal-service-token-audiences';
import { NEXTAUTH_URL } from '@kilocode/web-shared/lib/config.server';
import type { TRPCContext } from '@kilocode/web-shared/lib/trpc/init';
import {
  browserSessionSetup,
  decodeBrowserSessionCookie,
} from '@kilocode/web-shared/lib/uts-bff/browser-session';
import { isBrowserSessionBindingCurrent } from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
import { readBrowserAuthority } from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';
import { deleteWorktreeOutputSchema } from './cloud-agent-client';

const scope = 'cloud-agent-next:worktrees.delete-sole-session';

type BrowserContext = Pick<
  TRPCContext,
  'user' | 'headersList' | 'webSessionId' | 'webSessionPepper'
>;

export async function deleteScopedSoleWorktree(
  ctx: BrowserContext,
  input: { worktreeId: string; onlyIfSoleSessionId: string }
) {
  const { headersList, webSessionId, webSessionPepper } = ctx;
  const stale = { code: 'UNAUTHORIZED', message: 'Browser session is no longer current' } as const;
  const unavailable = {
    code: 'SERVICE_UNAVAILABLE',
    message: 'Cloud Agent worktree deletion is unavailable',
  } as const;
  if (
    !headersList ||
    headersList.has('authorization') ||
    !webSessionId ||
    webSessionPepper === undefined
  ) {
    throw new TRPCError(stale);
  }
  const setup = browserSessionSetup(undefined, undefined, 'existing');
  const origin = setup && resourceOriginOf(setup.environment, CLOUD_AGENT_NEXT_AUDIENCE);
  if (setup === null || origin === null) throw new TRPCError(unavailable);

  const authority = await readBrowserAuthority(
    headersList.get('cookie'),
    NEXTAUTH_URL.startsWith('https://')
  );
  if (authority.kind === 'unavailable') throw new TRPCError(unavailable);
  if (
    authority.kind !== 'current' ||
    authority.authority.family !== 'uts' ||
    authority.authority.user_id !== ctx.user.id
  ) {
    throw new TRPCError(stale);
  }
  const credential = decodeBrowserSessionCookie(authority.credential);
  if (!credential || !isBrowserSessionBindingCurrent(credential.binding, webSessionPepper)) {
    throw new TRPCError(stale);
  }

  const minted = await setup.client.mintAccountToken(credential.handle, { scope });
  if (minted.kind === 'invalid_session') throw new TRPCError(stale);
  if (minted.kind !== 'ok') throw new TRPCError(unavailable);
  let claims;
  try {
    claims = UtsAccessTokenClaimsSchema.safeParse(decodeJwt(minted.value)).data;
  } catch {
    throw new TRPCError(unavailable);
  }
  if (
    claims?.iss !== setup.issuer ||
    claims.env !== setup.environment ||
    claims.client_id !== KILO_WEB_CLIENT_ID ||
    claims.aud !== CLOUD_AGENT_NEXT_AUDIENCE ||
    claims.scope !== scope ||
    claims.sid !== webSessionId ||
    claims.sub !== ctx.user.id ||
    claims.org !== undefined ||
    claims.act !== undefined ||
    claims.req !== undefined ||
    claims.bot_user !== undefined
  ) {
    throw new TRPCError(unavailable);
  }

  const client = createTRPCUntypedClient({
    links: [
      httpLink({
        url: `${origin}/trpc`,
        headers: { authorization: `Bearer ${minted.value}` },
        fetch: (url, init) => fetch(url, { ...init, redirect: 'error', cache: 'no-store' }),
      }),
    ],
  });
  return deleteWorktreeOutputSchema.parse(await client.mutation('deleteWorktree', input));
}
