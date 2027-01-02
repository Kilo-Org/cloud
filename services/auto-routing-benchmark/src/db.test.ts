import { DatabaseSync } from 'node:sqlite';
import { describe, it, expect } from 'vitest';
import { rankCandidates, RoutingTableSchema } from '@kilocode/auto-routing-contracts';
import type { RankedCandidate, RoutingTable } from '@kilocode/auto-routing-contracts';
import {
  adoptReusableCaseResult,
  exactPairKey,
  getClassifierWinner,
  getPendingDeciderOutput,
  getRunWithModels,
  getRoutingCaseResultsForEntries,
  getSummariesForRuns,
  listNeededPendingOutputRecoveryKeys,
  listPendingCurrentProfiles,
  listPendingQueueWork,
  listQueuedRemeasures,
  listReadyCurrentProfilesForEntries,
  mapRunRow,
  mapSummaryRow,
  markProfilesReadyForEntries,
  markProfilesRunningForRun,
  PARKED_REQUESTED_AT,
  readRunLaneAccounting,
  releaseProfileClaimsForEntries,
  routingTableToRows,
  rowsToRoutingTable,
} from './db';
import type { BenchmarkModelSummary } from '@kilocode/auto-routing-contracts';
import { applyBenchmarkMigrations, sqliteD1 } from '../test/sqlite-d1';
import { variantFromStorage, variantToStorage } from './reasoning-effort';

describe('routing case results provenance read', () => {
  it('reads only the ready exact pairs from their own measuring runs', async () => {
    const sqlite = new DatabaseSync(':memory:');
    sqlite.exec(`
      CREATE TABLE case_results (
        run_id TEXT, model TEXT, variant TEXT, case_id TEXT, route_key TEXT,
        rep INTEGER, score REAL, cost_usd REAL, latency_ms INTEGER, error TEXT
      );
      INSERT INTO case_results VALUES
        ('run-a', 'shared/model', 'low', 'correct-low', 'implementation/code_generation', 0, 1, 0.01, 100, NULL),
        ('run-b', 'shared/model', 'high', 'correct-high', 'implementation/code_generation', 0, 1, 0.02, 200, NULL),
        ('run-b', 'shared/model', 'low', 'wrong-run', 'implementation/code_generation', 0, 0, 5, 500, NULL),
        ('run-a', 'shared/model', 'high', 'wrong-pair', 'implementation/code_generation', 0, 0, 5, 500, NULL),
        ('run-a', 'other/model', 'low', 'wrong-model', 'implementation/code_generation', 0, 0, 5, 500, NULL),
        ('run-null', 'null/model', '', 'null-variant', 'debugging/bug_fixing', 0, 1, 0.03, 300, NULL),
        ('run-null', 'null/model', '', 'no-route', NULL, 0, 1, 0.03, 300, NULL);
    `);
    let roundTrips = 0;
    const db = sqliteD1(sqlite, () => {
      roundTrips += 1;
    });
    try {
      const results = await getRoutingCaseResultsForEntries(db, [
        { entry: { model: 'shared/model', variant: 'low' }, runId: 'run-a' },
        { entry: { model: 'shared/model', variant: 'high' }, runId: 'run-b' },
        { entry: { model: 'null/model', variant: null }, runId: 'run-null' },
      ]);
      expect(results.flatMap(pair => pair.results.map(result => result.caseId)).sort()).toEqual([
        'correct-high',
        'correct-low',
        'null-variant',
      ]);
      expect(results.find(pair => pair.model === 'null/model')?.variant).toBeNull();
      expect(results.flatMap(pair => pair.results).every(result => result.split === 'train')).toBe(
        true
      );
      expect(roundTrips).toBe(1);
      roundTrips = 0;
      expect(await getRoutingCaseResultsForEntries(db, [])).toEqual([]);
      expect(roundTrips).toBe(0);
    } finally {
      sqlite.close();
    }
  });

  it('returns each row once when an entry is repeated', async () => {
    const sqlite = new DatabaseSync(':memory:');
    sqlite.exec(`
      CREATE TABLE case_results (
        run_id TEXT, model TEXT, variant TEXT, case_id TEXT, route_key TEXT,
        rep INTEGER, score REAL, cost_usd REAL, latency_ms INTEGER, error TEXT
      );
      INSERT INTO case_results VALUES
        ('run-a', 'shared/model', 'low', 'case-a', 'implementation/code_generation', 0, 1, 0.01, 100, NULL);
    `);
    const db = sqliteD1(sqlite);
    try {
      const repeated = {
        entry: { model: 'shared/model', variant: 'low' as const },
        runId: 'run-a',
      };
      const results = await getRoutingCaseResultsForEntries(db, [repeated, repeated]);
      expect(results).toHaveLength(1);
      expect(results[0]?.results).toHaveLength(1);
      expect(results[0]?.results[0]?.caseId).toBe('case-a');
    } finally {
      sqlite.close();
    }
  });

  it('reads more than 30 entries in one batched round trip', async () => {
    const sqlite = new DatabaseSync(':memory:');
    sqlite.exec(`
      CREATE TABLE case_results (
        run_id TEXT, model TEXT, variant TEXT, case_id TEXT, route_key TEXT,
        rep INTEGER, score REAL, cost_usd REAL, latency_ms INTEGER, error TEXT
      );
    `);
    const entries = Array.from({ length: 35 }, (_, index) => ({
      entry: { model: `model-${index}`, variant: index % 2 === 0 ? ('low' as const) : null },
      runId: `run-${index}`,
    }));
    const insert = sqlite.prepare('INSERT INTO case_results VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
    for (let index = 0; index < entries.length; index++) {
      const { entry, runId } = entries[index]!;
      insert.run(
        runId,
        entry.model,
        variantToStorage(entry.variant),
        `case-${index}`,
        'implementation/code_generation',
        0,
        1,
        0.01,
        100,
        null
      );
    }
    let roundTrips = 0;
    const db = sqliteD1(sqlite, () => {
      roundTrips += 1;
    });
    try {
      const results = await getRoutingCaseResultsForEntries(db, entries);
      expect(results).toHaveLength(35);
      expect(results.flatMap(pair => pair.results.map(result => result.caseId))).toHaveLength(35);
      expect(roundTrips).toBe(1);
    } finally {
      sqlite.close();
    }
  });
});

describe('batched profile claims and routing-table reads', () => {
  it('claims pending profiles and remeasure fallbacks in at most two D1 round trips', async () => {
    const sqlite = new DatabaseSync(':memory:');
    applyBenchmarkMigrations(sqlite);
    let roundTrips = 0;
    const db = sqliteD1(sqlite, () => {
      roundTrips += 1;
    });
    const router = 'efficient';
    const engineIdentity = 'engine-1';
    const repetitions = 1;
    const now = '2026-01-01T00:00:00.000Z';
    const insertProfile = (model: string, status: string, runId: string | null) => {
      sqlite
        .prepare(
          `INSERT INTO benchmark_profiles
            (router, model, variant, engine_identity, repetitions, status, run_id, requested_at, updated_at)
           VALUES (?, ?, '', ?, ?, ?, ?, ?, ?)`
        )
        .run(router, model, engineIdentity, repetitions, status, runId, now, now);
    };
    const insertRemeasure = (model: string) => {
      sqlite
        .prepare(
          `INSERT INTO profile_remeasures
            (router, model, variant, engine_identity, repetitions, run_id, requested_at)
           VALUES (?, ?, '', ?, ?, NULL, ?)`
        )
        .run(router, model, engineIdentity, repetitions, now);
    };
    try {
      const ready = Array.from({ length: 4 }, (_, index) => `ready-${index}`);
      const pending = Array.from({ length: 35 }, (_, index) => `pending-${index}`);
      for (const model of ready) {
        insertProfile(model, 'ready', 'prior-run');
        insertRemeasure(model);
      }
      for (const model of pending) insertProfile(model, 'pending', null);
      insertProfile('other-running', 'running', 'other-run');
      insertRemeasure('other-running');
      const entries = [
        ...ready.map(model => ({ model, variant: null })),
        ...pending.map(model => ({ model, variant: null })),
        { model: 'other-running', variant: null },
        { model: 'absent', variant: null },
      ];
      const claimed = await markProfilesRunningForRun(
        db,
        'run-1',
        entries,
        { engineIdentity, repetitions },
        now
      );
      expect(claimed).toEqual([
        ...ready.map(model => ({ model, variant: null })),
        ...pending.map(model => ({ model, variant: null })),
      ]);
      expect(roundTrips).toBe(2);
      const running = sqlite
        .prepare(
          "SELECT model FROM benchmark_profiles WHERE status = 'running' AND run_id = 'run-1'"
        )
        .all()
        .map(row => row.model);
      expect(running.toSorted()).toEqual([...pending].toSorted());
      const claimedRemeasures = sqlite
        .prepare("SELECT model, claimed_at FROM profile_remeasures WHERE run_id = 'run-1'")
        .all();
      expect(claimedRemeasures).toHaveLength(ready.length);
      expect(claimedRemeasures.every(row => row.claimed_at === now)).toBe(true);
      expect(
        (
          sqlite
            .prepare("SELECT run_id FROM benchmark_profiles WHERE model = 'other-running'")
            .get() as { run_id: string }
        ).run_id
      ).toBe('other-run');
      expect(
        (
          sqlite
            .prepare("SELECT run_id FROM profile_remeasures WHERE model = 'other-running'")
            .get() as { run_id: string | null }
        ).run_id
      ).toBeNull();
    } finally {
      sqlite.close();
    }
  });

  it('claims only fresh profiles in one round trip when remeasures are excluded', async () => {
    const sqlite = new DatabaseSync(':memory:');
    applyBenchmarkMigrations(sqlite);
    let roundTrips = 0;
    const db = sqliteD1(sqlite, () => {
      roundTrips += 1;
    });
    const now = '2026-01-01T00:00:00.000Z';
    try {
      sqlite
        .prepare(
          `INSERT INTO benchmark_profiles
            (router, model, variant, engine_identity, repetitions, status, run_id, requested_at, updated_at)
           VALUES ('efficient', 'fresh', '', 'engine-1', 1, 'pending', NULL, ?, ?),
                  ('efficient', 'ready', '', 'engine-1', 1, 'ready', 'prior-run', ?, ?)`
        )
        .run(now, now, now, now);
      sqlite
        .prepare(
          `INSERT INTO profile_remeasures
            (router, model, variant, engine_identity, repetitions, run_id, requested_at)
           VALUES ('efficient', 'ready', '', 'engine-1', 1, NULL, ?)`
        )
        .run(now);
      const entries = [
        { model: 'ready', variant: null },
        { model: 'fresh', variant: null },
      ];
      const claimed = await markProfilesRunningForRun(
        db,
        'run-1',
        entries,
        { engineIdentity: 'engine-1', repetitions: 1 },
        now,
        { includeRemeasures: false }
      );
      expect(claimed).toEqual([{ model: 'fresh', variant: null }]);
      expect(roundTrips).toBe(1);
      expect(
        (
          sqlite.prepare("SELECT run_id FROM profile_remeasures WHERE model = 'ready'").get() as {
            run_id: string | null;
          }
        ).run_id
      ).toBeNull();
      roundTrips = 0;
      expect(
        await markProfilesRunningForRun(db, 'run-1', [], {
          engineIdentity: 'engine-1',
          repetitions: 1,
        })
      ).toEqual([]);
      expect(roundTrips).toBe(0);
    } finally {
      sqlite.close();
    }
  });

  it('refuses parked and pre-cutover platform claims unless the caller opts in', async () => {
    const sqlite = new DatabaseSync(':memory:');
    applyBenchmarkMigrations(sqlite);
    const db = sqliteD1(sqlite);
    const now = '2026-03-01T00:00:00.000Z';
    const insertProfile = sqlite.prepare(
      `INSERT INTO benchmark_profiles
        (router, model, variant, engine_identity, repetitions, status, run_id, requested_at,
          updated_at, platform_requested, user_requested)
       VALUES ('efficient', ?, '', 'engine-1', 1, 'pending', NULL, ?, ?, ?, 0)`
    );
    insertProfile.run('parked', PARKED_REQUESTED_AT, now, 1);
    insertProfile.run('live', now, now, 1);
    insertProfile.run('user-only', PARKED_REQUESTED_AT, now, 0);
    const entries = ['parked', 'live', 'user-only'].map(model => ({
      model,
      variant: null,
    }));
    try {
      // No cutover row: only the parked-request guard can reject the parked platform row.
      expect(
        await markProfilesRunningForRun(
          db,
          'run-1',
          entries,
          { engineIdentity: 'engine-1', repetitions: 1 },
          now
        )
      ).toEqual([
        { model: 'live', variant: null },
        { model: 'user-only', variant: null },
      ]);
      expect(
        await markProfilesRunningForRun(
          db,
          'run-2',
          entries,
          { engineIdentity: 'engine-1', repetitions: 1 },
          now,
          { includeRemeasures: false, allowParkedPlatform: entry => entry.model === 'parked' }
        )
      ).toEqual([{ model: 'parked', variant: null }]);

      // With a cutover marker, a pre-cutover non-ready platform row is refused too.
      sqlite
        .prepare(
          "INSERT INTO benchmark_cutover (id, cutover_at) VALUES (1, '2026-02-01T00:00:00.000Z')"
        )
        .run();
      insertProfile.run('pre-cutover', '2026-01-15T00:00:00.000Z', now, 1);
      expect(
        await markProfilesRunningForRun(
          db,
          'run-3',
          [{ model: 'pre-cutover', variant: null }],
          { engineIdentity: 'engine-1', repetitions: 1 },
          now
        )
      ).toEqual([]);
    } finally {
      sqlite.close();
    }
  });

  it('treats only live platform rows as pool members and claimable post-cutover', async () => {
    const sqlite = new DatabaseSync(':memory:');
    applyBenchmarkMigrations(sqlite);
    const db = sqliteD1(sqlite);
    const now = '2026-03-01T00:00:00.000Z';
    sqlite.prepare('INSERT INTO benchmark_cutover (id, cutover_at) VALUES (1, ?)').run(now);
    const insertProfile = sqlite.prepare(
      `INSERT INTO benchmark_profiles
        (router, model, variant, engine_identity, repetitions, status, run_id, requested_at,
          updated_at, platform_requested, user_requested)
       VALUES ('efficient', ?, '', 'engine-1', 1, ?, ?, ?, ?, ?, 0)`
    );
    insertProfile.run('parked', 'pending', null, PARKED_REQUESTED_AT, now, 1);
    insertProfile.run('pre-cutover', 'pending', null, '2026-02-01T00:00:00.000Z', now, 1);
    insertProfile.run('live', 'pending', null, now, now, 1);
    const current = { engineIdentity: 'engine-1', repetitions: 1 };
    try {
      expect(
        await markProfilesRunningForRun(
          db,
          'run-live',
          [
            { model: 'parked', variant: null },
            { model: 'pre-cutover', variant: null },
            { model: 'live', variant: null },
          ],
          current,
          now
        )
      ).toEqual([{ model: 'live', variant: null }]);
    } finally {
      sqlite.close();
    }
  });

  it('excludes parked platform remeasures from the platform listing and claim', async () => {
    const sqlite = new DatabaseSync(':memory:');
    applyBenchmarkMigrations(sqlite);
    const db = sqliteD1(sqlite);
    const now = '2026-03-01T00:00:00.000Z';
    sqlite
      .prepare(
        "INSERT INTO benchmark_cutover (id, cutover_at) VALUES (1, '2026-02-01T00:00:00.000Z')"
      )
      .run();
    sqlite
      .prepare(
        `INSERT INTO benchmark_profiles
          (router, model, variant, engine_identity, repetitions, status, run_id, requested_at,
            updated_at, platform_requested, user_requested)
         VALUES ('efficient', 'parked-ready', '', 'engine-1', 1, 'ready', 'prior-run', ?, ?, 1, 0),
                ('efficient', 'live-ready', '', 'engine-1', 1, 'ready', 'prior-run', ?, ?, 1, 0)`
      )
      .run(PARKED_REQUESTED_AT, now, now, now);
    sqlite
      .prepare(
        `INSERT INTO profile_remeasures
          (router, model, variant, engine_identity, repetitions, run_id, requested_at)
         VALUES ('efficient', 'parked-ready', '', 'engine-1', 1, NULL, ?),
                ('efficient', 'live-ready', '', 'engine-1', 1, NULL, ?)`
      )
      .run(now, now);
    const current = { engineIdentity: 'engine-1', repetitions: 1 };
    try {
      expect((await listQueuedRemeasures(db, current, 'platform')).map(row => row.model)).toEqual([
        'live-ready',
      ]);
      expect(
        await markProfilesRunningForRun(
          db,
          'run-1',
          [
            { model: 'parked-ready', variant: null },
            { model: 'live-ready', variant: null },
          ],
          current,
          now
        )
      ).toEqual([{ model: 'live-ready', variant: null }]);
      expect(
        sqlite.prepare('SELECT model, run_id FROM profile_remeasures ORDER BY model').all()
      ).toEqual([
        { model: 'live-ready', run_id: 'run-1' },
        { model: 'parked-ready', run_id: null },
      ]);
    } finally {
      sqlite.close();
    }
  });

  it('refuses a queued remeasure while a permanent sibling exists', async () => {
    const sqlite = new DatabaseSync(':memory:');
    applyBenchmarkMigrations(sqlite);
    const db = sqliteD1(sqlite);
    const now = '2026-03-01T00:00:00.000Z';
    const row = `'efficient', ?, '', 'engine-1', ?, ?, ?, ?, ?, 1, 0`;
    sqlite
      .prepare(
        `INSERT INTO benchmark_profiles
          (router, model, variant, engine_identity, repetitions, status, run_id, requested_at,
            updated_at, platform_requested, user_requested)
         VALUES (${row}),
                (${row}),
                (${row}),
                (${row})`
      )
      .run(
        'permanent-sibling',
        1,
        'ready',
        'prior-run',
        now,
        now,
        'permanent-sibling',
        2,
        'unavailable',
        null,
        now,
        now,
        'live',
        1,
        'ready',
        'prior-run',
        now,
        now,
        'other-engine',
        1,
        'ready',
        'prior-run',
        now,
        now
      );
    sqlite
      .prepare(
        `INSERT INTO benchmark_profiles
          (router, model, variant, engine_identity, repetitions, status, run_id, requested_at,
            updated_at, platform_requested, user_requested)
         VALUES ('efficient', 'other-engine', '', 'engine-2', 2, 'unavailable', NULL, ?, ?, 1, 0)`
      )
      .run(now, now);
    sqlite
      .prepare(
        `INSERT INTO profile_remeasures
          (router, model, variant, engine_identity, repetitions, run_id, requested_at)
         VALUES ('efficient', 'permanent-sibling', '', 'engine-1', 1, NULL, ?),
                ('efficient', 'live', '', 'engine-1', 1, NULL, ?),
                ('efficient', 'other-engine', '', 'engine-1', 1, NULL, ?)`
      )
      .run(now, now, now);
    try {
      const claimed = await markProfilesRunningForRun(
        db,
        'run-1',
        [
          { model: 'permanent-sibling', variant: null },
          { model: 'live', variant: null },
          { model: 'other-engine', variant: null },
        ],
        { engineIdentity: 'engine-1', repetitions: 1 },
        now
      );
      expect(claimed).toEqual([
        { model: 'live', variant: null },
        { model: 'other-engine', variant: null },
      ]);
      expect(
        sqlite.prepare('SELECT model, run_id FROM profile_remeasures ORDER BY model').all()
      ).toEqual([
        { model: 'live', run_id: 'run-1' },
        { model: 'other-engine', run_id: 'run-1' },
        { model: 'permanent-sibling', run_id: null },
      ]);
      expect(
        sqlite
          .prepare(
            `SELECT status, run_id FROM benchmark_profiles
             WHERE model = 'permanent-sibling' AND repetitions = 1`
          )
          .get()
      ).toEqual({ status: 'ready', run_id: 'prior-run' });
    } finally {
      sqlite.close();
    }
  });

  it('reads ready profiles and summaries over 30 entries in one batched round trip', async () => {
    const sqlite = new DatabaseSync(':memory:');
    applyBenchmarkMigrations(sqlite);
    let roundTrips = 0;
    const db = sqliteD1(sqlite, () => {
      roundTrips += 1;
    });
    const now = '2026-01-01T00:00:00.000Z';
    try {
      const insertProfile = sqlite.prepare(
        `INSERT INTO benchmark_profiles
          (router, model, variant, engine_identity, repetitions, status, run_id, requested_at, updated_at)
         VALUES ('efficient', ?, '', 'engine-1', 1, 'ready', ?, ?, ?)`
      );
      const insertSummary = sqlite.prepare(
        `INSERT INTO model_summaries
          (run_id, model, variant, route_key, accuracy, avg_latency_ms, cases, errors)
         VALUES (?, ?, '', 'implementation/code_generation', 1, 100, 1, 0)`
      );
      const entries = Array.from({ length: 35 }, (_, index) => ({
        model: `model-${index}`,
        variant: null,
      }));
      for (let index = 0; index < entries.length; index++) {
        insertProfile.run(entries[index]!.model, `run-${index}`, now, now);
        insertSummary.run(`run-${index}`, entries[index]!.model);
      }
      const current = { engineIdentity: 'engine-1', repetitions: 1 };
      const ready = await listReadyCurrentProfilesForEntries(db, current, entries);
      expect(ready).toHaveLength(35);
      expect(ready.map(row => row.model).toSorted()).toEqual(
        entries.map(entry => entry.model).toSorted()
      );
      expect(roundTrips).toBe(1);

      roundTrips = 0;
      const runIds = entries.map((_, index) => `run-${index}`);
      const summaries = await getSummariesForRuns(db, runIds);
      expect(summaries).toHaveLength(35);
      expect(summaries.map(summary => summary.runId).toSorted()).toEqual(runIds.toSorted());
      expect(roundTrips).toBe(1);

      roundTrips = 0;
      expect(await listReadyCurrentProfilesForEntries(db, current, [])).toEqual([]);
      expect(await getSummariesForRuns(db, [])).toEqual([]);
      expect(roundTrips).toBe(0);
    } finally {
      sqlite.close();
    }
  });
});

describe('complexity mapping persistence', () => {
  it('round-trips learned variants through routing table D1 rows', () => {
    const table: RoutingTable = {
      version: 'fixture-efforts',
      generatedAt: '2026-01-01T00:00:00.000Z',
      minAccuracy: 0.7,
      switchCostFactor: 3,
      bestAccuracySwitchThreshold: 0.05,
      source: 'benchmark',
      routes: {
        'implementation/code_generation': [
          { model: 'm', variant: 'high', accuracy: 1, avgCostUsd: 1, meetsThreshold: true },
        ],
      },
      effortByComplexity: { 'implementation/code_generation': { m: { low: null, high: 'high' } } },
    };
    const rows = routingTableToRows(table, table.generatedAt);
    expect(rows.tableRow.effort_by_complexity).toEqual(table.effortByComplexity);
    expect(rowsToRoutingTable(rows.tableRow, rows.candidateRows).effortByComplexity).toEqual(
      table.effortByComplexity
    );
  });
});
describe('variant storage helpers', () => {
  it('round-trips null and empty as the D1 null/default convention', () => {
    expect(variantToStorage(null)).toBe('');
    expect(variantToStorage(undefined)).toBe('');
    expect(variantToStorage('xhigh')).toBe('xhigh');
    expect(variantFromStorage('')).toBeNull();
    expect(variantFromStorage(null)).toBeNull();
    expect(variantFromStorage('xhigh')).toBe('xhigh');
  });

  it('exactPairKey distinguishes variants of the same model', () => {
    expect(exactPairKey('m', 'a')).not.toBe(exactPairKey('m', 'b'));
    // Application code normalizes '' → null before calling exactPairKey; the
    // helper itself only coalesces nullish (undefined/null), not empty string.
    expect(exactPairKey('m', null)).toBe(exactPairKey('m', undefined));
    expect(exactPairKey('m', variantFromStorage(''))).toBe(exactPairKey('m', null));
  });
});

describe('mapSummaryRow', () => {
  it('maps snake_case columns to camelCase BenchmarkModelSummary', () => {
    const row = {
      run_id: 'run-1',
      model: 'openai/gpt-4o',
      variant: 'high',
      route_key: 'implementation/code_generation',
      accuracy: 0.92,
      avg_cost_usd: 0.0015,
      avg_input_tokens: 100.5,
      avg_cached_input_tokens: 40.25,
      avg_output_tokens: 20.5,
      avg_reasoning_tokens: 10.75,
      avg_latency_ms: 320.5,
      p50_latency_ms: 300.0,
      p95_latency_ms: 300.0,
      cases: 50,
      costed_cases: 50,
      errors: 2,
      timeouts: 0,
      route_accuracy: null,
      carried: false,
    };
    const result = mapSummaryRow(row);
    expect(result).toEqual<BenchmarkModelSummary>({
      model: 'openai/gpt-4o',
      variant: 'high',
      routeKey: 'implementation/code_generation',
      accuracy: 0.92,
      avgCostUsd: 0.0015,
      avgInputTokens: 100.5,
      avgCachedInputTokens: 40.25,
      avgOutputTokens: 20.5,
      avgReasoningTokens: 10.75,
      avgLatencyMs: 320.5,
      p50LatencyMs: 300.0,
      p95LatencyMs: 300.0,
      cases: 50,
      costedCases: 50,
      errors: 2,
      timeouts: 0,
      routeAccuracy: null,
    });
  });

  it('maps stored empty variant to null', () => {
    const row = {
      run_id: 'run-legacy',
      model: 'openai/gpt-4o',
      variant: '',
      route_key: '*',
      accuracy: 0.85,
      avg_cost_usd: null,
      avg_input_tokens: null,
      avg_cached_input_tokens: null,
      avg_output_tokens: null,
      avg_reasoning_tokens: null,
      avg_latency_ms: 150.0,
      p50_latency_ms: null,
      p95_latency_ms: null,
      cases: 30,
      costed_cases: null,
      errors: 0,
      timeouts: 0,
      route_accuracy: null,
      carried: false,
    };
    const result = mapSummaryRow(row);
    expect(result.variant).toBeNull();
    expect(result.avgCostUsd).toBeNull();
    // A row written before the count existed keeps it unknown, not zero.
    expect(result.costedCases).toBeNull();
    expect(result.avgInputTokens).toBeNull();
    expect(result.avgCachedInputTokens).toBeNull();
    expect(result.avgOutputTokens).toBeNull();
    expect(result.avgReasoningTokens).toBeNull();
    expect(result.p50LatencyMs).toBeNull();
    expect(result.p95LatencyMs).toBeNull();
    expect(result.routeKey).toBe('*');
    expect(result.errors).toBe(0);
    expect(result.timeouts).toBe(0);
  });
});

describe('mapRunRow', () => {
  it('maps a RunRow to the admin run shape', () => {
    const runRow = {
      id: 'run-abc',
      router: 'efficient' as const,
      accuracy_noise_band: 0.05,
      frontier_min_accuracy_delta: 0,
      kind: 'classifier' as const,
      status: 'completed' as const,
      started_at: '2026-06-10T04:10:00.000Z',
      completed_at: '2026-06-10T04:25:00.000Z',
      error: null,
      min_accuracy: 0.7,
      switch_cost_factor: 3,
      best_accuracy_switch_threshold: 0.05,
      max_concurrency: 4,
      benchmark_user_id: null,
      benchmark_org_id: null,
      repetitions: 1,
      classifier_max_p95_latency_ms: null,
      engine_identity: 'v1:deadbeef',
      measurement_revision: 2,
      purpose: 'platform' as const,
      // A completed run needs no admission marker: nothing claims it.
      admission_marker: null,
      plan_fingerprint: null,
    };
    const result = mapRunRow(runRow);
    expect(result).toEqual({
      id: 'run-abc',
      router: 'efficient',
      kind: 'classifier',
      purpose: 'platform',
      status: 'completed',
      startedAt: '2026-06-10T04:10:00.000Z',
      completedAt: '2026-06-10T04:25:00.000Z',
      error: null,
    });
  });
});

const candidate = (model: string): RankedCandidate => ({
  model,
  accuracy: 0.9,
  avgCostUsd: 0.001,
  meetsThreshold: true,
  variant: null,
});

const sampleTable: RoutingTable = {
  version: 'run-test-1',
  generatedAt: '2026-06-01T10:00:00.000Z',
  minAccuracy: 0.7,
  switchCostFactor: 3,
  bestAccuracySwitchThreshold: 0.05,
  source: 'benchmark',
  routes: {
    'implementation/code_generation': [candidate('model-a'), candidate('model-b')],
    'debugging/bug_fixing': [candidate('model-c')],
  },
};

describe('routingTableToRows', () => {
  it('stores the selected router without changing artifact reconstruction', () => {
    const efficient = routingTableToRows(sampleTable, 'now');
    const frontier = routingTableToRows(sampleTable, 'now', 'frontier');
    expect(efficient.tableRow.router).toBe('efficient');
    expect(frontier.tableRow.router).toBe('frontier');
    expect(rowsToRoutingTable(frontier.tableRow, frontier.candidateRows)).toEqual(sampleTable);
  });

  it('produces a tableRow with the correct scalar fields', () => {
    const { tableRow } = routingTableToRows(sampleTable, '2026-06-01T11:00:00.000Z');
    expect(tableRow.run_id).toBe('run-test-1');
    expect(tableRow.published_at).toBe('2026-06-01T11:00:00.000Z');
    expect(tableRow.generated_at).toBe('2026-06-01T10:00:00.000Z');
    expect(tableRow.min_accuracy).toBe(0.7);
    expect(tableRow.switch_cost_factor).toBe(3);
    expect(tableRow.best_accuracy_switch_threshold).toBe(0.05);
    expect(tableRow.source).toBe('benchmark');
  });

  it('assigns rank 0,1 for the two implementation/code_generation candidates', () => {
    const { candidateRows } = routingTableToRows(sampleTable, '2026-06-01T11:00:00.000Z');
    const routeRows = candidateRows
      .filter(r => r.route_key === 'implementation/code_generation')
      .sort((a, b) => a.rank - b.rank);
    expect(routeRows).toHaveLength(2);
    expect(routeRows[0].model).toBe('model-a');
    expect(routeRows[0].rank).toBe(0);
    expect(routeRows[1].model).toBe('model-b');
    expect(routeRows[1].rank).toBe(1);
  });
});

describe('rowsToRoutingTable', () => {
  it.each([
    { name: 'the strict quality band', noiseBand: 0, expected: 'measured' },
    { name: 'the latency evidence', noiseBand: 0.05, expected: 'measured' },
  ])('preserves $name when serving a published table', ({ noiseBand, expected }) => {
    const published: RoutingTable = {
      ...sampleTable,
      minAccuracy: 0.95,
      accuracyNoiseBand: noiseBand,
      routes: {
        'implementation/code_generation': [
          {
            ...candidate('measured'),
            accuracy: 1,
            cases: 30,
            p50LatencyMs: noiseBand === 0 ? 1000 : 10_000,
            p50TtftMs: noiseBand === 0 ? 100 : 1,
            avgCostUsd: 0.002,
            pricing: {
              promptUsdPerToken: 0.000001,
              completionUsdPerToken: 0.000001,
              cacheReadUsdPerToken: null,
            },
          },
          {
            ...candidate('economical'),
            accuracy: noiseBand === 0 ? 0.93 : 1,
            cases: 30,
            p50LatencyMs: noiseBand === 0 ? 10_000 : 5000,
            p50TtftMs: noiseBand === 0 ? 1000 : 4500,
            avgCostUsd: noiseBand === 0 ? 0 : 0.001,
            pricing: {
              promptUsdPerToken: noiseBand === 0 ? 0 : 0.0000001,
              completionUsdPerToken: noiseBand === 0 ? 0 : 0.0000001,
              cacheReadUsdPerToken: null,
            },
          },
        ],
      },
    };
    const rows = routingTableToRows(published, '2026-11-06T00:00:00.000Z');
    const restored = rowsToRoutingTable(rows.tableRow, rows.candidateRows);
    const ranked = rankCandidates(
      (restored.routes['implementation/code_generation'] ?? []).map(candidate => ({
        ...candidate,
        p50LatencyMs: candidate.p50LatencyMs ?? null,
      })),
      restored.minAccuracy,
      { requestTokens: 100, accuracyNoiseBand: restored.accuracyNoiseBand }
    );
    expect(ranked[0]?.model).toBe(expected);
  });

  it('preserves production-cost metadata through publication storage', () => {
    const table: RoutingTable = {
      ...sampleTable,
      productionTokenProfile: { uncachedInputTokens: 20, cachedInputTokens: 80 },
      switchHorizonTurns: 4,
      lowConfidenceThreshold: 0.8,
      routes: {
        'implementation/code_generation': [
          {
            ...candidate('synthetic/model'),
            cases: 30,
            pricing: {
              promptUsdPerToken: 0.002,
              completionUsdPerToken: 0.003,
              cacheReadUsdPerToken: 0.0001,
            },
            estimatedRequestCostUsd: 0.049,
          },
        ],
      },
    };
    const rows = routingTableToRows(table, '2026-06-01T11:00:00.000Z');
    expect(rowsToRoutingTable(rows.tableRow, rows.candidateRows)).toEqual(table);
  });

  it('round-trips: rowsToRoutingTable(routingTableToRows(table)) === table', () => {
    const { tableRow, candidateRows } = routingTableToRows(sampleTable, '2026-06-01T11:00:00.000Z');
    const reassembled = rowsToRoutingTable(tableRow, candidateRows);
    expect(reassembled).toEqual(sampleTable);
    // The reassembled table must satisfy the contract schema (getLatestRoutingTable parses it).
    expect(RoutingTableSchema.parse(reassembled)).toEqual(sampleTable);
  });

  it('preserves candidate order within each route', () => {
    const { tableRow, candidateRows } = routingTableToRows(sampleTable, '2026-06-01T11:00:00.000Z');
    // Shuffle candidateRows to verify rank-based sorting.
    const shuffled = [...candidateRows].reverse();
    const reassembled = rowsToRoutingTable(tableRow, shuffled);
    expect(reassembled.routes['implementation/code_generation']?.[0]?.model).toBe('model-a');
    expect(reassembled.routes['implementation/code_generation']?.[1]?.model).toBe('model-b');
  });

  it('normalizes a legacy reasoningEffort candidate into the canonical variant column', () => {
    const withEffort: RoutingTable = {
      ...sampleTable,
      routes: {
        'implementation/code_generation': [
          {
            model: 'model-a',
            accuracy: 0.9,
            avgCostUsd: 0.001,
            meetsThreshold: true,
            reasoningEffort: 'high',
          },
        ],
      },
    };
    const { candidateRows } = routingTableToRows(withEffort, '2026-06-01T11:00:00.000Z');
    expect(candidateRows[0]?.reasoning_effort).toBeNull();
    expect(candidateRows[0]?.variant).toBe('high');
    const reassembled = rowsToRoutingTable(
      routingTableToRows(withEffort, '2026-06-01T11:00:00.000Z').tableRow,
      candidateRows
    );
    const cand = reassembled.routes['implementation/code_generation']?.[0];
    expect(cand?.variant).toBe('high');
    expect(cand).not.toHaveProperty('reasoningEffort');
  });

  it('normalizes an explicit null variant with legacy reasoningEffort to the canonical variant column', () => {
    const withBoth: RoutingTable = {
      ...sampleTable,
      routes: {
        'implementation/code_generation': [
          {
            model: 'model-a',
            accuracy: 0.9,
            avgCostUsd: 0.001,
            meetsThreshold: true,
            variant: null,
            reasoningEffort: 'high',
          },
        ],
      },
    };
    const { candidateRows } = routingTableToRows(withBoth, '2026-06-01T11:00:00.000Z');
    expect(candidateRows[0]?.reasoning_effort).toBeNull();
    expect(candidateRows[0]?.variant).toBe('high');
  });

  it('reads back canonical variant when the legacy reasoning_effort column conflicts', () => {
    const tableRow = {
      run_id: 'run-effort',
      router: 'efficient' as const,
      published_at: '2026-06-01T11:00:00.000Z',
      generated_at: '2026-06-01T10:00:00.000Z',
      min_accuracy: 0.7,
      accuracy_noise_band: null,
      switch_cost_factor: 3,
      best_accuracy_switch_threshold: 0.05,
      production_token_profile: null,
      switch_horizon_turns: null,
      low_confidence_threshold: null,
      desired_pairs: null,
      effort_by_complexity: null,
      source: 'benchmark',
    };
    const candidateRows = [
      {
        run_id: 'run-effort',
        route_key: 'implementation/code_generation',
        rank: 0,
        model: 'model-a',
        accuracy: 0.9,
        cases: null,
        avg_cost_usd: 0.001,
        meets_threshold: true,
        reasoning_effort: 'high',
        variant: 'low',
        pricing: null,
        estimated_request_cost_usd: null,
        p50_latency_ms: null,
        p50_ttft_ms: null,
      },
    ];
    const table = rowsToRoutingTable(tableRow, candidateRows);
    const cand = table.routes['implementation/code_generation']?.[0];
    expect(cand?.variant).toBe('low');
    expect(cand).not.toHaveProperty('reasoningEffort');
  });

  it('reads a backfilled default-variant row as canonical null even with legacy reasoning_effort', () => {
    const tableRow = {
      run_id: 'run-backfilled',
      router: 'efficient' as const,
      published_at: '2026-06-01T11:00:00.000Z',
      generated_at: '2026-06-01T10:00:00.000Z',
      min_accuracy: 0.7,
      accuracy_noise_band: null,
      switch_cost_factor: 3,
      best_accuracy_switch_threshold: 0.05,
      production_token_profile: null,
      switch_horizon_turns: null,
      low_confidence_threshold: null,
      desired_pairs: null,
      effort_by_complexity: null,
      source: 'benchmark',
    };
    const candidateRows = [
      {
        run_id: 'run-backfilled',
        route_key: 'implementation/code_generation',
        rank: 0,
        model: 'model-a',
        accuracy: 0.9,
        cases: null,
        avg_cost_usd: 0.001,
        meets_threshold: true,
        reasoning_effort: 'high',
        variant: '',
        pricing: null,
        estimated_request_cost_usd: null,
        p50_latency_ms: null,
        p50_ttft_ms: null,
      },
    ];
    const table = rowsToRoutingTable(tableRow, candidateRows);
    const cand = table.routes['implementation/code_generation']?.[0];
    expect(cand?.variant).toBeNull();
    expect(cand).not.toHaveProperty('reasoningEffort');
  });

  it('reads back a variant-only candidate row as variant', () => {
    const tableRow = {
      run_id: 'run-variant',
      router: 'efficient' as const,
      published_at: '2026-06-01T11:00:00.000Z',
      generated_at: '2026-06-01T10:00:00.000Z',
      min_accuracy: 0.7,
      accuracy_noise_band: null,
      switch_cost_factor: 3,
      best_accuracy_switch_threshold: 0.05,
      production_token_profile: null,
      switch_horizon_turns: null,
      low_confidence_threshold: null,
      desired_pairs: null,
      effort_by_complexity: null,
      source: 'benchmark',
    };
    const candidateRows = [
      {
        run_id: 'run-variant',
        route_key: 'implementation/code_generation',
        rank: 0,
        model: 'model-a',
        accuracy: 0.9,
        cases: null,
        avg_cost_usd: 0.001,
        meets_threshold: true,
        reasoning_effort: null,
        variant: 'max',
        pricing: null,
        estimated_request_cost_usd: null,
        p50_latency_ms: null,
        p50_ttft_ms: null,
      },
    ];
    const table = rowsToRoutingTable(tableRow, candidateRows);
    const cand = table.routes['implementation/code_generation']?.[0];
    expect(cand?.variant).toBe('max');
    expect(cand).not.toHaveProperty('reasoningEffort');
    expect(RoutingTableSchema.parse(table)).toEqual(table);
  });
});

describe('case adoption SQL prepares (production migrations and real SQLite)', () => {
  it('runs both adoption statements against the real schema and marks adopted rows', async () => {
    const sqlite = new DatabaseSync(':memory:');
    applyBenchmarkMigrations(sqlite);
    const db = sqliteD1(sqlite);
    try {
      // A prepared-statement syntax error (the derived-table/ON CONFLICT trap) rejects here,
      // which is exactly how a broken adoption blocked every paid case before inference.
      await expect(
        adoptReusableCaseResult(db, {
          runId: 'run-adopt-probe',
          router: 'efficient',
          engineIdentity: 'engine-adopt-probe',
          model: 'vendor/model',
          variant: '',
          rep: 0,
          caseId: 'case-a',
          minimumRevision: 1,
        })
      ).resolves.toBe('none');

      sqlite
        .prepare(
          `INSERT INTO benchmark_runs (id, router, kind, status, started_at, min_accuracy,
            switch_cost_factor, max_concurrency, repetitions, engine_identity)
           VALUES ('run-source', 'efficient', 'decider', 'completed', '2026-01-01T00:00:00.000Z',
            0.7, 3, 0, 1, 'engine-adopt-probe')`
        )
        .run();
      sqlite
        .prepare(
          `INSERT INTO case_results (run_id, model, variant, case_id, score, latency_ms,
            cost_usd, rep, timed_out, exit_code, prompt_revision)
           VALUES ('run-source', 'vendor/model', '', 'case-a', 1, 10, 0.01, 0, 0, 0, 1)`
        )
        .run();

      await expect(
        adoptReusableCaseResult(db, {
          runId: 'run-adopt-probe',
          router: 'efficient',
          engineIdentity: 'engine-adopt-probe',
          model: 'vendor/model',
          variant: '',
          rep: 0,
          caseId: 'case-a',
          minimumRevision: 1,
        })
      ).resolves.toBe('graded');
      expect(
        sqlite
          .prepare(
            "SELECT copied_from_prior FROM case_results WHERE run_id = 'run-adopt-probe' AND case_id = 'case-a'"
          )
          .get()
      ).toEqual({ copied_from_prior: 1 });
    } finally {
      sqlite.close();
    }
  });
});

describe('run lane accounting reads', () => {
  it('reads all six lane-accounting queries in one D1 batch round trip', async () => {
    const sqlite = new DatabaseSync(':memory:');
    applyBenchmarkMigrations(sqlite);
    sqlite
      .prepare(
        `INSERT INTO benchmark_runs (
          id, kind, status, started_at, min_accuracy, switch_cost_factor, max_concurrency,
          engine_identity
        ) VALUES ('run-initialized', 'decider', 'running', '2026-01-01T00:00:00.000Z', 0.7, 3, 4,
          'engine-1')`
      )
      .run();
    sqlite.prepare("INSERT INTO scheduler_runs (run_id) VALUES ('run-initialized')").run();
    sqlite
      .prepare(
        `INSERT INTO scheduler_chunks (
          id, run_id, model, variant, providers, rep, chunk, case_ids
        ) VALUES ('chunk-1', 'run-initialized', 'vendor/m', '', '[]', 0, 0,
          '["case-a","case-b"]')`
      )
      .run();
    sqlite
      .prepare(
        `INSERT INTO case_results (
          run_id, model, variant, case_id, route_key, score, latency_ms, cost_usd, rep
        ) VALUES ('run-initialized', 'vendor/m', '', 'case-a', 'route', 1, 10, 0, 0)`
      )
      .run();
    sqlite
      .prepare(
        `INSERT INTO run_lane_failures (
          run_id, model, variant, rep, chunk, shard, failed_at, failure_class
        ) VALUES ('run-initialized', 'vendor/m', '', 0, 0, 0, '2026-01-01T00:00:00.000Z',
          'ambiguous_execution')`
      )
      .run();
    sqlite
      .prepare(
        `INSERT INTO benchmark_runs (
          id, kind, status, started_at, min_accuracy, switch_cost_factor, max_concurrency,
          engine_identity
        ) VALUES ('run-legacy', 'decider', 'running', '2026-01-01T00:00:00.000Z', 0.7, 3, 4,
          'engine-1')`
      )
      .run();
    sqlite
      .prepare(
        `INSERT INTO scheduler_chunks (
          id, run_id, model, variant, providers, rep, chunk, case_ids
        ) VALUES ('chunk-legacy', 'run-legacy', 'vendor/m', '', '[]', 0, 0, '["case-a"]')`
      )
      .run();
    let roundTrips = 0;
    const db = sqliteD1(sqlite, () => {
      roundTrips += 1;
    });
    try {
      const reads = await readRunLaneAccounting(db, 'run-initialized');
      expect(roundTrips).toBe(1);
      expect(reads.initialized).toBe(true);
      expect(reads.laneCounts).toEqual([{ model: 'vendor/m', variant: '', rep: 0, n: 1 }]);
      expect(reads.laneFailures).toEqual([
        expect.objectContaining({
          run_id: 'run-initialized',
          model: 'vendor/m',
          variant: '',
          rep: 0,
          failure_class: 'ambiguous_execution',
        }),
      ]);
      expect(reads.expectations.get(JSON.stringify(['vendor/m', '', 0]))).toBe(2);
      expect(reads.cancelled.size).toBe(0);
      expect(reads.missingScheduled?.get(JSON.stringify(['vendor/m', '', 0]))).toBe(1);

      roundTrips = 0;
      const legacy = await readRunLaneAccounting(db, 'run-legacy');
      expect(roundTrips).toBe(1);
      expect(legacy.initialized).toBe(false);
      expect(legacy.missingScheduled).toBeUndefined();
      expect(legacy.expectations.get(JSON.stringify(['vendor/m', '', 0]))).toBe(1);
    } finally {
      sqlite.close();
    }
  });
});

describe('chunked profile finalization entry filters', () => {
  const entries = Array.from({ length: 60 }, (_, index) => ({
    model: `model-${index}`,
    variant: index % 2 === 0 ? null : 'high',
  }));

  function seedProfiles(sqlite: DatabaseSync, runId: string) {
    const now = '2026-01-01T00:00:00.000Z';
    const insertProfile = sqlite.prepare(
      `INSERT INTO benchmark_profiles
        (router, model, variant, engine_identity, repetitions, status, run_id, requested_at, updated_at)
       VALUES ('efficient', ?, ?, 'engine-1', 1, 'running', ?, ?, ?)`
    );
    const insertRemeasure = sqlite.prepare(
      `INSERT INTO profile_remeasures
        (router, model, variant, engine_identity, repetitions, run_id, requested_at)
       VALUES ('efficient', ?, ?, 'engine-1', 1, ?, ?)`
    );
    for (const entry of entries) {
      const variant = variantToStorage(entry.variant);
      insertProfile.run(entry.model, variant, runId, now, now);
      insertRemeasure.run(entry.model, variant, runId, now);
    }
    for (const [model, variant, profileRunId] of [
      ['unlisted', '', runId],
      ['other-run', '', 'run-other'],
    ] as const) {
      insertProfile.run(model, variant, profileRunId, now, now);
      insertRemeasure.run(model, variant, profileRunId, now);
    }
  }

  it('publishes more than 48 entries across chunks in one atomic round trip', async () => {
    const sqlite = new DatabaseSync(':memory:');
    applyBenchmarkMigrations(sqlite);
    seedProfiles(sqlite, 'run-1');
    let roundTrips = 0;
    const db = sqliteD1(sqlite, () => {
      roundTrips += 1;
    });
    const nowIso = '2026-02-01T00:00:00.000Z';
    try {
      await expect(markProfilesReadyForEntries(db, 'run-1', entries, nowIso)).resolves.toBe(
        'published'
      );
      expect(roundTrips).toBe(2);
      const rows = sqlite
        .prepare(
          `SELECT model, variant, status, run_id, completed_at FROM benchmark_profiles ORDER BY model`
        )
        .all() as {
        model: string;
        variant: string;
        status: string;
        run_id: string;
        completed_at: string | null;
      }[];
      const byModel = new Map(rows.map(row => [row.model, row]));
      for (const entry of entries) {
        const row = byModel.get(entry.model);
        expect(row).toMatchObject({
          variant: variantToStorage(entry.variant),
          status: 'ready',
          run_id: 'run-1',
          completed_at: nowIso,
        });
      }
      expect(byModel.get('unlisted')).toMatchObject({ status: 'running', completed_at: null });
      expect(byModel.get('other-run')).toMatchObject({ status: 'running', completed_at: null });
      const remeasureModels = (
        sqlite.prepare('SELECT model FROM profile_remeasures ORDER BY model').all() as {
          model: string;
        }[]
      ).map(row => row.model);
      expect(remeasureModels).toEqual(['other-run', 'unlisted']);
    } finally {
      sqlite.close();
    }
  });

  it('defers every chunk when an alias readiness lease is held', async () => {
    const sqlite = new DatabaseSync(':memory:');
    applyBenchmarkMigrations(sqlite);
    seedProfiles(sqlite, 'run-1');
    sqlite
      .prepare(
        'INSERT OR REPLACE INTO scheduler_dispatch_lock (id, token, lease_until) VALUES (4, ?, ?)'
      )
      .run('held', 9_999_999_999_999);
    let roundTrips = 0;
    const db = sqliteD1(sqlite, () => {
      roundTrips += 1;
    });
    try {
      await expect(markProfilesReadyForEntries(db, 'run-1', entries)).resolves.toBe('deferred');
      expect(roundTrips).toBe(2);
      expect(
        (
          sqlite
            .prepare("SELECT COUNT(*) AS count FROM benchmark_profiles WHERE status = 'running'")
            .get() as { count: number }
        ).count
      ).toBe(entries.length + 2);
      expect(
        (
          sqlite.prepare('SELECT COUNT(*) AS count FROM profile_remeasures').get() as {
            count: number;
          }
        ).count
      ).toBe(entries.length + 2);
    } finally {
      sqlite.close();
    }
  });

  it('releases more than 48 entries across chunks in one atomic round trip', async () => {
    const sqlite = new DatabaseSync(':memory:');
    applyBenchmarkMigrations(sqlite);
    seedProfiles(sqlite, 'run-1');
    let roundTrips = 0;
    const db = sqliteD1(sqlite, () => {
      roundTrips += 1;
    });
    try {
      await releaseProfileClaimsForEntries(db, 'run-1', entries);
      expect(roundTrips).toBe(1);
      const rows = sqlite
        .prepare(
          'SELECT model, variant, status, run_id, updated_at FROM benchmark_profiles ORDER BY model'
        )
        .all() as {
        model: string;
        variant: string;
        status: string;
        run_id: string | null;
        updated_at: string;
      }[];
      const byModel = new Map(rows.map(row => [row.model, row]));
      const updatedAt = byModel.get(entries[0]!.model)!.updated_at;
      for (const entry of entries) {
        expect(byModel.get(entry.model)).toMatchObject({
          variant: variantToStorage(entry.variant),
          status: 'pending',
          run_id: null,
          updated_at: updatedAt,
        });
      }
      expect(byModel.get('unlisted')).toMatchObject({ status: 'running', run_id: 'run-1' });
      expect(byModel.get('other-run')).toMatchObject({ status: 'running', run_id: 'run-other' });
      const remeasureModels = (
        sqlite.prepare('SELECT model FROM profile_remeasures ORDER BY model').all() as {
          model: string;
        }[]
      ).map(row => row.model);
      expect(remeasureModels).toEqual(['other-run', 'unlisted']);

      roundTrips = 0;
      await releaseProfileClaimsForEntries(db, 'run-1', []);
      expect(roundTrips).toBe(0);
    } finally {
      sqlite.close();
    }
  });
});

describe('pending decider output loading', () => {
  const key = {
    run_id: 'run-1',
    model: 'concrete/model',
    variant: '',
    case_id: 'case-1',
    rep: 0,
  };

  function storePendingPayload(sqlite: DatabaseSync, payload: unknown) {
    sqlite
      .prepare(
        `INSERT INTO benchmark_runs
          (id, router, kind, status, started_at, min_accuracy, switch_cost_factor,
           max_concurrency, engine_identity, repetitions)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        key.run_id,
        'efficient',
        'decider',
        'running',
        '2026-01-01T00:00:00.000Z',
        0.7,
        3,
        4,
        'engine-1',
        1
      );
    sqlite
      .prepare(
        `INSERT INTO pending_decider_outputs
          (run_id, model, variant, case_id, rep, payload, prompt_revision)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .run(key.run_id, key.model, key.variant, key.case_id, key.rep, JSON.stringify(payload), 1);
  }

  it('defaults legacy rows without token counts or tools to null', async () => {
    const sqlite = new DatabaseSync(':memory:');
    applyBenchmarkMigrations(sqlite);
    try {
      storePendingPayload(sqlite, {
        result: {
          text: 'legacy output',
          costUsd: null,
          latencyMs: 10,
          exitCode: 0,
          stderrTail: '',
          eventCount: 0,
          lastEventTypes: [],
          timedOut: false,
        },
        retried: false,
      });
      const loaded = await getPendingDeciderOutput(sqliteD1(sqlite), key);
      expect(loaded).toMatchObject({
        result: {
          text: 'legacy output',
          inputTokens: null,
          cachedInputTokens: null,
          outputTokens: null,
          reasoningTokens: null,
          tools: null,
        },
        retried: false,
        promptRevision: 1,
      });
    } finally {
      sqlite.close();
    }
  });

  it('preserves unknown stored fields while validating shared result contracts', async () => {
    const sqlite = new DatabaseSync(':memory:');
    applyBenchmarkMigrations(sqlite);
    try {
      storePendingPayload(sqlite, {
        result: {
          text: 'newer output',
          costUsd: 0.1,
          inputTokens: 10,
          cachedInputTokens: 2,
          outputTokens: 3,
          reasoningTokens: 1,
          latencyMs: 10,
          exitCode: 0,
          stderrTail: '',
          eventCount: 1,
          lastEventTypes: ['text'],
          tools: {
            calls: 1,
            names: ['read'],
            steps: 1,
            finalFinishReason: 'stop',
            futureToolField: 'kept',
          },
          timedOut: false,
          stop: { reason: 'paused', status: 200, futureStopField: 'kept' },
          futureResultField: 'kept',
        },
        retried: true,
        futurePendingField: 'kept',
      });
      const loaded = await getPendingDeciderOutput(sqliteD1(sqlite), key);
      expect(loaded).toMatchObject({
        result: {
          futureResultField: 'kept',
          tools: { futureToolField: 'kept' },
          stop: { reason: 'paused', status: 200, futureStopField: 'kept' },
        },
        futurePendingField: 'kept',
      });
    } finally {
      sqlite.close();
    }
  });

  it('rejects a stop reason outside the shared benchmark stop contract', async () => {
    const sqlite = new DatabaseSync(':memory:');
    applyBenchmarkMigrations(sqlite);
    try {
      storePendingPayload(sqlite, {
        result: {
          text: '',
          costUsd: null,
          inputTokens: null,
          cachedInputTokens: null,
          outputTokens: null,
          reasoningTokens: null,
          latencyMs: 10,
          exitCode: 0,
          stderrTail: '',
          eventCount: 0,
          lastEventTypes: [],
          tools: { calls: 0, names: [], steps: 0, finalFinishReason: null },
          timedOut: false,
          stop: { reason: 'unknown_stop', status: 200 },
        },
        retried: false,
      });
      await expect(getPendingDeciderOutput(sqliteD1(sqlite), key)).rejects.toThrow();
    } finally {
      sqlite.close();
    }
  });
});

describe('batched read paths', () => {
  it('loads a run and its models in one batch round trip', async () => {
    const sqlite = new DatabaseSync(':memory:');
    applyBenchmarkMigrations(sqlite);
    let roundTrips = 0;
    const db = sqliteD1(sqlite, () => {
      roundTrips += 1;
    });
    try {
      sqlite
        .prepare(
          `INSERT INTO benchmark_runs (
            id, kind, status, started_at, min_accuracy, switch_cost_factor, max_concurrency,
            engine_identity
          ) VALUES ('run-1', 'decider', 'running', '2026-01-01T00:00:00.000Z', 0.7, 3, 4,
            'engine-1')`
        )
        .run();
      sqlite
        .prepare(
          `INSERT INTO run_models (run_id, model, variant, enqueued)
           VALUES ('run-1', 'vendor/a', '', 1), ('run-1', 'vendor/b', '', 0)`
        )
        .run();

      const loaded = await getRunWithModels(db, 'run-1');
      expect(roundTrips).toBe(1);
      expect(loaded?.run.id).toBe('run-1');
      expect(loaded?.models.map(model => model.model).toSorted()).toEqual(['vendor/a', 'vendor/b']);

      roundTrips = 0;
      await expect(getRunWithModels(db, 'missing')).resolves.toBeNull();
      expect(roundTrips).toBe(1);
    } finally {
      sqlite.close();
    }
  });

  it('batches chunked recovery eligibility lookups into one round trip', async () => {
    const sqlite = new DatabaseSync(':memory:');
    applyBenchmarkMigrations(sqlite);
    sqlite
      .prepare(
        `INSERT INTO benchmark_runs (
          id, kind, status, started_at, min_accuracy, switch_cost_factor, max_concurrency,
          engine_identity
        ) VALUES ('run-1', 'decider', 'completed', '2026-01-01T00:00:00.000Z', 0.7, 3, 4,
          'engine-1')`
      )
      .run();
    const keys = Array.from({ length: 130 }, (_, index) => ({
      run_id: 'run-1',
      model: `vendor/m-${index}`,
      variant: '',
      case_id: `case-${index}`,
      rep: 0,
    }));
    const insertPending = sqlite.prepare(
      `INSERT INTO pending_decider_outputs (run_id, model, variant, case_id, rep, payload)
       VALUES (?, ?, ?, ?, ?, '{}')`
    );
    for (const key of keys) {
      insertPending.run(key.run_id, key.model, key.variant, key.case_id, key.rep);
    }
    sqlite
      .prepare(
        `INSERT INTO case_results (run_id, model, variant, case_id, route_key, score, latency_ms, rep)
         VALUES ('run-1', 'vendor/m-5', '', 'case-5', 'route', 1, 10, 0)`
      )
      .run();
    const absent = { ...keys[0]!, model: 'vendor/absent', case_id: 'case-absent' };
    const input = [...keys, keys[7]!, absent];
    let roundTrips = 0;
    const db = sqliteD1(sqlite, () => {
      roundTrips += 1;
    });
    try {
      const eligible = await listNeededPendingOutputRecoveryKeys(db, input);
      expect(roundTrips).toBe(1);
      expect(eligible).toEqual(keys.filter(key => key.model !== 'vendor/m-5'));
    } finally {
      sqlite.close();
    }
  });

  it('reads pending profiles and queued remeasures in one batch round trip', async () => {
    const sqlite = new DatabaseSync(':memory:');
    applyBenchmarkMigrations(sqlite);
    const now = '2026-01-01T00:00:00.000Z';
    sqlite
      .prepare(
        `INSERT INTO benchmark_profiles (
          router, model, variant, engine_identity, repetitions, status, run_id, requested_at,
          updated_at, platform_requested, user_requested
        ) VALUES
          ('efficient', 'pending-a', '', 'engine-1', 1, 'pending', NULL, ?, ?, 1, 0),
          ('efficient', 'pending-user', '', 'engine-1', 1, 'pending', NULL, ?, ?, 0, 1),
          ('efficient', 'ready-a', '', 'engine-1', 1, 'ready', 'prior-run', ?, ?, 1, 0)`
      )
      .run(now, now, now, now, now, now);
    sqlite
      .prepare(
        `INSERT INTO profile_remeasures (
          router, model, variant, engine_identity, repetitions, run_id, requested_at
        ) VALUES ('efficient', 'ready-a', '', 'engine-1', 1, NULL, ?)`
      )
      .run(now);
    let roundTrips = 0;
    const db = sqliteD1(sqlite, () => {
      roundTrips += 1;
    });
    const current = { engineIdentity: 'engine-1', repetitions: 1 };
    try {
      const [pending, remeasures] = await listPendingQueueWork(db, current, 'platform');
      expect(roundTrips).toBe(1);
      expect(pending.map(row => row.model)).toEqual(['pending-a']);
      expect(remeasures.map(row => row.model)).toEqual(['ready-a']);

      roundTrips = 0;
      expect(await listPendingCurrentProfiles(db, current, 'platform')).toEqual(pending);
      expect(await listQueuedRemeasures(db, current, 'platform')).toEqual(remeasures);
      expect(roundTrips).toBe(2);
    } finally {
      sqlite.close();
    }
  });

  it('loads the latest classifier winner in one joined query', async () => {
    const sqlite = new DatabaseSync(':memory:');
    applyBenchmarkMigrations(sqlite);
    sqlite
      .prepare(
        `INSERT INTO benchmark_runs (
          id, kind, status, started_at, completed_at, min_accuracy, switch_cost_factor,
          max_concurrency, engine_identity
        ) VALUES ('classifier-1', 'classifier', 'completed', '2026-01-01T00:00:00.000Z',
          '2026-01-01T02:00:00.000Z', 0.7, 3, 4, 'engine-1')`
      )
      .run();
    sqlite
      .prepare(
        `INSERT INTO model_summaries (
          run_id, model, variant, route_key, accuracy, avg_cost_usd, avg_latency_ms, cases, errors,
          p95_latency_ms, route_accuracy
        ) VALUES ('classifier-1', 'vendor/classifier', '', '*', 0.9, 0.01, 100, 2, 0, 120, 0.95)`
      )
      .run();
    let roundTrips = 0;
    const db = sqliteD1(sqlite, () => {
      roundTrips += 1;
    });
    try {
      const winner = await getClassifierWinner(db, 'engine-1');
      expect(roundTrips).toBe(1);
      expect(winner).toMatchObject({
        engine: 'system-one',
        model: 'vendor/classifier',
        runId: 'classifier-1',
        accuracy: 0.9,
        p95LatencyMs: 120,
      });
    } finally {
      sqlite.close();
    }
  });

  it('does not fall back to an older classifier run when the latest has no star summaries', async () => {
    const sqlite = new DatabaseSync(':memory:');
    applyBenchmarkMigrations(sqlite);
    const insertRun = sqlite.prepare(
      `INSERT INTO benchmark_runs (
        id, kind, status, started_at, completed_at, min_accuracy, switch_cost_factor,
        max_concurrency, engine_identity
      ) VALUES (?, 'classifier', 'completed', '2026-01-01T00:00:00.000Z', ?, 0.7, 3, 4,
        'engine-1')`
    );
    insertRun.run('classifier-old', '2026-01-01T01:00:00.000Z');
    insertRun.run('classifier-new', '2026-01-01T02:00:00.000Z');
    const insertSummary = sqlite.prepare(
      `INSERT INTO model_summaries (
        run_id, model, variant, route_key, accuracy, avg_latency_ms, cases, errors
      ) VALUES (?, ?, '', ?, 0.9, 100, 2, 0)`
    );
    insertSummary.run('classifier-old', 'vendor/old-winner', '*');
    insertSummary.run('classifier-new', 'vendor/new-candidate', 'some-route');
    let roundTrips = 0;
    const db = sqliteD1(sqlite, () => {
      roundTrips += 1;
    });
    try {
      await expect(getClassifierWinner(db, 'engine-1')).resolves.toBeNull();
      expect(roundTrips).toBe(1);
    } finally {
      sqlite.close();
    }
  });
});
