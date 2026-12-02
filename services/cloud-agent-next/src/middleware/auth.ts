import { createMiddleware } from 'hono/factory';
import type { Context, Next } from 'hono';
import { extractBearerToken } from '@kilocode/worker-utils';
import { findKiloUserPepper } from '@kilocode/worker-utils/kilo-token-auth';
import { UTS_AUTOMATION_REQUEST_HEADER } from '@kilocode/uts-contracts';
import {
  createUtsUserGate,
  type UserBearerEnv,
  type UtsUserRoute,
  userBearerFamily,
} from '@kilocode/worker-uts-auth';
import type { HonoContext } from '../hono-context.js';
import { readCloudAgentNextSecret } from '../secrets.js';
import { requestContext } from '../request-context.js';
import { validateKiloToken } from '../validate-kilo-token.js';
import { logger } from '../logger.js';
import { buildTrpcErrorResponse } from '../trpc-error.js';
import { extractProcedureName } from '../balance-validation.js';
import { isCloudAgentManagementPath } from '../cloud-agent-child-management.js';
import { verifyAutomationWorkGrant, verifyBotWorkGrant, type BotWorkGrant } from '../bot-work-grant.js';
import { TRPCError } from '@trpc/server';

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
    const bearer = extractBearerToken(authHeader ?? null);
    if (
      c.env.UTS_AUTOMATION_WORK_GRANT_ACCEPT === 'true' &&
      bearer && userBearerFamily(bearer) === 'uts'
    ) {
      const phase =
        c.req.method === 'GET' && !url.searchParams.has('batch') && pathname === '/trpc/getAnalysisCreditAdmission'
          ? 'credit'
          : c.req.method === 'POST' && url.search === ''
            ? pathname === '/trpc/prepareSession'
              ? 'prepare'
              : pathname === '/trpc/initiateFromKilocodeSessionV2'
                ? 'initiate'
                : pathname === '/trpc/sendMessageV2' || pathname === '/trpc/updateSession'
                  ? 'continue'
                  : pathname === '/trpc/getSessionHealth'
                    ? 'health'
                    : pathname === '/trpc/interruptSession' ? 'stop' : null
            : null;
      if (phase !== null) {
        try {
          const grant = await verifyAutomationWorkGrant(
            c.env, bearer, phase, c.req.header(UTS_AUTOMATION_REQUEST_HEADER), executionCtx
          );
          if (grant) {
            c.set('userId', grant.binding.subject);
            c.set('botWorkGrant', grant);
            return next();
          }
        } catch (error) {
          const denied = error instanceof TRPCError && error.code === 'FORBIDDEN';
          return buildTrpcErrorResponse(
            denied ? 403 : 503,
            denied ? 'Work grant denied' : 'Work grant authorization unavailable',
            procedureName ?? undefined
          );
        }
      }
    }
    const botOperation =
      pathname === '/trpc/sendMessageV2'
        ? 'session.continue'
        : pathname === '/trpc/prepareSession' || pathname === '/trpc/initiateFromKilocodeSessionV2'
          ? 'session.launch'
          : null;
    if (
      c.env.UTS_BOT_WORK_GRANT_ACCEPT === 'true' &&
      c.req.method === 'POST' &&
      url.search === '' &&
      botOperation
    ) {
      if (bearer && userBearerFamily(bearer) === 'uts') {
        let grant: BotWorkGrant;
        try {
          grant = await verifyBotWorkGrant(c.env, bearer, botOperation, executionCtx);
        } catch (error) {
          const denied = error instanceof TRPCError && error.code === 'FORBIDDEN';
          return buildTrpcErrorResponse(
            denied ? 403 : 503,
            denied ? 'Bot work grant denied' : 'Bot authorization unavailable',
            procedureName ?? undefined
          );
        }
        c.set('userId', grant.binding.subject);
        c.set('botWorkGrant', grant);
        return next();
      }
    }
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
      const scopedDelete =
        c.req.method === 'POST' &&
        pathname === '/trpc/deleteWorktree' &&
        url.search === '' &&
        acceptsSoleWorktreeDelete(c.env);
      const scopedRoute = scopedDelete
        ? 'deleteWorktree'
        : c.req.method === 'GET'
          ? (offersRead ?? scopedRead)
          : null;
      if (mode && mode !== 'legacy-only' && scopedRoute !== null) {
        const decision =
          scopedRoute === 'getSandboxSelectionOptions'
            ? await allocationOffersReaderGate.decide(
                extractBearerToken(authHeader ?? null),
                sessionReaderEnv(c.env),
                scopedRoute,
                promise => executionCtx?.waitUntil(promise)
              )
            : scopedRoute === 'deleteWorktree'
              ? await soleWorktreeDeleteReaderGate.decide(
                  extractBearerToken(authHeader ?? null),
                  sessionReaderEnv(c.env),
                  scopedRoute,
                  promise => executionCtx?.waitUntil(promise)
                )
              : await pendingInteractionsReaderGate.decide(
                  extractBearerToken(authHeader ?? null),
                  sessionReaderEnv(c.env),
                  scopedRoute,
                  promise => executionCtx?.waitUntil(promise)
                );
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
