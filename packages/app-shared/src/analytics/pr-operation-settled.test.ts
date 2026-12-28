import { afterEach, describe, expect, expectTypeOf, it, vi } from 'vitest';

import { ANALYTICS_EVENT_SCHEMAS, PR_OPERATION_SETTLED_EVENT } from './event-map';
import type { ANALYTICS_OUTCOMES, PR_INTENTS, PR_RECONCILE_RESULTS } from './event-map';
import {
  buildPrOperationSettledOutboxEvent,
  type PrOperationSettledIntent,
  type PrOperationSettledOutcome,
  type PrOperationSettledReconcileResult,
} from './pr-operation-settled';

afterEach(() => {
  vi.restoreAllMocks();
});

describe('buildPrOperationSettledOutboxEvent', () => {
  it('derives its types from the catalog schema and canonical vocabularies', () => {
    expectTypeOf<PrOperationSettledIntent>().toEqualTypeOf<(typeof PR_INTENTS)[number]>();
    expectTypeOf<PrOperationSettledReconcileResult>().toEqualTypeOf<
      (typeof PR_RECONCILE_RESULTS)[number]
    >();
    expectTypeOf<PrOperationSettledOutcome>().toEqualTypeOf<(typeof ANALYTICS_OUTCOMES)[number]>();
  });

  it('emits the exact pr_operation_settled payload shape', () => {
    vi.spyOn(Date, 'now').mockReturnValue(10_000);
    const event = buildPrOperationSettledOutboxEvent({
      distinctId: 'synthetic@example.com',
      intent: 'merge',
      outcome: 'completed',
      reconcileResult: 'confirmed_completed',
      startedAt: 9_250,
    });

    expect(event).toEqual({
      eventName: 'pr_operation_settled',
      distinctId: 'synthetic@example.com',
      properties: {
        source: 'web',
        surface: 'pr',
        phase: 'terminal',
        intent: 'merge',
        outcome: 'completed',
        reconcile_result: 'confirmed_completed',
        duration_ms: 750,
      },
    });
    expect(
      ANALYTICS_EVENT_SCHEMAS[PR_OPERATION_SETTLED_EVENT].safeParse(event.properties).success
    ).toBe(true);
  });

  it('omits reconcile_result when undefined and clamps duration to zero', () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_000);
    const event = buildPrOperationSettledOutboxEvent({
      distinctId: 'user-1',
      intent: 'submit_review',
      outcome: 'failed',
      startedAt: 5_000,
    });

    expect(event.properties).toEqual({
      source: 'web',
      surface: 'pr',
      phase: 'terminal',
      intent: 'submit_review',
      outcome: 'failed',
      duration_ms: 0,
    });
    expect('reconcile_result' in event.properties).toBe(false);
    expect(
      ANALYTICS_EVENT_SCHEMAS[PR_OPERATION_SETTLED_EVENT].safeParse(event.properties).success
    ).toBe(true);
  });
});
