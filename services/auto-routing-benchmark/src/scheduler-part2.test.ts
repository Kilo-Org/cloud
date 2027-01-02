import type { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { ensureBenchmarkCutover, restartPaidCaseRunStatement } from './db';
import {
  beginPaidCase,
  claimScheduledChunks,
  deferChunk,
  deferNoModelCallChunk,
  deferThrottledChunk,
  finishChunk,
  recoverChunks,
  scheduleRunChunks,
  schedulerConfig,
  startChunk,
  SCHEDULER_LANE_HEADS_SQL,
  SCHEDULER_LIVE_SQL,
  SCHEDULER_MAX_PLATFORM_ATTEMPTS,
  SCHEDULER_MAX_USER_ATTEMPTS,
  SCHEDULER_EXHAUSTED_PENDING_SWEEP_MS,
  consumeRetryAttemptStatement,
  refundUnspentRetryAttempt,
  restartPaidCaseStatement,
  SCHEDULER_MAX_NO_MODEL_REATTEMPTS,
  SCHEDULER_QUEUE_LEASE_MS,
} from './scheduler';
import type { SchedulerClaim } from './scheduler';
import {
  NOW,
  insertRun,
  storedChunks,
  liveChunks,
  storedChunk,
  claimMany,
  recordingD1,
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

  it('releases a deferred slot immediately but does not reclaim that chunk before available_at', async () => {
    insertRun(sqlite, 'deferred');
    await scheduleRunChunks(db, {
      runId: 'deferred',
      entries: independentEntries(2),
      repetitions: 1,
      caseIds: ['case'],
      chunkSize: 1,
    });
    const config = schedulerConfig('{"slots":1}');
    const [claim] = await claimMany(db, config, 1, 'defer');
    if (!claim) throw new Error('Expected a claim to defer');
    const before = storedChunk(sqlite, claim.id);
    await deferChunk(db, claim.id, 'wrong-token', NOW + 1000);
    expect(storedChunk(sqlite, claim.id)).toEqual(before);
    await deferChunk(db, claim.id, claim.token, NOW + 1000);
    expect(storedChunk(sqlite, claim.id)).toMatchObject({
      status: 'pending',
      token: null,
      slot: null,
      available_at: NOW + 1000,
    });
    const [other] = await claimMany(db, config, 1, 'other');
    if (!other) throw new Error('Expected another model to reuse the freed slot');
    expect(other.slot).toBe(claim.slot);
    expect(other.id).not.toBe(claim.id);
    expect(await startChunk(db, other.id, other.token, NOW)).toBe(true);
    await finishChunk(db, other.id, other.token);
    expect(await claimMany(db, config, 1, 'too-soon', NOW + 999)).toEqual([]);
    const [available] = await claimMany(db, config, 1, 'available', NOW + 1000);
    expect(available).toMatchObject({ id: claim.id, attempts: 2, slot: claim.slot });
  });

  it('keeps a throttled chunk claimable past the attempt limit while counting its throttles', async () => {
    insertRun(sqlite, 'throttled');
    await scheduleRunChunks(db, {
      runId: 'throttled',
      entries: independentEntries(1),
      repetitions: 1,
      caseIds: ['case'],
      chunkSize: 1,
    });
    const config = schedulerConfig('{"slots":1}');
    const throttles = SCHEDULER_MAX_PLATFORM_ATTEMPTS + 2;
    const batches: D1PreparedStatement[][] = [];
    const tracked = {
      prepare: (sql: string) => db.prepare(sql),
      batch: (list: D1PreparedStatement[]) => {
        batches.push(list);
        return db.batch(list);
      },
      exec: (sql: string) => db.exec(sql),
    } as D1Database;
    for (let throttle = 1; throttle <= throttles; throttle++) {
      const [claim] = await claimMany(db, config, 1, `throttle-${throttle}`, NOW + throttle);
      if (!claim) throw new Error(`Expected throttled claim ${throttle}`);
      expect(claim.attempts).toBe(1);
      await deferThrottledChunk(tracked, claim.id, claim.token, NOW + throttle + 1, claim.model);
    }
    expect(batches).toHaveLength(throttles);
    expect(batches.every(batch => batch.length === 2)).toBe(true);
    const [stored] = storedChunks(sqlite);
    if (!stored) throw new Error('Expected the throttled chunk');
    expect(stored).toMatchObject({
      status: 'pending',
      attempts: 0,
      throttle_deferrals: throttles,
      slot: null,
      token: null,
    });
    expect(
      sqlite
        .prepare("SELECT until FROM scheduler_cooldowns WHERE scope = 'model' AND key = ?")
        .get(stored.model)
    ).toEqual({ until: NOW + throttles + 1 });
    await deferThrottledChunk(tracked, stored.id, 'stale-token', NOW, stored.model);
    expect(storedChunks(sqlite)[0]).toEqual(stored);
  });

  it('batches a generic deferral with its model cooldown and failure cause atomically', async () => {
    insertRun(sqlite, 'generic-cooldown');
    await scheduleRunChunks(db, {
      runId: 'generic-cooldown',
      entries: independentEntries(1),
      repetitions: 1,
      caseIds: ['case'],
      chunkSize: 1,
    });
    const config = schedulerConfig('{"slots":1}');
    const batches: D1PreparedStatement[][] = [];
    const tracked = {
      prepare: (sql: string) => db.prepare(sql),
      batch: (list: D1PreparedStatement[]) => {
        batches.push(list);
        return db.batch(list);
      },
      exec: (sql: string) => db.exec(sql),
    } as D1Database;
    const [first] = await claimMany(db, config, 1, 'first');
    if (!first) throw new Error('Expected a claim');
    expect(
      await deferChunk(
        tracked,
        first.id,
        first.token,
        NOW + 500,
        false,
        'provider_unavailable',
        first.model
      )
    ).toBe('deferred');
    expect(batches).toHaveLength(1);
    expect(batches[0]).toHaveLength(3);
    expect(
      sqlite
        .prepare('SELECT COUNT(*) AS n FROM run_lane_failures WHERE model = ? AND rep = ?')
        .get(first.model, first.rep)
    ).toEqual({ n: 0 });
    expect(storedChunk(sqlite, first.id)).toMatchObject({
      status: 'pending',
      available_at: NOW + 500,
      token: null,
    });
    expect(
      sqlite
        .prepare("SELECT until FROM scheduler_cooldowns WHERE scope = 'model' AND key = ?")
        .get(first.model)
    ).toEqual({ until: NOW + 500 });
    expect(await claimScheduledChunks(db, config, NOW + 499, 'cooling')).toEqual([]);

    const [second] = await claimMany(db, config, 1, 'second', NOW + 500);
    if (!second) throw new Error('Expected a claim after the cooldown');
    expect(second.attempts).toBe(2);
    expect(
      await deferChunk(
        tracked,
        second.id,
        second.token,
        NOW + 1_000,
        false,
        'provider_unavailable',
        second.model
      )
    ).toBe('failed');
    expect(batches).toHaveLength(2);
    expect(batches[1]).toHaveLength(3);
    expect(
      sqlite
        .prepare('SELECT failure_class FROM run_lane_failures WHERE model = ? AND rep = ?')
        .get(second.model, second.rep)
    ).toEqual({ failure_class: 'provider_unavailable' });
    expect(
      sqlite
        .prepare("SELECT until FROM scheduler_cooldowns WHERE scope = 'model' AND key = ?")
        .get(second.model)
    ).toEqual({ until: NOW + 1_000 });
  });

  it('fails a platform lease reclaim at the second attempt, never a third claim', async () => {
    insertRun(sqlite, 'exhausted');
    await scheduleRunChunks(db, {
      runId: 'exhausted',
      entries: independentEntries(1),
      repetitions: 1,
      caseIds: ['case'],
      chunkSize: 1,
    });
    let now = NOW;
    const config = schedulerConfig('{"slots":1}');
    for (let attempt = 1; attempt <= SCHEDULER_MAX_PLATFORM_ATTEMPTS; attempt++) {
      const [claim] = await claimMany(db, config, 1, `attempt-${attempt}`, now);
      if (!claim) throw new Error(`Expected claim attempt ${attempt}`);
      expect(claim.attempts).toBe(attempt);
      now += SCHEDULER_QUEUE_LEASE_MS;
      const failed = await recoverChunks(db, now);
      expect(failed).toHaveLength(attempt === SCHEDULER_MAX_PLATFORM_ATTEMPTS ? 1 : 0);
    }
    expect(storedChunks(sqlite)[0]).toMatchObject({
      status: 'failed',
      slot: null,
      token: null,
      lease_until: 0,
      attempts: SCHEDULER_MAX_PLATFORM_ATTEMPTS,
    });
    expect(await claimMany(db, config, 4, 'after-exhaustion', now)).toEqual([]);
    expect(liveChunks(sqlite)).toEqual([]);
  });

  it('re-attempts a user block after a lease loss without spending its billed attempt', async () => {
    insertRun(sqlite, 'user-exhausted', { purpose: 'user' });
    await scheduleRunChunks(db, {
      runId: 'user-exhausted',
      entries: independentEntries(1),
      repetitions: 1,
      caseIds: ['case'],
      chunkSize: 1,
    });
    let now = NOW;
    const config = schedulerConfig('{"slots":1}');
    // A lease loss leaves no invocation to report what it spent, so the block returns to the
    // queue and its single BILLED attempt is refunded; the paid ledger fence on the next claim
    // is what prevents a second billed call.
    for (let reclaim = 1; reclaim <= SCHEDULER_MAX_NO_MODEL_REATTEMPTS; reclaim++) {
      const [claim] = await claimMany(db, config, 1, `user-reclaim-${reclaim}`, now);
      if (!claim) throw new Error(`Expected user claim ${reclaim}`);
      expect(claim.attempts).toBe(1);
      now += SCHEDULER_QUEUE_LEASE_MS;
      expect(await recoverChunks(db, now)).toHaveLength(0);
      expect(storedChunks(sqlite)[0]).toMatchObject({
        status: 'pending',
        attempts: 0,
        lease_reclaims: reclaim,
      });
    }
    // The reclaim bound is what keeps a losing block from looping: one more lease loss fails it.
    const [last] = await claimMany(db, config, 1, 'user-reclaim-last', now);
    if (!last) throw new Error('Expected the bounded user claim');
    now += SCHEDULER_QUEUE_LEASE_MS;
    const failed = await recoverChunks(db, now);
    expect(failed).toHaveLength(1);
    expect(storedChunks(sqlite)[0]).toMatchObject({
      status: 'failed',
      attempts: 0,
      lease_reclaims: SCHEDULER_MAX_NO_MODEL_REATTEMPTS + 1,
    });
    expect(await claimMany(db, config, 2, 'after-user-lease', now)).toEqual([]);
  });

  it('fails a platform block on its second ordinary deferral', async () => {
    insertRun(sqlite, 'platform-defer');
    await scheduleRunChunks(db, {
      runId: 'platform-defer',
      entries: independentEntries(1),
      repetitions: 1,
      caseIds: ['case'],
      chunkSize: 1,
    });
    const config = schedulerConfig('{"slots":1}');
    const outcomes: string[] = [];
    for (let attempt = 1; attempt <= SCHEDULER_MAX_PLATFORM_ATTEMPTS; attempt++) {
      const [claim] = await claimMany(db, config, 1, `platform-defer-${attempt}`, NOW + attempt);
      if (!claim) throw new Error(`Expected platform claim ${attempt}`);
      outcomes.push(await deferChunk(db, claim.id, claim.token, NOW + attempt));
    }
    // The first deferral returns the block to the queue; the second spends its last attempt
    // and fails it, so no third claim exists to make a third model call.
    expect(outcomes).toEqual(['deferred', 'failed']);
    expect(storedChunks(sqlite)[0]).toMatchObject({
      status: 'failed',
      attempts: SCHEDULER_MAX_PLATFORM_ATTEMPTS,
    });
    expect(await claimMany(db, config, 2, 'after-platform-failure', NOW + 10)).toEqual([]);
  });

  it('fails a user block on its first ordinary deferral, never re-running the model', async () => {
    insertRun(sqlite, 'user-defer', { purpose: 'user' });
    await scheduleRunChunks(db, {
      runId: 'user-defer',
      entries: independentEntries(1),
      repetitions: 1,
      caseIds: ['case'],
      chunkSize: 1,
    });
    const config = schedulerConfig('{"slots":1}');
    const outcomes: string[] = [];
    for (let attempt = 1; attempt <= SCHEDULER_MAX_USER_ATTEMPTS; attempt++) {
      const [claim] = await claimMany(db, config, 1, `user-defer-${attempt}`, NOW + attempt);
      if (!claim) throw new Error(`Expected user claim ${attempt}`);
      outcomes.push(await deferChunk(db, claim.id, claim.token, NOW + attempt));
    }
    // A deferral is the errored block's whole automatic life: its single model call is spent,
    // so the block fails instead of being re-admitted, and only the manual CTA brings it back.
    expect(outcomes).toEqual(['failed']);
    expect(storedChunks(sqlite)[0]).toMatchObject({
      status: 'failed',
      attempts: SCHEDULER_MAX_USER_ATTEMPTS,
    });
    expect(await claimMany(db, config, 2, 'after-user-defer', NOW + 10)).toEqual([]);
  });

  it('commits an exhausted block’s lane cause with its terminal transition', async () => {
    insertRun(sqlite, 'atomic-cause');
    await scheduleRunChunks(db, {
      runId: 'atomic-cause',
      entries: independentEntries(1),
      repetitions: 1,
      caseIds: ['case'],
      chunkSize: 1,
    });
    const config = schedulerConfig('{"slots":1}');
    const [first] = await claimMany(db, config, 1, 'atomic-cause-1', NOW);
    if (!first) throw new Error('Expected the first claim');
    // A non-exhausted block is deferred without recording a lane failure even when a
    // failure class is supplied.
    expect(await deferChunk(db, first.id, first.token, NOW, false, 'provider_unavailable')).toBe(
      'deferred'
    );
    expect(sqlite.prepare('SELECT failure_class FROM run_lane_failures').all()).toEqual([]);
    const [second] = await claimMany(db, config, 1, 'atomic-cause-2', NOW + 1);
    if (!second) throw new Error('Expected the second claim');
    expect(second.attempts).toBe(SCHEDULER_MAX_PLATFORM_ATTEMPTS);

    // Abort the terminal update: the cause INSERT must roll back with it, not survive as a
    // lane failure for a block that is still queued.
    sqlite.exec(`
      CREATE TRIGGER reject_failed_chunk BEFORE UPDATE OF status ON scheduler_chunks
      WHEN NEW.status = 'failed'
      BEGIN SELECT RAISE(ABORT, 'chunk write failed'); END
    `);
    await expect(
      deferChunk(db, second.id, second.token, NOW + 2, false, 'provider_unavailable')
    ).rejects.toThrow('chunk write failed');
    expect(storedChunk(sqlite, second.id).status).toBe('queued');
    expect(sqlite.prepare('SELECT failure_class FROM run_lane_failures').all()).toEqual([]);
    sqlite.exec('DROP TRIGGER reject_failed_chunk');

    expect(
      await deferChunk(db, second.id, second.token, NOW + 3, false, 'provider_unavailable')
    ).toBe('failed');
    expect(storedChunk(sqlite, second.id).status).toBe('failed');
    expect(sqlite.prepare('SELECT failure_class FROM run_lane_failures').all()).toEqual([
      { failure_class: 'provider_unavailable' },
    ]);
  });

  it('refunds a user block’s sole attempt for a no-model-call deferral', async () => {
    insertRun(sqlite, 'user-no-model', { purpose: 'user' });
    await scheduleRunChunks(db, {
      runId: 'user-no-model',
      entries: independentEntries(1),
      repetitions: 1,
      caseIds: ['case'],
      chunkSize: 1,
    });
    const config = schedulerConfig('{"slots":1}');
    const [claim] = await claimMany(db, config, 1, 'user-no-model-1', NOW);
    if (!claim) throw new Error('Expected the user claim');
    expect(claim.attempts).toBe(SCHEDULER_MAX_USER_ATTEMPTS);
    expect(await startChunk(db, claim.id, claim.token, NOW)).toBe(true);

    expect(await deferNoModelCallChunk(db, claim.id, claim.token, NOW + 1, false, 'unknown')).toBe(
      'deferred'
    );
    expect(storedChunk(sqlite, claim.id)).toMatchObject({ status: 'pending', attempts: 0 });
    expect(sqlite.prepare('SELECT failure_class FROM run_lane_failures').all()).toEqual([]);

    const [again] = await claimMany(db, config, 1, 'user-no-model-2', NOW + 2);
    if (!again) throw new Error('Expected the re-admitted user claim');
    expect(again.attempts).toBe(SCHEDULER_MAX_USER_ATTEMPTS);
  });

  it('commits an exhausted no-model-call block’s lane cause with its terminal transition', async () => {
    insertRun(sqlite, 'no-model-cause');
    await scheduleRunChunks(db, {
      runId: 'no-model-cause',
      entries: independentEntries(1),
      repetitions: 1,
      caseIds: ['case'],
      chunkSize: 1,
    });
    sqlite
      .prepare('UPDATE scheduler_chunks SET lease_reclaims = ?')
      .run(SCHEDULER_MAX_NO_MODEL_REATTEMPTS);
    const config = schedulerConfig('{"slots":1}');
    const [claim] = await claimMany(db, config, 1, 'no-model-cause-1', NOW);
    if (!claim) throw new Error('Expected the claim');

    // Abort the terminal update: the cause INSERT must roll back with it, not survive as a
    // lane failure for a block that is still queued.
    sqlite.exec(`
      CREATE TRIGGER reject_failed_no_model_chunk BEFORE UPDATE OF status ON scheduler_chunks
      WHEN NEW.status = 'failed'
      BEGIN SELECT RAISE(ABORT, 'chunk write failed'); END
    `);
    await expect(
      deferNoModelCallChunk(db, claim.id, claim.token, NOW + 1, false, 'provider_unavailable')
    ).rejects.toThrow('chunk write failed');
    expect(storedChunk(sqlite, claim.id).status).toBe('queued');
    expect(sqlite.prepare('SELECT failure_class FROM run_lane_failures').all()).toEqual([]);
    sqlite.exec('DROP TRIGGER reject_failed_no_model_chunk');

    expect(
      await deferNoModelCallChunk(db, claim.id, claim.token, NOW + 2, false, 'provider_unavailable')
    ).toBe('failed');
    expect(storedChunk(sqlite, claim.id)).toMatchObject({
      status: 'failed',
      attempts: 0,
      lease_reclaims: SCHEDULER_MAX_NO_MODEL_REATTEMPTS + 1,
    });
    expect(sqlite.prepare('SELECT failure_class FROM run_lane_failures').all()).toEqual([
      { failure_class: 'provider_unavailable' },
    ]);
  });

  it('keeps an existing lane failure and guards onlyQueued on deferred blocks', async () => {
    insertRun(sqlite, 'shared-conflict', { purpose: 'user' });
    await scheduleRunChunks(db, {
      runId: 'shared-conflict',
      entries: independentEntries(1),
      repetitions: 1,
      caseIds: ['case'],
      chunkSize: 1,
    });
    const config = schedulerConfig('{"slots":1}');
    const [claim] = await claimMany(db, config, 1, 'shared-conflict-1', NOW);
    if (!claim) throw new Error('Expected the claim');
    expect(await startChunk(db, claim.id, claim.token, NOW)).toBe(true);

    // An active exhausted block ignored by onlyQueued must neither fail nor write a lane failure.
    expect(await deferChunk(db, claim.id, claim.token, NOW + 1, true, 'provider_unavailable')).toBe(
      'deferred'
    );
    expect(storedChunk(sqlite, claim.id).status).toBe('active');
    expect(sqlite.prepare('SELECT failure_class FROM run_lane_failures').all()).toEqual([]);

    // Pre-existing lane failure must be preserved via ON CONFLICT DO NOTHING.
    sqlite
      .prepare(`
        INSERT INTO run_lane_failures
          (run_id, model, variant, rep, chunk, shard, failed_at, failure_class)
        VALUES (?, ?, ?, ?, ?, 0, ?, 'unknown')
      `)
      .run(
        claim.run_id,
        claim.model,
        claim.variant,
        claim.rep,
        claim.chunk,
        new Date(NOW).toISOString()
      );

    expect(
      await deferChunk(db, claim.id, claim.token, NOW + 2, false, 'provider_unavailable')
    ).toBe('failed');
    expect(storedChunk(sqlite, claim.id).status).toBe('failed');
    expect(sqlite.prepare('SELECT failure_class FROM run_lane_failures').all()).toEqual([
      { failure_class: 'unknown' },
    ]);
  });

  it('sweeps legacy exhausted pending chunks at a maintenance cadence', async () => {
    insertRun(sqlite, 'legacy-sweep');
    const insertLegacy = sqlite.prepare(`
      INSERT INTO scheduler_chunks (id, run_id, model, variant, providers, rep, chunk, case_ids,
        status, attempts)
      VALUES (?, 'legacy-sweep', 'cap/model', '', '[]', 0, ?, '["case"]', 'pending', ?)`);

    // The first recovery pass runs the sweep and opens the maintenance window.
    insertLegacy.run('legacy-1', 0, SCHEDULER_MAX_PLATFORM_ATTEMPTS);
    await recoverChunks(db, NOW);
    expect(storedChunk(sqlite, 'legacy-1').status).toBe('failed');
    expect(
      sqlite
        .prepare(
          "SELECT until FROM scheduler_cooldowns WHERE scope = 'maintenance' AND key = 'exhausted_pending'"
        )
        .get()
    ).toMatchObject({ until: NOW + SCHEDULER_EXHAUSTED_PENDING_SWEEP_MS });

    // Inside the window, a newly written legacy row is not scanned by every dispatch pass.
    insertLegacy.run('legacy-2', 1, SCHEDULER_MAX_PLATFORM_ATTEMPTS);
    await recoverChunks(db, NOW + SCHEDULER_EXHAUSTED_PENDING_SWEEP_MS / 2);
    expect(storedChunk(sqlite, 'legacy-2').status).toBe('pending');

    // The expired window admits the next sweep.
    await recoverChunks(db, NOW + SCHEDULER_EXHAUSTED_PENDING_SWEEP_MS + 1);
    expect(storedChunk(sqlite, 'legacy-2').status).toBe('failed');
  });

  it('prunes retention state and expired cooldowns only when the maintenance window is due', async () => {
    // Open the maintenance window on an empty database.
    await recoverChunks(db, NOW);
    insertRun(sqlite, 'old-terminal');
    sqlite
      .prepare(
        "UPDATE benchmark_runs SET status = 'completed', completed_at = ? WHERE id = 'old-terminal'"
      )
      .run(new Date(NOW - 2 * 86400_000).toISOString());
    sqlite
      .prepare(`
      INSERT INTO scheduler_chunks (id, run_id, model, variant, providers, rep, chunk, case_ids, status)
      VALUES ('old-chunk', 'old-terminal', 'old/model', '', '[]', 0, 0, '["case"]', 'completed')`)
      .run();
    sqlite.prepare('INSERT INTO scheduler_runs (run_id) VALUES (?)').run('old-terminal');
    sqlite
      .prepare(`
      INSERT INTO scheduler_executions (run_id, model, variant, rep, case_id, token, started_at)
      VALUES ('old-terminal', 'old/model', '', 0, 'case', 'token', ?)`)
      .run(NOW);
    sqlite
      .prepare("INSERT INTO scheduler_cooldowns (scope, key, until) VALUES ('model', 'expired', ?)")
      .run(NOW - 1);

    // Inside the window, retention and expired-cooldown cleanup are skipped entirely.
    await recoverChunks(db, NOW + SCHEDULER_EXHAUSTED_PENDING_SWEEP_MS / 2);
    expect(sqlite.prepare('SELECT COUNT(*) AS n FROM scheduler_chunks').get()?.n).toBe(1);
    expect(sqlite.prepare('SELECT COUNT(*) AS n FROM scheduler_runs').get()?.n).toBe(1);
    expect(sqlite.prepare('SELECT COUNT(*) AS n FROM scheduler_executions').get()?.n).toBe(1);
    expect(
      sqlite
        .prepare(
          "SELECT COUNT(*) AS n FROM scheduler_cooldowns WHERE scope = 'model' AND key = 'expired'"
        )
        .get()?.n
    ).toBe(1);

    await recoverChunks(db, NOW + SCHEDULER_EXHAUSTED_PENDING_SWEEP_MS + 1);
    expect(sqlite.prepare('SELECT COUNT(*) AS n FROM scheduler_chunks').get()?.n).toBe(0);
    expect(sqlite.prepare('SELECT COUNT(*) AS n FROM scheduler_runs').get()?.n).toBe(0);
    expect(sqlite.prepare('SELECT COUNT(*) AS n FROM scheduler_executions').get()?.n).toBe(0);
    expect(
      sqlite
        .prepare(
          "SELECT COUNT(*) AS n FROM scheduler_cooldowns WHERE scope = 'model' AND key = 'expired'"
        )
        .get()?.n
    ).toBe(0);
  });

  it('reads the existing benchmark cutover without issuing a write', async () => {
    const recorded: string[] = [];
    const wrapped = recordingD1(db, recorded);
    expect(await ensureBenchmarkCutover(wrapped, new Date(NOW).toISOString())).toBe(
      '1970-01-01T00:00:00.000Z'
    );
    expect(recorded).toHaveLength(1);
    expect(recorded[0]).toMatch(/SELECT cutover_at FROM benchmark_cutover/);
  });

  it('claims multiple rounds without rescanning occupancy or cooldowns', async () => {
    insertRun(sqlite, 'claim-scan');
    await scheduleRunChunks(db, {
      runId: 'claim-scan',
      entries: [{ model: 'scan/model', variant: '' }],
      repetitions: 1,
      caseIds: ['case-1', 'case-2', 'case-3', 'case-4'],
      chunkSize: 1,
    });
    const recorded: string[] = [];
    const claims = await claimScheduledChunks(
      recordingD1(db, recorded),
      schedulerConfig('{"slots":2}'),
      NOW,
      'claim-scan'
    );
    expect(claims).toHaveLength(2);
    expect(recorded.filter(sql => sql === SCHEDULER_LIVE_SQL)).toHaveLength(1);
    expect(
      recorded.filter(sql =>
        sql.includes("FROM scheduler_cooldowns WHERE scope = 'catalog' AND until > ? LIMIT 1")
      )
    ).toHaveLength(1);
    expect(recorded.filter(sql => sql === SCHEDULER_LANE_HEADS_SQL)).toHaveLength(1);
  });

  it('exits the claim loop once the free slots are filled', async () => {
    insertRun(sqlite, 'claim-full');
    await scheduleRunChunks(db, {
      runId: 'claim-full',
      entries: [{ model: 'full/model', variant: '' }],
      repetitions: 1,
      caseIds: ['case-1', 'case-2', 'case-3', 'case-4'],
      chunkSize: 1,
    });
    const recorded: string[] = [];
    const state = { activeSlots: 0 };
    const claims = await claimScheduledChunks(
      recordingD1(db, recorded),
      schedulerConfig('{"slots":1}'),
      NOW,
      'claim-full',
      { state }
    );
    expect(claims).toHaveLength(1);
    expect(state.activeSlots).toBe(1);
    expect(recorded.filter(sql => sql === SCHEDULER_LIVE_SQL)).toHaveLength(1);
    expect(recorded.filter(sql => sql === SCHEDULER_LANE_HEADS_SQL)).toHaveLength(1);
  });

  it("refunds a refused retry's attempt and ledger start against a real database", async () => {
    // The refund addresses the chunk by the CLAIM's id: a chunk id is the JSON of the block's
    // position, so binding the run id there matched nothing and silently left the block at its
    // cap. This runs the production helper against real migrations, not mocks.
    insertRun(sqlite, 'refund');
    await scheduleRunChunks(db, {
      runId: 'refund',
      entries: independentEntries(1),
      repetitions: 1,
      caseIds: ['case'],
      chunkSize: 1,
    });
    const config = schedulerConfig('{"slots":1}');
    const [claim] = await claimMany(db, config, 1, 'refund-claim', NOW);
    if (!claim) throw new Error('Expected the claim');
    expect(await startChunk(db, claim.id, claim.token, NOW)).toBe(true);
    // The retry spent its attempt and moved the ledger start, then was refused.
    sqlite.prepare('UPDATE scheduler_chunks SET attempts = 2 WHERE id = ?').run(claim.id);
    const ledgerKey = {
      runId: 'refund',
      model: claim.model,
      variant: claim.variant,
      rep: claim.rep,
      caseId: 'case',
      token: claim.token,
    };
    expect(await beginPaidCase(db, ledgerKey, NOW)).toBe(true);
    const retriedAt = NOW + 1;
    await restartPaidCaseStatement(
      db,
      {
        runId: 'refund',
        model: claim.model,
        variant: claim.variant,
        rep: claim.rep,
        caseId: 'case',
        token: claim.token,
        attemptStartedAt: NOW,
      },
      retriedAt
    ).run();

    await refundUnspentRetryAttempt(db, {
      claim: { id: claim.id, token: claim.token },
      engineIdentity: 'scheduler-storage-test',
      // `execution` carries the attempt's ORIGINAL start; `startedAt` is what the retry
      // wrote. Reverting restores the original, which is what the WHERE clause matches.
      execution: { ...ledgerKey, attemptStartedAt: NOW },
      startedAt: retriedAt,
    });

    expect(storedChunk(sqlite, claim.id).attempts).toBe(1);
    expect(
      sqlite.prepare('SELECT started_at FROM scheduler_executions WHERE case_id = ?').get('case')
    ).toEqual({ started_at: NOW });
  });

  /** Seeds the canonical case run the retry's fence moves, as the production claim does. */
  function seedCanonicalCaseRun(runId: string, claim: SchedulerClaim, startedAt: number): void {
    sqlite
      .prepare(
        `INSERT INTO benchmark_case_runs (
          engine_identity, model, variant, rep, case_id, status, generation,
          executor_run_id, executor_token, platform_covered, result_usable,
          created_at, updated_at, started_at
        ) VALUES (?, ?, ?, ?, 'case', 'running', 1, ?, ?, 1, 0, ?, ?, ?)`
      )
      .run(
        'scheduler-storage-test',
        claim.model,
        claim.variant,
        claim.rep,
        runId,
        claim.token,
        new Date(startedAt).toISOString(),
        new Date(startedAt).toISOString(),
        new Date(startedAt).toISOString()
      );
  }

  const retryStarts = () => ({
    ledger: sqlite
      .prepare('SELECT started_at FROM scheduler_executions WHERE case_id = ?')
      .get('case'),
    canonical: sqlite
      .prepare('SELECT started_at FROM benchmark_case_runs WHERE case_id = ?')
      .get('case'),
  });

  it('leaves both starts untouched when the consume statement refuses the retry', async () => {
    // The retry spends its attempt before it moves either start, so a refused spend means the
    // ledger start and the canonical case-run start were never touched and still agree — which
    // is what RunnerCancel's live check compares.
    insertRun(sqlite, 'refused');
    await scheduleRunChunks(db, {
      runId: 'refused',
      entries: independentEntries(1),
      repetitions: 1,
      caseIds: ['case'],
      chunkSize: 1,
    });
    const config = schedulerConfig('{"slots":1}');
    const [claim] = await claimMany(db, config, 1, 'refused-claim', NOW);
    if (!claim) throw new Error('Expected the claim');
    expect(await startChunk(db, claim.id, claim.token, NOW)).toBe(true);
    expect(
      await beginPaidCase(
        db,
        {
          runId: 'refused',
          model: claim.model,
          variant: claim.variant,
          rep: claim.rep,
          caseId: 'case',
          token: claim.token,
        },
        NOW
      )
    ).toBe(true);
    seedCanonicalCaseRun('refused', claim, NOW);
    sqlite.prepare('UPDATE scheduler_chunks SET attempts = 2 WHERE id = ?').run(claim.id);

    const before = retryStarts();
    // The canonical row really is seeded, so the assertion below is not undefined === undefined.
    expect(before.canonical).toEqual({ started_at: new Date(NOW).toISOString() });

    const consumed = await consumeRetryAttemptStatement(db, claim.id, claim.token, NOW + 1).run();
    expect(consumed.meta.changes).toBe(0);

    expect(retryStarts()).toEqual(before);
    expect(storedChunk(sqlite, claim.id).attempts).toBe(2);
  });

  it('moves both starts to the retry start when the fence accepts it', async () => {
    // The accepting path of the shared guard: a wrong bind order or a predicate that never
    // matches would silently refuse every retry in production, which assertions about
    // refusals alone cannot see. Everything the guard names is valid here.
    insertRun(sqlite, 'accepted');
    await scheduleRunChunks(db, {
      runId: 'accepted',
      entries: independentEntries(1),
      repetitions: 1,
      caseIds: ['case'],
      chunkSize: 1,
    });
    const config = schedulerConfig('{"slots":1}');
    const [claim] = await claimMany(db, config, 1, 'accepted-claim', NOW);
    if (!claim) throw new Error('Expected the claim');
    expect(await startChunk(db, claim.id, claim.token, NOW)).toBe(true);
    const ledgerKey = {
      runId: 'accepted',
      model: claim.model,
      variant: claim.variant,
      rep: claim.rep,
      caseId: 'case',
      token: claim.token,
    };
    expect(await beginPaidCase(db, ledgerKey, NOW)).toBe(true);
    seedCanonicalCaseRun('accepted', claim, NOW);
    const before = retryStarts();
    expect(before.canonical).toEqual({ started_at: new Date(NOW).toISOString() });

    const consumed = await consumeRetryAttemptStatement(db, claim.id, claim.token, NOW + 1).run();
    expect(consumed.meta.changes).toBe(1);
    const retriedAt = NOW + 1;
    const restarted = await db.batch([
      restartPaidCaseStatement(db, { ...ledgerKey, attemptStartedAt: NOW }, retriedAt),
      restartPaidCaseRunStatement(db, {
        key: {
          engineIdentity: 'scheduler-storage-test',
          model: claim.model,
          variant: claim.variant,
          rep: claim.rep,
          caseId: 'case',
        },
        executor: { runId: 'accepted', token: claim.token },
        startedAt: retriedAt,
      }),
    ]);

    expect(restarted.map(result => result.meta.changes)).toEqual([1, 1]);
    const retried = retryStarts();
    const ledgerStart = retried.ledger as { started_at: number };
    const canonicalStart = retried.canonical as { started_at: string };
    expect(ledgerStart).toEqual({ started_at: retriedAt });
    expect(canonicalStart).toEqual({ started_at: new Date(retriedAt).toISOString() });
    // Both starts name the same instant, which is what RunnerCancel's live check compares.
    expect(new Date(ledgerStart.started_at).toISOString()).toBe(canonicalStart.started_at);
    // The claim spent one attempt, and the retry spent exactly one more.
    expect(storedChunk(sqlite, claim.id).attempts).toBe(2);
  });

  it('puts both starts back to the first attempt when the retry never reached the model', async () => {
    // The retry's restart batch succeeded, then the retry was refused (container not reached or
    // the launch fence). The refund must restore the ledger start AND the canonical start to
    // the first attempt's, or RunnerCancel's live check compares two different instants.
    insertRun(sqlite, 'refunded');
    await scheduleRunChunks(db, {
      runId: 'refunded',
      entries: independentEntries(1),
      repetitions: 1,
      caseIds: ['case'],
      chunkSize: 1,
    });
    const config = schedulerConfig('{"slots":1}');
    const [claim] = await claimMany(db, config, 1, 'refunded-claim', NOW);
    if (!claim) throw new Error('Expected the claim');
    expect(await startChunk(db, claim.id, claim.token, NOW)).toBe(true);
    const ledgerKey = {
      runId: 'refunded',
      model: claim.model,
      variant: claim.variant,
      rep: claim.rep,
      caseId: 'case',
      token: claim.token,
    };
    expect(await beginPaidCase(db, ledgerKey, NOW)).toBe(true);
    seedCanonicalCaseRun('refunded', claim, NOW);
    const before = retryStarts();
    expect(before.canonical).toEqual({ started_at: new Date(NOW).toISOString() });

    // The retry spends its attempt and its restart batch succeeds, moving both starts.
    expect(
      (await consumeRetryAttemptStatement(db, claim.id, claim.token, NOW + 1).run()).meta.changes
    ).toBe(1);
    const retriedAt = NOW + 1;
    const restarted = await db.batch([
      restartPaidCaseStatement(db, { ...ledgerKey, attemptStartedAt: NOW }, retriedAt),
      restartPaidCaseRunStatement(db, {
        key: {
          engineIdentity: 'scheduler-storage-test',
          model: claim.model,
          variant: claim.variant,
          rep: claim.rep,
          caseId: 'case',
        },
        executor: { runId: 'refunded', token: claim.token },
        startedAt: retriedAt,
      }),
    ]);
    expect(restarted.map(result => result.meta.changes)).toEqual([1, 1]);
    expect(retryStarts().canonical).toEqual({ started_at: new Date(retriedAt).toISOString() });

    // The retry is then refused before reaching the model.
    await refundUnspentRetryAttempt(db, {
      claim: { id: claim.id, token: claim.token },
      engineIdentity: 'scheduler-storage-test',
      execution: { ...ledgerKey, attemptStartedAt: NOW },
      startedAt: retriedAt,
    });

    expect(retryStarts()).toEqual(before);
    expect(storedChunk(sqlite, claim.id).attempts).toBe(1);
  });

  it('applies both reverts or neither when the lease expires before the refund', async () => {
    // The canonical revert carries the ledger revert's guard term for term, so a lease that
    // expired between the restart and the refund refuses BOTH: the two starts stay equal (both
    // still at the retry start) instead of the canonical one drifting on its own.
    insertRun(sqlite, 'expired');
    await scheduleRunChunks(db, {
      runId: 'expired',
      entries: independentEntries(1),
      repetitions: 1,
      caseIds: ['case'],
      chunkSize: 1,
    });
    const config = schedulerConfig('{"slots":1}');
    const [claim] = await claimMany(db, config, 1, 'expired-claim', NOW);
    if (!claim) throw new Error('Expected the claim');
    expect(await startChunk(db, claim.id, claim.token, NOW)).toBe(true);
    const ledgerKey = {
      runId: 'expired',
      model: claim.model,
      variant: claim.variant,
      rep: claim.rep,
      caseId: 'case',
      token: claim.token,
    };
    expect(await beginPaidCase(db, ledgerKey, NOW)).toBe(true);
    seedCanonicalCaseRun('expired', claim, NOW);
    expect(
      (await consumeRetryAttemptStatement(db, claim.id, claim.token, NOW + 1).run()).meta.changes
    ).toBe(1);
    const retriedAt = NOW + 1;
    const restarted = await db.batch([
      restartPaidCaseStatement(db, { ...ledgerKey, attemptStartedAt: NOW }, retriedAt),
      restartPaidCaseRunStatement(db, {
        key: {
          engineIdentity: 'scheduler-storage-test',
          model: claim.model,
          variant: claim.variant,
          rep: claim.rep,
          caseId: 'case',
        },
        executor: { runId: 'expired', token: claim.token },
        startedAt: retriedAt,
      }),
    ]);
    expect(restarted.map(result => result.meta.changes)).toEqual([1, 1]);
    const atRetry = retryStarts();
    expect(atRetry.canonical).toEqual({ started_at: new Date(retriedAt).toISOString() });

    // The claim's lease expires before the refund runs.
    sqlite.prepare('UPDATE scheduler_chunks SET lease_until = 0 WHERE id = ?').run(claim.id);

    await refundUnspentRetryAttempt(db, {
      claim: { id: claim.id, token: claim.token },
      engineIdentity: 'scheduler-storage-test',
      execution: { ...ledgerKey, attemptStartedAt: NOW },
      startedAt: retriedAt,
    });

    // Both statements refused, so both starts are untouched and still agree.
    expect(retryStarts()).toEqual(atRetry);
    // The attempt refund is guarded by status/token only, so it still returns the spend.
    expect(storedChunk(sqlite, claim.id).attempts).toBe(1);
  });

  it('checks both reverts against one lease clock, so a lease inside the retry window cannot split them', async () => {
    // The ledger and canonical reverts must use the SAME lease clock. With the ledger clocked
    // at the first start and the canonical at the retry start, a lease expiring between them
    // satisfies one statement and refuses the other, and the two starts end up disagreeing.
    insertRun(sqlite, 'windows');
    await scheduleRunChunks(db, {
      runId: 'windows',
      entries: independentEntries(1),
      repetitions: 1,
      caseIds: ['case'],
      chunkSize: 1,
    });
    const config = schedulerConfig('{"slots":1}');
    const [claim] = await claimMany(db, config, 1, 'windows-claim', NOW);
    if (!claim) throw new Error('Expected the claim');
    expect(await startChunk(db, claim.id, claim.token, NOW)).toBe(true);
    const ledgerKey = {
      runId: 'windows',
      model: claim.model,
      variant: claim.variant,
      rep: claim.rep,
      caseId: 'case',
      token: claim.token,
    };
    expect(await beginPaidCase(db, ledgerKey, NOW)).toBe(true);
    seedCanonicalCaseRun('windows', claim, NOW);
    expect(
      (await consumeRetryAttemptStatement(db, claim.id, claim.token, NOW + 1).run()).meta.changes
    ).toBe(1);

    // The retry starts well after the first attempt, and the lease expires strictly between the
    // two — the window the two different clocks used to straddle.
    const retriedAt = NOW + 5_000;
    const restarted = await db.batch([
      restartPaidCaseStatement(db, { ...ledgerKey, attemptStartedAt: NOW }, retriedAt),
      restartPaidCaseRunStatement(db, {
        key: {
          engineIdentity: 'scheduler-storage-test',
          model: claim.model,
          variant: claim.variant,
          rep: claim.rep,
          caseId: 'case',
        },
        executor: { runId: 'windows', token: claim.token },
        startedAt: retriedAt,
      }),
    ]);
    expect(restarted.map(result => result.meta.changes)).toEqual([1, 1]);
    sqlite
      .prepare('UPDATE scheduler_chunks SET lease_until = ? WHERE id = ?')
      .run(NOW + 2_500, claim.id);

    await refundUnspentRetryAttempt(db, {
      claim: { id: claim.id, token: claim.token },
      engineIdentity: 'scheduler-storage-test',
      execution: { ...ledgerKey, attemptStartedAt: NOW },
      startedAt: retriedAt,
    });

    // Both fits the shared clock (the suite pins the system time to NOW), so both applied: the
    // two starts are equal again, at the first attempt's start.
    const after = retryStarts();
    expect(after.ledger).toEqual({ started_at: NOW });
    expect(after.canonical).toEqual({ started_at: new Date(NOW).toISOString() });
    expect(storedChunk(sqlite, claim.id).attempts).toBe(1);
  });

  it('moves neither start when the run ends between the consume and the restart', async () => {
    // The two restart statements carry the SAME guard, so a fence refusal cannot move only the
    // canonical row: here the consume succeeds, then the run is paused, and the batch's guard
    // refuses both. The retry's refund then restores the attempt and both starts still match.
    insertRun(sqlite, 'paused');
    await scheduleRunChunks(db, {
      runId: 'paused',
      entries: independentEntries(1),
      repetitions: 1,
      caseIds: ['case'],
      chunkSize: 1,
    });
    const config = schedulerConfig('{"slots":1}');
    const [claim] = await claimMany(db, config, 1, 'paused-claim', NOW);
    if (!claim) throw new Error('Expected the claim');
    expect(await startChunk(db, claim.id, claim.token, NOW)).toBe(true);
    const ledgerKey = {
      runId: 'paused',
      model: claim.model,
      variant: claim.variant,
      rep: claim.rep,
      caseId: 'case',
      token: claim.token,
    };
    expect(await beginPaidCase(db, ledgerKey, NOW)).toBe(true);
    seedCanonicalCaseRun('paused', claim, NOW);
    const before = retryStarts();
    expect(before.canonical).toBeDefined();

    const consumed = await consumeRetryAttemptStatement(db, claim.id, claim.token, NOW + 1).run();
    expect(consumed.meta.changes).toBe(1);
    // The run stops being live between the spend and the fence restart.
    sqlite.prepare("UPDATE benchmark_runs SET status = 'failed' WHERE id = 'paused'").run();
    const restarted = await db.batch([
      restartPaidCaseStatement(db, { ...ledgerKey, attemptStartedAt: NOW }, NOW + 1),
      restartPaidCaseRunStatement(db, {
        key: {
          engineIdentity: 'scheduler-storage-test',
          model: claim.model,
          variant: claim.variant,
          rep: claim.rep,
          caseId: 'case',
        },
        executor: { runId: 'paused', token: claim.token },
        startedAt: NOW + 1,
      }),
    ]);
    expect(restarted.map(result => result.meta.changes)).toEqual([0, 0]);
    expect(retryStarts()).toEqual(before);

    // The refusal refunds the attempt it spent; both starts were never touched.
    await refundUnspentRetryAttempt(db, {
      claim: { id: claim.id, token: claim.token },
      engineIdentity: 'scheduler-storage-test',
      execution: { ...ledgerKey, attemptStartedAt: NOW },
      startedAt: NOW + 1,
    });
    expect(storedChunk(sqlite, claim.id).attempts).toBe(1);
    expect(retryStarts()).toEqual(before);
  });
});
