import { describe, expect, it, vi } from 'vitest';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { getWorkerDb } from '@kilocode/db/client';
import { cloud_agent_session_runs, cloud_agent_sessions } from '@kilocode/db/schema';
import type { CloudAgentRunStateReport } from '@kilocode/worker-utils/cloud-agent-queue-report';
import {
  CLOUD_AGENT_RETENTION_BATCH_SIZE,
  createCloudAgentReportStore,
  retentionCutoff,
} from './report-store.js';

const sqlDialect = new PgDialect();
function renderQuery(query: SQL) {
  return sqlDialect.sqlToQuery(query);
}

const cloudAgentSessionId = 'workspace_12345678-1234-4234-8234-123456789abc';
const occurredAt = '2026-05-25T12:00:00.000Z';
const diagnostic = {
  errorMessageRedacted: 'The model provider is unavailable',
  errorExpiresAt: '2026-06-01T12:00:00.000Z',
};
const failedReport = {
  version: 1,
  type: 'run.state',
  occurredAt,
  session: { cloudAgentSessionId },
  run: {
    messageId: 'msg_failed',
    wrapperRunId: 'wr_first',
    status: 'failed',
    terminalAt: occurredAt,
    failureStage: 'agent_activity',
    failureCode: 'assistant_error',
    failureResponsibility: 'unknown',
    failureReason: 'provider_unavailable',
    diagnostic,
  },
} satisfies CloudAgentRunStateReport;
const storedFailedRun = {
  container: null,
  status: 'failed',
  wrapperRunId: 'wr_first',
  queuedAt: occurredAt,
  dispatchAcceptedAt: null,
  agentActivityObservedAt: null,
  terminalAt: occurredAt,
  failureStage: 'agent_activity',
  failureCode: 'assistant_error',
  failureResponsibility: 'unknown',
  failureReason: 'provider_unavailable',
  errorMessageRedacted: null,
  errorExpiresAt: null,
};

function makeDb(
  selectResults: unknown[][] = [],
  updateResults: unknown[][] = [],
  insertResults: unknown[][] = [],
  deleteResults: unknown[][] = [],
  executeResults: unknown[] = []
) {
  const inserts: Array<{
    table: unknown;
    values?: Record<string, unknown>;
    conflictValues?: Record<string, unknown>;
    conflictTarget?: unknown;
  }> = [];
  const updates: Array<{ table: unknown; values?: Record<string, unknown>; where?: SQL }> = [];
  const deletes: unknown[] = [];
  const deleteConditions: SQL[] = [];
  const selects: Array<{
    fields: Record<string, unknown>;
    table?: unknown;
    where?: SQL;
    joinTable?: unknown;
    joinCondition?: SQL;
  }> = [];
  const operations: string[] = [];
  const executedQueries: SQL[] = [];
  const execute = vi.fn(async (query: SQL) => {
    operations.push('execute');
    executedQueries.push(query);
    return executeResults.shift() ?? { rows: [] };
  });

  function insert(table: unknown) {
    const call: {
      table: unknown;
      values?: Record<string, unknown>;
      conflictValues?: Record<string, unknown>;
      conflictTarget?: unknown;
    } = { table };
    let returning = false;
    inserts.push(call);
    const chain = {
      values(values: Record<string, unknown>) {
        call.values = values;
        return chain;
      },
      onConflictDoNothing(config?: { target?: unknown }) {
        call.conflictTarget = config?.target;
        return chain;
      },
      onConflictDoUpdate(config: { set: Record<string, unknown> }) {
        call.conflictValues = config.set;
        return chain;
      },
      returning() {
        returning = true;
        return chain;
      },
      then(resolve: (value: unknown) => unknown) {
        return resolve(returning ? (insertResults.shift() ?? []) : undefined);
      },
    };
    return chain;
  }

  function update(table: unknown) {
    const call: { table: unknown; values?: Record<string, unknown>; where?: SQL } = { table };
    const result = updateResults.shift() ?? [];
    updates.push(call);
    const chain = {
      set(values: Record<string, unknown>) {
        call.values = values;
        return chain;
      },
      where(condition?: SQL) {
        call.where = condition;
        return chain;
      },
      returning() {
        return chain;
      },
      then(resolve: (value: unknown) => unknown) {
        return resolve(result);
      },
    };
    return chain;
  }

  function deleteFrom(table: unknown) {
    let returning = false;
    operations.push('delete');
    deletes.push(table);
    const chain = {
      where(condition: SQL) {
        deleteConditions.push(condition);
        return chain;
      },
      returning() {
        returning = true;
        return chain;
      },
      then(resolve: (value: unknown) => unknown) {
        return resolve(returning ? (deleteResults.shift() ?? []) : undefined);
      },
    };
    return chain;
  }

  function select(fields: Record<string, unknown>) {
    const call: {
      fields: Record<string, unknown>;
      table?: unknown;
      where?: SQL;
      joinTable?: unknown;
      joinCondition?: SQL;
    } = { fields };
    selects.push(call);
    const result = selectResults.shift() ?? [];
    const chain = {
      from(table: unknown) {
        call.table = table;
        return chain;
      },
      leftJoin(table: unknown, condition: SQL) {
        call.joinTable = table;
        call.joinCondition = condition;
        return chain;
      },
      where(condition: SQL) {
        call.where = condition;
        return chain;
      },
      limit() {
        return chain;
      },
      then(resolve: (value: unknown[]) => unknown) {
        return resolve(result);
      },
    };
    return chain;
  }

  const tx = { insert, update, delete: deleteFrom, select, execute };
  const transactionTx = {
    ...tx,
    transaction: vi.fn(async (operation: (transaction: typeof tx) => Promise<unknown>) =>
      operation(tx)
    ),
  };
  return {
    db: {
      insert,
      update,
      delete: deleteFrom,
      select,
      execute,
      transaction: vi.fn(
        async (operation: (transaction: typeof transactionTx) => Promise<unknown>) =>
          operation(transactionTx)
      ),
    },
    execute,
    inserts,
    updates,
    deletes,
    deleteConditions,
    selects,
    operations,
    executedQueries,
    tx: transactionTx,
  };
}

type SeededSessionParent = {
  cloudAgentSessionId: string;
  kiloSessionId: string;
  initialMessageId: string;
  createdAt: string;
};

/**
 * Deterministic in-memory store enforcing the same unique keys as
 * cloud_agent_sessions. Tests seed competing parents to inject concurrent
 * unique-key conflicts without a database.
 */
function makeSeededDb(seed: readonly SeededSessionParent[] = []) {
  const sessions = new Map<string, SeededSessionParent>();
  for (const row of seed) sessions.set(row.cloudAgentSessionId, { ...row });
  const runs = new Map<string, Record<string, unknown>>();
  const sessionInserts: Array<{ values: Record<string, unknown>; conflicted: boolean }> = [];
  const runInserts: Array<{ values: Record<string, unknown>; conflicted: boolean }> = [];

  function queryParams(condition: SQL | undefined): unknown[] {
    return condition ? renderQuery(condition).params : [];
  }

  function insert(table: unknown) {
    const call: { values?: Record<string, unknown> } = {};
    const chain = {
      values(values: Record<string, unknown>) {
        call.values = values;
        return chain;
      },
      onConflictDoNothing() {
        return chain;
      },
      then(resolve: (value: unknown) => unknown) {
        if (table === cloud_agent_sessions && call.values) {
          const values = call.values;
          const row: SeededSessionParent = {
            cloudAgentSessionId: String(values.cloud_agent_session_id),
            kiloSessionId: String(values.kilo_session_id),
            initialMessageId: String(values.initial_message_id),
            createdAt: String(values.created_at),
          };
          const conflicted = [...sessions.values()].some(
            existing =>
              existing.cloudAgentSessionId === row.cloudAgentSessionId ||
              existing.kiloSessionId === row.kiloSessionId ||
              existing.initialMessageId === row.initialMessageId
          );
          if (!conflicted) sessions.set(row.cloudAgentSessionId, row);
          sessionInserts.push({ values, conflicted });
          return resolve(undefined);
        }
        if (table === cloud_agent_session_runs && call.values) {
          const values = call.values;
          const key = `${String(values.cloud_agent_session_id)}\u0000${String(values.message_id)}`;
          const conflicted = runs.has(key);
          if (!conflicted) runs.set(key, { ...values });
          runInserts.push({ values, conflicted });
          return resolve(undefined);
        }
        return resolve(undefined);
      },
    };
    return chain;
  }

  function select(_fields: Record<string, unknown>) {
    let whereCondition: SQL | undefined;
    let joinCondition: SQL | undefined;
    const chain = {
      from(_table: unknown) {
        return chain;
      },
      leftJoin(_table: unknown, condition: SQL) {
        joinCondition = condition;
        return chain;
      },
      where(condition: SQL) {
        whereCondition = condition;
        return chain;
      },
      limit() {
        return chain;
      },
      then(resolve: (value: unknown[]) => unknown) {
        const [whereSessionId] = queryParams(whereCondition);
        const [, joinMessageId] = queryParams(joinCondition);
        const parent =
          typeof whereSessionId === 'string' ? sessions.get(whereSessionId) : undefined;
        if (!parent) {
          resolve([]);
          return;
        }
        const row: Record<string, unknown> = {
          createdAt: parent.createdAt,
          kiloSessionId: parent.kiloSessionId,
          initialMessageId: parent.initialMessageId,
        };
        const run =
          typeof joinMessageId === 'string'
            ? runs.get(`${parent.cloudAgentSessionId}\u0000${joinMessageId}`)
            : undefined;
        if (run) {
          Object.assign(row, {
            status: run.status,
            wrapperRunId: run.wrapper_run_id ?? null,
            container: run.container ?? null,
            queuedAt: run.queued_at ?? null,
            dispatchAcceptedAt: run.dispatch_accepted_at ?? null,
            agentActivityObservedAt: run.agent_activity_observed_at ?? null,
            terminalAt: run.terminal_at ?? null,
            failureStage: run.failure_stage ?? null,
            failureCode: run.failure_code ?? null,
            failureResponsibility: run.failure_responsibility ?? null,
            failureReason: run.failure_reason ?? null,
            errorMessageRedacted: run.error_message_redacted ?? null,
            errorExpiresAt: run.error_expires_at ?? null,
          });
        }
        resolve([row]);
      },
    };
    return chain;
  }

  const tx = {
    select,
    insert,
    execute: vi.fn(async () => ({ rows: [] })),
  };
  const transactionTx = {
    ...tx,
    transaction: vi.fn(async (operation: (transaction: typeof tx) => Promise<unknown>) =>
      operation(tx)
    ),
  };
  return {
    db: {
      transaction: vi.fn(
        async (operation: (transaction: typeof transactionTx) => Promise<unknown>) =>
          operation(transactionTx)
      ),
    },
    sessions,
    runs,
    sessionInserts,
    runInserts,
  };
}

describe('cloud agent reporting store', () => {
  const container = {
    provider: 'vercel',
    sandboxId: 'ses-sandbox',
    allocationId: 'allocation-1',
    instanceId: 'instance-1',
    instanceType: 'large',
    region: 'iad1',
    snapshotId: 'snapshot-1',
    runtimeBuildId: 'build-1',
    startSource: 'snapshot',
  } as const;

  const storedContainer = { container };

  const containerColumns = { container };

  it('inserts the observed container snapshot alongside run facts', async () => {
    const fake = makeDb([[{ createdAt: occurredAt }]]);
    const store = createCloudAgentReportStore(fake.db as never);
    await store.saveReport(
      { ...failedReport, run: { ...failedReport.run, container } },
      occurredAt
    );
    expect(fake.inserts[0]?.values).toMatchObject(containerColumns);
    expect(fake.db.transaction).toHaveBeenCalledOnce();
    expect(fake.execute).toHaveBeenCalledOnce();
    const [lockQuery] = fake.executedQueries.map(renderQuery);
    expect(lockQuery?.sql).toMatch(/pg_advisory_xact_lock/);
    expect(lockQuery?.params).toEqual([cloudAgentSessionId]);
  });

  it('runs single-statement session telemetry writes without transactions or advisory locks', async () => {
    const fake = makeDb([], [[{ cloudAgentSessionId }], [{ cloudAgentSessionId }]]);
    const store = createCloudAgentReportStore(fake.db as never);
    await store.createSessionReport({
      cloudAgentSessionId,
      kiloSessionId: 'ses_12345678901234567890123456',
      initialMessageId: 'msg_initial',
      occurredAt,
    });
    await expect(
      store.recordSandboxIdentity({ cloudAgentSessionId, sandboxId: 'ses-abc123' })
    ).resolves.toEqual({ applied: true });
    await expect(
      store.recordSessionFailure({
        cloudAgentSessionId,
        occurredAt,
        failure: { stage: 'transport', code: 'do_rpc_outcome_unknown' },
      })
    ).resolves.toEqual({ applied: true });
    expect(fake.db.transaction).not.toHaveBeenCalled();
    expect(fake.execute).not.toHaveBeenCalled();
  });

  it.each([
    { name: 'insert', row: { createdAt: occurredAt } },
    { name: 'update', row: { createdAt: occurredAt, ...storedFailedRun } },
  ])('returns the parent kilo session id on the applied $name path', async ({ row }) => {
    const kiloSessionId = 'ses_12345678901234567890123456';
    const fake = makeDb([[{ ...row, kiloSessionId }]]);
    const store = createCloudAgentReportStore(fake.db as never);

    await expect(store.saveReport(failedReport, occurredAt)).resolves.toEqual({
      outcome: 'applied',
      kiloSessionId,
      changed: true,
    });
  });

  it('fills a missing container snapshot on a terminal replay', async () => {
    const fake = makeDb([[{ createdAt: occurredAt, ...storedFailedRun }]]);
    const store = createCloudAgentReportStore(fake.db as never);
    await store.saveReport(
      { ...failedReport, run: { ...failedReport.run, container } },
      occurredAt
    );
    expect(fake.updates[0]?.values).toMatchObject(containerColumns);
  });

  it('skips the run update when an unchanged replay preserves stored timestamp formatting', async () => {
    const fake = makeDb([
      [
        {
          createdAt: occurredAt,
          ...storedFailedRun,
          queuedAt: '2026-05-25 12:00:00+00',
          terminalAt: '2026-05-25 12:00:00+00',
          errorMessageRedacted: diagnostic.errorMessageRedacted,
          errorExpiresAt: '2026-06-01 12:00:00+00',
        },
      ],
    ]);
    const store = createCloudAgentReportStore(fake.db as never);
    await expect(
      store.saveReport(
        { ...failedReport, run: { ...failedReport.run, queuedAt: occurredAt } },
        occurredAt
      )
    ).resolves.toEqual({ outcome: 'applied', kiloSessionId: null, changed: false });
    expect(fake.updates).toHaveLength(0);
  });

  it.each([
    undefined,
    container,
    { ...container, allocationId: 'allocation-2', instanceId: 'instance-2', region: 'fra1' },
    { provider: 'cloudflare', sandboxId: 'ses-other', instanceId: 'instance-3' } as const,
  ])(
    'retains the established container snapshot across duplicate or late reports: %j',
    async incoming => {
      const fake = makeDb([[{ createdAt: occurredAt, ...storedFailedRun, ...storedContainer }]]);
      const store = createCloudAgentReportStore(fake.db as never);
      await store.saveReport(
        {
          ...failedReport,
          run: { ...failedReport.run, ...(incoming ? { container: incoming } : {}) },
        },
        occurredAt
      );
      for (const column of Object.keys(containerColumns)) {
        expect(fake.updates[0]?.values).not.toHaveProperty(column);
      }
    }
  );

  it('creates a natural-key session report before setup proceeds', async () => {
    const fake = makeDb();
    const store = createCloudAgentReportStore(fake.db as never);
    await store.createSessionReport({
      cloudAgentSessionId,
      kiloSessionId: 'ses_12345678901234567890123456',
      initialMessageId: 'msg_initial',
      occurredAt,
    });
    expect(fake.db.transaction).not.toHaveBeenCalled();
    expect(fake.execute).not.toHaveBeenCalled();
    const insert = fake.inserts.find(call => call.table === cloud_agent_sessions);
    expect(insert?.values).toEqual({
      cloud_agent_session_id: cloudAgentSessionId,
      kilo_session_id: 'ses_12345678901234567890123456',
      initial_message_id: 'msg_initial',
      created_at: occurredAt,
    });
    expect(insert?.conflictTarget).toBe(cloud_agent_sessions.cloud_agent_session_id);
  });

  it('does not update an existing session on a conflicting session insert', async () => {
    const fake = makeDb();
    const store = createCloudAgentReportStore(fake.db as never);
    await store.createSessionReport({
      cloudAgentSessionId,
      kiloSessionId: 'ses_12345678901234567890123456',
      initialMessageId: 'msg_initial',
      occurredAt,
    });
    const insert = fake.inserts.find(call => call.table === cloud_agent_sessions);
    expect(insert).toBeDefined();
    expect(insert?.conflictValues).toBeUndefined();
    expect(fake.updates).toHaveLength(0);
  });

  it('accepts control-plane workspace_ session ids on the session report', async () => {
    const workspaceSessionId = 'workspace_12345678-1234-4234-8234-123456789abc';
    const fake = makeDb();
    const store = createCloudAgentReportStore(fake.db as never);
    await store.createSessionReport({
      cloudAgentSessionId: workspaceSessionId,
      kiloSessionId: 'ses_12345678901234567890123456',
      initialMessageId: 'msg_initial',
      occurredAt,
    });
    expect(fake.inserts.find(call => call.table === cloud_agent_sessions)?.values).toEqual({
      cloud_agent_session_id: workspaceSessionId,
      kilo_session_id: 'ses_12345678901234567890123456',
      initial_message_id: 'msg_initial',
      created_at: occurredAt,
    });
  });

  it('attaches a derived sandbox identity to an existing session anchor', async () => {
    const fake = makeDb([], [[{ cloudAgentSessionId }]]);
    const store = createCloudAgentReportStore(fake.db as never);
    const result = await store.recordSandboxIdentity({
      cloudAgentSessionId,
      sandboxId: 'ses-abc123',
    });
    expect(result).toEqual({ applied: true });
    expect(fake.db.transaction).not.toHaveBeenCalled();
    expect(fake.execute).not.toHaveBeenCalled();
    const update = fake.updates.find(call => call.table === cloud_agent_sessions);
    expect(update?.values).toEqual({
      sandbox_id: 'ses-abc123',
    });
    expect(update?.where).toBeDefined();
    if (!update?.where) {
      throw new Error('expected sandbox identity update predicate');
    }
    const query = getWorkerDb('postgres://unused:unused@localhost:0/unused')
      .update(cloud_agent_sessions)
      .set({ sandbox_id: 'ses-abc123' })
      .where(update.where)
      .toSQL().sql;
    expect(query).toMatch(/"cloud_agent_sessions"\."sandbox_id"\s+is null/i);
  });

  it('records a typed pre-run failure with temporary sanitized detail', async () => {
    const fake = makeDb([], [[{ cloudAgentSessionId }]]);
    const store = createCloudAgentReportStore(fake.db as never);
    const result = await store.recordSessionFailure({
      cloudAgentSessionId,
      occurredAt,
      failure: {
        stage: 'initial_admission',
        code: 'initial_queue_full',
        admissionCode: 'PENDING_QUEUE_FULL',
      },
      diagnostic: {
        errorMessageRedacted: 'Initial queue is full',
        errorExpiresAt: '2026-06-01T12:00:00.000Z',
      },
    });
    expect(result).toEqual({ applied: true });
    expect(fake.db.transaction).not.toHaveBeenCalled();
    expect(fake.execute).not.toHaveBeenCalled();
    expect(fake.updates.find(call => call.table === cloud_agent_sessions)?.values).toMatchObject({
      failure_at: occurredAt,
      failure_stage: 'initial_admission',
      failure_code: 'initial_queue_full',
      failure_responsibility: 'platform',
      failure_reason: 'admission_capacity',
      error_message_redacted: 'Initial queue is full',
    });
  });

  it('attributes an admission rejection from the preserved admission code', async () => {
    const fake = makeDb([], [[{ cloudAgentSessionId }]]);
    const store = createCloudAgentReportStore(fake.db as never);
    const result = await store.recordSessionFailure({
      cloudAgentSessionId,
      occurredAt,
      failure: {
        stage: 'initial_admission',
        code: 'initial_admission_rejected',
        admissionCode: 'INTERNAL',
      },
    });
    expect(result).toEqual({ applied: true });
    expect(fake.updates.find(call => call.table === cloud_agent_sessions)?.values).toMatchObject({
      failure_stage: 'initial_admission',
      failure_code: 'initial_admission_rejected',
      failure_responsibility: 'platform',
      failure_reason: 'admission_internal',
    });
  });

  it('preserves the first typed pre-run failure fact on later reports', async () => {
    const fake = makeDb([], [[]]);
    const store = createCloudAgentReportStore(fake.db as never);
    const result = await store.recordSessionFailure({
      cloudAgentSessionId,
      occurredAt: '2026-05-25T12:01:00.000Z',
      failure: { stage: 'transport', code: 'do_rpc_outcome_unknown' },
    });
    const predicate = fake.updates.find(call => call.table === cloud_agent_sessions)?.where;
    expect(result).toEqual({ applied: false });
    expect(fake.db.transaction).not.toHaveBeenCalled();
    expect(fake.execute).not.toHaveBeenCalled();
    expect(predicate).toBeDefined();
    if (!predicate) {
      throw new Error('expected session failure update predicate');
    }
    const query = getWorkerDb('postgres://unused:unused@localhost:0/unused')
      .update(cloud_agent_sessions)
      .set({ failure_at: occurredAt })
      .where(predicate)
      .toSQL().sql;
    expect(query).toMatch(/"cloud_agent_sessions"\."failure_at"\s+is null/i);
  });

  it('does not manufacture a parent for an unrecognized run report', async () => {
    const fake = makeSeededDb();
    const store = createCloudAgentReportStore(fake.db as never);
    const result = await store.saveReport(
      {
        version: 1,
        type: 'run.state',
        occurredAt,
        session: { cloudAgentSessionId },
        run: { messageId: 'msg_missing_parent', status: 'queued', queuedAt: occurredAt },
      },
      occurredAt
    );
    expect(result).toEqual({ outcome: 'missing_parent' });
    expect(fake.sessionInserts).toHaveLength(0);
    expect(fake.runInserts).toHaveLength(0);
  });

  const anchor = {
    kiloSessionId: 'ses_12345678901234567890123456',
    initialMessageId: 'msg_anchor_initial',
    reportingCreatedAt: occurredAt,
  };
  const anchoredReport = {
    version: 1,
    type: 'run.state',
    occurredAt,
    session: { cloudAgentSessionId, ...anchor },
    run: { messageId: 'msg_anchor_run', status: 'queued', queuedAt: occurredAt },
  } satisfies CloudAgentRunStateReport;

  it('creates a retention-eligible parent from a trusted anchor then applies the run', async () => {
    const fake = makeSeededDb();
    const store = createCloudAgentReportStore(fake.db as never);

    expect(await store.saveReport(anchoredReport, occurredAt)).toEqual({
      outcome: 'applied',
      kiloSessionId: anchor.kiloSessionId,
      changed: true,
    });
    expect(fake.sessionInserts).toEqual([
      {
        values: {
          cloud_agent_session_id: cloudAgentSessionId,
          kilo_session_id: anchor.kiloSessionId,
          initial_message_id: anchor.initialMessageId,
          created_at: anchor.reportingCreatedAt,
        },
        conflicted: false,
      },
    ]);
    expect(fake.runInserts).toHaveLength(1);
    expect(fake.runInserts[0]?.values).toMatchObject({
      cloud_agent_session_id: cloudAgentSessionId,
      message_id: 'msg_anchor_run',
      status: 'queued',
    });
    expect(fake.sessions.get(cloudAgentSessionId)).toEqual({
      cloudAgentSessionId,
      kiloSessionId: anchor.kiloSessionId,
      initialMessageId: anchor.initialMessageId,
      createdAt: anchor.reportingCreatedAt,
    });
    expect(fake.runs.get(`${cloudAgentSessionId}\u0000msg_anchor_run`)).toMatchObject({
      cloud_agent_session_id: cloudAgentSessionId,
      message_id: 'msg_anchor_run',
      status: 'queued',
    });
  });

  it('refuses to resurrect a parent for an anchor older than the retention cutoff', async () => {
    const fake = makeSeededDb();
    const store = createCloudAgentReportStore(fake.db as never);
    const expiredAnchor = {
      ...anchoredReport,
      session: {
        cloudAgentSessionId,
        ...anchor,
        reportingCreatedAt: new Date(
          Date.parse(occurredAt) - 91 * 24 * 60 * 60 * 1000
        ).toISOString(),
      },
    } satisfies CloudAgentRunStateReport;

    expect(await store.saveReport(expiredAnchor, occurredAt)).toEqual({
      outcome: 'expired',
    });
    expect(fake.sessionInserts).toHaveLength(0);
    expect(fake.runInserts).toHaveLength(0);
    expect(fake.sessions.size).toBe(0);
  });

  const seededUniqueKeyConflicts: Array<{
    uniqueKey: string;
    competingParent: SeededSessionParent;
  }> = [
    {
      uniqueKey: 'kilo_session_id',
      competingParent: {
        cloudAgentSessionId: 'workspace_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        kiloSessionId: anchor.kiloSessionId,
        initialMessageId: 'msg_competing_initial',
        createdAt: occurredAt,
      },
    },
    {
      uniqueKey: 'initial_message_id',
      competingParent: {
        cloudAgentSessionId: 'workspace_bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        kiloSessionId: 'ses_zzzzzzzzzzzzzzzzzzzzzzzzzz',
        initialMessageId: anchor.initialMessageId,
        createdAt: occurredAt,
      },
    },
  ];

  it.each(seededUniqueKeyConflicts)(
    'reports conflict when a seeded parent owns the $uniqueKey unique key and cannot be read back',
    async ({ competingParent }) => {
      const error = vi.spyOn(console, 'error').mockImplementation(() => {});
      try {
        const fake = makeSeededDb([competingParent]);
        const store = createCloudAgentReportStore(fake.db as never);

        expect(await store.saveReport(anchoredReport, occurredAt)).toEqual({
          outcome: 'conflict',
        });
        expect(fake.sessionInserts).toEqual([
          {
            values: {
              cloud_agent_session_id: cloudAgentSessionId,
              kilo_session_id: anchor.kiloSessionId,
              initial_message_id: anchor.initialMessageId,
              created_at: anchor.reportingCreatedAt,
            },
            conflicted: true,
          },
        ]);
        expect(fake.sessions.get(competingParent.cloudAgentSessionId)).toEqual(competingParent);
        expect(fake.sessions.has(cloudAgentSessionId)).toBe(false);
        expect(fake.runInserts).toHaveLength(0);
        expect(error).toHaveBeenCalledWith(
          'Cloud Agent report could not ensure its session parent',
          expect.objectContaining({
            cloudAgentSessionId,
            messageId: anchoredReport.run.messageId,
          })
        );
      } finally {
        error.mockRestore();
      }
    }
  );

  it('leaves an existing parent untouched when applying an anchored report', async () => {
    const fake = makeDb([
      [
        {
          createdAt: occurredAt,
          kiloSessionId: anchor.kiloSessionId,
          initialMessageId: anchor.initialMessageId,
        },
      ],
    ]);
    const store = createCloudAgentReportStore(fake.db as never);

    expect(await store.saveReport(anchoredReport, occurredAt)).toEqual({
      outcome: 'applied',
      kiloSessionId: anchor.kiloSessionId,
      changed: true,
    });
    expect(fake.inserts.some(call => call.table === cloud_agent_sessions)).toBe(false);
  });

  it('repairs a planned initial message from the first queued message and applies the run', async () => {
    const plannedInitialMessageId = 'msg_planned_initial';
    const fake = makeDb(
      [
        [
          {
            createdAt: occurredAt,
            kiloSessionId: anchor.kiloSessionId,
            initialMessageId: plannedInitialMessageId,
          },
        ],
      ],
      [[{ cloudAgentSessionId }]]
    );
    const store = createCloudAgentReportStore(fake.db as never);

    expect(await store.saveReport(anchoredReport, occurredAt)).toEqual({
      outcome: 'applied',
      kiloSessionId: anchor.kiloSessionId,
      changed: true,
    });
    expect(fake.updates.find(call => call.table === cloud_agent_sessions)?.values).toEqual({
      initial_message_id: anchor.initialMessageId,
    });
    const predicate = fake.updates.find(call => call.table === cloud_agent_sessions)?.where;
    expect(predicate).toBeDefined();
    if (!predicate) {
      throw new Error('expected session parent repair update predicate');
    }
    const repair = getWorkerDb('postgres://unused:unused@localhost:0/unused')
      .select()
      .from(cloud_agent_sessions)
      .where(predicate)
      .toSQL();
    expect(repair.sql).toMatch(/"cloud_agent_sessions"\."cloud_agent_session_id"\s*=\s*\$\d/i);
    expect(repair.sql).toMatch(/"cloud_agent_sessions"\."initial_message_id"\s*=\s*\$\d/i);
    expect(repair.params).toContain(cloudAgentSessionId);
    expect(repair.params).toContain(plannedInitialMessageId);
    expect(repair.params).not.toContain(anchor.initialMessageId);
    expect(
      fake.inserts.find(call => call.table === cloud_agent_session_runs)?.values
    ).toMatchObject({
      cloud_agent_session_id: cloudAgentSessionId,
      message_id: 'msg_anchor_run',
      status: 'queued',
    });
  });

  it('returns expired for a stale initial message on an expired parent without repairing it', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const fake = makeDb([
        [
          {
            createdAt: '2026-01-01T00:00:00.000Z',
            kiloSessionId: anchor.kiloSessionId,
            initialMessageId: 'msg_planned_initial',
          },
        ],
      ]);
      const store = createCloudAgentReportStore(fake.db as never);

      expect(await store.saveReport(anchoredReport, occurredAt)).toEqual({ outcome: 'expired' });
      expect(fake.updates).toHaveLength(0);
      expect(fake.inserts).toHaveLength(0);
      expect(warn).not.toHaveBeenCalled();
    } finally {
      error.mockRestore();
      warn.mockRestore();
    }
  });

  it('refuses the repair when another parent already owns the anchor message', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const fake = makeDb([
        [
          {
            createdAt: occurredAt,
            kiloSessionId: anchor.kiloSessionId,
            initialMessageId: 'msg_planned_initial',
          },
        ],
        [{ cloudAgentSessionId: 'workspace_other' }],
      ]);
      const store = createCloudAgentReportStore(fake.db as never);

      expect(await store.saveReport(anchoredReport, occurredAt)).toEqual({ outcome: 'conflict' });
      expect(fake.updates).toHaveLength(0);
      expect(fake.inserts).toHaveLength(0);
      expect(error).toHaveBeenCalledWith(
        'Cloud Agent report anchor conflicts with existing session parent',
        expect.objectContaining({ mismatch: 'anchor_message_owned_by_other_parent' })
      );
    } finally {
      error.mockRestore();
    }
  });

  it('refuses an anchored report from a different Kilo session', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const fake = makeDb([
        [
          {
            createdAt: occurredAt,
            kiloSessionId: 'ses_zzzzzzzzzzzzzzzzzzzzzzzzzz',
            initialMessageId: 'msg_other_initial',
          },
        ],
      ]);
      const store = createCloudAgentReportStore(fake.db as never);

      expect(await store.saveReport(anchoredReport, occurredAt)).toEqual({ outcome: 'conflict' });
      expect(fake.inserts).toHaveLength(0);
      expect(error).toHaveBeenCalledWith(
        'Cloud Agent report anchor conflicts with existing session parent',
        expect.objectContaining({ mismatch: 'different_session' })
      );
    } finally {
      error.mockRestore();
    }
  });

  it('persists run milestones, typed failure and sanitized detail by natural composite key', async () => {
    const fake = makeDb([[{ createdAt: occurredAt }]]);
    const store = createCloudAgentReportStore(fake.db as never);
    const result = await store.saveReport(
      {
        version: 1,
        type: 'run.state',
        occurredAt,
        session: { cloudAgentSessionId },
        run: {
          messageId: 'msg_failed',
          status: 'failed',
          queuedAt: occurredAt,
          terminalAt: occurredAt,
          failureStage: 'pre_dispatch',
          failureCode: 'workspace_setup_failed',
          workspaceFailureSubtype: 'setup_command_failed',
          failureResponsibility: 'user',
          failureReason: 'setup_command',
          diagnostic: {
            errorMessageRedacted: 'Workspace setup failed',
            errorExpiresAt: '2026-06-01T12:00:00.000Z',
          },
        },
      },
      occurredAt
    );
    expect(result).toEqual({ outcome: 'applied', kiloSessionId: null, changed: true });
    expect(
      fake.inserts.find(call => call.table === cloud_agent_session_runs)?.values
    ).toMatchObject({
      cloud_agent_session_id: cloudAgentSessionId,
      message_id: 'msg_failed',
      failure_code: 'workspace_setup_failed',
      failure_responsibility: 'user',
      failure_reason: 'setup_command',
      error_message_redacted: 'Workspace setup failed',
    });
  });

  it('persists a provider failure responsibility and reason unchanged', async () => {
    const fake = makeDb([[{ createdAt: occurredAt }]]);
    const store = createCloudAgentReportStore(fake.db as never);
    const result = await store.saveReport(
      {
        ...failedReport,
        run: {
          ...failedReport.run,
          failureResponsibility: 'provider',
          failureReason: 'provider_unavailable',
        },
      },
      occurredAt
    );
    expect(result).toEqual({ outcome: 'applied', kiloSessionId: null, changed: true });
    expect(
      fake.inserts.find(call => call.table === cloud_agent_session_runs)?.values
    ).toMatchObject({
      cloud_agent_session_id: cloudAgentSessionId,
      message_id: failedReport.run.messageId,
      status: 'failed',
      failure_responsibility: 'provider',
      failure_reason: 'provider_unavailable',
    });
  });

  it('does not attach responsibility from a replay with conflicting terminal facts', async () => {
    const fake = makeDb([
      [
        {
          createdAt: occurredAt,
          status: 'failed',
          wrapperRunId: null,
          queuedAt: occurredAt,
          dispatchAcceptedAt: null,
          agentActivityObservedAt: null,
          terminalAt: occurredAt,
          failureStage: 'unknown',
          failureCode: 'unclassified',
          failureResponsibility: null,
          failureReason: null,
          errorMessageRedacted: null,
          errorExpiresAt: null,
        },
      ],
    ]);
    const store = createCloudAgentReportStore(fake.db as never);
    await store.saveReport(
      {
        version: 1,
        type: 'run.state',
        occurredAt,
        session: { cloudAgentSessionId },
        run: {
          messageId: 'msg_failed',
          status: 'failed',
          terminalAt: occurredAt,
          failureStage: 'agent_activity',
          failureCode: 'payment_required',
          failureResponsibility: 'user',
          failureReason: 'insufficient_credits',
        },
      },
      occurredAt
    );
    expect(fake.updates.filter(call => call.table === cloud_agent_session_runs)).toHaveLength(0);
  });

  it('does not rewrite established terminal outcomes and earliest observed dispatch on replay', async () => {
    const fake = makeDb([
      [
        {
          createdAt: occurredAt,
          status: 'failed',
          wrapperRunId: 'wr_first',
          queuedAt: occurredAt,
          dispatchAcceptedAt: '2026-05-25T12:02:00.000Z',
          agentActivityObservedAt: null,
          terminalAt: '2026-05-25T12:04:00.000Z',
          failureStage: 'unknown',
          failureCode: 'unclassified',
          failureResponsibility: 'unknown',
          failureReason: 'unclassified',
          errorMessageRedacted: diagnostic.errorMessageRedacted,
          errorExpiresAt: diagnostic.errorExpiresAt,
        },
      ],
    ]);
    const store = createCloudAgentReportStore(fake.db as never);
    await store.saveReport(
      {
        version: 1,
        type: 'run.state',
        occurredAt: '2026-05-25T12:05:00.000Z',
        session: { cloudAgentSessionId },
        run: {
          messageId: 'msg_failed',
          status: 'accepted',
          wrapperRunId: 'wr_second',
          dispatchAcceptedAt: '2026-05-25T12:03:00.000Z',
        },
      },
      occurredAt
    );
    expect(fake.updates).toHaveLength(0);
  });

  it('stores diagnostics using only the matching session and message', async () => {
    const fake = makeDb([[{ createdAt: occurredAt }]]);
    const store = createCloudAgentReportStore(fake.db as never);

    expect(await store.saveReport(failedReport, occurredAt)).toEqual({
      outcome: 'applied',
      kiloSessionId: null,
      changed: true,
    });
    expect(fake.inserts[0]?.values).toMatchObject({
      cloud_agent_session_id: cloudAgentSessionId,
      message_id: failedReport.run.messageId,
      status: 'failed',
      error_message_redacted: diagnostic.errorMessageRedacted,
      error_expires_at: diagnostic.errorExpiresAt,
    });
    expect(fake.selects).toHaveLength(1);
    const selection = fake.selects[0];
    expect(selection?.fields.errorMessageRedacted).toBe(
      cloud_agent_session_runs.error_message_redacted
    );
    expect(selection?.fields.errorExpiresAt).toBe(cloud_agent_session_runs.error_expires_at);
    expect(selection?.joinTable).toBe(cloud_agent_session_runs);
    if (!selection?.where || !selection.joinCondition) {
      throw new Error('expected merged parent and run selection predicates');
    }
    const query = getWorkerDb('postgres://unused:unused@localhost:0/unused')
      .select()
      .from(cloud_agent_sessions)
      .leftJoin(cloud_agent_session_runs, selection.joinCondition)
      .where(selection.where)
      .toSQL();
    expect(query.sql).toMatch(
      /left join "cloud_agent_session_runs" on .*"cloud_agent_session_runs"\."cloud_agent_session_id" = \$\d+ and "cloud_agent_session_runs"\."message_id" = \$\d+/i
    );
    expect(query.sql).toMatch(/"cloud_agent_sessions"\."cloud_agent_session_id" = \$\d+/);
    expect(query.params).toEqual(
      expect.arrayContaining([cloudAgentSessionId, failedReport.run.messageId])
    );
  });

  it.each([
    ['missing', undefined],
    ['empty message', { ...diagnostic, errorMessageRedacted: '' }],
    ['oversized message', { ...diagnostic, errorMessageRedacted: 'm'.repeat(4097) }],
    ['invalid expiry', { ...diagnostic, errorExpiresAt: 'invalid timestamp' }],
    ['expiry at terminal time', { ...diagnostic, errorExpiresAt: occurredAt }],
    ['expiry beyond 30 days', { ...diagnostic, errorExpiresAt: '2026-06-25T12:00:00.000Z' }],
  ])('does not store a %s diagnostic or lose the outcome', async (_name, invalidDiagnostic) => {
    const fake = makeDb([[{ createdAt: occurredAt }]]);
    const store = createCloudAgentReportStore(fake.db as never);
    const report: CloudAgentRunStateReport = {
      ...failedReport,
      run: {
        ...failedReport.run,
        diagnostic: invalidDiagnostic as CloudAgentRunStateReport['run']['diagnostic'],
      },
    };

    expect(await store.saveReport(report, occurredAt)).toEqual({
      outcome: 'applied',
      kiloSessionId: null,
      changed: true,
    });
    expect(fake.inserts[0]?.values).toMatchObject({ status: 'failed' });
    expect(fake.inserts[0]?.values).not.toHaveProperty('error_message_redacted');
    expect(fake.inserts[0]?.values).not.toHaveProperty('error_expires_at');
  });

  it.each(['queued', 'accepted', 'completed', 'interrupted'] as const)(
    'never stores diagnostics on a %s run',
    async status => {
      const fake = makeDb([[{ createdAt: occurredAt }]]);
      const store = createCloudAgentReportStore(fake.db as never);
      await store.saveReport(
        {
          ...failedReport,
          run: {
            messageId: failedReport.run.messageId,
            status,
            dispatchAcceptedAt: status === 'accepted' ? occurredAt : undefined,
            terminalAt: status === 'completed' || status === 'interrupted' ? occurredAt : undefined,
            diagnostic,
          },
        },
        occurredAt
      );

      expect(fake.inserts[0]?.values).toMatchObject({ status });
      expect(fake.inserts[0]?.values).not.toHaveProperty('error_message_redacted');
      expect(fake.inserts[0]?.values).not.toHaveProperty('error_expires_at');
    }
  );

  it.each([null, '2026-05-29 12:00:00+00'])(
    'fills missing metadata without losing established diagnostic content or extending expiry %s',
    async errorExpiresAt => {
      const fake = makeDb([
        [
          {
            createdAt: occurredAt,
            ...storedFailedRun,
            wrapperRunId: null,
            terminalAt: '2026-05-25 12:00:00+00',
            failureResponsibility: null,
            failureReason: null,
            errorMessageRedacted: errorExpiresAt ? 'Original diagnostic' : null,
            errorExpiresAt,
          },
        ],
      ]);
      const store = createCloudAgentReportStore(fake.db as never);
      await store.saveReport(failedReport, occurredAt);

      expect(fake.updates[0]?.values).toMatchObject({
        status: 'failed',
        wrapper_run_id: 'wr_first',
        terminal_at: '2026-05-25 12:00:00+00',
        failure_responsibility: failedReport.run.failureResponsibility,
        failure_reason: failedReport.run.failureReason,
        error_message_redacted: errorExpiresAt
          ? 'Original diagnostic'
          : diagnostic.errorMessageRedacted,
        error_expires_at: errorExpiresAt ?? diagnostic.errorExpiresAt,
      });
    }
  );

  it.each(['queued', 'accepted'] as const)(
    'adds diagnostics on the first terminal report after %s',
    async status => {
      const fake = makeDb([
        [
          {
            createdAt: occurredAt,
            ...storedFailedRun,
            status,
            terminalAt: null,
            failureStage: null,
            failureCode: null,
            failureResponsibility: null,
            failureReason: null,
          },
        ],
      ]);
      const store = createCloudAgentReportStore(fake.db as never);
      await store.saveReport(failedReport, occurredAt);
      expect(fake.updates[0]?.values).toMatchObject({
        status: 'failed',
        terminal_at: occurredAt,
        error_message_redacted: diagnostic.errorMessageRedacted,
        error_expires_at: diagnostic.errorExpiresAt,
      });
    }
  );

  it.each([
    { name: 'terminal status', existing: { status: 'completed' }, updates: false },
    { name: 'failure code', existing: { failureCode: 'wrapper_no_output' }, updates: false },
    { name: 'responsibility', existing: { failureResponsibility: 'platform' }, updates: false },
    { name: 'reason', existing: { failureReason: 'assistant_unknown' }, updates: false },
    { name: 'wrapper identity', existing: { wrapperRunId: 'wr_other' }, updates: false },
    {
      name: 'earlier terminal timestamp',
      existing: { terminalAt: '2026-05-25T11:59:00.000Z' },
      updates: false,
    },
    {
      name: 'later terminal timestamp',
      existing: { terminalAt: '2026-05-25T12:01:00.000Z' },
      updates: false,
    },
    {
      name: 'unidentified terminal timestamp',
      existing: { wrapperRunId: null, terminalAt: '2026-05-25T11:59:00.000Z' },
      updates: true,
    },
  ])(
    'does not fill diagnostics from a replay with conflicting $name',
    async ({ existing, updates }) => {
      const fake = makeDb([[{ createdAt: occurredAt, ...storedFailedRun, ...existing }]]);
      const store = createCloudAgentReportStore(fake.db as never);
      expect(await store.saveReport(failedReport, occurredAt)).toEqual({
        outcome: 'applied',
        kiloSessionId: null,
        changed: updates,
      });
      const runUpdate = fake.updates.find(call => call.table === cloud_agent_session_runs);
      if (!updates) {
        expect(runUpdate).toBeUndefined();
        return;
      }
      expect(runUpdate?.values).toMatchObject({
        error_message_redacted: null,
        error_expires_at: null,
      });
    }
  );

  it('keeps the first terminal timestamp across two mismatched replays without admitting rejected diagnostics', async () => {
    const existing = {
      ...storedFailedRun,
      queuedAt: '2026-05-25T11:57:30.000Z',
      dispatchAcceptedAt: '2026-05-25T11:58:30.000Z',
      agentActivityObservedAt: '2026-05-25T11:59:30.000Z',
      terminalAt: '2026-05-25T12:01:00.000Z',
    };
    const report = {
      ...failedReport,
      run: {
        ...failedReport.run,
        queuedAt: '2026-05-25T11:57:00.000Z',
        dispatchAcceptedAt: '2026-05-25T11:58:00.000Z',
        agentActivityObservedAt: '2026-05-25T11:59:00.000Z',
      },
    };
    const selectResults: unknown[][] = [[{ createdAt: occurredAt, ...existing }]];
    const fake = makeDb(selectResults);
    const store = createCloudAgentReportStore(fake.db as never);
    await store.saveReport(report, '2026-05-25T12:02:00.000Z');
    const firstUpdate = fake.updates[0]?.values;
    if (!firstUpdate) throw new Error('expected first replay update');
    expect(fake.updates).toHaveLength(1);
    expect(firstUpdate).toMatchObject({
      status: 'failed',
      queued_at: report.run.queuedAt,
      dispatch_accepted_at: report.run.dispatchAcceptedAt,
      agent_activity_observed_at: report.run.agentActivityObservedAt,
      terminal_at: existing.terminalAt,
      error_message_redacted: null,
      error_expires_at: null,
    });
    selectResults.push([
      {
        createdAt: occurredAt,
        ...existing,
        queuedAt: firstUpdate.queued_at,
        dispatchAcceptedAt: firstUpdate.dispatch_accepted_at,
        agentActivityObservedAt: firstUpdate.agent_activity_observed_at,
        terminalAt: firstUpdate.terminal_at,
        errorMessageRedacted: firstUpdate.error_message_redacted,
        errorExpiresAt: firstUpdate.error_expires_at,
      },
    ]);
    await store.saveReport(report, '2026-05-25T12:02:00.000Z');

    expect(fake.updates).toHaveLength(1);
  });

  it.each(['failed', 'completed', 'interrupted'] as const)(
    'fills a null legacy terminal time only when the failed replay matches status %s',
    async status => {
      const fake = makeDb([
        [{ createdAt: occurredAt, ...storedFailedRun, status, terminalAt: null }],
      ]);
      const store = createCloudAgentReportStore(fake.db as never);
      await store.saveReport(failedReport, occurredAt);
      const runUpdate = fake.updates.find(call => call.table === cloud_agent_session_runs);
      if (status === 'failed') {
        expect(runUpdate?.values).toMatchObject({
          status,
          terminal_at: occurredAt,
          error_message_redacted: diagnostic.errorMessageRedacted,
          error_expires_at: diagnostic.errorExpiresAt,
        });
      } else {
        expect(runUpdate).toBeUndefined();
      }
    }
  );

  it('does not fill diagnostics for the same failure code at a different stage', async () => {
    const fake = makeDb([
      [
        {
          createdAt: occurredAt,
          ...storedFailedRun,
          failureStage: 'pre_dispatch',
          failureCode: 'payment_required',
        },
      ],
    ]);
    const store = createCloudAgentReportStore(fake.db as never);
    await store.saveReport(
      {
        ...failedReport,
        run: { ...failedReport.run, failureCode: 'payment_required' },
      },
      occurredAt
    );
    expect(fake.updates.filter(call => call.table === cloud_agent_session_runs)).toHaveLength(0);
  });

  it.each([
    undefined,
    { ...diagnostic, errorMessageRedacted: 'The agent failed' },
    { ...diagnostic, errorMessageRedacted: '' },
    { ...diagnostic, errorExpiresAt: 'invalid timestamp' },
    { ...diagnostic, errorExpiresAt: '2026-06-24T12:00:00.000Z' },
  ])(
    'preserves the first diagnostic on absent, conflicting, invalid, or later-expiry replays: %j',
    async incomingDiagnostic => {
      const fake = makeDb([
        [
          {
            createdAt: occurredAt,
            ...storedFailedRun,
            errorMessageRedacted: diagnostic.errorMessageRedacted,
            errorExpiresAt: diagnostic.errorExpiresAt,
          },
        ],
      ]);
      const store = createCloudAgentReportStore(fake.db as never);
      await store.saveReport(
        {
          ...failedReport,
          run: { ...failedReport.run, diagnostic: incomingDiagnostic },
        },
        occurredAt
      );
      expect(fake.updates).toHaveLength(0);
    }
  );

  it('does not persist diagnostic text that has already expired', async () => {
    const fake = makeDb([[{ createdAt: occurredAt }]]);
    const store = createCloudAgentReportStore(fake.db as never);
    expect(await store.saveReport(failedReport, diagnostic.errorExpiresAt)).toEqual({
      outcome: 'applied',
      kiloSessionId: null,
      changed: true,
    });
    expect(fake.inserts[0]?.values).toMatchObject({ status: 'failed' });
    expect(fake.inserts[0]?.values).not.toHaveProperty('error_message_redacted');
    expect(fake.inserts[0]?.values).not.toHaveProperty('error_expires_at');
  });

  it('clears expired diagnostic text and expiry across repeated reports', async () => {
    const existing = {
      ...storedFailedRun,
      errorMessageRedacted: diagnostic.errorMessageRedacted,
      errorExpiresAt: diagnostic.errorExpiresAt,
    };
    const selectResults: unknown[][] = [[{ createdAt: occurredAt, ...existing }]];
    const fake = makeDb(selectResults);
    const store = createCloudAgentReportStore(fake.db as never);
    await store.saveReport(failedReport, diagnostic.errorExpiresAt);
    const firstUpdate = fake.updates[0]?.values;
    if (!firstUpdate) throw new Error('expected first replay update');
    expect(fake.updates).toHaveLength(1);
    expect(firstUpdate).toMatchObject({
      status: 'failed',
      error_message_redacted: null,
      error_expires_at: null,
    });
    selectResults.push([
      {
        createdAt: occurredAt,
        ...existing,
        errorMessageRedacted: firstUpdate.error_message_redacted,
        errorExpiresAt: firstUpdate.error_expires_at,
      },
    ]);
    await store.saveReport(failedReport, diagnostic.errorExpiresAt);

    expect(fake.updates).toHaveLength(1);
  });

  it('does not revive expired diagnostics after cleanup clears their expiry', async () => {
    const existing = {
      ...storedFailedRun,
      errorMessageRedacted: diagnostic.errorMessageRedacted,
      errorExpiresAt: '2026-06-01 12:00:00+00',
    };
    const selectResults: unknown[][] = [];
    const fake = makeDb(selectResults);
    const store = createCloudAgentReportStore(fake.db as never);
    await store.removeExpiredData(diagnostic.errorExpiresAt);
    expect(fake.executedQueries).toHaveLength(3);
    const [cleanup] = fake.executedQueries.map(renderQuery);
    if (!cleanup) throw new Error('expected cleanup query');
    const normalizedSql = cleanup.sql.replace(/\s+/g, ' ');
    const setClause = normalizedSql.match(/\bSET (.+?) WHERE\b/)?.[1] ?? '';
    const clearedFields = Object.fromEntries(
      [...setClause.matchAll(/"([^"]+)" = NULL/g)].map(([, column]) => [column, null])
    );
    expect(clearedFields).toEqual({ error_message_redacted: null, error_expires_at: null });
    selectResults.push([
      {
        createdAt: occurredAt,
        ...existing,
        errorMessageRedacted: clearedFields.error_message_redacted ?? null,
        errorExpiresAt: clearedFields.error_expires_at ?? null,
      },
    ]);
    await store.saveReport(failedReport, diagnostic.errorExpiresAt);

    expect(fake.updates).toHaveLength(0);
  });

  it('stores a later turn diagnostic after an earlier turn diagnostic expires', async () => {
    const fake = makeDb([
      [
        {
          createdAt: occurredAt,
          ...storedFailedRun,
          errorMessageRedacted: diagnostic.errorMessageRedacted,
          errorExpiresAt: diagnostic.errorExpiresAt,
        },
      ],
      [{ createdAt: occurredAt }],
    ]);
    const store = createCloudAgentReportStore(fake.db as never);
    await store.saveReport(failedReport, diagnostic.errorExpiresAt);
    const nextReport = {
      ...failedReport,
      occurredAt: diagnostic.errorExpiresAt,
      run: {
        ...failedReport.run,
        messageId: 'msg_next_failed',
        terminalAt: diagnostic.errorExpiresAt,
        diagnostic: { ...diagnostic, errorExpiresAt: '2026-07-01T12:00:00.000Z' },
      },
    };
    await store.saveReport(nextReport, diagnostic.errorExpiresAt);

    expect(fake.updates[0]?.values).toMatchObject({
      error_message_redacted: null,
      error_expires_at: null,
    });
    expect(fake.inserts[0]?.values).toMatchObject({
      cloud_agent_session_id: cloudAgentSessionId,
      message_id: nextReport.run.messageId,
      status: 'failed',
      error_message_redacted: diagnostic.errorMessageRedacted,
      error_expires_at: nextReport.run.diagnostic.errorExpiresAt,
    });
  });

  it('does not revive cleaned diagnostic text after 30 days', async () => {
    const fake = makeDb([[{ createdAt: occurredAt, ...storedFailedRun }]]);
    const store = createCloudAgentReportStore(fake.db as never);
    await store.saveReport(failedReport, '2026-06-24T12:00:00.000Z');
    expect(fake.updates).toHaveLength(0);
  });

  it.each([89, 90, 91])('keeps the parent retention boundary unchanged at %s days', async age => {
    const createdAt = new Date(Date.parse(occurredAt) - age * 24 * 60 * 60 * 1000).toISOString();
    const fake = makeDb([[{ createdAt }]]);
    const store = createCloudAgentReportStore(fake.db as never);
    expect(await store.saveReport(failedReport, occurredAt)).toEqual(
      age < 90 ? { outcome: 'applied', kiloSessionId: null, changed: true } : { outcome: 'expired' }
    );
    expect(fake.inserts).toHaveLength(age < 90 ? 1 : 0);
  });

  it('clears expired diagnostic pairs and purges rows older than 90 days in bounded batches', async () => {
    const fake = makeDb();
    const store = createCloudAgentReportStore(fake.db as never);
    await store.removeExpiredData(occurredAt);
    expect(fake.executedQueries).toHaveLength(3);
    const [sessionCleanup, runCleanup, retentionSelect] = fake.executedQueries.map(renderQuery);
    expect(sessionCleanup?.sql).toMatch(/UPDATE "cloud_agent_sessions"/);
    expect(sessionCleanup?.sql).toMatch(/"error_expires_at" IS NOT NULL/i);
    expect(sessionCleanup?.sql).toMatch(
      /SET "error_message_redacted" = NULL, "error_expires_at" = NULL/
    );
    expect(sessionCleanup?.sql).toMatch(
      /ORDER BY "error_expires_at" ASC, "cloud_agent_session_id" ASC/
    );
    expect(sessionCleanup?.sql).toMatch(/LIMIT \$2/);
    expect(sessionCleanup?.sql).toMatch(/FOR UPDATE SKIP LOCKED/);
    expect(sessionCleanup?.params).toEqual([occurredAt, CLOUD_AGENT_RETENTION_BATCH_SIZE]);

    expect(runCleanup?.sql).toMatch(/UPDATE "cloud_agent_session_runs"/);
    expect(runCleanup?.sql).toMatch(/"error_expires_at" IS NOT NULL/i);
    expect(runCleanup?.sql).toMatch(
      /SET "error_message_redacted" = NULL, "error_expires_at" = NULL/
    );
    expect(runCleanup?.sql).toMatch(
      /ORDER BY "error_expires_at" ASC, "cloud_agent_session_id" ASC, "message_id" ASC/
    );
    expect(runCleanup?.sql).toMatch(/LIMIT \$2/);
    expect(runCleanup?.sql).toMatch(/FOR UPDATE SKIP LOCKED/);
    expect(runCleanup?.params).toEqual([occurredAt, CLOUD_AGENT_RETENTION_BATCH_SIZE]);

    expect(retentionSelect?.sql).toMatch(/FROM "cloud_agent_sessions"\s+WHERE "created_at" <=/);
    expect(retentionSelect?.sql).toMatch(/ORDER BY "created_at" ASC, "cloud_agent_session_id" ASC/);
    expect(retentionSelect?.sql).toMatch(/LIMIT \$2/);
    expect(retentionSelect?.params).toEqual([
      retentionCutoff(occurredAt),
      CLOUD_AGENT_RETENTION_BATCH_SIZE,
    ]);
    expect(fake.db.transaction).not.toHaveBeenCalled();
  });

  it('validates the retention batch size before running cleanup', async () => {
    const fake = makeDb();
    const store = createCloudAgentReportStore(fake.db as never);
    for (const batchSize of [0, -1, 1.5, Number.NaN]) {
      await expect(store.removeExpiredData(occurredAt, { batchSize })).rejects.toThrow(RangeError);
    }
    expect(fake.execute).not.toHaveBeenCalled();
  });

  it('drains expired diagnostics and retention rows across bounded key-ordered batches', async () => {
    const rawCreatedAt = '2026-02-17 12:00:00.123456+00';
    const executeResults = [
      {
        rows: [{ cloud_agent_session_id: 's1' }, { cloud_agent_session_id: 's2' }],
      },
      { rows: [] },
      { rows: [{ cloud_agent_session_id: 's1', message_id: 'm1' }] },
      {
        rows: [
          { cloud_agent_session_id: 's1', created_at: rawCreatedAt },
          { cloud_agent_session_id: 's2', created_at: rawCreatedAt },
        ],
      },
      {
        rows: [
          { cloud_agent_session_id: 's1', message_id: 'm1' },
          { cloud_agent_session_id: 's1', message_id: 'm2' },
        ],
      },
      { rows: [] },
      { rows: [{ cloud_agent_session_id: 's1' }] },
      { rows: [] },
    ];
    const fake = makeDb([], [], [], [], executeResults);
    const store = createCloudAgentReportStore(fake.db as never);
    await store.removeExpiredData(occurredAt, { batchSize: 2 });

    expect(fake.executedQueries).toHaveLength(8);
    const queries = fake.executedQueries.map(renderQuery);
    expect(queries[0]?.sql).toMatch(/UPDATE "cloud_agent_sessions"/);
    expect(queries[0]?.sql).toMatch(/LIMIT \$2/);
    expect(queries[1]?.sql).toMatch(/UPDATE "cloud_agent_sessions"/);
    expect(queries[2]?.sql).toMatch(/UPDATE "cloud_agent_session_runs"/);
    expect(queries[2]?.sql).toMatch(/LIMIT \$2/);

    expect(queries[3]?.sql).toMatch(/SELECT "cloud_agent_session_id", "created_at"::text/);
    expect(queries[3]?.sql).not.toMatch(/created_at", "cloud_agent_session_id"\) >/);
    expect(queries[3]?.params).toEqual([retentionCutoff(occurredAt), 2]);

    expect(queries[4]?.sql).toMatch(/DELETE FROM "cloud_agent_session_runs"/);
    expect(queries[4]?.sql).toMatch(/ORDER BY "cloud_agent_session_id" ASC, "message_id" ASC/);
    expect(queries[4]?.sql).toMatch(/LIMIT \$3/);
    expect(queries[4]?.sql).toMatch(/FOR UPDATE SKIP LOCKED/);
    expect(queries[4]?.params).toEqual(['s1', 's2', 2]);
    expect(queries[5]?.sql).toMatch(/DELETE FROM "cloud_agent_session_runs"/);

    expect(queries[6]?.sql).toMatch(/"cloud_agent_sessions"/);
    expect(queries[6]?.sql).toMatch(/DELETE FROM "cloud_agent_sessions"/);
    expect(queries[6]?.sql).toMatch(/ORDER BY "cloud_agent_session_id" ASC/);
    expect(queries[6]?.sql).toMatch(/LIMIT \$3/);
    expect(queries[6]?.sql).toMatch(/FOR UPDATE SKIP LOCKED/);
    expect(queries[6]?.params).toEqual(['s1', 's2', 2]);

    expect(queries[7]?.sql).toMatch(
      /\("created_at", "cloud_agent_session_id"\) > \(\$\d+::timestamptz, \$\d+\)/
    );
    expect(queries[7]?.params).toEqual([retentionCutoff(occurredAt), rawCreatedAt, 's2', 2]);

    for (const mutation of queries.filter(query =>
      /^(WITH batch AS|UPDATE|DELETE)/.test(query.sql.trim())
    )) {
      expect(mutation.sql).toMatch(/LIMIT \$\d+/);
      expect(mutation.params.at(-1)).toBe(2);
    }
    expect(fake.db.transaction).not.toHaveBeenCalled();
  });

  it('bounds each cleanup phase independently and stops before parent deletion when child batches exhaust', async () => {
    const rawCreatedAt = '2026-02-17 12:00:00.123456+00';
    const executeResults = [
      { rows: [{ cloud_agent_session_id: 's1' }, { cloud_agent_session_id: 's2' }] },
      { rows: [{ cloud_agent_session_id: 's3' }, { cloud_agent_session_id: 's4' }] },
      {
        rows: [
          { cloud_agent_session_id: 's1', message_id: 'm1' },
          { cloud_agent_session_id: 's1', message_id: 'm2' },
        ],
      },
      {
        rows: [
          { cloud_agent_session_id: 's1', message_id: 'm3' },
          { cloud_agent_session_id: 's1', message_id: 'm4' },
        ],
      },
      {
        rows: [
          { cloud_agent_session_id: 's1', created_at: rawCreatedAt },
          { cloud_agent_session_id: 's2', created_at: rawCreatedAt },
        ],
      },
      {
        rows: [
          { cloud_agent_session_id: 's1', message_id: 'm1' },
          { cloud_agent_session_id: 's1', message_id: 'm2' },
        ],
      },
      {
        rows: [
          { cloud_agent_session_id: 's1', message_id: 'm3' },
          { cloud_agent_session_id: 's1', message_id: 'm4' },
        ],
      },
    ];
    const fake = makeDb([], [], [], [], executeResults);
    const store = createCloudAgentReportStore(fake.db as never);
    await store.removeExpiredData(occurredAt, { batchSize: 2, maxBatches: 2 });

    const queries = fake.executedQueries.map(renderQuery);
    expect(queries).toHaveLength(7);
    expect(queries[0]?.sql).toMatch(/UPDATE "cloud_agent_sessions"/);
    expect(queries[1]?.sql).toMatch(/UPDATE "cloud_agent_sessions"/);
    expect(queries[2]?.sql).toMatch(/UPDATE "cloud_agent_session_runs"/);
    expect(queries[3]?.sql).toMatch(/UPDATE "cloud_agent_session_runs"/);
    expect(queries[4]?.sql).toMatch(/SELECT "cloud_agent_session_id", "created_at"::text/);
    expect(queries[5]?.sql).toMatch(/DELETE FROM "cloud_agent_session_runs"/);
    expect(queries[6]?.sql).toMatch(/DELETE FROM "cloud_agent_session_runs"/);
    expect(queries.some(query => /DELETE FROM "cloud_agent_sessions"/.test(query.sql))).toBe(false);
  });

  it('bounds retention pages and resumes from the oldest eligible row on the next invocation', async () => {
    const firstCreatedAt = '2026-02-17 12:00:00.123456+00';
    const secondCreatedAt = '2026-02-18 12:00:00.123456+00';
    const thirdCreatedAt = '2026-02-19 12:00:00.123456+00';
    const executeResults = [
      { rows: [] },
      { rows: [] },
      {
        rows: [
          { cloud_agent_session_id: 's1', created_at: firstCreatedAt },
          { cloud_agent_session_id: 's2', created_at: firstCreatedAt },
        ],
      },
      { rows: [] },
      { rows: [{ cloud_agent_session_id: 's1' }, { cloud_agent_session_id: 's2' }] },
      {
        rows: [
          { cloud_agent_session_id: 's3', created_at: secondCreatedAt },
          { cloud_agent_session_id: 's4', created_at: secondCreatedAt },
        ],
      },
      { rows: [] },
      { rows: [{ cloud_agent_session_id: 's3' }, { cloud_agent_session_id: 's4' }] },
      { rows: [] },
      { rows: [] },
      { rows: [{ cloud_agent_session_id: 's5', created_at: thirdCreatedAt }] },
      { rows: [] },
      { rows: [{ cloud_agent_session_id: 's5' }] },
    ];
    const fake = makeDb([], [], [], [], executeResults);
    const store = createCloudAgentReportStore(fake.db as never);
    await store.removeExpiredData(occurredAt, { batchSize: 2, maxBatches: 2 });

    const firstRunQueries = fake.executedQueries.map(renderQuery);
    expect(firstRunQueries).toHaveLength(8);
    expect(
      firstRunQueries.filter(query =>
        /SELECT "cloud_agent_session_id", "created_at"::text/.test(query.sql)
      )
    ).toHaveLength(2);
    expect(firstRunQueries[2]?.sql).not.toMatch(/created_at", "cloud_agent_session_id"\) >/);
    expect(firstRunQueries[5]?.sql).toMatch(
      /\("created_at", "cloud_agent_session_id"\) > \(\$\d+::timestamptz, \$\d+\)/
    );
    expect(firstRunQueries[4]?.sql).toMatch(/AND NOT EXISTS \(/);
    expect(firstRunQueries[7]?.sql).toMatch(/AND NOT EXISTS \(/);

    fake.executedQueries.length = 0;
    await store.removeExpiredData(occurredAt, { batchSize: 2, maxBatches: 2 });

    const secondRunQueries = fake.executedQueries.map(renderQuery);
    expect(secondRunQueries).toHaveLength(5);
    expect(secondRunQueries[0]?.sql).toMatch(/UPDATE "cloud_agent_sessions"/);
    expect(secondRunQueries[1]?.sql).toMatch(/UPDATE "cloud_agent_session_runs"/);
    expect(secondRunQueries[2]?.sql).toMatch(/SELECT "cloud_agent_session_id", "created_at"::text/);
    expect(secondRunQueries[2]?.sql).not.toMatch(/created_at", "cloud_agent_session_id"\) >/);
    expect(secondRunQueries[2]?.params).toEqual([retentionCutoff(occurredAt), 2]);
    expect(secondRunQueries[3]?.sql).toMatch(/DELETE FROM "cloud_agent_session_runs"/);
    expect(secondRunQueries[4]?.sql).toMatch(/DELETE FROM "cloud_agent_sessions"/);
  });

  it('keeps parents with skipped child runs out of the bounded retention delete', async () => {
    const rawCreatedAt = '2026-02-17 12:00:00.123456+00';
    const executeResults = [
      { rows: [] },
      { rows: [] },
      {
        rows: [
          { cloud_agent_session_id: 's1', created_at: rawCreatedAt },
          { cloud_agent_session_id: 's2', created_at: rawCreatedAt },
        ],
      },
      {
        rows: [
          { cloud_agent_session_id: 's1', message_id: 'm1' },
          { cloud_agent_session_id: 's1', message_id: 'm2' },
        ],
      },
      { rows: [{ cloud_agent_session_id: 's1', message_id: 'm3' }] },
      { rows: [{ cloud_agent_session_id: 's2' }] },
    ];
    const fake = makeDb([], [], [], [], executeResults);
    const store = createCloudAgentReportStore(fake.db as never);
    await store.removeExpiredData(occurredAt, { batchSize: 2, maxBatches: 2 });

    const queries = fake.executedQueries.map(renderQuery);
    expect(queries).toHaveLength(6);
    const parentDelete = queries[5];
    expect(parentDelete?.sql).toMatch(/DELETE FROM "cloud_agent_sessions"/);
    expect(parentDelete?.sql).toMatch(
      /AND NOT EXISTS \(\s*SELECT 1\s+FROM "cloud_agent_session_runs"/
    );
    expect(parentDelete?.sql).toMatch(
      /"cloud_agent_session_runs"\."cloud_agent_session_id" = "cloud_agent_sessions"\."cloud_agent_session_id"/
    );
  });

  it('propagates cleanup database errors without continuing', async () => {
    const fake = makeDb();
    fake.execute.mockRejectedValueOnce(new Error('database unavailable'));
    const store = createCloudAgentReportStore(fake.db as never);
    await expect(
      store.removeExpiredData(occurredAt, { batchSize: 2, maxBatches: 2 })
    ).rejects.toThrow('database unavailable');
    expect(fake.execute).toHaveBeenCalledTimes(1);
  });

  it('validates the retention batch budget before running cleanup', async () => {
    const fake = makeDb();
    const store = createCloudAgentReportStore(fake.db as never);
    for (const maxBatches of [0, -1, 1.5, Number.NaN]) {
      await expect(store.removeExpiredData(occurredAt, { maxBatches })).rejects.toThrow(RangeError);
    }
    expect(fake.execute).not.toHaveBeenCalled();
  });

  it('batches same-session reports in one transaction, lock, and deduplicated prefetch', async () => {
    const first = {
      ...failedReport,
      run: { ...failedReport.run, messageId: 'msg_1' },
    };
    const second = {
      ...failedReport,
      run: { ...failedReport.run, messageId: 'msg_2' },
    };
    const fake = makeDb([[{ createdAt: occurredAt }]]);
    const store = createCloudAgentReportStore(fake.db as never);

    const results = await store.saveReports([first, second, first], occurredAt);

    expect(results).toEqual([
      { outcome: 'applied', kiloSessionId: null, changed: true },
      { outcome: 'applied', kiloSessionId: null, changed: true },
      { outcome: 'applied', kiloSessionId: null, changed: false },
    ]);
    expect(fake.db.transaction).toHaveBeenCalledOnce();
    expect(fake.execute).toHaveBeenCalledOnce();
    expect(fake.selects).toHaveLength(1);
    const selection = fake.selects[0];
    if (!selection?.joinCondition) {
      throw new Error('expected prefetched parent and run selection');
    }
    expect(renderQuery(selection.joinCondition).params).toEqual([
      cloudAgentSessionId,
      'msg_1',
      'msg_2',
    ]);
    expect(fake.inserts.filter(call => call.table === cloud_agent_session_runs)).toHaveLength(2);
    expect(fake.tx.transaction).toHaveBeenCalledTimes(3);
  });

  it('rolls back a failed message savepoint without contaminating later merges', async () => {
    const first = {
      ...failedReport,
      run: { ...failedReport.run, messageId: 'msg_1' },
    };
    const second = {
      ...failedReport,
      run: { ...failedReport.run, messageId: 'msg_2' },
    };
    const failure = new Error('savepoint failed');
    const fake = makeDb([[{ createdAt: occurredAt }]]);
    const store = createCloudAgentReportStore(fake.db as never);
    let savepoint = 0;
    const transaction = async (operation: (tx: typeof fake.tx) => Promise<unknown>) => {
      savepoint += 1;
      if (savepoint === 2) {
        await operation(fake.tx);
        throw failure;
      }
      return operation(fake.tx);
    };
    fake.tx.transaction.mockImplementation(transaction as never);

    const results = await store.saveReports([first, second, second], occurredAt);

    expect(results).toEqual([
      { outcome: 'applied', kiloSessionId: null, changed: true },
      { outcome: 'failed', error: failure },
      { outcome: 'applied', kiloSessionId: null, changed: true },
    ]);
    expect(
      fake.inserts.filter(
        call => call.table === cloud_agent_session_runs && call.values?.message_id === 'msg_2'
      )
    ).toHaveLength(2);
    expect(fake.tx.transaction).toHaveBeenCalledTimes(3);
  });

  it('propagates an outer transaction failure before applying any batch state', async () => {
    const first = {
      ...failedReport,
      run: { ...failedReport.run, messageId: 'msg_1' },
    };
    const second = {
      ...failedReport,
      run: { ...failedReport.run, messageId: 'msg_2' },
    };
    const failure = new Error('commit failed');
    const fake = makeDb([[{ createdAt: occurredAt }]]);
    fake.db.transaction.mockRejectedValueOnce(failure);
    const store = createCloudAgentReportStore(fake.db as never);

    await expect(store.saveReports([first, second], occurredAt)).rejects.toBe(failure);
    expect(fake.inserts).toHaveLength(0);
    expect(fake.tx.transaction).not.toHaveBeenCalled();
  });

  it('logs session and message correlation fields for every run conflict', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const fake = makeSeededDb();
      const store = createCloudAgentReportStore(fake.db as never);

      await store.saveReport(
        {
          ...anchoredReport,
          run: {
            messageId: 'msg_terminal',
            status: 'failed',
            queuedAt: occurredAt,
            terminalAt: occurredAt,
            container,
            wrapperRunId: 'wr_first',
            failureCode: 'assistant_error',
            failureResponsibility: 'unknown',
            failureReason: 'provider_unavailable',
          },
        },
        occurredAt
      );
      await store.saveReport(
        {
          ...anchoredReport,
          run: {
            messageId: 'msg_terminal',
            status: 'completed',
            queuedAt: occurredAt,
            terminalAt: occurredAt,
            container: { ...container, sandboxId: 'other-sandbox' },
            wrapperRunId: 'wr_other',
          },
        },
        occurredAt
      );
      await store.saveReport(
        {
          ...anchoredReport,
          run: {
            messageId: 'msg_failure',
            status: 'failed',
            queuedAt: occurredAt,
            terminalAt: occurredAt,
            failureCode: 'assistant_error',
            failureResponsibility: 'unknown',
            failureReason: 'provider_unavailable',
          },
        },
        occurredAt
      );
      await store.saveReport(
        {
          ...anchoredReport,
          run: {
            messageId: 'msg_failure',
            status: 'failed',
            queuedAt: occurredAt,
            terminalAt: occurredAt,
            failureCode: 'unclassified',
            failureResponsibility: 'user',
            failureReason: 'user_interrupt',
          },
        },
        occurredAt
      );

      expect(error.mock.calls).toHaveLength(5);
      for (const call of error.mock.calls) {
        expect(typeof call[0]).toBe('string');
        expect(call[1]).toEqual(
          expect.objectContaining({
            cloudAgentSessionId,
            messageId: expect.any(String),
          })
        );
      }
      expect(error).toHaveBeenCalledWith('Conflicting Cloud Agent container identity ignored', {
        cloudAgentSessionId,
        messageId: 'msg_terminal',
      });
      expect(error).toHaveBeenCalledWith('Conflicting Cloud Agent terminal report ignored', {
        cloudAgentSessionId,
        messageId: 'msg_terminal',
        establishedStatus: 'failed',
        incomingStatus: 'completed',
      });
      expect(error).toHaveBeenCalledWith('Conflicting Cloud Agent failure classification ignored', {
        cloudAgentSessionId,
        messageId: 'msg_failure',
        establishedStatus: 'failed',
      });
      expect(error).toHaveBeenCalledWith('Conflicting Cloud Agent failure responsibility ignored', {
        cloudAgentSessionId,
        messageId: 'msg_failure',
        establishedStatus: 'failed',
      });
      expect(error).toHaveBeenCalledWith('Conflicting Cloud Agent wrapper run identity ignored', {
        cloudAgentSessionId,
        messageId: 'msg_terminal',
      });
    } finally {
      error.mockRestore();
    }
  });
});
