import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { applyBenchmarkMigrations, sqliteD1 } from '../test/sqlite-d1';
import { listPendingPaidCancellations } from './db';
import { PAID_CANCELLATION_CONCURRENCY, deliverPaidCaseCancellations } from './run';

const NOW = Date.parse('2026-11-20T12:00:00.000Z');
const RUN = 'run-wide-cancel';
const OTHER = 'run-unrelated';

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

  it('lists pending intents by available_at and then created_at', async () => {
    sqlite.prepare('DELETE FROM paid_benchmark_cancellations').run();
    const insert = sqlite.prepare(
      `INSERT INTO paid_benchmark_cancellations (engine_identity, model, variant, rep, case_id,
        generation, executor_run_id, executor_token, status, attempts, available_at,
        created_at, updated_at)
      VALUES ('engine', 'vendor/model', '', 0, ?, 1, ?, 'token-run', 'pending', 0, ?, ?, ?)`
    );
    insert.run('earliest', RUN, NOW - 10_000, NOW - 50, NOW - 50);
    insert.run('tie-newer', RUN, NOW - 5_000, NOW - 1_000, NOW - 1_000);
    insert.run('tie-older', RUN, NOW - 5_000, NOW - 2_000, NOW - 2_000);
    insert.run('later', RUN, NOW - 1_000, NOW - 9_000, NOW - 9_000);

    const intents = await listPendingPaidCancellations(db, NOW, 10);
    expect(intents.map(intent => intent.case_id)).toEqual([
      'earliest',
      'tie-older',
      'tie-newer',
      'later',
    ]);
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

describe('paid cancellation delivery batches (cancel-batch)', () => {
  let sqlite: DatabaseSync;
  let updateBatches: number;
  let updateRuns: number;

  beforeEach(() => {
    updateBatches = 0;
    updateRuns = 0;
    sqlite = new DatabaseSync(':memory:');
    applyBenchmarkMigrations(sqlite);
  });

  afterEach(() => {
    sqlite.close();
  });

  function trackedDb(): D1Database {
    const target = sqliteD1(sqlite);
    const originals = new WeakMap<D1PreparedStatement, D1PreparedStatement>();
    const sqlByStatement = new WeakMap<D1PreparedStatement, string>();
    const isOutcomeUpdate = (sql: string) => /UPDATE paid_benchmark_cancellations/i.test(sql);
    const wrap = (statement: D1PreparedStatement, sql: string): D1PreparedStatement => {
      sqlByStatement.set(statement, sql);
      const wrapped = {
        bind(...values: Parameters<D1PreparedStatement['bind']>) {
          return wrap(statement.bind(...values), sql);
        },
        async run(...args: Parameters<D1PreparedStatement['run']>) {
          if (isOutcomeUpdate(sql)) updateRuns += 1;
          return statement.run(...args);
        },
        all: (...args: Parameters<D1PreparedStatement['all']>) => statement.all(...args),
        first: (...args: Parameters<D1PreparedStatement['first']>) => statement.first(...args),
        raw: (...args: Parameters<D1PreparedStatement['raw']>) => statement.raw(...args),
      } as unknown as D1PreparedStatement;
      originals.set(wrapped, statement);
      return wrapped;
    };
    return {
      prepare(sql: string) {
        return wrap(target.prepare(sql), sql);
      },
      async batch(statements: D1PreparedStatement[]) {
        const unwrapped = statements.map(statement => originals.get(statement) ?? statement);
        if (unwrapped.some(statement => isOutcomeUpdate(sqlByStatement.get(statement) ?? ''))) {
          updateBatches += 1;
        }
        return target.batch(unwrapped);
      },
      exec(sql: string) {
        return target.exec(sql);
      },
    } as D1Database;
  }

  function seedLiveIntent(
    executorRunId: string,
    caseId: string,
    slot: number,
    options: { attempts?: number; createdAt?: number } = {}
  ) {
    const createdAt = options.createdAt ?? NOW - 1_000;
    const token = `token-${caseId}`;
    sqlite
      .prepare(
        `INSERT OR IGNORE INTO benchmark_runs (id, kind, status, started_at, min_accuracy,
          switch_cost_factor, max_concurrency, repetitions, engine_identity)
        VALUES (?, 'decider', 'completed', ?, 0.7, 3, 0, 1, 'engine')`
      )
      .run(executorRunId, new Date(NOW).toISOString());
    sqlite
      .prepare(
        `INSERT INTO scheduler_chunks (id, run_id, model, variant, providers, rep, chunk,
          case_ids, status, token, slot, lease_until, available_at, attempts)
        VALUES (?, ?, 'vendor/model', '', '[]', 0, 0, ?, 'active', ?, ?, ?, 0, 0)`
      )
      .run(`chunk-${caseId}`, executorRunId, JSON.stringify([caseId]), token, slot, NOW);
    sqlite
      .prepare(
        `INSERT INTO scheduler_executions (run_id, model, variant, rep, case_id, token, started_at)
        VALUES (?, 'vendor/model', '', 0, ?, ?, ?)`
      )
      .run(executorRunId, caseId, token, NOW - 500);
    sqlite
      .prepare(
        `INSERT INTO paid_benchmark_cancellations (engine_identity, model, variant, rep, case_id,
          generation, executor_run_id, executor_token, status, attempts, available_at,
          created_at, updated_at)
        VALUES ('engine', 'vendor/model', '', 0, ?, 1, ?, ?, 'pending', ?, ?, ?, ?)`
      )
      .run(caseId, executorRunId, token, options.attempts ?? 0, createdAt, createdAt, createdAt);
  }

  function seedNothingLiveIntent(
    executorRunId: string,
    caseId: string,
    options: { attempts?: number; createdAt?: number } = {}
  ) {
    const createdAt = options.createdAt ?? NOW - 1_000;
    sqlite
      .prepare(
        `INSERT INTO paid_benchmark_cancellations (engine_identity, model, variant, rep, case_id,
          generation, executor_run_id, executor_token, status, attempts, available_at,
          created_at, updated_at)
        VALUES ('engine', 'vendor/model', '', 0, ?, 1, ?, 'no-live-token', 'pending', ?, ?, ?, ?)`
      )
      .run(caseId, executorRunId, options.attempts ?? 0, createdAt, createdAt, createdAt);
  }

  function runnerEnv(
    fetchImpl: (request: Request) => Promise<Response>,
    db: D1Database = trackedDb()
  ): Env {
    return {
      BENCH_DB: db,
      BENCH_RUNNER: {
        idFromName: (name: string) => name,
        get: () => ({ fetch: fetchImpl }),
      },
    } as unknown as Env;
  }

  it('delivers mixed outcomes in bounded D1 batches and keeps scope isolated cancel-batch', async () => {
    for (const [index, caseId] of ['ok-1', 'ok-2', 'retry', 'abandon', 'stale'].entries()) {
      seedLiveIntent('run-a', caseId, index + 1, { attempts: caseId === 'abandon' ? 7 : 0 });
    }
    seedNothingLiveIntent('run-a', 'nothing-live');
    seedLiveIntent('run-b', 'unrelated', 20);

    const fetched: string[] = [];
    const fetchImpl = vi.fn(async (request: Request) => {
      const body = (await request.clone().json()) as { execution: { caseId: string } };
      fetched.push(body.execution.caseId);
      if (body.execution.caseId === 'retry' || body.execution.caseId === 'abandon') {
        return new Response('container unavailable', { status: 503 });
      }
      return Response.json({ cancelled: true, state: 'killed' });
    });
    const env = runnerEnv(fetchImpl);

    const result = await deliverPaidCaseCancellations(env, {
      executorRunId: 'run-a',
      createdAfter: NOW - 2_000,
    });

    expect(result).toEqual({ delivered: 5, pending: 1 });
    expect(fetched.sort()).toEqual(['abandon', 'ok-1', 'ok-2', 'retry', 'stale']);
    expect(updateBatches).toBe(2);
    expect(updateRuns).toBe(0);
    const rows = sqlite
      .prepare(
        `SELECT case_id, status, attempts, last_error FROM paid_benchmark_cancellations
        ORDER BY case_id`
      )
      .all() as { case_id: string; status: string; attempts: number; last_error: string | null }[];
    const byCase = new Map(rows.map(row => [row.case_id, row]));
    expect(byCase.get('ok-1')).toMatchObject({ status: 'delivered', last_error: null });
    expect(byCase.get('stale')).toMatchObject({ status: 'delivered', last_error: null });
    expect(byCase.get('nothing-live')).toMatchObject({
      status: 'delivered',
      last_error: 'nothing_live',
    });
    expect(byCase.get('abandon')).toMatchObject({ status: 'delivered' });
    expect(byCase.get('abandon')?.last_error).toContain('abandoned:');
    expect(byCase.get('retry')).toMatchObject({ status: 'pending', attempts: 1 });
    expect(byCase.get('retry')?.last_error).toContain('503');
    expect(byCase.get('unrelated')).toMatchObject({
      status: 'pending',
      attempts: 0,
    });
  });

  it('caps concurrent container requests and checks the lease between waves cancel-batch', async () => {
    for (let index = 0; index < 5; index += 1) {
      seedLiveIntent('run-concurrent', `case-${index}`, index + 1);
    }
    let active = 0;
    let maxActive = 0;
    const fetchImpl = vi.fn(async () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await Promise.resolve();
      active -= 1;
      return Response.json({ cancelled: true, state: 'killed' });
    });
    let leaseChecks = 0;
    const env = runnerEnv(fetchImpl);

    const result = await deliverPaidCaseCancellations(
      env,
      { executorRunId: 'run-concurrent' },
      {
        ensureLease: async () => {
          leaseChecks += 1;
          return true;
        },
      }
    );

    expect(result).toEqual({ delivered: 5, pending: 0 });
    expect(fetchImpl).toHaveBeenCalledTimes(5);
    expect(maxActive).toBeGreaterThan(1);
    expect(maxActive).toBeLessThanOrEqual(PAID_CANCELLATION_CONCURRENCY);
    expect(leaseChecks).toBe(2);
  });

  it('stops launching cancellation waves after losing the dispatch lease cancel-batch', async () => {
    for (let index = 0; index < 5; index += 1) {
      seedLiveIntent('run-lease', `case-${index}`, index + 1);
    }
    const fetchImpl = vi.fn(async () => Response.json({ cancelled: true, state: 'killed' }));
    let leaseChecks = 0;
    const env = runnerEnv(fetchImpl);

    const result = await deliverPaidCaseCancellations(
      env,
      { executorRunId: 'run-lease' },
      {
        ensureLease: async () => {
          leaseChecks += 1;
          return leaseChecks === 1;
        },
      }
    );

    expect(result).toEqual({ delivered: PAID_CANCELLATION_CONCURRENCY, pending: 0 });
    expect(fetchImpl).toHaveBeenCalledTimes(PAID_CANCELLATION_CONCURRENCY);
    expect(
      sqlite
        .prepare("SELECT COUNT(*) AS n FROM paid_benchmark_cancellations WHERE status = 'pending'")
        .get()
    ).toEqual({ n: 1 });
  });

  it('treats a timed-out container request as a retryable deferral cancel-batch', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    vi.setSystemTime(NOW);
    try {
      seedLiveIntent('run-timeout', 'slow', 1, { createdAt: NOW });
      let started: (() => void) | undefined;
      const requestStarted = new Promise<void>(resolve => {
        started = resolve;
      });
      const fetchImpl = vi.fn(() => {
        started?.();
        return new Promise<Response>(() => {});
      });
      const env = runnerEnv(fetchImpl);

      const pending = deliverPaidCaseCancellations(
        env,
        { executorRunId: 'run-timeout' },
        { requestTimeoutMs: 100 }
      );
      await requestStarted;
      await vi.advanceTimersByTimeAsync(100);
      await expect(pending).resolves.toEqual({ delivered: 0, pending: 1 });
      expect(fetchImpl).toHaveBeenCalledTimes(1);
      const row = sqlite
        .prepare(
          `SELECT status, attempts, available_at, last_error FROM paid_benchmark_cancellations
          WHERE case_id = 'slow'`
        )
        .get() as {
        status: string;
        attempts: number;
        available_at: number;
        last_error: string | null;
      };
      expect(row).toMatchObject({ status: 'pending', attempts: 1 });
      expect(row.available_at).toBeGreaterThan(NOW);
      expect(row.last_error).toContain('timed out');
    } finally {
      vi.useRealTimers();
    }
  });
});
