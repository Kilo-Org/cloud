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
  materializePreparationEvent,
  readPreparationAttempt,
} from './preparation-history.js';
import { readPreparationSteps } from './preparation-history.js';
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

  it('flushes buffered output with one transaction and consecutive step-then-attempt cursors', async () => {
    const { queries, statements, reset, transactionCount } = await createSqliteEventQueries();
    const { attemptId } = seedRunningAttempt(queries, { attemptId: 'attempt-1' });
    const beforeCursor = queries.getUpdateCursor();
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
    const stepRow = queries.findByEntityId(
      `preparation/attempt/${attemptId}/step/phase:kilo_server`
    );
    const attemptRow = queries.findByEntityId(`preparation/attempt/${attemptId}`);
    expect(stepRow?.mutation_cursor).toBe(beforeCursor + 1);
    expect(attemptRow?.mutation_cursor).toBe(beforeCursor + 2);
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
    let batchCalls = 0;
    let snapshotWrites = 0;
    const eventQueries = {
      ...base,
      upsertManyWithCursor: (batch: Parameters<typeof base.upsertManyWithCursor>[0]) => {
        batchCalls++;
        snapshotWrites += batch.length;
        return base.upsertManyWithCursor(batch);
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
    expect(snapshotWrites).toBe(0);
    expect(readStep(eventQueries, attemptId, 'phase:kilo_server').outputTail).toBeUndefined();

    buffer.flush();

    expect(batchCalls).toBe(1);
    expect(snapshotWrites).toBe(2);
    const step = readStep(eventQueries, attemptId, 'phase:kilo_server');
    expect(step.outputTail).toBe(chunks.join(''));
    expect(step.outputTruncated).toBe(false);
    expect(step.revision).toBe(5);
    expect(readAttempt(eventQueries, attemptId).revision).toBe(5);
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

  it('scans snapshots once and keeps each step with its owning attempt', () => {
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

    let scans = 0;
    const eventQueries = {
      ...base,
      findByEntityPrefix: (prefix: string) => {
        scans++;
        return base.findByEntityPrefix(prefix);
      },
    } as typeof base;

    const attempts = listPreparationAttempts(eventQueries);

    expect(scans).toBe(1);
    expect(attempts.map(attempt => attempt.id)).toEqual(['attempt-a', 'attempt-b']);
    expect(attempts.map(attempt => attempt.steps.map(step => step.latestDetail))).toEqual([
      ['a-detail'],
      ['b-detail'],
    ]);
  });
});
