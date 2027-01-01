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

import { Client, db } from '@kilocode/web-shared/lib/drizzle';
import { analytics_event_outbox, operation_ledgers } from '@kilocode/db/schema';
import type { OperationLedgerRow } from '@kilocode/db/schema';
import type { AnalyticsEventMap } from '@kilocode/app-shared/analytics';
import { purgeExpired } from '@kilocode/db/analytics-outbox';
import {
  admitOperation,
  formatSandboxV1OperationKey,
  getOperation,
  settleOperation,
  settleOperationsBatch,
  markReconcilePending,
  recordOperationProgress,
  recordOperationAcceptance,
  computeEventUuid,
  CanonicalResultTooLargeError,
  OutboxEventValidationError,
  MAX_CANONICAL_RESULT_BYTES,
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

/**
 * Counts every statement sent through the shared pool, including the BEGIN/COMMIT/ROLLBACK
 * statements of Drizzle's implicit transactions, so tests assert real round-trip structure.
 */
async function measureStatements<T>(
  work: () => Promise<T>
): Promise<{ result: T; statements: number }> {
  type QueryFn = (this: unknown, ...args: unknown[]) => unknown;

  // Every pool-level query and every transaction statement reaches Client.prototype.query.
  const originalQuery = Client.prototype.query as unknown as QueryFn;
  let statements = 0;
  Client.prototype.query = function (this: unknown, ...args: unknown[]) {
    statements += 1;
    return Reflect.apply(originalQuery, this, args);
  } as typeof Client.prototype.query;

  try {
    const result = await work();
    return { result, statements };
  } finally {
    Client.prototype.query = originalQuery as typeof Client.prototype.query;
  }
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

  it('hashes the stored canonical UUID for fast-path outbox events', async () => {
    const settleAdmitted = await admitSession('canonical-outbox-settle-user');
    if (settleAdmitted.admission !== 'admitted') throw new Error('Expected admission');
    const settleRowId = settleAdmitted.row.id;
    const settleEvent = terminalSessionEvent();
    const expectedSettleUuid = await computeEventUuid(settleRowId, settleEvent.eventName);

    const settled = await settleOperation(db, {
      rowId: `{${settleRowId.toUpperCase()}}`,
      status: 'completed',
      outboxEvent: settleEvent,
    });
    expect(settled.settled).toBe(true);
    expect(settled.row?.id).toBe(settleRowId);

    const reconcileAdmitted = await admitSession('canonical-outbox-reconcile-user');
    if (reconcileAdmitted.admission !== 'admitted') throw new Error('Expected admission');
    const reconcileRowId = reconcileAdmitted.row.id;
    const reconcileEvent = terminalSessionEvent({ outcome: 'ambiguous' });
    const expectedReconcileUuid = await computeEventUuid(
      reconcileRowId,
      `${reconcileEvent.eventName}:ambiguous`
    );

    const reconciled = await markReconcilePending(db, {
      rowId: reconcileRowId.replaceAll('-', '').toUpperCase(),
      outboxEvent: reconcileEvent,
    });
    expect(reconciled?.status).toBe('reconcile_pending');
    expect(reconciled?.id).toBe(reconcileRowId);

    const outboxRows = await db.select().from(analytics_event_outbox);
    expect(outboxRows.map(row => row.event_uuid).sort()).toEqual(
      [expectedSettleUuid, expectedReconcileUuid].sort()
    );
  });

  it('uses one statement for fresh admissions and eligible fast transitions', async () => {
    const fresh = await measureStatements(() =>
      admitOperation(db, {
        userId: 'statement-user',
        domain: SESSION_DOMAIN,
        intent: 'create_cloud',
        operationKey: randomUUID(),
        taxonomy: 'safe-retry',
        leaseSeconds: 60,
      })
    );
    expect(fresh.result.admission).toBe('admitted');
    expect(fresh.statements).toBe(1);
    if (fresh.result.admission !== 'admitted') throw new Error('Expected admission');
    const rowId = fresh.result.row.id;

    const progress = await measureStatements(() =>
      recordOperationProgress(db, rowId, { phase: 'started' })
    );
    expect(progress.result?.canonical_result).toMatchObject({ phase: 'started' });
    expect(progress.statements).toBe(1);

    const acceptance = await measureStatements(() =>
      recordOperationAcceptance(db, {
        rowId,
        providerRef: 'msg-1',
        canonicalResult: { commandId: 'cmd-1' },
      })
    );
    expect(acceptance.result).toMatchObject({
      provider_ref: 'msg-1',
      canonical_result: { phase: 'started', commandId: 'cmd-1' },
    });
    expect(acceptance.statements).toBe(1);

    const settled = await measureStatements(() =>
      settleOperation(db, { rowId, status: 'completed' })
    );
    expect(settled.result.settled).toBe(true);
    expect(settled.statements).toBe(1);
    const [settledReloaded] = await db
      .select()
      .from(operation_ledgers)
      .where(eq(operation_ledgers.id, rowId));
    expect(settled.result.row).toEqual(settledReloaded);

    const withOutboxRow = await admitSession('statement-outbox-user');
    if (withOutboxRow.admission !== 'admitted') throw new Error('Expected admission');
    const settledWithOutbox = await measureStatements(() =>
      settleOperation(db, {
        rowId: withOutboxRow.row.id,
        status: 'completed',
        outboxEvent: terminalSessionEvent(),
      })
    );
    expect(settledWithOutbox.result.settled).toBe(true);
    expect(settledWithOutbox.statements).toBe(1);

    const reconcileRow = await admitSession('statement-reconcile-user');
    if (reconcileRow.admission !== 'admitted') throw new Error('Expected admission');
    const reconciled = await measureStatements(() =>
      markReconcilePending(db, { rowId: reconcileRow.row.id })
    );
    expect(reconciled.result?.status).toBe('reconcile_pending');
    expect(reconciled.statements).toBe(1);
    const [reconciledReloaded] = await db
      .select()
      .from(operation_ledgers)
      .where(eq(operation_ledgers.id, reconcileRow.row.id));
    expect(reconciled.result).toEqual(reconciledReloaded);

    const reconcileOutboxRow = await admitSession('statement-reconcile-outbox-user');
    if (reconcileOutboxRow.admission !== 'admitted') throw new Error('Expected admission');
    const reconciledWithOutbox = await measureStatements(() =>
      markReconcilePending(db, {
        rowId: reconcileOutboxRow.row.id,
        outboxEvent: terminalSessionEvent({ outcome: 'ambiguous' }),
      })
    );
    expect(reconciledWithOutbox.result?.status).toBe('reconcile_pending');
    expect(reconciledWithOutbox.statements).toBe(1);
    expect(await db.select().from(analytics_event_outbox)).toHaveLength(2);
  });

  it('classifies duplicate admissions without inserting uninsertable initial canonical data', async () => {
    const first = await admitSession('duplicate-invalid-user');
    if (first.admission !== 'admitted') throw new Error('Expected admission');

    const oversizedRetry = await admitOperation(db, {
      userId: 'duplicate-invalid-user',
      domain: SESSION_DOMAIN,
      intent: 'create_cloud',
      operationKey: first.row.operation_key,
      taxonomy: 'safe-retry',
      leaseSeconds: 60,
      initialCanonicalResult: { pad: 'x'.repeat(5000) },
    });
    expect(oversizedRetry).toEqual({ admission: 'duplicate_in_flight', row: first.row });

    const unserializableRetry = await admitOperation(db, {
      userId: 'duplicate-invalid-user',
      domain: SESSION_DOMAIN,
      intent: 'create_cloud',
      operationKey: first.row.operation_key,
      taxonomy: 'safe-retry',
      leaseSeconds: 60,
      initialCanonicalResult: { bad: BigInt(1) },
    });
    expect(unserializableRetry).toEqual({ admission: 'duplicate_in_flight', row: first.row });

    await expect(
      admitOperation(db, {
        userId: 'duplicate-invalid-user',
        domain: SESSION_DOMAIN,
        intent: 'create_cloud',
        operationKey: randomUUID(),
        taxonomy: 'safe-retry',
        leaseSeconds: 60,
        initialCanonicalResult: { pad: 'x'.repeat(5000) },
      })
    ).rejects.toBeInstanceOf(CanonicalResultTooLargeError);
  });

  it('does not read initial canonical accessors when classifying a duplicate', async () => {
    const input = sandboxOperation();
    const first = await admitOperation(db, input);
    expect(first.admission).toBe('admitted');

    let reads = 0;
    const initialCanonicalResult = {
      get value() {
        reads += 1;
        return 'initial';
      },
    };
    const duplicate = await admitOperation(db, {
      ...input,
      claimToken: 'claim-b',
      initialCanonicalResult,
    });
    expect(duplicate.admission).toBe('duplicate_in_flight');
    expect(reads).toBe(0);

    const fresh = await admitOperation(db, {
      ...input,
      operationKey: `${input.operationKey}-fresh`,
      initialCanonicalResult,
    });
    expect(fresh.admission).toBe('admitted');
    if (fresh.admission !== 'admitted') throw new Error('Expected admission');
    expect(fresh.row.canonical_result).toEqual({ value: 'initial', _claimToken: 'claim-a' });
    expect(reads).toBe(1);
  });

  it('serializes concurrent competing settles and canonical progress merges', async () => {
    const settleRow = await admitSession('concurrent-settle-fast-user');
    if (settleRow.admission !== 'admitted') throw new Error('Expected admission');
    const settleEvent = terminalSessionEvent();
    const settleResults = await Promise.all([
      settleOperation(db, {
        rowId: settleRow.row.id,
        status: 'completed',
        outcomeCode: 'completed',
        outboxEvent: settleEvent,
      }),
      settleOperation(db, {
        rowId: settleRow.row.id,
        status: 'failed',
        outcomeCode: 'failed',
        outboxEvent: settleEvent,
      }),
    ]);
    expect(settleResults.filter(result => result.settled)).toHaveLength(1);
    const winner = settleResults.find(result => result.settled);
    const loser = settleResults.find(result => !result.settled);
    expect(winner?.row?.id).toBe(settleRow.row.id);
    expect(loser?.row?.status).toBe(winner?.row?.status);
    expect(await db.select().from(analytics_event_outbox)).toHaveLength(1);

    const progressRow = await admitSession('concurrent-progress-fast-user');
    if (progressRow.admission !== 'admitted') throw new Error('Expected admission');
    const progressResults = await Promise.all([
      recordOperationProgress(db, progressRow.row.id, { left: 'one' }),
      recordOperationProgress(db, progressRow.row.id, { right: 'two' }),
      recordOperationAcceptance(db, {
        rowId: progressRow.row.id,
        providerRef: 'ref-concurrent',
        canonicalResult: { accepted: true },
      }),
    ]);
    expect(progressResults.every(result => result !== null)).toBe(true);
    const [merged] = await db
      .select()
      .from(operation_ledgers)
      .where(eq(operation_ledgers.id, progressRow.row.id));
    expect(merged?.provider_ref).toBe('ref-concurrent');
    expect(merged?.canonical_result).toMatchObject({
      left: 'one',
      right: 'two',
      accepted: true,
    });
  });

  it('returns missing and stale-claim outcomes without writing', async () => {
    const missingId = '00000000-0000-4000-8000-000000000001';
    expect(await settleOperation(db, { rowId: missingId, status: 'completed' })).toEqual({
      settled: false,
      row: null,
    });
    expect(await markReconcilePending(db, { rowId: missingId })).toBeNull();
    expect(await recordOperationProgress(db, missingId, { late: true })).toBeNull();
    expect(
      await recordOperationAcceptance(db, {
        rowId: missingId,
        providerRef: 'missing-ref',
        canonicalResult: { late: true },
      })
    ).toBeNull();

    const admitted = await admitScopedSession({
      userId: 'stale-claim-user',
      operationKey: randomUUID(),
    });
    // Non-sandbox progress/acceptance ignore an expected token, while settle and reconcile fence on it.
    const progressed = await recordOperationProgress(
      db,
      admitted.id,
      { progressWithToken: true },
      'stale-token'
    );
    expect(progressed).toMatchObject({
      canonical_result: { progressWithToken: true },
    });
    const accepted = await recordOperationAcceptance(db, {
      rowId: admitted.id,
      expectedClaimToken: 'stale-token',
      providerRef: 'stale-ref',
      canonicalResult: { acceptedWithToken: true },
    });
    expect(accepted).toMatchObject({
      provider_ref: 'stale-ref',
      canonical_result: { progressWithToken: true, acceptedWithToken: true },
    });
    const [afterAcceptance] = await db
      .select()
      .from(operation_ledgers)
      .where(eq(operation_ledgers.id, admitted.id));
    expect(
      await settleOperation(db, {
        rowId: admitted.id,
        status: 'failed',
        expectedClaimToken: 'stale-token',
      })
    ).toEqual({ settled: false, row: afterAcceptance });
    expect(
      await markReconcilePending(db, {
        rowId: admitted.id,
        expectedClaimToken: 'stale-token',
      })
    ).toBeNull();

    const [after] = await db
      .select()
      .from(operation_ledgers)
      .where(eq(operation_ledgers.id, admitted.id));
    expect(after).toEqual(afterAcceptance);
  });

  it('validates outbox events only for eligible transitions and preserves error precedence', async () => {
    const admitted = await admitSession('event-eligibility-user');
    if (admitted.admission !== 'admitted') throw new Error('Expected admission');
    const rowId = admitted.row.id;
    const invalidEvent = terminalSessionEvent({ duration_ms: -5 });

    await expect(
      markReconcilePending(db, { rowId, outboxEvent: invalidEvent })
    ).rejects.toBeInstanceOf(OutboxEventValidationError);
    const [stillAdmitted] = await db
      .select()
      .from(operation_ledgers)
      .where(eq(operation_ledgers.id, rowId));
    expect(stillAdmitted?.status).toBe('admitted');
    expect(await db.select().from(analytics_event_outbox)).toHaveLength(0);

    await expect(
      settleOperation(db, {
        rowId,
        status: 'completed',
        canonicalResult: { pad: 'x'.repeat(5000) },
        outboxEvent: invalidEvent,
      })
    ).rejects.toBeInstanceOf(CanonicalResultTooLargeError);

    const settled = await settleOperation(db, { rowId, status: 'completed' });
    expect(settled.settled).toBe(true);
    await expect(
      settleOperation(db, { rowId, status: 'failed', outboxEvent: invalidEvent })
    ).resolves.toMatchObject({ settled: false, row: { status: 'completed' } });
    await expect(
      markReconcilePending(db, { rowId, outboxEvent: invalidEvent })
    ).resolves.toMatchObject({ status: 'completed' });
    expect(await db.select().from(analytics_event_outbox)).toHaveLength(0);
  });

  it('rolls back fast transitions when the outbox insert fails in PostgreSQL', async () => {
    const settledRow = await admitSession('outbox-constraint-settle-user');
    const reconciledRow = await admitSession('outbox-constraint-reconcile-user');
    if (settledRow.admission !== 'admitted' || reconciledRow.admission !== 'admitted') {
      throw new Error('Expected admissions');
    }
    const settledId = settledRow.row.id;
    const reconciledId = reconciledRow.row.id;
    const event = { ...terminalSessionEvent(), distinctId: 'blocked-event' };
    const rollback = new Error('rollback test constraint');

    await expect(
      db.transaction(async tx => {
        await tx.execute(sql`ALTER TABLE analytics_event_outbox ADD CONSTRAINT test_outbox_distinct_id
          CHECK (distinct_id <> 'blocked-event')`);
        for (const action of ['settle', 'reconcile'] as const) {
          let statements = 0;
          await expect(
            tx.transaction(async savepoint => {
              const measured = await measureStatements(async () => {
                try {
                  if (action === 'settle') {
                    await settleOperation(savepoint, {
                      rowId: settledId,
                      status: 'completed',
                      canonicalResult: { phase: 'finished' },
                      outboxEvent: event,
                    });
                  } else {
                    await markReconcilePending(savepoint, {
                      rowId: reconciledId,
                      outboxEvent: event,
                    });
                  }
                  return null;
                } catch (error) {
                  return error;
                }
              });
              statements = measured.statements;
              throw measured.result;
            })
          ).rejects.toMatchObject({ cause: { code: '23514' } });
          expect(statements).toBe(1);
        }
        const rows = await tx.select().from(operation_ledgers);
        expect(rows).toEqual(expect.arrayContaining([settledRow.row, reconciledRow.row]));
        expect(await tx.select().from(analytics_event_outbox)).toHaveLength(0);
        throw rollback;
      })
    ).rejects.toBe(rollback);
  });

  it('enforces exact serialized byte boundaries across multibyte and shallow merges', async () => {
    const jsonBytes = (value: Record<string, unknown>) =>
      new TextEncoder().encode(JSON.stringify(value)).length;
    const admitted = await admitSession('size-boundary-user');
    if (admitted.admission !== 'admitted') throw new Error('Expected admission');
    const padded = 'x'.repeat(MAX_CANONICAL_RESULT_BYTES - 10);
    const exact = await recordOperationProgress(db, admitted.row.id, { pad: padded });
    expect(jsonBytes(exact?.canonical_result ?? {})).toBe(MAX_CANONICAL_RESULT_BYTES);
    await expect(
      recordOperationProgress(db, admitted.row.id, { overflow: true })
    ).rejects.toBeInstanceOf(CanonicalResultTooLargeError);

    const multibyteAdmitted = await admitSession('size-boundary-multibyte-user');
    if (multibyteAdmitted.admission !== 'admitted') throw new Error('Expected admission');
    const multibytePadded = 'é'.repeat((MAX_CANONICAL_RESULT_BYTES - 10) / 2);
    const multibyteExact = await recordOperationProgress(db, multibyteAdmitted.row.id, {
      pad: multibytePadded,
    });
    expect(jsonBytes(multibyteExact?.canonical_result ?? {})).toBe(MAX_CANONICAL_RESULT_BYTES);
    await expect(
      recordOperationProgress(db, multibyteAdmitted.row.id, { overflow: true })
    ).rejects.toBeInstanceOf(CanonicalResultTooLargeError);

    const mergeAdmitted = await admitSession('shallow-merge-user');
    if (mergeAdmitted.admission !== 'admitted') throw new Error('Expected admission');
    await recordOperationProgress(db, mergeAdmitted.row.id, {
      nested: { keep: 1 },
      retained: true,
    });
    const merged = await recordOperationProgress(db, mergeAdmitted.row.id, {
      nested: { replaced: 2 },
    });
    expect(merged?.canonical_result).toEqual({
      nested: { replaced: 2 },
      retained: true,
    });
  });

  it('uses the locked merge for accessor and non-enumerable toJSON patches', async () => {
    const admitted = await admitSession('merge-serialization-user');
    if (admitted.admission !== 'admitted') throw new Error('Expected admission');

    const patchWithToJson: Record<string, unknown> = { safe: 1 };
    Object.defineProperty(patchWithToJson, 'toJSON', {
      value: () => ({ _claimToken: 'injected' }),
      enumerable: false,
    });
    const progressed = await recordOperationProgress(db, admitted.row.id, patchWithToJson);
    expect(progressed?.canonical_result).toEqual({ safe: 1 });

    let reads = 0;
    const patchWithGetter: Record<string, unknown> = {};
    Object.defineProperty(patchWithGetter, 'value', {
      enumerable: true,
      get: () => (reads++ === 0 ? { safe: true } : { _claimToken: 'injected' }),
    });
    const settled = await settleOperation(db, {
      rowId: admitted.row.id,
      status: 'completed',
      canonicalResult: patchWithGetter,
    });
    expect(settled.settled).toBe(true);
    if (!settled.settled) return;
    expect(settled.row.canonical_result).toEqual({ safe: 1, value: { safe: true } });
    expect(reads).toBe(1);
  });

  it('preserves sandbox claim tokens when a progress patch attempts to replace them', async () => {
    const admitted = await admitOperation(db, sandboxOperation());
    if (admitted.admission !== 'admitted') throw new Error('Expected admission');
    const updated = await recordOperationProgress(
      db,
      admitted.row.id,
      { _claimToken: 'claim-evil', progress: true },
      'claim-a'
    );
    expect(updated).toMatchObject({
      canonical_result: {
        requestSha256: 'a'.repeat(64),
        _claimToken: 'claim-a',
        progress: true,
      },
    });
    expect(await settleOperation(db, { rowId: admitted.row.id, status: 'failed' })).toEqual({
      settled: false,
      row: updated,
    });
  });

  it('falls back to single-row settle semantics for terminal rows with invalid outbox events', async () => {
    const terminal = await admitSession('batch-terminal-user');
    const admitted = await admitSession('batch-admitted-user');
    if (terminal.admission !== 'admitted' || admitted.admission !== 'admitted') {
      throw new Error('Expected admissions');
    }
    await settleOperation(db, { rowId: terminal.row.id, status: 'failed' });

    const invalidEvent = terminalSessionEvent({ duration_ms: -5 });
    const settled = await settleOperationsBatch(db, [
      {
        rowId: admitted.row.id,
        status: 'completed',
        outboxEvent: terminalSessionEvent(),
      },
      {
        rowId: terminal.row.id,
        status: 'completed',
        outboxEvent: invalidEvent,
      },
    ]);

    expect(settled.map(row => row.id)).toEqual([admitted.row.id]);
    const [terminalRow] = await db
      .select()
      .from(operation_ledgers)
      .where(eq(operation_ledgers.id, terminal.row.id));
    expect(terminalRow?.status).toBe('failed');
    expect(await db.select().from(analytics_event_outbox)).toHaveLength(1);
  });

  it('routes rows rejected by the conservative canonical result guard through locked settle', async () => {
    const canonicalResult = { pad: 'x'.repeat(MAX_CANONICAL_RESULT_BYTES - 10) };
    expect(new TextEncoder().encode(JSON.stringify(canonicalResult)).length).toBe(
      MAX_CANONICAL_RESULT_BYTES
    );
    const admitted = await admitOperation(db, {
      userId: 'batch-exact-bound-user',
      domain: SESSION_DOMAIN,
      intent: 'create_cloud',
      operationKey: randomUUID(),
      taxonomy: 'safe-retry',
      leaseSeconds: 60,
      initialCanonicalResult: canonicalResult,
    });
    if (admitted.admission !== 'admitted') throw new Error('Expected admission');

    const settled = await settleOperationsBatch(db, [
      {
        rowId: admitted.row.id,
        status: 'completed',
        outboxEvent: terminalSessionEvent(),
      },
    ]);

    expect(settled).toHaveLength(1);
    expect(settled[0]?.status).toBe('completed');
    expect(settled[0]?.canonical_result).toEqual(canonicalResult);
    expect(await db.select().from(analytics_event_outbox)).toHaveLength(1);
  });

  it('fails a batch in input order without committing rows after an oversized locked settle', async () => {
    const canonicalResult = { pad: 'x'.repeat(MAX_CANONICAL_RESULT_BYTES - 10) };
    expect(new TextEncoder().encode(JSON.stringify(canonicalResult)).length).toBe(
      MAX_CANONICAL_RESULT_BYTES
    );
    const oversized = await admitOperation(db, {
      userId: 'batch-oversized-first-user',
      domain: SESSION_DOMAIN,
      intent: 'create_cloud',
      operationKey: randomUUID(),
      taxonomy: 'safe-retry',
      leaseSeconds: 60,
      initialCanonicalResult: canonicalResult,
    });
    const later = await admitSession('batch-later-user');
    if (oversized.admission !== 'admitted' || later.admission !== 'admitted') {
      throw new Error('Expected admissions');
    }

    await expect(
      settleOperationsBatch(db, [
        {
          rowId: oversized.row.id,
          status: 'completed',
          canonicalResult: { extra: 'y' },
          outboxEvent: terminalSessionEvent(),
        },
        {
          rowId: later.row.id,
          status: 'completed',
          outboxEvent: terminalSessionEvent(),
        },
      ])
    ).rejects.toBeInstanceOf(CanonicalResultTooLargeError);

    const [oversizedRow] = await db
      .select()
      .from(operation_ledgers)
      .where(eq(operation_ledgers.id, oversized.row.id));
    expect(oversizedRow?.status).toBe('admitted');
    expect(oversizedRow?.canonical_result).toEqual(canonicalResult);
    const [laterRow] = await db
      .select()
      .from(operation_ledgers)
      .where(eq(operation_ledgers.id, later.row.id));
    expect(laterRow?.status).toBe('admitted');
    expect(await db.select().from(analytics_event_outbox)).toHaveLength(0);
  });

  it('falls back to locked single-row merges for stored non-object canonical results in a batch', async () => {
    const legacy = await admitSession('batch-legacy-canonical-user');
    const objectRow = await admitSession('batch-object-canonical-user');
    if (legacy.admission !== 'admitted' || objectRow.admission !== 'admitted') {
      throw new Error('Expected admissions');
    }
    await db.execute(
      sql`UPDATE operation_ledgers SET canonical_result = '["legacy"]'::jsonb WHERE id = ${legacy.row.id}::uuid`
    );
    await recordOperationProgress(db, objectRow.row.id, { kept: true });

    const settled = await settleOperationsBatch(db, [
      {
        rowId: legacy.row.id,
        status: 'completed',
        canonicalResult: { phase: 'legacy-merged' },
        outboxEvent: terminalSessionEvent(),
      },
      {
        rowId: objectRow.row.id,
        status: 'completed',
        canonicalResult: { phase: 'object-merged' },
        outboxEvent: terminalSessionEvent(),
      },
    ]);

    expect(settled.map(row => row.id)).toEqual([legacy.row.id, objectRow.row.id]);
    expect(settled[0]?.canonical_result).toEqual({ '0': 'legacy', phase: 'legacy-merged' });
    expect(settled[1]?.canonical_result).toEqual({ kept: true, phase: 'object-merged' });

    const outboxRows = await db.select().from(analytics_event_outbox);
    expect(outboxRows.map(row => row.event_uuid).sort()).toEqual(
      [
        await computeEventUuid(legacy.row.id, 'session_create_settled'),
        await computeEventUuid(objectRow.row.id, 'session_create_settled'),
      ].sort()
    );

    const replay = await settleOperationsBatch(db, [
      {
        rowId: legacy.row.id,
        status: 'failed',
        canonicalResult: { phase: 'replayed' },
        outboxEvent: terminalSessionEvent(),
      },
      {
        rowId: objectRow.row.id,
        status: 'failed',
        canonicalResult: { phase: 'replayed' },
        outboxEvent: terminalSessionEvent(),
      },
    ]);
    expect(replay).toEqual([]);
    expect(await db.select().from(analytics_event_outbox)).toHaveLength(2);
  });

  it('emits no outbox event for already-terminal rows in a batch', async () => {
    const terminal = await admitSession('batch-terminal-valid-event-user');
    const admitted = await admitSession('batch-admitted-valid-event-user');
    if (terminal.admission !== 'admitted' || admitted.admission !== 'admitted') {
      throw new Error('Expected admissions');
    }
    const failed = await settleOperation(db, { rowId: terminal.row.id, status: 'failed' });
    if (!failed.settled) throw new Error('Expected terminal settle');

    const settled = await settleOperationsBatch(db, [
      {
        rowId: terminal.row.id,
        status: 'completed',
        canonicalResult: { phase: 'terminal-ignored' },
        outboxEvent: terminalSessionEvent(),
      },
      {
        rowId: admitted.row.id,
        status: 'completed',
        canonicalResult: { phase: 'admitted-settled' },
        outboxEvent: terminalSessionEvent(),
      },
    ]);

    expect(settled.map(row => row.id)).toEqual([admitted.row.id]);
    const [terminalAfter] = await db
      .select()
      .from(operation_ledgers)
      .where(eq(operation_ledgers.id, terminal.row.id));
    expect(terminalAfter).toEqual(failed.row);

    const outboxRows = await db.select().from(analytics_event_outbox);
    expect(outboxRows).toHaveLength(1);
    expect(outboxRows[0]?.event_uuid).toBe(
      await computeEventUuid(admitted.row.id, 'session_create_settled')
    );
  });

  it('shallow-merges canonical results and persists outcome codes in the batch fast path', async () => {
    const first = await admitOperation(db, {
      userId: 'batch-canonical-first-user',
      domain: SESSION_DOMAIN,
      intent: 'create_cloud',
      operationKey: randomUUID(),
      taxonomy: 'safe-retry',
      leaseSeconds: 60,
      initialCanonicalResult: {
        untouched: { keep: true },
        overlapping: 'before',
        nested: { keepNested: true, replaced: 1 },
      },
    });
    const second = await admitOperation(db, {
      userId: 'batch-canonical-second-user',
      domain: SESSION_DOMAIN,
      intent: 'create_cloud',
      operationKey: randomUUID(),
      taxonomy: 'safe-retry',
      leaseSeconds: 60,
      initialCanonicalResult: { untouched: 'second' },
    });
    if (first.admission !== 'admitted' || second.admission !== 'admitted') {
      throw new Error('Expected admissions');
    }
    await db
      .update(operation_ledgers)
      .set({ outcome_code: 'stale' })
      .where(eq(operation_ledgers.id, second.row.id));

    const { result: settled, statements } = await measureStatements(() =>
      settleOperationsBatch(db, [
        {
          rowId: first.row.id,
          status: 'completed',
          outcomeCode: 'session_created',
          canonicalResult: {
            overlapping: 'after',
            nested: { replaced: 2, addedNested: true },
            added: 'new',
          },
        },
        {
          rowId: second.row.id,
          status: 'failed',
          canonicalResult: { added: 'second-new' },
        },
      ])
    );

    expect(statements).toBe(1);
    const settledById = new Map(settled.map(row => [row.id, row]));
    expect([...settledById.keys()].sort()).toEqual([first.row.id, second.row.id].sort());

    const expectedByType = {
      first: {
        status: 'completed',
        outcome_code: 'session_created',
        canonical_result: {
          untouched: { keep: true },
          overlapping: 'after',
          nested: { replaced: 2, addedNested: true },
          added: 'new',
        },
      },
      second: {
        status: 'failed',
        outcome_code: null,
        canonical_result: { untouched: 'second', added: 'second-new' },
      },
    } as const;

    for (const [rowId, expected] of [
      [first.row.id, expectedByType.first],
      [second.row.id, expectedByType.second],
    ] as const) {
      const returned = settledById.get(rowId);
      expect(returned).toMatchObject(expected);
      expect(returned?.canonical_result).toEqual(expected.canonical_result);
      const [persisted] = await db
        .select()
        .from(operation_ledgers)
        .where(eq(operation_ledgers.id, rowId));
      expect(persisted).toEqual(returned);
      expect(persisted).toMatchObject(expected);
      expect(persisted?.canonical_result).toEqual(expected.canonical_result);
    }
  });

  it('rolls back every batch row when the outbox insert fails in PostgreSQL', async () => {
    const first = await admitSession('batch-outbox-failure-first-user');
    const second = await admitSession('batch-outbox-failure-second-user');
    if (first.admission !== 'admitted' || second.admission !== 'admitted') {
      throw new Error('Expected admissions');
    }
    const event = { ...terminalSessionEvent(), distinctId: 'batch-blocked-event' };

    await db.execute(
      sql`ALTER TABLE analytics_event_outbox ADD CONSTRAINT test_batch_outbox_distinct_id
        CHECK (distinct_id <> 'batch-blocked-event')`
    );
    try {
      await expect(
        settleOperationsBatch(db, [
          {
            rowId: first.row.id,
            status: 'completed',
            canonicalResult: { phase: 'first' },
            outboxEvent: event,
          },
          {
            rowId: second.row.id,
            status: 'completed',
            canonicalResult: { phase: 'second' },
            outboxEvent: event,
          },
        ])
      ).rejects.toMatchObject({ cause: { code: '23514' } });

      const rows = await db.select().from(operation_ledgers);
      expect(rows).toEqual(expect.arrayContaining([first.row, second.row]));
      expect(await db.select().from(analytics_event_outbox)).toHaveLength(0);
    } finally {
      await db.execute(
        sql`ALTER TABLE analytics_event_outbox DROP CONSTRAINT IF EXISTS test_batch_outbox_distinct_id`
      );
    }
  });

  it('rejects an invalid outbox event on an eligible batch row without settling it', async () => {
    const invalid = await admitSession('batch-invalid-event-first-user');
    const valid = await admitSession('batch-invalid-event-second-user');
    if (invalid.admission !== 'admitted' || valid.admission !== 'admitted') {
      throw new Error('Expected admissions');
    }
    const invalidEvent = terminalSessionEvent({ duration_ms: -5 });

    await expect(
      settleOperationsBatch(db, [
        {
          rowId: invalid.row.id,
          status: 'completed',
          canonicalResult: { phase: 'invalid' },
          outboxEvent: invalidEvent,
        },
        {
          rowId: valid.row.id,
          status: 'completed',
          canonicalResult: { phase: 'valid' },
          outboxEvent: terminalSessionEvent(),
        },
      ])
    ).rejects.toBeInstanceOf(OutboxEventValidationError);

    const rows = await db.select().from(operation_ledgers);
    expect(rows).toEqual(expect.arrayContaining([invalid.row, valid.row]));
    expect(await db.select().from(analytics_event_outbox)).toHaveLength(0);
  });

  it('preserves input order during sequential fallback after an earlier row settles', async () => {
    const first = await admitSession('batch-fallback-order-first-user');
    const second = await admitSession('batch-fallback-order-second-user');
    if (first.admission !== 'admitted' || second.admission !== 'admitted') {
      throw new Error('Expected admissions');
    }
    const firstPatch: Record<string, unknown> = { safe: true };
    Object.defineProperty(firstPatch, 'toJSON', {
      value: () => ({ _claimToken: 'ignored' }),
      enumerable: false,
    });
    const invalidEvent = terminalSessionEvent({ duration_ms: -5 });

    await expect(
      settleOperationsBatch(db, [
        {
          rowId: first.row.id,
          status: 'completed',
          canonicalResult: firstPatch,
          outboxEvent: terminalSessionEvent(),
        },
        {
          rowId: second.row.id,
          status: 'completed',
          canonicalResult: { phase: 'second' },
          outboxEvent: invalidEvent,
        },
      ])
    ).rejects.toBeInstanceOf(OutboxEventValidationError);

    const [firstRow] = await db
      .select()
      .from(operation_ledgers)
      .where(eq(operation_ledgers.id, first.row.id));
    expect(firstRow).toMatchObject({ status: 'completed', canonical_result: { safe: true } });
    const [secondRow] = await db
      .select()
      .from(operation_ledgers)
      .where(eq(operation_ledgers.id, second.row.id));
    expect(secondRow).toEqual(second.row);

    const outboxRows = await db.select().from(analytics_event_outbox);
    expect(outboxRows).toHaveLength(1);
    expect(outboxRows[0]?.event_uuid).toBe(
      await computeEventUuid(first.row.id, 'session_create_settled')
    );
  });

  it('refuses batch settlement when a non-sandbox expected claim token does not match', async () => {
    const claimed = await admitOperation(db, {
      userId: 'batch-claim-mismatch-user',
      domain: SESSION_DOMAIN,
      intent: 'create_cloud',
      operationKey: randomUUID(),
      taxonomy: 'safe-retry',
      leaseSeconds: 60,
      claimToken: 'claim-a',
    });
    const unclaimed = await admitSession('batch-claim-missing-user');
    if (claimed.admission !== 'admitted' || unclaimed.admission !== 'admitted') {
      throw new Error('Expected admissions');
    }

    const settled = await settleOperationsBatch(db, [
      {
        rowId: claimed.row.id,
        status: 'completed',
        outcomeCode: 'mismatch',
        canonicalResult: { phase: 'mismatch' },
        expectedClaimToken: 'claim-b',
        outboxEvent: terminalSessionEvent(),
      },
      {
        rowId: unclaimed.row.id,
        status: 'failed',
        outcomeCode: 'missing',
        canonicalResult: { phase: 'missing' },
        expectedClaimToken: 'claim-a',
        outboxEvent: terminalSessionEvent(),
      },
    ]);

    expect(settled).toEqual([]);
    const [claimedAfter] = await db
      .select()
      .from(operation_ledgers)
      .where(eq(operation_ledgers.id, claimed.row.id));
    expect(claimedAfter).toEqual(claimed.row);
    const [unclaimedAfter] = await db
      .select()
      .from(operation_ledgers)
      .where(eq(operation_ledgers.id, unclaimed.row.id));
    expect(unclaimedAfter).toEqual(unclaimed.row);
    expect(await db.select().from(analytics_event_outbox)).toHaveLength(0);
  });

  it('settles a non-sandbox row through the fallback when the expected claim token matches', async () => {
    const admitted = await admitOperation(db, {
      userId: 'batch-claim-match-user',
      domain: SESSION_DOMAIN,
      intent: 'create_cloud',
      operationKey: randomUUID(),
      taxonomy: 'safe-retry',
      leaseSeconds: 60,
      claimToken: 'claim-a',
    });
    if (admitted.admission !== 'admitted') throw new Error('Expected admission');

    const settled = await settleOperationsBatch(db, [
      {
        rowId: admitted.row.id,
        status: 'completed',
        outcomeCode: 'matched',
        canonicalResult: { phase: 'matched' },
        expectedClaimToken: 'claim-a',
        outboxEvent: terminalSessionEvent(),
      },
    ]);

    expect(settled).toHaveLength(1);
    expect(settled[0]).toMatchObject({
      id: admitted.row.id,
      status: 'completed',
      outcome_code: 'matched',
      canonical_result: { _claimToken: 'claim-a', phase: 'matched' },
      settled_at: expect.any(String),
    });
    const outboxRows = await db.select().from(analytics_event_outbox);
    expect(outboxRows).toHaveLength(1);
    expect(outboxRows[0]?.event_uuid).toBe(
      await computeEventUuid(admitted.row.id, 'session_create_settled')
    );
  });

  it('keeps caller-owned transaction commit and rollback behavior', async () => {
    const rollbackSentinel = new Error('rollback operation ledger transaction');
    const rollbackInput = {
      userId: 'transaction-rollback-user',
      domain: SESSION_DOMAIN,
      intent: 'create_cloud',
      operationKey: randomUUID(),
      taxonomy: 'safe-retry',
      leaseSeconds: 60,
    } satisfies AdmitOperationInput;
    await expect(
      db.transaction(async tx => {
        const admitted = await admitOperation(tx, rollbackInput);
        if (admitted.admission !== 'admitted') throw new Error('Expected admission');
        await recordOperationProgress(tx, admitted.row.id, { phase: 'rolled-back' });
        await settleOperation(tx, {
          rowId: admitted.row.id,
          status: 'completed',
          outboxEvent: terminalSessionEvent(),
        });
        throw rollbackSentinel;
      })
    ).rejects.toBe(rollbackSentinel);
    expect(
      await db
        .select()
        .from(operation_ledgers)
        .where(eq(operation_ledgers.kilo_user_id, rollbackInput.userId))
    ).toHaveLength(0);
    expect(await db.select().from(analytics_event_outbox)).toHaveLength(0);

    const commitInput = {
      userId: 'transaction-commit-user',
      domain: SESSION_DOMAIN,
      intent: 'create_cloud',
      operationKey: randomUUID(),
      taxonomy: 'safe-retry',
      leaseSeconds: 60,
    } satisfies AdmitOperationInput;
    const committedRowId = await db.transaction(async tx => {
      const admitted = await admitOperation(tx, commitInput);
      if (admitted.admission !== 'admitted') throw new Error('Expected admission');
      const replay = await admitOperation(tx, commitInput);
      expect(replay.admission).toBe('duplicate_in_flight');
      await recordOperationProgress(tx, admitted.row.id, { phase: 'committed' });
      await settleOperation(tx, {
        rowId: admitted.row.id,
        status: 'completed',
        outboxEvent: terminalSessionEvent(),
      });
      return admitted.row.id;
    });
    const [committed] = await db
      .select()
      .from(operation_ledgers)
      .where(eq(operation_ledgers.id, committedRowId));
    expect(committed?.status).toBe('completed');
    expect(committed?.canonical_result).toMatchObject({ phase: 'committed' });
    expect(await db.select().from(analytics_event_outbox)).toHaveLength(1);
  });
});
