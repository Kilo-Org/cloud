import 'server-only';
import {
  KILO_WEB_CLIENT_ID,
  UtsAccessTokenClaimsSchema,
  resourceOriginOf,
} from '@kilocode/uts-contracts';
import { CLOUD_AGENT_NEXT_AUDIENCE } from '@kilocode/worker-utils/internal-service-token-audiences';
import type { WORKTREE_CHAT_SCOPE } from '@kilocode/worker-utils/worktree-runtime-grant';
import type { WORKSPACE_PARENT_SCOPE } from '@kilocode/worker-utils/workspace-sidebar-grant';
import { NEXTAUTH_URL } from '@kilocode/web-shared/lib/config.server';
import type { TRPCContext } from '@kilocode/web-shared/lib/trpc/init';
import {
  browserSessionSetup,
  decodeBrowserSessionCookie,
} from '@kilocode/web-shared/lib/uts-bff/browser-session';
import { isBrowserSessionBindingCurrent } from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
import { readBrowserAuthority } from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';
import { TRPCError } from '@trpc/server';
import { decodeJwt } from 'jose';

export async function mintWorkspaceBrowserAdmission(
  ctx: Pick<TRPCContext, 'user' | 'headersList' | 'webSessionId' | 'webSessionPepper'>,
  scope: typeof WORKTREE_CHAT_SCOPE | typeof WORKSPACE_PARENT_SCOPE,
  org?: string
): Promise<{ origin: string; token: string }> {
  const stale = { code: 'UNAUTHORIZED', message: 'Browser session is no longer current' } as const;
  const unavailable = {
    code: 'SERVICE_UNAVAILABLE',
    message: 'Workspace authority is temporarily unavailable',
  } as const;
  const { headersList, user, webSessionId, webSessionPepper } = ctx;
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
  if (!setup || !origin) throw new TRPCError(unavailable);
  const authority = await readBrowserAuthority(
    headersList.get('cookie'),
    NEXTAUTH_URL.startsWith('https://')
  );
  if (authority.kind === 'unavailable') throw new TRPCError(unavailable);
  if (
    authority.kind !== 'current' ||
    authority.authority.family !== 'uts' ||
    authority.authority.user_id !== user.id
  ) {
    throw new TRPCError(stale);
  }
  const cookie = decodeBrowserSessionCookie(authority.credential);
  if (!cookie || !isBrowserSessionBindingCurrent(cookie.binding, webSessionPepper))
    throw new TRPCError(stale);
  const minted = await setup.client.mintAccountToken(cookie.handle, {
    scope,
    ...(org === undefined ? {} : { org }),
  });
  if (minted.kind === 'invalid_session') throw new TRPCError(stale);
  if (minted.kind !== 'ok') throw new TRPCError(unavailable);
  let parsed;
  try {
    parsed = UtsAccessTokenClaimsSchema.safeParse(decodeJwt(minted.value));
  } catch {
    throw new TRPCError(unavailable);
  }
  if (!parsed.success) throw new TRPCError(unavailable);
  const claims = parsed.data;
  if (
    claims.iss !== setup.issuer ||
    claims.env !== setup.environment ||
    claims.aud !== CLOUD_AGENT_NEXT_AUDIENCE ||
    claims.client_id !== KILO_WEB_CLIENT_ID ||
    claims.sid !== webSessionId ||
    claims.sub !== user.id ||
    claims.scope !== scope ||
    claims.org !== org ||
    claims.act !== undefined ||
    claims.req !== undefined ||
    claims.bot_user !== undefined ||
    claims.workflow_grant !== undefined
  )
    throw new TRPCError(unavailable);
  return { origin, token: minted.value };
}
