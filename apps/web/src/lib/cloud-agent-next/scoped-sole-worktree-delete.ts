import 'server-only';
import { TRPCError } from '@trpc/server';
import type { TRPCContext } from '@kilocode/web-shared/lib/trpc/init';
import { deleteWorktreeOutputSchema } from './cloud-agent-client';
import {
  assertCurrentBrowserAuthority,
  createScopedBrowserTrpcClient,
  mintScopedBrowserToken,
  resolveScopedBrowserSession,
} from './scoped-browser-session';

const scope = 'cloud-agent-next:worktrees.delete-sole-session';

type BrowserContext = Pick<
  TRPCContext,
  'user' | 'headersList' | 'webSessionId' | 'webSessionPepper' | 'utsBrowserSession'
>;

const errors = {
  stale: () =>
    new TRPCError({ code: 'UNAUTHORIZED', message: 'Browser session is no longer current' }),
  unavailable: () =>
    new TRPCError({
      code: 'SERVICE_UNAVAILABLE',
      message: 'Cloud Agent worktree deletion is unavailable',
    }),
};

export async function deleteScopedSoleWorktree(
  ctx: BrowserContext,
  input: { worktreeId: string; onlyIfSoleSessionId: string }
) {
  const resolved = resolveScopedBrowserSession(ctx, errors);
  // The auth boundary resolved this session, but a sign-out or a reissued binding that landed
  // since then must still block a destructive mint: the primary authority has to name this very
  // generation, handle and binding now.
  await assertCurrentBrowserAuthority(resolved, errors);
  const minted = await mintScopedBrowserToken(resolved, { scope }, errors);

  const client = createScopedBrowserTrpcClient(resolved.origin, minted.token);
  return deleteWorktreeOutputSchema.parse(await client.mutation('deleteWorktree', input));
}
