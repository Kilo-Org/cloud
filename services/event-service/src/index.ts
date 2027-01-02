import {
  closeDeviceSessionsBatch,
  DEVICE_CLOSE_PATH,
  deviceCloseEventServiceBody,
} from '@kilocode/worker-utils/device-session-close';
import { STS_EVENT_SERVICE_DEVICE_SESSIONS_CLOSE } from '@kilocode/sts-contracts';
import { createInternalServiceReceiver } from '@kilocode/worker-utils/internal-service-receiver';
import { WorkerEntrypoint } from 'cloudflare:workers';
import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { useWorkersLogger } from 'workers-tagged-logger';
import type { ConnectTicketResponse } from '@kilocode/event-service';
import { SecretUnavailableError, type SecretsExecutionContext } from '@kilocode/secrets-client';
import {
  connectTicketQuerySchema,
  RequestDeadlineError,
  WEBSOCKET_PROTOCOL,
  withDeadline,
} from '@kilocode/event-service';
import {
  classifyDurableObjectFailure,
  extractBearerToken,
  isDurableObjectRetryDeadline,
  isTransientDurableObjectFailure,
} from '@kilocode/worker-utils';
import {
  AccountLookupTimeoutError,
  authenticateBearer,
  DeviceSessionCheckError,
  type BearerAuthEnv,
  type BearerAuthStage,
  eventServiceUserGate,
} from './auth';
import { resolveTicketMintBudgetMs } from './ticket-mint-budget';
import {
  logSecretUnavailable,
  readEventServiceSecret,
  secretRefusal,
  secretsSourceLabel,
} from './secrets';
import {
  connectionTicketShardName,
  parseConnectionTicket,
  pickConnectionTicketShard,
  signConnectionTicketV2,
  verifyConnectionTicket,
} from './ticket-mac';
import { configureDevLogging, logger, withLogTags } from './util/logger';
import {
  type ConnectionTicketConsumeResponse,
  type ConnectionTicketDO,
  type TicketMintRequest,
} from './do/connection-ticket-do';
import {
  checkUtsSessionRevocation,
  eventServiceFeedEnv,
  setUtsSocketHeaders,
  type UtsSession,
} from './uts-session';

export { UserSessionDO } from './do/user-session-do';
export { ConnectionTicketDO } from './do/connection-ticket-do';

type Bindings = Env & { STS_ISSUER?: string; TICKET_MINT_BUDGET_MS?: string } & Pick<
    BearerAuthEnv,
    'UTS_FEED'
  >;

const app = new Hono<{ Bindings: Bindings }>();
const CONNECTION_TICKET_TTL_MS = 30_000;
const UNAVAILABLE_RETRY_AFTER_SECONDS = '5';
// The period of TICKET_MINT_RATE_LIMITER.
const RATE_LIMITED_RETRY_AFTER_SECONDS = '60';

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

type TicketMintStage = BearerAuthStage | 'rate_limit' | 'do_mint';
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
  | 'auth_unavailable'
  | 'account_query_timeout'
  | 'account_connect_timeout';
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
  | { outcome: 'rate_limited' }
  | { outcome: 'refused'; response: Response; stage: TicketMintStage }
  | { outcome: TicketMintFailure; stage: TicketMintStage; reason?: TicketMintReason };

/** A fixed label for a transient DO failure, never the raw platform text. */
function durableObjectFailureReason(error: unknown): DurableObjectFailureReason {
  if (isDurableObjectRetryDeadline(error)) return 'deadline_exceeded';
  switch (classifyDurableObjectFailure(error)) {
    case 'deadline_exceeded':
      return 'deadline_exceeded';
    case 'internal_error':
      return 'do_internal_error';
    case 'overloaded':
    case 'overloaded_queued_requests':
    case 'overloaded_queued_bytes':
    case 'overloaded_queue_timeout':
    case 'overloaded_object_rate':
    case 'overloaded_account_rate':
      return 'do_overloaded';
    case 'connection_lost':
      return 'do_connection_lost';
    case 'reset':
      return 'do_reset';
    default:
      return 'do_retryable';
  }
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
 * Attribute an unexpected connect-ticket exception with fixed labels only.
 * Never include raw error text, stacks, codes, credentials, or user data.
 */
function logUnexpectedConnectTicketError(stage: TicketMintStage, error: unknown): void {
  console.error(
    JSON.stringify({
      event: 'connect_ticket_error',
      receiver: 'event-service',
      stage,
      errorClass: error instanceof Error ? error.name : typeof error,
    })
  );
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
app.use('*', useWorkersLogger('event-service'));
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
const deviceSessionCloseSchema = deviceCloseEventServiceBody;

app.get(
  deviceSessionCloseReceiver.metadataPath,
  c => deviceSessionCloseReceiver.stsProtectedResourceMetadata(c.env) ?? c.notFound()
);

app.post(DEVICE_CLOSE_PATH, async c => {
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
  eventServiceUserGate.metadata(eventServiceFeedEnv(c.env))
);

function acceptsWebSocketProtocol(header: string | undefined): boolean {
  if (!header) return false;
  for (const raw of header.split(',')) {
    if (raw.trim() === WEBSOCKET_PROTOCOL) return true;
  }
  return false;
}

/**
 * A ticket is `<signed shard object id and expiry>.<secret>`, where the signed
 * prefix is HMAC-SHA256 tagged with `NEXTAUTH_SECRET` and binds the ticket
 * secret (v2). Mints target one of 16 warm named shard objects
 * (`ticket-shard-0..15`) picked per ticket, so no mint pays for a cold object
 * allocation, and a forged secret fails the MAC at the edge without touching a
 * Durable Object. `verifyConnectionTicket` still accepts v1 prefixes and
 * `ConnectionTicketDO` still redeems pre-cutover single-ticket objects, so
 * in-flight tickets drain without a gap.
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
  | { kind: 'unavailable'; reason: DurableObjectFailureReason };

async function mintConnectionTicket(
  env: Env,
  userId: string,
  deviceSessionId: string | undefined,
  utsSession: UtsSession | undefined,
  ctx?: SecretsExecutionContext,
  signal?: AbortSignal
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
  // The deadline can expire while the signer read waits on a recovering STS; the route has
  // already answered 503 then, so allocating a ticket object now would mint a ticket nobody
  // receives. `signal.reason` is the deadline error `withDeadline` aborted with.
  if (signal?.aborted) throw signal.reason;
  const mintedAt = Date.now();
  const body = {
    userId,
    ...(deviceSessionId ? { deviceSessionId } : {}),
    secret: crypto.randomUUID(),
    expiresAt: Math.min(
      mintedAt + CONNECTION_TICKET_TTL_MS,
      utsSession !== undefined ? utsSession.expiresAt * 1000 : Infinity
    ),
    mintedAt,
    ...(utsSession !== undefined ? { utsSession } : {}),
  } satisfies TicketMintRequest;
  try {
    const shard = pickConnectionTicketShard();
    const id = env.CONNECTION_TICKET_DO.idFromName(connectionTicketShardName(shard));
    const [, prefix] = await Promise.all([
      env.CONNECTION_TICKET_DO.get(id).mint(body, { sharded: true }),
      signConnectionTicketV2(signingSecret, id.toString(), body.expiresAt, body.secret),
    ]);
    return { kind: 'minted', ticket: `${prefix}.${body.secret}` };
  } catch (error) {
    if (isTransientDurableObjectFailure(error) || isDurableObjectRetryDeadline(error)) {
      return { kind: 'unavailable', reason: durableObjectFailureReason(error) };
    }
    logUnexpectedConnectTicketError('do_mint', error);
    return { kind: 'rejected' };
  }
}

type ConnectionTicketConsume =
  | ({ kind: 'ok' } & ConnectionTicketConsumeResponse & { mintedAt: number })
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
    if (!consumed) return { kind: 'invalid' };
    return {
      kind: 'ok',
      ...consumed,
      mintedAt: consumed.mintedAt ?? parsed.expiresAt - CONNECTION_TICKET_TTL_MS,
    };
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
    return await withDeadline(
      resolveTicketMintBudgetMs(env.TICKET_MINT_BUDGET_MS),
      async signal => {
        const auth = await authenticateBearer(token, env, {
          ...(ctx !== undefined && { ctx }),
          onStage(stage) {
            progress.stage = stage;
          },
          async beforeAccountLookup(userId) {
            // The deadline can expire while the credential verifies; never burn quota or change
            // the stage label once it has.
            if (signal.aborted) throw signal.reason;
            const authStage = progress.stage;
            progress.stage = 'rate_limit';
            const quota = await env.TICKET_MINT_RATE_LIMITER.limit({ key: userId });
            // A timeout may fire while the limiter is in flight; stop before restoring the stage
            // or letting account lookup start.
            if (signal.aborted) throw signal.reason;
            if (!quota.success) return false;
            progress.stage = authStage;
            return true;
          },
        });
        if (auth.outcome === 'refused') {
          return {
            outcome: 'refused',
            response: auth.response,
            stage: progress.stage,
          } satisfies TicketMintResult;
        }
        if (auth.outcome === 'rate_limited') {
          return { outcome: 'rate_limited' } satisfies TicketMintResult;
        }
        if (auth.outcome === 'unauthorized') {
          return { outcome: 'unauthorized' } satisfies TicketMintResult;
        }
        if (auth.utsSession !== undefined && auth.utsSession.expiresAt * 1000 <= Date.now()) {
          return { outcome: 'unauthorized' } satisfies TicketMintResult;
        }
        // Authentication can finish after the deadline settled the route as a timeout (a late
        // secret recovery still lands in the client cache); never start a mint nobody receives.
        if (signal.aborted) throw signal.reason;

        progress.stage = 'do_mint';
        const minted = await mintConnectionTicket(
          env,
          auth.userId,
          auth.deviceSessionId,
          auth.utsSession,
          ctx,
          signal
        );
        if (minted.kind === 'unavailable') {
          return {
            outcome: 'mint_unavailable',
            stage: progress.stage,
            reason: minted.reason,
          } satisfies TicketMintResult;
        }
        if (minted.kind === 'rejected') {
          return { outcome: 'mint_rejected', stage: progress.stage } satisfies TicketMintResult;
        }

        return {
          outcome: 'ok',
          ticket: minted.ticket,
          userId: auth.userId,
        } satisfies TicketMintResult;
      }
    );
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
    if (err instanceof AccountLookupTimeoutError) {
      return { outcome: 'auth_unavailable', stage, reason: err.reason };
    }
    if (err instanceof SecretUnavailableError && err.reason === 'unavailable') {
      return { outcome: 'auth_unavailable', stage, reason: 'auth_unavailable' };
    }
    logUnexpectedConnectTicketError(stage, err);
    return {
      outcome: stage === 'do_mint' || stage === 'rate_limit' ? 'mint_rejected' : 'auth_failed',
      stage,
    };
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
    case 'rate_limited':
      status = 429;
      response = c.json({ error: 'Too many connection tickets' }, 429, {
        'retry-after': RATE_LIMITED_RETRY_AFTER_SECONDS,
        'cache-control': 'no-store',
      });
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
            'cache-control': 'no-store',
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
    console.info(
      JSON.stringify({
        event: 'connect_refused',
        route: '/connect',
        status: 426,
        reason: 'expected_websocket_upgrade',
      })
    );
    return c.json({ error: 'Expected WebSocket upgrade' }, 426);
  }

  const query = connectTicketQuerySchema.safeParse({ ticket: c.req.query('ticket') });
  if (!query.success) {
    console.info(
      JSON.stringify({
        event: 'connect_refused',
        route: '/connect',
        status: 401,
        reason: 'missing_ticket',
      })
    );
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
    console.info(
      JSON.stringify({
        event: 'connect_refused',
        route: '/connect',
        status: 401,
        reason: 'invalid_ticket',
      })
    );
    return c.json({ error: 'Unauthorized' }, 401);
  }
  const { userId, deviceSessionId, mintedAt, utsSession } = consumed;
  if (utsSession !== undefined) {
    if (utsSession.sub !== userId || utsSession.expiresAt * 1000 <= Date.now()) {
      console.info(
        JSON.stringify({
          event: 'connect_refused',
          route: '/connect',
          status: 401,
          reason: 'invalid_uts_session',
        })
      );
      return c.json({ error: 'Unauthorized' }, 401);
    }
    const ctx = requestContext(c);
    // Fast edge deny from the feed copy already held in this isolate: a revoked session
    // returns 401 without an RPC or a UserSessionDO wake. A cold or stale copy answers
    // unavailable and falls through; UserSessionDO.fetch owns the authoritative forced
    // refresh before accepting the socket and fails closed on revoked or unavailable.
    const revocation = await checkUtsSessionRevocation(
      c.env,
      utsSession,
      promise => ctx?.waitUntil(promise),
      'held-only'
    );
    if (revocation === 'revoked') {
      console.info(
        JSON.stringify({
          event: 'connect_refused',
          route: '/connect',
          status: 401,
          reason: 'uts_session_revoked',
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
  upstreamUrl.searchParams.delete('mintedAt');
  if (deviceSessionId) {
    upstreamUrl.searchParams.set('deviceSessionId', deviceSessionId);
  }
  upstreamUrl.searchParams.set('mintedAt', String(mintedAt));
  const upstreamHeaders = new Headers(c.req.raw.headers);
  setUtsSocketHeaders(upstreamHeaders, utsSession);
  if (shouldEchoProtocol) {
    upstreamHeaders.set('Sec-WebSocket-Protocol', WEBSOCKET_PROTOCOL);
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
    responseHeaders.set('Sec-WebSocket-Protocol', WEBSOCKET_PROTOCOL);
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
