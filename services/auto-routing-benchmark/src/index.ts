import { Hono, type Context } from 'hono';
import { routePath } from 'hono/route';
import {
  AUTO_ROUTERS,
  BENCHMARK_CASE_RESULT_BODY_MAX_BYTES,
  type AutoRouter,
  type ProductionAutoMetrics,
} from '@kilocode/auto-routing-contracts';
import { createErrorHandler, createNotFoundHandler } from '@kilocode/worker-utils';
import { registerAdminRoutes } from './admin';
import { RESOURCE_METADATA_PATH, authMiddleware, protectedResourceMetadata } from './auth';
import { registerClientEvalRoutes } from './client-eval';
import type { HonoEnv } from './hono-env';
import { fetchProductionAutoMetrics, reevaluateSystemOptimalSettings } from './system-optimal';
import { isRetryableContainerAvailabilityError } from './cli-runner';
import { DeciderGraderRetryError } from './grading';
import {
  verifyCaseResultCapability,
  type BenchmarkCaseResultClaim,
} from './case-inference-capability';
import { readOptionalAutoRoutingBenchmarkSecret, requestContext } from './secrets';
import {
  processDeadLetter,
  acceptContainerCaseResult,
  processJob,
  dispatchScheduler,
  drainQueues,
  PLATFORM_SYNC_CRON,
  publishPlatformRoutingTable,
  sweepStaleRuns,
  syncPlatformRegistry,
  sweepStaleRunsAndDrain,
  type BenchmarkJobMessage,
} from './run';
import { continueDailyReconcile, dailyReconcileSubscriptions } from './subscriptions';
import { registerCaseInferenceRoutes } from './case-inference';
import {
  reconcilePaidBenchmarkRequests,
  reconcilePaidUsageReceipts,
  registerPaidBenchmarkRoutes,
} from './paid-benchmark';

// Queue name of the dead-letter queue, matched against batch.queue.
const DLQ_NAME = 'auto-routing-benchmark-dlq';

// Re-exported so the Durable Object class binding (BENCH_RUNNER) can find it.
export { BenchRunnerContainer } from './bench-runner-container';

type StepResult<T> = { ok: true; value: T } | { ok: false; error: string };

/**
 * Runs one router's daily branch with every step isolated. A failed registry sync, drain or
 * publish still lets the others run, and the alias sync reports its own outcome instead of
 * throwing, so one D1 error cannot discard the day's detection, queueing and publication.
 * The summary event carries each step's outcome; a step that fails is also collected for the
 * scheduled handler's aggregate error.
 */
async function runDailyPlatformSync(
  cron: string,
  env: Env,
  router: AutoRouter,
  production: ProductionAutoMetrics | null,
  errors: unknown[],
  sweep: StepResult<string[]>,
  ctx?: ExecutionContext
): Promise<void> {
  const step = async <T>(name: string, run: () => Promise<T>): Promise<StepResult<T>> => {
    try {
      return { ok: true, value: await run() };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.warn(
        JSON.stringify({
          event: 'benchmark_daily_step_failed',
          cron,
          router,
          step: name,
          error: message,
        })
      );
      errors.push(new Error(`${router} ${name}: ${message}`));
      return { ok: false, error: message };
    }
  };

  if (!sweep.ok) errors.push(new Error(`${router} sweep: ${sweep.error}`));
  const aliases = await step('subscriptions', () =>
    dailyReconcileSubscriptions(env, router, { ctx })
  );
  if (aliases.ok && aliases.value.platform.status === 'failed')
    errors.push(new Error(`${router} alias resolution: ${aliases.value.platform.error}`));
  const registry = await step('registrySync', () => syncPlatformRegistry(env, fetch, router, ctx));
  const optimal = await step('systemOptimal', () =>
    reevaluateSystemOptimalSettings(env, router, production)
  );
  if (optimal.ok && optimal.value) {
    const computedValues: Record<string, unknown> = {};
    for (const [key, record] of Object.entries(optimal.value)) {
      computedValues[key] = { value: record.value, source: record.source };
    }
    console.log(
      JSON.stringify({
        event: 'system_optimal_settings_computed',
        cron,
        router,
        computed: computedValues,
      })
    );
  }
  const drain = await step('drain', () => drainQueues(env, 'both', undefined, router, { ctx }));
  const publish = await step('publish', () => publishPlatformRoutingTable(env, fetch, router));

  console.log(
    JSON.stringify({
      event: 'benchmark_daily_sync_summary',
      cron,
      router,
      day: aliases.ok ? aliases.value.day : null,
      steps: {
        sweep: sweep.ok
          ? { status: 'ok', staleRunIds: sweep.value.length }
          : { status: 'failed', error: sweep.error },
        subscriptions: aliases.ok
          ? { platform: aliases.value.platform, owners: aliases.value.owners }
          : { status: 'failed', error: aliases.error },
        registrySync: registry.ok
          ? { status: 'ok', desiredEntries: registry.value.desiredEntries }
          : { status: 'failed', error: registry.error },
        systemOptimal: optimal.ok ? { status: 'ok' } : { status: 'failed', error: optimal.error },
        drain: drain.ok
          ? { status: 'ok', startedRuns: drain.value.length }
          : { status: 'failed', error: drain.error },
        publish: publish.ok
          ? { status: 'ok', publishedVersion: publish.value?.version ?? null }
          : { status: 'failed', error: publish.error },
      },
    })
  );
  console.log(
    JSON.stringify({
      event: 'benchmark_platform_sync_completed',
      cron,
      router,
      staleRunIds: sweep.ok ? sweep.value : [],
      platformEntries: registry.ok ? registry.value.desiredEntries : null,
      startedRuns: drain.ok ? drain.value : [],
      publishedVersion: publish.ok ? (publish.value?.version ?? null) : null,
    })
  );
}

const D1_OVERLOAD_FRAGMENTS = [
  'D1 DB is overloaded',
  'Too many requests queued',
  'Too many resources consumed within a 10 second window',
  'Requests queued for too long',
  // Cloudflare's bracketed code, not a bare `code: 7429`: a bound parameter can hold the
  // latter, and an overload verdict must come from driver diagnostics alone.
  '[code: 7429]',
];

/** Drizzle's query wrapper prefixes every failed statement; its `cause` holds the driver error. */
const DRIZZLE_WRAPPER_PREFIX = 'Failed query:';

/** A fixed category, never the matched text: raw driver input is not echoed into a log. */
const D1_OVERLOAD_EVIDENCE = 'd1_overloaded';
const D1_OVERLOAD_CODE_EVIDENCE = 'd1_code_7429';

/** The error and its wrapped causes, outermost first (bounded against cycles). */
function errorChain(error: unknown): unknown[] {
  const chain: unknown[] = [];
  let current = error;
  for (let depth = 0; depth < 5 && current !== undefined && current !== null; depth += 1) {
    chain.push(current);
    current = typeof current === 'object' && 'cause' in current ? current.cause : null;
  }
  return chain;
}

/**
 * The overload evidence in a D1 error chain, or null for an ordinary failure.
 *
 * Drizzle hides the driver error in `cause`, and its own wrapper message repeats the SQL and
 * the bound parameters. A value such as `[code: 7429]` in a bound parameter is data, not a
 * driver diagnostic, so wrapper frames are skipped and only the driver's exact overload
 * signals count.
 */
function d1OverloadEvidence(error: unknown): string | null {
  for (const item of errorChain(error)) {
    if (typeof item === 'object' && item !== null && 'code' in item && item.code === 7429)
      return D1_OVERLOAD_CODE_EVIDENCE;
    const message = item instanceof Error ? item.message : typeof item === 'string' ? item : null;
    if (message === null || message.startsWith(DRIZZLE_WRAPPER_PREFIX)) continue;
    if (D1_OVERLOAD_FRAGMENTS.some(value => message.includes(value))) return D1_OVERLOAD_EVIDENCE;
  }
  return null;
}

export function isD1OverloadError(error: unknown): boolean {
  return d1OverloadEvidence(error) !== null;
}

/** A strict driver code token from a non-wrapper frame: `D1_ERROR`, `SQLITE_CONSTRAINT`, … */
const DRIVER_CODE_PATTERN = /\b(D1_[A-Z0-9_]+|SQLITE_[A-Z0-9_]+)\b/;

/**
 * The allowlisted D1/SQLite code of an error's cause chain, or null. Only driver diagnostics
 * are read: a statement body, a bound parameter or an arbitrary upstream body is never logged.
 */
function d1DriverCode(error: unknown): string | null {
  for (const item of errorChain(error)) {
    const message = item instanceof Error ? item.message : typeof item === 'string' ? item : null;
    if (message === null || message.startsWith(DRIZZLE_WRAPPER_PREFIX)) continue;
    const match = DRIVER_CODE_PATTERN.exec(message);
    if (match?.[1] !== undefined) return match[1];
  }
  return null;
}

export const app = new Hono<HonoEnv>();

const CASE_RESULT_BODY_MAX_BYTES = BENCHMARK_CASE_RESULT_BODY_MAX_BYTES;

function claimMatchesResultBody(claim: BenchmarkCaseResultClaim, body: unknown): boolean {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return false;
  const execution = (body as { execution?: unknown }).execution;
  if (typeof execution !== 'object' || execution === null || Array.isArray(execution)) return false;
  const value = execution as Record<string, unknown>;
  return (
    value.runId === claim.runId &&
    value.model === claim.model &&
    value.variant === claim.variant &&
    value.rep === claim.rep &&
    value.caseId === claim.caseId &&
    value.token === claim.token &&
    value.attemptStartedAt === claim.attemptStartedAt
  );
}

async function readBoundedJsonBody(
  request: Request
): Promise<{ ok: true; body: unknown } | { ok: false; status: 400 | 413 }> {
  const contentLength = request.headers.get('content-length');
  if (contentLength !== null) {
    const declared = Number(contentLength);
    if (Number.isFinite(declared) && declared > CASE_RESULT_BODY_MAX_BYTES)
      return { ok: false, status: 413 };
  }
  const stream = request.body;
  if (stream === null) return { ok: false, status: 400 };
  // workers-types types the request body reader loosely here; the bytes are always chunks.
  const reader = stream.getReader() as ReadableStreamDefaultReader<Uint8Array>;
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value === undefined) continue;
      total += value.byteLength;
      if (total > CASE_RESULT_BODY_MAX_BYTES) {
        await reader.cancel().catch(() => {});
        return { ok: false, status: 413 };
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    return { ok: true, body: JSON.parse(text) as unknown };
  } catch {
    return { ok: false, status: 400 };
  }
}

// Containers cannot hold the backend secret; a purpose-separated case-result capability
// authenticates their result instead. The headers are verified before the request body is
// read or any D1 query runs, so unauthenticated callers cannot exhaust isolate memory or the
// shared database. This route therefore precedes the auth middleware.
app.post('/container/case-result', async c => {
  let secret: string | undefined;
  try {
    secret = await readOptionalAutoRoutingBenchmarkSecret(
      c.env,
      'BENCHMARK_CASE_CAPABILITY_SECRET',
      requestContext(c)
    );
  } catch {
    return c.body(null, 503);
  }
  if (secret === undefined || secret.trim().length === 0) return c.body(null, 503);

  const claim = await verifyCaseResultCapability([secret], c.req.raw.headers);
  if (claim === null) return c.body(null, 401);

  const read = await readBoundedJsonBody(c.req.raw);
  if (!read.ok) return c.body(null, read.status);
  if (!claimMatchesResultBody(claim, read.body)) return c.body(null, 403);

  const accepted = await acceptContainerCaseResult(c.env, read.body);
  return c.body(null, accepted ? 204 : 404);
});
// The same is true of inference: the case capability (an HMAC over the exact paid
// generation) is its credential. The case-admit route installs its own guard there.
registerCaseInferenceRoutes(app);
// The RFC 9728 document the STS challenge names, public while an STS receiver is configured.
// Otherwise the request continues to the guard below, exactly as before this route existed.
app.use(RESOURCE_METADATA_PATH, async (c, next) => {
  const metadata = c.req.method === 'GET' ? protectedResourceMetadata(c.env) : null;
  if (metadata !== null) return metadata;
  await next();
});
// Static liveness, ahead of the guard: it needs no credential and reads none.
app.get('/health', c => c.json({ status: 'ok', service: 'auto-routing-benchmark' }));
app.use('*', authMiddleware);

registerAdminRoutes(app);
registerClientEvalRoutes(app);
registerPaidBenchmarkRoutes(app);

/**
 * `app.onError`: a D1 overload becomes a retryable 503 with a short `Retry-After`, while
 * every other failure keeps the generic 500. The overload evidence lives in the wrapped
 * cause, so the raw SQL and driver text never reach the client.
 */
export function benchmarkErrorHandler(
  err: Error,
  c: Context<HonoEnv>
): Response | Promise<Response> {
  // The registered route, never the request path: a dynamic value such as a run id is not
  // diagnostic data and must not enter a log event.
  const route = routePath(c) || '/unknown';
  const overload = d1OverloadEvidence(err);
  if (overload !== null) {
    console.warn(
      JSON.stringify({
        event: 'benchmark_d1_overloaded',
        route,
        cause: overload,
      })
    );
    return new Response(
      JSON.stringify({
        error: 'Service temporarily overloaded',
        message: 'Benchmark database is temporarily overloaded; retry shortly.',
      }),
      {
        status: 503,
        headers: { 'content-type': 'application/json', 'Retry-After': '5' },
      }
    );
  }
  // A non-overload driver fault still hides its reason in the cause; surface only the
  // allowlisted D1/SQLite code so the log is actionable without exposing anything else the
  // chain holds.
  const code = d1DriverCode(err);
  if (code !== null)
    console.warn(
      JSON.stringify({
        event: 'benchmark_d1_error',
        route,
        code,
      })
    );
  return createErrorHandler()(err, c);
}

app.notFound(createNotFoundHandler());
app.onError(benchmarkErrorHandler);

export default {
  fetch: app.fetch,
  async scheduled(
    controller: ScheduledController,
    env: Env,
    ctx?: ExecutionContext
  ): Promise<void> {
    const errors: unknown[] = [];
    const production =
      controller.cron === PLATFORM_SYNC_CRON ? await fetchProductionAutoMetrics(env, ctx) : null;
    // Paid benchmarks: stage the next bounded slices, activate fully staged requests, settle
    // finished ones, and deliver the durable pin notifications. Never starts a request.
    try {
      const reconciled = await reconcilePaidBenchmarkRequests(env, { ctx });
      const receipts = await reconcilePaidUsageReceipts(env, { ctx });
      if (
        receipts.recorded > 0 ||
        reconciled.completed.length > 0 ||
        reconciled.failed.length > 0 ||
        reconciled.closed.length > 0
      )
        console.log(
          JSON.stringify({
            event: 'benchmark_paid_tick_completed',
            cron: controller.cron,
            reconciled,
            receipts,
          })
        );
    } catch (error) {
      errors.push(error);
      console.error(
        JSON.stringify({
          event: 'benchmark_paid_tick_failed',
          cron: controller.cron,
          error: error instanceof Error ? error.message : String(error),
        })
      );
    }
    const isDaily = controller.cron === PLATFORM_SYNC_CRON;
    let sweep: StepResult<string[]>;
    try {
      sweep = { ok: true, value: await sweepStaleRuns(env, ctx) };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      sweep = { ok: false, error: message };
      console.error(
        JSON.stringify({
          event: 'benchmark_scheduled_sweep_failed',
          cron: controller.cron,
          error: message,
        })
      );
      if (!isDaily) errors.push(error);
    }
    const staleRunIds = sweep.ok ? sweep.value : [];
    for (const router of AUTO_ROUTERS) {
      try {
        if (!isDaily) {
          const result = await sweepStaleRunsAndDrain(env, router, ctx, {
            skipStaleSweep: true,
            skipSchedulerDispatch: true,
          });
          const aliases = await continueDailyReconcile(env, router, { ctx }).catch(error => {
            console.warn(
              JSON.stringify({
                event: 'benchmark_daily_alias_continued_failed',
                cron: controller.cron,
                router,
                error: error instanceof Error ? error.message : String(error),
              })
            );
            return null;
          });
          console.log(
            JSON.stringify({
              event: 'benchmark_queue_drain_tick_completed',
              cron: controller.cron,
              router,
              staleRunIds,
              drained: result.drained,
              ...(aliases && {
                dailyAliasSync: { platform: aliases.platform, owners: aliases.owners },
              }),
            })
          );
        } else {
          await runDailyPlatformSync(controller.cron, env, router, production, errors, sweep, ctx);
        }
      } catch (error) {
        errors.push(error);
        console.error(
          JSON.stringify({
            event: 'benchmark_scheduled_router_failed',
            cron: controller.cron,
            router,
            error: error instanceof Error ? error.message : String(error),
          })
        );
      }
    }
    if (!isDaily) {
      try {
        await dispatchScheduler(env, ctx);
      } catch (error) {
        errors.push(error);
        console.error(
          JSON.stringify({
            event: 'benchmark_scheduled_dispatch_failed',
            cron: controller.cron,
            error: error instanceof Error ? error.message : String(error),
          })
        );
      }
    }
    if (errors.length > 0) throw new AggregateError(errors, 'Benchmark scheduled routers failed');
  },
  async queue(
    batch: MessageBatch<BenchmarkJobMessage>,
    env: Env,
    ctx?: ExecutionContext
  ): Promise<void> {
    for (const message of batch.messages) {
      try {
        if (batch.queue === DLQ_NAME) {
          await processDeadLetter(env, message.body, ctx);
        } else {
          await processJob(env, message.body, ctx);
        }
        message.ack();
      } catch (error) {
        if (batch.queue !== DLQ_NAME && isRetryableContainerAvailabilityError(error)) {
          try {
            await env.BENCH_QUEUE.send(message.body, { delaySeconds: 30 });
            message.ack();
            continue;
          } catch (dispatchError) {
            console.error(
              JSON.stringify({
                event: 'benchmark_capacity_requeue_failed',
                runId: message.body.runId,
                kind: message.body.kind,
                model: message.body.model,
                variant: message.body.variant ?? null,
                rep: message.body.rep ?? null,
                caseIds: message.body.caseIds ?? null,
                errorType: dispatchError instanceof Error ? dispatchError.name : 'unknown',
              })
            );
          }
        }
        const logRetry = error instanceof DeciderGraderRetryError ? console.warn : console.error;
        logRetry(
          JSON.stringify({
            event: 'benchmark_job_retry',
            runId: message.body.runId,
            kind: message.body.kind,
            model: message.body.model,
            variant: message.body.variant ?? null,
            rep: message.body.rep ?? null,
            caseIds: message.body.caseIds ?? null,
            recoverOutput: message.body.recoverOutput ?? false,
            errorType: error instanceof Error ? error.name : 'unknown',
          })
        );
        // Explicit retry preserves redelivery without reducing Queue consumer concurrency.
        message.retry();
      }
    }
  },
};
