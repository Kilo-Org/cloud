import { describe, expect, it, jest } from '@jest/globals';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';

import {
  admitOperation,
  CanonicalResultTooLargeError,
  markReconcilePending,
  OutboxEventValidationError,
  recordOperationAcceptance,
  recordOperationProgress,
  SandboxClaimError,
  settleOperation,
  type LedgerDatabase,
  type OutboxEventInput,
} from './operation-ledger';
import type { OperationLedgerRow } from './schema';

const ROW_ID = '00000000-0000-4000-8000-000000000001';

type Rows = Array<Record<string, unknown>>;

function ledgerRow(overrides: Partial<OperationLedgerRow> = {}): OperationLedgerRow {
  return {
    id: ROW_ID,
    operation_key: 'op-1',
    domain: 'session',
    intent: 'create_cloud',
    kilo_user_id: 'user-1',
    organization_id: null,
    resource_key: null,
    provider_ref: null,
    taxonomy: 'safe-retry',
    status: 'admitted',
    outcome_code: null,
    canonical_result: null,
    admitted_at: '2026-01-01 00:00:00+00',
    settled_at: null,
    lease_expires_at: '2026-01-01 00:01:00+00',
    expires_at: '2026-01-31 00:00:00+00',
    ...overrides,
  };
}

type TransactionQueues = {
  select?: Rows[];
  insert?: Rows[];
  update?: Rows[];
  delete?: Rows[];
};

function createFakeTransaction(queues: TransactionQueues) {
  const pending = {
    select: [...(queues.select ?? [])],
    insert: [...(queues.insert ?? [])],
    update: [...(queues.update ?? [])],
    delete: [...(queues.delete ?? [])],
  };
  const builder = (kind: keyof typeof pending) => {
    const chain: Record<string, unknown> = {};
    for (const method of [
      'from',
      'where',
      'for',
      'limit',
      'values',
      'set',
      'onConflictDoNothing',
      'returning',
    ]) {
      chain[method] = () => chain;
    }
    chain.then = (resolve: (rows: Rows) => unknown, reject: (reason: unknown) => unknown) => {
      const rows = pending[kind].shift() ?? [];
      return Promise.resolve(rows).then(resolve, reject);
    };
    return chain;
  };
  return {
    select: () => builder('select'),
    insert: () => builder('insert'),
    update: () => builder('update'),
    delete: () => builder('delete'),
  };
}

function setupDatabase(
  rows: Rows,
  options: { transaction?: ReturnType<typeof createFakeTransaction> } = {}
) {
  const dialect = new PgDialect();
  const queries: Array<{ sql: string; params: unknown[] }> = [];
  const execute = jest.fn(async (query: SQL) => {
    const compiled = dialect.sqlToQuery(query);
    queries.push({ sql: compiled.sql, params: compiled.params });
    return { rows };
  });
  const transaction = jest.fn(async (work: (tx: unknown) => Promise<unknown>) => {
    if (!options.transaction) {
      throw new Error('unexpected transaction');
    }
    return work(options.transaction);
  });
  const db = { $client: {}, execute, transaction } as unknown as LedgerDatabase;
  return { db, execute, transaction, queries };
}

function terminalEvent(properties: Record<string, unknown> = {}): OutboxEventInput {
  return {
    eventName: 'session_create_settled',
    distinctId: 'distinct-user-1',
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
  } as OutboxEventInput;
}

const admitInput = {
  userId: 'user-1',
  domain: 'session' as const,
  intent: 'create_cloud',
  operationKey: 'op-1',
  taxonomy: 'safe-retry' as const,
  leaseSeconds: 60,
};

describe('operation ledger single-statement writes', () => {
  it('admits a fresh operation in one statement without a transaction', async () => {
    const row = ledgerRow();
    const { db, execute, transaction, queries } = setupDatabase([{ ...row }]);

    const result = await admitOperation(db, admitInput);

    expect(result).toEqual({ admission: 'admitted', row });
    expect(execute).toHaveBeenCalledTimes(1);
    expect(transaction).not.toHaveBeenCalled();
    expect(queries[0]?.sql).toMatch(
      /ON CONFLICT \(kilo_user_id, domain, operation_key\) DO NOTHING/
    );
    expect(queries[0]?.sql).toMatch(/RETURNING/);
    expect(queries[0]?.sql).not.toMatch(/FOR UPDATE/);
  });

  it('falls back to transactional conflict resolution when a fresh admit conflicts', async () => {
    const existing = ledgerRow({
      lease_expires_at: '2099-01-01 00:00:00+00',
      expires_at: '2099-01-31 00:00:00+00',
    });
    const tx = createFakeTransaction({ select: [[existing]] });
    const { db, execute, transaction } = setupDatabase([], { transaction: tx });

    const result = await admitOperation(db, admitInput);

    expect(result).toEqual({ admission: 'duplicate_in_flight', row: existing });
    expect(execute).toHaveBeenCalledTimes(1);
    expect(transaction).toHaveBeenCalledTimes(1);
  });

  it('replaces an expired conflicting row through the transactional fallback', async () => {
    const expired = ledgerRow({
      expires_at: '2000-01-01 00:00:00+00',
      lease_expires_at: '2000-01-01 00:00:00+00',
    });
    const fresh = ledgerRow({ id: '00000000-0000-4000-8000-000000000002' });
    const tx = createFakeTransaction({
      select: [[expired]],
      delete: [[]],
      insert: [[fresh]],
    });
    const { db, execute, transaction } = setupDatabase([], { transaction: tx });

    const result = await admitOperation(db, admitInput);

    expect(result).toEqual({ admission: 'admitted', row: fresh });
    expect(execute).toHaveBeenCalledTimes(1);
    expect(transaction).toHaveBeenCalledTimes(1);
  });

  it('validates admission inputs before executing SQL', async () => {
    const { db, execute } = setupDatabase([ledgerRow()]);

    await expect(
      admitOperation(db, { ...admitInput, domain: 'sandbox_v1', claimToken: '   ' })
    ).rejects.toBeInstanceOf(SandboxClaimError);
    await expect(admitOperation(db, { ...admitInput, retentionSeconds: 0 })).rejects.toBeInstanceOf(
      RangeError
    );
    await expect(
      admitOperation(db, {
        ...admitInput,
        initialCanonicalResult: { pad: 'x'.repeat(4200) },
      })
    ).rejects.toBeInstanceOf(CanonicalResultTooLargeError);
    expect(execute).not.toHaveBeenCalled();
  });

  it('settles with an outbox event in one atomic CTE statement', async () => {
    const row = ledgerRow({
      status: 'completed',
      canonical_result: { resourceId: 'resource-1' },
      settled_at: '2026-01-01 00:00:10+00',
    });
    const { db, execute, transaction, queries } = setupDatabase([{ outcome: 'updated', ...row }]);

    const result = await settleOperation(db, {
      rowId: ROW_ID,
      status: 'completed',
      canonicalResult: { resourceId: 'resource-1' },
      outboxEvent: terminalEvent(),
    });

    expect(result).toEqual({ settled: true, row });
    expect(execute).toHaveBeenCalledTimes(1);
    expect(transaction).not.toHaveBeenCalled();
    const sql = queries[0]?.sql ?? '';
    expect(sql).toMatch(/WITH target AS MATERIALIZED/);
    expect(sql).toMatch(/FOR UPDATE/);
    expect(sql).toMatch(/octet_length\(m\.next_canonical_result::text\)/);
    expect(sql).toMatch(/admitted_at::text AS admitted_at/);
    expect(sql).toMatch(/INSERT INTO analytics_event_outbox/);
    expect(sql).toMatch(/FROM updated/);
    expect(sql).toMatch(/ON CONFLICT \(event_uuid\) DO NOTHING/);
  });

  it('settles without an outbox event in one statement', async () => {
    const row = ledgerRow({ status: 'failed', outcome_code: 'boom' });
    const { db, execute, transaction, queries } = setupDatabase([{ outcome: 'updated', ...row }]);

    const result = await settleOperation(db, {
      rowId: ROW_ID,
      status: 'failed',
      outcomeCode: 'boom',
    });

    expect(result).toEqual({ settled: true, row });
    expect(execute).toHaveBeenCalledTimes(1);
    expect(transaction).not.toHaveBeenCalled();
    const sql = queries[0]?.sql ?? '';
    expect(sql).toMatch(/WITH target AS MATERIALIZED/);
    expect(sql).not.toMatch(/INSERT INTO analytics_event_outbox/);
  });

  it('settles a missing row to a null no-op in one statement', async () => {
    const { db, execute, transaction } = setupDatabase([]);

    const result = await settleOperation(db, { rowId: ROW_ID, status: 'completed' });

    expect(result).toEqual({ settled: false, row: null });
    expect(execute).toHaveBeenCalledTimes(1);
    expect(transaction).not.toHaveBeenCalled();
  });

  it('settles a terminal row as a refused no-op in one statement', async () => {
    const row = ledgerRow({ status: 'completed' });
    const { db, execute, transaction } = setupDatabase([
      { outcome: 'blocked', next_canonical_result: { leaked: true }, ...row },
    ]);

    const result = await settleOperation(db, { rowId: ROW_ID, status: 'failed' });

    expect(result).toEqual({ settled: false, row });
    expect(execute).toHaveBeenCalledTimes(1);
    expect(transaction).not.toHaveBeenCalled();
  });

  it('refuses a sandbox settle with a mismatched claim token in one statement', async () => {
    const row = ledgerRow({
      domain: 'sandbox_v1',
      canonical_result: { _claimToken: 'claim-a' },
    });
    const { db, execute, transaction } = setupDatabase([{ outcome: 'blocked', ...row }]);
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});

    try {
      const result = await settleOperation(db, {
        rowId: ROW_ID,
        expectedClaimToken: 'claim-b',
        status: 'completed',
      });
      expect(result).toEqual({ settled: false, row });
      expect(execute).toHaveBeenCalledTimes(1);
      expect(transaction).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledWith({
        event: 'sandbox_v1_ledger_refused',
        action: 'settle',
        reason: 'claim_token_mismatch',
      });
    } finally {
      warn.mockRestore();
    }
  });

  it('falls back to a locked transaction for the borderline settle size case', async () => {
    const row = ledgerRow({ canonical_result: { existing: 'x' } });
    const updated = ledgerRow({
      status: 'completed',
      canonical_result: { existing: 'x', added: 'y' },
      settled_at: '2026-01-01 00:00:10+00',
    });
    const tx = createFakeTransaction({ select: [[row]], update: [[updated]] });
    const { db, execute, transaction } = setupDatabase([{ outcome: 'blocked', ...row }], {
      transaction: tx,
    });

    const result = await settleOperation(db, {
      rowId: ROW_ID,
      status: 'completed',
      canonicalResult: { added: 'y' },
    });

    expect(result).toEqual({ settled: true, row: updated });
    expect(execute).toHaveBeenCalledTimes(1);
    expect(transaction).toHaveBeenCalledTimes(1);
  });

  it('marks reconcile_pending with an outbox event in one CTE statement', async () => {
    const row = ledgerRow({ status: 'reconcile_pending' });
    const { db, execute, transaction, queries } = setupDatabase([{ outcome: 'updated', ...row }]);

    const result = await markReconcilePending(db, {
      rowId: ROW_ID,
      outboxEvent: terminalEvent({ outcome: 'ambiguous' }),
    });

    expect(result).toEqual(row);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(transaction).not.toHaveBeenCalled();
    const sql = queries[0]?.sql ?? '';
    expect(sql).toMatch(/WITH target AS MATERIALIZED/);
    expect(sql).toMatch(/SET status = 'reconcile_pending'/);
    expect(sql).toMatch(/INSERT INTO analytics_event_outbox/);
    expect(sql).toMatch(/FROM updated/);
  });

  it('marks reconcile_pending without an outbox event in one statement', async () => {
    const row = ledgerRow({ status: 'reconcile_pending' });
    const { db, execute, transaction, queries } = setupDatabase([{ outcome: 'updated', ...row }]);

    const result = await markReconcilePending(db, { rowId: ROW_ID });

    expect(result).toEqual(row);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(transaction).not.toHaveBeenCalled();
    const sql = queries[0]?.sql ?? '';
    expect(sql).toMatch(/WITH target AS MATERIALIZED/);
    expect(sql).not.toMatch(/INSERT INTO analytics_event_outbox/);
  });

  it('returns null when marking a missing row reconcile_pending', async () => {
    const { db, execute, transaction } = setupDatabase([]);

    const result = await markReconcilePending(db, { rowId: ROW_ID });

    expect(result).toBeNull();
    expect(execute).toHaveBeenCalledTimes(1);
    expect(transaction).not.toHaveBeenCalled();
  });

  it('returns a non-admitted row unchanged when marking reconcile_pending', async () => {
    const row = ledgerRow({ status: 'completed' });
    const { db, execute, transaction } = setupDatabase([{ outcome: 'blocked', ...row }]);

    const result = await markReconcilePending(db, { rowId: ROW_ID });

    expect(result).toEqual(row);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(transaction).not.toHaveBeenCalled();
  });

  it('refuses a sandbox reconcile_pending without a claim token', async () => {
    const row = ledgerRow({
      domain: 'sandbox_v1',
      canonical_result: { _claimToken: 'claim-a' },
    });
    const { db, execute, transaction } = setupDatabase([{ outcome: 'blocked', ...row }]);
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});

    try {
      const result = await markReconcilePending(db, { rowId: ROW_ID });
      expect(result).toBeNull();
      expect(execute).toHaveBeenCalledTimes(1);
      expect(transaction).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledWith({
        event: 'sandbox_v1_ledger_refused',
        action: 'mark_reconcile_pending',
        reason: 'claim_token_required',
      });
    } finally {
      warn.mockRestore();
    }
  });

  it('rejects an invalid outbox event when marking reconcile_pending', async () => {
    const row = ledgerRow();
    const { db, execute, transaction, queries } = setupDatabase([{ outcome: 'blocked', ...row }]);

    const promise = markReconcilePending(db, {
      rowId: ROW_ID,
      outboxEvent: terminalEvent({ outcome: 'not-an-outcome' }),
    });
    await expect(promise).rejects.toBeInstanceOf(OutboxEventValidationError);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(transaction).not.toHaveBeenCalled();
    expect(queries[0]?.sql).toMatch(/AND FALSE/);
  });

  it('records progress in one CTE statement', async () => {
    const row = ledgerRow({ canonical_result: { phase: 'allocated', id: 'abc' } });
    const { db, execute, transaction, queries } = setupDatabase([{ outcome: 'updated', ...row }]);

    const result = await recordOperationProgress(db, ROW_ID, { phase: 'allocated', id: 'abc' });

    expect(result).toEqual(row);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(transaction).not.toHaveBeenCalled();
    const sql = queries[0]?.sql ?? '';
    expect(sql).toMatch(/WITH target AS MATERIALIZED/);
    expect(sql).toMatch(/UPDATE operation_ledgers AS l/);
    expect(sql).toMatch(/octet_length\(m\.next_canonical_result::text\)/);
  });

  it('records acceptance in one CTE statement', async () => {
    const row = ledgerRow({ provider_ref: 'msg-1', canonical_result: { commandId: 'cmd-1' } });
    const { db, execute, transaction, queries } = setupDatabase([{ outcome: 'updated', ...row }]);

    const result = await recordOperationAcceptance(db, {
      rowId: ROW_ID,
      providerRef: 'msg-1',
      canonicalResult: { commandId: 'cmd-1' },
    });

    expect(result).toEqual(row);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(transaction).not.toHaveBeenCalled();
    const sql = queries[0]?.sql ?? '';
    expect(sql).toMatch(/WITH target AS MATERIALIZED/);
    expect(sql).toMatch(/provider_ref = \$/);
    expect(sql).toMatch(/canonical_result/);
  });

  it('refuses sandbox progress without a claim token', async () => {
    const row = ledgerRow({
      domain: 'sandbox_v1',
      canonical_result: { requestSha256: 'a'.repeat(64), _claimToken: 'claim-a' },
    });
    const { db, execute, transaction } = setupDatabase([{ outcome: 'blocked', ...row }]);
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});

    try {
      await expect(recordOperationProgress(db, ROW_ID, { step: 1 })).resolves.toBeNull();
      expect(execute).toHaveBeenCalledTimes(1);
      expect(transaction).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledWith({
        event: 'sandbox_v1_ledger_refused',
        action: 'record_progress',
        reason: 'claim_token_required',
      });
    } finally {
      warn.mockRestore();
    }
  });

  it('rejects an oversized blocked merge without a fallback', async () => {
    const row = ledgerRow({ canonical_result: { existing: 'x' } });
    const { db, execute, transaction } = setupDatabase([{ outcome: 'blocked', ...row }]);

    const promise = recordOperationProgress(db, ROW_ID, { pad: 'y'.repeat(4200) });
    await expect(promise).rejects.toBeInstanceOf(CanonicalResultTooLargeError);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(transaction).not.toHaveBeenCalled();
  });

  it('falls back to a locked transaction for the borderline progress size case', async () => {
    const row = ledgerRow({ canonical_result: { existing: 'x' } });
    const updated = ledgerRow({ canonical_result: { existing: 'x', added: 'y' } });
    const tx = createFakeTransaction({ select: [[row]], update: [[updated]] });
    const { db, execute, transaction } = setupDatabase([{ outcome: 'blocked', ...row }], {
      transaction: tx,
    });

    const result = await recordOperationProgress(db, ROW_ID, { added: 'y' });

    expect(result).toEqual(updated);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(transaction).toHaveBeenCalledTimes(1);
  });

  it('compiles omitted patch keys into jsonb key deletion', async () => {
    const row = ledgerRow({ status: 'completed' });
    const { db, execute, queries } = setupDatabase([{ outcome: 'blocked', ...row }]);
    const patch: Record<string, unknown> = {
      stage: 'x',
      gone: undefined,
      fn: () => 1,
      sym: Symbol('s'),
    };

    await expect(recordOperationProgress(db, ROW_ID, patch)).resolves.toBeNull();
    expect(execute).toHaveBeenCalledTimes(1);
    const sql = queries[0]?.sql ?? '';
    expect(sql).toMatch(/- ARRAY\[/);
    const params = queries[0]?.params ?? [];
    expect(params).toContain('gone');
    expect(params).toContain('fn');
    expect(params).toContain('sym');
  });

  it('preserves sandbox_v1 claim token immutability in the merge SQL', async () => {
    const row = ledgerRow({
      domain: 'sandbox_v1',
      canonical_result: { _claimToken: 'claim-a', step: 0 },
    });
    const { db, execute, queries } = setupDatabase([{ outcome: 'updated', ...row }]);

    const result = await recordOperationProgress(db, ROW_ID, { _claimToken: 'claim-b' }, 'claim-a');

    expect(result).toEqual(row);
    expect(execute).toHaveBeenCalledTimes(1);
    const sql = queries[0]?.sql ?? '';
    expect(sql).toContain("WHEN t.domain = 'sandbox_v1' THEN");
    expect(sql).toContain("WHEN t.canonical_result ? '_claimToken' THEN");
    expect(sql).toContain("jsonb_build_object('_claimToken', t.canonical_result->'_claimToken')");
    expect(sql).toContain("- '_claimToken'");
  });

  it('rejects an invalid outbox event without updating the row', async () => {
    const row = ledgerRow();
    const { db, execute, transaction, queries } = setupDatabase([{ outcome: 'blocked', ...row }]);

    const promise = settleOperation(db, {
      rowId: ROW_ID,
      status: 'completed',
      outboxEvent: terminalEvent({ outcome: 'not-an-outcome' }),
    });
    await expect(promise).rejects.toBeInstanceOf(OutboxEventValidationError);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(transaction).not.toHaveBeenCalled();
    expect(queries[0]?.sql).toMatch(/AND FALSE/);
  });

  it('executes fresh admissions directly on an open transaction', async () => {
    const row = ledgerRow();
    const dialect = new PgDialect();
    const queries: Array<{ sql: string; params: unknown[] }> = [];
    const execute = jest.fn(async (query: SQL) => {
      const compiled = dialect.sqlToQuery(query);
      queries.push({ sql: compiled.sql, params: compiled.params });
      return { rows: [row] };
    });
    const openTx = { execute } as unknown as LedgerDatabase;

    const result = await admitOperation(openTx, admitInput);

    expect(result).toEqual({ admission: 'admitted', row });
    expect(execute).toHaveBeenCalledTimes(1);
    expect(queries).toHaveLength(1);
    expect(queries[0]?.sql).not.toMatch(/BEGIN|FOR UPDATE/);
  });

  it('executes single-row transitions directly on an open transaction', async () => {
    const row = ledgerRow();
    const execute = jest.fn(async () => ({ rows: [{ outcome: 'updated', ...row }] }));
    const openTx = { execute } as unknown as LedgerDatabase;

    const progress = await recordOperationProgress(openTx, ROW_ID, { step: 1 });
    const settled = await settleOperation(openTx, { rowId: ROW_ID, status: 'completed' });

    expect(progress).toEqual(row);
    expect(settled).toEqual({ settled: true, row });
    expect(execute).toHaveBeenCalledTimes(2);
  });
});
