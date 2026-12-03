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
import {
  baseGetMessageResultNextOutputSchema,
  baseGetSessionMessagesPageNextOutputSchema,
  workerPreviewOptionsSchema,
} from '@/routers/cloud-agent-next-schemas';
import { CONTROL_PLANE_UPSTREAM_BUDGET_MS, untilAborted } from '@/lib/bounded-service-fetch';
import { getResourceDelegationAuthority } from '@/lib/auth/resource-delegation';
import { lookupSso } from '@/lib/organizations/workos-authority';

type BrowserReadContext = Pick<
  TRPCContext,
  'user' | 'headersList' | 'scopedUtsBrowserSession' | 'webSessionId' | 'webSessionPepper'
>;
type BrowserReadProcedures = {
  'cloud-agent-next:sessions.read': 'getSession' | 'getPreparationAttempts';
  'cloud-agent-next:pending-interactions.read': 'getPendingInteractions';
  'cloud-agent-next:org-message-result.read': 'getMessageResult';
  'cloud-agent-next:allocation-offers.read': 'getSandboxSelectionOptions';
  'cloud-agent-next:environment-build.read':
    | 'getEnvironmentBuildStatus'
    | 'getEnvironmentBuildLogs';
  'cloud-agent-next:message-result.read': 'getMessageResult';
  'cloud-agent-next:session-history.hydrate': 'getSessionMessagesPage';
  'cloud-agent-next:preview-options.read': 'getPreviewOptions';
};

export type ScopedPreviewOptionsReader = (
  target: PreviewTarget,
  signal?: AbortSignal
) => Promise<z.output<typeof workerPreviewOptionsSchema>>;

type OrgReadScope =
  | 'cloud-agent-next:org-message-result.read'
  | 'cloud-agent-next:allocation-offers.read';
type ReadTarget = {
  [S in keyof BrowserReadProcedures]: S extends OrgReadScope
    ? { scope: S; org: string }
    : { scope: S; org?: never };
}[keyof BrowserReadProcedures];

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

async function createScopedBrowserQuery<Target extends ReadTarget>(
  ctx: BrowserReadContext,
  target: Target,
  unavailable: () => TRPCError,
  outerSignal?: AbortSignal
) {
  const timeout = AbortSignal.timeout(CONTROL_PLANE_UPSTREAM_BUDGET_MS);
  const { scope, org } = target;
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
  if (org !== undefined) {
    const session = await untilAborted(
      setup.client.readSession(credential.handle),
      signal,
      unavailable
    );
    if (session.kind === 'invalid_session') throw staleSession();
    if (session.kind !== 'ok') throw unavailable();
    if (session.value.subject !== ctx.user.id || session.value.session_id !== webSessionId) {
      throw staleSession();
    }
    const sso = await untilAborted(
      lookupSso(org).catch(() => {
        throw unavailable();
      }),
      signal,
      unavailable
    );
    if (
      sso === null ||
      session.value.sso_organization !== sso.id ||
      session.value.sso_connection === undefined ||
      !sso.connectionIds.includes(session.value.sso_connection)
    ) {
      throw new TRPCError({ code: 'FORBIDDEN', message: 'Sign in with this organization’s SSO' });
    }
    await untilAborted(
      getResourceDelegationAuthority(ctx.user, { headers: headersList, organizationId: org }),
      signal,
      unavailable
    );
  }
  if (signal.aborted) throw unavailable();
  const minted = await untilAborted(
    setup.client.mintAccountToken(credential.handle, target),
    signal,
    unavailable
  );
  if (signal.aborted) throw unavailable();
  if (minted.kind === 'invalid_session') throw staleSession();
  if (org !== undefined && minted.kind === 'failed' && minted.httpStatus === 403) {
    throw new TRPCError({ code: 'FORBIDDEN', message: 'Organization access denied' });
  }
  if (minted.kind !== 'ok') throw unavailable();

  const claims = readClaims(minted.value);
  if (
    claims?.iss !== setup.issuer ||
    claims.env !== setup.environment ||
    claims.client_id !== KILO_WEB_CLIENT_ID ||
    claims.org !== org ||
    claims.aud !== CLOUD_AGENT_NEXT_AUDIENCE ||
    claims.scope !== scope ||
    claims.sid !== webSessionId ||
    claims.sub !== ctx.user.id ||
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
  return async (
    procedure: BrowserReadProcedures[Target['scope']],
    input: object
  ): Promise<unknown> => {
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
    { scope: 'cloud-agent-next:sessions.read' },
    unavailable,
    signal
  );
  return {
    getSession: () => query('getSession', { cloudAgentSessionId }),
    getPreparationAttempts: () => query('getPreparationAttempts', { cloudAgentSessionId }),
  };
}

export async function queryScopedPendingInteractions(
  ctx: BrowserReadContext,
  cloudAgentSessionId: string,
  unavailable: () => TRPCError
) {
  const query = await createScopedBrowserQuery(
    ctx,
    { scope: 'cloud-agent-next:pending-interactions.read' },
    unavailable
  );
  return query('getPendingInteractions', { cloudAgentSessionId });
}

export function createScopedOrganizationQuery<Target extends Extract<ReadTarget, { org: string }>>(
  ctx: BrowserReadContext,
  target: Target,
  unavailable: () => TRPCError
) {
  return createScopedBrowserQuery(ctx, target, unavailable);
}

export async function queryScopedEnvironmentBuild(
  ctx: BrowserReadContext,
  procedure: BrowserReadProcedures['cloud-agent-next:environment-build.read'],
  input: object,
  unavailable: () => TRPCError
) {
  const query = await createScopedBrowserQuery(
    ctx,
    { scope: 'cloud-agent-next:environment-build.read' },
    unavailable
  );
  return query(procedure, input);
}

/** One stored send result for the owner's personal session, read under its own scope. */
export async function queryScopedMessageResult(
  ctx: BrowserReadContext,
  input: { cloudAgentSessionId: string; messageId: string },
  unavailable: () => TRPCError,
  signal?: AbortSignal
) {
  const query = await createScopedBrowserQuery(
    ctx,
    { scope: 'cloud-agent-next:message-result.read' },
    unavailable,
    signal
  );
  // As on the legacy client: only the Worker's "Message not found" means the send never landed.
  let result: unknown;
  try {
    result = await query('getMessageResult', input);
  } catch (error) {
    if (
      error instanceof TRPCClientError &&
      error.data?.code === 'NOT_FOUND' &&
      error.message === 'Message not found'
    ) {
      return null;
    }
    throw error;
  }
  return baseGetMessageResultNextOutputSchema.nullable().parse(result);
}

/**
 * One history page of the owner's personal session. The Worker may import the session's stored
 * history on this read, so it runs under its own hydration scope, never a passive read grant.
 */
export async function queryScopedSessionMessagesPage(
  ctx: BrowserReadContext,
  input: object,
  unavailable: () => TRPCError,
  signal?: AbortSignal
) {
  const query = await createScopedBrowserQuery(
    ctx,
    { scope: 'cloud-agent-next:session-history.hydrate' },
    unavailable,
    signal
  );
  return baseGetSessionMessagesPageNextOutputSchema.parse(
    await query('getSessionMessagesPage', input)
  );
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
    { scope: 'cloud-agent-next:preview-options.read' },
    unavailable,
    signal
  );
  return workerPreviewOptionsSchema.parse(
    await query('getPreviewOptions', previewTargetSchema.parse(target))
  );
}
