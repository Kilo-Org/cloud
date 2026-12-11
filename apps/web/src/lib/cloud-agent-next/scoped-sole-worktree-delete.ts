import 'server-only';
import { createTRPCUntypedClient, httpLink } from '@trpc/client';
import { TRPCError } from '@trpc/server';
import { resourceOriginOf } from '@kilocode/uts-contracts';
import { CLOUD_AGENT_NEXT_AUDIENCE } from '@kilocode/worker-utils/internal-service-token-audiences';
import type { TRPCContext } from '@kilocode/web-shared/lib/trpc/init';
import {
  existingBrowserSessionSetup,
  mintFromRequestSession,
} from '@kilocode/web-shared/lib/uts-bff/browser-session';
import { deleteWorktreeOutputSchema } from './cloud-agent-client';

const scope = 'cloud-agent-next:worktrees.delete-sole-session';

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

  const minted = await mintFromRequestSession({
    session: ctx.utsBrowserSession,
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
