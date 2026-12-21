import { logAuthorityReceipt } from '@kilocode/worker-utils/authority-receipt';

/**
 * One runtime credential proxy decision: the Session DO resolving a handle, or the Sandbox DO
 * returning its fence. The receipt names the operation, the decision and the opaque session and
 * sandbox ids; the handle, the origin proof and the credential never reach it.
 */
export function logRuntimeProxyReceipt(input: {
  operation: 'resolveRuntimeCredentialProxyGrant' | 'getRuntimeCredentialProxyFence';
  outcome: 'allowed' | 'denied' | 'error';
  decision: string;
  caller: string;
  sessionId?: string | null;
  sandboxId?: string | null;
  startedAt: number;
}): Promise<void> {
  return logAuthorityReceipt({
    operation: input.operation,
    outcome: input.outcome,
    workload: 'cloud-agent-next',
    caller: input.caller,
    decision: input.decision,
    ...(input.sessionId === undefined || input.sessionId === null
      ? {}
      : { sessionId: input.sessionId }),
    ...(input.sandboxId === undefined || input.sandboxId === null
      ? {}
      : { sandboxId: input.sandboxId }),
    durationMs: Date.now() - input.startedAt,
  });
}
