import {
  isUsageIngestPublishPath,
  USAGE_INGEST_ENKRYPT_USAGE_PATH,
  USAGE_INGEST_EXA_USAGE_PATH,
  USAGE_INGEST_USAGE_PATH,
  UsageRecordRequestSchema,
  parseUsageRecordWireBody,
  toUsageRecordWireBody,
  type EnkryptUsageBatchQueueMessage,
  type EnkryptUsageQueueMessage,
  type ExaUsageQueueMessage,
  type LlmUsageQueueMessage,
  type UsageQueueMessage,
} from '@kilocode/usage-contracts';
import { logSafely, queueMetrics } from './diagnostics';
import {
  authorizePublish,
  publishResourceMetadata,
  type PublishAuthEnv,
  type PublishAuthFields,
} from './publish-auth';
import { handlePublishEnkryptUsage } from './publish-enkrypt-usage';
import { handlePublishExaUsage } from './publish-exa-usage';
import { errorName, errorResponse, readBoundedJsonBody } from './publish-body';
import { schemaRejectionDetails } from './rejection-diagnostics';
import { RESOURCE_METADATA_PATH } from './sts';
import { parseTraceContext, type QueueTraceCarrier } from './trace';

export type Env = Omit<
  CloudflareEnv,
  | 'USAGE_INGEST_QUEUE'
  | 'USAGE_INGEST_HEDGE_QUEUE'
  | 'USAGE_INGEST_ENKRYPT_QUEUE'
  | 'USAGE_WRITER_URL'
  // `StsEnv` (sts.ts) types the STS binding and vars, `StsCanaryEnv` (sts-canary.ts) the canary's.
  | 'INTERNAL_AUTH_COUNTER'
  | 'STS'
  | 'STS_URL'
  | 'STS_ENVIRONMENT'
  | 'WEB_STS_CANARY_URL'
> &
  PublishAuthEnv & {
    USAGE_INGEST_QUEUE: Queue<UsageQueueMessage>;
    USAGE_INGEST_HEDGE_QUEUE?: Queue<UsageQueueMessage>;
    /** Enkrypt usage and Exa fallback usage; the name predates Exa joining it. */
    USAGE_INGEST_ENKRYPT_QUEUE: Queue<
      EnkryptUsageQueueMessage | EnkryptUsageBatchQueueMessage | ExaUsageQueueMessage
    >;
    USAGE_WRITER_URL?: string;
    USAGE_WRITER_PROTECTION_BYPASS?: string;
  };

// Queues allow 128,000 bytes including internal metadata; leave 8,000 bytes of headroom.
export const MAX_USAGE_BYTES = 120_000;

// Leave headroom for bounded schema expansion (Zod defaults and canonical number formatting).
const FAST_PATH_MAX_RAW_BYTES = Math.floor(MAX_USAGE_BYTES / 2);

const HEDGE_DELAY_MS = 1000;

/** Exact UTF-8 byte length check without allocating an encoded buffer. */
function exceedsUtf8ByteLimit(text: string, limit: number): boolean {
  // UTF-8 encodes every UTF-16 code unit in at least one byte.
  if (text.length > limit) return true;
  let bytes = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i++;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
    if (bytes > limit) return true;
  }
  return false;
}

async function handlePublishUsage(
  request: Request,
  env: Env,
  entryAtMs: number,
  ctx?: ExecutionContext
): Promise<Response> {
  const auth = await authorizePublish(request, env, USAGE_INGEST_USAGE_PATH, ctx);
  if (auth instanceof Response) return auth;

  const trace = parseTraceContext(request.headers);

  const body = await readBoundedJsonBody(request, MAX_USAGE_BYTES, category =>
    logSafely('warn', () => ({ event: 'usage_ingest_rejected', category }))
  );
  if (!body.ok) return body.response;

  let usage: LlmUsageQueueMessage & QueueTraceCarrier;
  const fastWireBody =
    body.byteLength <= FAST_PATH_MAX_RAW_BYTES ? parseUsageRecordWireBody(body.value) : null;
  if (fastWireBody !== null) {
    usage = fastWireBody;
  } else {
    const result = UsageRecordRequestSchema.safeParse(body.value);
    if (!result.success) {
      logSafely('warn', () => ({
        event: 'usage_ingest_rejected',
        category: 'schema_failure',
        ...schemaRejectionDetails(result.error, body.value),
      }));
      return errorResponse('Invalid usage payload', 400);
    }

    const needsSerializationCheck =
      body.byteLength > FAST_PATH_MAX_RAW_BYTES || result.data.bouncer_usage_event != null;
    if (needsSerializationCheck) {
      try {
        if (exceedsUtf8ByteLimit(JSON.stringify(result.data), MAX_USAGE_BYTES)) {
          return errorResponse('Usage payload too large', 413);
        }
      } catch {
        return errorResponse('Usage payload too large', 413);
      }
    }

    // The queued body, with the retired usage keys, so a rolled-back consumer still accepts it.
    // They are measured outside the limit: their fixed size fits the queue headroom, and counting
    // them could reject a record that fit before the padding.
    usage = toUsageRecordWireBody(result.data);
  }

  if (trace) {
    usage.trace_context =
      trace.tracestate === undefined
        ? { traceparent: trace.traceparent }
        : { traceparent: trace.traceparent, tracestate: trace.tracestate };
  }

  return publishWithHedge(usage, env, entryAtMs, auth, trace?.traceId, ctx);
}

type StartedSend = {
  pending: Promise<unknown>;
  sendStartedAt: number;
  accepted: Promise<{ accepted: true } | { accepted: false; error: unknown }>;
  traceId?: string;
};

function logEnqueueUnavailable(
  usageId: string,
  sendStartedAt: number,
  traceId: string | undefined,
  error: unknown
): void {
  logSafely('warn', () => ({
    event: 'usage_ingest_enqueue',
    usage_id: usageId,
    outcome: 'unavailable',
    after_send_at_ms: Date.now(),
    send_duration_ms: Math.round(performance.now() - sendStartedAt),
    error_name: errorName(error),
    ...(traceId === undefined ? {} : { trace_id: traceId }),
  }));
}

function startSend(
  usage: LlmUsageQueueMessage,
  env: Env,
  entryAtMs: number,
  auth: PublishAuthFields,
  traceId: string | undefined,
  ctx: ExecutionContext | undefined
): StartedSend | Response {
  const beforeSendAtMs = Date.now();
  logSafely('info', () => ({
    event: 'usage_ingest_enqueue_start',
    usage_id: usage.core.id,
    publisher_entry_at_ms: entryAtMs,
    before_send_at_ms: beforeSendAtMs,
    ...(traceId === undefined ? {} : { trace_id: traceId }),
    ...auth,
  }));
  const sendStartedAt = performance.now();
  let pending: Promise<unknown>;
  try {
    pending = env.USAGE_INGEST_QUEUE.send(usage satisfies LlmUsageQueueMessage, {
      contentType: 'json',
    });
  } catch (error) {
    logEnqueueUnavailable(usage.core.id, sendStartedAt, traceId, error);
    return errorResponse('Queue unavailable', 503);
  }
  const usageId = usage.core.id;
  const accepted = pending.then(
    response => {
      logSafely('info', () => ({
        event: 'usage_ingest_enqueue',
        usage_id: usageId,
        outcome: 'accepted',
        publisher_entry_at_ms: entryAtMs,
        before_send_at_ms: beforeSendAtMs,
        after_send_at_ms: Date.now(),
        send_duration_ms: Math.round(performance.now() - sendStartedAt),
        ...(traceId === undefined ? {} : { trace_id: traceId }),
        ...queueMetrics(response),
      }));
      return { accepted: true as const };
    },
    (error: unknown) => {
      if (ctx) {
        logSafely('warn', () => ({
          event: 'usage_ingest_enqueue_observed',
          usage_id: usageId,
          outcome: 'unavailable',
          send_duration_ms: Math.round(performance.now() - sendStartedAt),
          error_name: errorName(error),
          ...(traceId === undefined ? {} : { trace_id: traceId }),
        }));
      }
      return { accepted: false as const, error };
    }
  );
  if (ctx) {
    try {
      ctx.waitUntil(accepted);
    } catch {
      // The response path still awaits the same observation when registration fails.
      logSafely('warn', () => ({
        event: 'usage_ingest_enqueue_observation_unregistered',
        usage_id: usageId,
      }));
    }
  }
  return { pending, sendStartedAt, accepted, traceId };
}

async function finishSend(send: StartedSend, usageId: string): Promise<Response> {
  const result = await send.accepted;
  if (result.accepted) return new Response(null, { status: 202 });
  logEnqueueUnavailable(usageId, send.sendStartedAt, send.traceId, result.error);
  return errorResponse('Queue unavailable', 503);
}

type SendOutcome = 'accepted' | 'unavailable' | 'not_configured' | 'unregistered';
type SendResult = { outcome: SendOutcome; durationMs?: number; error?: unknown };
type Winner = 'main' | 'hedge' | 'none';

function unavailable(startedAt: number, error: unknown): SendResult {
  return {
    outcome: 'unavailable',
    durationMs: Math.round(performance.now() - startedAt),
    error,
  };
}

function settleSend(pending: Promise<unknown>, startedAt: number): Promise<SendResult> {
  return pending.then(
    () => ({ outcome: 'accepted', durationMs: Math.round(performance.now() - startedAt) }),
    (error: unknown) => unavailable(startedAt, error)
  );
}

function keepAlive(
  work: Promise<unknown>,
  ctx: ExecutionContext | undefined,
  usageId: string,
  stage: 'hedge_send' | 'hedge_summary'
): boolean {
  if (!ctx) return false;
  try {
    ctx.waitUntil(work);
    return true;
  } catch (error) {
    logSafely('warn', () => ({
      event: 'usage_ingest_hedge_unregistered',
      usage_id: usageId,
      stage,
      error_name: errorName(error),
    }));
    return false;
  }
}

/**
 * The hedge send is never retried and never rejects. Without a registered request lifetime it
 * is not sent, so the request keeps waiting on the main send exactly as without a hedge.
 */
function startHedgeSend(
  usage: LlmUsageQueueMessage,
  env: Env,
  ctx: ExecutionContext | undefined
): Promise<SendResult> {
  const queue = env.USAGE_INGEST_HEDGE_QUEUE;
  if (!queue) return Promise.resolve({ outcome: 'not_configured' });
  const lifetime = Promise.withResolvers<void>();
  if (!keepAlive(lifetime.promise, ctx, usage.core.id, 'hedge_send')) {
    return Promise.resolve({ outcome: 'unregistered' });
  }
  const startedAt = performance.now();
  let result: Promise<SendResult>;
  try {
    result = settleSend(
      queue.send(usage satisfies LlmUsageQueueMessage, { contentType: 'json' }),
      startedAt
    );
  } catch (error) {
    result = Promise.resolve(unavailable(startedAt, error));
  }
  return result.then(settled => {
    lifetime.resolve();
    return settled;
  });
}

/** A failure on one side never decides the response while the other side can still accept. */
async function firstAcceptance(
  main: Promise<SendResult>,
  hedge: Promise<SendResult>
): Promise<Winner> {
  const first = await Promise.race([
    main.then(result => ({ side: 'main' as const, result })),
    hedge.then(result => ({ side: 'hedge' as const, result })),
  ]);
  if (first.result.outcome === 'accepted') return first.side;
  const otherSide = first.side === 'main' ? 'hedge' : 'main';
  const other = await (otherSide === 'main' ? main : hedge);
  return other.outcome === 'accepted' ? otherSide : 'none';
}

function logHedge(
  usageId: string,
  delayMs: number,
  winner: Winner,
  main: SendResult,
  hedge: SendResult
): void {
  logSafely(winner === 'none' ? 'warn' : 'info', () => ({
    event: 'usage_ingest_hedge',
    usage_id: usageId,
    hedge_delay_ms: delayMs,
    winner,
    main_outcome: main.outcome,
    ...(main.durationMs === undefined ? {} : { main_send_duration_ms: main.durationMs }),
    ...(main.outcome === 'unavailable' ? { main_error_name: errorName(main.error) } : {}),
    hedge_outcome: hedge.outcome,
    ...(hedge.durationMs === undefined ? {} : { hedge_send_duration_ms: hedge.durationMs }),
    ...(hedge.outcome === 'unavailable' ? { hedge_error_name: errorName(hedge.error) } : {}),
  }));
}

async function publishWithHedge(
  usage: LlmUsageQueueMessage,
  env: Env,
  entryAtMs: number,
  auth: PublishAuthFields,
  traceId: string | undefined,
  ctx: ExecutionContext | undefined
): Promise<Response> {
  const usageId = usage.core.id;
  const send = startSend(usage, env, entryAtMs, auth, traceId, ctx);
  if (send instanceof Response) return send;
  const delayMs = HEDGE_DELAY_MS;
  const main = settleSend(send.pending, send.sendStartedAt);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const hedgeDue = new Promise<'hedge_due'>(resolve => {
    timer = setTimeout(() => resolve('hedge_due'), delayMs);
  });
  const beforeHedge = await Promise.race([main, hedgeDue]);
  clearTimeout(timer);
  if (beforeHedge !== 'hedge_due') return finishSend(send, usageId);

  const hedge = startHedgeSend(usage, env, ctx);
  const winner = await firstAcceptance(main, hedge);
  let response: Response;
  let mainLogged: Promise<unknown>;
  if (winner === 'hedge') {
    response = new Response(null, { status: 202 });
    mainLogged = finishSend(send, usageId);
  } else {
    response = await finishSend(send, usageId);
    mainLogged = Promise.resolve();
  }
  const summary = Promise.all([main, hedge, mainLogged]).then(([mainResult, hedgeResult]) =>
    logHedge(usageId, delayMs, winner, mainResult, hedgeResult)
  );
  keepAlive(summary, ctx, usageId, 'hedge_summary');
  return response;
}

export async function handleFetch(
  request: Request,
  env: Env,
  ctx?: ExecutionContext
): Promise<Response> {
  const entryAtMs = Date.now();
  const pathname = new URL(request.url).pathname;
  if (pathname === RESOURCE_METADATA_PATH) {
    const metadata = publishResourceMetadata(env);
    if (metadata !== null) {
      if (request.method !== 'GET') {
        return new Response('Method Not Allowed', { status: 405, headers: { Allow: 'GET' } });
      }
      return metadata;
    }
  }
  if (!isUsageIngestPublishPath(pathname)) {
    return new Response('Not Found', { status: 404 });
  }
  if (request.method !== 'POST') {
    return new Response('Method Not Allowed', { status: 405, headers: { Allow: 'POST' } });
  }
  switch (pathname) {
    case USAGE_INGEST_USAGE_PATH:
      return handlePublishUsage(request, env, entryAtMs, ctx);
    case USAGE_INGEST_ENKRYPT_USAGE_PATH:
      return handlePublishEnkryptUsage(request, env, entryAtMs, ctx);
    case USAGE_INGEST_EXA_USAGE_PATH:
      return handlePublishExaUsage(request, env, entryAtMs, ctx);
    default: {
      const unreachable: never = pathname;
      void unreachable;
      return new Response('Not Found', { status: 404 });
    }
  }
}
