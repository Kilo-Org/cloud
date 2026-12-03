import 'server-only';
import { createTRPCUntypedClient, httpLink, TRPCClientError } from '@trpc/client';
import { TRPCError } from '@trpc/server';
import { decodeJwt } from 'jose';
import type { z } from 'zod';
import { previewTargetSchema, type PreviewTarget } from '@cloud-agent-shared/preview-target';
import {
  KILO_WEB_CLIENT_ID,
  resourceOriginOf,
  UtsAccessTokenClaimsSchema,
} from '@kilocode/uts-contracts';
import { CLOUD_AGENT_NEXT_AUDIENCE } from '@kilocode/worker-utils/internal-service-token-audiences';
import { NEXTAUTH_URL } from '@kilocode/web-shared/lib/config.server';
import {
  browserSessionSetup,
  decodeBrowserSessionCookie,
} from '@kilocode/web-shared/lib/uts-bff/browser-session';
import { isBrowserSessionBindingCurrent } from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
import { readBrowserAuthority } from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';
import type { TRPCContext } from '@kilocode/web-shared/lib/trpc/init';
import { workerPreviewOptionsSchema } from '@/routers/cloud-agent-next-schemas';
import { CONTROL_PLANE_UPSTREAM_BUDGET_MS, untilAborted } from '@/lib/bounded-service-fetch';

type BrowserReadContext = Pick<
  TRPCContext,
  'user' | 'headersList' | 'scopedUtsBrowserSession' | 'webSessionId' | 'webSessionPepper'
>;
type BrowserReadProcedures = {
  'cloud-agent-next:sessions.read': 'getSession' | 'getPreparationAttempts';
  'cloud-agent-next:pending-interactions.read': 'getPendingInteractions';
  'cloud-agent-next:environment-build.read':
    | 'getEnvironmentBuildStatus'
    | 'getEnvironmentBuildLogs';
  'cloud-agent-next:preview-options.read': 'getPreviewOptions';
};

export type ScopedPreviewOptionsReader = (
  target: PreviewTarget,
  signal?: AbortSignal
) => Promise<z.output<typeof workerPreviewOptionsSchema>>;

function staleSession(): TRPCError {
  return new TRPCError({ code: 'UNAUTHORIZED', message: 'Browser session is no longer current' });
}

function readClaims(token: string) {
  try {
    return UtsAccessTokenClaimsSchema.safeParse(decodeJwt(token)).data;
  } catch {
    return undefined;
  }
}

async function createScopedBrowserQuery<Scope extends keyof BrowserReadProcedures>(
  ctx: BrowserReadContext,
  scope: Scope,
  input: object,
  unavailable: () => TRPCError,
  outerSignal?: AbortSignal
) {
  const timeout = AbortSignal.timeout(CONTROL_PLANE_UPSTREAM_BUDGET_MS);
  const signal = outerSignal === undefined ? timeout : AbortSignal.any([outerSignal, timeout]);
  if (signal.aborted) throw unavailable();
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

  const authority = await untilAborted(
    readBrowserAuthority(headersList.get('cookie'), NEXTAUTH_URL.startsWith('https://')),
    signal,
    unavailable
  );
  if (signal.aborted) throw unavailable();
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
  const minted = await untilAborted(
    setup.client.mintAccountToken(credential.handle, { scope }),
    signal,
    unavailable
  );
  if (signal.aborted) throw unavailable();
  if (minted.kind === 'invalid_session') throw staleSession();
  if (minted.kind !== 'ok') throw unavailable();

  const claims = readClaims(minted.value);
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
    throw unavailable();
  }
  const client = createTRPCUntypedClient({
    links: [
      httpLink({
        url: `${origin}/trpc`,
        headers: { authorization: `Bearer ${minted.value}` },
        fetch: (url, init) => {
          signal.throwIfAborted();
          return fetch(url, { ...init, redirect: 'error', cache: 'no-store' });
        },
      }),
    ],
  });
  return async (procedure: BrowserReadProcedures[Scope]): Promise<unknown> => {
    try {
      return await client.query(procedure, input, { signal });
    } catch (error) {
      if (error instanceof TRPCClientError) {
        if (error.data?.code === 'UNAUTHORIZED') throw staleSession();
        if (error.data?.code === 'FORBIDDEN') {
          throw new TRPCError({
            code: 'FORBIDDEN',
            message:
              scope === 'cloud-agent-next:environment-build.read'
                ? 'Cloud Agent environment access denied'
                : 'Cloud Agent session access denied',
          });
        }
      }
      throw error;
    }
  };
}

export async function createScopedSessionQueries(
  ctx: BrowserReadContext,
  cloudAgentSessionId: string,
  unavailable: () => TRPCError,
  signal?: AbortSignal
) {
  const query = await createScopedBrowserQuery(
    ctx,
    'cloud-agent-next:sessions.read',
    { cloudAgentSessionId },
    unavailable,
    signal
  );
  return {
    getSession: () => query('getSession'),
    getPreparationAttempts: () => query('getPreparationAttempts'),
  };
}

export async function queryScopedPendingInteractions(
  ctx: BrowserReadContext,
  cloudAgentSessionId: string,
  unavailable: () => TRPCError
) {
  const query = await createScopedBrowserQuery(
    ctx,
    'cloud-agent-next:pending-interactions.read',
    { cloudAgentSessionId },
    unavailable
  );
  return query('getPendingInteractions');
}

export async function queryScopedEnvironmentBuild(
  ctx: BrowserReadContext,
  procedure: BrowserReadProcedures['cloud-agent-next:environment-build.read'],
  input: object,
  unavailable: () => TRPCError
) {
  const query = await createScopedBrowserQuery(
    ctx,
    'cloud-agent-next:environment-build.read',
    input,
    unavailable
  );
  return query(procedure);
}

/** Read the Worker's preview host template under one live browser-session permission. The
 * target is the personal session or worktree only; the organization-bound read stays legacy. */
export async function queryScopedPreviewOptions(
  ctx: BrowserReadContext,
  target: PreviewTarget,
  unavailable: () => TRPCError,
  signal?: AbortSignal
): Promise<z.output<typeof workerPreviewOptionsSchema>> {
  const query = await createScopedBrowserQuery(
    ctx,
    'cloud-agent-next:preview-options.read',
    previewTargetSchema.parse(target),
    unavailable,
    signal
  );
  return workerPreviewOptionsSchema.parse(await query('getPreviewOptions'));
}
