import type { NextRequest } from 'next/server';
import { NextResponse } from 'next/server';
import { captureException } from '@sentry/nextjs';
import { sanitizeErrorForTelemetry } from '@/lib/sanitize-error-for-telemetry';
import { SECURITY_AUTO_ANALYSIS_WORKER_URL } from '@kilocode/web-shared/lib/config.server';
import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';
import { ServiceFetchTimeoutError, fetchWithinBudget } from '@/lib/bounded-service-fetch';
import { deriveCallbackToken, verifyCallbackToken } from '@kilocode/worker-utils/callback-token';
import { authorizeInternalServiceRequest } from '@/lib/internal-api-auth';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { security_analysis_queue, security_findings } from '@kilocode/db/schema';
import { timingSafeEqual } from '@kilocode/encryption';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { ExecutionCallbackPayloadSchema } from '@kilocode/worker-utils/cloud-agent-failure';
import {
  buildSecurityAnalysisCallbackUrl,
  SECURITY_ANALYSIS_ATTEMPT_PROOF_HEADER,
  SECURITY_ANALYSIS_ATTEMPT_PROOF_SCOPE,
  SECURITY_ANALYSIS_CALLBACK_SCOPE,
  SECURITY_CALLBACK_ATTEMPT_QUERY_PARAM,
  SECURITY_CALLBACK_TOKEN_HEADER,
  securityCallbackResourceParts,
} from '@kilocode/worker-utils/security-callback-binding';

const CALLBACK_ROUTE = '/api/internal/security-analysis-callback/[findingId]';

type CallbackStage =
  | 'params'
  | 'authorization'
  | 'payload_parse'
  | 'attempt_lookup'
  | 'worker_forward'
  | 'worker_response_parse';

type CallbackErrorKind = 'service_fetch_timeout' | 'syntax_error' | 'error' | 'unknown';

function normalizeTelemetryError(error: unknown): unknown {
  if (error instanceof Error) return error;
  if (typeof error !== 'object' || error === null) return error;
  const candidate = error as { name?: unknown; message?: unknown; stack?: unknown };
  if (typeof candidate.name !== 'string' && typeof candidate.message !== 'string') return error;
  const normalized = new Error(
    typeof candidate.message === 'string' ? candidate.message : 'Unknown error'
  );
  if (typeof candidate.name === 'string') normalized.name = candidate.name;
  if (typeof candidate.stack === 'string') normalized.stack = candidate.stack;
  return normalized;
}

function classifyErrorKind(error: unknown): CallbackErrorKind {
  if (error instanceof ServiceFetchTimeoutError) return 'service_fetch_timeout';
  if (error instanceof SyntaxError || (error instanceof Error && error.name === 'SyntaxError')) {
    return 'syntax_error';
  }
  if (error instanceof Error) return 'error';
  return 'unknown';
}

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ findingId: string }> }
) {
  let stage: CallbackStage = 'params';
  let findingId: string | undefined;
  let attemptToken: string | null | undefined;
  let callbackToken: string | null | undefined;
  let presentedCallbackToken: string | null | undefined;
  let callbackSecret: string | undefined;
  // Legacy admission loads its secret inside the authorize callback. Keep it
  // only for redaction so `callbackSecret` remains the STS-only DB guard.
  let legacyCallbackSecret: string | undefined;
  let attemptProof: string | null | undefined;
  let authorizationHeader: string | null | undefined;

  try {
    ({ findingId } = await params);
    stage = 'authorization';
    attemptToken = req.nextUrl.searchParams.get(SECURITY_CALLBACK_ATTEMPT_QUERY_PARAM);
    if (!attemptToken) {
      return NextResponse.json({ error: 'Missing callback attempt token' }, { status: 400 });
    }

    authorizationHeader = req.headers.get('authorization');
    const resourceParts = securityCallbackResourceParts(findingId, attemptToken);
    presentedCallbackToken = req.headers.get(SECURITY_CALLBACK_TOKEN_HEADER);
    callbackToken = presentedCallbackToken;
    const admission = await authorizeInternalServiceRequest(
      req,
      'security_analysis_callback',
      'security_analysis_callback',
      async () => {
        const secret = callbackToken
          ? await readServerSecret('CALLBACK_TOKEN_SECRET').catch(() => '')
          : '';
        legacyCallbackSecret = secret;
        const valid =
          !!secret &&
          (await verifyCallbackToken({
            token: callbackToken,
            secret,
            scope: SECURITY_ANALYSIS_CALLBACK_SCOPE,
            resourceParts,
            observation: { receiver: 'web', caller: req.headers.get('x-kilo-caller') },
          }));
        return valid ? null : NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
      }
    );
    if (admission instanceof NextResponse) return admission;

    if (admission.credential === 'sts') {
      attemptProof = req.headers.get(SECURITY_ANALYSIS_ATTEMPT_PROOF_HEADER);
      if (!attemptProof || !z.uuid().safeParse(findingId).success) {
        return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
      }
      callbackSecret = await readServerSecret('CALLBACK_TOKEN_SECRET').catch(() => '');
      if (!callbackSecret) {
        return NextResponse.json({ error: 'Service temporarily unavailable' }, { status: 503 });
      }
      if (
        !(await verifyCallbackToken({
          token: attemptProof,
          secret: callbackSecret,
          scope: SECURITY_ANALYSIS_ATTEMPT_PROOF_SCOPE,
          resourceParts,
        }))
      ) {
        return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
      }
    }

    if (!SECURITY_AUTO_ANALYSIS_WORKER_URL) {
      return NextResponse.json(
        { error: 'Security analysis Worker is not configured' },
        { status: 503 }
      );
    }

    stage = 'payload_parse';
    const rawPayload: unknown = await req.json().catch(() => null);
    const parsedPayload = ExecutionCallbackPayloadSchema.safeParse(rawPayload);
    if (!parsedPayload.success) {
      return NextResponse.json({ error: 'Invalid callback payload' }, { status: 400 });
    }

    stage = 'attempt_lookup';
    if (callbackSecret) {
      const [finding] = await db
        .select({
          sessionId: security_findings.session_id,
          kiloSessionId: security_findings.cli_session_id,
          analysisStatus: security_findings.analysis_status,
          attempt: security_analysis_queue.claim_token,
          queueStatus: security_analysis_queue.queue_status,
        })
        .from(security_findings)
        .innerJoin(
          security_analysis_queue,
          eq(security_analysis_queue.finding_id, security_findings.id)
        )
        .where(eq(security_findings.id, findingId))
        .limit(1);
      if (!finding?.attempt || !timingSafeEqual(finding.attempt, attemptToken)) {
        return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
      }
      if (!finding.sessionId && finding.analysisStatus === 'pending') {
        return NextResponse.json({ error: 'Session registration pending' }, { status: 503 });
      }
      if (
        !finding.sessionId ||
        finding.sessionId !== parsedPayload.data.cloudAgentSessionId ||
        (parsedPayload.data.kiloSessionId &&
          finding.kiloSessionId &&
          finding.kiloSessionId !== parsedPayload.data.kiloSessionId)
      ) {
        return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
      }
      if (finding.queueStatus !== 'pending' && finding.queueStatus !== 'running') {
        if (
          (finding.queueStatus === 'completed' || finding.queueStatus === 'failed') &&
          finding.analysisStatus === finding.queueStatus
        ) {
          return NextResponse.json({ success: true, message: 'Callback already settled' });
        }
        return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
      }
      // The separate Web-to-Worker hop still uses its existing credential. The Worker
      // fences settlement against the persisted attempt, including queued retries.
      callbackToken = await deriveCallbackToken({
        secret: callbackSecret,
        scope: SECURITY_ANALYSIS_CALLBACK_SCOPE,
        resourceParts,
      });
    }

    // Bounded: a Worker that never answers aborts inside the budget instead of
    // holding the callback ingress open until the platform timeout.
    stage = 'worker_forward';
    const workerResponse = await fetchWithinBudget(
      buildSecurityAnalysisCallbackUrl(SECURITY_AUTO_ANALYSIS_WORKER_URL, findingId, attemptToken),
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          [SECURITY_CALLBACK_TOKEN_HEADER]: callbackToken ?? '',
        },
        body: JSON.stringify(parsedPayload.data),
      }
    );
    stage = 'worker_response_parse';
    const workerBody: unknown = await workerResponse.json();
    return NextResponse.json(workerBody, { status: workerResponse.status });
  } catch (error) {
    const isTimeout = error instanceof ServiceFetchTimeoutError;
    const status = isTimeout ? 504 : 500;
    const failedStage = stage;
    const telemetryError = normalizeTelemetryError(error);
    const errorKind = classifyErrorKind(telemetryError);
    const secrets = [
      findingId,
      attemptToken,
      callbackToken,
      presentedCallbackToken,
      callbackSecret,
      legacyCallbackSecret,
      attemptProof,
      authorizationHeader,
    ].filter((value): value is string => typeof value === 'string' && value.length > 0);
    const sanitizedError = sanitizeErrorForTelemetry(telemetryError, secrets);
    const record = {
      event: 'security_analysis_callback_failed',
      route: CALLBACK_ROUTE,
      stage: failedStage,
      status,
      errorKind,
      error_kind: errorKind,
      errorName: sanitizedError.name,
      error: sanitizedError.message,
      ...(isTimeout ? { timeoutStage: failedStage, timeout_stage: failedStage } : {}),
    };
    console.error(JSON.stringify(record));
    captureException(sanitizedError, {
      level: isTimeout ? 'warning' : 'error',
      tags: {
        source: 'security-analysis-callback-api',
        route: CALLBACK_ROUTE,
        stage: failedStage,
        status: String(status),
        errorKind,
        error_kind: errorKind,
        ...(isTimeout ? { timeoutStage: failedStage, timeout_stage: failedStage } : {}),
      },
    });

    if (isTimeout) {
      // The callback was never admitted, so the caller must retry; a 504 says
      // so without echoing an upstream body.
      return NextResponse.json(
        { error: 'Security analysis Worker did not respond in time' },
        { status: 504 }
      );
    }
    return NextResponse.json(
      {
        error: 'Failed to admit callback',
        message: error instanceof Error ? error.message : String(error),
      },
      { status: 500 }
    );
  }
}
