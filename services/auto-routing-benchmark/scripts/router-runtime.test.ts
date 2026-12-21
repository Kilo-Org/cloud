import assert from 'node:assert/strict';
import { test } from 'vitest';
import { isolatedWorkerConfig, workerBindingsFromConfig } from './router-worker-config';

function productionConfig() {
  return {
    compatibility_date: '2026-05-15',
    compatibility_flags: ['nodejs_compat'],
    durable_objects: {
      bindings: [{ name: 'CUSTOM_DECISION_CACHE', class_name: 'CustomDecisionCacheDO' }],
    },
    migrations: [{ tag: 'v1', new_sqlite_classes: ['CustomDecisionCacheDO'] }],
    analytics_engine_datasets: [
      { binding: 'CUSTOM_CLASSIFIER_METRICS', dataset: 'custom_classifier_metrics' },
    ],
  };
}

function preservesProductionBindings() {
  const isolated = isolatedWorkerConfig(productionConfig(), {
    main: '/worker/router-isolated-worker.ts',
    tsconfig: './tsconfig.json',
  });
  assert.deepEqual(isolated.durable_objects, productionConfig().durable_objects);
  assert.deepEqual(isolated.migrations, productionConfig().migrations);
  assert.deepEqual(
    isolated.analytics_engine_datasets,
    productionConfig().analytics_engine_datasets
  );

  assert.deepEqual(workerBindingsFromConfig(isolated), {
    durableObjects: [{ name: 'CUSTOM_DECISION_CACHE', className: 'CustomDecisionCacheDO' }],
    analyticsEngineDatasets: [
      { binding: 'CUSTOM_CLASSIFIER_METRICS', dataset: 'custom_classifier_metrics' },
    ],
  });
}

function rejectsNonSqliteDurableObjects() {
  const config = productionConfig();
  config.migrations = [{ tag: 'v1', new_sqlite_classes: [] }];
  assert.throws(
    () => isolatedWorkerConfig(config, { main: '/worker.ts', tsconfig: './tsconfig.json' }),
    /CustomDecisionCacheDO.*new_sqlite_classes/
  );
}

test('isolated worker config preserves production-derived bindings and datasets', () => {
  preservesProductionBindings();
});

test('isolated worker config rejects Durable Object classes without a SQLite migration', () => {
  rejectsNonSqliteDurableObjects();
});
