import { createMiddleware } from 'hono/factory';
import type { Context, Next } from 'hono';
import { extractBearerToken } from '@kilocode/worker-utils';
import { findKiloUserPepper } from '@kilocode/worker-utils/kilo-token-auth';
import {
  createUtsUserGate,
  type UserBearerEnv,
  type UtsUserRoute,
} from '@kilocode/worker-uts-auth';
import type { HonoContext } from '../hono-context.js';
import { readCloudAgentNextSecret } from '../secrets.js';
import { requestContext } from '../request-context.js';
import { validateKiloToken } from '../validate-kilo-token.js';
import { logger } from '../logger.js';
import { buildTrpcErrorResponse } from '../trpc-error.js';
import { extractProcedureName } from '../balance-validation.js';
import { isCloudAgentManagementPath } from '../cloud-agent-child-management.js';

const personalSessionRead = {
  scope: 'cloud-agent-next:sessions.read',
  requiresSession: true,
  org: 'forbidden',
} as const;

const sessionReaderRoutes = {
  getSession: personalSessionRead,
  getPreparationAttempts: personalSessionRead,
};

const pendingInteractionsRead = {
  scope: 'cloud-agent-next:pending-interactions.read',
  requiresSession: true,
  org: 'forbidden',
} as const;

const allocationOffersRead = {
  scope: 'cloud-agent-next:allocation-offers.read',
  requiresSession: true,
  org: 'required',
} as const;

const soleWorktreeDelete = {
  scope: 'cloud-agent-next:worktrees.delete-sole-session',
  requiresSession: true,
  org: 'forbidden',
} as const;

const personalDeleteRoutes = {
  deleteSession: {
    scope: 'cloud-agent-next:sessions.delete',
    requiresSession: true,
    org: 'forbidden',
  },
  deleteHostedWorkspaceSession: {
    scope: 'cloud-agent-next:hosted-workspace-sessions.delete-personal',
    requiresSession: true,
    org: 'forbidden',
  },
} as const;

const personalDeleteGate = createUtsUserGate({
  audience: 'cloud-agent-next',
  routes: personalDeleteRoutes,
});

function personalDeleteRouteEnabled(
  env: HonoContext['Bindings'],
  route: keyof typeof personalDeleteRoutes
) {
  return (
    env.USER_BEARER_ACCEPT === 'legacy-and-uts' &&
    (route === 'deleteSession'
      ? env.UTS_SESSION_DELETE_ACCEPT === 'true'
      : env.UTS_HOSTED_WORKSPACE_DELETE_ACCEPT === 'true')
  );
}

const pendingInteractionsReaderGate = createUtsUserGate({
  audience: 'cloud-agent-next',
  routes: {
    ...sessionReaderRoutes,
    getPendingInteractions: pendingInteractionsRead,
  },
});

const allocationOffersReaderGate = createUtsUserGate({
  audience: 'cloud-agent-next',
  routes: { getSandboxSelectionOptions: allocationOffersRead },
});

const soleWorktreeDeleteReaderGate = createUtsUserGate({
  audience: 'cloud-agent-next',
  routes: { ...sessionReaderRoutes, deleteWorktree: soleWorktreeDelete },
});

function acceptsPendingInteractions(env: HonoContext['Bindings']): boolean {
  return env.UTS_PENDING_INTERACTIONS_READ_ACCEPT === 'true';
}

function acceptsAllocationOffersRead(env: HonoContext['Bindings']): boolean {
  return env.UTS_ALLOCATION_OFFERS_READ_ACCEPT === 'true';
}

function acceptsSoleWorktreeDelete(env: HonoContext['Bindings']): boolean {
  return (
    env.UTS_SOLE_WORKTREE_DELETE_ACCEPT === 'true' && env.USER_BEARER_ACCEPT === 'legacy-and-uts'
  );
}

function readerMetadataGate(env: HonoContext['Bindings']) {
  const routes: Record<string, UtsUserRoute> = { ...sessionReaderRoutes };
  if (acceptsPendingInteractions(env)) {
    routes.getPendingInteractions = pendingInteractionsRead;
  }
  if (acceptsAllocationOffersRead(env)) {
    routes.getSandboxSelectionOptions = allocationOffersRead;
  }
  if (acceptsSoleWorktreeDelete(env)) {
    routes.deleteWorktree = soleWorktreeDelete;
  }
  for (const route of ['deleteSession', 'deleteHostedWorkspaceSession'] as const) {
    if (personalDeleteRouteEnabled(env, route)) routes[route] = personalDeleteRoutes[route];
  }
  return createUtsUserGate({ audience: 'cloud-agent-next', routes });
}

function sessionReaderEnv(env: HonoContext['Bindings']): UserBearerEnv {
  return { mode: env.USER_BEARER_ACCEPT, environment: env.ENVIRONMENT, feed: env.UTS_FEED };
}

export function sessionReaderResourceMetadata(c: Context<HonoContext>) {
  const response = readerMetadataGate(c.env).metadata(sessionReaderEnv(c.env));
  return response.status === 404 ? c.notFound() : response;
}

function sessionReaderRefusal(refusal: Response, procedure: string): Response {
  const { status } = refusal;
  const message =
    status === 503
      ? 'Authentication is temporarily unavailable'
      : status === 500
        ? 'Authentication is misconfigured'
        : status === 403
          ? 'Session access denied'
          : 'Invalid or expired token';
  const response = buildTrpcErrorResponse(status, message, procedure);
  for (const header of ['cache-control', 'www-authenticate', 'retry-after']) {
    const value = refusal.headers.get(header);
    if (value !== null) response.headers.set(header, value);
  }
  return response;
}

export const authMiddleware = createMiddleware<HonoContext>(
  async (c: Context<HonoContext>, next: Next) => {
    const authHeader = c.req.header('authorization');
    const executionCtx = requestContext(c);
    const url = new URL(c.req.url);
    const { pathname } = url;
    const procedureName = extractProcedureName(pathname);
    const cloudAgentAuthorityAllowed =
      procedureName === 'prepareSession' ||
      (procedureName !== null && isCloudAgentManagementPath(procedureName));
    let result: Awaited<ReturnType<typeof validateKiloToken>>;
    try {
      const mode = c.env.USER_BEARER_ACCEPT;
      // Only these exact, single GET paths and the guarded POST may carry a
      // scoped user identity into tRPC.
      const sessionRead =
        pathname === '/trpc/getSession'
          ? 'getSession'
          : pathname === '/trpc/getPreparationAttempts' &&
              c.env.UTS_PREPARATION_READ_ACCEPT === 'true'
            ? 'getPreparationAttempts'
            : null;
      const scopedRead =
        pathname === '/trpc/getPendingInteractions' && acceptsPendingInteractions(c.env)
          ? 'getPendingInteractions'
          : sessionRead;
      const offersRead =
        pathname === '/trpc/getSandboxSelectionOptions' && acceptsAllocationOffersRead(c.env)
          ? 'getSandboxSelectionOptions'
          : null;
      const unbatchedPost = c.req.method === 'POST' && url.search === '';
      const personalDelete =
        unbatchedPost &&
        (pathname === '/trpc/deleteSession' && personalDeleteRouteEnabled(c.env, 'deleteSession')
          ? 'deleteSession'
          : pathname === '/trpc/deleteHostedWorkspaceSession' &&
              personalDeleteRouteEnabled(c.env, 'deleteHostedWorkspaceSession')
            ? 'deleteHostedWorkspaceSession'
            : null);
      const scopedDelete =
        unbatchedPost && pathname === '/trpc/deleteWorktree' && acceptsSoleWorktreeDelete(c.env);
      const scopedRoute =
        personalDelete ||
        (scopedDelete
          ? 'deleteWorktree'
          : c.req.method === 'GET'
            ? (offersRead ?? scopedRead)
            : null);
      if (mode && mode !== 'legacy-only' && scopedRoute !== null) {
        const token = extractBearerToken(authHeader ?? null);
        const env = sessionReaderEnv(c.env);
        const waitUntil = (promise: Promise<unknown>) => executionCtx?.waitUntil(promise);
        const decision =
          scopedRoute === 'deleteSession' || scopedRoute === 'deleteHostedWorkspaceSession'
            ? await personalDeleteGate.decide(token, env, scopedRoute, waitUntil)
            : scopedRoute === 'getSandboxSelectionOptions'
              ? await allocationOffersReaderGate.decide(token, env, scopedRoute, waitUntil)
              : scopedRoute === 'deleteWorktree'
                ? await soleWorktreeDeleteReaderGate.decide(token, env, scopedRoute, waitUntil)
                : await pendingInteractionsReaderGate.decide(token, env, scopedRoute, waitUntil);
        if (decision.kind === 'refused') {
          logger
            .withFields({ reason: decision.reason })
            .warn('Session reader authentication refused');
          return sessionReaderRefusal(decision.response, scopedRoute);
        }
        if (decision.kind === 'uts') {
          // Keep the current app account check even while a block propagates to the UTS feed.
          const { userId, org } = decision.caller;
          const account = await findKiloUserPepper(c.env.HYPERDRIVE.connectionString, userId);
          if (!account || account.blocked) {
            return buildTrpcErrorResponse(401, 'Invalid or expired token', scopedRoute);
          }
          if (scopedRoute === 'getSandboxSelectionOptions') {
            if (org === null) {
              return buildTrpcErrorResponse(403, 'Offers access denied', scopedRoute);
            }
            c.set('utsAllocationOffersUserId', userId);
            c.set('utsAllocationOffersOrganizationId', org);
          } else if (scopedRoute === 'deleteWorktree') {
            c.set('utsSoleWorktreeDeleteUserId', userId);
          } else if (scopedRoute === 'deleteSession') {
            c.set('utsSessionDeleteUserId', userId);
          } else if (scopedRoute === 'deleteHostedWorkspaceSession') {
            c.set('utsHostedWorkspaceDeleteUserId', userId);
          } else {
            c.set('utsSessionReaderUserId', userId);
          }
          return next();
        }
      }

      const nextAuthSecret = await readCloudAgentNextSecret(
        c.env,
        'NEXTAUTH_SECRET',
        executionCtx
      ).catch(() => null);
      result = await validateKiloToken(authHeader ?? null, {
        secret: nextAuthSecret,
        connectionString: c.env.HYPERDRIVE.connectionString,
        ...(cloudAgentAuthorityAllowed ? { allowCloudAgentAuthority: true } : {}),
      });
    } catch (error) {
      // A failed credential lookup (e.g. a database outage) is not an invalid credential.
      logger
        .withFields({ error: error instanceof Error ? error.message : String(error) })
        .error('Authentication check unavailable');
      return buildTrpcErrorResponse(
        503,
        'Authentication is temporarily unavailable',
        procedureName ?? undefined
      );
    }

    if (!result.success) {
      logger.withFields({ error: result.error }).warn('Authentication failed');
      return buildTrpcErrorResponse(401, result.error, procedureName ?? undefined);
    }

    if (result.cloudAgentAuthority && !cloudAgentAuthorityAllowed) {
      return buildTrpcErrorResponse(403, 'Cloud Agent authority only permits scoped procedures');
    }

    c.set('userId', result.userId);
    c.set('authToken', result.token);
    if (result.cloudAgentAuthority) c.set('cloudAgentAuthority', result.cloudAgentAuthority);
    if (result.botId) {
      c.set('botId', result.botId);
    }

    await next();
  }
);
