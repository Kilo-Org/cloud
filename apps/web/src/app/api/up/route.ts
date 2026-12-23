import { timingSafeEqual } from '@kilocode/encryption';
import { extractBearerToken } from '@kilocode/worker-utils/extract-bearer-token';
import {
  INTERNAL_CALLER_HEADER,
  callerLabel,
  observeInternalAuth,
} from '@kilocode/worker-utils/internal-auth-observation';
import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';
import { db, sql } from '@kilocode/web-shared/lib/drizzle';
import { microdollar_usage } from '@kilocode/db/schema';
import { NextResponse } from 'next/server';
import { and, gte, gt } from 'drizzle-orm';
import { captureException } from '@sentry/nextjs';
import { WEB_HEALTH_OUTCOME_HEADER } from '@kilocode/sts-contracts';
import { authorizeInternalServiceRequest } from '@/lib/internal-api-auth';

const CACHE_TTL_MS = 60_000;
const NO_STORE_HEADERS = { 'Cache-Control': 'no-store' };

type StatusDetails = { database: boolean; recentAIActivity: boolean };
type ProbeResult = { body: StatusDetails; status: 200 | 503 };

let cached: { result: ProbeResult; expiresAt: number } | undefined;
let inFlight: Promise<ProbeResult> | undefined;

async function evaluateUptime(): Promise<ProbeResult> {
  const statusDetails: StatusDetails = {
    database: false,
    recentAIActivity: false,
  };
  try {
    const db_usage_shows_recent_llm_usage = await db.query.microdollar_usage.findFirst({
      columns: { id: true },
      where: and(
        gte(microdollar_usage.created_at, sql`NOW() - INTERVAL '5 minutes'`),
        gt(microdollar_usage.cost, 0.0) // openrouter 401's are still logged, so we need to filter those out
      ),
    });

    statusDetails.database = true;
    statusDetails.recentAIActivity = !!db_usage_shows_recent_llm_usage;
  } catch (error) {
    captureException(error, { tags: { endpoint: 'up', source: 'uptime_probe' } });
  }

  const status = statusDetails.database && statusDetails.recentAIActivity ? 200 : 503;
  return { body: statusDetails, status };
}

/** The external monitor's bearer secret; the `web-health-check` STS token retires it. */
async function authorizeLegacy(request: Request): Promise<NextResponse | null> {
  const token = extractBearerToken(request.headers.get('authorization'));
  const secret = token ? await readServerSecret('UPTIME_PROBE_SECRET').catch(() => '') : '';
  if (!token || !secret || !timingSafeEqual(token, secret)) {
    return NextResponse.json(
      { database: false, recentAIActivity: false },
      { status: 401, headers: { ...NO_STORE_HEADERS, 'WWW-Authenticate': 'Bearer' } }
    );
  }
  observeInternalAuth(
    'web',
    'uptime_probe',
    'legacy_shared_secret',
    callerLabel(request.headers.get(INTERNAL_CALLER_HEADER))
  );
  return null;
}

export async function GET(request: Request): Promise<Response> {
  const auth = await authorizeInternalServiceRequest(request, 'uptime_probe', 'uptime_probe', () =>
    authorizeLegacy(request)
  );
  if (auth instanceof Response) return auth;

  let result: ProbeResult;
  if (cached && Date.now() < cached.expiresAt) {
    result = cached.result;
  } else {
    inFlight ??= evaluateUptime()
      .then(evaluation => {
        cached = { result: evaluation, expiresAt: Date.now() + CACHE_TTL_MS };
        return evaluation;
      })
      .finally(() => {
        inFlight = undefined;
      });
    result = await inFlight;
  }

  return NextResponse.json(result.body, {
    status: result.status,
    headers: {
      ...NO_STORE_HEADERS,
      [WEB_HEALTH_OUTCOME_HEADER]: result.status === 200 ? 'healthy' : 'unhealthy',
    },
  });
}
