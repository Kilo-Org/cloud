/**
 * Integration tests for the shared operation ledger (P1-A-08a / DEC-01).
 *
 * Runs against the per-worker PostgreSQL test database migrated by
 * `apps/web/src/tests/setup/workerSetup.ts`. Covers the ledger state machine:
 * concurrent same-key admit, duplicate replay, double settle, atomic
 * settle-plus-outbox, canonical-result bound, expiration, lease takeover,
 * reconcile-pending, deterministic event UUID, progress, and provider ref.
 */
import { randomUUID } from 'crypto';
import { and, eq, sql } from 'drizzle-orm';

import { db } from '@kilocode/web-shared/lib/drizzle';
import { analytics_event_outbox, operation_ledgers } from '@kilocode/db/schema';
import type { OperationLedgerRow } from '@kilocode/db/schema';
import type { AnalyticsEventMap } from '@kilocode/app-shared/analytics';
import { purgeExpired } from '@kilocode/db/analytics-outbox';
import {
  admitOperation,
  formatSandboxV1OperationKey,
  getOperation,
  settleOperation,
  markReconcilePending,
  recordOperationProgress,
  recordOperationAcceptance,
  computeEventUuid,
  CanonicalResultTooLargeError,
  OutboxEventValidationError,
  type OutboxEventInput,
  type AdmitOperationInput,
} from '@kilocode/db/operation-ledger';

const SESSION_DOMAIN = 'session' as const;

function sandboxOperation(orgId: string | null = null) {
  return {
    userId: 'user-1',
    orgId,
    domain: 'sandbox_v1',
    intent: 'create_sandbox',
    operationKey: formatSandboxV1OperationKey({
      orgId,
      operation: 'create_sandbox',
      idempotencyKey: 'key-1',
    }),
    taxonomy: 'safe-retry',
    leaseSeconds: 60,
    retentionSeconds: 86_400,
    initialCanonicalResult: { requestSha256: 'a'.repeat(64) },
    expectedCanonicalField: { key: 'requestSha256', value: 'a'.repeat(64) },
    claimToken: 'claim-a',
  } satisfies AdmitOperationInput;
}

function terminalSessionEvent(
  properties?: Partial<AnalyticsEventMap['session_create_settled']>
): OutboxEventInput {
  return {
    eventName: 'session_create_settled',
    distinctId: 'user@example.com',
    properties: {
      source: 'server',
      surface: 'session',
      phase: 'terminal',
      creation_target: 'cloud',
      outcome: 'completed',
      admission: 'new',
      duration_ms: 120,
      in_organization: false,
      ...properties,
    },
  };
}

async function admitSession(userId = 'ledger-user', operationKey: string = randomUUID()) {
  return admitOperation(db, {
    userId,
    domain: SESSION_DOMAIN,
    intent: 'create_cloud',
    operationKey,
    taxonomy: 'safe-retry',
    leaseSeconds: 60,
  });
}

/** Admits a `create_cloud` session in an explicit organization scope. */
async function admitScopedSession(params: {
  userId: string;
  orgId?: string | null;
  operationKey: string;
  leaseSeconds?: number;
}): Promise<OperationLedgerRow> {
  const result = await admitOperation(db, {
    userId: params.userId,
    orgId: params.orgId,
    domain: SESSION_DOMAIN,
    intent: 'create_cloud',
    operationKey: params.operationKey,
    taxonomy: 'safe-retry',
    leaseSeconds: params.leaseSeconds ?? 60,
  });
  if (result.admission !== 'admitted') {
    throw new Error(`expected admitted, got ${result.admission}`);
  }
  return result.row;
}

describe('operation ledger (integration)', () => {
  beforeEach(async () => {
    await db.delete(analytics_event_outbox).where(sql`true`);
    await db.delete(operation_ledgers).where(sql`true`);
  });

  afterAll(async () => {
    await db.delete(analytics_event_outbox).where(sql`true`);
    await db.delete(operation_ledgers).where(sql`true`);
  });

  it('admits independently for personal and organization scopes using the same key', async () => {
    const operations = [sandboxOperation(), sandboxOperation('org-1'), sandboxOperation('org-2')];
    const admissions = await Promise.all(operations.map(input => admitOperation(db, input)));
    expect(admissions.map(result => result.admission)).toEqual([
      'admitted',
      'admitted',
      'admitted',
    ]);
    expect(await db.select().from(operation_ledgers)).toHaveLength(3);
    expect(
      formatSandboxV1OperationKey({
        orgId: 'org-1',
        operation: 'create',
        parentId: 'workspace/a:b',
        idempotencyKey: 'c',
      })
    ).not.toBe(
      formatSandboxV1OperationKey({
        orgId: 'org-1',
        operation: 'create',
        parentId: 'workspace/a',
        idempotencyKey: 'b:c',
      })
    );
  });

  it('expires a sandbox receipt after 24 hours and admits the key again with a new body', async () => {
    const input = sandboxOperation();
    const original = await admitOperation(db, input);
    if (original.admission !== 'admitted') throw new Error('Expected first admission');
    expect(Date.parse(original.row.expires_at) - Date.parse(original.row.admitted_at)).toBe(
      86_400_000
    );
    await db
      .update(operation_ledgers)
      .set({
        expires_at: sql`now() - interval '1 second'`,
        lease_expires_at: sql`now() - interval '1 second'`,
      })
      .where(eq(operation_ledgers.id, original.row.id));
    expect(await getOperation(db, input)).toBeNull();

    const requestSha256 = 'b'.repeat(64);
    const fresh = await admitOperation(db, {
      ...input,
      initialCanonicalResult: { requestSha256 },
      expectedCanonicalField: { key: 'requestSha256', value: requestSha256 },
      claimToken: 'claim-b',
    });
    if (fresh.admission !== 'admitted') throw new Error('Expected admission after expiry');
    expect(fresh.row.id).not.toBe(original.row.id);
    expect(fresh.row.canonical_result).toEqual({ requestSha256, _claimToken: 'claim-b' });
  });

  it.each([
    ['admitted', 'duplicate_in_flight'],
    ['reconcile_pending', 'duplicate_reconcile_in_progress'],
  ] as const)('keeps a live %s sandbox claim after receipt expiry', async (status, admission) => {
    const input = sandboxOperation();
    const original = await admitOperation(db, input);
    if (original.admission !== 'admitted') throw new Error('Expected first admission');
    const [expired] = await db
      .update(operation_ledgers)
      .set({
        status,
        expires_at: sql`now() - interval '1 second'`,
        lease_expires_at: sql`now() + interval '1 minute'`,
      })
      .where(eq(operation_ledgers.id, original.row.id))
      .returning();

    const retry = { ...input, retryFailed: true, claimToken: 'claim-b' };
    await expect(admitOperation(db, retry)).resolves.toEqual({ admission, row: expired });
    await expect(
      admitOperation(db, {
        ...retry,
        expectedCanonicalField: { key: 'requestSha256', value: 'b'.repeat(64) },
      })
    ).resolves.toEqual({ admission: 'canonical_mismatch', row: expired });
    await expect(
      settleOperation(db, {
        rowId: original.row.id,
        status: 'completed',
        expectedClaimToken: 'claim-a',
      })
    ).resolves.toMatchObject({ settled: true });
  });

  it.each([
    ['admitted', 'duplicate_in_flight'],
    ['reconcile_pending', 'duplicate_reconcile_in_progress'],
  ] as const)(
    'keeps an expired %s receipt when the lease equals admission time',
    async (status, admission) => {
      const input = sandboxOperation();
      const original = await admitOperation(db, input);
      if (original.admission !== 'admitted') throw new Error('Expected first admission');
      const now = new Date('2026-01-02T00:00:00.000Z');
      const [expired] = await db
        .update(operation_ledgers)
        .set({
          status,
          expires_at: '2026-01-01T00:00:00.000Z',
          lease_expires_at: now.toISOString(),
        })
        .where(eq(operation_ledgers.id, original.row.id))
        .returning();

      jest.useFakeTimers({
        now,
        doNotFake: ['nextTick', 'setImmediate', 'clearImmediate', 'setTimeout', 'clearTimeout'],
      });
      try {
        await expect(admitOperation(db, { ...input, claimToken: 'claim-b' })).resolves.toEqual({
          admission,
          row: expired,
        });
      } finally {
        jest.useRealTimers();
      }
    }
  );

  it.each(['admitted', 'reconcile_pending'] as const)(
    'purges an expired %s receipt only after its lease ends',
    async status => {
      const input = sandboxOperation();
      const original = await admitOperation(db, input);
      if (original.admission !== 'admitted') throw new Error('Expected first admission');
      const row = eq(operation_ledgers.id, original.row.id);
      await db.transaction(async tx => {
        const [expired] = await tx
          .update(operation_ledgers)
          .set({
            status,
            expires_at: sql`now() - interval '1 second'`,
            lease_expires_at: sql`now()`,
          })
          .where(row)
          .returning();
        // PostgreSQL's now() stays fixed throughout this transaction.
        await purgeExpired(tx);
        expect(await tx.select().from(operation_ledgers).where(row)).toEqual([expired]);

        await tx
          .update(operation_ledgers)
          .set({ lease_expires_at: sql`now() - interval '1 microsecond'` })
          .where(row);
        await purgeExpired(tx);
        expect(await tx.select().from(operation_ledgers).where(row)).toEqual([]);
      });
    }
  );

  it.each([0, -1, Infinity, NaN])('rejects invalid retentionSeconds %s', async retentionSeconds => {
    await expect(admitOperation(db, { ...sandboxOperation(), retentionSeconds })).rejects.toThrow(
      RangeError
    );
  });

  it('requires a token for the first sandbox admission', async () => {
    const input = sandboxOperation();
    await expect(admitOperation(db, { ...input, claimToken: undefined })).rejects.toMatchObject({
      code: 'claim_token_required',
    });
    expect(await getOperation(db, input)).toBeNull();
  });

  it.each(['admitted', 'reconcile_pending', 'failed'])(
    'requires a fresh token to claim a sandbox row in %s status',
    async status => {
      const input = sandboxOperation();
      const original = await admitOperation(db, input);
      if (original.admission !== 'admitted') throw new Error('Expected first admission');
      const [before] = await db
        .update(operation_ledgers)
        .set({ status, lease_expires_at: sql`now() - interval '1 second'` })
        .where(eq(operation_ledgers.id, original.row.id))
        .returning();

      await expect(
        admitOperation(db, { ...input, retryFailed: true, claimToken: undefined })
      ).rejects.toMatchObject({ code: 'claim_token_required' });
      await expect(admitOperation(db, { ...input, retryFailed: true })).rejects.toMatchObject({
        code: 'claim_token_reused',
      });
      expect(await getOperation(db, input)).toEqual(before);
    }
  );

  it('refuses sandbox settlement and reconciliation without the current token', async () => {
    const input = sandboxOperation();
    const original = await admitOperation(db, input);
    if (original.admission !== 'admitted') throw new Error('Expected first admission');
    const rowId = original.row.id;

    expect(await settleOperation(db, { rowId, status: 'failed' })).toEqual({
      settled: false,
      row: original.row,
    });
    expect(await markReconcilePending(db, { rowId })).toBeNull();
    expect(await getOperation(db, input)).toEqual(original.row);
  });

  it.each(['admitted', 'reconcile_pending', 'failed'])(
    'rejects a mismatched sandbox body without changing a claimable %s row',
    async status => {
      const input = sandboxOperation();
      const original = await admitOperation(db, input);
      if (original.admission !== 'admitted') throw new Error('Expected first admission');
      const [before] = await db
        .update(operation_ledgers)
        .set({ status, lease_expires_at: sql`now() - interval '1 second'` })
        .where(eq(operation_ledgers.id, original.row.id))
        .returning();
      expect(
        await admitOperation(db, {
          ...input,
          expectedCanonicalField: { key: 'requestSha256', value: 'b'.repeat(64) },
          claimToken: 'claim-b',
          retryFailed: true,
        })
      ).toEqual({ admission: 'canonical_mismatch', row: before });
      expect(await getOperation(db, input)).toEqual(before);
    }
  );

  it.each([
    ['admitted', 'takeover'],
    ['reconcile_pending', 'duplicate_reconcile_pending'],
  ] as const)(
    'fences a stale sandbox claimant after %s lease takeover',
    async (status, admission) => {
      const input = sandboxOperation();
      const original = await admitOperation(db, input);
      if (original.admission !== 'admitted') throw new Error('Expected first admission');
      const rowId = original.row.id;
      if (status === 'reconcile_pending') {
        expect(
          await markReconcilePending(db, { rowId, expectedClaimToken: 'claim-a' })
        ).toMatchObject({ status });
      }
      await db
        .update(operation_ledgers)
        .set({ lease_expires_at: sql`now() - interval '1 second'` })
        .where(eq(operation_ledgers.id, rowId));

      const successor = await admitOperation(db, { ...input, claimToken: 'claim-b' });
      expect(successor).toMatchObject({
        admission,
        row: {
          id: rowId,
          canonical_result: { requestSha256: 'a'.repeat(64), _claimToken: 'claim-b' },
        },
      });
      expect(await markReconcilePending(db, { rowId, expectedClaimToken: 'claim-a' })).toBeNull();
      expect(
        await settleOperation(db, { rowId, status: 'failed', expectedClaimToken: 'claim-a' })
      ).toMatchObject({ settled: false, row: { status } });
      expect(
        await settleOperation(db, {
          rowId,
          status: 'completed',
          canonicalResult: { resourceId: 'resource-1', responseStatus: 201 },
          expectedClaimToken: 'claim-b',
        })
      ).toMatchObject({ settled: true, row: { status: 'completed' } });
    }
  );

  it('allows one retry of a failed sandbox claim and preserves its expiration', async () => {
    const input = sandboxOperation();
    const original = await admitOperation(db, input);
    if (original.admission !== 'admitted') throw new Error('Expected first admission');
    const rowId = original.row.id;
    expect(
      await settleOperation(db, {
        rowId,
        status: 'failed',
        outcomeCode: 'retryable_error',
        expectedClaimToken: 'claim-a',
      })
    ).toMatchObject({ settled: true });
    expect(await admitOperation(db, input)).toMatchObject({ admission: 'duplicate_settled' });
    const results = await Promise.all(
      ['claim-b', 'claim-c'].map(claimToken =>
        admitOperation(db, { ...input, retryFailed: true, claimToken })
      )
    );
    expect(results.map(result => result.admission).sort()).toEqual([
      'duplicate_in_flight',
      'takeover',
    ]);
    expect(results.find(result => result.admission === 'takeover')).toMatchObject({
      row: {
        id: rowId,
        status: 'admitted',
        expires_at: original.row.expires_at,
        outcome_code: null,
        settled_at: null,
        canonical_result: {
          requestSha256: 'a'.repeat(64),
          _claimToken: expect.stringMatching(/^claim-[bc]$/),
        },
      },
    });
  });

  it('allows only the current sandbox claimant to record progress and acceptance after takeover', async () => {
    const input = sandboxOperation();
    const original = await admitOperation(db, input);
    if (original.admission !== 'admitted') throw new Error('Expected first admission');
    const rowId = original.row.id;
    await db
      .update(operation_ledgers)
      .set({ lease_expires_at: sql`now() - interval '1 second'` })
      .where(eq(operation_ledgers.id, rowId));
    const successor = await admitOperation(db, { ...input, claimToken: 'claim-b' });
    expect(successor.admission).toBe('takeover');

    expect(
      await recordOperationProgress(db, rowId, { resourceId: 'resource-2' }, 'claim-b')
    ).toMatchObject({ canonical_result: { resourceId: 'resource-2' } });
    const current = await recordOperationAcceptance(db, {
      rowId,
      expectedClaimToken: 'claim-b',
      providerRef: 'provider-ref-2',
      canonicalResult: { responseBody: { state: 'ready' } },
    });
    expect(current).toMatchObject({
      canonical_result: { resourceId: 'resource-2', responseBody: { state: 'ready' } },
      provider_ref: 'provider-ref-2',
    });

    const staleResult = { resourceId: 'resource-1', responseBody: { state: 'stale' } };
    const staleAcceptance = { rowId, providerRef: 'provider-ref-1', canonicalResult: staleResult };
    const refusal = { settled: false, row: current };
    expect(await recordOperationProgress(db, rowId, staleResult, 'claim-a')).toEqual(refusal);
    expect(
      await recordOperationAcceptance(db, { ...staleAcceptance, expectedClaimToken: 'claim-a' })
    ).toEqual(refusal);
    expect(await recordOperationProgress(db, rowId, staleResult)).toBeNull();
    expect(await recordOperationAcceptance(db, staleAcceptance)).toBeNull();
    expect(await getOperation(db, input)).toEqual(current);
  });

  it('admits a fresh operation and settles it to a terminal status', async () => {
    const admitted = await admitSession();
    expect(admitted.admission).toBe('admitted');
    if (admitted.admission !== 'admitted') return;

    const settled = await settleOperation(db, {
      rowId: admitted.row.id,
      status: 'completed',
      outcomeCode: 'ok',
    });
    expect(settled.settled).toBe(true);
    if (!settled.settled) return;
    expect(settled.row.status).toBe('completed');
    expect(settled.row.outcome_code).toBe('ok');
    expect(settled.row.settled_at).not.toBeNull();
  });

  it('admits and settles a purchase-domain operation', async () => {
    const admitted = await admitOperation(db, {
      userId: 'purchase-user',
      domain: 'purchase',
      intent: 'complete_store_purchase',
      operationKey: randomUUID(),
      resourceKey: 'app_store:tx-1',
      taxonomy: 'reconcile-first',
      leaseSeconds: 120,
    });
    expect(admitted.admission).toBe('admitted');
    if (admitted.admission !== 'admitted') return;

    const settled = await settleOperation(db, {
      rowId: admitted.row.id,
      status: 'completed',
      outcomeCode: 'ok',
      canonicalResult: {
        subscriptionId: 'sub-1',
        tier: 'tier_49',
        cadence: 'monthly',
        alreadyProcessed: false,
        purchaseKind: 'initial',
      },
    });
    expect(settled.settled).toBe(true);
    if (!settled.settled) return;
    expect(settled.row.status).toBe('completed');
    expect(settled.row.domain).toBe('purchase');
  });

  it('produces exactly one winner under concurrent same-key admits', async () => {
    const results = await Promise.all(
      Array.from({ length: 10 }, () =>
        admitOperation(db, {
          userId: 'concurrent-user',
          domain: SESSION_DOMAIN,
          intent: 'create_cloud',
          operationKey: 'concurrent-key',
          taxonomy: 'safe-retry',
          leaseSeconds: 60,
        })
      )
    );

    const winners = results.filter(r => r.admission === 'admitted');
    expect(winners).toHaveLength(1);
    expect(results.filter(r => r.admission === 'duplicate_in_flight')).toHaveLength(
      results.length - 1
    );

    const rows = await db
      .select()
      .from(operation_ledgers)
      .where(eq(operation_ledgers.kilo_user_id, 'concurrent-user'));
    expect(rows).toHaveLength(1);
    expect(rows[0]?.status).toBe('admitted');
  });

  it('reports duplicate_settled on replay after a terminal settle', async () => {
    const admitted = await admitSession('replay-user');
    if (admitted.admission !== 'admitted') return;

    await settleOperation(db, { rowId: admitted.row.id, status: 'completed' });

    const replay = await admitSession('replay-user', admitted.row.operation_key);
    expect(replay.admission).toBe('duplicate_settled');
    if (replay.admission !== 'duplicate_settled') return;
    expect(replay.row.id).toBe(admitted.row.id);
  });

  it('reports duplicate_in_flight while the lease is live', async () => {
    const first = await admitSession('in-flight-user');
    if (first.admission !== 'admitted') return;

    const second = await admitSession('in-flight-user', first.row.operation_key);
    expect(second.admission).toBe('duplicate_in_flight');
  });

  it('treats a second settle as a no-op', async () => {
    const admitted = await admitSession('double-settle-user');
    if (admitted.admission !== 'admitted') return;

    const first = await settleOperation(db, {
      rowId: admitted.row.id,
      status: 'failed',
      outcomeCode: 'err',
    });
    expect(first.settled).toBe(true);

    const second = await settleOperation(db, {
      rowId: admitted.row.id,
      status: 'completed',
      outcomeCode: 'ok',
    });
    expect(second.settled).toBe(false);
    if (!second.row) return;
    expect(second.row.status).toBe('failed');
    expect(second.row.outcome_code).toBe('err');
  });

  it('writes the outbox row atomically with the deterministic event uuid', async () => {
    const admitted = await admitSession('outbox-user');
    if (admitted.admission !== 'admitted') return;
    const rowId = admitted.row.id;

    const settled = await settleOperation(db, {
      rowId,
      status: 'completed',
      outboxEvent: terminalSessionEvent(),
    });
    expect(settled.settled).toBe(true);

    const expectedUuid = await computeEventUuid(rowId, 'session_create_settled');
    const outboxRows = await db.select().from(analytics_event_outbox);
    expect(outboxRows).toHaveLength(1);
    expect(outboxRows[0]?.event_uuid).toBe(expectedUuid);
    expect(outboxRows[0]?.distinct_id).toBe('user@example.com');
    expect(outboxRows[0]?.status).toBe('pending');
    expect(outboxRows[0]?.attempts).toBe(0);
    expect(outboxRows[0]?.properties).toMatchObject({ outcome: 'completed' });
  });

  it('rolls back the settle when the outbox event fails validation', async () => {
    const admitted = await admitSession('rollback-user');
    if (admitted.admission !== 'admitted') return;
    const rowId = admitted.row.id;

    const invalidEvent = terminalSessionEvent({ duration_ms: -5 });

    await expect(
      settleOperation(db, { rowId, status: 'completed', outboxEvent: invalidEvent })
    ).rejects.toBeInstanceOf(OutboxEventValidationError);

    const [row] = await db.select().from(operation_ledgers).where(eq(operation_ledgers.id, rowId));
    expect(row?.status).toBe('admitted');
    expect(await db.select().from(analytics_event_outbox)).toHaveLength(0);
  });

  it('emits the ambiguous phase and the later terminal outcome once each', async () => {
    const admitted = await admitSession('dedupe-event-user');
    if (admitted.admission !== 'admitted') return;
    const rowId = admitted.row.id;

    await markReconcilePending(db, {
      rowId,
      outboxEvent: terminalSessionEvent({ outcome: 'ambiguous' }),
    });
    await settleOperation(db, {
      rowId,
      status: 'completed',
      outboxEvent: terminalSessionEvent(),
    });

    const outboxRows = await db.select().from(analytics_event_outbox);
    expect(outboxRows).toHaveLength(2);
    expect(outboxRows.map(row => row.properties)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ outcome: 'ambiguous' }),
        expect.objectContaining({ outcome: 'completed' }),
      ])
    );
    expect(new Set(outboxRows.map(row => row.event_uuid)).size).toBe(2);
  });

  it('rejects a canonical_result over the serialized bound and leaves the row admitted', async () => {
    const admitted = await admitSession('bound-user');
    if (admitted.admission !== 'admitted') return;
    const rowId = admitted.row.id;

    const oversized: Record<string, unknown> = { pad: 'x'.repeat(5000) };
    await expect(
      settleOperation(db, { rowId, status: 'completed', canonicalResult: oversized })
    ).rejects.toBeInstanceOf(CanonicalResultTooLargeError);

    // The bound applies to the merged result, so progress plus a settle can
    // also exceed it.
    await recordOperationProgress(db, rowId, { pad: 'y'.repeat(3000) });
    await expect(
      settleOperation(db, {
        rowId,
        status: 'completed',
        canonicalResult: { pad2: 'z'.repeat(2000) },
      })
    ).rejects.toBeInstanceOf(CanonicalResultTooLargeError);

    const [row] = await db.select().from(operation_ledgers).where(eq(operation_ledgers.id, rowId));
    expect(row?.status).toBe('admitted');
  });

  it('rejects oversized progress merges atomically and preserves prior canonical result', async () => {
    const admitted = await admitSession('progress-bound-user');
    if (admitted.admission !== 'admitted') return;
    const rowId = admitted.row.id;

    await recordOperationProgress(db, rowId, { phase: 'allocated', id: 'abc' });

    const oversized: Record<string, unknown> = { pad: 'x'.repeat(5000) };
    await expect(recordOperationProgress(db, rowId, oversized)).rejects.toBeInstanceOf(
      CanonicalResultTooLargeError
    );

    // The rejected merge must leave the row admitted with the prior result.
    const [row] = await db.select().from(operation_ledgers).where(eq(operation_ledgers.id, rowId));
    expect(row?.status).toBe('admitted');
    expect(row?.canonical_result).toMatchObject({ phase: 'allocated', id: 'abc' });
    expect(row?.canonical_result).not.toHaveProperty('pad');
  });

  it('deletes an expired row and re-admits it fresh', async () => {
    const admitted = await admitSession('expire-user');
    if (admitted.admission !== 'admitted') return;
    const oldId = admitted.row.id;

    await db
      .update(operation_ledgers)
      .set({ expires_at: '2020-01-01T00:00:00.000Z' })
      .where(eq(operation_ledgers.id, oldId));

    const replay = await admitSession('expire-user', admitted.row.operation_key);
    expect(replay.admission).toBe('admitted');
    if (replay.admission !== 'admitted') return;
    expect(replay.row.id).not.toBe(oldId);

    const rows = await db
      .select()
      .from(operation_ledgers)
      .where(
        and(
          eq(operation_ledgers.kilo_user_id, 'expire-user'),
          eq(operation_ledgers.operation_key, admitted.row.operation_key)
        )
      );
    expect(rows).toHaveLength(1);
    expect(rows[0]?.id).toBe(replay.row.id);
  });

  it('takes over an expired-lease admitted row with a renewed lease', async () => {
    const admitted = await admitSession('takeover-user');
    if (admitted.admission !== 'admitted') return;
    const rowId = admitted.row.id;

    await db
      .update(operation_ledgers)
      .set({ lease_expires_at: '2020-01-01T00:00:00.000Z' })
      .where(eq(operation_ledgers.id, rowId));

    const takeover = await admitSession('takeover-user', admitted.row.operation_key);
    expect(takeover.admission).toBe('takeover');
    if (takeover.admission !== 'takeover') return;
    expect(takeover.row.id).toBe(rowId);
    expect(new Date(takeover.row.lease_expires_at).getTime()).toBeGreaterThan(Date.now());
  });

  it('transitions to reconcile_pending and re-admit reports duplicate_reconcile_pending', async () => {
    const admitted = await admitSession('reconcile-user');
    if (admitted.admission !== 'admitted') return;
    const rowId = admitted.row.id;

    const reconciled = await markReconcilePending(db, { rowId });
    expect(reconciled?.status).toBe('reconcile_pending');

    const replay = await admitSession('reconcile-user', admitted.row.operation_key);
    expect(replay.admission).toBe('duplicate_reconcile_pending');

    const settled = await settleOperation(db, { rowId, status: 'completed' });
    expect(settled.settled).toBe(true);

    // A reconcile after a terminal settle is a no-op that returns the row.
    const lateReconcile = await markReconcilePending(db, { rowId });
    expect(lateReconcile?.status).toBe('completed');
  });

  it('serializes concurrent reconcile retries behind exactly one lease claim', async () => {
    const admitted = await admitSession('concurrent-reconcile-user');
    if (admitted.admission !== 'admitted') return;
    const rowId = admitted.row.id;

    // The transition makes the reconciliation lease immediately claimable.
    await markReconcilePending(db, { rowId });

    const results = await Promise.all(
      Array.from({ length: 8 }, () =>
        admitSession('concurrent-reconcile-user', admitted.row.operation_key)
      )
    );

    // Exactly one retry holds the reconciliation lease and may run the effect.
    expect(results.filter(r => r.admission === 'duplicate_reconcile_pending')).toHaveLength(1);
    // Every other retry sees the live reconciliation lease and must not run it.
    expect(results.filter(r => r.admission === 'duplicate_reconcile_in_progress')).toHaveLength(
      results.length - 1
    );

    const claim = results.find(r => r.admission === 'duplicate_reconcile_pending');
    expect(claim).toBeDefined();
    expect(new Date(claim?.row.lease_expires_at ?? 0).getTime()).toBeGreaterThan(Date.now());
  });

  it('takes over an expired reconciliation lease after a crashed reconciler', async () => {
    const admitted = await admitSession('reconcile-takeover-user');
    if (admitted.admission !== 'admitted') return;
    const rowId = admitted.row.id;

    await markReconcilePending(db, { rowId });

    // The first retry atomically claims the claimable lease and reconciles.
    const claim = await admitSession('reconcile-takeover-user', admitted.row.operation_key);
    expect(claim.admission).toBe('duplicate_reconcile_pending');
    if (claim.admission !== 'duplicate_reconcile_pending') return;

    // While the reconciler holds the lease, a retry reports in-progress.
    const inProgress = await admitSession('reconcile-takeover-user', admitted.row.operation_key);
    expect(inProgress.admission).toBe('duplicate_reconcile_in_progress');

    // The reconciler crashes; its lease expires.
    await db
      .update(operation_ledgers)
      .set({ lease_expires_at: '2020-01-01T00:00:00.000Z' })
      .where(eq(operation_ledgers.id, rowId));

    // A later retry takes over the expired reconciliation lease and may reconcile.
    const takeover = await admitSession('reconcile-takeover-user', admitted.row.operation_key);
    expect(takeover.admission).toBe('duplicate_reconcile_pending');
    if (takeover.admission !== 'duplicate_reconcile_pending') return;
    expect(takeover.row.id).toBe(rowId);
    expect(new Date(takeover.row.lease_expires_at).getTime()).toBeGreaterThan(Date.now());
  });

  it('records fresh allocation progress on a reconcile_pending row', async () => {
    const admitted = await admitSession('reconcile-progress-user');
    if (admitted.admission !== 'admitted') return;
    const rowId = admitted.row.id;

    await markReconcilePending(db, { rowId });
    const replay = await admitSession('reconcile-progress-user', admitted.row.operation_key);
    expect(replay.admission).toBe('duplicate_reconcile_pending');

    // A fresh takeover allocation under the reconcile_pending row must persist
    // its new IDs: the next retry reconciles them instead of allocating again.
    const progress = await recordOperationProgress(db, rowId, {
      cloudAgentSessionId: 'agent_allocated',
      kiloSessionId: 'ses_allocated',
    });
    expect(progress?.status).toBe('reconcile_pending');
    expect(progress?.canonical_result).toMatchObject({
      cloudAgentSessionId: 'agent_allocated',
      kiloSessionId: 'ses_allocated',
    });

    // The 4096 serialized-byte bound still applies to progress on the row.
    const oversized: Record<string, unknown> = { pad: 'x'.repeat(5000) };
    await expect(recordOperationProgress(db, rowId, oversized)).rejects.toBeInstanceOf(
      CanonicalResultTooLargeError
    );

    const [row] = await db.select().from(operation_ledgers).where(eq(operation_ledgers.id, rowId));
    expect(row?.status).toBe('reconcile_pending');
    expect(row?.canonical_result).toMatchObject({
      cloudAgentSessionId: 'agent_allocated',
      kiloSessionId: 'ses_allocated',
    });
    expect(row?.canonical_result).not.toHaveProperty('pad');

    // A retry within the live reconciliation lease reports in-progress; the
    // row still carries the recorded IDs for the later reconciliation.
    const retry = await admitSession('reconcile-progress-user', admitted.row.operation_key);
    expect(retry.admission).toBe('duplicate_reconcile_in_progress');
    if (retry.admission !== 'duplicate_reconcile_in_progress') return;
    expect(retry.row.canonical_result).toMatchObject({
      cloudAgentSessionId: 'agent_allocated',
      kiloSessionId: 'ses_allocated',
    });
  });

  it('merges recordOperationProgress into canonical_result while admitted', async () => {
    const admitted = await admitSession('progress-user');
    if (admitted.admission !== 'admitted') return;
    const rowId = admitted.row.id;

    const first = await recordOperationProgress(db, rowId, { phase: 'allocated', id: 'abc' });
    expect(first?.canonical_result).toMatchObject({ phase: 'allocated', id: 'abc' });

    const second = await recordOperationProgress(db, rowId, { step: 2 });
    expect(second?.canonical_result).toMatchObject({ phase: 'allocated', id: 'abc', step: 2 });

    await settleOperation(db, {
      rowId,
      status: 'completed',
      canonicalResult: { final: true },
    });
    const [row] = await db.select().from(operation_ledgers).where(eq(operation_ledgers.id, rowId));
    expect(row?.canonical_result).toMatchObject({ phase: 'allocated', step: 2, final: true });

    // Progress after a terminal settle must not touch the row.
    expect(await recordOperationProgress(db, rowId, { late: true })).toBeNull();
  });

  it('records provider_ref and canonical_result atomically in one acceptance call', async () => {
    const admitted = await admitSession('acceptance-user');
    if (admitted.admission !== 'admitted') return;
    const rowId = admitted.row.id;

    const updated = await recordOperationAcceptance(db, {
      rowId,
      providerRef: 'msg-1',
      canonicalResult: { commandId: 'cmd-1', runId: 'run-1', messageId: 'msg-1' },
    });
    expect(updated?.provider_ref).toBe('msg-1');
    expect(updated?.canonical_result).toMatchObject({
      commandId: 'cmd-1',
      runId: 'run-1',
      messageId: 'msg-1',
    });

    // A second acceptance on the same row overwrites provider_ref and merges
    // the correlation data, as a takeover re-submit does.
    const reaccepted = await recordOperationAcceptance(db, {
      rowId,
      providerRef: 'msg-2',
      canonicalResult: { commandId: 'cmd-2', runId: 'run-2', messageId: 'msg-2' },
    });
    expect(reaccepted?.provider_ref).toBe('msg-2');
    expect(reaccepted?.canonical_result).toMatchObject({
      commandId: 'cmd-2',
      runId: 'run-2',
      messageId: 'msg-2',
    });
  });

  it('leaves NO partial acceptance state when the atomic write fails', async () => {
    const admitted = await admitSession('acceptance-failure-user');
    if (admitted.admission !== 'admitted') return;
    const rowId = admitted.row.id;

    // An oversized merged result must throw BEFORE either column is written:
    // provider_ref and canonical_result commit together or not at all. A
    // partial provider_ref would let a same-key retry blind-duplicate the
    // command against an un-recorded acceptance.
    const oversized: Record<string, unknown> = { pad: 'x'.repeat(5000) };
    await expect(
      recordOperationAcceptance(db, {
        rowId,
        providerRef: 'msg-partial',
        canonicalResult: oversized,
      })
    ).rejects.toBeInstanceOf(CanonicalResultTooLargeError);

    const [row] = await db.select().from(operation_ledgers).where(eq(operation_ledgers.id, rowId));
    expect(row?.status).toBe('admitted');
    expect(row?.provider_ref).toBeNull();
    expect(row?.canonical_result).toBeNull();
  });

  it('returns null for an acceptance record on a terminal or missing row', async () => {
    const admitted = await admitSession('acceptance-terminal-user');
    if (admitted.admission !== 'admitted') return;
    const rowId = admitted.row.id;

    await settleOperation(db, { rowId, status: 'completed' });
    expect(
      await recordOperationAcceptance(db, {
        rowId,
        providerRef: 'msg-1',
        canonicalResult: { commandId: 'cmd-1' },
      })
    ).toBeNull();

    expect(
      await recordOperationAcceptance(db, {
        rowId: '00000000-0000-4000-8000-000000000000',
        providerRef: 'msg-1',
        canonicalResult: { commandId: 'cmd-1' },
      })
    ).toBeNull();
  });

  it('treats a key admitted in another scope as a different operation', async () => {
    const userId = 'scope-live-user';
    const admitted = await admitScopedSession({
      userId,
      orgId: 'org-a',
      operationKey: randomUUID(),
    });
    const operationKey = admitted.operation_key;

    const foreign = await admitOperation(db, {
      userId,
      orgId: 'org-b',
      domain: SESSION_DOMAIN,
      intent: 'create_cloud',
      operationKey,
      taxonomy: 'safe-retry',
      leaseSeconds: 600,
    });
    // No row comes back: the other scope's stored state is not readable.
    expect(foreign).toEqual({ admission: 'organization_mismatch' });

    const rows = await db
      .select()
      .from(operation_ledgers)
      .where(
        and(
          eq(operation_ledgers.kilo_user_id, userId),
          eq(operation_ledgers.operation_key, operationKey)
        )
      );
    expect(rows).toHaveLength(1);
    expect(rows[0]?.organization_id).toBe('org-a');
    expect(rows[0]?.lease_expires_at).toBe(admitted.lease_expires_at);

    // A settled row is not replayed into the other scope either.
    await settleOperation(db, { rowId: admitted.id, status: 'completed' });
    const settledForeign = await admitOperation(db, {
      userId,
      orgId: 'org-b',
      domain: SESSION_DOMAIN,
      intent: 'create_cloud',
      operationKey,
      taxonomy: 'safe-retry',
      leaseSeconds: 600,
    });
    expect(settledForeign).toEqual({ admission: 'organization_mismatch' });
  });

  it("treats another scope's expired lease as a different operation", async () => {
    const userId = 'scope-takeover-user';
    const admitted = await admitScopedSession({
      userId,
      orgId: 'org-a',
      operationKey: randomUUID(),
    });
    const expiredLease = '2020-01-01T00:00:00.000Z';
    await db
      .update(operation_ledgers)
      .set({ lease_expires_at: expiredLease })
      .where(eq(operation_ledgers.id, admitted.id));

    const foreign = await admitOperation(db, {
      userId,
      orgId: 'org-b',
      domain: SESSION_DOMAIN,
      intent: 'create_cloud',
      operationKey: admitted.operation_key,
      taxonomy: 'safe-retry',
      leaseSeconds: 600,
    });
    expect(foreign).toEqual({ admission: 'organization_mismatch' });

    const [afterForeign] = await db
      .select()
      .from(operation_ledgers)
      .where(eq(operation_ledgers.id, admitted.id));
    expect(new Date(afterForeign?.lease_expires_at ?? 0).toISOString()).toBe(expiredLease);
    expect(afterForeign?.organization_id).toBe('org-a');

    // The owning scope still takes over the expired lease normally.
    const owner = await admitOperation(db, {
      userId,
      orgId: 'org-a',
      domain: SESSION_DOMAIN,
      intent: 'create_cloud',
      operationKey: admitted.operation_key,
      taxonomy: 'safe-retry',
      leaseSeconds: 60,
    });
    expect(owner.admission).toBe('takeover');
    if (owner.admission !== 'takeover') return;
    expect(new Date(owner.row.lease_expires_at).getTime()).toBeGreaterThan(Date.now());
  });

  it("treats another scope's reconcile-pending row as a different operation", async () => {
    const userId = 'scope-reconcile-user';
    const admitted = await admitScopedSession({
      userId,
      orgId: 'org-a',
      operationKey: randomUUID(),
    });
    await markReconcilePending(db, { rowId: admitted.id });
    const claimableLease = '2020-01-01T00:00:00.000Z';
    await db
      .update(operation_ledgers)
      .set({ lease_expires_at: claimableLease })
      .where(eq(operation_ledgers.id, admitted.id));

    const foreign = await admitOperation(db, {
      userId,
      orgId: 'org-b',
      domain: SESSION_DOMAIN,
      intent: 'create_cloud',
      operationKey: admitted.operation_key,
      taxonomy: 'safe-retry',
      leaseSeconds: 600,
    });
    expect(foreign).toEqual({ admission: 'organization_mismatch' });

    const [afterForeign] = await db
      .select()
      .from(operation_ledgers)
      .where(eq(operation_ledgers.id, admitted.id));
    expect(afterForeign?.status).toBe('reconcile_pending');
    expect(new Date(afterForeign?.lease_expires_at ?? 0).toISOString()).toBe(claimableLease);

    // The owning scope still claims the reconciliation lease.
    const owner = await admitOperation(db, {
      userId,
      orgId: 'org-a',
      domain: SESSION_DOMAIN,
      intent: 'create_cloud',
      operationKey: admitted.operation_key,
      taxonomy: 'safe-retry',
      leaseSeconds: 60,
    });
    expect(owner.admission).toBe('duplicate_reconcile_pending');
  });

  it('keeps personal-scope dedupe and readmission of an expired row in the caller scope', async () => {
    const userId = 'scope-personal-user';
    const personalKey = randomUUID();
    const first = await admitScopedSession({ userId, operationKey: personalKey });
    expect(first.organization_id).toBeNull();

    // An explicit null scope is the same personal identity as an omitted one.
    const retry = await admitOperation(db, {
      userId,
      orgId: null,
      domain: SESSION_DOMAIN,
      intent: 'create_cloud',
      operationKey: personalKey,
      taxonomy: 'safe-retry',
      leaseSeconds: 60,
    });
    expect(retry.admission).toBe('duplicate_in_flight');

    // An expired row is still deleted and re-admitted in the caller's scope.
    await db
      .update(operation_ledgers)
      .set({ expires_at: '2020-01-01T00:00:00.000Z' })
      .where(eq(operation_ledgers.id, first.id));
    const readmitted = await admitScopedSession({
      userId,
      orgId: 'org-b',
      operationKey: personalKey,
    });
    expect(readmitted.id).not.toBe(first.id);
    expect(readmitted.organization_id).toBe('org-b');
  });

  it('computes a deterministic UUIDv5 per (rowId, eventName)', async () => {
    const rowId = randomUUID();
    const first = await computeEventUuid(rowId, 'session_create_settled');
    const second = await computeEventUuid(rowId, 'session_create_settled');
    expect(first).toBe(second);
    expect(first).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    const other = await computeEventUuid(rowId, 'pr_operation_settled');
    expect(other).not.toBe(first);
  });
});
