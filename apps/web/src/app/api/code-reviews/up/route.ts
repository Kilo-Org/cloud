import { timingSafeEqual } from '@kilocode/encryption';
import { extractBearerToken } from '@kilocode/worker-utils/extract-bearer-token';
import {
  INTERNAL_CALLER_HEADER,
  callerLabel,
  observeInternalAuth,
} from '@kilocode/worker-utils/internal-auth-observation';
import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';
import { captureException } from '@sentry/nextjs';
import { NextResponse } from 'next/server';
import { APP_URL } from '@kilocode/web-shared/lib/constants';
import { WEB_HEALTH_OUTCOME_HEADER, type WebHealthOutcome } from '@kilocode/sts-contracts';
import { authorizeInternalServiceRequest } from '@/lib/internal-api-auth';
import { db, sql } from '@kilocode/web-shared/lib/drizzle';
import {
  evaluateErrorSpike,
  evaluateSlowReviews,
  type CodeReviewAlertEvaluation,
} from '@/lib/code-reviews/alerting/detectors';
import {
  buildHealthAlert,
  buildHealthResponse,
  type CodeReviewHealthResponse,
} from '@/lib/code-reviews/alerting/health-response';

const DETECTOR_STATEMENT_TIMEOUT_MS = 10_000;
const CACHE_TTL_MS = 60_000;
const NO_STORE_HEADERS = { 'Cache-Control': 'no-store' } as const;
const UNAUTHORIZED_HEADERS = { ...NO_STORE_HEADERS, 'WWW-Authenticate': 'Bearer' } as const;

type HealthResult = {
  body: CodeReviewHealthResponse;
  status: 200 | 503;
  outcome: WebHealthOutcome;
};

let cached: { result: HealthResult; expiresAt: number } | undefined;
let inFlight: Promise<HealthResult> | undefined;

type AlertingDb = Pick<typeof db, 'execute'>;

type Detector = {
  name: string;
  evaluate: (database: AlertingDb) => Promise<CodeReviewAlertEvaluation>;
};

const DETECTORS: Detector[] = [
  { name: 'slow_reviews', evaluate: evaluateSlowReviews },
  { name: 'error_spike', evaluate: evaluateErrorSpike },
];

async function evaluateHealth(): Promise<HealthResult> {
  // alerts the others would have produced. Failed detectors are captured to
  // Sentry; we still return whatever alerts the surviving detectors produced.
  const evaluations = await Promise.all(
    DETECTORS.map(async detector => {
      try {
        const evaluation = await db.transaction(async tx => {
          await tx.execute(
            sql.raw(`SET LOCAL statement_timeout = '${DETECTOR_STATEMENT_TIMEOUT_MS}'`)
          );
          return detector.evaluate(tx);
        });
        return { evaluation, failed: false };
      } catch (error) {
        captureException(error, {
          tags: {
            endpoint: 'code-reviews/up',
            source: 'code_review_health_check',
            detector: detector.name,
          },
        });
        return {
          evaluation: { tripped: false } satisfies CodeReviewAlertEvaluation,
          failed: true,
        };
      }
    })
  );

  const alerts = evaluations.flatMap(({ evaluation }) =>
    evaluation.tripped ? [buildHealthAlert(evaluation.details, APP_URL)] : []
  );

  const response = buildHealthResponse(alerts);

  if (alerts.length > 0) {
    console.warn('[code-reviews/up] returning 503: code review pipeline detectors tripped', {
      kinds: alerts.map(alert => alert.kind),
    });
    return { body: response, status: 503, outcome: 'unhealthy' };
  }

  // Fail open even when every detector errored: a query timeout or DB error is
  // not evidence of a code review pipeline outage, and treating it as one
  // would create false BetterStack incidents. The errors are already captured
  // to Sentry above. A run missing a detector still completes without evidence
  // of a healthy pipeline, so it reports `indeterminate`, never `healthy`.
  return {
    body: response,
    status: 200,
    outcome: evaluations.some(({ failed }) => failed) ? 'indeterminate' : 'healthy',
  };
}

/** The external monitor's bearer secret; the `web-health-check` STS token retires it. */
async function authorizeLegacy(request: Request): Promise<NextResponse | null> {
  const token = extractBearerToken(request.headers.get('authorization'));
  const secret = token ? await readServerSecret('CODE_REVIEW_HEALTH_SECRET').catch(() => '') : '';
  if (!token || !secret || !timingSafeEqual(token, secret)) {
    return NextResponse.json({ healthy: false }, { status: 401, headers: UNAUTHORIZED_HEADERS });
  }
  observeInternalAuth(
    'web',
    'code_review_health',
    'legacy_shared_secret',
    callerLabel(request.headers.get(INTERNAL_CALLER_HEADER))
  );
  return null;
}

export async function GET(request: Request): Promise<Response> {
  const auth = await authorizeInternalServiceRequest(
    request,
    'code_review_health',
    'code_review_health',
    () => authorizeLegacy(request)
  );
  if (auth instanceof Response) return auth;

  let result: HealthResult;
  if (cached && Date.now() < cached.expiresAt) {
    result = cached.result;
  } else {
    inFlight ??= evaluateHealth()
      .then(result => {
        cached = { result, expiresAt: Date.now() + CACHE_TTL_MS };
        return result;
      })
      .finally(() => {
        inFlight = undefined;
      });
    result = await inFlight;
  }
  return NextResponse.json(result.body, {
    status: result.status,
    headers: { ...NO_STORE_HEADERS, [WEB_HEALTH_OUTCOME_HEADER]: result.outcome },
  });
}
