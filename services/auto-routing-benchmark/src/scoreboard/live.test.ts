import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import type { RoutingTable } from '@kilocode/auto-routing-contracts';
import { saveRoutingTable } from '../db';
import { computeEngineIdentity } from '../run';
import { applyBenchmarkMigrations, sqliteD1 } from '../../test/sqlite-d1';
import { loadLiveTable } from './live';

function table(version: string): RoutingTable {
  return {
    version,
    generatedAt: '2026-01-01T00:00:00.000Z',
    minAccuracy: 0.7,
    switchCostFactor: 3,
    bestAccuracySwitchThreshold: 0.05,
    source: 'benchmark',
    routes: {
      'implementation/code_generation': [
        {
          model: `${version}-model`,
          accuracy: 0.9,
          avgCostUsd: 0.001,
          meetsThreshold: true,
          variant: null,
        },
      ],
    },
  };
}

function setup() {
  const sqlite = new DatabaseSync(':memory:');
  applyBenchmarkMigrations(sqlite);
  return { sqlite, db: sqliteD1(sqlite) };
}

function insertClassifierRun(
  sqlite: DatabaseSync,
  input: {
    id: string;
    completedAt: string;
    engineIdentity?: string;
    minAccuracy?: number;
    maxP95LatencyMs?: number | null;
  }
) {
  sqlite
    .prepare(
      `INSERT INTO benchmark_runs (
        id, router, kind, purpose, status, started_at, completed_at,
        min_accuracy, switch_cost_factor, max_concurrency, repetitions,
        engine_identity, classifier_max_p95_latency_ms, measurement_revision
      ) VALUES (?, 'efficient', 'classifier', 'platform', 'completed', ?, ?, ?, 3, 4, 1, ?, ?, 2)`
    )
    .run(
      input.id,
      input.completedAt,
      input.completedAt,
      input.minAccuracy ?? 0.7,
      input.engineIdentity ?? computeEngineIdentity('classifier'),
      input.maxP95LatencyMs ?? null
    );
}

function insertClassifierSummary(
  sqlite: DatabaseSync,
  input: {
    runId: string;
    model: string;
    accuracy: number;
    routeAccuracy: number | null;
    avgCostUsd: number | null;
    p95LatencyMs?: number | null;
    cases?: number;
  }
) {
  sqlite
    .prepare(
      `INSERT INTO model_summaries (
        run_id, model, variant, route_key, accuracy, avg_cost_usd, avg_latency_ms,
        p50_latency_ms, p95_latency_ms, cases, errors, timeouts, route_accuracy
      ) VALUES (?, ?, '', '*', ?, ?, 100, 100, ?, ?, 0, 0, ?)`
    )
    .run(
      input.runId,
      input.model,
      input.accuracy,
      input.avgCostUsd,
      input.p95LatencyMs ?? null,
      input.cases ?? 10,
      input.routeAccuracy
    );
}

describe('loadLiveTable', () => {
  it('selects the latest efficient publication even when frontier is newer', async () => {
    const { sqlite, db } = setup();
    try {
      await saveRoutingTable(db, table('efficient-table'), '2026-01-01T00:00:00.000Z', 'efficient');
      await saveRoutingTable(db, table('frontier-table'), '2026-02-01T00:00:00.000Z', 'frontier');

      const live = await loadLiveTable(db);

      expect(live.table.version).toBe('efficient-table');
      expect(live.table.routes['implementation/code_generation']?.[0]?.model).toBe(
        'efficient-table-model'
      );
    } finally {
      sqlite.close();
    }
  });

  it('derives classifier route accuracy from the canonical classifier winner', async () => {
    const { sqlite, db } = setup();
    try {
      await saveRoutingTable(db, table('efficient-table'), '2026-01-01T00:00:00.000Z');
      insertClassifierRun(sqlite, {
        id: 'classifier-1',
        completedAt: '2026-01-02T00:00:00.000Z',
      });
      insertClassifierSummary(sqlite, {
        runId: 'classifier-1',
        model: 'vendor/expensive',
        accuracy: 0.95,
        routeAccuracy: 0.99,
        avgCostUsd: 0.05,
      });
      insertClassifierSummary(sqlite, {
        runId: 'classifier-1',
        model: 'vendor/cheap',
        accuracy: 0.9,
        routeAccuracy: 0.83,
        avgCostUsd: 0.01,
      });
      // A newer run under a different engine identity must not be selected.
      insertClassifierRun(sqlite, {
        id: 'classifier-old-engine',
        completedAt: '2026-03-01T00:00:00.000Z',
        engineIdentity: 'legacy-engine',
      });
      insertClassifierSummary(sqlite, {
        runId: 'classifier-old-engine',
        model: 'vendor/legacy',
        accuracy: 1,
        routeAccuracy: 1,
        avgCostUsd: 0,
      });

      const live = await loadLiveTable(db);

      expect(live.classifierRouteAccuracy).toBe(0.83);
    } finally {
      sqlite.close();
    }
  });

  it('fails when no published platform routing table exists', async () => {
    const { sqlite, db } = setup();
    try {
      await saveRoutingTable(db, table('frontier-table'), '2026-02-01T00:00:00.000Z', 'frontier');
      await expect(loadLiveTable(db)).rejects.toThrow('No published platform routing table found');
    } finally {
      sqlite.close();
    }
  });

  it('reports null classifier accuracy when no classifier run exists', async () => {
    const { sqlite, db } = setup();
    try {
      await saveRoutingTable(db, table('efficient-table'), '2026-01-01T00:00:00.000Z');
      const live = await loadLiveTable(db);
      expect(live.classifierRouteAccuracy).toBeNull();
    } finally {
      sqlite.close();
    }
  });
});
