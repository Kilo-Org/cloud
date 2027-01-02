import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { drizzle } from 'drizzle-orm/durable-sqlite';
import { migrate } from 'drizzle-orm/durable-sqlite/migrator';
import { describe, expect, it, onTestFinished } from 'vitest';
import {
  PREPARATION_OUTPUT_TAIL_MAX_BYTES,
  PREPARATION_SNAPSHOT_TIMESTAMP_MAX,
} from '@kilocode/cloud-agent-sdk/limits';
import migrations from '../control-plane/session/drizzle/migrations.js';
import { EVENT_PRUNABLE_COUNT_KEY } from '../control-plane/session/event-pruning.js';
import { createSessionEventQueries } from '../control-plane/session/event-queries.js';
import {
  createPreparationOutputBuffer,
  finalizePreparationAttempt,
  getPreparationSnapshots,
  listPreparationAttempts,
  MAX_PREPARATION_SUMMARY_ROWS,
  materializePreparationEvent,
  readPreparationAttempt,
  readPreparationSteps,
} from './preparation-history.js';
import {
  createMemoryEventQueries,
  readAttempt,
  readStep,
  seedRunningAttempt,
  storedEvent,
} from './preparation-test-helpers.js';

async function createSqliteEventQueries() {
  const sqlite = new DatabaseSync(':memory:');
  onTestFinished(() => sqlite.close());
  const statements: { sql: string; params: SQLInputValue[] }[] = [];
  const kvStore = new Map<string, unknown>();
  let kvPuts: { key: string; value: unknown }[] = [];
  let transactions = 0;
  const storage = {
    sql: {
      exec(query: string, ...params: SQLInputValue[]) {
        statements.push({ sql: query, params });
        const statement = sqlite.prepare(query);
        const columns = statement.columns();
        const rows = statement.all(...params);
        return {
          toArray: () => rows,
          raw: () => ({ toArray: () => rows.map(row => columns.map(column => row[column.name])) }),
          [Symbol.iterator]: () => rows[Symbol.iterator](),
        };
      },
    },
    kv: {
      get: (key: string) => kvStore.get(key),
      put: (key: string, value: unknown) => {
        kvPuts.push({ key, value });
        kvStore.set(key, value);
      },
    },
    transactionSync<T>(action: () => T): T {
      transactions++;
      const kvBefore = new Map(kvStore);
      sqlite.exec('BEGIN');
      try {
        const result = action();
        sqlite.exec('COMMIT');
        return result;
      } catch (error) {
        sqlite.exec('ROLLBACK');
        kvStore.clear();
        for (const [key, value] of kvBefore) kvStore.set(key, value);
        throw error;
      }
    },
  } as unknown as DurableObjectStorage;
  const db = drizzle(storage);
  await migrate(db, migrations);
  const queries = createSessionEventQueries(db, storage);
  const reset = () => {
    statements.length = 0;
    kvPuts = [];
    transactions = 0;
  };
  reset();
  return {
    sqlite,
    queries,
    statements,
    kvStore,
    reset,
    transactionCount: () => transactions,
    kvPutCount: () => kvPuts.length,
  };
}

function snapshotCursorAllocations(statements: { sql: string }[]): number {
  return statements.filter(statement => /\bevent_mutation_cursor\b/i.test(statement.sql)).length;
}

describe('workspace reset notice', () => {
  it('keeps the reset step and its copy after the attempt completes', () => {
    const eventQueries = createMemoryEventQueries();
    const { attemptId } = seedRunningAttempt(eventQueries, { startedAt: 1000 });
    const detail =
      'Your workspace files were reset because the workspace was not used for 14 days. This session started on a fresh VM.';
    const stepId = 'phase:workspace_reset';
    materializePreparationEvent(eventQueries, storedEvent(2000), {
      version: 2,
      attemptId,
      triggerMessageId: 'msg-1',
      revision: 3,
      timestamp: 2000,
      step: 'workspace_reset',
      message: detail,
      action: 'step_started',
      stepId,
      kind: 'phase',
      label: 'workspace reset',
    });
    materializePreparationEvent(eventQueries, storedEvent(2100), {
      version: 2,
      attemptId,
      triggerMessageId: 'msg-1',
      revision: 4,
      timestamp: 2100,
      step: 'workspace_reset',
      message: detail,
      action: 'step_progress',
      stepId,
      detail,
    });
    materializePreparationEvent(eventQueries, storedEvent(3000), {
      version: 2,
      attemptId,
      triggerMessageId: 'msg-1',
      revision: 5,
      timestamp: 3000,
      step: 'workspace_setup',
      message: 'Preparing environment',
      action: 'attempt_completed',
    });

    const steps = readPreparationSteps(eventQueries, attemptId);
    expect(steps.find(step => step.key === 'workspace_reset')).toMatchObject({
      status: 'completed',
      latestDetail: detail,
    });
    expect(readAttempt(eventQueries, attemptId).status).toBe('completed');
  });
});

describe('materializePreparationEvent', () => {
  it('rejects a preparing event whose attemptId exceeds the id length bound', () => {
    const eventQueries = createMemoryEventQueries();
    // An oversized attemptId would become part of an entity_id key and, via
    // findByEntityPrefix, a query bound. Reject it before storage so it can
    // never poison the session (previously it crashed the prefix scan on
    // every reconnect).
    const oversizedAttemptId = 'a'.repeat(1024);

    const applied = materializePreparationEvent(eventQueries, storedEvent(1000), {
      version: 2,
      attemptId: oversizedAttemptId,
      triggerMessageId: 'msg-1',
      revision: 1,
      timestamp: 1000,
      step: 'workspace_setup',
      message: 'Preparing environment',
      action: 'attempt_started',
    });

    expect(applied).toBe(false);
    expect(getPreparationSnapshots(eventQueries)).toEqual([]);
  });

  it('accepts the maximum snapshot capture timestamp and rejects larger values', () => {
    const maxQueries = createMemoryEventQueries();
    const { attemptId, lastEventAt } = seedRunningAttempt(maxQueries);
    const timestamp = lastEventAt + 1000;
    expect(
      materializePreparationEvent(maxQueries, storedEvent(timestamp), {
        version: 2,
        attemptId,
        triggerMessageId: 'msg-1',
        revision: 3,
        timestamp,
        step: 'kilo_server',
        message: 'Starting Kilo',
        action: 'step_progress',
        stepId: 'phase:kilo_server',
        detail: 'Captured snapshot',
        snapshotCapturedAt: 8_640_000_000_000_000,
      })
    ).toBe(true);
    expect(readStep(maxQueries, attemptId, 'phase:kilo_server').snapshotCapturedAt).toBe(
      8_640_000_000_000_000
    );

    const oversizedQueries = createMemoryEventQueries();
    const oversized = seedRunningAttempt(oversizedQueries);
    expect(
      materializePreparationEvent(oversizedQueries, storedEvent(oversized.lastEventAt + 1000), {
        version: 2,
        attemptId: oversized.attemptId,
        triggerMessageId: 'msg-1',
        revision: 3,
        timestamp: oversized.lastEventAt + 1000,
        step: 'kilo_server',
        message: 'Starting Kilo',
        action: 'step_progress',
        stepId: 'phase:kilo_server',
        detail: 'Captured snapshot',
        snapshotCapturedAt: 8_640_000_000_000_001,
      })
    ).toBe(false);
    expect(readStep(oversizedQueries, oversized.attemptId, 'phase:kilo_server')).not.toHaveProperty(
      'snapshotCapturedAt'
    );
  });

  it('rejects a preparing event whose attemptId contains non-ASCII characters', () => {
    const eventQueries = createMemoryEventQueries();
    // A non-ASCII id would put non-ASCII bytes in the entity_id key, breaking
    // the assumption that findByEntityPrefix's range bound (a JS-side UTF-16
    // increment) agrees with SQLite's UTF-8 byte-order comparison.
    const applied = materializePreparationEvent(eventQueries, storedEvent(1000), {
      version: 2,
      attemptId: 'attempt-\u{1f600}',
      triggerMessageId: 'msg-1',
      revision: 1,
      timestamp: 1000,
      step: 'workspace_setup',
      message: 'Preparing environment',
      action: 'attempt_started',
    });

    expect(applied).toBe(false);
    expect(getPreparationSnapshots(eventQueries)).toEqual([]);
  });

  it('preserves startedAt when attempt_started re-announces a running attempt', () => {
    const eventQueries = createMemoryEventQueries();
    const { attemptId } = seedRunningAttempt(eventQueries, { startedAt: 1000 });

    const applied = materializePreparationEvent(eventQueries, storedEvent(60_000), {
      version: 2,
      attemptId,
      triggerMessageId: 'msg-1',
      revision: 50_000,
      timestamp: 60_000,
      step: 'workspace_setup',
      message: 'Preparing environment',
      action: 'attempt_started',
    });

    expect(applied).toBe(true);
    const attempt = readAttempt(eventQueries, attemptId);
    expect(attempt.startedAt).toBe(1000);
    expect(attempt.revision).toBe(50_000);
  });

  it("settles the previous emitter's running steps when the wrapper takes over", () => {
    const eventQueries = createMemoryEventQueries();
    const { attemptId, lastEventAt } = seedRunningAttempt(eventQueries, { startedAt: 1000 });

    materializePreparationEvent(eventQueries, storedEvent(lastEventAt + 1000), {
      version: 2,
      attemptId,
      triggerMessageId: 'msg-1',
      revision: 50_000,
      timestamp: lastEventAt + 1000,
      step: 'workspace_setup',
      message: 'Preparing environment',
      action: 'attempt_started',
    });

    const step = readStep(eventQueries, attemptId, 'phase:kilo_server');
    expect(step.status).toBe('completed');
    expect(step.completedAt).toBe(lastEventAt + 1000);
  });

  it('settles dangling running steps when the attempt fails', () => {
    const eventQueries = createMemoryEventQueries();
    const { attemptId, lastEventAt } = seedRunningAttempt(eventQueries, { startedAt: 1000 });

    materializePreparationEvent(eventQueries, storedEvent(lastEventAt + 1000), {
      version: 2,
      attemptId,
      triggerMessageId: 'msg-1',
      revision: 50_000,
      timestamp: lastEventAt + 1000,
      step: 'failed',
      message: 'Setup command failed',
      action: 'attempt_failed',
      safeError: 'Setup command failed',
    });

    const step = readStep(eventQueries, attemptId, 'phase:kilo_server');
    expect(step.status).toBe('failed');
    expect(step.safeError).toBe('Setup command failed');
  });

  it('keeps persisted step output when a terminal attempt settles a running step', () => {
    const eventQueries = createMemoryEventQueries();
    const { attemptId, lastEventAt } = seedRunningAttempt(eventQueries, { startedAt: 1000 });
    materializePreparationEvent(eventQueries, storedEvent(7000), {
      version: 2,
      attemptId,
      triggerMessageId: 'msg-1',
      revision: 3,
      timestamp: 7000,
      step: 'kilo_server',
      message: 'Starting Kilo output',
      action: 'step_output',
      stepId: 'phase:kilo_server',
      output: 'listening',
    });
    materializePreparationEvent(eventQueries, storedEvent(lastEventAt + 1000), {
      version: 2,
      attemptId,
      triggerMessageId: 'msg-1',
      revision: 4,
      timestamp: lastEventAt + 1000,
      step: 'ready',
      message: 'Preparation complete',
      action: 'attempt_completed',
    });

    const rawStep = eventQueries.findByEntityId(
      `preparation/attempt/${attemptId}/step/phase:kilo_server`
    );
    expect(JSON.parse(rawStep?.payload ?? '{}')).toMatchObject({
      action: 'step_snapshot',
      stepSnapshot: {
        status: 'completed',
        outputTail: 'listening',
        outputTruncated: false,
      },
    });
  });

  it('keeps persisted step output when a step fails', () => {
    const eventQueries = createMemoryEventQueries();
    const { attemptId } = seedRunningAttempt(eventQueries, { startedAt: 1000 });
    materializePreparationEvent(eventQueries, storedEvent(7000), {
      version: 2,
      attemptId,
      triggerMessageId: 'msg-1',
      revision: 3,
      timestamp: 7000,
      step: 'kilo_server',
      message: 'Starting Kilo output',
      action: 'step_output',
      stepId: 'phase:kilo_server',
      output: 'listening',
    });
    materializePreparationEvent(eventQueries, storedEvent(8000), {
      version: 2,
      attemptId,
      triggerMessageId: 'msg-1',
      revision: 4,
      timestamp: 8000,
      step: 'kilo_server',
      message: 'Starting Kilo failed',
      action: 'step_failed',
      stepId: 'phase:kilo_server',
      safeError: 'boom',
    });

    const rawStep = eventQueries.findByEntityId(
      `preparation/attempt/${attemptId}/step/phase:kilo_server`
    );
    expect(JSON.parse(rawStep?.payload ?? '{}')).toMatchObject({
      action: 'step_snapshot',
      stepSnapshot: {
        status: 'failed',
        safeError: 'boom',
        outputTail: 'listening',
        outputTruncated: false,
      },
    });
  });

  it.each([
    { outcome: { status: 'completed' as const }, expected: { status: 'completed' } },
    {
      outcome: { status: 'failed' as const, safeError: 'boom' },
      expected: { status: 'failed', safeError: 'boom' },
    },
  ])('does not restart a $expected.status attempt', ({ outcome, expected }) => {
    const eventQueries = createMemoryEventQueries();
    const { attemptId, lastEventAt } = seedRunningAttempt(eventQueries, { startedAt: 1000 });
    finalizePreparationAttempt(eventQueries, attemptId, { ...outcome, timestamp: lastEventAt });
    const terminalAttempt = readAttempt(eventQueries, attemptId);

    const applied = materializePreparationEvent(eventQueries, storedEvent(90_000), {
      version: 2,
      attemptId,
      triggerMessageId: 'msg-1',
      revision: terminalAttempt.revision + 1,
      timestamp: 90_000,
      step: 'workspace_setup',
      message: 'Preparing environment',
      action: 'attempt_started',
    });

    const attempt = readAttempt(eventQueries, attemptId);
    expect(applied).toBe(false);
    expect(attempt).toEqual({ ...terminalAttempt, ...expected });
  });

  it('retains late step history without reopening a terminal attempt', () => {
    const eventQueries = createMemoryEventQueries();
    const { attemptId, lastEventAt } = seedRunningAttempt(eventQueries);
    finalizePreparationAttempt(eventQueries, attemptId, {
      status: 'completed',
      timestamp: lastEventAt,
    });
    const terminalAttempt = readAttempt(eventQueries, attemptId);

    const applied = materializePreparationEvent(eventQueries, storedEvent(90_000), {
      version: 2,
      attemptId,
      triggerMessageId: 'msg-1',
      revision: terminalAttempt.revision + 1,
      timestamp: 90_000,
      step: 'setup_commands',
      message: 'Installing dependencies',
      action: 'step_started',
      stepId: 'command:install',
      kind: 'setup_command',
      label: 'Install dependencies',
    });

    expect(applied).toBe(true);
    expect(readAttempt(eventQueries, attemptId)).toMatchObject({
      status: 'completed',
      revision: terminalAttempt.revision + 1,
    });
    expect(readStep(eventQueries, attemptId, 'command:install')).toMatchObject({
      status: 'running',
      label: 'Install dependencies',
    });
  });
});

describe('preparation snapshot persistence', () => {
  it('persists paired step and attempt snapshots in one transaction with ordered cursors', async () => {
    const { queries, statements, reset, transactionCount } = await createSqliteEventQueries();
    const { attemptId, lastEventAt } = seedRunningAttempt(queries, { attemptId: 'attempt-1' });
    const beforeCursor = queries.getUpdateCursor();
    reset();

    const timestamp = lastEventAt + 1000;
    expect(
      materializePreparationEvent(queries, storedEvent(timestamp), {
        version: 2,
        attemptId,
        triggerMessageId: 'msg-1',
        revision: 3,
        timestamp,
        step: 'kilo_server',
        message: 'Starting Kilo',
        action: 'step_progress',
        stepId: 'phase:kilo_server',
        detail: 'still running',
      })
    ).toBe(true);

    expect(transactionCount()).toBe(1);
    expect(snapshotCursorAllocations(statements)).toBe(1);
    const stepRow = queries.findByEntityId(
      `preparation/attempt/${attemptId}/step/phase:kilo_server`
    );
    const attemptRow = queries.findByEntityId(`preparation/attempt/${attemptId}`);
    expect(stepRow?.mutation_cursor).toBe(beforeCursor + 1);
    expect(attemptRow?.mutation_cursor).toBe(beforeCursor + 2);
    expect(readStep(queries, attemptId, 'phase:kilo_server').latestDetail).toBe('still running');
    expect(readAttempt(queries, attemptId).revision).toBe(3);
  });

  it('tracks insertion bookkeeping for a new snapshot row but not an updated sibling', async () => {
    const { queries, reset, kvStore, kvPutCount, transactionCount } =
      await createSqliteEventQueries();
    const { attemptId, lastEventAt } = seedRunningAttempt(queries, { attemptId: 'attempt-1' });
    expect(queries.countPrunable()).toBe(0);
    const previousLatestEventId = queries.getLatestEventId();
    reset();

    const timestamp = lastEventAt + 1000;
    expect(
      materializePreparationEvent(queries, storedEvent(timestamp), {
        version: 2,
        attemptId,
        triggerMessageId: 'msg-1',
        revision: 3,
        timestamp,
        step: 'setup_commands',
        message: 'Installing dependencies',
        action: 'step_started',
        stepId: 'command:install',
        kind: 'setup_command',
        label: 'Install dependencies',
      })
    ).toBe(true);

    expect(transactionCount()).toBe(1);
    expect(kvPutCount()).toBe(1);
    const latestEventId = queries.getLatestEventId();
    expect(latestEventId).toBeGreaterThan(previousLatestEventId ?? 0);
    expect(kvStore.get(EVENT_PRUNABLE_COUNT_KEY)).toEqual({
      count: 0,
      latestEventId,
    });

    reset();
    expect(
      materializePreparationEvent(queries, storedEvent(timestamp + 1), {
        version: 2,
        attemptId,
        triggerMessageId: 'msg-1',
        revision: 4,
        timestamp: timestamp + 1,
        step: 'setup_commands',
        message: 'Installing dependencies',
        action: 'step_progress',
        stepId: 'command:install',
        detail: 'resolving packages',
      })
    ).toBe(true);
    expect(transactionCount()).toBe(1);
    expect(kvPutCount()).toBe(0);
    expect(kvStore.get(EVENT_PRUNABLE_COUNT_KEY)).toEqual({
      count: 0,
      latestEventId,
    });
  });

  it('rolls back both snapshots, cursor allocation and insertion tracking when the second write fails', async () => {
    const { sqlite, queries, reset, kvStore } = await createSqliteEventQueries();
    const { attemptId, lastEventAt } = seedRunningAttempt(queries, { attemptId: 'attempt-1' });
    expect(queries.countPrunable()).toBe(0);
    const beforeAttempt = readAttempt(queries, attemptId);
    const beforeStep = readStep(queries, attemptId, 'phase:kilo_server');
    const beforeCursor = queries.getUpdateCursor();
    const beforeLatestEventId = queries.getLatestEventId();
    const beforeCountState = kvStore.get(EVENT_PRUNABLE_COUNT_KEY);
    reset();

    sqlite.exec(`
      CREATE TRIGGER reject_attempt_insert BEFORE INSERT ON events
      WHEN NEW.entity_id = 'preparation/attempt/${attemptId}'
      BEGIN SELECT RAISE(ABORT, 'attempt write failed'); END;
      CREATE TRIGGER reject_attempt_update BEFORE UPDATE ON events
      WHEN NEW.entity_id = 'preparation/attempt/${attemptId}'
      BEGIN SELECT RAISE(ABORT, 'attempt write failed'); END;
    `);
    const timestamp = lastEventAt + 1000;
    expect(() =>
      materializePreparationEvent(queries, storedEvent(timestamp), {
        version: 2,
        attemptId,
        triggerMessageId: 'msg-1',
        revision: 3,
        timestamp,
        step: 'setup_commands',
        message: 'Installing dependencies',
        action: 'step_started',
        stepId: 'command:install',
        kind: 'setup_command',
        label: 'Install dependencies',
      })
    ).toThrow('attempt write failed');

    expect(
      queries.findByEntityId(`preparation/attempt/${attemptId}/step/command:install`)
    ).toBeNull();
    expect(readStep(queries, attemptId, 'phase:kilo_server')).toEqual(beforeStep);
    expect(readAttempt(queries, attemptId)).toEqual(beforeAttempt);
    expect(queries.getUpdateCursor()).toBe(beforeCursor);
    expect(queries.getLatestEventId()).toBe(beforeLatestEventId);
    expect(kvStore.get(EVENT_PRUNABLE_COUNT_KEY)).toEqual(beforeCountState);
  });

  it('flushes buffered output with one transaction and consecutive output-then-attempt cursors', async () => {
    const { queries, statements, reset, transactionCount } = await createSqliteEventQueries();
    const { attemptId } = seedRunningAttempt(queries, { attemptId: 'attempt-1' });
    const beforeCursor = queries.getUpdateCursor();
    const stepRowBefore = queries.findByEntityId(
      `preparation/attempt/${attemptId}/step/phase:kilo_server`
    );
    reset();
    const buffer = createPreparationOutputBuffer({
      eventQueries: queries,
      sessionId: 'sess-1',
      broadcast: () => {},
      flushDelayMs: 0,
    });
    buffer.recordOutput({
      attemptId,
      triggerMessageId: 'msg-1',
      step: 'kilo_server',
      message: 'Starting Kilo output',
      stepId: 'phase:kilo_server',
      output: 'first',
      timestamp: 6000,
    });
    buffer.recordOutput({
      attemptId,
      triggerMessageId: 'msg-1',
      step: 'kilo_server',
      message: 'Starting Kilo output',
      stepId: 'phase:kilo_server',
      output: ' second',
      timestamp: 6001,
    });
    expect(transactionCount()).toBe(0);

    buffer.flush();

    expect(transactionCount()).toBe(1);
    expect(snapshotCursorAllocations(statements)).toBe(1);
    const outputRow = queries.findByEntityId(
      `preparation/output/${attemptId}/step/phase:kilo_server`
    );
    const attemptRow = queries.findByEntityId(`preparation/attempt/${attemptId}`);
    expect(outputRow?.mutation_cursor).toBe(beforeCursor + 1);
    expect(attemptRow?.mutation_cursor).toBe(beforeCursor + 2);
    expect(
      queries.findByEntityId(`preparation/attempt/${attemptId}/step/phase:kilo_server`)
    ).toEqual(stepRowBefore);
    expect(readStep(queries, attemptId, 'phase:kilo_server')).toMatchObject({
      outputTail: 'first second',
      revision: 4,
    });
    expect(readAttempt(queries, attemptId).revision).toBe(4);
    buffer.cancel();
  });
});

describe('finalizePreparationAttempt', () => {
  it('completes a running attempt and its running steps and returns the events', () => {
    const eventQueries = createMemoryEventQueries();
    const { attemptId } = seedRunningAttempt(eventQueries);

    const events = finalizePreparationAttempt(eventQueries, attemptId, {
      status: 'completed',
      timestamp: 9000,
    });

    const attempt = readAttempt(eventQueries, attemptId);
    expect(attempt.status).toBe('completed');
    expect(attempt.completedAt).toBe(9000);
    const step = readStep(eventQueries, attemptId, 'phase:kilo_server');
    expect(step.status).toBe('completed');
    expect(step.completedAt).toBe(9000);
    expect(events.map(event => (JSON.parse(event.payload) as { action: string }).action)).toEqual([
      'step_completed',
      'attempt_completed',
    ]);
  });

  it('fails a running attempt with the given safe error', () => {
    const eventQueries = createMemoryEventQueries();
    const { attemptId } = seedRunningAttempt(eventQueries);

    const events = finalizePreparationAttempt(eventQueries, attemptId, {
      status: 'failed',
      safeError: 'Environment preparation failed',
      timestamp: 9000,
    });

    const attempt = readAttempt(eventQueries, attemptId);
    expect(attempt.status).toBe('failed');
    expect(attempt.safeError).toBe('Environment preparation failed');
    expect(readStep(eventQueries, attemptId, 'phase:kilo_server').status).toBe('failed');
    expect(events).toHaveLength(2);
  });

  it('is a no-op for terminal and unknown attempts', () => {
    const eventQueries = createMemoryEventQueries();
    const { attemptId } = seedRunningAttempt(eventQueries);
    finalizePreparationAttempt(eventQueries, attemptId, { status: 'completed', timestamp: 9000 });
    const before = readAttempt(eventQueries, attemptId);

    expect(
      finalizePreparationAttempt(eventQueries, attemptId, { status: 'completed', timestamp: 9999 })
    ).toEqual([]);
    expect(
      finalizePreparationAttempt(eventQueries, 'missing', { status: 'completed', timestamp: 9999 })
    ).toEqual([]);
    expect(readAttempt(eventQueries, attemptId)).toEqual(before);
  });
});

describe('readPreparationAttempt', () => {
  it('returns the materialized attempt snapshot or null', () => {
    const eventQueries = createMemoryEventQueries();
    expect(readPreparationAttempt(eventQueries, 'attempt-1')).toBeNull();
    const { attemptId } = seedRunningAttempt(eventQueries);
    expect(readPreparationAttempt(eventQueries, attemptId)?.status).toBe('running');
  });
});

describe('preparation output buffering', () => {
  it('truncates UTF-8 tails at a character boundary without splitting multi-byte sequences', () => {
    const eventQueries = createMemoryEventQueries();
    const { attemptId } = seedRunningAttempt(eventQueries);
    const output = `a${'é'.repeat(40_000)}😀`;
    materializePreparationEvent(eventQueries, storedEvent(6000), {
      version: 2,
      attemptId,
      triggerMessageId: 'msg-1',
      revision: 3,
      timestamp: 6000,
      step: 'kilo_server',
      message: 'Starting Kilo',
      action: 'step_output',
      stepId: 'phase:kilo_server',
      output,
    });

    const step = readStep(eventQueries, attemptId, 'phase:kilo_server');
    const bytes = Buffer.from(output);
    let start = bytes.length - 65_536;
    while ((bytes[start] & 0b1100_0000) === 0b1000_0000) start++;
    expect(step.outputTruncated).toBe(true);
    expect(step.outputTail).toBe(bytes.subarray(start).toString('utf8'));
    expect(step.outputTail).not.toContain('\ufffd');
    expect(Buffer.byteLength(step.outputTail ?? '')).toBeLessThanOrEqual(65_536);
    expect(PREPARATION_OUTPUT_TAIL_MAX_BYTES).toBe(65_536);
    expect(PREPARATION_SNAPSHOT_TIMESTAMP_MAX).toBe(8_640_000_000_000_000);

    const surrogateQueries = createMemoryEventQueries();
    const { attemptId: surrogateAttemptId } = seedRunningAttempt(surrogateQueries);
    const surrogateOutput = `a${'😀'.repeat(40_000)}b`;
    materializePreparationEvent(surrogateQueries, storedEvent(6000), {
      version: 2,
      attemptId: surrogateAttemptId,
      triggerMessageId: 'msg-1',
      revision: 3,
      timestamp: 6000,
      step: 'kilo_server',
      message: 'Starting Kilo',
      action: 'step_output',
      stepId: 'phase:kilo_server',
      output: surrogateOutput,
    });
    const surrogateStep = readStep(surrogateQueries, surrogateAttemptId, 'phase:kilo_server');
    const surrogateBytes = Buffer.from(surrogateOutput);
    let surrogateStart = surrogateBytes.length - 65_536;
    while ((surrogateBytes[surrogateStart] & 0b1100_0000) === 0b1000_0000) surrogateStart++;
    expect(surrogateStep.outputTail).toBe(surrogateBytes.subarray(surrogateStart).toString('utf8'));
    expect(surrogateStep.outputTail).not.toContain('\ufffd');
  });

  it('coalesces chunk persistence while broadcasting every chunk with monotonic revisions', () => {
    const base = createMemoryEventQueries();
    const { attemptId } = seedRunningAttempt(base);
    let upsertCalls = 0;
    let upsertManyCalls = 0;
    const batchSizes: number[] = [];
    const eventQueries = {
      ...base,
      upsert: (params: Parameters<typeof base.upsert>[0]) => {
        upsertCalls++;
        return base.upsert(params);
      },
      upsertMany: (paramsList: Parameters<typeof base.upsertMany>[0]) => {
        upsertManyCalls++;
        batchSizes.push(paramsList.length);
        return base.upsertMany(paramsList);
      },
    } as typeof base;
    const broadcasts: unknown[] = [];
    const buffer = createPreparationOutputBuffer({
      eventQueries,
      sessionId: 'sess-1',
      broadcast: event => broadcasts.push(JSON.parse(event.payload)),
      flushDelayMs: 0,
    });
    const chunks = ['first ', 'second ', 'third'];
    chunks.forEach((chunk, index) =>
      buffer.recordOutput({
        attemptId,
        triggerMessageId: 'msg-1',
        step: 'kilo_server',
        message: 'Starting Kilo output',
        stepId: 'phase:kilo_server',
        output: chunk,
        timestamp: 6000 + index,
      })
    );

    expect(broadcasts).toHaveLength(3);
    expect(
      broadcasts.map(event => {
        const data = event as { revision: number; output: string; action: string };
        return [data.action, data.revision, data.output];
      })
    ).toEqual([
      ['step_output', 3, 'first '],
      ['step_output', 4, 'second '],
      ['step_output', 5, 'third'],
    ]);
    // Coalesced: nothing persisted until flush.
    expect(upsertCalls).toBe(0);
    expect(upsertManyCalls).toBe(0);
    expect(readStep(eventQueries, attemptId, 'phase:kilo_server').outputTail).toBeUndefined();

    buffer.flush();

    expect(upsertCalls).toBe(0);
    expect(upsertManyCalls).toBe(1);
    expect(batchSizes).toEqual([2]);
    const step = readStep(eventQueries, attemptId, 'phase:kilo_server');
    expect(step.outputTail).toBe(chunks.join(''));
    expect(step.outputTruncated).toBe(false);
    expect(step.revision).toBe(5);
    expect(readAttempt(eventQueries, attemptId).revision).toBe(5);
  });

  it('batches paired step and attempt snapshot writes through upsertMany', () => {
    const base = createMemoryEventQueries();
    const { attemptId } = seedRunningAttempt(base);
    const upsertCalls: unknown[] = [];
    const batchSizes: number[] = [];
    const eventQueries = {
      ...base,
      upsert: (params: Parameters<typeof base.upsert>[0]) => {
        upsertCalls.push(params);
        return base.upsert(params);
      },
      upsertMany: (paramsList: Parameters<typeof base.upsertMany>[0]) => {
        batchSizes.push(paramsList.length);
        return base.upsertMany(paramsList);
      },
    } as typeof base;

    materializePreparationEvent(eventQueries, storedEvent(7000), {
      version: 2,
      attemptId,
      triggerMessageId: 'msg-1',
      revision: 3,
      timestamp: 7000,
      step: 'workspace_setup',
      message: 'Preparing environment',
      action: 'step_progress',
      stepId: 'phase:kilo_server',
      detail: 'Working',
    });

    expect(upsertCalls).toEqual([]);
    expect(batchSizes).toEqual([2]);
  });

  it('stores output tails separately and leaves step metadata rows untouched on flush', () => {
    const base = createMemoryEventQueries();
    const { attemptId } = seedRunningAttempt(base);
    const stepEntityId = `preparation/attempt/${attemptId}/step/phase:kilo_server`;
    const attemptEntityId = `preparation/attempt/${attemptId}`;
    const stepBefore = base.findByEntityId(stepEntityId);
    const upsertCalls: unknown[] = [];
    const batchSizes: number[] = [];
    const eventQueries = {
      ...base,
      upsert: (params: Parameters<typeof base.upsert>[0]) => {
        upsertCalls.push(params);
        return base.upsert(params);
      },
      upsertMany: (paramsList: Parameters<typeof base.upsertMany>[0]) => {
        batchSizes.push(paramsList.length);
        return base.upsertMany(paramsList);
      },
    } as typeof base;
    const buffer = createPreparationOutputBuffer({
      eventQueries,
      sessionId: 'sess-1',
      broadcast: () => {},
      flushDelayMs: 0,
    });
    buffer.recordOutput({
      attemptId,
      triggerMessageId: 'msg-1',
      step: 'kilo_server',
      message: 'Starting Kilo output',
      stepId: 'phase:kilo_server',
      output: 'hello',
      timestamp: 7000,
    });

    buffer.flush();

    expect(upsertCalls).toEqual([]);
    expect(batchSizes).toEqual([2]);
    expect(base.findByEntityId(stepEntityId)).toEqual(stepBefore);
    const stepPayload = JSON.parse(base.findByEntityId(stepEntityId)?.payload ?? '{}') as {
      stepSnapshot: Record<string, unknown>;
    };
    expect(stepPayload.stepSnapshot).not.toHaveProperty('outputTail');
    expect(stepPayload.stepSnapshot).not.toHaveProperty('outputTruncated');
    const outputPayload = JSON.parse(
      base.findByEntityId(`preparation/output/${attemptId}/step/phase:kilo_server`)?.payload ?? '{}'
    ) as {
      action?: string;
      outputSnapshot?: Record<string, unknown>;
    };
    expect(outputPayload).toMatchObject({
      action: 'step_output_snapshot',
      outputSnapshot: {
        outputTail: 'hello',
        outputTruncated: false,
        revision: 3,
        timestamp: 7000,
      },
    });
    expect(readStep(base, attemptId, 'phase:kilo_server')).toMatchObject({
      outputTail: 'hello',
      outputTruncated: false,
      revision: 3,
    });
    const attemptPayload = JSON.parse(base.findByEntityId(attemptEntityId)?.payload ?? '{}') as {
      attempt?: { revision: number };
    };
    expect(attemptPayload.attempt?.revision).toBe(3);
  });

  it('clears stale step output when a step id is restarted', () => {
    const eventQueries = createMemoryEventQueries();
    const { attemptId } = seedRunningAttempt(eventQueries, { startedAt: 1000 });
    const stepId = 'phase:kilo_server';
    materializePreparationEvent(eventQueries, storedEvent(7000), {
      version: 2,
      attemptId,
      triggerMessageId: 'msg-1',
      revision: 3,
      timestamp: 7000,
      step: 'kilo_server',
      message: 'Starting Kilo output',
      action: 'step_output',
      stepId,
      output: 'x'.repeat(PREPARATION_OUTPUT_TAIL_MAX_BYTES + 10),
    });
    expect(readPreparationSteps(eventQueries, attemptId)[0]).toMatchObject({
      outputTruncated: true,
      revision: 3,
    });

    materializePreparationEvent(eventQueries, storedEvent(8000), {
      version: 2,
      attemptId,
      triggerMessageId: 'msg-1',
      revision: 4,
      timestamp: 8000,
      step: 'kilo_server',
      message: 'Restarting Kilo',
      action: 'step_started',
      stepId,
      kind: 'phase',
      label: 'kilo server',
    });
    const restarted = readPreparationSteps(eventQueries, attemptId)[0];
    expect(restarted).toMatchObject({ status: 'running', startedRevision: 4, revision: 4 });
    expect(restarted.outputTail).toBeUndefined();
    expect(restarted.outputTruncated).toBeUndefined();
    const merged = getPreparationSnapshots(eventQueries).find(row =>
      row.payload.includes('"step_snapshot"')
    );
    expect(merged?.payload).not.toContain('"outputTail"');

    materializePreparationEvent(eventQueries, storedEvent(9000), {
      version: 2,
      attemptId,
      triggerMessageId: 'msg-1',
      revision: 5,
      timestamp: 9000,
      step: 'kilo_server',
      message: 'Starting Kilo output',
      action: 'step_output',
      stepId,
      output: 'fresh',
    });
    expect(readPreparationSteps(eventQueries, attemptId)[0]).toMatchObject({
      outputTail: 'fresh',
      outputTruncated: false,
      revision: 5,
    });

    const buffer = createPreparationOutputBuffer({
      eventQueries,
      sessionId: 'sess-1',
      broadcast: () => {},
      flushDelayMs: 0,
    });
    buffer.recordOutput({
      attemptId,
      triggerMessageId: 'msg-1',
      step: 'kilo_server',
      message: 'Restarting again',
      stepId,
      output: 'y'.repeat(PREPARATION_OUTPUT_TAIL_MAX_BYTES + 10),
    });
    materializePreparationEvent(eventQueries, storedEvent(10000), {
      version: 2,
      attemptId,
      triggerMessageId: 'msg-1',
      revision: 7,
      timestamp: 10000,
      step: 'kilo_server',
      message: 'Restarting Kilo again',
      action: 'step_started',
      stepId,
      kind: 'phase',
      label: 'kilo server',
    });
    buffer.recordOutput({
      attemptId,
      triggerMessageId: 'msg-1',
      step: 'kilo_server',
      message: 'Starting Kilo output',
      stepId,
      output: 'clean',
    });
    buffer.flush();
    expect(readPreparationSteps(eventQueries, attemptId)[0]).toMatchObject({
      outputTail: 'clean',
      outputTruncated: false,
    });
  });

  it('preserves legacy inline step output on a step with no separate output row', () => {
    const eventQueries = createMemoryEventQueries();
    const { attemptId } = seedRunningAttempt(eventQueries, { startedAt: 1000 });
    const stepId = 'phase:kilo_server';
    const entityId = `preparation/attempt/${attemptId}/step/${stepId}`;
    const row = eventQueries.findByEntityId(entityId);
    if (row === null) throw new Error('Expected step snapshot row');
    const legacy = JSON.parse(row.payload) as { stepSnapshot: Record<string, unknown> };
    legacy.stepSnapshot.outputTail = 'legacy ';
    legacy.stepSnapshot.outputTruncated = true;
    eventQueries.upsert({
      executionId: row.execution_id,
      sessionId: row.session_id,
      streamEventType: row.stream_event_type,
      payload: JSON.stringify(legacy),
      timestamp: row.timestamp,
      entityId,
    });

    materializePreparationEvent(eventQueries, storedEvent(7000), {
      version: 2,
      attemptId,
      triggerMessageId: 'msg-1',
      revision: 3,
      timestamp: 7000,
      step: 'kilo_server',
      message: 'Starting Kilo output',
      action: 'step_output',
      stepId,
      output: 'next',
    });
    expect(readPreparationSteps(eventQueries, attemptId)[0]).toMatchObject({
      outputTail: 'legacy next',
      outputTruncated: true,
    });

    const bufferedQueries = createMemoryEventQueries();
    const { attemptId: bufferedAttemptId } = seedRunningAttempt(bufferedQueries, {
      startedAt: 1000,
    });
    const bufferedEntityId = `preparation/attempt/${bufferedAttemptId}/step/${stepId}`;
    const bufferedRow = bufferedQueries.findByEntityId(bufferedEntityId);
    if (bufferedRow === null) throw new Error('Expected step snapshot row');
    const bufferedLegacy = JSON.parse(bufferedRow.payload) as {
      stepSnapshot: Record<string, unknown>;
    };
    bufferedLegacy.stepSnapshot.outputTail = 'legacy ';
    bufferedLegacy.stepSnapshot.outputTruncated = false;
    bufferedQueries.upsert({
      executionId: bufferedRow.execution_id,
      sessionId: bufferedRow.session_id,
      streamEventType: bufferedRow.stream_event_type,
      payload: JSON.stringify(bufferedLegacy),
      timestamp: bufferedRow.timestamp,
      entityId: bufferedEntityId,
    });
    const buffer = createPreparationOutputBuffer({
      eventQueries: bufferedQueries,
      sessionId: 'sess-1',
      broadcast: () => {},
      flushDelayMs: 0,
    });
    buffer.recordOutput({
      attemptId: bufferedAttemptId,
      triggerMessageId: 'msg-1',
      step: 'kilo_server',
      message: 'Starting Kilo output',
      stepId,
      output: 'buffered',
      timestamp: 7000,
    });
    buffer.flush();
    expect(readPreparationSteps(bufferedQueries, bufferedAttemptId)[0]).toMatchObject({
      outputTail: 'legacy buffered',
      outputTruncated: false,
    });
  });

  it('ignores malformed step_output_snapshot payloads', () => {
    const eventQueries = createMemoryEventQueries();
    const { attemptId } = seedRunningAttempt(eventQueries);
    const stepId = 'phase:kilo_server';
    eventQueries.upsert({
      executionId: 'exec-1',
      sessionId: 'sess-1',
      streamEventType: 'preparing',
      entityId: `preparation/output/${attemptId}/step/${stepId}`,
      timestamp: 7000,
      payload: JSON.stringify({
        action: 'step_output_snapshot',
        attemptId,
        outputSnapshot: { stepId, revision: 'not-a-number' },
      }),
    });

    expect(readPreparationSteps(eventQueries, attemptId)[0]).toMatchObject({
      revision: 2,
    });
    materializePreparationEvent(eventQueries, storedEvent(8000), {
      version: 2,
      attemptId,
      triggerMessageId: 'msg-1',
      revision: 3,
      timestamp: 8000,
      step: 'kilo_server',
      message: 'Starting Kilo output',
      action: 'step_output',
      stepId,
      output: 'fresh',
    });
    const step = readPreparationSteps(eventQueries, attemptId)[0];
    expect(step).toMatchObject({ outputTail: 'fresh', outputTruncated: false, revision: 3 });
    expect(Number.isFinite(step.revision)).toBe(true);
  });

  it('stores step_output events separately and merges output revisions on read', () => {
    const base = createMemoryEventQueries();
    const { attemptId } = seedRunningAttempt(base);
    const stepEntityId = `preparation/attempt/${attemptId}/step/phase:kilo_server`;
    const stepBefore = base.findByEntityId(stepEntityId);
    let upsertCalls = 0;
    const batchSizes: number[] = [];
    const eventQueries = {
      ...base,
      upsert: (params: Parameters<typeof base.upsert>[0]) => {
        upsertCalls++;
        return base.upsert(params);
      },
      upsertMany: (paramsList: Parameters<typeof base.upsertMany>[0]) => {
        batchSizes.push(paramsList.length);
        return base.upsertMany(paramsList);
      },
    } as typeof base;

    materializePreparationEvent(eventQueries, storedEvent(7000), {
      version: 2,
      attemptId,
      triggerMessageId: 'msg-1',
      revision: 3,
      timestamp: 7000,
      step: 'kilo_server',
      message: 'Starting Kilo output',
      action: 'step_output',
      stepId: 'phase:kilo_server',
      output: 'listening',
    });

    expect(upsertCalls).toBe(0);
    expect(batchSizes).toEqual([2]);
    expect(base.findByEntityId(stepEntityId)).toEqual(stepBefore);
    expect(readPreparationSteps(base, attemptId)[0]).toMatchObject({
      outputTail: 'listening',
      outputTruncated: false,
      revision: 3,
    });
    const snapshots = getPreparationSnapshots(base);
    const stepSnapshot = snapshots.find(row => row.payload.includes('step_snapshot'));
    expect(stepSnapshot?.payload).toContain('listening');
    expect(stepSnapshot?.payload).not.toContain('step_output_snapshot');
  });

  it('matches sequential utf8Tail output and preserves truncation across compaction', () => {
    const bufferedQueries = createMemoryEventQueries();
    const sequentialQueries = createMemoryEventQueries();
    const { attemptId: bufferedId } = seedRunningAttempt(bufferedQueries, {
      attemptId: 'buffered',
    });
    const { attemptId: sequentialId } = seedRunningAttempt(sequentialQueries, {
      attemptId: 'sequential',
    });
    const chunks = [`x${'é'.repeat(35_000)}`, '😀'.repeat(10_000), 'tail'];
    const buffer = createPreparationOutputBuffer({
      eventQueries: bufferedQueries,
      sessionId: 'sess-1',
      broadcast: () => {},
      flushDelayMs: 0,
    });
    let revision = 3;
    for (const chunk of chunks) {
      buffer.recordOutput({
        attemptId: bufferedId,
        triggerMessageId: 'msg-1',
        step: 'kilo_server',
        message: 'Starting Kilo output',
        stepId: 'phase:kilo_server',
        output: chunk,
        timestamp: 6000 + revision,
      });
      materializePreparationEvent(sequentialQueries, storedEvent(6000 + revision), {
        version: 2,
        attemptId: sequentialId,
        triggerMessageId: 'msg-1',
        revision,
        timestamp: 6000 + revision,
        step: 'kilo_server',
        message: 'Starting Kilo output',
        action: 'step_output',
        stepId: 'phase:kilo_server',
        output: chunk,
      });
      revision++;
    }
    // Compaction keeps the per-entry buffer bounded even before flushing.
    expect(buffer.entryCount()).toBe(1);
    expect(readStep(bufferedQueries, bufferedId, 'phase:kilo_server').outputTail).toBeUndefined();

    buffer.flush();

    const buffered = readStep(bufferedQueries, bufferedId, 'phase:kilo_server');
    const sequential = readStep(sequentialQueries, sequentialId, 'phase:kilo_server');
    expect(buffered.outputTail).toBe(sequential.outputTail);
    expect(buffered.outputTruncated).toBe(true);
    expect(sequential.outputTruncated).toBe(true);
    expect(Buffer.byteLength(buffered.outputTail ?? '')).toBeLessThanOrEqual(65_536);
  });

  it('flushes pending output before snapshot reads and lifecycle transitions', () => {
    const eventQueries = createMemoryEventQueries();
    const { attemptId } = seedRunningAttempt(eventQueries);
    const buffer = createPreparationOutputBuffer({
      eventQueries,
      sessionId: 'sess-1',
      broadcast: () => {},
      flushDelayMs: 0,
    });
    buffer.recordOutput({
      attemptId,
      triggerMessageId: 'msg-1',
      step: 'kilo_server',
      message: 'Starting Kilo output',
      stepId: 'phase:kilo_server',
      output: 'pending output',
      timestamp: 6000,
    });

    expect(readPreparationSteps(eventQueries, attemptId)[0]?.outputTail).toBe('pending output');

    buffer.recordOutput({
      attemptId,
      triggerMessageId: 'msg-1',
      step: 'kilo_server',
      message: 'Starting Kilo output',
      stepId: 'phase:kilo_server',
      output: ' more',
      timestamp: 6100,
    });
    expect(
      getPreparationSnapshots(eventQueries).some(row => row.payload.includes('pending output more'))
    ).toBe(true);

    buffer.recordOutput({
      attemptId,
      triggerMessageId: 'msg-1',
      step: 'kilo_server',
      message: 'Starting Kilo output',
      stepId: 'phase:kilo_server',
      output: ' final',
      timestamp: 6150,
    });
    const attempts = listPreparationAttempts(eventQueries);
    const stepBeforeLifecycle = attempts[0]?.steps.find(step => step.id === 'phase:kilo_server');
    expect(stepBeforeLifecycle?.revision).toBe(5);

    // Buffer one more chunk with no read in between: the lifecycle transition
    // itself must persist it before closing the step.
    buffer.recordOutput({
      attemptId,
      triggerMessageId: 'msg-1',
      step: 'kilo_server',
      message: 'Starting Kilo output',
      stepId: 'phase:kilo_server',
      output: ' pending',
      timestamp: 6200,
    });

    materializePreparationEvent(eventQueries, storedEvent(6200), {
      version: 2,
      attemptId,
      triggerMessageId: 'msg-1',
      revision: 7,
      timestamp: 6200,
      step: 'kilo_server',
      message: 'Starting Kilo',
      action: 'step_completed',
      stepId: 'phase:kilo_server',
    });

    const step = readStep(eventQueries, attemptId, 'phase:kilo_server');
    expect(step.status).toBe('completed');
    expect(step.outputTail).toBe('pending output more final pending');
    expect(step.revision).toBe(7);
    const rawStep = eventQueries.findByEntityId(
      `preparation/attempt/${attemptId}/step/phase:kilo_server`
    );
    expect(JSON.parse(rawStep?.payload ?? '{}')).toMatchObject({
      action: 'step_snapshot',
      stepSnapshot: { status: 'completed', outputTail: 'pending output more final pending' },
    });
  });

  it('keys warm entry expiry to the wall clock while preserving payload timestamps', () => {
    const eventQueries = createMemoryEventQueries();
    const { attemptId } = seedRunningAttempt(eventQueries);
    let now = 10_000;
    const buffer = createPreparationOutputBuffer({
      eventQueries,
      sessionId: 'sess-1',
      broadcast: () => {},
      flushDelayMs: 0,
      entryTtlMs: 1000,
      now: () => now,
    });
    buffer.recordOutput({
      attemptId,
      triggerMessageId: 'msg-1',
      step: 'kilo_server',
      message: 'Starting Kilo output',
      stepId: 'phase:kilo_server',
      output: 'hello',
      timestamp: 6000,
    });
    buffer.flush();
    expect(buffer.entryCount()).toBe(1);
    const snapshotRow = eventQueries.findByEntityId(
      `preparation/attempt/${attemptId}/step/phase:kilo_server`
    );
    expect(snapshotRow?.timestamp).toBe(6000);

    now += 500;
    buffer.flush();
    expect(buffer.entryCount()).toBe(1);
    now += 1000;
    buffer.flush();
    expect(buffer.entryCount()).toBe(0);
    expect(readStep(eventQueries, attemptId, 'phase:kilo_server').outputTail).toBe('hello');
  });

  it('bounds entries with LRU eviction, expires warm entries, and cancels on wipe', () => {
    const eventQueries = createMemoryEventQueries();
    const { attemptId } = seedRunningAttempt(eventQueries);
    const steps = [
      ['phase:a', 'a'],
      ['phase:b', 'b'],
      ['phase:c', 'c'],
    ] as const;
    steps.forEach(([stepId, label], index) => {
      materializePreparationEvent(eventQueries, storedEvent(6000), {
        version: 2,
        attemptId,
        triggerMessageId: 'msg-1',
        revision: 3 + index,
        timestamp: 6000,
        step: 'kilo_server',
        message: label,
        action: 'step_started',
        stepId,
        kind: 'phase',
        label,
      });
    });
    let now = 10_000;
    const buffer = createPreparationOutputBuffer({
      eventQueries,
      sessionId: 'sess-1',
      broadcast: () => {},
      flushDelayMs: 0,
      maxEntries: 2,
      entryTtlMs: 1000,
      now: () => now,
    });
    for (const [stepId, text] of [
      ['phase:a', 'alpha'],
      ['phase:b', 'beta'],
      ['phase:c', 'gamma'],
    ] as const) {
      buffer.recordOutput({
        attemptId,
        triggerMessageId: 'msg-1',
        step: 'kilo_server',
        message: `${stepId} output`,
        stepId,
        output: text,
        timestamp: now,
      });
      now += 10;
    }

    expect(buffer.entryCount()).toBe(2);
    // The evicted oldest entry was persisted even before a full flush.
    expect(readStep(eventQueries, attemptId, 'phase:a').outputTail).toBe('alpha');

    buffer.flush();
    expect(buffer.entryCount()).toBe(2);
    now += 2000;
    buffer.flush();
    expect(buffer.entryCount()).toBe(0);

    buffer.recordOutput({
      attemptId,
      triggerMessageId: 'msg-1',
      step: 'kilo_server',
      message: 'phase:c output',
      stepId: 'phase:c',
      output: 'never written',
      timestamp: now,
    });
    buffer.cancel();
    expect(buffer.entryCount()).toBe(0);
    expect(readStep(eventQueries, attemptId, 'phase:c').outputTail).toBe('gamma');
  });
});

describe('listPreparationAttempts', () => {
  it('returns each attempt with its steps but no step output, ordered as a replaying client orders them', () => {
    const eventQueries = createMemoryEventQueries();
    seedRunningAttempt(eventQueries, { attemptId: 'attempt-late', startedAt: 9000 });
    seedRunningAttempt(eventQueries, { attemptId: 'attempt-early', startedAt: 1000 });
    materializePreparationEvent(eventQueries, storedEvent(7000), {
      version: 2,
      attemptId: 'attempt-early',
      triggerMessageId: 'msg-1',
      revision: 3,
      timestamp: 7000,
      step: 'kilo_server',
      message: 'Starting Kilo',
      action: 'step_output',
      stepId: 'phase:kilo_server',
      output: 'listening on 4096',
    });
    finalizePreparationAttempt(eventQueries, 'attempt-late', {
      status: 'completed',
      timestamp: 20_000,
    });

    const attempts = listPreparationAttempts(eventQueries);

    expect(attempts.map(attempt => [attempt.id, attempt.status])).toEqual([
      ['attempt-early', 'running'],
      ['attempt-late', 'completed'],
    ]);
    const {
      outputTail,
      outputTruncated: _outputTruncated,
      ...stepWithoutOutput
    } = readStep(eventQueries, 'attempt-early', 'phase:kilo_server');
    expect(outputTail).toBe('listening on 4096');
    expect(attempts[0]?.steps).toEqual([stepWithoutOutput]);
    expect(attempts[1]?.steps.map(step => step.status)).toEqual(['completed']);
  });

  it('uses one bounded summary scan and keeps each step with its owning attempt', () => {
    const base = createMemoryEventQueries();
    seedRunningAttempt(base, { attemptId: 'attempt-a', startedAt: 1000 });
    seedRunningAttempt(base, { attemptId: 'attempt-b', startedAt: 2000 });
    materializePreparationEvent(base, storedEvent(6000), {
      version: 2,
      attemptId: 'attempt-a',
      triggerMessageId: 'msg-1',
      revision: 3,
      timestamp: 6000,
      step: 'kilo_server',
      message: 'Starting Kilo',
      action: 'step_progress',
      stepId: 'phase:kilo_server',
      detail: 'a-detail',
    });
    materializePreparationEvent(base, storedEvent(7000), {
      version: 2,
      attemptId: 'attempt-b',
      triggerMessageId: 'msg-1',
      revision: 3,
      timestamp: 7000,
      step: 'kilo_server',
      message: 'Starting Kilo',
      action: 'step_progress',
      stepId: 'phase:kilo_server',
      detail: 'b-detail',
    });
    const stepEntityId = 'preparation/attempt/attempt-a/step/phase:kilo_server';
    const legacyStep = base.findByEntityId(stepEntityId);
    if (legacyStep === null) throw new Error('Expected step snapshot row');
    const legacyPayload = JSON.parse(legacyStep.payload) as {
      stepSnapshot: Record<string, unknown>;
    };
    legacyPayload.stepSnapshot.outputTail = 'legacy output';
    legacyPayload.stepSnapshot.outputTruncated = true;
    base.upsert({
      executionId: legacyStep.execution_id,
      sessionId: legacyStep.session_id,
      streamEventType: legacyStep.stream_event_type,
      payload: JSON.stringify(legacyPayload),
      timestamp: legacyStep.timestamp,
      entityId: stepEntityId,
    });

    let prefixScans = 0;
    let summaryScans = 0;
    let summaryLimit: number | undefined;
    const eventQueries = {
      ...base,
      findByEntityPrefix: (prefix: string) => {
        prefixScans++;
        return base.findByEntityPrefix(prefix);
      },
      findPreparationSnapshotSummaries: (limit: number) => {
        summaryScans++;
        summaryLimit = limit;
        return base.findPreparationSnapshotSummaries(limit);
      },
    } as typeof base;

    const attempts = listPreparationAttempts(eventQueries);

    expect(prefixScans).toBe(0);
    expect(summaryScans).toBe(1);
    expect(summaryLimit).toBe(MAX_PREPARATION_SUMMARY_ROWS + 1);
    expect(MAX_PREPARATION_SUMMARY_ROWS).toBe(1024);
    expect(attempts.map(attempt => attempt.id)).toEqual(['attempt-a', 'attempt-b']);
    expect(attempts.map(attempt => attempt.steps.map(step => step.latestDetail))).toEqual([
      ['a-detail'],
      ['b-detail'],
    ]);
    const step = attempts[0]?.steps.find(item => item.id === 'phase:kilo_server');
    expect(step).not.toHaveProperty('outputTail');
    expect(step).not.toHaveProperty('outputTruncated');
  });
});

async function sqliteFixture() {
  const sqlite = new DatabaseSync(':memory:');
  onTestFinished(() => sqlite.close());
  const statements: { sql: string; params: SQLInputValue[] }[] = [];
  let transactions = 0;
  const storage = {
    sql: {
      exec(query: string, ...params: SQLInputValue[]) {
        statements.push({ sql: query, params });
        const statement = sqlite.prepare(query);
        const columns = statement.columns();
        const rows = statement.all(...params);
        return {
          toArray: () => rows,
          raw: () => ({ toArray: () => rows.map(row => columns.map(column => row[column.name])) }),
          [Symbol.iterator]: () => rows[Symbol.iterator](),
        };
      },
    },
    transactionSync<T>(action: () => T): T {
      transactions++;
      sqlite.exec('BEGIN');
      try {
        const result = action();
        sqlite.exec('COMMIT');
        return result;
      } catch (error) {
        sqlite.exec('ROLLBACK');
        throw error;
      }
    },
  } as unknown as DurableObjectStorage;
  const db = drizzle(storage);
  await migrate(db, migrations);
  const queries = createSessionEventQueries(db, storage);
  statements.length = 0;
  transactions = 0;
  return { queries, sqlite, statements, transactions: () => transactions };
}

describe('preparation snapshot SQL queries', () => {
  it('writes batched preparation upserts in one transaction with ordered mutation cursors', async () => {
    const { queries, transactions } = await sqliteFixture();
    const base = { executionId: '', sessionId: 'sess-1', streamEventType: 'preparing' };

    queries.upsertMany([
      {
        ...base,
        entityId: 'preparation/attempt/attempt-1',
        payload: '{"first":true}',
        timestamp: 1,
      },
      {
        ...base,
        entityId: 'preparation/attempt/attempt-1/step/step-1',
        payload: '{"second":true}',
        timestamp: 2,
      },
    ]);

    expect(transactions()).toBe(1);
    const attempt = queries.findByEntityId('preparation/attempt/attempt-1');
    const step = queries.findByEntityId('preparation/attempt/attempt-1/step/step-1');
    expect(attempt?.mutation_cursor).toBe(1);
    expect(step?.mutation_cursor).toBe(2);
    expect(queries.getUpdateCursor()).toBe(2);

    queries.upsertMany([
      {
        ...base,
        entityId: 'preparation/attempt/attempt-1',
        payload: '{"first":false}',
        timestamp: 3,
      },
      {
        ...base,
        entityId: 'preparation/attempt/attempt-1',
        payload: '{"first":"again"}',
        timestamp: 4,
      },
    ]);
    expect(transactions()).toBe(2);
    expect(queries.findByEntityId('preparation/attempt/attempt-1')?.payload).toBe(
      '{"first":"again"}'
    );
    expect(queries.getUpdateCursor()).toBe(4);
  });

  it('records message cost identically for single and batched event writes', async () => {
    const { queries } = await sqliteFixture();
    const sessionId = 'workspace-cost';
    const kiloSessionId = 'ses_cost';
    const payload = (id: string, cost: number) =>
      JSON.stringify({
        type: 'message.updated',
        event: 'message.updated',
        properties: {
          info: {
            id,
            sessionID: kiloSessionId,
            role: 'assistant',
            time: { created: 1 },
            cost,
          },
        },
      });
    const base = { executionId: '', sessionId, streamEventType: 'kilocode' };

    queries.upsert({
      ...base,
      entityId: 'message/single',
      payload: payload('single', 0.25),
      timestamp: 1,
    });
    queries.upsertMany([
      {
        ...base,
        entityId: 'message/batch-1',
        payload: payload('batch-1', 0.5),
        timestamp: 2,
      },
      {
        ...base,
        entityId: 'message/batch-2',
        payload: payload('batch-2', 0.125),
        timestamp: 3,
      },
    ]);

    expect(queries.getTotalCostMicrodollars(sessionId, kiloSessionId)).toBe(875_000);

    queries.upsertMany([
      {
        ...base,
        entityId: 'message/batch-1',
        payload: payload('batch-1', 0.75),
        timestamp: 4,
      },
      {
        ...base,
        entityId: 'message/batch-2',
        payload: payload('batch-2', 0),
        timestamp: 5,
      },
    ]);
    expect(queries.getTotalCostMicrodollars(sessionId, kiloSessionId)).toBe(1_000_000);
  });

  it('bounds and projects preparation summaries from the recency index with inline output stripped', async () => {
    const { queries, sqlite, statements } = await sqliteFixture();
    const base = { executionId: '', sessionId: 'sess-1', streamEventType: 'preparing' };
    queries.upsert({
      ...base,
      entityId: 'preparation/attempt/attempt-1',
      payload: JSON.stringify({
        action: 'attempt_snapshot',
        attemptId: 'attempt-1',
        attempt: {
          id: 'attempt-1',
          triggerMessageId: 'msg-1',
          status: 'running',
          startedAt: 1,
          revision: 1,
        },
      }),
      timestamp: 1,
    });
    queries.upsert({
      ...base,
      entityId: 'preparation/attempt/attempt-1/step/step-1',
      payload: JSON.stringify({
        action: 'step_snapshot',
        attemptId: 'attempt-1',
        stepId: 'step-1',
        stepSnapshot: {
          id: 'step-1',
          key: 'kilo_server',
          kind: 'phase',
          label: 'kilo server',
          status: 'running',
          startedAt: 1,
          startedRevision: 2,
          revision: 2,
          outputTail: 'legacy output',
          outputTruncated: true,
        },
      }),
      timestamp: 2,
    });
    queries.upsert({
      ...base,
      entityId: 'preparation/output/attempt-1/step/step-1',
      payload: JSON.stringify({ action: 'step_output_snapshot', attemptId: 'attempt-1' }),
      timestamp: 3,
    });
    statements.length = 0;

    const rows = queries.findPreparationSnapshotSummaries(1024);

    expect(rows).toHaveLength(2);
    expect(rows.some(row => row.payload.includes('preparation/output'))).toBe(false);
    const stepRow = rows.find(row => row.payload.includes('"step_snapshot"'));
    expect(stepRow).toBeDefined();
    const stepPayload = JSON.parse(stepRow?.payload ?? '{}') as {
      stepSnapshot: Record<string, unknown>;
    };
    expect(stepPayload.stepSnapshot).not.toHaveProperty('outputTail');
    expect(stepPayload.stepSnapshot).not.toHaveProperty('outputTruncated');
    expect(queries.findPreparationSnapshotSummaries(1)).toHaveLength(1);
    const summaryStatement = statements.find(statement => /json_remove/i.test(statement.sql));
    expect(summaryStatement).toBeDefined();
    expect(summaryStatement?.sql).toMatch(/\blimit\b/i);
    const plan = sqlite
      .prepare(`EXPLAIN QUERY PLAN ${summaryStatement?.sql ?? ''}`)
      .all(...(summaryStatement?.params ?? []))
      .map(row => String((row as { detail: unknown }).detail));
    expect(
      plan.some(detail =>
        detail.includes(
          'SEARCH events USING INDEX idx_events_preparation_attempt_mutation_cursor (stream_event_type=?)'
        )
      )
    ).toBe(true);
    expect(plan.some(detail => detail.includes('TEMP B-TREE'))).toBe(false);
    expect(plan.some(detail => detail === 'SCAN events')).toBe(false);
  });

  it('gives a merged step snapshot the output row identity and cursor', async () => {
    const { queries } = await sqliteFixture();
    const { attemptId } = seedRunningAttempt(queries);
    const stepRow = queries.findByEntityId(
      `preparation/attempt/${attemptId}/step/phase:kilo_server`
    );
    if (stepRow === null) throw new Error('Expected step snapshot row');
    materializePreparationEvent(queries, storedEvent(7000), {
      version: 2,
      attemptId,
      triggerMessageId: 'msg-1',
      revision: 3,
      timestamp: 7000,
      step: 'kilo_server',
      message: 'Starting Kilo output',
      action: 'step_output',
      stepId: 'phase:kilo_server',
      output: 'listening',
    });
    const outputRow = queries.findByEntityId(
      `preparation/output/${attemptId}/step/phase:kilo_server`
    );
    if (outputRow === null) throw new Error('Expected output snapshot row');

    const snapshots = getPreparationSnapshots(queries);
    const merged = snapshots.find(row => row.payload.includes('"step_snapshot"'));
    expect(merged).toBeDefined();
    expect(merged?.id).toBe(Math.max(stepRow.id, outputRow.id));
    expect(merged?.mutation_cursor).toBe(
      Math.max(stepRow.mutation_cursor ?? 0, outputRow.mutation_cursor ?? 0)
    );
    expect(merged?.mutation_cursor ?? 0).toBeGreaterThan(stepRow.mutation_cursor ?? 0);
    expect(merged?.timestamp).toBe(7000);
    expect(JSON.parse(merged?.payload ?? '{}')).toMatchObject({
      revision: 3,
      timestamp: 7000,
    });
  });

  it('excludes internal step output rows from generic event queries', async () => {
    const { queries } = await sqliteFixture();
    const { attemptId } = seedRunningAttempt(queries);
    materializePreparationEvent(queries, storedEvent(7000), {
      version: 2,
      attemptId,
      triggerMessageId: 'msg-1',
      revision: 3,
      timestamp: 7000,
      step: 'kilo_server',
      message: 'Starting Kilo output',
      action: 'step_output',
      stepId: 'phase:kilo_server',
      output: 'listening',
    });

    const iterated = [...queries.iterateByFilters({})];
    expect(iterated.some(row => row.payload.includes('step_output_snapshot'))).toBe(false);
    expect(iterated.some(row => row.payload.includes('"step_snapshot"'))).toBe(true);
    expect(
      queries.findByFilters({}).some(row => row.payload.includes('step_output_snapshot'))
    ).toBe(false);
  });

  it('excludes an attempt cut mid-record by the summary bound', async () => {
    const { queries } = await sqliteFixture();
    const base = { executionId: '', sessionId: 'sess-1', streamEventType: 'preparing' };
    const rows: Parameters<typeof queries.upsertMany>[0][number][] = [];
    const pushStep = (id: string, stepId: string) => {
      rows.push({
        ...base,
        entityId: `preparation/attempt/${id}/step/${stepId}`,
        timestamp: 1,
        payload: JSON.stringify({
          action: 'step_snapshot',
          attemptId: id,
          stepSnapshot: {
            id: stepId,
            key: 'workspace_setup',
            kind: 'phase',
            label: 'workspace setup',
            status: 'completed',
            startedAt: 1,
            startedRevision: 1,
            revision: 1,
          },
        }),
      });
    };
    const pushAttempt = (id: string) => {
      rows.push({
        ...base,
        entityId: `preparation/attempt/${id}`,
        timestamp: 1,
        payload: JSON.stringify({
          action: 'attempt_snapshot',
          attemptId: id,
          attempt: {
            id,
            triggerMessageId: 'msg-1',
            status: 'completed',
            startedAt: 1,
            revision: 1,
          },
        }),
      });
    };
    // Oldest attempt has two steps; its snapshot is newer than both, so the
    // window below keeps the snapshot while cutting off one of its steps.
    pushStep('attempt-old', 'step-1');
    pushStep('attempt-old', 'step-2');
    pushAttempt('attempt-old');
    const newerCount = (MAX_PREPARATION_SUMMARY_ROWS - 2) / 2;
    for (let index = 0; index < newerCount; index++) {
      const id = `attempt-${String(index).padStart(4, '0')}`;
      pushStep(id, 'step-1');
      pushAttempt(id);
    }
    queries.upsertMany(rows);

    const attempts = listPreparationAttempts(queries);
    expect(attempts.some(attempt => attempt.id === 'attempt-old')).toBe(false);
    expect(attempts).toHaveLength(newerCount);
    expect(attempts.every(attempt => attempt.steps.length === 1)).toBe(true);
  });

  it('drops only attempts cut mid-record when summary history reaches the bound', async () => {
    const base = { executionId: '', sessionId: 'sess-1', streamEventType: 'preparing' };
    const rowsFor = (id: string, startedAt: number) => [
      {
        ...base,
        entityId: `preparation/attempt/${id}`,
        timestamp: startedAt,
        payload: JSON.stringify({
          action: 'attempt_snapshot',
          attemptId: id,
          attempt: {
            id,
            triggerMessageId: 'msg-1',
            status: 'completed',
            startedAt,
            revision: 1,
          },
        }),
      },
      {
        ...base,
        entityId: `preparation/attempt/${id}/step/step-1`,
        timestamp: startedAt,
        payload: JSON.stringify({
          action: 'step_snapshot',
          attemptId: id,
          stepSnapshot: {
            id: 'step-1',
            key: 'workspace_setup',
            kind: 'phase',
            label: 'workspace setup',
            status: 'completed',
            startedAt,
            startedRevision: 1,
            revision: 1,
          },
        }),
      },
    ];
    const attemptIds = (count: number) =>
      Array.from({ length: count }, (_, index) => `attempt-${String(index).padStart(4, '0')}`);

    const { queries: exactQueries } = await sqliteFixture();
    const exactCount = MAX_PREPARATION_SUMMARY_ROWS / 2;
    exactQueries.upsertMany(attemptIds(exactCount).flatMap((id, index) => rowsFor(id, index)));
    const exact = listPreparationAttempts(exactQueries);
    expect(exact).toHaveLength(exactCount);
    expect(exact[0]?.id).toBe('attempt-0000');
    expect(exact.every(attempt => attempt.steps.length === 1)).toBe(true);

    const { queries: boundaryQueries } = await sqliteFixture();
    boundaryQueries.upsertMany(
      attemptIds(exactCount + 1).flatMap((id, index) => rowsFor(id, index))
    );
    const boundary = listPreparationAttempts(boundaryQueries);
    expect(boundary).toHaveLength(exactCount);
    expect(boundary[0]?.id).toBe('attempt-0001');
    expect(boundary.every(attempt => attempt.steps.length === 1)).toBe(true);

    const { queries: malformedBoundaryQueries } = await sqliteFixture();
    const malformedRows = attemptIds(exactCount + 1).flatMap((id, index) => rowsFor(id, index));
    malformedRows[1] = { ...malformedRows[1], payload: '{not-json' };
    malformedBoundaryQueries.upsertMany(malformedRows);
    const malformedBoundary = listPreparationAttempts(malformedBoundaryQueries);
    expect(malformedBoundary).toHaveLength(exactCount - 1);
    expect(malformedBoundary[0]?.id).toBe('attempt-0002');
    expect(malformedBoundary.every(attempt => attempt.steps.length === 1)).toBe(true);
  });

  it('rejects invalid summary limits and accepts empty batch upserts', async () => {
    const { queries } = await sqliteFixture();
    expect(() => queries.findPreparationSnapshotSummaries(-1)).toThrow(RangeError);
    expect(() => queries.findPreparationSnapshotSummaries(1.5)).toThrow(RangeError);
    expect(() => queries.findPreparationSnapshotSummaries(Number.MAX_SAFE_INTEGER + 1)).toThrow(
      RangeError
    );
    expect(queries.upsertMany([])).toEqual([]);
  });

  it('keeps the newest attempts when preparation history exceeds the summary bound', async () => {
    const { queries } = await sqliteFixture();
    const attemptCount = Math.ceil(MAX_PREPARATION_SUMMARY_ROWS / 2) + 1;
    const newestId = 'zzzz-newest';
    queries.upsertMany(
      Array.from({ length: attemptCount }, (_, index) => {
        const id =
          index === attemptCount - 1 ? newestId : `attempt-${String(index).padStart(4, '0')}`;
        const startedAt = index;
        return [
          {
            executionId: '',
            sessionId: 'sess-1',
            streamEventType: 'preparing',
            entityId: `preparation/attempt/${id}`,
            timestamp: startedAt,
            payload: JSON.stringify({
              action: 'attempt_snapshot',
              attemptId: id,
              attempt: {
                id,
                triggerMessageId: `msg-${index}`,
                status: 'completed',
                startedAt,
                revision: 1,
              },
            }),
          },
          {
            executionId: '',
            sessionId: 'sess-1',
            streamEventType: 'preparing',
            entityId: `preparation/attempt/${id}/step/step-1`,
            timestamp: startedAt,
            payload: JSON.stringify({
              action: 'step_snapshot',
              attemptId: id,
              stepSnapshot: {
                id: 'step-1',
                key: 'workspace_setup',
                kind: 'phase',
                label: 'workspace setup',
                status: 'completed',
                startedAt,
                startedRevision: 1,
                revision: 1,
              },
            }),
          },
        ];
      }).flat()
    );

    const attempts = listPreparationAttempts(queries);
    expect(attempts.at(-1)?.id).toBe(newestId);
    expect(attempts.at(-1)?.steps.map(step => step.id)).toEqual(['step-1']);
    expect(attempts.some(attempt => attempt.id === newestId)).toBe(true);
  });

  it('ignores malformed preparation payloads during the summary projection', async () => {
    const { queries } = await sqliteFixture();
    const base = { executionId: '', sessionId: 'sess-1', streamEventType: 'preparing' };
    queries.upsert({
      ...base,
      entityId: 'preparation/attempt/broken',
      payload: '{not json',
      timestamp: 1,
    });
    queries.upsert({
      ...base,
      entityId: 'preparation/attempt/valid',
      payload: JSON.stringify({
        action: 'attempt_snapshot',
        attemptId: 'valid',
        attempt: {
          id: 'valid',
          triggerMessageId: 'msg-1',
          status: 'running',
          startedAt: 2,
          revision: 1,
        },
      }),
      timestamp: 2,
    });

    const rows = queries.findPreparationSnapshotSummaries(1024);
    expect(rows).toHaveLength(2);
    expect(rows.some(row => row.payload === '{not json')).toBe(true);
    expect(listPreparationAttempts(queries).map(attempt => attempt.id)).toEqual(['valid']);
  });
});
