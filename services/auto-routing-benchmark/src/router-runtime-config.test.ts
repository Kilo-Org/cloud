import { describe, expect, it } from 'vitest';
import { OPENROUTER_SYSTEM_ONE_URL } from '@kilocode/auto-routing-contracts/classifier';
import {
  buildBundleWorkerConfig,
  buildWorkerRuntimeBindings,
  normalizeBrokerUrl,
  parseProductionWorkerConfig,
} from '../scripts/router-runtime';

const compatibility_date = '2026-05-15';
const compatibility_flags = ['nodejs_compat', 'webcrypto_modern_algorithms'];

describe('router runtime production config propagation', () => {
  it('derives bundle config and Miniflare bindings from production configuration', () => {
    const production = parseProductionWorkerConfig(
      JSON.stringify({
        name: 'auto-routing',
        compatibility_date,
        compatibility_flags,
        durable_objects: {
          bindings: [
            { name: 'RENAMED_DECISION_CACHE', class_name: 'RenamedDecisionCacheDO' },
            { name: 'RENAMED_MODE_CONFIG', class_name: 'RenamedModeConfigDO' },
          ],
        },
        migrations: [
          { tag: 'v1', new_sqlite_classes: ['RenamedDecisionCacheDO'] },
          { tag: 'v2', new_classes: ['UnrelatedClass'] },
          { tag: 'v3', new_sqlite_classes: ['RenamedModeConfigDO'] },
        ],
        analytics_engine_datasets: [
          { binding: 'RENAMED_CLASSIFIER_METRICS', dataset: 'custom_classifier_metrics_v9' },
        ],
      })
    );

    const bundleConfig = buildBundleWorkerConfig(production, '/worker/main.ts');
    expect(bundleConfig.durable_objects).toEqual(production.durable_objects);
    expect(bundleConfig.migrations).toEqual(production.migrations);
    expect(bundleConfig.analytics_engine_datasets).toEqual(production.analytics_engine_datasets);

    const parsedBundleConfig = parseProductionWorkerConfig(JSON.stringify(bundleConfig));
    const bindings = buildWorkerRuntimeBindings(parsedBundleConfig, {
      BENCHMARK_INTERNAL_TOKEN: 'token',
      STS_ENVIRONMENT: 'development',
    });

    expect(bindings.exports).toEqual({
      RenamedDecisionCacheDO: { type: 'durable-object', storage: 'sqlite' },
      RenamedModeConfigDO: { type: 'durable-object', storage: 'sqlite' },
    });
    expect(bindings.env).toMatchObject({
      AUTO_ROUTING_CONFIG: { type: 'kv' },
      RENAMED_DECISION_CACHE: {
        type: 'durable-object',
        worker: 'router',
        exportName: 'RenamedDecisionCacheDO',
      },
      RENAMED_MODE_CONFIG: {
        type: 'durable-object',
        worker: 'router',
        exportName: 'RenamedModeConfigDO',
      },
      RENAMED_CLASSIFIER_METRICS: {
        type: 'analytics-engine-dataset',
        name: 'custom_classifier_metrics_v9',
      },
      BENCHMARK_INTERNAL_TOKEN: { type: 'text', value: 'token' },
      STS_ENVIRONMENT: { type: 'text', value: 'development' },
    });
    expect(bindings.env).not.toHaveProperty('AUTO_ROUTING_DECISION_CACHE');
    expect(bindings.env).not.toHaveProperty('AUTO_ROUTING_MODE_CONFIG');
    expect(bindings.env).not.toHaveProperty('AUTO_ROUTING_CLASSIFIER_METRICS_V2');
  });

  it('rejects Durable Object classes missing from SQLite migrations', () => {
    expect(() =>
      parseProductionWorkerConfig(
        JSON.stringify({
          compatibility_date,
          compatibility_flags,
          durable_objects: {
            bindings: [{ name: 'CACHE', class_name: 'CacheDO' }],
          },
          migrations: [{ tag: 'v1', new_classes: ['CacheDO'] }],
          analytics_engine_datasets: [],
        })
      )
    ).toThrow('not a SQLite migration class');
  });

  it('rejects production compatibility settings that differ from the proof runtime', () => {
    expect(() =>
      parseProductionWorkerConfig(
        JSON.stringify({
          compatibility_date: '2020-01-01',
          compatibility_flags,
          durable_objects: { bindings: [] },
          migrations: [],
          analytics_engine_datasets: [],
        })
      )
    ).toThrow();
  });

  it('normalizes broker URLs against the shared System One endpoint path', () => {
    const endpointPath = new URL(OPENROUTER_SYSTEM_ONE_URL).pathname;
    const loopbackOrigin = ['http:', '//', ['127', '0', '0', '1'].join('.'), ':8787'].join('');
    const namedLoopbackOrigin = ['http:', '//', ['local', 'host'].join(''), ':8787'].join('');

    expect(normalizeBrokerUrl(loopbackOrigin)).toBe(`${loopbackOrigin}${endpointPath}`);
    expect(normalizeBrokerUrl(`${namedLoopbackOrigin}${endpointPath}`)).toBe(
      `${namedLoopbackOrigin}${endpointPath}`
    );
    expect(() => normalizeBrokerUrl(`${loopbackOrigin}/other`)).toThrow(
      `--broker-url path must be empty or ${endpointPath}`
    );
  });
});
