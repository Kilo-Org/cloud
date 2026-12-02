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

function operationRoute(scope: string, org: 'forbidden' | 'required'): UtsUserRoute {
  return { scope, requiresSession: true, org };
}

/**
 * One route per Cloud Agent control operation, and one for its organization-bound call. The
 * control-token exchange mints exactly one of these scopes per request; a personal token names no
 * organization, an organization-bound one names the request's organization.
 */
const cloudAgentOperationRoutes = {
  'sessions.read': operationRoute('cloud-agent-next:sessions.read', 'forbidden'),
  'sessions.write': operationRoute('cloud-agent-next:sessions.write', 'forbidden'),
  'sessions.terminal': operationRoute('cloud-agent-next:sessions.terminal', 'forbidden'),
  'sessions.preview': operationRoute('cloud-agent-next:sessions.preview', 'forbidden'),
  'sessions.delete': operationRoute('cloud-agent-next:sessions.delete', 'forbidden'),
  'sessions.read.org': operationRoute('cloud-agent-next:sessions.read', 'required'),
  'sessions.write.org': operationRoute('cloud-agent-next:sessions.write', 'required'),
  'sessions.terminal.org': operationRoute('cloud-agent-next:sessions.terminal', 'required'),
  'sessions.preview.org': operationRoute('cloud-agent-next:sessions.preview', 'required'),
  'sessions.delete.org': operationRoute('cloud-agent-next:sessions.delete', 'required'),
} as const satisfies Record<string, UtsUserRoute>;

const cloudAgentOperationGate = createUtsUserGate({
  audience: 'cloud-agent-next',
  routes: cloudAgentOperationRoutes,
});

/**
 * The read procedures a verified UTS identity serves today. Each later operation adds its own
 * procedures here as its handler learns to resolve the caller from the verified identity.
 */
function readOperationOf(
  pathname: string,
  env: HonoContext['Bindings']
): 'sessions.read' | null {
  if (pathname === '/trpc/getSession') return 'sessions.read';
  if (pathname === '/trpc/getPreparationAttempts' && env.UTS_PREPARATION_READ_ACCEPT === 'true') {
    return 'sessions.read';
  }
  return null;
}

const pendingInteractionsReaderGate = createUtsUserGate({
  audience: 'cloud-agent-next',
  routes: {
    getPendingInteractions: {
      scope: 'cloud-agent-next:pending-interactions.read',
      requiresSession: true,
      org: 'forbidden',
    },
  },
});

function sessionReaderEnv(env: HonoContext['Bindings']): UserBearerEnv {
  return { mode: env.USER_BEARER_ACCEPT, environment: env.ENVIRONMENT, feed: env.UTS_FEED };
}

export function sessionReaderResourceMetadata(c: Context<HonoContext>) {
  const gate =
    c.env.UTS_PENDING_INTERACTIONS_READ_ACCEPT === 'true'
      ? pendingInteractionsReaderGate
      : cloudAgentOperationGate;
  const response = gate.metadata(sessionReaderEnv(c.env));
  return response.status === 404 ? c.notFound() : response;
}

function sessionReaderRefusal(refusal: Response, procedure: string | undefined): Response {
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
      const readOperation = readOperationOf(pathname, c.env);
      const pendingInteractionsRead =
        pathname === '/trpc/getPendingInteractions' &&
        c.env.UTS_PENDING_INTERACTIONS_READ_ACCEPT === 'true';
      if (
        mode &&
        mode !== 'legacy-only' &&
        c.req.method === 'GET' &&
        (readOperation !== null || pendingInteractionsRead)
      ) {
        const token = extractBearerToken(authHeader ?? null);
        const env = sessionReaderEnv(c.env);
        const waitUntil = (promise: Promise<unknown>) => executionCtx?.waitUntil(promise);
        const decision =
          readOperation !== null
            ? await cloudAgentOperationGate.decide(token, env, readOperation, waitUntil)
            : await pendingInteractionsReaderGate.decide(
                token,
                env,
                'getPendingInteractions',
                waitUntil
              );
        const refusedProcedure = procedureName ?? undefined;
        if (decision.kind === 'refused') {
          logger
            .withFields({ reason: decision.reason })
            .warn('Session reader authentication refused');
          return sessionReaderRefusal(decision.response, refusedProcedure);
        }
        if (decision.kind === 'uts') {
          // Keep the current app account check even while a block propagates to the UTS feed.
          const { userId } = decision.caller;
          const account = await findKiloUserPepper(c.env.HYPERDRIVE.connectionString, userId);
          if (!account || account.blocked) {
            return buildTrpcErrorResponse(401, 'Invalid or expired token', refusedProcedure);
          }
          c.set('utsSessionReaderUserId', userId);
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
