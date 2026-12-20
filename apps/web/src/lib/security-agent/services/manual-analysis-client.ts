import 'server-only';
import { TRPCError } from '@trpc/server';
import { STS_SECURITY_AUTO_ANALYSIS_INTERNAL_CALL } from '@kilocode/sts-contracts';
import {
  SECURITY_AUTO_ANALYSIS_WORKER_SENDER,
  postSecurityWorkerRoute,
  securityWorkerRejectionError,
} from './security-worker-request';
import { SECURITY_ANALYSIS_REJECTED_MESSAGE } from '@kilocode/app-shared/security-agent';
import type { SecurityReviewOwner } from '../core/types';

type ManualAnalysisStartParams = {
  findingId: string;
  owner: SecurityReviewOwner;
  actorUserId: string;
  requestedModels?: {
    model?: string;
    triageModel?: string;
    analysisModel?: string;
  };
  forceSandbox?: boolean;
  retrySandboxOnly?: boolean;
  restartActive?: boolean;
};

type ManualAnalysisResponse = {
  success?: boolean;
  accepted?: boolean;
  commandId?: string;
  error?: string;
};

/**
 * The Worker's known pre-enqueue disabled-routing error body (a 503, returned
 * before the command row is created), which is therefore a definitive
 * rejection rather than ambiguous transport.
 */
const DISABLED_ROUTING_ERROR = 'Manual analysis Worker routing is disabled';

export async function submitManualAnalysisStart(
  params: ManualAnalysisStartParams
): Promise<{ queued: true; commandId: string }> {
  // Bounded, and `BAD_GATEWAY` on a stalled or non-JSON response (see
  // `postSecurityWorkerJson`): both leave the command's acceptance unknown, so
  // the caller must not record one either. The credential (the internal API
  // secret, or an STS token) is checked there, inside the same budget.
  const { response, body } = await postSecurityWorkerRoute({
    worker: SECURITY_AUTO_ANALYSIS_WORKER_SENDER,
    path: '/internal/manual-analysis-start',
    service: 'analysis',
    scope: STS_SECURITY_AUTO_ANALYSIS_INTERNAL_CALL,
    body: {
      schemaVersion: 1,
      findingId: params.findingId,
      owner: params.owner,
      actorUserId: params.actorUserId,
      requestedModels: params.requestedModels,
      forceSandbox: params.forceSandbox,
      retrySandboxOnly: params.retrySandboxOnly,
      restartActive: params.restartActive,
    },
  });
  const workerBody = body as ManualAnalysisResponse | undefined;

  if (!response.ok) {
    // A definitive rejection is terminal, so it is a stable non-retryable code
    // with a shared sentence (never the Worker's body) that the mobile ledger
    // maps by exact match; the body survives only in the server log.
    throw securityWorkerRejectionError({
      route: 'analysis/manual-analysis-start',
      status: response.status,
      body: workerBody,
      service: 'analysis',
      disabledRoutingError: DISABLED_ROUTING_ERROR,
      rejectionMessage: SECURITY_ANALYSIS_REJECTED_MESSAGE,
      ambiguousMessage: `Security analysis Worker request failed with ${response.status}. Try again.`,
      mapAuthRejectionToNotConfigured: true,
      logRejection: true,
    });
  }

  if (
    workerBody?.success !== true ||
    workerBody?.accepted !== true ||
    typeof workerBody?.commandId !== 'string'
  ) {
    // Accepted, but without a readable command id the outcome cannot be
    // recorded, so it is ambiguous rather than a definitive rejection.
    throw new TRPCError({
      code: 'BAD_GATEWAY',
      message: 'Security analysis Worker returned an unexpected response. Try again.',
    });
  }
  return { queued: true, commandId: workerBody.commandId };
}
