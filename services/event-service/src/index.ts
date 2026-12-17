import {
  closeDeviceSessionsBatch,
  deviceCloseBatchBody,
} from '@kilocode/worker-utils/device-session-close';
import { STS_EVENT_SERVICE_DEVICE_SESSIONS_CLOSE } from '@kilocode/sts-contracts';
import { createInternalServiceReceiver } from '@kilocode/worker-utils/internal-service-receiver';
import { WorkerEntrypoint } from 'cloudflare:workers';
import { Hono } from 'hono';
import { z } from 'zod';
import { findActiveDeviceSession } from '@kilocode/worker-utils/device-session-auth';
import { cors } from 'hono/cors';
import { useWorkersLogger } from 'workers-tagged-logger';
import type { MiddlewareHandler } from 'hono';
import type { ConnectTicketResponse } from '@kilocode/event-service';
import { SecretUnavailableError, type SecretsExecutionContext } from '@kilocode/secrets-client';
import {
  connectTicketQuerySchema,
  RequestDeadlineError,
  withDeadline,
} from '@kilocode/event-service';
import {
  extractBearerToken,
  isDurableObjectRetryDeadline,
  isTransientDurableObjectFailure,
} from '@kilocode/worker-utils';
import {
  authenticateBearer,
  DeviceSessionCheckError,
  type BearerAuthEnv,
  type BearerAuthStage,
  eventServiceUserGate,
} from './auth';
import { TICKET_MINT_BUDGET_MS } from './ticket-mint-budget';
import { configureDevLogging, logger, withLogTags } from './util/logger';
import { type TicketMintRequest } from './do/connection-ticket-do';

export { UserSessionDO } from './do/user-session-do';
export { ConnectionTicketDO } from './do/connection-ticket-do';

type Bindings = Env & { STS_ISSUER?: string } & Pick<BearerAuthEnv, 'UTS_FEED'>;

const app = new Hono<{ Bindings: Bindings }>();
const ACCEPTED_WEBSOCKET_PROTOCOL = 'kilo.events.v1';
const CONNECTION_TICKET_TTL_MS = 30_000;

/**
 * Hono's `executionCtx` getter throws outside a request context, which is how unit tests call the
 * routes. A missing context only costs the `waitUntil` keep-alive for a bundle revalidation; it
 * never changes which secret a read returns.
 */
function requestContext(c: {
  executionCtx: SecretsExecutionContext;
}): SecretsExecutionContext | undefined {
  try {
    return c.executionCtx;
  } catch {
    return undefined;
  }
}

type TicketMintStage = BearerAuthStage | 'do_mint';
type TicketMintFailure =
  | 'device_session_check_failed'
  | 'auth_failed'
  | 'auth_unavailable'
  | 'mint_rejected'
  | 'mint_unavailable'
  | 'timeout';

type TicketMintResult =
  | { outcome: 'ok'; ticket: string; userId: string }
  | { outcome: 'unauthorized' }
  | { outcome: 'refused'; response: Response; stage: TicketMintStage }
  | { outcome: TicketMintFailure; stage: TicketMintStage };

/**
 * One allow-listed line per request, emitted with `console.log` rather than
 * the tagged logger on purpose: the request's async context carries a `userId`
 * tag, and a duration line must never carry a user id — or a query string, an
 * `Authorization` header, a token, a raw error, or a request body.
 */
type RequestDurationLine = {
  route: string;
  method: string;
  status: number;
  durationMs: number;
  outcome: TicketMintResult['outcome'];
  stage?: TicketMintStage;
  budget?: 'event_service_ticket_mint';
};

function logRequestDuration(line: RequestDurationLine): void {
  console.log(JSON.stringify(line));
}

/**
 * Report an uncaught request failure with fixed labels only. Hono's default
 * handler printed the raw error, and our `onError` replaces it; keep the error
 * class and route pattern so defects stay observable without leaking request
 * data or raw error text.
 */
function logUnhandledRequestFailure(
  error: unknown,
  request: { method: string; routePath: string }
): void {
  console.error(
    JSON.stringify({
      event: 'unhandled_request_error',
      method: request.method,
      route: request.routePath || 'unknown',
      errorClass: error instanceof Error ? error.name : typeof error,
    })
  );
}
const ALLOWED_BROWSER_ORIGINS = ['https://kilo.ai', 'https://app.kilo.ai', 'http://localhost:3000'];
const LOCALHOST_ORIGIN = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/;

function allowedOrigin(origin: string, env: { WORKER_ENV?: string }): string | null {
  if (ALLOWED_BROWSER_ORIGINS.includes(origin)) return origin;
  if (env.WORKER_ENV === 'development' && LOCALHOST_ORIGIN.test(origin)) return origin;
  return null;
}

app.use(
  '/connect/*',
  cors({ origin: (origin, c) => allowedOrigin(origin, c.env as Pick<Env, 'WORKER_ENV'>) })
);
app.use(
  '/connect-ticket',
  cors({
    origin: (origin, c) => allowedOrigin(origin, c.env as Pick<Env, 'WORKER_ENV'>),
    allowMethods: ['POST', 'OPTIONS'],
    allowHeaders: ['Authorization'],
  })
);

// ── Structured logging context ──────────────────────────────────────────
app.use('*', useWorkersLogger('event-service') as unknown as MiddlewareHandler);
// Enable debug logs for the request only in local dev (WORKER_ENV === 'development').
app.use('*', async (c, next) => {
  configureDevLogging(c.env);
  await next();
});

const deviceSessionCloseRoute = {
  label: 'device_session_close',
  scope: STS_EVENT_SERVICE_DEVICE_SESSIONS_CLOSE.scope,
  workloads: ['web'],
  legacyHeader: 'X-Internal-Secret',
};
const deviceSessionCloseReceiver = createInternalServiceReceiver({
  receiver: 'event-service',
  audience: STS_EVENT_SERVICE_DEVICE_SESSIONS_CLOSE.audience,
  resourcePath: '/internal',
  routes: [deviceSessionCloseRoute],
});
const deviceSessionCloseSchema = z.union([
  deviceCloseBatchBody,
  z.object({
    userId: z.string().min(1),
    deviceSessionId: z.uuid().optional(),
    userIds: z.never().optional(),
  }),
]);

app.get(
  deviceSessionCloseReceiver.metadataPath,
  c => deviceSessionCloseReceiver.stsProtectedResourceMetadata(c.env) ?? c.notFound()
);

app.post('/internal/device-session/revoke', async c => {
  const ctx = requestContext(c);
  const refusal = await deviceSessionCloseReceiver.admitSts(
    c.req.raw,
    c.env,
    deviceSessionCloseRoute,
    { waitUntil: promise => ctx?.waitUntil(promise) }
  );
  if (refusal) return refusal;

  const parsed = deviceSessionCloseSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) {
    console.warn(
      JSON.stringify({ event: 'device_session_close_invalid_request', receiver: 'event-service' })
    );
    return c.json({ error: 'Invalid request' }, 400);
  }

  if (parsed.data.userIds) {
    return c.json(
      await closeDeviceSessionsBatch('event-service', parsed.data.userIds, async userId =>
        c.env.USER_SESSION_DO.get(c.env.USER_SESSION_DO.idFromName(userId)).closeAllSockets()
      )
    );
  }
  const { userId, deviceSessionId } = parsed.data;
  try {
    const stub = c.env.USER_SESSION_DO.get(c.env.USER_SESSION_DO.idFromName(userId));
    if (deviceSessionId) await stub.closeDeviceSockets(deviceSessionId);
    else await stub.closeAllSockets();
  } catch (error) {
    console.error(
      JSON.stringify({
        event: 'device_session_close_failed',
        receiver: 'event-service',
        mode: deviceSessionId ? 'device' : 'all',
        errorClass: error instanceof Error ? error.name : typeof error,
      })
    );
    return c.json({ error: 'Service temporarily unavailable' }, 503);
  }
  return c.body(null, 204);
});

app.get('/health', c => c.json({ ok: true }));

// RFC 9728 metadata that every UTS 401 challenge names; 404 while the verifier is unconfigured.
app.get('/.well-known/oauth-protected-resource', c =>
  eventServiceUserGate.metadata({ environment: c.env.WORKER_ENV, feed: c.env.UTS_FEED })
);

function acceptsWebSocketProtocol(header: string | undefined): boolean {
  if (!header) return false;
  for (const raw of header.split(',')) {
    if (raw.trim() === ACCEPTED_WEBSOCKET_PROTOCOL) return true;
  }
  return false;
}

/**
 * A ticket is `<object id>.<secret>`. The object id comes from `newUniqueId()`:
 * the first use of an `idFromName()` id waits on a worldwide check that no
 * other colo created the same name, and every ticket is a first use. That
 * extra hop is where production mints missed the 8s budget.
 *
 * The mint hop is reported in three parts: a minted ticket, a rejection by the
 * object (a defect or a refusal — retrying answers the same), and a transient
 * platform failure (overload, isolate reset, dropped connection) that the
 * client's reconnect-and-retry clears.
 */
type ConnectionTicketMint =
  | { kind: 'minted'; ticket: string }
  | { kind: 'rejected' }
  | { kind: 'unavailable' };

async function mintConnectionTicket(
  env: Env,
  userId: string,
  deviceSessionId?: string
): Promise<ConnectionTicketMint> {
  const id = env.CONNECTION_TICKET_DO.newUniqueId();
  const body = {
    userId,
    ...(deviceSessionId ? { deviceSessionId } : {}),
    secret: crypto.randomUUID(),
    expiresAt: Date.now() + CONNECTION_TICKET_TTL_MS,
  } satisfies TicketMintRequest;
  try {
    await env.CONNECTION_TICKET_DO.get(id).mint(body);
    return { kind: 'minted', ticket: `${id.toString()}.${body.secret}` };
  } catch (error) {
    if (isTransientDurableObjectFailure(error) || isDurableObjectRetryDeadline(error)) {
      return { kind: 'unavailable' };
    }
    return { kind: 'rejected' };
  }
}

async function consumeConnectionTicket(
  env: Env,
  ticket: string
): Promise<{ userId: string; deviceSessionId?: string } | null> {
  const [objectId, secret, ...rest] = ticket.split('.');
  if (!objectId || !secret || rest.length > 0) return null;
  try {
    const stub = env.CONNECTION_TICKET_DO.get(env.CONNECTION_TICKET_DO.idFromString(objectId));
    return (await stub.consume(secret)) ?? null;
  } catch {
    return null;
  }
}

/**
 * Authenticate the bearer and mint the ticket under one deadline. Authentication
 * (the legacy JWT and pepper read, or the UTS verification with its key-set and
 * revocation-feed reads and then the account lookup) and the mint share the
 * same budget, so a stalled hop in any of them resolves the route with
 * `timeout` with the stage still in flight. Authentication exceptions and
 * rejected mints remain 500; transient DO failures remain 503. A refused
 * UTS bearer answers the gate's own response without changing its headers.
 */
async function authenticateAndMintTicket(
  env: Bindings,
  token: string | null,
  ctx?: SecretsExecutionContext
): Promise<TicketMintResult> {
  const progress: { stage: TicketMintStage } = { stage: 'bearer_gate' };
  try {
    return await withDeadline(TICKET_MINT_BUDGET_MS, async () => {
      const auth = await authenticateBearer(token, env, {
        ...(ctx !== undefined && { ctx }),
        onStage(stage) {
          progress.stage = stage;
        },
      });
      if (auth.outcome === 'refused') {
        return {
          outcome: 'refused',
          response: auth.response,
          stage: progress.stage,
        } satisfies TicketMintResult;
      }
      if (auth.outcome === 'unauthorized') {
        return { outcome: 'unauthorized' } satisfies TicketMintResult;
      }

      progress.stage = 'do_mint';
      const minted = await mintConnectionTicket(env, auth.userId, auth.deviceSessionId);
      if (minted.kind === 'unavailable') {
        return { outcome: 'mint_unavailable', stage: progress.stage } satisfies TicketMintResult;
      }
      if (minted.kind === 'rejected') {
        return { outcome: 'mint_rejected', stage: progress.stage } satisfies TicketMintResult;
      }

      return {
        outcome: 'ok',
        ticket: minted.ticket,
        userId: auth.userId,
      } satisfies TicketMintResult;
    });
  } catch (err) {
    if (err instanceof RequestDeadlineError) {
      return { outcome: 'timeout', stage: progress.stage };
    }
    const stage = progress.stage;
    if (err instanceof DeviceSessionCheckError)
      return { outcome: 'device_session_check_failed', stage };
    if (err instanceof SecretUnavailableError && err.reason === 'unavailable')
      return { outcome: 'auth_unavailable', stage };
    return { outcome: stage === 'do_mint' ? 'mint_rejected' : 'auth_failed', stage };
  }
}

app.post('/connect-ticket', async c => {
  const startedAt = Date.now();
  const token = extractBearerToken(c.req.header('authorization'));
  const result = await authenticateAndMintTicket(c.env, token, requestContext(c));

  if (result.outcome === 'refused') {
    logger.debug('connect-ticket: bearer refused');
    logRequestDuration({
      route: '/connect-ticket',
      method: c.req.method,
      status: result.response.status,
      durationMs: Date.now() - startedAt,
      outcome: result.outcome,
      stage: result.stage,
    });
    return result.response;
  }

  if (result.outcome === 'unauthorized') {
    logger.debug('connect-ticket: unauthorized');
    logRequestDuration({
      route: '/connect-ticket',
      method: c.req.method,
      status: 401,
      durationMs: Date.now() - startedAt,
      outcome: result.outcome,
    });
    return c.json({ error: 'Unauthorized' }, 401);
  }

  if (result.outcome !== 'ok') {
    // A deadline expiry means a hop never answered, and a transient platform
    // failure means the platform dropped it: the mint is unknown, not broken
    // here, so both answer the retryable status and the client's
    // reconnect-and-retry path owns it. A rejected mint stays 500 — the
    // Durable Object did answer, and it answered with an error.
    const status =
      result.outcome === 'timeout' ||
      result.outcome === 'mint_unavailable' ||
      result.outcome === 'device_session_check_failed' ||
      result.outcome === 'auth_unavailable'
        ? 503
        : 500;
    logRequestDuration({
      route: '/connect-ticket',
      method: c.req.method,
      status,
      durationMs: Date.now() - startedAt,
      outcome: result.outcome,
      stage: result.stage,
      ...(result.outcome === 'timeout' && { budget: 'event_service_ticket_mint' }),
    });
    return c.json({ error: 'Ticket mint failed' }, status);
  }

  logger.setTags({ userId: result.userId });
  logger.debug('connect-ticket: minted');

  logRequestDuration({
    route: '/connect-ticket',
    method: c.req.method,
    status: 200,
    durationMs: Date.now() - startedAt,
    outcome: result.outcome,
  });

  const response = { ticket: result.ticket } satisfies ConnectTicketResponse;
  return c.json(response);
});

app.get('/connect', async c => {
  if (c.req.header('Upgrade') !== 'websocket') {
    logger.debug('connect: expected websocket upgrade');
    return c.json({ error: 'Expected WebSocket upgrade' }, 426);
  }

  const query = connectTicketQuerySchema.safeParse({ ticket: c.req.query('ticket') });
  if (!query.success) {
    logger.debug('connect: missing ticket');
    return c.json({ error: 'Unauthorized' }, 401);
  }

  const consumed = await consumeConnectionTicket(c.env, query.data.ticket);
  if (!consumed) {
    logger.debug('connect: ticket consume failed');
    return c.json({ error: 'Unauthorized' }, 401);
  }
  const { userId, deviceSessionId } = consumed;
  if (deviceSessionId) {
    let active: boolean;
    try {
      active = await findActiveDeviceSession(
        c.env.HYPERDRIVE.connectionString,
        deviceSessionId,
        userId
      );
    } catch {
      console.error(
        JSON.stringify({
          event: 'device_session_check_failed',
          receiver: 'event-service',
          stage: 'ticket_redeem',
        })
      );
      return c.json({ error: 'Service temporarily unavailable' }, 503);
    }
    if (!active) {
      console.warn(
        JSON.stringify({
          event: 'device_session_revoked',
          receiver: 'event-service',
          stage: 'ticket_redeem',
        })
      );
      return c.json({ error: 'Unauthorized' }, 401);
    }
  }
  logger.setTags({ userId });
  logger.debug('connect: websocket upgrade', { userId });

  const doId = c.env.USER_SESSION_DO.idFromName(userId);
  const stub = c.env.USER_SESSION_DO.get(doId);
  const shouldEchoProtocol = acceptsWebSocketProtocol(c.req.header('Sec-WebSocket-Protocol'));

  const upstreamUrl = new URL(c.req.raw.url);
  upstreamUrl.searchParams.delete('deviceSessionId');
  if (deviceSessionId) {
    upstreamUrl.searchParams.set('deviceSessionId', deviceSessionId);
  }
  const upstreamHeaders = new Headers(c.req.raw.headers);
  if (shouldEchoProtocol) {
    upstreamHeaders.set('Sec-WebSocket-Protocol', ACCEPTED_WEBSOCKET_PROTOCOL);
  } else {
    upstreamHeaders.delete('Sec-WebSocket-Protocol');
  }
  const upstreamRequest = new Request(upstreamUrl.toString(), {
    method: c.req.raw.method,
    headers: upstreamHeaders,
  });
  let response: Response;
  try {
    response = await stub.fetch(upstreamRequest);
  } catch (error) {
    if (isTransientDurableObjectFailure(error) || isDurableObjectRetryDeadline(error)) {
      console.error(
        JSON.stringify({
          event: 'session_do_unavailable',
          receiver: 'event-service',
          stage: 'ticket_redeem',
          errorClass: error instanceof Error ? error.name : typeof error,
        })
      );
      return c.json({ error: 'Service temporarily unavailable' }, 503);
    }
    throw error;
  }

  const responseHeaders = new Headers(response.headers);
  if (shouldEchoProtocol) {
    responseHeaders.set('Sec-WebSocket-Protocol', ACCEPTED_WEBSOCKET_PROTOCOL);
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers: responseHeaders,
    webSocket: response.webSocket,
  });
});

app.onError((err, c) => {
  logUnhandledRequestFailure(err, { method: c.req.method, routePath: c.req.routePath });
  if (isTransientDurableObjectFailure(err) || isDurableObjectRetryDeadline(err)) {
    return c.json({ error: 'Service temporarily unavailable' }, 503);
  }
  return c.json({ error: 'Internal server error' }, 500);
});

export default class extends WorkerEntrypoint<Env> {
  async fetch(request: Request): Promise<Response> {
    return app.fetch(request, this.env, this.ctx);
  }

  // Generic over the event-name type so domain packages (e.g. kilo-chat) can
  // constrain their own producer bindings to a known event-name union while
  // event-service itself stays domain-agnostic.
  async pushEvent<Name extends string>(
    userId: string,
    context: string,
    event: Name,
    payload: unknown
  ): Promise<boolean> {
    return withLogTags({ source: 'event-service.pushEvent' }, async () => {
      configureDevLogging(this.env);
      logger.setTags({ userId, context, event });
      logger.debug('pushEvent: received');
      const stub = this.env.USER_SESSION_DO.get(this.env.USER_SESSION_DO.idFromName(userId));
      const delivered = await stub.pushEvent(context, event, payload);
      logger.debug('pushEvent: delivered', { delivered });
      return delivered;
    });
  }

  async isUserInContext(userId: string, context: string): Promise<boolean> {
    return withLogTags({ source: 'event-service.isUserInContext' }, async () => {
      configureDevLogging(this.env);
      logger.setTags({ userId, context });
      const stub = this.env.USER_SESSION_DO.get(this.env.USER_SESSION_DO.idFromName(userId));
      const present = await stub.hasContext(context);
      logger.debug('isUserInContext', { present });
      return present;
    });
  }
}
