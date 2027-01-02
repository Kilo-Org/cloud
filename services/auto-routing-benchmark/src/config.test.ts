import { DatabaseSync } from 'node:sqlite';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { resolveEffectivePolicy } from '@kilocode/auto-routing-contracts';
import { applyBenchmarkMigrations, sqliteD1 } from '../test/sqlite-d1';
import {
  getBenchmarkConfig,
  getBenchmarkConfigPolicy,
  invalidateBenchmarkConfigPolicyCache,
  mapConfigRows,
  saveBenchmarkConfig,
  toDeciderModelRows,
} from './config';

beforeEach(() => {
  invalidateBenchmarkConfigPolicyCache();
});

function countedD1(db: D1Database, onRoundTrip: () => void): D1Database {
  return new Proxy(db, {
    get(target, property) {
      if (property === 'prepare') {
        return (query: string) => {
          onRoundTrip();
          return target.prepare(query);
        };
      }
      const value = Reflect.get(target, property);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  }) as D1Database;
}

function gatedD1(db: D1Database, gate: Promise<void>, entered: () => void): D1Database {
  let delayed = true;
  function wrapStatement(statement: D1PreparedStatement): D1PreparedStatement {
    return new Proxy(statement, {
      get(target, property) {
        const value = Reflect.get(target, property);
        if (property === 'bind') {
          return (...args: unknown[]) =>
            wrapStatement(
              (value as (...values: unknown[]) => D1PreparedStatement).apply(target, args)
            );
        }
        if (
          property === 'first' ||
          property === 'all' ||
          property === 'raw' ||
          property === 'run'
        ) {
          return async (...args: unknown[]) => {
            if (delayed) {
              delayed = false;
              entered();
              await gate;
            }
            return (value as (...values: unknown[]) => unknown).apply(target, args);
          };
        }
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }) as D1PreparedStatement;
  }
  return new Proxy(db, {
    get(target, property) {
      if (property === 'prepare') {
        return (query: string) => wrapStatement(target.prepare(query));
      }
      const value = Reflect.get(target, property);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  }) as D1Database;
}

const configRow = {
  min_accuracy: 0.85,
  switch_cost_factor: 3,
  best_accuracy_switch_threshold: 0.05,
  benchmark_user_id: 'user-123',
  benchmark_org_id: 'org-123',
  classifier_repetitions: 1,
  decider_repetitions: 1,
  classifier_max_p95_latency_ms: null,
  updated_at: '2026-06-01T00:00:00.000Z',
  updated_by: 'admin@example.com',
};

const models = [{ model: 'manual/model', variant: null, reasoning_effort: null }];

describe('platform model configuration', () => {
  it('defaults legacy rows to efficient with the configured ranking defaults', () => {
    const config = mapConfigRows(configRow, ['classifier'], models);
    expect(config).toMatchObject({
      router: 'efficient',
      accuracyNoiseBand: 0.05,
    });
  });

  it('preserves the stored accuracy noise band and candidate selection for frontier', () => {
    const frontierRow = {
      ...configRow,
      router: 'frontier' as const,
      accuracy_noise_band: 0.02,
      frontier_min_accuracy_delta: 0.1,
    };
    const config = mapConfigRows(
      frontierRow,
      ['classifier'],
      [{ model: 'frontier/model', variant: null, reasoning_effort: null }]
    );
    expect(config).toMatchObject({
      router: 'frontier',
      accuracyNoiseBand: 0.02,
      deciderModels: [{ id: 'frontier/model' }],
    });
    expect(config).not.toHaveProperty('frontierMinAccuracyDelta');
  });

  it('ignores the seven legacy fixed policy columns in a stored row', () => {
    const legacyRow = {
      ...configRow,
      switch_cost_factor: 50,
      low_confidence_threshold: 0.8,
      classifier_repetitions: 3,
      decider_repetitions: 2,
      classifier_max_p95_latency_ms: 1000,
    };
    const config = mapConfigRows(legacyRow, ['classifier/model'], models);
    if (config === null) throw new Error('expected a mapped config');
    for (const key of [
      'frontierMinAccuracyDelta',
      'switchCostFactor',
      'bestAccuracySwitchThreshold',
      'lowConfidenceThreshold',
      'classifierRepetitions',
      'deciderRepetitions',
      'classifierMaxP95LatencyMs',
    ]) {
      expect(config).not.toHaveProperty(key);
    }
    const policy = resolveEffectivePolicy(config);
    expect(policy.switchCostFactor).toBe(3);
    expect(policy.lowConfidenceThreshold).toBeNull();
    expect(policy.classifierRepetitions).toBe(1);
    expect(policy.deciderRepetitions).toBe(3);
    expect(policy.classifierMaxP95LatencyMs).toBeNull();
  });

  it.each(['efficient', 'frontier'] as const)(
    'uses only configured models and discards legacy efforts for %s',
    router => {
      const result = mapConfigRows(
        { ...configRow, router },
        ['classifier/model'],
        [{ model: 'configured/model', variant: 'retired', reasoning_effort: 'high' }]
      );
      expect(result?.deciderModels).toEqual([{ id: 'configured/model' }]);
    }
  );

  it('clears legacy effort columns on save without dropping rolling-deploy storage', () => {
    expect(toDeciderModelRows([{ id: 'manual/model' }])).toEqual([
      { model: 'manual/model', variant: null, reasoning_effort: null },
    ]);
  });

  it('does not fabricate an unsaved or empty config', () => {
    expect(mapConfigRows(null, ['classifier/model'], models)).toBeNull();
    expect(mapConfigRows(configRow, [], models)).toBeNull();
    expect(mapConfigRows(configRow, ['classifier/model'], [])).toBeNull();
  });

  it('maps policy override and computed columns, defaulting absent ones to null', () => {
    expect(mapConfigRows(configRow, ['classifier/model'], models)).toMatchObject({
      policyOverrides: null,
      policyComputed: null,
    });
    expect(
      mapConfigRows(
        {
          ...configRow,
          policy_overrides: { minAccuracy: 0.9 },
          policy_computed: {
            accuracyNoiseBand: {
              value: 0.08,
              computedAt: '2026-06-01T00:00:00.000Z',
              source: 'held-out-grid',
              evidence: 'fixture',
            },
          },
        },
        ['classifier/model'],
        models
      )
    ).toMatchObject({
      policyOverrides: { minAccuracy: 0.9 },
      policyComputed: {
        accuracyNoiseBand: { value: 0.08, source: 'held-out-grid' },
      },
    });
  });

  it('preserves the stored computed policy in one round trip when saving config', async () => {
    const sqlite = new DatabaseSync(':memory:');
    applyBenchmarkMigrations(sqlite);
    let roundTrips = 0;
    const db = sqliteD1(sqlite, () => {
      roundTrips++;
    });
    const base = {
      router: 'efficient' as const,
      accuracyNoiseBand: 0.05,
      classifierModels: ['classifier/model'],
      deciderModels: [{ id: 'configured/model' }],
      minAccuracy: 0.7,
      productionTokenProfile: null,
      switchHorizonTurns: null,
      benchmarkUserId: null,
      benchmarkOrgId: null,
      updatedAt: null,
      updatedBy: null,
    };
    await saveBenchmarkConfig(db, base, 'admin');
    const computed = {
      accuracyNoiseBand: {
        value: 0.08,
        computedAt: '2026-06-01T00:00:00.000Z',
        source: 'held-out-grid',
        evidence: 'fixture',
      },
    };
    sqlite
      .prepare(`UPDATE benchmark_config SET policy_computed = ? WHERE router = 'efficient'`)
      .run(JSON.stringify(computed));

    roundTrips = 0;
    const saved = await saveBenchmarkConfig(db, { ...base, minAccuracy: 0.95 }, 'admin-2');

    expect(saved).toMatchObject({
      minAccuracy: 0.95,
      updatedBy: 'admin-2',
      policyComputed: computed,
    });
    expect(roundTrips).toBe(1);
    sqlite.close();
  });

  it('drops stored policy entries that do not fit their setting', () => {
    const config = mapConfigRows(
      {
        ...configRow,
        policy_overrides: {
          minAccuracy: { uncachedInputTokens: 1000, cachedInputTokens: 200 },
          accuracyNoiseBand: 0.03,
        },
        policy_computed: {
          minAccuracy: {
            value: { uncachedInputTokens: 1000, cachedInputTokens: 200 },
            computedAt: '2026-06-01T00:00:00.000Z',
            source: 'held-out-grid',
            evidence: 'fixture',
          },
        },
      },
      ['classifier/model'],
      models
    );
    expect(config?.policyOverrides).toEqual({ accuracyNoiseBand: 0.03 });
    expect(config?.policyComputed).toEqual({});
  });

  describe('policy-only config read', () => {
    const savedConfig = {
      router: 'efficient' as const,
      accuracyNoiseBand: 0.05,
      classifierModels: ['classifier/model', 'classifier/extra'],
      deciderModels: [{ id: 'configured/model' }, { id: 'configured/extra' }],
      minAccuracy: 0.7,
      productionTokenProfile: null,
      switchHorizonTurns: 12,
      benchmarkUserId: null,
      benchmarkOrgId: null,
      policyOverrides: { accuracyNoiseBand: 0.03 },
      updatedAt: null,
      updatedBy: null,
    };

    function setup() {
      const sqlite = new DatabaseSync(':memory:');
      applyBenchmarkMigrations(sqlite);
      return { sqlite, db: sqliteD1(sqlite) };
    }

    it('matches getBenchmarkConfig policy fields in one projected statement', async () => {
      const { sqlite, db } = setup();
      await saveBenchmarkConfig(db, savedConfig, 'admin');
      const computed = {
        accuracyNoiseBand: {
          value: 0.08,
          computedAt: '2026-06-01T00:00:00.000Z',
          source: 'held-out-grid',
          evidence: 'fixture',
        },
      };
      sqlite
        .prepare(`UPDATE benchmark_config SET policy_computed = ? WHERE router = 'efficient'`)
        .run(JSON.stringify(computed));

      const queries: string[] = [];
      const counted = new Proxy(db, {
        get(target, property) {
          if (property === 'prepare') {
            return (query: string) => {
              queries.push(query);
              return target.prepare(query);
            };
          }
          const value = Reflect.get(target, property);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      }) as D1Database;

      const full = await getBenchmarkConfig(db);
      if (full === null) throw new Error('expected saved config');
      const policy = await getBenchmarkConfigPolicy(counted);
      expect(policy).toEqual({
        router: full.router,
        minAccuracy: full.minAccuracy,
        accuracyNoiseBand: full.accuracyNoiseBand,
        productionTokenProfile: full.productionTokenProfile,
        switchHorizonTurns: full.switchHorizonTurns,
        policyOverrides: full.policyOverrides,
        policyComputed: full.policyComputed,
      });
      expect(queries).toHaveLength(1);
      expect((queries[0]!.match(/EXISTS\s*\(/gi) ?? []).length).toBe(2);
      expect(queries[0]).not.toMatch(/select\s+"?config_(?:classifier|decider)_models/i);
      sqlite.close();
    });

    it('is null when config, classifier models, or decider models are absent', async () => {
      const { sqlite, db } = setup();
      expect(await getBenchmarkConfigPolicy(db)).toBeNull();

      await saveBenchmarkConfig(db, savedConfig, 'admin');
      expect(await getBenchmarkConfigPolicy(db)).not.toBeNull();

      sqlite.prepare(`DELETE FROM config_classifier_models`).run();
      invalidateBenchmarkConfigPolicyCache(db);
      expect(await getBenchmarkConfigPolicy(db)).toBeNull();
      expect(await getBenchmarkConfig(db)).toBeNull();

      sqlite
        .prepare(`INSERT INTO config_classifier_models (router, model) VALUES ('efficient', 'c')`)
        .run();
      sqlite.prepare(`DELETE FROM config_decider_models`).run();
      invalidateBenchmarkConfigPolicyCache(db);
      expect(await getBenchmarkConfigPolicy(db)).toBeNull();
      expect(await getBenchmarkConfig(db)).toBeNull();

      sqlite
        .prepare(`INSERT INTO config_decider_models (router, model) VALUES ('efficient', 'd')`)
        .run();
      invalidateBenchmarkConfigPolicyCache(db);
      expect(await getBenchmarkConfigPolicy(db)).not.toBeNull();
      sqlite.prepare(`DELETE FROM benchmark_config`).run();
      invalidateBenchmarkConfigPolicyCache(db);
      expect(await getBenchmarkConfigPolicy(db)).toBeNull();
      sqlite.close();
    });

    it('serves repeated reads from cache without another D1 round trip', async () => {
      const { sqlite, db } = setup();
      await saveBenchmarkConfig(db, savedConfig, 'admin');
      let roundTrips = 0;
      const counted = countedD1(db, () => {
        roundTrips += 1;
      });

      const first = await getBenchmarkConfigPolicy(counted);
      expect(first).not.toBeNull();
      const second = await getBenchmarkConfigPolicy(counted);
      expect(second).toBe(first);
      expect(roundTrips).toBe(1);
      sqlite.close();
    });

    it('isolates cached policies per router and per database binding', async () => {
      const first = setup();
      const second = setup();
      await saveBenchmarkConfig(first.db, savedConfig, 'admin');
      await saveBenchmarkConfig(
        first.db,
        { ...savedConfig, router: 'frontier', minAccuracy: 0.8 },
        'admin'
      );
      await saveBenchmarkConfig(second.db, { ...savedConfig, minAccuracy: 0.9 }, 'admin');
      let firstRoundTrips = 0;
      let secondRoundTrips = 0;
      const countedFirst = countedD1(first.db, () => {
        firstRoundTrips += 1;
      });
      const countedSecond = countedD1(second.db, () => {
        secondRoundTrips += 1;
      });

      const efficient = await getBenchmarkConfigPolicy(countedFirst, 'efficient');
      const frontier = await getBenchmarkConfigPolicy(countedFirst, 'frontier');
      const other = await getBenchmarkConfigPolicy(countedSecond, 'efficient');
      expect(efficient).toMatchObject({ router: 'efficient', minAccuracy: 0.7 });
      expect(frontier).toMatchObject({ router: 'frontier', minAccuracy: 0.8 });
      expect(other).toMatchObject({ router: 'efficient', minAccuracy: 0.9 });
      expect([firstRoundTrips, secondRoundTrips]).toEqual([2, 1]);

      await getBenchmarkConfigPolicy(countedFirst, 'efficient');
      await getBenchmarkConfigPolicy(countedFirst, 'frontier');
      await getBenchmarkConfigPolicy(countedSecond, 'efficient');
      expect([firstRoundTrips, secondRoundTrips]).toEqual([2, 1]);

      invalidateBenchmarkConfigPolicyCache(countedFirst, 'efficient');
      await getBenchmarkConfigPolicy(countedFirst, 'frontier');
      expect(firstRoundTrips).toBe(2);
      await getBenchmarkConfigPolicy(countedFirst, 'efficient');
      expect(firstRoundTrips).toBe(3);
      first.sqlite.close();
      second.sqlite.close();
    });

    it('expires cached policy after the TTL', async () => {
      const { sqlite, db } = setup();
      await saveBenchmarkConfig(db, savedConfig, 'admin');
      let roundTrips = 0;
      const counted = countedD1(db, () => {
        roundTrips += 1;
      });
      const now = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
      try {
        await getBenchmarkConfigPolicy(counted);
        await getBenchmarkConfigPolicy(counted);
        expect(roundTrips).toBe(1);

        now.mockReturnValue(1_000_000 + 29_999);
        await getBenchmarkConfigPolicy(counted);
        expect(roundTrips).toBe(1);

        now.mockReturnValue(1_000_000 + 30_000);
        await getBenchmarkConfigPolicy(counted);
        expect(roundTrips).toBe(2);
      } finally {
        now.mockRestore();
      }
      sqlite.close();
    });

    it('invalidates cached policy when config is saved', async () => {
      const { sqlite, db } = setup();
      let roundTrips = 0;
      const counted = countedD1(db, () => {
        roundTrips += 1;
      });
      await saveBenchmarkConfig(counted, savedConfig, 'admin');
      roundTrips = 0;

      const before = await getBenchmarkConfigPolicy(counted);
      expect(before?.minAccuracy).toBe(0.7);
      expect(roundTrips).toBe(1);
      await saveBenchmarkConfig(counted, { ...savedConfig, minAccuracy: 0.45 }, 'admin');
      roundTrips = 0;
      const after = await getBenchmarkConfigPolicy(counted);
      expect(after?.minAccuracy).toBe(0.45);
      expect(roundTrips).toBe(1);
      sqlite.close();
    });

    it('does not cache an in-flight read that began before an invalidation', async () => {
      const { sqlite, db } = setup();
      await saveBenchmarkConfig(db, savedConfig, 'admin');
      let roundTrips = 0;
      const counted = countedD1(db, () => {
        roundTrips += 1;
      });
      let release!: () => void;
      const gate = new Promise<void>(resolve => {
        release = resolve;
      });
      let markEntered!: () => void;
      const entered = new Promise<void>(resolve => {
        markEntered = resolve;
      });
      const delayed = gatedD1(counted, gate, markEntered);

      const pending = getBenchmarkConfigPolicy(delayed);
      await entered;
      invalidateBenchmarkConfigPolicyCache(delayed);
      release();
      await pending;
      expect(roundTrips).toBe(1);

      await getBenchmarkConfigPolicy(delayed);
      expect(roundTrips).toBe(2);
      sqlite.close();
    });

    it('does not cache null or failed reads', async () => {
      const { sqlite, db } = setup();
      let roundTrips = 0;
      const counted = countedD1(db, () => {
        roundTrips += 1;
      });
      expect(await getBenchmarkConfigPolicy(counted)).toBeNull();
      expect(await getBenchmarkConfigPolicy(counted)).toBeNull();
      expect(roundTrips).toBe(2);

      await saveBenchmarkConfig(db, savedConfig, 'admin');
      let failNext = true;
      const flaky = new Proxy(db, {
        get(target, property) {
          if (property === 'prepare') {
            return (query: string) => {
              if (failNext) {
                failNext = false;
                throw new Error('d1 unavailable');
              }
              return target.prepare(query);
            };
          }
          const value = Reflect.get(target, property);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      }) as D1Database;
      await expect(getBenchmarkConfigPolicy(flaky)).rejects.toThrow('d1 unavailable');
      expect(await getBenchmarkConfigPolicy(flaky)).not.toBeNull();
      sqlite.close();
    });

    it('evicts the oldest binding when the cache exceeds its binding limit', async () => {
      const { sqlite, db } = setup();
      await saveBenchmarkConfig(db, savedConfig, 'admin');
      let roundTrips = 0;
      const counted = countedD1(db, () => {
        roundTrips += 1;
      });
      const bindings = Array.from({ length: 33 }, () => {
        return new Proxy(counted, {
          get(target, property) {
            const value = Reflect.get(target, property);
            return typeof value === 'function' && property !== 'prepare'
              ? value.bind(target)
              : value;
          },
        }) as D1Database;
      });

      for (let index = 0; index < 32; index++) {
        expect(await getBenchmarkConfigPolicy(bindings[index])).not.toBeNull();
      }
      expect(roundTrips).toBe(32);
      await getBenchmarkConfigPolicy(bindings[32]);
      expect(roundTrips).toBe(33);
      await getBenchmarkConfigPolicy(bindings[0]);
      expect(roundTrips).toBe(34);
      sqlite.close();
    });
  });
});
