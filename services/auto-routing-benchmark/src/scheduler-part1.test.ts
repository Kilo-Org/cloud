import type { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { sqliteD1 } from '../test/sqlite-d1';
import {
  acquireInitializationLease,
  renewDispatchLease,
  beginPaidCase,
  claimScheduledChunks,
  deferChunk,
  finishChunk,
  failScheduledEntry,
  getPaidCaseStartedAt,
  recoverChunks,
  restartPaidCase,
  scheduleRunChunks,
  schedulerConfig,
  startChunk,
  SCHEDULER_ACTIVE_LEASE_MS,
  SCHEDULER_DISPATCH_LEASE_MS,
  SCHEDULER_LANE_CANDIDATES_SQL,
  SCHEDULER_LANE_HEADS_SQL,
  SCHEDULER_LIVE_SQL,
  SCHEDULER_QUEUE_LEASE_MS,
} from './scheduler';
import {
  NOW,
  insertRun,
  storedChunks,
  liveChunks,
  storedChunk,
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

  it('uses safe defaults and rejects a configured budget above the container ceiling', () => {
    expect(schedulerConfig()).toEqual({
      slots: 250,
      modelConcurrency: 12,
      modelLimits: {},
      shares: {
        'efficient/platform': 2,
        'frontier/platform': 2,
        'efficient/user': 1,
        'frontier/user': 1,
      },
    });
    expect(() => schedulerConfig('{"slots":251}')).toThrow();
    expect(() => schedulerConfig('{"slots":0}')).toThrow();
    expect(() => schedulerConfig('{"slots":1.5}')).toThrow();
  });

  it('persists exact variant, repetition and chunk membership idempotently', async () => {
    insertRun(sqlite, 'run');
    const input = {
      runId: 'run',
      entries: [
        { model: 'shared/model', variant: null },
        { model: 'shared/model', variant: 'high' },
      ],
      repetitions: 2,
      caseIds: ['case-a', 'case-b', 'case-c'],
      chunkSize: 2,
    };
    await Promise.all([scheduleRunChunks(db, input), scheduleRunChunks(db, input)]);
    const rows = storedChunks(sqlite);
    expect(rows).toHaveLength(8);
    for (const variant of ['', 'high']) {
      for (const rep of [0, 1]) {
        const chunks = rows.filter(row => row.variant === variant && row.rep === rep);
        expect(chunks.map(row => JSON.parse(row.case_ids))).toEqual([
          ['case-a', 'case-b'],
          ['case-c'],
        ]);
        expect(chunks.map(row => row.id)).toEqual(
          [0, 1].map(chunk => JSON.stringify(['run', 'shared/model', variant, rep, chunk]))
        );
      }
    }
    expect(
      rows.every(row => row.status === 'pending' && row.slot === null && row.token === null)
    ).toBe(true);
    await scheduleRunChunks(db, { ...input, caseIds: ['different-case'] });
    expect(storedChunks(sqlite)).toEqual(rows);
  });

  it('terminates every repetition of one unavailable exact pair without releasing its paid ledger or other work', async () => {
    for (const runId of ['run', 'other-run']) {
      insertRun(sqlite, runId, { purpose: runId === 'other-run' ? 'user' : 'platform' });
      await scheduleRunChunks(db, {
        runId,
        entries: [
          { model: 'shared/model', variant: 'low' },
          { model: 'shared/model', variant: 'high' },
          { model: 'other/model', variant: null },
        ],
        repetitions: 2,
        caseIds: ['case-a', 'case-b', 'case-c'],
        chunkSize: 1,
      });
    }
    const claims = await claimMany(
      db,
      schedulerConfig('{"slots":40,"modelConcurrency":40}'),
      40,
      'unavailable'
    );
    const unavailable = claims.find(
      claim =>
        claim.run_id === 'run' &&
        claim.model === 'shared/model' &&
        claim.variant === 'low' &&
        claim.rep === 0 &&
        claim.chunk === 0
    );
    if (!unavailable) throw new Error('Missing unavailable claim');
    expect(await startChunk(db, unavailable.id, unavailable.token, NOW)).not.toBeNull();
    const inFlight = claims.find(
      claim =>
        claim.run_id === 'run' &&
        claim.model === unavailable.model &&
        claim.variant === unavailable.variant &&
        claim.rep === 1 &&
        claim.chunk === 0
    );
    const notStarted = claims.find(
      claim =>
        claim.run_id === 'run' &&
        claim.model === unavailable.model &&
        claim.variant === unavailable.variant &&
        claim.rep === 0 &&
        claim.chunk === 2
    );
    if (!inFlight || !notStarted) throw new Error('Missing concurrent exact-pair claims');
    await startChunk(db, inFlight.id, inFlight.token, NOW);
    await startChunk(db, notStarted.id, notStarted.token, NOW);
    expect(await beginPaidCase(db, paidCase(inFlight, 'case-a'), NOW)).toBe(true);
    const deferred = claims.find(
      claim =>
        claim.run_id === 'run' &&
        claim.model === unavailable.model &&
        claim.variant === unavailable.variant &&
        claim.chunk === 1
    );
    if (!deferred) throw new Error('Missing queued exact-pair claim');
    await deferChunk(db, deferred.id, deferred.token, NOW + 30_000);
    expect(await beginPaidCase(db, paidCase(unavailable, 'case-a'), NOW)).toBe(true);
    const unrelated = storedChunks(sqlite).filter(
      row => row.run_id !== 'run' || row.model !== 'shared/model' || row.variant !== 'low'
    );

    await failScheduledEntry(db, unavailable, 'model_not_found');
    const stopped = storedChunks(sqlite).filter(
      row => row.run_id === 'run' && row.model === 'shared/model' && row.variant === 'low'
    );
    expect(stopped).toHaveLength(6);
    expect(stopped.filter(row => row.status === 'failed' && row.slot === null)).toHaveLength(4);
    expect(storedChunk(sqlite, inFlight.id)).toMatchObject({
      status: 'active',
      slot: inFlight.slot,
    });
    expect(storedChunk(sqlite, notStarted.id)).toMatchObject({
      status: 'active',
      slot: notStarted.slot,
    });
    expect(await getPaidCaseStartedAt(db, paidCase(inFlight, 'case-a'))).toBe(NOW);
    expect(await restartPaidCase(db, paidCase(inFlight, 'case-a'), NOW + 1)).toBe(false);
    expect(await beginPaidCase(db, paidCase(notStarted, 'case-c'), NOW)).toBe(false);
    expect(
      storedChunks(sqlite).filter(
        row => row.run_id !== 'run' || row.model !== 'shared/model' || row.variant !== 'low'
      )
    ).toEqual(unrelated);
    expect(
      sqlite
        .prepare(
          'SELECT run_id, model, variant, rep, failure_class FROM run_lane_failures ORDER BY rep'
        )
        .all()
    ).toEqual([
      {
        run_id: 'run',
        model: 'shared/model',
        variant: 'low',
        rep: 0,
        failure_class: 'model_not_found',
      },
      {
        run_id: 'run',
        model: 'shared/model',
        variant: 'low',
        rep: 1,
        failure_class: 'model_not_found',
      },
    ]);
    expect(await getPaidCaseStartedAt(db, paidCase(unavailable, 'case-a'))).toBe(NOW);
    expect(await startChunk(db, unavailable.id, unavailable.token, NOW)).toBeNull();
    expect(await beginPaidCase(db, paidCase(unavailable, 'case-b'), NOW)).toBe(false);
  });

  it('ignores an unavailable-entry cancellation from a stale claim token', async () => {
    insertRun(sqlite, 'run');
    await scheduleRunChunks(db, {
      runId: 'run',
      entries: [{ model: 'shared/model', variant: 'low' }],
      repetitions: 2,
      caseIds: ['case-a', 'case-b'],
      chunkSize: 1,
    });
    const [claim] = await claimMany(db, schedulerConfig('{"slots":4}'), 4, 'stale');
    if (!claim) throw new Error('Missing active claim');
    await startChunk(db, claim.id, claim.token, NOW);
    const before = storedChunks(sqlite);
    await failScheduledEntry(db, { ...claim, token: 'replaced-token' }, 'model_not_found');
    expect(storedChunks(sqlite)).toEqual(before);
    expect(sqlite.prepare('SELECT * FROM run_lane_failures').all()).toEqual([]);
  });

  it('caps concurrent queued plus active reservations against persisted slots', async () => {
    insertRun(sqlite, 'run');
    await scheduleRunChunks(db, {
      runId: 'run',
      entries: independentEntries(24),
      repetitions: 1,
      caseIds: ['case'],
      chunkSize: 1,
    });
    const config = schedulerConfig('{"slots":7}');
    const claims = await claimMany(db, config, 40, 'initial');
    expect(claims).toHaveLength(7);
    expect(new Set(claims.map(claim => claim.id)).size).toBe(7);
    expect(new Set(claims.map(claim => claim.slot)).size).toBe(7);
    expect(liveChunks(sqlite).map(row => row.slot)).toEqual([0, 1, 2, 3, 4, 5, 6]);
    expect(liveChunks(sqlite).map(row => row.status)).toEqual(Array(7).fill('queued'));
    await Promise.all(claims.slice(0, 3).map(claim => startChunk(db, claim.id, claim.token, NOW)));
    expect(liveChunks(sqlite).filter(row => row.status === 'active')).toHaveLength(3);
    expect(liveChunks(sqlite).filter(row => row.status === 'queued')).toHaveLength(4);
    expect(await claimMany(db, config, 40, 'while-full')).toEqual([]);
    expect(liveChunks(sqlite)).toHaveLength(7);
    expect(storedChunks(sqlite).filter(row => row.status === 'pending')).toHaveLength(17);
  });

  it('reserves at most the actual 250-slot ceiling from one pass', async () => {
    insertRun(sqlite, 'ceiling');
    await scheduleRunChunks(db, {
      runId: 'ceiling',
      entries: independentEntries(260),
      repetitions: 1,
      caseIds: ['case'],
      chunkSize: 1,
    });
    const claims = await claimMany(db, schedulerConfig(), 280, 'ceiling');
    expect(claims).toHaveLength(250);
    const live = liveChunks(sqlite);
    expect(live).toHaveLength(250);
    expect(new Set(live.map(row => row.slot)).size).toBe(250);
    expect(Math.min(...claims.map(claim => claim.slot))).toBe(0);
    expect(Math.max(...claims.map(claim => claim.slot))).toBe(249);
    expect(storedChunks(sqlite).filter(row => row.status === 'pending')).toHaveLength(10);
  }, 30_000);

  it('fills one deep lane up to its model cap with bounded dispatch round trips', async () => {
    insertRun(sqlite, 'deep-lane');
    await scheduleRunChunks(db, {
      runId: 'deep-lane',
      entries: [{ model: 'deep/model', variant: '' }],
      repetitions: 1,
      caseIds: Array.from({ length: 40 }, (_, index) => `case-${index}`),
      chunkSize: 1,
    });
    const config = schedulerConfig('{"slots":12,"modelConcurrency":12}');
    const recorded: string[] = [];
    let roundTrips = 0;
    const counted = sqliteD1(sqlite, () => {
      roundTrips += 1;
    });
    const claims = await claimScheduledChunks(
      recordingD1(counted, recorded),
      config,
      NOW,
      'deep-lane'
    );
    expect(claims).toHaveLength(12);
    expect(claims.map(claim => claim.chunk)).toEqual(
      Array.from({ length: 12 }, (_, index) => index)
    );
    expect(new Set(claims.map(claim => claim.slot)).size).toBe(12);
    // One lane walk plus one bounded follow-up fetch claim the whole model cap; the old
    // one-chunk-per-lane loop needed a lane walk and a claim batch for every round.
    expect(recorded.filter(sql => sql === SCHEDULER_LANE_HEADS_SQL)).toHaveLength(1);
    expect(roundTrips).toBeLessThanOrEqual(8);
    expect(await claimScheduledChunks(db, config, NOW, 'deep-lane-full')).toEqual([]);
  });

  it('skips deferred and exhausted lane heads without hiding later runnable chunks', async () => {
    insertRun(sqlite, 'skipped-heads');
    await scheduleRunChunks(db, {
      runId: 'skipped-heads',
      entries: [{ model: 'skip/model', variant: '' }],
      repetitions: 1,
      caseIds: ['case-0', 'case-1', 'case-2', 'case-3'],
      chunkSize: 1,
    });
    const chunks = storedChunks(sqlite);
    const byChunk = (chunk: number) => {
      const row = chunks.find(item => item.chunk === chunk);
      if (!row) throw new Error(`Missing chunk ${chunk}`);
      return row;
    };
    sqlite.prepare('UPDATE scheduler_chunks SET attempts = 2 WHERE id = ?').run(byChunk(0).id);
    sqlite
      .prepare('UPDATE scheduler_chunks SET available_at = ? WHERE id = ?')
      .run(NOW + 1, byChunk(1).id);
    sqlite
      .prepare('UPDATE scheduler_chunks SET available_at = ? WHERE id = ?')
      .run(NOW + 1_000, byChunk(2).id);
    // Chunk 3 is runnable despite the exhausted head, a deferred chunk ahead of it and an
    // earlier chunk deferred into the future.
    const claims = await claimScheduledChunks(
      db,
      schedulerConfig('{"slots":4,"modelConcurrency":4}'),
      NOW,
      'skipped-heads'
    );
    expect(claims.map(claim => claim.chunk)).toEqual([3]);
  });

  it('keeps lane, model and run eligibility out of the per-chunk lane seeks', () => {
    for (const sql of [SCHEDULER_LANE_HEADS_SQL, SCHEDULER_LANE_CANDIDATES_SQL]) {
      const plan = explainPlan(sqlite, sql);
      expect(plan).not.toContain('SCAN scheduler_chunks');
      const recursiveStep = plan.indexOf('RECURSIVE STEP');
      const outerRunScan = plan.indexOf('SCAN run USING INDEX IX_benchmark_runs_running');
      expect(recursiveStep).toBeGreaterThan(-1);
      expect(outerRunScan).toBeGreaterThan(recursiveStep);
      // Each lane-level probe runs once after the recursive walk instead of on every seek
      // branch, so an ineligible lane/model/run cannot scan its pending backlog.
      expect(plan.split('SEARCH failure USING')).toHaveLength(2);
      expect(plan.split('SEARCH cooldown USING')).toHaveLength(2);
      expect(plan.split('SEARCH scheduler_runs EXISTS')).toHaveLength(2);
      expect(plan.indexOf('SEARCH failure USING')).toBeGreaterThan(outerRunScan);
      expect(plan.indexOf('SEARCH cooldown USING')).toBeGreaterThan(outerRunScan);
      expect(plan.indexOf('SEARCH scheduler_runs EXISTS')).toBeGreaterThan(outerRunScan);
    }
  });

  it('filters model cooldowns at the boundary through the lane query', async () => {
    insertRun(sqlite, 'cooldown-lanes');
    await scheduleRunChunks(db, {
      runId: 'cooldown-lanes',
      entries: [
        { model: 'cool/model', variant: '' },
        { model: 'warm/model', variant: '' },
      ],
      repetitions: 1,
      caseIds: ['case'],
      chunkSize: 1,
    });
    sqlite
      .prepare("INSERT INTO scheduler_cooldowns (scope, key, until) VALUES ('model', ?, ?)")
      .run('cool/model', NOW + 1);
    const claims = await claimScheduledChunks(
      db,
      schedulerConfig('{"slots":2}'),
      NOW,
      'cooldown-lanes'
    );
    expect(claims.map(claim => claim.model)).toEqual(['warm/model']);
    sqlite
      .prepare("UPDATE scheduler_cooldowns SET until = ? WHERE scope = 'model' AND key = ?")
      .run(NOW, 'cool/model');
    const after = await claimScheduledChunks(
      db,
      schedulerConfig('{"slots":2}'),
      NOW,
      'cooldown-lanes-after'
    );
    expect(after.map(claim => claim.model)).toEqual(['cool/model']);
  });

  it('accounts failed conditional claims without consuming slots or abandoning eligible work', async () => {
    insertRun(sqlite, 'claim-race');
    await scheduleRunChunks(db, {
      runId: 'claim-race',
      entries: [
        { model: 'race/model-a', variant: '' },
        { model: 'race/model-b', variant: '' },
      ],
      repetitions: 1,
      caseIds: ['case-a', 'case-b'],
      chunkSize: 1,
    });
    const rows = storedChunks(sqlite);
    const stale = rows[0];
    if (!stale) throw new Error('Expected seeded chunks');
    let raced = false;
    const racing = {
      prepare: db.prepare.bind(db),
      exec: db.exec.bind(db),
      batch(statements: D1PreparedStatement[]) {
        if (!raced) {
          raced = true;
          // One selected chunk leaves pending before its conditional update commits.
          sqlite
            .prepare("UPDATE scheduler_chunks SET status = 'completed' WHERE id = ?")
            .run(stale.id);
        }
        return db.batch(statements);
      },
    } as unknown as D1Database;
    const claims = await claimScheduledChunks(
      racing,
      schedulerConfig('{"slots":2,"modelConcurrency":2}'),
      NOW,
      'claim-race'
    );
    expect(claims).toHaveLength(2);
    expect(new Set(claims.map(claim => claim.id)).size).toBe(2);
    expect(new Set(claims.map(claim => claim.slot)).size).toBe(2);
    expect(claims.some(claim => claim.id === stale.id)).toBe(false);
    // The stale claim did not count against the slot budget and the freed slot was filled
    // by the next runnable chunk in the same pass.
    expect(liveChunks(sqlite)).toHaveLength(2);
  });

  it('runs one dispatch pass at a time through the shared lease and releases it', async () => {
    insertRun(sqlite, 'serialized');
    await scheduleRunChunks(db, {
      runId: 'serialized',
      entries: independentEntries(3),
      repetitions: 1,
      caseIds: ['case'],
      chunkSize: 1,
    });
    const config = schedulerConfig('{"slots":2}');
    sqlite
      .prepare('UPDATE scheduler_dispatch_lock SET token = ?, lease_until = ? WHERE id = 1')
      .run('another-pass', NOW + SCHEDULER_DISPATCH_LEASE_MS);
    expect(await claimScheduledChunks(db, config, NOW, 'blocked')).toEqual([]);
    expect(liveChunks(sqlite)).toEqual([]);
    expect(
      sqlite.prepare('SELECT token, lease_until FROM scheduler_dispatch_lock WHERE id = 1').get()
    ).toEqual({ token: 'another-pass', lease_until: NOW + SCHEDULER_DISPATCH_LEASE_MS });
    const released = await claimMany(
      db,
      config,
      2,
      'after-expiry',
      NOW + SCHEDULER_DISPATCH_LEASE_MS
    );
    expect(released).toHaveLength(2);
    expect(released.map(claim => claim.token)).toEqual(['after-expiry-0', 'after-expiry-0']);
    expect(
      sqlite.prepare('SELECT token, lease_until FROM scheduler_dispatch_lock WHERE id = 1').get()
    ).toEqual({ token: null, lease_until: 0 });
  });

  it('renews a held dispatch lease before claiming and refuses a stolen one', async () => {
    insertRun(sqlite, 'held-lease');
    await scheduleRunChunks(db, {
      runId: 'held-lease',
      entries: [{ model: 'held/model', variant: '' }],
      repetitions: 1,
      caseIds: ['case-1', 'case-2'],
      chunkSize: 1,
    });
    const config = schedulerConfig('{"slots":1}');
    sqlite
      .prepare('UPDATE scheduler_dispatch_lock SET token = ?, lease_until = ? WHERE id = 1')
      .run('own-pass', NOW - 1);
    const [claim] = await claimScheduledChunks(db, config, NOW, 'own-pass', { leaseHeld: true });
    expect(claim?.token).toBe('own-pass');
    expect(
      sqlite.prepare('SELECT token, lease_until FROM scheduler_dispatch_lock WHERE id = 1').get()
    ).toEqual({ token: 'own-pass', lease_until: NOW + SCHEDULER_DISPATCH_LEASE_MS });

    sqlite
      .prepare('UPDATE scheduler_dispatch_lock SET token = ?, lease_until = ? WHERE id = 1')
      .run('other-pass', NOW + SCHEDULER_DISPATCH_LEASE_MS);
    expect(await claimScheduledChunks(db, config, NOW, 'own-pass', { leaseHeld: true })).toEqual(
      []
    );
    expect(
      sqlite.prepare('SELECT token, lease_until FROM scheduler_dispatch_lock WHERE id = 1').get()
    ).toEqual({ token: 'other-pass', lease_until: NOW + SCHEDULER_DISPATCH_LEASE_MS });
  });

  it('takes no dispatch lease while a deploy intent is fresh and resumes once it expires', async () => {
    insertRun(sqlite, 'intent');
    await scheduleRunChunks(db, {
      runId: 'intent',
      entries: independentEntries(2),
      repetitions: 1,
      caseIds: ['case'],
      chunkSize: 1,
    });
    const config = schedulerConfig('{"slots":2}');
    sqlite
      .prepare('INSERT INTO scheduler_dispatch_lock (id, token, lease_until) VALUES (3, ?, ?)')
      .run('deploy-intent-fixture', NOW + 1_000);
    expect(await claimScheduledChunks(db, config, NOW, 'during-intent')).toEqual([]);
    expect(liveChunks(sqlite)).toEqual([]);
    expect(
      sqlite.prepare('SELECT token, lease_until FROM scheduler_dispatch_lock WHERE id = 1').get()
    ).toEqual({ token: null, lease_until: 0 });
    expect(await acquireInitializationLease(db, 'init-during-intent', NOW)).toBe(true);
    expect(await claimScheduledChunks(db, config, NOW + 1_000, 'after-intent')).toHaveLength(2);
  });

  it('refuses to renew a dispatch lease while a deploy intent is fresh and renews after it expires', async () => {
    sqlite
      .prepare('UPDATE scheduler_dispatch_lock SET token = ?, lease_until = ? WHERE id = 1')
      .run('long-pass', NOW - 1);
    sqlite
      .prepare('INSERT INTO scheduler_dispatch_lock (id, token, lease_until) VALUES (3, ?, ?)')
      .run('deploy-intent-fixture', NOW + 1_000);
    expect(await renewDispatchLease(db, 'long-pass', NOW)).toBe(false);
    expect(
      sqlite.prepare('SELECT token, lease_until FROM scheduler_dispatch_lock WHERE id = 1').get()
    ).toEqual({ token: 'long-pass', lease_until: NOW - 1 });
    expect(await renewDispatchLease(db, 'long-pass', NOW + 1_000)).toBe(true);
    expect(
      sqlite.prepare('SELECT token, lease_until FROM scheduler_dispatch_lock WHERE id = 1').get()
    ).toEqual({ token: 'long-pass', lease_until: NOW + 1_000 + SCHEDULER_DISPATCH_LEASE_MS });
  });

  it('claims from a 100k-chunk backlog in one bounded pass', async () => {
    const runs = [
      { id: 'scale-efficient-platform', router: 'efficient', purpose: 'platform' },
      { id: 'scale-frontier-platform', router: 'frontier', purpose: 'platform' },
      { id: 'scale-efficient-user', router: 'efficient', purpose: 'user' },
    ] as const;
    const models = 100;
    const perLaneChunks = 84;
    const insert = sqlite.prepare(`
      INSERT INTO scheduler_chunks (id, run_id, model, variant, providers, rep, chunk, case_ids)
      VALUES (?, ?, ?, ?, '["deepinfra"]', ?, ?, ?)
    `);
    sqlite.exec('BEGIN');
    for (const run of runs) {
      insertRun(sqlite, run.id, run);
      sqlite.prepare('INSERT INTO scheduler_runs (run_id) VALUES (?)').run(run.id);
      for (let model = 0; model < models; model++) {
        for (const variant of ['', 'high']) {
          for (const rep of [0, 1]) {
            for (let chunk = 0; chunk < perLaneChunks; chunk++) {
              insert.run(
                JSON.stringify([run.id, `scale/model-${model}`, variant, rep, chunk]),
                run.id,
                `scale/model-${model}`,
                variant,
                rep,
                chunk,
                JSON.stringify([`case-${model}-${chunk}`])
              );
            }
          }
        }
      }
    }
    const assigned = sqlite.prepare(`
      UPDATE scheduler_chunks SET status = 'active', slot = ?, token = 'active',
        lease_until = ? WHERE id = ?
    `);
    let slot = 0;
    for (const run of runs) {
      for (let model = 0; model < 83; model++) {
        assigned.run(
          slot++,
          NOW + SCHEDULER_ACTIVE_LEASE_MS,
          JSON.stringify([run.id, `scale/model-${model}`, '', 0, perLaneChunks - 1])
        );
      }
    }
    sqlite.exec('COMMIT');
    expect(
      sqlite.prepare("SELECT COUNT(*) AS n FROM scheduler_chunks WHERE status = 'pending'").get()
    ).toEqual({ n: runs.length * models * 2 * 2 * perLaneChunks - 249 });

    const plan = (sql: string, now?: number) =>
      (now === undefined
        ? (sqlite.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as { detail: string }[])
        : (sqlite.prepare(`EXPLAIN QUERY PLAN ${sql}`).all({ '?1': now }) as { detail: string }[])
      )
        .map(row => row.detail)
        .join('\n');
    expect(plan(SCHEDULER_LIVE_SQL)).not.toContain('SCAN scheduler_chunks');
    expect(plan(SCHEDULER_LANE_HEADS_SQL, NOW)).not.toContain('SCAN scheduler_chunks');
    expect(plan(SCHEDULER_LANE_HEADS_SQL, NOW)).toContain('IX_scheduler_chunks_lane');

    let roundTrips = 0;
    const counted = sqliteD1(sqlite, () => {
      roundTrips += 1;
    });
    const claims = await claimScheduledChunks(counted, schedulerConfig(), NOW, 'scale');
    expect(claims).toHaveLength(1);
    expect(claims[0]?.slot).toBe(249);
    // Fixed work budget: lease, occupancy, cooldowns, one lane walk, one claim batch, release.
    expect(roundTrips).toBeLessThanOrEqual(8);

    sqlite
      .prepare(
        "UPDATE scheduler_chunks SET status = 'pending', slot = NULL, token = NULL, lease_until = 0 WHERE status IN ('queued', 'active')"
      )
      .run();
    roundTrips = 0;
    const drained = await claimScheduledChunks(
      counted,
      schedulerConfig('{"modelConcurrency":250}'),
      NOW,
      'scale-drain'
    );
    expect(drained).toHaveLength(250);
    expect(new Set(drained.map(claim => claim.slot)).size).toBe(250);
    expect(new Set(drained.map(claim => claim.id)).size).toBe(250);
    // Lease, occupancy, cooldowns, one lane walk, five bounded claim batches and release.
    expect(roundTrips).toBeLessThanOrEqual(10);
  }, 120_000);

  it('lets same-token redeliveries resume the executing claim but begin its paid case once', async () => {
    insertRun(sqlite, 'redelivery');
    await scheduleRunChunks(db, {
      runId: 'redelivery',
      entries: independentEntries(1),
      repetitions: 1,
      caseIds: ['case'],
      chunkSize: 1,
    });
    const [claim] = await claimMany(db, schedulerConfig(), 1, 'delivery');
    if (!claim) throw new Error('Expected a queued claim');
    expect(await startChunk(db, claim.id, 'wrong-token', NOW)).toBeNull();
    expect(storedChunk(sqlite, claim.id).status).toBe('queued');
    const started = await startChunk(db, claim.id, claim.token, NOW);
    expect(started).toMatchObject({
      id: claim.id,
      token: claim.token,
      status: 'active',
      lease_until: NOW + SCHEDULER_ACTIVE_LEASE_MS,
    });
    const resumes = await Promise.all(
      Array.from({ length: 16 }, () => startChunk(db, claim.id, claim.token, NOW + 60_000))
    );
    expect(resumes.every(resumed => resumed !== null)).toBe(true);
    expect(storedChunk(sqlite, claim.id)).toMatchObject({
      status: 'active',
      token: claim.token,
      slot: claim.slot,
      attempts: 1,
      lease_until: NOW + SCHEDULER_ACTIVE_LEASE_MS,
    });
    const admissions = await Promise.all(
      Array.from({ length: 16 }, () => beginPaidCase(db, paidCase(claim, 'case'), NOW + 60_000))
    );
    expect(admissions.filter(Boolean)).toHaveLength(1);
    expect(await claimMany(db, schedulerConfig(), 3, 'duplicate')).toEqual([]);
    expect(await startChunk(db, claim.id, claim.token, NOW + SCHEDULER_ACTIVE_LEASE_MS)).toBeNull();
  });

  it('starts or rejects a claim in one D1 round trip and returns the persisted claim', async () => {
    insertRun(sqlite, 'one-call');
    await scheduleRunChunks(db, {
      runId: 'one-call',
      entries: [{ model: 'one/model', variant: '' }],
      repetitions: 1,
      caseIds: ['case-a', 'case-b'],
      chunkSize: 2,
    });
    const [claim] = await claimMany(db, schedulerConfig(), 1, 'one-call-start');
    if (!claim) throw new Error('Expected a queued claim');
    let roundTrips = 0;
    const counted = sqliteD1(sqlite, () => {
      roundTrips += 1;
    });

    const started = await startChunk(counted, claim.id, claim.token, NOW);
    expect(roundTrips).toBe(1);
    expect(started).toEqual({
      ...claim,
      status: 'active',
      lease_until: NOW + SCHEDULER_ACTIVE_LEASE_MS,
    });
    expect(storedChunk(sqlite, claim.id)).toMatchObject({
      id: claim.id,
      run_id: claim.run_id,
      model: claim.model,
      variant: claim.variant,
      rep: claim.rep,
      chunk: claim.chunk,
      case_ids: claim.case_ids,
      slot: claim.slot,
      token: claim.token,
      attempts: claim.attempts,
      status: 'active',
      lease_until: NOW + SCHEDULER_ACTIVE_LEASE_MS,
    });

    roundTrips = 0;
    expect(await startChunk(counted, 'missing-chunk', claim.token, NOW)).toBeNull();
    expect(roundTrips).toBe(1);
    roundTrips = 0;
    expect(await startChunk(counted, claim.id, 'wrong-token', NOW)).toBeNull();
    expect(roundTrips).toBe(1);
    roundTrips = 0;
    expect(
      await startChunk(counted, claim.id, claim.token, NOW + SCHEDULER_ACTIVE_LEASE_MS)
    ).toBeNull();
    expect(roundTrips).toBe(1);
    expect(storedChunk(sqlite, claim.id).lease_until).toBe(NOW + SCHEDULER_ACTIVE_LEASE_MS);

    roundTrips = 0;
    const resumed = await startChunk(
      counted,
      claim.id,
      claim.token,
      NOW + SCHEDULER_ACTIVE_LEASE_MS - 1
    );
    expect(roundTrips).toBe(1);
    expect(resumed).toMatchObject({
      id: claim.id,
      run_id: claim.run_id,
      model: claim.model,
      variant: claim.variant,
      rep: claim.rep,
      chunk: claim.chunk,
      case_ids: claim.case_ids,
      slot: claim.slot,
      token: claim.token,
      status: 'active',
      lease_until: NOW + SCHEDULER_ACTIVE_LEASE_MS,
    });
  });

  it('allocates weighted 2:2:1 shares across backlogged production lanes', async () => {
    const lanes = [
      { id: 'efficient-platform', router: 'efficient', purpose: 'platform' },
      { id: 'frontier-platform', router: 'frontier', purpose: 'platform' },
      { id: 'efficient-user', router: 'efficient', purpose: 'user' },
    ] as const;
    for (const lane of lanes) {
      insertRun(sqlite, lane.id, lane);
      await scheduleRunChunks(db, {
        runId: lane.id,
        entries: independentEntries(20),
        repetitions: 1,
        caseIds: ['case'],
        chunkSize: 1,
      });
    }
    const config = schedulerConfig('{"slots":10,"modelConcurrency":10}');
    await claimMany(db, config, 20, 'fair');
    const live = liveChunks(sqlite);
    expect(live).toHaveLength(10);
    expect(lanes.map(lane => live.filter(row => row.run_id === lane.id).length)).toEqual([4, 4, 2]);
  });

  it('lets a lone lane borrow every idle share and admits an arriving lane on the next release', async () => {
    insertRun(sqlite, 'borrower');
    await scheduleRunChunks(db, {
      runId: 'borrower',
      entries: independentEntries(12),
      repetitions: 1,
      caseIds: ['case'],
      chunkSize: 1,
    });
    const config = schedulerConfig('{"slots":5}');
    const borrowed = await claimMany(db, config, 10, 'borrow');
    expect(borrowed).toHaveLength(5);
    expect(liveChunks(sqlite).every(row => row.run_id === 'borrower')).toBe(true);
    insertRun(sqlite, 'arriving', { purpose: 'user' });
    await scheduleRunChunks(db, {
      runId: 'arriving',
      entries: independentEntries(3),
      repetitions: 1,
      caseIds: ['case'],
      chunkSize: 1,
    });
    const released = borrowed[0];
    if (!released) throw new Error('Expected a borrowed slot');
    expect(await startChunk(db, released.id, released.token, NOW)).not.toBeNull();
    await finishChunk(db, released.id, released.token);
    const replacements = await claimMany(db, config, 8, 'arrival');
    expect(replacements).toHaveLength(1);
    expect(replacements[0]).toMatchObject({ run_id: 'arriving', slot: released.slot });
    expect(liveChunks(sqlite)).toHaveLength(5);
  });

  it('honors configured shares rather than hard-coding the default lane ratio', async () => {
    for (const purpose of ['platform', 'user'] as const) {
      insertRun(sqlite, purpose, { purpose });
      await scheduleRunChunks(db, {
        runId: purpose,
        entries: independentEntries(12),
        repetitions: 1,
        caseIds: ['case'],
        chunkSize: 1,
      });
    }
    const config = schedulerConfig(
      JSON.stringify({
        slots: 8,
        shares: { 'efficient/platform': 1, 'frontier/platform': 1, 'efficient/user': 3 },
      })
    );
    await claimMany(db, config, 12, 'custom-shares');
    expect(liveChunks(sqlite).filter(row => row.run_id === 'platform')).toHaveLength(2);
    expect(liveChunks(sqlite).filter(row => row.run_id === 'user')).toHaveLength(6);
  });

  it("claims a newer same-share run's idle model before models that already hold slots", async () => {
    insertRun(sqlite, 'user-large', { purpose: 'user' });
    await scheduleRunChunks(db, {
      runId: 'user-large',
      entries: independentEntries(3),
      repetitions: 1,
      caseIds: ['case-a', 'case-b', 'case-c'],
      chunkSize: 1,
    });
    const held = await claimMany(db, schedulerConfig('{"slots":3}'), 3, 'large');
    expect(new Set(held.map(claim => claim.model)).size).toBe(3);
    insertRun(sqlite, 'user-small', {
      purpose: 'user',
      startedAt: new Date(NOW + 60_000).toISOString(),
    });
    await scheduleRunChunks(db, {
      runId: 'user-small',
      entries: [{ model: 'new/model', variant: '' }],
      repetitions: 1,
      caseIds: ['case-a', 'case-b', 'case-c'],
      chunkSize: 1,
    });

    const next = await claimScheduledChunks(db, schedulerConfig('{"slots":4}'), NOW, 'small');

    expect(next).toHaveLength(1);
    expect(next[0]).toMatchObject({ run_id: 'user-small', model: 'new/model', chunk: 0 });
  });

  it('lets models that share every catalog provider each reach their own model cap', async () => {
    insertRun(sqlite, 'shared-providers');
    await scheduleRunChunks(db, {
      runId: 'shared-providers',
      entries: [
        { model: 'anthropic/opus', variant: '' },
        { model: 'anthropic/sonnet', variant: '' },
      ],
      repetitions: 1,
      caseIds: Array.from({ length: 20 }, (_, index) => `case-${index}`),
      chunkSize: 1,
    });
    expect(sqlite.prepare('SELECT DISTINCT providers FROM scheduler_chunks').all()).toEqual([
      { providers: '[]' },
    ]);
    // Chunks the previous worker wrote still carry the catalog's whole provider list.
    sqlite
      .prepare(`UPDATE scheduler_chunks SET providers = '["amazon-bedrock","google-vertex"]'`)
      .run();
    const claims = await claimMany(db, schedulerConfig(), 60, 'shared-providers');
    expect(claims).toHaveLength(24);
    for (const model of ['anthropic/opus', 'anthropic/sonnet']) {
      expect(liveChunks(sqlite).filter(row => row.model === model)).toHaveLength(12);
    }
    expect(storedChunks(sqlite).filter(row => row.status === 'pending')).toHaveLength(16);
  });

  it('shares a model cap across variants and separate runs while other models remain runnable', async () => {
    insertRun(sqlite, 'classifier', { kind: 'classifier' });
    insertRun(sqlite, 'decider');
    for (const runId of ['classifier', 'decider']) {
      await scheduleRunChunks(db, {
        runId,
        entries: [
          { model: 'same/model', variant: 'low' },
          { model: 'same/model', variant: 'high' },
          { model: 'other/model', variant: '' },
        ],
        repetitions: 1,
        caseIds: ['case-a', 'case-b'],
        chunkSize: 1,
      });
    }
    const config = schedulerConfig(
      JSON.stringify({
        slots: 8,
        modelConcurrency: 4,
        modelLimits: { 'same/model': 2 },
      })
    );
    const claims = await claimMany(db, config, 20, 'models');
    expect(claims).toHaveLength(6);
    expect(liveChunks(sqlite).filter(row => row.model === 'same/model')).toHaveLength(2);
    expect(liveChunks(sqlite).filter(row => row.model === 'other/model')).toHaveLength(4);
    expect(storedChunks(sqlite).filter(row => row.status === 'pending')).toHaveLength(6);
  });

  it.each(['queued', 'active'] as const)(
    'recovers an expired %s lease and fences its previous token',
    async status => {
      insertRun(sqlite, 'recovery');
      await scheduleRunChunks(db, {
        runId: 'recovery',
        entries: independentEntries(1),
        repetitions: 1,
        caseIds: ['case'],
        chunkSize: 1,
      });
      const config = schedulerConfig('{"slots":1}');
      const [old] = await claimMany(db, config, 1, 'old');
      if (!old) throw new Error('Expected the initial claim');
      const lease = status === 'active' ? SCHEDULER_ACTIVE_LEASE_MS : SCHEDULER_QUEUE_LEASE_MS;
      if (status === 'active') {
        expect(await startChunk(db, old.id, old.token, NOW)).not.toBeNull();
      }
      expect(await recoverChunks(db, NOW + lease - 1)).toEqual([]);
      expect(storedChunk(sqlite, old.id).status).toBe(status);
      expect(await recoverChunks(db, NOW + lease)).toEqual([]);
      expect(storedChunk(sqlite, old.id)).toMatchObject({
        status: 'pending',
        slot: null,
        token: null,
        lease_until: 0,
        attempts: 1,
      });
      const [replacement] = await claimMany(db, config, 1, 'replacement', NOW + lease);
      if (!replacement) throw new Error('Expected a recovered claim');
      expect(replacement).toMatchObject({ id: old.id, slot: old.slot, attempts: 2 });
      const before = storedChunk(sqlite, old.id);
      expect(await startChunk(db, old.id, old.token, NOW + lease)).toBeNull();
      await finishChunk(db, old.id, old.token);
      await deferChunk(db, old.id, old.token, NOW + lease + 100_000);
      expect(storedChunk(sqlite, old.id)).toEqual(before);
      expect(await startChunk(db, replacement.id, replacement.token, NOW + lease)).not.toBeNull();
      await finishChunk(db, old.id, old.token);
      await deferChunk(db, old.id, old.token, NOW + lease + 100_000);
      expect(storedChunk(sqlite, old.id).status).toBe('active');
      await finishChunk(db, replacement.id, replacement.token);
      expect(storedChunk(sqlite, old.id)).toMatchObject({
        status: 'completed',
        slot: null,
        lease_until: 0,
      });
    }
  );

  it('continues a lane past a deferred head instead of stalling the whole lane', async () => {
    insertRun(sqlite, 'lane-head');
    await scheduleRunChunks(db, {
      runId: 'lane-head',
      entries: [{ model: 'lane/model', variant: '' }],
      repetitions: 1,
      caseIds: ['case-a', 'case-b', 'case-c'],
      chunkSize: 1,
    });
    const config = schedulerConfig('{"slots":1}');
    const [head] = await claimMany(db, config, 1, 'head');
    if (!head) throw new Error('Expected the lane head');
    expect(head.chunk).toBe(0);
    await deferChunk(db, head.id, head.token, NOW + 60_000);
    const [next] = await claimMany(db, config, 1, 'next');
    expect(next).toMatchObject({ run_id: 'lane-head', chunk: 1, slot: head.slot });
    expect(await claimMany(db, config, 1, 'while-deferred', NOW + 59_000)).toEqual([]);
    expect(await startChunk(db, head.id, head.token, NOW + 60_000)).toBeNull();
  });
});
