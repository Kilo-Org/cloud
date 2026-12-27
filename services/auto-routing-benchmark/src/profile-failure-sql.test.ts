import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { URL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { applyBenchmarkMigrations, sqliteD1 } from '../test/sqlite-d1';
import {
  failOrphanedRunningProfiles,
  failPendingProfiles,
  listCurrentFailedProfiles,
  markProfilesFailedForEntries,
  markProfilesReadyForRun,
  markProfilesRunningForRun,
  recordLaneFailure,
  requeueRetryableCurrentProfiles,
  countRequeueableCurrentProfiles,
} from './db';
import {
  hasThrottleDiagnostic,
  isUnbilledTransientProviderResult,
  UNAVAILABLE_DIAGNOSTIC,
} from './cli-runner';
import { THROTTLE_DIAGNOSTIC } from './kilo-events';
import { DECIDER_CASES } from './datasets/decider-cases';
import { BENCHMARK_PROFILE_FAILURE_REASON_MAX_LENGTH } from '@kilocode/auto-routing-contracts';
import {
  BenchmarkModelCatalogSchema,
  CATALOG_CONTEXT_TOO_SMALL_REASON,
  CATALOG_NO_TOOL_SUPPORT_REASON,
  benchmarkPairUnavailability,
} from './platform-models';
import {
  profileFailureAssignments,
  profileFailureResetAssignments,
  profileFailureResetAssignmentsSql,
  profileFailureTerminalAssignmentsSql,
  unsupportedRejection,
  type ProfileFailure,
} from './profile-failure';
import { refreshCurrentProfiles } from './profile-refresh';
import { computeEngineIdentity, dispatchScheduler } from './run';
import {
  claimScheduledChunks,
  cooldownCatalog,
  deferCatalogChunk,
  scheduleRunChunks,
  schedulerConfig,
  startChunk,
} from './scheduler';

const HOUR = 3600_000;
const T0 = Date.parse('2026-11-20T00:00:00.000Z');
const iso = (ms: number) => new Date(ms).toISOString();
const current = { router: 'efficient' as const, engineIdentity: 'engine-test', repetitions: 1 };
const pair = { model: 'vendor/model', variant: null };

const providerDown: ProfileFailure = {
  failureClass: 'provider_unavailable',
  reason: 'Benchmark lane did not finish.',
};
const ambiguous: ProfileFailure = {
  failureClass: 'ambiguous_execution',
  reason: 'Benchmark lane did not finish.',
};

type StoredProfile = {
  status: string;
  failure_class: string | null;
  failure_attempts: number;
  model_failure_attempts: number;
  first_failed_at: string | null;
  retry_after: string | null;
  failure_reason: string | null;
};

describe('profile failure SQL assignment helpers', () => {
  it('derives reset assignments from the canonical reset definition', () => {
    const scalar = (value: string | number | null) =>
      value === null ? 'NULL' : typeof value === 'number' ? String(value) : `'${value}'`;
    expect(profileFailureResetAssignmentsSql()).toEqual(
      Object.fromEntries(
        Object.entries(profileFailureResetAssignments).map(([column, value]) => [
          column,
          scalar(value),
        ])
      )
    );
    expect(Object.keys(profileFailureResetAssignmentsSql()).sort()).toEqual([
      'failure_attempts',
      'failure_class',
      'failure_reason',
      'first_failed_at',
      'model_failure_attempts',
      'retry_after',
    ]);
  });

  it('derives terminal refusal assignments from the canonical failure transition', () => {
    const probe = profileFailureAssignments({ failureClass: 'catalog_absent', reason: '' }, '', 1);
    const assignments = profileFailureTerminalAssignmentsSql({
      failureClassSql: 'requested.failureClass',
      failureReasonSql: 'requested.failureReason',
      nowSql: '?6',
      firstFailedAtSql: '?6',
    });
    expect(Object.keys(assignments).sort()).toEqual(Object.keys(probe).sort());
    expect(assignments).toEqual({
      status: "'unavailable'",
      failure_reason: `substr(requested.failureReason, 1, ${BENCHMARK_PROFILE_FAILURE_REASON_MAX_LENGTH})`,
      failure_class: 'requested.failureClass',
      failure_attempts: '1',
      first_failed_at: '?6',
      retry_after: 'NULL',
      updated_at: '?6',
      completed_at: '?6',
    });
  });
});

describe('profile failure transitions (production migrations and real SQLite)', () => {
  let sqlite: DatabaseSync;
  let db: D1Database;

  beforeEach(() => {
    sqlite = new DatabaseSync(':memory:');
    applyBenchmarkMigrations(sqlite);
    db = sqliteD1(sqlite);
    sqlite
      .prepare(
        `INSERT INTO benchmark_profiles (router, model, variant, engine_identity, repetitions,
          status, requested_at, updated_at, platform_requested, user_requested)
         VALUES ('efficient', ?, '', ?, 1, 'pending', ?, ?, 1, 0)`
      )
      .run(pair.model, current.engineIdentity, iso(T0), iso(T0));
  });

  afterEach(() => sqlite.close());

  function stored(): StoredProfile {
    const row = sqlite
      .prepare(
        `SELECT status, failure_class, failure_attempts, model_failure_attempts, first_failed_at,
          retry_after, failure_reason FROM benchmark_profiles WHERE model = ?`
      )
      .get(pair.model);
    if (!row) throw new Error('Missing profile row');
    return row as StoredProfile;
  }

  async function failedRun(runId: string, failure: ProfileFailure, at: number) {
    expect(await markProfilesRunningForRun(db, runId, [pair], current, iso(at))).toEqual([pair]);
    await markProfilesFailedForEntries(
      db,
      runId,
      [{ model: pair.model, variant: '' }],
      failure,
      iso(at)
    );
  }

  async function requeue(at: number) {
    return requeueRetryableCurrentProfiles(db, current, 'both', iso(at));
  }

  it.each<ProfileFailure>([
    { failureClass: 'model_not_found', reason: 'Exact model unavailable.' },
    { failureClass: 'unsupported', reason: '576 of 576 measured cases failed the same way.' },
  ])('fails $failureClass permanently on the first run', async failure => {
    await failedRun('run-1', failure, T0);
    expect(stored()).toMatchObject({
      status: 'unavailable',
      failure_class: failure.failureClass,
      failure_attempts: 1,
      first_failed_at: iso(T0),
      retry_after: null,
    });
    expect(await requeue(T0 + 48 * HOUR)).toBe(0);
    expect(stored().status).toBe('unavailable');
    expect((await listCurrentFailedProfiles(db, current))[0]?.failure).toEqual({
      kind: 'permanent',
      failureClass: failure.failureClass,
      reason: failure.reason,
      attempts: 1,
      firstFailedAt: iso(T0),
      lastFailedAt: iso(T0),
      cause: 'terminal_class',
    });
  });

  it('fails a pending pair the catalog cannot run permanently before any run', async () => {
    await failPendingProfiles(
      db,
      current,
      [
        {
          model: pair.model,
          variant: '',
          failure: { failureClass: 'catalog_absent', reason: 'Not in the catalog.' },
        },
      ],
      iso(T0)
    );
    expect(stored()).toMatchObject({
      status: 'unavailable',
      failure_class: 'catalog_absent',
      failure_attempts: 1,
    });
    expect(await requeue(T0 + 48 * HOUR)).toBe(0);
  });

  it('retries a model-transient failure after its backoff without ending at a row-count budget', async () => {
    await failedRun('run-1', providerDown, T0);
    expect(stored()).toMatchObject({
      status: 'failed',
      failure_attempts: 1,
      model_failure_attempts: 1,
      retry_after: iso(T0 + HOUR),
    });
    expect(await requeue(T0 + HOUR / 2)).toBe(0);
    expect(stored().status).toBe('failed');
    expect(await requeue(T0 + HOUR)).toBe(1);
    expect(stored()).toMatchObject({
      status: 'pending',
      failure_class: 'provider_unavailable',
      failure_attempts: 1,
      first_failed_at: iso(T0),
      retry_after: null,
    });

    await failedRun('run-2', providerDown, T0 + 2 * HOUR);
    expect(stored()).toMatchObject({
      status: 'failed',
      failure_attempts: 2,
      first_failed_at: iso(T0),
      retry_after: iso(T0 + 4 * HOUR),
    });
    expect(await requeue(T0 + 4 * HOUR)).toBe(1);

    await failedRun('run-3', providerDown, T0 + 5 * HOUR);
    // A row counter is not proof of a failed run: only the attempt history can make a
    // retryable failure permanent, so three model-transient failures stay retryable.
    expect(stored()).toMatchObject({
      status: 'failed',
      failure_attempts: 3,
      model_failure_attempts: 3,
      retry_after: iso(T0 + 9 * HOUR),
    });
    expect(await requeue(T0 + 9 * HOUR)).toBe(1);
    expect(await listCurrentFailedProfiles(db, current)).toEqual([]);
  });

  it('requeues a still-backed-off retryable row now when the caller ignores the window', async () => {
    await failedRun('run-1', providerDown, T0);
    expect(stored()).toMatchObject({
      status: 'failed',
      failure_class: 'provider_unavailable',
      failure_attempts: 1,
      model_failure_attempts: 1,
      first_failed_at: iso(T0),
      retry_after: iso(T0 + HOUR),
    });
    // The default requeue still respects the window...
    expect(await requeue(T0 + HOUR / 2)).toBe(0);
    expect(stored().status).toBe('failed');

    // ...and ignoring it moves the same row without touching its history.
    expect(
      await requeueRetryableCurrentProfiles(db, current, 'both', iso(T0 + HOUR / 2), {
        ignoreBackoff: true,
      })
    ).toBe(1);
    expect(stored()).toMatchObject({
      status: 'pending',
      failure_class: 'provider_unavailable',
      failure_attempts: 1,
      model_failure_attempts: 1,
      first_failed_at: iso(T0),
      retry_after: null,
    });
  });

  it('never requeues a permanent failure, even when the caller ignores the window', async () => {
    await failedRun('run-1', { failureClass: 'catalog_absent', reason: 'Not in the catalog.' }, T0);
    expect(stored()).toMatchObject({ status: 'unavailable', retry_after: null });
    expect(
      await requeueRetryableCurrentProfiles(db, current, 'both', iso(T0 + 48 * HOUR), {
        ignoreBackoff: true,
      })
    ).toBe(0);
    expect(stored()).toMatchObject({
      status: 'unavailable',
      failure_class: 'catalog_absent',
      failure_attempts: 1,
      first_failed_at: iso(T0),
    });
  });

  it('leaves a row another queue alone, and skips a pair with a live chunk', async () => {
    await failedRun('run-1', providerDown, T0);
    sqlite
      .prepare(
        `INSERT INTO benchmark_profiles (router, model, variant, engine_identity, repetitions,
          status, failure_reason, failure_class, failure_attempts, first_failed_at, retry_after,
          requested_at, updated_at, platform_requested, user_requested)
         VALUES ('efficient', 'vendor/user-only', '', ?, 1, 'failed', 'Down',
          'provider_unavailable', 1, ?, ?, ?, ?, 0, 1)`
      )
      .run(current.engineIdentity, iso(T0), iso(T0 + HOUR), iso(T0), iso(T0));

    // The platform scope moves only its own row; the user-only failure stays put.
    expect(
      await requeueRetryableCurrentProfiles(db, current, 'platform', iso(T0 + HOUR / 2), {
        ignoreBackoff: true,
      })
    ).toBe(1);
    expect(
      sqlite.prepare(`SELECT status FROM benchmark_profiles WHERE model = 'vendor/user-only'`).get()
    ).toEqual({ status: 'failed' });
    // Keep only the platform row so the chunk check below cannot be satisfied by another row.
    sqlite.prepare(`DELETE FROM benchmark_profiles WHERE model = 'vendor/user-only'`).run();

    // A live chunk of the pair blocks it even though the row is back in the queue.
    sqlite
      .prepare(`UPDATE benchmark_profiles SET status = 'failed', retry_after = ? WHERE model = ?`)
      .run(iso(T0 + HOUR), pair.model);
    sqlite
      .prepare(
        `INSERT INTO benchmark_runs (id, router, kind, status, started_at, min_accuracy,
          switch_cost_factor, max_concurrency, engine_identity, repetitions)
         VALUES ('live-run', 'efficient', 'decider', 'running', ?, 0.7, 3, 4, ?, 1)`
      )
      .run(iso(T0), current.engineIdentity);
    sqlite
      .prepare(
        `INSERT INTO scheduler_chunks (id, run_id, model, variant, providers, rep, chunk,
          case_ids, status)
         VALUES ('live-chunk', 'live-run', ?, '', '[]', 0, 0, '[]', 'active')`
      )
      .run(pair.model);
    expect(
      await requeueRetryableCurrentProfiles(db, current, 'both', iso(T0 + HOUR / 2), {
        ignoreBackoff: true,
      })
    ).toBe(0);
    expect(stored().status).toBe('failed');

    sqlite.prepare(`UPDATE scheduler_chunks SET status = 'completed'`).run();
    expect(
      await requeueRetryableCurrentProfiles(db, current, 'both', iso(T0 + HOUR / 2), {
        ignoreBackoff: true,
      })
    ).toBe(1);
    expect(stored().status).toBe('pending');
  });

  it('never makes a retryable row permanent from its own counter, whatever the count', async () => {
    let at = T0;
    const failures = [
      providerDown,
      providerDown,
      ambiguous,
      ambiguous,
      ambiguous,
      ambiguous,
      ambiguous,
    ];
    for (const [index, failure] of failures.entries()) {
      await failedRun(`run-${index}`, failure, at);
      expect(stored().status).toBe('failed');
      at += 48 * HOUR;
      expect(await requeue(at)).toBe(1);
    }
    expect(stored()).toMatchObject({
      status: 'pending',
      failure_attempts: 7,
      model_failure_attempts: 2,
    });
    // One more leaves the counter far past the proven-attempt budget and it is still
    // retryable: without attempt-history proof nothing is invalidated.
    await failedRun('run-final', ambiguous, at);
    expect(stored()).toMatchObject({ status: 'failed', failure_attempts: 8 });
    expect(await requeue(at + 48 * HOUR)).toBe(1);
  });

  it('counts an orphaned claim as a retryable infrastructure failure', async () => {
    expect(await markProfilesRunningForRun(db, 'gone-run', [pair], current, iso(T0))).toEqual([
      pair,
    ]);
    expect(
      await failOrphanedRunningProfiles(db, 'Run ended unsettled.', iso(T0 + 1), iso(T0 + 1))
    ).toBe(1);
    expect(stored()).toMatchObject({
      status: 'failed',
      failure_class: 'orphaned_claim',
      failure_attempts: 1,
      model_failure_attempts: 0,
    });
  });

  it('clears the failure history when a run measures the pair', async () => {
    await failedRun('run-1', providerDown, T0);
    await requeue(T0 + HOUR);
    await failedRun('run-2', providerDown, T0 + 2 * HOUR);
    await requeue(T0 + 10 * HOUR);
    await markProfilesRunningForRun(db, 'run-3', [pair], current, iso(T0 + 11 * HOUR));
    await markProfilesReadyForRun(db, 'run-3', iso(T0 + 12 * HOUR));
    expect(stored()).toEqual({
      status: 'ready',
      failure_class: null,
      failure_attempts: 0,
      model_failure_attempts: 0,
      first_failed_at: null,
      retry_after: null,
      failure_reason: null,
    });
    expect(await listCurrentFailedProfiles(db, current)).toEqual([]);
  });

  const refresh = (catalog: unknown, at: number) =>
    refreshCurrentProfiles(
      db,
      { ...current, entries: [pair], mode: 'refresh' },
      BenchmarkModelCatalogSchema.parse(catalog),
      iso(at)
    );

  const catalogHasPair = BenchmarkModelCatalogSchema.parse({ data: [{ id: pair.model }] });
  const readmitAt = (repetitions: number, at: number, nowIso = iso(at)) =>
    refreshCurrentProfiles(
      db,
      { ...current, repetitions, entries: [pair], mode: 'readmit' },
      catalogHasPair,
      nowIso
    );
  const readmit = (at: number) => readmitAt(current.repetitions, at);

  /** The current repetition's row is permanent; another repetition count still retryable. */
  function seedSiblingRepetitions() {
    sqlite
      .prepare(
        `UPDATE benchmark_profiles SET status = 'unavailable', failure_reason = 'gone',
          failure_class = 'catalog_absent', retry_after = NULL
         WHERE model = ? AND repetitions = 1`
      )
      .run(pair.model);
    sqlite
      .prepare(
        `INSERT INTO benchmark_profiles (router, model, variant, engine_identity, repetitions,
          status, failure_reason, failure_class, failure_attempts, first_failed_at, retry_after,
          requested_at, updated_at, platform_requested, user_requested)
         VALUES ('efficient', ?, '', ?, 3, 'failed', 'Down', 'provider_unavailable', 1, ?, ?, ?, ?, 1, 0)`
      )
      .run(pair.model, current.engineIdentity, iso(T0), iso(T0 + HOUR), iso(T0), iso(T0));
  }

  function siblingStatuses() {
    return sqlite
      .prepare(
        `SELECT repetitions, status FROM benchmark_profiles WHERE model = ? ORDER BY repetitions`
      )
      .all(pair.model);
  }

  it('counts exactly the rows a backoff-ignoring requeue moves, excluding live chunks', async () => {
    await failedRun('run-1', providerDown, T0);
    const countNow = () =>
      countRequeueableCurrentProfiles(db, current, 'platform', iso(T0 + HOUR / 2), {
        ignoreBackoff: true,
      });
    const requeueNow = () =>
      requeueRetryableCurrentProfiles(db, current, 'platform', iso(T0 + HOUR / 2), {
        ignoreBackoff: true,
      });

    expect(await countNow()).toBe(1);
    expect(await requeueNow()).toBe(1);
    expect(await countNow()).toBe(0);

    sqlite
      .prepare(`UPDATE benchmark_profiles SET status = 'failed', retry_after = ? WHERE model = ?`)
      .run(iso(T0 + HOUR), pair.model);
    sqlite
      .prepare(
        `INSERT INTO benchmark_runs (id, router, kind, status, started_at, min_accuracy,
          switch_cost_factor, max_concurrency, engine_identity, repetitions)
         VALUES ('live-run', 'efficient', 'decider', 'running', ?, 0.7, 3, 4, ?, 1)`
      )
      .run(iso(T0), current.engineIdentity);
    sqlite
      .prepare(
        `INSERT INTO scheduler_chunks (id, run_id, model, variant, providers, rep, chunk,
          case_ids, status)
         VALUES ('live-chunk', 'live-run', ?, '', '[]', 0, 0, '[]', 'active')`
      )
      .run(pair.model);
    // The count applies the same live-chunk guard as the write.
    expect(await countNow()).toBe(0);
    expect(await requeueNow()).toBe(0);

    sqlite.prepare(`UPDATE scheduler_chunks SET status = 'completed'`).run();
    expect(await countNow()).toBe(1);
    expect(await requeueNow()).toBe(1);
  });

  it('leaves a bulk-requeued row untouched when its re-admit lands in the same millisecond', async () => {
    await failedRun('run-1', providerDown, T0);
    const instant = iso(T0 + 48 * HOUR);
    expect(
      await requeueRetryableCurrentProfiles(db, current, 'platform', instant, {
        ignoreBackoff: true,
      })
    ).toBe(1);

    // Same wall-clock instant: only the row-selection guard can prove this batch matched.
    await expect(readmitAt(current.repetitions, T0 + 48 * HOUR, instant)).resolves.toEqual({
      refreshed: [],
      unavailable: [],
      skipped: [pair],
      refusals: [],
    });
    expect(stored().status).toBe('pending');
    expect(
      sqlite
        .prepare(`SELECT invalidated_at FROM benchmark_profiles WHERE model = ?`)
        .get(pair.model)
    ).toEqual({ invalidated_at: null });
    expect(
      sqlite
        .prepare(`SELECT COUNT(*) AS count FROM profile_attempt_history WHERE outcome = 'reset'`)
        .get()
    ).toEqual({ count: 0 });
  });

  it('keeps an unavailable sibling repetition when the re-admitted repetition was requeued', async () => {
    seedSiblingRepetitions();
    const instant = iso(T0 + HOUR / 2);
    expect(
      await requeueRetryableCurrentProfiles(
        db,
        { ...current, repetitions: 3 },
        'platform',
        instant,
        { ignoreBackoff: true }
      )
    ).toBe(1);
    expect(siblingStatuses()).toEqual([
      { repetitions: 1, status: 'unavailable' },
      { repetitions: 3, status: 'pending' },
    ]);

    // The current row is pending, so this batch inserted no reset row; without that
    // proof the sibling clear must not run.
    await expect(readmitAt(3, T0 + HOUR / 2, instant)).resolves.toEqual({
      refreshed: [],
      unavailable: [],
      skipped: [pair],
      refusals: [],
    });
    expect(siblingStatuses()).toEqual([
      { repetitions: 1, status: 'unavailable' },
      { repetitions: 3, status: 'pending' },
    ]);
    expect(
      sqlite
        .prepare(`SELECT COUNT(*) AS count FROM profile_attempt_history WHERE outcome = 'reset'`)
        .get()
    ).toEqual({ count: 0 });
  });

  it('clears a historical unavailable sibling on a generic refresh with no current row', async () => {
    const historical = { model: 'vendor/historical', variant: null };
    sqlite
      .prepare(
        `INSERT INTO benchmark_profiles (router, model, variant, engine_identity, repetitions,
          status, failure_reason, failure_class, failure_attempts, model_failure_attempts,
          first_failed_at, retry_after, requested_at, updated_at, platform_requested,
          user_requested)
         VALUES ('efficient', ?, '', ?, 3, 'unavailable', 'gone', 'catalog_absent', 1, 2, ?, ?,
          ?, ?, 0, 1)`
      )
      .run(historical.model, current.engineIdentity, iso(T0), iso(T0 + HOUR), iso(T0), iso(T0));

    // Repetition 1 has no row for this pair: the generic refresh has no current row to
    // match, and its catalog-based sibling clear must still run.
    await expect(
      refreshCurrentProfiles(
        db,
        { ...current, entries: [historical], mode: 'refresh' },
        BenchmarkModelCatalogSchema.parse({ data: [{ id: historical.model }] }),
        iso(T0 + HOUR)
      )
    ).resolves.toEqual({
      refreshed: [],
      unavailable: [],
      skipped: [historical],
      refusals: [],
    });
    expect(
      sqlite
        .prepare(
          `SELECT status, failure_reason, failure_class, failure_attempts,
            model_failure_attempts, first_failed_at, retry_after
           FROM benchmark_profiles WHERE model = ? AND repetitions = 3`
        )
        .get(historical.model)
    ).toEqual({
      status: 'pending',
      failure_reason: null,
      failure_class: null,
      failure_attempts: 0,
      model_failure_attempts: 0,
      first_failed_at: null,
      retry_after: null,
    });
  });

  it('clears the unavailable sibling when this batch proves it re-admitted the row', async () => {
    seedSiblingRepetitions();
    await expect(readmitAt(3, T0 + HOUR)).resolves.toEqual({
      refreshed: [pair],
      unavailable: [],
      skipped: [],
      refusals: [],
    });
    expect(siblingStatuses()).toEqual([
      { repetitions: 1, status: 'pending' },
      { repetitions: 3, status: 'pending' },
    ]);
    expect(
      sqlite
        .prepare(
          `SELECT COUNT(*) AS count, MAX(run_id) AS run_id FROM profile_attempt_history WHERE outcome = 'reset'`
        )
        .get()
    ).toEqual({ count: 1, run_id: expect.stringMatching(/^admit:/) });
  });

  it('re-admits a failed row atomically from the re-admit mode', async () => {
    await failedRun('run-1', providerDown, T0);
    await expect(readmit(T0 + HOUR)).resolves.toEqual({
      refreshed: [pair],
      unavailable: [],
      skipped: [],
      refusals: [],
    });
    expect(stored()).toMatchObject({
      status: 'pending',
      failure_class: null,
      failure_attempts: 0,
      model_failure_attempts: 0,
      first_failed_at: null,
      retry_after: null,
    });
    expect(
      sqlite
        .prepare(`SELECT invalidated_at FROM benchmark_profiles WHERE model = ?`)
        .get(pair.model)
    ).toEqual({ invalidated_at: null });
    expect(
      sqlite
        .prepare(`SELECT COUNT(*) AS count FROM profile_attempt_history WHERE outcome = 'reset'`)
        .get()
    ).toEqual({ count: 1 });
  });

  it('re-admits one permanent pair with a clean history when the catalog has it', async () => {
    await failedRun('run-1', { failureClass: 'model_not_found', reason: 'gone' }, T0);
    expect(await refresh({ data: [{ id: pair.model }] }, T0 + 2 * HOUR)).toEqual({
      refreshed: [pair],
      unavailable: [],
      skipped: [],
      refusals: [],
    });
    expect(stored()).toEqual({
      status: 'pending',
      failure_class: null,
      failure_attempts: 0,
      model_failure_attempts: 0,
      first_failed_at: null,
      retry_after: null,
      failure_reason: null,
    });
  });

  const tooSmallCatalog = { data: [{ id: pair.model, context_length: 16_384 }] };
  const refusalOf = (catalog: unknown) => {
    const tooSmall = catalog === tooSmallCatalog;
    return {
      entry: pair,
      failureClass: tooSmall ? 'context_too_small' : 'catalog_absent',
      reason: tooSmall
        ? CATALOG_CONTEXT_TOO_SMALL_REASON
        : 'Model or variant is unavailable in the executable benchmark catalog.',
    };
  };

  function wholeRow() {
    return sqlite.prepare('SELECT * FROM benchmark_profiles WHERE model = ?').get(pair.model);
  }

  it.each([
    { failure: { failureClass: 'model_not_found', reason: 'gone' }, catalog: { data: [] } },
    {
      failure: { failureClass: 'catalog_absent', reason: 'Not in the catalog.' },
      catalog: { data: [] },
    },
    { failure: providerDown, catalog: { data: [] } },
    { failure: providerDown, catalog: tooSmallCatalog },
  ] satisfies { failure: ProfileFailure; catalog: unknown }[])(
    'leaves a $failure.failureClass row untouched when the drain rule refuses its re-admit',
    async ({ failure, catalog }) => {
      await failedRun('run-1', failure, T0);
      if ((await requeue(T0 + HOUR)) === 1) await failedRun('run-2', failure, T0 + 2 * HOUR);
      const before = wholeRow();
      const [listedBefore] = await listCurrentFailedProfiles(db, current);
      expect(await refresh(catalog, T0 + 5 * HOUR)).toEqual({
        refreshed: [],
        unavailable: [pair],
        skipped: [],
        refusals: [refusalOf(catalog)],
      });
      expect(wholeRow()).toEqual(before);
      expect(stored().first_failed_at).toBe(iso(T0));
      expect((await listCurrentFailedProfiles(db, current))[0]).toEqual(listedBefore);
    }
  );

  it('bounds the variant it echoes in a refusal reason', async () => {
    const longVariant = 'v'.repeat(400);
    const result = await refresh(
      {
        data: [
          {
            id: pair.model,
            opencode: { variants: { high: { reasoning: { effort: 'high' } } } },
          },
        ],
      },
      T0 + HOUR
    );
    expect(result.refusals?.[0]?.reason).toBe(
      'Variant default is not offered for this model in the executable benchmark catalog.'
    );
    expect(
      benchmarkPairUnavailability(BenchmarkModelCatalogSchema.parse({ data: [{ id: 'm/x' }] }), {
        model: 'm/x',
        variant: longVariant,
      })?.reason.length
    ).toBeLessThanOrEqual(BENCHMARK_PROFILE_FAILURE_REASON_MAX_LENGTH);
  });

  it.each([
    {
      name: 'missing model',
      catalog: { data: [] },
      failureClass: 'catalog_absent',
      reason: 'Model or variant is unavailable in the executable benchmark catalog.',
    },
    {
      name: 'missing variant',
      catalog: {
        data: [
          { id: pair.model, opencode: { variants: { high: { reasoning: { effort: 'high' } } } } },
        ],
      },
      failureClass: 'catalog_absent',
      reason: 'Variant default is not offered for this model in the executable benchmark catalog.',
    },
    {
      name: 'no tool support',
      catalog: { data: [{ id: pair.model, supported_parameters: ['temperature'] }] },
      failureClass: 'catalog_absent',
      reason: CATALOG_NO_TOOL_SUPPORT_REASON,
    },
    {
      name: 'small context window',
      catalog: tooSmallCatalog,
      failureClass: 'context_too_small',
      reason: CATALOG_CONTEXT_TOO_SMALL_REASON,
    },
  ])(
    'fails a never-failed pair permanently and names the refusal: $name',
    async ({ catalog, failureClass, reason }) => {
      expect(await refresh(catalog, T0 + HOUR)).toEqual({
        refreshed: [],
        unavailable: [pair],
        skipped: [],
        refusals: [{ entry: pair, failureClass, reason }],
      });
      expect(stored()).toMatchObject({
        status: 'unavailable',
        failure_class: failureClass,
        failure_reason: reason,
        failure_attempts: 1,
        first_failed_at: iso(T0 + HOUR),
      });
    }
  );

  it('lists only failed rows a queue still wants, with their queues', async () => {
    await failedRun('run-1', providerDown, T0);
    sqlite
      .prepare(
        `INSERT INTO benchmark_profiles (router, model, variant, engine_identity, repetitions,
          status, failure_reason, failure_class, failure_attempts, requested_at, updated_at,
          platform_requested, user_requested)
         VALUES ('efficient', 'vendor/orphan', 'high', ?, 1, 'unavailable', 'gone',
          'catalog_absent', 1, ?, ?, 0, 0),
          ('efficient', 'vendor/both', 'high', ?, 1, 'unavailable', 'gone',
          'catalog_absent', 1, ?, ?, 1, 1)`
      )
      .run(current.engineIdentity, iso(T0), iso(T0), current.engineIdentity, iso(T0), iso(T0));
    expect(
      (await listCurrentFailedProfiles(db, current)).map(entry => ({
        model: entry.model,
        variant: entry.variant,
        queues: entry.queues,
        kind: entry.failure.kind,
      }))
    ).toEqual([
      { model: 'vendor/both', variant: 'high', queues: ['platform', 'user'], kind: 'permanent' },
      { model: 'vendor/model', variant: null, queues: ['platform'], kind: 'retryable' },
    ]);
  });
});

describe('profile failure migration backfill', () => {
  it('marks catalog, context and model-not-found failures permanent and keeps the rest retryable', () => {
    const sqlite = new DatabaseSync(':memory:');
    const directory = new URL('../migrations/', import.meta.url);
    const migrations = readdirSync(directory)
      .filter(name => name.endsWith('.sql'))
      .sort();
    const backfill = migrations.findIndex(name => name.startsWith('0032_'));
    for (const name of migrations.slice(0, backfill)) {
      sqlite.exec(readFileSync(new URL(name, directory), 'utf8'));
    }
    const insert = sqlite.prepare(
      `INSERT INTO benchmark_profiles (router, model, variant, engine_identity, repetitions,
        status, failure_reason, requested_at, updated_at, completed_at, platform_requested,
        user_requested)
       VALUES ('efficient', ?, '', 'engine', 1, ?, ?, '2026-11-19T22:00:00.000Z',
        '2026-11-19T22:59:00.000Z', ?, 1, 0)`
    );
    insert.run(
      'm/catalog',
      'failed',
      'Model or variant is unavailable in the executable benchmark catalog.',
      null
    );
    insert.run(
      'm/context',
      'failed',
      'Model context window leaves fewer than 20000 input tokens after the CLI completion reservation.',
      '2026-11-19T22:30:00.000Z'
    );
    insert.run(
      'm/not-found',
      'failed',
      'Exact benchmark model or variant is unavailable to the benchmark CLI; retry after availability is restored.',
      '2026-11-19T22:30:00.000Z'
    );
    insert.run(
      'm/lane',
      'failed',
      'Benchmark lane did not finish (queue retries exhausted or run timed out); retry to re-measure.',
      '2026-11-19T22:30:00.000Z'
    );
    insert.run('m/ready', 'ready', null, '2026-11-19T22:30:00.000Z');
    insert.run('m/pending', 'pending', null, null);

    sqlite.exec(readFileSync(new URL(migrations[backfill] ?? '', directory), 'utf8'));

    expect(
      sqlite
        .prepare(
          `SELECT model, status, failure_class, failure_attempts, first_failed_at, retry_after
           FROM benchmark_profiles ORDER BY model`
        )
        .all()
    ).toEqual([
      {
        model: 'm/catalog',
        status: 'unavailable',
        failure_class: 'catalog_absent',
        failure_attempts: 1,
        first_failed_at: '2026-11-19T22:59:00.000Z',
        retry_after: null,
      },
      {
        model: 'm/context',
        status: 'unavailable',
        failure_class: 'context_too_small',
        failure_attempts: 1,
        first_failed_at: '2026-11-19T22:30:00.000Z',
        retry_after: null,
      },
      {
        model: 'm/lane',
        status: 'failed',
        failure_class: 'unknown',
        failure_attempts: 1,
        first_failed_at: '2026-11-19T22:30:00.000Z',
        retry_after: '2026-11-19T22:30:00.000Z',
      },
      {
        model: 'm/not-found',
        status: 'unavailable',
        failure_class: 'model_not_found',
        failure_attempts: 1,
        first_failed_at: '2026-11-19T22:30:00.000Z',
        retry_after: null,
      },
      {
        model: 'm/pending',
        status: 'pending',
        failure_class: null,
        failure_attempts: 0,
        first_failed_at: null,
        retry_after: null,
      },
      {
        model: 'm/ready',
        status: 'ready',
        failure_class: null,
        failure_attempts: 0,
        first_failed_at: null,
        retry_after: null,
      },
    ]);
    sqlite.close();
  });
});

describe('unsupported provider rejection', () => {
  const rows = (count: number, error: string | null, timedOut = 0) =>
    Array.from({ length: count }, () => ({ error, timed_out: timedOut }));
  const toolUse =
    "\u001b[91m\u001b[1mError: \u001b[0mThis model doesn't support tool use in streaming mode.\n";

  it('fails an entry whose cases nearly all hit one rejection', () => {
    expect(unsupportedRejection([...rows(96, toolUse), ...rows(4, null)])).toEqual({
      failureClass: 'unsupported',
      reason:
        "96 of 100 measured cases failed with the same provider rejection: This model doesn't support tool use in streaming mode.",
    });
  });

  it('groups rejections that differ only in numbers', () => {
    const contextErrors = Array.from({ length: 20 }, (_, index) => ({
      error: `Error: This endpoint's maximum context length is 128000 tokens. However, you requested about ${183_000 + index} tokens`,
      timed_out: 0,
    }));
    expect(unsupportedRejection(contextErrors)?.failureClass).toBe('unsupported');
  });

  it.each([
    { name: 'below the share', input: [...rows(94, toolUse), ...rows(6, null)] },
    { name: 'timeouts', input: rows(100, 'Error: Upstream idle timeout exceeded') },
    { name: 'timed-out cases', input: rows(100, toolUse, 1) },
    {
      name: 'content filters',
      input: rows(100, "Error: The response was blocked by the provider's content filter"),
    },
    {
      name: 'throttles',
      input: rows(100, 'Error: Too Many Requests: Too many requests. Please try again later.'),
    },
    {
      name: 'empty output',
      input: rows(
        100,
        'Error: run ended without an assistant message; the model returned no output'
      ),
    },
    { name: 'wrong answers', input: rows(100, null) },
    { name: 'no cases', input: [] },
  ])('keeps $name as a measurement', ({ input }) => {
    expect(unsupportedRejection(input)).toBeNull();
  });
});

describe('a throttled or failing provider is never unsupported', () => {
  const toolUse = "Error: This model doesn't support tool use in streaming mode.";
  it.each([
    'Error: Upstream error from Provider: HTTP 429',
    'Error: Provider returned 429',
    'Error: Rate limit exceeded for this model, retry later',
    'Error: rate-limited by upstream',
    'Error: Too Many Requests',
    'Error: Upstream error: HTTP 503 Service Unavailable',
    'Error: Provider returned error status: 502',
    'Error: Internal Server Error',
    'Error: upstream returned HTTP 503',
    'Error: upstream returned HTTP: 503',
    'Error: upstream returned HTTP503',
    'Error: upstream returned HTTP\t503',
    'Error: upstream returned status502',
    'Error: upstream returned code: 501',
    'Error: bad gateway',
    'Error: xinternal server errorx',
    'Error: gateway timeout',
    'Error: temporarily unavailable',
    'Error: no output',
    'Error: timeout',
    'Error: time out',
    'Error: timed out',
    'Error: connection lost',
    'Error: try again',
    'Error: overloaded',
  ])('%s', error => {
    const failing = Array.from({ length: 100 }, () => ({ error, timed_out: 0 }));
    expect(unsupportedRejection(failing)).toBeNull();
    const mostlyThrottled = [
      ...failing.slice(0, 50),
      ...Array.from({ length: 50 }, () => ({ error: toolUse, timed_out: 0 })),
    ];
    expect(unsupportedRejection(mostlyThrottled)).toBeNull();
  });

  it('excludes every diagnostic the CLI classifies as a transient provider failure', () => {
    for (const error of [
      'Error: Provider returned 429',
      'Error: rate-limited by upstream',
      'Error: Internal Server Error',
      'Error: upstream returned HTTP 503 Service Unavailable',
    ]) {
      const result = {
        text: '',
        stderrTail: error,
        costUsd: 0,
        exitCode: 1,
        lastEventTypes: ['error'],
        timedOut: false,
      };
      expect(hasThrottleDiagnostic(result) || isUnbilledTransientProviderResult(result)).toBe(true);
      const rows = Array.from({ length: 100 }, () => ({ error, timed_out: 0 }));
      expect(unsupportedRejection(rows)).toBeNull();
    }
  });

  it.each([
    ['throttle', THROTTLE_DIAGNOSTIC],
    ['provider outage', UNAVAILABLE_DIAGNOSTIC],
  ] as const)('follows an expanded %s diagnostic', (_name, diagnostic) => {
    const error = 'Error: upstream capacity temporarily exhausted';
    const rows = Array.from({ length: 100 }, () => ({ error, timed_out: 0 }));
    expect(unsupportedRejection(rows)?.failureClass).toBe('unsupported');

    // Simulate adding a new diagnostic without changing the rejection classifier.
    const originalTest = diagnostic.test.bind(diagnostic);
    const matcher = vi
      .spyOn(diagnostic, 'test')
      .mockImplementation(value => value === error || originalTest(value));
    try {
      expect(unsupportedRejection(rows)).toBeNull();
    } finally {
      matcher.mockRestore();
    }
  });

  it.each([
    ['Error: HTTP 503', true],
    ['Error: HTTP: 503', false],
    ['Error: status 503', false],
    ['Error: code 503', false],
    ['Error: xinternal server errorx', false],
  ])('preserves CLI outage classification for %s', (error, expected) => {
    expect(
      isUnbilledTransientProviderResult({
        text: '',
        stderrTail: error,
        costUsd: 0,
        exitCode: 1,
        lastEventTypes: ['error'],
        timedOut: false,
      })
    ).toBe(expected);
  });

  it('still fails a capability rejection that mentions a number', () => {
    const rows = Array.from({ length: 100 }, (_, index) => ({
      error: `Error: This endpoint's maximum context length is 131072 tokens. However, you requested about ${183_000 + index} tokens`,
      timed_out: 0,
    }));
    expect(unsupportedRejection(rows)?.failureClass).toBe('unsupported');
  });
});

describe('settled run classification (production migrations and real SQLite)', () => {
  const RUN_ID = 'decider-settle';
  let sqlite: DatabaseSync;
  let env: Env;

  beforeEach(() => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('unavailable', { status: 503 }));
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    sqlite = new DatabaseSync(':memory:');
    applyBenchmarkMigrations(sqlite);
    // The scheduler's paid-cutover fence fails closed without this row.
    sqlite
      .prepare('INSERT INTO benchmark_cutover (id, cutover_at) VALUES (1, ?)')
      .run('1970-01-01T00:00:00.000Z');
    env = {
      BENCH_DB: sqliteD1(sqlite),
      BENCH_QUEUE: { send: async () => {} },
      BENCHMARK_SCHEDULER_CONFIG: '{}',
      AUTO_ROUTING_CONFIG: { put: async () => {}, delete: async () => {} },
    } as unknown as Env;
  });

  afterEach(() => {
    sqlite.close();
    vi.restoreAllMocks();
  });

  it.each([0, 5])('settles a configuration stop after %i failures', async previousAttempts => {
    const engineIdentity = computeEngineIdentity('decider', 'efficient');
    const now = new Date().toISOString();
    sqlite
      .prepare(
        `INSERT INTO benchmark_runs (id, router, kind, purpose, status, started_at, min_accuracy,
          switch_cost_factor, max_concurrency, repetitions, engine_identity, benchmark_user_id,
          benchmark_org_id, admission_marker)
         VALUES (?, 'efficient', 'decider', 'platform', 'running', ?, 0.7, 3, 0, 1, ?,
          'bot-internal-benchmark', 'benchmark-org', 'e2f3d4c5-0000-4000-8000-000000000001')`
      )
      .run(RUN_ID, now, engineIdentity);
    sqlite.prepare('INSERT INTO scheduler_runs (run_id) VALUES (?)').run(RUN_ID);
    for (const model of ['lane/configuration', 'lane/dead', 'lane/rejected', 'lane/healthy']) {
      sqlite
        .prepare("INSERT INTO run_models (run_id, model, variant, enqueued) VALUES (?, ?, '', 1)")
        .run(RUN_ID, model);
      sqlite
        .prepare(
          `INSERT INTO benchmark_profiles (router, model, variant, engine_identity, repetitions,
            status, run_id, requested_at, updated_at, platform_requested, user_requested)
           VALUES ('efficient', ?, '', ?, 1, 'running', ?, ?, ?, 1, 0)`
        )
        .run(model, engineIdentity, RUN_ID, now, now);
    }
    const insertCase = sqlite.prepare(
      `INSERT INTO case_results (run_id, model, variant, case_id, score, latency_ms, error, rep)
       VALUES (?, ?, '', ?, ?, 10, ?, 0)`
    );
    for (const [index, benchCase] of DECIDER_CASES.entries()) {
      insertCase.run(
        RUN_ID,
        'lane/rejected',
        benchCase.id,
        0,
        "Error: This model doesn't support tool use in streaming mode."
      );
      insertCase.run(
        RUN_ID,
        'lane/healthy',
        benchCase.id,
        index % 2,
        index % 2 === 0 ? 'Error: Upstream idle timeout exceeded' : null
      );
    }
    for (const [chunk, failureClass] of [
      [0, 'ambiguous_execution'],
      [1, 'provider_unavailable'],
      [2, 'server_misconfigured'],
    ] as const) {
      await recordLaneFailure(env.BENCH_DB, {
        runId: RUN_ID,
        model: 'lane/dead',
        variant: '',
        rep: 0,
        chunk,
        shard: 0,
        failureClass,
      });
    }
    // A run that reached the scheduler owes exactly what its chunks hold. The dead lane
    // materialized its cases and then died, so it is unfinished and fails with its most
    // severe recorded cause; the other two lanes hold results (zero-inference reuse
    // shape) and settle independently.
    sqlite
      .prepare(
        `INSERT INTO scheduler_chunks (id, run_id, model, variant, providers, rep, chunk,
          case_ids, status)
         VALUES ('dead-chunk', ?, 'lane/dead', '', '[]', 0, 0, ?, 'failed')`
      )
      .run(RUN_ID, JSON.stringify(DECIDER_CASES.map(benchCase => benchCase.id)));
    sqlite
      .prepare(
        `INSERT INTO scheduler_chunks (id, run_id, model, variant, providers, rep, chunk,
          case_ids, status)
         VALUES ('configuration-chunk', ?, 'lane/configuration', '', '[]', 0, 0, ?, 'failed')`
      )
      .run(RUN_ID, JSON.stringify(DECIDER_CASES.map(benchCase => benchCase.id)));
    await recordLaneFailure(env.BENCH_DB, {
      runId: RUN_ID,
      model: 'lane/configuration',
      variant: '',
      rep: 0,
      chunk: 0,
      shard: 0,
      failureClass: 'server_misconfigured',
    });
    const insertAttempt = sqlite.prepare(
      `INSERT INTO profile_attempt_history (router, model, variant, engine_identity,
        run_id, repetitions, outcome, attempted_at)
       VALUES ('efficient', 'lane/configuration', '', ?, ?, 1, 'failed', ?)`
    );
    for (let attempt = 0; attempt < previousAttempts; attempt++) {
      insertAttempt.run(engineIdentity, `prior-failure-${attempt}`, iso(T0 + attempt * HOUR));
    }
    sqlite
      .prepare(
        `UPDATE benchmark_profiles SET failure_attempts = ?, model_failure_attempts = ?
         WHERE model = 'lane/configuration'`
      )
      .run(previousAttempts, previousAttempts);

    await dispatchScheduler(env);

    expect(
      sqlite
        .prepare(
          `SELECT model, status, failure_class, failure_attempts, model_failure_attempts
           FROM benchmark_profiles ORDER BY model`
        )
        .all()
    ).toEqual([
      {
        model: 'lane/configuration',
        status: 'failed',
        failure_class: 'server_misconfigured',
        failure_attempts: previousAttempts,
        model_failure_attempts: previousAttempts,
      },
      {
        model: 'lane/dead',
        status: 'failed',
        failure_class: 'provider_unavailable',
        failure_attempts: 1,
        model_failure_attempts: 1,
      },
      {
        model: 'lane/healthy',
        status: 'ready',
        failure_class: null,
        failure_attempts: 0,
        model_failure_attempts: 0,
      },
      {
        model: 'lane/rejected',
        status: 'unavailable',
        failure_class: 'unsupported',
        failure_attempts: 1,
        model_failure_attempts: 0,
      },
    ]);
    expect(
      sqlite
        .prepare(
          "SELECT COUNT(*) AS n FROM profile_attempt_history WHERE model = 'lane/configuration'"
        )
        .get()
    ).toEqual({ n: previousAttempts });
    expect(
      sqlite
        .prepare("SELECT failure_class FROM run_lane_failures WHERE model = 'lane/configuration'")
        .get()
    ).toEqual({ failure_class: 'server_misconfigured' });
    const failed = await listCurrentFailedProfiles(env.BENCH_DB, {
      engineIdentity,
      repetitions: 1,
    });
    expect(failed.find(row => row.model === 'lane/configuration')?.failure).toMatchObject({
      kind: 'retryable',
      failureClass: 'unknown',
      attempts: previousAttempts,
      reason: 'The benchmark Gateway receiver is misconfigured.',
    });
    expect(sqlite.prepare('SELECT status FROM benchmark_runs WHERE id = ?').get(RUN_ID)).toEqual({
      status: 'completed',
    });
  });
});

describe('catalog load deferrals (production migrations and real SQLite)', () => {
  const NOW = Date.parse('2026-11-20T12:00:00.000Z');

  it('refunds the attempt, counts the deferral and holds every dispatch until the cooldown ends', async () => {
    const sqlite = new DatabaseSync(':memory:');
    applyBenchmarkMigrations(sqlite);
    sqlite
      .prepare('INSERT INTO benchmark_cutover (id, cutover_at) VALUES (1, ?)')
      .run('1970-01-01T00:00:00.000Z');
    const db = sqliteD1(sqlite);
    sqlite
      .prepare(
        `INSERT INTO benchmark_runs (id, router, kind, purpose, status, started_at, min_accuracy,
          switch_cost_factor, max_concurrency, repetitions, engine_identity, admission_marker)
         VALUES ('run', 'efficient', 'decider', 'platform', 'running', ?, 0.7, 3, 4, 1, 'engine',
          'e2f3d4c5-0000-4000-8000-000000000001')`
      )
      .run(iso(NOW));
    await scheduleRunChunks(db, {
      runId: 'run',
      entries: [
        { model: 'a/model', variant: null },
        { model: 'b/model', variant: null },
      ],
      repetitions: 1,
      caseIds: ['case-a'],
      chunkSize: 1,
    });
    const config = schedulerConfig('{"slots":1}');
    const [claim] = await claimScheduledChunks(db, config, NOW, 'first');
    if (!claim) throw new Error('Expected a claim');
    expect(await startChunk(db, claim.id, claim.token, NOW)).toBe(true);

    await deferCatalogChunk(db, claim.id, claim.token, NOW + 15_000);
    await cooldownCatalog(db, NOW + 15_000);

    expect(
      sqlite
        .prepare(
          'SELECT status, attempts, catalog_deferrals, available_at FROM scheduler_chunks WHERE id = ?'
        )
        .get(claim.id)
    ).toEqual({ status: 'pending', attempts: 0, catalog_deferrals: 1, available_at: NOW + 15_000 });
    expect(await claimScheduledChunks(db, config, NOW + 1_000, 'cooling')).toEqual([]);
    expect(await claimScheduledChunks(db, config, NOW + 15_000, 'after')).toHaveLength(1);
    sqlite.close();
  });
});
