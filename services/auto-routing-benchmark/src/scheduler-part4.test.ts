import type { DatabaseSync } from 'node:sqlite';
import { describe, expect, it, vi } from 'vitest';
import { sqliteD1 } from '../test/sqlite-d1';
import { markStaleRunsFailed } from './db';
import {
  beginPaidCase,
  deferChunk,
  finishChunk,
  hasUnsettledChunks,
  listSettledSchedulerRuns,
  markSettledRunInitialized,
  recoverChunks,
  scheduleRunChunks,
  schedulerConfig,
  startChunk,
  SCHEDULER_ACTIVE_LEASE_MS,
  SCHEDULER_MAX_PLATFORM_ATTEMPTS,
  SCHEDULER_MATERIALIZED_PAGE_SIZE,
  SCHEDULER_MATERIALIZE_BATCH,
  SCHEDULER_INIT_BUDGET_MS,
  SCHEDULER_PRUNE_CHUNKS_SQL,
  SCHEDULER_PRUNE_EXECUTIONS_SQL,
  SCHEDULER_PRUNE_MARKERS_SQL,
  SCHEDULER_SETTLED_RUNS_SQL,
  SCHEDULER_UNRECORDED_FAILED_CHUNKS_SQL,
  SCHEDULER_UNSETTLED_SQL,
} from './scheduler';
import {
  NOW,
  insertRun,
  storedChunks,
  claimMany,
  recordingD1,
  explainPlan,
  paidCase,
  independentEntries,
  useSchedulerSqliteLifecycle,
} from './scheduler.helpers';

describe('scheduler (production migrations and real SQLite)', () => {
  let sqlite: DatabaseSync;
  let db: D1Database;

  useSchedulerSqliteLifecycle((nextSqlite, nextDb) => {
    sqlite = nextSqlite;
    db = nextDb;
  });

  it('prunes day-old terminal scheduler state without deleting reusable measurements or outputs', async () => {
    for (const [runId, age] of [
      ['old', 2 * 86400_000],
      ['recent', 3600_000],
    ] as const) {
      insertRun(sqlite, runId);
      await scheduleRunChunks(db, {
        runId,
        entries: independentEntries(1),
        repetitions: 1,
        caseIds: ['case'],
        chunkSize: 1,
      });
      const [claim] = await claimMany(db, schedulerConfig(), 1, runId);
      if (!claim) throw new Error('Expected claim');
      await startChunk(db, claim.id, claim.token, NOW);
      await beginPaidCase(db, paidCase(claim, 'case'));
      await finishChunk(db, claim.id, claim.token);
      sqlite
        .prepare(`INSERT INTO case_results (run_id, model, variant, case_id, score, latency_ms, rep, timed_out)
        VALUES (?, ?, '', 'measured', 1, 12, 0, 0)`)
        .run(runId, claim.model);
      sqlite
        .prepare(`INSERT INTO pending_decider_outputs (run_id, model, variant, case_id, rep, payload)
        VALUES (?, ?, '', 'ungraded', 0, '{}')`)
        .run(runId, claim.model);
      sqlite
        .prepare("UPDATE benchmark_runs SET status = 'completed', completed_at = ? WHERE id = ?")
        .run(new Date(NOW - age).toISOString(), runId);
    }
    await recoverChunks(db, NOW);
    expect(storedChunks(sqlite).map(row => row.run_id)).toEqual(['recent']);
    expect(sqlite.prepare('SELECT run_id FROM scheduler_executions').all()).toEqual([
      { run_id: 'recent' },
    ]);
    expect(sqlite.prepare('SELECT run_id FROM scheduler_runs').all()).toEqual([
      { run_id: 'recent' },
    ]);
    expect(sqlite.prepare('SELECT COUNT(*) AS n FROM case_results').get()?.n).toBe(2);
    expect(sqlite.prepare('SELECT COUNT(*) AS n FROM pending_decider_outputs').get()?.n).toBe(2);
  });

  it('prunes the chunks of a terminal run that stopped before its scheduler marker', async () => {
    const insertChunk = sqlite.prepare(`
      INSERT INTO scheduler_chunks (id, run_id, model, variant, providers, rep, chunk, case_ids, status)
      VALUES (?, ?, 'unmarked/model', '', '[]', 0, ?, '["case"]', ?)`);
    for (const [runId, status, completedAt] of [
      ['unmarked-old', 'failed', new Date(NOW - 2 * 86400_000).toISOString()],
      ['unmarked-recent', 'failed', new Date(NOW - 3600_000).toISOString()],
      ['unmarked-running', 'running', null],
    ] as const) {
      insertRun(sqlite, runId);
      sqlite
        .prepare('UPDATE benchmark_runs SET status = ?, completed_at = ? WHERE id = ?')
        .run(status, completedAt, runId);
      for (const [chunk, chunkStatus] of ['completed', 'failed', 'pending'].entries()) {
        insertChunk.run(JSON.stringify([runId, chunk]), runId, chunk, chunkStatus);
      }
    }

    await recoverChunks(db, NOW);

    expect(storedChunks(sqlite).map(row => [row.run_id, row.status])).toEqual([
      ['unmarked-recent', 'completed'],
      ['unmarked-recent', 'failed'],
      ['unmarked-recent', 'completed'],
      ['unmarked-running', 'completed'],
      ['unmarked-running', 'failed'],
      ['unmarked-running', 'pending'],
    ]);
  });

  it('prunes a markerless run the stale sweep failed without a completion time', async () => {
    const insertChunk = sqlite.prepare(`
      INSERT INTO scheduler_chunks (id, run_id, model, variant, providers, rep, chunk, case_ids, status)
      VALUES (?, ?, 'stale/model', '', '[]', 0, ?, '["case"]', ?)`);
    for (const [runId, startedAgo, purpose] of [
      ['stale-day-old', 2 * 86400_000, 'platform'],
      ['stale-hours-old', 7 * 3600_000, 'user'],
    ] as const) {
      insertRun(sqlite, runId, { purpose });
      sqlite
        .prepare('UPDATE benchmark_runs SET started_at = ? WHERE id = ?')
        .run(new Date(NOW - startedAgo).toISOString(), runId);
      for (const [chunk, chunkStatus] of ['completed', 'failed', 'pending'].entries()) {
        insertChunk.run(JSON.stringify([runId, chunk]), runId, chunk, chunkStatus);
      }
    }
    await markStaleRunsFailed(db, new Date(NOW - 6 * 3600_000).toISOString());
    expect(
      sqlite.prepare('SELECT id, status, completed_at FROM benchmark_runs ORDER BY id').all()
    ).toEqual([
      { id: 'stale-day-old', status: 'failed', completed_at: null },
      { id: 'stale-hours-old', status: 'failed', completed_at: null },
    ]);

    await recoverChunks(db, NOW);

    expect(storedChunks(sqlite).map(row => [row.run_id, row.status])).toEqual([
      ['stale-hours-old', 'completed'],
      ['stale-hours-old', 'failed'],
      ['stale-hours-old', 'completed'],
    ]);
  });

  it('finds every failed chunk of an unrecorded failed lane only for running runs', () => {
    insertRun(sqlite, 'running-run');
    insertRun(sqlite, 'done-run');
    sqlite.prepare("UPDATE benchmark_runs SET status = 'completed' WHERE id = 'done-run'").run();
    const insertChunk = sqlite.prepare(`
      INSERT INTO scheduler_chunks (id, run_id, model, variant, providers, rep, chunk, case_ids, status)
      VALUES (?, ?, ?, ?, '[]', 0, ?, '["case"]', 'failed')`);
    insertChunk.run('a-1', 'running-run', 'lane/a', '', 0);
    insertChunk.run('a-2', 'running-run', 'lane/a', '', 1);
    insertChunk.run('b-1', 'running-run', 'lane/b', '', 0);
    insertChunk.run('c-1', 'done-run', 'lane/c', '', 0);
    sqlite
      .prepare(`INSERT INTO run_lane_failures (run_id, model, variant, rep, chunk, shard, failed_at)
        VALUES ('running-run', 'lane/b', '', 0, 0, 0, ?)`)
      .run(new Date(NOW).toISOString());

    const rows = sqlite.prepare(SCHEDULER_UNRECORDED_FAILED_CHUNKS_SQL).all() as Array<{
      id: string;
    }>;
    expect(rows.map(row => row.id).sort()).toEqual(['a-1', 'a-2']);
  });

  it('walks unrecorded failed lanes across variants, models and running runs', () => {
    insertRun(sqlite, 'run-a');
    insertRun(sqlite, 'run-b');
    insertRun(sqlite, 'run-done');
    sqlite.prepare("UPDATE benchmark_runs SET status = 'completed' WHERE id = 'run-done'").run();
    const insertChunk = sqlite.prepare(`
      INSERT INTO scheduler_chunks (id, run_id, model, variant, providers, rep, chunk, case_ids, status)
      VALUES (?, ?, ?, ?, '[]', ?, ?, '["case"]', 'failed')`);
    insertChunk.run('a-m1-r0-c0', 'run-a', 'm/1', '', 0, 0);
    insertChunk.run('a-m1-r0-c1', 'run-a', 'm/1', '', 0, 1);
    insertChunk.run('a-m1-r1-c0', 'run-a', 'm/1', '', 1, 0);
    insertChunk.run('a-m1-high-r0', 'run-a', 'm/1', 'high', 0, 0);
    insertChunk.run('a-m2-r0', 'run-a', 'm/2', '', 0, 0);
    insertChunk.run('b-m1-r0', 'run-b', 'm/1', '', 0, 0);
    insertChunk.run('done-m1-r0', 'run-done', 'm/1', '', 0, 0);
    sqlite
      .prepare(`INSERT INTO run_lane_failures (run_id, model, variant, rep, chunk, shard, failed_at)
        VALUES ('run-a', 'm/2', '', 0, 0, 0, ?)`)
      .run(new Date(NOW).toISOString());

    const rows = sqlite.prepare(SCHEDULER_UNRECORDED_FAILED_CHUNKS_SQL).all() as Array<{
      id: string;
    }>;
    expect(rows.map(row => row.id).sort()).toEqual([
      'a-m1-high-r0',
      'a-m1-r0-c0',
      'a-m1-r0-c1',
      'a-m1-r1-c0',
      'b-m1-r0',
    ]);
  });

  it('continues past recorded failed lanes and keeps the 250-row recovery bound', () => {
    insertRun(sqlite, 'recorded-run');
    insertRun(sqlite, 'unrecorded-run');
    const insertChunk = sqlite.prepare(`
      INSERT INTO scheduler_chunks (id, run_id, model, variant, providers, rep, chunk, case_ids, status)
      VALUES (?, ?, ?, ?, '[]', 0, ?, '["case"]', 'failed')`);
    for (let model = 0; model < 3; model += 1) {
      insertChunk.run(
        JSON.stringify(['recorded-run', `lane/${model}`, '', 0, 0]),
        'recorded-run',
        `lane/${model}`,
        '',
        0
      );
    }
    sqlite
      .prepare(`INSERT INTO run_lane_failures (run_id, model, variant, rep, chunk, shard, failed_at)
        SELECT 'recorded-run', model, variant, rep, 0, 0, ? FROM scheduler_chunks
        WHERE run_id = 'recorded-run' GROUP BY model, variant, rep`)
      .run(new Date(NOW).toISOString());
    for (let chunk = 0; chunk < 300; chunk += 1) {
      insertChunk.run(
        JSON.stringify(['unrecorded-run', 'lane/unrecorded', '', 0, chunk]),
        'unrecorded-run',
        'lane/unrecorded',
        '',
        chunk
      );
    }
    const rows = sqlite.prepare(SCHEDULER_UNRECORDED_FAILED_CHUNKS_SQL).all() as Array<{
      id: string;
    }>;
    expect(rows).toHaveLength(250);
    expect(rows.every(row => row.id.includes('unrecorded-run'))).toBe(true);
  });

  it('filters recorded failed lanes before joining their chunks', () => {
    const plan = explainPlan(sqlite, SCHEDULER_UNRECORDED_FAILED_CHUNKS_SQL);
    expect(plan).not.toContain('MATERIALIZE unrecorded');
    // The lane walk must not probe run_lane_failures inside the recursive step; it filters
    // each streamed lane once, before joining its chunks, so recorded lanes are not expanded.
    const recursiveStep = plan.indexOf('RECURSIVE STEP');
    const failureProbe = plan.indexOf('SEARCH failure USING');
    const chunkJoin = plan.indexOf('SEARCH chunk USING');
    expect(recursiveStep).toBeGreaterThan(-1);
    expect(failureProbe).toBeGreaterThan(recursiveStep);
    expect(chunkJoin).toBeGreaterThan(failureProbe);
  });

  it('reads recovery and prune state from running runs, markers and chunk owners', () => {
    const failedPlan = explainPlan(sqlite, SCHEDULER_UNRECORDED_FAILED_CHUNKS_SQL);
    expect(failedPlan).toContain(
      'SEARCH c USING COVERING INDEX IX_scheduler_chunks_lane (status=? AND run_id=?)'
    );
    expect(failedPlan).toContain(
      'SEARCH chunk USING INDEX IX_scheduler_chunks_lane (status=? AND run_id=? AND model=? AND variant=? AND rep=?)'
    );
    expect(failedPlan).not.toContain('SCAN scheduler_chunks');
    const recursivePlan = failedPlan.slice(failedPlan.indexOf('RECURSIVE STEP'));
    expect(recursivePlan).toContain(
      'SEARCH c3 USING COVERING INDEX IX_scheduler_chunks_lane (status=? AND run_id=? AND model=? AND variant=? AND rep>?)'
    );
    expect(recursivePlan).toContain(
      'SEARCH c2 USING COVERING INDEX IX_scheduler_chunks_lane (status=? AND run_id=? AND model=? AND variant>?)'
    );
    expect(recursivePlan).toContain(
      'SEARCH c1 USING COVERING INDEX IX_scheduler_chunks_lane (status=? AND run_id=? AND model>?)'
    );
    expect(recursivePlan).toContain(
      'SEARCH c0 USING COVERING INDEX IX_scheduler_chunks_lane (status=? AND run_id=?)'
    );
    expect(failedPlan).toContain('SCAN benchmark_runs USING INDEX IX_benchmark_runs_running');
    for (const sql of [SCHEDULER_PRUNE_EXECUTIONS_SQL, SCHEDULER_PRUNE_MARKERS_SQL]) {
      const plan = explainPlan(sqlite, sql);
      expect(plan).toContain('SCAN marker');
      expect(plan).toContain('SEARCH run USING INDEX sqlite_autoindex_benchmark_runs_1 (id=?)');
      expect(plan).not.toMatch(/^SCAN run$/m);
    }
    const chunksPlan = explainPlan(sqlite, SCHEDULER_PRUNE_CHUNKS_SQL);
    expect(chunksPlan).toContain(
      'SEARCH c USING COVERING INDEX IX_scheduler_chunks_run_id (run_id>?)'
    );
    expect(chunksPlan).toContain('SEARCH run USING INDEX sqlite_autoindex_benchmark_runs_1 (id=?)');
    expect(chunksPlan).not.toMatch(/^SCAN run$/m);
  });

  it('completes only terminal runs when reclaiming stalled chunks', async () => {
    for (const [runId, status, purpose] of [
      ['running-backlog', 'running', 'platform'],
      ['completed-backlog', 'completed', 'user'],
    ] as const) {
      insertRun(sqlite, runId, { purpose });
      await scheduleRunChunks(db, {
        runId,
        entries: independentEntries(4),
        repetitions: 1,
        caseIds: ['case'],
        chunkSize: 1,
      });
      sqlite
        .prepare('UPDATE benchmark_runs SET status = ?, completed_at = ? WHERE id = ?')
        .run(
          status,
          status === 'running' ? null : new Date(NOW - 5 * 86400_000).toISOString(),
          runId
        );
    }
    await recoverChunks(db, NOW);
    expect(
      storedChunks(sqlite)
        .filter(row => row.run_id === 'running-backlog')
        .every(row => row.status === 'pending')
    ).toBe(true);
    expect(
      storedChunks(sqlite)
        .filter(row => row.run_id === 'completed-backlog')
        .every(row => row.status === 'completed')
    ).toBe(true);
  });

  it('reports settled work without reading run case results', async () => {
    insertRun(sqlite, 'settle');
    sqlite.prepare('INSERT INTO scheduler_runs (run_id) VALUES (?)').run('settle');
    const insertChunk = sqlite.prepare(`
      INSERT INTO scheduler_chunks (id, run_id, model, variant, providers, rep, chunk, case_ids,
        status, slot, token, lease_until)
      VALUES (?, 'settle', ?, ?, '["deepinfra"]', 0, ?, ?, ?, ?, ?, ?)`);
    const insertResult = sqlite.prepare(`
      INSERT INTO case_results (run_id, model, variant, case_id, score, latency_ms, rep, timed_out)
      VALUES ('settle', ?, ?, ?, 1, 10, 0, 0)`);
    sqlite.exec('BEGIN');
    for (let model = 0; model < 100; model++) {
      for (const variant of ['', 'high']) {
        for (let chunk = 0; chunk < 250; chunk++) {
          const live = model === 0 && variant === '';
          insertChunk.run(
            JSON.stringify(['settle', `settle/model-${model}`, variant, chunk]),
            `settle/model-${model}`,
            variant,
            chunk,
            JSON.stringify([`case-${chunk}`]),
            live ? 'active' : 'pending',
            live ? chunk : null,
            live ? 'live-token' : null,
            live ? NOW + SCHEDULER_ACTIVE_LEASE_MS : 0
          );
          insertResult.run(`settle/model-${model}`, variant, `case-${chunk}`);
        }
      }
    }
    sqlite.exec('COMMIT');
    expect(sqlite.prepare('SELECT COUNT(*) AS n FROM case_results').get()?.n).toBe(50_000);

    expect(explainPlan(sqlite, SCHEDULER_UNSETTLED_SQL)).toContain('IX_scheduler_chunks_lane');
    expect(explainPlan(sqlite, SCHEDULER_UNSETTLED_SQL)).not.toContain('SCAN scheduler_chunks');
    expect(explainPlan(sqlite, SCHEDULER_SETTLED_RUNS_SQL)).not.toContain('SCAN scheduler_chunks');
    expect(explainPlan(sqlite, SCHEDULER_SETTLED_RUNS_SQL)).not.toContain('SCAN run_lane_failures');

    const recorded: string[] = [];
    const wrapped = recordingD1(db, recorded);
    const unsettled = await hasUnsettledChunks(wrapped, 'settle');
    expect(unsettled).toBe(true);
    expect(recorded).toHaveLength(1);
    expect(recorded.filter(sql => /case_results/i.test(sql))).toEqual([]);
    expect(explainPlan(sqlite, SCHEDULER_UNSETTLED_SQL)).toContain(
      'SEARCH chunk USING COVERING INDEX IX_scheduler_chunks_lane'
    );

    sqlite.prepare("UPDATE scheduler_chunks SET status = 'completed'").run();
    expect(await hasUnsettledChunks(db, 'settle')).toBe(false);
    expect(await hasUnsettledChunks(db, 'legacy-run-without-chunks')).toBe(false);
  });

  it('ignores chunks of a dead-lettered lane when deciding whether work has settled', async () => {
    insertRun(sqlite, 'dead-lane-settle');
    await scheduleRunChunks(db, {
      runId: 'dead-lane-settle',
      entries: [
        { model: 'dead/model', variant: '' },
        { model: 'live/model', variant: '' },
      ],
      repetitions: 1,
      caseIds: ['case-a', 'case-b'],
      chunkSize: 1,
    });
    sqlite
      .prepare(`INSERT INTO run_lane_failures (run_id, model, variant, rep, chunk, shard, failed_at)
        VALUES ('dead-lane-settle', 'dead/model', '', 0, 0, 0, ?)`)
      .run(new Date(NOW).toISOString());
    expect(await hasUnsettledChunks(db, 'dead-lane-settle')).toBe(true);
    sqlite
      .prepare("UPDATE scheduler_chunks SET status = 'completed' WHERE model = 'live/model'")
      .run();
    expect(await hasUnsettledChunks(db, 'dead-lane-settle')).toBe(false);
    expect(
      storedChunks(sqlite)
        .filter(row => row.model === 'dead/model')
        .map(row => row.status)
    ).toEqual(['pending', 'pending']);
    sqlite
      .prepare(
        "UPDATE scheduler_chunks SET status = 'active', slot = 0, lease_until = ? WHERE model = 'dead/model' AND chunk = 0"
      )
      .run(NOW + SCHEDULER_ACTIVE_LEASE_MS);
    expect(await hasUnsettledChunks(db, 'dead-lane-settle')).toBe(true);
    sqlite
      .prepare("UPDATE scheduler_chunks SET status = 'failed', slot = NULL WHERE status = 'active'")
      .run();
    expect(await hasUnsettledChunks(db, 'dead-lane-settle')).toBe(false);
  });

  it('marks an already-settled run whose remaining chunks belong to a dead-lettered lane', async () => {
    insertRun(sqlite, 'dead-lane-marker');
    sqlite.prepare('INSERT INTO scheduler_runs (run_id) VALUES (?)').run('dead-lane-marker');
    const insertChunk = sqlite.prepare(`
      INSERT INTO scheduler_chunks (id, run_id, model, variant, providers, rep, chunk, case_ids,
        status)
      VALUES (?, ?, ?, ?, '[]', 0, ?, '["case"]', ?)`);
    insertChunk.run('dead-lane-marker-0', 'dead-lane-marker', 'dead/model', '', 0, 'pending');
    insertChunk.run('dead-lane-marker-1', 'dead-lane-marker', 'live/model', '', 0, 'pending');
    sqlite
      .prepare(`INSERT INTO run_lane_failures (run_id, model, variant, rep, chunk, shard, failed_at)
        VALUES ('dead-lane-marker', 'dead/model', '', 0, 0, 0, ?)`)
      .run(new Date(NOW).toISOString());

    sqlite.prepare('DELETE FROM scheduler_runs WHERE run_id = ?').run('dead-lane-marker');
    await markSettledRunInitialized(db, 'dead-lane-marker');
    expect(
      sqlite
        .prepare('SELECT COUNT(*) AS n FROM scheduler_runs WHERE run_id = ?')
        .get('dead-lane-marker')
    ).toEqual({ n: 0 });

    sqlite
      .prepare("UPDATE scheduler_chunks SET status = 'completed' WHERE model = 'live/model'")
      .run();
    await markSettledRunInitialized(db, 'dead-lane-marker');
    expect(
      sqlite
        .prepare('SELECT COUNT(*) AS n FROM scheduler_runs WHERE run_id = ?')
        .get('dead-lane-marker')
    ).toEqual({ n: 1 });
  });

  it('does not list a settled-looking run whose failed chunk still owes lane-death recovery', async () => {
    for (const [runId, chunkStatus] of [
      ['settled-run', 'completed'],
      ['unrecorded-failed-run', 'failed'],
    ] as const) {
      insertRun(sqlite, runId);
      sqlite.prepare('INSERT INTO scheduler_runs (run_id) VALUES (?)').run(runId);
      sqlite
        .prepare(`INSERT INTO scheduler_chunks (id, run_id, model, variant, providers, rep, chunk,
          case_ids, status) VALUES (?, ?, 'lane/model', '', '[]', 0, 0, '["case"]', ?)`)
        .run(`${runId}-0`, runId, chunkStatus);
    }

    expect(await listSettledSchedulerRuns(db, 10)).toEqual(['settled-run']);

    sqlite
      .prepare(`INSERT INTO run_lane_failures (run_id, model, variant, rep, chunk, shard, failed_at)
        VALUES ('unrecorded-failed-run', 'lane/model', '', 0, 0, 0, ?)`)
      .run(new Date(NOW).toISOString());
    expect((await listSettledSchedulerRuns(db, 10)).sort()).toEqual([
      'settled-run',
      'unrecorded-failed-run',
    ]);
  });
});

/**
 * The automatic-attempt cap is keyed on the chunk row, so the proof that a platform block
 * cannot exceed two calls reduces to: a block (run, model, variant, rep, case) always lands
 * in the same chunk id, in a run that is never re-opened, and the row is never pruned and
 * re-created. These tests replay every path that could break that.
 */
describe('platform attempt cap — a block can never be re-chunked with a fresh counter', () => {
  let sqlite: DatabaseSync;
  let db: D1Database;

  useSchedulerSqliteLifecycle((nextSqlite, nextDb) => {
    sqlite = nextSqlite;
    db = nextDb;
  }, 'benchmark-retry-cap-');

  /** Drives one platform block to its failed terminal state and returns its chunk id. */
  async function exhaustOneBlock(runId: string, caseId: string): Promise<string> {
    await scheduleRunChunks(db, {
      runId,
      entries: [{ model: 'cap/model', variant: 'high' }],
      repetitions: 1,
      caseIds: [caseId],
      chunkSize: 1,
    });
    const config = schedulerConfig('{"slots":1}');
    for (let attempt = 1; attempt <= SCHEDULER_MAX_PLATFORM_ATTEMPTS; attempt++) {
      const [claim] = await claimMany(
        db,
        config,
        1,
        `${runId}-${caseId}-${attempt}`,
        NOW + attempt
      );
      if (!claim) throw new Error(`Expected claim ${attempt} for ${caseId}`);
      expect(claim.case_ids).toBe(JSON.stringify([caseId]));
      await deferChunk(db, claim.id, claim.token, NOW + attempt);
    }
    const row = storedChunks(sqlite).find(chunk => chunk.run_id === runId);
    if (!row) throw new Error('Expected the exhausted chunk');
    expect(row).toMatchObject({ status: 'failed', attempts: SCHEDULER_MAX_PLATFORM_ATTEMPTS });
    return row.id;
  }

  it('keeps the same chunk id and counter when initialization is replayed after a failure', async () => {
    insertRun(sqlite, 'replay');
    const id = await exhaustOneBlock('replay', 'case-a');

    // Dead-letter's legacy branch and every dispatch retry call initializeScheduledRun again.
    // The chunk id is derived from the run and the block's position, and the insert is
    // ON CONFLICT (id) DO NOTHING, so the replay neither recreates the row nor resets it.
    await scheduleRunChunks(db, {
      runId: 'replay',
      entries: [{ model: 'cap/model', variant: 'high' }],
      repetitions: 1,
      caseIds: ['case-a'],
      chunkSize: 1,
    });
    expect(storedChunks(sqlite).find(row => row.id === id)).toMatchObject({
      status: 'failed',
      attempts: SCHEDULER_MAX_PLATFORM_ATTEMPTS,
    });
    expect(storedChunks(sqlite)).toHaveLength(1);
    expect(
      await claimMany(db, schedulerConfig('{"slots":1}'), 2, 'replay-after', NOW + 10)
    ).toEqual([]);
  });

  it('keeps the cap when a changed plan moves a block to a different chunk id', async () => {
    // A user lane's cases come from its paid request plan, which can reorder between
    // initialization passes. The chunk id is the block's position in that lane, so a moved
    // case would otherwise land in a brand-new row with `attempts` back at 0 — a fresh budget
    // for the same block. The initializer refuses a second row for a block that already has
    // one, so the cap stays a property of the block (run, model, variant, rep, case set).
    insertRun(sqlite, 'moved', { purpose: 'user' });
    const block = { model: 'cap/model', variant: '' };
    await scheduleRunChunks(db, {
      runId: 'moved',
      entries: [block],
      repetitions: 1,
      caseIds: ['case-a', 'case-b'],
      chunkSize: 1,
    });
    const before = storedChunks(sqlite).map(row => [row.id, row.case_ids]);
    expect(before).toEqual([
      [JSON.stringify(['moved', 'cap/model', '', 0, 0]), JSON.stringify(['case-a'])],
      [JSON.stringify(['moved', 'cap/model', '', 0, 1]), JSON.stringify(['case-b'])],
    ]);
    const caseBChunk = storedChunks(sqlite).find(
      row => row.case_ids === JSON.stringify(['case-b'])
    );
    if (!caseBChunk) throw new Error('Expected the case-b chunk');
    // Spend the block's only attempt and fail it, exactly as an errored billed block ends.
    sqlite
      .prepare("UPDATE scheduler_chunks SET status = 'failed', attempts = 1 WHERE id = ?")
      .run(caseBChunk.id);

    // The plan now names case-b first: its block would be chunk 0, an id that already belongs
    // to case-a, and case-a would take chunk 1. Neither may be re-created.
    await scheduleRunChunks(db, {
      runId: 'moved',
      entries: [block],
      repetitions: 1,
      caseIds: ['case-b', 'case-a'],
      chunkSize: 1,
      laneCaseIds: new Map([
        [JSON.stringify([block.model, block.variant, 0]), ['case-b', 'case-a']],
      ]),
    });

    expect(
      storedChunks(sqlite).map(row => [row.id, row.case_ids, row.status, row.attempts])
    ).toEqual([
      [JSON.stringify(['moved', 'cap/model', '', 0, 0]), JSON.stringify(['case-a']), 'pending', 0],
      [JSON.stringify(['moved', 'cap/model', '', 0, 1]), JSON.stringify(['case-b']), 'failed', 1],
    ]);
    // The failed block is still not claimable: the carried counter is what the claim reads.
    expect(
      (await claimMany(db, schedulerConfig('{"slots":2}'), 2, 'after-move', NOW + 10)).map(
        claim => claim.case_ids
      )
    ).toEqual([JSON.stringify(['case-a'])]);
  });

  it("reads the run's rows once per plan version, not once per pass", async () => {
    // The case-level guard needs the run's rows, but reading them on every pass would make a
    // rescan cost O(rows written so far) per pass — quadratic over a large plan. The plan
    // fingerprint on the run gates it: an unchanged plan resumes from its prefix and reads
    // no rows at all, and only a re-plan pays one full read.
    insertRun(sqlite, 'cost', { purpose: 'user' });
    const block = { model: 'cap/model', variant: '' };
    const laneKey = JSON.stringify([block.model, block.variant, 0]);
    const caseIds = Array.from({ length: 40 }, (_, index) => `case-${index}`);
    const plan = new Map([[laneKey, caseIds]]);

    const reads = { chunkRows: 0, queries: 0 };
    const counting = sqliteD1(sqlite, () => {
      reads.queries += 1;
    });
    const counted = {
      ...counting,
      prepare(sqlText: string) {
        // The guard's pages, told apart from the lanes aggregate the resume cursor uses.
        if (sqlText.includes('SELECT id, model, variant, rep, case_ids FROM scheduler_chunks')) {
          reads.chunkRows += 1;
          // Every page carries the keyset bound (except the first) and the page size, so the
          // read can never become one unbounded result.
          expect(sqlText).toContain(`LIMIT ${SCHEDULER_MATERIALIZED_PAGE_SIZE}`);
          expect(sqlText).toContain('ORDER BY id');
        }
        return counting.prepare(sqlText);
      },
    } as unknown as D1Database;

    // First pass: no fingerprint recorded yet, so the plan is "changed" and it reads once.
    await scheduleRunChunks(counted, {
      runId: 'cost',
      entries: [block],
      repetitions: 1,
      caseIds,
      chunkSize: 1,
      laneCaseIds: plan,
    });
    expect(reads.chunkRows).toBe(1);
    // The plan's 40 single-case chunks are materialized and the plan version is recorded.
    expect(storedChunks(sqlite)).toHaveLength(40);
    expect(
      sqlite.prepare("SELECT plan_fingerprint FROM benchmark_runs WHERE id = 'cost'").get()
    ).toMatchObject({ plan_fingerprint: expect.any(String) });

    // Resume passes with the same plan: the prefix cursor carries them and no rows are read,
    // whatever the run already holds. This is the property that keeps the total linear.
    const before = reads.chunkRows;
    for (let pass = 0; pass < 5; pass++) {
      sqlite.prepare("DELETE FROM scheduler_runs WHERE run_id = 'cost'").run();
      await scheduleRunChunks(counted, {
        runId: 'cost',
        entries: [block],
        repetitions: 1,
        caseIds,
        chunkSize: 1,
        laneCaseIds: plan,
      });
    }
    expect(reads.chunkRows).toBe(before);

    // A re-plan reads the run's rows exactly once, however many rows it already holds.
    sqlite.prepare("DELETE FROM scheduler_runs WHERE run_id = 'cost'").run();
    await scheduleRunChunks(counted, {
      runId: 'cost',
      entries: [block],
      repetitions: 1,
      caseIds,
      chunkSize: 1,
      laneCaseIds: new Map([[laneKey, [...caseIds, 'case-new']]]),
    });
    // A re-plan reads the run's rows in keyset pages of SCHEDULER_MATERIALIZED_PAGE_SIZE:
    // 41 rows fit one page, so the statement count is the ceiling of rows/page, never one
    // unbounded result.
    expect(reads.chunkRows).toBe(before + Math.ceil(41 / SCHEDULER_MATERIALIZED_PAGE_SIZE));
    // Only the case the new plan adds is written; the 40 it already had keep their rows.
    expect(storedChunks(sqlite)).toHaveLength(41);
  });

  it('keeps each case’s cap when a re-plan regroups cases into different chunks', async () => {
    // Production chunks hold one case (`DECIDER_CHUNK_SIZE = 1`, src/run.ts:298), but the
    // initializer takes a chunk size, so the guard must be case-level rather than
    // case-set-level: a re-plan that regroups a multi-case chunk would otherwise hand every
    // case in it a fresh counter. Blocks are `(run, model, variant, rep, case)`.
    insertRun(sqlite, 'regrouped', { purpose: 'user' });
    const block = { model: 'cap/model', variant: 'low' };
    const laneKey = JSON.stringify([block.model, block.variant, 0]);
    await scheduleRunChunks(db, {
      runId: 'regrouped',
      entries: [block],
      repetitions: 1,
      caseIds: ['case-a', 'case-b', 'case-c'],
      chunkSize: 2,
      laneCaseIds: new Map([[laneKey, ['case-a', 'case-b', 'case-c']]]),
    });
    // Two chunks: [a,b] and [c]. Fail the [c] chunk after spending its attempt.
    const chunkC = storedChunks(sqlite).find(row => row.case_ids === JSON.stringify(['case-c']));
    if (!chunkC) throw new Error('Expected the case-c chunk');
    sqlite
      .prepare("UPDATE scheduler_chunks SET status = 'failed', attempts = 1 WHERE id = ?")
      .run(chunkC.id);
    expect(storedChunks(sqlite)).toHaveLength(2);
    // A re-plan can only reach the initializer while its pass is unfinished: the marker
    // commits with the last batch, and every later call returns immediately. Clearing it
    // models the interrupted pass a re-plan resumes from.
    const interruptInitialization = () =>
      sqlite.prepare("DELETE FROM scheduler_runs WHERE run_id = 'regrouped'").run();
    interruptInitialization();

    // The plan now regroups: [b,c] and [a]. case-b was in [a,b] and case-c was failed on its
    // own, so both new groupings contain a scheduled case and neither may be written. Only a
    // case with no row at all would be.
    await scheduleRunChunks(db, {
      runId: 'regrouped',
      entries: [block],
      repetitions: 1,
      caseIds: ['case-b', 'case-c', 'case-a'],
      chunkSize: 2,
      laneCaseIds: new Map([[laneKey, ['case-b', 'case-c', 'case-a']]]),
    });

    // Nothing was re-created and no case inherited a second row: the [a,b] chunk still holds
    // only case-a and case-b, and case-c keeps its failed row and its spent attempt.
    expect(storedChunks(sqlite).map(row => [row.case_ids, row.status, row.attempts])).toEqual([
      [JSON.stringify(['case-a', 'case-b']), 'pending', 0],
      [JSON.stringify(['case-c']), 'failed', 1],
    ]);
    // A regrouped case never becomes claimable again: case-c has no second row to claim.
    // (Claims are checked once at the end, so no chunk is already live when they run.)

    // The plan now puts a NEW case beside an existing one: [a,b] stays, and [c,case-d] adds
    // case-d. Filtering the whole chunk on its existing case would silently drop case-d and
    // it would never be benchmarked, so only case-d may be written — at an id no row holds,
    // because the plan's own index 1 already belongs to the failed [case-c] chunk.
    interruptInitialization();
    await scheduleRunChunks(db, {
      runId: 'regrouped',
      entries: [block],
      repetitions: 1,
      caseIds: ['case-a', 'case-b', 'case-c', 'case-d'],
      chunkSize: 2,
      laneCaseIds: new Map([[laneKey, ['case-a', 'case-b', 'case-c', 'case-d']]]),
    });

    const after = storedChunks(sqlite).map(row => [row.case_ids, row.status, row.attempts]);
    // case-d gets exactly one row, holding only itself; case-c keeps its failed row and the
    // attempt it spent, and case-a/case-b keep their untouched pending row.
    expect(after).toEqual([
      [JSON.stringify(['case-a', 'case-b']), 'pending', 0],
      [JSON.stringify(['case-c']), 'failed', 1],
      [JSON.stringify(['case-d']), 'pending', 0],
    ]);
    const claimable = (
      await claimMany(db, schedulerConfig('{"slots":4}'), 4, 'after-new-case', NOW + 20)
    ).map(claim => claim.case_ids);
    // Both live cases are claimable exactly once, and the spent case is not: the cap still
    // follows the case, not the position.
    expect(claimable.sort()).toEqual([
      JSON.stringify(['case-a', 'case-b']),
      JSON.stringify(['case-d']),
    ]);
  });

  it('resumes a deadline-interrupted pass from its recorded plan prefix without rescanning', async () => {
    insertRun(sqlite, 'resume-prefix', { purpose: 'user' });
    const block = { model: 'cap/model', variant: '' };
    const laneKey = JSON.stringify([block.model, block.variant, 0]);
    const caseIds = Array.from(
      { length: SCHEDULER_MATERIALIZE_BATCH + 10 },
      (_, index) => `case-${index}`
    );
    const reads = { chunkRows: 0 };
    let interrupt = true;
    const counted = {
      prepare(sqlText: string) {
        if (sqlText.includes('SELECT id, model, variant, rep, case_ids FROM scheduler_chunks'))
          reads.chunkRows += 1;
        return db.prepare(sqlText);
      },
      batch: async (statements: D1PreparedStatement[]) => {
        const results = await db.batch(statements);
        if (interrupt) {
          interrupt = false;
          vi.setSystemTime(NOW + SCHEDULER_INIT_BUDGET_MS + 1);
        }
        return results;
      },
    } as unknown as D1Database;

    expect(
      await scheduleRunChunks(counted, {
        runId: 'resume-prefix',
        entries: [block],
        repetitions: 1,
        caseIds,
        chunkSize: 1,
        laneCaseIds: new Map([[laneKey, caseIds]]),
      })
    ).toBe(false);
    expect(storedChunks(sqlite)).toHaveLength(SCHEDULER_MATERIALIZE_BATCH);
    expect(
      sqlite.prepare("SELECT plan_fingerprint FROM benchmark_runs WHERE id = 'resume-prefix'").get()
    ).toMatchObject({ plan_fingerprint: expect.any(String) });
    expect(
      sqlite.prepare("SELECT run_id FROM scheduler_runs WHERE run_id = 'resume-prefix'").get()
    ).toBeUndefined();

    // The plan version committed with the interrupted batch, so the resumed pass takes the
    // prefix cursor and reads no rows at all.
    const before = reads.chunkRows;
    expect(
      await scheduleRunChunks(counted, {
        runId: 'resume-prefix',
        entries: [block],
        repetitions: 1,
        caseIds,
        chunkSize: 1,
        laneCaseIds: new Map([[laneKey, caseIds]]),
      })
    ).toBe(true);
    expect(reads.chunkRows).toBe(before);
    expect(storedChunks(sqlite)).toHaveLength(caseIds.length);
    expect(
      sqlite.prepare("SELECT run_id FROM scheduler_runs WHERE run_id = 'resume-prefix'").get()
    ).toEqual({ run_id: 'resume-prefix' });
  });

  it('keeps the cap when a deadline-interrupted pass resumes into a re-plan', async () => {
    // The first pass records its plan version with its first bounded batch, then stops at
    // its deadline. A re-plan hashes differently, so the resumed pass still reads every row
    // and guards each case by id instead of trusting a moved position.
    insertRun(sqlite, 'interrupted', { purpose: 'user' });
    const block = { model: 'cap/model', variant: '' };
    const laneKey = JSON.stringify([block.model, block.variant, 0]);
    const caseIds = Array.from(
      { length: SCHEDULER_MATERIALIZE_BATCH + 10 },
      (_, index) => `case-${index}`
    );
    // The initializer checks its deadline after each committed batch. Moving the clock past
    // it once the first batch lands is the real interruption the production path sees.
    const advancing = {
      prepare: db.prepare.bind(db),
      batch: async (statements: D1PreparedStatement[]) => {
        const results = await db.batch(statements);
        vi.setSystemTime(NOW + SCHEDULER_INIT_BUDGET_MS + 1);
        return results;
      },
    } as unknown as D1Database;
    expect(
      await scheduleRunChunks(advancing, {
        runId: 'interrupted',
        entries: [block],
        repetitions: 1,
        caseIds,
        chunkSize: 1,
        laneCaseIds: new Map([[laneKey, caseIds]]),
      })
    ).toBe(false);
    vi.setSystemTime(NOW);

    const partial = storedChunks(sqlite);
    expect(partial).toHaveLength(SCHEDULER_MATERIALIZE_BATCH);
    expect(
      sqlite.prepare("SELECT plan_fingerprint FROM benchmark_runs WHERE id = 'interrupted'").get()
    ).toMatchObject({ plan_fingerprint: expect.any(String) });
    expect(
      sqlite.prepare("SELECT run_id FROM scheduler_runs WHERE run_id = 'interrupted'").get()
    ).toBeUndefined();

    // One written case is a failed measurement and keeps the attempt it spent.
    const failed = partial.find(row => row.case_ids === JSON.stringify(['case-3']));
    if (!failed) throw new Error('Expected the failed partial chunk');
    sqlite
      .prepare("UPDATE scheduler_chunks SET status = 'failed', attempts = 1 WHERE id = ?")
      .run(failed.id);

    const replanned = ['case-new', ...caseIds];
    await scheduleRunChunks(db, {
      runId: 'interrupted',
      entries: [block],
      repetitions: 1,
      caseIds: replanned,
      chunkSize: 1,
      laneCaseIds: new Map([[laneKey, replanned]]),
    });

    // Every case has exactly one row: the new case is scheduled, and no existing case was
    // written twice while its position moved.
    const scheduled = storedChunks(sqlite).flatMap(row => JSON.parse(row.case_ids) as string[]);
    expect(new Set(scheduled).size).toBe(scheduled.length);
    expect(scheduled.sort()).toEqual([...caseIds, 'case-new'].sort());
    expect(
      storedChunks(sqlite).find(row => row.case_ids === JSON.stringify(['case-3']))
    ).toMatchObject({ status: 'failed', attempts: 1 });
  });

  it('keeps case dedup and counters across an interrupted prepended re-plan', async () => {
    // The first plan writes one bounded batch and records its version. A re-plan prepends
    // more than one batch of new eligible cases, so every new chunk lands above the old last
    // index; after its first bounded batch the pass stops. The re-plan must not record its
    // version early: the resumed pass has to rescan and keep each case in exactly one row.
    insertRun(sqlite, 'prepend-replan', { purpose: 'user' });
    const block = { model: 'cap/model', variant: '' };
    const laneKey = JSON.stringify([block.model, block.variant, 0]);
    const original = Array.from(
      { length: SCHEDULER_MATERIALIZE_BATCH + 30 },
      (_, index) => `case-${index}`
    );
    let interrupt = true;
    const advancing = {
      prepare: db.prepare.bind(db),
      batch: async (statements: D1PreparedStatement[]) => {
        const results = await db.batch(statements);
        if (interrupt) {
          interrupt = false;
          vi.setSystemTime(Date.now() + SCHEDULER_INIT_BUDGET_MS + 1);
        }
        return results;
      },
    } as unknown as D1Database;
    expect(
      await scheduleRunChunks(advancing, {
        runId: 'prepend-replan',
        entries: [block],
        repetitions: 1,
        caseIds: original,
        chunkSize: 1,
        laneCaseIds: new Map([[laneKey, original]]),
      })
    ).toBe(false);
    expect(storedChunks(sqlite)).toHaveLength(SCHEDULER_MATERIALIZE_BATCH);
    const originalFingerprint = (
      sqlite
        .prepare("SELECT plan_fingerprint FROM benchmark_runs WHERE id = 'prepend-replan'")
        .get() as { plan_fingerprint: string }
    ).plan_fingerprint;
    const failed = storedChunks(sqlite).find(row => row.case_ids === JSON.stringify(['case-3']));
    if (!failed) throw new Error('Expected the partial case-3 chunk');
    sqlite
      .prepare("UPDATE scheduler_chunks SET status = 'failed', attempts = 1 WHERE id = ?")
      .run(failed.id);

    const prepended = Array.from(
      { length: SCHEDULER_MATERIALIZE_BATCH + 1 },
      (_, index) => `new-${index}`
    );
    const replanned = [...prepended, ...original];
    interrupt = true;
    expect(
      await scheduleRunChunks(advancing, {
        runId: 'prepend-replan',
        entries: [block],
        repetitions: 1,
        caseIds: replanned,
        chunkSize: 1,
        laneCaseIds: new Map([[laneKey, replanned]]),
      })
    ).toBe(false);
    expect(storedChunks(sqlite)).toHaveLength(SCHEDULER_MATERIALIZE_BATCH * 2);
    // The interrupted re-plan cleared the old version before relocating rows, so neither the
    // resume nor a revert to the previous plan can trust a moved position as a prefix.
    expect(
      sqlite
        .prepare("SELECT plan_fingerprint FROM benchmark_runs WHERE id = 'prepend-replan'")
        .get()
    ).toEqual({ plan_fingerprint: null });
    expect(
      sqlite.prepare("SELECT run_id FROM scheduler_runs WHERE run_id = 'prepend-replan'").get()
    ).toBeUndefined();

    expect(
      await scheduleRunChunks(db, {
        runId: 'prepend-replan',
        entries: [block],
        repetitions: 1,
        caseIds: replanned,
        chunkSize: 1,
        laneCaseIds: new Map([[laneKey, replanned]]),
      })
    ).toBe(true);
    const scheduled = storedChunks(sqlite).flatMap(row => JSON.parse(row.case_ids) as string[]);
    expect(scheduled).toHaveLength(original.length + prepended.length);
    expect(new Set(scheduled).size).toBe(scheduled.length);
    expect(scheduled.sort()).toEqual([...original, ...prepended].sort());
    expect(
      storedChunks(sqlite).find(row => row.case_ids === JSON.stringify(['case-3']))
    ).toMatchObject({ status: 'failed', attempts: 1 });
    expect(
      sqlite
        .prepare("SELECT plan_fingerprint FROM benchmark_runs WHERE id = 'prepend-replan'")
        .get()
    ).not.toEqual({ plan_fingerprint: originalFingerprint });
  });

  it('rescans an upgraded run whose old chunks have no recorded plan version', async () => {
    // The 0044 migration leaves `plan_fingerprint` NULL on runs whose previous worker already
    // materialized partial chunks. Those rows are not a prefix this build wrote, so an
    // interrupted relocation must not record a version early; the resume rescans by case.
    insertRun(sqlite, 'upgrade-replan', { purpose: 'user' });
    const block = { model: 'cap/model', variant: '' };
    const laneKey = JSON.stringify([block.model, block.variant, 0]);
    const original = Array.from(
      { length: SCHEDULER_MATERIALIZE_BATCH + 30 },
      (_, index) => `case-${index}`
    );
    const insertOldChunk = sqlite.prepare(`
      INSERT INTO scheduler_chunks (id, run_id, model, variant, providers, rep, chunk, case_ids,
        status, attempts)
      VALUES (?, 'upgrade-replan', 'cap/model', '', '[]', 0, ?, ?, ?, ?)`);
    for (let chunk = 0; chunk < SCHEDULER_MATERIALIZE_BATCH; chunk++) {
      const caseId = `case-${chunk}`;
      insertOldChunk.run(
        JSON.stringify(['upgrade-replan', block.model, '', 0, chunk]),
        chunk,
        JSON.stringify([caseId]),
        caseId === 'case-3' ? 'failed' : 'pending',
        caseId === 'case-3' ? 1 : 0
      );
    }
    expect(
      sqlite
        .prepare("SELECT plan_fingerprint FROM benchmark_runs WHERE id = 'upgrade-replan'")
        .get()
    ).toEqual({ plan_fingerprint: null });

    const prepended = Array.from(
      { length: SCHEDULER_MATERIALIZE_BATCH + 1 },
      (_, index) => `new-${index}`
    );
    const replanned = [...prepended, ...original];
    let interrupt = true;
    const advancing = {
      prepare: db.prepare.bind(db),
      batch: async (statements: D1PreparedStatement[]) => {
        const results = await db.batch(statements);
        if (interrupt) {
          interrupt = false;
          vi.setSystemTime(Date.now() + SCHEDULER_INIT_BUDGET_MS + 1);
        }
        return results;
      },
    } as unknown as D1Database;
    expect(
      await scheduleRunChunks(advancing, {
        runId: 'upgrade-replan',
        entries: [block],
        repetitions: 1,
        caseIds: replanned,
        chunkSize: 1,
        laneCaseIds: new Map([[laneKey, replanned]]),
      })
    ).toBe(false);
    expect(storedChunks(sqlite)).toHaveLength(SCHEDULER_MATERIALIZE_BATCH * 2);
    expect(
      sqlite
        .prepare("SELECT plan_fingerprint FROM benchmark_runs WHERE id = 'upgrade-replan'")
        .get()
    ).toEqual({ plan_fingerprint: null });
    expect(
      sqlite.prepare("SELECT run_id FROM scheduler_runs WHERE run_id = 'upgrade-replan'").get()
    ).toBeUndefined();

    expect(
      await scheduleRunChunks(db, {
        runId: 'upgrade-replan',
        entries: [block],
        repetitions: 1,
        caseIds: replanned,
        chunkSize: 1,
        laneCaseIds: new Map([[laneKey, replanned]]),
      })
    ).toBe(true);
    const scheduled = storedChunks(sqlite).flatMap(row => JSON.parse(row.case_ids) as string[]);
    expect(scheduled).toHaveLength(original.length + prepended.length);
    expect(new Set(scheduled).size).toBe(scheduled.length);
    expect(scheduled.sort()).toEqual([...original, ...prepended].sort());
    expect(
      storedChunks(sqlite).find(row => row.case_ids === JSON.stringify(['case-3']))
    ).toMatchObject({ status: 'failed', attempts: 1 });
  });

  it('hashes every repetition, so a plan that fills a reused lane still reads as changed', async () => {
    // Repetition 0 is fully reused (no planned rows) while repetition 1 is planned. If the
    // fingerprint skipped the empty lane and returned early, a changed plan for repetition 1
    // would hash equal: the pass would take the prefix path with no materialized set, and a
    // case that moved above the prefix would be dropped by ON CONFLICT DO NOTHING.
    insertRun(sqlite, 'reused-rep', { purpose: 'user' });
    const block = { model: 'cap/model', variant: '' };
    const laneKey = (rep: number) => JSON.stringify([block.model, block.variant, rep]);
    const firstPlan = new Map([
      [laneKey(0), []],
      [laneKey(1), ['case-a', 'case-b']],
    ]);
    await scheduleRunChunks(db, {
      runId: 'reused-rep',
      entries: [block],
      repetitions: 2,
      caseIds: ['case-a', 'case-b'],
      chunkSize: 1,
      laneCaseIds: firstPlan,
    });
    expect(storedChunks(sqlite).map(row => row.case_ids)).toEqual([
      JSON.stringify(['case-a']),
      JSON.stringify(['case-b']),
    ]);
    const recorded = sqlite
      .prepare("SELECT plan_fingerprint FROM benchmark_runs WHERE id = 'reused-rep'")
      .get() as { plan_fingerprint: string };
    expect(recorded.plan_fingerprint).toEqual(expect.any(String));

    // Re-plan repetition 1 by moving case-b ahead of case-a. Repetition 0 stays empty.
    sqlite.prepare("DELETE FROM scheduler_runs WHERE run_id = 'reused-rep'").run();
    await scheduleRunChunks(db, {
      runId: 'reused-rep',
      entries: [block],
      repetitions: 2,
      caseIds: ['case-a', 'case-b'],
      chunkSize: 1,
      laneCaseIds: new Map([
        [laneKey(0), []],
        [laneKey(1), ['case-b', 'case-a']],
      ]),
    });

    // The fingerprint changed, so the guard ran: each case still has exactly one row.
    expect(
      (
        sqlite
          .prepare("SELECT plan_fingerprint FROM benchmark_runs WHERE id = 'reused-rep'")
          .get() as { plan_fingerprint: string }
      ).plan_fingerprint
    ).not.toBe(recorded.plan_fingerprint);
    const scheduled = storedChunks(sqlite).flatMap(row => JSON.parse(row.case_ids) as string[]);
    expect(scheduled.sort()).toEqual(['case-a', 'case-b']);
    expect(new Set(scheduled).size).toBe(scheduled.length);
  });

  it('keeps the same chunk id when a larger chunk size changes nothing for one case', async () => {
    insertRun(sqlite, 'resize');
    const id = await exhaustOneBlock('resize', 'case-a');
    // chunkSize is a constant 1 for every decider run, but even a different size lands the
    // only case at chunk 0; the id must not move and the counter must not restart.
    await scheduleRunChunks(db, {
      runId: 'resize',
      entries: [{ model: 'cap/model', variant: 'high' }],
      repetitions: 1,
      caseIds: ['case-a'],
      chunkSize: 3,
    });
    expect(storedChunks(sqlite).find(row => row.id === id)).toMatchObject({
      status: 'failed',
      attempts: SCHEDULER_MAX_PLATFORM_ATTEMPTS,
    });
    expect(
      await claimMany(db, schedulerConfig('{"slots":1}'), 2, 'resize-after', NOW + 10)
    ).toEqual([]);
  });

  it('assigns every block the same chunk id and counter on every replay', async () => {
    insertRun(sqlite, 'narrowed');
    // `laneCaseIds` can shift case offsets, but the initializer builds it only for a user run
    // (`if (run.purpose === 'user')`, src/run.ts:1658); a platform run always measures the
    // whole ordered catalog list, so each block keeps its own chunk index across replays.
    const caseIds = ['case-a', 'case-b', 'case-c'];
    await scheduleRunChunks(db, {
      runId: 'narrowed',
      entries: [{ model: 'cap/model', variant: 'high' }],
      repetitions: 1,
      caseIds,
      chunkSize: 1,
    });
    const before = storedChunks(sqlite).map(row => [row.id, row.case_ids]);
    expect(before).toEqual(
      caseIds.map((caseId, index) => [
        JSON.stringify(['narrowed', 'cap/model', 'high', 0, index]),
        JSON.stringify([caseId]),
      ])
    );
    // Replaying the same initialization, which is what every retry path does, is a no-op.
    await scheduleRunChunks(db, {
      runId: 'narrowed',
      entries: [{ model: 'cap/model', variant: 'high' }],
      repetitions: 1,
      caseIds,
      chunkSize: 1,
    });
    expect(storedChunks(sqlite).map(row => [row.id, row.case_ids])).toEqual(before);
  });

  it('prunes a failed chunk only with its stale run, and a terminal run is never re-opened', async () => {
    insertRun(sqlite, 'pruned');
    const id = await exhaustOneBlock('pruned', 'case-a');

    // A running run's failed chunk is retained through the whole 24-hour window.
    await recoverChunks(db, NOW + 23 * 3600_000);
    expect(storedChunks(sqlite).find(row => row.id === id)).toMatchObject({
      status: 'failed',
      attempts: SCHEDULER_MAX_PLATFORM_ATTEMPTS,
    });

    // Only a run that already left `running` is pruned, and nothing in production writes a
    // run back to `running` (no UPDATE benchmark_runs ... 'running' exists; a requeue starts
    // a brand-new run id). So there is no later initialization that could recreate the row.
    // The initialization marker the schedule pass already wrote names it for the prune,
    // exactly as a real completed run's does.
    sqlite
      .prepare("UPDATE benchmark_runs SET status = 'failed', completed_at = ? WHERE id = 'pruned'")
      .run(new Date(NOW).toISOString());
    await recoverChunks(db, NOW + 25 * 3600_000);
    expect(storedChunks(sqlite).find(row => row.id === id)).toBeUndefined();
    await scheduleRunChunks(db, {
      runId: 'pruned',
      entries: [{ model: 'cap/model', variant: 'high' }],
      repetitions: 1,
      caseIds: ['case-a'],
      chunkSize: 1,
    });
    // A terminal run's initialization is refused, so the pruned block is never recreated.
    expect(storedChunks(sqlite)).toEqual([]);
  });
});
