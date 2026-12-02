import 'server-only';
import type { PreparationAttempt } from '@kilocode/cloud-agent-sdk';
import { createTRPCUntypedClient, httpLink, TRPCClientError } from '@trpc/client';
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
import { CONTROL_PLANE_UPSTREAM_BUDGET_MS } from '@/lib/bounded-service-fetch';
import type { GetSessionOutput } from './cloud-agent-client';

const SESSION_READ_SCOPE = 'cloud-agent-next:sessions.read';

type BrowserReadContext = Pick<
  TRPCContext,
  'user' | 'headersList' | 'scopedUtsBrowserSession' | 'webSessionId' | 'webSessionPepper'
>;

export function usesPersonalUtsRuntimeRead(
  ctx: Pick<TRPCContext, 'scopedUtsBrowserSession'>,
  organizationId: string | null
): boolean {
  return (
    process.env.CLOUD_AGENT_RUNTIME_READ_TOKEN_ISSUER === 'uts' &&
    organizationId === null &&
    ctx.scopedUtsBrowserSession === true
  );
}

function staleSession(): TRPCError {
  return new TRPCError({ code: 'UNAUTHORIZED', message: 'Browser session is no longer current' });
}

function unavailable(): TRPCError {
  return new TRPCError({
    code: 'SERVICE_UNAVAILABLE',
    message: 'Cloud Agent stream state is unavailable',
  });
}

function readClaims(token: string) {
  try {
    return UtsAccessTokenClaimsSchema.safeParse(decodeJwt(token)).data;
  } catch {
    return undefined;
  }
}

async function personalSessionQuery(ctx: BrowserReadContext, cloudAgentSessionId: string) {
  const { headersList, webSessionId, webSessionPepper } = ctx;
  if (
    ctx.scopedUtsBrowserSession !== true ||
    !headersList ||
    headersList.has('authorization') ||
    !webSessionId ||
    webSessionPepper === undefined
  ) {
    throw staleSession();
  }

  const setup = browserSessionSetup(undefined, undefined, 'existing');
  const origin = setup && resourceOriginOf(setup.environment, CLOUD_AGENT_NEXT_AUDIENCE);
  if (setup === null || origin === null) throw unavailable();

  const authority = await readBrowserAuthority(
    headersList.get('cookie'),
    NEXTAUTH_URL.startsWith('https://')
  );
  if (authority.kind === 'unavailable') throw unavailable();
  if (
    authority.kind !== 'current' ||
    authority.authority.family !== 'uts' ||
    authority.authority.user_id !== ctx.user.id
  ) {
    throw staleSession();
  }
  const credential = decodeBrowserSessionCookie(authority.credential);
  if (!credential || !isBrowserSessionBindingCurrent(credential.binding, webSessionPepper)) {
    throw staleSession();
  }

  const minted = await setup.client.mintAccountToken(credential.handle, {
    scope: SESSION_READ_SCOPE,
  });
  if (minted.kind === 'invalid_session') throw staleSession();
  if (minted.kind !== 'ok') throw unavailable();

  const claims = readClaims(minted.value);
  if (
    claims?.iss !== setup.issuer ||
    claims.env !== setup.environment ||
    claims.client_id !== KILO_WEB_CLIENT_ID ||
    claims.aud !== CLOUD_AGENT_NEXT_AUDIENCE ||
    claims.scope !== SESSION_READ_SCOPE ||
    claims.sid !== webSessionId ||
    claims.sub !== ctx.user.id ||
    claims.org !== undefined ||
    claims.act !== undefined ||
    claims.req !== undefined ||
    claims.bot_user !== undefined
  ) {
    throw unavailable();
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
  const input = { cloudAgentSessionId };
  const options = { signal: AbortSignal.timeout(CONTROL_PLANE_UPSTREAM_BUDGET_MS) };
  return (procedure: 'getSession' | 'getPreparationAttempts') =>
    client.query(procedure, input, options);
}

export async function readPersonalUtsSession(ctx: BrowserReadContext, cloudAgentSessionId: string) {
  const query = await personalSessionQuery(ctx, cloudAgentSessionId);
  try {
    return (await query('getSession')) as GetSessionOutput;
  } catch (error) {
    if (error instanceof TRPCClientError && error.data?.code === 'UNAUTHORIZED') {
      throw staleSession();
    }
    throw error;
  }
}

export async function readUtsFirstPageStreamState(
  ctx: BrowserReadContext,
  cloudAgentSessionId: string
) {
  const query = await personalSessionQuery(ctx, cloudAgentSessionId);
  try {
    const [session, attempts] = await Promise.all([
      query('getSession'),
      query('getPreparationAttempts'),
    ]);
    if (typeof session !== 'object' || session === null || !Array.isArray(attempts)) {
      throw unavailable();
    }
    const latest = 'latestEventId' in session ? session.latestEventId : undefined;
    if (latest != null && typeof latest !== 'number') throw unavailable();
    return {
      watermarkEventId: latest ?? null,
      preparationAttempts: attempts as PreparationAttempt[],
    };
  } catch (error) {
    if (error instanceof TRPCClientError) {
      if (error.data?.code === 'UNAUTHORIZED') throw staleSession();
      if (error.data?.code === 'FORBIDDEN') {
        throw new TRPCError({ code: 'FORBIDDEN', message: 'Cloud Agent session access denied' });
      }
    }
    throw unavailable();
  }
}
