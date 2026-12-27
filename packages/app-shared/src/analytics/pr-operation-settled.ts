import type { z } from 'zod';
import { PR_OPERATION_SETTLED_EVENT, type ANALYTICS_EVENT_SCHEMAS } from './event-map';

type PrOperationSettledSchema = (typeof ANALYTICS_EVENT_SCHEMAS)[typeof PR_OPERATION_SETTLED_EVENT];

/**
 * Payload shape of the `pr_operation_settled` terminal event, inferred from the
 * analytics catalog so producers cannot drift from the schema contract.
 */
export type PrOperationSettledProperties = z.infer<PrOperationSettledSchema>;
export type PrOperationSettledIntent = PrOperationSettledProperties['intent'];
export type PrOperationSettledOutcome = PrOperationSettledProperties['outcome'];
export type PrOperationSettledReconcileResult = NonNullable<
  PrOperationSettledProperties['reconcile_result']
>;

/** `pr_operation_settled` outbox payload (DEC-05): no free text, no resource keys. */
export function buildPrOperationSettledOutboxEvent(params: {
  distinctId: string;
  intent: PrOperationSettledIntent;
  outcome: PrOperationSettledOutcome;
  reconcileResult?: PrOperationSettledReconcileResult;
  startedAt: number;
}): {
  eventName: typeof PR_OPERATION_SETTLED_EVENT;
  distinctId: string;
  properties: PrOperationSettledProperties;
} {
  return {
    eventName: PR_OPERATION_SETTLED_EVENT,
    distinctId: params.distinctId,
    properties: {
      source: 'web',
      surface: 'pr',
      phase: 'terminal',
      intent: params.intent,
      outcome: params.outcome,
      ...(params.reconcileResult !== undefined ? { reconcile_result: params.reconcileResult } : {}),
      duration_ms: Math.max(0, Date.now() - params.startedAt),
    },
  };
}
