import 'server-only';
import { TRPCError } from '@trpc/server';
import type { ServiceTokenRequest } from '@kilocode/service-token-client';
import { SecuritySyncCommandAcceptedResponseSchema } from '@kilocode/worker-utils/security-auto-analysis-policy';
import {
  SECURITY_SYNC_WORKER_SENDER,
  postSecurityWorkerRoute,
  securityWorkerRejectionError,
} from './security-worker-request';

export type AcceptedSecurityWorkerCommand = {
  accepted: true;
  commandId: string;
  runId: string;
  messageId: string;
};

/**
 * Posts a security-sync Worker command and classifies the outcome for the
 * operation ledger: `BAD_GATEWAY` is ambiguous transport (the Worker may still
 * have accepted), `PRECONDITION_FAILED` is a definitive pre-acceptance
 * rejection. Worker/gateway response bodies are never echoed back.
 *
 * The call is bounded by `postSecurityWorkerJson`, so a Worker that never
 * answers fails fast instead of holding the request open.
 */
export async function postSecurityWorkerCommand(params: {
  path: string;
  /** The route's STS scope; the receiver admits only this token. */
  scope: ServiceTokenRequest;
  /** Service name used in the client-facing messages. */
  service: 'sync' | 'dismissal';
  /** The Worker's known pre-enqueue disabled-routing error body (a 503). */
  disabledRoutingError: string;
  body: Record<string, unknown>;
}): Promise<AcceptedSecurityWorkerCommand> {
  // Bounded, and `BAD_GATEWAY` on a stalled or non-JSON response (see
  // `postSecurityWorkerJson`): a gateway HTML body and a Worker that never
  // answers both leave the command's acceptance unknown.
  // The credential (the internal API secret, or an STS token for the route's
  // scope) is checked there, inside the same budget.
  const { response, body } = await postSecurityWorkerRoute({
    worker: SECURITY_SYNC_WORKER_SENDER,
    path: params.path,
    service: params.service,
    scope: params.scope,
    body: params.body,
  });
  if (!response.ok) {
    const failed = `Security ${params.service} service request failed (status ${response.status}).`;
    throw securityWorkerRejectionError({
      route: params.path,
      status: response.status,
      body,
      service: params.service,
      disabledRoutingError: params.disabledRoutingError,
      requireSuccessFalse: true,
      rejectionMessage: failed,
      ambiguousMessage: `${failed} Try again.`,
    });
  }

  const parsedResponse = SecuritySyncCommandAcceptedResponseSchema.safeParse(body);
  if (!parsedResponse.success) {
    // Accepted, but the correlation ids were lost: the provider reference
    // cannot be recorded, so the outcome is ambiguous.
    throw new TRPCError({
      code: 'BAD_GATEWAY',
      message: `Security ${params.service} service returned an unexpected response. Try again.`,
    });
  }

  return {
    accepted: true,
    commandId: parsedResponse.data.commandId,
    runId: parsedResponse.data.runId,
    messageId: parsedResponse.data.messageId,
  };
}
