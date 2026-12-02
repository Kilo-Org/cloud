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
import {
  PERSONAL_ENVIRONMENT_BUILD_READ_PATHS,
  PERSONAL_ENVIRONMENT_BUILD_READ_SCOPE,
} from '../environment-build/personal-read.js';

const personalSessionRead = {
  scope: 'cloud-agent-next:sessions.read',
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

const pendingInteractionsReaderRoutes = {
  ...sessionReaderRoutes,
  getPendingInteractions: {
    scope: 'cloud-agent-next:pending-interactions.read',
    requiresSession: true,
    org: 'forbidden',
  },
} as const;
const pendingInteractionsReaderGate = createUtsUserGate({
  audience: 'cloud-agent-next',
  routes: pendingInteractionsReaderRoutes,
});

const personalEnvironmentBuildRead = {
  scope: PERSONAL_ENVIRONMENT_BUILD_READ_SCOPE,
  requiresSession: true,
  org: 'forbidden',
} as const;
const environmentBuildReaderRoutes = {
  getEnvironmentBuildStatus: personalEnvironmentBuildRead,
  getEnvironmentBuildLogs: personalEnvironmentBuildRead,
};
const environmentBuildReaderGate = createUtsUserGate({
  audience: 'cloud-agent-next',
  routes: { ...sessionReaderRoutes, ...environmentBuildReaderRoutes },
});
const scopedReaderGate = createUtsUserGate({
  audience: 'cloud-agent-next',
  routes: { ...pendingInteractionsReaderRoutes, ...environmentBuildReaderRoutes },
});

function sessionReaderEnv(env: HonoContext['Bindings']): UserBearerEnv {
  return { mode: env.USER_BEARER_ACCEPT, environment: env.ENVIRONMENT, feed: env.UTS_FEED };
}

export function sessionReaderResourceMetadata(c: Context<HonoContext>) {
  const pending = c.env.UTS_PENDING_INTERACTIONS_READ_ACCEPT === 'true';
  const gate =
    c.env.UTS_ENVIRONMENT_BUILD_READ_ACCEPT === 'true'
      ? pending
        ? scopedReaderGate
        : environmentBuildReaderGate
      : pending
        ? pendingInteractionsReaderGate
        : sessionReaderGate;
  const response = gate.metadata(sessionReaderEnv(c.env));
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
    const pathname = new URL(c.req.url).pathname;
    const procedureName = extractProcedureName(pathname);
    const cloudAgentAuthorityAllowed =
      procedureName === 'prepareSession' ||
      (procedureName !== null && isCloudAgentManagementPath(procedureName));
    let result: Awaited<ReturnType<typeof validateKiloToken>>;
    try {
      const mode = c.env.USER_BEARER_ACCEPT;
      // Only these exact, single GET paths may carry a scoped user identity into tRPC.
      const sessionRead =
        pathname === '/trpc/getSession'
          ? 'getSession'
          : pathname === '/trpc/getPreparationAttempts' &&
              c.env.UTS_PREPARATION_READ_ACCEPT === 'true'
            ? 'getPreparationAttempts'
            : null;
      const environmentBuildRead =
        c.env.UTS_ENVIRONMENT_BUILD_READ_ACCEPT === 'true'
          ? PERSONAL_ENVIRONMENT_BUILD_READ_PATHS[pathname]
          : undefined;
      const scopedRead =
        environmentBuildRead ??
        (pathname === '/trpc/getPendingInteractions' &&
        c.env.UTS_PENDING_INTERACTIONS_READ_ACCEPT === 'true'
          ? 'getPendingInteractions'
          : sessionRead);
      if (mode && mode !== 'legacy-only' && c.req.method === 'GET' && scopedRead !== null) {
        const decision = await scopedReaderGate.decide(
          extractBearerToken(authHeader ?? null),
          sessionReaderEnv(c.env),
          scopedRead,
          promise => executionCtx?.waitUntil(promise)
        );
        if (decision.kind === 'refused') {
          logger
            .withFields({ reason: decision.reason })
            .warn('Session reader authentication refused');
          return sessionReaderRefusal(decision.response, scopedRead);
        }
        if (decision.kind === 'uts') {
          // Keep the current app account check even while a block propagates to the UTS feed.
          const { userId } = decision.caller;
          const account = await findKiloUserPepper(c.env.HYPERDRIVE.connectionString, userId);
          if (!account || account.blocked) {
            return buildTrpcErrorResponse(401, 'Invalid or expired token', scopedRead);
          }
          if (environmentBuildRead === undefined) c.set('utsSessionReaderUserId', userId);
          else c.set('utsEnvironmentBuildReadUserId', userId);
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
