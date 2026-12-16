import { captureException } from '@sentry/nextjs';
import { NextResponse } from 'next/server';
import { timingSafeEqual } from '@kilocode/encryption';
import { extractBearerToken } from '@kilocode/worker-utils/extract-bearer-token';
import {
  INTERNAL_CALLER_HEADER,
  callerLabel,
  observeInternalAuth,
} from '@kilocode/worker-utils/internal-auth-observation';
import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';
import { db, sql } from '@kilocode/web-shared/lib/drizzle';
import { authorizeInternalServiceRequest } from '@/lib/internal-api-auth';
import { evaluateDispatchHealth } from '@/lib/cloud-agent/dispatch-health/detector';
import { WEB_HEALTH_OUTCOME_HEADER } from '@kilocode/sts-contracts';
import {
  buildCompletedHealthyResponse,
  buildCompletedUnhealthyResponse,
  buildFailedOpenHealthyResponse,
} from '@/lib/cloud-agent/dispatch-health/health-response';

const DETECTOR_STATEMENT_TIMEOUT_MS = 10_000;
const NO_STORE_HEADERS = { 'Cache-Control': 'no-store' };

/** The non-production monitor's bearer secret. Production uses STS without reading it. */
async function authorizeLegacy(request: Request): Promise<NextResponse | null> {
  const token = extractBearerToken(request.headers.get('authorization'));
  const secret = token
    ? await readServerSecret('CLOUD_AGENT_DISPATCH_HEALTH_SECRET').catch(() => '')
    : '';
  if (!token || !secret || !timingSafeEqual(token, secret)) {
    return NextResponse.json({ healthy: false }, { status: 401, headers: NO_STORE_HEADERS });
  }
  observeInternalAuth(
    'web',
    'dispatch_health',
    'legacy_shared_secret',
    callerLabel(request.headers.get(INTERNAL_CALLER_HEADER))
  );
  return null;
}

export async function GET(request: Request): Promise<Response> {
  const auth = await authorizeInternalServiceRequest(
    request,
    'dispatch_health',
    'dispatch_health',
    () => authorizeLegacy(request)
  );
  if (auth instanceof Response) return auth;

  try {
    const evaluation = await db.transaction(async tx => {
      await tx.execute(sql.raw(`SET LOCAL statement_timeout = '${DETECTOR_STATEMENT_TIMEOUT_MS}'`));
      return evaluateDispatchHealth(tx);
    });

    if (!evaluation.tripped) {
      return NextResponse.json(buildCompletedHealthyResponse(), {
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
    return NextResponse.json(buildCompletedUnhealthyResponse(evaluation.details), {
      status: 503,
      headers: { ...NO_STORE_HEADERS, [WEB_HEALTH_OUTCOME_HEADER]: 'unhealthy' },
    });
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
