import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { BenchmarkPair } from '@kilocode/auto-routing-contracts';
import { applyBenchmarkMigrations, sqliteD1 } from '../test/sqlite-d1';
import { scheduleRunChunks } from './scheduler';
import {
  ADOPT_CASE_RESULT_SQL,
  ADOPT_PENDING_OUTPUT_SQL,
  adoptReusableCaseResult,
  getPendingDeciderOutput,
  markRunCompleted,
  markRunFailed,
  markStaleRunsFailed,
  PRIOR_CASE_RESULTS_REUSE_SQL,
  PRIOR_PENDING_OUTPUTS_REUSE_SQL,
  reuseDeciderCaseResults,
  upsertCaseResult,
} from './db';
import type { CaseResultRow, PendingDeciderOutput } from './db';

const SCHEMA_SQL = `
  CREATE TABLE benchmark_runs (
    id TEXT PRIMARY KEY, router TEXT NOT NULL, kind TEXT NOT NULL,
    status TEXT NOT NULL, started_at TEXT NOT NULL, completed_at TEXT,
    error TEXT, engine_identity TEXT NOT NULL, repetitions INTEGER NOT NULL
  );
  CREATE TABLE scheduler_runs (run_id TEXT PRIMARY KEY);
  CREATE TABLE benchmark_profiles (
    router TEXT NOT NULL, model TEXT NOT NULL, variant TEXT NOT NULL,
    engine_identity TEXT NOT NULL, repetitions INTEGER NOT NULL, invalidated_at TEXT
  );
  CREATE TABLE case_results (
    run_id TEXT NOT NULL, model TEXT NOT NULL, variant TEXT NOT NULL,
    case_id TEXT NOT NULL, route_key TEXT, score REAL NOT NULL,
    latency_ms INTEGER NOT NULL, cost_usd REAL, error TEXT,
    input_tokens INTEGER, cached_input_tokens INTEGER, output_tokens INTEGER, reasoning_tokens INTEGER,
    fallback_reason TEXT, route_hit INTEGER, retried INTEGER, exit_code INTEGER,
    output_prefix TEXT, event_count INTEGER, last_event_types TEXT,
    tool_calls INTEGER, tool_names TEXT, step_count INTEGER, final_finish_reason TEXT,
    rep INTEGER NOT NULL, timed_out INTEGER NOT NULL, prompt_revision INTEGER NOT NULL DEFAULT 1,
    copied_from_prior INTEGER,
    PRIMARY KEY (run_id, model, variant, case_id, rep)
  );
  CREATE TABLE pending_decider_outputs (
    run_id TEXT NOT NULL REFERENCES benchmark_runs(id), model TEXT NOT NULL,
    variant TEXT NOT NULL, case_id TEXT NOT NULL, rep INTEGER NOT NULL,
    payload TEXT NOT NULL, prompt_revision INTEGER NOT NULL DEFAULT 1,
    PRIMARY KEY (run_id, model, variant, case_id, rep)
  );
`;

type SqliteBinding = {
  binding: D1Database;
  batchSizes: number[];
  boundCounts: number[];
};

function sqliteBinding(sqlite: DatabaseSync): SqliteBinding {
  const batchSizes: number[] = [];
  const boundCounts: number[] = [];
  const binding = {
    prepare(sqlText: string) {
      const statement = sqlite.prepare(sqlText);
      return {
        bind(...params: unknown[]) {
          boundCounts.push(params.length);
          return {
            async run() {
              const result = statement.run(...(params as never[]));
              return { success: true, results: [], meta: { changes: Number(result.changes) } };
            },
            async raw() {
              return statement.all(...(params as never[])).map(row => Object.values(row));
            },
          };
        },
      };
    },
    async batch(statements: D1PreparedStatement[]) {
      batchSizes.push(statements.length);
      sqlite.exec('BEGIN');
      try {
        const results = [];
        for (const statement of statements) results.push(await statement.run());
        sqlite.exec('COMMIT');
        return results;
      } catch (error) {
        sqlite.exec('ROLLBACK');
        throw error;
      }
    },
  } as unknown as D1Database;
  return { binding, batchSizes, boundCounts };
}

function insertRow(
  db: DatabaseSync,
  table: 'benchmark_runs' | 'benchmark_profiles' | 'case_results' | 'pending_decider_outputs',
  row: Record<string, unknown>
) {
  const columns = Object.keys(row);
  db.prepare(
    `INSERT INTO ${table} (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`
  ).run(...(Object.values(row) as never[]));
}

function insertRun(db: DatabaseSync, id: string, overrides: Record<string, unknown> = {}) {
  insertRow(db, 'benchmark_runs', {
    id,
    router: 'efficient',
    kind: 'decider',
    status: 'completed',
    started_at: '2026-10-01T00:00:00.000Z',
    engine_identity: 'dataset:engine',
    repetitions: 2,
    ...overrides,
  });
}

function insertCase(
  db: DatabaseSync,
  runId: string,
  caseId: string,
  overrides: Record<string, unknown> = {}
) {
  insertRow(db, 'case_results', {
    run_id: runId,
    model: 'concrete/model',
    variant: 'high',
    case_id: caseId,
    route_key: 'implementation/code_generation',
    score: 0.75,
    latency_ms: 123,
    cost_usd: 0.0123,
    input_tokens: 120,
    cached_input_tokens: 60,
    output_tokens: 30,
    reasoning_tokens: 10,
    error: null,
    fallback_reason: null,
    route_hit: null,
    retried: 1,
    exit_code: 0,
    output_prefix: 'original output',
    event_count: 4,
    last_event_types: '["text","completion"]',
    rep: 0,
    timed_out: 0,
    ...overrides,
  });
}

function pendingPayload(text: string): PendingDeciderOutput {
  return {
    result: {
      text,
      costUsd: 0.0234,
      inputTokens: 240,
      cachedInputTokens: 120,
      outputTokens: 60,
      reasoningTokens: 20,
      latencyMs: 456,
      exitCode: 0,
      stderrTail: 'diagnostic tail',
      eventCount: 3,
      lastEventTypes: ['text', 'completion'],
      tools: null,
      timedOut: false,
    },
    retried: true,
  };
}

function insertPending(
  db: DatabaseSync,
  runId: string,
  caseId: string,
  payload: string = JSON.stringify(pendingPayload(runId)),
  overrides: Record<string, unknown> = {}
) {
  insertRow(db, 'pending_decider_outputs', {
    run_id: runId,
    model: 'concrete/model',
    variant: 'high',
    case_id: caseId,
    rep: 0,
    payload,
    ...overrides,
  });
}

const reuseParams = {
  runId: 'destination',
  router: 'efficient',
  engineIdentity: 'dataset:engine',
  repetitions: 2,
  entries: [{ model: 'concrete/model', variant: 'high' }],
  minimumRevisions: {},
} as const;

const gradedCaseResult: CaseResultRow = {
  run_id: 'destination',
  model: 'concrete/model',
  variant: 'high',
  case_id: 'graded',
  route_key: 'implementation/code_generation',
  score: 0.8,
  latency_ms: 123,
  cost_usd: 0.0123,
  input_tokens: 120,
  cached_input_tokens: 60,
  output_tokens: 30,
  reasoning_tokens: 10,
  error: null,
  fallback_reason: null,
  route_hit: null,
  retried: true,
  exit_code: 0,
  output_prefix: 'graded output',
  event_count: 2,
  last_event_types: '["text","completion"]',
  tool_calls: null,
  tool_names: null,
  step_count: null,
  final_finish_reason: null,
  rep: 0,
  timed_out: 0,
  prompt_revision: 2,
  copied_from_prior: 0,
};

function results(db: DatabaseSync, runId: string) {
  return db
    .prepare('SELECT * FROM case_results WHERE run_id = ? ORDER BY model, variant, case_id, rep')
    .all(runId);
}

function pending(db: DatabaseSync, runId: string) {
  return db
    .prepare(
      'SELECT * FROM pending_decider_outputs WHERE run_id = ? ORDER BY model, variant, case_id, rep'
    )
    .all(runId);
}

describe('reuseDeciderCaseResults (real SQLite)', () => {
  let sqlite: DatabaseSync;
  let adapter: SqliteBinding;

  beforeEach(() => {
    sqlite = new DatabaseSync(':memory:');
    sqlite.exec(SCHEMA_SQL);
    adapter = sqliteBinding(sqlite);
    insertRun(sqlite, 'destination', { status: 'running', started_at: '2026-10-15T00:00:00.000Z' });
  });

  afterEach(() => sqlite.close());

  /** The destination row and the reuse bind always carry the same repetition count. */
  function destinationRepetitions(repetitions: number) {
    sqlite
      .prepare('UPDATE benchmark_runs SET repetitions = ? WHERE id = ?')
      .run(repetitions, 'destination');
    return { ...reuseParams, repetitions };
  }

  it('atomically removes only the exact pending payload after inserts and updates', async () => {
    insertPending(sqlite, 'destination', 'graded');
    insertPending(sqlite, 'destination', 'graded', undefined, { rep: 1 });
    insertPending(sqlite, 'destination', 'graded', undefined, { variant: 'low' });
    insertPending(sqlite, 'destination', 'ungraded');

    await upsertCaseResult(adapter.binding, gradedCaseResult);
    expect(results(sqlite, 'destination').map(row => row.score)).toEqual([0.8]);
    expect(results(sqlite, 'destination')[0]).toMatchObject({
      input_tokens: 120,
      cached_input_tokens: 60,
      output_tokens: 30,
      reasoning_tokens: 10,
    });
    const remaining = pending(sqlite, 'destination');
    expect(remaining).toHaveLength(3);
    expect(remaining.map(row => [row.case_id, row.variant, row.rep])).toEqual(
      expect.arrayContaining([
        ['graded', 'high', 1],
        ['graded', 'low', 0],
        ['ungraded', 'high', 0],
      ])
    );

    insertPending(sqlite, 'destination', 'graded');
    await upsertCaseResult(adapter.binding, {
      ...gradedCaseResult,
      score: 0,
      input_tokens: 0,
      cached_input_tokens: null,
      output_tokens: 50,
      reasoning_tokens: 25,
    });
    expect(results(sqlite, 'destination')[0]).toMatchObject({
      input_tokens: 0,
      cached_input_tokens: null,
      output_tokens: 50,
      reasoning_tokens: 25,
      copied_from_prior: 0,
    });
    expect(results(sqlite, 'destination').map(row => row.score)).toEqual([0]);
    expect(pending(sqlite, 'destination')).toEqual(remaining);
  });

  it('retains pending output and existing grades if persisting the grade fails', async () => {
    insertPending(sqlite, 'destination', 'graded');
    insertCase(sqlite, 'destination', 'graded', { score: 0.3 });
    const originalPending = pending(sqlite, 'destination');
    const originalResults = results(sqlite, 'destination');
    sqlite.exec(`
      CREATE TRIGGER reject_case_write BEFORE INSERT ON case_results
      BEGIN SELECT RAISE(ABORT, 'case write failed'); END;
    `);

    await expect(upsertCaseResult(adapter.binding, gradedCaseResult)).rejects.toThrow();
    expect(pending(sqlite, 'destination')).toEqual(originalPending);
    expect(results(sqlite, 'destination')).toEqual(originalResults);
  });

  it('rolls back the grade if deleting its pending payload fails', async () => {
    insertPending(sqlite, 'destination', 'graded');
    insertCase(sqlite, 'destination', 'graded', { score: 0.3 });
    const originalPending = pending(sqlite, 'destination');
    const originalResults = results(sqlite, 'destination');
    sqlite.exec(`
      CREATE TRIGGER reject_pending_delete BEFORE DELETE ON pending_decider_outputs
      BEGIN SELECT RAISE(ABORT, 'pending delete failed'); END;
    `);

    await expect(upsertCaseResult(adapter.binding, gradedCaseResult)).rejects.toThrow();
    expect(pending(sqlite, 'destination')).toEqual(originalPending);
    expect(results(sqlite, 'destination')).toEqual(originalResults);
  });

  it('combines partial runs, ranks each case/rep, preserves zero scores and all diagnostics', async () => {
    insertRun(sqlite, 'old');
    insertRun(sqlite, 'new-a', { status: 'failed', started_at: '2026-10-02T00:00:00.000Z' });
    insertRun(sqlite, 'new-z', { started_at: '2026-10-02T00:00:00.000Z' });
    insertCase(sqlite, 'old', 'shared', { score: 0.1 });
    insertCase(sqlite, 'old', 'shared', { rep: 1, score: 0.2 });
    insertCase(sqlite, 'old', 'old-only');
    insertCase(sqlite, 'old', 'zero', { score: 1 });
    insertCase(sqlite, 'old', 'owned', { score: 1 });
    insertCase(sqlite, 'old', 'retry');
    insertCase(sqlite, 'new-a', 'shared', { score: 0.8 });
    insertCase(sqlite, 'new-z', 'shared', {
      score: 0.9,
      fallback_reason: 'preserved diagnostic',
      route_hit: 1,
    });
    insertCase(sqlite, 'new-a', 'zero', {
      score: 0,
      cost_usd: null,
      input_tokens: null,
      cached_input_tokens: null,
      output_tokens: null,
      reasoning_tokens: null,
    });
    insertCase(sqlite, 'new-a', 'retry', { error: 'CLI infrastructure failed', score: 0 });
    insertCase(sqlite, 'new-a', 'error', { error: '', score: 0 });
    insertCase(sqlite, 'new-a', 'timeout', { timed_out: 1 });
    insertCase(sqlite, 'new-a', 'exit', { exit_code: 1 });
    insertCase(sqlite, 'new-a', 'unknown-exit', { exit_code: null });
    insertCase(sqlite, 'destination', 'owned', { score: 0.3 });
    const sources = ['old', 'new-a', 'new-z'].map(id => results(sqlite, id));
    const existing = results(sqlite, 'destination')[0];

    expect(await reuseDeciderCaseResults(adapter.binding, reuseParams)).toBe(5);
    const copied = results(sqlite, 'destination');
    expect(copied.map(row => [row.case_id, row.rep, row.score])).toEqual([
      ['old-only', 0, 0.75],
      ['owned', 0, 0.3],
      ['retry', 0, 0.75],
      ['shared', 0, 0.9],
      ['shared', 1, 0.2],
      ['zero', 0, 0],
    ]);
    expect(copied.find(row => row.case_id === 'owned')).toEqual(existing);
    expect(copied.find(row => row.case_id === 'shared' && row.rep === 0)).toEqual({
      ...results(sqlite, 'new-z')[0],
      run_id: 'destination',
      copied_from_prior: 1,
    });
    expect(
      copied.filter(row => row.case_id !== 'owned').every(row => row.copied_from_prior === 1)
    ).toBe(true);
    expect(copied.find(row => row.case_id === 'zero')?.cost_usd).toBeNull();
    expect(copied.find(row => row.case_id === 'zero')).toMatchObject({
      input_tokens: null,
      cached_input_tokens: null,
      output_tokens: null,
      reasoning_tokens: null,
    });
    expect(['old', 'new-a', 'new-z'].map(id => results(sqlite, id))).toEqual(sources);
    expect(await reuseDeciderCaseResults(adapter.binding, reuseParams)).toBe(0);
  });

  it('requires compatible terminal decider identity, router and exact concrete pair', async () => {
    const incompatibleRuns = [
      { id: 'dataset', engine_identity: 'other-dataset:engine' },
      { id: 'engine', engine_identity: 'dataset:other-engine' },
      { id: 'router', router: 'frontier' },
      { id: 'classifier', kind: 'classifier' },
      { id: 'running', status: 'running' },
      { id: 'queued', status: 'pending' },
    ];
    for (const { id, ...overrides } of incompatibleRuns) {
      insertRun(sqlite, id, overrides);
      insertCase(sqlite, id, id);
      insertPending(sqlite, id, `pending-${id}`);
    }
    insertRun(sqlite, 'compatible');
    insertCase(sqlite, 'compatible', 'variant', { variant: 'low' });
    insertCase(sqlite, 'compatible', 'alias', { model: 'historical/alias' });
    insertPending(sqlite, 'compatible', 'pending-variant', undefined, { variant: 'low' });
    insertPending(sqlite, 'compatible', 'pending-alias', undefined, { model: 'historical/alias' });

    expect(await reuseDeciderCaseResults(adapter.binding, reuseParams)).toBe(0);
    expect(results(sqlite, 'destination')).toEqual([]);
    expect(pending(sqlite, 'destination')).toEqual([]);
  });

  it('reuses a shorter prior for the repetitions it measured and leaves the rest unmeasured', async () => {
    insertRun(sqlite, 'short', { repetitions: 1 });
    insertCase(sqlite, 'short', 'a', { score: 0.4 });
    insertCase(sqlite, 'short', 'b', { score: 0.5 });

    expect(await reuseDeciderCaseResults(adapter.binding, destinationRepetitions(3))).toBe(2);
    expect(results(sqlite, 'destination').map(row => [row.case_id, row.rep, row.score])).toEqual([
      ['a', 0, 0.4],
      ['b', 0, 0.5],
    ]);
  });

  it('fills every repetition from a prior run of the same repetition count', async () => {
    insertRun(sqlite, 'long', { repetitions: 3 });
    for (const [rep, score] of [
      [0, 0.4],
      [1, 0.5],
      [2, 0.6],
    ]) {
      insertCase(sqlite, 'long', 'a', { rep, score });
    }

    expect(await reuseDeciderCaseResults(adapter.binding, destinationRepetitions(3))).toBe(3);
    expect(results(sqlite, 'destination').map(row => [row.rep, row.score])).toEqual([
      [0, 0.4],
      [1, 0.5],
      [2, 0.6],
    ]);
  });

  it('reuses only the first repetition of a longer prior run', async () => {
    insertRun(sqlite, 'long', { repetitions: 3 });
    for (const [rep, score] of [
      [0, 0.4],
      [1, 0.5],
      [2, 0.6],
    ]) {
      insertCase(sqlite, 'long', 'a', { rep, score });
      insertPending(sqlite, 'long', 'ungraded', undefined, { rep });
    }

    expect(await reuseDeciderCaseResults(adapter.binding, destinationRepetitions(1))).toBe(1);
    expect(results(sqlite, 'destination').map(row => [row.rep, row.score])).toEqual([[0, 0.4]]);
    expect(pending(sqlite, 'destination').map(row => [row.case_id, row.rep])).toEqual([
      ['ungraded', 0],
    ]);
  });

  it('never copies one stored repetition into another repetition', async () => {
    insertRun(sqlite, 'older', { repetitions: 3, started_at: '2026-10-01T00:00:00.000Z' });
    insertCase(sqlite, 'older', 'a', { score: 0.4 });
    insertRun(sqlite, 'newer', { repetitions: 1, started_at: '2026-10-02T00:00:00.000Z' });
    insertCase(sqlite, 'newer', 'a', { score: 0.9 });
    insertPending(sqlite, 'older', 'ungraded');
    insertPending(sqlite, 'newer', 'ungraded');

    expect(await reuseDeciderCaseResults(adapter.binding, destinationRepetitions(3))).toBe(1);
    expect(results(sqlite, 'destination').map(row => [row.case_id, row.rep, row.score])).toEqual([
      ['a', 0, 0.9],
    ]);
    expect(pending(sqlite, 'destination').map(row => [row.case_id, row.rep])).toEqual([
      ['ungraded', 0],
    ]);
  });

  it('skips invalidated and failed priors while an older clean prior still fills its repetition', async () => {
    insertRun(sqlite, 'invalidated', { repetitions: 1, started_at: '2026-10-01T00:00:00.000Z' });
    insertRun(sqlite, 'failed', { repetitions: 1, started_at: '2026-10-02T00:00:00.000Z' });
    insertRun(sqlite, 'valid', { repetitions: 1, started_at: '2026-10-03T00:00:00.000Z' });
    insertCase(sqlite, 'invalidated', 'i', { score: 0.1 });
    insertCase(sqlite, 'failed', 'f', { score: 0.2, error: 'CLI infrastructure failed' });
    insertCase(sqlite, 'valid', 'v', { score: 0.3 });
    insertPending(sqlite, 'invalidated', 'ungraded');
    const exitFailure = pendingPayload('failed');
    exitFailure.result.exitCode = 1;
    insertPending(sqlite, 'failed', 'ungraded', JSON.stringify(exitFailure));
    insertPending(sqlite, 'valid', 'ungraded');
    insertRow(sqlite, 'benchmark_profiles', {
      router: 'efficient',
      model: 'concrete/model',
      variant: 'high',
      engine_identity: 'dataset:engine',
      repetitions: 1,
      invalidated_at: '2026-10-01T12:00:00.000Z',
    });

    expect(await reuseDeciderCaseResults(adapter.binding, destinationRepetitions(2))).toBe(1);
    expect(results(sqlite, 'destination').map(row => [row.case_id, row.rep, row.score])).toEqual([
      ['v', 0, 0.3],
    ]);
    expect(pending(sqlite, 'destination').map(row => [row.case_id, row.rep])).toEqual([
      ['ungraded', 0],
    ]);
  });

  it('never reuses historical alias-keyed rows even when explicitly requested', async () => {
    insertRun(sqlite, 'old');
    insertCase(sqlite, 'old', 'alias-result', { model: '~retargeted-alias' });
    insertPending(sqlite, 'old', 'alias-pending', undefined, { model: '~retargeted-alias' });
    insertCase(sqlite, 'old', 'concrete-result');
    insertPending(sqlite, 'old', 'concrete-pending');
    const originalResults = results(sqlite, 'old');
    const originalPending = pending(sqlite, 'old');
    const aliasEntry = { model: '~retargeted-alias', variant: 'high' };

    expect(
      await reuseDeciderCaseResults(adapter.binding, { ...reuseParams, entries: [aliasEntry] })
    ).toBe(0);
    expect(adapter.batchSizes).toEqual([]);
    expect(
      await reuseDeciderCaseResults(adapter.binding, {
        ...reuseParams,
        entries: [aliasEntry, ...reuseParams.entries],
      })
    ).toBe(1);
    expect(results(sqlite, 'destination').map(row => row.case_id)).toEqual(['concrete-result']);
    expect(pending(sqlite, 'destination').map(row => row.case_id)).toEqual(['concrete-pending']);
    expect(results(sqlite, 'old')).toEqual(originalResults);
    expect(pending(sqlite, 'old')).toEqual(originalPending);
  });

  it('skips results and payloads measured below their case minimum revision only', async () => {
    insertRun(sqlite, 'old');
    insertCase(sqlite, 'old', 'stale', { prompt_revision: 2 });
    insertCase(sqlite, 'old', 'current', { prompt_revision: 3 });
    insertCase(sqlite, 'old', 'unlisted', { prompt_revision: 1 });
    insertPending(sqlite, 'old', 'stale-pending', undefined, { prompt_revision: 2 });
    insertPending(sqlite, 'old', 'current-pending', undefined, { prompt_revision: 3 });

    await reuseDeciderCaseResults(adapter.binding, {
      ...reuseParams,
      minimumRevisions: { stale: 3, current: 3, 'stale-pending': 3, 'current-pending': 3 },
    });

    expect(results(sqlite, 'destination').map(row => row.case_id)).toEqual(['current', 'unlisted']);
    expect(pending(sqlite, 'destination').map(row => row.case_id)).toEqual(['current-pending']);
  });

  it('copies latest successful ungraded payloads without destination or source graded duplicates', async () => {
    insertRun(sqlite, 'old');
    insertRun(sqlite, 'new-a', { status: 'failed', started_at: '2026-10-02T00:00:00.000Z' });
    insertRun(sqlite, 'new-z', { status: 'failed', started_at: '2026-10-02T00:00:00.000Z' });
    insertPending(sqlite, 'old', 'judge');
    insertPending(sqlite, 'old', 'judge', undefined, { rep: 1 });
    insertPending(sqlite, 'new-a', 'judge');
    const newestPayload = JSON.stringify(pendingPayload('new-z'));
    insertPending(sqlite, 'new-z', 'judge', newestPayload);
    insertPending(sqlite, 'old', 'already-pending');
    insertPending(sqlite, 'destination', 'already-pending');
    insertPending(sqlite, 'old', 'destination-graded');
    insertCase(sqlite, 'destination', 'destination-graded');
    insertPending(sqlite, 'old', 'source-graded');
    insertCase(sqlite, 'old', 'source-graded', { error: 'failed CLI' });
    insertPending(sqlite, 'old', 'newly-graded');
    insertCase(sqlite, 'new-z', 'newly-graded');
    const exitFailure = pendingPayload('failed');
    exitFailure.result.exitCode = 1;
    insertPending(sqlite, 'new-z', 'exit', JSON.stringify(exitFailure));
    insertPending(sqlite, 'old', 'retry');
    insertPending(sqlite, 'new-z', 'retry', JSON.stringify(exitFailure));
    const timedOut = pendingPayload('timed out');
    timedOut.result.timedOut = true;
    insertPending(sqlite, 'new-z', 'timeout', JSON.stringify(timedOut));
    const unavailable = pendingPayload('unavailable');
    unavailable.result.unavailableModelId = 'concrete/model';
    insertPending(sqlite, 'new-z', 'unavailable', JSON.stringify(unavailable));
    insertPending(sqlite, 'new-z', 'invalid-json', '{invalid');
    insertPending(sqlite, 'new-z', 'unrelated-json', '{"other":true}');
    const sourcePending = ['old', 'new-a', 'new-z'].map(id => pending(sqlite, id));

    expect(await reuseDeciderCaseResults(adapter.binding, reuseParams)).toBe(1);
    expect(pending(sqlite, 'destination').map(row => [row.case_id, row.rep, row.payload])).toEqual([
      ['already-pending', 0, JSON.stringify(pendingPayload('destination'))],
      ['judge', 0, newestPayload],
      ['judge', 1, JSON.stringify(pendingPayload('old'))],
      ['retry', 0, JSON.stringify(pendingPayload('old'))],
    ]);
    expect(
      await getPendingDeciderOutput(adapter.binding, {
        run_id: 'destination',
        model: 'concrete/model',
        variant: 'high',
        case_id: 'judge',
        rep: 0,
      })
    ).toEqual({ ...pendingPayload('new-z'), promptRevision: 1 });
    expect(['old', 'new-a', 'new-z'].map(id => pending(sqlite, id))).toEqual(
      sourcePending.map(rows => rows.filter(row => row.case_id !== 'source-graded'))
    );
    expect(await reuseDeciderCaseResults(adapter.binding, reuseParams)).toBe(0);
  });

  it('copies older pending outputs and defaults missing token counts to null when loaded', async () => {
    insertRun(sqlite, 'old', { status: 'failed' });
    const legacyPayload = {
      result: {
        text: 'legacy output',
        costUsd: null,
        latencyMs: 456,
        exitCode: 0,
        stderrTail: '',
        eventCount: 3,
        lastEventTypes: ['text', 'completion'],
        timedOut: false,
      },
      retried: false,
    };
    insertPending(sqlite, 'old', 'legacy', JSON.stringify(legacyPayload));

    await reuseDeciderCaseResults(adapter.binding, reuseParams);

    expect(
      await getPendingDeciderOutput(adapter.binding, {
        run_id: 'destination',
        model: 'concrete/model',
        variant: 'high',
        case_id: 'legacy',
        rep: 0,
      })
    ).toEqual({
      ...legacyPayload,
      result: {
        ...legacyPayload.result,
        inputTokens: null,
        cachedInputTokens: null,
        outputTokens: null,
        reasoningTokens: null,
        tools: null,
      },
      promptRevision: 1,
    });
  });

  it('cleans legacy graded payloads only for the requested exact pair and full case key', async () => {
    insertRun(sqlite, 'old', { status: 'failed' });
    insertRun(sqlite, 'another');
    insertCase(sqlite, 'old', 'graded');
    insertPending(sqlite, 'old', 'graded');
    insertPending(sqlite, 'old', 'graded', undefined, { rep: 1 });
    insertPending(sqlite, 'old', 'graded', undefined, { variant: 'low' });
    insertPending(sqlite, 'old', 'graded', undefined, { model: 'different/model' });
    insertPending(sqlite, 'old', 'ungraded');
    insertCase(sqlite, 'another', 'ungraded');
    insertCase(sqlite, 'old', 'other-variant', { variant: 'low' });
    insertPending(sqlite, 'old', 'other-variant', undefined, { variant: 'low' });
    insertCase(sqlite, 'old', 'other-model', { model: 'different/model' });
    insertPending(sqlite, 'old', 'other-model', undefined, { model: 'different/model' });
    const originalPending = pending(sqlite, 'old');
    const originalResults = results(sqlite, 'old');

    expect(await reuseDeciderCaseResults(adapter.binding, reuseParams)).toBe(2);
    expect(pending(sqlite, 'old')).toEqual(
      originalPending.filter(
        row =>
          row.model !== 'concrete/model' ||
          row.variant !== 'high' ||
          row.case_id !== 'graded' ||
          row.rep !== 0
      )
    );
    expect(results(sqlite, 'old')).toEqual(originalResults);
    expect(pending(sqlite, 'destination').map(row => [row.case_id, row.rep])).toEqual([
      ['graded', 1],
    ]);
  });

  it('leaves persisted payload schema validation to the existing loader', async () => {
    insertRun(sqlite, 'old', { status: 'failed' });
    insertPending(
      sqlite,
      'old',
      'invalid-shape',
      JSON.stringify({ result: { exitCode: 0, timedOut: false } })
    );
    expect(await reuseDeciderCaseResults(adapter.binding, reuseParams)).toBe(0);
    await expect(
      getPendingDeciderOutput(adapter.binding, {
        run_id: 'destination',
        model: 'concrete/model',
        variant: 'high',
        case_id: 'invalid-shape',
        rep: 0,
      })
    ).rejects.toThrow();
  });

  it('bounds statements and bindings across many exact pairs and normalizes null variants', async () => {
    insertRun(sqlite, 'old');
    const entries: BenchmarkPair[] = Array.from({ length: 35 }, (_, index) => ({
      model: `model/${index}`,
      variant: null,
    }));
    for (const entry of entries) {
      insertCase(sqlite, 'old', 'case', { model: entry.model, variant: '' });
      insertPending(sqlite, 'old', 'pending', undefined, { model: entry.model, variant: '' });
    }
    expect(await reuseDeciderCaseResults(adapter.binding, { ...reuseParams, entries })).toBe(35);
    expect(results(sqlite, 'destination')).toHaveLength(35);
    expect(pending(sqlite, 'destination')).toHaveLength(35);
    expect(adapter.batchSizes).toEqual([90, 15]);
    expect(Math.max(...adapter.boundCounts)).toBeLessThanOrEqual(100);
    expect(await reuseDeciderCaseResults(adapter.binding, { ...reuseParams, entries: [] })).toBe(0);
    expect(adapter.batchSizes).toEqual([90, 15]);
  });

  it('retains pending outputs when runs complete, fail or become stale', async () => {
    for (const id of ['complete', 'fail', 'stale']) {
      insertRun(sqlite, id, { status: 'running' });
      insertPending(sqlite, id, 'judge');
    }
    const before = ['complete', 'fail', 'stale'].map(id => pending(sqlite, id));
    await markRunCompleted(adapter.binding, 'complete');
    await markRunFailed(adapter.binding, 'fail', 'judge unavailable');
    await markStaleRunsFailed(adapter.binding, '2026-10-02T00:00:00.000Z');
    expect(['complete', 'fail', 'stale'].map(id => pending(sqlite, id))).toEqual(before);
    expect(
      sqlite
        .prepare("SELECT id, status FROM benchmark_runs WHERE id != 'destination' ORDER BY id")
        .all()
    ).toEqual([
      { id: 'complete', status: 'completed' },
      { id: 'fail', status: 'failed' },
      { id: 'stale', status: 'failed' },
    ]);
  });
});

describe('reuse statements on production migrations', () => {
  let sqlite: DatabaseSync;

  beforeEach(() => {
    sqlite = new DatabaseSync(':memory:');
    applyBenchmarkMigrations(sqlite);
  });

  afterEach(() => sqlite.close());

  function plan(sql: string) {
    return (sqlite.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as { detail: string }[])
      .map(row => row.detail)
      .join('\n');
  }

  function insertProductionRun(
    id: string,
    status: string,
    startedAt: string,
    { router = 'efficient', purpose = 'platform', repetitions = 2 } = {}
  ) {
    sqlite
      .prepare(`
      INSERT INTO benchmark_runs (
        id, router, kind, purpose, status, started_at,
        min_accuracy, switch_cost_factor, max_concurrency, repetitions, engine_identity
      ) VALUES (?, ?, 'decider', ?, ?, ?, 0.7, 3, 0, ?, 'dataset:engine')
    `)
      .run(id, router, purpose, status, startedAt, repetitions);
  }

  function insertProductionCase(
    runId: string,
    model: string,
    caseId: string,
    score: number,
    error: string | null = null
  ) {
    sqlite
      .prepare(`
      INSERT INTO case_results (
        run_id, model, variant, case_id, score, latency_ms, rep, timed_out, exit_code, error,
        prompt_revision
      ) VALUES (?, ?, '', ?, ?, 10, 0, 0, 0, ?, 2)
    `)
      .run(runId, model, caseId, score, error);
  }

  it('materializes the profile invalidation fence once per statement', () => {
    const statements = [
      PRIOR_CASE_RESULTS_REUSE_SQL,
      PRIOR_PENDING_OUTPUTS_REUSE_SQL,
      ADOPT_CASE_RESULT_SQL,
      ADOPT_PENDING_OUTPUT_SQL,
    ];
    for (const statement of statements) {
      expect(statement.match(/invalidated_profiles AS MATERIALIZED/g)).toHaveLength(1);
      expect(statement).toContain('FROM invalidated_profiles AS profile');
      expect(statement).not.toContain('FROM benchmark_profiles AS profile');
      const statementPlan = plan(statement);
      expect(statementPlan).toContain('MATERIALIZE invalidated_profiles');
      expect(
        statementPlan.match(
          /SEARCH benchmark_profiles USING (?:COVERING )?INDEX sqlite_autoindex_benchmark_profiles_1 \(router=\? AND model=\? AND variant=\? AND engine_identity=\?\)/g
        ) ?? []
      ).toHaveLength(1);
      expect(statementPlan).not.toContain('SCAN benchmark_profiles');
      expect(statementPlan).not.toContain(
        'SEARCH profile USING INDEX sqlite_autoindex_benchmark_profiles_1'
      );
    }
    for (const [statement, count] of [
      [PRIOR_CASE_RESULTS_REUSE_SQL, 1],
      [PRIOR_PENDING_OUTPUTS_REUSE_SQL, 1],
      [ADOPT_CASE_RESULT_SQL, 2],
      [ADOPT_PENDING_OUTPUT_SQL, 2],
    ] as const) {
      expect(statement.match(/FROM invalidated_profiles AS profile/g) ?? []).toHaveLength(count);
    }
  });

  it('keeps explicit numbered placeholders in the reuse statements', () => {
    for (const [statement, count] of [
      [PRIOR_CASE_RESULTS_REUSE_SQL, 7],
      [PRIOR_PENDING_OUTPUTS_REUSE_SQL, 8],
    ] as const) {
      const placeholders = statement.match(/\?\d*/g) ?? [];
      expect(placeholders).not.toContain('?');
      expect(new Set(placeholders)).toEqual(
        new Set(Array.from({ length: count }, (_, index) => `?${index + 1}`))
      );
    }
  });

  it('walks settled runs newest-first and seeks each run by its row primary key', () => {
    for (const statement of [PRIOR_CASE_RESULTS_REUSE_SQL, PRIOR_PENDING_OUTPUTS_REUSE_SQL]) {
      expect(statement.match(/minimum_prompt_revisions AS MATERIALIZED/g)).toHaveLength(1);
      expect(statement.match(/\bjson_each\s*\(/g) ?? []).toHaveLength(1);
      expect(statement).not.toContain('json_type');
    }
    const casesPlan = plan(PRIOR_CASE_RESULTS_REUSE_SQL);
    const pendingPlan = plan(PRIOR_PENDING_OUTPUTS_REUSE_SQL);
    for (const statementPlan of [casesPlan, pendingPlan]) {
      expect(statementPlan).toContain(
        'SEARCH run USING INDEX IX_benchmark_runs_decider_settled_engine_started ' +
          '(router=? AND engine_identity=?)'
      );
      expect(statementPlan).not.toMatch(/^SCAN source\b/m);
      expect(statementPlan).not.toContain('IX_case_results_slot');
      expect(statementPlan).not.toContain('IX_pending_decider_outputs_slot');
      expect(statementPlan).not.toContain('USE TEMP B-TREE FOR ORDER BY');
    }
    expect(casesPlan).toContain(
      'SEARCH source USING INDEX sqlite_autoindex_case_results_1 ' +
        '(run_id=? AND model=? AND variant=?)'
    );
    expect(pendingPlan).toContain(
      'SEARCH source USING INDEX sqlite_autoindex_pending_decider_outputs_1 ' +
        '(run_id=? AND model=? AND variant=?)'
    );
  });

  it('seeks settled and running candidates newest-first and guards pending adoption', async () => {
    const gradedPlan = plan(ADOPT_CASE_RESULT_SQL);
    const pendingPlan = plan(ADOPT_PENDING_OUTPUT_SQL);
    for (const statementPlan of [gradedPlan, pendingPlan]) {
      expect(statementPlan).not.toMatch(/^SCAN source\b/m);
      expect(statementPlan).toContain(
        'SEARCH run USING INDEX IX_benchmark_runs_decider_settled_engine_started ' +
          '(router=? AND engine_identity=?)'
      );
      expect(statementPlan).toMatch(/SEARCH destination USING .*sqlite_autoindex_case_results_1/);
      expect(statementPlan).not.toContain('IX_case_results_slot');
      expect(statementPlan).not.toContain('IX_pending_decider_outputs_slot');
      expect(statementPlan).not.toContain('USE TEMP B-TREE FOR ORDER BY');
    }
    expect(gradedPlan).toContain(
      'SEARCH source USING INDEX sqlite_autoindex_case_results_1 ' +
        '(run_id=? AND model=? AND variant=? AND case_id=? AND rep=?)'
    );
    expect(pendingPlan).toContain(
      'SEARCH source USING INDEX sqlite_autoindex_pending_decider_outputs_1 ' +
        '(run_id=? AND model=? AND variant=? AND case_id=? AND rep=?)'
    );

    // Guarded pending adoption: a destination that already holds a graded row does no
    // pending-output work, while a destination with no graded row still adopts the output.
    insertProductionRun('source', 'running', '2026-10-02T00:00:00.000Z');
    insertProductionRun('destination', 'running', '2026-10-05T00:00:00.000Z');
    sqlite
      .prepare(
        `INSERT INTO pending_decider_outputs (run_id, model, variant, case_id, rep, payload,
          prompt_revision) VALUES ('source', 'm', '', 'case-a', 0, ?, 2)`
      )
      .run(JSON.stringify(pendingPayload('source pending')));
    insertProductionCase('destination', 'm', 'case-a', 0.9);
    const params = ['destination', 'efficient', 'dataset:engine', 'm', '', 0, 'case-a', 1] as const;
    const d1 = sqliteD1(sqlite);
    await d1
      .prepare(ADOPT_PENDING_OUTPUT_SQL)
      .bind(...params)
      .run();
    expect(
      sqlite
        .prepare("SELECT COUNT(*) AS n FROM pending_decider_outputs WHERE run_id = 'destination'")
        .get()
    ).toEqual({ n: 0 });

    sqlite.prepare("DELETE FROM case_results WHERE run_id = 'destination' AND model = 'm'").run();
    await d1
      .prepare(ADOPT_PENDING_OUTPUT_SQL)
      .bind(...params)
      .run();
    expect(
      sqlite
        .prepare("SELECT COUNT(*) AS n FROM pending_decider_outputs WHERE run_id = 'destination'")
        .get()
    ).toEqual({ n: 1 });
  });

  it('copies the newest compatible graded case of each case and repetition', async () => {
    insertProductionRun('older', 'completed', '2026-10-01T00:00:00.000Z');
    insertProductionRun('newer', 'failed', '2026-10-02T00:00:00.000Z');
    insertProductionRun('live', 'running', '2026-10-03T00:00:00.000Z', { purpose: 'user' });
    insertProductionRun('frontier', 'completed', '2026-10-04T00:00:00.000Z', {
      router: 'frontier',
    });
    insertProductionRun('destination', 'running', '2026-10-05T00:00:00.000Z');
    insertProductionCase('older', 'm', 'a', 0.1);
    insertProductionCase('older', 'm', 'b', 0.2);
    insertProductionCase('newer', 'm', 'a', 0.9);
    insertProductionCase('newer', 'm', 'b', 0.8, 'provider error');
    insertProductionCase('newer', 'other', 'c', 1);
    insertProductionCase('live', 'm', 'c', 1);
    insertProductionCase('frontier', 'm', 'd', 1);

    const copied = await reuseDeciderCaseResults(sqliteD1(sqlite), {
      ...reuseParams,
      entries: [{ model: 'm', variant: null }],
    });

    expect(copied).toBe(2);
    expect(
      sqlite
        .prepare(
          "SELECT case_id, score FROM case_results WHERE run_id = 'destination' ORDER BY case_id"
        )
        .all()
    ).toEqual([
      { case_id: 'a', score: 0.9 },
      { case_id: 'b', score: 0.2 },
    ]);
  });

  it('leaves the repetitions a shorter prior never measured for the scheduler', async () => {
    insertProductionRun('prior', 'completed', '2026-10-01T00:00:00.000Z', { repetitions: 1 });
    insertProductionRun('destination', 'running', '2026-10-05T00:00:00.000Z', {
      repetitions: 3,
    });
    insertProductionCase('prior', 'm', 'a', 0.4);
    insertProductionCase('prior', 'm', 'b', 0.5);
    const db = sqliteD1(sqlite);

    expect(
      await reuseDeciderCaseResults(db, {
        ...reuseParams,
        repetitions: 3,
        entries: [{ model: 'm', variant: null }],
      })
    ).toBe(2);
    expect(
      sqlite
        .prepare(
          "SELECT case_id, rep FROM case_results WHERE run_id = 'destination' ORDER BY case_id"
        )
        .all()
    ).toEqual([
      { case_id: 'a', rep: 0 },
      { case_id: 'b', rep: 0 },
    ]);

    await scheduleRunChunks(db, {
      runId: 'destination',
      entries: [{ model: 'm', variant: null }],
      repetitions: 3,
      caseIds: ['a', 'b'],
      chunkSize: 2,
    });

    expect(
      sqlite
        .prepare(
          "SELECT rep, status FROM scheduler_chunks WHERE run_id = 'destination' ORDER BY rep"
        )
        .all()
    ).toEqual([
      { rep: 0, status: 'completed' },
      { rep: 1, status: 'pending' },
      { rep: 2, status: 'pending' },
    ]);
  });

  it('adopts the newest eligible result across settled and running runs', async () => {
    const db = sqliteD1(sqlite);

    // A newer running run beats an older settled run.
    insertProductionRun('dest-running-newer', 'running', '2026-10-05T00:00:00.000Z');
    insertProductionRun('settled-old', 'completed', '2026-10-01T00:00:00.000Z');
    insertProductionRun('running-new', 'running', '2026-10-03T00:00:00.000Z');
    insertProductionCase('settled-old', 'm', 'graded', 0.1);
    insertProductionCase('running-new', 'm', 'graded', 0.9);
    insertPending(sqlite, 'settled-old', 'pending', JSON.stringify(pendingPayload('settled-old')), {
      model: 'm',
      variant: '',
    });
    insertPending(sqlite, 'running-new', 'pending', JSON.stringify(pendingPayload('running-new')), {
      model: 'm',
      variant: '',
    });
    await expect(
      adoptReusableCaseResult(db, {
        runId: 'dest-running-newer',
        router: 'efficient',
        engineIdentity: 'dataset:engine',
        model: 'm',
        variant: '',
        rep: 0,
        caseId: 'graded',
        minimumRevision: 1,
      })
    ).resolves.toBe('graded');
    await expect(
      adoptReusableCaseResult(db, {
        runId: 'dest-running-newer',
        router: 'efficient',
        engineIdentity: 'dataset:engine',
        model: 'm',
        variant: '',
        rep: 0,
        caseId: 'pending',
        minimumRevision: 1,
      })
    ).resolves.toBe('pending');
    expect(
      sqlite.prepare("SELECT score FROM case_results WHERE run_id = 'dest-running-newer'").get()
    ).toEqual({ score: 0.9 });
    expect(
      await getPendingDeciderOutput(db, {
        run_id: 'dest-running-newer',
        model: 'm',
        variant: '',
        case_id: 'pending',
        rep: 0,
      })
    ).toEqual({ ...pendingPayload('running-new'), promptRevision: 1 });

    // A newer settled run beats an older running run.
    insertProductionRun('dest-settled-newer', 'running', '2026-10-05T00:00:00.000Z');
    insertProductionRun('running-old', 'running', '2026-10-01T00:00:00.000Z');
    insertProductionRun('settled-new', 'completed', '2026-10-03T00:00:00.000Z');
    insertProductionCase('running-old', 'm', 'graded-newer', 0.2);
    insertProductionCase('settled-new', 'm', 'graded-newer', 0.8);
    insertPending(
      sqlite,
      'running-old',
      'pending-newer',
      JSON.stringify(pendingPayload('running-old')),
      { model: 'm', variant: '' }
    );
    insertPending(
      sqlite,
      'settled-new',
      'pending-newer',
      JSON.stringify(pendingPayload('settled-new')),
      { model: 'm', variant: '' }
    );
    await expect(
      adoptReusableCaseResult(db, {
        runId: 'dest-settled-newer',
        router: 'efficient',
        engineIdentity: 'dataset:engine',
        model: 'm',
        variant: '',
        rep: 0,
        caseId: 'graded-newer',
        minimumRevision: 1,
      })
    ).resolves.toBe('graded');
    await expect(
      adoptReusableCaseResult(db, {
        runId: 'dest-settled-newer',
        router: 'efficient',
        engineIdentity: 'dataset:engine',
        model: 'm',
        variant: '',
        rep: 0,
        caseId: 'pending-newer',
        minimumRevision: 1,
      })
    ).resolves.toBe('pending');
    expect(
      sqlite.prepare("SELECT score FROM case_results WHERE run_id = 'dest-settled-newer'").get()
    ).toEqual({ score: 0.8 });
    expect(
      await getPendingDeciderOutput(db, {
        run_id: 'dest-settled-newer',
        model: 'm',
        variant: '',
        case_id: 'pending-newer',
        rep: 0,
      })
    ).toEqual({ ...pendingPayload('settled-new'), promptRevision: 1 });

    // Ineligible newer rows fall back to the older eligible result.
    insertProductionRun('dest-fallback', 'running', '2026-10-05T00:00:00.000Z');
    insertProductionRun('settled-eligible', 'completed', '2026-10-01T00:00:00.000Z');
    insertProductionRun('running-ineligible', 'running', '2026-10-03T00:00:00.000Z');
    insertProductionCase('settled-eligible', 'm', 'fallback', 0.25);
    insertProductionCase('running-ineligible', 'm', 'fallback', 0.95, 'failed');
    insertPending(
      sqlite,
      'settled-eligible',
      'pending-fallback',
      JSON.stringify(pendingPayload('settled-eligible')),
      { model: 'm', variant: '' }
    );
    const failedPending = pendingPayload('failed-pending');
    failedPending.result.exitCode = 1;
    insertPending(sqlite, 'running-ineligible', 'pending-fallback', JSON.stringify(failedPending), {
      model: 'm',
      variant: '',
    });
    await expect(
      adoptReusableCaseResult(db, {
        runId: 'dest-fallback',
        router: 'efficient',
        engineIdentity: 'dataset:engine',
        model: 'm',
        variant: '',
        rep: 0,
        caseId: 'fallback',
        minimumRevision: 1,
      })
    ).resolves.toBe('graded');
    await expect(
      adoptReusableCaseResult(db, {
        runId: 'dest-fallback',
        router: 'efficient',
        engineIdentity: 'dataset:engine',
        model: 'm',
        variant: '',
        rep: 0,
        caseId: 'pending-fallback',
        minimumRevision: 1,
      })
    ).resolves.toBe('pending');
    expect(
      sqlite.prepare("SELECT score FROM case_results WHERE run_id = 'dest-fallback'").get()
    ).toEqual({ score: 0.25 });
    expect(
      await getPendingDeciderOutput(db, {
        run_id: 'dest-fallback',
        model: 'm',
        variant: '',
        case_id: 'pending-fallback',
        rep: 0,
      })
    ).toEqual({ ...pendingPayload('settled-eligible'), promptRevision: 1 });

    // Same started_at ties break by run id descending.
    insertProductionRun('dest-tie', 'running', '2026-10-05T00:00:00.000Z');
    insertProductionRun('tie-a', 'completed', '2026-10-02T00:00:00.000Z');
    insertProductionRun('tie-z', 'completed', '2026-10-02T00:00:00.000Z');
    insertProductionCase('tie-a', 'm', 'tie', 0.3);
    insertProductionCase('tie-z', 'm', 'tie', 0.7);
    await expect(
      adoptReusableCaseResult(db, {
        runId: 'dest-tie',
        router: 'efficient',
        engineIdentity: 'dataset:engine',
        model: 'm',
        variant: '',
        rep: 0,
        caseId: 'tie',
        minimumRevision: 1,
      })
    ).resolves.toBe('graded');
    expect(
      sqlite.prepare("SELECT score FROM case_results WHERE run_id = 'dest-tie'").get()
    ).toEqual({ score: 0.7 });
  });

  it('breaks settled/running ties by run id and picks the newest running run', async () => {
    const db = sqliteD1(sqlite);
    const adopt = (runId: string, caseId: string) =>
      adoptReusableCaseResult(db, {
        runId,
        router: 'efficient',
        engineIdentity: 'dataset:engine',
        model: 'm',
        variant: '',
        rep: 0,
        caseId,
        minimumRevision: 1,
      });

    // Equal started_at: the larger run id wins regardless of settled/running branch.
    insertProductionRun('dest-tie-running-wins', 'running', '2026-10-05T00:00:00.000Z');
    insertProductionRun('cross-tie-a-settled', 'completed', '2026-10-02T00:00:00.000Z');
    insertProductionRun('cross-tie-z-running', 'running', '2026-10-02T00:00:00.000Z');
    insertProductionCase('cross-tie-a-settled', 'm', 'tie-running-wins', 0.4);
    insertProductionCase('cross-tie-z-running', 'm', 'tie-running-wins', 0.9);
    insertPending(
      sqlite,
      'cross-tie-a-settled',
      'pending-tie-running-wins',
      JSON.stringify(pendingPayload('a')),
      { model: 'm', variant: '' }
    );
    insertPending(
      sqlite,
      'cross-tie-z-running',
      'pending-tie-running-wins',
      JSON.stringify(pendingPayload('z')),
      { model: 'm', variant: '' }
    );
    await expect(adopt('dest-tie-running-wins', 'tie-running-wins')).resolves.toBe('graded');
    await expect(adopt('dest-tie-running-wins', 'pending-tie-running-wins')).resolves.toBe(
      'pending'
    );
    expect(
      sqlite
        .prepare(
          "SELECT score FROM case_results WHERE run_id = 'dest-tie-running-wins' AND case_id = 'tie-running-wins'"
        )
        .get()
    ).toEqual({ score: 0.9 });
    expect(
      await getPendingDeciderOutput(db, {
        run_id: 'dest-tie-running-wins',
        model: 'm',
        variant: '',
        case_id: 'pending-tie-running-wins',
        rep: 0,
      })
    ).toEqual({ ...pendingPayload('z'), promptRevision: 1 });

    insertProductionRun('dest-tie-settled-wins', 'running', '2026-10-05T00:00:00.000Z');
    insertProductionRun('cross-tie-a-running', 'running', '2026-10-02T00:00:00.000Z');
    insertProductionRun('cross-tie-z-settled', 'completed', '2026-10-02T00:00:00.000Z');
    insertProductionCase('cross-tie-a-running', 'm', 'tie-settled-wins', 0.2);
    insertProductionCase('cross-tie-z-settled', 'm', 'tie-settled-wins', 0.8);
    insertPending(
      sqlite,
      'cross-tie-a-running',
      'pending-tie-settled-wins',
      JSON.stringify(pendingPayload('running')),
      { model: 'm', variant: '' }
    );
    insertPending(
      sqlite,
      'cross-tie-z-settled',
      'pending-tie-settled-wins',
      JSON.stringify(pendingPayload('settled')),
      { model: 'm', variant: '' }
    );
    await expect(adopt('dest-tie-settled-wins', 'tie-settled-wins')).resolves.toBe('graded');
    await expect(adopt('dest-tie-settled-wins', 'pending-tie-settled-wins')).resolves.toBe(
      'pending'
    );
    expect(
      sqlite
        .prepare(
          "SELECT score FROM case_results WHERE run_id = 'dest-tie-settled-wins' AND case_id = 'tie-settled-wins'"
        )
        .get()
    ).toEqual({ score: 0.8 });
    expect(
      await getPendingDeciderOutput(db, {
        run_id: 'dest-tie-settled-wins',
        model: 'm',
        variant: '',
        case_id: 'pending-tie-settled-wins',
        rep: 0,
      })
    ).toEqual({ ...pendingPayload('settled'), promptRevision: 1 });

    // Among running runs, newer started_at wins even when its id sorts lower.
    insertProductionRun('dest-running-newer', 'running', '2026-10-05T00:00:00.000Z');
    insertProductionRun('running-a-new', 'running', '2026-10-04T00:00:00.000Z');
    insertProductionRun('running-z-old', 'running', '2026-10-03T00:00:00.000Z');
    insertProductionCase('running-a-new', 'm', 'running-started-at', 0.6);
    insertProductionCase('running-z-old', 'm', 'running-started-at', 0.3);
    await expect(adopt('dest-running-newer', 'running-started-at')).resolves.toBe('graded');
    expect(
      sqlite
        .prepare(
          "SELECT score FROM case_results WHERE run_id = 'dest-running-newer' AND case_id = 'running-started-at'"
        )
        .get()
    ).toEqual({ score: 0.6 });

    // Among running runs with equal started_at, the larger id wins.
    insertProductionRun('dest-running-tie', 'running', '2026-10-05T00:00:00.000Z');
    insertProductionRun('running-tie-a', 'running', '2026-10-02T00:00:00.000Z');
    insertProductionRun('running-tie-z', 'running', '2026-10-02T00:00:00.000Z');
    insertProductionCase('running-tie-a', 'm', 'running-tie', 0.35);
    insertProductionCase('running-tie-z', 'm', 'running-tie', 0.85);
    await expect(adopt('dest-running-tie', 'running-tie')).resolves.toBe('graded');
    expect(
      sqlite
        .prepare(
          "SELECT score FROM case_results WHERE run_id = 'dest-running-tie' AND case_id = 'running-tie'"
        )
        .get()
    ).toEqual({ score: 0.85 });
  });
});
