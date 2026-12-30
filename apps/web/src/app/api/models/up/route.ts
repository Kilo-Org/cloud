import { NextResponse } from 'next/server';
import { captureException } from '@sentry/nextjs';
import { z } from 'zod';
import { queryAnalyticsEngine, sqlDateTime, sqlString } from '@/lib/cloudflare/analytics-engine';
import {
  MODELS_HEALTH_OUTCOME_HEADER,
  O11Y_API_METRICS_DATASET,
  WEB_HEALTH_OUTCOME_STATUS,
  type WebHealthOutcome,
} from '@kilocode/sts-contracts';
import { API_METRICS_BLOB_COLUMNS } from '@kilocode/app-shared/observability';
import { getMonitoredModels } from '@kilocode/web-shared/lib/ai-gateway/preferred-models';
import { normalizeModelId } from '@kilocode/web-shared/lib/ai-gateway/model-utils';
import {
  authorizeInternalServiceRequest,
  authorizeLegacyBearerSecret,
} from '@/lib/internal-api-auth';
import {
  LIVE_PROBE_BUCKET_MS,
  getLiveProbeModelStats,
  type ModelHealthModelStats,
} from './model-health-cache';

const NO_STORE_HEADERS = { 'Cache-Control': 'no-store' } as const;

type ModelHealthMetrics = {
  healthy: boolean;
  monitored: boolean;
  currentRequests: number;
  previousRequests: number;
  baselineRequests: number;
  percentChange: number;
  absoluteDrop: number;
  uniqueUsersCurrent: number;
  uniqueUsersBaseline: number;
};

const HIGH_BASELINE = 300;
const LOW_BASELINE = 50;

// Only alert if the baseline window had at least this many distinct users.
// Prevents abuse actors (who operate many accounts from few IPs) from
// inflating baselines and triggering false drops when they pause.
const MIN_UNIQUE_USERS_FOR_ALERT = 20;

// Timeout for the Analytics Engine query. If the query takes longer, we fail
// open (report healthy) since a timeout is not evidence of a model being down.
const QUERY_TIMEOUT_MS = 10_000;

const MINUTE_MS = 60 * 1000;
const CURRENT_WINDOW_MS = 15 * MINUTE_MS;
const PREVIOUS_WINDOW_MS = 30 * MINUTE_MS;
const BASELINE_WINDOW_MS = 120 * MINUTE_MS;
// The baseline spans 90 minutes; dividing by 6 compares it per 15-minute window.
const BASELINE_WINDOW_COUNT = 6;

const BucketSchema = z.enum(['current', 'previous', 'baseline']);

const ModelBucketRowSchema = z.object({
  model: z.string(),
  bucket: BucketSchema,
  requests: z.coerce.number(),
  unique_users: z.coerce.number(),
});

type ModelStats = ModelHealthModelStats;

function emptyModelStats(): ModelStats {
  return {
    current: { requests: 0, uniqueUsers: 0 },
    previous: { requests: 0, uniqueUsers: 0 },
    baseline: { requests: 0, uniqueUsers: 0 },
  };
}

function toAnalyticsEngineModelId(model: string): string {
  return normalizeModelId(model.toLowerCase());
}

function buildHealthQuery(anchorMs: number, modelIds: readonly string[]): string {
  const end = sqlDateTime(anchorMs);
  const currentStart = sqlDateTime(anchorMs - CURRENT_WINDOW_MS);
  const previousStart = sqlDateTime(anchorMs - PREVIOUS_WINDOW_MS);
  const baselineStart = sqlDateTime(anchorMs - BASELINE_WINDOW_MS);

  // o11y_api_metrics schema: resolvedModel = model, isError = '1' on error,
  // kiloUserId = hashed user id. _sample_interval rescales sampled rows.
  return `
    SELECT
      ${API_METRICS_BLOB_COLUMNS.resolvedModel} AS model,
      if(timestamp >= ${currentStart}, 'current',
        if(timestamp >= ${previousStart}, 'previous', 'baseline')) AS bucket,
      SUM(_sample_interval) AS requests,
      count(DISTINCT ${API_METRICS_BLOB_COLUMNS.kiloUserId}) AS unique_users
    FROM ${O11Y_API_METRICS_DATASET}
    WHERE timestamp >= ${baselineStart}
      AND timestamp <= ${end}
      AND ${API_METRICS_BLOB_COLUMNS.isError} = '0'
      AND ${API_METRICS_BLOB_COLUMNS.resolvedModel} IN (${modelIds.map(sqlString).join(', ')})
    GROUP BY model, bucket
    FORMAT JSON
  `;
}

async function queryModelStats(
  anchorMs: number,
  modelIds: readonly string[]
): Promise<Map<string, ModelStats>> {
  const rows = await queryAnalyticsEngine(
    buildHealthQuery(anchorMs, modelIds),
    ModelBucketRowSchema,
    { timeoutMs: QUERY_TIMEOUT_MS }
  );
  const statsByModel = new Map<string, ModelStats>();
  for (const row of rows) {
    const stats = statsByModel.get(row.model) ?? emptyModelStats();
    stats[row.bucket] = { requests: row.requests, uniqueUsers: row.unique_users };
    statsByModel.set(row.model, stats);
  }
  return statsByModel;
}

function evaluateModelHealth(stats: ModelStats): ModelHealthMetrics {
  const currentRequests = Math.round(stats.current.requests);
  const previousRequests = Math.round(stats.previous.requests);
  const baselineRequests = Math.round(stats.baseline.requests / BASELINE_WINDOW_COUNT);
  const uniqueUsersCurrent = stats.current.uniqueUsers;
  const uniqueUsersBaseline = stats.baseline.uniqueUsers;
  const percentChange =
    baselineRequests > 0
      ? Math.round(((currentRequests - baselineRequests) / baselineRequests) * 100)
      : 0;
  const absoluteDrop = currentRequests - baselineRequests;

  // Per-model health: unhealthy when the baseline had enough distinct organic
  // users AND the model shows a significant traffic drop.
  const healthy = !(
    uniqueUsersBaseline >= MIN_UNIQUE_USERS_FOR_ALERT &&
    ((baselineRequests > HIGH_BASELINE && percentChange < -90) ||
      (baselineRequests > LOW_BASELINE &&
        baselineRequests < HIGH_BASELINE &&
        currentRequests === 0 &&
        previousRequests === 0))
  );

  return {
    healthy,
    monitored: true,
    currentRequests,
    previousRequests,
    baselineRequests,
    percentChange,
    absoluteDrop,
    uniqueUsersCurrent,
    uniqueUsersBaseline,
  };
}

export async function GET(request: Request): Promise<Response> {
  const auth = await authorizeInternalServiceRequest(
    request,
    'models_health',
    'models_health',
    () =>
      authorizeLegacyBearerSecret(request, {
        secretName: 'MODELS_HEALTH_SECRET',
        route: 'models_health',
        unauthorizedBody: { healthy: false },
        unauthorizedHeaders: NO_STORE_HEADERS,
      })
  );
  if (auth instanceof Response) return auth;

  const { searchParams } = new URL(request.url);
  // Optional `at` parameter: ISO 8601 timestamp to anchor the query window.
  // When omitted the query uses the current time. Must be within the last 24 hours.
  const atParam = searchParams.get('at');
  let anchorTime: Date | null = null;
  if (atParam) {
    const parsed = new Date(atParam);
    if (Number.isNaN(parsed.getTime())) {
      return NextResponse.json({ healthy: false }, { status: 400, headers: NO_STORE_HEADERS });
    }
    const ageMs = Date.now() - parsed.getTime();
    if (ageMs < 0 || ageMs > 24 * 60 * 60 * 1000) {
      return NextResponse.json({ healthy: false }, { status: 400, headers: NO_STORE_HEADERS });
    }
    anchorTime = parsed;
  }

  let monitoredModels: string[];
  try {
    monitoredModels = await getMonitoredModels();
  } catch (error) {
    captureException(error, {
      tags: { endpoint: 'models/up', source: 'model_health_check' },
    });
    console.error('[models/up] returning 500: monitored models unavailable', error);
    // Fail closed: without a monitored model list, a healthy response would check nothing.
    return NextResponse.json(
      {
        healthy: false,
        error: error instanceof Error ? error.message : 'Monitored models unavailable',
      },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }

  try {
    const queryStartTime = Date.now();
    // Analytics Engine stores the resolved model without `:free`-style suffixes,
    // so free and paid variants share one normalized ID and are reported together.
    const modelIds = [...new Set(monitoredModels.map(toAnalyticsEngineModelId))];
    let anchor: Date;
    let statsByModel: Map<string, ModelStats>;
    if (anchorTime) {
      // Explicit historical probes keep their exact anchor and bypass the cache.
      anchor = anchorTime;
      statsByModel = await queryModelStats(anchor.getTime(), modelIds);
    } else {
      const anchorMs = Math.floor(queryStartTime / LIVE_PROBE_BUCKET_MS) * LIVE_PROBE_BUCKET_MS;
      anchor = new Date(anchorMs);
      statsByModel = await getLiveProbeModelStats(
        anchorMs,
        modelIds,
        queryStartTime,
        queryModelStats
      );
    }

    const models: Record<string, ModelHealthMetrics> = {};
    for (const modelId of modelIds) {
      models[modelId] = evaluateModelHealth(statsByModel.get(modelId) ?? emptyModelStats());
    }

    const queryExecutionTimeMs = Date.now() - queryStartTime;
    const hasSignificantDrop = Object.values(models).some(m => !m.healthy);
    const outcome: WebHealthOutcome = hasSignificantDrop ? 'unhealthy' : 'healthy';
    const status = WEB_HEALTH_OUTCOME_STATUS[outcome];

    if (hasSignificantDrop) {
      const unhealthy = Object.entries(models)
        .filter(([, m]) => !m.healthy)
        .map(([model, m]) => ({
          model,
          currentRequests: m.currentRequests,
          previousRequests: m.previousRequests,
          baselineRequests: m.baselineRequests,
          percentChange: m.percentChange,
          uniqueUsersBaseline: m.uniqueUsersBaseline,
        }));
      console.error('[models/up] returning 503: unhealthy monitored models', {
        anchorTime: anchor.toISOString(),
        unhealthy,
      });
    }

    return NextResponse.json(
      {
        healthy: !hasSignificantDrop,
        models,
        metadata: {
          timestamp: anchor.toISOString(),
          queryExecutionTimeMs,
        },
      },
      {
        status,
        headers: {
          ...NO_STORE_HEADERS,
          [MODELS_HEALTH_OUTCOME_HEADER]: outcome,
        },
      }
    );
  } catch (error) {
    captureException(error, {
      tags: { endpoint: 'models/up', source: 'model_health_check' },
      extra: { monitoredModels },
    });

    // Fail open: a query timeout or Analytics Engine error is not evidence of a model being down.
    const outcome: WebHealthOutcome = 'indeterminate';
    return NextResponse.json(
      {
        healthy: true,
        models: {} as Record<string, ModelHealthMetrics>,
        metadata: {
          timestamp: new Date().toISOString(),
          queryExecutionTimeMs: -1,
        },
      },
      {
        status: WEB_HEALTH_OUTCOME_STATUS[outcome],
        headers: { ...NO_STORE_HEADERS, [MODELS_HEALTH_OUTCOME_HEADER]: outcome },
      }
    );
  }
}
