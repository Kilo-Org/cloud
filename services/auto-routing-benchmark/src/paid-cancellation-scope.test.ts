import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { applyBenchmarkMigrations, sqliteD1 } from '../test/sqlite-d1';
import {
  deferPaidCancellation,
  listPendingPaidCancellations,
  markPaidCancellationDelivered,
  queuePaidCancellationIntentStatements,
} from './db';
import { failPaidCaseCancellation } from './paid-case-store';

const NOW = Date.parse('2026-11-20T12:00:00.000Z');
const RUN = 'run-wide-cancel';
const OTHER = 'run-unrelated';
const NEXT_RETRY = NOW + 16_000;

/**
 * A cancellation delivery pass must stay inside D1's bound-variable ceiling no matter how
 * many cases the cancelled run owns, and must never signal another run's generations.
 */
describe('cancellation intent scoping (production migrations and real SQLite)', () => {
  let sqlite: DatabaseSync;
  let db: D1Database;

  beforeEach(() => {
    sqlite = new DatabaseSync(':memory:');
    applyBenchmarkMigrations(sqlite);
    db = sqliteD1(sqlite);
    const insert = sqlite.prepare(
      `INSERT INTO paid_benchmark_cancellations (engine_identity, model, variant, rep, case_id,
        generation, executor_run_id, executor_token, status, attempts, available_at,
        created_at, updated_at)
      VALUES ('engine', 'vendor/model', '', 0, ?, 1, ?, ?, 'pending', 0, 0, ?, ?)`
    );
    // 40 cases for the cancelled run: 5 binds each would be 200, well over the ceiling.
    for (let index = 0; index < 40; index += 1) {
      insert.run(`case-${index}`, RUN, 'token-run', NOW - 1_000, NOW - 1_000);
    }
    // An unrelated run's intent, plus one of the cancelled run's that predates the cancel.
    insert.run('unrelated-case', OTHER, 'token-other', NOW - 1_000, NOW - 1_000);
  });

  afterEach(() => sqlite.close());

  it('delivers a 40-case run with one bind and no other run', async () => {
    // One bind regardless of case count; the pass is bounded, so 40 cases drain over two
    // passes and every intent is still eventually delivered.
    const first = await listPendingPaidCancellations(db, NOW, 100, { executorRunId: RUN });
    expect(first).toHaveLength(32);
    expect(new Set(first.map(intent => intent.executor_run_id))).toEqual(new Set([RUN]));
    expect(first.map(intent => intent.case_id)).not.toContain('unrelated-case');

    const markDelivered = sqlite.prepare(
      `UPDATE paid_benchmark_cancellations SET status = 'delivered'
      WHERE executor_run_id = ? AND case_id = ?`
    );
    for (const intent of first) markDelivered.run(RUN, intent.case_id);

    const second = await listPendingPaidCancellations(db, NOW, 100, { executorRunId: RUN });
    expect(second).toHaveLength(8);
    expect(second.map(intent => intent.case_id)).toContain('case-39');
    // Every one of the 40 belongs to this run.
    expect(new Set([...first, ...second].map(intent => intent.case_id)).size).toBe(40);
  });

  it('excludes intents that predate the cancel pass', async () => {
    const intents = await listPendingPaidCancellations(db, NOW, 100, {
      executorRunId: RUN,
      createdAfter: NOW,
    });
    expect(intents).toEqual([]);
  });

  it('scopes a pause to its request without ever unbinding the run filter', async () => {
    sqlite
      .prepare(
        `INSERT INTO paid_benchmark_requests (id, owner_type, owner_id, router, router_id,
          pool_version, engine_identity, status, quote_id, estimate_microdollars,
          maximum_microdollars, actor_user_id, context, created_at, updated_at)
        VALUES ('req-1', 'user', 'u1', 'efficient', 'r1', 'v1', 'engine', 'active', 'q1', 0, 0,
          'u1', '{}', ?, ?)`
      )
      .run(new Date(NOW).toISOString(), new Date(NOW).toISOString());
    sqlite
      .prepare(
        `INSERT INTO paid_benchmark_request_cases (request_id, engine_identity, model, variant,
          rep, case_id, status, covered_by_kilo, charged_microdollars, updated_at)
        VALUES ('req-1', 'engine', 'vendor/model', '', 0, 'case-7', 'queued', 0, 0, ?)`
      )
      .run(new Date(NOW).toISOString());

    const intents = await listPendingPaidCancellations(db, NOW, 100, {
      requestId: 'req-1',
      executorRunId: RUN,
    });
    expect(intents.map(intent => intent.case_id)).toEqual(['case-7']);
    // A request filter alone never widens the run scope.
    const unscoped = await listPendingPaidCancellations(db, NOW, 100, { requestId: 'req-1' });
    expect(unscoped.map(intent => intent.case_id)).toEqual(['case-7']);
  });
});

describe('canonical cancellation queue state machine', () => {
  let sqlite: DatabaseSync;
  let db: D1Database;
  const key = (caseId: string) => ({
    engineIdentity: 'engine',
    model: 'vendor/model',
    variant: '',
    rep: 0,
    caseId,
  });
  const generation = { runId: RUN, token: 'token-run', generation: 1 };

  function seedCancelledRun(caseId: string) {
    sqlite
      .prepare(
        `INSERT INTO benchmark_case_runs (engine_identity, model, variant, rep, case_id,
          status, generation, executor_run_id, executor_token, created_at, updated_at)
        VALUES ('engine', 'vendor/model', '', 0, ?, 'cancelled', 1, ?, 'token-run', ?, ?)`
      )
      .run(caseId, RUN, new Date(NOW).toISOString(), new Date(NOW).toISOString());
  }

  function row(caseId: string) {
    return sqlite
      .prepare(
        `SELECT status, attempts, available_at, created_at, updated_at, delivered_at, last_error
        FROM paid_benchmark_cancellations WHERE case_id = ?`
      )
      .get(caseId) as {
      status: string;
      attempts: number;
      available_at: number;
      created_at: number;
      updated_at: number;
      delivered_at: number | null;
      last_error: string | null;
    };
  }

  beforeEach(() => {
    sqlite = new DatabaseSync(':memory:');
    applyBenchmarkMigrations(sqlite);
    db = sqliteD1(sqlite);
  });

  afterEach(() => sqlite.close());

  it('queues epoch timestamps and applies bounded retry backoff', async () => {
    seedCancelledRun('case-a');
    seedCancelledRun('case-b');
    await db.batch(
      queuePaidCancellationIntentStatements(
        db,
        [
          { key: key('case-a'), generation },
          { key: key('case-b'), generation },
        ],
        NOW
      )
    );
    expect(row('case-a')).toMatchObject({
      status: 'pending',
      attempts: 0,
      available_at: NOW,
      created_at: NOW,
      updated_at: NOW,
    });
    // Requeueing the same exact generation is idempotent.
    await db.batch(
      queuePaidCancellationIntentStatements(db, [{ key: key('case-a'), generation }], NOW + 999)
    );
    expect(row('case-a')).toMatchObject({ created_at: NOW, updated_at: NOW });

    const intents = await listPendingPaidCancellations(db, NOW, 10);
    expect(intents).toHaveLength(2);
    expect(new Set(intents.map(intent => intent.case_id))).toEqual(new Set(['case-a', 'case-b']));
    const intentB = intents.find(intent => intent.case_id === 'case-b');
    if (!intentB) throw new Error('missing case-b cancellation intent');

    // Store retry path: old attempts=0 → 15s backoff, epoch updated_at, truncated error.
    await failPaidCaseCancellation(db, {
      key: key('case-a'),
      generation: 1,
      error: 'e'.repeat(600),
      now: NOW + 1_000,
    });
    const failed = row('case-a');
    expect(failed).toMatchObject({
      status: 'pending',
      attempts: 1,
      available_at: NOW + 1_000 + 15_000,
      created_at: NOW,
      updated_at: NOW + 1_000,
    });
    expect(failed.last_error).toHaveLength(500);
    expect(Number.isInteger(failed.available_at)).toBe(true);
    expect(Number.isInteger(failed.updated_at)).toBe(true);
    expect(Number.isInteger(failed.created_at)).toBe(true);

    // DB delivery retry path: old attempts=0 → the same 15s backoff.
    await deferPaidCancellation(db, intentB, 'temporary failure', NOW + 2_000);
    expect(row('case-b')).toMatchObject({
      status: 'pending',
      attempts: 1,
      available_at: NOW + 2_000 + 15_000,
      created_at: NOW,
      updated_at: NOW + 2_000,
      last_error: 'temporary failure',
    });

    const next = await listPendingPaidCancellations(db, NOW + 16_000, 10);
    expect(next).toHaveLength(1);
    await failPaidCaseCancellation(db, {
      key: key('case-a'),
      generation: 1,
      error: 'second failure',
      now: NEXT_RETRY,
    });
    expect(row('case-a')).toMatchObject({
      attempts: 2,
      available_at: NEXT_RETRY + 30_000,
      updated_at: NEXT_RETRY,
      last_error: 'second failure',
    });
  });

  it('delivers once with integer timestamps, preserving last_error on re-delivery', async () => {
    seedCancelledRun('case-a');
    await db.batch(
      queuePaidCancellationIntentStatements(db, [{ key: key('case-a'), generation }], NOW)
    );
    const initial = (await listPendingPaidCancellations(db, NOW, 10))[0];
    await deferPaidCancellation(db, initial, 'retry later', NOW + 1_000);
    const retry = (await listPendingPaidCancellations(db, NOW + 16_000, 10))[0];
    expect(retry.attempts).toBe(1);

    await markPaidCancellationDelivered(db, retry);
    const delivered = row('case-a');
    expect(delivered).toMatchObject({
      status: 'delivered',
      attempts: 1,
      created_at: NOW,
      updated_at: delivered.delivered_at,
      last_error: 'retry later',
    });
    expect(Number.isInteger(delivered.delivered_at ?? NaN)).toBe(true);
    expect(Number.isInteger(delivered.updated_at)).toBe(true);
    expect(Number.isInteger(delivered.available_at)).toBe(true);

    // A second delivery attempt must not change a row that already left pending.
    await markPaidCancellationDelivered(db, retry, 'stale delivery error');
    expect(row('case-a')).toEqual(delivered);
  });
});
