import { DatabaseSync } from 'node:sqlite';
import { getTableColumns } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ProfileFailure } from './profile-failure';
import {
  COPIED_CASE_RESULT_COLUMNS,
  PROFILE_ATTEMPT_SKIP_REASONS,
  classifyProfileAttempt,
  profileAdmissionResetBatchStatement,
  settleProfileRunAttempts,
  type CaseResultRow,
  type ProfileAttemptClassificationInput,
} from './profile-failure-history';
import { BENCHMARK_PROFILE_FAILURE_REASON_MAX_LENGTH } from '@kilocode/auto-routing-contracts';
import { caseResults, profileAttemptHistory } from './db-schema';
import {
  getCaseResults,
  getCaseResultsWithCopiedSlots,
  markProfilesReadyForRun,
  reuseDeciderCaseResults,
} from './db';
import {
  GATEWAY_MISCONFIGURED_FAILURE_CLASS,
  PROFILE_FAILURE_BUDGET,
  parseProfileState,
} from './profile-failure';
import { applyBenchmarkMigrations, sqliteD1 } from '../test/sqlite-d1';

const HOUR = 3600_000;
const T0 = Date.parse('2026-11-20T00:00:00.000Z');
const iso = (ms: number) => new Date(ms).toISOString();
const ENGINE = 'engine-test';
const MODEL = 'vendor/model';
const CASE_ID = 'case-a';

const providerDown: ProfileFailure = {
  failureClass: 'provider_unavailable',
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

function classification(
  overrides: Partial<ProfileAttemptClassificationInput> = {}
): ProfileAttemptClassificationInput {
  return {
    enqueued: true,
    cancelled: false,
    payerFailure: false,
    fenced: false,
    failure: providerDown,
    freshValid: 0,
    copiedValid: 0,
    ...overrides,
  };
}

/** node:sqlite has no boolean binding; these two result columns are boolean|null in D1. */
function sqliteBoolean(value: boolean | null): number | null {
  if (value === null) return null;
  return value ? 1 : 0;
}

function row(overrides: Partial<CaseResultRow> = {}): CaseResultRow {
  return {
    run_id: 'run-1',
    model: MODEL,
    variant: '',
    case_id: CASE_ID,
    route_key: null,
    score: 0,
    latency_ms: 10,
    cost_usd: 0.01,
    input_tokens: 5,
    cached_input_tokens: 0,
    output_tokens: 9,
    reasoning_tokens: 0,
    error: null,
    fallback_reason: null,
    route_hit: null,
    retried: null,
    exit_code: 0,
    output_prefix: '{"ok":true}',
    event_count: 3,
    last_event_types: '["done"]',
    tool_calls: 0,
    tool_names: '[]',
    step_count: 1,
    final_finish_reason: 'stop',
    rep: 0,
    timed_out: 0,
    prompt_revision: 2,
    copied_from_prior: null,
    ...overrides,
  };
}

describe('profile attempt classification', () => {
  it('never counts fenced, unattempted or cancelled work', () => {
    expect(classifyProfileAttempt(classification({ fenced: true }))).toEqual({
      kind: 'skip',
      reason: 'fenced',
    });
    expect(classifyProfileAttempt(classification({ enqueued: false }))).toEqual({
      kind: 'skip',
      reason: 'not_attempted',
    });
    expect(classifyProfileAttempt(classification({ cancelled: true }))).toEqual({
      kind: 'skip',
      reason: 'cancelled',
    });
    expect(PROFILE_ATTEMPT_SKIP_REASONS).toEqual([
      'not_attempted',
      'cancelled',
      'payer_failure',
      'server_misconfigured',
      'fenced',
      'copied_only',
      'not_settled',
    ]);
  });

  it('never counts a paid-admission or payer failure as a model attempt', () => {
    expect(
      classifyProfileAttempt(
        classification({ payerFailure: true, failure: providerDown, freshValid: 0 })
      )
    ).toEqual({ kind: 'skip', reason: 'payer_failure' });
    // Payer failure wins even over a settled failure: no inference was requested.
    expect(classifyProfileAttempt(classification({ payerFailure: true, freshValid: 3 }))).toEqual({
      kind: 'skip',
      reason: 'payer_failure',
    });
  });

  it('treats one newly completed valid case as progress even when the entry still fails', () => {
    expect(
      classifyProfileAttempt(classification({ freshValid: 1, failure: providerDown }))
    ).toEqual({ kind: 'progress', freshValid: 1, copiedValid: 0 });
  });

  it('counts a real failure with no new valid case', () => {
    expect(classifyProfileAttempt(classification({ freshValid: 0 }))).toEqual({
      kind: 'failed',
      failure: providerDown,
      freshValid: 0,
      copiedValid: 0,
    });
  });

  it('does not treat a copied result as progress', () => {
    expect(
      classifyProfileAttempt(classification({ failure: null, freshValid: 0, copiedValid: 3 }))
    ).toEqual({ kind: 'skip', reason: 'copied_only' });
    // A failed entry whose only results were copies is a failed attempt, not progress.
    expect(classifyProfileAttempt(classification({ freshValid: 0, copiedValid: 3 }))).toEqual({
      kind: 'failed',
      failure: providerDown,
      freshValid: 0,
      copiedValid: 3,
    });
  });

  it('records nothing for a run with no result and no failure', () => {
    expect(classifyProfileAttempt(classification({ failure: null }))).toEqual({
      kind: 'skip',
      reason: 'not_settled',
    });
  });
});

describe('stored measurement signatures', () => {
  it('covers every copied case_results column and excludes the provenance marker', () => {
    const identity = new Set(['run_id', 'model', 'variant', 'case_id', 'rep']);
    const columns = Object.keys(getTableColumns(caseResults))
      .filter(column => !identity.has(column) && column !== 'copied_from_prior')
      .sort();
    expect(columns).toEqual([...COPIED_CASE_RESULT_COLUMNS].sort());
    expect(Object.keys(getTableColumns(caseResults))).toContain('copied_from_prior');
    expect(COPIED_CASE_RESULT_COLUMNS).not.toContain('copied_from_prior');
  });
});

describe('profile failure history (production migrations and real SQLite)', () => {
  let sqlite: DatabaseSync;
  let db: D1Database;

  beforeEach(() => {
    sqlite = new DatabaseSync(':memory:');
    applyBenchmarkMigrations(sqlite);
    db = sqliteD1(sqlite);
  });

  afterEach(() => sqlite.close());

  function insertRun(
    runId: string,
    startedAt: string,
    status = 'running',
    router = 'efficient',
    engine = ENGINE,
    kind = 'decider'
  ) {
    sqlite
      .prepare(
        `INSERT INTO benchmark_runs (id, router, kind, purpose, status, started_at,
          min_accuracy, switch_cost_factor, max_concurrency, repetitions, engine_identity)
         VALUES (?, ?, ?, 'platform', ?, ?, 0.7, 3, 0, ?, ?)`
      )
      .run(runId, router, kind, status, startedAt, 1, engine);
  }

  function claimProfile(
    runId: string,
    options: {
      repetitions?: number;
      router?: string;
      variant?: string;
      model?: string;
      engine?: string;
    } = {}
  ) {
    const repetitions = options.repetitions ?? 1;
    sqlite
      .prepare(
        `INSERT INTO benchmark_profiles (router, model, variant, engine_identity, repetitions,
          status, run_id, requested_at, updated_at, platform_requested, user_requested)
         VALUES (?, ?, ?, ?, ?, 'running', ?, ?, ?, 1, 0)
         ON CONFLICT (router, model, variant, engine_identity, repetitions) DO UPDATE SET
           status = 'running', run_id = excluded.run_id, updated_at = excluded.updated_at`
      )
      .run(
        options.router ?? 'efficient',
        options.model ?? MODEL,
        options.variant ?? '',
        options.engine ?? ENGINE,
        repetitions,
        runId,
        iso(T0),
        iso(T0)
      );
  }

  function insertResult(
    runId: string,
    overrides: Partial<CaseResultRow> = {},
    options: { model?: string; variant?: string } = {}
  ) {
    const result = row({ run_id: runId, model: options.model ?? MODEL, ...overrides });
    sqlite
      .prepare(
        `INSERT INTO case_results (run_id, model, variant, case_id, route_key, score, latency_ms,
          cost_usd, input_tokens, cached_input_tokens, output_tokens, reasoning_tokens, error,
          fallback_reason, route_hit, retried, exit_code, output_prefix, event_count,
          last_event_types, tool_calls, tool_names, step_count, final_finish_reason, rep,
          timed_out, prompt_revision, copied_from_prior)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        result.run_id,
        result.model,
        options.variant ?? '',
        result.case_id,
        result.route_key,
        result.score,
        result.latency_ms,
        result.cost_usd,
        result.input_tokens,
        result.cached_input_tokens,
        result.output_tokens,
        result.reasoning_tokens,
        result.error,
        result.fallback_reason,
        sqliteBoolean(result.route_hit),
        sqliteBoolean(result.retried),
        result.exit_code,
        result.output_prefix,
        result.event_count,
        result.last_event_types,
        result.tool_calls,
        result.tool_names,
        result.step_count,
        result.final_finish_reason,
        result.rep,
        result.timed_out,
        result.prompt_revision,
        result.copied_from_prior
      );
  }

  function stored(model = MODEL, variant = '', router = 'efficient', repetitions = 1) {
    const profile = sqlite
      .prepare(
        `SELECT status, failure_class, failure_attempts, model_failure_attempts, first_failed_at,
          retry_after, failure_reason FROM benchmark_profiles
         WHERE router = ? AND model = ? AND variant = ? AND engine_identity = ? AND repetitions = ?`
      )
      .get(router, model, variant, ENGINE, repetitions);
    if (!profile) throw new Error('Missing profile row');
    return profile as StoredProfile;
  }

  function attemptCount(model = MODEL, variant = '', router = 'efficient') {
    return Number(
      sqlite
        .prepare(
          `SELECT COUNT(*) AS n FROM profile_attempt_history
           WHERE router = ? AND model = ? AND variant = ? AND engine_identity = ?`
        )
        .get(router, model, variant, ENGINE)?.n
    );
  }

  /**
   * A binding that records every statement it is asked to prepare and the size of every
   * batch, so a split read or a per-model loop is visible to the tests.
   */
  function captureStatements(): { db: D1Database; statements: string[]; batchSizes: number[] } {
    const statements: string[] = [];
    const batchSizes: number[] = [];
    const base = sqliteD1(sqlite);
    const proxy = new Proxy(base, {
      get(target, property) {
        if (property === 'prepare')
          return (sql: string) => {
            statements.push(sql);
            return target.prepare(sql);
          };
        if (property === 'batch')
          return (batch: D1PreparedStatement[]) => {
            batchSizes.push(batch.length);
            return target.batch(batch);
          };
        return Reflect.get(target, property);
      },
    }) as D1Database;
    return { db: proxy, statements, batchSizes };
  }

  async function settleFailure(
    index: number,
    options: {
      at?: number;
      failure?: ProfileFailure;
      repetitions?: number;
      router?: string;
      variant?: string;
      model?: string;
    } = {}
  ) {
    const at = options.at ?? T0 + index * HOUR;
    const runId = `run-${index}`;
    const repetitions = options.repetitions ?? 1;
    insertRun(runId, iso(at), 'running', options.router ?? 'efficient');
    claimProfile(runId, {
      repetitions,
      router: options.router,
      variant: options.variant,
      model: options.model,
    });
    const failure = options.failure ?? providerDown;
    return settleProfileRunAttempts(db, {
      runId,
      router: (options.router ?? 'efficient') as 'efficient',
      engineIdentity: ENGINE,
      repetitions,
      nowIso: iso(at),
      rows: [],
      attempts: [
        {
          entry: { model: options.model ?? MODEL, variant: options.variant || null },
          failure,
        },
      ],
    });
  }

  it('keeps profile_attempt_history columns aligned with the Drizzle schema', () => {
    const columns = sqlite.prepare('PRAGMA table_info(profile_attempt_history)').all() as {
      name: string;
    }[];
    expect(columns.map(column => column.name)).toEqual(
      Object.keys(getTableColumns(profileAttemptHistory))
    );
  });

  it('counts one attempt per run, across repetition counts, and is permanent above five', async () => {
    const repetitions = [1, 3, 1, 3, 1];
    for (const [index, reps] of repetitions.entries()) {
      const settled = await settleFailure(index, { repetitions: reps });
      expect(settled[0]).toMatchObject({ outcome: 'failed', permanent: false });
      const rowStored = stored(MODEL, '', 'efficient', reps);
      expect(rowStored.status).toBe('failed');
      expect(rowStored.failure_attempts).toBe(index + 1);
    }
    expect(stored(MODEL, '', 'efficient', 1).failure_attempts).toBe(5);

    const sixth = await settleFailure(5, { repetitions: 3 });
    expect(sixth[0]).toMatchObject({ outcome: 'failed', permanent: true });
    const permanent = stored(MODEL, '', 'efficient', 3);
    expect(PROFILE_FAILURE_BUDGET).toBe(6);
    expect(permanent).toMatchObject({
      status: 'unavailable',
      failure_attempts: 6,
      retry_after: null,
    });
    expect(attemptCount()).toBe(6);
  });

  it('counts a redelivered finalization once', async () => {
    await settleFailure(1);
    // Same run id finalized again, as a duplicate consumer would.
    await settleProfileRunAttempts(db, {
      runId: 'run-1',
      router: 'efficient',
      engineIdentity: ENGINE,
      repetitions: 1,
      nowIso: iso(T0 + 2 * HOUR),
      rows: [],
      attempts: [{ entry: { model: MODEL, variant: null }, failure: providerDown }],
    });
    expect(attemptCount()).toBe(1);
    expect(stored('vendor/model', '', 'efficient', 1).failure_attempts).toBe(1);
  });

  it('restarts the streak on a valid score of zero', async () => {
    await settleFailure(1);
    await settleFailure(2);
    expect(stored().failure_attempts).toBe(2);

    insertRun('progress', iso(T0 + 3 * HOUR));
    claimProfile('progress');
    insertResult('progress', { score: 0 });
    const settled = await settleProfileRunAttempts(db, {
      runId: 'progress',
      router: 'efficient',
      engineIdentity: ENGINE,
      repetitions: 1,
      nowIso: iso(T0 + 3 * HOUR),
      rows: [row({ run_id: 'progress', score: 0 })],
      attempts: [{ entry: { model: MODEL, variant: null }, failure: null }],
    });
    expect(settled[0]).toMatchObject({ outcome: 'progress', freshValid: 1, copiedValid: 0 });
    await markProfilesReadyForRun(db, 'progress', iso(T0 + 3 * HOUR));
    expect(stored()).toMatchObject({ status: 'ready', failure_attempts: 0, first_failed_at: null });

    const next = await settleFailure(4, { at: T0 + 4 * HOUR });
    expect(next[0]).toMatchObject({ outcome: 'failed', permanent: false });
    expect(stored().failure_attempts).toBe(1);
  });

  it('keeps the streak through a partially progressed entry that still fails', async () => {
    await settleFailure(1);
    await settleFailure(2);
    insertRun('partial', iso(T0 + 3 * HOUR));
    claimProfile('partial');
    const partial = row({ run_id: 'partial', latency_ms: 99 });
    insertResult('partial', { latency_ms: 99 });
    const settled = await settleProfileRunAttempts(db, {
      runId: 'partial',
      router: 'efficient',
      engineIdentity: ENGINE,
      repetitions: 1,
      nowIso: iso(T0 + 3 * HOUR),
      rows: [partial],
      attempts: [{ entry: { model: MODEL, variant: null }, failure: providerDown }],
    });
    expect(settled[0]).toMatchObject({ outcome: 'progress' });
    expect(stored()).toMatchObject({
      status: 'failed',
      failure_attempts: 0,
      model_failure_attempts: 0,
      first_failed_at: iso(T0 + 3 * HOUR),
      retry_after: iso(T0 + 4 * HOUR),
    });
    const next = await settleFailure(4, { at: T0 + 4 * HOUR });
    expect(next[0]).toMatchObject({ outcome: 'failed' });
    expect(stored().failure_attempts).toBe(1);
  });

  it('preserves counters and history for a zero-progress Gateway configuration stop', async () => {
    await settleFailure(1);
    const before = stored();
    insertRun('gateway-stop', iso(T0 + 2 * HOUR));
    claimProfile('gateway-stop');
    const longReason =
      'Gateway misconfigured: ' + 'x'.repeat(BENCHMARK_PROFILE_FAILURE_REASON_MAX_LENGTH + 10);
    const settled = await settleProfileRunAttempts(db, {
      runId: 'gateway-stop',
      router: 'efficient',
      engineIdentity: ENGINE,
      repetitions: 1,
      nowIso: iso(T0 + 2 * HOUR),
      rows: [],
      attempts: [
        {
          entry: { model: MODEL, variant: null },
          failure: { failureClass: 'unknown', reason: longReason },
          gatewayMisconfigured: true,
        },
      ],
    });
    expect(settled[0]).toMatchObject({
      outcome: 'skip',
      reason: GATEWAY_MISCONFIGURED_FAILURE_CLASS,
    });
    expect(attemptCount()).toBe(1);
    const after = stored();
    expect(after).toMatchObject({
      status: 'failed',
      failure_class: GATEWAY_MISCONFIGURED_FAILURE_CLASS,
      failure_attempts: before.failure_attempts,
      model_failure_attempts: before.model_failure_attempts,
      first_failed_at: before.first_failed_at,
      retry_after: iso(T0 + 3 * HOUR),
    });
    expect(after.failure_reason).toBe(
      longReason.slice(0, BENCHMARK_PROFILE_FAILURE_REASON_MAX_LENGTH)
    );
    const times = sqlite
      .prepare('SELECT updated_at, completed_at FROM benchmark_profiles WHERE model = ?')
      .get(MODEL) as { updated_at: string; completed_at: string };
    expect(times).toEqual({ updated_at: iso(T0 + 2 * HOUR), completed_at: iso(T0 + 2 * HOUR) });
    const state = parseProfileState({
      status: 'failed',
      run_id: null,
      failure_reason: after.failure_reason,
      failure_class: after.failure_class,
      failure_attempts: after.failure_attempts,
      model_failure_attempts: after.model_failure_attempts,
      first_failed_at: after.first_failed_at,
      retry_after: after.retry_after,
      completed_at: iso(T0 + 2 * HOUR),
      updated_at: iso(T0 + 2 * HOUR),
    });
    expect(state).toMatchObject({
      kind: 'retryable_failure',
      failure: { failureClass: 'unknown', attempts: before.failure_attempts },
    });
  });

  it('resets history and records progress for a Gateway stop with fresh progress', async () => {
    await settleFailure(1);
    insertRun('gateway-progress', iso(T0 + 2 * HOUR));
    claimProfile('gateway-progress');
    const progressRow = row({ run_id: 'gateway-progress', score: 0 });
    insertResult('gateway-progress', { score: 0 });
    const longReason =
      'Gateway misconfigured: ' + 'y'.repeat(BENCHMARK_PROFILE_FAILURE_REASON_MAX_LENGTH + 10);
    const settled = await settleProfileRunAttempts(db, {
      runId: 'gateway-progress',
      router: 'efficient',
      engineIdentity: ENGINE,
      repetitions: 1,
      nowIso: iso(T0 + 2 * HOUR),
      rows: [progressRow],
      attempts: [
        {
          entry: { model: MODEL, variant: null },
          failure: { failureClass: 'unknown', reason: longReason },
          gatewayMisconfigured: true,
        },
      ],
    });
    expect(settled[0]).toMatchObject({ outcome: 'progress', freshValid: 1 });
    expect(attemptCount()).toBe(2);
    expect(
      sqlite
        .prepare(
          `SELECT outcome FROM profile_attempt_history
           WHERE run_id = 'gateway-progress' AND model = ? AND variant = ''`
        )
        .get(MODEL)
    ).toEqual({ outcome: 'progress' });
    const after = stored();
    expect(after).toMatchObject({
      status: 'failed',
      failure_class: GATEWAY_MISCONFIGURED_FAILURE_CLASS,
      failure_attempts: 0,
      model_failure_attempts: 0,
      first_failed_at: iso(T0 + 2 * HOUR),
      retry_after: iso(T0 + 3 * HOUR),
    });
    expect(after.failure_reason).toBe(
      longReason.slice(0, BENCHMARK_PROFILE_FAILURE_REASON_MAX_LENGTH)
    );
  });

  it('never counts a payer failure as an attempt or a model failure', async () => {
    await settleFailure(1);
    insertRun('payer', iso(T0 + 2 * HOUR));
    claimProfile('payer');
    const settled = await settleProfileRunAttempts(db, {
      runId: 'payer',
      router: 'efficient',
      engineIdentity: ENGINE,
      repetitions: 1,
      nowIso: iso(T0 + 2 * HOUR),
      rows: [],
      attempts: [
        {
          entry: { model: MODEL, variant: null },
          payerFailure: true,
          failure: providerDown,
        },
      ],
    });
    expect(settled[0]).toMatchObject({ outcome: 'skip', reason: 'payer_failure' });
    expect(attemptCount()).toBe(1);
    expect(stored().failure_attempts).toBe(1);
  });

  it('does not extend or reset the streak on a fully reused run, a cancel or an omission', async () => {
    await settleFailure(1);
    await settleFailure(2);

    insertRun('prior', iso(T0), 'completed');
    insertResult('prior', { latency_ms: 42 });
    insertRun('reused', iso(T0 + 3 * HOUR));
    claimProfile('reused');
    await reuseDeciderCaseResults(db, {
      runId: 'reused',
      router: 'efficient',
      engineIdentity: ENGINE,
      repetitions: 1,
      entries: [{ model: MODEL, variant: null }],
      minimumRevisions: {},
    });
    const reused = await settleProfileRunAttempts(db, {
      runId: 'reused',
      router: 'efficient',
      engineIdentity: ENGINE,
      repetitions: 1,
      nowIso: iso(T0 + 3 * HOUR),
      rows: [row({ run_id: 'reused', latency_ms: 42 })],
      attempts: [{ entry: { model: MODEL, variant: null }, failure: null }],
    });
    expect(reused[0]).toMatchObject({ outcome: 'skip', reason: 'copied_only' });
    expect(attemptCount()).toBe(2);
    expect(stored().failure_attempts).toBe(2);

    insertRun('cancelled', iso(T0 + 4 * HOUR));
    claimProfile('cancelled');
    const cancelled = await settleProfileRunAttempts(db, {
      runId: 'cancelled',
      router: 'efficient',
      engineIdentity: ENGINE,
      repetitions: 1,
      nowIso: iso(T0 + 4 * HOUR),
      rows: [],
      attempts: [
        { entry: { model: MODEL, variant: null }, failure: providerDown, cancelled: true },
      ],
    });
    expect(cancelled[0]).toMatchObject({ outcome: 'skip', reason: 'cancelled' });
    expect(attemptCount()).toBe(2);

    insertRun('omitted', iso(T0 + 5 * HOUR));
    await settleProfileRunAttempts(db, {
      runId: 'omitted',
      router: 'efficient',
      engineIdentity: ENGINE,
      repetitions: 1,
      nowIso: iso(T0 + 5 * HOUR),
      rows: [],
      attempts: [
        { entry: { model: MODEL, variant: null }, enqueued: false, failure: providerDown },
      ],
    });
    expect(attemptCount()).toBe(2);

    const next = await settleFailure(6, { at: T0 + 6 * HOUR });
    expect(next[0]).toMatchObject({ outcome: 'failed' });
    expect(stored().failure_attempts).toBe(3);
  });

  it('keeps each router, model, effort and engine streak apart', async () => {
    await settleFailure(1);
    await settleFailure(2);
    expect(stored(MODEL, '', 'efficient', 1).failure_attempts).toBe(2);

    expect((await settleFailure(3, { at: T0 + 3 * HOUR, router: 'frontier' }))[0]).toMatchObject({
      outcome: 'failed',
    });
    expect(stored(MODEL, '', 'frontier', 1).failure_attempts).toBe(1);

    expect(
      (await settleFailure(4, { at: T0 + 4 * HOUR, variant: 'high', repetitions: 1 }))[0]
    ).toMatchObject({ outcome: 'failed' });
    expect(stored(MODEL, 'high', 'efficient', 1).failure_attempts).toBe(1);

    expect((await settleFailure(5, { at: T0 + 5 * HOUR, model: 'vendor/other' }))[0]).toMatchObject(
      { outcome: 'failed' }
    );
    expect(stored('vendor/other', '', 'efficient', 1).failure_attempts).toBe(1);

    insertRun('engine-next', iso(T0 + 6 * HOUR));
    claimProfile('engine-next', { engine: 'engine-next' });
    const engineNext = await settleProfileRunAttempts(db, {
      runId: 'engine-next',
      router: 'efficient',
      engineIdentity: 'engine-next',
      repetitions: 1,
      nowIso: iso(T0 + 6 * HOUR),
      rows: [],
      attempts: [{ entry: { model: MODEL, variant: null }, failure: providerDown }],
    });
    expect(engineNext[0]).toMatchObject({ outcome: 'failed' });
    expect(stored(MODEL, '', 'efficient', 1)).toMatchObject({
      failure_attempts: 2,
      status: 'failed',
    });
    expect(
      Number(
        sqlite
          .prepare(
            `SELECT failure_attempts FROM benchmark_profiles
             WHERE engine_identity = 'engine-next' AND model = ?`
          )
          .get(MODEL)?.failure_attempts
      )
    ).toBe(1);
  });

  it('starts a new streak after an explicit admin re-admission', async () => {
    await settleFailure(1);
    await settleFailure(2);
    await settleFailure(3);
    expect(stored().failure_attempts).toBe(3);

    await db.batch([
      profileAdmissionResetBatchStatement(db, {
        router: 'efficient',
        engineIdentity: ENGINE,
        repetitions: 1,
        mode: 'readmit',
        selectionJson: JSON.stringify([
          { model: MODEL, variant: '', available: true, repairRunId: null },
        ]),
        admittedAt: iso(T0 + 4 * HOUR),
        batchId: 'readmit-1',
      }),
    ]);
    sqlite
      .prepare(
        `UPDATE benchmark_profiles SET status = 'pending', run_id = NULL, failure_class = NULL,
          failure_reason = NULL, failure_attempts = 0, model_failure_attempts = 0,
          first_failed_at = NULL, retry_after = NULL, requested_at = ?, updated_at = ?
         WHERE model = ?`
      )
      .run(iso(T0 + 4 * HOUR), iso(T0 + 4 * HOUR), MODEL);

    const settled = await settleFailure(5, { at: T0 + 5 * HOUR });
    expect(settled[0]).toMatchObject({ outcome: 'failed', permanent: false });
    expect(stored().failure_attempts).toBe(1);
  });

  it('keeps the existing terminal diagnoses and never ends a retryable class early', async () => {
    const terminal = await settleFailure(1, {
      failure: { failureClass: 'model_not_found', reason: 'Exact model unavailable.' },
    });
    expect(terminal[0]).toMatchObject({ outcome: 'failed', permanent: true });
    expect(stored()).toMatchObject({
      status: 'unavailable',
      failure_attempts: 1,
      failure_class: 'model_not_found',
    });

    // A model-transient class is not permanent at three attempts: only the sixth proven
    // zero-progress attempt can invalidate it.
    for (const index of [2, 3, 4]) {
      const settled = await settleFailure(index, {
        at: T0 + index * HOUR,
        model: 'vendor/transient',
        failure: providerDown,
      });
      expect(settled[0]).toMatchObject({ outcome: 'failed', permanent: false });
      expect(stored('vendor/transient').status).toBe('failed');
    }
    expect(stored('vendor/transient')).toMatchObject({
      failure_attempts: 3,
      model_failure_attempts: 3,
    });
  });

  it('counts failed attempts inserted out of chronological order', async () => {
    insertRun('late', iso(T0 + 2 * HOUR));
    claimProfile('late');
    const insertAttempt = sqlite.prepare(
      `INSERT INTO profile_attempt_history (router, model, variant, engine_identity, run_id,
        repetitions, outcome, failure_class, failure_reason, attempted_at)
       VALUES ('efficient', ?, '', ?, ?, 1, 'failed', 'provider_unavailable', 'down', ?)`
    );
    insertAttempt.run(MODEL, ENGINE, 'late', iso(T0 + 2 * HOUR));
    insertAttempt.run(MODEL, ENGINE, 'early', iso(T0 + 1 * HOUR));

    await settleProfileRunAttempts(db, {
      runId: 'late',
      router: 'efficient',
      engineIdentity: ENGINE,
      repetitions: 1,
      nowIso: iso(T0 + 2 * HOUR),
      rows: [],
      attempts: [{ entry: { model: MODEL, variant: null }, failure: providerDown }],
    });
    expect(stored().failure_attempts).toBe(2);
  });

  it('projects only the case result columns run finalization reads', async () => {
    insertRun('projected', iso(T0));
    insertResult('projected', { latency_ms: 7, retried: false, route_hit: true });

    const probe = captureStatements();
    db = probe.db;
    const rows = await getCaseResults(db, 'projected');
    const snapshot = await getCaseResultsWithCopiedSlots(db, {
      runId: 'projected',
      router: 'efficient',
      engineIdentity: ENGINE,
    });

    const projectedKeys = [
      'cached_input_tokens',
      'case_id',
      'copied_from_prior',
      'cost_usd',
      'error',
      'exit_code',
      'input_tokens',
      'latency_ms',
      'model',
      'output_tokens',
      'reasoning_tokens',
      'rep',
      'route_hit',
      'route_key',
      'score',
      'timed_out',
      'variant',
    ];
    expect(Object.keys(rows[0] ?? {}).sort()).toEqual(projectedKeys);
    expect(Object.keys(snapshot.rows[0] ?? {}).sort()).toEqual(projectedKeys);
    expect(rows[0]).toMatchObject({ route_hit: true });
    expect(snapshot.rows[0]).toMatchObject({ route_hit: true });
    expect(rows[0]).not.toHaveProperty('retried');
    expect(rows[0]).not.toHaveProperty('output_prefix');

    const [resultsSql, snapshotResultsSql] = probe.statements;
    for (const sql of [resultsSql, snapshotResultsSql]) {
      expect(sql).not.toMatch(/\bselect\s+\*/i);
      expect(sql).not.toContain('output_prefix');
      expect(sql).not.toContain('last_event_types');
      expect(sql).not.toContain('tool_names');
      expect(sql).not.toContain('final_finish_reason');
      expect(sql).not.toContain('fallback_reason');
      expect(sql).not.toContain('retried');
    }
  });

  it('recognises a copied row from the same D1 snapshot as the results', async () => {
    insertRun('source', iso(T0), 'completed');
    insertResult('source', { latency_ms: 7, retried: false, route_hit: true });
    insertRun('copy', iso(T0 + HOUR));
    await reuseDeciderCaseResults(db, {
      runId: 'copy',
      router: 'efficient',
      engineIdentity: ENGINE,
      repetitions: 1,
      entries: [{ model: MODEL, variant: null }],
      minimumRevisions: {},
    });

    const snapshot = await getCaseResultsWithCopiedSlots(db, {
      runId: 'copy',
      router: 'efficient',
      engineIdentity: ENGINE,
    });
    // The batch decodes `route_hit` exactly like the Drizzle path the rest of the run reads
    // results with, so signatures and copy detection compare like for like.
    expect(snapshot.rows).toEqual(await getCaseResults(db, 'copy'));
    expect(snapshot.rows[0]).toMatchObject({ route_hit: true });
    expect(snapshot.copiedSlots.size).toBe(1);

    const settled = await settleProfileRunAttempts(db, {
      runId: 'copy',
      router: 'efficient',
      engineIdentity: ENGINE,
      repetitions: 1,
      nowIso: iso(T0 + HOUR),
      rows: snapshot.rows,
      copiedSlots: snapshot.copiedSlots,
      attempts: [{ entry: { model: MODEL, variant: null }, failure: null }],
    });
    expect(settled[0]).toMatchObject({
      outcome: 'skip',
      reason: 'copied_only',
      freshValid: 0,
      copiedValid: 1,
    });
  });

  it('reads the results and copied slots in one D1 batch and settles without another read', async () => {
    insertRun('source', iso(T0), 'completed');
    insertResult('source', { latency_ms: 7, retried: true, route_hit: false });
    insertRun('copy', iso(T0 + HOUR));
    await reuseDeciderCaseResults(db, {
      runId: 'copy',
      router: 'efficient',
      engineIdentity: ENGINE,
      repetitions: 1,
      entries: [{ model: MODEL, variant: null }],
      minimumRevisions: {},
    });

    const probe = captureStatements();
    db = probe.db;
    const snapshot = await getCaseResultsWithCopiedSlots(db, {
      runId: 'copy',
      router: 'efficient',
      engineIdentity: ENGINE,
    });
    // Both reads are one atomic batch, so a grader between them cannot be observed.
    expect(probe.batchSizes).toEqual([2]);
    expect(probe.statements).toHaveLength(2);
    expect(snapshot.rows).toHaveLength(1);
    expect(snapshot.copiedSlots.size).toBe(1);

    const before = probe.statements.length;
    await settleProfileRunAttempts(db, {
      runId: 'copy',
      router: 'efficient',
      engineIdentity: ENGINE,
      repetitions: 1,
      nowIso: iso(T0 + HOUR),
      rows: snapshot.rows,
      copiedSlots: snapshot.copiedSlots,
      attempts: [{ entry: { model: MODEL, variant: null }, failure: null }],
    });
    // Settling reads no case_results at all when the snapshot's slots are supplied.
    expect(probe.statements.slice(before).filter(sql => sql.includes('case_results'))).toHaveLength(
      0
    );
  });

  it('settles a multi-model run with one history read and exact per-pair counts', async () => {
    insertRun('prior', iso(T0), 'completed');
    insertResult('prior', { latency_ms: 7 }, { model: 'vendor/copied' });
    insertResult('prior', { latency_ms: 7 }, { model: 'vendor/mixed' });
    insertRun('current', iso(T0 + HOUR));
    for (const model of ['vendor/copied', 'vendor/mixed', 'vendor/failed']) {
      claimProfile('current', { model });
    }
    insertResult('current', { latency_ms: 7 }, { model: 'vendor/copied' });
    insertResult('current', { latency_ms: 7 }, { model: 'vendor/mixed' });
    insertResult('current', { case_id: 'case-b', latency_ms: 11 }, { model: 'vendor/mixed' });
    insertResult('current', { error: 'boom', exit_code: 1 }, { model: 'vendor/failed' });

    const probe = captureStatements();
    db = probe.db;
    const before = probe.statements.length;
    const settled = await settleProfileRunAttempts(db, {
      runId: 'current',
      router: 'efficient',
      engineIdentity: ENGINE,
      repetitions: 1,
      nowIso: iso(T0 + HOUR),
      rows: [
        row({ run_id: 'current', model: 'vendor/copied', latency_ms: 7 }),
        row({ run_id: 'current', model: 'vendor/mixed', latency_ms: 7 }),
        row({ run_id: 'current', model: 'vendor/mixed', case_id: 'case-b', latency_ms: 11 }),
        row({ run_id: 'current', model: 'vendor/failed', error: 'boom', exit_code: 1 }),
      ],
      attempts: [
        { entry: { model: 'vendor/copied', variant: null }, failure: null },
        { entry: { model: 'vendor/mixed', variant: null }, failure: null },
        { entry: { model: 'vendor/failed', variant: null }, failure: providerDown },
      ],
    });

    // One read for the whole run: a per-model loop would prepare one query per pair.
    expect(probe.statements.slice(before).filter(sql => sql.includes('case_results'))).toHaveLength(
      1
    );
    expect(
      settled.map(({ outcome, reason, freshValid, copiedValid }) => ({
        outcome,
        reason,
        freshValid,
        copiedValid,
      }))
    ).toEqual([
      { outcome: 'skip', reason: 'copied_only', freshValid: 0, copiedValid: 1 },
      { outcome: 'progress', reason: undefined, freshValid: 1, copiedValid: 1 },
      { outcome: 'failed', reason: undefined, freshValid: 0, copiedValid: 0 },
    ]);
  });

  it('classifies a differing copied column as fresh, null versus a value included', async () => {
    insertRun('prior', iso(T0), 'completed');
    insertResult('prior', { case_id: 'case-a', latency_ms: 7 });
    insertResult('prior', { case_id: 'case-b', output_prefix: null });
    insertRun('current', iso(T0 + HOUR));
    claimProfile('current');
    insertResult('current', { case_id: 'case-a', latency_ms: 8 });
    insertResult('current', { case_id: 'case-b' });
    insertResult('current', { case_id: 'case-c' });

    const settled = await settleProfileRunAttempts(db, {
      runId: 'current',
      router: 'efficient',
      engineIdentity: ENGINE,
      repetitions: 1,
      nowIso: iso(T0 + HOUR),
      rows: [
        row({ run_id: 'current', case_id: 'case-a', latency_ms: 8 }),
        row({ run_id: 'current', case_id: 'case-b' }),
        row({ run_id: 'current', case_id: 'case-c' }),
      ],
      attempts: [{ entry: { model: MODEL, variant: null }, failure: null }],
    });
    expect(settled[0]).toMatchObject({ outcome: 'progress', freshValid: 3, copiedValid: 0 });
  });

  it('derives copied slots in memory from marked rows without another history read', async () => {
    insertRun('source', iso(T0), 'completed');
    insertResult('source', { latency_ms: 7 });
    insertRun('copy', iso(T0 + HOUR));
    await reuseDeciderCaseResults(db, {
      runId: 'copy',
      router: 'efficient',
      engineIdentity: ENGINE,
      repetitions: 1,
      entries: [{ model: MODEL, variant: null }],
      minimumRevisions: {},
    });

    const probe = captureStatements();
    db = probe.db;
    const snapshot = await getCaseResultsWithCopiedSlots(db, {
      runId: 'copy',
      router: 'efficient',
      engineIdentity: ENGINE,
    });
    expect(snapshot.rows[0]?.copied_from_prior).toBe(1);
    const before = probe.statements.length;
    const settled = await settleProfileRunAttempts(db, {
      runId: 'copy',
      router: 'efficient',
      engineIdentity: ENGINE,
      repetitions: 1,
      nowIso: iso(T0 + HOUR),
      rows: snapshot.rows,
      attempts: [{ entry: { model: MODEL, variant: null }, failure: null }],
    });
    expect(probe.statements.slice(before).filter(sql => sql.includes('case_results'))).toHaveLength(
      0
    );
    expect(settled[0]).toMatchObject({
      outcome: 'skip',
      reason: 'copied_only',
      freshValid: 0,
      copiedValid: 1,
    });
  });

  it('trusts a fresh marker even when the measurement matches a prior run', async () => {
    insertRun('prior', iso(T0), 'completed');
    insertResult('prior', { latency_ms: 7 });
    insertRun('current', iso(T0 + HOUR));
    claimProfile('current');
    // Same measurement content as the prior run, but explicitly freshly measured.
    insertResult('current', { latency_ms: 7, copied_from_prior: 0 });

    const probe = captureStatements();
    db = probe.db;
    const before = probe.statements.length;
    const settled = await settleProfileRunAttempts(db, {
      runId: 'current',
      router: 'efficient',
      engineIdentity: ENGINE,
      repetitions: 1,
      nowIso: iso(T0 + HOUR),
      rows: [row({ run_id: 'current', latency_ms: 7, copied_from_prior: 0 })],
      attempts: [{ entry: { model: MODEL, variant: null }, failure: null }],
    });
    expect(probe.statements.slice(before).filter(sql => sql.includes('case_results'))).toHaveLength(
      0
    );
    expect(settled[0]).toMatchObject({ outcome: 'progress', freshValid: 1, copiedValid: 0 });
  });

  it('reads no history at all when no attempt produced a valid row', async () => {
    insertRun('prior', iso(T0), 'completed');
    insertResult('prior', { latency_ms: 7 });
    insertRun('current', iso(T0 + HOUR));
    claimProfile('current');
    insertResult('current', { error: 'boom', exit_code: 1 });

    const probe = captureStatements();
    db = probe.db;
    const before = probe.statements.length;
    const settled = await settleProfileRunAttempts(db, {
      runId: 'current',
      router: 'efficient',
      engineIdentity: ENGINE,
      repetitions: 1,
      nowIso: iso(T0 + HOUR),
      rows: [row({ run_id: 'current', error: 'boom', exit_code: 1 })],
      attempts: [{ entry: { model: MODEL, variant: null }, failure: providerDown }],
    });
    expect(probe.statements.slice(before).filter(sql => sql.includes('case_results'))).toHaveLength(
      0
    );
    expect(settled[0]).toMatchObject({ outcome: 'failed', freshValid: 0, copiedValid: 0 });
  });

  it('only accepts a strictly earlier settled decider run as the copy source', async () => {
    // A still-running source proves nothing yet.
    insertRun('source-running', iso(T0), 'running');
    insertResult('source-running', { latency_ms: 7 }, { model: 'vendor/a' });
    insertRun('current-running', iso(T0 + HOUR));
    claimProfile('current-running', { model: 'vendor/a' });
    insertResult('current-running', { latency_ms: 7 }, { model: 'vendor/a' });
    const running = await settleProfileRunAttempts(db, {
      runId: 'current-running',
      router: 'efficient',
      engineIdentity: ENGINE,
      repetitions: 1,
      nowIso: iso(T0 + HOUR),
      rows: [row({ run_id: 'current-running', model: 'vendor/a', latency_ms: 7 })],
      attempts: [{ entry: { model: 'vendor/a', variant: null }, failure: null }],
    });
    expect(running[0]).toMatchObject({ outcome: 'progress', freshValid: 1, copiedValid: 0 });

    // A source that started after this run cannot be its history.
    insertRun('source-later', iso(T0 + 3 * HOUR), 'completed');
    insertResult('source-later', { latency_ms: 7 }, { model: 'vendor/b' });
    insertRun('current-earlier', iso(T0 + 2 * HOUR));
    claimProfile('current-earlier', { model: 'vendor/b' });
    insertResult('current-earlier', { latency_ms: 7 }, { model: 'vendor/b' });
    const earlier = await settleProfileRunAttempts(db, {
      runId: 'current-earlier',
      router: 'efficient',
      engineIdentity: ENGINE,
      repetitions: 1,
      nowIso: iso(T0 + 2 * HOUR),
      rows: [row({ run_id: 'current-earlier', model: 'vendor/b', latency_ms: 7 })],
      attempts: [{ entry: { model: 'vendor/b', variant: null }, failure: null }],
    });
    expect(earlier[0]).toMatchObject({ outcome: 'progress', freshValid: 1, copiedValid: 0 });

    // The same start instant with a greater run id is not strictly earlier either.
    insertRun('current-tie', iso(T0 + 4 * HOUR));
    claimProfile('current-tie', { model: 'vendor/c' });
    insertResult('current-tie', { latency_ms: 7 }, { model: 'vendor/c' });
    insertRun('source-tie', iso(T0 + 4 * HOUR), 'completed');
    insertResult('source-tie', { latency_ms: 7 }, { model: 'vendor/c' });
    const tie = await settleProfileRunAttempts(db, {
      runId: 'current-tie',
      router: 'efficient',
      engineIdentity: ENGINE,
      repetitions: 1,
      nowIso: iso(T0 + 4 * HOUR),
      rows: [row({ run_id: 'current-tie', model: 'vendor/c', latency_ms: 7 })],
      attempts: [{ entry: { model: 'vendor/c', variant: null }, failure: null }],
    });
    expect(tie[0]).toMatchObject({ outcome: 'progress', freshValid: 1, copiedValid: 0 });
  });

  it('copies only from settled decider runs of the same engine identity', async () => {
    // Matching results in runs of another engine identity, classifier runs, cancelled
    // runs, or still-running decider runs are not copy sources.
    insertRun('prior-other-engine', iso(T0 + 1), 'completed', 'efficient', 'other-engine');
    insertResult('prior-other-engine', { latency_ms: 7 });
    insertRun('prior-classifier', iso(T0 + 2), 'completed', 'efficient', ENGINE, 'classifier');
    insertResult('prior-classifier', { latency_ms: 7 });
    insertRun('prior-cancelled', iso(T0 + 3), 'cancelled');
    insertResult('prior-cancelled', { latency_ms: 7 });
    insertRun('prior-running', iso(T0 + 4), 'running');
    insertResult('prior-running', { latency_ms: 7 });

    insertRun('current-excluded', iso(T0 + HOUR));
    claimProfile('current-excluded');
    insertResult('current-excluded', { latency_ms: 7 });

    const excluded = await settleProfileRunAttempts(db, {
      runId: 'current-excluded',
      router: 'efficient',
      engineIdentity: ENGINE,
      repetitions: 1,
      nowIso: iso(T0 + HOUR),
      rows: [row({ run_id: 'current-excluded', latency_ms: 7 })],
      attempts: [{ entry: { model: MODEL, variant: null }, failure: null }],
    });
    expect(excluded[0]).toMatchObject({ outcome: 'progress', freshValid: 1, copiedValid: 0 });

    // A matching result in a settled decider run of the same engine is copied.
    const positiveModel = 'vendor/positive';
    insertRun('prior-failed', iso(T0 + HOUR + 1), 'failed');
    insertResult('prior-failed', { latency_ms: 7 }, { model: positiveModel });
    insertRun('current-included', iso(T0 + 2 * HOUR));
    claimProfile('current-included', { model: positiveModel });
    insertResult('current-included', { latency_ms: 7 }, { model: positiveModel });

    const included = await settleProfileRunAttempts(db, {
      runId: 'current-included',
      router: 'efficient',
      engineIdentity: ENGINE,
      repetitions: 1,
      nowIso: iso(T0 + 2 * HOUR),
      rows: [row({ run_id: 'current-included', model: positiveModel, latency_ms: 7 })],
      attempts: [{ entry: { model: positiveModel, variant: null }, failure: null }],
    });
    expect(included[0]).toMatchObject({ outcome: 'skip', reason: 'copied_only' });
  });

  it('breaks attempted_at ties between streak attempts and markers by run_id', async () => {
    const insertAttempt = sqlite.prepare(
      `INSERT INTO profile_attempt_history (router, model, variant, engine_identity, run_id,
        repetitions, outcome, failure_class, failure_reason, attempted_at)
       VALUES ('efficient', ?, '', ?, ?, 1, ?, ?, ?, ?)`
    );
    const pairs = [
      ['vendor/before-marker', 'run-a'],
      ['vendor/after-marker', 'run-c'],
    ] as const;
    for (const [model, failedRunId] of pairs) {
      insertAttempt.run(model, ENGINE, 'run-b', 'progress', null, null, iso(T0));
      insertAttempt.run(
        model,
        ENGINE,
        failedRunId,
        'failed',
        'provider_unavailable',
        'down',
        iso(T0)
      );
    }

    await settleFailure(1, { at: T0 + HOUR, model: 'vendor/before-marker' });
    await settleFailure(2, { at: T0 + HOUR, model: 'vendor/after-marker' });

    expect(stored('vendor/before-marker').failure_attempts).toBe(1);
    expect(stored('vendor/after-marker').failure_attempts).toBe(2);
  });

  it('updates only profiles still owned by the run and in running status', async () => {
    claimProfile('owner-run');
    const settled = await settleProfileRunAttempts(db, {
      runId: 'settle-run',
      router: 'efficient',
      engineIdentity: ENGINE,
      repetitions: 1,
      nowIso: iso(T0 + HOUR),
      rows: [],
      attempts: [{ entry: { model: MODEL, variant: null }, failure: providerDown }],
    });
    expect(settled[0]).toMatchObject({ outcome: 'failed', permanent: false });
    expect(stored()).toMatchObject({
      status: 'running',
      failure_class: null,
      failure_attempts: 0,
      model_failure_attempts: 0,
    });
    expect(
      Number(
        sqlite
          .prepare(`SELECT COUNT(*) AS n FROM profile_attempt_history WHERE run_id = 'settle-run'`)
          .get()?.n
      )
    ).toBe(1);

    const readyModel = 'vendor/ready';
    claimProfile('settle-run', { model: readyModel });
    sqlite
      .prepare(`UPDATE benchmark_profiles SET status = 'ready' WHERE model = ?`)
      .run(readyModel);
    await settleProfileRunAttempts(db, {
      runId: 'settle-run',
      router: 'efficient',
      engineIdentity: ENGINE,
      repetitions: 1,
      nowIso: iso(T0 + HOUR),
      rows: [],
      attempts: [{ entry: { model: readyModel, variant: null }, failure: providerDown }],
    });
    expect(stored(readyModel)).toMatchObject({
      status: 'ready',
      failure_class: null,
      failure_attempts: 0,
    });
  });

  it('keeps the first applicable update when duplicate pairs are settled together', async () => {
    claimProfile('duplicates');
    const settled = await settleProfileRunAttempts(db, {
      runId: 'duplicates',
      router: 'efficient',
      engineIdentity: ENGINE,
      repetitions: 1,
      nowIso: iso(T0 + HOUR),
      rows: [],
      attempts: [
        { entry: { model: MODEL, variant: null }, failure: providerDown },
        {
          entry: { model: MODEL, variant: null },
          failure: { failureClass: 'model_not_found', reason: 'Exact model unavailable.' },
        },
      ],
    });
    expect(settled.map(item => item.outcome)).toEqual(['failed', 'failed']);
    expect(stored()).toMatchObject({
      status: 'failed',
      failure_class: 'provider_unavailable',
      failure_attempts: 1,
    });
    expect(attemptCount()).toBe(1);
  });

  it('returns permanent flags on redelivery and for sibling settled entries', async () => {
    const terminal = {
      failureClass: 'model_not_found' as const,
      reason: 'Exact model unavailable.',
    };
    await settleFailure(1, { failure: terminal });
    const redelivered = await settleProfileRunAttempts(db, {
      runId: 'run-1',
      router: 'efficient',
      engineIdentity: ENGINE,
      repetitions: 1,
      nowIso: iso(T0 + 2 * HOUR),
      rows: [],
      attempts: [{ entry: { model: MODEL, variant: null }, failure: terminal }],
    });
    expect(redelivered[0]).toMatchObject({ outcome: 'failed', permanent: true });
    expect(attemptCount()).toBe(1);

    claimProfile('siblings');
    const sibling = await settleProfileRunAttempts(db, {
      runId: 'siblings',
      router: 'efficient',
      engineIdentity: ENGINE,
      repetitions: 1,
      nowIso: iso(T0 + 2 * HOUR),
      rows: [],
      attempts: [
        { entry: { model: MODEL, variant: null }, failure: terminal },
        { entry: { model: MODEL, variant: null }, failure: providerDown, cancelled: true },
      ],
    });
    expect(sibling.map(item => item.permanent)).toEqual([true, true]);
    expect(sibling[1]).toMatchObject({ outcome: 'skip', reason: 'cancelled' });
  });

  it('settles wide runs with one bounded batch and statement count', async () => {
    const observed: { batchSizes: number[]; statementCount: number }[] = [];
    for (const count of [2, 160]) {
      const runId = `wide-${count}`;
      const models = Array.from({ length: count }, (_, index) => `vendor/wide-${count}-${index}`);
      for (const model of models) claimProfile(runId, { model });
      const probe = captureStatements();
      db = probe.db;
      const settled = await settleProfileRunAttempts(db, {
        runId,
        router: 'efficient',
        engineIdentity: ENGINE,
        repetitions: 1,
        nowIso: iso(T0 + HOUR),
        rows: [],
        attempts: models.map(model => ({
          entry: { model, variant: null },
          failure: providerDown,
        })),
      });
      expect(settled).toHaveLength(count);
      expect(settled.every(item => item.outcome === 'failed' && !item.permanent)).toBe(true);
      expect(
        Number(
          sqlite
            .prepare('SELECT COUNT(*) AS n FROM profile_attempt_history WHERE run_id = ?')
            .get(runId)?.n
        )
      ).toBe(count);
      expect(
        Number(
          sqlite
            .prepare(
              `SELECT COUNT(*) AS n FROM benchmark_profiles
               WHERE run_id = ? AND status = 'failed' AND failure_attempts = 1`
            )
            .get(runId)?.n
        )
      ).toBe(count);
      observed.push({
        batchSizes: probe.batchSizes,
        statementCount: probe.statements.length,
      });
    }
    expect(observed).toEqual([
      { batchSizes: [3], statementCount: 3 },
      { batchSizes: [3], statementCount: 3 },
    ]);
  });

  it('serves failure streaks and permanent-unavailable lookups from covering indexes', async () => {
    const plan = (sqlText: string) =>
      (sqlite.prepare(`EXPLAIN QUERY PLAN ${sqlText}`).all() as { detail: string }[])
        .map(row => row.detail)
        .join('\n');

    const probe = captureStatements();
    db = probe.db;
    await settleFailure(1);

    const updateSql = probe.statements.find(
      sql => /update\s+"?benchmark_profiles"?/i.test(sql) && sql.includes('profile_attempt_history')
    );
    expect(updateSql).toBeDefined();
    const updatePlan = plan(updateSql!);
    expect(updatePlan).toContain(
      'SEARCH attempt USING COVERING INDEX IX_profile_attempt_history_pair_outcome_time'
    );
    expect(updatePlan).toMatch(
      /\(router=\? AND model=\? AND variant=\? AND engine_identity=\? AND outcome=\? AND \(attempted_at,run_id\)>\(\?,\?\)\)/
    );
    expect(
      updatePlan.match(
        /SEARCH marker USING COVERING INDEX IX_profile_attempt_history_pair_outcome_time/g
      )?.length
    ).toBeGreaterThanOrEqual(4);
    expect(updatePlan).not.toContain('TEMP B-TREE');
    expect(updatePlan).not.toMatch(/\bSCAN (?:attempt|marker|profile_attempt_history)\b/);
    expect((updateSql!.match(/\?/g) ?? []).length).toBeLessThan(100);

    const unavailableSql = probe.statements.find(
      sql => /^\s*select\b/i.test(sql) && sql.includes('benchmark_profiles')
    );
    expect(unavailableSql).toBeDefined();
    const unavailablePlan = plan(unavailableSql!);
    expect(unavailablePlan).toContain(
      'SEARCH benchmark_profiles USING COVERING INDEX IX_benchmark_profiles_unavailable_run (run_id=?)'
    );
    expect(unavailablePlan).not.toMatch(/\bSCAN benchmark_profiles\b/);
  });
});
