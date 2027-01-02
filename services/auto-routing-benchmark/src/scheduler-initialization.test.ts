import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { applyBenchmarkMigrations, sqliteD1 } from '../test/sqlite-d1';
import { DECIDER_CASES } from './datasets/decider-cases';
import {
  COUNT_CASE_RESULTS_BY_LANE_SQL,
  MAX_RUNNING_RUNS_PER_USER_QUEUE,
  recordLaneFailures,
} from './db';
import { computeEngineIdentity, dispatchScheduler, type BenchmarkJobMessage } from './run';
import {
  acquireInitializationLease,
  finishChunk,
  scheduleRunChunks,
  startChunk,
  SCHEDULER_INIT_LEASE_MS,
} from './scheduler';

const NOW = Date.parse('2026-10-16T12:00:00.000Z');
const CRON_PERIOD_MS = 60_000;
const WORKER_WALL_MS = 15 * 60_000;
// Each D1 call advances the simulated clock, so one bounded chunk batch (a status read and
// its writes) costs half a second and a 100k-chunk run cannot initialize in one Worker
// invocation.
const D1_CALL_MS = 250;

class WallTimeExceeded extends Error {}

describe('scheduler initialization across dispatch ticks (production migrations and real SQLite)', () => {
  let sqlite: DatabaseSync;
  let setupDb: D1Database;
  let env: Env;
  let sent: BenchmarkJobMessage[];
  let tickStartedAt: number | null;
  let onD1Call: () => void;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(
      new Error('Scheduler initialization and dispatch make no network request.')
    );
    sqlite = new DatabaseSync(':memory:');
    applyBenchmarkMigrations(sqlite);
    sqlite
      .prepare('INSERT INTO benchmark_cutover (id, cutover_at) VALUES (1, ?)')
      .run('1970-01-01T00:00:00.000Z');
    setupDb = sqliteD1(sqlite);
    sent = [];
    tickStartedAt = null;
    onD1Call = () => {};
    env = {
      BENCH_DB: sqliteD1(sqlite, () => {
        if (tickStartedAt === null) return;
        vi.setSystemTime(Date.now() + D1_CALL_MS);
        if (Date.now() - tickStartedAt > WORKER_WALL_MS) throw new WallTimeExceeded();
        onD1Call();
      }),
      BENCH_QUEUE: {
        send: async (message: BenchmarkJobMessage) => {
          sent.push(message);
        },
      },
      BENCHMARK_SCHEDULER_CONFIG: '{}',
    } as unknown as Env;
  });

  afterEach(() => {
    sqlite.close();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  function insertRun(
    id: string,
    purpose: 'platform' | 'user',
    models: number,
    repetitions: number
  ) {
    sqlite
      .prepare(`
      INSERT INTO benchmark_runs (
        id, router, kind, purpose, status, started_at,
        min_accuracy, switch_cost_factor, max_concurrency, repetitions, engine_identity,
        benchmark_user_id, benchmark_org_id, admission_marker
      ) VALUES (?, 'efficient', 'decider', ?, 'running', ?, 0.7, 3, 0, ?, 'scheduler-init-test',
        'scheduler-user', 'scheduler-org', ?)
    `)
      .run(id, purpose, new Date(NOW).toISOString(), repetitions, crypto.randomUUID());
    const model = sqlite.prepare(
      "INSERT INTO run_models (run_id, model, variant, enqueued) VALUES (?, ?, '', 1)"
    );
    for (let index = 0; index < models; index++) model.run(id, `${id}/model-${index}`);
  }

  function chunkCount(runId: string): number {
    const row = sqlite
      .prepare('SELECT COUNT(*) AS n FROM scheduler_chunks WHERE run_id = ?')
      .get(runId);
    return Number(row?.n);
  }

  function initialized(runId: string): boolean {
    return sqlite.prepare('SELECT 1 FROM scheduler_runs WHERE run_id = ?').get(runId) !== undefined;
  }

  async function insertInitializedRun(id: string) {
    insertRun(id, 'platform', 1, 3);
    await scheduleRunChunks(setupDb, {
      runId: id,
      entries: [{ model: `${id}/model-0`, variant: null }],
      repetitions: 3,
      caseIds: DECIDER_CASES.map(benchCase => benchCase.id),
      chunkSize: 1,
    });
    expect(initialized(id)).toBe(true);
  }

  /**
   * One per-minute dispatch. Chunks claimed by the previous tick finish first so
   * initialized runs always have free capacity, and a tick past the Worker wall limit
   * is killed mid-flight like the platform would.
   */
  async function tick(): Promise<{ claims: BenchmarkJobMessage[]; killed: boolean; ms: number }> {
    for (const message of sent) {
      if (!message.claimId || !message.claimToken) continue;
      await startChunk(setupDb, message.claimId, message.claimToken, Date.now());
      await finishChunk(setupDb, message.claimId, message.claimToken);
    }
    sent = [];
    const startedAt = Date.now();
    tickStartedAt = startedAt;
    let killed = false;
    try {
      await dispatchScheduler(env);
    } catch (error) {
      if (!(error instanceof WallTimeExceeded)) throw error;
      killed = true;
    }
    tickStartedAt = null;
    const ms = Date.now() - startedAt;
    vi.setSystemTime(Math.max(Date.now(), startedAt + CRON_PERIOD_MS));
    return { claims: sent, killed, ms };
  }

  it('coalesces immediately while another dispatcher holds the dispatch lease', async () => {
    insertRun('busy', 'platform', 1, 1);
    await scheduleRunChunks(setupDb, {
      runId: 'busy',
      entries: [{ model: 'busy/model-0', variant: null }],
      repetitions: 1,
      caseIds: DECIDER_CASES.map(benchCase => benchCase.id),
      chunkSize: 1,
    });
    sqlite
      .prepare(
        `INSERT INTO scheduler_dispatch_lock (id, token, lease_until) VALUES (1, ?, ?)
        ON CONFLICT (id) DO UPDATE SET token = excluded.token, lease_until = excluded.lease_until`
      )
      .run('other-pass', Date.now() + 10_000);
    let queries = 0;
    const db = env.BENCH_DB;
    const counting = {
      prepare(sql: string) {
        queries += 1;
        return db.prepare(sql);
      },
      batch(statements: D1PreparedStatement[]) {
        queries += 1;
        return db.batch(statements);
      },
      exec(sql: string) {
        queries += 1;
        return db.exec(sql);
      },
    } as D1Database;

    await dispatchScheduler({ ...env, BENCH_DB: counting } as Env);

    expect(queries).toBe(1);
    expect(sent).toEqual([]);
    expect(chunkCount('busy')).toBe(DECIDER_CASES.length);
  });

  it('settles failed-lane tails without completing a run that still has runnable work', async () => {
    insertRun('settled', 'platform', 2, 1);
    insertRun('busy', 'platform', 1, 1);
    for (const id of ['settled', 'busy']) {
      await scheduleRunChunks(setupDb, {
        runId: id,
        entries: [{ model: `${id}/model-0`, variant: null }],
        repetitions: 1,
        caseIds: DECIDER_CASES.map(benchCase => benchCase.id),
        chunkSize: 1,
      });
      sqlite
        .prepare(`INSERT INTO benchmark_profiles (
          router, model, variant, engine_identity, repetitions, status, run_id, requested_at, updated_at
        ) VALUES ('efficient', ?, '', 'scheduler-init-test', 1, 'running', ?, ?, ?)`)
        .run(`${id}/model-0`, id, new Date(NOW).toISOString(), new Date(NOW).toISOString());
    }
    sqlite
      .prepare(`INSERT INTO run_lane_failures (run_id, model, variant, rep, chunk, shard, failed_at)
        VALUES ('settled', 'settled/model-0', '', 0, 0, 0, ?)`)
      .run(new Date(NOW).toISOString());
    sqlite
      .prepare(`INSERT INTO benchmark_profiles (
        router, model, variant, engine_identity, repetitions, status, run_id, requested_at, updated_at
      ) VALUES ('efficient', 'settled/model-1', '', 'scheduler-init-test', 1, 'running', 'settled', ?, ?)`)
      .run(new Date(NOW).toISOString(), new Date(NOW).toISOString());
    const result = sqlite.prepare(`INSERT INTO case_results (
      run_id, model, variant, case_id, route_key, score, latency_ms, cost_usd, rep, exit_code
    ) VALUES ('settled', 'settled/model-1', '', ?, ?, 1, 100, 0, 0, 0)`);
    for (const benchCase of DECIDER_CASES) {
      result.run(benchCase.id, `${benchCase.taskType}/${benchCase.subtaskType}`);
    }
    sqlite
      .prepare(`UPDATE scheduler_chunks SET status = 'active', slot = 0, lease_until = ?
        WHERE run_id = 'settled' AND chunk = 0`)
      .run(NOW + 60_000);
    await dispatchScheduler(env);
    expect(sqlite.prepare("SELECT status FROM benchmark_runs WHERE id = 'settled'").get()).toEqual({
      status: 'running',
    });
    sqlite
      .prepare(`UPDATE scheduler_chunks SET status = 'failed', slot = NULL, lease_until = 0
        WHERE run_id = 'settled' AND chunk = 0`)
      .run();

    await dispatchScheduler(env);

    expect(sqlite.prepare("SELECT status FROM benchmark_runs WHERE id = 'settled'").get()).toEqual({
      status: 'completed',
    });
    expect(
      sqlite
        .prepare(
          "SELECT model, status FROM benchmark_profiles WHERE run_id = 'settled' ORDER BY model"
        )
        .all()
    ).toEqual([
      { model: 'settled/model-0', status: 'failed' },
      { model: 'settled/model-1', status: 'ready' },
    ]);
    expect(sqlite.prepare("SELECT status FROM benchmark_runs WHERE id = 'busy'").get()).toEqual({
      status: 'running',
    });
    expect(sent.some(message => message.runId === 'busy')).toBe(true);
    expect(sent.some(message => message.runId === 'settled')).toBe(false);
  });

  it.each(['benchmark_user_id', 'benchmark_org_id'])(
    'fails a run without %s and releases its profiles without blocking a sibling',
    async column => {
      insertRun('invalid', 'platform', 1, 1);
      insertRun('healthy', 'platform', 1, 1);
      sqlite.prepare(`UPDATE benchmark_runs SET ${column} = NULL WHERE id = 'invalid'`).run();
      sqlite
        .prepare(`INSERT INTO benchmark_profiles (
      router, model, variant, engine_identity, repetitions, status, run_id, requested_at, updated_at
    ) VALUES ('efficient', 'invalid/model-0', '', 'scheduler-init-test', 1, 'running', 'invalid', ?, ?)`)
        .run(new Date(NOW).toISOString(), new Date(NOW).toISOString());

      const result = await tick();

      expect(
        sqlite.prepare("SELECT status FROM benchmark_runs WHERE id = 'invalid'").get()
      ).toEqual({ status: 'failed' });
      expect(
        sqlite.prepare("SELECT status FROM benchmark_profiles WHERE run_id = 'invalid'").get()
      ).toEqual({ status: 'failed' });
      expect(chunkCount('invalid')).toBe(0);
      expect(initialized('healthy')).toBe(true);
      expect(result.claims.some(claim => claim.runId === 'healthy')).toBe(true);
    }
  );

  it('schedules no entry of a run until every entry has reused its prior results', async () => {
    // More than one reuse batch so the first batch commits before the second fails.
    const models = Array.from(
      { length: 31 },
      (_, index) => `shared/model-${String(index).padStart(2, '0')}`
    );
    const reusedCaseIds = DECIDER_CASES.slice(0, 3).map(benchCase => benchCase.id);
    const run = sqlite.prepare(`
      INSERT INTO benchmark_runs (
        id, router, kind, purpose, status, started_at,
        min_accuracy, switch_cost_factor, max_concurrency, repetitions, engine_identity,
        benchmark_user_id, benchmark_org_id, admission_marker
      ) VALUES (?, 'efficient', 'decider', 'platform', ?, ?, 0.7, 3, 0, 1, 'scheduler-init-test',
        'scheduler-user', 'scheduler-org', ?)
    `);
    run.run('prior', 'completed', new Date(NOW - 86400_000).toISOString(), crypto.randomUUID());
    run.run('fresh', 'running', new Date(NOW).toISOString(), crypto.randomUUID());
    const runModel = sqlite.prepare(
      "INSERT INTO run_models (run_id, model, variant, enqueued) VALUES ('fresh', ?, '', 1)"
    );
    const priorCase = sqlite.prepare(`
      INSERT INTO case_results (
        run_id, model, variant, case_id, score, latency_ms, rep, timed_out, exit_code, prompt_revision
      ) VALUES ('prior', ?, '', ?, 1, 10, 0, 0, 0, 2)
    `);
    for (const model of models) {
      runModel.run(model);
      for (const caseId of reusedCaseIds) priorCase.run(model, caseId);
    }
    const reusedCount = () =>
      Number(
        sqlite.prepare("SELECT COUNT(*) AS n FROM case_results WHERE run_id = 'fresh'").get()?.n
      );
    // Reuse commits thirty entries per batch; the second batch fails the way D1 overload did.
    sqlite.exec(`
      CREATE TEMP TRIGGER reuse_overload BEFORE INSERT ON case_results
      WHEN NEW.run_id = 'fresh' AND NEW.model = 'shared/model-30'
      BEGIN SELECT RAISE(ABORT, 'D1 DB is overloaded'); END
    `);
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    const failedPass = await tick();

    expect(reusedCount()).toBe(30 * reusedCaseIds.length);
    expect(chunkCount('fresh')).toBe(0);
    expect(failedPass.claims.filter(claim => claim.runId === 'fresh')).toEqual([]);
    expect(sqlite.prepare("SELECT status FROM benchmark_runs WHERE id = 'fresh'").get()).toEqual({
      status: 'running',
    });

    sqlite.exec('DROP TRIGGER reuse_overload');
    const claims: BenchmarkJobMessage[] = [];
    for (let pass = 0; pass < 5 && !initialized('fresh'); pass++) {
      claims.push(...(await tick()).claims);
    }

    expect(initialized('fresh')).toBe(true);
    expect(reusedCount()).toBe(models.length * reusedCaseIds.length);
    expect(
      sqlite
        .prepare(`
        SELECT chunk.status FROM scheduler_chunks AS chunk
        WHERE chunk.run_id = 'fresh' AND EXISTS (
          SELECT 1 FROM case_results AS result
          WHERE result.run_id = chunk.run_id AND result.model = chunk.model
            AND result.variant = chunk.variant AND result.rep = chunk.rep
            AND result.case_id = json_extract(chunk.case_ids, '$[0]'))
      `)
        .all()
    ).toEqual(Array(models.length * reusedCaseIds.length).fill({ status: 'completed' }));
    const claimedCaseIds = claims
      .filter(claim => claim.runId === 'fresh')
      .map(claim => {
        const chunk = sqlite
          .prepare('SELECT case_ids FROM scheduler_chunks WHERE id = ?')
          .get(claim.claimId ?? '');
        return String(chunk?.case_ids);
      });
    expect(claimedCaseIds.length).toBeGreaterThan(0);
    for (const caseIds of claimedCaseIds) {
      expect(reusedCaseIds.some(caseId => caseIds.includes(caseId))).toBe(false);
    }
  });

  it('initializes a 100k-chunk run over bounded ticks while another run is claimed every tick', async () => {
    const entries = 58;
    const repetitions = 3;
    const total = entries * repetitions * DECIDER_CASES.length;
    // A 20s budget at a quarter second per D1 call writes many bounded batches a tick, so
    // the 100k-chunk run spans several ticks without exceeding the Worker wall limit.
    const maxTicks = 60;
    const minNewChunksPerTick = 1_500;
    await insertInitializedRun('steady');
    insertRun('large', 'platform', entries, repetitions);

    let previous = 0;
    let ticks = 0;
    let finalClaims: BenchmarkJobMessage[] = [];
    while (!initialized('large')) {
      ticks++;
      expect(ticks, 'ticks to initialize the large run').toBeLessThanOrEqual(maxTicks);
      const { claims, killed, ms } = await tick();
      const materialized = chunkCount('large');
      expect(
        claims.filter(claim => claim.runId === 'steady').length,
        `steady claims on tick ${ticks}`
      ).toBeGreaterThan(0);
      expect(killed, `tick ${ticks} hit the Worker wall limit`).toBe(false);
      expect(ms, `tick ${ticks} simulated duration`).toBeLessThan(CRON_PERIOD_MS);
      expect(materialized, `chunks after tick ${ticks}`).toBeGreaterThan(previous);
      if (!initialized('large')) {
        expect(materialized - previous, `new chunks on tick ${ticks}`).toBeGreaterThanOrEqual(
          minNewChunksPerTick
        );
      }
      previous = materialized;
      finalClaims = claims;
    }

    expect(chunkCount('large')).toBe(total);
    expect(
      sqlite
        .prepare(`
        SELECT COUNT(*) AS lanes, MIN(written) AS fewest, MAX(written) AS most,
          MIN(last) AS lowest_last, MAX(last) AS highest_last
        FROM (
          SELECT COUNT(*) AS written, MAX(chunk) AS last FROM scheduler_chunks
          WHERE run_id = 'large' GROUP BY model, variant, rep
        )
      `)
        .get()
    ).toEqual({
      lanes: entries * repetitions,
      fewest: DECIDER_CASES.length,
      most: DECIDER_CASES.length,
      lowest_last: DECIDER_CASES.length - 1,
      highest_last: DECIDER_CASES.length - 1,
    });
    expect(finalClaims.some(claim => claim.runId === 'large')).toBe(true);
  }, 120_000);

  it('claims while another pass holds the initialization lease and initializes after it expires', async () => {
    await insertInitializedRun('steady');
    insertRun('waiting', 'platform', 1, 1);
    expect(await acquireInitializationLease(setupDb, 'other-pass', Date.now())).toBe(true);

    const held = await tick();
    expect(held.claims.filter(claim => claim.runId === 'steady').length).toBeGreaterThan(0);
    expect(chunkCount('waiting')).toBe(0);

    vi.setSystemTime(NOW + SCHEDULER_INIT_LEASE_MS);
    const released = await tick();
    expect(initialized('waiting')).toBe(true);
    expect(chunkCount('waiting')).toBe(DECIDER_CASES.length);
    expect(released.claims.some(claim => claim.runId === 'waiting')).toBe(true);
  });

  it('stops materializing a run that stops running mid-pass and in later ticks', async () => {
    insertRun('abandoned', 'platform', 8, 1);
    const stopAfter = 500;
    onD1Call = () => {
      if (chunkCount('abandoned') >= stopAfter) {
        sqlite.prepare("UPDATE benchmark_runs SET status = 'failed' WHERE id = 'abandoned'").run();
      }
    };
    await tick();
    const materialized = chunkCount('abandoned');
    expect(materialized).toBeGreaterThanOrEqual(stopAfter);
    expect(materialized).toBeLessThan(stopAfter + 100);

    await tick();
    expect(chunkCount('abandoned')).toBe(materialized);
    expect(initialized('abandoned')).toBe(false);
  });

  it('finalizes a run whose only pending chunks belong to a dead-lettered lane', async () => {
    insertRun('dead-lane', 'platform', 2, 1);
    const [dead, live] = ['dead-lane/model-0', 'dead-lane/model-1'];
    const caseIds = DECIDER_CASES.map(benchCase => benchCase.id);
    await scheduleRunChunks(setupDb, {
      runId: 'dead-lane',
      entries: [dead, live].map(model => ({ model, variant: null })),
      repetitions: 1,
      caseIds,
      chunkSize: 1,
    });
    const profile = sqlite.prepare(`
      INSERT INTO benchmark_profiles
        (model, variant, engine_identity, repetitions, status, run_id, requested_at, updated_at)
      VALUES (?, '', 'scheduler-init-test', 1, 'running', 'dead-lane', ?, ?)
    `);
    for (const model of [dead, live]) {
      profile.run(model, new Date(NOW).toISOString(), new Date(NOW).toISOString());
    }
    const result = sqlite.prepare(`
      INSERT INTO case_results (run_id, model, variant, case_id, score, latency_ms, rep)
      VALUES ('dead-lane', ?, '', ?, 1, 100, 0)
    `);
    for (const caseId of caseIds) result.run(live, caseId);
    sqlite.prepare("UPDATE scheduler_chunks SET status = 'completed' WHERE model = ?").run(live);
    sqlite
      .prepare(`INSERT INTO run_lane_failures (run_id, model, variant, rep, chunk, shard, failed_at)
        VALUES ('dead-lane', ?, '', 0, 0, 0, ?)`)
      .run(dead, new Date(NOW).toISOString());

    await dispatchScheduler(env);

    expect(
      sqlite.prepare("SELECT status FROM benchmark_runs WHERE id = 'dead-lane'").get()
    ).toEqual({ status: 'completed' });
    expect(
      sqlite
        .prepare(
          "SELECT model, status FROM benchmark_profiles WHERE run_id = 'dead-lane' ORDER BY model"
        )
        .all()
    ).toEqual([
      { model: dead, status: 'failed' },
      { model: live, status: 'ready' },
    ]);
  });

  it('finalizes every settled run of the four queues in one dispatch pass', async () => {
    const runIds = Array.from(
      { length: MAX_RUNNING_RUNS_PER_USER_QUEUE * 4 },
      (_, index) => `settled-${String(index).padStart(2, '0')}`
    );
    for (const runId of runIds) {
      insertRun(runId, 'platform', 1, 1);
      await scheduleRunChunks(setupDb, {
        runId,
        entries: [{ model: `${runId}/model-0`, variant: null }],
        repetitions: 1,
        caseIds: DECIDER_CASES.map(benchCase => benchCase.id),
        chunkSize: 1,
      });
      sqlite
        .prepare(`INSERT INTO run_lane_failures (run_id, model, variant, rep, chunk, shard, failed_at)
          VALUES (?, ?, '', 0, 0, 0, ?)`)
        .run(runId, `${runId}/model-0`, new Date(NOW).toISOString());
    }

    await dispatchScheduler(env);

    expect(
      sqlite.prepare("SELECT COUNT(*) AS n FROM benchmark_runs WHERE status = 'completed'").get()
    ).toEqual({ n: runIds.length });
  }, 30_000);
});

describe('scheduler recovery batches (recovery-batch)', () => {
  let sqlite: DatabaseSync;
  let baseDb: D1Database;
  let env: Env;
  const NOW = Date.parse('2026-10-16T12:00:00.000Z');

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(
      new Error('Recovery dispatch makes no network request.')
    );
    sqlite = new DatabaseSync(':memory:');
    applyBenchmarkMigrations(sqlite);
    sqlite
      .prepare('INSERT INTO benchmark_cutover (id, cutover_at) VALUES (1, ?)')
      .run('1970-01-01T00:00:00.000Z');
    baseDb = sqliteD1(sqlite);
    env = {
      BENCH_DB: baseDb,
      BENCH_QUEUE: { send: async () => {} },
      BENCHMARK_SCHEDULER_CONFIG: '{}',
    } as unknown as Env;
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    sqlite.close();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  function insertRun(id: string) {
    sqlite
      .prepare(`
      INSERT INTO benchmark_runs (
        id, router, kind, purpose, status, started_at,
        min_accuracy, switch_cost_factor, max_concurrency, repetitions, engine_identity,
        benchmark_user_id, benchmark_org_id, admission_marker
      ) VALUES (?, 'efficient', 'decider', 'platform', 'running', ?, 0.7, 3, 0, 1,
        'scheduler-init-test', 'scheduler-user', 'scheduler-org', ?)
    `)
      .run(id, new Date(NOW).toISOString(), crypto.randomUUID());
    sqlite
      .prepare("INSERT INTO run_models (run_id, model, variant, enqueued) VALUES (?, ?, '', 1)")
      .run(id, `${id}/model-0`);
  }

  function trackedDatabase(db: D1Database) {
    const state = {
      laneFailureBatches: 0,
      laneFailureRuns: 0,
      settlementReads: 0,
    };
    const originals = new WeakMap<D1PreparedStatement, D1PreparedStatement>();
    const sqlByStatement = new WeakMap<D1PreparedStatement, string>();
    const isLaneFailureInsert = (sql: string) => /insert\s+into\s+"run_lane_failures"/i.test(sql);
    const wrap = (statement: D1PreparedStatement, sql: string): D1PreparedStatement => {
      sqlByStatement.set(statement, sql);
      const wrapped = {
        bind(...values: Parameters<D1PreparedStatement['bind']>) {
          return wrap(statement.bind(...values), sql);
        },
        async run(...args: Parameters<D1PreparedStatement['run']>) {
          if (isLaneFailureInsert(sql)) state.laneFailureRuns += 1;
          return statement.run(...args);
        },
        all: (...args: Parameters<D1PreparedStatement['all']>) => statement.all(...args),
        first: (...args: Parameters<D1PreparedStatement['first']>) => statement.first(...args),
        raw: (...args: Parameters<D1PreparedStatement['raw']>) => statement.raw(...args),
      } as unknown as D1PreparedStatement;
      originals.set(wrapped, statement);
      return wrapped;
    };
    const tracked = {
      prepare(sql: string) {
        return wrap(db.prepare(sql), sql);
      },
      async batch(statements: D1PreparedStatement[]) {
        const unwrapped = statements.map(statement => originals.get(statement) ?? statement);
        const sqls = unwrapped.map(statement => sqlByStatement.get(statement) ?? '');
        if (sqls.some(isLaneFailureInsert)) state.laneFailureBatches += 1;
        if (sqls.includes(COUNT_CASE_RESULTS_BY_LANE_SQL)) state.settlementReads += 1;
        return db.batch(unwrapped);
      },
      exec(sql: string) {
        return db.exec(sql);
      },
    } as D1Database;
    return { db: tracked, state };
  }

  function pendingPayload() {
    return JSON.stringify({
      result: {
        text: 'answer',
        costUsd: null,
        latencyMs: 1,
        exitCode: 0,
        eventCount: 0,
        lastEventTypes: [],
        timedOut: false,
      },
      retried: false,
    });
  }

  it('batches lane failures and recovery sends in bounded queue slices and recovers durably', async () => {
    insertRun('recover-queue');
    await scheduleRunChunks(baseDb, {
      runId: 'recover-queue',
      entries: [{ model: 'recover-queue/model-0', variant: null }],
      repetitions: 1,
      caseIds: DECIDER_CASES.map(benchCase => benchCase.id),
      chunkSize: 90,
    });
    sqlite
      .prepare(
        "UPDATE scheduler_chunks SET status = 'failed', slot = NULL, token = NULL, lease_until = 0 WHERE run_id = 'recover-queue'"
      )
      .run();
    const insertPending = sqlite.prepare(
      `INSERT INTO pending_decider_outputs (run_id, model, variant, case_id, rep, payload)
      VALUES ('recover-queue', 'recover-queue/model-0', '', ?, 0, ?)`
    );
    for (const benchCase of DECIDER_CASES) insertPending.run(benchCase.id, pendingPayload());
    const alreadyGraded = DECIDER_CASES[0]!;
    sqlite
      .prepare(
        `INSERT INTO case_results (run_id, model, variant, case_id, score, latency_ms, rep,
          timed_out, exit_code)
        VALUES ('recover-queue', 'recover-queue/model-0', '', ?, 1, 10, 0, 0, 0)`
      )
      .run(alreadyGraded.id);

    const tracked = trackedDatabase(baseDb);
    const sentBatches: BenchmarkJobMessage[][] = [];
    const sentSingle: BenchmarkJobMessage[] = [];
    const queueEnv = {
      ...env,
      BENCH_DB: tracked.db,
      BENCH_QUEUE: {
        send: async (message: BenchmarkJobMessage) => {
          sentSingle.push(message);
        },
        sendBatch: async (messages: { body: BenchmarkJobMessage }[]) => {
          sentBatches.push(messages.map(message => message.body));
        },
      },
    } as unknown as Env;

    await dispatchScheduler(queueEnv);

    const laneFailures = sqlite
      .prepare(
        `SELECT model, variant, rep, chunk, shard, failure_class FROM run_lane_failures
        WHERE run_id = 'recover-queue' ORDER BY chunk`
      )
      .all() as {
      model: string;
      variant: string;
      rep: number;
      chunk: number;
      shard: number;
      failure_class: string;
    }[];
    const expectedChunkCount = Math.ceil(DECIDER_CASES.length / 90);
    expect(laneFailures).toEqual(
      Array.from({ length: expectedChunkCount }, (_, chunk) => ({
        model: 'recover-queue/model-0',
        variant: '',
        rep: 0,
        chunk,
        shard: 0,
        failure_class: 'unknown',
      }))
    );
    expect(tracked.state.laneFailureBatches).toBe(1);
    expect(tracked.state.laneFailureRuns).toBe(0);

    expect(sentSingle).toEqual([]);
    const expectedRecoveryCount = DECIDER_CASES.length - 1;
    const expectedBatchSizes = Array.from(
      { length: Math.ceil(expectedRecoveryCount / 100) },
      (_, index) => Math.min(100, expectedRecoveryCount - index * 100)
    );
    expect(sentBatches).toHaveLength(expectedBatchSizes.length);
    expect(sentBatches.map(batch => batch.length)).toEqual(expectedBatchSizes);
    const sentCaseIds = sentBatches.flat().flatMap(message => message.caseIds ?? []);
    expect(sentCaseIds).toHaveLength(DECIDER_CASES.length - 1);
    expect(sentCaseIds).not.toContain(alreadyGraded.id);
    expect(new Set(sentCaseIds).size).toBe(DECIDER_CASES.length - 1);
    for (const message of sentBatches.flat()) {
      expect(message).toMatchObject({
        runId: 'recover-queue',
        kind: 'decider',
        model: 'recover-queue/model-0',
        recoverOutput: true,
      });
    }
    // Durable output is not deleted by queueing; the recovery consumer owns it.
    expect(
      sqlite
        .prepare("SELECT COUNT(*) AS n FROM pending_decider_outputs WHERE run_id = 'recover-queue'")
        .get()
    ).toEqual({ n: DECIDER_CASES.length });

    // Re-recording the same lane failures is idempotent.
    await recordLaneFailures(
      tracked.db,
      Array.from({ length: expectedChunkCount }, (_, chunk) => ({
        runId: 'recover-queue',
        model: 'recover-queue/model-0',
        variant: '',
        rep: 0,
        chunk,
        shard: 0,
        failureClass: 'unknown' as const,
      }))
    );
    expect(
      sqlite
        .prepare("SELECT COUNT(*) AS n FROM run_lane_failures WHERE run_id = 'recover-queue'")
        .get()
    ).toEqual({ n: expectedChunkCount });

    // Once the recovered outputs are graded, the next pass settles the run.
    sqlite.prepare("DELETE FROM pending_decider_outputs WHERE run_id = 'recover-queue'").run();
    const insertResult = sqlite.prepare(
      `INSERT OR REPLACE INTO case_results (run_id, model, variant, case_id, score, latency_ms, rep,
        timed_out, exit_code)
      VALUES ('recover-queue', 'recover-queue/model-0', '', ?, 1, 10, 0, 0, 0)`
    );
    sqlite.prepare("DELETE FROM case_results WHERE run_id = 'recover-queue'").run();
    for (const benchCase of DECIDER_CASES) insertResult.run(benchCase.id);
    await dispatchScheduler(queueEnv);
    expect(
      sqlite.prepare("SELECT status FROM benchmark_runs WHERE id = 'recover-queue'").get()
    ).toEqual({ status: 'completed' });
  });

  it('settles each recovered run at most once per dispatch pass recovery-batch', async () => {
    insertRun('recover-settle');
    await scheduleRunChunks(baseDb, {
      runId: 'recover-settle',
      entries: [{ model: 'recover-settle/model-0', variant: null }],
      repetitions: 1,
      caseIds: ['case-a', 'case-b'],
      chunkSize: 1,
    });
    sqlite
      .prepare(
        "UPDATE scheduler_chunks SET status = 'failed', slot = NULL, token = NULL, lease_until = 0 WHERE run_id = 'recover-settle'"
      )
      .run();
    // A durable output keeps the run open after settlement, so the settled-run sweep would
    // reach it again in the same pass unless the recovered run is deduplicated.
    sqlite
      .prepare(
        `INSERT INTO pending_decider_outputs (run_id, model, variant, case_id, rep, payload)
        VALUES ('recover-settle', 'recover-settle/model-0', '', 'case-a', 0, ?)`
      )
      .run(pendingPayload());
    sqlite
      .prepare(
        `INSERT INTO benchmark_case_runs (engine_identity, model, variant, rep, case_id, status,
          generation, executor_run_id, executor_token, result_usable, created_at, updated_at,
          started_at)
        VALUES (?, 'recover-settle/model-0', '', 0, 'case-a', 'running', 1, 'recover-settle',
          'token-a', 0, ?, ?, ?)`
      )
      .run(
        computeEngineIdentity('decider', 'efficient'),
        new Date(NOW).toISOString(),
        new Date(NOW).toISOString(),
        new Date(NOW).toISOString()
      );

    const tracked = trackedDatabase(baseDb);
    const queueEnv = {
      ...env,
      BENCH_DB: tracked.db,
      BENCH_QUEUE: { send: async () => {}, sendBatch: async () => {} },
    } as unknown as Env;

    await dispatchScheduler(queueEnv);

    expect(
      sqlite.prepare("SELECT status FROM benchmark_runs WHERE id = 'recover-settle'").get()
    ).toEqual({ status: 'running' });
    expect(
      sqlite
        .prepare(
          "SELECT COUNT(*) AS n FROM pending_decider_outputs WHERE run_id = 'recover-settle'"
        )
        .get()
    ).toEqual({ n: 1 });
    expect(tracked.state.laneFailureBatches).toBe(1);
    expect(tracked.state.settlementReads).toBe(1);
  });
});
