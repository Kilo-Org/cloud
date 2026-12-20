import 'server-only';
import { TRPCError } from '@trpc/server';
import { STS_SECURITY_AUTO_ANALYSIS_INTERNAL_CALL } from '@kilocode/sts-contracts';
import {
  SECURITY_REMEDIATION_ADMISSION_REJECTION_REASONS,
  type SecurityRemediationAdmissionRejectionReason,
} from '@kilocode/worker-utils/security-remediation-policy';
import { z } from 'zod';
import { SECURITY_REMEDIATION_REJECTED_MESSAGE } from '@kilocode/app-shared/security-agent';
import {
  SECURITY_AUTO_ANALYSIS_WORKER_SENDER,
  postSecurityWorkerRoute,
  securityWorkerRejectionError,
} from './security-worker-request';
import type { SecurityReviewOwner } from '../core/types';

type ManualRemediationStartParams = {
  findingId: string;
  owner: SecurityReviewOwner;
  actorUserId: string;
  retry?: boolean;
};

type RemediationCancellationParams = {
  attemptId: string;
  owner: SecurityReviewOwner;
  actorUserId: string;
};

type ApplyAutoRemediationParams = {
  commandId: string;
  owner: SecurityReviewOwner;
  actorUserId: string;
};

const ManualRemediationStartResponseSchema = z.discriminatedUnion('admitted', [
  z.object({
    success: z.literal(true),
    accepted: z.literal(true),
    admitted: z.literal(true),
    remediationId: z.string(),
    attemptId: z.string(),
    attemptNumber: z.number(),
  }),
  z.object({
    success: z.literal(false),
    accepted: z.literal(false),
    admitted: z.literal(false),
    reason: z.enum(SECURITY_REMEDIATION_ADMISSION_REJECTION_REASONS),
  }),
]);

export type ManualRemediationStartResult =
  | {
      queued: true;
      remediationId: string;
      attemptId: string;
      attemptNumber: number;
    }
  | {
      queued: false;
      reason: SecurityRemediationAdmissionRejectionReason;
    };

type RemediationCancellationResponse = {
  success?: boolean;
  status?: 'cancelled' | 'cancellation_requested';
  error?: string;
};

type ApplyAutoRemediationResponse = {
  success?: boolean;
  accepted?: boolean;
  commandId?: string;
  error?: string;
};

/**
 * Ambiguous transport: a 5xx (including a gateway 503) can arrive after the
 * Worker admitted the work, and a stalled or non-JSON response resolves through
 * `postSecurityWorkerJson` to the same class. Both are retryable, and neither
 * may be recorded as a definitive rejection.
 */
function ambiguousTransportError(message: string): TRPCError {
  return new TRPCError({ code: 'BAD_GATEWAY', message: `${message}. Try again.` });
}

export async function submitManualRemediationStart(
  params: ManualRemediationStartParams
): Promise<ManualRemediationStartResult> {
  const { response, body } = await postSecurityWorkerRoute({
    worker: SECURITY_AUTO_ANALYSIS_WORKER_SENDER,
    path: '/internal/remediation/start',
    service: 'remediation',
    scope: STS_SECURITY_AUTO_ANALYSIS_INTERNAL_CALL,
    body: {
      schemaVersion: 1,
      findingId: params.findingId,
      owner: params.owner,
      actorUserId: params.actorUserId,
      retry: params.retry,
    },
  });
  const parsedBody = ManualRemediationStartResponseSchema.safeParse(body);
  if (!response.ok) {
    if (parsedBody.success && !parsedBody.data.admitted) {
      const expectedStatus = parsedBody.data.reason === 'finding_not_found' ? 404 : 409;
      if (response.status === expectedStatus) {
        return { queued: false, reason: parsedBody.data.reason };
      }
    }
    throw securityWorkerRejectionError({
      route: 'remediation/start',
      status: response.status,
      body,
      service: 'remediation',
      rejectionMessage: SECURITY_REMEDIATION_REJECTED_MESSAGE,
      ambiguousMessage: `Remediation request failed with ${response.status}. Try again.`,
      mapAuthRejectionToNotConfigured: true,
      logRejection: true,
    });
  }
  if (!parsedBody.success || !parsedBody.data.admitted) {
    // Admitted, but without a readable attempt the outcome cannot be recorded,
    // so it is ambiguous rather than a definitive rejection.
    throw ambiguousTransportError('Security remediation Worker returned an unexpected response');
  }
  return {
    queued: true,
    remediationId: parsedBody.data.remediationId,
    attemptId: parsedBody.data.attemptId,
    attemptNumber: parsedBody.data.attemptNumber,
  };
}

export async function submitRemediationCancellation(
  params: RemediationCancellationParams
): Promise<{ success: true; status: 'cancelled' | 'cancellation_requested' }> {
  const { response, body } = await postSecurityWorkerRoute({
    worker: SECURITY_AUTO_ANALYSIS_WORKER_SENDER,
    path: '/internal/remediation/cancel',
    service: 'remediation',
    scope: STS_SECURITY_AUTO_ANALYSIS_INTERNAL_CALL,
    body: {
      schemaVersion: 1,
      attemptId: params.attemptId,
      owner: params.owner,
      actorUserId: params.actorUserId,
    },
  });
  const workerBody = body as RemediationCancellationResponse | undefined;
  if (!response.ok) {
    throw securityWorkerRejectionError({
      route: 'remediation/cancel',
      status: response.status,
      body,
      service: 'remediation',
      rejectionMessage: SECURITY_REMEDIATION_REJECTED_MESSAGE,
      ambiguousMessage: `Remediation cancellation failed with ${response.status}. Try again.`,
      mapAuthRejectionToNotConfigured: true,
      logRejection: true,
    });
  }
  if (workerBody?.success !== true || !workerBody.status) {
    throw ambiguousTransportError('Security remediation Worker returned an unexpected response');
  }
  return { success: true, status: workerBody.status };
}

export async function submitApplyAutoRemediation(
  params: ApplyAutoRemediationParams
): Promise<{ queued: true; commandId: string }> {
  const { response, body } = await postSecurityWorkerRoute({
    worker: SECURITY_AUTO_ANALYSIS_WORKER_SENDER,
    path: '/internal/apply-auto-remediation',
    service: 'remediation',
    scope: STS_SECURITY_AUTO_ANALYSIS_INTERNAL_CALL,
    body: {
      schemaVersion: 1,
      commandId: params.commandId,
      owner: params.owner,
      actorUserId: params.actorUserId,
    },
  });
  const workerBody = body as ApplyAutoRemediationResponse | undefined;
  if (!response.ok) {
    throw securityWorkerRejectionError({
      route: 'apply-auto-remediation',
      status: response.status,
      body,
      service: 'remediation',
      rejectionMessage: SECURITY_REMEDIATION_REJECTED_MESSAGE,
      ambiguousMessage: `Apply auto-remediation failed with ${response.status}. Try again.`,
      mapAuthRejectionToNotConfigured: true,
      logRejection: true,
    });
  }
  if (
    workerBody?.success !== true ||
    workerBody?.accepted !== true ||
    workerBody.commandId !== params.commandId
  ) {
    throw ambiguousTransportError('Security remediation Worker returned an unexpected response');
  }
  return { queued: true, commandId: workerBody.commandId };
}
