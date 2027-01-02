import type { NextRequest } from 'next/server';
import { NextResponse } from 'next/server';
import { captureException } from '@sentry/nextjs';
import { SECURITY_AUTO_ANALYSIS_WORKER_URL } from '@kilocode/web-shared/lib/config.server';
import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';
import { ServiceFetchTimeoutError, fetchWithinBudget } from '@/lib/bounded-service-fetch';
import { readBoundedResponseJson } from '@/lib/bounded-response-body';
import { sanitizeErrorForTelemetry } from '@/lib/sanitize-error-for-telemetry';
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

type CallbackStage =
  | 'params'
  | 'auth'
  | 'payload'
  | 'finding_lookup'
  | 'worker_forward'
  | 'worker_response';

const MAX_ERROR_MESSAGE_LENGTH = 1000;
const MAX_WORKER_RESPONSE_BYTES = 1024 * 1024;

function normalizeErrorForTelemetry(error: unknown): unknown {
  if (error instanceof Error || typeof error !== 'object' || error === null) return error;
  const candidate = error as {
    name?: unknown;
    message?: unknown;
    code?: unknown;
    stack?: unknown;
    cause?: unknown;
  };
  if (typeof candidate.name !== 'string' || typeof candidate.message !== 'string') return error;
  const normalized = new Error(candidate.message, { cause: candidate.cause });
  normalized.name = candidate.name;
  if (typeof candidate.stack === 'string') normalized.stack = candidate.stack;
  if (typeof candidate.code === 'string') {
    (normalized as Error & { code?: string }).code = candidate.code;
  }
  return normalized;
}

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ findingId: string }> }
) {
  let stage: CallbackStage = 'params';
  let findingIdForTelemetry: string | undefined;
  let attemptToken: string | undefined;
  let callbackToken: string | null = null;
  let attemptProof: string | null = null;
  let callbackSecret: string | undefined;
  let callbackTokenSecret: string | undefined;

  try {
    const { findingId } = await params;
    findingIdForTelemetry = findingId;
    stage = 'params';
    attemptToken = req.nextUrl.searchParams.get(SECURITY_CALLBACK_ATTEMPT_QUERY_PARAM) ?? undefined;
    if (!attemptToken) {
      return NextResponse.json({ error: 'Missing callback attempt token' }, { status: 400 });
    }

    stage = 'auth';
    const resourceParts = securityCallbackResourceParts(findingId, attemptToken);
    callbackToken = req.headers.get(SECURITY_CALLBACK_TOKEN_HEADER);
    const admission = await authorizeInternalServiceRequest(
      req,
      'security_analysis_callback',
      'security_analysis_callback',
      async () => {
        const secret = callbackToken
          ? await readServerSecret('CALLBACK_TOKEN_SECRET').catch(() => '')
          : '';
        callbackTokenSecret = secret || undefined;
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
      callbackTokenSecret = callbackSecret || undefined;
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

    stage = 'payload';
    const rawPayload: unknown = await req.json().catch(() => null);
    const parsedPayload = ExecutionCallbackPayloadSchema.safeParse(rawPayload);
    if (!parsedPayload.success) {
      return NextResponse.json({ error: 'Invalid callback payload' }, { status: 400 });
    }

    if (callbackSecret) {
      stage = 'finding_lookup';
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
    stage = 'worker_response';
    const workerBody: unknown = await readBoundedResponseJson(
      workerResponse,
      MAX_WORKER_RESPONSE_BYTES
    );
    return NextResponse.json(workerBody, { status: workerResponse.status });
  } catch (error) {
    const secrets = [
      attemptToken,
      attemptToken ? encodeURIComponent(attemptToken) : undefined,
      callbackToken ?? undefined,
      attemptProof ?? undefined,
      callbackSecret,
      callbackTokenSecret,
    ].filter((secret): secret is string => typeof secret === 'string' && secret.length > 0);
    const sanitizedError = sanitizeErrorForTelemetry(normalizeErrorForTelemetry(error), secrets);
    const isTimeout = error instanceof ServiceFetchTimeoutError;
    const status = isTimeout ? 504 : 500;
    const errorKind = isTimeout ? 'worker_timeout' : 'unexpected_error';
    const timeoutStage = isTimeout ? error.stage : undefined;
    const budgetMs = isTimeout ? error.budgetMs : undefined;
    const errorCode =
      'code' in sanitizedError && typeof sanitizedError.code === 'string'
        ? sanitizedError.code
        : undefined;

    console.error(
      JSON.stringify({
        event: 'security_analysis_callback_failed',
        route: 'security_analysis_callback',
        stage,
        status,
        errorKind,
        errorName: sanitizedError.name,
        ...(errorCode ? { errorCode } : {}),
        ...(timeoutStage ? { timeoutStage } : {}),
        ...(budgetMs !== undefined ? { budgetMs } : {}),
        errorMessage: sanitizedError.message.slice(0, MAX_ERROR_MESSAGE_LENGTH),
      })
    );
    captureException(sanitizedError, {
      tags: {
        source: 'security-analysis-callback-api',
        route: 'security_analysis_callback',
        stage,
        status: String(status),
        errorKind,
        ...(timeoutStage ? { timeoutStage } : {}),
      },
      extra: {
        ...(findingIdForTelemetry !== undefined && z.uuid().safeParse(findingIdForTelemetry).success
          ? { findingId: findingIdForTelemetry }
          : {}),
        ...(errorCode ? { errorCode } : {}),
        ...(timeoutStage ? { timeoutStage } : {}),
        ...(budgetMs !== undefined ? { budgetMs } : {}),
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
