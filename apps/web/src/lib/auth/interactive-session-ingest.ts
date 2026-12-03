import 'server-only';

import { TRPCError } from '@trpc/server';
import {
  KILO_WEB_CLIENT_ID,
<<<<<<< HEAD
  SESSION_INGEST_RENAME_NOTIFY_SCOPE,
||||||| b9727f7414
=======
  SESSION_INGEST_DELETE_SCOPE,
>>>>>>> origin/main
  UtsAccessTokenClaimsSchema,
  resourceOriginOf,
} from '@kilocode/uts-contracts';
import { SESSION_INGEST_AUDIENCE } from '@kilocode/worker-utils/internal-service-token-audiences';
import { NEXTAUTH_URL, SESSION_INGEST_WORKER_URL } from '@kilocode/web-shared/lib/config.server';
import type { TRPCContext } from '@kilocode/web-shared/lib/trpc/init';
import {
  browserSessionSetup,
  decodeBrowserSessionCookie,
} from '@kilocode/web-shared/lib/uts-bff/browser-session';
import { isBrowserSessionBindingCurrent } from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
import { readBrowserAuthority } from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';
import { decodeJwt } from 'jose';

<<<<<<< HEAD
const OPERATIONS = {
  read: { issuer: 'SESSION_INGEST_READ_TOKEN_ISSUER', scope: 'session-ingest:sessions.read' },
  share: { issuer: 'SESSION_INGEST_SHARE_TOKEN_ISSUER', scope: 'session-ingest:sessions.share' },
  renameNotify: {
    issuer: 'SESSION_INGEST_RENAME_NOTIFY_TOKEN_ISSUER',
    scope: SESSION_INGEST_RENAME_NOTIFY_SCOPE,
  },
} as const;

type Operation = keyof typeof OPERATIONS;
||||||| b9727f7414
type Operation = 'read' | 'share';
=======
type Operation = 'read' | 'share' | 'delete';
>>>>>>> origin/main

export type SessionIngestUserCredential = string | { token: string };

function unavailable() {
  return new TRPCError({
    code: 'SERVICE_UNAVAILABLE',
    message: 'Session Ingest authorization is unavailable',
  });
}

function staleSession() {
  return new TRPCError({
    code: 'UNAUTHORIZED',
    message: 'Session Ingest requires a current browser session',
  });
}

function claimsOf(token: string) {
  try {
    return UtsAccessTokenClaimsSchema.safeParse(decodeJwt(token)).data;
  } catch {
    return undefined;
  }
}

export async function sessionIngestUserCredential(
  ctx: Pick<
    TRPCContext,
    'user' | 'interactiveUtsBrowser' | 'headersList' | 'webSessionId' | 'webSessionPepper'
  >,
  organizationId: string | null,
  operation: Operation
): Promise<SessionIngestUserCredential> {
<<<<<<< HEAD
  const { issuer: selector, scope } = OPERATIONS[operation];
  const issuer = process.env[selector];
||||||| b9727f7414
  const issuer =
    operation === 'read'
      ? process.env.SESSION_INGEST_READ_TOKEN_ISSUER
      : process.env.SESSION_INGEST_SHARE_TOKEN_ISSUER;
=======
  const issuer =
    operation === 'read'
      ? process.env.SESSION_INGEST_READ_TOKEN_ISSUER
      : operation === 'share'
        ? process.env.SESSION_INGEST_SHARE_TOKEN_ISSUER
        : process.env.SESSION_INGEST_DELETE_TOKEN_ISSUER;
>>>>>>> origin/main
  if (issuer !== 'uts' || organizationId !== null || ctx.interactiveUtsBrowser !== true) {
    return ctx.user.id;
  }

  const cookieHeader = ctx.headersList?.get('cookie');
  if (!cookieHeader || ctx.webSessionId === undefined || ctx.webSessionPepper === undefined) {
    throw staleSession();
  }

  const setup = browserSessionSetup(undefined, undefined, 'existing');
  if (
    setup === null ||
    SESSION_INGEST_WORKER_URL !== resourceOriginOf(setup.environment, SESSION_INGEST_AUDIENCE)
  ) {
    throw unavailable();
  }

  const authority = await readBrowserAuthority(cookieHeader, NEXTAUTH_URL.startsWith('https://'));
  if (authority.kind === 'unavailable') throw unavailable();
  if (
    authority.kind !== 'current' ||
    authority.authority.family !== 'uts' ||
    authority.authority.user_id !== ctx.user.id
  ) {
    throw staleSession();
  }

  const credential = decodeBrowserSessionCookie(authority.credential);
  if (
    credential === null ||
    !isBrowserSessionBindingCurrent(credential.binding, ctx.webSessionPepper)
  ) {
    throw staleSession();
  }

<<<<<<< HEAD
||||||| b9727f7414
  const scope =
    operation === 'read' ? 'session-ingest:sessions.read' : 'session-ingest:sessions.share';
=======
  const scope =
    operation === 'read'
      ? 'session-ingest:sessions.read'
      : operation === 'share'
        ? 'session-ingest:sessions.share'
        : SESSION_INGEST_DELETE_SCOPE;
>>>>>>> origin/main
  const mint = await setup.client.mintAccountToken(credential.handle, { scope });
  if (mint.kind === 'invalid_session') throw staleSession();
  if (mint.kind !== 'ok') {
    if (mint.kind === 'failed' && mint.httpStatus === 403) {
      throw new TRPCError({
        code: 'FORBIDDEN',
        message: 'Session Ingest authorization was refused',
      });
    }
    throw unavailable();
  }

  // UTS returned the bearer over the pinned transport. The worker verifies its signature and liveness.
  const claims = claimsOf(mint.value);
  if (
    claims?.iss !== setup.issuer ||
    claims.env !== setup.environment ||
    claims.client_id !== KILO_WEB_CLIENT_ID ||
    claims.aud !== SESSION_INGEST_AUDIENCE ||
    claims.scope !== scope ||
    claims.sid !== ctx.webSessionId ||
    claims.sub !== ctx.user.id ||
    claims.org !== undefined ||
    claims.act !== undefined ||
    claims.req !== undefined ||
    claims.bot_user !== undefined
  ) {
    throw unavailable();
  }
  return { token: mint.value };
}
