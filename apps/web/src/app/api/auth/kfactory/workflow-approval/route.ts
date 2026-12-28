import * as z from 'zod';
import { timingSafeEqual } from '@kilocode/encryption';
import { SANDBOX_V1_SCOPES } from '@kilocode/uts-contracts';
import { isAppOriginSubmission } from '@kilocode/web-shared/lib/uts-bff/browser-session';
import { readBoundedBody } from '@kilocode/worker-utils/bounded-stream-reader';
import {
  approvalBrowserAuth,
  approvalCsrf,
  approvalEligibility,
  browserGrantHandle,
  kfactoryApprovalSetup,
  isApprovalBrowser,
  revokeKFactoryGrant,
} from '@/lib/kfactory-workflows/approval-authority';
import {
  approvalKey,
  approvalPath,
  canonicalUuid,
  readApproval,
  revokeApproval,
  sameBinding,
  startApprovalIssuance,
  transitionApproval,
} from '@/lib/kfactory-workflows/approval-state';

const submission = z.strictObject({
  request: canonicalUuid,
  csrf: z.string().regex(/^[\w-]{43}$/),
  action: z.enum(['approve', 'deny', 'revoke']),
});

function refused(error: string, status: number) {
  return Response.json({ error }, { status, headers: { 'Cache-Control': 'no-store' } });
}

type ApprovalAction = 'approve' | 'deny' | 'revoke' | 'unknown';
type ApprovalStage =
  | 'setup'
  | 'validation'
  | 'approval_lookup'
  | 'revoke'
  | 'transition'
  | 'eligibility'
  | 'issuance'
  | 'grant'
  | 'finalize';

function boundedErrorToken(value: unknown): string | null {
  if (typeof value !== 'string' || !/^[A-Za-z][A-Za-z0-9_]{0,31}$/.test(value)) return null;
  return value;
}

function logApprovalUnavailable(stage: ApprovalStage, action: ApprovalAction, error: unknown) {
  const errorName =
    error instanceof Error ? (boundedErrorToken(error.name) ?? 'Error') : 'UnknownError';
  const errorCode =
    error !== null && typeof error === 'object'
      ? boundedErrorToken((error as { code?: unknown }).code)
      : null;
  console.error(
    JSON.stringify({
      event: 'kfactory.workflow_approval.unavailable',
      stage,
      action,
      errorName,
      errorCode,
    })
  );
}

export async function POST(request: Request) {
  let stage: ApprovalStage = 'setup';
  let action: ApprovalAction = 'unknown';
  try {
    const setup = kfactoryApprovalSetup();
    if (!setup) return refused('not_found', 404);
    stage = 'validation';
    if (request.headers.has('authorization') || !isAppOriginSubmission(setup.browser, request)) {
      return refused('forbidden', 403);
    }
    if (
      !request.body ||
      request.headers.get('content-type')?.split(';')[0] !== 'application/x-www-form-urlencoded'
    ) {
      return refused('invalid_request', 400);
    }
    const body = await readBoundedBody(request.body, 1024, { deadlineMs: 3000 });
    if (!body.ok) return refused('invalid_request', body.reason === 'too_large' ? 413 : 400);
    const params = new URLSearchParams(new TextDecoder().decode(body.bytes));
    const parsed = submission.safeParse(Object.fromEntries(params));
    if (!parsed.success || params.size !== 3) return refused('invalid_request', 400);

    const { request: activation, csrf } = parsed.data;
    action = parsed.data.action;
    const location = new URL(approvalPath(activation), setup.browser.appOrigin).href;
    const back = () =>
      new Response(null, {
        status: 303,
        headers: { Location: location, 'Cache-Control': 'no-store' },
      });
    const key = approvalKey(setup.browser.appOrigin, setup.deployment, activation);
    stage = 'approval_lookup';
    const [auth, record] = await Promise.all([
      approvalBrowserAuth(request.headers),
      readApproval(key),
    ]);
    if (auth.sessionCheckUnavailable) return refused('approval_unavailable', 503);
    if (
      !record ||
      record.binding.organizationId !== setup.organizationId ||
      !isApprovalBrowser(auth, record)
    ) {
      return refused('forbidden', 403);
    }
    if (!timingSafeEqual(csrf, approvalCsrf(setup, record, auth))) return refused('forbidden', 403);
    stage = 'revoke';
    if (action === 'revoke') {
      if (
        record.phase !== 'issuing' &&
        record.phase !== 'approved' &&
        record.phase !== 'revoking'
      ) {
        return refused('invalid_state', 409);
      }
      await revokeApproval(key, record, row => revokeKFactoryGrant(setup, row));
      return back();
    }
    if (record.phase !== 'pending' || Date.now() >= record.expiresAt)
      return refused('invalid_state', 409);
    stage = 'transition';
    if (action === 'deny') {
      await transitionApproval(key, record, 'denied');
      return back();
    }

    stage = 'eligibility';
    const [eligibility, handle] = await Promise.all([
      approvalEligibility(auth, key, record),
      browserGrantHandle(setup, auth, request.headers.get('cookie')),
    ]);
    if (eligibility.status !== 'eligible' || !handle) return back();
    stage = 'issuance';
    const issuing = await startApprovalIssuance(
      key,
      eligibility.approval,
      eligibility.ssoPolicyPin
    );
    if (!issuing) return back();

    stage = 'grant';
    const result = await setup.browser.client.createWorkflowGrant(handle, {
      purpose: 'factory-workflow',
      scopes: [SANDBOX_V1_SCOPES.use],
      org: issuing.binding.organizationId,
      factory: issuing.binding.factory,
      idempotency_key: issuing.idempotencyKey,
    });
    stage = 'finalize';
    if (result.kind === 'ok' && !(await transitionApproval(key, issuing, 'approved'))) {
      const latest = await readApproval(key);
      if (latest?.phase === 'revoking' && sameBinding(latest.binding, issuing.binding))
        await revokeApproval(key, latest, row => revokeKFactoryGrant(setup, row));
    } else if (
      result.kind === 'invalid_session' ||
      (result.kind === 'failed' &&
        result.reason === 'refused' &&
        (result.httpStatus === 400 ||
          result.httpStatus === 403 ||
          result.httpStatus === 404 ||
          result.httpStatus === 409))
    ) {
      await transitionApproval(key, issuing, 'refused');
    }
    return back();
  } catch (error) {
    logApprovalUnavailable(stage, action, error);
    return refused('approval_unavailable', 503);
  }
}
