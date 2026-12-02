import { createMiddleware } from 'hono/factory';
import type { Context, Next } from 'hono';
import { extractBearerToken } from '@kilocode/worker-utils';
import { findKiloUserPepper } from '@kilocode/worker-utils/kilo-token-auth';
import { createUtsUserGate, type UserBearerEnv } from '@kilocode/worker-uts-auth';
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

const pendingInteractionsRead = {
  scope: 'cloud-agent-next:pending-interactions.read',
  requiresSession: true,
  org: 'forbidden',
} as const;

const soleWorktreeDelete = {
  scope: 'cloud-agent-next:worktrees.delete-sole-session',
  requiresSession: true,
  org: 'forbidden',
} as const;

const sessionReaderRoutes = {
  getSession: personalSessionRead,
  getPreparationAttempts: personalSessionRead,
};

const sessionReaderGate = createUtsUserGate({
  audience: 'cloud-agent-next',
  routes: sessionReaderRoutes,
});

const pendingInteractionsReaderGate = createUtsUserGate({
  audience: 'cloud-agent-next',
  routes: { ...sessionReaderRoutes, getPendingInteractions: pendingInteractionsRead },
});

const soleWorktreeDeleteReaderGate = createUtsUserGate({
  audience: 'cloud-agent-next',
  routes: { ...sessionReaderRoutes, deleteWorktree: soleWorktreeDelete },
});

const customerUtsGate = createUtsUserGate({
  audience: 'cloud-agent-next',
  routes: {
    ...sessionReaderRoutes,
    getPendingInteractions: pendingInteractionsRead,
    deleteWorktree: soleWorktreeDelete,
  },
});

function acceptsPendingInteractions(env: HonoContext['Bindings']): boolean {
  return env.UTS_PENDING_INTERACTIONS_READ_ACCEPT === 'true';
}

function acceptsSoleWorktreeDelete(env: HonoContext['Bindings']): boolean {
  return (
    env.UTS_SOLE_WORKTREE_DELETE_ACCEPT === 'true' && env.USER_BEARER_ACCEPT === 'legacy-and-uts'
  );
}

function sessionReaderEnv(env: HonoContext['Bindings']): UserBearerEnv {
  return { mode: env.USER_BEARER_ACCEPT, environment: env.ENVIRONMENT, feed: env.UTS_FEED };
}

export function sessionReaderResourceMetadata(c: Context<HonoContext>) {
  const pending = acceptsPendingInteractions(c.env);
  const soleDelete = acceptsSoleWorktreeDelete(c.env);
  const gate =
    pending && soleDelete
      ? customerUtsGate
      : pending
        ? pendingInteractionsReaderGate
        : soleDelete
          ? soleWorktreeDeleteReaderGate
          : sessionReaderGate;
  const response = gate.metadata(sessionReaderEnv(c.env));
  return response.status === 404 ? c.notFound() : response;
}

function scopedUserRefusal(refusal: Response, procedure: string): Response {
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
      const sessionRead =
        c.req.method !== 'GET'
          ? null
          : pathname === '/trpc/getSession'
            ? 'getSession'
            : pathname === '/trpc/getPreparationAttempts' &&
                c.env.UTS_PREPARATION_READ_ACCEPT === 'true'
              ? 'getPreparationAttempts'
              : pathname === '/trpc/getPendingInteractions' && acceptsPendingInteractions(c.env)
                ? 'getPendingInteractions'
                : null;
      const scopedDelete =
        c.req.method === 'POST' &&
        pathname === '/trpc/deleteWorktree' &&
        url.search === '' &&
        acceptsSoleWorktreeDelete(c.env);
      const scopedPath = scopedDelete ? 'deleteWorktree' : sessionRead;
      if (mode && mode !== 'legacy-only' && scopedPath !== null) {
        const decision = await customerUtsGate.decide(
          extractBearerToken(authHeader ?? null),
          sessionReaderEnv(c.env),
          scopedPath,
          promise => executionCtx?.waitUntil(promise)
        );
        if (decision.kind === 'refused') {
          logger.withFields({ reason: decision.reason }).warn('Scoped user authentication refused');
          return scopedUserRefusal(decision.response, scopedPath);
        }
        if (decision.kind === 'uts') {
          // Keep the current app account check even while a block propagates to the UTS feed.
          const { userId } = decision.caller;
          const account = await findKiloUserPepper(c.env.HYPERDRIVE.connectionString, userId);
          if (!account || account.blocked) {
            return buildTrpcErrorResponse(401, 'Invalid or expired token', scopedPath);
          }
          if (scopedDelete) c.set('utsSoleWorktreeDeleteUserId', userId);
          else c.set('utsSessionReaderUserId', userId);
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
