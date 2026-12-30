import { captureException } from '@sentry/nextjs';
import { NextResponse } from 'next/server';
import { db, sql } from '@kilocode/web-shared/lib/drizzle';
import { authorizeInternalStsOnlyRequest } from '@/lib/internal-api-auth';
import {
  evaluateDispatchHealth,
  type DispatchHealthEvaluation,
} from '@/lib/cloud-agent/dispatch-health/detector';
import { WEB_HEALTH_OUTCOME_HEADER } from '@kilocode/sts-contracts';
import {
  buildCompletedHealthyResponse,
  buildCompletedUnhealthyResponse,
  buildFailedOpenHealthyResponse,
} from '@/lib/cloud-agent/dispatch-health/health-response';
import { getOrCreateDispatchHealthEvaluation } from '@/lib/cloud-agent/dispatch-health/cache';

const DETECTOR_STATEMENT_TIMEOUT_MS = 10_000;
const NO_STORE_HEADERS = { 'Cache-Control': 'no-store' };

function buildEvaluationResponse(evaluation: DispatchHealthEvaluation, timestamp: Date): Response {
  if (!evaluation.tripped) {
    return NextResponse.json(buildCompletedHealthyResponse(timestamp), {
      status: 200,
      headers: { ...NO_STORE_HEADERS, [WEB_HEALTH_OUTCOME_HEADER]: 'healthy' },
    });
  }

  console.warn('[cloud-agent/dispatch-health] returning 503: detector tripped', {
    eligibleRunCount: evaluation.details.eligibleRunCount,
    stuckRunCount: evaluation.details.stuckRunCount,
    affectedSessionCount: evaluation.details.affectedSessionCount,
    stuckRate: evaluation.details.stuckRate,
    oldestStuckQueuedAt: evaluation.details.oldestStuckQueuedAt,
  });
  return NextResponse.json(buildCompletedUnhealthyResponse(evaluation.details, timestamp), {
    status: 503,
    headers: { ...NO_STORE_HEADERS, [WEB_HEALTH_OUTCOME_HEADER]: 'unhealthy' },
  });
}

export async function GET(request: Request): Promise<Response> {
  const auth = await authorizeInternalStsOnlyRequest(request, 'dispatch_health', 'dispatch_health');
  if (auth instanceof Response) return auth;

  try {
    const { evaluation, timestamp } = await getOrCreateDispatchHealthEvaluation(async () => {
      return db.transaction(async tx => {
        await tx.execute(
          sql.raw(`SET LOCAL statement_timeout = '${DETECTOR_STATEMENT_TIMEOUT_MS}'`)
        );
        return evaluateDispatchHealth(tx);
      });
    });

    return buildEvaluationResponse(evaluation, timestamp);
  } catch (error) {
    captureException(error, {
      tags: {
        endpoint: 'cloud-agent/dispatch-health',
        source: 'cloud_agent_dispatch_health_check',
        detector: 'stuck_dispatch_rate',
      },
    });
    return NextResponse.json(buildFailedOpenHealthyResponse(), {
      status: 200,
      headers: { ...NO_STORE_HEADERS, [WEB_HEALTH_OUTCOME_HEADER]: 'indeterminate' },
    });
  }
}
