import {
  closeDeviceSessionsBatch,
  deviceCloseBatchBody,
} from '@kilocode/worker-utils/device-session-close';
import { STS_EVENT_SERVICE_DEVICE_SESSIONS_CLOSE } from '@kilocode/sts-contracts';
import { createInternalServiceReceiver } from '@kilocode/worker-utils/internal-service-receiver';
import { WorkerEntrypoint } from 'cloudflare:workers';
import { Hono } from 'hono';
import { z } from 'zod';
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
  checkUtsSession,
  DeviceSessionCheckError,
  type BearerAuthEnv,
  type BearerAuthStage,
  eventServiceUserGate,
  isFreshUtsFeedHead,
  type UtsSessionCheckResult,
  type UtsSessionMetadata,
  UTS_SESSION_QUERY_PARAMS,
  UTS_SESSION_QUERY_PARAM_NAMES,
} from './auth';
import { TICKET_MINT_BUDGET_MS } from './ticket-mint-budget';
import {
  logSecretUnavailable,
  readEventServiceSecret,
  secretRefusal,
  secretsSourceLabel,
} from './secrets';
import { parseConnectionTicket, signConnectionTicket, verifyConnectionTicket } from './ticket-mac';
import { configureDevLogging, logger, withLogTags } from './util/logger';
import { type ConnectionTicketDO, type TicketMintRequest } from './do/connection-ticket-do';

export { UserSessionDO } from './do/user-session-do';
export { ConnectionTicketDO } from './do/connection-ticket-do';

type Bindings = Env & { STS_ISSUER?: string } & Pick<BearerAuthEnv, 'UTS_FEED'>;

const app = new Hono<{ Bindings: Bindings }>();
const ACCEPTED_WEBSOCKET_PROTOCOL = 'kilo.events.v1';
const CONNECTION_TICKET_TTL_MS = 30_000;
const UNAVAILABLE_RETRY_AFTER_SECONDS = '5';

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
type DurableObjectFailureReason =
  | 'deadline_exceeded'
  | 'do_overloaded'
  | 'do_internal_error'
  | 'do_connection_lost'
  | 'do_reset'
  | 'do_retryable';
type TicketMintReason =
  | DurableObjectFailureReason
  | 'device_session_check_failed'
  | 'auth_unavailable';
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
  | { outcome: TicketMintFailure; stage: TicketMintStage; reason?: TicketMintReason };

const DO_OVERLOADED_PREFIX = 'Durable Object is overloaded.';
const DO_ACCOUNT_OVERLOAD_PREFIX = 'Your account is generating too much load on Durable Objects.';
const DO_INTERNAL_ERROR_PREFIX = 'internal error; reference = ';
const DO_CONNECTION_LOST_MESSAGE = 'Network connection lost.';
const DO_RESET_PREFIXES = [
  'Durable Object reset because its code was updated',
  'Internal error while starting up Durable Object storage caused object to be reset',
  'Internal error in Durable Object storage',
  'Durable Object storage operation exceeded timeout which caused object to be reset',
  'Durable Object exceeded its CPU time limit and was reset.',
  "Durable Object's isolate exceeded its memory limit",
  'A call to blockConcurrencyWhile() in a Durable Object waited for too long.',
];

/** A fixed label for a transient DO failure, never the raw platform text. */
function durableObjectFailureReason(error: unknown): DurableObjectFailureReason {
  if (isDurableObjectRetryDeadline(error)) return 'deadline_exceeded';
  const message =
    typeof error === 'object' &&
    error !== null &&
    'message' in error &&
    typeof error.message === 'string'
      ? error.message
      : '';
  if (message.startsWith(DO_INTERNAL_ERROR_PREFIX)) return 'do_internal_error';
  if (
    (typeof error === 'object' &&
      error !== null &&
      'overloaded' in error &&
      error.overloaded === true) ||
    message.startsWith(DO_OVERLOADED_PREFIX) ||
    message.startsWith(DO_ACCOUNT_OVERLOAD_PREFIX)
  ) {
    return 'do_overloaded';
  }
  if (message === DO_CONNECTION_LOST_MESSAGE) return 'do_connection_lost';
  if (DO_RESET_PREFIXES.some(prefix => message.startsWith(prefix))) return 'do_reset';
  return 'do_retryable';
}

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
  reason?: TicketMintReason;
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
    return c.json({ error: 'Service temporarily unavailable' }, 503, {
      'retry-after': UNAVAILABLE_RETRY_AFTER_SECONDS,
    });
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
 * A ticket is `<signed object id and expiry>.<secret>`, where the signed
 * prefix is HMAC-SHA256 tagged with `NEXTAUTH_SECRET`. The object id comes
 * from `newUniqueId()`: the first use of an `idFromName()` id waits on a
 * worldwide check that no other colo created the same name, and every ticket
 * is a first use. That extra hop is where production mints missed the 8s
 * budget.
 *
 * The mint hop is reported in three parts: a minted ticket, a rejection by the
 * object (a defect or a refusal — retrying answers the same, so the route
 * answers 500), and a transient platform failure (overload, isolate reset,
 * dropped connection) that the route answers as a retryable 503 and the
 * client's reconnect-and-retry clears.
 */
type ConnectionTicketMint =
  | { kind: 'minted'; ticket: string }
  | { kind: 'rejected' }
  | { kind: 'expired' }
  | { kind: 'unavailable'; reason: DurableObjectFailureReason };

async function mintConnectionTicket(
  env: Env,
  userId: string,
  deviceSessionId?: string,
  ctx?: SecretsExecutionContext,
  utsSession?: UtsSessionMetadata
): Promise<ConnectionTicketMint> {
  // Read the signer on every request before allocating an object: a transient STS outage must
  // answer a retryable 503 and never instantiate a Durable Object.
  let signingSecret: string;
  try {
    signingSecret = await readEventServiceSecret(env, 'NEXTAUTH_SECRET', ctx);
  } catch (error) {
    logSecretUnavailable({
      route: 'connect_ticket',
      secret: 'NEXTAUTH_SECRET',
      source: secretsSourceLabel(env),
      reason: secretRefusal(env, 'NEXTAUTH_SECRET', error),
    });
    throw error;
  }
  if (signingSecret === '') {
    logSecretUnavailable({
      route: 'connect_ticket',
      secret: 'NEXTAUTH_SECRET',
      source: secretsSourceLabel(env),
      reason: 'empty',
    });
    return { kind: 'rejected' };
  }
  const now = Date.now();
  if (utsSession && (utsSession.sub !== userId || utsSession.expiresAt * 1000 <= now)) {
    return { kind: 'expired' };
  }
  const expiresAt = utsSession
    ? Math.min(now + CONNECTION_TICKET_TTL_MS, utsSession.expiresAt * 1000)
    : now + CONNECTION_TICKET_TTL_MS;
  const body = {
    userId,
    ...(deviceSessionId ? { deviceSessionId } : {}),
    ...(utsSession ? { session: utsSession } : {}),
    secret: crypto.randomUUID(),
    expiresAt,
  } satisfies TicketMintRequest;
  try {
    const id = env.CONNECTION_TICKET_DO.newUniqueId();
    const accepted = await env.CONNECTION_TICKET_DO.get(id).mint(body);
    if (!accepted) return { kind: utsSession ? 'expired' : 'rejected' };
    const prefix = await signConnectionTicket(signingSecret, id.toString(), body.expiresAt);
    return { kind: 'minted', ticket: `${prefix}.${body.secret}` };
  } catch (error) {
    if (isTransientDurableObjectFailure(error) || isDurableObjectRetryDeadline(error)) {
      return { kind: 'unavailable', reason: durableObjectFailureReason(error) };
    }
    return { kind: 'rejected' };
  }
}

type ConnectionTicketConsume =
  | {
      kind: 'ok';
      userId: string;
      deviceSessionId?: string;
      session?: UtsSessionMetadata;
    }
  | { kind: 'invalid' }
  | { kind: 'secret_unavailable' }
  | { kind: 'unavailable'; reason: DurableObjectFailureReason };

async function consumeConnectionTicket(
  env: Env,
  ticket: string,
  ctx?: SecretsExecutionContext
): Promise<ConnectionTicketConsume> {
  const parsed = parseConnectionTicket(ticket);
  if (!parsed || parsed.expiresAt <= Date.now()) return { kind: 'invalid' };
  let signingSecret: string;
  try {
    signingSecret = await readEventServiceSecret(env, 'NEXTAUTH_SECRET', ctx);
  } catch (error) {
    logSecretUnavailable({
      route: 'connect',
      secret: 'NEXTAUTH_SECRET',
      source: secretsSourceLabel(env),
      reason: secretRefusal(env, 'NEXTAUTH_SECRET', error),
    });
    if (error instanceof SecretUnavailableError && error.reason === 'unavailable') {
      return { kind: 'secret_unavailable' };
    }
    throw error;
  }
  if (signingSecret === '') {
    logSecretUnavailable({
      route: 'connect',
      secret: 'NEXTAUTH_SECRET',
      source: secretsSourceLabel(env),
      reason: 'empty',
    });
    throw new Error('NEXTAUTH_SECRET is not configured');
  }
  if (!(await verifyConnectionTicket(signingSecret, parsed))) return { kind: 'invalid' };
  const { objectId, secret } = parsed;
  let stub: DurableObjectStub<ConnectionTicketDO>;
  try {
    stub = env.CONNECTION_TICKET_DO.get(env.CONNECTION_TICKET_DO.idFromString(objectId));
  } catch {
    return { kind: 'invalid' };
  }
  try {
    const consumed = await stub.consume(secret);
    return consumed ? { kind: 'ok', ...consumed } : { kind: 'invalid' };
  } catch (error) {
    if (isTransientDurableObjectFailure(error) || isDurableObjectRetryDeadline(error)) {
      return { kind: 'unavailable', reason: durableObjectFailureReason(error) };
    }
    throw error;
  }
}

/**
 * Authenticate the bearer and mint the ticket under one deadline. Authentication
 * (the legacy JWT and pepper read, or the UTS verification with its key-set and
 * revocation-feed reads and then the account lookup) and the mint share the
 * same budget, so a stalled hop in any of them resolves the route with
 * `timeout` with the stage still in flight. Deadline expiry, transient DO
 * failures, device-session check failures, and unavailable auth secrets
 * (`SecretUnavailableError` with reason `unavailable`) return retryable 503
 * responses; other authentication exceptions and rejected mints remain 500. A
 * refused UTS bearer answers the gate's own response without changing its headers.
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

      if (auth.utsSession && auth.utsSession.expiresAt * 1000 <= Date.now()) {
        return { outcome: 'unauthorized' } satisfies TicketMintResult;
      }

      progress.stage = 'do_mint';
      const minted = await mintConnectionTicket(
        env,
        auth.userId,
        auth.deviceSessionId,
        ctx,
        auth.utsSession
      );
      if (minted.kind === 'unavailable') {
        return {
          outcome: 'mint_unavailable',
          stage: progress.stage,
          reason: minted.reason,
        } satisfies TicketMintResult;
      }
      if (minted.kind === 'expired') {
        return { outcome: 'unauthorized' } satisfies TicketMintResult;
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
      return { outcome: 'timeout', stage: progress.stage, reason: 'deadline_exceeded' };
    }
    const stage = progress.stage;
    if (err instanceof DeviceSessionCheckError) {
      return {
        outcome: 'device_session_check_failed',
        stage,
        reason: 'device_session_check_failed',
      };
    }
    if (err instanceof SecretUnavailableError && err.reason === 'unavailable') {
      return { outcome: 'auth_unavailable', stage, reason: 'auth_unavailable' };
    }
    return { outcome: stage === 'do_mint' ? 'mint_rejected' : 'auth_failed', stage };
  }
}

app.post('/connect-ticket', async c => {
  const startedAt = Date.now();
  const token = extractBearerToken(c.req.header('authorization'));
  const result = await authenticateAndMintTicket(c.env, token, requestContext(c));

  let response: Response;
  let status: number;
  let stage: TicketMintStage | undefined;
  let budget: RequestDurationLine['budget'];
  let reason: TicketMintReason | undefined;

  switch (result.outcome) {
    case 'refused':
      logger.debug('connect-ticket: bearer refused');
      response = result.response;
      status = result.response.status;
      stage = result.stage;
      break;
    case 'unauthorized':
      logger.debug('connect-ticket: unauthorized');
      status = 401;
      response = c.json({ error: 'Unauthorized' }, 401);
      break;
    case 'ok':
      logger.setTags({ userId: result.userId });
      logger.debug('connect-ticket: minted');
      status = 200;
      response = c.json({ ticket: result.ticket } satisfies ConnectTicketResponse);
      break;
    default: {
      // A deadline expiry means a hop never answered, a transient platform
      // failure means the platform dropped it, a device-session check can fail
      // transiently, and an unavailable auth secret means the verifier could
      // not read its credentials: the mint is unknown or a dependency is
      // temporarily unavailable, not a defect here, so all answer the retryable
      // 503 status with Retry-After and the client's reconnect-and-retry path
      // owns them. The remaining failures stay 500: rejected mints and
      // unclassified authentication exceptions (e.g. a legacy auth lookup
      // error, an empty signing secret, or a permanently unavailable secret)
      // are not retryable dependency outages.
      switch (result.outcome) {
        case 'timeout':
          reason = result.reason ?? 'deadline_exceeded';
          budget = 'event_service_ticket_mint';
          break;
        case 'mint_unavailable':
          reason = result.reason ?? 'do_retryable';
          break;
        case 'device_session_check_failed':
          reason = result.reason ?? 'device_session_check_failed';
          break;
        case 'auth_unavailable':
          reason = result.reason ?? 'auth_unavailable';
          break;
        default:
          break;
      }
      const retryable = reason !== undefined;
      status = retryable ? 503 : 500;
      stage = result.stage;
      response = retryable
        ? c.json({ error: 'Ticket mint failed' }, 503, {
            'retry-after': UNAVAILABLE_RETRY_AFTER_SECONDS,
          })
        : c.json({ error: 'Ticket mint failed' }, 500);
    }
  }

  logRequestDuration({
    route: '/connect-ticket',
    method: c.req.method,
    status,
    durationMs: Date.now() - startedAt,
    outcome: result.outcome,
    ...(stage !== undefined && { stage }),
    ...(budget !== undefined && { budget }),
    ...(reason !== undefined && { reason }),
  });

  return response;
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

  const consumed = await consumeConnectionTicket(c.env, query.data.ticket, requestContext(c));
  if (consumed.kind === 'secret_unavailable') {
    return c.json({ error: 'Service temporarily unavailable' }, 503, {
      'retry-after': UNAVAILABLE_RETRY_AFTER_SECONDS,
    });
  }
  if (consumed.kind === 'unavailable') {
    console.error(
      JSON.stringify({
        event: 'ticket_do_unavailable',
        receiver: 'event-service',
        stage: 'ticket_consume',
        reason: consumed.reason,
      })
    );
    return c.json({ error: 'Service temporarily unavailable' }, 503, {
      'retry-after': UNAVAILABLE_RETRY_AFTER_SECONDS,
    });
  }
  if (consumed.kind === 'invalid') {
    logger.debug('connect: ticket consume failed');
    return c.json({ error: 'Unauthorized' }, 401);
  }
  const { userId, deviceSessionId, session } = consumed;
  logger.setTags({ userId });
  logger.debug('connect: websocket upgrade', { userId });

  let verifiedUts: { session: UtsSessionMetadata; feedHeadAt: number } | undefined;
  if (session) {
    if (session.sub !== userId || session.expiresAt * 1000 <= Date.now()) {
      logger.debug('connect: uts session expired or subject mismatch');
      return c.json({ error: 'Unauthorized' }, 401);
    }
    const ctx = requestContext(c);
    let checked: UtsSessionCheckResult;
    try {
      checked = await checkUtsSession(session, c.env as BearerAuthEnv, {
        feed: 'refresh',
        waitUntil: work => {
          ctx?.waitUntil(work);
        },
      });
    } catch {
      return c.json({ error: 'Service temporarily unavailable' }, 503, {
        'retry-after': UNAVAILABLE_RETRY_AFTER_SECONDS,
      });
    }
    if (!checked.ok) {
      if (checked.status === 503) {
        return c.json({ error: 'Service temporarily unavailable' }, 503, {
          'retry-after': String(
            checked.retryAfterSeconds ?? Number(UNAVAILABLE_RETRY_AFTER_SECONDS)
          ),
        });
      }
      logger.debug('connect: uts session revoked', { reason: checked.reason });
      return c.json({ error: 'Unauthorized' }, 401);
    }
    if (checked.feedHeadAt === undefined || !isFreshUtsFeedHead(checked.feedHeadAt, Date.now())) {
      return c.json({ error: 'Service temporarily unavailable' }, 503, {
        'retry-after': UNAVAILABLE_RETRY_AFTER_SECONDS,
      });
    }
    verifiedUts = { session, feedHeadAt: checked.feedHeadAt };
  }

  const doId = c.env.USER_SESSION_DO.idFromName(userId);
  const stub = c.env.USER_SESSION_DO.get(doId);
  const shouldEchoProtocol = acceptsWebSocketProtocol(c.req.header('Sec-WebSocket-Protocol'));

  const upstreamUrl = new URL(c.req.raw.url);
  upstreamUrl.searchParams.delete('deviceSessionId');
  for (const name of UTS_SESSION_QUERY_PARAM_NAMES) {
    upstreamUrl.searchParams.delete(name);
  }
  if (deviceSessionId) {
    upstreamUrl.searchParams.set('deviceSessionId', deviceSessionId);
  }
  if (verifiedUts) {
    upstreamUrl.searchParams.set(UTS_SESSION_QUERY_PARAMS.sub, verifiedUts.session.sub);
    upstreamUrl.searchParams.set(UTS_SESSION_QUERY_PARAMS.sid, verifiedUts.session.sid);
    upstreamUrl.searchParams.set(
      UTS_SESSION_QUERY_PARAMS.issuedAt,
      String(verifiedUts.session.issuedAt)
    );
    upstreamUrl.searchParams.set(
      UTS_SESSION_QUERY_PARAMS.expiresAt,
      String(verifiedUts.session.expiresAt)
    );
    if (verifiedUts.session.kid !== undefined) {
      upstreamUrl.searchParams.set(UTS_SESSION_QUERY_PARAMS.kid, verifiedUts.session.kid);
    }
    upstreamUrl.searchParams.set(
      UTS_SESSION_QUERY_PARAMS.feedHeadAt,
      String(verifiedUts.feedHeadAt)
    );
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
      return c.json({ error: 'Service temporarily unavailable' }, 503, {
        'retry-after': UNAVAILABLE_RETRY_AFTER_SECONDS,
      });
    }
    throw error;
  }

  const responseHeaders = new Headers(response.headers);
  if (shouldEchoProtocol && response.status === 101) {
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
    return c.json({ error: 'Service temporarily unavailable' }, 503, {
      'retry-after': UNAVAILABLE_RETRY_AFTER_SECONDS,
    });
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
