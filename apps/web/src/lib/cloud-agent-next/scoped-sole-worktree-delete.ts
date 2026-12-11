import 'server-only';
import { createTRPCUntypedClient, httpLink } from '@trpc/client';
import { TRPCError } from '@trpc/server';
import { resourceOriginOf } from '@kilocode/uts-contracts';
import { CLOUD_AGENT_NEXT_AUDIENCE } from '@kilocode/worker-utils/internal-service-token-audiences';
import type { TRPCContext } from '@kilocode/web-shared/lib/trpc/init';
import {
  decodeBrowserSessionCookie,
  existingBrowserSessionSetup,
  mintFromRequestSession,
} from '@kilocode/web-shared/lib/uts-bff/browser-session';
import { isBrowserSessionBindingCurrent } from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
import {
  browserReservationIsLive,
  readBrowserAuthority,
} from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';
import { NEXTAUTH_URL } from '@kilocode/web-shared/lib/config.server';
import { deleteWorktreeOutputSchema } from './cloud-agent-client';

const scope = 'cloud-agent-next:worktrees.delete-sole-session';
const SECURE_BROWSER = NEXTAUTH_URL.startsWith('https://');

type BrowserContext = Pick<
  TRPCContext,
  'user' | 'headersList' | 'webSessionId' | 'webSessionPepper' | 'utsBrowserSession'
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
  const setup = existingBrowserSessionSetup();
  const origin = setup && resourceOriginOf(setup.environment, CLOUD_AGENT_NEXT_AUDIENCE);
  if (setup === null || origin === null) throw new TRPCError(unavailable);

  const session = ctx.utsBrowserSession;
  if (session === undefined) throw new TRPCError(stale);
  // The auth boundary resolved this session, but a sign-out or a reissued binding that landed
  // since then must still block a destructive mint: the primary authority has to name this very
  // generation, handle and binding now.
  const authority = await readBrowserAuthority(headersList.get('cookie'), SECURE_BROWSER);
  if (authority.kind === 'unavailable') throw new TRPCError(unavailable);
  if (
    authority.kind !== 'current' ||
    authority.authority.family !== 'uts' ||
    authority.authority.user_id !== ctx.user.id ||
    authority.authority.generation !== session.generation ||
    browserReservationIsLive(authority.authority)
  ) {
    throw new TRPCError(stale);
  }
  const credential = decodeBrowserSessionCookie(authority.credential);
  if (
    !credential ||
    credential.handle !== session.handle ||
    !isBrowserSessionBindingCurrent(credential.binding, webSessionPepper)
  ) {
    throw new TRPCError(stale);
  }

  const minted = await mintFromRequestSession({
    session,
    userId: ctx.user.id,
    webSessionId,
    target: { scope },
    setup,
  });
  if (minted.kind === 'invalid_session') throw new TRPCError(stale);
  if (minted.kind !== 'issued') throw new TRPCError(unavailable);

  const client = createTRPCUntypedClient({
    links: [
      httpLink({
        url: `${origin}/trpc`,
        headers: { authorization: `Bearer ${minted.token}` },
        fetch: (url, init) => fetch(url, { ...init, redirect: 'error', cache: 'no-store' }),
      }),
    ],
  });
  return deleteWorktreeOutputSchema.parse(await client.mutation('deleteWorktree', input));
}
