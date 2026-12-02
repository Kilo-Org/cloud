import 'server-only';
import type { PreparationAttempt } from '@kilocode/cloud-agent-sdk';
import { SESSION_ID_RE } from '@cloud-agent-shared/protocol';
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
import { createControlTokenForRequest } from '@/lib/auth/resource-delegation';
import { createCloudAgentNextClient } from '@/lib/cloud-agent-next/cloud-agent-client';

export type FirstPageStreamState = {
  /** The latest stored event id, so the first connect replays from it. */
  watermarkEventId: number | null;
  /** The preparation rows the stream replays first, so the page shows them. */
  preparationAttempts: PreparationAttempt[];
};

const FIRST_PAGE_READ_SCOPE = 'cloud-agent-next:sessions.read';

type FirstPageContext = Pick<
  TRPCContext,
  'user' | 'headersList' | 'scopedUtsBrowserSession' | 'webSessionId' | 'webSessionPepper'
>;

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

async function readUtsFirstPageStreamState(
  ctx: FirstPageContext,
  cloudAgentSessionId: string
): Promise<FirstPageStreamState> {
  const { headersList, webSessionId, webSessionPepper } = ctx;
  if (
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
    scope: FIRST_PAGE_READ_SCOPE,
  });
  if (minted.kind === 'invalid_session') throw staleSession();
  if (minted.kind !== 'ok') throw unavailable();

  const claims = readClaims(minted.value);
  if (
    claims?.iss !== setup.issuer ||
    claims.env !== setup.environment ||
    claims.client_id !== KILO_WEB_CLIENT_ID ||
    claims.aud !== CLOUD_AGENT_NEXT_AUDIENCE ||
    claims.scope !== FIRST_PAGE_READ_SCOPE ||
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
  try {
    const [session, attempts] = await Promise.all([
      client.query('getSession', input, options),
      client.query('getPreparationAttempts', input, options),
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

/** Reads the stream state the session's first transcript page carries. */
export async function readFirstPageStreamState(
  ctx: FirstPageContext,
  organizationId: string | null,
  cloudAgentSessionId: string
): Promise<FirstPageStreamState> {
  if (
    process.env.CLOUD_AGENT_FIRST_PAGE_READ_TOKEN_ISSUER === 'uts' &&
    organizationId === null &&
    ctx.scopedUtsBrowserSession === true
  ) {
    if (!SESSION_ID_RE.test(cloudAgentSessionId)) {
      return { watermarkEventId: null, preparationAttempts: [] };
    }
    return readUtsFirstPageStreamState(ctx, cloudAgentSessionId);
  }

  let client: ReturnType<typeof createCloudAgentNextClient>;
  try {
    const { token } = await createControlTokenForRequest(ctx.user, 'cloud-agent-next', {
      headers: ctx.headersList,
      organizationId: organizationId ?? undefined,
      tokenSource: 'cloud-agent',
    });
    client = createCloudAgentNextClient(token);
  } catch (error) {
    warn('control token', cloudAgentSessionId, error);
    return { watermarkEventId: null, preparationAttempts: [] };
  }

  const [watermarkEventId, preparationAttempts] = await Promise.all([
    client.getSession(cloudAgentSessionId).then(
      session => session.latestEventId ?? null,
      (error: unknown) => {
        warn('watermark', cloudAgentSessionId, error);
        return null;
      }
    ),
    // A worker without this read rejects it; the stream still sends the rows.
    client.getPreparationAttempts(cloudAgentSessionId).catch((error: unknown) => {
      warn('preparation attempts', cloudAgentSessionId, error);
      return [];
    }),
  ]);
  return { watermarkEventId, preparationAttempts };
}

function warn(read: string, cloudAgentSessionId: string, error: unknown): void {
  console.warn(
    `Failed to fetch ${read} for session ${cloudAgentSessionId}:`,
    error instanceof Error ? error.message : error
  );
}
