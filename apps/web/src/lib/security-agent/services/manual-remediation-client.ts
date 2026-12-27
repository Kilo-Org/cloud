import 'server-only';
import { TRPCError } from '@trpc/server';
import { STS_SECURITY_AUTO_ANALYSIS_INTERNAL_CALL } from '@kilocode/sts-contracts';
import {
  APPLY_AUTO_REMEDIATION_ROUTE_PATH,
  APPLY_AUTO_REMEDIATION_SCHEMA_VERSION,
  ApplyAutoRemediationSuccessResponseSchema,
  MANUAL_REMEDIATION_START_ROUTE_PATH,
  MANUAL_REMEDIATION_START_SCHEMA_VERSION,
  ManualRemediationStartResponseSchema,
  REMEDIATION_CANCEL_ROUTE_PATH,
  REMEDIATION_CANCEL_SCHEMA_VERSION,
  RemediationCancellationResponseSchema,
  type ApplyAutoRemediationCommand,
  type CancelRemediationRequest,
  type ManualRemediationStartRequest,
} from '@kilocode/worker-utils/security-auto-analysis-policy';
import type { SecurityRemediationAdmissionRejectionReason } from '@kilocode/worker-utils/security-remediation-policy';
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
  const requestBody = {
    schemaVersion: MANUAL_REMEDIATION_START_SCHEMA_VERSION,
    findingId: params.findingId,
    owner: params.owner,
    actorUserId: params.actorUserId,
    retry: params.retry,
  } satisfies ManualRemediationStartRequest;
  const { response, body } = await postSecurityWorkerRoute({
    worker: SECURITY_AUTO_ANALYSIS_WORKER_SENDER,
    path: MANUAL_REMEDIATION_START_ROUTE_PATH,
    service: 'remediation',
    scope: STS_SECURITY_AUTO_ANALYSIS_INTERNAL_CALL,
    body: requestBody,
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
  const requestBody = {
    schemaVersion: REMEDIATION_CANCEL_SCHEMA_VERSION,
    attemptId: params.attemptId,
    owner: params.owner,
    actorUserId: params.actorUserId,
  } satisfies CancelRemediationRequest;
  const { response, body } = await postSecurityWorkerRoute({
    worker: SECURITY_AUTO_ANALYSIS_WORKER_SENDER,
    path: REMEDIATION_CANCEL_ROUTE_PATH,
    service: 'remediation',
    scope: STS_SECURITY_AUTO_ANALYSIS_INTERNAL_CALL,
    body: requestBody,
  });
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
  const parsedBody = RemediationCancellationResponseSchema.safeParse(body);
  if (!parsedBody.success) {
    throw ambiguousTransportError('Security remediation Worker returned an unexpected response');
  }
  return { success: true, status: parsedBody.data.status };
}

export async function submitApplyAutoRemediation(
  params: ApplyAutoRemediationParams
): Promise<{ queued: true; commandId: string }> {
  const requestBody = {
    schemaVersion: APPLY_AUTO_REMEDIATION_SCHEMA_VERSION,
    commandId: params.commandId,
    owner: params.owner,
    actorUserId: params.actorUserId,
  } satisfies ApplyAutoRemediationCommand;
  const { response, body } = await postSecurityWorkerRoute({
    worker: SECURITY_AUTO_ANALYSIS_WORKER_SENDER,
    path: APPLY_AUTO_REMEDIATION_ROUTE_PATH,
    service: 'remediation',
    scope: STS_SECURITY_AUTO_ANALYSIS_INTERNAL_CALL,
    body: requestBody,
  });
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
  const parsedBody = ApplyAutoRemediationSuccessResponseSchema.safeParse(body);
  if (!parsedBody.success || parsedBody.data.commandId !== params.commandId) {
    throw ambiguousTransportError('Security remediation Worker returned an unexpected response');
  }
  return { queued: true, commandId: parsedBody.data.commandId };
}
