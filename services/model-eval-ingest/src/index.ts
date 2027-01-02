import { getWorkerDb } from '@kilocode/db/client';
import {
  buildScheduledJobFailureEvent,
  buildScheduledJobSuccessEvent,
  createScheduledJobRunContext,
  emitScheduledJobEvent,
} from '@kilocode/worker-utils/scheduled-job-observability';
import {
  ModelEvalSyncRequestSchema,
  ModelEvalSyncResultSchema,
  MODEL_EVAL_INGEST_SYNC_PATH,
  STS_MODEL_EVAL_INGEST_INTERNAL_CALL,
} from '@kilocode/sts-contracts';
import { readBoundedStream } from '@kilocode/worker-utils/bounded-stream-reader';
import {
  createInternalServiceReceiver,
  type InternalRouteContract,
} from '@kilocode/worker-utils/internal-service-receiver';
import { createPromotionStore, syncPromotionsFromBench } from './sync.js';

const MAX_SYNC_REQUEST_BODY_BYTES = 64 * 1024;

async function runSync(env: CloudflareEnv, promotionName?: string) {
  const db = getWorkerDb(env.HYPERDRIVE.connectionString, { statement_timeout: 30_000 });
  return syncPromotionsFromBench(env.BENCH_DASHBOARD, createPromotionStore(db), { promotionName });
}

function scheduledEnvironment(env: CloudflareEnv): string | undefined {
  return 'ENVIRONMENT' in env && typeof env.ENVIRONMENT === 'string' ? env.ENVIRONMENT : undefined;
}

/** `POST /internal/sync`, sent only by the web app. */
const SYNC_ROUTE: InternalRouteContract = {
  label: 'sync',
  scope: STS_MODEL_EVAL_INGEST_INTERNAL_CALL.scope,
  workloads: ['web'],
  legacyHeader: 'x-internal-api-key',
};

const receiver = createInternalServiceReceiver({
  receiver: 'model-eval-ingest',
  audience: STS_MODEL_EVAL_INGEST_INTERNAL_CALL.audience,
  routes: [SYNC_ROUTE],
});

async function handleFetch(
  request: Request,
  env: CloudflareEnv,
  ctx?: ExecutionContext
): Promise<Response> {
  const url = new URL(request.url);

  if (request.method === 'GET' && url.pathname === '/health') {
    return Response.json({
      status: 'ok',
      service: 'model-eval-ingest',
      timestamp: new Date().toISOString(),
    });
  }

  if (request.method === 'GET' && url.pathname === '/.well-known/oauth-protected-resource') {
    const metadata = receiver.stsProtectedResourceMetadata(env);
    if (metadata !== null) return metadata;
  }

  if (request.method !== 'POST' || url.pathname !== MODEL_EVAL_INGEST_SYNC_PATH) {
    return Response.json({ error: 'Not found' }, { status: 404 });
  }

  const refusal = await receiver.admitSts(request, env, SYNC_ROUTE, {
    waitUntil: promise => ctx?.waitUntil(promise),
  });
  if (refusal !== null) return refusal;

  const declaredLength = Number(request.headers.get('content-length') ?? Number.NaN);
  if (Number.isFinite(declaredLength) && declaredLength > MAX_SYNC_REQUEST_BODY_BYTES) {
    return Response.json({ error: 'Sync request body too large' }, { status: 413 });
  }

  let rawBody = '';
  if (request.body !== null) {
    const bounded = await readBoundedStream(request.body, MAX_SYNC_REQUEST_BODY_BYTES);
    if (!bounded.ok) {
      return Response.json({ error: 'Sync request body too large' }, { status: 413 });
    }
    rawBody = new TextDecoder().decode(bounded.bytes);
  }

  let requestBody: unknown;
  try {
    requestBody = rawBody ? JSON.parse(rawBody) : undefined;
  } catch {
    return Response.json({ error: 'Invalid sync request body' }, { status: 400 });
  }

  const parsedBody = ModelEvalSyncRequestSchema.optional().safeParse(requestBody);
  if (!parsedBody.success) {
    return Response.json(
      { error: 'Invalid sync request', issues: parsedBody.error.issues },
      { status: 400 }
    );
  }

  const result = await runSync(env, parsedBody.data?.promotionName);
  return Response.json(ModelEvalSyncResultSchema.parse({ success: true, ...result }));
}

export default {
  async fetch(request: Request, env: CloudflareEnv, ctx?: ExecutionContext): Promise<Response> {
    return handleFetch(request, env, ctx);
  },

  async scheduled(controller: ScheduledController, env: CloudflareEnv): Promise<void> {
    const context = createScheduledJobRunContext();
    const environment = scheduledEnvironment(env);
    const metadata = {
      scheduled_time: controller.scheduledTime,
      schedule: controller.cron,
    };

    try {
      const result = await runSync(env);
      emitScheduledJobEvent(
        buildScheduledJobSuccessEvent({
          context,
          jobName: 'model_eval_ingest.sync',
          environment,
          metadata: {
            ...metadata,
            fetched_count: result.fetched,
            inserted_count: result.inserted,
            already_had_count: result.alreadyHad,
            cache_recompute_count: result.cacheRecomputes,
            no_op:
              result.fetched === 0 &&
              result.inserted === 0 &&
              result.alreadyHad === 0 &&
              result.cacheRecomputes === 0,
          },
        })
      );
    } catch (error) {
      emitScheduledJobEvent(
        buildScheduledJobFailureEvent({
          context,
          jobName: 'model_eval_ingest.sync',
          environment,
          metadata,
          error,
        })
      );
      throw error;
    }
  },
};
