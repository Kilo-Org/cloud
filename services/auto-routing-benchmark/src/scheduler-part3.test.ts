import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { applyBenchmarkMigrations, sqliteD1 } from '../test/sqlite-d1';
import {
  beginPaidCase,
  clearUnbilledCase,
  cooldownModel,
  deferChunk,
  deferNoModelCallChunk,
  failChunk,
  finishChunk,
  getPaidCasePromptRevision,
  getPaidCaseStartedAt,
  hasUnsettledChunks,
  recoverChunks,
  restartPaidCase,
  scheduleRunChunks,
  schedulerConfig,
  startChunk,
  SCHEDULER_ACTIVE_LEASE_MS,
  SCHEDULER_INSERT_CHUNK_SQL,
  SCHEDULER_MATERIALIZED_LANES_SQL,
  SCHEDULER_MAX_PLATFORM_ATTEMPTS,
  SCHEDULER_EXHAUSTED_PENDING_SWEEP_MS,
} from './scheduler';
import type { SchedulerClaim } from './scheduler';
import {
  NOW,
  insertRun,
  storedChunks,
  liveChunks,
  storedChunk,
  claimMany,
  explainPlan,
  paidCase,
  independentEntries,
} from './scheduler.helpers';

describe('scheduler (production migrations and real SQLite)', () => {
  let directory: string;
  let filename: string;
  let sqlite: DatabaseSync;
  let db: D1Database;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    directory = mkdtempSync(join(tmpdir(), 'benchmark-scheduler-'));
    filename = join(directory, 'scheduler.sqlite');
    sqlite = new DatabaseSync(filename);
    applyBenchmarkMigrations(sqlite);
    sqlite
      .prepare('INSERT INTO benchmark_cutover (id, cutover_at) VALUES (1, ?)')
      .run('1970-01-01T00:00:00.000Z');
    db = sqliteD1(sqlite);
  });

  afterEach(() => {
    sqlite.close();
    rmSync(directory, { recursive: true, force: true });
    vi.useRealTimers();
  });

  it('does not spend a platform attempt on a wait that never reached the model', async () => {
    insertRun(sqlite, 'platform-wait');
    await scheduleRunChunks(db, {
      runId: 'platform-wait',
      entries: independentEntries(1),
      repetitions: 1,
      caseIds: ['case'],
      chunkSize: 1,
    });
    const config = schedulerConfig('{"slots":1}');
    const [claim] = await claimMany(db, config, 1, 'wait-claim');
    if (!claim) throw new Error('Expected a claim');
    await deferNoModelCallChunk(db, claim.id, claim.token, NOW);
    expect(storedChunk(sqlite, claim.id)).toMatchObject({ status: 'pending', attempts: 0 });
  });

  it('persists the paid-case guard across connection restart, lease recovery and token replacement', async () => {
    insertRun(sqlite, 'paid');
    await scheduleRunChunks(db, {
      runId: 'paid',
      entries: [{ model: 'paid/model', variant: 'low' }],
      repetitions: 1,
      caseIds: ['paid-case', 'unpaid-case'],
      chunkSize: 2,
    });
    const config = schedulerConfig('{"slots":1}');
    const [claim] = await claimMany(db, config, 1, 'paid');
    if (!claim) throw new Error('Expected the paid chunk');
    const key = paidCase(claim, 'paid-case');
    expect(await beginPaidCase(db, key)).toBe(false);
    expect(await startChunk(db, claim.id, claim.token, NOW)).toBe(true);
    for (const invalid of [
      { ...key, token: 'wrong-token' },
      { ...key, caseId: 'not-in-this-chunk' },
      { ...key, rep: 1 },
      { ...key, variant: 'high' },
      { ...key, model: 'another/model' },
      { ...key, runId: 'another-run' },
    ])
      expect(await beginPaidCase(db, invalid)).toBe(false);
    expect(sqlite.prepare('SELECT * FROM scheduler_executions').all()).toEqual([]);
    const admissions = await Promise.all(Array.from({ length: 16 }, () => beginPaidCase(db, key)));
    expect(admissions.filter(Boolean)).toHaveLength(1);
    expect(sqlite.prepare('SELECT * FROM scheduler_executions').all()).toEqual([
      {
        run_id: 'paid',
        model: claim.model,
        variant: 'low',
        rep: 0,
        case_id: 'paid-case',
        token: claim.token,
        started_at: NOW,
        prompt_revision: 2,
      },
    ]);
    sqlite.close();
    sqlite = new DatabaseSync(filename);
    db = sqliteD1(sqlite);
    expect(await beginPaidCase(db, key)).toBe(false);
    const recoveredAt = NOW + SCHEDULER_ACTIVE_LEASE_MS;
    vi.setSystemTime(recoveredAt);
    expect(await beginPaidCase(db, paidCase(claim, 'unpaid-case'))).toBe(false);
    await recoverChunks(db, recoveredAt);
    const [replacement] = await claimMany(db, config, 1, 'new-paid-token', recoveredAt);
    if (!replacement) throw new Error('Expected the recovered paid chunk');
    expect(await startChunk(db, replacement.id, replacement.token, recoveredAt)).toBe(true);
    expect(await beginPaidCase(db, paidCase(replacement, 'paid-case'))).toBe(false);
    expect(await getPaidCaseStartedAt(db, paidCase(replacement, 'paid-case'))).toBe(NOW);
    expect(await getPaidCaseStartedAt(db, paidCase(replacement, 'unpaid-case'))).toBeNull();
    expect(await beginPaidCase(db, paidCase(replacement, 'unpaid-case'))).toBe(true);
    expect(await beginPaidCase(db, paidCase(claim, 'unpaid-case'))).toBe(false);
    expect(
      sqlite
        .prepare('SELECT case_id, token, started_at FROM scheduler_executions ORDER BY case_id')
        .all()
    ).toEqual([
      { case_id: 'paid-case', token: claim.token, started_at: NOW },
      { case_id: 'unpaid-case', token: replacement.token, started_at: recoveredAt },
    ]);
  });

  it("restarts a ledgered case's paid start only for the token that opened it", async () => {
    insertRun(sqlite, 'restart');
    await scheduleRunChunks(db, {
      runId: 'restart',
      entries: independentEntries(1),
      repetitions: 1,
      caseIds: ['case'],
      chunkSize: 1,
    });
    const [claim] = await claimMany(db, schedulerConfig(), 1, 'restart');
    if (!claim) throw new Error('Expected a claim');
    expect(await startChunk(db, claim.id, claim.token, NOW)).toBe(true);
    const key = paidCase(claim, 'case');
    expect(await beginPaidCase(db, key, NOW)).toBe(true);
    expect(await restartPaidCase(db, { ...key, token: 'another-token' }, NOW + 1_000)).toBe(false);
    expect(await getPaidCaseStartedAt(db, key)).toBe(NOW);
    expect(await restartPaidCase(db, key, NOW + 2_000)).toBe(true);
    expect(await getPaidCaseStartedAt(db, key)).toBe(NOW + 2_000);
    await finishChunk(db, claim.id, claim.token);
    expect(await restartPaidCase(db, key, NOW + 3_000)).toBe(false);
    expect(await getPaidCaseStartedAt(db, key)).toBe(NOW + 2_000);
  });

  it('ledgers the prompt transport that opened a paid case, defaulting to the old one', async () => {
    insertRun(sqlite, 'revision');
    await scheduleRunChunks(db, {
      runId: 'revision',
      entries: independentEntries(1),
      repetitions: 1,
      caseIds: ['case', 'legacy'],
      chunkSize: 2,
    });
    const [claim] = await claimMany(db, schedulerConfig(), 1, 'revision');
    if (!claim) throw new Error('Expected a claim');
    expect(await startChunk(db, claim.id, claim.token, NOW)).toBe(true);
    const key = paidCase(claim, 'case');
    const legacy = paidCase(claim, 'legacy');
    expect(await getPaidCasePromptRevision(db, key)).toBeNull();
    expect(await beginPaidCase(db, key, NOW)).toBe(true);
    expect(await getPaidCasePromptRevision(db, key)).toBe(2);
    // A worker deployed before the column existed leaves the default.
    sqlite
      .prepare(`INSERT INTO scheduler_executions (run_id, model, variant, rep, case_id, token, started_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)`)
      .run(
        legacy.runId,
        legacy.model,
        legacy.variant,
        legacy.rep,
        legacy.caseId,
        legacy.token,
        NOW
      );
    expect(await getPaidCasePromptRevision(db, legacy)).toBe(1);
  });

  it('keys paid-case admission separately by exact variant and repetition', async () => {
    insertRun(sqlite, 'paid-identities');
    await scheduleRunChunks(db, {
      runId: 'paid-identities',
      entries: [
        { model: 'same/model', variant: 'low' },
        { model: 'same/model', variant: 'high' },
      ],
      repetitions: 2,
      caseIds: ['same-case'],
      chunkSize: 1,
    });
    const claims = await claimMany(db, schedulerConfig(), 8, 'identities');
    expect(claims).toHaveLength(4);
    for (const claim of claims) {
      expect(await startChunk(db, claim.id, claim.token, NOW)).toBe(true);
      expect(await beginPaidCase(db, paidCase(claim, 'same-case'))).toBe(true);
      expect(await beginPaidCase(db, paidCase(claim, 'same-case'))).toBe(false);
    }
    expect(
      sqlite.prepare('SELECT variant, rep FROM scheduler_executions ORDER BY variant, rep').all()
    ).toEqual([
      { variant: 'high', rep: 0 },
      { variant: 'high', rep: 1 },
      { variant: 'low', rep: 0 },
      { variant: 'low', rep: 1 },
    ]);
  });

  it('storage smoke: recycles fast-run slots immediately while a heterogeneous slow chunk stays active', async () => {
    insertRun(sqlite, 'slow');
    insertRun(sqlite, 'fast', { router: 'frontier' });
    await scheduleRunChunks(db, {
      runId: 'slow',
      entries: [{ model: 'slow/model', variant: 'high' }],
      repetitions: 1,
      caseIds: ['slow-a', 'slow-b', 'slow-c', 'slow-d'],
      chunkSize: 4,
    });
    await scheduleRunChunks(db, {
      runId: 'fast',
      entries: independentEntries(6),
      repetitions: 1,
      caseIds: ['fast-case'],
      chunkSize: 1,
    });
    const config = schedulerConfig('{"slots":3}');
    const initial = await claimMany(db, config, 12, 'smoke-initial');
    expect(initial).toHaveLength(3);
    const slow = initial.find(claim => claim.run_id === 'slow');
    if (!slow) throw new Error('Expected the slow chunk to hold one slot');
    await Promise.all(initial.map(claim => startChunk(db, claim.id, claim.token, NOW)));
    let fast = initial.filter(claim => claim.run_id === 'fast');
    let completed = 0;
    const occupiedCounts = [liveChunks(sqlite).length];
    while (fast.length > 0) {
      for (const claim of fast) {
        expect(await beginPaidCase(db, paidCase(claim, 'fast-case'))).toBe(true);
        await finishChunk(db, claim.id, claim.token);
        completed++;
      }
      const next = await claimMany(db, config, 10, `smoke-refill-${completed}`);
      expect(next.every(claim => claim.run_id === 'fast')).toBe(true);
      expect(next.length).toBe(Math.min(2, 6 - completed));
      expect(storedChunk(sqlite, slow.id)).toMatchObject({
        status: 'active',
        token: slow.token,
        slot: slow.slot,
      });
      occupiedCounts.push(liveChunks(sqlite).length);
      await Promise.all(next.map(claim => startChunk(db, claim.id, claim.token, NOW)));
      fast = next;
    }
    expect(completed).toBe(6);
    expect(occupiedCounts).toEqual([3, 3, 3, 1]);
    expect(
      storedChunks(sqlite).filter(row => row.run_id === 'fast' && row.status === 'completed')
    ).toHaveLength(6);
    expect(sqlite.prepare('SELECT * FROM scheduler_executions').all()).toHaveLength(6);
    expect(liveChunks(sqlite)).toHaveLength(1);
    await finishChunk(db, slow.id, slow.token);
    expect(liveChunks(sqlite)).toEqual([]);
  });

  it.each([
    { status: 'completed', release: 'finish' },
    { status: 'completed', release: 'expiry' },
    { status: 'failed', release: 'finish' },
    { status: 'failed', release: 'expiry' },
  ] as const)(
    'retains terminal $status run accounting until active $release while releasing queued work',
    async ({ status, release }) => {
      insertRun(sqlite, 'terminal');
      await scheduleRunChunks(db, {
        runId: 'terminal',
        entries: [
          { model: 'a/held', variant: '' },
          { model: 'b/queued', variant: '' },
        ],
        repetitions: 1,
        caseIds: ['case'],
        chunkSize: 1,
      });
      const config = schedulerConfig('{"slots":3,"modelConcurrency":1}');
      const initial = await claimMany(db, config, 2, 'terminal');
      const active = initial.find(claim => claim.model === 'a/held');
      const queued = initial.find(claim => claim.model === 'b/queued');
      if (!active || !queued)
        throw new Error('Expected active and queued terminal-run reservations');
      expect(await startChunk(db, active.id, active.token, NOW)).toBe(true);
      const held = storedChunk(sqlite, active.id);
      sqlite.prepare('UPDATE benchmark_runs SET status = ? WHERE id = ?').run(status, 'terminal');
      expect(await beginPaidCase(db, paidCase(active, 'case'))).toBe(false);
      expect(sqlite.prepare('SELECT * FROM scheduler_executions').all()).toEqual([]);
      expect(await recoverChunks(db, NOW + 1)).toEqual([]);
      expect(storedChunk(sqlite, active.id)).toEqual(held);
      expect(storedChunk(sqlite, queued.id)).toMatchObject({
        status: 'completed',
        slot: null,
        token: null,
        lease_until: 0,
      });
      expect(await startChunk(db, queued.id, queued.token, NOW + 1)).toBe(false);
      insertRun(sqlite, 'successor');
      await scheduleRunChunks(db, {
        runId: 'successor',
        entries: [
          { model: 'a/held', variant: 'high' },
          { model: 'c/successor', variant: '' },
          { model: 'd/successor', variant: '' },
          { model: 'e/successor', variant: '' },
        ],
        repetitions: 1,
        caseIds: ['case'],
        chunkSize: 1,
      });
      const successors = await claimMany(db, config, 10, 'successor', NOW + 1);
      expect(successors.map(claim => claim.model).sort()).toEqual(['c/successor', 'd/successor']);
      expect(liveChunks(sqlite)).toHaveLength(3);
      expect(successors.every(claim => claim.slot !== active.slot)).toBe(true);
      let now = NOW + 1;
      if (release === 'finish') {
        await finishChunk(db, active.id, active.token);
      } else {
        now = NOW + SCHEDULER_ACTIVE_LEASE_MS;
        expect(await recoverChunks(db, now - 1)).toEqual([]);
        expect(storedChunk(sqlite, active.id)).toEqual(held);
        expect(await recoverChunks(db, now)).toEqual([]);
      }
      expect(storedChunk(sqlite, active.id)).toMatchObject({
        status: 'completed',
        slot: null,
        lease_until: 0,
      });
      const [reused] = await claimMany(db, config, 5, 'terminal-release', now);
      expect(reused).toMatchObject({ model: 'a/held', variant: 'high', slot: active.slot });
      expect(liveChunks(sqlite)).toHaveLength(3);
    }
  );

  it('completes fully reused chunks before the initialization marker while leaving partial exact identities pending', async () => {
    insertRun(sqlite, 'reuse');
    insertRun(sqlite, 'prior', { router: 'frontier' });
    sqlite.prepare("UPDATE benchmark_runs SET status = 'completed' WHERE id = 'prior'").run();
    const result = sqlite.prepare(`
      INSERT INTO case_results (run_id, model, variant, case_id, rep, score, latency_ms)
      VALUES (?, ?, ?, ?, ?, 1, 1)
    `);
    for (const caseId of ['full-a', 'full-b', 'partial-a']) {
      result.run('reuse', 'shared/model', 'low', caseId, 0);
    }
    result.run('reuse', 'shared/model', 'high', 'full-a', 0);
    result.run('reuse', 'shared/model', 'low', 'full-a', 1);
    for (const caseId of ['missing-a', 'missing-b']) {
      result.run('prior', 'shared/model', 'low', caseId, 0);
      result.run('reuse', 'another/model', 'low', caseId, 0);
    }
    sqlite.exec(`
      CREATE TRIGGER reused_chunk_completed_before_init
      BEFORE INSERT ON scheduler_runs
      WHEN NEW.run_id = 'reuse' AND NOT EXISTS (
        SELECT 1 FROM scheduler_chunks
        WHERE run_id = 'reuse' AND model = 'shared/model' AND variant = 'low'
          AND rep = 0 AND chunk = 0 AND status = 'completed'
      )
      BEGIN
        SELECT RAISE(ABORT, 'Fully reused chunk was not completed before scheduler initialization');
      END;
    `);
    await scheduleRunChunks(db, {
      runId: 'reuse',
      entries: [
        { model: 'shared/model', variant: 'low' },
        { model: 'shared/model', variant: 'high' },
      ],
      repetitions: 2,
      caseIds: ['full-a', 'full-b', 'partial-a', 'partial-b', 'missing-a', 'missing-b'],
      chunkSize: 2,
    });
    const rows = storedChunks(sqlite);
    expect(rows).toHaveLength(12);
    const completed = rows.filter(row => row.status === 'completed');
    expect(completed).toHaveLength(1);
    expect(completed[0]).toMatchObject({
      run_id: 'reuse',
      model: 'shared/model',
      variant: 'low',
      rep: 0,
      chunk: 0,
      slot: null,
    });
    expect(rows.filter(row => row.status === 'pending')).toHaveLength(11);
    expect(sqlite.prepare('SELECT * FROM scheduler_runs').all()).toEqual([{ run_id: 'reuse' }]);
    const claims = await claimMany(
      db,
      schedulerConfig('{"slots":20,"modelConcurrency":20}'),
      20,
      'reuse'
    );
    expect(claims).toHaveLength(11);
    expect(claims.some(claim => claim.id === completed[0]?.id)).toBe(false);
    expect(
      claims.find(claim => claim.variant === 'low' && claim.rep === 0 && claim.chunk === 1)
        ?.case_ids
    ).toBe('["partial-a","partial-b"]');
    expect(
      claims.find(claim => claim.variant === 'low' && claim.rep === 0 && claim.chunk === 2)
        ?.case_ids
    ).toBe('["missing-a","missing-b"]');
  });

  it('bounds materialization reads by the chunk and the run instead of the backlog', () => {
    const insertPlan = explainPlan(sqlite, SCHEDULER_INSERT_CHUNK_SQL);
    expect(insertPlan).toContain(
      'SEARCH case_results USING COVERING INDEX sqlite_autoindex_case_results_1 (run_id=? AND model=? AND variant=? AND case_id=? AND rep=?)'
    );
    expect(insertPlan).toContain(
      'SEARCH benchmark_runs USING INDEX sqlite_autoindex_benchmark_runs_1 (id=?)'
    );
    expect(insertPlan).not.toContain('SCAN case_results');
    // Materialization stays one insert per row: the block guard is a run-scoped read done
    // once per pass, not a per-row scan over the chunk table.
    expect(insertPlan).not.toContain('scheduler_chunks');
    // Seed representative history so ANALYZE has statistics to plan with.
    insertRun(sqlite, 'plan-run');
    for (let i = 0; i < 20; i += 1) {
      insertRun(sqlite, `history-run-${i}`);
    }
    const insertChunkRow = sqlite.prepare(`
      INSERT INTO scheduler_chunks (
        id, run_id, model, variant, providers, rep, chunk, case_ids, status
      ) VALUES (?, ?, ?, ?, '[]', ?, ?, '[]', ?)
    `);
    for (let i = 0; i < 20; i += 1) {
      for (let model = 0; model < 4; model += 1) {
        insertChunkRow.run(
          `history-${i}-${model}`,
          `history-run-${i}`,
          `history/model-${model}`,
          '',
          0,
          model,
          i % 2 === 0 ? 'completed' : 'failed'
        );
      }
    }
    for (let model = 0; model < 8; model += 1) {
      for (let chunk = 0; chunk < 5; chunk += 1) {
        insertChunkRow.run(
          `plan-${model}-${chunk}`,
          'plan-run',
          `plan/model-${model}`,
          chunk % 2 === 0 ? '' : 'high',
          chunk % 2,
          Math.floor(chunk / 2),
          chunk === 4 ? 'queued' : 'pending'
        );
      }
    }
    for (const analyzed of [false, true]) {
      if (analyzed) sqlite.exec('ANALYZE');
      const lanesPlan = explainPlan(sqlite, SCHEDULER_MATERIALIZED_LANES_SQL);
      expect(lanesPlan).toContain(
        'SEARCH scheduler_chunks USING COVERING INDEX IX_scheduler_chunks_run_lane (run_id=?)'
      );
      expect(lanesPlan).not.toContain('SCAN scheduler_chunks');
      expect(lanesPlan).not.toContain('USE TEMP B-TREE FOR GROUP BY');
    }
  });

  it('folds setup reads and the run status read into materialization batches', async () => {
    insertRun(sqlite, 'batch-status');
    const caseIds = Array.from({ length: 101 }, (_, index) => `case-${index}`);
    let roundTrips = 0;
    const counted = sqliteD1(sqlite, () => {
      roundTrips += 1;
    });
    const scheduled = await scheduleRunChunks(counted, {
      runId: 'batch-status',
      entries: [{ model: 'batch/model', variant: '' }],
      repetitions: 1,
      caseIds,
      chunkSize: 1,
    });
    expect(scheduled).toBe(true);
    expect(storedChunks(sqlite)).toHaveLength(101);
    // One batched setup read (marker, materialized lanes) plus one round trip per batch (50, 50, 1).
    expect(roundTrips).toBe(4);

    // An exact batch-size multiple commits its final batch with the scheduler_runs marker
    // without an extra empty trailing batch.
    insertRun(sqlite, 'batch-exact');
    let exactRoundTrips = 0;
    const countedExact = sqliteD1(sqlite, () => {
      exactRoundTrips += 1;
    });
    const exactScheduled = await scheduleRunChunks(countedExact, {
      runId: 'batch-exact',
      entries: [{ model: 'batch/model', variant: '' }],
      repetitions: 1,
      caseIds: Array.from({ length: 100 }, (_, index) => `exact-${index}`),
      chunkSize: 1,
    });
    expect(exactScheduled).toBe(true);
    expect(
      sqlite
        .prepare("SELECT COUNT(*) AS n FROM scheduler_chunks WHERE run_id = 'batch-exact'")
        .get()
    ).toEqual({ n: 100 });
    expect(
      sqlite.prepare("SELECT run_id FROM scheduler_runs WHERE run_id = 'batch-exact'").get()
    ).toEqual({ run_id: 'batch-exact' });
    // One batched setup read plus two write batches (50, 50 + marker).
    expect(exactRoundTrips).toBe(3);
  });

  it("guards every materialization write atomically on the run's status", async () => {
    insertRun(sqlite, 'status-race');
    const block = { model: 'guard/model', variant: 'high' };
    let batchCalls = 0;
    const racing = {
      prepare(sqlText: string) {
        return db.prepare(sqlText);
      },
      exec(sqlText: string) {
        return db.exec(sqlText);
      },
      batch(list: D1PreparedStatement[]) {
        batchCalls += 1;
        // Let the setup batch observe `running`, then transition out of `running` right
        // before the write batch commits: the guards inside the batch must make every write a no-op.
        if (batchCalls >= 2) {
          sqlite
            .prepare("UPDATE benchmark_runs SET status = 'failed' WHERE id = 'status-race'")
            .run();
        }
        return db.batch(list);
      },
    } as unknown as D1Database;
    const scheduled = await scheduleRunChunks(racing, {
      runId: 'status-race',
      entries: [block],
      repetitions: 1,
      caseIds: ['case-a'],
      chunkSize: 1,
    });
    expect(scheduled).toBe(false);
    expect(storedChunks(sqlite)).toEqual([]);
    expect(sqlite.prepare('SELECT * FROM scheduler_runs').all()).toEqual([]);
  });

  it("guards a first plan's fingerprint persistence on the run's status", async () => {
    insertRun(sqlite, 'persist-race');
    const block = { model: 'guard/model', variant: 'high' };
    const laneKey = JSON.stringify([block.model, block.variant, 0]);
    let batchCalls = 0;
    const racing = {
      prepare(sqlText: string) {
        return db.prepare(sqlText);
      },
      exec(sqlText: string) {
        return db.exec(sqlText);
      },
      batch(list: D1PreparedStatement[]) {
        batchCalls += 1;
        // The run leaves `running` just before its first write batch would persist the plan
        // version and write its chunks; every write in the batch must be a no-op.
        if (batchCalls >= 2) {
          sqlite
            .prepare("UPDATE benchmark_runs SET status = 'failed' WHERE id = 'persist-race'")
            .run();
        }
        return db.batch(list);
      },
    } as unknown as D1Database;
    const scheduled = await scheduleRunChunks(racing, {
      runId: 'persist-race',
      entries: [block],
      repetitions: 1,
      caseIds: ['case-a'],
      chunkSize: 1,
      laneCaseIds: new Map([[laneKey, ['case-a']]]),
    });
    expect(scheduled).toBe(false);
    expect(storedChunks(sqlite)).toEqual([]);
    expect(sqlite.prepare('SELECT * FROM scheduler_runs').all()).toEqual([]);
    expect(
      sqlite.prepare("SELECT plan_fingerprint FROM benchmark_runs WHERE id = 'persist-race'").get()
    ).toEqual({ plan_fingerprint: null });
  });

  it("guards a replan's fingerprint invalidation on the run's status", async () => {
    insertRun(sqlite, 'replan-race');
    sqlite
      .prepare(
        "UPDATE benchmark_runs SET plan_fingerprint = 'previous-plan' WHERE id = 'replan-race'"
      )
      .run();
    const block = { model: 'guard/model', variant: 'high' };
    const laneKey = JSON.stringify([block.model, block.variant, 0]);
    const caseIds = Array.from({ length: 51 }, (_, index) => `replan-case-${index}`);
    let batchCalls = 0;
    const racing = {
      prepare(sqlText: string) {
        return db.prepare(sqlText);
      },
      exec(sqlText: string) {
        return db.exec(sqlText);
      },
      batch(list: D1PreparedStatement[]) {
        batchCalls += 1;
        // The first non-final write batch would clear the old plan version and write its 50
        // relocated chunks; transitioning out of `running` just before it commits must leave
        // both the old fingerprint and the chunk table untouched.
        if (batchCalls >= 2) {
          sqlite
            .prepare("UPDATE benchmark_runs SET status = 'failed' WHERE id = 'replan-race'")
            .run();
        }
        return db.batch(list);
      },
    } as unknown as D1Database;
    const scheduled = await scheduleRunChunks(racing, {
      runId: 'replan-race',
      entries: [block],
      repetitions: 1,
      caseIds,
      chunkSize: 1,
      laneCaseIds: new Map([[laneKey, caseIds]]),
    });
    expect(scheduled).toBe(false);
    expect(storedChunks(sqlite)).toEqual([]);
    expect(sqlite.prepare('SELECT * FROM scheduler_runs').all()).toEqual([]);
    expect(
      sqlite.prepare("SELECT plan_fingerprint FROM benchmark_runs WHERE id = 'replan-race'").get()
    ).toEqual({ plan_fingerprint: 'previous-plan' });
  });

  it('terminalizes a pending block already over its cap, for a platform and a user run', async () => {
    // Rows an earlier build wrote can be `pending` at or above the cap this build enforces:
    // `claimScheduledChunks` refuses them, so nothing would retire them and their run would hold
    // a queue slot (and a paid request) forever. The recovery pass moves them to `failed`, which
    // is where the lane-failure record and run finalization pick them up — the same terminal
    // state the cap path produces, with no deploy script involved.
    for (const [purposeIndex, purpose] of (['platform', 'user'] as const).entries()) {
      const runId = `over-cap-${purpose}`;
      // The legacy sweep is cadence-bound; each run's recovery pass gets its own window.
      const recoverAt = NOW + 1 + purposeIndex * (SCHEDULER_EXHAUSTED_PENDING_SWEEP_MS + 1);
      insertRun(sqlite, runId, { purpose });
      await scheduleRunChunks(db, {
        runId,
        entries: [
          { model: 'over/model', variant: '' },
          { model: 'normal/model', variant: '' },
        ],
        repetitions: 1,
        caseIds: ['case-a'],
        chunkSize: 1,
      });
      // The old six-attempt rule left this block at 3 attempts.
      sqlite
        .prepare(
          "UPDATE scheduler_chunks SET attempts = 3 WHERE run_id = ? AND model = 'over/model'"
        )
        .run(runId);

      // It is not selectable, so a dispatch pass takes only the healthy block — and the run is
      // still unsettled, which is exactly the wedge the recovery pass has to clear.
      const claims = await claimMany(db, schedulerConfig('{"slots":4}'), 4, `pre-${purpose}`, NOW);
      expect(claims.map(claim => claim.model)).toEqual(['normal/model']);
      expect(await hasUnsettledChunks(db, runId)).toBe(true);

      const failed = await recoverChunks(db, recoverAt);

      expect(
        sqlite
          .prepare("SELECT status FROM scheduler_chunks WHERE run_id = ? AND model = 'over/model'")
          .get(runId)
      ).toEqual({ status: 'failed' });
      // Reported once for the lane-failure record, which is what lets the run finish.
      expect(failed.filter(row => row.run_id === runId).map(row => row.model)).toEqual([
        'over/model',
      ]);
      // Dispatch records the lane failure from that report; the next pass then has nothing to
      // re-report, so a terminal block is never revisited.
      sqlite
        .prepare(
          `INSERT INTO run_lane_failures (run_id, model, variant, rep, chunk, failed_at, failure_class)
          VALUES (?, 'over/model', '', 0, 0, ?, 'unknown')`
        )
        .run(runId, new Date(NOW).toISOString());
      expect(await recoverChunks(db, recoverAt + 1)).toEqual([]);
      // The healthy block completes normally and the run has nothing unsettled left.
      const healthyClaim = claims[0];
      if (!healthyClaim) throw new Error('Expected the healthy claim');
      expect(await startChunk(db, healthyClaim.id, healthyClaim.token, NOW + 1)).toBe(true);
      await finishChunk(db, healthyClaim.id, healthyClaim.token);
      expect(await hasUnsettledChunks(db, runId)).toBe(false);
    }
  });

  it('does not repeatedly report failed chunks from lanes already recorded in run_lane_failures', async () => {
    insertRun(sqlite, 'failed-lanes');
    await scheduleRunChunks(db, {
      runId: 'failed-lanes',
      entries: [
        { model: 'shared/model', variant: 'low' },
        { model: 'shared/model', variant: 'high' },
      ],
      repetitions: 2,
      caseIds: ['case-a', 'case-b'],
      chunkSize: 1,
    });
    sqlite
      .prepare("UPDATE scheduler_chunks SET status = 'failed', attempts = ?")
      .run(SCHEDULER_MAX_PLATFORM_ATTEMPTS);
    const recordFailure = sqlite.prepare(`
      INSERT INTO run_lane_failures (run_id, model, variant, rep, chunk, failed_at)
      VALUES ('failed-lanes', 'shared/model', ?, ?, 0, ?)
    `);
    recordFailure.run('low', 0, new Date(NOW).toISOString());
    recordFailure.run('high', 1, new Date(NOW).toISOString());
    const failed = await recoverChunks(db, NOW);
    expect(failed.map(claim => claim.id).sort()).toEqual(
      [
        JSON.stringify(['failed-lanes', 'shared/model', 'high', 0, 0]),
        JSON.stringify(['failed-lanes', 'shared/model', 'high', 0, 1]),
        JSON.stringify(['failed-lanes', 'shared/model', 'low', 1, 0]),
        JSON.stringify(['failed-lanes', 'shared/model', 'low', 1, 1]),
      ].sort()
    );
    expect(storedChunks(sqlite).filter(row => row.status === 'failed')).toHaveLength(8);
    recordFailure.run('low', 1, new Date(NOW).toISOString());
    recordFailure.run('high', 0, new Date(NOW).toISOString());
    expect(await recoverChunks(db, NOW)).toEqual([]);
    expect(storedChunks(sqlite).filter(row => row.status === 'failed')).toHaveLength(8);
  });

  it('settles the owned configuration stop without exposing a failed chunk to recovery', async () => {
    insertRun(sqlite, 'configuration-stop');
    await scheduleRunChunks(db, {
      runId: 'configuration-stop',
      entries: [{ model: 'vendor/model', variant: null }],
      repetitions: 1,
      caseIds: ['case-a'],
      chunkSize: 1,
    });
    const [claim] = await claimMany(db, schedulerConfig('{}'), 1, 'configuration-stop');
    if (!claim) throw new Error('Missing configuration stop claim');
    expect(await startChunk(db, claim.id, claim.token, NOW)).toBe(true);

    expect(await failChunk(db, claim.id, 'stale-token', 'server_misconfigured')).toBe(false);
    expect(storedChunk(sqlite, claim.id).status).toBe('active');
    expect(sqlite.prepare('SELECT failure_class FROM run_lane_failures').all()).toEqual([]);

    sqlite.exec(`
      CREATE TRIGGER reject_failed_chunk BEFORE UPDATE OF status ON scheduler_chunks
      WHEN NEW.status = 'failed'
      BEGIN SELECT RAISE(ABORT, 'chunk write failed'); END
    `);
    await expect(failChunk(db, claim.id, claim.token, 'server_misconfigured')).rejects.toThrow(
      'chunk write failed'
    );
    expect(storedChunk(sqlite, claim.id).status).toBe('active');
    expect(sqlite.prepare('SELECT failure_class FROM run_lane_failures').all()).toEqual([]);
    sqlite.exec('DROP TRIGGER reject_failed_chunk');

    const recoveries: Promise<SchedulerClaim[]>[] = [];
    const observedDb = sqliteD1(sqlite, () => {
      recoveries.push(recoverChunks(db, NOW));
    });
    expect(await failChunk(observedDb, claim.id, claim.token, 'server_misconfigured')).toBe(true);
    expect((await Promise.all(recoveries)).flat()).toEqual([]);
    expect(await recoverChunks(db, NOW)).toEqual([]);
    expect(storedChunk(sqlite, claim.id).status).toBe('failed');
    expect(sqlite.prepare('SELECT failure_class FROM run_lane_failures').all()).toEqual([
      { failure_class: 'server_misconfigured' },
    ]);
  });

  it('cools only the throttled model across runs, even where other models share its providers', async () => {
    insertRun(sqlite, 'a-cooldown');
    await scheduleRunChunks(db, {
      runId: 'a-cooldown',
      entries: [
        { model: 'a/throttled', variant: 'high' },
        { model: 'a/throttled', variant: 'low' },
        { model: 'b/same-providers', variant: '' },
        { model: 'c/same-providers', variant: '' },
      ],
      repetitions: 1,
      caseIds: ['case-a', 'case-b'],
      chunkSize: 1,
    });
    const config = schedulerConfig('{"slots":1}');
    const [throttled] = await claimMany(db, config, 1, 'throttled');
    if (!throttled) throw new Error('Expected the throttled chunk');
    expect(throttled).toMatchObject({ model: 'a/throttled', variant: 'high' });
    insertRun(sqlite, 'z-other-run', { router: 'frontier' });
    await scheduleRunChunks(db, {
      runId: 'z-other-run',
      entries: [
        { model: 'a/throttled', variant: 'high' },
        { model: 'z/same-providers', variant: '' },
      ],
      repetitions: 1,
      caseIds: ['case-a'],
      chunkSize: 1,
    });
    // Rows and a provider cooldown the previous worker wrote.
    sqlite.prepare(`UPDATE scheduler_chunks SET providers = '["deepinfra","fireworks"]'`).run();
    const until = NOW + 1000;
    sqlite
      .prepare("INSERT INTO scheduler_cooldowns (scope, key, until) VALUES ('provider', ?, ?)")
      .run('deepinfra', until);
    await cooldownModel(db, throttled.model, until);
    const cooldowns = () =>
      sqlite
        .prepare(
          "SELECT scope, key, until FROM scheduler_cooldowns WHERE scope IN ('model', 'provider') ORDER BY scope, key"
        )
        .all();
    expect(cooldowns()).toEqual([
      { scope: 'model', key: 'a/throttled', until },
      { scope: 'provider', key: 'deepinfra', until },
    ]);
    // The throttled chunk keeps its own schedule: cooling is a dispatch filter, not
    // a rewrite of every pending row that shares the model.
    expect(storedChunks(sqlite).every(row => row.available_at === 0)).toBe(true);
    await cooldownModel(db, throttled.model, NOW + 500);
    expect(cooldowns()).toEqual([
      { scope: 'model', key: 'a/throttled', until },
      { scope: 'provider', key: 'deepinfra', until },
    ]);
    expect(await startChunk(db, throttled.id, throttled.token, NOW)).toBe(true);
    await finishChunk(db, throttled.id, throttled.token);
    const unthrottled: string[] = [];
    for (let index = 0; index < 5; index++) {
      const [claim] = await claimMany(db, config, 1, `unthrottled-${index}`);
      if (!claim) throw new Error('Expected models sharing the providers to remain runnable');
      unthrottled.push(claim.model);
      expect(await startChunk(db, claim.id, claim.token, NOW)).toBe(true);
      await finishChunk(db, claim.id, claim.token);
    }
    expect(unthrottled.sort()).toEqual([
      'b/same-providers',
      'b/same-providers',
      'c/same-providers',
      'c/same-providers',
      'z/same-providers',
    ]);
    expect(await claimMany(db, config, 3, 'cooldown-wait', until - 1)).toEqual([]);
    const available = await claimMany(db, config, 1, 'cooldown-elapsed', until);
    expect(available.map(claim => claim.model)).toEqual(['a/throttled']);
    expect(await recoverChunks(db, until)).toEqual([]);
    expect(cooldowns()).toEqual([]);
  });

  it('clears only the exact unbilled admission token and cannot erase its replacement admission', async () => {
    insertRun(sqlite, 'unbilled');
    await scheduleRunChunks(db, {
      runId: 'unbilled',
      entries: [{ model: 'paid/model', variant: 'low' }],
      repetitions: 1,
      caseIds: ['unbilled-case', 'other-case'],
      chunkSize: 2,
    });
    const config = schedulerConfig('{"slots":1}');
    const [original] = await claimMany(db, config, 1, 'original-admission');
    if (!original) throw new Error('Expected the unbilled admission chunk');
    expect(await startChunk(db, original.id, original.token, NOW)).toBe(true);
    const key = paidCase(original, 'unbilled-case');
    expect(await beginPaidCase(db, key)).toBe(true);
    expect(await beginPaidCase(db, paidCase(original, 'other-case'))).toBe(true);
    const before = sqlite.prepare('SELECT * FROM scheduler_executions ORDER BY case_id').all();
    for (const invalid of [
      { ...key, token: 'another-token' },
      { ...key, caseId: 'another-case' },
      { ...key, variant: 'high' },
      { ...key, rep: 1 },
      { ...key, model: 'another/model' },
      { ...key, runId: 'another-run' },
    ])
      await clearUnbilledCase(db, invalid);
    expect(sqlite.prepare('SELECT * FROM scheduler_executions ORDER BY case_id').all()).toEqual(
      before
    );
    expect(await beginPaidCase(db, key)).toBe(false);
    await clearUnbilledCase(db, key);
    expect(sqlite.prepare('SELECT case_id FROM scheduler_executions').all()).toEqual([
      { case_id: 'other-case' },
    ]);
    expect(await beginPaidCase(db, key)).toBe(true);
    const now = NOW + SCHEDULER_ACTIVE_LEASE_MS;
    vi.setSystemTime(now);
    await recoverChunks(db, now);
    const [replacement] = await claimMany(db, config, 1, 'replacement-admission', now);
    if (!replacement) throw new Error('Expected a replacement chunk admission');
    expect(await startChunk(db, replacement.id, replacement.token, now)).toBe(true);
    const replacementKey = paidCase(replacement, 'unbilled-case');
    await clearUnbilledCase(db, replacementKey);
    expect(await beginPaidCase(db, replacementKey)).toBe(false);
    await clearUnbilledCase(db, key);
    expect(await beginPaidCase(db, replacementKey)).toBe(true);
    const replaced = sqlite
      .prepare('SELECT case_id, token FROM scheduler_executions ORDER BY case_id')
      .all();
    expect(replaced).toEqual([
      { case_id: 'other-case', token: original.token },
      { case_id: 'unbilled-case', token: replacement.token },
    ]);
    await clearUnbilledCase(db, key);
    expect(
      sqlite.prepare('SELECT case_id, token FROM scheduler_executions ORDER BY case_id').all()
    ).toEqual(replaced);
    expect(await beginPaidCase(db, replacementKey)).toBe(false);
  });

  it('DLQ deferral releases queued work but cannot revoke the same token after it starts', async () => {
    insertRun(sqlite, 'dlq');
    await scheduleRunChunks(db, {
      runId: 'dlq',
      entries: independentEntries(1),
      repetitions: 1,
      caseIds: ['case'],
      chunkSize: 1,
    });
    const [queued] = await claimMany(db, schedulerConfig(), 1, 'dlq-queued');
    if (!queued) throw new Error('Expected queued claim');
    await deferChunk(db, queued.id, queued.token, NOW, true);
    expect(storedChunk(sqlite, queued.id).status).toBe('pending');
    const [active] = await claimMany(db, schedulerConfig(), 1, 'dlq-active');
    if (!active) throw new Error('Expected replacement claim');
    expect(await startChunk(db, active.id, active.token, NOW)).toBe(true);
    await deferChunk(db, active.id, active.token, NOW, true);
    expect(storedChunk(sqlite, active.id)).toMatchObject({ status: 'active', token: active.token });
  });

});
