import 'server-only';
import { resourceOriginOf } from '@kilocode/uts-contracts';
import { CLOUD_AGENT_NEXT_AUDIENCE } from '@kilocode/worker-utils/internal-service-token-audiences';
import type { WORKTREE_CHAT_SCOPE } from '@kilocode/worker-utils/worktree-runtime-grant';
import type { WORKSPACE_PARENT_SCOPE } from '@kilocode/worker-utils/workspace-sidebar-grant';
import type { TRPCContext } from '@kilocode/web-shared/lib/trpc/init';
import {
  existingBrowserSessionSetup,
  mintFromRequestSession,
} from '@kilocode/web-shared/lib/uts-bff/browser-session';
import { TRPCError } from '@trpc/server';

export async function mintWorkspaceBrowserAdmission(
  ctx: Pick<TRPCContext, 'user' | 'headersList' | 'webSessionId' | 'utsBrowserSession'>,
  scope: typeof WORKTREE_CHAT_SCOPE | typeof WORKSPACE_PARENT_SCOPE,
  org?: string
): Promise<{ origin: string; token: string }> {
  const stale = { code: 'UNAUTHORIZED', message: 'Browser session is no longer current' } as const;
  const unavailable = {
    code: 'SERVICE_UNAVAILABLE',
    message: 'Workspace authority is temporarily unavailable',
  } as const;
  const { user, webSessionId, utsBrowserSession } = ctx;
  if (!webSessionId || !utsBrowserSession || ctx.headersList?.has('authorization')) {
    throw new TRPCError(stale);
  }
  const setup = existingBrowserSessionSetup();
  const origin = setup && resourceOriginOf(setup.environment, CLOUD_AGENT_NEXT_AUDIENCE);
  if (!setup || !origin) throw new TRPCError(unavailable);
  const minted = await mintFromRequestSession({
    session: utsBrowserSession,
    userId: user.id,
    webSessionId,
    target: { scope, org },
    setup,
  });
  if (minted.kind === 'invalid_session') throw new TRPCError(stale);
  if (minted.kind !== 'issued' || minted.claims.workflow_grant !== undefined) {
    throw new TRPCError(unavailable);
  }
  return { origin, token: minted.token };
}
