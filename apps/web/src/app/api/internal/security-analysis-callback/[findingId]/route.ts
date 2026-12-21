import type { NextRequest } from 'next/server';
import { NextResponse } from 'next/server';
import { SECURITY_AUTO_ANALYSIS_WORKER_URL } from '@kilocode/web-shared/lib/config.server';
import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';
import { ServiceFetchTimeoutError, fetchWithinBudget } from '@/lib/bounded-service-fetch';
import { deriveCallbackToken, verifyCallbackToken } from '@kilocode/worker-utils/callback-token';
import {
  SECURITY_ANALYSIS_ATTEMPT_PROOF_HEADER,
  SECURITY_ANALYSIS_ATTEMPT_PROOF_SCOPE,
  SECURITY_ANALYSIS_CALLBACK_SCOPE,
  SECURITY_CALLBACK_ATTEMPT_QUERY_PARAM,
  SECURITY_CALLBACK_TOKEN_HEADER,
  securityCallbackAttemptQuery,
  securityCallbackResourceParts,
  securityCallbackWorkerPath,
} from '@kilocode/worker-utils/security-callback-binding';
import { authorizeInternalServiceRequest } from '@/lib/internal-api-auth';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { security_analysis_queue, security_findings } from '@kilocode/db/schema';
import { timingSafeEqual } from '@kilocode/encryption';
import { eq } from 'drizzle-orm';
import { z } from 'zod';

const ExecutionCallbackPayloadSchema = z.object({
  sessionId: z.string(),
  cloudAgentSessionId: z.string(),
  executionId: z.string(),
  status: z.enum(['completed', 'failed', 'interrupted']),
  errorMessage: z.string().optional(),
  kiloSessionId: z.string().optional(),
  lastSeenBranch: z.string().optional(),
});

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ findingId: string }> }
) {
  try {
    const { findingId } = await params;
    const attemptToken = req.nextUrl.searchParams.get(SECURITY_CALLBACK_ATTEMPT_QUERY_PARAM);
    if (!attemptToken) {
      return NextResponse.json({ error: 'Missing callback attempt token' }, { status: 400 });
    }

    const resourceParts = securityCallbackResourceParts(findingId, attemptToken);
    let callbackToken = req.headers.get(SECURITY_CALLBACK_TOKEN_HEADER);
    const admission = await authorizeInternalServiceRequest(
      req,
      'security_analysis_callback',
      'security_analysis_callback',
      async () => {
        const secret = callbackToken
          ? await readServerSecret('CALLBACK_TOKEN_SECRET').catch(() => '')
          : '';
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

    let callbackSecret: string | undefined;
    if (admission.credential === 'sts') {
      const proof = req.headers.get(SECURITY_ANALYSIS_ATTEMPT_PROOF_HEADER);
      if (!proof || !z.uuid().safeParse(findingId).success) {
        return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
      }
      callbackSecret = await readServerSecret('CALLBACK_TOKEN_SECRET').catch(() => '');
      if (!callbackSecret) {
        return NextResponse.json({ error: 'Service temporarily unavailable' }, { status: 503 });
      }
      if (
        !(await verifyCallbackToken({
          token: proof,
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

    const rawPayload: unknown = await req.json().catch(() => null);
    const parsedPayload = ExecutionCallbackPayloadSchema.safeParse(rawPayload);
    if (!parsedPayload.success) {
      return NextResponse.json({ error: 'Invalid callback payload' }, { status: 400 });
    }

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
    const workerCallbackPath = securityCallbackWorkerPath('analysis', findingId);
    const workerCallbackQuery = securityCallbackAttemptQuery(attemptToken);
    const workerResponse = await fetchWithinBudget(
      `${SECURITY_AUTO_ANALYSIS_WORKER_URL}${workerCallbackPath}?${workerCallbackQuery}`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          [SECURITY_CALLBACK_TOKEN_HEADER]: callbackToken ?? '',
        },
        body: JSON.stringify(parsedPayload.data),
      }
    );
    const workerBody: unknown = await workerResponse.json();
    return NextResponse.json(workerBody, { status: workerResponse.status });
  } catch (error) {
    if (error instanceof ServiceFetchTimeoutError) {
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
